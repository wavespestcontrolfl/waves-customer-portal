/**
 * Multi-program recurring accept (B06 / B17) — ROUTE-LEVEL, real migrated
 * Postgres (real router, real EstimateConverter.convertEstimate).
 *
 * Bug this pins: a no-slot accept of MORE THAN ONE recurring service left
 * every auto-scheduled row (parents AND seeded follow-ups) unpriced.
 *   B06: an existing per-application customer adding a service completed the
 *        new service's visits at the customer's OLD single-plan fee.
 *   B17: a brand-new customer's whole schedule completed with no invoice and
 *        nobody was told.
 * Now every unit's follow-ups bill that unit's own quoted per-visit amount
 * (the accept route's per-service amounts); the parents stay unpriced on
 * purpose (the combined first-application invoice covers their first visit).
 * When the amounts cannot be matched to the units one-to-one, nothing is
 * priced by guess and the office is alerted (one bell per estimate).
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

// This file opens and accepts more quotes in a minute than one visitor may.
jest.mock('express-rate-limit', () => Object.assign(() => (_req, _res, next) => next(), { ipKeyGenerator: (ip) => ip }));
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
  notifyAdmin: jest.fn(async () => ({ id: 1 })),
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
// Real tagger helpers (the follow-up seeder classifies each child through it);
// only the outbound scheduling hook is stubbed.
jest.mock('../services/appointment-tagger', () => {
  const tagger = jest.requireActual('../services/appointment-tagger');
  tagger.onServiceScheduled = jest.fn(async () => ({}));
  return tagger;
});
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
  ...jest.requireActual('../services/estimate-membership-context'),
  buildEstimateMembershipContext: jest.fn(async () => ({})),
}));
// NOT mocked: '../services/payer' — DB-only (no network side effects), and
// several real callers (services/invoice.js's InvoiceService.create among
// them) destructure its resolved object directly, so a bare `null` stub
// throws inside the real invoice mint this suite needs to run for real.

const express = require('express');
const knex = require('knex');

suite('multi-program no-slot accept — per-unit follow-up pricing + office alert (B06 / B17)', () => {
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

  beforeEach(async () => {
    mockTransaction = await db.transaction();
    require('../services/notification-service').notifyAdmin.mockClear();
  });
  afterEach(async () => { await mockTransaction?.rollback(); mockTransaction = null; });
  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    await db?.destroy();
    await require('../models/db').destroy?.();
  });

  // Quarterly pest $45/visit + monthly mosquito $30/visit (synthetic).
  const PEST_PER_VISIT = 45;
  const MOSQUITO_PER_VISIT = 30;
  const pestLine = { name: 'Pest Control', service: 'pest_control', mo: 15, visitsPerYear: 4, perTreatment: PEST_PER_VISIT };
  const mosquitoLine = {
    name: 'Mosquito Control', service: 'mosquito', frequency: 'monthly', mo: 30, visitsPerYear: 12, perTreatment: MOSQUITO_PER_VISIT,
  };
  const dataFor = (services) => ({
    customerSelection: { frequency: 'quarterly' },
    setupFeeQuote: { amount: 0, waived: true },
    result: {
      totals: { year2mo: 45, year2: 540 },
      results: { pestTiers: [{ label: 'Quarterly', mo: 15, ann: 180, apps: 4, pa: PEST_PER_VISIT }] },
      recurring: { discount: 0, monthlyTotal: 45, grandTotal: 45, services },
      oneTime: { items: [], membershipFee: 0 },
    },
  });
  const MULTI_DATA = dataFor([pestLine, mosquitoLine]);
  const PEST_ONLY_DATA = dataFor([pestLine]);

  async function estimateFixture(trx, { estimateData = MULTI_DATA, linkedCustomer = null, monthly = 45, annual = 540 } = {}) {
    const estimateId = randomUUID();
    const token = randomUUID().replace(/-/g, '');
    const tag = estimateId.slice(0, 8);
    const phone = testPhone();
    if (linkedCustomer) await trx('customers').insert(linkedCustomer);
    await trx('estimates').insert({
      id: estimateId,
      customer_id: linkedCustomer ? linkedCustomer.id : null,
      status: 'sent',
      token,
      customer_name: 'Synthetic Multiunit',
      customer_phone: linkedCustomer ? linkedCustomer.phone : phone,
      customer_email: `qa-${tag}@example.com`,
      address: '123 Synthetic Ave, Bradenton, FL 34205',
      monthly_total: monthly,
      annual_total: annual,
      onetime_total: 0,
      waveguard_tier: 'Bronze',
      show_one_time_option: false,
      bill_by_invoice: false,
      category: 'RESIDENTIAL',
      estimate_data: JSON.stringify(estimateData),
    });
    return { estimateId, token };
  }

  const putAccept = (token, body = {}) => fetch(`${baseUrl}/api/estimates/${token}/accept`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  function perAppCustomer(overrides = {}) {
    const id = randomUUID();
    return {
      id,
      first_name: 'Synthetic',
      last_name: 'Peraplane',
      phone: `qa-${id.slice(0, 8)}`,
      email: `qa-${id.slice(0, 8)}@example.com`,
      active: true,
      pipeline_stage: 'active_customer',
      billing_mode: 'per_application',
      per_application_fee: 120,
      ...overrides,
    };
  }

  async function customerForEstimate(estimateId) {
    const est = await mockTransaction('estimates').where({ id: estimateId }).first();
    expect(est.customer_id).toBeTruthy();
    return mockTransaction('customers').where({ id: est.customer_id }).first();
  }

  // Parents (series heads) and their follow-up children, per service family.
  async function seriesRows(estimateId) {
    const rows = await mockTransaction('scheduled_services').where({ source_estimate_id: estimateId });
    const parents = rows.filter((r) => !r.recurring_parent_id);
    const bucket = (re) => {
      const parent = parents.find((p) => re.test(String(p.service_type)));
      return {
        parent,
        children: parent ? rows.filter((r) => String(r.recurring_parent_id) === String(parent.id)) : [],
      };
    };
    return { pest: bucket(/pest/i), mosquito: bucket(/mosquito/i), all: rows };
  }

  const unresolvedAlertCalls = (estimateId) => require('../services/notification-service').notifyAdmin.mock.calls
    .filter(([, , , options]) => options?.dedupeKey === `per-application-fee-unresolved:${estimateId}`);

  test('B17: a NEW customer accepting pest + mosquito with no slot gets every follow-up priced at its own quoted amount', async () => {
    const { estimateId, token } = await estimateFixture(mockTransaction);
    const res = await putAccept(token);
    expect(res.status).toBe(200);

    const { pest, mosquito } = await seriesRows(estimateId);
    expect(pest.parent).toBeTruthy();
    expect(mosquito.parent).toBeTruthy();
    // Parents stay unpriced on purpose: the combined first-application
    // invoice covers each program's first visit (the stamp verifies NULL).
    expect(pest.parent.estimated_price == null).toBe(true);
    expect(mosquito.parent.estimated_price == null).toBe(true);
    expect(pest.children.length).toBeGreaterThan(0);
    expect(mosquito.children.length).toBeGreaterThan(0);
    for (const child of pest.children) expect(Number(child.estimated_price)).toBe(PEST_PER_VISIT);
    for (const child of mosquito.children) expect(Number(child.estimated_price)).toBe(MOSQUITO_PER_VISIT);
    // Renewal anchor: auto-extend keeps billing the quoted per-visit amount.
    expect(Number(pest.parent.recurring_template_overrides?.anchored_split_per_visit)).toBe(PEST_PER_VISIT);
    expect(Number(mosquito.parent.recurring_template_overrides?.anchored_split_per_visit)).toBe(MOSQUITO_PER_VISIT);
    // No customer-level fee is invented, and nothing needs the office.
    const customer = await customerForEstimate(estimateId);
    expect(customer.per_application_fee == null).toBe(true);
    expect(unresolvedAlertCalls(estimateId)).toHaveLength(0);
  });

  test('B06: an EXISTING per-application customer adding mosquito bills the quoted amount, never the old fee', async () => {
    const existing = perAppCustomer();
    const { estimateId, token } = await estimateFixture(mockTransaction, { linkedCustomer: existing });
    const res = await putAccept(token);
    expect(res.status).toBe(200);

    const { mosquito, pest } = await seriesRows(estimateId);
    expect(mosquito.children.length).toBeGreaterThan(0);
    const { completionInvoiceAmount } = require('../services/billing-lane');
    for (const child of mosquito.children) {
      expect(Number(child.estimated_price)).toBe(MOSQUITO_PER_VISIT);
      // What completion bills for that visit, with the customer's real fee.
      expect(completionInvoiceAmount({
        estimatedPrice: child.estimated_price, isCallback: false, perApplicationBilling: true,
        perApplicationFee: 120, monthlyRate: null, billingMode: 'per_application',
      })).toBe(MOSQUITO_PER_VISIT);
    }
    for (const child of pest.children) expect(Number(child.estimated_price)).toBe(PEST_PER_VISIT);
    // Customer-level fee semantics unchanged for existing callers.
    const customer = await customerForEstimate(estimateId);
    expect(Number(customer.per_application_fee)).toBe(120);
    expect(unresolvedAlertCalls(estimateId)).toHaveLength(0);
  });

  test('single-unit accept is unchanged: the one series carries the plan amount and no alert is raised', async () => {
    const { estimateId, token } = await estimateFixture(mockTransaction, {
      estimateData: PEST_ONLY_DATA, monthly: 15, annual: 180,
    });
    expect((await putAccept(token)).status).toBe(200);
    const { pest } = await seriesRows(estimateId);
    expect(Number(pest.parent.estimated_price)).toBe(PEST_PER_VISIT);
    for (const child of pest.children) expect(Number(child.estimated_price)).toBe(PEST_PER_VISIT);
    const customer = await customerForEstimate(estimateId);
    expect(Number(customer.per_application_fee)).toBe(PEST_PER_VISIT);
    expect(unresolvedAlertCalls(estimateId)).toHaveLength(0);
  });

  // Owner 2026-12-22: the office sells 4 shrub visits a year (four_x). Real staff
  // quote, real page, real accept: 4 visits booked and one price everywhere.
  describe('an office 4x tree & shrub quote, accepted online', () => {
    const { TREE_SHRUB } = require('../services/pricing-engine/constants');
    const palmRate = { ...TREE_SHRUB.routinePalmCareReserve };
    beforeAll(() => { Object.assign(TREE_SHRUB.routinePalmCareReserve, { perPalmAnnual: 9, minutesPerPalmVisit: 1.5 }); });
    afterAll(() => { Object.assign(TREE_SHRUB.routinePalmCareReserve, palmRate); });

    // `both`: the staff tool's own request since 2026-12-28, saved with the raw engine lines a real save keeps.
    async function staffQuote(selectedServices, linkedCustomer = null, manualDiscount = null, preferences = undefined, { pick = 'four_x', both = false, member = false, raw = both, direct = false } = {}) {
      const { translateV2CallToV1Input } = require('../routes/property-lookup-v2');
      const { generateEstimate } = require('../services/pricing-engine');
      const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
      const profile = {
        address: '123 Synthetic Ave', propertyType: 'single_family', category: 'residential', homeSqFt: 2000, lotSqFt: 9000, stories: 1, footprint: 2000,
        serviceZone: 'A', shrubDensity: 'MODERATE', treeDensity: 'MODERATE', landscapeComplexity: 'MODERATE', pool: 'NO', poolCage: 'NO',
        hasLargeDriveway: false, nearWater: 'NO', estimatedBedAreaSf: 1400, bedAreaSource: 'manual', estimatedTreeCount: 3, estimatedPalmCount: 4,
      };
      const engineRequest = { profile, selectedServices, options: { treeShrubTier: pick, ...(both ? { treeShrubOfferFourAndSix: true } : {}), treeCount: 3, palmCount: 4, lawnFreq: 9, manualDiscount } };
      const engineInputs = translateV2CallToV1Input(profile, selectedServices, engineRequest.options);
      if (direct) {
        const { withBothShrubPrograms, bothShrubProgramsSaved } = require('../services/pricing-engine/new-tree-shrub-offer');
        const { offerFourAndSix: _staffTool, ...treeShrub } = engineInputs.services.treeShrub;
        engineInputs.services = withBothShrubPrograms({ ...engineInputs.services, treeShrub });
        engineInputs.measuredTurfSf = 4500; // a lawn sized by a guess is held for the office
        if (member) Object.assign(engineInputs, { priorQualifyingServices: ['pest_control'], recurringCustomer: true });
        const priced = generateEstimate({ ...engineInputs, ...(manualDiscount ? { manualDiscount } : {}) });
        return estimateFixture(mockTransaction, {
          linkedCustomer,
          estimateData: { engineInputs, engineResult: priced, ...bothShrubProgramsSaved(priced), ...(member ? { priorQualifyingServices: ['pest_control'] } : {}), ...(manualDiscount ? { operatorPriceAdjustment: manualDiscount } : {}), setupFeeQuote: { amount: 0, waived: true } },
          monthly: priced.summary.recurringMonthlyAfterDiscount, annual: priced.summary.recurringAnnualAfterDiscount,
        });
      }
      const engineResult = generateEstimate({ ...engineInputs, ...(member ? { priorQualifyingServices: ['pest_control'], recurringCustomer: true } : {}) });
      const result = mapV1ToLegacyShape(engineResult);
      return estimateFixture(mockTransaction, {
        linkedCustomer,
        estimateData: { engineRequest, result, ...(raw ? { engineResult } : {}), setupFeeQuote: { amount: 0, waived: true }, ...(preferences ? { preferences } : {}) },
        monthly: result.recurring.grandTotal, annual: result.recurring.annualAfterDiscount,
      });
    }

    async function shrubVisits(estimateId, serviceKey = 'tree_shrub_quarterly') {
      const quarterly = await mockTransaction('services').where({ service_key: serviceKey }).first('id');
      const rows = await mockTransaction('scheduled_services').where({ source_estimate_id: estimateId, service_id: quarterly.id }).orderBy('scheduled_date');
      const days = rows.map((row) => new Date(row.scheduled_date).getTime() / 86400000);
      return { rows, gaps: days.slice(1).map((day, i) => Math.round(day - days[i])) };
    }

    // Sending freezes the page's price list on the quote; the link serves that copy from then on.
    async function freezeSentPage(estimateId) {
      const { buildPricingBundle } = require('../routes/estimate-public');
      const row = await mockTransaction('estimates').where({ id: estimateId }).first();
      const pricingBundle = JSON.parse(JSON.stringify(await buildPricingBundle(row)));
      await mockTransaction('estimates').where({ id: estimateId })
        .update({ estimate_data: JSON.stringify({ ...row.estimate_data, sendSnapshot: { version: 1, pricingBundle } }) });
    }

    async function acceptOnline(selectedServices, pestCadence, manualDiscount = null, preferences = undefined, { choose, picks = {}, sent = false, ...offer } = {}) {
      const { estimateId, token } = await staffQuote(selectedServices, null, manualDiscount, preferences, offer);
      if (sent) await freezeSentPage(estimateId);
      const page = await (await fetch(`${baseUrl}/api/estimates/${token}/data`)).json();
      // What the page sends: its pest cadence, and each picker's own default program unless the customer moved it.
      const [combo] = page.pricing.serviceCadenceCombos || [];
      const serviceCadences = combo && Object.fromEntries(Object.keys(combo.selection).filter((key) => key !== 'pest_control')
        .map((key) => [key, page.pricing.services.find((section) => section.key === key).defaultFrequencyKey]));
      if (choose && serviceCadences) serviceCadences.tree_shrub = choose;
      Object.assign(serviceCadences || {}, picks);
      const selectedFrequency = pestCadence || (serviceCadences ? undefined : choose);
      const res = await putAccept(token, { ...(selectedFrequency ? { selectedFrequency } : {}), ...(serviceCadences ? { serviceCadences } : {}) });
      const body = await res.json();
      expect([res.status, body.error]).toEqual([200, undefined]);
      const customer = await customerForEstimate(estimateId);
      return { page, body, customer, estimateId, invoices: await mockTransaction('invoices').where({ customer_id: customer.id }) };
    }

    // $489.00 a year before the bundle discount; 10% off with lawn is $440.10, 15% off with pest too is $415.65.
    test.each([
      ['shrubs alone', ['TREE_SHRUB'], undefined, 122.25],
      ['lawn + shrubs', ['LAWN', 'TREE_SHRUB'], undefined, 110.03],
      ['pest + lawn + shrubs', ['PEST', 'LAWN', 'TREE_SHRUB'], 'quarterly', 103.91],
      ['pest every 2 months + lawn + shrubs', ['PEST', 'LAWN', 'TREE_SHRUB'], 'bi_monthly', 103.91],
    ])('%s: the page price, the 4 booked visits and the first bill agree', async (_name, selected, pestCadence, perVisit) => {
      const { page, body, customer, estimateId, invoices } = await acceptOnline(selected, pestCadence);

      // The page: one shrub program, 4 visits, no other shrub choice.
      const section = page.pricing.services.find((entry) => entry.key === 'tree_shrub');
      expect(section.frequencies.map((entry) => [entry.key, entry.label, entry.visitsPerYear, entry.perTreatment]))
        .toEqual([['four_x', 'Quarterly (4 visits)', 4, perVisit]]);

      // The schedule: 4 visits, about 90 days apart, whatever the pest cadence is.
      const { rows, gaps } = await shrubVisits(estimateId);
      expect(rows).toHaveLength(4);
      for (const gap of gaps) expect(Math.abs(gap - 91)).toBeLessThanOrEqual(7);
      expect(rows.slice(1).map((row) => Number(row.estimated_price))).toEqual([perVisit, perVisit, perVisit]);

      // The first bill: shrubs alone bill when the first visit is completed; a bundle gets one first-visit invoice now.
      if (selected.length === 1) {
        const { completionInvoiceAmount } = require('../services/billing-lane');
        expect(completionInvoiceAmount({
          estimatedPrice: rows[0].estimated_price, isCallback: false, perApplicationBilling: true,
          perApplicationFee: customer.per_application_fee, monthlyRate: customer.monthly_rate, billingMode: customer.billing_mode,
        })).toBe(perVisit);
      } else {
        const chosen = page.pricing.frequencies.find((entry) => entry.key === (pestCadence || 'quarterly'));
        const firstVisit = chosen.perServiceTreatments.map((line) => [line.service, line.displayPrice]);
        expect(firstVisit).toContainEqual(['tree_shrub', perVisit]);
        const shown = Math.round(firstVisit.reduce((sum, [, price]) => sum + price * 100, 0)) / 100;
        expect(invoices.map((invoice) => Number(invoice.total))).toEqual([shown]);
        expect(body.invoiceAmount).toBe(shown);
      }
    });

    // Owner 2026-12-30: every visit count shows, with or without pest. What the customer picks is what is booked
    // and billed: the page's price for each service, its visits, and the first bill.
    test.each([
      ['lawn 12 + shrubs 4', ['LAWN', 'TREE_SHRUB'], { lawn_care: 'premium', tree_shrub: 'four_x' }, { lawn_care_monthly: 12, tree_shrub_quarterly: 4 }, false],
      ['lawn 12 + shrubs 6, made outside the staff tool', ['LAWN', 'TREE_SHRUB'], { lawn_care: 'premium', tree_shrub: 'standard' }, { lawn_care_monthly: 12, tree_shrub_program: 6 }, true],
      ['lawn 12 + mosquito 9', ['LAWN', 'MOSQUITO'], { lawn_care: 'premium', mosquito: 'seasonal9' }, { lawn_care_monthly: 12, mosquito_seasonal: 9 }, false],
      ['lawn 12 + shrubs 4, 10% off', ['LAWN', 'TREE_SHRUB'], { lawn_care: 'premium', tree_shrub: 'four_x' }, { lawn_care_monthly: 12, tree_shrub_quarterly: 4 }, false, { type: 'PERCENT', value: 10 }],
    ])('without pest, the customer picks each service: %s', async (_name, selected, picks, booked, direct, discount = null) => {
      const { page, body, estimateId, invoices } = await acceptOnline(selected, undefined, discount, undefined, { pick: 'standard', both: true, picks, direct });
      const combo = page.pricing.serviceCadenceCombos.find((entry) => Object.entries(picks).every(([key, tier]) => entry.selection[key] === tier));
      const credit = discount ? 1 - discount.value / 100 : 1;
      const shown = Object.fromEntries(combo.perServiceTreatments.map((line) => [line.service, line.displayPrice * credit]));

      const visits = await mockTransaction('scheduled_services').join('services', 'services.id', 'scheduled_services.service_id')
        .where({ source_estimate_id: estimateId }).select('services.service_key', 'services.category', 'scheduled_services.estimated_price').orderBy('scheduled_date');
      const count = {};
      visits.forEach((visit) => { count[visit.service_key] = (count[visit.service_key] || 0) + 1; });
      expect(Object.keys(count).sort()).toEqual(Object.keys(booked).sort());
      for (const [key, sold] of Object.entries(booked)) {
        // Mosquito keeps to its own calendar: its first year can hold one visit fewer, on a mosquito-only quote too.
        if (key.startsWith('mosquito')) expect([sold - 1, sold]).toContain(count[key]);
        else expect([key, count[key]]).toEqual([key, sold]);
        const later = [...new Set(visits.filter((visit) => visit.service_key === key).slice(1).map((visit) => Number(visit.estimated_price)))];
        expect(later).toHaveLength(1);
        expect(Math.abs(later[0] - shown[Object.keys(shown).find((service) => key.startsWith(service.split('_')[0]))])).toBeLessThan(0.02);
      }
      expect(invoices).toHaveLength(1);
      expect(Math.abs(Number(invoices[0].total) - Object.values(shown).reduce((sum, price) => sum + price, 0))).toBeLessThan(0.02);
      expect(body.invoiceAmount).toBe(Number(invoices[0].total));

      const saved = await mockTransaction('estimates').where({ id: estimateId }).first();
      expect([Number(saved.monthly_total), Number(saved.annual_total)]).toEqual([combo.monthly, combo.annual]);
      expect([saved.estimate_data.result.recurring.grandTotal, saved.estimate_data.result.recurring.annualAfterDiscount]).toEqual([combo.monthly, combo.annual]);
    });

    // Owner 2026-12-28: a staff quote offers 4 and 6 visits and the customer picks. Whichever program staff
    // picked first, the one accepted is booked at its own visits, service, price and first bill.
    describe('a staff quote offering 4 and 6 visits', () => {
      const PROGRAM = {
        four_x: { label: 'Quarterly (4 visits)', serviceKey: 'tree_shrub_quarterly', visits: 4, daysApart: 91 },
        standard: { label: 'Bi-monthly (6 visits)', serviceKey: 'tree_shrub_program', visits: 6, daysApart: 61 },
      };
      const off = (value) => ({ type: 'PERCENT', value });
      const SHAPES = [
        ['shrubs alone', ['TREE_SHRUB'], undefined, null, { four_x: 122.25, standard: 95.83 }],
        ['shrubs alone, 10% off', ['TREE_SHRUB'], undefined, off(10), { four_x: 110.03, standard: 86.25 }],
        ['lawn + shrubs', ['LAWN', 'TREE_SHRUB'], undefined, null, { four_x: 110.03, standard: 86.25 }],
        ['lawn + shrubs, $50 off', ['LAWN', 'TREE_SHRUB'], undefined, { type: 'FIXED', value: 50 }, { four_x: 110.03, standard: 86.25 }],
        ['pest + lawn + shrubs', ['PEST', 'LAWN', 'TREE_SHRUB'], 'quarterly', null, { four_x: 103.91, standard: 81.46 }],
        ['pest + lawn + shrubs, 7% off', ['PEST', 'LAWN', 'TREE_SHRUB'], 'quarterly', off(7), { four_x: 103.91, standard: 81.46 }],
        // The engine marks this one capped when its cents round down. The first bill still takes the 10%.
        ['pest + lawn + shrubs, 10% off', ['PEST', 'LAWN', 'TREE_SHRUB'], 'quarterly', off(10), { four_x: 103.91, standard: 81.46 }],
      ];
      const CASES = SHAPES.flatMap(([name, ...shape]) => ['standard', 'four_x'].flatMap((pick) => ['standard', 'four_x']
        .map((choose) => [`${name}: staff pick ${PROGRAM[pick].visits}, customer takes ${PROGRAM[choose].visits}`, pick, choose, ...shape])));

      test.each(CASES)('%s', async (_name, pick, choose, selected, pestCadence, discount, prices) => {
        const { page, body, customer, estimateId, invoices } = await acceptOnline(selected, pestCadence, discount, undefined, { pick, both: true, choose });
        const program = PROGRAM[choose];

        // The page offers both, the staff pick first in the picker.
        const section = page.pricing.services.find((entry) => entry.key === 'tree_shrub');
        expect(section.frequencies.map((entry) => [entry.key, entry.label, entry.visitsPerYear, entry.perTreatment]))
          .toEqual(['four_x', 'standard'].map((key) => [key, PROGRAM[key].label, PROGRAM[key].visits, prices[key]]));
        expect(section.defaultFrequencyKey).toBe(pick);

        // The schedule is the accepted program's, under its own service, at its own price.
        const { rows, gaps } = await shrubVisits(estimateId, program.serviceKey);
        expect(rows).toHaveLength(program.visits);
        for (const gap of gaps) expect(Math.abs(gap - program.daysApart)).toBeLessThanOrEqual(7);
        const other = PROGRAM[choose === 'four_x' ? 'standard' : 'four_x'];
        expect((await shrubVisits(estimateId, other.serviceKey)).rows).toHaveLength(0);

        // The price on the page is the first bill, and every later visit bills the same.
        const later = [...new Set(rows.slice(1).map((row) => Number(row.estimated_price)))];
        if (selected.length === 1) {
          const { completionInvoiceAmount } = require('../services/billing-lane');
          expect(completionInvoiceAmount({
            estimatedPrice: rows[0].estimated_price, isCallback: false, perApplicationBilling: true,
            perApplicationFee: customer.per_application_fee, monthlyRate: customer.monthly_rate, billingMode: customer.billing_mode,
          })).toBe(prices[choose]);
          expect(later).toEqual([prices[choose]]);
        } else {
          const combo = page.pricing.serviceCadenceCombos.find((entry) => entry.selection.tree_shrub === choose
            && (!pestCadence || (entry.selection.pest_control === pestCadence && entry.selection.lawn_care === 'enhanced')));
          const lines = combo.perServiceTreatments.map((line) => [line.service, line.displayPrice]);
          expect(lines).toContainEqual(['tree_shrub', prices[choose]]);
          const shown = lines.reduce((sum, [, price]) => sum + price, 0);
          // A dollar discount on a bundle is not taken off the visits, on a one-program quote either.
          const credit = discount?.type === 'PERCENT' ? 1 - discount.value / 100 : 1;
          expect(invoices).toHaveLength(1);
          expect(Math.abs(Number(invoices[0].total) - shown * credit)).toBeLessThan(0.02);
          expect(body.invoiceAmount).toBe(Number(invoices[0].total));
          expect(later).toHaveLength(1);
          expect(Math.abs(later[0] - prices[choose] * credit)).toBeLessThan(0.02);
        }

        // Nothing saved on the accepted quote still describes the other program.
        const { estimate_data: saved } = await mockTransaction('estimates').where({ id: estimateId }).first();
        const line = saved.engineResult.lineItems.find((item) => item.service === 'tree_shrub');
        expect(line).toMatchObject({ tier: choose, visitsPerYear: program.visits });
        expect(saved.engineRequest.options.treeShrubTier).toBe(choose);
        const { retiredTreeShrubRequoteNeeded } = require('../routes/estimate-public');
        expect(retiredTreeShrubRequoteNeeded(saved)).toBe(false);
      });

      test.each([
        ['shrubs alone', ['TREE_SHRUB'], undefined, 122.25],
        ['pest + lawn + shrubs', ['PEST', 'LAWN', 'TREE_SHRUB'], 'quarterly', 103.91],
      ])('once sent, the frozen page still takes either program: %s', async (_name, selected, pestCadence, perVisit) => {
        const { page, estimateId } = await acceptOnline(selected, pestCadence, null, undefined, { pick: 'standard', both: true, choose: 'four_x', sent: true });
        expect(page.pricing.services.find((entry) => entry.key === 'tree_shrub').frequencies.map((entry) => entry.key)).toEqual(['four_x', 'standard']);
        const { rows } = await shrubVisits(estimateId);
        expect(rows).toHaveLength(4);
        expect(Number(rows[1].estimated_price)).toBe(perVisit);
      });

      test.each([
        ['4 visits', 'four_x', ['LAWN', 'TREE_SHRUB'], undefined, 110.03],
        ['4 visits', 'four_x', ['PEST', 'LAWN', 'TREE_SHRUB'], 'quarterly', 103.91],
        ['6 visits', 'standard', ['PEST', 'LAWN', 'TREE_SHRUB'], 'quarterly', 81.46],
      ])('a quote sent earlier with only %s keeps its one program and accepts at it', async (_name, pick, selected, pestCadence, perVisit) => {
        const { page, estimateId } = await acceptOnline(selected, pestCadence, null, undefined, { pick, sent: true });
        expect(page.pricing.services.find((entry) => entry.key === 'tree_shrub').frequencies.map((entry) => [entry.key, entry.perTreatment])).toEqual([[pick, perVisit]]);
        expect((await shrubVisits(estimateId, PROGRAM[pick].serviceKey)).rows).toHaveLength(PROGRAM[pick].visits);
      });

      // A member adding shrubs alone sees and pays 6 visits at the regular price, as on a 6-visit quote,
      // and 4 visits at the member price, as on a 4-visit quote.
      test.each([
        ['4 visits', 'standard', 'four_x', 110.03], ['6 visits', 'four_x', 'standard', 95.83],
      ])('a member adding shrubs pays what a one-program quote charges: %s', async (_name, pick, choose, perVisit) => {
        for (const offer of [{ pick: choose, raw: true }, { pick, both: true, choose }]) {
          const { page, customer, estimateId } = await acceptOnline(['TREE_SHRUB'], undefined, null, undefined, { ...offer, member: true });
          expect(page.pricing.services[0].frequencies.find((entry) => entry.key === choose).perTreatment).toBe(perVisit);
          const { rows } = await shrubVisits(estimateId, PROGRAM[choose].serviceKey);
          expect(rows.map((row) => Number(row.estimated_price))).toEqual(Array(PROGRAM[choose].visits).fill(perVisit));
          expect(Number(customer.per_application_fee)).toBe(perVisit);
        }
      });

      // Owner 2026-12-29: every new quote. Website, Ask Waves, call and lead quotes save the engine request
      // itself, with no staff tool request, and the 6-visit program first.
      test.each(SHAPES.flatMap(([name, ...shape]) => (shape[2] ? [] : ['standard', 'four_x'].map((choose) => [`${name}: customer takes ${PROGRAM[choose].visits}`, choose, ...shape])))
      )('a quote made outside the staff tool: %s', async (_name, choose, selected, pestCadence, _discount, prices) => {
        const { page, body, customer, estimateId, invoices } = await acceptOnline(selected, pestCadence, null, undefined, { pick: 'standard', both: true, choose, direct: true });
        const section = page.pricing.services.find((entry) => entry.key === 'tree_shrub');
        expect(section.frequencies.map((entry) => [entry.key, entry.perTreatment])).toEqual([['four_x', prices.four_x], ['standard', prices.standard]]);
        expect(section.defaultFrequencyKey).toBe('standard');
        const { rows } = await shrubVisits(estimateId, PROGRAM[choose].serviceKey);
        expect(rows).toHaveLength(PROGRAM[choose].visits);
        expect([...new Set(rows.slice(1).map((row) => Number(row.estimated_price)))]).toEqual([prices[choose]]);
        const { completionInvoiceAmount } = require('../services/billing-lane');
        const firstBill = selected.length === 1
          ? completionInvoiceAmount({
            estimatedPrice: rows[0].estimated_price, isCallback: false, perApplicationBilling: true,
            perApplicationFee: customer.per_application_fee, monthlyRate: customer.monthly_rate, billingMode: customer.billing_mode,
          })
          : Number(invoices[0].total);
        const combo = (page.pricing.serviceCadenceCombos || []).find((entry) => entry.selection.tree_shrub === choose
          && (!pestCadence || (entry.selection.pest_control === pestCadence && entry.selection.lawn_care === 'enhanced')));
        const shown = combo ? combo.perServiceTreatments.reduce((sum, line) => sum + line.displayPrice, 0) : prices[choose];
        expect(firstBill).toBeCloseTo(shown, 2);
        if (combo) expect(body.invoiceAmount).toBe(firstBill);
        const { estimate_data: saved } = await mockTransaction('estimates').where({ id: estimateId }).first();
        expect(saved.engineResult.lineItems.find((item) => item.service === 'tree_shrub')).toMatchObject({ tier: choose, visitsPerYear: PROGRAM[choose].visits });
        expect(saved.engineInputs.services.treeShrub).toMatchObject({ tier: choose, offerFourAndSix: true });
      });

      // The member discount was on these quotes before they offered 4 visits: 6 visits must not lose it.
      test.each([
        ['6 visits', 'standard', null, 86.25],
        ['4 visits', 'four_x', null, 110.03],
        ['6 visits, 10% off', 'standard', off(10), 77.63],
        ['4 visits, 10% off', 'four_x', off(10), 99.02],
      ])('a member adding shrubs on a quote made outside the staff tool: %s', async (_name, choose, discount, perVisit) => {
        const { page, customer, estimateId } = await acceptOnline(['TREE_SHRUB'], undefined, discount, undefined, { pick: 'standard', both: true, choose, direct: true, member: true });
        expect(page.pricing.services[0].frequencies.find((entry) => entry.key === choose).perTreatment).toBe(perVisit);
        const { rows } = await shrubVisits(estimateId, PROGRAM[choose].serviceKey);
        expect(rows.map((row) => Number(row.estimated_price))).toEqual(Array(PROGRAM[choose].visits).fill(perVisit));
        expect(Number(customer.per_application_fee)).toBe(perVisit);
      });

      test('an accept that names no shrub program books the one staff picked', async () => {
        const { token, estimateId } = await staffQuote(['TREE_SHRUB'], null, null, undefined, { pick: 'standard', both: true });
        expect((await putAccept(token, {})).status).toBe(200);
        expect((await shrubVisits(estimateId, 'tree_shrub_program')).rows).toHaveLength(6);
      });
    });

    // Staff booking the open quote by hand and the customer accepting it online land on one price.
    test.each([
      ['shrubs alone', ['TREE_SHRUB'], null, null],
      ['shrubs alone, 10% off', ['TREE_SHRUB'], { type: 'PERCENT', value: 10 }, null],
      ['shrubs alone, $50 off', ['TREE_SHRUB'], { type: 'FIXED', value: 50 }, null],
      ['lawn + shrubs', ['LAWN', 'TREE_SHRUB'], null, null],
      ['lawn + shrubs, 10% off', ['LAWN', 'TREE_SHRUB'], { type: 'PERCENT', value: 10 }, null],
      ['pest + shrubs, both pest extras declined', ['PEST', 'TREE_SHRUB'], null, { interior_spray: false, exterior_sweep: false }],
    ])('%s: staff booking fills in what an online accept books', async (_name, selected, manualDiscount, preferences) => {
      const { scheduleLinesFromEstimate, priceLikeOnlineAccept, indexServicesForSchedule } = require('../routes/admin-customers')._private;
      const { estimateId: openId } = await staffQuote(selected, null, manualDiscount, preferences);
      const open = await mockTransaction('estimates').where({ id: openId }).first();
      const index = indexServicesForSchedule(await mockTransaction('services').where({ is_active: true }));
      const lines = await priceLikeOnlineAccept(open, scheduleLinesFromEstimate(open, index));

      const { estimateId, invoices, customer } = await acceptOnline(selected, selected.includes('PEST') ? 'quarterly' : undefined, manualDiscount, preferences);
      const { rows } = await shrubVisits(estimateId);
      const shrubs = lines.find((line) => line.officeFourVisit);
      expect(lines.map((line) => line.perApplicationPrice)).toEqual(lines.map((line) => line.price));
      expect(rows.slice(1).map((row) => Number(row.estimated_price))).toEqual([shrubs.price, shrubs.price, shrubs.price]);
      const firstVisit = Math.round(lines.reduce((sum, line) => sum + line.price * 100, 0)) / 100;
      expect(selected.length === 1 ? Number(customer.per_application_fee) : Number(invoices[0].total)).toBe(firstVisit);
      // The year at these prices is the year the office saved, the staff discount included (cents of rounding a visit).
      const saved = open.estimate_data.result.recurring;
      const year = lines.reduce((sum, line) => sum + line.price * saved.services.find((svc) => svc.name === line.estimateLabel).visitsPerYear, 0);
      if (!preferences) expect(Math.abs(year - saved.annualAfterDiscount)).toBeLessThan(0.2);
    });

    // No certain visit price: a dollar discount on a bundle is a plan-level credit, and an online accept may have picked another program.
    test('a bundle with $50 off, and a quote already accepted online, leave the visit prices blank for staff', async () => {
      const { scheduleLinesFromEstimate, priceLikeOnlineAccept, indexServicesForSchedule } = require('../routes/admin-customers')._private;
      const prices = async (estimateId) => {
        const row = await mockTransaction('estimates').where({ id: estimateId }).first();
        return (await priceLikeOnlineAccept(row, scheduleLinesFromEstimate(row, indexServicesForSchedule([])))).map((line) => line.price);
      };
      expect(await prices((await staffQuote(['LAWN', 'TREE_SHRUB'], null, { type: 'FIXED', value: 50 })).estimateId)).toEqual([null, null]);
      expect(await prices((await acceptOnline(['PEST', 'TREE_SHRUB'], 'bi_monthly')).estimateId)).toEqual([null, null]);
    });

    test('a one-time service on the quote is booked at its discounted price', async () => {
      const { scheduleLinesFromEstimate, priceLikeOnlineAccept, indexServicesForSchedule } = require('../routes/admin-customers')._private;
      const { estimateId } = await staffQuote(['TREE_SHRUB', 'OT_MOSQUITO'], null, { type: 'PERCENT', value: 10 });
      const row = await mockTransaction('estimates').where({ id: estimateId }).first();
      const lines = scheduleLinesFromEstimate(row, indexServicesForSchedule([]));
      const [oneTime] = lines.filter((line) => line.source === 'one_time');
      const booked = (await priceLikeOnlineAccept(row, lines)).find((line) => line.source === 'one_time').price;
      expect(booked).toBeLessThan(oneTime.price);
      expect(booked).toBe(oneTime.acceptedOneTimePrice);
    });

    test('when the visit prices cannot be read, staff get blanks, not a guess', async () => {
      const { scheduleLinesFromEstimate, priceLikeOnlineAccept, indexServicesForSchedule } = require('../routes/admin-customers')._private;
      const { estimateId } = await staffQuote(['LAWN', 'TREE_SHRUB']);
      const row = await mockTransaction('estimates').where({ id: estimateId }).first();
      const lines = scheduleLinesFromEstimate(row, indexServicesForSchedule([]));
      const priced = await priceLikeOnlineAccept({ ...row, id: randomUUID() }, lines);
      expect(priced.map((line) => line.price)).toEqual([null, null]);
      expect(priced.map((line) => line.oneFirstBill)).toEqual([false, false]);
      const estimate_data = { ...row.estimate_data, firstVisitDiscount: { amount: 100, internalReason: 'test' } };
      expect((await priceLikeOnlineAccept({ ...row, estimate_data }, lines)).map((line) => line.oneFirstBill)).toEqual([true, true]);
    });

    // "Mark won" never books visits itself: the office books them next, and the accepted quote vouches for the quarterly row.
    test('the office marks it won: accepted, and it vouches for the quarterly service the visits are booked on', async () => {
      const customer = perAppCustomer({ billing_mode: null, per_application_fee: null, pipeline_stage: 'lead' });
      const { estimateId } = await staffQuote(['LAWN', 'TREE_SHRUB'], customer);
      await require('../services/estimate-manual-acceptance').markEstimateManuallyAccepted({
        estimateId, database: mockTransaction, leadLinkService: { markLinkedLeadEstimateAccepted: jest.fn(), resolveLinkedLeadWon: jest.fn() },
      });
      const accepted = await mockTransaction('estimates').where({ id: estimateId }).first();
      expect(accepted.status).toBe('accepted');
      const { retiredSaleKeysVouchedByAcceptedEstimate } = require('../routes/admin-schedule')._test;
      expect([...retiredSaleKeysVouchedByAcceptedEstimate(accepted)]).toEqual(['tree_shrub_quarterly']);
    });
  });

  describe('converter: amounts that cannot be matched one-to-one price nothing and alert the office once', () => {
    const EstimateConverter = () => require('../services/estimate-converter');
    const convertOpts = {
      skipSetupInvoice: true, autoSendInvoice: false, skipMembershipEmail: true,
    };
    const rowAmounts = [
      { service: 'pest_control', name: 'Pest Control', amount: PEST_PER_VISIT },
      { service: 'mosquito', name: 'Mosquito Control', amount: MOSQUITO_PER_VISIT },
    ];

    async function acceptedFixture(customer = null) {
      const fx = await estimateFixture(mockTransaction, { linkedCustomer: customer });
      await mockTransaction('estimates').where({ id: fx.estimateId }).update({ status: 'accepted', accepted_at: new Date() });
      return fx;
    }

    test('B17: a new customer with no route amounts — rows stay unpriced and ONE bell is raised (fires inline, deduped per estimate)', async () => {
      const customer = perAppCustomer({ billing_mode: null, per_application_fee: null, pipeline_stage: 'lead' });
      const { estimateId } = await acceptedFixture(customer);
      await EstimateConverter().convertEstimate(estimateId, {
        database: mockTransaction, ...convertOpts, createdCustomerId: customer.id,
      });
      const { pest, mosquito } = await seriesRows(estimateId);
      expect(pest.parent).toBeTruthy();
      expect(pest.children.length).toBeGreaterThan(0);
      expect(mosquito.children.length).toBeGreaterThan(0);
      for (const row of [pest.parent, mosquito.parent, ...pest.children, ...mosquito.children]) {
        expect(row.estimated_price == null).toBe(true);
      }
      const calls = unresolvedAlertCalls(estimateId);
      expect(calls).toHaveLength(1);
      const [type, title, body, options] = calls[0];
      expect(type).toBe('billing');
      expect(title.startsWith('Billing — ')).toBe(true);
      expect(`${title} ${body}`).toMatch(/no invoice|no per-application price/i);
      expect(options.bell).toBe(true);
      expect(options.link).toBe(`/admin/customers?customerId=${customer.id}`);
      // Canonical eight-part stamp (docs/admin-notifications.md).
      expect(options.metadata).toMatchObject({
        area: 'Billing', severity: 'needs-you', who: 'person',
        subject: { type: 'estimate', id: String(estimateId) }, doneWhen: 'per_application_price_set',
      });
      expect(options.metadata.scheduledServiceIds).toEqual(expect.arrayContaining([pest.parent.id, mosquito.parent.id]));
    });

    test('B06: an existing per-application customer with no route amounts — the office is told the old fee would bill; the fee is untouched', async () => {
      const customer = perAppCustomer();
      const { estimateId } = await acceptedFixture(customer);
      await EstimateConverter().convertEstimate(estimateId, { database: mockTransaction, ...convertOpts });
      const { mosquito } = await seriesRows(estimateId);
      expect(mosquito.children.length).toBeGreaterThan(0);
      for (const child of mosquito.children) expect(child.estimated_price == null).toBe(true);
      const calls = unresolvedAlertCalls(estimateId);
      expect(calls).toHaveLength(1);
      expect(`${calls[0][1]} ${calls[0][2]}`).toMatch(/existing/i);
      expect(`${calls[0][1]} ${calls[0][2]}`).toContain('$120.00');
    });

    test('deferred callers get the payload back (not fired) and the route-rows path prices every unit with NO alert', async () => {
      const customer = perAppCustomer();
      const withoutRows = await acceptedFixture(customer);
      const unresolved = await EstimateConverter().convertEstimate(withoutRows.estimateId, {
        database: mockTransaction, ...convertOpts, deferCommercialScheduleNotification: true,
      });
      expect(unresolved.perApplicationFeeNotification?.options?.dedupeKey)
        .toBe(`per-application-fee-unresolved:${withoutRows.estimateId}`);
      expect(unresolvedAlertCalls(withoutRows.estimateId)).toHaveLength(0);

      const other = perAppCustomer();
      const withRows = await acceptedFixture(other);
      const priced = await EstimateConverter().convertEstimate(withRows.estimateId, {
        database: mockTransaction, ...convertOpts, deferCommercialScheduleNotification: true,
        firstApplicationRowAmounts: rowAmounts,
      });
      expect(priced.perApplicationFeeNotification == null).toBe(true);
      const { mosquito } = await seriesRows(withRows.estimateId);
      expect(mosquito.children.length).toBeGreaterThan(0);
      for (const child of mosquito.children) expect(Number(child.estimated_price)).toBe(MOSQUITO_PER_VISIT);
    });

    test('rows that do not match the units one-to-one (an extra or a missing service) price NOTHING — no guess', async () => {
      const customer = perAppCustomer();
      const { estimateId } = await acceptedFixture(customer);
      await EstimateConverter().convertEstimate(estimateId, {
        database: mockTransaction, ...convertOpts,
        firstApplicationRowAmounts: [...rowAmounts, { service: 'lawn_care', name: 'Lawn Care', amount: 60 }],
      });
      const { pest, mosquito } = await seriesRows(estimateId);
      expect(pest.children.length).toBeGreaterThan(0);
      expect(mosquito.children.length).toBeGreaterThan(0);
      for (const row of [...pest.children, ...mosquito.children]) expect(row.estimated_price == null).toBe(true);
      expect(unresolvedAlertCalls(estimateId)).toHaveLength(1);
    });
  });

  // Owner 2026-11-22: the first bill lists the WaveGuard tier and the estimate's own discount as their own lines
  // (GATE_INVOICE_ESTIMATE_DISCOUNT_LINES), same total. Regressions: a multi-program accept leaves its first visits
  // unpriced, and visits at the customer's own address are unstamped — both read as "no breakdown" before.
  describe('the first bill lists the accepted discounts (GATE_INVOICE_ESTIMATE_DISCOUNT_LINES)', () => {
    const originalGate = process.env.GATE_INVOICE_ESTIMATE_DISCOUNT_LINES;
    afterEach(() => {
      if (originalGate === undefined) delete process.env.GATE_INVOICE_ESTIMATE_DISCOUNT_LINES;
      else process.env.GATE_INVOICE_ESTIMATE_DISCOUNT_LINES = originalGate;
    });
    const silver = { effectiveDiscount: 0.1, appliedDiscounts: [{ type: 'waveguard', tier: 'silver', amount: 0.1 }] };
    const pest = { name: 'Pest Control', service: 'pest_control', mo: 33, visitsPerYear: 4, perTreatment: 110,
      priceAfterDiscount: 99, discount: silver };
    const lawn = { name: 'Lawn Care', service: 'lawn_care', serviceKey: 'lawn_care_monthly', frequency: 'monthly', mo: 54,
      visitsPerYear: 12, perTreatment: 60, priceAfterDiscount: 54, discount: silver };
    const silverData = (services, result = {}) => ({
      customerSelection: { frequency: 'quarterly' },
      setupFeeQuote: { amount: 0, waived: true },
      result: { results: { pestTiers: [{ label: 'Quarterly', mo: 36.67, ann: 440, apps: 4, pa: 110 }] },
        recurring: { discount: 0.1, services }, oneTime: { items: [], membershipFee: 0 }, ...result },
    });
    async function silverEstimate(estimateData, linkedCustomer = null) {
      const fx = await estimateFixture(mockTransaction, { estimateData, linkedCustomer });
      await mockTransaction('estimates').where({ id: fx.estimateId }).update({ waveguard_tier: 'Silver' });
      return fx;
    }
    async function firstBill(estimateId) {
      const { customer_id: customerId } = await mockTransaction('estimates').where({ id: estimateId }).first('customer_id');
      const [invoice, extra] = await mockTransaction('invoices').where({ customer_id: customerId });
      expect(extra).toBeUndefined();
      return { total: Number(invoice.total), lines: invoice.line_items.map((line) => [line.description, Number(line.unit_price)]) };
    }

    test('pest + lawn: the day at the accepted prices, then WaveGuard Silver once; off = today\'s one line', async () => {
      const off = await silverEstimate(silverData([pest, lawn]));
      expect((await putAccept(off.token)).status).toBe(200);
      expect(await firstBill(off.estimateId)).toEqual({ total: 153, lines: [['First service application', 153]] });

      process.env.GATE_INVOICE_ESTIMATE_DISCOUNT_LINES = 'true';
      const on = await silverEstimate(silverData([pest, lawn]));
      expect((await putAccept(on.token)).status).toBe(200);
      expect(await firstBill(on.estimateId)).toEqual({ total: 153,
        lines: [['First service application', 170], ['WaveGuard Silver', -17]] });
      // A later pest visit (unstamped, at the customer's own address) prints the same breakdown on its own bill.
      const { pest: series } = await seriesRows(on.estimateId);
      const { acceptedVisitBreakdown } = require('../services/completion-pricing');
      expect((await acceptedVisitBreakdown(series.children[0], { database: mockTransaction })).breakdown).toEqual({
        base: 110, amount: 99, discounts: [{ name: 'WaveGuard Silver', dollars: 11 }] });
    });

    test('pest with a Military Discount: the labeled credit keeps its own line and amount beside the tier', async () => {
      process.env.GATE_INVOICE_ESTIMATE_DISCOUNT_LINES = 'true';
      const { estimateId, token } = await silverEstimate(silverData([{ ...pest, manualFinalAnnual: 376.2 }], {
        manualDiscount: { type: 'PERCENT', value: 5, amount: 19.8, recurringAmount: 19.8, label: 'Military Discount' } }));
      expect((await putAccept(token)).status).toBe(200);
      expect(await firstBill(estimateId)).toEqual({ total: 94.05,
        lines: [['First service application', 110], ['WaveGuard Silver', -11], ['Military Discount', -4.95]] });
    });

    test('the converter\'s own first bill (an office accept) lists the tier the same way', async () => {
      process.env.GATE_INVOICE_ESTIMATE_DISCOUNT_LINES = 'true';
      const customer = perAppCustomer({ billing_mode: null, per_application_fee: null, pipeline_stage: 'lead',
        address_line1: '123 Synthetic Ave', city: 'Bradenton', zip: '34205' });
      const { estimateId } = await silverEstimate(silverData([pest, lawn]), customer);
      await mockTransaction('estimates').where({ id: estimateId }).update({ status: 'accepted', accepted_at: new Date() });
      await require('../services/estimate-converter').convertEstimate(estimateId, {
        database: mockTransaction, autoSendInvoice: false, skipMembershipEmail: true, createdCustomerId: customer.id,
        firstApplicationAmount: 153,
        firstApplicationRowAmounts: [{ service: 'pest_control', name: 'Pest Control', amount: 99 },
          { service: 'lawn_care', name: 'Lawn Care', amount: 54 }],
      });
      expect(await firstBill(estimateId)).toEqual({ total: 153,
        lines: [['First service application', 170], ['WaveGuard Silver', -17]] });
    });
  });
});
