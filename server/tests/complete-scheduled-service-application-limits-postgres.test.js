/**
 * The closeout never refuses for a hard product count limit (yearly applications, minimum
 * interval): the plan keeps the block, the closeout records every submitted product (the actuals
 * and the compliance ledger) and FLAGS an over-limit application for the office. This runs the real
 * completeScheduledService transaction against a migrated, private Postgres clone.
 *
 * Wiring copied from complete-scheduled-service-first-visit-rating-default-postgres.test.js.
 */
jest.mock('../models/marker-db', () => () => require('../models/db'));
jest.mock('../models/db', () => {
  const db = (table, ...args) => mockPg(table, ...args);
  for (const name of ['raw', 'transaction', 'queryBuilder', 'ref']) db[name] = (...args) => mockPg[name](...args);
  for (const name of ['schema', 'fn']) Object.defineProperty(db, name, { get: () => mockPg[name] });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/weather-forecast', () => ({
  ...jest.requireActual('../services/weather-forecast'), getDailyRainOutlookBounded: jest.fn(async () => null),
}));
jest.mock('../sockets', () => ({ getIo: jest.fn(() => null) }));
jest.mock('../services/service-report/application-conditions', () => ({ fetchApplicationConditions: jest.fn(async () => null) }));
jest.mock('../services/recap-visit-context', () => ({ buildRecapVisitContext: jest.fn(async () => '') }));
jest.mock('../services/messaging/send-customer-message', () => ({
  sendCustomerMessage: jest.fn(async () => ({ sent: false, blocked: true, code: 'test' })),
}));
jest.mock('../services/stripe', () => ({ chargeInvoiceWithSavedCard: jest.fn(),
  savedCardChargeSuppressesAlternateCollection: jest.fn(() => false),
  assertNoInvoiceChargeReconciliationPending: jest.fn(async () => {}),
  retrievePaymentIntent: jest.fn(async () => null),
  cancelPaymentIntent: jest.fn(async () => null),
}));
jest.mock('../services/feature-flags', () => ({ isUserFeatureEnabled: jest.fn(async () => false) }));
jest.mock('../services/notification-triggers', () => ({ triggerNotification: jest.fn(async () => ({ suppressed: true })) }));
jest.mock('../services/push-notifications', () => ({ sendToAdminUsers: jest.fn(async () => ({ sent: 0 })) }));
jest.mock('../services/admin-unread', () => ({ getUnreadCountForAdmin: jest.fn(async () => ({ count: 0, at: Date.now() })) }));
jest.mock('../services/customer-card', () => ({ ensureCardForCompletion: jest.fn(async () => {}) }));
jest.mock('../services/tree-shrub-assessment', () => ({
  ...jest.requireActual('../services/tree-shrub-assessment'),
  scoreAndStoreTreeShrubAssessment: jest.fn(async () => null),
}));
jest.mock('../services/referral-engine', () => ({ creditReferralOnFirstService: jest.fn(async () => {}) }));
jest.mock('../services/new-recurring-welcome-sms', () => ({
  isNewRecurringSignupCandidate: jest.fn(async () => false), sendNewRecurringWelcome: jest.fn(async () => {}),
}));
jest.mock('../services/account-membership-email', () => ({ sendMembershipStarted: jest.fn(async () => {}), sendMembershipRenewalReminder: jest.fn(async () => {}) }));
jest.mock('../services/tech-visit-notifications', () => ({ notifyTechVisitChange: jest.fn(async () => {}) }));
jest.mock('../services/email-template-library', () => ({
  sendTemplate: jest.fn(), loadTemplateByKey: jest.fn(async () => null), activeSuppressionFor: jest.fn(async () => null),
}));
jest.mock('../services/review-request', () => ({ firstAskLockVisit: jest.fn(async () => null), reportTextAnchorForRecord: jest.fn(async () => null), reportTextAnchorForVisit: jest.fn(async () => null), enrollPostService: jest.fn(async () => ({ started: true })), completionReviewDelay: jest.fn(() => undefined) }));

const knex = require('knex');
const { testPhone } = require('./helpers/test-phone');
const { etDateString } = require('../utils/datetime-et');
const { randomUUID } = require('crypto');

// Verified private clone only — never a shared or production URL. Accepts this worktree's own
// waves_qa_count_caps clone or CI's isolated waves_test. The literal
// `const SKIP = !process.env.DATABASE_URL` line is the marker the CI "DB-gated suites" step greps.
const SKIP = !process.env.DATABASE_URL;
const testUrl = process.env.DATABASE_URL;
if (testUrl) {
  const url = new URL(testUrl);
  const localHost = ['localhost', '127.0.0.1'].includes(url.hostname);
  const ownedQA = localHost && url.pathname === '/waves_qa_count_caps';
  const ci = localHost && process.env.CI === 'true' && url.pathname === '/waves_test';
  if (!ownedQA && !ci) {
    throw new Error('Application-limit closeout Postgres tests require this worktree\'s own waves_qa_count_caps or CI\'s waves_test.');
  }
}
const connection = testUrl;
const postgres = SKIP ? describe.skip : describe;
let mockPg;
jest.setTimeout(90000);

