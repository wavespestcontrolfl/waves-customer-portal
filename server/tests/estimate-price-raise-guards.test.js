/**
 * Guard tests for upward-only estimate price raises & public privacy strip
 * (owner rulings 2026-12-19: 1A estimates only, 4B strict raise-only for every
 * login so lowering stays in Discounts, dark GATE_ESTIMATE_PRICE_RAISE).
 */

const { generateEstimate } = require('../services/pricing-engine');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const { translateV2CallToV1Input } = require('../routes/property-lookup-v2');
const { estimatePriceRaiseLive } = require('../config/feature-gates');
const {
  INTERNAL_PRICE_OVERRIDE_KEYS,
  RAISE_ONLY_ERROR_MESSAGE,
  validateNewLinePriceOverridesInput,
  assertRaiseOnlyApplied,
  stripOverrideReasonsForReplay,
  extractAppliedRaisesFromEngine,
} = require('../services/pricing-engine/line-price-raises');
const {
  stripInternalMarginFieldsDeep,
  extractEngineInputs,
} = require('../routes/estimate-public');
const {
  resolveServerAuthoritativePricing,
  serverRecomputeFromEstimateData,
} = require('../services/admin-estimate-persistence');

const PROFILE = {
  homeSqFt: 2200,
  lotSqFt: 10000,
  lawnSqFt: 5500,
  measuredTurfSf: 5500,
  bedArea: 600,
  treeCount: 4,
  palmCount: 4,
  perimeterLF: 200,
  address: '100 Test Way',
};

function runEngine(selected, options = {}) {
  const input = translateV2CallToV1Input(PROFILE, selected, {
    urgency: 'ROUTINE',
    grassType: 'st_augustine',
    ...options,
  });
  return generateEstimate(input);
}

function line(res, service) {
  return res.lineItems.find((li) => li.service === service);
}

describe('GATE_ESTIMATE_PRICE_RAISE gate behavior', () => {
  test('is dark by default and strict === "true"', () => {
    expect(estimatePriceRaiseLive({})).toBe(false);
    expect(estimatePriceRaiseLive({ GATE_ESTIMATE_PRICE_RAISE: 'false' })).toBe(false);
    expect(estimatePriceRaiseLive({ GATE_ESTIMATE_PRICE_RAISE: '1' })).toBe(false);
    expect(estimatePriceRaiseLive({ GATE_ESTIMATE_PRICE_RAISE: 'TRUE' })).toBe(false);
    expect(estimatePriceRaiseLive({ GATE_ESTIMATE_PRICE_RAISE: 'true' })).toBe(true);
  });

  test('gate OFF refuses new raiseAmount writes (403 failClosed) while saved raises still replay', () => {
    const raw = { pest_control: { raiseAmount: 20, reason: 'Heavy foliage' } };
    expect(() => validateNewLinePriceOverridesInput(raw, { gateOn: false, isAdmin: true }))
      .toThrow(/GATE_ESTIMATE_PRICE_RAISE/);
    try {
      validateNewLinePriceOverridesInput(raw, { gateOn: false, isAdmin: true });
    } catch (err) {
      expect(err.statusCode).toBe(403);
      expect(err.failClosed).toBe(true);
    }

    // Unchanged stored raise is allowed during gate-off revise (e.g. contact note edit).
    expect(() => validateNewLinePriceOverridesInput(raw, { gateOn: false, isAdmin: true, storedRaw: raw }))
      .not.toThrow();

    // Engine replay honors stored raiseAmount even when GATE_ESTIMATE_PRICE_RAISE is unset.
    const prev = process.env.GATE_ESTIMATE_PRICE_RAISE;
    delete process.env.GATE_ESTIMATE_PRICE_RAISE;
    try {
      const base = line(runEngine(['PEST']), 'pest_control');
      const replayed = line(runEngine(['PEST'], { linePriceOverrides: raw }), 'pest_control');
      expect(replayed.perApp).toBe(Math.round((base.perApp + 20) * 100) / 100);
      expect(replayed.priceRaised).toBe(true);
    } finally {
      if (prev !== undefined) process.env.GATE_ESTIMATE_PRICE_RAISE = prev;
    }
  });
});

