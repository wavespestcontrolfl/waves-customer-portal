'use strict';

/**
 * Pure-Node 12-Month Multi-Cycle Birth-Time Recurring Placement Scorer ($0/mo).
 *
 * Evaluates candidate anchor dates for a new recurring series across the next
 * 12 months of projected occurrences against existing stops on Waves' shared
 * drive-time model (auto-dispatch/geo.js -> drive-clock.js), aligning mixed
 * cadences (monthly, every_6_weeks, bimonthly, quarterly, seasonal_feb_oct)
 * onto shared SWFL corridors while protecting 9-stop same-week reserve and
 * avoiding 1-stop weekend spawns.
 */
const logger = require('../logger');
const { recurringBirthCorridorMode } = require('../../config/feature-gates');
const { HQ, driveMin, resolveGeo } = require('../auto-dispatch/geo');
const { toDateStr, shiftDateStr } = require('../auto-dispatch/dates');
const { LAWN_ROUNDS_9 } = require('../lawn-rounds');

const CORRIDOR_ZIPS = Object.freeze({
  north_manatee: new Set(['34219', '34221', '34222']),
  west_bradenton_ami: new Set(['34209', '34210', '34215', '34216', '34217']),
  lwr_core: new Set(['34202', '34203', '34205', '34207', '34208', '34211', '34212']),
  sarasota_osprey: new Set(['34229', '34231', '34232', '34233', '34234', '34235', '34236', '34237', '34238', '34239', '34240', '34241', '34242', '34243']),
  south_venice: new Set(['34275', '34285', '34286', '34287', '34288', '34289', '34291', '34292', '34293']),
});

const DEFAULTS = Object.freeze({
  maxStopsSoftCap: 9,
  weekendSpawnPenaltyMin: 45,
  overCapPenaltyMin: 35,
  corridorMatchCreditMin: 6,
  candidateOffsetRadius: 5,
  horizonDays: 365,
});

const round1 = (n) => Math.round((Number(n) || 0) * 10) / 10;

function corridorByLatLng(lat, lng) {
  const la = Number(lat);
  const ln = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(ln)) return 'unknown';
  if (la >= 27.515) return 'north_manatee';
  if (ln <= -82.585 && la >= 27.38) return 'west_bradenton_ami';
  if (la >= 27.36) return 'lwr_core';
  return la >= 27.185 ? 'sarasota_osprey' : 'south_venice';
}

function corridorForLocation({ zip = null, lat = null, lng = null } = {}) {
  const z = String(zip || '').trim().slice(0, 5);
  if (/^\d{5}$/.test(z)) {
    for (const [name, set] of Object.entries(CORRIDOR_ZIPS)) {
      if (set.has(z)) return name;
    }
  }
  return corridorByLatLng(lat, lng);
}

function insertionDetourMin(dayStops, point, startPoint = HQ) {
  if (!dayStops || !dayStops.length) return 2 * driveMin(startPoint, point);
  const chain = [startPoint, ...dayStops, startPoint];
  let best = Infinity;
  for (let i = 0; i < chain.length - 1; i++) {
    const added = driveMin(chain[i], point) + driveMin(point, chain[i + 1]) - driveMin(chain[i], chain[i + 1]);
    if (added < best) best = added;
  }
  return Math.max(0, best);
}

function projectCycleDates(anchorDate, pattern, { intervalDays = null, skipWeekends = false, blackoutDates = null, plannedCount = null } = {}) {
  const seeder = require('../recurring-appointment-seeder');
  const normPattern = seeder.normalizeRecurringPattern(pattern);
  if (!normPattern || !anchorDate) return [];
  const target = Math.max(1, (plannedCount || seeder.plannedVisitCountForPattern(normPattern)) - 1);
  const rOpts = intervalDays != null ? { intervalDays } : {};
  const dates = [];
  for (const d of seeder.recurringDateCandidates(anchorDate, normPattern, {
    recurrenceOptions: rOpts,
    skipWeekends,
    blackoutDates,
    maxAttempts: target * 4 + 20,
  })) {
    dates.push(d);
    if (dates.length >= target) break;
  }
  return dates;
}

function scoreSingleAnchor(anchorDate, ctx) {
  const dates = projectCycleDates(anchorDate, ctx.pattern, ctx);
  let totalDriveMin = 0;
  let corridorMatches = 0;
  let emptyDaySpawns = 0;
  let weekendSpawns = 0;
  let overCapHits = 0;

  for (const d of dates) {
    const stops = ctx.existingByDate.get(d) || [];
    totalDriveMin += insertionDetourMin(stops, ctx.point, ctx.startPoint);
    const wd = new Date(`${d}T12:00:00Z`).getUTCDay();
    if (!stops.length) {
      emptyDaySpawns += 1;
      if (wd === 0 || wd === 6) weekendSpawns += 1;
    } else if (ctx.corridor !== 'unknown' && stops.some((s) => s.corridor === ctx.corridor)) {
      corridorMatches += 1;
    }
    if (stops.length >= ctx.opts.maxStopsSoftCap) overCapHits += 1;
  }
  const compositeScore = totalDriveMin
    + weekendSpawns * ctx.opts.weekendSpawnPenaltyMin
    + overCapHits * ctx.opts.overCapPenaltyMin
    - corridorMatches * ctx.opts.corridorMatchCreditMin;
  return {
    anchorDate,
    projectedDates: dates,
    occurrenceCount: dates.length,
    totalDriveMin: round1(totalDriveMin),
    avgDetourMin: dates.length ? round1(totalDriveMin / dates.length) : 0,
    corridorMatches,
    emptyDaySpawns,
    weekendSpawns,
    overCapHits,
    compositeScore: round1(compositeScore),
  };
}

