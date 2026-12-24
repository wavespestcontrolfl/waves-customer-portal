'use strict';

/**
 * Tests for Part 2: 4:10 AM full-day cascading repack post-pass
 * (GATE_AUTO_DISPATCH_FULL_DAY_REPACK = off | shadow | true, owner 2026-11-29 /grill-me).
 */
const featureGates = require('../config/feature-gates');
const fullDayRepack = require('../services/auto-dispatch/full-day-repack');
const fullDayRepackApply = require('../services/auto-dispatch/full-day-repack-apply');
const { etDateString, addETDays } = require('../utils/datetime-et');

const {
  repackMode,
  isEnabled,
  isEligibleEntry,
  runFullDayRepackPass,
  _internals: R,
} = fullDayRepack;

const {
  REPACK_INITIATOR,
  REPACK_REASON_CODE,
  applyAutoDispatchFullDayRepack,
  _internals: A,
} = fullDayRepackApply;

describe('GATE_AUTO_DISPATCH_FULL_DAY_REPACK gate & eligibility', () => {
  const savedGate = process.env.GATE_AUTO_DISPATCH_FULL_DAY_REPACK;
  const savedShared = process.env.GATE_SHARED_ARRIVAL_WINDOWS;

  afterEach(() => {
    if (savedGate === undefined) delete process.env.GATE_AUTO_DISPATCH_FULL_DAY_REPACK;
    else process.env.GATE_AUTO_DISPATCH_FULL_DAY_REPACK = savedGate;
    if (savedShared === undefined) delete process.env.GATE_SHARED_ARRIVAL_WINDOWS;
    else process.env.GATE_SHARED_ARRIVAL_WINDOWS = savedShared;
  });

  test('gate defaults dark (off) and parses shadow / true case-insensitively at call time', () => {
    delete process.env.GATE_AUTO_DISPATCH_FULL_DAY_REPACK;
    expect(featureGates.autoDispatchFullDayRepackMode()).toBe('off');
    expect(featureGates.autoDispatchFullDayRepackLive()).toBe(false);
    expect(repackMode()).toBe('off');
    expect(isEnabled({ guardMode: 'flex' })).toBe(false);

    process.env.GATE_AUTO_DISPATCH_FULL_DAY_REPACK = '  SHADOW ';
    expect(featureGates.autoDispatchFullDayRepackMode()).toBe('shadow');
    expect(featureGates.autoDispatchFullDayRepackLive()).toBe(false);
    expect(isEnabled({ guardMode: 'flex' })).toBe(true);
    expect(isEnabled({ guardMode: 'tiers' })).toBe(false);

    process.env.GATE_AUTO_DISPATCH_FULL_DAY_REPACK = 'true';
    expect(featureGates.autoDispatchFullDayRepackMode()).toBe('true');
    expect(featureGates.autoDispatchFullDayRepackLive()).toBe(true);
    expect(isEnabled({ guardMode: 'flex' })).toBe(true);

    process.env.GATE_AUTO_DISPATCH_FULL_DAY_REPACK = 'invalid';
    expect(featureGates.autoDispatchFullDayRepackMode()).toBe('off');
  });

  test('shared arrival window maxPerHour and hired-tech home-6 cutoff gate strictly on sharedWindowsMode === true', () => {
    const hiredEnvOff = {
      openMin: 8 * 60,
      closeMin: 17 * 60,
      sharedWindowsMode: 'off',
      techRoles: new Map([['t1', 'technician']]),
      shiftOf: () => null,
    };
    const pOff = R.resolveTechDayPolicy(hiredEnvOff, 't1', '2026-12-08');
    expect(pOff.liveMaxPerHour).toBe(1);
    expect(pOff.returnByMin).toBeNull();

    const pShadow = R.resolveTechDayPolicy({ ...hiredEnvOff, sharedWindowsMode: 'shadow' }, 't1', '2026-12-08');
    expect(pShadow.liveMaxPerHour).toBe(1);
    expect(pShadow.returnByMin).toBeNull();

    const pLiveHired = R.resolveTechDayPolicy({ ...hiredEnvOff, sharedWindowsMode: 'true' }, 't1', '2026-12-08');
    expect(pLiveHired.liveMaxPerHour).toBe(2);
    expect(pLiveHired.returnByMin).toBe(18 * 60);

    const pLiveAdmin = R.resolveTechDayPolicy(
      { ...hiredEnvOff, sharedWindowsMode: 'true', techRoles: new Map([['t1', 'admin']]) },
      't1',
      '2026-12-08',
    );
    expect(pLiveAdmin.liveMaxPerHour).toBe(2);
    expect(pLiveAdmin.returnByMin).toBeNull();
  });

  test('isEligibleEntry admits only standalone placed flex no_change visits with coords', () => {
    const baseService = {
      id: 's1',
      visit_id: null,
      technician_id: 't1',
      scheduled_date: '2026-12-10',
      window_start: '09:00:00',
      lat: 27.33,
      lng: -82.53,
    };
    const evalOk = { kind: 'no_change', conflict: null };
    const ctxOk = { tierWindow: { dateFrom: '2026-12-05', dateTo: '2026-12-15' }, tierMeta: { mode: 'flex' } };

    expect(isEligibleEntry(baseService, evalOk, ctxOk)).toBe(true);
    expect(isEligibleEntry({ ...baseService, visit_id: 'vg1' }, evalOk, ctxOk)).toBe(false);
    expect(isEligibleEntry({ ...baseService, lat: null, lng: null }, evalOk, ctxOk)).toBe(false);
    expect(isEligibleEntry(baseService, { kind: 'move' }, ctxOk)).toBe(false);
    expect(isEligibleEntry(baseService, { kind: 'no_change', conflict: { kind: 'overlap' } }, ctxOk)).toBe(false);
    expect(isEligibleEntry(baseService, evalOk, { tierWindow: {}, tierMeta: { mode: 'tiers' } })).toBe(false);
  });

  test('runFullDayRepackPass returns immediately (0 queries, 0 writes) when gate is off', async () => {
    delete process.env.GATE_AUTO_DISPATCH_FULL_DAY_REPACK;
    const res = await runFullDayRepackPass(
      { runId: 'r1', config: { guardMode: 'flex', mode: 'apply' }, repackEligible: new Map([['s1', {}]]) },
      {},
    );
    expect(res).toEqual({ mode: 'off', candidates: 0, moved: 0, savedMinutes: 0, shadowMoves: [] });
  });
});

