'use strict';

/**
 * Read-only shadow runner for Waves' pure-Node Multi-Day Group Solver
 * (GATE_AUTO_DISPATCH_MULTIDAY_SOLVER = off | shadow; $0/mo, zero DB writes, zero comms).
 */
const path = require('path');
const { Worker } = require('worker_threads');
const db = require('../../models/db');
const logger = require('../logger');
const { autoDispatchMultidaySolverMode, zoneRouteDaysLive } = require('../../config/feature-gates');
const { etDateString, parseETDateTime } = require('../../utils/datetime-et');
const { dateOnlyWeekday } = require('../../utils/date-only');
const { toDateStr, shiftDateStr } = require('./dates');
const { HQ, resolveGeo } = require('./geo');
const { stopPlanningMinutes } = require('./route-model');
const { isEligibleForAutoDispatch, lapsedPlanKeys, planKey } = require('./eligibility');
const { clampHardDateBounds } = require('./placement-guards');
const { isPackageFollowupVisit } = require('./package-followup-guard');
const { getAutoDispatchConfig } = require('./config');
const routeTiers = require('./route-tiers');
const flexTier = require('./flex-tier');
const moveLimit = require('./move-limit');
const bounceGuard = require('./bounce-guard');
const { loadRunOffIds } = require('./reminder-off');
const { NIGHT_FREEZE_ANY_PROMISE } = require('./told-visits');
const { loadProofreaderHoldIds } = require('./proofreader-hold-lock');
const { loadManualSmsTimePromiseIds } = require('./manual-sms-lock');
const { isLawnCareService, blockedWeekdays } = require('./mowing-days');
const { normalizePreferences } = require('./preferences');
const { isAssessmentVisit } = require('../assessment-booking');
const { effectiveServiceAddress } = require('../stamped-address');
const { mergeEffectiveSecondary } = require('../property-preferences-store');
const { attachPropertySizing } = require('../property-sizing-sync');
const { getBlackoutDates } = require('../scheduling/blackout-dates');
const { loadDayBlocks, blocksForTechDate, hasBlockCoords } = require('../scheduling/day-blocks');
const { enumerateArrivalPlacements } = require('../scheduling/arrival-route');
const { normalizeRampMinutes } = require('../scheduling/tech-ramp');
const { bookedVisitOrLiveHold } = require('../scheduling/reservation-occupancy');
const { loadTechStartPoints, homeFromMap } = require('../scheduling/tech-start-point');
const { applyAssignable, absentTechDays } = require('../technician-eligibility');
const { excludeHeld } = require('../visit-hold');
const { nearestZoneByCoords, zoneSlugOf } = require('../slot-zone');
const { readZoneRouteDays, routeDayRuleFor, zoneSlugsMatch } = require('../scheduling/zone-route-days');
const { describePicks } = require('./planner-picks');

const HORIZON_DAYS = 30;
const FREEZE_MS_24H = flexTier.FLEX_TIER_FREEZE_HOURS_24H * 3600000;
const SOLVER_PATH = path.resolve(__dirname, 'multiday-group-solver.js');
const WORKER_SCRIPT = `
  const { workerData, parentPort } = require('worker_threads');
  const { solveMultiDaySchedule } = require(workerData.solverPath);
  parentPort.postMessage(solveMultiDaySchedule(workerData.payload));
`;

function hhmmMin(hhmm) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(hhmm || '').trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

function dayBlockedMinutes(blocks, shiftStart, shiftEnd) {
  return blocks.reduce((sum, b) => {
    const lo = Math.max(shiftStart, b.startMin);
    const hi = Math.min(shiftEnd, b.endMin);
    return sum + Math.max(0, hi - lo);
  }, 0);
}

