'use strict';
// Community entry/exit gate guidance (owner ruling 2026-12-19). Only status='verified'
// non-resident-only gates route traffic; keypad codes stay in neighborhood_access.
const { addDateOnlyDays, dateOnlyWeekday, validDateOnly } = require('../utils/date-only');
const { etDateString } = require('../utils/datetime-et');
const { addressKey } = require('./customer-property-address-keys');
const linkage = require('./estimate-property-linkage');
const { inheritReferenceUnit, premiseStampConflicts, stampedLine2Sql } = require('./stamped-address');
const { resolveVisitPropertyScope, sameResolvedProperty } = require('./service-report/visit-property-scope');
const { isTechnicianRequest, technicianMayReadVisitAccessCodes, visitHasDirectPremiseStamp, recheckTechFeedAccessRows } = require('./technician-visit-scope');
const { excludeHeld } = require('./visit-hold');

const GATE_STATUSES = ['observed', 'verified', 'disputed', 'temp_closed', 'restricted'];
const ACCESS_KINDS = ['guardhouse', 'keypad', 'qr_pass', 'open_exit', 'resident_only', 'vendor', 'unknown'];
const REPORT_OUTCOMES = ['resident_only', 'closed', 'guard_denied', 'wrong_turn', 'verified_here', 'other'];
const REPORT_DIRECTIONS = ['entry', 'exit', 'report'];
const DISPUTING_OUTCOMES = new Set(['resident_only', 'closed', 'guard_denied']);
const BLOCKED_STATUSES = new Set(['restricted', 'temp_closed', 'disputed']);
const ACTIVE_COVERAGE_STATUSES = ['pending', 'confirmed', 'en_route', 'on_site'];
const CONFIRMED_NB_SQL = "CASE WHEN neighborhood_source = 'caller' THEN NULL ELSE neighborhood_id END AS neighborhood_id";
const WEEKDAY_INDEX = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const ET_CLOCK_FMT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

const isScalarCoord = (v) => (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && v.trim() !== '');
function validCoordPair(lat, lng) {
  if (!isScalarCoord(lat) || !isScalarCoord(lng)) return null;
  const la = Number(lat); const ln = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(ln) || Math.abs(la) > 90 || Math.abs(ln) > 180) return null;
  const rLat = Math.round(la * 1e6) / 1e6; const rLng = Math.round(ln * 1e6) / 1e6;
  return rLat === 0 && rLng === 0 ? null : { lat: rLat, lng: rLng };
}
function haversineMeters(lat1, lng1, lat2, lng2) {
  const dLat = ((lat2 - lat1) * Math.PI) / 180; const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
function parseStrictInt(v) {
  if (typeof v === 'number') return Number.isSafeInteger(v) ? v : null;
  if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) return Number.isSafeInteger(Number(v.trim())) ? Number(v.trim()) : null;
  return null;
}
function parseDays(raw) {
  if (!Array.isArray(raw) || !raw.length) return null;
  const parsed = raw.map(parseStrictInt);
  return parsed.some((d) => d === null || d < 0 || d > 6) ? null : [...new Set(parsed)].sort((a, b) => a - b);
}
function validateHoursRule(rule) {
  if (rule === null || rule === undefined) return { value: null };
  if (typeof rule !== 'object' || Array.isArray(rule)) return { error: 'hoursRule must be an object or null' };
  const days = parseDays(rule.days);
  if (!days) return { error: 'hoursRule.days must be integers 0 to 6' };
  const openMin = parseStrictInt(rule.openMin); const closeMin = parseStrictInt(rule.closeMin);
  if (openMin === null || openMin < 0 || openMin > 1439 || closeMin === null || closeMin < 1 || closeMin > 1440 || closeMin <= openMin) {
    return { error: 'hoursRule requires valid openMin < closeMin within 0..1440' };
  }
  return { value: { days, openMin, closeMin } };
}
function etClockFromDate(date) {
  const parts = Object.fromEntries(ET_CLOCK_FMT.formatToParts(date).map((p) => [p.type, p.value]));
  return { weekday: WEEKDAY_INDEX[parts.weekday], mins: (Number(parts.hour) % 24) * 60 + Number(parts.minute) };
}
function parseWindowMinutes(raw) {
  const m = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(String(raw || '').trim());
  if (!m) return null;
  const h = Number(m[1]); const min = Number(m[2]);
  return h >= 0 && h <= 23 && min >= 0 && min <= 59 ? h * 60 + min : null;
}
function etClockFromVisit(visit) {
  const weekday = dateOnlyWeekday(visit?.scheduled_date);
  return weekday === null ? null : { weekday, mins: parseWindowMinutes(visit?.window_start) };
}

