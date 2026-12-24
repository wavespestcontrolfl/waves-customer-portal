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
const { dayDepartureMinutes } = require('./scheduling/departure-time');
const { effectiveWindowRange, simulateArrivalRoute } = require('./route-reorder-window-fit');
const { NOT_A_ROUTE_STOP_STATUSES } = require('./stops-ahead');
const { TERMINAL_ROW_STATUSES } = require('./visit-context/statuses');
const { etDateString, etParts } = require('../utils/datetime-et');

const STOP_MINUTES = 15;
const ERRAND = '__errand__';
const UNDER_WAY = ['en_route', 'on_site'];

function stopError(message, status = 409) {
  return Object.assign(new Error(message), { status, statusCode: status, isOperational: true });
}

const hasPin = (row) => Number.isFinite(parseFloat(row?.lat)) && Number.isFinite(parseFloat(row?.lng)) && Number(row.lat) !== 0;
const finishedAt = (row) => Date.parse(row.completed_at || row.check_out_time || row.actual_end_time || '') || 0;
const pointOf = (row) => ({ lat: Number(row.lat), lng: Number(row.lng) });

// Where the van is free from and when: the visit under way, else the last one finished today, else its start point.
async function departure({ rows, technicianId, home, date, now, conn }) {
  const leaves = await dayDepartureMinutes(conn);
  if (date !== etDateString(now)) return { origin: home, startMin: leaves };
  const { hour, minute } = etParts(now);
  const nowMin = hour * 60 + minute;
  const underWay = rows.find((row) => UNDER_WAY.includes(row.status) && hasPin(row));
  const last = rows.filter((row) => row.status === 'completed' && hasPin(row)).sort((a, b) => finishedAt(b) - finishedAt(a))[0];
  if (underWay) {
    const stamps = await arrivalRoute.loadActiveStop(conn, rows, technicianId) || {};
    return { origin: pointOf(underWay), startMin: arrivalRoute.activeStopFreeAt(underWay, stamps, last || home, date, nowMin, underWay.ramp_extra_minutes) };
  }
  return last ? { origin: pointOf(last), startMin: nowMin } : { origin: home, startMin: Math.max(leaves, nowMin) };
}

/** The technician's day still to do, as the route simulation reads it. */
async function loadRouteDay({ technicianId, date, now = new Date(), conn = db }) {
  const [rows, blocks, home] = await Promise.all([
    dayStopsQuery(conn, {
      dateStr: date, technicianId, excludeStatuses: NOT_A_ROUTE_STOP_STATUSES, includeTechRamp: true,
      select: [...arrivalRoute.COLUMNS.map((column) => `scheduled_services.${column}`), ...guardedCoordSelects(conn), ...arrivalRoute.CUSTOMER_PREMISE_ALIASES],
    }).whereNotNull('scheduled_services.customer_id'),
    loadDayBlocks(conn, { date, technicianId }),
    loadTechStartPoint(conn, technicianId),
  ]);
  const { origin, startMin } = await departure({ rows, technicianId, home, date, now, conn });
  const left = rows.filter((row) => !TERMINAL_ROW_STATUSES.includes(row.status) && row.status !== 'completed' && !UNDER_WAY.includes(row.status));
  if (!left.length && !rows.some((row) => UNDER_WAY.includes(row.status))) throw stopError('No visits left that day.');
  const stops = arrivalRoute.groupRouteStops(left);
  if (!stops) throw stopError('A visit that day has no map location.');
  return { stops, origin, home, startMin, blocks: arrivalRoute.blockedIntervalsFor(blocks, technicianId) };
}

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
    if (startMin + STOP_MINUTES > (place.hours?.[1] ?? 20 * 60)) continue;
    const after = simulate(day, day.stops, [...day.blocks, asReminder(place, startMin)]);
    if (after && nothingLater(before, after)) slots.push({ startMin, addedMin: Math.max(0, Math.round(after.travelMin - before.travelMin)) });
  }
  return slots.sort((a, b) => a.addedMin - b.addedMin || a.startMin - b.startMin)[0] || null;
}

module.exports = { STOP_MINUTES, stopError, loadRouteDay, bestSlot };