function buildTechDayEntry(t, d, weekday, { blackouts, absentSet, startPoints, dayBlocks, routeDays }) {
  const sMin = hhmmMin(t.shift_start);
  const eMin = hhmmMin(t.shift_end);
  const validShift = sMin != null && eMin != null && eMin > sMin;
  const shiftStart = validShift ? sMin : 8 * 60;
  const shiftEnd = validShift ? eMin : 17 * 60;
  const blocks = dayBlocks ? blocksForTechDate(dayBlocks, t.id, d) : [];
  const blockedMin = dayBlockedMinutes(blocks, shiftStart, shiftEnd);
  const unavailable = !blackouts || !absentSet || !dayBlocks || blackouts.has(d) || absentSet.has(`${t.id}:${d}`);
  return {
    date: d, technicianId: String(t.id), weekday, shiftStartMin: shiftStart, shiftEndMin: shiftEnd,
    rampExtraMinutes: normalizeRampMinutes(t.ramp_extra_minutes),
    isBlackout: unavailable || blockedMin > 0 || blocks.some(hasBlockCoords),
    startPoint: (startPoints && homeFromMap(startPoints, t.id)) || HQ,
    routeZones: Object.keys(routeDays).filter((zoneSlug) => routeDayRuleFor(routeDays, { zoneSlug, date: d, technicianId: t.id })),
    maxWorkMin: Math.max(0, (shiftEnd - shiftStart) - blockedMin),
  };
}

function buildTechDays(techs, ctx) {
  const days = [];
  for (const d of ctx.dateRange) {
    const weekday = dateOnlyWeekday(d);
    for (const t of techs) days.push(buildTechDayEntry(t, d, weekday, ctx));
  }
  return days;
}

function lookupSeriesNeighbors(row, neighborMap) {
  if (!flexTier.seriesKeyOf(row)) return { ok: true, neighbors: null };
  if (!neighborMap) return { ok: false, neighbors: null };
  if (neighborMap.has(row.id)) return { ok: true, neighbors: neighborMap.get(row.id) };
  if (neighborMap.has(String(row.id))) return { ok: true, neighbors: neighborMap.get(String(row.id)) };
  return { ok: false, neighbors: null };
}

function effectiveFloorDate(todayEt, config) {
  const legacyDays = config.guardMode === 'legacy' ? config.lockWindowDays + 1 : 0;
  return shiftDateStr(todayEt, Math.max(routeTiers.MIN_DESTINATION_DAYS_OUT, legacyDays));
}

function rawWindowForMode(row, { orig, anchor, todayEt, neighbors, config }) {
  if (config.guardMode === 'flex') {
    return flexTier.flexTierMoveWindow({ origDate: orig, anchorDate: anchor, today: todayEt, neighbors, radiusDays: flexTier.flexRadiusDaysFor(row) });
  }
  if (config.guardMode === 'tiers') {
    const daysOut = routeTiers.daysBetween(todayEt, orig);
    const radius = daysOut != null ? routeTiers.tierRadiusForDaysOut(daysOut) : 0;
    return radius > 0 ? routeTiers.tierMoveWindow({ origDate: orig, anchorDate: anchor, today: todayEt, radius }) : null;
  }
  const tol = config.dateToleranceDays || 7;
  return { dateFrom: shiftDateStr(orig, -tol), dateTo: shiftDateStr(orig, tol) };
}

function clampDayMoveSpan(row, win, orig, floor) {
  if (!win || !win.dateFrom || !win.dateTo) return null;
  if (win.dateFrom === orig && win.dateTo === orig) return null;
  const clamped = clampHardDateBounds(row, win.dayMoveFrom || win.dateFrom, win.dayMoveTo || win.dateTo);
  const minDate = clamped.dateFrom > floor ? clamped.dateFrom : floor;
  return clamped.dateTo && minDate <= clamped.dateTo ? { minDate, maxDate: clamped.dateTo } : null;
}

function buildBounds(row, { anchorMap, neighborMap, todayEt, config }) {
  const anchor = routeTiers.resolveAnchor(row, anchorMap);
  const orig = toDateStr(row.scheduled_date);
  const { ok, neighbors } = lookupSeriesNeighbors(row, neighborMap);
  if (!anchor || !orig || !ok) return null;
  const win = rawWindowForMode(row, { orig, anchor, todayEt, neighbors, config });
  return clampDayMoveSpan(row, win, orig, effectiveFloorDate(todayEt, config));
}