function isGateOpenAt(hoursRule, nowOrClock = new Date()) {
  if (hoursRule === null || hoursRule === undefined) return true;
  const checked = validateHoursRule(hoursRule);
  if (checked.error || !checked.value) return false;
  const clock = nowOrClock instanceof Date ? etClockFromDate(nowOrClock) : nowOrClock;
  if (!clock || clock.weekday == null || clock.mins == null) return false;
  return checked.value.days.includes(clock.weekday) && clock.mins >= checked.value.openMin && clock.mins < checked.value.closeMin;
}
function simplifyTrack(points, maxPoints = 40) {
  if (!Array.isArray(points)) return [];
  const clean = [];
  for (const pt of points) {
    const pair = validCoordPair(Array.isArray(pt) ? pt[0] : pt?.lat, Array.isArray(pt) ? pt[1] : pt?.lng);
    const prev = clean[clean.length - 1];
    if (pair && (!prev || prev[0] !== pair.lat || prev[1] !== pair.lng)) clean.push([pair.lat, pair.lng]);
  }
  if (clean.length <= maxPoints) return clean;
  const out = [clean[0]]; const step = (clean.length - 1) / (maxPoints - 1);
  for (let i = 1; i < maxPoints - 1; i += 1) out.push(clean[Math.round(i * step)]);
  out.push(clean[clean.length - 1]);
  return out;
}
function serializeGate(row) {
  return {
    id: row.id, neighborhoodId: row.neighborhood_id, label: row.label, entryOk: row.entry_ok === true, exitOk: row.exit_ok === true,
    status: row.status, accessKind: row.access_kind, lat: Number(row.lat), lng: Number(row.lng),
    approachBearing: row.approach_bearing != null ? Number(row.approach_bearing) : null,
    laneNote: row.lane_note || null, hoursRule: row.hours_rule === undefined ? null : row.hours_rule,
    source: row.source, observedDays: Number(row.observed_days || 0),
    medianDwellSec: row.median_dwell_sec != null ? Number(row.median_dwell_sec) : null,
    lastObservedAt: row.last_observed_at ? new Date(row.last_observed_at).toISOString() : null,
    verifiedAt: row.verified_at ? new Date(row.verified_at).toISOString() : null,
  };
}
function gateRank(gate, preferredId) {
  return [preferredId && gate.id === preferredId ? 0 : 1, gate.accessKind === 'vendor' && gate.hoursRule ? 0 : 1, -(gate.observedDays || 0), gate.verifiedAt ? -Date.parse(gate.verifiedAt) : 0, gate.id];
}
function pickBestGate(candidates, preferredId) {
  if (!candidates.length) return null;
  return [...candidates].sort((a, b) => {
    const ra = gateRank(a, preferredId); const rb = gateRank(b, preferredId);
    const diff = ra.findIndex((v, i) => v !== rb[i]);
    return diff === -1 ? 0 : (ra[diff] < rb[diff] ? -1 : 1);
  })[0];
}
function resolveInsideTrack(track, entryGate, homeAddressKey) {
  if (!entryGate || !track || !track.entry_gate_id || track.entry_gate_id !== entryGate.id) return [];
  if (!track.address_key || !homeAddressKey || track.address_key !== homeAddressKey) return [];
  const pts = simplifyTrack(track.inside_track);
  return pts.length >= 2 ? pts : [];
}
function hasSplitOrRestrictedExit(entryGate, exitGate, restrictedGates) {
  if (restrictedGates.length > 0 || exitGate?.laneNote) return true;
  return Boolean(entryGate && exitGate && haversineMeters(entryGate.lat, entryGate.lng, exitGate.lat, exitGate.lng) > 100);
}
function isIneligibleEntry(g, evalTime) {
  if (BLOCKED_STATUSES.has(g.status) || g.accessKind === 'resident_only') return true;
  return g.status === 'verified' && (!g.entryOk || !isGateOpenAt(g.hoursRule, evalTime));
}
function activeGatesOf(all, evalTime) {
  const usable = all.filter((g) => g.status === 'verified' && g.accessKind !== 'resident_only');
  const blockedGates = all.filter((g) => isIneligibleEntry(g, evalTime)).map(({ id, label, lat, lng, status }) => ({ id, label, lat, lng, status }));
  return {
    openEntry: usable.filter((g) => g.entryOk && isGateOpenAt(g.hoursRule, evalTime)),
    openExit: usable.filter((g) => g.exitOk && isGateOpenAt(g.hoursRule, evalTime)),
    restrictedGates: blockedGates.filter((g) => g.status === 'restricted'), blockedGates,
    unverifiedCount: all.filter((g) => g.status === 'observed' || g.status === 'disputed').length,
  };
}
function preferredTrackGates(track, homeAddressKey) {
  if (!track || !track.address_key || !homeAddressKey || track.address_key !== homeAddressKey) return { entryId: null, exitId: null };
  return { entryId: track.entry_gate_id || null, exitId: track.exit_gate_id || null };
}
function selectVisitGateGuidance(opts = {}) {
  const all = (opts.gates || []).map((g) => (g.neighborhoodId ? g : serializeGate(g)));
  const { openEntry, openExit, restrictedGates, blockedGates, unverifiedCount } = activeGatesOf(all, opts.now || new Date());
  const pref = preferredTrackGates(opts.track, opts.homeAddressKey);
  const entryGate = pickBestGate(openEntry, pref.entryId); const exitGate = pickBestGate(openExit, pref.exitId);
  const nb = opts.neighborhood || null;
  if (!nb && !entryGate && !exitGate && !blockedGates.length && !unverifiedCount) return null;
  return {
    neighborhoodId: nb ? nb.id : null, neighborhoodName: nb ? nb.name : null, entryGate, exitGate,
    hasRestrictedExit: hasSplitOrRestrictedExit(entryGate, exitGate, restrictedGates),
    restrictedGates, blockedGates, insideTrack: resolveInsideTrack(opts.track, entryGate, opts.homeAddressKey),
    unverifiedCount, verified: Boolean(entryGate || exitGate),
  };
}
function propScopeKey(prop) {
  if (!prop) return null;
  const key = linkage.normalizedStampedStreet(prop.address_line1, prop.address_line2, prop.city, prop.zip);
  return key && !linkage.scopeKeyLacksLocality(key) ? key : null;
}
function stampMatchesProp(stamp, prop) {
  const ref = { service_address_line1: prop.address_line1, service_address_line2: prop.address_line2, service_address_city: prop.city, service_address_zip: prop.zip };
  const norm = inheritReferenceUnit(stamp, ref);
  if (premiseStampConflicts(norm, ref)) return false;
  const k = linkage.normalizedStampedStreet(norm.service_address_line1, norm.service_address_line2, norm.service_address_city, norm.service_address_zip);
  const pKey = propScopeKey(prop);
  return Boolean(k && pKey && !linkage.scopeKeyLacksLocality(k) && sameResolvedProperty(k, pKey));
}
function propMatchesVisitScope(v, scopeKey, prop) {
  if (!prop) return false;
  if (v.service_address_line1) return stampMatchesProp(v, prop);
  return Boolean(propScopeKey(prop) && sameResolvedProperty(scopeKey, propScopeKey(prop)));
}
function matchPropertyByScope(v, scopeKey, directProp, custProps) {
  if (directProp && (!v.customer_id || directProp.customer_id === v.customer_id) && propMatchesVisitScope(v, scopeKey, directProp)) return directProp;
  const matches = (custProps || []).filter((p) => propMatchesVisitScope(v, scopeKey, p));
  return matches.length === 1 ? matches[0] : null;
}

