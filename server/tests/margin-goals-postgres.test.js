// GATE_MARGIN_GOALS on the migrated schema (one rolled-back transaction per test): the $45 hour, the yard sign and empty paid time on
// Pricing > Margins, and that no quote or stored cost reads any of them. Prices, people and visits are made up.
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
const mockOwner = { id: null };
jest.mock('../services/ops-buyer-metrics', () => ({ ...jest.requireActual('../services/ops-buyer-metrics'), resolveOwnerTechnician: async () => (mockOwner.id ? { id: mockOwner.id } : { reason: 'none' }) }));

const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const pricingEngine = require('../services/pricing-engine');
const jobCosting = require('../services/job-costing');
const { getRealMargins, jobMargins } = require('../services/real-margins');
const { besideMade, plannedServices } = require('../services/planned-margins');
const { offeredServices } = require('../services/margin-rows');
const { emptyPaidTime } = require('../services/margin-goals');

jest.setTimeout(60000);
const NOW = new Date('2026-12-28T17:00:00Z');
const GATES = ['GATE_MARGIN_GOALS', 'GATE_LAWN_V13', 'GATE_TECH_COST_RATES'];
const SAVED = GATES.map((name) => [name, process.env[name]]);
const SIGN = 'Yard sign 6x6 with stake (Great Lakes)';
const STICKER = 'Termite protection notice sticker 5.5x4';
const SPRAY = 'Taurus SC';
const PRODUCTS = [SPRAY, 'Celsius WG', 'Arena 50 WDG', 'LESCO 90/10 Nonionic Surfactant', 'LESCO Crosscheck Plus', 'LESCO Nutra-TECH T&O Micronutrient Package'];
const on = () => { process.env.GATE_MARGIN_GOALS = 'true'; };