describe('recurring, termite install, and one-time price raises', () => {
  test('pest_control raise lifts all frequencies, oneTimeAnchorPerApp, and applies WaveGuard discount on top', () => {
    const baseBundle = runEngine(['PEST', 'LAWN']);
    const basePest = line(baseBundle, 'pest_control');
    const raisedBundle = runEngine(['PEST', 'LAWN'], {
      linePriceOverrides: { pest_control: { raiseAmount: 20, reason: 'Extra perimeter work' } },
    });
    const raisedPest = line(raisedBundle, 'pest_control');

    expect(raisedPest.priceRaised).toBe(true);
    expect(raisedPest.priceRaiseAmount).toBe(20);
    expect(raisedPest.priceRaiseUnit).toBe('per_application');
    expect(raisedPest.enginePerApp).toBe(basePest.perApp);
    expect(raisedPest.engineAnnual).toBe(basePest.annual);
    expect(raisedPest.perApp).toBe(Math.round((basePest.perApp + 20) * 100) / 100);
    expect(raisedPest.annual).toBe(Math.round((basePest.annual + 20 * basePest.visitsPerYear) * 100) / 100);

    // Every cadence tier (4x, 6x, 12x) gets the exact +$20 per application uplift.
    expect(raisedPest.tiers.length).toBe(basePest.tiers.length);
    for (let i = 0; i < basePest.tiers.length; i += 1) {
      expect(raisedPest.tiers[i].perApp).toBe(Math.round((basePest.tiers[i].perApp + 20) * 100) / 100);
      expect(raisedPest.tiers[i].annual).toBe(
        Math.round((basePest.tiers[i].annual + 20 * basePest.tiers[i].freq) * 100) / 100,
      );
    }
    if (basePest.oneTimeAnchorPerApp > 0) {
      expect(raisedPest.oneTimeAnchorPerApp).toBe(Math.round((basePest.oneTimeAnchorPerApp + 20) * 100) / 100);
    }
    // WaveGuard Silver (10%) discount applies honestly on top of raised annual.
    expect(raisedPest.discount.waveGuardTier).toBe('silver');
    expect(raisedPest.annualAfterDiscount).toBeGreaterThan(basePest.annualAfterDiscount);
    expect(raisedPest.annualAfterDiscount).toBeLessThan(raisedPest.annual);
  });

  test('lawn_care raise lifts 9x and 12x cadences uniformly while preserving 12x <= 9x', () => {
    const base = line(runEngine(['LAWN']), 'lawn_care');
    const raised = line(runEngine(['LAWN'], {
      linePriceOverrides: { lawn_care: { raiseAmount: 15, reason: 'Sloped yard' } },
    }), 'lawn_care');

    expect(raised.perApp).toBe(Math.round((base.perApp + 15) * 100) / 100);
    const t9 = raised.tiers.find((t) => t.visits === 9);
    const t12 = raised.tiers.find((t) => t.visits === 12);
    expect(t9.perApp).toBe(Math.round((base.tiers.find((t) => t.visits === 9).perApp + 15) * 100) / 100);
    expect(t12.perApp).toBe(Math.round((base.tiers.find((t) => t.visits === 12).perApp + 15) * 100) / 100);
    expect(t12.perApp).toBeLessThanOrEqual(t9.perApp);
  });

  test('tree_shrub, mosquito, rodent_bait, and palm_injection recurring raises map cleanly', () => {
    const base = runEngine(['TREE_SHRUB', 'MOSQUITO', 'RODENT_BAIT', 'PALM_INJECTION'], {
      palmCount: 4,
      palmTreatment: 'nutrient',
      mosquitoStations: 2,
    });
    const raised = runEngine(['TREE_SHRUB', 'MOSQUITO', 'RODENT_BAIT', 'PALM_INJECTION'], {
      palmCount: 4,
      palmTreatment: 'nutrient',
      mosquitoStations: 2,
      linePriceOverrides: {
        tree_shrub: { raiseAmount: 25, reason: 'Dense ornamentals' },
        mosquito: { raiseAmount: 10, reason: 'Heavy brush' },
        rodent_bait: { raiseAmount: 12, reason: 'Extra station checks' },
        palm_injection: { raiseAmount: 30, reason: 'Tall palms' },
      },
    });

    const baseMapped = mapV1ToLegacyShape(base);
    const raisedMapped = mapV1ToLegacyShape(raised);

    // Tree & Shrub: selected AND alternate tier in R.ts lifted by +$25/app.
    for (let i = 0; i < baseMapped.results.ts.length; i += 1) {
      expect(raisedMapped.results.ts[i].pa).toBe(Math.round((baseMapped.results.ts[i].pa + 25) * 100) / 100);
    }
    // Mosquito: every tier lifted by +$10/visit while preserving add-ons.
    for (let i = 0; i < baseMapped.results.mq.length; i += 1) {
      expect(raisedMapped.results.mq[i].pv).toBe(Math.round((baseMapped.results.mq[i].pv + 10) * 100) / 100);
      expect(raisedMapped.results.mq[i].ann).toBe(
        Math.round((baseMapped.results.mq[i].ann + 10 * baseMapped.results.mq[i].v) * 100) / 100,
      );
    }
    // Rodent bait: lifted by +$12/visit.
    expect(line(raised, 'rodent_bait').perApp).toBe(Math.round((line(base, 'rodent_bait').perApp + 12) * 100) / 100);
    // Palm injection: perVisit and annualBeforeCredits lifted; stale $/palm omitted from detail.
    expect(raisedMapped.results.injection.perVisit).toBe(
      Math.round((baseMapped.results.injection.perVisit + 30) * 100) / 100,
    );
    expect(raisedMapped.results.injection.priceRaised).toBe(true);
    expect(raisedMapped.results.injection.detail).not.toMatch(/\/palm/);
  });

  test('termite_bait_installation raises install only (skips rental hardware recovery)', () => {
    const base = runEngine(['TERMITE_BAIT']);
    const raised = runEngine(['TERMITE_BAIT'], {
      linePriceOverrides: { termite_bait_installation: { raiseAmount: 250, reason: 'Hard trenching soil' } },
    });
    const baseMapped = mapV1ToLegacyShape(base);
    const raisedMapped = mapV1ToLegacyShape(raised);

    const baseInst = baseMapped.oneTime.items.find((i) => i.service === 'termite_bait_installation');
    const raisedInst = raisedMapped.oneTime.items.find((i) => i.service === 'termite_bait_installation');
    expect(baseInst.priceRaisable).toBe(true);
    expect(raisedInst.price).toBe(Math.round((baseInst.price + 250) * 100) / 100);
    expect(raisedInst.enginePrice).toBe(baseInst.price);
    expect(raisedInst.priceRaised).toBe(true);
    expect(raised.summary.installationTotal).toBe(Math.round((base.summary.installationTotal + 250) * 100) / 100);

    // Recurring termite_bait row must NOT be marked raisable or polluted by installation raise.
    const tbRecurring = raisedMapped.recurring.services.find((s) => s.service === 'termite_bait');
    expect(tbRecurring.priceRaisable).toBeUndefined();
    expect(tbRecurring.priceRaised).toBeUndefined();

    // Rental ownership (GATE_TERMITE_STATION_RENTAL): install price is zeroed for hardware recovery -> not raisable.
    const prevRental = process.env.GATE_TERMITE_STATION_RENTAL;
    process.env.GATE_TERMITE_STATION_RENTAL = 'true';
    try {
      const rentalRes = generateEstimate({
        property: { homeSqFt: 2200, lotSqFt: 10000, perimeterLF: 200 },
        services: { termiteBait: { ownership: 'rent' } },
        linePriceOverrides: { termite_bait_installation: { raiseAmount: 250, reason: 'Try rental raise' } },
      });
      const rentalLine = line(rentalRes, 'termite_bait');
      expect(rentalLine.ownership).toBe('rent');
      expect(rentalLine.installation.priceRaisable).toBeUndefined();
      expect(() => assertRaiseOnlyApplied(
        rentalRes.lineItems,
        { termite_bait_installation: { raiseAmount: 250, reason: 'Try rental raise' } },
        { gateOn: true },
      )).toThrow(/cannot be raised/i);
    } finally {
      if (prevRental === undefined) delete process.env.GATE_TERMITE_STATION_RENTAL;
      else process.env.GATE_TERMITE_STATION_RENTAL = prevRental;
    }
  });

  test('one-time/specialty raiseAmount adds on top of engine price and strips stale detail figures', () => {
    const base = line(runEngine(['FLEA']), 'flea_package');
    const raised = line(runEngine(['FLEA'], {
      linePriceOverrides: { flea_package: { raiseAmount: 75, reason: 'Heavy yard pressure' } },
    }), 'flea_package');
    expect(raised.total).toBe(base.total + 75);
    expect(raised.engineTotal).toBe(base.total);
    expect(raised.priceRaised).toBe(true);
    expect(raised.priceRaiseAmount).toBe(75);
    expect(raised.detail).toBe('Initial + follow-up');
  });
});

