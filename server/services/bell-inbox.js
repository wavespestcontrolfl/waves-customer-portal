'use strict';

/**
 * The admin bell as an inbox (owner 2026-12-24): People / Money / Visits, Later, and what was just cleared.
 *
 * LATER. The bell is shared, so Later hides a row from every admin, as Done does. The row is marked read at one instant
 * (`metadata.laterFrom`) and comes back at `metadata.laterUntil`. It is hidden only while read_at still IS that instant:
 * every writer that rings a row again clears read_at, so a customer's next text brings the row back by itself, and
 * opening it then never hides it again. When the time passes it is unread again (UNREAD_SQL). Nothing runs on a timer.
 *
 * CLEARED. One line for the alert that closed last, with Undo: this person's own Done or text, or a close by a
 * person's contact with the customer. A button's own work (a visit cancelled, a booking saved) is never offered: Undo
 * puts the alert back, not the work.
 */

const db = require('../models/db');
const { addETDays, etDateString, etParts, parseETDateTime } = require('../utils/datetime-et');

const LATER_READ_SQL = "(read_at = (metadata->>'laterFrom')::timestamptz)";
const LATER_SQL = `COALESCE(${LATER_READ_SQL} AND (metadata->>'laterUntil')::timestamptz > now(), false)`;
// Every reader of "unread" on an admin row uses this, never a bare read_at IS NULL. `t`: the table's name or alias and a dot.
const unreadSql = (t = '') => `(${t}read_at IS NULL OR COALESCE(${t}read_at = (${t}metadata->>'laterFrom')::timestamptz AND (${t}metadata->>'laterUntil')::timestamptz <= now(), false))`;
const UNREAD_SQL = unreadSql();
/** The same for a row already loaded (`meta`: its parsed metadata). */
const isUnread = (readAt, meta, now = new Date()) => !readAt
  || (new Date(readAt).getTime() === new Date(meta?.laterFrom || NaN).getTime() && new Date(meta.laterUntil) <= now);

// Estimates sit with Money. Inventory, Content and System alerts are under All only.
const GROUPS = {
  people: { areas: ['Comms', 'Leads', 'Customers'], categories: ['inbound_sms', 'inbound_email', 'missed_call', 'voicemail_callback', 'new_lead', 'lead', 'customer', 'job_application'] },
  money: { areas: ['Billing', 'Estimates'], categories: ['billing', 'payment', 'dispute', 'refund', 'payout', 'payroll', 'tax', 'estimate'] },
  visits: { areas: ['Schedule'], categories: ['schedule', 'schedule_conflict', 'service'] },
};
const quoted = (values) => values.map((v) => `'${v}'`).join(', ');
// The row's area, or its category when it carries none (older rows). Every value is a literal from the table above.
const GROUP_SQL = `CASE ${Object.entries(GROUPS).map(([name, { areas }]) => `WHEN metadata->>'area' IN (${quoted(areas)}) THEN '${name}'`).join(' ')}
  WHEN metadata->>'area' IS NOT NULL THEN NULL
  ${Object.entries(GROUPS).map(([name, { categories }]) => `WHEN category IN (${quoted(categories)}) THEN '${name}'`).join(' ')} END`;

const isGroup = (name) => Object.hasOwn(GROUPS, String(name));
const inGroup = (query, group) => (isGroup(group) ? query.whereRaw(`${GROUP_SQL} = ?`, [String(group)]) : query);

/** How many open rows each filter holds, over the same rows the list serves (`rows`: that query, unfiltered). */
async function groupCounts(rows) {
  const names = Object.keys(GROUPS);
  const [row] = await rows.select(db.raw('count(*)::int AS "all"'), ...names.map((name) => db.raw(`count(*) FILTER (WHERE ${GROUP_SQL} = '${name}')::int AS ${name}`)));
  return row;
}

/** Before noon Eastern: 1 PM today. After: 8 AM tomorrow. */
function laterTime(now = new Date()) {
  return etParts(now).hour < 12
    ? parseETDateTime(`${etDateString(now)}T13:00`)
    : parseETDateTime(`${etDateString(addETDays(now, 1))}T08:00`);
}

const openRow = (id) => db('notifications').where({ id, recipient_type: 'admin' }).whereNull('done_at');

