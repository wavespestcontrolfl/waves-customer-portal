'use strict';

/**
 * Trip link (owner "TRIP LINK" and "BOTH" 2026-10-26).
 *
 * Links each Bouncie trip and truck stop to the completed visit it served, and stores, per visit, the truck's GPS
 * arrival and departure, the GPS minutes on site, and the drive minutes and miles that got it there
 * (visit_gps_legs); and, per trip, where it ended and a business / personal SUGGESTION (trip_links). The per-tech
 * job cost reads visit_gps_legs; the mileage review may read the suggestions.
 *
 * SHADOW DATA ONLY. This file writes visit_gps_legs and trip_links and nothing else: never mileage_log,
 * scheduled_services, job_costs, customer pins or alerts, and it sends nothing.
 *
 * One ET day, one technician at a time:
 *   1. The vehicle's stops that start that day (a gap of 5+ minutes between two trips, bouncie-truck-stops.js) and
 *      its trips that end that day: a trip belongs to the day of the stop it ends at, so a drive across midnight and
 *      the stop it reaches stay on one day.
 *   2. The technician's COMPLETED visits WORKED that day (WORKED_AT: a visit closed out on a later day belongs to the
 *      day the truck was there), one physical visit per visit_id group; destination as the pin check resolves it
 *      (visit-gps-context.js), else the home the visit was booked at (servedPin).
 *   3. Match a visit to the stop inside the GPS arrival radius of its destination that overlaps the visit window
 *      [ (arrived_at or completed_at) - WINDOW_BEFORE_MIN, completed_at + WINDOW_AFTER_MIN ]: greatest overlap,
 *      then the start nearest the arrival stamp; still equal = 'ambiguous'. Several visits on one stop split its minutes.
 *      No such stop: a shorter one in the window (SHORT_STOP_MIN), then the day's longest stop at the home, because a
 *      visit closed out hours later with no arrival stamp has a window around the closing, not around the visit.
 *   4. Drive leg: from the end of the previous stop of the day (the day's first trip start for the first stop) to the
 *      stop's start. Trips inside that interval give the miles (NULL when one has no mileage_log row).
 *   5. Every trip gets what its end is and a purpose suggestion.
 * A day that starts before the technician's tracker was remapped is not judged (visits there are 'no_vehicle').
 * A re-run replaces the day, in one transaction per technician-day.
 */
const db = require('../models/db');
const logger = require('./logger');
const { distanceMeters, loadArrivalConfig } = require('./gps-arrival-detector');
const truckStops = require('./bouncie-truck-stops');
const ctx = require('./visit-gps-context');
const { etDateString, addETDays } = require('../utils/datetime-et');

const LOG = '[trip-link]';
// A new version makes the nightly run link the unmatched visits of the last LATE_CLOSE_DAYS again, once.
const ALGORITHM_VERSION = 2;
// The visit window: a stop counts for a visit when it overlaps [anchor - 120 min, completed_at + 30 min], where the
// anchor is the arrival stamp (else the completion stamp).
const WINDOW_BEFORE_MIN = 120;
const WINDOW_AFTER_MIN = 30;
// The nightly run also links again a day with a completed visit that has no row yet, up to this many days back, and at
// most this many such days a night (newest first; the rest the next nights).
const LATE_CLOSE_DAYS = 120;
const LATE_DAYS_PER_NIGHT = 31;
// A stop shorter than MIN_STOP_MINUTES counts only for a visit at that home that has no longer one in its window.
const SHORT_STOP_MIN = 2;
// When a visit was worked: its arrival stamp, else its completion stamp, but never a day after the visit's own (closed out later).
const WORKED_AT = `COALESCE(s.arrived_at, LEAST(s.completed_at, (s.scheduled_date + time '12:00') AT TIME ZONE 'America/New_York'))`;
const MS_PER_MIN = 60000;
const INSERT_CHUNK = 200;
const SAME_PIN_METERS = 30;

