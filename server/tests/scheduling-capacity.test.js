jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { evaluateArrivalPlacement, groupRouteStops } = require('../services/scheduling/arrival-route');
const { simulateArrivalRoute, effectiveWindowRange } = require('../services/route-reorder-window-fit');
const { assertAdminAppointmentWindow } = require('../services/scheduling/window-rules');

const date = '2027-01-15';
const now = new Date('2027-01-01T12:00:00Z');
const clock = minutes => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
// Capacity mechanics run on explicit durations: the fixture's service is one
// the owner planning-minutes table does not name (scheduling-planning-minutes
// .test.js covers the table; owner 2026-11-26 per-service table), so each row's
// duration stays the input.
const stop = (id, start, duration, extra = {}) => ({ id, scheduled_date: date, technician_id: 'tech',
  lat: 27.44, lng: -82.4, status: 'confirmed', window_start: clock(start), window_end: clock(start + duration),
  estimated_duration_minutes: duration, service_type: 'Wildlife Trapping Service', ...extra });
const travel = (minutes = 0) => ({ lookup: () => ({ minutes, source: 'google_traffic', reason: null }) });
const context = (rows = [], extra = {}) => ({ date, now, rows, prospective: true, target: stop('__candidate__', 960, 30), travel: travel(), ...extra });
const options = (start = 960, duration = 30) => ({ windowStart: clock(start), windowEnd: clock(start + duration), durationMinutes: duration });

beforeEach(() => { process.env.GATE_SCHEDULING_CAPACITY = 'true'; });
afterEach(() => { delete process.env.GATE_SCHEDULING_CAPACITY; });

test.each([15, 20, 30, 40, 90])('keeps a %i-minute allowance without rounding it into a larger block', duration => {
  const fit = evaluateArrivalPlacement(context(), options(600, duration));
  expect(fit.feasible).toBe(true);
  const arrival = fit.arrivals.find(row => row.id === '__candidate__');
  expect(arrival).toEqual({ id: '__candidate__', arrival: '10:00', departure: clock(600 + duration), drive: 0 });
});

test('the complete route may run past 18:00 (owner 2026-12-31) and finish exactly at 20:00, including its final return', () => {
  // Existing work and the drive hold the route until 17:40. The customer sees a 16–18
  // arrival promise; 120 minutes on site + the 20-minute return use the rest.
  const day = (workMinutes) => context([stop('existing', 840, workMinutes, { route_order: 1 })], { travel: travel(20) });
  const fit = evaluateArrivalPlacement(day(200), options(960, 120));
  expect(fit.feasible).toBe(true);
  expect(fit.finishMinute).toBe(1200);
  expect(fit.estimatedArrival).toBe('17:40');
  expect(evaluateArrivalPlacement(day(201), options(960, 120)).feasible).toBe(false);
});

test('explicit departure and return limits remain authoritative for capacity measurements', () => {
  const input = context([], { travel: travel(20) });
  expect(evaluateArrivalPlacement(input, { ...options(600, 30), departureMin: 480, returnByMin: 650 }))
    .toMatchObject({ feasible: true, returnMinuteBeforeBreaks: 650, finishMinute: 650 });
  expect(evaluateArrivalPlacement(input, { ...options(600, 30), returnByMin: 649 }))
    .toMatchObject({ feasible: false, reason: 'return_time' });
  expect(evaluateArrivalPlacement(input, { ...options(600, 30), departureMin: 721 }).feasible).toBe(false);
  expect(evaluateArrivalPlacement(input, { ...options(600, 30), dayEndMin: 649 }).feasible).toBe(false);
});

test.each([[420, 30], [960, 121]])('new arrival/work windows stay within 08–18: %j', (start, duration) => {
  expect(() => assertAdminAppointmentWindow({ windowStart: clock(start), durationMinutes: duration })).toThrow();
  expect(evaluateArrivalPlacement(context(), options(start, duration)).feasible).toBe(false);
});