describe('full-day repack planner helpers, dry_time relaxation, ranking, and single-visit road check', () => {
  test('makeCandidatePlannerStop uses late synthetic baseline so afternoon slots remain legal', () => {
    const stop = R.makeCandidatePlannerStop(
      { id: 'v1', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 45, service_type: 'General Pest' },
      { lat: 27.33, lng: -82.53 },
      null,
    );
    expect(stop.slotStartMin).toBe(19 * 60);
    expect(stop.movable).toBe(true);
    expect(stop.slotWidthMin).toBe(60);
  });

  test('runPlanDayWithDryTimeFallback relaxes ONLY soft dry_time while keeping explicit customer prefs hard', () => {
    const home = { lat: 27.35, lng: -82.50 };
    const mkEntry = (id, hour, pref, prefSource, lat) => ({
      row: {
        id,
        window_start: `${String(hour).padStart(2, '0')}:00:00`,
        window_end: `${String(hour + 1).padStart(2, '0')}:00:00`,
        estimated_duration_minutes: 45,
        service_type: 'Lawn Spray',
        lat,
        lng: -82.50,
      },
      why: null,
      pref,
      prefSource,
    });
    const softMorning = { startMin: 8 * 60, endMin: 12 * 60 };
    const explicitMorning = { startMin: 8 * 60, endMin: 10 * 60 };
    const entries = [
      mkEntry('a', 8, explicitMorning, 'customer', 27.36),
      mkEntry('b', 9, softMorning, 'dry_time', 27.37),
      mkEntry('c', 10, softMorning, 'dry_time', 27.38),
      mkEntry('d', 11, softMorning, 'dry_time', 27.39),
    ];
    const techRows = entries.map((e) => e.row);
    const dayCtx = { toldStart: new Map(), toldCap: new Map() };
    const dayReplan = require('../services/day-replan/index');
    const groups = R.groupEntriesByCoVisit(techRows, entries);
    const stops = dayReplan._internals.buildPlannerStops(groups);
    const candStop = R.makeCandidatePlannerStop(
      { id: 'v_new', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 45, service_type: 'Lawn Spray' },
      { lat: 27.40, lng: -82.50 },
      softMorning,
    );
    // 5 stops in 4 morning hours (maxPerHour=1): infeasible with soft dry_time, feasible after relaxing ONLY soft dry_time!
    const solved = R.runPlanDayWithDryTimeFallback({
      techRows,
      entries,
      groups,
      dayCtx,
      stops,
      addCandidate: { stop: candStop, prefSource: 'dry_time' },
      options: { firstHour: 8, closeMin: 17 * 60, minSavingMin: 0, marginMin: 15, promiseMin: 120, blocks: [], blockedHours: [], maxPerHour: 1 },
      home,
      departureMin: 8 * 60,
    });
    expect(solved.res.best).toBeTruthy();
    // Explicit customer pref on stop 'a' (8-10 AM) MUST remain strictly honored!
    expect(solved.res.best.slots.a).toBeGreaterThanOrEqual(8 * 60);
    expect(solved.res.best.slots.a).toBeLessThan(10 * 60);
  });

  test('groupEntriesByCoVisit merges same-tech co-visit rows into one stop and propagates locks across partners', () => {
    const r1 = {
      id: 'cv1', visit_id: null, customer_id: 'c1', technician_id: 't1', window_start: '09:00:00', window_end: '10:00:00',
      service_address_line1: '100 Main St', service_address_city: 'Sarasota', service_address_zip: '34232',
      lat: 27.35, lng: -82.50, estimated_duration_minutes: 45,
    };
    const r2 = {
      id: 'cv2', visit_id: null, customer_id: 'c1', technician_id: 't1', window_start: '09:00:00', window_end: '10:00:00',
      service_address_line1: '100 Main St', service_address_city: 'Sarasota', service_address_zip: '34232',
      lat: 27.35, lng: -82.50, estimated_duration_minutes: 30,
    };
    const r3 = {
      id: 'other', visit_id: null, customer_id: 'c2', technician_id: 't1', window_start: '11:00:00', window_end: '12:00:00',
      service_address_line1: '200 Oak Ave', service_address_city: 'Sarasota', service_address_zip: '34232',
      lat: 27.38, lng: -82.50, estimated_duration_minutes: 45,
    };
    const entries = [
      { row: r1, why: 'person_placed', pref: null, prefSource: null },
      { row: r2, why: null, pref: null, prefSource: null },
      { row: r3, why: null, pref: null, prefSource: null },
    ];
    const groups = R.groupEntriesByCoVisit([r3, r2, r1], entries);
    expect(groups).toHaveLength(2);
    expect(groups[0].map((e) => e.row.id)).toEqual(['cv1', 'cv2']);
    expect(groups[0].every((e) => e.why === 'person_placed')).toBe(true);
    expect(groups[1].map((e) => e.row.id)).toEqual(['other']);
  });

  test('configured tech shift sets closeByWork=true, rounds mid-hour shift starts up, and prevents work past shift end', () => {
    const env = {
      openMin: 8 * 60,
      closeMin: 17 * 60,
      sharedWindowsMode: 'off',
      techRoles: new Map([['t1', 'technician']]),
      shiftOf: () => ({ startMin: 8 * 60 + 30, endMin: 17 * 60 }),
    };
    const policy = R.resolveTechDayPolicy(env, 't1', '2026-12-08');
    expect(policy.closeByWork).toBe(true);
    expect(policy.firstHour).toBe(9);
    expect(policy.closeMin).toBe(17 * 60);

    // 90-min work stop with a 1-hr window cannot be placed at 16:00 when shift closes at 17:00
    const longStop = {
      id: 'long1', lat: 27.35, lng: -82.50, slotStartMin: 16 * 60, slotWidthMin: 60,
      workMin: 90, storedMin: 90, movable: true, pref: { startMin: 16 * 60, endMin: 17 * 60 },
    };
    const blocked = R.solveSingleStopDay(longStop, {
      home: { lat: 27.35, lng: -82.50 },
      departureMin: 8 * 60,
      firstHour: 9,
      closeMin: 17 * 60,
      closeByWork: true,
      blocks: [],
      blockedHours: [],
      returnByMin: null,
    });
    expect(blocked.feasible).toBe(false);
  });

  test('withTechRamp resolves technician ramp_extra_minutes into both candidate planner stop and simulation row', () => {
    const rawSvc = {
      id: 'v_ramp', technician_id: 't_new', window_start: '09:00:00', window_end: '10:00:00',
      estimated_duration_minutes: 45, service_type: 'General Pest',
    };
    const run = { rampMinutes: new Map([['t_new', 20]]) };
    const enriched = R.withTechRamp(rawSvc, run);
    expect(enriched.ramp_extra_minutes).toBe(20);

    const baseStop = R.makeCandidatePlannerStop(rawSvc, { lat: 27.35, lng: -82.50 }, null);
    const rampStop = R.makeCandidatePlannerStop(enriched, { lat: 27.35, lng: -82.50 }, null);
    expect(rampStop.workMin).toBe(baseStop.workMin + 20);

    const simRow = R.makeCandidateSyntheticRow(enriched, { lat: 27.35, lng: -82.50 }, '2026-12-09', 10 * 60);
    expect(simRow.ramp_extra_minutes).toBe(20);
  });

  test('rankRepackCandidates puts non-Sunday first, then highest netSaving, then fewest shifted neighbors', () => {
    const ranked = R.rankRepackCandidates([
      { isSun: true, netSaving: 40, neighborMoves: [], destDate: '2026-12-06' },
      { isSun: false, netSaving: 22, neighborMoves: [1, 2], destDate: '2026-12-08' },
      { isSun: false, netSaving: 22, neighborMoves: [1], destDate: '2026-12-09' },
      { isSun: false, netSaving: 30, neighborMoves: [1, 2, 3], destDate: '2026-12-10' },
    ]);
    expect(ranked.map((c) => `${c.destDate}:${c.netSaving}:${c.neighborMoves.length}`)).toEqual([
      '2026-12-10:30:3',
      '2026-12-09:22:1',
      '2026-12-08:22:2',
      '2026-12-06:40:0',
    ]);
  });

  test('confirmRepackOnRoads checks ONLY the moved visit 3+3 legs and rejects when real-road saving drops below minBar', async () => {
    const preloaded = [];
    const lookupMap = new Map([
      ['27.1,-82.1>27.2,-82.2', 20],
      ['27.2,-82.2>27.3,-82.3', 18],
      ['27.1,-82.1>27.3,-82.3', 10], // orig detour = 20 + 18 - 10 = 28 min
      ['27.4,-82.4>27.2,-82.2', 16],
      ['27.2,-82.2>27.5,-82.5', 16],
      ['27.4,-82.4>27.5,-82.5', 10], // dest detour = 16 + 16 - 10 = 22 min -> saving = 6 min (< 10 minBar!)
    ]);
    const travel = {
      preload: jest.fn(async (legs) => { preloaded.push(...legs); }),
      lookup: (leg) => {
        const key = `${leg.from.lat},${leg.from.lng}>${leg.to.lat},${leg.to.lng}`;
        return { source: 'google_traffic', minutes: lookupMap.get(key) };
      },
    };
    const cand = {
      netSaving: 18,
      minBar: 10,
      roadLegs: {
        orig: [
          { date: '2026-12-08', from: { lat: 27.1, lng: -82.1 }, to: { lat: 27.2, lng: -82.2 }, departureMin: 540 },
          { date: '2026-12-08', from: { lat: 27.2, lng: -82.2 }, to: { lat: 27.3, lng: -82.3 }, departureMin: 540 },
          { date: '2026-12-08', from: { lat: 27.1, lng: -82.1 }, to: { lat: 27.3, lng: -82.3 }, departureMin: 540 },
        ],
        dest: [
          { date: '2026-12-09', from: { lat: 27.4, lng: -82.4 }, to: { lat: 27.2, lng: -82.2 }, departureMin: 600 },
          { date: '2026-12-09', from: { lat: 27.2, lng: -82.2 }, to: { lat: 27.5, lng: -82.5 }, departureMin: 600 },
          { date: '2026-12-09', from: { lat: 27.4, lng: -82.4 }, to: { lat: 27.5, lng: -82.5 }, departureMin: 600 },
        ],
      },
    };

    const failRes = await R.confirmRepackOnRoads(cand, { travel, config: { roadCheckEnabled: true } });
    expect(preloaded).toHaveLength(6);
    expect(failRes.ok).toBe(false);
    expect(failRes.source).toBe('google');
    expect(failRes.savingMinutes).toBe(6);

    // Lower minBar to 5 -> passes
    const passRes = await R.confirmRepackOnRoads({ ...cand, minBar: 5 }, { travel, config: { roadCheckEnabled: true } });
    expect(passRes.ok).toBe(true);
    expect(passRes.savingMinutes).toBe(6);

    // Zero-distance base leg (home -> home on 1-stop day) does not waste a Google preload element
    preloaded.length = 0;
    const loneCand = {
      ...cand,
      minBar: 5,
      roadLegs: {
        orig: [
          { date: '2026-12-08', from: { lat: 27.1, lng: -82.1 }, to: { lat: 27.2, lng: -82.2 }, departureMin: 540 },
          { date: '2026-12-08', from: { lat: 27.2, lng: -82.2 }, to: { lat: 27.1, lng: -82.1 }, departureMin: 540 },
          { date: '2026-12-08', from: { lat: 27.1, lng: -82.1 }, to: { lat: 27.1, lng: -82.1 }, departureMin: 540 },
        ],
        dest: cand.roadLegs.dest,
      },
    };
    const travel2 = {
      preload: jest.fn(async (legs) => { preloaded.push(...legs); }),
      lookup: (leg) => {
        if (leg.from.lat === 27.2 && leg.to.lat === 27.1) return { source: 'google_traffic', minutes: 20 };
        const key = `${leg.from.lat},${leg.from.lng}>${leg.to.lat},${leg.to.lng}`;
        return { source: 'google_traffic', minutes: lookupMap.get(key) };
      },
    };
    const loneRes = await R.confirmRepackOnRoads(loneCand, { travel: travel2, config: { roadCheckEnabled: true } });
    expect(preloaded).toHaveLength(5); // skipped home->home!
    expect(loneRes.ok).toBe(true);
    expect(loneRes.origDetour).toBe(40);
  });

  test('hasSameTechCoVisitOnOrig protects same-tech co-visit pairs from being split', () => {
    const svc = { id: 'v1', customer_id: 'c1', technician_id: 't1' };
    expect(R.hasSameTechCoVisitOnOrig(svc, [svc, { id: 'v2', customer_id: 'c1', technician_id: 't1' }])).toBe(true);
    expect(R.hasSameTechCoVisitOnOrig(svc, [svc, { id: 'v2', customer_id: 'c1', technician_id: 't2' }])).toBe(false);
    expect(R.hasSameTechCoVisitOnOrig(svc, [svc, { id: 'v2', customer_id: 'c2', technician_id: 't1' }])).toBe(false);
  });

  test('buildNeighborMoves expands co-visit groups and skips unchanged stops', () => {
    const groups = [
      [{ row: { id: 'n1', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60 }, pref: null }],
      [
        { row: { id: 'n2a', window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 45 }, pref: null },
        { row: { id: 'n2b', window_start: '10:00:00', window_end: null, estimated_duration_minutes: 30 }, pref: null },
      ],
    ];
    const moves = R.buildNeighborMoves(groups, { n1: 9 * 60, n2a: 11 * 60 });
    expect(moves).toHaveLength(2);
    expect(moves.map((m) => [m.id, m.fromStart, m.toStart, m.openEnd, m.coVisitIds])).toEqual([
      ['n2a', 600, 660, false, ['n2a', 'n2b']],
      ['n2b', 600, 660, true, ['n2a', 'n2b']],
    ]);
  });

  test('executeLiveRepackCandidate proofreads ONLY the day-moved visit and skips commit on proofreader block', async () => {
    const checkProofreader = jest.fn(async () => ({ ok: false, checked: { allowed: false } }));
    const commitFullDayRepack = jest.fn();
    const res = await R.executeLiveRepackCandidate(
      {
        entry: { service: { id: 'v1', technician_id: 't1', scheduled_date: '2026-12-08', window_start: '09:00:00' }, prefs: {}, ctx: {} },
        origDate: '2026-12-08',
        destDate: '2026-12-09',
        originSaving: 25,
        destAdded: 5,
        netSaving: 20,
        minBar: 10,
        targetSlot: { date: '2026-12-09', start_time: '10:00', end_time: '11:00', technician_id: 't1' },
        neighborMoves: [{ id: 'n1', fromStart: 600, toStart: 660 }, { id: 'n2', fromStart: 660, toStart: 720 }],
        roadLegs: { orig: null, dest: null },
        plan: {},
      },
      {},
      { config: { roadCheckEnabled: false, minScoreImprovement: 0, removeStabilityFloor: 0 }, lockBoundary: '2026-12-01' },
      {
        buildPlacementAudit: () => ({ improvement: 20, newPlacement: {}, scores: {}, routeMetrics: {}, constraints: {} }),
        recheckPairEntry: jest.fn(async () => true),
        checkProofreader,
        preferencesChanged: jest.fn(async () => false),
        commitFullDayRepack,
      },
    );
    expect(res).toEqual({ moved: false, savedMinutes: 0 });
    expect(checkProofreader).toHaveBeenCalledTimes(1);
    expect(commitFullDayRepack).not.toHaveBeenCalled();
  });
});

