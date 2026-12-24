// Real migrated PostgreSQL, synthetic records, rolled back after every test. A technician changes the price of a visit
// on their own route through the real route and the office's real price edit (GATE_TECH_PRICE_CHANGES).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
process.env.GATE_EDIT_APPT_PRICE_SERVICE_SCOPE = 'true'; // read when the gates module loads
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

const { randomUUID } = require('node:crypto');
const express = require('express');
const { addETDays, etDateString } = require('../utils/datetime-et');

jest.setTimeout(120000);

postgres('a technician changes a visit price against migrated PostgreSQL', () => {
  let database;
  let trx;
  let customerId;

  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Use a disposable local or CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 4 } });
    require('../models/db').connection = database;
    require('../routes/admin-schedule');
  });
  beforeEach(async () => {
    process.env.GATE_TECH_PRICE_CHANGES = 'true';
    trx = await database.transaction();
    require('../models/db').connection = trx;
    mockStaff = await staff('technician');
    customerId = randomUUID();
    await trx('customers').insert({ id: customerId, first_name: 'Synthetic', last_name: 'Payer', email: `${customerId}@example.invalid`, phone: `fixture-${customerId.slice(0, 8)}` });
  });
  afterEach(async () => { delete process.env.GATE_TECH_PRICE_CHANGES; if (trx) await trx.rollback(); });
  afterAll(async () => { await database?.destroy(); });

  async function staff(role) {
    const id = randomUUID();
    return (await trx('technicians').insert({ id, name: 'Synthetic Tech', email: `${id}@example.invalid`, role }).returning('*'))[0];
  }
  async function visit(fields = {}) {
    const [row] = await trx('scheduled_services').insert({
      id: randomUUID(), customer_id: customerId, technician_id: mockStaff.id, scheduled_date: etDateString(),
      service_type: 'Quarterly Pest Control', status: 'confirmed', estimated_price: 135, primary_line_price: 135, ...fields,
    }).returning('*');
    return row;
  }
  const change = (id, body) => call('PUT', `/${id}/price`, body);
  const offered = (id) => call('GET', `/${id}/checkout-services`);
  const checkout = (id, body) => call('POST', `/${id}/invoice`, body);
  async function call(method, path, body) {
    const app = express();
    app.use(express.json());
    app.use('/schedule', require('../routes/admin-schedule'));
    app.use((err, _req, res, _next) => res.status(err.statusCode || err.status || 500).json({ error: err.message }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/schedule${path}`, {
        method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      return { status: res.status, body: await res.json() };
    } finally {
      await new Promise((resolve) => { server.close(resolve); });
    }
  }
  const priceOf = async (id) => Number((await trx('scheduled_services').where({ id }).first('estimated_price')).estimated_price);
  const bells = (id) => trx('notifications').where({ recipient_type: 'admin' }).whereRaw("metadata->'subject'->>'id' = ?", [id]);
  const ask = (over = {}) => ({ price: 110, was: 135, reason: 'Smaller yard than quoted. Agreed at the door!', ...over });

  test('the price saves on that visit alone, the admins are told why, and the change is on record', async () => {
    const parent = await visit({ is_recurring: true, recurring_pattern: 'quarterly' });
    const next = await visit({ recurring_parent_id: parent.id, is_recurring: true, scheduled_date: etDateString(addETDays(new Date(), 90)) });
    expect(await change(parent.id, ask())).toEqual({ status: 200, body: { success: true, price: 110 } });
    expect([await priceOf(parent.id), await priceOf(next.id)]).toEqual([110, 135]);

    const [bell, ...more] = await bells(parent.id);
    expect(more).toEqual([]);
    expect(bell.title).toBe('Billing — check Synthetic Payer\'s new visit price');
    expect(bell.body).toMatch(/^Synthetic Tech changed the \w{3} \d+ visit from \$135\.00 to \$110\.00/);
    expect(bell.detail).toContain('Reason: Smaller yard than quoted. Agreed at the door!');
    const audit = await trx('audit_log').where({ action: 'visit.price_changed', resource_id: parent.id }).first();
    expect(audit).toMatchObject({ actor_id: mockStaff.id, metadata: expect.objectContaining({ from: 135, to: 110, reason: ask().reason }) });

    // A second change rings again; the same save sent twice does not change or ring anything.
    expect((await change(parent.id, ask({ price: 500, was: 110 }))).status).toBe(200);
    expect((await change(parent.id, ask({ price: 500, was: 110 }))).status).toBe(409);
    expect(await bells(parent.id)).toHaveLength(2);
  });

  test.each([
    ['a plan with no saved price', null],
    ['a plan whose price the office already set', { estimated_price: 135, primary_line_price: 135 }],
  ])('a new price on the first visit never reaches visits added to the plan later: %s', async (_name, overrides) => {
    const first = await visit({ is_recurring: true, recurring_pattern: 'quarterly', recurring_template_overrides: overrides && JSON.stringify(overrides) });
    expect((await change(first.id, ask())).status).toBe(200);
    const saved = await trx('scheduled_services').where({ id: first.id }).first();
    expect(Number(saved.estimated_price)).toBe(110);
    // What every writer of later visits copies: the plan's first visit with its saved template over it.
    const { overlayRecurringTemplateOverrides } = require('../routes/admin-schedule')._test;
    const added = overlayRecurringTemplateOverrides(saved, { recurring_template_overrides: {} });
    expect([Number(added.estimated_price), Number(added.primary_line_price)]).toEqual([135, 135]);
  });

  test('with the office\'s own scope switch off, the first visit of a plan stays with the office; a later one saves', async () => {
    const first = await visit({ is_recurring: true, recurring_pattern: 'quarterly' });
    const later = await visit({ recurring_parent_id: first.id, is_recurring: true });
    const { gates } = require('../config/feature-gates');
    const was = gates.editApptPriceServiceScope;
    gates.editApptPriceServiceScope = false;
    try {
      expect([(await change(first.id, ask())).status, (await change(later.id, ask())).status]).toEqual([409, 200]);
    } finally {
      gates.editApptPriceServiceScope = was;
    }
    expect([await priceOf(first.id), await priceOf(later.id), await bells(first.id)]).toEqual([135, 110, []]);
  });

  test('a visit with no price yet can get one, and a stored discount never changes the price typed', async () => {
    const blank = await visit({ estimated_price: null, primary_line_price: null });
    expect((await change(blank.id, ask({ was: null, price: 89.5 }))).status).toBe(200);
    expect(await priceOf(blank.id)).toBe(89.5);
    const discounted = await visit({ estimated_price: 90, primary_line_price: 100, discount_type: 'percentage', discount_amount: 10, discount_dollars: 10 });
    const saved = await change(discounted.id, ask({ was: 90, price: 80 }));
    expect([saved.status, await priceOf(discounted.id)]).toEqual([200, 80]);
  });

  test('refused with nothing written: another route, a done visit, a stale price, an invoiced visit', async () => {
    const other = await staff('technician');
    const notMine = await visit({ technician_id: other.id });
    const done = await visit({ status: 'completed' });
    const stale = await visit({ estimated_price: 150 });
    const billed = await visit();
    await trx('invoices').insert({ id: randomUUID(), customer_id: customerId, scheduled_service_id: billed.id, token: randomUUID(), invoice_number: `T-${billed.id.slice(0, 8)}`, subtotal: 135, total: 135, line_items: '[]', status: 'sent' });
    const outcomes = [];
    for (const row of [notMine, done, stale, billed]) outcomes.push((await change(row.id, ask())).status);
    expect(outcomes).toEqual([404, 409, 409, 409]);
    expect(await Promise.all([notMine, done, stale, billed].map((row) => priceOf(row.id)))).toEqual([135, 135, 150, 135]);
    for (const row of [notMine, done, stale, billed]) expect(await bells(row.id)).toEqual([]);
  });

  test('a visit given to someone else while it saves keeps its price', async () => {
    const row = await visit();
    const other = await staff('technician');
    const { updateVisitDetails } = require('../routes/admin-schedule');
    const movedFirst = async (args) => { await trx('scheduled_services').where({ id: row.id }).update({ technician_id: other.id }); return updateVisitDetails(args); };
    const req = { params: { id: row.id }, body: ask(), technician: mockStaff, technicianId: mockStaff.id, techRole: 'technician' };
    await expect(require('../services/tech-price-changes').changeVisitPrice(req, movedFirst)).rejects.toMatchObject({ statusCode: 409 });
    expect([await priceOf(row.id), await bells(row.id)]).toEqual([135, []]);
  });

  const extra = (description, amount) => ({ description, quantity: 1, unit_price: amount, amount });
  const invoicesOf = (id) => trx('invoices').where({ scheduled_service_id: id });

  test('an item and a discount added at checkout land on the invoice, and the admins are told why', async () => {
    const row = await visit();
    const lines = [extra('Wasp nest', 45), extra('Custom Discount', -20)];
    const { status, body } = await checkout(row.id, { extraLineItems: lines, reason: 'Nest by the door, took a little off' });
    expect([status, Number(body.total)]).toEqual([200, 160]);
    const [invoice] = await invoicesOf(row.id);
    expect(JSON.stringify(invoice.line_items)).toContain('Wasp nest');

    const [bell, ...more] = await bells(row.id);
    expect(more).toEqual([]);
    expect(bell.title).toBe('Billing — check Synthetic Payer\'s checkout');
    expect(bell.body).toMatch(/^Synthetic Tech added \$45\.00 to and took \$20\.00 off the \w{3} \d+ visit/);
    expect(bell.detail).toContain('Wasp nest $45.00, Custom Discount -$20.00.\nReason: Nest by the door, took a little off');
    const audit = await trx('audit_log').where({ action: 'visit.checkout_extras_added', resource_id: row.id }).first();
    expect(audit.metadata).toMatchObject({ invoice_id: invoice.id, reason: 'Nest by the door, took a little off', lines: [{ amount: 45 }, { amount: -20 }] });

    // Charging again returns the same invoice and rings nothing.
    expect((await checkout(row.id, { extraLineItems: lines, reason: 'Nest by the door' })).body.invoiceId).toBe(invoice.id);
    expect([(await invoicesOf(row.id)).length, (await bells(row.id)).length]).toEqual([1, 1]);
  });

  test('Add Service offers the same list to the office and the visit\'s own technician, with no costs or office notes', async () => {
    const mine = await visit();
    const theirs = await visit({ technician_id: (await staff('technician')).id });
    const catalog = (name, fields) => trx('services').insert({ id: randomUUID(), service_key: `fixture_${randomUUID().slice(0, 8)}`, name, category: 'other', billing_type: 'one_time', pricing_type: 'fixed', base_price: 40, is_active: true, typical_materials_cost: 12, internal_notes: 'office only', ...fields });
    await catalog('Synthetic Nest Removal', {});
    await catalog('Synthetic Retired', { is_active: false });
    const tech = await offered(mine.id);
    expect(tech.status).toBe(200);
    const names = tech.body.services.map((service) => service.name);
    expect(names).toContain('Synthetic Nest Removal');
    expect(names).not.toContain('Synthetic Retired');
    const nest = tech.body.services.find((service) => service.name === 'Synthetic Nest Removal');
    expect([nest.pricing_type, Number(nest.base_price)]).toEqual(['fixed', 40]);
    expect(Object.keys(nest).filter((key) => /cost|notes|margin|products/.test(key))).toEqual([]);
    expect((await offered(theirs.id)).status).toBe(404);
    delete process.env.GATE_TECH_PRICE_CHANGES;
    expect((await offered(mine.id)).status).toBe(403);
    mockStaff = await staff('admin');
    expect((await offered(theirs.id)).body).toEqual(tech.body);
  });

  test('extras with no reason, on another route, or with the gate off make no invoice; a plain charge needs no reason', async () => {
    const row = await visit();
    const notMine = await visit({ technician_id: (await staff('technician')).id });
    const body = { extraLineItems: [extra('Wasp nest', 45)], reason: 'Nest by the door' };
    expect(await checkout(row.id, { ...body, reason: '' })).toEqual({ status: 422, body: { error: 'Say why you added this.' } });
    expect((await checkout(notMine.id, body)).status).toBe(404);
    delete process.env.GATE_TECH_PRICE_CHANGES;
    expect((await checkout(row.id, body)).status).toBe(403);
    expect([await invoicesOf(row.id), await invoicesOf(notMine.id)]).toEqual([[], []]);
    const plain = await checkout(row.id, { extraLineItems: [] });
    expect([plain.status, Number(plain.body.total), await bells(row.id)]).toEqual([200, 135, []]);
  });

  test('the office adds an item with no reason and rings no bell', async () => {
    const row = await visit();
    mockStaff = await staff('admin');
    const { status, body } = await checkout(row.id, { extraLineItems: [extra('Wasp nest', 45)] });
    expect([status, Number(body.total), await bells(row.id)]).toEqual([200, 180, []]);
  });

  test('a price and a reason are required, and only a technician with the gate on uses this route', async () => {
    const row = await visit();
    for (const bad of [{ price: -1 }, { price: '110' }, { price: 110.555 }, { price: null }, { reason: '' }, { reason: 'x'.repeat(201) }]) {
      expect((await change(row.id, ask(bad))).status).toBe(422);
    }
    delete process.env.GATE_TECH_PRICE_CHANGES;
    expect(await change(row.id, ask())).toEqual({ status: 404, body: { enabled: false } });
    process.env.GATE_TECH_PRICE_CHANGES = 'true';
    mockStaff = await staff('admin');
    expect((await change(row.id, ask())).status).toBe(403);
    expect(await priceOf(row.id)).toBe(135);
  });
});
