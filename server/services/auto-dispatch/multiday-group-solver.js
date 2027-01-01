'use strict';
// Pure-Node in-house month planner ($0/mo, zero DB/IO, zero comms).
// Judges the whole month at once (owner 2026-12-31, "the best possible route, most optimized route"): it moves and
// trades visits between days, keeps some changes that only pay off after the next one, and returns the best month found.
// The same month always gives the same plan (seeded search).
const { HQ, driveMin, haversine } = require('./geo');
const { stopPlanningMinutes } = require('./route-model');
const { hasUsableCoords } = require('../scheduling/shared-arrival-windows');
const { toDateStr, shiftDateStr } = require('./dates');
const { dateOnlyWeekday, validDateOnly } = require('../../utils/date-only');
const { MIN_DESTINATION_DAYS_OUT } = require('./route-tiers');

const DEFAULTS = Object.freeze({
  minDestDaysOut: MIN_DESTINATION_DAYS_OUT, maxStopsSoftCap: 12, defaultMaxWorkMin: 540, sameHomeMiles: 0.1, allowCrossTech: false,
  // A moved visit must be worth this many minutes of drive over the month.
  moveCostMin: 5,
  tradeShare: 0.45, startTemperature: 12, endTemperature: 0.05, stepsPerUnit: 2500, maxIterations: 250000, timeBudgetMs: 20000,
});

