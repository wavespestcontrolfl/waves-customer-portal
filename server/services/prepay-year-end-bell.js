/**
 * Office bell before a prepaid year ends.
 *
 * An annual prepay customer paid for 12 months. When the year ends, nothing
 * charges them again: the nightly booking stops (or bills the visit price) and
 * nobody has asked the customer for next year's prepay. This daily job posts ONE
 * office bell per prepaid year, from 30 days before the year ends until 60 days
 * after, so a person sends next year's prepay invoice in time.
 *
 * Owner rulings that bind the text:
 *   - The word "renewal" is reserved for termite bonds (owner 2026-07-13). The bell
 *     says "prepaid year" and "next year's prepay".
 *   - Next year's prepay price = visits x visit price, minus 5% for paying the year
 *     up front (owner 2026-10-26). The bell states the rule; code computes no amount.
 *
 * It sends nothing to a customer and charges nothing. Termite annual plans
 * (annual_plan_version set) are included (owner 2026-12-24: treated the same way), worded
 * as a termite plan renewing at its own annual fee.
 *
 * A year is SETTLED, so its bell closes and is never raised, when any of these hold:
 *   a. the customer has NEXT year's term paid and live (coveredTermsAsOf): not a termite
 *      plan, starting no earlier than a month before this year ends, and for the same
 *      service when both terms name one;
 *   b. the term's decision is cancel or switch plan, or its status says so;
 *   c. the customer's billing mode is no longer annual_prepay (a termite plan bills beside other services, so not for one);
 *   d. the customer is deleted.
 * A "renew" decision alone does not settle it (the new term must be paid), and time
 * passing never closes a bell. Every bell still open is judged on every run, at any
 * age, so a year settled long after it ended still closes; a bell whose year changed
 * (the term is gone or its end date moved) closes, and a moved year gets its own bell.
 */
const db = require('../models/db');
const logger = require('./logger');
const { composeAdminAlert } = require('./admin-alert-compose');
// Through the module object, so a unit test can stand its SQL in.
const AlertEpisodes = require('./admin-alert-episodes');
const { fitAction, fullName, shortDateET, tidyName } = require('./admin-alert-names');
const { etDateString } = require('../utils/datetime-et');

const LOG = '[prepay-year-end-bell]';
// The bell shows from this many days before the year ends ...
const TERM_END_LEAD_DAYS = 30;
// ... until this many days after (a late raise still helps: the year just ended).
const LATE_RAISE_DAYS = 60;
const KEY_PREFIX = 'prepay-year-end:';
// Next year's term starts no earlier than this many days before this year ends (Customer 360
// starts it the day after; a second plan that began mid-year is not next year's prepay).
const NEXT_YEAR_START_SLACK_DAYS = 31;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RAISE_STATUSES = Object.freeze(['active', 'renewal_pending', 'renewed']);
const DECLINED_STATUSES = Object.freeze(['cancelled', 'canceled', 'switch_plan']);
const DECLINED_DECISIONS = Object.freeze(['cancel', 'switch_plan']);
const SKIPPED_VISIT_STATUSES = Object.freeze(['cancelled', 'skipped']);
const UNVERIFIED_CODE = 'RECURRING_BILLING_UNVERIFIED';
const DONE_WHEN = 'prepay_year_settled';

const STOPS = 'the plan stops booking';
const TERMITE_ENDS = 'termite coverage ends';
const CHECK_PRICE = "check the plan's visit price";

function alertKey(termId, termEnd) {
  return `${KEY_PREFIX}${termId}:${termEnd}`;
}

// The term id inside an open bell's key, or null when the key is not one of ours.
function termIdOfKey(key) {
  const id = String(key || '').slice(KEY_PREFIX.length).split(':')[0];
  return String(key || '').startsWith(KEY_PREFIX) && UUID_RE.test(id) ? id : null;
}

const usd = (value) => Number(value).toLocaleString('en-US', { style: 'currency', currency: 'USD' });

const dayDate = (day) => new Date(`${day}T12:00:00Z`);

function longDateET(day) {
  const at = dayDate(day);
  return Number.isNaN(at.getTime())
    ? String(day)
    : at.toLocaleDateString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', year: 'numeric' });
}

// The distinct series roots of the visits stamped to this term that are still on the calendar,
// narrowed to the ones that keep booking on their own (recurring_ongoing).
async function ongoingRoots(conn, termId) {
  const rows = await conn('scheduled_services as s')
    .where('s.annual_prepay_term_id', termId)
    .whereNotIn('s.status', SKIPPED_VISIT_STATUSES)
    .select(conn.raw('distinct coalesce(s.recurring_parent_id, s.id) as root_id'));
  const ids = rows.map((row) => row.root_id).filter(Boolean);
  if (!ids.length) return [];
  const ongoing = await conn('scheduled_services').whereIn('id', ids).where('recurring_ongoing', true).select('id');
  return ongoing.map((row) => row.id);
}

