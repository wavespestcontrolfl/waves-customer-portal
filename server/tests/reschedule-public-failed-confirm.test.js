/**
 * POST /api/public/reschedule/:token when the Confirm fails (owner 2026-12-21, "do the page fix"): the customer's
 * answer, and the one ringing office alert. The route, the failed-confirm service and owner-alerts run for real; the
 * mover, the availability engine and the digest writer are mocked.
 */
const mockDb = jest.fn();
mockDb.raw = (sql) => sql;
jest.mock('../models/db', () => mockDb);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/weather-forecast', () => ({ getDailyRainOutlookBounded: jest.fn().mockResolvedValue(null) }));
const mockDeliver = jest.fn();
jest.mock('../services/ops-digest', () => ({
  ...jest.requireActual('../services/ops-digest'),
  deliverOpsDigest: (...args) => mockDeliver(...args),
}));

const { etDateString, addETDays } = require('../utils/datetime-et');
const VISIT_DATE = etDateString(addETDays(new Date(), 20));
const TARGET_DATE = etDateString(addETDays(new Date(), 10));
const mockSlots = ['09:00', '13:00'].map((start) => ({
  start_time: start, end_time: `${Number(start.slice(0, 2)) + 1}:00`.padStart(5, '0'), start_label: start, end_label: '', technician_id: 'tech-1',
}));
const mockBuildAvailability = jest.fn();
jest.mock('../routes/booking', () => ({
  _internals: {
    loadBookingConfig: jest.fn().mockResolvedValue({ advance_days_min: 1, advance_days_max: 14 }),
    resolveBookingCoords: jest.fn().mockResolvedValue({ lat: 27.4, lng: -82.4 }),
    buildBookingAvailability: (...args) => mockBuildAvailability(...args),
    normalizeBookingServiceKey: jest.fn(() => 'pest_control'),
    bookInsertionOffersLive: jest.fn(() => true),
  },
}));
const mockReschedule = jest.fn();
jest.mock('../services/rebooker', () => ({
  reschedule: (...args) => mockReschedule(...args),
  rescheduleSeries: jest.fn(),
}));

const express = require('express');
const logger = require('../services/logger');
const { errorHandler } = require('../middleware/errors');
const { FAILED_CONFIRM_MESSAGE } = require('../services/reschedule-failed-confirm');
const TOKEN = 'b'.repeat(64);
// The longest realistic name: a couple with a hyphenated last name.
const LONG_NAME = { cust_first_name: 'Christopher and Maximiliana', cust_last_name: 'Featherstonehaugh-Montgomery' };
let server;
let base;
let svc;
let client = 0;

beforeAll((done) => {
  const app = express();
  app.set('trust proxy', true); // each request below is its own client, so the page's rate limit never answers
  app.use(express.json());
  app.use('/api/public/reschedule', require('../routes/reschedule-public').requestBoxPreGuard); // as index.js mounts it
  app.use('/api/public/reschedule', require('../routes/reschedule-public'));
  app.use(errorHandler);
  server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; done(); });
});
afterAll((done) => { server.close(done); });

beforeEach(() => {
  jest.clearAllMocks();
  mockDeliver.mockResolvedValue({ ok: true, channel: 'in_app', id: 'row-1' });
  mockBuildAvailability.mockResolvedValue({ days: [{ date: TARGET_DATE, slots: mockSlots }], slots: mockSlots, nearby: [] });
  svc = {
    id: 'svc-1', customer_id: 'cust-1', status: 'confirmed', scheduled_date: VISIT_DATE, window_start: '08:00',
    window_end: '09:00', service_type: 'Pest Control', is_recurring: false, visit_id: null, customer_deleted_at: null,
    cust_first_name: 'Pat', cust_last_name: 'Sample', customer_active: true,
  };
  mockDb.mockImplementation(() => {
    const api = { leftJoin: () => api, where: () => api, orderBy: () => api, first: async () => svc };
    return api;
  });
});

async function confirm(startTime = '09:00') {
  client += 1;
  const res = await fetch(`${base}/api/public/reschedule/${TOKEN}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.0.0.${client}` },
    body: JSON.stringify({ date: TARGET_DATE, start_time: startTime }),
  });
  const body = await res.json();
  await new Promise((resolve) => { setImmediate(resolve); });
  return { status: res.status, body };
}
const refusal = (message, extra) => Object.assign(new Error(message), { statusCode: 409, isOperational: true, ...extra });