describe('strict raise-only (4B) and persistence fail-closed guards', () => {
  test('refuses non-admin, missing reason, zero/negative raise, and lowering via legacy price when gate is ON', () => {
    const goodRaise = { pest_control: { raiseAmount: 20, reason: 'Heavy brush' } };

    // Non-admin refused (PR 1 admin-only; PR 2 adds tech-estimate route).
    expect(() => validateNewLinePriceOverridesInput(goodRaise, { gateOn: true, isAdmin: false }))
      .toThrow(/Only an admin/);

    // Missing reason refused.
    expect(() => validateNewLinePriceOverridesInput(
      { pest_control: { raiseAmount: 20, reason: '   ' } },
      { gateOn: true, isAdmin: true },
    )).toThrow(/internal reason/i);

    // Zero or negative raise refused with Discounts message.
    for (const bad of [0, -15, 0.004]) {
      expect(() => validateNewLinePriceOverridesInput(
        { pest_control: { raiseAmount: bad, reason: 'test' } },
        { gateOn: true, isAdmin: true },
      )).toThrow(RAISE_ONLY_ERROR_MESSAGE);
    }

    // Legacy `{ price }` equal to or lower than engine price is refused when gate ON (4B).
    const baseOtp = line(runEngine(['OT_PEST']), 'one_time_pest');
    const lowerRaw = { one_time_pest: { price: baseOtp.price - 20, reason: 'trying to lower' } };
    const lowerRes = runEngine(['OT_PEST'], { linePriceOverrides: lowerRaw });
    expect(() => assertRaiseOnlyApplied(lowerRes.lineItems, lowerRaw, { gateOn: true }))
      .toThrow(RAISE_ONLY_ERROR_MESSAGE);

    const equalRaw = { one_time_pest: { price: baseOtp.price, reason: 'same price' } };
    const equalRes = runEngine(['OT_PEST'], { linePriceOverrides: equalRaw });
    expect(() => assertRaiseOnlyApplied(equalRes.lineItems, equalRaw, { gateOn: true }))
      .toThrow(RAISE_ONLY_ERROR_MESSAGE);

    // Higher legacy `{ price }` with reason is accepted.
    const higherRaw = { one_time_pest: { price: baseOtp.price + 50, reason: 'Tough access' } };
    const higherRes = runEngine(['OT_PEST'], { linePriceOverrides: higherRaw });
    expect(() => assertRaiseOnlyApplied(higherRes.lineItems, higherRaw, { gateOn: true }))
      .not.toThrow();

    // Non-raisable / unknown key is refused fail-closed.
    const badKeyRaw = { no_such_line: { raiseAmount: 50, reason: 'Bad key' } };
    const badKeyRes = runEngine(['OT_PEST'], { linePriceOverrides: badKeyRaw });
    expect(() => assertRaiseOnlyApplied(badKeyRes.lineItems, badKeyRaw, { gateOn: true }))
      .toThrow(/cannot be raised/i);
  });

  test('admin-estimate-persistence fails closed on policy violation and never falls back to CLIENT_FALLBACK', async () => {
    const prev = process.env.GATE_ESTIMATE_PRICE_RAISE;
    process.env.GATE_ESTIMATE_PRICE_RAISE = 'true';
    try {
      const baseOtp = line(runEngine(['OT_PEST']), 'one_time_pest');
      const badEstimateData = {
        engineRequest: {
          profile: PROFILE,
          selectedServices: ['OT_PEST'],
          options: {
            urgency: 'ROUTINE',
            linePriceOverrides: { one_time_pest: { price: baseOtp.price - 10, reason: 'discount attempt' } },
          },
        },
      };
      await expect(resolveServerAuthoritativePricing({
        estimateData: badEstimateData,
        clientPreview: { monthlyTotal: 0, annualTotal: 0, onetimeTotal: baseOtp.price - 10 },
        quoteRequired: false,
        now: () => new Date(),
        recompute: serverRecomputeFromEstimateData,
        priceRaiseAllowed: true,
        enforcePriceRaisePolicy: true,
      })).rejects.toThrow(RAISE_ONLY_ERROR_MESSAGE);

      // Even if recompute cannot run (NO_INPUTS), a new raise must not persist via CLIENT_FALLBACK.
      await expect(resolveServerAuthoritativePricing({
        estimateData: {
          engineInputs: { linePriceOverrides: { pest_control: { raiseAmount: 20, reason: 'Heavy yard' } } },
        },
        clientPreview: { monthlyTotal: 50, annualTotal: 600, onetimeTotal: 0 },
        quoteRequired: false,
        now: () => new Date(),
        recompute: async () => ({ recomputed: false, reason: 'NO_INPUTS' }),
        priceRaiseAllowed: true,
        enforcePriceRaisePolicy: true,
      })).rejects.toThrow(/Server pricing is required to save a price raise/i);
    } finally {
      if (prev === undefined) delete process.env.GATE_ESTIMATE_PRICE_RAISE;
      else process.env.GATE_ESTIMATE_PRICE_RAISE = prev;
    }
  });
});

