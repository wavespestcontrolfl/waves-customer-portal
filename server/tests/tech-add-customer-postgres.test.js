// Real migrated PostgreSQL, synthetic records, rolled back after every test. A technician adds a customer through the real route,
// sees them before any visit is booked, and books the first visit (services/tech-add-customer.js).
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
let mockStaff;
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { Object.assign(req, { technician: mockStaff, technicianId: mockStaff.id, techRole: mockStaff.role }); next(); },
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
}));
// Nothing may reach a customer or a paid service from a test.
jest.mock('../services/messaging/send-customer-message', () => Object.assign(jest.requireActual('../services/messaging/send-customer-message'), { sendCustomerMessage: jest.fn(async () => ({})) }));
jest.mock('../services/geocoder', () => Object.assign(jest.requireActual('../services/geocoder'), { ensureCustomerGeocoded: jest.fn(async () => null) }));

const { randomUUID } = require('node:crypto');
const express = require('express');
const { addETDays, etDateString } = require('../utils/datetime-et');
const { sendCustomerMessage } = require('../services/messaging/send-customer-message');

jest.setTimeout(120000);

const PERSON = { firstName: 'Nia', lastName: 'Sample', phone: '7275550100', email: 'nia@example.invalid', addressLine1: '12 Test Way', city: 'Bradenton', state: 'FL', zip: '34205', notes: 'Met at the next house.' };

