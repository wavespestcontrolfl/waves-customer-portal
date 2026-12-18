'use strict';

/**
 * Pure-Node 12-Month Multi-Cycle Birth-Time Recurring Placement Scorer ($0/mo).
 *
 * Evaluates candidate anchor dates for a new recurring series across the next
 * 12 months of projected occurrences against existing physical stops on Waves'
 * shared drive-time model (auto-dispatch/geo.js -> drive-clock.js), aligning
 * mixed cadences onto shared SWFL corridors while protecting 9-stop same-week
 * reserve and avoiding 1-stop weekend spawns.
 */
const logger = require('../logger');
const { recurringBirthCorridorMode } = require('../../config/feature-gates');
const { HQ, driveMin, resolveGeo } = require('../auto-dispatch/geo');
const { toDateStr, shiftDateStr } = require('../auto-dispatch/dates');
const { dateOnlyWeekday } = require('../../utils/date-only');
const { LAWN_ROUNDS_9 } = require('../lawn-rounds');
const { excludeHeld } = require('../visit-hold');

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
  if (lat == null || lng == null || lat === '' || lng === '') return 'unknown';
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

function projectCycleDates(anchorDate, pattern, ctx = {}) {
  const seeder = require('../recurring-appointment-seeder');
  const normPattern = seeder.normalizeRecurringPattern(pattern);
  if (!normPattern || !anchorDate) return [];
  const target = Math.max(1, seeder.plannedVisitCountForPattern(normPattern, { plannedCount: ctx.plannedCount, visitsPerYear: ctx.visitsPerYear }) - 1);
  const recurrenceOptions = {};
  if (ctx.intervalDays != null) recurrenceOptions.intervalDays = ctx.intervalDays;
  if (ctx.nth != null) recurrenceOptions.nth = ctx.nth;
  if (ctx.weekday != null) recurrenceOptions.weekday = ctx.weekday;
  const dates = [];
  for (const d of seeder.recurringDateCandidates(anchorDate, normPattern, {
    recurrenceOptions,
    skipWeekends: ctx.skipWeekends === true,
    weekendShift: ctx.weekendShift || 'forward',
    blackoutDates: ctx.blackoutDates || null,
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
    const wd = dateOnlyWeekday(d);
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
  const ctx = { ...input, point, corridor, existingByDate, startPoint, opts };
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
    const wd = dateOnlyWeekday(d);
    if (wd !== 0 && wd !== 6) out.push(d);
  }
  return out;
}

function physicalStopKey(row) {
  return row.visit_id != null ? `v:${row.visit_id}` : `s:${row.id || ''}`;
}

function groupPhysicalStopsByDate(rows = []) {
  const sorted = [...rows].sort((a, b) => String(a.window_start || '99:99').localeCompare(String(b.window_start || '99:99')));
  const byDate = new Map();
  const seenByDate = new Map();
  for (const r of sorted) {
    const d = toDateStr(r.scheduled_date);
    if (!d) continue;
    const key = physicalStopKey(r);
    if (!seenByDate.has(d)) { seenByDate.set(d, new Set()); byDate.set(d, []); }
    if (seenByDate.get(d).has(key)) continue;
    seenByDate.get(d).add(key);
    const geo = resolveGeo(r);
    byDate.get(d).push({
      lat: geo ? geo.lat : null,
      lng: geo ? geo.lng : null,
      corridor: corridorForLocation({ zip: r.service_address_zip || r.customer_zip, lat: geo?.lat, lng: geo?.lng }),
    });
  }
  return byDate;
}

async function resolveParentLocation(conn, parent) {
  let enriched = parent;
  if (parent.customer_id && parent.customer_latitude == null) {
    const cust = await conn('customers').where({ id: parent.customer_id })
      .first('latitude', 'longitude', 'address_line1', 'address_line2', 'city', 'state', 'zip').catch(() => null);
    if (cust) {
      enriched = {
        ...parent,
        customer_latitude: cust.latitude, customer_longitude: cust.longitude,
        customer_address_line1: cust.address_line1, customer_address_line2: cust.address_line2,
        customer_city: cust.city, customer_state: cust.state, customer_zip: cust.zip,
      };
    }
  }
  return { point: resolveGeo(enriched), zip: enriched.service_address_zip || enriched.customer_zip || null };
}

function loadUpcomingHorizonStops(conn, { baseDate, horizonEnd, parentId, technicianId, excludeIds = [] }) {
  const q = excludeHeld(
    conn('scheduled_services as ss')
      .leftJoin('customers as c', 'c.id', 'ss.customer_id')
      .whereNull('c.deleted_at')
      .whereIn('ss.status', ['pending', 'confirmed'])
      .whereNotNull('ss.window_start')
      .whereRaw('(ss.reservation_expires_at IS NULL OR ss.reservation_expires_at > NOW())')
      .whereBetween('ss.scheduled_date', [shiftDateStr(baseDate, 1), horizonEnd]),
    'ss',
  );
  if (technicianId != null) {
    q.where(function techOrUnassigned() {
      this.where('ss.technician_id', technicianId).orWhereNull('ss.technician_id');
    });
  } else {
    q.whereNull('ss.technician_id');
  }
  if (parentId != null) {
    q.whereNot('ss.id', parentId).where(function excludeSeries() {
      this.whereNull('ss.recurring_parent_id').orWhereNot('ss.recurring_parent_id', parentId);
    });
  }
  if (excludeIds.length) q.whereNotIn('ss.id', excludeIds);
  return q.select(
    'ss.id', 'ss.scheduled_date', 'ss.window_start', 'ss.visit_id', 'ss.property_id', 'ss.customer_id',
    'ss.lat', 'ss.lng', 'ss.service_address_line1', 'ss.service_address_line2', 'ss.service_address_city',
    'ss.service_address_state', 'ss.service_address_zip',
    'c.latitude as customer_latitude', 'c.longitude as customer_longitude',
    'c.address_line1 as customer_address_line1', 'c.address_line2 as customer_address_line2',
    'c.city as customer_city', 'c.state as customer_state', 'c.zip as customer_zip',
  ).limit(5000).catch(() => null);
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
  let maxDate = shiftDateStr(baseDate, DEFAULTS.horizonDays);
  for (const anchor of candidates) {
    const projected = projectCycleDates(anchor, opts.pattern, opts);
    const last = projected[projected.length - 1];
    if (last && last > maxDate) maxDate = last;
  }
  return {
    baseDate,
    horizonEnd: maxDate,
    parentId: parent.id || null,
    technicianId: opts.technicianId ?? parent.technician_id ?? null,
    excludeIds: opts.excludeIds || [],
  };
}

async function evaluateBirthCorridorShadow(conn, parent, opts = {}) {
  if (recurringBirthCorridorMode() !== 'shadow') return { status: 'off' };
  const baseDate = parent ? toDateStr(parent.scheduled_date) : null;
  if (!conn || !baseDate || !opts.pattern || opts.pattern === LAWN_ROUNDS_9) return { status: 'skipped' };
  const { point, zip } = await resolveParentLocation(conn, parent);
  if (!point) return { status: 'missing_geo' };
  const candidates = buildOffsetAnchors(baseDate);
  const qOpts = buildHorizonQueryOpts(baseDate, parent, opts, candidates);
  const existingRows = await loadUpcomingHorizonStops(conn, qOpts);
  if (!existingRows) return { status: 'read_failed' };

  const ranked = scoreAnchorCandidates({
    point, zip, ...opts,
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
