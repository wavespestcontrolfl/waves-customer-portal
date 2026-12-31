'use strict';

const {
  buildAutomatedLeadDraftEstimate,
  evaluateLeadEstimateAutomationReadiness,
} = require('../services/lead-estimate-automation');
const estimatePublic = require('../routes/estimate-public');
const converter = require('../services/estimate-converter');
const { normalizeProposal } = require('../services/estimate-proposal');
const { buildEstimateProposalPDFBuffer } = require('../services/pdf/estimate-pdf');
const { leadEstimateAutoSendEligibility } = require('../services/lead-estimate-auto-send');
const { buildEstimatePricingAudit } = require('../services/estimate-pricing-audit');
const { serverRecomputeFromEstimateData } = require('../services/admin-estimate-persistence');
const { PEST } = require('../services/pricing-engine/constants');

function buildReferenceLeadInput(overrides = {}) {
  const serviceInterest = overrides.serviceInterest ?? 'Recurring Pest Control';
  const intake = {
    serviceInterest,
    fullAddress: '100 Example Lane, Sarasota, FL 34232',
    normalizedAddress: { line1: '100 Example Lane', city: 'Sarasota', state: 'FL', zip: '34232' },
    email: 'jordan@example.com',
    ...(overrides.intake || {}),
  };
  const customer = {
    service_interest: serviceInterest,
    address: '100 Example Lane, Sarasota, FL 34232',
    email: 'jordan@example.com',
    ...(overrides.customer || {}),
  };
  const body = {
    propertyType: 'Single Family',
    stories: 1,
    ...(overrides.body || {}),
  };
  const readiness = overrides.readiness || evaluateLeadEstimateAutomationReadiness({
    intake,
    customer,
    body,
    phone: '+19415550101',
    serviceInterest,
  });
  const measurements = overrides.measurements !== undefined
    ? overrides.measurements
    : { homeSqFt: 6375, lotSqFt: 12000, stories: 1, source: 'county_assessed' };
  return { intake, customer, body, readiness, measurements, ...(overrides.leadSource ? { leadSource: overrides.leadSource } : {}) };
}

let nextTestId = 1;
function makeLeadEstimateRow(draft, overrides = {}) {
  const suffix = String(nextTestId++).padStart(4, '0');
  return {
    id: `00000000-0000-4000-8000-00000000${suffix}`,
    estimate_slug: 'EST-2026-2020',
    status: 'sent',
    source: 'lead_webhook',
    pricing_authority: 'SERVER',
    customer_name: 'Jordan Sample',
    customer_phone: '+19415550101',
    address: '100 Example Lane, Sarasota, FL 34232',
    service_interest: 'Recurring Pest Control',
    monthly_total: draft.monthly,
    annual_total: draft.annual,
    onetime_total: draft.oneTimeTotal,
    waveguard_tier: 'Bronze',
    created_at: new Date('2026-12-21T15:00:00Z').toISOString(),
    estimate_data: draft.estimateData,
    ...overrides,
  };
}

