'use strict';
/**
 * Truck watch (owner 2026-12-27): three admin notifications about a technician's truck, from the Bouncie events already
 * in bouncie_webhook_log. Run by the 2-minute truck tick (time-tracking-crons.js). Fixed rules, no model call, nothing to
 * a customer or a technician, and no pay or visit is changed. Technicians only: the owner's own truck is never judged.
 *
 *   truck-not-started:  it is past the time to leave for the day's first stop and the truck has made no trip today.
 *                       Clears itself when the truck moves, a stop starts, or the stops are gone.
 *   truck-off-hours:    a finished drive on a day off, or outside work hours ("Personal use is not allowed").
 *   truck-extra-stops:  the morning after, one list of the stops that were nowhere we work.
 *
 * What a record cannot settle rings nothing: a tracker moved to this technician that day, hours nobody has set, a
 * home base not yet known.
 */
const db = require('../models/db');
const logger = require('./logger');
const ctx = require('./visit-gps-context');
const truckStops = require('./bouncie-truck-stops');
const { firstPresent, pointFromPayload, tripEndTime, tripStartTime } = require('./bouncie-payload');
const { distanceMeters, loadArrivalConfig } = require('./gps-arrival-detector');
const { kindOfPoint } = require('./trip-link');
const { loadDriveMinutes, scheduledSlotStartMs } = require('./no-show-tracking-rules');
const { absentTechDays, storedShift } = require('./technician-eligibility');
const { tellOffice } = require('./tech-alerts');
const { isStaffMaintenanceEnabled } = require('../middleware/staff-maintenance');
const { addETDays, endOfETDay, etDateString, etParts, formatETDayDate, formatETTime } = require('../utils/datetime-et');

const MIN = 60000;
const HOUR = 60 * MIN;
const NOT_STARTED = 'truck-not-started:';
// A trip reaches us a minute or two after it begins.
const START_GRACE_MS = 5 * MIN;
// Past the 2-hour arrival window the late-visit alert has it (no-show-detector.js).
const START_ALERT_LIFE_MS = 2 * HOUR;
// A parked truck sends nothing: a Monday to Thursday technician's is silent for three and a half days.
const SIGNAL_MAX_AGE_MS = 4 * 24 * HOUR;
// The unpaid drive in and drive home around the work day.
const DRIVE_IN_MS = 90 * MIN;
const DRIVE_HOME_MS = 60 * MIN;
const ENDED_LOOKBACK_MS = 15 * MIN;
// How late a trip's positions may come, as bouncie-truck-stops.js reads them.
const LATE_POSITIONS_MS = 12 * HOUR;
// A last position this close to the stated end is where the trip ended.
const LAST_POSITION_MS = 2 * MIN;
const OUTING_GAP_MS = 3 * HOUR;
const EXTRA_STOP_MINUTES = 15;
// The list of yesterday's stops goes out once, on the first tick of these Eastern hours.
const LIST_HOURS = [7, 8];
const NEAR_CUSTOMER_DEGREES = 0.15;

const dayLink = (day) => `/admin/dispatch?tab=schedule&date=${day}`;
const errTag = (err) => err?.code || err?.name || 'error';

/** Employees with a truck. The test login has no hire date. */
const trucks = (day) => db('technicians').where({ role: 'technician', active: true, employment_status: 'active' })
  .where('hire_date', '<=', day).whereRaw("NULLIF(TRIM(bouncie_imei), '') IS NOT NULL")
  .select('id', 'bouncie_imei', 'bouncie_imei_changed_at', 'shift_start', 'shift_end')
  .then((rows) => rows.map((row) => ({ ...row, imei: row.bouncie_imei.trim() })));

/** One technician's failed read never costs the others theirs. */
async function eachTruck(list, label, run) {
  let clean = true;
  for (const tech of list) {
    try {
      await run(tech);
    } catch (err) {
      clean = false;
      logger.error(`[truck-watch] ${label} failed for ${tech.id}: ${errTag(err)}`);
    }
  }
  return clean;
}

// ---------- the truck has not started ----------