const LAWN_TYPE = 'Every 6 Weeks Lawn Care Service';

async function seedLawnVisit({ priorApplications = 2 } = {}) {
  const { etDateString } = require('../utils/datetime-et');
  const today = etDateString();
  const f = { customerId: randomUUID(), techId: randomUUID(), catalogId: randomUUID(), serviceId: randomUUID(), serviceKey: `fixture_lawn_${randomUUID().slice(0, 8)}` };
  await mockPg('customers').insert({ id: f.customerId, first_name: 'Fixture', last_name: 'CountCaps', phone: testPhone(),
    email: `${f.customerId}@example.invalid`, property_type: 'residential', autopay_enabled: false });
  const [property] = await mockPg('customer_properties').insert({ customer_id: f.customerId, address_line1: '100 Fixture Street', city: 'Fixture City', zip: '34201', is_primary: true }).returning('*');
  f.propertyId = property.id;
  await mockPg('technicians').insert({ id: f.techId, name: 'Fixture Technician', role: 'technician', active: true });
  await mockPg('services').insert({ id: f.catalogId, name: `${LAWN_TYPE} ${f.serviceKey}`, service_key: f.serviceKey, is_active: true });
  await mockPg('scheduled_services').insert({ id: f.serviceId, customer_id: f.customerId, property_id: property.id, technician_id: f.techId, service_id: f.catalogId,
    service_type: LAWN_TYPE, scheduled_date: today, window_start: '09:00', window_end: '10:00', status: 'confirmed',
    estimated_price: 0, estimated_duration_minutes: 60, create_invoice_on_complete: false });
  f.celsius = await mockPg('products_catalog').where({ name: 'Celsius WG' }).first();
  f.appliedBefore = [];
  for (let i = 0; i < priorApplications; i += 1) {
    const date = `${today.slice(0, 4)}-0${i + 1}-02`;
    const [past] = await mockPg('scheduled_services').insert({ customer_id: f.customerId, property_id: property.id, scheduled_date: date, service_type: 'Lawn fixture', status: 'completed' }).returning('*');
    const [record] = await mockPg('service_records').insert({ customer_id: f.customerId, scheduled_service_id: past.id, service_date: date, service_type: 'Lawn fixture' }).returning('*');
    await mockPg('property_application_history').insert({ customer_id: f.customerId, product_id: f.celsius.id, application_date: date, application_rate: 0.085, rate_unit: 'oz', service_record_id: record.id });
    f.appliedBefore.push(past.id);
  }
  return f;
}

async function cleanup(f) {
  const records = await mockPg('service_records').where({ customer_id: f.customerId }).pluck('id').catch(() => []);
  await mockPg('notifications').whereRaw("metadata->>'customerId' = ?", [f.customerId]).del().catch(() => {});
  await mockPg('property_application_history').where({ customer_id: f.customerId }).del().catch(() => {});
  await mockPg('service_products').whereIn('service_record_id', records).del().catch(() => {});
  await mockPg('service_completion_attempts').where('service_id', f.serviceId).del().catch(() => {});
  await mockPg('invoices').where({ customer_id: f.customerId }).update({ service_record_id: null }).catch(() => {});
  await mockPg('service_records').where({ customer_id: f.customerId }).del().catch(() => {});
  await mockPg('invoices').where({ customer_id: f.customerId }).del().catch(() => {});
  await mockPg('scheduled_services').where({ customer_id: f.customerId }).del().catch(() => {});
  await mockPg('customer_properties').where({ customer_id: f.customerId }).del().catch(() => {});
  await mockPg('technicians').where({ id: f.techId }).del().catch(() => {});
  await mockPg('services').where({ id: f.catalogId }).del().catch(() => {});
  await mockPg('customers').where({ id: f.customerId }).del().catch(() => {});
}

const product = (f, overrides = {}) => ({ productId: f.celsius.id, rate: 0.085, rateUnit: 'oz', totalAmount: 1, amountUnit: 'oz', applicationMethod: 'broadcast', areaValue: 1000, areaUnit: 'sqft', ...overrides });

function body(overrides = {}) {
  return { customerRecap: 'Visit closed out.', visitOutcome: 'completed', products: [], areasServiced: [], sendCompletionSms: false, requestReview: false, ...overrides };
}

async function complete(f, overrides = {}) {
  const { completeScheduledService } = require('../services/complete-scheduled-service');
  return completeScheduledService({ serviceId: f.serviceId, idempotencyKey: randomUUID(),
    actor: { techRole: 'admin', technicianId: f.techId, technician: null }, body: body(overrides) });
}

