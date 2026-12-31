// Real migrated PostgreSQL, synthetic rows, rolled back after every test. Runs in the existing DB-gated CI step.
// Figures the pages work out from totals, on the days they belong to.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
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
jest.mock('../middleware/admin-auth', () => ({
  ...jest.requireActual('../middleware/admin-auth'),
  adminAuthenticate: (req, _res, next) => { Object.assign(req, { technicianId: '00000000-0000-0000-0000-000000000001', techRole: 'admin', technician: { id: '00000000-0000-0000-0000-000000000001', role: 'admin' } }); next(); },
}));

const { randomUUID } = require('node:crypto');
const express = require('express');
const { ACTIVE_WRITE_GENERATION } = require('../constants/staff-time');
const { etDateString, addETDays } = require('../utils/datetime-et');
const { INTERNAL_TEST_CUSTOMERS } = require('../services/internal-test-customers');

postgres('page numbers against migrated PostgreSQL', () => {
  let database;
  let trx;
  let server;
  let phones = 0;

  beforeAll(async () => {
    const connection = process.env.DATABASE_URL;
    if (!['localhost', '127.0.0.1'].includes(new URL(connection).hostname)) throw new Error('Use a disposable local or CI database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
    require('../models/db').connection = database;
    const app = express();
    for (const [path, route] of [['/ads', 'admin-ads'], ['/equipment', 'admin-equipment'], ['/referrals', 'admin-referrals-v2'], ['/staff', 'admin-timetracking']]) app.use(path, require(`../routes/${route}`));
    app.use((error, _req, res, _next) => res.status(500).json({ error: error.message }));
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => { server.once('listening', resolve); });
  });
  beforeEach(async () => { trx = await database.transaction(); require('../models/db').connection = trx; });
  afterEach(async () => { await trx.rollback(); require('../models/db').connection = database; });
  afterAll(async () => { await new Promise((resolve) => { server.close(resolve); }); await database.destroy(); });

  const read = async (path) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`);
    const body = await res.json();
    expect([body.error, res.status]).toEqual([undefined, 200]);
    return body;
  };
  const add = async (table, fields) => (await trx(table).insert(fields).returning('id'))[0].id ?? null;
  const customer = (fields = {}) => {
    phones += 1;
    return add('customers', { first_name: 'Sample', last_name: 'Customer', phone: `fx-page-${phones}`, active: true, pipeline_stage: 'active_customer', ...fields });
  };
  const visit = (customerId, date, fields) => add('service_records', { customer_id: customerId, service_date: date, service_type: 'Pest Control Visit', status: 'completed', ...fields });
  const [testFirst, ...testLast] = INTERNAL_TEST_CUSTOMERS[0].split(' ');
  const testCustomer = () => customer({ first_name: testFirst, last_name: testLast.join(' ') });

  test('Dashboard: revenue per man-hour is all the revenue over all the hours', async () => {
    const { computeCoreKpis } = require('../routes/admin-dashboard');
    const id = await customer();
    await visit(id, '2002-02-03', { revenue: 100, labor_hours: 0.25, revenue_per_man_hour: 400 });
    await visit(id, '2002-02-04', { revenue: 200, labor_hours: 2.75, revenue_per_man_hour: 72.73 });
    await visit(id, '2002-02-05', { revenue: 900, labor_hours: null });
    expect((await computeCoreKpis('mtd', { from: '2002-02-01', to: '2002-02-28' })).financial.rpmh).toBe(100);
  });

  test('Dashboard: a first plan a customer of years took and cancelled in the window is one gain and one loss', async () => {
    const { computeCoreKpis } = require('../routes/admin-dashboard');
    const momentum = async () => (await computeCoreKpis('last_7')).momentum;
    const before = await momentum();
    const day = (n) => addETDays(new Date(), -n);
    const id = await customer({ member_since: '2020-01-10', monthly_rate: null, churn_mrr: 50, active: false, pipeline_stage: 'churned', churned_at: etDateString(day(1)) });
    await trx('estimates').insert({ id: randomUUID(), token: randomUUID(), customer_id: id, customer_name: 'Sample Customer', status: 'accepted', accepted_at: day(4), monthly_total: 50 });
    const after = await momentum();
    const change = (key) => after.mrr[key] - before.mrr[key];
    expect([change('new'), change('churned'), change('net')]).toEqual([50, 50, 0]);
    expect(after.customers.lost - before.customers.lost).toBe(1);
  });

  test('Dashboard: plan customers kept leaves out everyone without a plan when the window began', async () => {
    const { computeCoreKpis } = require('../routes/admin-dashboard');
    const read = async () => (await computeCoreKpis('last_7')).retention;
    const before = await read();
    const gone = { active: false, pipeline_stage: 'churned', churned_at: etDateString(addETDays(new Date(), -1)), monthly_rate: null };
    const old = { member_since: '2020-01-10' };
    await customer({ ...old, monthly_rate: 40 });
    await customer({ ...old, ...gone, churn_mrr: 40 });
    await customer({ ...old, monthly_rate: null }); // on file, no plan
    await customer({ ...old, ...gone, churn_mrr: null }); // left, but had no plan
    await customer({ member_since: etDateString(new Date()), monthly_rate: 40 }); // joined inside the window
    const after = await read();
    expect([after.of - before.of, after.lost - before.lost]).toEqual([2, 1]);
    expect(after.pct).toBe(Math.round(((after.of - after.lost) / after.of) * 1000) / 10);
  });

  test('Dashboard: a plan counts on the day it was sold, also to a customer of years', async () => {
    const { PLAN_SOLD_SQL } = require('../services/monthly-snapshot-buyer-columns');
    const accepted = (customerId, at, monthly = 50) => trx('estimates').insert({ id: randomUUID(), token: randomUUID(), customer_id: customerId, customer_name: 'Sample Customer', status: 'accepted', accepted_at: at, monthly_total: monthly });
    const planVisit = (customerId, date) => trx('scheduled_services').insert({ customer_id: customerId, scheduled_date: date, service_type: 'Pest Control', status: 'completed', is_recurring: true });
    const old = { member_since: '2030-01-10', monthly_rate: 50, waveguard_tier: 'Silver' };
    const [upgraded, always, oneTime] = [await customer(old), await customer(old), await customer(old)];
    await accepted(upgraded, '2032-02-10T15:00:00Z');
    await planVisit(upgraded, '2032-02-20');
    // On a plan before it accepted a second one, and an accepted one-time job.
    await planVisit(always, '2031-01-20');
    await accepted(always, '2032-02-10T15:00:00Z');
    await accepted(oneTime, '2032-02-10T15:00:00Z', 0);
    const rows = await trx('customers as c').whereIn('c.id', [upgraded, always, oneTime]).select('c.id', trx.raw(`to_char(${PLAN_SOLD_SQL}, 'YYYY-MM-DD') as day`));
    expect(Object.fromEntries(rows.map(({ id, day }) => [id, day]))).toEqual({ [upgraded]: '2032-02-10', [always]: '2030-01-10', [oneTime]: '2030-01-10' });
  });

  test('Google rating: an office counts by its reviews', () => {
    const { allOffices } = require('../services/google-rating');
    expect(allOffices([{ totalReviews: 90, rating: 4.9 }, { totalReviews: 10, rating: 3.9 }, { totalReviews: 0, rating: 0 }])).toEqual({ total: 100, rating: '4.8' });
    expect(allOffices([])).toEqual({ total: 0, rating: null });
  });

  test('Equipment: the margin is all the profit over all the revenue, without test customers', async () => {
    const [id, tester] = [await customer(), await testCustomer()];
    const job = (customerId, revenue, profit) => ({ customer_id: customerId, service_date: '2032-02-03', service_type: 'Synthetic', revenue, total_cost: revenue - profit, gross_profit: profit, margin_pct: (profit / (revenue || 1)) * 100 });
    await trx('job_costs').insert([job(id, 100, 10), job(id, 900, 810), job(tester, 5000, 0)]);
    const path = '/equipment/job-costs/summary?start_date=2032-02-01&end_date=2032-02-28';
    expect((await read(path)).overall.avg_margin).toBe(82);
    expect((await read('/equipment/job-costs/summary?start_date=2033-02-01&end_date=2033-02-28')).overall.avg_margin).toBeNull();
  });

  test('Referrals: the return counts the reward still owed and the credit of the friend', async () => {
    const { convertedReferralCost, getSettings } = require('../services/referral-engine');
    const before = await convertedReferralCost(trx);
    const friendDollars = (Number((await getSettings()).referee_discount_cents) || 0) / 100;
    const [member, friend] = [await customer(), await customer()];
    const referral = (fields) => add('referrals', { referrer_customer_id: member, referee_name: 'Sample Friend', referee_phone: '+12025550123', referral_code: `fx-${randomUUID().slice(0, 8)}`, ...fields });
    const settled = await referral({ status: 'credited', referrer_credit_cents: 4000, referrer_reward_amount: 25, referrer_reward_status: 'earned' });
    await trx('customer_credit_ledger').insert([[member, 40], [friend, 30]].map(([customerId, delta]) => ({ customer_id: customerId, delta, balance_after: delta, source: 'referral', referral_id: settled })));
    await referral({ status: 'signed_up', referrer_reward_amount: 25, referrer_reward_status: 'pending_service' });
    await referral({ status: 'signed_up', referrer_reward_amount: 15, referrer_reward_status: 'earned' }); // paid at conversion: no friend credit
    await referral({ status: 'pending', referrer_reward_amount: 25 });
    expect(await convertedReferralCost(trx) - before).toBeCloseTo(40 + 30 + 25 + friendDollars + 15, 2);
    // The two were found to be one person: both credits still count.
    await trx('customer_credit_ledger').where({ customer_id: friend }).update({ customer_id: member });
    expect(await convertedReferralCost(trx) - before).toBeCloseTo(40 + 30 + 25 + friendDollars + 15, 2);
    expect((await read('/referrals/stats')).programROI).toEqual(expect.any(Number));
  });

  test('PPC: only leads the ads paid for, and no return without spend', async () => {
    const before = await read('/ads/service-lines?period=7d');
    const beforeFunnel = await read('/ads/funnel?period=7d');
    const lead = (fields) => ({ lead_date: etDateString(), service_line: 'pest', specific_service: 'synthetic_kind', service_bucket: 'one_time_entry', funnel_stage: 'completed', completed_revenue: 200, gross_profit: 100, ...fields });
    await trx('ad_service_attribution').insert([
      lead({ lead_source: 'google_ads' }), lead({ lead_source: 'google_business' }), lead({ lead_source: 'referral' }),
      lead({ lead_source: 'google_ads', lead_date: etDateString(addETDays(new Date(), -7)) }),
      lead({ lead_source: 'google_ads', customer_id: await testCustomer() }),
    ]);
    const after = await read('/ads/service-lines?period=7d');
    expect(after.totalLeads - before.totalLeads).toBe(1);
    expect(after.bySpecificService.find((row) => /synthetic/i.test(row.service))).toMatchObject({ leads: 1, roas: null, cpa: null, margin: 50 });
    expect((await read('/ads/funnel?period=7d')).totalLeads - beforeFunnel.totalLeads).toBe(1);
  });

  test('Staff: today counts jobs as they finish and what the visits brought in, before clock-out', async () => {
    const [today, now] = [etDateString(), Date.now()];
    const [tech, helper] = [await add('technicians', { name: 'Sample Tech', active: true }), await add('technicians', { name: 'Sample Helper', active: true })];
    const id = await customer();
    // Three minutes ago, unless that was yesterday.
    const started = etDateString(new Date(now - 180000)) === today ? new Date(now - 180000) : new Date(now);
    const entry = (technicianId, fields) => ({ technician_id: technicianId, entry_type: 'job', status: 'completed', clock_in: started, duration_minutes: 30, ...fields });
    await trx('time_entries').insert([
      entry(tech), entry(tech, { status: 'voided' }), entry(tech, { status: 'active', duration_minutes: null, staff_write_generation: ACTIVE_WRITE_GENERATION }), entry(helper),
    ]);
    await visit(id, today, { technician_id: tech, revenue: 120 });
    const { todaySummaries } = await read('/staff');
    const of = (technicianId) => todaySummaries.find((row) => row.technician_id === technicianId);
    expect(of(tech)).toMatchObject({ job_count: 1, revenue_generated: 120, total_shift_minutes: 0 });
    expect(of(tech).total_job_minutes).toBeGreaterThanOrEqual(30);
    expect(of(tech).total_job_minutes).toBeLessThan(40);
    expect(of(helper)).toMatchObject({ job_count: 1, revenue_generated: 0 }); // the visit is the other person's
  });
});