postgres('margin goals (live Postgres)', () => {
  let database;
  let trx;

  beforeAll(async () => {
    const target = new URL(process.env.DATABASE_URL);
    const worktreeId = String(process.env.WAVES_WORKTREE_ID || '').replaceAll('-', '');
    const privateQa = process.env.WAVES_LOCAL_DEV === '1' && /^[a-f0-9]{32}$/.test(worktreeId) && target.pathname === `/waves_qa_${worktreeId}`;
    const ci = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(target.hostname) && target.pathname === '/waves_test';
    if (!privateQa && !ci) throw new Error("Use this worktree's private QA database or the isolated CI database");
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  afterAll(async () => { if (database) await database.destroy(); });
  beforeEach(async () => {
    delete process.env.GATE_MARGIN_GOALS;
    process.env.GATE_LAWN_V13 = 'true';
    process.env.GATE_TECH_COST_RATES = 'true';
    mockOwner.id = null;
    trx = await database.transaction();
    mockConnection = trx;
    await trx('job_costs').del();
    await trx('time_entry_daily_summary').del();
    await trx('products_catalog').where({ name: SIGN }).update({ name: 'Other sign' });
    const stored = new Set(await trx('products_catalog').pluck('name')); // the seed has not all of them
    await trx('products_catalog').insert(PRODUCTS.map((name) => ({ name, active: true })).filter(({ name }) => !stored.has(name)));
    await trx('products_catalog').update({ best_price: 32, cost_per_unit: null });
    await trx('products_catalog').whereNull('unit_size_oz').update({ container_size: '2.5 gal', unit_size_oz: 320 });
    await trx('products_catalog').where({ name: STICKER }).del();
    await trx('products_catalog').insert({ name: STICKER, active: true, container_size: '500 count', inventory_unit: 'each', best_price: 120 });
    for (const service_type of ['Quarterly Pest Control', 'Rodent Bait', 'Cockroach Treatment']) {
      await trx('service_product_usage').where({ service_type }).del();
      await trx('service_product_usage').insert({ service_type, product_id: (await trx('products_catalog').where({ name: SPRAY }).first('id')).id, usage_amount: 2, usage_unit: 'fl_oz' });
    }
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await trx.rollback();
    for (const [name, value] of SAVED) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  });

  const addSign = (over = {}) => trx('products_catalog').insert({ name: SIGN, active: true, container_size: '1000 count', inventory_unit: 'each', best_price: 346, cost_per_unit: 0.346, cost_unit: 'each', ...over });
  const planned = async () => new Map((await plannedServices(trx, { now: NOW })).map((service) => [service.key, service]));
  const person = async (card = true) => {
    const [{ id }] = await trx('technicians').insert({ name: 'Sample Technician', role: 'technician', active: true }).returning('id');
    if (card) await trx('technician_cost_cards').insert({ technician_id: id, effective_date: '2026-01-01', kind: 'imputed', imputed_hourly_rate: 30, paid_hours_per_week: 40, paid_hours_per_day: 10, paid_days_off_per_year: 0 });
    return id;
  };
  const clock = (technician_id, work_date, minutes, meal = 0) => trx('time_entry_daily_summary').insert({ technician_id, work_date, total_shift_minutes: minutes, unpaid_meal_minutes: meal });
  const visit = async (technician_id, day, [onJob, drive], revenue = 100, service_type = 'Quarterly Pest Control Service') => {
    const [{ id: customer_id }] = await trx('customers').insert({ id: randomUUID(), first_name: 'Sample', last_name: 'Customer', phone: '+19415550142' }).returning('id');
    const scheduled_service_id = randomUUID();
    await trx('scheduled_services').insert({ id: scheduled_service_id, customer_id, technician_id, service_type, status: 'completed', scheduled_date: day });
    const [record] = await trx('service_records').insert({ customer_id, technician_id, service_type, status: 'completed', scheduled_service_id, service_date: day }).returning('id');
    await trx('job_costs').insert({ customer_id, technician_id, scheduled_service_id, service_record_id: record.id, service_date: day, service_type, revenue, labor_cost: 0, drive_cost: 0, products_cost: 10,
      total_cost: 10, products_used: '[]', charged_on_job_minutes: onJob, charged_drive_minutes: drive });
  };
  const emptyTime = async () => (await getRealMargins(trx, { now: NOW })).emptyTime;

  it('changes nothing while the switch is off', async () => {
    await addSign();
    const { should, items } = (await planned()).get('pest_quarterly');
    expect((should.labor / should.minutes) * 60).toBeCloseTo(35, 1);
    expect(items.map(({ name }) => name)).not.toContain(SIGN);
    const margins = await getRealMargins(trx, { now: NOW });
    expect(margins.buyerRate).toBe(35);
    expect(margins).not.toHaveProperty('emptyTime');
    expect(margins).not.toHaveProperty('van');
  });

  it('counts an hour at $45 in Should, in Made and in the job margin of the Dashboard', async () => {
    const technician = await person();
    await visit(technician, '2026-12-10', [40, 20]);
    expect((await jobMargins(trx, '2026-12-01', '2026-12-27')).all).not.toBe(45);
    on();
    await addSign();
    const { should } = (await planned()).get('pest_quarterly');
    expect((should.labor / should.minutes) * 60).toBeCloseTo(45, 1);
    expect(should.drive / should.driveMinutes).toBeCloseTo(45 / 60, 2);
    const margins = await getRealMargins(trx, { now: NOW });
    expect(margins.buyerRate).toBe(45);
    // The drive has no trip on file, so it is the 12-minute default: 52 minutes at $45 is $39, and $10 of products.
    expect(margins.total.buyer.kept).toBeCloseTo(51, 2);
    expect(await jobMargins(trx, '2026-12-01', '2026-12-27')).toEqual({ all: 51, byTechnician: new Map([[technician, 51]]) });
  });

  it('reads the margin of the Dashboard with no cost card, in as many queries for three technicians as for one', async () => {
    on();
    const read = async () => {
      const asked = [];
      const note = ({ sql }) => asked.push(sql);
      trx.on('query', note);
      const { all, byTechnician } = await jobMargins(trx, '2026-12-01', '2026-12-27');
      trx.removeListener('query', note);
      return { all, people: [...byTechnician.values()], count: asked.length, cards: asked.filter((sql) => /technician_cost_cards/.test(sql)).length };
    };
    mockOwner.id = await person();
    await visit(await person(), '2026-12-10', [30, 12]);
    const one = await read();
    expect(one.cards).toBe(0);
    for (let i = 0; i < 2; i += 1) await visit(await person(), '2026-12-10', [30, 12]);
    const three = await read();
    expect(three).toEqual({ ...one, people: [one.all, one.all, one.all] });
    // The Margins screen prices the same visits, cards and all, at the same margin.
    expect((await getRealMargins(trx, { now: NOW })).total.buyer.marginPct).toBe(one.all);
  });

  it('shows that margin on the Dashboard, for all and by technician, and the stored one while the switch is off', async () => {
    const { computeCoreKpis } = require('../routes/admin-dashboard');
    const technician = await person();
    await visit(technician, '2026-12-10', [40, 20]);
    await trx('service_records').where({ technician_id: technician }).update({ revenue: 100, labor_hours: 1, gross_profit: 70, gross_margin_pct: 70 });
    const shown = async () => {
      const kpis = await computeCoreKpis('mtd', { from: '2026-12-01', to: '2026-12-27' });
      return [kpis.financial.grossMarginWeighted, kpis.leaderboard.find(({ techId }) => techId === technician).margin];
    };
    expect(await shown()).toEqual([70, 70]);
    on();
    expect(await shown()).toEqual([51, 51]);
    jest.spyOn(require('../services/real-margins'), 'jobMargins').mockRejectedValueOnce(new Error('made up'));
    expect(await shown()).toEqual([null, null]); // not known, and not the stored margin at another hour
  });

  it('moves no quote, no price setting and no stored job cost', async () => {
    await addSign();
    const home = { propertyType: 'single_family', stories: 1, homeSqFt: 2150, lotSqFt: 12000, lawnSqFt: 8545, measuredTurfSf: 8545, bedArea: 1400 };
    const jobs = [{ pest: { frequency: 'quarterly' } }, { pest: { frequency: 'monthly' } }, { mosquito: { tier: 'monthly12' } }, { treeShrub: {} }, { rodentBait: {} }, { oneTimePest: {} }, { flea: {} }, { stinging: {} },
      { lawn: { track: 'st_augustine', tier: 'premium', lawnFreq: 12 } }, { boraCare: { atticSqFt: 1500 } }, { foam: { points: 5 } }, { exclusion: { pricingVersion: 'v2', standardWireMeshPoints: 1 } }];
    const read = async () => {
      await pricingEngine.syncConstantsFromDB(trx);
      const { GLOBAL } = require('../services/pricing-engine/constants');
      return {
        quotes: jobs.map((services) => ({ ...pricingEngine.generateEstimate({ ...home, services }), generatedAt: null })),
        settings: [GLOBAL.LABOR_RATE, GLOBAL.DRIVE_TIME],
        stored: await jobCosting.getFinancials(trx, '2026-12-10'),
        rows: await trx('pricing_config').whereIn('config_key', ['global_labor_rate', 'global_drive_time']).orderBy('config_key').select('config_key', 'data'),
      };
    };
    const before = await read();
    expect(before.quotes.every(({ lineItems }) => lineItems.length > 0)).toBe(true);
    expect(before.settings).toEqual([35, 12]);
    on();
    await planned();
    await getRealMargins(trx, { now: NOW });
    expect(await read()).toEqual(before);
  });

  it('is read by the two Margins services only', () => {
    const dir = path.join(__dirname, '..');
    const readers = ['services', 'routes'].flatMap((folder) => fs.readdirSync(path.join(dir, folder), { recursive: true }).map((file) => path.join(folder, file)))
      .filter((file) => file.endsWith('.js') && /require\('[^']*\/margin-goals'\)/.test(fs.readFileSync(path.join(dir, file), 'utf8')));
    expect(readers.sort()).toEqual(['services/planned-margins.js', 'services/real-margins.js']);
  });

  it('adds one sign at the catalog price to a visit that leaves one, and to no other', async () => {
    await addSign();
    const before = await planned();
    on();
    const after = await planned();
    const added = (key) => Math.round((after.get(key).should.products - before.get(key).should.products) * 100) / 100;
    expect(after.get('pest_quarterly').items).toContainEqual(expect.objectContaining({ name: SIGN, amount: 1, cost: expect.closeTo(0.346, 6) }));
    expect(['pest_quarterly', 'one_time_pest', 'cockroach', 'bee_wasp'].map(added).every((cost) => cost >= 0.34 && cost <= 0.35)).toBe(true);
    expect(after.get('lawn_12').items).toEqual([expect.objectContaining({ name: SIGN })]);
    expect(added('lawn_12')).toBeCloseTo(0.35, 1);
    expect(after.get('lawn_12').months[0].products - before.get('lawn_12').months[0].products).toBeCloseTo(0.35, 1);
    for (const key of ['rodent_bait', 'wdo', 'exclusion']) expect(added(key)).toBe(0);
  });

  it('reads the price of a thousand as a thousand when the catalog has no price for one', async () => {
    await addSign({ cost_per_unit: null, cost_unit: null });
    on();
    expect((await planned()).get('pest_quarterly').items.at(-1)).toMatchObject({ name: SIGN, cost: expect.closeTo(0.346, 6) });
  });

  it('gives no goal while the sign has no price, and still one where none is left', async () => {
    await addSign({ best_price: null, cost_per_unit: null, cost_unit: null });
    on();
    const services = await planned();
    for (const key of ['pest_quarterly', 'lawn_12', 'cockroach']) {
      expect(services.get(key)).toMatchObject({ waiting: `No price for ${SIGN}` });
      expect(services.get(key).should).toBeUndefined();
    }
    expect(services.get('rodent_bait').should.price).toBeGreaterThan(0);
  });

  it('does not know empty time until a hired technician has clocked', async () => {
    on();
    const owner = await person();
    await visit(owner, '2026-12-10', [40, 20]); // a visit on a cost card's planned day is no clocked hour
    expect(await emptyTime()).toEqual({ reason: 'No clocked hours yet' });
    await clock(owner, '2026-12-10', 600);
    expect(await emptyTime()).toEqual({ reason: 'No technician is marked as the owner' });
    mockOwner.id = owner;
    expect(await emptyTime()).toEqual({ reason: 'No clocked hours yet' });
    await clock(await person(false), '2026-12-11', 600);
    expect(await emptyTime()).toEqual({ reason: 'A clocked day has no cost card' });
  });

  it('counts the clocked hours short of 36 of 40 with work in them, at the card, once', async () => {
    on();
    mockOwner.id = await person();
    const hired = await person();
    await clock(hired, '2026-12-10', 630, 30); // 10 paid hours
    await clock(hired, '2026-12-11', 600);
    await visit(hired, '2026-12-10', [300, 120]); // 7 hours of work
    await visit(hired, '2026-12-11', [330, 90]); // and 7 more
    await visit(hired, '2026-12-14', [60, 0]); // a day nobody clocked counts on neither side
    // 20 paid hours should hold 18 of work. They held 14: 4 empty hours at $30.
    expect(await emptyTime()).toEqual({ paidHours: 20, emptyHours: 4, cost: 120 });
    await visit(hired, '2026-12-11', [240, 60]); // 5 more hours fill it
    expect(await emptyTime()).toEqual({ paidHours: 20, emptyHours: 0, cost: 0 });
  });

  it('reads empty time in as many queries for a year of two technicians as for one day of one', async () => {
    mockOwner.id = await person();
    const queries = async () => {
      let count = 0;
      const counted = () => { count += 1; };
      trx.on('query', counted);
      const found = await emptyPaidTime(trx, { from: '2026-01-01', now: NOW });
      trx.removeListener('query', counted);
      return [count, found.paidHours];
    };
    const [first, second] = [await person(), await person()];
    // Hired, with the wage on the profile: a pay rate to look up as well.
    await trx('technicians').whereIn('id', [first, second]).update({ employment_type: 'w2', pay_rate: 21 });
    for (const technician_id of [first, second]) await trx('technician_cost_cards').insert({ technician_id, effective_date: '2026-01-02', kind: 'w2', paid_hours_per_week: 40, paid_hours_per_day: 10, paid_days_off_per_year: 0 });
    await clock(first, '2026-12-10', 600);
    await visit(first, '2026-12-10', [300, 120]);
    const [few, hours] = await queries();
    expect(hours).toBe(10);
    for (let day = 1; day <= 28; day += 1) for (const id of [first, second]) await clock(id, `2026-11-${String(day).padStart(2, '0')}`, 600);
    for (const id of [first, second]) await visit(id, '2026-11-10', [300, 120]);
    expect(await queries()).toEqual([few, 570]);
  });

  it('reads the clock, the cost cards and the owner once for a whole Margins request, and only what its margin needs for the Dashboard', async () => {
    on();
    mockOwner.id = await person();
    for (let i = 0; i < 2; i += 1) {
      const hired = await person();
      await clock(hired, '2026-12-10', 600);
      await visit(hired, '2026-12-10', [300, 120]);
      await visit(hired, '2026-12-11', [30, 12], 80, 'Monthly Lawn Care Service');
    }
    const owner = jest.spyOn(require('../services/ops-buyer-metrics'), 'resolveOwnerTechnician');
    const readsOf = async (work) => {
      const asked = [];
      const note = ({ sql }) => asked.push(sql);
      trx.on('query', note);
      const found = await work();
      trx.removeListener('query', note);
      return { found, of: (table) => asked.filter((sql) => sql.includes(`from "${table}"`)).length };
    };
    const margins = await readsOf(() => getRealMargins(trx, { now: NOW }));
    expect(['time_entry_daily_summary', 'technician_cost_cards', 'vehicle_cost_cards'].map(margins.of)).toEqual([1, 1, 1]);
    expect(owner).toHaveBeenCalledTimes(1);
    expect(margins.found.emptyTime).toEqual({ paidHours: 20, emptyHours: 4, cost: 120 });
    expect(margins.found.van).toMatchObject({ miles: expect.any(Number), gas: expect.any(Number), upkeep: expect.any(Number) });
    expect(margins.found.total.yours.marginPct).toBe(-9.4);
    const dashboard = await readsOf(() => jobMargins(trx, '2026-10-01', '2026-12-27'));
    expect(['lawn_protocols', 'property_application_history', 'products_catalog', 'technician_cost_cards'].map(dashboard.of)).toEqual([0, 0, 0, 0]);
    expect(dashboard.found.all).toBe(margins.found.total.buyer.marginPct);
  });

  it('takes the sign into the goal of the lawns a plan was done on', async () => {
    await addSign();
    const technician = await person();
    await visit(technician, '2026-12-10', [40, 20], 80, 'Monthly Lawn Care Service');
    const { customer_id } = await trx('job_costs').first('customer_id');
    await trx('scheduled_services').where({ customer_id }).update({ recurring_pattern: 'monthly' });
    await trx('customer_turf_profiles').insert({ customer_id, lawn_sqft: 6000, active: true, grass_type: 'st_augustine' });
    const goal = async () => {
      const real = await getRealMargins(trx, { now: NOW });
      const { should, made } = (await besideMade(trx, await plannedServices(trx, { now: NOW }), real, await offeredServices(trx))).find(({ key }) => key === 'lawn_12');
      expect(made).toMatchObject({ visits: 1, noGoal: 0 });
      return should;
    };
    const before = await goal();
    on();
    const after = await goal();
    expect(after.products - before.products).toBeCloseTo(0.35, 1);
    expect((after.labor / after.minutes) * 60).toBeCloseTo(45, 1);
  });
});
