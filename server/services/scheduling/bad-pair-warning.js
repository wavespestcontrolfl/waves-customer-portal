'use strict';

/**
 * Live office Bad Pair advisory warning (owner 2026-12-19, PR 2).
 *
 * Reuses the exact same per-hour Bad Pair rules as nightly auto-dispatch
 * (<=2 physical stops per hour, <=4.0 miles straight-line apart, no exclusive
 * >60m / grouped / hold / interview overlap). Pure haversine + DB coords ($0/mo,
 * zero Google calls), fail-open, and strictly advisory-only (never blocks
 * saving per owner ruling 2026-08-25).
 */
const RouteOptimizer = require('../route-optimizer');
const sharedWindows = require('./shared-arrival-windows');
const { dayStopsQuery, guardedCoordSelects } = require('./day-stops');
const { bookedVisitOrLiveHold } = require('./reservation-occupancy');
const { ADMIN_OCCUPANCY_EXCLUDE_STATUSES, parseHHMM } = require('./window-rules');
const { isHoldStop } = require('./travel-gap');
const { allocationKey } = require('./visit-capacity');

const MAX_STOPS_PER_HOUR = sharedWindows.MAX_STOPS_PER_SHARED_HOUR ?? 2;
const MAX_PAIR_MILES = sharedWindows.MAX_SHARED_PAIR_STRAIGHT_MILES ?? 4.0;

function formatHourLabel(hour) {
  return `${hour % 12 || 12}:00 ${hour >= 12 ? 'PM' : 'AM'}`;
}

function pairStraightMiles(a, b) {
  if (!sharedWindows.hasUsableCoords(a) || !sharedWindows.hasUsableCoords(b)) return null;
  return RouteOptimizer.haversine(Number(a.lat), Number(a.lng), Number(b.lat), Number(b.lng));
}

function isExclusiveRow(row, techId) {
  if (!row) return true;
  if (row._interview === true || row.kind === 'interview' || isHoldStop(row)) return true;
  if (row.visit_id != null || allocationKey(row)) return true;
  if (techId != null && row.technician_id == null) return true;
  return !sharedWindows.canShareHour(row);
}

function isSamePremiseMatch(a, b) {
  if (!a || !b || !a.customer_id || String(a.customer_id) !== String(b.customer_id)) return false;
  if (a.property_id != null && b.property_id != null) return String(a.property_id) === String(b.property_id);
  return require('../auto-dispatch/current-conflict').samePlace(a, b);
}

function buildDistanceWarning(lead, candidate, hour, maxPairMiles) {
  const miles = candidate ? pairStraightMiles(lead, candidate) : null;
  if (miles == null || miles <= maxPairMiles) return null;
  const rounded = Math.round(miles * 10) / 10;
  return {
    reason: 'shared_pair_too_far',
    title: `Stops are ${rounded.toFixed(1)} miles apart (limit is ${maxPairMiles.toFixed(1)} mi)`,
    detail: `Shared-hour stops should stay within ${maxPairMiles.toFixed(1)} miles straight-line (~12–15 min drive). Choose another time or save anyway.`,
    hour,
    stopCount: 2,
    distanceMiles: rounded,
  };
}

function hasExclusiveOverlap(inHour, candidate, techId) {
  if (candidate && isExclusiveRow(candidate, techId)) return true;
  return inHour.some((ps) => !ps.shareable || ps.rows.some((r) => isExclusiveRow(r, techId)));
}

function orderStopsForCoVisitCollapse(stops) {
  return stops.slice().sort((a, b) => {
    const sa = parseHHMM(a.window_start) ?? 9999;
    const sb = parseHHMM(b.window_start) ?? 9999;
    if (sa !== sb) return sa - sb;
    const ca = String(a.customer_id || '');
    const cb = String(b.customer_id || '');
    if (ca !== cb) return ca.localeCompare(cb);
    return String(a.property_id || '').localeCompare(String(b.property_id || ''));
  });
}

function evaluateBadPairWarning({ stops = [], candidate = null, hour = null, techId = null, maxPairMiles = MAX_PAIR_MILES } = {}) {
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return null;
  const scoped = techId == null ? stops : stops.filter((s) => s.technician_id == null || String(s.technician_id) === String(techId));
  const inHour = sharedWindows.collapsePhysicalStops(orderStopsForCoVisitCollapse(scoped))
    .filter((ps) => ps.hours.includes(hour) && (!candidate || !isSamePremiseMatch(ps.lead, candidate)));
  if (!inHour.length) return null;

  const hourLabel = formatHourLabel(hour);
  const stopCount = inHour.length + 1;
  if (hasExclusiveOverlap(inHour, candidate, techId)) {
    return {
      reason: 'exclusive_stop_overlap',
      title: `Exclusive or long job already in ${hourLabel} hour`,
      detail: 'Long jobs, grouped visits, and holds cannot share an arrival hour. Choose another time or save anyway.',
      hour,
      stopCount,
    };
  }
  if (inHour.length >= MAX_STOPS_PER_HOUR) {
    return {
      reason: 'shared_hour_cap_exceeded',
      title: `${stopCount} customers in ${hourLabel} hour (limit is ${MAX_STOPS_PER_HOUR})`,
      detail: 'Shared arrival hours hold at most 2 nearby stops. Choose another time or save anyway.',
      hour,
      stopCount,
    };
  }
  return buildDistanceWarning(inHour[0].lead, candidate, hour, maxPairMiles);
}