function withinOwnFreeze(row, nowDate) {
  const dateStr = toDateStr(row.scheduled_date);
  const start = row.window_start ? String(row.window_start).slice(0, 5) : null;
  if (!dateStr || !start) return true;
  const at = parseETDateTime(`${dateStr}T${start}`);
  return Number.isNaN(at.getTime()) || (at.getTime() - nowDate.getTime()) <= FREEZE_MS_24H;
}

function rowBaseLocked(row, guards) {
  if (row.auto_dispatch_locked || row.auto_dispatch_excluded || row.customer_asked_time) return true;
  if (row.customer_pick_by && new Date(row.customer_pick_by).getTime() > guards.nowDate.getTime()) return true;
  if (isAssessmentVisit(row) || isPackageFollowupVisit(row) || withinOwnFreeze(row, guards.nowDate)) return true;
  return !isEligibleForAutoDispatch(row, {
    today: guards.todayEt,
    lockWindowDays: guards.config.lockWindowDays,
    lockBoundary: shiftDateStr(guards.todayEt, guards.config.lockWindowDays),
    flexTier: { enabled: guards.config.flexTierEnabled === true },
    routeTiers: { enabled: guards.config.routeTiersEnabled === true, today: guards.todayEt },
  }).eligible;
}

function isRowLocked(row, guards, bounds) {
  if (guards.degraded || !bounds || rowBaseLocked(row, guards)) return true;
  const id = String(row.id);
  const lockedSets = [guards.frozenIds, guards.reminderOffIds, guards.proofreaderIds, guards.manualSmsIds];
  return guards.lapsedPlans.has(planKey(row))
    || (guards.recentLeftDates.get(id)?.size > 0)
    || moveLimit.atLimit(guards.moveCounts, row.id, guards.config)
    || lockedSets.some((s) => s.has(id));
}

function stopPrefConstraints(row, guards) {
  const primary = guards.prefByCust.get(String(row.customer_id)) || null;
  const override = row.property_id != null ? guards.overrideByProp.get(String(row.property_id)) : null;
  const prefRow = override ? mergeEffectiveSecondary(primary, override, row.customer_id) : primary;
  if (!prefRow) return { hasTimePref: false, skipWeekends: row.skip_weekends === true, blockedWeekdays: [], allowedWeekdays: null, blackoutStart: null, blackoutEnd: null };
  const norm = normalizePreferences(prefRow, row.service_type);
  const blocked = isLawnCareService(row.service_type) && prefRow.mowing_days
    ? [...blockedWeekdays(prefRow.mowing_days, norm.preferred_day_indexes)] : [];
  return {
    hasTimePref: norm.preferred_time_window != null,
    // The weekend day the customer picked wins (candidate-slots.js skipsWeekendDay); allowedWeekdays keeps it to that day.
    skipWeekends: row.skip_weekends === true && !norm.preferred_day_indexes.some((day) => day === 0 || day === 6),
    blockedWeekdays: blocked,
    allowedWeekdays: norm.preferred_day_indexes.length ? norm.preferred_day_indexes : null,
    blackoutStart: norm.blackout ? norm.blackout.start : null,
    blackoutEnd: norm.blackout ? norm.blackout.end : null,
  };
}

function homeKeyOf(row) {
  if (row.customer_id == null) return null;
  if (row.property_id != null) return `p:${row.customer_id}:${row.property_id}`;
  const eff = effectiveServiceAddress(row, {
    address_line1: row.customer_address_line1, address_line2: row.customer_address_line2,
    city: row.customer_city, state: row.customer_state, zip: row.customer_zip,
  });
  const addr = [eff.line1, eff.line2, eff.zip].map((s) => String(s || '').trim().toLowerCase()).join('|');
  return eff.line1 ? `a:${row.customer_id}:${addr}` : null;
}
const coVisitKeyOf = (row) => (row.visit_id != null ? `v:${row.visit_id}` : homeKeyOf(row));