async function preloadScopeCaches(conn, visits) {
  const propIds = [...new Set(visits.map((v) => v.property_id).filter(Boolean))];
  const estIds = [...new Set(visits.map((v) => v.source_estimate_id).filter(Boolean))];
  const custIds = [...new Set(visits.map((v) => v.customer_id).filter(Boolean))];
  const propCols = ['id', 'customer_id', 'address_line1', 'address_line2', 'city', 'zip', 'address_key', conn.raw(CONFIRMED_NB_SQL)];
  const directRows = propIds.length ? await conn('customer_properties').whereIn('id', propIds).select(propCols) : [];
  const custRows = custIds.length ? await conn('customer_properties').whereIn('customer_id', custIds).where({ active: true }).select(propCols) : [];
  const estRows = estIds.length ? await conn('estimates').whereIn('id', estIds).select('id', 'address') : [];
  const propertyById = new Map(propIds.map((id) => [id, null]));
  for (const r of directRows) propertyById.set(r.id, r);
  const estimateById = new Map(estIds.map((id) => [id, null]));
  for (const r of estRows) estimateById.set(r.id, r);
  const activeByCust = new Map();
  for (const r of custRows) activeByCust.set(r.customer_id, [...(activeByCust.get(r.customer_id) || []), r]);
  return { propertyById, estimateById, activeByCust };
}

