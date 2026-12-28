const { arrivalsOf } = require('../services/scheduling/live-arrivals');
const { driveMin } = require('../services/auto-dispatch/geo');

const HOME = { lat: 27.44, lng: -82.43 };
const TRUCK = { lat: 27.48, lng: -82.45 };
const A = { lat: 27.52, lng: -82.45 };
const B = { lat: 27.40, lng: -82.50 };
const C = { lat: 27.30, lng: -82.40 };
const DATE = '2026-12-28';
const at = (hour, minute = 0) => hour * 60 + minute;
const et = (hour, minute = 0) => new Date(Date.UTC(2026, 11, 28, hour + 5, minute));

// Off, a visit's work is its booked hour.
const SAVED = process.env.GATE_SCHEDULING_CAPACITY;
beforeEach(() => { delete process.env.GATE_SCHEDULING_CAPACITY; });
afterAll(() => { if (SAVED !== undefined) process.env.GATE_SCHEDULING_CAPACITY = SAVED; });

const row = (id, start, pin, more = {}) => ({
  id, technician_id: 't1', customer_id: `c-${id}`, status: 'confirmed', window_start: start && `${start}:00`,
  window_end: start && `${String(Number(start.slice(0, 2)) + 1).padStart(2, '0')}:00:00`, service_type: 'Pest Control', ...pin, ...more,
});
const day = (nowMin, more) => ({ date: DATE, nowMin, departureMin: at(7, 30), home: HOME, position: { ...TRUCK, location_updated_at: et(9) }, blockedIntervals: [], ...more });
const byId = (stops) => Object.fromEntries(stops.map((stop) => [stop.job_id, stop]));

it('counts from the truck and the clock, one stop after the other', () => {
  const stops = arrivalsOf([row('a', '09:00', A, { status: 'en_route' }), row('b', '10:00', B)], day(at(9, 40)));
  const reached = at(9, 40) + driveMin(TRUCK, A);
  expect(stops).toEqual([
    { job_id: 'a', arrival_min: reached, late: false, leave_by: null, left: false },
    { job_id: 'b', arrival_min: reached + 60 + driveMin(A, B), late: false, leave_by: null, left: false },
  ]);
});

it('waits for the time a customer was given', () => {
  expect(arrivalsOf([row('a', '14:00', A)], day(at(9)))[0].arrival_min).toBe(at(14));
});

it('counts from the stop they are at once its work is done, and never from before now', () => {
  const rows = (arrived) => [row('a', '09:00', A, { status: 'on_site', arrived_at: arrived }), row('b', '09:00', B)];
  const working = arrivalsOf(rows(et(9, 10)), day(at(9, 30)));
  expect(working[0]).toEqual({ job_id: 'a', arrival_min: null, late: false, leave_by: null, left: false });
  expect(working[1].arrival_min).toBe(at(10, 10) + driveMin(A, B));
  expect(arrivalsOf(rows(et(8)), day(at(9, 30)))[1].arrival_min).toBe(at(9, 30) + driveMin(A, B));
});

it('late means that leaving now misses the 2-hour window: open work before a stop is not counted against it', () => {
  // On site until 12:50, then a drive past 1:00 to a stop promised 11:00 to 1:00.
  const rows = [row('a', '10:00', A, { status: 'on_site', arrived_at: et(11, 50) }), row('b', '11:00', B)];
  const drive = driveMin(A, B);
  const early = byId(arrivalsOf(rows, day(at(12)))).b;
  expect(early.arrival_min).toBeGreaterThan(at(13));
  expect(early.late).toBe(false);
  expect(byId(arrivalsOf(rows, day(at(13) - drive))).b.late).toBe(false);
  expect(byId(arrivalsOf(rows, day(at(13) - drive + 1))).b.late).toBe(true);
});

it('is not late where the day list says nothing: a stop they are driving to, and a drive that cannot be measured', () => {
  const late = (rows) => arrivalsOf(rows, day(at(11, 40))).map((stop) => stop.late);
  expect(late([row('a', '09:00', A)])).toEqual([true]);
  expect(late([row('a', '09:00', A, { status: 'en_route' })])).toEqual([false]);
  expect(late([row('a', '09:00', null)])).toEqual([false]);
  expect(late([row('a', '14:00', null), row('b', '09:00', B)])).toEqual([false, false]);
});

