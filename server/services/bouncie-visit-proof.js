'use strict';

/**
 * Per-customer truck GPS visit proof (read-only).
 *
 * Joins recent `scheduled_services` for one customer with Bouncie truck stops
 * derived from `bouncie_webhook_log` (`bouncie-truck-stops.js`) and compares
 * GPS arrival/departure timestamps against recorded visit timestamps.
 *
 * Reuses `visit-gps-context.js` (`etDayBounds`, `dayBeforeMapping`, `usablePin`)
 * and `stamped-address.js` (`stampedAddressDiverges`) so day bounds, tracker
 * remaps, worked-day lookups, and secondary-property pin guards match the rest
 * of the codebase.
 *
 * Privacy / output contract:
 * - Never exposes raw GPS coordinates (lat/lng), live truck location, or other
 *   customers' stops.
 */

const defaultDb = require('../models/db');
const { loadTruckStops, loadTruckTrips } = require('./bouncie-truck-stops');
const { distanceMeters } = require('./gps-arrival-detector');
const { usablePin, etDayBounds, dayBeforeMapping } = require('./visit-gps-context');
const { stampedAddressDiverges } = require('./stamped-address');
const { etCalendarDayOf, etDateString, addETDays } = require('../utils/datetime-et');

const DEFAULT_DAYS = 14;
const MAX_DAYS = 30;
const MAX_VISITS = 10;
const MATCH_RADIUS_METERS = 175;
const AGREEMENT_TOLERANCE_MINUTES = 15;
const STOP_MAX_GAP_METERS = 150;
// The truck moved along the same street and parked again: still one time there. Long enough to re-park, too short to
// drive off and come back.
const REPARK_MS = 3 * 60 * 1000;

function resolveVisitPin(visit) {
  const visitPin = usablePin(visit.visit_lat, visit.visit_lng);
  if (visitPin) return visitPin;
  const propertyPin = usablePin(visit.property_lat, visit.property_lng);
  if (propertyPin) return propertyPin;
  // Never fall back to the customer's primary pin for a secondary property or divergent service address.
  if (visit.property_id != null && visit.property_is_primary === false) return null;
  if (stampedAddressDiverges(visit)) return null;
  return usablePin(visit.customer_lat, visit.customer_lng);
}