function matchesEffectiveDest(v, prop) {
  if (!Object.prototype.hasOwnProperty.call(v, 'address_line1')) return true;
  return stampMatchesProp({ service_address_line1: v.address_line1, service_address_line2: v.address_line2, service_address_city: v.city, service_address_zip: v.zip }, prop);
}
const toHomeEntry = (p) => ({ propertyId: p.id, addressKey: p.address_key || addressKey(p) || null, neighborhoodId: p.neighborhood_id || null });
function pickVisitProp(v, scope, propertyById, custProps) {
  let prop = null;
  if (scope.hasEvidence) {
    if (scope.key) prop = matchPropertyByScope(v, scope.key, propertyById.get(v.property_id), custProps);
  } else if (custProps.length === 1) {
    prop = custProps[0];
  }
  return prop && matchesEffectiveDest(v, prop) ? prop : null;
}

async function resolveVisitHomesWithStatus(conn, visits) {
  const homes = new Map(); const rejectedIds = new Set(); const retargetedIds = new Set();
  if (!visits?.length) return { homes, rejectedIds, retargetedIds };
  const { propertyById, estimateById, activeByCust } = await preloadScopeCaches(conn, visits);
  for (const v of visits) {
    const scope = await resolveVisitPropertyScope(v, conn, { propertyById, estimateById });
    const prop = pickVisitProp(v, scope, propertyById, activeByCust.get(v.customer_id) || []);
    if (prop) {
      homes.set(v.id, toHomeEntry(prop));
      if (v.property_id && prop.id !== v.property_id) retargetedIds.add(v.id);
    } else if (scope.hasEvidence || Object.prototype.hasOwnProperty.call(v, 'address_line1')) {
      rejectedIds.add(v.id);
    }
  }
  return { homes, rejectedIds, retargetedIds };
}

const resolveVisitHomes = async (conn, visits) => (await resolveVisitHomesWithStatus(conn, visits)).homes;