// The key of the completed visits that have no technician: they are recorded as 'no_vehicle' rows with no technician.
const UNASSIGNED = 'unassigned';
const NO_TECHNICIAN = { id: null, imei: '', changedAt: null };

const round = (value, places) => {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
};
const ms = (value) => (value ? new Date(value).getTime() : NaN);

// ---------- pure rules ----------

/**
 * What a point is: the nearest active fence it stands in (its type; inside the fence's own radius, else the arrival
 * radius when the fence has none), else the home base, else 'other'.
 */
function kindOfPoint(point, { radius, fences, home }) {
  let best = null;
  for (const fence of fences) {
    const d = distanceMeters(fence.lat, fence.lng, point.lat, point.lng);
    if (!ctx.isWithin(d, fence.radius > 0 ? fence.radius : radius)) continue;
    if (!best || d < best.d) best = { d, type: fence.type };
  }
  if (best) return best.type;
  return ctx.within(home, point, radius) ? 'home' : 'other';
}

/** The window one physical visit (all its members) may have been on site, and the stamp a tie is broken against. */
function visitWindow(members) {
  // A visit closed on a later day is stamped complete at noon of its own day: before an afternoon arrival that is no end, the arrival is.
  const completed = members.map((m) => (ms(m.arrived_at) > ms(m.completed_at) ? ms(m.arrived_at) : ms(m.completed_at))).filter(Number.isFinite);
  const anchors = members.map((m) => ms(m.arrived_at || m.completed_at)).filter(Number.isFinite);
  if (!completed.length) return null;
  const completedMs = Math.max(...completed);
  const anchorMs = anchors.length ? Math.min(...anchors) : completedMs;
  return {
    anchorMs,
    startMs: Math.min(anchorMs, completedMs) - WINDOW_BEFORE_MIN * MS_PER_MIN,
    endMs: completedMs + WINDOW_AFTER_MIN * MS_PER_MIN,
  };
}

const overlapMs = (stop, window) => Math.max(0, Math.min(stop.endMs, window.endMs) - Math.max(stop.startMs, window.startMs));

/**
 * The stop one physical visit was at.
 * @returns {{status:'matched', index:number, distanceM:number} | {status:'no_destination'|'no_stop'|'ambiguous'}}
 */
function matchVisit({ destination, window, stops, radius }) {
  if (!destination) return { status: 'no_destination' };
  if (!window) return { status: 'no_stop' };
  const candidates = [];
  stops.forEach((stop, index) => {
    const distanceM = distanceMeters(destination.lat, destination.lng, stop.lat, stop.lng);
    const overlap = overlapMs(stop, window);
    if (ctx.isWithin(distanceM, radius) && overlap > 0) {
      candidates.push({ index, distanceM, overlap, gap: Math.abs(stop.startMs - window.anchorMs) });
    }
  });
  if (!candidates.length) return { status: 'no_stop' };
  candidates.sort((a, b) => b.overlap - a.overlap || a.gap - b.gap);
  if (candidates.length > 1 && candidates[0].overlap === candidates[1].overlap && candidates[0].gap === candidates[1].gap) {
    return { status: 'ambiguous' };
  }
  return { status: 'matched', index: candidates[0].index, distanceM: candidates[0].distanceM };
}

/** The stop of one physical visit: in its window, else a short one in its window, else the day's longest at the home. */
function findStop(group, { stops, radius, day }) {
  const window = visitWindow(group.members);
  const long = stops.filter((stop) => stop.minutes >= truckStops.MIN_STOP_MINUTES);
  const tries = [[long, window], [stops, window], [long, window && day && { ...day, anchorMs: window.anchorMs }]];
  let first = null;
  for (const [list, when] of tries) {
    const match = matchVisit({ destination: group.destination, window: when, stops: list, radius });
    if (match.status === 'matched') return { ...match, stop: list[match.index] };
    first = first || match;
    if (match.status === 'ambiguous') return match;
  }
  return first;
}

