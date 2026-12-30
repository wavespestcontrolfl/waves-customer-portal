'use strict';
// Pure-Node in-house Multi-Day Group Route Solver ($0/mo, zero DB/IO, zero comms).
// Coordinates 4 multi-day passes: light_day_clear, cluster_group_move, 2-day exchange, relocate.
const { HQ, driveMin, haversine } = require('./geo');
const { stopPlanningMinutes } = require('./route-model');
const { hasUsableCoords } = require('../scheduling/shared-arrival-windows');
const { toDateStr, shiftDateStr } = require('./dates');
const { dateOnlyWeekday, validDateOnly } = require('../../utils/date-only');
const { MIN_DESTINATION_DAYS_OUT, daysBetween } = require('./route-tiers');

const DEFAULTS = Object.freeze({
  minDestDaysOut: MIN_DESTINATION_DAYS_OUT, maxStopsSoftCap: 10, reserveMinDaysOut: 15, reserveCap: 9,
  defaultMaxWorkMin: 540, minMoveSavingMin: 6, clusterMaxMiles: 4, sameHomeMiles: 0.1, maxIterations: 120, timeBudgetMs: 4000, allowCrossTech: false,
});

const dayKey = (date, techId) => `${toDateStr(date)}|${techId == null ? '' : String(techId)}`;
const round1 = (n) => Math.round((Number(n) || 0) * 10) / 10;

function buildDistTable(points, deadline) {
  const n = points.length;
  const table = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    if (Date.now() >= deadline) return null;
    for (let j = i + 1; j < n; j++) {
      const m = driveMin(points[i], points[j]);
      table[i * n + j] = m; table[j * n + i] = m;
    }
  }
  return { n, leg: (a, b) => table[a * n + b] };
}
function routeDriveMinutes(units, startIdx, dist) {
  if (!units.length) return 0;
  let total = dist.leg(startIdx, units[0].ptIdx);
  for (let i = 1; i < units.length; i++) total += dist.leg(units[i - 1].ptIdx, units[i].ptIdx);
  return total + dist.leg(units[units.length - 1].ptIdx, startIdx);
}
function bestTwoOptSwap(order, bestDrive, startIdx, dist, deadline) {
  for (let i = 0; i < order.length - 1; i++) {
    if (deadline != null && Date.now() >= deadline) return { timedOut: true };
    for (let j = i + 1; j < order.length; j++) {
      const next = [...order.slice(0, i), ...order.slice(i, j + 1).reverse(), ...order.slice(j + 1)];
      const d = routeDriveMinutes(next, startIdx, dist);
      if (d + 0.01 < bestDrive) return { order: next, driveMin: d };
    }
  }
  return null;
}
function evaluateDayUnits(units, startIdx, dist, deadline) {
  const workMin = units.reduce((sum, u) => sum + u.workMin, 0);
  if (!units.length) return { driveMin: 0, workMin: 0, order: [] };
  if (units.length === 1) return { driveMin: 2 * dist.leg(startIdx, units[0].ptIdx), workMin, order: units };
  const remaining = [...units]; const order = []; let cursorIdx = startIdx;
  while (remaining.length) {
    if (deadline != null && Date.now() >= deadline) return null;
    let bestIdx = 0; let bestLeg = Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const leg = dist.leg(cursorIdx, remaining[i].ptIdx);
      if (leg < bestLeg) { bestLeg = leg; bestIdx = i; }
    }
    const picked = remaining.splice(bestIdx, 1)[0];
    order.push(picked); cursorIdx = picked.ptIdx;
  }
  let best = { order, driveMin: routeDriveMinutes(order, startIdx, dist) };
  for (let pass = 0; pass < 12; pass++) {
    const improved = bestTwoOptSwap(best.order, best.driveMin, startIdx, dist, deadline);
    if (!improved) break;
    if (improved.timedOut) return null;
    best = improved;
  }
  return { driveMin: best.driveMin, workMin, order: best.order };
}
function intersectAllowedWeekdays(members) {
  let allowed = null;
  for (const m of members) {
    if (!Array.isArray(m.allowedWeekdays) || !m.allowedWeekdays.length) continue;
    const set = new Set(m.allowedWeekdays.map(Number));
    allowed = allowed ? new Set([...allowed].filter((d) => set.has(d))) : set;
  }
  return allowed;
}
function buildUnits(stops = []) {
  const grouped = new Map();
  for (const s of stops) {
    const date = toDateStr(s.serviceDate);
    if (!date) continue;
    const key = s.coVisitKey ? `covisit|${date}|${s.technicianId || ''}|${s.coVisitKey}` : `stop|${String(s.id)}`;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push({ ...s, serviceDate: date });
  }
  return [...grouped.entries()].map(([key, members]) => {
    const first = members[0];
    const geoMember = members.find(hasUsableCoords);
    const missingGeo = members.some((m) => !hasUsableCoords(m));
    const minDates = members.map((m) => toDateStr(m.minDate) || first.serviceDate).sort();
    const maxDates = members.map((m) => toDateStr(m.maxDate) || first.serviceDate).sort();
    const blackouts = members.filter((m) => m.blackoutStart && m.blackoutEnd)
      .map((m) => ({ start: toDateStr(m.blackoutStart), end: toDateStr(m.blackoutEnd) }));
    return {
      key, ids: members.map((m) => String(m.id)),
      seriesKeys: [...new Set(members.map((m) => m.seriesKey).filter(Boolean).map(String))],
      customerId: first.customerId == null ? '' : String(first.customerId), propertyId: first.propertyId == null ? '' : String(first.propertyId), homeKey: first.homeKey || null, routeZone: first.routeZone || null,
      origDate: first.serviceDate, curDate: first.serviceDate,
      origTechId: first.technicianId == null ? '' : String(first.technicianId),
      lat: geoMember ? Number(geoMember.lat) : HQ.lat, lng: geoMember ? Number(geoMember.lng) : HQ.lng,
      workMin: members.reduce((sum, m) => sum + (Number.isFinite(Number(m.durationMin)) && Number(m.durationMin) > 0 ? Number(m.durationMin) : stopPlanningMinutes(m)), 0),
      locked: missingGeo || members.some((m) => m.locked === true), missingGeo,
      minDate: minDates[minDates.length - 1], maxDate: maxDates[0],
      skipWeekends: members.some((m) => m.skipWeekends === true),
      blockedWeekdays: new Set(members.flatMap((m) => (m.blockedWeekdays || []).map(Number))),
      allowedWeekdays: intersectAllowedWeekdays(members), blackouts,
    };
  });
}

