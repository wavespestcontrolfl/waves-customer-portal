'use strict';

/**
 * Overlap window (reusing shared-arrival-windows.js collapsePhysicalStops +
 * verifyTechDaySharedHours/routeFitsSharedHour) & co-visit deduplication
 * helpers for nightly-audit-email.js ($0/mo, read-only).
 */
const { toDateStr } = require('./dates');
const { samePlace } = require('./current-conflict');
const { currentOrder, baseWorkDuration, workDuration, startCoVisitChain, advanceCoVisit, effectivePremise } = require('../route-reorder-window-fit');
const { premiseStampConflicts } = require('../stamped-address');
const { allocationKey } = require('../scheduling/visit-capacity');
const { normalizeRampMinutes } = require('../scheduling/tech-ramp');
const { parseHHMM, rowBlockMinutes } = require('../scheduling/window-rules');
const { techScopedConfirmActive } = require('../scheduling/occupancy');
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
  const { startMin, endMin } = rowBlockMinutes(row);
  if (startMin != null && endMin != null) return endMin - startMin;
  return Number(row?.estimated_duration_minutes) > 0 ? Number(row.estimated_duration_minutes) : 60;
}

function mergedCoVisitWorkMin(rows) {
  if (rows.length === 1) return workDuration(rows[0]);
  let chain = { clock: 0, arrivalMin: 0, ...startCoVisitChain(rows[0]) };
  for (const r of rows.slice(1)) chain = advanceCoVisit(chain, r);
  return chain.coMerged;
}

function physicalStopOccupiedEnd(ps) {
  let [maxRowEnd, summedSpan, summedBaseWork, maxRamp] = [null, 0, 0, 0];
  const timedStarts = new Set();
  for (const r of ps.rows) {
    const dur = rawRowDurationMin(r);
    summedSpan += dur;
    summedBaseWork += baseWorkDuration(r);
    maxRamp = Math.max(maxRamp, normalizeRampMinutes(r.ramp_extra_minutes));
    const start = parseHHMM(r.window_start);
    if (start != null) { timedStarts.add(start); maxRowEnd = maxRowEnd == null ? start + dur : Math.max(maxRowEnd, start + dur); }
  }
  if (maxRowEnd == null || ps.startMin == null) return maxRowEnd;
  const workEnd = Number.isFinite(ps.workMin) && ps.workMin > 0 ? ps.startMin + ps.workMin : 0;
  const isGrouped = ps.rows.some((r) => r.visit_id != null || Boolean(allocationKey(r)));
  let bestEnd = Math.max(maxRowEnd, workEnd, isGrouped ? ps.startMin + Math.max(summedSpan, summedBaseWork) + maxRamp : 0);
  if (timedStarts.size > 1) {
    for (const s of timedStarts) {
      const suffix = ps.rows.filter((r) => { const rs = parseHHMM(r.window_start); return rs != null && rs >= s; });
      bestEnd = Math.max(bestEnd, s + mergedCoVisitWorkMin(suffix));
    }
  }
  return bestEnd;
}

function buildPhysicalStopMaps(physicalStops) {
  const [endById, lockedById, stopKeyById] = [new Map(), new Map(), new Map()];
  for (const ps of physicalStops) {
    const end = ps.occEnd ?? physicalStopOccupiedEnd(ps);
    const allLocked = ps.rows.length > 0 && ps.rows.every((r) => r.auto_dispatch_locked === true);
    const stopKey = `stop:${ps.rows.map((r) => String(r.id)).sort().join(',')}`;
    for (const r of ps.rows) {
      const id = String(r.id);
      if (end != null) endById.set(id, end);
      lockedById.set(id, allLocked);
      stopKeyById.set(id, stopKey);
    }
  }
  return { endById, lockedById, stopKeyById };
}

const hasConflictingProperty = (a, b) => (
  a.property_id != null && b.property_id != null ? String(a.property_id) !== String(b.property_id) : premiseStampConflicts(effectivePremise(a), effectivePremise(b))
);

