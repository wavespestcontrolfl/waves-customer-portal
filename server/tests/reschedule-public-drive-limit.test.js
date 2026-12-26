/**
 * The 30-minute drive limit on the public reschedule page (owner 2026-12-26,
 * services/scheduling/customer-drive-limit.js): a recurring customer's list
 * hides a time that adds more than 30 drive minutes to a day that has visits,
 * while at least 3 closer days stay open. GET, the search and the SLOT_TAKEN
 * refresh follow it; Confirm's own check does not.
 *
 * The page routes run for real over the real day-list row shape
 * (routes/booking.js toDayBucketSlot facts); only the finder is mocked.
 */
const mockDb = jest.fn();
mockDb.raw = (sql) => sql;
jest.mock('../models/db', () => mockDb);
jest.mock('../services/weather-forecast', () => ({ getDailyRainOutlookBounded: jest.fn().mockResolvedValue(null) }));
jest.mock('../services/customer-page-views', () => ({ recordPageView: jest.fn() }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/booking-page-alert', () => ({ alertStuck: jest.fn() }));

const mockWhen = jest.fn();
jest.mock('../services/scheduling/parse-when', () => ({
  ...jest.requireActual('../services/scheduling/parse-when'),
  parseWhen: (...args) => mockWhen(...args),
}));
const mockReschedule = jest.fn();
jest.mock('../services/rebooker', () => {
  const actual = jest.requireActual('../services/rebooker');
  actual.reschedule = (...args) => mockReschedule(...args);
  actual.rescheduleSeries = (...args) => mockReschedule(...args);
  return actual;
});
const mockBuild = jest.fn();
jest.mock('../routes/booking', () => ({
  _internals: {
    loadBookingConfig: jest.fn().mockResolvedValue({ advance_days_min: 1, advance_days_max: 14 }),
    resolveBookingCoords: jest.fn().mockResolvedValue({ lat: 27.4, lng: -82.4 }),
    buildBookingAvailability: (...args) => mockBuild(...args),
    normalizeBookingServiceKey: jest.fn(() => ''),
    bookInsertionOffersLive: jest.fn(() => false),
  },
}));

const express = require('express');
const { etDateString, addETDays } = require('../utils/datetime-et');
const { ROUTE_FACTS, DRIVE_KNOWN, routeFacts, MAX_ADDED_DRIVE_MINUTES, MIN_CLOSER_DAYS } = require('../services/scheduling/customer-drive-limit');
const { resolveBookingCoords } = require('../routes/booking')._internals;
const reschedulePublicRouter = require('../routes/reschedule-public');

const day = (n) => etDateString(addETDays(new Date(), n));
const VISIT = day(10);
const FAR = day(3);
const TOKEN = 'a'.repeat(64);

// One offered time as the finder's day list carries it.
const time = (start, detour, { stops = 1, rain = 0, known = true } = {}) => ({
  start_time: start, end_time: `${String(Number(start.slice(0, 2)) + 1).padStart(2, '0')}:00`, detour_minutes: detour,
  technician_id: 'tech-1', nearby: detour <= 15,
  [ROUTE_FACTS]: routeFacts({ stops_that_day: stops, rain_tier: rain, [DRIVE_KNOWN]: known }),
});

// The visit this rule came from: 61 minutes on a busy day, with close days open later.
const joey = (closeDays = 3) => ({
  [FAR]: [time('16:00', 61)],
  ...Object.fromEntries([5, 6, 7, 8].slice(0, closeDays).map((n) => [day(n), [time('09:00', 12)]])),
});

let calendar;
let svc;
// What buildBookingAvailability returns for the asked range: every day and time in it, one best time per day.
function finder({ rangeFrom, rangeTo }) {
  const days = Object.entries(calendar).filter(([d]) => d >= rangeFrom && d <= rangeTo).sort(([a], [b]) => a.localeCompare(b))
    .map(([date, slots]) => ({ date, fullDate: date, nearby: slots.some((s) => s.nearby), slots }));
  return { days, slots: days.map((d) => ({ date: d.date, ...d.slots[0] })), nearby: days.some((d) => d.nearby) };
}

let server;
let base;
let client = 0;
beforeAll((done) => {
  const app = express();
  app.set('trust proxy', true);
  app.use(express.json());
  app.use('/api/public/reschedule', reschedulePublicRouter);
  server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}/api/public/reschedule/${TOKEN}`; done(); });
});
afterAll((done) => { server.close(done); });

beforeEach(() => {
  jest.clearAllMocks();
  calendar = joey();
  svc = {
    id: 'svc-1', customer_id: 'cust-1', status: 'confirmed', scheduled_date: VISIT, window_start: '09:00', window_end: '10:00',
    service_type: 'Quarterly Pest Control Service', estimated_duration_minutes: 60, is_recurring: true, recurring_parent_id: 'plan-1',
    recurring_pattern: 'quarterly', visit_id: null, customer_deleted_at: null, customer_active: true, cust_first_name: 'Pat',
    latitude: '27.4', longitude: '-82.4', customer_pick_by: null, last_auto_dispatch_at: null,
  };
  mockBuild.mockImplementation(async (args) => finder(args));
  mockDb.mockImplementation(() => {
    const api = { leftJoin: () => api, where: () => api, orderBy: () => api, select: async () => [], first: async () => svc };
    return api;
  });
});

async function call(path = '', body = null) {
  client += 1;
  const res = await fetch(`${base}${path}`, {
    headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.0.1.${client}` },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json() };
}
const search = (from, to = from, timeOfDay = 'any') => {
  mockWhen.mockResolvedValue({ dateFrom: from, dateTo: to, timeOfDay, understood: true });
  return call('/find-slots', { query: 'that day' });
};
const offered = ({ body }) => (body.availability.days).flatMap((d) => d.slots.map((s) => `${d.date} ${s.start_time}`));
const best = ({ body }) => body.availability.slots.map((s) => `${s.date} ${s.start_time}`);

