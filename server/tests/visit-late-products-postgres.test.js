/**
 * Products added, corrected or taken off after a pest or lawn visit was finished (owner 2026-12-30): written as the completion writes
 * them, on the visit's day; stock moves once and by the difference; the customer hears nothing.
 * Runs the real completeScheduledService, then the real save, against a private migrated clone.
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

// Private clone only: this worktree's own waves_qa_late_products_20261230 or CI's isolated waves_test.
// The literal line below is the marker the CI "DB-gated suites" step greps for.
const SKIP = !process.env.DATABASE_URL;
const testUrl = process.env.DATABASE_URL;
if (testUrl) {
  const url = new URL(testUrl);
  const localHost = ['localhost', '127.0.0.1'].includes(url.hostname);
  const ownedQA = localHost && url.pathname === '/waves_qa_late_products_20261230';
  const ci = localHost && process.env.CI === 'true' && url.pathname === '/waves_test';
  if (!ownedQA && !ci) {
    throw new Error('Late-products Postgres tests require this worktree\'s own waves_qa_late_products_20261230 or CI\'s waves_test.');
  }
}
const postgres = SKIP ? describe.skip : describe;
let mockPg;
jest.setTimeout(90000);

const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
const { sendTemplate } = require('../services/email-template-library');
const { enrollPostService } = require('../services/review-request');
const { chargeInvoiceWithSavedCard } = require('../services/stripe');
const { completeScheduledService } = require('../services/complete-scheduled-service');
const { readLateProducts, saveLateProducts } = require('../services/visit-late-products');
const { etDateString, addETDays, parseETDateTime } = require('../utils/datetime-et');

const num = (value) => (value == null ? null : Number(value));

async function seed({ line = 'pest', serviceType = null, category = null, products = {} } = {}) {
  const tag = randomUUID().slice(0, 8);
  const f = { customerId: randomUUID(), techId: randomUUID(), catalogId: randomUUID(), serviceId: randomUUID(), productIds: {} };
  const type = serviceType || (line === 'pest' ? `Fixture Quarterly Pest Control Service ${tag}` : `Fixture One-Time Lawn Care Service ${tag}`);
  await mockPg('customers').insert({ id: f.customerId, first_name: 'Fixture', last_name: 'Late', phone: testPhone(),
    email: `${f.customerId}@example.invalid`, property_type: 'residential', autopay_enabled: false });
  await mockPg('technicians').insert({ id: f.techId, name: 'Fixture Technician', role: 'technician', active: true, fl_applicator_license: 'JF-FIXTURE' });
  await mockPg('services').insert({ id: f.catalogId, name: type, service_key: `fixture_${tag}`, is_active: true,
    category: category || (line === 'pest' ? 'pest_control' : 'lawn_care') });
  if (line === 'lawn') {
    await mockPg('customer_turf_profiles').insert({ customer_id: f.customerId, grass_type: 'st_augustine', county: 'Sarasota', active: true, lawn_sqft: 5000 });
  }
  for (const [key, columns] of Object.entries({ first: {}, late: {}, ...products })) {
    f.productIds[key] = randomUUID();
    await mockPg('products_catalog').insert({ id: f.productIds[key], name: `Fixture ${key} ${tag}`, category: 'insecticide', active: true, tech_selectable: true,
      inventory_on_hand: 100, inventory_unit: 'fl_oz', cost_per_unit: 2, cost_unit: 'fl_oz', ...columns });
  }
  await mockPg('scheduled_services').insert({ id: f.serviceId, customer_id: f.customerId, technician_id: f.techId, service_id: f.catalogId,
    service_type: type, scheduled_date: etDateString(), window_start: '09:00', window_end: '10:00', status: 'confirmed',
    estimated_price: 0, estimated_duration_minutes: 60, create_invoice_on_complete: false });
  return f;
}

async function cleanup(f) {
  const ids = Object.values(f.productIds);
  const records = (await mockPg('service_records').where({ customer_id: f.customerId }).select('id')).map((row) => row.id);
  await mockPg('audit_log').whereIn('resource_id', records).del().catch(() => {});
  for (const table of ['property_nutrient_ledger', 'property_application_history', 'customer_turf_profiles']) await mockPg(table).where({ customer_id: f.customerId }).del();
  await mockPg('product_inventory_movements').whereIn('product_id', ids).orWhere({ scheduled_service_id: f.serviceId }).del();
  await mockPg('service_completion_attempts').where('service_id', f.serviceId).del().catch(() => {});
  await mockPg('service_products').whereIn('service_record_id', records).del();
  await mockPg('service_records').where({ customer_id: f.customerId }).del();
  await mockPg('scheduled_services').where({ id: f.serviceId }).del();
  await mockPg('products_catalog').whereIn('id', ids).del();
  await mockPg('activity_log').where({ customer_id: f.customerId }).del();
  await mockPg('technicians').where({ id: f.techId }).del();
  await mockPg('services').where({ id: f.catalogId }).del();
  await mockPg('customers').where({ id: f.customerId }).del();
}

const line = (f, key, totalAmount, more = {}) => ({ productId: f.productIds[key], totalAmount, amountUnit: 'fl_oz', ...more });

// Waits for the visit's cost too: the completion starts it without waiting, and it locks the visit and its record (a test
// that writes to them meanwhile can deadlock with it).
async function finish(f, products = []) {
  const cost = jest.spyOn(require('../services/job-costing'), 'calculateJobCost');
  const out = await completeScheduledService({ serviceId: f.serviceId, idempotencyKey: randomUUID(),
    actor: { techRole: 'admin', technicianId: f.techId, technician: null },
    body: { customerRecap: 'Visit closed out.', visitOutcome: 'completed', areasServiced: [], sendCompletionSms: false, requestReview: false, products } });
  await Promise.allSettled(cost.mock.results.map((run) => run.value));
  cost.mockRestore();
  expect(out.status).toBe(200);
}

// Moves the finished visit back: the products added now belong to that day.
async function moveBack(f, days) {
  const day = etDateString(addETDays(new Date(), -days));
  await mockPg('scheduled_services').where({ id: f.serviceId }).update({ scheduled_date: day, arrived_at: null, check_in_time: null, actual_start_time: null });
  await mockPg('service_records').where({ scheduled_service_id: f.serviceId }).update({ service_date: day, started_at: null });
  return day;
}

const admin = (f) => ({ id: f.techId, role: 'admin' });
async function save(f, body, more = {}) {
  const { version } = body.version ? body : await readLateProducts(f.serviceId);
  return saveLateProducts({ serviceId: f.serviceId, actor: admin(f), body: { version, saveKey: randomUUID(), ...body }, ...more });
}
const stock = async (f, key) => num((await mockPg('products_catalog').where({ id: f.productIds[key] }).first()).inventory_on_hand);
const record = (f) => mockPg('service_records').where({ scheduled_service_id: f.serviceId }).first();
const history = (f, key) => mockPg('property_application_history').where({ customer_id: f.customerId, product_id: f.productIds[key] });
const moves = (f, key) => mockPg('product_inventory_movements').where({ product_id: f.productIds[key] }).orderBy('created_at');
const visitProductCost = async (f) => {
  const { calcProductsCost } = require('../services/job-costing');
  const own = new Set(Object.values(f.productIds));
  const saved = await record(f);
  const { breakdown } = await calcProductsCost(mockPg, saved.id, saved.structured_notes);
  return breakdown.filter((row) => own.has(row.product_id)).reduce((sum, row) => sum + row.line, 0);
};

postgres('products saved on a finished visit', () => {
  let f;
  beforeAll(async () => {
    process.env.DATA_HYGIENE_VAULT_KEY = 'synthetic-visit-summary-test-key';
    mockPg = knex({ client: 'pg', connection: testUrl, pool: { min: 0, max: 6 } });
  });
  afterAll(async () => { if (mockPg) await mockPg.destroy(); });
  afterEach(async () => { if (f) await cleanup(f); f = null; });

  test('a product added later is written as the completion writes one, on the visit day', async () => {
    f = await seed();
    await finish(f, []);
    const day = await moveBack(f, 5);
    const view = await save(f, { products: [line(f, 'late', 4, { sprayedGallons: 2 })] });
    expect(view.products).toEqual([expect.objectContaining({ productId: f.productIds.late, totalAmount: 4, amountUnit: 'fl_oz', sprayedGallons: 2 })]);
    const [row] = await mockPg('service_products').where({ service_record_id: (await record(f)).id });
    expect(etDateString(row.applied_at)).toBe(day);
    const [ledger] = await history(f, 'late');
    expect(ledger).toMatchObject({ service_product_id: row.id, applicator_license: 'JF-FIXTURE', retracted_at: null });
    expect(ledger.application_date.toISOString().slice(0, 10)).toBe(day);
    expect(num(ledger.quantity_applied)).toBe(4);
    expect(await stock(f, 'late')).toBe(96);
    expect(await visitProductCost(f)).toBeCloseTo(8, 2);
  });

  test('the same save twice, and at the same moment, takes stock once', async () => {
    f = await seed();
    await finish(f, []);
    const { version } = await readLateProducts(f.serviceId);
    const body = { version, saveKey: randomUUID(), products: [line(f, 'late', 4)] };
    await Promise.all([save(f, body), save(f, body)]);
    await save(f, body);
    expect(await stock(f, 'late')).toBe(96);
    const { products } = await readLateProducts(f.serviceId);
    expect(products).toHaveLength(1);
    // Taken off since: the first save arriving late once more does not bring it back.
    await save(f, { removed: [products[0].id] });
    await save(f, body);
    await expect(save(f, { ...body, saveKey: randomUUID() })).rejects.toMatchObject({ code: 'products_changed' });
    expect(await stock(f, 'late')).toBe(100);
  });

  test('two people saving from the same screen: the second is refused with the lines as they are', async () => {
    f = await seed();
    await finish(f, []);
    const { version } = await readLateProducts(f.serviceId);
    const results = await Promise.allSettled([
      save(f, { version, products: [line(f, 'late', 4)] }), save(f, { version, products: [line(f, 'late', 7)] }),
    ]);
    const refused = results.filter((result) => result.status === 'rejected').map((result) => result.reason);
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ status: 409, code: 'products_changed' });
    expect(refused[0].extra.current.products).toHaveLength(1);
    const [{ totalAmount }] = (await readLateProducts(f.serviceId)).products;
    expect(await stock(f, 'late')).toBe(100 - totalAmount);
  });

  test('a corrected amount moves only the difference, and cost and history follow', async () => {
    f = await seed();
    await finish(f, [line(f, 'first', 3)]);
    const [{ id, productId }] = (await readLateProducts(f.serviceId)).products;
    await save(f, { products: [{ id, productId, totalAmount: 5 }] });
    expect(await stock(f, 'first')).toBe(95);
    await save(f, { products: [{ id, productId, totalAmount: 2 }] });
    expect(await stock(f, 'first')).toBe(98);
    expect(await visitProductCost(f)).toBeCloseTo(4, 2);
    const rows = await history(f, 'first');
    expect(rows).toHaveLength(1);
    expect(num(rows[0].quantity_applied)).toBe(2);
    expect(rows[0].service_product_id).toBe(id);
    const audits = await mockPg('audit_log').where({ resource_id: (await record(f)).id, action: 'visit.late_products_saved' }).orderBy('created_at');
    expect(audits).toHaveLength(2);
    expect(audits[0].actor_id).toBe(f.techId);
    expect(audits[0].metadata.changes[0]).toMatchObject({ change: 'edited', before: { totalAmount: 3 }, after: { totalAmount: 5 } });
  });

  test('a save that changes nothing writes nothing', async () => {
    f = await seed();
    await finish(f, [line(f, 'first', 3)]);
    const [{ id, productId }] = (await readLateProducts(f.serviceId)).products;
    await save(f, { products: [{ id, productId, totalAmount: 3 }] });
    expect(await moves(f, 'first')).toHaveLength(1);
  });

  test('a removed product gives back what it took, keeps a retracted history row, and can come back', async () => {
    f = await seed();
    await finish(f, [line(f, 'first', 3)]);
    const [{ id }] = (await readLateProducts(f.serviceId)).products;
    const empty = await save(f, { removed: [id] });
    expect(empty.products).toEqual([]);
    expect(await stock(f, 'first')).toBe(100);
    expect(await visitProductCost(f)).toBe(0);
    const [retracted] = await history(f, 'first');
    expect(retracted.retracted_at).toBeInstanceOf(Date);
    expect(retracted.retraction_reason).toBe('late_product_removed');
    await save(f, { products: [line(f, 'first', 6)] });
    const rows = await history(f, 'first');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: retracted.id, retracted_at: null });
    expect(num(rows[0].quantity_applied)).toBe(6);
    expect(await stock(f, 'first')).toBe(94);
  });

  test('a shortage alert closes on what the whole save left, never on the amount put back on the way', async () => {
    const alerts = jest.spyOn(require('../services/inventory-operations'), 'clearStockShortfallAlert').mockResolvedValue();
    f = await seed();
    await finish(f, [line(f, 'first', 3)]);
    const [{ id, productId }] = (await readLateProducts(f.serviceId)).products;
    await save(f, { products: [{ id, productId, totalAmount: 4 }] });
    expect(alerts).not.toHaveBeenCalled();
    await save(f, { products: [{ id, productId, totalAmount: 1 }] });
    expect(alerts.mock.calls.map(([, product, after]) => [product, after])).toEqual([[productId, 99]]);
    alerts.mockRestore();
  });

  test('a product counted after the visit keeps its count, on an add, a correction and a removal', async () => {
    f = await seed();
    await finish(f, [line(f, 'first', 3)]);
    await moveBack(f, 5);
    for (const key of ['first', 'late']) {
      await mockPg('products_catalog').where({ id: f.productIds[key] }).update({ inventory_on_hand: 50 });
      await mockPg('product_inventory_movements').insert({ product_id: f.productIds[key], movement_type: 'correction', quantity: -47, unit: 'fl_oz',
        stock_before: 97, stock_after: 50, metadata: { source: 'owner_count' } });
    }
    const [{ id, productId }] = (await readLateProducts(f.serviceId)).products;
    await save(f, { products: [{ id, productId, totalAmount: 9 }, line(f, 'late', 4)] });
    expect([await stock(f, 'first'), await stock(f, 'late')]).toEqual([50, 50]);
    expect(await visitProductCost(f)).toBeCloseTo(26, 2);
    await save(f, { removed: [id] });
    expect(await stock(f, 'first')).toBe(50);
    const { isCountCorrection } = require('../services/inventory-count-guard');
    expect((await moves(f, 'first')).filter(isCountCorrection)).toHaveLength(1);
  });

  test('a count later the same day holds, though the visit recorded no start', async () => {
    f = await seed();
    await finish(f, [line(f, 'first', 3)]);
    await mockPg('scheduled_services').where({ id: f.serviceId }).update({ arrived_at: null, check_in_time: null, actual_start_time: null });
    await mockPg('service_records').where({ scheduled_service_id: f.serviceId }).update({ started_at: null });
    for (const key of ['first', 'late']) {
      await mockPg('products_catalog').where({ id: f.productIds[key] }).update({ inventory_on_hand: 50 });
      await mockPg('product_inventory_movements').insert({ product_id: f.productIds[key], movement_type: 'correction', quantity: -47, unit: 'fl_oz',
        stock_before: 97, stock_after: 50, metadata: { source: 'owner_count' } });
    }
    const [{ id, productId }] = (await readLateProducts(f.serviceId)).products;
    // The visit was finished before the count, so a product nobody had entered was in it too.
    const { products } = await save(f, { products: [line(f, 'late', 4)] });
    expect(await stock(f, 'late')).toBe(50);
    await save(f, { products: [{ id: products.find((p) => p.productId === f.productIds.late).id, productId: f.productIds.late, totalAmount: 6 }] });
    expect(await stock(f, 'late')).toBe(50);
    for (const totalAmount of [9, 4]) {
      await save(f, { products: [{ id, productId, totalAmount }] });
      expect(await stock(f, 'first')).toBe(50);
    }
    await save(f, { removed: [id] });
    await save(f, { products: [line(f, 'first', 2)] });
    expect(await stock(f, 'first')).toBe(50);
  });

  test("with stock per truck a correction moves the visit's truck by the difference, and only a count of that truck holds it", async () => {
    f = await seed();
    const { rows: [{ now: startedAt }] } = await mockPg.raw('SELECT clock_timestamp() AS now');
    await finish(f, [line(f, 'first', 3)]);
    const [{ id, productId }] = (await readLateProducts(f.serviceId)).products;
    const onTruck = async () => {
      const products = await mockPg('products_catalog').where({ id: productId }).select('id', 'name', 'inventory_unit');
      return (await require('../services/truck-stock').amountsSinceStart({ technicianIds: [f.techId], products, startedAt }, mockPg))[0].amount;
    };
    expect(await onTruck()).toBe(-3);
    const count = (technicianId) => mockPg('product_inventory_movements').insert({ product_id: productId, technician_id: technicianId, movement_type: 'correction', quantity: 0,
      unit: 'fl_oz', stock_before: 97, stock_after: 97, metadata: { source: 'owner_count', truckId: randomUUID(), countedAt: new Date().toISOString() } });
    await count(null);
    await save(f, { products: [{ id, productId, totalAmount: 5 }] });
    expect([await stock(f, 'first'), await onTruck()]).toEqual([95, -5]);
    // The second truck starts with what is left: only the difference of a later correction is new to it.
    const [opening] = await mockPg('product_inventory_movements').insert({ product_id: productId, technician_id: f.techId, movement_type: 'truck_count', quantity: 95,
      unit: 'fl_oz', stock_before: 95, stock_after: 95, metadata: { source: 'truck_opening' } }).returning('*');
    await save(f, { products: [{ id, productId, totalAmount: 6 }] });
    expect([await stock(f, 'first'), await onTruck()]).toEqual([94, 94]);
    await mockPg('product_inventory_movements').where({ id: opening.id }).del();
    await count(f.techId);
    await save(f, { products: [{ id, productId, totalAmount: 9 }] });
    expect(await stock(f, 'first')).toBe(94);
  });

  // What a pest recap leaves (pest-recap.js): its lines deleted and written again without their amounts, the amount kept on the history.
  async function recapRewrites(f, { drop = false } = {}) {
    const [old] = await mockPg('service_products').where({ service_record_id: (await record(f)).id, product_id: f.productIds.first });
    const [ledger] = await history(f, 'first');
    await mockPg('service_products').where({ id: old.id }).del();
    if (drop) {
      await mockPg('property_application_history').where({ id: ledger.id }).update({ retracted_at: new Date(), retraction_reason: 'recap_deselected' });
      return null;
    }
    const id = randomUUID();
    await mockPg('service_products').insert({ ...old, id, total_amount: null, amount_unit: null, application_area: null, targets: [] });
    await mockPg('property_application_history').where({ id: ledger.id }).update({ service_product_id: id });
    return id;
  }

  test('a line a recap rewrote keeps its amount, and a corrected amount moves the difference from what its product took', async () => {
    f = await seed();
    await finish(f, [line(f, 'first', 3, { targets: ['ghost_ants'], applicationArea: 'Eaves' })]);
    const id = await recapRewrites(f);
    expect((await readLateProducts(f.serviceId)).products).toEqual([expect.objectContaining({ id, totalAmount: 3, amountUnit: 'fl_oz' })]);
    const facts = async () => (await history(f, 'first')).map((row) => [num(row.quantity_applied), row.quantity_unit, row.application_site, row.target_pest]);
    await save(f, { products: [{ id, productId: f.productIds.first, sprayedGallons: 2 }] });
    expect(await facts()).toEqual([[3, 'fl_oz', 'Eaves', 'ghost ants']]);
    expect(await stock(f, 'first')).toBe(97);
    await save(f, { products: [{ id, productId: f.productIds.first, totalAmount: 5 }] });
    expect(await facts()).toEqual([[5, 'fl_oz', 'Eaves', 'ghost ants']]);
    expect(await stock(f, 'first')).toBe(95);
    expect(await history(f, 'first')).toHaveLength(1);
  });

  test('a product the closeout had already taken by itself is taken once when somebody records it', async () => {
    f = await seed();
    await finish(f, []);
    await mockPg('product_inventory_movements').insert({ product_id: f.productIds.late, service_record_id: (await record(f)).id, scheduled_service_id: f.serviceId,
      movement_type: 'usage', quantity: -1, unit: 'fl_oz', stock_before: 100, stock_after: 99, unit_cost: 2, cost_used: 2, metadata: { source: 'completion_consumable' } });
    await mockPg('products_catalog').where({ id: f.productIds.late }).update({ inventory_on_hand: 99 });
    await save(f, { products: [line(f, 'late', 4)] });
    expect(await stock(f, 'late')).toBe(96);
    expect(await visitProductCost(f)).toBeCloseTo(8, 2);
  });

  test('added with no amount, what the closeout took by itself stands; an amount counts as the record keeps it', async () => {
    f = await seed();
    await finish(f, []);
    const { id } = await record(f);
    await mockPg('product_inventory_movements').insert({ product_id: f.productIds.late, service_record_id: id, scheduled_service_id: f.serviceId, movement_type: 'usage',
      quantity: 2, unit: 'fl_oz', cost_used: 2, stock_before: 100, stock_after: 98, metadata: { source: 'completion_consumable' } });
    await mockPg('products_catalog').where({ id: f.productIds.late }).update({ inventory_on_hand: 98 });
    await save(f, { products: [{ ...line(f, 'late', null), amountUnit: null }] });
    await save(f, { removed: [(await readLateProducts(f.serviceId)).products[0].id] });
    const { products: [late] } = await save(f, { products: [{ ...line(f, 'late', null), amountUnit: null }] });
    expect(await stock(f, 'late')).toBe(98);
    await expect(save(f, { products: [{ id: late.id, productId: late.productId, totalAmount: true, amountUnit: 'fl_oz' }] })).rejects.toThrow();
    await save(f, { products: [{ id: late.id, productId: late.productId, totalAmount: 1.23456, amountUnit: 'fl_oz' }] });
    expect([await stock(f, 'late'), (await readLateProducts(f.serviceId)).products[0].totalAmount]).toEqual([98.765, 1.235]);
  });

  test('a removed line whose history lost its link is still retracted', async () => {
    f = await seed();
    await finish(f, [line(f, 'first', 3)]);
    await mockPg('property_application_history').where({ customer_id: f.customerId }).update({ service_product_id: null });
    const [{ id }] = (await readLateProducts(f.serviceId)).products;
    await save(f, { removed: [id] });
    expect((await history(f, 'first')).map((row) => row.retraction_reason)).toEqual(['late_product_removed']);
  });

  test('a rate goes with the amount and the area it was for', async () => {
    f = await seed();
    await finish(f, [line(f, 'first', 3, { rate: 0.6, rateUnit: 'fl_oz', applicationMethod: 'granular_broadcast', areaValue: 5000, areaUnit: 'sqft' })]);
    const [{ id, productId, rate }] = (await readLateProducts(f.serviceId)).products;
    expect(rate).toBe(0.6);
    const kept = await save(f, { products: [{ id, productId, totalAmount: 3 }] });
    expect(kept.products[0].rate).toBe(0.6);
    expect((await save(f, { products: [{ id, productId, areaValue: 2500 }] })).products[0]).toMatchObject({ rate: null, areaValue: 2500 });
  });

  test('a product a recap dropped and the office adds back takes its stock and its cost once', async () => {
    f = await seed();
    await finish(f, [line(f, 'first', 3)]);
    await recapRewrites(f, { drop: true });
    await save(f, { products: [line(f, 'first', 4)] });
    expect(await stock(f, 'first')).toBe(96);
    expect(await visitProductCost(f)).toBeCloseTo(8, 2);
  });

  test('a correction changes the amount, the gallons and the area only; what was typed for the old amount goes; an older screen is refused', async () => {
    f = await seed();
    await finish(f, []);
    const sprayEntry = { entered: 'gallons', typed: ['gallons'], gallons: 2, estimatedSqft: null };
    const { products: [{ id, productId }], version } = await save(f, { products: [line(f, 'late', 4, { sprayedGallons: 2, sprayEntry, applicationArea: 'Eaves' })] });
    const same = await save(f, { products: [{ id, productId, applicationArea: 'Garage', targets: ['ants'], applicationMethod: 'bait_placement' }] });
    expect(same).toMatchObject({ version, products: [{ sprayedGallons: 2, sprayEntry, applicationArea: 'Eaves', targets: [] }] });
    const regallon = await save(f, { products: [{ id, productId, sprayedGallons: 3 }] });
    expect(regallon.products[0]).toMatchObject({ totalAmount: 4, sprayedGallons: 3, sprayEntry: null });
    expect(await stock(f, 'late')).toBe(96);
    await expect(save(f, { version, products: [{ id, productId, totalAmount: 9 }] })).rejects.toMatchObject({ code: 'products_changed' });
  });

  test('two lines of one product share its limit: a correction to one judges the other again', async () => {
    f = await seed({ products: { first: { inventory_unit: 'lb', cost_unit: 'lb', inventory_on_hand: 500 } } });
    const pounds = (totalAmount) => ({ productId: f.productIds.first, totalAmount, amountUnit: 'lb' });
    await finish(f, [pounds(60)]);
    const [host] = await mockPg('service_products').where({ service_record_id: (await record(f)).id });
    // The add-on's own line: 60 and 60 are over the 100 lb a visit may take, so neither takes stock until one is corrected.
    await mockPg('service_products').insert({ ...host, id: randomUUID(), area_addon_key: 'area_addon_fire_ant_yard' });
    await save(f, { products: [{ id: host.id, ...pounds(30) }] });
    expect(await stock(f, 'first')).toBe(410);
    await save(f, { products: [{ id: host.id, ...pounds(60) }] });
    expect(await stock(f, 'first')).toBe(500);
    const addOn = (await readLateProducts(f.serviceId)).products.find((row) => row.addOn);
    await expect(save(f, { removed: [addOn.id] })).rejects.toMatchObject({ code: 'add_on_product' });
    await expect(save(f, { products: [{ id: addOn.id, ...pounds(1) }] })).rejects.toMatchObject({ code: 'add_on_product' });
  });

  test('on a lawn visit the area recorded for it is what an amount is spread over, and a product left out then is applied now', async () => {
    f = await seed({ line: 'lawn', products: { bag: { category: 'fertilizer', inventory_unit: 'lb', cost_unit: 'lb', analysis_n: 20 } } });
    await finish(f, []);
    const { id: recordId } = await record(f);
    await mockPg('lawn_protocol_service_completions').where({ service_record_id: recordId }).del();
    const [{ id: completionId }] = await mockPg('lawn_protocol_service_completions')
      .insert({ service_record_id: recordId, scheduled_service_id: f.serviceId, customer_id: f.customerId, treated_sqft: 2500 }).returning('id');
    const actuals = () => mockPg('lawn_protocol_product_actuals').where({ lawn_protocol_service_completion_id: completionId });
    await mockPg('lawn_protocol_product_actuals').insert({ lawn_protocol_service_completion_id: completionId, product_id: f.productIds.bag,
      product_name: 'Fixture bag', status: 'skipped', planned_rate_per_1000: 5, planned_rate_unit: 'lb', skip_reason: 'none left' });
    await save(f, { products: [{ productId: f.productIds.bag, amountUnit: 'lb', totalAmount: 12.5, applicationMethod: 'granular_broadcast' }] });
    expect((await mockPg('property_nutrient_ledger').where({ customer_id: f.customerId })).map((row) => num(row.n_applied_per_1000))).toEqual([1]);
    const told = async () => (await actuals()).map((row) => [row.status, num(row.planned_rate_per_1000), num(row.actual_amount), row.skip_reason]);
    expect(await told()).toEqual([['applied', 5, 12.5, null]]);
    const planned = await mockPg('lawn_protocol_products').where({ default_in_plan: true }).first('id');
    if (planned) {
      await mockPg('lawn_protocol_product_actuals').where({ lawn_protocol_service_completion_id: completionId }).update({ protocol_product_id: planned.id });
      await save(f, { removed: [(await readLateProducts(f.serviceId)).products[0].id] });
      expect(await told()).toEqual([['skipped', 5, null, 'Taken off after the visit']]);
    }
    await mockPg('lawn_protocol_service_completions').where({ id: completionId }).del();
  });

  test('an amount never loses its unit, and stock counted in another kind of unit since is left alone', async () => {
    f = await seed();
    await finish(f, [line(f, 'first', 3)]);
    const [{ id, productId }] = (await readLateProducts(f.serviceId)).products;
    await expect(save(f, { products: [{ id, productId, amountUnit: null }] })).rejects.toMatchObject({ code: 'amount_required' });
    await expect(save(f, { products: [{ id, productId, totalAmount: 0.0004 }] })).rejects.toMatchObject({ code: 'amount_required' });
    expect(await stock(f, 'first')).toBe(97);
    await mockPg('products_catalog').where({ id: productId }).update({ inventory_unit: 'each', inventory_on_hand: 12 });
    await save(f, { products: [{ id, productId, totalAmount: 5 }] });
    expect(await stock(f, 'first')).toBe(12);
    expect((await readLateProducts(f.serviceId)).products[0].totalAmount).toBe(5);
    // The old amount's cost goes with it; the shelf, counted again since, does not move.
    const standing = async () => (await moves(f, 'first')).filter((row, _index, all) => row.movement_type === 'usage' && !all.some((undo) => undo.metadata?.undoOfMovementId === row.id));
    expect(await standing()).toEqual([]);
    await save(f, { products: [{ id, productId, totalAmount: 6, amountUnit: 'each' }] });
    expect((await standing()).map((row) => num(row.quantity))).toEqual([6]);
    await save(f, { products: [{ id, productId, totalAmount: 7, amountUnit: 'each' }] });
    const shelf = await stock(f, 'first');
    await mockPg('products_catalog').where({ id: productId }).update({ inventory_unit: 'fl_oz', inventory_on_hand: 50 });
    await save(f, { products: [{ id, productId, totalAmount: 4, amountUnit: 'fl_oz' }] });
    expect([shelf, await stock(f, 'first')]).toEqual([12, 50]);
    expect((await standing()).map((row) => num(row.quantity))).toEqual([4]);
    await save(f, { removed: [id] });
    expect(await standing()).toEqual([]);
  });

  test('a late product went down when the visit ended, when that is known; put back, it is not where it was before', async () => {
    f = await seed();
    await finish(f, []);
    const day = await moveBack(f, 5);
    const ended = parseETDateTime(`${day}T16:20`);
    await mockPg('scheduled_services').where({ id: f.serviceId }).update({ actual_end_time: ended });
    await save(f, { products: [line(f, 'late', 4)] });
    const [{ id }] = (await readLateProducts(f.serviceId)).products;
    expect((await mockPg('service_products').where({ id }).first()).applied_at).toEqual(ended);
    await mockPg('property_application_history').where({ service_product_id: id }).update({ treated_place: 'front_yard', treated_places: ['front_yard'] });
    await save(f, { removed: [id] });
    await save(f, { products: [line(f, 'late', 4)] });
    expect(await history(f, 'late')).toEqual([expect.objectContaining({ retracted_at: null, treated_place: null, treated_places: null })]);
  });

  test("an approved substitute answers for the protocol's own product, once", async () => {
    const { syncLateProductActuals, dropLateProductActuals } = require('../services/lawn-protocol-completion');
    const headway = await mockPg('lawn_protocol_products as lpp').join('products_catalog as pc', 'pc.id', 'lpp.product_id')
      .where('pc.name', 'ilike', 'Headway%').whereNot('pc.name', 'ilike', 'Headway G%').first('lpp.id', 'lpp.product_id', 'lpp.lawn_protocol_window_id');
    const strobe = await mockPg('products_catalog').where({ epa_reg_number: '53883-418' }).first('id', 'name');
    // Both come with the migrations this suite runs on.
    expect([!!headway, !!strobe]).toEqual([true, true]);
    f = await seed({ line: 'lawn' });
    await finish(f, []);
    const { id: recordId } = await record(f);
    await mockPg('lawn_protocol_service_completions').where({ service_record_id: recordId }).del();
    const [{ id: completionId }] = await mockPg('lawn_protocol_service_completions').insert({ service_record_id: recordId, scheduled_service_id: f.serviceId,
      customer_id: f.customerId, lawn_protocol_window_id: headway.lawn_protocol_window_id }).returning('id');
    const actuals = () => mockPg('lawn_protocol_product_actuals').where({ lawn_protocol_service_completion_id: completionId });
    await mockPg('lawn_protocol_product_actuals').insert({ lawn_protocol_service_completion_id: completionId, product_id: headway.product_id,
      protocol_product_id: headway.id, product_name: 'Headway', status: 'skipped' });
    const [saved] = await mockPg('service_products').insert({ service_record_id: recordId, product_id: strobe.id, product_name: strobe.name, total_amount: 2, amount_unit: 'fl_oz' }).returning('*');
    await mockPg.transaction(async (trx) => syncLateProductActuals(trx, { serviceRecord: await record(f), saved: [saved] }));
    expect(await actuals()).toEqual([expect.objectContaining({ status: 'substituted_applied', product_id: strobe.id, protocol_product_id: headway.id, service_product_id: saved.id })]);
    // The substitute comes off and the planned product goes on: it answers for itself.
    await mockPg.transaction(async (trx) => dropLateProductActuals(trx, { serviceRecord: await record(f), removedIds: [saved.id] }));
    const [own] = await mockPg('service_products').insert({ service_record_id: recordId, product_id: headway.product_id, product_name: 'Headway', total_amount: 2, amount_unit: 'fl_oz' }).returning('*');
    await mockPg.transaction(async (trx) => syncLateProductActuals(trx, { serviceRecord: await record(f), saved: [own] }));
    const [planned, ...rest] = await actuals();
    expect(rest).toEqual([]);
    expect(planned).toMatchObject({ status: 'applied', product_id: headway.product_id, service_product_id: own.id });
    expect(planned.metadata.substitution).toBeFalsy();
    // A substitute the office approved for this visit alone, as the completion recorded it.
    await mockPg.transaction(async (trx) => dropLateProductActuals(trx, { serviceRecord: await record(f), removedIds: [own.id] }));
    const { id: swap, name } = await mockPg('products_catalog').where({ id: f.productIds.late }).first('id', 'name');
    await mockPg('lawn_protocol_service_completions').where({ id: completionId }).update({ metadata: JSON.stringify({
      substitutions: [{ originalProductId: headway.product_id, substituteProductId: swap, substituteProductName: name }] }) });
    const [swapped] = await mockPg('service_products').insert({ service_record_id: recordId, product_id: swap, product_name: name, total_amount: 2, amount_unit: 'fl_oz' }).returning('*');
    await mockPg.transaction(async (trx) => syncLateProductActuals(trx, { serviceRecord: await record(f), saved: [swapped] }));
    expect(await actuals()).toEqual([expect.objectContaining({ status: 'substituted_applied', product_id: swap, protocol_product_id: headway.id })]);
    // Two lines answer for one planned product: with one taken off, it was still applied.
    await mockPg.transaction(async (trx) => syncLateProductActuals(trx, { serviceRecord: await record(f), saved: [own] }));
    await mockPg.transaction(async (trx) => dropLateProductActuals(trx, { serviceRecord: await record(f), removedIds: [own.id] }));
    expect(await actuals()).toEqual([expect.objectContaining({ status: 'substituted_applied', product_id: swap })]);
    await mockPg('lawn_protocol_service_completions').where({ id: completionId }).del();
  });

  test('on a 9x rounds visit a late weed product is matched to the month it was done in, not to the round window', async () => {
    const { syncLateProductActuals } = require('../services/lawn-protocol-completion');
    const { getLawnProtocolById } = require('../services/lawn-protocol-operating-layer');
    const { roundStepForVisit } = require('../services/lawn-rounds');
    const { isAsNeededRow } = require('../services/lawn-program');
    const day = '2026-10-31';
    const step = roundStepForVisit({ recurring_pattern: 'lawn_rounds_9', scheduled_date: day });
    const all = await mockPg('lawn_protocol_products as lpp').join('lawn_protocol_windows as w', 'w.id', 'lpp.lawn_protocol_window_id').whereNotNull('lpp.product_id')
      .select('lpp.*', 'w.month', 'w.lawn_protocol_id');
    // A spot product of the real month whose protocol's round window does not have it.
    const pair = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].flatMap((month) => all.filter((row) => row.month === month && isAsNeededRow(row)))
      .map((spot) => ({ spot, round: all.find((row) => row.lawn_protocol_id === spot.lawn_protocol_id && row.month !== spot.month
        && !all.some((other) => other.lawn_protocol_window_id === row.lawn_protocol_window_id && other.product_id === spot.product_id)) }))
      .find(({ spot, round }) => round && spot.month === 10);
    expect([!!step, !!pair, !!(await getLawnProtocolById(mockPg, pair.spot.lawn_protocol_id))]).toEqual([true, true, true]);
    f = await seed({ line: 'lawn' });
    await finish(f, []);
    const { id: recordId } = await record(f);
    await mockPg('service_records').where({ id: recordId }).update({ service_date: day });
    await mockPg('lawn_protocol_service_completions').where({ service_record_id: recordId }).del();
    const [{ id: completionId }] = await mockPg('lawn_protocol_service_completions').insert({ service_record_id: recordId, scheduled_service_id: f.serviceId,
      customer_id: f.customerId, lawn_protocol_id: pair.spot.lawn_protocol_id, lawn_protocol_window_id: pair.round.lawn_protocol_window_id }).returning('id');
    const actuals = () => mockPg('lawn_protocol_product_actuals').where({ lawn_protocol_service_completion_id: completionId });
    const [saved] = await mockPg('service_products').insert({ service_record_id: recordId, product_id: pair.spot.product_id, product_name: 'Spot product', total_amount: 2, amount_unit: 'fl_oz' }).returning('*');
    const matched = async (pattern) => {
      await mockPg('scheduled_services').where({ id: f.serviceId }).update({ recurring_pattern: pattern });
      await actuals().del();
      await mockPg.transaction(async (trx) => syncLateProductActuals(trx, { serviceRecord: await record(f), saved: [saved] }));
      return (await actuals()).map((row) => row.status);
    };
    expect(await matched('monthly')).toEqual(['off_protocol_applied']);
    expect(await matched('lawn_rounds_9')).toEqual(['applied']);
    await mockPg('lawn_protocol_service_completions').where({ id: completionId }).del();
  });

  test('words the report may not print are refused', async () => {
    f = await seed();
    await finish(f, []);
    for (const more of [{ applicationArea: 'Completely safe for children' }, { targets: ['gate code 4417'] }, { targets: [{}] }, { rateUnit: 'junk' }, { rate: '4junk' }, { rate: -1 }, { areaUnit: 'yard with a dog' }, { areaValue: true, areaUnit: 'sqft' }, { sprayedGallons: [2] }, { areaValue: '0x10', areaUnit: 'sqft' }, { sprayedGallons: 'Infinity' }]) {
      await expect(save(f, { products: [line(f, 'late', 4, more)] })).rejects.toMatchObject({ code: 'invalid_products' });
    }
  });

  test('the cost follows the products and the recorded revenue stays, $0 included', async () => {
    f = await seed();
    await finish(f, [line(f, 'first', 3)]);
    await mockPg('scheduled_services').where({ id: f.serviceId }).update({ estimated_price: 120 });
    await mockPg('service_records').where({ scheduled_service_id: f.serviceId }).update({ revenue: 0 });
    await require('../services/job-costing').calculateJobCost(f.serviceId, mockPg, { keepRecordedRevenue: 'exact' });
    const before = await record(f);
    const [{ id, productId }] = (await readLateProducts(f.serviceId)).products;
    await save(f, { products: [{ id, productId, totalAmount: 5 }] });
    const after = await record(f);
    expect([num(before.revenue), num(after.revenue)]).toEqual([0, 0]);
    expect(num(after.material_cost) - num(before.material_cost)).toBeCloseTo(4, 2);
  });

  test('yearly limits count the application on the visit day, not today', async () => {
    f = await seed();
    await finish(f, []);
    const day = await moveBack(f, 20);
    await mockPg('product_limits').insert({ product_id: f.productIds.late, limit_type: 'min_interval_days', limit_value: 30, severity: 'hard_block' });
    const other = randomUUID();
    await mockPg('property_application_history').insert({ id: other, customer_id: f.customerId, product_id: f.productIds.late,
      application_date: etDateString(addETDays(new Date(), -45)), quantity_applied: 1, quantity_unit: 'fl_oz' });
    try {
      await save(f, { products: [line(f, 'late', 4)] });
      const bells = await mockPg('notifications').whereRaw("metadata->>'customerId' = ?", [f.customerId]);
      const finding = bells.find((bell) => bell.metadata.limitType === 'min_interval_days');
      expect(finding.metadata).toMatchObject({ current: 25, max: 30, productId: f.productIds.late });
      expect((await history(f, 'late')).map((row) => row.application_date.toISOString().slice(0, 10))).toContain(day);
    } finally {
      await mockPg('product_limits').where({ product_id: f.productIds.late }).del();
      await mockPg('notifications').whereRaw("metadata->>'customerId' = ?", [f.customerId]).del();
    }
  });

  test('nothing reaches the customer, and the visit, its times, invoices and revenue stay as they were', async () => {
    f = await seed();
    await finish(f, [line(f, 'first', 3)]);
    const visit = () => mockPg('scheduled_services').where({ id: f.serviceId }).first();
    const kept = async () => {
      const { structured_notes: _notes, pdf_storage_key: _pdf, products_used: _used, updated_at: _updated, ...rest } = await record(f);
      const costs = Object.keys(rest).filter((key) => /cost|margin|profit/.test(key));
      for (const key of costs) delete rest[key];
      return rest;
    };
    // The completion's own costing runs after its response: let it land first, so only the save is compared.
    await require('../services/job-costing').calculateJobCost(f.serviceId);
    const before = { visit: await visit(), record: await kept(), invoices: await mockPg('invoices').where({ customer_id: f.customerId }) };
    for (const send of [sendCustomerMessage, sendTemplate, enrollPostService, chargeInvoiceWithSavedCard]) send.mockClear();
    const [{ id, productId }] = (await readLateProducts(f.serviceId)).products;
    await save(f, { products: [{ id, productId, totalAmount: 5 }, line(f, 'late', 4)] });
    await save(f, { removed: [id] });
    for (const send of [sendCustomerMessage, sendTemplate, enrollPostService, chargeInvoiceWithSavedCard]) expect(send).not.toHaveBeenCalled();
    expect({ visit: await visit(), record: await kept(), invoices: await mockPg('invoices').where({ customer_id: f.customerId }) }).toEqual(before);
    expect(await mockPg('service_report_deliveries').where({ service_record_id: before.record.id, status: 'queued' })).toEqual([]);
  });

  test('a report the customer has does not list a product added later; without a report nothing is held back', async () => {
    const { withoutLateLines } = require('../services/lawn-weed-mix');
    f = await seed();
    await finish(f, [line(f, 'first', 3)]);
    await mockPg('service_records').where({ scheduled_service_id: f.serviceId }).update({ report_view_token: randomUUID().replace(/-/g, ''), pdf_storage_key: 'kept.pdf' });
    const reported = async () => {
      const saved = await record(f);
      return withoutLateLines(await mockPg('service_products').where({ service_record_id: saved.id }), saved.structured_notes).map((row) => row.product_id);
    };
    // The lawn report's own copy of what came off the shelf keeps the products it had, at their amounts now.
    const { id: recordId, structured_notes: { inventoryDeductions } } = await record(f);
    await mockPg('lawn_protocol_service_completions').insert({ service_record_id: recordId, scheduled_service_id: f.serviceId, customer_id: f.customerId, metadata: JSON.stringify({ inventoryDeductions }) });
    const shelf = async () => (await mockPg('lawn_protocol_service_completions').where({ service_record_id: recordId }).first()).metadata.inventoryDeductions.map((entry) => [entry.productId, num(entry.amount)]);
    await save(f, { products: [line(f, 'late', 4)] });
    expect(await reported()).toEqual([f.productIds.first]);
    expect(await shelf()).toEqual([[f.productIds.first, 3]]);
    expect((await record(f)).pdf_storage_key).toBe('kept.pdf');
    // Taken off and put on again, it is still not on the report; the products it was read with stay marked meanwhile.
    await save(f, { removed: [(await readLateProducts(f.serviceId)).products.find((row) => row.productId === f.productIds.late).id] });
    expect((await record(f)).structured_notes.lateProductIds).toEqual([f.productIds.late]);
    await save(f, { products: [line(f, 'late', 4)] });
    expect(await reported()).toEqual([f.productIds.first]);
    // A recap that writes the lines again gives them new ids: the late one stays off.
    for (const row of await mockPg('service_products').where({ service_record_id: (await record(f)).id })) {
      await mockPg('service_products').where({ id: row.id }).del();
      await mockPg('service_products').insert({ ...row, id: randomUUID() });
    }
    expect(await reported()).toEqual([f.productIds.first]);
    const [first] = (await readLateProducts(f.serviceId)).products.filter((row) => row.productId === f.productIds.first);
    await save(f, { products: [{ id: first.id, productId: first.productId, totalAmount: 5 }] });
    expect(await shelf()).toEqual([[f.productIds.first, 5]]);
    await mockPg('lawn_protocol_service_completions').where({ service_record_id: recordId }).del();
    // One that went down another way is taken off and recorded again in one save: the report still has it.
    await save(f, { removed: [first.id], products: [line(f, 'first', 5, { applicationMethod: 'perimeter_spray' })] });
    expect(await reported()).toEqual([f.productIds.first]);
    const { joinedReportPdfSignature } = require('../services/service-report/pdf-storage');
    expect((await record(f)).pdf_storage_key).toBeNull();
    expect(joinedReportPdfSignature(await record(f))).toBe('-lp2');
    await mockPg('service_records').where({ scheduled_service_id: f.serviceId }).update({ report_view_token: null, structured_notes: '{}' });
    const late = (await readLateProducts(f.serviceId)).products.find((row) => row.productId === f.productIds.late);
    await save(f, { removed: [late.id] });
    await save(f, { products: [line(f, 'late', 4)] });
    expect((await reported()).sort()).toEqual([f.productIds.first, f.productIds.late].sort());
  });

  test("a visit with no record of its own never reads or changes another visit's", async () => {
    f = await seed();
    await finish(f, [line(f, 'first', 3)]);
    // The completion's own costing runs after its response: let it land first, or it and the updates below lock each other out.
    await require('../services/job-costing').calculateJobCost(f.serviceId);
    const { id: _id, track_view_token: _track, reschedule_token: _move, prep_token: _prep, ...visit } = await mockPg('scheduled_services').where({ id: f.serviceId }).first();
    const other = randomUUID();
    await mockPg('scheduled_services').insert({ ...visit, id: other });
    // The first visit was cancelled after it was finished: the other is now the only finished one of that day.
    await mockPg('scheduled_services').where({ id: f.serviceId }).update({ status: 'cancelled' });
    try {
      const { resolveServiceRecord } = require('../services/job-costing');
      const found = await resolveServiceRecord(mockPg, await mockPg('scheduled_services').where({ id: other }).first(), { scheduled_service_id: true });
      expect([found.record?.id, found.ambiguous]).toEqual([(await record(f)).id, false]);
      expect(await readLateProducts(other)).toMatchObject({ eligible: false });
      // Nor one whose own visit is gone.
      await mockPg('service_records').where({ id: found.record.id }).update({ scheduled_service_id: null });
      expect(await readLateProducts(other)).toMatchObject({ eligible: false });
      await mockPg('service_records').where({ id: found.record.id }).update({ scheduled_service_id: f.serviceId });
    } finally {
      await mockPg('scheduled_services').where({ id: other }).del();
    }
  });

  test("another technician's visit is refused with nothing written", async () => {
    f = await seed();
    await finish(f, []);
    const { technicianVisitRowInScope } = require('../services/technician-visit-scope');
    const as = (technicianId) => (svc) => technicianVisitRowInScope({ techRole: 'technician', technicianId }, svc);
    await expect(save(f, { products: [line(f, 'late', 4)] }, { mayWrite: as(randomUUID()) })).rejects.toMatchObject({ status: 403 });
    expect(await stock(f, 'late')).toBe(100);
    await save(f, { products: [line(f, 'late', 4)] }, { mayWrite: as(f.techId) });
    expect(await stock(f, 'late')).toBe(96);
  });

  test('a lawn over its nitrogen for the year reaches the office, counted on the visit year', async () => {
    f = await seed({ line: 'lawn', products: { bag: { category: 'fertilizer', inventory_unit: 'lb', cost_unit: 'lb', analysis_n: 20 } } });
    await finish(f, []);
    await mockPg('customer_turf_profiles').where({ customer_id: f.customerId }).update({ annual_n_budget_target: 2 });
    const feed = (totalAmount) => ({ productId: f.productIds.bag, totalAmount, amountUnit: 'lb', areaValue: 5000, areaUnit: 'sqft', applicationMethod: 'granular_broadcast' });
    const rung = async () => (await mockPg('notifications').whereRaw("metadata->>'customerId' = ?", [f.customerId])).filter((bell) => bell.metadata.limitType === 'yearly_nitrogen');
    try {
      const { products: [{ id, productId }] } = await save(f, { products: [feed(25)] });
      expect(await rung()).toEqual([]);
      await save(f, { products: [{ id, productId, totalAmount: 75 }] });
      expect(await rung()).toHaveLength(1);
    } finally {
      await mockPg('notifications').whereRaw("metadata->>'customerId' = ?", [f.customerId]).del();
    }
  });

  test("a year's nitrogen leaves out what went down the year after", async () => {
    const { calculateNutrientLedger } = require('../services/waveguard-plan-engine');
    f = await seed({ line: 'lawn', products: { bag: { category: 'fertilizer', inventory_unit: 'lb', cost_unit: 'lb', analysis_n: 20 } } });
    await finish(f, []);
    const { id } = await record(f);
    const bag = await mockPg('products_catalog').where({ id: f.productIds.bag }).first();
    await mockPg('service_products').insert({ service_record_id: id, product_id: bag.id, product_name: bag.name, total_amount: 25, amount_unit: 'lb' });
    const used = async (day) => {
      await mockPg('service_records').where({ id }).update({ service_date: day });
      return (await calculateNutrientLedger(mockPg, f.customerId, [bag], 5000, new Date('2026-12-20T17:00:00Z'))).nApplied;
    };
    expect(await used('2026-12-19')).toBeGreaterThan(0);
    expect(await used('2027-01-05')).toBe(0);
  });

  test('the first product of a visit is recorded at the address the visit was finished at, not where the customer lives now', async () => {
    f = await seed();
    await finish(f, []);
    const { id } = await record(f);
    const reportIdentitySnapshot = { version: 1, address: { line1: '12 Old Test Way', line2: null, city: 'Testville', state: 'FL', zip: '34200' } };
    await mockPg('service_records').where({ id }).update({ service_data: JSON.stringify({ reportIdentitySnapshot }) });
    await mockPg('customers').where({ id: f.customerId }).update({ address_line1: '99 New Test Way' });
    await save(f, { products: [line(f, 'late', 4)] });
    const [row] = await mockPg('property_application_history').where({ service_record_id: id });
    expect(row.site_address_snapshot).toBe('12 Old Test Way, Testville, FL, 34200');
  });

  test('a lawn line needs an amount, and its nutrients follow the visit day and each correction', async () => {
    f = await seed({ line: 'lawn', products: { bag: { category: 'fertilizer', inventory_unit: 'lb', cost_unit: 'lb', analysis_n: 20 } } });
    await finish(f, []);
    const day = await moveBack(f, 5);
    const bag = { productId: f.productIds.bag, amountUnit: 'lb', areaValue: 5000, areaUnit: 'sqft', applicationMethod: 'granular_broadcast' };
    await expect(save(f, { products: [{ ...bag, totalAmount: null }] })).rejects.toMatchObject({ code: 'amount_required' });
    const nutrients = () => mockPg('property_nutrient_ledger').where({ customer_id: f.customerId });
    const { products: [saved] } = await save(f, { products: [{ ...bag, totalAmount: 25 }] });
    expect((await nutrients()).map((row) => [row.application_date.toISOString().slice(0, 10), num(row.n_applied_per_1000)])).toEqual([[day, 1]]);
    await save(f, { products: [{ id: saved.id, productId: saved.productId, totalAmount: 10 }] });
    expect((await nutrients()).map((row) => num(row.n_applied_per_1000))).toEqual([0.4]);
    // The label changed since, and the lawn's profile is off: what was counted that day is what a correction counts from.
    await mockPg('products_catalog').where({ id: f.productIds.bag }).update({ analysis_n: 0 });
    await mockPg('customer_turf_profiles').where({ customer_id: f.customerId }).update({ active: false });
    const [kept] = await nutrients();
    await save(f, { products: [{ id: saved.id, productId: saved.productId, sprayEntry: { entered: 'amount', typed: ['amount'], gallons: null, estimatedSqft: null } }] });
    expect(await nutrients()).toEqual([kept]);
    await save(f, { products: [{ id: saved.id, productId: saved.productId, totalAmount: 5 }] });
    expect((await nutrients()).map((row) => num(row.n_applied_per_1000))).toEqual([0.2]);
    await save(f, { products: [{ id: saved.id, productId: saved.productId, areaValue: null, areaUnit: null }] });
    expect(await nutrients()).toHaveLength(1);
    await save(f, { removed: [saved.id] });
    expect(await nutrients()).toEqual([]);
  });

  test('the card is for finished pest and lawn visits from October 1 with a product step', async () => {
    f = await seed();
    expect(await readLateProducts(f.serviceId)).toEqual({ eligible: false });
    await expect(save(f, { version: 'x', products: [line(f, 'late', 4)] })).rejects.toMatchObject({ code: 'not_available' });
    await finish(f, []);
    expect(await readLateProducts(f.serviceId)).toMatchObject({ eligible: true, line: 'pest', products: [] });
    await mockPg('service_records').where({ scheduled_service_id: f.serviceId }).update({ service_date: '2026-09-30' });
    expect(await readLateProducts(f.serviceId)).toEqual({ eligible: false });
    await mockPg('service_records').where({ scheduled_service_id: f.serviceId }).update({ service_date: '2026-10-01' });
    expect(await readLateProducts(f.serviceId)).toMatchObject({ eligible: true });
    for (const type of ['Pest Inspection', 'Waves Assessment', 'Mosquito Control Service', 'Core Aeration Service']) {
      await mockPg('scheduled_services').where({ id: f.serviceId }).update({ service_type: type });
      expect(await readLateProducts(f.serviceId)).toEqual({ eligible: false });
    }
  });

  describe('a finished bee and wasp visit (owner 2027-01-01)', () => {
    const BEE_WASP = 'Bee / Wasp Nest Removal Service';
    // The catalog service a booking carries, and a booking that carries none.
    const LINKS = { 'linked to its catalog service': (own) => own.catalogId, 'with no catalog service': () => null };

    test.each(Object.entries(LINKS))('%s: takes a product as a pest visit does, and the customer hears and owes nothing', async (_name, link) => {
      f = await seed({ serviceType: BEE_WASP, category: 'specialty' });
      await finish(f, []);
      const day = await moveBack(f, 5);
      await mockPg('scheduled_services').where({ id: f.serviceId }).update({ service_id: link(f) });
      expect(await readLateProducts(f.serviceId)).toMatchObject({ eligible: true, line: 'pest', serviceType: BEE_WASP, products: [] });
      const invoices = () => mockPg('invoices').where({ customer_id: f.customerId });
      const visit = () => mockPg('scheduled_services').where({ id: f.serviceId }).first();
      const before = { invoices: await invoices(), visit: await visit() };
      for (const send of [sendCustomerMessage, sendTemplate, enrollPostService, chargeInvoiceWithSavedCard]) send.mockClear();
      const { products } = await save(f, { products: [line(f, 'late', 4)] });
      // The amount only: no rate, area or target nobody gave.
      expect(products).toEqual([expect.objectContaining({ productId: f.productIds.late, totalAmount: 4, amountUnit: 'fl_oz', rate: null, areaValue: null, targets: [] })]);
      const [ledger] = await history(f, 'late');
      expect([ledger.application_date.toISOString().slice(0, 10), num(ledger.quantity_applied), ledger.quantity_unit]).toEqual([day, 4, 'fl_oz']);
      expect(await stock(f, 'late')).toBe(96);
      expect(await visitProductCost(f)).toBeCloseTo(8, 2);
      for (const send of [sendCustomerMessage, sendTemplate, enrollPostService, chargeInvoiceWithSavedCard]) expect(send).not.toHaveBeenCalled();
      expect({ invoices: await invoices(), visit: await visit() }).toEqual(before);
    });

    test('a product counted after the visit keeps its count, and its cost still goes to the visit', async () => {
      f = await seed({ serviceType: BEE_WASP, category: 'specialty' });
      await finish(f, []);
      await moveBack(f, 5);
      await mockPg('products_catalog').where({ id: f.productIds.late }).update({ inventory_on_hand: 50 });
      await mockPg('product_inventory_movements').insert({ product_id: f.productIds.late, movement_type: 'correction', quantity: -50, unit: 'fl_oz',
        stock_before: 100, stock_after: 50, metadata: { source: 'owner_count' } });
      await save(f, { products: [line(f, 'late', 4)] });
      expect(await stock(f, 'late')).toBe(50);
      expect(await visitProductCost(f)).toBeCloseTo(8, 2);
    });

    test('only that service, and only from October 1', async () => {
      f = await seed({ serviceType: BEE_WASP, category: 'specialty' });
      await finish(f, []);
      for (const link of Object.values(LINKS)) {
        for (const service_type of ['Mud Dauber Nest Removal Service', 'Honey Bee Removal Service', 'Bed Bug Treatment Service', 'Tick Control Service', 'Bee / Wasp Nest Removal Inspection']) {
          await mockPg('scheduled_services').where({ id: f.serviceId }).update({ service_type, service_id: link(f) });
          expect([service_type, await readLateProducts(f.serviceId)]).toEqual([service_type, { eligible: false }]);
        }
      }
      await mockPg('scheduled_services').where({ id: f.serviceId }).update({ service_type: BEE_WASP });
      await mockPg('service_records').where({ scheduled_service_id: f.serviceId }).update({ service_date: '2026-09-30' });
      expect(await readLateProducts(f.serviceId)).toEqual({ eligible: false });
    });
  });

  test('a removed or swapped line id, a product twice and an unreadable amount are refused', async () => {
    f = await seed();
    await finish(f, [line(f, 'first', 3)]);
    const [{ id }] = (await readLateProducts(f.serviceId)).products;
    await expect(save(f, { removed: [randomUUID()] })).rejects.toMatchObject({ code: 'products_changed' });
    await expect(save(f, { products: [{ id, productId: f.productIds.late, totalAmount: 1 }] })).rejects.toMatchObject({ code: 'products_changed' });
    await expect(save(f, { products: [line(f, 'first', 3)] })).rejects.toMatchObject({ code: 'product_twice' });
    await expect(save(f, { products: [line(f, 'late', '4junk')] })).rejects.toMatchObject({ code: 'INVALID_PRODUCT_AMOUNT' });
    for (const productId of ['nope', randomUUID()]) {
      await expect(save(f, { products: [{ ...line(f, 'late', 4), productId }] })).rejects.toMatchObject({ code: 'invalid_products' });
    }
    expect(await stock(f, 'first')).toBe(97);
  });
});