async function hasStarted(tech, day, now) {
  const visit = await db('scheduled_services').where({ technician_id: tech.id, scheduled_date: day })
    .where((q) => q.whereIn('status', ['en_route', 'on_site', 'completed']).orWhereNotNull('arrived_at')).first('id');
  if (visit) return true;
  const { startMs, endMs } = ctx.etDayBounds(day);
  // The start event can come well before the trip's first positions.
  const starts = await db('bouncie_webhook_log').where({ vehicle_imei: tech.imei, event_type: 'trip-start' })
    .where('received_at', '>=', new Date(startMs)).where('received_at', '<=', now).select('payload');
  if (starts.some(({ payload }) => Date.parse(tripStartTime(payload)) >= startMs)) return true;
  const trips = await truckStops.loadTruckTrips(db, tech.imei, { fromMs: startMs, toMs: endMs, now: now.getTime() });
  return trips.some((trip) => trip.startMs >= startMs);
}

async function hasSignal(tech, now) {
  const seen = await db('vehicle_locations').where({ bouncie_imei: tech.imei })
    .where('updated_at', '>=', new Date(now.getTime() - SIGNAL_MAX_AGE_MS)).first('bouncie_imei');
  if (!seen) return false;
  const plug = await db('bouncie_webhook_log').where({ vehicle_imei: tech.imei }).whereIn('event_type', ['connect', 'disconnect'])
    .where('received_at', '>=', new Date(now.getTime() - SIGNAL_MAX_AGE_MS)).orderBy('id', 'desc').first('event_type');
  return plug?.event_type !== 'disconnect';
}

/** The day's first stop when it is time to have left for it, else null. */
async function dueFirstStop(visits, day, now) {
  const timed = visits.map((visit) => ({ id: String(visit.visit_id), startMs: scheduledSlotStartMs({ ...visit, scheduled_date: day }) }))
    .filter((visit) => visit.startMs != null).sort((a, b) => a.startMs - b.startMs);
  const [first] = timed;
  if (!first || now.getTime() > first.startMs + START_ALERT_LIFE_MS) return null;
  const minutes = (await loadDriveMinutes(db, [first.id], { now, maxAgeMs: SIGNAL_MAX_AGE_MS })).get(first.id);
  const leaveBy = minutes == null ? first.startMs : first.startMs - minutes * MIN + START_GRACE_MS;
  return now.getTime() >= leaveBy ? { ...first, minutes } : null;
}

async function watchFirstStop(tech, visits, day, now) {
  const first = await dueFirstStop(visits, day, now);
  if (!first || await hasStarted(tech, day, now)) return;
  const at = formatETTime(new Date(first.startMs));
  const signal = await hasSignal(tech, now);
  await tellOffice({
    technicianId: tech.id, key: `${NOT_STARTED}${tech.id}:${day}`, link: dayLink(day),
    say: (_who, name) => (signal ? `${name}'s truck hasn't moved` : `no signal from ${name}'s truck`),
    why: () => (signal
      ? `The first stop is at ${at}${first.minutes ? `, about ${Math.round(first.minutes)} min away` : ''}`
      : `The first stop is at ${at}, and the tracker may be unplugged`),
    // A phone that was off must not say it long after the truck left.
    expiresAt: new Date(now.getTime() + HOUR).toISOString(),
  });
}

/** Alerts that stopped being true: the truck moved, a stop started, or no stop is left today. */
async function clearStarted(list, stops, day, now) {
  const episodes = require('./admin-alert-episodes');
  const over = [];
  for (const key of await episodes.openAdminAlertKeys(db, NOT_STARTED)) {
    const tech = list.find((row) => key === `${NOT_STARTED}${row.id}:${day}`);
    if (!tech || !stops.has(String(tech.id)) || await hasStarted(tech, day, now)) over.push(key);
  }
  await episodes.closeAdminAlertKeys(db, over, 'truck_started', { now, resolution: 'The truck moved, or no stop is left today' });
}

