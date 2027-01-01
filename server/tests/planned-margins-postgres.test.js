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
const { plannedServices } = require('../services/planned-margins');
const { lineOf, marginLines, offeredServices } = require('../services/margin-rows');

jest.setTimeout(60000);
const NOW = new Date('2026-12-28T17:00:00Z');
const SAVED = ['GATE_LAWN_V13', 'GATE_TECH_COST_RATES'].map((name) => [name, process.env[name]]);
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
  const lines = async () => marginLines(await plannedServices(trx, { now: NOW }), (await getRealMargins(trx, { now: NOW })).byName, await offeredServices(trx));
  const row = async (key) => (await lines()).find((service) => service.key === key);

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

  it('counts bait blocks for every station of the quote, by the weight of a block', async () => {
    const product_id = await idOf('Taurus SC'); // any product: its package becomes 320 oz of 1 oz blocks
    await trx('products_catalog').where({ id: product_id }).update({ unit_size_oz: 320, unit_weight_oz: 1, container_size: '20 lb' });
    await trx('service_product_usage').where({ service_type: 'Rodent Bait' }).del();
    await trx('service_product_usage').insert({ service_type: 'Rodent Bait', product_id, usage_amount: 6, usage_unit: 'blocks' });
    expect((await plan('rodent_bait')).items).toEqual([expect.objectContaining({ amount: 30, cost: expect.closeTo(3, 6) })]); // 5 stations
  });

  it('prices termite bait as the yearly plan a new quote sells, with a year of cartridges', async () => {
    const name = 'Trelona Compressed Termite Bait Cartridges';
    await trx('products_catalog').where({ name }).update({ name: 'Other cartridges' });
    await trx('products_catalog').insert({ name, cost_per_unit: 7, cost_unit: 'each' });
    const { should, items } = await plan('termite_bait');
    expect(should.price).toBeGreaterThan(200); // the yearly fee, never a quarter of it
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
    expect(oneTime.should).toMatchObject({ minutes: 30, products: 1 });
    expect(quarterly.should.products).toBe(1);
    expect(oneTime.should.price).toBeGreaterThan(quarterly.should.price);
    expect(bora.should).toMatchObject({ minutes: 195, products: 700 }); // 7 gallons at 1 to 1
    expect(seal.should).toMatchObject({ price: 195, minutes: 20, products: 0 }); // the job minimum, no inspection fee
  });

  it('plans a wasp nest at 2 gallons of mix', async () => {
    for (const [name, best_price] of [['LESCO Crosscheck Plus', 128], ['LESCO 90/10 Nonionic Surfactant', 256]]) {
      await trx('products_catalog').where({ name }).update({ name: `Old ${name}` });
      await trx('products_catalog').insert({ name, best_price, unit_size_oz: 128, active: true });
    }
    const nest = await plan('bee_wasp');
    expect(nest.should).toMatchObject({ minutes: 30, products: 2.25 }); // 2 fl oz at $1 and 0.125 at $2
    expect(nest.should.price).toBeGreaterThan(100);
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
    expect(rows).toMatchObject({ Pest: ['Quarterly', 'Bi-monthly', 'Monthly'], Lawn: ['9 visits', '12 visits'] });
    expect(Object.keys(rows)).toEqual(['Pest', 'One-time pest', 'Lawn', 'Tree and shrub', 'Mosquito', 'Rodent bait stations', 'Termite bait stations', 'Cockroach', 'Flea', 'Rodent trapping', 'Bed bug', 'Termite foam', 'Bora-Care',
      'Rodent exclusion', 'Bee and wasp', 'WDO inspection']);
  });

  it.each([
    ['Semiannual Pest Control Service', 'Pest', 'Semiannual'],
    ['General Pest Control (Quarterly) Service', 'Pest', 'Quarterly'],
    ['Lawn Care Visit Service', 'Lawn', 'Lawn care'],
    ['Pre-Slab Termidor Service', 'Slab pre-treat', 'Slab pre-treat termite'],
    ['Slab Pre-Treat Termite Service', 'Slab pre-treat', 'Slab pre-treat termite'],
    ['Termite Installation Setup Service', 'Termite bait stations', 'Termite installation setup'],
    ['Rodent Trap Check - Additional Service', 'Rodent trapping', 'Rodent trap check - additional'],
    ['Cockroach Treatment Service (Vehicle) Service', 'Cockroach, vehicle', 'Cockroach treatment (Vehicle)'],
    ['German Roach Cleanout Service', 'German roach cleanout', 'German roach cleanout'],
    ['Termite Bond Service (10-Year Term)', 'Termite bond', '10-year'],
    ['Rodent Sanitation Service — Light', 'Rodent sanitation', 'Light'],
    ['Termite Pretreatment Service', 'Termite pretreatment', 'Termite pretreatment'],
    ['One-Time Lawn Weed Control Service', 'One-time lawn weed control', 'One-time lawn weed control'],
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
    const { free, total } = await getRealMargins(trx, { now: NOW });
    const shown = (await lines()).filter(({ made }) => made);
    expect(shown.filter(({ noPlan }) => noPlan).map(({ of, made }) => [of, made.visits, made.price]).sort()).toEqual([['Gutter cleaning', 1, 80], ['Pest', 5, 94], ['Rodent trapping', 1, 95], ['Slab pre-treat', 3, 400]]);
    const add = (valueOf) => shown.reduce((sum, { made }) => sum + valueOf(made), 0);
    expect(add(({ visits: count }) => count) + free.reduce((sum, { visits: count }) => sum + count, 0)).toBe(total.visits);
    expect(total.visits).toBe(17);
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
    expect(shown.filter(({ made, should, waiting }) => !made && !should && !waiting).some(({ of }) => ['Pest', 'Lawn', 'Mosquito'].includes(of))).toBe(false);
  });

  it('puts the visits of a service beside its goal as soon as it has one', async () => {
    await visits(2, 600, 'Pre-Slab Termidor');
    const { byName } = await getRealMargins(trx, { now: NOW });
    const goal = { key: 'slab', of: 'Slab pre-treat', booked: ['Slab Pre-Treat Termite Service'], should: { price: 700 } };
    expect(marginLines([goal], byName, ['Slab Pre-Treat Termite Service'])).toEqual([{ key: 'slab', of: 'Slab pre-treat', should: { price: 700 }, made: expect.objectContaining({ visits: 2, price: 600 }) }]);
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
    await trx('scheduled_services').update({ is_callback: true });
    expect((await row('pest_quarterly')).made.visits).toBe(9); // a free return has a row of its own
  });
});
