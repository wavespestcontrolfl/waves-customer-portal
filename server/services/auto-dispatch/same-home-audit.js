'use strict';

/**
 * What the nightly audit says about the day re-plan's same-home bunching (GATE_DAY_REPLAN_JOIN_SAME_HOME, owner
 * 2026-12-28: "make sure the audit accounts for the bunching"). The re-plan records each try as `join.reason` in the
 * plan row's close_gaps; this only reads it. Reasons are codes: no customer data.
 */
const { fmtDate, newestPlanByTechDate } = require('./nightly-audit-phase1');

const NO_FIT = 'no order fit the locks, promised times and limits';
const LEFT_REASONS = {
  no_feasible_order: NO_FIT,
  same_home_still_split: NO_FIT,
  join_drive_over_limit: 'it would add more than 10 minutes of drive',
  join_ends_too_late: 'the day would end too late',
  join_moves_too_many: 'too many customers would get a new hour',
  overlaps_increased: 'it would double-book an hour',
  app_sim_rejects: 'the route check did not keep every arrival time',
  search_budget_exceeded: 'the search ran out of steps',
  join_failed: 'the check itself failed',
};
const leftReason = (reason) => LEFT_REASONS[reason] || 'it did not pass the checks';

function joinReasonOf(plan) {
  try {
    const record = typeof plan.close_gaps === 'string' ? JSON.parse(plan.close_gaps) : plan.close_gaps;
    return record?.join?.reason || null;
  } catch {
    return null;
  }
}

const techDayKey = (date, techId) => `${fmtDate(date)}|${techId || ''}`;

/** What became of one technician-day: 'joined', 'planned' (shadow), 'not_saved', 'left', or null when nothing was tried. */
function joinOutcome(plan) {
  if (plan.reason === 'same_home_joined' && plan.accepted === true) {
    if (plan.apply_status === 'applied') return 'joined';
    return plan.mode === 'shadow' ? 'planned' : 'not_saved';
  }
  return joinReasonOf(plan) ? 'left' : null;
}

/** The newest plan of each technician-day where bunching was tried. */
function summarizeJoins(allPlans, live) {
  const days = newestPlanByTechDate(allPlans)
    .map((p) => ({ key: techDayKey(p.service_date, p.technician_id), date: fmtDate(p.service_date), outcome: joinOutcome(p), reason: joinReasonOf(p) }))
    .filter((d) => d.outcome);
  return { live, days };
}

const dayCount = (n) => `${n} ${n === 1 ? 'day' : 'days'}`;

/** One sentence for the re-plan status line, or '' when bunching is off and did nothing. */
function formatJoinLine(joins) {
  if (!joins || (!joins.live && !joins.days.length)) return '';
  const of = (outcome) => joins.days.filter((d) => d.outcome === outcome);
  const parts = [];
  if (of('joined').length) parts.push(`put visits back to back on ${dayCount(of('joined').length)}`);
  if (of('planned').length) parts.push(`would put visits back to back on ${dayCount(of('planned').length)}`);
  if (of('not_saved').length) parts.push(`${dayCount(of('not_saved').length)} planned but not saved`);
  const why = new Map();
  for (const d of of('left')) why.set(leftReason(d.reason), (why.get(leftReason(d.reason)) || 0) + 1);
  for (const [text, n] of why) parts.push(`left ${dayCount(n)} as booked (${text})`);
  return ` Same-home bunching: ${parts.length ? parts.join('; ') : 'nothing to join'}.`;
}

/** For a split pair still on the schedule: why bunching left it, as { why, note }, or null when it was not tried. */
function splitJoinNote(joins, split) {
  const key = techDayKey(split.scheduled_date, split.technician_id);
  const day = (joins?.days || []).find((d) => d.key === key);
  if (day?.outcome === 'left') return { why: day.reason, note: ` Bunching left it: ${leftReason(day.reason)}.` };
  if (day?.outcome === 'not_saved') return { why: 'not_saved', note: ' Bunching found a fix that was not saved.' };
  return null;
}

/** The bunching step throwing never fails the night, so the audit is where it shows. */
function buildJoinFailureIssues(joins) {
  return (joins?.days || []).filter((d) => d.reason === 'join_failed').map((d) => ({
    type: 'same_home_join_failed', date: d.date, severity: 'medium',
    text: `Same-home bunching hit an error on ${d.date}. That day was planned without it.`,
  }));
}

module.exports = { summarizeJoins, formatJoinLine, splitJoinNote, buildJoinFailureIssues };
