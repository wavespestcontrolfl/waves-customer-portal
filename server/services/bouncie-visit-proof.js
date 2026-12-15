'use strict';

/**
 * Per-customer truck GPS visit proof (read-only).
 *
 * Joins recent `scheduled_services` for one customer with Bouncie truck stops
 * derived from `bouncie_webhook_log` (`bouncie-truck-stops.js`) and compares
 * GPS arrival/departure timestamps against recorded visit timestamps.
 *
 * Privacy / output contract:
 * - Never exposes raw GPS coordinates (lat/lng), live truck location, or other
 *   customers' stops.
 * - Returns only per-visit timestamps, on-site minutes, reschedule count, and
 *   whether truck GPS agrees with the visit record (`true | false | null`).
 */

const defaultDb = require('../models/db');
const { loadTruckStops } = require('./bouncie-truck-stops');
const { distanceMeters } = require('./gps-arrival-detector');
const { etCalendarDayOf, etDateString, addETDays, parseETDateTime } = require('../utils/datetime-et');

const DEFAULT_DAYS = 14;
const MAX_DAYS = 30;
const MAX_VISITS = 10;
const MATCH_RADIUS_METERS = 175;
const AGREEMENT_TOLERANCE_MINUTES = 15;
const STOP_MAX_GAP_METERS = 150;

function validCoord(value, limit) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && Math.abs(n) <= limit ? n : null;
}

function resolveVisitPin(visit) {
  const candidates = [
    [visit.visit_lat, visit.visit_lng],
    [visit.property_lat, visit.property_lng],
    [visit.customer_lat, visit.customer_lng],
  ];
  for (const [lat, lng] of candidates) {
    const validLat = validCoord(lat, 90);
    const validLng = validCoord(lng, 180);
    if (validLat !== null && validLng !== null) return { lat: validLat, lng: validLng };
  }
  return null;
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

function pickBestMatchingStop(stops, pin, targetMs) {
  if (!pin || !Array.isArray(stops) || !stops.length) return null;
  let best = null;
  for (const stop of stops) {
    const dist = distanceMeters(pin.lat, pin.lng, stop.lat, stop.lng);
    if (dist === null || dist > MATCH_RADIUS_METERS) continue;
    const timeDelta = targetMs !== null ? Math.abs(stop.startMs - targetMs) : 0;
    if (!best || timeDelta < best.timeDelta || (timeDelta === best.timeDelta && dist < best.dist)) {
      best = { stop, dist, timeDelta };
    }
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

function etDayBoundsMs(dayStr) {
  const start = parseETDateTime(`${dayStr}T00:00`);
  const end = addETDays(start, 1);
  return { fromMs: start.getTime(), toMs: end.getTime() };
}

function summarizeVisitProof(visit, stops, rescheduleCount) {
  const dayStr = etCalendarDayOf(visit.scheduled_date);
  const pin = resolveVisitPin(visit);
  const arrivedMs = visitStartMs(visit);
  const completedMs = visitEndMs(visit);
  const stop = pickBestMatchingStop(stops, pin, arrivedMs ?? completedMs);
  const comparison = compareGpsToVisit(stop, arrivedMs, completedMs);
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
    gps_status: pin ? comparison.status : 'no_property_pin',
    gps_matches_visit_record: pin ? comparison.matches : null,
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

async function getCustomerVisitGpsProof({ customerId, days = DEFAULT_DAYS, conn = defaultDb, now = new Date() } = {}) {
  const clampedDays = Math.min(Math.max(Math.round(Number(days) || DEFAULT_DAYS), 1), MAX_DAYS);
  const toDate = etDateString(now);
  const fromDate = etDateString(addETDays(now, -clampedDays));

  const visits = await conn('scheduled_services as ss')
    .leftJoin('technicians as t', 'ss.technician_id', 't.id')
    .leftJoin('customers as c', 'ss.customer_id', 'c.id')
    .leftJoin('customer_properties as cp', 'ss.property_id', 'cp.id')
    .where('ss.customer_id', customerId)
    .whereBetween('ss.scheduled_date', [fromDate, toDate])
    .orderBy('ss.scheduled_date', 'desc')
    .limit(MAX_VISITS)
    .select(
      'ss.id', 'ss.scheduled_date', 'ss.service_type', 'ss.status',
      'ss.arrived_at', 'ss.completed_at', 'ss.actual_start_time', 'ss.actual_end_time',
      'ss.check_in_time', 'ss.check_out_time',
      'ss.lat as visit_lat', 'ss.lng as visit_lng',
      't.name as tech_name', 't.bouncie_imei',
      'cp.latitude as property_lat', 'cp.longitude as property_lng',
      'c.latitude as customer_lat', 'c.longitude as customer_lng',
    );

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
    const dayStr = etCalendarDayOf(visit.scheduled_date);
    const cacheKey = visit.bouncie_imei && dayStr ? `${visit.bouncie_imei}:${dayStr}` : null;
    let stops = [];
    if (cacheKey) {
      if (!stopCache.has(cacheKey)) {
        const { fromMs, toMs } = etDayBoundsMs(dayStr);
        stopCache.set(cacheKey, await loadTruckStops(conn, visit.bouncie_imei, {
          fromMs, toMs, maxGapMeters: STOP_MAX_GAP_METERS, now: nowMs,
        }));
      }
      stops = stopCache.get(cacheKey);
    }
    summaries.push(summarizeVisitProof(visit, stops, reschedules.get(String(visit.id)) || 0));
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
  compareGpsToVisit,
  pickBestMatchingStop,
  summarizeVisitProof,
  AGREEMENT_TOLERANCE_MINUTES,
  MATCH_RADIUS_METERS,
};
