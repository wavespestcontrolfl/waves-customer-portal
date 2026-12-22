/**
 * ROAD CHECK — the drive floor, asked again on real roads.
 *
 * Owner 2026-10-09 ("drive time yes"): auto-dispatch scores every slot on a
 * straight-line model (route-model.js). The model decides which slots are
 * worth a look; before a visit moves for a drive saving, the saving is
 * measured again on Google's traffic-aware route matrix, at the hour of each
 * placement. A move whose real-road saving is under
 * config.minDayMoveDriveSavingMinutes does not happen.
 *
 * What is priced: the three legs the model's own detour is made of
 * (route-model.js routeCost `neighbours`), for the slot the visit has now
 * and for the slot it would take: stop before -> visit, visit -> stop after,
 * and the drive the van makes anyway (before -> after). Detour = in + out -
 * base, on both days.
 *
 * Only an ordinary move is checked. A visit that cannot stay where it is (no
 * arrival time yet, or in conflict) is not: it has to move, and its drive
 * ceiling stays on the model.
 *
 * The check can only stop a move, never cause one. A placement whose legs do
 * not ALL come back from Google keeps the model's answer (`source:
 * 'estimate'`), so an outage or a spent allowance changes nothing.
 *
 * Spend is bounded per run: one travel object for the whole run (it keeps
 * every answer, so pass 2 re-asks nothing), slots measured one at a time and
 * at most ROAD_CHECK_SLOTS for a visit (six legs when the best slot passes),
 * config.roadCheckMaxElements legs in all, and a budget of its own so it
 * never draws on customer booking's.
 *
 * Behind GATE_AUTO_DISPATCH_ROAD_CHECK (config.roadCheckEnabled).
 */
const logger = require('../logger');

// The legs of one placement, carried on the placement object under a symbol
// so they never reach an audit row or a JSON body.
const ROAD_LEGS = Symbol('autoDispatchRoadLegs');
// The road answer for a slot, carried the same way to the audit builder.
const ROAD_RESULT = Symbol('autoDispatchRoadResult');

const ROAD_CHECK_SLOTS = 3;
const RUN_DEADLINE_MS = 20 * 60 * 1000;
// This run's own allowance window (route-optimizer resets it every 15 min);
// the per-run element cap below is the real bound.
const roadCheckBudget = { resetAt: 0, requests: 0, elements: 0, maxRequests: 2000, maxElements: 2000 };

function round2(v) { return Math.round(v * 100) / 100; }

// candidate-slots.js: the legs of a placement scored on the shared model.
function roadLegsOf(cost, date, startMin) {
  if (!cost || !cost.neighbours || !Number.isFinite(startMin)) return null;
  return { ...cost.neighbours, date: String(date), startMin };
}

function createRunTravel(config, { travelFactory } = {}) {
  if (travelFactory) return travelFactory();
  const RouteOptimizer = require('../route-optimizer');
  const maxElements = config.roadCheckMaxElements;
  return RouteOptimizer.createSchedulingTravel({
    maxRequests: maxElements, maxElements, budgetMs: RUN_DEADLINE_MS, sharedBudget: roadCheckBudget,
  });
}

// Owner 2026-10-28, Google cost "way too high": pass 1 would price every
// qualifying visit, but the per-run change cap then holds most of them (10-27:
// 44 moves checked, 34 held). So in apply mode only pass 2 asks Google, for a
// move about to be written. Needs the road check itself on; a dry run asks in
// pass 1.
function deferredToApply(config) {
  return config.roadCheckEnabled === true && config.mode === 'apply';
}

// The reader a pass 1 evaluation gets (null = the model alone).
function pass1Travel(config, travel) {
  return deferredToApply(config) ? null : travel;
}

function legsFor(place) {
  const g = place && place[ROAD_LEGS];
  if (!g) return null;
  // Spend guard: never call paid Google Routes API on legs entering or leaving
  // a located calendar reminder / drive-by; keep those on the $0 model.
  if (g.prev?.isLocatedBlock || g.next?.isLocatedBlock) return null;
  // One departure for the three legs: the traffic at the hour of the visit.
  const leg = (from, to) => ({ date: g.date, from, to, departureMin: g.startMin });
  return [leg(g.prev, g.stop), leg(g.stop, g.next), leg(g.prev, g.next)];
}

