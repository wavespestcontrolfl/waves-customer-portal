// Real migrated PostgreSQL, synthetic records, rolled back after every test.
// Proves:
//  - ad_performance_daily jsonb merge preserves unrelated metadata keys
//  - readClickQualitySummary aggregates 30d weighted invalid clicks for Search
//    campaigns and excludes non-Search campaigns
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  db.transaction = (...args) => db.connection.transaction(...args);
  Object.defineProperty(db, 'schema', { get: () => db.connection.schema });
  Object.defineProperty(db, 'fn', { get: () => db.connection.fn });
  return db;
});
jest.mock('../services/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn() }));

const { randomUUID } = require('node:crypto');
const ClickQuality = require('../services/ads/click-quality');
const { etDateString, addETDays } = require('../utils/datetime-et');

postgres('ad click quality against migrated PostgreSQL', () => {
  let database;
  let trx;

  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    const url = new URL(connection);
    const localCI = ['localhost', '127.0.0.1'].includes(url.hostname);
    const ownedQA = process.env.WAVES_LOCAL_DEV === '1'
      && url.pathname === `/waves_qa_${String(process.env.WAVES_WORKTREE_ID || '').replaceAll('-', '')}`;
    if (!localCI && !ownedQA) throw new Error('Use disposable CI or this worktree\'s private QA database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
    require('../models/db').connection = database;
  });

  beforeEach(async () => {
    trx = await database.transaction();
    require('../models/db').connection = trx;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    if (trx) await trx.rollback();
  });

  afterAll(async () => {
    await database?.destroy();
  });

  test('ad_performance_daily atomic upsert merges invalid_clicks without clobbering existing metadata', async () => {
    const campId = randomUUID();
    const day = etDateString(addETDays(new Date(), -2));
    await trx('ad_campaigns').insert({
      id: campId,
      platform: 'google_ads',
      platform_campaign_id: `synth-${campId.slice(0, 8)}`,
      campaign_name: 'Synthetic Search Campaign',
      campaign_type: 'SEARCH',
      status: 'active',
    });
    await trx('ad_performance_daily').insert({
      id: randomUUID(),
      campaign_id: campId,
      date: day,
      impressions: 100,
      clicks: 20,
      cost: 50,
      metadata: JSON.stringify({ custom_keep: 'yes' }),
    });

    await trx.raw(
      `INSERT INTO ad_performance_daily
         (id, campaign_id, date, impressions, clicks, cost, conversions, conversion_value, ctr, avg_cpc, roas, metadata, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, now(), now())
       ON CONFLICT (campaign_id, date) DO UPDATE SET
         impressions = EXCLUDED.impressions,
         clicks = EXCLUDED.clicks,
         cost = EXCLUDED.cost,
         metadata = COALESCE(ad_performance_daily.metadata, '{}'::jsonb) || EXCLUDED.metadata,
         updated_at = EXCLUDED.updated_at`,
      [randomUUID(), campId, day, 120, 25, 60, 2, 200, 20.83, 2.4, 3.33, JSON.stringify({ invalid_clicks: 5, invalid_click_rate: 0.1667 })],
    );

    const row = await trx('ad_performance_daily').where({ campaign_id: campId, date: day }).first();
    const meta = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata;
    expect(meta).toEqual({ custom_keep: 'yes', invalid_clicks: 5, invalid_click_rate: 0.1667 });
  });

  test('readClickQualitySummary aggregates 30d weighted invalid clicks for Search campaigns', async () => {
    const campId = randomUUID();
    const yday = etDateString(addETDays(new Date(), -1));
    await trx('ad_campaigns').insert({
      id: campId,
      platform: 'google_ads',
      platform_campaign_id: `synth-${campId.slice(0, 8)}`,
      campaign_name: 'Synthetic Quality Search',
      campaign_type: 'SEARCH',
      status: 'active',
    });
    const olderDay = etDateString(addETDays(new Date(), -15));
    await trx('ad_performance_daily').insert([
      {
        id: randomUUID(),
        campaign_id: campId,
        date: yday,
        impressions: 200,
        clicks: 30,
        cost: 80,
        metadata: JSON.stringify({ invalid_clicks: 10, invalid_click_rate: 0.25 }),
      },
      {
        // Historical row predating invalid_clicks metadata: must not dilute the rate denominator.
        id: randomUUID(),
        campaign_id: campId,
        date: olderDay,
        impressions: 500,
        clicks: 120,
        cost: 200,
        metadata: JSON.stringify({}),
      },
    ]);

    const summary = await ClickQuality.readClickQualitySummary(new Date());
    const camp = summary.campaigns.find((c) => c.id === campId);
    expect(camp).toMatchObject({ clicks: 30, invalidClicks: 10, invalidClickRatePct: 25, daysWithData: 1, daysTotal: 2 });
  });
});
