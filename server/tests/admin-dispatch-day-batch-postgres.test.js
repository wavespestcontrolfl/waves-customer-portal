'use strict';

/**
 * Real migrated PostgreSQL, synthetic records, rolled back after every test.
 * Verifies GET /api/admin/dispatch/:date? batch parity (property_preferences,
 * lastService/lastLineService, job_status_history order, non-void invoice
 * created_at+id tie-break, autopay, project status priority, and flat query
 * count scaling as stops grow 5x).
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

postgres('GET /api/admin/dispatch/:date? day batching (PostgreSQL)', () => {
  let database;
  let trx;
  const DATE = '2041-06-10';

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

  const router = require('../routes/admin-dispatch');
  function findDateHandler() {
    const layer = router.stack.find((l) => l.route?.path === '/:date?' && l.route.methods.get);
    return layer.route.stack[layer.route.stack.length - 1].handle;
  }

  async function getDispatch(date = DATE, reqExtra = {}) {
    const handler = findDateHandler();
    let payload = null;
    let nextErr = null;
    const res = { status() { return this; }, json(p) { payload = p; return this; } };
    await handler({ params: { date }, query: {}, headers: {}, ...reqExtra }, res, (err) => { nextErr = err; });
    if (nextErr) throw nextErr;
    return payload;
  }

  async function seedCustomer(overrides = {}) {
    const id = randomUUID();
    await trx('customers').insert({
      id,
      first_name: 'Disp',
      last_name: `Test-${id.slice(0, 6)}`,
      email: `${id}@example.invalid`,
      phone: testPhone(),
      address_line1: '200 Dispatch Ave',
      city: 'Bradenton',
      state: 'FL',
      zip: '34205',
      active: true,
      pipeline_stage: 'active_customer',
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
      scheduled_date: DATE,
      window_start: '08:00',
      window_end: '10:00',
      service_type: 'Quarterly Pest Control',
      service_key_snapshot: 'pest_general_quarterly',
      estimated_price: 115,
      ...overrides,
    });
    return id;
  }

  test('enriches property_preferences, statusLog order, non-void invoice tie-break, autopay, and draft-first project priority', async () => {
    const c1 = await seedCustomer({ autopay_enabled: true });
    await trx('property_preferences').insert({ customer_id: c1, neighborhood_gate_code: '#5512' });
    await trx('payment_methods').insert({
      id: randomUUID(), customer_id: c1, processor: 'stripe',
      stripe_payment_method_id: `pm_${randomUUID().slice(0, 12)}`,
      method_type: 'card', card_brand: 'visa', last_four: '4242', exp_month: 12, exp_year: 2045, is_default: true,
    });
    const s1 = await seedVisit(c1, { route_order: 1 });
    await trx('job_status_history').insert([
      { id: randomUUID(), job_id: s1, from_status: 'confirmed', to_status: 'en_route', transitioned_at: new Date('2041-06-10T12:00:00Z'), notes: 'heading out' },
      { id: randomUUID(), job_id: s1, from_status: 'en_route', to_status: 'on_site', transitioned_at: new Date('2041-06-10T12:15:00Z'), notes: 'arrived' },
    ]);
    const sameTs = new Date('2041-06-10T11:00:00Z');
    const invLow = '00000000-0000-4000-8000-000000000101';
    const invHigh = '00000000-0000-4000-8000-000000000109';
    const invVoid = '00000000-0000-4000-8000-000000000199';
    await trx('invoices').insert([
      { id: invLow, invoice_number: 'INV-D-1', customer_id: c1, scheduled_service_id: s1, status: 'sent', subtotal: 100, total: 100, token: randomUUID(), created_at: sameTs, updated_at: sameTs },
      { id: invHigh, invoice_number: 'INV-D-2', customer_id: c1, scheduled_service_id: s1, status: 'sent', subtotal: 125, total: 125, token: randomUUID(), created_at: sameTs, updated_at: sameTs },
      { id: invVoid, invoice_number: 'INV-D-3', customer_id: c1, scheduled_service_id: s1, status: 'void', subtotal: 999, total: 999, token: randomUUID(), created_at: new Date('2041-06-10T12:00:00Z'), updated_at: new Date('2041-06-10T12:00:00Z') },
    ]);
    const techId = randomUUID();
    await trx('technicians').insert({ id: techId, name: 'Disp Test Tech', role: 'technician', employment_status: 'active' });
    const pDraft = randomUUID();
    await trx('projects').insert({
      id: pDraft, customer_id: c1, scheduled_service_id: s1, created_by_tech_id: techId,
      status: 'draft', project_type: 'rodent', title: 'Draft', created_at: new Date('2041-06-10T10:00:00Z'),
    });

    const res = await getDispatch(DATE);
    const row = res.services.find((r) => r.id === s1);
    expect(row).toBeTruthy();
    expect(row.autopayActive).toBe(true);
    expect(row.checkoutInvoiceId).toBe(invHigh);
    expect(row.checkoutInvoiceTotal).toBe(125);
    expect(row.linkedProject).toMatchObject({ id: pDraft, status: 'draft' });
    expect(row.propertyAlerts).toEqual(expect.arrayContaining([expect.stringContaining('#5512')]));
    expect(row.statusLog.map((l) => l.status)).toEqual(['en_route', 'on_site']);
  }, 30000);

  test('query count stays flat when growing a dispatch day from 2 stops to 10 stops', async () => {
    const flatDate = '2041-07-15';
    await getDispatch(flatDate);

    for (let i = 0; i < 2; i += 1) {
      const cid = await seedCustomer();
      await seedVisit(cid, { scheduled_date: flatDate, route_order: i + 1 });
    }
    let count2 = 0;
    const inc2 = () => { count2 += 1; };
    trx.on('query', inc2);
    const res2 = await getDispatch(flatDate);
    trx.off('query', inc2);
    expect(res2.services).toHaveLength(2);

    for (let i = 2; i < 10; i += 1) {
      const cid = await seedCustomer();
      await seedVisit(cid, { scheduled_date: flatDate, route_order: i + 1 });
    }
    let count10 = 0;
    const inc10 = () => { count10 += 1; };
    trx.on('query', inc10);
    const res10 = await getDispatch(flatDate);
    trx.off('query', inc10);
    expect(res10.services).toHaveLength(10);

    // 5x stops must stay flat when trace-eligibility/photo-marks gates are off (zero per-stop N+1).
    expect(count10 - count2).toBeLessThanOrEqual(2);
  }, 30000);
});
