/**
 * Lone-stop day clearing pass (lone-stop-clear.js + road-check.js confirmLoneStopOnRoads
 * + apply.js applyAutoDispatchLoneStopMove + two-stop-clear.js non-churn):
 * - enablement & config kill-switch (`loneStopClearMaxPerRun: 0`)
 * - full home -> stop -> home source drive & fail-closed Google road confirmation
 * - candidate filtering (no Sunday, bounce guard, keepTech, tight arrival margin, no regression, repeat-move eligible)
 * - broad source verification (rejects any second row: unassigned, held, completed, windowless, route_order drift)
 * - narrow destination verification (requires >= 1 assigned active stop for destination tech; rejects unassigned-only & empty & wet)
 * - single-run swap-loop prevention (dry_run & apply), 1-clear-per-visit-ever cap, and two-stop-clear non-churn
 * - transactional commit guards (`applyAutoDispatchLoneStopMove`) and audit email formatting
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const db = require('../models/db');
const loneStopClear = require('../services/auto-dispatch/lone-stop-clear');
const twoStopClear = require('../services/auto-dispatch/two-stop-clear');
const candidateSlots = require('../services/auto-dispatch/candidate-slots');
const roadCheck = require('../services/auto-dispatch/road-check');
const rainTerm = require('../services/auto-dispatch/rain-term');
const { HQ } = require('../services/auto-dispatch/geo');
const { formatMoveDetail } = require('../services/auto-dispatch/nightly-audit-email')._private;

const {
  isEnabled,
  loneClearFloor,
  runLoneStopClearPass,
  hasAssignedTechStop,
  loneStopSourceDrive,
  filterLoneCandidates,
  liveLoneRowValid,
  groupLoneCandidateBuckets,
  evaluateLoneCandidates,
} = loneStopClear;
const { ROAD_LEGS, confirmLoneStopOnRoads } = roadCheck;

const NORTH_A = { lat: 27.554, lng: -82.396 };
const NORTH_EXIST = { lat: 27.560, lng: -82.400 };
const SOUTH_B = { lat: 27.250, lng: -82.450 };

describe('lone-stop-clear pure rules & guards', () => {
  const savedGate = process.env.GATE_AUTO_DISPATCH_SHARED_MODEL;
  beforeAll(() => { process.env.GATE_AUTO_DISPATCH_SHARED_MODEL = 'true'; });
  afterAll(() => {
    if (savedGate === undefined) delete process.env.GATE_AUTO_DISPATCH_SHARED_MODEL;
    else process.env.GATE_AUTO_DISPATCH_SHARED_MODEL = savedGate;
  });

  const config = {
    minDayMoveDriveSavingMinutes: 6,
    minutesRuleSavingMinutes: 10,
    minutesRuleSecondMoveSavingMinutes: 15,
    loneStopClearMaxPerRun: 3,
    roadCheckEnabled: true,
    keepTech: true,
    bounceCooldownDays: 30,
  };

  test('isEnabled honors shared model, road check, drive floor, and loneStopClearMaxPerRun kill switch', () => {
    expect(isEnabled(config)).toBe(true);
    expect(loneClearFloor(config)).toBe(6);
    expect(isEnabled({ ...config, loneStopClearMaxPerRun: 0 })).toBe(false);
    expect(isEnabled({ ...config, roadCheckEnabled: false })).toBe(false);
    expect(isEnabled({ ...config, minDayMoveDriveSavingMinutes: 0 })).toBe(false);
  });

  test('loneStopSourceDrive captures full home round-trip and road leg timing', () => {
    const stop = {
      id: 'jane', scheduled_date: '2027-01-09', geo: NORTH_A,
      startMin: 780, window_start: '13:00', estimated_duration_minutes: 60,
    };
    const src = loneStopSourceDrive(stop, HQ, '2027-01-09', 480);
    expect(src).not.toBeNull();
    expect(src.driveMinutes).toBeGreaterThan(20);
    expect(src.roadLegs).toMatchObject({
      date: '2027-01-09',
      firstStartMin: 780,
      firstDurationMin: 60,
      home: HQ,
      stop: NORTH_A,
    });
    expect(src.roadLegs.firstDepMin).toBeLessThan(780);
    expect(loneStopSourceDrive({ ...stop, geo: null }, HQ, '2027-01-09')).toBeNull();
  });

  test('confirmLoneStopOnRoads requires real Google traffic >= floor and fails closed when unavailable', async () => {
    const sourceLegs = {
      date: '2027-01-09', firstDepMin: 760, firstStartMin: 780, firstDurationMin: 60, home: HQ, stop: NORTH_A,
    };
    const cand = {
      saving: 14,
      roadSpec: {
        date: '2027-01-13',
        subChain: {
          prev: NORTH_EXIST,
          home: HQ,
          prevDepMin: 600,
          baseDepMin: 600,
          proposedStops: [{ geo: NORTH_A, startMin: 660, durationMin: 60 }],
          baselineStops: [],
          tailStops: [],
        },
      },
    };
    const asked = [];
    const travel = {
      preload: jest.fn(async () => {}),
      lookup: jest.fn((leg) => {
        asked.push(leg);
        if (leg.date === '2027-01-09') return { minutes: 14, source: 'google_traffic' }; // 28 min round trip
        if (leg.from === NORTH_EXIST && leg.to === NORTH_A) return { minutes: 3, source: 'google_traffic' };
        if (leg.from === NORTH_A && leg.to === HQ) return { minutes: 14, source: 'google_traffic' };
        if (leg.from === NORTH_EXIST && leg.to === HQ) return { minutes: 14, source: 'google_traffic' };
        return null;
      }),
    };
    const ok = await confirmLoneStopOnRoads([cand], { sourceLegs, floor: 6, config, travel });
    expect(ok).not.toBeNull();
    expect(ok.road).toEqual({
      source_drive_minutes: 28,
      added_drive_minutes: 3,
      saving_minutes: 25,
      source: 'google',
    });
    // Return leg departs after 780 + 60 = 840.
    expect(asked[1].departureMin).toBe(840);

    // Fails closed on estimate-only / unavailable Google travel.
    const unavailable = {
      preload: jest.fn(async () => {}),
      lookup: jest.fn(() => ({ minutes: 10, source: 'estimate' })),
    };
    expect(await confirmLoneStopOnRoads([cand], { sourceLegs, floor: 6, config, travel: unavailable })).toBeNull();

    // Fails closed when real-road saving < floor.
    const tinySaving = {
      preload: jest.fn(async () => {}),
      lookup: jest.fn((leg) => {
        if (leg.date === '2027-01-09') return { minutes: 5, source: 'google_traffic' }; // 10 min round trip
        if (leg.from === NORTH_EXIST && leg.to === NORTH_A) return { minutes: 6, source: 'google_traffic' };
        return { minutes: 5, source: 'google_traffic' }; // added = 6, saving = 4 < 6
      }),
    };
    expect(await confirmLoneStopOnRoads([cand], { sourceLegs, floor: 6, config, travel: tinySaving })).toBeNull();
  });

  test('filterLoneCandidates allows already-moved visits and enforces Sunday, keepTech, bounce, margin, clearedSourceDays, and non-regression', () => {
    const service = { id: 'jane', technician_id: 'tech-1', auto_dispatch_change_count: 1 };
    const prefs = { preferred_day_indexes: [], preferred_time_window: null, effective_time_window: null };
    const current = {
      is_current: true, date: '2027-01-09', start_time: '13:00', technician_id: 'tech-1',
      detour_minutes: 22, stops_that_day: 1, same_area_share: 1, route_minutes: 90, capability_level: 'qualified',
    };
    const currentScore = {
      total_score: 70, customer_preference_score: 25, default_time_score: 0, dry_time_score: 0,
      technician_score: 15, workload_score: 5,
    };
    const leg = { prev: HQ, stop: NORTH_A, next: HQ, date: '2027-01-13', startMin: 600 };
    const mk = (over) => ({
      date: '2027-01-13', start_time: '10:00', end_time: '11:00', technician_id: 'tech-1',
      detour_minutes: 4, stops_that_day: 4, same_area_share: 0.75, route_minutes: 300,
      capability_level: 'qualified', arrival_margin_minutes: 25, [ROAD_LEGS]: leg, ...over,
    });
    const kept = filterLoneCandidates({
      service, current, currentScore, prefs,
      ctx: { recentLeftDates: new Set(['2027-01-12']) },
      sourceDate: '2027-01-09',
      config,
      clearedSourceDays: new Set(['tech-1|2027-01-14']),
      candidates: [
        mk({ date: '2027-01-10', tag: 'sunday' }),
        mk({ date: '2027-01-09', tag: 'same_day' }),
        mk({ date: '2027-01-12', tag: 'bounced' }),
        mk({ date: '2027-01-14', tag: 'already_cleared_source' }),
        mk({ technician_id: 'tech-2', tag: 'other_tech' }),
        mk({ arrival_margin_minutes: 10, tag: 'tight_margin' }),
        mk({ route_minutes: 540, tag: 'overloaded' }),
        mk({ [ROAD_LEGS]: null, tag: 'missing_legs' }),
        mk({ date: '2027-01-13', detour_minutes: 4, tag: 'wed_good' }),
      ],
    });
    expect(kept.map((r) => r.cand.tag)).toEqual(['wed_good']);
  });

  test('liveLoneRowValid rejects any second stop on the source day (unassigned, held, completed, windowless) and route_order drift', () => {
    const svc = { id: 'jane', customer_id: 'cust-j', technician_id: 'tech-1' };
    const onlyJane = [{ id: 'jane', technician_id: 'tech-1', customer_id: 'cust-j', route_order: null, status: 'confirmed', visit_id: null, window_start: '13:00:00' }];
    expect(liveLoneRowValid(onlyJane, svc, 'tech-1')).toEqual({ routeOrder: null });
    expect(liveLoneRowValid(onlyJane, svc, 'tech-1', null)).toEqual({ routeOrder: null });
    expect(liveLoneRowValid(onlyJane, svc, 'tech-1', 1)).toBeNull();
    // Second row (e.g. held, unassigned, completed, or live hold) aborts the clear.
    expect(liveLoneRowValid([
      ...onlyJane,
      { id: 'other', technician_id: null, customer_id: 'cust-2', route_order: null, status: 'pending', visit_id: null, window_start: null },
    ], svc, 'tech-1')).toBeNull();
    // Grouped visit rejected.
    expect(liveLoneRowValid([{ ...onlyJane[0], visit_id: 'grp-1' }], svc, 'tech-1')).toBeNull();
  });

  test('hasAssignedTechStop rejects empty and unassigned-only destination days', () => {
    expect(hasAssignedTechStop([], 'tech-1')).toBe(false);
    expect(hasAssignedTechStop([{ id: 'u1', technician_id: null }], 'tech-1')).toBe(false);
    expect(hasAssignedTechStop([{ id: 'o1', technician_id: 'tech-2' }], 'tech-1')).toBe(false);
    expect(hasAssignedTechStop([{ id: 'u1', technician_id: null }, { id: 'a1', technician_id: 'tech-1' }], 'tech-1')).toBe(true);
  });

  test('groupLoneCandidateBuckets & two-stop-clear exclude prior lone-stop-cleared and claimed visits', () => {
    const mkEntry = (id, date) => ({
      service: { id, technician_id: 'tech-1', scheduled_date: date, window_start: '10:00:00', visit_id: null },
      evalResult: { kind: 'no_change', conflict: null },
    });
    const map = new Map([
      ['v1', mkEntry('v1', '2027-01-09')],
      ['v2', mkEntry('v2', '2027-01-11')],
      ['p1', mkEntry('p1', '2027-01-13')],
      ['p2', mkEntry('p2', '2027-01-13')],
    ]);
    const loneBuckets = groupLoneCandidateBuckets(map, new Set(), new Set(), new Set(['v1']));
    expect(loneBuckets.map(([k]) => k)).toEqual(['tech-1|2027-01-11']);

    // two-stop-clear refuses a 2-stop day when either stop already had a lone-stop clear.
    const pairBucketsWithPrior = twoStopClear._internals.groupCandidateBuckets(map, new Set(), new Set(), new Set(['p1']));
    expect(pairBucketsWithPrior).toEqual([]);
    const pairBucketsClean = twoStopClear._internals.groupCandidateBuckets(map, new Set(), new Set(), new Set(['v1']));
    expect(pairBucketsClean.map(([k]) => k)).toEqual(['tech-1|2027-01-13']);
  });

  test('evaluateLoneCandidates skips unassigned-only and forecast-wet destinations', async () => {
    jest.spyOn(candidateSlots._internals, 'loadDayStopRows').mockResolvedValue([
      { id: 'u1', technician_id: null, dateStr: '2027-01-12', window_start: '09:00', startMin: 540, estimated_duration_minutes: 60, geo: NORTH_EXIST },
      { id: 'w1', technician_id: 'tech-1', dateStr: '2027-01-13', window_start: '09:00', startMin: 540, estimated_duration_minutes: 60, geo: NORTH_EXIST },
      { id: 'd1', technician_id: 'tech-1', dateStr: '2027-01-14', window_start: '09:00', startMin: 540, estimated_duration_minutes: 60, geo: NORTH_EXIST },
    ]);
    jest.spyOn(candidateSlots._internals, 'loadStartPoints').mockResolvedValue();
    jest.spyOn(candidateSlots._internals, 'homeFor').mockReturnValue(HQ);
    jest.spyOn(rainTerm, 'isForecastWetDestination').mockImplementation(async (_s, _svc, date) => date === '2027-01-13');

    const service = {
      id: 'jane', customer_id: 'cust-j', technician_id: 'tech-1', scheduled_date: '2027-01-09',
      window_start: '13:00:00', estimated_duration_minutes: 60, customer_latitude: NORTH_A.lat, customer_longitude: NORTH_A.lng,
    };
    const mkRow = (date, index) => ({
      cand: { date, start_time: '10:00', end_time: '11:00', technician_id: 'tech-1' },
      sc: { total_score: 85 }, gain: 12, index,
    });
    const out = await evaluateLoneCandidates({
      entry: { service, ctx: { startPoints: new Map() } },
      top: [mkRow('2027-01-12', 0), mkRow('2027-01-13', 1), mkRow('2027-01-14', 2)],
      sourceInfo: { driveMinutes: 32 },
      floor: 6,
      run: { config: { departureMinutes: 480 }, rainTerm: { mode: 'live' }, today: '2026-12-21' },
      dryRunMovedIds: new Set(),
    });
    expect(out.map((c) => c.slot.date)).toEqual(['2027-01-14']);
    jest.restoreAllMocks();
  });
});

describe('runLoneStopClearPass orchestration, swap-loop safety, and transactional apply', () => {
  const savedGate = process.env.GATE_AUTO_DISPATCH_SHARED_MODEL;
  beforeAll(() => { process.env.GATE_AUTO_DISPATCH_SHARED_MODEL = 'true'; });
  afterAll(() => {
    if (savedGate === undefined) delete process.env.GATE_AUTO_DISPATCH_SHARED_MODEL;
    else process.env.GATE_AUTO_DISPATCH_SHARED_MODEL = savedGate;
  });
  afterEach(() => { jest.restoreAllMocks(); });

  function makeChain(rows) {
    const c = {};
    ['where', 'whereIn', 'whereNotIn', 'whereNotNull', 'whereNull', 'orWhereNull', 'whereRaw', 'leftJoin'].forEach((m) => { c[m] = () => c; });
    c.select = async () => rows;
    return c;
  }

  test('prevents single-run A<->B swap loop in dry_run when two 1-stop days target each other', async () => {
    const svcA = {
      id: 'svc-a', customer_id: 'cust-a', technician_id: 'tech-1', scheduled_date: '2027-01-08',
      window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 60, status: 'confirmed',
      visit_id: null, auto_dispatch_change_count: 1, customer_latitude: NORTH_A.lat, customer_longitude: NORTH_A.lng,
    };
    const svcB = {
      id: 'svc-b', customer_id: 'cust-b', technician_id: 'tech-1', scheduled_date: '2027-01-09',
      window_start: '12:00:00', window_end: '13:00:00', estimated_duration_minutes: 60, status: 'confirmed',
      visit_id: null, auto_dispatch_change_count: 1, customer_latitude: NORTH_EXIST.lat, customer_longitude: NORTH_EXIST.lng,
    };
    const prefs = { preferred_day_indexes: [], preferred_time_window: null, effective_time_window: null, raw_snapshot: {} };
    const ctx = { db, nowDate: new Date('2026-12-21T09:00:00Z'), recentLeftDates: null, startPoints: new Map() };
    const entryA = { service: svcA, prefs, ctx, evalResult: { kind: 'no_change', audit: {} }, noChange: { reason_code: 'NO_SCORE_IMPROVEMENT' } };
    const entryB = { service: svcB, prefs, ctx, evalResult: { kind: 'no_change', audit: {} }, noChange: { reason_code: 'NO_SCORE_IMPROVEMENT' } };

    db.mockImplementation(() => makeChain([
      { id: svcA.id, technician_id: 'tech-1', customer_id: 'cust-a', route_order: null, status: 'confirmed', visit_id: null, window_start: '10:00:00' },
    ]));
    jest.spyOn(candidateSlots, 'findValidCandidateSlots').mockResolvedValue({
      current: { is_current: true, date: '2027-01-08', start_time: '10:00', technician_id: 'tech-1', detour_minutes: 24, stops_that_day: 1, route_minutes: 90, capability_level: 'qualified' },
      candidates: [{
        date: '2027-01-09', start_time: '10:00', end_time: '11:00', technician_id: 'tech-1',
        detour_minutes: 4, stops_that_day: 1, route_minutes: 160, capability_level: 'qualified', arrival_margin_minutes: 25,
        [ROAD_LEGS]: { prev: HQ, stop: NORTH_A, next: NORTH_EXIST, date: '2027-01-09', startMin: 600 },
      }],
    });
    jest.spyOn(candidateSlots._internals, 'loadDayStopRows').mockResolvedValue([
      { id: svcB.id, technician_id: 'tech-1', dateStr: '2027-01-09', window_start: '12:00', startMin: 720, estimated_duration_minutes: 60, geo: NORTH_EXIST },
    ]);
    jest.spyOn(candidateSlots._internals, 'loadStartPoints').mockResolvedValue();
    jest.spyOn(candidateSlots._internals, 'homeFor').mockReturnValue(HQ);
    jest.spyOn(roadCheck, 'confirmLoneStopOnRoads').mockImplementation(async (cands) => ({
      candidate: cands[0],
      road: { source_drive_minutes: 28, added_drive_minutes: 4, saving_minutes: 24, source: 'google' },
    }));

    const run = {
      runId: 'run-1',
      config: {
        mode: 'dry_run', maxChangesPerRun: 10, minDayMoveDriveSavingMinutes: 6,
        loneStopClearMaxPerRun: 3, minScoreImprovement: 15, removeStabilityFloor: 20,
        roadCheckEnabled: true, departureMinutes: 480, keepTech: true,
      },
      nowDate: new Date('2026-12-21T09:00:00Z'),
      lockBoundary: '2026-12-26',
      totals: { changed: 0, recommended: 0, failed: 0 },
      pairEligible: new Map([['svc-a', entryA], ['svc-b', entryB]]),
      claimedPairIds: new Set(),
      priorLoneStopClearIds: new Set(),
      priorLoneStopClearFailed: false,
      quarantinedIds: new Set(),
      roadTravel: {},
    };
    const logDryRunLoneStop = jest.fn(async () => {});
    const helpers = {
      recheckPairEntry: jest.fn(async () => true),
      buildPlacementAudit: jest.fn(() => ({ improvement: 14, newPlacement: {}, scores: {}, routeMetrics: {}, constraints: {} })),
      logDryRunLoneStop,
    };

    const cleared = await runLoneStopClearPass(run, helpers);
    // A moves onto B's day (Jan 9); B's day is now in touchedDestDays so B does NOT swap back to Jan 8!
    expect(cleared).toBe(1);
    expect(logDryRunLoneStop).toHaveBeenCalledTimes(1);
    expect(logDryRunLoneStop.mock.calls[0][0].id).toBe('svc-a');
    expect(run.claimedPairIds.has('svc-a')).toBe(true);
    expect(run.claimedPairIds.has('svc-b')).toBe(false);
  });

  test('fails closed when priorLoneStopClearFailed is true', async () => {
    const run = {
      config: { mode: 'apply', minDayMoveDriveSavingMinutes: 6, loneStopClearMaxPerRun: 3, roadCheckEnabled: true },
      pairEligible: new Map([['svc-a', { service: { id: 'svc-a', technician_id: 'tech-1', scheduled_date: '2027-01-09', window_start: '13:00:00' }, evalResult: { kind: 'no_change' } }]]),
      priorLoneStopClearFailed: true,
      totals: { changed: 0 },
    };
    const helpers = { recheckPairEntry: jest.fn() };
    expect(await runLoneStopClearPass(run, helpers)).toBe(0);
    expect(helpers.recheckPairEntry).not.toHaveBeenCalled();
  });

  test('applyAutoDispatchLoneStopMove locks source + destination days, refuses on verifySourceInTrx false, and commits cleanly when valid', async () => {
    const SmartRebooker = require('../services/rebooker');
    const occupancy = require('../services/scheduling/occupancy');
    const techDayLock = require('../services/scheduling/tech-day-lock');
    const { applyAutoDispatchLoneStopMove } = require('../services/auto-dispatch/apply');

    const svc = {
      id: 'jane', customer_id: 'cust-j', technician_id: 'tech-1', scheduled_date: '2027-01-09',
      window_start: '13:00:00', window_end: '14:00:00', estimated_duration_minutes: 60, status: 'confirmed',
      visit_id: null, auto_dispatch_locked: false, auto_dispatch_excluded: false,
    };
    const best = { date: '2027-01-13', start_time: '10:00', end_time: '11:00', technician_id: 'tech-1' };
    db.mockImplementation(() => ({
      where: () => ({ first: async () => svc }),
    }));
    const fakeTrx = { isLoneTrx: true };
    db.transaction = jest.fn(async (cb) => cb(fakeTrx));
    const occSpy = jest.spyOn(occupancy, 'acquireOccupancyLock').mockResolvedValue();
    const tdSpy = jest.spyOn(techDayLock, 'lockTechDays').mockResolvedValue();
    const rebookSpy = jest.spyOn(SmartRebooker, 'reschedule').mockResolvedValue({ ok: true, landedStatus: 'confirmed' });

    // Refuses cleanly without calling SmartRebooker when TOCTOU check fails inside trx.
    await expect(applyAutoDispatchLoneStopMove(
      { service: svc, best, config: {} },
      'run-1',
      { sourceTechId: 'tech-1', sourceDate: '2027-01-09', verifySourceInTrx: async () => false },
    )).rejects.toMatchObject({ code: 'ROUTE_ORDER_CHANGED' });
    expect(rebookSpy).not.toHaveBeenCalled();
    expect(occSpy.mock.calls.map((c) => c[1])).toEqual(['2027-01-09', '2027-01-13']);
    expect(tdSpy).toHaveBeenCalledTimes(1);

    // Commits with pinned expect fields when verifySourceInTrx passes.
    const res = await applyAutoDispatchLoneStopMove(
      { service: svc, best, config: {} },
      'run-1',
      { sourceTechId: 'tech-1', sourceDate: '2027-01-09', verifySourceInTrx: async () => true },
    );
    expect(res.ok).toBe(true);
    expect(rebookSpy).toHaveBeenCalledTimes(1);
    expect(rebookSpy.mock.calls[0][5].trx).toBe(fakeTrx);
    expect(rebookSpy.mock.calls[0][5].expect).toMatchObject({
      customer_id: 'cust-j',
      estimated_duration_minutes: 60,
    });
  });

  test('nightly-audit-email formatMoveDetail displays lone-stop day clear cleanly', () => {
    const detail = formatMoveDetail({
      old_scheduled_date: '2027-01-09',
      old_window_start: '13:00:00',
      route_metrics_snapshot: { road: { saving_minutes: 14 } },
      constraints_checked: { lone_stop_clear: { source_date: '2027-01-09', drive_saving_minutes: 14 } },
    });
    expect(detail).toContain('1-stop day clear off');
    expect(detail).toContain('saves 14 road min');
    expect(SOUTH_B.lat).toBeLessThan(NORTH_A.lat);
  });
});
