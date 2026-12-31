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
 * same-place rule (current-conflict.js samePlace: property, else the address with its unit). That rule reads a partial
 * address as a match, so one such row can match two different homes: stops share a key only when every one of them
 * matches exactly the same stops. An unclear home gets no key and is never joined.
 */
function withHomeKeys(stops, groups) {
  const leads = groups.map((g) => g[0].row);
  const matches = leads.map((row) => leads.filter((other) => (
    row.customer_id != null && String(other.customer_id) === String(row.customer_id) && samePlace(other, row)
  )).map((other) => String(other.id)).join('|'));
  const matchesOf = new Map(leads.map((row, i) => [String(row.id), matches[i]]));
  return stops.map((stop, i) => {
    const agreed = matches[i] && matches[i].split('|').every((id) => matchesOf.get(id) === matches[i]);
    return agreed ? { ...stop, homeKey: matches[i] } : stop;
  });
}

module.exports = { JOIN_MAX_EXTRA_MIN, JOIN_MAX_HOUSEHOLDS_PER_STAY, countSplitStays, joinSplits, withHomeKeys };
