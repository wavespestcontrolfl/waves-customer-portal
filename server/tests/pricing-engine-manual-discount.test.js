const { generateEstimate } = require('../services/pricing-engine');

function baseInput(overrides = {}) {
  return {
    homeSqFt: 2000,
    stories: 1,
    lotSqFt: 10000,
    propertyType: 'single_family',
    features: { shrubs: 'moderate', trees: 'moderate', complexity: 'standard' },
    services: { pest: { frequency: 'quarterly' } },
    ...overrides,
  };
}

describe('pricing engine manual recurring discount', () => {
  test('custom percentage applies after WaveGuard and snapshots identity', () => {
    const estimate = generateEstimate(baseInput({
      services: {
        pest: { frequency: 'quarterly' },
        lawn: { track: 'st_augustine', tier: 'enhanced' },
      },
      manualDiscount: {
        source: 'custom',
        presetId: 'discount-custom-percent',
        presetKey: 'custom_percent',
        catalogName: 'Custom Percentage Discount',
        catalogCategory: 'custom_template',
        type: 'PERCENT',
        value: 10,
        label: 'Custom Percentage Discount',
      },
    }));

    expect(estimate.waveGuard.tier).toBe('silver');
    expect(estimate.summary.manualDiscount).toEqual(expect.objectContaining({
      source: 'custom',
      presetId: 'discount-custom-percent',
      presetKey: 'custom_percent',
      catalogName: 'Custom Percentage Discount',
      catalogCategory: 'custom_template',
      type: 'PERCENT',
      value: 10,
      scope: 'recurring_annual_after_waveguard',
      stackingOrder: 'after_waveguard',
    }));
    expect(estimate.summary.manualDiscount.amount).toBeCloseTo(
      estimate.summary.manualDiscount.discountableBase * 0.10,
      2,
    );
  });

  test('custom dollar discount caps to discountable recurring base', () => {
    const estimate = generateEstimate(baseInput({
      manualDiscount: {
        source: 'custom',
        type: 'FIXED',
        value: 5000,
        label: 'Custom Dollar Discount',
      },
    }));

    expect(estimate.summary.manualDiscount).toEqual(expect.objectContaining({
      type: 'FIXED',
      value: 5000,
      capped: true,
      capReason: 'discountable_base',
    }));
    expect(estimate.summary.manualDiscount.amount).toBe(estimate.summary.manualDiscount.discountableBase);
    expect(estimate.summary.recurringAnnualAfterDiscount).toBe(0);
  });

  test('custom percentage discounts a one-time-only estimate (no recurring base)', () => {
    const estimate = generateEstimate(baseInput({
      services: { exclusion: true },
      manualDiscount: {
        source: 'custom',
        presetKey: 'custom_percent',
        catalogCategory: 'custom_template',
        type: 'PERCENT',
        value: 15,
        label: 'WaveGuard Member Discount',
      },
    }));

    const md = estimate.summary.manualDiscount;
    expect(md.recurringAmount).toBe(0);
    expect(md.oneTimeAmount).toBeGreaterThan(0);
    expect(md.amount).toBeCloseTo(md.oneTimeAmount, 2);
    expect(md.scope).toBe('recurring_and_one_time_after_waveguard');
    // The one-time total is reduced by exactly the one-time slice.
    expect(md.oneTimeAmount).toBeCloseTo(md.oneTimeDiscountableBase * 0.15, 2);
    expect(estimate.summary.oneTimeTotal).toBeCloseTo(
      md.oneTimeDiscountableBase - md.oneTimeAmount,
      2,
    );
  });

  test('one-time slice stamps manualFinalOneTime/manualFinalMargin on the discounted lines', () => {
    const estimate = generateEstimate(baseInput({
      services: { exclusion: true },
      manualDiscount: { source: 'custom', type: 'PERCENT', value: 20, label: 'Comp' },
    }));

    const md = estimate.summary.manualDiscount;
    const stamped = (estimate.lineItems || []).filter((li) => li.manualFinalOneTime !== undefined);
    expect(stamped.length).toBeGreaterThan(0);
    // The stamps reconstruct the post-discount one-time money the summary
    // collects — line-level truth for margin graders, not a second ledger.
    const stampedTotal = stamped.reduce((s, li) => s + li.manualFinalOneTime, 0);
    expect(stampedTotal).toBeCloseTo(md.oneTimeDiscountableBase - md.oneTimeAmount, 1);
    for (const li of stamped) {
      const gross = Number(li.priceAfterDiscount ?? li.price ?? li.total ?? 0);
      expect(li.manualFinalOneTime).toBeLessThan(gross);
    }
  });

  test('custom percentage splits across recurring and one-time work', () => {
    const noDiscount = generateEstimate(baseInput({
      services: { pest: { frequency: 'quarterly' }, exclusion: true },
    }));
    const estimate = generateEstimate(baseInput({
      services: { pest: { frequency: 'quarterly' }, exclusion: true },
      manualDiscount: { source: 'custom', type: 'PERCENT', value: 15, label: 'Member' },
    }));

    const md = estimate.summary.manualDiscount;
    expect(md.recurringAmount).toBeGreaterThan(0);
    expect(md.oneTimeAmount).toBeGreaterThan(0);
    expect(md.amount).toBeCloseTo(md.recurringAmount + md.oneTimeAmount, 2);
    // Year-1 drops by the full (recurring + one-time) discount, exactly once.
    expect(estimate.summary.year1Total).toBeCloseTo(
      noDiscount.summary.year1Total - md.amount,
      0,
    );
  });

  test('fixed dollar discount allocates proportionally across recurring and one-time', () => {
    const estimate = generateEstimate(baseInput({
      services: { pest: { frequency: 'quarterly' }, exclusion: true },
      manualDiscount: { source: 'custom', type: 'FIXED', value: 100, label: 'Member' },
    }));

    const md = estimate.summary.manualDiscount;
    expect(md.recurringAmount + md.oneTimeAmount).toBeCloseTo(100, 2);
    expect(md.recurringAmount).toBeGreaterThan(0);
    expect(md.oneTimeAmount).toBeGreaterThan(0);
    expect(md.capped).toBe(false);
  });

  test('manual discount skips one-time lines flagged discountEligible:false (trap-only retainer)', () => {
    const estimate = generateEstimate(baseInput({
      services: {
        trapOnlyRetainer: { plan: 'standard', billing: 'annual' },
        exclusion: true,
      },
      manualDiscount: { source: 'custom', type: 'PERCENT', value: 15, label: 'Member' },
    }));

    const md = estimate.summary.manualDiscount;
    // Only the eligible one-time line (exclusion) is discounted; the excluded
    // trap-only retainer keeps its full price.
    expect(md.eligibleServices).toEqual(['exclusion']);
    // Exclusion here carries the inspect fee (the trap-only retainer is not
    // a rodent-service opt-in): $595 work + $75 inspection (owner 2026-08-26,
    // was $125 → 720).
    expect(md.oneTimeDiscountableBase).toBeCloseTo(670, 2);
  });

  test('member discounts (requiresWaveGuardTier) apply without confirmation and keep the informational warning', () => {
    // Owner directive 2026-07-24: eligibility requirements never block a
    // discount — the requires_* lanes are informational annotations only.
    const estimate = generateEstimate(baseInput({
      manualDiscount: {
        source: 'catalog_preset',
        catalogName: 'WaveGuard Member Discount',
        type: 'PERCENT',
        value: 15,
        eligibility: { requiresWaveGuardTier: 'Bronze' },
      },
    }));
    expect(estimate.summary.manualDiscount.amount).toBeGreaterThan(0);
    expect(estimate.summary.manualDiscount.warnings).toContain('manual_discount_requires_waveguard_tier');
    expect(estimate.summary.manualDiscount.warnings).not.toContain('manual_discount_eligibility_not_confirmed');
  });

  test('manual percentage above 100 is rejected server-side', () => {
    expect(() => generateEstimate(baseInput({
      manualDiscount: { type: 'PERCENT', value: 101 },
    }))).toThrow('Manual percentage discount cannot exceed 100');
  });

  test('manual percentage excludes palm and rodent recurring add-ons', () => {
    const estimate = generateEstimate(baseInput({
      services: {
        pest: { frequency: 'quarterly' },
        palm: { palmCount: 2, treatmentType: 'insecticide', palmSize: 'medium' },
        rodentBait: { stationCount: 2 },
      },
      manualDiscount: { type: 'PERCENT', value: 10, label: 'Manual' },
    }));

    expect(estimate.summary.manualDiscount.eligibleServices).toEqual(['pest_control']);
    expect(estimate.summary.manualDiscount.excludedServices).toEqual(expect.arrayContaining([
      'palm_injection',
      'rodent_bait',
    ]));
    expect(estimate.summary.manualDiscount.amount).toBeCloseTo(
      estimate.summary.manualDiscount.discountableBase * 0.10,
      2,
    );
  });

  test('free termite inspection is a service-specific credit, not a recurring manual discount', () => {
    const estimate = generateEstimate(baseInput({
      services: {
        pest: { frequency: 'quarterly' },
        wdo: true,
      },
      serviceSpecificDiscounts: [{
        source: 'catalog_preset',
        presetId: 'free-termite',
        presetKey: 'free_termite_inspection',
        catalogName: 'Free Termite Inspection',
        catalogCategory: 'service_specific_credit',
        discountType: 'free_service',
        service: 'wdo_inspection',
        label: 'Free Termite Inspection',
      }],
    }));

    expect(estimate.summary.manualDiscount).toBeNull();
    expect(estimate.summary.serviceSpecificDiscounts).toHaveLength(1);
    expect(estimate.summary.serviceSpecificDiscounts[0]).toEqual(expect.objectContaining({
      service: 'wdo_inspection',
      amount: expect.any(Number),
      capReason: 'service_line_price',
    }));
    expect(estimate.summary.oneTimeTotal).toBe(0);
    expect(estimate.summary.recurringAnnualAfterDiscount).toBeGreaterThan(0);
  });

  test('free termite inspection mechanisms do not stack on the same service line', () => {
    const estimate = generateEstimate(baseInput({
      services: {
        pest: { frequency: 'quarterly' },
        wdo: true,
      },
      serviceSpecificDiscounts: [
        {
          source: 'catalog_preset',
          presetKey: 'free_termite_inspection',
          catalogName: 'Free Termite Inspection',
          catalogCategory: 'service_specific_credit',
          discountType: 'free_service',
          service: 'wdo_inspection',
          label: 'Free Termite Inspection',
        },
        {
          source: 'catalog_preset',
          presetKey: 'waveguard_member_termite_inspection',
          catalogName: 'WaveGuard Member Discount (Termite Inspection)',
          catalogCategory: 'service_specific_credit',
          discountType: 'percentage',
          service: 'wdo_inspection',
          label: 'WaveGuard Member Discount (Termite Inspection)',
        },
      ],
    }));

    const applied = estimate.summary.serviceSpecificDiscounts.filter((credit) => credit.amount > 0);
    const skipped = estimate.summary.serviceSpecificDiscounts.find((credit) => credit.warnings.includes('service_specific_discount_duplicate_skipped'));

    expect(applied).toHaveLength(1);
    expect(skipped).toEqual(expect.objectContaining({
      amount: 0,
      capReason: 'duplicate_service_line_credit',
    }));
    expect(estimate.summary.oneTimeTotal).toBe(0);
  });

  test('service-specific credits no longer skip Lawn V2 as non-discountable', () => {
    const estimate = generateEstimate(baseInput({
      services: {
        pest: { frequency: 'quarterly' },
        lawn: { track: 'st_augustine', lawnFreq: 9 },
      },
      serviceSpecificDiscounts: [{
        source: 'catalog_preset',
        presetKey: 'lawn_credit',
        catalogName: 'Lawn Credit',
        catalogCategory: 'service_specific_credit',
        discountType: 'fixed_amount',
        service: 'lawn_care',
        requestedAmount: 50,
        label: 'Lawn Credit',
      }],
    }));
    const lawn = estimate.lineItems.find((line) => line.service === 'lawn_care');
    const credit = estimate.summary.serviceSpecificDiscounts.find((row) => row.service === 'lawn_care');

    // Owner ruling 2026-07-17 ("forget all pricing floors"): the lawn program
    // minimum is 0 and the margin guard is enforcement-gated, so the Silver
    // 10% WaveGuard discount applies uncapped to the $588/yr market list
    // price (GRID_500 re-grid, #3190 — this pin was the one the #3202
    // baseline recapture missed) instead of being clamped to a program or
    // margin floor. (Re-armed — useLawnCostFloor — the guard binds at the
    // 642.76 reserve-folded floor on the 648 floor-priced line; pinned in
    // lawn-pricing-followup.test.js.)
    expect(lawn.annualAfterDiscount).toBe(529.2);
    expect(credit).toEqual(expect.objectContaining({
      amount: 0,
      capReason: 'service_line_price',
    }));
    expect(credit.warnings).not.toContain('service_specific_discount_service_not_discountable');
  });

  test('eligibility-gated discounts (military) apply without confirmation', () => {
    // Owner directive 2026-07-24: no confirmation/approval step on discounts.
    const estimate = generateEstimate(baseInput({
      manualDiscount: {
        source: 'catalog_preset',
        catalogName: 'Military Discount',
        type: 'PERCENT',
        value: 5,
        eligibility: { requiresMilitary: true },
      },
    }));
    expect(estimate.summary.manualDiscount.amount).toBeGreaterThan(0);
    expect(estimate.summary.manualDiscount.warnings).toContain('manual_discount_requires_customer_status');

    // Legacy stored inputs that carried eligibilityConfirmed still replay and
    // keep recording the flag in the summary.
    const confirmed = generateEstimate(baseInput({
      manualDiscount: {
        source: 'catalog_preset',
        catalogName: 'Military Discount',
        type: 'PERCENT',
        value: 5,
        eligibility: { requiresMilitary: true },
        eligibilityConfirmed: true,
        eligibilityOverrideReason: 'Verified military ID',
      },
    }));
    expect(confirmed.summary.manualDiscount.amount).toBeGreaterThan(0);
    expect(confirmed.summary.manualDiscount.eligibilityConfirmed).toBe(true);
  });
});

