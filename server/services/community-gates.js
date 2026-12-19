'use strict';

/**
 * Community entry/exit gate guidance and coverage (owner ruling 2026-12-19).
 * Only status = 'verified' gates route traffic; keypad codes stay in neighborhood_access.
 */
const { sameStreetLine } = require('./neighborhood-access');
const { etDateString } = require('../utils/datetime-et');

const GATE_STATUSES = ['observed', 'verified', 'disputed', 'temp_closed', 'restricted'];
const ACCESS_KINDS = ['guardhouse', 'keypad', 'qr_pass', 'open_exit', 'resident_only', 'vendor', 'unknown'];
const REPORT_OUTCOMES = ['resident_only', 'closed', 'guard_denied', 'wrong_turn', 'verified_here', 'other'];
const REPORT_DIRECTIONS = ['entry', 'exit', 'report'];
const DISPUTING_OUTCOMES = new Set(['resident_only', 'closed', 'guard_denied']);
const CONFIRMED_NB_SQL = "CASE WHEN neighborhood_source = 'caller' THEN NULL ELSE neighborhood_id END AS neighborhood_id";
const WEEKDAY_INDEX = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const ET_CLOCK_FMT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function validCoordPair(lat, lng) {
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

function parseDays(raw) {
  if (!Array.isArray(raw) || !raw.length) return null;
  const days = [...new Set(raw.map(Number))];
  return days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6) ? days.sort((a, b) => a - b) : null;
}

function validateHoursRule(rule) {
  if (rule == null) return { value: null };
  if (typeof rule !== 'object' || Array.isArray(rule)) return { error: 'hoursRule must be an object or null' };
  const days = parseDays(rule.days);
  if (!days) return { error: 'hoursRule.days must be integers 0 to 6' };
  const openMin = Number(rule.openMin);
  const closeMin = Number(rule.closeMin);
  const validOpen = Number.isInteger(openMin) && openMin >= 0 && openMin <= 1439;
  const validClose = Number.isInteger(closeMin) && closeMin >= 1 && closeMin <= 1440 && closeMin > openMin;
  if (!validOpen || !validClose) return { error: 'hoursRule requires valid openMin < closeMin within 0..1440' };
  return { value: { days, openMin, closeMin } };
}

function isGateOpenAt(hoursRule, now = new Date()) {
  if (!hoursRule) return true;
  const checked = validateHoursRule(hoursRule);
  if (checked.error || !checked.value) return false;
  const parts = Object.fromEntries(ET_CLOCK_FMT.formatToParts(now).map((p) => [p.type, p.value]));
  const weekday = WEEKDAY_INDEX[parts.weekday];
  const mins = (Number(parts.hour) % 24) * 60 + Number(parts.minute);
  return checked.value.days.includes(weekday) && mins >= checked.value.openMin && mins < checked.value.closeMin;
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
  if (!track || !Array.isArray(track.inside_track)) return [];
  if (track.entry_gate_id && (!entryGate || track.entry_gate_id !== entryGate.id)) return [];
  const pts = simplifyTrack(track.inside_track);
  return pts.length >= 2 ? pts : [];
}

function hasSplitOrRestrictedExit(entryGate, exitGate, restrictedGates) {
  if (restrictedGates.length > 0 || exitGate?.laneNote) return true;
  return Boolean(entryGate && exitGate && haversineMeters(entryGate.lat, entryGate.lng, exitGate.lat, exitGate.lng) > 100);
}

function activeGatesOf(all, now) {
  const verified = all.filter((g) => g.status === 'verified');
  return {
    openEntry: verified.filter((g) => g.entryOk && isGateOpenAt(g.hoursRule, now)),
    openExit: verified.filter((g) => g.exitOk && isGateOpenAt(g.hoursRule, now)),
    restrictedGates: all.filter((g) => g.status === 'restricted').map(({ id, label, lat, lng }) => ({ id, label, lat, lng })),
    unverifiedCount: all.filter((g) => g.status === 'observed' || g.status === 'disputed').length,
  };
}

function selectVisitGateGuidance({ gates = [], track = null, neighborhood = null, now = new Date() }) {
  const all = gates.map((g) => (g.neighborhoodId ? g : serializeGate(g)));
  const { openEntry, openExit, restrictedGates, unverifiedCount } = activeGatesOf(all, now);
  const entryGate = pickBestGate(openEntry, track ? track.entry_gate_id : null);
  const exitGate = pickBestGate(openExit, track ? track.exit_gate_id : null);
  if (!neighborhood && !entryGate && !exitGate && !restrictedGates.length && !unverifiedCount) return null;
  const nb = neighborhood || { id: null, name: null };
  return {
    neighborhoodId: nb.id, neighborhoodName: nb.name, entryGate, exitGate,
    hasRestrictedExit: hasSplitOrRestrictedExit(entryGate, exitGate, restrictedGates),
    restrictedGates, insideTrack: resolveInsideTrack(track, entryGate),
    unverifiedCount, verified: Boolean(entryGate || exitGate),
  };
}

function zip5(value) {
  const m = /^(\d{5})(?:-?\d{4})?$/.exec(String(value || '').trim());
  return m ? m[1] : null;
}

function visitMatchesSoleProperty(visit, prop) {
  if (!prop) return false;
  const stamped = String(visit.service_address_line1 || '').trim();
  if (!stamped) return true;
  const vz = zip5(visit.service_address_zip);
  return sameStreetLine(stamped, prop.address_line1) && vz !== null && vz === zip5(prop.zip);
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
    const p = v.property_id ? byProp.get(v.property_id) : (visitMatchesSoleProperty(v, soleByCust.get(v.customer_id)) ? soleByCust.get(v.customer_id) : null);
    if (p) out.set(v.id, { propertyId: p.id, neighborhoodId: p.neighborhood_id || null });
  }
  return out;
}

