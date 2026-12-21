/**
 * FULL-DAY CASCADING REPACK POST-PASS (4:10 AM auto-dispatch pass):
 * Gate: GATE_AUTO_DISPATCH_FULL_DAY_REPACK = off | shadow | true (owner 2026-11-29 /grill-me).
 *
 * Single-visit optimization (Pass 1) looks for an open hour on another day without
 * shifting existing stops. Two-way swap trades two visits' exact slots. When a
 * visit sits far from its day's cluster and a nearby day is full only because its
 * unlocked stops sit at fixed hours, this pass evaluates moving the visit onto that
 * destination day by repacking and shifting any number of unlocked stops' hours on
 * that destination day atomically inside ONE transaction.
 *
 * Fairness & safety invariants:
 *   1. Fair repacked baselines: saving = (origWith - origWithout) - (destWith - destBase),
 *      where all four schedules are solved by day-replan's exact planner (`planDay`),
 *      so Part 2 never takes credit for savings that 4:40 AM day-replan gets for free.
 *   2. Thresholds: >= 10 min net saving on first move, >= 15 min on repeat moves.
 *   3. Shared arrival windows: `maxPerHour` and `returnByMin` (hired tech home by 6)
 *      are gated strictly on `sharedArrivalWindowsMode() === 'true'`.
 *   4. Locks & prefs: obeys unified nightly locks (explicit customer_asked_time,
 *      Waves Assessment, staff locks, 24.25h freeze, 24h reminder sent/off, +0..+2h
 *      told-hour caps, co-visit pairs, customer prefs, mowing days, blackouts,
 *      bounce-guard, tech absences/work-days, south-day-kept, Sunday budget, change cap).
 *   5. Spend guard ($0 extra spend):
 *      - `shadow` mode (and `dry_run`): ZERO DB writes, ZERO Google road calls,
 *        ZERO AI proofreader calls. Logs structured watch-only metrics only.
 *      - `true` + `apply`: Google road check ONLY on the day-moved visit's 3 origin +
 *        3 destination legs inside existing `run.roadTravel` budget; AI proofreader
 *        ONLY on the day-moved visit (shifted neighbors use deterministic `recheckVisit`).
 */
const db = require('../../models/db');
const logger = require('../logger');
const { addDateOnlyDays } = require('../../utils/date-only');
const { toDateStr } = require('./dates');
const { HQ, resolveGeo } = require('./geo');
const flexTier = require('./flex-tier');
const { neighborMovesRespectPackageHalfDay } = require('./package-followup-guard');
const { checkHardDateBounds, movedRowsSplitSameHouse } = require('./placement-guards');
const moveRules = require('./move-rules');
const mowingDays = require('./mowing-days');
const southDayKept = require('./south-day-kept');
const { isBounceBackDate } = require('./bounce-guard');
const { scoreAppointmentPlacement } = require('./scoring');
const candidateSlots = require('./candidate-slots');
const { inBlackout, violatesPreferredDay, violatesPreferredTime, DAY_OPEN, DAY_CLOSE } = candidateSlots;
const dayReplan = require('../day-replan/index');
const { planDay, DEFAULT_OPTIONS } = require('../day-replan/planner');
const { coVisitGroups, withHour, appSimCheck } = require('../day-replan/app-sim');
const RouteOptimizer = require('../route-optimizer');
const { workDuration, staleOrderReasons, promisedWindowOrder, simulateArrivalRoute } = require('../route-reorder-window-fit');
const { hasBlockCoords } = require('../scheduling/day-blocks');
const techStartPoint = require('../scheduling/tech-start-point');
const departureTime = require('../scheduling/departure-time');
const { techScopedConfirmActive } = require('../scheduling/occupancy');
const blackoutDates = require('../scheduling/blackout-dates');
const rainTerm = require('./rain-term');
const { canShareHour, packingPolicyForTech, verifyPlannedSharedDay } = require('../scheduling/shared-arrival-windows');
const { normalizeRampMinutes, rampFromMap } = require('../scheduling/tech-ramp');
const techEligibility = require('../technician-eligibility');
const { sharesCustomerOrSeries } = require('./full-day-repack-apply');

const dr = () => dayReplan._internals;
const cs = () => candidateSlots._internals || {};

const FIRST_MOVE_MIN_SAVING_MINUTES = 10;
const REPEAT_MOVE_MIN_SAVING_MINUTES = 15;
const MAX_REPACK_CANDIDATES = 8;
const DEFAULT_DURATION_MINUTES = 60;
const SYNTHETIC_CANDIDATE_SLOT_MIN = 19 * 60;

function round2(v) { return Math.round(v * 100) / 100; }

function hhmmToMin(t) {
  if (!t) return null;
  const [h, m] = String(t).slice(0, 5).split(':').map(Number);
  return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : null;
}