/**
 * The drive that ended at stops[index]: from the end of the previous stop (the day's first trip start for the first
 * stop) to this stop's start. `kinds[i]` says what stop i is.
 */
function driveLeg({ index, stops, trips, kinds, mileageByTrip, radius, home }) {
  const stop = stops[index];
  let fromMs;
  let fromKind;
  if (index > 0) {
    fromMs = stops[index - 1].endMs;
    fromKind = kinds[index - 1];
  } else {
    const first = trips[0];
    fromMs = first ? first.startMs : stop.startMs;
    fromKind = first && ctx.within(home, { lat: first.startLat, lng: first.startLng }, radius) ? 'home' : 'day_start';
  }
  const inside = trips.filter((trip) => trip.startMs >= fromMs && trip.endMs <= stop.startMs);
  const known = inside.map((trip) => mileageByTrip.get(trip.tripId));
  const miles = inside.length && known.every((row) => row && row.miles != null)
    ? round(known.reduce((sum, row) => sum + row.miles, 0), 2) : null;
  return {
    driveMinutes: round(Math.max(0, stop.startMs - fromMs) / MS_PER_MIN, 2),
    driveMiles: miles,
    driveFromKind: fromKind,
    driveTripIds: inside.map((trip) => trip.tripId),
  };
}

const purposeFor = (kind) => {
  if (kind === 'visit' || kind === 'supplier' || kind === 'business') return 'business';
  return kind === 'personal' ? 'personal' : 'unclassified';
};

/**
 * One technician-day, pure. `groups` are the physical visits ({ key, members, destination }); `trips` the day's
 * trips (those that END that day) in time order; `stops` the day's stops (those that START that day) in time order;
 * `mileageByTrip` a Map tripId -> { id, miles }; `day` the ET day { startMs, endMs }, the last place to look for a stop.
 * @returns {{legs:object[], links:object[]}} legs: one per member service; links: one per trip
 */
function computeDay({ groups, trips, stops: parked, mileageByTrip = new Map(), radius, fences = [], home = null, day = null }) {
  const found = groups.map((group) => ({ group, ...findStop(group, { stops: parked, radius, day }) }));
  const visited = new Set(found.map((match) => match.stop));
  const stops = parked.filter((stop) => stop.minutes >= truckStops.MIN_STOP_MINUTES || visited.has(stop));
  const matches = found.map((match) => ({ ...match, index: stops.indexOf(match.stop) }));
  const usersOfStop = new Map();
  for (const m of matches) {
    if (m.status === 'matched') usersOfStop.set(m.index, [...(usersOfStop.get(m.index) || []), m.group]);
  }
  const kinds = stops.map((stop, index) => (usersOfStop.has(index) ? 'visit' : kindOfPoint(stop, { radius, fences, home })));

  const legs = [];
  for (const m of matches) {
    const base = { leg_group_key: m.group.key, status: m.status, shared_stop_count: 1 };
    if (m.status !== 'matched') {
      for (const member of m.group.members) legs.push({ scheduled_service_id: member.id, ...base });
      continue;
    }
    const stop = stops[m.index];
    const sharers = usersOfStop.get(m.index).length;
    const leg = driveLeg({ index: m.index, stops, trips, kinds, mileageByTrip, radius, home });
    for (const member of m.group.members) {
      legs.push({
        scheduled_service_id: member.id,
        ...base,
        gps_arrived_at: new Date(stop.startMs),
        gps_departed_at: new Date(stop.endMs),
        // A short stop proves the drive, not the time on the job: the truck may have been moved.
        gps_on_site_minutes: stop.minutes >= truckStops.MIN_STOP_MINUTES ? round(stop.minutes / sharers, 2) : null,
        shared_stop_count: sharers,
        drive_minutes: leg.driveMinutes,
        drive_miles: leg.driveMiles,
        drive_from_kind: leg.driveFromKind,
        drive_trip_ids: leg.driveTripIds,
        match_distance_m: round(m.distanceM, 1),
      });
    }
  }

  const stopStartingAt = new Map(stops.map((stop, index) => [stop.startMs, index]));
  const links = trips.map((trip) => {
    const stopIndex = stopStartingAt.get(trip.endMs);
    const visitGroup = stopIndex != null ? usersOfStop.get(stopIndex)?.[0] : null;
    const endsAt = visitGroup ? 'visit' : kindOfPoint({ lat: trip.endLat, lng: trip.endLng }, { radius, fences, home });
    return {
      bouncie_trip_id: trip.tripId,
      ends_at_kind: endsAt,
      ends_at_scheduled_service_id: visitGroup ? visitGroup.members[0].id : null,
      suggested_purpose: purposeFor(endsAt),
    };
  });
  return { legs, links };
}

