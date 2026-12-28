// Real migrated PostgreSQL and the real create handler, synthetic records, rolled back after every test. A technician books a
// visit from a stop on their own route (owner 2026-12-26).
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
let mockStaff;
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { Object.assign(req, { technician: mockStaff, technicianId: mockStaff.id, techRole: mockStaff.role }); next(); },
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (req, res, next) => (mockStaff.role === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
}));

const { randomUUID } = require('node:crypto');
const express = require('express');
const { addETDays, etDateString } = require('../utils/datetime-et');

jest.setTimeout(90000);

postgres('a technician books a visit against migrated PostgreSQL', () => {
  const day = etDateString(addETDays(new Date(), 9));
  let database;
  let trx;
  let server;
  let customerId;
  let service;
  let stop;

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL);
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Use a disposable local or CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 4 } });
    const app = express();
    app.use(express.json());
    app.use('/s', require('../routes/admin-schedule'));
    app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.message }));
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  });
  beforeEach(async () => {
    process.env.GATE_TECH_BOOK_VISIT = 'true';
    mockSend.mockClear();
    trx = await database.transaction();
    require('../models/db').connection = trx;
    mockStaff = await technician();
    customerId = randomUUID();
    await trx('customers').insert({ id: customerId, first_name: 'Synthetic', last_name: 'Booker', email: `${customerId}@example.invalid`, phone: '+19415550123', city: 'Bradenton', zip: '34205' });
    const key = `fixture_${randomUUID().slice(0, 8)}`;
    [service] = await trx('services').insert({ service_key: key, name: `Fixture ${key}`, category: 'pest_control', billing_type: 'one_time', base_price: 125, default_duration_minutes: 60, is_active: true }).returning('*');
    stop = await visit();
  });
  afterEach(async () => {
    delete process.env.GATE_TECH_BOOK_VISIT;
    delete process.env.GATE_TECH_BOOK_SERIES;
    await new Promise((resolve) => { setTimeout(resolve, 400); }); // the handler's after-reply work
    await trx.rollback();
  });
  afterAll(async () => { await new Promise((resolve) => { server.close(resolve); }); await database.destroy(); });

  async function technician(role = 'technician') {
    const id = randomUUID();
    return (await trx('technicians').insert({ id, name: 'Synthetic Tech', email: `${id}@example.invalid`, role, active: true, employment_status: 'active', field_dispatchable: true }).returning('*'))[0];
  }
  const visit = async (fields = {}) => (await trx('scheduled_services').insert({
    id: randomUUID(), customer_id: customerId, technician_id: mockStaff.id, scheduled_date: etDateString(), service_type: 'Pest', status: 'completed', ...fields,
  }).returning('*'))[0];
  async function call(method, body, { id = stop.id, query = '' } = {}) {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/s/${id}/next-visit${query}`, {
      method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() };
  }
  const ask = () => ({ serviceId: service.id, date: day, start: '10:00', note: 'Gate sticks', price: 125 });
  const made = () => trx('scheduled_services').where({ customer_id: customerId }).whereNot({ id: stop.id });

  test('books one visit for themselves at the listed price, and nothing is sent or billed', async () => {
    expect(await call('GET', null, { query: `?serviceId=${service.id}` })).toEqual({ status: 200, body: { price: 125, place: {} } });
    expect(await call('POST', ask())).toMatchObject({ status: 201 });
    const [row, ...more] = await made();
    expect(more).toEqual([]);
    expect(row).toMatchObject({ technician_id: mockStaff.id, service_id: service.id, window_start: '10:00:00', window_end: '11:00:00', internal_notes: 'Gate sticks', is_recurring: false });
    expect(etDateString(new Date(`${row.scheduled_date.toISOString().slice(0, 10)}T12:00:00Z`))).toBe(day);
    expect(Number(row.estimated_price)).toBe(125);
    expect(await trx('appointment_reminders').where({ scheduled_service_id: row.id }).first()).toBeTruthy();
    await new Promise((resolve) => { setTimeout(resolve, 400); });
    expect(mockSend).not.toHaveBeenCalled();
    expect(await trx('invoices').where({ customer_id: customerId })).toEqual([]);
    expect(await trx('audit_log').where({ action: 'visit.booked_by_technician', resource_id: stop.id }).first()).toMatchObject({ actor_id: mockStaff.id });
  });

  test('ignores every office-only field', async () => {
    const other = await technician();
    const { status } = await call('POST', {
      ...ask(), technicianId: other.id, customerId: randomUUID(), estimatedPrice: 1, primaryLinePrice: 1, discountId: randomUUID(), discountType: 'percentage', discountAmount: 90,
      isRecurring: true, recurringPattern: 'quarterly', prepaid: { totalAmount: 500 }, createInvoice: true, sendConfirmation: true, sendConfirmationSms: true, sendCardOnFileLink: true,
    });
    expect(status).toBe(201);
    const rows = await made();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ technician_id: mockStaff.id, is_recurring: false, prepaid_amount: null, create_invoice_on_complete: false });
    expect(Number(rows[0].estimated_price)).toBe(125);
    await new Promise((resolve) => { setTimeout(resolve, 400); });
    expect(mockSend).not.toHaveBeenCalled();
  });

  test('a card that showed another home is refused', async () => {
    expect(await call('POST', { ...ask(), propertyId: randomUUID() })).toEqual({ status: 409, body: { error: 'The home for this visit changed. Check it and book again.' } });
    expect(await made()).toEqual([]);
    expect(await call('POST', { ...ask(), propertyId: null })).toMatchObject({ status: 201 });
  });

  test('a second tap does not book it twice', async () => {
    await call('POST', ask());
    expect((await call('POST', ask())).status).toBe(409);
    expect(await made()).toHaveLength(1);
  });

  test('two taps at the same moment book it once', async () => {
    const statuses = (await Promise.all([call('POST', ask()), call('POST', ask())])).map(({ status }) => status);
    expect(statuses.sort()).toEqual([201, 409]);
    expect(await made()).toHaveLength(1);
  });

  const home = async (line1, primary) => (await trx('customer_properties').insert({ customer_id: customerId, is_primary: primary, active: true, address_line1: line1, city: 'Bradenton', state: 'FL', zip: '34205' }).returning('*'))[0];

  test("books at the stop's own home, by its address or its estimate, never at the main one instead", async () => {
    await home('1 Main St', true);
    const rental = await home('22 Rental Ave', false);
    const stamped = await visit({ service_address_line1: '22 Rental Ave', service_address_city: 'Bradenton', service_address_zip: '34205' });
    expect((await call('POST', ask(), { id: stamped.id })).status).toBe(201);
    const [estimate] = await trx('estimates').insert({ customer_id: customerId, status: 'accepted', address: '22 Rental Ave, Bradenton, FL 34205' }).returning('id');
    const quoted = await visit({ source_estimate_id: estimate.id });
    expect((await call('POST', { ...ask(), date: etDateString(addETDays(new Date(), 10)) }, { id: quoted.id })).status).toBe(201);
    const rows = (await made()).filter(({ status }) => status !== 'completed');
    expect(rows.map((row) => [row.property_id, row.service_address_line1])).toEqual([[rental.id, '22 Rental Ave'], [rental.id, '22 Rental Ave']]);
  });

  test('books the same service at both homes on one day, and prices each from its own place', async () => {
    const main = await home('1 Main St', true);
    const rental = await home('22 Rental Ave', false);
    await trx('customer_properties').where({ id: rental.id }).update({ latitude: 27.4, longitude: -82.5 });
    const atRental = await visit({ property_id: rental.id });
    const { body } = await call('GET', null, { id: atRental.id, query: `?serviceId=${service.id}` });
    expect(body.place.propertyId).toBe(rental.id);
    expect([Number(body.place.lat), Number(body.place.lng)]).toEqual([27.4, -82.5]);
    await trx('scheduled_services').where({ id: stop.id }).update({ property_id: main.id });
    expect((await call('POST', ask())).status).toBe(201);
    expect((await call('POST', { ...ask(), start: '14:00' }, { id: atRental.id })).status).toBe(201);
    expect((await call('POST', { ...ask(), start: '15:00' }, { id: atRental.id })).status).toBe(409);
  });

  test('refuses when the office moves the stop to someone else while it books', async () => {
    const other = await technician();
    const { bookNextVisit } = require('../services/tech-book-visit');
    const req = { params: { id: stop.id }, body: ask(), technicianId: mockStaff.id, techRole: 'technician' };
    const create = async () => {
      await trx('scheduled_services').where({ id: stop.id }).update({ technician_id: other.id });
      await req.assertNotBooked(trx);
    };
    await expect(bookNextVisit(req, { on: () => {}, json: () => {} }, null, { priceOf: async () => ({ price: 125, listed: 125 }), create })).rejects.toMatchObject({ status: 404 });
  });

  test.each([
    ['Flea Treatment', 'flea', 'flea'], ['German Roach Treatment', 'german_roach', 'cockroach'], ['Bed Bug Treatment', 'bed_bug', 'bed_bug'],
    ['WDO Inspection', 'wdo_inspection', null], ['Waves Assessment', 'general', null],
  ])('sends the office prep guide for a %s when it needs one, and starts nothing else', async (name, tag, prep) => {
    const tagger = require('../services/appointment-tagger');
    const drafts = require('../services/estimator-engine/booking-predraft');
    const sent = jest.spyOn(tagger, 'triggerPestPrep').mockResolvedValue();
    const off = [jest.spyOn(tagger, 'triggerWDOPrep'), jest.spyOn(tagger, 'triggerWelcomeSequence'), jest.spyOn(drafts, 'bookingPreDraftsEnabled')];
    off.forEach((spy) => spy.mockReturnValue(undefined));
    await trx('services').where({ id: service.id }).update({ name });
    expect((await call('POST', ask())).status).toBe(201);
    await new Promise((resolve) => { setTimeout(resolve, 400); });
    const [row] = await made();
    expect(row.appointment_type).toBe(tag);
    expect(sent.mock.calls.map(([visitRow, pest]) => [visitRow.id, pest])).toEqual(prep ? [[row.id, prep]] : []);
    off.forEach((spy) => { expect(spy).not.toHaveBeenCalled(); spy.mockRestore(); });
    sent.mockRestore();
  });

  test('refuses a stop at an address that is not a saved home', async () => {
    await home('1 Main St', true);
    const elsewhere = await visit({ service_address_line1: '22 Rental Ave', service_address_city: 'Bradenton', service_address_zip: '34205' });
    expect((await call('POST', ask(), { id: elsewhere.id })).status).toBe(409);
    expect((await made()).filter(({ id }) => id !== elsewhere.id)).toEqual([]);
  });

  test("refuses when the linked home's address changed after the stop was made", async () => {
    const main = await home('1 Main St', true);
    const moved = await visit({ property_id: main.id, service_address_line1: '1 Main St', service_address_city: 'Bradenton', service_address_zip: '34205' });
    await trx('customer_properties').where({ id: main.id }).update({ address_line1: '22 Rental Ave' });
    expect((await call('POST', ask(), { id: moved.id })).status).toBe(409);
    await trx('customer_properties').where({ id: main.id }).update({ address_line1: '1 Main St' });
    expect((await call('POST', ask(), { id: moved.id })).status).toBe(201);
  });

  test('buys no road times', async () => {
    const buy = jest.spyOn(require('../services/scheduling/save-road-buy'), 'buyRoadsBeforeSave').mockResolvedValue(null);
    await trx('customers').where({ id: customerId }).update({ latitude: 27.49, longitude: -82.57 });
    expect((await call('POST', ask())).status).toBe(201);
    expect(buy.mock.calls.filter(([args]) => args.spender)).toEqual([]);
    expect(buy).toHaveBeenCalled();
    buy.mockRestore();
  });

  test.each([
    ['a changed price', () => ({ price: 99 }), 409],
    ['a past day', () => ({ date: etDateString(addETDays(new Date(), -1)) }), 400],
    ['a day that does not exist', () => ({ date: '2031-02-31' }), 400],
    ['no hour', () => ({ start: '' }), 400],
    ['no service', () => ({ serviceId: null }), 400],
  ])('refuses %s', async (_name, fields, status) => {
    expect((await call('POST', { ...ask(), ...fields() })).status).toBe(status);
    expect(await made()).toEqual([]);
  });

  test("refuses another technician's stop, an unknown home, the office, and everyone while the switch is off", async () => {
    const own = mockStaff;
    const foreign = await visit({ technician_id: (await technician()).id });
    expect((await call('POST', ask(), { id: foreign.id })).status).toBe(404);
    expect((await call('GET', null, { id: foreign.id, query: `?serviceId=${service.id}` })).status).toBe(404);
    mockStaff = await technician('admin');
    expect((await call('POST', ask())).status).toBe(404);
    mockStaff = own;
    await trx('customer_properties').insert([1, 2].map((n) => ({ customer_id: customerId, is_primary: n === 1, active: true, address_line1: `${n} Main St`, city: 'Bradenton', state: 'FL', zip: '34205' })));
    expect((await call('POST', ask())).status).toBe(409);
    delete process.env.GATE_TECH_BOOK_VISIT;
    expect((await call('POST', ask())).status).toBe(404);
    expect((await made()).filter(({ id }) => id !== foreign.id)).toEqual([]);
  });

  describe('with plans and own prices on (GATE_TECH_BOOK_SERIES)', () => {
    let bell;
    beforeEach(() => {
      process.env.GATE_TECH_BOOK_SERIES = 'true';
      bell = jest.spyOn(require('../services/admin-alert-compose'), 'raiseAdminAlert').mockResolvedValue({});
    });
    afterEach(() => { bell.mockRestore(); });
    const settle = () => new Promise((resolve) => { setTimeout(resolve, 400); });

    test('a plan repeats at the typed price, is billed like the office\'s, and rings the admins once', async () => {
      const { body } = await call('GET', null, { query: `?serviceId=${service.id}&repeat=quarterly` });
      expect(body).toEqual({ price: 125, place: {}, plans: true, covered: false });
      expect(await call('POST', { ...ask(), repeat: 'quarterly', ownPrice: 99.5 })).toMatchObject({ status: 201 });
      const rows = await made();
      expect(rows.length).toBeGreaterThan(1);
      const first = rows.find((row) => !row.recurring_parent_id);
      expect(first).toMatchObject({ technician_id: mockStaff.id, is_recurring: true, recurring_pattern: 'quarterly', recurring_ongoing: true, create_invoice_on_complete: true });
      expect(rows.map((row) => Number(row.estimated_price))).toEqual(rows.map(() => 99.5));
      await settle();
      expect(bell).toHaveBeenCalledTimes(1);
      const [, alert, extra] = bell.mock.calls[0];
      expect(alert.why).toMatch(/^Synthetic Tech booked a plan from .*, every 3 months\.$/);
      expect(extra.detail).toContain('Price: $99.50, set by the technician. The usual price: $125.00.');
    });

    test('every 6 weeks is stored as the office stores it', async () => {
      expect((await call('POST', { ...ask(), repeat: 'every_6_weeks' })).status).toBe(201);
      expect((await made()).find((row) => !row.recurring_parent_id)).toMatchObject({ recurring_pattern: 'custom', recurring_interval_days: 42 });
    });

    test('one visit at a typed price rings the admins, and at the usual price does not', async () => {
      expect((await call('POST', { ...ask(), ownPrice: 80 })).status).toBe(201);
      await settle();
      expect(bell).toHaveBeenCalledTimes(1);
      const [row] = await made();
      expect(row).toMatchObject({ is_recurring: false, create_invoice_on_complete: true });
      expect(Number(row.estimated_price)).toBe(80);
      expect((await call('POST', { ...ask(), date: etDateString(addETDays(new Date(), 12)) })).status).toBe(201);
      await settle();
      expect(bell).toHaveBeenCalledTimes(1);
    });

    test('a visit booked again after a cancel rings again, at its own price', async () => {
      expect((await call('POST', { ...ask(), ownPrice: 80 })).status).toBe(201);
      await settle();
      const [first] = await made();
      await trx('scheduled_services').where({ id: first.id }).update({ status: 'cancelled' });
      expect((await call('POST', { ...ask(), ownPrice: 90 })).status).toBe(201);
      await settle();
      const second = (await made()).find((row) => row.id !== first.id);
      expect(bell.mock.calls.map(([, , extra]) => extra.dedupeKey)).toEqual([`tech-book:${first.id}`, `tech-book:${second.id}`]);
    });

    test("a monthly member's plan has no price of its own, whatever was typed", async () => {
      await trx('customers').where({ id: customerId }).update({ billing_mode: 'monthly_membership', waveguard_tier: 'Bronze', monthly_rate: 55 });
      const { body } = await call('GET', null, { query: `?serviceId=${service.id}&repeat=quarterly` });
      expect(body).toMatchObject({ price: null, covered: true });
      expect(await call('POST', { ...ask(), price: null, repeat: 'quarterly', ownPrice: 400 })).toMatchObject({ status: 201 });
      const rows = await made();
      expect(rows.length).toBeGreaterThan(1);
      expect(rows.filter((row) => Number(row.estimated_price) > 0 || row.create_invoice_on_complete)).toEqual([]);
    });

    test("a new customer's first plan queues the office's welcome text, and one visit does not", async () => {
      const queued = () => trx('sms_sequences').where({ customer_id: customerId, sequence_type: 'new_customer_welcome' });
      await trx('scheduled_services').where({ id: stop.id }).update({ status: 'confirmed' });
      expect((await call('POST', ask())).status).toBe(201);
      await settle();
      expect(await queued()).toEqual([]);
      expect((await call('POST', { ...ask(), date: etDateString(addETDays(new Date(), 12)), repeat: 'quarterly' })).status).toBe(201);
      await settle();
      expect(await queued()).toHaveLength(1);
    });

    test('a second plan for the same service is refused', async () => {
      expect((await call('POST', { ...ask(), repeat: 'quarterly' })).status).toBe(201);
      expect((await call('POST', { ...ask(), date: etDateString(addETDays(new Date(), 12)), repeat: 'quarterly' })).status).toBe(409);
    });

    test.each([
      ['a repeat it does not know', { repeat: 'daily' }, 400], ['an inherited name as a repeat', { repeat: 'constructor' }, 400], ['a negative price', { ownPrice: -1 }, 422],
      ['a price that is not a number', { ownPrice: '80' }, 422], ['a part of a cent', { ownPrice: 80.005 }, 422], ['a price too large to store', { ownPrice: 1e9 }, 422],
    ])('refuses %s', async (_name, fields, status) => {
      expect((await call('POST', { ...ask(), ...fields })).status).toBe(status);
      expect(await made()).toEqual([]);
    });

    test('with the switch off, neither a plan nor a typed price is accepted', async () => {
      delete process.env.GATE_TECH_BOOK_SERIES;
      expect((await call('POST', { ...ask(), repeat: 'quarterly' })).status).toBe(403);
      expect((await call('POST', { ...ask(), ownPrice: 1 })).status).toBe(403);
      expect(await made()).toEqual([]);
    });
  });
});