function minToHHMM(min) {
  return `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
}

function techDayKey(techId, date) {
  return `${String(techId)}|${toDateStr(date)}`;
}

function repackMode() {
  const gates = require('../../config/feature-gates');
  if (typeof gates.autoDispatchFullDayRepackMode === 'function') {
    return gates.autoDispatchFullDayRepackMode();
  }
  const raw = String(process.env.GATE_AUTO_DISPATCH_FULL_DAY_REPACK || '').trim().toLowerCase();
  if (raw === 'true' || raw === 'shadow') return raw;
  return 'off';
}

function resolveSharedWindowsMode() {
  const gates = require('../../config/feature-gates');
  if (typeof gates.sharedArrivalWindowsMode === 'function') {
    return gates.sharedArrivalWindowsMode();
  }
  const raw = String(process.env.GATE_SHARED_ARRIVAL_WINDOWS || '').trim().toLowerCase();
  if (raw === 'true' || raw === 'shadow') return raw;
  return 'off';
}

function isEnabled(config) {
  return repackMode() !== 'off' && Boolean(config && config.guardMode === 'flex');
}

function isEligibleEntry(service, evalResult, ctx) {
  if (!service || !evalResult || evalResult.kind !== 'no_change' || evalResult.conflict) return false;
  if (evalResult.pairProtected === true) return false;
  if (evalResult.current && (evalResult.current.same_tech_co_visit === true || evalResult.current.nearby_multi_property === true)) return false;
  if (service.visit_id != null || !service.technician_id || !service.scheduled_date || !service.window_start) return false;
  if (!resolveGeo(service)) return false;
  return Boolean(ctx && ctx.tierWindow && ctx.tierMeta && ctx.tierMeta.mode === 'flex');
}

function durationMinutesOf(service) {
  const startMin = hhmmToMin(service && service.window_start);
  const endMin = hhmmToMin(service && service.window_end);
  if (startMin != null && endMin != null && endMin > startMin) return endMin - startMin;
  const est = Number(service && service.estimated_duration_minutes);
  return Number.isFinite(est) && est > 0 ? est : DEFAULT_DURATION_MINUTES;
}

function enumerateDates(fromStr, toStr) {
  const out = [];
  if (!fromStr || !toStr || fromStr > toStr) return out;
  let cur = fromStr;
  for (let guard = 0; guard < 90 && cur && cur <= toStr; guard += 1) {
    out.push(cur);
    cur = addDateOnlyDays(cur, 1);
  }
  return out;
}

function sundayAllowed(service, targetDate, run) {
  if (!moveRules.isSundayDate(targetDate)) return true;
  if (!run || !run.config || run.config.dayRules !== true) return false;
  return !run.sundays || !run.sundays.holds(service, { date: targetDate });
}

function buildCandidatePref(prefs) {
  if (prefs && prefs.preferred_time_window) {
    return {
      pref: { startMin: prefs.preferred_time_window.startMin, endMin: prefs.preferred_time_window.endMin },
      source: 'customer',
    };
  }
  const dry = dr().dryWindowPref(prefs && prefs.dry_time);
  return dry ? { pref: dry, source: 'dry_time' } : { pref: null, source: null };
}

function withTechRamp(service, run) {
  const ramp = normalizeRampMinutes(
    service && service.ramp_extra_minutes != null
      ? service.ramp_extra_minutes
      : rampFromMap(run && run.rampMinutes, service && service.technician_id),
  );
  return ramp > 0 ? { ...service, ramp_extra_minutes: ramp } : service;
}

function makeCandidatePlannerStop(service, geo, pref) {
  const width = Math.max(60, durationMinutesOf(service));
  const workMin = workDuration(service);
  return {
    id: service.id,
    lat: Number(geo.lat),
    lng: Number(geo.lng),
    // Synthetic late baseline so planDay's ctx.dayEndMin never clips legal afternoon
    // placements; closeMin, closeByWork, and returnByMin (hired-tech home-6) still enforce shift end.
    slotStartMin: SYNTHETIC_CANDIDATE_SLOT_MIN,
    slotWidthMin: width,
    openEnd: !service.window_end,
    workMin,
    storedMin: Number(service.estimated_duration_minutes) || DEFAULT_DURATION_MINUTES,
    shareable: canShareHour({ ...service, slotWidthMin: width, workMin }),
    movable: true,
    pref,
  };
}

function makeCandidateSyntheticRow(service, geo, destDate, slotMin) {
  const width = durationMinutesOf(service);
  const start = minToHHMM(slotMin);
  const end = service.window_end ? minToHHMM(slotMin + width) : null;
  return {
    ...service,
    scheduled_date: destDate,
    window_start: start,
    window_end: end,
    lat: Number(geo.lat),
    lng: Number(geo.lng),
  };
}

async function loadTechRolesMap(conn) {
  try {
    const rows = await conn('technicians').select('id', 'role');
    return new Map((rows || []).map((r) => [String(r.id), r.role || null]));
  } catch (err) {
    logger.warn(`[auto-dispatch] full-day repack tech roles unreadable (${err.message})`);
    return new Map();
  }
}

async function loadRepackEnv(conn, run, techIds, sampleCtx = null) {
  const sharedWindowsMode = resolveSharedWindowsMode();
  if (sampleCtx && typeof cs().loadStartPoints === 'function') {
    await cs().loadStartPoints(sampleCtx, techIds);
  }
  const [techHomes, departureMin, techRoles, shiftOf, unavailableTechDays] = await Promise.all([
    techStartPoint.loadTechStartPoints(conn),
    departureTime.dayDepartureMinutes(conn),
    sharedWindowsMode !== 'off' ? loadTechRolesMap(conn) : Promise.resolve(new Map()),
    techEligibility.loadTechShifts(conn, { technicianIds: techIds, now: run.nowDate }),
    techEligibility.absentTechDays(conn, {
      dateFrom: run.today,
      dateTo: run.lookaheadEnd,
      technicianIds: techIds,
      includeOffDays: true,
    }),
  ]);
  return {
    runNow: run.nowDate,
    techHomes,
    departureMin,
    techBlind: !techScopedConfirmActive(),
    openMin: DAY_OPEN,
    closeMin: DAY_CLOSE,
    sharedWindowsMode,
    techRoles,
    shiftOf,
    unavailableTechDays,
  };
}

function resolveTechDayPolicy(env, techId, dateStr) {
  const shift = typeof env.shiftOf === 'function' ? env.shiftOf(techId, dateStr) : null;
  const shiftOpen = shift && Number.isFinite(shift.startMin) ? Math.ceil(shift.startMin / 60) * 60 : env.openMin;
  const openMin = Math.max(env.openMin, shiftOpen);
  const closeMin = shift && Number.isFinite(shift.endMin) ? Math.min(env.closeMin, shift.endMin) : env.closeMin;
  const firstHour = Math.floor(openMin / 60);
  const techRole = env.techRoles ? (env.techRoles.get(String(techId)) ?? null) : null;
  const policy = packingPolicyForTech({ role: techRole, shift, sharedWindowsMode: env.sharedWindowsMode });
  const liveMaxPerHour = env.sharedWindowsMode === 'true' ? (policy.maxPerHour || 2) : 1;
  const returnByMin = env.sharedWindowsMode === 'true' && policy.returnByMin != null ? policy.returnByMin : null;
  return {
    shift,
    openMin,
    closeMin,
    firstHour,
    closeByWork: Boolean(shift),
    liveMaxPerHour,
    returnByMin,
  };
}

function groupEntriesByCoVisit(techRows, entries) {
  const entryById = new Map(entries.map((e) => [String(e.row.id), e]));
  const rowGroups = coVisitGroups(promisedWindowOrder(techRows));
  const groups = rowGroups
    .map((rg) => rg.map((r) => entryById.get(String(r.id))).filter(Boolean))
    .filter((g) => g.length > 0);
  for (const grp of groups) {
    const fixed = grp.find((e) => e.why)?.why;
    if (fixed) for (const e of grp) if (!e.why) e.why = fixed;
  }
  return groups;
}

async function buildDayEntries(conn, techRows, dayCtx, shift = null) {
  const techCtx = { ...dayCtx, allowSameTechSameCustomer: true };
  const entries = techRows.map((row) => {
    const fixed = dr().fixedReason(row, techCtx)
      || (shift && typeof dr().outsideShift === 'function' && dr().outsideShift(row, shift) ? 'outside_shift' : null);
    return { row, why: fixed || null, pref: null, prefSource: null };
  });
  for (const entry of entries) {
    if (entry.why) continue;
    try {
      const loaded = await dr().loadPrefWithSource(conn, entry.row);
      entry.pref = loaded.pref;
      entry.prefSource = loaded.source;
    } catch {
      entry.why = 'pref_unknown';
    }
  }
  dr().limitToldShift(entries, dayCtx.toldStart, dayCtx.toldCap);
  const groups = groupEntriesByCoVisit(techRows, entries);
  const stops = dr().buildPlannerStops(groups);
  return { entries, groups, stops };
}

function hourBlocked(slotMin, widthMin, blocks, blockedHours) {
  const blockedSet = new Set(blockedHours || []);
  const startH = Math.floor(slotMin / 60);
  const endH = Math.max(startH, Math.ceil(Math.max(slotMin + widthMin, slotMin + 1) / 60) - 1);
  for (let h = startH; h <= endH; h += 1) {
    if (blockedSet.has(h)) return true;
  }
  return (blocks || []).some((b) => slotMin < b.endMin && slotMin + widthMin > b.startMin);
}

function pickSingleStopSlot(stop, { firstHour, closeMin, closeByWork = false, blocks, blockedHours }) {
  const width = stop.slotWidthMin || DEFAULT_DURATION_MINUTES;
  if (!stop.movable) return stop.slotStartMin;
  const block = closeByWork ? Math.max(width, Number(stop.workMin) || 0, Number(stop.storedMin) || 0) : width;
  const lastHour = Math.floor((closeMin - block) / 60);
  for (let h = firstHour; h <= lastHour; h += 1) {
    const start = h * 60;
    if (stop.pref && (start < stop.pref.startMin || start >= stop.pref.endMin)) continue;
    if (hourBlocked(start, width, blocks, blockedHours)) continue;
    return start;
  }
  return null;
}

function zeroStopDriveMin(blocks, home, departureMin) {
  if (!(blocks || []).some(hasBlockCoords)) return 0;
  const sim = simulateArrivalRoute(RouteOptimizer, () => null, [], {
    startMin: departureMin, origin: home, end: home, blockedIntervals: blocks, reportLate: true,
  });
  return sim ? round2(sim.travelMin) : 0;
}

function candidateSingleSlots(stop, { firstHour, closeMin, closeByWork, blocks, blockedHours }) {
  if (!stop.movable) return [stop.slotStartMin];
  const width = stop.slotWidthMin || DEFAULT_DURATION_MINUTES;
  const block = closeByWork ? Math.max(width, Number(stop.workMin) || 0, Number(stop.storedMin) || 0) : width;
  const lastHour = Math.floor((closeMin - block) / 60);
  const out = [];
  for (let h = firstHour; h <= lastHour; h += 1) {
    const start = h * 60;
    if (stop.pref && (start < stop.pref.startMin || start >= stop.pref.endMin)) continue;
    if (hourBlocked(start, width, blocks, blockedHours)) continue;
    out.push(start);
  }
  return out;
}

function solveLocatedSingleStopDay(stop, {
  home, departureMin, firstHour, closeMin, closeByWork = false, blocks, blockedHours, returnByMin,
}) {
  const slots = candidateSingleSlots(stop, { firstHour, closeMin, closeByWork, blocks, blockedHours });
  let best = null;
  for (const slot of slots) {
    const row = {
      id: stop.id, lat: stop.lat, lng: stop.lng,
      arrivalRange: { startMin: slot, endMin: slot + DEFAULT_OPTIONS.promiseMin - DEFAULT_OPTIONS.marginMin },
      estimated_duration_minutes: stop.workMin, planning_exempt: true,
    };
    const sim = simulateArrivalRoute(RouteOptimizer, (r) => r.arrivalRange, [row], {
      startMin: departureMin, origin: home, end: home, blockedIntervals: blocks, reportLate: false,
    });
    if (!sim) continue;
    if (closeByWork && stop.movable && sim.arrivals[0].departureMin > closeMin) continue;
    if (returnByMin != null && sim.returnAtMin > returnByMin) continue;
    if (!best || sim.travelMin < best.travelMin) {
      best = { travelMin: sim.travelMin, endMin: sim.returnAtMin, slot };
    }
  }
  if (!best) return { feasible: false, reason: 'no_single_stop_slot' };
  return {
    feasible: true, driveMin: round2(best.travelMin), endMin: best.endMin,
    order: [stop.id], slots: { [stop.id]: best.slot },
  };
}

function solveSingleStopDay(stop, {
  home, departureMin, firstHour, closeMin, closeByWork = false, blocks, blockedHours, returnByMin,
}) {
  if ((blocks || []).some(hasBlockCoords)) {
    return solveLocatedSingleStopDay(stop, {
      home, departureMin, firstHour, closeMin, closeByWork, blocks, blockedHours, returnByMin,
    });
  }
  const slot = pickSingleStopSlot(stop, { firstHour, closeMin, closeByWork, blocks, blockedHours });
  if (slot == null) return { feasible: false, reason: 'no_single_stop_slot' };
  const leg = dr().legMin;
  const driveIn = leg(home, stop);
  const driveOut = leg(stop, home);
  const arrival = Math.max(departureMin + driveIn, slot);
  const workEnd = arrival + stop.workMin;
  if (closeByWork && stop.movable && workEnd > closeMin) {
    return { feasible: false, reason: 'shift_close_exceeded' };
  }
  const endMin = workEnd + driveOut;
  if (returnByMin != null && endMin > returnByMin) {
    return { feasible: false, reason: 'return_cutoff' };
  }
  return {
    feasible: true,
    driveMin: round2(driveIn + driveOut),
    endMin,
    order: [stop.id],
    slots: { [stop.id]: slot },
  };
}

function runPlanDayWithDryTimeFallback({
  techRows, entries, groups, dayCtx, stops, addCandidate, options, home, departureMin,
}) {
  const leg = dr().legMin;
  const fullStops = addCandidate ? [...stops, addCandidate.stop] : stops;
  const firstRes = planDay({ stops: fullStops, origin: home, departureMin, legMin: leg, options });
  if (firstRes.best) return { res: firstRes, stops: fullStops, groups };

  const hasSoftDry = entries.some((e) => !e.why && e.prefSource === 'dry_time')
    || Boolean(addCandidate && addCandidate.prefSource === 'dry_time');
  if (!hasSoftDry) return { res: firstRes, stops: fullStops, groups };

  const relaxedEntries = dr().relaxDryTimeEntries(entries, dayCtx);
  const relaxedGroups = groupEntriesByCoVisit(techRows, relaxedEntries);
  const relaxedExisting = dr().buildPlannerStops(relaxedGroups);
  const relaxedCand = addCandidate
    ? (addCandidate.prefSource === 'dry_time' ? { ...addCandidate.stop, pref: null } : addCandidate.stop)
    : null;
  const relaxedStops = relaxedCand ? [...relaxedExisting, relaxedCand] : relaxedExisting;
  const retryRes = planDay({ stops: relaxedStops, origin: home, departureMin, legMin: leg, options });
  return { res: retryRes, stops: relaxedStops, groups: relaxedGroups };
}

function expandFinalRoute(order, slots, groups, candidateRow = null) {
  const groupByLeader = new Map((groups || []).map((g) => [String(g[0].row.id), g]));
  const flatRows = [];
  const finalStarts = new Map();
  const simGroups = [];
  for (const stopId of order || []) {
    const grp = groupByLeader.get(String(stopId));
    const slotMin = slots[stopId];
    if (grp) {
      const updated = grp.map((e) => (slotMin != null ? withHour(e.row, slotMin) : e.row));
      simGroups.push(updated);
      for (const r of updated) {
        flatRows.push(r);
        finalStarts.set(String(r.id), slotMin != null ? slotMin : hhmmToMin(r.window_start));
      }
    } else if (candidateRow && String(candidateRow.id) === String(stopId)) {
      const placed = slotMin != null ? withHour(candidateRow, slotMin) : candidateRow;
      simGroups.push([placed]);
      flatRows.push(placed);
      finalStarts.set(String(placed.id), slotMin != null ? slotMin : hhmmToMin(placed.window_start));
    }
  }
  return { flatRows, finalStarts, simGroups };
}

function groupSpan(rows) {
  let start = Infinity;
  let end = -Infinity;
  for (const r of rows) {
    const s = hhmmToMin(r.window_start);
    if (s == null) continue;
    const e = s + durationMinutesOf(r);
    if (s < start) start = s;
    if (e > end) end = e;
  }
  return start < end ? { start, end } : null;
}

function movedSharedHoursSummary(simGroups, movedIds) {
  const movedSet = Array.isArray(movedIds) && movedIds.length ? new Set(movedIds.map(String)) : null;
  const spans = simGroups.map((rows) => ({
    span: groupSpan(rows),
    moved: !movedSet || rows.some((r) => movedSet.has(String(r.id))),
  })).filter((g) => g.span != null);
  const touched = new Set();
  let hasSharedClash = false;
  for (let i = 0; i < spans.length; i += 1) {
    if (!spans[i].moved) continue;
    touched.add(Math.floor(spans[i].span.start / 60));
    for (let j = 0; j < spans.length; j += 1) {
      if (i !== j && spans[i].span.start < spans[j].span.end && spans[j].span.start < spans[i].span.end) {
        hasSharedClash = true;
      }
    }
  }
  return { hasSharedClash, touchedHours: [...touched] };
}

function sharedStopsForHorizon(flatRows, numbered, destDate, runNow) {
  const { isBeyondRouteOrderHorizon } = require('../scheduling/route-order-horizon');
  if (destDate && isBeyondRouteOrderHorizon(destDate, runNow || new Date())) {
    return flatRows.map((r) => ({ ...r, route_order: null }));
  }
  return numbered;
}

function verifyPlannedDestRoute(opts) {
  const { order, slots, groups, candidateRow, origin, departureMin, returnByMin, movedIds, destDate, runNow } = opts;
  const blocks = opts.blocks || [];
  const { flatRows, finalStarts, simGroups } = expandFinalRoute(order, slots, groups, candidateRow);
  const numbered = flatRows.map((r, idx) => ({ ...r, route_order: idx + 1 }));
  if (staleOrderReasons(numbered, numbered, { futureDay: true }).length > 0) {
    return { ok: false, reason: 'stale_order' };
  }
  const hasLocated = blocks.some(hasBlockCoords);
  const sim = appSimCheck({
    groups: simGroups,
    baselineOrder: order,
    best: null,
    origin,
    departureMin,
    marginMin: DEFAULT_OPTIONS.marginMin,
    ...(hasLocated ? { locatedBlocks: blocks, strictBaseline: true } : {}),
  });
  if (!sim || !sim.current) return { ok: false, reason: 'app_sim_failed' };
  if (returnByMin != null && sim.current.endMin > returnByMin) {
    return { ok: false, reason: 'return_cutoff' };
  }
  if (opts.sharedWindowsLive === true) {
    const { hasSharedClash, touchedHours } = movedSharedHoursSummary(simGroups, movedIds);
    if (hasSharedClash || returnByMin != null) {
      const sharedCheck = verifyPlannedSharedDay({
        stops: sharedStopsForHorizon(flatRows, numbered, destDate, runNow),
        origin, departureMin, blockedIntervals: blocks, returnByMin, touchedHours,
      });
      if (!sharedCheck.ok) return { ok: false, reason: sharedCheck.reason };
    }
  }
  return {
    ok: true,
    route: { order: flatRows.map((r) => r.id), finalStarts },
    flatRows,
    sim: sim.current,
  };
}

async function loadCachedDayContext(conn, dateStr, runNow, cache) {
  if (!cache.has(dateStr)) {
    cache.set(dateStr, await dr().loadDayContext(conn, dateStr, runNow, true));
  }
  return cache.get(dateStr);
}

async function loadCachedBlocks(conn, dateStr, techId, cache) {
  const key = techDayKey(techId, dateStr);
  if (!cache.has(key)) {
    cache.set(key, await dr().loadBlocks(conn, dateStr, techId));
  }
  return cache.get(key);
}

function hasInvalidTechRow(techRows) {
  return techRows.some((r) => !r.window_start || r.lat == null || r.lng == null
    || r.status === 'en_route' || r.status === 'on_site');
}

async function solveTechDay(conn, env, {
  techId, dateStr, excludeId = null, addCandidate = null, caches,
}) {
  const dayCtx = await loadCachedDayContext(conn, dateStr, env.runNow, caches.dayCtx);
  const allRows = dayCtx ? dayCtx.allRows : [];
  const techRows = allRows.filter((r) => String(r.technician_id) === String(techId)
    && (excludeId == null || String(r.id) !== String(excludeId)));

  const home = techStartPoint.homeFromMap(env.techHomes, techId) || HQ;
  const blocks = await loadCachedBlocks(conn, dateStr, techId, caches.blocks);
  const policy = resolveTechDayPolicy(env, techId, dateStr);
  if (dr().blocksWholeDay(blocks, policy.openMin, policy.closeMin)) {
    return { feasible: false, reason: 'whole_day_block' };
  }
  if (hasInvalidTechRow(techRows)) {
    return { feasible: false, reason: 'untimed_or_no_coords' };
  }

  const built = techRows.length > 0 && dayCtx
    ? await buildDayEntries(conn, techRows, dayCtx, policy.shift)
    : { entries: [], groups: [], stops: [] };
  const blockedHours = dr().blockedHoursFor(allRows, techId, env.techBlind);
  const totalStops = built.stops.length + (addCandidate ? 1 : 0);

  if (totalStops === 0) {
    return {
      feasible: true, driveMin: zeroStopDriveMin(blocks, home, env.departureMin), order: [], slots: {}, groups: [], stops: [],
      allRows, techRows, blocks, home, hash: dr().versionHash(allRows), policy,
    };
  }
  if (totalStops === 1) {
    const onlyStop = addCandidate ? addCandidate.stop : built.stops[0];
    const single = solveSingleStopDay(onlyStop, {
      home, departureMin: env.departureMin, firstHour: policy.firstHour,
      closeMin: policy.closeMin, closeByWork: policy.closeByWork,
      blocks, blockedHours, returnByMin: policy.returnByMin,
    });
    return {
      ...single, groups: built.groups, stops: [onlyStop],
      allRows, techRows, blocks, home, hash: dr().versionHash(allRows), policy,
    };
  }

  const options = {
    firstHour: policy.firstHour,
    closeMin: policy.closeMin,
    minSavingMin: 0,
    marginMin: DEFAULT_OPTIONS.marginMin,
    promiseMin: DEFAULT_OPTIONS.promiseMin,
    blocks,
    blockedHours,
    maxPerHour: policy.liveMaxPerHour,
    ...(policy.closeByWork ? { closeByWork: true } : {}),
    ...(policy.returnByMin != null ? { returnByMin: policy.returnByMin } : {}),
  };
  const solved = runPlanDayWithDryTimeFallback({
    techRows, entries: built.entries, groups: built.groups, dayCtx, stops: built.stops, addCandidate, options,
    home, departureMin: env.departureMin,
  });
  if (!solved.res.best) {
    return { feasible: false, reason: solved.res.reason || 'no_feasible_order' };
  }
  return {
    feasible: true,
    driveMin: round2(solved.res.best.driveMin),
    endMin: solved.res.best.endMin,
    order: solved.res.best.order,
    slots: solved.res.best.slots,
    groups: solved.groups,
    stops: solved.stops,
    allRows,
    techRows,
    blocks,
    home,
    hash: dr().versionHash(allRows),
    policy,
  };
}

function buildNeighborMoves(groups, destWithSlots) {
  const moves = [];
  for (const grp of groups || []) {
    const leader = grp[0].row;
    const toStart = destWithSlots[leader.id];
    if (!Number.isFinite(toStart)) continue;
    const coVisitIds = grp.length > 1 ? grp.map((e) => e.row.id) : null;
    for (const entry of grp) {
      const row = entry.row;
      const fromStart = hhmmToMin(row.window_start);
      if (fromStart == null || fromStart === toStart) continue;
      const openEnd = !row.window_end;
      const widthMin = openEnd
        ? (Number(row.estimated_duration_minutes) || DEFAULT_DURATION_MINUTES)
        : Math.max(0, hhmmToMin(row.window_end) - fromStart);
      moves.push({
        id: row.id,
        fromStart,
        toStart,
        widthMin,
        openEnd,
        workMin: workDuration(row),
        pref: entry.pref || null,
        ...(coVisitIds ? { coVisitIds } : {}),
      });
    }
  }
  return moves;
}

function extractThreeLegs(order, stopsById, targetId, home, dateStr, departureMin) {
  const idx = (order || []).findIndex((id) => String(id) === String(targetId));
  if (idx < 0) return null;
  const target = stopsById.get(String(targetId));
  if (!target) return null;
  const prev = idx > 0 ? stopsById.get(String(order[idx - 1])) : home;
  const next = idx < order.length - 1 ? stopsById.get(String(order[idx + 1])) : home;
  if (!prev || !next) return null;
  const leg = (from, to) => ({
    date: dateStr,
    from: { lat: Number(from.lat), lng: Number(from.lng) },
    to: { lat: Number(to.lat), lng: Number(to.lng) },
    departureMin,
  });
  return [leg(prev, target), leg(target, next), leg(prev, next)];
}

function sameCoords(a, b) {
  return Boolean(a && b
    && Number.isFinite(Number(a.lat)) && Number.isFinite(Number(b.lat))
    && Number.isFinite(Number(a.lng)) && Number.isFinite(Number(b.lng))
    && Math.abs(Number(a.lat) - Number(b.lat)) < 1e-5
    && Math.abs(Number(a.lng) - Number(b.lng)) < 1e-5);
}

async function roadDetourMinutes(legs, travel) {
  if (!legs || !travel) return null;
  if (sameCoords(legs[0].from, legs[0].to) || sameCoords(legs[1].from, legs[1].to)) return 0;
  const nonZeroLegs = legs.filter((l) => !sameCoords(l.from, l.to));
  if (nonZeroLegs.length) await travel.preload(nonZeroLegs);
  const mins = legs.map((l) => {
    if (sameCoords(l.from, l.to)) return 0;
    const ans = travel.lookup(l);
    return ans && ans.source === 'google_traffic' && Number.isFinite(ans.minutes) ? ans.minutes : null;
  });
  if (mins.some((m) => m == null)) return null;
  return Math.max(0, round2(mins[0] + mins[1] - mins[2]));
}

function buildRepackRoadLegs(origWith, destWith, service, origDate, destDate, placedMin) {
  if ((origWith?.blocks || []).some(hasBlockCoords) || (destWith?.blocks || []).some(hasBlockCoords)) {
    return null;
  }
  const origStopMap = new Map(origWith.stops.map((s) => [String(s.id), s]));
  const destStopMap = new Map(destWith.stops.map((s) => [String(s.id), s]));
  return {
    orig: extractThreeLegs(origWith.order, origStopMap, service.id, origWith.home, origDate, hhmmToMin(service.window_start) || 9 * 60),
    dest: extractThreeLegs(destWith.order, destStopMap, service.id, destWith.home, destDate, placedMin),
  };
}

async function confirmRepackOnRoads(candidate, { travel, config }) {
  if (!config || config.roadCheckEnabled !== true || !travel || !candidate.roadLegs) {
    return { ok: true, savingMinutes: candidate.netSaving, source: 'estimate' };
  }
  try {
    const [origDetour, destDetour] = await Promise.all([
      roadDetourMinutes(candidate.roadLegs.orig, travel),
      roadDetourMinutes(candidate.roadLegs.dest, travel),
    ]);
    if (origDetour == null || destDetour == null) {
      return { ok: true, savingMinutes: candidate.netSaving, source: 'estimate' };
    }
    const savingMinutes = round2(origDetour - destDetour);
    if (savingMinutes < candidate.minBar) {
      return { ok: false, savingMinutes, origDetour, destDetour, source: 'google' };
    }
    return { ok: true, savingMinutes, origDetour, destDetour, source: 'google' };
  } catch (err) {
    logger.warn(`[auto-dispatch] full-day repack road check failed (estimate kept): ${err.message}`);
    return { ok: true, savingMinutes: candidate.netSaving, source: 'estimate' };
  }
}

async function checkBlackoutCached(dateStr, cache) {
  if (!cache.has(dateStr)) {
    cache.set(dateStr, await blackoutDates.isBlackoutDate(dateStr, undefined, { strict: true }));
  }
  return cache.get(dateStr);
}

function passesPrefsDestDate(service, prefs, destDate) {
  if (!prefs) return true;
  if (inBlackout(destDate, prefs.blackout)) return false;
  if (violatesPreferredDay(destDate, prefs)) return false;
  if (mowingDays.isLawnCareService(service.service_type) && mowingDays.blocksDay(destDate, prefs.mowing)) return false;
  return true;
}

async function isRainBlockedDest(run, service, destDate) {
  if (!run || !run.rainTerm) return false;
  return rainTerm.isForecastWetDestination(run.rainTerm, service, destDate, run.today || run.nowDate);
}

async function passesDestDateFilters({ entry, destDate, origDate, southRule, env, run, blackoutCache }) {
  const { service, prefs, ctx } = entry;
  if (destDate === origDate) return false;
  if (!flexTier.flexWindowAdmits(ctx.tierWindow, origDate, destDate)) return false;
  if (!checkHardDateBounds(service, destDate).ok) return false;
  if (env.unavailableTechDays?.has(`${service.technician_id}:${destDate}`)) return false;
  if (!sundayAllowed(service, destDate, run)) return false;
  if (isBounceBackDate(ctx.recentLeftDates, destDate)) return false;
  if (service.skip_weekends === true && cs().isWeekendDay?.(destDate)) return false;
  if (southDayKept.blocks(destDate, southRule, service.technician_id)) return false;
  if (!passesPrefsDestDate(service, prefs, destDate)) return false;
  if (await isRainBlockedDest(run, service, destDate)) return false;
  return !(await checkBlackoutCached(destDate, blackoutCache));
}

function hasSameTechCoVisitOnOrig(service, origAllRows) {
  if (service.customer_id == null) return false;
  return (origAllRows || []).some((r) => String(r.id) !== String(service.id)
    && r.customer_id != null && String(r.customer_id) === String(service.customer_id)
    && String(r.technician_id || '') === String(service.technician_id || ''));
}

function buildRepackCandidate({
  entry, techId, origDate, destDate, origWith, destBase, destWith, originSaving, destAdded, netSaving, minBar, placedMin, placedHHMM, neighborMoves, cert, env,
}) {
  const { service } = entry;
  const width = durationMinutesOf(service);
  return {
    entry,
    techId,
    origDate,
    destDate,
    isSun: moveRules.isSundayDate(destDate),
    originSaving,
    destBaseDrive: destBase.driveMin,
    destWithDrive: destWith.driveMin,
    destAdded,
    netSaving,
    minBar,
    targetSlot: {
      date: destDate,
      start_time: placedHHMM,
      end_time: minToHHMM(placedMin + width),
      startMin: placedMin,
      endMin: placedMin + width,
      technician_id: techId,
      detour_minutes: destAdded,
      total_drive_minutes: destWith.driveMin,
      route_minutes: cert.sim.endMin - env.departureMin,
      stops_that_day: destWith.stops.length,
      capability_level: 'qualified',
    },
    neighborMoves,
    roadLegs: buildRepackRoadLegs(origWith, destWith, service, origDate, destDate, placedMin),
    plan: {
      origHash: origWith.hash,
      destHash: destBase.hash,
      destBeforeRows: destBase.techRows,
      destBeforeGroups: coVisitGroups(promisedWindowOrder(destBase.techRows)),
      destBlocks: destBase.blocks,
      neighborMoves,
      destRoute: cert.route,
      destFreshMeta: {
        origin: destWith.home,
        blocks: destBase.blocks,
        returnByMin: destWith.policy.returnByMin,
      },
    },
  };
}

async function evaluateDestOption({
  entry, serviceWithRamp, geo, destDate, origDate, origWith, originSaving, minBar, candStop, candPrefSource, env, run, caches,
}) {
  const { service, prefs, ctx } = entry;
  const techId = service.technician_id;
  const destBase = await getBaseSolved(techId, destDate, env, caches);
  if (!destBase || !destBase.feasible || destBase.stops.length === 0) return null;
  if ((destBase.allRows || []).some((r) => sharesCustomerOrSeries(service, r))) return null;

  const destWith = await solveTechDay(db, env, {
    techId,
    dateStr: destDate,
    addCandidate: { stop: candStop, prefSource: candPrefSource },
    caches,
  });
  if (!destWith || !destWith.feasible) return null;

  const placedMin = destWith.slots[service.id];
  if (!Number.isFinite(placedMin)) return null;
  const placedHHMM = minToHHMM(placedMin);
  if (prefs && violatesPreferredTime(placedHHMM, prefs)) return null;
  if (flexTier.destinationFrozen(service, destDate, placedHHMM, ctx.nowDate || run.nowDate || new Date(), true)) return null;

  const destAdded = round2(destWith.driveMin - destBase.driveMin);
  const netSaving = round2(originSaving - destAdded);
  if (netSaving < minBar) return null;

  const neighborMoves = buildNeighborMoves(destWith.groups, destWith.slots);
  const movedIds = [service.id, ...neighborMoves.map((m) => m.id)];
  const cert = verifyPlannedDestRoute({
    order: destWith.order,
    slots: destWith.slots,
    groups: destWith.groups,
    candidateRow: makeCandidateSyntheticRow(serviceWithRamp, geo, destDate, placedMin),
    origin: destWith.home,
    departureMin: env.departureMin,
    returnByMin: destWith.policy.returnByMin,
    blocks: destWith.blocks,
    sharedWindowsLive: env.sharedWindowsMode === 'true',
    movedIds,
    destDate,
    runNow: env.runNow,
  });
  if (!cert.ok || !neighborMovesRespectPackageHalfDay(neighborMoves, destBase.allRows)) return null;
  if (movedRowsSplitSameHouse(destBase.techRows, cert.flatRows, movedIds)) return null;
  return buildRepackCandidate({
    entry, techId, origDate, destDate, origWith, destBase, destWith, originSaving, destAdded, netSaving, minBar, placedMin, placedHHMM, neighborMoves, cert, env,
  });
}

async function getBaseSolved(techId, dateStr, env, caches) {
  const key = techDayKey(techId, dateStr);
  if (!caches.base.has(key)) {
    caches.base.set(key, await solveTechDay(db, env, { techId, dateStr, caches }));
  }
  return caches.base.get(key);
}

function rankRepackCandidates(candidates, limit = MAX_REPACK_CANDIDATES) {
  return [...(candidates || [])]
    .sort((a, b) => {
      if (a.isSun !== b.isSun) return a.isSun ? 1 : -1;
      if (b.netSaving !== a.netSaving) return b.netSaving - a.netSaving;
      if (a.neighborMoves.length !== b.neighborMoves.length) return a.neighborMoves.length - b.neighborMoves.length;
      return a.destDate.localeCompare(b.destDate);
    })
    .slice(0, limit);
}

async function evaluateEntryCandidates(entry, env, run, caches) {
  const { service, prefs, ctx } = entry;
  const geo = resolveGeo(service);
  if (!geo) return [];
  const origDate = toDateStr(service.scheduled_date);
  const techId = service.technician_id;
  const origWith = await getBaseSolved(techId, origDate, env, caches);
  if (!origWith || !origWith.feasible) return [];
  if (hasSameTechCoVisitOnOrig(service, origWith.allRows)) return [];

  const origWithout = await solveTechDay(db, env, { techId, dateStr: origDate, excludeId: service.id, caches });
  if (!origWithout || !origWithout.feasible) return [];

  const originSaving = round2(origWith.driveMin - origWithout.driveMin);
  const baseMinBar = (Number(service.auto_dispatch_change_count) || 0) > 0
    ? REPEAT_MOVE_MIN_SAVING_MINUTES
    : FIRST_MOVE_MIN_SAVING_MINUTES;
  const minBar = Math.max(baseMinBar, Number(run.config && run.config.minDayMoveDriveSavingMinutes) || 0);
  if (originSaving < minBar) return [];

  const { pref, source: candPrefSource } = buildCandidatePref(prefs);
  const serviceWithRamp = withTechRamp(service, run);
  const candStop = makeCandidatePlannerStop(serviceWithRamp, geo, pref);
  const southRule = await southDayKept.ruleFor(service, ctx);
  const dateFrom = ctx.tierWindow.dateFrom < run.today ? run.today : ctx.tierWindow.dateFrom;
  const dateTo = ctx.tierWindow.dateTo > run.lookaheadEnd ? run.lookaheadEnd : ctx.tierWindow.dateTo;

  const found = [];
  for (const destDate of enumerateDates(dateFrom, dateTo)) {
    const allowed = await passesDestDateFilters({
      entry, destDate, origDate, southRule, env, run, blackoutCache: caches.blackout,
    });
    if (!allowed) continue;
    const cand = await evaluateDestOption({
      entry, serviceWithRamp, geo, destDate, origDate, origWith, originSaving, minBar, candStop, candPrefSource, env, run, caches,
    });
    if (cand) found.push(cand);
  }
  return found;
}

async function collectRepackCandidates(eligibleEntries, env, run) {
  const caches = { dayCtx: new Map(), blocks: new Map(), base: new Map(), blackout: new Map() };
  const allCandidates = [];
  for (const entry of eligibleEntries) {
    const origDate = toDateStr(entry.service.scheduled_date);
    const origDayCtx = await loadCachedDayContext(db, origDate, env.runNow, caches.dayCtx);
    if (origDayCtx && origDayCtx.manualSmsLocked && origDayCtx.manualSmsLocked.has(entry.service.id)) continue;
    const found = await evaluateEntryCandidates(entry, env, run, caches);
    allCandidates.push(...found);
  }
  return rankRepackCandidates(allCandidates, MAX_REPACK_CANDIDATES);
}

function buildRepackEval(candidate, road, run, helpers) {
  const { entry, origDate, destDate, targetSlot } = candidate;
  const { service, prefs, ctx } = entry;
  const current = {
    is_current: true,
    date: origDate,
    start_time: String(service.window_start || '').slice(0, 5),
    technician_id: service.technician_id,
    detour_minutes: candidate.originSaving,
    stops_that_day: 1,
    capability_level: 'qualified',
  };
  const scoreCtx = { currentTechnicianId: service.technician_id, changeCount: service.auto_dispatch_change_count || 0 };
  const currentScore = scoreAppointmentPlacement(current, prefs, scoreCtx);
  const candScore = scoreAppointmentPlacement(targetSlot, prefs, scoreCtx);
  const threshold = (service.auto_dispatch_change_count || 0) > 0
    ? Math.max(run.config.minScoreImprovement, run.config.removeStabilityFloor)
    : run.config.minScoreImprovement;
  const built = helpers.buildPlacementAudit({
    current, currentScore, candidate: targetSlot, candidateScore: candScore,
    service, prefs, lockBoundary: run.lockBoundary, ctx, threshold,
  });
  const hasGoogleRoad = Boolean(road && road.source === 'google' && Number.isFinite(road.savingMinutes));
  const repackMeta = {
    from_date: origDate,
    to_date: destDate,
    origin_saving_minutes: candidate.originSaving,
    dest_added_minutes: candidate.destAdded,
    net_saving_minutes: candidate.netSaving,
    road_saving_minutes: hasGoogleRoad ? road.savingMinutes : null,
    road_source: road ? road.source : 'shadow',
    shifted_neighbors_count: candidate.neighborMoves.length,
    shifted_neighbor_ids: candidate.neighborMoves.map((m) => m.id),
  };
  const routeMetrics = {
    ...(built.routeMetrics || {}),
    drive_saving_minutes: candidate.netSaving,
    ...(hasGoogleRoad ? { road: { source: 'google', saving_minutes: road.savingMinutes } } : {}),
  };
  return {
    kind: 'move',
    improvement: built.improvement,
    best: targetSlot,
    rankedCandidates: [targetSlot],
    current,
    currentScore,
    threshold,
    audit: {
      newPlacement: built.newPlacement,
      scores: built.scores,
      prefsSnapshot: prefs && prefs.raw_snapshot,
      routeMetrics,
      constraints: { ...built.constraints, full_day_repack: repackMeta },
    },
  };
}

function filterActiveEligible(run) {
  const entries = [];
  if (!run || !run.repackEligible) return entries;
  for (const [id, entry] of run.repackEligible.entries()) {
    if (run.claimedPairIds && run.claimedPairIds.has(id)) continue;
    if (run.quarantinedIds && run.quarantinedIds.has(id)) continue;
    entries.push(entry);
  }
  return entries;
}

async function executeLiveRepackCandidate(candidate, env, run, helpers) {
  const road = await confirmRepackOnRoads(candidate, { travel: run.roadTravel, config: run.config });
  if (!road.ok) return { moved: false, savedMinutes: 0 };

  const evalResult = buildRepackEval(candidate, road, run, helpers);
  if (!(await helpers.recheckPairEntry(candidate.entry, run))) {
    return { moved: false, savedMinutes: 0 };
  }

  const checked = await helpers.checkProofreader(candidate.entry, evalResult.best, evalResult.audit, run);
  if (checked && !checked.ok) return { moved: false, savedMinutes: 0 };
  if (await helpers.preferencesChanged(candidate.entry)) {
    if (typeof helpers.logPairSuperseded === 'function') {
      await helpers.logPairSuperseded(candidate.entry, evalResult.audit, checked ? checked.checked : null, run);
    }
    return { moved: false, savedMinutes: 0 };
  }

  const ok = await helpers.commitFullDayRepack({
    entry: candidate.entry,
    evalResult,
    checked: checked ? checked.checked : null,
    candidate,
    road,
    env,
    run,
  });
  return { moved: Boolean(ok), savedMinutes: ok ? road.savingMinutes : 0 };
}

function shadowSummaryRow(c) {
  return {
    visit_id: c.entry.service.id,
    from_date: c.origDate,
    to_date: c.destDate,
    to_hour: c.targetSlot.start_time,
    net_saving_min: c.netSaving,
    origin_saving_min: c.originSaving,
    dest_added_min: c.destAdded,
    shifted_neighbors: c.neighborMoves.length,
  };
}

async function processOneRepackCandidate({ cand, mode, env, run, helpers, state }) {
  const id = String(cand.entry.service.id);
  const origKey = techDayKey(cand.techId, cand.origDate);
  const destKey = techDayKey(cand.techId, cand.destDate);
  if (state.usedIds.has(id) || (run.claimedPairIds && run.claimedPairIds.has(id))) return 'skip';
  if (state.touchedDayKeys.has(origKey) || state.touchedDayKeys.has(destKey)) return 'skip';
  if (!sundayAllowed(cand.entry.service, cand.destDate, run)) return 'skip';

  const markTouched = () => {
    state.usedIds.add(id);
    state.touchedDayKeys.add(origKey);
    state.touchedDayKeys.add(destKey);
  };

  if (mode === 'shadow') {
    state.shadowMoves.push(shadowSummaryRow(cand));
    state.savedMinutes = round2(state.savedMinutes + cand.netSaving);
    markTouched();
    return 'shadow';
  }

  if (run.config.mode === 'dry_run') {
    const evalResult = buildRepackEval(cand, { savingMinutes: cand.netSaving, source: 'estimate' }, run, helpers);
    run.claimedPairIds.add(id);
    await helpers.logDryRunRepack(cand.entry.service, evalResult, cand, run);
    state.moved += 1;
    state.savedMinutes = round2(state.savedMinutes + cand.netSaving);
    markTouched();
    return 'dry_run';
  }

  if (run.totals.changed + 1 > run.config.maxChangesPerRun) return 'stop';
  try {
    const res = await executeLiveRepackCandidate(cand, env, run, helpers);
    if (res.moved) {
      state.moved += 1;
      state.savedMinutes = round2(state.savedMinutes + res.savedMinutes);
      markTouched();
    }
  } catch (err) {
    run.guardReadDegraded = true;
    logger.error(`[auto-dispatch] full-day repack failed for ${id}: ${err.message}`);
    if (typeof helpers.recordRepackError === 'function') {
      await helpers.recordRepackError(cand.entry, err, run);
    }
  }
  return 'live';
}

async function runFullDayRepackPass(run, helpers) {
  const mode = repackMode();
  if (mode === 'off' || !isEnabled(run && run.config)) {
    return { mode: 'off', candidates: 0, moved: 0, savedMinutes: 0, shadowMoves: [] };
  }
  const eligible = filterActiveEligible(run);
  if (!eligible.length) {
    return { mode, candidates: 0, moved: 0, savedMinutes: 0, shadowMoves: [] };
  }

  let candidates = [];
  const state = { moved: 0, savedMinutes: 0, shadowMoves: [], usedIds: new Set(), touchedDayKeys: new Set() };
  const techIds = [...new Set(eligible.map((e) => e.service.technician_id).filter(Boolean))];

  try {
    const env = await loadRepackEnv(db, run, techIds, eligible[0].ctx);
    candidates = await collectRepackCandidates(eligible, env, run);
    for (const cand of candidates) {
      const outcome = await processOneRepackCandidate({ cand, mode, env, run, helpers, state });
      if (outcome === 'stop') break;
    }
  } catch (err) {
    run.guardReadDegraded = true;
    logger.error(`[auto-dispatch] full-day repack pass failed: ${err.message}`);
  }

  const shadowTag = mode === 'shadow'
    ? ` shadow_would_move=${state.shadowMoves.length} shadow_moves=${JSON.stringify(state.shadowMoves)}`
    : '';
  logger.info(`[auto-dispatch] full-day-repack run=${run.runId} gate=${mode} mode=${run.config.mode} eligible=${eligible.length} candidates=${candidates.length} moved=${state.moved} saved_min=${state.savedMinutes}${shadowTag}`);
  return { mode, candidates: candidates.length, moved: state.moved, savedMinutes: state.savedMinutes, shadowMoves: state.shadowMoves };
}

module.exports = {
  FIRST_MOVE_MIN_SAVING_MINUTES,
  REPEAT_MOVE_MIN_SAVING_MINUTES,
  MAX_REPACK_CANDIDATES,
  repackMode,
  isEnabled,
  isEligibleEntry,
  runFullDayRepackPass,
  _internals: {
    hhmmToMin,
    minToHHMM,
    enumerateDates,
    resolveSharedWindowsMode,
    resolveTechDayPolicy,
    withTechRamp,
    groupEntriesByCoVisit,
    buildCandidatePref,
    makeCandidatePlannerStop,
    makeCandidateSyntheticRow,
    pickSingleStopSlot,
    solveSingleStopDay,
    runPlanDayWithDryTimeFallback,
    expandFinalRoute,
    verifyPlannedDestRoute,
    buildNeighborMoves,
    extractThreeLegs,
    confirmRepackOnRoads,
    rankRepackCandidates,
    hasSameTechCoVisitOnOrig,
    passesDestDateFilters,
    buildRepackEval,
    executeLiveRepackCandidate,
  },
};
