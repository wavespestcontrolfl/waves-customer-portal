const {
  RAMP_EXTRA_MIN,
  RAMP_EXTRA_MAX,
  RAMP_ERROR,
  normalizeRampMinutes,
  validateRampMinutesInput,
  rampFromMap,
  loadTechRampMinutes,
  loadTechRampMap,
  loadRowRampMap,
  applyCandidateRampMinutes,
  annotateStopsWithRamp,
  annotateRowRamps,
  stampRampMinutes,
  capExpectedMinutesWithRamp,
} = require('../services/scheduling/tech-ramp');
const { _internals: findTimeInternals } = require('../services/scheduling/find-time');
const { workDuration, startCoVisitChain, advanceCoVisit, simulateArrivalRoute, effectiveWindowRange } = require('../services/route-reorder-window-fit');
const { routeCost, physicalStops } = require('../services/auto-dispatch/route-model');
const { writeTechDayOrder, windowGuardSignature, chooseWindowSafeOrder, ROUTE_WRITE_GUARD_COLUMNS } = require('../services/route-reorder');
const { _internals: dayReplanInternals } = require('../services/day-replan');
const { groupRouteStops } = require('../services/scheduling/arrival-route');
const { _internals: { simulateBookedDay } } = require('../services/day-replan/route-check');
const { _internals: twoStopClearInternals } = require('../services/auto-dispatch/two-stop-clear');
const { _internals: twoWaySwapInternals } = require('../services/auto-dispatch/two-way-swap');
const { attachDriveLegs } = require('../services/scheduling/stop-drive-legs');
const { attachPlannedBlocks } = require('../services/scheduling/planned-blocks');
const { coVisitOnSiteMinutes } = require('../services/scheduling/day-quality');

describe('tech-ramp helpers', () => {
  test('normalizeRampMinutes clamps out-of-range and non-integer inputs safely to 0', () => {
    expect(RAMP_EXTRA_MIN).toBe(0);
    expect(RAMP_EXTRA_MAX).toBe(60);
    expect(normalizeRampMinutes(undefined)).toBe(0);
    expect(normalizeRampMinutes(null)).toBe(0);
    expect(normalizeRampMinutes('')).toBe(0);
    expect(normalizeRampMinutes('15')).toBe(15);
    expect(normalizeRampMinutes(0)).toBe(0);
    expect(normalizeRampMinutes(60)).toBe(60);
    expect(normalizeRampMinutes(-5)).toBe(0);
    expect(normalizeRampMinutes(61)).toBe(0);
    expect(normalizeRampMinutes(12.5)).toBe(0);
    expect(normalizeRampMinutes('abc')).toBe(0);
  });

  test('validateRampMinutesInput validates 0..60 integers and accepts clear/undefined', () => {
    expect(validateRampMinutesInput(undefined)).toEqual({ patch: {} });
    expect(validateRampMinutesInput(null)).toEqual({ patch: { ramp_extra_minutes: 0 } });
    expect(validateRampMinutesInput('')).toEqual({ patch: { ramp_extra_minutes: 0 } });
    expect(validateRampMinutesInput(0)).toEqual({ patch: { ramp_extra_minutes: 0 } });
    expect(validateRampMinutesInput(20)).toEqual({ patch: { ramp_extra_minutes: 20 } });
    expect(validateRampMinutesInput(60)).toEqual({ patch: { ramp_extra_minutes: 60 } });
    expect(validateRampMinutesInput(-1)).toEqual({ error: RAMP_ERROR });
    expect(validateRampMinutesInput(61)).toEqual({ error: RAMP_ERROR });
    expect(validateRampMinutesInput(12.5)).toEqual({ error: RAMP_ERROR });
    expect(validateRampMinutesInput('15')).toEqual({ error: RAMP_ERROR });
  });

  test('loadTechRampMinutes and loadTechRampMap safely degrade on minimal mock conns and normalize DB rows', async () => {
    expect(await loadTechRampMinutes(null, 'tech-1')).toBe(0);
    expect(await loadTechRampMinutes(() => ({}), 'tech-1')).toBe(0);
    const mockDb = (table) => {
      if (table !== 'technicians') return {};
      return {
        where: () => ({ first: async () => ({ ramp_extra_minutes: 25 }) }),
        whereIn: () => ({ select: async () => [{ id: 'TECH-A', ramp_extra_minutes: 20 }, { id: 'TECH-B', ramp_extra_minutes: 0 }] }),
        select: async () => [],
      };
    };
    expect(await loadTechRampMinutes(mockDb, 'tech-a')).toBe(25);
    const map = await loadTechRampMap(mockDb, ['TECH-A', 'TECH-B']);
    expect(rampFromMap(map, 'tech-a')).toBe(20);
    expect(rampFromMap(map, 'tech-b')).toBe(0);
  });
});

