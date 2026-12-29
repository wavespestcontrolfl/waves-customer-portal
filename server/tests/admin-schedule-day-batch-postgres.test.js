/**
 * Real migrated PostgreSQL, synthetic records, rolled back after every test.
 *
 * Step 3 PR 1 (schedule day-view N+1 batching): verifies exact parity between
 * the batched loaders and single-row authorities, fail-safe wallet/autopay
 * parity, technician scoping, and O(1) query-count scaling as
 * stop count grows from 2 to 6.
 */
const queryHits = { tables: {}, raw: [] };

jest.mock('../models/db', () => {
  const db = (...args) => {
    const tbl = typeof args[0] === 'string' ? args[0].split(/\s+/)[0] : String(args[0]);
    queryHits.tables[tbl] = (queryHits.tables[tbl] || 0) + 1;
    return db.connection(...args);
  };
  db.raw = (...args) => {
    queryHits.raw.push(String(args[0] || ''));
    return db.connection.raw(...args);
  };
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

let weatherFetch;
beforeEach(() => {
  weatherFetch = jest.spyOn(global, 'fetch').mockResolvedValue({
    ok: true,
    json: async () => ({ current: { temperature_2m: 75, wind_speed_10m: 5, precipitation_probability: 0 } }),
  });
});
afterEach(() => { weatherFetch?.mockRestore(); });

const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
const { randomUUID } = require('node:crypto');

const { loadLastServices, loadBatchLastServices } = require('../utils/last-line-service');
const { isNewCustomer, loadBatchHasCompletedVisit, safeDate } = require('../utils/service-normalizer');
const {
  customerOnAutopay, customerOnAutopayFromMethods, loadBatchStripePaymentMethods,
} = require('../services/autopay-eligibility');
const {
  openInvoiceFacts, zeroOpenInvoiceFacts, loadOpenSelfPayCandidateCustomerIds,
} = require('../services/visit-context/balance');

function resetQueryHits() {
  queryHits.tables = {};
  queryHits.raw = [];
}

postgres('schedule day-view N+1 batching parity and query scaling (PostgreSQL)', () => {
  let database;
  let trx;
  let techId;
  const DATE = '2040-03-15';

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
    techId = randomUUID();
    await trx('technicians').insert({
      id: techId, name: 'Fixture Batch Tech', active: true,
      employment_status: 'active', field_dispatchable: true,
    });
  });

  afterEach(async () => { if (trx) await trx.rollback(); });
  afterAll(async () => { await database?.destroy(); });

  const router = require('../routes/admin-schedule');

  async function invokeDay({ techRole = 'admin', technicianId = null } = {}) {
    const layer = router.stack.find((l) => l.route?.path === '/' && l.route.methods.get);
    const handler = layer.route.stack[layer.route.stack.length - 1].handle;
    const req = { query: { date: DATE }, params: {}, headers: {}, techRole, technicianId };
    let payload = null;
    const res = { status() { return this; }, json(p) { payload = p; return this; } };
    let nextErr = null;
    await handler(req, res, (err) => { nextErr = err; });
    if (nextErr) throw nextErr;
    return payload;
  }

  async function insertCustomer(patch = {}) {
    const id = randomUUID();
    const [row] = await trx('customers').insert({
      id,
      first_name: 'Synthetic',
      last_name: `Batch-${id.slice(0, 6)}`,
      email: `${id}@example.invalid`,
      phone: `fix-${id.slice(0, 8)}`,
      address_line1: '100 Batch Way',
      city: 'Sarasota',
      state: 'FL',
      zip: '34236',
      active: true,
      pipeline_stage: 'active_customer',
      monthly_rate: 95,
      lead_score: 65,
      ...patch,
    }).returning('*');
    return row;
  }

  async function insertStop(customerId, patch = {}) {
    const id = randomUUID();
    const [row] = await trx('scheduled_services').insert({
      id,
      customer_id: customerId,
      technician_id: techId,
      service_type: 'Quarterly Pest Control',
      service_key_snapshot: 'pest_general_quarterly',
      status: 'confirmed',
      scheduled_date: DATE,
      window_start: '08:00',
      window_end: '10:00',
      estimated_price: 125,
      ...patch,
    }).returning('*');
    return row;
  }

  async function seedFiveCustomers() {
    // cust1: 2 stops (Pest + Lawn), history on both lines, non-default card pointer,
    // open self-pay invoice ($125), checkout invoice with prepaid applied.
    const c1 = await insertCustomer({ autopay_enabled: true, ach_status: 'active' });
    const pm1Pointer = randomUUID();
    await trx('payment_methods').insert([
      {
        id: randomUUID(), customer_id: c1.id, processor: 'stripe',
        method_type: 'card', stripe_payment_method_id: `pm_exp_${c1.id.slice(0, 6)}`,
        is_default: true, autopay_enabled: true, exp_month: 1, exp_year: 2020,
      },
      {
        id: pm1Pointer, customer_id: c1.id, processor: 'stripe',
        method_type: 'card', stripe_payment_method_id: `pm_ptr_${c1.id.slice(0, 6)}`,
        is_default: false, autopay_enabled: true, exp_month: 12, exp_year: 2045,
      },
    ]);
    await trx('customers').where({ id: c1.id }).update({ autopay_payment_method_id: pm1Pointer });
    c1.autopay_payment_method_id = pm1Pointer;

    await trx('service_records').insert([
      {
        id: randomUUID(), customer_id: c1.id, service_type: 'Lawn Fertilization',
        service_line: 'lawn', status: 'completed', service_date: '2040-03-01',
        technician_notes: 'Fert applied',
      },
      {
        id: randomUUID(), customer_id: c1.id, service_type: 'Quarterly Pest Control',
        service_line: null, status: 'completed', service_date: '2040-02-15',
        technician_notes: 'Perimeter treated',
      },
    ]);

    const s1Pest = await insertStop(c1.id, {
      service_type: 'Quarterly Pest Control',
      prepaid_amount: 50,
      prepaid_method: 'check',
    });
    const s1Lawn = await insertStop(c1.id, {
      service_type: 'Lawn Fertilization',
      service_key_snapshot: 'lawn_care',
      window_start: '10:00',
      window_end: '12:00',
    });

    const inv1Open = randomUUID();
    await trx('invoices').insert({
      id: inv1Open, customer_id: c1.id, invoice_number: `INV-OPEN-${c1.id.slice(0, 6)}`,
      token: randomUUID(),
      status: 'sent', subtotal: 125, total: 125, amount_paid: 0, credit_applied: 0,
      due_date: '2040-03-01',
    });
    const inv1Checkout = randomUUID();
    await trx('invoices').insert({
      id: inv1Checkout, customer_id: c1.id, scheduled_service_id: s1Pest.id,
      invoice_number: `INV-CHK1-${c1.id.slice(0, 6)}`,
      token: randomUUID(),
      status: 'draft', subtotal: 125, total: 75, amount_paid: 0, credit_applied: 0,
    });
    await trx('payments').insert({
      id: randomUUID(), customer_id: c1.id, amount: 50, status: 'paid',
      payment_date: DATE,
      description: 'Synthetic prepaid check',
      metadata: JSON.stringify({
        source: 'scheduled_service_prepaid',
        invoice_id: inv1Checkout,
        scheduled_service_id: s1Pest.id,
      }),
    });

    // cust2: genuinely new per-visit customer, expired card only, prepaid NOT applied yet.
    const c2 = await insertCustomer({ autopay_enabled: false, monthly_rate: 0, billing_mode: 'per_visit' });
    await trx('payment_methods').insert({
      id: randomUUID(), customer_id: c2.id, processor: 'stripe',
      method_type: 'card', stripe_payment_method_id: `pm_exp2_${c2.id.slice(0, 6)}`,
      is_default: true, autopay_enabled: true, exp_month: 1, exp_year: 2021,
    });
    const s2 = await insertStop(c2.id, {
      prepaid_amount: 40, prepaid_method: 'cash', estimated_price: 140,
    });
    await trx('invoices').insert({
      id: randomUUID(), customer_id: c2.id, scheduled_service_id: s2.id,
      invoice_number: `INV-CHK2-${c2.id.slice(0, 6)}`,
      token: randomUUID(),
      status: 'sent', subtotal: 140, total: 140, amount_paid: 0, credit_applied: 0,
    });

    // cust3: completed visit with NO service_records row, suspended ACH pointer + valid fallback card.
    const c3 = await insertCustomer({ autopay_enabled: true, ach_status: 'suspended' });
    const pm3Bank = randomUUID();
    await trx('payment_methods').insert([
      {
        id: pm3Bank, customer_id: c3.id, processor: 'stripe',
        method_type: 'us_bank_account', stripe_payment_method_id: `pm_b3_${c3.id.slice(0, 6)}`,
        is_default: true, autopay_enabled: true, ach_status: 'verified',
      },
      {
        id: randomUUID(), customer_id: c3.id, processor: 'stripe',
        method_type: 'card', stripe_payment_method_id: `pm_c3_${c3.id.slice(0, 6)}`,
        is_default: true, autopay_enabled: true, exp_month: 12, exp_year: 2045,
      },
    ]);
    await trx('customers').where({ id: c3.id }).update({ autopay_payment_method_id: pm3Bank });
    c3.autopay_payment_method_id = pm3Bank;
    await trx('scheduled_services').insert({
      id: randomUUID(), customer_id: c3.id, technician_id: techId,
      service_type: 'Quarterly Pest Control', status: 'completed', scheduled_date: '2040-01-10',
    });
    const s3 = await insertStop(c3.id);

    // cust4: per-visit customer with suspended ACH bank ONLY (no fallback card -> off autopay + noPaymentMethod).
    const c4 = await insertCustomer({ autopay_enabled: true, ach_status: 'suspended', monthly_rate: 0, billing_mode: 'per_visit' });
    const pm4Bank = randomUUID();
    await trx('payment_methods').insert({
      id: pm4Bank, customer_id: c4.id, processor: 'stripe',
      method_type: 'us_bank_account', stripe_payment_method_id: `pm_b4_${c4.id.slice(0, 6)}`,
      is_default: true, autopay_enabled: true, ach_status: 'verified',
    });
    await trx('customers').where({ id: c4.id }).update({ autopay_payment_method_id: pm4Bank });
    c4.autopay_payment_method_id = pm4Bank;
    const s4 = await insertStop(c4.id);

    // cust5: pending_verification bank ONLY, paid invoice (not open).
    const c5 = await insertCustomer({ autopay_enabled: true, ach_status: 'active' });
    await trx('payment_methods').insert({
      id: randomUUID(), customer_id: c5.id, processor: 'stripe',
      method_type: 'us_bank_account', stripe_payment_method_id: `pm_b5_${c5.id.slice(0, 6)}`,
      is_default: true, autopay_enabled: true, ach_status: 'pending_verification',
    });
    await trx('invoices').insert({
      id: randomUUID(), customer_id: c5.id, invoice_number: `INV-PAID-${c5.id.slice(0, 6)}`,
      token: randomUUID(),
      status: 'paid', subtotal: 99, total: 99, amount_paid: 99, credit_applied: 0,
    });
    const s5 = await insertStop(c5.id);

    return {
      customers: [c1, c2, c3, c4, c5],
      stops: [s1Pest, s1Lawn, s2, s3, s4, s5],
      c1, c2, c3, c4, c5, s1Pest, s1Lawn, s2, s3, s4, s5,
    };
  }

  test('batched helpers match single-row authorities identically across all 5 customer archetypes', async () => {
    const { customers, stops } = await seedFiveCustomers();
    const customerIds = customers.map((c) => c.id);

    const lastBatch = await loadBatchLastServices(trx, stops);
    const completedSet = await loadBatchHasCompletedVisit(trx, customerIds);
    const pmMap = await loadBatchStripePaymentMethods(trx, customerIds);
    const openCandidates = await loadOpenSelfPayCandidateCustomerIds(customerIds, { db: trx });

    for (const stop of stops) {
      const single = await loadLastServices(trx, stop.customer_id, stop.service_type);
      const batched = await lastBatch.resolve(stop.customer_id, stop.service_type);
      expect(batched).toEqual(single);
    }

    for (const c of customers) {
      const singleNew = await isNewCustomer(trx, c.id);
      const batchedNew = lastBatch.customersWithCompletedRecord.has(String(c.id))
        ? false
        : !completedSet.has(String(c.id));
      expect(batchedNew).toBe(singleNew);

      const singleAutopay = await customerOnAutopay(c, { db: trx });
      const batchedAutopay = customerOnAutopayFromMethods(c, pmMap.get(String(c.id)) || []);
      expect(batchedAutopay).toBe(singleAutopay);

      const singleOpen = await openInvoiceFacts(c.id, { db: trx });
      const batchedOpen = openCandidates.has(String(c.id))
        ? await openInvoiceFacts(c.id, { db: trx })
        : zeroOpenInvoiceFacts();
      expect(batchedOpen).toEqual(singleOpen);
    }

    expect(openCandidates.size).toBe(2);
    expect(openCandidates.has(String(customers[0].id))).toBe(true);
    expect(openCandidates.has(String(customers[1].id))).toBe(true);
  });

  test('GET / scales batched tables in O(1) from 2 stops to 6 stops and preserves admin + technician contracts', async () => {
    // Baseline: 2 stops first.
    const cSmall1 = await insertCustomer({ autopay_enabled: false });
    const cSmall2 = await insertCustomer({ autopay_enabled: false });
    await insertStop(cSmall1.id);
    await insertStop(cSmall2.id);

    resetQueryHits();
    const smallPayload = await invokeDay();
    expect(smallPayload.services).toHaveLength(2);
    const smallPaymentMethodsHits = queryHits.tables.payment_methods || 0;
    const smallServiceRecordBatchHits = queryHits.raw.filter(
      (sql) => sql.includes('ROW_NUMBER() OVER') && sql.includes('FROM service_records'),
    ).length;
    expect(smallPaymentMethodsHits).toBe(1);
    expect(smallServiceRecordBatchHits).toBe(1);
    expect(queryHits.tables.service_records || 0).toBe(0);

    // Grow day to 8 stops (adding 5 archetypes / 6 more stops).
    const fx = await seedFiveCustomers();

    resetQueryHits();
    const adminPayload = await invokeDay({ techRole: 'admin' });
    expect(adminPayload.services).toHaveLength(8);
    expect(queryHits.tables.payment_methods || 0).toBe(1);
    expect(queryHits.tables.service_records || 0).toBe(0);
    expect(queryHits.raw.filter(
      (sql) => sql.includes('ROW_NUMBER() OVER') && sql.includes('FROM service_records'),
    ).length).toBe(1);
    expect(queryHits.tables.payments || 0).toBe(1);
    // Invoices table: 1 batch checkout query + 1 open-candidate pre-filter + openBalanceSummary for c1 (2 stops) and c2 (1 stop) = 5 total (NOT 16+).
    expect(queryHits.tables.invoices || 0).toBeLessThanOrEqual(5);

    const byId = new Map(adminPayload.services.map((row) => [row.id, row]));
    const r1Pest = byId.get(fx.s1Pest.id);
    const r1Lawn = byId.get(fx.s1Lawn.id);
    const r2 = byId.get(fx.s2.id);
    const r3 = byId.get(fx.s3.id);
    const r4 = byId.get(fx.s4.id);

    const expectedMar1 = safeDate(new Date(2040, 2, 1));
    const expectedFeb15 = safeDate(new Date(2040, 1, 15));
    expect(r1Pest.isNewCustomer).toBe(false);
    expect(r1Pest.lastServiceType).toContain('Lawn');
    expect(r1Pest.lastServiceDate).toBe(expectedMar1);
    expect(r1Pest.lastLineServiceType).toContain('Pest');
    expect(r1Pest.lastLineServiceDate).toBe(expectedFeb15);
    expect(r1Lawn.lastLineServiceType).toContain('Lawn');
    expect(r1Lawn.lastLineServiceDate).toBe(expectedMar1);
    expect(r1Pest.billingLane.autopayActive).toBe(true);
    expect(r1Pest.billingLane.openBalance).toBe(125);
    expect(r1Pest.billingLane.openInvoiceCount).toBe(1);
    expect(r1Pest.checkoutInvoicePrepaidApplied).toBe(true);

    expect(r2.isNewCustomer).toBe(true);
    expect(r2.checkoutInvoicePrepaidApplied).toBe(false);
    expect(r2.billingLane.openBalance).toBe(140);
    expect(r2.propertyAlerts.some((a) => a.type === 'no_card_on_file')).toBe(true);

    expect(r3.isNewCustomer).toBe(false);
    expect(r3.billingLane.autopayActive).toBe(true);
    expect(r3.propertyAlerts.some((a) => a.type === 'no_card_on_file')).toBe(false);

    expect(r4.billingLane.autopayActive).toBe(false);
    expect(r4.propertyAlerts.some((a) => a.type === 'no_card_on_file')).toBe(true);

    // The red card icon: nobody with a saved card, the same answer for a technician.
    expect([r1Pest, r2, r3, r4].map((row) => row.noCardOnFile)).toEqual([false, true, false, true]);

    // A technician reads the same prices and billing lane, without the lead score (owner 2026-12-23).
    const techPayload = await invokeDay({ techRole: 'technician', technicianId: techId });
    const techR1 = techPayload.services.find((row) => row.id === fx.s1Pest.id);
    expect(techR1).toBeTruthy();
    expect(techR1.monthlyRate).toBe(r1Pest.monthlyRate);
    expect(techR1).not.toHaveProperty('leadScore');
    expect(techR1.billingLane).toEqual(r1Pest.billingLane);
    const techR2 = techPayload.services.find((row) => row.id === r2.id);
    if (techR2) expect(techR2.noCardOnFile).toBe(true);
    expect(techR1.noCardOnFile).toBe(false);
    expect(techR1.billingLane.openBalance).toBe(125);
    expect(techR1.estimatedPrice).toBe(125);
  });
});
