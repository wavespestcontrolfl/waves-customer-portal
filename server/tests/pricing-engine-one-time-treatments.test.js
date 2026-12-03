const {
  calculatePropertyProfile,
  generateEstimate,
  priceLawnCare,
  priceOneTimeLawn,
  priceOneTimeMosquito,
  priceOneTimePest,
  pricePestControl,
  priceFoamDrill,
  constants,
} = require('../services/pricing-engine');

// One-time pest = max(floor, quarterlyPerApp × multiplier, (quarterlyPerApp + setup) × (1 + buffer))
// (owner 2026-11-26: 1.8x, and never under 10% over the first visit of a plan).
function expectedOneTimePest(quarterlyPerApp) {
  const { floor } = constants.ONE_TIME.pest;
  const { multiplier, firstVisitBufferPct } = constants.ONE_TIME.pest.newRule;
  const firstVisitMin = Math.round(Math.round((quarterlyPerApp + constants.PEST.initialFee) * (1 + firstVisitBufferPct) * 100) / 100);
  return Math.max(floor, Math.round(quarterlyPerApp * multiplier), firstVisitMin);
}

function property(overrides = {}) {
  return calculatePropertyProfile({
    homeSqFt: 2000,
    stories: 1,
    lotSqFt: 10000,
    propertyType: 'single_family',
    zone: 'A',
    features: { shrubs: 'moderate', trees: 'moderate', complexity: 'standard' },
    ...overrides,
  });
}

function estimateInput(overrides = {}) {
  return {
    homeSqFt: 2000,
    stories: 1,
    lotSqFt: 10000,
    propertyType: 'single_family',
    zone: 'A',
    features: { shrubs: 'moderate', trees: 'moderate', complexity: 'standard' },
    paymentMethod: 'card',
    ...overrides,
  };
}