// Codex r1 P1 on #4663: a 17:00 start used to be rejected here too — the
// admission check required 2 hours of headroom (start + SHIFT.arrivalMinutes
// <= SHIFT.endMinutes) on top of the job's own actual end, so even a
// 30-minute job at 1020 (17:00), ending comfortably at 1050 (17:30), failed.
// The customer picker's shared grid (scheduling/customer-windows.js) offers
// 17:00 on every surface, so capacity mode must admit it too — otherwise an
// offered 17:00 estimate/booking slot could not be reserved in capacity mode.
test('a 17:00 start that ends well before the 18:00 close is admitted (Codex r1 P1 on #4663)', () => {
  expect(() => assertAdminAppointmentWindow({ windowStart: clock(1020), durationMinutes: 30 })).not.toThrow();
  expect(evaluateArrivalPlacement(context(), options(1020, 30)).feasible).toBe(true);
  // A duration that would run past the 18:00 close is still rejected.
  expect(() => assertAdminAppointmentWindow({ windowStart: clock(1020), durationMinutes: 61 })).toThrow();
  expect(evaluateArrivalPlacement(context(), options(1020, 61)).feasible).toBe(false);
});

test('finds an insertion without changing the existing relative stop order', () => {
  const rows = [stop('early', 480, 60, { route_order: 1 }), stop('late', 720, 60, { route_order: 2 })];
  const input = context(rows);
  const before = JSON.stringify(input.rows);
  const fit = evaluateArrivalPlacement(input, options(600, 30));
  expect(fit.feasible).toBe(true);
  expect(fit.routeOrder).toEqual(['early', '__candidate__', 'late']);
  expect(evaluateArrivalPlacement(input, { ...options(600, 30), allowInsertion: false }).feasible).toBe(false);
  expect(JSON.stringify(input.rows)).toBe(before);
});

test('complete visits sum member work while sharing one arrival anchor', () => {
  const members = [stop('pest', 600, 30, { visit_id: 'visit', route_order: 1 }), stop('lawn', 600, 40, { visit_id: 'visit', route_order: 2, service_type: 'Lawn Dethatching Service' })];
  const grouped = groupRouteStops(members);
  expect(grouped).toHaveLength(1);
  expect(grouped[0].estimated_duration_minutes).toBe(70);
  expect(grouped[0].arrivalRange).toEqual({ startMin: 600, endMin: 720 });
  expect(groupRouteStops([members[0], { ...members[1], lat: 27.5 }])).toBeNull();
  expect(groupRouteStops([members[0], stop('between', 600, 30, { route_order: 1.5 }), members[1]])).toBeNull();
  const moving = members.map(member => ({ ...member, window_start: '16:00', window_end: '16:40' }));
  expect(evaluateArrivalPlacement(context([], { prospective: false, target: moving[0], grouped: true }), options(960, 90)).feasible).toBe(false);
});

test('existing blocked time interrupts work and travel', () => {
  const optimizer = { HQ: { lat: 27, lng: -82 }, haversine: () => 0, fallbackLegMetrics: () => ({ minutes: 0 }) };
  const result = simulateArrivalRoute(optimizer, effectiveWindowRange, [stop('job', 600, 40)], {
    blockedIntervals: [{ startMin: 615, endMin: 660 }], dayEndMin: 1080, includeReturnInFinish: true,
  });
  expect(result.arrivals[0]).toEqual({ id: 'job', arrivalMin: 660, departureMin: 700, driveMin: 0 });

});

test('unknown coordinates, active work and unassigned blockers cannot create capacity', () => {
  expect(evaluateArrivalPlacement(context([stop('missing', 540, 30, { lat: null })]), options()).feasible).toBe(false);
  expect(evaluateArrivalPlacement(context([stop('unassigned', 480, 600, { technician_id: null })]), options()).feasible).toBe(false);
  const live = context([stop('active', 480, 60, { status: 'on_site' })], { now: new Date('2027-01-15T14:00:00Z') });
  expect(evaluateArrivalPlacement(live, options()).reason).toBe('route_unverified');
});


