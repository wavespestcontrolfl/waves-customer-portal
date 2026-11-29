/**
 * Arrival-window grace on customer travel gap (hour / `plan` mode,
 * owner ruling 2026-11-29). Verifies tight non-overlapping route gaps are
 * admitted across route-checked picker offers and route-verified commits while
 * keeping raw overlaps, rival live holds, unverified legacy commits, downstream
 * late arrivals, and capacity mode strictly rejected.
 */
const {
  travelGapArrivalGraceMinutes,
  travelGapViolation,
  travelGapConflicts,
  violatesTravelGap,
} = require('../services/scheduling/travel-gap');
const { packedBounds } = require('../services/scheduling/packing-geometry');
const { findAvailableSlots } = require('../services/scheduling/find-time');
const { findConflictingVisits } = require('../services/scheduling/occupancy');
const arrivalRoute = require('../services/scheduling/arrival-route');
const db = require('../models/db');
const { etDateString, addETDays } = require('../utils/datetime-et');

jest.mock('../models/db');

const ENV_KEYS = [
  'GATE_SLOT_TRAVEL_GAP',
  'GATE_SCHEDULING_CAPACITY',
  'GATE_BOOK_ARRIVAL_GRACE',
  'GATE_CUSTOMER_ROUTE_CHECK',
  'GATE_ADMIN_ARRIVAL_WINDOWS',
  'SELF_SERVE_ARRIVAL_GRACE_MINUTES',
  'SLOT_TRAVEL_BUFFER_MINUTES',
];

function setPlanGraceEnv(grace = '120') {
  process.env.GATE_SLOT_TRAVEL_GAP = 'true';
  process.env.GATE_SCHEDULING_CAPACITY = 'plan';
  process.env.GATE_BOOK_ARRIVAL_GRACE = 'true';
  process.env.GATE_CUSTOMER_ROUTE_CHECK = 'true';
  process.env.GATE_ADMIN_ARRIVAL_WINDOWS = 'true';
  process.env.SELF_SERVE_ARRIVAL_GRACE_MINUTES = String(grace);
  process.env.SLOT_TRAVEL_BUFFER_MINUTES = '15';
}