test('a plain error from the mover answers 500 with the body unchanged and rings one office alert', async () => {
  mockReschedule.mockRejectedValue(new Error('Service is not part of a recurring series'));
  const env = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  let answer;
  try { answer = await confirm(); } finally { process.env.NODE_ENV = env; }
  expect(answer).toEqual({ status: 500, body: { error: 'Internal server error' } });
  expect(mockDeliver).toHaveBeenCalledTimes(1);
  const digest = mockDeliver.mock.calls[0][0];
  expect(digest).toMatchObject({
    audience: 'owner',
    dedupeKey: `owner-alert:reschedule-failed:svc-1:${etDateString()}`,
    itemKeys: ['svc-1'],
    link: '/admin/customers?customerId=cust-1',
    metadata: { customerId: 'cust-1', ownerAlert: 'reschedule-failed', severity: 'needs-you', doneWhen: 'visit_moved' },
  });
  expect(digest.summary).toContain('Pat Sample');
  expect(digest.summary).toMatch(/check whether the visit moved/i);
  expect(digest.text).toContain('Pest Control');
  expect(digest.text).toMatch(/On file when they tapped: .* at 8:00 AM/);
  expect(digest.text).toMatch(/Latest time picked: .* at 9:00 AM/);
});

test('five tries in a day keep one key, and the row carries the latest time picked', async () => {
  mockReschedule.mockRejectedValue(new Error('boom'));
  for (const start of ['09:00', '09:00', '09:00', '09:00', '13:00']) await confirm(start);
  const digests = mockDeliver.mock.calls.map(([d]) => d);
  expect(digests).toHaveLength(5);
  expect(new Set(digests.map((d) => d.dedupeKey)).size).toBe(1);
  expect(digests.every((d) => d.refreshOnDedupe && d.itemKeys.length === 1)).toBe(true);
  expect(digests[4].text).toMatch(/Latest time picked: .* at 1:00 PM/);
});

test.each([
  ['SLOT_TAKEN', "That window conflicts with another job on the technician's route"],
  ['OFF_SEASON', 'This seasonal program runs February through October'],
  ['VISIT_CUSTOMER_MOVE_UNSUPPORTED', 'This appointment includes more than one service — please call or text us to move it'],
])('a refusal worded for the customer (%s) keeps its words and records no alert', async (code, message) => {
  mockReschedule.mockRejectedValue(refusal(message, { code }));
  expect(await confirm()).toEqual({ status: 409, body: { error: message, code } });
  expect(mockDeliver).not.toHaveBeenCalled();
});

test.each([
  ['no code', refusal('Cannot reschedule a skipped job')],
  ['a grouped-visit code', refusal('separate the services first', { code: 'VISIT_SERIES_MOVE_UNSUPPORTED' })],
  ['a grouped-visit 503', refusal('its reminder hold could not be secured', { code: 'VISIT_MOVE_HOLD_FAILED', statusCode: 503 })],
])('a refusal worded for staff (%s) answers the same status with the fixed words and records one alert', async (_label, err) => {
  mockReschedule.mockRejectedValue(err);
  expect(await confirm()).toEqual({ status: err.statusCode, body: { error: FAILED_CONFIRM_MESSAGE, code: err.code || null } });
  expect(mockDeliver).toHaveBeenCalledTimes(1);
});

test('the 503 from the move-limit list alerts the office', async () => {
  mockReschedule.mockRejectedValue(new Error('not reached'));
  mockBuildAvailability.mockRejectedValue(refusal('Scheduling is unavailable right now. Please try again in a moment.', { code: 'LIMIT_UNAVAILABLE', statusCode: 503 }));
  expect((await confirm()).status).toBe(503);
  expect(mockDeliver).toHaveBeenCalledTimes(1);
});

test('a failing or hanging alert changes nothing about the answer', async () => {
  mockReschedule.mockRejectedValue(refusal('Cannot reschedule a skipped job'));
  mockDeliver.mockRejectedValue(new Error('db down'));
  expect((await confirm()).body.error).toBe(FAILED_CONFIRM_MESSAGE);
  expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('reschedule-failed: write failed'));
  mockDeliver.mockReturnValue(new Promise(() => {}));
  expect((await confirm()).status).toBe(409);
});