async function watchStarts(now) {
  const day = etDateString(now);
  const list = await trucks(day);
  const stops = new Map();
  for (const visit of await require('./tech-open-visit-nudge').findOpenVisitsToday(endOfETDay(now))) {
    const id = String(visit.technician_id);
    stops.set(id, [...(stops.get(id) || []), visit]);
  }
  await clearStarted(list, stops, day, now);
  const away = await absentTechDays(db, { dateFrom: day, dateTo: day, includeOffDays: false });
  const due = list.filter((tech) => stops.has(String(tech.id)) && !away.has(`${tech.id}:${day}`)
    && !ctx.dayBeforeMapping(day, tech.bouncie_imei_changed_at));
  await eachTruck(due, 'first stop', (tech) => watchFirstStop(tech, stops.get(String(tech.id)), day, now));
}

// ---------- work hours ----------

const clockMs = (day, minutes) => scheduledSlotStartMs({ scheduled_date: day, window_start: `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}` });
const widest = (pick, values) => (values.length ? pick(...values) : null);

async function isDayOff(tech, day) {
  const away = await absentTechDays(db, { dateFrom: day, dateTo: day, technicianIds: [tech.id] });
  if (away.has(`${tech.id}:${day}`) || await require('./scheduling/blackout-dates').isBlackoutDate(day)) return true;
  return Boolean(await db('payroll_time_off').where({ technician_id: tech.id, work_date: day }).first('technician_id'));
}

/**
 * What the records say about one technician's day: { off, shifts, startMs, endMs }. A day off with a visit still on it
 * was worked. The start is known only from set shift hours, the end from set hours or a clock-out; visits widen both.
 */
async function workDay(tech, day, now) {
  const { startMs: dayStart, endMs: dayEnd } = ctx.etDayBounds(day);
  const visits = await db('scheduled_services').where({ technician_id: tech.id, scheduled_date: day })
    .whereNotIn('status', ['cancelled', 'rescheduled']).select('window_start');
  const entries = await db('time_entries').where({ technician_id: tech.id, entry_type: 'shift' }).whereNot({ status: 'voided' })
    .where('clock_in', '<', new Date(dayEnd)).where((q) => q.whereNull('clock_out').orWhere('clock_out', '>=', new Date(dayStart)))
    .select('clock_in', 'clock_out');
  const shifts = entries.map((entry) => ({ startMs: entry.clock_in.getTime(), endMs: (entry.clock_out || now).getTime() }));
  const set = require('../config/feature-gates').techShiftHoursLive() ? storedShift(tech) : null;
  const times = visits.map((visit) => scheduledSlotStartMs({ ...visit, scheduled_date: day })).filter((ms) => ms != null);
  const end = widest(Math.max, [...(set ? [clockMs(day, set.endMin)] : []), ...shifts.map((shift) => shift.endMs)]);
  return {
    off: !visits.length && await isDayOff(tech, day),
    shifts,
    startMs: set ? Math.min(clockMs(day, set.startMin), ...times) : null,
    endMs: end == null ? null : Math.max(end, ...times.map((ms) => ms + 2 * HOUR)),
  };
}

/** Is this moment outside the work day and the drives around it? Pure. */
function outsideWork({ off, shifts, startMs, endMs }, ms) {
  if (shifts.some((shift) => ms >= shift.startMs - DRIVE_IN_MS && ms <= shift.endMs + DRIVE_HOME_MS)) return false;
  if (off) return true;
  return (startMs != null && ms < startMs - DRIVE_IN_MS) || (endMs != null && ms > endMs + DRIVE_HOME_MS);
}

// ---------- places ----------

/** Fences and the arrival radius, the same ones the trip link judges a point by. */
const loadPlaces = async () => ({ fences: await ctx.loadFences(db), radius: (await loadArrivalConfig()).radiusMeters });
const homeOf = (tech, now) => ctx.loadHomeBase(db, tech.imei, now, tech.bouncie_imei_changed_at);

/** The nearest customer address to a point, within about ten miles: { city, meters }, or null. */
async function nearestCustomer({ lat, lng }) {
  const box = (query) => query.whereBetween('latitude', [lat - NEAR_CUSTOMER_DEGREES, lat + NEAR_CUSTOMER_DEGREES])
    .whereBetween('longitude', [lng - NEAR_CUSTOMER_DEGREES, lng + NEAR_CUSTOMER_DEGREES]).select('city', 'latitude', 'longitude');
  const pins = [...await box(db('customers').whereNull('deleted_at')), ...await box(db('customer_properties').where({ active: true }))]
    .map((row) => ({ city: String(row.city || '').trim(), meters: distanceMeters(lat, lng, Number(row.latitude), Number(row.longitude)) }));
  return pins.reduce((a, b) => (a && a.meters <= b.meters ? a : b), null);
}