describe('full-day-repack-apply atomic writer & lock/horizon invariants', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('lockRepackDays acquires occupancy, tech-day, and row locks in sorted canonical date order', async () => {
    const calls = [];
    const deps = {
      acquireOccupancyLock: jest.fn(async (_trx, date) => calls.push(`occ:${date}`)),
      lockTechDays: jest.fn(async (_trx, pairs) => calls.push(`td:${pairs.map((p) => `${p.techId || 'null'}@${p.date}`).join(',')}`)),
      lockDayRows: jest.fn(async (_trx, date) => calls.push(`rows:${date}`)),
    };
    await A.lockRepackDays({}, deps, { techId: 't1', origDate: '2026-12-10', destDate: '2026-12-08' });
    expect(calls).toEqual([
      'occ:2026-12-08',
      'occ:2026-12-10',
      'td:t1@2026-12-08,null@2026-12-08,t1@2026-12-10,null@2026-12-10',
      'rows:2026-12-08',
      'rows:2026-12-10',
    ]);
  });

  test('applyAutoDispatchFullDayRepack commits neighbor shifts under day_replan/auto_dispatch_repack without bumping neighbor day-move counts', async () => {
    const autoDispatchApply = require('../services/auto-dispatch/apply');
    const SmartRebooker = require('../services/rebooker');
    const dayReplanApply = require('../services/day-replan/apply');

    const now = new Date('2026-12-01T09:10:00Z');
    const origDate = etDateString(addETDays(now, 6));
    const destDate = etDateString(addETDays(now, 7));

    const movingSvc = {
      id: 'v_move',
      customer_id: 'c_move',
      technician_id: 't1',
      scheduled_date: origDate,
      window_start: '09:00:00',
      window_end: '10:00:00',
      status: 'confirmed',
      estimated_duration_minutes: 60,
    };
    const neighborRow = {
      id: 'n1',
      customer_id: 'c_n1',
      technician_id: 't1',
      scheduled_date: destDate,
      window_start: '10:00:00',
      window_end: '11:00:00',
      status: 'confirmed',
      estimated_duration_minutes: 60,
      auto_dispatch_locked: false,
      auto_dispatch_excluded: false,
      updated_at: '2026-11-30T00:00:00Z',
    };

    jest.spyOn(autoDispatchApply, 'revalidatePlacement').mockResolvedValue({ ok: true, fresh: movingSvc });
    jest.spyOn(autoDispatchApply, 'buildSingleMoveSpec').mockReturnValue({
      newWindow: { start: '10:00', end: '11:00' },
      options: { expect: {} },
      techChanged: false,
    });
    const finalizeSpy = jest.spyOn(autoDispatchApply, 'finalizeCommittedSingleMove').mockResolvedValue({
      ok: true, pre_status: 'confirmed', post_status: 'confirmed', movedCount: 1,
    });
    const rescheduleSpy = jest.spyOn(SmartRebooker, 'reschedule').mockResolvedValue({
      landedStatus: 'confirmed',
      postCommit: jest.fn(async () => {}),
    });
    const recheckSpy = jest.spyOn(dayReplanApply._internals, 'recheckVisit').mockResolvedValue();
    const writeMovesSpy = jest.spyOn(dayReplanApply._internals, 'writeMoves').mockResolvedValue([
      { id: 'n1', customer_id: 'c_n1', visit_id: null, start: '11:00', end: '12:00' },
    ]);
    const assertNoClashSpy = jest.spyOn(dayReplanApply._internals, 'assertNoClash').mockResolvedValue();
    const writeRouteOrderSpy = jest.spyOn(dayReplanApply._internals, 'writeRouteOrder').mockResolvedValue();
    const afterCommitSpy = jest.spyOn(dayReplanApply._internals, 'afterCommit').mockResolvedValue();

    // Minimal fake trx for tidyOriginRouteOrder (0 stops left on origDate)
    const makeTrx = () => {
      const q = {
        where: () => q,
        whereNotIn: () => q,
        whereRaw: () => q,
        whereNull: () => q,
        whereIn: () => q,
        whereNotNull: () => q,
        select: async () => [],
        update: async () => 0,
      };
      return () => q;
    };
    const fakeConn = {
      transaction: async (fn) => fn(makeTrx()),
    };

    const deps = {
      acquireOccupancyLock: jest.fn(async () => {}),
      lockTechDays: jest.fn(async () => {}),
      lockDayRows: jest.fn(async () => {}),
      loadDayRows: jest.fn(async (_trx, d) => (d === origDate ? [movingSvc] : [neighborRow])),
      versionHash: jest.fn((rows) => `hash:${rows.map((r) => r.id).join(',')}`),
      loadBlocks: jest.fn(async () => []),
      loadLiveDestMeta: jest.fn(async () => ({
        origin: { lat: 27.36, lng: -82.51 },
        departureMin: 8 * 60 + 30,
        returnByMin: 18 * 60,
      })),
      loadProofreaderHoldIds: jest.fn(async () => new Set()),
      getCustomerSchedulingPreferences: jest.fn(async () => ({ preferred_time_window: null })),
      locationFields: [],
      excludedStatuses: ['cancelled', 'completed', 'skipped', 'rescheduled', 'no_show'],
    };

    const out = await applyAutoDispatchFullDayRepack({
      entry: { service: movingSvc, prefs: {}, ctx: {} },
      best: { date: destDate, start_time: '10:00', end_time: '11:00', technician_id: 't1' },
      plan: {
        origHash: 'hash:v_move',
        destHash: 'hash:n1',
        destBeforeRows: [neighborRow],
        destBeforeGroups: [[neighborRow]],
        destBlocks: [],
        neighborMoves: [{ id: 'n1', fromStart: 600, toStart: 660, widthMin: 60, openEnd: false, workMin: 60, pref: null }],
        destRoute: { order: ['v_move', 'n1'], finalStarts: new Map([['v_move', 600], ['n1', 660]]) },
        destFreshMeta: { origin: { lat: 27.35, lng: -82.5 }, blocks: [], returnByMin: null },
      },
      config: {},
      runId: 'run-1',
      runNow: now,
      env: { departureMin: 8 * 60 },
      deps,
      conn: fakeConn,
    });

    expect(out.ok).toBe(true);
    expect(out.shiftedNeighborsCount).toBe(1);
    expect(recheckSpy).toHaveBeenCalledWith(expect.anything(), deps, {
      id: 'n1', dateStr: destDate, toStart: 660, allowSameTechSameCustomer: true, proofreaderHeld: new Set(),
    });
    // Neighbor shift uses day_replan / auto_dispatch_repack (never bumps auto_dispatch_change_count!)
    expect(writeMovesSpy).toHaveBeenCalledWith(expect.anything(), deps, expect.objectContaining({
      dateStr: destDate,
      initiator: REPACK_INITIATOR,
      reasonCode: REPACK_REASON_CODE,
    }));
    expect(rescheduleSpy).toHaveBeenCalledWith(
      'v_move', destDate, { start: '10:00', end: '11:00' }, 'auto_dispatch', 'auto_dispatch',
      expect.objectContaining({ placeInRoute: false, deferSharedArrivalCheckToCaller: true }),
    );
    expect(deps.lockDayRows).toHaveBeenCalledWith(expect.anything(), origDate, true);
    expect(deps.lockDayRows).toHaveBeenCalledWith(expect.anything(), destDate, true);
    expect(deps.loadDayRows).toHaveBeenCalledWith(expect.anything(), origDate, true);
    expect(deps.loadDayRows).toHaveBeenCalledWith(expect.anything(), destDate, true);
    expect(deps.loadLiveDestMeta).toHaveBeenCalledWith(expect.anything(), {
      techId: 't1', destDate, fallbackOrigin: { lat: 27.35, lng: -82.5 },
    });
    expect(assertNoClashSpy).toHaveBeenCalledTimes(1);
    expect(assertNoClashSpy).toHaveBeenCalledWith(expect.anything(), deps, expect.objectContaining({
      dateStr: destDate,
      fresh: expect.objectContaining({ origin: { lat: 27.36, lng: -82.51 }, returnByMin: 18 * 60 }),
      env: expect.objectContaining({ departureMin: 8 * 60 + 30 }),
      now,
      verifyReturnCutoff: true,
      includeBookedExpiredHolds: true,
      includeInterviews: true,
    }));
    expect(writeRouteOrderSpy).toHaveBeenCalledTimes(1);
    expect(writeRouteOrderSpy).toHaveBeenCalledWith(expect.anything(), deps, expect.objectContaining({
      includeBookedExpiredHolds: true,
    }));
    expect(finalizeSpy).toHaveBeenCalledTimes(1);
    expect(afterCommitSpy).toHaveBeenCalledTimes(1);
  });

  test('applyAutoDispatchFullDayRepack aborts cleanly before any writes if neighbor recheckVisit fails', async () => {
    const autoDispatchApply = require('../services/auto-dispatch/apply');
    const SmartRebooker = require('../services/rebooker');
    const dayReplanApply = require('../services/day-replan/apply');

    const movingSvc = {
      id: 'v_move', customer_id: 'c_move', technician_id: 't1', scheduled_date: '2026-12-08',
      window_start: '09:00:00', window_end: '10:00:00', status: 'confirmed', estimated_duration_minutes: 60,
    };
    const neighborRow = {
      id: 'n1', customer_id: 'c_n1', technician_id: 't1', scheduled_date: '2026-12-09',
      window_start: '10:00:00', window_end: '11:00:00', status: 'confirmed', estimated_duration_minutes: 60,
      auto_dispatch_locked: false, auto_dispatch_excluded: false, updated_at: '2026-11-30T00:00:00Z',
    };

    jest.spyOn(autoDispatchApply, 'revalidatePlacement').mockResolvedValue({ ok: true, fresh: movingSvc });
    jest.spyOn(autoDispatchApply, 'buildSingleMoveSpec').mockReturnValue({
      newWindow: { start: '10:00', end: '11:00' }, options: { expect: {} }, techChanged: false,
    });
    const writeMovesSpy = jest.spyOn(dayReplanApply._internals, 'writeMoves').mockResolvedValue([]);
    const rescheduleSpy = jest.spyOn(SmartRebooker, 'reschedule').mockResolvedValue({});
    jest.spyOn(dayReplanApply._internals, 'recheckVisit').mockRejectedValue(
      Object.assign(new Error('visit locked by staff'), { code: 'NOT_MOVABLE', why: 'staff_lock' }),
    );

    const deps = {
      acquireOccupancyLock: jest.fn(async () => {}),
      lockTechDays: jest.fn(async () => {}),
      lockDayRows: jest.fn(async () => {}),
      loadDayRows: jest.fn(async (_trx, d) => (d === '2026-12-08' ? [movingSvc] : [neighborRow])),
      versionHash: jest.fn((rows) => `hash:${rows.map((r) => r.id).join(',')}`),
      loadBlocks: jest.fn(async () => []),
      loadLiveDestMeta: jest.fn(async () => ({
        origin: { lat: 27.36, lng: -82.51 },
        departureMin: 8 * 60 + 30,
        returnByMin: 18 * 60,
      })),
      loadProofreaderHoldIds: jest.fn(async () => new Set()),
      getCustomerSchedulingPreferences: jest.fn(async () => ({ preferred_time_window: null })),
      locationFields: [],
      excludedStatuses: ['cancelled', 'completed', 'skipped', 'rescheduled', 'no_show'],
    };

    await expect(applyAutoDispatchFullDayRepack({
      entry: { service: movingSvc, prefs: {}, ctx: {} },
      best: { date: '2026-12-09', start_time: '10:00', end_time: '11:00', technician_id: 't1' },
      plan: {
        origHash: 'hash:v_move',
        destHash: 'hash:n1',
        destBeforeRows: [neighborRow],
        destBeforeGroups: [[neighborRow]],
        destBlocks: [],
        neighborMoves: [{ id: 'n1', fromStart: 600, toStart: 660, widthMin: 60, openEnd: false, workMin: 60, pref: null }],
        destRoute: { order: ['v_move', 'n1'], finalStarts: new Map([['v_move', 600], ['n1', 660]]) },
        destFreshMeta: { origin: { lat: 27.35, lng: -82.5 }, blocks: [], returnByMin: null },
      },
      config: {},
      runId: 'run-2',
      runNow: new Date('2026-12-01T09:10:00Z'),
      env: { departureMin: 8 * 60 },
      deps,
      conn: { transaction: async (fn) => fn(() => ({ whereIn: () => ({ select: async () => [neighborRow] }) })) },
    })).rejects.toMatchObject({ code: 'NOT_MOVABLE' });

    expect(writeMovesSpy).not.toHaveBeenCalled();
    expect(rescheduleSpy).not.toHaveBeenCalled();
  });

  test('applyAutoDispatchFullDayRepack aborts before writes when manual SMS guard locks moving entry on origDate (even with 0 neighborMoves)', async () => {
    const autoDispatchApply = require('../services/auto-dispatch/apply');
    const SmartRebooker = require('../services/rebooker');
    const dayReplanApply = require('../services/day-replan/apply');

    const movingSvc = {
      id: 'v_move', customer_id: 'c_move', technician_id: 't1', scheduled_date: '2026-12-08',
      window_start: '09:00:00', window_end: '10:00:00', status: 'confirmed', estimated_duration_minutes: 60,
    };
    const neighborRow = {
      id: 'n1', customer_id: 'c_n1', technician_id: 't1', scheduled_date: '2026-12-09',
      window_start: '10:00:00', window_end: '11:00:00', status: 'confirmed', estimated_duration_minutes: 60,
      auto_dispatch_locked: false, auto_dispatch_excluded: false, updated_at: '2026-11-30T00:00:00Z',
    };

    jest.spyOn(autoDispatchApply, 'revalidatePlacement').mockResolvedValue({ ok: true, fresh: movingSvc });
    jest.spyOn(autoDispatchApply, 'buildSingleMoveSpec').mockReturnValue({
      newWindow: { start: '10:00', end: '11:00' }, options: { expect: {} }, techChanged: false,
    });
    const writeMovesSpy = jest.spyOn(dayReplanApply._internals, 'writeMoves').mockResolvedValue([]);
    const rescheduleSpy = jest.spyOn(SmartRebooker, 'reschedule').mockResolvedValue({});
    const loadManualSmsTimePromiseIds = jest.fn(async () => new Set(['v_move']));

    const deps = {
      acquireOccupancyLock: jest.fn(async () => {}),
      lockTechDays: jest.fn(async () => {}),
      lockDayRows: jest.fn(async () => {}),
      loadDayRows: jest.fn(async (_trx, d) => (d === '2026-12-08' ? [movingSvc] : [neighborRow])),
      versionHash: jest.fn((rows) => `hash:${rows.map((r) => r.id).join(',')}`),
      loadBlocks: jest.fn(async () => []),
      loadManualSmsTimePromiseIds,
      now: () => new Date('2026-12-01T09:10:00Z'),
      getCustomerSchedulingPreferences: jest.fn(async () => ({ preferred_time_window: null })),
      locationFields: [],
      excludedStatuses: ['cancelled', 'completed', 'skipped', 'rescheduled', 'no_show'],
    };

    await expect(applyAutoDispatchFullDayRepack({
      entry: { service: movingSvc, prefs: {}, ctx: {} },
      best: { date: '2026-12-09', start_time: '10:00', end_time: '11:00', technician_id: 't1' },
      plan: {
        origHash: 'hash:v_move',
        destHash: 'hash:n1',
        destBeforeRows: [neighborRow],
        destBeforeGroups: [[neighborRow]],
        destBlocks: [],
        neighborMoves: [],
        destRoute: { order: ['v_move', 'n1'], finalStarts: new Map([['v_move', 600], ['n1', 660]]) },
        destFreshMeta: { origin: { lat: 27.35, lng: -82.5 }, blocks: [], returnByMin: null },
      },
      config: {},
      runId: 'run-sms-lock',
      runNow: new Date('2026-12-01T09:10:00Z'),
      env: { departureMin: 8 * 60 },
      deps,
      conn: { transaction: async (fn) => fn({}) },
    })).rejects.toMatchObject({ code: 'NOT_MOVABLE', why: 'manual_sms_time_promise' });

    expect(loadManualSmsTimePromiseIds).toHaveBeenCalledWith(expect.anything(), [movingSvc], '2026-12-08', expect.any(Date));
    expect(writeMovesSpy).not.toHaveBeenCalled();
    expect(rescheduleSpy).not.toHaveBeenCalled();
  });

  test('applyAutoDispatchFullDayRepack aborts cleanly before any writes if a shifted neighbor saved a narrower time preference', async () => {
    const autoDispatchApply = require('../services/auto-dispatch/apply');
    const SmartRebooker = require('../services/rebooker');
    const dayReplanApply = require('../services/day-replan/apply');

    const movingSvc = {
      id: 'v_move', customer_id: 'c_move', technician_id: 't1', scheduled_date: '2026-12-08',
      window_start: '09:00:00', window_end: '10:00:00', status: 'confirmed', estimated_duration_minutes: 60,
    };
    const neighborRow = {
      id: 'n1', customer_id: 'c_n1', technician_id: 't1', scheduled_date: '2026-12-09',
      window_start: '10:00:00', window_end: '11:00:00', status: 'confirmed', estimated_duration_minutes: 60,
      service_type: 'General Pest', auto_dispatch_locked: false, auto_dispatch_excluded: false, updated_at: '2026-11-30T00:00:00Z',
    };

    jest.spyOn(autoDispatchApply, 'revalidatePlacement').mockResolvedValue({ ok: true, fresh: movingSvc });
    jest.spyOn(autoDispatchApply, 'buildSingleMoveSpec').mockReturnValue({
      newWindow: { start: '10:00', end: '11:00' }, options: { expect: {} }, techChanged: false,
    });
    jest.spyOn(dayReplanApply._internals, 'recheckVisit').mockResolvedValue();
    const writeMovesSpy = jest.spyOn(dayReplanApply._internals, 'writeMoves').mockResolvedValue([]);
    const rescheduleSpy = jest.spyOn(SmartRebooker, 'reschedule').mockResolvedValue({});

    // Customer edited property_preferences to 08:00-11:00 while repack planned n1 -> 11:00 (660)
    const deps = {
      acquireOccupancyLock: jest.fn(async () => {}),
      lockTechDays: jest.fn(async () => {}),
      lockDayRows: jest.fn(async () => {}),
      loadDayRows: jest.fn(async (_trx, d) => (d === '2026-12-08' ? [movingSvc] : [neighborRow])),
      versionHash: jest.fn((rows) => `hash:${rows.map((r) => r.id).join(',')}`),
      loadBlocks: jest.fn(async () => []),
      loadLiveDestMeta: jest.fn(async () => ({
        origin: { lat: 27.36, lng: -82.51 },
        departureMin: 8 * 60 + 30,
        returnByMin: 18 * 60,
      })),
      loadProofreaderHoldIds: jest.fn(async () => new Set()),
      getCustomerSchedulingPreferences: jest.fn(async () => ({ preferred_time_window: { startMin: 8 * 60, endMin: 11 * 60 } })),
      locationFields: [],
      excludedStatuses: ['cancelled', 'completed', 'skipped', 'rescheduled', 'no_show'],
    };

    await expect(applyAutoDispatchFullDayRepack({
      entry: { service: movingSvc, prefs: {}, ctx: {} },
      best: { date: '2026-12-09', start_time: '10:00', end_time: '11:00', technician_id: 't1' },
      plan: {
        origHash: 'hash:v_move',
        destHash: 'hash:n1',
        destBeforeRows: [neighborRow],
        destBeforeGroups: [[neighborRow]],
        destBlocks: [],
        neighborMoves: [{ id: 'n1', fromStart: 600, toStart: 660, widthMin: 60, openEnd: false, workMin: 60, pref: null }],
        destRoute: { order: ['v_move', 'n1'], finalStarts: new Map([['v_move', 600], ['n1', 660]]) },
        destFreshMeta: { origin: { lat: 27.35, lng: -82.5 }, blocks: [], returnByMin: null },
      },
      config: {},
      runId: 'run-3',
      runNow: new Date('2026-12-01T09:10:00Z'),
      env: { departureMin: 8 * 60 },
      deps,
      conn: { transaction: async (fn) => fn(() => ({ whereIn: () => ({ select: async () => [neighborRow] }) })) },
    })).rejects.toMatchObject({ code: 'CHANGED_SINCE_PLAN' });

    expect(writeMovesSpy).not.toHaveBeenCalled();
    expect(rescheduleSpy).not.toHaveBeenCalled();
  });

  test('persistDestRouteOrder clears route_order to NULL beyond 14 days ET', async () => {
    const dayReplanApply = require('../services/day-replan/apply');
    const writeRouteOrderSpy = jest.spyOn(dayReplanApply._internals, 'writeRouteOrder').mockResolvedValue();
    const updates = [];
    const trx = () => ({
      whereIn: () => ({
        whereNotNull: () => ({
          update: async (patch) => { updates.push(patch); return 2; },
        }),
      }),
    });
    const now = new Date('2026-12-01T09:10:00Z');
    const day16 = etDateString(addETDays(now, 16));
    await A.persistDestRouteOrder(trx, {}, {
      destDate: day16,
      techId: 't1',
      destRoute: { order: ['a', 'b'], finalStarts: new Map([['a', 540], ['b', 600]]) },
      runNow: now,
    });
    expect(updates).toEqual([{ route_order: null }]);
    expect(writeRouteOrderSpy).not.toHaveBeenCalled();
  });

  test('shadow mode runs $0 watch-only discovery with zero DB writes, zero Google road calls, zero AI calls, and leaves claimedPairIds untouched', async () => {
    const saved = process.env.GATE_AUTO_DISPATCH_FULL_DAY_REPACK;
    process.env.GATE_AUTO_DISPATCH_FULL_DAY_REPACK = 'shadow';
    try {
      const roadTravel = { preload: jest.fn(), lookup: jest.fn() };
      const helpers = {
        checkProofreader: jest.fn(),
        commitFullDayRepack: jest.fn(),
        logDryRunRepack: jest.fn(),
        recheckPairEntry: jest.fn(),
        preferencesChanged: jest.fn(),
        buildPlacementAudit: jest.fn(),
      };
      // Mock day-replan + tech helpers so shadow pass discovers a real multi-stop repack cleanly in memory
      const techStart = require('../services/scheduling/tech-start-point');
      const depTime = require('../services/scheduling/departure-time');
      const techElig = require('../services/technician-eligibility');
      const blackouts = require('../services/scheduling/blackout-dates');
      const southKept = require('../services/auto-dispatch/south-day-kept');
      const dayReplan = require('../services/day-replan/index');
      const candidateSlots = require('../services/auto-dispatch/candidate-slots');

      const home = { lat: 27.33, lng: -82.53 };
      jest.spyOn(techStart, 'loadTechStartPoints').mockResolvedValue(new Map([['t1', home]]));
      jest.spyOn(depTime, 'dayDepartureMinutes').mockResolvedValue(8 * 60);
      jest.spyOn(techElig, 'loadTechShifts').mockResolvedValue(() => null);
      jest.spyOn(techElig, 'absentTechDays').mockResolvedValue(new Set());
      jest.spyOn(blackouts, 'isBlackoutDate').mockResolvedValue(false);
      jest.spyOn(southKept, 'ruleFor').mockResolvedValue(null);
      jest.spyOn(candidateSlots._internals, 'loadStartPoints').mockResolvedValue();

      // Orig day 2026-12-08 has South cluster (27.10) + Far North outlier v_move (27.60)
      // Dest day 2026-12-09 has Far North stops (27.61, 27.62) at 08:00 and 09:00
      const mkRow = (id, date, h, lat, lng, custId) => ({
        id,
        customer_id: custId,
        technician_id: 't1',
        scheduled_date: date,
        window_start: `${String(h).padStart(2, '0')}:00:00`,
        window_end: `${String(h + 1).padStart(2, '0')}:00:00`,
        status: 'confirmed',
        estimated_duration_minutes: 45,
        service_type: 'General Pest',
        lat,
        lng,
        auto_dispatch_locked: false,
        auto_dispatch_excluded: false,
        updated_at: '2026-11-30T00:00:00Z',
      });
      const vMove = mkRow('v_move', '2026-12-08', 9, 27.60, -82.53, 'c_move');
      const origSouth = mkRow('o1', '2026-12-08', 8, 27.10, -82.53, 'c_o1');
      const destN1 = mkRow('d1', '2026-12-09', 8, 27.61, -82.53, 'c_d1');
      const destN2 = mkRow('d2', '2026-12-09', 9, 27.62, -82.53, 'c_d2');

      const mkCtx = (dateStr, rows) => ({
        dateStr,
        now: new Date('2026-12-01T09:10:00Z'),
        allRows: rows,
        visitCounts: new Map(),
        customerCounts: new Map(rows.map((r) => [r.customer_id, 1])),
        sent24: new Set(),
        reminder24hOff: new Set(),
        told: new Set(),
        dayTold: new Set(),
        toldStart: new Map(),
        toldCap: new Map(),
        personPlaced: new Set(),
        toldLock: true,
        unifiedNightLocks: true,
      });
      jest.spyOn(dayReplan._internals, 'loadDayContext').mockImplementation(async (_conn, dateStr) => {
        if (dateStr === '2026-12-08') return mkCtx(dateStr, [origSouth, vMove]);
        if (dateStr === '2026-12-09') return mkCtx(dateStr, [destN1, destN2]);
        return null;
      });
      jest.spyOn(dayReplan._internals, 'loadBlocks').mockResolvedValue([]);
      jest.spyOn(dayReplan._internals, 'loadPrefWithSource').mockResolvedValue({ pref: null, source: null });

      const run = {
        runId: 'run-shadow-1',
        nowDate: new Date('2026-12-01T09:10:00Z'),
        today: '2026-12-01',
        lookaheadEnd: '2026-12-15',
        lockBoundary: '2026-12-04',
        config: { guardMode: 'flex', mode: 'apply', roadCheckEnabled: true, maxChangesPerRun: 10, dayRules: false },
        totals: { changed: 0, failed: 0 },
        roadTravel,
        claimedPairIds: new Set(),
        quarantinedIds: new Set(),
        repackEligible: new Map([['v_move', {
          service: vMove,
          prefs: {},
          ctx: {
            nowDate: new Date('2026-12-01T09:10:00Z'),
            tierWindow: { dateFrom: '2026-12-08', dateTo: '2026-12-09', floor: '2026-12-06' },
            tierMeta: { mode: 'flex' },
            recentLeftDates: new Set(),
          },
          evalResult: { kind: 'no_change', audit: {} },
          noChange: { reason_code: 'NO_IMPROVEMENT', reason_description: 'none' },
        }]]),
      };

      const res = await runFullDayRepackPass(run, helpers);
      expect(res.mode).toBe('shadow');
      expect(res.moved).toBe(0);
      expect(res.shadowMoves).toHaveLength(1);
      expect(res.shadowMoves[0]).toMatchObject({ visit_id: 'v_move', from_date: '2026-12-08', to_date: '2026-12-09' });
      expect(res.shadowMoves[0].net_saving_min).toBeGreaterThanOrEqual(10);
      // Strictly $0 and read-only in shadow mode:
      expect(roadTravel.preload).not.toHaveBeenCalled();
      expect(helpers.checkProofreader).not.toHaveBeenCalled();
      expect(helpers.commitFullDayRepack).not.toHaveBeenCalled();
      expect(run.claimedPairIds.size).toBe(0);

      // Source visit locked by manualSmsLocked on origDate is screened out before ranking/savings
      dayReplan._internals.loadDayContext.mockImplementation(async (_conn, dateStr) => {
        if (dateStr === '2026-12-08') return { ...mkCtx(dateStr, [origSouth, vMove]), manualSmsLocked: new Set(['v_move']) };
        if (dateStr === '2026-12-09') return mkCtx(dateStr, [destN1, destN2]);
        return null;
      });
      const lockedRes = await runFullDayRepackPass(run, helpers);
      expect(lockedRes.candidates).toBe(0);
      expect(lockedRes.savedMinutes).toBe(0);
      expect(lockedRes.shadowMoves).toEqual([]);
    } finally {
      if (saved === undefined) delete process.env.GATE_AUTO_DISPATCH_FULL_DAY_REPACK;
      else process.env.GATE_AUTO_DISPATCH_FULL_DAY_REPACK = saved;
    }
  });
});

