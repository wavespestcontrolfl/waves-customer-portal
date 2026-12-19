'use strict';

/**
 * Community entry/exit gate guidance and coverage (owner ruling 2026-12-19).
 * Only status = 'verified' non-resident-only gates route traffic; keypad codes
 * stay exclusively in neighborhood_access.
 */
const { sameStreetLine, sameHouse } = require('./neighborhood-access');
const { etDateString } = require('../utils/datetime-et');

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

function isMissingCoord(v) {
  return v === null || v === undefined || v === '' || typeof v === 'boolean' || (typeof v === 'string' && !v.trim());
}

function validCoordPair(lat, lng) {
  if (isMissingCoord(lat) || isMissingCoord(lng)) return null;
  const la = Number(lat);
  const ln = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(ln) || Math.abs(la) > 90 || Math.abs(ln) > 180 || (la === 0 && ln === 0)) return null;
  return { lat: Math.round(la * 1e6) / 1e6, lng: Math.round(ln * 1e6) / 1e6 };
}

function haversineMeters(lat1, lng1, lat2, lng2) {
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function parseStrictInt(v) {
  if (isMissingCoord(v)) return null;
  const n = Number(v);
  return Number.isInteger(n) ? n : null;
}

function parseDays(raw) {
  if (!Array.isArray(raw) || !raw.length) return null;
  const parsed = raw.map(parseStrictInt);
  if (parsed.some((d) => d === null || d < 0 || d > 6)) return null;
  return [...new Set(parsed)].sort((a, b) => a - b);
}

function validateHoursRule(rule) {
  if (rule == null) return { value: null };
  if (typeof rule !== 'object' || Array.isArray(rule)) return { error: 'hoursRule must be an object or null' };
  const days = parseDays(rule.days);
  if (!days) return { error: 'hoursRule.days must be integers 0 to 6' };
  const openMin = parseStrictInt(rule.openMin);
  const closeMin = parseStrictInt(rule.closeMin);
  const validOpen = openMin !== null && openMin >= 0 && openMin <= 1439;
  const validClose = closeMin !== null && closeMin >= 1 && closeMin <= 1440 && closeMin > openMin;
  if (!validOpen || !validClose) return { error: 'hoursRule requires valid openMin < closeMin within 0..1440' };
  return { value: { days, openMin, closeMin } };
}

function etClockFromDate(date) {
  const parts = Object.fromEntries(ET_CLOCK_FMT.formatToParts(date).map((p) => [p.type, p.value]));
  return { weekday: WEEKDAY_INDEX[parts.weekday], mins: (Number(parts.hour) % 24) * 60 + Number(parts.minute) };
}

function etClockFromVisit(visit) {
  const rawDate = visit?.scheduled_date instanceof Date ? visit.scheduled_date.toISOString().slice(0, 10) : String(visit?.scheduled_date || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) return null;
  const weekday = new Date(`${rawDate}T12:00:00Z`).getUTCDay();
  const timeMatch = /^(\d{1,2}):(\d{2})/.exec(String(visit?.window_start || '').trim());
  const mins = timeMatch ? Number(timeMatch[1]) * 60 + Number(timeMatch[2]) : 12 * 60;
  return { weekday, mins: Math.max(0, Math.min(1439, mins)) };
}

function isGateOpenAt(hoursRule, nowOrClock = new Date()) {
  if (!hoursRule) return true;
  const checked = validateHoursRule(hoursRule);
  if (checked.error || !checked.value) return false;
  const clock = nowOrClock instanceof Date ? etClockFromDate(nowOrClock) : nowOrClock;
  if (!clock || clock.weekday == null) return false;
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
  const out = [clean[0]];
  const step = (clean.length - 1) / (maxPoints - 1);
  for (let i = 1; i < maxPoints - 1; i += 1) out.push(clean[Math.round(i * step)]);
  out.push(clean[clean.length - 1]);
  return out;
}

function serializeGate(row) {
  return {
    id: row.id, neighborhoodId: row.neighborhood_id, label: row.label,
    entryOk: row.entry_ok === true, exitOk: row.exit_ok === true,
    status: row.status, accessKind: row.access_kind,
    lat: Number(row.lat), lng: Number(row.lng),
    approachBearing: row.approach_bearing != null ? Number(row.approach_bearing) : null,
    laneNote: row.lane_note || null, hoursRule: row.hours_rule || null,
    source: row.source, observedDays: Number(row.observed_days || 0),
    medianDwellSec: row.median_dwell_sec != null ? Number(row.median_dwell_sec) : null,
    lastObservedAt: row.last_observed_at ? new Date(row.last_observed_at).toISOString() : null,
    verifiedAt: row.verified_at ? new Date(row.verified_at).toISOString() : null,
  };
}

function gateRank(gate, preferredId) {
  return [
    preferredId && gate.id === preferredId ? 0 : 1,
    gate.accessKind === 'vendor' && gate.hoursRule ? 0 : 1,
    -(gate.observedDays || 0),
    gate.verifiedAt ? -Date.parse(gate.verifiedAt) : 0,
    gate.id,
  ];
}

function pickBestGate(candidates, preferredId) {
  if (!candidates.length) return null;
  return [...candidates].sort((a, b) => {
    const ra = gateRank(a, preferredId);
    const rb = gateRank(b, preferredId);
    const diff = ra.findIndex((v, i) => v !== rb[i]);
    return diff === -1 ? 0 : (ra[diff] < rb[diff] ? -1 : 1);
  })[0];
}

function resolveInsideTrack(track, entryGate) {
  if (!entryGate || !track || !track.entry_gate_id || track.entry_gate_id !== entryGate.id) return [];
  const pts = simplifyTrack(track.inside_track);
  return pts.length >= 2 ? pts : [];
}

function hasSplitOrRestrictedExit(entryGate, exitGate, restrictedGates) {
  if (restrictedGates.length > 0 || exitGate?.laneNote) return true;
  return Boolean(entryGate && exitGate && haversineMeters(entryGate.lat, entryGate.lng, exitGate.lat, exitGate.lng) > 100);
}

function isIneligibleEntry(g, evalTime) {
  if (BLOCKED_STATUSES.has(g.status) || g.accessKind === 'resident_only') return true;
  if (g.status !== 'verified') return false;
  return !g.entryOk || !isGateOpenAt(g.hoursRule, evalTime);
}

function activeGatesOf(all, evalTime) {
  const usable = all.filter((g) => g.status === 'verified' && g.accessKind !== 'resident_only');
  const blockedGates = all.filter((g) => isIneligibleEntry(g, evalTime))
    .map(({ id, label, lat, lng, status }) => ({ id, label, lat, lng, status }));
  return {
    openEntry: usable.filter((g) => g.entryOk && isGateOpenAt(g.hoursRule, evalTime)),
    openExit: usable.filter((g) => g.exitOk && isGateOpenAt(g.hoursRule, evalTime)),
    restrictedGates: blockedGates.filter((g) => g.status === 'restricted'),
    blockedGates,
    unverifiedCount: all.filter((g) => g.status === 'observed' || g.status === 'disputed').length,
  };
}

function selectVisitGateGuidance({ gates = [], track = null, neighborhood = null, now = new Date() }) {
  const all = gates.map((g) => (g.neighborhoodId ? g : serializeGate(g)));
  const { openEntry, openExit, restrictedGates, blockedGates, unverifiedCount } = activeGatesOf(all, now);
  const entryGate = pickBestGate(openEntry, track ? track.entry_gate_id : null);
  const exitGate = pickBestGate(openExit, track ? track.exit_gate_id : null);
  if (!neighborhood && !entryGate && !exitGate && !blockedGates.length && !unverifiedCount) return null;
  const nb = neighborhood || { id: null, name: null };
  return {
    neighborhoodId: nb.id, neighborhoodName: nb.name, entryGate, exitGate,
    hasRestrictedExit: hasSplitOrRestrictedExit(entryGate, exitGate, restrictedGates),
    restrictedGates, blockedGates, insideTrack: resolveInsideTrack(track, entryGate),
    unverifiedCount, verified: Boolean(entryGate || exitGate),
  };
}

function zip5(value) {
  const m = /^(\d{5})(?:-?\d{4})?$/.exec(String(value || '').trim());
  return m ? m[1] : null;
}

function resolveSoleMatch(visit, prop) {
  if (!prop) return null;
  const stamped = String(visit.service_address_line1 || '').trim();
  if (!stamped) return { propertyId: prop.id, neighborhoodId: prop.neighborhood_id || null };
  const vz = zip5(visit.service_address_zip);
  if (vz === null || vz !== zip5(prop.zip)) return null;
  if (sameHouse(stamped, prop.address_line1)) return { propertyId: prop.id, neighborhoodId: prop.neighborhood_id || null };
  // Same street + ZIP without matching house number still shares neighborhood gates, never the other home's track.
  if (sameStreetLine(stamped, prop.address_line1)) return { propertyId: null, neighborhoodId: prop.neighborhood_id || null };
  return null;
}

async function loadSoleProperties(conn, customerIds) {
  const out = new Map();
  if (!customerIds.length) return out;
  const rows = await conn('customer_properties').whereIn('customer_id', customerIds).where({ active: true })
    .select('id', 'customer_id', conn.raw(CONFIRMED_NB_SQL), 'address_line1', 'zip');
  const grouped = new Map();
  for (const r of rows) grouped.set(r.customer_id, [...(grouped.get(r.customer_id) || []), r]);
  for (const [custId, list] of grouped) if (list.length === 1) out.set(custId, list[0]);
  return out;
}

async function resolveVisitHomes(conn, visits) {
  const out = new Map();
  if (!visits?.length) return out;
  const propIds = [...new Set(visits.map((v) => v.property_id).filter(Boolean))];
  const noPropCustIds = [...new Set(visits.filter((v) => !v.property_id && v.customer_id).map((v) => v.customer_id))];
  const [directRows, soleByCust] = await Promise.all([
    propIds.length ? conn('customer_properties').whereIn('id', propIds).select('id', conn.raw(CONFIRMED_NB_SQL)) : [],
    loadSoleProperties(conn, noPropCustIds),
  ]);
  const byProp = new Map(directRows.map((r) => [r.id, r]));
  for (const v of visits) {
    if (v.property_id) {
      const p = byProp.get(v.property_id);
      if (p) out.set(v.id, { propertyId: p.id, neighborhoodId: p.neighborhood_id || null });
    } else {
      const matched = resolveSoleMatch(v, soleByCust.get(v.customer_id));
      if (matched) out.set(v.id, matched);
    }
  }
  return out;
}

/**
 * Resolves each neighborhood id up through any merged_into_id chain to its active
 * canonical root, and returns every member id merged into those roots so gates
 * on merged sources stay visible (and automatically separate on merge undo).
 */
async function loadCanonicalFamilies(conn, nbIds) {
  if (!nbIds.length) return { rootByNb: new Map(), hoodByRoot: new Map(), memberIds: [], rootByMember: new Map() };
  const up = await conn.raw(`
    WITH RECURSIVE anc AS (
      SELECT id AS start_id, id, merged_into_id, active, name, 0 AS depth FROM neighborhoods WHERE id = ANY(?::uuid[])
      UNION ALL
      SELECT anc.start_id, n.id, n.merged_into_id, n.active, n.name, anc.depth + 1
      FROM anc JOIN neighborhoods n ON n.id = anc.merged_into_id WHERE anc.depth < 10
    )
    SELECT start_id, id AS root_id, name, active FROM anc WHERE merged_into_id IS NULL
  `, [nbIds]);
  const rootByNb = new Map();
  const hoodByRoot = new Map();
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
    )
    SELECT DISTINCT id, root_id FROM fam
  `, [roots]);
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

async function gateGuidanceForVisits(conn, visits, { now = new Date() } = {}) {
  const out = new Map();
  const homes = await resolveVisitHomes(conn, visits);
  const nbIds = [...new Set([...homes.values()].map((h) => h.neighborhoodId).filter(Boolean))];
  const { rootByNb, hoodByRoot, memberIds, rootByMember } = await loadCanonicalFamilies(conn, nbIds);
  if (!hoodByRoot.size) return out;
  const propIds = [...new Set([...homes.values()].map((h) => h.propertyId).filter(Boolean))];
  const [gateRows, trackRows] = await Promise.all([
    conn('community_gates').whereIn('neighborhood_id', memberIds).select('*'),
    propIds.length ? conn('property_gate_tracks').whereIn('property_id', propIds).select('*') : [],
  ]);
  const gatesByRoot = groupGatesByRoot(gateRows, rootByMember);
  const trackByProp = new Map(trackRows.map((t) => [t.property_id, t]));
  const visitById = new Map((visits || []).map((v) => [v.id, v]));
  for (const [visitId, home] of homes) {
    const rootId = rootByNb.get(home.neighborhoodId);
    const neighborhood = rootId ? hoodByRoot.get(rootId) : null;
    if (!neighborhood) continue;
    const evalTime = etClockFromVisit(visitById.get(visitId)) || now;
    const g = selectVisitGateGuidance({ gates: gatesByRoot.get(rootId) || [], track: trackByProp.get(home.propertyId) || null, neighborhood, now: evalTime });
    if (g) out.set(visitId, g);
  }
  return out;
}

function addDays(isoDate, days) {
  const d = new Date(`${isoDate}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function hasOpenVerifiedEntry(gates, visit) {
  const clock = etClockFromVisit(visit) || new Date();
  return gates.some((g) => g.status === 'verified' && g.entry_ok && g.access_kind !== 'resident_only' && isGateOpenAt(g.hours_rule, clock));
}

async function dispatchGateCoverage(conn, { fromDate = etDateString(), days = 14 } = {}) {
  const toDate = addDays(fromDate, Math.max(1, Math.min(60, days)));
  const visits = await conn('scheduled_services')
    .where('scheduled_date', '>=', fromDate).where('scheduled_date', '<', toDate)
    .whereIn('status', ACTIVE_COVERAGE_STATUSES)
    .select('id', 'customer_id', 'property_id', 'scheduled_date', 'window_start', 'service_address_line1', 'service_address_zip');
  const homes = await resolveVisitHomes(conn, visits);
  const nbIds = [...new Set([...homes.values()].map((h) => h.neighborhoodId).filter(Boolean))];
  const { rootByNb, hoodByRoot, memberIds, rootByMember } = await loadCanonicalFamilies(conn, nbIds);
  if (!hoodByRoot.size) return { fromDate, toDate, totalVisits: visits.length, gatedVisits: 0, verifiedVisits: 0, unverifiedCommunities: [] };
  const [accessNbs, gateRows] = await Promise.all([
    conn('neighborhood_access').whereIn('neighborhood_id', memberIds).whereNot('status', 'retired').distinct('neighborhood_id').pluck('neighborhood_id'),
    conn('community_gates').whereIn('neighborhood_id', memberIds).select('neighborhood_id', 'status', 'entry_ok', 'access_kind', 'hours_rule'),
  ]);
  const gatedRoots = new Set([...accessNbs, ...gateRows.map((g) => g.neighborhood_id)].map((id) => rootByMember.get(id)).filter(Boolean));
  const gatesByRoot = groupGatesByRoot(gateRows, rootByMember);
  let gatedVisits = 0;
  let verifiedVisits = 0;
  const unverifiedCounts = new Map();
  for (const visit of visits) {
    const home = homes.get(visit.id);
    const rootId = home ? rootByNb.get(home.neighborhoodId) : null;
    if (!rootId || !gatedRoots.has(rootId)) continue;
    gatedVisits += 1;
    if (hasOpenVerifiedEntry(gatesByRoot.get(rootId) || [], visit)) verifiedVisits += 1;
    else unverifiedCounts.set(rootId, (unverifiedCounts.get(rootId) || 0) + 1);
  }
  const unverifiedCommunities = [...unverifiedCounts.entries()]
    .map(([id, visitCount]) => ({ id, name: hoodByRoot.get(id).name, visitCount }))
    .sort((a, b) => b.visitCount - a.visitCount).slice(0, 20);
  return { fromDate, toDate, totalVisits: visits.length, gatedVisits, verifiedVisits, unverifiedCommunities };
}

function reconcileWaypoint(legacyPin, guidance) {
  if (!guidance) return legacyPin || null;
  if (guidance.entryGate) return { lat: guidance.entryGate.lat, lng: guidance.entryGate.lng };
  if (!legacyPin) return null;
  const blocked = (guidance.blockedGates || []).some((b) => haversineMeters(legacyPin.lat, legacyPin.lng, b.lat, b.lng) <= 75);
  return blocked ? null : legacyPin;
}

async function safeGuidance(conn, visits, logger) {
  try { return await gateGuidanceForVisits(conn, visits); } catch (err) {
    logger?.warn?.(`[admin-schedule] community gate guidance lookup failed (${err.code || err.name || 'error'})`);
    return new Map();
  }
}

async function loadDayGateContext(conn, visits, logger) {
  const neighborhoodAccess = require('./neighborhood-access');
  let neighborhoodGateByVisit = new Map();
  let gateWaypointByVisit = new Map();
  let gateActionVisits = new Set();
  try {
    neighborhoodGateByVisit = await neighborhoodAccess.neighborhoodGateEntriesForVisits(conn, visits);
    gateWaypointByVisit = await neighborhoodAccess.neighborhoodGateWaypointsForVisits(conn, visits);
    gateActionVisits = await neighborhoodAccess.gateActionVisitIds(conn, visits);
  } catch (err) {
    logger?.warn?.(`[admin-schedule] neighborhood gate lookup failed (${err.code || err.name || 'error'})`);
  }
  const gateGuidanceByVisit = await safeGuidance(conn, visits, logger);
  for (const [visitId, g] of gateGuidanceByVisit) {
    const nextPin = reconcileWaypoint(gateWaypointByVisit.get(visitId), g);
    if (nextPin) gateWaypointByVisit.set(visitId, nextPin);
    else gateWaypointByVisit.delete(visitId);
  }
  return { neighborhoodGateByVisit, gateWaypointByVisit, gateGuidanceByVisit, gateActionVisits };
}

async function attachWeekGateContext(conn, weekGateVisits, days, logger) {
  let pins = new Map();
  try {
    pins = await require('./neighborhood-access').neighborhoodGateWaypointsForVisits(conn, weekGateVisits);
  } catch (err) {
    logger?.warn?.(`[admin-schedule] week gate waypoint lookup failed (${err.code || err.name || 'error'})`);
  }
  const guidance = await safeGuidance(conn, weekGateVisits, logger);
  for (const row of days.flatMap((d) => d.services)) {
    const g = guidance.get(row.id) || null;
    if (g) row.gateGuidance = g;
    const pin = reconcileWaypoint(pins.get(row.id), g);
    if (pin) row.gateWaypoint = pin;
  }
}

function stampGateGuidance(rows, gateGuidanceByVisit) {
  for (const row of rows) {
    const g = gateGuidanceByVisit.get(row.id);
    if (g) row.gateGuidance = g;
  }
}

module.exports = {
  GATE_STATUSES, ACCESS_KINDS, REPORT_OUTCOMES, REPORT_DIRECTIONS, DISPUTING_OUTCOMES,
  validCoordPair, haversineMeters, validateHoursRule, etClockFromVisit, isGateOpenAt, simplifyTrack,
  serializeGate, selectVisitGateGuidance, reconcileWaypoint, resolveVisitHomes,
  gateGuidanceForVisits, dispatchGateCoverage, loadDayGateContext, attachWeekGateContext, stampGateGuidance,
};
