'use strict';

/**
 * "Leads won and not booked" — ONE weekly admin bell for the owner (owner ruling 2026-11-25,
 * PR 2; its three reason lists went with the nightly call research, owner 2026-12-24). Read-only: it sends nothing to a customer,
 * calls no paid API, and writes only one admin notification row.
 *
 * Every Monday 8:15 AM ET (scheduler.js, runExclusive) it reads the leads created in the
 * Monday-to-Sunday Eastern week that just ended and reports:
 *   - how many leads came in, how many won, how many were not booked;
 *   - the leads where Waves promised a quote or a callback and it is still owed: the Owed
 *     queue's own read (call-commitments listOpenCommitments, party waves, kinds
 *     send_estimate + callback, past its deadline, vendor/spam/applicant calls left out),
 *     scoped to each lead by the same call link the Owed tab uses. Fails open: when that
 *     read breaks, the line is left out and the card still goes out.
 *
 * No customer names anywhere: leads appear as an id and a created date.
 *
 * Delivery (docs/admin-notifications.md): the monday-review-bell pattern. Category
 * 'system', needs-you, raised through raiseAdminAlert with bell: true. dedupeKey is
 * lead-why-weekly:<ET Monday of the week reported>, so a rerun writes nothing and no
 * dedupeOpenOnly (so no RERING entry). A week with no leads raises nothing. Last week's
 * open row closes when this week's is raised. Kill switch LEAD_WHY_WEEKLY=off, read in
 * scheduler.js. Not a GATE_* (admin-only notice, no customer contact, no spend).
 */

const db = require('../models/db');
const logger = require('./logger');
const { scopeToProspects } = require('./lead-statuses');
const { leadLinkedVisits } = require('./lead-related-visits');
const { DEFAULT_EXCLUDE_STATUSES } = require('./scheduling/occupancy');
const { isEnabled } = require('../config/feature-gates');
const { isInternalTestCustomerId } = require('./internal-test-customers');
const { raiseAdminAlert, cutAtWord, MAX_WHY_CHARS, MAX_HEADLINE_CHARS } = require('./admin-alert-compose');
const {
  etWeekStart, etDateString, addETDays, parseETDateTime, formatETDayDate,
} = require('../utils/datetime-et');

const KEY_PREFIX = 'lead-why-weekly:';
const CATEGORY = 'system';
const AREA = 'Leads';
const LINK = '/admin/leads';
const OWED_PAGE = 20;
const PAGE = 500; // leads are read in pages, so a big week is still counted in full
const LIST_LIMIT = 10;
const PROMISE_KINDS = ['send_estimate', 'callback'];
const NOT_BOOKED_STATUSES = ['lost', 'unresponsive'];
const REPLACED = "Replaced by this week's card";

const plural = (n, one, many) => (n === 1 ? one : many);

// The Eastern Monday-to-Sunday week before the one `now` falls in.
function reportWeek(now = new Date()) {
  const start = etWeekStart(addETDays(now, -7));
  const next = etWeekStart(now);
  return {
    start,
    from: parseETDateTime(`${start}T00:00:00`),
    to: parseETDateTime(`${next}T00:00:00`),
    sunday: etDateString(addETDays(parseETDateTime(`${start}T12:00:00`), 6)),
  };
}

// "Nov 18" for an instant, on the Eastern calendar.
const shortDay = (value) => formatETDayDate(new Date(value)).replace(/^\w+, /, '');
// "Nov 16" for an ET calendar date (YYYY-MM-DD), taken at noon so no zone shifts the day.
const shortDate = (ymd) => shortDay(parseETDateTime(`${ymd}T12:00:00`));

// Not booked = status lost / unresponsive, never converted, and no booking (bookedLeadIds: a linked
// visit or a booked / completed funnel row). The rest are open or closed another way.
const notBookedRows = (rows) => rows.filter((r) => NOT_BOOKED_STATUSES.includes(r.status) && !r.converted_at && !r.booked);
function weekTotals(rows) {
  const won = rows.filter((r) => r.status === 'won').length;
  const notBooked = notBookedRows(rows).length;
  return { total: rows.length, won, notBooked, other: rows.length - won - notBooked };
}

/**
 * Pure: the week's leads (+ the owed-promise leads) in, the numbers out.
 * `owed` is null when the promise read failed (the line is then left out), else
 * [{ id, created_at }] of the leads with a promised quote or callback still owed.
 */
function summarizeWeek(rows, owed = null) {
  return { ...weekTotals(rows), owed };
}