// The configured route-day zone this stop belongs to, or null.
function routeZoneOf(geo, { zones, routeDays }) {
  const zoneSlug = geo && zoneSlugOf(nearestZoneByCoords(zones, geo.lat, geo.lng));
  if (!zoneSlug) return null;
  return Object.keys(routeDays).find((key) => zoneSlugsMatch(zoneSlug, key)) || null;
}

function toSolverStop(row, guards) {
  const serviceDate = toDateStr(row.scheduled_date);
  if (!serviceDate) return null;
  const geo = resolveGeo(row);
  const bounds = buildBounds(row, guards);
  const unassigned = row.technician_id == null;
  const { hasTimePref, ...prefFields } = stopPrefConstraints(row, guards);
  const rampExtra = unassigned ? 0 : (guards.rampByTech.get(String(row.technician_id)) || 0);
  return {
    id: String(row.id), serviceDate, technicianId: unassigned ? null : String(row.technician_id),
    seriesKey: flexTier.seriesKeyOf(row), lat: geo ? geo.lat : null, lng: geo ? geo.lng : null,
    durationMin: stopPlanningMinutes(row) + rampExtra,
    locked: !geo || unassigned || hasTimePref || isRowLocked(row, guards, bounds),
    minDate: bounds?.minDate || serviceDate, maxDate: bounds?.maxDate || serviceDate,
    coVisitKey: coVisitKeyOf(row), customerId: row.customer_id, propertyId: row.property_id, homeKey: homeKeyOf(row), routeZone: routeZoneOf(geo, guards), ...prefFields,
  };
}

async function loadPerDateLocks(conn, rows, nowDate) {
  const byDate = new Map();
  for (const r of rows) {
    const d = toDateStr(r.scheduled_date);
    if (!byDate.has(d)) byDate.set(d, []);
    byDate.get(d).push(r);
  }
  const proofreaderIds = new Set(); const manualSmsIds = new Set(); let failed = false;
  for (const [d, list] of byDate.entries()) {
    const [held, smsLocked] = await Promise.all([
      loadProofreaderHoldIds(conn, list, d, { throwOnError: true }).catch(() => { failed = true; return new Set(list.map((r) => r.id)); }),
      loadManualSmsTimePromiseIds(conn, list, d, nowDate, { throwOnError: true }).catch(() => { failed = true; return new Set(list.map((r) => r.id)); }),
    ]);
    for (const id of held) proofreaderIds.add(String(id));
    for (const id of smsLocked) manualSmsIds.add(String(id));
  }
  return { failed, proofreaderIds, manualSmsIds };
}

async function loadEffectivePrefMaps(conn, rows) {
  const custIds = [...new Set(rows.map((r) => r.customer_id).filter(Boolean))];
  const propIds = [...new Set(rows.map((r) => r.property_id).filter(Boolean))];
  if (!custIds.length) return { failed: false, prefByCust: new Map(), overrideByProp: new Map() };
  try {
    const [primaryRows, overrideRows] = await Promise.all([
      conn('property_preferences').whereIn('customer_id', custIds)
        .select('customer_id', 'preferred_day', 'preferred_time', 'mowing_days', 'blackout_start', 'blackout_end', 'contact_preference'),
      propIds.length
        ? conn('property_preference_overrides').whereIn('property_id', propIds).select('property_id', 'customer_id', 'overrides', 'updated_at')
        : [],
    ]);
    return {
      failed: false,
      prefByCust: new Map((primaryRows || []).map((p) => [String(p.customer_id), p])),
      overrideByProp: new Map((overrideRows || []).map((o) => [String(o.property_id), o])),
    };
  } catch {
    return { failed: true, prefByCust: new Map(), overrideByProp: new Map() };
  }
}

