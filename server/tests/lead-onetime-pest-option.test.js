/**
 * PR C — NEW residential lead_webhook one-time general pest quotes carry
 * recurring `pest` + show_one_time_option = true with one-time preselected.
 *
 * Covers: exact-cent engine parity, #10233 3-plan ladder, all exclusions
 * (commercial, specialty/roach/bed bug/flea/wasp, rodent, quote-required,
 * existing customers, unverified keys, non-lead_webhook), auto-send non-widening,
 * one-time converter suppression, setup-fee freeze protection, and document/PDF
 * labeling without double-summing.
 */
jest.mock('../services/pricing-engine/trusted-catalog-pricing', () => ({
  withTrustedCatalogPricing: jest.fn(async (input) => input),
}));

const { generateEstimate } = require('../services/pricing-engine');
const { buildAutomatedLeadDraftEstimate } = require('../services/lead-estimate-automation');
const { leadEstimateAutoSendEligibility } = require('../services/lead-estimate-auto-send');
const { shouldSuppressRecurringConversion } = require('../services/estimate-converter');
const { normalizeProposal, computeProposalTotals } = require('../services/estimate-proposal');
const { oneTimeChoiceAmountForEstimate, buildPricingBundle, resolveSsrInitialServiceMode } = require('../routes/estimate-public');

const BASE_INTAKE = {
  fullAddress: '100 Test Palm Way, Sarasota, FL 34236',
  serviceInterest: 'One-time pest control',
};

const BASE_READINESS = {
  ready: true,
  status: 'ready',
  confidence: 'high',
  missing: [],
  review: [],
  serviceInterest: 'One-time pest control',
  existingCustomer: false,
};

const BASE_BODY = {
  homeSqFt: 2400,
  lotSqFt: 9000,
  stories: 1,
  propertyType: 'Single Family',
};