describe('NEW lead_webhook solo residential pest 3-plan frequency ladder', () => {
  test('persists top-level engineInputs with stamped pest curve version and builds 3-plan ladder from generateEstimate', async () => {
    const draft = await buildAutomatedLeadDraftEstimate(buildReferenceLeadInput());
    expect(draft.automation.status).toBe('generated');
    expect(draft.automation.generated).toBe(true);
    expect(draft.annual).toBe(540);
    expect(draft.monthly).toBe(45);

    // Top-level engineInputs persisted for the ladder, without transient catalogPricing
    const engineInputs = draft.estimateData.engineInputs;
    expect(engineInputs).toBeDefined();
    expect(engineInputs.catalogPricing).toBeUndefined();
    expect(engineInputs.services).toEqual({
      pest: { frequency: 'quarterly', version: 'v2' },
    });
    // Floor replay stamps preserved in pricingMetadata
    expect(typeof draft.estimateData.engineResult.pricingMetadata.pestProgramFloorArmed).toBe('boolean');
    expect(draft.estimateData.engineResult.pricingMetadata.pestProgramFloorPerVisit).toBeGreaterThan(0);

    const estimate = makeLeadEstimateRow(draft);
    const bundle = await estimatePublic.buildPricingBundle(estimate);
    expect(bundle.source).toBe('engine_invocation');
    expect(bundle.fallback).toBeUndefined();
    expect(bundle.frequencies.map((f) => f.key)).toEqual(['quarterly', 'bi_monthly', 'monthly']);

    // Quarterly stays default and matches stored totals to the cent; other two come from generateEstimate
    const [quarterly, biMonthly, monthly] = bundle.frequencies;
    expect(quarterly).toMatchObject({
      key: 'quarterly',
      perVisit: 135,
      annual: 540,
      monthly: 45,
      sameDayTreatmentTotal: 135,
    });
    expect(biMonthly).toMatchObject({
      key: 'bi_monthly',
      perVisit: 118.8,
      annual: 712.8,
      monthly: 59.4,
      sameDayTreatmentTotal: 118.8,
    });
    expect(monthly).toMatchObject({
      key: 'monthly',
      perVisit: 105.3,
      annual: 1263.6,
      monthly: 105.3,
      sameDayTreatmentTotal: 105.3,
    });

    // $99 WaveGuard setup fee present and waivable with annual prepay
    expect(bundle.setupFee).toMatchObject({
      service: 'waveguard_setup',
      amount: 99,
      waivedWithPrepay: true,
    });
    expect(bundle.firstVisitFees).toEqual([
      expect.objectContaining({ service: 'waveguard_setup', amount: 99, waivedWithPrepay: true }),
    ]);
  });

  test.each([
    {
      key: 'quarterly',
      expectedPerApp: 135,
      expectedVisits: 4,
      expectedAnnual: 540,
      expectedMonthly: 45,
      expectedFirstInvoiceStandard: 234,
      expectedPattern: 'quarterly',
      expectedCatalogKey: 'pest_general_quarterly',
    },
    {
      key: 'bi_monthly',
      expectedPerApp: 118.8,
      expectedVisits: 6,
      expectedAnnual: 712.8,
      expectedMonthly: 59.4,
      expectedFirstInvoiceStandard: 217.8,
      expectedPattern: 'bimonthly',
      expectedCatalogKey: 'pest_general_bimonthly',
    },
    {
      key: 'monthly',
      expectedPerApp: 105.3,
      expectedVisits: 12,
      expectedAnnual: 1263.6,
      expectedMonthly: 105.3,
      expectedFirstInvoiceStandard: 204.3,
      expectedPattern: 'monthly',
      expectedCatalogKey: 'pest_general_monthly',
    },
  ])(
    'choice $key proves accept amount, visit count, series cadence, first invoice, prepay, $99 setup, and document output',
    async ({
      key,
      expectedPerApp,
      expectedVisits,
      expectedAnnual,
      expectedMonthly,
      expectedFirstInvoiceStandard,
      expectedPattern,
      expectedCatalogKey,
    }) => {
      const draft = await buildAutomatedLeadDraftEstimate(buildReferenceLeadInput());
      const estimate = makeLeadEstimateRow(draft);
      const bundle = await estimatePublic.buildPricingBundle(estimate);
      const selected = bundle.frequencies.find((f) => f.key === key);
      expect(selected).toBeDefined();

      // 1. Accept amount + same-day visit total + $99 setup
      expect(selected.annual).toBe(expectedAnnual);
      expect(selected.monthly).toBe(expectedMonthly);
      const sameDay = estimatePublic.sameDayVisitTotalForPricingFrequency(selected, {
        selectedFrequencyKey: key,
      });
      expect(sameDay).toBe(expectedPerApp);

      const acceptedData = {
        ...draft.estimateData,
        sendSnapshot: { pricingBundle: bundle },
        customerSelection: {
          frequency: key,
          frequencyKey: key,
          paymentPreference: 'pay_at_visit',
        },
        acceptance: {
          selectedFrequency: key,
          frequency: key,
          paymentPreference: 'pay_at_visit',
        },
      };
      const acceptedEstimate = makeLeadEstimateRow(draft, {
        status: 'accepted',
        accepted_frequency_key: key,
        monthly_total: expectedMonthly,
        annual_total: expectedAnnual,
        estimate_data: acceptedData,
      });

      // 2. Converter visit count, first-visit price, setup fee, first invoice, series cadence, catalog key
      // Pass the STALE draft engineResult.lineItems[0] (still quarterly/4) to prove customerSelection wins!
      const stalePestRow = draft.estimateData.engineResult.lineItems[0];
      const visits = converter.acceptedPestSelectionVisits(stalePestRow, key);
      expect(visits).toBe(expectedVisits);

      const selectedPestRow = selected.perServiceTreatments[0];
      const firstVisitServicePrice = estimatePublic.recurringServiceFirstVisitPrice(selectedPestRow, {
        pestRecurring: selectedPestRow,
        estData: acceptedData,
      });
      expect(firstVisitServicePrice.price).toBe(expectedPerApp);
      expect(firstVisitServicePrice.visits).toBe(expectedVisits);

      const acceptVisitPrice = estimatePublic.acceptVisitEstimatedPrice({
        treatAsOneTime: false,
        billingTerm: 'standard',
        firstApplicationInvoiceAmount: sameDay,
      });
      expect(acceptVisitPrice).toBe(expectedPerApp);
      expect(estimatePublic.acceptVisitEstimatedPrice({
        treatAsOneTime: false,
        billingTerm: 'prepay_annual',
        firstApplicationInvoiceAmount: sameDay,
      })).toBeNull();

      const includesSetup = converter.shouldIncludeWaveGuardSetupFeeForRecurring({
        recurringServices: [stalePestRow],
        estimateData: acceptedData,
      });
      expect(includesSetup).toBe(true);
      expect(Math.round((acceptVisitPrice + 99) * 100) / 100).toBe(expectedFirstInvoiceStandard);

      const pattern = converter.converterFollowUpSeedingPattern(stalePestRow, {}, 'quarterly', key);
      expect(pattern).toBe(expectedPattern);

      const catalogKey = converter.remainingUnitCatalogKey(stalePestRow, key);
      expect(catalogKey).toBe(expectedCatalogKey);

      // 3. Annual prepay: setup waived ($0), 0% Year-1 discount => full annual total, coverage visits match
      const prepayCadence = converter.annualPrepayCoverageCadence(stalePestRow, 'quarterly', key);
      expect(prepayCadence).toBe(expectedPattern);
      const prepayVisits = converter.annualPrepayCoverageVisits(stalePestRow, prepayCadence, key);
      expect(prepayVisits).toBe(expectedVisits);
      const prepayTotal = converter.resolveAnnualPrepayInvoiceTotal({
        baseAnnual: expectedAnnual,
        estimateData: acceptedData,
        recurringServices: [{ service: 'pest_control', annual: expectedAnnual, monthly: expectedMonthly, visitsPerYear: expectedVisits }],
      });
      expect(prepayTotal.amount).toBe(expectedAnnual);

      // 4. Document renderers (normalizeProposal + pdfkit PDF) print chosen plan with exact visit count
      const proposal = normalizeProposal(acceptedEstimate, {
        recurringMode: 'per_application',
        livePricing: null,
      });
      const lines = proposal.buildings[0].lineItems;
      expect(lines).toHaveLength(1);
      expect(lines[0]).toEqual(expect.objectContaining({
        description: `Pest Control — ${expectedVisits} applications/yr`,
        unitPrice: expectedPerApp,
        frequency: 'per_application',
        visitsPerYear: expectedVisits,
      }));
      if (key === 'quarterly') {
        expect(lines[0].description).not.toContain('12 applications');
        expect(lines[0].visitsPerYear).not.toBe(12);
      }

      const pdfBuf = await buildEstimateProposalPDFBuffer(acceptedEstimate, {
        billsPerApplication: true,
        livePricing: null,
      });
      expect(Buffer.isBuffer(pdfBuf)).toBe(true);
      expect(pdfBuf.length).toBeGreaterThan(1000);
    },
  );

  test('unaccepted sent 3-plan quote prints default quarterly plan (4 visits, never 12x) in document proposal', async () => {
    const draft = await buildAutomatedLeadDraftEstimate(buildReferenceLeadInput());
    const estimate = makeLeadEstimateRow(draft);
    const bundle = await estimatePublic.buildPricingBundle(estimate);
    const sentEstimate = {
      ...estimate,
      estimate_data: { ...draft.estimateData, sendSnapshot: { pricingBundle: bundle } },
    };
    const proposal = normalizeProposal(sentEstimate, {
      recurringMode: 'per_application',
      livePricing: { bundle, defaultCandidate: bundle.frequencies[0], snapshotHit: true },
    });
    expect(proposal.buildings[0].lineItems).toEqual([
      expect.objectContaining({
        description: 'Pest Control — 4 applications/yr',
        unitPrice: 135,
        frequency: 'per_application',
        visitsPerYear: 4,
      }),
    ]);
  });

  test('scope guards: email and pest + mosquito save the staff quote shape (owner 2026-12-30); parked and non-quarterly requests stay excluded', async () => {
    // 1 and 2. Every visit count shows there too (lead-draft-visit-choices.test.js), read from `result`
    for (const overrides of [
      { leadSource: 'email_inquiry' },
      { serviceInterest: 'Recurring Pest Control and Mosquito Control' },
    ]) {
      const draft = await buildAutomatedLeadDraftEstimate(buildReferenceLeadInput(overrides));
      expect(draft.estimateData.result.results.pestTiers).toHaveLength(3);
      expect(draft.estimateData.engineInputs.services.pest.version).toBe('v2');
    }

    // 3. PR C (owner ruling 2026-12-21): NEW residential one-time general pest gets the
    //    dual-option 3-plan ladder (one-time preselected + showOneTimeOption=true);
    //    specialty one-time pests (e.g. roach) stay excluded.
    const oneTimeDraft = await buildAutomatedLeadDraftEstimate(
      buildReferenceLeadInput({ serviceInterest: 'One-Time Pest Control' }),
    );
    expect(oneTimeDraft.showOneTimeOption).toBe(true);
    expect(oneTimeDraft.estimateData.initialServiceMode).toBe('one_time');
    expect(oneTimeDraft.estimateData.engineInputs?.services?.pest?.frequency).toBe('quarterly');

    const oneTimeRoachDraft = await buildAutomatedLeadDraftEstimate(
      buildReferenceLeadInput({ serviceInterest: 'One-Time Roach Treatment' }),
    );
    expect(oneTimeRoachDraft.estimateData.engineInputs).toBeUndefined();

    // 4. Explicit non-quarterly pest requests excluded (never overwrite requested cadence with quarterly default)
    for (const interest of ['Monthly Pest Control', 'Bi-Monthly Pest Control', 'Semi-annual Pest Control']) {
      const nonQuarterlyDraft = await buildAutomatedLeadDraftEstimate(
        buildReferenceLeadInput({ serviceInterest: interest }),
      );
      expect(nonQuarterlyDraft.estimateData.engineInputs).toBeUndefined();
    }

    // 5. quoteRequired (home size above 20,000 sq ft limit) excluded
    const oversizedDraft = await buildAutomatedLeadDraftEstimate(
      buildReferenceLeadInput({ body: { propertyType: 'Single Family', homeSqFt: 25000 } }),
    );
    expect(oversizedDraft.quoteRequired).toBe(true);
    expect(oversizedDraft.estimateData.engineInputs).toBeUndefined();
  });

  test('already-sent legacy lead_webhook row without top-level engineInputs keeps single plan unchanged', async () => {
    const draft = await buildAutomatedLeadDraftEstimate(buildReferenceLeadInput());
    const legacyData = { ...draft.estimateData };
    delete legacyData.engineInputs;
    const legacyRow = makeLeadEstimateRow(draft, { estimate_data: legacyData });
    const bundle = await estimatePublic.buildPricingBundle(legacyRow);
    expect(bundle.fallback).toBe('no_engine_inputs');
    expect(bundle.frequencies).toHaveLength(1);
    expect(bundle.frequencies[0].annual).toBe(540);
  });

  test('other engineInputs readers (auto-send, pricing audit, admin persistence replay) stay accurate and drift-free', async () => {
    const draft = await buildAutomatedLeadDraftEstimate(buildReferenceLeadInput());
    const draftRow = makeLeadEstimateRow(draft, { status: 'draft' });

    // Auto-send eligibility unaffected
    const autoSend = leadEstimateAutoSendEligibility(draftRow, {
      now: new Date('2026-12-21T16:00:00Z'),
      delayMinutes: 15,
      allowedReviewReasons: ['property_measurements_from_county'],
    });
    expect(autoSend).toEqual({ eligible: true, reason: null });

    // Pricing audit resolves exact home/lot dimensions
    const audit = await buildEstimatePricingAudit(draftRow, { inventory: new Map() });
    expect(audit.quote.property.homeSqFt).toBe(6375);
    expect(audit.quote.property.lotSqFt).toBe(12000);

    // Admin persistence replay with replaySavedPricingKnobs keeps quarterly price exact even if live pest floor changes
    const prevArmed = PEST.enforceFloorPostDiscount;
    const prevFloor = PEST.floor;
    try {
      PEST.enforceFloorPostDiscount = true;
      PEST.floor = 199;
      const clonedData = JSON.parse(JSON.stringify(draft.estimateData));
      const recomputed = await serverRecomputeFromEstimateData(clonedData, {
        replaySavedPricingKnobs: true,
        priorQualifyingServices: [],
        recurringCustomer: false,
      });
      expect(recomputed.recomputed).toBe(true);
      expect(recomputed.serverTotals.annualTotal).toBe(540);
      expect(recomputed.serverTotals.monthlyTotal).toBe(45);
    } finally {
      PEST.enforceFloorPostDiscount = prevArmed;
      PEST.floor = prevFloor;
    }
  });
});
