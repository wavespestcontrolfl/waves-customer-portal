'use strict';
// Pure-Node 12-Month Multi-Cycle Birth-Time Recurring Placement Scorer ($0/mo).
// Scores candidate anchors across 12 months on Waves' shared driveMin model.
const logger = require('../logger');
const { recurringBirthCorridorMode } = require('../../config/feature-gates');
const { HQ, driveMin, resolveGeo } = require('../auto-dispatch/geo');
const { physicalStops } = require('../auto-dispatch/route-model');
const { currentOrder } = require('../route-reorder-window-fit');
const { recurringServiceAddress } = require('../booking/visit-financial-stamps');
const { bookedVisitOrLiveHold } = require('./reservation-occupancy');
const { toDateStr, shiftDateStr } = require('../auto-dispatch/dates');
const { dateOnlyWeekday } = require('../../utils/date-only');
const { LAWN_ROUNDS_9 } = require('../lawn-rounds');
const { isBlackedOut } = require('./blackout-nudge');
const { getBlackoutDates } = require('./blackout-dates');
const { excludeHeld } = require('../visit-hold');

const CORRIDOR_ZIPS = Object.freeze({
  north_manatee: new Set(['34219', '34221', '34222']),
  west_bradenton_ami: new Set(['34209', '34210', '34215', '34216', '34217']),
  lwr_core: new Set(['34202', '34203', '34205', '34207', '34208', '34211', '34212']),
  sarasota_osprey: new Set(['34229', '34231', '34232', '34233', '34234', '34235', '34236', '34237', '34238', '34239', '34240', '34241', '34242', '34243']),
  south_venice: new Set(['34275', '34285', '34286', '34287', '34288', '34289', '34291', '34292', '34293']),
});

const DEFAULTS = Object.freeze({
  maxStopsSoftCap: 9, weekendSpawnPenaltyMin: 45, overCapPenaltyMin: 35,
  corridorMatchCreditMin: 6, candidateOffsetRadius: 5, horizonDays: 365,
});
const round1 = (n) => Math.round((Number(n) || 0) * 10) / 10;

function corridorByLatLng(lat, lng) {
  if (lat == null || lng == null || lat === '' || lng === '') return 'unknown';
  const la = Number(lat); const ln = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(ln)) return 'unknown';
  if (la >= 27.515) return 'north_manatee';
  if (ln <= -82.585 && la >= 27.38) return 'west_bradenton_ami';
  if (la >= 27.36) return 'lwr_core';
  return la >= 27.185 ? 'sarasota_osprey' : 'south_venice';
}
function corridorForLocation({ zip = null, lat = null, lng = null } = {}) {
  const z = String(zip || '').trim().slice(0, 5);
  if (/^\d{5}$/.test(z)) {
    for (const [name, set] of Object.entries(CORRIDOR_ZIPS)) { if (set.has(z)) return name; }
  }
  return corridorByLatLng(lat, lng);
}
function insertionDetourMin(dayStops, point, startPoint = HQ) {
  const geoStops = (dayStops || []).filter((s) => s && s.lat != null && s.lng != null);
  if (!geoStops.length) return 2 * driveMin(startPoint, point);
  const chain = [startPoint, ...geoStops, startPoint];
  let best = Infinity;
  for (let i = 0; i < chain.length - 1; i++) {
    const added = driveMin(chain[i], point) + driveMin(point, chain[i + 1]) - driveMin(chain[i], chain[i + 1]);
    if (added < best) best = added;
  }
  return Math.max(0, best);
}

function buildRecurrenceOptions(ctx) {
  const out = {};
  if (ctx.intervalDays != null) out.intervalDays = ctx.intervalDays;
  if (ctx.nth != null) out.nth = ctx.nth;
  if (ctx.weekday != null) out.weekday = ctx.weekday;
  return out;
}

function projectionTargetCount(normPattern, ctx, horizonDays, seeder) {
  const planned = Number(ctx.plannedCount);
  if (Number.isFinite(planned) && planned > 0) return Math.max(1, Math.round(planned) - 1);
  const annual = Number(ctx.visitsPerYear);
  if (Number.isFinite(annual) && annual > 0) return Math.max(1, Math.round(annual) - 1);
  if (['daily', 'weekly', 'biweekly', 'custom'].includes(normPattern)) return horizonDays;
  return Math.max(1, seeder.plannedVisitCountForPattern(normPattern) - 1);
}

