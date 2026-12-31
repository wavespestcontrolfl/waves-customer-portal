/**
 * Where an extra stop (gas, a store) fits in a technician's day: the place that adds the least driving with nobody reached later
 * (owner 2026-12-30: "It should not disrupt the flow of the schedule"). Read-only, and no paid lookups: drive times are the app's
 * own model, the one the day board draws with.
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
const { etDateString, etParts } = require('../utils/datetime-et');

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

const minuteOf = (now) => { const { hour, minute } = etParts(now); return hour * 60 + minute; };

/** The technician's day still to do, as the route simulation reads it. `without`: a stop of that day that is about to move. */
async function loadRouteDay({ technicianId, date, now = new Date(), without = null, conn = db }) {
  // One at a time: a save reads this inside its transaction, where two savepoints open at once undo each other.
  const rows = await readRows({ technicianId, date, conn });
  if (!rows.some((row) => row.status !== 'completed')) throw Object.assign(stopError('No visits left that day.'), { noVisits: true });
  const blocks = (await loadDayBlocks(conn, { date, technicianId })).filter((block) => !without || block.reminderId !== without);
  const home = await loadTechStartPoint(conn, technicianId);
  const leaves = await dayDepartureMinutes(conn);
  const rampExtraMinutes = await resolveTechRampMinutes(conn, technicianId);
  const activeStop = await arrivalRoute.loadActiveStop(conn, rows, technicianId);
  const fail = {};
  const from = arrivalRoute.resolvePlacementOrigin({ date, now, home, activeStop, rampExtraMinutes }, false, leaves, null, rows, fail);
  const stops = from && arrivalRoute.groupRouteStops(from.pending);
  if (!stops) throw stopError(refusal(from ? { code: 'no_pin' } : fail.cause));
  const free = activeStop ? from.startMin : minuteOf(now); // the visit under way is finished first
  return {
    stops, origin: { lat: Number(from.origin.lat), lng: Number(from.origin.lng) }, home, startMin: from.startMin,
    freeMin: date === etDateString(now) ? free : 0, blocks: arrivalRoute.blockedIntervalsFor(blocks, technicianId),
  };
}

const hasPin = (block) => block.lat != null && block.lng != null;
const rangeOf = (stop) => stop.arrivalRange || effectiveWindowRange(stop);
const simulate = (day, seq, blocks = day.blocks) => simulateArrivalRoute(RouteOptimizer, rangeOf, seq, {
  startMin: day.startMin, origin: day.origin, end: day.home, reportLate: true, blockedIntervals: blocks,
});
const reachedAt = (sim) => new Map(sim.arrivals.map((stop) => [stop.id, stop.arrivalMin]));

// Nobody reached later than without the stop, and no timed reminder later than it already was.
function nothingLater(before, after) {
  const [was, is] = [reachedAt(before), reachedAt(after)];
  const reminders = new Map((before.locatedBlockArrivals || []).map((block) => [block.id, block.lateMinutes]));
  return [...was].every(([id, minute]) => is.get(id) <= minute)
    && (after.locatedBlockArrivals || []).every((block) => block.lateMinutes <= (reminders.get(block.id) ?? 0));
}

// The stop as the schedule will hold it, a reminder with a time and a place, so what is checked here is what the board then draws.
function asReminder(place, startMin) {
  return {
    id: ERRAND, reminderId: ERRAND, source: 'calendar_reminder', lat: place.lat, lng: place.lng,
    startMin, reminderStartMin: startMin, endMin: startMin + place.minutes, durationMinutes: place.minutes,
  };
}

// The route as it will be saved can reach the stop later than planned: a reminder allows ten minutes, and it may fall after a visit it
// was planned before. What counts is when the van is really there: by closing, and in no blocked-off time.
function fitsAsSaved(sim, day, closes) {
  const stop = (sim.locatedBlockArrivals || []).find((block) => block.id === ERRAND);
  const blockedOff = day.blocks.filter((block) => !hasPin(block));
  return Boolean(stop) && stop.departureMin <= closes && !blockedOff.some((block) => stop.arrivalMin < block.endMin && stop.departureMin > block.startMin);
}

const errandAt = (place) => ({
  id: ERRAND, lat: place.lat, lng: place.lng, estimated_duration_minutes: place.minutes,
  arrivalRange: place.hours ? { startMin: place.hours[0], endMin: place.hours[1] - place.minutes } : null,
});

function slotBefore(day, place, before, at) {
  const tried = simulate(day, [...day.stops.slice(0, at), errandAt(place), ...day.stops.slice(at)]);
  const arrival = tried?.arrivals.find((stop) => stop.id === ERRAND);
  if (!arrival || arrival.lateMinutes > 0) return null;
  const startMin = Math.ceil(arrival.arrivalMin / 5) * 5;
  const closes = place.hours?.[1] ?? 20 * 60;
  if (startMin + place.minutes > closes) return null;
  const after = simulate(day, day.stops, [...day.blocks, asReminder(place, startMin)]);
  if (!after || !nothingLater(before, after) || !fitsAsSaved(after, day, closes)) return null;
  return { startMin, addedMin: Math.max(0, Math.round(after.travelMin - before.travelMin)) };
}

// A full day, before its first visit: there as the store opens, then on to the visits from the store. The van leaves earlier than
// usual that day. Done before its usual start, so every route reader draws the rest of the day as it was.
function openingSlot(day, place, before) {
  const opens = place.hours[0];
  const leaves = opens + place.minutes;
  const [{ driveMin }] = simulate({ ...day, startMin: 0 }, [errandAt(place)], []).arrivals;
  // Blocked-off time on the drive there too, and anywhere else to be first: that drive would start from there.
  const taken = day.blocks.some((block) => block.startMin < leaves && (hasPin(block) || block.endMin > opens - driveMin));
  if (taken || leaves > day.startMin || day.freeMin + driveMin > opens) return null;
  const after = simulate({ ...day, origin: place, startMin: leaves }, day.stops);
  if (!after || !nothingLater(before, after)) return null;
  return { startMin: opens, addedMin: Math.max(0, Math.round(driveMin + after.travelMin - before.travelMin)) };
}

/**
 * The best time for a stop: { startMin, addedMin }, or null when none fits. `hours`: [open, close], or null for gas. `minutes`: how
 * long it takes.
 */
function bestSlot(day, { minutes = STOP_MINUTES, ...where }) {
  const place = { ...where, minutes };
  const before = simulate(day, day.stops);
  if (!before) return null;
  const slots = [...day.stops, null].map((_, at) => slotBefore(day, place, before, at)).filter(Boolean);
  const [best] = slots.sort((a, b) => a.addedMin - b.addedMin || a.startMin - b.startMin);
  return best || (place.hours ? openingSlot(day, place, before) : null);
}

module.exports = { STOP_MINUTES, stopError, minuteOf, loadRouteDay, bestSlot };