function scoreAnchorCandidates({
  point, zip = null, pattern, intervalDays = null, candidateAnchorDates = [],
  existingByDate = new Map(), startPoint = HQ, blackoutDates = null,
  skipWeekends = false, plannedCount = null, options = {},
}) {
  if (!point || point.lat == null || point.lng == null) return [];
  const opts = { ...DEFAULTS, ...options };
  const corridor = corridorForLocation({ zip, lat: point.lat, lng: point.lng });
  const uniqueDates = [...new Set(candidateAnchorDates.map(toDateStr).filter(Boolean))];
  const ctx = { point, corridor, pattern, intervalDays, existingByDate, startPoint, blackoutDates, skipWeekends, plannedCount, opts };
  const scored = uniqueDates.map((d) => scoreSingleAnchor(d, ctx));
  if (!scored.length) return [];
  const baselineDrive = scored[0].totalDriveMin;
  return scored
    .map((s) => ({ ...s, corridor, savingVsBaselineMin: round1(baselineDrive - s.totalDriveMin) }))
    .sort((a, b) => a.compositeScore - b.compositeScore || a.totalDriveMin - b.totalDriveMin);
}

function buildOffsetAnchors(baseDate, radius = DEFAULTS.candidateOffsetRadius) {
  const out = [baseDate];
  for (let delta = -radius; delta <= radius; delta++) {
    if (delta === 0) continue;
    const d = shiftDateStr(baseDate, delta);
    const wd = new Date(`${d}T12:00:00Z`).getUTCDay();
    if (wd !== 0 && wd !== 6) out.push(d);
  }
  return out;
}

function groupExistingByDate(rows = []) {
  const byDate = new Map();
  for (const r of rows) {
    const geo = resolveGeo(r);
    const d = toDateStr(r.scheduled_date);
    if (!geo || !d) continue;
    if (!byDate.has(d)) byDate.set(d, []);
    byDate.get(d).push({
      lat: geo.lat,
      lng: geo.lng,
      corridor: corridorForLocation({ zip: r.service_address_zip || r.customer_zip, lat: geo.lat, lng: geo.lng }),
    });
  }
  return byDate;
}

function inSavepoint(conn, fn) {
  return conn && conn.isTransaction ? conn.transaction(fn) : fn(conn);
}

async function resolveParentLocation(conn, parent) {
  let point = resolveGeo(parent);
  let zip = parent.service_address_zip || parent.customer_zip || null;
  if ((point && zip) || !parent.customer_id) return { point, zip };
  const cust = await inSavepoint(conn, (dbh) => dbh('customers').where({ id: parent.customer_id }).first('latitude', 'longitude', 'zip')).catch(() => null);
  if (!point && cust?.latitude != null && cust?.longitude != null) point = { lat: Number(cust.latitude), lng: Number(cust.longitude) };
  if (!zip && cust?.zip) zip = cust.zip;
  return { point, zip };
}

function loadUpcomingHorizonStops(conn, baseDate) {
  const endDate = shiftDateStr(baseDate, DEFAULTS.horizonDays);
  return inSavepoint(conn, (dbh) => dbh('scheduled_services as ss')
    .leftJoin('customers as c', 'c.id', 'ss.customer_id')
    .whereIn('ss.status', ['pending', 'confirmed'])
    .whereBetween('ss.scheduled_date', [shiftDateStr(baseDate, 1), endDate])
    .select('ss.scheduled_date', 'ss.lat', 'ss.lng', 'ss.service_address_zip', 'c.latitude as customer_latitude', 'c.longitude as customer_longitude', 'c.zip as customer_zip')
    .limit(5000)).catch(() => null);
}

async function evaluateBirthCorridorShadow(conn, parent, { pattern, intervalDays = null, skipWeekends = false, blackoutDates = null } = {}) {
  if (recurringBirthCorridorMode() !== 'shadow') return { status: 'off' };
  const baseDate = parent ? toDateStr(parent.scheduled_date) : null;
  if (!conn || !baseDate || !pattern || pattern === LAWN_ROUNDS_9) return { status: 'skipped' };
  const { point, zip } = await resolveParentLocation(conn, parent);
  if (!point) return { status: 'missing_geo' };
  const existingRows = await loadUpcomingHorizonStops(conn, baseDate);
  if (!existingRows) return { status: 'read_failed' };

  const ranked = scoreAnchorCandidates({
    point, zip, pattern, intervalDays, candidateAnchorDates: buildOffsetAnchors(baseDate),
    existingByDate: groupExistingByDate(existingRows), skipWeekends, blackoutDates,
  });
  if (!ranked.length) return { status: 'empty' };
  const baseline = ranked.find((r) => r.anchorDate === baseDate) || ranked[0];
  const best = ranked[0];
  const saved12MoMin = round1(baseline.totalDriveMin - best.totalDriveMin);
  logger.info(
    `[birth-corridor] shadow pattern=${pattern} corridor=${best.corridor} occurrences=${best.occurrenceCount} `
    + `baselineAnchor=${baseline.anchorDate} baselineDriveMin=${baseline.totalDriveMin} baselineMatches=${baseline.corridorMatches} `
    + `bestAnchor=${best.anchorDate} bestDriveMin=${best.totalDriveMin} bestMatches=${best.corridorMatches} saved12MoMin=${saved12MoMin}`,
  );
  return { status: 'shadow', baseline, best, saved12MoMin };
}

module.exports = {
  DEFAULTS,
  corridorForLocation,
  insertionDetourMin,
  scoreAnchorCandidates,
  evaluateBirthCorridorShadow,
};
