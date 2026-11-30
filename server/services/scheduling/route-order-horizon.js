/**
 * Stop-number (route_order) horizon policy (owner 2026-11-29 /grill-me):
 * Days 0..14 ET (matching day-replan's 14-day horizon and Phase 1 Shared
 * Arrival Windows) carry clean 1..N stop numbers; days 15+ ET stay unnumbered
 * (route_order = NULL) so far-out days never accumulate stale or inverted
 * stop numbers before nightly routing reaches them.
 */
const { etDateString, addETDays, dateOnlyString } = require('../../utils/datetime-et');

const ROUTE_ORDER_HORIZON_DAYS = 14;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function routeOrderHorizonCutoff(now = new Date()) {
  return etDateString(addETDays(now, ROUTE_ORDER_HORIZON_DAYS));
}

function isBeyondRouteOrderHorizon(dateLike, now = new Date()) {
  const dateStr = dateOnlyString(dateLike);
  if (!dateStr || !ISO_DATE_RE.test(dateStr)) return false;
  return dateStr > routeOrderHorizonCutoff(now);
}

function isWithinRouteOrderHorizon(dateLike, now = new Date()) {
  return !isBeyondRouteOrderHorizon(dateLike, now);
}

function routeOrderValueForDate(dateLike, order, now = new Date()) {
  if (order == null) return null;
  return isBeyondRouteOrderHorizon(dateLike, now) ? null : order;
}

module.exports = {
  ROUTE_ORDER_HORIZON_DAYS,
  routeOrderHorizonCutoff,
  isBeyondRouteOrderHorizon,
  isWithinRouteOrderHorizon,
  routeOrderValueForDate,
};
