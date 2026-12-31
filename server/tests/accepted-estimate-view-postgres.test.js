/**
 * Real migrated PostgreSQL, synthetic records, rolled back after every test: what an accepted estimate says was agreed,
 * held against what the close-out says the customer's next visit bills.
 */
const { randomUUID } = require('node:crypto');
const { testPhone } = require('./helpers/test-phone');
const { acceptedEstimateView } = require('../services/accepted-estimate-view');
const { etDateString } = require('../utils/datetime-et');

const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
const inDays = (days) => etDateString(new Date(Date.now() + days * 86400000));

jest.setTimeout(30000); // the first read loads the billing modules

postgres('acceptedEstimateView (PostgreSQL)', () => {
  let database;
  let trx;
  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Use a disposable local database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => { trx = await database.transaction(); });
  afterEach(async () => { await trx.rollback(); });
  afterAll(async () => { await database.destroy(); await require('../models/db').destroy(); });

  // An authored itemization: the lines are the stored ones, whatever the pricing engine does later.
  const program = (service, label, price, frequency) => ({ service, label, pricePerApplication: price, frequencyPerYear: frequency });
  async function sale({ customer = {}, programs = [program('pest', 'Pest Control', 94, 4)], monthly = 31.33, data = {}, ...columns } = {}) {
    const customerId = randomUUID();
    await trx('customers').insert({
      id: customerId, first_name: 'Fixture', last_name: 'Customer', phone: testPhone(),
      billing_mode: 'per_application', ...customer,
    });
    const [estimate] = await trx('estimates').insert({
      id: randomUUID(), customer_id: customerId, customer_name: 'Fixture Customer', status: 'accepted', token: randomUUID(),
      accepted_at: new Date(), price_locked_by: 'manual_accept', monthly_total: monthly, annual_total: monthly * 12, onetime_total: 0,
      estimate_data: JSON.stringify({ proposal: { enabled: true, programs }, ...data }), ...columns,
    }).returning('*');
    return { customerId, estimate };
  }
  async function visit({ customerId, estimate }, over = {}) {
    const [row] = await trx('scheduled_services').insert({
      id: randomUUID(), customer_id: customerId, source_estimate_id: estimate.id, service_type: 'Pest Control',
      scheduled_date: inDays(5), status: 'confirmed', is_recurring: true, estimated_price: 94, ...over,
    }).returning('*');
    return row;
  }
  const read = ({ estimate }) => acceptedEstimateView(estimate, { recurringMode: 'per_application' }, { knex: trx });

  test('a visit billed at the agreed price matches', async () => {
    const sold = await sale();
    await visit(sold);
    const view = await read(sold);
    expect(view.agreed.lines).toEqual([{ label: 'Pest Control', amount: 94, unit: 'per_application', visitsPerYear: 4 }]);
    expect(view.billed.visits).toEqual([expect.objectContaining({ date: inDays(5), kind: 'invoice', amount: 94, agreedAmount: 94, differs: false })]);
  });

  test('a visit billed at another price is flagged, and only the next open visit is read', async () => {
    const sold = await sale();
    await visit(sold, { scheduled_date: inDays(-90), status: 'completed', estimated_price: 1 });
    await visit(sold, { scheduled_date: inDays(2), status: 'cancelled', estimated_price: 2 });
    await visit(sold, { estimated_price: 104 });
    await visit(sold, { scheduled_date: inDays(95), estimated_price: 94 });
    const view = await read(sold);
    expect(view.billed.visits).toEqual([expect.objectContaining({ amount: 104, agreedAmount: 94, differs: true })]);
  });

  test('each service is held against its own line', async () => {
    const sold = await sale({ programs: [program('pest', 'Pest Control', 94, 4), program('lawn', 'Lawn Care', 56.4, 9)] });
    await visit(sold);
    await visit(sold, { service_type: 'Lawn Care', scheduled_date: inDays(6), estimated_price: 60 });
    const [pest, lawn] = (await read(sold)).billed.visits;
    expect(pest).toMatchObject({ agreedAmount: 94, differs: false });
    expect(lawn).toMatchObject({ agreedAmount: 56.4, amount: 60, differs: true });
  });

  test("a multi-service visit billing the plan's combined fee is shown and not flagged", async () => {
    const sold = await sale({
      customer: { per_application_fee: 150.4 },
      programs: [program('pest', 'Pest Control', 94, 4), program('lawn', 'Lawn Care', 56.4, 9)],
    });
    await visit(sold, { estimated_price: null });
    expect((await read(sold)).billed.visits[0]).toMatchObject({ amount: 150.4, agreedAmount: null, differs: null });
  });

  test('a visit with an add-on is shown and not flagged', async () => {
    const sold = await sale();
    const row = await visit(sold, { estimated_price: 120 });
    await trx('scheduled_service_addons').insert({ scheduled_service_id: row.id, service_name: 'Fire ant treatment' });
    expect((await read(sold)).billed.visits[0]).toMatchObject({ amount: 120, agreedAmount: null, differs: null });
  });

  test('a monthly rate is compared only when this is the one accepted recurring estimate', async () => {
    const sold = await sale({ customer: { billing_mode: 'monthly_membership', monthly_rate: 45, waveguard_tier: 'Bronze' }, monthly: 41 });
    expect((await read(sold)).billed.monthly).toEqual({ amount: 45, agreedAmount: 41, differs: true });
    await trx('estimates').insert({
      id: randomUUID(), customer_id: sold.customerId, customer_name: 'Fixture Customer', status: 'accepted', token: randomUUID(), monthly_total: 4,
    });
    expect((await read(sold)).billed.monthly).toEqual({ amount: 45, agreedAmount: null, differs: null });
  });

  test("a monthly plan's rate is never held against a per-application price", async () => {
    const sold = await sale({ customer: { billing_mode: 'monthly_membership', monthly_rate: 41, waveguard_tier: 'Bronze' }, monthly: 41 });
    await visit(sold, { estimated_price: null });
    expect((await read(sold)).billed.visits[0]).toMatchObject({ kind: 'invoice', amount: 41, agreedAmount: null, differs: null });
    // Once that month's dues are in, the plan covers the visit and it has no price of its own.
    await trx('payments').insert({ customer_id: sold.customerId, amount: 41, status: 'paid', payment_date: inDays(5), description: 'WaveGuard Monthly' });
    expect((await read(sold)).billed.visits[0]).toMatchObject({ kind: 'covered_membership', amount: null, agreedAmount: null, differs: null });
  });

  test('a commercial pest program is held against the commercial visit it booked', async () => {
    const sold = await sale({ programs: [program('pest', 'Interior pest service', 81.67, 12)] });
    await visit(sold, { service_type: 'Commercial Pest Control', estimated_price: 100 });
    expect((await read(sold)).billed.visits[0]).toMatchObject({ amount: 100, agreedAmount: 81.67, differs: true });
  });

  test('two commercial pest programs billed as one visit are not flagged', async () => {
    const sold = await sale({ programs: [program('pest', 'Interior pest service', 81.67, 12), program('pest', 'Exterior pest service', 40, 12)] });
    await visit(sold, { service_type: 'Commercial Pest Control', estimated_price: 121.67 });
    expect((await read(sold)).billed.visits[0]).toMatchObject({ amount: 121.67, agreedAmount: null, differs: null });
  });

  test('a customer who took the one-time option agreed to no recurring price', async () => {
    const monthlyCustomer = { billing_mode: 'monthly_membership', monthly_rate: 45, waveguard_tier: 'Bronze' };
    const data = { result: { manualDiscount: { amount: 50, label: 'Plan discount' } } };
    const recurring = await read(await sale({ data }));
    expect(recurring.agreed).toMatchObject({ monthlyAverage: 31.33, discount: { label: 'Plan discount', amount: 50 } });
    const { agreed, billed } = await read(await sale({ data, customer: monthlyCustomer, accepted_service_mode: 'one_time' }));
    expect(agreed).toMatchObject({ monthlyAverage: null, yearly: null, discount: null });
    expect(billed.monthly).toEqual({ amount: 45, agreedAmount: null, differs: null });
  });

  test('another estimate taken as a one-time job does not stop the monthly comparison', async () => {
    const sold = await sale({ customer: { billing_mode: 'monthly_membership', monthly_rate: 45, waveguard_tier: 'Bronze' }, monthly: 41 });
    await trx('estimates').insert({
      id: randomUUID(), customer_id: sold.customerId, customer_name: 'Fixture Customer', status: 'accepted', token: randomUUID(), monthly_total: 4, accepted_service_mode: 'one_time',
    });
    expect((await read(sold)).billed.monthly).toEqual({ amount: 45, agreedAmount: 41, differs: true });
  });

  test('a visit that already has an invoice is billed by that invoice, not by its row price', async () => {
    const sold = await sale();
    const row = await visit(sold);
    const invoice = (status) => trx('invoices').insert({
      id: randomUUID(), customer_id: sold.customerId, scheduled_service_id: row.id, invoice_number: `FIX-${status}`, token: randomUUID(), status, total: 120, subtotal: 120, amount_paid: 0,
    });
    await invoice('void');
    expect((await read(sold)).billed.visits[0]).toMatchObject({ kind: 'invoice', amount: 94, differs: false });
    await invoice('sent');
    const { visits, invoices } = (await read(sold)).billed;
    expect(visits[0]).toMatchObject({ kind: 'invoiced', amount: null, agreedAmount: null, differs: null });
    expect(invoices).toEqual([expect.objectContaining({ number: 'FIX-sent', total: 120, due: 120 })]);
  });

  test('says who accepted it only when that is on record', async () => {
    const { ACCEPT_SOURCE } = require('../services/commercial-first-visit');
    const via = async ({ log, ...columns }) => {
      const sold = await sale(columns);
      if (log) await trx('activity_log').insert({ estimate_id: sold.estimate.id, action: 'estimate_manual_accept', ...log });
      return (await read(sold)).accepted.via;
    };
    const [staff] = await trx('technicians').insert({ id: randomUUID(), name: 'Fixture Staff' }).returning('id');
    expect(await via({ price_locked_by: 'customer_accept' })).toBe('customer');
    expect(await via({ log: { admin_user_id: staff.id, metadata: JSON.stringify({ source: 'verbal_yes' }) } })).toBe('staff');
    expect(await via({ log: { metadata: JSON.stringify({ source: ACCEPT_SOURCE }) } })).toBe('customer');
    // Accepted by a process with nobody on staff behind it, and a manual accept whose log row was never written.
    expect(await via({ log: { metadata: JSON.stringify({ source: 'phone_yes' }) } })).toBeNull();
    expect(await via({})).toBeNull();
  });

  test('lists the invoices of its visits without voided ones, and a settled one owes nothing', async () => {
    const sold = await sale();
    const billed = async (number, status, days) => {
      const row = await visit(sold, { scheduled_date: inDays(days), status: 'completed' });
      // Settling an invoice through Stripe leaves amount_paid at zero.
      await trx('invoices').insert({
        id: randomUUID(), customer_id: sold.customerId, scheduled_service_id: row.id, invoice_number: number, token: randomUUID(), status, total: 94, subtotal: 94, amount_paid: 0,
      });
    };
    await billed('FIX-VOID', 'void', -90);
    await billed('FIX-PAID', 'paid', -60);
    await billed('FIX-SENT', 'sent', -30);
    const due = Object.fromEntries((await read(sold)).billed.invoices.map((invoice) => [invoice.number, invoice.due]));
    expect(due).toEqual({ 'FIX-PAID': 0, 'FIX-SENT': 94 });
  });
});