function groupBy(rows, key) {
  const map = new Map();
  for (const row of rows) map.set(row[key], [...(map.get(row[key]) || []), row]);
  return map;
}

async function gateGuidanceForVisits(conn, visits, { now = new Date() } = {}) {
  const out = new Map();
  const homes = await resolveVisitHomes(conn, visits);
  const nbIds = [...new Set([...homes.values()].map((h) => h.neighborhoodId).filter(Boolean))];
  if (!nbIds.length) return out;
  const activeHoods = await conn('neighborhoods').whereIn('id', nbIds).where({ active: true }).whereNull('merged_into_id').select('id', 'name');
  const hoodById = new Map(activeHoods.map((h) => [h.id, h]));
  if (!hoodById.size) return out;
  const propIds = [...new Set([...homes.values()].map((h) => h.propertyId).filter(Boolean))];
  const [gateRows, trackRows] = await Promise.all([
    conn('community_gates').whereIn('neighborhood_id', [...hoodById.keys()]).select('*'),
    propIds.length ? conn('property_gate_tracks').whereIn('property_id', propIds).select('*') : [],
  ]);
  const gatesByNb = groupBy(gateRows, 'neighborhood_id');
  const trackByProp = new Map(trackRows.map((t) => [t.property_id, t]));
  for (const [visitId, home] of homes) {
    const neighborhood = hoodById.get(home.neighborhoodId);
    if (!neighborhood) continue;
    const g = selectVisitGateGuidance({ gates: gatesByNb.get(neighborhood.id) || [], track: trackByProp.get(home.propertyId) || null, neighborhood, now });
    if (g) out.set(visitId, g);
  }
  return out;
}

function addDays(isoDate, days) {
  const d = new Date(`${isoDate}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

async function dispatchGateCoverage(conn, { fromDate = etDateString(), days = 14 } = {}) {
  const toDate = addDays(fromDate, Math.max(1, Math.min(60, days)));
  const visits = await conn('scheduled_services')
    .where('scheduled_date', '>=', fromDate).where('scheduled_date', '<=', toDate)
    .whereNotIn('status', ['cancelled', 'skipped'])
    .select('id', 'customer_id', 'property_id', 'service_address_line1', 'service_address_zip');
  const homes = await resolveVisitHomes(conn, visits);
  const nbIds = [...new Set([...homes.values()].map((h) => h.neighborhoodId).filter(Boolean))];
  if (!nbIds.length) return { fromDate, toDate, totalVisits: visits.length, gatedVisits: 0, verifiedVisits: 0, unverifiedCommunities: [] };
  const [hoods, accessNbs, gateRows] = await Promise.all([
    conn('neighborhoods').whereIn('id', nbIds).where({ active: true }).whereNull('merged_into_id').select('id', 'name'),
    conn('neighborhood_access').whereIn('neighborhood_id', nbIds).whereNot('status', 'retired').distinct('neighborhood_id').pluck('neighborhood_id'),
    conn('community_gates').whereIn('neighborhood_id', nbIds).select('neighborhood_id', 'status', 'entry_ok'),
  ]);
  const hoodById = new Map(hoods.map((h) => [h.id, h.name]));
  const gatedSet = new Set([...accessNbs, ...gateRows.map((g) => g.neighborhood_id)]);
  const verifiedSet = new Set(gateRows.filter((g) => g.status === 'verified' && g.entry_ok).map((g) => g.neighborhood_id));
  let gatedVisits = 0;
  let verifiedVisits = 0;
  const unverifiedCounts = new Map();
  for (const { neighborhoodId } of homes.values()) {
    if (!hoodById.has(neighborhoodId) || !gatedSet.has(neighborhoodId)) continue;
    gatedVisits += 1;
    if (verifiedSet.has(neighborhoodId)) verifiedVisits += 1;
    else unverifiedCounts.set(neighborhoodId, (unverifiedCounts.get(neighborhoodId) || 0) + 1);
  }
  const unverifiedCommunities = [...unverifiedCounts.entries()]
    .map(([id, visitCount]) => ({ id, name: hoodById.get(id), visitCount }))
    .sort((a, b) => b.visitCount - a.visitCount).slice(0, 20);
  return { fromDate, toDate, totalVisits: visits.length, gatedVisits, verifiedVisits, unverifiedCommunities };
}

async function safeGuidance(conn, visits, logger) {
  try {
    return await gateGuidanceForVisits(conn, visits);
  } catch (err) {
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
    if (!gateWaypointByVisit.has(visitId) && g.entryGate) {
      gateWaypointByVisit.set(visitId, { lat: g.entryGate.lat, lng: g.entryGate.lng });
    }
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
    if (pins.has(row.id)) row.gateWaypoint = pins.get(row.id);
    const g = guidance.get(row.id);
    if (!g) continue;
    row.gateGuidance = g;
    if (!row.gateWaypoint && g.entryGate) row.gateWaypoint = { lat: g.entryGate.lat, lng: g.entryGate.lng };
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
  validCoordPair, haversineMeters, validateHoursRule, isGateOpenAt, simplifyTrack,
  serializeGate, selectVisitGateGuidance, resolveVisitHomes, gateGuidanceForVisits,
  dispatchGateCoverage, loadDayGateContext, attachWeekGateContext, stampGateGuidance,
};