// What the nightly booking does once the year ends, in words a person can act on.
// Roots that fail the billing check stop booking; the rest bill their next visit's price.
// Anything the helpers cannot answer reads as "check the plan's visit price".
async function consequenceFor(conn, termId) {
  const roots = await ongoingRoots(conn, termId);
  if (!roots.length) return STOPS;
  const { seriesNextOccurrencesUnbillable, seriesNextOccurrencesPrice } = require('../routes/admin-schedule');
  let highest = null;
  for (const rootId of roots) {
    const verdict = await seriesNextOccurrencesUnbillable(conn, rootId);
    // The walk that could not finish comes back as a verdict too: it is unknown, not "stops".
    if (verdict && verdict.code === UNVERIFIED_CODE) return CHECK_PRICE;
    if (verdict) continue;
    const priced = await seriesNextOccurrencesPrice(conn, rootId);
    if (!priced || priced.unverified) return CHECK_PRICE;
    const price = Number(priced.price);
    if (!Number.isFinite(price) || price <= 0) return CHECK_PRICE;
    if (highest === null || price > highest) highest = price;
  }
  // The highest price the booking would put on any visit it books (seriesNextOccurrencesPrice takes the
  // maximum across the horizon, add-ons included), so the text says "up to", never "the next visit".
  return highest === null ? STOPS : `visits bill up to ${usd(highest)}`;
}

function customerName(row) {
  return fullName(row) || tidyName(row.company_name) || 'the customer';
}

// The headline and why once someone asked the customer on the year's last visit (prepaid-year-ask.js).
const ANSWERED = Object.freeze({
  yes: { action: (n) => `send ${n} next year's prepay`, why: (due) => `Said yes at the visit; the prepaid year ends ${due}.` },
  no: { action: (n) => `ask ${n} about paying per visit`, why: (due, then) => `Said no to next year at the visit; if nobody acts by ${due}, ${then}.` },
  unsure: { action: (n) => `call ${n} about next year's prepay`, why: (due, then) => `Unsure at the visit; if nobody acts by ${due}, ${then}.` },
});

const TERMITE_ANSWERED = Object.freeze({
  yes: { action: (n) => `send ${n} the termite plan invoice`, why: (due) => `Said yes to renewing at the visit; the termite plan ends ${due}.` },
  no: { action: (n) => `close out ${n}'s termite plan`, why: (due) => `Said no to renewing at the visit; the termite plan ends ${due}.` },
  unsure: { action: (n) => `call ${n} about the termite plan`, why: (due) => `Unsure at the visit; the termite plan ends ${due}.` },
});

function alertWords(row, due, consequence) {
  const answered = (row.annual_plan_version ? TERMITE_ANSWERED : ANSWERED)[row.next_year_answer];
  if (answered) return { actions: [answered.action], why: answered.why(due, consequence) };
  if (row.annual_plan_version) {
    return { actions: [(n) => `ask ${n} about the termite plan`], why: `Termite plan ends ${due}; if nobody acts, ${TERMITE_ENDS}.` };
  }
  return {
    actions: [(n) => `send ${n} next year's prepay`, (n) => `send ${n} a prepay invoice`],
    why: `Prepaid year ends ${due}; if nobody acts, ${consequence}.`,
  };
}

function alertSpec(row, consequence) {
  const { actions, why } = alertWords(row, shortDateET(dayDate(row.term_end)), consequence);
  return {
    area: 'Billing',
    action: fitAction('Billing', customerName(row), actions),
    why,
    severity: 'needs-you',
    link: `/admin/customers?customerId=${encodeURIComponent(row.customer_id)}`,
    subject: { type: 'customer', id: String(row.customer_id) },
    // Closes itself once next year is paid, the customer chose another plan, or the account ended.
    doneWhen: DONE_WHEN,
    who: 'person',
  };
}

function alertDetail(row) {
  const thisYear = row.prepay_amount != null && row.prepay_amount !== ''
    ? ` This year: ${usd(row.prepay_amount)}, ${longDateET(row.term_start)} to ${longDateET(row.term_end)}.`
    : ` This year: ${longDateET(row.term_start)} to ${longDateET(row.term_end)}.`;
  if (row.annual_plan_version) {
    return `The customer gets no text or email about this. Send the invoice from Customer 360 > Send annual prepay invoice, with the same termite service.${thisYear}`;
  }
  return "Next year's prepay = visits x visit price - 5% (e.g. $117 x 4 = $468 - 5% = $444.60). "
    + 'Send it from Customer 360 > Send annual prepay invoice. '
    + `If the customer declines, set billing to per application and check the plan's visit price.${thisYear}`;
}

