// Pricing > Margins, Should beside Made, on the program and price rows the migrations store (one rolled-back transaction per test).
// Prices and visits are made up. No network, no spend, no customer.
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
const { besideMade, plannedServices } = require('../services/planned-margins');
const { getMarginTrend } = require('../services/margin-trend');
const { lineOf, marginLines, offeredServices } = require('../services/margin-rows');
const logger = require('../services/logger');
const pricingEngine = require('../services/pricing-engine');
const { RODENT, SPECIALTY } = require('../services/pricing-engine/constants');

jest.setTimeout(60000);
const { LAWN_V13_VERSION } = require('../services/lawn-program');
const protocols = require('../config/protocols.json');
const NOW = new Date('2026-12-28T17:00:00Z');
const SAVED = ['GATE_LAWN_V13', 'GATE_TECH_COST_RATES', 'GATE_DEAD_ANIMAL_REMOVAL'].map((name) => [name, process.env[name]]);
const MICROS = 'LESCO Nutra-TECH T&O Micronutrient Package'; // the whole-lawn product of January
const PRODUCTS = [MICROS, 'Taurus SC', 'Celsius WG', 'Arena 50 WDG', 'LESCO 90/10 Nonionic Surfactant'];
const PEST = 'Quarterly Pest Control Service';

