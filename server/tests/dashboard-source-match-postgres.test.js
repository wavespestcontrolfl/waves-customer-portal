// Real migrated PostgreSQL, synthetic records, rolled back after every test.
// Runs in the existing DB-gated CI step or against a local disposable database.
//
// Each dashboard number must equal the screen it summarises: the Schedule's
// day, the plans-movement card, the aging card, revenue by city. The rules are
// SQL filters, so only a real database proves them. Every assertion is a delta
// around the fixture rows, so migration seeds never matter.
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
const { INTERNAL_TEST_CUSTOMERS } = require('../services/internal-test-customers');
const { etDateString, etMonthStart, addETDays, parseETDateTime } = require('../utils/datetime-et');

postgres('dashboard numbers against migrated PostgreSQL', () => {
  let database;
  let trx;
  let server;
  let base;
  let computeCoreKpis;
  let paidRevenueDaily;
  let executeDashboardTool;
  const today = etDateString();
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
    const router = require('../routes/admin-dashboard');
    ({ computeCoreKpis } = router);
    ({ paidRevenueDaily } = router._internals);
    ({ executeDashboardTool } = require('../services/intelligence-bar/dashboard-tools'));
    const app = express().use('/dashboard', router).use('/revenue', require('../routes/admin-revenue'));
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

  async function customer(fields = {}) {
    const id = randomUUID();
    await trx('customers').insert({
      id, first_name: 'Synthetic', last_name: 'Fixture',
      email: `${id}@example.invalid`, phone: `fixture-${id.slice(0, 8)}`,
      address_line1: '100 Test Lane', city: 'Test City', zip: '00000',
      active: true, pipeline_stage: 'active_customer', monthly_rate: 0, ...fields,
    });
    return id;
  }
  const testAccount = () => {
    const [first, ...rest] = INTERNAL_TEST_CUSTOMERS[0].split(' ');
    return { first_name: first, last_name: rest.join(' ') };
  };
  const visit = (customerId, status, fields = {}) => trx('scheduled_services').insert({
    customer_id: customerId, scheduled_date: today, service_type: 'Quarterly Pest Control Service', status, ...fields,
  });
  function invoice(customerId, fields) {
    const id = randomUUID();
    return trx('invoices').insert({
      id, customer_id: customerId, invoice_number: `FIX-${id.slice(0, 8)}`,
      token: randomUUID().replace(/-/g, ''), status: 'sent', total: 999, due_date: dayFromToday(-70), ...fields,
    });
  }

  test("today's stops are the ones done or still to do: parked, cancelled, skipped, missed, held and test visits are off the day", async () => {
    const read = async () => {
      const day = await (await fetch(`${base}/dashboard/today-completion`)).json();
      const { service } = await computeCoreKpis('today');
      return { ...day, kpiScheduled: service.scheduled, kpiCompleted: service.completed };
    };
    const before = await read();
    const id = await customer();
    for (const status of ['completed', 'completed', 'pending', 'skipped', 'no_show', 'rescheduled', 'cancelled']) await visit(id, status);
    const after = await read();
    const delta = (key) => after[key] - before[key];
    expect(delta('total')).toBe(3);
    expect(delta('completed')).toBe(2);
    // Completed + remaining add up to the total.
    expect([delta('remaining'), delta('skipped'), delta('noShow')]).toEqual([1, 1, 1]);
    expect(delta('cancelled')).toBe(1);
    // The Service Completion tile is a rate, so a skipped or missed stop still counts against it.
    expect(delta('kpiScheduled')).toBe(5);
    expect(delta('kpiCompleted')).toBe(2);
    const testId = await customer(testAccount());
    for (const status of ['pending', 'completed']) await visit(testId, status);
    const { total, completed, kpiScheduled, kpiCompleted } = after;
    expect(await read()).toMatchObject({ total, completed, kpiScheduled, kpiCompleted });
    const gate = process.env.GATE_VISIT_HOLD;
    process.env.GATE_VISIT_HOLD = 'true';
    try {
      await visit(id, 'pending', { held_at: new Date() });
      expect((await read()).total).toBe(after.total);
    } finally {
      if (gate === undefined) delete process.env.GATE_VISIT_HOLD;
      else process.env.GATE_VISIT_HOLD = gate;
    }
  });

  test('net plan revenue subtracts the rate saved at cancellation and leaves the test account out', async () => {
    const read = async () => (await computeCoreKpis('last_7')).momentum;
    const before = await read();
    const left = { active: false, pipeline_stage: 'churned', pipeline_stage_changed_at: new Date(), member_since: dayFromToday(-200) };
    await customer({ ...left, monthly_rate: null, churn_mrr: 65 }); // cancelled: the wind-down cleared the rate
    await customer({ ...left, monthly_rate: 40, churn_mrr: 40 }); // older cancellation that kept it: counted once
    // Left months ago and moved to dormant now: lost then, not a second time now.
    await customer({ ...left, pipeline_stage: 'dormant', churned_at: dayFromToday(-90), monthly_rate: null, churn_mrr: 70 });
    await customer({ ...left, member_since: today, monthly_rate: null, churn_mrr: 25 }); // joined and left inside the window: a gain and a loss
    await customer({ pipeline_stage: 'new_lead', deleted_at: new Date(), member_since: null, monthly_rate: 90 }); // an archived lead was never a plan
    await customer({ monthly_rate: 59, member_since: today });
    await customer({ monthly_rate: 80, member_since: dayFromToday(-200), churn_mrr: 30 }); // came back: not a loss
    await customer({ ...testAccount(), ...left, monthly_rate: null, churn_mrr: 500 });
    await customer({ ...testAccount(), monthly_rate: 500, member_since: today });
    const after = await read();
    expect(after.mrr.churned - before.mrr.churned).toBeCloseTo(130, 2);
    expect(after.mrr.new - before.mrr.new).toBeCloseTo(84, 2);
    expect(after.mrr.net - before.mrr.net).toBeCloseTo(-46, 2);
    expect(after.customers.lost - before.customers.lost).toBe(2);
    expect(after.customers.new - before.customers.new).toBe(1);
  });

  test('receivables: one read for the tile and the aging card, without drafts, archived, closed or in-flight invoices', async () => {
    const read = async () => {
      const balances = await executeDashboardTool('get_outstanding_balances', {});
      const { ar } = await computeCoreKpis('mtd');
      expect(ar).toEqual({ days: balances.avg_days_open, open: balances.total_outstanding, overdueCount: balances.overdue_count });
      return balances;
    };
    const before = await read();
    const id = await customer();
    await invoice(id, { total: 100, due_date: dayFromToday(-61) });
    await invoice(id, { total: 50, due_date: today });
    await invoice(id, { total: 30, due_date: dayFromToday(-1) });
    await invoice(id, { status: 'draft' });
    await invoice(id, { archived_at: new Date() });
    for (const status of ['processing', 'cancelled', 'canceled', 'refunded', 'void']) await invoice(id, { status });
    await invoice(id, { total: 75, credit_applied: 75 });
    await invoice(await customer(testAccount()), {});
    const after = await read();
    const delta = (key) => after[key] - before[key];
    expect(delta('total_outstanding')).toBeCloseTo(180, 2);
    expect(delta('total_overdue')).toBeCloseTo(130, 2);
    expect(delta('invoice_count')).toBe(3);
    expect(delta('overdue_count')).toBe(2);
    expect(delta('over_60_count')).toBe(1);
    expect(delta('over_60_amount')).toBeCloseTo(100, 2);
    expect(after.aging.days_90 - before.aging.days_90).toBeCloseTo(100, 2);
  });

  test('every per-visit number leaves the test account out, as revenue by city does', async () => {
    const day = { date_from: '2003-02-11', date_to: '2003-02-11' };
    const record = (customerId, fields) => trx('service_records').insert({
      customer_id: customerId, service_date: '2003-02-11', service_type: 'Quarterly Pest Control Service', status: 'completed', ...fields,
    });
    await record(await customer(), { revenue: 100, is_callback: false });
    await record(await customer(testAccount()), { revenue: 900, is_callback: true });
    const visitOn = (customerId, fields) => trx('scheduled_services').insert({
      customer_id: customerId, scheduled_date: '2003-02-11', service_type: 'Quarterly Pest Control Service', status: 'completed', ...fields,
    });
    await visitOn(await customer(), { is_callback: false });
    await visitOn(await customer(testAccount()), { is_callback: true });
    const mix = await executeDashboardTool('get_service_mix', day);
    expect(mix.total_services).toBe(1);
    expect(mix.mix).toMatchObject([{ category: 'Pest Control', revenue: 100 }]);
    const kpis = await computeCoreKpis('custom', { from: '2003-02-11', to: '2003-02-11' });
    expect(kpis.financial.revPerJob).toBe(100);
    expect(kpis.service.callbackRate).toBe(0);
    expect(kpis.leaderboard).toMatchObject([{ jobs: 1, revenue: 100 }]);
    const overview = await (await fetch(`${base}/revenue/overview?period=month&date=2003-02-11`)).json();
    expect(overview.topline.totalRevenue).toBe(100);
  });

  test('a lead is active and no customer: no count of customers takes it in', async () => {
    const counts = async () => {
      const [tier, city] = await Promise.all(['tier', 'city'].map(async (group_by) => (await executeDashboardTool('get_revenue_breakdown', { group_by })).rows));
      const { topline } = await (await fetch(`${base}/revenue/overview`)).json();
      const { overview } = await require('../services/pricing-intelligence').getMoneyModel();
      const all = (rows) => rows.reduce((n, row) => n + row.count, 0);
      return { tier: all(tier), city: all(city), overview: topline.activeCustomers, pricing: overview.totalCustomers };
    };
    const before = await counts();
    await customer();
    for (const pipeline_stage of ['new_lead', 'churned']) await customer({ pipeline_stage });
    const after = await counts();
    expect(Object.keys(after).map((key) => after[key] - before[key])).toEqual([1, 1, 1, 1]);
  });

  test('a Waves AI chart leaves out a review Google removed', async () => {
    const reviews = async () => Number((await trx.raw('SELECT COUNT(*) AS n FROM ai_reviews')).rows[0].n);
    const before = await reviews();
    const review = (missing_since) => trx('google_reviews').insert({ google_review_id: randomUUID(), location_id: 'bradenton', reviewer_name: 'Synthetic', star_rating: 5, review_created_at: new Date(), missing_since });
    await review(null);
    await review(new Date());
    expect(await reviews() - before).toBe(1);
  });

  test('callback rate counts the Schedule: completed visits once each, callbacks it marks, cost from the costing ledger', async () => {
    const id = await customer();
    const visitOn = async (fields) => (await trx('scheduled_services').insert({
      customer_id: id, scheduled_date: '2003-02-12', service_type: 'Quarterly Pest Control Service', status: 'completed', ...fields,
    }).returning('id'))[0].id;
    const cost = (visitId, fields) => trx('job_costs').insert({
      customer_id: id, service_date: '2003-02-12', scheduled_service_id: visitId, ...fields,
    });
    await visitOn({ is_callback: false });
    await cost(await visitOn({ is_callback: true }), { labor_cost: 20, products_cost: 5.5, drive_cost: 40 });
    await visitOn({ is_callback: true });
    await visitOn({ is_callback: true, status: 'cancelled' });
    await cost(await visitOn({ is_callback: false }), { labor_cost: 300, products_cost: 300 });
    // A service record marked as a callback is not a visit the Schedule marks: it does not count.
    await trx('service_records').insert({
      customer_id: id, service_date: '2003-02-12', service_type: 'Quarterly Pest Control Service', status: 'completed', is_callback: true,
    });
    const { service } = await computeCoreKpis('custom', { from: '2003-02-12', to: '2003-02-12' });
    expect(service).toMatchObject({ callbacks: 2, totalJobs: 4, callbackRate: 50, callbackCost: 25.5, callbacksCosted: 1 });
  });

  test('what cancels cost reads the price saved at cancel and never counts a missing price as $0', async () => {
    const cancel = (fields) => customer({ active: false, pipeline_stage: 'churned', monthly_rate: 0, churned_at: '2003-03-10', ...fields });
    await cancel({ churn_mrr: 89 });
    await cancel({ churn_mrr: null });
    await cancel({ churn_mrr: 40, churned_at: '2003-04-02' });
    await cancel({ churn_mrr: 500, ...testAccount() });
    await customer({ active: false, pipeline_stage: 'dormant', churn_mrr: 70, churned_at: '2003-03-12' });
    const result = await executeDashboardTool('get_churn_analysis', { date_from: '2003-03-01', date_to: '2003-03-31' });
    expect(result).toMatchObject({ total_churned: 2, price_not_saved: 1, total_mrr_lost: 89, total_arr_lost: 1068 });
    expect(result.customers.map((c) => [c.monthly_rate, c.price_saved])).toEqual([[89, true], [null, false]]);
  });

  test('call booking rate counts only the bookings that came in by phone', async () => {
    const at = parseETDateTime('2003-02-11T12:00');
    const lead = (channel, status, leadType = null) => trx('leads').insert({
      first_name: 'Synthetic', last_name: 'Fixture', first_contact_at: at, first_contact_channel: channel, status, lead_type: leadType,
    });
    await lead('call', 'won');
    await lead('phone', 'won');
    await lead(null, 'won', 'voicemail'); // an older phone lead carries only the lead type
    await lead('website_quote', 'won', 'inbound_call'); // came in on the web, a call was linked later
    await lead('call', 'new');
    await trx('call_log').insert(['a', 'b', 'c', 'd'].map(() => ({ direction: 'inbound', created_at: at })));
    const { sales } = await computeCoreKpis('custom', { from: '2003-02-11', to: '2003-02-11' });
    expect(sales).toMatchObject({ error: null, leads: 5, booked: 4, bookedFromCalls: 3, inboundCalls: 4, callToBooking: 75 });
  });

  test('the EBITDA bridge leaves the test account out', async () => {
    const read = async () => (await fetch(`${base}/dashboard/ebitda-bridge`)).json();
    const before = await read();
    const record = (customerId, revenue) => trx('service_records').insert({
      customer_id: customerId, service_date: today, service_type: 'Quarterly Pest Control Service', status: 'completed', revenue,
    });
    await record(await customer(testAccount()), 900);
    expect((await read()).revenue).toBe(before.revenue);
    await record(await customer(), 100);
    expect((await read()).revenue - before.revenue).toBeCloseTo(100, 2);
  });

  test('daily revenue has one row for every calendar day, so two months line up day by day', async () => {
    await trx('payments').insert({ customer_id: await customer(), payment_date: '2003-02-12', amount: 80, status: 'paid' });
    expect(await paidRevenueDaily('2003-02-10', '2003-02-13')).toEqual([
      { date: '2003-02-10', total: 0 },
      { date: '2003-02-11', total: 0 },
      { date: '2003-02-12', total: 80 },
      { date: '2003-02-13', total: 0 },
    ]);
  });

  test('review scores count from Eastern midnight, not from the evening before', async () => {
    const read = async () => (await computeCoreKpis('today')).quality.csatResponses;
    const before = await read();
    const customerId = await customer();
    const rating = (submittedAt) => trx('review_requests').insert({
      token: randomUUID().replace(/-/g, ''), customer_id: customerId, status: 'submitted', score: 9, submitted_at: submittedAt,
    });
    const midnight = parseETDateTime(`${today}T00:00`).getTime();
    await rating(new Date(midnight - 3 * 3600000)); // 9 PM last night, already "today" in UTC
    expect(await read()).toBe(before);
    await rating(new Date(midnight + 1000));
    expect(await read()).toBe(before + 1);
  });

  test('the high-rating share counts 8 to 10 over every rating, so a 7 or a 3 only lowers it', async () => {
    await trx('review_requests').where({ status: 'submitted' }).update({ status: 'expired' });
    expect((await computeCoreKpis('today')).quality).toMatchObject({ csatResponses: 0, ratedHighPct: null });
    const customerId = await customer();
    for (const score of [10, 8, 7, 3]) {
      await trx('review_requests').insert({
        token: randomUUID().replace(/-/g, ''), customer_id: customerId, status: 'submitted', score, submitted_at: new Date(),
      });
    }
    expect((await computeCoreKpis('today')).quality).toMatchObject({ csatResponses: 4, ratedHighPct: 50 });
  });

  test('a customer lost on the 1st still counts in the month before', async () => {
    const monthStart = etMonthStart();
    const lastMonth = async () => {
      const { trend } = await executeDashboardTool('get_mrr_trend', { months: 2 });
      return trend[0].mrr;
    };
    const before = await lastMonth();
    await customer({
      active: false, pipeline_stage: 'churned', churned_at: monthStart, monthly_rate: 40,
      waveguard_tier: 'Gold', billing_mode: 'monthly_membership', created_at: addETDays(new Date(), -120),
    });
    expect(await lastMonth() - before).toBeCloseTo(40, 2);
  });

  test('by ZIP: 12 months of completed visits, callbacks and lost plan customers, without test accounts, biggest first', async () => {
    const at = (zip, fields = {}) => customer({ zip, ...fields });
    const done = (customerId, revenue, profit, day = -5) => trx('service_records').insert({
      customer_id: customerId, service_date: dayFromToday(day), service_type: 'Pest Control Visit', status: 'completed', revenue, gross_profit: profit,
    });
    const id = await at('99901-1234');
    await done(id, 900000, 400000);
    await done(id, 5, 5, -400); // before the window
    await done(await at(' 99902'), 800000, -100);
    await done(await at('99901', testAccount()), 999999, 999999);
    for (const is_callback of [false, true]) {
      await trx('scheduled_services').insert({
        customer_id: id, scheduled_date: dayFromToday(-5), service_type: 'Pest Control Visit', status: 'completed', is_callback,
      });
    }
    const lost = { active: false, pipeline_stage: 'churned', monthly_rate: 50, waveguard_tier: 'Gold' };
    await at('99901', { ...lost, churned_at: dayFromToday(-30) });
    await at('99901', { ...lost, churned_at: dayFromToday(-400) }); // before the window
    await at('99901', { ...lost, monthly_rate: 0, churned_at: dayFromToday(-30) }); // never on a priced plan
    const { zips } = await (await fetch(`${base}/dashboard/profit-by-zip`)).json();
    expect(zips.slice(0, 2)).toEqual([
      { zip: '99901', revenue: 900000, profit: 400000, visits: 2, callbacks: 1, cancels: 1 },
      { zip: '99902', revenue: 800000, profit: -100, visits: 0, callbacks: 0, cancels: 0 },
    ]);
  });
});