/** Hides one open row until later. `version`: the text this person saw (as for Done). Null when it changed or closed. */
async function putLater(id, { version, now = new Date() }) {
  const { NOTIFICATION_VERSION_SQL } = require('./notification-service')._private;
  const until = laterTime(now);
  const stamp = { laterFrom: now.toISOString(), laterUntil: until.toISOString() };
  const updated = await openRow(id).whereRaw(`${NOTIFICATION_VERSION_SQL} = ?`, [version])
    .update({ read_at: now, metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify(stamp)]) });
  return updated ? until : null;
}

/** Undo for Later: the row is back now, unread. False when it already came back or closed. */
async function bringBack(id) {
  return await openRow(id).whereRaw(LATER_SQL)
    .update({ read_at: null, done_at: null, done_by: null, resolution: null, metadata: db.raw("metadata - 'laterFrom' - 'laterUntil'") }) > 0;
}

// Why missed-call-bell.js closed a missed call, when a person had reached the caller.
const CALLER_REACHED = {
  gotThrough: 'The caller got through on a later call',
  texted: 'A person texted the caller after the call',
  emailed: 'A person emailed the caller after the call',
};
// A close by a person's contact with the customer, which Undo can put back: the relevance sweep marks its own
// (`retired.undo`, admin-alert-relevance.js), and a missed call is closed by its own module.
const CONTACT_CLOSE_SQL = `(done_by = 'relevance' AND COALESCE(metadata->'retired'->>'undo', '') = 'true'
  OR done_by = 'supersede' AND category = 'missed_call' AND metadata->>'triggerKey' = 'customer_missed_call' AND resolution IN (${quoted(Object.values(CALLER_REACHED))}))`;
// What the bell itself writes when a person closes a row: nothing (Done), or the text or estimate they sent from it.
const OWN_CLOSE_SQL = "(done_by = ? AND (resolution IS NULL OR resolution IN ('Text sent', 'Estimate sent')))";
// Done on a follow-up settles the promise behind it, which Undo does not reopen.
const SETTLES_PROMISE_SQL = "(jsonb_exists(metadata, 'commitment_ids') OR metadata->>'dedupeKey' LIKE '%-commitment%')";
const CLEARED_MINUTES = 10;

/** The alert that closed last in the past 10 minutes, for the bell's "Cleared" line, or null. */
async function lastCleared({ technicianId, fullAccess = false }) {
  const { excludeActivityOnlyFromBell } = require('./notification-service')._private;
  const query = excludeActivityOnlyFromBell(db('notifications').where({ recipient_type: 'admin' }))
    .whereRaw(`done_at > now() - interval '${CLEARED_MINUTES} minutes'`)
    .whereRaw(`(${CONTACT_CLOSE_SQL} OR ${OWN_CLOSE_SQL})`, [String(technicianId)])
    .whereRaw(`NOT COALESCE(${SETTLES_PROMISE_SQL}, false)`);
  if (!fullAccess) query.whereRaw("COALESCE(metadata->>'ownerOnly', '') <> 'true'");
  const row = await require('./alert-choice-scope').hideTurnedDown(query, technicianId)
    .orderByRaw('done_at DESC, id DESC').first('*', db.raw('done_at::text AS done_at_token'));
  if (!row) return null;
  const customer = (await require('./admin-alert-customer').customersForAlerts(db, [row])).get(String(row.id));
  return { id: row.id, title: row.title, resolution: row.resolution, done_at_token: row.done_at_token, metadata: { area: row.metadata?.area }, ...(customer && { customer }) };
}

/**
 * A bell a person put back after someone had already answered the customer: only contact after that counts. `contact` is
 * the row's witnesses (admin-alert-contact-witnesses.js, whose estimate and staff action already count from then). `shared` makes a text's rule read its own evidence, never
 * "no reply needed".
 */
function contactSinceReopen(contact, meta) {
  const keptAt = new Date(meta?.keptOpenAt || NaN);
  if (!contact || !(keptAt > contact.anchor)) return contact;
  return {
    ...contact, anchor: keptAt, shared: contact.shared === null ? null : true, ownAlert: false,
    voicemailDoneAt: contact.voicemailDoneAt > keptAt ? contact.voicemailDoneAt : null,
  };
}

module.exports = { LATER_READ_SQL, LATER_SQL, UNREAD_SQL, unreadSql, isUnread, CONTACT_CLOSE_SQL, CALLER_REACHED, inGroup, groupCounts, laterTime, putLater, bringBack, lastCleared, contactSinceReopen };