const recordedLedger = (f) => mockPg('property_application_history').where({ customer_id: f.customerId, product_id: f.celsius.id }).whereNull('retracted_at');
const bells = (f) => mockPg('notifications').whereRaw("metadata->>'customerId' = ?", [f.customerId]).whereRaw("metadata->>'code' LIKE 'application_limit%'");

postgres('closeout: a hard product count limit flags, never refuses', () => {
  const savedGate = process.env.GATE_LAWN_V13;
  let stock = [];
  beforeAll(async () => {
    process.env.DATA_HYGIENE_VAULT_KEY = 'synthetic-visit-summary-test-key';
    mockPg = knex({ client: 'pg', connection, pool: { min: 0, max: 4 } });
    // Another suite can leave these real products counted and near zero, and a visit here would add a stock warning of its own.
    stock = await mockPg('products_catalog').whereIn('name', ['Celsius WG', 'Arena 50 WDG']).select('id', 'inventory_on_hand');
    await mockPg('products_catalog').whereIn('id', stock.map((row) => row.id)).update({ inventory_on_hand: 1000 });
  });
  beforeEach(() => { process.env.GATE_LAWN_V13 = 'true'; });
  afterEach(() => { if (savedGate === undefined) delete process.env.GATE_LAWN_V13; else process.env.GATE_LAWN_V13 = savedGate; jest.restoreAllMocks(); });
  afterAll(async () => {
    if (!mockPg) return;
    for (const { id, inventory_on_hand } of stock) await mockPg('products_catalog').where({ id }).update({ inventory_on_hand });
    await mockPg.destroy();
  });

  test('a 3rd Celsius application in the year (limit 2): the visit completes, the product is recorded, the completion carries the flag, the office is notified once', async () => {
    const f = await seedLawnVisit({ priorApplications: 2 });
    try {
      const out = await complete(f, { products: [product(f)] });
      expect(out.status).toBe(200);
      expect(out.body.completionAdvisories).toEqual([expect.stringMatching(/^Recorded\. The office will review: Celsius WG is over its yearly application limit\.$/)]);
      expect(out.body.completionAdvisories.join(' ')).not.toMatch(/remove|delete/i);
      // Recorded normally: the actual and the compliance-ledger row exist.
      expect(await mockPg('scheduled_services').where({ id: f.serviceId }).first('status')).toMatchObject({ status: 'completed' });
      const record = await mockPg('service_records').where({ scheduled_service_id: f.serviceId }).first();
      expect(await mockPg('service_products').where({ service_record_id: record.id })).toHaveLength(1);
      expect(await recordedLedger(f)).toHaveLength(3);
      // The ledger row of this application carries the visit's property, frozen at completion.
      expect(await recordedLedger(f).where({ service_record_id: record.id }).first()).toMatchObject({ property_id: f.propertyId });
      // One office notification, carrying the finding.
      const rows = await bells(f);
      expect(rows).toHaveLength(1);
      expect(typeof rows[0].metadata === 'string' ? JSON.parse(rows[0].metadata) : rows[0].metadata).toMatchObject({ code: 'application_limit_exceeded', productName: 'Celsius WG', limitType: 'annual_max_apps', current: 2, max: 2, serviceRecordId: record.id });
    } finally { await cleanup(f); }
  });

  test('the same 3rd application at another property of the customer is not flagged (the cap is per lawn)', async () => {
    const f = await seedLawnVisit({ priorApplications: 2 });
    try {
      const [other] = await mockPg('customer_properties').insert({ customer_id: f.customerId, address_line1: '200 Fixture Street', city: 'Fixture City', zip: '34201', is_primary: false }).returning('*');
      await mockPg('scheduled_services').where({ id: f.serviceId }).update({ property_id: other.id });
      const out = await complete(f, { products: [product(f)] });
      expect(out.status).toBe(200);
      expect(out.body.completionAdvisories).toEqual([]);
      expect(await bells(f)).toHaveLength(0);
      expect(await recordedLedger(f)).toHaveLength(3);
    } finally { await cleanup(f); }
  });

  test('a visit under its limit (1 prior) completes with no flag and no notification', async () => {
    const f = await seedLawnVisit({ priorApplications: 1 });
    try {
      const out = await complete(f, { products: [product(f)] });
      expect(out.status).toBe(200);
      expect(out.body.completionAdvisories).toEqual([]);
      expect(await bells(f)).toHaveLength(0);
    } finally { await cleanup(f); }
  });

  test('a limits read that fails never blocks recording: the visit completes, the product is recorded, and the unavailable flag + notification are raised', async () => {
    const f = await seedLawnVisit({ priorApplications: 2 });
    try {
      jest.spyOn(require('../services/application-limits'), 'auditHardCountLimits').mockRejectedValue(new Error('synthetic read failure'));
      const out = await complete(f, { products: [product(f)] });
      expect(out.status).toBe(200);
      expect(out.body.completionAdvisories).toEqual([expect.stringMatching(/^Recorded\. The office will review: product limits could not be checked for this visit\.$/)]);
      expect(await recordedLedger(f)).toHaveLength(3);
      const rows = await bells(f);
      expect(rows).toHaveLength(1);
      expect(JSON.stringify(rows[0].metadata)).toMatch(/application_limit_check_unavailable/);
    } finally { await cleanup(f); }
  });

  test('the ledger lookup failing after the record commits is the same unavailable flag: the visit is recorded, the advisory is present, one deduped bell', async () => {
    const f = await seedLawnVisit({ priorApplications: 2 });
    const real = mockPg;
    // Every plain (non-transaction) read of the ledger table through the shared connection fails.
    mockPg = new Proxy(real, {
      apply(target, thisArg, args) {
        if (args[0] === 'property_application_history') throw new Error('synthetic ledger lookup failure');
        return Reflect.apply(target, thisArg, args);
      },
    });
    try {
      const out = await complete(f, { products: [product(f)] });
      mockPg = real;
      expect(out.status).toBe(200);
      expect(out.body.completionAdvisories).toEqual([expect.stringMatching(/^Recorded\. The office will review: product limits could not be checked for this visit\.$/)]);
      expect(await mockPg('scheduled_services').where({ id: f.serviceId }).first('status')).toMatchObject({ status: 'completed' });
      expect(await recordedLedger(f)).toHaveLength(3);
      const rows = await bells(f);
      expect(rows).toHaveLength(1);
      expect(JSON.stringify(rows[0].metadata)).toMatch(/application_limit_check_unavailable/);
    } finally { mockPg = real; await cleanup(f); }
  });

  test('Arena has no stored limit row (the v13 cap lives in code): a 3rd Arena application is flagged with the gate on', async () => {
    const f = await seedLawnVisit({ priorApplications: 0 });
    try {
      const arena = await mockPg('products_catalog').where({ name: 'Arena 50 WDG' }).first();
      expect(await mockPg('product_limits').where({ product_id: arena.id, limit_type: 'annual_max_apps' })).toHaveLength(0);
      // Two days of this Eastern calendar year in its other half, so the 56-day spacing is not what this test is about.
      const [year, month] = etDateString().split('-');
      const days = Number(month) > 6 ? ['02-02', '03-02'] : ['10-02', '11-02'];
      for (const date of days.map((day) => `${year}-${day}`)) {
        const [past] = await mockPg('scheduled_services').insert({ customer_id: f.customerId, property_id: f.propertyId, scheduled_date: date, service_type: 'Lawn fixture', status: 'completed' }).returning('*');
        const [rec] = await mockPg('service_records').insert({ customer_id: f.customerId, scheduled_service_id: past.id, service_date: date, service_type: 'Lawn fixture' }).returning('*');
        await mockPg('property_application_history').insert({ customer_id: f.customerId, product_id: arena.id, application_date: date, application_rate: 0.29, rate_unit: 'oz', service_record_id: rec.id });
      }
      const out = await complete(f, { products: [product(f, { productId: arena.id, rate: 0.29 })] });
      expect(out.status).toBe(200);
      // Three passes at 0.29 oz break both the yearly count of 2 and the yearly amount (0.294 oz per 1,000 sq ft).
      expect(out.body.completionAdvisories).toEqual([
        expect.stringMatching(/^Arena 50 WDG: all clothianidin .* of the label cap/),
        'Recorded. The office will review: Arena 50 WDG is over its yearly application limit.',
        'Recorded. The office will review: Arena 50 WDG is over its yearly amount limit.',
      ]);
      expect(await mockPg('property_application_history').where({ customer_id: f.customerId, product_id: arena.id }).whereNull('retracted_at')).toHaveLength(3);
      // The yearly amount rings once, not again as the clothianidin total.
      expect((await bells(f)).map((row) => row.metadata.limitType).sort()).toEqual(['annual_max_apps', 'annual_max_rate']);
    } finally { await cleanup(f); }
  });

  test('Arena yearly amount: a second pass at 0.147 oz after one old 0.29 oz pass is flagged for the amount; after one 0.147 pass the amount fits, and either way it is the second of the year', async () => {
    for (const [prior, flagged] of [[0.29, true], [0.147, false]]) {
      const f = await seedLawnVisit({ priorApplications: 0 });
      try {
        const arena = await mockPg('products_catalog').where({ name: 'Arena 50 WDG' }).first();
        // The earlier pass sits in the visit's own Eastern calendar year, 60 days back where the year
        // allows (so the 56-day spacing is not what this test is about) and on January 1 otherwise.
        const today = etDateString();
        const year = Number(today.slice(0, 4));
        const back = new Date(Date.UTC(year, Number(today.slice(5, 7)) - 1, Number(today.slice(8, 10)) - 60, 12)).toISOString().slice(0, 10);
        const priorDate = back < `${year}-01-01` ? `${year}-01-01` : back;
        const [past] = await mockPg('scheduled_services').insert({ customer_id: f.customerId, property_id: f.propertyId, scheduled_date: priorDate, service_type: 'Lawn fixture', status: 'completed' }).returning('*');
        const [rec] = await mockPg('service_records').insert({ customer_id: f.customerId, scheduled_service_id: past.id, service_date: priorDate, service_type: 'Lawn fixture' }).returning('*');
        await mockPg('property_application_history').insert({ customer_id: f.customerId, product_id: arena.id, application_date: priorDate, application_rate: prior, rate_unit: 'oz', service_record_id: rec.id });
        const out = await complete(f, { products: [product(f, { productId: arena.id, rate: 0.147 })] });
        expect(out.status).toBe(200);
        // Only the amount finding is asserted: early in the year the 56-day spacing can add its own line.
        const amountLine = 'Recorded. The office will review: Arena 50 WDG is over its yearly amount limit.';
        expect((out.body.completionAdvisories || []).includes(amountLine)).toBe(flagged);
        expect((out.body.completionAdvisories || []).some((line) => /yearly application limit/.test(line))).toBe(true);
      } finally { await cleanup(f); }
    }
  });

  // Owner 2026-12-26: "i just want an admin notification". The two real amounts, on a synthetic lawn, with the count limits off.
  test('Arena granules in the fall and Arena 50 WDG now pass the clothianidin year: one admin notification, and a replay raises none', async () => {
    delete process.env.GATE_LAWN_V13;
    const f = await seedLawnVisit({ priorApplications: 0 });
    const [granules] = await mockPg('products_catalog').insert({ name: `Fixture Arena 0.25G ${f.serviceKey}`, category: 'insecticide', epa_reg_number: '59639-157' }).returning('*');
    try {
      const arena = await mockPg('products_catalog').where({ name: 'Arena 50 WDG' }).first();
      const date = new Date(Date.now() - 37 * 86400000).toISOString().slice(0, 10);
      const [past] = await mockPg('scheduled_services').insert({ customer_id: f.customerId, property_id: f.propertyId, scheduled_date: date, service_type: LAWN_TYPE, status: 'completed' }).returning('*');
      const [rec] = await mockPg('service_records').insert({ customer_id: f.customerId, scheduled_service_id: past.id, service_date: date, service_type: LAWN_TYPE }).returning('*');
      await mockPg('property_application_history').insert({ customer_id: f.customerId, product_id: granules.id, application_date: date, application_rate: 1.84, rate_unit: 'lb', service_record_id: rec.id });
      const { completeScheduledService } = require('../services/complete-scheduled-service');
      const input = { serviceId: f.serviceId, idempotencyKey: randomUUID(), actor: { techRole: 'admin', technicianId: f.techId, technician: null },
        body: body({ products: [product(f, { productId: arena.id, rate: 0.22 })] }) };
      expect((await completeScheduledService(input)).status).toBe(200);
      const [bell, ...more] = await bells(f);
      expect(more).toEqual([]);
      expect(bell).toMatchObject({ recipient_type: 'admin', title: 'Schedule — review Arena 50 WDG yearly amount', link: `/admin/customers?customerId=${f.customerId}` });
      expect(bell.metadata).toMatchObject({ limitType: 'yearly_chemical_sum', customerId: f.customerId });
      expect(bell.metadata.message).toMatch(/all clothianidin .* is 12[45](?:\.\d)?% of the label cap/);
      await mockPg('service_completion_attempts').where({ service_id: f.serviceId }).update({ status: 'side_effects_pending' });
      expect((await completeScheduledService(input)).status).toBe(200);
      expect(await bells(f)).toHaveLength(1);
    } finally {
      await cleanup(f);
      await mockPg('products_catalog').where({ id: granules.id }).del().catch(() => {});
    }
  });

  test('one Arena visit alone raises nothing, and a bell that fails never fails the completion', async () => {
    delete process.env.GATE_LAWN_V13;
    const f = await seedLawnVisit({ priorApplications: 0 });
    const g = await seedLawnVisit({ priorApplications: 0 });
    try {
      const arena = await mockPg('products_catalog').where({ name: 'Arena 50 WDG' }).first();
      expect((await complete(f, { products: [product(f, { productId: arena.id, rate: 0.22 })] })).status).toBe(200);
      expect(await bells(f)).toHaveLength(0);
      const notify = jest.spyOn(require('../services/notification-service'), 'notifyAdmin').mockRejectedValue(new Error('synthetic bell failure'));
      expect((await complete(g, { products: [product(g, { productId: arena.id, rate: 0.4 })] })).status).toBe(200);
      expect(notify).toHaveBeenCalledWith('service', 'Schedule — review Arena 50 WDG yearly amount', expect.any(String), expect.anything());
      expect(await mockPg('scheduled_services').where({ id: g.serviceId }).first('status')).toMatchObject({ status: 'completed' });
    } finally { await cleanup(f); await cleanup(g); }
  });

  // Owner 2026-12-26: no warning on a technician's screen, so each label limit rings the office from what the visit recorded.
  const labelBells = (f) => mockPg('notifications').whereRaw("metadata->>'customerId' = ?", [f.customerId]).orderBy('title');
  const visitOf = (f, service_type) => mockPg('scheduled_services').where({ id: f.serviceId }).update({ service_type });
  const catalogRow = async (f, row) => (await mockPg('products_catalog').insert({ category: 'insecticide', ...row, name: `${row.name} ${f.serviceKey}` }).returning('*'))[0];
  const earlier = async (f, productId, service_type, date, row = {}) => {
    const [past] = await mockPg('scheduled_services').insert({ customer_id: f.customerId, property_id: f.propertyId, scheduled_date: date, service_type, status: 'completed' }).returning('*');
    const [rec] = await mockPg('service_records').insert({ customer_id: f.customerId, scheduled_service_id: past.id, service_date: date, service_type }).returning('*');
    await mockPg('property_application_history').insert({ customer_id: f.customerId, property_id: f.propertyId, product_id: productId, application_date: date, service_record_id: rec.id, ...row });
  };
  const jan1 = () => `${etDateString().slice(0, 4)}-01-01`;

  test('a pest visit: over the label rate and too soon for a product with a minimum interval, one alert each; a rate in another unit is not judged', async () => {
    const f = await seedLawnVisit({ priorApplications: 0 });
    await visitOf(f, 'Quarterly Pest Control');
    const strong = await catalogRow(f, { name: 'Fixture Perimeter', max_label_rate_per_1000: 1, rate_unit: 'fl_oz' });
    const exact = await catalogRow(f, { name: 'Fixture Exact', max_label_rate_per_1000: 0.7346, rate_unit: 'fl_oz' });
    const mix = await catalogRow(f, { name: 'Fixture Mix', use_site_rates: JSON.stringify([
      { site: 'home', basis: 'per_gallon', unit: 'fl oz', rateMax: 1, serviceLines: ['pest'] }, { site: 'soil', basis: 'per_gallon', unit: 'fl oz', rateMax: 3, serviceLines: ['termite'] }]) });
    const site = await catalogRow(f, { name: 'Fixture Site', use_site_rates: JSON.stringify([{ site: 'yard', basis: 'per_1000', unit: 'fl oz', rateMax: 1, serviceLines: ['pest'] }]) });
    const band = await catalogRow(f, { name: 'Fixture Band', default_rate: '0.5-1', default_unit: 'fl_oz/gal', label_verified_at: new Date('2026-01-01'), service_lines: JSON.stringify(['pest']) });
    const typed = await catalogRow(f, { name: 'Fixture Typed', max_label_rate_per_1000: 1, rate_unit: 'fl_oz' });
    const tank = await catalogRow(f, { name: 'Fixture Tank', max_label_rate_per_1000: 1, rate_unit: 'fl_oz' });
    const bait = await catalogRow(f, { name: 'Fixture Bait' });
    await mockPg('product_limits').insert({ product_id: bait.id, match_type: 'product', limit_type: 'min_interval_days', limit_value: 365, limit_unit: 'days', severity: 'hard_block' });
    try {
      await earlier(f, bait.id, 'Quarterly Pest Control', jan1());
      const input = { serviceId: f.serviceId, idempotencyKey: randomUUID(), actor: { techRole: 'admin', technicianId: f.techId, technician: null }, body: body({ products: [
        product(f, { productId: strong.id, rate: 1.4, rateUnit: 'fl_oz', totalAmount: 1.4, amountUnit: 'fl_oz' }),
        product(f, { productId: exact.id, rate: 0.7346, rateUnit: 'fl_oz', totalAmount: 0.7346, amountUnit: 'fl_oz' }),
        product(f, { productId: mix.id, rate: 2, rateUnit: 'fl_oz/gal', totalAmount: 2, amountUnit: 'fl_oz' }),
        product(f, { productId: site.id, rate: 2, rateUnit: 'fl_oz', totalAmount: 2, amountUnit: 'fl_oz' }),
        product(f, { productId: band.id, rate: 1.5, rateUnit: 'fl_oz/gal', totalAmount: 2, amountUnit: 'fl_oz' }),
        { ...product(f, { productId: typed.id, totalAmount: 4, amountUnit: 'fl_oz', areaValue: 2000, areaUnit: 'sqft' }), rate: null, rateUnit: null },
        product(f, { productId: tank.id, rate: 4, rateUnit: 'oz', totalAmount: 4, amountUnit: 'oz' }),
        product(f, { productId: bait.id, rate: 1, rateUnit: 'lb', totalAmount: 1, amountUnit: 'lb' }),
      ] }) };
      const { completeScheduledService } = require('../services/complete-scheduled-service');
      expect((await completeScheduledService(input)).status).toBe(200);
      const rung = await labelBells(f);
      expect(rung.map((row) => row.metadata.limitType).sort()).toEqual([...Array(5).fill('label_rate'), 'min_interval_days']);
      expect(rung.filter((row) => row.metadata.limitType === 'label_rate').map((row) => row.metadata.productId).sort()).toEqual([strong.id, mix.id, site.id, band.id, typed.id].sort());
      expect(rung.find((row) => row.metadata.productId === mix.id).detail).toMatch(/2 fl oz a gallon is over the label maximum of 1 fl oz a gallon/);
      await mockPg('service_completion_attempts').where({ service_id: f.serviceId }).update({ status: 'side_effects_pending' });
      expect((await completeScheduledService(input)).status).toBe(200);
      expect(await labelBells(f)).toHaveLength(6);
    } finally {
      await cleanup(f);
      await mockPg('product_limits').where({ product_id: bait.id }).del();
      await mockPg('products_catalog').whereIn('id', [strong.id, exact.id, mix.id, site.id, band.id, typed.id, tank.id, bait.id]).del();
    }
  });

  test.each([[3, 0], [4, 1]])('Taurus on a home with %i earlier applications this year: %i alert', async (before, alerts) => {
    const f = await seedLawnVisit({ priorApplications: 0 });
    await visitOf(f, 'Quarterly Pest Control');
    const taurus = await catalogRow(f, { name: 'Taurus SC' });
    await mockPg('products_catalog').where({ id: taurus.id }).update({ epa_reg_number: '53883-279' });
    try {
      for (let i = 0; i < before; i += 1) await earlier(f, taurus.id, 'Quarterly Pest Control', jan1(), { dilution_rate: '0.03%' });
      expect((await complete(f, { products: [product(f, { productId: taurus.id, rate: 0.4, rateUnit: 'fl_oz/gal', totalAmount: 1.6, amountUnit: 'fl_oz', dilutionRate: '0.03%' })] })).status).toBe(200);
      expect((await labelBells(f)).map((row) => row.title)).toEqual(alerts ? ['Schedule — review fipronil used at a home this year'] : []);
    } finally { await cleanup(f); await mockPg('products_catalog').where({ id: taurus.id }).del(); }
  });

  test('Zylam a fourth time this year on the beds rings; a product not for the grass on file rings on a lawn visit; an ordinary visit rings nothing', async () => {
    const f = await seedLawnVisit({ priorApplications: 0 });
    const g = await seedLawnVisit({ priorApplications: 0 });
    const h = await seedLawnVisit({ priorApplications: 0 });
    const zylam = await catalogRow(f, { name: 'Zylam Liquid', active_ingredient: 'Dinotefuran 10%' });
    const drive = await catalogRow(g, { name: 'Drive XLR8', category: 'herbicide' });
    try {
      await visitOf(f, 'Tree & Shrub Care');
      for (let i = 0; i < 3; i += 1) await earlier(f, zylam.id, 'Tree & Shrub Care', jan1(), { quantity_applied: 1, quantity_unit: 'fl_oz' });
      expect((await complete(f, { products: [product(f, { productId: zylam.id, rate: 1, rateUnit: 'fl_oz', totalAmount: 1, amountUnit: 'fl_oz' })] })).status).toBe(200);
      const [beds] = await mockPg('notifications').whereRaw("metadata->>'customerId' = ? and metadata->>'limitType' = 'yearly_neonic'", [f.customerId]);
      expect(beds.metadata.message).toBe('Zylam was applied 4 times this year. The label allows 3.');
      // No bed area on file: the yearly amount is unknown, and that is said.
      expect((await labelBells(f)).map((row) => row.metadata.code).sort()).toEqual(['application_limit_check_unavailable', 'yearly_neonic_warning']);
      for (const [lawn, grass] of [[g, 'st_augustine'], [h, 'bermuda']]) {
        await mockPg('customer_turf_profiles').insert({ customer_id: lawn.customerId, active: true, lawn_sqft: 1000, grass_type: grass });
        expect((await complete(lawn, { products: [product(lawn, { productId: drive.id, rate: 1, rateUnit: 'fl_oz' })] })).status).toBe(200);
      }
      expect((await labelBells(g)).map((row) => row.metadata.limitType)).toEqual(['wrong_grass']);
      expect(await labelBells(h)).toEqual([]);
    } finally {
      for (const one of [f, g, h]) { await mockPg('customer_turf_profiles').where({ customer_id: one.customerId }).del(); await cleanup(one); }
      await mockPg('products_catalog').whereIn('id', [zylam.id, drive.id]).del();
    }
  });

  test('a lawn visit with no plan and no turf profile: nitrogen during its own city\'s ban rings; a ban that could not be read says so', async () => {
    delete process.env.GATE_LAWN_V13;
    const f = await seedLawnVisit({ priorApplications: 0 });
    const g = await seedLawnVisit({ priorApplications: 0 });
    const feed = await catalogRow(f, { name: 'Fixture Feed', category: 'fertilizer', analysis_n: 46 });
    const [rule] = await mockPg('municipality_ordinances').insert({ jurisdiction_name: `Fixture Town ${f.serviceKey}`, jurisdiction_type: 'city', city: `Town ${f.serviceKey}`, restricted_start_month: 1, restricted_start_day: 1,
      restricted_end_month: 12, restricted_end_day: 31, restricted_nitrogen: true, source_url: 'https://example.invalid', source_name: 'Fixture', source_checked_at: '2026-01-01' }).returning('*');
    const feeding = (one) => complete(one, { products: [product(one, { productId: feed.id, rate: 1, rateUnit: 'lb', totalAmount: 1, amountUnit: 'lb' })] });
    try {
      for (const one of [f, g]) await mockPg('scheduled_services').where({ id: one.serviceId }).update({ service_address_line1: '100 Fixture Street', service_address_city: `Town ${f.serviceKey}`, service_address_zip: '34201' });
      expect((await feeding(f)).status).toBe(200);
      expect((await labelBells(f)).map((row) => row.metadata.limitType)).toEqual(['product_ban']);
      const real = mockPg;
      const execute = real.client._query;
      jest.spyOn(real.client, '_query').mockImplementation(function failOrdinances(connection, query) {
        return query.sql.includes('from "municipality_ordinances"') ? Promise.reject(new Error('synthetic')) : execute.call(this, connection, query);
      });
      expect((await feeding(g)).status).toBe(200);
      jest.restoreAllMocks();
      expect((await labelBells(g)).map((row) => row.metadata.code)).toEqual(['application_limit_check_unavailable']);
    } finally {
      await cleanup(f); await cleanup(g);
      await mockPg('municipality_ordinances').where({ id: rule.id }).del();
      await mockPg('products_catalog').where({ id: feed.id }).del();
    }
  });

  test('nitrogen recorded during a local ban, past the yearly nitrogen: one alert each, and a replay raises none', async () => {
    delete process.env.GATE_LAWN_V13;
    const f = await seedLawnVisit({ priorApplications: 0 });
    const [feed] = await mockPg('products_catalog').insert({ name: `Fixture Feed ${f.serviceKey}`, category: 'fertilizer', analysis_n: 46 }).returning('*');
    const [rule] = await mockPg('municipality_ordinances').insert({ jurisdiction_name: `Fixture City ${f.serviceKey}`, jurisdiction_type: 'city', city: 'Fixture City', restricted_start_month: 1, restricted_start_day: 1,
      restricted_end_month: 12, restricted_end_day: 31, restricted_nitrogen: true, source_url: 'https://example.invalid', source_name: 'Fixture', source_checked_at: '2026-01-01' }).returning('*');
    try {
      await mockPg('customers').where({ id: f.customerId }).update({ waveguard_tier: 'Gold', city: 'Fixture City' });
      await mockPg('customer_turf_profiles').insert({ customer_id: f.customerId, active: true, lawn_sqft: 1000, municipality: 'Fixture City', annual_n_budget_target: 0.1 });
      const { completeScheduledService } = require('../services/complete-scheduled-service');
      const input = { serviceId: f.serviceId, idempotencyKey: randomUUID(), actor: { techRole: 'admin', technicianId: f.techId, technician: null },
        body: body({ products: [product(f, { productId: feed.id, rate: 1, rateUnit: 'lb', totalAmount: 1, amountUnit: 'lb' })] }) };
      const rung = () => mockPg('notifications').whereRaw("metadata->>'customerId' = ?", [f.customerId]).whereRaw("metadata->>'limitType' in ('product_ban', 'yearly_nitrogen')").orderByRaw("metadata->>'limitType'");
      expect((await completeScheduledService(input)).status).toBe(200);
      expect((await rung()).map((row) => row.title)).toEqual(['Schedule — review a product used during a ban', 'Schedule — review yearly nitrogen on a lawn']);
      expect((await rung())[1].metadata.pounds).toMatchObject({ added: '0.46', limit: 0.1 });
      await mockPg('service_completion_attempts').where({ service_id: f.serviceId }).update({ status: 'side_effects_pending' });
      expect((await completeScheduledService(input)).status).toBe(200);
      expect(await rung()).toHaveLength(2);
    } finally {
      await mockPg('municipality_ordinances').where({ id: rule.id }).del();
      await mockPg('customer_turf_profiles').where({ customer_id: f.customerId }).del().catch(() => {});
      await cleanup(f);
      await mockPg('products_catalog').where({ id: feed.id }).del().catch(() => {});
    }
  });

  test('more than 200 raw products is a 400 before any write', async () => {
    const f = await seedLawnVisit({ priorApplications: 0 });
    try {
      const out = await complete(f, { products: Array.from({ length: 201 }, () => product(f)) });
      expect(out).toMatchObject({ status: 400, body: { code: 'too_many_submitted_products', max: 200 } });
      expect(await mockPg('service_records').where({ customer_id: f.customerId, scheduled_service_id: f.serviceId })).toHaveLength(0);
      expect(await mockPg('scheduled_services').where({ id: f.serviceId }).first('status')).toMatchObject({ status: 'confirmed' });
    } finally { await cleanup(f); }
  });
});