function sameCoords(a, b) {
  return Boolean(a && b
    && Number.isFinite(Number(a.lat)) && Number.isFinite(Number(b.lat))
    && Number.isFinite(Number(a.lng)) && Number.isFinite(Number(b.lng))
    && Math.abs(Number(a.lat) - Number(b.lat)) < 1e-5
    && Math.abs(Number(a.lng) - Number(b.lng)) < 1e-5);
}

// When a stop sits directly adjacent to another stop at the exact same
// coordinates (e.g. same-tech co-visit at one premise), its marginal road
// detour is identically 0 on every road network (drive(X,X) = 0, so
// in + out - base = 0) with zero Google API elements consumed.
function isZeroDriveAdjacentStop(place) {
  const g = place && place[ROAD_LEGS];
  if (!g) return false;
  return sameCoords(g.prev, g.stop) || sameCoords(g.stop, g.next);
}

// Real-road detour of one placement, or null when Google did not answer
// every leg. Short-circuits to 0 (no API call) when adjacent to same coords
// unless `forceLookup` is true (nearby distinct units that happen to share a geocode).
async function roadDetour(place, travel, { forceLookup = false } = {}) {
  if (!forceLookup && isZeroDriveAdjacentStop(place)) return 0;
  const legs = legsFor(place);
  if (!legs) return null;
  await travel.preload(legs);
  const minutes = legs.map((leg) => travel.lookup(leg)).map((a) => (a && a.source === 'google_traffic' && Number.isFinite(a.minutes) ? a.minutes : null));
  if (minutes.some((m) => m == null)) return null;
  return Math.max(0, minutes[0] + minutes[1] - minutes[2]);
}

// { saving_minutes, current_detour_minutes, candidate_detour_minutes, source }
// or null when either side has no road answer.
async function roadSaving(current, cand, travel, opts = {}) {
  const now = await roadDetour(current, travel, opts);
  if (now == null) return null;
  const then = await roadDetour(cand, travel, opts);
  if (then == null) return null;
  return {
    saving_minutes: round2(now - then), current_detour_minutes: now, candidate_detour_minutes: then, source: 'google',
  };
}

// Adjacent same-premise co-visit pairing (`cand.detour_minutes === 0`,
// `adjacent_same_tech_co_visit !== false`): because the destination sits at the
// exact same coordinates as an adjacent partner stop, candidate detour is
// identically 0 and any real-road current detour is >= 0, so saving >= 0 holds
// with ZERO Google Routes API calls ($0 incremental spend).
function zeroSpendPairingResult(current, row) {
  if (!row || !row.byCoVisitPairing || !row.cand) return null;
  if (row.cand.detour_minutes == null || !Number.isFinite(Number(row.cand.detour_minutes)) || Number(row.cand.detour_minutes) !== 0) return null;
  if (row.cand.adjacent_same_tech_co_visit !== true) return null;
  const legs = row.cand[ROAD_LEGS];
  if (legs && !isZeroDriveAdjacentStop(row.cand)) return null;
  const cur = round2(Math.max(0, Number(current && current.detour_minutes) || 0));
  return {
    saving_minutes: cur,
    current_detour_minutes: cur,
    candidate_detour_minutes: 0,
    source: 'same_premise_zero_detour',
  };
}

// The check can measure this visit at all: gate on, a floor to hold, and a
// current placement whose drive the model can see.
function measurable({ current, config, travel }) {
  return !!(config.roadCheckEnabled && travel && (config.minDayMoveDriveSavingMinutes || 0) > 0 && !current.detour_group_blind);
}

// A visit in conflict moves whatever the roads say (its repair is exempt).
// The ordinary move it would make once the conflict is gone (`normalBest`,
// the dry run's "after the overlapping visit moves" row) is held to the
// floor on real roads like any other ordinary move: failing it, the visit
// has no such move (Codex #6264 r2).
// A nonpositive-gain minutes-rule move OR a pairing-only move MUST have real
// Google road confirmation; never commit either on an unconfirmed straight-line
// estimate alone.
function needsConfirmedRoad(row) {
  return Boolean(row && ((row.byMinutes && !(row.gain > 0)) || row.byCoVisitPairing || row.byNearbyMultiProperty));
}

function resolveRoadPairingFlags(row, road, baseFloor) {
  const belowFloor = Boolean(road && road.saving_minutes < baseFloor);
  const reliedOnCoVisit = Boolean(row.byCoVisitPairing || (row.pairingEligible && belowFloor));
  const reliedOnNearby = Boolean(!reliedOnCoVisit && (row.byNearbyMultiProperty || (row.nearbyPairingEligible && belowFloor)));
  const effectiveFloor = row.pairingEligible || row.nearbyPairingEligible ? 0 : baseFloor;
  return { reliedOnCoVisit, reliedOnNearby, effectiveFloor };
}