// ---------- reads ----------

/**
 * Where the truck went for a visit. The pin check's own answer first. That one withholds a visit at another home than
 * the customer's main one; here that home's pin is enough, or the visit's own pin when it is not a copy of the main one
 * (a wrong pin costs nothing: a visit matches only where the truck really parked).
 */
function servedPin(visit) {
  const booked = ctx.destinationOf(visit);
  if (booked) return booked;
  const elsewhere = visit.property_id != null && String(visit.property_id) !== String(visit.primary_property_id);
  const home = elsewhere ? ctx.usablePin(visit.visit_property_latitude, visit.visit_property_longitude) : null;
  if (home) return home;
  const own = ctx.usablePin(visit.service_lat, visit.service_lng);
  const main = ctx.usablePin(visit.customer_latitude, visit.customer_longitude);
  return own && !ctx.within(main, own, SAME_PIN_METERS) ? own : null;
}

function groupVisits(visits) {
  const groups = new Map();
  for (const visit of visits) {
    const key = visit.visit_id ? String(visit.visit_id) : String(visit.id);
    const id = `${visit.technician_id}|${key}`;
    const group = groups.get(id) || { key, technicianId: visit.technician_id, members: [] };
    group.members.push(visit);
    groups.set(id, group);
  }
  // Members in a fixed order (earliest completed, then id): the first one is the visit trip_links points at.
  const byCompleted = (a, b) => ms(a.completed_at) - ms(b.completed_at) || (String(a.id) < String(b.id) ? -1 : 1);
  return [...groups.values()].map((group) => {
    const members = [...group.members].sort(byCompleted);
    return { ...group, members, destination: members.map(servedPin).find(Boolean) || null };
  });
}

async function loadMileage(conn, tripIds) {
  const byTrip = new Map();
  for (let i = 0; i < tripIds.length; i += 500) {
    const rows = await conn('mileage_log').whereIn('bouncie_trip_id', tripIds.slice(i, i + 500))
      .select('id', 'bouncie_trip_id', 'distance_miles');
    for (const row of rows) {
      byTrip.set(String(row.bouncie_trip_id), { id: row.id, miles: row.distance_miles == null ? null : Number(row.distance_miles) });
    }
  }
  return byTrip;
}

// ---------- the write: one transaction per technician-day ----------