describe('manual discount lawn floor breach (operator-acknowledged, 2026-07-23)', () => {
  // Lawn-only input with the program-minimum leg armed far above any lawn
  // annual (input override wins over constants), so the protected floor
  // covers the full line and the manual slice has ZERO recurring headroom.
  // The margin-floor leg is explicitly disarmed so only one floor is in play.
  const lawnOnly = (manualDiscount) => baseInput({
    services: { lawn: { track: 'st_augustine', tier: 'enhanced', useLawnCostFloor: false } },
    lawnProgramMinimumMonthly: 999,
    manualDiscount,
  });

  test('without acknowledgement the lawn floor blocks the recurring slice (control)', () => {
    const estimate = generateEstimate(lawnOnly({
      source: 'agent_operator', type: 'PERCENT', value: 10, label: 'Loyalty', eligibilityConfirmed: true,
    }));
    const md = estimate.summary.manualDiscount;
    expect(md.recurringAmount).toBe(0);
    expect(md.capped).toBe(true);
    expect(md.capReason).toBe('lawn_program_minimum');
    expect(md.floorBreach).toBeNull();
    expect(estimate.pricingMetadata.manualDiscountFloorBreach).toBeUndefined();
  });

  test('floorBreachAcknowledged applies the full discount below the floor and stamps the breach', () => {
    const control = generateEstimate(lawnOnly({
      source: 'agent_operator', type: 'PERCENT', value: 10, label: 'Loyalty', eligibilityConfirmed: true,
    }));
    const estimate = generateEstimate(lawnOnly({
      source: 'agent_operator',
      type: 'PERCENT',
      value: 10,
      label: 'Loyalty',
      eligibilityConfirmed: true,
      floorBreachAcknowledged: true,
    }));
    const md = estimate.summary.manualDiscount;
    expect(md.recurringAmount).toBeCloseTo(md.recurringDiscountableBase * 0.10, 2);
    expect(md.recurringAmount).toBeGreaterThan(0);
    expect(md.capped).toBe(false);
    expect(md.capReason).toBeNull();
    expect(md.floorBreach).toEqual(expect.objectContaining({
      acknowledged: true,
      bypassedCapReason: 'lawn_program_minimum',
    }));
    // Zero headroom → the whole recurring slice is a breach.
    expect(md.floorBreach.breachedRecurringAnnual).toBeCloseTo(md.recurringAmount, 2);
    // Stamped for the per-estimate view/accept resolvers (estimate-converter,
    // estimate-public) to disarm their re-clamps.
    expect(estimate.pricingMetadata.manualDiscountFloorBreach).toEqual(expect.objectContaining({
      acknowledged: true,
      bypassedCapReason: 'lawn_program_minimum',
    }));
    // The breached total really sits below the control (floor-capped) total.
    expect(estimate.summary.recurringAnnualAfterDiscount)
      .toBeCloseTo(control.summary.recurringAnnualAfterDiscount - md.recurringAmount, 1);
  });

  test('acknowledged discount that exactly consumes headroom stays floor-pinned (CEILed monthly)', () => {
    // Program minimum chosen so the protected annual (630.85) does not divide
    // evenly by 12 — nearest-cent monthly would rebuild 630.84 and quietly sit
    // a cent under the floor without any BELOW-FLOOR disclosure (codex P2 on
    // #2947). Exactly-on-floor must keep the pinned-CEIL contract even with
    // the acknowledgement flag set.
    const minMonthly = 52.5708333; // ×12 → 630.85 protected annual
    const services = { lawn: { track: 'st_augustine', tier: 'enhanced', useLawnCostFloor: false } };
    const base = generateEstimate(baseInput({
      services,
      lawnProgramMinimumMonthly: minMonthly,
    }));
    const lawnAnnual = base.summary.recurringAnnualAfterDiscount;
    expect(lawnAnnual).toBeGreaterThan(630.85);
    const headroom = Math.round((lawnAnnual - 630.85) * 100) / 100;
    const estimate = generateEstimate(baseInput({
      services,
      lawnProgramMinimumMonthly: minMonthly,
      manualDiscount: {
        source: 'agent_operator',
        type: 'FIXED',
        value: headroom,
        label: 'Loyalty',
        eligibilityConfirmed: true,
        floorBreachAcknowledged: true,
      },
    }));
    const md = estimate.summary.manualDiscount;
    expect(md.floorBreach).toBeNull();
    expect(md.recurringAmount).toBeCloseTo(headroom, 2);
    expect(estimate.summary.recurringAnnualAfterDiscount).toBeCloseTo(630.85, 2);
    // Pinned CEIL: 630.85 / 12 = 52.5708… → 52.58, never the 52.57 that
    // rebuilds a 630.84 annual.
    expect(estimate.summary.recurringMonthlyAfterDiscount).toBe(52.58);
  });

  test('acknowledgement without an actual floor collision records no breach', () => {
    const estimate = generateEstimate(baseInput({
      services: { lawn: { track: 'st_augustine', tier: 'enhanced', useLawnCostFloor: false } },
      lawnProgramMinimumMonthly: 0,
      manualDiscount: {
        source: 'agent_operator',
        type: 'PERCENT',
        value: 10,
        label: 'Loyalty',
        eligibilityConfirmed: true,
        floorBreachAcknowledged: true,
      },
    }));
    const md = estimate.summary.manualDiscount;
    expect(md.recurringAmount).toBeGreaterThan(0);
    expect(md.floorBreach).toBeNull();
    expect(estimate.pricingMetadata.manualDiscountFloorBreach).toBeUndefined();
  });
});
