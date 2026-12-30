'use strict';

/**
 * Real migrated PostgreSQL, synthetic records, rolled back after every test.
 * Verifies batch monthly-dues evidence loading against single-customer
 * monthlyDuesCollected() across every payment/invoice/payer/timezone edge case,
 * fail-closed unloaded-month/customer guards, flat 2-query scaling, and
 * month-straddling GET /api/admin/schedule/week + GET /api/admin/schedule parity.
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
  getHourlyRainOutlook: jest.fn(async () => null),
}));

const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
const { randomUUID } = require('node:crypto');
const { testPhone } = require('./helpers/test-phone');
const {
  MEMBERSHIP_DUES_LINE_KEY,
  monthlyDuesCollected,
  loadBatchMonthlyDuesEvidence,
} = require('../services/billing-lane');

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

postgres('Batch monthly dues evidence parity and scaling (PostgreSQL)', () => {
  let database;
  let trx;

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

  async function callSchedule(path, query) {
    const handler = findGetHandler(path);
    let payload = null;
    let nextErr = null;
    const res = { status() { return this; }, json(p) { payload = p; return this; } };
    await handler({ query, params: {}, headers: {} }, res, (err) => { nextErr = err; });
    if (nextErr) throw nextErr;
    return payload;
  }

  async function seedCustomer(overrides = {}) {
    const id = randomUUID();
    await trx('customers').insert({
      id,
      first_name: 'Dues',
      last_name: `Batch-${id.slice(0, 6)}`,
      email: `${id}@example.invalid`,
      phone: testPhone(),
      address_line1: '200 Dues Way',
      city: 'Sarasota',
      state: 'FL',
      zip: '34236',
      active: true,
      pipeline_stage: 'active_customer',
      billing_mode: 'monthly_membership',
      waveguard_tier: 'Gold',
      monthly_rate: 79,
      autopay_enabled: false,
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
      scheduled_date: '2041-06-30',
      window_start: '08:00',
      window_end: '10:00',
      service_type: 'Quarterly Pest Control',
      service_key_snapshot: 'pest_general_quarterly',
      is_recurring: true,
      recurring_pattern: 'quarterly',
      estimated_price: 115,
      ...overrides,
    });
    return id;
  }

  async function seedPayment(customerId, overrides = {}) {
    const { metadata = null, ...rest } = overrides;
    await trx('payments').insert({
      customer_id: customerId,
      amount: 79,
      status: 'paid',
      payment_date: '2041-06-15',
      description: 'Monthly membership',
      metadata: metadata == null ? null : JSON.stringify(metadata),
      ...rest,
    });
  }

  async function seedInvoice(customerId, overrides = {}) {
    const id = overrides.id || randomUUID();
    const { line_items: lineItems = [], ...rest } = overrides;
    await trx('invoices').insert({
      id,
      invoice_number: `INV-DUES-${id.slice(0, 8)}`,
      customer_id: customerId,
      status: 'sent',
      subtotal: 79,
      total: 79,
      token: randomUUID(),
      line_items: JSON.stringify(lineItems),
      ...rest,
    });
    return id;
  }

  test('matches monthlyDuesCollected() across payment statuses, legacy fallback, billed_month override, invoice statuses, payer_id, excludeScheduledServiceId, and EDT/EST boundaries', async () => {
    const [{ id: payerId }] = await trx('payers').insert({
      display_name: `Dues Payer ${randomUUID().slice(0, 6)}`,
      active: true,
    }).returning('id');

    const cPaidBilled = await seedCustomer();
    await seedPayment(cPaidBilled, { status: 'paid', payment_date: '2041-07-02', description: 'WaveGuard Monthly', metadata: { billed_month: '2041-06' } });

    const cProcessing = await seedCustomer();
    await seedPayment(cProcessing, { status: 'processing', payment_date: '2041-06-10', metadata: { billed_month: '2041-06' } });

    const cFailed = await seedCustomer();
    for (const status of ['failed', 'refunded', 'canceled']) {
      await seedPayment(cFailed, { status, payment_date: '2041-06-10', metadata: { billed_month: '2041-06' } });
    }

    const cLegacyNull = await seedCustomer();
    await seedPayment(cLegacyNull, { status: 'paid', payment_date: '2041-06-12', description: 'WaveGuard Monthly — June', metadata: null });

    const cLegacyEmptyObj = await seedCustomer();
    await seedPayment(cLegacyEmptyObj, { status: 'paid', payment_date: '2041-06-12', description: 'WaveGuard Monthly', metadata: {} });

    const cLegacyEmptyBilled = await seedCustomer();
    await seedPayment(cLegacyEmptyBilled, { status: 'paid', payment_date: '2041-06-12', description: 'WaveGuard Monthly', metadata: { billed_month: '' } });

    const cLegacyWrongCase = await seedCustomer();
    await seedPayment(cLegacyWrongCase, { status: 'paid', payment_date: '2041-06-12', description: 'waveguard monthly', metadata: null });

    // Double-encoded JSONB string metadata: PostgreSQL metadata->>'billed_month' is NULL,
    // so only legacy payment_date + WaveGuard Monthly description matches (must not trust inner JSON string).
    const cDoubleEncoded = await seedCustomer();
    await trx('payments').insert({
      customer_id: cDoubleEncoded,
      amount: 79,
      status: 'paid',
      payment_date: '2041-06-15',
      description: 'WaveGuard Monthly',
      metadata: JSON.stringify(JSON.stringify({ billed_month: '2041-07' })),
    });

    const cOpenInv = await seedCustomer();
    const visitA = await seedVisit(cOpenInv, { scheduled_date: '2041-06-20' });
    const visitB = await seedVisit(cOpenInv, { scheduled_date: '2041-06-25' });
    await seedInvoice(cOpenInv, {
      status: 'sent',
      scheduled_service_id: visitA,
      line_items: [{ description: 'June dues', [MEMBERSHIP_DUES_LINE_KEY]: '2041-06' }],
    });

    const cNullVisitInv = await seedCustomer();
    const visitNullCheck = await seedVisit(cNullVisitInv, { scheduled_date: '2041-06-20' });
    await seedInvoice(cNullVisitInv, {
      status: 'paid',
      scheduled_service_id: null,
      line_items: [{ description: 'Standalone dues', [MEMBERSHIP_DUES_LINE_KEY]: '2041-06' }],
    });

    const cVoidInv = await seedCustomer();
    for (const status of ['void', 'refunded', 'canceled']) {
      await seedInvoice(cVoidInv, {
        status,
        line_items: [{ description: 'Dead dues', [MEMBERSHIP_DUES_LINE_KEY]: '2041-06' }],
      });
    }

    const cPayerInv = await seedCustomer();
    await seedInvoice(cPayerInv, {
      status: 'paid',
      payer_id: payerId,
      line_items: [{ description: 'Third-party payer dues', [MEMBERSHIP_DUES_LINE_KEY]: '2041-06' }],
    });

    const cTzBoundary = await seedCustomer();
    await seedInvoice(cTzBoundary, {
      status: 'paid',
      line_items: [{ description: 'Sep dues', [MEMBERSHIP_DUES_LINE_KEY]: '2041-09' }],
    });
    await seedInvoice(cTzBoundary, {
      status: 'paid',
      line_items: [{ description: 'Nov dues', [MEMBERSHIP_DUES_LINE_KEY]: '2041-11' }],
    });

    const allCustomerIds = [
      cPaidBilled, cProcessing, cFailed, cLegacyNull, cLegacyEmptyObj,
      cLegacyEmptyBilled, cLegacyWrongCase, cDoubleEncoded, cOpenInv, cNullVisitInv,
      cVoidInv, cPayerInv, cTzBoundary,
    ];
    const batch = await loadBatchMonthlyDuesEvidence(
      trx,
      allCustomerIds,
      ['2041-06', '2041-07', '2041-09', '2041-10', '2041-11', '2041-12'],
    );

    const june = new Date('2041-06-15T12:00:00Z');
    const july = new Date('2041-07-15T12:00:00Z');
    const checks = [
      [cPaidBilled, june, {}, true],
      [cPaidBilled, july, {}, false], // billed_month='2041-06' MUST NOT fall back to payment_date '2041-07-02'
      [cProcessing, june, { openInvoiceCovers: false }, true],
      [cFailed, june, {}, false],
      [cLegacyNull, june, {}, true],
      [cLegacyNull, july, {}, false],
      [cLegacyEmptyObj, june, {}, true],
      [cLegacyEmptyBilled, june, {}, false],
      [cLegacyWrongCase, june, {}, false],
      [cDoubleEncoded, june, {}, true],
      [cDoubleEncoded, july, {}, false],
      [cOpenInv, june, { openInvoiceCovers: true }, true],
      [cOpenInv, june, { openInvoiceCovers: false }, false],
      [cOpenInv, june, { excludeScheduledServiceId: visitA }, false],
      [cOpenInv, june, { excludeScheduledServiceId: visitB }, true],
      [cNullVisitInv, june, { excludeScheduledServiceId: visitNullCheck }, true],
      [cNullVisitInv, june, { openInvoiceCovers: false }, true],
      [cVoidInv, june, {}, false],
      [cVoidInv, june, { openInvoiceCovers: false }, false],
      [cPayerInv, june, {}, false],
      [cPayerInv, june, { openInvoiceCovers: false }, false],
      // EDT boundary: 03:30Z on Oct 1 is still Sep 30 11:30 PM EDT -> 2041-09
      [cTzBoundary, new Date('2041-10-01T03:30:00Z'), {}, true],
      [cTzBoundary, new Date('2041-10-01T04:30:00Z'), {}, false],
      // EST boundary: 04:30Z on Dec 1 is still Nov 30 11:30 PM EST -> 2041-11
      [cTzBoundary, new Date('2041-12-01T04:30:00Z'), {}, true],
      [cTzBoundary, new Date('2041-12-01T05:30:00Z'), {}, false],
    ];

    for (const [cid, now, opts, expected] of checks) {
      const single = await monthlyDuesCollected(trx, cid, now, opts);
      const batched = batch.resolve(cid, now, opts);
      expect(single).toBe(expected);
      expect(batched).toBe(single);
    }

    // Fail-closed guards: unloaded month or unloaded customer must throw rather than return false.
    expect(() => batch.resolve(cPaidBilled, new Date('2041-08-15T12:00:00Z'))).toThrow(/did not load month 2041-08/);
    expect(() => batch.resolve(randomUUID(), june)).toThrow(/did not load customer/);
  }, 30000);

  test('loadBatchMonthlyDuesEvidence runs exactly 2 queries for 10 customers across 2 months and 0 queries when empty', async () => {
    let emptyQueries = 0;
    const onEmpty = () => { emptyQueries += 1; };
    trx.on('query', onEmpty);
    await loadBatchMonthlyDuesEvidence(trx, [], ['2041-06', '2041-07']);
    trx.off('query', onEmpty);
    expect(emptyQueries).toBe(0);

    const customerIds = [];
    for (let i = 0; i < 10; i += 1) {
      const cid = await seedCustomer();
      customerIds.push(cid);
      if (i % 2 === 0) await seedPayment(cid, { metadata: { billed_month: '2041-06' } });
    }
    let batchQueries = 0;
    const onBatch = () => { batchQueries += 1; };
    trx.on('query', onBatch);
    const batch = await loadBatchMonthlyDuesEvidence(trx, customerIds, ['2041-06', '2041-07']);
    trx.off('query', onBatch);

    expect(batchQueries).toBe(2);
    expect(batch.resolve(customerIds[0], new Date('2041-06-15T12:00:00Z'))).toBe(true);
    expect(batch.resolve(customerIds[1], new Date('2041-06-15T12:00:00Z'))).toBe(false);

    // Partial failure parity: when the invoices read fails, customers with confirmed payments
    // still resolve true while customers without payments throw the invoice error (matching monthlyDuesCollected).
    const partialDb = (table) => {
      if (table === 'invoices') {
        const fail = {
          whereIn: () => fail, where: () => fail, whereRaw: () => fail,
          select: async () => { throw new Error('invoices unavailable'); },
        };
        return fail;
      }
      return trx(table);
    };
    partialDb.raw = (...args) => trx.raw(...args);
    partialDb.isTransaction = true;
    const partialBatch = await loadBatchMonthlyDuesEvidence(partialDb, [customerIds[0], customerIds[1]], ['2041-06']);
    expect(partialBatch.resolve(customerIds[0], new Date('2041-06-15T12:00:00Z'))).toBe(true);
    expect(() => partialBatch.resolve(customerIds[1], new Date('2041-06-15T12:00:00Z'))).toThrow(/invoices unavailable/);
  });

  test('GET /api/admin/schedule/week keeps query count flat for monthly-membership customers across month-end straddle', async () => {
    // Warm one-time schema caches before measuring.
    await callSchedule('/week', { start: '2041-06-30' });

    const seedMemberStop = async (dateStr, paidJune) => {
      const cid = await seedCustomer({ autopay_enabled: false });
      if (paidJune) await seedPayment(cid, { metadata: { billed_month: '2041-06' } });
      await seedVisit(cid, { scheduled_date: dateStr });
      return cid;
    };

    const straddleCustomer = await seedCustomer({ autopay_enabled: false });
    await seedPayment(straddleCustomer, { metadata: { billed_month: '2041-06' } });
    const juneVisit = await seedVisit(straddleCustomer, { scheduled_date: '2041-06-30' });
    const julyVisit = await seedVisit(straddleCustomer, { scheduled_date: '2041-07-02' });

    let count2 = 0;
    const inc2 = () => { count2 += 1; };
    trx.on('query', inc2);
    const res2 = await callSchedule('/week', { start: '2041-06-30' });
    trx.off('query', inc2);

    const juneStop = res2.days.find((d) => d.date === '2041-06-30').services.find((s) => s.id === juneVisit);
    const julyStop = res2.days.find((d) => d.date === '2041-07-02').services.find((s) => s.id === julyVisit);
    expect(juneStop.billingLane.mode).toBe('monthly_membership');
    expect(julyStop.billingLane.mode).toBe('monthly_membership');
    // June visit has June dues paid (covered_membership -> $0 on completion); July visit has NO July dues -> bills monthly dues.
    expect(juneStop.billingLane.prediction.kind).toBe('covered_membership');
    expect(julyStop.billingLane.prediction.kind).not.toBe('covered_membership');

    // Day view parity on both sides of the month-end straddle.
    const juneDay = await callSchedule('/', { date: '2041-06-30' });
    const julyDay = await callSchedule('/', { date: '2041-07-02' });
    expect(juneDay.services.find((s) => s.id === juneVisit).billingLane.prediction.kind).toBe('covered_membership');
    expect(julyDay.services.find((s) => s.id === julyVisit).billingLane.prediction.kind).not.toBe('covered_membership');

    for (let i = 0; i < 6; i += 1) {
      await seedMemberStop(i % 2 === 0 ? '2041-07-01' : '2041-07-03', i % 2 === 0);
    }

    let count8 = 0;
    const inc8 = () => { count8 += 1; };
    trx.on('query', inc8);
    const res8 = await callSchedule('/week', { start: '2041-06-30' });
    trx.off('query', inc8);
    expect(res8.days.reduce((sum, d) => sum + d.count, 0)).toBe(8);
    // Flat scaling: +6 monthly-membership stops must NOT add per-stop monthlyDuesCollected queries.
    expect(count8 - count2).toBeLessThanOrEqual(2);
  }, 30000);
});