async function writeTechnicianDay(conn, { day, bounds, technicianId, imei, legRows, linkRows }) {
  await conn.transaction(async (trx) => {
    for (let i = 0; i < legRows.length; i += INSERT_CHUNK) {
      await trx('visit_gps_legs').insert(legRows.slice(i, i + INSERT_CHUNK)).onConflict('scheduled_service_id').merge();
    }
    for (let i = 0; i < linkRows.length; i += INSERT_CHUNK) {
      await trx('trip_links').insert(linkRows.slice(i, i + INSERT_CHUNK)).onConflict('bouncie_trip_id').merge();
    }
    // A re-run replaces the day: rows for visits no longer worked here, or trips no longer read, go. The day's links
    // of this technician go too when the technician has no usable tracker any more (imei null: every one of them).
    await trx('visit_gps_legs').where({ technician_id: technicianId, service_date: day })
      .whereNotIn('scheduled_service_id', legRows.map((row) => row.scheduled_service_id)).del();
    await trx('trip_links')
      .where('trip_end', '>=', new Date(bounds.startMs)).where('trip_end', '<', new Date(bounds.endMs))
      .where(function ofThisDay() {
        this.where({ technician_id: technicianId });
        if (imei) this.orWhere({ vehicle_imei: imei });
      })
      .whereNotIn('bouncie_trip_id', linkRows.map((row) => row.bouncie_trip_id)).del();
  });
}

/** One vehicle's day: its trips, stops, the mileage rows of those trips and its home base. */
async function readVehicleDay(conn, technician, bounds, etDay, radius, now) {
  const { trips, stops } = await truckStops.loadTruckDay(conn, technician.imei, {
    fromMs: bounds.startMs, toMs: bounds.endMs, maxGapMeters: radius, now: now.getTime(), minMinutes: SHORT_STOP_MIN,
  });
  const mileageByTrip = await loadMileage(conn, trips.map((trip) => trip.tripId));
  const home = await ctx.loadHomeBase(conn, technician.imei, new Date(bounds.endMs - 1), technician.changedAt, etDay);
  return { trips, stops, mileageByTrip, home, day: bounds };
}

const emptyTally = () => ({ matched: 0, no_vehicle: 0, no_destination: 0, no_stop: 0, ambiguous: 0 });

/** Technicians, the day's completed visits grouped by technician, and technicians that already hold rows for the day. */
async function loadDayInputs(conn, etDay, bounds, only) {
  let techQuery = conn('technicians').select('id', 'bouncie_imei', 'bouncie_imei_changed_at');
  if (only) techQuery = techQuery.whereIn('id', only);
  const technicians = new Map((await techQuery).map((row) => [String(row.id), {
    id: String(row.id), imei: String(row.bouncie_imei || '').trim(), changedAt: row.bouncie_imei_changed_at,
  }]));
  const start = new Date(bounds.startMs);
  const end = new Date(bounds.endMs);
  let visitQuery = ctx.completedVisitQuery(conn, { requireVehicle: false })
    .whereRaw(`${WORKED_AT} >= ? AND ${WORKED_AT} < ?`, [start, end]);
  if (only) visitQuery = visitQuery.whereIn('s.technician_id', only);
  const groupsByTech = new Map();
  for (const group of groupVisits(ctx.shapeVisits(await visitQuery))) {
    const id = group.technicianId == null ? UNASSIGNED : String(group.technicianId);
    groupsByTech.set(id, [...(groupsByTech.get(id) || []), group]);
  }
  // Technicians that hold rows for the day (legs or links) are re-run too, so rows they no longer earn go.
  let staleLegs = conn('visit_gps_legs').where({ service_date: etDay }).distinct('technician_id');
  let staleLinks = conn('trip_links').where('trip_end', '>=', start).where('trip_end', '<', end).distinct('technician_id');
  if (only) {
    staleLegs = staleLegs.whereIn('technician_id', only);
    staleLinks = staleLinks.whereIn('technician_id', only);
  }
  const stale = [...await staleLegs, ...await staleLinks].map((row) => row.technician_id);
  const staleIds = stale.filter(Boolean).map(String);
  // Unassigned rows of the day are re-run too (a whole-day run only: a technician filter never covers them).
  if (!only && stale.some((id) => id == null)) staleIds.push(UNASSIGNED);
  const withVehicle = [...technicians.values()].filter((t) => t.imei).map((t) => t.id);
  return { technicians, groupsByTech, ids: new Set([...withVehicle, ...groupsByTech.keys(), ...staleIds]) };
}