/** Where the day's visits were booked, anyone's: a visit's own pin can differ from its customer's address. */
const visitPins = async (day) => (await db('scheduled_services').where({ scheduled_date: day }).whereNotNull('lat').select('lat', 'lng'))
  .map((row) => ctx.usablePin(row.lat, row.lng)).filter(Boolean);

const PLACE_WORDS = { business: 'at a Waves location', supplier: 'at a supplier' };
/** The words for a place we know, else undefined. Home comes first: a personal fence can be drawn around it. */
const knownPlace = (point, places, home) => (ctx.within(home, point, places.radius) ? 'at home' : PLACE_WORDS[kindOfPoint(point, { ...places, home })]);
const nearWords = (near) => (near?.city ? `near ${near.city}` : 'at an unknown place');
const mapLink = ({ lat, lng }) => `https://www.google.com/maps?q=${lat.toFixed(5)},${lng.toFixed(5)}`;

// ---------- a drive outside work hours ----------

/** Trips in time order -> each trip's outing: the first trip since the truck left home or stood still for 3 hours. Pure. */
function outingsOf(trips, isHome) {
  const first = new Map();
  let open = null;
  trips.forEach((trip, i) => {
    const rested = i > 0 && trip.startMs - trips[i - 1].endMs > OUTING_GAP_MS;
    if (!open || rested || isHome({ lat: trip.startLat, lng: trip.startLng })) open = trip.tripId;
    first.set(trip.tripId, open);
  });
  return first;
}

const tripIdOf = ({ payload }) => String(firstPresent(payload.transactionId, payload.transaction_id, payload.tripId, payload.trip_id) || '');

/**
 * Finished trips the tracker sent anything about in the last few minutes: trip id -> { endMs, point }, point null when not
 * sent. A trip's last positions can come hours after its end, so new positions bring the trip back.
 */
async function justEnded(tech, now) {
  const events = (types, ms) => db('bouncie_webhook_log').where({ vehicle_imei: tech.imei }).whereIn('event_type', types)
    .where('received_at', '>=', new Date(now.getTime() - ms)).where('received_at', '<=', now).select('payload');
  const heard = new Set((await events(['trip-data', 'trip-end'], ENDED_LOOKBACK_MS)).map(tripIdOf));
  if (!heard.size) return new Map();
  const ends = (await events(['trip-end'], LATE_POSITIONS_MS)).filter((row) => heard.has(tripIdOf(row)));
  return new Map(ends.map((row) => [tripIdOf(row), { endMs: Date.parse(tripEndTime(row.payload)), point: pointFromPayload(row.payload, 'trip-end') }]));
}

/** The trip with the end the tracker stated, or null while its last positions are still on their way. Pure. */
function finished(trip, end) {
  if (!end || !Number.isFinite(end.endMs)) return null;
  if (end.point) return { ...trip, endMs: end.endMs, endLat: Number(end.point.lat), endLng: Number(end.point.lng) };
  return end.endMs - trip.endMs <= LAST_POSITION_MS ? trip : null;
}

// Moving the truck in the driveway is not using it.
const isDrive = (trip) => trip.endMs - trip.startMs >= 10 * MIN || distanceMeters(trip.startLat, trip.startLng, trip.endLat, trip.endLng) >= 200;

