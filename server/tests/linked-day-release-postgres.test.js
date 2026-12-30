'use strict';

/**
 * One invoice for a customer's linked jobs of one day (GATE_LINKED_JOBS_ONE_INVOICE, owner 2026-12-24), end to end: the
 * real close-outs, hold and release against a migrated nonproduction Postgres (COLLECTION_HOLD_TEST_DATABASE_URL, else
 * CI's REPAIR_TEST_DATABASE_URL; skipped without either). Wiring copied from
 * completion-dispute-hold-handover-postgres.test.js. Synthetic names only; the text, email and card boundaries are stubs.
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
jest.mock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage: jest.fn() }));
jest.mock('../services/messaging/send-window', () => ({
  ...jest.requireActual('../services/messaging/send-window'), isWithinSendWindowET: jest.fn(() => true),
}));
jest.mock('../services/stripe', () => ({ chargeInvoiceWithSavedCard: jest.fn(),
  savedCardChargeSuppressesAlternateCollection: jest.fn(() => false),
  savedCardChargeNeedsReconciliation: jest.fn(() => false),
  assertNoInvoiceChargeReconciliationPending: jest.fn(async () => {}),
  retrievePaymentIntent: jest.fn(async () => null),
  cancelPaymentIntent: jest.fn(async () => null),
}));
jest.mock('../services/service-photos', () => ({ ...jest.requireActual('../services/service-photos'), uploadServicePhotoDataUrls: jest.fn() }));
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
jest.mock('../services/review-request', () => ({ firstAskLockVisit: jest.fn(async () => null), pullAskAfterHeldReport: jest.fn(async () => ({ pulled: 0 })), heldReportReplayChannel: jest.fn(() => undefined), reportTextAnchorForRecord: jest.fn(async () => null), reportTextAnchorForVisit: jest.fn(async () => null), enrollPostService: jest.fn(async () => ({ started: true })), completionReviewDelay: jest.fn(() => undefined) }));

const knex = require('knex');
const { testPhone } = require('./helpers/test-phone');
const { randomUUID } = require('crypto');

const connection = process.env.COLLECTION_HOLD_TEST_DATABASE_URL || process.env.REPAIR_TEST_DATABASE_URL;
const postgres = connection ? describe : describe.skip;
let mockPg;
jest.setTimeout(180000);

postgres('linked jobs of one day: one invoice, one charge, one text, one email (postgres)', () => {
  const env = { ...process.env };
  const { etDateString, addETDays, parseETDateTime } = require('../utils/datetime-et');
  let today;
  // Every test needs one Eastern day from start to end, so none starts in the last 20 seconds before midnight.
  async function startOfOneDay() {
    const midnight = parseETDateTime(`${etDateString(addETDays(new Date(), 1))}T00:00`).getTime();
    const left = midnight - Date.now();
    if (left < 20000) await new Promise((resolve) => { setTimeout(resolve, left + 50); });
    today = etDateString();
  }
  let sendCustomerMessage; let sendTemplate; let Stripe; let releaseDueGroups; let f;

  const texts = () => sendCustomerMessage.mock.calls.map(([input]) => input).filter((input) => input.purpose === 'service_completion');
  const emails = () => sendTemplate.mock.calls.map(([input]) => input).filter((input) => input.templateKey === 'service.same_day_reports');
  const invoices = () => mockPg('invoices').where({ customer_id: f.customerId }).orderBy('created_at');
  const group = () => mockPg('linked_day_groups').where({ customer_id: f.customerId }).first();
  const states = async () => (await mockPg('linked_day_jobs').whereIn('scheduled_service_id', f.jobs)).map((j) => j.state).sort();
  const listOf = async () => {
    const { list_token_enc: enc } = await group();
    const { rows: [{ token }] } = await mockPg.raw('select pgp_sym_decrypt(?, ?) as token', [enc, process.env.DATA_HYGIENE_VAULT_KEY]);
    return require('../services/visit-completion-summary').getVisitCompletionSummary(token);
  };
  const charged = async (id) => {
    await mockPg('invoices').where({ id }).update({ status: 'paid', paid_at: new Date(), card_brand: 'visa', card_last_four: '4242' });
    return { status: 'paid' };
  };

  async function seed(prices = [100, 60.5, 40]) {
    f = { customerId: randomUUID(), techId: randomUUID(), catalogId: randomUUID(), jobs: prices.map(() => randomUUID()), homes: [randomUUID(), randomUUID()] };
    const type = `Fixture General Pest Control ${f.catalogId.slice(0, 8)}`;
    await mockPg('customers').insert({ id: f.customerId, first_name: 'Fixture', last_name: 'Linked', phone: testPhone(),
      email: `${f.customerId}@example.invalid`, property_type: 'residential', autopay_enabled: false, billing_mode: 'per_application' });
    await mockPg('customer_properties').insert(f.homes.map((id, i) => ({ id, customer_id: f.customerId, address_line1: ['12 Test Palm Ave', '48 Test Shell St'][i], city: 'Bradenton', state: 'FL', zip: '34208', active: true, is_primary: i === 0 })));
    await mockPg('technicians').insert({ id: f.techId, name: 'Fixture Technician', role: 'technician', active: true });
    await mockPg('services').insert({ id: f.catalogId, name: type, service_key: `fixture_pest_${f.catalogId.slice(0, 8)}`, is_active: true });
    await mockPg('scheduled_services').insert(f.jobs.map((id, i) => ({ id, customer_id: f.customerId, technician_id: f.techId, service_id: f.catalogId, property_id: f.homes[i === 1 ? 1 : 0],
      service_type: type, scheduled_date: today, window_start: `0${7 + i}:00`, window_end: `0${8 + i}:00`, status: 'confirmed', estimated_price: prices[i], estimated_duration_minutes: 60 })));
    return f;
  }
  async function cleanup() {
    const rows = (table, column = 'customer_id', value = f.customerId) => mockPg(table).where(column, value).del().catch(() => {});
    await mockPg('dispatch_alerts').whereIn('job_id', f.jobs).del().catch(() => {});
    await rows('linked_day_groups'); await rows('sms_log');
    await mockPg('visit_billing_dispositions').whereIn('scheduled_service_id', f.jobs).del();
    await mockPg('service_completion_attempts').whereIn('service_id', f.jobs).del();
    await mockPg('invoices').where({ customer_id: f.customerId }).update({ service_record_id: null });
    await rows('service_records'); await rows('invoices'); await rows('payment_methods'); await rows('scheduled_services');
    await rows('customer_properties'); await rows('technicians', 'id', f.techId); await rows('services', 'id', f.catalogId); await rows('customers', 'id');
  }
  async function autopay() {
    const id = randomUUID();
    await mockPg('payment_methods').insert({ id, customer_id: f.customerId, processor: 'stripe', method_type: 'card', stripe_payment_method_id: `pm_fixture_${id.slice(0, 8)}`,
      is_default: true, autopay_enabled: true, card_brand: 'visa', last_four: '4242', exp_month: 12, exp_year: new Date().getUTCFullYear() + 1 });
    await mockPg('customers').where({ id: f.customerId }).update({ autopay_enabled: true, autopay_payment_method_id: id });
  }
  const close = (i, key = randomUUID(), over = {}) => require('../services/complete-scheduled-service').completeScheduledService({
    serviceId: f.jobs[i], idempotencyKey: key, actor: { techRole: 'admin', technicianId: f.techId, technician: null },
    body: { customerRecap: 'Visit closed out.', visitOutcome: 'completed', products: [], areasServiced: [], sendCompletionSms: true, requestReview: false, ...over },
  });
  // The sweep, with every wait already over.
  const sweep = async () => {
    await mockPg('linked_day_groups').where({ customer_id: f.customerId }).whereNotNull('next_check_at').update({ next_check_at: new Date(Date.now() - 1000) });
    await releaseDueGroups();
  };
  const nothingWentOut = async () => { expect(await invoices()).toEqual([]); expect(texts()).toEqual([]); expect(emails()).toEqual([]); expect(Stripe.chargeInvoiceWithSavedCard).not.toHaveBeenCalled(); };

  beforeAll(() => {
    process.env.DATA_HYGIENE_VAULT_KEY = 'synthetic-visit-summary-test-key';
    process.env.GATE_LINKED_JOBS_ONE_INVOICE = 'true';
    process.env.SERVICE_REPORT_EMAIL_DELIVERY_ENABLED = 'true';
    mockPg = knex({ client: 'pg', connection, pool: { min: 0, max: 8 } });
    ({ sendCustomerMessage } = require('../services/messaging/send-customer-message'));
    ({ sendTemplate } = require('../services/email-template-library'));
    Stripe = require('../services/stripe');
    ({ releaseDueGroups } = require('../services/linked-day-release'));
  });
  afterAll(async () => { process.env = env; if (mockPg) await mockPg.destroy(); });
  beforeEach(async () => {
    await startOfOneDay();
    jest.clearAllMocks();
    sendCustomerMessage.mockImplementation(async () => ({ sent: true, channel: 'sms', sid: `SM${randomUUID().replace(/-/g, '').slice(0, 32)}` }));
    sendTemplate.mockImplementation(async () => ({ sent: true }));
    Stripe.chargeInvoiceWithSavedCard.mockImplementation(charged);
    await seed();
  });
  afterEach(cleanup);

  test('each close is saved and quiet; the last one sends one invoice by home, one text, one email and the list', async () => {
    const first = await close(0, 'first-key');
    expect(first).toMatchObject({ status: 200, body: { linkedHold: true, completionSmsStatus: 'waiting_linked_jobs', invoiceId: null, serviceRecordId: expect.any(String) } });
    await close(1); await sweep(); await nothingWentOut();
    // A second tap on a held job answers and starts nothing.
    expect(await close(0, 'another-key')).toMatchObject({ status: 200, body: { linkedHold: true } });
    await expect(require('../services/invoice').create({ customerId: f.customerId, scheduledServiceId: f.jobs[0], lineItems: [{ description: 'x', quantity: 1, unit_price: 1 }] })).rejects.toThrow(/waits for one invoice/);
    await nothingWentOut();
    await close(2); await sweep();
    const [bill, ...more] = await invoices();
    expect(more).toEqual([]);
    expect(Number(bill.subtotal)).toBe(200.5);
    // Every later notice says how many services it bills; the service it is booked under stays the first job's.
    expect(bill.title).toBe('3 services');
    expect(bill.service_type).toBe((await mockPg('scheduled_services').where({ id: bill.scheduled_service_id }).first()).service_type);
    expect(require('../services/invoice').chooseInvoiceSmsTemplate(bill, { first_name: 'Fixture' }, { payUrl: 'x' }).vars.service_type).toBe('3 services');
    expect((await require('../services/billing-email-details').invoiceServiceDetails(bill)).label).toBe('3 services');
    expect(bill.line_items.map((line) => [Number(line.amount), line.property_address.address_line1])).toEqual([[100, '12 Test Palm Ave'], [60.5, '48 Test Shell St'], [40, '12 Test Palm Ave']]);
    expect(texts()).toHaveLength(1);
    expect(texts()[0].body).toMatch(/^Hi Fixture, your 3 Waves services today are done\.\n\nReports: \S+\nInvoice: \S+$/);
    expect(emails()).toEqual([expect.objectContaining({ to: `${f.customerId}@example.invalid`, payload: expect.objectContaining({ job_count: '3', day: 'today', reports_url: expect.stringMatching(/\/visit\/[a-f0-9]{64}$/) }) })]);
    expect(await mockPg('visit_billing_dispositions').whereIn('scheduled_service_id', f.jobs).pluck('invoice_id')).toEqual([bill.id, bill.id]);
    expect(await listOf()).toMatchObject({ serviceDate: today, services: [{ address: '12 Test Palm Ave' }, { address: '48 Test Shell St' }, { address: '12 Test Palm Ave' }], invoice: { total: Number(bill.total), url: `/pay/${bill.token}` } });
    // The same notice in the app opens the list too, not one job's report.
    const { resolvePushDestination } = require('../services/messaging/push-channel-routing')._test;
    expect(await resolvePushDestination({ link: '/' }, 'service_complete_with_invoice', { customerId: f.customerId, appointmentId: f.jobs[0] })).toEqual({ link: new URL(emails()[0].payload.reports_url).pathname });
    // Each home's own contacts still get that home's report; the account holder does not get three more emails.
    const reports = await mockPg('service_report_deliveries').where({ customer_id: f.customerId });
    expect(reports.map((row) => row.payload.contacts_only)).toEqual([true, true, true]);
    expect((await mockPg('service_records').where({ customer_id: f.customerId })).map((r) => r.structured_notes.completionSmsStatus).sort()).toEqual(['sent', 'skipped_recap_sms_already_sent', 'skipped_recap_sms_already_sent']);
    expect(await states()).toEqual(['sent', 'sent', 'sent']);
    expect(await mockPg('service_completion_attempts').whereIn('service_id', f.jobs).pluck('status')).toEqual(['succeeded', 'succeeded', 'succeeded']);
    // Again and again: nothing more.
    await mockPg('linked_day_groups').where({ customer_id: f.customerId }).update({ next_check_at: new Date() });
    await sweep(); await close(0, 'first-key');
    expect([(await invoices()).length, texts().length, emails().length]).toEqual([1, 1, 1]);
  });

  test('Auto Pay: one charge for the whole invoice, one paid text', async () => {
    await autopay();
    await Promise.all([close(0), close(1), close(2)]);
    await sweep(); await sweep();
    const [bill, ...more] = await invoices();
    expect(more).toEqual([]);
    expect(Stripe.chargeInvoiceWithSavedCard.mock.calls.map(([id]) => id)).toEqual([bill.id]);
    expect(texts()).toHaveLength(1);
    expect(texts()[0].body).toMatch(/^Hi Fixture, your 3 Waves services today are done and paid: \$[\d.,]+\. Thank you!\n\nReports: \S+\nReceipt: \S+$/);
  });

  test('a declined card still sends the reports, with one pay link in all', async () => {
    await autopay();
    Stripe.chargeInvoiceWithSavedCard.mockImplementation(async () => { throw Object.assign(new Error('Synthetic decline'), { wavesCardDecline: { attemptedAmount: 200.5, cardBrand: 'visa', cardLast4: '4242' } }); });
    await close(0); await close(1); await close(2); await sweep();
    expect(await invoices()).toHaveLength(1);
    expect(texts()).toHaveLength(1);
    expect(texts()[0].body).toContain('your 3 Waves services today are done.');
    expect(texts()[0].body).not.toContain('Invoice:');
    const notices = sendCustomerMessage.mock.calls.map(([input]) => input).filter((input) => input.purpose === 'payment_failure');
    expect(notices.map((input) => input.body)).toEqual([expect.stringMatching(/Your payment for 3 Waves services .*pay here: \S+/s)]);
  });

  test('cut short after the invoice is made, then again after the text: same invoice, one charge, one text', async () => {
    await autopay();
    await close(0); await close(1); await close(2);
    const key = process.env.DATA_HYGIENE_VAULT_KEY;
    delete process.env.DATA_HYGIENE_VAULT_KEY; // the step after the invoice cannot run
    await sweep();
    process.env.DATA_HYGIENE_VAULT_KEY = key;
    expect([(await invoices()).length, texts().length, await states()]).toEqual([1, 0, ['billed', 'billed', 'billed']]);
    expect(Stripe.chargeInvoiceWithSavedCard).not.toHaveBeenCalled();
    sendTemplate.mockImplementationOnce(async () => { throw new Error('Synthetic email outage'); });
    await sweep();
    expect(await states()).toEqual(['billed', 'billed', 'billed']);
    await sweep();
    expect(await states()).toEqual(['sent', 'sent', 'sent']);
    expect([(await invoices()).length, texts().length, Stripe.chargeInvoiceWithSavedCard.mock.calls.length]).toEqual([1, 1, 1]);
  });

  test('a close-out cut short right after the job was held finishes quietly, then waits', async () => {
    await close(0);
    await mockPg('linked_day_jobs').where({ scheduled_service_id: f.jobs[0] }).update({ closed_at: null });
    await sweep();
    expect(await mockPg('linked_day_jobs').where({ scheduled_service_id: f.jobs[0] }).first()).toMatchObject({ state: 'held', closed_at: expect.any(Date) });
    await nothingWentOut();
  });

  test.each([['cancelled', { status: 'cancelled' }], ['moved to another day', { scheduled_date: 'tomorrow' }], ['a no-show', { status: 'no_show' }]])(
    'the last open job is %s: the finished ones go out', async (_what, change) => {
      await close(0); await close(1); await sweep(); await nothingWentOut();
      await mockPg('scheduled_services').where({ id: f.jobs[2] }).update(change.scheduled_date ? { scheduled_date: etDateString(addETDays(new Date(), 1)) } : change);
      await sweep();
      expect((await invoices()).map((bill) => Number(bill.subtotal))).toEqual([160.5]);
      expect(texts().map((input) => input.body.slice(0, 40))).toEqual(['Hi Fixture, your 2 Waves services today ']);
    },
  );

  test('one job left: it goes out as an ordinary close does', async () => {
    await close(0); await sweep(); await nothingWentOut();
    await mockPg('scheduled_services').whereIn('id', f.jobs.slice(1)).update({ status: 'cancelled' });
    await sweep();
    expect((await invoices()).map((bill) => Number(bill.subtotal))).toEqual([100]);
    expect(texts()).toHaveLength(1);
    expect(texts()[0].body).not.toContain('Waves services');
    expect(emails()).toEqual([]);
  });

  test('a finished job the office unlinks goes out alone; the others still go together', async () => {
    await close(1); await sweep(); await nothingWentOut();
    await mockPg('linked_day_choices').insert({ scheduled_service_id: f.jobs[1], service_date: today, linked: false }).onConflict('scheduled_service_id').merge();
    await sweep();
    expect((await invoices()).map((bill) => Number(bill.subtotal))).toEqual([60.5]);
    await close(0); await close(2); await sweep();
    expect((await invoices()).map((bill) => Number(bill.subtotal))).toEqual([60.5, 140]);
    expect(texts()).toHaveLength(2);
  });

  test('a prepaid job shares the text and the list and adds nothing to the invoice', async () => {
    await mockPg('scheduled_services').where({ id: f.jobs[0] }).update({ prepaid_amount: 100, prepaid_method: 'cash' });
    await close(0); await close(1); await close(2); await sweep();
    expect((await invoices()).map((bill) => Number(bill.subtotal))).toEqual([100.5]);
    expect(texts()).toHaveLength(1);
    expect(texts()[0].body).toContain('your 3 Waves services');
    expect((await listOf()).services).toHaveLength(3);
  });

  test('a job priced at its close and edited while it waited is not on the shared invoice', async () => {
    const review = (i, amountCents) => mockPg('service_records').where({ scheduled_service_id: f.jobs[i] }).update({
      structured_notes: mockPg.raw("coalesce(structured_notes::jsonb, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ completionPricing: { amountCents } })]),
    });
    await close(0); await close(1); await close(2);
    await review(0, 10000); await review(1, 5000); // the first still costs what was reviewed
    await sweep();
    expect((await invoices()).map((bill) => Number(bill.subtotal))).toContain(140);
    expect((await listOf()).services).toHaveLength(2);
  });

  test('a job the office made free while it waited is billed by nobody: alone, on a shared bill, or when all are free', async () => {
    const free = (i) => mockPg('visit_billing_dispositions').insert({ scheduled_service_id: f.jobs[i], disposition: 'intentionally_free', reason: 'Fixture' });
    await autopay();
    await close(0); await close(1); await free(0); await free(1);
    await mockPg('scheduled_services').where({ id: f.jobs[2] }).update({ status: 'cancelled' });
    await sweep();
    expect(await invoices()).toEqual([]);
    expect(Stripe.chargeInvoiceWithSavedCard).not.toHaveBeenCalled();
    expect(texts()).toHaveLength(1);
    expect(texts()[0].body).toMatch(/^Hi Fixture, your 2 Waves services today are done\.\n\nReports: \S+$/);
    expect(await states()).toEqual(['sent', 'sent']);
  });

  test('one job left and made free while it waited: its report goes out with no bill', async () => {
    await close(0);
    await mockPg('visit_billing_dispositions').insert({ scheduled_service_id: f.jobs[0], disposition: 'intentionally_free', reason: 'Fixture' });
    await mockPg('scheduled_services').whereIn('id', f.jobs.slice(1)).update({ status: 'cancelled' });
    await sweep();
    expect(await invoices()).toEqual([]);
    expect(texts()).toHaveLength(1);
  });

  test.each([['paid ahead', { prepaid_amount: 60.5, prepaid_method: 'cash' }], ['reopened', { status: 'confirmed' }], ['billed to someone else', 'payer'], ['given a lower price', { estimated_price: 10 }]])(
    'a job is %s between the invoice and the charge: nobody is charged and nothing is sent', async (_what, change) => {
      await autopay();
      await close(0); await close(1); await close(2);
      const key = process.env.DATA_HYGIENE_VAULT_KEY;
      delete process.env.DATA_HYGIENE_VAULT_KEY;
      await sweep();
      process.env.DATA_HYGIENE_VAULT_KEY = key;
      const [bill] = await invoices();
      const { ridersTotal } = require('../services/linked-day-jobs');
      const payer = change === 'payer' ? (await mockPg('payers').insert({ display_name: 'Fixture Payer' }).returning('id'))[0].id : null;
      expect(await ridersTotal(mockPg, bill)).toBe(100.5);
      await mockPg('scheduled_services').where({ id: f.jobs[1] }).update(payer ? { payer_id: payer } : change);
      // Who pays, and today's price, are asked under the locks (assertSharedBill), not by the cap.
      expect(await ridersTotal(mockPg, bill)).toBe(payer || change.estimated_price ? 100.5 : 0);
      await sweep();
      expect(Stripe.chargeInvoiceWithSavedCard).not.toHaveBeenCalled();
      expect([texts(), emails()]).toEqual([[], []]);
      expect(await group()).toMatchObject({ status: 'releasing', last_error: expect.stringContaining('was changed after') });
      if (payer) { await mockPg('scheduled_services').where({ id: f.jobs[1] }).update({ payer_id: null }); await mockPg('payers').where({ id: payer }).del(); }
    },
  );

  // The invoice is made and nothing after it could run: the day waits between the bill and the charge.
  async function billedNotCharged() {
    await autopay();
    await close(0); await close(1); await close(2);
    const key = process.env.DATA_HYGIENE_VAULT_KEY;
    delete process.env.DATA_HYGIENE_VAULT_KEY;
    await sweep();
    process.env.DATA_HYGIENE_VAULT_KEY = key;
    return (await invoices())[0];
  }

  test('inside its own transaction, neither a credit nor a saved-card charge takes money for a job that changed', async () => {
    const bill = await billedNotCharged();
    await mockPg('scheduled_services').where({ id: f.jobs[2] }).update({ status: 'confirmed' });
    const { assertSharedBill } = require('../services/linked-day-jobs');
    await expect(mockPg.transaction((trx) => assertSharedBill(trx, bill))).rejects.toMatchObject({ code: 'shared_bill_changed' });
    await mockPg('customers').where({ id: f.customerId }).update({ account_credits: 500, auto_apply_account_credit: true });
    const { applyAccountCreditToInvoice } = require('../services/customer-credit');
    const ask = { invoiceId: bill.id, requireSelfPayScheduledServiceId: f.jobs[0], maxAuthorizedSubtotal: 500 };
    // Asked for with or without the visit named: a per-application close-out does not name it.
    expect(await applyAccountCreditToInvoice(ask)).toMatchObject({ applied: 0 });
    expect(await applyAccountCreditToInvoice({ invoiceId: bill.id })).toMatchObject({ applied: 0, skipped: 'uncollectible' });
    // A payer set on the account reaches every job that has none of its own.
    await mockPg('scheduled_services').where({ id: f.jobs[2] }).update({ status: 'completed' });
    await mockPg('scheduled_services').where({ id: f.jobs[0] }).update({ self_pay_override: true });
    const [payer] = await mockPg('payers').insert({ display_name: 'Fixture Payer' }).returning('id');
    await mockPg('customers').where({ id: f.customerId }).update({ payer_id: payer.id });
    await expect(mockPg.transaction((trx) => assertSharedBill(trx, bill))).rejects.toMatchObject({ code: 'shared_bill_changed' });
    await mockPg('customers').where({ id: f.customerId }).update({ payer_id: null });
    await mockPg('payers').where({ id: payer.id }).del();
    expect((await applyAccountCreditToInvoice(ask)).applied).toBeGreaterThan(0);
    const charge = jest.requireActual('../services/stripe').chargeInvoiceWithSavedCard.toString();
    const at = (text) => charge.indexOf(text);
    // On every automatic charge, whether or not the caller named a visit.
    expect(at('assertSharedBill(trx, lockedInvoice)')).toBeGreaterThan(at('!customerInitiated && !operatorOverride'));
    expect(at('assertSharedBill(trx, lockedInvoice)')).toBeLessThan(at('requireSelfPayScheduledServiceId != null'));
    expect(at('assertSharedBill(trx, lockedInvoice)')).toBeLessThan(at('paymentIntents.create'));
    await mockPg('customer_credits').where({ customer_id: f.customerId }).del().catch(() => {});
  });

  test('the office voids the shared invoice before it is sent: the jobs are billed again as they are now, once', async () => {
    const bill = await billedNotCharged();
    const { assertScheduledInvoiceNotBilledElsewhere: check } = require('../services/scheduled-invoice-mint');
    await expect(check(mockPg, f.jobs[0])).rejects.toThrow(/waits for one invoice/);
    await mockPg('invoices').where({ id: bill.id }).update({ status: 'void' });
    // The first job is free now, so another one's close-out makes the charge.
    await mockPg('visit_billing_dispositions').insert({ scheduled_service_id: f.jobs[0], disposition: 'intentionally_free', reason: 'Fixture' });
    await sweep(); await sweep();
    expect((await invoices()).map((one) => [one.status, Number(one.subtotal)])).toEqual([['void', 200.5], ['paid', 100.5]]);
    expect(Stripe.chargeInvoiceWithSavedCard).toHaveBeenCalledTimes(1);
    expect(texts()).toHaveLength(1);
    expect(texts()[0].body).toContain('your 3 Waves services');
  });

  test('a job put back to open after the invoice was made: once that is voided, only the finished jobs are billed', async () => {
    const bill = await billedNotCharged();
    await mockPg('scheduled_services').where({ id: f.jobs[2] }).update({ status: 'confirmed' });
    await mockPg('invoices').where({ id: bill.id }).update({ status: 'void' });
    await sweep(); await sweep();
    expect((await invoices()).map((one) => [one.status, Number(one.subtotal)])).toEqual([['void', 200.5], ['paid', 160.5]]);
    expect(await mockPg('linked_day_jobs').where({ scheduled_service_id: f.jobs[2] }).first()).toBeUndefined();
    expect(texts().map((input) => input.body)).toEqual([expect.stringContaining('your 2 Waves services')]);
  });

  test('photos are stored with the record before the job is held; one that fails is tried again and never stops the close', async () => {
    const { uploadServicePhotoDataUrls: upload } = require('../services/service-photos');
    const completionPhotos = [{ data: 'data:image/jpeg;base64,/9j/', name: 'fixture.jpg' }];
    const answer = (failed) => ({ uploaded: 1 - failed, uniqueUploaded: 1 - failed, failed, photos: [] });
    upload.mockReset().mockResolvedValue(answer(0));
    expect(await close(0, randomUUID(), { completionPhotos })).toMatchObject({ status: 200, body: { linkedHold: true } });
    expect(upload.mock.calls.map(([input]) => Boolean(input.knex))).toEqual([true]);
    upload.mockReset().mockResolvedValue(answer(1));
    expect(await close(1, randomUUID(), { completionPhotos })).toMatchObject({ status: 200, body: { linkedHold: true } });
    expect(upload.mock.calls.map(([input]) => Boolean(input.knex))).toEqual([true, false]);
  });

  test('a deposit or a card request on another job of the bill: nothing is taken for it automatically', async () => {
    const bill = await billedNotCharged();
    const { assertSharedBill, ridersTotal } = require('../services/linked-day-jobs');
    const asked = () => mockPg.transaction((trx) => assertSharedBill(trx, bill));
    await expect(asked()).resolves.toBeUndefined();
    const [estimate] = await mockPg('estimates').insert({ customer_id: f.customerId, status: 'accepted' }).returning('id');
    await mockPg('scheduled_services').where({ id: f.jobs[1] }).update({ source_estimate_id: estimate.id });
    const [deposit] = await mockPg('estimate_deposits').insert({ estimate_id: estimate.id, amount: 25, status: 'received', stripe_payment_intent_id: `pi_fixture_${randomUUID()}` }).returning('id');
    await expect(asked()).rejects.toMatchObject({ code: 'DEPOSIT_RECONCILIATION_REQUIRED' });
    await mockPg('estimate_deposits').where({ id: deposit.id }).del();
    await expect(asked()).resolves.toBeUndefined();
    const [request] = await mockPg('appointment_card_requests').insert({ scheduled_service_id: f.jobs[1], customer_id: f.customerId, status: 'pending', token: randomUUID() }).returning('id');
    expect([await ridersTotal(mockPg, bill, { noCardRequest: true }), await ridersTotal(mockPg, bill)]).toEqual([0, 100.5]);
    await expect(asked()).rejects.toMatchObject({ code: 'shared_bill_changed' });
    await mockPg('appointment_card_requests').where({ id: request.id }).del();
    await mockPg('scheduled_services').where({ id: f.jobs[1] }).update({ source_estimate_id: null });
    await mockPg('estimates').where({ id: estimate.id }).del();
  });

  test('a customer with no text: the draft invoice is brought to the office, once', async () => {
    const raised = () => mockPg('notifications').whereRaw("metadata->>'dedupeKey' like 'linked-jobs-unsent:%'").whereRaw("metadata->'subject'->>'id' = ?", [f.customerId]);
    for (const i of [0, 1, 2]) await close(i, randomUUID(), { sendCompletionSms: undefined });
    await sweep(); await sweep();
    expect((await invoices()).map((bill) => bill.status)).toEqual(['draft']);
    expect((await group()).status).toBe('sent');
    expect((await raised()).map((row) => [row.title, row.link])).toEqual([[expect.stringContaining('Send Fixture Linked the same-day invoice'), `/admin/invoices?invoice=${(await invoices())[0].id}`]]);
    const { closeSentInvoices } = require('../services/linked-day-alerts');
    await closeSentInvoices();
    expect((await raised())[0].metadata.autoCleared).toBeUndefined();
    await invoices().update({ status: 'sending' }); // a send in progress, which may still fail
    await closeSentInvoices();
    expect((await raised())[0].metadata.autoCleared).toBeUndefined();
    await invoices().update({ status: 'sent' });
    await closeSentInvoices();
    expect((await raised())[0].metadata.autoCleared).toBe(true);
    await raised().del();
  });

  test('the same for a job that went out on its own', async () => {
    const raised = () => mockPg('notifications').whereRaw("metadata->>'dedupeKey' like 'linked-jobs-unsent:%'").whereRaw("metadata->'subject'->>'id' = ?", [f.customerId]);
    await close(0, randomUUID(), { sendCompletionSms: undefined });
    await mockPg('scheduled_services').whereIn('id', f.jobs.slice(1)).update({ status: 'cancelled' });
    await sweep();
    expect((await invoices()).map((bill) => bill.status)).toEqual(['draft']);
    expect(await raised()).toHaveLength(1);
    await raised().del();
  });

  test('a job whose close-out is still running holds the others back', async () => {
    await close(0); await close(1); await close(2);
    // It commits its hold after the sweep looked for unfinished ones and before the sweep takes the day's lock.
    const LinkedDayJobs = require('../services/linked-day-jobs');
    const { lockDay } = LinkedDayJobs;
    const closedAt = (at) => mockPg('linked_day_jobs').where({ scheduled_service_id: f.jobs[2] }).update({ closed_at: at });
    jest.spyOn(LinkedDayJobs, 'lockDay').mockImplementationOnce(async (...args) => { await closedAt(null); return lockDay(...args); });
    await sweep(); await nothingWentOut();
    expect(await group()).toMatchObject({ status: 'open', tries: 0 });
    await closedAt(new Date());
    await sweep();
    expect(texts()).toHaveLength(1);
  });

  test('an email that is refused is tried again, and its error never keeps the address', async () => {
    await close(0); await close(1); await close(2);
    sendTemplate.mockRejectedValueOnce(Object.assign(new Error(`rejected ${f.customerId}@example.invalid`), { code: 'PROVIDER' }));
    await sweep();
    expect((await group()).last_error).toBe('The reports email was not accepted (PROVIDER)');
    await sweep();
    expect((await group()).status).toBe('sent');
    expect(texts()).toHaveLength(1);
  });

  test('a second tap with other details is refused, not answered as saved', async () => {
    const key = randomUUID();
    await close(0, key);
    expect(await close(0, key)).toMatchObject({ status: 200, body: { linkedHold: true } });
    expect(await close(0, key, { customerRecap: 'Another recap.' })).toMatchObject({ status: 409, body: { code: 'completion_resume_payload_mismatch' } });
  });

  test('a Tree & Shrub job with photos is scored once, when it is closed, and goes out with the others', async () => {
    const { scoreAndStoreTreeShrubAssessment: score } = require('../services/tree-shrub-assessment');
    score.mockClear();
    require('../services/service-photos').uploadServicePhotoDataUrls.mockReset().mockResolvedValue({ uploaded: 2, uniqueUploaded: 2, failed: 0,
      photos: [0, 1].map((i) => ({ id: randomUUID(), s3_key: `fixture/${i}.jpg`, sort_order: i })) });
    await mockPg('scheduled_services').where({ id: f.jobs[1] }).update({ service_type: 'Tree & Shrub Care' });
    const photo = (name) => ({ data: `data:image/jpeg;base64,${Buffer.from(name).toString('base64')}`, name });
    await close(0); await close(1, randomUUID(), { completionPhotos: [photo('one'), photo('two')] }); await close(2);
    expect(score).toHaveBeenCalledTimes(1);
    const { id: recordId } = await mockPg('service_records').where({ scheduled_service_id: f.jobs[1] }).first('id');
    await mockPg('service_photos').insert([0, 1].map((i) => ({ service_record_id: recordId, photo_type: 'after', s3_key: `fixture/${i}.jpg`, sort_order: i })));
    await sweep();
    expect(await group()).toMatchObject({ status: 'sent', last_error: null });
    expect(score).toHaveBeenCalledTimes(1);
  });

  test('a first-visit referral reward is looked at for every job, once they go out', async () => {
    const { creditReferralOnFirstService: credit } = require('../services/referral-engine');
    credit.mockClear();
    await close(0); await close(1); await close(2);
    expect(credit).not.toHaveBeenCalled();
    await sweep();
    expect(credit.mock.calls.map(([input]) => input.serviceId).sort()).toEqual([...f.jobs].sort());
  });

  test('the list never shows a visit or a report that is no longer this customer\'s', async () => {
    await close(0); await close(1); await close(2); await sweep();
    expect((await listOf()).services).toHaveLength(3);
    const other = randomUUID();
    await mockPg('customers').insert({ id: other, first_name: 'Other', last_name: 'Fixture', phone: '+13055550000' });
    await mockPg('scheduled_services').where({ id: f.jobs[1] }).update({ customer_id: other, property_id: null });
    expect((await listOf()).services).toHaveLength(2);
    await mockPg('scheduled_services').where({ id: f.jobs[1] }).update({ customer_id: f.customerId });
    await mockPg('service_records').where({ scheduled_service_id: f.jobs[1] }).update({ customer_id: other });
    expect((await listOf()).services).toHaveLength(2);
    await mockPg('service_records').where({ scheduled_service_id: f.jobs[1] }).update({ customer_id: f.customerId });
    await mockPg('customers').where({ id: other }).del();
  });

  test('a held job put back to open is let go: nothing of it is sent and its close-out is over', async () => {
    await close(0); await close(1);
    await mockPg('scheduled_services').where({ id: f.jobs[0] }).update({ status: 'confirmed' });
    await sweep();
    expect(await mockPg('linked_day_jobs').where({ group_id: (await group()).id }).pluck('scheduled_service_id')).toEqual([f.jobs[1]]);
    expect(await mockPg('service_completion_attempts').where({ service_id: f.jobs[0] }).pluck('status')).toEqual(['succeeded']);
    await nothingWentOut();
  });

  test('a job the customer declined goes out by itself and is not counted as done', async () => {
    await close(1, randomUUID(), { visitOutcome: 'customer_declined' });
    expect(await mockPg('linked_day_jobs').where({ scheduled_service_id: f.jobs[1] }).first()).toBeUndefined();
    sendCustomerMessage.mockClear();
    await close(0); await close(2); await sweep();
    expect(texts().map((input) => input.body)).toEqual([expect.stringContaining('your 2 Waves services')]);
    expect((await invoices()).map((one) => Number(one.subtotal))).toEqual([140]);
  });

  test("when a home's own contacts got the first job's report text, they get the other homes' own reports too, never the list; a missing report link stops every message", async () => {
    const reports = require('../routes/reports-public');
    const contacts = jest.spyOn(require('../services/contact-report-text'), 'notifyContactsReportReady').mockResolvedValue(1);
    await close(0); await close(1); await close(2);
    const { id: second } = await mockPg('service_records').where({ scheduled_service_id: f.jobs[1] }).first('id');
    await mockPg('service_records').where({ id: second }).update({ report_view_token: null });
    const { ensureReportToken } = reports;
    const link = jest.spyOn(reports, 'ensureReportToken').mockImplementation(async (id) => (id === second ? null : ensureReportToken(id)));
    await sweep();
    expect([texts(), emails(), contacts.mock.calls]).toEqual([[], [], []]);
    link.mockRestore();
    const records = await mockPg('service_records').where({ customer_id: f.customerId }).select('id', 'scheduled_service_id');
    const recordOf = (i) => records.find((row) => row.scheduled_service_id === f.jobs[i]).id;
    const at = new Date(Date.now() + 3600000);
    await mockPg('sms_log').insert({ customer_id: f.customerId, direction: 'outbound', from_phone: '+13055550100', to_phone: '+13055550199', message_body: 'x', status: 'scheduled',
      scheduled_for: at, message_type: 'contact_report_ready', metadata: JSON.stringify({ contact_report_source: `record:${recordOf(0)}` }) });
    await sweep();
    expect(texts()).toHaveLength(1);
    const own = contacts.mock.calls.map(([input]) => input).filter((input) => input.sourceKey !== `record:${recordOf(0)}`);
    expect(own.map((input) => [input.sourceKey, input.scheduledServiceId, new Date(input.notBefore).getTime()]).sort()).toEqual([1, 2].map((i) => [`record:${recordOf(i)}`, f.jobs[i], at.getTime()]).sort());
    expect(own.every((input) => /\/report\/[a-f0-9]{32}$/.test(input.reportUrl))).toBe(true);
    contacts.mockRestore();
  });

  test('a billing dispute: the reports page shows no unpaid bill until it ends', async () => {
    await close(0); await close(1); await close(2); await sweep();
    expect((await listOf()).invoice).toBeTruthy();
    const [flag] = await mockPg('collections_flags').insert({ customer_id: f.customerId, flag: 'collection_hold', reason: 'Fixture dispute' }).returning('id');
    expect((await listOf()).invoice).toBeUndefined();
    expect((await listOf()).services).toHaveLength(3);
    await mockPg('collections_flags').where({ id: flag.id }).del();
    await mockPg('invoices').where({ customer_id: f.customerId }).update({ status: 'scheduled' });
    expect((await listOf()).invoice).toBeUndefined();
  });

  test('no text nobody asked for, no report email while report emails are off, and the group still ends', async () => {
    process.env.SERVICE_REPORT_EMAIL_DELIVERY_ENABLED = 'false';
    try {
      for (const i of [0, 1, 2]) await close(i, randomUUID(), { sendCompletionSms: undefined });
      await sweep();
      expect(await invoices()).toHaveLength(1);
      expect([texts(), emails()]).toEqual([[], []]);
      expect((await group()).status).toBe('sent');
    } finally { process.env.SERVICE_REPORT_EMAIL_DELIVERY_ENABLED = 'true'; }
  });

  test('one finished job left after its day ended waits for the office too', async () => {
    await close(0);
    const yesterday = etDateString(addETDays(new Date(), -1));
    await mockPg('linked_day_groups').where({ customer_id: f.customerId }).update({ service_date: yesterday });
    await mockPg('scheduled_services').whereIn('id', f.jobs).update({ scheduled_date: yesterday });
    await mockPg('scheduled_services').whereIn('id', f.jobs.slice(1)).update({ status: 'cancelled' });
    await sweep(); await nothingWentOut();
    const { stamp, send, jobs } = await boxNow();
    expect([send.jobs.length, send.left, send.total, jobs.map((j) => j.canChange)]).toEqual([1, [], 100, [false]]);
    await require(SERVICE).requestSend(office, f.jobs[0], { stamp });
    await sweep();
    expect((await invoices()).map((bill) => Number(bill.subtotal))).toEqual([100]);
    await alerts().del();
  });

  test('nothing goes out by the clock: after the day, only the office sends; the job still open bills later by itself', async () => {
    await close(0); await close(1);
    await mockPg('linked_day_groups').where({ customer_id: f.customerId }).update({ service_date: '2026-01-02' });
    await mockPg('scheduled_services').whereIn('id', f.jobs).update({ scheduled_date: '2026-01-02' });
    await sweep(); await sweep();
    await mockPg('scheduled_services').where({ id: f.jobs[2] }).update({ status: 'cancelled' });
    await mockPg('linked_day_groups').where({ customer_id: f.customerId }).update({ next_check_at: new Date() });
    await sweep();
    await nothingWentOut();
    expect((await group()).next_check_at).toBeNull();
    await mockPg('scheduled_services').where({ id: f.jobs[2] }).update({ status: 'confirmed' });
    await require(SERVICE).requestSend(office, f.jobs[0], { stamp: (await boxNow()).stamp });
    await sweep();
    expect((await invoices()).map((bill) => Number(bill.subtotal))).toEqual([160.5]);
    expect(texts()[0].body).toContain('your 2 Waves services on Friday, January 2 are done.');
  });

  const SERVICE = '../services/linked-day-jobs';
  const office = { techRole: 'admin' };
  const boxNow = async (who = office) => (await require(SERVICE).readBox(who, f.jobs[0])).box;
  const alerts = () => mockPg('notifications').where({ recipient_type: 'admin' }).whereRaw("metadata->>'dedupeKey' like 'linked-jobs-%'").whereRaw("metadata::text like ?", [`%${f.customerId}%`]);

  test("the office's Send: the finished jobs go out now, the open one bills later by itself, and a second tap sends nothing more", async () => {
    expect((await boxNow()).send).toBeNull();
    await close(0); await close(1); await sweep(); await nothingWentOut();
    const { stamp, send } = await boxNow();
    expect(send).toEqual({ jobs: ['12 Test Palm Ave', '48 Test Shell St'], left: ['12 Test Palm Ave'], invoices: 1, total: 160.5, to: 'Fixture Linked', autopay: false, drafts: 0 });
    expect((await boxNow({ techRole: 'technician', technicianId: f.techId })).send).toBeUndefined();
    await expect(require(SERVICE).requestSend(office, f.jobs[0], { stamp: `${stamp}x` })).rejects.toMatchObject({ status: 409 });
    expect((await require(SERVICE).requestSend(office, f.jobs[0], { stamp })).box).toMatchObject({ send: null });
    await expect(require(SERVICE).requestSend(office, f.jobs[0], { stamp })).rejects.toMatchObject({ status: 409 });
    await releaseDueGroups();
    expect((await invoices()).map((bill) => Number(bill.subtotal))).toEqual([160.5]);
    expect(texts()).toHaveLength(1);
    await close(2); await sweep();
    expect((await invoices()).map((bill) => Number(bill.subtotal))).toEqual([160.5, 40]);
    expect(texts()).toHaveLength(2);
  });

  test('the morning after, the office is told once, also with the gate off; Send still works and closes the alert', async () => {
    await close(0); await close(1); await sweep();
    const yesterday = etDateString(addETDays(new Date(), -1));
    await mockPg('linked_day_groups').where({ customer_id: f.customerId }).update({ service_date: yesterday });
    await mockPg('linked_day_choices').whereIn('scheduled_service_id', f.jobs).update({ service_date: yesterday });
    await mockPg('scheduled_services').whereIn('id', f.jobs).update({ scheduled_date: yesterday });
    process.env.GATE_LINKED_JOBS_ONE_INVOICE = 'false';
    const clock = jest.spyOn(Date, 'now');
    try {
      const { remindOffice } = require('../services/linked-day-alerts');
      const row = { ...(await group()), day: yesterday };
      clock.mockReturnValue(new Date(`${today}T05:30:00Z`).getTime()); // before 7 AM in Florida
      expect(await remindOffice(row)).toEqual(require('../utils/datetime-et').parseETDateTime(`${today}T07:00`));
      expect(await alerts()).toEqual([]);
      clock.mockReturnValue(new Date(`${today}T18:00:00Z`).getTime());
      expect(await remindOffice(row)).toBeNull();
      expect(await remindOffice(row)).toBeNull();
      clock.mockRestore();
      expect((await alerts()).map((a) => [a.title, a.link])).toEqual([['Billing — Send 2 finished jobs to Fixture Linked', expect.stringContaining(`date=${yesterday}&appointment=${f.jobs[0]}`)]]);
      await nothingWentOut();
      const { stamp } = await boxNow();
      await require(SERVICE).requestSend(office, f.jobs[0], { stamp });
      await sweep();
      expect(await invoices()).toHaveLength(1);
      expect((await alerts())[0].metadata.autoCleared).toBeTruthy();
    } finally {
      clock.mockRestore();
      process.env.GATE_LINKED_JOBS_ONE_INVOICE = 'true';
      await alerts().del();
    }
  });

  test('three failed tries tell the office once', async () => {
    await close(0); await close(1); await close(2);
    const key = process.env.DATA_HYGIENE_VAULT_KEY;
    delete process.env.DATA_HYGIENE_VAULT_KEY;
    try {
      await sweep(); await sweep();
      expect(await alerts()).toEqual([]);
      await sweep(); await sweep();
      expect((await alerts()).map((a) => a.title)).toEqual(['Billing — Check the same-day invoice for Fixture Linked']);
    } finally { process.env.DATA_HYGIENE_VAULT_KEY = key; await alerts().del(); }
  });

  test('a job alone that failed three times is never said to need its invoice voided; a day missed for long is told at once, at any hour', async () => {
    const { reportFailure, remindOffice } = require('../services/linked-day-alerts');
    await close(0);
    await mockPg('linked_day_jobs').where({ scheduled_service_id: f.jobs[0] }).update({ state: 'solo' });
    const row = { ...(await group()), day: today };
    await reportFailure(row, 3);
    expect((await alerts())[0].body).toMatch(/^Not sent after 3 tries/);
    expect((await alerts())[0].body).not.toMatch(/void/i);
    await alerts().del();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(new Date(`${today}T05:30:00Z`).getTime());
    try { expect(await remindOffice({ ...row, day: etDateString(addETDays(new Date(`${today}T17:00:00Z`), -3)) })).toBeNull(); } finally { clock.mockRestore(); }
    expect(await alerts()).toHaveLength(1);
    await alerts().del();
  });

  test('three failed tries after the bill is done never say to void it', async () => {
    await close(0); await close(1); await close(2);
    sendTemplate.mockImplementation(async () => { throw new Error('Synthetic email outage'); });
    try {
      await sweep(); await sweep(); await sweep();
      expect(texts()).toHaveLength(1);
      expect((await alerts()).map((a) => a.title)).toEqual(['Billing — Check the same-day reports for Fixture Linked']);
      expect((await alerts())[0].body).not.toMatch(/void/i);
    } finally { sendTemplate.mockReset(); await alerts().del(); }
  });

  test('Send is refused when a price, Auto Pay or a job changed after its question was shown, a close-out being saved that moment included', async () => {
    await close(0); await close(1);
    const { stamp } = await boxNow();
    const refused = async (table, id, change, back) => {
      await mockPg(table).where({ id }).update(change);
      await expect(require(SERVICE).requestSend(office, f.jobs[0], { stamp })).rejects.toMatchObject({ status: 409, code: 'jobs_changed' });
      await mockPg(table).where({ id }).update(back);
    };
    await refused('scheduled_services', f.jobs[1], { estimated_price: 75 }, { estimated_price: 60.5 });
    await autopay();
    await refused('customers', f.customerId, { updated_at: new Date() }, { autopay_enabled: false });
    expect((await boxNow()).stamp).toBe(stamp);
    const { id } = await group();
    const saving = await mockPg.transaction();
    await saving('linked_day_groups').where({ id }).update({ updated_at: new Date() });
    await saving('scheduled_services').where({ id: f.jobs[2] }).update({ status: 'completed' });
    await saving('linked_day_jobs').insert({ scheduled_service_id: f.jobs[2], group_id: id, state: 'held', idempotency_key: 'k', request_hash: 'h' });
    const sent = require(SERVICE).requestSend(office, f.jobs[0], { stamp }).then(() => 'sent', (err) => err.code);
    await new Promise((done) => { setTimeout(done, 500); });
    await saving.commit();
    expect(await sent).toBe('jobs_changed');
    expect((await group()).send_requested_at).toBeNull();
  });

  test('a price edited after Send goes out only on a new yes, whether the release had begun or not', async () => {
    await close(0); await close(1);
    for (const begun of [false, true]) {
      await require(SERVICE).requestSend(office, f.jobs[0], { stamp: (await boxNow()).stamp });
      if (begun) {
        await mockPg('linked_day_jobs').whereIn('scheduled_service_id', f.jobs).update({ state: 'releasing' });
        await mockPg('linked_day_groups').where({ customer_id: f.customerId }).update({ status: 'releasing' });
      }
      await mockPg('scheduled_services').where({ id: f.jobs[1] }).update({ estimated_price: begun ? 80 : 75 });
      await sweep();
      await nothingWentOut();
      expect((await boxNow()).send.total).toBe(begun ? 180 : 175);
    }
    await require(SERVICE).requestSend(office, f.jobs[0], { stamp: (await boxNow()).stamp });
    await sweep();
    expect((await invoices()).map((bill) => Number(bill.total))).toEqual([180]);
  });

  test('the same for one finished job on its own', async () => {
    await close(0);
    await require(SERVICE).requestSend(office, f.jobs[0], { stamp: (await boxNow()).stamp });
    await mockPg('scheduled_services').where({ id: f.jobs[0] }).update({ estimated_price: 130 });
    await sweep();
    await nothingWentOut();
    expect((await boxNow()).send.total).toBe(130);
  });

  test('a job alone that failed after Send, and one without a price, need a new yes once their price is another', async () => {
    await close(0);
    await require(SERVICE).requestSend(office, f.jobs[0], { stamp: (await boxNow()).stamp });
    // Its close-out was cut short before the invoice was made.
    await mockPg('linked_day_jobs').where({ scheduled_service_id: f.jobs[0] }).update({ state: 'solo' });
    await mockPg('linked_day_groups').where({ customer_id: f.customerId }).update({ status: 'sent' });
    await mockPg('scheduled_services').where({ id: f.jobs[0] }).update({ estimated_price: 130 });
    await sweep();
    await nothingWentOut();
    expect((await boxNow()).send.total).toBe(130);
    await mockPg('scheduled_services').where({ id: f.jobs[0] }).update({ estimated_price: null });
    await require(SERVICE).requestSend(office, f.jobs[0], { stamp: (await boxNow()).stamp });
    await mockPg('scheduled_services').where({ id: f.jobs[0] }).update({ estimated_price: 140 });
    await sweep();
    await nothingWentOut();
    await require(SERVICE).requestSend(office, f.jobs[0], { stamp: (await boxNow()).stamp });
    await sweep(); await sweep();
    expect((await invoices()).map((bill) => Number(bill.total))).toEqual([140]);
  });

  test('the same when it is the only job left of the day', async () => {
    await close(0);
    await require(SERVICE).requestSend(office, f.jobs[0], { stamp: (await boxNow()).stamp });
    await mockPg('linked_day_jobs').where({ scheduled_service_id: f.jobs[0] }).update({ state: 'solo' });
    await mockPg('linked_day_groups').where({ customer_id: f.customerId }).update({ status: 'sent' });
    await mockPg('scheduled_services').whereIn('id', f.jobs.slice(1)).update({ status: 'cancelled' });
    await mockPg('scheduled_services').where({ id: f.jobs[0] }).update({ estimated_price: 130 });
    await sweep();
    await nothingWentOut();
    expect(await group()).toMatchObject({ status: 'open', send_requested_at: null });
  });

  test('Auto Pay turned on after Send charges nothing until the office says yes to that', async () => {
    await close(0); await close(1);
    await require(SERVICE).requestSend(office, f.jobs[0], { stamp: (await boxNow()).stamp });
    await autopay();
    await sweep();
    await nothingWentOut();
    expect((await boxNow()).send.autopay).toBe(true);
    await require(SERVICE).requestSend(office, f.jobs[0], { stamp: (await boxNow()).stamp });
    await sweep();
    expect(await invoices()).toHaveLength(1);
    expect(Stripe.chargeInvoiceWithSavedCard).toHaveBeenCalledTimes(1);
  });

  test('Send waits while Auto Pay cannot be read, and asks again when a setup fee came on since', async () => {
    await close(0); await close(1);
    await require(SERVICE).requestSend(office, f.jobs[0], { stamp: (await boxNow()).stamp });
    const outage = jest.spyOn(require('../services/autopay-eligibility'), 'customerOnAutopay').mockImplementation(async (_, { failClosed } = {}) => {
      if (failClosed) throw new Error('Synthetic outage');
      return false;
    });
    try { await sweep(); await nothingWentOut(); } finally { outage.mockRestore(); }
    expect((await group()).send_requested_at).not.toBeNull();
    await mockPg('scheduled_services').where({ id: f.jobs[1] }).update({ pending_setup_fee: 99 });
    await sweep();
    await nothingWentOut();
    expect((await boxNow()).send).toMatchObject({ invoices: 2, total: null });
  });

  test('a job alone that has its invoice already is not asked about again when its price is edited', async () => {
    await close(0);
    const { submission } = await mockPg('linked_day_jobs').where({ scheduled_service_id: f.jobs[0] }).first('submission');
    await require(SERVICE).requestSend(office, f.jobs[0], { stamp: (await boxNow()).stamp });
    await sweep();
    // Cut short after the invoice, before it counted as done.
    await mockPg('linked_day_jobs').where({ scheduled_service_id: f.jobs[0] }).update({ submission: JSON.stringify(submission) });
    await mockPg('linked_day_groups').where({ customer_id: f.customerId }).update({ next_check_at: new Date() });
    await mockPg('scheduled_services').where({ id: f.jobs[0] }).update({ estimated_price: 130 });
    await sweep();
    expect((await group()).send_requested_at).not.toBeNull();
    expect((await invoices()).map((bill) => Number(bill.total))).toEqual([100]);
    expect(texts()).toHaveLength(1);
  });

  test('a text asked for by a prepaid job carries the shared invoice too', async () => {
    await close(0); await close(1, randomUUID(), { sendCompletionSms: undefined });
    await mockPg('scheduled_services').where({ id: f.jobs[0] }).update({ prepaid_amount: 100, prepaid_method: 'cash' });
    expect((await boxNow()).send).toMatchObject({ invoices: 1, total: 60.5, drafts: 0 });
  });

  test('Send says when the invoice will stay a draft, and counts a job repriced since its close on its own', async () => {
    await close(0); await close(1, randomUUID(), { sendCompletionSms: undefined });
    expect((await boxNow()).send).toMatchObject({ invoices: 1, drafts: 0 });
    await mockPg('service_records').where({ scheduled_service_id: f.jobs[1] }).update({
      structured_notes: mockPg.raw("coalesce(structured_notes::jsonb, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ completionPricing: { amountCents: 5000 } })]),
    });
    // No text was asked for on the second, and it goes out at its reviewed price.
    expect((await boxNow()).send).toMatchObject({ invoices: 2, drafts: 1, total: 150 });
    await mockPg('notification_prefs').insert({ customer_id: f.customerId, sms_enabled: false }).onConflict('customer_id').merge();
    expect((await boxNow()).send).toMatchObject({ invoices: 2, drafts: 2 });
  });

  test('a draft-invoice alert that could not be saved is tried again for a job that went out on its own', async () => {
    const raised = () => mockPg('notifications').whereRaw("metadata->>'dedupeKey' like 'linked-jobs-unsent:%'").whereRaw("metadata->'subject'->>'id' = ?", [f.customerId]);
    await close(0, randomUUID(), { sendCompletionSms: undefined });
    await mockPg('scheduled_services').whereIn('id', f.jobs.slice(1)).update({ status: 'cancelled' });
    const failing = jest.spyOn(require('../services/notification-service'), 'notifyAdmin').mockRejectedValueOnce(new Error('Synthetic outage'));
    await sweep();
    failing.mockRestore();
    expect(await raised()).toHaveLength(0);
    await sweep();
    expect(await raised()).toHaveLength(1);
    expect(await invoices()).toHaveLength(1);
    await raised().del();
  });

  test('what Send promises: no invoice and no charge when nothing is owed, and Auto Pay only with a card it can use', async () => {
    await close(0); await close(1);
    expect((await boxNow()).send).toMatchObject({ invoices: 1, total: 160.5, autopay: false });
    await autopay();
    expect((await boxNow()).send).toMatchObject({ invoices: 1, autopay: true });
    await mockPg('scheduled_services').where({ id: f.jobs[0] }).update({ prepaid_amount: 100, prepaid_method: 'cash' });
    expect((await boxNow()).send).toMatchObject({ invoices: 1, total: 60.5 });
    await mockPg('visit_billing_dispositions').insert({ scheduled_service_id: f.jobs[1], disposition: 'intentionally_free', reason: 'Fixture' });
    expect((await boxNow()).send).toMatchObject({ invoices: 0, total: 0, autopay: false });
  });

  test('with the gate off the box shows only while a job waits, and nothing links any more', async () => {
    await close(0); await close(1);
    process.env.GATE_LINKED_JOBS_ONE_INVOICE = 'false';
    try {
      const box = await boxNow();
      expect(box.jobs.map((job) => job.canChange)).toEqual([false, false, false]);
      await expect(require(SERVICE).setLink(office, f.jobs[0], { jobId: f.jobs[1], linked: false, stamp: box.stamp })).rejects.toMatchObject({ status: 409 });
      await require(SERVICE).requestSend(office, f.jobs[0], { stamp: box.stamp });
      await sweep();
      expect(await invoices()).toHaveLength(1);
      expect(await boxNow()).toBeNull();
    } finally { process.env.GATE_LINKED_JOBS_ONE_INVOICE = 'true'; }
  });

  // The daily check's own total of finished work without an invoice.
  const unbilled = async () => {
    const { items } = await require('../services/morning-ops-audit-checks')._private.checkYesterdayCloseout(mockPg, new Date());
    return items.find((item) => item.key.startsWith('unbilled-completed:'))?.dollarImpact || 0;
  };

  test('a waiting job is no closeout gap and is not counted as unbilled, until it is overdue', async () => {
    const before = await unbilled();
    await close(0);
    const status = await require('../services/closeout-status').getCloseoutStatus(f.jobs[0]);
    expect(status.facts.completion).toMatchObject({ state: 'pending', reason: 'waiting_linked_jobs' });
    const { closeoutIssuesForVisit } = require('../services/closeout-alerts');
    const unsent = { ...status, facts: { ...status.facts, reportDelivery: { state: 'pending', reason: 'delivery_never_enqueued' } } };
    expect(closeoutIssuesForVisit(unsent)).toEqual([]);
    // What the field work left open still shows.
    expect(closeoutIssuesForVisit({ ...unsent, facts: { ...unsent.facts, application: { state: 'pending', reason: 'missing' } } }).map((issue) => issue.fact)).toEqual(['application']);
    expect(closeoutIssuesForVisit({ ...unsent, facts: { ...unsent.facts, completion: { state: 'done' } } }).map((issue) => issue.fact)).toContain('reportDelivery');
    expect(await unbilled()).toBe(before);
    await mockPg('linked_day_groups').where({ customer_id: f.customerId }).update({ service_date: etDateString(addETDays(new Date(), -2)) });
    expect(await unbilled()).toBe(before + 100);
  });

  test('every job on the shared invoice is found on it by the forgotten-money list', async () => {
    await close(0); await close(1); await close(2); await sweep();
    const [bill] = await invoices();
    const link = require('../services/forgotten-money-net')._private.VISIT_INVOICE_LINK_SQL;
    const { rows } = await mockPg.raw(`select s.id, i.id as invoice_id from scheduled_services s join invoices i on ${link} where s.customer_id = ?`, [f.customerId]);
    expect(rows.map((row) => [row.id, row.invoice_id]).sort()).toEqual(f.jobs.map((id) => [id, bill.id]).sort());
  });

  test('voiding the shared invoice makes every job billable again, and the daily check counts them all', async () => {
    const before = await unbilled();
    await close(0); await close(1); await close(2); await sweep();
    const [bill] = await invoices();
    const { assertScheduledInvoiceNotBilledElsewhere: check } = require('../services/scheduled-invoice-mint');
    await expect(check(mockPg, f.jobs[1])).rejects.toThrow(/billed on invoice/);
    expect(await unbilled()).toBe(before);
    await mockPg('invoices').where({ id: bill.id }).update({ status: 'void' });
    expect(await unbilled()).toBe(before + 200.5);
    await expect(check(mockPg, f.jobs[1])).resolves.toBeUndefined();
  });

  test('gate off: every close sends its own invoice and text, as before', async () => {
    process.env.GATE_LINKED_JOBS_ONE_INVOICE = 'false';
    try {
      await close(0); await close(1);
      expect(await invoices()).toHaveLength(2);
      expect(texts()).toHaveLength(2);
      expect(await group()).toBeUndefined();
    } finally { process.env.GATE_LINKED_JOBS_ONE_INVOICE = 'true'; }
  });
});