function applyRoadPairingCand(cand, { reliedOnCoVisit, reliedOnNearby }) {
  if (reliedOnCoVisit) {
    return { ...cand, co_visit_pairing_required: true, co_visit_adjacency_required: true, co_visit_pairing_applied: true };
  }
  if (reliedOnNearby) {
    return { ...cand, nearby_multi_property_pairing_required: true, nearby_multi_property_adjacency_required: true, nearby_multi_property_pairing_applied: true };
  }
  return cand;
}

function dropNormalBest(ranked) {
  const {
    normalBest: _slot,
    normalBestScore: _score,
    normalBestMinutesFloor: _floor,
    normalBestNeedsRoad: _needs,
    normalBestByCoVisitPairing: _pair,
    normalBestPairingEligible: _pairElig,
    normalBestByNearbyMultiProperty: _nearbyPair,
    normalBestNearbyPairingEligible: _nearbyElig,
    ...rest
  } = ranked;
  return rest;
}

function settledProjection(ranked, row, road, rowFloor) {
  const { reliedOnCoVisit, reliedOnNearby } = resolveRoadPairingFlags(row, road, rowFloor);
  return {
    ...dropNormalBest(ranked),
    normalBest: {
      ...applyRoadPairingCand(row.cand, { reliedOnCoVisit, reliedOnNearby }),
      [ROAD_RESULT]: road || { source: 'estimate' },
    },
    normalBestScore: row.sc,
    ...(row.byMinutes && !reliedOnCoVisit && !reliedOnNearby ? { normalBestMinutesFloor: rowFloor } : {}),
    ...(needsConfirmedRoad(row) ? { normalBestNeedsRoad: true } : {}),
    ...(reliedOnCoVisit ? { normalBestByCoVisitPairing: true } : {}),
    ...(row.pairingEligible ? { normalBestPairingEligible: true } : {}),
    ...(reliedOnNearby ? { normalBestByNearbyMultiProperty: true } : {}),
    ...(row.nearbyPairingEligible ? { normalBestNearbyPairingEligible: true } : {}),
  };
}

function projectionRows(ranked) {
  if (Array.isArray(ranked.normalRankedRows) && ranked.normalRankedRows.length) return ranked.normalRankedRows;
  return [{
    cand: ranked.normalBest,
    sc: ranked.normalBestScore,
    gain: ranked.normalBestNeedsRoad ? 0 : 1,
    byMinutes: Boolean(ranked.normalBestMinutesFloor || ranked.normalBestNeedsRoad),
    byCoVisitPairing: Boolean(ranked.normalBestByCoVisitPairing),
    pairingEligible: Boolean(ranked.normalBestPairingEligible || ranked.normalBestByCoVisitPairing),
    byNearbyMultiProperty: Boolean(ranked.normalBestByNearbyMultiProperty),
    nearbyPairingEligible: Boolean(ranked.normalBestNearbyPairingEligible || ranked.normalBestByNearbyMultiProperty),
  }];
}

function projectionFloor(row, floor, ranked, ctx) {
  if (row.byCoVisitPairing || row.byNearbyMultiProperty) return 0;
  if (!row.byMinutes) return floor;
  const moveRules = require('./move-rules');
  return Math.max(floor, ranked.normalBestMinutesFloor || 0, moveRules.minutesRuleFloor(ctx.service, ctx.config));
}

async function withProjectionChecked(ranked, ctx) {
  const isOverlap = Boolean(ctx.current && ctx.current.conflict && ctx.current.conflict.kind === 'overlap');
  if (!ranked.normalBest || !isOverlap || ctx.config.mode === 'apply') return ranked;
  const moveRules = require('./move-rules');
  const floor = ctx.config.minDayMoveDriveSavingMinutes || 0;
  const rows = projectionRows(ranked);
  const top = rows.slice(0, ROAD_CHECK_SLOTS);
  const fallback = fallbackSlotAfter(rows, moveRules.isSundayDate);
  let allUnavailable = true;
  try {
    for (let i = 0; i < top.length; i += 1) {
      const row = nextSlotToCheck(top, i, allUnavailable, fallback);
      const zeroSpend = zeroSpendPairingResult(ctx.current, row);
      const forceLookup = Boolean(row.byNearbyMultiProperty || row.nearbyPairingEligible);
      const road = zeroSpend || await roadSavingOrNull(ctx.current, row.cand, ctx.travel, { forceLookup });
      if (road) allUnavailable = false;
      const requireRoad = needsConfirmedRoad(row);
      const baseFloor = projectionFloor(row, floor, ranked, ctx);
      const { effectiveFloor } = resolveRoadPairingFlags(row, road, baseFloor);
      if ((!road && !requireRoad) || (road && road.saving_minutes >= effectiveFloor)) {
        return settledProjection(ranked, row, road, baseFloor);
      }
    }
    return dropNormalBest(ranked);
  } catch (err) {
    logger.warn(`[auto-dispatch] road check failed (model kept): ${err.message}`);
    return (ranked.normalBestNeedsRoad || ranked.normalBestByCoVisitPairing || ranked.normalBestByNearbyMultiProperty)
      ? dropNormalBest(ranked)
      : ranked;
  }
}