async function loadCanonicalFamilies(conn, nbIds) {
  if (!nbIds.length) return { rootByNb: new Map(), hoodByRoot: new Map(), memberIds: [], rootByMember: new Map() };
  const up = await conn.raw(`
    WITH RECURSIVE anc AS (
      SELECT id AS start_id, id, merged_into_id, active, name, 0 AS depth FROM neighborhoods WHERE id = ANY(?::uuid[])
      UNION ALL
      SELECT anc.start_id, n.id, n.merged_into_id, n.active, n.name, anc.depth + 1
      FROM anc JOIN neighborhoods n ON n.id = anc.merged_into_id WHERE anc.depth < 10
    ) SELECT start_id, id AS root_id, name, active FROM anc WHERE merged_into_id IS NULL`, [nbIds]);
  const rootByNb = new Map(); const hoodByRoot = new Map();
  for (const r of up.rows) {
    if (!r.active) continue;
    rootByNb.set(r.start_id, r.root_id);
    hoodByRoot.set(r.root_id, { id: r.root_id, name: r.name });
  }
  const roots = [...hoodByRoot.keys()];
  if (!roots.length) return { rootByNb, hoodByRoot, memberIds: [], rootByMember: new Map() };
  const down = await conn.raw(`
    WITH RECURSIVE fam AS (
      SELECT id, id AS root_id, 0 AS depth FROM neighborhoods WHERE id = ANY(?::uuid[])
      UNION ALL
      SELECT n.id, fam.root_id, fam.depth + 1 FROM neighborhoods n JOIN fam ON n.merged_into_id = fam.id WHERE fam.depth < 10
    ) SELECT DISTINCT id, root_id FROM fam`, [roots]);
  const rootByMember = new Map(down.rows.map((r) => [r.id, r.root_id]));
  return { rootByNb, hoodByRoot, memberIds: [...rootByMember.keys()], rootByMember };
}

function groupGatesByRoot(gateRows, rootByMember) {
  const map = new Map();
  for (const row of gateRows) {
    const root = rootByMember.get(row.neighborhood_id);
    if (root) map.set(root, [...(map.get(root) || []), row]);
  }
  return map;
}

async function gateGuidanceBatch(conn, visits, { now = new Date() } = {}) {
  const guidanceByVisit = new Map();
  const { homes, rejectedIds, retargetedIds } = await resolveVisitHomesWithStatus(conn, visits);
  const nbIds = [...new Set([...homes.values()].map((h) => h.neighborhoodId).filter(Boolean))];
  const { rootByNb, hoodByRoot, memberIds, rootByMember } = await loadCanonicalFamilies(conn, nbIds);
  if (!hoodByRoot.size) return { guidanceByVisit, homes, rejectedIds, retargetedIds };
  const propIds = [...new Set([...homes.values()].map((h) => h.propertyId).filter(Boolean))];
  const gateRows = await conn('community_gates').whereIn('neighborhood_id', memberIds).select('*');
  const trackRows = propIds.length ? await conn('property_gate_tracks').whereIn('property_id', propIds).select('*') : [];
  const gatesByRoot = groupGatesByRoot(gateRows, rootByMember);
  const trackByProp = new Map(trackRows.map((t) => [t.property_id, t]));
  const visitById = new Map((visits || []).map((v) => [v.id, v]));
  for (const [visitId, home] of homes) {
    const rootId = rootByNb.get(home.neighborhoodId);
    const neighborhood = rootId ? hoodByRoot.get(rootId) : null;
    if (!neighborhood) continue;
    const g = selectVisitGateGuidance({
      gates: gatesByRoot.get(rootId) || [], track: trackByProp.get(home.propertyId) || null,
      homeAddressKey: home.addressKey, neighborhood, now: etClockFromVisit(visitById.get(visitId)) || now,
    });
    if (g) guidanceByVisit.set(visitId, g);
  }
  return { guidanceByVisit, homes, rejectedIds, retargetedIds };
}

