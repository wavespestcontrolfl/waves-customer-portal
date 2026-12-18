'use strict';

/**
 * Overlap window (reusing shared-arrival-windows.js collapsePhysicalStops +
 * verifyTechDaySharedHours/routeFitsSharedHour) & co-visit deduplication
 * helpers for nightly-audit-email.js ($0/mo, read-only).
 */
const { toDateStr } = require('./dates');
const { samePlace } = require('./current-conflict');
const { currentOrder } = require('../route-reorder-window-fit');
const { parseHHMM } = require('../scheduling/window-rules');
const {
  SHARED_WINDOW_MAX_WIDTH_MIN,
  sharedArrivalWindowsLive,
  hasUsableCoords,
  collapsePhysicalStops,
  checkSharedHourOccupancy,
  isHardConflictRow,
  routeFitsSharedHour,
  verifyTechDaySharedHours,
} = require('../scheduling/shared-arrival-windows');

const fmtDate = (val) => toDateStr(val) || '?';

function rawRowDurationMin(row) {
  const start = parseHHMM(row.window_start);
  const end = parseHHMM(row.window_end);
  const span = start != null && end != null && end > start ? end - start : 0;
  const dur = Number(row.estimated_duration_minutes) > 0 ? Number(row.estimated_duration_minutes) : 0;
  return Math.max(span, dur) || 60;
}

function physicalStopOccupiedEnd(ps) {
  let maxRowEnd = null;
  let summedSpan = 0;
  for (const r of ps.rows) {
    const dur = rawRowDurationMin(r);
    summedSpan += dur;
    const start = parseHHMM(r.window_start);
    if (start != null) {
      maxRowEnd = maxRowEnd == null ? start + dur : Math.max(maxRowEnd, start + dur);
    }
  }
  if (maxRowEnd == null || ps.startMin == null) return maxRowEnd;
  if (ps.grouped) return Math.max(maxRowEnd, ps.startMin + summedSpan);
  if (ps.rows.length > 1 && Number.isFinite(ps.workMin) && ps.workMin > 0) {
    return Math.max(maxRowEnd, ps.startMin + ps.workMin);
  }
  return maxRowEnd;
}

function buildEffectiveEndMap(physicalStops) {
  const endById = new Map();
  for (const ps of physicalStops) {
    const end = physicalStopOccupiedEnd(ps);
    if (end == null) continue;
    for (const r of ps.rows) endById.set(String(r.id), end);
  }
  return endById;
}

function isSamePremiseStop(a, b) {
  if (a.customer_id == null || b.customer_id == null) return false;
  if (String(a.customer_id) !== String(b.customer_id)) return false;
  if (a.visit_id != null && b.visit_id != null && String(a.visit_id) === String(b.visit_id)) return true;
  return samePlace(a, b);
}

function cleanSharedHoursFromPhysical(physicalStops, techId) {
  const occ = checkSharedHourOccupancy(physicalStops);
  if (!occ.ok) return new Set();
  const maxSharedMin = SHARED_WINDOW_MAX_WIDTH_MIN || 60;
  const approved = new Set();
  for (const hour of occ.sharedHours) {
    const inHourRows = physicalStops.filter((ps) => ps.hours.includes(hour)).flatMap((ps) => ps.rows);
    const allClean = inHourRows.length > 0 && inHourRows.every((r) => (
      !isHardConflictRow(r, techId)
      && !(Number(r.estimated_duration_minutes) > maxSharedMin)
      && hasUsableCoords(r)
    ));
    if (allClean) approved.add(hour);
  }
  return approved;
}

function fullDayRouteFitsInMemory(ordered, dayMeta = null) {
  if (!ordered.length || !ordered.every(hasUsableCoords)) return false;
  const firstStart = ordered.map((s) => parseHHMM(s.window_start)).find((m) => m != null);
  if (firstStart == null) return false;
  const origin = dayMeta?.origin || { lat: Number(ordered[0].lat), lng: Number(ordered[0].lng) };
  const departureMin = Number.isFinite(dayMeta?.departureMin) ? dayMeta.departureMin : firstStart;
  const verdict = routeFitsSharedHour({
    stops: ordered,
    origin,
    departureMin,
    blockedIntervals: dayMeta?.blockedIntervals || [],
    allowEqualHourPermutations: false,
  });
  return verdict.fits === true;
}

