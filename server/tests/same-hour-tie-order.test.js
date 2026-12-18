'use strict';

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/scheduling/tech-day-lock', () => ({ lockTechDays: jest.fn(async () => true) }));
jest.mock('../services/scheduling/tech-start-point', () => ({
  loadTechStartPoint: jest.fn(async () => ({ lat: 27.45, lng: -82.46 })),
}));
jest.mock('../services/scheduling/departure-time', () => ({
  dayDepartureMinutes: jest.fn(async () => 8 * 60),
}));
jest.mock('../services/audit-log', () => ({ recordAuditEvent: jest.fn(async () => {}) }));

let mockDayRows = [];
let mockDayBlocks = [];
jest.mock('../services/scheduling/day-stops', () => ({
  dayStopsQuery: () => {
    const q = {
      where: () => q,
      then: (resolve, reject) => Promise.resolve(mockDayRows).then(resolve, reject),
    };
    return q;
  },
  guardedCoordSelects: () => [],
}));
jest.mock('../services/scheduling/day-blocks', () => {
  const actual = jest.requireActual('../services/scheduling/day-blocks');
  return {
    ...actual,
    loadDayBlocks: jest.fn(async () => mockDayBlocks),
  };
});

const {
  optimizeSameHourTies,
  reconcileSameHourTiesAfterLeave,
  reconcileSameHourTiesAfterStaffEdit,
  DEFAULT_MIN_SAVING_MILES,
} = require('../services/scheduling/same-hour-tie-order');
const { timeFallbackOrder } = require('../services/scheduling/route-order-time-fallback');
const { lockTechDays } = require('../services/scheduling/tech-day-lock');
const { loadDayBlocks } = require('../services/scheduling/day-blocks');
const { recordAuditEvent } = require('../services/audit-log');
const { etDateString, addETDays } = require('../utils/datetime-et');

const TECH_ID = '00000000-0000-4000-8000-000000000001';
const OTHER_TECH_ID = '00000000-0000-4000-8000-000000000002';
const TODAY = etDateString();
const TOMORROW = etDateString(addETDays(new Date(), 1));
const FAR_DATE = etDateString(addETDays(new Date(), 20));
const YESTERDAY = etDateString(addETDays(new Date(), -1));

// Synthetic corridor geometry: NEAR_STOP sits ~1.8 mi east of NORTH_PREV;
// FAR_STOP sits ~5.2 mi south; SOUTH_NEXT sits ~6.2 mi south of FAR_STOP.
// Path NORTH_PREV -> NEAR_STOP -> FAR_STOP -> SOUTH_NEXT saves ~7.4 mi vs FAR first.
const NORTH_PREV = { lat: 27.45, lng: -82.45 };
const NEAR_STOP = { lat: 27.45, lng: -82.42 };
const FAR_STOP = { lat: 27.39, lng: -82.40 };
const SOUTH_NEXT = { lat: 27.30, lng: -82.41 };

// Synthetic geometry where shortest total path disagrees with greedy nearest-to-prev:
// EAST_STOP is ~0.4 mi closer to SOUTH_PREV than WEST_STOP, but WEST -> EAST -> SE_NEXT
// is ~1.5 mi shorter overall than EAST -> WEST -> SE_NEXT.
const SOUTH_PREV = { lat: 27.39, lng: -82.40 };
const WEST_STOP = { lat: 27.57, lng: -82.45 };
const EAST_STOP = { lat: 27.57, lng: -82.39 };
const SE_NEXT = { lat: 27.55, lng: -82.40 };

function defaultWindowEnd(windowStart) {
  const m = String(windowStart || '').match(/^(\d{2}):(\d{2})/);
  if (!m) return '10:00:00';
  const h = String(Math.min(23, Number(m[1]) + 1)).padStart(2, '0');
  return `${h}:${m[2]}:00`;
}