describe('full-day repack lawn-round bounds and same-house split guard', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('rejects destination dates that cross a lawn_rounds_9 round boundary (Dec 24 -> Dec 26)', async () => {
    const saved = process.env.GATE_AUTO_DISPATCH_FULL_DAY_REPACK;
    process.env.GATE_AUTO_DISPATCH_FULL_DAY_REPACK = 'shadow';
    try {
      const dayReplan = require('../services/day-replan/index');
      const techStartPoint = require('../services/scheduling/tech-start-point');
      const departureTime = require('../services/scheduling/departure-time');
      const techEligibility = require('../services/technician-eligibility');
      const blackoutDates = require('../services/scheduling/blackout-dates');

      jest.spyOn(techStartPoint, 'loadTechStartPoints').mockResolvedValue(new Map([['t1', { lat: 27.35, lng: -82.53 }]]));
      jest.spyOn(departureTime, 'dayDepartureMinutes').mockResolvedValue(7 * 60 + 30);
      jest.spyOn(techEligibility, 'loadTechShifts').mockResolvedValue(() => null);
      jest.spyOn(techEligibility, 'absentTechDays').mockResolvedValue(new Set());
      jest.spyOn(blackoutDates, 'isBlackoutDate').mockResolvedValue(false);

      const mkRow = (id, date, hour, lat, lng, custId, extra = {}) => ({
        id, customer_id: custId, property_id: `prop-${custId}`, technician_id: 't1', visit_id: null,
        scheduled_date: date, window_start: `${String(hour).padStart(2, '0')}:00:00`, window_end: `${String(hour + 1).padStart(2, '0')}:00:00`,
        estimated_duration_minutes: 45, service_type: 'Every 6 Weeks Lawn Care Service', status: 'pending',
        is_recurring: true, recurring_parent_id: `p-${id}`, lat, lng, service_address_line1: `${id} Way`,
        updated_at: '2026-12-01T00:00:00Z', ...extra,
      });
      const vMove = mkRow('v_r9', '2026-12-24', 9, 27.60, -82.53, 'c_move', { recurring_pattern: 'lawn_rounds_9' });
      const origSouth = mkRow('o1', '2026-12-24', 8, 27.10, -82.53, 'c_o1');
      const destN1 = mkRow('d1', '2026-12-26', 8, 27.61, -82.53, 'c_d1');
      const destN2 = mkRow('d2', '2026-12-26', 9, 27.62, -82.53, 'c_d2');

      const mkCtx = (dateStr, rows) => ({
        dateStr, now: new Date('2026-12-01T09:10:00Z'), allRows: rows, visitCounts: new Map(),
        customerCounts: new Map(rows.map((r) => [r.customer_id, 1])), sent24: new Set(), reminder24hOff: new Set(),
        told: new Set(), dayTold: new Set(), toldStart: new Map(), toldCap: new Map(), personPlaced: new Set(),
        toldLock: true, unifiedNightLocks: true,
      });
      jest.spyOn(dayReplan._internals, 'loadDayContext').mockImplementation(async (_conn, dateStr) => {
        if (dateStr === '2026-12-24') return mkCtx(dateStr, [origSouth, vMove]);
        if (dateStr === '2026-12-26') return mkCtx(dateStr, [destN1, destN2]);
        return null;
      });
      jest.spyOn(dayReplan._internals, 'loadBlocks').mockResolvedValue([]);
      jest.spyOn(dayReplan._internals, 'loadPrefWithSource').mockResolvedValue({ pref: null, source: null });

      const run = {
        runId: 'run-r9-1', nowDate: new Date('2026-12-01T09:10:00Z'), today: '2026-12-01',
        lookaheadEnd: '2027-01-05', lockBoundary: '2026-12-04',
        config: { guardMode: 'flex', mode: 'apply', roadCheckEnabled: false, maxChangesPerRun: 10, dayRules: false },
        totals: { changed: 0, failed: 0 }, roadTravel: null, claimedPairIds: new Set(), quarantinedIds: new Set(),
        repackEligible: new Map([['v_r9', {
          service: vMove, prefs: {},
          ctx: { nowDate: new Date('2026-12-01T09:10:00Z'), tierWindow: { dateFrom: '2026-12-20', dateTo: '2026-12-29', floor: '2026-12-06' }, tierMeta: { mode: 'flex' }, recentLeftDates: new Set() },
          evalResult: { kind: 'no_change', audit: {} }, noChange: { reason_code: 'NO_IMPROVEMENT', reason_description: 'none' },
        }]]),
      };

      const res = await runFullDayRepackPass(run, {});
      expect(res.candidates).toBe(0);
      expect(res.shadowMoves).toHaveLength(0);
    } finally {
      if (saved === undefined) delete process.env.GATE_AUTO_DISPATCH_FULL_DAY_REPACK;
      else process.env.GATE_AUTO_DISPATCH_FULL_DAY_REPACK = saved;
    }
  });

  test('rejects repack when shifting a destination neighbor leaves a same-house pair split with another stop in between', async () => {
    const saved = process.env.GATE_AUTO_DISPATCH_FULL_DAY_REPACK;
    process.env.GATE_AUTO_DISPATCH_FULL_DAY_REPACK = 'shadow';
    try {
      const dayReplan = require('../services/day-replan/index');
      const techStartPoint = require('../services/scheduling/tech-start-point');
      const departureTime = require('../services/scheduling/departure-time');
      const techEligibility = require('../services/technician-eligibility');
      const blackoutDates = require('../services/scheduling/blackout-dates');

      jest.spyOn(techStartPoint, 'loadTechStartPoints').mockResolvedValue(new Map([['t1', { lat: 27.49, lng: -82.57 }]]));
      jest.spyOn(departureTime, 'dayDepartureMinutes').mockResolvedValue(7 * 60 + 30);
      jest.spyOn(techEligibility, 'loadTechShifts').mockResolvedValue(() => null);
      jest.spyOn(techEligibility, 'absentTechDays').mockResolvedValue(new Set());
      jest.spyOn(blackoutDates, 'isBlackoutDate').mockResolvedValue(false);

      const mkRow = (id, date, hour, lat, lng, custId, propId, extra = {}) => ({
        id, customer_id: custId, property_id: propId, technician_id: 't1', visit_id: null,
        scheduled_date: date, window_start: `${String(hour).padStart(2, '0')}:00:00`, window_end: `${String(hour + 1).padStart(2, '0')}:00:00`,
        estimated_duration_minutes: 60, service_type: 'Quarterly Pest Control Service', status: 'pending',
        is_recurring: true, recurring_parent_id: `p-${id}`, lat, lng, service_address_line1: `${propId} St`,
        updated_at: '2026-12-01T00:00:00Z', ...extra,
      });
      // Candidate sits south on Dec 22, belongs north on Dec 17 at 08:00
      const vMove = mkRow('v_cand', '2026-12-22', 9, 27.57, -82.45, 'c_move', 'p_move');
      const origOther = mkRow('o1', '2026-12-22', 8, 27.15, -82.45, 'c_o1', 'p_o1');
      // Dest day Dec 17 mirrors the real Dec 5 split: same-house pair (c_dup/p_dup) at 08:00 & 13:00
      // with fixed stops at 09, 10, 12, 14, 15, 16 (so 11:00 is the only open slot, leaving d_fix_12 between them)
      const dDupA = mkRow('d_dup_a', '2026-12-17', 8, 27.42, -82.49, 'c_dup', 'p_dup');
      const dFix9 = mkRow('d_fix_9', '2026-12-17', 9, 27.60, -82.45, 'c_f9', 'p_f9', { auto_dispatch_locked: true });
      const dFix10 = mkRow('d_fix_10', '2026-12-17', 10, 27.49, -82.40, 'c_f10', 'p_f10', { auto_dispatch_locked: true });
      const dFix12 = mkRow('d_fix_12', '2026-12-17', 12, 27.48, -82.61, 'c_f12', 'p_f12', { auto_dispatch_locked: true });
      const dDupB = mkRow('d_dup_b', '2026-12-17', 13, 27.42, -82.49, 'c_dup', 'p_dup', { auto_dispatch_locked: true });
      const dFix14 = mkRow('d_fix_14', '2026-12-17', 14, 27.42, -82.48, 'c_f14', 'p_f14', { auto_dispatch_locked: true });
      const dFix15 = mkRow('d_fix_15', '2026-12-17', 15, 27.42, -82.47, 'c_f15', 'p_f15', { auto_dispatch_locked: true });
      const dFix16 = mkRow('d_fix_16', '2026-12-17', 16, 27.42, -82.46, 'c_f16', 'p_f16', { auto_dispatch_locked: true });

      const mkCtx = (dateStr, rows) => ({
        dateStr, now: new Date('2026-12-01T09:10:00Z'), allRows: rows, visitCounts: new Map(),
        customerCounts: new Map(rows.map((r) => [r.customer_id, rows.filter((x) => x.customer_id === r.customer_id).length])),
        sent24: new Set(), reminder24hOff: new Set(), told: new Set(), dayTold: new Set(),
        toldStart: new Map(), toldCap: new Map(), personPlaced: new Set(), toldLock: true, unifiedNightLocks: true,
      });
      let destRows = [dDupA, dFix9, dFix10, dFix12, dDupB, dFix14, dFix15, dFix16];
      jest.spyOn(dayReplan._internals, 'loadDayContext').mockImplementation(async (_conn, dateStr) => {
        if (dateStr === '2026-12-22') return mkCtx(dateStr, [origOther, vMove]);
        if (dateStr === '2026-12-17') return mkCtx(dateStr, destRows);
        return null;
      });
      jest.spyOn(dayReplan._internals, 'loadBlocks').mockResolvedValue([]);
      jest.spyOn(dayReplan._internals, 'loadPrefWithSource').mockResolvedValue({ pref: null, source: null });

      const run = {
        runId: 'run-split-1', nowDate: new Date('2026-12-01T09:10:00Z'), today: '2026-12-01',
        lookaheadEnd: '2026-12-25', lockBoundary: '2026-12-04',
        config: { guardMode: 'flex', mode: 'apply', roadCheckEnabled: false, maxChangesPerRun: 10, dayRules: false },
        totals: { changed: 0, failed: 0 }, roadTravel: null, claimedPairIds: new Set(), quarantinedIds: new Set(),
        repackEligible: new Map([['v_cand', {
          service: vMove, prefs: {},
          ctx: { nowDate: new Date('2026-12-01T09:10:00Z'), tierWindow: { dateFrom: '2026-12-17', dateTo: '2026-12-24', floor: '2026-12-06' }, tierMeta: { mode: 'flex' }, recentLeftDates: new Set() },
          evalResult: { kind: 'no_change', audit: {} }, noChange: { reason_code: 'NO_IMPROVEMENT', reason_description: 'none' },
        }]]),
      };

      // Shifting d_dup_a from 08:00 -> 11:00 leaves d_fix_12 between d_dup_a and d_dup_b -> must reject
      const blocked = await runFullDayRepackPass(run, {});
      expect(blocked.candidates).toBe(0);
      expect(blocked.shadowMoves).toHaveLength(0);

      // When 14:00 is open, repack can move d_dup_a adjacent to d_dup_b (reuniting them) -> allowed
      destRows = [dDupA, dFix9, dFix10, dFix12, dDupB];
      const reunited = await runFullDayRepackPass(run, {});
      expect(reunited.candidates).toBe(1);
      expect(reunited.shadowMoves).toHaveLength(1);
    } finally {
      if (saved === undefined) delete process.env.GATE_AUTO_DISPATCH_FULL_DAY_REPACK;
      else process.env.GATE_AUTO_DISPATCH_FULL_DAY_REPACK = saved;
    }
  });

  test('passesDestDateFilters blocks forecast-wet destination for outdoor visits and allows dry/indoor', async () => {
    const rainFit = require('../services/scheduling/rain-fit');
    const blackoutDates = require('../services/scheduling/blackout-dates');
    jest.spyOn(blackoutDates, 'isBlackoutDate').mockResolvedValue(false);
    const planSpy = jest.spyOn(rainFit, 'bookingRainPlan');

    const baseService = {
      id: 'svc-rain-1',
      customer_id: 'cust-rain-1',
      technician_id: 't1',
      scheduled_date: '2026-12-11',
      window_start: '08:00:00',
      service_type: 'Monthly Lawn Care Service',
      customer_city: 'Bradenton',
      customer_zip: '34202',
    };
    const entry = {
      service: baseService,
      prefs: {},
      ctx: {
        tierWindow: { dateFrom: '2026-12-10', dateTo: '2026-12-18' },
        recentLeftDates: new Set(),
      },
    };
    const wetForecast = new Map([['lakewood_ranch', new Map([['2026-12-11', 0.85], ['2026-12-12', 0.1]])]]);
    const run = {
      today: '2026-12-08',
      nowDate: new Date('2026-12-08T09:10:00Z'),
      config: {},
      rainTerm: { mode: 'true', forecast: wetForecast },
    };
    const env = { unavailableTechDays: new Set() };

    // Wet destination (lead 3 days, wetness 0.85 * 1.0 >= 0.35) + outdoor visit in live mode -> rejected
    planSpy.mockResolvedValue({ services: [{ name: 'Monthly Lawn Care Service' }] });
    const wetOutdoor = await R.passesDestDateFilters({
      entry, destDate: '2026-12-11', origDate: '2026-12-14', southRule: null, env, run, blackoutCache: new Map(),
    });
    expect(wetOutdoor).toBe(false);

    // Same wet destination when rainTerm is in shadow mode -> allowed (shadow never alters live repack)
    const wetShadow = await R.passesDestDateFilters({
      entry, destDate: '2026-12-11', origDate: '2026-12-14', southRule: null, env,
      run: { ...run, rainTerm: { mode: 'shadow', forecast: wetForecast } }, blackoutCache: new Map(),
    });
    expect(wetShadow).toBe(true);

    // Same wet destination for indoor-only visit -> allowed
    planSpy.mockResolvedValue({ services: [{ name: 'Bed Bug Treatment' }] });
    const wetIndoor = await R.passesDestDateFilters({
      entry: { ...entry, service: { ...baseService, service_type: 'Bed Bug Treatment' } },
      destDate: '2026-12-11', origDate: '2026-12-14', southRule: null, env, run, blackoutCache: new Map(),
    });
    expect(wetIndoor).toBe(true);

    // Dry destination (wetness 0.1 * 0.7 < 0.35) -> allowed without calling bookingRainPlan
    planSpy.mockClear();
    const dryDest = await R.passesDestDateFilters({
      entry, destDate: '2026-12-12', origDate: '2026-12-14', southRule: null, env, run, blackoutCache: new Map(),
    });
    expect(dryDest).toBe(true);
    expect(planSpy).not.toHaveBeenCalled();
  });

  test('buildRepackEval records routeMetrics.road from live road check and omits it in shadow mode', () => {
    const candidate = {
      entry: {
        service: { id: 'svc-r1', technician_id: 't1', scheduled_date: '2026-12-11', window_start: '08:00:00', auto_dispatch_change_count: 0 },
        prefs: { raw_snapshot: null },
        ctx: {},
      },
      origDate: '2026-12-11',
      destDate: '2026-12-14',
      targetSlot: { date: '2026-12-14', start_time: '12:00', technician_id: 't1', detour_minutes: 5, stops_that_day: 2, capability_level: 'qualified' },
      originSaving: 30,
      destAdded: 5,
      netSaving: 25,
      neighborMoves: [{ id: 'n1' }],
      destWith: { stops: [{ id: 'svc-r1' }, { id: 'n1' }] },
    };
    const run = { config: { minScoreImprovement: 15, removeStabilityFloor: 20 }, lockBoundary: '2026-12-04' };
    const helpers = {
      buildPlacementAudit: () => ({
        improvement: 10,
        newPlacement: { date: '2026-12-14', window_start: '12:00' },
        scores: {},
        routeMetrics: { model: 'shared_v1', drive_saving_minutes: 25 },
        constraints: {},
      }),
    };

    const liveEval = R.buildRepackEval(candidate, { ok: true, savingMinutes: 29, source: 'google' }, run, helpers);
    expect(liveEval.audit.routeMetrics.road).toEqual({ source: 'google', saving_minutes: 29 });
    expect(liveEval.audit.constraints.full_day_repack.road_saving_minutes).toBe(29);
    expect(liveEval.audit.routeMetrics.drive_saving_minutes).toBe(25);

    const estEval = R.buildRepackEval(candidate, { ok: true, savingMinutes: 25, source: 'estimate' }, run, helpers);
    expect(estEval.audit.routeMetrics.road).toBeUndefined();
    expect(estEval.audit.constraints.full_day_repack.road_saving_minutes).toBeNull();

    const shadowEval = R.buildRepackEval(candidate, { ok: true, savingMinutes: 29, source: 'shadow' }, run, helpers);
    expect(shadowEval.audit.routeMetrics.road).toBeUndefined();
    expect(shadowEval.audit.constraints.full_day_repack.road_saving_minutes).toBeNull();
  });

  test('logCommittedSwapLeg and logCommittedRepackMove preserve measured road metrics in audit.logDecision', async () => {
    const autoDispatchIndex = require('../services/auto-dispatch/index');
    const auditMod = require('../services/auto-dispatch/audit');
    const logSpy = jest.spyOn(auditMod, 'logDecision').mockResolvedValue();

    const baseService = {
      id: 'svc-log-1', customer_id: 'cust-log-1', technician_id: 't1',
      scheduled_date: '2026-12-30', window_start: '11:00:00', window_end: '12:00:00',
      estimated_duration_minutes: 60, status: 'pending', auto_dispatch_change_count: 0,
    };
    const best = { date: '2027-01-04', start_time: '13:00', technician_id: 't1', detour_minutes: 5, stops_that_day: 4, capability_level: 'qualified' };
    const current = { is_current: true, date: '2026-12-30', start_time: '11:00', technician_id: 't1', detour_minutes: 21, stops_that_day: 4, capability_level: 'qualified' };
    const entry = { service: baseService, prefs: { raw_snapshot: null }, ctx: {} };
    const result = { pre_status: 'pending', post_status: 'pending', applied: best };
    const run = { runId: 'run-audit-1', lockBoundary: '2026-12-10' };

    await autoDispatchIndex._internals.logCommittedSwapLeg(
      entry,
      {
        best,
        current,
        currentScore: { total_score: 60 },
        threshold: 15,
        rankedCandidates: [best],
        audit: {
          prefsSnapshot: null,
          routeMetrics: { pair_saving_minutes: 16, road: { source: 'google', saving_minutes: 16, pair_combined: true } },
          constraints: { two_way_swap: { partner_id: 'svc-log-2', from_date: '2026-12-30', to_date: '2027-01-04', net_saving_minutes: 16, road_saving_minutes: 16 } },
        },
      },
      null,
      result,
      run,
    );
    expect(logSpy).toHaveBeenCalledTimes(1);
    const swapPayload = logSpy.mock.calls[0][1];
    expect(swapPayload.routeMetrics.pair_saving_minutes).toBe(16);
    expect(swapPayload.routeMetrics.road).toEqual({ source: 'google', saving_minutes: 16, pair_combined: true });

    logSpy.mockClear();
    await autoDispatchIndex._internals.logCommittedRepackMove(
      entry,
      {
        best,
        current,
        currentScore: { total_score: 60 },
        threshold: 15,
        rankedCandidates: [best],
        audit: {
          prefsSnapshot: null,
          routeMetrics: { drive_saving_minutes: 25, road: { source: 'google', saving_minutes: 29 } },
          constraints: { full_day_repack: { from_date: '2026-12-30', to_date: '2027-01-04', net_saving_minutes: 25, road_saving_minutes: 29, shifted_neighbors_count: 2 } },
        },
      },
      null,
      result,
      run,
    );
    expect(logSpy).toHaveBeenCalledTimes(1);
    const repackPayload = logSpy.mock.calls[0][1];
    expect(repackPayload.routeMetrics.road).toEqual({ source: 'google', saving_minutes: 29 });
    logSpy.mockRestore();
  });

  test('isForecastWetDestination rechecks live service_type in trx and fails closed when unreadable on a wet day', async () => {
    const rainTerm = require('../services/auto-dispatch/rain-term');
    const rainFit = require('../services/scheduling/rain-fit');
    const planSpy = jest.spyOn(rainFit, 'bookingRainPlan');
    const wetForecast = new Map([['lakewood_ranch', new Map([['2026-12-11', 0.9]])]]);
    const state = { mode: 'true', forecast: wetForecast };
    const indoorSvc = { id: 'svc-trx-1', service_type: 'Bed Bug Treatment', customer_city: 'Bradenton', customer_zip: '34202' };

    // Live DB row upgraded to an outdoor treatment inside trx -> blocked
    const trx = jest.fn(() => ({
      where: () => ({ first: async () => ({ service_type: 'Monthly Lawn Care Service' }) }),
    }));
    planSpy.mockResolvedValue({ services: [{ name: 'Monthly Lawn Care Service' }] });
    expect(await rainTerm.isForecastWetDestination(state, indoorSvc, '2026-12-11', '2026-12-08', trx)).toBe(true);

    // Unreadable service list on a wet day -> fail-closed (true)
    planSpy.mockRejectedValue(new Error('db read error'));
    expect(await rainTerm.isForecastWetDestination(state, indoorSvc, '2026-12-11', '2026-12-08', trx)).toBe(true);
    planSpy.mockRestore();
  });

  test('verifyPlannedDestRoute enforces shared-hour distance and consecutive-hour parity when sharedWindowsLive is true and skips when false', () => {
    const prevCap = process.env.GATE_SCHEDULING_CAPACITY;
    process.env.GATE_SCHEDULING_CAPACITY = 'plan';
    try {
      const origin = { lat: 27.4989, lng: -82.5748 };
      const mkRow = (id, hour, lat, lng, custId = `cust-${id}`) => ({
        id, customer_id: custId, technician_id: 't1', scheduled_date: '2026-12-26',
        window_start: `${String(hour).padStart(2, '0')}:00`,
        window_end: `${String(hour + 1).padStart(2, '0')}:00`,
        estimated_duration_minutes: 60, service_type: 'Quarterly Pest Control Service',
        is_recurring: true, lat, lng,
      });

      // Far pair (~5.5 mi apart) in shared 09:00 hour: rejected when sharedWindowsLive=true, untouched when false
      const existing = mkRow('e1', 9, 27.4989, -82.5748);
      const farCand = mkRow('c_far', 9, 27.5789, -82.5748);
      const farArgs = {
        order: ['e1', 'c_far'],
        slots: { e1: 540, c_far: 540 },
        groups: [[{ row: existing }]],
        candidateRow: farCand,
        origin,
        departureMin: 480,
        returnByMin: null,
        movedIds: ['c_far'],
      };
      expect(R.verifyPlannedDestRoute({ ...farArgs, sharedWindowsLive: true })).toEqual({
        ok: false, reason: 'shared_pair_too_far',
      });
      expect(R.verifyPlannedDestRoute({ ...farArgs, sharedWindowsLive: false }).ok).toBe(true);

      // Clean nearby pair (~0.3 mi apart) in shared 09:00 hour: passes with sharedWindowsLive=true
      const nearCand = mkRow('c_near', 9, 27.5030, -82.5748);
      const nearRes = R.verifyPlannedDestRoute({
        order: ['e1', 'c_near'],
        slots: { e1: 540, c_near: 540 },
        groups: [[{ row: existing }]],
        candidateRow: nearCand,
        origin,
        departureMin: 480,
        returnByMin: null,
        sharedWindowsLive: true,
        movedIds: ['c_near'],
      });
      expect(nearRes.ok).toBe(true);

      // 3rd consecutive shared hour (08, 09, 10) touched by candidate -> rejected before Google/Claude
      const stack = [
        mkRow('s1', 8, 27.4989, -82.5748),
        mkRow('s2', 8, 27.5000, -82.5745),
        mkRow('s3', 9, 27.5010, -82.5740),
        mkRow('s4', 9, 27.5020, -82.5735),
        mkRow('s5', 10, 27.5030, -82.5730),
      ];
      const thirdCand = mkRow('c_3rd', 10, 27.5040, -82.5725);
      expect(R.verifyPlannedDestRoute({
        order: ['s1', 's2', 's3', 's4', 's5', 'c_3rd'],
        slots: { s1: 480, s2: 480, s3: 540, s4: 540, s5: 600, c_3rd: 600 },
        groups: stack.map((row) => [{ row }]),
        candidateRow: thirdCand,
        origin,
        departureMin: 480,
        returnByMin: null,
        sharedWindowsLive: true,
        movedIds: ['c_3rd'],
      })).toEqual({ ok: false, reason: 'consecutive_shared_hours_exceeded' });
    } finally {
      if (prevCap === undefined) delete process.env.GATE_SCHEDULING_CAPACITY;
      else process.env.GATE_SCHEDULING_CAPACITY = prevCap;
    }
  });

  test('resolveSharedArrivalRebookerClash defers whole-day check only for night writers in trx and never for hard conflicts or non-night callers', async () => {
    const SmartRebooker = require('../services/rebooker');
    const sharedWindows = require('../services/scheduling/shared-arrival-windows');
    const verifySpy = jest.spyOn(sharedWindows, 'verifyTechDaySharedHours');
    const returnSpy = jest.spyOn(sharedWindows, 'verifyNonOverlappingReturnCutoff');
    const baseService = {
      id: 'svc-repack-1', customer_id: 'cust-1', technician_id: 't1', visit_id: null,
      service_type: 'Quarterly Pest Control Service', estimated_duration_minutes: 60,
      lat: 27.4989, lng: -82.5748, service_address_line1: '100 Main St', customer_address_line1: '100 Main St',
    };
    const fakeTrx = {};

    // Night writer in trx with non-hard shared clash -> clears without calling stale-route verifyTechDaySharedHours
    const deferred = await SmartRebooker.resolveSharedArrivalRebookerClash({
      trx: fakeTrx,
      service: baseService,
      serviceId: 'svc-repack-1',
      keptTechId: 't1',
      newDateStr: '2026-12-26',
      updates: { window_start: '08:00' },
      occupancyGateEnd: '09:00',
      excludeServiceIds: ['svc-repack-1'],
      occupancyClash: [{ id: 'other-1', technician_id: 't1', customer_id: 'cust-1', visit_id: null }],
      sharedHourAllowed: true,
      coVisitSameHourAllowed: false,
      initiatedBy: 'auto_dispatch',
      deferSharedArrivalCheckToCaller: true,
    });
    expect(deferred).toEqual({ blocked: false, cleared: true, routeOrder: null });
    expect(verifySpy).not.toHaveBeenCalled();

    // Another customer's hour is taken, deferred check or not (owner 2026-12-24)
    expect(await SmartRebooker.resolveSharedArrivalRebookerClash({
      trx: fakeTrx, service: baseService, serviceId: 'svc-repack-1', keptTechId: 't1', newDateStr: '2026-12-26', updates: { window_start: '08:00' },
      occupancyGateEnd: '09:00', excludeServiceIds: ['svc-repack-1'], occupancyClash: [{ id: 'other-1', technician_id: 't1', customer_id: 'cust-2', visit_id: null }],
      sharedHourAllowed: true, coVisitSameHourAllowed: false, initiatedBy: 'auto_dispatch', deferSharedArrivalCheckToCaller: true,
    })).toEqual({ blocked: false, cleared: false, routeOrder: null });

    // Hard conflict (other technician / interview) is NEVER deferred
    const hardConflict = await SmartRebooker.resolveSharedArrivalRebookerClash({
      trx: fakeTrx,
      service: baseService,
      serviceId: 'svc-repack-1',
      keptTechId: 't1',
      newDateStr: '2026-12-26',
      updates: { window_start: '08:00' },
      occupancyGateEnd: '09:00',
      excludeServiceIds: ['svc-repack-1'],
      occupancyClash: [{ id: 'interview-1', _interview: true, technician_id: 't1' }],
      sharedHourAllowed: true,
      coVisitSameHourAllowed: false,
      initiatedBy: 'auto_dispatch',
      deferSharedArrivalCheckToCaller: true,
    });
    expect(hardConflict).toEqual({ blocked: false, cleared: false, routeOrder: null });

    // Non-overlapping late return check is also deferred for night repack inside trx
    const deferredReturn = await SmartRebooker.resolveSharedArrivalRebookerClash({
      trx: fakeTrx,
      service: baseService,
      serviceId: 'svc-repack-1',
      keptTechId: 't1',
      newDateStr: '2026-12-26',
      updates: { window_start: '17:00' },
      occupancyGateEnd: '18:00',
      excludeServiceIds: ['svc-repack-1'],
      occupancyClash: [],
      sharedHourAllowed: true,
      coVisitSameHourAllowed: false,
      initiatedBy: 'auto_dispatch',
      deferSharedArrivalCheckToCaller: true,
    });
    expect(deferredReturn).toEqual({ blocked: false, cleared: false, routeOrder: null });
    expect(returnSpy).not.toHaveBeenCalled();

    // Non-night writer (customer_self_serve) NEVER defers even if flag were passed
    verifySpy.mockResolvedValue({ fits: false, reason: 'denied' });
    const nonNight = await SmartRebooker.resolveSharedArrivalRebookerClash({
      trx: fakeTrx,
      service: baseService,
      serviceId: 'svc-repack-1',
      keptTechId: 't1',
      newDateStr: '2026-12-26',
      updates: { window_start: '08:00' },
      occupancyGateEnd: '09:00',
      excludeServiceIds: ['svc-repack-1'],
      occupancyClash: [{ id: 'other-1', technician_id: 't1', customer_id: 'cust-1', visit_id: null }],
      sharedHourAllowed: true,
      coVisitSameHourAllowed: false,
      initiatedBy: 'customer_self_serve',
      deferSharedArrivalCheckToCaller: true,
    });
    expect(nonNight.cleared).toBe(false);
    expect(verifySpy).toHaveBeenCalledTimes(1);

    verifySpy.mockRestore();
    returnSpy.mockRestore();
  });

  test('day-replan assertNoClash enforces returnByMin on non-overlapping days when verifyReturnCutoff is true', async () => {
    const dayReplanApply = require('../services/day-replan/apply');
    const prev = process.env.GATE_SHARED_ARRIVAL_WINDOWS;
    const prevCap = process.env.GATE_SCHEDULING_CAPACITY;
    process.env.GATE_SHARED_ARRIVAL_WINDOWS = 'true';
    process.env.GATE_SCHEDULING_CAPACITY = 'plan';
    try {
      const farLateStop = {
        id: 'late-1',
        technician_id: 't1',
        customer_id: 'c1',
        scheduled_date: '2026-12-26',
        window_start: '17:00:00',
        window_end: '18:00:00',
        status: 'confirmed',
        service_type: 'Quarterly Pest Control Service',
        estimated_duration_minutes: 60,
        lat: 27.15,
        lng: -82.45,
      };
      const deps = {
        occupancyExcludeStatuses: ['cancelled', 'completed'],
        findConflicts: jest.fn(async () => []),
        loadDayRows: jest.fn(async () => [farLateStop]),
      };
      const args = {
        dateStr: '2026-12-26',
        techId: 't1',
        written: [{ id: 'late-1', start: '17:00', end: '18:00' }],
        route: { order: ['late-1'] },
        fresh: { origin: { lat: 27.4989, lng: -82.5748 }, blocks: [], returnByMin: 18 * 60 },
        env: { departureMin: 8 * 60 },
        now: new Date('2026-12-20T12:00:00Z'),
        verifyReturnCutoff: true,
        includeBookedExpiredHolds: true,
        includeInterviews: true,
      };
      await expect(dayReplanApply._internals.assertNoClash({}, deps, args))
        .rejects.toMatchObject({ code: 'SLOT_TAKEN' });
      expect(deps.findConflicts).toHaveBeenCalledWith(expect.objectContaining({ includeInterviews: true }));
      expect(deps.loadDayRows).toHaveBeenCalledTimes(1);
      expect(deps.loadDayRows).toHaveBeenCalledWith(expect.anything(), '2026-12-26', true);

      // Same solo stop passes when hired-tech return cutoff has enough room
      await expect(dayReplanApply._internals.assertNoClash({}, deps, {
        ...args,
        fresh: { ...args.fresh, returnByMin: 19 * 60 },
      })).resolves.toBeUndefined();
    } finally {
      if (prev === undefined) delete process.env.GATE_SHARED_ARRIVAL_WINDOWS;
      else process.env.GATE_SHARED_ARRIVAL_WINDOWS = prev;
      if (prevCap === undefined) delete process.env.GATE_SCHEDULING_CAPACITY;
      else process.env.GATE_SCHEDULING_CAPACITY = prevCap;
    }
  });

  test('day-replan assertNoClash verifies unnumbered order beyond the 14-day route_order horizon', async () => {
    const dayReplanApply = require('../services/day-replan/apply');
    const prevShared = process.env.GATE_SHARED_ARRIVAL_WINDOWS;
    const prevCap = process.env.GATE_SCHEDULING_CAPACITY;
    process.env.GATE_SHARED_ARRIVAL_WINDOWS = 'true';
    process.env.GATE_SCHEDULING_CAPACITY = 'plan';
    try {
      // Equal-hour pair in 16:00 (within 4.0 mi): stopA is close to HQ, stopB is ~3.5 mi south.
      // Going stopB -> stopA returns earlier than stopA -> stopB, because stopA is closer to HQ.
      // Beyond 14 days ET, persistDestRouteOrder clears route_order to NULL, so DB order is stopA -> stopB (created_at/id).
      const origin = { lat: 27.4989, lng: -82.5748 };
      const stopA = {
        id: 'a-near', technician_id: 't1', customer_id: 'c1', scheduled_date: '2026-12-26',
        window_start: '16:00:00', window_end: '17:00:00', status: 'confirmed',
        service_type: 'Quarterly Pest Control Service', estimated_duration_minutes: 60,
        created_at: '2026-12-01T00:00:00Z', lat: 27.495, lng: -82.574,
      };
      const stopB = {
        id: 'b-south', technician_id: 't1', customer_id: 'c1', scheduled_date: '2026-12-26',
        window_start: '16:00:00', window_end: '17:00:00', status: 'confirmed',
        service_type: 'Quarterly Pest Control Service', estimated_duration_minutes: 60,
        created_at: '2026-12-01T01:00:00Z', lat: 27.450, lng: -82.574,
      };
      const { verifyPlannedSharedDay } = require('../services/scheduling/shared-arrival-windows');
      const { routeFitsSharedHour } = require('../services/scheduling/shared-arrival-windows');
      const retBA = routeFitsSharedHour({ stops: [{ ...stopB, route_order: 1 }, { ...stopA, route_order: 2 }], origin, departureMin: 480 }).returnAtMin;
      const retAB = routeFitsSharedHour({ stops: [{ ...stopA, route_order: null }, { ...stopB, route_order: null }], origin, departureMin: 480 }).returnAtMin;
      expect(retAB).toBeGreaterThan(retBA);
      const tightCutoff = Math.floor((retBA + retAB) / 2);

      const deps = {
        occupancyExcludeStatuses: ['cancelled', 'completed'],
        findConflicts: jest.fn(async () => [{ id: 'b-south', technician_id: 't1', customer_id: 'c1', visit_id: null }]),
        loadDayRows: jest.fn(async () => [stopA, stopB]),
      };
      const baseArgs = {
        dateStr: '2026-12-26',
        techId: 't1',
        written: [{ id: 'a-near', customer_id: 'c1', start: '16:00', end: '17:00' }],
        route: { order: ['b-south', 'a-near'] },
        fresh: { origin, blocks: [], returnByMin: tightCutoff },
        env: { departureMin: 480 },
        verifyReturnCutoff: true,
        includeBookedExpiredHolds: true,
      };
      // Inside 14 days (Dec 20 -> Dec 26 = 6 days): planned route_order ['b-south', 'a-near'] is persisted -> fits tightCutoff
      expect(verifyPlannedSharedDay({
        stops: [{ ...stopB, route_order: 1 }, { ...stopA, route_order: 2 }], origin, departureMin: 480, returnByMin: tightCutoff, touchedHours: [16],
      }).ok).toBe(true);
      await expect(dayReplanApply._internals.assertNoClash({}, deps, {
        ...baseArgs, now: new Date('2026-12-20T12:00:00Z'),
      })).resolves.toBeUndefined();

      // Beyond 14 days (Dec 1 -> Dec 26 = 25 days): route_order is cleared -> unnumbered ['a-near', 'b-south'] breaches tightCutoff
      await expect(dayReplanApply._internals.assertNoClash({}, deps, {
        ...baseArgs, now: new Date('2026-12-01T12:00:00Z'),
      })).rejects.toMatchObject({ code: 'SLOT_TAKEN' });
    } finally {
      if (prevShared === undefined) delete process.env.GATE_SHARED_ARRIVAL_WINDOWS;
      else process.env.GATE_SHARED_ARRIVAL_WINDOWS = prevShared;
      if (prevCap === undefined) delete process.env.GATE_SCHEDULING_CAPACITY;
      else process.env.GATE_SCHEDULING_CAPACITY = prevCap;
    }
  });

  test('loadLiveDestMeta reloads live role, shift, departureMin, and origin inside trx and fails closed when unreadable', async () => {
    const techElig = require('../services/technician-eligibility');
    const techStart = require('../services/scheduling/tech-start-point');
    const prevRules = process.env.GATE_AUTO_DISPATCH_DAY_RULES;
    process.env.GATE_AUTO_DISPATCH_DAY_RULES = 'true';
    const shiftSpy = jest.spyOn(techElig, 'loadTechShifts').mockResolvedValue(() => ({ startMin: 8 * 60, endMin: 15 * 60 }));
    const homeSpy = jest.spyOn(techStart, 'loadTechStartPoints').mockResolvedValue(new Map([['t1', { lat: 27.36, lng: -82.51 }]]));
    const makeTrx = (techRow, settingResult) => (table) => ({
      where: () => ({
        first: async () => {
          if (table === 'technicians') return techRow;
          if (table === 'system_settings') {
            if (settingResult instanceof Error) throw settingResult;
            return settingResult;
          }
          return null;
        },
      }),
    });

    try {
      // Even an admin with a shortened 15:00 shift and saved 07:15 departure gets fresh live settings
      await expect(A.loadLiveDestMeta(makeTrx({ role: 'admin' }, { value: '"07:15"' }), {}, {
        techId: 't1', destDate: '2026-12-26', fallbackOrigin: { lat: 27.35, lng: -82.5 },
      })).resolves.toEqual({
        origin: { lat: 27.36, lng: -82.51 },
        departureMin: 7 * 60 + 15,
        returnByMin: 15 * 60,
        shift: { startMin: 8 * 60, endMin: 15 * 60 },
      });
      // Live shift start/end guard rejects a shifted neighbor landing before a later live shift start
      expect(() => A.assertNeighborsInsideLiveShift(
        { startMin: 10 * 60, endMin: 18 * 60 },
        [{ id: 'n1', start: '08:00', end: '09:00' }],
        [{ id: 'n1', estimated_duration_minutes: 60 }],
      )).toThrow(/live shift/);
      expect(() => A.assertNeighborsInsideLiveShift(
        { startMin: 10 * 60, endMin: 18 * 60 },
        [{ id: 'n1', start: '10:00', end: '11:00' }],
        [{ id: 'n1', estimated_duration_minutes: 60 }],
      )).not.toThrow();
      expect(shiftSpy).toHaveBeenCalledWith(expect.any(Function), { technicianIds: ['t1'] });
      expect(homeSpy).toHaveBeenCalledWith(expect.any(Function), ['t1']);

      // Missing technician fails closed with SLOT_TAKEN
      await expect(A.loadLiveDestMeta(makeTrx(null, { value: '"07:30"' }), {}, {
        techId: 't-missing', destDate: '2026-12-26',
      })).rejects.toMatchObject({ code: 'SLOT_TAKEN' });

      // Shift query failure fails closed with SLOT_TAKEN
      shiftSpy.mockRejectedValueOnce(new Error('db timeout'));
      await expect(A.loadLiveDestMeta(makeTrx({ role: 'technician' }, { value: '"07:30"' }), {}, {
        techId: 't1', destDate: '2026-12-26',
      })).rejects.toMatchObject({ code: 'SLOT_TAKEN' });

      // Underlying system_settings DB failure fails closed with SLOT_TAKEN (never falls back to 08:00)
      await expect(A.loadLiveDestMeta(makeTrx({ role: 'technician' }, new Error('settings timeout')), {}, {
        techId: 't1', destDate: '2026-12-26',
      })).rejects.toMatchObject({ code: 'SLOT_TAKEN' });
    } finally {
      shiftSpy.mockRestore();
      homeSpy.mockRestore();
      if (prevRules === undefined) delete process.env.GATE_AUTO_DISPATCH_DAY_RULES;
      else process.env.GATE_AUTO_DISPATCH_DAY_RULES = prevRules;
    }
  });
});
