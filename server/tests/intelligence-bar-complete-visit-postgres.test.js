/**
 * IB complete_visit through the real completeScheduledService on a real Postgres. Self-skips without DATABASE_URL. The
 * text, the review enrollment, Stripe and every outside service are faked; synthetic customers only; nothing is sent.
 *
 * Wiring copied from complete-scheduled-service-first-review-ask-postgres.test.js.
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
// The front yard photo of a lawn visit: the file store and the model are faked, the read and its rows are real.
jest.mock('@aws-sdk/client-s3', () => ({ ...jest.requireActual('@aws-sdk/client-s3'), S3Client: jest.fn(() => ({ send: async () => ({}) })) }));
jest.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: jest.fn(async () => 'https://example.test/photo.jpg') }));
jest.mock('../services/llm/call', () => ({ ...jest.requireActual('../services/llm/call'), dispatchWithFallback: jest.fn(async () => ({ ok: false, failures: [] })) }));
jest.mock('../services/lawn-visit-delivery', () => ({ ...jest.requireActual('../services/lawn-visit-delivery'), deliverConfirmedAssessment: jest.fn(async () => ({})) }));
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
jest.mock('../services/review-request', () => ({ ...jest.requireActual('../services/review-request'), reportTextAnchorForRecord: jest.fn(async () => null), reportTextAnchorForVisit: jest.fn(async () => null),
  enrollPostService: jest.fn(async () => ({ started: true })), completionReviewDelay: jest.fn(() => undefined),
  createInline: jest.fn(async () => ({ url: 'https://example.test/review-link', requestId: 'rr-fixture' })), markInlineDelivered: jest.fn(async () => {}),
}));

const knex = require('knex');
const { testPhone } = require('./helpers/test-phone');
const { randomUUID } = require('crypto');
const { etDateString } = require('../utils/datetime-et');
const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
const ReviewService = require('../services/review-request');

const postgres = process.env.DATABASE_URL ? describe : describe.skip;
let mockPg;
jest.setTimeout(120000);

postgres('complete_visit on real Postgres', () => {
  const GATES = ['GATE_IB_PLATFORM', 'GATE_IB_COMPLETE_VISIT', 'GATE_IB_COMPLETE_TREE_LAWN', 'GATE_IB_COMPLETE_TRAP_MOSQUITO', 'GATE_IB_COMPLETE_TERMITE', 'GATE_IB_COMPLETE_LAWN', 'GATE_IB_COMPLETE_OUTCOMES', 'GATE_LAWN_FAST_COMPLETE', 'GATE_LAWN_VISIT_ASSESSMENT', 'GATE_RESERVICE_ASKS'];
  const saved = {}; const made = [];
  const product = { id: randomUUID(), name: `Fixture Barrier ${randomUUID().slice(0, 8)}` };
  let tool; let techId;

  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
    process.env.DATA_HYGIENE_VAULT_KEY = 'synthetic-visit-summary-test-key';
    for (const key of GATES) { saved[key] = process.env[key]; process.env[key] = 'true'; }
    mockPg = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 6 } });
    tool = require('../services/intelligence-bar/complete-visit-tools').executeCompleteVisitTool;
    techId = randomUUID();
    await mockPg('technicians').insert({ id: techId, name: 'Fixture Technician', role: 'technician', active: true });
    await mockPg('products_catalog').insert({ id: product.id, name: product.name, category: 'insecticide', formulation: 'SC', active: true, tech_selectable: true, inventory_on_hand: 50, inventory_unit: 'fl_oz' });
  });
  beforeEach(() => { sendCustomerMessage.mockClear(); ReviewService.enrollPostService.mockClear(); });
  afterAll(async () => {
    for (const customerId of made) {
      const visits = await mockPg('scheduled_services').where({ customer_id: customerId }).pluck('id');
      const records = await mockPg('service_records').where({ customer_id: customerId }).pluck('id');
      await mockPg('property_application_history').where({ customer_id: customerId }).del().catch(() => {});
      await mockPg('staged_service_completions').whereIn('scheduled_service_id', visits).del().catch(() => {});
      await mockPg('dispatch_alerts').whereIn('job_id', visits).del().catch(() => {});
      await mockPg('service_products').whereIn('service_record_id', records).del().catch(() => {});
      await mockPg('service_completion_attempts').whereIn('service_id', visits).del().catch(() => {});
      await mockPg('invoices').where({ customer_id: customerId }).del().catch(() => {});
      await mockPg('service_records').where({ customer_id: customerId }).del().catch(() => {});
      await mockPg('scheduled_services').where({ customer_id: customerId }).del().catch(() => {});
      await mockPg('customer_properties').where({ customer_id: customerId }).del().catch(() => {});
      await mockPg('customers').where({ id: customerId }).del().catch(() => {});
    }
    await mockPg('products_catalog').where({ id: product.id }).del().catch(() => {});
    await mockPg('technicians').where({ id: techId }).del().catch(() => {});
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await mockPg.destroy();
  });

  async function seed(serviceKey, { price = null, visit = {} } = {}) {
    const f = { customerId: randomUUID(), id: randomUUID() };
    made.push(f.customerId);
    const service = await mockPg('services').where({ service_key: serviceKey }).first('id', 'name');
    await mockPg('customers').insert({ id: f.customerId, first_name: 'Fixture', last_name: 'Complete', phone: testPhone(), email: `${f.customerId}@example.invalid`, property_type: 'residential', autopay_enabled: false, billing_mode: price ? 'per_application' : null, per_application_fee: price });
    const [property] = await mockPg('customer_properties').insert({ customer_id: f.customerId, address_line1: '100 Fixture Street', city: 'Fixture City', zip: '34201', is_primary: true }).returning('*');
    await mockPg('scheduled_services').insert({ id: f.id, customer_id: f.customerId, property_id: property.id, technician_id: techId, service_id: service.id, service_type: service.name, scheduled_date: etDateString(), window_start: '09:00', window_end: '10:00', status: 'confirmed', estimated_duration_minutes: 30, estimated_price: price, is_recurring: serviceKey !== 'pest_re_service', is_callback: serviceKey === 'pest_re_service', ...visit });
    return f;
  }
  const input = (f, extra) => ({ appointment_id: f.id, products: [{ name: product.name, amount: 4, unit: 'oz', method: 'perimeter_spray' }], areas: ['Outside'], report: 'Treated the outside of the home for ants.', ...extra });
  // The summary the customer's own report page prints.
  const printed = async (recordId) => {
    const { loadServiceRecordForPdf } = require('../services/service-report/pdf-queue');
    const { buildReportV1Data } = require('../services/service-report/report-data');
    return (await buildReportV1Data(await loadServiceRecordForPdf(recordId, mockPg), 'fixture', mockPg, { skipNarrativeGeneration: true })).summary;
  };
  let signedIn = null; // who confirms the card
  const run = (f, card, extra) => tool('complete_visit', { ...input(f, extra), ...(card ? { confirmed: true, _verified_complete_visit_version: JSON.parse(JSON.stringify(card._version)) } : {}) }, { isAdmin: true, fullAccess: false, technicianId: signedIn });
  const statusOf = async (f) => (await mockPg('scheduled_services').where({ id: f.id }).first('status')).status;
  const stock = async () => Number((await mockPg('products_catalog').where({ id: product.id }).first('inventory_on_hand')).inventory_on_hand);

  test('a regular visit: the card writes nothing; Confirm records it, takes stock, invoices what the card said and texts once', async () => {
    const f = await seed('pest_general_quarterly', { price: 100 });
    const before = await stock();
    const card = await run(f);
    expect(card).toMatchObject({ preview: true, bill: { invoice: expect.any(Number) }, products: [{ name: product.name, amount: '4 fl oz' }] });
    expect(await statusOf(f)).toBe('confirmed');
    expect(await mockPg('service_records').where({ customer_id: f.customerId })).toHaveLength(0);
    expect(sendCustomerMessage).not.toHaveBeenCalled();

    const done = await run(f, card);
    expect(done).toMatchObject({ success: true, note: expect.stringMatching(/The report was texted to the customer/) });
    expect(await statusOf(f)).toBe('completed');
    const [record] = await mockPg('service_records').where({ customer_id: f.customerId });
    expect(record.technician_notes).toBe('Treated the outside of the home for ants.');
    expect(await printed(record.id)).toBe('Treated the outside of the home for ants.');
    const [line] = await mockPg('service_products').where({ service_record_id: record.id });
    expect(line).toMatchObject({ product_name: product.name, amount_unit: 'fl_oz', application_method: 'perimeter_spray' });
    expect(Number(line.total_amount)).toBe(4);
    expect(await stock()).toBe(before - 4);
    const invoices = await mockPg('invoices').where({ customer_id: f.customerId });
    expect(invoices.map((row) => Number(row.total))).toEqual([card.bill.invoice]);
    expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
    expect(ReviewService.enrollPostService).toHaveBeenCalledTimes(1);

    expect(await run(f, card)).toMatchObject({ code: 'already_finished', preview_changed: true });
    expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
  });

  test('a re-service: asks about what the customer reported, bills nothing, and freezes the answer on the record', async () => {
    const f = await seed('pest_re_service', { visit: { customer_request: 'Ants in the kitchen again', customer_request_source: 'text' } });
    const asked = await run(f);
    expect(asked).toMatchObject({ code: 'missing_answers' });
    const extra = { customer_answers: asked.customer_reported.map((item) => ({ item_id: item.item_id, answer: 'treated', products: [product.name] })) };
    const card = await run(f, null, extra);
    expect(card).toMatchObject({ preview: true, pay_link: false, bill: { invoice: null } });
    expect(await run(f, card, extra)).toMatchObject({ success: true, invoice_id: null });
    expect(await statusOf(f)).toBe('completed');
    expect(await mockPg('invoices').where({ customer_id: f.customerId })).toHaveLength(0);
    const record = await mockPg('service_records').where({ customer_id: f.customerId }).first();
    expect(await printed(record.id)).toBe('Treated the outside of the home for ants.');
    const frozen = (typeof record.service_data === 'string' ? JSON.parse(record.service_data) : record.service_data).reserviceAsks;
    expect(frozen.answers).toEqual({ [asked.customer_reported[0].item_id]: { answer: 'treated', productIds: [product.id] } });
  });

  test.each([
    ['tree_shrub_6week', { method: 'foliar_spray' }, {}, 'foliar_spray', null],
    ['lawn_re_service', { method: 'broadcast_spray', sqft: 5000 }, { is_recurring: false, is_callback: true }, 'broadcast_spray', 5000],
  ])('%s: completes with its own findings, prints the approved report and texts once', async (key, applied, visit, method, sqft) => {
    const f = await seed(key, { visit });
    const extra = { areas: undefined, products: [{ name: product.name, amount: 4, unit: 'oz', ...applied }], report: 'Treated the plants and grass at the front.' };
    const card = await run(f, null, extra);
    expect(card).toMatchObject({ preview: true });
    expect(await statusOf(f)).toBe('confirmed');
    expect(await run(f, card, extra)).toMatchObject({ success: true });
    expect(await statusOf(f)).toBe('completed');
    const record = await mockPg('service_records').where({ customer_id: f.customerId }).first();
    const line = await mockPg('service_products').where({ service_record_id: record.id }).first();
    expect(line).toMatchObject({ product_name: product.name, amount_unit: 'fl_oz', application_method: method });
    expect([Number(line.total_amount), line.area_value == null ? null : Number(line.area_value)]).toEqual([4, sqft]);
    expect(await printed(record.id)).toBe('Treated the plants and grass at the front.');
    expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
    expect(await mockPg('invoices').where({ customer_id: f.customerId })).toHaveLength(card.bill.invoice ? 1 : 0);
  });

  test.each([
    ['rodent_trapping', { price: 195 }, { traps: { set: 6, rodent: 'Roof rat' } }, []],
    ['rodent_trapping_followup', {}, { traps: { checked: 2, caught: 1, caught_in: [1], not_reached: [3], rodent: 'Roof rat' } }, []],
    ['mosquito_monthly', { is_recurring: true }, { tank_gallons: 3 }, [['Adjourn SC', 3.3], ['Tekko Pro IGR', 3]]],
    ['mosquito_monthly', { is_recurring: true }, { products: [{ name: 'dunk', amount: 2, unit: 'each' }] }, [['Summit Mosquito Dunk Tablets', 2]]],
    ['mosquito_one_time', {}, { products: [{ name: 'Suspend Polyzone', amount: 3, unit: 'fl oz' }] }, [['Suspend Polyzone', 3]]],
    ['termite_trenching', { price: 900 }, { products: [{ name: 'Termidor SC' }], termite: { feet: 120, depth_ft: 1, notice_posted: true } }, [['Termidor SC', 38.4]]],
    ['foam_drill', {}, { products: [{ name: 'Termidor Foam', amount: 20, unit: 'oz' }], termite: { notice_posted: true, areas: ['Wall void'] } }, [['Termidor Foam', 20]]],
  ])('%s: completes with its own findings, prints the approved report and texts once', async (key, { price = null, ...visit }, said, used) => {
    // The office added Adjourn in Inventory, so a new database has none.
    const adjourn = { name: 'Adjourn SC', active: true };
    if (!(await mockPg('products_catalog').where(adjourn).first('id'))) await mockPg('products_catalog').insert({ ...adjourn, category: 'insecticide', formulation: 'SC', epa_reg_number: '91234-243' });
    const f = await seed(key, { price, visit: { is_recurring: false, ...visit } });
    const mapped = Boolean(said.traps?.caught_in);
    if (mapped) {
      await mockPg('termite_stations').insert([1, 2, 3].map((n) => ({ customer_id: f.customerId, station_number: n, program: 'trapping', owned_by: 'waves', created_at: new Date(Date.now() - 5 * 86400000),
        geometry_image: JSON.stringify({ type: 'circle', cx: 0.2 * n, cy: 0.5, r: 0.02 }) })));
    }
    const extra = { areas: undefined, products: undefined, report: 'Finished the work at the back of the home.', ...said };
    const card = await run(f, null, extra);
    expect(card).toMatchObject({ preview: true, bill: { invoice: price ? expect.any(Number) : null } });
    expect(await run(f, card, extra)).toMatchObject({ success: true, invoice_id: price ? expect.any(String) : null });
    if (price) expect(Number((await mockPg('invoices').where({ customer_id: f.customerId }).first('total')).total)).toBe(card.bill.invoice);
    expect(await statusOf(f)).toBe('completed');
    const record = await mockPg('service_records').where({ customer_id: f.customerId }).first();
    const lines = await mockPg('service_products').where({ service_record_id: record.id });
    expect(lines.map((line) => [line.product_name, Number(line.total_amount)]).sort()).toEqual(used);
    if (said.traps) {
      const data = typeof record.service_data === 'string' ? JSON.parse(record.service_data) : record.service_data;
      expect(data.typedReportSnapshot.values).toMatchObject({ species: 'Roof rat', traps_checked: String(said.traps.set ?? said.traps.checked) });
    }
    const checks = await mockPg('termite_station_checks as c').join('termite_stations as s', 's.id', 'c.station_id').where({ 's.customer_id': f.customerId }).orderBy('s.station_number').pluck('c.status');
    expect(checks).toEqual(mapped ? ['activity', 'ok', 'inaccessible'] : []);
    expect(await printed(record.id)).toContain('Finished the work at the back of the home.');
    expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
  });

  describe('a regular lawn visit', () => {
    const { answer, finding } = require('./helpers/lawn-visit-fixtures');
    const { dispatchWithFallback } = require('../services/llm/call');
    const front = require('../services/lawn-front-photo');
    const Lawn = require('../services/lawn-fast-complete');
    const said = { products: undefined, areas: undefined, report: undefined, lawn: { as_planned: true } };
    const bucket = require('../config').s3;
    let was; let jpeg;
    beforeAll(async () => {
      was = bucket.bucket; bucket.bucket = 'test-photos';
      jpeg = await require('sharp')({ create: { width: 40, height: 30, channels: 3, background: { r: 60, g: 130, b: 50 } } }).jpeg().toBuffer();
      const real = Lawn.buildLawnFastContext;
      jest.spyOn(Lawn, 'buildLawnFastContext').mockImplementation(async (...args) => {
        const ctx = await real(...args);
        const item = { productId: product.id, name: product.name, amount: 4, amountUnit: 'fl oz', applicationMethod: 'broadcast_spray', ratePer1000: 0.8, rateUnit: 'fl oz', treatedSqft: 5000 };
        return { ...ctx, readFailures: [], plannedProductsUnavailable: null, plannedProducts: { source: 'plan', items: [item], addOns: [] } };
      });
    });
    beforeEach(() => { dispatchWithFallback.mockClear(); });
    afterAll(() => { bucket.bucket = was; Lawn.buildLawnFastContext.mockRestore(); });
    const reads = (over) => dispatchWithFallback.mockResolvedValueOnce({ ok: true, provider: 'gemini', model: 'fixture', usage: {}, failures: [],
      json: answer({ photo_quality: [{ photo: 1, quality: 'adequate', issue: '' }], findings: [finding({ photo_refs: [1] })], ...over }) });
    const take = (f, originalName = 'glasses.jpg', buffer = jpeg) => front.uploadVisitPhoto({ scheduledServiceId: f.id, actor: { techRole: 'technician', technicianId: techId }, openVisitOnly: true, buffer, originalName, mimeType: 'image/jpeg' });
    const assessments = (f) => mockPg('lawn_assessments').where({ service_id: f.id });
    const until = async (check) => { for (let i = 0; i < 100; i += 1) { if (await check()) return; await new Promise((r) => { setTimeout(r, 50); }); } throw new Error('never happened'); };
    const waiting = (f) => mockPg('scheduled_service_photo_staging').where({ scheduled_service_id: f.id });

    test('the first glasses photo is read once; "as planned" confirms it, completes, invoices and texts once', async () => {
      const f = await seed('lawn_care_monthly', { price: 65 });
      expect(await run(f, null, said)).toMatchObject({ missing: [expect.stringMatching(/for a photo of the front yard/)] });
      reads();
      await take(f);
      await until(async () => (await assessments(f)).length === 1 && (await waiting(f)).length === 0);
      await take(f); // the same photo again: known, not kept twice
      expect(await waiting(f)).toHaveLength(0);
      await take(f, 'glasses.jpg', await require('sharp')(jpeg).negate().jpeg().toBuffer());
      await new Promise((r) => { setTimeout(r, 300); });
      expect(await waiting(f)).toHaveLength(1);
      expect(dispatchWithFallback).toHaveBeenCalledTimes(1);
      const card = await run(f, null, said);
      expect(card).toMatchObject({ preview: true, products: [{ name: product.name, as_planned: true }], counted: [expect.stringMatching(/^The front yard photo shows /)] });
      expect((await assessments(f))[0].confirmed_by_tech).toBe(false);
      expect(sendCustomerMessage).not.toHaveBeenCalled();

      expect(await run(f, card, said)).toMatchObject({ success: true });
      expect((await assessments(f))[0].confirmed_by_tech).toBe(true);
      expect(await statusOf(f)).toBe('completed');
      const record = await mockPg('service_records').where({ customer_id: f.customerId }).first();
      expect(await mockPg('service_products').where({ service_record_id: record.id })).toEqual([expect.objectContaining({ product_name: product.name, application_method: 'broadcast_spray', amount_unit: 'fl_oz' })]);
      expect((await mockPg('invoices').where({ customer_id: f.customerId })).map((invoice) => Number(invoice.total))).toEqual([card.bill.invoice]);
      expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
    });

    test('an assessment confirmed on the sheet, with no run behind it, completes and claims nothing about the photo', async () => {
      const f = await seed('lawn_care_monthly');
      const { property_id } = await mockPg('scheduled_services').where({ id: f.id }).first('property_id');
      await mockPg('lawn_assessments').insert({ customer_id: f.customerId, service_id: f.id, property_id, service_date: etDateString(), confirmed_by_tech: true, confirmed_at: new Date() });
      const card = await run(f, null, said);
      expect(card).toMatchObject({ counted: ['The lawn photos were confirmed on the lawn sheet'] });
      expect(await run(f, card, said)).toMatchObject({ success: true });
      expect(await statusOf(f)).toBe('completed');
    });

    test('no other photo, no other visit and nothing while switched off is read', async () => {
      const f = await seed('lawn_care_monthly', { price: 65 });
      await take(f, 'photo.jpg');
      await take(await seed('pest_general_quarterly', { price: 100 }));
      process.env.GATE_IB_COMPLETE_LAWN = 'false';
      try { await take(f); } finally { process.env.GATE_IB_COMPLETE_LAWN = 'true'; }
      await new Promise((r) => { setTimeout(r, 400); });
      expect(dispatchWithFallback).not.toHaveBeenCalled();
      expect(await run(f, null, said)).toMatchObject({ missing: [expect.stringMatching(/still being checked/)] });
    });
  });

  describe('a visit that did not go as normal', () => {
    const nothing = { products: undefined, areas: undefined, report: undefined };
    const after = async (f) => ({
      record: await mockPg('service_records').where({ customer_id: f.customerId }).first(),
      invoices: await mockPg('invoices').where({ customer_id: f.customerId }),
      alerts: await mockPg('dispatch_alerts').where({ job_id: f.id }).select('type', 'payload'),
      visit: await mockPg('scheduled_services').where({ id: f.id }).first('status', 'internal_notes'),
    });
    const text = (value) => (typeof value === 'string' ? value : JSON.stringify(value));

    test.each(['pest_general_quarterly', 'lawn_care_monthly', 'tree_shrub_6week', 'rodent_trapping', 'mosquito_monthly', 'termite_trenching'])('%s not finished: nothing sent, nothing billed, the office is told why', async (key) => {
      const f = await seed(key, { price: 100, visit: { create_invoice_on_complete: true } });
      const before = await stock();
      const extra = { ...nothing, outcome: 'incomplete', outcome_note: 'The back gate was locked' };
      const card = await run(f, null, extra);
      expect(card).toMatchObject({ preview: true, sends_nothing: true, bill: { invoice: null } });
      expect(await run(f, card, extra)).toMatchObject({ success: true, invoice_id: null });
      const { record, invoices, alerts, visit } = await after(f);
      expect(record.status).toBe('incomplete');
      expect(visit.status).toBe('completed');
      expect(invoices).toHaveLength(0);
      expect(alerts.map((alert) => alert.type)).toEqual(['visit_incomplete']);
      expect(text(alerts[0].payload)).toMatch(/The back gate was locked/);
      expect(sendCustomerMessage).not.toHaveBeenCalled();
      expect(ReviewService.enrollPostService).not.toHaveBeenCalled();
      expect(await stock()).toBe(before);
    });

    test.each(['pest_general_quarterly', 'pest_re_service'])('%s declined: one text, the report read out on the card, no bill, no review ask', async (key) => {
      const f = await seed(key);
      const extra = { ...nothing, outcome: 'customer_declined', outcome_note: 'Has guests today' };
      const card = await run(f, null, extra);
      expect(card).toMatchObject({ preview: true, bill: { invoice: null } });
      expect(await run(f, card, extra)).toMatchObject({ success: true, invoice_id: null });
      const { record, invoices, visit } = await after(f);
      expect(invoices).toHaveLength(0);
      expect(await printed(record.id)).toBe(card.report);
      expect(visit.internal_notes).toMatch(/Has guests today/);
      expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
      expect(text(sendCustomerMessage.mock.calls)).not.toMatch(/guests|is done/);
      expect(ReviewService.enrollPostService).not.toHaveBeenCalled();
    });

    test('a customer who pays for each treatment: the finished visit bills, the declined one does not', async () => {
      const f = await seed('pest_general_quarterly', { price: 100, visit: { create_invoice_on_complete: false } });
      await mockPg('customers').where({ id: f.customerId }).update({ billing_mode: 'per_application', waveguard_tier: null });
      expect(await run(f)).toMatchObject({ bill: { invoice: expect.any(Number) } });
      const extra = { ...nothing, outcome: 'customer_declined' };
      const card = await run(f, null, extra);
      expect(card).toMatchObject({ preview: true, bill: { invoice: null } });
      expect(await run(f, card, extra)).toMatchObject({ success: true, invoice_id: null });
      expect((await after(f)).invoices).toHaveLength(0);
    });

    test('a visit set to bill on completion is billed even when declined, so it goes to its sheet', async () => {
      const f = await seed('pest_general_quarterly', { price: 100, visit: { create_invoice_on_complete: true } });
      expect(await run(f, null, { ...nothing, outcome: 'customer_declined' })).toMatchObject({ code: 'bills_anyway' });
    });

    test.each(['pest_general_quarterly', 'lawn_care_monthly', 'tree_shrub_6week', 'rodent_trapping_followup', 'mosquito_monthly', 'termite_trenching'])('%s only looked at: his words are the report, one text, and no bill even where the visit bills on completion', async (key) => {
      const f = await seed(key, { price: 100, visit: { create_invoice_on_complete: true } });
      const extra = { ...nothing, outcome: 'inspection_only', report: 'Looked around the home and found nothing to treat.' };
      const card = await run(f, null, extra);
      expect(card).toMatchObject({ preview: true, bill: { invoice: null } });
      expect(await run(f, card, extra)).toMatchObject({ success: true, invoice_id: null });
      const { record, invoices } = await after(f);
      expect(invoices).toHaveLength(0);
      expect(await printed(record.id)).toBe(extra.report);
      expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
      expect(ReviewService.enrollPostService).not.toHaveBeenCalled();
    });

    test.each([
      ['follow_up_needed', 'Check the garage nest', 1],
      ['customer_concern', 'Ants came back in the kitchen', 0],
    ])('%s: billed, texted and taken from stock as usual, and the office is told', async (outcome, outcome_note, reviews) => {
      const f = await seed('pest_general_quarterly', { price: 100 });
      const before = await stock();
      const extra = { outcome, outcome_note };
      const card = await run(f, null, extra);
      expect(await run(f, card, extra)).toMatchObject({ success: true });
      const { record, invoices, alerts, visit } = await after(f);
      expect(invoices.map((row) => Number(row.total))).toEqual([card.bill.invoice]);
      expect(alerts.map((alert) => alert.type)).toEqual([outcome]);
      expect(await stock()).toBe(before - 4);
      expect(await printed(record.id)).toBe('Treated the outside of the home for ants.');
      expect(outcome === 'customer_concern' ? text(record.structured_notes) : visit.internal_notes).toContain(outcome_note);
      expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
      expect(ReviewService.enrollPostService).toHaveBeenCalledTimes(reviews);
    });
  });

  describe('the minute before a finished visit goes out (GATE_IB_UNDO_VISIT)', () => {
    const Staged = require('../services/staged-service-completion');
    const Undo = require('../services/glasses-undo');
    const HOLD = ['GATE_IB_UNDO_VISIT', 'GATE_FAST_COMPLETE_UNDO_SEND'];
    beforeAll(() => { signedIn = techId; for (const key of HOLD) { saved[key] = process.env[key]; process.env[key] = 'true'; } });
    afterAll(() => { signedIn = null; for (const key of HOLD) delete process.env[key]; });
    const undo = async () => (await Undo.answer({ tech: { id: techId } })).say;
    // What glasses-commands.js keeps of a double press; the presses themselves run in glasses-commands-db.test.js.
    let pass;
    beforeAll(async () => { [{ id: pass }] = await mockPg('glasses_passes').insert({ technician_id: techId, session_sid: randomUUID(), token_version: 1, expires_at: new Date(Date.now() + 3600000) }).returning('id'); });
    afterAll(() => mockPg('glasses_passes').where({ id: pass }).del());
    beforeEach(() => mockPg('glasses_commands').where({ pass_id: pass }).del());
    const press = async (f) => {
      const result = await run(f, await run(f));
      const [{ id }] = await mockPg('ib_pending_actions').insert({ tool_name: 'complete_visit', params: {}, params_hash: 'x', requested_by: techId, expires_at: new Date(), result: JSON.stringify(result) }).returning('id');
      await mockPg('glasses_commands').insert({ pass_id: pass, request_id: randomUUID(), action: 'complete_visit', card_id: id, pressed_at: new Date(), press_outcome: 'completed' });
      return result;
    };
    const nothingYet = async (f) => {
      expect(await statusOf(f)).toBe('confirmed');
      for (const table of ['service_records', 'invoices']) expect(await mockPg(table).where({ customer_id: f.customerId })).toHaveLength(0);
      expect(sendCustomerMessage).not.toHaveBeenCalled();
    };
    // The real sweep, run as if the minute had passed, for this visit alone.
    const afterTheMinute = async (f) => {
      await mockPg('staged_service_completions').where({ scheduled_service_id: f.id, status: 'pending' }).update({ send_after: new Date(Date.now() - 1000) });
      return Staged.sweepDueStagedCompletions({ knex: mockPg });
    };

    test('confirmed: nothing goes out for a minute; undo stops it for good; said again, it finishes once', async () => {
      const f = await seed('pest_general_quarterly', { price: 100 });
      const before = await stock();
      const card = await run(f);
      expect(card.held).toBe(true);
      expect(await press(f)).toMatchObject({ success: true, said: 'It goes out in one minute. Say undo to stop it.' });
      await nothingYet(f);
      expect(await undo()).toBe('Stopped. Nothing was sent or billed. The visit for Fixture Complete is open again.');
      await afterTheMinute(f);
      await nothingYet(f);
      expect(await stock()).toBe(before);
      expect(await undo()).toBe(Undo.SAY.already);

      expect(await press(f)).toMatchObject({ success: true });
      await afterTheMinute(f);
      expect(await statusOf(f)).toBe('completed');
      expect((await mockPg('invoices').where({ customer_id: f.customerId })).map((row) => Number(row.total))).toEqual([card.bill.invoice]);
      expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
      expect(await undo()).toBe(Undo.SAY.tooLate);
      expect(await statusOf(f)).toBe('completed');
    });

    test('a finish that already started, or failed part way, is never called stopped', async () => {
      const f = await seed('pest_general_quarterly', { price: 100 });
      await press(f);
      const row = () => mockPg('staged_service_completions').where({ scheduled_service_id: f.id });
      for (const [status, say] of [['committing', Undo.SAY.tooLate], ['failed', Undo.SAY.failed]]) {
        await row().update({ status });
        expect(await undo()).toBe(say);
        expect((await row().first()).status).toBe(status);
      }
      // It fails between the read and the stop.
      await row().update({ status: 'pending' });
      const real = Staged.cancelStagedCompletion;
      jest.spyOn(Staged, 'cancelStagedCompletion').mockImplementationOnce(async (args) => { await row().update({ status: 'failed' }); return real(args); });
      expect(await undo()).toBe(Undo.SAY.failed);
      expect((await row().first()).status).toBe('failed');
    });

    test("another login's visit, and one finished on a screen, are never touched", async () => {
      const [pressed, onScreen] = [await seed('pest_general_quarterly', { price: 100 }), await seed('pest_general_quarterly', { price: 100 })];
      await run(onScreen, await run(onScreen));
      expect(await undo()).toBe(Undo.SAY.none);
      await press(pressed);
      await mockPg('staged_service_completions').where({ scheduled_service_id: onScreen.id }).update({ created_at: new Date(Date.now() + 1000) }); // the newest one
      expect((await Undo.answer({ tech: { id: randomUUID() } })).say).toBe(Undo.SAY.none);
      const statuses = async () => Promise.all([pressed, onScreen].map(async (f) => (await mockPg('staged_service_completions').where({ scheduled_service_id: f.id }).first('status')).status));
      expect(await statuses()).toEqual(['pending', 'pending']);
      expect(await undo()).toMatch(/^Stopped/);
      expect(await statuses()).toEqual(['cancelled', 'pending']);
      await mockPg('staged_service_completions').where({ scheduled_service_id: onScreen.id }).update({ status: 'cancelled' });
    });

    test.each([['switched off', 'true', 'false'], ['switched on', 'false', 'true']])('the minute %s after the card: nothing runs, a fresh card is asked for', async (_label, before, after) => {
      const f = await seed('pest_general_quarterly', { price: 100 });
      try {
        process.env.GATE_FAST_COMPLETE_UNDO_SEND = before;
        const card = await run(f);
        process.env.GATE_FAST_COMPLETE_UNDO_SEND = after;
        expect(await run(f, card)).toMatchObject({ code: 'preview_changed' });
        await nothingYet(f);
        expect(await mockPg('staged_service_completions').where({ scheduled_service_id: f.id })).toHaveLength(0);
      } finally { process.env.GATE_FAST_COMPLETE_UNDO_SEND = 'true'; }
    });

    test('without the hold there is no wait, and undo does not pretend', async () => {
      process.env.GATE_FAST_COMPLETE_UNDO_SEND = 'false';
      try {
        await mockPg('staged_service_completions').where({ created_by_technician_id: techId }).del();
        const f = await seed('pest_general_quarterly', { price: 100 });
        expect((await run(f)).held).toBeUndefined();
        expect((await press(f)).said).toBeUndefined();
        expect(await statusOf(f)).toBe('completed');
        expect(await undo()).toBe(Undo.SAY.tooLate);
      } finally { process.env.GATE_FAST_COMPLETE_UNDO_SEND = 'true'; }
    });
  });

  test.each(['pest_rodent_quarterly', 'pest_termite_bait_quarterly', 'pest_initial_german_knockdown', 'german_roach'])('%s is sent to its own sheet', async (key) => {
    const f = await seed(key);
    expect(await run(f)).toMatchObject({ code: 'wrong_visit_type' });
  });

  test('a visit reassigned between the last check and the completion is refused on the locked row', async () => {
    const f = await seed('pest_general_quarterly');
    const card = await run(f);
    expect(card.preview).toBe(true);
    const Completion = require('../services/complete-scheduled-service');
    const real = Completion.completeScheduledService;
    jest.spyOn(Completion, 'completeScheduledService').mockImplementationOnce(async (args) => {
      await mockPg('scheduled_services').where({ id: f.id }).update({ technician_id: null });
      return real(args);
    });
    expect(await run(f, card)).toMatchObject({ failed: true, code: 'not_completed' });
    expect(await statusOf(f)).toBe('confirmed');
    expect(await mockPg('service_records').where({ customer_id: f.customerId })).toHaveLength(0);
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });
});