const MAX_REMEMBERED_DAYS = 400000;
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
      bannedDates: new Set(members.flatMap((m) => m.bannedDates || [])),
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
// A far zone's visit on its route day (Fridays for Venice / North Port) stays on one. Other visits may join that day
// (owner 2026-12-31).
function zoneDayAllowed(unit, day) {
  return !unit.onRouteDay || day.routeZones.includes(unit.routeZone);
}
function unitAllowedOnDay(unit, day, floorDate, opts) {
  if (unit.locked || day.isBlackout || day.frozenGeo) return false;
  if (day.technicianId === '' && unit.origTechId !== '') return false;
  if (!opts.allowCrossTech && day.technicianId !== unit.origTechId) return false;
  if (day.date < floorDate || day.date < unit.minDate || day.date > unit.maxDate) return false;
  return !unit.bannedDates.has(day.date) && zoneDayAllowed(unit, day) && dateAllowedByPrefs(unit, day);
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
// The day's drive, remembered: the search asks for the same days many times.
function dayEvaluation(day, units, state) {
  const sorted = [...units].sort((a, b) => a.index - b.index);
  const key = `${day.startIdx}|${sorted.map((u) => u.index).join()}`;
  if (!state.memo.has(key)) {
    if (state.memo.size >= MAX_REMEMBERED_DAYS) state.memo.clear();
    state.memo.set(key, evaluateDayUnits(sorted, day.startIdx, state.dist));
  }
  return state.memo.get(key);
}
// A day booked past a limit may stay as full as it is, never fuller.
function dayAcceptsUnits(day, nextUnits, state) {
  if (nextUnits.length > Math.max(day.maxStops, day.booked.count)) return null;
  const evald = dayEvaluation(day, nextUnits, state);
  return evald.driveMin + evald.workMin <= Math.max(day.maxWorkMin, day.booked.minutes) ? evald : null;
}
function toDayRecord(raw, opts, addPoint) {
  const date = toDateStr(raw.date);
  if (!validDateOnly(date)) return null;
  const weekday = dateOnlyWeekday(date);
  const startPt = raw.startPoint == null ? HQ : (hasUsableCoords(raw.startPoint) ? raw.startPoint : null);
  return {
    key: dayKey(date, raw.technicianId), date,
    technicianId: raw.technicianId == null ? '' : String(raw.technicianId),
    weekday, isSunday: weekday === 0, isBlackout: raw.isBlackout === true, routeZones: raw.routeZones || [], frozenGeo: startPt === null,
    startIdx: addPoint(startPt || HQ),
    maxWorkMin: Number.isFinite(raw.maxWorkMin) ? raw.maxWorkMin : opts.defaultMaxWorkMin,
    maxStops: Number.isFinite(raw.maxStops) ? raw.maxStops : opts.maxStopsSoftCap,
    units: [], evald: { driveMin: 0, workMin: 0 }, booked: { count: 0, minutes: 0 },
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
  for (const raw of days) { const d = toDayRecord(raw, opts, addPoint); if (d) dayMap.set(d.key, d); }
  units.forEach((u, index) => { u.index = index; });
  const base = { memo: new Map(), dayMap, ...registerUnits(units, dayMap, addPoint), sameHomeMiles: opts.sameHomeMiles, deadline };
  const dayList = [...dayMap.values()];
  const dist = buildDistTable(points, deadline);
  if (!dist) return { ...base, dayList, dist: null, timedOut: true, baselineReady: false };
  for (const d of dayList) {
    const ev = evaluateDayUnits(d.units, d.startIdx, dist, deadline);
    if (!ev) return { ...base, dayList, dist, timedOut: true, baselineReady: false };
    d.evald = ev;
    d.booked = { count: d.units.length, minutes: ev.driveMin + ev.workMin };
  }
  for (const u of units) {
    const src = dayMap.get(dayKey(u.origDate, u.origTechId));
    u.home = src || null; u.day = src || null;
    u.legalDays = u.locked || !src || src.frozenGeo ? [] : dayList.filter((d) => d !== src && unitAllowedOnDay(u, d, floorDate, opts));
  }
  return { ...base, dayList, dist, timedOut: false, baselineReady: true };
}

function setDay(day, units, evald) {
  day.units = units; day.evald = evald;
  for (const u of units) { u.day = day; u.curDate = day.date; }
}
// A repeatable random number in [0, 1).
function seededRandom(seed) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}
const pick = (list, random) => list[Math.floor(random() * list.length)];
const mayUse = (unit, day) => day === unit.home || unit.legalDays.includes(day);

// One change to try: a visit takes another of its days, and sometimes a visit there takes its place.
function proposeChange(state, movable, opts, random) {
  const unit = pick(movable, random);
  const from = unit.day;
  const to = pick([unit.home, ...unit.legalDays], random);
  if (to === from) return null;
  const partner = to.units.length && random() < opts.tradeShare ? pick(to.units, random) : null;
  const traded = partner && partner.legalDays.length && mayUse(partner, from) ? partner : null;
  if (!placementValid(state, traded ? [[unit, to.date], [traded, from.date]] : [[unit, to.date]])) return null;
  const fromUnits = from.units.filter((u) => u !== unit).concat(traded || []);
  const toUnits = to.units.filter((u) => u !== traded).concat(unit);
  const fromEval = dayAcceptsUnits(from, fromUnits, state);
  const toEval = fromEval && dayAcceptsUnits(to, toUnits, state);
  if (!toEval) return null;
  const moves = (u, day) => (day === u.home ? 0 : 1) - (u.day === u.home ? 0 : 1);
  const addedMoves = moves(unit, to) + (traded ? moves(traded, from) : 0);
  const addedDrive = fromEval.driveMin + toEval.driveMin - from.evald.driveMin - to.evald.driveMin;
  return { from, to, fromUnits, toUnits, fromEval, toEval, delta: addedDrive + addedMoves * opts.moveCostMin };
}
function restoreBest(state, best) {
  for (const d of state.dayList) {
    const units = best.get(d.key);
    setDay(d, units, dayEvaluation(d, units, state));
  }
}
// Early on a change that adds drive may stay, so a pair of days can trade through a worse month. Later only savings do.
function searchMonth(state, units, opts, deadline) {
  const movable = units.filter((u) => u.legalDays.length);
  const steps = Math.min(opts.maxIterations, movable.length * opts.stepsPerUnit);
  const random = seededRandom(977);
  const snapshot = () => new Map(state.dayList.map((d) => [d.key, d.units]));
  let cost = 0; let bestCost = 0; let best = snapshot(); let step = 0;
  for (; step < steps && (step % 256 || Date.now() < deadline); step += 1) {
    const change = proposeChange(state, movable, opts, random);
    if (!change) continue;
    const temperature = opts.startTemperature * ((opts.endTemperature / opts.startTemperature) ** (step / steps));
    if (change.delta > 0 && random() >= Math.exp(-change.delta / temperature)) continue;
    setDay(change.from, change.fromUnits, change.fromEval);
    setDay(change.to, change.toUnits, change.toEval);
    cost += change.delta;
    if (cost < bestCost - 0.01) { bestCost = cost; best = snapshot(); }
  }
  restoreBest(state, best);
  return step;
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
  const deadline = started + opts.timeBudgetMs;
  const units = buildUnits(stops);
  const state = buildState(units, days, safeToday, opts, deadline);
  const before = summarizeState(state);
  const iterations = state.timedOut ? 0 : searchMonth(state, units, opts, deadline);
  const after = summarizeState(state);
  return {
    before, after, savedDriveMin: state.baselineReady ? round1(before.totalDriveMin - after.totalDriveMin) : null,
    clearedLightDays: Math.max(0, before.lightDays - after.lightDays), moves: collectMoves(state),
    dayDriveMin: Object.fromEntries(state.dayList.map((d) => [d.key, d.evald.driveMin])),
    movableUnits: units.filter((u) => !u.locked).length, lockedUnits: units.filter((u) => u.locked).length,
    iterations, elapsedMs: Date.now() - started, timedOut: state.timedOut || Date.now() >= deadline,
  };
}
module.exports = { DEFAULTS, solveMultiDaySchedule };
