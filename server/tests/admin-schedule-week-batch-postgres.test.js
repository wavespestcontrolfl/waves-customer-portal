'use strict';

/**
 * Real migrated PostgreSQL, synthetic records, rolled back after every test.
 * Verifies GET /api/admin/schedule/week batching parity (7-day range bucketing,
 * empty weeks/days, deterministic route_order & invoice created_at tie-breaks,
 * prepaid-applied, autopay, open-balance, no leaked helper columns) and flat
 * query-count scaling as stops grow 5x.
 */
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  db.transaction = (...args) => db.connection.transaction(...args);
  Object.defineProperty(db, 'schema', { get: () => db.connection.schema });
  Object.defineProperty(db, 'fn', { get: () => db.connection.fn });
  return db;
});
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (_req, _res, next) => next(),
  requireAdmin: (_req, _res, next) => next(),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/weather-forecast', () => ({
  ...jest.requireActual('../services/weather-forecast'),
  getDailyRainOutlookBounded: jest.fn(async () => null),
}));

const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
const { randomUUID } = require('node:crypto');
const { testPhone } = require('./helpers/test-phone');

function parseDisposableConnection(connectionString) {
  const url = new URL(connectionString);
  for (const key of ['host', 'hostaddr', 'dbname', 'service']) {
    if (url.searchParams.has(key)) throw new Error(`Refusing DATABASE_URL with ${key} query override`);
  }
  const localCI = ['localhost', '127.0.0.1'].includes(url.hostname) && url.pathname === '/waves_test';
  const ownedQA = ['localhost', '127.0.0.1'].includes(url.hostname)
    && process.env.WAVES_LOCAL_DEV === '1'
    && url.pathname === `/waves_qa_${String(process.env.WAVES_WORKTREE_ID || '').replaceAll('-', '')}`;
  if (!localCI && !ownedQA) throw new Error('Use disposable localhost /waves_test or worktree private QA database');
  return {
    host: url.hostname,
    port: Number(url.port || 5432),
    user: url.username ? decodeURIComponent(url.username) : undefined,
    password: url.password ? decodeURIComponent(url.password) : undefined,
    database: url.pathname.slice(1),
  };
}