const withRoad = (row, road) => ({ ...row, cand: { ...row.cand, [ROAD_RESULT]: road || { source: 'estimate' } } });

/**
 * Confirm a ranked result (move-rules.js rankCandidates) on real roads.
 * Returns `ranked` unchanged when the check does not apply; when Google has
 * no answer for the best slot the model's result stands, marked as the
 * estimate. Otherwise the top slots are measured one
 * at a time, best first, and the first that keeps the floor becomes `best`
 * (a slot Google cannot answer for passes on the model's number). The
 * SLOT_TAKEN fallback list is then that one slot: apply.js re-evaluates the
 * visit after a refusal, which runs this check again. When every measured
 * slot fails, nothing qualifies and `roadFailed` names the reason (index.js
 * noMoveReason), with the best slot's numbers in the audit row.
 * Never throws: a failure keeps the model's answer.
 */
// Find the first score-bar/positive-gain candidate after ROAD_CHECK_SLOTS in
// the same Sunday tier. Only substituted for the final check slot when every
// earlier nonpositive-gain slot had no Google road measurement, so normal road
// runs still check the 3rd-ranked slot while unavailable runs stay bounded at
// ROAD_CHECK_SLOTS and never approve a fallback unchecked.
function fallbackSlotAfter(rankedRows, isSundayDate) {
  const top = (rankedRows || []).slice(0, ROAD_CHECK_SLOTS);
  if (top.length < ROAD_CHECK_SLOTS || !top.every(needsConfirmedRoad)) return null;
  const tierSunday = isSundayDate(top[top.length - 1].cand && top[top.length - 1].cand.date);
  return (rankedRows || []).slice(ROAD_CHECK_SLOTS)
    .find((row) => !needsConfirmedRoad(row) && isSundayDate(row.cand && row.cand.date) === tierSunday) || null;
}

function evaluatedRoadSlot(row, road, baseFloor) {
  const { reliedOnCoVisit, reliedOnNearby, effectiveFloor } = resolveRoadPairingFlags(row, road, baseFloor);
  const withFlag = (reliedOnCoVisit || reliedOnNearby)
    ? {
      ...row,
      byMinutes: false,
      byCoVisitPairing: reliedOnCoVisit,
      byNearbyMultiProperty: reliedOnNearby,
      cand: applyRoadPairingCand(row.cand, { reliedOnCoVisit, reliedOnNearby }),
    }
    : row;
  const checked = { ...withRoad(withFlag, road), floor: effectiveFloor, unavailable: !road };
  const passed = (!road && !needsConfirmedRoad(row)) || (road && road.saving_minutes >= effectiveFloor);
  return { checked, passed };
}

function nextSlotToCheck(top, idx, allUnavailable, fallback) {
  return idx === ROAD_CHECK_SLOTS - 1 && allUnavailable && fallback ? fallback : top[idx];
}

function rowEligibleWithoutTravel(current, row) {
  return !needsConfirmedRoad(row) || zeroSpendPairingResult(current, row) != null;
}

function unmeasurableProjectionResult(ranked, ctx) {
  if (!ranked || !ranked.normalBestByNearbyMultiProperty) return ranked;
  const alt = (ranked.normalRankedRows || []).find((row) => rowEligibleWithoutTravel(ctx.current, row));
  if (!alt) return dropNormalBest(ranked);
  const zeroSpend = zeroSpendPairingResult(ctx.current, alt);
  const floor = (ctx.config && ctx.config.minDayMoveDriveSavingMinutes) || 0;
  return settledProjection(ranked, alt, zeroSpend, projectionFloor(alt, floor, ranked, ctx));
}

