'use strict';

/**
 * One line for the nightly audit: did past auto-dispatch moves pay off (owner 2026-12-29, "build both the gaps")?
 * A move is made because the visit adds less driving on its new day than on its old one. Once the visit is done, the
 * truck's GPS trips say what it really added: the drive to the visit, plus the drive to the next stop, less the drive the
 * truck would have made between those two places anyway (the scheduler's own estimate). The old day was never driven, so
 * its side stays the estimate the move was made on.
 * Read-only, $0. A part that fails says so and never costs the email.
 */
const logger = require('../logger');
const { driveMin, haversine } = require('./geo');
const { toDateStr } = require('./dates');
const { countList } = require('./skip-reasons-audit');
const { resolveVisitPin, visitsWithPins, MATCH_RADIUS_METERS } = require('../bouncie-visit-proof');
const { loadTripEndTimes } = require('../bouncie-mileage');
const { distanceMeters } = require('../gps-arrival-detector');
const { etDateString, addETDays } = require('../../utils/datetime-et');

const DAYS = 7;
// The next trip has to start where the last one ended, or a trip between them is missing.
const SAME_PLACE_MILES = 0.3;
const UNMEASURED_TEXT = {
  moved_again: 'moved again afterwards',
  no_estimate: 'saved as part of a bigger swap, with no estimate of its own',
  shared_stop: 'done with another visit at the same home',
  no_address: 'no map location for the address',
  no_trip: 'no matching GPS trip',
  more_drives: 'driven to more than once that day',
  no_order: 'the order of the GPS trips that day is not known',
};

const finite = (value) => (value != null && value !== '' && Number.isFinite(Number(value)) ? Number(value) : null);
const point = (lat, lng) => (finite(lat) == null || finite(lng) == null ? null : { lat: Number(lat), lng: Number(lng) });

// What the move was made on: the minutes the visit added on the old day and on the new one, from real roads when they were
// asked. null when they do not explain the saving the move was credited with (a swap or a cleared day is priced as a whole).
function estimateOf(move, savedMinutes) {
  const saved = savedMinutes(move);
  if (saved.pairKey || saved.minutes == null) return null;
  const snap = move.route_metrics_snapshot || {};
  for (const side of [snap.road, snap]) {
    const before = finite(side?.current_detour_minutes);
    const after = finite(side?.candidate_detour_minutes);
    if (before != null && after != null && Math.abs(before - after - saved.minutes) <= 1) return { before, after };
  }
  return null;
}

/** Minutes the visit really added to its day, or null when the trips around it are not all there. */
function drivenDetour(trips, isHere) {
  const at = trips.findIndex(isHere);
  const into = trips[at];
  const out = trips[at + 1];
  if (!into || !out) return null;
  const minutes = [finite(into.duration_minutes), finite(out.duration_minutes)];
  const [from, stop, leave, to] = [point(into.start_lat, into.start_lng), point(into.end_lat, into.end_lng),
    point(out.start_lat, out.start_lng), point(out.end_lat, out.end_lng)];
  if (minutes.includes(null) || ![from, stop, leave, to].every(Boolean)) return null;
  if (haversine(stop.lat, stop.lng, leave.lat, leave.lng) > SAME_PLACE_MILES) return null;
  return minutes[0] + minutes[1] - driveMin(from, to);
}

// Bunched onto another visit at the same home: one drive there for both means that this one added nothing. Two drives, or a
// move that was not made for that, cannot be split between the visits.
function sharedStop({ planned, estimate, arrivals }) {
  if (!arrivals) return { skip: 'no_trip' };
  return arrivals === 1 && estimate.after === 0 ? { planned, actual: estimate.before } : { skip: 'shared_stop' };
}

const hourOf = (time) => String(time || '').slice(0, 5);
// A move to another day is judged by its day and technician: the night re-plan re-times most visits before they are done,
// and the visit still adds its driving to that day (owner 2027-01-01). A move inside one day only changed the hour, so a
// later hour change undoes it.
const movedAgain = (move) => toDateStr(move.new_scheduled_date) !== toDateStr(move.scheduled_date)
  || String(move.new_technician_id || '') !== String(move.technician_id || '')
  || Boolean(toDateStr(move.old_scheduled_date) === toDateStr(move.new_scheduled_date)
    && move.new_window_start && hourOf(move.new_window_start) !== hourOf(move.window_start));

