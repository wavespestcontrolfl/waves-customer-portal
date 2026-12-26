// Real migrated PostgreSQL and the real move routes, synthetic records, rolled back after every test. A technician moves
// a recurring visit on their own route and its later visits move with it (owner 2026-12-26).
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
// The bell is asserted at the module that owns it.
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

const GATES = ['GATE_TECH_MOVE_SERIES', 'GATE_ADMIN_COLLECTIVE_MOVE', 'GATE_COLLECTIVE_SERIES_ANCHOR'];
jest.setTimeout(90000);

postgres('a technician moves a plan against migrated PostgreSQL', () => {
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
    for (const gate of GATES) process.env[gate] = 'true';
    mockBell.mockClear();
    trx = await database.transaction();
    require('../models/db').connection = trx;
    other = await technician();
    mockStaff = await technician();
    customerId = randomUUID();
    await trx('customers').insert({ id: customerId, first_name: 'Synthetic', last_name: 'Mover', email: `${customerId}@example.invalid`, phone: '+19415550124', city: 'Bradenton', zip: '34205' });
  });
  afterEach(async () => {
    for (const gate of GATES) delete process.env[gate];
    await new Promise((resolve) => { setTimeout(resolve, 300); }); // work the handler leaves running
    await trx.rollback();
  });
  afterAll(async () => { await new Promise((resolve) => { server.close(resolve); }); await database.destroy(); });

  async function technician() {
    const id = randomUUID();
    return (await trx('technicians').insert({ id, name: 'Synthetic Tech', email: `${id}@example.invalid`, role: 'technician', active: true, employment_status: 'active', field_dispatchable: true, can_move_visits: true }).returning('*'))[0];
  }
  const visit = async (fields = {}) => (await trx('scheduled_services').insert({
    id: randomUUID(), customer_id: customerId, technician_id: mockStaff.id, scheduled_date: inDays(3), service_type: 'Pest Control', status: 'confirmed', window_start: '09:00', window_end: '10:00', estimated_duration_minutes: 60, ...fields,
  }).returning('*'))[0];
  // A plan whose first visit is this technician's and whose later ones are someone else's.
  async function plan() {
    const repeat = { is_recurring: true, recurring_pattern: 'quarterly', recurring_ongoing: true };
    const first = await visit(repeat);
    const later = [];
    for (const days of [93, 183]) later.push(await visit({ ...repeat, recurring_parent_id: first.id, technician_id: other.id, scheduled_date: inDays(days) }));
    return [first, ...later];
  }
  async function call(method, path, body) {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/d/${path}`, {
      method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify({ notifyCustomer: false, ...body }) } : {}),
    });
    return { status: res.status, body: await res.json() };
  }
  const reschedule = (id, body) => call('POST', `${id}/reschedule`, { newWindow: { start: '09:00', end: '10:00' }, ...body });
  const days = async () => (await trx('scheduled_services').where({ customer_id: customerId }).orderBy('scheduled_date')).map((row) => String(row.scheduled_date instanceof Date ? row.scheduled_date.toISOString() : row.scheduled_date).slice(0, 10));
  const before = [inDays(3), inDays(93), inDays(183)];
  async function expectPlanMoved() {
    expect((await days())[0]).toBe(inDays(5));
    // The later dates follow the plan's own weekday rule, so what is checked is that all three visits were in the move.
    expect(await trx('series_moves').where({ customer_id: customerId })).toMatchObject([{ status: 'committed', movable_count: 3 }]);
  }
  async function expectNothingMoved() {
    expect(await days()).toEqual(before);
    expect(mockBell).not.toHaveBeenCalled();
  }
  function expectBell() {
    expect(mockBell).toHaveBeenCalledTimes(1);
    const [, alert, { dedupeKey }] = mockBell.mock.calls[0];
    expect(dedupeKey).toMatch(/^tech-move-series:[0-9a-f-]{36}$/); // one bell for each saved move
    composeAdminAlert(alert); // it must pass the alert rules, not only be asked for
    expect(alert).toMatchObject({ action: "check Synthetic Mover's moved plan", why: expect.stringMatching(/^Synthetic Tech moved the .+ visit to .+, and the later visits with it\.$/) });
  }

  test('Reschedule: they are shown how many visits move, and on their yes the whole plan moves, whoever has the later visits', async () => {
    const [first] = await plan();
    const asked = await reschedule(first.id, { newDate: inDays(5) });
    expect(asked).toMatchObject({ status: 409, body: { code: 'COLLECTIVE_MOVE_ACK_REQUIRED', preview: { movableCount: 3 } } });
    await expectNothingMoved();
    expect(await reschedule(first.id, { newDate: inDays(5), seriesAck: true, seriesAckIds: asked.body.preview.occurrenceIds })).toMatchObject({ status: 200, body: { occurrencesRescheduled: 3 } });
    await expectPlanMoved();
    expectBell();
  });

  test('the whole series asked for outright moves the same way', async () => {
    const [first] = await plan();
    expect((await reschedule(first.id, { newDate: inDays(5), scope: 'series' })).status).toBe(200);
    await expectPlanMoved();
    expectBell();
  });

  test("Quick Move on today's visit: other days are offered, and the plan moves", async () => {
    const [first] = await plan();
    await trx('scheduled_services').where({ id: first.id }).update({ scheduled_date: inDays(0) });
    expect((await call('GET', `${first.id}/rain-out-options`)).body).not.toHaveProperty('sameDayOnly');
    const moved = await call('POST', `${first.id}/rain-out`, { reasonCode: 'weather_rain', target: { date: inDays(5), window: { start: '09:00', end: '10:00' } } });
    expect(moved).toMatchObject({ status: 200, body: { movedCount: 1 } });
    await expectPlanMoved();
    expectBell();
  });

  test('a failed bell does not fail the move', async () => {
    mockBell.mockRejectedValueOnce(new Error('down'));
    const [first] = await plan();
    expect((await reschedule(first.id, { newDate: inDays(5), scope: 'series' })).status).toBe(200);
    await expectPlanMoved();
  });

  test("the switch off, a technician who may not move visits, or someone else's visit: refused, and nothing moves", async () => {
    const [first, second] = await plan();
    const refused = async () => { for (const scope of ['series', 'this_only']) expect((await reschedule(first.id, { newDate: inDays(5), scope })).status).toBe(403); };
    expect((await reschedule(second.id, { newDate: inDays(95), scope: 'series' })).status).toBe(403);
    delete process.env.GATE_TECH_MOVE_SERIES;
    await refused();
    process.env.GATE_TECH_MOVE_SERIES = 'true';
    await trx('technicians').where({ id: mockStaff.id }).update({ can_move_visits: false });
    await refused();
    await expectNothingMoved();
  });

  test('handed to someone else after the check: the move finds it under its locks and refuses', async () => {
    const [first] = await plan();
    await trx('scheduled_services').where({ id: first.id }).update({ technician_id: other.id });
    const fence = require('../services/tech-move-series').seriesFence({ techRole: 'technician', technicianId: mockStaff.id }, null);
    await expect(require('../services/rebooker').rescheduleSeries(first.id, inDays(5), {}, 'admin', 'admin', { overlapAdvisory: true, adminWindowRules: true, ...fence })).rejects.toMatchObject({ code: 'SLOT_TAKEN' });
    await expectNothingMoved();
  });

  test("the office's move rings no bell", async () => {
    mockStaff = { ...mockStaff, role: 'admin' };
    const [first] = await plan();
    expect((await reschedule(first.id, { newDate: inDays(5), scope: 'series' })).status).toBe(200);
    expect(mockBell).not.toHaveBeenCalled();
  });
});
