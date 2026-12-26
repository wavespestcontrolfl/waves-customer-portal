// Real migrated PostgreSQL and the real status route, synthetic records, rolled back after every test. A technician cancels
// or skips a visit on their own route, or ends its plan, and decides on the late-cancel fee (owner 2026-12-26).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  db.transaction = (...args) => db.connection.transaction(...args);
  Object.defineProperty(db, 'schema', { get: () => db.connection.schema });
  Object.defineProperty(db, 'fn', { get: () => db.connection.fn });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockSend = jest.fn();
jest.mock('../services/twilio', () => new Proxy({}, { get: (_t, key) => (key === '__esModule' ? false : mockSend) }));
// The customer's text, the fee and the bell are asserted at the module that owns each.
const mockNotice = jest.fn().mockResolvedValue(undefined);
const mockSeriesNotice = jest.fn().mockResolvedValue(undefined);
jest.mock('../services/appointment-reminders', () => ({
  ...jest.requireActual('../services/appointment-reminders'),
  handleCancellation: (...a) => mockNotice(...a), handleSeriesCancellation: (...a) => mockSeriesNotice(...a),
}));
const mockFollowThrough = jest.fn().mockResolvedValue(undefined);
jest.mock('../services/visit-cancellation-followthrough', () => ({ runVisitCancellationFollowThrough: (...a) => mockFollowThrough(...a) }));
const mockBell = jest.fn().mockResolvedValue({ id: 'bell' });
jest.mock('../services/admin-alert-compose', () => ({ ...jest.requireActual('../services/admin-alert-compose'), raiseAdminAlert: (...a) => mockBell(...a) }));
let mockStaff;
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { Object.assign(req, { technician: mockStaff, technicianId: mockStaff.id, techRole: mockStaff.role }); next(); },
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (req, res, next) => (mockStaff.role === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
}));

const { randomUUID } = require('node:crypto');
const express = require('express');
const { addETDays, etDateString } = require('../utils/datetime-et');
const { composeAdminAlert } = jest.requireActual('../services/admin-alert-compose');

jest.setTimeout(90000);

