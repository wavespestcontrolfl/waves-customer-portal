// The margin of a price not yet sold, on the migrated database (one rolled-back transaction per test).
// Prices, homes and visits are made up. No network, no spend, no customer.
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
const pricingEngine = require('../services/pricing-engine');
const { getQuoteMargin } = require('../services/quote-margin');
const { executeProcurementTool } = require('../services/intelligence-bar/procurement-tools');

jest.setTimeout(60000);
const NOW = new Date('2026-12-28T17:00:00Z');
const MICROS = 'LESCO Nutra-TECH T&O Micronutrient Package'; // the whole-lawn product of November, December and January: 6 fl oz
const SAVED = ['GATE_LAWN_V13', 'GATE_TECH_COST_RATES'].map((name) => [name, process.env[name]]);

postgres('the margin of a proposed price (live Postgres)', () => {
  let database;
  let trx;

  beforeAll(async () => {
    const target = new URL(process.env.DATABASE_URL);
    // This worktree's OWN QA database, never another checkout's: the managed runner sets both marks and names
    // the database after the worktree id. Or CI's database.
    const worktreeId = String(process.env.WAVES_WORKTREE_ID || '').replaceAll('-', '');
    const privateQa = process.env.WAVES_LOCAL_DEV === '1' && /^[a-f0-9]{32}$/.test(worktreeId) && target.pathname === `/waves_qa_${worktreeId}`;
    const ci = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(target.hostname) && target.pathname === '/waves_test';
    if (!privateQa && !ci) throw new Error("Use this worktree's private QA database or the isolated CI database");
    // The driver copies every query parameter of a connection string into its settings: refuse a URL with a query
    // and build the pool from the parts this guard read.
    if (target.search) throw new Error('DATABASE_URL must not carry query parameters');
    database = require('knex')({
      client: 'pg',
      connection: {
        host: target.hostname,
        port: target.port ? Number(target.port) : undefined,
        user: decodeURIComponent(target.username) || undefined,
        password: decodeURIComponent(target.password) || undefined,
        database: target.pathname.slice(1),
      },
      pool: { min: 0, max: 2 },
    });
  });
  afterAll(async () => { if (database) await database.destroy(); });
  beforeEach(async () => {
    process.env.GATE_LAWN_V13 = 'true';
    process.env.GATE_TECH_COST_RATES = 'false';
    trx = await database.transaction();
    mockConnection = trx;
    await trx('job_costs').del();
    // $32 a package, so the 2.5 gallon jug (320 fl oz) is 10 cents an ounce.
    await trx('products_catalog').update({ best_price: 32, cost_per_unit: null });
    for (const [key, value] of [['global_labor_rate', 30], ['global_drive_time', 20], ['global_admin_annual', 60]]) {
      await trx('pricing_config').where({ config_key: key }).update({ data: JSON.stringify({ value }), updated_at: '2026-11-02T17:00:00Z' });
    }
    await pricingEngine.syncConstantsFromDB(trx);
    const own = await trx('products_catalog').where({ name: MICROS }).first();
    await trx('service_product_usage').where({ service_type: 'Quarterly Pest Control' }).del();
    await trx('service_product_usage').insert({ service_type: 'Quarterly Pest Control', product_id: own.id, usage_amount: 20, usage_unit: 'fl_oz' });
  });
  afterEach(async () => {
    await trx.rollback();
    for (const [name, value] of SAVED) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  });

  const quote = (asked) => getQuoteMargin(trx, { serviceType: 'Quarterly Pest Control', price: 100, visitsPerYear: 4, months: [12], sizes: {}, ...asked }, { now: NOW });
  const visit = async (service_type, costs, booking = {}) => {
    const [customer_id, id] = [randomUUID(), randomUUID()];
    await trx('customers').insert({ id: customer_id, first_name: 'Sample', last_name: 'Customer', phone: '+19415550142' });
    await trx('scheduled_services').insert({ id, customer_id, service_type, status: 'completed', scheduled_date: '2026-12-01', ...booking });
    const [record] = await trx('service_records').insert({ customer_id, service_type, status: 'completed', scheduled_service_id: id, service_date: '2026-12-01' }).returning('id');
    await trx('job_costs').insert({ customer_id, scheduled_service_id: id, service_record_id: record.id, service_date: '2026-12-01', service_type, labor_cost: 0, drive_cost: 0, products_cost: 0,
      total_cost: costs.products_cost || 0, charged_on_job_minutes: 30, charged_drive_minutes: 0, products_used: '[]', ...costs });
  };

  it('adds up labor, drive, products and the office fee, and says where each came from', async () => {
    const answer = await quote();
    // 30 minutes and 20 driving at $30, 20 fl oz at 10 cents, $60 a year over 4 visits.
    expect(answer.cost_per_visit).toEqual({ labor: 15, drive: 10, products: 2, office_fee: 15, total: 42, return_visits: null });
    expect(answer).toMatchObject({ margin_pct: 58, margin_after_return_visits_pct: null, review_line_pct: 35 });
    expect(answer.where_from).toMatchObject({ labor_rate_per_hour: 30, drive_minutes: 20, office_fee_per_year: 60, products: 'stored amounts for Quarterly Pest Control',
      settings_last_changed: { 'labor rate': '2026-11-02', 'drive time': '2026-11-02', 'office fee': '2026-11-02' } });
    expect(answer.where_from.product_prices).toMatchObject([{ product: MICROS, price: 32 }]);
  });

  it('puts the whole yearly office fee on a one-time job and says so', async () => {
    const answer = await quote({ visitsPerYear: 1 });
    expect(answer.cost_per_visit.office_fee).toBe(60);
    expect(answer.notes.join(' ')).toContain('whole yearly office fee');
  });

  it('spreads the free return visits over the paid ones, in a margin of their own', async () => {
    await visit('Quarterly Pest Control Service', { revenue: 100 });
    await visit('Quarterly Pest Control Service', { revenue: 100 });
    await visit('Pest Control Re-Service', { revenue: 0, products_cost: 8 }, { is_callback: true });
    const { cost_per_visit: cost, margin_pct: margin, margin_after_return_visits_pct: after } = await quote();
    expect(margin).toBe(58);
    expect(cost.return_visits).toBeGreaterThan(8 / 2);
    expect(after).toBeCloseTo(58 - cost.return_visits, 1);
  });

  it('counts a return visit with no known cost as the others, and gives no figure when none is known', async () => {
    await visit('Quarterly Pest Control Service', { revenue: 100 });
    await visit('Pest Control Re-Service', { revenue: 0 }, { is_callback: true }); // nothing logged
    const unknown = await quote();
    expect(unknown).toMatchObject({ margin_pct: 58, margin_after_return_visits_pct: null, cost_per_visit: { return_visits: null } });
    expect(unknown.notes.join(' ')).toContain('1 of those return visits have no known cost');
    await visit('Pest Control Re-Service', { revenue: 0, products_cost: 8 }, { is_callback: true });
    const both = (await quote()).cost_per_visit.return_visits;
    await trx('job_costs').where({ products_cost: 0, revenue: 0 }).update({ products_cost: 8, total_cost: 8 });
    expect(both).toBe((await quote()).cost_per_visit.return_visits); // two of the known one
  });

  it('never takes the products of another service in the same row of Margins', async () => {
    await visit('Palm Injection Service', { revenue: 90, products_cost: 40 });
    const shrub = { serviceType: 'Tree & Shrub Care', visitsPerYear: 6 };
    expect(await quote(shrub)).toMatchObject({ margin_pct: null, cost_per_visit: { products: null } });
    await visit('Bi-Monthly Tree & Shrub Care Service', { revenue: 90, products_cost: 7 });
    expect((await quote(shrub)).cost_per_visit.products).toBe(7);
  });

  it('prices a lawn by the program step of each month, for its size', async () => {
    const one = await quote({ serviceType: 'Lawn Care', visitsPerYear: 12, months: [12], sizes: { lawn: 5000 } });
    expect(one.cost_per_visit.products).toBe(3); // 6 fl oz for 1,000 sq ft
    const two = await quote({ serviceType: 'Lawn Care', visitsPerYear: 12, months: [7, 12], sizes: { lawn: 5000 } });
    const july = two.by_month.find(({ month }) => month === 7).products; // 1.0 lb of 0-0-50 for 1,000 sq ft, on this plan only
    expect(july).toBeGreaterThan(0);
    expect(two.by_month.find(({ month }) => month === 12).products).toBe(3);
    expect(two.cost_per_visit.products).toBeCloseTo((july + 3) / 2, 1);
    const six = await quote({ serviceType: 'Lawn Care', visitsPerYear: 6, months: [7], sizes: { lawn: 5000 } });
    expect(six.cost_per_visit.products).toBe(0); // the scout visit
  });

  it('prices a nine-visit lawn by its round, not by the month', async () => {
    const lawn = { serviceType: 'Lawn Care', sizes: { lawn: 5000 }, visitsPerYear: 9 };
    const usesStonewall = async (asked) => (await quote({ ...lawn, ...asked })).where_from.product_prices.some(({ product }) => /Stonewall 0\.37%/.test(product));
    // February 15 is round 2, which takes the April step; April 15 is round 3, which takes February's.
    expect(await usesStonewall({ months: [2] })).toBe(true);
    expect(await usesStonewall({ months: [4] })).toBe(false);
    expect(await usesStonewall({ months: [2], visitsPerYear: 12 })).toBe(false);
    const [nine, twelve] = [await quote({ ...lawn, months: [2] }), await quote({ ...lawn, months: [2], visitsPerYear: 12 })];
    expect(nine.notes.join(' ')).toContain('goes by rounds');
    expect(twelve.notes.join(' ')).not.toContain('goes by rounds');
    const commercial = await quote({ ...lawn, serviceType: 'Commercial Lawn Care', visitsPerYear: 9 });
    expect(commercial.notes.join(' ')).not.toContain('goes by rounds');
  });

  it("takes a mosquito plan's own list by its visits a year", async () => {
    const from = async (visitsPerYear) => (await quote({ serviceType: 'Mosquito Control Service', visitsPerYear, sizes: { lot: 10000 } })).where_from.products;
    expect((await quote({ serviceType: 'Mosquito Control Service', visitsPerYear: 12 })).notes.join(' ')).toContain('No size was given');
    expect(await from(12)).toContain('Monthly Plan');
    expect(await from(9)).toContain('Seasonal Plan');
    expect(await from(1)).toContain('Essential Barrier');
  });

  it('leaves a finished visit out of the average when a product on it has no cost', async () => {
    const shrub = { serviceType: 'Tree & Shrub Care', visitsPerYear: 6 };
    await visit('Tree & Shrub Care Service', { revenue: 90, products_cost: 0 });
    expect(await quote(shrub)).toMatchObject({ margin_pct: null, cost_per_visit: { products: null } });
    await visit('Tree & Shrub Care Service', { revenue: 90, products_cost: 7 });
    const answer = await quote(shrub);
    expect(answer.cost_per_visit.products).toBe(7);
    expect(answer.notes.join(' ')).toContain('1 finished visits are left out');
  });

  it('gives no margin when a cost is not known', async () => {
    await trx('products_catalog').where({ name: MICROS }).update({ best_price: null });
    const noPrice = await quote();
    expect(noPrice).toMatchObject({ margin_pct: null, margin_after_return_visits_pct: null, cost_per_visit: { products: null, total: null } });
    expect(noPrice.notes.join(' ')).toContain(MICROS);
    const noTime = await quote({ serviceType: 'Termite Trenching' });
    expect(noTime.margin_pct).toBeNull();
    expect(noTime.notes.join(' ')).toContain('minutes_on_job');
  });

  it('uses the average of finished visits for a service with no list, and says how few there were', async () => {
    await visit('Tree & Shrub Care Service', { revenue: 90, products_cost: 7 });
    const answer = await quote({ serviceType: 'Tree & Shrub Care', visitsPerYear: 6 });
    expect(answer.cost_per_visit.products).toBe(7);
    expect(answer.where_from.products).toMatch(/^average of 1 finished Tree & Shrub Care visits/);
    expect(answer.notes.join(' ')).toContain('fewer than 10');
  });

  it('answers through the look-up, for this month when none is named', async () => {
    const answer = await executeProcurementTool('quote_margin', { service_type: 'Quarterly Pest Control', price_per_visit: 100, visits_per_year: 4 });
    expect(answer).toMatchObject({ service: 'Pest', margin_pct: 58 });
    expect(answer.by_month).toHaveLength(1);
  });
});