function dateAllowedByPrefs(unit, day) {
  if (unit.skipWeekends && (day.weekday === 0 || day.weekday === 6)) return false;
  if (day.isSunday) return false;
  if (unit.blockedWeekdays.has(day.weekday)) return false;
  if (unit.allowedWeekdays && !unit.allowedWeekdays.has(day.weekday)) return false;
  return !unit.blackouts.some((b) => day.date >= b.start && day.date <= b.end);
}
// A far zone's route day (Fridays for Venice / North Port) takes only that zone's visits, and its visits stay on one.
function zoneDayAllowed(unit, day) {
  if (day.routeZones.length) return day.routeZones.includes(unit.routeZone);
  return !unit.onRouteDay;
}
function unitAllowedOnDay(unit, day, floorDate, opts) {
  if (unit.locked || day.isBlackout || day.frozenGeo) return false;
  if (day.technicianId === '' && unit.origTechId !== '') return false;
  if (!opts.allowCrossTech && day.technicianId !== unit.origTechId) return false;
  if (day.date < floorDate || day.date < unit.minDate || day.date > unit.maxDate) return false;
  return zoneDayAllowed(unit, day) && dateAllowedByPrefs(unit, day);
}
// Two known properties are one home only when they are the same property; else the address, or a spot this close, decides.
function isSameHome(a, b, maxMiles) {
  if (a.propertyId && b.propertyId) return a.propertyId === b.propertyId;
  return (a.homeKey != null && a.homeKey === b.homeKey) || haversine(a.lat, a.lng, b.lat, b.lng) <= maxMiles;
}
// Never two services at one home on the same day (owner 2026-12-30). Two that already share a day may move together.
function sameHomeConflict(unit, nextDate, state, overrides) {
  return (state.customerMap.get(unit.customerId) || []).some((other) => other.key !== unit.key
    && other.origDate !== unit.origDate
    && (overrides.get(other.key) || other.curDate) === nextDate
    && isSameHome(unit, other, state.sameHomeMiles));
}
function siblingConflict(unit, nextDate, siblings, overrides) {
  for (const sib of siblings) {
    if (sib.key === unit.key) continue;
    const sibDate = overrides.get(sib.key) || sib.curDate;
    if (sibDate === nextDate) return true;
    if (sib.origDate < unit.origDate && sibDate >= nextDate) return true;
    if (sib.origDate > unit.origDate && sibDate <= nextDate) return true;
  }
  return false;
}
function placementValid(state, assignments) {
  const overrides = new Map(assignments.map(([u, date]) => [u.key, date]));
  for (const [unit, nextDate] of assignments) {
    if (sameHomeConflict(unit, nextDate, state, overrides)) return false;
    for (const sk of unit.seriesKeys) {
      if (siblingConflict(unit, nextDate, state.seriesMap.get(sk) || [], overrides)) return false;
    }
  }
  return true;
}
function dayAcceptsUnits(day, nextUnits, dist, deadline) {
  if (nextUnits.length > day.effectiveCap) return null;
  const evald = evaluateDayUnits(nextUnits, day.startIdx, dist, deadline);
  return evald && evald.driveMin + evald.workMin <= day.maxWorkMin ? evald : null;
}
function toDayRecord(raw, todayEt, opts, addPoint) {
  const date = toDateStr(raw.date);
  if (!validDateOnly(date)) return null;
  const weekday = dateOnlyWeekday(date);
  const baseCap = Number.isFinite(raw.maxStops) ? raw.maxStops : opts.maxStopsSoftCap;
  const lead = daysBetween(todayEt, date);
  const startPt = raw.startPoint == null ? HQ : (hasUsableCoords(raw.startPoint) ? raw.startPoint : null);
  return {
    key: dayKey(date, raw.technicianId), date,
    technicianId: raw.technicianId == null ? '' : String(raw.technicianId),
    weekday, isSunday: weekday === 0, isBlackout: raw.isBlackout === true, routeZones: raw.routeZones || [], frozenGeo: startPt === null,
    startIdx: addPoint(startPt || HQ),
    maxWorkMin: Number.isFinite(raw.maxWorkMin) ? raw.maxWorkMin : opts.defaultMaxWorkMin,
    effectiveCap: lead != null && lead >= opts.reserveMinDaysOut ? Math.min(baseCap, opts.reserveCap) : baseCap,
    units: [], evald: { driveMin: 0, workMin: 0, order: [] },
  };
}