postgres('planned margins (live Postgres)', () => {
  let database;
  let trx;

  beforeAll(async () => {
    const target = new URL(process.env.DATABASE_URL);
    const worktreeId = String(process.env.WAVES_WORKTREE_ID || '').replaceAll('-', '');
    const privateQa = process.env.WAVES_LOCAL_DEV === '1' && /^[a-f0-9]{32}$/.test(worktreeId) && target.pathname === `/waves_qa_${worktreeId}`;
    const ci = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(target.hostname) && target.pathname === '/waves_test';
    if (!privateQa && !ci) throw new Error("Use this worktree's private QA database or the isolated CI database");
    if (target.search) throw new Error('DATABASE_URL must not carry query parameters');
    database = require('knex')({
      client: 'pg',
      connection: { host: target.hostname, port: target.port ? Number(target.port) : undefined, user: decodeURIComponent(target.username) || undefined, password: decodeURIComponent(target.password) || undefined, database: target.pathname.slice(1) },
      pool: { min: 0, max: 2 },
    });
  });
  afterAll(async () => { if (database) await database.destroy(); });
  beforeEach(async () => {
    process.env.GATE_LAWN_V13 = 'true';
    process.env.GATE_TECH_COST_RATES = 'false';
    process.env.GATE_DEAD_ANIMAL_REMOVAL = 'true';
    trx = await database.transaction();
    mockConnection = trx;
    await trx('job_costs').del();
    const stored = new Set(await trx('products_catalog').pluck('name'));
    const lacking = PRODUCTS.filter((name) => !stored.has(name)); // the seed has not all of them
    if (lacking.length) await trx('products_catalog').insert(lacking.map((name) => ({ name, container_size: '2.5 gal', unit_size_oz: 320 })));
    await trx('products_catalog').whereIn('name', PRODUCTS).whereNull('unit_size_oz').update({ container_size: '2.5 gal', unit_size_oz: 320 });
    await trx('products_catalog').update({ best_price: 32, cost_per_unit: null }); // every package $32
  });
  afterEach(async () => {
    await trx.rollback();
    for (const [name, value] of SAVED) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  });

  const idOf = async (name) => (await trx('products_catalog').where({ name }).first('id')).id;
  /** The quarterly pest list, made up: 2 fl oz of one product with 320 fl oz in the package. */
  const pestList = async (product = MICROS) => {
    await trx('service_product_usage').where({ service_type: 'Quarterly Pest Control' }).del();
    await trx('service_product_usage').insert({ service_type: 'Quarterly Pest Control', product_id: await idOf(product), usage_amount: 2, usage_unit: 'fl_oz' });
  };
  const plan = async (key) => (await plannedServices(trx, { now: NOW })).find((service) => service.key === key);
  const visits = async (count, revenue, service_type = PEST) => {
    const [{ id: customer_id }] = await trx('customers').insert({ id: randomUUID(), first_name: 'Sample', last_name: 'Customer', phone: '+19415550142' }).returning('id');
    for (let i = 0; i < count; i += 1) {
      const scheduled_service_id = randomUUID();
      await trx('scheduled_services').insert({ id: scheduled_service_id, customer_id, service_type, status: 'completed', scheduled_date: '2026-12-10' });
      const [record] = await trx('service_records').insert({ customer_id, service_type, status: 'completed', scheduled_service_id, service_date: '2026-12-10' }).returning('id');
      await trx('job_costs').insert({ customer_id, scheduled_service_id, service_record_id: record.id, service_date: '2026-12-10', service_type, revenue, labor_cost: 0, drive_cost: 14, products_cost: 9,
        total_cost: 23, products_used: '[]', charged_on_job_minutes: 60, charged_drive_minutes: 24 });
    }
  };
  const lines = async () => besideMade(trx, await plannedServices(trx, { now: NOW }), await getRealMargins(trx, { now: NOW }), await offeredServices(trx));
  const row = async (key) => (await lines()).find((service) => service.key === key);

  it('gives bed weed control a row of its own, with the year of granules spread over its visits, only while it is on sale', async () => {
    const was = process.env.GATE_BED_WEEDS;
    try {
      delete process.env.GATE_BED_WEEDS;
      expect(await plan('bed_weeds')).toBeUndefined();
      process.env.GATE_BED_WEEDS = 'true';
      const names = [protocols.bed_weeds.visits[0].mixRates[1].product, 'Snapshot 2.5TG', 'Ranger Pro Herbicide'];
      await trx('products_catalog').whereIn('name', names).del();
      await trx('products_catalog').insert(names.map((name, i) => ({ name, active: true, best_price: 32, container_size: i < 2 ? '50 lb' : '2.5 gal', unit_size_oz: i < 2 ? 800 : 320 })));
      const { of, name, should, items } = await plan('bed_weeds');
      expect([of, name, should.price, should.minutes, should.driveMinutes]).toEqual(['Recurring bed weed control', '6 a year', 89, 22, 12]);
      expect(items.map(({ amount, unit }) => [amount, unit])).toEqual([[1.8667, 'lb'], [0.7933, 'lb'], [1.33, 'fl_oz']]);
    } finally { if (was === undefined) delete process.env.GATE_BED_WEEDS; else process.env.GATE_BED_WEEDS = was; }
  });

  it('reads the rates, the lawn program, the amounts and the packages once for the whole screen, and the goals come out the same', async () => {
    const steps = await trx('lawn_protocol_windows as w').join('lawn_protocols as p', 'p.id', 'w.lawn_protocol_id')
      .where({ 'p.status': 'staged', 'p.version': LAWN_V13_VERSION, 'p.grass_track': 'st_augustine' }).orderBy('w.month').limit(3).select('w.id', 'p.id as protocol');
    const micros = await idOf(MICROS);
    const customer_id = randomUUID();
    await trx('customers').insert({ id: customer_id, first_name: 'Sample', last_name: 'Customer', phone: '+19415550142' });
    await trx('customer_turf_profiles').insert({ customer_id, track_key: 'st_augustine', lawn_sqft: 10000, active: true });
    const book = async (service_type, scheduled = {}, step = null) => {
      const id = randomUUID();
      await trx('scheduled_services').insert({ id, customer_id, service_type, status: 'completed', scheduled_date: '2026-12-10', ...scheduled });
      const [record] = await trx('service_records').insert({ customer_id, service_type, status: 'completed', scheduled_service_id: id, service_date: '2026-12-10' }).returning('id');
      await trx('job_costs').insert({ customer_id, scheduled_service_id: id, service_record_id: record.id, service_date: '2026-12-10', service_type, revenue: 90, labor_cost: 20, drive_cost: 7, products_cost: 0.2, total_cost: 27.2,
        products_used: JSON.stringify([{ product_id: micros, qty: 2, unit: 'fl_oz', unit_cost: 0.1, line: 0.2 }]) });
      if (step) await trx('lawn_protocol_service_completions').insert({ service_record_id: record.id, scheduled_service_id: id, customer_id, protocol_version: LAWN_V13_VERSION, lawn_protocol_window_id: step.id, lawn_protocol_id: step.protocol });
      return id;
    };
    for (const step of steps) await book('Monthly Lawn Care Service', { recurring_pattern: 'monthly' }, step);
    for (const day of ['2026-02-02', '2026-03-02', '2026-04-02']) await trx('company_financials').insert({ effective_date: day, loaded_labor_rate: 30 });
    await trx('service_product_usage').where({ service_type: 'Cockroach Treatment' }).del();
    await trx('service_product_usage').insert({ service_type: 'Cockroach Treatment', product_id: micros, usage_amount: 2, usage_unit: 'fl_oz', notes: '[usage:once_per_package]' });
    for (let i = 0; i < 2; i += 1) {
      const first = await book('Cockroach Treatment Service', { recurring_ongoing: false });
      await book('Cockroach Treatment Service', { recurring_ongoing: false, recurring_parent_id: first });
    }
    const asked = [];
    const note = ({ sql }) => asked.push(sql);
    trx.on('query', note);
    const margins = await getRealMargins(trx, { now: NOW });
    const screen = await besideMade(trx, await plannedServices(trx, { now: NOW, known: margins }), margins, await offeredServices(trx));
    trx.removeListener('query', note);
    const times = (pattern) => asked.filter((sql) => pattern.test(sql)).length;
    expect([/from "company_financials"/, /from "pricing_config" where "config_key" = \$1 limit/, /from "products_catalog"$/, /FROM service_product_usage spu/, /from "scheduled_services" as "ps"/].map(times)).toEqual([1, 1, 1, 1, 1]);
    expect(asked.length).toBeLessThanOrEqual(32); // the whole screen
    expect(screen).toEqual(await lines());
  });

  it('draws each closed month as the rows of the screen have it, with a later return in the month of its visit', async () => {
    await pestList();
    const LAWN = 'Monthly Lawn Care Service';
    const months = ['2026-09', '2026-10', '2026-11', '2026-12'];
    for (const [i, month] of months.entries()) {
      for (const service of [PEST, LAWN]) {
        await visits(6, 100 + i * 10, service);
        for (const table of ['scheduled_services', 'job_costs', 'service_records']) await trx(table).where({ service_type: service, [table === 'scheduled_services' ? 'scheduled_date' : 'service_date']: '2026-12-10' }).update({ [table === 'scheduled_services' ? 'scheduled_date' : 'service_date']: `${month}-09` });
      }
    }
    await trx('scheduled_services').where({ service_type: LAWN }).update({ recurring_pattern: 'monthly' });
    const lawns = await trx('job_costs').where({ service_type: LAWN }).distinct('customer_id').orderBy('customer_id').pluck('customer_id');
    await trx('customer_turf_profiles').insert(lawns.map((customer_id, i) => ({ customer_id, lawn_sqft: 5000 + i * 1000, active: true, grass_type: 'st_augustine' })));
    await trx('job_costs').update({ charged_on_job_minutes: 47 }); // a time of its own, so it counts as recorded
    await trx('scheduled_services').update({ estimated_duration_minutes: 30, time_on_site_adjusted_minutes: 47 });
    const corrected = await trx('job_costs').where({ service_type: PEST, service_date: '2026-11-09' }).first('customer_id', 'scheduled_service_id');
    const id = randomUUID();
    await trx('scheduled_services').insert({ id, customer_id: corrected.customer_id, service_type: 'Pest Control Re-Service', status: 'completed', scheduled_date: '2026-12-02', is_callback: true, corrects_visit_id: corrected.scheduled_service_id });
    await trx('job_costs').insert({ customer_id: corrected.customer_id, scheduled_service_id: id, service_date: '2026-12-02', service_type: 'Pest Control Re-Service', revenue: 0, labor_cost: 0, drive_cost: 14, products_cost: 9,
      total_cost: 23, products_used: '[]', charged_on_job_minutes: 60, charged_drive_minutes: 24 });

    await plan('pest_quarterly'); // the live prices are read now and then, by whoever asks first
    const asked = [];
    const note = ({ sql }) => asked.push(sql);
    trx.on('query', note);
    const { lines: trend } = await getMarginTrend(trx, { now: NOW });
    trx.removeListener('query', note);
    expect(asked.length).toBeLessThanOrEqual(18);
    expect(trend.map(({ name, months: drawn }) => [name, drawn.map(({ month }) => month)]).sort()).toEqual([['Recurring lawn', months.slice(0, 3)], ['Recurring pest', months.slice(0, 3)]]);

    // The same month alone on the screen, the return of the last one included.
    for (const month of months.slice(0, 3)) {
      const point = (name) => trend.find((line) => line.name === name).months.find((each) => each.month === month);
      await trx.raw('SAVEPOINT alone');
      await trx('job_costs').whereRaw("to_char(service_date, 'YYYY-MM') <> ?", [month]).whereNot({ scheduled_service_id: month === '2026-11' ? id : randomUUID() }).del();
      const screen = await besideMade(trx, await plannedServices(trx, { now: NOW }), await getRealMargins(trx, { now: NOW, months: 12 }), await offeredServices(trx));
      await trx.raw('ROLLBACK TO SAVEPOINT alone');
      const [pest, lawn] = ['pest_quarterly', 'lawn_12'].map((key) => screen.find((line) => line.key === key));
      expect(pest.made.returns).toBe(month === '2026-11' ? 1 : 0);
      for (const [name, actual, target] of [['Recurring pest', pest.made, pest.should], ['Recurring lawn', lawn.planned, lawn.should]]) {
        expect(point(name)).toMatchObject({ visits: 6, margin: expect.closeTo(actual.marginPct, 0), target: expect.closeTo(target.marginPct, 0) });
      }
    }
  });

  it('takes every goal from the price, the target minutes, the planned drive and the plan, never from a visit', async () => {
    await pestList();
    const before = await plannedServices(trx, { now: NOW });
    const { should, items } = before.find(({ key }) => key === 'pest_quarterly');
    expect(items).toEqual([expect.objectContaining({ amount: 2, unit: 'fl_oz', cost: expect.closeTo(0.2, 6) })]);
    expect(should).toMatchObject({ minutes: 29, driveMinutes: 12, products: 0.2 });
    expect(should.kept).toBeCloseTo(should.price - should.labor - should.drive - should.products, 1);
    expect(should.labor / should.minutes).toBeCloseTo(should.drive / should.driveMinutes, 2); // one rate for both

    await visits(12, 300);
    await trx('job_costs').update({ charged_on_job_minutes: 95, charged_drive_minutes: 70, products_cost: 60 });
    expect(await plannedServices(trx, { now: NOW })).toEqual(before);
  });

  it('holds lawn visits to their own sizes and months, and says how many have no size', async () => {
    const LAWN = 'Monthly Lawn Care Service';
    await visits(1, 69, LAWN);
    await visits(1, 69, LAWN);
    await visits(1, 69, LAWN);
    await trx('scheduled_services').where({ service_type: LAWN }).update({ recurring_pattern: 'monthly' });
    const sample = await plan('lawn_12');
    expect(await row('lawn_12')).toMatchObject({ should: sample.should, planned: null, made: { visits: 3, noGoal: 3 } }); // no lawn size on file yet
    expect(await row('lawn_12')).not.toHaveProperty('forOwnLawns');
    const [small, large] = await trx('job_costs').pluck('customer_id');
    const turf = (customer_id, lawn_sqft) => trx('customer_turf_profiles').insert({ customer_id, lawn_sqft, active: true, grass_type: 'st_augustine' });
    await turf(small, 8545);
    const december = sample.months.find(({ month }) => month === 12);
    const own = await row('lawn_12');
    expect(own.should).toMatchObject({ price: sample.should.price, minutes: december.minutes, products: december.products });
    expect(own.made).toMatchObject({ visits: 3, noGoal: 2 });
    // The shortfall is of that one visit: what the two others kept, and a return one of them caused, are not in it.
    const { planned } = own;
    expect(planned).toMatchObject({ visits: 1, returns: 0 });
    await trx('job_costs').whereNot({ customer_id: small }).update({ revenue: 10 });
    const comeBack = async (customer_id) => {
      const { scheduled_service_id } = await trx('job_costs').where({ customer_id }).first('scheduled_service_id');
      const id = randomUUID();
      await trx('scheduled_services').insert({ id, customer_id, service_type: 'Lawn Care Re-Service', status: 'completed', scheduled_date: '2026-12-20', is_callback: true, corrects_visit_id: scheduled_service_id, corrects_visit_set_by: 'office' });
      await trx('job_costs').insert({ customer_id, scheduled_service_id: id, service_date: '2026-12-20', service_type: 'Lawn Care Re-Service', revenue: 0, labor_cost: 0, drive_cost: 14, products_cost: 9,
        total_cost: 23, products_used: '[]', charged_on_job_minutes: 60, charged_drive_minutes: 24 });
    };
    await comeBack(large);
    expect(await row('lawn_12')).toMatchObject({ planned, made: { visits: 3, returns: 1 } });
    await comeBack(small);
    expect((await row('lawn_12')).planned).toMatchObject({ visits: 1, returns: 1, price: planned.price });
    await trx('job_costs').where({ service_type: 'Lawn Care Re-Service' }).del();
    await turf(large, 17090); // twice the lawn: the whole-lawn products double, the spot spray does not
    const both = await row('lawn_12');
    const spot = december.items.at(-1).cost;
    expect(both.should.products).toBeCloseTo((december.products - spot) * 1.5 + spot, 1);
    expect(both.should.price).toBeGreaterThan(sample.should.price);
    expect(both.made.noGoal).toBe(1);
    expect(both.months).toEqual(sample.months);
  });

  it('prices lawns of one size once, however many visits they had', async () => {
    const LAWN = 'Monthly Lawn Care Service';
    for (let i = 0; i < 4; i += 1) await visits(1, 69, LAWN);
    await trx('scheduled_services').where({ service_type: LAWN }).update({ recurring_pattern: 'monthly' });
    const customers = [...new Set(await trx('job_costs').pluck('customer_id'))];
    await trx('customer_turf_profiles').insert(customers.map((customer_id) => ({ customer_id, lawn_sqft: 6123, active: true, grass_type: 'st_augustine' })));
    const priced = jest.spyOn(require('../services/pricing-engine'), 'generateEstimate');
    const { made } = await row('lawn_12');
    const ownSize = priced.mock.calls.filter(([{ lawnSqFt }]) => lawnSqFt === 6123);
    priced.mockRestore();
    expect(made).toMatchObject({ visits: 4, noGoal: 0 });
    expect(ownSize).toHaveLength(1);
  });

  it('takes the spot spray of a nine-visit lawn from the calendar, not from its round', async () => {
    const LAWN = 'Every 6 Weeks Lawn Care Service';
    await visits(1, 69, LAWN);
    await trx('customer_turf_profiles').insert({ customer_id: (await trx('job_costs').first('customer_id')).customer_id, lawn_sqft: 8545, active: true, grass_type: 'st_augustine' });
    await trx('scheduled_services').where({ service_type: LAWN }).update({ recurring_pattern: 'lawn_rounds_9', scheduled_date: '2026-02-10' });
    const sample = await plan('lawn_9');
    const sprayOf = (month) => sample.months.find((visit) => visit.month === month).items.at(-1).cost;
    const own = async () => (await row('lawn_9')).should.products;
    const before = await own();
    const [celsius, arena] = [await idOf('Celsius WG'), await idOf('Arena 50 WDG')];
    await trx('products_catalog').where({ id: arena }).update({ cost_per_unit: trx.raw('cost_per_unit * 3'), best_price: trx.raw('best_price * 3') }); // April's spray
    expect(await own()).toBe(before);
    await trx('products_catalog').where({ id: celsius }).update({ cost_per_unit: trx.raw('cost_per_unit * 3'), best_price: trx.raw('best_price * 3') }); // February's
    expect(await own()).toBeGreaterThan(before);
    expect(sprayOf(2)).toBeGreaterThan(0);
  });

  it('holds a lawn visit to the step it was finished on, also when it moved to another month', async () => {
    const LAWN = 'Monthly Lawn Care Service';
    await visits(1, 69, LAWN);
    const { customer_id, scheduled_service_id, service_record_id } = await trx('job_costs').first();
    await trx('customer_turf_profiles').insert({ customer_id, lawn_sqft: 8545, active: true, grass_type: 'st_augustine' });
    await trx('scheduled_services').where({ service_type: LAWN }).update({ recurring_pattern: 'monthly' });
    const sample = await plan('lawn_12');
    const partsOf = (month) => { const { items } = sample.months.find((visit) => visit.month === month); return [items.slice(0, -1).reduce((total, { cost }) => total + cost, 0), items.at(-1).cost]; };
    const [december, spot] = partsOf(12);
    const other = sample.months.map(({ month }) => month).find((month) => Math.abs(partsOf(month)[0] - december) > 0.5);
    const [another] = partsOf(other);
    expect((await row('lawn_12')).should.products).toBeCloseTo(december + spot, 1);
    const step = await trx('lawn_protocol_windows as w').join('lawn_protocols as p', 'p.id', 'w.lawn_protocol_id').where({ 'p.version': LAWN_V13_VERSION, 'w.month': other }).first('w.id', 'w.lawn_protocol_id', 'p.protocol_key');
    const finish = (protocol_version) => trx('lawn_protocol_service_completions').insert({ customer_id, scheduled_service_id, service_record_id, lawn_protocol_id: step.lawn_protocol_id, lawn_protocol_window_id: step.id, protocol_key: step.protocol_key, protocol_version })
      .onConflict('service_record_id').merge();
    await finish('an older program');
    expect((await row('lawn_12')).should.products).toBeCloseTo(december + spot, 1);
    await finish(LAWN_V13_VERSION);
    expect((await row('lawn_12')).should.products).toBeCloseTo(another + spot, 1); // the spot spray is still December's
  });

  it('puts a return on the row of the service it corrects', async () => {
    const LAWN_PEST = 'One-Time Lawn Pest Control Service';
    await visits(1, 120, LAWN_PEST);
    await visits(1, 120);
    for (const { customer_id } of await trx('job_costs').select('customer_id')) {
      const id = randomUUID();
      const { scheduled_service_id } = await trx('job_costs').where({ customer_id }).first('scheduled_service_id');
      await trx('scheduled_services').insert({ id, customer_id, service_type: 'Pest Control Re-Service', status: 'completed', scheduled_date: '2026-12-20', is_callback: true, corrects_visit_id: scheduled_service_id });
      await trx('job_costs').insert({ customer_id, scheduled_service_id: id, service_date: '2026-12-20', service_type: 'Pest Control Re-Service', revenue: 0, labor_cost: 0, drive_cost: 14, products_cost: 9,
        total_cost: 23, products_used: '[]', charged_on_job_minutes: 60, charged_drive_minutes: 24 });
    }
    const margins = await getRealMargins(trx, { now: NOW });
    expect(margins.byName[LAWN_PEST]).toMatchObject({ visits: 1, returns: 1 });
    expect((await lines()).find(({ of }) => of === 'One-time lawn pest control')).toMatchObject({ key: 'one_time_lawn_pest', made: { visits: 1, returns: 1 } });
    expect(margins.free.find(({ key }) => key === 'returns')).toMatchObject({ visits: 0 });
    expect(margins.byName[PEST]).toMatchObject({ visits: 1, returns: 1 });
    expect(margins.reconciled).toBe(true);
  });

  it('counts a visit with only a yard sign as missing its products', async () => {
    await pestList();
    await visits(2, 300);
    const [sign] = await trx('products_catalog').insert({ name: 'Made-up yard sign', category: 'Supplies' }).returning('id');
    const used = (product_id, line) => ({ product_id, qty: 1, unit: 'each', unit_cost: line, line });
    const [first, second] = await trx('job_costs').pluck('id');
    await trx('job_costs').where({ id: first }).update({ products_cost: 0.7, products_used: JSON.stringify([used(sign.id, 0.7)]) });
    await trx('job_costs').where({ id: second }).update({ products_cost: 1.7, products_used: JSON.stringify([used(sign.id, 0.7), used(await idOf('Taurus SC'), 1)]) });
    expect((await row('pest_quarterly')).made).toMatchObject({ visits: 2, noProducts: 1, products: 1.2 });
  });

  it('moves when a price changes and when the list swaps a product', async () => {
    await pestList();
    await trx('products_catalog').where({ name: MICROS }).update({ best_price: 64 });
    expect((await plan('pest_quarterly')).should.products).toBe(0.4);
    await trx('products_catalog').where({ name: MICROS }).update({ cost_per_unit: 0.1, cost_unit: 'fl_oz' }); // left behind by the old price
    expect((await plan('pest_quarterly')).should.products).toBe(0.4);
    await pestList('Taurus SC');
    const { items } = await plan('pest_quarterly');
    expect(items.map(({ id }) => id)).toEqual([await idOf('Taurus SC')]);
  });

  it('prices every lawn visit by its month, and follows a price and a product the program names', async () => {
    const [twelve, nine] = [await plan('lawn_12'), await plan('lawn_9')];
    expect(twelve.months.map(({ month }) => month)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(nine.months.map(({ month }) => month)).toEqual([1, 2, 3, 5, 6, 7, 8, 10, 11]);
    expect(twelve.months[0].items).toHaveLength(2); // the whole lawn, then the spot spray
    const mean = twelve.months.reduce((total, { products }) => total + products, 0) / 12;
    expect(twelve.should.products).toBeCloseTo(mean, 1);

    await trx('products_catalog').where({ name: MICROS }).update({ best_price: 64, cost_per_unit: 0.1, cost_unit: 'fl_oz' }); // the old price's unit cost
    expect((await plan('lawn_12')).months[0].products).toBeGreaterThan(twelve.months[0].products);
    await trx('lawn_protocol_products').where({ product_name: MICROS }).update({ product_id: null });
    expect((await plan('lawn_12')).waiting).toBe(`No price for ${MICROS}`);
  });

  it('uses a product marked once a job on the first of two visits only', async () => {
    await trx('service_product_usage').where({ service_type: 'Cockroach Treatment' }).del();
    const [once, each] = [await idOf(MICROS), await idOf('Taurus SC')];
    await trx('service_product_usage').insert([
      { service_type: 'Cockroach Treatment', product_id: once, usage_amount: 2, usage_unit: 'fl_oz', notes: '[usage:once_per_package]' },
      { service_type: 'Cockroach Treatment', product_id: each, usage_amount: 2, usage_unit: 'fl_oz' },
    ]);
    const { items, should } = await plan('cockroach');
    expect(new Map(items.map(({ id, amount }) => [id, amount]))).toEqual(new Map([[once, 1], [each, 2]]));
    expect(should).toMatchObject({ price: 175, minutes: 37.5, driveMinutes: 12 }); // a visit's share of the job
  });

  it('adds the row of every visit and the one of the first visit into one product', async () => {
    await trx('service_product_usage').where({ service_type: 'Cockroach Treatment' }).del();
    const product_id = await idOf('Taurus SC'); // 320 fl oz for $32
    await trx('service_product_usage').insert(['Every visit', '[usage:once_per_package] Visit 1 too'].map((notes) => (
      { service_type: 'Cockroach Treatment', product_id, usage_amount: 4, usage_unit: 'fl_oz', notes })));
    const { items } = await plan('cockroach');
    expect(items).toEqual([expect.objectContaining({ id: product_id, amount: 6, cost: expect.closeTo(0.6, 6) })]); // 8 then 4
  });

  it('times a mosquito visit by the standard figures', async () => {
    await trx('service_product_usage').where({ service_type: 'Mosquito Treatment - Monthly Plan' }).del();
    await trx('service_product_usage').insert({ service_type: 'Mosquito Treatment - Monthly Plan', product_id: await idOf('Taurus SC'), usage_amount: 2, usage_unit: 'fl_oz' });
    expect((await plan('mosquito')).should.minutes).toBe(35); // 10, and 15 for each 1,600 sq ft of the 2,400 sprayed, up to the next 5
  });

  it('puts the visits booked as Termite Bait Station Service beside the termite bait goal', async () => {
    await visits(3, 100, 'Termite Bait Station Service');
    expect((await row('termite_bait')).made).toMatchObject({ visits: 3, price: 100 });
  });

  it('counts the notice sticker of a WDO inspection', async () => {
    const name = 'Termite protection notice sticker 5.5x4';
    await trx('products_catalog').where({ name }).update({ name: 'Old sticker' });
    await trx('products_catalog').insert({ name, cost_per_unit: 1.25, cost_unit: 'each', active: true });
    expect((await plan('wdo')).should.products).toBe(1.25);
  });

  it('counts bait blocks for every station of the quote, by the weight of a block', async () => {
    const product_id = await idOf('Taurus SC'); // any product: its package becomes 320 oz of 1 oz blocks
    await trx('products_catalog').where({ id: product_id }).update({ unit_size_oz: 320, unit_weight_oz: 1, container_size: '20 lb' });
    await trx('service_product_usage').where({ service_type: 'Rodent Bait' }).del();
    await trx('service_product_usage').insert({ service_type: 'Rodent Bait', product_id, usage_amount: 4, usage_unit: 'blocks' });
    expect((await plan('rodent_bait')).items).toEqual([expect.objectContaining({ amount: 20, cost: expect.closeTo(2, 6) })]); // 5 stations
  });

  it('prices termite bait as the yearly plan a new quote sells, with a year of cartridges', async () => {
    const name = 'Trelona Compressed Termite Bait Cartridges';
    await trx('products_catalog').where({ name }).update({ name: 'Other cartridges' });
    await trx('products_catalog').insert({ name, cost_per_unit: 7, cost_unit: 'each' });
    const { should, items } = await plan('termite_bait');
    expect(should.price).toBeGreaterThan(200); // the yearly fee, never a quarter of it
    expect(should.minutes).toBe(65); // 13 stations on the quote, 5 minutes each
    expect(items).toEqual([expect.objectContaining({ unit: 'cartridges', cost: expect.closeTo(items[0].amount * 7, 1) })]);
    expect(items[0].amount).toBeGreaterThan(5);
  });

  it('gives no goals when the live prices cannot be read', async () => {
    const engine = require('../services/pricing-engine');
    const spies = [jest.spyOn(engine, 'needsSync').mockReturnValue(true), jest.spyOn(engine, 'syncConstantsFromDB').mockResolvedValue(false)];
    await expect(plannedServices(trx, { now: NOW })).rejects.toThrow('live prices');
    spies.forEach((spy) => spy.mockRestore());
  });

  it('plans trapping, bed bugs and foam from the quote, the target minutes and the list', async () => {
    const product_id = await idOf('Taurus SC'); // any product: 320 oz for $32
    const types = ['Rodent Trapping', 'Bed Bug Treatment'];
    await trx('products_catalog').where({ name: 'Termidor Foam' }).update({ name: 'Other foam' });
    await trx('products_catalog').insert({ name: 'Termidor Foam', best_price: 32 });
    await trx('service_product_usage').whereIn('service_type', types).del();
    await trx('service_product_usage').insert(types.map((service_type) => ({ service_type, product_id, usage_amount: 10, usage_unit: 'fl_oz' })));
    const [traps, bedBug, foam] = [await plan('rodent_trapping'), await plan('bed_bug'), await plan('termite_foam')];
    expect(traps).toMatchObject({ trips: 2, should: { minutes: 32.5, driveMinutes: 12, products: 0.5 } }); // 45 and 20; the traps are for the job
    expect(bedBug).toMatchObject({ trips: 2, should: { minutes: 45, driveMinutes: 12, products: 1 } }); // 60 and 30; both treatments spray
    expect(foam).toMatchObject({ trips: 1, should: { minutes: 55, driveMinutes: 12, products: 32 } }); // one can
    for (const { should } of [traps, bedBug, foam]) expect(should.price).toBeGreaterThan(50);
  });

  it('plans a one-time pest visit, a Bora-Care job and one sealed hole', async () => {
    process.env.GATE_BORACARE_ATTIC_V2 = 'true'; // on in the portal
    await trx('products_catalog').where({ name: 'Bora-Care' }).update({ name: 'Other borate' });
    await trx('products_catalog').insert({ name: 'Bora-Care', best_price: 100, unit_size_oz: 128, active: true });
    await trx('service_product_usage').where({ service_type: 'Quarterly Pest Control' }).del();
    await trx('service_product_usage').insert({ service_type: 'Quarterly Pest Control', product_id: await idOf('Taurus SC'), usage_amount: 10, usage_unit: 'fl_oz' });
    const [oneTime, quarterly, bora, seal] = [await plan('one_time_pest'), await plan('pest_quarterly'), await plan('bora_care'), await plan('exclusion')];
    delete process.env.GATE_BORACARE_ATTIC_V2;
    expect(oneTime.should).toMatchObject({ minutes: 35, products: 1 }); // the first visit of a plan: 25 and 10 to talk
    expect(quarterly.should.products).toBe(1);
    expect(oneTime.should.price).toBeGreaterThan(quarterly.should.price);
    expect(bora.should).toMatchObject({ minutes: 195, products: 700 }); // 7 gallons at 1 to 1
    expect(seal.should).toMatchObject({ price: 195, minutes: 20, products: 0 }); // the job minimum, no inspection fee
  });

  it('gives each one-time lawn treatment its own goal, with its own products', async () => {
    const BUYS = [['Celsius WG', 100, 10], ['LESCO 90/10 Nonionic Surfactant', 32, 320], ['Arena 50 WDG', 100, 40], ['Artavia 2 SC (Azoxy)', 128, 128]];
    for (const [name, best_price, ounces] of BUYS) {
      await trx('products_catalog').where({ name }).update({ name: `Old ${name}` });
      await trx('products_catalog').insert({ name, best_price, unit_size_oz: ounces, container_size: `${ounces} oz`, active: true });
    }
    const [weed, feeding, insects, fungus, plan12] = [await plan('one_time_lawn_weed'), await plan('one_time_lawn_fertilizer'), await plan('one_time_lawn_pest'), await plan('one_time_lawn_fungus'), await plan('lawn_12')];
    expect([weed, feeding, insects, fungus].map(({ of }) => of)).toEqual(['One-time lawn weed control', 'One-time lawn fertilization', 'One-time lawn pest control', 'One-time lawn fungus control']);
    const thousands = 8.545;
    expect(weed.should.products).toBeCloseTo((0.085 * 10 + 0.64 * 0.1) * thousands, 1);
    expect(insects.should.products).toBeCloseTo((6.2 / 28.3495) * 2.5 * thousands, 1);
    expect(fungus.should.products).toBeCloseTo(0.77 * thousands, 1);
    expect(weed.should.price).toBe(feeding.should.price);
    expect(fungus.should.price).toBeGreaterThan(weed.should.price); // the quote adds to insect and fungus work
    // A feeding is the month's own: March's weed preventer and the spot sprays are no part of it.
    const march = (service) => service.months.find(({ month }) => month === 3);
    expect(feeding.months).toHaveLength(12);
    expect(feeding.months.filter(({ items }) => items.length !== 1)).toEqual([]); // July's potassium too
    expect(march(plan12).items.map(({ name }) => name).join()).toMatch(/Dimension/);
    expect(march(feeding).items.map(({ name }) => name)).toEqual([expect.stringMatching(/Micronutrient/)]);
    expect(march(feeding).minutes).toBe(weed.should.minutes);
    expect(feeding).not.toHaveProperty('forOwnLawns');
  });

  it('plans a wasp nest at 4 fl oz of Crosscheck', async () => {
    for (const [name, best_price] of [['LESCO Crosscheck Plus', 128], ['LESCO 90/10 Nonionic Surfactant', 256]]) {
      await trx('products_catalog').where({ name }).update({ name: `Old ${name}` });
      await trx('products_catalog').insert({ name, best_price, unit_size_oz: 128, active: true });
    }
    const nest = await plan('bee_wasp');
    expect(nest.should).toMatchObject({ minutes: 30, products: 4.5 }); // 4 fl oz at $1 and 0.25 at $2
    expect(nest.should.price).toBeGreaterThan(100);
  });

  /** A live price setting for one test, put back after it. */
  const withSetting = async (home, name, value, check) => {
    const saved = home[name];
    home[name] = value;
    try { await check(); } finally { home[name] = saved; }
  };

  /** A product at a made-up package price, in place of the one on file. */
  const product = async (name, over) => {
    await trx('products_catalog').where({ name }).update({ name: `Old ${name}` });
    await trx('products_catalog').insert({ name, active: true, ...over });
  };

  it('plans the seasonal and the one-time mosquito visit', async () => {
    await product('Adjourn SC', { best_price: 128, unit_size_oz: 128 });
    await product('Tekko Pro IGR', { best_price: 256, unit_size_oz: 128 });
    await trx('service_product_usage').where({ service_type: 'Mosquito Treatment - Seasonal Plan' }).del();
    await trx('service_product_usage').insert({ service_type: 'Mosquito Treatment - Seasonal Plan', product_id: await idOf('Adjourn SC'), usage_amount: 1, usage_unit: 'fl_oz', usage_per_1000sf: 0.1 });
    expect((await plan('mosquito_seasonal')).should).toMatchObject({ minutes: 35, products: 1.2 }); // 0.1 fl oz for each of the 12,000 sq ft
    const once = await plan('one_time_mosquito');
    // A fifth of the lot is 2,400 sq ft: 1.6 gallons, each with 1.1 fl oz of Adjourn and 1 of Tekko.
    expect(once.items.map(({ name, amount }) => [name, amount])).toEqual([['Adjourn SC', 1.76], ['Tekko Pro IGR', 1.6]]);
    expect(once.should).toMatchObject({ minutes: 35, products: 4.96 });
    expect(once.should.price).toBeGreaterThanOrEqual(199);
  });

  it('plans the first visit of each station plan: the price that visit bills, its minutes and the stations put in', async () => {
    await product('EVO Express Rodent Bait Station', { cost_per_unit: 20, cost_unit: 'each' });
    await product('Trelona ATBS Bait Station', { cost_per_unit: 25, cost_unit: 'each' });
    await trx('service_product_usage').where({ service_type: 'Rodent Bait' }).del();
    await trx('service_product_usage').insert({ service_type: 'Rodent Bait', product_id: await idOf('Taurus SC'), usage_amount: 10, usage_unit: 'fl_oz' }); // $1
    const [quarterly, rodent, termite] = [await plan('rodent_bait'), await plan('rodent_bait_setup'), await plan('termite_setup')];
    expect(rodent.should).toMatchObject({ price: quarterly.should.price + 99, minutes: 30, products: 101 }); // 5 stations
    expect(rodent.items.at(-1)).toMatchObject({ amount: 5, unit: 'stations' });
    expect(termite.should).toMatchObject({ price: 390, minutes: 69, products: 325 }); // 13 stations
    expect(termite.items).toEqual([expect.objectContaining({ amount: 13, unit: 'stations' })]); // the cartridges come in them
  });

  it('plans the smaller tree and shrub plan, an extra trap check and recurring foam from the quote', async () => {
    await product('Termidor Foam', { best_price: 30 });
    const [shrubs, check, foam] = [await plan('tree_shrub_4'), await plan('rodent_trap_check'), await plan('termite_foam_recurring')];
    expect(shrubs.should).toMatchObject({ price: 93.5, minutes: 27, products: 0 });
    expect(check.should).toMatchObject({ price: 95, minutes: 20, products: 0 });
    expect(foam.should).toMatchObject({ price: 164, minutes: 55, products: 30 });
  });

  it('plans a trench around the home with the termiticide the quote is priced on', async () => {
    await product('Taurus SC', { best_price: 78, unit_size_oz: 78 });
    const { size, items, should } = await plan('trenching');
    expect(size).toBe('232 ft around the home');
    expect(items).toEqual([expect.objectContaining({ name: 'Taurus SC', amount: 77.95, cost: expect.closeTo(77.95, 1) })]);
    expect(should.minutes).toBe(509); // 45, then 1.5 a foot of soil and 3.5 a foot of concrete
    expect(should.price).toBeGreaterThan(2000);
  });

  it('plans a dead rodent within reach with the supplies of the quote, and nothing while it is not sold', async () => {
    expect(await plan('dead_rodent')).toMatchObject({ items: [], should: { price: 199, minutes: 45, products: 12 } });
    await withSetting(RODENT.deadAnimalRemoval.reachable, 'durationMin', 90, async () => { // the office's own minutes, as the quote has them
      expect((await plan('dead_rodent')).should).toMatchObject({ price: 199, minutes: 90 });
    });
    process.env.GATE_DEAD_ANIMAL_REMOVAL = 'false'; // the quote refuses it then
    const without = await plan('dead_rodent');
    expect(without).toMatchObject({ waiting: 'No price' });
    expect(without.should).toBeUndefined();
  });

  it('plans the first visit of a rodent station plan at its application alone when the setup fee is $0', async () => {
    await product('EVO Express Rodent Bait Station', { cost_per_unit: 20, cost_unit: 'each' });
    await trx('service_product_usage').where({ service_type: 'Rodent Bait' }).del();
    await trx('service_product_usage').insert({ service_type: 'Rodent Bait', product_id: await idOf('Taurus SC'), usage_amount: 10, usage_unit: 'fl_oz' });
    const [quarterly, before] = [await plan('rodent_bait'), await plan('rodent_bait_setup')];
    await withSetting(RODENT, 'baitSetupFee', 0, async () => {
      const { should, items } = await plan('rodent_bait_setup');
      expect(should).toMatchObject({ price: quarterly.should.price, minutes: 30, products: before.should.products });
      expect(items).toEqual(before.items);
    });
  });

  it('costs a trench with the product its quote chose', async () => {
    await product('Termidor SC', { best_price: 156, unit_size_oz: 78 }); // $2 an ounce
    await withSetting(SPECIALTY.trenching, 'defaultProductKey', 'termidor_sc', async () => {
      const { items: [used, ...others] } = await plan('trenching');
      expect(others).toEqual([]);
      expect(used.name).toBe('Termidor SC');
      expect(used.cost).toBeCloseTo(used.amount * 2, 1);
    });
  });

  it.each([
    ['the quote throws', () => { throw new Error('refused'); }],
    ['the quote has no line for it', () => ({ lineItems: [] })],
    ['its line lacks what the goal reads', () => ({ lineItems: [{ price: 100, perVisit: 100 }] })],
  ])('keeps the other goals, and logs the one it lacks, when %s', async (_what, answer) => {
    const before = await plannedServices(trx, { now: NOW });
    const generate = pricingEngine.generateEstimate;
    const broken = ['termiteBait', 'trenching'];
    const quotes = jest.spyOn(pricingEngine, 'generateEstimate').mockImplementation((input) => (broken.some((name) => input.services[name]) ? answer() : generate(input)));
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const after = await plannedServices(trx, { now: NOW });
      const lacking = ['termite_bait', 'termite_setup', 'trenching'];
      for (const key of lacking) {
        const goal = after.find((service) => service.key === key);
        expect(goal).toMatchObject({ waiting: expect.any(String) });
        expect(goal.should).toBeUndefined();
        expect(warn).toHaveBeenCalledWith(expect.stringContaining(`No goal for ${key}:`));
      }
      const others = (all) => all.filter(({ key }) => !lacking.includes(key));
      expect(others(after)).toEqual(others(before));
    } finally {
      quotes.mockRestore();
      warn.mockRestore();
    }
  });

  it('puts an extra trap check beside its own goal, not beside the trapping job', async () => {
    await visits(2, 350, 'Rodent Trapping Service');
    await visits(1, 95, 'Rodent Trap Check - Additional');
    await trx('job_costs').where({ service_type: 'Rodent Trap Check - Additional' }).update({ products_cost: 0, total_cost: 14 }); // its goal has no product either
    expect((await row('rodent_trap_check')).made).toMatchObject({ visits: 1, price: 95, noProducts: 0 });
    expect((await row('rodent_trapping')).made).toMatchObject({ visits: 2, price: 350 });
  });

  it('gives no figure where a price or a list is missing', async () => {
    await pestList();
    await trx('products_catalog').where({ name: MICROS }).update({ best_price: null });
    expect(await plan('pest_quarterly')).toMatchObject({ waiting: `No price for ${MICROS}` });
    expect((await plan('pest_quarterly')).should).toBeUndefined();
    await trx('service_product_usage').where({ service_type: 'Quarterly Pest Control' }).del();
    expect((await plan('pest_quarterly')).waiting).toBe('No product list');
  });

  it('has a row for every service by its plain name, with only the plans of one service together', async () => {
    const rows = {};
    for (const { of, name } of await plannedServices(trx, { now: NOW })) (rows[of] ||= []).push(name);
    expect(rows).toMatchObject({ 'Recurring pest': ['Quarterly', 'Bi-monthly', 'Monthly'], 'Recurring lawn': ['9 a year', '12 a year'], 'Recurring tree and shrub': ['6 a year', '4 a year'], 'Recurring mosquito': ['Monthly', 'Seasonal'], 'Rodent bait stations': ['Quarterly', 'Setup'],
      'Termite bait stations': ['Yearly', 'Setup'], 'Rodent trapping': ['Rodent trapping', 'Extra check'] });
    expect(Object.keys(rows)).toEqual(['Recurring pest', 'One-time pest', 'Recurring lawn', 'One-time lawn weed control', 'One-time lawn fertilization', 'One-time lawn pest control', 'One-time lawn fungus control', 'Recurring tree and shrub', 'Recurring mosquito', 'One-time mosquito', 'Rodent bait stations', 'Termite bait stations', 'Cockroach', 'Flea', 'Rodent trapping', 'Rodent carcass removal', 'Bed bug', 'Termite foam', 'Recurring termite foam', 'Termite trenching', 'Bora-Care',
      'Rodent exclusion', 'Bee and wasp', 'WDO inspection']);
  });

  it.each([
    ['Semiannual Pest Control Service', 'Recurring pest', 'Semiannual'],
    ['General Pest Control (Quarterly) Service', 'Recurring pest', 'Quarterly'],
    ['Lawn Care Visit Service', 'Recurring lawn', 'Lawn care'],
    ['Pre-Slab Termidor Service', 'Termite slab pre-treat', 'Slab pre-treat termite'],
    ['Slab Pre-Treat Termite Service', 'Termite slab pre-treat', 'Slab pre-treat termite'],
    ['Termite Installation Setup Service', 'Termite bait stations', 'Termite installation setup'],
    ['Rodent Trap Check - Additional Service', 'Rodent trapping', 'Rodent trap check - additional'],
    ['Cockroach Treatment Service (Vehicle) Service', 'Cockroach, vehicle', 'Cockroach treatment (Vehicle)'],
    ['German Roach Cleanout Service', 'German roach cleanout', 'German roach cleanout'],
    ['Termite Bond Service (10-Year Term)', 'Termite bond', '10-year'],
    ['Rodent Sanitation Service — Light', 'Rodent sanitation', 'Light'],
    ['Dead Rodent Removal', 'Rodent carcass removal', 'Dead rodent removal'],
    ['Semiannual Palm Injection Service', 'Recurring palm injection', 'Semiannual'],
    ['Termite Pretreatment Service', 'Termite pretreatment', 'Termite pretreatment'],
    ['One-Time Lawn Weed Control Service', 'One-time lawn weed control', 'One-time lawn weed control'],
    ['One-Time Lawn Care Service', 'One-time lawn', 'One-time lawn care'],
  ])('puts %s on the row %s', (booked, of, name) => {
    expect(lineOf(booked)).toMatchObject({ of, name });
  });

  it('shows every visit and every dollar once: on the row of its service, or as a free one', async () => {
    await visits(3, 100);
    await visits(2, 350, 'Rodent Trapping Service');
    await visits(1, 95, 'Rodent Trap Check - Additional');
    await visits(4, 90, 'Pest Control'); // no schedule: it could be any plan
    await visits(1, 110, 'General Pest Control');
    await visits(2, 600, 'Slab Pre-Treat Termite Service');
    await visits(1, 0, 'Pre-Slab Termidor');
    await visits(1, 80, 'Gutter Cleaning');
    await visits(1, 0, 'Waves Assessment');
    await visits(1, 0, 'Pest Control Re-Service');
    await visits(1, 0, 'Termite Re-Service'); // this one puts a slab job right, booked under its older name
    const idOfVisit = (service_type) => trx('job_costs').where({ service_type }).first('scheduled_service_id', 'customer_id');
    const [caused, slab] = [await idOfVisit('Termite Re-Service'), await idOfVisit('Pre-Slab Termidor')];
    await trx('scheduled_services').where({ id: caused.scheduled_service_id }).update({ is_callback: true, customer_id: slab.customer_id, corrects_visit_id: slab.scheduled_service_id, corrects_visit_set_by: 'office' });
    await trx('job_costs').where({ scheduled_service_id: caused.scheduled_service_id }).update({ customer_id: slab.customer_id });
    const { free, total } = await getRealMargins(trx, { now: NOW });
    const shown = (await lines()).filter(({ made }) => made);
    expect(shown.filter(({ noPlan }) => noPlan).map(({ of, made }) => [of, made.visits, made.price]).sort()).toEqual([['Gutter cleaning', 1, 80], ['Recurring pest', 5, 94], ['Termite slab pre-treat', 3, 400]]);
    const add = (valueOf) => shown.reduce((sum, { made }) => sum + valueOf(made), 0);
    expect(add(({ visits: count }) => count) + add(({ returns }) => returns) + free.reduce((sum, { visits: count }) => sum + count, 0)).toBe(total.visits);
    expect(total.visits).toBe(18);
    expect(shown.find(({ of }) => of === 'Termite slab pre-treat').made).toMatchObject({ visits: 3, returns: 1 });
    // Gutter cleaning is on no list and says nothing of a schedule: it is not called one-time.
    expect(shown.filter(({ heading }) => heading === 'Other').map(({ of }) => of)).toEqual(['Gutter cleaning']);
    expect(add(({ visits: count, price }) => count * price)).toBeCloseTo(total.billed, 2);
    expect(add(({ visits: count, kept }) => count * kept) + free.reduce((sum, { buyer }) => sum + buyer.kept, 0)).toBeCloseTo(total.buyer.kept, 1);
  });

  it('has a new service by itself, no retired one and no second row for one that is there', async () => {
    const add = (name, over) => trx('services').insert({ service_key: `sample_${randomUUID().slice(0, 8)}`, name, category: 'other', is_active: true, is_archived: false, ...over });
    await add('Gopher Control Service');
    await add('Old Sample Service', { is_active: false });
    await add('Closed Sample Service', { is_archived: true });
    await trx('services').where({ service_key: 'tick_control' }).del();
    await add('Tick Control Service', { service_key: 'tick_control' }); // retired in retired-sale-catalog.js
    await visits(1, 120, 'Honey Bee Removal Service'); // retired too, and somebody had one
    const shown = await lines();
    const named = (of) => shown.filter((line) => line.of === of);
    expect(named('Gopher control')).toEqual([expect.objectContaining({ noPlan: true, made: null })]);
    for (const of of ['Old sample', 'Closed sample', 'Tick', 'Waves assessment', 'Pest control re-service']) expect(named(of)).toEqual([]);
    expect(named('Honey bee removal')).toEqual([expect.objectContaining({ made: expect.objectContaining({ visits: 1 }) })]);
    const idle = shown.filter(({ noPlan, made }) => noPlan && !made).map(({ of }) => of);
    expect(new Set(idle).size).toBe(idle.length);
    expect(shown.filter(({ made, should, waiting }) => !made && !should && !waiting).some(({ of }) => ['Recurring pest', 'Recurring lawn', 'Recurring mosquito'].includes(of))).toBe(false);
  });

  it('places every service sold once, as recurring or one-time by how it is billed', async () => {
    const sold = await trx('services').where({ is_active: true, is_archived: false }).select('name', 'billing_type');
    const { names, headings } = await offeredServices(trx);
    const shown = await lines();
    expect(names.length).toBeGreaterThan(50);
    for (const name of names) {
      const placed = new Set(shown.filter(({ of }) => of === lineOf(name).of).map(({ heading }) => heading));
      expect([name, [...placed]]).toEqual([name, [headings.get(lineOf(name).of)]]);
      if (sold.find((one) => one.name === name).billing_type === 'recurring') expect([name, [...placed]]).toEqual([name, ['Recurring']]);
    }
    expect(shown.filter(({ heading }) => !['Recurring', 'One-time'].includes(heading))).toEqual([]);
    const headingOf = (of) => shown.find((line) => line.of === of)?.heading;
    expect(['Recurring lawn', 'Recurring mosquito', 'Recurring pest', 'Recurring tree and shrub', 'Rodent bait stations', 'Termite bait stations', 'Termite bond'].map(headingOf)).toEqual(Array(7).fill('Recurring'));
    expect(['One-time lawn weed control', 'One-time mosquito', 'One-time pest', 'Bee and wasp', 'Cockroach', 'Flea', 'Rodent exclusion', 'WDO inspection'].map(headingOf)).toEqual(Array(8).fill('One-time'));
  });

  it('puts the visits of a service beside its goal as soon as it has one', async () => {
    await visits(2, 600, 'Pre-Slab Termidor');
    const { byName } = await getRealMargins(trx, { now: NOW });
    const goal = { key: 'slab', of: 'Termite slab pre-treat', booked: ['Slab Pre-Treat Termite Service'], should: { price: 700 } };
    expect(marginLines([goal], byName, { names: ['Slab Pre-Treat Termite Service'], headings: new Map([['Termite slab pre-treat', 'One-time']]) })).toEqual([{ key: 'slab', of: 'Termite slab pre-treat', heading: 'One-time', should: { price: 700 }, visitIds: Object.values(byName)[0].visitIds, made: expect.objectContaining({ visits: 2, price: 600 }) }]);
  });

  it('counts a visit booked under an older name of the same service', async () => {
    await visits(6, 100);
    await visits(3, 100, 'Pest Control');
    await visits(2, 100, 'Quarterly Pest Control');
    await trx('scheduled_services').where({ service_type: 'Pest Control' }).update({ recurring_pattern: 'quarterly' });
    await visits(4, 100, 'Pest Control'); // no schedule: it could be any plan, so it is on none
    expect((await row('pest_quarterly')).made.visits).toBe(11);
  });

  it('counts the trap check of a trapping job as one of its visits', async () => {
    await visits(3, 350, 'Rodent Trapping Service');
    await visits(1, 0, 'Rodent Trapping Follow-Up Visit Service');
    expect((await row('rodent_trapping')).made).toMatchObject({ visits: 4, unbilled: 1, price: 262.5, minutes: 60, driveMinutes: 12, products: 9 });
  });

  it('counts the visits billed $0 in what was made', async () => {
    await pestList();
    await visits(9, 100);
    await visits(3, 0);
    const { made } = await row('pest_quarterly');
    // Twelve visits billed $900: $75 each, less 84 minutes at the rate and $9 of products.
    const { labor, drive } = made;
    expect(made).toMatchObject({ visits: 12, unbilled: 3, price: 75, minutes: 60, driveMinutes: 12, products: 9 });
    expect(made.kept).toBeCloseTo(75 - labor - drive - 9, 1);
    expect(made.marginPct).toBeCloseTo((made.kept / 75) * 100, 1);
    expect((await row('flea')).made).toBeNull();
    // A free return adds its cost to what the twelve kept, and is not a thirteenth visit.
    const { customer_id } = await trx('job_costs').where({ revenue: 100 }).first('customer_id');
    const id = randomUUID();
    await trx('scheduled_services').insert({ id, customer_id, service_type: 'Pest Control Re-Service', status: 'completed', scheduled_date: '2026-12-20', is_callback: true });
    await trx('job_costs').insert({ customer_id, scheduled_service_id: id, service_date: '2026-12-20', service_type: 'Pest Control Re-Service', revenue: 0, labor_cost: 0, drive_cost: 14, products_cost: 9,
      total_cost: 23, products_used: '[]', charged_on_job_minutes: 60, charged_drive_minutes: 24 });
    const { made: after } = await row('pest_quarterly');
    expect(after).toMatchObject({ visits: 12, returns: 1, price: 75, minutes: 60, products: 9 });
    expect(after.returnsCost).toBeGreaterThan(0);
    expect(after.kept).toBeCloseTo(made.kept - after.returnsCost, 1);
    await trx('scheduled_services').update({ is_callback: true });
    expect((await row('pest_quarterly')).made.visits).toBe(9); // a return with no known cause has a row of its own
  });
});