function isSamePremiseStop(a, b) {
  if (a.customer_id == null || b.customer_id == null || String(a.customer_id) !== String(b.customer_id) || hasConflictingProperty(a, b)) return false;
  if (a.visit_id != null && b.visit_id != null && String(a.visit_id) === String(b.visit_id)) return true;
  const allocA = allocationKey(a);
  return (allocA && allocA === allocationKey(b)) || samePlace(a, b);
}

function hasPairwiseConflict(rows, pred) {
  for (let i = 0; i < rows.length; i += 1) for (let j = i + 1; j < rows.length; j += 1) if (!pred(rows[i], rows[j])) return true;
  return false;
}
const isAmbiguousByPred = (target, peers, pred = samePlace) => hasPairwiseConflict(peers.filter((o) => o !== target && pred(target, o)), pred);

function splitVisitByConnectedWindows(rows) {
  const timed = rows.filter((r) => parseHHMM(r.window_start) != null).sort((a, b) => parseHHMM(a.window_start) - parseHHMM(b.window_start));
  const windowless = rows.filter((r) => parseHHMM(r.window_start) == null);
  if (timed.length <= 1) return [rows];
  const rowEnd = (r) => parseHHMM(r.window_start) + rawRowDurationMin(r);
  const components = [[timed[0]]];
  let maxHi = rowEnd(timed[0]);
  for (let i = 1; i < timed.length; i += 1) {
    const [start, hi] = [parseHHMM(timed[i].window_start), rowEnd(timed[i])];
    if (start <= maxHi) { components[components.length - 1].push(timed[i]); maxHi = Math.max(maxHi, hi); }
    else { components.push([timed[i]]); maxHi = hi; }
  }
  if (windowless.length) for (const c of components) c.push(...windowless);
  return components;
}

const windowsOverlapAny = (wsA, wsB) => wsA.some((a) => wsB.some((b) => a.start < b.end && b.start < a.end));
const sameWindowlessVisit = (a, b) => !a.windows.length && !b.windows.length && a.r.visit_id != null && String(a.r.visit_id) === String(b.r.visit_id);

function findAmbiguousByEntries(entries) {
  const ambig = new Set();
  for (const item of entries) {
    const peers = entries
      .filter((o) => String(o.r.customer_id) === String(item.r.customer_id)
        && (windowsOverlapAny(item.windows, o.windows) || sameWindowlessVisit(item, o)))
      .map((o) => o.r);
    if (isAmbiguousByPred(item.r, peers, isSamePremiseStop)) ambig.add(item.r);
  }
  return ambig;
}

function findAmbiguousDayRows(rows) {
  const timedByVisit = new Map();
  const base = rows.map((r) => {
    const start = parseHHMM(r.window_start);
    const w = start != null ? { start, end: start + rawRowDurationMin(r) } : null;
    if (w && r.visit_id != null) {
      const k = String(r.visit_id);
      if (!timedByVisit.has(k)) timedByVisit.set(k, []);
      timedByVisit.get(k).push(w);
    }
    return { r, w };
  });
  return findAmbiguousByEntries(base.map(({ r, w }) => ({
    r, windows: w ? [w] : (r.visit_id != null ? (timedByVisit.get(String(r.visit_id)) || []) : []),
  })));
}

