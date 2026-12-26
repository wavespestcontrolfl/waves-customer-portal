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
const { findInterviewConflicts } = require('./occupancy');
const { ADMIN_OCCUPANCY_EXCLUDE_STATUSES, parseHHMM } = require('./window-rules');
const { loadTechRampMap, rampFromMap } = require('./tech-ramp');
const { isHoldStop } = require('./travel-gap');
const { allocationKey } = require('./visit-capacity');

const MAX_STOPS_PER_HOUR = sharedWindows.MAX_STOPS_PER_SHARED_HOUR ?? 2;
const MAX_PAIR_MILES = sharedWindows.MAX_SHARED_PAIR_STRAIGHT_MILES ?? 4.0;

function formatHourLabel(hour) {
  return `${hour % 12 || 12}:00 ${hour >= 12 ? 'PM' : 'AM'}`;
}

function minToHHMM(min) {
  const clamped = Math.min(23 * 60 + 59, Math.max(0, min));
  return `${String(Math.floor(clamped / 60)).padStart(2, '0')}:${String(clamped % 60).padStart(2, '0')}`;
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

function buildDistanceWarning(a, b, hour, maxPairMiles) {
  const miles = pairStraightMiles(a, b);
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

function sortKeyForCoVisit(row) {
  const start = String(parseHHMM(row.window_start) ?? 9999).padStart(4, '0');
  const line2 = String(row.service_address_line2 || row.customer_address_line2 || '').trim().toLowerCase();
  return `${start}|${row.customer_id || ''}|${row.property_id || ''}|${line2}`;
}

function orderStopsForCoVisitCollapse(stops) {
  return stops.slice().sort((a, b) => sortKeyForCoVisit(a).localeCompare(sortKeyForCoVisit(b)));
}

function hasExclusivePhysicalStop(inHour, techId) {
  return inHour.some((ps) => !ps.shareable || ps.rows.some((r) => isExclusiveRow(r, techId)));
}

function evaluateBadPairWarning({ stops = [], candidate = null, hour = null, techId = null, maxPairMiles = MAX_PAIR_MILES } = {}) {
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return null;
  const scoped = techId == null ? stops : stops.filter((s) => s.technician_id == null || String(s.technician_id) === String(techId));
  const combined = candidate ? [...scoped, candidate] : scoped;
  const inHour = sharedWindows.collapsePhysicalStops(orderStopsForCoVisitCollapse(combined))
    .filter((ps) => ps.hours.includes(hour));
  if (inHour.length <= 1) return null;

  const hourLabel = formatHourLabel(hour);
  const stopCount = inHour.length;
  if (hasExclusivePhysicalStop(inHour, techId)) {
    return {
      reason: 'exclusive_stop_overlap',
      title: `Exclusive or long job already in ${hourLabel} hour`,
      detail: 'Long jobs, grouped visits, and holds cannot share an arrival hour. Choose another time or save anyway.',
      hour,
      stopCount,
    };
  }
  if (stopCount > MAX_STOPS_PER_HOUR) {
    return {
      reason: 'shared_hour_cap_exceeded',
      title: `${stopCount} customers in ${hourLabel} hour (limit is ${MAX_STOPS_PER_HOUR})`,
      detail: 'Shared arrival hours hold at most 2 nearby stops. Choose another time or save anyway.',
      hour,
      stopCount,
    };
  }
  return buildDistanceWarning(inHour[0].lead, inHour[1].lead, hour, maxPairMiles);
}

function deriveCandidateDuration(target) {
  if (target.durationMinutes) return target.durationMinutes;
  const startMin = parseHHMM(target.windowStart);
  const endMin = parseHHMM(target.windowEnd);
  return startMin != null && endMin != null && endMin > startMin ? endMin - startMin : 60;
}

function pinAddressFields(pin) {
  return {
    lat: pin.latitude,
    lng: pin.longitude,
    service_address_line1: pin.address_line1 ?? null,
    service_address_line2: pin.address_line2 ?? null,
    service_address_city: pin.city ?? null,
    service_address_zip: pin.zip ?? null,
    customer_address_line1: pin.address_line1 ?? null,
    customer_address_line2: pin.address_line2 ?? null,
    customer_city: pin.city ?? null,
    customer_state: pin.state ?? null,
    customer_zip: pin.zip ?? null,
  };
}

function hasExplicitTechnicianId(target) {
  return Boolean(target && Object.prototype.hasOwnProperty.call(target, 'technicianId') && target.technicianId !== undefined);
}

async function loadExistingServiceCandidate(conn, base, target) {
  const [coords, row] = await Promise.all([
    sharedWindows.loadServiceCoordsForSharedCheck(conn, target.serviceId),
    conn('scheduled_services')
      .where({ id: target.serviceId })
      .first('technician_id', 'customer_id', 'property_id', 'visit_id', 'service_type', 'estimated_duration_minutes', 'reservation_policy_version', 'reservation_service_mix'),
  ]);
  if (!row) return { ...base, ...(coords || {}) };
  const resolvedTech = hasExplicitTechnicianId(target) ? target.technicianId : (row.technician_id ?? null);
  const resolvedDuration = target.durationEdit && target.durationMinutes
    ? target.durationMinutes
    : (row.estimated_duration_minutes || base.estimated_duration_minutes);
  return {
    ...base,
    ...row,
    ...(coords || {}),
    technician_id: resolvedTech,
    window_start: target.windowStart,
    window_end: target.windowEnd || null,
    estimated_duration_minutes: resolvedDuration,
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
    service_address_line1: null,
    service_address_line2: null,
  };
  if (target.serviceId) return loadExistingServiceCandidate(conn, base, target);
  const table = target.propertyId ? 'customer_properties' : (target.customerId ? 'customers' : null);
  const id = target.propertyId || target.customerId;
  if (!table) return base;
  const pin = await conn(table).where({ id }).first('latitude', 'longitude', 'address_line1', 'address_line2', 'city', 'state', 'zip');
  return pin ? { ...base, ...pinAddressFields(pin) } : base;
}

function candidateOccupiedHours(candidate, startMin) {
  const collapsed = sharedWindows.collapsePhysicalStops([candidate]);
  const hours = collapsed[0]?.hours;
  return Array.isArray(hours) && hours.length ? hours : [Math.floor(startMin / 60)];
}

async function loadInterviewRowsForBadPair(conn, date, windowStart, candidate, startMin) {
  const windowEnd = candidate.window_end || minToHHMM(startMin + (Number(candidate.estimated_duration_minutes) || 60));
  const rows = await findInterviewConflicts({ db: conn, date, windowStart, windowEnd }).catch(() => []);
  return (rows || []).map((row) => ({ ...row, _interview: true, kind: 'interview', technician_id: null }));
}

function attachRampFromMap(row, rampMap) {
  if (!row || row.ramp_extra_minutes != null || !row.technician_id) return row;
  const extra = rampFromMap(rampMap, row.technician_id);
  return extra > 0 ? { ...row, ramp_extra_minutes: extra } : row;
}

async function loadRampMapForStops(conn, candidate, stops) {
  const ids = [...new Set([candidate?.technician_id, ...(stops || []).map((s) => s?.technician_id)].filter(Boolean).map(String))];
  return ids.length ? loadTechRampMap(conn, ids).catch(() => new Map()) : new Map();
}

async function expandGroupedVisitCandidate(conn, candidate, excluded) {
  if (!candidate?.visit_id) return candidate;
  const siblings = await conn('scheduled_services')
    .where({ visit_id: candidate.visit_id })
    .whereNotIn('status', ADMIN_OCCUPANCY_EXCLUDE_STATUSES)
    .select('id', 'estimated_duration_minutes')
    .catch(() => []);
  if (!siblings || siblings.length <= 1) return candidate;
  let totalMin = 0;
  for (const s of siblings) {
    excluded.add(String(s.id));
    totalMin += Number(s.estimated_duration_minutes) > 0 ? Number(s.estimated_duration_minutes) : 60;
  }
  const startMin = parseHHMM(candidate.window_start);
  const fullEnd = startMin != null && totalMin > 0 ? minToHHMM(startMin + totalMin) : candidate.window_end;
  return { ...candidate, estimated_duration_minutes: Math.max(Number(candidate.estimated_duration_minutes) || 0, totalMin), window_end: fullEnd };
}

async function checkBadPairWarning(conn, target) {
  if (!conn || !target?.date || !target?.windowStart) return null;
  const startMin = parseHHMM(target.windowStart);
  if (startMin == null) return null;
  try {
    const excluded = new Set((target.excludeServiceIds || []).map(String));
    if (target.serviceId) excluded.add(String(target.serviceId));
    const rawCandidate = await expandGroupedVisitCandidate(conn, await loadCandidateForBadPair(conn, target), excluded);
    const techId = hasExplicitTechnicianId(target) ? target.technicianId : (rawCandidate.technician_id ?? null);
    const [stops, interviews] = await Promise.all([
      dayStopsQuery(conn, {
        dateStr: target.date,
        technicianId: null,
        excludeStatuses: ADMIN_OCCUPANCY_EXCLUDE_STATUSES,
        select: [
          'scheduled_services.id', 'scheduled_services.technician_id', 'scheduled_services.customer_id',
          'scheduled_services.property_id', 'scheduled_services.visit_id', 'scheduled_services.route_order',
          'scheduled_services.created_at', 'scheduled_services.status', 'scheduled_services.service_type',
          'scheduled_services.window_start', 'scheduled_services.window_end', 'scheduled_services.estimated_duration_minutes',
          'scheduled_services.reservation_expires_at', 'scheduled_services.reservation_policy_version', 'scheduled_services.reservation_service_mix',
          'scheduled_services.service_address_line1', 'scheduled_services.service_address_line2',
          'scheduled_services.service_address_city', 'scheduled_services.service_address_zip',
          'customers.address_line1 as customer_address_line1', 'customers.address_line2 as customer_address_line2',
          'customers.city as customer_city', 'customers.state as customer_state', 'customers.zip as customer_zip',
          ...guardedCoordSelects(conn),
        ],
      }).where(bookedVisitOrLiveHold),
      loadInterviewRowsForBadPair(conn, target.date, target.windowStart, rawCandidate, startMin),
    ]);
    await require('../property-sizing-sync').attachAddOnVisits(conn, [rawCandidate].concat(stops));
    const rampMap = await loadRampMapForStops(conn, rawCandidate, stops);
    const candidate = attachRampFromMap(rawCandidate, rampMap);
    const activeStops = [
      ...(stops || []).filter((s) => !excluded.has(String(s.id)) && s.window_start).map((s) => attachRampFromMap(s, rampMap)),
      ...interviews,
    ];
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