function toOverlapPairRow(a, b, aStart, bStart, approvedHours) {
  const [first, second, fStart, sStart] = String(a.id) <= String(b.id)
    ? [a, b, aStart, bStart]
    : [b, a, bStart, aStart];
  const sameAlignedHour = fStart != null && fStart === sStart && fStart % 60 === 0;
  const physicalHourOk = sameAlignedHour && approvedHours.has(Math.floor(fStart / 60));
  return {
    scheduled_date: first.scheduled_date,
    technician_id: first.technician_id,
    tech: first.tech || second.tech || null,
    physical_hour_ok: physicalHourOk,
    id_a: first.id, customer_id_a: first.customer_id, property_id_a: first.property_id,
    visit_id_a: first.visit_id, status_a: first.status,
    start_a: first.window_start, end_a: first.window_end, dur_a: first.estimated_duration_minutes,
    svc_a: first.service_type, rpv_a: first.reservation_policy_version, rsm_a: first.reservation_service_mix,
    held_a: first.held_at, locked_a: first.auto_dispatch_locked, cust_a: first.customer_name,
    addr1_a: first.service_address_line1, addr2_a: first.service_address_line2,
    addr_city_a: first.service_address_city, addr_zip_a: first.service_address_zip,
    cust_addr1_a: first.customer_address_line1, cust_addr2_a: first.customer_address_line2,
    cust_city_a: first.customer_city, cust_state_a: first.customer_state, cust_zip_a: first.customer_zip,
    id_b: second.id, customer_id_b: second.customer_id, property_id_b: second.property_id,
    visit_id_b: second.visit_id, status_b: second.status,
    start_b: second.window_start, end_b: second.window_end, dur_b: second.estimated_duration_minutes,
    svc_b: second.service_type, rpv_b: second.reservation_policy_version, rsm_b: second.reservation_service_mix,
    held_b: second.held_at, locked_b: second.auto_dispatch_locked, cust_b: second.customer_name,
    addr1_b: second.service_address_line1, addr2_b: second.service_address_line2,
    addr_city_b: second.service_address_city, addr_zip_b: second.service_address_zip,
    cust_addr1_b: second.customer_address_line1, cust_addr2_b: second.customer_address_line2,
    cust_city_b: second.customer_city, cust_state_b: second.customer_state, cust_zip_b: second.customer_zip,
  };
}

function resolveDayApprovedHours(ordered, physicalStops, { dayMeta = null, deferRouteCheck = false } = {}) {
  const candidateHours = cleanSharedHoursFromPhysical(physicalStops, ordered[0]?.technician_id);
  if (!candidateHours.size) return new Set();
  if (deferRouteCheck || fullDayRouteFitsInMemory(ordered, dayMeta)) return candidateHours;
  return new Set();
}

function collectDayOverlaps(dayStops, out, opts = {}) {
  const ordered = currentOrder(dayStops);
  const physicalStops = collapsePhysicalStops(ordered);
  const endById = buildEffectiveEndMap(physicalStops);
  const approvedHours = resolveDayApprovedHours(ordered, physicalStops, opts);
  const timed = ordered
    .map((s) => ({ s, start: parseHHMM(s.window_start), end: endById.get(String(s.id)) }))
    .filter((x) => x.start != null && x.end != null);
  for (let i = 0; i < timed.length; i += 1) {
    const a = timed[i];
    for (let j = i + 1; j < timed.length; j += 1) {
      const b = timed[j];
      if (!isSamePremiseStop(a.s, b.s) && a.start < b.end && b.start < a.end) {
        out.push(toOverlapPairRow(a.s, b.s, a.start, b.start, approvedHours));
      }
    }
  }
}

function findScheduledOverlaps(stops = [], opts = {}) {
  const byTechDay = new Map();
  for (const s of stops) {
    if (!s || s.technician_id == null || s.customer_id == null) continue;
    if (!s.window_start && s.visit_id == null) continue;
    const key = `${fmtDate(s.scheduled_date)}|${s.technician_id}`;
    if (!byTechDay.has(key)) byTechDay.set(key, []);
    byTechDay.get(key).push(s);
  }
  const out = [];
  for (const [key, dayStops] of byTechDay.entries()) {
    if (dayStops.length >= 2) {
      const dayMeta = opts.dayMetaByKey ? opts.dayMetaByKey.get(key) : null;
      collectDayOverlaps(dayStops, out, { dayMeta, deferRouteCheck: opts.deferRouteCheck === true });
    }
  }
  return out.sort((x, y) => (
    fmtDate(x.scheduled_date).localeCompare(fmtDate(y.scheduled_date))
    || String(x.start_a || '').localeCompare(String(y.start_a || ''))
    || String(x.id_a || '').localeCompare(String(y.id_a || ''))
  ));
}

