'use strict';

const { generateEstimate } = require('../services/pricing-engine/estimate-engine');
const {
  priceStandaloneFireAnt,
  priceTickControl,
  priceCommercialGermanRoach,
} = require('../services/pricing-engine/service-pricing');
const { estimatorNewServicesV1Live } = require('../config/feature-gates');

describe('Estimator New Services V1 (GATE_ESTIMATOR_NEW_SERVICES_V1)', () => {
  const prevGate = process.env.GATE_ESTIMATOR_NEW_SERVICES_V1;

  afterEach(() => {
    if (prevGate === undefined) delete process.env.GATE_ESTIMATOR_NEW_SERVICES_V1;
    else process.env.GATE_ESTIMATOR_NEW_SERVICES_V1 = prevGate;
  });

  test('gate reader is strict === "true" and dark by default', () => {
    delete process.env.GATE_ESTIMATOR_NEW_SERVICES_V1;
    expect(estimatorNewServicesV1Live()).toBe(false);
    process.env.GATE_ESTIMATOR_NEW_SERVICES_V1 = '1';
    expect(estimatorNewServicesV1Live()).toBe(false);
    process.env.GATE_ESTIMATOR_NEW_SERVICES_V1 = 'true';
    expect(estimatorNewServicesV1Live()).toBe(true);
  });

  test('gate OFF rejects fire_ant and tick_control instead of silently dropping them', () => {
    delete process.env.GATE_ESTIMATOR_NEW_SERVICES_V1;
    expect(() => generateEstimate({
      lawnSqFt: 5000,
      services: { fireAnt: { areaSqFt: 5000 } },
    })).toThrow(/disabled/i);
    expect(() => generateEstimate({
      lawnSqFt: 5000,
      services: { tickControl: { areaSqFt: 5000, visits: 1 } },
    })).toThrow(/disabled/i);

    // Persisted Fire Ant / Tick Control estimates are also refused on accept/send when gate is off
    const { gatedAddOnCustomerRefusal, gatedAddOnStaffRefusal } = require('../services/pricing-engine/v1-legacy-mapper');
    const storedFireAnt = { engineResult: { lineItems: [{ service: 'area_addon_fire_ant_yard', price: 199 }] } };
    expect(gatedAddOnCustomerRefusal(storedFireAnt)?.code).toBe('ESTIMATOR_NEW_SERVICES_DISABLED');
    expect(gatedAddOnStaffRefusal(storedFireAnt, 'sending')?.code).toBe('ESTIMATOR_NEW_SERVICES_DISABLED');
  });

  test('gate ON prices standalone Fire Ant Yard Treatment cleanly with $199 floor and >20k custom quote', () => {
    process.env.GATE_ESTIMATOR_NEW_SERVICES_V1 = 'true';
    const small = priceStandaloneFireAnt({}, { areaSqFt: 3000 });
    expect(small.price).toBe(199);
    expect(small.quoteRequired).toBe(false);

    const large = priceStandaloneFireAnt({}, { areaSqFt: 15000 });
    expect(large.price).toBeGreaterThan(199);

    const huge = priceStandaloneFireAnt({}, { areaSqFt: 25000 });
    expect(huge.price).toBeNull();
    expect(huge.requiresCustomQuote).toBe(true);

    const est = generateEstimate({ lawnSqFt: 5000, services: { fireAnt: { areaSqFt: 5000 } } });
    const row = est.lineItems.find((l) => l.service === 'area_addon_fire_ant_yard');
    expect(row?.price).toBeGreaterThanOrEqual(199);
    expect(row?.catalogServiceKey).toBe('area_addon_fire_ant_yard');
    expect(row?.total).toBeUndefined();

    // Mapped specialty row preserves catalogServiceKey for booking
    const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
    const legacy = mapV1ToLegacyShape(est);
    const mappedFa = (legacy.specItems || legacy.oneTime?.specItems || []).find((l) => l.service === 'area_addon_fire_ant_yard');
    expect(mappedFa?.catalogServiceKey).toBe('area_addon_fire_ant_yard');

    // Enforces TopChoice annual 1x/yr limit when property history already has an application
    const blocked = priceStandaloneFireAnt({}, {
      areaSqFt: 5000,
      history: { available: true, asOf: '2026-11-28', byKey: { fire_ant_yard: { dates: ['2026-06-01'] } } },
    });
    expect(blocked.price).toBeNull();
    expect(blocked.customQuoteReason).toBe('area_addon_yearly_limit_reached');

    // Unavailable history routes to staff review rather than silently issuing a price
    const unavailable = priceStandaloneFireAnt({}, {
      areaSqFt: 5000,
      history: { available: false, reason: 'history_unavailable' },
    });
    expect(unavailable.price).toBeNull();
    expect(unavailable.requiresManualReview).toBe(true);
    expect(unavailable.customQuoteReason).toBe('area_addon_history_unavailable');

    // Rejects selecting BOTH standalone Fire Ant and same-trip fire_ant_yard add-on
    expect(() => generateEstimate({
      lawnSqFt: 5000,
      services: {
        fireAnt: { areaSqFt: 5000 },
        areaAddOns: [{ key: 'fire_ant_yard', areaSqFt: 5000 }],
      },
    })).toThrow(/not both/i);
  });

  test('fire-ant annual limit recheck stays active when GATE_AREA_ADDONS is off and reads proposal collections', async () => {
    const prevAreaGate = process.env.GATE_AREA_ADDONS;
    try {
      delete process.env.GATE_AREA_ADDONS;
      process.env.GATE_ESTIMATOR_NEW_SERVICES_V1 = 'true';
      const { soldAddOnKeys, quoteAreaAddOnHistory } = require('../services/area-addon-limits');

      const proposalData = {
        proposal: {
          enabled: true,
          buildings: [
            { name: 'Main', lineItems: [{ service: 'area_addon_fire_ant_yard', price: 199 }] },
          ],
        },
      };
      expect(soldAddOnKeys(proposalData)).toContain('fire_ant_yard');
      // Normalized proposal preserves fire-ant identity for annual limit rechecks
      const { normalizeProposal } = require('../services/estimate-proposal');
      const normalizedProposal = normalizeProposal({ estimate_data: proposalData });
      expect(soldAddOnKeys({ proposal: normalizedProposal })).toContain('fire_ant_yard');
      // Unitemized enabled proposal falls back to authoritative engine container
      const unitemizedProposal = {
        proposal: { enabled: true },
        engineResult: { lineItems: [{ service: 'area_addon_fire_ant_yard', price: 199 }] },
      };
      expect(soldAddOnKeys(unitemizedProposal)).toContain('fire_ant_yard');
      const historyCheck = await quoteAreaAddOnHistory(null, {
        entries: [{ key: 'fire_ant_yard' }],
        customerId: '00000000-0000-4000-8000-000000000001',
        requesterRole: 'field',
      });
      expect(historyCheck).toEqual({ available: false, reason: 'history_not_authorized' });
    } finally {
      if (prevAreaGate === undefined) delete process.env.GATE_AREA_ADDONS;
      else process.env.GATE_AREA_ADDONS = prevAreaGate;
    }
  });

  test('proposal keeps the GATE_AREA_ADDONS fire_ant_yard add-on identity (shared catalog key does not make it standalone)', () => {
    const { normalizeProposal } = require('../services/estimate-proposal');
    const mk = (line) => normalizeProposal({
      estimate_data: { proposal: { enabled: true, buildings: [{ name: 'Main', lineItems: [line] }] } },
    });
    const addOn = mk({ description: 'Fire ant yard add-on', service: 'area_addon', catalogServiceKey: 'area_addon_fire_ant_yard', addOnKey: 'fire_ant_yard', unitPrice: 99, quantity: 1 });
    const addOnLine = JSON.stringify(addOn);
    expect(addOnLine).not.toContain('"service":"area_addon_fire_ant_yard"');
    const standalone = mk({ description: 'Fire ant yard treatment', service: 'area_addon_fire_ant_yard', unitPrice: 199, quantity: 1 });
    expect(JSON.stringify(standalone)).toContain('"service":"area_addon_fire_ant_yard"');
  });

  test('standalone Fire Ant is not a general-pest item (no interior/eave preference controls)', () => {
    const { isGeneralPestOneTimeItem } = require('../routes/estimate-public');
    expect(isGeneralPestOneTimeItem({ service: 'area_addon_fire_ant_yard', name: 'Fire Ant Yard Treatment (Annual Broadcast)' })).toBe(false);
    expect(isGeneralPestOneTimeItem({ service: 'one_time_pest', name: 'One-Time Pest Control' })).toBe(true);
  });

  test('non-capacity one-time booking floors the visit at standalone Fire Ant on-site minutes', () => {
    const { resolveEstimateSlotProfile } = require('../services/estimate-slot-availability');
    const estimate = {
      id: 'est-fa',
      service_interest: 'Fire Ant Yard Treatment',
      estimate_data: {
        result: { oneTime: { specItems: [{ service: 'area_addon_fire_ant_yard', name: 'Fire Ant Yard Treatment', price: 450, onSiteMinutes: 71, areaSqFt: 20000 }], total: 450 } },
      },
    };
    const profile = resolveEstimateSlotProfile(estimate, { serviceMode: 'one_time' });
    expect(profile.durationMinutes).toBeGreaterThanOrEqual(71);
  });

  test('gate ON prices Tick Control single-visit yard knockdown, scales up to 20k sq ft, stamps derived-turf review, and >20k custom quote', () => {
    process.env.GATE_ESTIMATOR_NEW_SERVICES_V1 = 'true';
    const oneVisit = priceTickControl({}, { areaSqFt: 5000 });
    const largeVisit = priceTickControl({}, { areaSqFt: 20000 });
    expect(oneVisit.price).toBeGreaterThanOrEqual(175);
    expect(largeVisit.price).toBeGreaterThan(175);
    expect(oneVisit.visits).toBe(1);
    expect(oneVisit.total).toBeUndefined();

    const huge = priceTickControl({}, { areaSqFt: 22000 });
    expect(huge.price).toBeNull();
    expect(huge.requiresCustomQuote).toBe(true);

    const est = generateEstimate({ lawnSqFt: 5000, services: { tickControl: { areaSqFt: 5000 } } });
    expect(est.lineItems.find((l) => l.service === 'tick_control')?.price).toBe(oneVisit.price);
    // Booking keeps the purchased catalog row (Tick Control Service), priced or custom quote.
    expect(oneVisit.catalogServiceKey).toBe('tick_control');
    expect(huge.catalogServiceKey).toBe('tick_control');
    expect(est.lineItems.find((l) => l.service === 'tick_control')?.catalogServiceKey).toBe('tick_control');
    const { resolveEstimateSlotProfile } = require('../services/estimate-slot-availability');
    const tickProfile = resolveEstimateSlotProfile({
      id: 'est-tick',
      service_interest: 'Tick Control',
      estimate_data: { result: { oneTime: { specItems: [{ ...oneVisit, name: oneVisit.label }], total: oneVisit.price } } },
    }, { serviceMode: 'one_time' });
    expect(tickProfile.services[0].catalogServiceKey).toBe('tick_control');

    // Derived low-confidence turf without explicit area stamps manual review and withholds billable price
    const derivedEst = generateEstimate({ homeSqFt: 2000, lotSqFt: 10000, services: { tickControl: {} } });
    const derivedRow = derivedEst.lineItems.find((l) => l.service === 'tick_control');
    expect(derivedRow.price).toBeNull();
    expect(derivedRow.quoteRequired).toBe(true);
    expect(derivedRow.requiresManualReview).toBe(true);
    expect(derivedRow.customQuoteReason).toBe('low_confidence_turf_requires_field_verification');
    expect(derivedEst.summary.oneTimeTotal).toBe(0);
  });

  test('gate ON auto-prices Commercial/Restaurant German Roach with $650 base + $100/1500 sf, requires verified building size, stamps commercialPricingMode, and uses commercial copy', () => {
    process.env.GATE_ESTIMATOR_NEW_SERVICES_V1 = 'true';
    const unmeasured = priceCommercialGermanRoach({});
    expect(unmeasured.price).toBeNull();
    expect(unmeasured.quoteRequired).toBe(true);
    expect(unmeasured.requiresMeasurement).toBe(true);

    const unverified = priceCommercialGermanRoach({ homeSqFt: 2000, buildingSizeMeasured: false });
    expect(unverified.price).toBeNull();
    expect(unverified.quoteRequired).toBe(true);

    const base = priceCommercialGermanRoach({ homeSqFt: 2000 }, { hasActiveCommercialPestPlan: true });
    expect(base.price).toBe(650);
    expect(base.visits).toBe(4);
    expect(base.commercialPricingMode).toBe('auto_estimate');
    expect(base.requiresMonthlyPestPlan).toBe(true);

    // Without active or bundled monthly commercial pest plan -> routes to staff review
    const noPlan = priceCommercialGermanRoach({ homeSqFt: 2000 });
    expect(noPlan.price).toBeNull();
    expect(noPlan.quoteRequired).toBe(true);
    expect(noPlan.requiresManualReview).toBe(true);
    expect(noPlan.customQuoteReason).toBe('commercial_german_roach_requires_monthly_pest_plan');
    expect(noPlan.estimatedPrice).toBe(650);

    const { resolveOneTimeServiceCopy, oneTimeOnlyIntelligenceCopy } = require('../services/estimate-one-time-copy');
    const copy = resolveOneTimeServiceCopy(base);
    expect(copy.key).toBe('commercial_german_roach');
    expect(copy.outcome).toMatch(/monthly commercial pest plan/i);
    expect(copy.outcome).not.toMatch(/every room/i);

    const pageCopy = oneTimeOnlyIntelligenceCopy([base]);
    expect(pageCopy.key).toBe('commercial_german_roach');
    expect(pageCopy.hero.h1).toMatch(/Commercial German Roach/i);
    expect(pageCopy.aiBody).toMatch(/square footage/i);

    const bigger = priceCommercialGermanRoach({ homeSqFt: 4000 }, { hasActiveCommercialPestPlan: true });
    expect(bigger.price).toBe(750);

    const huge = priceCommercialGermanRoach({ homeSqFt: 12000 }, { hasActiveCommercialPestPlan: true });
    expect(huge.price).toBeNull();
    expect(huge.requiresCustomQuote).toBe(true);

    // Unmeasured building flagged on generateEstimate input -> manual quote (never $650)
    const unmeasuredEst = generateEstimate({
      isCommercial: true,
      homeSqFt: 2500,
      buildingSizeMeasured: false,
      verifiedActiveMonthlyCommercialPestPlan: true,
      services: { germanRoach: { severity: 'heavy' } },
    });
    const unmeasuredRow = unmeasuredEst.lineItems.find((l) => l.service === 'german_roach');
    expect(unmeasuredRow.price).toBeNull();
    expect(unmeasuredRow.commercialPricingMode).toBe('manual_quote');

    // Without verified monthly plan (or with only quarterly pest) -> manual review, no $650 auto-price
    const unverifiedPlanEst = generateEstimate({
      isCommercial: true,
      homeSqFt: 2500,
      services: { germanRoach: { severity: 'heavy' } },
    });
    const unverifiedPlanRow = unverifiedPlanEst.lineItems.find((l) => l.service === 'german_roach');
    expect(unverifiedPlanRow.price).toBeNull();
    expect(unverifiedPlanRow.requiresManualReview).toBe(true);

    const est = generateEstimate({
      isCommercial: true,
      homeSqFt: 2500,
      verifiedActiveMonthlyCommercialPestPlan: true,
      services: { germanRoach: { severity: 'heavy' } },
    });
    const row = est.lineItems.find((l) => l.service === 'german_roach');
    expect(row).toBeTruthy();
    expect(row.price).toBe(650);
    expect(row.isCommercial).toBe(true);
    expect(row.commercialPricingMode).toBe('auto_estimate');
  });

  describe('hasActiveMonthlyCommercialPestPlan cadence', () => {
    const { hasActiveMonthlyCommercialPestPlan } = require('../services/waveguard-existing-services');
    function fakeDb(rows) {
      const builder = {
        columnInfo: async () => ({ service_type: {}, status: {}, scheduled_date: {}, recurring_pattern: {}, is_recurring: {} }),
        where() { return builder; },
        whereNotIn() { return builder; },
        select: async () => rows,
      };
      return () => builder;
    }
    const row = (recurring_pattern) => ({
      service_type: 'Commercial Pest Control', status: 'in_progress', scheduled_date: '2026-12-01', recurring_pattern,
    });

    test.each(['monthly', 'monthly_nth_weekday'])('%s commercial pest plan counts as monthly', async (pattern) => {
      await expect(hasActiveMonthlyCommercialPestPlan(fakeDb([row(pattern)]), 'cust-1')).resolves.toBe(true);
    });

    test('quarterly commercial pest plan does not count', async () => {
      await expect(hasActiveMonthlyCommercialPestPlan(fakeDb([row('quarterly')]), 'cust-1')).resolves.toBe(false);
    });
  });
});
