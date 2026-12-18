'use strict';

/**
 * Overlap window (reusing shared-arrival-windows.js collapsePhysicalStops +
 * verifyTechDaySharedHours/routeFitsSharedHour) & co-visit deduplication
 * helpers for nightly-audit-email.js ($0/mo, read-only).
 */
const { toDateStr } = require('./dates');
const { samePlace } = require('./current-conflict');
const { currentOrder } = require('../route-reorder-window-fit');
const { allocationKey, occupiedRows } = require('../scheduling/visit-capacity');
const { parseHHMM } = require('../scheduling/window-rules');
const {
  SHARED_WINDOW_MAX_WIDTH_MIN, sharedArrivalWindowsLive, hasUsableCoords,
  collapsePhysicalStops, checkSharedHourOccupancy, isHardConflictRow,
  routeFitsSharedHour, verifyTechDaySharedHours,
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
    if (start != null) maxRowEnd = maxRowEnd == null ? start + dur : Math.max(maxRowEnd, start + dur);
  }
  if (maxRowEnd == null || ps.startMin == null) return maxRowEnd;
  const isGrouped = ps.rows.some((r) => r.visit_id != null || Boolean(allocationKey(r)));
  if (isGrouped) return Math.max(maxRowEnd, ps.startMin + summedSpan);
  if (ps.rows.length > 1 && Number.isFinite(ps.workMin) && ps.workMin > 0) {
    return Math.max(maxRowEnd, ps.startMin + ps.workMin);
  }
  return maxRowEnd;
}

function buildPhysicalStopMaps(physicalStops, ordered = []) {
  const allocEndById = new Map();
  const allocLocked = new Map();
  for (const r of occupiedRows(ordered)) {
    const ak = allocationKey(r);
    if (!ak) continue;
    if (r.endMin != null) allocEndById.set(String(r.id), r.endMin);
    allocLocked.set(ak, (allocLocked.has(ak) ? allocLocked.get(ak) : true) && r.auto_dispatch_locked === true);
  }
  const endById = new Map();
  const lockedById = new Map();
  for (const ps of physicalStops) {
    const psEnd = physicalStopOccupiedEnd(ps);
    const allLocked = ps.rows.length > 0 && ps.rows.every((r) => {
      const ak = allocationKey(r);
      return r.auto_dispatch_locked === true && (!ak || allocLocked.get(ak) === true);
    });
    for (const r of ps.rows) {
      const id = String(r.id);
      const end = Math.max(psEnd ?? -1, allocEndById.get(id) ?? -1);
      if (end >= 0) endById.set(id, end);
      lockedById.set(id, allLocked);
    }
  }
  return { endById, lockedById };
}

function isSamePremiseStop(a, b) {
  if (a.customer_id == null || b.customer_id == null || String(a.customer_id) !== String(b.customer_id)) return false;
  if (a.visit_id != null && b.visit_id != null && String(a.visit_id) === String(b.visit_id)) return true;
  const allocA = allocationKey(a);
  if (allocA && allocA === allocationKey(b)) return true;
  return samePlace(a, b);
}

function unassignedBlockedHours(unassignedTimed) {
  const blocked = new Set();
  for (const u of unassignedTimed) {
    const first = Math.floor(u.start / 60);
    const last = Math.max(first, Math.ceil(Math.max(u.end, u.start + 1) / 60) - 1);
    for (let h = first; h <= last; h += 1) blocked.add(h);
  }
  return blocked;
}

