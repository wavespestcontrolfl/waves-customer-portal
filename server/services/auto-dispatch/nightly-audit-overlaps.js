'use strict';

/**
 * Overlap window (reusing visit-capacity.js occupiedRows + shared-arrival-windows.js
 * physical-stop route verification) & co-visit deduplication helpers for nightly-audit-email.js.
 */
const { toDateStr } = require('./dates');
const { samePlace } = require('./current-conflict');
const { currentOrder } = require('../route-reorder-window-fit');
const { allocationKey, occupiedRows } = require('../scheduling/visit-capacity');
const {
  SHARED_WINDOW_MAX_WIDTH_MIN,
  hasUsableCoords,
  collapsePhysicalStops,
  checkSharedHourOccupancy,
  isHardConflictRow,
  routeFitsSharedHour,
} = require('../scheduling/shared-arrival-windows');

const fmtDate = (val) => toDateStr(val) || '?';

function visitGroupEndMap(occupied) {
  const groups = new Map();
  for (const occ of occupied) {
    if (occ.visit_id == null || occ.startMin == null) continue;
    const key = String(occ.visit_id);
    const rawSpan = occ.endMin != null && occ.endMin > occ.startMin ? occ.endMin - occ.startMin : 0;
    const dur = Math.max(rawSpan, Number(occ.estimated_duration_minutes) || 0) || 60;
    const g = groups.get(key) || { start: occ.startMin, total: 0 };
    g.start = Math.min(g.start, occ.startMin);
    g.total += dur;
    groups.set(key, g);
  }
  const ends = new Map();
  for (const [key, g] of groups.entries()) ends.set(key, g.start + g.total);
  return ends;
}

function effectiveEndMin(occ, visitEnds = null) {
  if (occ.startMin == null) return null;
  let end;
  if (allocationKey(occ)) {
    end = occ.endMin;
  } else {
    const posDur = Number(occ.estimated_duration_minutes) > 0 ? Number(occ.estimated_duration_minutes) : 0;
    const validEnd = occ.endMin != null && occ.endMin > occ.startMin ? occ.endMin : null;
    const baseEnd = validEnd ?? (occ.startMin + (posDur || 60));
    end = Math.max(baseEnd, occ.startMin + posDur);
  }
  const visitEnd = occ.visit_id != null && visitEnds ? visitEnds.get(String(occ.visit_id)) : null;
  return visitEnd != null ? Math.max(end, visitEnd) : end;
}

function isSamePremiseStop(a, b) {
  if (a.customer_id == null || b.customer_id == null) return false;
  if (String(a.customer_id) !== String(b.customer_id)) return false;
  if (a.visit_id != null && b.visit_id != null && String(a.visit_id) === String(b.visit_id)) return true;
  return samePlace(a, b);
}

function hourRowsPassSharedRoute(inHourRows, hour, techId) {
  const maxSharedMin = SHARED_WINDOW_MAX_WIDTH_MIN || 60;
  const allClean = inHourRows.every((r) => (
    !isHardConflictRow(r, techId)
    && !(Number(r.estimated_duration_minutes) > maxSharedMin)
    && hasUsableCoords(r)
  ));
  if (!allClean) return false;
  const first = inHourRows[0];
  const verdict = routeFitsSharedHour({
    stops: inHourRows,
    origin: { lat: Number(first.lat), lng: Number(first.lng) },
    departureMin: hour * 60,
    allowEqualHourPermutations: false,
  });
  return verdict.fits === true;
}

function approvedSharedHoursForDay(dayStops, techId) {
  const ordered = currentOrder(dayStops);
  const physicalStops = collapsePhysicalStops(ordered);
  const occ = checkSharedHourOccupancy(physicalStops);
  const approved = new Set();
  for (const hour of occ.sharedHours) {
    const inHourRows = physicalStops.filter((ps) => ps.hours.includes(hour)).flatMap((ps) => ps.rows);
    if (inHourRows.length && hourRowsPassSharedRoute(inHourRows, hour, techId)) approved.add(hour);
  }
  return approved;
}

function toOverlapPairRow(a, b, approvedHours) {
  const [first, second] = String(a.id) <= String(b.id) ? [a, b] : [b, a];
  const sameAlignedHour = first.startMin != null
    && first.startMin === second.startMin
    && first.startMin % 60 === 0;
  const physicalHourOk = sameAlignedHour && approvedHours.has(Math.floor(first.startMin / 60));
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

function collectDayOverlaps(dayStops, out) {
  const baseOccupied = occupiedRows(dayStops);
  const visitEnds = visitGroupEndMap(baseOccupied);
  const occupied = baseOccupied.map((o) => ({ ...o, effectiveEnd: effectiveEndMin(o, visitEnds) }));
  const approvedHours = approvedSharedHoursForDay(dayStops, dayStops[0]?.technician_id);
  for (let i = 0; i < occupied.length; i += 1) {
    const a = occupied[i];
    if (a.startMin == null || a.effectiveEnd == null) continue;
    for (let j = i + 1; j < occupied.length; j += 1) {
      const b = occupied[j];
      if (b.startMin == null || b.effectiveEnd == null) continue;
      if (isSamePremiseStop(a, b)) continue;
      if (a.startMin < b.effectiveEnd && b.startMin < a.effectiveEnd) {
        out.push(toOverlapPairRow(a, b, approvedHours));
      }
    }
  }
}

function findScheduledOverlaps(stops = []) {
  const byTechDay = new Map();
  for (const s of stops) {
    if (!s || s.technician_id == null || s.customer_id == null || !s.window_start) continue;
    const key = `${fmtDate(s.scheduled_date)}|${s.technician_id}`;
    if (!byTechDay.has(key)) byTechDay.set(key, []);
    byTechDay.get(key).push(s);
  }
  const out = [];
  for (const dayStops of byTechDay.values()) {
    if (dayStops.length >= 2) collectDayOverlaps(dayStops, out);
  }
  return out.sort((x, y) => (
    fmtDate(x.scheduled_date).localeCompare(fmtDate(y.scheduled_date))
    || String(x.start_a || '').localeCompare(String(y.start_a || ''))
    || String(x.id_a || '').localeCompare(String(y.id_a || ''))
  ));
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
  if (s1.start !== s2.start || !sameOverlapCustomer(s1, s2)) return false;
  if (s1.id != null && s2.id != null && String(s1.id) === String(s2.id)) return true;
  if (s1.visit_id != null && s2.visit_id != null && String(s1.visit_id) === String(s2.visit_id)) return true;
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
  exceedsSharedDuration,
  toSharedOverlapStop,
  dedupeOverlaps,
};