postgres('a technician adds a customer against migrated PostgreSQL', () => {
  let database;
  let trx;

  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Use a disposable local or CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 4 } });
    require('../models/db').connection = database;
    require('../routes/admin-customers');
    require('../routes/admin-schedule');
  });
  beforeEach(async () => {
    process.env.GATE_TECH_BOOK_VISIT = 'true';
    sendCustomerMessage.mockClear();
    trx = await database.transaction();
    require('../models/db').connection = trx;
    mockStaff = await staff('technician');
  });
  afterEach(async () => { delete process.env.GATE_TECH_BOOK_VISIT; if (trx) await trx.rollback(); });
  afterAll(async () => { await database?.destroy(); });

  async function staff(role) {
    const id = randomUUID();
    return (await trx('technicians').insert({ id, name: 'Synthetic Tech', email: `${id}@example.invalid`, role, active: true, employment_status: 'active', field_dispatchable: true }).returning('*'))[0];
  }
  async function call(method, path, body) {
    const app = express();
    app.use(express.json());
    app.use('/customers', require('../routes/admin-customers'));
    app.use('/schedule', require('../routes/admin-schedule'));
    app.use((err, _req, res, _next) => res.status(err.statusCode || err.status || 500).json({ error: err.message }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() };
    } finally {
      await new Promise((resolve) => { server.close(resolve); });
    }
  }
  const add = (body = {}) => call('POST', '/customers', { ...PERSON, ...body });
  const bells = (id) => trx('notifications').where({ recipient_type: 'admin' }).where('link', 'like', `%${id}%`);
  async function until(read) {
    for (let i = 0; i < 200; i += 1) {
      const rows = await read();
      if (rows.length) return rows;
      await new Promise((resolve) => { setTimeout(resolve, 50); });
    }
    return [];
  }

  test('the customer is saved with the contact details alone, and the admins are told once', async () => {
    const { status, body } = await add({ tier: 'Gold', monthlyRate: 500, billingMode: 'monthly_membership', pipelineStage: 'won', tags: ['vip'], leadSource: 'referral' });
    expect([status, Object.keys(body)]).toEqual([201, ['id']]);
    const saved = await trx('customers').where({ id: body.id }).first();
    expect(saved).toMatchObject({ first_name: 'Nia', last_name: 'Sample', address_line1: '12 Test Way', city: 'Bradenton', zip: '34205', crm_notes: PERSON.notes,
      pipeline_stage: 'new_lead', lead_source: 'manual_entry', waveguard_tier: null, billing_mode: null, assigned_to: mockStaff.id });
    expect(Number(saved.monthly_rate)).toBe(0);
    expect(await trx('customer_tags').where({ customer_id: body.id })).toEqual([]);
    const [bell, ...more] = await until(() => bells(body.id));
    expect(more).toEqual([]);
    expect(bell.title).toBe('Customers — check Nia Sample, a new customer');
    expect(bell.body).toContain('Synthetic Tech added this customer.');
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('they see and book the new customer for 7 days; another technician never does', async () => {
    const { body: { id } } = await add();
    const adder = mockStaff;
    const list = async () => (await call('GET', '/customers?limit=50')).body.customers.map((row) => row.id);
    const opened = await call('GET', `/customers/${id}`);
    expect([opened.status, opened.body.bookFor, await list()]).toEqual([200, adder.id, [id]]);

    const service = await trx('services').where({ service_key: 'pest_general_quarterly' }).first();
    const path = `/schedule/new-customer/${id}/next-visit`;
    const quote = await call('GET', `${path}?serviceId=${service.id}`);
    expect(quote.status).toBe(200);
    mockStaff = await staff('technician');
    expect([(await call('GET', `/customers/${id}`)).status, (await call('GET', `${path}?serviceId=${service.id}`)).status, await list()]).toEqual([404, 404, []]);
    mockStaff = adder;

    const day = etDateString(addETDays(new Date(), 3));
    const visit = { serviceId: service.id, date: day, start: '10:00', price: quote.body.price };
    const booked = await call('POST', path, visit);
    expect(booked).toMatchObject({ status: 201 });
    const visits = await trx('scheduled_services').where({ customer_id: id });
    expect(visits).toHaveLength(1);
    expect(visits[0]).toMatchObject({ technician_id: adder.id, service_id: service.id, is_recurring: false });
    // A second tap does not book it twice.
    expect((await call('POST', path, visit)).status).toBe(409);

    await trx('scheduled_services').where({ customer_id: id }).update({ status: 'cancelled' });
    await trx('customers').where({ id }).update({ created_at: addETDays(new Date(), -8) });
    expect([(await call('GET', `/customers/${id}`)).status, (await call('GET', `${path}?serviceId=${service.id}`)).status, await list()]).toEqual([404, 404, []]);
  });

  test('with booking switched off the new customer opens without Book', async () => {
    const { body: { id } } = await add();
    delete process.env.GATE_TECH_BOOK_VISIT;
    expect((await call('GET', `/customers/${id}`)).body.bookFor).toBeNull();
    expect((await call('GET', `/schedule/new-customer/${id}/next-visit`)).status).toBe(404);
  });

  test('a phone number on another record is refused without saying whose, whatever the request confirms', async () => {
    mockStaff = await staff('admin');
    const { body: { id } } = await add({ firstName: 'Hidden', lastName: 'Person' });
    mockStaff = await staff('technician');
    for (const flags of [{}, { addressLine1: '99 Other St' }, { forceNewAccount: true, ignorePhoneMatch: true }, { confirmAttach: true, attachToCustomerId: id }]) {
      expect(await add(flags)).toEqual({ status: 409, body: { error: "That phone number is already on a customer's record. Ask the office." } });
    }
    expect(await trx('customers').where({ phone: (await trx('customers').where({ id }).first()).phone })).toHaveLength(1);
  });

  test.each([['firstName', 'first name'], ['phone', 'phone number'], ['addressLine1', 'address'], ['city', 'city'], ['zip', 'ZIP code']])('asks for the %s', async (field, label) => {
    expect(await add({ [field]: ' ' })).toEqual({ status: 400, body: { error: `Enter the ${label}.` } });
  });

  test('the office form is as before', async () => {
    mockStaff = await staff('admin');
    const { status, body } = await add({ pipelineStage: 'contacted', leadSource: 'referral' });
    expect([status, body.profileLabel]).toEqual([201, 'Primary']);
    expect(await trx('customers').where({ id: body.id }).first()).toMatchObject({ pipeline_stage: 'contacted', lead_source: 'referral' });
    await new Promise((resolve) => { setTimeout(resolve, 200); });
    expect(await bells(body.id)).toEqual([]);
  });
});