const gateGuidanceForVisits = async (conn, visits, opts) => (await gateGuidanceBatch(conn, visits, opts)).guidanceByVisit;

function sanitizeGateGuidanceForTech(guidance, req, visit) {
  if (!guidance || !req || !isTechnicianRequest(req)) return guidance;
  // Omit free-text gate guidance outside the active visit access window so stored codes never leak.
  return technicianMayReadVisitAccessCodes(req, visit) ? guidance : null;
}

function reconcileWaypoint(legacyPin, guidance) {
  if (!guidance) return legacyPin || null;
  if (guidance.entryGate) return { lat: guidance.entryGate.lat, lng: guidance.entryGate.lng };
  if (!legacyPin) return null;
  return (guidance.blockedGates || []).some((b) => haversineMeters(legacyPin.lat, legacyPin.lng, b.lat, b.lng) <= 75) ? null : legacyPin;
}

async function applyRetargetedLegacyPins(conn, pins, homes, retargetedIds, logger) {
  if (!retargetedIds.size) return;
  const nbIds = [];
  for (const id of retargetedIds) {
    pins.delete(id);
    const nb = homes.get(id)?.neighborhoodId;
    if (nb) nbIds.push(nb);
  }
  if (!nbIds.length) return;
  try {
    const rows = await conn('neighborhood_access')
      .whereIn('neighborhood_id', [...new Set(nbIds)])
      .whereIn('neighborhood_id', conn('neighborhoods').where({ active: true }).select('id'))
      .whereNot('status', 'retired').whereNotNull('gate_lat').whereNotNull('gate_lng')
      .select('neighborhood_id', 'gate_lat', 'gate_lng');
    const byNb = new Map(rows.map((r) => [r.neighborhood_id, { lat: Number(r.gate_lat), lng: Number(r.gate_lng) }]));
    for (const id of retargetedIds) {
      const pin = byNb.get(homes.get(id)?.neighborhoodId);
      if (pin) pins.set(id, pin);
    }
  } catch (err) { logger?.warn?.(`[admin-schedule] retargeted gate pin lookup failed (${err.code || err.name || 'error'})`); }
}

async function safeGuidanceBatch(conn, visits, logger) {
  try { return await gateGuidanceBatch(conn, visits); } catch (err) {
    logger?.warn?.(`[admin-schedule] community gate guidance lookup failed (${err.code || err.name || 'error'})`);
    return { guidanceByVisit: new Map(), homes: new Map(), rejectedIds: new Set(), retargetedIds: new Set() };
  }
}

async function loadDayGateContext(conn, visits, logger) {
  const neighborhoodAccess = require('./neighborhood-access');
  const orNone = (read, none) => read.catch((err) => {
    logger?.warn?.(`[admin-schedule] neighborhood gate lookup failed (${err.code || err.name || 'error'})`);
    return none;
  });
  const [neighborhoodGateByVisit, gateWaypointByVisit, gateActionVisits, guidance] = await Promise.all([
    orNone(neighborhoodAccess.neighborhoodGateEntriesForVisits(conn, visits), new Map()),
    orNone(neighborhoodAccess.neighborhoodGateWaypointsForVisits(conn, visits), new Map()),
    orNone(neighborhoodAccess.gateActionVisitIds(conn, visits), new Set()),
    safeGuidanceBatch(conn, visits, logger),
  ]);
  const { guidanceByVisit: gateGuidanceByVisit, homes, rejectedIds, retargetedIds } = guidance;
  for (const id of [...rejectedIds, ...retargetedIds]) {
    gateWaypointByVisit.delete(id); neighborhoodGateByVisit.delete(id); gateActionVisits.delete(id);
  }
  await applyRetargetedLegacyPins(conn, gateWaypointByVisit, homes, retargetedIds, logger);
  for (const [visitId, g] of gateGuidanceByVisit) {
    const nextPin = reconcileWaypoint(gateWaypointByVisit.get(visitId), g);
    if (nextPin) gateWaypointByVisit.set(visitId, nextPin);
    else gateWaypointByVisit.delete(visitId);
  }
  return { neighborhoodGateByVisit, gateWaypointByVisit, gateGuidanceByVisit, gateActionVisits };
}