async function loadShadowGuards(conn, rows, nowDate, todayEt, calendarFailed) {
  const ids = rows.map((r) => r.id);
  const config = getAutoDispatchConfig();
  const hasRows = ids.length > 0;
  const [freeze, anchorMap, neighborMap, reminderOffIds, prefs, perDateLocks, lapsedPlans, moveCounts, recentLeftDates] = await Promise.all([
    hasRows ? routeTiers.loadReminderFreeze(conn, ids, nowDate, flexTier.FLEX_TIER_FREEZE_HOURS_24H, { lock24h: true, toldLock: true, anyPromise: NIGHT_FREEZE_ANY_PROMISE }) : { frozen: new Set(), failed: false },
    hasRows ? routeTiers.loadAnchorMap(conn, ids) : new Map(),
    hasRows ? flexTier.loadSeriesNeighbors(conn, rows, { withRadius: true }) : new Map(),
    hasRows ? loadRunOffIds(conn, rows) : new Set(),
    loadEffectivePrefMaps(conn, rows),
    loadPerDateLocks(conn, rows, nowDate),
    hasRows ? lapsedPlanKeys(rows, conn, { strict: true }).catch(() => null) : new Set(),
    hasRows ? moveLimit.loadMoveCounts(conn, ids, config) : new Map(),
    hasRows ? bounceGuard.loadRecentLeftDates(conn, ids, nowDate, config) : new Map(),
  ]);
  const failed = [
    calendarFailed, freeze?.failed, anchorMap === null, neighborMap === null, reminderOffIds === null,
    prefs.failed, perDateLocks.failed, lapsedPlans === null, moveCounts === null, recentLeftDates === null,
  ];
  return {
    todayEt, nowDate, config, degraded: failed.some(Boolean),
    frozenIds: new Set([...(freeze?.frozen || [])].map(String)),
    reminderOffIds: new Set([...(reminderOffIds || [])].map(String)),
    lapsedPlans: lapsedPlans || new Set(), moveCounts, recentLeftDates: recentLeftDates || new Map(),
    ...perDateLocks, anchorMap, neighborMap, prefByCust: prefs.prefByCust, overrideByProp: prefs.overrideByProp,
  };
}

// The far zones with their own route days (GATE_ZONE_ROUTE_DAYS): none when the switch is off.
async function loadRouteZones(conn) {
  if (!zoneRouteDaysLive()) return { zones: [], routeDays: {} };
  const [zones, routeDays] = await Promise.all([conn('service_zones').select('zone_name', 'center_lat', 'center_lng'), readZoneRouteDays(conn, { strict: true })]);
  return { zones, routeDays };
}

async function loadShadowSnapshot(conn, nowDate, horizonDays = HORIZON_DAYS) {
  const todayEt = etDateString(nowDate);
  const startDate = shiftDateStr(todayEt, 1);
  const endDate = shiftDateStr(todayEt, horizonDays);
  const dateRange = [];
  for (let d = startDate; d <= endDate; d = shiftDateStr(d, 1)) dateRange.push(d);
  const [rows, techs, blackouts, routeZones] = await Promise.all([
    excludeHeld(
      conn('scheduled_services')
        .leftJoin('customers as c', 'c.id', 'scheduled_services.customer_id')
        .leftJoin('services as svc', 'svc.id', 'scheduled_services.service_id')
        .whereNull('c.deleted_at').whereIn('scheduled_services.status', ['pending', 'confirmed'])
        .whereNotNull('scheduled_services.window_start').where(bookedVisitOrLiveHold)
        .whereBetween('scheduled_services.scheduled_date', [startDate, endDate]),
      'scheduled_services',
    ).select(
      'scheduled_services.*', 'svc.service_key as catalog_service_key', 'svc.name as catalog_service_name',
      'c.first_name', 'c.last_name', 'c.active as customer_active', 'c.latitude as customer_latitude', 'c.longitude as customer_longitude',
      'c.address_line1 as customer_address_line1', 'c.address_line2 as customer_address_line2',
      'c.city as customer_city', 'c.state as customer_state', 'c.zip as customer_zip',
    ).limit(5000),
    applyAssignable(conn('technicians')).select('id', 'name', 'shift_start', 'shift_end', 'work_days', 'ramp_extra_minutes'),
    getBlackoutDates(startDate, endDate, conn, { strict: true }).catch(() => null),
    loadRouteZones(conn).catch(() => null),
  ]);
  await attachPropertySizing(conn, rows);
  const techIds = techs.map((t) => t.id);
  const rampByTech = new Map(techs.map((t) => [String(t.id), normalizeRampMinutes(t.ramp_extra_minutes)]));
  const [startPoints, absentSet, dayBlocks] = await Promise.all([
    loadTechStartPoints(conn, techIds).catch(() => null),
    absentTechDays(conn, { dateFrom: startDate, dateTo: endDate, technicianIds: techIds }).catch(() => null),
    loadDayBlocks(conn, { dates: dateRange, technicianIds: techIds }).catch(() => null),
  ]);
  const calendarFailed = blackouts === null || absentSet === null || startPoints === null || dayBlocks === null || routeZones === null;
  const { zones, routeDays } = routeZones || { zones: [], routeDays: {} };
  const guards = { ...(await loadShadowGuards(conn, rows, nowDate, todayEt, calendarFailed)), rampByTech, zones, routeDays };
  return {
    todayEt, degraded: guards.degraded, rawRows: rows, dayBlocks,
    days: buildTechDays(techs, { dateRange, blackouts, absentSet, startPoints, dayBlocks, routeDays }),
    stops: rows.map((r) => toSolverStop(r, guards)).filter(Boolean),
  };
}