function promoteNextAlternative(ranked, current, remaining) {
  const next = remaining[0];
  const zeroSpend = zeroSpendPairingResult(current, next);
  const nextCand = zeroSpend ? { ...next.cand, [ROAD_RESULT]: zeroSpend } : next.cand;
  const promotedRows = [{ ...next, cand: nextCand }, ...remaining.slice(1)];
  return {
    ...ranked,
    best: nextCand,
    bestScore: next.sc,
    gain: next.gain,
    byMinutes: Boolean(next.byMinutes),
    byCoVisitPairing: Boolean(next.byCoVisitPairing),
    byNearbyMultiProperty: false,
    ranked: promotedRows.map((r) => r.cand),
    rankedRows: promotedRows,
  };
}

function unmeasurableResult(ranked, ctx, moveRules) {
  if (ctx && ctx.deferred === true && deferredToApply(ctx.config)) return ranked;
  if (moveRules.mustMove(ctx.service, ctx.current)) {
    return unmeasurableProjectionResult(ranked, ctx);
  }
  if (!ranked || !ranked.qualifies) return ranked;
  const rows = ranked.rankedRows || [];
  if (!rows.some((row) => row.byNearbyMultiProperty)) return ranked;
  const remaining = rows.filter((row) => rowEligibleWithoutTravel(ctx.current, row));
  if (remaining.length > 0) return promoteNextAlternative(ranked, ctx.current, remaining);
  const first = rows[0] || null;
  return first ? settled(ranked, { ...withRoad(first, null), floor: 0, unavailable: true }, false) : ranked;
}

async function confirmOnRoads(ranked, ctx) {
  const moveRules = require('./move-rules');
  if (!measurable(ctx)) return unmeasurableResult(ranked, ctx, moveRules);
  if (moveRules.mustMove(ctx.service, ctx.current)) return withProjectionChecked(ranked, ctx);
  if (!ranked.qualifies) return ranked;
  const floor = ctx.config.minDayMoveDriveSavingMinutes;
  const failed = [];
  const top = (ranked.rankedRows || []).slice(0, ROAD_CHECK_SLOTS);
  const fallback = fallbackSlotAfter(ranked.rankedRows, moveRules.isSundayDate);
  let allUnavailable = true;
  try {
    for (let i = 0; i < top.length; i += 1) {
      const row = nextSlotToCheck(top, i, allUnavailable, fallback);
      const zeroSpend = zeroSpendPairingResult(ctx.current, row);
      const forceLookup = Boolean(row.byNearbyMultiProperty || row.nearbyPairingEligible);
      const road = zeroSpend || await roadSavingOrNull(ctx.current, row.cand, ctx.travel, { forceLookup });
      if (road) allUnavailable = false;
      const requireRoad = needsConfirmedRoad(row);
      if (!road && !failed.length && !requireRoad) {
        return withoutUncheckedMinutes({ ...ranked, best: { ...ranked.best, [ROAD_RESULT]: { source: 'estimate' } } });
      }
      const { checked, passed } = evaluatedRoadSlot(row, road, floorOfRow(row, floor, ctx));
      if (passed) return settled(ranked, checked, true);
      failed.push(checked);
    }
    return settled(ranked, failed[0], false);
  } catch (err) {
    logger.warn(`[auto-dispatch] road check failed (model kept): ${err.message}`);
    // A slot roads already refused stays refused: the error only stops the search.
    // With nothing measured yet, a nonpositive-gain minutes-rule best slot fails
    // closed with roadUnavailable; any other best slot stands on the estimate
    // with unchecked minutes-rule slots removed from the fallback list.
    if (failed.length) return settled(ranked, failed[0], false);
    const first = top[0];
    if (needsConfirmedRoad(first)) {
      return settled(ranked, { ...withRoad(first, null), floor: floorOfRow(first, floor, ctx), unavailable: true }, false);
    }
    return withoutUncheckedMinutes({ ...ranked, best: { ...ranked.best, [ROAD_RESULT]: { source: 'estimate' } } });
  }
}

// A lookup that throws is no answer for THAT slot only (the model's number
// stands for it, as when Google has none); slots already refused stay refused.
async function roadSavingOrNull(current, cand, travel, opts = {}) {
  try {
    return await roadSaving(current, cand, travel, opts);
  } catch (err) {
    logger.warn(`[auto-dispatch] road check failed for one slot (model kept): ${err.message}`);
    return null;
  }
}

