// Real migrated PostgreSQL, synthetic records, rolled back after every test. A technician changes the plan of a stop on their own
// route through the real routes, the office's real price edit and the real frequency change (GATE_TECH_CHANGE_PLAN).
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
// Nothing may reach a customer from a test.
jest.mock('../services/messaging/send-customer-message', () => Object.assign(jest.requireActual('../services/messaging/send-customer-message'), { sendCustomerMessage: jest.fn(async () => ({})) }));

const { randomUUID } = require('node:crypto');
const express = require('express');
const { addETDays, etDateString } = require('../utils/datetime-et');
const { sendCustomerMessage } = require('../services/messaging/send-customer-message');

jest.setTimeout(120000);

postgres('a technician changes a plan against migrated PostgreSQL', () => {
  let database;
  let trx;
  let customerId;
  let ids;
  const day = (n) => etDateString(addETDays(new Date(), n));

  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Use a disposable local or CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 4 } });
    require('../models/db').connection = database;
    require('../routes/admin-schedule');
  });
  beforeEach(async () => {
    process.env.GATE_TECH_CHANGE_PLAN = 'true';
    sendCustomerMessage.mockClear();
    trx = await database.transaction();
    require('../models/db').connection = trx;
    mockStaff = await staff('technician');
    await seedPlan();
  });
  afterEach(async () => { delete process.env.GATE_TECH_CHANGE_PLAN; if (trx) await trx.rollback(); });
  afterAll(async () => { await database?.destroy(); });

  async function staff(role) {
    const id = randomUUID();
    return (await trx('technicians').insert({ id, name: 'Synthetic Tech', email: `${id}@example.invalid`, role, active: true, employment_status: 'active', field_dispatchable: true }).returning('*'))[0];
  }
  // Quarterly general pest at $117 a visit: a finished first visit 20 days ago and three coming ones.
  async function seedPlan(customer = {}) {
    customerId = randomUUID();
    const service = await trx('services').where({ service_key: 'pest_general_quarterly' }).first();
    await trx('customers').insert({ id: customerId, first_name: 'Synthetic', last_name: 'Payer', email: `${customerId}@example.invalid`, phone: `fx-${customerId.slice(0, 12)}`,
      address_line1: '100 Test Lane', city: 'Bradenton', state: 'FL', zip: '34205', active: true, pipeline_stage: 'active_customer', billing_mode: 'per_application',
      waveguard_tier: 'Bronze', monthly_rate: 39, per_application_fee: 117, ...customer });
    await trx('customer_plan_rates').insert({ customer_id: customerId, family_key: 'pest_control', monthly_rate: 39, source: 'estimate_accept' });
    ids = { root: randomUUID(), coming: [randomUUID(), randomUUID(), randomUUID()] };
    const visit = (id, out, extra) => ({ id, customer_id: customerId, technician_id: mockStaff.id, service_id: service.id, service_type: service.name, scheduled_date: day(out),
      window_start: '09:00', window_end: '10:00', estimated_duration_minutes: 60, is_recurring: true, recurring_pattern: 'quarterly', recurring_ongoing: true,
      estimated_price: 117, primary_line_price: 117, status: 'pending', ...extra });
    await trx('scheduled_services').insert([
      visit(ids.root, -20, { status: 'completed' }),
      ...ids.coming.map((id, i) => visit(id, 71 + 91 * i, { recurring_parent_id: ids.root })),
    ]);
  }
  async function call(method, id, body) {
    const app = express();
    app.use(express.json());
    app.use('/schedule', require('../routes/admin-schedule'));
    app.use((err, _req, res, _next) => res.status(err.statusCode || err.status || 500).json({ error: err.message }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/schedule/${id}/plan`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() };
    } finally {
      await new Promise((resolve) => { server.close(resolve); });
    }
  }
  const read = (id = ids.coming[0]) => call('GET', id);
  const change = (body, id = ids.coming[0]) => call('PUT', id, { repeat: 'quarterly', price: 99.5, was: 117, ...body });
  const plan = () => trx('scheduled_services').where({ customer_id: customerId }).orderBy('scheduled_date');
  const prices = async () => (await plan()).map((row) => Number(row.estimated_price));
  const bells = () => trx('notifications').where({ recipient_type: 'admin' }).where('link', 'like', `%${customerId}%`);

  test('the price: every coming visit and the ones added later, never the finished one, and the admins are told', async () => {
    expect((await read()).body).toEqual({ repeat: 'quarterly', repeats: ['bimonthly', 'monthly'], price: 117, from: day(71) });
    // Asked from the second visit: it still starts with the plan's next one.
    expect(await change({}, ids.coming[1])).toEqual({ status: 200, body: { success: true } });
    expect(await prices()).toEqual([117, 99.5, 99.5, 99.5]);
    const { overlayRecurringTemplateOverrides } = require('../routes/admin-schedule')._test;
    const root = await trx('scheduled_services').where({ id: ids.root }).first();
    expect(Number(overlayRecurringTemplateOverrides(root, { recurring_template_overrides: {} }).estimated_price)).toBe(99.5);
    const [bell, ...more] = await bells();
    expect(more).toEqual([]);
    expect(bell.title).toBe("Billing — check Synthetic Payer's new plan price");
    expect(bell.body).toContain('Synthetic Tech changed the plan from $117.00 to $99.50 a visit.');
    expect(await trx('audit_log').where({ action: 'plan.price_changed', actor_id: mockStaff.id }).first()).toMatchObject({ metadata: { from: 117, to: 99.5 } });
    // The same save sent twice changes and rings nothing.
    expect((await change({})).status).toBe(409);
    expect(await bells()).toHaveLength(1);
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('how often: shown first, then the plan is re-booked at the price typed, on record as the technician', async () => {
    const before = JSON.stringify(await plan());
    const { body: { preview } } = await change({ repeat: 'monthly', price: 80 });
    expect(preview).toMatchObject({ frequency: 'monthly', perVisit: 80, replacedVisits: [day(71), day(162), day(253)] });
    expect([JSON.stringify(await plan()), await bells()]).toEqual([before, []]);

    // A changed price is a different plan: the version shown for $80 does not save it.
    expect((await change({ repeat: 'monthly', price: 70, version: preview.version })).status).toBe(409);
    expect(JSON.stringify(await plan())).toBe(before);

    expect(await change({ repeat: 'monthly', price: 80, version: preview.version })).toEqual({ status: 200, body: { success: true } });
    const coming = (await plan()).filter((row) => row.status === 'pending');
    expect(coming).toHaveLength(preview.newVisits.length);
    expect(new Set(coming.map((row) => `${row.recurring_pattern} ${Number(row.estimated_price)}`))).toEqual(new Set(['monthly 80']));
    const [bell, ...more] = await bells();
    expect(more).toEqual([]);
    expect(bell.title).toBe("Schedule — Synthetic Payer's pest plan changed");
    expect(bell.body).toContain('Pest control is now every month at $80.00 a visit, changed by Synthetic Tech.');
    expect(await trx('audit_log').where({ action: 'pest_frequency_change' }).first()).toMatchObject({ actor_type: 'technician', actor_id: mockStaff.id });
    const line = await trx('activity_log').where({ customer_id: customerId, action: 'pest_frequency_changed' }).first();
    expect(line.description).toMatch(/^Synthetic Tech changed pest control from every three months to every month: \$117\.00 to \$80\.00/);
    expect(sendCustomerMessage).not.toHaveBeenCalled();

    // Back to fewer visits, which the customer's own button does not offer.
    expect((await read(coming[0].id)).body.repeats).toEqual(['quarterly', 'bimonthly']);
  });

  test.each([
    ['the switch is off', () => { delete process.env.GATE_TECH_CHANGE_PLAN; }, 404],
    ['an administrator, who has the office form', () => { mockStaff = { ...mockStaff, role: 'admin' }; }, 404],
    ['a plan on another technician\'s route', async () => { mockStaff = await staff('technician'); }, 404],
    ['a one-time visit', () => trx('scheduled_services').where({ customer_id: customerId }).update({ is_recurring: false, recurring_parent_id: null }), 409],
    ['a monthly member, whose dues pay for the plan', () => seedPlan({ billing_mode: 'monthly_membership' }), 409],
    ['a plan with no coming visit', () => trx('scheduled_services').whereIn('id', ids.coming.slice(1)).update({ status: 'cancelled' }).then(() => trx('scheduled_services').where({ id: ids.coming[0] }).update({ status: 'on_site' })), 409],
  ])('refuses, with nothing changed: %s', async (_name, arrange, status) => {
    await arrange();
    const before = await prices();
    expect([(await read()).status, (await change({})).status, (await change({ repeat: 'monthly' })).status]).toEqual([status, status, status]);
    expect([await prices(), await bells()]).toEqual([before, []]);
  });

  test.each([
    ['a price that is not one', { price: -5 }, 422],
    ['a price that changed since the screen opened', { was: 120 }, 409],
    ['a frequency the plan cannot have', { repeat: 'weekly' }, 409],
  ])('refuses %s', async (_name, body, status) => {
    expect((await change(body)).status).toBe(status);
    expect([await prices(), await bells()]).toEqual([[117, 117, 117, 117], []]);
  });

  test('a coming visit that is already paid for is not repriced or replaced', async () => {
    await trx('scheduled_services').where({ id: ids.coming[1] }).update({ prepaid_amount: 117 });
    expect((await read()).body.repeats).toEqual([]);
    expect([(await change({})).status, (await change({ repeat: 'monthly' })).status]).toEqual([409, 409]);
    expect([await prices(), await bells()]).toEqual([[117, 117, 117, 117], []]);
  });
});