function registerUnits(units, dayMap, addPoint) {
  const seriesMap = new Map(); const customerMap = new Map();
  const freezeDates = new Set();
  for (const u of units) {
    u.ptIdx = addPoint(u);
    const d = dayMap.get(dayKey(u.origDate, u.origTechId));
    u.onRouteDay = d != null && u.routeZone != null && d.routeZones.includes(u.routeZone);
    if (u.customerId) customerMap.set(u.customerId, [...(customerMap.get(u.customerId) || []), u]);
    if (d) { d.units.push(u); if (u.missingGeo) d.frozenGeo = true; }
    if (u.origTechId === '') freezeDates.add(u.origDate);
    for (const sk of u.seriesKeys) { if (!seriesMap.has(sk)) seriesMap.set(sk, []); seriesMap.get(sk).push(u); }
  }
  for (const d of dayMap.values()) { if (freezeDates.has(d.date)) d.frozenGeo = true; }
  return { seriesMap, customerMap };
}
function buildState(units, days, todayEt, opts, deadline) {
  const minDestDays = Number.isInteger(opts.minDestDaysOut) ? Math.max(MIN_DESTINATION_DAYS_OUT, opts.minDestDaysOut) : MIN_DESTINATION_DAYS_OUT;
  const floorDate = shiftDateStr(todayEt, minDestDays);
  const points = [];
  const ptMap = new Map();
  const addPoint = (pt) => {
    const k = `${Number(pt.lat).toFixed(6)},${Number(pt.lng).toFixed(6)}`;
    if (!ptMap.has(k)) { ptMap.set(k, points.length); points.push({ lat: Number(pt.lat), lng: Number(pt.lng) }); }
    return ptMap.get(k);
  };
  const dayMap = new Map();
  for (const raw of days) { const d = toDayRecord(raw, todayEt, opts, addPoint); if (d) dayMap.set(d.key, d); }
  const base = { dayMap, ...registerUnits(units, dayMap, addPoint), sameHomeMiles: opts.sameHomeMiles, deadline };
  const dayList = [...dayMap.values()];
  const dist = buildDistTable(points, deadline);
  if (!dist) return { ...base, dayList, dist: null, timedOut: true, baselineReady: false };
  for (const d of dayList) {
    const ev = evaluateDayUnits(d.units, d.startIdx, dist, deadline);
    if (!ev) return { ...base, dayList, dist, timedOut: true, baselineReady: false };
    d.evald = ev;
  }
  for (const u of units) {
    const src = dayMap.get(dayKey(u.origDate, u.origTechId));
    u.legalDays = u.locked || src?.frozenGeo ? [] : dayList.filter((d) => unitAllowedOnDay(u, d, floorDate, opts));
  }
  return { ...base, dayList, dist, timedOut: false, baselineReady: true };
}

