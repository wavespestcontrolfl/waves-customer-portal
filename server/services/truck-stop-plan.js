/**
 * Where an extra stop (gas, a store) fits in a technician's day: the place that adds the least driving and makes no visit later
 * than it already is. Read-only, and no paid lookups: drive times are the app's own model, the one the day board draws with.
 */
const db = require('../models/db');
const RouteOptimizer = require('./route-optimizer');
const arrivalRoute = require('./scheduling/arrival-route');
const { dayStopsQuery, guardedCoordSelects } = require('./scheduling/day-stops');
const { loadDayBlocks } = require('./scheduling/day-blocks');
const { loadTechStartPoint } = require('./scheduling/tech-start-point');
const { bookedVisitOrLiveHoldByRealClock } = require('./scheduling/reservation-occupancy');
const { resolveTechRampMinutes } = require('./scheduling/tech-ramp');
const { dayDepartureMinutes } = require('./scheduling/departure-time');
const { effectiveWindowRange, simulateArrivalRoute } = require('./route-reorder-window-fit');
const { NOT_A_ROUTE_STOP_STATUSES } = require('./stops-ahead');
const propertySizing = require('./property-sizing-sync');

const STOP_MINUTES = 15;
const ERRAND = '__errand__';

function stopError(message, status = 409) {
  return Object.assign(new Error(message), { status, statusCode: status, isOperational: true });
}

// Why scheduling would not say where the van starts from.
function refusal(cause) {
  if (cause?.code === 'no_pin') return cause.startPoint ? 'The start point has no map location.' : 'A visit that day has no map location.';
  if (cause?.code === 'completed_no_time') return 'A finished visit has no end time.';
  return 'More than one visit is under way.';
}

// The rows scheduling plans a day with (arrival-route.js loadSavedRouteContext): booked visits and slots a customer is holding now,
// each with its property's measurements, which its job length comes from.
async function readRows({ technicianId, date, conn }) {
  const rows = await dayStopsQuery(conn, {
    dateStr: date, technicianId, excludeStatuses: NOT_A_ROUTE_STOP_STATUSES, includeTechRamp: true,
    select: [...arrivalRoute.COLUMNS.map((column) => `scheduled_services.${column}`), ...guardedCoordSelects(conn), ...arrivalRoute.CUSTOMER_PREMISE_ALIASES],
  }).where(bookedVisitOrLiveHoldByRealClock);
  await propertySizing.attachPropertySizing(conn, rows);
  return rows.map((row) => (row.customer_id ? { ...row, reservation_expires_at: null } : row));
}

/** The technician's day still to do, as the route simulation reads it. */
async function loadRouteDay({ technicianId, date, now = new Date(), conn = db }) {
  const [rows, blocks, home, leaves, rampExtraMinutes] = await Promise.all([
    readRows({ technicianId, date, conn }),
    loadDayBlocks(conn, { date, technicianId }),
    loadTechStartPoint(conn, technicianId),
    dayDepartureMinutes(conn),
    resolveTechRampMinutes(conn, technicianId),
  ]);
  if (!rows.some((row) => row.status !== 'completed')) throw stopError('No visits left that day.');
  const activeStop = await arrivalRoute.loadActiveStop(conn, rows, technicianId);
  const fail = {};
  const from = arrivalRoute.resolvePlacementOrigin({ date, now, home, activeStop, rampExtraMinutes }, false, leaves, null, rows, fail);
  const stops = from && arrivalRoute.groupRouteStops(from.pending);
  if (!stops) throw stopError(refusal(from ? { code: 'no_pin' } : fail.cause));
  return { stops, origin: { lat: Number(from.origin.lat), lng: Number(from.origin.lng) }, home, startMin: from.startMin, blocks: arrivalRoute.blockedIntervalsFor(blocks, technicianId) };
}

const hasPin = (block) => block.lat != null && block.lng != null;
const rangeOf = (stop) => stop.arrivalRange || effectiveWindowRange(stop);
const simulate = (day, seq, blocks = day.blocks) => simulateArrivalRoute(RouteOptimizer, rangeOf, seq, {
  startMin: day.startMin, origin: day.origin, end: day.home, reportLate: true, blockedIntervals: blocks,
});
const lateBy = (sim) => new Map(sim.arrivals.map((stop) => [stop.id, stop.lateMinutes]));

// No visit, and no timed reminder, later than it already was.
function nothingLater(before, after) {
  const [was, is] = [lateBy(before), lateBy(after)];
  const reminders = new Map((before.locatedBlockArrivals || []).map((block) => [block.id, block.lateMinutes]));
  return [...was].every(([id, late]) => is.get(id) <= late)
    && (after.locatedBlockArrivals || []).every((block) => block.lateMinutes <= (reminders.get(block.id) ?? 0));
}

// The stop as the schedule will hold it, a reminder with a time and a place, so what is checked here is what the board then draws.
function asReminder(place, startMin) {
  return {
    id: ERRAND, reminderId: ERRAND, source: 'calendar_reminder', lat: place.lat, lng: place.lng,
    startMin, reminderStartMin: startMin, endMin: startMin + STOP_MINUTES, durationMinutes: STOP_MINUTES,
  };
}

// The route as it will be saved can reach the stop later than planned: a reminder allows ten minutes, and it may fall after a visit it
// was planned before. What counts is when the van is really there: by closing, and in no blocked-off time.
function fitsAsSaved(sim, day, closes) {
  const stop = (sim.locatedBlockArrivals || []).find((block) => block.id === ERRAND);
  const blockedOff = day.blocks.filter((block) => !hasPin(block));
  return Boolean(stop) && stop.departureMin <= closes && !blockedOff.some((block) => stop.arrivalMin < block.endMin && stop.departureMin > block.startMin);
}

/** The best time for `place` ({ lat, lng, hours: [open, close] or null }): { startMin, addedMin }, or null when none fits. */
function bestSlot(day, place) {
  const before = simulate(day, day.stops);
  if (!before) return null;
  const errand = {
    id: ERRAND, lat: place.lat, lng: place.lng, estimated_duration_minutes: STOP_MINUTES,
    arrivalRange: place.hours ? { startMin: place.hours[0], endMin: place.hours[1] - STOP_MINUTES } : null,
  };
  const slots = [];
  for (let at = 0; at <= day.stops.length; at += 1) {
    const tried = simulate(day, [...day.stops.slice(0, at), errand, ...day.stops.slice(at)]);
    const arrival = tried?.arrivals.find((stop) => stop.id === ERRAND);
    if (!arrival || arrival.lateMinutes > 0) continue;
    const startMin = Math.ceil(arrival.arrivalMin / 5) * 5;
    const closes = place.hours?.[1] ?? 20 * 60;
    if (startMin + STOP_MINUTES > closes) continue;
    const after = simulate(day, day.stops, [...day.blocks, asReminder(place, startMin)]);
    if (after && nothingLater(before, after) && fitsAsSaved(after, day, closes)) slots.push({ startMin, addedMin: Math.max(0, Math.round(after.travelMin - before.travelMin)) });
  }
  return slots.sort((a, b) => a.addedMin - b.addedMin || a.startMin - b.startMin)[0] || null;
}

module.exports = { STOP_MINUTES, stopError, loadRouteDay, bestSlot };
