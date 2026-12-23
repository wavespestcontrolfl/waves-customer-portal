/**
 * The two doors of a staff-saved second phone, through PostgreSQL: the customer save that vouches for it, and the
 * phone webhook that links the call (owner 2026-12-22). Synthetic data only; every write is rolled back.
 * Skips without DATABASE_URL.
 */
const SKIP = !process.env.DATABASE_URL;

jest.setTimeout(60000);
let mockConn;
jest.mock('../models/db', () => {
  const proxy = (...args) => mockConn(...args);
  proxy.raw = (...args) => mockConn.raw(...args);
  proxy.transaction = (...args) => mockConn.transaction(...args);
  Object.defineProperty(proxy, 'fn', { get: () => mockConn.fn });
  Object.defineProperty(proxy, 'schema', { get: () => mockConn.schema });
  return proxy;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/conversations', () => ({ ...jest.requireActual('../services/conversations'), recordTouchpoint: jest.fn(async () => {}), syncVoiceMessageForCall: jest.fn(async () => null) }));
jest.mock('../services/twilio-call-status-alerts', () => ({ ...jest.requireActual('../services/twilio-call-status-alerts') }));
const STAFF = '00000000-0000-4000-8000-000000000001';
jest.mock('../middleware/admin-auth', () => ({
  ...jest.requireActual('../middleware/admin-auth'),
  adminAuthenticate: (req, _res, next) => { req.techRole = 'admin'; req.technicianId = '00000000-0000-4000-8000-000000000001'; next(); },
}));

const knex = require('knex');
const express = require('express');
const { randomUUID } = require('crypto');
const { isSecondPhoneLinked, secondPhoneSavedByStaff } = require('../services/call-second-phone');

// Not 941 numbers: other suites share this database and leave customers on random +1941555NNNN numbers.
const SECOND = '+12395550188';

(SKIP ? describe.skip : describe)('a second phone, saved and then called from (PostgreSQL)', () => {
  let database; let trx; let server; let base; let customerId;

  beforeAll(async () => {
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
    const app = express();
    app.use(express.json());
    app.use('/customers', require('../routes/admin-customers'));
    app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.message }));
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => { await new Promise((resolve) => server.close(resolve)); await database.destroy(); });
  beforeEach(async () => {
    trx = await database.transaction();
    mockConn = trx;
    customerId = randomUUID();
    await trx('customers').insert({ id: customerId, first_name: 'Morgan', last_name: 'Brooks', phone: '+12395550101', secondary_phone: SECOND, address_line1: '2401 Cedar Creek Ln', city: 'Bradenton', state: 'FL', zip: '34203', active: true });
  });
  afterEach(async () => { await trx.rollback(); });

  const row = () => trx('customers').where({ id: customerId }).first();
  const save = async (body) => {
    const res = await fetch(`${base}/customers/${customerId}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const ring = async () => {
    const CallSid = `CA${randomUUID().replaceAll('-', '')}`;
    const layer = require('../routes/twilio-voice-webhook').stack.find((l) => l.route?.path === '/call-status');
    const res = { status() { return this; }, sendStatus() { return this; }, send() { return this; }, type() { return this; } };
    // The route books its recording follow-up two minutes out; left running, it fires after this suite has ended.
    const wait = global.setTimeout;
    const timers = jest.spyOn(global, 'setTimeout').mockImplementation((fn, ms, ...args) => (ms === 2 * 60 * 1000 ? 0 : wait(fn, ms, ...args)));
    await layer.route.stack.at(-1).handle({ body: { CallSid, CallStatus: 'completed', CallDuration: '45', From: SECOND, To: '+12395550100', Direction: 'inbound' }, query: {}, headers: {} }, res);
    timers.mockRestore();
    return trx('call_log').where({ twilio_call_sid: CallSid }).first();
  };

  test('until staff save it, the number names nobody; the save alone, unchanged, is enough', async () => {
    expect(await ring()).toMatchObject({ customer_id: null });
    expect(await save({ secondaryPhone: SECOND })).toMatchObject({ status: 200 });
    expect((await row()).service_preferences.staff_saved_second_phone).toMatchObject({ phone_key: expect.any(String), by: STAFF });
    const call = await ring();
    expect(call).toMatchObject({ customer_id: customerId });
    expect(isSecondPhoneLinked(call)).toBe(true);
  });
  test('any other save does not vouch for it, and keeps what is there', async () => {
    expect(await save({ city: 'Bradenton', crmNotes: 'Gate on the left' })).toMatchObject({ status: 200 });
    expect(secondPhoneSavedByStaff(await row())).toBe(false);
    await save({ secondaryPhone: SECOND });
    await save({ firstName: 'Morgan' });
    expect(secondPhoneSavedByStaff(await row())).toBe(true);
  });
  test('it is stored the way every number is, a bad one is refused, and clearing it takes the trust away', async () => {
    expect(await save({ secondaryPhone: '(239) 555-0177' })).toMatchObject({ status: 200 });
    expect(await row()).toMatchObject({ secondary_phone: '+12395550177' });
    expect(secondPhoneSavedByStaff(await row())).toBe(true);
    for (const bad of ['555-0177', '141-555-0177', 12]) expect(await save({ secondaryPhone: bad })).toMatchObject({ status: 400, body: { field: 'secondaryPhone' } });
    expect(await save({ secondaryPhone: '' })).toMatchObject({ status: 200 });
    expect(await row()).toMatchObject({ secondary_phone: null });
    expect((await row()).service_preferences || {}).not.toHaveProperty('staff_saved_second_phone');
  });
  test('a typed country code is kept, so the number saved is the number typed', async () => {
    expect(await save({ secondaryPhone: '+65 6234 5678' })).toMatchObject({ status: 200 });
    expect(await row()).toMatchObject({ secondary_phone: '+6562345678' });
    expect(secondPhoneSavedByStaff(await row())).toBe(true);
    expect(await save({ secondaryPhone: '+1 (239) 555-0177' })).toMatchObject({ status: 200 });
    expect(await row()).toMatchObject({ secondary_phone: '+12395550177' });
  });
  test('the main phone still links as it always did, with no mark', async () => {
    await trx('customers').where({ id: customerId }).update({ phone: SECOND, secondary_phone: null });
    const call = await ring();
    expect(call).toMatchObject({ customer_id: customerId });
    expect(isSecondPhoneLinked(call)).toBe(false);
  });
});
