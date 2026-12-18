'use strict';

/**
 * Overlap window (reusing shared-arrival-windows.js collapsePhysicalStops +
 * verifyTechDaySharedHours/routeFitsSharedHour) & co-visit deduplication
 * helpers for nightly-audit-email.js ($0/mo, read-only).
 */
const { toDateStr } = require('./dates');
const { samePlace } = require('./current-conflict');
const { currentOrder, baseWorkDuration, workDuration, startCoVisitChain, advanceCoVisit } = require('../route-reorder-window-fit');
const { allocationKey, occupiedRows } = require('../scheduling/visit-capacity');
const { normalizeRampMinutes } = require('../scheduling/tech-ramp');
const { parseHHMM } = require('../scheduling/window-rules');
const sharedWindows = require('../scheduling/shared-arrival-windows');
const {
  SHARED_WINDOW_MAX_WIDTH_MIN, sharedArrivalWindowsLive, hasUsableCoords,
  collapsePhysicalStops, checkSharedHourOccupancy, isHardConflictRow, routeFitsSharedHour,
} = sharedWindows;

const fmtDate = (val) => toDateStr(val) || '?';
const DEDUPED_OVERLAPS = Symbol('dedupedOverlaps');
const SIDE_FIELDS = Object.entries({
  id: 'id', customer_id: 'customer_id', property_id: 'property_id', visit_id: 'visit_id', status: 'status',
  start: 'window_start', end: 'window_end', dur: 'estimated_duration_minutes', svc: 'service_type',
  rpv: 'reservation_policy_version', rsm: 'reservation_service_mix', held: 'held_at', cust: 'customer_name',
  addr1: 'service_address_line1', addr2: 'service_address_line2', addr_city: 'service_address_city', addr_zip: 'service_address_zip',
  cust_addr1: 'customer_address_line1', cust_addr2: 'customer_address_line2', cust_city: 'customer_city', cust_state: 'customer_state', cust_zip: 'customer_zip',
});

function rawRowDurationMin(row) {
  const [start, end] = [parseHHMM(row.window_start), parseHHMM(row.window_end)];
  const span = start != null && end != null && end > start ? end - start : 0;
  return Math.max(span, Number(row.estimated_duration_minutes) > 0 ? Number(row.estimated_duration_minutes) : 0) || 60;
}

function physicalStopOccupiedEnd(ps) {
  let maxRowEnd = null;
  let summedSpan = 0;
  let summedBaseWork = 0;
  let maxRamp = 0;
  for (const r of ps.rows) {
    const dur = rawRowDurationMin(r);
    summedSpan += dur;
    summedBaseWork += baseWorkDuration(r);
    maxRamp = Math.max(maxRamp, normalizeRampMinutes(r.ramp_extra_minutes));
    const start = parseHHMM(r.window_start);
    if (start != null) maxRowEnd = maxRowEnd == null ? start + dur : Math.max(maxRowEnd, start + dur);
  }
  if (maxRowEnd == null || ps.startMin == null) return maxRowEnd;
  const workEnd = Number.isFinite(ps.workMin) && ps.workMin > 0 ? ps.startMin + ps.workMin : 0;
  const isGrouped = ps.rows.some((r) => r.visit_id != null || Boolean(allocationKey(r)));
  const groupedEnd = isGrouped ? ps.startMin + Math.max(summedSpan, summedBaseWork) + maxRamp : 0;
  return Math.max(maxRowEnd, workEnd, groupedEnd);
}

