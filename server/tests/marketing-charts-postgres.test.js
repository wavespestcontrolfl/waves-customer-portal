// Real migrated PostgreSQL, synthetic rows, rolled back after every test. Runs in the existing DB-gated CI step.
// The charts of Reviews, Referrals, Blog, Newsletter and Assessments.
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

// Far enough ahead that no seeded row is near it.
const NOW = new Date('2031-07-21T15:00:00Z');
const IN = '2031-07-10T15:00:00Z';
const OUT = '2031-01-31T15:00:00Z'; // the day before the six months

postgres('marketing charts against migrated PostgreSQL', () => {
  let database;
  let trx;
  let n = 0;
  const { reviewCharts } = require('../services/review-charts');
  const { referralCharts } = require('../services/referral-charts');
  const { blogCharts } = require('../services/blog-charts');
  const { newsletterCharts } = require('../services/newsletter-charts');
  const { assessmentCharts } = require('../services/assessment-charts');
  const months = (feed, ...keys) => feed.buckets.filter((b) => keys.some((key) => b[key])).map((b) => [b.start, ...keys.map((key) => b[key])]);
  const next = () => { n += 1; return n; };

  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    if (!['localhost', '127.0.0.1'].includes(new URL(connection).hostname)) throw new Error('Use a disposable local or CI database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => {
    trx = await database.transaction();
    require('../models/db').connection = trx;
  });
  afterEach(() => trx.rollback());
  afterAll(() => database.destroy());

  test('reviews: live ones in their Eastern month, and asks without the private check-ins', async () => {
    const review = (fields) => ({ google_review_id: `fx-mkt-${next()}`, reviewer_name: 'Sample', star_rating: 5, location_id: 'sarasota', review_created_at: IN, ...fields });
    await trx('google_reviews').insert([
      review(), review({ location_id: 'venice' }),
      review({ review_created_at: '2031-07-01T03:00:00Z' }), // 11 PM Eastern on June 30
      review({ missing_since: IN }), review({ reviewer_name: '_stats' }), review({ review_created_at: OUT }), review({ location_id: 'elsewhere' }),
    ]);
    const ask = (fields) => ({ token: `fx-mkt-${next()}`, created_at: IN, sms_sent_at: IN, template_key: 'day0_ask', ...fields });
    await trx('review_requests').insert([
      ask({ opened_at: IN, submitted_at: IN, category: 'promoter' }), ask({ category: 'promoter', opened_at: IN }), // a tap alone is not a rating
      ask({ template_key: null }), ask({ sms_sent_at: null, opened_at: IN }), ask({ created_at: OUT }),
      ask({ template_key: require('../services/review-outreach-templates').NO_LINK_TEMPLATE_KEYS[0] }),
    ]);
    const feed = await reviewCharts('6m', NOW);
    expect(months(feed, 'reviews')).toEqual([['2031-06-01', 1], ['2031-07-01', 2]]);
    expect(feed.offices.filter((o) => o.reviews).map((o) => [o.id, o.reviews])).toEqual([['sarasota', 2], ['venice', 1]]);
    expect(feed.steps).toEqual({ sent: 3, opened: 2, rated: 1, reviewed: 1 });
    expect(feed.texts).toEqual(expect.arrayContaining([{ key: 'day0_ask', sent: 2, reviewed: 1 }, { key: null, sent: 1, reviewed: 0 }]));
  });

  test('referrals: a replaced one is a referral but not a customer, and a repeat click is not another open', async () => {
    const [{ id: customer }] = await trx('customers').insert({ first_name: 'Sample', last_name: 'Referrer', phone: `fx-mkt-${next()}` }).returning('id');
    const promoter = async (first) => (await trx('referral_promoters').insert({ customer_phone: `fx-mkt-${next()}`, first_name: first, last_name: 'Sample' }).returning('id'))[0].id;
    const [a, b] = [await promoter('Ann'), await promoter('Bea')];
    const referral = (fields) => ({ referrer_customer_id: customer, referee_name: 'Friend', referee_phone: `fx-mkt-${next()}`, referral_code: 'FXMKT', status: 'pending', created_at: IN, promoter_id: a, ...fields });
    for (const fields of [{ status: 'credited' }, { status: 'signed_up', promoter_id: b }, { status: 'signed_up', promoter_id: b }, { status: 'signed_up', referrer_reward_status: 'superseded' }, {}, { created_at: OUT, status: 'credited' }]) {
      await trx('referrals').insert(referral(fields));
    }
    await trx('referral_clicks').insert([true, true, false].map((unique) => ({ promoter_id: a, is_unique: unique, created_at: IN })));
    const feed = await referralCharts('6m', NOW);
    expect(months(feed, 'referrals')).toEqual([['2031-07-01', 5]]);
    expect(feed.steps).toEqual({ opened: 2, referred: 5, customers: 3 });
    expect(feed.promoters).toEqual([{ id: b, name: 'Bea Sample', customers: 2 }, { id: a, name: 'Ann Sample', customers: 1 }]);
  });

  test('blog: only our posts count, whatever the address looks like, each by its latest change, and the last day is still coming in', async () => {
    await trx('blog_posts').insert([['A', 'https://www.wavespestcontrol.com/fx-mkt-a/'], ['B', 'https://fx-mkt.test/b'], ['C', 'https://fx-mkt.test/c'], ['D', 'https://fx-mkt.test/d']].map(([title, astro_live_url]) => ({ title, astro_live_url })));
    const page = (page_url, date, clicks) => ({ page_url, date, clicks, domain: 'fx-mkt' });
    await trx('gsc_pages').insert([
      page('https://wavespestcontrol.com/fx-mkt-a', '2031-06-30', 4), page('https://www.wavespestcontrol.com/fx-mkt-a/?utm_source=x', '2031-07-01', 3),
      page('https://fx-mkt.test/b/', '2031-07-02', 5), page('https://www.wavespestcontrol.com/fx-mkt-service/', '2031-07-02', 90), page('https://fx-mkt.test/b/', '2031-01-31', 50),
    ]);
    const change = (slug, verdict, fields) => ({ page_url: `https://fx-mkt.test/${slug}`, deployed_at: IN, checked_14d_at: IN, verdict, ...fields });
    await trx('content_optimization_impact').insert([
      change('b/', 'improved'), change('b', 'regressed', { deployed_at: '2031-06-30T15:00:00Z' }), change('c', 'regressed'), change('d', null, { checked_14d_at: null }),
      change('service', 'improved'), change('c', 'improved', { deployed_at: OUT }),
    ]);
    const feed = await blogCharts('6m', NOW);
    expect(months(feed, 'clicks')).toEqual([['2031-06-01', 4], ['2031-07-01', 8]]);
    expect(feed.posts.map((p) => [p.title, p.clicks])).toEqual([['A', 7], ['B', 5]]);
    expect(feed.after).toEqual({ posts: 3, improved: 1, neutral: 0, regressed: 1 });
    expect((await blogCharts('30d', NOW)).unfinished).toBe(true);
    await trx('gsc_pages').insert(page('https://fx-mkt.test/b/', '2031-07-21', 0));
    expect((await blogCharts('30d', NOW)).unfinished).toBe(false);
  });

  test('newsletter: opened of delivered over the month, without a test send or one sent just now', async () => {
    const before = (await newsletterCharts('6m', NOW)).subscribers.pending || 0;
    const send = (sent_at, delivered_count, opened_count, fields) => ({ subject: 'Sample', status: 'sent', sent_at, delivered_count, opened_count, ...fields });
    await trx('newsletter_sends').insert([
      send('2031-07-02T15:00:00Z', 100, 40), send('2031-07-09T15:00:00Z', 300, 180), send('2031-07-10T15:00:00Z', 3, 3), send('2031-07-20T15:00:00Z', 400, 1),
      send('2031-07-11T15:00:00Z', 100, 0, { status: 'failed' }),
    ]);
    await trx('newsletter_subscribers').insert({ email: 'fx-mkt@example.test', status: 'pending' });
    const feed = await newsletterCharts('6m', NOW);
    expect(feed.buckets.at(-1)).toMatchObject({ sends: 2, openRate: 0.55 });
    expect(feed.buckets[0].openRate).toBeNull();
    expect(feed.subscribers.pending).toBe(before + 1);
  });

  test('assessments: photos from the public page only, booked from the lead', async () => {
    const [{ id: lead }] = await trx('leads').insert({ first_name: 'Sample', phone: `fx-mkt-${next()}` }).returning('id');
    const lawn = (fields) => ({ mode: 'prospect', source: 'public_funnel', created_at: IN, ...fields });
    await trx('lawn_diagnostics').insert([lawn({ claimed_at: IN, report_first_viewed_at: IN, lead_id: lead }), lawn({ claimed_at: IN }), lawn(), lawn({ source: 'admin' }), lawn({ created_at: OUT })].map((row) => ({ claimed_at: null, report_first_viewed_at: null, lead_id: null, ...row })));
    await trx('ad_service_attribution').insert({ lead_id: lead, funnel_stage: 'completed' });
    const feed = await assessmentCharts('6m', NOW);
    expect(feed.lawn).toEqual({ analyzed: 3, claimed: 2, viewed: 1, leads: 1, booked: 1 });
    expect(feed.pest).toEqual({ analyzed: 0, claimed: 0, viewed: 0, leads: 0, booked: 0 });
  });
});
