/**
 * The yearly termite bait plan's station setup on install day (owner 2026-12-26): the first performed termite visit bills
 * it on the same invoice as the first year's fee. Runs the REAL completeScheduledService against migrated Postgres;
 * wiring copied from pay-after-first-visit-setup-fee-postgres.test.js.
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
jest.mock('../services/stripe', () => ({
  // A successful off-session charge settles the invoice inline, like the real
  // saved-card rail.
  chargeInvoiceWithSavedCard: jest.fn(async (invoiceId) => {
    await mockPg('invoices').where({ id: invoiceId }).update({ status: 'paid', paid_at: new Date() });
    return { ok: true };
  }),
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

// The literal line below is the marker the CI "DB-gated suites" step greps for to discover and run this file.
const SKIP = !process.env.DATABASE_URL;
const testUrl = process.env.DATABASE_URL;
if (testUrl) {
  const url = new URL(testUrl);
  const local = ['localhost', '127.0.0.1'].includes(url.hostname);
  if (!local || !(url.pathname.includes('sibling_resplit') || (process.env.CI === 'true' && url.pathname === '/waves_test'))) {
    throw new Error('Termite station setup completion tests require a local sibling_resplit database or CI\'s waves_test.');
  }
}
const postgres = SKIP ? describe.skip : describe;
let mockPg;
jest.setTimeout(90000);

const SETUP = 360;
const YEAR = 299;

const termiteData = ({ plan = 'annual_monitoring', waived = false } = {}) => ({
  result: {
    results: { tmBait: { plan } },
    recurring: { services: [{ name: 'Termite Bait', service: 'termite_bait', plan, visitsPerYear: 1, perTreatment: YEAR }] },
    oneTime: { items: [{
      service: 'termite_bait_installation', name: 'Station Setup', kind: 'setup', price: waived ? 0 : SETUP, ...(waived ? { waived: true } : {}),
    }] },
  },
});

async function seed({ data = termiteData(), visit = {} } = {}) {
  const { etDateString } = require('../utils/datetime-et');
  const f = { customerId: randomUUID(), techId: randomUUID(), estimateId: randomUUID(), pmId: randomUUID(), rootId: randomUUID(), childId: randomUUID() };
  await mockPg('customers').insert({
    id: f.customerId, first_name: 'Fixture', last_name: 'Termite', phone: testPhone(),
    email: `${f.customerId}@example.invalid`, property_type: 'residential', billing_mode: 'per_application',
    autopay_enabled: true, active: true,
  });
  await mockPg('payment_methods').insert({
    id: f.pmId, customer_id: f.customerId, processor: 'stripe', stripe_payment_method_id: `pm_${f.pmId.slice(0, 12)}`,
    method_type: 'card', is_default: true, autopay_enabled: true, exp_month: 12, exp_year: 2099, card_brand: 'visa', last_four: '4242',
  });
  await mockPg('customers').where({ id: f.customerId }).update({ autopay_payment_method_id: f.pmId });
  await mockPg('technicians').insert({ id: f.techId, name: 'Fixture Technician', role: 'technician', active: true, employment_status: 'active', field_dispatchable: true });
  await mockPg('estimates').insert({
    id: f.estimateId, customer_id: f.customerId, status: 'accepted', accepted_at: new Date(), price_locked_by: 'customer_accept',
    monthly_total: 24.92, estimate_data: JSON.stringify(data),
  });
  const catalog = await mockPg('services').where({ service_key: 'termite_bait' }).first('id', 'name');
  const base = {
    customer_id: f.customerId, technician_id: f.techId, service_id: catalog.id, service_type: catalog.name,
    window_start: '09:00', window_end: '10:00', estimated_price: YEAR, estimated_duration_minutes: 60,
    is_recurring: true, recurring_pattern: 'annual', ...visit,
  };
  await mockPg('scheduled_services').insert({
    ...base, id: f.rootId, status: 'confirmed', scheduled_date: etDateString(), source_estimate_id: f.estimateId,
  });
  await mockPg('scheduled_services').insert({
    ...base, id: f.childId, recurring_parent_id: f.rootId, status: 'pending', scheduled_date: etDateString(new Date(Date.now() + 365 * 86400000)),
  });
  return f;
}

async function cleanup(f) {
  const ids = [f.rootId, f.childId];
  const drop = (table, where) => mockPg(table).where(where).del().catch(() => {});
  await mockPg('scheduled_service_addons').whereIn('scheduled_service_id', ids).del().catch(() => {});
  await mockPg('setup_fee_claims').whereIn('scheduled_service_id', ids).del().catch(() => {});
  await mockPg('dispatch_alerts').whereIn('job_id', ids).del().catch(() => {});
  await mockPg('service_completion_attempts').whereIn('service_id', ids).del().catch(() => {});
  await mockPg('invoices').where({ customer_id: f.customerId }).update({ service_record_id: null }).catch(() => {});
  for (const table of ['service_records', 'invoices']) await drop(table, { customer_id: f.customerId });
  if (f.visitGroupId) {
    await mockPg('visit_effects').where({ visit_id: f.visitGroupId }).del().catch(() => {});
    await mockPg('invoices').where({ customer_id: f.customerId }).del().catch(() => {});
    await mockPg('visit_completion_packets').where({ visit_id: f.visitGroupId }).del().catch(() => {});
    await mockPg('scheduled_services').whereIn('id', [f.rootId, f.pestId]).update({ visit_id: null }).catch(() => {});
    await drop('service_visits', { id: f.visitGroupId });
    await drop('scheduled_services', { id: f.pestId });
  }
  if (f.setupVisitId) await drop('scheduled_services', { id: f.setupVisitId });
  await drop('scheduled_services', { id: f.childId });
  await drop('scheduled_services', { id: f.rootId });
  if (f.rodentId) await drop('scheduled_services', { id: f.rodentId });
  await drop('activity_log', { customer_id: f.customerId });
  await drop('estimates', { id: f.estimateId });
  await mockPg('customers').where({ id: f.customerId }).update({ autopay_payment_method_id: null }).catch(() => {});
  await drop('payment_methods', { id: f.pmId });
  await drop('technicians', { id: f.techId });
  // Not swallowed: a customer that cannot be deleted means a test left a visit or a quote in the shared database, where another suite counts it.
  await mockPg('customers').where({ id: f.customerId }).del();
}

async function complete(f, serviceId, overrides = {}) {
  const { completeScheduledService } = require('../services/complete-scheduled-service');
  const { etDateString } = require('../utils/datetime-et');
  await mockPg('scheduled_services').where({ id: serviceId }).update({ status: 'confirmed', scheduled_date: etDateString() });
  const out = await completeScheduledService({
    serviceId, idempotencyKey: randomUUID(), actor: { techRole: 'admin', technicianId: f.techId, technician: null },
    body: {
      customerRecap: 'Visit closed out.', visitOutcome: 'completed', products: [], areasServiced: [],
      sendCompletionSms: false, requestReview: false,
      structuredFindings: { type: 'termite_bait_station', values: { total_stations: 12, stations_checked: 12, stations_with_activity: 0, termite_activity: 'None observed', bait_consumption: 'None — bait intact' } },
      ...overrides,
    },
  });
  if (out.status !== 200) throw new Error(`completion ${out.status}: ${JSON.stringify(out.body)}`);
}

const visitRow = (id) => mockPg('scheduled_services').where({ id }).first();
const invoicesOf = (f) => mockPg('invoices').where({ customer_id: f.customerId }).orderBy('created_at');
const linesOf = (inv) => (typeof inv.line_items === 'string' ? JSON.parse(inv.line_items) : inv.line_items) || [];
const setupLines = (invoices) => invoices.flatMap(linesOf).filter((line) => /one-time setup fee/i.test(line.description || ''));
const handBill = (f, description, amount) => require('../services/invoice').create({
  customerId: f.customerId, scheduledServiceId: f.childId, title: 'Setup', lineItems: [{ description, quantity: 1, unit_price: amount }],
});
const officeAlerts = (f) => mockPg('dispatch_alerts').where({ type: 'setup_fee_office_billing', job_id: f.rootId });
const { setupOwedAtVisit, withoutBilledSetupLine, setupInvoiceLine, recordSetupOnAcceptInvoice } = require('../services/termite-station-setup');

postgres('the yearly termite plan bills its station setup on install day', () => {
  const fixtures = [];
  const make = async (options) => { const f = await seed(options); fixtures.push(f); return f; };
  beforeAll(() => {
    process.env.DATA_HYGIENE_VAULT_KEY = 'synthetic-visit-summary-test-key';
    mockPg = knex({ client: 'pg', connection: testUrl, pool: { min: 0, max: 6 } });
  });
  beforeEach(() => {
    process.env.GATE_TERMITE_SETUP_WITH_FIRST_YEAR = 'true';
    require('../services/stripe').chargeInvoiceWithSavedCard.mockClear();
  });
  afterEach(async () => { while (fixtures.length) await cleanup(fixtures.pop()); });
  afterAll(async () => { if (mockPg) await mockPg.destroy(); });

  test('install day: one invoice with the first year and the setup, one card charge that covers both; year two bills the year only', async () => {
    const f = await make();
    // The closeout preview shows the same setup before the visit is finished.
    const { gatherFacts } = require('../services/closeout-bill-preview');
    expect((await gatherFacts(f.rootId, mockPg)).setup).toMatchObject({ claim: { amount: SETUP, state: 'queued' }, detectorError: false });
    expect((await visitRow(f.rootId)).pending_setup_fee).toBeNull();
    await complete(f, f.rootId);
    const [invoice, ...others] = await invoicesOf(f);
    expect(others).toHaveLength(0);
    expect(Number(invoice.subtotal)).toBe(YEAR + SETUP);
    expect(setupLines([invoice]).map((line) => Number(line.amount ?? line.unit_price))).toEqual([SETUP]);
    // Under its own name: it never settles a WaveGuard setup fee.
    expect(setupLines([invoice])[0].description).toBe('Termite Station Setup — one-time setup fee');
    expect(require('../services/setup-fee-obligation').carriesWaveguardFeeLine(invoice)).toBe(false);
    const { chargeInvoiceWithSavedCard } = require('../services/stripe');
    expect(chargeInvoiceWithSavedCard).toHaveBeenCalledTimes(1);
    expect(chargeInvoiceWithSavedCard.mock.calls[0][2].maxAuthorizedSubtotal).toBe(YEAR + SETUP);
    expect((await visitRow(f.rootId)).pending_setup_fee).toBeNull();
    // The booking window no longer offers the setup it just billed.
    const estimate = await mockPg('estimates').where({ id: f.estimateId }).first();
    const booking = [{ source: 'recurring', serviceKey: 'termite_bait' }, { source: 'one_time', serviceKey: 'termite_bait' }];
    expect(await withoutBilledSetupLine(mockPg, estimate, booking)).toEqual([booking[0]]);

    await complete(f, f.childId);
    const all = await invoicesOf(f);
    expect(all).toHaveLength(2);
    expect(setupLines(all)).toHaveLength(1);
    expect(all.map((inv) => Number(inv.subtotal)).sort()).toEqual([YEAR, YEAR + SETUP].sort());
  });

  test('with the gate off the install bills the first year only', async () => {
    delete process.env.GATE_TERMITE_SETUP_WITH_FIRST_YEAR;
    const f = await make();
    await complete(f, f.rootId);
    expect((await invoicesOf(f)).map((inv) => Number(inv.subtotal))).toEqual([YEAR]);
    expect(await officeAlerts(f)).toHaveLength(0);
  });

  test('a declined install bills nothing; the visit that does the install bills the setup', async () => {
    const f = await make();
    await complete(f, f.rootId, { visitOutcome: 'customer_declined' });
    expect(await invoicesOf(f)).toHaveLength(0);
    await complete(f, f.childId);
    expect(setupLines(await invoicesOf(f))).toHaveLength(1);
  });

  test.each([
    ['a takeover home, setup waived', termiteData({ waived: true })],
    ['the old quarterly plan', termiteData({ plan: 'quarterly' })],
  ])('%s: no setup is billed or handed to the office', async (_label, data) => {
    const f = await make({ data });
    await complete(f, f.rootId);
    const invoices = await invoicesOf(f);
    expect(invoices.map((inv) => Number(inv.subtotal))).toEqual([YEAR]);
    expect(await officeAlerts(f)).toHaveLength(0);
  });

  test('the office booked the Station Setup line with the visit: it bills once, as that line', async () => {
    const f = await make();
    const root = await visitRow(f.rootId);
    await mockPg('scheduled_service_addons').insert({
      scheduled_service_id: f.rootId, service_id: root.service_id, service_name: root.service_type,
      service_key_snapshot: 'termite_bait', estimated_price: SETUP, recurring_pattern: 'one_time',
    });
    await mockPg('scheduled_services').where({ id: f.rootId }).update({ estimated_price: YEAR + SETUP, primary_line_price: YEAR });
    await complete(f, f.rootId);
    const invoices = await invoicesOf(f);
    expect(invoices.map((inv) => Number(inv.subtotal))).toEqual([YEAR + SETUP]);
    expect(setupLines(invoices)).toHaveLength(0);
    expect(await officeAlerts(f)).toHaveLength(0);
  });

  const bookSetup = async (visitId, { key = 'termite_installation_setup', pattern = null } = {}) => {
    const catalog = await mockPg('services').where({ service_key: key }).first('id', 'name');
    await mockPg('scheduled_service_addons').insert({
      scheduled_service_id: visitId, service_id: catalog.id, service_name: catalog.name,
      service_key_snapshot: key, estimated_price: SETUP, recurring_pattern: pattern,
    });
  };

  test('the office booked the catalog\'s own Installation Setup, as an add-on or as its own visit: nothing is added', async () => {
    const f = await make();
    await bookSetup(f.rootId);
    expect(await setupOwedAtVisit(mockPg, await visitRow(f.rootId))).toBeNull();
    await mockPg('scheduled_service_addons').where({ scheduled_service_id: f.rootId }).del();
    expect(await setupOwedAtVisit(mockPg, await visitRow(f.rootId))).toMatchObject({ amount: SETUP });
    const catalog = await mockPg('services').where({ service_key: 'termite_installation_setup' }).first('id', 'name');
    f.setupVisitId = randomUUID();
    await mockPg('scheduled_services').insert({
      id: f.setupVisitId, customer_id: f.customerId, service_id: catalog.id, service_type: catalog.name, source_estimate_id: f.estimateId,
      scheduled_date: (await visitRow(f.rootId)).scheduled_date, status: 'confirmed', estimated_price: SETUP, is_recurring: false,
    });
    expect(await setupOwedAtVisit(mockPg, await visitRow(f.rootId))).toBeNull();
  });

  test.each(['customer_declined', 'incomplete'])('a setup booked on a visit that ended %s: the visit that does the install still bills it', async (visitOutcome) => {
    const f = await make();
    await bookSetup(f.rootId, { key: 'termite_bait', pattern: 'one_time' });
    await complete(f, f.rootId, { visitOutcome });
    expect(await invoicesOf(f)).toHaveLength(0);
    await complete(f, f.childId);
    expect(setupLines(await invoicesOf(f))).toHaveLength(1);
  });

  test('an acceptance invoice without the setup line gets no claim, so the visit still bills it', async () => {
    const f = await make();
    const plain = await require('../services/invoice').create({ customerId: f.customerId, title: 'Pest', lineItems: [{ description: 'Pest Control', quantity: 1, unit_price: 50 }] });
    await recordSetupOnAcceptInvoice(mockPg, plain, { estimateId: f.estimateId, customerId: f.customerId, amount: SETUP });
    expect(await mockPg('setup_fee_claims').where({ invoice_id: plain.id })).toHaveLength(0);
    await complete(f, f.rootId);
    expect(setupLines(await invoicesOf(f))).toHaveLength(1);
  });

  test('a hand-made setup bill linked only through the visit\'s service record is seen when an old one is restored', async () => {
    const f = await make();
    const InvoiceService = require('../services/invoice');
    const old = await InvoiceService.create({ customerId: f.customerId, title: 'Termite Bait', lineItems: setupInvoiceLine(SETUP) });
    await recordSetupOnAcceptInvoice(mockPg, old, { estimateId: f.estimateId, customerId: f.customerId, amount: SETUP });
    await complete(f, f.rootId);
    const record = await mockPg('service_records').where({ scheduled_service_id: f.rootId }).first('id');
    const byHand = await InvoiceService.create({ customerId: f.customerId, title: 'Setup', lineItems: setupInvoiceLine(SETUP) });
    await mockPg('invoices').where({ id: byHand.id }).update({ service_record_id: record.id, scheduled_service_id: null });
    await expect(InvoiceService.retireRodentSetupObligationForReinstatedInvoice(mockPg, old.id, { strict: true }))
      .rejects.toThrow(/booked or billed elsewhere/);
  });

  // Visits closed out together share one bill (visit-completion-invoice.js).
  describe('closed out together with a pest visit', () => {
    async function closeTogether(f, { pestPrice = 100, hold = false } = {}) {
      const { stopBaseKey } = require('../services/visit-groups');
      const { etDateString } = require('../utils/datetime-et');
      const pest = await mockPg('services').where({ service_key: 'pest_general_quarterly' }).first('id', 'name');
      f.pestId = randomUUID();
      f.visitGroupId = randomUUID();
      const packetId = randomUUID();
      const date = etDateString();
      await mockPg('service_visits').insert({
        id: f.visitGroupId, customer_id: f.customerId, technician_id: f.techId, scheduled_date: date, status: 'closed',
        stop_base_key: stopBaseKey({ customerId: f.customerId, scheduledDate: date }), created_by: 'test', billing_hold: hold,
      });
      await mockPg('scheduled_services').insert({
        id: f.pestId, customer_id: f.customerId, technician_id: f.techId, service_id: pest?.id || null, service_type: 'Quarterly Pest Control Service',
        source_estimate_id: f.estimateId, scheduled_date: date, window_start: '10:00', window_end: '11:00', estimated_price: pestPrice,
        is_recurring: true, recurring_pattern: 'quarterly', status: 'completed', visit_id: f.visitGroupId,
      });
      await mockPg('scheduled_services').where({ id: f.rootId }).update({ status: 'completed', visit_id: f.visitGroupId });
      await mockPg('visit_completion_packets').insert({
        id: packetId, visit_id: f.visitGroupId, idempotency_key: packetId, request_hash: 'x'.repeat(64), payload: '{}', status: 'processing',
      });
      for (const id of [f.rootId, f.pestId]) {
        const [record] = await mockPg('service_records').insert({
          customer_id: f.customerId, technician_id: f.techId, scheduled_service_id: id, service_date: date, service_type: 'Fixture',
          status: 'completed', structured_notes: JSON.stringify({ visitOutcome: 'completed' }),
        }).returning('id');
        await mockPg('visit_completion_packet_items').insert({
          packet_id: packetId, scheduled_service_id: id, service_record_id: record.id, derived_idempotency_key: `${packetId}:${id}`,
        });
      }
      return require('../services/visit-completion-invoice').createVisitCompletionInvoice(packetId, mockPg);
    }

    test('one bill carries both visits and the setup, once', async () => {
      const f = await make();
      expect(await closeTogether(f)).toMatchObject({ state: 'invoice_ready' });
      const invoices = await invoicesOf(f);
      expect(invoices.map((inv) => Number(inv.subtotal))).toEqual([YEAR + SETUP + 100]);
      expect(await mockPg('setup_fee_claims').where({ invoice_id: invoices[0].id }).first('scheduled_service_id', 'estimate_id'))
        .toEqual({ scheduled_service_id: f.rootId, estimate_id: f.estimateId });
      expect(await officeAlerts(f)).toHaveLength(0);
      await complete(f, f.childId);
      expect(setupLines(await invoicesOf(f))).toHaveLength(1);
    });

    test('billing held for the office: the setup is handed over with it', async () => {
      const f = await make();
      expect(await closeTogether(f, { hold: true })).toMatchObject({ state: 'office_required' });
      expect(await invoicesOf(f)).toHaveLength(0);
      expect((await officeAlerts(f)).map((a) => Number(a.payload.amount))).toEqual([SETUP]);
      expect((await visitRow(f.rootId)).pending_setup_fee).toBeNull();
    });
  });

  test('another job that day: the install keeps its own invoice, with the setup, until the setup is billed', async () => {
    const f = await make();
    process.env.GATE_LINKED_JOBS_ONE_INVOICE = 'true';
    try {
      f.rodentId = randomUUID();
      const { etDateString } = require('../utils/datetime-et');
      await mockPg('scheduled_services').insert({
        id: f.rodentId, customer_id: f.customerId, technician_id: f.techId, service_type: 'Fixture Pest Control', status: 'confirmed',
        scheduled_date: etDateString(), window_start: '10:00', window_end: '11:00', estimated_price: 100, estimated_duration_minutes: 60,
      });
      const { loadDays } = require('../services/linked-day-jobs');
      const linkedToday = async () => [...(await loadDays(mockPg, [etDateString()], f.customerId))[0].linked].sort();
      expect(await linkedToday()).toEqual([]);
      await complete(f, f.rootId);
      const [invoice] = await invoicesOf(f);
      expect(Number(invoice.subtotal)).toBe(YEAR + SETUP);
      expect(setupLines([invoice])).toHaveLength(1);
      // Next year owes no setup, so that visit links with the day's other job as usual.
      await mockPg('scheduled_services').where({ id: f.rootId }).update({ scheduled_date: etDateString(new Date(Date.now() - 365 * 86400000)) });
      await mockPg('scheduled_services').where({ id: f.childId }).update({ status: 'confirmed', scheduled_date: etDateString() });
      expect(await linkedToday()).toEqual([f.childId, f.rodentId].sort());
    } finally {
      delete process.env.GATE_LINKED_JOBS_ONE_INVOICE;
    }
  });

  test('the bill keeps failing at closeout: the office gets the setup, nothing stays queued', async () => {
    const f = await make();
    const create = jest.spyOn(require('../services/invoice'), 'create').mockRejectedValue(new Error('fixture mint failure'));
    try { await complete(f, f.rootId); } finally { create.mockRestore(); }
    expect(await invoicesOf(f)).toHaveLength(0);
    expect((await officeAlerts(f)).map((a) => Number(a.payload.amount))).toEqual([SETUP]);
    expect((await visitRow(f.rootId)).pending_setup_fee).toBeNull();
    // The office has it, so the booking window does not offer it as well.
    const estimate = await mockPg('estimates').where({ id: f.estimateId }).first();
    expect(await withoutBilledSetupLine(mockPg, estimate, [{ source: 'one_time', serviceKey: 'termite_bait' }])).toEqual([]);
  });

  test('queued by a closeout that crashed, then billed by hand: the retry bills the year only', async () => {
    const f = await make();
    const { queueSetupForVisit } = require('../services/termite-station-setup');
    await handBill(f, 'Termite Station Setup', SETUP);
    const stamp = (fee) => mockPg('scheduled_services').where({ id: f.rootId }).update({ pending_setup_fee: fee, updated_at: new Date(Date.now() - 24 * 3600 * 1000) });
    // Claimed by the closeout that died, not only queued: taken back too, never adopted and billed again.
    await stamp(-SETUP);
    await queueSetupForVisit(mockPg, await visitRow(f.rootId));
    expect((await visitRow(f.rootId)).pending_setup_fee).toBeNull();
    await stamp(SETUP);
    await complete(f, f.rootId);
    expect((await invoicesOf(f)).map((inv) => Number(inv.subtotal)).sort((a, b) => a - b)).toEqual([YEAR, SETUP].sort((a, b) => a - b));
    expect((await visitRow(f.rootId)).pending_setup_fee).toBeNull();
    expect(await officeAlerts(f)).toHaveLength(0);
  });

  test('installed on a later visit of a series since replaced: the new series owes no second setup', async () => {
    const f = await make();
    await complete(f, f.rootId, { visitOutcome: 'customer_declined' });
    await complete(f, f.childId);
    const [claim] = await mockPg('setup_fee_claims').where({ scheduled_service_id: f.rootId });
    // The estimate is on the series root only; the claim still names it.
    expect(claim).toMatchObject({ estimate_id: f.estimateId });
    const { id: _id, ...root } = await visitRow(f.rootId);
    f.setupVisitId = randomUUID();
    await mockPg('scheduled_services').insert({
      id: f.setupVisitId, customer_id: f.customerId, service_id: root.service_id, service_type: root.service_type, source_estimate_id: f.estimateId,
      scheduled_date: root.scheduled_date, status: 'pending', estimated_price: YEAR, is_recurring: true, recurring_pattern: 'annual',
    });
    expect(await setupOwedAtVisit(mockPg, await visitRow(f.setupVisitId))).toBeNull();
    // Also when the claim does not name the estimate: the replaced series' own visits show the install.
    await mockPg('setup_fee_claims').where({ id: claim.id }).update({ estimate_id: null });
    expect(await setupOwedAtVisit(mockPg, await visitRow(f.setupVisitId))).toBeNull();
  });

  test('queued by a closeout that crashed, then the gate turned off: the retry bills the year only', async () => {
    const f = await make();
    const { queueSetupForVisit } = require('../services/termite-station-setup');
    await queueSetupForVisit(mockPg, await visitRow(f.rootId));
    expect(Number((await visitRow(f.rootId)).pending_setup_fee)).toBe(SETUP);
    process.env.GATE_TERMITE_SETUP_WITH_FIRST_YEAR = 'false';
    await complete(f, f.rootId);
    expect((await invoicesOf(f)).map((inv) => Number(inv.subtotal))).toEqual([YEAR]);
    expect((await visitRow(f.rootId)).pending_setup_fee).toBeNull();
    // Another fee on the series is not ours to take back.
    await mockPg('scheduled_services').where({ id: f.rootId }).update({ pending_setup_fee: 99 });
    await queueSetupForVisit(mockPg, await visitRow(f.childId));
    expect(Number((await visitRow(f.rootId)).pending_setup_fee)).toBe(99);
  });

  test('a closeout that died holding the setup, then the gate turned off: taken back only once it is idle', async () => {
    const f = await make();
    const { queueSetupForVisit } = require('../services/termite-station-setup');
    process.env.GATE_TERMITE_SETUP_WITH_FIRST_YEAR = 'false';
    const claim = (age) => mockPg('scheduled_services').where({ id: f.rootId }).update({ pending_setup_fee: -SETUP, updated_at: new Date(Date.now() - age) });
    await claim(1000);
    await queueSetupForVisit(mockPg, await visitRow(f.rootId));
    expect(Number((await visitRow(f.rootId)).pending_setup_fee)).toBe(-SETUP);
    await claim(24 * 3600 * 1000);
    await queueSetupForVisit(mockPg, await visitRow(f.rootId));
    expect((await visitRow(f.rootId)).pending_setup_fee).toBeNull();
  });

  test.each([['One-time setup fee', SETUP, []], ['Station Setup', SETUP, []], ['Termite Station Setup', SETUP, []], ['Termite Bait Station Setup', SETUP, []], ['Termite Bait Station Setup', 40, [SETUP - 40]]])('the office typed its own "%s" line for $%s: only what is left goes to the office', async (description, billed, owed) => {
    const f = await make();
    await handBill(f, description, billed);
    await complete(f, f.rootId);
    expect((await invoicesOf(f)).map((inv) => Number(inv.subtotal)).sort((a, b) => a - b)).toEqual([billed, YEAR].sort((a, b) => a - b));
    expect((await officeAlerts(f)).map((a) => Number(a.payload.amount))).toEqual(owed);
  });

  test('extra termite visits under the series, coming or done, do not take the place of the install', async () => {
    const f = await make();
    const { id: _id, ...root } = await visitRow(f.rootId);
    f.setupVisitId = randomUUID();
    await mockPg('scheduled_services').insert({
      id: f.setupVisitId, customer_id: f.customerId, service_id: root.service_id, service_type: root.service_type, source_estimate_id: f.estimateId,
      recurring_parent_id: f.rootId, scheduled_date: root.scheduled_date, status: 'pending', estimated_price: 85, is_recurring: false,
    });
    const owed = async () => setupOwedAtVisit(mockPg, await visitRow(f.rootId));
    expect(await owed()).toMatchObject({ amount: SETUP });
    await mockPg('scheduled_services').where({ id: f.setupVisitId }).update({ status: 'completed' });
    expect(await owed()).toMatchObject({ amount: SETUP });
    await mockPg('scheduled_services').where({ id: f.setupVisitId }).update({ is_recurring: true, is_callback: true });
    expect(await owed()).toMatchObject({ amount: SETUP });
  });

  test('a setup already booked is not offered again, and a form opened earlier cannot book it twice', async () => {
    const f = await make();
    const estimate = await mockPg('estimates').where({ id: f.estimateId }).first();
    const booking = [{ source: 'recurring', serviceKey: 'termite_bait' }, { source: 'one_time', serviceKey: 'termite_bait' }];
    const termite = await mockPg('services').where({ service_key: 'termite_bait' }).first('id', 'name');
    const { etDateString } = require('../utils/datetime-et');
    const book = () => require('../routes/admin-schedule').createScheduleBooking({
      actor: { technicianId: f.techId, techRole: 'admin', technician: { id: f.techId, role: 'admin', name: 'Fixture Technician' } },
      body: {
        customerId: f.customerId, scheduledDate: etDateString(new Date(Date.now() + 9 * 86400000)), windowStart: '13:00', windowEnd: '14:00',
        serviceType: termite.name, serviceId: termite.id, primaryLinePrice: SETUP, estimatedPrice: SETUP, isRecurring: false,
        sourceEstimateId: f.estimateId, sendConfirmationSms: false, technicianId: f.techId,
      },
    });
    expect(await withoutBilledSetupLine(mockPg, estimate, booking)).toEqual(booking);
    await bookSetup(f.rootId);
    expect(await withoutBilledSetupLine(mockPg, estimate, booking)).toEqual([booking[0]]);
    const before = await mockPg('scheduled_services').where({ customer_id: f.customerId });
    expect(await book()).toMatchObject({ status: 409, json: { code: 'TERMITE_SETUP_ALREADY_BILLED' } });
    expect(await mockPg('scheduled_services').where({ customer_id: f.customerId })).toHaveLength(before.length);
    await mockPg('scheduled_service_addons').where({ scheduled_service_id: f.rootId }).del();
    // Queued, or being billed by a closeout right now.
    for (const stamp of [SETUP, -SETUP]) {
      await mockPg('scheduled_services').where({ id: f.rootId }).update({ pending_setup_fee: stamp });
      expect(await book()).toMatchObject({ status: 409, json: { code: 'TERMITE_SETUP_ALREADY_BILLED' } });
    }
    await mockPg('scheduled_services').where({ id: f.rootId }).update({ pending_setup_fee: null });
    // Not taken: the same booking goes through.
    const saved = await book();
    expect(saved.status).toBeLessThan(300);
    f.setupVisitId = (await mockPg('scheduled_services').where({ customer_id: f.customerId }).whereNotIn('id', before.map((row) => row.id)).first('id')).id;
  });

  test('an install that bills nothing itself hands the setup to the office once', async () => {
    const f = await make({ visit: { estimated_price: 0, primary_line_price: 0 } });
    await mockPg('customers').where({ id: f.customerId }).update({ billing_mode: null });
    await complete(f, f.rootId);
    expect(setupLines(await invoicesOf(f))).toHaveLength(0);
    const alerts = await officeAlerts(f);
    expect(alerts.map((a) => Number(a.payload.amount))).toEqual([SETUP]);
    await mockPg('customers').where({ id: f.customerId }).update({ billing_mode: 'per_application' });
    await complete(f, f.childId);
    expect(setupLines(await invoicesOf(f))).toHaveLength(0);
    expect(await officeAlerts(f)).toHaveLength(1);
  });

  test('an install closed without its setup (a back-dated closeout) never puts it on next year\'s bill', async () => {
    const f = await make();
    await mockPg('scheduled_services').where({ id: f.rootId }).update({ status: 'completed' });
    await complete(f, f.childId);
    expect((await invoicesOf(f)).map((inv) => Number(inv.subtotal))).toEqual([YEAR]);
  });

  test('an install bill voided after the visit goes to the office, never onto next year\'s bill', async () => {
    const f = await make();
    await complete(f, f.rootId);
    const [invoice] = await invoicesOf(f);
    await mockPg('invoices').where({ id: invoice.id }).update({ status: 'void' });
    await require('../services/invoice').restoreRodentSetupObligationForReversedInvoice(mockPg, { ...invoice, status: 'void' });
    expect((await visitRow(f.rootId)).pending_setup_fee).toBeNull();
    expect((await officeAlerts(f)).map((a) => Number(a.payload.amount))).toEqual([SETUP]);
    await complete(f, f.childId);
    const live = (await invoicesOf(f)).filter((inv) => inv.status !== 'void');
    expect(setupLines(live)).toHaveLength(0);
  });

  test('voided after a declined first visit: the setup waits for the visit that does the install', async () => {
    const f = await make();
    await complete(f, f.rootId, { visitOutcome: 'customer_declined' });
    expect(await setupOwedAtVisit(mockPg, await visitRow(f.childId))).toMatchObject({ rootId: f.rootId, amount: SETUP });
  });

  test('an unfinished first visit is not the install: the visit that finishes it bills the setup', async () => {
    const f = await make();
    await complete(f, f.rootId, { visitOutcome: 'incomplete' });
    expect(await invoicesOf(f)).toHaveLength(0);
    await complete(f, f.childId);
    expect(setupLines(await invoicesOf(f))).toHaveLength(1);
  });

  test('a setup line that bills only part of it: the visit bills its year and the office gets the rest', async () => {
    const f = await make();
    await require('../services/invoice').create({
      customerId: f.customerId, scheduledServiceId: f.childId, title: 'Setup', lineItems: setupInvoiceLine(40),
    });
    await complete(f, f.rootId);
    const invoices = await invoicesOf(f);
    expect(invoices.map((inv) => Number(inv.subtotal)).sort((a, b) => a - b)).toEqual([40, YEAR]);
    expect((await visitRow(f.rootId)).pending_setup_fee).toBeNull();
    expect((await officeAlerts(f)).map((a) => Number(a.payload.amount))).toEqual([SETUP - 40]);
  });

  // The first series, cancelled with its setup bill still standing, and the one booked in its place.
  async function replacedSeries(paid) {
    const f = await make();
    const bill = await handBill(f, 'Station Setup', paid);
    await mockPg('scheduled_services').whereIn('id', [f.rootId, f.childId]).update({ status: 'cancelled' });
    f.setupVisitId = randomUUID();
    const row = await mockPg('scheduled_services').where({ id: f.rootId })
      .first('customer_id', 'service_id', 'service_type', 'scheduled_date', 'estimated_price', 'is_recurring', 'recurring_pattern', 'source_estimate_id');
    await mockPg('scheduled_services').insert({ ...row, id: f.setupVisitId, status: 'confirmed' });
    return { f, bill };
  }

  test('a setup billed on a visit since cancelled is not billed again by the visit booked in its place', async () => {
    const { f, bill } = await replacedSeries(SETUP);
    expect(await setupOwedAtVisit(mockPg, await visitRow(f.setupVisitId))).toBeNull();
    await mockPg('invoices').where({ id: bill.id }).update({ status: 'void' });
    expect(await setupOwedAtVisit(mockPg, await visitRow(f.setupVisitId))).toMatchObject({ amount: SETUP });
    // A setup line booked on the cancelled visit will never bill, so it settles nothing.
    await bookSetup(f.childId);
    expect(await setupOwedAtVisit(mockPg, await visitRow(f.setupVisitId))).toMatchObject({ amount: SETUP });
  });

  test('a setup visit cancelled with its paid bill standing: the install does not bill it again', async () => {
    const f = await make();
    const catalog = await mockPg('services').where({ service_key: 'termite_installation_setup' }).first('id', 'name');
    f.setupVisitId = randomUUID();
    await mockPg('scheduled_services').insert({
      id: f.setupVisitId, customer_id: f.customerId, service_id: catalog.id, service_type: catalog.name, source_estimate_id: f.estimateId,
      scheduled_date: (await visitRow(f.rootId)).scheduled_date, status: 'confirmed', estimated_price: SETUP, is_recurring: false,
    });
    const bill = await require('../services/invoice').create({
      customerId: f.customerId, scheduledServiceId: f.setupVisitId, title: 'Setup', lineItems: [{ description: catalog.name, quantity: 1, unit_price: SETUP }],
    });
    await mockPg('scheduled_services').where({ id: f.setupVisitId }).update({ status: 'cancelled' });
    expect(await setupOwedAtVisit(mockPg, await visitRow(f.rootId))).toBeNull();
    await mockPg('invoices').where({ id: bill.id }).update({ status: 'void' });
    expect(await setupOwedAtVisit(mockPg, await visitRow(f.rootId))).toMatchObject({ amount: SETUP });
  });

  test('the setup booked and paid as a line on another service\'s visit, then cancelled: the install does not bill it again', async () => {
    const f = await make();
    const pest = await mockPg('services').where({ service_key: 'pest_general_quarterly' }).first('id', 'name');
    f.setupVisitId = randomUUID();
    await mockPg('scheduled_services').insert({
      id: f.setupVisitId, customer_id: f.customerId, service_id: pest?.id, service_type: pest?.name || 'Pest Control', source_estimate_id: f.estimateId,
      scheduled_date: (await visitRow(f.rootId)).scheduled_date, status: 'confirmed', estimated_price: SETUP, is_recurring: false,
    });
    await bookSetup(f.setupVisitId);
    await mockPg('scheduled_service_addons').where({ scheduled_service_id: f.setupVisitId }).update({ service_name: 'Stations in the ground' });
    const bill = (description) => require('../services/invoice').create({
      customerId: f.customerId, scheduledServiceId: f.setupVisitId, title: 'Visit', lineItems: [{ description, quantity: 1, unit_price: SETUP }],
    });
    const paid = await bill('Stations in the ground');
    await mockPg('scheduled_services').where({ id: f.setupVisitId }).update({ status: 'cancelled' });
    expect(await setupOwedAtVisit(mockPg, await visitRow(f.rootId))).toBeNull();
    // Another service's own plain setup fee is not the termite one.
    await mockPg('invoices').where({ id: paid.id }).update({ line_items: JSON.stringify([{ description: 'One-time setup fee', quantity: 1, unit_price: SETUP, amount: SETUP }]) });
    expect(await setupOwedAtVisit(mockPg, await visitRow(f.rootId))).toMatchObject({ amount: SETUP, forOffice: false });
    await mockPg('scheduled_service_addons').where({ scheduled_service_id: f.setupVisitId }).del();
  });

  test('one booking cannot carry the setup twice', async () => {
    const { assertSetupNotTaken } = require('../services/termite-station-setup');
    const f = await make();
    const estimate = await mockPg('estimates').where({ id: f.estimateId }).first();
    const pest = { serviceType: 'Pest Control' };
    const setupVisit = { serviceType: 'Termite Installation Setup' };
    const book = (primary, addonLines, { customer_id = estimate.customer_id, finalPrice = SETUP } = {}) => mockPg.transaction((trx) => (
      assertSetupNotTaken(trx, { ...estimate, customer_id }, { finalPrice, addonLines }, { isRecurring: false, customerId: f.customerId, ...primary })));
    const quoted = { serviceKey: 'termite_bait', recurringPattern: 'one_time', price: SETUP };
    // Typed by staff with no catalog service behind it: known by its name.
    const typed = { serviceKey: null, serviceName: 'Termite Installation Setup', price: SETUP };
    await book(pest, [quoted, { ...typed, price: 0 }]);
    await expect(book(pest, [quoted, { serviceKey: 'termite_installation_setup', price: SETUP }])).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/more than once/) });
    await expect(book(pest, [quoted, typed])).rejects.toThrow(/more than once/);
    await expect(book(setupVisit, [quoted])).rejects.toThrow(/more than once/);
    // A lead's estimate is linked to its customer only after the booking.
    await expect(book(setupVisit, [quoted], { customer_id: null })).rejects.toThrow(/more than once/);
    await book(pest, [typed], { customer_id: null });
    await handBill(f, 'Station Setup', SETUP);
    await expect(book(pest, [typed], { customer_id: null })).rejects.toThrow(/already billed or booked/);
    await expect(book(setupVisit, [])).rejects.toThrow(/already billed or booked/);
    await book(setupVisit, [], { finalPrice: 0 });
  });

  test('a setup bill on no visit, stamped with the estimate by the office: the install does not bill it again', async () => {
    const f = await make();
    const make2 = (notes) => require('../services/invoice').create({ customerId: f.customerId, title: 'Setup', notes, lineItems: setupInvoiceLine(SETUP) });
    const bill = await make2('Setup collected at signing');
    expect(await setupOwedAtVisit(mockPg, await visitRow(f.rootId))).toMatchObject({ amount: SETUP });
    await mockPg('invoices').where({ id: bill.id }).update({ notes: `Setup for accepted estimate #${f.estimateId}.` });
    expect(await setupOwedAtVisit(mockPg, await visitRow(f.rootId))).toBeNull();
  });

  test('a closeout that died after its bill, linked only through the service record, is settled on that bill', async () => {
    const f = await make();
    const record = randomUUID();
    await mockPg('service_records').insert({ id: record, customer_id: f.customerId, scheduled_service_id: f.childId, service_date: new Date(), service_type: 'Termite Bait', technician_id: f.techId });
    const bill = await require('../services/invoice').create({ customerId: f.customerId, title: 'Termite Bait', lineItems: setupInvoiceLine(SETUP) });
    await mockPg('invoices').where({ id: bill.id }).update({ service_record_id: record, scheduled_service_id: null });
    await mockPg('scheduled_services').where({ id: f.rootId }).update({ pending_setup_fee: -SETUP, updated_at: new Date(Date.now() - 86400000) });
    await complete(f, f.rootId);
    expect(setupLines(await invoicesOf(f))).toHaveLength(1);
    expect((await visitRow(f.rootId)).pending_setup_fee).toBeNull();
    expect((await mockPg('setup_fee_claims').where({ invoice_id: bill.id })).map((c) => Number(c.amount))).toEqual([SETUP]);
  });

  test('part of the setup billed on a replaced series: the office is handed only the rest', async () => {
    const { f } = await replacedSeries(40);
    await require('../services/termite-station-setup').queueSetupForVisit(mockPg, await visitRow(f.setupVisitId));
    const alerts = await mockPg('dispatch_alerts').where({ type: 'setup_fee_office_billing', job_id: f.setupVisitId });
    await mockPg('dispatch_alerts').where({ job_id: f.setupVisitId }).del();
    expect(alerts.map((a) => Number(a.payload.amount))).toEqual([SETUP - 40]);
  });

  test('an edit cannot add the setup line once it is billed; a line the visit already has stays', async () => {
    const { assertEditAddsNoTakenSetup } = require('../services/termite-station-setup');
    const f = await make();
    const lines = [{ serviceKey: 'termite_installation_setup', recurringPattern: null, price: SETUP }];
    const edit = (posted = lines) => mockPg.transaction((trx) => assertEditAddsNoTakenSetup(trx, f.childId, { updates: {}, lines: posted }));
    const setup = await mockPg('services').where({ service_key: 'termite_installation_setup' }).first('id', 'name');
    const swap = (posted = null) => mockPg.transaction((trx) => assertEditAddsNoTakenSetup(trx, f.childId, { updates: { service_id: setup.id, service_type: setup.name }, lines: posted }));
    await edit();
    await swap();
    await handBill(f, 'Station Setup', SETUP);
    await expect(edit()).rejects.toMatchObject({ status: 409, code: 'TERMITE_SETUP_ALREADY_BILLED' });
    await expect(swap()).rejects.toMatchObject({ status: 409, code: 'TERMITE_SETUP_ALREADY_BILLED' });
    await bookSetup(f.childId);
    await edit();
    // Moved from a line to the visit's own service: still one setup.
    await swap([]);
    await expect(edit([lines[0], { serviceKey: 'termite_bait', recurringPattern: 'one_time', price: SETUP }])).rejects.toThrow(/more than once/);
    await expect(swap()).rejects.toMatchObject({ status: 409 });
  });

  test('a free setup visit cannot be given a price once the setup is billed', async () => {
    const { assertEditAddsNoTakenSetup } = require('../services/termite-station-setup');
    const f = await make();
    const setup = await mockPg('services').where({ service_key: 'termite_installation_setup' }).first('id', 'name');
    await mockPg('scheduled_services').where({ id: f.childId }).update({ service_id: setup.id, service_type: setup.name, estimated_price: 0 });
    const price = (amount) => mockPg.transaction((trx) => assertEditAddsNoTakenSetup(trx, f.childId, { updates: { estimated_price: amount }, lines: null }));
    await price(SETUP);
    await handBill(f, 'Station Setup', SETUP);
    await price(0);
    await expect(price(SETUP)).rejects.toThrow(/already billed or booked/);
  });

  test('voided while the gate is off: no visit bills it, the office gets it', async () => {
    const f = await make();
    const invoice = await require('../services/invoice').create({ customerId: f.customerId, title: 'Termite Bait', lineItems: setupInvoiceLine(SETUP) });
    await recordSetupOnAcceptInvoice(mockPg, invoice, { estimateId: f.estimateId, customerId: f.customerId, amount: SETUP });
    await mockPg('invoices').where({ id: invoice.id }).update({ status: 'void' });
    process.env.GATE_TERMITE_SETUP_WITH_FIRST_YEAR = 'false';
    try {
      await require('../services/invoice').restoreRodentSetupObligationForReversedInvoice(mockPg, { ...invoice, status: 'void' });
      expect((await officeAlerts(f)).map((a) => Number(a.payload.amount))).toEqual([SETUP]);
      await complete(f, f.rootId);
    } finally { process.env.GATE_TERMITE_SETUP_WITH_FIRST_YEAR = 'true'; }
    expect((await invoicesOf(f)).filter((inv) => inv.status !== 'void').map((inv) => Number(inv.subtotal))).toEqual([YEAR]);
  });

  // The bill made at acceptance before any visit was booked: its claim names the estimate, no series.
  describe('a setup billed at acceptance before any visit existed', () => {
    const InvoiceService = require('../services/invoice');
    const setStatus = async (id, status) => {
      await mockPg('invoices').where({ id }).update({ status });
      return mockPg('invoices').where({ id }).first();
    };
    async function acceptedEarly() {
      const f = await make();
      await mockPg('scheduled_services').where({ id: f.rootId }).update({ source_estimate_id: null });
      const invoice = await InvoiceService.create({
        customerId: f.customerId, title: 'Termite Bait', lineItems: [{ description: 'Termite Bait', quantity: 1, unit_price: YEAR }, ...setupInvoiceLine(SETUP)],
      });
      await recordSetupOnAcceptInvoice(mockPg, invoice, { estimateId: f.estimateId, customerId: f.customerId, amount: SETUP });
      await mockPg('scheduled_services').where({ id: f.rootId }).update({ source_estimate_id: f.estimateId });
      const root = await visitRow(f.rootId);
      const rodentId = randomUUID();
      f.rodentId = rodentId;
      await mockPg('scheduled_services').insert({
        id: rodentId, customer_id: f.customerId, service_type: 'Rodent Bait Station Service', scheduled_date: root.scheduled_date,
        status: 'pending', is_recurring: true, recurring_pattern: 'quarterly',
      });
      return { f, invoice };
    }

    test('the install owes no second one', async () => {
      const { f } = await acceptedEarly();
      expect(await setupOwedAtVisit(mockPg, await visitRow(f.rootId))).toBeNull();
    });

    test.each([['Bait Station Setup — one-time setup fee', true], ['Setup, as agreed', false]])('a claim for the same amount on a bill whose line says "%s": still owed = %s', async (description, owed) => {
      const { f, invoice } = await acceptedEarly();
      await mockPg('invoices').where({ id: invoice.id }).update({ line_items: JSON.stringify([{ description, quantity: 1, unit_price: SETUP, amount: SETUP }]) });
      expect(Boolean(await setupOwedAtVisit(mockPg, await visitRow(f.rootId)))).toBe(owed);
    });

    test('voided before the install: the install bills it, and the customer\'s rodent series is never handed it', async () => {
      const { f, invoice } = await acceptedEarly();
      await InvoiceService.restoreRodentSetupObligationForReversedInvoice(mockPg, await setStatus(invoice.id, 'void'));
      expect((await visitRow(f.rodentId)).pending_setup_fee).toBeNull();
      expect((await visitRow(f.rootId)).pending_setup_fee).toBeNull();
      expect(await officeAlerts(f)).toHaveLength(0);
      await complete(f, f.rootId);
      expect(setupLines((await invoicesOf(f)).filter((inv) => inv.status !== 'void'))).toHaveLength(1);
    });

    test('voided after the install: the office gets it', async () => {
      const { f, invoice } = await acceptedEarly();
      await mockPg('scheduled_services').where({ id: f.rootId }).update({ status: 'completed' });
      await InvoiceService.restoreRodentSetupObligationForReversedInvoice(mockPg, await setStatus(invoice.id, 'void'));
      expect((await officeAlerts(f)).map((a) => Number(a.payload.amount))).toEqual([SETUP]);
    });

    test('voided after every termite visit was cancelled: the office gets it once, and a later booking does not bill it too', async () => {
      const { f, invoice } = await acceptedEarly();
      await mockPg('scheduled_services').where({ id: f.rootId }).orWhere({ recurring_parent_id: f.rootId }).update({ status: 'cancelled' });
      await InvoiceService.restoreRodentSetupObligationForReversedInvoice(mockPg, await setStatus(invoice.id, 'void'));
      expect((await officeAlerts(f)).map((a) => Number(a.payload.amount))).toEqual([SETUP]);
      const { id: _id, ...root } = await visitRow(f.rootId);
      const [later] = await mockPg('scheduled_services').insert({ customer_id: root.customer_id, service_id: root.service_id, service_type: root.service_type,
        source_estimate_id: f.estimateId, scheduled_date: root.scheduled_date, status: 'pending', is_recurring: true, estimated_price: YEAR }).returning('*');
      f.setupVisitId = later.id;
      expect(await setupOwedAtVisit(mockPg, later)).toBeNull();
    });

    test('voided before any termite visit was booked: nobody is asked, and the visit booked later bills it', async () => {
      const { f, invoice } = await acceptedEarly();
      await mockPg('scheduled_services').where({ id: f.rootId }).orWhere({ recurring_parent_id: f.rootId }).update({ source_estimate_id: null });
      await InvoiceService.restoreRodentSetupObligationForReversedInvoice(mockPg, await setStatus(invoice.id, 'void'));
      expect(await officeAlerts(f)).toHaveLength(0);
      await mockPg('scheduled_services').where({ id: f.rootId }).update({ source_estimate_id: f.estimateId });
      expect(await setupOwedAtVisit(mockPg, await visitRow(f.rootId))).toMatchObject({ amount: SETUP, forOffice: false });
    });

    test('voided and restored: the termite visit stops owing it, and the rodent series keeps its own fee', async () => {
      const { f, invoice } = await acceptedEarly();
      await mockPg('scheduled_services').where({ id: f.rodentId }).update({ pending_setup_fee: SETUP });
      await InvoiceService.restoreRodentSetupObligationForReversedInvoice(mockPg, await setStatus(invoice.id, 'void'));
      await setStatus(invoice.id, 'draft');
      await InvoiceService.retireRodentSetupObligationForReinstatedInvoice(mockPg, invoice.id, { strict: true });
      expect((await visitRow(f.rootId)).pending_setup_fee).toBeNull();
      expect(await setupOwedAtVisit(mockPg, await visitRow(f.rootId))).toBeNull();
      expect(Number((await visitRow(f.rodentId)).pending_setup_fee)).toBe(SETUP);
    });

    test('restored after the install collected it again: refused, so it is never collected twice', async () => {
      const { f, invoice } = await acceptedEarly();
      await InvoiceService.restoreRodentSetupObligationForReversedInvoice(mockPg, await setStatus(invoice.id, 'void'));
      await complete(f, f.rootId);
      await setStatus(invoice.id, 'draft');
      await expect(InvoiceService.retireRodentSetupObligationForReinstatedInvoice(mockPg, invoice.id, { strict: true }))
        .rejects.toThrow(/booked or billed elsewhere/);
      // The install's bill, first year and all, is untouched.
      const live = (await invoicesOf(f)).filter((inv) => inv.id !== invoice.id);
      expect(live.map((inv) => [inv.status !== 'void', Number(inv.subtotal)])).toEqual([[true, YEAR + SETUP]]);
      // A payment webhook cannot refuse: it leaves that bill alone too, also while it is unpaid.
      await mockPg('invoices').where({ id: live[0].id }).update({ status: 'sent', paid_at: null, payment_recorded_at: null, stripe_payment_intent_id: null });
      await InvoiceService.retireRodentSetupObligationForReinstatedInvoice(mockPg, invoice.id);
      expect((await mockPg('invoices').where({ id: live[0].id }).first()).status).toBe('sent');
    });

    test('voided after the install with part of it billed by hand: the office gets the rest', async () => {
      const { f, invoice } = await acceptedEarly();
      await mockPg('scheduled_services').where({ id: f.rootId }).update({ status: 'completed' });
      await handBill(f, 'Station Setup', 40);
      await InvoiceService.restoreRodentSetupObligationForReversedInvoice(mockPg, await setStatus(invoice.id, 'void'));
      expect((await officeAlerts(f)).map((a) => Number(a.payload.amount))).toEqual([SETUP - 40]);
    });

    test('restored after a later visit of the series booked in its place was billed for it: refused', async () => {
      const { f, invoice } = await acceptedEarly();
      await mockPg('setup_fee_claims').where({ invoice_id: invoice.id }).update({ scheduled_service_id: f.rootId });
      await setStatus(invoice.id, 'void');
      await mockPg('scheduled_services').where({ id: f.rootId }).update({ status: 'cancelled' });
      const row = await mockPg('scheduled_services').where({ id: f.rootId })
        .first('customer_id', 'service_id', 'service_type', 'scheduled_date', 'estimated_price', 'is_recurring', 'recurring_pattern');
      f.setupVisitId = randomUUID();
      await mockPg('scheduled_services').insert({ ...row, id: f.setupVisitId, status: 'confirmed', source_estimate_id: f.estimateId });
      await mockPg('scheduled_services').where({ id: f.childId }).update({ recurring_parent_id: f.setupVisitId, source_estimate_id: null });
      await handBill(f, 'Station Setup', SETUP);
      await setStatus(invoice.id, 'draft');
      const restored = InvoiceService.retireRodentSetupObligationForReinstatedInvoice(mockPg, invoice.id, { strict: true });
      await expect(restored).rejects.toThrow(/booked or billed elsewhere/);
      await mockPg('invoices').where({ scheduled_service_id: f.childId }).update({ scheduled_service_id: null });
      await mockPg('scheduled_services').where({ id: f.childId }).update({ recurring_parent_id: f.rootId });
    });

    test('voided after the install and restored before the office acted: allowed, and the office no longer has it', async () => {
      const { f, invoice } = await acceptedEarly();
      await mockPg('invoices').where({ id: invoice.id }).update({ scheduled_service_id: f.rootId });
      await mockPg('scheduled_services').where({ id: f.rootId }).update({ status: 'completed' });
      await InvoiceService.restoreRodentSetupObligationForReversedInvoice(mockPg, await setStatus(invoice.id, 'void'));
      expect(await officeAlerts(f)).toHaveLength(1);
      await setStatus(invoice.id, 'draft');
      await InvoiceService.retireRodentSetupObligationForReinstatedInvoice(mockPg, invoice.id, { strict: true });
      expect((await officeAlerts(f)).map((alert) => Boolean(alert.resolved_at))).toEqual([true]);
      expect(await setupOwedAtVisit(mockPg, await visitRow(f.childId))).toBeNull();
    });

    test('two voided bills of one setup: once either is restored, the other is refused', async () => {
      const { f, invoice } = await acceptedEarly();
      await setStatus(invoice.id, 'void');
      const second = await InvoiceService.create({ customerId: f.customerId, title: 'Termite Bait', lineItems: setupInvoiceLine(SETUP) });
      await recordSetupOnAcceptInvoice(mockPg, second, { estimateId: f.estimateId, customerId: f.customerId, amount: SETUP });
      await setStatus(second.id, 'void');
      const restore = async (id) => { await setStatus(id, 'draft'); return InvoiceService.retireRodentSetupObligationForReinstatedInvoice(mockPg, id, { strict: true }); };
      await restore(invoice.id);
      await expect(restore(second.id)).rejects.toThrow(/booked or billed elsewhere/);
    });

    test('restored after the office booked the setup itself: refused, so it is never billed twice', async () => {
      const { f, invoice } = await acceptedEarly();
      await InvoiceService.restoreRodentSetupObligationForReversedInvoice(mockPg, await setStatus(invoice.id, 'void'));
      const root = await visitRow(f.rootId);
      await mockPg('scheduled_service_addons').insert({
        scheduled_service_id: f.rootId, service_id: root.service_id, service_name: root.service_type,
        service_key_snapshot: 'termite_bait', estimated_price: SETUP, recurring_pattern: 'one_time',
      });
      await setStatus(invoice.id, 'draft');
      await expect(InvoiceService.retireRodentSetupObligationForReinstatedInvoice(mockPg, invoice.id, { strict: true }))
        .rejects.toThrow(/booked or billed elsewhere/);
    });

    test('restored with no termite visit booked: the rodent series still keeps its own fee', async () => {
      const { f, invoice } = await acceptedEarly();
      await mockPg('scheduled_services').whereIn('id', [f.rootId, f.childId]).update({ status: 'cancelled' });
      await mockPg('scheduled_services').where({ id: f.rodentId }).update({ pending_setup_fee: SETUP });
      await InvoiceService.retireRodentSetupObligationForReinstatedInvoice(mockPg, invoice.id, { strict: true });
      expect(Number((await visitRow(f.rodentId)).pending_setup_fee)).toBe(SETUP);
    });
  });
});