test.each([540, 960])('capacity at 16:00 is independent of another technician booking at minute %i', start => {
  const input = context([stop('other-tech', start, 60, { technician_id: 'other' })]);
  expect(evaluateArrivalPlacement(input, options()).feasible).toBe(true);
  delete process.env.GATE_SCHEDULING_CAPACITY;
  expect(evaluateArrivalPlacement(input, options()).feasible).toBe(false);
});

test('capacity still rejects overlapping unassigned work and an overloaded selected technician', () => {
  expect(evaluateArrivalPlacement(context([stop('unassigned', 960, 60, { technician_id: null })]), options()).feasible).toBe(false);
  expect(evaluateArrivalPlacement(context([stop('own', 480, 720)]), options()).feasible).toBe(false);
});

test.each([null, 'other-tech'])('fixed allocations respect capacity ownership for technician %s', technician_id => {
  const rows = ['pest', 'lawn'].map(id => stop(id, 540, 40, {
    technician_id, customer_id: 'customer',
    reservation_service_mix: { version: 2, allocatedServiceIds: ['pest', 'lawn'] },
  }));
  const input = context(rows, { now: new Date('2027-01-15T15:00:00Z') });
  // Unassigned members block through their latest arrival plus work at 12:20; another technician has independent capacity.
  expect(evaluateArrivalPlacement(input, options(600)).feasible).toBe(technician_id != null);
  expect(evaluateArrivalPlacement({ ...input, now: new Date('2027-01-15T17:20:00Z') }, options(780)).feasible).toBe(true);
});

test('the return leg respects the full duration of a fixed allocation', () => {
  const rows = ['pest', 'lawn'].map(id => stop(id, 600, 40, {
    technician_id: null, customer_id: 'customer',
    reservation_service_mix: { version: 2, allocatedServiceIds: ['pest', 'lawn'] },
  }));
  const input = context(rows, {
    now: new Date('2027-01-01T12:00:00Z'),
    blocks: [{ start_time: '10:00', end_time: '10:40' }],
    travel: travel(20),
  });
  // Work ends at 10:00; the block delays the return to 10:40–11:00,
  // which still overlaps the fixed allocation lasting until 11:20.
  expect(evaluateArrivalPlacement(input, options(540, 60)).feasible).toBe(false);
  expect(evaluateArrivalPlacement({ ...input, rows: [] }, options(540, 60)).feasible).toBe(true);
});


test('legacy morning unassigned work stops blocking after its arrival range and work end', () => {
  const rows = [stop('legacy', 480, 30, { technician_id: null,
    window_start: null, window_end: null, time_window: 'morning' })];
  const morning = context(rows, { now: new Date('2027-01-15T15:00:00Z') });
  expect(evaluateArrivalPlacement(morning, options(600)).feasible).toBe(false);
  const afternoon = context(rows, { now: new Date('2027-01-15T18:00:00Z') });
  expect(evaluateArrivalPlacement(afternoon, options(960)).feasible).toBe(true);
  expect(evaluateArrivalPlacement(context(rows), { ...options(960), departureMin: 780 }).feasible).toBe(true);
  expect(evaluateArrivalPlacement(context([{ ...rows[0], time_window: 'unknown' }]),
    { ...options(960), departureMin: 780 }).feasible).toBe(false);
});


test('unassigned hourly windows retain their full arrival promise before afternoon capacity opens', () => {
  const rows = [stop('unassigned', 540, 60, { technician_id: null })];
  const input = context(rows, { now: new Date('2027-01-15T15:30:00Z') });
  expect(evaluateArrivalPlacement(input, options(660)).feasible).toBe(false);
  expect(evaluateArrivalPlacement({ ...input, now: new Date('2027-01-15T17:00:00Z') }, options(780)).feasible).toBe(true);
});