function projectCycleDates(anchorDate, pattern, ctx = {}) {
  const seeder = require('../recurring-appointment-seeder');
  const normPattern = seeder.normalizeRecurringPattern(pattern);
  if (!normPattern || !anchorDate) return [];
  const horizonDays = (ctx.opts && ctx.opts.horizonDays) || DEFAULTS.horizonDays;
  const maxDays = normPattern === 'annual' || normPattern === 'yearly' ? horizonDays + 14 : horizonDays;
  const horizonEnd = shiftDateStr(anchorDate, maxDays);
  const target = projectionTargetCount(normPattern, ctx, horizonDays, seeder);
  const dates = [];
  for (const d of seeder.recurringDateCandidates(anchorDate, normPattern, {
    recurrenceOptions: buildRecurrenceOptions(ctx),
    skipWeekends: ctx.skipWeekends === true,
    weekendShift: ctx.weekendShift || 'forward',
    blackoutDates: ctx.blackoutDates || null,
    maxAttempts: Math.min(1500, target * 4 + 20),
  })) {
    if (d > horizonEnd) break;
    dates.push(d);
    if (dates.length >= target) break;
  }
  return dates;
}

function routesForDay(stops) {
  if (!stops || !stops.length) return [[]];
  const byTech = new Map();
  const unassigned = [];
  for (const s of stops) {
    if (s && s.technicianId != null) {
      const k = String(s.technicianId);
      if (!byTech.has(k)) byTech.set(k, []);
      byTech.get(k).push(s);
    } else if (s) {
      unassigned.push(s);
    }
  }
  if (!byTech.size) return [unassigned];
  return [...byTech.values()].map((techStops) => (unassigned.length ? currentOrder([...techStops, ...unassigned]) : techStops));
}

function bestTruckPlacement(dayStops, ctx) {
  const routes = routesForDay(dayStops);
  let best = null;
  for (const route of routes) {
    const detour = insertionDetourMin(route, ctx.point, ctx.startPoint);
    const overCap = route.length >= ctx.opts.maxStopsSoftCap ? 1 : 0;
    const match = route.length > 0 && ctx.corridor !== 'unknown' && route.some((s) => s.corridor === ctx.corridor) ? 1 : 0;
    const rankScore = detour + overCap * ctx.opts.overCapPenaltyMin - match * ctx.opts.corridorMatchCreditMin;
    if (!best || rankScore < best.rankScore) best = { detour, overCap, match, empty: route.length === 0, rankScore };
  }
  return best;
}

function scoreSingleAnchor(anchorDate, ctx, exactCount = null) {
  let dates = projectCycleDates(anchorDate, ctx.pattern, ctx);
  if (exactCount != null) {
    if (dates.length < exactCount) return null;
    if (dates.length > exactCount) dates = dates.slice(0, exactCount);
  }
  let totalDriveMin = 0;
  let corridorMatches = 0;
  let emptyDaySpawns = 0;
  let weekendSpawns = 0;
  let overCapHits = 0;

  for (const d of dates) {
    const stops = ctx.existingByDate.get(d) || [];
    const pick = bestTruckPlacement(stops, ctx);
    totalDriveMin += pick.detour;
    const wd = dateOnlyWeekday(d);
    if (pick.empty) {
      emptyDaySpawns += 1;
      if (wd === 0 || wd === 6) weekendSpawns += 1;
    } else if (pick.match) {
      corridorMatches += 1;
    }
    if (pick.overCap) overCapHits += 1;
  }
  const compositeScore = totalDriveMin
    + weekendSpawns * ctx.opts.weekendSpawnPenaltyMin
    + overCapHits * ctx.opts.overCapPenaltyMin
    - corridorMatches * ctx.opts.corridorMatchCreditMin;
  return {
    anchorDate, projectedDates: dates, occurrenceCount: dates.length,
    totalDriveMin: round1(totalDriveMin),
    avgDetourMin: dates.length ? round1(totalDriveMin / dates.length) : 0,
    corridorMatches, emptyDaySpawns, weekendSpawns, overCapHits,
    compositeScore: round1(compositeScore),
  };
}

function scoreAnchorCandidates(input = {}) {
  const { point, zip = null, candidateAnchorDates = [], existingByDate = new Map(), startPoint = HQ, options = {} } = input;
  if (!point || point.lat == null || point.lng == null) return [];
  const opts = { ...DEFAULTS, ...options };
  const corridor = corridorForLocation({ zip, lat: point.lat, lng: point.lng });
  const uniqueDates = [...new Set(candidateAnchorDates.map(toDateStr).filter(Boolean))];
  if (!uniqueDates.length) return [];
  const ctx = { ...input, point, corridor, existingByDate, startPoint, opts };
  const baseline = scoreSingleAnchor(uniqueDates[0], ctx);
  if (!baseline) return [];
  const scored = [baseline];
  for (let i = 1; i < uniqueDates.length; i++) {
    const s = scoreSingleAnchor(uniqueDates[i], ctx, baseline.occurrenceCount);
    if (s) scored.push(s);
  }
  const baselineDrive = baseline.totalDriveMin;
  return scored
    .map((s) => ({ ...s, corridor, savingVsBaselineMin: round1(baselineDrive - s.totalDriveMin) }))
    .sort((a, b) => a.compositeScore - b.compositeScore || a.totalDriveMin - b.totalDriveMin);
}

