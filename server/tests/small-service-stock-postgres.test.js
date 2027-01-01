/**
 * What a small service's close-out takes off stock, through the real completeScheduledService transaction: a trapping setup
 * takes its trap count off the Victor snap traps (trap-stock-usage.js), exclusion materials and new termite stations come off
 * without a product line (visit-stock-usage.js), and the bait blocks, Bora-Care and mosquito products
 * a visit logs come off in the unit each is stocked in. Runs against a migrated, private Postgres.
 *
 * Wiring copied from complete-scheduled-service-termite-short-form-postgres.test.js.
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
  sendCustomerMessage: jest.fn(async () => ({ sent: true, channel: 'sms', providerMessageId: 'SM-fixture', sid: 'SM-fixture' })),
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
const { etDateString } = require('../utils/datetime-et');

// Verified private clone only, never a shared or production URL. The literal
// `const SKIP = !process.env.DATABASE_URL` line is the marker the CI "DB-gated suites" step greps.
const SKIP = !process.env.DATABASE_URL;
const connection = process.env.DATABASE_URL;
if (connection) {
  const url = new URL(connection);
  const local = ['localhost', '127.0.0.1'].includes(url.hostname);
  if (!(local && (url.pathname === '/waves_termite_short_test' || (process.env.CI === 'true' && url.pathname === '/waves_test')))) {
    throw new Error("Small service stock Postgres tests require their own waves_termite_short_test or CI's waves_test.");
  }
}
const postgres = SKIP ? describe.skip : describe;
let mockPg;
jest.setTimeout(90000);

async function seedVisit(serviceKey) {
  const f = { customerId: randomUUID(), techId: randomUUID(), serviceId: randomUUID() };
  const catalog = await mockPg('services').where({ service_key: serviceKey }).first('id', 'name');
  await mockPg('customers').insert({ id: f.customerId, first_name: 'Fixture', last_name: 'Stock', phone: testPhone(),
    email: `${f.customerId}@example.invalid`, property_type: 'residential', autopay_enabled: false });
  const [property] = await mockPg('customer_properties').insert({ customer_id: f.customerId, address_line1: '100 Fixture Street', city: 'Fixture City', zip: '34201', is_primary: true }).returning('*');
  await mockPg('technicians').insert({ id: f.techId, name: 'Fixture Technician', role: 'technician', active: true });
  await mockPg('scheduled_services').insert({ id: f.serviceId, customer_id: f.customerId, property_id: property.id, technician_id: f.techId, service_id: catalog.id,
    service_type: catalog.name, scheduled_date: etDateString(new Date()), window_start: '09:00', window_end: '10:00', status: 'confirmed', estimated_duration_minutes: 60 });
  return f;
}

async function cleanup(f) {
  const records = await mockPg('service_records').where({ customer_id: f.customerId }).pluck('id');
  await mockPg('notifications').whereRaw("metadata->>'customerId' = ?", [f.customerId]).del().catch(() => {});
  await mockPg('service_products').whereIn('service_record_id', records).del().catch(() => {});
  await mockPg('service_activity_scores').where({ customer_id: f.customerId }).del().catch(() => {});
  await mockPg('service_completion_attempts').where('service_id', f.serviceId).del().catch(() => {});
  await mockPg('service_records').where({ customer_id: f.customerId }).del().catch(() => {});
  await mockPg('audit_log').where({ resource_type: 'scheduled_services', resource_id: f.serviceId }).del().catch(() => {});
  await mockPg('scheduled_services').where({ customer_id: f.customerId }).del().catch(() => {});
  await mockPg('customer_properties').where({ customer_id: f.customerId }).del().catch(() => {});
  await mockPg('technicians').where({ id: f.techId }).del().catch(() => {});
  await mockPg('customers').where({ id: f.customerId }).del().catch(() => {});
}

const complete = (f, body) => require('../services/complete-scheduled-service').completeScheduledService({
  serviceId: f.serviceId, idempotencyKey: randomUUID(), actor: { techRole: 'admin', technicianId: f.techId, technician: null },
  body: {
    visitOutcome: 'completed', technicianNotes: 'Fixture visit.', products: [], completionPhotos: [], customerInteraction: 'not_home', techTips: [],
    sendCompletionSms: false, requestReview: false, ...body,
  },
});

const TRAP = 'Victor Expanded Trigger Rat Snap Trap';
const trapping = (values, extra = {}) => ({
  activityScore: 2, structuredFindings: { type: 'rodent_trapping', values: { species: 'Roof rat', ...values } }, ...extra,
});
const setup = (count, extra) => trapping({ trap_visit_type: 'Initial setup', traps_checked: String(count) }, extra);

// Products production added by hand, so no migration seeds them: made for the test when the database has none.
const BY_HAND = {
  [TRAP]: { category: 'rodent_trap', default_unit: 'each' },
  'Tomcat Bait Chunx with Bromethalin': { category: 'rodenticide', unit_weight_oz: 1, epa_reg_number: '12455-132' },
  'EVO Express Rodent Bait Station': { category: 'rodent_trap', default_unit: 'each' },
  'JT Eaton Double Jeopardy Glue Board (72-pack)': { category: 'rodent_trap', default_unit: 'each' },
  'MasiStranth 14 in black zip ties with screw hole (200-pack)': { category: 'supplies', default_unit: 'each' },
  'LightsOut bed bug interceptor cups': { category: 'supplies', default_unit: 'each' },
  'Advion Ant Bait Gel': { category: 'bait', formulation: 'gel bait', epa_reg_number: '100-1498' },
  'Trelona Compressed Termite Bait Cartridges': { category: 'termite bait', default_unit: 'each/station' },
};
const made = [];

// Runs one completion with a product stocked at `stock`, and gives back what the visit did to it. The product row is put back.
async function stockAfterVisit({ serviceKey, product: name, stock, unit, body, before = null, status = 200 }) {
  const f = await seedVisit(serviceKey);
  const product = await mockPg('products_catalog').where({ name, active: true }).first();
  try {
    await mockPg('products_catalog').where({ id: product.id }).update({ inventory_on_hand: stock, inventory_unit: unit });
    if (before) await before(f);
    const out = await complete(f, typeof body === 'function' ? body(product) : body);
    expect([out.status, out.body?.code, out.body?.error]).toEqual([status, undefined, undefined]);
    const left = await mockPg('products_catalog').where({ id: product.id }).first('inventory_on_hand');
    const movements = await mockPg('product_inventory_movements').where({ product_id: product.id, scheduled_service_id: f.serviceId });
    const record = await mockPg('service_records').where({ scheduled_service_id: f.serviceId }).first();
    const lines = await mockPg('service_products').where({ service_record_id: record.id });
    const alerts = await mockPg('notifications').whereRaw("metadata->>'scheduledServiceId' = ?", [f.serviceId]);
    return { left: left.inventory_on_hand == null ? null : Number(left.inventory_on_hand), movements, record, lines, alerts, out };
  } finally {
    await mockPg('product_inventory_movements').where({ scheduled_service_id: f.serviceId }).del();
    await mockPg('property_application_history').where({ customer_id: f.customerId }).del();
    await mockPg('notifications').whereRaw("metadata->>'scheduledServiceId' = ?", [f.serviceId]).del();
    await mockPg('products_catalog').where({ id: product.id }).update({ inventory_on_hand: product.inventory_on_hand, inventory_unit: product.inventory_unit });
    await cleanup(f);
  }
}

postgres('what a small service takes off stock', () => {
  beforeAll(async () => {
    process.env.DATA_HYGIENE_VAULT_KEY = 'synthetic-visit-summary-test-key';
    mockPg = knex({ client: 'pg', connection, pool: { min: 0, max: 4 } });
    for (const [name, columns] of Object.entries(BY_HAND)) {
      if (await mockPg('products_catalog').where({ name, active: true }).first('id')) continue;
      const [row] = await mockPg('products_catalog').insert({ name, active: true, ...columns }).returning('id');
      made.push(row.id);
    }
  });
  afterAll(async () => {
    if (!mockPg) return;
    await mockPg('products_catalog').whereIn('id', made).del();
    await mockPg.destroy();
  });

  const trapVisit = (stock, body, extra = {}) => stockAfterVisit({ serviceKey: 'rodent_trapping', product: TRAP, stock, unit: 'each', body, ...extra });

  test('a setup of 8 takes 15 traps to 7, once, and adds no product to the report', async () => {
    const visit = await trapVisit(15, setup(8));
    expect(visit.left).toBe(7);
    expect(visit.movements).toHaveLength(1);
    expect(visit.movements[0]).toMatchObject({ movement_type: 'usage', unit: 'each', service_record_id: visit.record.id, service_product_id: null });
    expect([visit.movements[0].quantity, visit.movements[0].stock_before, visit.movements[0].stock_after].map(Number)).toEqual([8, 15, 7]);
    expect(visit.lines).toEqual([]);
  });

  test('a check, traps taken out, and a visit that set nothing leave the traps alone', async () => {
    for (const body of [
      trapping({ trap_visit_type: 'Follow-up check', traps_checked: '8', captures: '1' }),
      trapping({ trap_visit_type: 'Follow-up check', traps_removed: '8', trap_actions: 'All traps removed (final check)' }),
      setup(8, { visitOutcome: 'inspection_only' }),
    ]) {
      const visit = await trapVisit(15, body);
      expect([visit.left, visit.movements]).toEqual([15, []]);
    }
  });

  test('on a check, traps used come off and traps put back go on; nothing else moves stock', async () => {
    const check = (trapsUsed, extra) => trapping({ trap_visit_type: 'Follow-up check', traps_checked: '8' }, { trapsUsed, ...extra });
    const used = await trapVisit(15, check(2));
    expect(used.left).toBe(13);
    expect(used.movements.map((row) => row.movement_type)).toEqual(['usage']);

    const back = await trapVisit(15, check(-3));
    expect([back.left, back.lines, back.record.structured_notes.inventoryDeductions]).toEqual([18, [], []]);
    expect(back.movements).toHaveLength(1);
    expect(back.movements[0]).toMatchObject({ movement_type: 'correction', unit: 'each', service_record_id: back.record.id, customer_id: back.record.customer_id });
    expect([back.movements[0].quantity, back.movements[0].stock_before, back.movements[0].stock_after].map(Number)).toEqual([3, 15, 18]);
    const { isCountCorrection } = require('../services/inventory-count-guard');
    expect(isCountCorrection(back.movements[0])).toBe(false);

    for (const [stock, body] of [
      [15, check(-3, { visitOutcome: 'inspection_only' })], [15, check(-300)], [15, check('-3')], [15, check(1.5)],
      [null, check(-3)],
    ]) {
      const visit = await trapVisit(stock, body);
      expect([visit.left, visit.movements]).toEqual([stock, []]);
    }
    // A setup's own count is what comes off, once.
    expect((await trapVisit(15, setup(8, { trapsUsed: 8 }))).left).toBe(7);
  });

  test('traps put back are never taken for the box a receipt is logging', async () => {
    const { findPossibleDuplicateMovement } = require('../services/purchase-receipts/receipt-processor');
    const { TRAPS_RETURNED_SOURCE } = require('../services/trap-stock-usage');
    const product = await mockPg('products_catalog').where({ name: TRAP, active: true }).first('id');
    const trx = await mockPg.transaction();
    try {
      await trx('product_inventory_movements').where({ product_id: product.id }).del();
      const add = (source) => trx('product_inventory_movements').insert({ product_id: product.id, movement_type: 'correction', quantity: 3, unit: 'each', metadata: { source } });
      const found = () => findPossibleDuplicateMovement(trx, product.id, new Date(Date.now() - 1000));
      await add(TRAPS_RETURNED_SOURCE);
      expect(await found()).toBeUndefined();
      await add('admin_manual_adjustment');
      expect(await found()).toBeTruthy();
    } finally { await trx.rollback(); }
  });

  test('a setup booked with sealing takes its traps off too', async () => {
    const visit = await trapVisit(15, setup(6), { serviceKey: 'rodent_trapping_exclusion' });
    expect(visit.left).toBe(9);
  });

  test('traps the technician logged as a product are taken off once', async () => {
    const visit = await trapVisit(15, (product) => setup(8, {
      products: [{ productId: product.id, applicationMethod: 'station_check', totalAmount: 6, amountUnit: 'each', applicationArea: 'Attic', targets: [] }],
    }));
    expect([visit.left, visit.movements.length]).toEqual([9, 1]);
  });

  test('more traps than the count says still completes, goes below zero and alerts the office', async () => {
    const visit = await trapVisit(5, setup(8));
    expect(visit.left).toBe(-3);
    expect(visit.alerts).toHaveLength(1);
  });

  test('traps that were never counted stay uncounted', async () => {
    const visit = await trapVisit(null, setup(8));
    expect([visit.left, visit.movements]).toEqual([null, []]);
  });

  const GLUE = 'JT Eaton Double Jeopardy Glue Board (72-pack)';
  const CUPS = 'LightsOut bed bug interceptor cups';
  const TIES = 'MasiStranth 14 in black zip ties with screw hole (200-pack)';
  const SCREWS = 'Self-tapping screw assortment';
  const MESH = 'Salmut hardware cloth, 1/4 in mesh';
  const exclusion = (materialsUsed, extra = {}) => (product) => ({
    structuredFindings: { type: 'rodent_exclusion', values: {
      entry_points_addressed: 'Garage door gaps', exclusion_work_completed: 'Sealed entry point', exclusion_materials: 'Copper mesh', remaining_concerns: 'No remaining concerns observed',
    } },
    activityScore: 0, materialsUsed: materialsUsed(product), ...extra,
  });
  const meshVisit = (stock, body) => stockAfterVisit({ serviceKey: 'rodent_exclusion_only', product: MESH, stock, unit: 'each', body });

  test('an exclusion visit takes its materials off, and adds none to the report', async () => {
    const visit = await meshVisit(3, exclusion((product) => [{ productId: product.id, amount: 0.5 }]));
    expect([visit.left, visit.lines]).toEqual([2.5, []]);
    expect(visit.movements).toHaveLength(1);
  });

  test('steel wool is tapped by the pad and comes off by the bag, 12 pads to a bag', async () => {
    const visit = await stockAfterVisit({ serviceKey: 'rodent_exclusion_only', product: 'Rhodes American steel wool, grade #2', stock: 6, unit: 'each', body: exclusion((product) => [{ productId: product.id, amount: 3 }]) });
    expect(visit.left).toBe(5.75);
  });

  // Fails if steel is counted by the sheet: 2 pieces would be 2 sheets.
  test('a bird box takes its steel by the 12 x 16 piece and fender washers by the ten, once', async () => {
    for (const [product, amount, left] of [['Galvanized steel, 24 gauge, 12 x 16 in pieces', 2, 7], ['Fender washers, 1-1/4 in', 10, 30]]) {
      const visit = await stockAfterVisit({ serviceKey: 'rodent_exclusion_only', product, stock: left + amount, unit: 'each', body: exclusion((item) => [{ productId: item.id, amount }]) });
      expect([visit.left, visit.lines, visit.movements.length]).toEqual([left, [], 1]);
    }
  });

  test('a material never counted is listed as missed', async () => {
    const visit = await meshVisit(null, exclusion((product) => [{ productId: product.id, amount: 1 }]));
    expect([visit.left, visit.movements]).toEqual([null, []]);
    expect(visit.record.structured_notes.inventoryDeductions).toEqual([expect.objectContaining({ productName: MESH, amount: 1, status: 'not_deducted' })]);
  });

  test('a material amount that is not a plain number, a visit that did no work and another service move nothing', async () => {
    for (const amount of [-1, 0, '2', 5000, null]) {
      expect((await meshVisit(3, exclusion((product) => [{ productId: product.id, amount }, { productId: 'none', amount: 1 }, null]))).left).toBe(3);
    }
    const one = (product) => [{ productId: product.id, amount: 1 }];
    expect((await meshVisit(3, exclusion(one, { visitOutcome: 'inspection_only' }))).left).toBe(3);
    const stations = await stockAfterVisit({ serviceKey: 'termite_bait', product: MESH, stock: 3, unit: 'each', body: (product) => stationVisit({ termiteStations: [], materialsUsed: one(product) }) });
    expect(stations.left).toBe(3);
  });

  test('glue boards come off on a roach visit and never on rodent work; zip ties never do; a bed bug visit takes its supplies off', async () => {
    const used = (amount) => (product) => [{ productId: product.id, amount }];
    const roach = { structuredFindings: { type: 'cockroach', values: { activity_level: 'Low', species: 'German', areas_treated: 'Kitchen' } }, activityScore: 1 };
    const kitchen = await stockAfterVisit({ serviceKey: 'cockroach_control', product: GLUE, stock: 72, unit: 'each', body: (product) => ({ ...roach, materialsUsed: used(4)(product) }) });
    expect([kitchen.left, kitchen.lines]).toEqual([68, []]);
    expect((await stockAfterVisit({ serviceKey: 'rodent_exclusion_only', product: GLUE, stock: 72, unit: 'each', body: exclusion(used(4)) })).left).toBe(72);
    const ties = await stockAfterVisit({ serviceKey: 'rodent_trapping_exclusion', product: TIES, stock: 200, unit: 'each', body: (product) => setup(2, { materialsUsed: used(4)(product) }) });
    expect(ties.left).toBe(200); // not used (owner 2026-12-29)
    const beds = await stockAfterVisit({ serviceKey: 'bed_bug_treatment', product: CUPS, stock: 24, unit: 'each', body: (product) => ({ materialsUsed: used(8)(product) }) });
    expect(beds.left).toBe(16);
  });

  test('glue boards come off a regular pest visit, and screws off a trap check; the full form is told both', async () => {
    const { materialsForVisit } = require('../services/visit-stock-usage');
    const used = (product) => ({ materialsUsed: [{ productId: product.id, amount: 3 }] });
    let told;
    const garage = await stockAfterVisit({ serviceKey: 'pest_general_quarterly', product: GLUE, stock: 72, unit: 'each', body: used, before: async (f) => { told = await materialsForVisit(mockPg, f.serviceId); } });
    expect([garage.left, garage.lines, told.map(({ label }) => label)]).toEqual([69, [], ['Victor traps', 'Glue boards']]);
    const check = await stockAfterVisit({ serviceKey: 'rodent_trapping_followup', product: SCREWS, stock: 200, unit: 'each', body: (product) => trapping({ trap_visit_type: 'Follow-up check', traps_checked: '8' }, used(product)) });
    expect(check.left).toBe(197);
    expect(await materialsForVisit(mockPg, randomUUID())).toEqual([]);
  });

  test('a gallon of a powder never comes off as 128 oz of it: it is listed as missed', async () => {
    const spot = (totalAmount, amountUnit) => (product) => ({ products: [{ productId: product.id, applicationMethod: 'spot_treatment', totalAmount, amountUnit, applicationArea: 'Front yard', targets: [] }] });
    const visit = (stock, unit, body) => stockAfterVisit({ serviceKey: 'lawn_care_recurring', product: 'Celsius WG', stock, unit, body });
    const gallon = await visit(10, 'oz', spot(1, 'gal'));
    expect([gallon.left, gallon.movements]).toEqual([10, []]);
    expect(gallon.record.structured_notes.inventoryDeductions).toEqual([expect.objectContaining({ amount: 1, amountUnit: 'gal', status: 'not_deducted' })]);
    expect((await visit(10, 'oz', spot(0.085, 'oz'))).left).toBe(9.915);
  });

  // The certificate's own close (project-completion.js). Returns the product's stock, movements and the visit's record.
  async function closePretreat(findings, { stock = 640, product = 'Termidor SC', twice = false } = {}) {
    const f = await seedVisit('termite_slab_pretreat');
    const row = await mockPg('products_catalog').where({ name: product, active: true }).first();
    let projectId;
    try {
      await mockPg('products_catalog').where({ id: row.id }).update({ inventory_on_hand: stock, inventory_unit: 'fl_oz' });
      await mockPg('scheduled_services').where({ id: f.serviceId }).update({ estimated_price: 0 });
      [{ id: projectId }] = await mockPg('projects').insert({ customer_id: f.customerId, scheduled_service_id: f.serviceId, project_type: 'pre_treatment_termite_certificate', created_by_tech_id: f.techId, status: 'sent', sent_at: new Date(), report_token: randomUUID().replace(/-/g, ''), findings: JSON.stringify({ product_name: product, ...findings }) }).returning('id');
      const { completeProjectBackedService } = require('../services/project-completion');
      await completeProjectBackedService({ projectId, knex: mockPg });
      if (twice) await completeProjectBackedService({ projectId, knex: mockPg });
      const { inventory_on_hand: left } = await mockPg('products_catalog').where({ id: row.id }).first('inventory_on_hand');
      return {
        left: left == null ? null : Number(left),
        movements: await mockPg('product_inventory_movements').where({ product_id: row.id, scheduled_service_id: f.serviceId }),
        record: await mockPg('service_records').where({ scheduled_service_id: f.serviceId }).first(),
      };
    } finally {
      await mockPg('product_inventory_movements').where({ scheduled_service_id: f.serviceId }).del();
      await mockPg('notifications').whereRaw("metadata->>'scheduledServiceId' = ?", [f.serviceId]).del();
      if (projectId) await mockPg('projects').where({ id: projectId }).del();
      await mockPg('products_catalog').where({ id: row.id }).update({ inventory_on_hand: row.inventory_on_hand, inventory_unit: row.inventory_unit });
      await cleanup(f);
    }
  }

  test('a slab pre-treat takes the concentrate in its gallons off stock, once', async () => {
    const visit = await closePretreat({ concentration_pct: '0.060', gallons_applied: '200 gallons' }, { twice: true });
    expect(visit.left).toBe(480); // 200 gal at 0.8 fl oz
    expect(visit.movements).toHaveLength(1);
    expect(visit.record.structured_notes.inventoryDeductions).toEqual([expect.objectContaining({ productName: 'Termidor SC', amount: 160, amountUnit: 'fl_oz', status: 'deducted' })]);
    const two = await closePretreat({ concentration_pct: '0.060', gallons_applied: '100', additional_applications: [{ product_name: 'Termidor SC', concentration_pct: '0.12%', gallons_applied: '10' }] });
    expect(two.left).toBe(544); // 80, and 10 gal at twice the strength
  });

  test('a pre-treat with no gallons, or never counted, takes nothing and is listed as missed', async () => {
    const blank = await closePretreat({ concentration_pct: '0.060', gallons_applied: '' });
    expect([blank.left, blank.movements, blank.record.structured_notes.inventoryDeductions[0].status]).toEqual([640, [], 'not_deducted']);
    const uncounted = await closePretreat({ concentration_pct: '0.060', gallons_applied: '200' }, { stock: null });
    expect([uncounted.left, uncounted.record.structured_notes.inventoryDeductions[0]]).toEqual([null, expect.objectContaining({ amount: 160, status: 'not_deducted' })]);
  });

  test('a pesticide sent as a material is not taken off', async () => {
    const visit = await stockAfterVisit({ serviceKey: 'rodent_exclusion_only', product: 'Contrac Blox', stock: 10, unit: 'each', body: exclusion((product) => [{ productId: product.id, amount: 1 }]) });
    expect([visit.left, visit.movements]).toEqual([10, []]);
  });

  test('the sheet is told the materials a visit can count, though no technician can pick them as products', async () => {
    const { sheetMaterials } = require('../services/visit-stock-usage');
    const labels = async (serviceKey, findingsType) => (await sheetMaterials(mockPg, { serviceKey, findingsType })).map(({ label }) => label);
    await mockPg('products_catalog').whereIn('name', [MESH, GLUE, TIES]).update({ tech_selectable: false });
    expect(await labels('rodent_exclusion_only', 'rodent_exclusion')).toEqual(expect.arrayContaining(['Steel wool pads', 'Wire mesh', 'Screws', 'Rubber-backed washers']));
    expect((await labels('rodent_exclusion_only', 'rodent_exclusion'))[0]).toBe('Steel wool pads');
    for (const key of ['rodent_trapping', 'rodent_trapping_followup']) expect(await labels(key, 'rodent_trapping')).toEqual(['Screws', 'Rubber-backed washers']);
    expect(await labels('rodent_trapping_exclusion', 'rodent_trapping')).toEqual(expect.arrayContaining(['Steel wool pads', 'Screws']));
    expect(await labels('german_roach', 'cockroach')).toEqual(['Glue boards']);
    for (const key of ['pest_general_quarterly', 'one_time_pest_control', 'pest_re_service']) expect(await labels(key, null)).toEqual(['Glue boards']);
    expect(await labels('lawn_care_recurring', null)).toEqual([]);
    await mockPg('products_catalog').insert({ name: 'Another brand glue board', category: 'rodent_trap', active: true });
    expect(await labels('german_roach', 'cockroach')).toEqual([]);
    await mockPg('products_catalog').where({ name: 'Another brand glue board' }).del();
  });

  const TRELONA = 'Trelona ATBS Bait Station';
  const pin = (n) => ({ shape: { type: 'circle', cx: 0.1 * n, cy: 0.2, r: 0.02 }, status: 'ok' });
  const stationVisit = (extra = {}) => ({
    structuredFindings: { type: 'termite_bait_station', values: { total_stations: '3', stations_checked: '3', stations_with_activity: '0', termite_activity: 'None observed', bait_consumption: 'None — bait intact' } },
    activityScore: 0, termiteStations: [pin(1), pin(2), pin(3)], ...extra,
  });
  const installVisit = (serviceKey, body, before) => stockAfterVisit({ serviceKey, product: TRELONA, stock: 11, unit: 'each', body, before });

  test('an install takes one Trelona a new station', async () => {
    for (const serviceKey of ['termite_installation_setup', 'termite_bait']) {
      const visit = await installVisit(serviceKey, stationVisit());
      expect([visit.left, visit.movements.length, visit.lines]).toEqual([8, 1, []]);
    }
  });

  test('stations already saved from the map that day count, with the ones still to be saved', async () => {
    const visit = await installVisit('termite_installation_setup', stationVisit(), (f) => mockPg('termite_stations').insert([4, 5].map((n) => ({
      customer_id: f.customerId, station_number: n, program: 'termite', geometry_image: JSON.stringify(pin(n).shape),
    }))));
    expect(visit.left).toBe(6);
  });

  test('a pin sent again where one is saved is not taken twice; one in the hole a moved or retired station left is new', async () => {
    const saved = (n, extra = {}) => async (f) => {
      const [row] = await mockPg('termite_stations').insert({ customer_id: f.customerId, station_number: n, program: 'termite', geometry_image: JSON.stringify(pin(n).shape), ...extra }).returning('id');
      return row.id;
    };
    expect((await installVisit('termite_installation_setup', stationVisit(), saved(1))).left).toBe(8);
    const old = { created_at: new Date('2025-01-05T17:00:00Z') };
    expect((await installVisit('termite_installation_setup', stationVisit(), saved(1, old))).left).toBe(9);
    for (const change of [{ retire: true }, { shape: pin(5).shape }]) {
      const body = stationVisit();
      const visit = await installVisit('termite_installation_setup', body, async (f) => { body.termiteStations = [...body.termiteStations, { id: await saved(1, old)(f), ...change }]; });
      expect(visit.left).toBe(8);
    }
  });

  test('a new pin takes nothing where a refused move leaves the station that was there', async () => {
    const old = { created_at: new Date('2025-01-05T17:00:00Z') };
    const save = async (f, n) => (await mockPg('termite_stations').insert({ customer_id: f.customerId, station_number: n, program: 'termite', geometry_image: JSON.stringify(pin(n).shape), ...old }).returning('id'))[0].id;
    // Station 1 may not take station 5's spot, so it stays in its own, where the first new pin is: two are new, not three.
    const refused = stationVisit();
    const visit = await installVisit('termite_installation_setup', refused, async (f) => {
      const first = await save(f, 1);
      await save(f, 5);
      refused.termiteStations = [{ id: first, shape: pin(5).shape }, ...refused.termiteStations];
    });
    expect(visit.left).toBe(9);
  });

  test('a second install the same day takes only its own stations', async () => {
    let first;
    const visit = await installVisit('termite_installation_setup', stationVisit({ termiteStations: [pin(3), pin(4), pin(5)] }), async (f) => {
      // One pin the first visit saved from the map and left off its sheet, and two its sheet saves.
      await mockPg('termite_stations').insert({ customer_id: f.customerId, station_number: 6, program: 'termite', geometry_image: JSON.stringify(pin(6).shape) });
      const booked = await mockPg('scheduled_services').where({ id: f.serviceId })
        .first('customer_id', 'property_id', 'technician_id', 'service_id', 'service_type', 'scheduled_date', 'status', 'estimated_duration_minutes');
      const serviceId = randomUUID();
      await mockPg('scheduled_services').insert({ ...booked, id: serviceId, window_start: '07:00', window_end: '08:00' });
      expect((await complete({ ...f, serviceId }, stationVisit({ termiteStations: [pin(1), pin(2)] }))).status).toBe(200);
      first = await mockPg('product_inventory_movements').where({ scheduled_service_id: serviceId }).first('id', 'quantity');
    });
    await mockPg('product_inventory_movements').where({ id: first.id }).del();
    expect([first.quantity, visit.movements[0].quantity, visit.left].map(Number)).toEqual([3, 3, 5]);
  });

  test('a rodent install takes one EVO Express a new station', async () => {
    for (const serviceKey of ['rodent_bait_setup', 'rodent_bait_quarterly']) {
      const visit = await stockAfterVisit({ serviceKey, product: 'EVO Express Rodent Bait Station', stock: 5, unit: 'each', body: {
        activityScore: 0, structuredFindings: { type: 'rodent_bait_station', values: { stations_checked: '3', station_actions: 'Refilled', bait_consumption: 'Moderate', bait_replaced: 'Yes' } },
        termiteStations: [pin(1), pin(2), pin(3)],
      } });
      expect([visit.left, visit.movements.length]).toEqual([2, 1]);
    }
  });

  test('a check, a station logged as a product and old stations put on the map for the first time take none', async () => {
    expect((await installVisit('termite_active_bait_quarterly', stationVisit())).left).toBe(11);
    const logged = await installVisit('termite_installation_setup', (product) => stationVisit({
      products: [{ productId: product.id, applicationMethod: 'station_check', totalAmount: 2, amountUnit: 'each', applicationArea: 'Perimeter', targets: [] }],
    }));
    expect([logged.left, logged.movements.length]).toEqual([9, 1]);
    const mapped = await installVisit('termite_bait', stationVisit(), async (f) => {
      const visit = await mockPg('scheduled_services').where({ id: f.serviceId }).first('service_id', 'technician_id', 'property_id');
      await mockPg('scheduled_services').insert({ ...visit, customer_id: f.customerId, service_type: 'Termite Bait', scheduled_date: '2026-01-05', status: 'completed' });
    });
    expect(mapped.left).toBe(11);
  });

  const line = (method, totalAmount, amountUnit, extra = {}) => (product) => ([
    { productId: product.id, applicationMethod: method, totalAmount, amountUnit, applicationArea: 'Fixture area', targets: [], ...extra },
  ]);
  const baitStation = { activityScore: 2, structuredFindings: { type: 'rodent_bait_station', values: { stations_checked: '4', station_actions: 'Refilled', bait_consumption: 'Moderate', bait_replaced: 'Yes' } } };
  const FOAM = {
    products_used: 'Termidor Foam', epa_registration: '499-563', gallons_or_amount: '20 fl oz Termidor Foam',
    treatment_method: 'Foam / void injection', percent_solution: '0.005%', posted_notice: 'Not applicable',
  };
  const mosquitoPlan = { structuredObservations: ['No standing-water source found'], protocolActionsCompleted: ['Directed barrier treatment'], areasServiced: ['Shrubs / landscape beds'] };

  // [what, service, product, stock before, its unit, product line, other fields, stock after]
  test.each([
    ['bait blocks stocked by the block', 'rodent_bait_quarterly', 'Tomcat Bait Chunx with Bromethalin', 64, 'each', line('bait_placement', 24, 'each'), baitStation, 40],
    ['bait blocks stocked by the pound', 'rodent_bait_quarterly', 'Tomcat Bait Chunx with Bromethalin', 4, 'lb', line('bait_placement', 24, 'each'), baitStation, 2.5],
    ['Bora-Care', 'bora_care', 'Bora-Care', 5, 'gal', line('wood_spray', 256, 'fl_oz'), {}, 3],
    ['termite foam', 'foam_drill', 'Termidor Foam', 60, 'fl_oz', line('foam', 20, 'fl_oz'), { structuredFindings: { type: 'termite_treatment', values: FOAM } }, 40],
    ['the mosquito barrier spray', 'mosquito_monthly', 'Suspend Polyzone', 64, 'fl_oz', line('foliar_spray', 4.7, 'fl_oz', { applicationArea: 'Shrubs / landscape beds', areaValue: 6500, areaUnit: 'sqft' }), mosquitoPlan, 59.3],
    ['mosquito dunks', 'mosquito_monthly', 'Summit Mosquito Dunk Tablets', 20, 'each', line('spot_treatment', 3, 'each', { applicationArea: 'Standing-water source' }), mosquitoPlan, 17],
    ['ant gel stocked in grams', 'pest_general_quarterly', 'Advion Ant Bait Gel', 30, 'g', line('bait_placement', 5, 'g', { targets: ['ants'] }), {}, 25],
    ['In2Care refills', 'mosquito_monthly', 'In2Care In2Mix Refill Sachets', 25, 'each', line('station_check', 4, 'each', { applicationArea: 'Shrubs / landscape beds' }), { ...mosquitoPlan, protocolActionsCompleted: ['Mosquito stations installed or serviced'] }, 21],
  ])('%s: stock goes down by what the visit logs', async (_what, serviceKey, name, stock, unit, products, extra, left) => {
    const visit = await stockAfterVisit({ serviceKey, product: name, stock, unit, body: (product) => ({ ...extra, products: products(product) }) });
    expect(visit.movements).toHaveLength(1);
    expect(visit.left).toBeCloseTo(left, 3);
  });
});