function withResolvedGeo(row) {
  const g = resolveGeo(row);
  return g ? { ...row, lat: g.lat, lng: g.lng } : row;
}

function checkDayHourlyPlacements(dayMoves, day, dayRows, blocks, rowById, now) {
  const rejected = []; const units = new Map();
  for (const m of dayMoves) {
    const r = rowById.get(String(m.serviceId));
    if (!r) { rejected.push(String(m.serviceId)); continue; }
    const k = coVisitKeyOf(r) || String(r.id);
    if (!units.has(k)) units.set(k, []);
    units.get(k).push(r);
  }
  const simRows = dayRows.map((r) => ({ ...withResolvedGeo(r), technician_id: day.technicianId }));
  const shiftStart = day.shiftStartMin ?? 8 * 60;
  const shiftEnd = day.shiftEndMin ?? 17 * 60;
  const rampExtra = Number(day.rampExtraMinutes) || 0;
  for (const unitRows of units.values()) {
    const head = withResolvedGeo(unitRows[0]);
    const dur = unitRows.reduce((s, r) => s + stopPlanningMinutes(r), 0);
    const target = { ...head, technician_id: day.technicianId, visit_id: null, estimated_duration_minutes: dur, planning_exempt: true };
    const ctx = {
      target, rows: simRows, date: day.date, now, grouped: false, activeTarget: false, activeStop: null,
      prospective: true, insertTarget: true, placedAt: null, routeOrderPinned: false,
      blocks, home: day.startPoint || HQ, preserveCapacity: true, planningMinutes: false, rampExtraMinutes: rampExtra,
    };
    const { placements } = enumerateArrivalPlacements(ctx, {
      durationMinutes: dur, earliestStartMin: shiftStart, departureMin: shiftStart,
      latestServiceEndMin: shiftEnd, shiftEndMin: shiftEnd, dayEndMin: Math.max(shiftEnd, 18 * 60),
    });
    if (!placements.length) { unitRows.forEach((r) => rejected.push(String(r.id))); continue; }
    simRows.push({
      ...head, id: `shadow:${head.id}`, visit_id: null, scheduled_date: day.date, technician_id: day.technicianId,
      window_start: placements[0].windowStart, window_end: placements[0].windowEnd,
      estimated_duration_minutes: dur, planning_exempt: true, route_order: null,
    });
  }
  return rejected;
}