// Why this year is settled, or null while it still needs a person.
function settledReason(row, laterPaidTerm) {
  if (row.customer_deleted_at) return 'customer_deleted';
  if (!row.annual_plan_version && row.billing_mode !== 'annual_prepay') return 'billing_mode_changed';
  if (DECLINED_DECISIONS.includes(row.renewal_decision) || DECLINED_STATUSES.includes(row.status)) return 'declined';
  if (laterPaidTerm) return 'next_year_paid';
  return null;
}

function inRaiseWindow(row, today) {
  const toEnd = Math.round((Date.parse(`${row.term_end}T12:00:00Z`) - Date.parse(`${today}T12:00:00Z`)) / 86400000);
  return toEnd <= TERM_END_LEAD_DAYS && toEnd >= -LATE_RAISE_DAYS;
}

function bellTerms(conn) {
  return conn('annual_prepay_terms as t')
    .join('customers as c', 'c.id', 't.customer_id')
    // A termite plan has no real end date until its stations are installed.
    .whereRaw('(t.annual_plan_version is null or t.renewed_from_term_id is not null or t.installation_anchored_at is not null)')
    .select(
      't.id', 't.annual_plan_version', 't.next_year_answer', 't.next_year_answered_at', 't.customer_id', 't.status', 't.renewal_decision', 't.prepay_amount', 't.coverage_service_type',
      conn.raw("to_char(t.term_start, 'YYYY-MM-DD') as term_start"),
      conn.raw("to_char(t.term_end, 'YYYY-MM-DD') as term_end"),
      'c.first_name', 'c.last_name', 'c.company_name', 'c.billing_mode', 'c.deleted_at as customer_deleted_at',
    );
}

// The years inside the raise window, plus every year that still has an open bell.
async function candidateTerms(conn, today, openTermIds = []) {
  return bellTerms(conn).where((scope) => {
    scope.whereRaw('t.term_end between ?::date - ?::int and ?::date + ?::int', [today, LATE_RAISE_DAYS, today, TERM_END_LEAD_DAYS]);
    if (openTermIds.length) scope.orWhereIn('t.id', openTermIds);
  });
}

// Terms that are paid and live, per customer, from the same query the completion gate and the term
// sweep share. An unpaid next-year term is not in it; isNextYearOf keeps termite and other years apart.
async function paidTermsByCustomer(conn, customerIds) {
  if (!customerIds.length) return new Map();
  const AnnualPrepayRenewals = require('./annual-prepay-renewals');
  const rows = await AnnualPrepayRenewals.coveredTermsAsOf(conn, null)
    .whereIn('t.customer_id', customerIds)
    .select('t.id', 't.customer_id', 't.coverage_service_type', 't.annual_plan_version', conn.raw("to_char(t.term_start, 'YYYY-MM-DD') as term_start"));
  const byCustomer = new Map();
  for (const row of rows) {
    const list = byCustomer.get(row.customer_id) || [];
    list.push(row);
    byCustomer.set(row.customer_id, list);
  }
  return byCustomer;
}

function shiftDay(day, days) {
  const at = dayDate(day);
  at.setUTCDate(at.getUTCDate() + days);
  return at.toISOString().slice(0, 10);
}

const coverageKey = (value) => String(value || '').trim().replace(/\s+/g, ' ').toLowerCase() || null;

function sameCoverageService(laterType, rowType) {
  const a = coverageKey(laterType);
  const b = coverageKey(rowType);
  if (!a || !b || a === b) return true;
  const { serviceMatchesCoverage } = require('./annual-prepay-renewals');
  return serviceMatchesCoverage({ service_type: laterType }, rowType);
}

// Next year's prepay for this year: another term starting no earlier than a month before this year
// ends, covering the same service when both terms name one (an unnamed coverage matches any).
// Matches variant labels ("Pest Control" vs "Quarterly Pest Control Service") via the shared
// serviceMatchesCoverage matcher from annual-prepay-renewals.js.
// A termite plan's year never counts as a pest or lawn prepay; a termite plan is followed by another
// termite plan year, or by a prepay the office sent that names the same termite service.
function sameProgram(later, row) {
  if (Boolean(later.annual_plan_version) === Boolean(row.annual_plan_version)) return true;
  return Boolean(row.annual_plan_version && later.coverage_service_type && row.coverage_service_type);
}

