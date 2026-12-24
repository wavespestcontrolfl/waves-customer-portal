'use strict';

// Overlap window (shared-arrival-windows.js) & co-visit dedupe helpers for nightly-audit-email.js ($0/mo, read-only).
const { toDateStr } = require('./dates');
const { validDateOnly, diffDateOnlyDays } = require('../../utils/date-only');
const { samePlace, farPairVerdict } = require('./current-conflict');
const { currentOrder, effectivePremise } = require('../route-reorder-window-fit');
const { premiseStampConflicts } = require('../stamped-address');
const { allocationKey } = require('../scheduling/visit-capacity');
const { plannedWorkMinutes } = require('../scheduling/planning-minutes');
const { normalizeRampMinutes } = require('../scheduling/tech-ramp');
const { techScopedConfirmActive } = require('../scheduling/occupancy');
const sharedWindows = require('../scheduling/shared-arrival-windows');
const { SHARED_WINDOW_MAX_WIDTH_MIN, sharedArrivalWindowsLive, hasUsableCoords, collapsePhysicalStops, checkSharedHourOccupancy, isHardConflictRow } = sharedWindows;
const fmtDate = (val) => toDateStr(val) || '?';
const [TIME_RE, END_OF_DAY_RE] = [/^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?$/, /^24:00(?::00(?:\.0+)?)?$/];
const [US_PER_MIN, US_PER_HOUR, US_PER_DAY] = [60e6, 3600e6, 86400e6];
const [DEDUPED_OVERLAPS, pushMap] = [Symbol('dedupedOverlaps'), (m, k, v) => (m.get(k) || m.set(k, []).get(k)).push(v)];
const SIDE_FIELDS = Object.entries({
  id: 'id', customer_id: 'customer_id', property_id: 'property_id', visit_id: 'visit_id', status: 'status', start: 'window_start', end: 'window_end',
  dur: 'estimated_duration_minutes', svc: 'service_type', rpv: 'reservation_policy_version', rsm: 'reservation_service_mix', held: 'held_at', cust: 'customer_name',
  addr1: 'service_address_line1', addr2: 'service_address_line2', addr_city: 'service_address_city', addr_zip: 'service_address_zip',
  cust_addr1: 'customer_address_line1', cust_addr2: 'customer_address_line2', cust_city: 'customer_city', cust_state: 'customer_state', cust_zip: 'customer_zip',
});

