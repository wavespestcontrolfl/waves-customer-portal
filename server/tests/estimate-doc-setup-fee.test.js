'use strict';

// Fail-first guard & parity suite for BUILD-BRIEF-2-setup-fee:
// One-time setup fee + First visit total on BOTH customer document renderers
// (browser EstimateProposalDocument via /data proposalPublicView + pdfkit estimate-pdf.js).
// 100% synthetic fixtures — no real customer records, names, addresses, or tokens.

const zlib = require('zlib');

jest.mock('../services/pdf/brand-logo', () => ({ getLogoBuffer: () => null }));
jest.mock('../models/db', () => {
  const createChain = () => {
    const chain = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orWhere: jest.fn().mockReturnThis(),
      whereRaw: jest.fn().mockReturnThis(),
      whereNull: jest.fn().mockReturnThis(),
      whereNotNull: jest.fn().mockReturnThis(),
      whereIn: jest.fn().mockReturnThis(),
      whereNotIn: jest.fn().mockReturnThis(),
      leftJoin: jest.fn().mockReturnThis(),
      innerJoin: jest.fn().mockReturnThis(),
      join: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      orderByRaw: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      offset: jest.fn().mockReturnThis(),
      clone: jest.fn().mockReturnThis(),
      distinct: jest.fn().mockReturnThis(),
      count: jest.fn().mockReturnThis(),
      sum: jest.fn().mockReturnThis(),
      pluck: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      first: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue(0),
      then: (resolve, reject) => Promise.resolve([]).then(resolve, reject),
      catch: (reject) => Promise.resolve([]).catch(reject),
    };
    return chain;
  };
  const db = jest.fn(() => createChain());
  db.schema = {
    hasColumn: jest.fn().mockResolvedValue(true),
    hasTable: jest.fn().mockResolvedValue(true),
  };
  db.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
  db.fn = { now: jest.fn(() => 'NOW()') };
  return db;
});

const estimatePublic = require('../routes/estimate-public');
const { normalizeProposal } = require('../services/estimate-proposal');
const { buildEstimateProposalPDFBuffer } = require('../services/pdf/estimate-pdf');
const {
  buildAutomatedLeadDraftEstimate,
  evaluateLeadEstimateAutomationReadiness,
} = require('../services/lead-estimate-automation');
const EstimateConverter = require('../services/estimate-converter');
const db = require('../models/db');

function extractPdfText(buffer) {
  const raw = buffer.toString('latin1');
  const streams = [];
  const re = /stream\r?\n([\s\S]*?)\nendstream/g;
  let match;
  while ((match = re.exec(raw)) !== null) {
    try {
      streams.push(zlib.inflateSync(Buffer.from(match[1], 'latin1')).toString('latin1'));
    } catch {
      streams.push(match[1]);
    }
  }
  const decodeHex = (hex) => Buffer.from(hex, 'hex').toString('latin1');
  const lines = [];
  for (const stream of streams) {
    for (const tj of stream.matchAll(/\[((?:<[0-9a-fA-F]+>|-?\d+(?:\.\d+)?|\s)+)\]\s*TJ/g)) {
      let line = '';
      for (const hex of tj[1].matchAll(/<([0-9a-fA-F]+)>/g)) line += decodeHex(hex[1]);
      if (line) lines.push(line);
    }
  }
  return lines.join('\n');
}

function makeLeadQuarterlyPestEstimate(overrides = {}) {
  const estData = {
    homeSqFt: 2100,
    lotSqFt: 8500,
    stories: 1,
    services: { pest: { frequency: 'quarterly' } },
    monthly: 45,
    annual: 540,
    oneTimeTotal: 0,
    isOneTimeOnly: false,
    engineResult: {
      summary: {
        recurringMonthlyAfterDiscount: 45,
        recurringAnnualAfterDiscount: 540,
        oneTimeTotal: 0,
        specialtyTotal: 0,
      },
      lineItems: [{
        service: 'pest_control',
        name: 'Pest Control',
        annual: 540,
        monthly: 45,
        annualBeforeDiscount: 540,
        monthlyBeforeDiscount: 45,
        perApp: 135,
        visitsPerYear: 4,
        frequency: 'quarterly',
        pricingVersion: 'v2',
        quoteRequired: false,
      }],
      waveGuard: { tier: 'Bronze', discount: 0 },
    },
    ...(overrides.estData || {}),
  };
  return {
    id: overrides.id || 'est-synth-setup-1',
    token: 'b'.repeat(64),
    status: 'sent',
    source: 'lead_webhook',
    category: 'RESIDENTIAL',
    customer_name: 'Jordan Sample',
    address: '100 Example Lane, Bradenton, FL 34202',
    service_interest: 'Pest Control',
    monthly_total: 45,
    annual_total: 540,
    onetime_total: 0,
    waveguard_tier: 'Bronze',
    show_one_time_option: false,
    bill_by_invoice: false,
    quote_required: false,
    expires_at: new Date(Date.now() + 86400000 * 14).toISOString(),
    created_at: new Date().toISOString(),
    ...(overrides.row || {}),
    estimate_data: estData,
  };
}