// The fallback list after an unanswered best slot: the best slot, then only
// score-bar slots (minutes-rule and pairing-only slots need their own road answer).
function withoutUncheckedMinutes(ranked) {
  const rows = (ranked.rankedRows || []).filter((row, i) => i === 0 || (!row.byMinutes && !row.byCoVisitPairing && !row.byNearbyMultiProperty));
  return { ...ranked, rankedRows: rows, ranked: rows.map((row) => row.cand) };
}

// The road floor of one slot: 0 for same-tech co-visit or nearby multi-property
// pairing (real roads must not add drive time), else the ordinary drive floor,
// or for a minutes-rule slot (move-rules.js minutesRuleOk) its own minutes,
// whichever is higher.
function floorOfRow(row, floor, ctx) {
  if (row.byCoVisitPairing || row.byNearbyMultiProperty) return 0;
  const moveRules = require('./move-rules');
  return row.byMinutes ? Math.max(floor, moveRules.minutesRuleFloor(ctx.service, ctx.config)) : floor;
}

function settled(ranked, row, passed) {
  return {
    ...ranked,
    best: row.cand,
    bestScore: row.sc,
    gain: row.gain,
    qualifies: passed,
    byMinutes: passed && !!row.byMinutes,
    byCoVisitPairing: passed && !!row.byCoVisitPairing,
    byNearbyMultiProperty: passed && !!row.byNearbyMultiProperty,
    roadFailed: !passed,
    roadUnavailable: !passed && Boolean(row.unavailable),
    // The floor the road check held this slot to (index.js noMoveReason).
    roadFloor: row.floor,
    ranked: passed ? [row.cand] : [],
    rankedRows: passed ? [{ cand: row.cand, sc: row.sc, gain: row.gain, byMinutes: row.byMinutes, byCoVisitPairing: row.byCoVisitPairing, byNearbyMultiProperty: row.byNearbyMultiProperty }] : [],
  };
}

// Price an array of legs on real Google traffic; returns array of minutes or null if any leg has no Google answer.
async function lookupGoogleLegs(legs, travel) {
  if (!Array.isArray(legs) || !legs.length) return null;
  await travel.preload(legs);
  const mins = legs.map((leg) => travel.lookup(leg))
    .map((a) => (a && a.source === 'google_traffic' && Number.isFinite(a.minutes) ? a.minutes : null));
  return mins.some((m) => m == null) ? null : mins;
}

async function lookupOneGoogleLeg(leg, travel) {
  const mins = await lookupGoogleLegs([leg], travel);
  return mins ? mins[0] : null;
}

// Real-road drive of a 2-stop source day: home -> first -> second -> home,
// propagating actual Google travel, window waiting, and service durations so
// each leg is priced at its real departure minute.
async function sourceDayRoadDrive(sourceLegs, travel) {
  if (!sourceLegs || !sourceLegs.date) return null;
  const { date, home, first, second } = sourceLegs;
  const dep1 = Number.isFinite(sourceLegs.firstDepMin) ? sourceLegs.firstDepMin : sourceLegs.firstStartMin;
  if (!Number.isFinite(dep1)) return null;
  const leg = (from, to, departureMin) => ({ date, from, to, departureMin });
  const t1 = await lookupOneGoogleLeg(leg(home, first, dep1), travel);
  if (t1 == null) return null;
  const start1 = Math.max(dep1 + t1, Number.isFinite(sourceLegs.firstStartMin) ? sourceLegs.firstStartMin : dep1 + t1);
  const dep2 = Number.isFinite(sourceLegs.firstDurationMin)
    ? Math.round(start1 + sourceLegs.firstDurationMin)
    : (Number.isFinite(sourceLegs.interStopDepMin) ? sourceLegs.interStopDepMin : Math.round(start1));
  const t2 = await lookupOneGoogleLeg(leg(first, second, dep2), travel);
  if (t2 == null) return null;
  const start2 = Math.max(dep2 + t2, Number.isFinite(sourceLegs.secondStartMin) ? sourceLegs.secondStartMin : dep2 + t2);
  const dep3 = Number.isFinite(sourceLegs.secondDurationMin)
    ? Math.round(start2 + sourceLegs.secondDurationMin)
    : (Number.isFinite(sourceLegs.returnDepMin) ? sourceLegs.returnDepMin : Math.round(start2));
  const t3 = await lookupOneGoogleLeg(leg(second, home, dep3), travel);
  return t3 == null ? null : round2(t1 + t2 + t3);
}