function toMs(value) {
  if (!value) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function toIso(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function visitStartMs(visit) {
  return toMs(visit.arrived_at || visit.actual_start_time || visit.check_in_time);
}

function visitEndMs(visit) {
  return toMs(visit.completed_at || visit.actual_end_time || visit.check_out_time);
}

function visitEvidenceDays(visit) {
  const days = new Set();
  const schedDay = etCalendarDayOf(visit.scheduled_date);
  if (schedDay) days.add(schedDay);
  for (const ms of [visitStartMs(visit), visitEndMs(visit)]) {
    if (ms !== null) days.add(etDateString(new Date(ms)));
  }
  return [...days].sort();
}

function dedupeStops(stopLists) {
  const seen = new Set();
  const out = [];
  for (const list of stopLists) {
    for (const stop of list) {
      const key = `${stop.startMs}:${stop.endMs}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(stop);
    }
  }
  return out;
}

function stopTimeDeltaMs(stop, arrivedMs, completedMs) {
  let delta = 0;
  if (arrivedMs !== null) delta += Math.abs(stop.startMs - arrivedMs);
  if (completedMs !== null) delta += Math.abs(stop.endMs - completedMs);
  return delta;
}

function isBetterStopCandidate(cand, best) {
  if (!best) return true;
  if (cand.matches !== best.matches) return cand.matches;
  if (cand.timeDelta !== best.timeDelta) return cand.timeDelta < best.timeDelta;
  return cand.dist < best.dist;
}

function pickBestMatchingStop(stops, pin, arrivedMs, completedMs = null) {
  if (!pin || !Array.isArray(stops) || !stops.length) return null;
  let best = null;
  for (const stop of stops) {
    const dist = distanceMeters(pin.lat, pin.lng, stop.lat, stop.lng);
    if (dist === null || dist > MATCH_RADIUS_METERS) continue;
    const matches = compareGpsToVisit(stop, arrivedMs, completedMs).matches === true;
    const cand = { stop, dist, matches, timeDelta: stopTimeDeltaMs(stop, arrivedMs, completedMs) };
    if (isBetterStopCandidate(cand, best)) best = cand;
  }
  return best ? best.stop : null;
}

function compareGpsToVisit(stop, arrivedMs, completedMs) {
  if (!stop) return { status: 'no_gps_stop', matches: null };
  if (arrivedMs === null && completedMs === null) {
    return { status: 'gps_only', matches: null };
  }
  const tolMs = AGREEMENT_TOLERANCE_MINUTES * 60 * 1000;
  const arrivalOk = arrivedMs === null || Math.abs(stop.startMs - arrivedMs) <= tolMs;
  const departureOk = completedMs === null || Math.abs(stop.endMs - completedMs) <= tolMs;
  if (arrivalOk && departureOk) return { status: 'matched', matches: true };
  return { status: 'mismatch', matches: false };
}

function summarizeVisitProof(visit, stops, rescheduleCount, { trackerRemapped = false } = {}) {
  const dayStr = etCalendarDayOf(visit.scheduled_date);
  const pin = resolveVisitPin(visit);
  const arrivedMs = visitStartMs(visit);
  const completedMs = visitEndMs(visit);
  const stop = trackerRemapped ? null : pickBestMatchingStop(stops, pin, arrivedMs, completedMs);
  const comparison = compareGpsToVisit(stop, arrivedMs, completedMs);
  const gpsStatus = !pin ? 'no_property_pin' : (trackerRemapped ? 'tracker_remapped' : comparison.status);
  const gpsMatches = !pin || trackerRemapped ? null : comparison.matches;
  return {
    visit_id: visit.id,
    scheduled_date: dayStr,
    service_type: visit.service_type || null,
    status: visit.status || null,
    technician: visit.tech_name || null,
    visit_arrived_at: toIso(arrivedMs),
    visit_completed_at: toIso(completedMs),
    gps_arrived_at: stop ? toIso(stop.startMs) : null,
    gps_departed_at: stop ? toIso(stop.endMs) : null,
    gps_duration_minutes: stop ? Math.round(stop.minutes) : null,
    gps_status: gpsStatus,
    gps_matches_visit_record: gpsMatches,
    reschedule_count: rescheduleCount,
  };
}

async function loadRescheduleCounts(conn, visitIds) {
  const counts = new Map();
  if (!visitIds.length) return counts;
  try {
    const rows = await conn('reschedule_log')
      .whereIn('scheduled_service_id', visitIds)
      .groupBy('scheduled_service_id')
      .select('scheduled_service_id')
      .count('* as total');
    for (const r of rows || []) counts.set(String(r.scheduled_service_id), Number(r.total) || 0);
  } catch {
    return counts;
  }
  return counts;
}

async function loadStopsForVisit(conn, visit, stopCache, nowMs) {
  const imei = String(visit.bouncie_imei || '').trim();
  const days = visitEvidenceDays(visit);
  if (!imei || !days.length) return { stops: [], trackerRemapped: false };
  const eligibleDays = days.filter((day) => !dayBeforeMapping(day, visit.bouncie_imei_changed_at));
  if (!eligibleDays.length) return { stops: [], trackerRemapped: true };
  const lists = [];
  for (const day of eligibleDays) {
    const cacheKey = `${imei}:${day}`;
    if (!stopCache.has(cacheKey)) {
      const { startMs: fromMs, endMs: toMs } = etDayBounds(day);
      stopCache.set(cacheKey, await loadTruckStops(conn, imei, {
        fromMs, toMs, maxGapMeters: STOP_MAX_GAP_METERS, now: nowMs,
      }));
    }
    lists.push(stopCache.get(cacheKey));
  }
  return { stops: dedupeStops(lists), trackerRemapped: false };
}

// Visits with the pins and the tracker resolveVisitPin and the truck reads need.
function visitsWithPins(conn) {
  return conn('scheduled_services as ss')
    .leftJoin('technicians as t', 'ss.technician_id', 't.id')
    .leftJoin('customers as c', 'ss.customer_id', 'c.id')
    .leftJoin('customer_properties as cp', 'ss.property_id', 'cp.id')
    .select(
      'ss.id', 'ss.scheduled_date', 'ss.service_type', 'ss.status', 'ss.property_id',
      'ss.arrived_at', 'ss.completed_at', 'ss.actual_start_time', 'ss.actual_end_time',
      'ss.check_in_time', 'ss.check_out_time',
      'ss.lat as visit_lat', 'ss.lng as visit_lng',
      'ss.service_address_line1', 'ss.service_address_city', 'ss.service_address_zip',
      't.name as tech_name', 't.bouncie_imei', 't.bouncie_imei_changed_at',
      'cp.latitude as property_lat', 'cp.longitude as property_lng', 'cp.is_primary as property_is_primary',
      'c.latitude as customer_lat', 'c.longitude as customer_lng',
      'c.address_line1 as customer_address_line1', 'c.city as customer_city', 'c.zip as customer_zip',
    );
}

// Each time the truck stood at the pin, from its trips in time order. `endMs` is null while it has not left, or when the
// next trip begins somewhere else (a lost trip: nobody knows when it left).
function timesAtPin(trips, pin) {
  const times = [];
  trips.forEach((trip, i) => {
    const away = distanceMeters(pin.lat, pin.lng, trip.endLat, trip.endLng);
    if (away === null || away > MATCH_RADIUS_METERS) return;
    const next = trips[i + 1];
    const gap = next ? distanceMeters(trip.endLat, trip.endLng, next.startLat, next.startLng) : null;
    const endMs = gap !== null && gap <= STOP_MAX_GAP_METERS ? next.startMs : null;
    const last = times[times.length - 1];
    // One trip from this door to this door, never past another stop.
    if (last?.endMs && last.trip === i - 1 && trip.endMs - last.endMs <= REPARK_MS) Object.assign(last, { endMs, trip: i });
    else times.push({ startMs: trip.endMs, endMs, trip: i });
  });
  return times;
}

/**
 * What the truck says about one visit: { from, to, minutes } (the time there nearest the arrival, else the longest),
 * { seen: false } when the truck drove that day and never stood at the pin, or null when it cannot say. Facts about the
 * truck only: a truck at the door does not prove the work was done.
 */
function truckTimeFor(visit, trips) {
  const pin = resolveVisitPin(visit);
  if (!pin || !trips.length) return null;
  const times = timesAtPin(trips, pin);
  if (!times.length) return { seen: false };
  const arrivedMs = visitStartMs(visit);
  const rank = (t) => (arrivedMs === null ? -((t.endMs ?? t.startMs) - t.startMs) : Math.abs(t.startMs - arrivedMs));
  const best = times.reduce((a, b) => (rank(b) < rank(a) ? b : a));
  if (best.endMs === null) return null;
  return { from: toIso(best.startMs), to: toIso(best.endMs), minutes: Math.max(1, Math.round((best.endMs - best.startMs) / 60000)) };
}

/** truckTimeFor for each visit id, on the day it was arrived at (else its own day). A visit the truck cannot speak for is left out. */
async function truckTimesForVisits(visitIds, { conn = defaultDb, now = new Date() } = {}) {
  if (!visitIds.length) return {};
  const visits = await visitsWithPins(conn).whereIn('ss.id', visitIds);
  const tripsOf = new Map();
  const out = {};
  for (const visit of visits) {
    const imei = String(visit.bouncie_imei || '').trim();
    const arrivedMs = visitStartMs(visit);
    const day = arrivedMs === null ? etCalendarDayOf(visit.scheduled_date) : etDateString(new Date(arrivedMs));
    if (!imei || !day || dayBeforeMapping(day, visit.bouncie_imei_changed_at)) continue;
    const key = `${imei}:${day}`;
    if (!tripsOf.has(key)) {
      const { startMs: fromMs, endMs: toMs } = etDayBounds(day);
      tripsOf.set(key, await loadTruckTrips(conn, imei, { fromMs, toMs, now: now.getTime() }));
    }
    const time = truckTimeFor(visit, tripsOf.get(key));
    if (time) out[visit.id] = time;
  }
  return out;
}

async function getCustomerVisitGpsProof({ customerId, days = DEFAULT_DAYS, conn = defaultDb, now = new Date() } = {}) {
  const clampedDays = Math.min(Math.max(Math.round(Number(days) || DEFAULT_DAYS), 1), MAX_DAYS);
  const toDate = etDateString(now);
  const fromDate = etDateString(addETDays(now, -clampedDays));

  const visits = await visitsWithPins(conn)
    .where('ss.customer_id', customerId)
    .whereBetween('ss.scheduled_date', [fromDate, toDate])
    .orderBy('ss.scheduled_date', 'desc')
    .limit(MAX_VISITS);

  if (!visits.length) {
    return {
      customer_id: customerId,
      window_days: clampedDays,
      visits: [],
      note: `No scheduled visits found in the last ${clampedDays} days.`,
    };
  }

  const reschedules = await loadRescheduleCounts(conn, visits.map((v) => v.id));
  const stopCache = new Map();
  const nowMs = now.getTime();
  const summaries = [];
  for (const visit of visits) {
    const { stops, trackerRemapped } = await loadStopsForVisit(conn, visit, stopCache, nowMs);
    summaries.push(summarizeVisitProof(visit, stops, reschedules.get(String(visit.id)) || 0, { trackerRemapped }));
  }

  return {
    customer_id: customerId,
    window_days: clampedDays,
    agreement_tolerance_minutes: AGREEMENT_TOLERANCE_MINUTES,
    visits: summaries,
    note: 'Matched from local Bouncie trip-data webhook stops and scheduled_services. Coordinates and other stops are omitted.',
  };
}

module.exports = {
  getCustomerVisitGpsProof,
  truckTimeFor,
  truckTimesForVisits,
  compareGpsToVisit,
  pickBestMatchingStop,
  summarizeVisitProof,
  resolveVisitPin,
  visitsWithPins,
  visitEvidenceDays,
  AGREEMENT_TOLERANCE_MINUTES,
  MATCH_RADIUS_METERS,
};