test('the numbers the owner approved', () => {
  expect([MAX_ADDED_DRIVE_MINUTES, MIN_CLOSER_DAYS]).toEqual([30, 3]);
});

describe('GET', () => {
  test('a 61-minute time on a busy day is hidden, in the day list and the best times, while 3 closer days are open', async () => {
    const page = await call();
    expect(offered(page)).toEqual([5, 6, 7].map((n) => `${day(n)} 09:00`));
    expect(best(page)).toEqual([5, 6, 7].map((n) => `${day(n)} 09:00`));
  });

  test('with only 2 closer days it shows', async () => {
    calendar = joey(2);
    expect(offered(await call())).toContain(`${FAR} 16:00`);
  });

  test('exactly 30 minutes shows, and a day keeps its closer times when a far one goes', async () => {
    calendar[FAR] = [time('09:00', 30), time('16:00', 31)];
    const page = await call();
    expect(offered(page)).toContain(`${FAR} 09:00`);
    expect(offered(page)).not.toContain(`${FAR} 16:00`);
  });

  test('a day with no visits yet shows whatever its drive, and does not count as a closer day', async () => {
    calendar = joey(2);
    calendar[day(9)] = [time('09:00', 61, { stops: 0 }), time('10:00', 5, { stops: 0 })];
    expect(offered(await call())).toEqual(expect.arrayContaining([`${FAR} 16:00`, `${day(9)} 09:00`]));
    calendar[day(8)] = [time('09:00', 12)];
    const page = offered(await call());
    expect(page).not.toContain(`${FAR} 16:00`);
    expect(page).toContain(`${day(9)} 09:00`);
  });

  test('a day whose close times are all forecast wet is not a closer day', async () => {
    calendar[day(7)] = [time('09:00', 12, { rain: 2 })];
    expect(offered(await call())).toContain(`${FAR} 16:00`);
    calendar[day(7)] = [time('09:00', 12, { rain: 2 }), time('13:00', 12)];
    expect(offered(await call())).not.toContain(`${FAR} 16:00`);
  });

  test('a drive that cannot be measured is not hidden and does not make a closer day', async () => {
    calendar[day(7)] = [time('09:00', 0, { known: false })];
    expect(offered(await call())).toContain(`${FAR} 16:00`);
    calendar = { ...joey(), [FAR]: [time('16:00', 61, { known: false })] };
    expect(offered(await call())).toContain(`${FAR} 16:00`);
  });

  test('a plan extra visit follows it too', async () => {
    svc.is_recurring = false;
    expect(offered(await call())).not.toContain(`${FAR} 16:00`);
  });

  test.each([
    ['a one-time visit', () => ({ is_recurring: false, recurring_parent_id: null })],
    ['a free callback on a plan', () => ({ is_callback: true })],
    ['an included follow-up on a plan', () => ({ is_recurring: false, followup_included: true })],
    ['a missed visit', () => ({ status: 'pending', scheduled_date: day(-2) })],
    ['a visit waiting for the customer to pick', () => ({ status: 'pending', window_start: null, window_end: null, customer_pick_by: new Date('2099-11-05T01:00:00Z') })],
  ])('%s keeps every time', async (_label, overrides) => {
    Object.assign(svc, overrides());
    const page = await call();
    expect(page.body.state).toBe('reschedulable');
    expect(offered(page)).toContain(`${FAR} 16:00`);
  });

  test('nothing about the route is sent to the browser', async () => {
    calendar = joey(2);
    expect(JSON.stringify((await call()).body)).not.toMatch(/measured|routeFacts|stops_that_day|"wet"/);
  });
});