async function advanceStopsOnRoad(date, startGeo, startDepMin, stops, travel) {
  let cursorGeo = startGeo;
  let clock = startDepMin;
  let total = 0;
  for (const stop of stops || []) {
    const mins = await lookupOneGoogleLeg({ date, from: cursorGeo, to: stop.geo, departureMin: clock }, travel);
    if (mins == null) return null;
    total += mins;
    const startAt = Math.max(clock + mins, Number.isFinite(stop.startMin) ? stop.startMin : clock + mins);
    clock = Math.round(startAt + (Number.isFinite(stop.durationMin) ? stop.durationMin : 0));
    cursorGeo = stop.geo;
  }
  return { total, cursorGeo, clock };
}

function advanceClockAfterStop(clock, driveMins, stop) {
  const startAt = Math.max(clock + driveMins, Number.isFinite(stop.startMin) ? stop.startMin : clock + driveMins);
  return Math.round(startAt + (Number.isFinite(stop.durationMin) ? stop.durationMin : 0));
}

async function subChainRoadAdded(date, subChain, travel) {
  if (!subChain || !Number.isFinite(subChain.prevDepMin) || !Number.isFinite(subChain.baseDepMin)) return null;
  const prop = await advanceStopsOnRoad(date, subChain.prev, subChain.prevDepMin, subChain.proposedStops, travel);
  if (!prop) return null;
  const base = await advanceStopsOnRoad(date, subChain.prev, subChain.baseDepMin, subChain.baselineStops, travel);
  if (!base) return null;
  let propTotal = prop.total;
  let baseTotal = base.total;
  let propGeo = prop.cursorGeo;
  let baseGeo = base.cursorGeo;
  let propClock = prop.clock;
  let baseClock = base.clock;
  const tail = Array.isArray(subChain.tailStops) ? subChain.tailStops : [];
  for (let i = 0; i < tail.length; i += 1) {
    if (i > 0 && propClock === baseClock) return Math.max(0, round2(propTotal - baseTotal));
    const stop = tail[i];
    const mp = await lookupOneGoogleLeg({ date, from: propGeo, to: stop.geo, departureMin: propClock }, travel);
    if (mp == null) return null;
    const mb = await lookupOneGoogleLeg({ date, from: baseGeo, to: stop.geo, departureMin: baseClock }, travel);
    if (mb == null) return null;
    propTotal += mp;
    baseTotal += mb;
    propClock = advanceClockAfterStop(propClock, mp, stop);
    baseClock = advanceClockAfterStop(baseClock, mb, stop);
    propGeo = stop.geo;
    baseGeo = stop.geo;
  }
  const endGeo = subChain.home || subChain.next;
  if (tail.length === 0 || propClock !== baseClock) {
    const mp = await lookupOneGoogleLeg({ date, from: propGeo, to: endGeo, departureMin: propClock }, travel);
    if (mp == null) return null;
    const mb = await lookupOneGoogleLeg({ date, from: baseGeo, to: endGeo, departureMin: baseClock }, travel);
    if (mb == null) return null;
    propTotal += mp;
    baseTotal += mb;
  }
  return Math.max(0, round2(propTotal - baseTotal));
}

// Real-road added detour for a pair landing on the same destination day:
// propagates travel, waiting, and service durations across the affected sub-chain
// (covering both adjacent and disjoint insertions, including intervening stops).
async function sameDestRoadAdded(destSpec, travel) {
  if (!destSpec || !destSpec.date) return null;
  if (destSpec.subChain) return subChainRoadAdded(destSpec.date, destSpec.subChain, travel);
  return null;
}

async function pairAddedRoadDrive(pair, travel) {
  if (pair.sameDest) return sameDestRoadAdded(pair.sameDestRoadSpec, travel);
  if (Array.isArray(pair.splitDestRoadSpecs) && pair.splitDestRoadSpecs.length === 2) {
    const [specA, specB] = pair.splitDestRoadSpecs;
    const detA = await sameDestRoadAdded(specA, travel);
    if (detA == null) return null;
    const detB = await sameDestRoadAdded(specB, travel);
    return detB == null ? null : round2(detA + detB);
  }
  const detA = await roadDetour(pair.slotA, travel);
  if (detA == null) return null;
  const detB = await roadDetour(pair.slotB, travel);
  if (detB == null) return null;
  return round2(detA + detB);
}