// Another truck can stop on the same street. A trip saved with no technician is the visit's when it is from that
// technician's truck.
const byTechnician = (move, imei) => (trip) => (trip.technician_id
  ? String(trip.technician_id) === String(move.technician_id || '')
  : Boolean(imei) && String(trip.vehicle_id) === imei);

// A trip that ended at the visit's own address. The mileage log tags a trip by the customer's main home, so for another
// property its tag can be wrong or missing: the address decides, and a trip tagged as somebody else's visit is not ours.
function endsHere(trip, { day, ids, pin, isOurs }) {
  if (toDateStr(trip.trip_date) !== day || !isOurs(trip) || (trip.job_id && !ids.includes(String(trip.job_id)))) return false;
  const end = point(trip.end_lat, trip.end_lng);
  return Boolean(end) && distanceMeters(pin.lat, pin.lng, end.lat, end.lng) <= MATCH_RADIUS_METERS;
}

function measure(move, { savedMinutes, tripsByDay, homes, pins }) {
  const id = String(move.scheduled_service_id);
  if (movedAgain(move)) return { skip: 'moved_again' };
  const estimate = estimateOf(move, savedMinutes);
  if (!estimate) return { skip: 'no_estimate' };
  const planned = estimate.before - estimate.after;
  const { pin, imei } = pins.get(id) || {};
  if (!pin) return { skip: 'no_address' };
  const shared = homes.shared.get(id);
  const ids = [...(homes.group.get(id) || [id]), ...(shared || [])];
  const isHere = (trip) => endsHere(trip, { day: toDateStr(move.scheduled_date), ids, pin, isOurs: byTechnician(move, imei) });
  const arrivals = tripsByDay.flat().filter(isHere).length;
  if (shared) return sharedStop({ planned, estimate, arrivals });
  // Left and came back: the drives in between are not all on record as this visit's.
  if (arrivals > 1) return { skip: 'more_drives' };
  const trips = tripsByDay.find((list) => list.some(isHere));
  if (trips?.some((trip) => !trip.endedAt)) return { skip: 'no_order' };
  const added = trips ? drivenDetour(trips, isHere) : null;
  return added == null ? { skip: 'no_trip' } : { planned, actual: estimate.before - added };
}

// The last move of each visit that is now done.
const loadDoneMoves = async (conn, from, to) => (await conn.raw(`
  SELECT * FROM (
    SELECT DISTINCT ON (l.scheduled_service_id) l.scheduled_service_id, l.old_scheduled_date, l.new_scheduled_date, l.new_technician_id, l.new_window_start,
      l.route_metrics_snapshot, l.constraints_checked, ss.scheduled_date, ss.technician_id, ss.window_start,
      c.first_name, c.last_name, c.city
    FROM auto_dispatch_audit_logs l JOIN scheduled_services ss ON ss.id = l.scheduled_service_id
    LEFT JOIN customers c ON c.id = ss.customer_id
    WHERE l.action = 'changed' AND ss.status = 'completed' AND ss.scheduled_date BETWEEN ? AND ?
    ORDER BY l.scheduled_service_id, l.created_at DESC, l.id
  ) done ORDER BY scheduled_date, scheduled_service_id`, [from, to])).rows;

// Other work done at the same home that day. A row of the same grouped visit moved with it, and the truck's trip may carry
// that row's id. A separate visit shares the stop, so its drive cannot be split between the two.
async function loadSameHome(conn, ids) {
  const { rows } = await conn.raw(`
    SELECT a.id, b.id AS other_id, COALESCE(b.visit_id = a.visit_id, false) AS same_visit
    FROM scheduled_services a JOIN scheduled_services b
      ON b.id <> a.id AND b.customer_id = a.customer_id AND b.scheduled_date = a.scheduled_date
      AND b.technician_id = a.technician_id AND b.status = 'completed'
      AND (b.visit_id = a.visit_id OR b.property_id IS NOT DISTINCT FROM a.property_id)
    WHERE a.id = ANY(?::uuid[])`, [ids]);
  const homes = { group: new Map(), shared: new Map() };
  for (const row of rows) {
    const id = String(row.id);
    if (row.same_visit) homes.group.set(id, [...(homes.group.get(id) || [id]), String(row.other_id)]);
    else homes.shared.set(id, [...(homes.shared.get(id) || []), String(row.other_id)]);
  }
  return homes;
}

const loadPins = async (conn, ids) => new Map((await visitsWithPins(conn).whereIn('ss.id', ids))
  .map((visit) => [String(visit.id), { pin: resolveVisitPin(visit), imei: String(visit.bouncie_imei || '').trim() }]));