function findHourlyInfeasibleIds(moves, snapshot, now) {
  if (!moves || !moves.length) return new Set();
  const rowById = new Map((snapshot.rawRows || []).map((r) => [String(r.id), r]));
  const dayByKey = new Map((snapshot.days || []).map((d) => [`${d.date}|${d.technicianId}`, d]));
  const movedIds = new Set(moves.map((m) => String(m.serviceId)));
  const byDest = new Map();
  for (const m of moves) {
    const k = `${m.toDate}|${m.toTechId}`;
    if (!byDest.has(k)) byDest.set(k, []);
    byDest.get(k).push(m);
  }
  const rejected = new Set();
  for (const [k, dayMoves] of byDest.entries()) {
    const day = dayByKey.get(k);
    if (!day) { dayMoves.forEach((m) => rejected.add(String(m.serviceId))); continue; }
    const dayRows = (snapshot.rawRows || []).filter((r) => toDateStr(r.scheduled_date) === day.date
      && String(r.technician_id ?? '') === day.technicianId && !movedIds.has(String(r.id)));
    const blocks = snapshot.dayBlocks ? blocksForTechDate(snapshot.dayBlocks, day.technicianId, day.date) : [];
    for (const id of checkDayHourlyPlacements(dayMoves, day, dayRows, blocks, rowById, now)) rejected.add(id);
  }
  return rejected;
}

function runSolverOffThread(payload) {
  const budgetMs = Number.isFinite(payload.options?.timeBudgetMs) ? payload.options.timeBudgetMs : 4000;
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER_SCRIPT, { eval: true, workerData: { solverPath: SOLVER_PATH, payload } });
    let settled = false;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.terminate().catch(() => {}).finally(() => fn(val));
    };
    const timer = setTimeout(() => finish(reject, new Error('multiday solver worker timed out')), Math.max(500, budgetMs + 2000));
    worker.once('message', (res) => finish(resolve, res));
    worker.once('error', (err) => finish(reject, err));
    worker.once('exit', (code) => { if (!settled) finish(reject, new Error(`multiday solver worker exited with code ${code}`)); });
  });
}

async function runMultidayShadowIfEnabled({ conn = db, now = new Date(), horizonDays = HORIZON_DAYS, solverOptions = {} } = {}) {
  const mode = autoDispatchMultidaySolverMode();
  if (mode === 'off') return { status: 'off' };
  const snapshot = await loadShadowSnapshot(conn, now, horizonDays);
  let result = await runSolverOffThread({ stops: snapshot.stops, days: snapshot.days, todayEt: snapshot.todayEt, options: solverOptions });
  const badIds = findHourlyInfeasibleIds(result.moves, snapshot, now);
  if (badIds.size > 0) {
    const tighter = snapshot.stops.map((s) => (badIds.has(s.id) ? { ...s, locked: true } : s));
    result = await runSolverOffThread({ stops: tighter, days: snapshot.days, todayEt: snapshot.todayEt, options: solverOptions });
    if (findHourlyInfeasibleIds(result.moves, snapshot, now).size > 0) {
      result = { ...result, moves: [], operations: [], savedDriveMin: 0, after: result.before, clearedLightDays: 0 };
    }
  }
  const swaps = result.operations.filter((o) => o.type === 'exchange').length;
  const moved = result.moves.map((m) => `${m.serviceId}:${m.fromDate}->${m.toDate}`).join(',');
  logger.info(
    `[multiday-solver] shadow mode=${mode} degraded=${snapshot.degraded} stops=${snapshot.stops.length} movable=${result.movableUnits} locked=${result.lockedUnits} `
    + `beforeMin=${result.before.totalDriveMin} afterMin=${result.after.totalDriveMin} savedMin=${result.savedDriveMin} `
    + `moves=${result.moves.length} swaps=${swaps} clearedLightDays=${result.clearedLightDays} ms=${result.elapsedMs}${moved ? ` picks=${moved}` : ''}`,
  );
  return { status: 'shadow', mode, degraded: snapshot.degraded, ...result, picks: describePicks(result.moves, snapshot) };
}

module.exports = { runMultidayShadowIfEnabled, loadShadowSnapshot, findHourlyInfeasibleIds };