test('a visit that was never loaded records no alert', async () => {
  mockDb.mockImplementation(() => { throw new Error('lookup down'); });
  expect((await confirm()).status).toBe(500);
  expect(mockDeliver).not.toHaveBeenCalled();
});

test('the longest realistic name fits the notification rule', async () => {
  Object.assign(svc, LONG_NAME);
  mockReschedule.mockRejectedValue(new Error('boom'));
  await confirm();
  const digest = mockDeliver.mock.calls[0][0];
  expect(digest.headline.length).toBeLessThanOrEqual(60);
  expect(digest.summary.length).toBeLessThanOrEqual(110);
  expect(digest.metadata.ruleViolations).toBeUndefined();
  expect(digest.text).toContain('Christopher and Maximiliana Featherstonehaugh-Montgomery');
});

describe('GET /:token rings the office when no list of times could be built', () => {
  const booking = require('../routes/booking')._internals;
  const open = async () => {
    client += 1;
    const res = await fetch(`${base}/api/public/reschedule/${TOKEN}`, {
      headers: { 'x-forwarded-for': `10.0.2.${client}`, 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1' },
    });
    return { status: res.status, body: await res.json() };
  };
  const stuck = () => mockDeliver.mock.calls.filter(([d]) => d.metadata.ownerAlert === 'booking-stuck');

  test.each([
    ['the visit has no map location', () => booking.resolveBookingCoords.mockResolvedValueOnce({ lat: null, lng: null })],
    ['the build fails', () => mockBuildAvailability.mockRejectedValueOnce(new Error('down'))],
  ])('%s', async (_label, arrange) => {
    arrange();
    const { status, body } = await open();
    expect(status).toBe(200);
    expect(body.availability).toBeNull();
    expect(stuck()).toHaveLength(1);
    expect(stuck()[0][0].text).toContain('could not load any open times');
  });

  test('an empty list, or a full one, stays quiet', async () => {
    mockBuildAvailability.mockResolvedValueOnce({ days: [], slots: [], nearby: [] });
    await open();
    await open();
    expect(stuck()).toHaveLength(0);
  });
});

describe('POST /:token/request ("None of these work", owner 2026-12-21)', () => {
  const ask = async (message) => {
    client += 1;
    const res = await fetch(`${base}/api/public/reschedule/${TOKEN}/request`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.0.1.${client}` }, body: JSON.stringify({ message }),
    });
    return { status: res.status, body: await res.json() };
  };
  afterEach(() => { delete process.env.GATE_RESCHEDULE_REQUEST_BOX; });
  beforeEach(() => {
    process.env.GATE_RESCHEDULE_REQUEST_BOX = 'true';
    const real = mockDb.getMockImplementation();
    mockDb.mockImplementation((table) => (table === 'notifications'
      ? { whereRaw: () => ({ count: async () => [{ count: '0' }] }) } : real(table)));
  });

  test('rings the office with the words and moves nothing', async () => {
    expect(await ask('  Can we skip January?  ')).toEqual({ status: 200, body: { success: true } });
    const digest = mockDeliver.mock.calls[0][0];
    expect(digest).toMatchObject({ audience: 'owner', metadata: { ownerAlert: 'reschedule-request' } });
    expect(digest.text).toContain('"Can we skip January?"');
    expect(mockReschedule).not.toHaveBeenCalled();
  });

  test('gate off: no route', async () => {
    delete process.env.GATE_RESCHEDULE_REQUEST_BOX;
    // One client, past every limiter's count: still 404, never 429, and its tries at moving the visit are untouched.
    const statuses = await Promise.all(Array.from({ length: 70 }, () => fetch(`${base}/api/public/reschedule/${TOKEN}/request`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.9.9' }, body: '{"message":"hello"}',
    }).then((r) => r.status)));
    expect(new Set(statuses)).toEqual(new Set([404]));
    expect(mockDeliver).not.toHaveBeenCalled();
  });

  test('refuses empty or long words, a finished visit, and says so when the alert fails', async () => {
    expect((await ask('   ')).status).toBe(400);
    expect((await ask('x'.repeat(501))).status).toBe(400);
    svc.status = 'completed';
    expect((await ask('hello')).status).toBe(409);
    expect(mockDeliver).not.toHaveBeenCalled();
    svc.status = 'confirmed';
    mockDeliver.mockResolvedValue({ ok: false, error: 'down' });
    expect((await ask('hello')).status).toBe(503);
  });
});
