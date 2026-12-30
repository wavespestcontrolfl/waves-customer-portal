/**
 * The yearly termite bait plan's one-time station setup at acceptance (owner 2026-12-26): it bills once, on whichever
 * bill carries the first year. ROUTE-LEVEL, real migrated Postgres, real pricing engine and converter; only messaging,
 * logging and card-hold modules are mocked. Harness from estimate-accept-new-customer-billing-mode.postgres.test.js.
 * Run with SIBLING_RESPLIT_TEST_DATABASE_URL and DATABASE_URL (same value) set to a disposable local database. Every
 * fixture rolls back.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
process.env.GATE_TERMITE_SETUP_WITH_FIRST_YEAR = 'true';
jest.setTimeout(60000);
const { randomUUID } = require('crypto');
const { testPhone } = require('./helpers/test-phone');

const testUrl = process.env.SIBLING_RESPLIT_TEST_DATABASE_URL;
const local = testUrl && ['localhost', '127.0.0.1'].includes(new URL(testUrl).hostname)
  && new URL(testUrl).pathname.includes('sibling_resplit');
const managed = testUrl && process.env.WAVES_LOCAL_DEV === '1' && process.env.WAVES_WORKTREE_ID
  && testUrl === process.env.DATABASE_URL
  && new URL(testUrl).pathname === `/waves_qa_${process.env.WAVES_WORKTREE_ID.replaceAll('-', '')}`;
const ci = testUrl && process.env.CI === 'true' && testUrl === process.env.DATABASE_URL
  && ['localhost', '127.0.0.1'].includes(new URL(testUrl).hostname) && new URL(testUrl).pathname === '/waves_test';
if (testUrl && !local && !managed && !ci) {
  throw new Error('Termite station setup accept tests require a dedicated local sibling_resplit, managed worktree QA, or isolated CI database.');
}
const suite = local || managed || ci ? describe : describe.skip;

let mockTransaction;
jest.mock('../models/db', () => {
  const database = (...args) => mockTransaction(...args);
  database.transaction = (...args) => mockTransaction.transaction(...args);
  database.raw = (...args) => mockTransaction.raw(...args);
  database.fn = { now: () => new Date() };
  // Several routes (this one included) probe db.schema (hasColumn/hasTable)
  // to decide whether a migration has landed — without mirroring it the
  // probe throws and the route silently falls back to legacy behavior.
  Object.defineProperty(database, 'schema', { get: () => mockTransaction.schema });
  return database;
});

// Side-effect modules only (SMS/email/Stripe-adjacent/short-url/logger/
// notifications) — EstimateConverter and InvoiceService run for REAL.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/short-url', () => ({
  shortenOrPassthrough: jest.fn(async (url) => url),
  createShortCode: jest.fn(async (url) => ({ code: 'abc12', shortUrl: url })),
  createTrackedShortLink: jest.fn(async (url) => ({ code: 'abc12', shortUrl: url })),
  resolveShortCode: jest.fn(async () => null),
  invoiceShortCodePrefix: jest.fn(() => 'inv'),
}));
jest.mock('../services/messaging/send-customer-message', () => ({
  sendCustomerMessage: jest.fn(async () => ({ sent: true })),
}));
jest.mock('../services/notification-service', () => ({
  notifyAdmin: jest.fn(async () => ({})),
  notifyCustomer: jest.fn(async () => ({})),
}));
jest.mock('../services/account-membership-email', () => ({
  sendMembershipStarted: jest.fn(async () => ({})),
}));
// NOT mocked: '../services/new-recurring-welcome-sms' — estimate-converter.js
// destructure-imports isNewRecurringSignupCandidate from it directly (a bare
// stub with only sendNewRecurringWelcome breaks that real call), and its own
// send path already routes through the mocked sendCustomerMessage below (it
// only ever QUEUES a DB row for the scheduler to deliver later — no network
// call happens inside the accept transaction either way).
jest.mock('../services/estimate-accepted-email', () => ({
  sendEstimateAcceptedOnboarding: jest.fn(async () => ({})),
}));
jest.mock('../services/appointment-tagger', () => ({
  classifyAppointmentType: (...a) => jest.requireActual('../services/appointment-tagger').classifyAppointmentType(...a),
  onServiceScheduled: jest.fn(async () => ({})),
}));
jest.mock('../services/lead-estimate-link', () => ({
  markLinkedLeadEstimateAccepted: jest.fn(async () => ({})),
  markLinkedLeadEstimateViewed: jest.fn(async () => ({})),
}));
jest.mock('../services/estimate-card-holds', () => ({
  resolveCardHoldPolicy: jest.fn(() => ({ required: false, enforced: false })),
  verifyCardHoldIntent: jest.fn(async () => ({ ok: false })),
  recordCardHoldHeld: jest.fn(async () => ({})),
  attachCardHoldPaymentMethod: jest.fn(async () => ({})),
  cardHoldNoShowFee: jest.fn(() => 49),
  cardHoldCancelWindowHours: jest.fn(() => 24),
}));
jest.mock('../services/estimate-membership-context', () => ({
  buildEstimateMembershipContext: jest.fn(async () => ({})),
  publicMembershipView: jest.fn(() => null),
}));
// NOT mocked: '../services/payer' — DB-only (no network side effects), and
// several real callers (services/invoice.js's InvoiceService.create among
// them) destructure its resolved object directly, so a bare `null` stub
// throws inside the real invoice mint this suite needs to run for real.

jest.mock('../services/estimate-consumer-notice', () => ({ ...jest.requireActual('../services/estimate-consumer-notice'), consumerNoticeBlocksAccept: jest.fn(async () => false) }));
const express = require('express');
const knex = require('knex');

suite('public accept — the yearly termite plan bills its station setup with the first year', () => {
  let db;
  let server;
  let baseUrl;

  beforeAll(async () => {
    db = knex({ client: 'pg', connection: testUrl, pool: { min: 0, max: 2 } });
    if (!await db.schema.hasTable('knex_migrations')) throw new Error('Run development migrations first');
    const router = require('../routes/estimate-public');
    const app = express();
    app.use(express.json());
    app.use('/api/estimates', router);
    app.use((err, req, res, next) => {
      res.status(err.status || err.statusCode || 500).json({ error: err.message });
    });
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  beforeEach(async () => { mockTransaction = await db.transaction(); });
  afterEach(async () => { await mockTransaction?.rollback(); mockTransaction = null; });
  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    await db?.destroy();
    await require('../models/db').destroy?.();
  });

  // Estimate with NO customer_id (phone unmatched → the accept mints the
  // customer) unless `linkedCustomer` is given.
  async function estimateFixture(trx, { estimateData, linkedCustomer = null, monthly = 15, annual = 180, onetime = 0, phone: phoneOverride = null, showOneTimeOption = false } = {}) {
    const estimateId = randomUUID();
    const token = randomUUID().replace(/-/g, '');
    const tag = estimateId.slice(0, 8);
    const phone = phoneOverride || testPhone();
    if (linkedCustomer) await trx('customers').insert(linkedCustomer);
    await trx('estimates').insert({
      id: estimateId,
      customer_id: linkedCustomer ? linkedCustomer.id : null,
      status: 'sent',
      token,
      customer_name: 'Synthetic Newlane',
      customer_phone: linkedCustomer ? linkedCustomer.phone : phone,
      customer_email: `qa-${tag}@example.test`,
      address: '123 Synthetic Ave, Bradenton, FL 34205',
      monthly_total: monthly,
      annual_total: annual,
      onetime_total: onetime,
      waveguard_tier: 'Bronze',
      show_one_time_option: showOneTimeOption,
      bill_by_invoice: false,
      category: 'RESIDENTIAL',
      estimate_data: JSON.stringify(estimateData),
    });
    return { estimateId, token, phone };
  }

  const putAccept = (token, body = {}) => fetch(`${baseUrl}/api/estimates/${token}/accept`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  const quote = (services) => {
    const { generateEstimate } = require('../services/pricing-engine/estimate-engine');
    const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
    const engineInputs = { homeSqFt: 2000, lotSqFt: 9000, stories: 1, propertyType: 'single_family', services };
    const engineResult = generateEstimate(engineInputs);
    return { engineInputs, engineResult, result: mapV1ToLegacyShape(engineResult) };
  };
  const YEARLY = { termite: { system: 'trelona', monitoringTier: 'basic', plan: 'annual_monitoring' } };
  const PEST = { pest: { frequency: 'quarterly' } };
  const SETUP_LINE = 'Termite Station Setup — one-time setup fee';
  const setupRowOf = (data) => data.result.oneTime.items.find((row) => row.kind === 'setup');
  const setupLines = (invoices) => invoices.flatMap((inv) => inv.line_items).filter((line) => line.description === SETUP_LINE);
  const cents = (value) => Math.round(Number(value) * 100);

  async function accept(services, { slot = null, invoiceMode = false, body = {}, edit = null } = {}) {
    const data = quote(services);
    const setup = setupRowOf(data).price;
    if (edit) edit(data);
    const { estimateId, token } = await estimateFixture(mockTransaction, {
      estimateData: data, monthly: data.result.recurring.monthlyTotal,
      annual: data.result.recurring.monthlyTotal * 12, onetime: data.result.oneTime.total,
    });
    if (invoiceMode) await mockTransaction('estimates').where({ id: estimateId }).update({ bill_by_invoice: true });
    let request = body;
    const { pricing } = await (await fetch(`${baseUrl}/api/estimates/${token}/data`)).json();
    if (slot) {
      let day = addETDays(new Date(), 7);
      while (['Sat', 'Sun'].includes(day.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'America/New_York' }))) day = addETDays(day, 1);
      const date = etDateString(day);
      await mockTransaction('scheduled_services').insert({
        customer_id: null, scheduled_date: date, window_start: '09:00:00', window_end: '10:30:00', service_type: slot,
        status: 'pending', source_estimate_id: estimateId, estimated_duration_minutes: 75,
        reservation_expires_at: mockTransaction.raw("NOW() + INTERVAL '15 minutes'"),
      });
      request = { paymentMethodPreference: 'pay_at_visit', slotId: `${date}_09-00_unassigned`, ...body };
    }
    const res = await putAccept(token, request);
    const json = await res.json();
    const estimate = await mockTransaction('estimates').where({ id: estimateId }).first();
    const byCustomer = (table) => (estimate.customer_id ? mockTransaction(table).where({ customer_id: estimate.customer_id }) : []);
    const visits = await byCustomer('scheduled_services');
    return {
      status: res.status, json, estimate, setup, visits, pricing, invoices: await byCustomer('invoices'),
      claims: await mockTransaction('setup_fee_claims').where({ estimate_id: estimateId }),
      termiteRoot: visits.find((v) => !v.recurring_parent_id && /termite/i.test(v.service_type)),
    };
  }
  const { etDateString, addETDays } = require('../utils/datetime-et');
  const { setupOwedAtVisit, withoutBilledSetupLine } = require('../services/termite-station-setup');

  test('a bill sent at acceptance carries the first year and the setup, worded as a yearly plan', async () => {
    const out = await accept(YEARLY, { invoiceMode: true });
    expect(out.status).toBe(200);
    expect(out.invoices).toHaveLength(1);
    const [invoice] = out.invoices;
    expect(setupLines(out.invoices).map((line) => cents(line.amount))).toEqual([cents(out.setup)]);
    expect(cents(invoice.total)).toBe(cents(299 + out.setup));
    expect(`${invoice.title} ${JSON.stringify(invoice.line_items)}`).not.toMatch(/quarterly/i);
    expect(out.claims.map((c) => [c.invoice_id, cents(c.amount)])).toEqual([[invoice.id, cents(out.setup)]]);
    // The booking window no longer offers a second setup line; the yearly line stays.
    const lines = [{ source: 'recurring', serviceKey: 'termite_bait' }, { source: 'one_time', serviceKey: 'termite_bait' }];
    expect(await withoutBilledSetupLine(mockTransaction, out.estimate, lines)).toEqual([lines[0]]);
    // Voided, the setup is owed again and the line comes back.
    await mockTransaction('invoices').where({ id: invoice.id }).update({ status: 'void' });
    expect(await withoutBilledSetupLine(mockTransaction, out.estimate, lines)).toEqual(lines);
  });

  test('termite with pest and no time picked: the shared first bill carries the setup, and the termite visit owes none', async () => {
    const out = await accept({ ...YEARLY, ...PEST });
    expect(out.status).toBe(200);
    expect(out.invoices).toHaveLength(1);
    expect(setupLines(out.invoices).map((line) => cents(line.amount))).toEqual([cents(out.setup)]);
    expect(out.invoices[0].title).toBe('Termite Station Setup + First Application');
    expect(out.invoices[0].notes).toContain(`$${Number(out.setup).toFixed(2)} termite station setup plus first application`);
    // The page listed the same first bill before the customer accepted.
    expect(out.pricing.termiteStationSetupFee).toMatchObject({ service: 'termite_bait_installation', amount: out.setup });
    const shown = out.pricing.frequencies[0].perServiceTreatments.reduce((sum, row) => sum + row.displayPrice, 0);
    expect(Number(out.invoices[0].total)).toBeCloseTo(shown + out.setup, 2);
    expect(out.claims).toHaveLength(1);
    expect(out.claims[0].scheduled_service_id).toBe(out.termiteRoot.id);
    expect(await setupOwedAtVisit(mockTransaction, out.termiteRoot)).toBeNull();
  });

  test('termite with pest and a pest time picked: the pest bill leaves the setup to the termite visit', async () => {
    const out = await accept({ ...YEARLY, ...PEST }, { slot: 'Quarterly Pest Control Service' });
    expect(out.status).toBe(200);
    expect(out.invoices).toHaveLength(1);
    expect(setupLines(out.invoices)).toHaveLength(0);
    expect(out.claims).toHaveLength(0);
    expect(await setupOwedAtVisit(mockTransaction, out.termiteRoot)).toMatchObject({ rootId: out.termiteRoot.id, amount: out.setup, forOffice: false });
    const pestRoot = out.visits.find((v) => !v.recurring_parent_id && /pest/i.test(v.service_type));
    expect(await setupOwedAtVisit(mockTransaction, pestRoot)).toBeNull();
  });

  test('an appointment already booked for pest: the page leaves the setup out of that visit\'s bill', async () => {
    const data = quote({ ...YEARLY, ...PEST });
    const { estimateId, token, phone } = await estimateFixture(mockTransaction, {
      estimateData: data, monthly: data.result.recurring.monthlyTotal, annual: data.result.recurring.monthlyTotal * 12, onetime: data.result.oneTime.total,
    });
    const customerId = randomUUID();
    await mockTransaction('customers').insert({ id: customerId, first_name: 'Fixture', phone, property_type: 'residential' });
    await mockTransaction('estimates').where({ id: estimateId }).update({ customer_id: customerId });
    const read = async () => (await fetch(`${baseUrl}/api/estimates/${token}/data`)).json();
    expect((await read()).pricing.termiteStationSetupFee.amount).toBe(setupRowOf(data).price);
    await mockTransaction('scheduled_services').insert({
      customer_id: customerId, source_estimate_id: estimateId, scheduled_date: etDateString(addETDays(new Date(), 9)), window_start: '09:00:00',
      window_end: '10:30:00', service_type: 'Quarterly Pest Control Service', status: 'confirmed', estimated_duration_minutes: 75,
    });
    const booked = await read();
    expect(JSON.stringify(booked)).toContain('"mode":"existing_appointment"');
    expect(booked.pricing.termiteStationSetupFee).toBeUndefined();
    // The page counts only this service in the first bill, takeover home or not.
    expect(booked.pricing.bookedFirstService).toBe('pest_control');
  });

  // A page opened before the booking accepts without naming the visit: the setup is then collected at that visit.
  test.each([['named', true], ['not named', false]])('the office booked the termite first visit itself, then the customer accepts (visit %s): the setup is shown and billed once', async (_label, named) => {
    const data = quote(YEARLY);
    const { estimateId, token, phone } = await estimateFixture(mockTransaction, {
      estimateData: data, monthly: data.result.recurring.monthlyTotal, annual: data.result.recurring.monthlyTotal * 12, onetime: data.result.oneTime.total,
    });
    const customerId = randomUUID();
    await mockTransaction('customers').insert({ id: customerId, first_name: 'Fixture', phone, property_type: 'residential' });
    await mockTransaction('estimates').where({ id: estimateId }).update({ customer_id: customerId, bill_by_invoice: true });
    const service = await mockTransaction('services').where({ service_key: 'termite_bait' }).first('id', 'name');
    await mockTransaction('scheduled_services').insert({
      customer_id: customerId, source_estimate_id: estimateId, scheduled_date: etDateString(addETDays(new Date(), 9)), window_start: '09:00:00',
      window_end: '10:30:00', service_id: service.id, service_type: service.name, status: 'confirmed', estimated_price: 299, estimated_duration_minutes: 75, is_recurring: false,
    });
    const page = await (await fetch(`${baseUrl}/api/estimates/${token}/data`)).json();
    expect(JSON.stringify(page)).toContain('"mode":"existing_appointment"');
    expect(page.pricing.termiteStationSetupFee.amount).toBe(setupRowOf(data).price);
    const existingAppointmentId = (page.acceptance || page.estimate.acceptance).appointment.id;
    const res = await putAccept(token, named ? { existingAppointmentId } : {});
    expect(res.status).toBe(200);
    expect(setupLines(await mockTransaction('invoices').where({ customer_id: customerId }))).toHaveLength(named ? 1 : 0);
    const owed = await setupOwedAtVisit(mockTransaction, await mockTransaction('scheduled_services').where({ id: existingAppointmentId }).first());
    if (named) expect(owed).toBeNull(); else expect(owed).toMatchObject({ amount: setupRowOf(data).price, forOffice: false });
  });

  test.each([['booked', 'invoice sent'], ['billed', 'invoice sent'], ['booked', 'standard']])('a setup the office already %s before the customer accepted (%s): not shown and not billed again', async (how, mode) => {
    const data = quote(mode === 'standard' ? { ...YEARLY, ...PEST } : YEARLY);
    const { estimateId, token, phone } = await estimateFixture(mockTransaction, {
      estimateData: data, monthly: data.result.recurring.monthlyTotal, annual: data.result.recurring.monthlyTotal * 12, onetime: data.result.oneTime.total,
    });
    const customerId = randomUUID();
    await mockTransaction('customers').insert({ id: customerId, first_name: 'Fixture', phone, property_type: 'residential' });
    await mockTransaction('estimates').where({ id: estimateId }).update({ customer_id: customerId, bill_by_invoice: mode !== 'standard' });
    const catalog = async (key) => mockTransaction('services').where({ service_key: key }).first('id', 'name');
    const service = await catalog(how === 'booked' ? 'termite_installation_setup' : 'termite_bait');
    const visitId = randomUUID();
    await mockTransaction('scheduled_services').insert({
      id: visitId, customer_id: customerId, source_estimate_id: estimateId, scheduled_date: etDateString(addETDays(new Date(), 9)),
      service_id: service.id, service_type: service.name, status: 'completed', estimated_price: how === 'booked' ? setupRowOf(data).price : 0, is_recurring: false,
    });
    if (how === 'billed') {
      await require('../services/invoice').create({
        database: mockTransaction, customerId, scheduledServiceId: visitId, title: 'Setup', lineItems: [{ description: 'Station Setup', quantity: 1, unit_price: setupRowOf(data).price }],
      });
    }
    const page = await (await fetch(`${baseUrl}/api/estimates/${token}/data`)).json();
    expect(page.pricing.termiteStationSetupFee).toBeUndefined();
    const res = await putAccept(token, {});
    expect(res.status).toBe(200);
    const invoices = await mockTransaction('invoices').where({ customer_id: customerId });
    expect(invoices).toHaveLength(how === 'billed' ? 2 : 1);
    expect(setupLines(invoices)).toHaveLength(0);
  });

  test('an invoice-mode draft adds the setup to its lines and its amount, and stays as is without one', () => {
    const { addSetupToDraft } = require('../services/termite-station-setup');
    const draft = { amount: 299, title: 'Termite Bait — first year', lineItems: [{ description: 'Termite Bait', amount: 299 }] };
    const withSetup = addSetupToDraft(draft, 100.1);
    expect(withSetup.amount).toBe(399.1);
    expect(withSetup.lineItems).toHaveLength(2);
    expect(withSetup.title).toBe('Termite Bait — first year + station setup');
    expect(addSetupToDraft(draft, 0)).toBe(draft);
  });

  test('beside a rodent bait setup the first bill leaves the termite one to its own visit', async () => {
    const { setupForAcceptInvoice } = require('../services/termite-station-setup');
    const estimateData = quote({ ...YEARLY, ...PEST });
    const bill = () => setupForAcceptInvoice(mockTransaction, { estimate: { id: randomUUID(), customer_id: null, estimate_data: estimateData }, rowAmounts: [], recurringServices: [{ service: 'termite_bait' }] });
    expect(await bill()).toBe(setupRowOf(estimateData).price);
    const rodent = jest.spyOn(require('../services/estimate-converter'), 'frozenRodentBaitSetupAmount').mockReturnValue(99);
    try { expect(await bill()).toBe(0); } finally { rodent.mockRestore(); }
  });

  test('a takeover home (setup waived) is never billed one', async () => {
    const waive = (data) => { Object.assign(setupRowOf(data), { price: 0, waived: true }); };
    for (const options of [{ invoiceMode: true }, {}]) {
      const out = await accept(options.invoiceMode ? YEARLY : { ...YEARLY, ...PEST }, { ...options, edit: waive });
      expect(out.status).toBe(200);
      expect(out.invoices).toHaveLength(1);
      expect(setupLines(out.invoices)).toHaveLength(0);
      expect(out.claims).toHaveLength(0);
      expect(out.pricing.termiteStationSetupFee).toBeUndefined();
    }
  });

  test('a quote stored with its sent price shows the setup by the gate as it is now, not as it was at send', async () => {
    const { buildPricingBundle } = require('../routes/estimate-public');
    const data = quote({ ...YEARLY, ...PEST });
    const row = (bundle) => ({
      id: randomUUID(), status: 'sent', sent_at: new Date(), waveguard_tier: 'Bronze', monthly_total: data.result.recurring.monthlyTotal,
      estimate_data: { ...data, ...(bundle ? { sendSnapshot: { pricingBundle: bundle } } : {}) },
    });
    const on = await buildPricingBundle(row());
    expect(on.termiteStationSetupFee.amount).toBe(setupRowOf(data).price);
    process.env.GATE_TERMITE_SETUP_WITH_FIRST_YEAR = 'false';
    try {
      const off = await buildPricingBundle(row());
      expect(off.termiteStationSetupFee).toBeUndefined();
      const sentWhileOn = await buildPricingBundle(row(on));
      expect(sentWhileOn.snapshotHit).toBe(true);
      expect(sentWhileOn.termiteStationSetupFee).toBeUndefined();
      process.env.GATE_TERMITE_SETUP_WITH_FIRST_YEAR = 'true';
      const sentWhileOff = await buildPricingBundle(row(off));
      expect(sentWhileOff.snapshotHit).toBe(true);
      expect(sentWhileOff.termiteStationSetupFee).toEqual(on.termiteStationSetupFee);
    } finally { process.env.GATE_TERMITE_SETUP_WITH_FIRST_YEAR = 'true'; }
  });

  test('with the gate off no bill or page carries the setup', async () => {
    process.env.GATE_TERMITE_SETUP_WITH_FIRST_YEAR = 'false';
    try {
      const out = await accept({ ...YEARLY, ...PEST });
      expect(out.status).toBe(200);
      expect(setupLines(out.invoices)).toHaveLength(0);
      expect(out.claims).toHaveLength(0);
      expect(out.pricing.termiteStationSetupFee).toBeUndefined();
    } finally { process.env.GATE_TERMITE_SETUP_WITH_FIRST_YEAR = 'true'; }
  });

  // The prepay bill does not carry this setup. If prepay ever opens for the yearly plan, it must.
  test('the yearly plan cannot be prepaid, alone or with pest', async () => {
    const body = { billingTerm: 'prepay_annual', paymentMethodPreference: 'prepay_annual' };
    const alone = await accept(YEARLY, { slot: 'Termite Bait Station System Service', body });
    const withPest = await accept({ ...YEARLY, ...PEST }, { slot: 'Quarterly Pest Control Service', body });
    for (const out of [alone, withPest]) {
      expect(out.status).toBeGreaterThanOrEqual(400);
      expect(out.invoices).toHaveLength(0);
    }
  });
});