describe('the search', () => {
  test('asking for the hidden day returns the closer days in its place, and says so', async () => {
    const found = await search(FAR);
    expect(offered(found)).toEqual([5, 6, 7].map((n) => `${day(n)} 09:00`));
    expect(found.body.summary).toBe("We don't have a route near you then. Here are the open times that work.");
  });

  test('a range with near and far times returns the near ones only', async () => {
    const found = await search(FAR, day(5));
    expect(offered(found)).toEqual([`${day(5)} 09:00`]);
    expect(found.body.summary).toMatch(/^Here is 1 open time/);
  });

  test('with too few closer days in the whole range the far time is found', async () => {
    calendar = joey(2);
    expect(offered(await search(FAR))).toEqual([`${FAR} 16:00`]);
  });

  test('the whole range is built only when the search found a far time', async () => {
    await search(day(5));
    expect(mockBuild).toHaveBeenCalledTimes(1);
    mockBuild.mockClear();
    await search(FAR);
    expect(mockBuild).toHaveBeenCalledTimes(2);
  });

  test('a visit with no map pin is looked up once for both builds (each lookup is billed)', async () => {
    Object.assign(svc, { latitude: null, longitude: null, address_line1: '1 Sample St', city: 'Sarasota', state: 'FL', zip: '34236' });
    expect(offered(await search(FAR))).not.toContain(`${FAR} 16:00`);
    expect(mockBuild.mock.calls.map(([a]) => [a.lat, a.lng])).toEqual([[27.4, -82.4], [27.4, -82.4]]);
    expect(resolveBookingCoords).toHaveBeenCalledTimes(1);
  });

  test('a failed whole-range build keeps the search answer', async () => {
    mockBuild.mockImplementationOnce(async (args) => finder(args)).mockRejectedValueOnce(new Error('router down'));
    expect(offered(await search(FAR))).toEqual([`${FAR} 16:00`]);
  });
});

describe('with the late-move limit (GATE_RESCHEDULE_MOVE_LIMITS)', () => {
  beforeEach(() => { process.env.GATE_RESCHEDULE_MOVE_LIMITS = 'true'; });
  afterEach(() => { delete process.env.GATE_RESCHEDULE_MOVE_LIMITS; });

  test('closer days past the late-move limit do not count, so the two never empty the list', async () => {
    // Monthly: 7 days past the due date. 3 times before it, one closer day; the other closer days are past it.
    Object.assign(svc, { scheduled_date: day(2), recurring_pattern: 'monthly' });
    calendar = {
      [FAR]: [time('10:00', 61), time('16:00', 61)], [day(5)]: [time('09:00', 12)],
      ...Object.fromEntries([11, 12, 13].map((n) => [day(n), [time('09:00', 12)]])),
    };
    const kept = [`${FAR} 10:00`, `${FAR} 16:00`, `${day(5)} 09:00`];
    const page = await call();
    expect(page.body.moveLimit.laterByOffice).toBe(true);
    expect(offered(page)).toEqual(kept);
    expect(offered(await search(FAR))).toEqual(kept.slice(0, 2));
  });

  test('"nothing open soon" is read off the times left', async () => {
    calendar = { [FAR]: [time('16:00', 61)], ...Object.fromEntries([9, 10, 11].map((n) => [day(n), [time('09:00', 12)]])) };
    expect((await call()).body.moveLimit.noTimeSoon).toBe(true);
    // The search answers it too, read off the same whole range.
    expect((await search(FAR)).body.moveLimit.noTimeSoon).toBe(true);
    calendar[day(4)] = [time('09:00', 12)];
    expect((await call()).body.moveLimit.noTimeSoon).toBe(false);
    expect((await search(FAR)).body.moveLimit.noTimeSoon).toBe(false);
  });
});

describe('Confirm', () => {
  test('still books a hidden time that was on the customer\'s screen', async () => {
    svc.scheduled_date = day(4); // a one-day move: this visit only
    mockReschedule.mockRejectedValue(Object.assign(new Error('reached the mover'), { statusCode: 409, isOperational: true, code: 'OFF_SEASON' }));
    const { body } = await call('', { date: FAR, start_time: '16:00', disclosed_collective: false, disclosed_current_date: day(4) });
    expect(mockReschedule).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mockReschedule.mock.calls[0])).toContain('16:00');
    expect(body.code).toBe('OFF_SEASON');
  });

  test('the fresh list after a taken time follows the limit', async () => {
    const taken = await call('', { date: FAR, start_time: '11:00' });
    expect(taken.body.code).toBe('SLOT_TAKEN');
    expect(offered(taken)).toEqual([5, 6, 7].map((n) => `${day(n)} 09:00`));
  });
});
