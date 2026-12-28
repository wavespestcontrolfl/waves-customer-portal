'use strict';

/**
 * The day re-plan's same-home rules (GATE_DAY_REPLAN_JOIN_SAME_HOME, owner 2026-12-28, "build the same-day bunching"):
 * which stops are one home, how many times a route goes back to a home, and how much a join may cost. Pure.
 */
const { samePlace } = require('../auto-dispatch/current-conflict');

// Most extra drive, and most extra time at the day's end, for a join.
const JOIN_MAX_EXTRA_MIN = 10;
const JOIN_MAX_HOUSEHOLDS_PER_STAY = 3;

/** Extra stays at homes visited more than once in `order` (stop indexes): 0 when every home's stops are back to back. */
function countSplitStays(stops, order) {
  const seen = new Set();
  let splits = 0;
  let prevHome = null;
  for (const idx of order) {
    const home = stops[idx].homeKey ?? null;
    if (home != null && home !== prevHome) {
      if (seen.has(home)) splits += 1;
      seen.add(home);
    }
    prevHome = home;
  }
  return splits;
}

/** Split stays today and in `plan`, for the join objective only. */
function joinSplits(ctx, plan) {
  if (ctx.joinLimit == null) return {};
  return { currentSplits: ctx.currentSplits, plannedSplits: plan?.splits ?? ctx.currentSplits };
}

/**
 * The planner stops with a `homeKey`: one customer's stops at one home share it. The home is the app's own
 * same-place rule (current-conflict.js samePlace: property, else the full address with its unit), so two units of one
 * building, or a home whose address is not known, are never read as one.
 */
function withHomeKeys(stops, groups) {
  const leads = groups.map((g) => g[0].row);
  const firstAtHome = (row) => leads.find((other) => String(other.customer_id) === String(row.customer_id) && samePlace(other, row));
  return stops.map((stop, i) => {
    const first = leads[i].customer_id == null ? null : firstAtHome(leads[i]);
    return first ? { ...stop, homeKey: String(first.id) } : stop;
  });
}

module.exports = { JOIN_MAX_EXTRA_MIN, JOIN_MAX_HOUSEHOLDS_PER_STAY, countSplitStays, joinSplits, withHomeKeys };