function makeStop(id, {
  windowStart = '09:00:00',
  windowEnd = defaultWindowEnd(windowStart),
  duration = 60,
  routeOrder = null,
  status = 'confirmed',
  lat = null,
  lng = null,
  customerId = `cust-${id}`,
  visitId = null,
  line1 = `${id} Test Ave`,
  city = 'Testville',
  zip = '34200',
  serviceType = 'Quarterly Pest Control Service',
  isRecurring = true,
} = {}) {
  return {
    id,
    customer_id: customerId,
    technician_id: TECH_ID,
    scheduled_date: TODAY,
    window_start: windowStart,
    window_end: windowEnd,
    estimated_duration_minutes: duration,
    route_order: routeOrder,
    status,
    lat,
    lng,
    visit_id: visitId,
    service_type: serviceType,
    is_recurring: isRecurring,
    service_address_line1: line1,
    service_address_city: city,
    service_address_zip: zip,
    customer_address_line1: line1,
    customer_city: city,
    customer_zip: zip,
    created_at: '2026-01-15T12:00:00Z',
  };
}

function fakeTrx() {
  const updates = [];
  const makeChain = () => {
    const state = {};
    const chain = {
      where(arg) {
        if (arg && typeof arg === 'object' && arg.id) state.id = arg.id;
        return chain;
      },
      whereNotIn: () => chain,
      whereRaw: () => chain,
      update: async (vals) => {
        updates.push([state.id, vals.route_order]);
        return 1;
      },
    };
    return chain;
  };
  const sp = jest.fn(() => makeChain());
  sp.isTransaction = true;
  const conn = jest.fn(() => makeChain());
  conn.isTransaction = true;
  conn.transaction = async (cb) => cb(sp);
  return { conn, updates };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockDayRows = [];
  mockDayBlocks = [];
  lockTechDays.mockResolvedValue(true);
  loadDayBlocks.mockImplementation(async () => mockDayBlocks);
});

