'use strict';

const { generateEstimate } = require('../services/pricing-engine/estimate-engine');
const {
  priceFireAntYardStandalone,
  priceTickControl,
  priceCommercialGermanRoach,
  priceAreaAddOn,
} = require('../services/pricing-engine/service-pricing');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const { areaAddOnReplayOverrides } = require('../services/estimate-area-addon-knob-replay');
const { savedNewServicesV1ReplayOverrides } = require('../services/estimate-new-services-v1-replay');
const { CLIENT_IDENTITY_FIELDS, sanitizeClientIdentityFields } = require('../services/estimate-client-identity-fields');
const { AREA_ADDONS, GLOBAL } = require('../services/pricing-engine/constants');
const { estimatorNewServicesV1Live } = require('../config/feature-gates');
// The prices here were worked out with 20 minutes of driving. price-drive-time-12.test.js has the prices at today's 12.
require('../services/pricing-engine/constants').GLOBAL.DRIVE_TIME = 20;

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

  test('gate ON unifies standalone Fire Ant onto live $99/$129/$169 Area Add-Ons up to 20k sq ft with >20k custom quote', () => {
    process.env.GATE_ESTIMATOR_NEW_SERVICES_V1 = 'true';
    const prevAreaGate = process.env.GATE_AREA_ADDONS;
    delete process.env.GATE_AREA_ADDONS;
    try {
      expect(priceFireAntYardStandalone({}, { areaSqFt: 3000 })).toMatchObject({ price: 99, tierSqFt: 3000, quoteRequired: false, discountable: false });
      expect(priceFireAntYardStandalone({}, { areaSqFt: 5000 })).toMatchObject({ price: 129, tierSqFt: 5000, quoteRequired: false, discountable: false });
      expect(priceFireAntYardStandalone({}, { areaSqFt: 8000 })).toMatchObject({ price: 169, tierSqFt: 8000, quoteRequired: false, discountable: false });
      expect(priceFireAntYardStandalone({}, { areaSqFt: 12000 })).toMatchObject({ price: 219, tierSqFt: 12000, quoteRequired: false, discountable: false });
      expect(priceFireAntYardStandalone({}, { areaSqFt: 16000 })).toMatchObject({ price: 269, tierSqFt: 16000, quoteRequired: false, discountable: false });
      expect(priceFireAntYardStandalone({}, { areaSqFt: 20000 })).toMatchObject({ price: 319, tierSqFt: 20000, quoteRequired: false, discountable: false });

      const huge = priceFireAntYardStandalone({}, { areaSqFt: 25000 });
      expect(huge.price).toBeNull();
      expect(huge.requiresCustomQuote).toBe(true);

      // Direct priceAreaAddOn and services.areaAddOns STILL fail closed with 400 when GATE_AREA_ADDONS is off.
      expect(() => priceAreaAddOn('fire_ant_yard', { areaSqFt: 5000 })).toThrow(expect.objectContaining({ code: 'AREA_ADDONS_GATED' }));

      const est = generateEstimate({ lawnSqFt: 5000, services: { fireAnt: { areaSqFt: 5000 } } });
      const row = est.lineItems.find((l) => l.service === 'area_addon_fire_ant_yard');
      expect(row?.price).toBe(129);
      expect(row?.tierSqFt).toBe(5000);
      expect(row?.discountable).toBe(false);
      expect(row?.pricingKnobs).toMatchObject({ materialPer1000: 3.66, tiers: [3000, 5000, 8000, 12000, 16000, 20000] });
      expect(row?.catalogServiceKey).toBe('area_addon_fire_ant_yard');
      expect(row?.total).toBeUndefined();

      // Recurring-customer perk and WaveGuard discounts never apply to standalone Fire Ant.
      const recurringEst = generateEstimate({
        lawnSqFt: 5000,
        isRecurringCustomer: true,
        services: { pest: { tier: 'standard' }, fireAnt: { areaSqFt: 5000 } },
      });
      const recRow = recurringEst.lineItems.find((l) => l.service === 'area_addon_fire_ant_yard');
      expect(recRow?.price).toBe(129);

      // Mapped specialty row preserves catalogServiceKey, pricingKnobs, and tierSqFt for replay/booking.
      const legacy = mapV1ToLegacyShape(est);
      const mappedFa = (legacy.specItems || legacy.oneTime?.specItems || []).find((l) => l.service === 'area_addon_fire_ant_yard');
      expect(mappedFa?.catalogServiceKey).toBe('area_addon_fire_ant_yard');
      expect(mappedFa?.tierSqFt).toBe(5000);
      expect(mappedFa?.pricingKnobs).toMatchObject({ tiers: [3000, 5000, 8000, 12000, 16000, 20000] });
      expect(mappedFa?.discountable).toBe(false);

      // Enforces TopChoice annual 1x/yr limit when property history already has an application.
      const blocked = priceFireAntYardStandalone({}, {
        areaSqFt: 5000,
        history: { available: true, asOf: '2026-11-28', byKey: { fire_ant_yard: { dates: ['2026-06-01'] } } },
      });
      expect(blocked.price).toBeNull();
      expect(blocked.customQuoteReason).toBe('area_addon_yearly_limit_reached');

      // Unavailable history routes to staff review rather than silently issuing a price.
      const unavailable = priceFireAntYardStandalone({}, {
        areaSqFt: 5000,
        history: { available: false, reason: 'history_unavailable' },
      });
      expect(unavailable.price).toBeNull();
      expect(unavailable.requiresManualReview).toBe(true);
      expect(unavailable.customQuoteReason).toBe('area_addon_history_unavailable');

      // Rejects selecting BOTH standalone Fire Ant and same-trip fire_ant_yard add-on.
      expect(() => generateEstimate({
        lawnSqFt: 5000,
        services: {
          fireAnt: { areaSqFt: 5000 },
          areaAddOns: [{ key: 'fire_ant_yard', areaSqFt: 5000 }],
        },
      })).toThrow(/not both/i);
    } finally {
      if (prevAreaGate === undefined) delete process.env.GATE_AREA_ADDONS;
      else process.env.GATE_AREA_ADDONS = prevAreaGate;
    }
  });

  test('saved Fire Ant / Tick / Commercial German Roach quotes replay cleanly when GATE_ESTIMATOR_NEW_SERVICES_V1 is toggled off, while new/forged quotes remain blocked', () => {
    process.env.GATE_ESTIMATOR_NEW_SERVICES_V1 = 'true';
    const fireAntEst = generateEstimate({ lawnSqFt: 5000, services: { fireAnt: { areaSqFt: 5000 } } });
    const fireAntLegacy = mapV1ToLegacyShape(fireAntEst);
    const tickEst = generateEstimate({ lawnSqFt: 5000, services: { tickControl: { areaSqFt: 5000 } } });
    const tickLegacy = mapV1ToLegacyShape(tickEst);
    const roachEst = generateEstimate({
      isCommercial: true,
      homeSqFt: 2500,
      verifiedActiveMonthlyCommercialPestPlan: true,
      services: { germanRoach: { severity: 'heavy' } },
    });
    const roachLegacy = mapV1ToLegacyShape(roachEst);

    const savedLabor = GLOBAL.LABOR_RATE;
    const savedTiers = [...AREA_ADDONS.items.fire_ant_yard.tiers];
    try {
      // Mutate globals and toggle gate OFF after save.
      delete process.env.GATE_ESTIMATOR_NEW_SERVICES_V1;
      GLOBAL.LABOR_RATE = savedLabor * 2;
      AREA_ADDONS.items.fire_ant_yard.tiers = [3000, 5000];

      // Forged client replay flags are stripped by CLIENT_IDENTITY_FIELDS and still refused 400.
      expect(CLIENT_IDENTITY_FIELDS).toContain('savedNewServicesV1Keys');
      const forged = sanitizeClientIdentityFields({
        lawnSqFt: 5000,
        services: { fireAnt: { areaSqFt: 5000 } },
        savedEstimateReplay: true,
        savedNewServicesV1Keys: ['area_addon_fire_ant_yard'],
      });
      expect(() => generateEstimate(forged)).toThrow(/disabled/i);

      // Saved Fire Ant replays frozen $129 price via stored pricingKnobs & server replay keys without throwing 400.
      const savedFaData = { result: fireAntLegacy, engineResult: fireAntEst };
      const replayedFa = generateEstimate({
        lawnSqFt: 5000,
        services: { fireAnt: { areaSqFt: 5000 } },
        savedEstimateReplay: true,
        ...areaAddOnReplayOverrides(savedFaData),
        ...savedNewServicesV1ReplayOverrides(savedFaData),
      });
      expect(replayedFa.lineItems.find((l) => l.service === 'area_addon_fire_ant_yard')?.price).toBe(129);

      // Saved Tick replays cleanly when gate is off.
      const savedTickData = { result: tickLegacy, engineResult: tickEst };
      const replayedTick = generateEstimate({
        lawnSqFt: 5000,
        services: { tickControl: { areaSqFt: 5000 } },
        savedEstimateReplay: true,
        ...savedNewServicesV1ReplayOverrides(savedTickData),
      });
      expect(replayedTick.lineItems.find((l) => l.service === 'tick_control')?.price).toBe(
        tickEst.lineItems.find((l) => l.service === 'tick_control')?.price,
      );

      // Saved auto-priced Commercial German Roach replays $650 auto_estimate when gate is off.
      const savedRoachData = { result: roachLegacy, engineResult: roachEst };
      const replayedRoach = generateEstimate({
        isCommercial: true,
        homeSqFt: 2500,
        verifiedActiveMonthlyCommercialPestPlan: true,
        services: { germanRoach: { severity: 'heavy' } },
        savedEstimateReplay: true,
        ...savedNewServicesV1ReplayOverrides(savedRoachData),
      });
      expect(replayedRoach.lineItems.find((l) => l.service === 'german_roach')).toMatchObject({
        price: 650,
        commercialPricingMode: 'auto_estimate',
      });

      // Adding Fire Ant during an edit/add-service mutation while gate is off still throws 400.
      expect(() => generateEstimate({
        lawnSqFt: 5000,
        services: { fireAnt: { areaSqFt: 5000 } },
        savedEstimateReplay: true,
        addedServiceKeys: ['area_addon_fire_ant_yard'],
        ...savedNewServicesV1ReplayOverrides(savedFaData),
      })).toThrow(/disabled/i);

      // Codex P1 fix: pre-unification unstamped Fire Ant rows ($199 @ 5k, $285 @ 15k, no pricingKnobs)
      // never enter the UNSTAMPED area-add-on fallback and preserve their stored price across replays
      // whether GATE_ESTIMATOR_NEW_SERVICES_V1 is off OR back on (and stay unstamped across replays).
      const preUnification5k = {
        result: { oneTime: { specItems: [{ service: 'area_addon_fire_ant_yard', name: 'Fire Ant Yard Treatment', areaSqFt: 5000, price: 199 }] } },
      };
      const preUnification15k = {
        result: { oneTime: { specItems: [{ service: 'area_addon_fire_ant_yard', name: 'Fire Ant Yard Treatment', areaSqFt: 15000, price: 285 }] } },
      };
      expect(areaAddOnReplayOverrides(preUnification5k)).toEqual({});
      expect(areaAddOnReplayOverrides(preUnification15k)).toEqual({});

      for (const gateVal of [undefined, 'true']) {
        if (gateVal === undefined) delete process.env.GATE_ESTIMATOR_NEW_SERVICES_V1;
        else process.env.GATE_ESTIMATOR_NEW_SERVICES_V1 = gateVal;

        const r5 = generateEstimate({
          lawnSqFt: 5000,
          services: { fireAnt: { areaSqFt: 5000 } },
          savedEstimateReplay: true,
          ...areaAddOnReplayOverrides(preUnification5k),
          ...savedNewServicesV1ReplayOverrides(preUnification5k),
        });
        const row5 = r5.lineItems.find((l) => l.service === 'area_addon_fire_ant_yard');
        expect(row5).toMatchObject({ price: 199, quoteRequired: false });
        expect(row5.pricingKnobs).toBeUndefined();

        const r15 = generateEstimate({
          lawnSqFt: 15000,
          services: { fireAnt: { areaSqFt: 15000 } },
          savedEstimateReplay: true,
          ...areaAddOnReplayOverrides(preUnification15k),
          ...savedNewServicesV1ReplayOverrides(preUnification15k),
        });
        const row15 = r15.lineItems.find((l) => l.service === 'area_addon_fire_ant_yard');
        expect(row15).toMatchObject({ price: 285, quoteRequired: false });
        expect(row15.requiresCustomQuote).toBeUndefined();
        expect(row15.pricingKnobs).toBeUndefined();

        // Pre-unification Fire Ant quote with a 10% manual discount keeps its $179.10 net amount on replay.
        const discountedLegacy = generateEstimate({
          lawnSqFt: 5000,
          services: { fireAnt: { areaSqFt: 5000 } },
          savedEstimateReplay: true,
          manualDiscount: { type: 'PERCENT', value: 10, label: 'Legacy 10%' },
          ...areaAddOnReplayOverrides(preUnification5k),
          ...savedNewServicesV1ReplayOverrides(preUnification5k),
        });
        const discountedRow = discountedLegacy.lineItems.find((l) => l.service === 'area_addon_fire_ant_yard');
        expect(discountedRow).toMatchObject({ price: 199, manualFinalOneTime: 179.1 });
        expect(discountedLegacy.summary.oneTimeTotal).toBe(179.1);
      }
    } finally {
      GLOBAL.LABOR_RATE = savedLabor;
      AREA_ADDONS.items.fire_ant_yard.tiers = savedTiers;
    }

    // New unified Fire Ant quotes are non-discountable under manual discounts too.
    process.env.GATE_ESTIMATOR_NEW_SERVICES_V1 = 'true';
    const unifiedManualDiscount = generateEstimate({
      lawnSqFt: 5000,
      services: { fireAnt: { areaSqFt: 5000 } },
      manualDiscount: { type: 'PERCENT', value: 10, label: 'Should not apply' },
    });
    expect(unifiedManualDiscount.lineItems.find((l) => l.service === 'area_addon_fire_ant_yard')).toMatchObject({
      price: 129,
      discountable: false,
    });
    expect(unifiedManualDiscount.summary.oneTimeTotal).toBe(129);

    // Forged client savedStandaloneFireAntPrice is stripped and cannot override live $129 pricing.
    process.env.GATE_ESTIMATOR_NEW_SERVICES_V1 = 'true';
    expect(CLIENT_IDENTITY_FIELDS).toContain('savedStandaloneFireAntPrice');
    const strippedLegacy = sanitizeClientIdentityFields({
      lawnSqFt: 5000,
      services: { fireAnt: { areaSqFt: 5000 } },
      savedStandaloneFireAntPrice: 199,
    });
    const freshLive = generateEstimate(strippedLegacy);
    expect(freshLive.lineItems.find((l) => l.service === 'area_addon_fire_ant_yard')?.price).toBe(129);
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