function isNextYearOf(later, row) {
  return later.id !== row.id
    && sameProgram(later, row)
    && later.term_start >= shiftDay(row.term_end, -NEXT_YEAR_START_SLACK_DAYS)
    && sameCoverageService(later.coverage_service_type, row.coverage_service_type);
}

const hasLaterPaidTerm = (row, byCustomer) => (byCustomer.get(row.customer_id) || [])
  .some((later) => isNextYearOf(later, row));

function consequenceOrCheck(conn, termId) {
  return consequenceFor(conn, termId).catch((err) => {
    logger.warn(`${LOG} term ${termId}: the visit price check failed: ${err.message}`);
    return CHECK_PRICE;
  });
}

async function raiseOne(conn, row) {
  return postBell(conn, row, await consequenceOrCheck(conn, row.id));
}

// The customer's answer rings now, at any distance from the year's end. It rewrites the year's one bell, even one the
// office already closed: the answer is news. The daily run then finds that bell standing and leaves it alone.
async function raiseAnswered(trx, termId, consequence) {
  const row = await bellTerms(trx).where('t.id', termId).first();
  return postBell(trx, row, consequence, {
    refreshOnDedupe: true, bumpOnRefresh: true, dedupeVersion: `answer:${row.next_year_answer}:${new Date(row.next_year_answered_at).getTime()}`,
  });
}

async function postBell(conn, row, consequence, refresh = {}) {
  // Throws on a rule break (the caller logs it per term): a malformed bell never goes out.
  const composed = composeAdminAlert(alertSpec(row, consequence));
  // Through the episode helper: a bell this job closed rings again when the year needs a person again
  // (next year's paid term refunded; a year end moved and moved back), while a person's own dismissal
  // of a year that is still unsettled stays dismissed.
  const posted = await AlertEpisodes.raiseAdminAlertWithReopen('billing', composed.headline, composed.why, {
    link: composed.link,
    bell: true,
    detail: alertDetail(row),
    dedupeKey: alertKey(row.id, row.term_end),
    metadata: { ...composed.metadata, customerId: row.customer_id, termId: row.id, termEnd: row.term_end },
    ...refresh,
    ...(conn.isTransaction ? { trx: conn } : {}),
  });
  return Boolean(posted?.rang);
}

async function runPrepayYearEndBell({ conn = db, today = etDateString() } = {}) {
  const openKeys = await AlertEpisodes.openAdminAlertKeys(conn, KEY_PREFIX);
  const rows = await candidateTerms(conn, today, [...new Set(openKeys.map(termIdOfKey).filter(Boolean))]);
  if (!rows.length && !openKeys.length) return { raised: 0, closed: 0 };
  const byCustomer = await paidTermsByCustomer(conn, [...new Set(rows.map((row) => row.customer_id))]);

  const currentKeys = new Set();
  const settledKeys = [];
  const open = [];
  for (const row of rows) {
    const key = alertKey(row.id, row.term_end);
    currentKeys.add(key);
    if (settledReason(row, hasLaterPaidTerm(row, byCustomer))) settledKeys.push(key);
    else if (RAISE_STATUSES.includes(row.status) && inRaiseWindow(row, today)) open.push(row);
  }
  // An open bell whose year is no longer keyed that way: the term is gone, became a termite plan, or its
  // end date moved (the moved year is raised under its new key above).
  const staleKeys = openKeys.filter((key) => !currentKeys.has(key));

  const closed = (settledKeys.length
    ? await AlertEpisodes.closeAdminAlertKeys(conn, settledKeys, DONE_WHEN, {
      resolution: "The prepaid year is settled: next year's prepay is paid, or the customer chose another plan.",
    })
    : 0) + (staleKeys.length
    ? await AlertEpisodes.closeAdminAlertKeys(conn, staleKeys, 'prepay_year_changed', {
      resolution: 'This prepaid year changed or no longer exists; a moved year end gets its own bell.',
    })
    : 0);

  let raised = 0;
  for (const row of open) {
    try {
      if (await raiseOne(conn, row)) raised += 1;
    } catch (err) {
      logger.warn(`${LOG} term ${row.id} failed: ${err.message}`);
    }
  }
  return { raised, closed };
}

module.exports = {
  runPrepayYearEndBell, raiseAnswered, consequenceOrCheck, isNextYearOf, TERM_END_LEAD_DAYS, LATE_RAISE_DAYS,
  _private: {
    alertKey, termIdOfKey, alertSpec, alertDetail, consequenceFor, ongoingRoots, settledReason, inRaiseWindow, hasLaterPaidTerm, isNextYearOf,
    STOPS, CHECK_PRICE, TERM_END_LEAD_DAYS, LATE_RAISE_DAYS,
  },
};
