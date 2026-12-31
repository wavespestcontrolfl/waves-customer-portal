// Real migrated PostgreSQL, synthetic records, rolled back after every test.
//
// Each Waves AI answer must be the number of the page it stands for. The clock is stopped in 2003, before any seeded row, so
// every figure below is exactly the rows its test wrote.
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

jest.setTimeout(30000);

const { randomUUID } = require('node:crypto');
const { INTERNAL_TEST_CUSTOMERS } = require('../services/internal-test-customers');

const NOW = new Date('2003-03-11T16:00:00Z'); // a Tuesday, noon Eastern
const TODAY = '2003-03-11';

postgres('Waves AI answers against migrated PostgreSQL', () => {
  let database;
  let trx;
  const bar = {};
  const ask = (file, tool, input = {}) => bar[file](tool, input);

  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    const localCI = ['localhost', '127.0.0.1'].includes(url.hostname);
    const ownedQA = process.env.WAVES_LOCAL_DEV === '1'
      && url.pathname === `/waves_qa_${String(process.env.WAVES_WORKTREE_ID || '').replaceAll('-', '')}`;
    if (!localCI && !ownedQA) throw new Error('Use disposable CI or this worktree\'s private QA database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
    require('../models/db').connection = database;
    bar.dashboard = require('../services/intelligence-bar/dashboard-tools').executeDashboardTool;
    bar.tax = require('../services/intelligence-bar/tax-tools').executeTaxTool;
    bar.banking = require('../services/intelligence-bar/banking-tools').executeBankingTool;
    bar.revenue = require('../services/intelligence-bar/revenue-tools').executeRevenueTool;
    bar.seo = require('../services/intelligence-bar/seo-tools').executeSeoTool;
    bar.leads = require('../services/intelligence-bar/leads-tools').executeLeadsTool;
    bar.reviews = require('../services/intelligence-bar/review-tools').executeReviewTool;
    bar.procurement = require('../services/intelligence-bar/procurement-tools').executeProcurementTool;
    bar.base = require('../services/intelligence-bar/tools').executeTool;
  });
  beforeEach(async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'performance', 'hrtime'] }).setSystemTime(NOW);
    trx = await database.transaction();
    await trx.raw("SET LOCAL TIME ZONE 'UTC'"); // production's zone
    require('../models/db').connection = trx;
  });
  afterEach(async () => {
    jest.useRealTimers();
    if (trx) await trx.rollback();
  });
  afterAll(async () => { await database?.destroy(); });

  const testAccount = () => {
    const [first, ...rest] = INTERNAL_TEST_CUSTOMERS[0].split(' ');
    return { first_name: first, last_name: rest.join(' ') };
  };
  async function customer(fields = {}) {
    const id = randomUUID();
    await trx('customers').insert({
      id, first_name: 'Synthetic', last_name: 'Fixture', email: `${id}@example.invalid`, phone: `fixture-${id.slice(0, 8)}`,
      address_line1: '100 Test Lane', city: 'Test City', zip: '00000',
      active: true, pipeline_stage: 'active_customer', monthly_rate: 0, member_since: '2002-01-01', ...fields,
    });
    return id;
  }
  const pay = (customerId, payment_date, amount) => trx('payments').insert({ customer_id: customerId, payment_date, amount, status: 'paid' });
  const invoice = (customerId, fields) => trx('invoices').insert({
    customer_id: customerId, invoice_number: `FIX-${randomUUID().slice(0, 8)}`, token: randomUUID().replace(/-/g, ''),
    status: 'sent', total: 100, created_at: NOW, ...fields,
  });
  const visit = async (customerId, fields) => (await trx('scheduled_services').insert({
    customer_id: customerId, scheduled_date: TODAY, service_type: 'Quarterly Pest Control Service', status: 'confirmed', ...fields,
  }).returning('id'))[0].id;
  const record = (customerId, service_date, fields) => trx('service_records').insert({
    customer_id: customerId, service_date, service_type: 'Quarterly Pest Control Service', status: 'completed', ...fields,
  });

  describe('dashboard', () => {
    test('revenue this month is set against the same days of last month, and leaves the test account out', async () => {
      const id = await customer();
      await pay(id, '2003-03-03', 300);
      await pay(id, '2003-02-05', 200);
      await pay(id, '2003-02-20', 800); // after the 11th: last month had not got this far
      await pay(await customer(testAccount()), '2003-03-04', 5000);
      const kpis = await ask('dashboard', 'get_kpi_snapshot');
      expect(kpis).toMatchObject({
        revenue_mtd: 300, revenue_last_month_same_days: 200, revenue_change_pct: 50,
        period: { last_month: { from: '2003-02-01', to: '2003-02-11' } },
      });

      const compared = await ask('dashboard', 'compare_periods', { period_a: 'this_month', period_b: 'last_month', metrics: ['revenue'] });
      expect(compared.changes.revenue).toEqual({ period_a: 300, period_b: 200, delta: 100, pct_change: 50 });
      expect(compared.compared_days).toEqual({ period_a: { from: '2003-03-01', to: TODAY }, period_b: { from: '2003-02-01', to: '2003-02-11' } });
      expect(compared.period_b.metrics.revenue).toBe(1000); // the whole month is still there to read

      const finished = await ask('dashboard', 'compare_periods', { period_a: '2003-02', period_b: '2003-01', metrics: ['revenue'] });
      expect(finished.changes.revenue).toMatchObject({ period_a: 1000, period_b: 0, pct_change: null });
    });

    test('visits off the Schedule are not services, this week or today', async () => {
      const id = await customer();
      for (const status of ['confirmed', 'completed', 'cancelled', 'rescheduled']) await visit(id, { status });
      expect((await ask('dashboard', 'get_kpi_snapshot')).services_this_week).toEqual({ total: 2, completed: 1 });
      expect((await ask('dashboard', 'get_today_briefing')).schedule).toMatchObject({ total: 2, completed: 1 });
      const { period_a: week } = await ask('dashboard', 'compare_periods', { period_a: 'this_week', period_b: 'last_week', metrics: ['services'] });
      expect(week.metrics).toEqual({ services_total: 2, services_completed: 1 });
    });

    test('health and at-risk count live customers only', async () => {
      const read = async () => {
        const [{ customer_health: health }, { at_risk_customers: atRisk }] = [await ask('dashboard', 'get_kpi_snapshot'), await ask('dashboard', 'get_today_briefing')];
        return { health: health.critical || 0, atRisk };
      };
      const before = await read();
      for (const fields of [{}, { pipeline_stage: 'new_lead' }, { pipeline_stage: 'churned', active: false }, { deleted_at: NOW }]) {
        await trx('customer_health_scores').insert({ customer_id: await customer(fields), churn_risk: 'critical', scored_at: trx.raw('NOW()') });
      }
      const after = await read();
      expect([after.health - before.health, after.atRisk - before.atRisk]).toEqual([1, 1]);
    });

    test('churn in a comparison is the churn analysis: a lead made inactive is no lost customer', async () => {
      await customer({ active: false, pipeline_stage: 'churned', churned_at: '2003-02-10', churn_mrr: 50 });
      await customer({ active: false, pipeline_stage: 'new_lead', churned_at: '2003-02-10' });
      await customer({ ...testAccount(), active: false, pipeline_stage: 'churned', churned_at: '2003-02-10' });
      const { period_a: february } = await ask('dashboard', 'compare_periods', { period_a: '2003-02', period_b: '2003-01', metrics: ['churn'] });
      const { total_churned: analysed } = await ask('dashboard', 'get_churn_analysis', { date_from: '2003-02-01', date_to: '2003-02-28' });
      expect([february.metrics.churned, analysed]).toEqual([1, 1]);
    });

    test('a period with no estimates has no rates, not 0%', async () => {
      expect(await ask('dashboard', 'get_estimate_funnel')).toMatchObject({
        funnel: { sent: 0 }, rates: { view_rate: null, close_rate: null, decline_rate: null }, avg_response_hours: null, accepted_first_month_value: 0,
      });
    });
  });

  test('overdue means on a plan for that service and past its interval; a one-time buyer never is, and the count is of them all', async () => {
    const plan = async (fields = {}, line = {}) => {
      const id = await customer(fields);
      await record(id, '2002-11-01');
      await visit(id, { is_recurring: true, scheduled_date: '2002-11-01', status: 'completed', ...line });
      return id;
    };
    const booked = await plan({}, { scheduled_date: '2003-03-20', status: 'confirmed' });
    const ranOut = await plan(); // the series ended with nothing booked next
    // A later visit for another service does not make the pest visit any less overdue.
    await record(booked, '2003-03-01', { service_type: 'Lawn Fertilization' });
    await plan({}, { status: 'cancelled' }); // left the plan
    await plan({ pipeline_stage: 'churned' });
    await plan(testAccount());
    await record(await customer(), '2002-11-01', { service_type: 'One-Time Pest Control' });
    await record(await plan({}, { scheduled_date: '2003-05-20', status: 'confirmed' }), '2003-02-20'); // seen 19 days ago

    const all = await ask('base', 'find_overdue_customers', { service_category: 'pest' });
    expect(all.overdue_customers.map((c) => c.id).sort()).toEqual([booked, ranOut].sort());
    const cut = await ask('base', 'find_overdue_customers', { service_category: 'pest', limit: 1 });
    expect([cut.overdue_customers.length, cut.total_found]).toEqual([1, 2]);
    expect((await ask('dashboard', 'get_today_briefing')).overdue_pest_customers).toBe(2);
  });

  test('a service carried as an add-on line is a plan for it, seen when the visit was, at the pace of the line', async () => {
    const mosquito = async (line = {}) => {
      const id = await customer();
      const seen = async (date) => {
        const visitId = await visit(id, { is_recurring: true, recurring_pattern: 'quarterly', scheduled_date: date, status: 'completed' });
        await trx('scheduled_service_addons').insert({ scheduled_service_id: visitId, service_name: 'Mosquito Treatment', ...line });
        await record(id, date, { scheduled_service_id: visitId });
      };
      return { id, seen };
    };
    const [late, current, once] = [await mosquito(), await mosquito(), await mosquito({ recurring_pattern: 'one_time' })];
    await late.seen('2002-11-01');
    await current.seen('2002-11-01');
    await current.seen('2003-01-20'); // 50 days ago: past the 21 of a mosquito plan, inside the quarter it rides on
    await once.seen('2002-11-01');
    const { overdue_customers: overdue, total_found: found } = await ask('base', 'find_overdue_customers', { service_category: 'mosquito' });
    expect([found, overdue[0].id, overdue[0].last_service_date && overdue[0].expected_frequency_days]).toEqual([1, late.id, expect.any(Number)]);
    expect(overdue[0].expected_frequency_days).toBeGreaterThan(80);
  });

  test('query_revenue counts billed invoices by Eastern day, last day included, for every grouping', async () => {
    const id = await customer();
    await invoice(id, { total: 100, credit_applied: 20, service_type: 'Pest Control', created_at: new Date('2003-02-01T06:00:00Z') });
    await invoice(id, { total: 50, status: 'paid', service_type: 'Lawn Care', created_at: new Date('2003-03-01T02:00:00Z') }); // 9 PM on Feb 28
    await invoice(id, { total: 900, created_at: new Date('2003-03-01T06:00:00Z') });
    for (const status of ['draft', 'void', 'cancelled', 'refunded']) await invoice(id, { total: 700, status, created_at: new Date('2003-02-10T17:00:00Z') });
    await invoice(await customer(testAccount()), { total: 400, created_at: new Date('2003-02-10T17:00:00Z') });
    const february = { date_from: '2003-02-01', date_to: '2003-02-28' };
    const { summary, invoices } = await ask('base', 'query_revenue', february);
    expect(summary).toEqual({ total_billed: 130, total_invoices: 2, overdue_amount: 0 });
    expect(invoices.map((i) => i.amount)).toEqual([50, 80]);
    expect((await ask('base', 'query_revenue', { ...february, group_by: 'month' })).rows).toEqual([{ month: '2003-02', total_billed: 130, invoice_count: 2 }]);
    expect((await ask('base', 'query_revenue', { ...february, group_by: 'service_type' })).rows).toEqual([
      { service_type: 'Pest Control', total_billed: 80, invoice_count: 1 }, { service_type: 'Lawn Care', total_billed: 50, invoice_count: 1 },
    ]);
    expect((await ask('base', 'query_revenue', { ...february, group_by: 'customer' })).rows).toMatchObject([{ id, total_billed: 130 }]);
  });

  describe('tax', () => {
    test('the P&L is the Tax page\'s, and annual is the last full year', async () => {
      const id = await customer();
      await pay(id, '2002-06-10', 1000);
      await pay(id, '2003-03-02', 90);
      const { buildPnlReport } = require('../services/pnl-report');
      const annual = await ask('tax', 'get_pnl', { period: 'annual' });
      expect(annual).toMatchObject({ date_range: { from: '2002-01-01', to: '2002-12-31' }, revenue: { total: 1000 } });
      expect(annual).toMatchObject(await buildPnlReport(trx, '2002-01-01', '2002-12-31'));
      expect((await ask('tax', 'get_pnl', {})).revenue.total).toBe(90);
    });

    test('mileage adds up the deduction saved on each trip, and an unknown rate is not 0', async () => {
      await trx('mileage_log').insert([
        { trip_date: '2003-01-05', distance_miles: 100, purpose: 'business', deduction_amount: 72.5 },
        { trip_date: '2003-02-05', distance_miles: 100, purpose: 'business', deduction_amount: 76 },
        { trip_date: '2003-02-06', distance_miles: 40, purpose: 'personal', deduction_amount: 0 },
      ]);
      expect(await ask('tax', 'get_mileage_summary')).toMatchObject({
        total_miles: 240, business_miles: 200, personal_miles: 40, estimated_deduction: 149, irs_rate_today: null,
        monthly: [{ month: '2003-01', miles: 100 }, { month: '2003-02', miles: 140 }],
      });
    });
  });

  describe('banking', () => {
    const payout = (arrival_date, amount, fields) => trx('stripe_payouts').insert({
      stripe_payout_id: `po_${randomUUID()}`, amount, fee_total: 1, status: 'paid', reconciled: false, arrival_date: `${arrival_date}T00:00:00Z`, ...fields,
    });

    test('payouts go by the day they arrive, and the totals are every paid one, not the page shown', async () => {
      await payout('2003-03-10', 100);
      await payout('2003-03-07', 200);
      await payout('2003-03-06', 400, { status: 'failed' });
      await payout('2003-01-02', 800); // saved in the portal today, but it arrived in January
      const history = await ask('banking', 'get_payout_history', { limit: 1 });
      expect(history).toMatchObject({ shown: 1, totals: { status: 'paid', count: 2, amount: 300, fees: 2 } });
      expect(history.payouts[0].arrival_date).toBe('2003-03-10');

      const waiting = await ask('banking', 'get_unreconciled_payouts', { limit: 1 });
      expect(waiting).toMatchObject({ shown: 1 });
      expect(waiting.unreconciled[0].days_since_arrival).not.toBeNull();
      const [{ count, sum }] = await trx('stripe_payouts').where({ reconciled: false, status: 'paid' }).select(trx.raw('COUNT(*)::int as count, SUM(amount)::float as sum'));
      expect([waiting.total, waiting.total_unreconciled_amount]).toEqual([count, sum]);
    });

    test('the fee rate is over what customers paid by card and by bank, never over refunds or payouts', async () => {
      await trx('stripe_payout_transactions').del();
      expect(await ask('banking', 'get_fee_analysis')).toMatchObject({ total_fees: null });
      await trx('stripe_payout_transactions').insert([
        ['charge', 100, 3, 97], ['payment', 300, 1, 299], ['refund', -100, 0, -100], ['payout', -296, 2, -298],
      ].map(([type, amount, fee, net]) => ({ stripe_txn_id: randomUUID(), type, amount, fee, net, created_at_stripe: '2003-03-05T17:00:00Z' })));
      const fees = await ask('banking', 'get_fee_analysis');
      expect(fees).toMatchObject({
        total_volume: 400, total_fees: 6, payment_fees: 4, total_net: 396, effective_rate_pct: 1, charge_effective_rate_pct: 3, avg_fee_per_charge: 3, transaction_count: 2,
      });
      expect(fees.fee_breakdown.find((row) => row.type === 'refund').effective_rate).toBeNull();
    });
  });

  describe('revenue', () => {
    test('ad results are the PPC dashboard\'s, and the customers won are customers', async () => {
      const [{ id: campaign }] = await trx('ad_campaigns').insert({ platform: 'google_ads', campaign_name: 'Synthetic campaign' }).returning('id');
      await trx('ad_performance_daily').insert({ campaign_id: campaign, date: '2003-03-02', cost: 50, clicks: 5 });
      const id = await customer({ member_since: '2003-03-04', lead_source: 'google_ads' });
      await trx('ad_service_attribution').insert({ campaign_id: campaign, lead_source: 'google_ads', lead_date: '2003-03-03', customer_id: id, funnel_stage: 'completed' });
      await invoice(id, { status: 'paid', paid_at: '2003-03-05T17:00:00Z' });
      await pay(id, '2003-03-05', 200);
      await customer({ pipeline_stage: 'new_lead', member_since: '2003-03-04', lead_source: 'google_ads' });
      await customer({ ...testAccount(), member_since: '2003-03-04', lead_source: 'google_ads' });
      const result = await ask('revenue', 'get_ad_attribution');
      expect(result.error).toBeUndefined();
      expect(result.ad_platforms).toMatchObject([{
        ad_spend: 50, clicks: 5, leads: 1, booked: 1, paying_customers: 1, paid_in_first_90_days: 200, roas: 4, cost_per_paying_customer: 50,
      }]);
      expect(result).toMatchObject({ customers_won: 1, customers_won_by_source: [{ source: 'google_ads', customers: 1 }] });
      expect((await ask('revenue', 'get_ad_attribution', { period: '2003-01' })).all_ads).toMatchObject({ ad_spend: 0, roas: null, cost_per_paying_customer: null });
      expect((await ask('revenue', 'get_ad_attribution', { period: '2003-Q1' })).all_ads).toMatchObject({ ad_spend: 50, paying_customers: 1 });
      expect(await ask('revenue', 'get_ad_attribution', { period: 'the summer' })).toEqual({ error: expect.stringContaining('Unknown period "the summer"') });
    });

    test('top customers: a visit with no price sorts last and is unknown, and a priced one is averaged over priced visits', async () => {
      const [top, unpriced, internal] = [await customer(), await customer(), await customer(testAccount())];
      await record(top, '2003-03-02', { revenue: 120 });
      await record(top, '2003-03-03', { revenue: null });
      await record(unpriced, '2003-03-02', { revenue: null });
      await record(internal, '2003-03-02', { revenue: 999 });
      const { customers } = await ask('revenue', 'get_top_revenue_customers');
      expect(customers.map((c) => [c.id, c.visit_revenue, c.services, c.avg_per_priced_visit])).toEqual([[top, 120, 2, 120], [unpriced, null, 1, null]]);
    });

    test('a month in progress is compared with the same days of the other', async () => {
      const id = await customer();
      await record(id, '2003-03-04', { revenue: 100 });
      await record(id, '2003-02-04', { revenue: 80 });
      await record(id, '2003-02-25', { revenue: 500 });
      const result = await ask('revenue', 'compare_revenue_periods', { period_a: 'month', period_b: 'last_month' });
      expect(result.comparison.total_revenue).toEqual({ period_a: 100, period_b: 80, change: 20, pct: 25 });
      expect(result.period_b.metrics.total_revenue).toBe(580);
      expect(result.compared_days.period_b).toEqual({ from: '2003-02-01', to: '2003-02-11' });
    });

    test('margins come from the visits done: only a visit with a cost counts, and none is unknown', async () => {
      const id = await customer();
      await record(id, '2003-03-02', { revenue: 100, total_job_cost: 40 });
      await record(id, '2003-03-03', { revenue: 100, total_job_cost: null });
      await record(id, '2003-03-03', { service_type: 'Lawn Fertilization', revenue: 60, total_job_cost: null });
      const { margins } = await ask('procurement', 'analyze_margins');
      expect(margins).toEqual([
        { service_line: 'Pest Control', revenue: 200, visits: 2, visits_with_cost: 1, margin_pct: 60 },
        { service_line: 'Lawn Care', revenue: 60, visits: 1, visits_with_cost: 0, margin_pct: null },
      ]);
      expect((await ask('procurement', 'analyze_margins', { service_type: 'lawn' })).margins).toHaveLength(1);
    });
  });

  describe('search', () => {
    const domain = 'synthetic.example.invalid';
    const day = (date, device, clicks, impressions, avg_position) => trx('gsc_performance_daily').insert({ domain, date, device, clicks, impressions, avg_position });

    test('a click counts once, the position is weighted by impressions, and the two periods share no day', async () => {
      await day('2003-03-08', 'all', 10, 900, 2); // the last day Google reported
      await day('2003-03-08', 'mobile', 6, 600, 1);
      await day('2003-03-08', 'desktop', 4, 300, 4);
      await day('2003-03-02', 'all', 2, 100, 12);
      await day('2003-03-01', 'all', 5, 50, 3); // the day before a 7-day window
      const input = { domain, period_days: 7, compare: true };
      const result = await ask('seo', 'query_gsc_performance', input);
      expect(result.period).toEqual({ from: '2003-03-02', to: '2003-03-08', days: 7 });
      expect(result.current).toMatchObject([{ clicks: 12, impressions: 1000, avg_position: 3, ctr: 1.2 }]);
      expect(result.previous_period).toEqual({ from: '2003-02-23', to: '2003-03-01' });
      expect(result.previous).toMatchObject([{ clicks: 5 }]);
      const byDevice = await ask('seo', 'query_gsc_performance', { ...input, group_by: 'device' });
      expect(byDevice.current.map((r) => [r.device, r.clicks])).toEqual([['mobile', 6], ['desktop', 4]]);
      const { sites } = await ask('seo', 'compare_domains', { period_days: 7 });
      expect(sites.find((s) => s.domain === domain)).toMatchObject({ clicks: 12, impressions: 1000, avg_position: 3 });
    });

    test('top searches and pages weight the position too, and never shown is no position', async () => {
      await day('2003-03-08', 'all', 1, 1, 1);
      for (const [table, column] of [['gsc_queries', 'query'], ['gsc_pages', 'page_url']]) {
        await trx(table).insert([
          { [column]: 'synthetic one', domain, date: '2003-03-08', clicks: 3, impressions: 90, position: 2 },
          { [column]: 'synthetic one', domain, date: '2003-03-07', clicks: 0, impressions: 10, position: 12 },
          { [column]: 'synthetic two', domain, date: '2003-03-07', clicks: 0, impressions: 0, position: 0 },
        ]);
      }
      const { queries } = await ask('seo', 'query_top_queries', { domain, sort: 'position' });
      const { pages } = await ask('seo', 'query_top_pages', { domain, sort: 'position' });
      for (const rows of [queries, pages]) {
        expect(rows.map((r) => [r.avg_position, r.ctr])).toEqual([[3, 3], [null, null]]);
      }
    });
  });

  describe('leads', () => {
    const lead = (fields) => trx('leads').insert({ first_name: 'Synthetic', last_name: randomUUID().slice(0, 8), first_contact_at: '2003-03-05T17:00:00Z', status: 'new', ...fields });

    test('the funnel counts who got at least that far, so no step beats the one before', async () => {
      await lead({ status: 'won' });
      await lead({ status: 'won' });
      await lead({ status: 'estimate_sent' });
      await lead({ status: 'lost' });
      await lead({ ...testAccount(), status: 'won' });
      const result = await ask('leads', 'get_lead_funnel');
      expect(result.funnel.map((s) => [s.stage, s.count, s.conversion_from_prev])).toEqual([
        ['asked', 4, null], ['contacted', 3, 75], ['sent', 3, 100], ['opened', 2, 67], ['won', 2, 100],
      ]);
      expect(result.leads_by_status_now).toEqual({ won: 2, estimate_sent: 1, lost: 1 });
      expect((await ask('leads', 'get_lead_funnel', { days: 1 })).bottleneck).toBeNull();
    });

    test('sources are the Leads page\'s: money the customers were billed, and no cost on record is no ROI', async () => {
      const [{ id: free }] = await trx('lead_sources').insert({ name: 'Synthetic free source', source_type: 'referral', channel: 'referral', is_active: true, monthly_cost: 0 }).returning('id');
      const customerId = await customer();
      await lead({ lead_source_id: free, status: 'won', customer_id: customerId, monthly_value: 1000, converted_at: '2003-03-06T17:00:00Z' });
      await lead({ lead_source_id: free });
      await lead({ lead_source_id: free, ...testAccount() });
      await lead({});
      await invoice(customerId, { total: 150, status: 'paid', created_at: '2003-03-07T17:00:00Z' });
      const result = await ask('leads', 'get_source_performance');
      expect(result.sources.find((s) => s.source === 'Synthetic free source')).toEqual(expect.objectContaining({
        total_leads: 2, won: 1, conversion_rate: 50, cost: 0, revenue: 150, cpa: null, roi_pct: null, usual_response_min: null,
      }));
      expect(result.leads_with_no_source).toBe(1);
    });
  });

  test('review asks: a request never sent is not an ask, and nobody asked is no rate', async () => {
    expect((await ask('reviews', 'get_velocity_pipeline')).conversion_rate).toBeNull();
    const customerId = await customer();
    const request = (fields) => trx('review_requests').insert({ token: randomUUID().replace(/-/g, ''), customer_id: customerId, status: 'pending', created_at: '2003-03-05T17:00:00Z', ...fields });
    await request({ sms_sent_at: '2003-03-05T17:00:00Z', opened_at: '2003-03-05T18:00:00Z', rated_at: '2003-03-05T18:01:00Z', redirected_to_google: true });
    await request({ sms_sent_at: '2003-03-05T17:00:00Z' });
    await request({});
    expect(await ask('reviews', 'get_velocity_pipeline')).toMatchObject({ sent: 2, opened: 1, rated: 1, reviewed: 1, conversion_rate: 50 });
  });
});
