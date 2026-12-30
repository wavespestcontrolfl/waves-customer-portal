// The real screens against migrated PostgreSQL, made-up people, rolled back after every test: when every screen counts alike the
// check stays silent, and a screen that counts something the others leave out is named with its number.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  // Inside the test's own transaction the sandbox's role would outlive its query, so each one is undone. They only read.
  db.transaction = async (work) => {
    const undo = new Error('undo');
    let answer;
    await db.connection.transaction(async (inner) => { answer = await work(inner); throw undo; }).catch((err) => { if (err !== undo) throw err; });
    return answer;
  };
  for (const name of ['schema', 'fn', 'client']) Object.defineProperty(db, name, { get: () => db.connection[name] });
  return db;
});
jest.setTimeout(60000); // every screen, one after another
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomUUID } = require('node:crypto');
const { SCREEN_CHECKS, judge } = require('../services/number-screens');
const { WAVES_LOCATIONS } = require('../config/locations');
const { addETDays, etDateString, etMonthStart } = require('../utils/datetime-et');

describe('judge', () => {
  const months = ['2026-10-01', '2026-11-01'];

  test('a small difference between screens is no wrong number, a large one names every screen', () => {
    expect(judge('Active customers', { screens: { Dashboard: 214, 'Waves AI': 216 } })).toEqual({ off: false, line: 'Active customers: the screens agree on 214.' });
    expect(judge('Active customers', { screens: { Dashboard: 214, 'Waves AI': 1631 } })).toEqual({ off: true, line: 'Active customers: the screens differ (Dashboard 214, Waves AI 1,631).' });
    expect(judge('Money', { screens: { Dashboard: 1000, Banking: 1049 } }, true).off).toBe(false);
    expect(judge('Money', { screens: { Dashboard: 1000, Banking: 1100 } }, true).line).toContain('Dashboard $1,000, Banking $1,100');
  });

  test('a month that falls from 217 to 5 is named, also when it falls to nothing; a slow month or a few of something is not', () => {
    const jump = (values, most) => judge('Customers', { screens: { Dashboard: 5 }, months, values, most });
    expect(jump([217, 5]).line).toBe('Customers: 217 in October, then 5 in November, too big a change to trust.');
    expect(jump([217, 0]).off).toBe(true);
    expect(jump([40, 80]).off).toBe(false);
    expect(jump([40, 80], 1.5).off).toBe(true);
    expect(jump([2, 12]).off).toBe(false);
  });

  test('a screen that gives no number breaks the check', () => {
    expect(() => judge('Leads', { screens: { Dashboard: 5, Leads: undefined } })).toThrow('no number');
  });
});

