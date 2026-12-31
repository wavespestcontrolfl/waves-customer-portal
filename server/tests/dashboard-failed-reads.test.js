/**
 * A dashboard read that fails comes back as "no value" or as an error, never
 * as a zero the owner could act on ("$0 open", "0 lost", "no customers yet").
 */
let mockIsDown = () => false; // (table, 'one' | 'list') => boolean

jest.mock('../models/db', () => {
  const answer = (table, kind, value) => (mockIsDown(table, kind)
    ? Promise.reject(new Error(`${table} is down`))
    : Promise.resolve(value));
  const db = jest.fn((table) => {
    const chain = new Proxy({}, {
      get(_target, prop) {
        if (prop === 'first') return () => answer(table, 'one', {});
        if (prop === 'then') return (ok, failed) => answer(table, 'list', []).then(ok, failed);
        return () => chain;
      },
    });
    return chain;
  });
  db.raw = (sql) => sql;
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/admin-auth', () => {
  const pass = (_req, _res, next) => next();
  return { adminAuthenticate: pass, requireAdmin: pass, requireTechOrAdmin: pass };
});
jest.mock('../utils/route-cache', () => ({ cacheRoute: () => (_req, _res, next) => next() }));
const mockPlanCustomers = jest.fn((qb) => qb);
jest.mock('../services/mrr-breakdown', () => ({
  ...jest.requireActual('../services/mrr-breakdown'),
  whereRecurringPlanCustomer: (...args) => mockPlanCustomers(...args),
}));

const express = require('express');
const dashboard = require('../routes/admin-dashboard');
const billingHealth = require('../routes/admin-billing-health');

let server; let base;
beforeAll(async () => {
  const app = express();
  app.use('/dashboard', dashboard);
  app.use('/', billingHealth);
  app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => new Promise((resolve) => server.close(resolve)));
afterEach(() => { mockIsDown = () => false; mockPlanCustomers.mockImplementation((qb) => qb); });

async function get(path) {
  const res = await fetch(`${base}${path}`);
  return { status: res.status, body: await res.json() };
}

test('KPI tiles get no value for a read that failed', async () => {
  // The two visit totals are the reads the response cannot do without; every other read fails.
  mockIsDown = (table, kind) => !(kind === 'one' && ['scheduled_services', 'scheduled_services as ss', 'service_records'].includes(table));
  const kpis = await dashboard.computeCoreKpis('mtd');
  expect(kpis.ar).toEqual({ days: null, open: null, overdueCount: null });
  expect(kpis.billing).toMatchObject({
    collectionFailed: true, collectionRate: null, autopayPct: null, autopayCount: null, customerBase: null, staleDrafts: null,
  });
  expect(kpis.retention).toEqual({ pct: null, lost: null, of: null });
  expect(kpis.momentum).toBeNull();
  expect(kpis.sales).toMatchObject({ callToBooking: null, inboundCalls: null });
  expect(kpis.leaderboard).toBeNull();
});

test('Google reviews that cannot be read are not "0 reviews"', async () => {
  mockIsDown = (table) => table === 'google_reviews';
  const { status, body } = await get('/dashboard');
  expect(status).toBe(200);
  expect(body.kpis).toMatchObject({ googleReviewCount: null, googleReviewRating: null });
});

test('retention by cohort fails instead of answering that there is no customer history', async () => {
  mockIsDown = (table) => table === 'customers';
  expect((await get('/dashboard/retention-cohort')).status).toBe(500);
});

test('billing health fails instead of leaving the recurring-plan bar out', async () => {
  const healthy = await get('/billing-health');
  expect(healthy.status).toBe(200);
  expect(healthy.body.summary.recurring_plans).toEqual({ total: 0, autopay_chargeable: 0, uncovered: 0 });
  mockPlanCustomers.mockImplementation(() => { throw new Error('plan read failed'); });
  expect((await get('/billing-health')).status).toBe(500);
});
