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

  test('gives each campaign its own charts: spend, searches, missed, what sold and what was collected', async () => {
    const [plan, bond] = [randomUUID(), randomUUID()];
    await trx('customers').insert([
      { id: plan, first_name: 'Synthetic', last_name: 'Plan', phone: '+15550000001', waveguard_tier: 'Gold' }, { id: bond, first_name: 'Synthetic', last_name: 'Bond', phone: '+15550000002' },
    ]);
    await trx('ad_service_attribution').insert([plan, bond].map((customer_id) => ({ lead_date: '2031-07-16', lead_source: 'google_ads', campaign_id: SEARCH, customer_id, funnel_stage: 'completed', service_line: 'pest' })));
    const invoice = (customer_id, service_type) => ({ id: randomUUID(), customer_id, service_type, title: service_type, status: 'paid', total: 100, paid_at: '2031-07-17T15:00:00Z', invoice_number: randomUUID().slice(0, 12), token: randomUUID() });
    await trx('invoices').insert([invoice(plan, 'Quarterly Pest Control Service'), invoice(bond, 'Termite Bond (Quarterly, 5-Year Term)')]);
    const term = (search_term, cost, clicks) => ({ campaign_id: SEARCH, search_term, cost, clicks });
    await trx('ad_search_terms').insert([term('waves pest control', 6, 3), term('Waves pest venice', 2, 1), term('pest control near me', 4, 1), term('free ants', 0, 2)]);
    await trx('ad_performance_daily').where({ campaign_id: SEARCH, date: '2031-07-15' }).update({ impressions: 5, impression_share: 0.5, lost_is_budget: 0.1, lost_is_rank: 0.4 });
    await trx('lsa_leads').insert([[true, null], [true, 'CREDITED'], [false, null]].map(([charged, credit_state], i) => ({ google_lead_id: `s${i}`, account_id: 'a', lead_type: 'calls', charged, credit_state, lead_created_at: '2031-07-20T03:59:00Z' })));
    // 26 more customers on one day: every one is counted, not the 25 a report lists.
    const many = Array.from({ length: 26 }, (_, i) => ({ id: randomUUID(), first_name: 'Synthetic', last_name: `One ${i}`, phone: `+1555000${1000 + i}` }));
    await trx('customers').insert(many);
    await trx('ad_service_attribution').insert(many.map(({ id }) => ({ lead_date: '2031-07-17', lead_source: 'google_lsa', campaign_id: LOCAL, customer_id: id, funnel_stage: 'completed', service_line: 'pest' })));
    await trx('invoices').insert(many.map(({ id }) => invoice(id, 'Cockroach Treatment')));
    await trx('ad_campaigns').where({ id: SEARCH }).update({ campaign_type: '2' });
    const synced = (at) => trx('system_settings').insert({ key: 'ads.search_terms.last_synced_at', value: at }).onConflict('key').merge(['value']);
    await synced('2026-01-01T00:00:00Z');
    expect((await ppcCharts('month', NOW)).each[SEARCH].searches).toBeNull();
    await trx('ad_search_terms').update({ updated_at: '2031-07-20T10:00:00Z' });
    await synced('2031-07-20T10:00:00Z');
    const { each } = await ppcCharts('month', NOW);
    expect(each[LOCAL].sold).toEqual([{ name: 'Pest one-time', recurring: false, customers: 26 }]);
    expect([each[SEARCH].known, each[LOCAL].known]).toEqual([true, false]);
    expect(each[SEARCH]).toMatchObject({
      spend: 43, shown: 10, clicks: 0, leads: 4, missed: { shown: 0.5, budget: 0.1, rank: 0.4 },
      searches: [{ term: 'Your own name', spend: 8, clicks: 4, own: true }, { term: 'pest control near me', spend: 4, clicks: 1 }],
      buckets: [{ spend: 18, budget: 20 }, { spend: 0, budget: 0 }, { spend: 25, budget: 30 }],
    });
    expect(each[SEARCH].sold).toHaveLength(2);
    expect(each[SEARCH].sold).toEqual(expect.arrayContaining([{ name: 'Pest plan', recurring: true, customers: 1 }, { name: 'Termite bond', recurring: true, customers: 1 }]));
    expect(each[LOCAL]).toMatchObject({ spend: 8, leads: 28, google: { total: 3, charged: 1, calls: 3, messages: 0, bookings: 0 } });
    expect(each[LOCAL]).not.toHaveProperty('searches');
  });

  test('is empty on the first day of a month, before any whole day', async () => {
    expect(await ppcCharts('month', new Date('2031-08-01T15:00:00Z'))).toMatchObject({ buckets: [], campaigns: [], services: [] });
  });
});