function makeV1EnginePestEstimate(overrides = {}) {
  const setupAmount = overrides.setupAmount ?? 99;
  const extraOneTimeItems = overrides.extraOneTimeItems || [];
  const waivedWithPrepay = overrides.waivedWithPrepay !== undefined ? overrides.waivedWithPrepay : true;
  const setupFeeObj = setupAmount > 0
    ? { service: 'waveguard_setup', label: 'WaveGuard setup', amount: setupAmount, waivedWithPrepay }
    : null;
  const firstVisitFees = overrides.firstVisitFees !== undefined
    ? overrides.firstVisitFees
    : (setupFeeObj ? [setupFeeObj] : []);
  const oneTimeItems = [
    ...(setupAmount > 0 ? [{ service: 'waveguard_setup', label: 'WaveGuard setup', amount: setupAmount, kind: 'charge' }] : []),
    ...extraOneTimeItems,
  ];
  const oneTimeTotal = Math.round(oneTimeItems.reduce((s, i) => s + (i.kind === 'charge' ? Number(i.amount || 0) : 0), 0) * 100) / 100;
  const freq = {
    key: 'quarterly',
    label: 'Quarterly',
    monthly: 45,
    annual: 540,
    perVisit: 135,
    perTreatment: 135,
    visitsPerYear: 4,
    sameDayTreatmentTotal: 135,
    billedPerApplication: true,
    annualPrepayEligible: overrides.annualPrepayEligible !== undefined ? overrides.annualPrepayEligible : true,
    perServiceTreatments: [{
      service: 'pest_control',
      label: 'Pest Control',
      perTreatment: 135,
      displayPrice: 135,
      visitsPerYear: 4,
      monthlyBase: 45,
      monthly: 45,
      billedPerApplication: true,
      pricingVersion: 'v2',
    }],
    ...(overrides.frequency || {}),
  };
  const bundle = {
    frequencies: [freq],
    services: [{
      key: 'pest_control',
      label: 'Pest Control',
      isRecurring: true,
      frequencies: [freq],
    }],
    waveGuardTier: 'Bronze',
    setupFee: setupFeeObj,
    firstVisitFees,
    oneTimeBreakdown: { total: oneTimeTotal, items: oneTimeItems },
    annualPrepayEligible: overrides.bundlePrepayEligible !== undefined ? overrides.bundlePrepayEligible : true,
    ...(overrides.bundle || {}),
  };
  const estData = {
    homeSqFt: 2100,
    lotSqFt: 8500,
    result: {
      recurring: {
        monthlyTotal: 45,
        annualTotal: 540,
        services: [{
          service: 'pest_control',
          name: 'Pest Control',
          monthly: 45,
          annual: 540,
          perVisit: 135,
          visitsPerYear: 4,
          frequency: 'quarterly',
        }],
      },
      oneTime: {
        total: oneTimeTotal,
        membershipFee: setupAmount,
        items: oneTimeItems.map((i) => ({ service: i.service, name: i.label, price: i.amount })),
      },
    },
    sendSnapshot: { pricingBundle: bundle },
    ...(overrides.estData || {}),
  };
  return {
    estimate: {
      id: overrides.id || 'est-synth-v1-1',
      token: 'c'.repeat(64),
      status: 'sent',
      source: 'estimator_v1',
      category: 'RESIDENTIAL',
      customer_name: 'Jordan Sample',
      address: '100 Example Lane, Bradenton, FL 34202',
      service_interest: 'Pest Control',
      monthly_total: 45,
      annual_total: 540,
      onetime_total: oneTimeTotal,
      waveguard_tier: 'Bronze',
      show_one_time_option: false,
      bill_by_invoice: false,
      quote_required: false,
      expires_at: new Date(Date.now() + 86400000 * 14).toISOString(),
      created_at: new Date().toISOString(),
      ...(overrides.row || {}),
      estimate_data: estData,
    },
    bundle,
  };
}