function buildOffsetAnchors(baseDate, opts = {}, radius = DEFAULTS.candidateOffsetRadius) {
  const seeder = require('../recurring-appointment-seeder');
  const normPattern = seeder.normalizeRecurringPattern(opts.pattern);
  const out = [baseDate];
  for (let delta = -radius; delta <= radius; delta++) {
    if (delta === 0) continue;
    const d = shiftDateStr(baseDate, delta);
    const wd = dateOnlyWeekday(d);
    if (wd === 0 || wd === 6) continue;
    if (isBlackedOut(d, opts.blackoutDates)) continue;
    if (normPattern && seeder.clampDateToSeason(normPattern, d, { skipWeekends: true, blackoutDates: opts.blackoutDates }) !== d) continue;
    out.push(d);
  }
  return out;
}

function toScoredStop(stop, techId) {
  const lat = stop.geo ? stop.geo.lat : null;
  const lng = stop.geo ? stop.geo.lng : null;
  return {
    technicianId: techId, lat, lng,
    route_order: stop.route_order ?? null, window_start: stop.window_start ?? null,
    created_at: stop.created_at ?? null, id: stop.id ?? null,
    corridor: corridorForLocation({ zip: stop.service_address_zip || stop.customer_zip, lat, lng }),
  };
}

function groupPhysicalStopsByDate(rows = []) {
  const buckets = new Map();
  for (const r of rows) {
    const d = toDateStr(r.scheduled_date);
    if (!d) continue;
    const techId = r.technician_id ?? null;
    const key = `${d}|${techId ?? ''}`;
    const geo = resolveGeo(r);
    if (!buckets.has(key)) buckets.set(key, { d, techId, rows: [] });
    buckets.get(key).rows.push({ ...r, geo, lat: geo ? geo.lat : r.lat, lng: geo ? geo.lng : r.lng });
  }
  const byDate = new Map();
  for (const { d, techId, rows: techRows } of buckets.values()) {
    const dayList = byDate.get(d) || [];
    for (const stop of physicalStops(techRows)) dayList.push(toScoredStop(stop, techId));
    byDate.set(d, dayList);
  }
  return byDate;
}

async function resolveParentLocation(conn, parent) {
  let enriched = { ...parent, ...recurringServiceAddress(parent) };
  if (enriched.customer_id && enriched.customer_latitude == null) {
    const cust = await conn('customers').where({ id: enriched.customer_id })
      .first('latitude', 'longitude', 'address_line1', 'address_line2', 'city', 'state', 'zip').catch(() => null);
    if (cust) {
      enriched = {
        ...enriched,
        customer_latitude: cust.latitude, customer_longitude: cust.longitude,
        customer_address_line1: cust.address_line1, customer_address_line2: cust.address_line2,
        customer_city: cust.city, customer_state: cust.state, customer_zip: cust.zip,
      };
    }
  }
  return { point: resolveGeo(enriched), zip: enriched.service_address_zip || enriched.customer_zip || null };
}

function loadUpcomingHorizonStops(conn, { minDate, horizonEnd, parentId, technicianId, excludeIds = [] }) {
  const q = excludeHeld(
    conn('scheduled_services')
      .leftJoin('customers as c', 'c.id', 'scheduled_services.customer_id')
      .whereNull('c.deleted_at')
      .whereIn('scheduled_services.status', ['pending', 'confirmed'])
      .whereNotNull('scheduled_services.window_start')
      .where(bookedVisitOrLiveHold)
      .whereBetween('scheduled_services.scheduled_date', [minDate, horizonEnd]),
    'scheduled_services',
  );
  if (technicianId != null) {
    q.where(function techOrUnassigned() {
      this.where('scheduled_services.technician_id', technicianId).orWhereNull('scheduled_services.technician_id');
    });
  }
  if (parentId != null) {
    q.whereNot('scheduled_services.id', parentId).where(function excludeSeries() {
      this.whereNull('scheduled_services.recurring_parent_id').orWhereNot('scheduled_services.recurring_parent_id', parentId);
    });
  }
  if (excludeIds.length) q.whereNotIn('scheduled_services.id', excludeIds);
  return q.select(
    'scheduled_services.id', 'scheduled_services.technician_id', 'scheduled_services.scheduled_date',
    'scheduled_services.window_start', 'scheduled_services.window_end', 'scheduled_services.route_order', 'scheduled_services.created_at',
    'scheduled_services.estimated_duration_minutes', 'scheduled_services.service_type',
    'scheduled_services.visit_id', 'scheduled_services.property_id', 'scheduled_services.customer_id',
    'scheduled_services.lat', 'scheduled_services.lng', 'scheduled_services.service_address_line1',
    'scheduled_services.service_address_line2', 'scheduled_services.service_address_city',
    'scheduled_services.service_address_state', 'scheduled_services.service_address_zip',
    'c.latitude as customer_latitude', 'c.longitude as customer_longitude',
    'c.address_line1 as customer_address_line1', 'c.address_line2 as customer_address_line2',
    'c.city as customer_city', 'c.state as customer_state', 'c.zip as customer_zip',
  ).limit(10000).catch(() => null);
}

