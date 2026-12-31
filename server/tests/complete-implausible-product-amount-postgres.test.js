/**
 * Owner 2026-11-26: a product amount no visit uses (a FIXED per-dimension limit, no usage history read) never stops a completion,
 * for a technician or an admin: the line is recorded, stock is left alone, the saved line is flagged not_deducted_implausible and
 * the office is alerted. A malformed amount is still a 400 for every role. A same-key replay of a committed completion is never
 * judged again and replays the success.
 * Runs the real completeScheduledService against a private migrated clone (wiring copied from
 * complete-scheduled-service-first-visit-rating-default-postgres.test.js).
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
const { randomUUID } = require('crypto');

// Private clone only: this worktree's own waves_qa_implausible_20261031 or CI's isolated waves_test.
// The literal line below is the marker the CI "DB-gated suites" step greps for.
const SKIP = !process.env.DATABASE_URL;
const testUrl = process.env.DATABASE_URL;
if (testUrl) {
  const url = new URL(testUrl);
  const localHost = ['localhost', '127.0.0.1'].includes(url.hostname);
  const ownedQA = localHost && url.pathname === '/waves_qa_implausible_20261031';
  const ci = localHost && process.env.CI === 'true' && url.pathname === '/waves_test';
  if (!ownedQA && !ci) {
    throw new Error('Implausible-amount Postgres tests require this worktree\'s own waves_qa_implausible_20261031 or CI\'s waves_test.');
  }
}
const connection = testUrl;
const postgres = SKIP ? describe.skip : describe;
let mockPg;
jest.setTimeout(90000);

async function seedPestVisit({ addOnKey = null, productName = null, category = 'herbicide', inventoryUnit = 'lb', analysisN = null, lawnSqft = null } = {}) {
  const { etDateString } = require('../utils/datetime-et');
  const f = { customerId: randomUUID(), techId: randomUUID(), catalogId: randomUUID(), serviceId: randomUUID(), productId: randomUUID(),
    serviceKey: `fixture_pest_${randomUUID().slice(0, 8)}` };
  await mockPg('customers').insert({ id: f.customerId, first_name: 'Fixture', last_name: 'Implausible', phone: testPhone(),
    email: `${f.customerId}@example.invalid`, property_type: 'residential', autopay_enabled: false });
  await mockPg('technicians').insert({ id: f.techId, name: 'Fixture Technician', role: 'technician', active: true });
  await mockPg('services').insert({ id: f.catalogId, name: `Fixture General Pest Control ${f.serviceKey}`, service_key: f.serviceKey, is_active: true });
  await mockPg('products_catalog').insert({ id: f.productId, name: productName || `Fixture Celsius WG ${f.serviceKey}`, category, active: true,
    inventory_on_hand: 500, inventory_unit: inventoryUnit, ...(analysisN != null ? { analysis_n: analysisN } : {}) });
  if (lawnSqft != null) await mockPg('customer_turf_profiles').insert({ customer_id: f.customerId, grass_type: 'st_augustine', county: 'Sarasota', active: true, lawn_sqft: lawnSqft });
  await mockPg('scheduled_services').insert({ id: f.serviceId, customer_id: f.customerId, technician_id: f.techId, service_id: f.catalogId,
    service_type: `Fixture General Pest Control ${f.serviceKey}`, scheduled_date: etDateString(), window_start: '09:00', window_end: '10:00', status: 'confirmed',
    estimated_price: 0, estimated_duration_minutes: 60, create_invoice_on_complete: false,
    ...(addOnKey ? { service_key_snapshot: addOnKey } : {}) });
  return f;
}

async function cleanup(f) {
  await mockPg('property_nutrient_ledger').where({ customer_id: f.customerId }).del().catch(() => {});
  await mockPg('customer_turf_profiles').where({ customer_id: f.customerId }).del().catch(() => {});
  await mockPg('product_inventory_movements').where('product_id', f.productId).del().catch(() => {});
  await mockPg('service_completion_attempts').where('service_id', f.serviceId).del().catch(() => {});
  const records = await mockPg('service_records').where({ customer_id: f.customerId }).select('id').catch(() => []);
  for (const r of records) await mockPg('service_products').where('service_record_id', r.id).del().catch(() => {});
  await mockPg('invoices').where({ customer_id: f.customerId }).update({ service_record_id: null }).catch(() => {});
  await mockPg('service_records').where({ customer_id: f.customerId }).del().catch(() => {});
  await mockPg('invoices').where({ customer_id: f.customerId }).del().catch(() => {});
  await mockPg('scheduled_services').where({ id: f.serviceId }).del().catch(() => {});
  await mockPg('products_catalog').where({ id: f.productId }).del().catch(() => {});
  await mockPg('technicians').where({ id: f.techId }).del().catch(() => {});
  await mockPg('services').where({ id: f.catalogId }).del().catch(() => {});
  await mockPg('customers').where({ id: f.customerId }).del().catch(() => {});
}

const bodyFor = (f, totalAmount) => ({
  customerRecap: 'Visit closed out.', visitOutcome: 'completed', areasServiced: [], sendCompletionSms: false, requestReview: false,
  products: [{ productId: f.productId, name: 'Celsius WG', totalAmount, amountUnit: 'lb' }],
});

async function complete(f, { role, totalAmount, key = randomUUID() }) {
  const { completeScheduledService } = require('../services/complete-scheduled-service');
  return completeScheduledService({ serviceId: f.serviceId, idempotencyKey: key,
    actor: { techRole: role, technicianId: f.techId, technician: null }, body: bodyFor(f, totalAmount) });
}

const writesFor = async (f) => ({
  records: (await mockPg('service_records').where({ customer_id: f.customerId })).length,
  serviceProducts: Number((await mockPg('service_products as sp').join('service_records as sr', 'sr.id', 'sp.service_record_id').where('sr.customer_id', f.customerId).count('* as n').first()).n),
  ownMovements: Number((await mockPg('product_inventory_movements').where({ product_id: f.productId, service_record_id: null }).count('* as n').first()).n),
  allMovements: Number((await mockPg('product_inventory_movements').where({ product_id: f.productId }).count('* as n').first()).n),
  stock: Number((await mockPg('products_catalog').where({ id: f.productId }).first()).inventory_on_hand),
});

postgres('technician implausible product amount', () => {
  beforeAll(async () => {
    process.env.DATA_HYGIENE_VAULT_KEY = 'synthetic-visit-summary-test-key';
    mockPg = knex({ client: 'pg', connection, pool: { min: 0, max: 4 } });
  });
  afterAll(async () => { if (mockPg) await mockPg.destroy(); });

  const savedDeductions = async (f) => {
    const notes = (await mockPg('service_records').where({ customer_id: f.customerId }).first('structured_notes')).structured_notes;
    return (typeof notes === 'string' ? JSON.parse(notes) : notes).inventoryDeductions;
  };

  test('a technician over-ceiling submit completes (owner 2026-11-26): line recorded, stock untouched, line flagged', async () => {
    const f = await seedPestVisit();
    try {
      // 406 lb against 500 on hand: over the 100 lb ceiling although the shelf could cover it. Flagged all the same.
      const out = await complete(f, { role: 'technician', totalAmount: 406 });
      expect(out.status).toBe(200);
      expect(await writesFor(f)).toMatchObject({ records: 1, serviceProducts: 1, allMovements: 0, stock: 500 });
      expect(await savedDeductions(f)).toEqual([expect.objectContaining({ productId: f.productId, amount: 406, amountUnit: 'lb', status: 'not_deducted_implausible' })]);
    } finally { await cleanup(f); }
  });

  test('an under-ceiling technician submit is unchanged', async () => {
    const f = await seedPestVisit();
    try {
      expect((await complete(f, { role: 'technician', totalAmount: 100 })).status).toBe(200);
      expect(await writesFor(f)).toMatchObject({ records: 1, serviceProducts: 1, allMovements: 1, stock: 400 });
    } finally { await cleanup(f); }
  });

  const nutrientRows = async (f) => Number((await mockPg('property_nutrient_ledger').where({ customer_id: f.customerId }).count('* as n').first()).n);

  test('50,000 lb of a 20% N product on 1,000 sq ft (10,000 lb N per 1,000) completes flagged and writes no nutrient row', async () => {
    const f = await seedPestVisit({ analysisN: 20, lawnSqft: 1000 });
    try {
      const out = await complete(f, { role: 'technician', totalAmount: 50000 });
      expect(out.status).toBe(200);
      expect(await writesFor(f)).toMatchObject({ records: 1, serviceProducts: 1, allMovements: 0, stock: 500 });
      expect(await nutrientRows(f)).toBe(0);
      expect(await savedDeductions(f)).toEqual([expect.objectContaining({ status: 'not_deducted_implausible', amount: 50000 })]);
      // The annual nutrient fallback (service products with no ledger row) must not count the flagged line as 10,000 lb N.
      const { calculateNutrientLedger } = require('../services/waveguard-plan-engine');
      const catalogRows = await mockPg('products_catalog').where({ id: f.productId }).select('*');
      const annual = await calculateNutrientLedger(mockPg, f.customerId, catalogRows, 1000, new Date(), { strict: true });
      expect(annual).toMatchObject({ totalN: 0, nApplied: 0 });
    } finally { await cleanup(f); }
  });

  test('an UNflagged line whose per-1,000 rate cannot be stored (50 lb of a 20% N product on a 1 sq ft lawn) completes without a nutrient row, never a rollback', async () => {
    const f = await seedPestVisit({ analysisN: 20, lawnSqft: 1 });
    try {
      const out = await complete(f, { role: 'technician', totalAmount: 50 });
      expect(out.status).toBe(200);
      expect(await writesFor(f)).toMatchObject({ records: 1, serviceProducts: 1, allMovements: 1, stock: 450 });
      expect(await nutrientRows(f)).toBe(0);
    } finally { await cleanup(f); }
  });

  // service_products.total_amount (and the FDACS ledger's quantity_applied) is NUMERIC(8,3): 99999.999 is the most it stores.
  test('the column maximum 99999.999 lb completes flagged for a technician; 100000 lb is a 400 with nothing written and the claim released', async () => {
    const f = await seedPestVisit();
    try {
      const over = await complete(f, { role: 'technician', totalAmount: 100000 });
      expect(over.status).toBe(400);
      expect(over.body).toMatchObject({ code: 'PRODUCT_AMOUNT_TOO_LARGE', productId: f.productId });
      expect(await writesFor(f)).toEqual({ records: 0, serviceProducts: 0, ownMovements: 0, allMovements: 0, stock: 500 });
      const attempts = await mockPg('service_completion_attempts').where('service_id', f.serviceId);
      expect(attempts.every((a) => a.status === 'failed')).toBe(true);
      const atMax = await complete(f, { role: 'technician', totalAmount: 99999.999 });
      expect(atMax.status).toBe(200);
      expect(await writesFor(f)).toMatchObject({ records: 1, serviceProducts: 1, allMovements: 0, stock: 500 });
      expect(await savedDeductions(f)).toEqual([expect.objectContaining({ amount: 99999.999, status: 'not_deducted_implausible' })]);
      // The flagged line carries the service product it was recorded on: job costing skips it by that id, never by a rounded amount.
      const sp = await mockPg('service_products as sp').join('service_records as sr', 'sr.id', 'sp.service_record_id').where('sr.customer_id', f.customerId).first('sp.id');
      expect((await savedDeductions(f))[0].serviceProductId).toBe(sp.id);
    } finally { await cleanup(f); }
  });

  test('406.0005 lb is stored as 406.001 and its flagged line costs nothing: job costing skips it by service product', async () => {
    const f = await seedPestVisit();
    try {
      const out = await complete(f, { role: 'technician', totalAmount: 406.0005 });
      expect(out.status).toBe(200);
      const record = await mockPg('service_records').where({ customer_id: f.customerId }).first('id', 'structured_notes');
      const ledger = await mockPg('property_application_history').where({ service_record_id: record.id }).first('quantity_applied');
      expect(Number(ledger.quantity_applied)).toBe(406.001);
      const { calcProductsCost } = require('../services/job-costing');
      // The visit's yard-sign kit is the only cost (owner 2026-12-29: it comes off every visit).
      const kit = await mockPg('product_inventory_movements').where({ service_record_id: record.id }).whereNot({ product_id: f.productId }).sum('cost_used as cost').first();
      expect((await calcProductsCost(mockPg, record.id, record.structured_notes)).productsCost).toBeCloseTo(Number(kit.cost), 2);
    } finally { await cleanup(f); }
  });

  test('a technician and an admin over the ceiling take the same path: the same flagged line and the same untouched stock', async () => {
    const saved = {};
    for (const role of ['technician', 'admin']) {
      const f = await seedPestVisit();
      try {
        expect((await complete(f, { role, totalAmount: 600 })).status).toBe(200);
        saved[role] = { writes: await writesFor(f), lines: (await savedDeductions(f)).map(({ status, amount, amountUnit }) => ({ status, amount, amountUnit })) };
      } finally { await cleanup(f); }
    }
    expect(saved.technician).toEqual(saved.admin);
  });

  test('an admin over-ceiling submit keeps the advisory path: line recorded, stock untouched', async () => {
    const f = await seedPestVisit();
    try {
      const out = await complete(f, { role: 'admin', totalAmount: 600 });
      expect(out.status).toBe(200);
      expect(await writesFor(f)).toMatchObject({ records: 1, serviceProducts: 1, allMovements: 0, stock: 500 });
      // The flagged line is saved with its amount: job costing binds its exclusion to exactly that product, amount and unit.
      const notes = (await mockPg('service_records').where({ customer_id: f.customerId }).first('structured_notes')).structured_notes;
      const saved = typeof notes === 'string' ? JSON.parse(notes) : notes;
      expect(saved.inventoryDeductions).toEqual([expect.objectContaining({ productId: f.productId, amount: 600, amountUnit: 'lb', status: 'not_deducted_implausible' })]);
    } finally { await cleanup(f); }
  });

  test('200 spellings of one product id at 100 lb each complete for a technician (never refused), and stock never goes below zero', async () => {
    const f = await seedPestVisit();
    try {
      const { completeScheduledService } = require('../services/complete-scheduled-service');
      const spellings = [f.productId, ` ${f.productId.toUpperCase()}`, `${f.productId}\t`, `  ${f.productId.toUpperCase()}  `];
      const products = Array.from({ length: 200 }, (_v, i) => ({ productId: spellings[i % 4], totalAmount: 100, amountUnit: 'lb' }));
      const out = await completeScheduledService({ serviceId: f.serviceId, idempotencyKey: randomUUID(),
        actor: { techRole: 'technician', technicianId: f.techId, technician: null },
        body: { ...bodyFor(f, 1), products } });
      expect(out.status).toBe(200);
      expect((await writesFor(f)).stock).toBeGreaterThanOrEqual(0);
    } finally { await cleanup(f); }
  });

  test('the written row and its movement carry the canonical product id however the id was spelled', async () => {
    const f = await seedPestVisit();
    try {
      const { completeScheduledService } = require('../services/complete-scheduled-service');
      const out = await completeScheduledService({ serviceId: f.serviceId, idempotencyKey: randomUUID(),
        actor: { techRole: 'technician', technicianId: f.techId, technician: null },
        body: { ...bodyFor(f, 1), products: [{ productId: `  ${f.productId.toUpperCase()} `, totalAmount: 5, amountUnit: 'lb' }] } });
      expect(out.status).toBe(200);
      const row = await mockPg('service_products as sp').join('service_records as sr', 'sr.id', 'sp.service_record_id').where('sr.customer_id', f.customerId).first('sp.product_id');
      expect(row.product_id).toBe(f.productId);
      expect(await writesFor(f)).toMatchObject({ serviceProducts: 1, allMovements: 1, stock: 495 });
    } finally { await cleanup(f); }
  });

  test('a blank stock unit does not split a product: 60 lb + 960 oz (120 lb) completes for a technician and stock never goes below zero', async () => {
    const f = await seedPestVisit({ inventoryUnit: null });
    try {
      const { completeScheduledService } = require('../services/complete-scheduled-service');
      const send = (lines) => completeScheduledService({ serviceId: f.serviceId, idempotencyKey: randomUUID(),
        actor: { techRole: 'technician', technicianId: f.techId, technician: null },
        body: { ...bodyFor(f, 1), products: lines.map(([totalAmount, amountUnit], i) => ({ productId: i ? f.productId.toUpperCase() : f.productId, totalAmount, amountUnit })) } });
      const over = await send([[60, 'lb'], [960, 'oz']]);
      expect(over.status).toBe(200);
      expect((await writesFor(f)).stock).toBeGreaterThanOrEqual(0);
    } finally { await cleanup(f); }
  });

  // A chemical area add-on visit: the add-on tags are resolved from the product lines at intake, and again under the row lock
  // (the visit_identity_changed recheck), so both must see the same id spelling.
  const addOnLine = (f, productId) => ({ productId, name: 'Topchoice Granular Insecticide', totalAmount: 2, amountUnit: 'lb',
    rate: 2, rateUnit: 'lb', areaValue: 1000, areaUnit: 'sqft', applicationMethod: 'granular_broadcast' });

  test('a chemical add-on line with an upper-case, padded product id completes and is recorded under the canonical id', async () => {
    const f = await seedPestVisit({ addOnKey: 'area_addon_fire_ant_yard', category: 'insecticide', productName: `Topchoice Granular Insecticide ${randomUUID().slice(0, 8)}` });
    try {
      const { completeScheduledService } = require('../services/complete-scheduled-service');
      const out = await completeScheduledService({ serviceId: f.serviceId, idempotencyKey: randomUUID(),
        actor: { techRole: 'technician', technicianId: f.techId, technician: null },
        body: { ...bodyFor(f, 1), products: [addOnLine(f, `  ${f.productId.toUpperCase()} `)] } });
      expect(out.status).toBe(200);
      const row = await mockPg('service_products as sp').join('service_records as sr', 'sr.id', 'sp.service_record_id').where('sr.customer_id', f.customerId)
        .first('sp.product_id', 'sp.area_addon_key');
      expect(row).toMatchObject({ product_id: f.productId, area_addon_key: 'area_addon_fire_ant_yard' });
      expect(await writesFor(f)).toMatchObject({ serviceProducts: 1, allMovements: 1, stock: 498 });
    } finally { await cleanup(f); }
  });

  test('the request hash is taken over the ids as submitted: an identical retry replays, and the stored hash is the one an older build stored', async () => {
    const f = await seedPestVisit();
    try {
      const { completeScheduledService } = require('../services/complete-scheduled-service');
      const { hashCompletionRequest } = require('../services/completion-attempts');
      const body = { ...bodyFor(f, 1), products: [{ productId: ` ${f.productId.toUpperCase()}`, name: 'Celsius WG', totalAmount: 3, amountUnit: 'lb' }] };
      const key = randomUUID();
      const send = () => completeScheduledService({ serviceId: f.serviceId, idempotencyKey: key,
        actor: { techRole: 'technician', technicianId: f.techId, technician: null }, body: structuredClone(body) });
      const submittedHash = hashCompletionRequest(structuredClone(body));
      const first = await send();
      expect(first.status).toBe(200);
      const attempt = await mockPg('service_completion_attempts').where({ service_id: f.serviceId, idempotency_key: key }).first();
      expect(attempt.request_hash).toBe(submittedHash);
      const retry = await send();
      expect(retry.status).toBe(200);
      expect(retry.body).toMatchObject({ replayed: true, serviceRecordId: first.body.serviceRecordId });
    } finally { await cleanup(f); }
  });

  test('a malformed amount is a 400 for a technician and an admin, with nothing written and the claim released', async () => {
    for (const role of ['technician', 'admin']) {
      const f = await seedPestVisit();
      try {
        const out = await complete(f, { role, totalAmount: '99999junk' });
        expect(out.status).toBe(400);
        expect(out.body).toMatchObject({ code: 'INVALID_PRODUCT_AMOUNT' });
        expect(await writesFor(f)).toEqual({ records: 0, serviceProducts: 0, ownMovements: 0, allMovements: 0, stock: 500 });
        const attempts = await mockPg('service_completion_attempts').where('service_id', f.serviceId);
        expect(attempts.every((a) => a.status === 'failed')).toBe(true);
      } finally { await cleanup(f); }
    }
  });

  test('a numeric string amount is stored as that number', async () => {
    const f = await seedPestVisit();
    try {
      expect((await complete(f, { role: 'technician', totalAmount: '12.5' })).status).toBe(200);
      const row = await mockPg('service_products as sp').join('service_records as sr', 'sr.id', 'sp.service_record_id').where('sr.customer_id', f.customerId).first('sp.total_amount');
      expect(Number(row.total_amount)).toBe(12.5);
      expect((await writesFor(f)).stock).toBe(487.5);
    } finally { await cleanup(f); }
  });

  test('an identical retry of a committed completion replays the success (a replay is never judged again)', async () => {
    const f = await seedPestVisit();
    try {
      const key = randomUUID();
      const first = await complete(f, { role: 'technician', totalAmount: 100, key });
      expect(first.status).toBe(200);
      const retry = await complete(f, { role: 'technician', totalAmount: 100, key });
      expect(retry.status).toBe(200);
      expect(retry.body).toMatchObject({ replayed: true, serviceRecordId: first.body.serviceRecordId });
      expect(await writesFor(f)).toMatchObject({ records: 1, serviceProducts: 1 });
    } finally { await cleanup(f); }
  });
});