function splitConflictingPhysicalStops(physicalStops, dayAmbig = null) {
  const ambig = dayAmbig || findAmbiguousDayRows(physicalStops.flatMap((ps) => ps.rows));
  const out = [];
  for (const ps of physicalStops) {
    const hasVisit = ps.rows.some((r) => r.visit_id != null);
    const hasAmbig = ps.rows.some((r) => ambig.has(r));
    const needsSplit = ps.rows.length > 1 && (hasAmbig || hasPairwiseConflict(ps.rows, isSamePremiseStop) || hasVisit);
    if (!needsSplit) { out.push(ps); continue; }
    const groups = [];
    for (const r of ps.rows) {
      const grp = ambig.has(r) ? null : groups.find((g) => !ambig.has(g[0]) && g.every((p) => isSamePremiseStop(p, r)));
      if (grp) grp.push(r); else groups.push([r]);
    }
    const finalGroups = groups.flatMap((g) => (g.some((r) => r.visit_id != null) ? splitVisitByConnectedWindows(g) : [g]));
    if (finalGroups.length === 1 && finalGroups[0].length === ps.rows.length) { out.push(ps); continue; }
    for (const g of finalGroups) out.push(...collapsePhysicalStops(g));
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
      !isHardConflictRow(r, techId) && !(rawRowDurationMin(r) > maxSharedMin) && hasUsableCoords(r)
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

function sideFields(r, locked, stopKey, s) {
  const out = { [`tech_id_${s}`]: r.technician_id ?? null, [`alloc_${s}`]: allocationKey(r), [`locked_${s}`]: locked, [`stop_key_${s}`]: stopKey || null };
  for (const [k, col] of SIDE_FIELDS) out[`${k}_${s}`] = r[col];
  return out;
}
function pairTechMeta(a, b) {
  const hasUnassigned = a.technician_id == null || b.technician_id == null;
  const crossTech = !hasUnassigned && String(a.technician_id) !== String(b.technician_id);
  const techId = crossTech ? null : (a.technician_id ?? b.technician_id ?? null);
  const tech = crossTech ? ([a.tech, b.tech].filter(Boolean).join(' / ') || 'Tech') : (a.tech || b.tech || (techId == null ? 'Unassigned' : null));
  return { hasUnassigned, crossTech, techId, tech };
}
function toOverlapPairRow(a, b, approvedHours) {
  const [first, second] = String(a.s.id) <= String(b.s.id) ? [a, b] : [b, a];
  const { hasUnassigned, crossTech, techId, tech } = pairTechMeta(first.s, second.s);
  const sameAlignedHour = first.start != null && first.start === second.start && first.start % 60 === 0;
  return {
    scheduled_date: first.s.scheduled_date, technician_id: techId, tech,
    physical_hour_ok: !hasUnassigned && !crossTech && sameAlignedHour && approvedHours.has(Math.floor(first.start / 60)),
    ...sideFields(first.s, first.locked, first.stopKey, 'a'), ...sideFields(second.s, second.locked, second.stopKey, 'b'),
  };
}
function resolveDayApprovedHours(ordered, physicalStops, { dayMeta = null, deferRouteCheck = false, blockedHours = null } = {}) {
  const candidateHours = cleanSharedHoursFromPhysical(physicalStops, ordered[0]?.technician_id);
  if (blockedHours) blockedHours.forEach((h) => candidateHours.delete(h));
  if (!candidateHours.size || deferRouteCheck) return candidateHours;
  const verified = verifiedSharedHoursInMemory(ordered, dayMeta);
  return new Set([...candidateHours].filter((h) => verified.has(h)));
}
const rowOrderKey = (r) => `${String(parseHHMM(r.window_start) ?? 99999).padStart(5, '0')}|${String(r.id ?? '')}`;
const sortRowsCanonically = (rows) => [...rows].sort((a, b) => rowOrderKey(a).localeCompare(rowOrderKey(b)));
function groupsCanMergeOccupancy(a, b, ambig) {
  if (a.startMin == null || a.occEnd == null || b.startMin == null || b.occEnd == null) return false;
  if (a.rows.some((r) => ambig.has(r)) || b.rows.some((r) => ambig.has(r))) return false;
  return a.startMin < b.occEnd && b.startMin < a.occEnd && a.rows.every((ar) => b.rows.every((br) => isSamePremiseStop(ar, br)));
}
function findFirstMergePair(groups, ambig) {
  for (let i = 0; i < groups.length; i += 1) for (let j = i + 1; j < groups.length; j += 1) if (groupsCanMergeOccupancy(groups[i], groups[j], ambig)) return [i, j];
  return null;
}
const findAmbiguousOccupancyRows = (groups) => findAmbiguousByEntries(
  groups.flatMap((g) => g.rows.map((r) => ({ r, windows: g.startMin != null && g.occEnd != null ? [{ start: g.startMin, end: g.occEnd }] : [] }))),
);
function mergeSamePremiseOccupancyStops(physicalStops, dayAmbig = null) {
  const groups = physicalStops
    .map((ps) => ({ ...ps, rows: sortRowsCanonically(ps.rows), occEnd: physicalStopOccupiedEnd(ps) }))
    .sort((a, b) => (a.startMin ?? 99999) - (b.startMin ?? 99999) || rowOrderKey(a.rows[0]).localeCompare(rowOrderKey(b.rows[0])));
  const ambig = new Set([...(dayAmbig || []), ...findAmbiguousOccupancyRows(groups)]);
  for (let pair = findFirstMergePair(groups, ambig); pair; pair = findFirstMergePair(groups, ambig)) {
    const [i, j] = pair;
    const prevMaxEnd = Math.max(groups[i].occEnd ?? 0, groups[j].occEnd ?? 0);
    const byId = new Map();
    for (const r of [...groups[i].rows, ...groups[j].rows]) byId.set(String(r.id), r);
    const rows = sortRowsCanonically([...byId.values()]);
    const startMin = Math.min(groups[i].startMin, groups[j].startMin);
    groups[i] = { ...groups[i], rows, startMin, workMin: mergedCoVisitWorkMin(rows) };
    groups[i].occEnd = Math.max(prevMaxEnd, physicalStopOccupiedEnd(groups[i]));
    groups.splice(j, 1);
  }
  return groups;
}
function prepareDayStops(dayStops, extraAmbigRows = []) {
  const ordered = currentOrder(dayStops);
  const basePhysical = collapsePhysicalStops(ordered);
  let ambig = findAmbiguousDayRows([...ordered, ...extraAmbigRows]);
  let physicalStops = splitConflictingPhysicalStops(basePhysical, ambig);
  let occupancyStops = mergeSamePremiseOccupancyStops(physicalStops, ambig);
  const lateAmbig = findAmbiguousOccupancyRows(occupancyStops);
  if ([...lateAmbig].some((r) => !ambig.has(r))) {
    ambig = new Set([...ambig, ...lateAmbig]);
    physicalStops = splitConflictingPhysicalStops(basePhysical, ambig);
    occupancyStops = mergeSamePremiseOccupancyStops(physicalStops, ambig);
  }
  const { endById, lockedById, stopKeyById } = buildPhysicalStopMaps(occupancyStops);
  const timed = ordered
    .map((s) => ({
      s, start: parseHHMM(s.window_start), end: endById.get(String(s.id)),
      locked: lockedById.has(String(s.id)) ? lockedById.get(String(s.id)) : (s.auto_dispatch_locked === true),
      stopKey: stopKeyById.get(String(s.id)) || null, ambiguous: ambig.has(s),
    }))
    .filter((x) => x.start != null && x.end != null);
  return { ordered, physicalStops, timed };
}
const pushOverlapIfHit = (a, b, approvedHours, out) => {
  if (a.stopKey && b.stopKey && a.stopKey === b.stopKey) return;
  const samePremise = !(a.ambiguous || b.ambiguous) && isSamePremiseStop(a.s, b.s);
  if (!samePremise && a.start < b.end && b.start < a.end) out.push(toOverlapPairRow(a, b, approvedHours));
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
function blockedHoursForTech(idx, preps, unassignedHours, techScoped) {
  const blocked = new Set(unassignedHours);
  if (techScoped) return blocked;
  preps.forEach((p, k) => { if (k !== idx) unassignedBlockedHours(p.prep.timed).forEach((h) => blocked.add(h)); });
  return blocked;
}
function collectCrossTechOverlaps(preps, out) {
  for (let i = 0; i < preps.length; i += 1) for (let j = i + 1; j < preps.length; j += 1) collectCrossOverlaps(preps[i].prep.timed, preps[j].prep.timed, out);
}

function markExpandedCrossAmbiguity(preps, unPrep, techScoped) {
  const allTimed = [...(unPrep?.timed || []), ...preps.flatMap((p) => p.prep.timed)];
  if (allTimed.length < 2) return;
  const crossAmbig = findAmbiguousByEntries(allTimed.map((t) => ({ r: t.s, windows: [{ start: t.start, end: t.end }] })));
  for (const t of unPrep?.timed || []) if (crossAmbig.has(t.s)) t.ambiguous = true;
  if (!techScoped) for (const t of allTimed) if (crossAmbig.has(t.s)) t.ambiguous = true;
}
function collectDateOverlaps(dateStr, { byTech, unassigned }, out, opts) {
  const techScoped = techScopedConfirmActive();
  const allAssigned = [...byTech.values()].flat();
  const unPrep = unassigned.length ? prepareDayStops(unassigned, allAssigned) : null;
  const unassignedHours = unPrep ? unassignedBlockedHours(unPrep.timed) : new Set();
  const preps = [...byTech.entries()].map(([techKey, dayStops]) => ({
    techKey,
    prep: prepareDayStops(dayStops, techScoped ? unassigned : [...allAssigned.filter((r) => String(r.technician_id) !== techKey), ...unassigned]),
  }));
  markExpandedCrossAmbiguity(preps, unPrep, techScoped);
  if (unPrep && unPrep.timed.length >= 2) collectPairOverlaps(unPrep.timed, out, new Set());
  preps.forEach(({ techKey, prep }, idx) => {
    if (prep.timed.length >= 2) {
      const blockedHours = blockedHoursForTech(idx, preps, unassignedHours, techScoped);
      const approvedHours = resolveDayApprovedHours(prep.ordered, prep.physicalStops, {
        dayMeta: opts.dayMetaByKey?.get(`${dateStr}|${techKey}`) || null,
        deferRouteCheck: opts.deferRouteCheck === true, blockedHours,
      });
      collectPairOverlaps(prep.timed, out, approvedHours);
    }
    if (unPrep?.timed.length && prep.timed.length) collectCrossOverlaps(prep.timed, unPrep.timed, out);
  });
  if (!techScoped) collectCrossTechOverlaps(preps, out);
}

function findScheduledOverlaps(stops = [], opts = {}) {
  const out = [];
  for (const [dateStr, bucket] of groupStopsByDate(stops).entries()) collectDateOverlaps(dateStr, bucket, out, opts);
  return out.sort((x, y) => (
    fmtDate(x.scheduled_date).localeCompare(fmtDate(y.scheduled_date))
    || String(x.start_a || '').localeCompare(String(y.start_a || ''))
    || String(x.start_b || '').localeCompare(String(y.start_b || ''))
    || String(x.id_a || '').localeCompare(String(y.id_a || ''))
    || String(x.id_b || '').localeCompare(String(y.id_b || ''))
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

const exceedsSharedDuration = (row) => (
  rawRowDurationMin({ window_start: row.start_a, window_end: row.end_a, estimated_duration_minutes: row.dur_a }) > (SHARED_WINDOW_MAX_WIDTH_MIN || 60)
  || rawRowDurationMin({ window_start: row.start_b, window_end: row.end_b, estimated_duration_minutes: row.dur_b }) > (SHARED_WINDOW_MAX_WIDTH_MIN || 60)
);

function toSharedOverlapStop(row, s) {
  const out = { scheduled_date: row.scheduled_date, technician_id: row[`tech_id_${s}`] !== undefined ? row[`tech_id_${s}`] : row.technician_id };
  for (const [k, col] of SIDE_FIELDS) out[col] = row[`${k}_${s}`];
  return out;
}
function overlapStopPremise(r, s) {
  const stop = toSharedOverlapStop(r, s);
  return {
    ...stop, alloc_key: r[`alloc_${s}`] || allocationKey(stop), unassigned: r[`tech_id_${s}`] === null,
    stop_key: r[`stop_key_${s}`] || null,
    cust_name: String(r[`cust_${s}`] || '').trim().toLowerCase(), start: r[`start_${s}`] ? String(r[`start_${s}`]).slice(0, 5) : '',
  };
}
const sameOverlapCustomer = (s1, s2) => (
  s1.customer_id != null && s2.customer_id != null ? String(s1.customer_id) === String(s2.customer_id) : Boolean(s1.cust_name && s1.cust_name === s2.cust_name)
);

const sameLegacyExplicitGroup = (s1, s2) => (
  (s1.visit_id != null && s2.visit_id != null && String(s1.visit_id) === String(s2.visit_id))
  || (s1.alloc_key != null && s2.alloc_key != null && s1.alloc_key === s2.alloc_key)
);

function sameOverlapStop(s1, s2) {
  if (String(s1.technician_id ?? '') !== String(s2.technician_id ?? '') || !sameOverlapCustomer(s1, s2) || hasConflictingProperty(s1, s2)) return false;
  if (s1.stop_key != null && s2.stop_key != null) return s1.stop_key === s2.stop_key;
  if (sameLegacyExplicitGroup(s1, s2)) return true;
  if (s1.start !== s2.start) return false;
  return (s1.id != null && s2.id != null && String(s1.id) === String(s2.id)) || (!(s1.ambiguous || s2.ambiguous) && samePlace(s1, s2));
}

function overlapBucketKey(r, pA, pB) {
  const [kA, kB] = [pA, pB].map((p) => p.cust_name || (p.customer_id != null ? `id:${p.customer_id}` : ''));
  return `${fmtDate(r.scheduled_date)}|${r.technician_id ?? ''}|${kA <= kB ? `${kA}|${kB}` : `${kB}|${kA}`}`;
}
const sameOverlapPremisePair = (a1, a2, b1, b2) => (
  (sameOverlapStop(a1, b1) && sameOverlapStop(a2, b2)) || (sameOverlapStop(a1, b2) && sameOverlapStop(a2, b1))
);
const legacyStopKey = (s) => (s.id != null ? `id:${s.id}|${s.technician_id ?? ''}|${s.start}` : null);
function markAmbiguousBucketStops(items) {
  const legacyStops = items.flatMap((it) => [it.pA, it.pB]).filter((s) => s.stop_key == null);
  const unique = new Map();
  for (const s of legacyStops) {
    const k = legacyStopKey(s) || Symbol('u');
    if (!unique.has(k)) unique.set(k, s);
  }
  const uniqList = [...unique.values()];
  const ambigKeys = new Set();
  for (const [k, s] of unique.entries()) {
    const peers = uniqList.filter((o) => o !== s && String(s.technician_id ?? '') === String(o.technician_id ?? '') && s.start === o.start && sameOverlapCustomer(s, o));
    if (isAmbiguousByPred(s, peers, samePlace)) ambigKeys.add(k);
  }
  if (!ambigKeys.size) return;
  for (const s of legacyStops) { if (ambigKeys.has(legacyStopKey(s))) s.ambiguous = true; }
}
const pickPreferredOverlapRow = (prev, next) => (
  (prev.locked_a === true && prev.locked_b === true) && !(next.locked_a === true && next.locked_b === true) ? { ...next } : prev
);
function dedupeBucket(items) {
  if (items.length === 1) return [items[0]];
  if (items.every((it) => it.pA.stop_key != null && it.pB.stop_key != null)) {
    const byKey = new Map();
    for (const it of items) {
      const [s1, s2] = it.pA.stop_key <= it.pB.stop_key ? [it.pA.stop_key, it.pB.stop_key] : [it.pB.stop_key, it.pA.stop_key];
      const k = `${s1}|${s2}`;
      const hit = byKey.get(k);
      if (!hit) byKey.set(k, { row: { ...it.row }, idx: it.idx });
      else hit.row = pickPreferredOverlapRow(hit.row, it.row);
    }
    return [...byKey.values()];
  }
  markAmbiguousBucketStops(items);
  const groups = [];
  for (const it of items) {
    const hit = groups.find((g) => g.members.every((m) => sameOverlapPremisePair(m.pA, m.pB, it.pA, it.pB)));
    if (!hit) { groups.push({ row: { ...it.row }, idx: it.idx, members: [it] }); continue; }
    hit.members.push(it);
    hit.row = pickPreferredOverlapRow(hit.row, it.row);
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
