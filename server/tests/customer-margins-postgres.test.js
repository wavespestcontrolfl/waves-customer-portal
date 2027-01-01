// Margins by customer against real PostgreSQL (one rolled-back transaction per test): finished visits at their real cost, booked ones
// at plan, prepaid and discounted visits at what they really bill. All names and numbers are synthetic. No network, no spend, no customer.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
let mockConnection;
jest.mock('../models/db', () => new Proxy((...args) => mockConnection(...args), {
  get(_target, key) {
    const value = mockConnection?.[key];
    return typeof value === 'function' ? value.bind(mockConnection) : value;
  },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomUUID } = require('node:crypto');
const { getCustomerMargins } = require('../services/customer-margins');

jest.setTimeout(60000);
const NOW = new Date('2026-12-28T17:00:00Z');

postgres('margins by customer (live Postgres)', () => {
  let database;
  let trx;

  const customer = async (first_name) => {
    const id = randomUUID();
    await trx('customers').insert({ id, first_name, last_name: 'Sample', phone: '+19415550142' });
    return id;
  };
  const booked = async (customer_id, scheduled_date, fields = {}) => {
    const id = randomUUID();
    await trx('scheduled_services').insert({ id, customer_id, scheduled_date, service_type: 'Wildlife Removal', status: 'pending', estimated_price: 100, estimated_duration_minutes: 60, ...fields });
    return id;
  };
  const done = async (customer_id, service_date, costs, fields = {}) => {
    const service_type = fields.service_type || 'Wildlife Removal';
    const scheduled_service_id = await booked(customer_id, service_date, { ...fields, status: 'completed' });
    await trx('job_costs').insert({ scheduled_service_id, customer_id, service_date, service_type, labor_cost: 0, drive_cost: 0, products_cost: 0, total_cost: costs.products_cost || 0, revenue: 100, products_used: '[]', charged_on_job_minutes: 60, charged_drive_minutes: 0, ...costs });
  };
  const read = (year = 2026) => getCustomerMargins(trx, { year, now: NOW });

  beforeAll(() => {
    const target = new URL(process.env.DATABASE_URL);
    const worktreeId = String(process.env.WAVES_WORKTREE_ID || '').replaceAll('-', '');
    const privateQa = process.env.WAVES_LOCAL_DEV === '1' && /^[a-f0-9]{32}$/.test(worktreeId) && target.pathname === `/waves_qa_${worktreeId}`;
    const ci = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(target.hostname) && target.pathname === '/waves_test';
    if (!privateQa && !ci) throw new Error("Use this worktree's private QA database or the isolated CI database");
    if (target.search) throw new Error('DATABASE_URL must not carry query parameters');
    database = require('knex')({ client: 'pg', connection: { host: target.hostname, port: target.port ? Number(target.port) : undefined, user: decodeURIComponent(target.username) || undefined, password: decodeURIComponent(target.password) || undefined, database: target.pathname.slice(1) }, pool: { min: 0, max: 2 } });
  });
  afterAll(async () => { if (database) await database.destroy(); });
  beforeEach(async () => {
    trx = await database.transaction();
    mockConnection = trx;
    await trx('job_costs').del();
    await trx('scheduled_services').update({ status: 'cancelled' });
    await trx('pricing_config').insert({ config_key: 'global_labor_rate', name: 'Labor', category: 'global', data: JSON.stringify({ value: 30 }) }).onConflict('config_key').merge(['data']);
  });
  afterEach(() => trx.rollback());

  it('adds the finished visits at their real cost to the booked ones at plan', async () => {
    const id = await customer('Low');
    await done(id, '2026-11-01', { products_cost: 40 }); // $30 labor + $40
    await booked(id, '2026-12-30'); // $30 labor + $5 drive + the $40 this service averaged
    const { under, total, customers } = await read();
    expect(under).toHaveLength(1);
    expect(under[0]).toMatchObject({ id, name: 'Low Sample', visits: 2, ahead: 1, billed: 200, cost: 146, kept: 54, marginPct: 27 });
    expect(under[0].short).toBe(65.46); // $146 is 55% of $265.46, rounded up to the cent
    expect(total).toMatchObject({ billed: 200, cost: 146 });
    expect(customers).toBe(1);
  });

  it('plans one drive for a customer\'s visits of one day, and none for a cancelled, past or later visit', async () => {
    const id = await customer('Day');
    await booked(id, '2026-12-30', { estimated_price: 40 });
    await booked(id, '2026-12-30', { estimated_price: 40 });
    await booked(id, '2026-12-30', { status: 'cancelled' });
    await booked(id, '2026-12-01');
    await booked(id, '2027-01-02', { estimated_price: 500 });
    expect((await read()).under[0]).toMatchObject({ visits: 2, billed: 80, cost: 66 });
    expect((await read(2027)).total).toMatchObject({ visits: 1, ahead: 1, billed: 500, cost: 36 });
  });

  it('counts the discounts saved on the visits, and bills what is left after them', async () => {
    const id = await customer('Off');
    await booked(id, '2026-12-30', { estimated_price: 50, discount_dollars: 10, line_discount_dollars: 5 });
    expect((await read()).under[0]).toMatchObject({ billed: 50, discounts: 15 });
  });

  it('adds the work, products and discounts of a service booked inside the visit, and nothing for a line that is only a bill', async () => {
    const [plain, inside] = [await customer('Plain'), await customer('Inside')];
    await done(await customer('Past'), '2026-11-01', { products_cost: 12 }, { service_type: 'Seasonal Mosquito Control Service' });
    const pest = { service_type: 'Quarterly Pest Control Service', estimated_price: 10 };
    await booked(plain, '2026-12-30', pest);
    const visit = await booked(inside, '2026-12-30', pest);
    const line = (service_name, discount_dollars = null) => trx('scheduled_service_addons').insert({ scheduled_service_id: visit, service_name, estimated_price: 5, discount_dollars });
    await line('Seasonal Mosquito Control Service', 20);
    await line('Termite Bond Service (1-Year Term)');
    await line('Prior Unbilled Visit — Quarterly Pest Control Service');
    const { under } = await read();
    const of = (id) => under.find((row) => row.id === id);
    expect(of(inside).cost - of(plain).cost).toBeCloseTo(27, 2); // 30 minutes at $30 an hour and the $12 mosquito visits averaged; one drive
    expect(of(inside)).toMatchObject({ visits: 1, discounts: 20 });
  });

  it('lists a customer a hair under the target', async () => {
    const id = await customer('Hair');
    await done(id, '2026-11-01', { products_cost: 25.01 }); // 44.99%
    expect((await read()).under).toMatchObject([{ id, marginPct: 45, short: 0.02 }]);
  });

  it('keeps a customer at the target off the list, and one who was never billed out of the count', async () => {
    const [good, free] = [await customer('Good'), await customer('Free')];
    await done(good, '2026-11-01', { products_cost: 25 }); // $55 of $100: exactly 45%
    await done(free, '2026-11-01', { revenue: 0 }, { service_type: 'Waves Assessment', estimated_price: null });
    expect(await read()).toMatchObject({ customers: 1, under: [], unbilled: { customers: 1, cost: 30 }, total: { visits: 2, billed: 100, cost: 85 } });
  });

  it('bills a prepaid visit its share of the prepayment, not its price', async () => {
    const id = await customer('Prepaid');
    const invoice = randomUUID();
    await trx('invoices').insert({ id: invoice, customer_id: id, invoice_number: `T-${invoice.slice(0, 8)}`, token: randomUUID(), status: 'paid', total: 120, subtotal: 120, paid_at: NOW });
    const [term] = await trx('annual_prepay_terms').insert({ customer_id: id, prepay_invoice_id: invoice, status: 'active', prepay_amount: 120, term_start: '2026-06-01', term_end: '2027-05-31', coverage_visit_count: 4 }).returning('id');
    await booked(id, '2026-12-30', { annual_prepay_term_id: term.id || term, estimated_price: 100 });
    expect((await read()).total).toMatchObject({ visits: 1, billed: 30 });
  });
});
