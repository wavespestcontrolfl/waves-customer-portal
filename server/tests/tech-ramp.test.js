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
const { workDuration, startCoVisitChain, advanceCoVisit } = require('../services/route-reorder-window-fit');
const { routeCost, physicalStops } = require('../services/auto-dispatch/route-model');
const { writeTechDayOrder, windowGuardSignature, chooseWindowSafeOrder, ROUTE_WRITE_GUARD_COLUMNS } = require('../services/route-reorder');
const { _internals: dayReplanInternals } = require('../services/day-replan');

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
});
