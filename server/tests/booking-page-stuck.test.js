// A customer stuck on a public booking page (owner 2026-12-21, "ok build"): one office alert, and no wrong answer.
// The /reservice route, its eligibility reads and the alert run for real; the engine and the digest writer are mocked.
// Synthetic data.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'stuck-test-secret';
process.env.GATE_RESERVICE_SELF_SERVE = 'true';
const mockDb = jest.fn();
mockDb.raw = (sql) => sql;
jest.mock('../models/db', () => mockDb);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('express-rate-limit', () => () => (_req, _res, next) => next());
const mockDeliver = jest.fn();
jest.mock('../services/ops-digest', () => ({ ...jest.requireActual('../services/ops-digest'), deliverOpsDigest: (...a) => mockDeliver(...a) }));
const mockAvailability = jest.fn();
const mockCreate = jest.fn();
jest.mock('../routes/booking', () => ({ _internals: {
  loadBookingConfig: async () => ({ advance_days_min: 1, advance_days_max: 14 }),
  customerBookingLocation: async () => ({ lat: 27.4, lng: -82.4 }),
  buildBookingAvailability: (...a) => mockAvailability(...a),
  bookInsertionOffersLive: () => false,
  funnelServiceLines: () => null,
  createSelfBooking: (...a) => mockCreate(...a),
} }));
jest.mock('../services/notification-triggers', () => ({ triggerNotification: jest.fn(async () => ({})) }));

const express = require('express');
const { errorHandler } = require('../middleware/errors');
const { etDateString, addETDays } = require('../utils/datetime-et');
const { rodentInspectionFeeApplies } = require('../services/estimate-consultation-offer');

const TOKEN = 'c'.repeat(64);
const DATE = etDateString(addETDays(new Date(), 5));
const DAYS = { days: [{ date: DATE, slots: [{ start_time: '09:00', end_time: '09:30', technician_id: 't1' }] }], slots: [], nearby: false };
let customer;
let properties;
let planRows;
let failTable;

// Applies the coverage scope the scheduler asks for (property_id), so a scoped read sees only that home's rows.
function chain(table) {
  let rows = table.startsWith('scheduled_services') ? planRows : table === 'customer_properties' ? properties
    : table === 'services' ? [{ id: 'sv-1', service_key: 'pest_re_service', name: 'Pest Control Re-Service', default_duration_minutes: 30 }] : [];
  let callbacks = false;
  const q = {};
  for (const m of ['leftJoin', 'whereNotIn', 'whereIn', 'whereNull', 'whereNotNull', 'whereRaw', 'orderBy', 'limit', 'select', 'join', 'forUpdate', 'orWhereRaw', 'orWhereIn']) q[m] = () => q;
  q.where = (k, v) => {
    if (typeof k === 'function') k.call(q, q);
    else if (k === 's.property_id') rows = rows.filter((r) => r.property_id === v);
    else if (/is_callback$/.test(k) && v === true) callbacks = true;
    return q;
  };
  q.orWhere = q.where;
  q.modify = (fn) => { fn(q); return q; };
  q.first = async () => (table === 'customers' ? customer : null);
  q.then = (ok, no) => (failTable && table.startsWith(failTable) && !callbacks
    ? Promise.reject(new Error('db down')) : Promise.resolve(callbacks ? [] : rows)).then(ok, no);
  return q;
}

