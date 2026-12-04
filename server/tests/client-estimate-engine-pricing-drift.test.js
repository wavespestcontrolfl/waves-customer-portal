const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

const { priceGermanRoach, priceTopDressing, priceDethatching } = require('../services/pricing-engine/service-pricing');
const { ONE_TIME } = require('../services/pricing-engine/constants');

const clientEstimatorPath = path.resolve(__dirname, '../../client/src/lib/estimateEngine.js');
const adminEstimateToolViewPath = path.resolve(__dirname, '../../client/src/pages/admin/EstimateToolViewV2.jsx');

const TOP_DRESSING_LAWN_SQFT_CASES = [3000, 5000, 7500, 10000, 15000, 20000];
const DETHATCHING_PARITY_CASES = [
  { name: 'default/no cleanup', lawnSqFt: 4500, options: { cleanupLevel: 'none', access: 'easy', grassType: 'bermuda', thatchDepthInches: 0.75 } },
  { name: 'light cleanup', lawnSqFt: 4500, options: { cleanupLevel: 'light', access: 'easy', grassType: 'bermuda', thatchDepthInches: 0.75 } },
  { name: 'debris checkbox maps to light cleanup', lawnSqFt: 4500, options: { cleanupLevel: 'none', debrisRemovalIncluded: true, access: 'easy', grassType: 'bermuda', thatchDepthInches: 0.75 } },
  { name: 'moderate cleanup', lawnSqFt: 4500, options: { cleanupLevel: 'moderate', access: 'easy', grassType: 'bermuda', thatchDepthInches: 0.75 } },
  { name: 'heavy cleanup', lawnSqFt: 4500, options: { cleanupLevel: 'heavy', access: 'easy', grassType: 'zoysia', thatchDepthInches: 0.75 } },
  { name: 'difficult access', lawnSqFt: 4500, options: { cleanupLevel: 'none', access: 'difficult', grassType: 'bermuda', thatchDepthInches: 0.75 } },
  { name: 'St. Augustine manager metadata', lawnSqFt: 4500, options: { cleanupLevel: 'moderate', access: 'easy', grassType: 'st_augustine', thatchDepthInches: 0.8 } },
];
const TOP_DRESSING_EXPECTED = {
  eighth: {
    standalone: {
      3000: 250,
      5000: 250,
      7500: 250,
      10000: 250,
      15000: 321,
      20000: 413,
    },
    recurring: {
      3000: 250,
      5000: 250,
      7500: 257,
      10000: 328,
      15000: 470,
      20000: 612,
    },
  },
  quarter: {
    standalone: {
      3000: 450,
      5000: 450,
      7500: 450,
      10000: 455,
      15000: 645,
      20000: 836,
    },
    recurring: {
      3000: 450,
      5000: 450,
      7500: 514,
      10000: 660,
      15000: 953,
      20000: 1245,
    },
  },
};

// The client engine is ESM and imports @waves/lawn-cost-floor, so it can't be
// eval'd raw. Bundle to CJS with esbuild (resolving the shared-module import);
// calculateEstimate/interpolate/fmt/fmtInt are already `export`ed, so they land
// on module.exports natively.
function loadClientEstimator(source) {
  const out = esbuild.buildSync({
    stdin: {
      contents: source,
      resolveDir: path.dirname(clientEstimatorPath),
      sourcefile: 'estimateEngine.js',
      loader: 'js',
    },
    bundle: true,
    format: 'cjs',
    platform: 'node',
    write: false,
    logLevel: 'silent',
  });
  const module = { exports: {} };
   
  new Function('module', 'exports', 'require', out.outputFiles[0].text)(module, module.exports, require);
  return module.exports;
}

function buildClientTopDressingEstimate(calculateEstimate, { lawnSqFt, hasRecurringLawn }) {
  const estimate = calculateEstimate({
    homeSqFt: 2000,
    stories: 1,
    lotSqFt: Math.max(lawnSqFt, 10000),
    propertyType: 'single_family',
    measuredTurfSf: lawnSqFt,
    svcTopdress: true,
    svcLawn: hasRecurringLawn,
    lawnFreq: 9,
    grassType: 'st_augustine',
    urgency: 'NONE',
    isAfterHours: false,
    isRecurringCustomer: false,
  });
  expect(estimate.error).toBeUndefined();
  expect(estimate.results.tdTiers).toHaveLength(2);
  return estimate;
}

function clientTopDressingPrice(calculateEstimate, { lawnSqFt, depth, hasRecurringLawn }) {
  const estimate = buildClientTopDressingEstimate(calculateEstimate, { lawnSqFt, hasRecurringLawn });
  const tierName = depth === 'eighth' ? '1/8" Depth' : '1/4" Depth';
  const tier = estimate.results.tdTiers.find(t => t.name === tierName);
  expect(tier).toBeDefined();
  // Top dressing is quote-only (owner 2026-10-29): no tier carries a sendable
  // price. The formula survives only as baseEstimatePrice, which keeps this
  // parity check on the constants the server pricer still uses.
  expect(tier.price).toBeNull();
  expect(tier.quoteRequired).toBe(true);
  if (depth === 'eighth') expect(estimate.results.td).toBeUndefined();
  return tier.baseEstimatePrice;
}

