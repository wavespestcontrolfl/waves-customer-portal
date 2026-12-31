/**
 * Real migrated PostgreSQL, synthetic records, rolled back after every test.
 *
 * Proves GET /api/admin/customers/:id:
 *  - Technician tokens skip all admin-only queries while producing a response
 *    byte-for-byte identical to techSafe360Payload(adminPayload, { technicianId })
 *    even on a multi-property customer rich in billing/CRM/comms data.
 *  - Admin tokens query property_nutrient_ledger once (not twice) and call
 *    hasTable('annual_prepay_terms') at most once per request.
 */
const queryHits = { tables: {}, hasTable: [] };

jest.mock('../models/db', () => {
  const db = (...args) => {
    const tbl = typeof args[0] === 'string' ? args[0].split(/\s+/)[0] : String(args[0]);
    queryHits.tables[tbl] = (queryHits.tables[tbl] || 0) + 1;
    return db.connection(...args);
  };
  db.raw = (...args) => db.connection.raw(...args);
  db.transaction = (...args) => db.connection.transaction(...args);
  Object.defineProperty(db, 'schema', {
    get: () => ({
      hasTable: (...args) => {
        queryHits.hasTable.push(args[0]);
        return db.connection.schema.hasTable(...args);
      },
      hasColumn: (...args) => db.connection.schema.hasColumn(...args),
    }),
  });
  Object.defineProperty(db, 'fn', { get: () => db.connection.fn });
  return db;
});
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (_req, _res, next) => next(),
  requireAdmin: (_req, _res, next) => next(),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/photos', () => ({
  getViewUrl: jest.fn(async (key) => `https://signed.example/${key}`),
}));

const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
const { randomUUID } = require('node:crypto');
const { etDateString } = require('../utils/datetime-et');

function resetHits() {
  queryHits.tables = {};
  queryHits.hasTable = [];
}