async function make3PlanLeadEstimate(selectedPlanKey = 'quarterly') {
  const intake = {
    serviceInterest: 'Recurring Pest Control',
    fullAddress: '100 Example Lane, Bradenton, FL 34202',
    normalizedAddress: { line1: '100 Example Lane', city: 'Bradenton', state: 'FL', zip: '34202' },
    email: 'jordan@example.com',
  };
  const customer = {
    service_interest: 'Recurring Pest Control',
    address: '100 Example Lane, Bradenton, FL 34202',
    email: 'jordan@example.com',
  };
  const body = { propertyType: 'Single Family', stories: 1 };
  const readiness = evaluateLeadEstimateAutomationReadiness({
    intake,
    customer,
    body,
    phone: '+19415550199',
    serviceInterest: 'Recurring Pest Control',
  });
  const draft = await buildAutomatedLeadDraftEstimate({
    intake,
    customer,
    body,
    readiness,
    measurements: { homeSqFt: 6375, lotSqFt: 12000, stories: 1, source: 'county_assessed' },
  });
  const planTotals = {
    quarterly: { monthly_total: 45, annual_total: 540, accepted_frequency_key: 'quarterly' },
    bi_monthly: { monthly_total: 59.4, annual_total: 712.8, accepted_frequency_key: 'bi_monthly' },
    monthly: { monthly_total: 105.3, annual_total: 1263.6, accepted_frequency_key: 'monthly' },
  }[selectedPlanKey];
  const baseRow = {
    id: `est-synth-3plan-${selectedPlanKey}`,
    token: 'd'.repeat(64),
    status: 'sent',
    source: 'lead_webhook',
    category: 'RESIDENTIAL',
    customer_name: 'Jordan Sample',
    address: '100 Example Lane, Bradenton, FL 34202',
    service_interest: 'Recurring Pest Control',
    monthly_total: 45,
    annual_total: 540,
    onetime_total: 0,
    waveguard_tier: 'Bronze',
    show_one_time_option: false,
    bill_by_invoice: false,
    quote_required: false,
    expires_at: new Date(Date.now() + 86400000 * 14).toISOString(),
    created_at: new Date().toISOString(),
    estimate_data: draft.estimateData,
  };
  const bundle = await estimatePublic.buildPricingBundle(baseRow, { monthlyBilled: false });
  const isAcceptedPlan = selectedPlanKey !== 'quarterly';
  return {
    ...baseRow,
    status: isAcceptedPlan ? 'accepted' : 'sent',
    price_locked_at: isAcceptedPlan ? new Date().toISOString() : null,
    accepted_service_mode: isAcceptedPlan ? 'recurring' : null,
    accepted_frequency_key: isAcceptedPlan ? planTotals.accepted_frequency_key : null,
    monthly_total: planTotals.monthly_total,
    annual_total: planTotals.annual_total,
    estimate_data: { ...draft.estimateData, sendSnapshot: { pricingBundle: bundle } },
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  db.schema.hasColumn.mockResolvedValue(true);
  db.schema.hasTable.mockResolvedValue(true);
});