postgres('The screens against migrated PostgreSQL', () => {
  const now = new Date();
  const last = (day) => `${etMonthStart(now, -1).slice(0, 8)}${day}`;
  let database;
  let trx;
  let serial = 100;

  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    const url = new URL(connection);
    if (!['localhost', '127.0.0.1'].includes(url.hostname) || !(url.pathname === '/waves_test' || /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname))) throw new Error('Use the disposable CI database or a dedicated waves_qa_<32 hex> database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => { 
    trx = await database.transaction();
    require('../models/db').connection = trx;
    await trx('customers').update({ active: false, monthly_rate: null, deleted_at: now }); // only this test's people count
  });
  afterEach(async () => { if (trx) await trx.rollback(); });
  afterAll(async () => { await database?.destroy(); });

  const check = (key) => SCREEN_CHECKS.find(([name]) => name === `number_screens_${key}`)[2](trx, now);
  const add = async (table, row) => (await trx(table).insert({ id: randomUUID(), ...row }).returning('id'))[0].id;
  const customer = (fields = {}) => add('customers', {
    first_name: 'Pat', last_name: `Fixture${serial}`, phone: `+1202555${1000 + serial++}`, active: true, pipeline_stage: 'active_customer', monthly_rate: 40, waveguard_tier: 'Bronze', member_since: '2024-01-01', ...fields,
  });
  const searchClicks = async (clicks) => {
    await trx('gsc_performance_daily').where({ domain: 'wavespestcontrol.com' }).del();
    for (let n = 1; n <= 28; n += 1) {
      const date = etDateString(addETDays(now, -n));
      await trx('gsc_performance_daily').insert(['all', 'mobile'].map((device) => ({ domain: 'wavespestcontrol.com', date, device, clicks, impressions: 50, avg_position: 3 })));
    }
  };
  const times = async (n, make) => { const made = []; for (let i = 0; i < n; i += 1) made.push(await make(i)); return made; };

  // What other suites left behind is in every screen alike, so each number is what this test added to it.
  const agreed = async () => {
    const shown = {};
    for (const [key, , run] of SCREEN_CHECKS) {
      const { off, line } = await run(trx, now);
      expect({ off, line }).toEqual({ off: false, line: expect.stringMatching(/: the screens agree on \$?[\d,]+\.$/) });
      shown[key.replace('number_screens_', '')] = Number(line.replace(/^.* agree on|[^\d]/g, ''));
    }
    return shown;
  };

  test('every number agrees when the screens count alike', async () => {
    await searchClicks(1);
    const before = await agreed();
    const [pat] = await times(4, () => customer());
    await times(5, () => customer({ pipeline_stage: 'new_lead', monthly_rate: null, waveguard_tier: null })); // an active record that is no customer
    await add('payments', { customer_id: pat, payment_date: last('10'), amount: 600, status: 'paid', processor: 'stripe', description: 'Synthetic' });
    await times(4, () => add('leads', { first_name: 'Sam', last_name: 'Fixture', phone: `+1202555${1000 + serial++}`, status: 'new', first_contact_at: `${last('10')}T15:00:00Z` }));
    await times(4, () => add('leads', { first_name: 'Sam', last_name: 'Fixture', status: 'spam', first_contact_at: `${last('10')}T15:00:00Z` }));
    await times(4, () => add('estimates', { customer_id: pat, customer_name: 'Pat Fixture', token: randomUUID(), status: 'accepted', accepted_at: `${last('10')}T15:00:00Z`, monthly_total: 40 }));
    await times(4, () => add('service_records', { customer_id: pat, service_date: last('10'), service_type: 'Pest Control', status: 'completed', revenue: 90 }));
    await times(4, () => add('google_reviews', { google_review_id: randomUUID(), location_id: WAVES_LOCATIONS[0].id, reviewer_name: 'Pat', star_rating: 5, review_created_at: `${last('10')}T15:00:00Z` }));
    await times(4, () => add('invoices', { customer_id: pat, invoice_number: `FX-${serial++}`, token: randomUUID(), status: 'sent', total: 150, credit_applied: 50 }));
    await add('invoices', { customer_id: pat, invoice_number: `FX-${serial++}`, token: randomUUID(), status: 'draft', total: 900 });
    const campaign = await add('ad_campaigns', { platform: 'google_ads', campaign_name: 'Synthetic campaign' });
    await trx('ad_performance_daily').insert({ campaign_id: campaign, date: last('10'), cost: 300, clicks: 9 });
    await times(4, () => add('ad_service_attribution', { campaign_id: campaign, lead_source: 'google_ads', lead_date: last('10'), service_line: 'pest', funnel_stage: 'lead' }));
    await times(4, () => add('ad_service_attribution', { lead_source: 'google_business', lead_date: last('10'), service_line: 'pest', funnel_stage: 'lead' }));
    await trx('gsc_performance_daily').where({ domain: 'wavespestcontrol.com' }).update({ clicks: 5 });
    const after = await agreed();
    expect(Object.fromEntries(Object.entries(after).map(([key, n]) => [key, n - before[key]])))
      .toEqual({ customers: 4, plans: 4, recurring: 160, collected: 600, leads: 4, won: 4, visits: 4, reviews: 4, owed: 400, ad_spend: 300, ad_leads: 4, clicks: 112 });
  });

  test('a screen that starts to count differently is named with each number', async () => {
    const page = require('../services/review-charts');
    const own = page.reviewCharts;
    const counts = jest.spyOn(page, 'reviewCharts').mockImplementation(async (...args) => {
      const charts = await own(...args);
      return { ...charts, buckets: charts.buckets.map((bucket, i, all) => (i === all.length - 1 ? { ...bucket, reviews: bucket.reviews + 40 } : bucket)) };
    });
    const { off, line } = await check('reviews');
    counts.mockRestore();
    expect(off).toBe(true);
    const [, dashboard, reviews, charts] = line.match(/^Google reviews since last month: the screens differ \(Dashboard (\d+), Reviews (\d+), Waves AI charts (\d+)\)\.$/).map(Number);
    expect([reviews - dashboard, charts - dashboard]).toEqual([40, 0]);
  });

  test('the Dashboard chart facts are the numbers its own addresses give', async () => {
    const { chartFacts, readFeeds } = require('../services/dashboard-facts');
    const facts = async () => Object.fromEntries(chartFacts(await readFeeds()).map((chart) => [chart.key, chart]));
    const collected = (charts) => Number(charts['revenue.Year']?.facts[0].text.replace(/\D/g, '') || 0);
    const before = collected(await facts());
    const [pat] = await times(4, () => customer());
    await add('payments', { customer_id: pat, payment_date: last('10'), amount: 600, status: 'paid', processor: 'stripe', description: 'Synthetic' });
    await add('service_records', { customer_id: pat, service_date: last('10'), service_type: 'Pest Control', status: 'completed', revenue: 90 });
    const charts = await facts();
    expect(Object.keys(charts)).toEqual(expect.arrayContaining(['revenue.Month', 'revenue.Year', 'services.Trend', 'recurring.Month', 'recurring.Total']));
    expect(charts).not.toHaveProperty(['recurring.Kept']); // four plans a year old are too few to say who stays
    expect(collected(charts) - before).toBe(600);
    expect(charts['recurring.Month'].facts[0].text).toBe('Plans bring in $160 a month now');
    for (const { basis } of Object.values(charts)) expect(Object.values(basis)).not.toContain(null); // every part it names is in the feed
    await customer();
    expect(await facts()).toHaveProperty(['recurring.Kept']);
  });

  test('a missing day of search clicks is said, not read as screens that agree on nothing', async () => {
    await searchClicks(5);
    await trx('gsc_performance_daily').where({ domain: 'wavespestcontrol.com', date: etDateString(addETDays(now, -3)) }).del();
    await expect(check('clicks')).rejects.toMatchObject({ code: 'a day of Google search clicks is missing' });
  });

  test('plan customers who all left within a month are named', async () => {
    const ids = await times(24, () => customer());
    await trx('customers').whereIn('id', ids.slice(4)).update({ active: false, pipeline_stage: 'churned', churned_at: etMonthStart(now) });
    const { off, line } = await check('plans');
    expect(off).toBe(true);
    expect(line).toMatch(/^Customers on a plan: 24 in \w+, then 4 in \w+, too big a change to trust\.$/);
  });
});