function clientDethatchingLine(calculateEstimate, { lawnSqFt, options }) {
  const estimate = calculateEstimate({
    homeSqFt: 2000,
    stories: 1,
    lotSqFt: Math.max(lawnSqFt, 10000),
    propertyType: 'single_family',
    measuredTurfSf: lawnSqFt,
    svcDethatch: true,
    svcLawn: false,
    grassType: options.grassType,
    dethatchingCleanupLevel: options.cleanupLevel,
    dethatchingAccess: options.access,
    dethatchingDebrisRemovalIncluded: options.debrisRemovalIncluded ?? options.cleanupLevel !== 'none',
    thatchDepthInches: options.thatchDepthInches,
    urgency: 'NONE',
    isAfterHours: false,
    isRecurringCustomer: false,
  });
  expect(estimate.error).toBeUndefined();
  const line = estimate.oneTime.items.find(item => item.service === 'dethatching');
  expect(line).toBeDefined();
  return line;
}

describe('deprecated client estimator pricing drift guards', () => {
  let source;
  let adminToolViewSource;
  let calculateEstimate;

  beforeAll(() => {
    source = fs.readFileSync(clientEstimatorPath, 'utf8');
    adminToolViewSource = fs.readFileSync(adminEstimateToolViewPath, 'utf8');
    calculateEstimate = loadClientEstimator(source).calculateEstimate;
  });

  test('mirrors conservative pest pool cage adjustments', () => {
    expect(source).toContain('const cageAdjBySize = { SMALL: 5, MEDIUM: 8, LARGE: 12, OVERSIZED: 18 };');
  });

  test('tree density and large driveway do not affect client-fallback pest pricing or labels', () => {
    const baseInput = {
      homeSqFt: 3000,
      stories: 1,
      lotSqFt: 12000,
      propertyType: 'single_family',
      shrubDensity: 'MODERATE',
      landscapeComplexity: 'MODERATE',
      treeDensity: 'MODERATE',
      hasLargeDriveway: false,
      svcPest: true,
      pestFreq: 4,
      urgency: 'NONE',
      isAfterHours: false,
      isRecurringCustomer: false,
    };
    const neutral = calculateEstimate(baseInput);

    for (const variant of [
      { treeDensity: 'LIGHT', hasLargeDriveway: false },
      { treeDensity: 'MODERATE', hasLargeDriveway: true },
      { treeDensity: 'HEAVY', hasLargeDriveway: true },
    ]) {
      const estimate = calculateEstimate({ ...baseInput, ...variant });
      expect(estimate.results.pest).toEqual(neutral.results.pest);
      expect(estimate.recurring).toEqual(neutral.recurring);
      expect(estimate.modifiers.filter((modifier) => modifier.service === 'pest'))
        .not.toEqual(expect.arrayContaining([
          expect.objectContaining({ label: expect.stringMatching(/trees|driveway/i) }),
        ]));
    }

    expect(adminToolViewSource).not.toMatch(/(?:Heavy|Moderate|Light) trees:|Large driveway:/);
  });

  test('mirrors live server pest frequency discounts', () => {
    // v2 cadence curve is the live default (owner directive 2026-07-23);
    // the mirror must carry the same multipliers or client fallback quotes
    // drift under the real charge.
    expect(source).toContain("{ f: 4, label: 'Quarterly', disc: 1.00");
    expect(source).toContain("{ f: 6, label: 'Bi-Monthly', disc: 0.88");
    expect(source).toContain("{ f: 12, label: 'Monthly', disc: 0.78");
    expect(source).not.toContain('disc: 0.92');
    expect(source).not.toContain('disc: 0.85');
    expect(source).not.toContain('disc: 0.70');
  });

  test('mirrors the DISARMED pest post-discount program floor (owner ruling 2026-07-17)', () => {
    // Server: PEST.enforceFloorPostDiscount defaults false and applyMarginGuard
    // is report-only, so new estimates carry NO floor metadata and the pooled
    // WaveGuard discount applies in full. The floor MACHINERY is retained for
    // the live pest_base re-arm (stamp + give-back restored behind the flag,
    // matching the server's re-armed lift), so the mirror must (a) default the
    // arm switch off in code, (b) gate the floorPa/floorAnn/floorMo tier stamp
    // and the WaveGuard give-back on that switch — never stamp or lift while
    // disarmed — and (c) keep the pestProgramFloorApplied field in the return
    // shape (false while disarmed) so stored-payload consumers don't lose it.
    expect(source).toContain('const PEST_BASE = { enforceFloorPostDiscount: false, floorPerVisit: 89, basePerVisit: 112 };');
    expect(source).toContain('const pestFloorMeta = PEST_BASE.enforceFloorPostDiscount === true');
    expect(source).toContain('if (PEST_BASE.enforceFloorPostDiscount === true');
    expect(source).toContain('let pestProgramFloorApplied = false;');
    // The stamp arithmetic exists ONLY inside the flag-gated tier block and
    // reads the LIVE configured floor (pest_base.floor via
    // applyServerPestPricingConfig), never a hardcoded $89 — mirroring the
    // server's pestProgramFloorPerVisit (PEST.floor × freq multiplier).
    expect(source).not.toContain('Math.round(89 * ft.disc');
    expect((source.match(/const floorPa = Math\.round\(PEST_BASE\.floorPerVisit \* ft\.disc \* 100\) \/ 100;/g) || []).length).toBe(1);
  });

  test('client fallback applies the full WaveGuard percent at the list bottom (floors disarmed 2026-07-17)', () => {
    // 800 sf townhome footprint + light shrubs + simple landscape → the
    // pest per-visit LIST price sits at the $89 bottom cell (price-book
    // curve, unchanged); tree density is context only. Four qualifying
    // services → Platinum 20%, which now applies in full — the old
    // post-discount pest floor and $50/mo lawn program-minimum give-backs
    // are disarmed per the owner ruling.
    const bundle = {
      homeSqFt: 800,
      stories: 1,
      lotSqFt: 10000,
      propertyType: 'townhome_end',
      measuredTurfSf: 4000,
      grassType: 'st_augustine',
      shrubDensity: 'LIGHT',
      treeDensity: 'LIGHT',
      landscapeComplexity: 'SIMPLE',
      svcPest: true,
      svcLawn: true,
      svcTs: true,
      svcMosquito: true,
      urgency: 'NONE',
      isAfterHours: false,
      isRecurringCustomer: false,
    };
    const estimate = calculateEstimate(bundle);
    expect(estimate.error).toBeUndefined();
    expect(estimate.recurring.waveGuardTier).toBe('Platinum');
    expect(estimate.results.pest.pa).toBe(89);
    // No floor metadata rides new estimates (mirrors the server's
    // snapshot semantics with enforcement off).
    expect(estimate.results.pest.floorPa).toBeUndefined();
    expect(estimate.results.pest.floorAnn).toBeUndefined();
    // No pest give-back and no $50/mo lawn program-minimum give-back
    // (programMinimumMonthly is 0). At 4,000 sf 9x lawn ($564/yr list), the
    // server-synced $55/visit net minimum ($495/yr) caps the lawn leg's 20%
    // discount (owner ruling 2026-11-06 / 2026-11-28), leaving the other 3
    // legs at their full 20% Platinum discount.
    const ra = estimate.recurring.annualBeforeDiscount;
    const fullDa = Math.round(ra * 0.20 * 100) / 100;
    const lawnAnn = estimate.results.lawn.find((r) => r.recommended)?.ann || 0;
    const expectedLawnGiveBack = Math.max(0, Math.round((55 * 9 - lawnAnn * 0.80) * 100) / 100);
    const expectedSavings = Math.round((fullDa - expectedLawnGiveBack) * 100) / 100;
    expect(estimate.recurring.pestProgramFloorApplied).toBe(false);
    expect(estimate.recurring.savings).toBe(expectedSavings);
    expect(estimate.recurring.annualAfterDiscount)
      .toBe(Math.round((ra - expectedSavings) * 100) / 100);

    // Same at a larger lawn — the full percent everywhere.
    const bigLawn = calculateEstimate({ ...bundle, measuredTurfSf: 12000 });
    expect(bigLawn.error).toBeUndefined();
    expect(bigLawn.recurring.waveGuardTier).toBe('Platinum');
    expect(bigLawn.results.pest.pa).toBe(89);
    const bigRa = bigLawn.recurring.annualBeforeDiscount;
    expect(bigLawn.recurring.pestProgramFloorApplied).toBe(false);
    expect(bigLawn.recurring.savings).toBe(Math.round(bigRa * 0.20 * 100) / 100);

    // And on a standard 2,000+ sf home priced above the list bottom.
    const standard = calculateEstimate({ ...bundle, homeSqFt: 3000, measuredTurfSf: 12000, shrubDensity: 'MODERATE', treeDensity: 'MODERATE', landscapeComplexity: 'MODERATE' });
    expect(standard.error).toBeUndefined();
    expect(standard.recurring.pestProgramFloorApplied).toBe(false);
    const standardRa = standard.recurring.annualBeforeDiscount;
    expect(standard.recurring.savings).toBe(Math.round(standardRa * 0.20 * 100) / 100);
  });

  test('keeps recurring roach premium retired in the client display engine', () => {
    expect(source).toContain('const roachAddOn = 0;');
    expect(source).not.toMatch(/basePrice\s*\*\s*0\.15|pp\s*\*\s*0\.15|117\s*\*\s*0\.15/);
  });

  test('client fallback rejects palm injection without a positive treated-palm count', () => {
    const estimate = calculateEstimate({
      homeSqFt: 2200,
      stories: 1,
      lotSqFt: 9000,
      propertyType: 'single_family',
      svcInjection: true,
      urgency: 'NONE',
      isAfterHours: false,
    });

    expect(estimate).toEqual({
      error: 'Palm count is required for palm injection pricing.',
    });
  });

  test('client fallback quotes German Roach Cleanout as a no-discount total', () => {
    const baseInput = {
      homeSqFt: 2800,
      stories: 1,
      lotSqFt: 10000,
      propertyType: 'single_family',
      svcRoach: true,
      roachType: 'GERMAN',
      roachSeverity: 'light',
      urgency: 'NONE',
      isAfterHours: false,
    };
    const standard = calculateEstimate({ ...baseInput, isRecurringCustomer: false });
    const recurringCustomer = calculateEstimate({ ...baseInput, isRecurringCustomer: true });
    const cleanout = standard.oneTime.specItems.find((line) => line.service === 'german_roach');
    const discountedCleanout = recurringCustomer.oneTime.specItems.find((line) => line.service === 'german_roach');

    expect(cleanout).toEqual(expect.objectContaining({
      name: 'German Roach Cleanout Service — 2 Visit Program',
      severity: 'light',
      price: 350,
      visits: 2,
      setupCharge: 0,
      total: cleanout.price,
      noRecurringDiscount: true,
    }));
    expect(standard.oneTime.total).toBe(cleanout.price);
    expect(discountedCleanout.price).toBe(cleanout.price);
    expect(recurringCustomer.oneTime.total).toBe(cleanout.price);
  });

  test('client fallback German Roach Cleanout matches server total across severity tiers', () => {
    [
      { roachSeverity: 'light', expected: 350 },
      { roachSeverity: 'medium', expected: 450 },
      { roachSeverity: 'heavy', expected: 550 },
    ].forEach(({ roachSeverity, expected }) => {
      const estimate = calculateEstimate({
        homeSqFt: 2800,
        stories: 1,
        lotSqFt: 10000,
        propertyType: 'single_family',
        svcRoach: true,
        roachType: 'GERMAN',
        roachSeverity,
        urgency: 'NONE',
        isAfterHours: false,
      });
      const cleanout = estimate.oneTime.specItems.find((line) => line.service === 'german_roach');
      const server = priceGermanRoach({ footprint: 2800 }, { severity: roachSeverity });

      expect(cleanout.price).toBe(expected);
      expect(cleanout.price).toBe(server.total);
      expect(cleanout.total).toBe(server.total);
      expect(estimate.oneTime.total).toBe(server.total);
    });

    const missingEstimate = calculateEstimate({
      homeSqFt: 2800,
      stories: 1,
      lotSqFt: 10000,
      propertyType: 'single_family',
      svcRoach: true,
      roachType: 'GERMAN',
      roachSeverity: '',
      urgency: 'NONE',
      isAfterHours: false,
    });
    const missingCleanout = missingEstimate.oneTime.specItems.find((line) => line.service === 'german_roach');
    const missingServer = priceGermanRoach({ footprint: 2800 }, { severity: '' });
    expect(missingCleanout.price).toBeNull();
    expect(missingCleanout.price).toBe(missingServer.price);
    expect(missingCleanout.quoteRequired).toBe(true);
    expect(missingCleanout.quoteRequired).toBe(missingServer.quoteRequired);
    expect(missingCleanout.customQuoteReason).toBe('german_roach_severity_required');
    expect(missingEstimate.oneTime.total).toBe(0);
  });

  test('live admin termite footprint override stays service-scoped', () => {
    expect(adminToolViewSource).toContain('termiteFootprintSqFt,');
    expect(adminToolViewSource).not.toContain('profile.footprint = termiteFootprintSqFt');
  });

  test('commercial risk-type rides in the live admin payload and input control', () => {
    // The live form forwards commercialRiskType so the server applies the
    // pest/rodent cadence for the selected business type.
    expect(adminToolViewSource).toContain('commercialRiskType: formIsCommercial');
    // SelectV2 routes through set(), which invalidates generated pricing on
    // every input change rather than maintaining a per-field reset allowlist.
    expect(adminToolViewSource).toContain('k="commercialRiskType"');
  });

  test('commercial multipliers ride in the live admin payload and input controls (Phase 2)', () => {
    // T&S density + mosquito pressure must forward through the live form;
    // SelectV2 invalidates generated pricing whenever either input changes.
    expect(adminToolViewSource).toContain('treeShrubDensity: formIsCommercial');
    expect(adminToolViewSource).toContain('mosquitoPressure: formIsCommercial');
    expect(adminToolViewSource).toContain('k="treeShrubDensity"');
    expect(adminToolViewSource).toContain('k="mosquitoPressure"');
  });

  test('commercial termite scope rides in the live admin payload and liability preview gate', () => {
    // The live form forwards termiteScope to the server and mirrors the
    // fail-closed set used to decide whether the preview requires a manual quote.
    expect(adminToolViewSource).toContain('termiteScope: form.termiteScope');
    expect(adminToolViewSource).toContain('COMMERCIAL_TERMITE_AUTO_SCOPES');
  });

  test('client fallback quote-required trenching does not add renewal', () => {
    const estimate = calculateEstimate({
      homeSqFt: 2400,
      stories: 1,
      lotSqFt: 9000,
      propertyType: 'single_family',
      svcTrenching: true,
      urgency: 'NONE',
      isAfterHours: false,
    });

    expect(estimate.results.trench).toBeUndefined();
    expect(estimate.results.trenchQuoteRequired).toEqual(expect.objectContaining({
      quoteRequired: true,
      requiresMeasurement: true,
    }));
    expect(estimate.oneTime.items.find((item) => item.name === 'Trenching')).toEqual(expect.objectContaining({
      quoteRequired: true,
      price: null,
    }));
    expect(estimate.totals.year2).toBe(0);
  });

  test('client fallback quote-required trenching warranty block does not add renewal', () => {
    const estimate = calculateEstimate({
      homeSqFt: 2400,
      stories: 1,
      lotSqFt: 9000,
      propertyType: 'single_family',
      svcTrenching: true,
      trenchingPerimeterLF: 240,
      trenchingProductKey: 'bifen_it',
      trenchingWarrantyTier: 'five_year_repair_retreat',
      urgency: 'NONE',
      isAfterHours: false,
    });

    expect(estimate.results.trench).toBeUndefined();
    expect(estimate.results.trenchQuoteRequired).toEqual(expect.objectContaining({
      quoteRequired: true,
      productKey: 'bifen_it',
    }));
    expect(estimate.oneTime.items.find((item) => item.name === 'Trenching')).toEqual(expect.objectContaining({
      quoteRequired: true,
      price: null,
    }));
    expect(estimate.totals.year2).toBe(0);
  });

  test('client fallback allows Pre-Slab-only estimates without home or lot size', () => {
    const estimate = calculateEstimate({
      svcPreslab: true,
      preslabSqft: 1800,
      preslabWarranty: 'NONE',
      preslabLabelConfirmed: true,
      urgency: 'NONE',
      isAfterHours: false,
    });

    expect(estimate.error).toBeUndefined();
    const preSlab = estimate.oneTime.items.find((item) => item.name === 'Pre-Slab');
    expect(preSlab).toEqual(expect.objectContaining({
      warrantyTier: 'NONE',
      warrAdd: 0,
    }));
    expect(preSlab.price).toBe(preSlab.basePrice);
  });

  test('one-time pest mirrors the server for new quotes: max(quarterly base × 1.8, 10% over visit 1), floored at $199', () => {
    // Must match server/services/pricing-engine/one-time-pest-price.js (new quotes).
    expect(source).toContain('const quarterlyBase = Math.max(PEST_BASE.floorPerVisit, PEST_BASE.basePerVisit + pestBaseAdjustment(fpEff));');
    // The multiple and the buffer are code constants (server ONE_TIME.pest.newRule), never fetched; the floor is the client's $199.
    expect(source).toContain('const ONE_TIME_PEST_NEW_RULE = Object.freeze({ floor: 199, multiplier: 1.8, firstVisitBufferPct: 0.1 });');
    expect(source).toContain('const bufferPrice = Math.round(Math.round((quarterlyBase + 99) * (1 + live.firstVisitBufferPct) * 100) / 100);');
    expect(source).toContain('Math.max(live.floor, Math.round(quarterlyBase * live.multiplier), bufferPrice)');
    expect(source).toContain('const fp = clientOneTimePestWithClamp(otP(oneTimePestNewRuleList(quarterlyBase)), quarterlyBase, inputs, isRC);');
    expect(source).toContain('const unclamp = isRC && inputs.oneTimePestMemberPerkUnclamped === true;');
    expect(source).toContain('return !unclamp && fp <= quarterlyBase + 99 ? quarterlyBase + 100 : fp;');
    expect(source).toContain("service: 'one_time_pest'");
    // The legacy 1.75× and the setup+premium forms must both be gone.
    expect(source).not.toContain('Math.round(bpp * 1.75)');
    expect(source).not.toContain('(quarterlyBase + 99) * 1.20');

    const estimate = calculateEstimate({
      homeSqFt: 2000,
      stories: 1,
      lotSqFt: 10000,
      propertyType: 'single_family',
      svcOnetimePest: true,
      urgency: 'NONE',
      isAfterHours: false,
      isRecurringCustomer: false,
    });
    const item = estimate.oneTime.items.find((row) => row.service === 'one_time_pest');
    expect(item).toEqual(expect.objectContaining({
      name: 'One-Time Pest Control',
      price: 232, // max(round(112 x 1.8), round((112 + 99) x 1.10)) on the in-code base
    }));
  });

  test('one-time mosquito mirrors the server pest-aligned band, not a retired band', () => {
    // Server-authoritative band: server/services/pricing-engine/constants.js
    // ONE_TIME.mosquito (repriced 2026-10-25: $199 start, steps that shrink as
    // yards grow, $199 minimum after the recurring perk). The deprecated
    // client fallback must quote the same anchors, over-acre increment and
    // minimum so the previewed price matches what the server will actually
    // charge.
    expect([
      ONE_TIME.mosquito.SMALL,
      ONE_TIME.mosquito.STANDARD,
      ONE_TIME.mosquito.LARGE,
      ONE_TIME.mosquito.XL,
      ONE_TIME.mosquito.ESTATE,
      ONE_TIME.mosquito.ACRE_CLASS,
    ]).toEqual([199, 212, 230, 255, 278, 309]);
    expect(ONE_TIME.mosquito.overAcreIncrementPrice).toBe(26);
    expect(ONE_TIME.mosquito.floor).toBe(199);
    expect(source).toContain(`export const ONE_TIME_MOSQUITO_FLOOR = ${ONE_TIME.mosquito.floor};`);

    // Anchors + 500-sf interpolation must mirror the server curve
    // (service-pricing.js ONE_TIME_MOSQUITO_ANCHOR_SQFT + interpolateMosquitoPrice).
    expect(source).toContain('const otAnchors = [[7500, 199], [11000, 212], [16000, 230], [24000, 255], [32000, 278], [43560, 309]];');
    expect(source).toContain('p = 309 + Math.ceil((treatableSqFt - 43560) / 10000) * 26;');
    // The 2026-08-08 ladder is gone.
    expect(source).not.toContain('[[7500, 156], [11000, 177]');
    // Retired bands must be gone (2026-06 flat ladder and the 2x-market band).
    expect(source).not.toContain('let p = 99;');
    expect(source).not.toContain('let p = 149;');
    expect(source).not.toContain('let p = 225;');
    expect(source).not.toContain('p = 475');
    expect(source).not.toContain('p = 425');
    expect(source).not.toContain('p = 385');

    // Behavioral check: a small lot lands in the SMALL bucket and stacks the
    // same $75 station / $15 dunk add-ons as the server.
    const estimate = calculateEstimate({
      homeSqFt: 1400,
      stories: 1,
      lotSqFt: 7000,
      propertyType: 'single_family',
      svcOnetimeMosquito: true,
      mosquitoStationCount: 2,
      mosquitoDunkCount: 1,
      urgency: 'NONE',
      isAfterHours: false,
      isRecurringCustomer: false,
    });
    const line = estimate.oneTime.items.find((item) => item.name === 'OT Mosquito');
    expect(line).toBeDefined();
    expect(line.price).toBe(ONE_TIME.mosquito.SMALL + 2 * 75 + 1 * 15);
  });

  test('the persisted customer preview keeps specialty rows on the one-time pest choice', () => {
    const { acceptedOneTimeChoiceListForEstimate } = require('../routes/estimate-public');
    const result = {
      recurring: { services: [{ name: 'Quarterly Pest Control', mo: 30.67 }] },
      results: { pestTiers: [{ label: 'Quarterly', apps: 4, pa: 92 }] },
      oneTime: {
        total: 468,
        membershipFee: 99,
        items: [
          { service: 'pest_initial_roach', name: 'Initial Roach Knockdown', price: 119, detail: 'Heavy roach activity' },
          { service: 'stinging_insect', name: 'Stinging Insect', price: 175 },
          { service: 'native_cockroach', name: 'Native Cockroach Treatment', price: 145 },
          { service: 'hornet_treatment', name: 'Hornet Treatment', price: 155 },
          { service: 'pest_initial_cleanout', name: 'Initial Pest Cleanout', price: 199 },
          { service: 'waveguard_setup', name: 'WaveGuard setup', price: 99 },
          { service: 'one_time_pest', name: 'One-Time Pest', price: 250 },
          { service: 'one_time_adjustment', name: 'Other one-time services', price: 50 },
          { service: 'termite_bait_installation', name: 'Termite bait installation', price: 300 },
        ],
      },
    };
    // Unlike the retired mock preview, the actual customer presenter refuses
    // a pest choice over an unrelated termite scope. Keep that stronger gate.
    expect(acceptedOneTimeChoiceListForEstimate({ show_one_time_option: true }, { result })).toBeNull();
    result.oneTime.items = result.oneTime.items.filter((item) => !['termite_bait_installation', 'one_time_adjustment'].includes(item.service));
    const rows = acceptedOneTimeChoiceListForEstimate({ show_one_time_option: true }, { result })
      .map(({ service, name, price, detail }) => ({ service, name, price, detail: detail || (service === 'one_time_pest' ? 'Single treatment' : '') }));

    expect(rows).toEqual([{
      service: 'one_time_pest',
      name: 'One-Time Pest Control',
      price: 202,
      detail: 'Single treatment',
    }, {
      service: 'pest_initial_roach',
      name: 'Initial Roach Knockdown',
      price: 119,
      detail: 'Heavy roach activity',
    }, {
      service: 'stinging_insect',
      name: 'Stinging Insect',
      price: 175,
      detail: '',
    }, {
      service: 'native_cockroach',
      name: 'Native Cockroach Treatment',
      price: 145,
      detail: '',
    }, {
      service: 'hornet_treatment',
      name: 'Hornet Treatment',
      price: 155,
      detail: '',
    }]);
    expect(rows.reduce((sum, row) => Math.round((sum + row.price) * 100) / 100, 0)).toBe(796);
  });

  test('bed bug fallback no longer treats invalid methods as quote-both', () => {
    expect(source).toContain('Invalid bedbugMethod. Use CHEMICAL, HEAT, or HYBRID.');
    expect(source).toContain('HYBRID bed bug pricing is server-only in the deprecated v1 estimator.');
    expect(source).toContain('Deprecated v1 bed bug pricing only supports light/ready/singleFamily; use server pricing endpoint.');
    expect(source).toContain('const bedBugP = (b) => Math.round(b * urgMult);');
    expect(source).toContain('price: bedBugP(cp)');
    expect(source).not.toContain("meth !== 'HEAT'");
    expect(source).not.toContain("meth !== 'CHEMICAL'");
  });

  test('live admin page sends bed bug inputs through the authoritative server calculator', () => {
    const generateAt = adminToolViewSource.indexOf('async function doGenerate(overrides = {}) {');
    const saveAt = adminToolViewSource.indexOf('async function doSave(', generateAt);
    expect(generateAt).toBeGreaterThan(0);
    expect(saveAt).toBeGreaterThan(generateAt);
    const generate = adminToolViewSource.slice(generateAt, saveAt);

    expect(generate).toContain('selectedServices.push("BEDBUG")');
    expect(generate).toContain('bedbugMethod: form.bedbugMethod');
    expect(generate).toContain('bedbugSeverity: form.bedbugSeverity');
    expect(generate).toContain('bedbugPrepStatus: form.bedbugPrepStatus');
    expect(generate).toContain('bedbugOccupancyType: form.bedbugOccupancyType');
    expect(generate).toContain('fetch("/api/admin/estimator/calculate-estimate"');
    expect(generate).toMatch(/body:\s*JSON\.stringify\(\{\s*profile,\s*selectedServices,\s*options,\s*lead\b/);

    // A positive server-request check alone would still pass if a rejected
    // request fell back to the deprecated client calculator. Keep the live
    // builder structurally unable to call that dollar-authority substitute.
    const estimateEngineImport = adminToolViewSource.match(
      /import\s*\{([\s\S]*?)\}\s*from "\.\.\/\.\.\/lib\/estimateEngine";/,
    );
    expect(estimateEngineImport).not.toBeNull();
    expect(estimateEngineImport[1]).not.toMatch(/\bcalculateEstimate\b/);
    expect(generate).not.toMatch(/\bcalculateEstimate\s*\(/);
  });

  test('live admin page recognizes canonical one-time pest rows', () => {
    expect(adminToolViewSource).toContain('item.service === "one_time_pest" || item.name === "OT Pest"');
  });

  test('matches server Top Dressing pricing for supported depths (1.0x area on standalone and recurring)', () => {
    for (const depth of ['eighth', 'quarter']) {
      for (const lawnSqFt of TOP_DRESSING_LAWN_SQFT_CASES) {
        const expectedFull = TOP_DRESSING_EXPECTED[depth].recurring[lawnSqFt];
        const serverStandalone = priceTopDressing(lawnSqFt, depth, false);
        const serverRecurring = priceTopDressing(lawnSqFt, depth, true);
        const clientRecurringPrice = clientTopDressingPrice(calculateEstimate, {
          lawnSqFt,
          depth,
          hasRecurringLawn: true,
        });

        expect(serverRecurring.price).toBe(expectedFull);
        expect(serverStandalone.price).toBe(expectedFull);
        expect(clientRecurringPrice).toBe(expectedFull);
      }
    }
  });

  test('flea interior package mirrors the server on total living area (owner ruling 2026-11-26 "whole home")', () => {
    const { generateEstimate } = require('../services/pricing-engine');
    const clientFlea = (homeSqFt, stories) => {
      const estimate = calculateEstimate({
        homeSqFt, stories, lotSqFt: 7500, propertyType: 'single_family',
        svcFlea: true, urgency: 'NONE', isAfterHours: false, isRecurringCustomer: false,
      });
      expect(estimate.error).toBeUndefined();
      const item = [...(estimate.oneTime.items || []), ...(estimate.oneTime.specItems || [])].find((row) => /^Flea/.test(row.name || ''));
      expect(item).toBeDefined();
      return item.price;
    };
    const serverFlea = (homeSqFt, stories) => generateEstimate({
      homeSqFt, stories, lotSqFt: 7500, propertyType: 'single_family', services: { flea: {} },
    }).lineItems.find((line) => line.service === 'flea_package').total;
    // What this change moved is the SIZE BASIS: both engines now step on total living area, so a second story
    // adds nothing. The client's step function (a bracket floor, no interpolation) and its lot-size step
    // already differ from the server's interpolated package, so absolute client prices are not compared here.
    const cases = [[1200, 1, 325], [2000, 1, 350], [3000, 1, 390], [4000, 1, 415], [3000, 2, 390], [4500, 2, 415]];
    for (const [homeSqFt, stories, expected] of cases) {
      expect(serverFlea(homeSqFt, stories)).toBe(expected);
    }
    for (const [homeSqFt, stories] of [[2400, 2], [3000, 2], [3600, 3], [4500, 2]]) {
      expect(clientFlea(homeSqFt, stories)).toBe(clientFlea(homeSqFt, 1));
      expect(serverFlea(homeSqFt, stories)).toBe(serverFlea(homeSqFt, 1));
    }
  });

  test('keeps Top Dressing tier labels stable for the admin estimate UI', () => {
    const estimate = buildClientTopDressingEstimate(calculateEstimate, {
      lawnSqFt: 7500,
      hasRecurringLawn: true,
    });
    expect(estimate.results.tdTiers.map(t => `${t.name} — ${t.detail}`)).toEqual([
      '1/8" Depth — St. Augustine standard',
      '1/4" Depth — Bermuda / leveling — 2x material',
    ]);
  });

  test('matches server Dethatching pricing and review metadata for modifier scenarios', () => {
    for (const testCase of DETHATCHING_PARITY_CASES) {
      const server = priceDethatching(testCase.lawnSqFt, testCase.options);
      const clientLine = clientDethatchingLine(calculateEstimate, testCase);

      expect(clientLine.price).toBe(server.price);
      expect(clientLine.cleanupLevel).toBe(server.cleanupLevel);
      expect(clientLine.access).toBe(server.access);
      expect(clientLine.timeMin).toBe(server.timeMin);
      expect(clientLine.manualReviewReasons || []).toEqual(server.manualReviewReasons || []);
      expect(!!clientLine.quoteRequired).toBe(!!server.quoteRequired);
      expect(!!clientLine.requiresCustomQuote).toBe(!!server.requiresCustomQuote);
      expect(!!clientLine.requiresManagerApproval).toBe(!!server.requiresManagerApproval);
      if (server.requiresManagerApproval) {
        expect(clientLine.managerApprovalReason).toBe('st_augustine_dethatching');
      }
    }
  });

  test('live admin estimator exposes dethatching hardening controls', () => {
    expect(adminToolViewSource).toContain('dethatchingCleanupLevel');
    // The live form invalidates the generated estimate on EVERY checkbox flip;
    // an allowlist previously let pricing flags ship stale prices.
    expect(adminToolViewSource).toContain('Every CheckboxV2 key is a pricing input or pricing gate');
    expect(adminToolViewSource).not.toContain('DETHATCHING_ESTIMATE_RESET_FIELDS');
    expect(adminToolViewSource).toContain('Base price does not include bagging or debris hauling.');
    expect(adminToolViewSource).toContain('Manager approval required. Dethatching St. Augustine / Floratam can damage stolons.');
  });

  test('live admin preview counts rodent bait toward the tier ONLY through rodentBaitWaveguardFlags (codex #3591 r33 P1)', () => {
    const at = adminToolViewSource.indexOf('const qualifyingRecurringKeys = [');
    expect(at).toBeGreaterThan(0);
    const list = adminToolViewSource.slice(at, adminToolViewSource.indexOf('];', at));
    expect(list).not.toMatch(/^\s*"svcRodentBait",\s*$/m);
    expect(adminToolViewSource).toMatch(/rodentBaitWaveguardFlags,\n/);
    // The live preview reads the flags through a state mirror so the memoized
    // result re-runs once the live pricing row lands (codex #3591 r34 P1).
    expect(list).toContain('...(rodentWaveguardPosture.tierQualifier !== false ? ["svcRodentBait"] : [])');
    expect(adminToolViewSource).toContain('useState(() => rodentBaitWaveguardFlags())');
    expect(adminToolViewSource).toMatch(/applyServerRodentWaveguardPricingConfig\(waveguardRow\.data\);[\s\S]{0,200}setRodentWaveguardPosture\(rodentBaitWaveguardFlags\(\)\);/);
    expect(adminToolViewSource).toMatch(/\}, \[form, rodentWaveguardPosture\]\);/);
  });

  test('client fallback emits rodentBaitMo 0 — the plan rides INSIDE monthlyTotal as a services row (codex #3591 r33 P2)', () => {
    const clientEngineSource = fs.readFileSync(clientEstimatorPath, 'utf8');
    expect(clientEngineSource).toMatch(/rodentBaitMo: 0,\n\s*palmInjectionMo: palmMo,/);
    expect(clientEngineSource).not.toContain('rodentBaitMo: R.rodBaitMo || 0');
    // The summary/totals cards no longer depend on the scalar (or the tier
    // count) to render a rodent-only plan.
    expect((adminToolViewSource.match(/Number\(E\.recurring\.monthlyTotal\) > 0 \|\|/g) || []).length).toBe(2);
  });

  test('live admin nextEstimate clears customer, property, and draft identity', () => {
    // Runtime coverage: EstimateToolViewV2.property-lifecycle.test.jsx,
    // "clears the previous property and customer identity when starting the next estimate".
    const at = adminToolViewSource.indexOf('function nextEstimate() {');
    expect(at).toBeGreaterThan(0);
    const end = adminToolViewSource.indexOf('async function reviewAndSend()', at);
    const body = adminToolViewSource.slice(at, end);
    expect(body).toContain('customerId: ""');
    expect(body).toContain('...clearedPropertyFields()');
    const clearAt = adminToolViewSource.indexOf('function clearedPropertyFields() {');
    const clearEnd = adminToolViewSource.indexOf('\n  }\n', clearAt);
    expect(adminToolViewSource.slice(clearAt, clearEnd)).toContain('propertyId: ""');
    expect(body).toContain('setExistingCustomerMatch(null)');
    expect(body).toContain('draftIdRef.current = null');
    expect(body).toContain('setEditMode(null)');
  });

  test('live admin property lookup discards superseded address results before applying them', () => {
    // Runtime coverage: EstimateToolViewV2.property-lookup.test.jsx,
    // "discards a response that was requested for a previous address"; and
    // EstimateToolViewV2.property-lifecycle.test.jsx, "ignores a delayed
    // old-address response after the next property has already populated".
    const at = adminToolViewSource.indexOf('async function doLookup({ refresh = false, occupancy } = {}) {');
    expect(at).toBeGreaterThan(0);
    const fetchAt = adminToolViewSource.indexOf('"/api/admin/estimator/property-lookup"', at);
    expect(fetchAt).toBeGreaterThan(at);
    const applyAt = adminToolViewSource.indexOf('setEnrichedProfile(ep);', fetchAt);
    const body = adminToolViewSource.slice(at, applyAt);
    expect(body).toContain('const address = form.address.trim()');
    expect(body).toContain('const lookupSeq = ++lookupSeqRef.current');
    expect(body).toContain('lookupAbortRef.current.abort()');
    expect(body).toContain('const lookupSuperseded = () => {');
    expect(body).toContain('if (lookupSuperseded()) return;');
  });

  test('live admin calculation binds the current customer for server-authoritative plan-family pricing', () => {
    // Customer links are exercised through EstimateToolViewV2.address-match.test.jsx,
    // including "Link applies the chosen customer" and "Unlink ... drops the
    // linked customer". The calculation sends only the current linked id; the
    // server derives canonical qualifying families instead of loading a client list.
    const generateAt = adminToolViewSource.indexOf('async function doGenerate(overrides = {}) {');
    const saveAt = adminToolViewSource.indexOf('async function doSave(', generateAt);
    const generate = adminToolViewSource.slice(generateAt, saveAt);
    expect(generate).toContain('existingCustomerId: existingCustomerMatch?.id || form.customerId || null');
    expect(generate).toContain('fetch("/api/admin/estimator/calculate-estimate"');
    expect(generate).toMatch(/body:\s*JSON\.stringify\(\{\s*profile,\s*selectedServices,\s*options,\s*lead\b/);
  });
});