describe('P0 public privacy leak guard and replay preservation', () => {
  test('stripInternalMarginFieldsDeep removes every internal override/raise key regardless of gate state', () => {
    const prev = process.env.GATE_ESTIMATE_PRICE_RAISE;
    delete process.env.GATE_ESTIMATE_PRICE_RAISE;
    try {
      const raised = runEngine(['PEST', 'OT_PEST', 'TERMITE_BAIT'], {
        linePriceOverrides: {
          pest_control: { raiseAmount: 20, reason: 'SECRET INTERNAL NOTE PEST' },
          one_time_pest: { price: 425, reason: 'SECRET INTERNAL NOTE OTP' },
          termite_bait_installation: { raiseAmount: 300, reason: 'SECRET INTERNAL NOTE TERMITE' },
        },
      });
      const mapped = mapV1ToLegacyShape(raised);
      const rawJson = JSON.stringify(mapped);
      // Precondition: internal metadata IS present on the admin/stored mapped result.
      expect(rawJson).toContain('SECRET INTERNAL NOTE PEST');
      expect(rawJson).toContain('SECRET INTERNAL NOTE OTP');
      expect(rawJson).toContain('SECRET INTERNAL NOTE TERMITE');
      expect(rawJson).toContain('priceOverrideReason');
      expect(rawJson).toContain('enginePerApp');
      expect(rawJson).toContain('enginePrice');

      // Sanitized public payload must contain ZERO internal keys or reasons.
      const sanitized = stripInternalMarginFieldsDeep(mapped);
      const publicJson = JSON.stringify(sanitized);
      expect(publicJson).not.toContain('SECRET INTERNAL NOTE');
      for (const forbiddenKey of INTERNAL_PRICE_OVERRIDE_KEYS) {
        expect(publicJson).not.toContain(`"${forbiddenKey}"`);
      }
      // Customer still sees the raised prices!
      expect(sanitized.oneTime.items.find((i) => i.service === 'one_time_pest').price).toBe(425);
      expect(sanitized.recurring.services.find((s) => s.service === 'pest_control').perTreatment)
        .toBe(mapped.recurring.services.find((s) => s.service === 'pest_control').perTreatment);
    } finally {
      if (prev !== undefined) process.env.GATE_ESTIMATE_PRICE_RAISE = prev;
    }
  });

  test('extractEngineInputs preserves saved raises on public replay WITHOUT re-injecting internal reasons', () => {
    const baseInput = translateV2CallToV1Input(PROFILE, ['PEST'], { urgency: 'ROUTINE' });
    const estData = {
      engineInputs: baseInput,
      engineRequest: {
        profile: PROFILE,
        selectedServices: ['PEST'],
        options: {
          urgency: 'ROUTINE',
          linePriceOverrides: {
            pest_control: { raiseAmount: 25, reason: 'PRIVATE REASON NEVER REPLAYED' },
          },
        },
      },
    };
    const extracted = extractEngineInputs(estData, {}, new Date());
    expect(extracted.linePriceOverrides).toEqual({ pest_control: { raiseAmount: 25 } });
    expect(JSON.stringify(extracted)).not.toContain('PRIVATE REASON');

    const base = line(generateEstimate(baseInput), 'pest_control');
    const replayed = line(generateEstimate(extracted), 'pest_control');
    expect(replayed.perApp).toBe(Math.round((base.perApp + 25) * 100) / 100);
    expect(replayed.priceOverrideReason).toBeNull();
  });

  test('stripOverrideReasonsForReplay drops reasons and invalid entries cleanly', () => {
    expect(stripOverrideReasonsForReplay({
      pest_control: { raiseAmount: 20.5, reason: 'internal' },
      one_time_pest: { price: 400, reason: 'internal' },
      bad: { raiseAmount: -5, reason: 'x' },
    })).toEqual({
      pest_control: { raiseAmount: 20.5 },
      one_time_pest: { price: 400 },
    });
  });

  test('extractAppliedRaisesFromEngine summarizes additive AND higher legacy overrides cleanly without customer PII', () => {
    const raised = runEngine(['PEST', 'TERMITE_BAIT', 'WDO', 'OT_PEST'], {
      linePriceOverrides: {
        pest_control: { raiseAmount: 20, reason: 'Heavy shrubs' },
        termite_bait_installation: { raiseAmount: 200, reason: 'Rocky soil' },
        wdo_inspection: { raiseAmount: 50, reason: 'Large crawlspace' },
        one_time_pest: { price: 399, reason: 'Legacy higher price' },
      },
    });
    const summary = extractAppliedRaisesFromEngine(raised);
    expect(summary).toHaveLength(4);
    expect(summary.map((s) => s.service)).toEqual([
      'pest_control', 'termite_bait_installation', 'one_time_pest', 'wdo_inspection',
    ]);
    expect(summary[0]).toMatchObject({ unit: 'per_application', raiseAmount: 20, reason: 'Heavy shrubs' });
    expect(summary[1]).toMatchObject({ unit: 'installation', raiseAmount: 200, reason: 'Rocky soil' });
    expect(summary[2]).toMatchObject({ unit: 'one_time', raisedPrice: 399, reason: 'Legacy higher price' });
    expect(summary[2].raiseAmount).toBeGreaterThan(0);
    expect(summary[3]).toMatchObject({ unit: 'one_time', raiseAmount: 50, reason: 'Large crawlspace' });
  });
});