function applyDayUpdate(day, nextUnits, nextEvald) {
  day.units = nextUnits; day.evald = nextEvald;
  for (const u of nextUnits) u.curDate = day.date;
}
function commitMovePair(a, aUnits, aEval, b, bUnits, bEval) {
  applyDayUpdate(a, aUnits, aEval); applyDayUpdate(b, bUnits, bEval);
}

function bestLightTarget(unit, srcKey, pending, state, planned) {
  let best = null;
  for (const dst of unit.legalDays) {
    if (Date.now() >= state.deadline) return null;
    if (dst.key === srcKey || (dst.units.length === 0 && !pending.has(dst.key))) continue;
    if (!placementValid(state, [...planned, [unit, dst.date]])) continue;
    const cur = pending.get(dst.key) || { units: dst.units, driveMin: dst.evald.driveMin };
    const nextUnits = [...cur.units, unit];
    const evald = dayAcceptsUnits(dst, nextUnits, state.dist, state.deadline);
    if (!evald) continue;
    const delta = evald.driveMin - cur.driveMin;
    if (!best || delta < best.delta) best = { dst, delta, nextUnits, evald };
  }
  return best;
}
function tryLightDayClear(state) {
  for (const src of state.dayList) {
    if (Date.now() >= state.deadline) return null;
    if (src.units.length === 0 || src.units.length > 2 || src.units.some((u) => u.locked)) continue;
    const pending = new Map();
    const plan = [];
    const planned = [];
    for (const u of src.units) {
      const t = bestLightTarget(u, src.key, pending, state, planned);
      if (!t) { plan.length = 0; break; }
      pending.set(t.dst.key, { units: t.nextUnits, evald: t.evald, driveMin: t.evald.driveMin });
      plan.push({ ids: u.ids, toKey: t.dst.key });
      planned.push([u, t.dst.date]);
    }
    if (!plan.length) continue;
    let addedDrive = 0;
    for (const [k, entry] of pending.entries()) addedDrive += entry.driveMin - state.dayMap.get(k).evald.driveMin;
    const saved = src.evald.driveMin - addedDrive;
    if (saved < 0) continue;
    applyDayUpdate(src, [], { driveMin: 0, workMin: 0, order: [] });
    for (const [k, entry] of pending.entries()) applyDayUpdate(state.dayMap.get(k), entry.units, entry.evald);
    return { type: 'light_day_clear', savedMin: round1(saved), fromKey: src.key, units: plan };
  }
  return null;
}
function bestMoveForSubset(src, subset, candidateDays, minSave, state) {
  const drop = new Set(subset.map((u) => u.key));
  const srcNext = src.units.filter((x) => !drop.has(x.key));
  const srcEval = evaluateDayUnits(srcNext, src.startIdx, state.dist, state.deadline);
  if (!srcEval) return null;
  const srcCap = Math.max(src.maxWorkMin, src.evald.driveMin + src.evald.workMin);
  if (srcEval.driveMin + srcEval.workMin > srcCap) return null;
  let best = null;
  for (const dst of candidateDays) {
    if (Date.now() >= state.deadline) break;
    if (dst.key === src.key || !placementValid(state, subset.map((u) => [u, dst.date]))) continue;
    const dstNext = [...dst.units, ...subset];
    const dstEval = dayAcceptsUnits(dst, dstNext, state.dist, state.deadline);
    if (!dstEval) continue;
    const saved = (src.evald.driveMin + dst.evald.driveMin) - (srcEval.driveMin + dstEval.driveMin);
    if (saved >= minSave && (!best || saved > best.saved)) best = { src, dst, subset, srcNext, srcEval, dstNext, dstEval, saved };
  }
  return best;
}
function tryBestRelocate(state, opts) {
  let best = null;
  for (const src of state.dayList) {
    if (Date.now() >= state.deadline) break;
    for (const u of src.units) {
      if (u.locked || !u.legalDays.length) continue;
      const cand = bestMoveForSubset(src, [u], u.legalDays, opts.minMoveSavingMin, state);
      if (cand && (!best || cand.saved > best.saved)) best = cand;
    }
  }
  if (!best) return null;
  commitMovePair(best.src, best.srcNext, best.srcEval, best.dst, best.dstNext, best.dstEval);
  return { type: 'relocate', savedMin: round1(best.saved), fromKey: best.src.key, toKey: best.dst.key, ids: best.subset[0].ids };
}
function bestClusterForDay(src, opts, state) {
  const movable = src.units.filter((u) => !u.locked && u.legalDays.length);
  let best = null;
  for (let i = 0; i < movable.length; i++) {
    if (Date.now() >= state.deadline) break;
    const a = movable[i];
    const aDays = new Set(a.legalDays);
    for (let j = i + 1; j < movable.length; j++) {
      const b = movable[j];
      if (haversine(a.lat, a.lng, b.lat, b.lng) > opts.clusterMaxMiles) continue;
      const shared = b.legalDays.filter((d) => aDays.has(d));
      if (!shared.length) continue;
      const cand = bestMoveForSubset(src, [a, b], shared, opts.minMoveSavingMin, state);
      if (cand && (!best || cand.saved > best.saved)) best = cand;
    }
  }
  return best;
}
function tryBestClusterMove(state, opts) {
  let best = null;
  for (const src of state.dayList) {
    if (Date.now() >= state.deadline) break;
    const cand = bestClusterForDay(src, opts, state);
    if (cand && (!best || cand.saved > best.saved)) best = cand;
  }
  if (!best) return null;
  commitMovePair(best.src, best.srcNext, best.srcEval, best.dst, best.dstNext, best.dstEval);
  return { type: 'cluster_group_move', savedMin: round1(best.saved), fromKey: best.src.key, toKey: best.dst.key, ids: best.subset.flatMap((u) => u.ids) };
}
function bestSwapForUnit(d1, u1, minSave, state) {
  let best = null;
  for (const d2 of u1.legalDays) {
    if (Date.now() >= state.deadline) break;
    if (d2.key <= d1.key) continue;
    for (const u2 of d2.units) {
      if (u2.locked || !u2.legalDays.includes(d1) || !placementValid(state, [[u1, d2.date], [u2, d1.date]])) continue;
      const n1 = [...d1.units.filter((x) => x.key !== u1.key), u2];
      const n2 = [...d2.units.filter((x) => x.key !== u2.key), u1];
      const e1 = dayAcceptsUnits(d1, n1, state.dist, state.deadline);
      const e2 = e1 && dayAcceptsUnits(d2, n2, state.dist, state.deadline);
      if (!e1 || !e2) continue;
      const saved = (d1.evald.driveMin + d2.evald.driveMin) - (e1.driveMin + e2.driveMin);
      if (saved >= minSave && (!best || saved > best.saved)) best = { d1, d2, u1, u2, n1, n2, e1, e2, saved };
    }
  }
  return best;
}
function tryBestExchange(state, opts) {
  let best = null;
  for (const d1 of state.dayList) {
    if (Date.now() >= state.deadline) break;
    for (const u1 of d1.units) {
      if (u1.locked) continue;
      const cand = bestSwapForUnit(d1, u1, opts.minMoveSavingMin, state);
      if (cand && (!best || cand.saved > best.saved)) best = cand;
    }
  }
  if (!best) return null;
  commitMovePair(best.d1, best.n1, best.e1, best.d2, best.n2, best.e2);
  return { type: 'exchange', savedMin: round1(best.saved), swaps: [{ ids: best.u1.ids, toKey: best.d2.key }, { ids: best.u2.ids, toKey: best.d1.key }] };
}
function summarizeState(state) {
  let totalDriveMin = 0; let activeDays = 0; let lightDays = 0;
  for (const d of state.dayList) {
    totalDriveMin += d.evald.driveMin;
    if (d.units.length > 0) activeDays += 1;
    if (d.units.length > 0 && d.units.length <= 2) lightDays += 1;
  }
  return { totalDriveMin: state.baselineReady ? round1(totalDriveMin) : null, activeDays, lightDays };
}
function collectMoves(state) {
  const moves = [];
  for (const d of state.dayList) {
    for (const u of d.units) {
      if (d.date === u.origDate && d.technicianId === u.origTechId) continue;
      for (const id of u.ids) moves.push({ serviceId: id, fromDate: u.origDate, toDate: d.date, fromTechId: u.origTechId, toTechId: d.technicianId });
    }
  }
  return moves;
}
function solveMultiDaySchedule({ stops = [], days = [], todayEt, options = {} }) {
  const started = Date.now();
  const safeToday = toDateStr(todayEt);
  if (!validDateOnly(safeToday)) throw new Error('solveMultiDaySchedule requires a valid YYYY-MM-DD todayEt');
  const opts = { ...DEFAULTS, ...options };
  opts.minMoveSavingMin = Math.max(0.01, Number.isFinite(opts.minMoveSavingMin) ? opts.minMoveSavingMin : DEFAULTS.minMoveSavingMin);
  const deadline = started + opts.timeBudgetMs;
  const units = buildUnits(stops);
  const state = buildState(units, days, safeToday, opts, deadline);
  const before = summarizeState(state); const operations = []; let iterations = 0;
  while (!state.timedOut && iterations < opts.maxIterations && Date.now() < deadline) {
    iterations += 1;
    const step = tryLightDayClear(state) || tryBestClusterMove(state, opts) || tryBestExchange(state, opts) || tryBestRelocate(state, opts);
    if (!step) break;
    operations.push(step);
  }
  const after = summarizeState(state);
  return {
    before, after, savedDriveMin: state.baselineReady ? round1(before.totalDriveMin - after.totalDriveMin) : null,
    clearedLightDays: Math.max(0, before.lightDays - after.lightDays), moves: collectMoves(state), operations,
    movableUnits: units.filter((u) => !u.locked).length, lockedUnits: units.filter((u) => u.locked).length,
    iterations, elapsedMs: Date.now() - started, timedOut: state.timedOut || Date.now() >= deadline,
  };
}
module.exports = { DEFAULTS, solveMultiDaySchedule };