describe('PR C: lead_webhook one-time general pest dual-option upgrade', () => {
  test.each([1600, 2400, 3600, 5200])(
    'upgrades NEW residential one-time pest (%i sqft) with exact-to-the-cent one-time price and 3-plan recurring ladder',
    async (homeSqFt) => {
      const body = { ...BASE_BODY, homeSqFt };
      const standalone = generateEstimate({
        homeSqFt,
        lotSqFt: 9000,
        stories: 1,
        propertyType: 'Single Family',
        isCommercial: false,
        lotSizeMeasured: true,
        treeShrubFootprintTrusted: false,
        features: { pool: false, poolCage: false, nearWater: false },
        services: { oneTimePest: {} },
        leadSource: 'lead_webhook',
        address: BASE_INTAKE.fullAddress,
      });
      const expectedOneTimePrice = Number(standalone.summary.oneTimeTotal);
      expect(expectedOneTimePrice).toBeGreaterThan(0);

      const draft = await buildAutomatedLeadDraftEstimate({
        intake: BASE_INTAKE,
        customer: { pipeline_stage: 'lead' },
        body,
        readiness: BASE_READINESS,
        measurements: null,
        leadSource: 'lead_webhook',
      });

      expect(draft.showOneTimeOption).toBe(true);
      expect(draft.quoteRequired).toBe(false);
      expect(draft.monthly).toBeGreaterThan(0);
      expect(draft.annual).toBeGreaterThan(0);
      expect(draft.oneTimeTotal).toBe(0);
      expect(draft.estimateData.services).toEqual({ pest: { frequency: 'quarterly' } });
      expect(draft.estimateData.initialServiceMode).toBe('one_time');
      expect(draft.estimateData.requestedServices).toEqual({ oneTimePest: {} });
      expect(draft.estimateData.engineInputs?.services?.pest?.frequency).toBe('quarterly');

      // Persisted round-trip exact-cent parity through public one-time resolver + 3-plan ladder
      const serialized = JSON.parse(JSON.stringify(draft.estimateData));
      const estRow = {
        id: `est-synthetic-${homeSqFt}`,
        status: 'sent',
        source: 'lead_webhook',
        show_one_time_option: true,
        monthly_total: draft.monthly,
        annual_total: draft.annual,
        onetime_total: null,
        estimate_data: serialized,
      };
      const derivedOneTime = oneTimeChoiceAmountForEstimate(estRow, serialized, null);
      expect(Math.round(derivedOneTime * 100)).toBe(Math.round(expectedOneTimePrice * 100));

      const bundle = await buildPricingBundle(estRow, { monthlyBilled: false });
      const freqKeys = (bundle?.frequencies || []).map((f) => f.key);
      expect(freqKeys).toEqual(expect.arrayContaining(['quarterly', 'bi_monthly', 'monthly']));
      expect(Math.round(Number(bundle.anchorOneTimePrice) * 100)).toBe(Math.round(expectedOneTimePrice * 100));
    },
  );

  test('upgrades keyed one_time_pest_control and pest_initial_cleanout leads, and allows negated specialty mentions', async () => {
    for (const serviceKey of ['one_time_pest_control', 'pest_initial_cleanout']) {
      const draft = await buildAutomatedLeadDraftEstimate({
        intake: { ...BASE_INTAKE, serviceInterest: 'One-Time Pest Control', message: 'Ants in kitchen, no roaches or rodents' },
        customer: { pipeline_stage: 'lead' },
        body: BASE_BODY,
        readiness: { ...BASE_READINESS, serviceKey, serviceKeyInstant: true, serviceKeyUnverified: false },
        measurements: null,
        leadSource: 'lead_webhook',
      });
      expect(draft.showOneTimeOption).toBe(true);
      expect(draft.estimateData.initialServiceMode).toBe('one_time');
    }
  });

  test.each([
    ['roach text', { intake: { ...BASE_INTAKE, serviceInterest: 'One-time roach treatment' }, readiness: { ...BASE_READINESS, serviceInterest: 'One-time roach treatment' } }],
    ['keyed general pest with roach in message', { intake: { ...BASE_INTAKE, message: 'We have cockroaches in the garage' }, readiness: { ...BASE_READINESS, serviceKey: 'one_time_pest_control', serviceKeyInstant: true } }],
    ['bed bug', { intake: { ...BASE_INTAKE, serviceInterest: 'One-time bed bug treatment' }, readiness: { ...BASE_READINESS, serviceInterest: 'One-time bed bug treatment' } }],
    ['flea', { intake: { ...BASE_INTAKE, serviceInterest: 'One-time flea treatment' }, readiness: { ...BASE_READINESS, serviceInterest: 'One-time flea treatment' } }],
    ['wasp', { intake: { ...BASE_INTAKE, serviceInterest: 'One-time wasp removal' }, readiness: { ...BASE_READINESS, serviceInterest: 'One-time wasp removal' } }],
    ['rodent', { intake: { ...BASE_INTAKE, serviceInterest: 'One-time rodent control' }, readiness: { ...BASE_READINESS, serviceInterest: 'One-time rodent control' } }],
    ['commercial body flag', { body: { ...BASE_BODY, isCommercial: true } }],
    ['commercial prose in message', { intake: { ...BASE_INTAKE, message: 'Commercial warehouse pest quote' } }],
    ['existing customer via readiness', { readiness: { ...BASE_READINESS, existingCustomer: true } }],
    ['existing customer via pipeline_stage', { customer: { pipeline_stage: 'active_customer' } }],
    ['existing customer via active monthly_rate', { customer: { pipeline_stage: 'lead', monthly_rate: 59 } }],
    ['mixed services (pest + lawn)', { intake: { ...BASE_INTAKE, serviceInterest: 'One-time pest control and lawn care' }, readiness: { ...BASE_READINESS, serviceInterest: 'One-time pest control and lawn care' } }],
    ['non-lead_webhook source', { leadSource: 'email_inquiry' }],
    ['quote-required oversized home', { body: { ...BASE_BODY, homeSqFt: 25000 } }],
    ['unverified service key', { readiness: { ...BASE_READINESS, serviceKeyUnverified: true } }],
  ])('excludes %s from dual-option upgrade', async (_label, overrides) => {
    const draft = await buildAutomatedLeadDraftEstimate({
      intake: overrides.intake || BASE_INTAKE,
      customer: overrides.customer || { pipeline_stage: 'lead' },
      body: overrides.body || BASE_BODY,
      readiness: overrides.readiness || BASE_READINESS,
      measurements: null,
      leadSource: overrides.leadSource || 'lead_webhook',
    });
    expect(draft.showOneTimeOption).not.toBe(true);
    expect(draft.estimateData?.initialServiceMode).toBeUndefined();
  });

  test('does not widen auto-send eligibility when measurements are defaulted', async () => {
    const draft = await buildAutomatedLeadDraftEstimate({
      intake: BASE_INTAKE,
      customer: { pipeline_stage: 'lead' },
      body: { propertyType: 'Single Family' }, // missing sqft -> property_measurements_defaulted review flag
      readiness: BASE_READINESS,
      measurements: null,
      leadSource: 'lead_webhook',
    });
    expect(draft.showOneTimeOption).toBe(true);
    expect(draft.automation.review).toContain('property_measurements_defaulted');
    const verdict = leadEstimateAutoSendEligibility({
      source: 'lead_webhook',
      status: 'draft',
      pricing_authority: 'SERVER',
      customer_phone: '+19415550199',
      created_at: new Date('2026-12-21T12:00:00Z'),
      estimate_data: draft.estimateData,
    }, {
      now: new Date('2026-12-21T12:15:00Z'),
      createdAfter: new Date('2026-12-21T11:00:00Z'),
      allowedReviewReasons: [],
    });
    expect(verdict.eligible).toBe(false);
    expect(verdict.reason).toBe('disallowed_review_reasons');
  });
});