async function watchDrives(tech, now, places) {
  const ended = await justEnded(tech, now);
  if (!ended.size) return;
  const trips = await truckStops.loadTruckTrips(db, tech.imei, { fromMs: now.getTime() - 24 * HOUR, toMs: now.getTime() + MIN, now: now.getTime() });
  const home = await homeOf(tech, now);
  const isHome = (point) => ctx.within(home, point, places.radius);
  const outings = outingsOf(trips, isHome);
  for (const trip of trips.map((row) => finished(row, ended.get(row.tripId))).filter((row) => row && isDrive(row))) {
    const day = etDateString(new Date(trip.startMs));
    if (ctx.dayBeforeMapping(day, tech.bouncie_imei_changed_at)) continue;
    const work = await workDay(tech, day, now);
    const end = { lat: trip.endLat, lng: trip.endLng };
    // On a work day, the way home is the way home however late it is; with no home known yet, nobody can tell.
    const wayHome = !work.off && (!home || (isHome(end) && !isHome({ lat: trip.startLat, lng: trip.startLng })));
    if (wayHome || !outsideWork(work, trip.startMs)) continue;
    const place = knownPlace(end, places, home) || nearWords(await nearestCustomer(end));
    const start = new Date(trip.startMs);
    await tellOffice({
      technicianId: tech.id, key: `truck-off-hours:${tech.id}:${outings.get(trip.tripId)}`, link: dayLink(day),
      say: (_who, name) => `${name} drove the truck ${work.off ? 'on a day off' : 'outside work hours'}`,
      why: () => `${formatETDayDate(start)}, ${formatETTime(start)} to ${formatETTime(new Date(trip.endMs))}, ended ${place}`,
      detail: `Where it ended: ${mapLink(end)}`,
    });
  }
}

// ---------- stops that were nowhere we work ----------

/** Yesterday's long stops that were not home, a customer, a supplier or one of our places, during the work day. */
async function extraStops(tech, day, now, places) {
  const { startMs, endMs } = ctx.etDayBounds(day);
  const { stops } = await truckStops.loadTruckDay(db, tech.imei, { fromMs: startMs, toMs: endMs, maxGapMeters: places.radius, now: now.getTime() });
  const long = stops.filter((stop) => stop.minutes >= EXTRA_STOP_MINUTES);
  const home = long.length ? await homeOf(tech, now) : null;
  if (!home) return [];
  const work = await workDay(tech, day, now);
  const booked = await visitPins(day);
  const extra = [];
  for (const stop of long) {
    // Outside work hours the drive itself was already told.
    if (outsideWork(work, stop.startMs) || knownPlace(stop, places, home)) continue;
    if (booked.some((pin) => ctx.within(pin, stop, places.radius))) continue;
    const near = await nearestCustomer(stop);
    if (!near || !ctx.isWithin(near.meters, places.radius)) extra.push({ ...stop, place: nearWords(near) });
  }
  return extra;
}

const stopLine = (stop) => `${formatETTime(new Date(stop.startMs))} for ${Math.round(stop.minutes)} min ${stop.place}`;

async function listStops(tech, day, now, places) {
  if (ctx.dayBeforeMapping(day, tech.bouncie_imei_changed_at)) return;
  const extra = await extraStops(tech, day, now, places);
  if (!extra.length) return;
  const saved = await tellOffice({
    technicianId: tech.id, key: `truck-extra-stops:${tech.id}:${day}`, link: dayLink(day),
    say: (_who, name) => `${name} made ${extra.length} stop${extra.length === 1 ? '' : 's'} not on the route`,
    why: () => `${formatETDayDate(new Date(extra[0].startMs))}: ${extra.map(stopLine).join(', ')}`,
    detail: extra.map((stop) => `${stopLine(stop)}: ${mapLink(stop)}`).join('\n'),
  });
  if (!saved) throw new Error('not saved');
}

let listedDay = null;
async function listYesterday(now) {
  const day = etDateString(addETDays(now, -1));
  if (listedDay === day || !LIST_HOURS.includes(etParts(now).hour)) return;
  const places = await loadPlaces();
  if (await eachTruck(await trucks(day), 'stop list', (tech) => listStops(tech, day, now, places))) listedDay = day;
}

/** The three watches. Silent in staff maintenance, like the rest of the tick. Never throws. */
async function runTruckWatch(now = new Date()) {
  if (isStaffMaintenanceEnabled()) return;
  const drives = async () => {
    const places = await loadPlaces();
    await eachTruck(await trucks(etDateString(now)), 'drive', (tech) => watchDrives(tech, now, places));
  };
  for (const [label, watch] of [['starts', watchStarts], ['drives', drives], ['stop list', listYesterday]]) {
    await watch(now).catch((err) => logger.error(`[truck-watch] ${label} failed: ${errTag(err)}`));
  }
}

module.exports = { runTruckWatch, outsideWork, outingsOf };