describe('travelGapArrivalGraceMinutes gate and clamp rules', () => {
  const saved = {};
  beforeEach(() => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    setPlanGraceEnv('120');
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  test('returns configured grace clamped to 120 in plan/hour mode when all guards are live', () => {
    expect(travelGapArrivalGraceMinutes()).toBe(120);
    process.env.SELF_SERVE_ARRIVAL_GRACE_MINUTES = '45';
    expect(travelGapArrivalGraceMinutes()).toBe(45);
    process.env.SELF_SERVE_ARRIVAL_GRACE_MINUTES = '240';
    expect(travelGapArrivalGraceMinutes()).toBe(120);
    delete process.env.GATE_SCHEDULING_CAPACITY;
    expect(travelGapArrivalGraceMinutes()).toBe(120);
  });

  test('returns 0 when capacity mode is true, any guard gate is off, or env is unset/0', () => {
    process.env.GATE_SCHEDULING_CAPACITY = 'true';
    expect(travelGapArrivalGraceMinutes()).toBe(0);

    setPlanGraceEnv('120');
    process.env.GATE_BOOK_ARRIVAL_GRACE = 'false';
    expect(travelGapArrivalGraceMinutes()).toBe(0);

    setPlanGraceEnv('120');
    process.env.GATE_CUSTOMER_ROUTE_CHECK = 'false';
    expect(travelGapArrivalGraceMinutes()).toBe(0);

    setPlanGraceEnv('120');
    process.env.GATE_SLOT_TRAVEL_GAP = 'false';
    expect(travelGapArrivalGraceMinutes()).toBe(0);

    setPlanGraceEnv('120');
    process.env.GATE_ADMIN_ARRIVAL_WINDOWS = 'false';
    expect(travelGapArrivalGraceMinutes()).toBe(0);

    setPlanGraceEnv('0');
    expect(travelGapArrivalGraceMinutes()).toBe(0);
  });
});

describe('Synthetic 10:00 AM tight non-overlapping gap + safety invariants', () => {
  const saved = {};
  beforeEach(() => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    setPlanGraceEnv('120');
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  // Synthetic stops: Stop A 09:00-10:00 (35m expected), Candidate 10:00-11:00 (45m expected),
  // Stop B 11:00-12:00 (30m expected). Candidate->Stop B drive (~17m) exceeds 15m slack by 2m.
  const stopA = {
    startMin: 9 * 60, endMin: 10 * 60, windowMinutes: 60, expectedMinutes: 35,
    lat: 27.5000, lng: -82.5100,
  };
  const stopB = {
    startMin: 11 * 60, endMin: 12 * 60, windowMinutes: 60, expectedMinutes: 30,
    lat: 27.5420, lng: -82.4000,
  };
  const candidate = {
    startMin: 10 * 60, endMin: 11 * 60, windowMinutes: 60, expectedMinutes: 45,
    lat: 27.5800, lng: -82.4500,
  };

  test('violatesTravelGap stays strict by default and admits 10:00 AM only when route-checked grace opts in', () => {
    expect(travelGapViolation(candidate, stopB)).not.toBeNull();
    expect(travelGapViolation(candidate, stopB, { arrivalGraceMinutes: 120 })).toBeNull();
    expect(violatesTravelGap(candidate, [stopA, stopB])).toBe(true);
    expect(violatesTravelGap(candidate, [stopA, stopB], { arrivalGraceMinutes: 120 })).toBe(false);

    const strictBounds = packedBounds({
      prev: { rawStartMin: stopA.startMin, rawEndMin: stopA.endMin, expectedEndMin: stopA.startMin + 35 },
      next: { rawStartMin: stopB.startMin, rawEndMin: stopB.endMin, expectedEndMin: stopB.startMin + 30 },
      durationMinutes: 60, expectedMinutes: 45, driveIn: 24, driveOut: 17, buffer: 15, arrivalGraceMinutes: 0,
    });
    expect(strictBounds.latestStart).toBeLessThan(600);

    const gracedBounds = packedBounds({
      prev: { rawStartMin: stopA.startMin, rawEndMin: stopA.endMin, expectedEndMin: stopA.startMin + 35 },
      next: { rawStartMin: stopB.startMin, rawEndMin: stopB.endMin, expectedEndMin: stopB.startMin + 30 },
      durationMinutes: 60, expectedMinutes: 45, driveIn: 24, driveOut: 17, buffer: 15, arrivalGraceMinutes: 120,
    });
    expect(gracedBounds.earliestStart).toBeLessThanOrEqual(600);
    expect(gracedBounds.latestStart).toBeGreaterThanOrEqual(600);
  });

  test('real window overlaps are NEVER waived by grace', () => {
    const overlapping = { ...stopB, startMin: 10 * 60 + 30, endMin: 11 * 60 + 30 };
    expect(travelGapViolation(candidate, overlapping, { arrivalGraceMinutes: 120 })).not.toBeNull();
    expect(travelGapConflicts(candidate, [overlapping], { arrivalGraceMinutes: 120 })[0]?.reason).toBe('overlap');
    expect(violatesTravelGap(candidate, [overlapping], { arrivalGraceMinutes: 120 })).toBe(true);
  });

  test('rival live holds are NEVER waived by grace in packedBounds or travel-gap checks', () => {
    const heldStopB = { ...stopB, hold: true };
    expect(travelGapViolation(candidate, heldStopB, { arrivalGraceMinutes: 120 })).not.toBeNull();
    expect(violatesTravelGap(candidate, [heldStopB], { arrivalGraceMinutes: 120 })).toBe(true);

    const holdBounds = packedBounds({
      prev: null,
      next: { rawStartMin: stopB.startMin, rawEndMin: stopB.endMin, expectedEndMin: stopB.startMin + 30, hold: true },
      durationMinutes: 60, expectedMinutes: 45, driveIn: 0, driveOut: 17, buffer: 15, arrivalGraceMinutes: 120,
    });
    expect(holdBounds.latestStart).toBeLessThan(600);
  });
});

describe('findAvailableSlots + findConflictingVisits commit safety under plan-mode grace', () => {
  const saved = {};
  const DATE = etDateString(addETDays(new Date(), 3));
  const TECH = { id: 'tech-1', name: 'Tech One', ramp_extra_minutes: 0 };

  beforeEach(() => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    setPlanGraceEnv('120');
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    jest.restoreAllMocks();
    jest.resetAllMocks();
  });

  function setupMockDb(rows) {
    const makeChain = (data) => {
      const chain = {
        where: jest.fn(() => chain),
        whereBetween: jest.fn(() => chain),
        whereIn: jest.fn(() => chain),
        whereNot: jest.fn(() => chain),
        whereNotIn: jest.fn(() => chain),
        whereNotNull: jest.fn(() => chain),
        whereNull: jest.fn(() => chain),
        orWhere: jest.fn(() => chain),
        orWhereNot: jest.fn(() => chain),
        orWhereRaw: jest.fn(() => chain),
        leftJoin: jest.fn(() => chain),
        join: jest.fn(() => chain),
        orderBy: jest.fn(() => chain),
        select: jest.fn(() => chain),
        then: (resolve, reject) => Promise.resolve(data).then(resolve, reject),
      };
      return chain;
    };

    db.mockImplementation((table) => {
      if (table === 'technicians') return makeChain([TECH]);
      if (table === 'scheduled_services') return makeChain(rows);
      if (table === 'services') return makeChain([
        { service_key: 'pest_control', name: 'Quarterly Pest Control Service', category: 'pest_control', default_duration_minutes: 60, min_duration_minutes: 30, max_duration_minutes: 40 },
        { service_key: 'one_time_pest', name: 'One-Time Pest Control Service', category: 'pest_control', default_duration_minutes: 60, min_duration_minutes: 40, max_duration_minutes: 50 },
      ]);
      return makeChain([]);
    });
    db.raw = jest.fn((sql) => sql);
  }

  const ROWS = [
    {
      id: 'stop-a', scheduled_date: DATE, technician_id: 'tech-1', customer_id: 'cust-a',
      reservation_expires_at: null, window_start: '09:00:00', window_end: '10:00:00',
      service_type: 'Quarterly Pest Control Service', service_key_snapshot: null,
      estimated_duration_minutes: 60, is_recurring: true, is_callback: false,
      first_name: 'Cust', last_name: 'A', city: 'Area One',
      svc_lat: 27.5000, svc_lng: -82.5100, lat: 27.5000, lng: -82.5100,
    },
    {
      id: 'stop-b', scheduled_date: DATE, technician_id: 'tech-1', customer_id: 'cust-b',
      reservation_expires_at: null, window_start: '11:00:00', window_end: '12:00:00',
      service_type: 'Lawn Care Re-Service', service_key_snapshot: null,
      estimated_duration_minutes: 30, is_recurring: false, is_callback: true,
      first_name: 'Cust', last_name: 'B', city: 'Area Two',
      svc_lat: 27.5420, svc_lng: -82.4000, lat: 27.5420, lng: -82.4000,
    },
  ];

  test('unverified legacy callers (without allowArrivalGrace) stay strict even when grace gates are on', async () => {
    setupMockDb(ROWS);
    const conflicts = await findConflictingVisits({
      db, date: DATE, windowStart: '10:00', windowEnd: '11:00', technicianId: 'tech-1',
      travel: { lat: 27.5800, lng: -82.4500, expectedMinutes: 45 },
    });
    expect(conflicts.map((c) => c.id)).toEqual(['stop-b']);
  });

  test('offers 10:00 AM and commits ONLY when whole-route verification passes without making a stop late', async () => {
    setupMockDb(ROWS);

    const offered = await findAvailableSlots({
      lat: 27.5800, lng: -82.4500, durationMinutes: 60,
      dateFrom: DATE, dateTo: DATE, includeWeekends: true, includeBlackoutDates: true,
      bufferMinutes: 15, packEnds: true, expectedMinutes: 45,
      dayStartHour: 8, dayEndHour: 18,
    });
    expect(offered.slots.some((s) => s.start_time === '10:00')).toBe(true);

    jest.spyOn(arrivalRoute, 'loadArrivalRouteContext').mockResolvedValue({ stub: true });
    jest.spyOn(arrivalRoute, 'evaluateArrivalPlacement').mockReturnValue({ feasible: true });

    const clearConflicts = await findConflictingVisits({
      db, date: DATE, windowStart: '10:00', windowEnd: '11:00', technicianId: 'tech-1',
      travel: { lat: 27.5800, lng: -82.4500, expectedMinutes: 45, allowArrivalGrace: true },
    });
    expect(clearConflicts).toEqual([]);

    // Cumulative delay making a downstream stop arrive past its 2-hour window must fail closed.
    arrivalRoute.evaluateArrivalPlacement.mockReturnValue({
      feasible: false,
      reason: 'arrival_window',
      lateness: { newlyLateStopIds: ['stop-b'], targetLate: false },
    });
    const lateConflicts = await findConflictingVisits({
      db, date: DATE, windowStart: '10:00', windowEnd: '11:00', technicianId: 'tech-1',
      travel: { lat: 27.5800, lng: -82.4500, expectedMinutes: 45, allowArrivalGrace: true },
    });
    expect(lateConflicts.map((c) => c.id)).toEqual(['stop-b']);
  });

  test('unassigned stops NEVER receive travel-gap grace in offer packing or commit verification', async () => {
    const withUnassignedStopB = [
      ROWS[0],
      { ...ROWS[1], id: 'stop-unassigned', technician_id: null },
    ];
    setupMockDb(withUnassignedStopB);

    expect(travelGapViolation(
      { startMin: 10 * 60, endMin: 11 * 60, windowMinutes: 60, expectedMinutes: 45, lat: 27.5800, lng: -82.4500 },
      { startMin: 11 * 60, endMin: 12 * 60, windowMinutes: 60, expectedMinutes: 30, lat: 27.5420, lng: -82.4000, technician_id: null },
      { arrivalGraceMinutes: 120, technicianId: 'tech-1', requireAssignedTech: true },
    )).not.toBeNull();

    const offered = await findAvailableSlots({
      lat: 27.5800, lng: -82.4500, durationMinutes: 60,
      dateFrom: DATE, dateTo: DATE, includeWeekends: true, includeBlackoutDates: true,
      bufferMinutes: 15, packEnds: true, expectedMinutes: 45,
      dayStartHour: 8, dayEndHour: 18,
    });
    expect(offered.slots.some((s) => s.start_time === '10:00')).toBe(false);

    const loadSpy = jest.spyOn(arrivalRoute, 'loadArrivalRouteContext').mockResolvedValue({ stub: true });
    jest.spyOn(arrivalRoute, 'evaluateArrivalPlacement').mockReturnValue({ feasible: true });

    const conflicts = await findConflictingVisits({
      db, date: DATE, windowStart: '10:00', windowEnd: '11:00', technicianId: 'tech-1',
      travel: { lat: 27.5800, lng: -82.4500, expectedMinutes: 45, allowArrivalGrace: true },
    });
    expect(conflicts.map((c) => c.id)).toEqual(['stop-unassigned']);
    expect(loadSpy).not.toHaveBeenCalled();
  });

  test('threads prospectiveService (service_type + combined_services) into route grace verification', async () => {
    setupMockDb(ROWS);
    const loadSpy = jest.spyOn(arrivalRoute, 'loadArrivalRouteContext').mockResolvedValue({ stub: true });
    jest.spyOn(arrivalRoute, 'evaluateArrivalPlacement').mockReturnValue({ feasible: true });

    const conflicts = await findConflictingVisits({
      db, date: DATE, windowStart: '10:00', windowEnd: '11:00', technicianId: 'tech-1',
      travel: {
        lat: 27.5800,
        lng: -82.4500,
        expectedMinutes: 45,
        allowArrivalGrace: true,
        prospectiveService: { service_type: 'Pest Control (Quarterly) Lawn Care', combined_services: true },
      },
    });
    expect(conflicts).toEqual([]);
    expect(loadSpy).toHaveBeenCalledWith(expect.objectContaining({
      technicianId: 'tech-1',
      prospective: expect.objectContaining({
        service_type: 'Pest Control (Quarterly) Lawn Care',
        combined_services: true,
      }),
    }));
  });

  test('preserves route refusals from fixed occupancy blockers (non-feasible with empty newlyLateStopIds)', async () => {
    setupMockDb(ROWS);
    jest.spyOn(arrivalRoute, 'loadArrivalRouteContext').mockResolvedValue({ stub: true });
    jest.spyOn(arrivalRoute, 'evaluateArrivalPlacement').mockReturnValue({
      feasible: false,
      reason: 'arrival_window',
      lateness: { newlyLateStopIds: [], targetLate: false },
    });

    const conflicts = await findConflictingVisits({
      db, date: DATE, windowStart: '10:00', windowEnd: '11:00', technicianId: 'tech-1',
      travel: { lat: 27.5800, lng: -82.4500, expectedMinutes: 45, allowArrivalGrace: true },
    });
    expect(conflicts.map((c) => c.id)).toEqual(['stop-b']);
  });

  test('normalizes decimal string coordinates persisted on scheduled_services before grace verification', async () => {
    setupMockDb(ROWS);
    const loadSpy = jest.spyOn(arrivalRoute, 'loadArrivalRouteContext').mockResolvedValue({ stub: true });
    jest.spyOn(arrivalRoute, 'evaluateArrivalPlacement').mockReturnValue({ feasible: true });

    const conflicts = await findConflictingVisits({
      db, date: DATE, windowStart: '10:00', windowEnd: '11:00', technicianId: 'tech-1',
      travel: {
        lat: '27.5800000',
        lng: '-82.4500000',
        expectedMinutes: 45,
        allowArrivalGrace: true,
      },
    });
    expect(conflicts).toEqual([]);
    expect(loadSpy).toHaveBeenCalledWith(expect.objectContaining({
      prospective: expect.objectContaining({
        lat: 27.58,
        lng: -82.45,
      }),
    }));
  });

  test('rebooker probeMoveConflicts keeps non-placed callers (SMS moves) strict and allows grace only when route order persists', async () => {
    setupMockDb(ROWS);
    jest.spyOn(arrivalRoute, 'loadArrivalRouteContext').mockResolvedValue({ stub: true });
    jest.spyOn(arrivalRoute, 'evaluateArrivalPlacement').mockReturnValue({ feasible: true });
    const { probeMoveConflicts } = require('../services/rebooker');

    const baseArgs = {
      conn: db,
      target: { id: 'moving-1', date: DATE, windowStart: '10:00', windowEnd: '11:00', technicianId: 'tech-1', allowArrivalGrace: true },
      excludeServiceIds: [],
      travel: { lat: 27.5800, lng: -82.4500, expectedMinutes: 45 },
    };

    const strictSmsRes = await probeMoveConflicts({ ...baseArgs, options: { placeInRoute: false } });
    expect(strictSmsRes.rows.map((r) => r.id)).toEqual(['stop-b']);

    const placedWebRes = await probeMoveConflicts({ ...baseArgs, options: { placeInRoute: true } });
    expect(placedWebRes.rows).toEqual([]);
  });

  test('reinsert unnumbered holds (route_order null) with place=true during grace revalidation', async () => {
    setupMockDb(ROWS);
    jest.spyOn(arrivalRoute, 'loadArrivalRouteContext').mockResolvedValue({
      target: { id: 'hold-1', route_order: null },
      rows: [],
    });
    const evalSpy = jest.spyOn(arrivalRoute, 'evaluateArrivalPlacement').mockReturnValue({ feasible: true });

    const conflicts = await findConflictingVisits({
      db, date: DATE, windowStart: '10:00', windowEnd: '11:00', technicianId: 'tech-1',
      travel: { lat: 27.5800, lng: -82.4500, expectedMinutes: 45, allowArrivalGrace: true, serviceId: 'hold-1' },
    });
    expect(conflicts).toEqual([]);
    expect(evalSpy).toHaveBeenCalledWith(
      expect.objectContaining({ target: expect.objectContaining({ id: 'hold-1' }) }),
      expect.objectContaining({ place: true }),
    );
  });
});