async function attachWeekGateContext(conn, weekGateVisits, days, logger, req = null) {
  let pins = new Map();
  try { pins = await require('./neighborhood-access').neighborhoodGateWaypointsForVisits(conn, weekGateVisits); } catch (err) {
    logger?.warn?.(`[admin-schedule] week gate waypoint lookup failed (${err.code || err.name || 'error'})`);
  }
  const { guidanceByVisit: guidance, homes, rejectedIds, retargetedIds } = await safeGuidanceBatch(conn, weekGateVisits, logger);
  for (const id of rejectedIds) pins.delete(id);
  await applyRetargetedLegacyPins(conn, pins, homes, retargetedIds, logger);
  const rawById = new Map((weekGateVisits || []).map((v) => [v.id, v]));
  for (const row of days.flatMap((d) => d.services)) {
    const g = guidance.get(row.id) || null;
    const safeG = sanitizeGateGuidanceForTech(g, req, rawById.get(row.id));
    if (safeG) row.gateGuidance = safeG;
    const pin = reconcileWaypoint(pins.get(row.id), g);
    if (pin) row.gateWaypoint = pin;
  }
}

async function recheckTechWeekGateGuidance(conn, req, weekGateVisits, days) {
  if (!req || !isTechnicianRequest(req)) return;
  const rawById = new Map((weekGateVisits || []).map((v) => [v.id, v]));
  const candidates = [];
  for (const row of days.flatMap((d) => d.services)) {
    if (!row.gateGuidance) continue;
    const visit = rawById.get(row.id);
    if (visit) candidates.push({ visit, row, hadWindow: true, hadPrimary: Boolean(!visitHasDirectPremiseStamp(visit) && visit.source_estimate_id) });
    else delete row.gateGuidance;
  }
  if (!candidates.length) return;
  await recheckTechFeedAccessRows(conn, req, candidates, (c, { lostWindow, lostAssignment, lostPrimary }) => {
    if (lostWindow || lostAssignment || lostPrimary) delete c.row.gateGuidance;
  });
}

function stampGateGuidance(rows, gateGuidanceByVisit, { req = null, rawVisits = [], allowPrimaryIds = null } = {}) {
  const rawById = new Map(rawVisits.map((v) => [v.id, v]));
  for (const row of rows) {
    const visit = rawById.get(row.id);
    if (req && isTechnicianRequest(req) && allowPrimaryIds && visit && !visitHasDirectPremiseStamp(visit) && visit.source_estimate_id && !allowPrimaryIds.has(row.id)) continue;
    const safeG = sanitizeGateGuidanceForTech(gateGuidanceByVisit.get(row.id), req, visit);
    if (safeG) row.gateGuidance = safeG;
  }
}

function hasOpenVerifiedEntry(gates, visit) {
  const clock = etClockFromVisit(visit) || new Date();
  return gates.some((g) => g.status === 'verified' && g.entry_ok && g.access_kind !== 'resident_only' && isGateOpenAt(g.hours_rule, clock));
}

