/**
 * Real migrated PostgreSQL, synthetic records, rolled back after every test: what an accepted estimate says was agreed,
 * held against what the close-out says the customer's next visit bills.
 */
const { randomUUID } = require('node:crypto');
const { acceptedEstimateView } = require('../services/accepted-estimate-view');
const { etDateString } = require('../utils/datetime-et');

const postgres = process.env.DATABASE_URL ? describe : describe.skip;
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
  async function sale({ customer = {}, programs = [program('pest', 'Pest Control', 94, 4)], monthly = 31.33 } = {}) {
    const customerId = randomUUID();
    await trx('customers').insert({
      id: customerId, first_name: 'Fixture', last_name: 'Customer', phone: `+1941555${String(Math.random()).slice(2, 6)}`,
      billing_mode: 'per_application', ...customer,
    });
    const [estimate] = await trx('estimates').insert({
      id: randomUUID(), customer_id: customerId, customer_name: 'Fixture Customer', status: 'accepted', token: randomUUID(),
      accepted_at: new Date(), price_locked_by: 'manual_accept', monthly_total: monthly, annual_total: monthly * 12, onetime_total: 0,
      estimate_data: JSON.stringify({ proposal: { enabled: true, programs } }),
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
    expect(view.accepted).toMatchObject({ via: 'staff' });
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