function parseTimeUs(val, allow24 = false) {
  const text = String(val ?? '').trim();
  if (allow24 && END_OF_DAY_RE.test(text)) return US_PER_DAY;
  const m = text.match(TIME_RE);
  if (!m) return null;
  const [hh, mm, ss, rawFrac] = [Number(m[1]), Number(m[2]), Number(m[3] || 0), m[4] || ''];
  if (hh > 23 || mm > 59 || ss > 59) return null;
  return ((hh * 60 + mm) * 60 + ss) * 1e6 + Number(rawFrac.slice(0, 6).padEnd(6, '0')) + (/[1-9]/.test(rawFrac.slice(6)) ? 1 : 0);
}
function rawRowBlockUs(row) {
  const startUs = parseTimeUs(row?.window_start);
  if (startUs == null) return { startUs: null, endUs: null };
  const storedEndUs = parseTimeUs(row?.window_end, true);
  const windowEndUs = storedEndUs == null ? 0 : (storedEndUs < startUs ? storedEndUs + US_PER_DAY : storedEndUs);
  const durMin = Number(row?.estimated_duration_minutes);
  const endUs = Math.max(windowEndUs, Number.isFinite(durMin) && durMin > 0 ? startUs + Math.round(durMin * US_PER_MIN) : 0);
  return { startUs, endUs: endUs > startUs ? endUs : startUs + US_PER_HOUR };
}
function rawRowDurationUs(row) {
  const { startUs, endUs } = rawRowBlockUs(row);
  if (startUs != null && endUs != null) return endUs - startUs;
  const durMin = Number(row?.estimated_duration_minutes);
  return Number.isFinite(durMin) && durMin > 0 ? Math.round(durMin * US_PER_MIN) : US_PER_HOUR;
}
function hasAlignedSharedBounds(row) {
  const startUs = parseTimeUs(row?.window_start);
  if (startUs == null || startUs % US_PER_HOUR !== 0) return false;
  if (row?.window_end == null || String(row.window_end).trim() === '') return true;
  const endUs = parseTimeUs(row.window_end, true);
  return endUs != null && endUs > startUs && endUs % US_PER_MIN === 0;
}
function coveredHoursUs(startUs, endUs) { const [first, out] = [Math.max(0, Math.floor(startUs / US_PER_HOUR)), []]; for (let h = first, last = Math.min(23, Math.max(first, Math.ceil(Math.max(endUs, startUs + 1) / US_PER_HOUR) - 1)); h <= last; h += 1) out.push(h); return out; }
function preciseBaseWorkUs(r) { const planned = plannedWorkMinutes(r); return planned != null ? Math.round(planned * US_PER_MIN) : rawRowDurationUs(r); }
function preciseEstimateUs(r) { const planned = plannedWorkMinutes(r); if (planned != null) return Math.round(planned * US_PER_MIN); return Math.max(0, Math.round((Number('raw_estimate_minutes' in r ? r.raw_estimate_minutes : r.estimated_duration_minutes) || 0) * US_PER_MIN)); }
function mergedCoVisitWorkUs(rows) {
  let [floor, estimates, ramp] = [0, 0, 0];
  for (const r of rows) { floor = Math.max(floor, preciseBaseWorkUs(r)); estimates += preciseEstimateUs(r); ramp = Math.max(ramp, Math.round(normalizeRampMinutes(r.ramp_extra_minutes) * US_PER_MIN)); }
  return Math.max(floor, estimates) + ramp;
}
function suffixMaxEndUs(rows, timedStarts) {
  let maxEnd = 0;
  for (const s of timedStarts) maxEnd = Math.max(maxEnd, s + mergedCoVisitWorkUs(rows.filter((r) => { const rs = parseTimeUs(r.window_start); return rs != null && rs >= s; })));
  return maxEnd;
}
function explicitGroupMaxEndUs(rows) {
  const [byGroup, maxEndRef] = [new Map(), { v: 0 }];
  for (const r of rows) { const ak = allocationKey(r); if (r.visit_id != null) pushMap(byGroup, `v:${r.visit_id}`, r); if (ak) pushMap(byGroup, `a:${ak}`, r); }
  for (const gRows of byGroup.values()) {
    const start = stopStartUs(gRows);
    if (start == null) continue;
    let [sumSpan, sumBase, maxRamp] = [0, 0, 0];
    for (const r of gRows) { sumSpan += rawRowDurationUs(r); sumBase += preciseBaseWorkUs(r); maxRamp = Math.max(maxRamp, Math.round(normalizeRampMinutes(r.ramp_extra_minutes) * US_PER_MIN)); }
    maxEndRef.v = Math.max(maxEndRef.v, start + Math.max(sumSpan, sumBase) + maxRamp);
  }
  return maxEndRef.v;
}
function physicalStopOccupiedEndUs(ps) {
  let [minStart, maxRowEnd] = [null, null];
  const timedStarts = new Set();
  for (const r of ps.rows) { const [dur, start] = [rawRowDurationUs(r), parseTimeUs(r.window_start)]; if (start != null) { timedStarts.add(start); minStart = minStart == null ? start : Math.min(minStart, start); maxRowEnd = maxRowEnd == null ? start + dur : Math.max(maxRowEnd, start + dur); } }
  if (maxRowEnd == null || minStart == null) return maxRowEnd;
  const baseEnd = Math.max(maxRowEnd, ps.rows.length ? minStart + mergedCoVisitWorkUs(ps.rows) : 0, explicitGroupMaxEndUs(ps.rows));
  return timedStarts.size > 1 ? Math.max(baseEnd, suffixMaxEndUs(ps.rows, timedStarts)) : baseEnd;
}
function buildPhysicalStopMaps(physicalStops) {
  const [endById, lockedById, stopKeyById] = [new Map(), new Map(), new Map()];
  for (const ps of physicalStops) {
    const [end, allLocked] = [ps.occEndUs ?? physicalStopOccupiedEndUs(ps), ps.rows.length > 0 && ps.rows.every((r) => r.auto_dispatch_locked === true)];
    const stopKey = `stop:${ps.rows.map((r) => String(r.id)).sort().join(',')}`;
    for (const r of ps.rows) { const id = String(r.id); if (end != null) endById.set(id, end); lockedById.set(id, allLocked); stopKeyById.set(id, stopKey); }
  }
  return { endById, lockedById, stopKeyById };
}
const hasConflictingProperty = (a, b) => (a.property_id != null && b.property_id != null ? String(a.property_id) !== String(b.property_id) : premiseStampConflicts(effectivePremise(a), effectivePremise(b)));
function isSamePremiseStop(a, b) {
  if (String(a.technician_id ?? '') !== String(b.technician_id ?? '')) return false;
  if (a.customer_id == null || b.customer_id == null || String(a.customer_id) !== String(b.customer_id) || hasConflictingProperty(a, b)) return false;
  if (a.visit_id != null && b.visit_id != null && String(a.visit_id) === String(b.visit_id)) return true;
  const allocA = allocationKey(a);
  return (allocA && allocA === allocationKey(b)) || samePlace(a, b);
}
function hasPairwiseConflict(rows, pred) { for (let i = 0; i < rows.length; i += 1) for (let j = i + 1; j < rows.length; j += 1) if (!pred(rows[i], rows[j])) return true; return false; }
const isAmbiguousByPred = (target, peers, pred = samePlace) => hasPairwiseConflict(peers.filter((o) => o !== target && pred(target, o)), pred);
const hasPremiseContradiction = (target, peers) => hasPairwiseConflict(peers.filter((o) => o !== target && isSamePremiseStop(target, o)), (a, b) => !hasConflictingProperty(a, b));
function splitVisitByConnectedWindows(rows) {
  const timed = rows.filter((r) => parseTimeUs(r.window_start) != null).sort((a, b) => parseTimeUs(a.window_start) - parseTimeUs(b.window_start));
  const windowless = rows.filter((r) => parseTimeUs(r.window_start) == null);
  if (timed.length <= 1) return [rows];
  const compEnd = (c, isFirst) => physicalStopOccupiedEndUs({ rows: isFirst && windowless.length ? [...c, ...windowless] : c });
  let comp = [timed[0]];
  const components = [comp];
  let maxHi = compEnd(comp, true);
  for (let i = 1; i < timed.length; i += 1) { if (parseTimeUs(timed[i].window_start) <= maxHi) { comp.push(timed[i]); maxHi = Math.max(maxHi, compEnd(comp, components.length === 1)); } else { comp = [timed[i]]; components.push(comp); maxHi = compEnd(comp, false); } }
  if (windowless.length) components[0].push(...windowless);
  return components;
}
const windowsOverlapAny = (wsA, wsB) => wsA.some((a) => wsB.some((b) => a.start < b.end && b.start < a.end));
const sameWindowlessVisit = (a, b) => !a.windows.length && !b.windows.length && a.r.visit_id != null && String(a.r.visit_id) === String(b.r.visit_id);
function findAmbiguousByEntries(entries) {
  const ambig = new Set();
  for (const item of entries) { const peers = entries.filter((o) => String(o.r.customer_id) === String(item.r.customer_id) && (windowsOverlapAny(item.windows, o.windows) || sameWindowlessVisit(item, o))).map((o) => o.r); if (hasPremiseContradiction(item.r, peers)) ambig.add(item.r); }
  return ambig;
}
function buildRowEntries(rows) {
  const timedByVisit = new Map();
  const base = rows.map((r) => { const { startUs, endUs } = rawRowBlockUs(r); const w = startUs != null ? { start: startUs, end: endUs } : null; if (w && r.visit_id != null) pushMap(timedByVisit, String(r.visit_id), w); return { r, w }; });
  return base.map(({ r, w }) => ({ r, windows: w ? [w] : (r.visit_id != null ? (timedByVisit.get(String(r.visit_id)) || []) : []) }));
}
const findAmbiguousDayRows = (rows) => findAmbiguousByEntries(buildRowEntries(rows));
function collapsePhysicalStopsBounded(rows) {
  const origByCapped = new Map();
  const capped = rows.map((r) => {
    if (rawRowDurationUs(r) <= US_PER_DAY && !(Number(r?.slotWidthMin) > 1440)) return r;
    const copy = { ...r, slotWidthMin: 1440 };
    origByCapped.set(copy, r);
    return copy;
  });
  return collapsePhysicalStops(capped).map((ps) => (origByCapped.size ? { ...ps, lead: origByCapped.get(ps.lead) || ps.lead, rows: ps.rows.map((r) => origByCapped.get(r) || r) } : ps));
}
function rowWindowUs(r) { const { startUs, endUs } = rawRowBlockUs(r); return startUs != null ? { start: startUs, end: endUs } : null; }
function assignDeferredVisitRow(r, split) {
  const [rw, compat] = [rowWindowUs(r), split.filter((g) => g.every((p) => isSamePremiseStop(p, r)))];
  if (!rw || !compat.length) { split.push([r]); return; }
  const overlapping = compat.filter((g) => g.some((p) => { const pw = rowWindowUs(p); return pw && rw.start < pw.end && pw.start < rw.end; }));
  const touching = overlapping.length ? [] : compat.filter((g) => g.some((p) => { const pw = rowWindowUs(p); return pw && rw.start <= pw.end && pw.start <= rw.end; }));
  const target = overlapping.length === 1 ? overlapping[0] : (touching.length === 1 ? touching[0] : null);
  if (target) target.push(r); else split.push([r]);
}
function partitionVisitGroup(rows, ambig) {
  const [sorted, groups, deferred] = [sortRowsCanonically(rows), [], []];
  for (const r of sorted) {
    if (ambig.has(r)) continue;
    if (hasPremiseContradiction(r, sorted)) { deferred.push(r); continue; }
    const grp = groups.find((g) => g.every((p) => isSamePremiseStop(p, r)));
    if (grp) grp.push(r); else groups.push([r]);
  }
  const split = groups.flatMap((g) => (g.some((r) => r.visit_id != null) ? splitVisitByConnectedWindows(g) : [g]));
  for (const r of deferred) assignDeferredVisitRow(r, split);
  for (const r of sorted) if (ambig.has(r)) split.push([r]);
  return split.flatMap((g) => (g.some((r) => r.visit_id != null) ? splitVisitByConnectedWindows(g) : [g]));
}
function splitConflictingPhysicalStops(physicalStops, dayAmbig = null) {
  const [ambig, out] = [dayAmbig || findAmbiguousDayRows(physicalStops.flatMap((ps) => ps.rows)), []];
  for (const ps of physicalStops) {
    if (!(ps.rows.length > 1 && (ps.rows.some((r) => ambig.has(r) || r.visit_id != null) || hasPairwiseConflict(ps.rows, isSamePremiseStop)))) { out.push(ps); continue; }
    const finalGroups = partitionVisitGroup(ps.rows, ambig);
    if (finalGroups.length === 1 && finalGroups[0].length === ps.rows.length) { out.push(ps); continue; }
    for (const g of finalGroups) out.push(...collapsePhysicalStopsBounded(g));
  }
  return out;
}
function stopStartUs(rows) { let min = null; for (const r of rows) { const s = parseTimeUs(r.window_start); if (s != null && (min == null || s < min)) min = s; } return min; }
function unassignedBlockedHours(unassignedTimed) { const blocked = new Set(); for (const u of unassignedTimed) for (const h of coveredHoursUs(u.start, u.end)) blocked.add(h); return blocked; }
function mergedBlockedHours(occupancyStops) {
  const [maxSharedUs, blocked] = [(SHARED_WINDOW_MAX_WIDTH_MIN || 60) * US_PER_MIN, new Set()];
  for (const ps of occupancyStops) {
    if (ps.startUs == null || ps.occEndUs == null) continue;
    const hours = coveredHoursUs(ps.startUs, ps.occEndUs);
    if (hours.length > 1 || (ps.occEndUs - ps.startUs) > maxSharedUs) hours.forEach((h) => blocked.add(h));
  }
  return blocked;
}
function toPrecisePhysicalStops(physicalStops) {
  const maxSharedUs = (SHARED_WINDOW_MAX_WIDTH_MIN || 60) * US_PER_MIN;
  return physicalStops.map((ps) => {
    const [startUs, occEndUs] = [stopStartUs(ps.rows), physicalStopOccupiedEndUs(ps)];
    const hours = startUs != null && occEndUs != null ? coveredHoursUs(startUs, occEndUs) : ps.hours;
    const shareable = ps.shareable === true && startUs != null && occEndUs != null && (occEndUs - startUs) <= maxSharedUs && ps.rows.every((r) => hasAlignedSharedBounds(r) && !(rawRowDurationUs(r) > maxSharedUs));
    return { ...ps, hours, shareable };
  });
}
function cleanSharedHoursFromPhysical(physicalStops, techId) {
  const [maxSharedUs, preciseStops] = [(SHARED_WINDOW_MAX_WIDTH_MIN || 60) * US_PER_MIN, toPrecisePhysicalStops(physicalStops)];
  const [occ, approved] = [checkSharedHourOccupancy(preciseStops), new Set()];
  for (const hour of occ.sharedHours) {
    const inHourRows = preciseStops.filter((ps) => ps.hours.includes(hour)).flatMap((ps) => ps.rows);
    if (inHourRows.length > 0 && inHourRows.every((r) => !isHardConflictRow(r, techId) && hasAlignedSharedBounds(r) && !(rawRowDurationUs(r) > maxSharedUs) && hasUsableCoords(r))) approved.add(hour);
  }
  return approved;
}
function normalizeForRouteSim(splitBase, ordered) {
  const meta = new Map();
  splitBase.forEach((ps, gIdx) => { for (const r of ps.rows) meta.set(r, { gIdx, solo: ps.rows.length === 1 }); });
  return {
    simStops: ordered.map((r) => { const m = meta.get(r); return !m ? r : { ...r, customer_id: r.customer_id != null ? `${r.customer_id}::g${m.gIdx}` : r.customer_id, visit_id: m.solo ? null : (r.visit_id != null ? `${r.visit_id}::g${m.gIdx}` : null) }; }),
    visitSplitStops: ordered.map((r) => { const m = meta.get(r); return !m || r.visit_id == null ? r : { ...r, visit_id: m.solo ? null : `${r.visit_id}::g${m.gIdx}` }; }),
  };
}
const blockedIntervalHitsHour = (blockedIntervals, hour) => (blockedIntervals || []).some((b) => b && Number.isFinite(b.startMin) && Number.isFinite(b.endMin) && b.startMin < (hour + 2) * 60 && b.endMin > hour * 60);
function hourFitsBlockedIntervals(splitBase, hour, { blockedIntervals = [], maxPairMiles } = {}) {
  if (!blockedIntervalHitsHour(blockedIntervals, hour)) return true;
  const hourRows = splitBase.filter((ps) => ps.hours.includes(hour)).flatMap((ps) => ps.rows);
  if (!hourRows.length) return true;
  const origins = hourRows
    .filter((r) => r?.lat != null && r?.lng != null)
    .map((r) => ({ lat: Number(r.lat), lng: Number(r.lng) }));
  const starts = origins.length ? origins : [undefined];
  return starts.some((origin) => sharedWindows.routeFitsSharedHour({
    stops: hourRows,
    origin,
    departureMin: hour * 60,
    blockedIntervals,
    maxPairMiles,
    allowEqualHourPermutations: true,
  }).fits === true);
}
// `maxPairMiles` null: every rule but the distance cap.
function verifyCorrectedDaySharedHours(ordered, { blockedIntervals = [] } = {}, candidateHours, maxPairMiles = undefined) {
  if (!candidateHours?.size || !ordered.length) return new Set();
  if (ordered.some((s) => s && (rawRowDurationUs(s) > US_PER_DAY || Number(s.slotWidthMin) > 1440))) return new Set();
  const splitBase = splitConflictingPhysicalStops(collapsePhysicalStopsBounded(ordered));
  const { visitSplitStops } = normalizeForRouteSim(splitBase, ordered);
  const [visitOcc, splitOcc, mergedBlocked] = [checkSharedHourOccupancy(toPrecisePhysicalStops(collapsePhysicalStopsBounded(visitSplitStops)), { maxPairMiles }), checkSharedHourOccupancy(toPrecisePhysicalStops(splitBase), { maxPairMiles }), mergedBlockedHours(mergeSamePremiseOccupancyStops(splitBase))];
  return new Set([...candidateHours].filter((h) => visitOcc.sharedHours.includes(h) && splitOcc.sharedHours.includes(h) && !visitOcc.invalidHours.has(h) && !splitOcc.invalidHours.has(h) && !mergedBlocked.has(h) && hourFitsBlockedIntervals(splitBase, h, { blockedIntervals, maxPairMiles })));
}
const verifiedSharedHoursInMemory = (ordered, dayMeta = null, candidateHours = null) => verifyCorrectedDaySharedHours(ordered, { blockedIntervals: dayMeta?.blockedIntervals || [] }, candidateHours);
function sideFields(r, locked, stopKey, s) { const out = { [`date_${s}`]: fmtDate(r.scheduled_date), [`tech_id_${s}`]: r.technician_id ?? null, [`alloc_${s}`]: allocationKey(r), [`locked_${s}`]: locked, [`stop_key_${s}`]: stopKey || null }; for (const [k, col] of SIDE_FIELDS) out[`${k}_${s}`] = r[col]; return out; }
function pairTechMeta(a, b) {
  const hasUnassigned = a.technician_id == null || b.technician_id == null;
  const crossTech = !hasUnassigned && String(a.technician_id) !== String(b.technician_id);
  const techId = crossTech ? null : (a.technician_id ?? b.technician_id ?? null);
  return { hasUnassigned, crossTech, techId, tech: crossTech ? ([a.tech, b.tech].filter(Boolean).join(' / ') || 'Tech') : (a.tech || b.tech || (techId == null ? 'Unassigned' : null)) };
}
function toOverlapPairRow(a, b, approvedHours) {
  const [first, second] = String(a.s.id) <= String(b.s.id) ? [a, b] : [b, a];
  const { hasUnassigned, crossTech, techId, tech } = pairTechMeta(first.s, second.s);
  const sameAlignedHour = !first.spillover && !second.spillover && first.start != null && first.start === second.start && first.start % US_PER_HOUR === 0;
  return { scheduled_date: first.collisionDate || second.collisionDate || first.s.scheduled_date, technician_id: techId, tech, physical_hour_ok: !hasUnassigned && !crossTech && sameAlignedHour && approvedHours.has(Math.floor(first.start / US_PER_HOUR)), ...sideFields(first.s, first.locked, first.stopKey, 'a'), ...sideFields(second.s, second.locked, second.stopKey, 'b') };
}
function resolveDayApprovedHours(ordered, physicalStops, occupancyStops, { dayMeta = null, deferRouteCheck = false, blockedHours = null } = {}) {
  if (ordered.some((r) => rawRowDurationUs(r) > US_PER_DAY || Number(r?.slotWidthMin) > 1440)) return new Set();
  const candidateHours = cleanSharedHoursFromPhysical(physicalStops, ordered[0]?.technician_id);
  mergedBlockedHours(occupancyStops).forEach((h) => candidateHours.delete(h));
  if (blockedHours) blockedHours.forEach((h) => candidateHours.delete(h));
  if (!candidateHours.size || deferRouteCheck) return candidateHours;
  const verified = verifiedSharedHoursInMemory(ordered, dayMeta, candidateHours);
  return new Set([...candidateHours].filter((h) => verified.has(h)));
}
const rowOrderKey = (r) => `${String(parseTimeUs(r.window_start) ?? US_PER_DAY * 2).padStart(12, '0')}|${String(r.id ?? '')}`;
const sortRowsCanonically = (rows) => [...rows].sort((a, b) => rowOrderKey(a).localeCompare(rowOrderKey(b)));
const sharesExplicitVisit = (a, b) => a.rows.some((ar) => b.rows.some((br) => (ar.visit_id != null && br.visit_id != null && String(ar.visit_id) === String(br.visit_id)) || (allocationKey(ar) && allocationKey(ar) === allocationKey(br))));
function groupsCanMergeOccupancy(a, b, ambig) {
  if (a.startUs == null || a.occEndUs == null || b.startUs == null || b.occEndUs == null || a.rows.some((r) => ambig.has(r)) || b.rows.some((r) => ambig.has(r))) return false;
  if (sharesExplicitVisit(a, b)) return a.startUs <= b.occEndUs && b.startUs <= a.occEndUs && a.rows.every((ar) => b.rows.every((br) => String(ar.technician_id ?? '') === String(br.technician_id ?? '') && ar.customer_id != null && String(ar.customer_id) === String(br.customer_id) && !hasConflictingProperty(ar, br)));
  return a.startUs < b.occEndUs && b.startUs < a.occEndUs && a.rows.every((ar) => b.rows.every((br) => isSamePremiseStop(ar, br)));
}
function findFirstMergePair(groups, ambig) { for (let i = 0; i < groups.length; i += 1) for (let j = i + 1; j < groups.length; j += 1) if (groupsCanMergeOccupancy(groups[i], groups[j], ambig)) return [i, j]; return null; }
const occupancyEntries = (groups) => groups.flatMap((g) => g.rows.map((r) => ({ r, windows: g.startUs != null && g.occEndUs != null ? [{ start: g.startUs, end: g.occEndUs }] : [] })));
function mergeSamePremiseOccupancyStops(physicalStops, dayAmbig = null) {
  const groups = physicalStops.map((ps) => { const rows = sortRowsCanonically(ps.rows); return { ...ps, rows, startUs: stopStartUs(rows), occEndUs: physicalStopOccupiedEndUs(ps) }; })
    .sort((a, b) => (a.startUs ?? US_PER_DAY * 2) - (b.startUs ?? US_PER_DAY * 2) || rowOrderKey(a.rows[0]).localeCompare(rowOrderKey(b.rows[0])));
  const ambig = new Set([...(dayAmbig || []), ...findAmbiguousByEntries(occupancyEntries(groups))]);
  for (let pair = findFirstMergePair(groups, ambig); pair; pair = findFirstMergePair(groups, ambig)) {
    const [[i, j], byId] = [pair, new Map()];
    const prevMaxEnd = Math.max(groups[i].occEndUs ?? 0, groups[j].occEndUs ?? 0);
    for (const r of [...groups[i].rows, ...groups[j].rows]) byId.set(String(r.id), r);
    const [rows, startUs] = [sortRowsCanonically([...byId.values()]), Math.min(groups[i].startUs, groups[j].startUs)];
    groups[i] = { ...groups[i], rows, startUs, startMin: Math.floor(startUs / US_PER_MIN), workMin: mergedCoVisitWorkUs(rows) / US_PER_MIN };
    groups[i].occEndUs = Math.max(prevMaxEnd, physicalStopOccupiedEndUs(groups[i]));
    groups.splice(j, 1);
  }
  return groups;
}
function prepareDayStops(dayStops) {
  const ordered = currentOrder(dayStops);
  const basePhysical = collapsePhysicalStopsBounded(ordered);
  let [ambig, physicalStops, occupancyStops] = [findAmbiguousDayRows(ordered), null, null];
  for (let pass = 0; pass <= ordered.length; pass += 1) {
    physicalStops = splitConflictingPhysicalStops(basePhysical, ambig);
    occupancyStops = mergeSamePremiseOccupancyStops(physicalStops, ambig);
    const lateAmbig = findAmbiguousByEntries(occupancyEntries(occupancyStops));
    if (!ordered.some((r) => lateAmbig.has(r) && !ambig.has(r))) break;
    ambig = new Set([...ambig, ...lateAmbig]);
  }
  const { endById, lockedById, stopKeyById } = buildPhysicalStopMaps(occupancyStops);
  const timed = ordered.map((s) => ({ s, start: parseTimeUs(s.window_start), end: endById.get(String(s.id)), locked: lockedById.has(String(s.id)) ? lockedById.get(String(s.id)) : (s.auto_dispatch_locked === true), stopKey: stopKeyById.get(String(s.id)) || null, ambiguous: ambig.has(s) })).filter((x) => x.start != null && x.end != null);
  return { ordered, physicalStops, occupancyStops, timed };
}
const pushOverlapIfHit = (a, b, approvedHours, out) => {
  if (a.stopKey && b.stopKey && a.stopKey === b.stopKey) return;
  const samePremise = !(a.spillover || b.spillover || a.ambiguous || b.ambiguous) && isSamePremiseStop(a.s, b.s);
  if (!samePremise && a.start < b.end && b.start < a.end) out.push(toOverlapPairRow(a, b, approvedHours));
};
function collectPairOverlaps(timed, out, approvedHours) { for (let i = 0; i < timed.length; i += 1) for (let j = i + 1; j < timed.length; j += 1) pushOverlapIfHit(timed[i], timed[j], approvedHours, out); }
function collectCrossOverlaps(techTimed, unassignedTimed, out) { const none = new Set(); for (const a of techTimed) for (const b of unassignedTimed) pushOverlapIfHit(a, b, none, out); }
function groupStopsByDate(stops) {
  const byDate = new Map();
  for (const s of stops) {
    if (!s || s.customer_id == null || (!s.window_start && s.visit_id == null)) continue;
    const dateStr = fmtDate(s.scheduled_date);
    const bucket = byDate.get(dateStr) || byDate.set(dateStr, { byTech: new Map(), unassigned: [] }).get(dateStr);
    if (s.technician_id == null) bucket.unassigned.push(s); else pushMap(bucket.byTech, String(s.technician_id), s);
  }
  return byDate;
}
function addSpilloverItems(spillCtx, dateStr, techKey, timed) {
  if (!validDateOnly(dateStr) || !spillCtx.maxDate) return;
  const futureDates = spillCtx.sortedDates.filter((d) => d > dateStr && d <= spillCtx.maxDate && validDateOnly(d));
  if (!futureDates.length) return;
  for (const t of timed) {
    if (t.end <= US_PER_DAY) continue;
    for (const target of futureDates) {
      const days = diffDateOnlyDays(dateStr, target);
      if (!Number.isFinite(days) || days <= 0) continue;
      const rem = t.end - days * US_PER_DAY;
      if (rem <= 0) break;
      const b = spillCtx.spillByDate.get(target) || spillCtx.spillByDate.set(target, { byTech: new Map(), unassigned: [] }).get(target);
      const item = { ...t, start: 0, end: Math.min(rem, US_PER_DAY), spillover: true, collisionDate: target };
      if (techKey == null) b.unassigned.push(item); else pushMap(b.byTech, techKey, item);
    }
  }
}
function blockedHoursForTech(idx, preps, unassignedHours, techScoped, spill) {
  const blocked = new Set(unassignedHours);
  if (spill?.unassigned.length) unassignedBlockedHours(spill.unassigned).forEach((h) => blocked.add(h));
  const spillPeers = !spill ? [] : (techScoped ? (spill.byTech.get(preps[idx].techKey) || []) : [...spill.byTech.values()].flat());
  if (spillPeers.length) unassignedBlockedHours(spillPeers).forEach((h) => blocked.add(h));
  if (!techScoped) preps.forEach((p, k) => { if (k !== idx) unassignedBlockedHours(p.prep.timed).forEach((h) => blocked.add(h)); });
  return blocked;
}
function collectCrossTechOverlaps(preps, out) { for (let i = 0; i < preps.length; i += 1) for (let j = i + 1; j < preps.length; j += 1) collectCrossOverlaps(preps[i].prep.timed, preps[j].prep.timed, out); }
function collectSpilloverOverlaps(preps, unPrep, spill, techScoped, out) {
  if (!spill) return;
  const allTechSpill = [...spill.byTech.values()].flat();
  if (unPrep?.timed.length) {
    if (spill.unassigned.length) collectCrossOverlaps(unPrep.timed, spill.unassigned, out);
    if (allTechSpill.length) collectCrossOverlaps(unPrep.timed, allTechSpill, out);
  }
  for (const { techKey, prep } of preps) {
    if (!prep.timed.length) continue;
    if (spill.unassigned.length) collectCrossOverlaps(prep.timed, spill.unassigned, out);
    const peerSpill = techScoped ? (spill.byTech.get(techKey) || []) : allTechSpill;
    if (peerSpill.length) collectCrossOverlaps(prep.timed, peerSpill, out);
  }
}
function collectDateOverlaps(dateStr, { byTech, unassigned }, out, opts, spillCtx) {
  const techScoped = techScopedConfirmActive();
  const unPrep = unassigned.length ? prepareDayStops(unassigned) : null;
  const preps = [...byTech.entries()].map(([techKey, dayStops]) => ({ techKey, prep: prepareDayStops(dayStops) }));
  if (unPrep?.timed.length) addSpilloverItems(spillCtx, dateStr, null, unPrep.timed);
  preps.forEach(({ techKey, prep }) => addSpilloverItems(spillCtx, dateStr, techKey, prep.timed));
  if (opts.minDate && dateStr < opts.minDate) return;
  const [unassignedHours, spill] = [unPrep ? unassignedBlockedHours(unPrep.timed) : new Set(), spillCtx.spillByDate.get(dateStr) || null];
  if (unPrep && unPrep.timed.length >= 2) collectPairOverlaps(unPrep.timed, out, new Set());
  preps.forEach(({ techKey, prep }, idx) => {
    if (prep.timed.length >= 2) {
      const blockedHours = blockedHoursForTech(idx, preps, unassignedHours, techScoped, spill);
      collectPairOverlaps(prep.timed, out, resolveDayApprovedHours(prep.ordered, prep.physicalStops, prep.occupancyStops, { dayMeta: opts.dayMetaByKey?.get(`${dateStr}|${techKey}`) || null, deferRouteCheck: opts.deferRouteCheck === true, blockedHours }));
    }
    if (unPrep?.timed.length && prep.timed.length) collectCrossOverlaps(prep.timed, unPrep.timed, out);
  });
  if (!techScoped) collectCrossTechOverlaps(preps, out);
  collectSpilloverOverlaps(preps, unPrep, spill, techScoped, out);
}
function findScheduledOverlaps(stops = [], opts = {}) {
  const [byDate, spillByDate, out] = [groupStopsByDate(stops), new Map(), []];
  const sortedDates = [...byDate.keys()].sort();
  const lastValid = [...sortedDates].reverse().find((d) => validDateOnly(d)) || null;
  const maxDate = opts.maxDate && lastValid ? (opts.maxDate < lastValid ? opts.maxDate : lastValid) : (opts.maxDate || lastValid);
  for (const dateStr of sortedDates) collectDateOverlaps(dateStr, byDate.get(dateStr), out, opts, { sortedDates, spillByDate, maxDate });
  return out.sort((x, y) => fmtDate(x.scheduled_date).localeCompare(fmtDate(y.scheduled_date)) || String(x.start_a || '').localeCompare(String(y.start_a || '')) || String(x.start_b || '').localeCompare(String(y.start_b || '')) || String(x.id_a || '').localeCompare(String(y.id_a || '')) || String(x.id_b || '').localeCompare(String(y.id_b || '')));
}
// One hour of a technician's day against every rule of this check but the distance cap (properties told apart by id).
async function hourKeepsAllButDistance(conn, { dateStr, techId, hour }) {
  const day = await sharedWindows.loadTechDayForSharedCheck(conn, { dateStr, techId });
  return verifyCorrectedDaySharedHours(currentOrder(day.stops), day, new Set([hour]), null).has(hour);
}
const isSameHourPair = (r) => r.tech_id_a != null && String(r.tech_id_a) === String(r.tech_id_b)
  && r.start_a != null && parseTimeUs(r.start_a) === parseTimeUs(r.start_b);