postgres('GET /api/admin/schedule/week week-wide batching (PostgreSQL)', () => {
  let database;
  let trx;
  const WEEK_START = '2041-04-01'; // Mon Apr 1 -> Sun Apr 7, 2041 (isolated future week)

  beforeAll(() => {
    const conn = parseDisposableConnection(process.env.DATABASE_URL);
    database = require('knex')({ client: 'pg', connection: conn, pool: { min: 0, max: 2 } });
    require('../models/db').connection = database;
  });

  beforeEach(async () => {
    trx = await database.transaction();
    require('../models/db').connection = trx;
  });

  afterEach(async () => {
    if (trx) await trx.rollback();
    trx = null;
  });

  afterAll(async () => {
    await database?.destroy();
  });

  const router = require('../routes/admin-schedule');
  function findGetHandler(path) {
    const layer = router.stack.find((l) => l.route?.path === path && l.route.methods.get);
    return layer.route.stack[layer.route.stack.length - 1].handle;
  }

  async function getWeek(start = WEEK_START, reqExtra = {}) {
    const handler = findGetHandler('/week');
    let payload = null;
    let nextErr = null;
    const res = { status() { return this; }, json(p) { payload = p; return this; } };
    await handler({ query: { start }, params: {}, headers: {}, ...reqExtra }, res, (err) => { nextErr = err; });
    if (nextErr) throw nextErr;
    return payload;
  }

  async function seedCustomer(overrides = {}) {
    const id = randomUUID();
    await trx('customers').insert({
      id,
      first_name: 'Week',
      last_name: `Test-${id.slice(0, 6)}`,
      email: `${id}@example.invalid`,
      phone: testPhone(),
      address_line1: '100 Week St',
      city: 'Sarasota',
      state: 'FL',
      zip: '34236',
      active: true,
      pipeline_stage: 'active_customer',
      billing_mode: 'per_application',
      ...overrides,
    });
    return id;
  }

  async function seedVisit(customerId, overrides = {}) {
    const id = overrides.id || randomUUID();
    await trx('scheduled_services').insert({
      id,
      customer_id: customerId,
      status: 'confirmed',
      scheduled_date: WEEK_START,
      window_start: '08:00',
      window_end: '10:00',
      service_type: 'Quarterly Pest Control',
      service_key_snapshot: 'pest_general_quarterly',
      estimated_price: 115,
      ...overrides,
    });
    return id;
  }

  test('buckets multi-day visits with empty middle day, deterministic route_order & invoice created_at tie-breaks, autopay, and zero leaked helper fields', async () => {
    const c1 = await seedCustomer({ autopay_enabled: true });
    await trx('payment_methods').insert({
      id: randomUUID(), customer_id: c1, processor: 'stripe',
      stripe_payment_method_id: `pm_${randomUUID().slice(0, 12)}`,
      method_type: 'card', card_brand: 'visa', last_four: '4242', exp_month: 12, exp_year: 2045, is_default: true,
    });

    // Tied route_order on Day 1: lower UUID sorts first deterministically.
    const idLow = '00000000-0000-4000-8000-000000000001';
    const idHigh = '00000000-0000-4000-8000-000000000002';
    await seedVisit(c1, { id: idHigh, scheduled_date: '2041-04-01', route_order: 2 });
    await seedVisit(c1, { id: idLow, scheduled_date: '2041-04-01', route_order: 2 });

    // Day 2 ('2041-04-02') deliberately empty; Day 3 has tied invoice created_at (higher UUID wins).
    const c2 = await seedCustomer();
    const v3 = await seedVisit(c2, { scheduled_date: '2041-04-03', route_order: 1, prepaid_amount: 115 });
    const sameTs = new Date('2041-04-01T15:00:00Z');
    const invLow = '00000000-0000-4000-8000-000000000011';
    const invHigh = '00000000-0000-4000-8000-000000000019';
    await trx('invoices').insert([
      { id: invLow, invoice_number: `INV-WK-${invLow.slice(-4)}`, customer_id: c2, scheduled_service_id: v3, status: 'sent', subtotal: 115, total: 115, token: randomUUID(), created_at: sameTs, updated_at: sameTs },
      { id: invHigh, invoice_number: `INV-WK-${invHigh.slice(-4)}`, customer_id: c2, scheduled_service_id: v3, status: 'sent', subtotal: 140, total: 140, token: randomUUID(), created_at: sameTs, updated_at: sameTs },
    ]);

    const res = await getWeek(WEEK_START);
    expect(res.days).toHaveLength(7);
    const day1 = res.days.find((d) => d.date === '2041-04-01');
    const day2 = res.days.find((d) => d.date === '2041-04-02');
    const day3 = res.days.find((d) => d.date === '2041-04-03');

    expect(day1.services.map((s) => s.id)).toEqual([idLow, idHigh]);
    expect(day1.services[0].autopayActive).toBe(true);
    expect(day1.services[0]).not.toHaveProperty('scheduled_date_ymd');
    expect(day2.services).toEqual([]);
    expect(day2.count).toBe(0);
    expect(day3.services).toHaveLength(1);
    expect(day3.services[0].checkoutInvoiceId).toBe(invHigh);
    expect([day1.services[0].noCardOnFile, day3.services[0].noCardOnFile]).toEqual([false, true]); // prepaid, no card saved
    expect(day3.services[0].billingLane.openInvoiceCount).toBeGreaterThanOrEqual(1);
  }, 30000);

  test('empty week runs minimal queries and returns 7 empty days', async () => {
    let queries = 0;
    const onQuery = () => { queries += 1; };
    trx.on('query', onQuery);
    try {
      const res = await getWeek('2042-08-04');
      expect(res.days).toHaveLength(7);
      expect(res.days.every((d) => d.count === 0 && d.services.length === 0)).toBe(true);
      expect(queries).toBeLessThanOrEqual(12);
    } finally {
      trx.off('query', onQuery);
    }
  });

  test('query count stays flat when growing a week from 2 stops to 10 stops across 4 days', async () => {
    // Warm one-time schema/column caches before measuring.
    await getWeek('2041-05-06');

    const dates = ['2041-05-06', '2041-05-07', '2041-05-08', '2041-05-09'];
    for (let i = 0; i < 2; i += 1) {
      const cid = await seedCustomer();
      await seedVisit(cid, { scheduled_date: dates[i % dates.length], route_order: i + 1 });
    }
    let count2 = 0;
    const inc2 = () => { count2 += 1; };
    trx.on('query', inc2);
    const res2 = await getWeek('2041-05-06');
    trx.off('query', inc2);
    expect(res2.days.reduce((sum, d) => sum + d.count, 0)).toBe(2);

    for (let i = 2; i < 10; i += 1) {
      const cid = await seedCustomer();
      await seedVisit(cid, { scheduled_date: dates[i % dates.length], route_order: i + 1 });
    }
    let count10 = 0;
    const inc10 = () => { count10 += 1; };
    trx.on('query', inc10);
    const res10 = await getWeek('2041-05-06');
    trx.off('query', inc10);
    expect(res10.days.reduce((sum, d) => sum + d.count, 0)).toBe(10);

    // Flat scaling: 5x more stops must not add N+1 queries (allow <= 2 jitter for optional lookups).
    expect(count10 - count2).toBeLessThanOrEqual(2);
  });
});