async function dispatchGateCoverage(conn, { fromDate = etDateString(), days = 14 } = {}) {
  const startDate = validDateOnly(fromDate) ? fromDate : etDateString();
  const span = Math.max(1, Math.min(60, Number.isFinite(Number(days)) ? Math.trunc(Number(days)) : 14));
  const toDate = addDateOnlyDays(startDate, span);
  const visitsQ = conn('scheduled_services')
    .leftJoin('customers', 'scheduled_services.customer_id', 'customers.id')
    .where('scheduled_services.scheduled_date', '>=', startDate)
    .where('scheduled_services.scheduled_date', '<', toDate)
    .whereIn('scheduled_services.status', ACTIVE_COVERAGE_STATUSES)
    .select(
      'scheduled_services.id', 'scheduled_services.customer_id', 'scheduled_services.property_id',
      'scheduled_services.source_estimate_id', 'scheduled_services.scheduled_date', 'scheduled_services.window_start',
      'scheduled_services.service_address_line1', 'scheduled_services.service_address_line2',
      'scheduled_services.service_address_city', 'scheduled_services.service_address_zip',
      conn.raw('COALESCE(scheduled_services.service_address_line1, customers.address_line1) as address_line1'),
      conn.raw(`${stampedLine2Sql('scheduled_services', 'customers')} as address_line2`),
      conn.raw('COALESCE(scheduled_services.service_address_city, customers.city) as city'),
      conn.raw('COALESCE(scheduled_services.service_address_zip, customers.zip) as zip'),
    );
  excludeHeld(visitsQ, 'scheduled_services');
  const visits = await visitsQ;
  const homes = await resolveVisitHomes(conn, visits);
  const nbIds = [...new Set([...homes.values()].map((h) => h.neighborhoodId).filter(Boolean))];
  const { rootByNb, hoodByRoot, memberIds, rootByMember } = await loadCanonicalFamilies(conn, nbIds);
  if (!hoodByRoot.size) return { fromDate: startDate, toDate, totalVisits: visits.length, gatedVisits: 0, verifiedVisits: 0, unverifiedCommunities: [] };
  const accessNbs = await conn('neighborhood_access').whereIn('neighborhood_id', memberIds).whereNot('status', 'retired').distinct('neighborhood_id').pluck('neighborhood_id');
  const gateRows = await conn('community_gates').whereIn('neighborhood_id', memberIds).select('neighborhood_id', 'status', 'entry_ok', 'access_kind', 'hours_rule');
  const gatedRoots = new Set([...accessNbs, ...gateRows.map((g) => g.neighborhood_id)].map((id) => rootByMember.get(id)).filter(Boolean));
  const gatesByRoot = groupGatesByRoot(gateRows, rootByMember);
  let gatedVisits = 0; let verifiedVisits = 0;
  const unverifiedCounts = new Map();
  for (const visit of visits) {
    const rootId = homes.get(visit.id) ? rootByNb.get(homes.get(visit.id).neighborhoodId) : null;
    if (!rootId || !gatedRoots.has(rootId)) continue;
    gatedVisits += 1;
    if (hasOpenVerifiedEntry(gatesByRoot.get(rootId) || [], visit)) verifiedVisits += 1;
    else unverifiedCounts.set(rootId, (unverifiedCounts.get(rootId) || 0) + 1);
  }
  const unverifiedCommunities = [...unverifiedCounts.entries()]
    .map(([id, visitCount]) => ({ id, name: hoodByRoot.get(id).name, visitCount }))
    .sort((a, b) => b.visitCount - a.visitCount);
  return { fromDate: startDate, toDate, totalVisits: visits.length, gatedVisits, verifiedVisits, unverifiedCommunities };
}

module.exports = {
  GATE_STATUSES, ACCESS_KINDS, REPORT_OUTCOMES, REPORT_DIRECTIONS, DISPUTING_OUTCOMES,
  parseStrictInt, validCoordPair, haversineMeters, validateHoursRule, etClockFromVisit, isGateOpenAt, simplifyTrack,
  serializeGate, selectVisitGateGuidance, sanitizeGateGuidanceForTech, reconcileWaypoint,
  resolveVisitHomes, loadCanonicalFamilies, groupGatesByRoot, gateGuidanceForVisits, dispatchGateCoverage,
  loadDayGateContext, attachWeekGateContext, recheckTechWeekGateGuidance, stampGateGuidance,
};
