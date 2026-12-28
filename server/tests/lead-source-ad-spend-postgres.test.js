// Real migrated PostgreSQL, synthetic rows, rolled back after every test. Runs in the existing DB-gated CI step.
const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const { calculateAllSourceROI } = require('../services/lead-attribution');

const JUNE = [new Date('2031-06-01T04:00:00Z'), new Date('2031-07-01T03:59:59Z')];
const HALF_JUNE = [JUNE[0], new Date('2031-06-16T03:59:59Z')];

describeDb('what the ad platforms charged, on the lead sources', () => {
  let database;
  let trx;
  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    if (!['localhost', '127.0.0.1'].includes(new URL(connection).hostname)) throw new Error('Use a disposable local or CI database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => {
    trx = await database.transaction();
    require('../models/db').connection = trx;
    await trx('lead_sources').update({ source_type: 'other', monthly_cost: 0 }); // the seeded sources stay out of the way
  });
  afterEach(() => trx.rollback());
  afterAll(() => database.destroy());

  const add = async (table, fields) => (await trx(table).insert(fields).returning('id'))[0].id;
  const source = (name, type, fields) => add('lead_sources', { name, source_type: type, channel: 'paid', ...fields });
  const leads = async (id, n) => { for (let i = 0; i < n; i += 1) await add('leads', { lead_source_id: id, first_name: 'Sample', status: 'new', first_contact_at: '2031-06-05T15:00:00Z' }); };
  async function spend(platform, days) {
    const campaign = await add('ad_campaigns', { platform, campaign_name: 'Sample campaign' });
    for (const [date, cost] of days) await trx('ad_performance_daily').insert({ campaign_id: campaign, date, cost });
  }
  const typed = (id, category, amount) => trx('lead_source_costs').insert({ lead_source_id: id, month: '2031-06-01', cost_category: category, cost_amount: amount });
  const costs = async (window = JUNE, options) => Object.fromEntries((await calculateAllSourceROI(...window, options)).filter((r) => r.source.name.startsWith('Fx')).map((r) => [r.source.name, r.totalCost]));

  test('Google Ads spend goes to its sources by their leads, in place of what was typed, and a one-off cost stays', async () => {
    const [call, form] = [await source('Fx call', 'google_ads', { monthly_cost: 1.15 }), await source('Fx form', 'google_ads')];
    await leads(call, 1);
    await leads(form, 3);
    await spend('google_ads', [['2031-05-31', 500], ['2031-06-01', 100], ['2031-06-30', 300], ['2031-07-01', 500]]);
    await typed(call, 'ad_spend', 999);
    await typed(call, 'monthly_fee', 999);
    await typed(call, 'setup', 50);
    expect(await costs()).toEqual({ 'Fx call': 150, 'Fx form': 300 });
    expect((await calculateAllSourceROI(...JUNE)).find((r) => r.source.id === form)).toMatchObject({ costPerLead: 100, roi: -100 });
  });

  test('part of a month is charged the days it covers, and typed spend stays out even when those days had none', async () => {
    const call = await source('Fx call', 'google_ads');
    await spend('google_ads', [['2031-06-15', 40], ['2031-06-16', 60]]);
    expect(await costs(HALF_JUNE)).toEqual({ 'Fx call': 40 });
    await trx('ad_performance_daily').where({ date: '2031-06-15' }).del();
    await typed(call, 'ad_spend', 999);
    expect(await costs(HALF_JUNE)).toEqual({ 'Fx call': 0 });
  });

  test('Local Services and Facebook get their own spend, and other sources none', async () => {
    await source('Fx lsa', 'google_lsa');
    await source('Fx facebook', 'facebook');
    const site = await source('Fx site', 'main_site');
    await typed(site, 'monthly_fee', 20);
    await spend('google_lsa', [['2031-06-10', 70]]);
    await spend('facebook', [['2031-06-10', 30]]);
    expect(await costs()).toEqual({ 'Fx lsa': 70, 'Fx facebook': 30, 'Fx site': 20 });
  });

  test('with no leads the spend is on the active source, not lost on one that is off', async () => {
    await source('Fx old line', 'google_lsa', { is_active: false });
    await source('Fx lsa', 'google_lsa');
    await spend('google_lsa', [['2031-06-10', 70]]);
    expect(await costs()).toEqual({ 'Fx lsa': 70 });
    expect(await costs(JUNE, { includeInactive: true })).toEqual({ 'Fx old line': 0, 'Fx lsa': 70 });
  });

  test('a month the platform has no spend for keeps what was typed', async () => {
    const call = await source('Fx call', 'google_ads');
    await spend('google_ads', [['2031-06-10', 0], ['2031-07-10', 80]]);
    await typed(call, 'ad_spend', 200);
    expect(await costs()).toEqual({ 'Fx call': 200 });
  });
});