function deriveCandidateDuration(target) {
  if (target.durationMinutes) return target.durationMinutes;
  const startMin = parseHHMM(target.windowStart);
  const endMin = parseHHMM(target.windowEnd);
  return startMin != null && endMin != null && endMin > startMin ? endMin - startMin : 60;
}

async function loadExistingServiceCandidate(conn, base, target) {
  const [coords, row] = await Promise.all([
    sharedWindows.loadServiceCoordsForSharedCheck(conn, target.serviceId),
    conn('scheduled_services')
      .where({ id: target.serviceId })
      .first('technician_id', 'customer_id', 'property_id', 'visit_id', 'service_type', 'estimated_duration_minutes', 'reservation_policy_version', 'reservation_service_mix'),
  ]);
  if (!row) return { ...base, ...(coords || {}) };
  return {
    ...base,
    ...row,
    ...(coords || {}),
    technician_id: target.technicianId ?? row.technician_id ?? null,
    window_start: target.windowStart,
    window_end: target.windowEnd || null,
    estimated_duration_minutes: target.durationMinutes || row.estimated_duration_minutes || base.estimated_duration_minutes,
  };
}

async function loadCandidateForBadPair(conn, target) {
  const base = {
    id: target.serviceId || '__candidate__',
    technician_id: target.technicianId ?? null,
    customer_id: target.customerId ?? null,
    property_id: target.propertyId ?? null,
    window_start: target.windowStart,
    window_end: target.windowEnd || null,
    estimated_duration_minutes: deriveCandidateDuration(target),
    visit_id: null,
  };
  if (target.serviceId) return loadExistingServiceCandidate(conn, base, target);
  const table = target.propertyId ? 'customer_properties' : (target.customerId ? 'customers' : null);
  const id = target.propertyId || target.customerId;
  if (!table) return base;
  const pin = await conn(table).where({ id }).first('latitude', 'longitude');
  return pin ? { ...base, lat: pin.latitude, lng: pin.longitude } : base;
}

function candidateOccupiedHours(candidate, startMin) {
  const collapsed = sharedWindows.collapsePhysicalStops([candidate]);
  const hours = collapsed[0]?.hours;
  return Array.isArray(hours) && hours.length ? hours : [Math.floor(startMin / 60)];
}

async function checkBadPairWarning(conn, target) {
  if (!conn || !target?.date || !target?.windowStart) return null;
  const startMin = parseHHMM(target.windowStart);
  if (startMin == null) return null;
  try {
    const candidate = await loadCandidateForBadPair(conn, target);
    const techId = target.technicianId ?? candidate.technician_id ?? null;
    const excluded = new Set((target.excludeServiceIds || []).map(String));
    if (target.serviceId) excluded.add(String(target.serviceId));
    const stops = await dayStopsQuery(conn, {
      dateStr: target.date,
      technicianId: null,
      excludeStatuses: ADMIN_OCCUPANCY_EXCLUDE_STATUSES,
      select: [
        'scheduled_services.id', 'scheduled_services.technician_id', 'scheduled_services.customer_id',
        'scheduled_services.property_id', 'scheduled_services.visit_id', 'scheduled_services.route_order',
        'scheduled_services.created_at', 'scheduled_services.status', 'scheduled_services.service_type',
        'scheduled_services.window_start', 'scheduled_services.window_end', 'scheduled_services.estimated_duration_minutes',
        'scheduled_services.reservation_expires_at', 'scheduled_services.reservation_policy_version', 'scheduled_services.reservation_service_mix',
        'scheduled_services.service_address_line1', 'scheduled_services.service_address_city', 'scheduled_services.service_address_zip',
        'customers.address_line1 as customer_address_line1', 'customers.city as customer_city', 'customers.zip as customer_zip',
        ...guardedCoordSelects(conn),
      ],
    }).where(bookedVisitOrLiveHold);
    const activeStops = (stops || []).filter((s) => !excluded.has(String(s.id)) && s.window_start);
    for (const hour of candidateOccupiedHours(candidate, startMin)) {
      const warning = evaluateBadPairWarning({ stops: activeStops, candidate, hour, techId });
      if (warning) return warning;
    }
    return null;
  } catch {
    return null;
  }
}

module.exports = {
  MAX_STOPS_PER_HOUR,
  MAX_PAIR_MILES,
  evaluateBadPairWarning,
  checkBadPairWarning,
};
