/**
 * Two-way cross-day swap pass (two-way-swap.js + apply.js excludePartnerIds):
 * - Cross-day pair saving >= 15 min swaps cleanly (straight-line + road-check + proofreader + atomic commit)
 * - Pairs below 15-min straight-line floor are filtered out BEFORE road-check or proofreader (zero API spend)
 * - Candidate cap (MAX_SWAP_CANDIDATES = 5) bounds road-check / proofreader calls
 * - Rejects pairs violating flex band, mowing days, preferred days/times, bounce cooldown, grouped visits, overlap, or proofreader
 * - Atomic rollback via applyAutoDispatchPairMove when leg 2 fails a write guard (zero half-swaps)
 * - Respects maxChangesPerRun (requires >= 2 remaining) and dry_run mode (no writes, no proofreader)
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const db = require('../models/db');
const twoWaySwap = require('../services/auto-dispatch/two-way-swap');
const candidateSlots = require('../services/auto-dispatch/candidate-slots');
const southDayKept = require('../services/auto-dispatch/south-day-kept');
const arrivalRoute = require('../services/scheduling/arrival-route');
const techEligibility = require('../services/technician-eligibility');
const SmartRebooker = require('../services/rebooker');
const applyMod = require('../services/auto-dispatch/apply');
const { HQ } = require('../services/auto-dispatch/geo');

const {
  MIN_SWAP_SAVING_MINUTES,
  MAX_SWAP_CANDIDATES,
  isEligibleEntry,
  runTwoWaySwapPass,
  _internals: {
    evaluateStraightLineSwap,
    rankSwapCandidates,
    confirmSwapOnRoads,
    diffLegMultiset,
    chainRoadLegs,
    verifySwapDaysInTrx,
  },
} = twoWaySwap;

// Realistic Manatee/Sarasota coordinates (~22 miles apart north <-> south)
const NORTH_1 = { lat: 27.585, lng: -82.410 };
const NORTH_2 = { lat: 27.582, lng: -82.405 };
const SOUTH_1 = { lat: 27.245, lng: -82.455 };
const SOUTH_2 = { lat: 27.248, lng: -82.450 };
const MID_1 = { lat: 27.435, lng: -82.425 };
const MID_2 = { lat: 27.432, lng: -82.422 };
const MID_3 = { lat: 27.438, lng: -82.428 };
const MID_4 = { lat: 27.430, lng: -82.419 };

const NOW_ISO = '2026-12-01T09:10:00Z'; // 4:10 AM ET
const DAY_1 = '2026-12-10'; // Thursday
const DAY_2 = '2026-12-12'; // Saturday

function makePrefs(overrides = {}) {
  return {
    preferred_days: [],
    preferred_day_indexes: [],
    preferred_time_window: null,
    effective_time_window: null,
    blackout: null,
    mowing: { days: [], blocked_weekdays: [] },
    raw_snapshot: null,
    ...overrides,
  };
}

function makeEntry({
  id, customerId, date, start = '10:00', end = '11:00', geo, techId = 'tech-1',
  serviceType = 'Pest Control', visitId = null, prefs = makePrefs(),
  windowFrom = '2026-12-06', windowTo = '2026-12-18', recentLeftDates = null,
}) {
  const service = {
    id,
    customer_id: customerId,
    technician_id: techId,
    scheduled_date: date,
    window_start: start,
    window_end: end,
    estimated_duration_minutes: 60,
    service_type: serviceType,
    is_recurring: true,
    recurring_parent_id: `parent-${id}`,
    visit_id: visitId,
    status: 'pending',
    lat: geo.lat,
    lng: geo.lng,
    auto_dispatch_change_count: 0,
  };
  const ctx = {
    db,
    nowDate: new Date(NOW_ISO),
    lookaheadDays: 30,
    recentLeftDates,
    tierWindow: { dateFrom: windowFrom, dateTo: windowTo },
    tierMeta: { mode: 'flex', radius_days: 5, anchor: date },
  };
  const evalResult = {
    kind: 'no_change',
    conflict: null,
    current: {
      is_current: true,
      date,
      start_time: start,
      technician_id: techId,
      detour_minutes: 25,
      stops_that_day: 2,
      capability_level: 'qualified',
    },
    audit: { prefsSnapshot: null, constraints: {} },
  };
  return { service, prefs, ctx, evalResult, noChange: { reason_code: 'NO_SCORE_IMPROVEMENT', reason_description: 'none' } };
}

function stopRow(id, geo, start, end = null, dateStr = DAY_1, techId = 'tech-1') {
  const [h, m] = start.split(':').map(Number);
  const startMin = h * 60 + m;
  const endMin = end ? end.split(':').map(Number).reduce((a, b) => a * 60 + b) : startMin + 60;
  return {
    id,
    customer_id: `cust-${id}`,
    technician_id: techId,
    dateStr,
    geo,
    lat: geo.lat,
    lng: geo.lng,
    startMin,
    endMin,
    window_start: start,
    window_end: end || `${String(Math.floor(endMin / 60)).padStart(2, '0')}:${String(endMin % 60).padStart(2, '0')}`,
    estimated_duration_minutes: endMin - startMin,
    service_type: 'Pest Control',
    status: 'pending',
    visit_id: null,
    route_order: null,
  };
}

function makeRun(entries, overrides = {}) {
  const { config: cfgOverrides, totals: totOverrides, ...rest } = overrides;
  const swapEligible = new Map(entries.map((e) => [String(e.service.id), e]));
  return {
    runId: 'run-swap-1',
    config: {
      mode: 'apply',
      guardMode: 'flex',
      maxChangesPerRun: 10,
      minScoreImprovement: 15,
      removeStabilityFloor: 35,
      roadCheckEnabled: false,
      dayRules: false,
      ...(cfgOverrides || {}),
    },
    nowDate: new Date(NOW_ISO),
    today: '2026-12-01',
    lockBoundary: '2026-12-15',
    totals: { evaluated: entries.length, skipped: 0, recommended: 0, changed: 0, failed: 0, ...(totOverrides || {}) },
    swapEligible,
    claimedPairIds: new Set(),
    quarantinedIds: new Set(),
    southDays: new southDayKept.SouthDays(),
    sundays: { holds: () => false, note: jest.fn() },
    roadTravel: rest.roadTravel || null,
    guardReadDegraded: false,
    ...rest,
  };
}

function makeHelpers(overrides = {}) {
  return {
    recheckPairEntry: jest.fn().mockResolvedValue(true),
    checkProofreader: jest.fn().mockResolvedValue({ ok: true, checked: { allowed: true, audit: { verdict: 'allow' } } }),
    preferencesChanged: jest.fn().mockResolvedValue(false),
    logPairSuperseded: jest.fn().mockResolvedValue(undefined),
    recordPairError: jest.fn().mockResolvedValue(undefined),
    buildPlacementAudit: jest.fn(({ candidate, currentScore, candidateScore }) => ({
      improvement: 20,
      newPlacement: { date: candidate.date, window_start: candidate.start_time, window_end: candidate.end_time, technician_id: candidate.technician_id, status: 'pending' },
      scores: { old: currentScore.total_score, new: candidateScore.total_score, improvement: 20 },
      routeMetrics: { day_move: true, drive_saving_minutes: 20 },
      constraints: {},
    })),
    commitAtomicSwap: jest.fn().mockImplementation(async ({ entryA, entryB, run }) => {
      run.totals.changed += 2;
      run.claimedPairIds.add(String(entryA.service.id));
      run.claimedPairIds.add(String(entryB.service.id));
      return true;
    }),
    logDryRunSwap: jest.fn().mockImplementation(async (_svc, _ev, _swap, _road, run) => {
      run.totals.recommended += 1;
    }),
    ...overrides,
  };
}

describe('two-way cross-day swaps — pure eligibility & straight-line pre-filter', () => {
  test('swaps two cross-day visits sitting in opposite clusters saving >= 15 min', () => {
    // Day 1 has NORTH_1 anchor + visit A in SOUTH_1; Day 2 has SOUTH_2 anchor + visit B in NORTH_2.
    const entryA = makeEntry({ id: 'svc-A', customerId: 'cA', date: DAY_1, start: '10:00', end: '11:00', geo: SOUTH_1 });
    const entryB = makeEntry({ id: 'svc-B', customerId: 'cB', date: DAY_2, start: '10:00', end: '11:00', geo: NORTH_2 });

    const stopsD1 = [stopRow('anchor-N', NORTH_1, '09:00', '10:00', DAY_1), stopRow('svc-A', SOUTH_1, '10:00', '11:00', DAY_1)];
    const stopsD2 = [stopRow('anchor-S', SOUTH_2, '09:00', '10:00', DAY_2), stopRow('svc-B', NORTH_2, '10:00', '11:00', DAY_2)];

    const swap = evaluateStraightLineSwap({ entryA, entryB, stopsD1, stopsD2, home: HQ });
    expect(swap).not.toBeNull();
    expect(swap.netSaving).toBeGreaterThanOrEqual(MIN_SWAP_SAVING_MINUTES);
    expect(swap.deltaD1).toBeLessThan(0);
    expect(swap.deltaD2).toBeLessThan(0);
    expect(swap.slotAOnD2).toMatchObject({ date: DAY_2, start_time: '10:00', end_time: '11:00', technician_id: 'tech-1' });
    expect(swap.slotBOnD1).toMatchObject({ date: DAY_1, start_time: '10:00', end_time: '11:00', technician_id: 'tech-1' });
  });

  test('rejects pairs below 15-min straight-line floor', () => {
    const entryA = makeEntry({ id: 'svc-A', customerId: 'cA', date: DAY_1, start: '10:00', end: '11:00', geo: MID_1 });
    const entryB = makeEntry({ id: 'svc-B', customerId: 'cB', date: DAY_2, start: '10:00', end: '11:00', geo: MID_2 });

    const stopsD1 = [stopRow('anchor-1', MID_3, '09:00', '10:00', DAY_1), stopRow('svc-A', MID_1, '10:00', '11:00', DAY_1)];
    const stopsD2 = [stopRow('anchor-2', MID_4, '09:00', '10:00', DAY_2), stopRow('svc-B', MID_2, '10:00', '11:00', DAY_2)];

    expect(evaluateStraightLineSwap({ entryA, entryB, stopsD1, stopsD2, home: HQ })).toBeNull();
  });

  test('rejects when either leg is outside flex band, violates mowing/preferred days/time, bounce cooldown, or overlaps', () => {
    const stopsD1 = [stopRow('anchor-N', NORTH_1, '09:00', '10:00', DAY_1), stopRow('svc-A', SOUTH_1, '10:00', '11:00', DAY_1)];
    const stopsD2 = [stopRow('anchor-S', SOUTH_2, '09:00', '10:00', DAY_2), stopRow('svc-B', NORTH_2, '10:00', '11:00', DAY_2)];

    // 1. Outside flex window (A cannot reach DAY_2 = 2026-12-12)
    const outFlexA = makeEntry({ id: 'svc-A', customerId: 'cA', date: DAY_1, geo: SOUTH_1, windowFrom: '2026-12-06', windowTo: '2026-12-11' });
    const okB = makeEntry({ id: 'svc-B', customerId: 'cB', date: DAY_2, geo: NORTH_2 });
    expect(evaluateStraightLineSwap({ entryA: outFlexA, entryB: okB, stopsD1, stopsD2, home: HQ })).toBeNull();

    // 2. Mowing day violation (DAY_2 is Saturday = weekday 6; lawn care blocked on Sat)
    const mowingA = makeEntry({
      id: 'svc-A', customerId: 'cA', date: DAY_1, geo: SOUTH_1,
      serviceType: 'Every 6 Weeks Lawn Care Service',
      prefs: makePrefs({ mowing: { days: ['Sat'], blocked_weekdays: [5, 6, 0] } }),
    });
    expect(evaluateStraightLineSwap({ entryA: mowingA, entryB: okB, stopsD1, stopsD2, home: HQ })).toBeNull();

    // 3. Preferred day violation (B prefers Saturday = 6 only, cannot land on Thursday DAY_1 = 4)
    const okA = makeEntry({ id: 'svc-A', customerId: 'cA', date: DAY_1, geo: SOUTH_1 });
    const prefDayB = makeEntry({
      id: 'svc-B', customerId: 'cB', date: DAY_2, geo: NORTH_2,
      prefs: makePrefs({ preferred_days: ['saturday'], preferred_day_indexes: [6] }),
    });
    expect(evaluateStraightLineSwap({ entryA: okA, entryB: prefDayB, stopsD1, stopsD2, home: HQ })).toBeNull();

    // 4. Preferred time window violation (B prefers afternoon 13:00-17:00, A's slot is 10:00)
    const prefTimeB = makeEntry({
      id: 'svc-B', customerId: 'cB', date: DAY_2, geo: NORTH_2,
      prefs: makePrefs({ preferred_time_window: { key: 'afternoon', startMin: 780, endMin: 1020 } }),
    });
    expect(evaluateStraightLineSwap({ entryA: okA, entryB: prefTimeB, stopsD1, stopsD2, home: HQ })).toBeNull();

    // 5. Bounce cooldown (A recently left DAY_2)
    const bounceA = makeEntry({ id: 'svc-A', customerId: 'cA', date: DAY_1, geo: SOUTH_1, recentLeftDates: new Set([DAY_2]) });
    expect(evaluateStraightLineSwap({ entryA: bounceA, entryB: okB, stopsD1, stopsD2, home: HQ })).toBeNull();

    // 6. Duration overlap: B takes 120 min (10:00-12:00) and Day 1 has another stop at 11:00-12:00
    const longB = makeEntry({ id: 'svc-B', customerId: 'cB', date: DAY_2, start: '10:00', end: '12:00', geo: NORTH_2 });
    const crowdedD1 = [...stopsD1, stopRow('other-11', NORTH_1, '11:00', '12:00', DAY_1)];
    expect(evaluateStraightLineSwap({ entryA: okA, entryB: longB, stopsD1: crowdedD1, stopsD2, home: HQ })).toBeNull();

    // 7. Grouped visit rejected by eligibility
    const groupedA = makeEntry({ id: 'svc-G', customerId: 'cG', date: DAY_1, geo: SOUTH_1, visitId: 'visit-group-1' });
    expect(isEligibleEntry(groupedA.service, groupedA.evalResult, groupedA.ctx)).toBe(false);

    // 8. Technician off-day / absence day blocks swapping a leg onto that date
    expect(evaluateStraightLineSwap({
      entryA: okA, entryB: okB, stopsD1, stopsD2, home: HQ,
      absentDays: new Set([`tech-1:${DAY_2}`]),
    })).toBeNull();

    // 9. Technician shift bounds block swapping a leg outside their own shift window
    const lateB = makeEntry({ id: 'svc-B', customerId: 'cB', date: DAY_2, start: '15:30', end: '16:30', geo: NORTH_2 });
    const stopsD2Late = [stopRow('anchor-S', SOUTH_2, '09:00', '10:00', DAY_2), stopRow('svc-B', NORTH_2, '15:30', '16:30', DAY_2)];
    const shortShiftOf = () => ({ startMin: 8 * 60, endMin: 15 * 60 }); // 08:00-15:00 shift
    expect(evaluateStraightLineSwap({
      entryA: okA, entryB: lateB, stopsD1, stopsD2: stopsD2Late, home: HQ,
      shiftOf: shortShiftOf,
    })).toBeNull();
  });

  test('rankSwapCandidates sorts by highest straight-line saving and caps at MAX_SWAP_CANDIDATES (5)', () => {
    const fake = Array.from({ length: 8 }, (_, idx) => ({
      entryA: { service: { id: `a${idx}` } },
      entryB: { service: { id: `b${idx}` } },
      netSaving: 15 + idx * 3,
      deltaD1: -8,
      deltaD2: -7,
    }));
    const ranked = rankSwapCandidates(fake);
    expect(ranked).toHaveLength(MAX_SWAP_CANDIDATES);
    expect(ranked.map((r) => r.netSaving)).toEqual([36, 33, 30, 27, 24]);
  });

  test('diffLegMultiset cancels unchanged legs so road-check only queries changed legs', () => {
    const before = chainRoadLegs([stopRow('s1', NORTH_1, '09:00'), stopRow('a', SOUTH_1, '10:00')], DAY_1, HQ, 480);
    const after = chainRoadLegs([stopRow('s1', NORTH_1, '09:00'), stopRow('b', NORTH_2, '10:00')], DAY_1, HQ, 480);
    const diff = diffLegMultiset(before, after);
    // HQ->s1 is identical in both chains and cancels out! Only s1->a, a->HQ, s1->b, b->HQ remain.
    expect(diff).toHaveLength(4);
  });
});

describe('two-way cross-day swaps — orchestrator pass, spend guard, proofreader, dry_run & cap', () => {
  let loadDayStopRowsSpy;
  let loadStartPointsSpy;
  let homeForSpy;
  let ruleForSpy;
  let loadArrivalCtxSpy;
  let evalArrivalSpy;
  let incompatSpy;
  let loadShiftsSpy;
  let absentDaysSpy;
  let canPlaceSpy;

  beforeEach(() => {
    jest.clearAllMocks();
    loadDayStopRowsSpy = jest.spyOn(candidateSlots._internals, 'loadDayStopRows');
    loadStartPointsSpy = jest.spyOn(candidateSlots._internals, 'loadStartPoints').mockResolvedValue(undefined);
    homeForSpy = jest.spyOn(candidateSlots._internals, 'homeFor').mockReturnValue(HQ);
    ruleForSpy = jest.spyOn(southDayKept, 'ruleFor').mockResolvedValue(null);
    loadShiftsSpy = jest.spyOn(techEligibility, 'loadTechShifts').mockResolvedValue(() => null);
    absentDaysSpy = jest.spyOn(techEligibility, 'absentTechDays').mockResolvedValue(new Set());
    incompatSpy = jest.spyOn(arrivalRoute, 'hasInsertionIncompatibleRow').mockReturnValue(false);
    canPlaceSpy = jest.spyOn(candidateSlots._internals, 'canPlaceInRoute').mockReturnValue(false);
    loadArrivalCtxSpy = jest.spyOn(arrivalRoute, 'loadArrivalRouteContext').mockImplementation(async ({ date }) => ({
      date,
      rows: date === DAY_1
        ? [{ id: 'anchor-N', status: 'pending' }, { id: 'svc-A', status: 'pending' }]
        : [{ id: 'anchor-S', status: 'pending' }, { id: 'svc-B', status: 'pending' }],
      target: { id: '__prospective__' },
    }));
    evalArrivalSpy = jest.spyOn(arrivalRoute, 'evaluateArrivalPlacement').mockReturnValue({
      feasible: true,
      routeOrder: null,
    });
  });

  afterEach(() => {
    loadDayStopRowsSpy.mockRestore();
    loadStartPointsSpy.mockRestore();
    homeForSpy.mockRestore();
    ruleForSpy.mockRestore();
    loadShiftsSpy.mockRestore();
    absentDaysSpy.mockRestore();
    incompatSpy.mockRestore();
    canPlaceSpy.mockRestore();
    loadArrivalCtxSpy.mockRestore();
    evalArrivalSpy.mockRestore();
  });

  test('pairs below 15-min straight-line floor incur ZERO road-check and ZERO proofreader calls', async () => {
    const entryA = makeEntry({ id: 'svc-A', customerId: 'cA', date: DAY_1, geo: MID_1 });
    const entryB = makeEntry({ id: 'svc-B', customerId: 'cB', date: DAY_2, geo: MID_2 });
    loadDayStopRowsSpy.mockResolvedValue([
      stopRow('anchor-1', MID_3, '09:00', '10:00', DAY_1),
      stopRow('svc-A', MID_1, '10:00', '11:00', DAY_1),
      stopRow('anchor-2', MID_4, '09:00', '10:00', DAY_2),
      stopRow('svc-B', MID_2, '10:00', '11:00', DAY_2),
    ]);
    const roadTravel = { preload: jest.fn(), lookup: jest.fn() };
    const run = makeRun([entryA, entryB], { config: { roadCheckEnabled: true }, roadTravel });
    const helpers = makeHelpers();

    const res = await runTwoWaySwapPass(run, helpers);
    expect(res).toEqual({ candidates: 0, swapped: 0, savedMinutes: 0 });
    expect(roadTravel.preload).not.toHaveBeenCalled();
    expect(helpers.checkProofreader).not.toHaveBeenCalled();
    expect(helpers.commitAtomicSwap).not.toHaveBeenCalled();
  });

  test('confirms qualifying swap on real Google roads, proofreads both legs, and commits atomically', async () => {
    const entryA = makeEntry({ id: 'svc-A', customerId: 'cA', date: DAY_1, geo: SOUTH_1 });
    const entryB = makeEntry({ id: 'svc-B', customerId: 'cB', date: DAY_2, geo: NORTH_2 });
    loadDayStopRowsSpy.mockResolvedValue([
      stopRow('anchor-N', NORTH_1, '09:00', '10:00', DAY_1),
      stopRow('svc-A', SOUTH_1, '10:00', '11:00', DAY_1),
      stopRow('anchor-S', SOUTH_2, '09:00', '10:00', DAY_2),
      stopRow('svc-B', NORTH_2, '10:00', '11:00', DAY_2),
    ]);
    // Mock road travel: cross-cluster legs = 32 min, same-cluster legs = 6 min, HQ legs = 18 min
    const roadTravel = {
      preload: jest.fn().mockResolvedValue(undefined),
      lookup: jest.fn((leg) => {
        const dLat = Math.abs(leg.from.lat - leg.to.lat);
        const minutes = dLat > 0.25 ? 32 : (dLat < 0.05 ? 6 : 18);
        return { source: 'google_traffic', minutes };
      }),
    };
    const run = makeRun([entryA, entryB], { config: { roadCheckEnabled: true }, roadTravel });
    const helpers = makeHelpers();

    const res = await runTwoWaySwapPass(run, helpers);
    expect(res.candidates).toBe(1);
    expect(res.swapped).toBe(1);
    expect(res.savedMinutes).toBeGreaterThanOrEqual(MIN_SWAP_SAVING_MINUTES);
    expect(roadTravel.preload).toHaveBeenCalledTimes(1);
    expect(helpers.checkProofreader).toHaveBeenCalledTimes(2);
    expect(helpers.commitAtomicSwap).toHaveBeenCalledTimes(1);
    expect(run.totals.changed).toBe(2);
  });

  test('rejects swap if proofreader blocks leg 2 (neither leg commits)', async () => {
    const entryA = makeEntry({ id: 'svc-A', customerId: 'cA', date: DAY_1, geo: SOUTH_1 });
    const entryB = makeEntry({ id: 'svc-B', customerId: 'cB', date: DAY_2, geo: NORTH_2 });
    loadDayStopRowsSpy.mockResolvedValue([
      stopRow('anchor-N', NORTH_1, '09:00', '10:00', DAY_1),
      stopRow('svc-A', SOUTH_1, '10:00', '11:00', DAY_1),
      stopRow('anchor-S', SOUTH_2, '09:00', '10:00', DAY_2),
      stopRow('svc-B', NORTH_2, '10:00', '11:00', DAY_2),
    ]);
    const run = makeRun([entryA, entryB]);
    const helpers = makeHelpers({
      checkProofreader: jest.fn()
        .mockResolvedValueOnce({ ok: true, checked: { allowed: true } })
        .mockResolvedValueOnce({ ok: false, checked: { allowed: false, reason_code: 'PROOFREADER_HOLD' } }),
    });

    const res = await runTwoWaySwapPass(run, helpers);
    expect(res.swapped).toBe(0);
    expect(helpers.commitAtomicSwap).not.toHaveBeenCalled();
    expect(run.totals.changed).toBe(0);
  });

  test('respects maxChangesPerRun (requires >= 2 remaining changes)', async () => {
    const entryA = makeEntry({ id: 'svc-A', customerId: 'cA', date: DAY_1, geo: SOUTH_1 });
    const entryB = makeEntry({ id: 'svc-B', customerId: 'cB', date: DAY_2, geo: NORTH_2 });
    loadDayStopRowsSpy.mockResolvedValue([
      stopRow('anchor-N', NORTH_1, '09:00', '10:00', DAY_1),
      stopRow('svc-A', SOUTH_1, '10:00', '11:00', DAY_1),
      stopRow('anchor-S', SOUTH_2, '09:00', '10:00', DAY_2),
      stopRow('svc-B', NORTH_2, '10:00', '11:00', DAY_2),
    ]);
    // Cap is 5, already changed 4 -> only 1 slot left, swap needs 2!
    const run = makeRun([entryA, entryB], { config: { maxChangesPerRun: 5 }, totals: { changed: 4 } });
    const helpers = makeHelpers();

    const res = await runTwoWaySwapPass(run, helpers);
    expect(res.swapped).toBe(0);
    expect(helpers.checkProofreader).not.toHaveBeenCalled();
    expect(helpers.commitAtomicSwap).not.toHaveBeenCalled();
  });

  test('dry_run mode evaluates and logs recommendations without calling proofreader or writing', async () => {
    const entryA = makeEntry({ id: 'svc-A', customerId: 'cA', date: DAY_1, geo: SOUTH_1 });
    const entryB = makeEntry({ id: 'svc-B', customerId: 'cB', date: DAY_2, geo: NORTH_2 });
    loadDayStopRowsSpy.mockResolvedValue([
      stopRow('anchor-N', NORTH_1, '09:00', '10:00', DAY_1),
      stopRow('svc-A', SOUTH_1, '10:00', '11:00', DAY_1),
      stopRow('anchor-S', SOUTH_2, '09:00', '10:00', DAY_2),
      stopRow('svc-B', NORTH_2, '10:00', '11:00', DAY_2),
    ]);
    const run = makeRun([entryA, entryB], { config: { mode: 'dry_run' } });
    const helpers = makeHelpers();

    const res = await runTwoWaySwapPass(run, helpers);
    expect(res.swapped).toBe(1);
    expect(helpers.logDryRunSwap).toHaveBeenCalledTimes(2);
    expect(helpers.checkProofreader).not.toHaveBeenCalled();
    expect(helpers.commitAtomicSwap).not.toHaveBeenCalled();
    expect(run.totals.recommended).toBe(2);
    expect(run.totals.changed).toBe(0);
  });

  test('confirmSwapOnRoads fails closed when Google road data is missing', async () => {
    const entryA = makeEntry({ id: 'svc-A', customerId: 'cA', date: DAY_1, geo: SOUTH_1 });
    const entryB = makeEntry({ id: 'svc-B', customerId: 'cB', date: DAY_2, geo: NORTH_2 });
    const stopsD1 = [stopRow('anchor-N', NORTH_1, '09:00', '10:00', DAY_1), stopRow('svc-A', SOUTH_1, '10:00', '11:00', DAY_1)];
    const stopsD2 = [stopRow('anchor-S', SOUTH_2, '09:00', '10:00', DAY_2), stopRow('svc-B', NORTH_2, '10:00', '11:00', DAY_2)];
    const swap = evaluateStraightLineSwap({ entryA, entryB, stopsD1, stopsD2, home: HQ });

    const unavailableTravel = { preload: jest.fn().mockResolvedValue(undefined), lookup: jest.fn().mockReturnValue({ source: 'estimate', minutes: 10 }) };
    const result = await confirmSwapOnRoads(swap, { travel: unavailableTravel, config: { roadCheckEnabled: true } });
    expect(result).toBeNull();
  });

  test('rejects swap before road-check/proofreader when arrival-placement certification fails', async () => {
    const entryA = makeEntry({ id: 'svc-A', customerId: 'cA', date: DAY_1, geo: SOUTH_1 });
    const entryB = makeEntry({ id: 'svc-B', customerId: 'cB', date: DAY_2, geo: NORTH_2 });
    loadDayStopRowsSpy.mockResolvedValue([
      stopRow('anchor-N', NORTH_1, '09:00', '10:00', DAY_1),
      stopRow('svc-A', SOUTH_1, '10:00', '11:00', DAY_1),
      stopRow('anchor-S', SOUTH_2, '09:00', '10:00', DAY_2),
      stopRow('svc-B', NORTH_2, '10:00', '11:00', DAY_2),
    ]);
    evalArrivalSpy.mockReturnValue({ feasible: false, routeOrder: null });
    const roadTravel = { preload: jest.fn(), lookup: jest.fn() };
    const run = makeRun([entryA, entryB], { config: { roadCheckEnabled: true }, roadTravel });
    const helpers = makeHelpers();

    const res = await runTwoWaySwapPass(run, helpers);
    expect(res.swapped).toBe(0);
    expect(roadTravel.preload).not.toHaveBeenCalled();
    expect(helpers.checkProofreader).not.toHaveBeenCalled();
    expect(helpers.commitAtomicSwap).not.toHaveBeenCalled();
  });

  test('carries certified route_order_ids through commit when arrival insertion is enabled', async () => {
    const entryA = makeEntry({ id: 'svc-A', customerId: 'cA', date: DAY_1, geo: SOUTH_1 });
    const entryB = makeEntry({ id: 'svc-B', customerId: 'cB', date: DAY_2, geo: NORTH_2 });
    loadDayStopRowsSpy.mockResolvedValue([
      stopRow('anchor-N', NORTH_1, '09:00', '10:00', DAY_1),
      stopRow('svc-A', SOUTH_1, '10:00', '11:00', DAY_1),
      stopRow('anchor-S', SOUTH_2, '09:00', '10:00', DAY_2),
      stopRow('svc-B', NORTH_2, '10:00', '11:00', DAY_2),
    ]);
    canPlaceSpy.mockReturnValue(true);
    evalArrivalSpy
      .mockReturnValueOnce({ feasible: true, routeOrder: ['anchor-S', '__prospective__'] })
      .mockReturnValueOnce({ feasible: true, routeOrder: ['anchor-N', '__prospective__'] });
    const run = makeRun([entryA, entryB]);
    const helpers = makeHelpers();

    const res = await runTwoWaySwapPass(run, helpers);
    expect(res.swapped).toBe(1);
    const commitArg = helpers.commitAtomicSwap.mock.calls[0][0];
    expect(commitArg.evalA.best.route_order_ids).toEqual(['anchor-S', '__candidate__']);
    expect(commitArg.evalB.best.route_order_ids).toEqual(['anchor-N', '__candidate__']);
  });

  test('skips second candidate sharing a mutated tech-day before paid road-check or proofreader', async () => {
    const DAY_3 = '2026-12-14';
    const entryA1 = makeEntry({ id: 'svc-A1', customerId: 'cA1', date: DAY_1, start: '10:00', end: '11:00', geo: SOUTH_1 });
    const entryA2 = makeEntry({ id: 'svc-A2', customerId: 'cA2', date: DAY_1, start: '13:00', end: '14:00', geo: SOUTH_2 });
    const entryB1 = makeEntry({ id: 'svc-B1', customerId: 'cB1', date: DAY_2, start: '10:00', end: '11:00', geo: NORTH_2 });
    const entryC1 = makeEntry({ id: 'svc-C1', customerId: 'cC1', date: DAY_3, start: '13:00', end: '14:00', geo: NORTH_1 });

    loadDayStopRowsSpy.mockResolvedValue([
      stopRow('anchor-N1', NORTH_1, '09:00', '10:00', DAY_1),
      stopRow('svc-A1', SOUTH_1, '10:00', '11:00', DAY_1),
      stopRow('svc-A2', SOUTH_2, '13:00', '14:00', DAY_1),
      stopRow('anchor-S2', SOUTH_2, '09:00', '10:00', DAY_2),
      stopRow('svc-B1', NORTH_2, '10:00', '11:00', DAY_2),
      stopRow('anchor-S3', SOUTH_1, '09:00', '10:00', DAY_3),
      stopRow('svc-C1', NORTH_1, '13:00', '14:00', DAY_3),
    ]);
    const roadTravel = {
      preload: jest.fn().mockResolvedValue(undefined),
      lookup: jest.fn((leg) => {
        const dLat = Math.abs(leg.from.lat - leg.to.lat);
        return { source: 'google_traffic', minutes: dLat > 0.25 ? 32 : (dLat < 0.05 ? 6 : 18) };
      }),
    };
    const run = makeRun([entryA1, entryA2, entryB1, entryC1], { config: { roadCheckEnabled: true }, roadTravel });
    const helpers = makeHelpers();

    const res = await runTwoWaySwapPass(run, helpers);
    // Both candidate pairs touch DAY_1; after pair 1 swaps on DAY_1, pair 2 is skipped before road/proofreader!
    expect(res.candidates).toBeGreaterThanOrEqual(2);
    expect(res.swapped).toBe(1);
    expect(roadTravel.preload).toHaveBeenCalledTimes(1);
    expect(helpers.checkProofreader).toHaveBeenCalledTimes(2);
    expect(helpers.commitAtomicSwap).toHaveBeenCalledTimes(1);
  });

  test('skips swap before road-check when technician is off/absent on either swap date, and re-checks inside trx', async () => {
    const entryA = makeEntry({ id: 'svc-A', customerId: 'cA', date: DAY_1, geo: SOUTH_1 });
    const entryB = makeEntry({ id: 'svc-B', customerId: 'cB', date: DAY_2, geo: NORTH_2 });
    loadDayStopRowsSpy.mockResolvedValue([
      stopRow('anchor-N', NORTH_1, '09:00', '10:00', DAY_1),
      stopRow('svc-A', SOUTH_1, '10:00', '11:00', DAY_1),
      stopRow('anchor-S', SOUTH_2, '09:00', '10:00', DAY_2),
      stopRow('svc-B', NORTH_2, '10:00', '11:00', DAY_2),
    ]);
    absentDaysSpy.mockResolvedValue(new Set([`tech-1:${DAY_2}`]));
    const roadTravel = { preload: jest.fn(), lookup: jest.fn() };
    const run = makeRun([entryA, entryB], { config: { roadCheckEnabled: true }, roadTravel });
    const helpers = makeHelpers();

    const res = await runTwoWaySwapPass(run, helpers);
    expect(res).toEqual({ candidates: 0, swapped: 0, savedMinutes: 0 });
    expect(roadTravel.preload).not.toHaveBeenCalled();
    expect(helpers.commitAtomicSwap).not.toHaveBeenCalled();

    // Transaction-time verification also refuses if an off-day or absence lands before commit.
    await expect(verifySwapDaysInTrx({}, { techId: 'tech-1', dateA: DAY_1, dateB: DAY_2, signatures: { d1: '', d2: '' } }))
      .resolves.toBe(false);
  });
});

describe('applyAutoDispatchPairMove — atomic rollback with excludePartnerIds', () => {
  let rescheduleSpy;

  beforeEach(() => {
    jest.clearAllMocks();
    rescheduleSpy = jest.spyOn(SmartRebooker, 'reschedule');
  });

  afterEach(() => {
    rescheduleSpy.mockRestore();
  });

  test('rolls back entire transaction when leg 2 fails a write guard (zero half-swaps)', async () => {
    const rowA = {
      id: 'svc-A', customer_id: 'cA', technician_id: 'tech-1', status: 'pending',
      scheduled_date: DAY_1, window_start: '10:00', window_end: '11:00',
      auto_dispatch_locked: false, auto_dispatch_excluded: false, visit_id: null,
      recurring_dispatch_due_date: null, estimated_duration_minutes: 60,
    };
    const rowB = {
      id: 'svc-B', customer_id: 'cB', technician_id: 'tech-1', status: 'pending',
      scheduled_date: DAY_2, window_start: '10:00', window_end: '11:00',
      auto_dispatch_locked: false, auto_dispatch_excluded: false, visit_id: null,
      recurring_dispatch_due_date: null, estimated_duration_minutes: 60,
    };
    const rowsById = new Map([['svc-A', rowA], ['svc-B', rowB]]);

    // Mock db('scheduled_services').where({ id }).first(...)
    db.mockImplementation(() => ({
      where: (q) => ({ first: jest.fn().mockResolvedValue(rowsById.get(q.id)) }),
    }));

    let rolledBack = false;
    const fakeTrx = {
      raw: jest.fn().mockResolvedValue({ rows: [{ locked: true }] }),
    };
    db.transaction = jest.fn(async (cb) => {
      try {
        return await cb(fakeTrx);
      } catch (err) {
        rolledBack = true;
        throw err;
      }
    });

    // Leg 1 succeeds inside trx, leg 2 throws guard error -> whole transaction rolls back!
    rescheduleSpy
      .mockResolvedValueOnce({ landedStatus: 'pending' })
      .mockRejectedValueOnce(Object.assign(new Error('Guard refused leg 2'), { statusCode: 409, code: 'VISIT_AUTO_DISPATCH_CAPABILITY_GUARD' }));

    await expect(applyMod.applyAutoDispatchPairMove(
      { service: rowA, best: { date: DAY_2, start_time: '10:00', end_time: '11:00', technician_id: 'tech-1' }, config: { rejectGrouped: true } },
      { service: rowB, best: { date: DAY_1, start_time: '10:00', end_time: '11:00', technician_id: 'tech-1' }, config: { rejectGrouped: true } },
      'run-swap-rollback',
      { sourceTechId: 'tech-1', sourceDate: DAY_1, excludePartnerIds: true },
    )).rejects.toMatchObject({ code: 'VISIT_AUTO_DISPATCH_CAPABILITY_GUARD', failedServiceId: 'svc-B' });

    expect(rolledBack).toBe(true);
    // Verify leg 1 excluded partner B and leg 2 excluded partner A inside the shared trx
    expect(rescheduleSpy).toHaveBeenNthCalledWith(1, 'svc-A', DAY_2, { start: '10:00', end: '11:00' }, 'auto_dispatch', 'auto_dispatch', expect.objectContaining({
      trx: fakeTrx,
      excludeServiceIds: ['svc-B'],
    }));
    expect(rescheduleSpy).toHaveBeenNthCalledWith(2, 'svc-B', DAY_1, { start: '10:00', end: '11:00' }, 'auto_dispatch', 'auto_dispatch', expect.objectContaining({
      trx: fakeTrx,
      excludeServiceIds: ['svc-A'],
    }));
  });
});

describe('two-way swap hard date bounds and same-house partner guards', () => {
  test('rejects swap when partner has recurring_dispatch_due_date more than 3 days from target date', () => {
    const entryA = makeEntry({
      id: 'svc-round-a', customerId: 'cust-a', date: '2026-12-31', start: '13:00', end: '14:00',
      geo: SOUTH_1, windowFrom: '2026-12-26', windowTo: '2027-01-05',
    });
    entryA.service.recurring_pattern = 'lawn_rounds_9';
    const entryB = makeEntry({
      id: 'svc-due-b', customerId: 'cust-b', date: '2027-01-04', start: '12:00', end: '13:00',
      geo: NORTH_1, windowFrom: '2026-12-28', windowTo: '2027-01-11',
    });
    entryB.service.recurring_dispatch_due_date = '2027-01-04';

    const stopsD1 = [stopRow('n-d1', NORTH_2, '09:00', '10:00', '2026-12-31'), stopRow('svc-round-a', SOUTH_1, '13:00', '14:00', '2026-12-31')];
    const stopsD2 = [stopRow('s-d2', SOUTH_2, '09:00', '10:00', '2027-01-04'), stopRow('svc-due-b', NORTH_1, '12:00', '13:00', '2027-01-04')];

    // 4 days off recurring_dispatch_due_date (2027-01-04 -> 2026-12-31) must be rejected before apply
    const rejected = evaluateStraightLineSwap({ entryA, entryB, stopsD1, stopsD2 });
    expect(rejected).toBeNull();

    // Moving to 2027-01-01 (3 days off due date) is legal and accepted
    entryA.service.scheduled_date = '2027-01-01';
    entryA.ctx.tierMeta.anchor = '2027-01-01';
    const stopsD1Legal = [stopRow('n-d1', NORTH_2, '09:00', '10:00', '2027-01-01'), stopRow('svc-round-a', SOUTH_1, '13:00', '14:00', '2027-01-01')];
    const accepted = evaluateStraightLineSwap({ entryA, entryB, stopsD1: stopsD1Legal, stopsD2 });
    expect(accepted).not.toBeNull();
  });

  test('rejects swap when a lawn_rounds_9 leg crosses into a different program round (Dec 24 -> Dec 26)', () => {
    const entryA = makeEntry({
      id: 'svc-r9-a', customerId: 'cust-r9', date: '2026-12-24', start: '10:00', end: '11:00',
      geo: SOUTH_1, windowFrom: '2026-12-19', windowTo: '2026-12-29',
    });
    entryA.service.recurring_pattern = 'lawn_rounds_9';
    const entryB = makeEntry({
      id: 'svc-r1-b', customerId: 'cust-r1', date: '2026-12-26', start: '10:00', end: '11:00',
      geo: NORTH_1, windowFrom: '2026-12-21', windowTo: '2026-12-31',
    });
    const stopsD1 = [stopRow('n-d1', NORTH_2, '08:00', '09:00', '2026-12-24'), stopRow('svc-r9-a', SOUTH_1, '10:00', '11:00', '2026-12-24')];
    const stopsD2 = [stopRow('s-d2', SOUTH_2, '08:00', '09:00', '2026-12-26'), stopRow('svc-r1-b', NORTH_1, '10:00', '11:00', '2026-12-26')];

    expect(evaluateStraightLineSwap({ entryA, entryB, stopsD1, stopsD2 })).toBeNull();
  });

  test('rejects swap when a leg is pairProtected / co-visit or leaves a same-house partner behind on its day', () => {
    const entryA = makeEntry({ id: 'svc-a', customerId: 'cust-a', date: DAY_1, geo: SOUTH_1 });
    expect(isEligibleEntry(entryA.service, { ...entryA.evalResult, pairProtected: true }, entryA.ctx)).toBe(false);
    expect(isEligibleEntry(entryA.service, { ...entryA.evalResult, current: { ...entryA.evalResult.current, same_tech_co_visit: true } }, entryA.ctx)).toBe(false);

    const entryB = makeEntry({ id: 'svc-b', customerId: 'cust-b', date: DAY_2, geo: NORTH_1 });
    entryA.service.property_id = 'prop-a';
    const partnerSameHouse = { ...stopRow('svc-a-sib', SOUTH_1, '14:00', '15:00', DAY_1), customer_id: 'cust-a', property_id: 'prop-a' };
    const stopsD1 = [stopRow('n-d1', NORTH_2, '08:00', '09:00', DAY_1), stopRow('svc-a', SOUTH_1, '10:00', '11:00', DAY_1), partnerSameHouse];
    const stopsD2 = [stopRow('s-d2', SOUTH_2, '08:00', '09:00', DAY_2), stopRow('svc-b', NORTH_1, '10:00', '11:00', DAY_2)];
    expect(evaluateStraightLineSwap({ entryA, entryB, stopsD1, stopsD2 })).toBeNull();
  });

  test('rejects swap when an incoming leg would land split from a same-house partner on its receiving day', () => {
    const entryA = makeEntry({ id: 'svc-a', customerId: 'cust-a', date: DAY_1, start: '09:00', end: '10:00', geo: SOUTH_1 });
    const entryB = makeEntry({ id: 'svc-b', customerId: 'cust-b', date: DAY_2, start: '09:00', end: '10:00', geo: NORTH_1 });
    entryA.service.property_id = 'prop-a';
    const stopsD1 = [
      stopRow('n-d1', NORTH_2, '08:00', '09:00', DAY_1),
      stopRow('svc-a', SOUTH_1, '09:00', '10:00', DAY_1),
    ];
    // On DAY_2, cust-a already has a same-house stop at 14:00, separated by an unrelated stop at 11:00.
    // Swapping svc-a into 09:00 on DAY_2 would create a new same-house split on DAY_2.
    const destPartner = { ...stopRow('svc-a-dest', SOUTH_1, '14:00', '15:00', DAY_2), customer_id: 'cust-a', property_id: 'prop-a' };
    const stopsD2Split = [
      stopRow('svc-b', NORTH_1, '09:00', '10:00', DAY_2),
      stopRow('s-mid', SOUTH_2, '11:00', '12:00', DAY_2),
      destPartner,
    ];
    expect(evaluateStraightLineSwap({ entryA, entryB, stopsD1, stopsD2: stopsD2Split })).toBeNull();

    // If svc-a lands adjacent to its DAY_2 partner (no intervening stop), even on a numbered day, the swap is allowed
    const destPartnerAdjacent = { ...stopRow('svc-a-dest', SOUTH_1, '10:00', '11:00', DAY_2), customer_id: 'cust-a', property_id: 'prop-a', route_order: 2 };
    const stopsD2Adjacent = [
      { ...stopRow('svc-b', NORTH_1, '09:00', '10:00', DAY_2), route_order: 1 },
      destPartnerAdjacent,
      { ...stopRow('s-after', SOUTH_2, '12:00', '13:00', DAY_2), route_order: 3 },
    ];
    expect(evaluateStraightLineSwap({ entryA, entryB, stopsD1, stopsD2: stopsD2Adjacent })).not.toBeNull();

    // Unassigned same-house stop on DAY_1 (technician_id: null) does NOT veto a tech-1 swap,
    // whereas an assigned same-tech partner on DAY_1 DOES veto it
    const unassignedSameHouse = { ...stopRow('unassigned-a', SOUTH_1, '15:00', '16:00', DAY_1, null), customer_id: 'cust-a', property_id: 'prop-a' };
    const assignedSameHouse = { ...unassignedSameHouse, id: 'assigned-a', technician_id: 'tech-1' };
    expect(evaluateStraightLineSwap({ entryA, entryB, stopsD1: [...stopsD1, unassignedSameHouse], stopsD2: stopsD2Adjacent, minSaving: -100, maxSingleDayWorse: 100 })).not.toBeNull();
    expect(evaluateStraightLineSwap({ entryA, entryB, stopsD1: [...stopsD1, assignedSameHouse], stopsD2: stopsD2Adjacent, minSaving: -100, maxSingleDayWorse: 100 })).toBeNull();
  });

  test('expands untouched legacy co-visit pairs (null visit_id) and rejects certified order that splits a pair', () => {
    const entryA = makeEntry({ id: 'svc-a', customerId: 'cust-a', date: DAY_1, start: '09:00', end: '10:00', geo: SOUTH_1 });
    const entryB = makeEntry({ id: 'svc-b', customerId: 'cust-b', date: DAY_2, start: '12:00', end: '13:00', geo: NORTH_1 });
    // Untouched legacy same-house co-visit on DAY_2 (null visit_id, adjacent hours) merged by physicalStops into coIds
    const leg1 = { ...stopRow('leg-1', SOUTH_2, '08:00', '09:00', DAY_2), customer_id: 'cust-leg', property_id: 'prop-leg', visit_id: null };
    const leg2 = { ...stopRow('leg-2', SOUTH_2, '09:00', '10:00', DAY_2), customer_id: 'cust-leg', property_id: 'prop-leg', visit_id: null };
    const stopsD1 = [stopRow('n-d1', NORTH_2, '08:00', '09:00', DAY_1), stopRow('svc-a', SOUTH_1, '09:00', '10:00', DAY_1)];
    const stopsD2Legacy = [leg1, leg2, stopRow('svc-b', NORTH_1, '12:00', '13:00', DAY_2)];
    expect(evaluateStraightLineSwap({ entryA, entryB, stopsD1, stopsD2: stopsD2Legacy })).not.toBeNull();

    // Two independently ranked same-house stops (08:00 and 10:00, no intervening stop) with valid '__candidate__' marker:
    // placing __candidate__ after them passes rescoreCertifiedSwap; inserting __candidate__ between them must be rejected.
    const pair1 = { ...stopRow('pair-1', SOUTH_2, '08:00', '09:00', DAY_2), customer_id: 'cust-pair', property_id: 'prop-pair' };
    const pair2 = { ...stopRow('pair-2', SOUTH_2, '10:00', '11:00', DAY_2), customer_id: 'cust-pair', property_id: 'prop-pair' };
    const stopsD2Pair = [pair1, pair2, stopRow('svc-b', NORTH_1, '12:00', '13:00', DAY_2)];
    const swap = evaluateStraightLineSwap({ entryA, entryB, stopsD1, stopsD2: stopsD2Pair });
    expect(swap).not.toBeNull();
    expect(twoWaySwap._internals.rescoreCertifiedSwap(swap, ['pair-1', 'pair-2', '__candidate__'], null)).not.toBeNull();
    expect(twoWaySwap._internals.rescoreCertifiedSwap(swap, ['pair-1', '__candidate__', 'pair-2'], null)).toBeNull();
  });

  test('buildSwapLegEval populates routeMetrics.pair_saving_minutes and routeMetrics.road from road check', () => {
    const entryA = makeEntry({ id: 'svc-a', customerId: 'cust-a', date: DAY_1, start: '13:00', end: '14:00', geo: SOUTH_1 });
    const partner = { id: 'svc-b' };
    const targetSlot = { date: DAY_2, start_time: '11:00', technician_id: 'tech-1', detour_minutes: 0, stops_that_day: 3, capability_level: 'qualified' };
    const swap = { netSaving: 19 };
    const road = { netSaving: 16, roadSaving: 16, deltaD1: -10, deltaD2: -6, roadSource: 'google' };
    const run = { config: { minScoreImprovement: 15, removeStabilityFloor: 20 }, lockBoundary: '2026-12-04' };
    const helpers = {
      buildPlacementAudit: () => ({
        improvement: 5,
        newPlacement: { date: DAY_2, window_start: '11:00' },
        scores: {},
        routeMetrics: { model: 'shared_v1', drive_saving_minutes: 0 },
        constraints: {},
      }),
    };

    const res = twoWaySwap._internals.buildSwapLegEval({
      entry: entryA, measuredCurrent: null, targetSlot, partner, fromDate: DAY_1, toDate: DAY_2, swap, road, run, helpers,
    });
    expect(res.audit.routeMetrics.pair_saving_minutes).toBe(16);
    expect(res.audit.routeMetrics.road).toEqual({ source: 'google', saving_minutes: 16, pair_combined: true });
    expect(res.audit.constraints.two_way_swap.road_saving_minutes).toBe(16);
  });
});