/**
 * Confirm the top qualifying 2-stop pair-clearing candidates on real Google roads.
 * Always requires real Google confirmation (minutes-only pair moves bypass the
 * per-visit score bar and never commit on an unconfirmed straight-line estimate).
 */
async function confirmPairOnRoads(pairs, { sourceLegs, floor, config, travel }) {
  if (!Array.isArray(pairs) || !pairs.length) return null;
  if (!config || config.roadCheckEnabled !== true || !travel) return null;
  try {
    const sourceDrive = await sourceDayRoadDrive(sourceLegs, travel);
    if (sourceDrive == null) return null;
    for (const pair of pairs.slice(0, ROAD_CHECK_SLOTS)) {
      const addedDrive = await pairAddedRoadDrive(pair, travel);
      if (addedDrive == null) continue;
      const saving = round2(sourceDrive - addedDrive);
      if (saving >= floor) {
        return {
          pair,
          road: {
            source_drive_minutes: sourceDrive,
            added_drive_minutes: addedDrive,
            saving_minutes: saving,
            source: 'google',
          },
        };
      }
    }
    return null;
  } catch (err) {
    logger.warn(`[auto-dispatch] pair road check failed (fail closed): ${err.message}`);
    return null;
  }
}

// Real-road drive of a 1-stop source day: home -> stop -> home, propagating
// outbound arrival, window wait, and service duration onto the return leg.
async function loneStopSourceRoadDrive(sourceLegs, travel) {
  if (!sourceLegs || !sourceLegs.date || !sourceLegs.home || !sourceLegs.stop) return null;
  const { date, home, stop } = sourceLegs;
  const dep1 = Number.isFinite(sourceLegs.firstDepMin) ? sourceLegs.firstDepMin : sourceLegs.firstStartMin;
  if (!Number.isFinite(dep1)) return null;
  const leg = (from, to, departureMin) => ({ date, from, to, departureMin });
  const t1 = await lookupOneGoogleLeg(leg(home, stop, dep1), travel);
  if (t1 == null) return null;
  const start1 = Math.max(dep1 + t1, Number.isFinite(sourceLegs.firstStartMin) ? sourceLegs.firstStartMin : dep1 + t1);
  const dep2 = Math.round(start1 + (Number.isFinite(sourceLegs.firstDurationMin) ? sourceLegs.firstDurationMin : 0));
  const t2 = await lookupOneGoogleLeg(leg(stop, home, dep2), travel);
  return t2 == null ? null : round2(t1 + t2);
}

/**
 * Confirm the top qualifying 1-stop day-clearing candidates on real Google roads.
 * Always requires real Google confirmation (fails closed when unavailable).
 */
async function confirmLoneStopOnRoads(candidates, { sourceLegs, floor, config, travel }) {
  if (!Array.isArray(candidates) || !candidates.length) return null;
  if (!config || config.roadCheckEnabled !== true || !travel || !(floor > 0)) return null;
  try {
    const sourceDrive = await loneStopSourceRoadDrive(sourceLegs, travel);
    if (sourceDrive == null) return null;
    for (const candidate of candidates.slice(0, ROAD_CHECK_SLOTS)) {
      const addedDrive = await sameDestRoadAdded(candidate.roadSpec, travel);
      if (addedDrive == null) continue;
      const saving = round2(sourceDrive - addedDrive);
      if (saving >= floor) {
        return {
          candidate,
          road: {
            source_drive_minutes: sourceDrive,
            added_drive_minutes: addedDrive,
            saving_minutes: saving,
            source: 'google',
          },
        };
      }
    }
    return null;
  } catch (err) {
    logger.warn(`[auto-dispatch] lone-stop road check failed (fail closed): ${err.message}`);
    return null;
  }
}

// For the run's log line: how many route-matrix legs the run bought.
function spendOf(travel) {
  return travel && typeof travel.diagnostics === 'function' ? travel.diagnostics().elements : 0;
}

// The road answer of a slot for its audit row; undefined when not checked.
function roadResultOf(cand) {
  return (cand && cand[ROAD_RESULT]) || undefined;
}

module.exports = {
  ROAD_LEGS, ROAD_CHECK_SLOTS, roadLegsOf, createRunTravel, deferredToApply, pass1Travel, confirmOnRoads, confirmPairOnRoads, confirmLoneStopOnRoads, roadResultOf, spendOf,
  _internals: { ROAD_RESULT, roadDetour, roadSaving, legsFor, roadCheckBudget, sourceDayRoadDrive, loneStopSourceRoadDrive, sameDestRoadAdded },
};