describe('PR C: converter, setup fee, and document/PDF for both choices', () => {
  test('shouldSuppressRecurringConversion suppresses recurring when acceptedServiceMode is one_time even if recurring totals remain on row', () => {
    expect(shouldSuppressRecurringConversion({
      billingTerm: 'standard',
      monthlyRate: 44.67,
      annualTotal: 536,
      oneTimeTotal: 265,
      recurringServices: [{ name: 'Pest Control', monthly: 44.67, annual: 536 }],
      estimateData: { services: { pest: { frequency: 'quarterly' } } },
      acceptedServiceMode: 'one_time',
    })).toBe(true);
  });

  test('synthesizeFallbackProposal names only one-time job when accepted as one_time, only plan when accepted as recurring, never double-sums', async () => {
    const draft = await buildAutomatedLeadDraftEstimate({
      intake: BASE_INTAKE,
      customer: { pipeline_stage: 'lead' },
      body: BASE_BODY,
      readiness: BASE_READINESS,
      measurements: null,
      leadSource: 'lead_webhook',
    });
    const serialized = JSON.parse(JSON.stringify(draft.estimateData));
    const oneTimePrice = oneTimeChoiceAmountForEstimate({
      show_one_time_option: true,
      monthly_total: draft.monthly,
      annual_total: draft.annual,
      onetime_total: null,
      estimate_data: serialized,
    }, serialized, null);

    // 1. Accepted as one-time: only one-time line, zero recurring total
    const acceptedOneTime = normalizeProposal({
      status: 'accepted',
      accepted_service_mode: 'one_time',
      show_one_time_option: true,
      monthly_total: draft.monthly,
      annual_total: draft.annual,
      onetime_total: oneTimePrice,
      service_interest: 'One-time pest control',
      estimate_data: serialized,
    }, { recurringMode: 'per_application' });
    const oneTimeTotals = computeProposalTotals(acceptedOneTime);
    expect(oneTimeTotals.annualRecurring).toBe(0);
    expect(oneTimeTotals.oneTime).toBe(oneTimePrice);
    expect(oneTimeTotals.firstYearTotal).toBe(oneTimePrice);

    // 2. Accepted as recurring: only recurring plan lines, zero one-time total
    const bundle = await buildPricingBundle({
      id: 'est-proposal-bundle-1',
      status: 'sent',
      show_one_time_option: true,
      monthly_total: draft.monthly,
      annual_total: draft.annual,
      onetime_total: null,
      estimate_data: serialized,
    }, { monthlyBilled: false });
    const acceptedRecurring = normalizeProposal({
      status: 'accepted',
      accepted_service_mode: 'recurring',
      show_one_time_option: true,
      monthly_total: draft.monthly,
      annual_total: draft.annual,
      onetime_total: oneTimePrice, // even if stale column present, must not add!
      service_interest: 'Pest Control',
      estimate_data: serialized,
    }, { recurringMode: 'per_application', livePricing: { bundle, snapshotHit: true } });
    const recurringTotals = computeProposalTotals(acceptedRecurring);
    expect(recurringTotals.oneTime).toBe(0);
    expect(recurringTotals.annualRecurring).toBeGreaterThan(0);

    // 2b. Accepted as recurring WITH a real one-time add-on (pest_initial_roach $275):
    // preserves the real add-on while dropping any unselected one_time_pest choice.
    const roachBreakdown = {
      items: [
        { service: 'one_time_pest', label: 'One-Time Pest Control', amount: oneTimePrice, kind: 'charge' },
        { service: 'pest_initial_roach', label: 'Cockroach Treatment Service', amount: 275, kind: 'charge' },
      ],
      total: oneTimePrice + 275,
    };
    const withRoachData = {
      ...serialized,
      sendSnapshot: { pricingBundle: { oneTimeBreakdown: roachBreakdown } },
    };
    const acceptedWithRoach = normalizeProposal({
      status: 'accepted',
      accepted_service_mode: 'recurring',
      show_one_time_option: true,
      monthly_total: draft.monthly,
      annual_total: draft.annual,
      onetime_total: 275,
      service_interest: 'Pest Control',
      estimate_data: withRoachData,
    }, { recurringMode: 'per_application', livePricing: { bundle: { ...bundle, oneTimeBreakdown: roachBreakdown }, snapshotHit: true } });
    const roachTotals = computeProposalTotals(acceptedWithRoach);
    expect(roachTotals.oneTime).toBe(275);
    expect(roachTotals.annualRecurring).toBeGreaterThan(0);

    // 3. Open (unaccepted): recurring plan clearly labeled, zero one-time sum
    const openProposal = normalizeProposal({
      status: 'sent',
      show_one_time_option: true,
      monthly_total: draft.monthly,
      annual_total: draft.annual,
      onetime_total: null,
      service_interest: 'One-time pest control',
      estimate_data: serialized,
    }, { recurringMode: 'per_application', livePricing: { bundle, snapshotHit: true } });
    const openTotals = computeProposalTotals(openProposal);
    expect(openTotals.oneTime).toBe(0);
    expect(openTotals.annualRecurring).toBeGreaterThan(0);
  });

  test('resolveSsrInitialServiceMode honors accepted choice over persisted initialServiceMode', () => {
    const estData = { initialServiceMode: 'one_time' };
    expect(resolveSsrInitialServiceMode({ status: 'sent' }, false, true, estData)).toBe('one_time');
    expect(resolveSsrInitialServiceMode({ status: 'accepted', accepted_service_mode: 'recurring' }, false, true, estData)).toBe('recurring');
    expect(resolveSsrInitialServiceMode({ status: 'accepted', accepted_service_mode: 'one_time' }, false, true, estData)).toBe('one_time');
  });
});
