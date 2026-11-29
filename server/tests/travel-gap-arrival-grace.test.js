/**
 * Arrival-window grace on customer travel gap (hour / `plan` mode,
 * owner ruling 2026-11-29). Reproduces tight non-overlapping route gaps like
 * Monica Caldwell's Mon Nov 30 10:00 AM window while keeping raw overlaps,
 * rival live holds, and capacity mode strictly isolated.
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
const db = require('../models/db');
const { etDateString, addETDays } = require('../utils/datetime-et');

jest.mock('../models/db');

const ENV_KEYS = [
  'GATE_SLOT_TRAVEL_GAP',
  'GATE_SCHEDULING_CAPACITY',
  'GATE_BOOK_ARRIVAL_GRACE',
  'GATE_CUSTOMER_ROUTE_CHECK',
  'SELF_SERVE_ARRIVAL_GRACE_MINUTES',
  'SLOT_TRAVEL_BUFFER_MINUTES',
];

function setPlanGraceEnv(grace = '120') {
  process.env.GATE_SLOT_TRAVEL_GAP = 'true';
  process.env.GATE_SCHEDULING_CAPACITY = 'plan';
  process.env.GATE_BOOK_ARRIVAL_GRACE = 'true';
  process.env.GATE_CUSTOMER_ROUTE_CHECK = 'true';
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

    setPlanGraceEnv('0');
    expect(travelGapArrivalGraceMinutes()).toBe(0);
  });
});

describe('Monica Caldwell 10:00 AM tight non-overlapping gap + safety invariants', () => {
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

  // Shim: 09:00-10:00 (Bradenton 34208, expected 35m), Monica: 10:00-11:00 (Parrish 34219, expected 45m),
  // Chismer: 11:00-12:00 (Parrish 34219, expected 30m). Monica->Chismer is ~17 min vs 15 min effective slack.
  const shim = {
    startMin: 9 * 60, endMin: 10 * 60, windowMinutes: 60, expectedMinutes: 35,
    lat: 27.501658, lng: -82.512440,
  };
  const chismer = {
    startMin: 11 * 60, endMin: 12 * 60, windowMinutes: 60, expectedMinutes: 30,
    lat: 27.551519, lng: -82.403023,
  };
  const monica = {
    startMin: 10 * 60, endMin: 11 * 60, windowMinutes: 60, expectedMinutes: 45,
    lat: 27.5913957, lng: -82.4543840,
  };

  test('violatesTravelGap and packedBounds fail without grace and admit 10:00 AM with grace', () => {
    expect(travelGapViolation(monica, chismer)).not.toBeNull();
    expect(travelGapViolation(monica, chismer, { arrivalGraceMinutes: 120 })).toBeNull();
    expect(violatesTravelGap(monica, [shim, chismer])).toBe(false);

    const strictBounds = packedBounds({
      prev: { rawStartMin: shim.startMin, rawEndMin: shim.endMin, expectedEndMin: shim.startMin + 35 },
      next: { rawStartMin: chismer.startMin, rawEndMin: chismer.endMin, expectedEndMin: chismer.startMin + 30 },
      durationMinutes: 60, expectedMinutes: 45, driveIn: 24, driveOut: 17, buffer: 15, arrivalGraceMinutes: 0,
    });
    expect(strictBounds.latestStart).toBeLessThan(600);

    const gracedBounds = packedBounds({
      prev: { rawStartMin: shim.startMin, rawEndMin: shim.endMin, expectedEndMin: shim.startMin + 35 },
      next: { rawStartMin: chismer.startMin, rawEndMin: chismer.endMin, expectedEndMin: chismer.startMin + 30 },
      durationMinutes: 60, expectedMinutes: 45, driveIn: 24, driveOut: 17, buffer: 15, arrivalGraceMinutes: 120,
    });
    expect(gracedBounds.earliestStart).toBeLessThanOrEqual(600);
    expect(gracedBounds.latestStart).toBeGreaterThanOrEqual(600);
  });

  test('real window overlaps are NEVER waived by grace', () => {
    const overlapping = { ...chismer, startMin: 10 * 60 + 30, endMin: 11 * 60 + 30 };
    expect(travelGapViolation(monica, overlapping, { arrivalGraceMinutes: 120 })).not.toBeNull();
    expect(travelGapConflicts(monica, [overlapping], { arrivalGraceMinutes: 120 })[0]?.reason).toBe('overlap');
    expect(violatesTravelGap(monica, [overlapping])).toBe(true);
  });

  test('rival live holds are NEVER waived by grace in packedBounds or travel-gap checks', () => {
    const heldChismer = { ...chismer, hold: true };
    expect(travelGapViolation(monica, heldChismer, { arrivalGraceMinutes: 120 })).not.toBeNull();
    expect(violatesTravelGap(monica, [heldChismer])).toBe(true);

    const holdBounds = packedBounds({
      prev: null,
      next: { rawStartMin: chismer.startMin, rawEndMin: chismer.endMin, expectedEndMin: chismer.startMin + 30, hold: true },
      durationMinutes: 60, expectedMinutes: 45, driveIn: 0, driveOut: 17, buffer: 15, arrivalGraceMinutes: 120,
    });
    expect(holdBounds.latestStart).toBeLessThan(600);
  });
});

describe('findAvailableSlots + findConflictingVisits commit parity under plan-mode grace', () => {
  const saved = {};
  const DATE = etDateString(addETDays(new Date(), 3));
  const TECH = { id: 'tech-1', name: 'Adam', ramp_extra_minutes: 0 };

  beforeEach(() => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    setPlanGraceEnv('120');
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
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

  test('offers and commits 10:00 AM between Shim and Chismer when grace is on', async () => {
    const rows = [
      {
        id: 'stop-shim', scheduled_date: DATE, technician_id: 'tech-1', customer_id: 'c1',
        reservation_expires_at: null, window_start: '09:00:00', window_end: '10:00:00',
        service_type: 'Quarterly Pest Control Service', service_key_snapshot: null,
        estimated_duration_minutes: 60, is_recurring: true, is_callback: false,
        first_name: 'Shim', last_name: 'One', city: 'Bradenton',
        svc_lat: 27.501658, svc_lng: -82.512440, lat: 27.501658, lng: -82.512440,
      },
      {
        id: 'stop-chismer', scheduled_date: DATE, technician_id: 'tech-1', customer_id: 'c2',
        reservation_expires_at: null, window_start: '11:00:00', window_end: '12:00:00',
        service_type: 'Lawn Care Re-Service', service_key_snapshot: null,
        estimated_duration_minutes: 30, is_recurring: false, is_callback: true,
        first_name: 'Chismer', last_name: 'Two', city: 'Parrish',
        svc_lat: 27.551519, svc_lng: -82.403023, lat: 27.551519, lng: -82.403023,
      },
    ];
    setupMockDb(rows);

    const offered = await findAvailableSlots({
      lat: 27.5913957, lng: -82.4543840, durationMinutes: 60,
      dateFrom: DATE, dateTo: DATE, includeWeekends: true, includeBlackoutDates: true,
      bufferMinutes: 15, packEnds: true, expectedMinutes: 45,
      dayStartHour: 8, dayEndHour: 18,
    });
    expect(offered.slots.some((s) => s.start_time === '10:00')).toBe(true);

    const conflicts = await findConflictingVisits({
      db, date: DATE, windowStart: '10:00', windowEnd: '11:00',
      travel: { lat: 27.5913957, lng: -82.4543840, expectedMinutes: 45 },
    });
    expect(conflicts).toEqual([]);
  });
});
