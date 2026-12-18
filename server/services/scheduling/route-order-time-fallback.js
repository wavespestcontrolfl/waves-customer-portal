/**
 * Route order time fallback (owner 2026-11-01, "build fixes", dispatch lane F1).
 *
 * When the save's route check REFUSES to place a visit (arrival_window,
 * route_unverified, ...), the visit used to keep route_order NULL, and every
 * reader of a day's stops (COALESCE(route_order, 999)) listed it last. This
 * builds the day's order from the arrival times alone: the technician's
 * numbered stops keep their order, and the visit goes in before the first of
 * them whose window starts later. Ordering only: no arrival simulation runs
 * (the check already refused). The window and co-visit rules are the ones
 * computeChronologicalRepair uses (route-reorder-window-fit.js).
 */
const { currentOrder, effectiveWindowRange, isCoVisitPair } = require('../route-reorder-window-fit');
const { optimizeSameHourTies, resolveLiveRouteInput } = require('./same-hour-tie-order');

// A completed stop or the stop under way is behind the technician: the visit never goes ahead of one
// (stops-ahead.js counts only the live stops numbered before a visit).
const DONE_OR_UNDER_WAY = ['completed', 'en_route', 'on_site'];

/** The ids of the target's technician day in the order to number them: the
 *  numbered stops of `rows` in their current order (the target's own stale
 *  number dropped), then the target placed by arrival window start, after
 *  every completed stop and the stop under way. A same-customer, same-window,
 *  same-pin sibling takes the target right after it. When the target joins an
 *  existing same-start-minute tie group, place it by shortest total path
 *  (prev -> tie group -> next) with arrival non-regression instead of blindly
 *  appending at the end of the hour (owner 2026-12-18). Stops with no number
 *  other than the target stay out of the list, so on a day with no other
 *  numbered stop the list is the target alone: the writer numbers nothing
 *  then (arrival-route.js placeByTimeAfterRefusal), because every reader
 *  already lists that day by arrival time. A target that is itself
 *  completed or under way keeps its number: null. */
function optimizeFallbackCandidate(candidate, range, { origin, startMin, blockedIntervals, date, now, departureMin }) {
  if (candidate.some(r => r && (r.auto_dispatch_locked || r.auto_dispatch_excluded))) return candidate;
  const optBase = {
    ...(Array.isArray(blockedIntervals) ? { blockedIntervals } : {}),
    minSavingMiles: 0,
    focusStartMin: range.startMin,
  };
  if (date && now) {
    const live = resolveLiveRouteInput(candidate, { day: date, now, home: origin, departureMin });
    if (!live) return candidate;
    const optimized = optimizeSameHourTies(live.rows, {
      ...optBase,
      origin: live.origin,
      end: live.end,
      startMin: Number.isFinite(startMin) ? Math.max(startMin, live.startMin) : live.startMin,
    });
    if (live.rows.length === candidate.length) return optimized.orderedRows;
    let idx = 0;
    return candidate.map(stop => (stop.status === 'completed' ? stop : optimized.orderedRows[idx++]));
  }
  return optimizeSameHourTies(candidate, {
    ...optBase,
    ...(origin ? { origin } : {}),
    ...(Number.isFinite(startMin) ? { startMin } : {}),
  }).orderedRows;
}

function timeFallbackOrder(rows, target, opts = {}) {
  if (DONE_OR_UNDER_WAY.includes(target.status)) return null;
  const mine = (rows || []).filter(row => row.technician_id === target.technician_id
    && row.reservation_expires_at == null && row.route_order != null && String(row.id) !== String(target.id));
  const candidate = currentOrder(mine);
  const floor = candidate.reduce((after, stop, i) => (DONE_OR_UNDER_WAY.includes(stop.status) ? i + 1 : after), 0);
  const range = effectiveWindowRange(target);
  const siblingIndex = candidate.findIndex(other => isCoVisitPair(effectiveWindowRange, other, target));
  let index = siblingIndex !== -1 ? siblingIndex + 1 : candidate.length;
  if (siblingIndex === -1 && range) {
    const later = candidate.findIndex((other, i) => i >= floor && effectiveWindowRange(other)?.startMin > range.startMin);
    if (later !== -1) index = later;
  }
  candidate.splice(Math.max(index, floor), 0, target);
  if (siblingIndex === -1 && range) {
    return optimizeFallbackCandidate(candidate, range, opts).map(stop => stop.id);
  }
  return candidate.map(stop => stop.id);
}

module.exports = { timeFallbackOrder };
