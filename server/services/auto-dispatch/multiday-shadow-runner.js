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
const { yieldToLoop } = require('../../utils/yield-to-loop');
const { HQ, resolveGeo, driveMin } = require('./geo');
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
const { SHIFT } = require('../scheduling/policy');
const { canShareHour, packingPolicyForTech, sharedArrivalWindowsLive } = require('../scheduling/shared-arrival-windows');
const { planDay } = require('../day-replan/planner');
const { normalizeRampMinutes } = require('../scheduling/tech-ramp');
const { bookedVisitOrLiveHold } = require('../scheduling/reservation-occupancy');
const { loadTechStartPoints, homeFromMap } = require('../scheduling/tech-start-point');
const { applyAssignable, absentTechDays } = require('../technician-eligibility');
const { excludeHeld } = require('../visit-hold');
const { nearestZoneByCoords, zoneSlugOf } = require('../slot-zone');
const { readZoneRouteDays, routeDayRuleFor, zoneSlugsMatch } = require('../scheduling/zone-route-days');
const { describePicks } = require('./planner-picks');

const { DEFAULTS } = require('./multiday-group-solver');

const HORIZON_DAYS = 30;
const MAX_PLAN_ROUNDS = 8;
const LATEST_HOME_MIN = 20 * 60; // the van's day without set work hours (day-replan/route-check.js DISPATCH_DAY_END)
const UNPLACED_SLOT_MIN = 19 * 60; // a moved visit's hour before it has one: never the reason a day ends early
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
  const shiftStart = validShift ? sMin : SHIFT.startMinutes;
  const shiftEnd = validShift ? eMin : SHIFT.endMinutes;
  const dayEnd = validShift ? eMin : LATEST_HOME_MIN;
  const blocks = dayBlocks ? blocksForTechDate(dayBlocks, t.id, d) : [];
  const blockedMin = dayBlockedMinutes(blocks, shiftStart, dayEnd);
  const unavailable = !blackouts || !absentSet || !dayBlocks || blackouts.has(d) || absentSet.has(`${t.id}:${d}`);
  return {
    date: d, technicianId: String(t.id), weekday, shiftStartMin: shiftStart, shiftEndMin: shiftEnd, setHours: validShift,
    rampExtraMinutes: normalizeRampMinutes(t.ramp_extra_minutes),
    isBlackout: unavailable || blockedMin > 0 || blocks.some(hasBlockCoords),
    startPoint: (startPoints && homeFromMap(startPoints, t.id)) || HQ,
    routeZones: Object.keys(routeDays).filter((zoneSlug) => routeDayRuleFor(routeDays, { zoneSlug, date: d, technicianId: t.id })),
    maxWorkMin: Math.max(0, (dayEnd - shiftStart) - blockedMin),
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
    return flexTier.flexTierMoveWindow({ origDate: orig, anchorDate: anchor, today: todayEt, neighbors, radiusDays: flexTier.planMoveRule(row).radiusDays });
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
    bannedDates: [...(guards.recentLeftDates.get(String(row.id)) || [])], // never back to a day the night run took it off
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
    hasRows ? flexTier.loadSeriesNeighbors(conn, rows) : new Map(),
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

// One planner stop for the services done on one trip. A visit that changes day takes any hour; a visit the night run
// may not touch keeps its own.
function tripStop(rows, day, { movedIds, lockedIds }) {
  const head = withResolvedGeo(rows[0]);
  const start = hhmmMin(head.window_start);
  const isMoved = movedIds.has(String(head.id));
  const workMin = rows.reduce((sum, r) => sum + stopPlanningMinutes(r), 0) + (Number(day.rampExtraMinutes) || 0);
  const slotWidthMin = Math.max(60, ...rows.map((r) => (hhmmMin(r.window_end) ?? 0) - hhmmMin(r.window_start)));
  return {
    id: String(head.id), lat: Number(head.lat), lng: Number(head.lng), workMin, slotWidthMin,
    slotStartMin: isMoved ? UNPLACED_SLOT_MIN : start, movable: isMoved || !rows.some((r) => lockedIds.has(String(r.id))), pref: null,
    storedMin: Math.max(...rows.map((r) => Number(r.estimated_duration_minutes) || 0)),
    shareable: rows.every((r) => canShareHour({ ...r, slotWidthMin, workMin })),
  };
}

const round1 = (n) => Math.round(n * 10) / 10;

function groupRows(rows, keyOf) {
  const groups = new Map();
  for (const row of rows) groups.set(keyOf(row), [...(groups.get(keyOf(row)) || []), row]);
  return groups;
}

// A day's trips: the services done together at one home. Visits that stay are one trip only at the same booked hour (each
// hour may be promised), and a visit that joins the day is a trip of its own.
function tripsOf(rows, { movedIds }) {
  const keyOf = (r) => `${coVisitKeyOf(r) || r.id}|${movedIds.has(String(r.id)) ? 'joins' : r.window_start}`;
  return [...groupRows(rows, keyOf).values()];
}

function planHours(trips, day, sets) {
  const policy = packingPolicyForTech({ shift: day.setHours ? { startMin: day.shiftStartMin, endMin: day.shiftEndMin } : null });
  const live = sharedArrivalWindowsLive();
  return planDay({
    stops: trips.map((rows) => tripStop(rows, day, sets)), origin: day.startPoint || HQ, departureMin: day.shiftStartMin, legMin: driveMin,
    options: { firstHour: Math.ceil(day.shiftStartMin / 60), closeMin: day.shiftEndMin, closeByWork: day.setHours, maxPerHour: live ? policy.maxPerHour : 1, returnByMin: policy.returnByMin ?? LATEST_HOME_MIN },
  });
}

// Hours for one changed day, or the moved trip to keep off it: the first whose absence lets the day work, else all.
function planChangedDay(day, rows, sets) {
  const trips = tripsOf(rows, sets);
  const { best } = planHours(trips, day, sets);
  if (best) return { trips, best, rejected: [] };
  const moved = trips.filter((trip) => sets.movedIds.has(String(trip[0].id)));
  const spoiler = moved.length > 1 && moved.find((trip) => planHours(trips.filter((other) => other !== trip), day, sets).best);
  return { trips, best: null, rejected: spoiler ? [spoiler] : moved };
}

const bookedDayKey = (r) => `${toDateStr(r.scheduled_date)}|${r.technician_id ?? ''}`;
const dayMapOf = (snapshot) => new Map(snapshot.days.map((d) => [`${d.date}|${d.technicianId}`, d]));
const lockedIdsOf = (snapshot) => new Set(snapshot.stops.filter((s) => s.locked).map((s) => s.id));

function plannedRowsByDay(moves, snapshot) {
  const toKey = new Map(moves.map((m) => [String(m.serviceId), `${m.toDate}|${m.toTechId}`]));
  return groupRows(snapshot.rawRows, (r) => toKey.get(String(r.id)) || bookedDayKey(r));
}

/**
 * Checks every day a visit would join, hour by hour. `hours` maps a visit to its planned arrival hour (minutes);
 * `rejected` lists the visits that do not fit, with the day each must stay off.
 */
async function checkPlanHours(moves, snapshot) {
  const dayByKey = dayMapOf(snapshot);
  const sets = { movedIds: new Set(moves.map((m) => String(m.serviceId))), lockedIds: lockedIdsOf(snapshot) };
  const rowsByDay = plannedRowsByDay(moves, snapshot);
  const hours = new Map(); const rejected = [];
  for (const key of new Set(moves.map((m) => `${m.toDate}|${m.toTechId}`))) {
    const day = dayByKey.get(key);
    await yieldToLoop();
    const plan = planChangedDay(day, rowsByDay.get(key), sets);
    for (const row of plan.rejected.flat()) rejected.push({ id: String(row.id), date: day.date });
    const placed = plan.best ? plan.trips.flatMap((trip) => trip.map((row) => [String(row.id), plan.best.slots[String(trip[0].id)]])) : [];
    for (const [id, startMin] of placed) hours.set(id, startMin);
  }
  return { hours, rejected };
}

// Drive saved on the days the plan changes. Both sides are the best hours for that day's visits, locked ones at their own
// (a day no hours fit is read as booked), so a detour a locked hour already forces today is not charged to the plan.
async function savedAtHours(moves, snapshot) {
  const dayByKey = dayMapOf(snapshot);
  const lockedIds = lockedIdsOf(snapshot);
  const driveOn = (key, rowsByDay, movedIds) => {
    const day = dayByKey.get(key); const rows = rowsByDay.get(key);
    if (!rows) return 0;
    const { best, current } = planHours(tripsOf(rows, { movedIds }), day, { movedIds, lockedIds });
    return (best || current).driveMin;
  };
  const booked = groupRows(snapshot.rawRows, bookedDayKey);
  const planned = plannedRowsByDay(moves, snapshot);
  const movedIds = new Set(moves.map((m) => String(m.serviceId)));
  const changed = new Set(moves.flatMap((m) => [`${m.fromDate}|${m.fromTechId}`, `${m.toDate}|${m.toTechId}`]));
  let saved = 0;
  for (const key of changed) {
    await yieldToLoop();
    saved += driveOn(key, booked, new Set()) - driveOn(key, planned, movedIds);
  }
  return round1(saved);
}

function runSolverOffThread(payload) {
  const budgetMs = Number.isFinite(payload.options?.timeBudgetMs) ? payload.options.timeBudgetMs : DEFAULTS.timeBudgetMs;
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

// Search, check the hours, keep what did not fit off that day, and search again. A plan whose hours never work, or that
// saves less at those hours than its moves count for, is empty. A search that ran out of time before it read the schedule keeps its null saving.
async function planMonth(snapshot, options) {
  const banned = new Map();
  for (let rounds = 1; ; rounds += 1) {
    const stops = snapshot.stops.map((s) => ({ ...s, bannedDates: [...(s.bannedDates || []), ...(banned.get(s.id) || [])] }));
    const result = { ...(await runSolverOffThread({ stops, days: snapshot.days, todayEt: snapshot.todayEt, options })), rounds };
    if (!result.moves.length) return result;
    const { hours, rejected } = await checkPlanHours(result.moves, snapshot);
    const savedDriveMin = rejected.length ? 0 : await savedAtHours(result.moves, snapshot);
    if (savedDriveMin > result.movesCostMin) {
      const after = { ...result.after, totalDriveMin: round1(result.before.totalDriveMin - savedDriveMin) };
      return { ...result, savedDriveMin, after, moves: result.moves.map((m) => ({ ...m, startMin: hours.get(m.serviceId) })) };
    }
    if (!rejected.length || rounds === MAX_PLAN_ROUNDS) return { ...result, moves: [], savedDriveMin: 0, after: result.before, clearedLightDays: 0 };
    for (const { id, date } of rejected) banned.set(id, [...(banned.get(id) || []), date]);
  }
}

async function runMultidayShadowIfEnabled({ conn = db, now = new Date(), horizonDays = HORIZON_DAYS, solverOptions = {} } = {}) {
  const mode = autoDispatchMultidaySolverMode();
  if (mode === 'off') return { status: 'off' };
  const snapshot = await loadShadowSnapshot(conn, now, horizonDays);
  const result = await planMonth(snapshot, solverOptions);
  const moved = result.moves.map((m) => `${m.serviceId}:${m.fromDate}->${m.toDate}@${m.startMin}`).join(',');
  logger.info(
    `[multiday-solver] shadow mode=${mode} degraded=${snapshot.degraded} stops=${snapshot.stops.length} movable=${result.movableUnits} locked=${result.lockedUnits} `
    + `beforeMin=${result.before.totalDriveMin} afterMin=${result.after.totalDriveMin} savedMin=${result.savedDriveMin} `
    + `moves=${result.moves.length} rounds=${result.rounds} clearedLightDays=${result.clearedLightDays} ms=${result.elapsedMs}${moved ? ` picks=${moved}` : ''}`,
  );
  return { status: 'shadow', mode, degraded: snapshot.degraded, ...result, picks: describePicks(result.moves, snapshot) };
}

module.exports = { runMultidayShadowIfEnabled, loadShadowSnapshot, checkPlanHours, savedAtHours };
