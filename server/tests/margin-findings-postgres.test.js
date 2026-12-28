// What to check on the Margins screen, on real PostgreSQL (one rolled-back transaction per test). All names and numbers are synthetic.
// No network, no spend, no customer. CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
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
const { getMarginFindings } = require('../services/margin-findings');

jest.setTimeout(60000);
const NOW = new Date('2026-12-28T17:00:00Z');

postgres('what to check on the margins (live Postgres)', () => {
  let database;
  let trx;

  const customer = async (first_name) => {
    const id = randomUUID();
    await trx('customers').insert({ id, first_name, last_name: 'Sample', phone: '+19415550142', zip: '34201' });
    return id;
  };
  const done = async (customer_id, service_date, costs = {}, fields = {}) => {
    const scheduled_service_id = randomUUID();
    const service_type = fields.service_type || 'Wildlife Removal';
    await trx('scheduled_services').insert({ id: scheduled_service_id, customer_id, scheduled_date: service_date, service_type, status: 'completed', ...fields });
    await trx('job_costs').insert({ scheduled_service_id, customer_id, service_date, service_type, labor_cost: 0, drive_cost: 0, products_cost: 0, total_cost: costs.products_cost || 0, revenue: 100, products_used: '[]', charged_on_job_minutes: 60, charged_drive_minutes: 0, ...costs });
    return scheduled_service_id;
  };
  const bill = async (customer_id, fields = {}) => {
    const id = randomUUID();
    await trx('invoices').insert({ id, customer_id, invoice_number: `T-${id.slice(0, 8)}`, token: randomUUID(), status: 'paid', total: 100, subtotal: 100, tax_amount: 0, created_at: '2026-12-10T15:00:00Z', ...fields });
    return id;
  };
  const read = async () => new Map((await getMarginFindings(trx, { now: NOW })).findings.map((finding) => [finding.key, finding]));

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

  it('names a paid visit that cost more than it billed, and a free return, of the last 7 finished days only', async () => {
    const id = await customer('Low');
    await done(id, '2026-12-27', { products_cost: 90 }); // $30 labor + $90 against $100
    await done(id, '2026-12-26', { products_cost: 60 }); // made $10
    await done(id, '2026-12-25', { products_cost: 74 }); // $4 short: not worth a look
    await done(id, '2026-12-20', { products_cost: 500 });
    await done(id, '2026-12-28', { products_cost: 500 }); // today: its costs can still change
    await done(id, '2026-12-23', { revenue: 0, products_cost: 8 }, { service_type: 'Pest Control Re-Service', is_callback: true });
    const found = await read();
    expect([...found.keys()]).toEqual(['returns', 'lost']); // most dollars first
    expect(found.get('lost')).toMatchObject({ dollars: 20, rows: [{ customerId: id, name: 'Low Sample', day: '2026-12-27', dollars: 20 }] });
    expect(found.get('returns')).toMatchObject({ dollars: 38, rows: [{ day: '2026-12-23', dollars: 38 }] });
  });

  it('names a visit whose planned product went over the plan, and not while that product has no price', async () => {
    const id = await customer('Over');
    const product_id = randomUUID();
    await trx('products_catalog').insert({ id: product_id, name: 'Sample Spray', category: 'insecticide', inventory_unit: 'fl_oz', cost_per_unit: 0.1, cost_unit: 'fl_oz' });
    await trx('service_product_usage').where({ service_type: 'Quarterly Pest Control' }).del();
    await trx('service_product_usage').insert({ service_type: 'Quarterly Pest Control', product_id, usage_amount: 2, usage_unit: 'fl_oz', updated_at: '2026-12-10T17:00:00Z' });
    const service_type = 'Quarterly Pest Control Service';
    const visit = await done(id, '2026-12-26', { products_cost: 9, products_used: JSON.stringify([{ product_id, product_name: 'Sample Spray', qty: 90, unit: 'fl_oz', line: 9 }]) }, { service_type });
    const [record] = await trx('service_records').insert({ customer_id: id, scheduled_service_id: visit, service_type, service_date: '2026-12-26', status: 'completed' }).returning('id');
    await trx('job_costs').where({ scheduled_service_id: visit }).update({ service_record_id: record.id });
    expect((await read()).get('products')).toMatchObject({ dollars: 8.8, rows: [{ customerId: id, service: 'Pest', dollars: 8.8 }] }); // $9 used, 20 cents planned
    await trx('products_catalog').where({ id: product_id }).update({ cost_per_unit: null });
    expect((await read()).has('products')).toBe(false);
  });

  it('names a paid year booked too high, and a commercial bill with no tax, with the record to open', async () => {
    const [prepaid, shop] = [await customer('Year'), await customer('Shop')];
    const prepay_invoice_id = await bill(prepaid, { total: 400, created_at: '2026-06-01T15:00:00Z' });
    await trx('annual_prepay_terms').insert({ customer_id: prepaid, prepay_invoice_id, status: 'active', prepay_amount: 400, term_start: '2026-06-01', term_end: '2027-05-31', coverage_visit_count: 4, coverage_service_type: 'Quarterly Pest Control Service' });
    await done(prepaid, '2026-06-01', { revenue: 400 }, { service_type: 'Quarterly Pest Control Service' });
    await done(prepaid, '2026-09-01', { revenue: 100 }, { service_type: 'Quarterly Pest Control Service' });
    await trx('customers').where({ id: shop }).update({ property_type: 'commercial' });
    const invoiceId = await bill(shop, { service_type: 'Quarterly Pest Control Service' });
    const found = await read();
    expect(found.get('prepaid')).toMatchObject({ dollars: 300, rows: [{ customerId: prepaid, day: '2026-06-01', dollars: 300 }] });
    expect(found.get('tax').rows).toMatchObject([{ customerId: shop, invoiceId, day: '2026-12-10', dollars: 7 }]);
  });
});