let server;
let base;
beforeAll((done) => {
  const app = express();
  app.use(express.json());
  app.use('/r', require('../routes/reservice-public'));
  app.use(errorHandler);
  server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}/r/${TOKEN}`; done(); });
});
afterAll((done) => { server.close(done); });
beforeEach(() => {
  jest.clearAllMocks();
  mockDeliver.mockResolvedValue({ ok: true, channel: 'in_app', id: 'row' });
  mockAvailability.mockResolvedValue(DAYS);
  failTable = null;
  customer = { id: 'cust-1', first_name: 'Pat', last_name: 'Sample', active: true, address_line1: '100 Sample Way', latitude: 27.4, longitude: -82.4, reservice_token: TOKEN };
  properties = [{ id: 'home', is_primary: true, address_line1: '100 Sample Way' }];
  planRows = [{ property_id: 'home', service_type: 'Quarterly Pest Control Service', category: 'pest_control' }];
  mockDb.mockImplementation(chain);
});

const settle = async (res) => { const body = await res.json(); await new Promise((r) => { setTimeout(r, 20); }); return { status: res.status, body }; };
const open = async (ua = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1') => settle(await fetch(base, { headers: { 'user-agent': ua } }));
const confirm = async () => settle(await fetch(base, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ date: DATE, start_time: '09:00', lane: 'pest', details: 'Ants' }),
}));

test('a page with open times tells nobody', async () => {
  const { body } = await open();
  expect(body).toMatchObject({ state: 'bookable', availability: { days: DAYS.days } });
  expect(mockDeliver).not.toHaveBeenCalled();
});

test('a failed Confirm rings the office once a day, with the time picked', async () => {
  mockCreate.mockRejectedValue(new Error('boom'));
  expect((await confirm()).status).toBe(500);
  await confirm();
  const digests = mockDeliver.mock.calls.map(([d]) => d);
  expect(digests).toHaveLength(2);
  expect(new Set(digests.map((d) => d.dedupeKey)).size).toBe(1);
  expect(digests[0]).toMatchObject({ audience: 'owner', link: '/admin/customers?customerId=cust-1', metadata: { ownerAlert: 'booking-stuck' } });
  expect(digests[0].text).toMatch(/Pat Sample.*free re-service[\s\S]*Check the schedule first[\s\S]*Time picked: .* at 9:00 AM/);
});

test.each([
  ['the list throws', () => mockAvailability.mockRejectedValue(new Error('x')), /could not load any open times/],
  ['the list is empty', () => mockAvailability.mockResolvedValue({ days: [], slots: [] }), /no open times to offer/],
])('no times because %s rings the office; a link preview does not', async (_l, arrange, words) => {
  arrange();
  await open('facebookexternalhit/1.1');
  expect(mockDeliver).not.toHaveBeenCalled();
  await open();
  expect(mockDeliver).toHaveBeenCalledTimes(1);
  expect(mockDeliver.mock.calls[0][0].text).toMatch(words);
});

test('a failed plan lookup never reads as "no plan", and Confirm answers a failure', async () => {
  failTable = 'scheduled_services';
  expect((await open()).body).toMatchObject({ state: 'not_eligible', check_failed: true });
  expect(mockDeliver.mock.calls[0][0].text).toMatch(/could not check their plan/);
  expect((await confirm()).status).toBe(500);
  expect(mockCreate).not.toHaveBeenCalled();
});

test('a customer with no plan reads the plain not-eligible state and tells nobody', async () => {
  planRows = [];
  const { body } = await open();
  expect(body.state).toBe('not_eligible');
  expect(body).not.toHaveProperty('check_failed');
  expect(mockDeliver).not.toHaveBeenCalled();
});

describe('a plan at a second home', () => {
  beforeEach(() => {
    properties.push({ id: 'second', is_primary: false, address_line1: '900 Example Ave' });
    planRows[0].property_id = 'second';
  });
  test('goes to the office instead of booking the first home', async () => {
    expect((await open()).body).toMatchObject({ location_review_required: true, availability: null });
    expect(mockDeliver.mock.calls[0][0].text).toMatch(/covers a different address/);
    expect(await confirm()).toMatchObject({ status: 409, body: { code: 'LOCATION_REVIEW_REQUIRED' } });
    expect(mockCreate).not.toHaveBeenCalled();
  });
  test('a second row for the same street is the same home', async () => {
    properties[1].address_line1 = '100 Sample Way';
    expect((await open()).body.availability).not.toBeNull();
  });
  test('coverage at both homes books online', async () => {
    planRows.push({ ...planRows[0], property_id: 'home' });
    expect((await open()).body.availability).not.toBeNull();
  });
});

describe('the $75 rodent inspection rule (owner 2026-12-02)', () => {
  const conn = (row) => () => ({ where: () => ({ first: async () => row }) });
  const rodent = { result: { oneTime: { items: [{ service: 'rodent_trapping', name: 'Rodent Trapping', price: 395 }] } }, inputs: { svcRodentTrap: true } };
  const pest = { result: { recurring: { services: [{ service: 'pest_control', name: 'Pest Control', mo: 40 }] } } };
  const bait = { result: { recurring: { services: [{ service: 'rodent_bait', name: 'Rodent Bait Stations', mo: 49 }] } } };
  const WEB_SWEEP = { service: 'area_addon', addOnKey: 'web_sweep', name: 'Web Sweep', price: 99, priceAfterDiscount: 99 };
  const estimate = { id: 'e1', customer_id: 'cust-1' };
  test.each([
    ['rodent only, non-member', rodent, { active: true }, true],
    ['rodent only, member', rodent, { active: true, waveguard_tier: 'Gold' }, false],
    ['pest, non-member', pest, { active: true }, false],
    ['pest and rodent, non-member', { result: { ...pest.result, ...rodent.result } }, { active: true }, false],
    ['recurring rodent bait, non-member', bait, { active: true }, true],
    ['recurring rodent bait with a sold Web Sweep, non-member', { result: { ...bait.result, lineItems: [WEB_SWEEP] }, engineResult: { lineItems: [WEB_SWEEP] } }, { active: true }, false],
    ['unknown lines, non-member', {}, { active: true }, false],
  ])('%s', async (_l, data, row, applies) => {
    expect(await rodentInspectionFeeApplies(conn(row), estimate, data)).toBe(applies);
  });
});