/** The rows to store for one technician-day: legs per member service, links per trip. */
function buildRows({ etDay, technician, groups, read, radius, fences, now }) {
  const computed = read
    ? computeDay({ groups, ...read, radius, fences })
    : { legs: groups.flatMap((group) => group.members.map((member) => ({
      scheduled_service_id: member.id, leg_group_key: group.key, status: 'no_vehicle', shared_stop_count: 1,
    }))), links: [] };
  const stamp = { algorithm_version: ALGORITHM_VERSION, computed_at: new Date(now) };
  const legRows = computed.legs.map((leg) => ({
    gps_arrived_at: null, gps_departed_at: null, gps_on_site_minutes: null, drive_minutes: null, drive_miles: null,
    drive_from_kind: null, drive_trip_ids: null, match_distance_m: null,
    ...leg,
    technician_id: technician.id,
    vehicle_imei: technician.imei || null,
    service_date: etDay,
    ...stamp,
  }));
  const tripById = new Map((read ? read.trips : []).map((trip) => [trip.tripId, trip]));
  const linkRows = computed.links.map((link) => {
    const trip = tripById.get(link.bouncie_trip_id);
    const mileage = read.mileageByTrip.get(link.bouncie_trip_id);
    return {
      ...link,
      mileage_log_id: mileage ? mileage.id : null,
      technician_id: technician.id,
      vehicle_imei: technician.imei,
      trip_start: new Date(trip.startMs),
      trip_end: new Date(trip.endMs),
      distance_miles: mileage && mileage.miles != null ? mileage.miles : null,
      ...stamp,
    };
  });
  return { legRows, linkRows };
}

/**
 * Links one ET day (YYYY-MM-DD) for every technician with a vehicle, a completed visit or stored rows that day.
 * @param {object} conn knex or transaction
 * @param {string} etDay
 * @param {{technicianIds?:string[], dryRun?:boolean, now?:Date, radius?:number}} opts dryRun computes and writes nothing
 * @returns {Promise<{day:string, technicians:number, legs:object, trips:number, errors:number, rows?:object}>}
 */
async function linkDay(conn, etDay, { technicianIds, dryRun, now = new Date(), radius } = {}) {
  const bounds = ctx.etDayBounds(etDay);
  const arrivalRadius = radius || (await loadArrivalConfig()).radiusMeters;
  const fences = await ctx.loadFences(conn);
  const only = technicianIds && technicianIds.length ? technicianIds.map(String) : null;
  const { technicians, groupsByTech, ids } = await loadDayInputs(conn, etDay, bounds, only);
  const summary = { day: etDay, technicians: 0, legs: { total: 0, ...emptyTally() }, trips: 0, errors: 0 };
  if (dryRun) summary.rows = { legs: [], links: [] };

  for (const technicianId of ids) {
    const technician = technicianId === UNASSIGNED ? NO_TECHNICIAN : technicians.get(technicianId);
    if (!technician) continue; // no technician row: nothing to judge
    try {
      // The tracker that counts for this day: none when there is none or it was remapped that day or later.
      const imei = technician.imei && !ctx.dayBeforeMapping(etDay, technician.changedAt) ? technician.imei : null;
      const read = imei ? await readVehicleDay(conn, technician, bounds, etDay, arrivalRadius, now) : null;
      const { legRows, linkRows } = buildRows({
        etDay, technician, groups: groupsByTech.get(technicianId) || [], read, radius: arrivalRadius, fences, now,
      });
      if (dryRun) {
        summary.rows.legs.push(...legRows); summary.rows.links.push(...linkRows);
      } else {
        await writeTechnicianDay(conn, { day: etDay, bounds, technicianId: technician.id, imei, legRows, linkRows });
      }
      summary.technicians += 1;
      summary.trips += linkRows.length;
      for (const row of legRows) { summary.legs.total += 1; summary.legs[row.status] += 1; }
    } catch (err) {
      summary.errors += 1;
      logger.warn(`${LOG} technician-day skipped`, { day: etDay, technicianId, error: err.code || err.name });
    }
  }
  return summary;
}