// Another overlap of either visit (an unassigned visit, a long job running into the hour, another technician's).
const hasOtherOverlap = (row, rows) => rows.some((o) => !isSameHourPair(o) && fmtDate(o.scheduled_date) === fmtDate(row.scheduled_date)
  && [row.id_a, row.id_b].some((id) => id === o.id_a || id === o.id_b));
// A pair the office put in one hour is no fault while the day fits, even over the distance cap (owner 2026-12-24).
async function clearFittingOfficePairs(conn, rows) {
  const out = [];
  for (const r of rows) {
    const fits = r.physical_hour_ok === false && isSameHourPair(r) && !hasOtherOverlap(r, rows)
      && (await farPairVerdict(conn, toSharedOverlapStop(r, 'a'), fmtDate(r.scheduled_date)).catch(() => null))?.fits;
    out.push(fits ? { ...r, physical_hour_ok: true } : r);
  }
  return out;
}
async function verifyDbSharedOverlapCandidates(conn, overlapRows) {
  if (!sharedArrivalWindowsLive()) return overlapRows;
  return clearFittingOfficePairs(conn, await verifyNearSharedCandidates(conn, overlapRows));
}
async function verifyNearSharedCandidates(conn, overlapRows) {
  const [dayKeys, verifiedByDay] = [new Map(), new Map()];
  for (const r of overlapRows) {
    const [dateStr, startUs] = [r.physical_hour_ok === true ? fmtDate(r.scheduled_date) : '?', parseTimeUs(r.start_a)];
    if (dateStr === '?' || r.technician_id == null || startUs == null || startUs % US_PER_HOUR !== 0) continue;
    const key = `${dateStr}|${r.technician_id}`;
    (dayKeys.get(key) || dayKeys.set(key, { dateStr, techId: r.technician_id, hours: new Set() }).get(key)).hours.add(Math.floor(startUs / US_PER_HOUR));
  }
  if (!dayKeys.size) return overlapRows;
  await Promise.all([...dayKeys.entries()].map(async ([key, { dateStr, techId, hours }]) => {
    const day = await sharedWindows.loadTechDayForSharedCheck(conn, { dateStr, techId }).catch(() => null);
    verifiedByDay.set(key, day?.stops?.length ? verifyCorrectedDaySharedHours(currentOrder(day.stops), day, hours) : null);
  }));
  return overlapRows.map((r) => {
    if (r.physical_hour_ok !== true) return r;
    const startUs = parseTimeUs(r.start_a);
    return startUs != null && startUs % US_PER_HOUR === 0 && verifiedByDay.get(`${fmtDate(r.scheduled_date)}|${r.technician_id}`)?.has(Math.floor(startUs / US_PER_HOUR)) === true ? r : { ...r, physical_hour_ok: false };
  });
}
function exceedsSharedDuration(row) {
  const [maxSharedUs, rowA, rowB] = [(SHARED_WINDOW_MAX_WIDTH_MIN || 60) * US_PER_MIN, { window_start: row.start_a, window_end: row.end_a, estimated_duration_minutes: row.dur_a }, { window_start: row.start_b, window_end: row.end_b, estimated_duration_minutes: row.dur_b }];
  return !hasAlignedSharedBounds(rowA) || !hasAlignedSharedBounds(rowB) || rawRowDurationUs(rowA) > maxSharedUs || rawRowDurationUs(rowB) > maxSharedUs;
}
function toSharedOverlapStop(row, s) { const out = { scheduled_date: row[`date_${s}`] ?? row.scheduled_date, technician_id: row[`tech_id_${s}`] !== undefined ? row[`tech_id_${s}`] : row.technician_id }; for (const [k, col] of SIDE_FIELDS) out[col] = row[`${k}_${s}`]; return out; }
function overlapStopPremise(r, s) {
  const [stop, startUs] = [toSharedOverlapStop(r, s), parseTimeUs(r[`start_${s}`])];
  return { ...stop, alloc_key: r[`alloc_${s}`] || allocationKey(stop), unassigned: r[`tech_id_${s}`] === null, stop_key: r[`stop_key_${s}`] || null, cust_name: String(r[`cust_${s}`] || '').trim().toLowerCase(), start: startUs != null ? String(startUs) : String(r[`start_${s}`] || '').trim() };
}
const sameOverlapCustomer = (s1, s2) => (s1.customer_id != null && s2.customer_id != null ? String(s1.customer_id) === String(s2.customer_id) : Boolean(s1.cust_name && s1.cust_name === s2.cust_name));
const sameLegacyExplicitGroup = (s1, s2) => ((s1.visit_id != null && s2.visit_id != null && String(s1.visit_id) === String(s2.visit_id)) || (s1.alloc_key != null && s2.alloc_key != null && s1.alloc_key === s2.alloc_key));
function sameOverlapStop(s1, s2) {
  if (String(s1.technician_id ?? '') !== String(s2.technician_id ?? '') || !sameOverlapCustomer(s1, s2) || hasConflictingProperty(s1, s2)) return false;
  if (s1.stop_key != null && s2.stop_key != null) return s1.stop_key === s2.stop_key;
  if (sameLegacyExplicitGroup(s1, s2)) return true;
  if (s1.start !== s2.start) return false;
  return (s1.id != null && s2.id != null && String(s1.id) === String(s2.id)) || (!(s1.ambiguous || s2.ambiguous) && samePlace(s1, s2));
}
function overlapBucketKey(r, pA, pB) { const [kA, kB] = [pA, pB].map((p) => p.cust_name || (p.customer_id != null ? `id:${p.customer_id}` : '')); return `${fmtDate(r.scheduled_date)}|${r.technician_id ?? ''}|${kA <= kB ? `${kA}|${kB}` : `${kB}|${kA}`}`; }
const sameOverlapPremisePair = (a1, a2, b1, b2) => (sameOverlapStop(a1, b1) && sameOverlapStop(a2, b2)) || (sameOverlapStop(a1, b2) && sameOverlapStop(a2, b1));
const legacyStopKey = (s) => (s.id != null ? `id:${s.id}|${s.technician_id ?? ''}|${s.start}` : null);
function markAmbiguousBucketStops(items) {
  const [legacyStops, unique, ambigKeys] = [items.flatMap((it) => [it.pA, it.pB]).filter((s) => s.stop_key == null), new Map(), new Set()];
  for (const s of legacyStops) { const k = legacyStopKey(s) || Symbol('u'); if (!unique.has(k)) unique.set(k, s); }
  const uniqList = [...unique.values()];
  for (const [k, s] of unique.entries()) {
    const peers = uniqList.filter((o) => o !== s && String(s.technician_id ?? '') === String(o.technician_id ?? '') && s.start === o.start && sameOverlapCustomer(s, o));
    if (isAmbiguousByPred(s, peers, samePlace)) ambigKeys.add(k);
  }
  if (ambigKeys.size) for (const s of legacyStops) if (ambigKeys.has(legacyStopKey(s))) s.ambiguous = true;
}
const pickPreferredOverlapRow = (prev, next) => ((prev.locked_a === true && prev.locked_b === true) && !(next.locked_a === true && next.locked_b === true) ? { ...next } : prev);
function dedupeBucket(items) {
  if (items.length === 1) return [items[0]];
  if (items.every((it) => it.pA.stop_key != null && it.pB.stop_key != null)) {
    const byKey = new Map();
    for (const it of items) {
      const k = it.pA.stop_key <= it.pB.stop_key ? `${it.pA.stop_key}|${it.pB.stop_key}` : `${it.pB.stop_key}|${it.pA.stop_key}`;
      const hit = byKey.get(k);
      if (!hit) byKey.set(k, { row: { ...it.row }, idx: it.idx }); else hit.row = pickPreferredOverlapRow(hit.row, it.row);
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
  const [buckets, kept] = [new Map(), []];
  rows.forEach((row, idx) => { const [pA, pB] = [overlapStopPremise(row, 'a'), overlapStopPremise(row, 'b')]; pushMap(buckets, overlapBucketKey(row, pA, pB), { row, pA, pB, idx }); });
  for (const items of buckets.values()) kept.push(...dedupeBucket(items));
  const out = kept.sort((a, b) => a.idx - b.idx).map((g) => ({ ...g.row }));
  out[DEDUPED_OVERLAPS] = true;
  return out;
}
module.exports = { hourKeepsAllButDistance, findScheduledOverlaps, verifyDbSharedOverlapCandidates, exceedsSharedDuration, toSharedOverlapStop, dedupeOverlaps };