it('services done together at one stop are reached together, and are late together', () => {
  const together = { visit_id: 'v1', customer_id: 'c1' };
  const rows = [row('a', '11:00', A, together), row('b', '11:00', A, together)];
  const [a, b] = arrivalsOf(rows, day(at(12, 59)));
  expect(a.arrival_min).toBe(at(12, 59) + driveMin(TRUCK, A));
  expect(b.arrival_min).toBe(a.arrival_min);
  expect([a.late, b.late]).toEqual([true, true]);
});

it('puts the stop they are driving to first, and keeps the order of the route after it', () => {
  const rows = [row('a', '09:00', A), row('b', '11:00', B), row('c', '10:00', C, { status: 'en_route' })];
  const stops = arrivalsOf(rows, day(at(9, 30)));
  expect(stops.map((stop) => stop.job_id)).toEqual(['c', 'a', 'b']);
  expect(stops[1].arrival_min).toBeGreaterThan(stops[0].arrival_min);
});

it('before anyone set off the day begins at its departure time', () => {
  const [first] = arrivalsOf([row('a', '07:00', A)], day(at(5)));
  expect(first.arrival_min).toBe(at(7, 30) + driveMin(TRUCK, A));
});

it('without a position it counts from the last stop they finished, also when the position is older than that, else from home', () => {
  const next = row('n', '08:00', B);
  const done = (id, pin, when) => row(id, '08:00', pin, { status: 'completed', completed_at: when });
  const rows = [done('d1', C, et(9)), done('d2', A, et(10)), next];
  const reached = at(10, 30) + driveMin(A, B);
  expect(arrivalsOf(rows, day(at(10, 30), { position: undefined }))[0].arrival_min).toBe(reached);
  expect(arrivalsOf(rows, day(at(10, 30)))[0].arrival_min).toBe(reached);
  expect(arrivalsOf([next], day(at(10, 30), { position: undefined }))[0].arrival_min).toBe(at(10, 30) + driveMin(HOME, B));
});

it('says no time where it cannot know one: nothing booked, or a stop with no pin on the way', () => {
  const stops = byId(arrivalsOf([row('a', '09:00', A), row('any', null, B), row('nopin', '10:00', null), row('c', '11:00', C)], day(at(9))));
  expect(stops.a.arrival_min).toEqual(expect.any(Number));
  expect([stops.any, stops.nopin, stops.c].map((stop) => stop.arrival_min)).toEqual([null, null, null]);
});

it('says when they have to set off for their next stop, in the last half hour before that is too late', () => {
  // Promised 9 to 11.
  const by = at(11) - driveMin(TRUCK, A);
  const leave = (nowMin, more) => arrivalsOf([row('a', '09:00', A, more), row('b', '09:00', B)], day(nowMin)).map((stop) => [stop.leave_by, stop.late]);
  expect(leave(by - 31)[0]).toEqual([null, false]);
  expect(leave(by - 30)).toEqual([[by, false], [null, expect.any(Boolean)]]);
  expect(leave(by)[0]).toEqual([by, false]);
  expect(leave(by + 1)[0]).toEqual([null, true]);
  expect(leave(by, { status: 'en_route' })[0]).toEqual([null, false]);
});

it('a stop the truck left open is nobody\'s place: the rest counts from the truck', () => {
  const rows = [row('a', '09:00', A, { status: 'on_site', arrived_at: et(9) }), row('b', '10:00', B)];
  const [left, next] = arrivalsOf(rows, day(at(10), { left: new Set(['a']) }));
  expect(left).toEqual({ job_id: 'a', arrival_min: null, late: false, leave_by: null, left: true });
  expect(next.arrival_min).toBe(at(10) + driveMin(TRUCK, B));
});

it('every service of a stop the truck left was left with it, and a visit on its own was not', () => {
  const there = { status: 'on_site', arrived_at: et(9) };
  const rows = [row('a', '09:00', A, { ...there, visit_id: 'g' }), row('b', '09:00', A, { ...there, visit_id: 'g' }), row('c', '10:00', B)];
  const answer = arrivalsOf(rows, day(at(10), { left: new Set(['a']) }));
  expect(answer.map((stop) => stop.left)).toEqual([true, true, false]);
  expect(answer[2].arrival_min).toBe(at(10) + driveMin(TRUCK, B));
  const alone = [row('a', '09:00', A, there), row('b', '09:00', A, there)];
  expect(arrivalsOf(alone, day(at(10), { left: new Set(['a']) })).map((stop) => stop.left)).toEqual([true, false]);
});