async function verifyDbSharedOverlapCandidates(conn, overlapRows) {
  if (!sharedArrivalWindowsLive()) return overlapRows;
  const dayKeys = new Map();
  for (const r of overlapRows) {
    if (r.physical_hour_ok !== true) continue;
    const dateStr = fmtDate(r.scheduled_date);
    const techId = r.technician_id;
    if (dateStr !== '?' && techId != null) dayKeys.set(`${dateStr}|${techId}`, { dateStr, techId });
  }
  if (!dayKeys.size) return overlapRows;
  const fitsByDay = new Map();
  await Promise.all([...dayKeys.entries()].map(async ([key, { dateStr, techId }]) => {
    const verdict = await verifyTechDaySharedHours(conn, { dateStr, techId });
    fitsByDay.set(key, verdict?.fits === true);
  }));
  return overlapRows.map((r) => {
    if (r.physical_hour_ok !== true) return r;
    const key = `${fmtDate(r.scheduled_date)}|${r.technician_id}`;
    return fitsByDay.get(key) === true ? r : { ...r, physical_hour_ok: false };
  });
}

function exceedsSharedDuration(row) {
  const maxSharedMin = SHARED_WINDOW_MAX_WIDTH_MIN || 60;
  return Number(row.dur_a) > maxSharedMin || Number(row.dur_b) > maxSharedMin;
}

function toSharedOverlapStop(row, suffix) {
  return {
    id: row[`id_${suffix}`], technician_id: row.technician_id,
    customer_id: row[`customer_id_${suffix}`], scheduled_date: row.scheduled_date,
    visit_id: row[`visit_id_${suffix}`], status: row[`status_${suffix}`],
    window_start: row[`start_${suffix}`], window_end: row[`end_${suffix}`],
    estimated_duration_minutes: row[`dur_${suffix}`], service_type: row[`svc_${suffix}`],
    reservation_policy_version: row[`rpv_${suffix}`], reservation_service_mix: row[`rsm_${suffix}`],
    held_at: row[`held_${suffix}`],
  };
}

function overlapStopPremise(r, suffix) {
  return {
    id: r[`id_${suffix}`],
    visit_id: r[`visit_id_${suffix}`],
    property_id: r[`property_id_${suffix}`],
    customer_id: r[`customer_id_${suffix}`],
    cust_name: String(r[`cust_${suffix}`] || '').trim().toLowerCase(),
    start: r[`start_${suffix}`] ? String(r[`start_${suffix}`]).slice(0, 5) : '',
    service_address_line1: r[`addr1_${suffix}`],
    service_address_line2: r[`addr2_${suffix}`],
    service_address_city: r[`addr_city_${suffix}`],
    service_address_zip: r[`addr_zip_${suffix}`],
    customer_address_line1: r[`cust_addr1_${suffix}`],
    customer_address_line2: r[`cust_addr2_${suffix}`],
    customer_city: r[`cust_city_${suffix}`],
    customer_state: r[`cust_state_${suffix}`],
    customer_zip: r[`cust_zip_${suffix}`],
  };
}

function sameOverlapCustomer(s1, s2) {
  if (s1.customer_id != null && s2.customer_id != null) return String(s1.customer_id) === String(s2.customer_id);
  return Boolean(s1.cust_name && s1.cust_name === s2.cust_name);
}

function sameOverlapStop(s1, s2) {
  if (!sameOverlapCustomer(s1, s2)) return false;
  if (s1.visit_id != null && s2.visit_id != null && String(s1.visit_id) === String(s2.visit_id)) return true;
  if (s1.start !== s2.start) return false;
  if (s1.id != null && s2.id != null && String(s1.id) === String(s2.id)) return true;
  return samePlace(s1, s2);
}

function sameOverlapPair(a, b) {
  if (fmtDate(a.scheduled_date) !== fmtDate(b.scheduled_date)) return false;
  if (String(a.technician_id ?? '') !== String(b.technician_id ?? '')) return false;
  const a1 = overlapStopPremise(a, 'a');
  const a2 = overlapStopPremise(a, 'b');
  const b1 = overlapStopPremise(b, 'a');
  const b2 = overlapStopPremise(b, 'b');
  return (sameOverlapStop(a1, b1) && sameOverlapStop(a2, b2))
    || (sameOverlapStop(a1, b2) && sameOverlapStop(a2, b1));
}

function dedupeOverlaps(rows = []) {
  const out = [];
  for (const r of rows) {
    const idx = out.findIndex((prev) => sameOverlapPair(prev, r));
    if (idx === -1) {
      out.push({ ...r });
      continue;
    }
    const prev = out[idx];
    if ((prev.locked_a === true && prev.locked_b === true) && !(r.locked_a === true && r.locked_b === true)) {
      out[idx] = { ...r };
    }
  }
  return out;
}

module.exports = {
  findScheduledOverlaps,
  verifyDbSharedOverlapCandidates,
  exceedsSharedDuration,
  toSharedOverlapStop,
  dedupeOverlaps,
};