describe('pricing engine one-time treatment rules', () => {
  test('one-time pest = (quarterly baseline + setup) × premium, floor, and no zone multiplier', () => {
    const p = property();
    const recurringBase = pricePestControl(p, { frequency: 'quarterly', roachType: 'none' }).basePrice;
    const result = priceOneTimePest(p, { urgency: 'NONE', afterHours: false, isRecurringCustomer: false });

    expect(recurringBase).toBe(112);
    expect(result.quarterlyPerApp).toBe(112);
    expect(result.multiplier).toBe(constants.ONE_TIME.pest.newRule.multiplier);
    expect(result.price).toBe(expectedOneTimePest(recurringBase));
    // One-time must cost strictly more than recurring visit 1 ($99 setup + quarterly rate).
    expect(result.price).toBeGreaterThan(recurringBase + constants.PEST.initialFee);
    expect(result.discount?.appliedDiscounts || []).not.toContainEqual(expect.objectContaining({ type: 'waveguard' }));

    const zoneA = generateEstimate(estimateInput({ zone: 'A', services: { oneTimePest: { urgency: 'NONE' } } }));
    const zoneD = generateEstimate(estimateInput({ zone: 'D', services: { oneTimePest: { urgency: 'NONE' } } }));
    expect(zoneA.lineItems.find(i => i.service === 'one_time_pest').price).toBe(
      zoneD.lineItems.find(i => i.service === 'one_time_pest').price
    );
  });

  test('one-time pest applies urgency but not WaveGuard tier discount', () => {
    const p = property();
    const base = expectedOneTimePest(pricePestControl(p, { frequency: 'quarterly' }).basePrice);
    const result = priceOneTimePest(p, { urgency: 'URGENT', afterHours: true, isRecurringCustomer: false });

    expect(result.urgencyMultiplier).toBe(2);
    expect(result.price).toBe(Math.max(constants.ONE_TIME.pest.floor, Math.round(base * 2)));
  });

  test('one-time pest recurring-customer perk is 15% and is not applied twice', () => {
    const p = property({
      homeSqFt: 10000,
      lotSqFt: 30000,
      features: { shrubs: 'heavy', trees: 'heavy', complexity: 'complex', nearWater: true, largeDriveway: true },
    });
    const recurringBase = pricePestControl(p, { frequency: 'quarterly' }).basePrice;
    const preDiscount = expectedOneTimePest(recurringBase);
    // 15% off, then never to or under recurring visit 1 (quarterly + $99): on a big home the 10% first-visit
    // minimum on the list price (owner 2026-11-26) leaves the perk's result under visit 1, so the clamp holds it $1 above.
    const expected = Math.max(
      constants.ONE_TIME.pest.floor,
      Math.round(preDiscount * 0.85),
      recurringBase + constants.PEST.initialFee + 1,
    );
    const direct = priceOneTimePest(p, { urgency: 'NONE', isRecurringCustomer: true });

    expect(direct.recurringCustomerDiscountRate).toBe(0.15);
    expect(direct.price).toBe(expected);

    const estimate = generateEstimate({
      homeSqFt: 10000,
      stories: 1,
      lotSqFt: 30000,
      propertyType: 'single_family',
      zone: 'A',
      features: { shrubs: 'heavy', trees: 'heavy', complexity: 'complex', nearWater: true, largeDriveway: true },
      isRecurringCustomer: true,
      services: { oneTimePest: { urgency: 'NONE' } },
    });
    const item = estimate.lineItems.find(i => i.service === 'one_time_pest');
    const expectedEffectiveRate = Math.round(
      (direct.recurringCustomerDiscountAmount / direct.subtotalBeforeRecurringCustomerDiscount) * 10000,
    ) / 10000;
    expect(item.priceAfterDiscount).toBe(expected);
    expect(estimate.summary.oneTimeTotal).toBe(expected);
    expect(item.discount.appliedDiscounts).toEqual([
      expect.objectContaining({ type: 'recurring_customer_one_time_perk', amount: expectedEffectiveRate }),
    ]);
    expect(item.discount.appliedDiscounts).not.toContainEqual(expect.objectContaining({ type: 'waveguard' }));
  });

  test('one-time lawn preserves recurring baseline, treatment multiplier, urgency, perk, and floor', () => {
    const p = property({ measuredTurfSf: 6000 });
    // Reference call mirrors priceOneTimeLawn's baseline derivation exactly:
    // raw market rate — no cost floor AND no recurring program minimum (the
    // $45/mo floor is a plan floor and must not inflate one-time work) —
    // anchored on the 6x/standard cell, which is hidden for new sales (owner
    // directive 2026-09-24) and so needs includeHiddenTiers, exactly as
    // priceOneTimeLawn reads it.
    const lawn = priceLawnCare(p, { track: 'st_augustine', tier: 'standard', lawnFreq: 6, includeHiddenTiers: true, useLawnCostFloor: false, applyProgramMinimum: false });
    expect(lawn.tier).toBe('standard');
    const options = {
      treatmentType: 'fungicide',
      urgency: 'URGENT',
      afterHours: false,
      isRecurringCustomer: true,
      track: 'st_augustine',
      tier: 'enhanced',
      lawnFreq: 6,
    };
    // New quotes (one lawn price lane, owner 2026-11-26): 1.8 x the anchor, +20% for fungus work.
    const base = Math.max(115, Math.round(lawn.perApp * 1.80));
    const treated = Math.max(115, Math.round(base * 1.20));
    const expected = Math.max(115, Math.round(treated * 1.50 * 0.85));
    const result = priceOneTimeLawn(p, options);

    expect(result.baselinePerApp).toBe(lawn.perApp);
    expect(result.treatmentMultiplier).toBe(1.2);
    expect(result.urgencyMultiplier).toBe(1.5);
    expect(result.recurringCustomerDiscountRate).toBe(0.15);
    expect(result.price).toBe(expected);

    // A quote saved before the rule keeps the Settings multiple (2.2) and treatment factor (1.38).
    const legacyBase = Math.max(115, Math.round(lawn.perApp * 2.20));
    const legacyTreated = Math.max(115, Math.round(legacyBase * 1.38));
    const legacy = priceOneTimeLawn(p, { ...options, legacyLawnOneLane: true });
    expect(legacy.treatmentMultiplier).toBe(1.38);
    expect(legacy.price).toBe(Math.max(115, Math.round(legacyTreated * 1.50 * 0.85)));
  });

  test('one-time mosquito uses mosquito treatable area for SMALL bucket', () => {
    const result = priceOneTimeMosquito({
      lotSqFt: 12000,
      footprint: 4500,
      hardscape: 0,
      mosquitoTreatableSqFt: 7500,
    });

    expect(result.mosquitoTreatableSqFt).toBe(7500);
    expect(result.areaBucket).toBe('SMALL');
    expect(result.basePrice).toBe(199);
    expect(result.price).toBe(199);
    expect(result.recurringCustomerDiscountRate).toBe(0);
  });

  test('one-time mosquito: a recurring customer never pays under the $199 minimum (owner 2026-10-25)', () => {
    const result = priceOneTimeMosquito({ mosquitoTreatableSqFt: 6000 }, { isRecurringCustomer: true });

    expect(result.subtotalBeforeRecurringCustomerDiscount).toBe(199);
    expect(result.recurringCustomerDiscountRate).toBe(0.15);
    // 199 x 0.85 = 169 lifts back to the minimum, so the member gets no discount on this visit.
    expect(result.price).toBe(199);
    expect(result.selectedFloor).toBe(199);
    expect(result.floorAppliedAfterDiscount).toBe(true);
    expect(result.recurringCustomerDiscountAmount).toBe(0);

    // A bigger yard clears the minimum and keeps the full 15%.
    const bigger = priceOneTimeMosquito({ mosquitoTreatableSqFt: 24000 }, { isRecurringCustomer: true });
    expect(bigger.subtotalBeforeRecurringCustomerDiscount).toBe(255);
    expect(bigger.price).toBe(217);
    expect(bigger.floorAppliedAfterDiscount).toBe(false);
    expect(bigger.recurringCustomerDiscountAmount).toBe(38);
  });

  test('one-time mosquito: each extra 5,000 sq ft adds no more than the step before it (owner 2026-10-25)', () => {
    const at = (sqft) => priceOneTimeMosquito({ mosquitoTreatableSqFt: sqft }).price;
    const sizes = [7500, 12500, 17500, 22500, 27500, 32500, 37500, 42500];
    const steps = sizes.slice(1).map((sqft, i) => at(sqft) - at(sizes[i]));
    expect(at(7500)).toBe(199);
    expect(steps).toEqual([18, 18, 15, 15, 14, 14, 13]);
    for (let i = 1; i < steps.length; i++) expect(steps[i]).toBeLessThanOrEqual(steps[i - 1]);
    // One acre, then the over-acre step ($26 per 10,000 sq ft) stays under the
    // last in-acre slope (13 per 5,000 sq ft = 26 per 10,000).
    expect(at(43560)).toBe(309);
    expect(at(53560) - at(43560)).toBe(26);
    expect(at(53560) - at(43560)).toBeLessThanOrEqual(2 * steps[steps.length - 1]);
  });

  test('one-time mosquito add-ons use $75 stations and $15 dunks', () => {
    const result = priceOneTimeMosquito({ mosquitoTreatableSqFt: 8000 }, {
      stationCount: 2,
      dunkCount: 3,
    });

    expect(result.areaBucket).toBe('STANDARD');
    expect(result.basePrice).toBe(201);
    expect(result.stationAddOnTotal).toBe(150);
    expect(result.dunkAddOnTotal).toBe(45);
    expect(result.price).toBe(396);
  });

  test('one-time mosquito recurring-customer perk is 15%, with no urgency or WaveGuard discount', () => {
    const result = priceOneTimeMosquito({ mosquitoTreatableSqFt: 8000 }, {
      stationCount: 2,
      dunkCount: 0,
      isRecurringCustomer: true,
      urgency: 'URGENT',
      afterHours: true,
    });

    expect(result.subtotalBeforeRecurringCustomerDiscount).toBe(351);
    expect(result.recurringCustomerDiscountRate).toBe(0.15);
    expect(result.price).toBe(Math.round(351 * 0.85));
  });

  test('one-time mosquito does not qualify for WaveGuard but can receive recurring-customer perk', () => {
    const estimate = generateEstimate(estimateInput({
      services: {
        lawn: { track: 'st_augustine', tier: 'enhanced' },
        pest: { frequency: 'quarterly' },
        oneTimeMosquito: { stationCount: 2, dunkCount: 0 },
      },
    }));

    const mosquito = estimate.lineItems.find(i => i.service === 'one_time_mosquito');
    expect(estimate.waveGuard.qualifyingCount).toBe(2);
    expect(estimate.waveGuard.activeServices).toEqual(['pest_control', 'lawn_care']);
    expect(mosquito.discount.appliedDiscounts).toEqual([
      expect.objectContaining({ type: 'recurring_customer_one_time_perk', amount: 0.15 }),
    ]);
    expect(mosquito.discount.appliedDiscounts).not.toContainEqual(expect.objectContaining({ type: 'waveguard' }));
  });

  test('palm injection alone does not trigger the one-time recurring-customer perk; rodent bait DOES (WaveGuard member since 2026-08-29)', () => {
    const palmOnly = generateEstimate(estimateInput({
      lotSqFt: 30000,
      services: {
        palm: { palmCount: 3, treatmentType: 'insecticide', palmSize: 'medium' },
        oneTimeMosquito: { stationCount: 0, dunkCount: 0 },
      },
    }));
    const palmMosquito = palmOnly.lineItems.find(i => i.service === 'one_time_mosquito');
    expect(palmOnly.waveGuard.qualifyingCount).toBe(0);
    expect(palmOnly.waveGuard.activeServices).toEqual([]);
    expect(palmMosquito.recurringCustomerDiscountRate).toBe(0);
    expect(palmMosquito.price).toBe(palmMosquito.subtotalBeforeRecurringCustomerDiscount);

    // Rodent bait is a full recurring program now, so it makes the customer
    // a recurring customer for the one-time perk like any other qualifier.
    const withRodent = generateEstimate(estimateInput({
      lotSqFt: 30000,
      services: {
        palm: { palmCount: 3, treatmentType: 'insecticide', palmSize: 'medium' },
        rodentBait: {},
        oneTimeMosquito: { stationCount: 0, dunkCount: 0 },
      },
    }));
    const mosquito = withRodent.lineItems.find(i => i.service === 'one_time_mosquito');
    expect(withRodent.waveGuard.qualifyingCount).toBe(1);
    expect(withRodent.waveGuard.activeServices).toEqual(['rodent_bait']);
    expect(mosquito.price).toBeLessThan(mosquito.subtotalBeforeRecurringCustomerDiscount);
    expect(mosquito.discount.appliedDiscounts).toEqual([
      expect.objectContaining({ type: 'recurring_customer_one_time_perk', amount: 0.15 }),
    ]);
  });

  test('seasonal9 and monthly12 recurring mosquito programs qualify for WaveGuard', () => {
    for (const program of ['seasonal9', 'monthly12']) {
      const estimate = generateEstimate(estimateInput({
        services: {
          lawn: { track: 'st_augustine', tier: 'enhanced' },
          pest: { frequency: 'quarterly' },
          mosquito: { tier: program },
        },
      }));
      const mosquito = estimate.lineItems.find(i => i.service === 'mosquito');
      expect(mosquito.tier).toBe(program);
      expect(mosquito.visits).toBe(program === 'seasonal9' ? 9 : 12);
      expect(estimate.waveGuard.qualifyingCount).toBe(3);
      expect(mosquito.discount.appliedDiscounts).toContainEqual(
        expect.objectContaining({ type: 'waveguard', amount: 0.15, tier: 'gold' })
      );
    }
  });

  test('one-time services are zone-agnostic across pest, lawn, and mosquito', () => {
    const services = {
      oneTimePest: { urgency: 'SOON' },
      oneTimeLawn: { treatmentType: 'weed', urgency: 'SOON' },
      oneTimeMosquito: { stationCount: 1, dunkCount: 2 },
    };
    const zoneA = generateEstimate(estimateInput({ zone: 'A', services }));
    const zoneD = generateEstimate(estimateInput({ zone: 'D', services }));

    for (const service of ['one_time_pest', 'one_time_lawn', 'one_time_mosquito']) {
      expect(zoneA.lineItems.find(i => i.service === service).price).toBe(
        zoneD.lineItems.find(i => i.service === service).price
      );
    }
  });

  test('recurring services are zone-agnostic across A through D', () => {
    const services = {
      pest: { frequency: 'quarterly' },
      treeShrub: { tier: 'enhanced', treeCount: 5 },
      palm: { palmCount: 3, treatmentType: 'insecticide', palmSize: 'medium' },
      mosquito: { tier: 'monthly12', stationCount: 2, dunkCount: 4 },
      termite: { system: 'advance', monitoringTier: 'basic' },
      rodentBait: {},
    };
    const zoneA = generateEstimate(estimateInput({ zone: 'A', services }));
    const zoneD = generateEstimate(estimateInput({ zone: 'D', services }));

    expect(zoneA.summary.recurringAnnualBeforeDiscount).toBe(zoneD.summary.recurringAnnualBeforeDiscount);
    expect(zoneA.summary.recurringAnnualAfterDiscount).toBe(zoneD.summary.recurringAnnualAfterDiscount);

    for (const service of ['pest_control', 'tree_shrub', 'palm_injection', 'mosquito', 'termite_bait', 'rodent_bait']) {
      const a = zoneA.lineItems.find(i => i.service === service);
      const d = zoneD.lineItems.find(i => i.service === service);
      expect(d.annual).toBe(a.annual);
      expect(d.monthly).toBe(a.monthly);
    }
  });

  test('foam drill selects tiers by point range and never falls back to Spot for higher counts', () => {
    const spot = priceFoamDrill(5);
    const moderate = priceFoamDrill(6);

    expect(spot.tier).toContain('Spot');
    expect(moderate.tier).toContain('Moderate');
    expect(moderate.cans).toBe(2);
    expect(moderate.price).toBeGreaterThanOrEqual(spot.price);
  });

  test('foam drill rejects invalid point counts instead of defaulting to Spot', () => {
    expect(() => priceFoamDrill(0)).toThrow(/positive whole number/);
    expect(() => priceFoamDrill(21)).toThrow(/exceeds the configured 20-point maximum/);
    expect(() => priceFoamDrill('abc')).toThrow(/positive whole number/);
    const invalidEst = generateEstimate(estimateInput({
      services: { foam: { points: 0 } },
    }));
    const foamLine = invalidEst.lineItems.find((i) => i.service === 'foam_drill');
    expect(foamLine.quoteRequired).toBe(true);
    expect(foamLine.requiresManualReview).toBe(true);
    expect(foamLine.manualReviewReasons).toContain('foam_points_out_of_range');
    expect(foamLine.price).toBeNull();
  });
});