/**
 * The ET days the nightly run links, pure: yesterday; the day before again (a trip-data event can reach us up to
 * 12 hours late, bouncie-truck-stops.js, so at 01:40 yesterday may still miss a few); and the days lateArrivals finds,
 * up to LATE_CLOSE_DAYS back. A re-run replaces a day, so linking twice is safe.
 * @param {Date} now
 * @param {Array<Date|string>} lateArrivals when the visits that still need a row were worked
 */
function nightlyDays(now, lateArrivals = []) {
  const yesterday = etDateString(addETDays(now, -1));
  const oldest = etDateString(addETDays(now, -LATE_CLOSE_DAYS));
  const late = lateArrivals.map((value) => etDateString(new Date(value)))
    .filter((day) => day >= oldest && day < yesterday).sort().reverse();
  return [...new Set([yesterday, etDateString(addETDays(now, -2)), ...[...new Set(late)].slice(0, LATE_DAYS_PER_NIGHT)])];
}

/**
 * The worked days of the last LATE_CLOSE_DAYS that hold a completed visit with no row: closed after its day was linked (whatever its
 * completion stamp says), or a night the run missed; or one an older version of these rules found no stop for. Linking the
 * day gives every visit its row at this version, so a day comes up once.
 */
async function lateArrivals(conn, now) {
  const from = new Date(ctx.etDayBounds(etDateString(addETDays(now, -LATE_CLOSE_DAYS))).startMs);
  const to = new Date(ctx.etDayBounds(etDateString(addETDays(now, -1))).startMs);
  const visits = await ctx.completedVisitQuery(conn, { requireVehicle: false })
    .select(conn.raw(`${WORKED_AT} as worked_at`))
    .whereRaw(`${WORKED_AT} >= ? AND ${WORKED_AT} < ?`, [from, to])
    .whereNotExists(conn('visit_gps_legs as g').whereRaw('g.scheduled_service_id = s.id')
      .where((q) => q.where('g.status', 'matched').orWhere('g.algorithm_version', '>=', ALGORITHM_VERSION)));
  return visits.map((visit) => visit.worked_at);
}

/** The nightly run (see nightlyDays). */
async function runTripLinkNightly({ now = new Date(), conn = db } = {}) {
  const [day, ...again] = nightlyDays(now, await lateArrivals(conn, now));
  const summary = await linkDay(conn, day, { now });
  const relinked = [];
  for (const relinkDay of again) {
    const result = await linkDay(conn, relinkDay, { now });
    relinked.push({ day: relinkDay, technicians: result.technicians, legs: result.legs, trips: result.trips, errors: result.errors });
  }
  logger.info(`${LOG} done`, {
    day, technicians: summary.technicians, legs: summary.legs, trips: summary.trips, errors: summary.errors,
    relinked: relinked.map(({ day: d, legs, errors }) => ({ day: d, matched: legs.matched, total: legs.total, errors })),
  });
  // The entrance scan reads the legs just written (GATE_ENTRANCE_AUTO_SCAN; off = no scan). It never throws.
  await require('./community-gates-miner').runNightlyGateScan(conn, logger);
  const errors = summary.errors + relinked.reduce((sum, r) => sum + r.errors, 0);
  if (errors) throw new Error(`${LOG} ${errors} technician-day(s) failed for ${[day, ...again].join(', ')}`);
  return { ...summary, relinked };
}

module.exports = {
  linkDay, runTripLinkNightly, nightlyDays, lateArrivals, computeDay, matchVisit, visitWindow, driveLeg, kindOfPoint, purposeFor, groupVisits, servedPin,
  ALGORITHM_VERSION, WINDOW_BEFORE_MIN, WINDOW_AFTER_MIN, LATE_CLOSE_DAYS, LATE_DAYS_PER_NIGHT,
};
