/**
 * TWO-WAY CROSS-DAY SWAPS (Item #5 — 4:10 AM auto-dispatch pass):
 *
 * Single-visit optimization moves one stop into an open gap on another day.
 * When two visits A (on D1) and B (on D2) on the same technician sit in each
 * other's geographic cluster, neither may have an open gap on the other day —
 * or moving alone may not clear the bar — yet trading slots (A -> D2, B -> D1)
 * drops combined drive time by 15+ minutes.
 *
 * Spend guard (critical):
 *   1. All candidate discovery, legality checks (flex window, 5-day landing
 *      floor, adjacent series neighbor fence, freeze, bounce cooldown, blackout,
 *      preferred day/time, mowing day, south-day-kept, Sunday budget, non-overlap,
 *      workload non-overload), and route drive math run on FREE straight-line
 *      arithmetic first.
 *   2. Only pairs saving >= MIN_SWAP_SAVING_MINUTES (15 min) with neither day
 *      getting worse by more than MAX_SINGLE_DAY_WORSE_MINUTES (5 min) survive.
 *   3. Survivors are sorted by highest straight-line saving and hard-capped at
 *      MAX_SWAP_CANDIDATES (5) per run BEFORE any Google road-check or
 *      proofreader call.
 *   4. At most MAX_SWAPS_PER_RUN (2) swaps are applied per run (each counts as
 *      2 changes against maxChangesPerRun).
 *   5. Both legs commit inside ONE DB transaction via applyAutoDispatchPairMove
 *      with partner exclusion so a failure on leg 2 rolls back leg 1 cleanly.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { schedulingPlanMinutesOnly } = require('../../config/feature-gates');
const arrivalRoute = require('../scheduling/arrival-route');
const techEligibility = require('../technician-eligibility');
const { toDateStr } = require('./dates');
const { HQ, resolveGeo, driveMin } = require('./geo');
const { SHIFT } = require('../scheduling/policy');
const { normalizeRampMinutes, rampFromMap } = require('../scheduling/tech-ramp');

const resolveSwapRamp = (explicitRamp, run, techId) => normalizeRampMinutes(
  explicitRamp != null ? explicitRamp : rampFromMap(run && run.rampMinutes, techId),
);
const flexTier = require('./flex-tier');
const moveRules = require('./move-rules');
const mowingDays = require('./mowing-days');
const rainTerm = require('./rain-term');
const southDayKept = require('./south-day-kept');
const { isBounceBackDate } = require('./bounce-guard');
const { checkHardDateBounds, hasSameHousePartner, movedRowsSplitSameHouse } = require('./placement-guards');
const { effectiveDayOrder } = require('../route-reorder-window-fit');
const { scoreAppointmentPlacement } = require('./scoring');
const routeModel = require('./route-model');
const { physicalStops, routeCost, routeOrderCovers } = routeModel;
const candidateSlots = require('./candidate-slots');
const {
  inBlackout, violatesPreferredDay, violatesPreferredTime, DAY_OPEN, DAY_CLOSE,
} = candidateSlots;

const cs = () => candidateSlots._internals || {};

const MIN_SWAP_SAVING_MINUTES = 15;
const MAX_SINGLE_DAY_WORSE_MINUTES = 5;
const MAX_SWAP_CANDIDATES = 5;
const MAX_SWAPS_PER_RUN = 2;
const DEFAULT_DURATION_MINUTES = 60;
const FULL_DAY_ROUTE_MINUTES = 480;

function round2(v) { return Math.round(v * 100) / 100; }

function hhmmToMin(t) {
  if (!t) return null;
  const [h, m] = String(t).split(':').map(Number);
  return Number.isNaN(h) ? null : h * 60 + (m || 0);
}

function minToHHMM(min) {
  return `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
}

function techDayKey(techId, date) {
  return `${String(techId)}|${toDateStr(date)}`;
}

function isEnabled(config) {
  return Boolean(config && config.guardMode === 'flex');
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

function buildTargetSlot(movingService, templateService, targetDate) {
  const startMin = hhmmToMin(templateService && templateService.window_start);
  if (startMin == null) return null;
  const dur = durationMinutesOf(movingService);
  const endMin = startMin + dur;
  return {
    date: targetDate,
    start_time: minToHHMM(startMin),
    end_time: minToHHMM(endMin),
    startMin,
    endMin,
    technician_id: movingService.technician_id,
  };
}

function sundayAllowed(service, targetDate, run) {
  if (!moveRules.isSundayDate(targetDate)) return true;
  if (!run || !run.config || run.config.dayRules !== true) return false;
  return !run.sundays || !run.sundays.holds(service, { date: targetDate });
}

function passesPreferenceChecks(service, prefs, targetDate, targetSlot) {
  if (!prefs) return true;
  if (inBlackout(targetDate, prefs.blackout)) return false;
  if (violatesPreferredDay(targetDate, prefs)) return false;
  if (violatesPreferredTime(targetSlot.start_time, prefs)) return false;
  if (mowingDays.isLawnCareService(service.service_type) && mowingDays.blocksDay(targetDate, prefs.mowing)) return false;
  return true;
}

function passesGuardChecks({ service, ctx, targetDate, targetSlot, origDate, run, wetDates = null }) {
  if (!flexTier.flexWindowAdmits(ctx.tierWindow, origDate, targetDate)) return false;
  if (!checkHardDateBounds(service, targetDate).ok) return false;
  const nowDate = ctx.nowDate || (run && run.nowDate) || new Date();
  if (flexTier.destinationFrozen(service, targetDate, targetSlot.start_time, nowDate, true)) return false;
  if (isBounceBackDate(ctx.recentLeftDates, targetDate)) return false;
  if (service.skip_weekends === true && cs().isWeekendDay && cs().isWeekendDay(targetDate)) return false;
  if (wetDates && wetDates.has(targetDate)) return false; // rain-term.js wetLandingDates
  return true;
}

function slotShiftBounds(shiftOf, techId, targetDate) {
  if (typeof shiftOf !== 'function' || !techId) return { openMin: DAY_OPEN, closeMin: DAY_CLOSE };
  const shift = shiftOf(techId, targetDate);
  return shift ? techEligibility.shiftBounds(shift, DAY_OPEN, DAY_CLOSE) : { openMin: DAY_OPEN, closeMin: DAY_CLOSE };
}

function canLegLandOnTarget({ entry, targetDate, targetSlot, southRule, run, absentDays = null, shiftOf = null }) {
  const { service, prefs, ctx } = entry;
  const origDate = toDateStr(service.scheduled_date);
  if (!targetSlot || !origDate || targetDate === origDate) return false;
  if (absentDays && service.technician_id && absentDays.has(`${service.technician_id}:${targetDate}`)) return false;
  const { openMin, closeMin } = slotShiftBounds(shiftOf, service.technician_id, targetDate);
  if (targetSlot.startMin < openMin || targetSlot.endMin > closeMin) return false;
  if (!sundayAllowed(service, targetDate, run)) return false;
  if (!passesGuardChecks({ service, ctx, targetDate, targetSlot, origDate, run, wetDates: entry.wetDates })) return false;
  if (!passesPreferenceChecks(service, prefs, targetDate, targetSlot)) return false;
  return !southDayKept.blocks(targetDate, southRule, service.technician_id);
}

function sharesCustomerOrSeries(a, b) {
  if (a.customer_id && b.customer_id && String(a.customer_id) === String(b.customer_id)) return true;
  const keyA = flexTier.seriesKeyOf(a);
  const keyB = flexTier.seriesKeyOf(b);
  return Boolean(keyA && keyB && String(keyA) === String(keyB));
}

function overlapsOtherStops(targetSlot, otherStops) {
  for (const stop of otherStops || []) {
    const sStart = Number.isFinite(stop.startMin) ? stop.startMin : hhmmToMin(stop.window_start);
    if (sStart == null) continue;
    const sEnd = Number.isFinite(stop.endMin)
      ? stop.endMin
      : (hhmmToMin(stop.window_end) ?? (sStart + (Number(stop.estimated_duration_minutes) || DEFAULT_DURATION_MINUTES)));
    if (targetSlot.startMin < sEnd && targetSlot.endMin > sStart) return true;
  }
  return false;
}

function toRouteStop(service, geo, slot, routeOrder = null, insertByTime = false, routeOrderIds = null) {
  const startMin = slot ? slot.startMin : hhmmToMin(service.window_start);
  const base = cs().serviceToRouteStop
    ? cs().serviceToRouteStop(service, geo, startMin, [], routeOrder, insertByTime, routeOrderIds)
    : {
      id: service.id,
      geo,
      startMin,
      route_order: routeOrder,
      window_start: slot ? slot.start_time : service.window_start,
      window_end: slot ? slot.end_time : service.window_end,
      estimated_duration_minutes: service.estimated_duration_minutes || DEFAULT_DURATION_MINUTES,
      service_type: service.service_type,
      is_recurring: service.is_recurring,
      is_callback: service.is_callback,
      followup_included: service.followup_included,
      notes: service.notes,
      visit_id: null,
      ...(insertByTime ? { insertByTime: true } : {}),
      ...(insertByTime && Array.isArray(routeOrderIds) ? { routeOrderIds } : {}),
    };
  if (slot) {
    return {
      ...base,
      startMin: slot.startMin,
      endMin: slot.endMin,
      window_start: slot.start_time,
      window_end: slot.end_time,
    };
  }
  return base;
}

function sameTechStops(stops, techId) {
  return (stops || []).filter((s) => s && s.technician_id != null && String(s.technician_id) === String(techId));
}

function validateSwapPairSlots({ entryA, entryB, stopsD1, stopsD2, southRuleA, southRuleB, run, absentDays = null, shiftOf = null }) {
  const a = entryA.service;
  const b = entryB.service;
  const dateA = toDateStr(a.scheduled_date);
  const dateB = toDateStr(b.scheduled_date);
  if (!dateA || !dateB || dateA === dateB) return null;
  if (String(a.technician_id || '') !== String(b.technician_id || '')) return null;
  if (sharesCustomerOrSeries(a, b)) return null;

  const slotAOnD2 = buildTargetSlot(a, b, dateB);
  const slotBOnD1 = buildTargetSlot(b, a, dateA);
  if (!canLegLandOnTarget({ entry: entryA, targetDate: dateB, targetSlot: slotAOnD2, southRule: southRuleA, run, absentDays, shiftOf })) return null;
  if (!canLegLandOnTarget({ entry: entryB, targetDate: dateA, targetSlot: slotBOnD1, southRule: southRuleB, run, absentDays, shiftOf })) return null;

  const otherD1 = (stopsD1 || []).filter((s) => String(s.id) !== String(a.id));
  const otherD2 = (stopsD2 || []).filter((s) => String(s.id) !== String(b.id));
  if (hasSameHousePartner(a, sameTechStops(otherD1, a.technician_id))
    || hasSameHousePartner(b, sameTechStops(otherD2, b.technician_id))) return null;
  if (overlapsOtherStops(slotBOnD1, otherD1) || overlapsOtherStops(slotAOnD2, otherD2)) return null;

  const geoA = resolveGeo(a);
  const geoB = resolveGeo(b);
  if (!geoA || !geoB) return null;
  return { dateA, dateB, slotAOnD2, slotBOnD1, otherD1, otherD2, geoA, geoB };
}

function buildSlotMetrics(slot, cost, otherCount) {
  return {
    ...slot,
    detour_minutes: cost.detourMinutes,
    total_drive_minutes: cost.driveWithMinutes,
    route_minutes: cost.routeTimeWithMinutes,
    stops_that_day: otherCount + 1,
    capability_level: 'qualified',
  };
}

function expandSwapChain(chain, otherRows, incomingRow) {
  const byId = new Map();
  const byVisitId = new Map();
  for (const r of (otherRows || [])) {
    if (!r) continue;
    byId.set(String(r.id), r);
    if (r.visit_id != null) {
      const key = String(r.visit_id);
      if (!byVisitId.has(key)) byVisitId.set(key, []);
      byVisitId.get(key).push(r);
    }
  }
  const seen = new Set();
  const out = [];
  const pushRow = (r) => {
    if (!r || seen.has(String(r.id))) return;
    seen.add(String(r.id));
    out.push(r);
  };
  for (const stop of (chain || [])) {
    if (!stop) continue;
    if (String(stop.id) === String(incomingRow.id)) {
      pushRow(incomingRow);
      continue;
    }
    if (Array.isArray(stop.coIds) && stop.coIds.length) {
      for (const cid of stop.coIds) pushRow(byId.get(String(cid)));
    } else if (stop.visit_id != null && byVisitId.has(String(stop.visit_id))) {
      for (const r of byVisitId.get(String(stop.visit_id))) pushRow(r);
    } else if (byId.has(String(stop.id))) {
      pushRow(byId.get(String(stop.id)));
    }
  }
  return out;
}

function swapChainsSplitSameHouse({
  stopsD1, stopsD2, otherD1, otherD2, a, b, slotAOnD2, slotBOnD1, afterD1Chain, afterD2Chain, useChain = false,
}) {
  const techId = a.technician_id;
  const techOtherD1 = sameTechStops(otherD1, techId);
  const techOtherD2 = sameTechStops(otherD2, techId);
  const incomingBOnD1 = { ...b, window_start: slotBOnD1.start_time, window_end: slotBOnD1.end_time, route_order: null };
  const incomingAOnD2 = { ...a, window_start: slotAOnD2.start_time, window_end: slotAOnD2.end_time, route_order: null };
  const beforeD1 = sameTechStops(stopsD1 || [...otherD1, a], techId);
  const beforeD2 = sameTechStops(stopsD2 || [...otherD2, b], techId);
  const plannedD1 = useChain ? expandSwapChain(afterD1Chain, techOtherD1, incomingBOnD1) : effectiveDayOrder([...techOtherD1, incomingBOnD1]);
  const plannedD2 = useChain ? expandSwapChain(afterD2Chain, techOtherD2, incomingAOnD2) : effectiveDayOrder([...techOtherD2, incomingAOnD2]);
  return movedRowsSplitSameHouse([...beforeD1, incomingBOnD1], plannedD1, [b.id])
    || movedRowsSplitSameHouse([...beforeD2, incomingAOnD2], plannedD2, [a.id]);
}

function evaluateStraightLineSwap({
  entryA, entryB, stopsD1, stopsD2, home = HQ, southRuleA = null, southRuleB = null,
  run = null, minSaving = MIN_SWAP_SAVING_MINUTES, maxSingleDayWorse = MAX_SINGLE_DAY_WORSE_MINUTES,
  rampExtraMinutes = null, absentDays = null, shiftOf = null,
}) {
  const valid = validateSwapPairSlots({ entryA, entryB, stopsD1, stopsD2, southRuleA, southRuleB, run, absentDays, shiftOf });
  if (!valid) return null;
  const { dateA, dateB, slotAOnD2, slotBOnD1, otherD1, otherD2, geoA, geoB } = valid;
  const a = entryA.service;
  const b = entryB.service;
  const ramp = resolveSwapRamp(rampExtraMinutes, run, a.technician_id);
  const rampOpts = { rampExtraMinutes: ramp };

  const stopABefore = toRouteStop(a, geoA, null, a.route_order, false);
  const stopBBefore = toRouteStop(b, geoB, null, b.route_order, false);
  const stopAOnD2 = toRouteStop(a, geoA, slotAOnD2, null, false);
  const stopBOnD1 = toRouteStop(b, geoB, slotBOnD1, null, false);

  const afterD1Chain = routeModel._internals.chainWithVisit(physicalStops(otherD1), stopBOnD1);
  const afterD2Chain = routeModel._internals.chainWithVisit(physicalStops(otherD2), stopAOnD2);
  if (swapChainsSplitSameHouse({ stopsD1, stopsD2, otherD1, otherD2, a, b, slotAOnD2, slotBOnD1, afterD1Chain, afterD2Chain })) {
    return null;
  }

  const beforeD1 = routeCost(otherD1, stopABefore, home, rampOpts);
  const beforeD2 = routeCost(otherD2, stopBBefore, home, rampOpts);
  const afterD1 = routeCost(otherD1, stopBOnD1, home, rampOpts);
  const afterD2 = routeCost(otherD2, stopAOnD2, home, rampOpts);

  if (afterD1.routeTimeWithMinutes > Math.max(FULL_DAY_ROUTE_MINUTES, beforeD1.routeTimeWithMinutes)) return null;
  if (afterD2.routeTimeWithMinutes > Math.max(FULL_DAY_ROUTE_MINUTES, beforeD2.routeTimeWithMinutes)) return null;

  const deltaD1 = round2(afterD1.driveWithMinutes - beforeD1.driveWithMinutes);
  const deltaD2 = round2(afterD2.driveWithMinutes - beforeD2.driveWithMinutes);
  const netSaving = round2((beforeD1.driveWithMinutes + beforeD2.driveWithMinutes)
    - (afterD1.driveWithMinutes + afterD2.driveWithMinutes));

  if (netSaving < minSaving || deltaD1 > maxSingleDayWorse || deltaD2 > maxSingleDayWorse) return null;

  return {
    techId: a.technician_id,
    rampExtraMinutes: ramp,
    dateA,
    dateB,
    entryA,
    entryB,
    currentA: {
      is_current: true,
      date: dateA,
      start_time: String(a.window_start || '').slice(0, 5),
      technician_id: a.technician_id,
      detour_minutes: beforeD1.detourMinutes,
      total_drive_minutes: beforeD1.driveWithMinutes,
      route_minutes: beforeD1.routeTimeWithMinutes,
      stops_that_day: otherD1.length + 1,
      capability_level: 'qualified',
    },
    currentB: {
      is_current: true,
      date: dateB,
      start_time: String(b.window_start || '').slice(0, 5),
      technician_id: b.technician_id,
      detour_minutes: beforeD2.detourMinutes,
      total_drive_minutes: beforeD2.driveWithMinutes,
      route_minutes: beforeD2.routeTimeWithMinutes,
      stops_that_day: otherD2.length + 1,
      capability_level: 'qualified',
    },
    slotAOnD2: buildSlotMetrics(slotAOnD2, afterD2, otherD2.length),
    slotBOnD1: buildSlotMetrics(slotBOnD1, afterD1, otherD1.length),
    beforeD1Drive: round2(beforeD1.driveWithMinutes),
    afterD1Drive: round2(afterD1.driveWithMinutes),
    beforeD2Drive: round2(beforeD2.driveWithMinutes),
    afterD2Drive: round2(afterD2.driveWithMinutes),
    beforeD1RouteMin: beforeD1.routeTimeWithMinutes,
    beforeD2RouteMin: beforeD2.routeTimeWithMinutes,
    otherD1,
    otherD2,
    stopsD1,
    stopsD2,
    deltaD1,
    deltaD2,
    netSaving,
    home,
    chains: {
      beforeD1: routeModel._internals.chainWithVisit(physicalStops(otherD1), stopABefore),
      afterD1: afterD1Chain,
      beforeD2: routeModel._internals.chainWithVisit(physicalStops(otherD2), stopBBefore),
      afterD2: afterD2Chain,
    },
    signatures: {
      d1: dayStopSignature(stopsD1),
      d2: dayStopSignature(stopsD2),
    },
  };
}

function dayStopSignature(stops) {
  return (stops || [])
    .map((s) => `${String(s.id)}:${String(s.window_start || '').slice(0, 5)}:${String(s.window_end || '').slice(0, 5)}:${s.route_order ?? ''}:${s.customer_id ?? ''}:${s.property_id ?? ''}:${s.geo?.lat ?? s.lat ?? ''}:${s.geo?.lng ?? s.lng ?? ''}:${s.technician_id ?? ''}`)
    .sort()
    .join('|');
}

function rankSwapCandidates(candidates, cap = MAX_SWAP_CANDIDATES) {
  return (candidates || [])
    .slice()
    .sort((x, y) => (y.netSaving - x.netSaving)
      || (Math.max(x.deltaD1, x.deltaD2) - Math.max(y.deltaD1, y.deltaD2))
      || String(x.entryA.service.id).localeCompare(String(y.entryA.service.id))
      || String(x.entryB.service.id).localeCompare(String(y.entryB.service.id)))
    .slice(0, cap);
}

function legKey(leg) {
  return `${leg.date}|${leg.from.lat.toFixed(5)},${leg.from.lng.toFixed(5)}|${leg.to.lat.toFixed(5)},${leg.to.lng.toFixed(5)}|${leg.departureMin}`;
}

function chainRoadLegs(chain, date, home, vanDepartureMin = SHIFT.startMinutes) {
  const located = (chain || []).filter((s) => s && s.geo);
  if (!located.length) return [];
  const legs = [];
  const firstStart = Number.isFinite(located[0].startMin) ? located[0].startMin : hhmmToMin(located[0].window_start) ?? DAY_OPEN;
  const estOut = Math.round(driveMin(home, located[0].geo));
  let dep = Math.max(Number.isFinite(vanDepartureMin) ? vanDepartureMin : SHIFT.startMinutes, firstStart - estOut);
  let prev = home;
  for (const stop of located) {
    legs.push({ date, from: prev, to: stop.geo, departureMin: dep });
    const arrival = dep + Math.round(driveMin(prev, stop.geo));
    const startMin = Number.isFinite(stop.startMin) ? stop.startMin : hhmmToMin(stop.window_start) ?? arrival;
    const dur = stop.minutes || routeModel.stopPlanningMinutes(stop);
    dep = Math.round(Math.max(arrival, startMin) + dur);
    prev = stop.geo;
  }
  legs.push({ date, from: prev, to: home, departureMin: dep });
  return legs;
}

function diffLegMultiset(beforeLegs, afterLegs) {
  const counts = new Map();
  for (const leg of beforeLegs) {
    const k = legKey(leg);
    const entry = counts.get(k) || { leg, delta: 0 };
    entry.delta -= 1;
    counts.set(k, entry);
  }
  for (const leg of afterLegs) {
    const k = legKey(leg);
    const entry = counts.get(k) || { leg, delta: 0 };
    entry.delta += 1;
    counts.set(k, entry);
  }
  return [...counts.values()].filter((e) => e.delta !== 0);
}

async function confirmSwapOnRoads(swap, { travel, config, minSaving = MIN_SWAP_SAVING_MINUTES, maxSingleDayWorse = MAX_SINGLE_DAY_WORSE_MINUTES }) {
  if (!config || config.roadCheckEnabled !== true) {
    return {
      ok: true,
      roadSource: 'estimate',
      netSaving: swap.netSaving,
      deltaD1: swap.deltaD1,
      deltaD2: swap.deltaD2,
      roadSaving: null,
    };
  }
  if (!travel) return null;
  const depMin = config.departureMinutes;
  const diff1 = diffLegMultiset(
    chainRoadLegs(swap.chains.beforeD1, swap.dateA, swap.home, depMin),
    chainRoadLegs(swap.chains.afterD1, swap.dateA, swap.home, depMin),
  );
  const diff2 = diffLegMultiset(
    chainRoadLegs(swap.chains.beforeD2, swap.dateB, swap.home, depMin),
    chainRoadLegs(swap.chains.afterD2, swap.dateB, swap.home, depMin),
  );
  const uniqueLegs = [...diff1, ...diff2].map((e) => e.leg);
  if (!uniqueLegs.length) return null;
  try {
    await travel.preload(uniqueLegs);
    const sumDiff = (diff) => {
      let total = 0;
      for (const { leg, delta } of diff) {
        const ans = travel.lookup(leg);
        if (!ans || ans.source !== 'google_traffic' || !Number.isFinite(ans.minutes)) return null;
        total += delta * ans.minutes;
      }
      return round2(total);
    };
    const roadDeltaD1 = sumDiff(diff1);
    const roadDeltaD2 = sumDiff(diff2);
    if (roadDeltaD1 == null || roadDeltaD2 == null) return null;
    const roadSaving = round2(-(roadDeltaD1 + roadDeltaD2));
    if (roadSaving < minSaving || roadDeltaD1 > maxSingleDayWorse || roadDeltaD2 > maxSingleDayWorse) return null;
    return {
      ok: true,
      roadSource: 'google',
      netSaving: roadSaving,
      deltaD1: roadDeltaD1,
      deltaD2: roadDeltaD2,
      roadSaving,
    };
  } catch (err) {
    logger.warn(`[auto-dispatch] two-way swap road check failed (fail closed): ${err.message}`);
    return null;
  }
}

function swapConstraintNote({ partner, fromDate, toDate, swap, road }) {
  return {
    two_way_swap: {
      partner_id: String(partner.id),
      from_date: fromDate,
      to_date: toDate,
      straight_line_saving_minutes: swap.netSaving,
      road_saving_minutes: road.roadSaving,
      net_saving_minutes: road.netSaving,
      day1_delta_minutes: road.deltaD1,
      day2_delta_minutes: road.deltaD2,
      road_source: road.roadSource,
    },
  };
}

function buildSwapLegEval({ entry, measuredCurrent, targetSlot, partner, fromDate, toDate, swap, road, run, helpers }) {
  const { service, prefs, ctx } = entry;
  const current = (entry.evalResult && entry.evalResult.current) || measuredCurrent || {
    is_current: true,
    date: fromDate,
    start_time: String(service.window_start || '').slice(0, 5),
    technician_id: service.technician_id,
    detour_minutes: 0,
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
  const note = swapConstraintNote({ partner, fromDate, toDate, swap, road });
  const hasGoogleRoad = Boolean(road && road.roadSource === 'google' && road.roadSaving != null && Number.isFinite(Number(road.roadSaving)));
  const routeMetrics = {
    ...(built.routeMetrics || {}),
    pair_saving_minutes: road.netSaving,
    ...(hasGoogleRoad
      ? { road: { source: 'google', saving_minutes: Number(road.roadSaving), pair_combined: true } }
      : {}),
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
      prefsSnapshot: prefs.raw_snapshot,
      routeMetrics,
      constraints: { ...built.constraints, ...note },
    },
  };
}

async function loadSwapEligibility(techIds, allDates, run) {
  const absentDays = allDates.length && typeof techEligibility.absentTechDays === 'function'
    ? await techEligibility.absentTechDays(db, {
      dateFrom: allDates[0],
      dateTo: allDates[allDates.length - 1],
      technicianIds: techIds,
    })
    : null;
  const shiftOf = typeof techEligibility.loadTechShifts === 'function'
    ? await techEligibility.loadTechShifts(db, { technicianIds: techIds, now: run && run.nowDate })
    : null;
  return { absentDays, shiftOf };
}

async function collectCandidatePairs(eligibleEntries, run) {
  const byTech = new Map();
  for (const entry of eligibleEntries) {
    const key = String(entry.service.technician_id);
    if (!byTech.has(key)) byTech.set(key, []);
    byTech.get(key).push(entry);
  }
  const techIds = [...byTech.keys()].filter((k) => byTech.get(k).length >= 2);
  if (!techIds.length) return [];

  const allDates = [...new Set(eligibleEntries.map((e) => toDateStr(e.service.scheduled_date)).filter(Boolean))].sort();
  const dayStopRows = await cs().loadDayStopRows(db, { technicianIds: techIds, dates: allDates, excludeIds: [] });
  const { absentDays, shiftOf } = await loadSwapEligibility(techIds, allDates, run);
  const firstCtx = eligibleEntries[0].ctx;
  if (typeof cs().loadStartPoints === 'function') await cs().loadStartPoints(firstCtx, techIds);

  const southRuleById = new Map();
  for (const entry of eligibleEntries) {
    southRuleById.set(String(entry.service.id), await southDayKept.ruleFor(entry.service, entry.ctx));
    entry.wetDates = await rainTerm.wetLandingDates(run.rainTerm, entry.service, run);
  }

  const stopsByTechDay = new Map();
  for (const techId of techIds) {
    for (const date of allDates) {
      stopsByTechDay.set(techDayKey(techId, date), cs().stopsForTechDay(dayStopRows, techId, date));
    }
  }

  const candidates = [];
  for (const techId of techIds) {
    const list = byTech.get(techId);
    const home = typeof cs().homeFor === 'function' ? cs().homeFor(firstCtx, techId) : HQ;
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        const entryA = list[i];
        const entryB = list[j];
        const stopsD1 = stopsByTechDay.get(techDayKey(techId, entryA.service.scheduled_date)) || [];
        const stopsD2 = stopsByTechDay.get(techDayKey(techId, entryB.service.scheduled_date)) || [];
        const candidate = evaluateStraightLineSwap({
          entryA,
          entryB,
          stopsD1,
          stopsD2,
          home,
          southRuleA: southRuleById.get(String(entryA.service.id)) || null,
          southRuleB: southRuleById.get(String(entryB.service.id)) || null,
          run,
          absentDays,
          shiftOf,
        });
        if (candidate) candidates.push(candidate);
      }
    }
  }
  return rankSwapCandidates(candidates, MAX_SWAP_CANDIDATES);
}

async function proofreadSwapPair(entryA, entryB, evalA, evalB, run, helpers) {
  const checkedA = await helpers.checkProofreader(entryA, evalA.best, evalA.audit, run);
  if (checkedA && !checkedA.ok) return { ok: false };
  const checkedB = await helpers.checkProofreader(entryB, evalB.best, evalB.audit, run);
  if (checkedB && !checkedB.ok) return { ok: false };
  const [changedA, changedB] = await Promise.all([
    helpers.preferencesChanged(entryA),
    helpers.preferencesChanged(entryB),
  ]);
  if (changedA || changedB) {
    if (typeof helpers.logPairSuperseded === 'function') {
      if (changedA) await helpers.logPairSuperseded(entryA, evalA.audit, checkedA ? checkedA.checked : null, run);
      if (changedB) await helpers.logPairSuperseded(entryB, evalB.audit, checkedB ? checkedB.checked : null, run);
    }
    return { ok: false };
  }
  return { ok: true, checkedA: checkedA ? checkedA.checked : null, checkedB: checkedB ? checkedB.checked : null };
}

async function verifySwapDaysInTrx(trx, swap) {
  if (swap.techId && typeof techEligibility.absentTechDays === 'function') {
    const dateFrom = swap.dateA < swap.dateB ? swap.dateA : swap.dateB;
    const dateTo = swap.dateA < swap.dateB ? swap.dateB : swap.dateA;
    const absent = await techEligibility.absentTechDays(trx, { dateFrom, dateTo, technicianIds: [swap.techId] });
    if (absent.has(`${swap.techId}:${swap.dateA}`) || absent.has(`${swap.techId}:${swap.dateB}`)) return false;
  }
  const rowsD1 = await cs().loadDayStopRows(trx, { technicianIds: [swap.techId], dates: [swap.dateA], excludeIds: [] });
  const rowsD2 = await cs().loadDayStopRows(trx, { technicianIds: [swap.techId], dates: [swap.dateB], excludeIds: [] });
  return dayStopSignature(cs().stopsForTechDay(rowsD1, swap.techId, swap.dateA)) === swap.signatures.d1
    && dayStopSignature(cs().stopsForTechDay(rowsD2, swap.techId, swap.dateB)) === swap.signatures.d2;
}

function activeRouteOrderIds(routeOrder, rows, targetId) {
  if (!Array.isArray(routeOrder)) return null;
  const completed = new Set((rows || []).filter((r) => r && r.status === 'completed').map((r) => String(r.id)));
  const active = routeOrder.filter((id) => id === targetId || !completed.has(String(id)));
  return active.map((id) => (id === targetId ? '__candidate__' : String(id)));
}

function buildProspectiveStop(service, geo, dur) {
  return {
    lat: geo.lat,
    lng: geo.lng,
    estimated_duration_minutes: dur,
    service_type: service.service_type,
    ...(service.is_recurring === true ? { is_recurring: true } : {}),
    ...(service.is_callback === true ? { is_callback: true } : {}),
    followup_included: service.followup_included,
    notes: service.notes,
  };
}

async function certifyLegArrival({ incoming, outgoing, destDate, targetSlot, techId, run, shiftOf }) {
  const geo = resolveGeo(incoming);
  if (!geo) return { ok: false, routeOrderIds: null };
  const arrivalMode = Boolean(run && run.config && run.config.arrivalSearch === 'true');
  const dur = incoming.estimated_duration_minutes || DEFAULT_DURATION_MINUTES;
  const context = await arrivalRoute.loadArrivalRouteContext({
    date: destDate,
    technicianId: techId,
    now: run.nowDate,
    preserveCapacity: arrivalMode,
    planningMinutes: !arrivalMode || schedulingPlanMinutesOnly(),
    startPoints: arrivalMode,
    vanDepartureMin: arrivalMode ? run.config.departureMinutes : undefined,
    prospective: buildProspectiveStop(incoming, geo, dur),
  });
  if (!context) return { ok: false, routeOrderIds: null };
  const rowsWithoutOutgoing = (context.rows || []).filter((r) => String(r.id) !== String(outgoing.id));
  const contextWithoutOutgoing = { ...context, rows: rowsWithoutOutgoing };
  const shift = typeof shiftOf === 'function' ? shiftOf(techId, destDate) : null;
  const shiftEndMin = shift && shift.endMin != null
    ? techEligibility.shiftBounds(shift, SHIFT.startMinutes, SHIFT.endMinutes).closeMin
    : undefined;
  const canInsert = Boolean(cs().canPlaceInRoute && cs().canPlaceInRoute([])) && !arrivalRoute.hasInsertionIncompatibleRow(contextWithoutOutgoing);
  const fit = arrivalRoute.evaluateArrivalPlacement(contextWithoutOutgoing, {
    windowStart: targetSlot.start_time,
    windowEnd: targetSlot.end_time,
    durationMinutes: dur,
    bufferMinutes: 0,
    allowInsertion: canInsert,
    insertionMargin: canInsert,
    preserveExistingOrder: true,
    ...(shiftEndMin != null ? { shiftEndMin } : {}),
  });
  if (!fit || !fit.feasible) return { ok: false, routeOrderIds: null };
  const routeOrderIds = canInsert
    ? activeRouteOrderIds(fit.routeOrder, rowsWithoutOutgoing, contextWithoutOutgoing.target.id)
    : null;
  return { ok: true, routeOrderIds };
}

function rescoreCertifiedSwap(swap, routeOrderIdsA, routeOrderIdsB, { minSaving = MIN_SWAP_SAVING_MINUTES, maxSingleDayWorse = MAX_SINGLE_DAY_WORSE_MINUTES } = {}) {
  const otherD1 = swap.otherD1 || [];
  const otherD2 = swap.otherD2 || [];
  if (routeOrderIdsA && !routeOrderCovers(otherD2, routeOrderIdsA)) return null;
  if (routeOrderIdsB && !routeOrderCovers(otherD1, routeOrderIdsB)) return null;

  const a = swap.entryA.service;
  const b = swap.entryB.service;
  const geoA = resolveGeo(a);
  const geoB = resolveGeo(b);
  const stopAOnD2 = toRouteStop(a, geoA, swap.slotAOnD2, null, Boolean(routeOrderIdsA), routeOrderIdsA);
  const stopBOnD1 = toRouteStop(b, geoB, swap.slotBOnD1, null, Boolean(routeOrderIdsB), routeOrderIdsB);

  const rampOpts = { rampExtraMinutes: normalizeRampMinutes(swap.rampExtraMinutes) };
  const afterD1 = routeCost(otherD1, stopBOnD1, swap.home, rampOpts);
  const afterD2 = routeCost(otherD2, stopAOnD2, swap.home, rampOpts);
  if (afterD1.routeTimeWithMinutes > Math.max(FULL_DAY_ROUTE_MINUTES, swap.beforeD1RouteMin || 0)) return null;
  if (afterD2.routeTimeWithMinutes > Math.max(FULL_DAY_ROUTE_MINUTES, swap.beforeD2RouteMin || 0)) return null;

  const deltaD1 = round2(afterD1.driveWithMinutes - swap.beforeD1Drive);
  const deltaD2 = round2(afterD2.driveWithMinutes - swap.beforeD2Drive);
  const netSaving = round2((swap.beforeD1Drive + swap.beforeD2Drive)
    - (afterD1.driveWithMinutes + afterD2.driveWithMinutes));
  if (netSaving < minSaving || deltaD1 > maxSingleDayWorse || deltaD2 > maxSingleDayWorse) return null;

  const afterD1Chain = routeModel._internals.chainWithVisit(physicalStops(otherD1), stopBOnD1);
  const afterD2Chain = routeModel._internals.chainWithVisit(physicalStops(otherD2), stopAOnD2);
  if (swapChainsSplitSameHouse({
    stopsD1: swap.stopsD1, stopsD2: swap.stopsD2, otherD1, otherD2, a, b,
    slotAOnD2: swap.slotAOnD2, slotBOnD1: swap.slotBOnD1, afterD1Chain, afterD2Chain, useChain: true,
  })) return null;

  return {
    ...swap,
    slotAOnD2: { ...buildSlotMetrics(swap.slotAOnD2, afterD2, otherD2.length), ...(routeOrderIdsA ? { route_order_ids: routeOrderIdsA } : {}) },
    slotBOnD1: { ...buildSlotMetrics(swap.slotBOnD1, afterD1, otherD1.length), ...(routeOrderIdsB ? { route_order_ids: routeOrderIdsB } : {}) },
    afterD1Drive: round2(afterD1.driveWithMinutes),
    afterD2Drive: round2(afterD2.driveWithMinutes),
    deltaD1,
    deltaD2,
    netSaving,
    chains: {
      ...swap.chains,
      afterD1: afterD1Chain,
      afterD2: afterD2Chain,
    },
  };
}

async function certifySwapArrivalOrders(swap, run) {
  const shiftOf = await techEligibility.loadTechShifts(db, { technicianIds: [swap.techId], now: run.nowDate });
  const [certA, certB] = await Promise.all([
    certifyLegArrival({
      incoming: swap.entryA.service, outgoing: swap.entryB.service,
      destDate: swap.dateB, targetSlot: swap.slotAOnD2, techId: swap.techId, run, shiftOf,
    }),
    certifyLegArrival({
      incoming: swap.entryB.service, outgoing: swap.entryA.service,
      destDate: swap.dateA, targetSlot: swap.slotBOnD1, techId: swap.techId, run, shiftOf,
    }),
  ]);
  if (!certA.ok || !certB.ok) return null;
  return rescoreCertifiedSwap(swap, certA.routeOrderIds, certB.routeOrderIds);
}

async function executeOneSwapCandidate(rawSwap, run, helpers) {
  const swap = await certifySwapArrivalOrders(rawSwap, run);
  if (!swap) return { swapped: false, savedMinutes: 0 };

  const road = await confirmSwapOnRoads(swap, { travel: run.roadTravel, config: run.config });
  if (!road) return { swapped: false, savedMinutes: 0 };

  const evalA = buildSwapLegEval({
    entry: swap.entryA, measuredCurrent: swap.currentA, targetSlot: swap.slotAOnD2, partner: swap.entryB.service,
    fromDate: swap.dateA, toDate: swap.dateB, swap, road, run, helpers,
  });
  const evalB = buildSwapLegEval({
    entry: swap.entryB, measuredCurrent: swap.currentB, targetSlot: swap.slotBOnD1, partner: swap.entryA.service,
    fromDate: swap.dateB, toDate: swap.dateA, swap, road, run, helpers,
  });

  if (run.config.mode === 'dry_run') {
    run.claimedPairIds.add(String(swap.entryA.service.id));
    run.claimedPairIds.add(String(swap.entryB.service.id));
    await helpers.logDryRunSwap(swap.entryA.service, evalA, swap, road, run);
    await helpers.logDryRunSwap(swap.entryB.service, evalB, swap, road, run);
    return { swapped: true, savedMinutes: road.netSaving };
  }

  if (!(await helpers.recheckPairEntry(swap.entryA, run)) || !(await helpers.recheckPairEntry(swap.entryB, run))) {
    return { swapped: false, savedMinutes: 0 };
  }

  const proof = await proofreadSwapPair(swap.entryA, swap.entryB, evalA, evalB, run, helpers);
  if (!proof.ok) return { swapped: false, savedMinutes: 0 };

  const ok = await helpers.commitAtomicSwap({
    entryA: swap.entryA,
    evalA,
    checkedA: proof.checkedA,
    entryB: swap.entryB,
    evalB,
    checkedB: proof.checkedB,
    swap,
    road,
    verifySourceInTrx: (trx) => verifySwapDaysInTrx(trx, swap),
    run,
  });
  return { swapped: Boolean(ok), savedMinutes: ok ? road.netSaving : 0 };
}

function filterActiveEligible(run) {
  const entries = [];
  if (!run || !run.swapEligible) return entries;
  for (const [id, entry] of run.swapEligible.entries()) {
    if (run.claimedPairIds && run.claimedPairIds.has(id)) continue;
    if (run.quarantinedIds && run.quarantinedIds.has(id)) continue;
    entries.push(entry);
  }
  return entries;
}

function isClaimedOrUsed(idA, idB, usedIds, run) {
  if (usedIds.has(idA) || usedIds.has(idB)) return true;
  return Boolean(run.claimedPairIds && (run.claimedPairIds.has(idA) || run.claimedPairIds.has(idB)));
}

function swapSundaysAllowedNow(swap, run) {
  return sundayAllowed(swap.entryA.service, swap.dateB, run)
    && sundayAllowed(swap.entryB.service, swap.dateA, run);
}

async function runTwoWaySwapPass(run, helpers) {
  if (!isEnabled(run && run.config)) return { candidates: 0, swapped: 0, savedMinutes: 0 };
  const eligible = filterActiveEligible(run);
  if (eligible.length < 2) return { candidates: 0, swapped: 0, savedMinutes: 0 };

  let candidates = [];
  let swapped = 0;
  let savedMinutes = 0;
  try {
    candidates = await collectCandidatePairs(eligible, run);
    const usedIds = new Set();
    const touchedDayKeys = new Set();
    for (const swap of candidates) {
      if (swapped >= MAX_SWAPS_PER_RUN) break;
      if (run.config.mode === 'apply' && run.totals.changed + 2 > run.config.maxChangesPerRun) break;
      const idA = String(swap.entryA.service.id);
      const idB = String(swap.entryB.service.id);
      const dayKeyA = techDayKey(swap.techId, swap.dateA);
      const dayKeyB = techDayKey(swap.techId, swap.dateB);
      if (isClaimedOrUsed(idA, idB, usedIds, run)) continue;
      if (touchedDayKeys.has(dayKeyA) || touchedDayKeys.has(dayKeyB)) continue;
      if (!swapSundaysAllowedNow(swap, run)) continue;
      try {
        const res = await executeOneSwapCandidate(swap, run, helpers);
        if (res.swapped) {
          swapped += 1;
          savedMinutes = round2(savedMinutes + res.savedMinutes);
          usedIds.add(idA);
          usedIds.add(idB);
          touchedDayKeys.add(dayKeyA);
          touchedDayKeys.add(dayKeyB);
        }
      } catch (err) {
        run.guardReadDegraded = true;
        logger.error(`[auto-dispatch] two-way swap failed for ${idA}<->${idB}: ${err.message}`);
        if (typeof helpers.recordPairError === 'function') {
          await helpers.recordPairError(swap.entryA, swap.entryB, err, run);
        }
      }
    }
  } catch (err) {
    run.guardReadDegraded = true;
    logger.error(`[auto-dispatch] two-way swap pass failed: ${err.message}`);
  }
  logger.info(`[auto-dispatch] two-way-swap run=${run.runId} mode=${run.config.mode} eligible=${eligible.length} candidates=${candidates.length} swapped=${swapped} saved_min=${savedMinutes}`);
  return { candidates: candidates.length, swapped, savedMinutes };
}

module.exports = {
  MIN_SWAP_SAVING_MINUTES,
  MAX_SINGLE_DAY_WORSE_MINUTES,
  MAX_SWAP_CANDIDATES,
  MAX_SWAPS_PER_RUN,
  isEnabled,
  isEligibleEntry,
  runTwoWaySwapPass,
  _internals: {
    buildTargetSlot,
    buildSwapLegEval,
    canLegLandOnTarget,
    overlapsOtherStops,
    evaluateStraightLineSwap,
    rankSwapCandidates,
    chainRoadLegs,
    diffLegMultiset,
    confirmSwapOnRoads,
    swapConstraintNote,
    dayStopSignature,
    collectCandidatePairs,
    verifySwapDaysInTrx,
    certifySwapArrivalOrders,
    rescoreCertifiedSwap,
    executeOneSwapCandidate,
  },
};
