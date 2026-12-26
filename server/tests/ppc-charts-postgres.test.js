// Real migrated PostgreSQL, synthetic rows, rolled back after every test. Runs in the existing DB-gated CI step.
// The charts at the top of the PPC Dashboard tab: spend beside its budget, cost per lead, how far leads got, and services.
const { randomUUID } = require('crypto');
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  db.transaction = (...args) => db.connection.transaction(...args);
  Object.defineProperty(db, 'fn', { get: () => db.connection.fn });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

// 9 PM Eastern on July 20, already the 21st in UTC: the last whole day is July 19.
const NOW = new Date('2031-07-21T01:00:00Z');

postgres('PPC charts against migrated PostgreSQL', () => {
  let database;
  let trx;
  let ppcCharts;
  const [SEARCH, LOCAL] = [randomUUID(), randomUUID()];

  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    if (!['localhost', '127.0.0.1'].includes(new URL(connection).hostname)) throw new Error('Use a disposable local or CI database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
    require('../models/db').connection = database;
    ({ ppcCharts } = require('../services/ads/ppc-charts'));
  });

  beforeEach(async () => {
    trx = await database.transaction();
    require('../models/db').connection = trx;
    await trx('ad_campaigns').insert([
      { id: SEARCH, platform: 'google_ads', campaign_name: 'Synthetic search', daily_budget_current: 30 },
      { id: LOCAL, platform: 'google_lsa', campaign_name: 'Synthetic local', daily_budget_current: 10, metadata: { performance_max_present: true } },
    ]);
    const ran = (campaign_id, date, cost, impressions = 5) => ({ campaign_id, date, cost, impressions });
    await trx('ad_performance_daily').insert([
      ran(SEARCH, '2031-07-01', 18), ran(SEARCH, '2031-07-02', 0, 0), ran(SEARCH, '2031-07-15', 25), ran(SEARCH, '2031-07-20', 999), ran(SEARCH, '2031-06-30', 999), ran(LOCAL, '2031-07-15', 8),
    ]);
    const changed = (created_at, previous_budget, new_budget, google_ads_updated) => ({ campaign_id: SEARCH, created_at, previous_mode: 'stop', new_mode: 'base', previous_budget, new_budget, google_ads_updated });
    await trx('ad_budget_log').insert([changed('2031-07-10T15:00:00Z', 20, 30, true), changed('2031-07-12T15:00:00Z', 30, 90, false)]);
    const lead = (lead_date, more) => ({ lead_date, lead_source: 'google_ads', funnel_stage: 'lead', service_line: 'pest', ...more });
    const REPEAT = randomUUID();
    await trx('self_booked_appointments').insert({ id: REPEAT, date: '2031-07-18', start_time: '08:00', end_time: '09:00' });
    await trx('ad_service_attribution').insert([
      lead('2031-07-01', { campaign_id: SEARCH, funnel_stage: 'booked' }), lead('2031-07-15', { campaign_id: SEARCH, service_line: 'tree_shrub' }),
      lead('2031-07-15', {}), lead('2031-07-15', { lead_source: 'google_lsa' }), lead('2031-07-16', { lead_source: 'google_lsa', campaign_id: LOCAL }), lead('2031-07-20', { campaign_id: SEARCH }),
      lead('2031-07-15', { lead_source: 'google_organic' }),
      // A customer's repeat booking from an ad: booked, but not a lead.
      lead('2031-07-15', { campaign_id: SEARCH, funnel_stage: 'booked', self_booked_appointment_id: REPEAT, gclid: 'synthetic' }),
    ]);
  });

  afterEach(async () => {
    await trx.rollback();
    require('../models/db').connection = database;
  });
  afterAll(() => database.destroy());

  test('spend sits beside the budget in force on the days ads ran, through the last whole day', async () => {
    const feed = await ppcCharts('month', NOW);
    expect([feed.unit, feed.unfinished]).toEqual(['week', true]);
    expect(feed.buckets).toEqual([
      { start: '2031-07-01', end: '2031-07-07', spend: 18, budget: 20 }, { start: '2031-07-08', end: '2031-07-14', spend: 0, budget: 0 },
      { start: '2031-07-15', end: '2031-07-19', spend: 33, budget: 40 },
    ]);
  });

  test('30 days are the 30 up to yesterday', async () => {
    const { buckets, unfinished } = await ppcCharts('30d', NOW);
    expect([buckets[0].start, buckets.at(-1).end, unfinished]).toEqual(['2031-06-20', '2031-07-19', false]);
  });

  test('gives each lead to its campaign, all Local Services leads to the one there is, and keeps a lead with none', async () => {
    const { campaigns, steps, services } = await ppcCharts('month', NOW);
    const by = Object.fromEntries(campaigns.map(({ key, ...c }) => [key, c]));
    expect(by).toEqual({
      [SEARCH]: { name: 'Synthetic search', platform: 'google_ads', spend: 43, leads: 2, costKnown: true },
      [LOCAL]: { name: 'Synthetic local', platform: 'google_lsa', spend: 8, leads: 2, costKnown: false },
      google_ads: { name: null, platform: 'google_ads', spend: 0, leads: 1, costKnown: false },
    });
    expect(steps).toEqual({ leads: 5, booked: 1, paid: 0 });
    expect(services).toEqual([{ name: 'Pest Control', leads: 4 }, { name: 'Tree & Shrub', leads: 1 }]);
  });

  test('knows the Local Services cost only for days the sync still checks for Performance Max', async () => {
    await trx('ad_campaigns').where({ id: LOCAL }).update({ metadata: {} });
    const known = async (period) => (await ppcCharts(period, NOW)).campaigns.find((c) => c.key === LOCAL).costKnown;
    expect([await known('90d'), await known('6m')]).toEqual([true, false]);
  });

  test('is empty on the first day of a month, before any whole day', async () => {
    expect(await ppcCharts('month', new Date('2031-08-01T15:00:00Z'))).toMatchObject({ buckets: [], campaigns: [], services: [] });
  });
});