function cleanSharedHoursFromPhysical(physicalStops, techId) {
  const occ = checkSharedHourOccupancy(physicalStops);
  if (!occ.ok) return new Set();
  const maxSharedMin = SHARED_WINDOW_MAX_WIDTH_MIN || 60;
  const approved = new Set();
  for (const hour of occ.sharedHours) {
    const inHourRows = physicalStops.filter((ps) => ps.hours.includes(hour)).flatMap((ps) => ps.rows);
    const allClean = inHourRows.length > 0 && inHourRows.every((r) => (
      !isHardConflictRow(r, techId) && !(Number(r.estimated_duration_minutes) > maxSharedMin) && hasUsableCoords(r)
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
  return routeFitsSharedHour({
    stops: ordered, origin, departureMin,
    blockedIntervals: dayMeta?.blockedIntervals || [], allowEqualHourPermutations: false,
  }).fits === true;
}

function sideFields(r, locked, s) {
  return {
    [`id_${s}`]: r.id, [`tech_id_${s}`]: r.technician_id ?? null, [`customer_id_${s}`]: r.customer_id,
    [`property_id_${s}`]: r.property_id, [`visit_id_${s}`]: r.visit_id, [`alloc_${s}`]: allocationKey(r),
    [`status_${s}`]: r.status, [`start_${s}`]: r.window_start, [`end_${s}`]: r.window_end,
    [`dur_${s}`]: r.estimated_duration_minutes, [`svc_${s}`]: r.service_type,
    [`rpv_${s}`]: r.reservation_policy_version, [`rsm_${s}`]: r.reservation_service_mix,
    [`held_${s}`]: r.held_at, [`locked_${s}`]: locked, [`cust_${s}`]: r.customer_name,
    [`addr1_${s}`]: r.service_address_line1, [`addr2_${s}`]: r.service_address_line2,
    [`addr_city_${s}`]: r.service_address_city, [`addr_zip_${s}`]: r.service_address_zip,
    [`cust_addr1_${s}`]: r.customer_address_line1, [`cust_addr2_${s}`]: r.customer_address_line2,
    [`cust_city_${s}`]: r.customer_city, [`cust_state_${s}`]: r.customer_state, [`cust_zip_${s}`]: r.customer_zip,
  };
}

function toOverlapPairRow(a, b, approvedHours) {
  const [first, second] = String(a.s.id) <= String(b.s.id) ? [a, b] : [b, a];
  const hasUnassigned = first.s.technician_id == null || second.s.technician_id == null;
  const techId = first.s.technician_id ?? second.s.technician_id ?? null;
  const techName = first.s.tech || second.s.tech || (techId == null ? 'Unassigned' : null);
  const sameAlignedHour = first.start != null && first.start === second.start && first.start % 60 === 0;
  return {
    scheduled_date: first.s.scheduled_date,
    technician_id: techId,
    tech: techName,
    physical_hour_ok: !hasUnassigned && sameAlignedHour && approvedHours.has(Math.floor(first.start / 60)),
    ...sideFields(first.s, first.locked, 'a'),
    ...sideFields(second.s, second.locked, 'b'),
  };
}

function resolveDayApprovedHours(ordered, physicalStops, { dayMeta = null, deferRouteCheck = false, blockedHours = null } = {}) {
  const candidateHours = cleanSharedHoursFromPhysical(physicalStops, ordered[0]?.technician_id);
  if (blockedHours) {
    for (const h of blockedHours) candidateHours.delete(h);
  }
  if (!candidateHours.size) return new Set();
  return (deferRouteCheck || fullDayRouteFitsInMemory(ordered, dayMeta)) ? candidateHours : new Set();
}

function prepareDayStops(dayStops) {
  const ordered = currentOrder(dayStops);
  const physicalStops = collapsePhysicalStops(ordered);
  const { endById, lockedById } = buildPhysicalStopMaps(physicalStops, ordered);
  const timed = ordered
    .map((s) => ({
      s,
      start: parseHHMM(s.window_start),
      end: endById.get(String(s.id)),
      locked: lockedById.has(String(s.id)) ? lockedById.get(String(s.id)) : (s.auto_dispatch_locked === true),
    }))
    .filter((x) => x.start != null && x.end != null);
  return { ordered, physicalStops, timed };
}

function pushOverlapIfHit(a, b, approvedHours, out) {
  if (!isSamePremiseStop(a.s, b.s) && a.start < b.end && b.start < a.end) {
    out.push(toOverlapPairRow(a, b, approvedHours));
  }
}

function collectPairOverlaps(timed, out, approvedHours) {
  for (let i = 0; i < timed.length; i += 1) {
    for (let j = i + 1; j < timed.length; j += 1) {
      pushOverlapIfHit(timed[i], timed[j], approvedHours, out);
    }
  }
}

function collectCrossOverlaps(techTimed, unassignedTimed, out) {
  const noneApproved = new Set();
  for (const a of techTimed) {
    for (const b of unassignedTimed) pushOverlapIfHit(a, b, noneApproved, out);
  }
}

function groupStopsByDate(stops) {
  const byDate = new Map();
  for (const s of stops) {
    if (!s || s.customer_id == null || (!s.window_start && s.visit_id == null)) continue;
    const dateStr = fmtDate(s.scheduled_date);
    if (!byDate.has(dateStr)) byDate.set(dateStr, { byTech: new Map(), unassigned: [] });
    const bucket = byDate.get(dateStr);
    if (s.technician_id == null) {
      bucket.unassigned.push(s);
    } else {
      const techKey = String(s.technician_id);
      if (!bucket.byTech.has(techKey)) bucket.byTech.set(techKey, []);
      bucket.byTech.get(techKey).push(s);
    }
  }
  return byDate;
}

function collectDateOverlaps(dateStr, { byTech, unassigned }, out, opts) {
  const unPrep = unassigned.length ? prepareDayStops(unassigned) : null;
  const blockedHours = unPrep ? unassignedBlockedHours(unPrep.timed) : null;
  if (unPrep && unPrep.timed.length >= 2) collectPairOverlaps(unPrep.timed, out, new Set());
  for (const [techKey, dayStops] of byTech.entries()) {
    const prep = prepareDayStops(dayStops);
    if (prep.timed.length >= 2) {
      const dayMeta = opts.dayMetaByKey ? opts.dayMetaByKey.get(`${dateStr}|${techKey}`) : null;
      const approvedHours = resolveDayApprovedHours(prep.ordered, prep.physicalStops, {
        dayMeta, deferRouteCheck: opts.deferRouteCheck === true, blockedHours,
      });
      collectPairOverlaps(prep.timed, out, approvedHours);
    }
    if (unPrep && unPrep.timed.length > 0 && prep.timed.length > 0) {
      collectCrossOverlaps(prep.timed, unPrep.timed, out);
    }
  }
}

function findScheduledOverlaps(stops = [], opts = {}) {
  const out = [];
  for (const [dateStr, bucket] of groupStopsByDate(stops).entries()) {
    collectDateOverlaps(dateStr, bucket, out, opts);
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
    if (dateStr !== '?' && r.technician_id != null) {
      dayKeys.set(`${dateStr}|${r.technician_id}`, { dateStr, techId: r.technician_id });
    }
  }
  if (!dayKeys.size) return overlapRows;
  const fitsByDay = new Map();
  await Promise.all([...dayKeys.entries()].map(async ([key, { dateStr, techId }]) => {
    const verdict = await verifyTechDaySharedHours(conn, { dateStr, techId });
    fitsByDay.set(key, verdict?.fits === true);
  }));
  return overlapRows.map((r) => (
    r.physical_hour_ok === true && fitsByDay.get(`${fmtDate(r.scheduled_date)}|${r.technician_id}`) !== true
      ? { ...r, physical_hour_ok: false }
      : r
  ));
}

function exceedsSharedDuration(row) {
  const maxSharedMin = SHARED_WINDOW_MAX_WIDTH_MIN || 60;
  return Number(row.dur_a) > maxSharedMin || Number(row.dur_b) > maxSharedMin;
}

function toSharedOverlapStop(row, s) {
  return {
    id: row[`id_${s}`],
    technician_id: row[`tech_id_${s}`] !== undefined ? row[`tech_id_${s}`] : row.technician_id,
    customer_id: row[`customer_id_${s}`], scheduled_date: row.scheduled_date,
    visit_id: row[`visit_id_${s}`], status: row[`status_${s}`],
    window_start: row[`start_${s}`], window_end: row[`end_${s}`],
    estimated_duration_minutes: row[`dur_${s}`], service_type: row[`svc_${s}`],
    reservation_policy_version: row[`rpv_${s}`], reservation_service_mix: row[`rsm_${s}`],
    held_at: row[`held_${s}`],
  };
}

function overlapStopPremise(r, s) {
  return {
    id: r[`id_${s}`], visit_id: r[`visit_id_${s}`], property_id: r[`property_id_${s}`],
    alloc_key: r[`alloc_${s}`] || allocationKey(toSharedOverlapStop(r, s)),
    unassigned: r[`tech_id_${s}`] === null,
    customer_id: r[`customer_id_${s}`],
    cust_name: String(r[`cust_${s}`] || '').trim().toLowerCase(),
    start: r[`start_${s}`] ? String(r[`start_${s}`]).slice(0, 5) : '',
    service_address_line1: r[`addr1_${s}`], service_address_line2: r[`addr2_${s}`],
    service_address_city: r[`addr_city_${s}`], service_address_zip: r[`addr_zip_${s}`],
    customer_address_line1: r[`cust_addr1_${s}`], customer_address_line2: r[`cust_addr2_${s}`],
    customer_city: r[`cust_city_${s}`], customer_state: r[`cust_state_${s}`], customer_zip: r[`cust_zip_${s}`],
  };
}

function sameOverlapCustomer(s1, s2) {
  if (s1.customer_id != null && s2.customer_id != null) return String(s1.customer_id) === String(s2.customer_id);
  return Boolean(s1.cust_name && s1.cust_name === s2.cust_name);
}

function sameOverlapStop(s1, s2) {
  if (s1.unassigned !== s2.unassigned || !sameOverlapCustomer(s1, s2)) return false;
  if (s1.visit_id != null && s2.visit_id != null && String(s1.visit_id) === String(s2.visit_id)) return true;
  if (s1.alloc_key != null && s2.alloc_key != null && s1.alloc_key === s2.alloc_key) return true;
  if (s1.start !== s2.start) return false;
  if (s1.id != null && s2.id != null && String(s1.id) === String(s2.id)) return true;
  return samePlace(s1, s2);
}

function sameOverlapPair(a, b) {
  if (fmtDate(a.scheduled_date) !== fmtDate(b.scheduled_date)) return false;
  if (String(a.technician_id ?? '') !== String(b.technician_id ?? '')) return false;
  const [a1, a2, b1, b2] = [overlapStopPremise(a, 'a'), overlapStopPremise(a, 'b'), overlapStopPremise(b, 'a'), overlapStopPremise(b, 'b')];
  return (sameOverlapStop(a1, b1) && sameOverlapStop(a2, b2))
    || (sameOverlapStop(a1, b2) && sameOverlapStop(a2, b1));
}

function dedupeOverlaps(rows = []) {
  const out = [];
  for (const r of rows) {
    const idx = out.findIndex((prev) => sameOverlapPair(prev, r));
    if (idx === -1) { out.push({ ...r }); continue; }
    const prev = out[idx];
    if ((prev.locked_a === true && prev.locked_b === true) && !(r.locked_a === true && r.locked_b === true)) {
      out[idx] = { ...r };
    }
  }
  return out;
}

module.exports = {
  findScheduledOverlaps, verifyDbSharedOverlapCandidates,
  exceedsSharedDuration, toSharedOverlapStop, dedupeOverlaps,
};
