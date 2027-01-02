// The plan beside a finished lawn visit, on the program rows the migrations store (one rolled-back transaction per test).
// Prices, lawns and visits are made up. No network, no spend, no customer.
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
const { getRealMargins } = require('../services/real-margins');
const { pricedLawnProgram, productsAhead } = require('../services/planned-costs');
const { LAWN_V13_VERSION } = require('../services/lawn-program');

jest.setTimeout(60000);
const NOW = new Date('2026-12-28T17:00:00Z');
const MICROS = 'LESCO Nutra-TECH T&O Micronutrient Package'; // the whole-lawn product of November, December and January: 6 fl oz
const SAVED = ['GATE_LAWN_V13', 'GATE_TECH_COST_RATES'].map((name) => [name, process.env[name]]);

postgres('planned costs (live Postgres)', () => {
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
  });
  afterEach(async () => {
    await trx.rollback();
    for (const [name, value] of SAVED) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  });

  const product = (name) => trx('products_catalog').where({ name }).first();
  const missingIn = async () => [...(await pricedLawnProgram(trx)).steps.values()].flatMap((step) => step.missing);

  /** A finished visit of a service with a stored list; `used` is [product, dollars]. */
  const listed = async (service_type, date, used = [], booking = {}) => {
    const [customer_id, id] = [randomUUID(), randomUUID()];
    await trx('customers').insert({ id: customer_id, first_name: 'Sample', last_name: 'Customer', phone: '+19415550142' });
    await trx('scheduled_services').insert({ id, customer_id, service_type, status: 'completed', scheduled_date: date, ...booking });
    const [record] = await trx('service_records').insert({ customer_id, service_type, status: 'completed', scheduled_service_id: id, service_date: date }).returning('id');
    const products_used = used.map(([{ id: product_id, name }, line]) => ({ product_id, product_name: name, qty: 1, unit: 'fl_oz', line }));
    const products_cost = used.reduce((total, [, line]) => total + line, 0);
    await trx('job_costs').insert({ customer_id, scheduled_service_id: id, service_record_id: record.id, service_date: date, service_type, revenue: 100, labor_cost: 0, drive_cost: 8,
      products_cost, total_cost: 8 + products_cost, products_used: JSON.stringify(products_used), charged_on_job_minutes: 20, charged_drive_minutes: 20 });
  };
  const PEST = 'Quarterly Pest Control Service';
  const planOf = async (key) => (await getRealMargins(trx, { now: NOW })).services.find((service) => service.key === key).plan.products;
  /** The pest list, made up: 2 fl oz of the first product, $32 for 320 fl oz, in force since noon on December 10. */
  const pestList = async () => {
    const [own, other] = await Promise.all([product(MICROS), product('Heritage G')]);
    await trx('service_product_usage').where({ service_type: 'Quarterly Pest Control' }).del();
    await trx('service_product_usage').insert({ service_type: 'Quarterly Pest Control', product_id: own.id, usage_amount: 2, usage_unit: 'fl_oz', updated_at: '2026-12-10T17:00:00Z' });
    return [own, other];
  };

  /** A finished lawn visit; `used` is [product, dollars, the status and role its record gave it]. */
  const visit = async (date, { sqft = 5000, pattern = 'monthly', grass = 'st_augustine', version = LAWN_V13_VERSION, step = Number(date.slice(5, 7)), used = [] } = {}) => {
    const [customer_id, scheduled_service_id] = [randomUUID(), randomUUID()];
    await trx('customers').insert({ id: customer_id, first_name: 'Sample', last_name: 'Customer', phone: '+19415550142' });
    await trx('customer_turf_profiles').insert({ customer_id, track_key: grass, lawn_sqft: sqft });
    const base = { customer_id, service_type: 'Monthly Lawn Care Service', status: 'completed' };
    await trx('scheduled_services').insert({ ...base, id: scheduled_service_id, scheduled_date: date, recurring_pattern: pattern });
    const [record] = await trx('service_records').insert({ ...base, scheduled_service_id, service_date: date }).returning('id');
    const window = await trx('lawn_protocol_windows as w').join('lawn_protocols as p', 'p.id', 'w.lawn_protocol_id').where({ 'p.version': LAWN_V13_VERSION, 'p.grass_track': 'st_augustine', 'w.month': step }).first('w.id');
    const [done] = await trx('lawn_protocol_service_completions').insert({ service_record_id: record.id, scheduled_service_id, customer_id, protocol_version: version, lawn_protocol_window_id: window.id }).returning('id');
    for (const [{ id, name }, , status, role] of used) await trx('lawn_protocol_product_actuals').insert({ lawn_protocol_service_completion_id: done.id, product_id: id, product_name: name, status, role });
    const cost = used.reduce((total, [, dollars]) => total + dollars, 0);
    await trx('job_costs').insert({
      customer_id, scheduled_service_id, service_record_id: record.id, service_date: date, service_type: base.service_type, revenue: 100, labor_cost: 0, drive_cost: 8,
      products_cost: cost, total_cost: cost + 8, products_used: JSON.stringify(used.map(([{ id }, line]) => ({ product_id: id, qty: 1, unit: 'lb', unit_cost: line, line }))),
    });
  };
  const lawn = async () => (await getRealMargins(trx, { now: NOW })).services.find(({ key }) => key === 'lawn');

  it('every product the lawn program plans has a rate, a price and units that convert', async () => {
    const { visits, steps } = await pricedLawnProgram(trx);
    expect(visits).toHaveLength(12);
    expect(await missingIn()).toEqual([]);
    const free = [...steps.values()].filter((step) => !(step.per1000 > 0)).map((step) => step.month);
    expect(free).toEqual(['Jul']); // the scout visit
  });

  it('reads the whole lawn program in one look-up, and each month as a month on its own reads it, but for the yearly caps', async () => {
    const engine = require('../services/waveguard-plan-engine');
    const { LAWN_V13_ANY_GRASS_TRACK } = require('../services/lawn-program');
    const uncapped = (rows) => new Map([...rows].map(([id, { gates: { annualMaxApps: _max, ...gates }, annualCounter: _counter, ...row }]) => [id, { ...row, gates }]));
    const months = await engine.loadV13Program(trx, LAWN_V13_ANY_GRASS_TRACK);
    for (const { month } of (await pricedLawnProgram(trx)).visits) {
      const alone = await engine.loadV13RowsForMonth(trx, LAWN_V13_ANY_GRASS_TRACK, month);
      expect(alone.size).toBeGreaterThan(0);
      expect(uncapped(months.get(month))).toEqual(uncapped(alone)); // maps: rows that share a sort number come in any order
    }
    const asked = [];
    trx.on('query', ({ sql }) => asked.push(sql));
    await pricedLawnProgram(trx);
    expect(asked).toHaveLength(2); // the catalog and the program
    await trx('lawn_protocols').where({ status: 'staged' }).update({ status: 'archived' });
    await expect(pricedLawnProgram(trx)).rejects.toMatchObject({ code: 'lawn_v13_protocol_missing' });
  });

  it('names a planned product with no price, or a price its rate cannot be turned into', async () => {
    await trx('products_catalog').where({ name: MICROS }).update({ best_price: null });
    expect(new Set(await missingIn())).toEqual(new Set([MICROS]));
    await trx('products_catalog').where({ name: MICROS }).update({ cost_per_unit: 5, cost_unit: 'each' });
    expect(new Set(await missingIn())).toEqual(new Set([MICROS]));
    await visit('2026-12-10');
    expect((await lawn()).plan.products).toMatchObject({ planned: null, per1000: { planned: null }, missing: [MICROS] });
  });

  it('names a product the recipe has and the stored program does not', async () => {
    await trx('lawn_protocol_products').where({ product_name: MICROS }).update({ product_id: null });
    expect(new Set(await missingIn())).toEqual(new Set([MICROS]));
  });

  it('plans the whole-lawn products for the lawn size, and sorts what was used', async () => {
    const [micros, celsius, dropped, extra] = await Promise.all([MICROS, 'Celsius WG', 'LESCO 24-0-11 with PolyPlus OPTI', 'Heritage G'].map(product));
    await visit('2026-11-10', { used: [[micros, 4, 'applied', 'micronutrients'], [celsius, 2, 'applied', 'post_emergent_spot'], [dropped, 10, 'applied', 'nutrition'], [extra, 1, 'off_protocol_applied', null]] });
    // 6 fl oz for each 1,000 sq ft at 10 cents: $3 for 5,000 sq ft. $14 went on the whole lawn, $17 in all.
    expect((await lawn()).plan).toEqual({ drive: expect.any(Number), products: { visits: 1, missing: [], since: null, planned: 3, used: { whole: 14, asNeeded: 2, other: 1 }, per1000: { planned: 0.6, whole: 2.8, all: 3.4 } } });
  });

  it('gives a nine-round visit its round\'s step, not its month\'s', async () => {
    const steps = [...(await pricedLawnProgram(trx)).steps.values()];
    const april = steps.filter((step) => step.month === 'Apr').at(-1); // round 2 runs April's nine-visit bag
    await visit('2026-02-10', { pattern: 'lawn_rounds_9', sqft: 10000, step: 4 });
    const value = await getRealMargins(trx, { months: 12, now: NOW });
    expect(value.services.find(({ key }) => key === 'lawn').plan.products.planned).toBeCloseTo(april.per1000 * 10, 2);
  });

  it('plans a booked nine-round visit by its round, and leaves out a visit with a product that has no price', async () => {
    const [customer_id, lawnId, pestId] = [randomUUID(), randomUUID(), randomUUID()];
    await trx('customers').insert({ id: customer_id, first_name: 'Sample', last_name: 'Customer', phone: '+19415550142' });
    await trx('customer_turf_profiles').insert({ customer_id, track_key: 'st_augustine', lawn_sqft: 10000 });
    const book = (id, service_type, recurring_pattern) => trx('scheduled_services').insert({ id, customer_id, service_type, status: 'pending', scheduled_date: '2027-02-10', recurring_pattern });
    await book(lawnId, 'Every 6 Weeks Lawn Care Service', 'lawn_rounds_9');
    await book(pestId, PEST, 'quarterly');
    const [own] = await pestList();
    const ahead = () => productsAhead(trx, { lawn: [lawnId], listed: [pestId] });
    const april = [...(await pricedLawnProgram(trx)).steps.values()].filter((step) => step.month === 'Apr').at(-1);
    expect(await ahead()).toEqual(new Map([[lawnId, Math.round(april.per1000 * 1000)], [pestId, 20]]));
    await trx('products_catalog').where({ id: own.id }).update({ best_price: null });
    expect([...(await ahead()).keys()]).toEqual([lawnId]);
    await trx('products_catalog').update({ best_price: null });
    expect((await ahead()).size).toBe(0);
  });

  it.each(['monthly', 'quarterly'])('knows how often a %s lawn plan comes without asking for each visit, known or not', async (recurring_pattern) => {
    const engine = require('../services/waveguard-plan-engine');
    const [service] = await trx('services').insert({ service_key: `sample_${randomUUID()}`, name: 'Lawn Care', category: 'lawn_care' }).returning('id');
    const months = (await pricedLawnProgram(trx)).visits.map((step, i) => [step, i + 1]).filter(([step]) => step.cadenceVariants).slice(0, 3);
    const rows = months.map(([, month]) => ({ id: randomUUID(), service_id: service.id, service_type: 'Lawn Care', recurring_pattern, status: 'pending', scheduled_date: `2027-${String(month).padStart(2, '0')}-10` }));
    expect(await engine.lawnVisitsPerYear(trx, rows[0])).toBe(recurring_pattern === 'monthly' ? 12 : null);
    const customer_id = randomUUID();
    await trx('customers').insert({ id: customer_id, first_name: 'Sample', last_name: 'Customer', phone: '+19415550143' });
    await trx('customer_turf_profiles').insert({ customer_id, track_key: 'st_augustine', lawn_sqft: 10000 });
    await trx('scheduled_services').insert(rows.map((row) => ({ ...row, customer_id })));
    const program = await pricedLawnProgram(trx);
    const expected = new Map();
    for (const [i, [step]] of months.entries()) {
      const { visit: own } = await engine.visitForPlan(trx, step, rows[i]);
      expected.set(rows[i].id, Math.round(program.steps.get(`${own.primary}|${own.notes}`).per1000 * 1000));
    }
    const asked = [];
    trx.on('query', ({ sql }) => asked.push(sql));
    expect(await productsAhead(trx, { lawn: rows.map(({ id }) => id), listed: [] })).toEqual(expected);
    expect(asked.filter((sql) => /^select .* from "services" where "id"/.test(sql))).toEqual([]);
  });

  it('keeps the step a visit was assigned when it moved to another month', async () => {
    const october = [...(await pricedLawnProgram(trx)).steps.values()].find((step) => step.month === 'Oct');
    await visit('2026-11-02', { step: 10, sqft: 10000 });
    expect((await lawn()).plan.products.planned).toBeCloseTo(october.per1000 * 10, 2);
  });

  it('holds a pest visit to the list in force on its day, and leaves out a visit with nothing logged', async () => {
    const [own, other] = await pestList();
    await listed(PEST, '2026-12-09', [[own, 9]]);
    await listed(PEST, '2026-12-10', [[own, 3], [other, 1]]);
    await listed(PEST, '2026-12-11');
    expect(await planOf('pest')).toEqual({ visits: 1, since: '2026-12-10', missing: [], planned: 0.2, used: { whole: 3, asNeeded: 0, other: 1 }, per1000: false });
  });

  it('counts a product taken off the list, or set to nothing, as a change of the list', async () => {
    const [own, other] = await pestList();
    const extra = (updated_at) => trx('service_product_usage').insert({ service_type: 'Quarterly Pest Control', product_id: other.id, usage_amount: 1, usage_unit: 'oz', updated_at }).returning('id');
    const [{ id }] = await extra('2026-12-10T17:00:00Z');
    await listed(PEST, '2026-12-11', [[own, 3]]);
    expect(await planOf('pest')).toMatchObject({ visits: 1 });
    await trx('service_product_usage').where({ id }).update({ usage_amount: 0, updated_at: '2026-12-12T17:00:00Z' });
    expect(await planOf('pest')).toBeNull();

    await trx('service_product_usage').where({ id }).update({ updated_at: '2026-12-10T17:00:00Z' });
    expect(await planOf('pest')).toMatchObject({ visits: 1 });
    const remove = require('../routes/admin-inventory').stack.find((layer) => layer.route?.path === '/service-usage/:id' && layer.route.methods.delete);
    const [res, next] = [{ json: jest.fn() }, jest.fn()];
    await remove.route.stack[0].handle({ params: { id } }, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(await trx('service_product_usage').where({ service_type: 'Quarterly Pest Control' }).pluck('product_id')).toEqual([own.id]);
    expect(await planOf('pest')).toBeNull();
  });

  it('gives no planned figure while a listed product has no price', async () => {
    const [own] = await pestList();
    await trx('products_catalog').where({ id: own.id }).update({ best_price: null });
    await listed(PEST, '2026-12-11', [[own, 3]]);
    expect(await planOf('pest')).toMatchObject({ planned: null, missing: [own.name] });
  });

  it('has no product plan for a service whose amounts are for one station or one trap job', async () => {
    const [own] = await pestList();
    await listed('Rodent Trapping Service', '2026-12-20', [[own, 3]]);
    expect(await planOf('rodent')).toBeNull();
  });

  it('plans a bahia lawn like any other', async () => {
    await visit('2026-12-10');
    const { products } = (await lawn()).plan;
    await visit('2026-12-11', { grass: 'bahia' });
    expect((await lawn()).plan.products).toMatchObject({ visits: 2, planned: 2 * products.planned });
  });

  it('has no plan for a one-time visit, a lawn with no size, or a visit from before the program', async () => {
    await visit('2026-12-10', { pattern: null });
    await visit('2026-12-10', { sqft: null });
    await visit('2026-12-10', { version: '2026.05' });
    expect((await lawn()).plan.products).toBeNull();
    await visit('2026-12-10');
    expect((await lawn()).plan.products).toMatchObject({ visits: 1, planned: 3 });
    process.env.GATE_LAWN_V13 = 'false';
    expect((await lawn()).plan.products).toBeNull();
  });

  it('plans 12 minutes of driving for each trip at the buyer\'s rate', async () => {
    await trx('pricing_config').insert({ config_key: 'global_labor_rate', name: 'Labor', category: 'global', data: JSON.stringify({ value: 30 }) }).onConflict('config_key').merge(['data']);
    await visit('2026-12-10');
    await visit('2026-12-11');
    expect((await lawn()).plan.drive).toBe(12);
  });
});
