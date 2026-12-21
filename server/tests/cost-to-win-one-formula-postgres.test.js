// Real migrated PostgreSQL, synthetic records, rolled back after every test.
// Runs in the existing DB-gated CI step or against a local disposable database.
//
// Dashboard plan step 2 (owner 2026-12-20): "Cost to win a customer: all paid
// marketing in the last 90 days, over the customers it won." The scorecard's
// feed, the Leads page and the Intelligence Bar must read that one figure, and a
// customer a free source won must never lower it. The "By service line" card does
// not split it by line.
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
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/admin-auth', () => {
  const pass = (_req, _res, next) => next();
  return { ...jest.requireActual('../middleware/admin-auth'), adminAuthenticate: pass, requireAdmin: pass };
});
jest.mock('../utils/route-cache', () => ({
  ...jest.requireActual('../utils/route-cache'), cacheRoute: () => (_req, _res, next) => next(),
}));

jest.setTimeout(30000);

const { randomUUID } = require('node:crypto');
const express = require('express');
const { etDateString, addETDays } = require('../utils/datetime-et');

postgres('one cost to win a customer, against migrated PostgreSQL', () => {
  let database;
  let trx;
  let server;
  let base;
  let capitalAllocationFor;
  let executeLeadsTool;
  const dayFromToday = (days) => etDateString(addETDays(new Date(), days));

  beforeAll(async () => {
    const connection = process.env.DATABASE_URL;
    const url = new URL(connection);
    const localCI = ['localhost', '127.0.0.1'].includes(url.hostname);
    const ownedQA = process.env.WAVES_LOCAL_DEV === '1'
      && url.pathname === `/waves_qa_${String(process.env.WAVES_WORKTREE_ID || '').replaceAll('-', '')}`;
    if (!localCI && !ownedQA) throw new Error('Use disposable CI or this worktree\'s private QA database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
    require('../models/db').connection = database;
    const ads = require('../routes/admin-ads');
    ({ capitalAllocationFor } = ads);
    ({ executeLeadsTool } = require('../services/intelligence-bar/leads-tools'));
    const app = express().use('/ads', ads).use('/leads', require('../routes/admin-leads'))
      .use('/dashboard', require('../routes/admin-dashboard'));
    await new Promise((resolve) => { server = app.listen(0, resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  beforeEach(async () => {
    trx = await database.transaction();
    await trx.raw("SET LOCAL TIME ZONE 'UTC'"); // production's zone: a bare date compares at UTC midnight
    require('../models/db').connection = trx;
  });
  afterEach(async () => { if (trx) await trx.rollback(); });
  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    await database?.destroy();
  });

  async function customer() {
    const id = randomUUID();
    await trx('customers').insert({
      id, first_name: 'Synthetic', last_name: 'Fixture',
      email: `${id}@example.invalid`, phone: `fixture-${id.slice(0, 8)}`,
      address_line1: '100 Test Lane', city: 'Test City', zip: '00000',
      active: true, pipeline_stage: 'active_customer', monthly_rate: 0,
    });
    return id;
  }

  test('the scorecard feed, the Leads page and the Intelligence Bar give one figure; a free customer never lowers it', async () => {
    // Only this test's marketing counts: the rollback restores whatever the database held.
    for (const table of ['ad_performance_daily', 'ad_service_attribution', 'channel_fixed_costs']) await trx(table).del();
    const campaign = randomUUID();
    await trx('ad_campaigns').insert({ id: campaign, campaign_name: 'Fixture search', platform: 'google_ads' });
    await trx('ad_performance_daily').insert({ campaign_id: campaign, date: dayFromToday(-10), cost: 300 });
    const [paid, free] = [await customer(), await customer()];
    await trx('ad_service_attribution').insert([
      { lead_source: 'google_ads', funnel_stage: 'completed', customer_id: paid, lead_date: dayFromToday(-20), completed_revenue: 400, gross_profit: 200 },
      { lead_source: 'organic', funnel_stage: 'completed', customer_id: free, lead_date: dayFromToday(-20), completed_revenue: 900, gross_profit: 500 },
    ]);

    // $300 of paid marketing won one customer. The organic customer cost nothing and is left out.
    expect((await capitalAllocationFor('quarter')).headline).toMatchObject({ blendedCac: 300, blendedCustomers: 1, paidSpend: 300 });
    const scorecardFeed = await (await fetch(`${base}/ads/capital-allocation?period=quarter`)).json();
    expect(scorecardFeed.headline.blendedCac).toBe(300);
    const leadsPage = await (await fetch(`${base}/leads/analytics/overview`)).json();
    expect(leadsPage.cpa).toBe(300);
    const bar = await executeLeadsTool('get_lead_overview', { days: 30 });
    expect(bar.cost_to_win_a_customer).toMatchObject({ amount: 300, paid_marketing_spend: 300, customers_won_by_paid_marketing: 1 });
    const byLine = await (await fetch(`${base}/dashboard/service-lines?period=mtd`)).json();
    expect(byLine.lines.length).toBeGreaterThan(0);
    expect(byLine.lines.every((line) => !('cac' in line))).toBe(true);
  });
});