// In the order they were driven. The log numbers trips as they are saved, and a trip can be saved late, so only the time
// each one ended says which came next.
async function loadTripsByDay(conn, from, to) {
  const rows = await conn('mileage_log').whereBetween('trip_date', [from, to])
    .select('bouncie_trip_id', 'vehicle_id', 'technician_id', 'trip_date', 'job_id', 'duration_minutes', 'start_lat', 'start_lng', 'end_lat', 'end_lng');
  const ends = await loadTripEndTimes(conn, rows);
  const trips = rows.map((trip) => ({ ...trip, endedAt: ends.get(String(trip.bouncie_trip_id))?.getTime() || null }))
    .sort((a, b) => a.endedAt - b.endedAt);
  const byDay = new Map();
  for (const trip of trips) {
    const key = `${trip.vehicle_id}|${toDateStr(trip.trip_date)}`;
    byDay.set(key, [...(byDay.get(key) || []), trip]);
  }
  return [...byDay.values()];
}

/** { measured: [{ move, planned, actual }], unmeasured: [{ code, count }] }, or null when the read failed. */
async function loadMovePayoff(conn, nowDate, { savedMinutes }) {
  try {
    const [from, to] = [etDateString(addETDays(nowDate, -DAYS)), etDateString(addETDays(nowDate, -1))];
    const moves = await loadDoneMoves(conn, from, to);
    if (!moves.length) return { measured: [], unmeasured: [] };
    const tripsByDay = await loadTripsByDay(conn, from, to);
    const ids = moves.map((move) => move.scheduled_service_id);
    const [homes, pins] = [await loadSameHome(conn, ids), await loadPins(conn, ids)];
    const results = moves.map((move) => ({ move, ...measure(move, { savedMinutes, tripsByDay, homes, pins }) }));
    const counts = new Map();
    for (const { skip } of results) if (skip) counts.set(skip, (counts.get(skip) || 0) + 1);
    return { measured: results.filter((result) => !result.skip),
      unmeasured: [...counts].map(([code, count]) => ({ code, count })).sort((a, b) => b.count - a.count || a.code.localeCompare(b.code)) };
  } catch (err) {
    logger.warn(`[auto-dispatch-audit] move payoff read failed (${err.code || err.name || 'error'})`);
    return null;
  }
}

const sum = (measured, key) => Math.round(measured.reduce((total, result) => total + result[key], 0));
const totalOf = (unmeasured) => unmeasured.reduce((total, reason) => total + reason.count, 0);
const minutesText = (minutes) => (minutes < 0 ? `added ${-minutes} min of driving` : `saved ${minutes} min of driving`);

/** One sentence or two for the email, or '' when no moved visit was done in the last week. */
function formatPayoffLine(payoff, { label, day }) {
  const head = `Did past moves pay off (visits done in the last ${DAYS} days)`;
  if (payoff === undefined) return '';
  if (!payoff) return `${head}: the answer could not be read.`;
  const { measured, unmeasured } = payoff;
  if (!measured.length && !unmeasured.length) return '';
  const missing = unmeasured.length ? ` Not measured (${totalOf(unmeasured)}): ${countList(unmeasured, (code) => UNMEASURED_TEXT[code])}.` : '';
  if (!measured.length) return `${head}: none could be measured.${missing}`;
  const cost = measured.filter((result) => Math.round(result.actual) < 0);
  const named = cost.map((result) => `${label(result.move)} on ${day(result.move.scheduled_date)} (${-Math.round(result.actual)} min more)`);
  return `${head}: ${measured.length} measured. By the truck's GPS they ${minutesText(sum(measured, 'actual'))}; the estimate was ${sum(measured, 'planned')} min saved.`
    + `${cost.length ? ` Cost driving instead: ${named.join(', ')}.` : ''}${missing}`;
}

/** One log line with minutes and counts, no customer data. */
function logMovePayoff(payoff, todayEt) {
  if (!payoff) return;
  const { measured, unmeasured } = payoff;
  logger.info(`[auto-dispatch-audit] payoff ${todayEt}: ${JSON.stringify({ measured: measured.length, planned_min: sum(measured, 'planned'),
    actual_min: sum(measured, 'actual'), cost_driving: measured.filter((result) => Math.round(result.actual) < 0).length,
    unmeasured: Object.fromEntries(unmeasured.map((reason) => [reason.code, reason.count])) })}`);
}

module.exports = { loadMovePayoff, formatPayoffLine, logMovePayoff };