postgres('a technician cancels a visit against migrated PostgreSQL', () => {
  const inDays = (days) => etDateString(addETDays(new Date(), days));
  let database;
  let trx;
  let server;
  let customerId;
  let other;

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL);
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Use a disposable local or CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 4 } });
    const app = express();
    app.use(express.json());
    app.use('/d', require('../routes/admin-dispatch'));
    app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  });
  beforeEach(async () => {
    process.env.GATE_TECH_CANCEL_VISITS = 'true';
    for (const mock of [mockNotice, mockSeriesNotice, mockFollowThrough, mockBell]) mock.mockClear();
    trx = await database.transaction();
    require('../models/db').connection = trx;
    other = await technician();
    mockStaff = await technician();
    customerId = randomUUID();
    await trx('customers').insert({ id: customerId, first_name: 'Synthetic', last_name: 'Canceler', email: `${customerId}@example.invalid`, phone: '+19415550124', city: 'Bradenton', zip: '34205' });
  });
  afterEach(async () => {
    delete process.env.GATE_TECH_CANCEL_VISITS;
    await new Promise((resolve) => { setTimeout(resolve, 300); }); // work the handler leaves running
    await trx.rollback();
  });
  afterAll(async () => { await new Promise((resolve) => { server.close(resolve); }); await database.destroy(); });

  async function technician() {
    const id = randomUUID();
    return (await trx('technicians').insert({ id, name: 'Synthetic Tech', email: `${id}@example.invalid`, role: 'technician', active: true, employment_status: 'active', field_dispatchable: true }).returning('*'))[0];
  }
  const visit = async (fields = {}) => (await trx('scheduled_services').insert({
    id: randomUUID(), customer_id: customerId, technician_id: mockStaff.id, scheduled_date: inDays(3), service_type: 'Pest Control', status: 'confirmed', ...fields,
  }).returning('*'))[0];
  // A plan whose first visit is this technician's and whose later ones are someone else's.
  async function plan() {
    const repeat = { is_recurring: true, recurring_pattern: 'quarterly', recurring_ongoing: true };
    const first = await visit(repeat);
    const later = [];
    for (const days of [93, 183]) later.push(await visit({ ...repeat, recurring_parent_id: first.id, technician_id: other.id, scheduled_date: inDays(days) }));
    return [first, ...later];
  }
  async function put(id, body) {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/d/${id}/status`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  }
  const statuses = async () => (await trx('scheduled_services').where({ customer_id: customerId }).orderBy('scheduled_date')).map((row) => row.status);
  const untouched = () => {
    for (const mock of [mockNotice, mockSeriesNotice, mockFollowThrough, mockBell]) expect(mock).not.toHaveBeenCalled();
  };
  // The bell as the admins get it: it must pass the alert rules, not only be asked for.
  function bell() {
    expect(mockBell).toHaveBeenCalledTimes(1);
    const [, alert, options] = mockBell.mock.calls[0];
    composeAdminAlert(alert);
    return { ...alert, detail: options.detail };
  }

  test.each([[true, 'Late-cancel fee: waived.'], [false, 'Late-cancel fee: not waived.']])('their own visit: the usual text, their fee choice (waive %s), and a bell', async (waive, line) => {
    const { id } = await visit();
    expect(await put(id, { status: 'cancelled', waiveCardHoldFee: waive })).toMatchObject({ status: 200, body: { success: true } });
    expect(await statuses()).toEqual(['cancelled']);
    expect(mockNotice).toHaveBeenCalledWith(id, expect.objectContaining({ sendNotification: true }));
    expect(mockFollowThrough).toHaveBeenCalledWith(expect.objectContaining({ targetIds: [id], waiveFee: waive }));
    expect(bell()).toMatchObject({ action: "check Synthetic Canceler's canceled visit", why: expect.stringMatching(/^Synthetic Tech canceled the .+ visit\.$/), detail: expect.stringContaining(line) });
  });

  test('a plan: every open visit on it is cancelled, whoever has it, and the plan stops', async () => {
    const [first] = await plan();
    expect(await put(first.id, { status: 'cancelled', scope: 'series', waiveCardHoldFee: true })).toMatchObject({ status: 200, body: { cancelledCount: 3 } });
    expect(await statuses()).toEqual(['cancelled', 'cancelled', 'cancelled']);
    expect(await trx('scheduled_services').where({ customer_id: customerId, recurring_ongoing: true })).toEqual([]);
    expect(mockSeriesNotice).toHaveBeenCalledTimes(1);
    expect(mockFollowThrough).toHaveBeenCalledWith(expect.objectContaining({ waiveFee: true }));
    expect(bell()).toMatchObject({ action: "check Synthetic Canceler's ended plan", why: 'Synthetic Tech ended the plan and canceled 3 visits.' });
  });

  test('a plan with money on it stays, and the technician is sent to the office', async () => {
    const [first, second] = await plan();
    await trx('scheduled_services').where({ id: second.id }).update({ prepaid_amount: 120 });
    expect(await put(first.id, { status: 'cancelled', scope: 'series' })).toMatchObject({ status: 409, body: { error: expect.stringContaining('Ask the office') } });
    expect(await statuses()).toEqual(['confirmed', 'confirmed', 'confirmed']);
    untouched();
  });

  test('a skip: no text, no fee, and a bell', async () => {
    const [first] = await plan();
    expect(await put(first.id, { status: 'skipped' })).toMatchObject({ status: 200 });
    expect(await statuses()).toEqual(['skipped', 'confirmed', 'confirmed']);
    expect(mockNotice).not.toHaveBeenCalled();
    expect(mockFollowThrough).not.toHaveBeenCalled();
    expect(bell()).toMatchObject({ action: "check Synthetic Canceler's skipped visit" });
  });

  test('sent again after it went through: no second bell', async () => {
    const { id } = await visit();
    await put(id, { status: 'cancelled' });
    expect((await put(id, { status: 'cancelled' })).status).toBe(200);
    expect(mockBell).toHaveBeenCalledTimes(1);
  });

  test('a failed bell does not fail the cancel', async () => {
    mockBell.mockRejectedValueOnce(new Error('down'));
    const { id } = await visit();
    expect((await put(id, { status: 'cancelled' })).status).toBe(200);
    expect(await statuses()).toEqual(['cancelled']);
  });

  test("someone else's visit, a no-show, or the switch off: refused, and nothing changes", async () => {
    const theirs = await visit({ technician_id: other.id });
    expect((await put(theirs.id, { status: 'cancelled' })).status).toBe(403);
    const [first] = await plan();
    expect((await put(first.id, { status: 'no_show' })).status).toBe(403);
    delete process.env.GATE_TECH_CANCEL_VISITS;
    for (const body of [{ status: 'cancelled' }, { status: 'cancelled', scope: 'series' }, { status: 'skipped' }]) expect((await put(first.id, body)).status).toBe(403);
    expect(new Set(await statuses())).toEqual(new Set(['confirmed']));
    untouched();
  });

  test('a visit handed to someone else before the plan cancel takes its locks is not cancelled', async () => {
    const { lostVisit } = require('../services/tech-cancel-visit');
    const moved = await visit({ technician_id: other.id });
    const req = { techRole: 'technician', technicianId: mockStaff.id };
    expect(await lostVisit(req, moved.id, trx)).toBe('This visit is no longer yours. Refresh the schedule.');
    expect(await lostVisit(req, (await visit()).id, trx)).toBeNull();
  });

  test("the office's cancel rings no bell", async () => {
    mockStaff = { ...mockStaff, role: 'admin' };
    const { id } = await visit();
    expect((await put(id, { status: 'cancelled' })).status).toBe(200);
    expect(mockBell).not.toHaveBeenCalled();
  });
});