function owedLine(owed) {
  if (owed === null) return null;
  if (!owed.length) return 'Quote or callback promised and still owed: none.';
  const shown = owed.slice(0, LIST_LIMIT).map((l) => `${l.id} (${shortDay(l.created_at)})`).join(', ');
  const more = owed.length > LIST_LIMIT ? `, and ${owed.length - LIST_LIMIT} more` : '';
  return `Quote or callback promised and still owed: ${owed.length} ${plural(owed.length, 'lead', 'leads')} - ${shown}${more}.`;
}

function buildDetail(week, s) {
  const range = `${shortDate(week.start)} to ${shortDate(week.sunday)}`;
  return [
    `Leads won and not booked, ${range} (Monday to Sunday, Eastern). This card sent nothing to a customer.`,
    `Leads: ${s.total}. Won: ${s.won}. Not booked: ${s.notBooked}. Still open or closed another way: ${s.other}.`,
    owedLine(s.owed),
  ].filter(Boolean).join('\n');
}

function whyLine(s) {
  const bits = [`${s.total} new ${plural(s.total, 'lead', 'leads')}, ${s.won} won, ${s.notBooked} not booked`];
  if (s.owed && s.owed.length) bits.push(`${s.owed.length} promised ${plural(s.owed.length, 'follow-up', 'follow-ups')} still owed`);
  const text = `${bits.join('; ')}.`;
  return text.length <= MAX_WHY_CHARS ? text : `${cutAtWord(text.replace(/\.$/, ''), MAX_WHY_CHARS - 1)}.`;
}

// The composeAdminAlert spec and the detail text for a week.
function composeWeekly(week, summary) {
  const action = `read leads won and not booked, week of ${shortDate(week.start)}`;
  if (`${AREA} — ${action}`.length > MAX_HEADLINE_CHARS) throw new Error('lead why weekly headline too long');
  const spec = {
    area: AREA,
    action,
    why: whyLine(summary),
    severity: 'needs-you',
    link: LINK,
    subject: { type: 'check', id: 'lead-why-weekly' },
    doneWhen: 'reviewed',
    who: 'person',
  };
  return { spec, detail: buildDetail(week, summary) };
}

// Leads with an active visit linked to THAT lead by exact record evidence
// (lead-related-visits.js, the same rule as the admin lead card). A visit for
// another inquiry of the same customer never counts.
// A checkout slot hold is not a booking: the customer may abandon it. A claimed
// visit has a customer_id (a staff claim can leave the expiry set).
function notUnclaimedHold() {
  this.whereNull('ss.reservation_expires_at').orWhereNotNull('ss.customer_id');
}

async function bookedLeadIds(conn, leads) {
  const out = new Set();
  for (const l of leads) {
    if (!NOT_BOOKED_STATUSES.includes(l.status) || l.converted_at) continue; // only these can count as not booked
    const active = await leadLinkedVisits(conn, l).whereNotIn('ss.status', DEFAULT_EXCLUDE_STATUSES).where(notUnclaimedHold).first('ss.id')
      // The lead's own funnel row can carry the deal with no visit linked to it
      // (a wizard repeat settles onto the root's row): same rule as lead-staleness.js.
      || await conn('ad_service_attribution').where('lead_id', l.id).whereIn('funnel_stage', ['booked', 'completed']).first('id');
    if (active) out.add(l.id);
  }
  return out;
}

// The week's prospects: the Leads analytics scope (scopeToProspects), so a won quote-wizard repeat
// and its won original count as one deal. Read in pages by (created_at, id) so none are cut off.
async function loadWeekLeads(conn, week) {
  const all = [];
  let after = null;
  for (;;) {
    const page = await conn('leads')
      .whereNull('leads.deleted_at')
      .where('leads.created_at', '>=', week.from)
      .where('leads.created_at', '<', week.to)
      .modify((q) => scopeToProspects(q, 'leads'))
      .modify((q) => {
        if (after) q.whereRaw('(leads.created_at, leads.id) > (?::timestamptz, ?)', [after.cursor_at, after.id]);
      })
      .orderBy([{ column: 'leads.created_at', order: 'asc' }, { column: 'leads.id', order: 'asc' }])
      .limit(PAGE)
      // cursor_at keeps Postgres microseconds: a JS Date would drop them and repeat a row.
      .select('leads.id', 'leads.status', 'leads.created_at', 'leads.converted_at', 'leads.customer_id', 'leads.estimate_id',
        conn.raw('leads.created_at::text as cursor_at'));
    const booked = await bookedLeadIds(conn, page);
    all.push(...page.map((r) => ({ ...r, booked: booked.has(r.id) })));
    if (page.length < PAGE) return all;
    after = page[page.length - 1];
  }
}