postgres('Customer 360 speed loader golden parity and query reduction (PostgreSQL)', () => {
  let database;
  let trx;
  const router = require('../routes/admin-customers');
  const { techSafe360Payload, TECH_360_STRIPPED_KEYS } = router._private;

  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    const url = new URL(connection);
    const localCI = ['localhost', '127.0.0.1'].includes(url.hostname);
    const ownedQA = process.env.WAVES_LOCAL_DEV === '1'
      && url.pathname === `/waves_qa_${String(process.env.WAVES_WORKTREE_ID || '').replaceAll('-', '')}`;
    if (!localCI && !ownedQA) throw new Error('Use disposable CI or this worktree\'s private QA database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 4 } });
    require('../models/db').connection = database;
  });

  beforeEach(async () => {
    trx = await database.transaction();
    require('../models/db').connection = trx;
  });

  afterEach(async () => { if (trx) await trx.rollback(); });
  afterAll(async () => { await database?.destroy(); });

  async function invokeGet360(customerId, { techRole = 'admin', technicianId = null } = {}) {
    const layer = router.stack.find((l) => l.route?.path === '/:id' && l.route.methods.get);
    const handler = layer.route.stack[layer.route.stack.length - 1].handle;
    const req = { params: { id: customerId }, query: {}, headers: {}, techRole, technicianId };
    let payload = null;
    let statusCode = 200;
    const res = {
      status(code) { statusCode = code; return this; },
      json(body) { payload = body; return this; },
    };
    let nextErr = null;
    await handler(req, res, (err) => { nextErr = err; });
    if (nextErr) throw nextErr;
    return { statusCode, payload };
  }

  test('tech response is techSafe360Payload(adminResponse) plus picked billing fields, with zero office-only queries, and admin deduplicates ledger/hasTable reads', async () => {
    const currentYear = Number(etDateString().slice(0, 4));
    const techA = randomUUID();
    const techB = randomUUID();
    await trx('technicians').insert([
      { id: techA, name: 'Fixture Tech A', active: true, employment_status: 'active', field_dispatchable: true },
      { id: techB, name: 'Fixture Tech B', active: true, employment_status: 'active', field_dispatchable: true },
    ]);

    const accountId = randomUUID();
    await trx('customer_accounts').insert({ id: accountId, first_name: 'Synthetic', last_name: 'ThreeSixty' });

    const customerId = randomUUID();
    const siblingId = randomUUID();
    const neighborId = randomUUID();
    await trx('customers').insert([
      {
        id: customerId, account_id: accountId, is_primary_profile: true, profile_label: 'Primary Home',
        first_name: 'Synthetic', last_name: 'ThreeSixty',
        email: `c360-${customerId.slice(0, 8)}@example.invalid`,
        phone: `555-${customerId.slice(0, 7)}`,
        address_line1: '777 Speed Way', city: 'Sarasota', state: 'FL', zip: '34236',
        active: true, pipeline_stage: 'active_customer', monthly_rate: 129,
        waveguard_tier: 'Gold', billing_mode: 'monthly_membership', crm_notes: 'VIP admin note',
      },
      {
        id: siblingId, account_id: accountId, is_primary_profile: false, profile_label: 'Guest House',
        first_name: 'Synthetic', last_name: 'ThreeSixty',
        email: `c360-sib-${siblingId.slice(0, 8)}@example.invalid`,
        phone: `555-${siblingId.slice(0, 7)}`,
        address_line1: '779 Speed Way', city: 'Sarasota', state: 'FL', zip: '34236',
        active: true, pipeline_stage: 'active_customer', monthly_rate: 89,
      },
      {
        id: neighborId,
        first_name: 'Neighbor', last_name: 'SameStreet',
        email: `c360-nbr-${neighborId.slice(0, 8)}@example.invalid`,
        phone: `555-${neighborId.slice(0, 7)}`,
        address_line1: '777 Speed Way', city: 'Sarasota', state: 'FL', zip: '34236',
        active: true, pipeline_stage: 'new_lead', monthly_rate: 0,
      },
    ]);

    await trx('property_preferences').insert({
      customer_id: customerId,
      property_gate_code: '9988',
      pet_details: 'Friendly dog, gate code 9988 on side fence',
      pets_secured_plan: 'Inside during treatment',
    });

    await trx('customer_tags').insert({ customer_id: customerId, tag: 'vip' });
    await trx('customer_interactions').insert({
      id: randomUUID(), customer_id: customerId, interaction_type: 'note', body: 'Office billing note',
    });
    await trx('sms_log').insert({
      id: randomUUID(), customer_id: customerId, direction: 'outbound',
      status: 'delivered', from_phone: '+19415550100', to_phone: '+19415550199', message_body: 'Reminder',
    });
    await trx('invoices').insert({
      id: randomUUID(), customer_id: customerId, invoice_number: `INV-C360-${customerId.slice(0, 6)}`,
      token: randomUUID(), status: 'sent', subtotal: 144, total: 129, amount_paid: 0, credit_applied: 0,
      due_date: '2040-03-01', notes: 'Office invoice note', discount_amount: 15, discount_label: 'Neighbor discount',
      line_items: JSON.stringify([
        { description: 'Quarterly Pest Control', quantity: 1, unit_price: 144, amount: 144, property_address: '1 Other Home Rd' },
        { description: 'Loyalty discount', quantity: 1, unit_price: -5, amount: -5 },
      ]),
    });
    const [payer] = await trx('payers').insert({ display_name: 'Synthetic Manager' }).returning('id');
    await trx('invoices').insert({
      id: randomUUID(), customer_id: customerId, invoice_number: `INV-PAYER-${customerId.slice(0, 6)}`, payer_id: payer.id,
      token: randomUUID(), status: 'sent', subtotal: 77, total: 77, amount_paid: 0, credit_applied: 0, due_date: '2040-03-01',
    });
    // The bill moved to a payer after the customer had it: only the stamp says so. Its payment is the payer's too.
    const movedId = randomUUID();
    await trx('invoices').insert({
      id: movedId, customer_id: customerId, invoice_number: `INV-MOVED-${customerId.slice(0, 6)}`, scheduled_send_error: `payer_billed:${payer.id}`,
      token: randomUUID(), status: 'sent', subtotal: 66, total: 66, amount_paid: 0, credit_applied: 0, due_date: '2040-03-01',
    });
    await trx('payments').insert({
      id: randomUUID(), customer_id: customerId, amount: 66, status: 'paid', payment_date: '2040-02-02',
      description: 'Payer payment', metadata: JSON.stringify({ invoice_id: movedId }),
    });
    await trx('payments').insert({
      id: randomUUID(), customer_id: customerId, amount: 129, status: 'paid',
      payment_date: '2040-02-01', description: 'Synthetic payment',
    });
    await trx('payment_methods').insert({
      id: randomUUID(), customer_id: customerId, processor: 'stripe', method_type: 'card',
      stripe_payment_method_id: `pm_c360_${customerId.slice(0, 6)}`, card_brand: 'visa', last_four: '4242',
      is_default: true, autopay_enabled: true, exp_month: 12, exp_year: 2045,
    });

    const srId = randomUUID();
    await trx('service_records').insert({
      id: srId, customer_id: customerId, technician_id: techA,
      service_type: 'Lawn Fertilization', service_line: 'lawn', status: 'completed',
      service_date: `${currentYear}-03-01`, technician_notes: 'Treated yard, code 9988 used',
    });
    await trx('service_photos').insert({
      id: randomUUID(), service_record_id: srId, photo_type: 'after', s3_key: 'service-photos/fixture-c360.jpg', caption: 'Front turf',
    });
    await trx('property_nutrient_ledger').insert([
      {
        id: randomUUID(), customer_id: customerId, application_year: currentYear,
        application_date: `${currentYear}-03-01`, product_name: 'Fixture Spring Fertilizer',
        n_applied_per_1000: 0.65, p_applied_per_1000: 0, k_applied_per_1000: 0.4, lawn_sqft: 5000,
      },
      {
        id: randomUUID(), customer_id: customerId, application_year: currentYear,
        application_date: `${currentYear}-05-01`, product_name: 'Fixture Summer Fertilizer',
        n_applied_per_1000: 0.5, p_applied_per_1000: 0, k_applied_per_1000: 0.25, lawn_sqft: 5000,
      },
    ]);
    await trx('scheduled_services').insert([
      {
        id: randomUUID(), customer_id: customerId, technician_id: techA,
        service_type: 'Quarterly Pest Control', status: 'confirmed',
        scheduled_date: '2040-04-01', window_start: '09:00', window_end: '11:00', notes: 'Use gate 9988',
      },
      {
        id: randomUUID(), customer_id: customerId, technician_id: techB,
        service_type: 'Lawn Fertilization', status: 'confirmed',
        scheduled_date: '2040-04-02', window_start: '13:00', window_end: '15:00', notes: 'Other tech visit',
      },
    ]);

    // 1. Admin read: verify rich payload + deduplicated ledger & hasTable queries.
    resetHits();
    const adminRes = await invokeGet360(customerId, { techRole: 'admin' });
    expect(adminRes.statusCode).toBe(200);
    expect(queryHits.tables.property_nutrient_ledger).toBe(1);
    expect(queryHits.hasTable.filter((t) => t === 'annual_prepay_terms').length).toBeLessThanOrEqual(1);
    expect(adminRes.payload.tags).toEqual(['vip']);
    expect(adminRes.payload.accountProperties).toHaveLength(1);
    expect(adminRes.payload.addressNeighbors).toHaveLength(1);
    expect(adminRes.payload.invoices).toHaveLength(3);
    expect(adminRes.payload.billingSummary.openBalance).toBe(129);
    expect(adminRes.payload.nutrientLedger.rows).toHaveLength(2);
    expect(adminRes.payload.nutrientLedger.summary.entries).toBe(2);
    expect(adminRes.payload.photos).toHaveLength(1);
    expect(adminRes.payload.photos[0].url).toBe('https://signed.example/service-photos/fixture-c360.jpg');

    // 2. Technician read: zero office-only queries, and techSafe360Payload(adminPayload) plus the billing they may read.
    resetHits();
    const techRes = await invokeGet360(customerId, { techRole: 'technician', technicianId: techA });
    expect(techRes.statusCode).toBe(200);
    expect(queryHits.tables.property_nutrient_ledger).toBe(1);
    for (const forbidden of [
      'customer_tags', 'customer_interactions', 'sms_log', 'payment_method_consents', 'customer_contracts',
      'referral_promoters', 'customer_discounts',
      'customer_health_scores',
    ]) {
      expect(queryHits.tables[forbidden] || 0).toBe(0);
    }

    const expectedTech = techSafe360Payload(adminRes.payload, { technicianId: techA });
    const { invoices, payments, billingSummary, annualPrepayTerms, prepaidPlans, bookFor, cards, estimates, canOpenEstimates, notificationPrefs, ...rest } = techRes.payload;
    expect(bookFor).toBeNull(); // the office added this customer
    expect({ cards, estimates, canOpenEstimates }).toEqual({
      cards: [{ method_type: 'card', card_brand: 'visa', last_four: '4242', exp_month: '12', exp_year: '2045', is_default: true }],
      estimates: [], canOpenEstimates: false,
    });
    // The Contacts tab: who gets bills and reports, and nothing else of the stored choices.
    expect(Object.keys(notificationPrefs).sort()).toEqual([
      'appointment_notify_primary', 'billing_contact_name', 'billing_email', 'service_report_notify_billing', 'service_report_notify_primary',
    ]);
    expect(rest).toEqual({ ...expectedTech, customer: { ...expectedTech.customer, payerName: null } });
    for (const key of TECH_360_STRIPPED_KEYS) expect(rest).not.toHaveProperty(key);
    expect(rest.customer).toMatchObject({ monthlyRate: 129, billingMode: 'monthly_membership' });
    expect(billingSummary).toEqual(adminRes.payload.billingSummary);
    // The customer's own invoice, line by line; not the third party's, and no pay token, office note or other home.
    expect(invoices).toHaveLength(1);
    expect(invoices[0]).toMatchObject({ status: 'sent', amount_due: 129, line_items: [
      { description: 'Quarterly Pest Control', amount: 144 }, { description: 'Loyalty discount', amount: -5 }, { description: 'Neighbor discount', amount: -10 },
    ] });
    expect(Object.keys(invoices[0]).sort()).toEqual(['amount_due', 'amount_paid', 'created_at', 'credit_applied', 'due_date', 'id', 'invoice_number', 'line_items', 'status', 'subtotal', 'tax_amount', 'total']);
    expect(JSON.stringify(invoices)).not.toMatch(/Other Home|Office invoice note/);
    // No saved card for a technician who does not handle billing.
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({ status: 'paid', description: 'Synthetic payment' });
    for (const key of ['card_brand', 'last_four', 'stripe_payment_intent_id', 'metadata']) expect(payments[0]).not.toHaveProperty(key);
    expect({ annualPrepayTerms, prepaidPlans }).toEqual({ annualPrepayTerms: [], prepaidPlans: [] });
    expect(techRes.payload.upcomingScheduled).toHaveLength(1);
    expect(techRes.payload.upcomingScheduled[0].technician_id).toBe(techA);
    expect(techRes.payload.preferences.property_gate_code).toBeUndefined();
    expect(techRes.payload.preferences.pet_details).not.toContain('9988');
  });
});
