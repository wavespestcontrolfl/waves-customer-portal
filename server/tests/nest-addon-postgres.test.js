// Mud Dauber Nest Removal on a booked pest visit, on real migrated PostgreSQL: who is offered it, what the visit costs, and
// what its invoice says. Synthetic records, rolled back after every test. Runs in the DB-gated CI step.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
jest.setTimeout(120000);

jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  db.transaction = (...args) => db.connection.transaction(...args);
  Object.defineProperty(db, 'schema', { get: () => db.connection.schema });
  Object.defineProperty(db, 'fn', { get: () => db.connection.fn });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomUUID } = require('node:crypto');
const { addETDays, etDateString } = require('../utils/datetime-et');
const nestAddon = require('../services/nest-addon');
const InvoiceService = require('../services/invoice');
const { evaluateAddOnBillingReview, treatmentAddonsContextField } = require('../services/closeout-handoff');

postgres('mud dauber nests on a booked pest visit', () => {
  let database;
  let trx;
  let catalog;
  const ids = {};

  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    const url = new URL(connection);
    const localCI = ['localhost', '127.0.0.1'].includes(url.hostname);
    const ownedQA = process.env.WAVES_LOCAL_DEV === '1'
      && url.pathname === `/waves_qa_${String(process.env.WAVES_WORKTREE_ID || '').replaceAll('-', '')}`;
    if (!localCI && !ownedQA) throw new Error('Use disposable CI or this worktree\'s private QA database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
  });

  beforeEach(async () => {
    process.env.GATE_MUD_DAUBER_ADDON = 'true';
    trx = await database.transaction();
    require('../models/db').connection = trx;
    Object.assign(ids, { customer: randomUUID(), technician: randomUUID(), visit: randomUUID() });
    const rows = await trx('services').whereIn('service_key', ['pest_general_quarterly', 'mud_dauber_removal']);
    catalog = Object.fromEntries(rows.map((row) => [row.service_key, row]));
    await trx('technicians').insert({ id: ids.technician, name: 'Fixture technician', role: 'technician', active: true,
      employment_status: 'active', field_dispatchable: true });
    await trx('customers').insert({ id: ids.customer, first_name: 'Synthetic', last_name: 'Fixture',
      email: `${ids.customer}@example.invalid`, phone: `fx-${ids.customer.slice(0, 12)}`, address_line1: '100 Test Lane',
      city: 'Bradenton', state: 'FL', zip: '34205', active: true, pipeline_stage: 'active_customer', billing_mode: 'per_visit' });
    await trx('scheduled_services').insert({ id: ids.visit, customer_id: ids.customer, technician_id: ids.technician,
      service_id: catalog.pest_general_quarterly.id, service_type: 'Quarterly Pest Control Service',
      scheduled_date: etDateString(addETDays(new Date(), 14)), window_start: '11:00', window_end: '13:00',
      estimated_duration_minutes: 60, is_recurring: true, recurring_pattern: 'quarterly', estimated_price: 117, status: 'pending' });
  });
  afterEach(async () => {
    delete process.env.GATE_MUD_DAUBER_ADDON;
    if (trx) await trx.rollback();
  });
  afterAll(async () => { await database?.destroy(); });

  const visit = () => trx('scheduled_services').where({ id: ids.visit }).first();
  const lines = () => trx('scheduled_service_addons').where({ scheduled_service_id: ids.visit });
  const customerSets = (count, was) => nestAddon.setCustomerNests({ visitId: ids.visit, customerId: ids.customer, count, was });
  const techSets = (count, was, req = {}) => nestAddon.setRemovedNests({ params: { id: ids.visit }, body: { count, was }, techRole: 'technician', technicianId: ids.technician, ...req });
  const change = (table, id, values) => trx(table).where({ id }).update(values);

  test('three picked and two removed: the invoice bills the visit and two nests', async () => {
    expect(await nestAddon.nestField(ids.visit)).toEqual({ nests: { count: 0, unitPrice: 10, max: 20 } });
    await customerSets(3, 0);
    expect(Number((await visit()).estimated_price)).toBe(147);
    expect(await lines()).toEqual([expect.objectContaining({ service_name: 'Mud Dauber Nest Removal (3 nests)',
      service_key_snapshot: 'mud_dauber_removal', recurring_pattern: 'one_time' })]);

    await change('scheduled_services', ids.visit, { status: 'on_site' });
    const { treatmentAddons } = await treatmentAddonsContextField(trx, ids.visit);
    expect(treatmentAddons[0].nests).toEqual({ visitId: ids.visit, count: 3, unitPrice: 10, max: 20 });
    await techSets(2, 3);
    expect(Number((await visit()).estimated_price)).toBe(137);

    const { lineItems } = await InvoiceService.buildLineItemsForScheduledService(ids.visit, { database: trx });
    expect(lineItems.map((line) => [line.description, Number(line.amount ?? line.quantity * line.unit_price)])).toEqual([
      ['Quarterly Pest Control Service', 117], ['Mud Dauber Nest Removal (2 nests)', 20]]);
  });

  test('not done: the nests come off the price and the rest of the visit still bills', async () => {
    await customerSets(3, 0);
    await techSets(0, 3);
    expect(Number((await visit()).estimated_price)).toBe(117);
    const [line] = await lines();
    const review = await evaluateAddOnBillingReview({ knex: trx, serviceId: ids.visit, completionInput: { body: {
      treatmentAddonCheckEnforced: true, treatmentAddonOutcomes: [{ id: line.id, status: 'not_done' }] } } });
    expect(review).toMatchObject({ hold: false, skippedRows: [expect.objectContaining({ id: line.id })] });
  });

  test('a skipped add-on whose price is still on the visit holds the bill', async () => {
    await customerSets(3, 0);
    const [line] = await lines();
    const review = await evaluateAddOnBillingReview({ knex: trx, serviceId: ids.visit, completionInput: { body: {
      treatmentAddonCheckEnforced: true, treatmentAddonOutcomes: [{ id: line.id, status: 'not_done' }] } } });
    expect(review.hold).toBe(true);
  });

  test('the customer takes them off again: the line goes and the price returns', async () => {
    await customerSets(3, 0);
    await customerSets(0, 3);
    expect(await lines()).toEqual([]);
    expect(Number((await visit()).estimated_price)).toBe(117);
  });

  test('a second screen showing an old count is refused, and asking twice is one change', async () => {
    await customerSets(3, 0);
    await expect(customerSets(5, 0)).rejects.toMatchObject({ status: 409, code: 'CHANGED' });
    await expect(customerSets(3, 0)).resolves.toMatchObject({ count: 3 });
    expect(Number((await visit()).estimated_price)).toBe(147);
  });

  test.each([[-1], [21], [1.5], ['3'], [undefined]])('a count of %p is refused', async (count) => {
    await expect(customerSets(count, 0)).rejects.toMatchObject({ status: 400 });
  });

  // Every visit whose own price is not billed to this customer when it is completed.
  test.each([
    ['a monthly membership', () => change('customers', ids.customer, { billing_mode: 'monthly_membership', waveguard_tier: 'Gold', monthly_rate: 60 })],
    ['an annual prepay', () => change('customers', ids.customer, { billing_mode: 'annual_prepay' })],
    ['a closed account', () => change('customers', ids.customer, { active: false })],
    ['a free callback', () => change('scheduled_services', ids.visit, { is_callback: true })],
    ['a visit with no price', () => change('scheduled_services', ids.visit, { estimated_price: null })],
    ['a visit already paid', () => change('scheduled_services', ids.visit, { prepaid_amount: 117 })],
    ['a first visit whose frozen price sets the plan', () => change('scheduled_services', ids.visit, { recurring_template_overrides: JSON.stringify({ anchored_split_per_visit: 117 }) })],
    ['a first visit whose edited price sets the plan', () => change('scheduled_services', ids.visit, { recurring_template_overrides: JSON.stringify({ estimated_price: 117 }) })],
    ['another service', () => change('scheduled_services', ids.visit, { service_id: catalog.mud_dauber_removal.id })],
    ['a rodent visit with pest in its name', () => change('scheduled_services', ids.visit, { service_id: null, service_type: 'Rodent Pest Control Service' })],
    ['a visit under way', () => change('scheduled_services', ids.visit, { status: 'en_route' })],
    ['a mud dauber line the office priced', () => trx('scheduled_service_addons').insert({ scheduled_service_id: ids.visit,
      service_name: 'Mud Dauber Nest Removal', service_key_snapshot: 'mud_dauber_removal', estimated_price: 150 })],
  ])('not offered on %s, and a direct request changes nothing', async (_name, arrange) => {
    await arrange();
    const before = await visit();
    expect(await nestAddon.nestField(ids.visit)).toEqual({});
    await expect(customerSets(2, 0)).rejects.toMatchObject({ status: 409 });
    expect((await visit()).estimated_price).toBe(before.estimated_price);
  });

  test('a pest visit booked by name, with no catalog service, is offered them', async () => {
    await change('scheduled_services', ids.visit, { service_id: null });
    expect(await nestAddon.nestField(ids.visit)).toHaveProperty('nests');
  });

  test('switched off: not offered, refused, and nests already added stay', async () => {
    await customerSets(3, 0);
    delete process.env.GATE_MUD_DAUBER_ADDON;
    expect(await nestAddon.nestField(ids.visit)).toEqual({});
    await expect(customerSets(1, 3)).rejects.toMatchObject({ status: 404 });
    await techSets(1, 3);
    expect(Number((await visit()).estimated_price)).toBe(127);
  });

  test('another technician, a finished visit and a visit with no nests are refused', async () => {
    await expect(techSets(1, 0)).rejects.toMatchObject({ status: 409 });
    await customerSets(3, 0);
    await expect(techSets(1, 3, { technicianId: randomUUID() })).rejects.toMatchObject({ status: 404 });
    await change('scheduled_services', ids.visit, { status: 'completed' });
    await expect(techSets(1, 3)).rejects.toMatchObject({ status: 409 });
    expect(Number((await visit()).estimated_price)).toBe(147);
  });

  test('the appointment link: the page carries the offer, the change saves, and a wrong or closed link is a 404', async () => {
    process.env.GATE_APPOINTMENT_PAGE = 'true';
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/a', require('../routes/appointment-public'));
    const server = app.listen(0);
    const call = async (path, body) => {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/a/${path}`, body && { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return [res.status, await res.json()];
    };
    const token = 'a1'.repeat(32);
    await change('scheduled_services', ids.visit, { reschedule_token: token });
    try {
      expect((await call(token))[1].nests).toEqual({ count: 0, unitPrice: 10, max: 20 });
      expect(await call(`${token}/nests`, { count: 2, was: 0 })).toEqual([200, { nests: { count: 2, unitPrice: 10, max: 20 } }]);
      expect((await call(`${'b2'.repeat(32)}/nests`, { count: 1, was: 0 }))[0]).toBe(404);
      delete process.env.GATE_MUD_DAUBER_ADDON;
      const dark = await Promise.all(Array.from({ length: 12 }, () => call(`${token}/nests`, { count: 5, was: 2 })));
      expect(new Set(dark.map(([status]) => status))).toEqual(new Set([404]));
      process.env.GATE_MUD_DAUBER_ADDON = 'true';
      await change('customers', ids.customer, { active: false });
      expect((await call(`${token}/nests`, { count: 5, was: 2 }))[0]).toBe(404);
    } finally { await new Promise((done) => { server.close(done); }); }
    expect(Number((await visit()).estimated_price)).toBe(137);
  });

  test('nests on a plan\'s first visit do not change what its later visits cost', async () => {
    const { calculateStoredVisitFinancials, resolveSeriesExtensionPriceTemplate } = require('../routes/admin-schedule')._test;
    await customerSets(3, 0);
    const template = await resolveSeriesExtensionPriceTemplate(trx, ids.visit, await visit());
    expect(calculateStoredVisitFinancials(template, [], await lines()).price).toBe(117);
  });

  test('another customer cannot change the visit', async () => {
    await expect(nestAddon.setCustomerNests({ visitId: ids.visit, customerId: randomUUID(), count: 2, was: 0 })).rejects.toMatchObject({ status: 409 });
  });
});