describe('same-hour-tie-order', () => {
  test('orders tied same-hour stops by shortest total path between prev and next, saving ~7.4 mi', () => {
    const rows = [
      makeStop('stop-prev', { windowStart: '07:00:00', windowEnd: '08:00:00', duration: 60, routeOrder: 1, ...NORTH_PREV }),
      makeStop('stop-far', { windowStart: '09:00:00', windowEnd: '10:00:00', duration: 60, routeOrder: 2, ...FAR_STOP }),
      makeStop('stop-near', { windowStart: '09:00:00', windowEnd: '10:00:00', duration: 60, routeOrder: 3, ...NEAR_STOP }),
      makeStop('stop-next', { windowStart: '11:00:00', windowEnd: '12:00:00', duration: 60, routeOrder: 4, ...SOUTH_NEXT }),
    ];

    const res = optimizeSameHourTies(rows, { startMin: 7 * 60 });
    expect(res.changed).toBe(true);
    expect(res.orderedRows.map((r) => r.id)).toEqual(['stop-prev', 'stop-near', 'stop-far', 'stop-next']);
    expect(res.totalSavedMiles).toBeGreaterThan(7.0);
  });

  test('shortest total path beats greedy nearest-to-previous when outbound leg dominates', () => {
    const rows = [
      makeStop('prev-south', { windowStart: '08:00:00', windowEnd: '09:00:00', routeOrder: 1, ...SOUTH_PREV }),
      makeStop('stop-west', { windowStart: '09:00:00', windowEnd: '10:00:00', routeOrder: 2, ...WEST_STOP }),
      makeStop('stop-east', { windowStart: '09:00:00', windowEnd: '09:30:00', duration: 30, routeOrder: 3, ...EAST_STOP }),
      makeStop('next-se', { windowStart: '10:00:00', windowEnd: '11:00:00', routeOrder: 4, ...SE_NEXT }),
    ];

    const res = optimizeSameHourTies(rows, { startMin: 8 * 60 });
    expect(res.changed).toBe(false);
    expect(res.orderedRows.map((r) => r.id)).toEqual(['prev-south', 'stop-west', 'stop-east', 'next-se']);
  });

  test('deadband guard: keeps saved order when gain is below 1.0 mile', () => {
    const rows = [
      makeStop('prev', { windowStart: '08:00:00', routeOrder: 1, lat: 27.400, lng: -82.450 }),
      makeStop('first', { windowStart: '09:00:00', routeOrder: 2, lat: 27.410, lng: -82.450 }),
      makeStop('second', { windowStart: '09:00:00', routeOrder: 3, lat: 27.406, lng: -82.450 }),
      makeStop('next', { windowStart: '11:00:00', routeOrder: 4, lat: 27.430, lng: -82.450 }),
    ];

    expect(DEFAULT_MIN_SAVING_MILES).toBe(1.0);
    const res = optimizeSameHourTies(rows);
    expect(res.changed).toBe(false);
    expect(res.orderedRows.map((r) => r.id)).toEqual(['prev', 'first', 'second', 'next']);
  });

  test('per-stop arrival non-regression: refuses making an on-time stop late even when another tied stop was already late', () => {
    // 07:00 predecessor (120m) finishes ~09:14; both 09:00 stops take 95m.
    // Baseline [stop-far, stop-near]: stop-far arrives on time (~09:33), stop-near is late (~11:25).
    // Candidate [stop-near, stop-far]: stop-near arrives on time (~09:26), stop-far becomes LATE (~11:18).
    // Must reject because stop-far was on time before and cannot be pushed past its 11:00 deadline.
    const rows = [
      makeStop('stop-prev', { windowStart: '07:00:00', windowEnd: '09:00:00', duration: 120, routeOrder: 1, ...NORTH_PREV, isRecurring: false }),
      makeStop('stop-far', { windowStart: '09:00:00', windowEnd: '10:35:00', duration: 95, routeOrder: 2, ...FAR_STOP, isRecurring: false }),
      makeStop('stop-near', { windowStart: '09:00:00', windowEnd: '10:35:00', duration: 95, routeOrder: 3, ...NEAR_STOP, isRecurring: false }),
      makeStop('stop-next', { windowStart: '13:00:00', windowEnd: '14:00:00', duration: 60, routeOrder: 4, ...SOUTH_NEXT }),
    ];

    const res = optimizeSameHourTies(rows, { startMin: 7 * 60 });
    expect(res.changed).toBe(false);
    expect(res.orderedRows.map((r) => r.id)).toEqual(['stop-prev', 'stop-far', 'stop-near', 'stop-next']);
  });

  test('arrival non-regression guard: refuses flipping a 2-hour stop ahead of a 20-min stop when it makes the 20-min stop late', () => {
    const rows = [
      makeStop('prev', { windowStart: '08:00:00', windowEnd: '09:00:00', duration: 60, routeOrder: 1, ...NORTH_PREV }),
      makeStop('short-far', { windowStart: '09:00:00', windowEnd: '09:20:00', duration: 20, routeOrder: 2, ...FAR_STOP, serviceType: 'Pest Control Re-Service', isRecurring: false }),
      makeStop('long-closer', { windowStart: '09:00:00', windowEnd: '11:00:00', duration: 120, routeOrder: 3, ...NEAR_STOP, serviceType: 'Termite Treatment Service', isRecurring: false }),
      makeStop('next', { windowStart: '13:00:00', windowEnd: '14:00:00', duration: 60, routeOrder: 4, ...SOUTH_NEXT }),
    ];

    const res = optimizeSameHourTies(rows, { startMin: 8 * 60 });
    expect(res.changed).toBe(false);
    expect(res.orderedRows.map((r) => r.id)).toEqual(['prev', 'short-far', 'long-closer', 'next']);
  });

  test('arrival non-regression guard: refuses a flip that breaks a previously held 15-min arrival cushion', () => {
    const rows = [
      makeStop('prev', { windowStart: '08:00:00', windowEnd: '09:00:00', duration: 60, routeOrder: 1, ...NORTH_PREV }),
      makeStop('short-40', { windowStart: '09:00:00', windowEnd: '09:40:00', duration: 40, routeOrder: 2, ...FAR_STOP, isRecurring: false }),
      makeStop('long-90', { windowStart: '09:00:00', windowEnd: '10:30:00', duration: 90, routeOrder: 3, ...NEAR_STOP, serviceType: 'Termite Treatment Service', isRecurring: false }),
      makeStop('next', { windowStart: '13:00:00', windowEnd: '14:00:00', duration: 60, routeOrder: 4, ...SOUTH_NEXT }),
    ];

    const res = optimizeSameHourTies(rows, { startMin: 8 * 60 });
    expect(res.changed).toBe(false);
    expect(res.orderedRows.map((r) => r.id)).toEqual(['prev', 'short-40', 'long-90', 'next']);
  });

  test('calendar blocks guard: includes blockedIntervals in simulation and refuses swap that violates arrival window around a block', () => {
    // Predecessor finishes ~09:00; an unlocated 09:05-10:05 reminder pushes arrivals past 10:05.
    // Baseline [short-far (15m), med-near (30m)]: arrives ~10:24 / ~10:57 (both before 11:00).
    // Candidate [med-near (30m), short-far (15m)]: med-near arrives ~10:15, departs 10:45 -> short-far arrives ~11:05 (LATE!).
    const rows = [
      makeStop('prev', { windowStart: '08:00:00', windowEnd: '08:45:00', duration: 45, routeOrder: 1, ...NORTH_PREV, isRecurring: false }),
      makeStop('short-far', { windowStart: '09:00:00', windowEnd: '09:15:00', duration: 15, routeOrder: 2, ...FAR_STOP, isRecurring: false }),
      makeStop('med-near', { windowStart: '09:00:00', windowEnd: '09:30:00', duration: 30, routeOrder: 3, ...NEAR_STOP, isRecurring: false }),
      makeStop('next', { windowStart: '13:00:00', windowEnd: '14:00:00', duration: 60, routeOrder: 4, ...SOUTH_NEXT }),
    ];
    const reminderBlock = [{ startMin: 9 * 60 + 5, endMin: 10 * 60 + 5 }];

    expect(optimizeSameHourTies(rows, { startMin: 8 * 60, blockedIntervals: reminderBlock }).changed).toBe(false);
    const fallbackOrder = timeFallbackOrder(rows.slice(0, 2).concat(rows[3]), { ...rows[2], route_order: null }, {
      startMin: 8 * 60,
      blockedIntervals: reminderBlock,
    });
    expect(fallbackOrder).toEqual(['prev', 'short-far', 'med-near', 'next']);
  });

  test('identical window start only: never moves a 09:30 stop ahead of a 09:00 stop', () => {
    const rows = [
      makeStop('stop-prev', { windowStart: '07:00:00', routeOrder: 1, ...NORTH_PREV }),
      makeStop('stop-900', { windowStart: '09:00:00', routeOrder: 2, ...FAR_STOP }),
      makeStop('stop-930', { windowStart: '09:30:00', windowEnd: '10:30:00', routeOrder: 3, ...NEAR_STOP }),
      makeStop('stop-next', { windowStart: '11:00:00', routeOrder: 4, ...SOUTH_NEXT }),
    ];

    const res = optimizeSameHourTies(rows, { startMin: 7 * 60 });
    expect(res.changed).toBe(false);
    expect(res.orderedRows.map((r) => r.id)).toEqual(['stop-prev', 'stop-900', 'stop-930', 'stop-next']);
  });

  test('never moves en_route, on_site, or completed stops, while still anchoring from a completed previous stop', () => {
    const enRouteFirst = [
      makeStop('stop-prev', { windowStart: '07:00:00', status: 'completed', routeOrder: 1, ...NORTH_PREV }),
      makeStop('stop-far', { windowStart: '09:00:00', status: 'en_route', routeOrder: 2, ...FAR_STOP }),
      makeStop('stop-near', { windowStart: '09:00:00', status: 'confirmed', routeOrder: 3, ...NEAR_STOP }),
      makeStop('stop-next', { windowStart: '11:00:00', routeOrder: 4, ...SOUTH_NEXT }),
    ];
    expect(optimizeSameHourTies(enRouteFirst, { startMin: 7 * 60 }).changed).toBe(false);

    const completedPrev = [
      makeStop('stop-prev', { windowStart: '07:00:00', status: 'completed', routeOrder: 1, ...NORTH_PREV }),
      makeStop('stop-far', { windowStart: '09:00:00', status: 'pending', routeOrder: 2, ...FAR_STOP }),
      makeStop('stop-near', { windowStart: '09:00:00', status: 'confirmed', routeOrder: 3, ...NEAR_STOP }),
      makeStop('stop-next', { windowStart: '11:00:00', routeOrder: 4, ...SOUTH_NEXT }),
    ];
    const res = optimizeSameHourTies(completedPrev, { startMin: 7 * 60 });
    expect(res.changed).toBe(true);
    expect(res.orderedRows.map((r) => r.id)).toEqual(['stop-prev', 'stop-near', 'stop-far', 'stop-next']);
  });

  test('keeps visit_id and co-visit siblings fused as one physical unit when swapping', () => {
    const rows = [
      makeStop('stop-prev', { windowStart: '07:00:00', routeOrder: 1, ...NORTH_PREV }),
      makeStop('far-1', { windowStart: '09:00:00', windowEnd: '09:30:00', routeOrder: 2, customerId: 'c-far', visitId: 'v-far', duration: 30, ...FAR_STOP }),
      makeStop('far-2', { windowStart: '09:00:00', windowEnd: '09:30:00', routeOrder: 3, customerId: 'c-far', visitId: 'v-far', duration: 30, ...FAR_STOP }),
      makeStop('stop-near', { windowStart: '09:00:00', windowEnd: '09:35:00', routeOrder: 4, customerId: 'c-near', duration: 35, ...NEAR_STOP }),
      makeStop('stop-next', { windowStart: '11:00:00', routeOrder: 5, ...SOUTH_NEXT }),
    ];

    const res = optimizeSameHourTies(rows, { startMin: 7 * 60, requireNumberedGroup: true });
    expect(res.changed).toBe(true);
    expect(res.orderedRows.map((r) => r.id)).toEqual(['stop-prev', 'stop-near', 'far-1', 'far-2', 'stop-next']);
  });

  test('skips tie group when immediately previous OR immediately next stop has no coordinates', () => {
    const ungeoPrev = [
      makeStop('stop-prev', { windowStart: '07:00:00', routeOrder: 1, ...NORTH_PREV }),
      makeStop('ungeo-prev', { windowStart: '08:00:00', routeOrder: 2, lat: null, lng: null }),
      makeStop('stop-far', { windowStart: '09:00:00', routeOrder: 3, ...FAR_STOP }),
      makeStop('stop-near', { windowStart: '09:00:00', routeOrder: 4, ...NEAR_STOP }),
      makeStop('stop-next', { windowStart: '11:00:00', routeOrder: 5, ...SOUTH_NEXT }),
    ];
    expect(optimizeSameHourTies(ungeoPrev, { startMin: 7 * 60 }).changed).toBe(false);

    // Ungeocoded 12:00 stop directly after 09:00 tie group (even with a geocoded 13:00 stop later):
    // must skip instead of dropping the outbound leg to zero distance.
    const ungeoNext = [
      makeStop('stop-prev', { windowStart: '07:00:00', routeOrder: 1, ...NORTH_PREV }),
      makeStop('stop-far', { windowStart: '09:00:00', routeOrder: 2, ...FAR_STOP }),
      makeStop('stop-near', { windowStart: '09:00:00', routeOrder: 3, ...NEAR_STOP }),
      makeStop('ungeo-next', { windowStart: '12:00:00', routeOrder: 4, lat: null, lng: null }),
      makeStop('later-near', { windowStart: '13:00:00', routeOrder: 5, ...NEAR_STOP }),
    ];
    expect(optimizeSameHourTies(ungeoNext, { startMin: 7 * 60 }).changed).toBe(false);
  });

  test('timeFallbackOrder places newly inserted nearer stop first when arrival windows hold', () => {
    const existing = [
      makeStop('stop-prev', { windowStart: '07:00:00', windowEnd: '08:00:00', duration: 60, routeOrder: 1, ...NORTH_PREV }),
      makeStop('stop-far', { windowStart: '09:00:00', windowEnd: '10:00:00', duration: 60, routeOrder: 2, ...FAR_STOP }),
      makeStop('stop-next', { windowStart: '11:00:00', windowEnd: '12:00:00', duration: 60, routeOrder: 3, ...SOUTH_NEXT }),
    ];
    const nearStop = makeStop('stop-near', { windowStart: '09:00:00', windowEnd: '10:00:00', duration: 60, routeOrder: null, ...NEAR_STOP });

    const order = timeFallbackOrder([...existing, nearStop], nearStop);
    expect(order).toEqual(['stop-prev', 'stop-near', 'stop-far', 'stop-next']);
  });

  test('timeFallbackOrder respects completed/en_route floor and never puts new stop ahead of an en_route same-hour stop', () => {
    const existing = [
      makeStop('stop-prev', { windowStart: '07:00:00', status: 'completed', routeOrder: 1, ...NORTH_PREV }),
      makeStop('stop-far', { windowStart: '09:00:00', status: 'en_route', routeOrder: 2, ...FAR_STOP }),
      makeStop('stop-next', { windowStart: '11:00:00', routeOrder: 3, ...SOUTH_NEXT }),
    ];
    const nearStop = makeStop('stop-near', { windowStart: '09:00:00', routeOrder: null, ...NEAR_STOP });

    const order = timeFallbackOrder([...existing, nearStop], nearStop);
    expect(order).toEqual(['stop-prev', 'stop-far', 'stop-near', 'stop-next']);
  });

  test('reconcileSameHourTiesAfterLeave swaps ONLY flipped group slots in sorted id order, loads day blocks, and writes audit_log', async () => {
    mockDayRows = [
      makeStop('1-prev', { windowStart: '07:00:00', windowEnd: '08:00:00', duration: 60, routeOrder: 1, ...NORTH_PREV }),
      makeStop('2-far', { windowStart: '09:00:00', windowEnd: '10:00:00', duration: 60, routeOrder: 2, ...FAR_STOP }),
      makeStop('3-near', { windowStart: '09:00:00', windowEnd: '10:00:00', duration: 60, routeOrder: 3, ...NEAR_STOP }),
      makeStop('4-next', { windowStart: '11:00:00', windowEnd: '12:00:00', duration: 60, routeOrder: 4, ...SOUTH_NEXT }),
      makeStop('5-late-unnum', { windowStart: '14:00:00', windowEnd: '15:00:00', routeOrder: null, lat: 27.54, lng: -82.42 }),
    ];
    const { conn, updates } = fakeTrx();

    const res = await reconcileSameHourTiesAfterLeave(conn, {
      date: TODAY,
      technicianId: TECH_ID,
      reason: 'status_cancelled',
    });

    expect(res).not.toBeNull();
    expect(res.savedMiles).toBeGreaterThan(7.0);
    expect(loadDayBlocks).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      date: TODAY, technicianId: TECH_ID, includeScheduleBlocks: true, includeReminders: true, keepInvalid: true,
    }));
    expect(updates).toEqual([
      ['2-far', 3],
      ['3-near', 2],
    ]);
    expect(recordAuditEvent).toHaveBeenCalledTimes(1);
    expect(recordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'schedule.route_order_placed',
      resource_type: 'scheduled_service',
      metadata: expect.objectContaining({
        policy: 'same_hour_tie_proximity_2026_12_18',
        reason: 'status_cancelled',
        before_route_order: { '2-far': 2, '3-near': 3 },
        after_route_order: { '2-far': 3, '3-near': 2 },
      }),
    }));
  });

  test('reconcileSameHourTiesAfterLeave respects calendar blocks loaded from day-blocks and skips when a block makes swap late', async () => {
    mockDayRows = [
      makeStop('1-prev', { windowStart: '08:00:00', windowEnd: '08:45:00', duration: 45, routeOrder: 1, ...NORTH_PREV, isRecurring: false }),
      makeStop('2-short-far', { windowStart: '09:00:00', windowEnd: '09:15:00', duration: 15, routeOrder: 2, ...FAR_STOP, isRecurring: false }),
      makeStop('3-med-near', { windowStart: '09:00:00', windowEnd: '09:30:00', duration: 30, routeOrder: 3, ...NEAR_STOP, isRecurring: false }),
      makeStop('4-next', { windowStart: '13:00:00', windowEnd: '14:00:00', duration: 60, routeOrder: 4, ...SOUTH_NEXT }),
    ];
    mockDayBlocks = [{
      id: 'rem-1', source: 'calendar_reminder', technician_id: TECH_ID, date: TODAY,
      startMin: 9 * 60 + 5, endMin: 10 * 60 + 5, lat: null, lng: null,
    }];
    const { conn, updates } = fakeTrx();

    const res = await reconcileSameHourTiesAfterLeave(conn, { date: TODAY, technicianId: TECH_ID, reason: 'status_cancelled' });
    expect(res).toBeNull();
    expect(updates).toEqual([]);
  });

  test('reconcileSameHourTiesAfterStaffEdit reconciles the ORIGINAL technician on the ORIGINAL date when both tech and date change', async () => {
    mockDayRows = [
      makeStop('1-prev', { windowStart: '07:00:00', routeOrder: 1, ...NORTH_PREV }),
      makeStop('2-far', { windowStart: '09:00:00', routeOrder: 2, ...FAR_STOP }),
      makeStop('3-near', { windowStart: '09:00:00', routeOrder: 3, ...NEAR_STOP }),
      makeStop('4-next', { windowStart: '11:00:00', routeOrder: 4, ...SOUTH_NEXT }),
    ];
    const { conn, updates } = fakeTrx();

    const res = await reconcileSameHourTiesAfterStaffEdit(conn, {
      scheduleMoveForNotice: { date: TOMORROW, start: '10:00', previousDate: TODAY },
      assignmentNeedsChange: true,
      routeNumberTyped: false,
      commsPeek: { scheduled_date: TODAY, technician_id: TECH_ID },
    });

    expect(res).not.toBeNull();
    expect(res.technicianId).toBe(TECH_ID);
    expect(res.date).toBe(TODAY);
    expect(lockTechDays).toHaveBeenCalledWith(expect.anything(), [{ techId: TECH_ID, date: TODAY }], { wait: false });
    expect(lockTechDays).not.toHaveBeenCalledWith(expect.anything(), [{ techId: OTHER_TECH_ID, date: TODAY }], expect.anything());
    expect(updates).toEqual([['2-far', 3], ['3-near', 2]]);
  });

  test('reconcileSameHourTiesAfterLeave skips past days, >14d horizon, busy locks, invalid/failed blocks, and partially unnumbered groups', async () => {
    mockDayRows = [
      makeStop('stop-prev', { windowStart: '07:00:00', routeOrder: 1, ...NORTH_PREV }),
      makeStop('stop-far', { windowStart: '09:00:00', routeOrder: 2, ...FAR_STOP }),
      makeStop('stop-near', { windowStart: '09:00:00', routeOrder: 3, ...NEAR_STOP }),
      makeStop('stop-next', { windowStart: '11:00:00', routeOrder: 4, ...SOUTH_NEXT }),
    ];
    const { conn, updates } = fakeTrx();

    expect(await reconcileSameHourTiesAfterLeave(conn, { date: YESTERDAY, technicianId: TECH_ID })).toBeNull();
    expect(await reconcileSameHourTiesAfterLeave(conn, { date: FAR_DATE, technicianId: TECH_ID })).toBeNull();

    lockTechDays.mockResolvedValueOnce(false);
    expect(await reconcileSameHourTiesAfterLeave(conn, { date: TOMORROW, technicianId: TECH_ID })).toBeNull();

    loadDayBlocks.mockRejectedValueOnce(new Error('block query failed'));
    expect(await reconcileSameHourTiesAfterLeave(conn, { date: TODAY, technicianId: TECH_ID })).toBeNull();

    // Partially unnumbered tie group: must skip cleanly.
    mockDayRows[2].route_order = null;
    expect(await reconcileSameHourTiesAfterLeave(conn, { date: TODAY, technicianId: TECH_ID })).toBeNull();
    expect(updates).toEqual([]);
    expect(recordAuditEvent).not.toHaveBeenCalled();
  });
});
