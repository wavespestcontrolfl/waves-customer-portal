/**
 * A rodent or termite bait station visit finished with the pest visit of the same stop (GATE_FINISH_PEST_AND_BAIT,
 * GATE_FINISH_PEST_AND_TERMITE), through the
 * real completeScheduledService and buildReportV1Data against a migrated, private Postgres: one text, one report with
 * both sections, two completed visits. The SMS send is mocked; nothing real is sent.
 *
 * Wiring copied from complete-scheduled-service-next-visit-note-postgres.test.js.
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
jest.mock('../services/review-request', () => ({ firstAskLockVisit: jest.fn(async () => null), reportTextAnchorForRecord: jest.fn(async () => null), reportTextAnchorForVisit: jest.fn(async () => null),
  enrollPostService: jest.fn(async () => ({ started: true })), completionReviewDelay: jest.fn(() => undefined),
  createInline: jest.fn(async () => ({ url: 'https://example.test/review-link', requestId: 'rr-fixture' })), markInlineDelivered: jest.fn(async () => {}),
}));


const knex = require('knex');
const { testPhone } = require('./helpers/test-phone');
const { etDateString } = require('../utils/datetime-et');
const { randomUUID } = require('crypto');

// Verified private clone only. The literal `const SKIP = !process.env.DATABASE_URL` line is the marker the CI
// "DB-gated suites" step greps.
const SKIP = !process.env.DATABASE_URL;
const testUrl = process.env.DATABASE_URL;
if (testUrl) {
  const url = new URL(testUrl);
  const localHost = ['localhost', '127.0.0.1'].includes(url.hostname);
  const ownedQA = localHost && url.pathname === '/waves_invoiced_fast_test';
  const ci = localHost && process.env.CI === 'true' && url.pathname === '/waves_test';
  if (!ownedQA && !ci) {
    throw new Error('Finished-together Postgres tests require their own waves_invoiced_fast_test or CI\'s waves_test.');
  }
}
const postgres = SKIP ? describe.skip : describe;
let mockPg;
jest.setTimeout(90000);


const { sendCustomerMessage } = require('../services/messaging/send-customer-message');

const today = etDateString(new Date());

async function catalogId(key, name) {
  const row = await mockPg('services').where({ service_key: key }).first('id')
    || (await mockPg('services').insert({ id: randomUUID(), name, service_key: key, is_active: true }).returning('id'))[0];
  return row.id;
}

async function seedStop({ baitTech = null, baitDate = today, baitAddress = false, price = 0, termite = false, termitePrice = 0 } = {}) {
  const f = { customerId: randomUUID(), techId: randomUUID(), pestId: randomUUID(), baitId: randomUUID(), termiteId: randomUUID() };
  f.techIds = [f.techId, ...(baitTech ? [baitTech] : [])];
  await mockPg('customers').insert({ id: f.customerId, first_name: 'Fixture', last_name: 'Together', phone: testPhone(),
    email: `${f.customerId}@example.invalid`, property_type: 'residential', autopay_enabled: false });
  const property = async (line) => (await mockPg('customer_properties').insert({ customer_id: f.customerId, address_line1: line,
    city: 'Fixture City', zip: '34201', is_primary: line.startsWith('100') }).returning('id'))[0].id;
  const home = await property('100 Fixture Street');
  const baitHome = baitAddress ? await property('200 Fixture Street') : home;
  for (const id of f.techIds) await mockPg('technicians').insert({ id, name: 'Fixture Technician', role: 'technician', active: true });
  const visit = async (id, key, type, over) => mockPg('scheduled_services').insert({ id, customer_id: f.customerId, property_id: home, technician_id: f.techId,
    service_id: await catalogId(key, type), service_type: type, scheduled_date: today, window_start: '09:00', window_end: '10:00', status: 'confirmed',
    estimated_duration_minutes: 30, estimated_price: 0, ...over });
  await visit(f.pestId, 'pest_general_quarterly', 'Quarterly Pest Control Service', {});
  await visit(f.baitId, 'rodent_bait_quarterly', 'Quarterly Rodent Bait Station Service', { property_id: baitHome, scheduled_date: baitDate,
    technician_id: baitTech || f.techId, estimated_price: price, create_invoice_on_complete: price > 0 });
  if (termite) {
    await visit(f.termiteId, 'termite_active_bait_quarterly', 'Quarterly Termite Bait Station Service', {
      estimated_price: termitePrice, create_invoice_on_complete: termitePrice > 0 });
  }
  return f;
}

async function cleanup(f) {
  const mine = { customer_id: f.customerId };
  const visits = [f.pestId, f.baitId, f.termiteId];
  const records = await mockPg('service_records').where(mine).pluck('id');
  const drop = (query) => query.del().catch(() => {});
  await drop(mockPg('service_report_deliveries').whereIn('service_record_id', records));
  await drop(mockPg('service_activity_scores').where(mine));
  await drop(mockPg('service_products').whereIn('service_record_id', records));
  await drop(mockPg('service_completion_attempts').whereIn('service_id', visits));
  await drop(mockPg('invoices').where(mine));
  await drop(mockPg('service_records').where(mine));
  await drop(mockPg('scheduled_services').where(mine));
  await drop(mockPg('customer_properties').where(mine));
  await drop(mockPg('technicians').whereIn('id', f.techIds));
  await drop(mockPg('customers').where({ id: f.customerId }));
}

const complete = (serviceId, techId, body) => require('../services/complete-scheduled-service').completeScheduledService({
  serviceId, idempotencyKey: randomUUID(), actor: { techRole: 'admin', technicianId: techId, technician: null },
  body: { visitOutcome: 'completed', products: [], areasServiced: ['Outside'], sendCompletionSms: true, requestReview: false, ...body },
});
const finishPest = (f, body = {}) => complete(f.pestId, f.techId, { technicianNotes: 'Treated around the outside of the home.', ...body });
const finishBait = (f, body = {}) => complete(f.baitId, f.techIds[f.techIds.length - 1], {
  technicianNotes: 'Checked all five stations.', finishedWith: f.pestId, noPesticideApplied: true,
  structuredFindings: { type: 'rodent_bait_station', values: { stations_checked: '5', bait_consumption: 'Light' } }, ...body });
const finishTermite = (f, body = {}) => complete(f.termiteId, f.techId, {
  technicianNotes: 'Checked all eight termite stations.', finishedWith: f.pestId,
  structuredFindings: { type: 'termite_bait_station', values: { stations_checked: '8', termite_activity: 'None observed', bait_consumption: 'None — bait intact' } }, ...body });
const recordOf = (visitId) => mockPg('service_records').where({ scheduled_service_id: visitId }).first();
const texts = () => sendCustomerMessage.mock.calls.filter(([m]) => m.purpose === 'service_completion').map(([m]) => m.appointmentId);
async function reportOf(visitId) {
  const record = await recordOf(visitId);
  return require('../services/service-report/report-data').buildReportV1Data(record, record.report_view_token, mockPg, { mode: 'live', skipNarrativeGeneration: true });
}

postgres('a bait station visit finished with the pest visit', () => {
  beforeAll(async () => {
    process.env.DATA_HYGIENE_VAULT_KEY = 'synthetic-visit-summary-test-key';
    mockPg = knex({ client: 'pg', connection: testUrl, pool: { min: 0, max: 6 } });
  });
  beforeEach(() => { process.env.SERVICE_REPORT_EMAIL_DELIVERY_ENABLED = 'true'; process.env.GATE_FINISH_PEST_AND_BAIT = 'true'; sendCustomerMessage.mockClear(); });
  afterAll(async () => { delete process.env.SERVICE_REPORT_EMAIL_DELIVERY_ENABLED; delete process.env.GATE_FINISH_PEST_AND_BAIT; if (mockPg) await mockPg.destroy(); });

  async function withStop(options, fn) {
    const f = await seedStop(options);
    try { return await fn(f); } finally { await cleanup(f); }
  }
  const finishBoth = async (f, { pest, bait } = {}) => {
    expect((await finishPest(f, pest)).status).toBe(200);
    const out = await finishBait(f, bait);
    expect({ status: out.status, error: out.status === 200 ? undefined : out.body }).toEqual({ status: 200, error: undefined });
    return out;
  };

  test('one text, one report with both services, two completed visits', () => withStop({}, async (f) => {
    const out = await finishBoth(f);
    expect(texts()).toEqual([f.pestId]);
    expect(out.body.completionSmsStatus).toBe('skipped_recap_sms_already_sent');
    const report = await reportOf(f.pestId);
    expect(report.serviceDisplayName).toBe('Quarterly Pest Control Service and Quarterly Rodent Bait Station Service');
    expect(report.companionReports).toEqual([expect.objectContaining({ type: 'rodent_bait_station', internalOnly: false })]);
    expect(report.companionReports[0].findings.length).toBeGreaterThan(0);
    // The bait station visit's own score, once, under its own record.
    expect(report.companionReports[0].activity.history.map((point) => [point.serviceRecordId, point.isCurrent]))
      .toEqual([[(await recordOf(f.baitId)).id, true]]);
    const own = await reportOf(f.baitId);
    expect(own.companionReports).toEqual([]);
    expect(await mockPg('scheduled_services').whereIn('id', [f.pestId, f.baitId]).pluck('status')).toEqual(['completed', 'completed']);
  }));

  test('gate off: two texts, two reports, as before', () => withStop({}, async (f) => {
    delete process.env.GATE_FINISH_PEST_AND_BAIT;
    await finishBoth(f);
    expect(texts()).toEqual([f.pestId, f.baitId]);
    expect((await reportOf(f.pestId)).companionReports).toEqual([]);
  }));

  test('a joined report stays joined after the gate goes off', () => withStop({}, async (f) => {
    await finishBoth(f);
    delete process.env.GATE_FINISH_PEST_AND_BAIT;
    expect((await reportOf(f.pestId)).companionReports).toHaveLength(1);
  }));

  test('a bait station bill that needs its pay link still sends its own text, and the report still joins', () => withStop({ price: 89 }, async (f) => {
    await finishBoth(f);
    const invoice = await mockPg('invoices').where({ customer_id: f.customerId }).first();
    expect(invoice).toBeTruthy();
    expect(texts()).toEqual([f.pestId, f.baitId]);
    expect((await reportOf(f.pestId)).companionReports).toHaveLength(1);
  }));

  test('its own text with the pay link does not bring back its own report email', () => withStop({ price: 89 }, async (f) => {
    await finishPest(f);
    const pest = await recordOf(f.pestId);
    await mockPg('service_report_deliveries').where({ service_record_id: pest.id }).del();
    await mockPg('service_report_deliveries').insert({ service_record_id: pest.id, customer_id: f.customerId, channel: 'email', status: 'queued' });
    await finishBait(f);
    const bait = await recordOf(f.baitId);
    expect(texts()).toEqual([f.pestId, f.baitId]);
    expect(bait.structured_notes).toMatchObject({ reportedOnServiceRecordId: pest.id, serviceReportV1EmailStatus: 'skipped', completionSmsStatus: 'sent' });
    expect(await mockPg('service_report_deliveries').where({ service_record_id: bait.id })).toEqual([]);
  }));

  test('the joined report lists the bait put in the stations, and the pest visit alone does not', () => withStop({}, async (f) => {
    await finishBoth(f);
    const bait = await recordOf(f.baitId);
    await mockPg('service_products').insert({ service_record_id: bait.id, product_name: 'Fixture Bait Blocks', product_category: 'rodenticide', epa_reg_number: '000-0000', total_amount: 5, amount_unit: 'oz' });
    const names = async (visitId) => (await reportOf(visitId)).applications.map((a) => a.product.name);
    expect(await names(f.pestId)).toEqual(['Fixture Bait Blocks']);
    await mockPg('service_records').where({ scheduled_service_id: f.pestId }).update({ structured_notes: mockPg.raw("structured_notes::jsonb - 'joinedReportRecordId'") });
    expect(await names(f.pestId)).toEqual([]);
  }));

  test.each([
    ['their own note', { reportNote: { v: 1, text: 'I treated the outside of the home and swept the eaves.', source: 'cleaned' } }, null],
    ['the written report', {}, 'WHAT WE DID:\nTreated the outside of the home.\nWHAT WE FOUND:\nGhost ants by the kitchen window.'],
  ])('the pest technician’s account stays on the joined report: %s', (_label, notes, written) => withStop({}, async (f) => {
    await finishPest(f, written ? { technicianNotes: written } : {});
    await mockPg('service_records').where({ scheduled_service_id: f.pestId }).update({ structured_notes: mockPg.raw('structured_notes::jsonb || ?::jsonb', [JSON.stringify(notes)]) });
    const alone = await reportOf(f.pestId);
    expect(JSON.stringify([alone.summary, alone.reportSections])).toContain(notes.reportNote ? 'swept the eaves' : 'Ghost ants by the kitchen window');
    await finishBait(f);
    const joined = await reportOf(f.pestId);
    expect(joined.companionReports).toHaveLength(1);
    expect([joined.summary, joined.reportSections]).toEqual([alone.summary, alone.reportSections]);
  }));

  test('a bait station report kept from the customer stays out of the pest report', () => withStop({}, async (f) => {
    const { joinPestReport } = require('../services/finished-together');
    await finishPest(f);
    delete process.env.GATE_FINISH_PEST_AND_BAIT;
    await finishBait(f);
    process.env.GATE_FINISH_PEST_AND_BAIT = 'true';
    const record = await recordOf(f.baitId);
    const join = (notes) => joinPestReport({ body: { finishedWith: f.pestId }, record, notes, findingsType: 'rodent_bait_station', payLinkOwed: false, alreadyTold: false }, mockPg);
    expect(await join({ typedReportDelivery: 'internal_only' })).toBe(false);
    expect((await reportOf(f.pestId)).companionReports).toEqual([]);
    expect(await join({ typedReportDelivery: 'auto_send' })).toBe(true);
    expect((await reportOf(f.pestId)).companionReports).toHaveLength(1);
    // Kept back after the visits joined: its section and products go too.
    await mockPg('service_products').insert({ service_record_id: record.id, product_name: 'Fixture Bait Blocks', total_amount: 5, amount_unit: 'oz' });
    await mockPg('service_records').where({ id: record.id }).update({ structured_notes: mockPg.raw("structured_notes::jsonb || '{\"typedReportDelivery\":\"internal_only\"}'::jsonb") });
    const report = await reportOf(f.pestId);
    expect([report.companionReports, report.applications]).toEqual([[], []]);
  }));

  test.each([
    ['the pest visit', { pest: { visitOutcome: 'customer_declined' } }],
    ['the bait station visit', { bait: { visitOutcome: 'customer_declined' } }],
  ])('the customer declined %s: each visit keeps its own report', (_label, bodies) => withStop({}, async (f) => {
    await finishBoth(f, bodies);
    expect(texts()).toEqual([f.pestId, f.baitId]);
    expect((await reportOf(f.pestId)).companionReports).toEqual([]);
    expect((await recordOf(f.baitId)).structured_notes.reportedOnServiceRecordId).toBeUndefined();
  }));

  test('no pest text went out: the bait station text still does', () => withStop({}, async (f) => {
    await finishBoth(f, { pest: { sendCompletionSms: false } });
    expect(texts()).toEqual([f.baitId]);
  }));

  test.each([
    ['another technician', () => ({ baitTech: randomUUID() })],
    ['another address', () => ({ baitAddress: true })],
  ])('%s: nothing joins and both texts go out', (_label, options) => withStop(options(), async (f) => {
    await finishBoth(f);
    expect(texts()).toEqual([f.pestId, f.baitId]);
    expect((await reportOf(f.pestId)).companionReports).toEqual([]);
  }));

  test('the pest visit is not finished yet: the bait station visit finishes on its own', () => withStop({}, async (f) => {
    expect((await finishBait(f)).status).toBe(200);
    expect(texts()).toEqual([f.baitId]);
  }));

  test('a report email still waiting carries both; one already sent leaves the bait station email alone', () => withStop({}, async (f) => {
    const { joinPestReport } = require('../services/finished-together');
    await finishPest(f);
    const pest = await recordOf(f.pestId);
    delete process.env.GATE_FINISH_PEST_AND_BAIT;
    await finishBait(f);
    process.env.GATE_FINISH_PEST_AND_BAIT = 'true';
    const join = async (status) => {
      await mockPg('service_report_deliveries').where({ service_record_id: pest.id }).del();
      await mockPg('service_report_deliveries').insert({ service_record_id: pest.id, customer_id: f.customerId, channel: 'email', status });
      const record = { ...(await recordOf(f.baitId)), structured_notes: {} };
      await joinPestReport({ body: { finishedWith: f.pestId }, record, notes: {}, findingsType: 'rodent_bait_station', payLinkOwed: false, alreadyTold: false }, mockPg);
      return record.structured_notes.serviceReportV1EmailStatus;
    };
    expect(await join('sent')).toBeUndefined();
    expect(await join('queued')).toBe('skipped');
  }));

  test('a report email the worker claims while the visits join is not counted on', () => withStop({}, async (f) => {
    const { joinPestReport } = require('../services/finished-together');
    await finishPest(f);
    const pest = await recordOf(f.pestId);
    delete process.env.GATE_FINISH_PEST_AND_BAIT;
    await finishBait(f);
    process.env.GATE_FINISH_PEST_AND_BAIT = 'true';
    const email = { service_record_id: pest.id, channel: 'email' };
    await mockPg('service_report_deliveries').where(email).del();
    await mockPg('service_report_deliveries').insert({ ...email, customer_id: f.customerId, status: 'queued' });
    const record = { ...(await recordOf(f.baitId)), structured_notes: {} };
    const worker = await mockPg.transaction();
    await worker('service_report_deliveries').where(email).update({ status: 'sending' });
    const joining = joinPestReport({ body: { finishedWith: f.pestId }, record, notes: {}, findingsType: 'rodent_bait_station', payLinkOwed: false, alreadyTold: false }, mockPg);
    await new Promise((resolve) => { setTimeout(resolve, 400); });
    await worker.commit();
    await joining;
    expect(record.structured_notes.reportedOnServiceRecordId).toBe(pest.id);
    expect(record.structured_notes.serviceReportV1EmailStatus).toBeUndefined();
  }));

  test('a moved station makes the joined report’s PDF new, and never an ordinary pest report’s', () => withStop({}, async (f) => {
    const { stationMapPdfSignature } = require('../services/termite-stations');
    process.env.SERVICE_REPORT_STATION_MAP_ENABLED = 'true';
    try {
      const signature = async () => stationMapPdfSignature(await recordOf(f.pestId), mockPg);
      const [station] = await mockPg('termite_stations').insert({ customer_id: f.customerId, station_number: 1, program: 'rodent', is_active: true, geometry_image: JSON.stringify({ type: 'circle', cx: 0.4, cy: 0.5, r: 0.03 }) }).returning('id');
      await finishPest(f);
      expect(await signature()).toBe('');
      await finishBait(f);
      const before = await signature();
      expect(before).toMatch(/^-sm1x/);
      await mockPg('termite_stations').where({ id: station.id }).update({ updated_at: new Date(Date.now() + 60000) });
      expect(await signature()).not.toBe(before);
    } finally {
      delete process.env.SERVICE_REPORT_STATION_MAP_ENABLED;
      await mockPg('termite_stations').where({ customer_id: f.customerId }).del();
    }
  }));

  describe('a termite bait station visit', () => {
    beforeEach(() => { process.env.GATE_FINISH_PEST_AND_TERMITE = 'true'; });
    afterEach(() => { delete process.env.GATE_FINISH_PEST_AND_TERMITE; });
    const ok = async (sent) => {
      const out = await sent;
      expect({ status: out.status, error: out.status === 200 ? undefined : out.body }).toEqual({ status: 200, error: undefined });
    };
    const types = async (visitId) => (await reportOf(visitId)).companionReports.map((companion) => companion.type);

    test('one text and one report with the pest visit', () => withStop({ termite: true }, async (f) => {
      await ok(finishPest(f));
      await ok(finishTermite(f));
      expect(texts()).toEqual([f.pestId]);
      const report = await reportOf(f.pestId);
      expect(report.serviceDisplayName).toBe('Quarterly Pest Control Service and Quarterly Termite Bait Station Service');
      expect(report.companionReports).toEqual([expect.objectContaining({ type: 'termite_bait_station', internalOnly: false })]);
      expect((await recordOf(f.termiteId)).structured_notes.reportedOnServiceRecordId).toBe((await recordOf(f.pestId)).id);
    }));

    test('pest, rodent and termite: one text, one report with all three, three completed visits', () => withStop({ termite: true }, async (f) => {
      await ok(finishPest(f));
      await ok(finishBait(f));
      await ok(finishTermite(f));
      expect(texts()).toEqual([f.pestId]);
      const report = await reportOf(f.pestId);
      expect(report.serviceDisplayName).toBe('Quarterly Pest Control Service, Quarterly Termite Bait Station Service and Quarterly Rodent Bait Station Service');
      expect(report.companionReports.map((companion) => companion.type)).toEqual(['termite_bait_station', 'rodent_bait_station']);
      // Each section's score history is its own visit's.
      const records = { termite_bait_station: (await recordOf(f.termiteId)).id, rodent_bait_station: (await recordOf(f.baitId)).id };
      for (const companion of report.companionReports.filter((one) => one.activity)) {
        expect(companion.activity.history.map((point) => point.serviceRecordId)).toEqual([records[companion.type]]);
      }
      expect(await mockPg('scheduled_services').whereIn('id', [f.pestId, f.baitId, f.termiteId]).pluck('status')).toEqual(['completed', 'completed', 'completed']);
      const { joinedReportPdfSignature } = require('../services/service-report/pdf-storage');
      expect(joinedReportPdfSignature(await recordOf(f.pestId))).toBe(`-jr${records.termite_bait_station.slice(0, 8)}-jr${records.rodent_bait_station.slice(0, 8)}`);
    }));

    test('only the visit that owes money sends its own text', () => withStop({ termite: true, termitePrice: 99 }, async (f) => {
      await ok(finishPest(f));
      await ok(finishBait(f));
      await ok(finishTermite(f));
      expect(texts()).toEqual([f.pestId, f.termiteId]);
      expect(await types(f.pestId)).toEqual(['termite_bait_station', 'rodent_bait_station']);
    }));

    test('its own gate off: it finishes on its own, and the rodent visit still joins', () => withStop({ termite: true }, async (f) => {
      delete process.env.GATE_FINISH_PEST_AND_TERMITE;
      await ok(finishPest(f));
      await ok(finishTermite(f));
      await ok(finishBait(f));
      expect(texts()).toEqual([f.pestId, f.termiteId]);
      expect(await types(f.pestId)).toEqual(['rodent_bait_station']);
    }));

    test('each program has its own map, and stations put in today are said only of their own', () => withStop({ termite: true }, async (f) => {
      process.env.SERVICE_REPORT_STATION_MAP_ENABLED = 'true';
      try {
        const pin = (program, n) => ({ customer_id: f.customerId, station_number: n, program, is_active: true, geometry_image: JSON.stringify({ type: 'circle', cx: 0.4, cy: 0.5, r: 0.03 }) });
        const [termite, rodent] = await mockPg('termite_stations').insert([pin('termite', 1), pin('rodent', 1)]).returning('id');
        await ok(finishPest(f));
        await ok(finishBait(f));
        await ok(finishTermite(f));
        await mockPg('termite_station_checks').where({ station_id: termite.id }).del();
        await mockPg('termite_station_checks').where({ station_id: rodent.id }).del();
        await mockPg('termite_station_checks').insert([
          { station_id: termite.id, service_record_id: (await recordOf(f.termiteId)).id, status: 'serviced' },
          { station_id: rodent.id, service_record_id: (await recordOf(f.baitId)).id, status: 'activity' },
        ]);
        const bait = await recordOf(f.baitId);
        const data = bait.service_data;
        await mockPg('service_records').where({ id: bait.id }).update({ service_data: JSON.stringify({ ...data, typedReportSnapshot: { ...data.typedReportSnapshot, installed: true } }) });
        const report = await reportOf(f.pestId);
        const facts = (map) => [map.program, (map.summary || map.checkSummary).activity, (map.summary || map.checkSummary).serviced, (map.summary || map.checkSummary).installed === true];
        expect([report.stationMap, ...report.extraStationMaps].map(facts)).toEqual([['termite', 0, 1, false], ['rodent', 1, 0, true]]);
        // One visit's checks never saved: its stations still show, as not checked.
        await mockPg('termite_station_checks').where({ station_id: termite.id }).del();
        const unsaved = await reportOf(f.pestId);
        expect([unsaved.stationMap, ...unsaved.extraStationMaps].map(({ reason }) => reason)).not.toContain('no_stations');
        expect((unsaved.extraStationMaps[0].summary || unsaved.extraStationMaps[0].checkSummary).activity).toBe(1);
      } finally {
        delete process.env.SERVICE_REPORT_STATION_MAP_ENABLED;
        await mockPg('termite_stations').where({ customer_id: f.customerId }).del();
      }
    }));
  });

  test('the whole completion leaves no second report email behind', () => withStop({}, async (f) => {
    await finishPest(f);
    const pest = await recordOf(f.pestId);
    await mockPg('service_report_deliveries').where({ service_record_id: pest.id }).del();
    await mockPg('service_report_deliveries').insert({ service_record_id: pest.id, customer_id: f.customerId, channel: 'email', status: 'queued' });
    await finishBait(f);
    const bait = await recordOf(f.baitId);
    expect(bait.structured_notes).toMatchObject({ reportedOnServiceRecordId: pest.id, serviceReportV1EmailStatus: 'skipped', completionSmsStatus: 'skipped_recap_sms_already_sent' });
    expect(await mockPg('service_report_deliveries').where({ service_record_id: bait.id })).toEqual([]);
  }));

  test('a cached PDF from before the join is not served again', () => withStop({}, async (f) => {
    const { joinedReportPdfSignature } = require('../services/service-report/pdf-storage');
    await finishPest(f);
    await mockPg('service_records').where({ scheduled_service_id: f.pestId }).update({ pdf_storage_key: 'old.pdf' });
    expect(joinedReportPdfSignature(await recordOf(f.pestId))).toBe('');
    await finishBait(f);
    const pest = await recordOf(f.pestId);
    expect(pest.pdf_storage_key).not.toBe('old.pdf');
    expect(joinedReportPdfSignature(pest)).toBe(`-jr${(await recordOf(f.baitId)).id.slice(0, 8)}`);
  }));
});