function logBirthShadowResult(pattern, baseline, best) {
  const saved12MoMin = round1(baseline.totalDriveMin - best.totalDriveMin);
  logger.info(
    `[birth-corridor] shadow pattern=${pattern} corridor=${best.corridor} occurrences=${best.occurrenceCount} `
    + `baselineAnchor=${baseline.anchorDate} baselineDriveMin=${baseline.totalDriveMin} baselineMatches=${baseline.corridorMatches} `
    + `bestAnchor=${best.anchorDate} bestDriveMin=${best.totalDriveMin} bestMatches=${best.corridorMatches} saved12MoMin=${saved12MoMin}`,
  );
  return saved12MoMin;
}

function buildHorizonQueryOpts(baseDate, parent, opts, candidates) {
  let minDate = shiftDateStr(baseDate, 1);
  let maxDate = shiftDateStr(baseDate, DEFAULTS.horizonDays);
  for (const anchor of candidates) {
    const projected = projectCycleDates(anchor, opts.pattern, opts);
    if (projected.length && projected[0] < minDate) minDate = projected[0];
    const last = projected[projected.length - 1];
    if (last && last > maxDate) maxDate = last;
  }
  return {
    minDate, horizonEnd: maxDate, parentId: parent.id || null,
    technicianId: Object.prototype.hasOwnProperty.call(opts, 'technicianId') ? opts.technicianId : (parent.technician_id ?? null),
    excludeIds: opts.excludeIds || [],
  };
}

function mergeBlackoutSources(loadedDates, callerBlackouts) {
  if (!callerBlackouts) return loadedDates;
  if (callerBlackouts instanceof Set || Array.isArray(callerBlackouts)) return new Set([...loadedDates, ...callerBlackouts]);
  if (callerBlackouts.dates instanceof Set) return { ...callerBlackouts, dates: new Set([...loadedDates, ...callerBlackouts.dates]) };
  return loadedDates;
}

async function evaluateBirthCorridorShadow(conn, parent, opts = {}) {
  if (recurringBirthCorridorMode() !== 'shadow') return { status: 'off' };
  const baseDate = parent ? toDateStr(parent.scheduled_date) : null;
  if (!conn || !baseDate || !opts.pattern || opts.pattern === LAWN_ROUNDS_9) return { status: 'skipped' };
  const { point, zip } = await resolveParentLocation(conn, parent);
  if (!point) return { status: 'missing_geo' };
  const earliestAnchor = shiftDateStr(baseDate, -DEFAULTS.candidateOffsetRadius);
  const blackoutEnd = shiftDateStr(baseDate, DEFAULTS.horizonDays + 20);
  const loadedBlackouts = await getBlackoutDates(earliestAnchor, blackoutEnd, conn, { strict: true }).catch(() => null);
  if (!loadedBlackouts) return { status: 'read_failed' };
  const effectiveOpts = { ...opts, blackoutDates: mergeBlackoutSources(loadedBlackouts, opts.blackoutDates) };
  const candidates = buildOffsetAnchors(baseDate, effectiveOpts);
  const qOpts = buildHorizonQueryOpts(baseDate, parent, effectiveOpts, candidates);
  const existingRows = await loadUpcomingHorizonStops(conn, qOpts);
  if (!existingRows) return { status: 'read_failed' };

  const ranked = scoreAnchorCandidates({
    point, zip, ...effectiveOpts,
    candidateAnchorDates: candidates,
    existingByDate: groupPhysicalStopsByDate(existingRows),
  });
  if (!ranked.length) return { status: 'empty' };
  const baseline = ranked.find((r) => r.anchorDate === baseDate) || ranked[0];
  return { status: 'shadow', baseline, best: ranked[0], saved12MoMin: logBirthShadowResult(opts.pattern, baseline, ranked[0]) };
}

module.exports = {
  DEFAULTS,
  corridorForLocation,
  insertionDetourMin,
  scoreAnchorCandidates,
  evaluateBirthCorridorShadow,
};