describe('pre-push Codex audit regression guards (all 5 P0s + 3 P1s)', () => {
  test('P0-1: small lawn ($55 minimum) applies floor BEFORE raise so +$10 raise is never absorbed', () => {
    const smallProfile = { ...PROFILE, lotSqFt: 3000, lawnSqFt: 1000, measuredTurfSf: 1000 };
    const baseInput = translateV2CallToV1Input(smallProfile, ['LAWN'], {
      urgency: 'ROUTINE', grassType: 'st_augustine', lawnFreq: 12,
    });
    const baseLawn = line(generateEstimate(baseInput), 'lawn_care');
    const raisedInput = translateV2CallToV1Input(smallProfile, ['LAWN'], {
      urgency: 'ROUTINE', grassType: 'st_augustine', lawnFreq: 12,
      linePriceOverrides: { lawn_care: { raiseAmount: 10, reason: 'Tight gate access' } },
    });
    const raisedLawn = line(generateEstimate(raisedInput), 'lawn_care');
    expect(raisedLawn.perApp).toBe(Math.round((baseLawn.perApp + 10) * 100) / 100);
    expect(raisedLawn.annual).toBe(Math.round((baseLawn.annual + 120) * 100) / 100);
  });

  test('P0-2: commercial_pest raise lifts BOTH interiorOption.combined and exteriorOnly variants', () => {
    const commProfile = {
      homeSqFt: 2500, lotSqFt: 10000, perimeterLF: 220,
      propertyType: 'commercial', isCommercial: true, commercialSubtype: 'office', address: '10 Office Way',
    };
    const commOpts = {
      propertyType: 'commercial', commercialSubtype: 'office',
      commercialPricingMode: 'auto_estimate', commercialInteriorService: true, buildingSizeMeasured: true,
    };
    const base = line(generateEstimate(translateV2CallToV1Input(commProfile, ['PEST'], commOpts)), 'commercial_pest');
    expect(base.interiorOption).toBeTruthy();

    const raised = line(generateEstimate(translateV2CallToV1Input(commProfile, ['PEST'], {
      ...commOpts,
      linePriceOverrides: { commercial_pest: { raiseAmount: 20, reason: 'Heavy entry traffic' } },
    })), 'commercial_pest');
    expect(raised.interiorOption.combined.perApp).toBe(Math.round((base.interiorOption.combined.perApp + 20) * 100) / 100);
    expect(raised.interiorOption.exteriorOnly.perApp).toBe(Math.round((base.interiorOption.exteriorOnly.perApp + 20) * 100) / 100);
  });

  test('P0-3 & P0-4: quoteRequired saves refuse new raises AND conflicting engineInputs overrides are stripped', async () => {
    const prev = process.env.GATE_ESTIMATE_PRICE_RAISE;
    delete process.env.GATE_ESTIMATE_PRICE_RAISE;
    try {
      // Gate OFF + quoteRequired: new raise must fail closed (403), never persist.
      await expect(resolveServerAuthoritativePricing({
        estimateData: {
          engineRequest: {
            profile: PROFILE, selectedServices: ['PEST'],
            options: { linePriceOverrides: { pest_control: { raiseAmount: 20, reason: 'gate off attempt' } } },
          },
        },
        clientPreview: { monthlyTotal: 0, annualTotal: 0, onetimeTotal: 0 },
        quoteRequired: true,
        now: () => new Date(),
        priceRaiseAllowed: true,
        enforcePriceRaisePolicy: true,
      })).rejects.toThrow(/GATE_ESTIMATE_PRICE_RAISE/);

      // Conflicting engineInputs override when engineRequest has none must be stripped, never replayed.
      const conflicting = {
        engineRequest: { profile: PROFILE, selectedServices: ['PEST'], options: { urgency: 'ROUTINE' } },
        engineInputs: {
          ...translateV2CallToV1Input(PROFILE, ['PEST'], { urgency: 'ROUTINE' }),
          linePriceOverrides: { pest_control: { raiseAmount: 50, reason: 'smuggled' } },
        },
      };
      await resolveServerAuthoritativePricing({
        estimateData: conflicting,
        clientPreview: { monthlyTotal: 40, annualTotal: 480, onetimeTotal: 0 },
        quoteRequired: false,
        now: () => new Date(),
        recompute: serverRecomputeFromEstimateData,
        priceRaiseAllowed: true,
        enforcePriceRaisePolicy: true,
      });
      expect(conflicting.engineInputs.linePriceOverrides).toBeUndefined();
      const extracted = extractEngineInputs(conflicting, {}, new Date());
      expect(extracted.linePriceOverrides).toBeUndefined();
    } finally {
      if (prev !== undefined) process.env.GATE_ESTIMATE_PRICE_RAISE = prev;
    }
  });

  test('P0-5: additive raise keeps priceOverridden unset so guessed-footprint send hold still fires', () => {
    const { legacyAutofillPriceReasons } = require('../services/estimate-legacy-autofill-hold');
    const guessedProfile = { lotSqFt: 9000, address: '1 Guess Rd' };
    const raised = generateEstimate(translateV2CallToV1Input(guessedProfile, ['PEST'], {
      urgency: 'ROUTINE',
      linePriceOverrides: { pest_control: { raiseAmount: 20, reason: 'Extra exterior' } },
    }));
    const pest = line(raised, 'pest_control');
    expect(pest.priceRaised).toBe(true);
    expect(pest.priceOverridden).toBeUndefined();
    const mapped = mapV1ToLegacyShape(raised);
    expect(legacyAutofillPriceReasons({
      inputs: {},
      result: mapped,
      engineRequest: { profile: guessedProfile },
    }).length).toBeGreaterThan(0);
  });

  test('P1-1: raw termite_bond line is excluded from raises', () => {
    const prevBond = process.env.GATE_TERMITE_BOND_OPTION;
    process.env.GATE_TERMITE_BOND_OPTION = 'true';
    try {
      const res = runEngine(['TERMITE_BAIT'], {
        termitePlan: 'quarterly',
        termiteBondTerm: '1yr',
        linePriceOverrides: { termite_bond: { raiseAmount: 20, reason: 'Try bond raise' } },
      });
      const bond = line(res, 'termite_bond');
      expect(bond).toBeTruthy();
      expect(bond.priceRaisable).toBeUndefined();
      expect(bond.priceRaised).toBeUndefined();
      expect(() => assertRaiseOnlyApplied(
        res.lineItems,
        { termite_bond: { raiseAmount: 20, reason: 'Try bond raise' } },
        { gateOn: true },
      )).toThrow(/cannot be raised/i);
    } finally {
      if (prevBond === undefined) delete process.env.GATE_TERMITE_BOND_OPTION;
      else process.env.GATE_TERMITE_BOND_OPTION = prevBond;
    }
  });

  test('P1-3: rodent_bait raise updates embedded $perApp figure in detail text', () => {
    const base = line(runEngine(['RODENT_BAIT']), 'rodent_bait');
    const raised = line(runEngine(['RODENT_BAIT'], {
      linePriceOverrides: { rodent_bait: { raiseAmount: 20, reason: 'Heavy rodent activity' } },
    }), 'rodent_bait');
    expect(raised.perApp).toBe(base.perApp + 20);
    expect(raised.detail).toContain(`$${raised.perApp}`);
    expect(raised.detail).not.toContain(`$${base.perApp} per application`);
  });

  test('GH-P1: legacy inputs-only carrier refuses unauthorized raises in CLIENT_FALLBACK and quoteRequired, and strips subordinate inputs overrides', async () => {
    const prev = process.env.GATE_ESTIMATE_PRICE_RAISE;
    delete process.env.GATE_ESTIMATE_PRICE_RAISE;
    try {
      // Gate OFF + non-admin: CLIENT_FALLBACK save carrying inputs.linePriceOverrides MUST fail closed.
      await expect(resolveServerAuthoritativePricing({
        estimateData: {
          inputs: { homeSqFt: 2000, linePriceOverrides: { pest_control: { raiseAmount: 20 } } },
        },
        clientPreview: { monthlyTotal: 50, annualTotal: 600, onetimeTotal: 0 },
        quoteRequired: false,
        now: () => new Date(),
        recompute: serverRecomputeFromEstimateData,
        priceRaiseAllowed: false,
        enforcePriceRaisePolicy: true,
      })).rejects.toMatchObject({ code: 'ESTIMATE_PRICE_RAISE_GATED', statusCode: 403, failClosed: true });

      // quoteRequired save with legacy inputs.linePriceOverrides MUST also fail closed.
      await expect(resolveServerAuthoritativePricing({
        estimateData: {
          inputs: { homeSqFt: 2000, linePriceOverrides: { pest_control: { raiseAmount: 20 } } },
        },
        clientPreview: { monthlyTotal: 0, annualTotal: 0, onetimeTotal: 0 },
        quoteRequired: true,
        now: () => new Date(),
        recompute: serverRecomputeFromEstimateData,
        priceRaiseAllowed: false,
        enforcePriceRaisePolicy: true,
      })).rejects.toMatchObject({ code: 'ESTIMATE_PRICE_RAISE_GATED', statusCode: 403, failClosed: true });

      // Gate ON + non-admin: forbidden.
      process.env.GATE_ESTIMATE_PRICE_RAISE = 'true';
      await expect(resolveServerAuthoritativePricing({
        estimateData: {
          inputs: { homeSqFt: 2000, linePriceOverrides: { pest_control: { raiseAmount: 20, reason: 'Try bypass' } } },
        },
        clientPreview: { monthlyTotal: 50, annualTotal: 600, onetimeTotal: 0 },
        quoteRequired: false,
        now: () => new Date(),
        recompute: serverRecomputeFromEstimateData,
        priceRaiseAllowed: false,
        enforcePriceRaisePolicy: true,
      })).rejects.toMatchObject({ code: 'ESTIMATE_PRICE_RAISE_FORBIDDEN', statusCode: 403, failClosed: true });

      // Gate ON + admin: CLIENT_FALLBACK still requires server pricing to save a new raise.
      await expect(resolveServerAuthoritativePricing({
        estimateData: {
          inputs: { homeSqFt: 2000, linePriceOverrides: { pest_control: { raiseAmount: 20, reason: 'Heavy yard' } } },
        },
        clientPreview: { monthlyTotal: 50, annualTotal: 600, onetimeTotal: 0 },
        quoteRequired: false,
        now: () => new Date(),
        recompute: serverRecomputeFromEstimateData,
        priceRaiseAllowed: true,
        enforcePriceRaisePolicy: true,
      })).rejects.toMatchObject({ code: 'LINE_PRICE_RAISE_REQUIRES_SERVER_PRICING', statusCode: 400, failClosed: true });

      // Subordinate inputs.linePriceOverrides is stripped when engineInputs is present without overrides.
      const baseInput = translateV2CallToV1Input(PROFILE, ['PEST'], { urgency: 'ROUTINE' });
      const withShadowInputs = {
        engineInputs: baseInput,
        inputs: { homeSqFt: 2000, linePriceOverrides: { pest_control: { raiseAmount: 25, reason: 'Shadow raise' } } },
      };
      await resolveServerAuthoritativePricing({
        estimateData: withShadowInputs,
        clientPreview: { monthlyTotal: 45, annualTotal: 540, onetimeTotal: 0 },
        quoteRequired: false,
        now: () => new Date(),
        recompute: serverRecomputeFromEstimateData,
        priceRaiseAllowed: false,
        enforcePriceRaisePolicy: true,
      });
      expect(withShadowInputs.inputs.linePriceOverrides).toBeUndefined();
      expect(extractEngineInputs(withShadowInputs, {}, new Date()).linePriceOverrides).toBeUndefined();

      // Unchanged already-stored inputs.linePriceOverrides still replays cleanly without leaking reasons.
      const legacyStored = {
        inputs: { ...baseInput, linePriceOverrides: { pest_control: { raiseAmount: 20, reason: 'SECRET LEGACY REASON' } } },
      };
      const replayed = extractEngineInputs(legacyStored, {}, new Date());
      expect(replayed.linePriceOverrides).toEqual({ pest_control: { raiseAmount: 20 } });
      expect(JSON.stringify(replayed)).not.toContain('SECRET LEGACY REASON');
    } finally {
      if (prev === undefined) delete process.env.GATE_ESTIMATE_PRICE_RAISE;
      else process.env.GATE_ESTIMATE_PRICE_RAISE = prev;
    }
  });
});
