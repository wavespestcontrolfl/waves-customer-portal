/**
 * Stop-number (route_order) horizon policy (owner 2026-11-29 /grill-me):
 * Days 0..14 ET (matching day-replan's 14-day horizon and Phase 1 Shared
 * Arrival Windows) carry clean 1..N stop numbers; days 15+ ET stay unnumbered
 * (route_order = NULL) so far-out days never accumulate stale or inverted
 * stop numbers before nightly routing reaches them.
 */
const { etDateString, addETDays } = require('../../utils/datetime-et');
const { dateOnlyString, validDateOnly } = require('../../utils/date-only');

const ROUTE_ORDER_HORIZON_DAYS = 14;

function routeOrderHorizonCutoff(now = new Date()) {
  return etDateString(addETDays(now, ROUTE_ORDER_HORIZON_DAYS));
}

function isBeyondRouteOrderHorizon(dateLike, now = new Date()) {
  const dateStr = dateOnlyString(dateLike);
  if (!validDateOnly(dateStr)) return false;
  return dateStr > routeOrderHorizonCutoff(now);
}

function isWithinRouteOrderHorizon(dateLike, now = new Date()) {
  return !isBeyondRouteOrderHorizon(dateLike, now);
}

function routeOrderValueForDate(dateLike, order, now = new Date()) {
  if (order == null) return null;
  return isBeyondRouteOrderHorizon(dateLike, now) ? null : order;
}

async function clearFarRouteOrderInUpdates(trx, { serviceId, updates, existingRow = null, now = new Date() }) {
  if (!updates || updates.route_order == null) return;
  const routeOrderDate = updates.scheduled_date
    || existingRow?.scheduled_date
    || (await trx('scheduled_services').where({ id: serviceId }).first('scheduled_date'))?.scheduled_date;
  if (isBeyondRouteOrderHorizon(routeOrderDate, now)) updates.route_order = null;
}

module.exports = {
  ROUTE_ORDER_HORIZON_DAYS,
  routeOrderHorizonCutoff,
  isBeyondRouteOrderHorizon,
  isWithinRouteOrderHorizon,
  routeOrderValueForDate,
  clearFarRouteOrderInUpdates,
};
