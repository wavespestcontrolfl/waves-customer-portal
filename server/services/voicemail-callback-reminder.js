/**
 * Voicemail callback reminder banner (owner 2026-12-08, "remind me").
 *
 * An OPEN `voicemail_callback` bell row that is one business hour old (8 AM to
 * 8 PM ET) and whose caller nobody has reached since sends ONE admin-only phone
 * banner via the shared reminder sweep (lead-reminder-sweep.js). A row marked
 * Done / Called back, or whose caller has been reached (outbound call back,
 * answered inbound call, outbound text, Gmail reply, or visit underway), sends
 * nothing. Sends nothing to a lead or customer. Never throws into the sweep.
 */

const db = require('../models/db');
const logger = require('./logger');
const { etParts, etDateString, parseETDateTime } = require('../utils/datetime-et');
const sweep = require('./lead-reminder-sweep');

const { TRIGGER_KEY } = sweep;
const LABEL = 'voicemail-callback-reminder';
const STAMP = 'voicemailCallbackReminderAt';
const REMINDER_PREFIX = 'Reminder: nobody has returned this voicemail yet.';
const WINDOW_MS = 24 * 60 * 60 * 1000;
const SEND_FROM_HOUR = 8;
const SEND_UNTIL_HOUR = 20;

const relevance = () => require('./admin-alert-relevance');

function inSendHours(date) {
  const { hour } = etParts(date);
  return hour >= SEND_FROM_HOUR && hour < SEND_UNTIL_HOUR;
}

const sendHoursClose = (date) => parseETDateTime(`${etDateString(date)}T${String(SEND_UNTIL_HOUR).padStart(2, '0')}:00`);

function dueAtFor(askedAt) {
  return require('./followup-sla-watcher').followUpDueAt(askedAt);
}

const KIND = { stamp: STAMP, match: [{ categories: ['voicemail_callback'] }] };
const candidateQuery = (since, cursor, pageSize) => sweep.__private.candidateQuery(KIND, since, cursor, pageSize);

function dueItems(rows, now) {
  const { bellEventAt, parseMeta, refsFromRow } = relevance();
  const floor = now.getTime() - WINDOW_MS;
  const items = [];
  for (const row of rows) {
    const meta = parseMeta(row.metadata);
    const askedAt = bellEventAt(row);
    if (!askedAt || askedAt.getTime() <= floor) continue;
    const dueAt = dueAtFor(askedAt);
    if (!dueAt || dueAt.getTime() > now.getTime()) continue;
    const refs = refsFromRow(row);
    if (!refs.customerId && !refs.phone && !refs.callLogId) continue;
    items.push({ row, meta, askedAt, customerId: refs.customerId || null, refs });
  }
  return items;
}

const reached = (bundle) => [bundle.backAt, bundle.inAt, bundle.textAt, bundle.replyAt, bundle.visitRanAt]
  .some((at) => at && new Date(at).getTime() > bundle.anchor.getTime());

async function stillWaiting(items) {
  if (!items.length) return [];
  const { loadContactBundles } = require('./admin-alert-contact-witnesses');
  const bundles = await loadContactBundles(
    items.map(({ row, askedAt, refs }) => ({ id: row.id, kind: 'voice', bellAt: askedAt, refs })),
    { conn: db },
  );
  const waiting = [];
  for (const item of items) {
    const bundle = bundles.get(String(item.row.id));
    if (!bundle || reached(bundle)) continue;
    waiting.push(item);
  }
  return waiting;
}

async function runVoicemailCallbackReminder({ now = new Date(), pageSize, clock } = {}) {
  if (!inSendHours(now)) return { skipped: true, reason: 'quiet_hours' };
  const out = await sweep.runSweep({
    ...KIND,
    label: LABEL,
    windowMs: WINDOW_MS,
    reminderPrefix: REMINDER_PREFIX,
    dueItems,
    waiting: stillWaiting,
    inHours: inSendHours,
    closesAt: sendHoursClose,
  }, { now, pageSize, clock });
  if (out.sent) logger.info(`[${LABEL}] queued ${out.sent} reminder banner(s): a voicemail is still unreturned after 1 business hour`);
  return { skipped: false, due: out.due, reminded: out.sent, sends: out.sends };
}

module.exports = {
  runVoicemailCallbackReminder,
  TRIGGER_KEY,
  REMINDER_PREFIX,
  __private: { inSendHours, dueAtFor, dueItems, reached, stillWaiting, candidateQuery, STAMP },
};