function buildPhysicalStopMaps(physicalStops, ordered = []) {
  const allocEndById = new Map();
  const allocLocked = new Map();
  const allocRamp = new Map();
  for (const r of occupiedRows(ordered)) {
    const ak = allocationKey(r);
    if (!ak) continue;
    if (r.endMin != null) allocEndById.set(String(r.id), r.endMin);
    allocLocked.set(ak, (allocLocked.has(ak) ? allocLocked.get(ak) : true) && r.auto_dispatch_locked === true);
    allocRamp.set(ak, Math.max(allocRamp.get(ak) || 0, normalizeRampMinutes(r.ramp_extra_minutes)));
  }
  const endById = new Map();
  const lockedById = new Map();
  for (const ps of physicalStops) {
    const psEnd = physicalStopOccupiedEnd(ps);
    const allLocked = ps.rows.length > 0 && ps.rows.every((r) => (
      r.auto_dispatch_locked === true && (!allocationKey(r) || allocLocked.get(allocationKey(r)) === true)
    ));
    for (const r of ps.rows) {
      const id = String(r.id);
      const ak = allocationKey(r);
      const allocEnd = allocEndById.has(id) ? allocEndById.get(id) + (allocRamp.get(ak) || 0) : -1;
      const end = Math.max(psEnd ?? -1, allocEnd);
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
  return (allocA && allocA === allocationKey(b)) || samePlace(a, b);
}

function hasPairwiseConflict(rows, pred) {
  for (let i = 0; i < rows.length; i += 1) for (let j = i + 1; j < rows.length; j += 1) if (!pred(rows[i], rows[j])) return true;
  return false;
}
const isAmbiguousByPlace = (target, peers) => hasPairwiseConflict(peers.filter((o) => o !== target && samePlace(target, o)), samePlace);

function splitConflictingPhysicalStops(physicalStops) {
  const out = [];
  for (const ps of physicalStops) {
    if (ps.rows.length <= 1 || !hasPairwiseConflict(ps.rows, isSamePremiseStop)) { out.push(ps); continue; }
    const ambig = new Set(ps.rows.filter((r) => r.visit_id == null && !allocationKey(r) && isAmbiguousByPlace(r, ps.rows)));
    const groups = [];
    for (const r of ps.rows) {
      const grp = ambig.has(r) ? null : groups.find((g) => !ambig.has(g[0]) && g.every((p) => isSamePremiseStop(p, r)));
      if (grp) grp.push(r); else groups.push([r]);
    }
    for (const g of groups) out.push(...collapsePhysicalStops(g));
  }
  return out;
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

function verifiedSharedHoursInMemory(ordered, dayMeta = null) {
  if (!ordered.length || !ordered.every(hasUsableCoords)) return new Set();
  const firstStart = ordered.map((s) => parseHHMM(s.window_start)).find((m) => m != null);
  if (firstStart == null) return new Set();
  const v = routeFitsSharedHour({
    stops: ordered, origin: dayMeta?.origin || { lat: Number(ordered[0].lat), lng: Number(ordered[0].lng) },
    departureMin: Number.isFinite(dayMeta?.departureMin) ? dayMeta.departureMin : firstStart,
    blockedIntervals: dayMeta?.blockedIntervals || [], allowEqualHourPermutations: false,
  });
  return v.fits === true && Array.isArray(v.sharedHours) ? new Set(v.sharedHours) : new Set();
}

function sideFields(r, locked, s) {
  const out = { [`tech_id_${s}`]: r.technician_id ?? null, [`alloc_${s}`]: allocationKey(r), [`locked_${s}`]: locked };
  for (const [k, col] of SIDE_FIELDS) out[`${k}_${s}`] = r[col];
  return out;
}

function toOverlapPairRow(a, b, approvedHours) {
  const [first, second] = String(a.s.id) <= String(b.s.id) ? [a, b] : [b, a];
  const hasUnassigned = first.s.technician_id == null || second.s.technician_id == null;
  const techId = first.s.technician_id ?? second.s.technician_id ?? null;
  const sameAlignedHour = first.start != null && first.start === second.start && first.start % 60 === 0;
  return {
    scheduled_date: first.s.scheduled_date, technician_id: techId,
    tech: first.s.tech || second.s.tech || (techId == null ? 'Unassigned' : null),
    physical_hour_ok: !hasUnassigned && sameAlignedHour && approvedHours.has(Math.floor(first.start / 60)),
    ...sideFields(first.s, first.locked, 'a'), ...sideFields(second.s, second.locked, 'b'),
  };
}

function resolveDayApprovedHours(ordered, physicalStops, { dayMeta = null, deferRouteCheck = false, blockedHours = null } = {}) {
  const candidateHours = cleanSharedHoursFromPhysical(physicalStops, ordered[0]?.technician_id);
  if (blockedHours) blockedHours.forEach((h) => candidateHours.delete(h));
  if (!candidateHours.size || deferRouteCheck) return candidateHours;
  const verified = verifiedSharedHoursInMemory(ordered, dayMeta);
  return new Set([...candidateHours].filter((h) => verified.has(h)));
}

function mergedCoVisitWorkMin(rows) {
  if (rows.length === 1) return workDuration(rows[0]);
  let chain = { clock: 0, arrivalMin: 0, ...startCoVisitChain(rows[0]) };
  for (const r of rows.slice(1)) chain = advanceCoVisit(chain, r);
  return chain.coMerged;
}

function mergeSamePremiseOccupancyStops(physicalStops) {
  const allRows = physicalStops.flatMap((ps) => ps.rows);
  const ambig = new Set(allRows.filter((r) => r.visit_id == null && !allocationKey(r) && isAmbiguousByPlace(r, allRows)));
  const merged = [];
  for (const ps of physicalStops) {
    const psEnd = physicalStopOccupiedEnd(ps);
    const canMerge = ps.startMin != null && psEnd != null && !ps.rows.some((r) => ambig.has(r));
    const hit = canMerge
      ? merged.find((m) => (
        m.startMin != null && m.occEnd != null && !m.rows.some((r) => ambig.has(r))
        && m.startMin < psEnd && ps.startMin < m.occEnd
        && m.rows.every((mr) => ps.rows.every((pr) => isSamePremiseStop(mr, pr)))
      ))
      : null;
    if (!hit) { merged.push({ ...ps, rows: [...ps.rows], occEnd: psEnd }); continue; }
    hit.rows.push(...ps.rows);
    hit.startMin = Math.min(hit.startMin, ps.startMin);
    hit.workMin = mergedCoVisitWorkMin(hit.rows);
    hit.occEnd = physicalStopOccupiedEnd(hit);
  }
  return merged;
}

function prepareDayStops(dayStops) {
  const ordered = currentOrder(dayStops);
  const physicalStops = splitConflictingPhysicalStops(collapsePhysicalStops(ordered));
  const { endById, lockedById } = buildPhysicalStopMaps(mergeSamePremiseOccupancyStops(physicalStops), ordered);
  const timed = ordered
    .map((s) => ({
      s, start: parseHHMM(s.window_start), end: endById.get(String(s.id)),
      locked: lockedById.has(String(s.id)) ? lockedById.get(String(s.id)) : (s.auto_dispatch_locked === true),
    }))
    .filter((x) => x.start != null && x.end != null);
  return { ordered, physicalStops, timed };
}

const pushOverlapIfHit = (a, b, approvedHours, out) => {
  if (!isSamePremiseStop(a.s, b.s) && a.start < b.end && b.start < a.end) out.push(toOverlapPairRow(a, b, approvedHours));
};

function collectPairOverlaps(timed, out, approvedHours) {
  for (let i = 0; i < timed.length; i += 1) for (let j = i + 1; j < timed.length; j += 1) pushOverlapIfHit(timed[i], timed[j], approvedHours, out);
}

function collectCrossOverlaps(techTimed, unassignedTimed, out) {
  const noneApproved = new Set();
  for (const a of techTimed) for (const b of unassignedTimed) pushOverlapIfHit(a, b, noneApproved, out);
}

function groupStopsByDate(stops) {
  const byDate = new Map();
  for (const s of stops) {
    if (!s || s.customer_id == null || (!s.window_start && s.visit_id == null)) continue;
    const dateStr = fmtDate(s.scheduled_date);
    if (!byDate.has(dateStr)) byDate.set(dateStr, { byTech: new Map(), unassigned: [] });
    const bucket = byDate.get(dateStr);
    if (s.technician_id == null) { bucket.unassigned.push(s); continue; }
    const techKey = String(s.technician_id);
    if (!bucket.byTech.has(techKey)) bucket.byTech.set(techKey, []);
    bucket.byTech.get(techKey).push(s);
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
      const approvedHours = resolveDayApprovedHours(prep.ordered, prep.physicalStops, {
        dayMeta: opts.dayMetaByKey?.get(`${dateStr}|${techKey}`) || null,
        deferRouteCheck: opts.deferRouteCheck === true, blockedHours,
      });
      collectPairOverlaps(prep.timed, out, approvedHours);
    }
    if (unPrep?.timed.length && prep.timed.length) collectCrossOverlaps(prep.timed, unPrep.timed, out);
  }
}

function findScheduledOverlaps(stops = [], opts = {}) {
  const out = [];
  for (const [dateStr, bucket] of groupStopsByDate(stops).entries()) collectDateOverlaps(dateStr, bucket, out, opts);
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
    const dateStr = r.physical_hour_ok === true ? fmtDate(r.scheduled_date) : '?';
    if (dateStr !== '?' && r.technician_id != null) dayKeys.set(`${dateStr}|${r.technician_id}`, { dateStr, techId: r.technician_id });
  }
  if (!dayKeys.size) return overlapRows;
  const verifiedByDay = new Map();
  await Promise.all([...dayKeys.entries()].map(async ([key, { dateStr, techId }]) => {
    const v = await sharedWindows.verifyTechDaySharedHours(conn, { dateStr, techId });
    verifiedByDay.set(key, v?.fits === true && Array.isArray(v.sharedHours) ? new Set(v.sharedHours) : null);
  }));
  return overlapRows.map((r) => {
    if (r.physical_hour_ok !== true) return r;
    const startMin = parseHHMM(r.start_a);
    const ok = startMin != null && verifiedByDay.get(`${fmtDate(r.scheduled_date)}|${r.technician_id}`)?.has(Math.floor(startMin / 60)) === true;
    return ok ? r : { ...r, physical_hour_ok: false };
  });
}

const exceedsSharedDuration = (row) => Number(row.dur_a) > (SHARED_WINDOW_MAX_WIDTH_MIN || 60) || Number(row.dur_b) > (SHARED_WINDOW_MAX_WIDTH_MIN || 60);

function toSharedOverlapStop(row, s) {
  const out = { scheduled_date: row.scheduled_date, technician_id: row[`tech_id_${s}`] !== undefined ? row[`tech_id_${s}`] : row.technician_id };
  for (const [k, col] of SIDE_FIELDS) out[col] = row[`${k}_${s}`];
  return out;
}
function overlapStopPremise(r, s) {
  const stop = toSharedOverlapStop(r, s);
  return {
    ...stop, alloc_key: r[`alloc_${s}`] || allocationKey(stop), unassigned: r[`tech_id_${s}`] === null,
    cust_name: String(r[`cust_${s}`] || '').trim().toLowerCase(), start: r[`start_${s}`] ? String(r[`start_${s}`]).slice(0, 5) : '',
  };
}
const sameOverlapCustomer = (s1, s2) => (
  s1.customer_id != null && s2.customer_id != null ? String(s1.customer_id) === String(s2.customer_id) : Boolean(s1.cust_name && s1.cust_name === s2.cust_name)
);

function sameOverlapStop(s1, s2) {
  if (s1.unassigned !== s2.unassigned || !sameOverlapCustomer(s1, s2)) return false;
  if (s1.visit_id != null && s2.visit_id != null && String(s1.visit_id) === String(s2.visit_id)) return true;
  if (s1.alloc_key != null && s2.alloc_key != null && s1.alloc_key === s2.alloc_key) return true;
  if (s1.start !== s2.start) return false;
  if (s1.id != null && s2.id != null && String(s1.id) === String(s2.id)) return true;
  return !(s1.ambiguous || s2.ambiguous) && samePlace(s1, s2);
}

function overlapBucketKey(r, pA, pB) {
  const [kA, kB] = [pA, pB].map((p) => p.cust_name || (p.customer_id != null ? `id:${p.customer_id}` : ''));
  return `${fmtDate(r.scheduled_date)}|${r.technician_id ?? ''}|${kA <= kB ? `${kA}|${kB}` : `${kB}|${kA}`}`;
}
const sameOverlapPremisePair = (a1, a2, b1, b2) => (
  (sameOverlapStop(a1, b1) && sameOverlapStop(a2, b2)) || (sameOverlapStop(a1, b2) && sameOverlapStop(a2, b1))
);
function markAmbiguousBucketStops(items) {
  const stops = items.flatMap((it) => [it.pA, it.pB]);
  for (const s of stops) {
    if (s.visit_id != null || s.alloc_key != null) continue;
    const peers = stops.filter((o) => o !== s && s.unassigned === o.unassigned && s.start === o.start && sameOverlapCustomer(s, o));
    if (isAmbiguousByPlace(s, peers)) s.ambiguous = true;
  }
}
function dedupeBucket(items) {
  if (items.length === 1) return [items[0]];
  markAmbiguousBucketStops(items);
  const groups = [];
  for (const it of items) {
    const hit = groups.find((g) => g.members.every((m) => sameOverlapPremisePair(m.pA, m.pB, it.pA, it.pB)));
    if (!hit) { groups.push({ row: { ...it.row }, idx: it.idx, members: [it] }); continue; }
    hit.members.push(it);
    if ((hit.row.locked_a === true && hit.row.locked_b === true) && !(it.row.locked_a === true && it.row.locked_b === true)) hit.row = { ...it.row };
  }
  return groups;
}
function dedupeOverlaps(rows = []) {
  if (!Array.isArray(rows) || !rows.length || rows[DEDUPED_OVERLAPS]) return Array.isArray(rows) ? rows : [];
  const buckets = new Map();
  rows.forEach((row, idx) => {
    const [pA, pB] = [overlapStopPremise(row, 'a'), overlapStopPremise(row, 'b')];
    const key = overlapBucketKey(row, pA, pB);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push({ row, pA, pB, idx });
  });
  const kept = [];
  for (const items of buckets.values()) kept.push(...dedupeBucket(items));
  const out = kept.sort((a, b) => a.idx - b.idx).map((g) => ({ ...g.row }));
  out[DEDUPED_OVERLAPS] = true;
  return out;
}

module.exports = { findScheduledOverlaps, verifyDbSharedOverlapCandidates, exceedsSharedDuration, toSharedOverlapStop, dedupeOverlaps };