/**
 * The leads of the week with a Waves promise still owed: the Owed queue's read per lead, so the
 * call link, the overdue rule and the quiet-call filter are the queue's own. A won lead is read
 * too: a booking does not keep a separate promised callback or quote. Returns null when the read
 * fails (fail open).
 */
async function loadOwedLeads(conn, leads) {
  // With promise tracking off nothing new is recorded, so "none" would be a false all-clear.
  if (!isEnabled('callCommitments')) return null;
  const { listOpenCommitments } = require('./call-commitments');
  const owed = [];
  try {
    for (const lead of leads) {
      // Page on: the quiet-call filter runs after the read's limit, so one page of quiet rows
      // must not hide an owed promise on the next.
      for (let offset = 0; ; offset += OWED_PAGE) {
        const rows = await listOpenCommitments(conn, { leadId: lead.id, party: 'waves', kinds: PROMISE_KINDS, limit: OWED_PAGE, offset });
        if (rows.some((r) => r.overdue && !r.quiet_call && !isInternalTestCustomerId(r.customer_id))) { owed.push({ id: lead.id, created_at: lead.created_at }); break; }
        if (rows.length < OWED_PAGE) break;
      }
    }
  } catch (err) {
    logger.warn(`[lead-why-weekly] promised-follow-up line left out: ${err.message}`);
    return null;
  }
  return owed;
}

// Close older weeks' open rows once this week's exists. Keys end in the ET Monday (YYYY-MM-DD), so
// a string compare finds the older weeks; a newer week's row is never touched.
async function closeOlderRows(conn, now, keepKey) {
  const episodes = require('./admin-alert-episodes');
  const keys = (await episodes.openAdminAlertKeys(conn, KEY_PREFIX)).filter((k) => k < keepKey);
  if (!keys.length) return 0;
  return Number(await episodes.closeAdminAlertKeys(conn, keys, 'replaced', { now, resolution: REPLACED })) || 0;
}

/**
 * Monday cron entry point. Returns { leads, outcome }: raised | unchanged | suppressed | no_leads.
 * `loadOwed` replaces the promise reader (tests). A read failure of the leads throws, so
 * runExclusive records it in job_health and nothing is raised.
 */
async function runLeadWhyWeekly({ now = new Date(), conn = db, loadOwed = loadOwedLeads } = {}) {
  const week = reportWeek(now);
  const leads = await loadWeekLeads(conn, week);
  if (!leads.length) {
    logger.info(`[lead-why-weekly] no leads in the week of ${week.start}; no card`);
    return { leads: 0, outcome: 'no_leads' };
  }
  const summary = summarizeWeek(leads, await loadOwed(conn, leads));
  const { spec, detail } = composeWeekly(week, summary);
  const dedupeKey = `${KEY_PREFIX}${week.start}`;
  const result = await raiseAdminAlert(CATEGORY, spec, {
    dedupeKey,
    // GATE_ADMIN_BELL_POLICY drops an admin row that does not ask to ring.
    bell: true,
    detail,
    metadata: {
      leadWhyWeekly: true, weekOf: week.start,
      counts: { leads: summary.total, won: summary.won, notBooked: summary.notBooked, owed: summary.owed ? summary.owed.length : null },
    },
  });
  if (!result) throw new Error('lead why weekly card was not written');
  let outcome = 'raised';
  if (result.suppressed) outcome = 'suppressed';
  else if (result.deduped) outcome = 'unchanged';
  // Also on a dedupe: a retry after a failed cleanup still closes last week's row.
  if (outcome !== 'suppressed') await closeOlderRows(conn, now, dedupeKey);
  logger.info(`[lead-why-weekly] week of ${week.start}: ${summary.total} leads, ${summary.won} won, ${summary.notBooked} not booked (${outcome})`);
  return { leads: summary.total, outcome };
}

module.exports = {
  runLeadWhyWeekly,
  KEY_PREFIX,
  _private: {
    reportWeek, summarizeWeek, weekTotals, composeWeekly, buildDetail, whyLine, owedLine, shortDay, shortDate,
    loadOwedLeads, loadWeekLeads, bookedLeadIds, REPLACED,
  },
};
