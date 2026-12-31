'use strict';

/**
 * Why the 4:10 AM run skipped visits, for the nightly audit (owner 2026-12-29: "skip reason line we do need"). The run
 * writes one 'skipped' decision row per visit (index.js logSkip); this only counts them by code. No customer data.
 * `total_evaluated` and `total_skipped` are separate groups: the visits looked at are their sum.
 */
const logger = require('../logger');

const UNREADABLE = 'a safety check could not be read';
const NO_DATE_LEFT = 'no allowed day left near its original date';
const STAFF_LOCK = 'staff locked it';
const STATUS_TEXT = 'its status does not allow a move';
const REASON_TEXT = {
  OFFICE_SHARED_HOUR: 'shares an hour with another customer, and a person placed at least one of them',
  CUSTOMER_ASKED_TIME: 'the customer asked for this time',
  WAVES_ASSESSMENT_FIXED: 'Waves Assessment',
  RECURRING_FIRST_VISIT: 'first visit of a plan',
  NON_RECURRING: 'extra visit added to a plan',
  MANUALLY_LOCKED: STAFF_LOCK,
  AUTO_DISPATCH_EXCLUDED: STAFF_LOCK,
  MULTI_HOUR_BLOCK: 'job over 2 hours',
  WITHIN_73H: 'less than 25 hours away',
  INSIDE_LOCK_WINDOW: 'too close to its date',
  TIER_LOCKED: 'too close to its date',
  REMINDER_SENT_FROZEN: 'reminder already sent',
  REMINDER_24H_OFF: '24-hour reminder is off',
  MOVE_LIMIT_REACHED: 'already moved the most times allowed',
  PACKAGE_VISIT1_PENDING: 'waiting on the first visit of its package',
  FLEX_WINDOW_EXHAUSTED: NO_DATE_LEFT,
  DRIFT_BUDGET_EXHAUSTED: NO_DATE_LEFT,
  RECURRING_PLAN_INACTIVE: 'plan is not active',
  CUSTOMER_INACTIVE: 'customer is not active',
  MISSING_GEO: 'address has no map point',
  NO_ARRIVAL_WINDOW: 'no arrival time',
  NO_PORTAL_PREFERENCES: 'no scheduling preferences saved',
  RESCHEDULE_REQUEST_PENDING: 'customer asked to reschedule',
  INVALID_STATUS: STATUS_TEXT,
  COMPLETED: STATUS_TEXT,
  CANCELLED: STATUS_TEXT,
  SKIPPED: STATUS_TEXT,
  PERSON_PLACED_UNKNOWN: UNREADABLE,
  REMINDER_STATUS_UNKNOWN: UNREADABLE,
  REMINDER_24H_UNKNOWN: UNREADABLE,
  SERIES_NEIGHBORS_UNKNOWN: UNREADABLE,
  DRIFT_ANCHOR_UNKNOWN: UNREADABLE,
  MOVE_COUNT_UNKNOWN: UNREADABLE,
  BOUNCE_HISTORY_UNKNOWN: UNREADABLE,
};
const reasonText = (code) => REASON_TEXT[code] || String(code).toLowerCase().replace(/_/g, ' ');

/** "20 first visit of a plan; 3 staff locked it", most first; codes with the same wording count together. */
function countList(reasons, textOf) {
  const counts = new Map();
  for (const { code, count } of reasons) counts.set(textOf(code), (counts.get(textOf(code)) || 0) + count);
  return [...counts].sort((a, b) => b[1] - a[1]).map(([text, n]) => `${n} ${text}`).join('; ');
}

/** The run's skips as [{ code, count }], most first; [] without a run, null when the read failed (never fails the audit). */
async function loadSkipReasons(conn, run) {
  if (!run) return [];
  try {
    const rows = await conn('auto_dispatch_audit_logs')
      .where({ auto_dispatch_run_id: run.id, action: 'skipped' })
      .groupBy('reason_code')
      .select('reason_code')
      .count('* as visits');
    return rows
      .map((r) => ({ code: r.reason_code || 'NO_REASON_RECORDED', count: Number(r.visits) }))
      .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));
  } catch (err) {
    logger.warn(`[auto-dispatch-audit] skip reasons read failed (${err.code || err.name || 'error'})`);
    return null;
  }
}

function skipTotals(run) {
  const skipped = Number(run?.total_skipped) || 0;
  return { skipped, visits: skipped + (Number(run?.total_evaluated) || 0) };
}

/** One sentence for the email, or '' when nothing was skipped. */
function formatSkipLine({ run, skipReasons }) {
  const { skipped, visits } = skipTotals(run);
  if (!skipped) return '';
  const head = `Why skipped (${skipped} of ${visits} visits)`;
  if (!skipReasons) return `${head}: the reasons could not be read.`;
  const missing = skipped - skipReasons.reduce((sum, r) => sum + r.count, 0);
  const all = missing > 0 ? [...skipReasons, { code: 'NO_REASON_RECORDED', count: missing }] : skipReasons;
  return `${head}: ${countList(all, reasonText)}.`;
}

/** One log line with the count per reason code, so the reasons can be read from the logs. */
function logSkipReasons({ run, skipReasons }, todayEt) {
  if (!run || !skipReasons) return;
  const { skipped, visits } = skipTotals(run);
  const byCode = Object.fromEntries(skipReasons.map((r) => [r.code, r.count]));
  logger.info(`[auto-dispatch-audit] skips ${todayEt}: ${skipped} of ${visits} ${JSON.stringify(byCode)}`);
}

module.exports = { REASON_TEXT, reasonText, countList, loadSkipReasons, formatSkipLine, logSkipReasons };