describe('estimate-document-setup-fee service + both renderers parity', () => {
  test('website lead quarterly pest quote: page, browser document, PDF, and converter first invoice all agree to the cent ($135 + $99 = $234.00)', async () => {
    const { documentSetupFeeFor } = require('../services/estimate-document-setup-fee');
    expect(typeof documentSetupFeeFor).toBe('function');

    const estimate = makeLeadQuarterlyPestEstimate();
    const payload = await estimatePublic.composeEstimateDataPayload(estimate, { isPdfRenderPass: true });

    // Page "What you pay" and browser document proposalPublicView agree to the cent.
    expect(payload.whatYouPay).toMatchObject({ setupFee: 99, setupWaivedWithPrepay: true, firstVisitTotal: 234 });
    expect(payload.proposal.setupFeeDisplay).toEqual({
      amount: 99,
      waivedWithPrepay: true,
      firstVisitTotal: 234,
    });
    // Setup fee is NOT folded into annualRecurring or oneTime totals.
    expect(payload.proposal.totals.annualRecurring).toBe(540);
    expect(payload.proposal.totals.oneTime).toBe(0);

    // Converter first-visit calculation agrees to the cent.
    const includeSetup = EstimateConverter.shouldIncludeWaveGuardSetupFeeForRecurring({
      recurringServices: EstimateConverter.recurringServicesFromEstimateData(estimate.estimate_data),
      estimateData: estimate.estimate_data,
    });
    expect(includeSetup).toBe(true);
    const firstInvoiceTotal = Math.round((135 + EstimateConverter.frozenSetupFeeAmount(estimate.estimate_data)) * 100) / 100;
    expect(firstInvoiceTotal).toBe(234);

    // pdfkit PDF prints exact lines and never prints $45.00/mo as the price.
    const pdfBuffer = await buildEstimateProposalPDFBuffer(estimate);
    const pdfText = extractPdfText(pdfBuffer);
    expect(pdfText).toContain('One-time setup: $99.00 (waived if you prepay the year)');
    expect(pdfText).toContain('First visit total: $234.00');
    expect(pdfText).not.toContain('$45.00/mo');
  });

  test('v1_engine_shape quote (non-website source): prints setup fee + first visit total ONCE without duplicate WaveGuard setup line or One-time services $99', async () => {
    const { estimate, bundle } = makeV1EnginePestEstimate();
    const payload = await estimatePublic.composeEstimateDataPayload(estimate, { isPdfRenderPass: true });

    expect(payload.proposal.setupFeeDisplay).toEqual({
      amount: 99,
      waivedWithPrepay: true,
      firstVisitTotal: 234,
    });
    const allLines = payload.proposal.buildings.flatMap((b) => b.lineItems);
    expect(allLines.filter((l) => /waveguard/i.test(l.description))).toHaveLength(0);
    expect(payload.proposal.totals.oneTime).toBe(0);

    const pdfBuffer = await buildEstimateProposalPDFBuffer(estimate, {
      billsPerApplication: true,
      livePricing: { bundle, defaultCandidate: bundle.frequencies[0], snapshotHit: true },
    });
    const pdfText = extractPdfText(pdfBuffer);
    expect(pdfText).toContain('One-time setup: $99.00 (waived if you prepay the year)');
    expect(pdfText).toContain('First visit total: $234.00');
    expect(pdfText.match(/\$99\.00/g)).toHaveLength(1);
    expect(pdfText).not.toContain('One-time services');
  });

  test('amount comes from served fee data, never a hardcoded 99 ($129.00 -> $264.00)', async () => {
    const { documentSetupFeeFor } = require('../services/estimate-document-setup-fee');
    const { estimate, bundle } = makeV1EnginePestEstimate({ setupAmount: 129 });
    const proposal = normalizeProposal(estimate, {
      recurringMode: 'per_application',
      livePricing: { bundle, defaultCandidate: bundle.frequencies[0], snapshotHit: true },
    });
    const display = documentSetupFeeFor({
      estimate,
      proposal,
      bundle,
      livePricing: { bundle, defaultCandidate: bundle.frequencies[0], snapshotHit: true },
      recurringMode: 'per_application',
      prepaid: false,
      pendingDeposit: 0,
      promoCode: null,
    });
    expect(display).toEqual({ amount: 129, waivedWithPrepay: true, firstVisitTotal: 264 });

    const pdfBuffer = await buildEstimateProposalPDFBuffer(estimate, {
      billsPerApplication: true,
      livePricing: { bundle, defaultCandidate: bundle.frequencies[0], snapshotHit: true },
    });
    const pdfText = extractPdfText(pdfBuffer);
    expect(pdfText).toContain('One-time setup: $129.00 (waived if you prepay the year)');
    expect(pdfText).toContain('First visit total: $264.00');
    expect(pdfText).not.toContain('$99.00');
  });

  test.each([
    { plan: 'quarterly', expectedPerApp: 135, expectedFirstVisit: 234, expectedStr: '$234.00', waived: true },
    { plan: 'bi_monthly', expectedPerApp: 118.8, expectedFirstVisit: 217.8, expectedStr: '$217.80', waived: false },
    { plan: 'monthly', expectedPerApp: 105.3, expectedFirstVisit: 204.3, expectedStr: '$204.30', waived: false },
  ])('3-plan pest quote ($plan) prints First visit total for the plan shown ($expectedStr)', async ({ plan, expectedPerApp, expectedFirstVisit, expectedStr, waived }) => {
    const estimate = await make3PlanLeadEstimate(plan);
    const payload = await estimatePublic.composeEstimateDataPayload(estimate, { isPdfRenderPass: true });

    expect(payload.proposal.buildings[0].lineItems[0].amount).toBe(expectedPerApp);
    expect(payload.proposal.setupFeeDisplay).toEqual({
      amount: 99,
      waivedWithPrepay: waived,
      firstVisitTotal: expectedFirstVisit,
    });

    const pdfBuffer = await buildEstimateProposalPDFBuffer(estimate);
    const pdfText = extractPdfText(pdfBuffer);
    const expectedFeeLine = waived
      ? 'One-time setup: $99.00 (waived if you prepay the year)'
      : 'One-time setup: $99.00';
    expect(pdfText).toContain(expectedFeeLine);
    expect(pdfText).toContain(`First visit total: ${expectedStr}`);
  });

  test('prepay wording: omits "(waived if you prepay the year)" when waivedWithPrepay is false or candidate annualPrepayEligible is false', async () => {
    const { documentSetupFeeFor } = require('../services/estimate-document-setup-fee');

    const { estimate: est1, bundle: b1 } = makeV1EnginePestEstimate({ waivedWithPrepay: false });
    const p1 = normalizeProposal(est1, {
      recurringMode: 'per_application',
      livePricing: { bundle: b1, defaultCandidate: b1.frequencies[0], snapshotHit: true },
    });
    const d1 = documentSetupFeeFor({
      estimate: est1, proposal: p1, bundle: b1,
      livePricing: { bundle: b1, defaultCandidate: b1.frequencies[0], snapshotHit: true },
      recurringMode: 'per_application', prepaid: false, pendingDeposit: 0, promoCode: null,
    });
    expect(d1).toEqual({ amount: 99, waivedWithPrepay: false, firstVisitTotal: 234 });

    const pdfBuffer = await buildEstimateProposalPDFBuffer(est1, {
      billsPerApplication: true,
      livePricing: { bundle: b1, defaultCandidate: b1.frequencies[0], snapshotHit: true },
    });
    const pdfText = extractPdfText(pdfBuffer);
    expect(pdfText).toContain('One-time setup: $99.00');
    expect(pdfText).not.toContain('waived if you prepay');

    // Seasonal candidate where annualPrepayEligible is false even if fee.waivedWithPrepay was true.
    const { estimate: est2, bundle: b2 } = makeV1EnginePestEstimate({ waivedWithPrepay: true, annualPrepayEligible: false });
    const p2 = normalizeProposal(est2, {
      recurringMode: 'per_application',
      livePricing: { bundle: b2, defaultCandidate: b2.frequencies[0], snapshotHit: true },
    });
    const d2 = documentSetupFeeFor({
      estimate: est2, proposal: p2, bundle: b2,
      livePricing: { bundle: b2, defaultCandidate: b2.frequencies[0], snapshotHit: true },
      recurringMode: 'per_application', prepaid: false, pendingDeposit: 0, promoCode: null,
    });
    expect(d2).toEqual({ amount: 99, waivedWithPrepay: false, firstVisitTotal: 234 });
  });

  describe('fee applies, firstVisitTotal withheld (prints fee line alone)', () => {
    const runWith = (overrideOpts = {}, callOpts = {}) => {
      const { documentSetupFeeFor } = require('../services/estimate-document-setup-fee');
      const { estimate, bundle } = makeV1EnginePestEstimate(overrideOpts);
      const livePricing = { bundle, defaultCandidate: bundle.frequencies[0], snapshotHit: true };
      const proposal = normalizeProposal(estimate, { recurringMode: 'per_application', livePricing });
      return documentSetupFeeFor({
        estimate,
        proposal,
        bundle,
        livePricing,
        recurringMode: 'per_application',
        prepaid: false,
        pendingDeposit: 0,
        promoCode: null,
        ...callOpts,
      });
    };

    test('manual/plan credit applied', () => {
      const d = runWith({ bundle: { manualDiscount: { label: 'Loyalty Credit', recurringAmount: 60 } } });
      expect(d).toEqual({ amount: 99, waivedWithPrepay: true, firstVisitTotal: null });
    });

    test('first-visit discount applied', () => {
      const d = runWith({ bundle: { firstVisitDiscount: { amount: 25, label: 'Welcome' } } });
      expect(d).toEqual({ amount: 99, waivedWithPrepay: true, firstVisitTotal: null });
    });

    test('promo code applied', () => {
      const d = runWith({}, { promoCode: { applied: { code: 'SAVE20' } } });
      expect(d).toEqual({ amount: 99, waivedWithPrepay: true, firstVisitTotal: null });
    });

    test('pending deposit > 0 or unknown (null)', () => {
      expect(runWith({}, { pendingDeposit: 50 })).toEqual({ amount: 99, waivedWithPrepay: true, firstVisitTotal: null });
      expect(runWith({}, { pendingDeposit: null })).toEqual({ amount: 99, waivedWithPrepay: true, firstVisitTotal: null });
    });

    test('other first-visit fee beside setup (pest_initial_roach)', () => {
      const d = runWith({
        firstVisitFees: [
          { service: 'waveguard_setup', label: 'WaveGuard setup', amount: 99, waivedWithPrepay: true },
          { service: 'pest_initial_roach', label: 'Initial German Roach Knockdown', amount: 75 },
        ],
      });
      expect(d).toEqual({ amount: 99, waivedWithPrepay: true, firstVisitTotal: null });
    });

    test('top-level extra invoice fee (rodentBaitSetupFee)', () => {
      const d = runWith({ bundle: { rodentBaitSetupFee: 85 } });
      expect(d).toEqual({ amount: 99, waivedWithPrepay: true, firstVisitTotal: null });
    });

    test('additive one-time service (Flea Treatment $150) — fee prints alone, Flea Treatment stays, WaveGuard setup not duplicated', async () => {
      const { estimate, bundle } = makeV1EnginePestEstimate({
        extraOneTimeItems: [{ service: 'flea_treatment', label: 'Flea Treatment', amount: 150, kind: 'charge' }],
      });
      const livePricing = { bundle, defaultCandidate: bundle.frequencies[0], snapshotHit: true };
      const pdfBuffer = await buildEstimateProposalPDFBuffer(estimate, { billsPerApplication: true, livePricing });
      const pdfText = extractPdfText(pdfBuffer);
      expect(pdfText).toContain('One-time setup: $99.00 (waived if you prepay the year)');
      expect(pdfText).not.toContain('First visit total:');
      expect(pdfText).toContain('Flea Treatment');
      expect(pdfText).toContain('$150.00');
      expect(pdfText.match(/\$99\.00/g)).toHaveLength(1);
    });

    test('bill_by_invoice suppresses First visit total while keeping setup fee line', () => {
      const d = runWith({ row: { bill_by_invoice: true } });
      expect(d).toEqual({ amount: 99, waivedWithPrepay: true, firstVisitTotal: null });
    });

    test('failed promo lookup propagates to withhold First visit total while keeping setup fee line', async () => {
      const { resolveDocumentSetupFeeForPdf } = require('../services/estimate-document-setup-fee');
      const promoSvc = require('../services/estimate-promo-code');
      const spy = jest.spyOn(promoSvc, 'promoCodeViewForEstimate').mockRejectedValueOnce(new Error('promo DB down'));
      try {
        const { estimate, bundle } = makeV1EnginePestEstimate();
        const livePricing = { bundle, defaultCandidate: bundle.frequencies[0], snapshotHit: true };
        const display = await resolveDocumentSetupFeeForPdf(estimate, { billsPerApplication: true, livePricing });
        expect(display).toEqual({ amount: 99, waivedWithPrepay: true, firstVisitTotal: null });
      } finally {
        spy.mockRestore();
      }
    });

    test('legacy lane preserves the setup fee in displayed FIRST-YEAR TOTAL ($540 + $99 = $639)', async () => {
      const { estimate, bundle } = makeV1EnginePestEstimate();
      const pdfBuffer = await buildEstimateProposalPDFBuffer(estimate, {
        billsPerApplication: false,
        recurringMode: 'legacy',
        livePricing: { bundle, defaultCandidate: bundle.frequencies[0], snapshotHit: true },
      });
      const pdfText = extractPdfText(pdfBuffer);
      expect(pdfText).toContain('One-time setup: $99.00 (waived if you prepay the year)');
      expect(pdfText).toContain('FIRST-YEAR TOTAL');
      expect(pdfText).toContain('$639.00');
    });
  });

  describe('accepted estimates print what was agreed, never a fee added later', () => {
    test('accepted pay-at-visit with agreed setup fee prints fee (no prepay bracket) + first visit total', () => {
      const { documentSetupFeeFor } = require('../services/estimate-document-setup-fee');
      const { estimate, bundle } = makeV1EnginePestEstimate({
        row: {
          status: 'accepted',
          price_locked_at: new Date().toISOString(),
          accepted_service_mode: 'recurring',
          accepted_frequency_key: 'quarterly',
        },
      });
      const proposal = normalizeProposal(estimate, { recurringMode: 'per_application', livePricing: null });
      const display = documentSetupFeeFor({
        estimate,
        proposal,
        bundle,
        livePricing: null,
        recurringMode: 'per_application',
        prepaid: false,
        pendingDeposit: 0,
        promoCode: null,
        terminalState: 'accepted',
      });
      expect(display).toEqual({ amount: 99, waivedWithPrepay: false, firstVisitTotal: 234 });
    });

    test('accepted estimate with NO frozen setup fee never adds a fee later', () => {
      const { documentSetupFeeFor } = require('../services/estimate-document-setup-fee');
      const { estimate, bundle } = makeV1EnginePestEstimate({
        setupAmount: 0,
        firstVisitFees: [],
        row: {
          status: 'accepted',
          price_locked_at: new Date().toISOString(),
          accepted_service_mode: 'recurring',
          accepted_frequency_key: 'quarterly',
        },
      });
      const proposal = normalizeProposal(estimate, { recurringMode: 'per_application', livePricing: null });
      const display = documentSetupFeeFor({
        estimate, proposal, bundle, livePricing: null,
        recurringMode: 'per_application', prepaid: false, pendingDeposit: 0, promoCode: null,
        terminalState: 'accepted',
      });
      expect(display).toBeNull();
    });

    test('accepted annual prepay (prepaid: true) prints NO line', () => {
      const { documentSetupFeeFor } = require('../services/estimate-document-setup-fee');
      const { estimate, bundle } = makeV1EnginePestEstimate({
        row: { status: 'accepted', price_locked_at: new Date().toISOString(), accepted_service_mode: 'recurring' },
      });
      const proposal = normalizeProposal(estimate, { recurringMode: 'legacy', livePricing: null });
      expect(documentSetupFeeFor({
        estimate, proposal, bundle, livePricing: null,
        recurringMode: 'legacy', prepaid: true, pendingDeposit: 0, promoCode: null,
      })).toBeNull();
    });

    test('accepted one-time mode prints NO line even if acceptedSetupFeeAmount was stamped', () => {
      const { documentSetupFeeFor } = require('../services/estimate-document-setup-fee');
      const { estimate, bundle } = makeV1EnginePestEstimate({
        row: { status: 'accepted', price_locked_at: new Date().toISOString(), accepted_service_mode: 'one_time' },
        estData: { acceptedSetupFeeAmount: 99 },
      });
      const proposal = normalizeProposal(estimate, { recurringMode: 'per_application', livePricing: null });
      expect(documentSetupFeeFor({
        estimate, proposal, bundle, livePricing: null,
        recurringMode: 'per_application', prepaid: false, pendingDeposit: 0, promoCode: null,
      })).toBeNull();
    });

    test('unknown prepay lookup (prepaid: null) fails closed to null', () => {
      const { documentSetupFeeFor } = require('../services/estimate-document-setup-fee');
      const { estimate, bundle } = makeV1EnginePestEstimate();
      const livePricing = { bundle, defaultCandidate: bundle.frequencies[0], snapshotHit: true };
      const proposal = normalizeProposal(estimate, { recurringMode: 'per_application', livePricing });
      expect(documentSetupFeeFor({
        estimate, proposal, bundle, livePricing,
        recurringMode: 'per_application', prepaid: null, pendingDeposit: 0, promoCode: null,
      })).toBeNull();
    });
  });

  describe('no-line exclusions (every rule in brief #4)', () => {
    const checkExcluded = (overrideOpts = {}, callOpts = {}) => {
      const { documentSetupFeeFor } = require('../services/estimate-document-setup-fee');
      const { estimate, bundle } = makeV1EnginePestEstimate(overrideOpts);
      const livePricing = { bundle, defaultCandidate: bundle.frequencies[0], snapshotHit: true };
      const proposal = normalizeProposal(estimate, { recurringMode: 'per_application', livePricing });
      return documentSetupFeeFor({
        estimate,
        proposal,
        bundle,
        livePricing,
        recurringMode: 'per_application',
        prepaid: false,
        pendingDeposit: 0,
        promoCode: null,
        ...callOpts,
      });
    };

    test('operator waiver', () => {
      expect(checkExcluded({ estData: { operatorPriceAdjustment: { waiveSetupFee: true } } })).toBeNull();
    });

    test('returning-customer waiver', () => {
      expect(checkExcluded({
        estData: {
          operatorPriceAdjustment: {
            waiveSetupFee: true,
            returningCustomerGap: { rule: 'returning_customer_gap', gapDays: 120 },
          },
        },
      })).toBeNull();
    });

    test('existing member', () => {
      expect(checkExcluded({ estData: { membershipSnapshot: { isExistingCustomer: true } } })).toBeNull();
    });

    test('frozen $0 quote', () => {
      expect(checkExcluded({ estData: { setupFeeQuote: { amount: 0, waived: true } } })).toBeNull();
    });

    test('bundle (pest + lawn recurring)', () => {
      expect(checkExcluded({
        estData: {
          result: {
            recurring: {
              monthlyTotal: 115,
              annualTotal: 1380,
              services: [
                { service: 'pest_control', name: 'Pest Control', monthly: 45, annual: 540, visitsPerYear: 4 },
                { service: 'lawn_care', name: 'Lawn Care', monthly: 70, annual: 840, visitsPerYear: 9 },
              ],
            },
          },
        },
      })).toBeNull();
    });

    test('commercial category / authored proposal', () => {
      expect(checkExcluded({ row: { category: 'COMMERCIAL' } })).toBeNull();
      expect(checkExcluded({ estData: { commercialEstimatedPricing: true } })).toBeNull();
      const { documentSetupFeeFor } = require('../services/estimate-document-setup-fee');
      const { estimate, bundle } = makeV1EnginePestEstimate();
      const authored = {
        enabled: true,
        synthesized: false,
        buildings: [{ name: 'Tower A', lineItems: [{ description: 'Pest', amount: 135, frequency: 'quarterly' }] }],
      };
      expect(documentSetupFeeFor({
        estimate, proposal: authored, bundle, livePricing: null,
        recurringMode: 'legacy', prepaid: false, pendingDeposit: 0, promoCode: null,
      })).toBeNull();
    });

    test('one-time only estimate', () => {
      const { documentSetupFeeFor } = require('../services/estimate-document-setup-fee');
      const oneTimeOnly = {
        id: 'est-ot-1',
        status: 'sent',
        category: 'RESIDENTIAL',
        monthly_total: 0,
        annual_total: 0,
        onetime_total: 250,
        estimate_data: {
          result: { oneTime: { total: 250, items: [{ service: 'one_time_pest', name: 'One-Time Pest Control', price: 250 }] } },
        },
      };
      const proposal = normalizeProposal(oneTimeOnly, { recurringMode: 'per_application' });
      expect(documentSetupFeeFor({
        estimate: oneTimeOnly, proposal, bundle: { firstVisitFees: [{ service: 'waveguard_setup', amount: 99 }] },
        livePricing: null, recurringMode: 'per_application', prepaid: false, pendingDeposit: 0, promoCode: null,
      })).toBeNull();
    });

    test('quote-required estimate', () => {
      expect(checkExcluded({ row: { quote_required: true } })).toBeNull();
      expect(checkExcluded({ bundle: { quoteRequired: true } })).toBeNull();
    });

    test('price range (lowConfidenceRangePct)', () => {
      expect(checkExcluded({ frequency: { lowConfidenceRangePct: 15 } })).toBeNull();
      expect(checkExcluded({ bundle: { combinedRecurring: { lowConfidenceRangePct: 15 } } })).toBeNull();
    });

    test('declined and expired estimates', () => {
      expect(checkExcluded({ row: { status: 'declined' } })).toBeNull();
      expect(checkExcluded({}, { terminalState: 'expired' })).toBeNull();
    });
  });
});