describe('workDuration & routeCost with ramp_extra_minutes', () => {
  test('workDuration adds ramp_extra_minutes on top of planned/window/estimate durations without erasing planning minutes', () => {
    const baseStop = { window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 30 };
    expect(workDuration(baseStop)).toBe(60);
    expect(workDuration({ ...baseStop, ramp_extra_minutes: 20 })).toBe(80);
    const plannedStop = {
      service_type: 'Pest Control',
      is_recurring: true,
      preserveCapacity: true,
      window_start: '09:00:00',
      window_end: '10:00:00',
      estimated_duration_minutes: 60,
    };
    const basePlanned = workDuration(plannedStop);
    expect(workDuration({ ...plannedStop, ramp_extra_minutes: 15 })).toBe(basePlanned + 15);
  });

  test('co-visit chain charges ramp once per physical stop instead of multiplying across members', () => {
    const a = { estimated_duration_minutes: 25, ramp_extra_minutes: 15 };
    const b = { estimated_duration_minutes: 20, ramp_extra_minutes: 15 };
    const start = startCoVisitChain(a);
    expect(start.coMerged).toBe(40);
    const next = advanceCoVisit({ clock: 540 + start.coMerged, ...start }, b);
    expect(next.coMerged).toBe(60); // 25 + 20 + 15 once (not + 30)
  });

  test('routeCost charges rampExtraMinutes once per physical existing stop and once for the moving visit', () => {
    const p1 = { lat: 27.4, lng: -82.5 };
    const p2 = { lat: 27.45, lng: -82.52 };
    const p3 = { lat: 27.5, lng: -82.54 };
    const existing = [
      { id: 's1', startMin: 540, estimated_duration_minutes: 30, geo: p1 },
      { id: 's2', startMin: 600, estimated_duration_minutes: 30, geo: p2, visit_id: 'v-shared' },
      { id: 's3', startMin: 600, estimated_duration_minutes: 20, geo: p2, visit_id: 'v-shared' },
    ];
    const mover = { id: 'm1', startMin: 660, estimated_duration_minutes: 30, geo: p3 };
    const base = routeCost(existing, mover);
    const ramped = routeCost(existing, mover, undefined, { rampExtraMinutes: 15 });
    expect(ramped.detourMinutes).toBe(base.detourMinutes);
    expect(ramped.routeTimeWithoutMinutes).toBe(base.routeTimeWithoutMinutes + 2 * 15);
    expect(ramped.routeTimeWithMinutes).toBe(base.routeTimeWithMinutes + 3 * 15);
  });

  test('routeCost charges only one ramp buffer when the mover joins an existing legacy co-visit', () => {
    const p1 = { lat: 27.4, lng: -82.5 };
    const shared = {
      visit_id: null,
      customer_id: 901,
      window_start: '09:00:00',
      window_end: '10:00:00',
      service_address_line1: '123 Bay St',
      service_address_city: 'Sarasota',
      service_address_zip: '34236',
      lat: p1.lat,
      lng: p1.lng,
      geo: p1,
    };
    const existing = { ...shared, id: 'e1', estimated_duration_minutes: 30 };
    const mover = { ...shared, id: 'm1', startMin: 540, estimated_duration_minutes: 20 };
    expect(physicalStops([existing, mover])).toHaveLength(1);
    const base = routeCost([existing], mover);
    const ramped = routeCost([existing], mover, undefined, { rampExtraMinutes: 15 });
    expect(ramped.routeTimeWithoutMinutes).toBe(base.routeTimeWithoutMinutes + 15);
    expect(ramped.routeTimeWithMinutes).toBe(base.routeTimeWithMinutes + 15);
  });

  test('loadRowRampMap & applyCandidateRampMinutes fall back to top-level technicianId when travel.technicianId is absent', async () => {
    const conn = jest.fn(() => ({
      whereIn: jest.fn(() => ({
        select: jest.fn(async () => [{ id: 't-new', ramp_extra_minutes: 15 }]),
      })),
    }));
    const candidate = { windowMinutes: 60, expectedMinutes: 35 };
    const travel = { lat: 27.4, lng: -82.5, expectedMinutes: 35 };
    const rampMap = await loadRowRampMap(conn, [], travel, 't-new');
    applyCandidateRampMinutes(candidate, travel, rampMap, 60, 't-new');
    expect(candidate.expectedMinutes).toBe(50);
  });

  test('annotateStopsWithRamp, stampRampMinutes & windowGuardSignature reflect ramp_extra_minutes changes', () => {
    const stops = [{ id: 's1', technician_id: 't1', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 45 }];
    annotateStopsWithRamp(stops, new Map([['t1', 15]]));
    expect(stops[0].ramp_extra_minutes).toBe(15);
    const sig15 = windowGuardSignature(stops[0]);
    stampRampMinutes(stops, 0);
    expect(stops[0].ramp_extra_minutes).toBe(0);
    expect(windowGuardSignature(stops[0])).not.toBe(sig15);
  });

  test('capExpectedMinutesWithRamp, expandRowsWithCredit & packCapacityEnds carry technician ramp minutes into capacity packing', () => {
    expect(capExpectedMinutesWithRamp(45, 15, 60)).toBe(60);
    expect(capExpectedMinutesWithRamp(45, 25, 60)).toBe(60);
    expect(capExpectedMinutesWithRamp(45, 0, 60)).toBe(45);
    const rows = [
      { id: 'r1', technician_id: 't1', window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 40, lat: 27.4, lng: -82.5 },
      { id: 'r2', technician_id: null, window_start: '12:00:00', window_end: '13:00:00', estimated_duration_minutes: 40 },
    ];
    const zero = findTimeInternals.expandRowsWithCredit(rows);
    const ramped = findTimeInternals.expandRowsWithCredit(rows, { technicianId: 't1', rampExtraMinutes: 15 });
    expect(ramped[0].expectedMinutes).toBe(zero[0].expectedMinutes + 15);
    expect(ramped[1].expectedMinutes).toBe(zero[1].expectedMinutes);
    const packedSlot = (rampExtraMinutes) => ({
      date: '2026-10-05',
      technician: { id: 't1' },
      start_time: '09:00',
      end_time: '10:00',
      ...(rampExtraMinutes ? { ramp_extra_minutes: rampExtraMinutes } : {}),
      _gap: { prevId: null, nextId: 'r1', prevRow: null, nextRow: zero[0], holdRows: [] },
    });
    const prevGate = process.env.GATE_SLOT_TRAVEL_GAP;
    process.env.GATE_SLOT_TRAVEL_GAP = 'true';
    try {
      expect(findTimeInternals.packCapacityEnds([packedSlot(0)], { lat: 27.4, lng: -82.5, durationMinutes: 60, expectedMinutes: 45 })).toHaveLength(1);
      expect(findTimeInternals.packCapacityEnds([packedSlot(15)], { lat: 27.4, lng: -82.5, durationMinutes: 60, expectedMinutes: 45 })).toHaveLength(0);
    } finally {
      if (prevGate === undefined) delete process.env.GATE_SLOT_TRAVEL_GAP;
      else process.env.GATE_SLOT_TRAVEL_GAP = prevGate;
    }
    expect(typeof writeTechDayOrder).toBe('function');
  });

  test('annotateRowRamps loads ramp_extra_minutes onto route guard rows and ROUTE_WRITE_GUARD_COLUMNS carries technician_id', async () => {
    expect(ROUTE_WRITE_GUARD_COLUMNS).toContain('technician_id');
    const conn = jest.fn(() => ({
      whereIn: jest.fn(() => ({
        select: jest.fn(async () => [{ id: 't1', ramp_extra_minutes: 15 }]),
      })),
    }));
    const rows = [
      { id: 's1', technician_id: 't1', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 45 },
      { id: 's2', technician_id: null, window_start: '11:00:00', window_end: '12:00:00', estimated_duration_minutes: 45 },
    ];
    await annotateRowRamps(conn, rows);
    expect(rows[0].ramp_extra_minutes).toBe(15);
    expect(rows[1].ramp_extra_minutes).toBe(0);
  });

  test('chooseWindowSafeOrder preserves single ramp buffer when relaxing overdue stops', () => {
    const RouteOptimizer = {
      HQ: { lat: 27.3, lng: -82.5 },
      haversine: () => 0,
      fallbackLegMetrics: () => ({ minutes: 0, meters: 0 }),
    };
    const p1 = { lat: 27.4, lng: -82.5 };
    const overdue = {
      id: 'ov1', customer_id: 1, technician_id: 't1', visit_id: null,
      window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
      ramp_extra_minutes: 15, ...p1,
    };
    const next = {
      id: 'nx1', customer_id: 2, technician_id: 't1', visit_id: null,
      window_start: '11:00:00', window_end: '13:00:00', estimated_duration_minutes: 30,
      ramp_extra_minutes: 15, ...p1,
    };
    const out = chooseWindowSafeOrder({
      RouteOptimizer,
      googleOrder: [overdue, next],
      sourceStops: [overdue, next],
      googleSource: 'google',
      startMin: 11 * 60 + 40, // 11:40: overdue ends at 12:55 (60+15 once, not 90) -> arrives <= 13:00
    });
    expect(out.orderedStops.map((s) => s.id)).toEqual(['ov1', 'nx1']);
    expect(out.conflict).toBeNull();
  });

  test('day-replan plannerStop and versionHash incorporate ramp_extra_minutes', () => {
    const r0 = {
      id: 'd1', technician_id: 't1', scheduled_date: '2026-10-05',
      window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
      lat: 27.4, lng: -82.5, status: 'scheduled', ramp_extra_minutes: 0,
    };
    const r15 = { ...r0, ramp_extra_minutes: 15 };
    expect(dayReplanInternals.plannerStop([{ row: r15, why: null, pref: null }]).workMin).toBe(75);
    expect(dayReplanInternals.versionHash([r15])).not.toBe(dayReplanInternals.versionHash([r0]));
  });

  test('groupRouteStops & simulateBookedDay add ramp_extra_minutes once per physical stop for single and multi-member visits', () => {
    const pin = { lat: 27.4, lng: -82.5 };
    const single = [{
      id: 's-single', customer_id: 1, technician_id: 't1', scheduled_date: '2026-10-05',
      visit_id: null, route_order: 1, window_start: '09:00:00', window_end: '10:00:00',
      estimated_duration_minutes: 60, service_type: 'Custom Service', ramp_extra_minutes: 15, ...pin,
    }];
    const groupedSingle = groupRouteStops(single);
    expect(groupedSingle).toHaveLength(1);
    expect(groupedSingle[0].estimated_duration_minutes).toBe(60);
    const simSingle = simulateBookedDay(single, { origin: pin, departureMin: 8 * 60, blocks: [], date: '2026-10-05' });
    expect(simSingle.sim.arrivals[0].departureMin - simSingle.sim.arrivals[0].arrivalMin).toBe(75);

    const multi = [
      {
        id: 'm1', customer_id: 2, technician_id: 't1', scheduled_date: '2026-10-05',
        visit_id: 'vg1', route_order: 1, window_start: '09:00:00', window_end: '09:30:00',
        estimated_duration_minutes: 30, service_type: 'Custom Service A', ramp_extra_minutes: 15, ...pin,
      },
      {
        id: 'm2', customer_id: 2, technician_id: 't1', scheduled_date: '2026-10-05',
        visit_id: 'vg1', route_order: 2, window_start: '09:00:00', window_end: '09:30:00',
        estimated_duration_minutes: 30, service_type: 'Custom Service B', ramp_extra_minutes: 15, ...pin,
      },
    ];
    const groupedMulti = groupRouteStops(multi);
    expect(groupedMulti).toHaveLength(1);
    expect(groupedMulti[0].estimated_duration_minutes).toBe(60);
    const simMulti = simulateBookedDay(multi, { origin: pin, departureMin: 8 * 60, blocks: [], date: '2026-10-05' });
    expect(simMulti.sim.arrivals[0].departureMin - simMulti.sim.arrivals[0].arrivalMin).toBe(75);
  });

  test('two-stop-clear & two-way-swap enforce rampExtraMinutes against 480-min route workload limit', () => {
    const destHome = { lat: 27.3, lng: -82.5 };
    const stopGeo = { lat: 27.3, lng: -82.5 };
    const destStops = [
      { id: 'd1', startMin: 540, window_start: '09:00:00', window_end: '12:00:00', estimated_duration_minutes: 210, geo: stopGeo },
      { id: 'd2', startMin: 780, window_start: '13:00:00', window_end: '15:00:00', estimated_duration_minutes: 190, geo: stopGeo },
    ];
    const unit = { id: 'mv1', window_start: '15:00:00', window_end: '16:00:00', estimated_duration_minutes: 60, geo: stopGeo };
    const cand = { date: '2026-10-06', start_time: '15:00', end_time: '16:00', technician_id: 't1' };
    expect(twoStopClearInternals.singleDestEvaluation(destStops, unit, cand, destHome, 480, 0)).not.toBeNull();
    expect(twoStopClearInternals.singleDestEvaluation(destStops, unit, cand, destHome, 480, 15)).toBeNull();

    const jointA = { id: 'ja', estimated_duration_minutes: 30, geo: stopGeo };
    const jointB = { id: 'jb', estimated_duration_minutes: 30, geo: stopGeo };
    const heavyDest = [
      { id: 'hd1', startMin: 540, window_start: '09:00:00', window_end: '12:00:00', estimated_duration_minutes: 340, geo: stopGeo },
    ];
    expect(twoStopClearInternals.jointDestinationMetrics({
      destStops: heavyDest,
      destHome,
      aStop: jointA,
      bStop: jointB,
      aCand: { date: '2026-10-06', start_time: '14:00', end_time: '15:00' },
      bCand: { date: '2026-10-06', start_time: '15:00', end_time: '16:00' },
      currentScoreA: { workload_score: 0 },
      currentScoreB: { workload_score: 0 },
      vanDepartureMin: 480,
      rampExtraMinutes: 0,
    })).not.toBeNull();
    expect(twoStopClearInternals.jointDestinationMetrics({
      destStops: heavyDest,
      destHome,
      aStop: jointA,
      bStop: jointB,
      aCand: { date: '2026-10-06', start_time: '14:00', end_time: '15:00' },
      bCand: { date: '2026-10-06', start_time: '15:00', end_time: '16:00' },
      currentScoreA: { workload_score: 0 },
      currentScoreB: { workload_score: 0 },
      vanDepartureMin: 480,
      rampExtraMinutes: 15,
    })).toBeNull();

    const sarasota = { lat: 27.3364, lng: -82.5307 };
    const bradenton = { lat: 27.4989, lng: -82.5748 };
    const prefs = {
      preferred_days: [], preferred_day_indexes: [], preferred_time_window: null,
      effective_time_window: null, blackout: null, mowing: { days: [], blocked_weekdays: [] }, raw_snapshot: null,
    };
    const swapCtx = {
      nowDate: new Date('2026-10-01T09:10:00Z'),
      lookaheadDays: 30,
      recentLeftDates: null,
      tierWindow: { dateFrom: '2026-10-03', dateTo: '2026-10-12' },
    };
    const entryA = {
      service: {
        id: 'swap-a', technician_id: 't1', customer_id: 101, status: 'pending',
        scheduled_date: '2026-10-05', window_start: '13:00', window_end: '16:00',
        estimated_duration_minutes: 180, route_order: 2, lat: bradenton.lat, lng: bradenton.lng,
      },
      prefs,
      ctx: swapCtx,
    };
    const entryB = {
      service: {
        id: 'swap-b', technician_id: 't1', customer_id: 102, status: 'pending',
        scheduled_date: '2026-10-07', window_start: '13:00', window_end: '14:00',
        estimated_duration_minutes: 60, route_order: 2, lat: sarasota.lat, lng: sarasota.lng,
      },
      prefs,
      ctx: swapCtx,
    };
    const stopsD1 = [
      { id: 'd1-anchor', startMin: 540, window_start: '09:00', window_end: '11:00', estimated_duration_minutes: 120, route_order: 1, geo: sarasota },
      { id: 'swap-a', startMin: 780, window_start: '13:00', window_end: '16:00', estimated_duration_minutes: 180, route_order: 2, geo: bradenton },
    ];
    const stopsD2 = [
      { id: 'd2-anchor', startMin: 480, window_start: '08:00', window_end: '11:30', estimated_duration_minutes: 210, route_order: 1, geo: bradenton },
      { id: 'swap-b', startMin: 780, window_start: '13:00', window_end: '14:00', estimated_duration_minutes: 60, route_order: 2, geo: sarasota },
    ];
    const swapNoRamp = twoWaySwapInternals.evaluateStraightLineSwap({
      entryA, entryB, stopsD1, stopsD2, home: destHome, run: { config: {}, rampMinutes: new Map([['t1', 0]]) },
    });
    expect(swapNoRamp).not.toBeNull();
    expect(swapNoRamp.rampExtraMinutes).toBe(0);
    expect(twoWaySwapInternals.rescoreCertifiedSwap({ ...swapNoRamp, rampExtraMinutes: 15 }, null, null)).toBeNull();
    const swapWithRamp = twoWaySwapInternals.evaluateStraightLineSwap({
      entryA, entryB, stopsD1, stopsD2, home: destHome, run: { config: {}, rampMinutes: new Map([['t1', 15]]) },
    });
    expect(swapWithRamp).toBeNull();
  });

  test('attachDriveLegs & attachPlannedBlocks carry ramp_extra_minutes once per physical stop', () => {
    const p1 = { lat: 27.3364, lng: -82.5307 };
    const p2 = { lat: 27.3664, lng: -82.5307 };
    const single = [
      {
        id: 'dl-1', customerName: 'One', windowStart: '09:00:00', windowEnd: '10:00:00',
        estimatedDuration: 60, rawEstimateMinutes: 60, status: 'confirmed', ...p1, ramp_extra_minutes: 15,
      },
      {
        id: 'dl-2', customerName: 'Two', windowStart: '09:00:00', windowEnd: '10:00:00',
        estimatedDuration: 60, rawEstimateMinutes: 60, status: 'confirmed', ...p2, ramp_extra_minutes: 15,
      },
    ];
    attachDriveLegs(single);
    attachPlannedBlocks(single, { departureMin: 8 * 60, home: p1 });
    expect(single[0].plannedMinutes).toBe(75);
    expect(single[1].plannedMinutes).toBe(75);
    expect(single[1].plannedArrivalMin - single[0].plannedArrivalMin).toBeGreaterThan(75);

    const grouped = [
      {
        id: 'vg-1', visitId: 'v-day', customerName: 'Pair', windowStart: '09:00:00', windowEnd: '09:30:00',
        estimatedDuration: 30, rawEstimateMinutes: 30, status: 'confirmed', ...p1, ramp_extra_minutes: 15,
      },
      {
        id: 'vg-2', visitId: 'v-day', customerName: 'Pair', windowStart: '09:00:00', windowEnd: '09:30:00',
        estimatedDuration: 30, rawEstimateMinutes: 30, status: 'confirmed', ...p1, ramp_extra_minutes: 15,
      },
    ];
    attachPlannedBlocks(grouped, { departureMin: 8 * 60, home: p1 });
    expect(grouped[0].plannedMinutes + grouped[1].plannedMinutes).toBe(75);
  });

  test('raw visit_id simulation, violatesWindowFeasibility & clockRoute remainingPieces charge one ramp buffer per physical visit group', () => {
    const RouteOptimizer = {
      HQ: { lat: 27.3, lng: -82.5 },
      haversine: () => 0,
      fallbackLegMetrics: () => ({ minutes: 0, meters: 0 }),
    };
    const p1 = { lat: 27.4, lng: -82.5 };
    const p2 = { lat: 27.45, lng: -82.5 };
    const members = [
      {
        id: 'raw-1', customer_id: 1, technician_id: 't1', visit_id: 'vg-raw',
        window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 60,
        ramp_extra_minutes: 15, ...p1,
      },
      {
        id: 'raw-2', customer_id: 1, technician_id: 't1', visit_id: 'vg-raw',
        window_start: '09:00:00', window_end: '09:45:00', estimated_duration_minutes: 45,
        ramp_extra_minutes: 15, ...p1,
      },
      {
        id: 'raw-next', customer_id: 2, technician_id: 't1', visit_id: null,
        window_start: '09:00:00', window_end: '09:30:00', estimated_duration_minutes: 30,
        ramp_extra_minutes: 15, ...p1,
      },
    ];
    const sim = simulateArrivalRoute(RouteOptimizer, effectiveWindowRange, members, { startMin: 9 * 60, origin: p1, end: p1 });
    expect(sim).not.toBeNull();
    // raw-1 + raw-2 at 09:00: 60 + 45 + 15 once = 120 min -> raw-next arrives at 11:00 (within 09:00-11:00 window; 135 would fail)
    expect(sim.arrivals[2].arrivalMin).toBe(11 * 60);
    const chosen = chooseWindowSafeOrder({
      RouteOptimizer,
      googleOrder: members,
      sourceStops: members,
      googleSource: 'google',
      startMin: 9 * 60,
      origin: p1,
      end: p1,
    });
    expect(chosen.orderedStops.map((s) => s.id)).toEqual(['raw-1', 'raw-2', 'raw-next']);
    expect(chosen.conflict).toBeNull();

    // Partially started multi-member visit in today's clockRoute: 30 in_progress + 30 pending + 15 once = 75 min remaining
    const now = new Date('2026-10-05T14:00:00Z'); // 10:00 ET
    const partial = [
      {
        id: 'part-1', visitId: 'vg-part', customerName: 'Partial', windowStart: '08:00:00', windowEnd: '08:30:00',
        estimatedDuration: 30, rawEstimateMinutes: 30, status: 'in_progress', ramp_extra_minutes: 15, ...p1,
      },
      {
        id: 'part-2', visitId: 'vg-part', customerName: 'Partial', windowStart: '08:00:00', windowEnd: '08:30:00',
        estimatedDuration: 30, rawEstimateMinutes: 30, status: 'pending', ramp_extra_minutes: 15, ...p1,
      },
      {
        id: 'part-next', visitId: null, customerName: 'Wait', windowStart: '09:00:00', windowEnd: '10:00:00',
        estimatedDuration: 30, rawEstimateMinutes: 30, status: 'pending', ramp_extra_minutes: 15, ...p2,
      },
    ];
    attachDriveLegs(partial, { now });
    const drive12 = partial[0].driveToNextMin;
    const expectedLate75 = (10 * 60 + 75 + drive12) - (9 * 60 + 120);
    expect(expectedLate75).toBeGreaterThan(15);
    expect(partial[2].driveLateMin).toBe(expectedLate75);
  });

  test('day-replan buildPlannerStops and day-quality coVisitOnSiteMinutes charge one ramp buffer across visit_id members', () => {
    const pin = { lat: 27.4, lng: -82.5 };
    const vRows = [
      {
        id: 'vp1', customer_id: 1, technician_id: 't1', visit_id: 'vg-plan',
        window_start: '09:00:00', window_end: '09:30:00', estimated_duration_minutes: 30,
        ramp_extra_minutes: 15, ...pin,
      },
      {
        id: 'vp2', customer_id: 1, technician_id: 't1', visit_id: 'vg-plan',
        window_start: '09:00:00', window_end: '09:30:00', estimated_duration_minutes: 30,
        ramp_extra_minutes: 15, ...pin,
      },
    ];
    const stops = dayReplanInternals.buildPlannerStops(vRows.map((row) => [{ row, why: null, pref: null }]));
    expect(stops.map((s) => s.workMin)).toEqual([45, 30]);
    expect(stops.reduce((sum, s) => sum + s.workMin, 0)).toBe(75);
    expect(coVisitOnSiteMinutes(vRows)).toBe(75);
  });
});
