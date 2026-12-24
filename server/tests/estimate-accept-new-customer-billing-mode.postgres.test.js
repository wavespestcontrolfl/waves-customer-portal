/**
 * New-customer billing lane at public accept — ROUTE-LEVEL, real migrated
 * Postgres (real router, real EstimateConverter.convertEstimate).
 *
 * Bug this pins: PUT /api/estimates/:token/accept on an estimate with NO
 * customer_id mints the customer itself. That insert leaves pipeline_stage on
 * the column default ('active_customer') and writes monthly_rate = the quoted
 * monthly total, which is exactly what customerPreservesMonthlyMembership()
 * reads as "existing legacy monthly member". The converter therefore kept
 * billing_mode NULL and per_application_fee NULL for a brand-new customer:
 * the first-visit draft invoice was never charged at completion and no later
 * completion billed anything. A customer created BY the accept must convert
 * exactly like a pre-existing non-member (per_application + fee), while an
 * existing monthly member adding on and a one-time accept are unchanged.
 *
 * Run with SIBLING_RESPLIT_TEST_DATABASE_URL (+ DATABASE_URL, same value)
 * pointing to a disposable local, managed worktree QA, or isolated CI
 * database. Every fixture rolls back.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
jest.setTimeout(60000);
const { randomUUID } = require('crypto');

const testUrl = process.env.SIBLING_RESPLIT_TEST_DATABASE_URL;
const local = testUrl && ['localhost', '127.0.0.1'].includes(new URL(testUrl).hostname)
  && new URL(testUrl).pathname.includes('sibling_resplit');
const managed = testUrl && process.env.WAVES_LOCAL_DEV === '1' && process.env.WAVES_WORKTREE_ID
  && testUrl === process.env.DATABASE_URL
  && new URL(testUrl).pathname === `/waves_qa_${process.env.WAVES_WORKTREE_ID.replaceAll('-', '')}`;
const ci = testUrl && process.env.CI === 'true' && testUrl === process.env.DATABASE_URL
  && ['localhost', '127.0.0.1'].includes(new URL(testUrl).hostname) && new URL(testUrl).pathname === '/waves_test';
if (testUrl && !local && !managed && !ci) {
  throw new Error('New-customer billing-mode accept tests require a dedicated local sibling_resplit, managed worktree QA, or isolated CI database.');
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
// The state notice a termite quote needs before accept has its own suite; here it counts as signed.
jest.mock('../services/estimate-consumer-notice', () => ({
  ...jest.requireActual('../services/estimate-consumer-notice'), consumerNoticeBlocksAccept: jest.fn(async () => false),
}));
// NOT mocked: '../services/payer' — DB-only (no network side effects), and
// several real callers (services/invoice.js's InvoiceService.create among
// them) destructure its resolved object directly, so a bare `null` stub
// throws inside the real invoice mint this suite needs to run for real.

const express = require('express');
const knex = require('knex');

suite('public accept — billing lane of the customer the accept creates', () => {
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

  // Quarterly pest: 4 visits/yr at $45 = $180/yr = $15/mo, so the
  // per-application fee the converter stamps is exactly $45.
  const PEST_PER_VISIT = 45;
  const RECURRING_DATA = {
    customerSelection: { frequency: 'quarterly' },
    // Frozen "no setup fee disclosed" quote: the accept bills only the first
    // application, keeping the fixture on the plain per-application path.
    setupFeeQuote: { amount: 0, waived: true },
    result: {
      totals: { year2mo: 15, year2: 180 },
      results: { pestTiers: [{ label: 'Quarterly', mo: 15, ann: 180, apps: 4, pa: PEST_PER_VISIT }] },
      recurring: {
        discount: 0,
        monthlyTotal: 15,
        grandTotal: 15,
        services: [{
          name: 'Pest Control', service: 'pest_control', mo: 15,
          visitsPerYear: 4, perTreatment: PEST_PER_VISIT,
        }],
      },
      oneTime: { items: [], membershipFee: 0 },
    },
  };
  // Structural one-time-only: no recurring line at all.
  const ONE_TIME_DATA = {
    result: {
      recurring: { discount: 0, services: [] },
      oneTime: { items: [{ name: 'Wasp Nest Removal', price: 85 }], membershipFee: 0 },
    },
  };

  // Estimate with NO customer_id (phone unmatched → the accept mints the
  // customer) unless `linkedCustomer` is given.
  async function estimateFixture(trx, { estimateData = RECURRING_DATA, linkedCustomer = null, monthly = 15, annual = 180, onetime = 0, phone: phoneOverride = null, showOneTimeOption = false } = {}) {
    const estimateId = randomUUID();
    const token = randomUUID().replace(/-/g, '');
    const tag = estimateId.slice(0, 8);
    const phone = phoneOverride || `+1941555${String(parseInt(tag, 16)).slice(-4).padStart(4, '0')}`;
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

  async function customerForEstimate(estimateId) {
    const est = await mockTransaction('estimates').where({ id: estimateId }).first();
    expect(est.customer_id).toBeTruthy();
    return mockTransaction('customers').where({ id: est.customer_id }).first();
  }

  function existingCustomer(overrides = {}) {
    const id = randomUUID();
    return {
      id,
      first_name: 'Synthetic',
      last_name: 'Existinglane',
      phone: `qa-${id.slice(0, 8)}`,
      email: `qa-${id.slice(0, 8)}@example.test`,
      active: true,
      ...overrides,
    };
  }

  test('(a) a customer minted by the accept converts per_application with the per-application fee', async () => {
    const { estimateId, token } = await estimateFixture(mockTransaction);

    const res = await putAccept(token);
    expect(res.status).toBe(200);
    expect((await res.json()).success).toBe(true);

    const customer = await customerForEstimate(estimateId);
    expect(customer.billing_mode).toBe('per_application');
    expect(Number(customer.per_application_fee)).toBe(PEST_PER_VISIT);
    expect(customer.pipeline_stage).toBe('active_customer');
    // The auto-scheduled first visit exists (the draft first-visit invoice's
    // completion charge reads the fee stamped above).
    const visits = await mockTransaction('scheduled_services').where({ source_estimate_id: estimateId });
    expect(visits.length).toBeGreaterThan(0);
  });

  test('(a) parity: the created customer lands on the SAME lane as a pre-existing non-member accepting the same quote', async () => {
    const created = await estimateFixture(mockTransaction);
    const nonMember = existingCustomer({ pipeline_stage: 'lead' });
    const existing = await estimateFixture(mockTransaction, { linkedCustomer: nonMember });

    expect((await putAccept(created.token)).status).toBe(200);
    expect((await putAccept(existing.token)).status).toBe(200);

    const a = await customerForEstimate(created.estimateId);
    const b = await customerForEstimate(existing.estimateId);
    expect(a.billing_mode).toBe('per_application');
    expect(a.billing_mode).toBe(b.billing_mode);
    expect(Number(a.per_application_fee)).toBe(Number(b.per_application_fee));
    expect(a.pipeline_stage).toBe(b.pipeline_stage);
    expect(Number(a.monthly_rate)).toBe(Number(b.monthly_rate));
  });

  test('(b) an EXISTING monthly member accepting an add-on keeps the monthly lane (billing_mode and fee untouched)', async () => {
    const member = existingCustomer({
      pipeline_stage: 'active_customer', monthly_rate: 60, waveguard_tier: 'Bronze',
    });
    const { estimateId, token } = await estimateFixture(mockTransaction, { linkedCustomer: member });

    const res = await putAccept(token);
    expect(res.status).toBe(200);

    const customer = await customerForEstimate(estimateId);
    expect(customer.billing_mode == null).toBe(true);
    expect(customer.per_application_fee == null).toBe(true);
  });

  test('(c) a one-time accept that creates the customer is unaffected (no per-application lane, no membership rate)', async () => {
    const { estimateId, token } = await estimateFixture(mockTransaction, {
      estimateData: ONE_TIME_DATA, monthly: 0, annual: 0, onetime: 85,
    });

    const res = await putAccept(token);
    expect(res.status).toBe(200);

    const customer = await customerForEstimate(estimateId);
    expect(customer.billing_mode == null).toBe(true);
    expect(customer.per_application_fee == null).toBe(true);
    expect(customer.monthly_rate == null).toBe(true);
    expect(customer.waveguard_tier).toBe('One-Time');
  });

  // The converter's commercial stamp never runs for a one-time accept either (codex #3594 r2): without it the accepted
  // commercial line is invoiced with no sales tax.
  test('a one-time commercial accept makes a residential customer commercial', async () => {
    const customer = existingCustomer({ pipeline_stage: 'active_customer', property_type: 'single_family', address_line1: '123 Synthetic Ave', city: 'Bradenton', zip: '34205' });
    const line = { service: 'one_time_pest', name: 'One-Time Pest Control', price: 240, isCommercial: true, propertyType: 'commercial', commercialPricingMode: 'auto_estimate' };
    const { token } = await estimateFixture(mockTransaction, {
      estimateData: { result: { recurring: { discount: 0, services: [] }, oneTime: { items: [line], membershipFee: 0 } } }, monthly: 0, annual: 0, onetime: 240, linkedCustomer: customer,
    });
    expect((await putAccept(token)).status).toBe(200);
    expect(await mockTransaction('customers').where({ id: customer.id }).first('property_type')).toEqual({ property_type: 'commercial' });
  });

  // Owner 2026-12-21: the visit's lawn plan needs both facts, and a one-time accept never runs the converter that saves
  // them for a recurring lawn. The estimate is the real engine's one-time lawn, mapped as the office form saves it.
  describe('a one-time lawn saves the grass type and lawn size it was quoted on', () => {
    const { generateEstimate } = require('../services/pricing-engine/estimate-engine');
    const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
    const lawnQuote = (turf = { measuredTurfSf: 4200 }) => {
      const engineResult = generateEstimate({
        homeSqFt: 1800, lotSqFt: 8000, stories: 1, propertyType: 'single_family', ...turf,
        services: { oneTimeLawn: { treatmentType: 'weed', track: 'zoysia' } },
      });
      const result = mapV1ToLegacyShape(engineResult);
      return { engineResult, office: { inputs: { grassType: 'zoysia' }, result }, onetime: result.oneTime.total };
    };
    const profileOf = (customerId) => mockTransaction('customer_turf_profiles').where({ customer_id: customerId }).first();
    const accepted = async (options) => {
      const { estimateId, token } = await estimateFixture(mockTransaction, { monthly: 0, annual: 0, ...options });
      const res = await putAccept(token);
      expect(res.status).toBe(200);
      return customerForEstimate(estimateId);
    };

    test('online, for a customer the accept creates: both facts, marked as from the estimate, with an audit row', async () => {
      const quote = lawnQuote();
      const customer = await accepted({ estimateData: quote.office, onetime: quote.onetime });
      expect(customer).toMatchObject({ waveguard_tier: 'One-Time', property_sqft: 4200 });
      expect(await profileOf(customer.id)).toMatchObject({ grass_type: 'zoysia', grass_type_source: 'estimate', lawn_sqft: 4200, active: true });
      const audit = await mockTransaction('audit_log').where({ action: 'customer.lawn_sqft.set_from_estimate', resource_id: customer.id });
      expect(audit).toHaveLength(1);
      // The job card reads the same row: nothing missing, a grass type to check on site.
      const { loadLawnGrass } = require('../services/job-card-lawn-grass');
      expect(await loadLawnGrass({ customerId: customer.id, serviceKey: 'lawn_care_one_time', lawnSqft: 4200 }, mockTransaction))
        .toMatchObject({ state: 'saved', grassLabel: 'Zoysia', lawnSqft: 4200 });
    });

    test('an engine-shaped save (quote wizard, agent) counts too, and a satellite size fills an empty profile', async () => {
      const quote = lawnQuote({ estimatedTurfSf: 5100 });
      const customer = await accepted({ estimateData: { engineResult: quote.engineResult }, onetime: quote.onetime });
      expect(await profileOf(customer.id)).toMatchObject({ grass_type: 'zoysia', grass_type_source: 'estimate', lawn_sqft: 5100 });
    });

    test('a satellite size and the quoted grass never replace what is on file', async () => {
      const existing = existingCustomer({ pipeline_stage: 'active_customer', address_line1: '123 Synthetic Ave', city: 'Bradenton', zip: '34205' });
      const quote = lawnQuote({ estimatedTurfSf: 5100 });
      const { token } = await estimateFixture(mockTransaction, { estimateData: quote.office, monthly: 0, annual: 0, onetime: quote.onetime, linkedCustomer: existing });
      await mockTransaction('customer_turf_profiles').insert({ customer_id: existing.id, grass_type: 'bermuda', grass_type_source: 'staff', lawn_sqft: 3900 });
      expect((await putAccept(token)).status).toBe(200);
      expect(await profileOf(existing.id)).toMatchObject({ grass_type: 'bermuda', grass_type_source: 'staff', lawn_sqft: 3900 });
    });

    test('the office marks it won: saved too, though a one-time win never runs the converter', async () => {
      const quote = lawnQuote();
      const customer = existingCustomer({ pipeline_stage: 'lead', address_line1: '123 Synthetic Ave', city: 'Bradenton', zip: '34205' });
      const { estimateId } = await estimateFixture(mockTransaction, { estimateData: quote.office, monthly: 0, annual: 0, onetime: quote.onetime, linkedCustomer: customer });
      const convertEstimate = jest.fn();
      await require('../services/estimate-manual-acceptance').markEstimateManuallyAccepted({
        estimateId, database: mockTransaction, leadLinkService: { markLinkedLeadEstimateAccepted: jest.fn(), resolveLinkedLeadWon: jest.fn() }, estimateConverter: { convertEstimate },
      });
      expect(await mockTransaction('estimates').where({ id: estimateId }).first('status')).toMatchObject({ status: 'accepted' });
      expect(convertEstimate).not.toHaveBeenCalled();
      expect(await profileOf(customer.id)).toMatchObject({ grass_type: 'zoysia', grass_type_source: 'estimate', lawn_sqft: 4200 });
    });

    test('a one-time lawn at another address leaves the customer\'s own lawn alone, online and marked won', async () => {
      const quote = lawnQuote();
      const elsewhere = () => existingCustomer({ pipeline_stage: 'active_customer', address_line1: '9 Other Rd', city: 'Bradenton', zip: '34205' });
      const estimateFor = (linkedCustomer) => estimateFixture(mockTransaction, { estimateData: quote.office, monthly: 0, annual: 0, onetime: quote.onetime, linkedCustomer });
      const [online, office] = [elsewhere(), elsewhere()];
      expect((await putAccept((await estimateFor(online)).token)).status).toBe(200);
      await require('../services/estimate-manual-acceptance').markEstimateManuallyAccepted({
        estimateId: (await estimateFor(office)).estimateId, database: mockTransaction,
        leadLinkService: { markLinkedLeadEstimateAccepted: jest.fn(), resolveLinkedLeadWon: jest.fn() }, estimateConverter: { convertEstimate: jest.fn() },
      });
      expect([await profileOf(online.id), await profileOf(office.id)]).toEqual([undefined, undefined]);
    });

    test('a one-time estimate with no lawn on it leaves no profile, though the form always saves a grass type', async () => {
      const customer = await accepted({ estimateData: { ...ONE_TIME_DATA, inputs: { grassType: 'st_augustine' } }, onetime: 85 });
      expect(await profileOf(customer.id)).toBeUndefined();
    });
  });

  // A website draft keeps only its priced lines, so the plan on the bait line decides what is billed. A draft made
  // before the yearly plan (owner 2026-12-23) names none: it stays the quarterly program at its saved price.
  describe('a website termite bait draft is accepted on the plan it was priced on', () => {
    const { generateEstimate } = require('../services/pricing-engine/estimate-engine');
    const { savedTermitePlanFields, NEW_TERMITE_BAIT_OFFER } = require('../services/pricing-engine/new-termite-bait-offer');
    const websiteDraft = (termite, { priced = true, knobs } = {}) => {
      const line = generateEstimate({ homeSqFt: 2000, lotSqFt: 9000, stories: 1, propertyType: 'single_family', services: { termite }, ...(knobs ? { termitePricingKnobs: knobs } : {}) })
        .lineItems.find((l) => l.service === 'termite_bait');
      return {
        monthly: line.monthly, annual: line.annual, onetime: line.installation.price,
        estimateData: {
          services: { termite: { enabled: true } },
          ...(priced ? { engineInput: { homeSqFt: 2000, lotSqFt: 9000, services: { termite } } } : {}),
          monthly: line.monthly, annual: line.annual, oneTimeTotal: line.installation.price,
          engineResult: { lineItems: [{
            service: line.service, name: line.name, annual: line.annual, monthly: line.monthly, perApp: line.perApp,
            visitsPerYear: line.visitsPerYear, installation: line.installation, ...savedTermitePlanFields(line),
          }] },
        },
      };
    };
    const OLD = { system: 'trelona', monitoringTier: 'basic' };
    const OLD_KNOBS = { system: 'trelona', stationCost: 24 }; // no spacing stamp: priced at 15 ft

    test.each([
      ['an old draft', OLD, true, 72, 4, 653, 'Quarterly'],
      ['an old draft that never saved its priced request', OLD, false, 72, 4, 653, 'Quarterly'],
      ['a new draft', NEW_TERMITE_BAIT_OFFER, true, 299, 1, 360, 'Annual'],
    ])('%s', async (_name, termite, priced, fee, visits, setup, cadence) => {
      const { estimateId, token } = await estimateFixture(mockTransaction, websiteDraft(termite, { priced, knobs: termite === OLD ? OLD_KNOBS : undefined }));
      const { pricing } = await (await fetch(`${baseUrl}/api/estimates/${token}/data`)).json();
      expect(pricing.frequencies[0]).toMatchObject({ key: 'quarterly', label: cadence });
      expect(pricing.services[0].frequencies[0]).toMatchObject({ perTreatment: fee, visitsPerYear: visits });
      expect(pricing.oneTimeBreakdown.items.map((i) => i.amount)).toEqual([setup]);
      expect((await putAccept(token)).status).toBe(200);
      const customer = await customerForEstimate(estimateId);
      expect(customer.billing_mode).toBe('per_application');
      expect(Number(customer.per_application_fee)).toBe(fee);
    });

    // The page takes monthly x 3 when it has no per-application price, which read $74.76 for a $299 yearly fee.
    test.each([
      ['termite alone', {}, 299],
      ['with quarterly pest', { pest: { frequency: 'quarterly' } }, 399.8],
      ['with monthly mosquito', { mosquito: { tier: 'monthly12' } }, null],
      ['with a one-time pest treatment', { oneTimePest: {} }, 299],
      ['with a one-time mosquito treatment', { oneTimeMosquito: {} }, 299],
    ])('a new lead draft shows the first application it bills: %s', async (_name, others, total) => {
      const { compactLineItem } = require('../services/lead-estimate-automation');
      const services = { termite: { ...NEW_TERMITE_BAIT_OFFER }, ...others };
      const { lineItems, summary } = generateEstimate({ homeSqFt: 2000, lotSqFt: 9000, stories: 1, propertyType: 'single_family', services });
      const { estimateId, token } = await estimateFixture(mockTransaction, {
        monthly: summary.recurringMonthlyAfterDiscount, annual: summary.recurringAnnualAfterDiscount, onetime: summary.installationTotal + summary.oneTimeTotal,
        estimateData: { services, engineResult: { lineItems: lineItems.map(compactLineItem), summary } },
      });
      const { pricing } = await (await fetch(`${baseUrl}/api/estimates/${token}/data`)).json();
      const shown = pricing.frequencies[0].sameDayTreatmentTotal;
      if (total) expect(shown).toBe(total);
      expect((await putAccept(token)).status).toBe(200);
      const customer = await customerForEstimate(estimateId);
      const invoices = await mockTransaction('invoices').where({ customer_id: customer.id });
      expect(Number(invoices[0]?.total ?? customer.per_application_fee)).toBe(shown);
    });
  });

  // ---------------------------------------------------------------------
  // Round 1 (#5311): identity-scoped exemption + parked minted customer.
  // ---------------------------------------------------------------------
  describe('converter: createdCustomerId is honored only for that same, still-unstamped row', () => {
    const EstimateConverter = () => require('../services/estimate-converter');
    const convertOpts = { skipSetupInvoice: true, skipAutoSchedule: true, autoSendInvoice: false, skipMembershipEmail: true };

    async function linkedFixture(customerOverrides) {
      const customer = existingCustomer({
        pipeline_stage: 'active_customer', monthly_rate: 15, waveguard_tier: 'Bronze', ...customerOverrides,
      });
      const fx = await estimateFixture(mockTransaction, { linkedCustomer: customer });
      // convertEstimate requires an accepted estimate (the route stamps this at accept).
      await mockTransaction('estimates').where({ id: fx.estimateId }).update({ status: 'accepted', accepted_at: new Date() });
      return { ...fx, customerId: customer.id };
    }
    const reread = (customerId) => mockTransaction('customers').where({ id: customerId }).first();

    test('same customer id + billing_mode NULL: converts like a non-member (per_application + fee)', async () => {
      const { estimateId, customerId } = await linkedFixture({});
      await EstimateConverter().convertEstimate(estimateId, { database: mockTransaction, ...convertOpts, createdCustomerId: customerId });
      const row = await reread(customerId);
      expect(row.billing_mode).toBe('per_application');
      expect(Number(row.per_application_fee)).toBe(PEST_PER_VISIT);
    });

    test('control: no option — the same row is read as an existing monthly member (predicate unchanged)', async () => {
      const { estimateId, customerId } = await linkedFixture({});
      await EstimateConverter().convertEstimate(estimateId, { database: mockTransaction, ...convertOpts });
      const row = await reread(customerId);
      expect(row.billing_mode == null).toBe(true);
      expect(row.per_application_fee == null).toBe(true);
    });

    test('a DIFFERENT customer id (minted profile merged/repointed to an existing member) is NOT honored', async () => {
      const { estimateId, customerId } = await linkedFixture({});
      await EstimateConverter().convertEstimate(estimateId, {
        database: mockTransaction, ...convertOpts, createdCustomerId: randomUUID(),
      });
      const row = await reread(customerId);
      expect(row.billing_mode == null).toBe(true);
      expect(row.per_application_fee == null).toBe(true);
    });

    test('same id but billing_mode already stamped monthly_membership since the park is NOT honored and the lane is kept', async () => {
      const { estimateId, customerId } = await linkedFixture({ billing_mode: 'monthly_membership' });
      await EstimateConverter().convertEstimate(estimateId, {
        database: mockTransaction, ...convertOpts, createdCustomerId: customerId,
      });
      const row = await reread(customerId);
      expect(row.billing_mode).toBe('monthly_membership');
      expect(row.per_application_fee == null).toBe(true);
    });

    test('a legacy boolean customerCreatedAtAccept opt is ignored (status-quo predicate)', async () => {
      const { estimateId, customerId } = await linkedFixture({});
      await EstimateConverter().convertEstimate(estimateId, {
        database: mockTransaction, ...convertOpts, customerCreatedAtAccept: true,
      });
      const row = await reread(customerId);
      expect(row.billing_mode == null).toBe(true);
    });

    test('prepay_annual call site: the same-id exemption is honored there too (per_application + fee, never the NULL monthly lane); a different id is not', async () => {
      const prepayOpts = {
        ...convertOpts, billingTerm: 'prepay_annual', prepayInvoiceAmount: 180, allowFirstApplicationFallback: false,
      };
      const same = await linkedFixture({});
      await EstimateConverter().convertEstimate(same.estimateId, {
        database: mockTransaction, ...prepayOpts, createdCustomerId: same.customerId,
      });
      const sameRow = await reread(same.customerId);
      expect(sameRow.billing_mode).toBe('per_application');
      expect(Number(sameRow.per_application_fee)).toBe(PEST_PER_VISIT);

      const other = await linkedFixture({});
      await EstimateConverter().convertEstimate(other.estimateId, {
        database: mockTransaction, ...prepayOpts, createdCustomerId: randomUUID(),
      });
      const otherRow = await reread(other.customerId);
      expect(otherRow.billing_mode == null).toBe(true);
    });
  });

  describe('termite-annual sign-before-pay park', () => {
    // A solo plan: one recurring unit, the only shape annual prepay (and so the park) accepts. The row still quotes a
    // monthly total (monthly: 15 below), the figure a minted customer must NOT take as its monthly_rate.
    const TERMITE_PLAN_ROW = { name: 'Termite Bait Stations', service: 'termite_bait', annual: 250 };
    const termitePlan = (services) => ({
      commercialEstimatedPricing: true, // bypasses the slot requirement so the accept reaches the park
      result: {
        lineItems: [{ service: 'termite_bait', plan: 'annual_protection', annual: 250 }],
        recurring: { discount: 0, monthlyTotal: 15, services },
        oneTime: { items: [], membershipFee: 0 },
      },
    });
    const TERMITE_BUNDLE = termitePlan([TERMITE_PLAN_ROW]);
    const PEST_ROW = { name: 'Pest Control', service: 'pest_control', mo: 15, visitsPerYear: 4, perTreatment: PEST_PER_VISIT };
    const gates = ['GATE_TERMITE_ANNUAL_PLAN', 'GATE_CANCEL_FLOW_V2'];
    const savedGates = {};
    beforeAll(() => { gates.forEach((g) => { savedGates[g] = process.env[g]; process.env[g] = 'true'; }); });
    afterAll(() => { gates.forEach((g) => { if (savedGates[g] === undefined) delete process.env[g]; else process.env[g] = savedGates[g]; }); });
    // The Florida consumer notice is always on, and these fixtures are accepts by a customer the accept itself mints, who
    // has no notice to sign. The park is what these tests pin, so the notice reads as signed here; the notice has its own
    // suites (estimate-public-consumer-notice, estimate-consumer-notice).
    let noticeSpy;
    beforeEach(() => { noticeSpy = jest.spyOn(require('../services/estimate-consumer-notice'), 'consumerNoticeBlocksAccept').mockResolvedValue(false); });
    afterEach(() => { noticeSpy.mockRestore(); });

    test('the minted customer parks with monthly_rate NULL, is outside billing-cron\'s selection, and a second accept on that phone converts per_application', async () => {
      const first = await estimateFixture(mockTransaction, {
        estimateData: TERMITE_BUNDLE, monthly: 15, annual: 430,
      });
      const res = await putAccept(first.token, { paymentMethodPreference: 'prepay_annual' });
      const body = await res.clone().json();
      expect(res.status).toBe(200);
      const parkedEst = await mockTransaction('estimates').where({ id: first.estimateId }).first();
      expect(parkedEst.annual_plan_activation_status).toBe('awaiting_signature');
      const minted = await customerForEstimate(first.estimateId);
      expect(body).toBeTruthy();
      expect(minted.monthly_rate == null).toBe(true);
      expect(minted.billing_mode == null).toBe(true);

      // billing-cron's monthly sweep selection (services/billing-cron.js processMonthlyBilling)
      const swept = await mockTransaction('customers')
        .where({ active: true })
        .where('monthly_rate', '>', 0)
        .whereNull('service_paused_at')
        .whereNull('deleted_at')
        .where({ id: minted.id });
      expect(swept).toHaveLength(0);

      // A second accept in the park window phone-matches the minted profile
      // and must NOT read it as an existing monthly member.
      const second = await estimateFixture(mockTransaction, { phone: first.phone });
      expect((await putAccept(second.token)).status).toBe(200);
      const after = await customerForEstimate(second.estimateId);
      expect(after.id).toBe(minted.id);
      expect(after.billing_mode).toBe('per_application');
      expect(Number(after.per_application_fee)).toBe(PEST_PER_VISIT);
    });

    // Bundled with pest it is two recurring units. Activation (convertEstimate with activationRun) refuses a
    // multi-service prepay, so the plan must be refused here, before a park asks the customer to sign a plan that could
    // never activate: no prepay offer, a 400 at accept, no stamp and no minted customer.
    test('a termite annual plan bundled with pest is refused before it parks', async () => {
      const bundled = await estimateFixture(mockTransaction, {
        estimateData: termitePlan([TERMITE_PLAN_ROW, PEST_ROW]),
        monthly: 15,
        annual: 430,
      });
      const res = await putAccept(bundled.token, { paymentMethodPreference: 'prepay_annual' });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe('annual prepay is not available for this estimate');
      const row = await mockTransaction('estimates').where({ id: bundled.estimateId }).first();
      expect(row.annual_plan_activation_status == null).toBe(true);
      expect(row.customer_id == null).toBe(true);
    });

    // The mapped result (result.results.tmBait) keeps naming the annual plan after a recurring choice's pest-only
    // filter drops the termite row. With a priced one-time pest choice on the page, termite plus pest is still two
    // units: refused before a park, or one pest unit would park a termite agreement. No accept fixture here prices a
    // tier; acceptPrepayAvailable, which this route calls, pins the tier case (estimate-per-service-cadence.test.js).
    test('a mapped termite annual plan with pest and a priced one-time pest choice is refused before it parks', async () => {
      const mapped = termitePlan([TERMITE_PLAN_ROW, PEST_ROW]);
      mapped.result.results = { tmBait: { plan: 'annual_protection', annual: 250 } };
      mapped.result.oneTime = {
        total: 250, items: [{ service: 'one_time_pest', name: 'One-Time Pest Control', price: 250 }], membershipFee: 0,
      };
      const est = await estimateFixture(mockTransaction, {
        estimateData: mapped, monthly: 15, annual: 430, onetime: 250, showOneTimeOption: true,
      });
      const res = await putAccept(est.token, { paymentMethodPreference: 'prepay_annual' });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe('annual prepay is not available for this estimate');
      const row = await mockTransaction('estimates').where({ id: est.estimateId }).first();
      expect(row.annual_plan_activation_status == null).toBe(true);
      expect(row.customer_id == null).toBe(true);
    });

    // The plan's one unit must be the termite row: a mapped plan whose only recurring row is pest counts one unit, and
    // without this check accept would park a termite agreement for pest coverage.
    test('a mapped termite annual plan whose only recurring row is pest is refused before it parks', async () => {
      const mapped = termitePlan([PEST_ROW]);
      mapped.result.results = { tmBait: { plan: 'annual_protection', annual: 250 } };
      const est = await estimateFixture(mockTransaction, { estimateData: mapped, monthly: 15, annual: 180 });
      const res = await putAccept(est.token, { paymentMethodPreference: 'prepay_annual' });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe('annual prepay is not available for this estimate');
      const row = await mockTransaction('estimates').where({ id: est.estimateId }).first();
      expect(row.annual_plan_activation_status == null).toBe(true);
      expect(row.customer_id == null).toBe(true);
    });
  });

  describe('a yearly termite quote whose station setup is free', () => {
    const { generateEstimate } = require('../services/pricing-engine/estimate-engine');
    const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
    const { TERMITE } = require('../services/pricing-engine/constants');
    const TERMS = { waiveSetup: true, otherYearlyPrice: 240 };
    const originalPlan = { ...TERMITE.annualPlan };
    beforeEach(() => { Object.assign(TERMITE.annualPlan, { matchMinWithPest: 205, matchMinAlone: 235 }); });
    afterEach(() => { Object.assign(TERMITE.annualPlan, originalPlan); });
    const accept = async (terms, body = {}) => {
      const engineInputs = {
        homeSqFt: 2000, lotSqFt: 9000, stories: 1, propertyType: 'single_family',
        services: { termite: { system: 'trelona', plan: 'annual_monitoring' }, pest: { frequency: 'quarterly' } },
      };
      const engineResult = generateEstimate({ ...engineInputs, operatorTermiteTerms: terms });
      const result = mapV1ToLegacyShape(engineResult);
      const est = await estimateFixture(mockTransaction, {
        estimateData: { engineInputs, engineResult, result, ...(terms ? { operatorTermiteTerms: terms } : {}) },
        monthly: result.recurring.monthlyTotal, annual: result.recurring.monthlyTotal * 12, onetime: result.oneTime.total,
      });
      expect((await putAccept(est.token, body)).status).toBe(200);
      const { customer_id: customerId } = await mockTransaction('estimates').where({ id: est.estimateId }).first();
      const invoices = await mockTransaction('invoices').where({ customer_id: customerId });
      const lines = invoices.flatMap((invoice) => invoice.line_items);
      const pestVisit = result.recurring.services.find((row) => row.service === 'pest_control');
      return { result, invoices, lines, customerId, firstPest: Math.round(pestVisit.perTreatment * 90) / 100 };
    };

    test('accept bills the yearly fee and the first pest visit, with no setup, $0 or negative line, and it is counted once', async () => {
      const { result, invoices, lines, firstPest } = await accept(TERMS);
      expect(result.results.tmBait).toMatchObject({ annualFee: 240, setupFee: 0 });
      expect(invoices).toHaveLength(1);
      expect(Number(invoices[0].total)).toBeCloseTo(240 + firstPest, 2);
      for (const line of lines) {
        expect(Number(line.amount)).toBeGreaterThan(0);
        expect(line.description).not.toMatch(/setup|install/i);
      }
      const layer = require('../routes/admin-estimates').stack.find((l) => l.route?.path === '/termite-terms-accepted-count');
      const count = () => new Promise((resolve, reject) => {
        layer.route.stack[layer.route.stack.length - 1].handle({}, { json: resolve }, reject);
      });
      expect(await count()).toEqual({ homes: 1 });
      await accept(undefined);
      expect(await count()).toEqual({ homes: 1 });
    });

    test('terms posted with the accept of a regular quote change nothing', async () => {
      const { result, invoices, firstPest } = await accept(undefined, { operatorTermiteTerms: TERMS });
      expect(result.results.tmBait.annualFee).toBeGreaterThan(240);
      expect(Number(invoices[0].total)).toBeCloseTo(result.results.tmBait.annualFee + firstPest, 2);
    });
  });
});
