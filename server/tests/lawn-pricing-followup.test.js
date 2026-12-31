const {
  calculatePropertyProfile,
  generateEstimate,
  normalizeGrassType,
  priceLawnCare,
  priceOneTimeLawn,
} = require('../services/pricing-engine');
const { LAWN_PRICING_V2 } = require('../services/pricing-engine/constants');
const { buildEnrichedProfile, needsTurfManualConfirmation } = require('../routes/property-lookup-v2');

function baseInput(overrides = {}) {
  return {
    homeSqFt: 2000,
    stories: 1,
    lotSqFt: 10000,
    propertyType: 'single_family',
    features: { shrubs: 'moderate', trees: 'moderate', complexity: 'standard' },
    services: {},
    paymentMethod: 'card',
    ...overrides,
  };
}

describe('lawn pricing production follow-up', () => {
  test('grass aliases normalize to active lawn tracks', () => {
    expect(normalizeGrassType('A')).toBe('st_augustine');
    expect(normalizeGrassType('B')).toBe('st_augustine');
    expect(normalizeGrassType('ST_AUGUSTINE')).toBe('st_augustine');
    expect(normalizeGrassType('BERMUDA')).toBe('bermuda');
    expect(normalizeGrassType('ZOYSIA')).toBe('zoysia');
    expect(normalizeGrassType('BAHIA')).toBe('bahia');

    const lawn = priceLawnCare(calculatePropertyProfile(baseInput({ measuredTurfSf: 4000 })), { track: 'B' });
    expect(lawn.grassType).toBe('St. Augustine');
    expect(lawn.grassCode).toBe('A');
  });

  test('imperviousSurfacePercent 0 remains 0 instead of falling back to 20', () => {
    const property = calculatePropertyProfile(baseInput({
      homeSqFt: 0,
      estimatedTurfSf: 0,
      imperviousSurfacePercent: 0,
      estimatedBedAreaSf: 1000,
    }));

    expect(property.turfOpenArea).toBe(10000);
    expect(property.turfSf).toBe(9000);
    expect(property.turfBasis).toBe('lotFallback');
    expect(property.turfFlags).toContain('FIELD_VERIFY_TURF_SQFT');
  });

  test('profile builder preserves corrected imperviousSurfacePercent 0 through pricing', () => {
    const profile = buildEnrichedProfile(
      {
        formattedAddress: '123 Main St',
        propertyType: 'Single Family',
        squareFootage: 0,
        lotSize: 10000,
        stories: 1,
      },
      {
        imperviousSurfacePercent: 0,
        estimatedTurfSf: 0,
        estimatedBedAreaSf: 1000,
      },
      null,
      null
    );
    const property = calculatePropertyProfile(baseInput({
      homeSqFt: profile.homeSqFt,
      lotSqFt: profile.lotSqFt,
      estimatedTurfSf: profile.estimatedTurfSf,
      estimatedBedAreaSf: profile.estimatedBedAreaSf,
      imperviousSurfacePercent: profile.imperviousSurfacePercent,
      imperviosSurfacePercent: profile.imperviosSurfacePercent,
    }));

    expect(profile.imperviousSurfacePercent).toBe(0);
    expect(profile.imperviosSurfacePercent).toBe(0);
    expect(property.turfOpenArea).toBe(10000);
    expect(property.turfSf).toBe(9000);
  });

  test('large AI-only turf requires manual confirmation for turf-priced services', () => {
    const profile = {
      lotSqFt: 46609,
      estimatedTurfSf: 28000,
      aiConfidence: 52,
      treeDensity: 'HEAVY',
      nearWater: 'POND_ON_PROPERTY',
    };

    const required = needsTurfManualConfirmation(profile, ['LAWN']);
    const pestOnly = needsTurfManualConfirmation(profile, ['PEST']);
    const pluggingNoArea = needsTurfManualConfirmation(profile, ['PLUGGING']);
    const pluggingManualArea = needsTurfManualConfirmation(profile, ['PLUGGING'], { plugArea: 1000 });
    const lawnWithPlugArea = needsTurfManualConfirmation(profile, ['LAWN', 'PLUGGING'], { plugArea: 1000 });
    const confirmed = needsTurfManualConfirmation({ ...profile, measuredTurfSf: 15000 }, ['LAWN']);

    expect(required).toMatchObject({
      field: 'measuredTurfSf',
      threshold: 20000,
      estimatedTurfSf: 28000,
    });
    expect(required.reasons).toEqual(expect.arrayContaining([
      'AI confidence 52%',
      'heavy tree canopy',
      'water adjacency',
    ]));
    expect(pestOnly).toBeNull();
    // Plugging never prices from turf (owner 2026-10-31), so it never asks to confirm it.
    expect(pluggingNoArea).toBeNull();
    expect(pluggingManualArea).toBeNull();
    expect(lawnWithPlugArea).toMatchObject({
      field: 'measuredTurfSf',
      estimatedTurfSf: 28000,
    });
    expect(confirmed).toBeNull();
  });

  test('water adjacency only qualifies the lot-ratio turf signal', () => {
    // Prod case class: county-verified lakefront lot, HIGH
    // confidence, turf well under 55% of lot — "water adjacency" alone used
    // to flag every such lot for review.
    const base = { aiConfidence: 88, treeDensity: 'LIGHT', nearWater: 'YES', estimatedTurfSf: 21000 };
    const clean = needsTurfManualConfirmation({ ...base, lotSqFt: 60000 }, ['LAWN']);
    expect(clean.reasons).toEqual([]);

    // Same lake lot, but the AI turf eats 69% of the parcel — the ratio
    // signal fires and water adjacency rides along as the likely cause.
    const inflated = needsTurfManualConfirmation({ ...base, lotSqFt: 30337 }, ['LAWN']);
    expect(inflated.reasons).toEqual(['estimated turf is 69% of lot', 'water adjacency']);
  });

  test('profile builder flags suspicious large turf estimates from obstructed imagery', () => {
    const profile = buildEnrichedProfile(
      {
        formattedAddress: '21803 Deer Pointe Crossing',
        propertyType: 'Single Family',
        squareFootage: 2932,
        lotSize: 46609,
        stories: 1,
      },
      {
        estimatedTurfSf: 28000,
        confidenceScore: 52,
        treeDensity: 'HEAVY',
        nearWater: 'POND_ON_PROPERTY',
      },
      null,
      null
    );

    expect(profile.fieldVerifyFlags).toContainEqual(expect.objectContaining({
      field: 'estimatedTurfSf',
      priority: 'HIGH',
    }));
  });

  test('pricing rejects AI turf estimates above plausible lot outdoor area', () => {
    const property = calculatePropertyProfile(baseInput({
      homeSqFt: 2576,
      stories: 1,
      lotSqFt: 14006,
      estimatedTurfSf: 12605,
      features: { shrubs: 'light', trees: 'light', complexity: 'simple' },
    }));

    expect(property.turfSf).toBeLessThan(12605);
    expect(property.turfSf).toBe(8139);
    expect(property.turfBasis).toBe('legacyHardscapeEstimate');
    expect(property.turfConfidence).toBe('LOW');
    expect(property.turfFlags).toEqual(expect.arrayContaining([
      'FIELD_VERIFY_TURF_SQFT',
      'TURF_ESTIMATE_EXCEEDS_PLAUSIBLE_MAX',
    ]));
  });

  test('lot fallback above plausible outdoor area downgrades to legacy hardscape estimate', () => {
    const property = calculatePropertyProfile(baseInput({
      homeSqFt: 2576,
      stories: 1,
      lotSqFt: 14006,
      estimatedTurfSf: 0,
      imperviousSurfacePercent: 0,
      estimatedBedAreaPercent: 10,
      features: { shrubs: 'light', trees: 'light', complexity: 'simple' },
    }));

    expect(property.turfSf).toBe(8139);
    expect(property.turfBasis).toBe('legacyHardscapeEstimate');
    expect(property.turfOpenArea).toBe(10435);
    expect(property.turfFlags).toEqual(expect.arrayContaining([
      'FIELD_VERIFY_TURF_SQFT',
      'TURF_ESTIMATE_EXCEEDS_PLAUSIBLE_MAX',
    ]));
  });

  test('estimated zero bed area with a real footprint still caps impossible lot fallback', () => {
    const property = calculatePropertyProfile(baseInput({
      homeSqFt: 2576,
      stories: 1,
      lotSqFt: 14006,
      estimatedTurfSf: 0,
      imperviousSurfacePercent: 10,
      estimatedBedAreaSf: 0,
      bedAreaSource: 'estimated',
      features: { shrubs: 'light', trees: 'light', complexity: 'simple' },
    }));

    expect(property.turfSf).toBe(8139);
    expect(property.turfBasis).toBe('legacyHardscapeEstimate');
    expect(property.turfOpenArea).toBe(10435);
    expect(property.turfFlags).toEqual(expect.arrayContaining([
      'FIELD_VERIFY_TURF_SQFT',
      'TURF_ESTIMATE_EXCEEDS_PLAUSIBLE_MAX',
    ]));
  });

  test('translated estimated zero bed area still caps when copied into bedArea', () => {
    const property = calculatePropertyProfile(baseInput({
      homeSqFt: 2576,
      stories: 1,
      lotSqFt: 14006,
      estimatedTurfSf: 0,
      imperviousSurfacePercent: 10,
      estimatedBedAreaSf: 0,
      bedArea: 0,
      bedAreaSource: 'estimated',
      features: { shrubs: 'light', trees: 'light', complexity: 'simple' },
    }));

    expect(property.turfSf).toBe(8139);
    expect(property.turfBasis).toBe('legacyHardscapeEstimate');
    expect(property.turfOpenArea).toBe(10435);
    expect(property.turfFlags).toEqual(expect.arrayContaining([
      'FIELD_VERIFY_TURF_SQFT',
      'TURF_ESTIMATE_EXCEEDS_PLAUSIBLE_MAX',
    ]));
  });

  test('positive estimated bed area preserves explicit lot fallback math', () => {
    const property = calculatePropertyProfile(baseInput({
      homeSqFt: 2000,
      stories: 1,
      lotSqFt: 10000,
      estimatedTurfSf: 0,
      imperviousSurfacePercent: 0,
      estimatedBedAreaSf: 500,
      features: { shrubs: 'light', trees: 'light', complexity: 'simple' },
    }));

    expect(property.turfSf).toBe(9500);
    expect(property.turfBasis).toBe('lotFallback');
    expect(property.turfOpenArea).toBe(10000);
    expect(property.turfFlags).toEqual(['FIELD_VERIFY_TURF_SQFT']);
  });

  test('positive estimated bed area alias preserves explicit lot fallback math', () => {
    const property = calculatePropertyProfile(baseInput({
      homeSqFt: 2000,
      stories: 1,
      lotSqFt: 10000,
      estimatedTurfSf: 0,
      imperviousSurfacePercent: 0,
      bedArea: 500,
      bedAreaSource: 'estimated',
      features: { shrubs: 'light', trees: 'light', complexity: 'simple' },
    }));

    expect(property.turfSf).toBe(9500);
    expect(property.turfBasis).toBe('lotFallback');
    expect(property.turfOpenArea).toBe(10000);
    expect(property.turfFlags).toEqual(['FIELD_VERIFY_TURF_SQFT']);
  });

  test('minor AI turf overages cap to plausible max instead of legacy fallback', () => {
    const property = calculatePropertyProfile(baseInput({
      homeSqFt: 2000,
      stories: 1,
      lotSqFt: 10000,
      estimatedTurfSf: 7200,
    }));

    expect(property.turfSf).toBe(7125);
    expect(property.turfBasis).toBe('plausibleMaxTurfCap');
    expect(property.turfConfidence).toBe('MEDIUM');
    expect(property.turfFlags).toEqual(expect.arrayContaining([
      'FIELD_VERIFY_TURF_SQFT',
      'TURF_ESTIMATE_EXCEEDS_PLAUSIBLE_MAX',
    ]));
  });

  test('top-level pool cage and landscape flags reduce inferred turf area', () => {
    const plain = calculatePropertyProfile(baseInput({
      homeSqFt: 2576,
      stories: 1,
      lotSqFt: 14006,
      features: { shrubs: 'light', trees: 'light', complexity: 'simple' },
    }));
    const withTopLevelFlags = calculatePropertyProfile(baseInput({
      homeSqFt: 2576,
      stories: 1,
      lotSqFt: 14006,
      pool: 'YES',
      poolCage: 'YES',
      hasLargeDriveway: true,
      shrubDensity: 'HEAVY',
      treeDensity: 'HEAVY',
      landscapeComplexity: 'COMPLEX',
      features: {},
    }));

    expect(withTopLevelFlags.features.pool).toBe(true);
    expect(withTopLevelFlags.features.poolCage).toBe(true);
    // largeDriveway is retired estimator-wide (2026-07-30): the top-level flag
    // is ignored and stripped from the normalized profile.
    expect(withTopLevelFlags.features.largeDriveway).toBeUndefined();
    expect(withTopLevelFlags.features.shrubs).toBe('heavy');
    expect(withTopLevelFlags.features.trees).toBe('heavy');
    expect(withTopLevelFlags.features.complexity).toBe('complex');
    expect(withTopLevelFlags.hardscape).toBe(plain.hardscape + 600);
    expect(withTopLevelFlags.turfSf).toBeLessThan(plain.turfSf);
  });

  test('top-level feature selections override nested false defaults', () => {
    const property = calculatePropertyProfile(baseInput({
      poolCage: 'YES',
      hasLargeDriveway: true,
      nearWater: 'ADJACENT',
      attachedGarage: true,
      features: {
        pool: false,
        poolCage: false,
        largeDriveway: false,
        nearWater: false,
        attachedGarage: false,
      },
    }));

    expect(property.features.pool).toBe(true);
    expect(property.features.poolCage).toBe(true);
    // Retired estimator-wide (2026-07-30) — stripped even when a nested value
    // was supplied.
    expect(property.features.largeDriveway).toBeUndefined();
    expect(property.features.nearWater).toBe(true);
    expect(property.features.attachedGarage).toBe(true);
  });

  test('zero plausible turf max still rejects positive AI turf estimates', () => {
    const property = calculatePropertyProfile(baseInput({
      homeSqFt: 9000,
      stories: 1,
      lotSqFt: 9500,
      estimatedTurfSf: 5000,
    }));

    expect(property.turfSf).toBe(0);
    expect(property.turfBasis).toBe('legacyHardscapeEstimate');
    expect(property.turfFlags).toEqual(expect.arrayContaining([
      'FIELD_VERIFY_TURF_SQFT',
      'TURF_ESTIMATE_EXCEEDS_PLAUSIBLE_MAX',
    ]));
  });

  test('graduated water proximity feature values remain water-adjacent', () => {
    const property = calculatePropertyProfile(baseInput({
      features: { nearWater: 'ADJACENT' },
    }));

    expect(property.features.nearWater).toBe(true);
    expect(property.nearWater).toBe('CLOSE');
  });

  test('correct imperviousSurfacePercent overrides legacy typo and legacy typo still works', () => {
    const currentWins = calculatePropertyProfile(baseInput({
      homeSqFt: 0,
      imperviousSurfacePercent: 25,
      imperviosSurfacePercent: 50,
      estimatedBedAreaSf: 500,
    }));
    const legacyOnly = calculatePropertyProfile(baseInput({
      homeSqFt: 0,
      imperviosSurfacePercent: 50,
      estimatedBedAreaSf: 500,
    }));

    expect(currentWins.turfOpenArea).toBe(7500);
    expect(currentWins.turfSf).toBe(7000);
    expect(legacyOnly.turfOpenArea).toBe(5000);
    expect(legacyOnly.turfSf).toBe(4500);
  });

  test('blank corrected impervious value does not override valid legacy typo', () => {
    const property = calculatePropertyProfile(baseInput({
      homeSqFt: 0,
      imperviousSurfacePercent: '',
      imperviosSurfacePercent: 50,
      estimatedBedAreaSf: 0,
    }));

    expect(property.turfOpenArea).toBe(5000);
    expect(property.turfSf).toBe(5000);
  });

  test('lot fallback preserves explicit zero bed area', () => {
    const property = calculatePropertyProfile(baseInput({
      homeSqFt: 0,
      imperviousSurfacePercent: 0,
      estimatedBedAreaSf: 0,
    }));

    expect(property.turfOpenArea).toBe(10000);
    expect(property.turfSf).toBe(10000);
    expect(property.bedArea).toBe(0);
  });

  test('blank lot-derived turf fields fall back to legacy hardscape estimate', () => {
    const property = calculatePropertyProfile(baseInput({
      homeSqFt: 9000,
      lotSqFt: 9500,
      estimatedTurfSf: '',
      imperviousSurfacePercent: '',
      imperviosSurfacePercent: null,
      estimatedBedAreaSf: '',
      estimatedBedAreaPercent: null,
    }));

    expect(property.turfBasis).toBe('legacyHardscapeEstimate');
    expect(property.turfSf).toBe(0);
  });

  test('manual legacy bedArea takes precedence over estimated bed area in turf fallback', () => {
    const property = calculatePropertyProfile(baseInput({
      homeSqFt: 0,
      estimatedTurfSf: 0,
      imperviousSurfacePercent: 20,
      bedArea: 1000,
      estimatedBedAreaSf: 4000,
    }));

    expect(property.bedArea).toBe(1000);
    expect(property.turfOpenArea).toBe(8000);
    expect(property.turfSf).toBe(7000);
  });

  test('legacy bedArea alone still uses legacy hardscape turf estimate', () => {
    const property = calculatePropertyProfile(baseInput({
      homeSqFt: 2000,
      lotSqFt: 10000,
      bedArea: 1000,
    }));

    expect(property.turfBasis).toBe('legacyHardscapeEstimate');
    expect(property.turfOpenArea).toBeUndefined();
    expect(property.turfSf).toBeLessThan(6000);
  });

  test('explicit zero measured turf overrides estimated turf', () => {
    const property = calculatePropertyProfile(baseInput({
      measuredTurfSf: 0,
      estimatedTurfSf: 5000,
    }));

    expect(property.turfSf).toBe(0);
    expect(property.lawnSqFt).toBe(0);
    expect(property.turfEstimated).toBe(false);
    expect(property.turfBasis).toBe('measuredTurfSf');
  });

  test('profile builder does not convert missing bed estimate into verified zero', () => {
    const profile = buildEnrichedProfile(
      {
        formattedAddress: '123 Main St',
        propertyType: 'Single Family',
        squareFootage: 0,
        lotSize: 10000,
        stories: 1,
      },
      {
        imperviousSurfacePercent: 20,
        estimatedTurfSf: 0,
      },
      null,
      null
    );
    const property = calculatePropertyProfile(baseInput({
      homeSqFt: profile.homeSqFt,
      lotSqFt: profile.lotSqFt,
      estimatedTurfSf: profile.estimatedTurfSf,
      estimatedBedAreaSf: profile.estimatedBedAreaSf,
      imperviousSurfacePercent: profile.imperviousSurfacePercent,
      imperviosSurfacePercent: profile.imperviosSurfacePercent,
    }));

    expect(profile.estimatedBedAreaSf).toBeUndefined();
    expect(property.turfOpenArea).toBe(8000);
    expect(property.turfSf).toBe(6800);
  });

  test('profile builder leaves missing impervious fields undefined', () => {
    const profile = buildEnrichedProfile(
      {
        formattedAddress: '123 Main St',
        propertyType: 'Single Family',
        squareFootage: 2000,
        lotSize: 10000,
        stories: 1,
      },
      {
        estimatedTurfSf: 0,
      },
      null,
      null
    );
    const property = calculatePropertyProfile(baseInput({
      homeSqFt: profile.homeSqFt,
      lotSqFt: profile.lotSqFt,
      estimatedTurfSf: profile.estimatedTurfSf,
      imperviousSurfacePercent: profile.imperviousSurfacePercent,
      imperviosSurfacePercent: profile.imperviosSurfacePercent,
    }));

    expect(profile.imperviousSurfacePercent).toBeUndefined();
    expect(profile.imperviosSurfacePercent).toBeUndefined();
    // The county turf prior does NOT fire here — this record has no parsed
    // extra-features roll (imperviousKnown=false), and the prior requires
    // county-COMPLETE facts. Pricing keeps the legacy fallback path.
    expect(profile.countyTurfPriorSf).toBeNull();
    expect(property.turfBasis).toBe('legacyHardscapeEstimate');
  });

  test('profile builder copies legacy impervious value into corrected field', () => {
    const profile = buildEnrichedProfile(
      {
        formattedAddress: '123 Main St',
        propertyType: 'Single Family',
        squareFootage: 0,
        lotSize: 10000,
        stories: 1,
      },
      {
        imperviosSurfacePercent: 25,
        estimatedTurfSf: 0,
        estimatedBedAreaSf: 0,
      },
      null,
      null
    );

    expect(profile.imperviousSurfacePercent).toBe(25);
    expect(profile.imperviosSurfacePercent).toBe(25);
  });

  test('profile builder ignores blank corrected impervious when legacy typo is valid', () => {
    const profile = buildEnrichedProfile(
      {
        formattedAddress: '123 Main St',
        propertyType: 'Single Family',
        squareFootage: 0,
        lotSize: 10000,
        stories: 1,
      },
      {
        imperviousSurfacePercent: '',
        imperviosSurfacePercent: 35,
        estimatedTurfSf: 0,
        estimatedBedAreaSf: 0,
      },
      null,
      null
    );
    const property = calculatePropertyProfile(baseInput({
      homeSqFt: profile.homeSqFt,
      lotSqFt: profile.lotSqFt,
      estimatedTurfSf: profile.estimatedTurfSf,
      estimatedBedAreaSf: profile.estimatedBedAreaSf,
      imperviousSurfacePercent: profile.imperviousSurfacePercent,
      imperviosSurfacePercent: profile.imperviosSurfacePercent,
    }));

    expect(profile.imperviousSurfacePercent).toBe(35);
    expect(profile.imperviosSurfacePercent).toBe(35);
    expect(property.turfOpenArea).toBe(6500);
    expect(property.turfSf).toBe(6500);
  });

  test('one-time lawn market baseline is consistent with and without recurring LAWN when cost floor is enabled', () => {
    const common = baseInput({
      measuredTurfSf: 6000,
      recurringCustomer: false,
      useLawnCostFloor: true,
      lawnMaterialCostPerK: 250,
      services: {
        oneTimeLawn: { treatmentType: 'weed', lawnFreq: 6 },
      },
    });
    const withoutRecurring = generateEstimate(common);
    const withRecurring = generateEstimate({
      ...common,
      services: {
        lawn: { track: 'st_augustine', lawnFreq: 6, useLawnCostFloor: true, lawnMaterialCostPerK: 250 },
        oneTimeLawn: { treatmentType: 'weed', lawnFreq: 6 },
      },
    });

    const otWithout = withoutRecurring.lineItems.find(i => i.service === 'one_time_lawn');
    const otWith = withRecurring.lineItems.find(i => i.service === 'one_time_lawn');
    expect(otWith.price).toBe(otWithout.price);
    expect(otWith.baselinePricingSource).toBe('MARKET_TABLE');
  });

  test('one-time lawn still scales by turf size and fungicide remains higher than fertilization', () => {
    const small = priceOneTimeLawn(calculatePropertyProfile(baseInput({ measuredTurfSf: 3000 })), {
      treatmentType: 'fert',
      isRecurringCustomer: false,
    });
    const large = priceOneTimeLawn(calculatePropertyProfile(baseInput({ measuredTurfSf: 15000 })), {
      treatmentType: 'fert',
      isRecurringCustomer: false,
    });
    const fert = priceOneTimeLawn(calculatePropertyProfile(baseInput({ measuredTurfSf: 5000 })), {
      treatmentType: 'fert',
      isRecurringCustomer: false,
    });
    const fungicide = priceOneTimeLawn(calculatePropertyProfile(baseInput({ measuredTurfSf: 5000 })), {
      treatmentType: 'fungicide',
      isRecurringCustomer: false,
    });

    expect(large.price).toBeGreaterThan(small.price);
    expect(fungicide.price).toBeGreaterThan(fert.price);
  });

  test('explicit zero turf stays zero instead of falling back to default lawn size', () => {
    const property = calculatePropertyProfile(baseInput({
      homeSqFt: 0,
      estimatedTurfSf: 0,
      imperviousSurfacePercent: 100,
      estimatedBedAreaSf: 0,
    }));
    const lawn = priceLawnCare(property, { track: 'st_augustine', lawnFreq: 9 });

    expect(property.turfSf).toBe(0);
    expect(lawn.turfSf).toBe(0);
    expect(lawn.lawnSqFt).toBe(0);
  });

  test('zero legacy hardscape turf estimate is preserved instead of replaced by lot fallback', () => {
    const property = calculatePropertyProfile(baseInput({
      homeSqFt: 9000,
      lotSqFt: 9500,
    }));
    const lawn = priceLawnCare(property, { track: 'st_augustine', lawnFreq: 9 });

    expect(property.turfBasis).toBe('legacyHardscapeEstimate');
    expect(property.turfSf).toBe(0);
    expect(lawn.turfSf).toBe(0);
  });

  test('cost floor callback reserve recognizes property lookup risk enums', () => {
    const property = calculatePropertyProfile(baseInput({ measuredTurfSf: 4000 }));
    const safe = priceLawnCare(
      { ...property, maintenanceCondition: 'AVERAGE', overallPestPressure: 'MODERATE' },
      { track: 'st_augustine', lawnFreq: 9, useLawnCostFloor: true }
    );
    const risky = priceLawnCare(
      { ...property, maintenanceCondition: 'DEFERRED', overallPestPressure: 'VERY_HIGH' },
      { track: 'st_augustine', lawnFreq: 9, useLawnCostFloor: true }
    );

    expect(risky.selected.costFloorAnnual).toBeGreaterThan(safe.selected.costFloorAnnual);
  });

  test('large lawn custom quote warning is visible at top level', () => {
    const estimate = generateEstimate(baseInput({
      measuredTurfSf: 25000,
      services: { lawn: { track: 'st_augustine', lawnFreq: 9 } },
    }));
    const lawn = estimate.lineItems.find(i => i.service === 'lawn_care');

    expect(lawn.customQuoteFlag).toBe(true);
    // Owner 2026-07-17 ("forget all pricing floors"): the 35% cost floor is
    // default-OFF, so a 25,000 sqft lawn prices off the extrapolated market
    // table instead of riding the margin floor above it.
    expect(lawn.pricingBasis).toBe('EXTRAPOLATED_ABOVE_TABLE_MAX');
    expect(lawn.selected.pricingBasis).toBe('EXTRAPOLATED_ABOVE_TABLE_MAX');
    expect(lawn.selected.costFloorApplied).toBe(false);
    expect(lawn.selected.marketSource).toBe('EXTRAPOLATED_TABLE');
    expect(estimate.notes).toContainEqual({
      type: 'LAWN_CUSTOM_QUOTE',
      text: 'Turf area exceeds 20,000 sq ft. Pricing was extrapolated and requires field verification/custom quote.',
      priority: 'HIGH',
    });
  });

  test('large one-time lawn only quote carries custom quote warning and extrapolated baseline source', () => {
    const estimate = generateEstimate(baseInput({
      measuredTurfSf: 25000,
      services: { oneTimeLawn: { treatmentType: 'weed', lawnFreq: 9 } },
    }));
    const otLawn = estimate.lineItems.find(i => i.service === 'one_time_lawn');

    expect(otLawn.customQuoteFlag).toBe(true);
    expect(otLawn.baselinePricingBasis).toBe('EXTRAPOLATED_ABOVE_TABLE_MAX');
    expect(otLawn.baselinePricingSource).toBe('EXTRAPOLATED_TABLE');
    expect(estimate.notes).toContainEqual({
      type: 'LAWN_CUSTOM_QUOTE',
      text: 'Turf area exceeds 20,000 sq ft. Pricing was extrapolated and requires field verification/custom quote.',
      priority: 'HIGH',
    });
  });

  test('turf field verification only surfaces when turf-priced services are selected', () => {
    const pestOnly = generateEstimate(baseInput({
      estimatedTurfSf: 0,
      services: { pest: { frequency: 'quarterly' } },
    }));
    const lawn = generateEstimate(baseInput({
      estimatedTurfSf: 0,
      services: { lawn: { track: 'st_augustine', lawnFreq: 9 } },
    }));

    expect(pestOnly.property.turfFlags).toContain('FIELD_VERIFY_TURF_SQFT');
    expect(pestOnly.fieldVerify).not.toContain('FIELD_VERIFY_TURF_SQFT');
    expect(lawn.fieldVerify).toContain('FIELD_VERIFY_TURF_SQFT');
  });

  test('cost-floor pricing source is explicit per tier and selected tier', () => {
    // 8,000 sqft keeps the MARKET_TABLE vs COST_FLOOR source plumbing
    // visible. The floor is re-armed explicitly here (useLawnCostFloor
    // defaults false since the 2026-07-17 owner ruling) because this test
    // pins the provenance labels the floor path emits when selected.
    const property = calculatePropertyProfile(baseInput({ measuredTurfSf: 8000 }));
    const market = priceLawnCare(property, { track: 'st_augustine', lawnFreq: 9, useLawnCostFloor: false });
    const floor = priceLawnCare(property, {
      track: 'st_augustine',
      lawnFreq: 9,
      useLawnCostFloor: true,
      lawnMaterialCostPerK: 250,
    });

    expect(market.selected.pricingSource).toBe('MARKET_TABLE');
    expect(floor.selected.costFloorApplied).toBe(true);
    expect(floor.selected.pricingSource).toBe('COST_FLOOR');
    expect(floor.pricingSource).toBe('COST_FLOOR');
  });

  test('default tiers expose 9/12 application options (4x retired 2026-07-09, 6x retired 2026-09-24)', () => {
    const property = calculatePropertyProfile(baseInput({ measuredTurfSf: 4500 }));
    const lawn = priceLawnCare(property, { track: 'st_augustine', lawnFreq: 9 });

    expect(lawn.tiers).toHaveLength(2);
    expect(lawn.tiers.map(t => t.tier)).toEqual(['enhanced', 'premium']);
    expect(lawn.tiers.every(t => t.label)).toBe(true);
    expect(lawn.tiers[0].label).toBe('9x applications/yr');
    expect(lawn.tiers[1].label).toBe('12x applications/yr');
  });

  test('includeHiddenTiers still exposes the hidden 6x anchor (basic/4x is fully retired 2026-08-04; standard/6x is hidden, not removed, 2026-09-24)', () => {
    const property = calculatePropertyProfile(baseInput({ measuredTurfSf: 4500 }));
    const lawn = priceLawnCare(property, {
      track: 'st_augustine', lawnFreq: 9, includeHiddenTiers: true,
    });

    expect(lawn.tiers).toHaveLength(3);
    expect(lawn.tiers.map(t => t.tier)).toEqual(['standard', 'enhanced', 'premium']);
    expect(lawn.tiers.map(t => t.label)).toEqual(['6x applications/yr', '9x applications/yr', '12x applications/yr']);
  });

  test('small lawn prices off the market table — the $50 program minimum is disarmed (owner 2026-07-17)', () => {
    const property = calculatePropertyProfile(baseInput({
      homeSqFt: 2720,
      lotSqFt: 7200,
      measuredTurfSf: 2870,
      features: { complexity: 'simple' },
    }));
    const lawn = priceLawnCare(property, { track: 'st_augustine', lawnFreq: 9 });

    // Owner 2026-07-17 ("forget all pricing floors"): programMinimumMonthly is
    // 0, so the market cell is the sold price as-is. Under the 2026-08-04
    // 500-sqft re-grid, 2,870 sqft interpolates the sub-3,000 taper
    // (2,500-row $42 -> 3,000-row $44): $43/mo = $516/yr = $57.33/app.
    expect(lawn.selected.perApp).toBe(57.33);
    expect(lawn.selected.annual).toBe(516);
    expect(lawn.selected.pricingSource).toBe('MARKET_TABLE');
    expect(lawn.selected.programMinimumApplied).toBe(false);
    expect(lawn.selected.costFloorApplied).toBe(false);
    // Cost-floor MATH still runs for reporting and sits below market here.
    expect(lawn.selected.costFloorAnnual).toBeLessThan(lawn.selected.marketAnnual);
    expect(lawn.margin).toBeCloseTo(0.433, 3); // the reported cost: about 21 minutes on site + 12 drive, on the $516 market price
  });

  test('reviewed 2,870 sqft estimate stays at 9 applications and Silver-discounted market price', () => {
    const estimate = generateEstimate(baseInput({
      homeSqFt: 2720,
      lotSqFt: 7200,
      measuredTurfSf: 2870,
      features: { complexity: 'simple' },
      services: {
        pest: { frequency: 'quarterly' },
        lawn: { track: 'st_augustine', lawnFreq: 9 },
      },
    }));
    const lawn = estimate.lineItems.find(i => i.service === 'lawn_care');

    expect(estimate.waveGuard).toMatchObject({
      tier: 'silver',
      qualifyingCount: 2,
    });
    expect(lawn.frequency).toBe(9);
    // Owner 2026-07-17 ("forget all pricing floors") + 2026-08-04 re-grid:
    // 2,870 sqft prices off the sub-3,000 taper at $516/yr ($57.33/app). Silver
    // 10% would collect $51.60/app, so the $55/application minimum after
    // discounts clamps the DISCOUNTED price at $495/yr = $41.25/mo. Since
    // 2026-11-28 (honest display) the crossed-out list stays the real $516
    // ($57.33/app); it is no longer inflated to $550 ($61.11/app).
    expect(lawn.perApp).toBe(57.33);
    expect(lawn.annual).toBe(516);
    expect(lawn.annualAfterDiscount).toBe(495);
    expect(lawn.monthlyAfterDiscount).toBe(41.25);
    expect(lawn.minimumAfterDiscountApplied).toBe(true);
    expect(lawn.minimumAfterDiscountPerVisit).toBe(55);
    expect(lawn.discountCapped).toBe(true);
    expect(lawn.pricingSource).toBe('MARKET_TABLE');
    expect(lawn.programMinimumApplied).toBe(false);
    expect(lawn.costFloorApplied).toBe(false);
  });

  test('cost floor (re-armed) uses annual material budgets by grass type (not $8/K fallback)', () => {
    // Owner 2026-07-17 ("forget all pricing floors"): useLawnCostFloor now
    // defaults FALSE, so floor selection never happens on a real quote. This
    // test re-arms it explicitly on a complex/heavy-shrub/fenced lawn so the
    // V13 cost floor sits above the market table and pins distinct per-grass
    // floor dollars.
    const property = calculatePropertyProfile(baseInput({
      measuredTurfSf: 4492,
      features: { shrubs: 'heavy', trees: 'moderate', complexity: 'complex', hasPrivacyFence: true },
    }));

    const stAug = priceLawnCare(property, { track: 'st_augustine', lawnFreq: 9, useLawnCostFloor: true });
    const bermuda = priceLawnCare(property, { track: 'bermuda', lawnFreq: 9, useLawnCostFloor: true });
    const zoysia = priceLawnCare(property, { track: 'zoysia', lawnFreq: 9, useLawnCostFloor: true });

    expect(stAug.selected.perApp).toBe(72);
    expect(stAug.selected.costFloorApplied).toBe(true);
    expect(bermuda.selected.perApp).toBe(73);
    expect(bermuda.selected.costFloorApplied).toBe(true);
    expect(zoysia.selected.perApp).toBe(78);
    expect(zoysia.selected.costFloorApplied).toBe(true);

    // Per-grass-type V13 budgets, not a flat $/K: three distinct floor dollars.
    expect(stAug.selected.costFloorAnnual).toBeCloseTo(642.68, 2);
    expect(bermuda.selected.costFloorAnnual).toBeCloseTo(650.36, 2);
    expect(zoysia.selected.costFloorAnnual).toBeCloseTo(696.43, 2);
  });

  test('dense route St. Augustine enhanced sells the market price with V13 reporting floor', () => {
    const property = calculatePropertyProfile(baseInput({ measuredTurfSf: 4250 }));
    const lawn = priceLawnCare(property, { track: 'st_augustine', lawnFreq: 9 });

    // Owner 2026-07-17 ("forget all pricing floors"): the $576/yr market
    // cell IS the customer price ($64/app, $48/mo). Under Lawn V13 9x
    // ($20.35/1k/yr whole-lawn + $0.75/1k/visit spot reserve -> $122 at 4.5k),
    // the floor (~$506.54 minimum-collected) sits cleanly below the $576
    // market price. The reported cost is its own figure (about 26 minutes on site,
    // 12 drive, $84.99 of products): $333.74, a 42.1% margin.
    expect(lawn.selected.perApp).toBe(64);
    expect(lawn.annual).toBe(576);
    expect(lawn.monthly).toBe(48);
    expect(lawn.selected.costFloorApplied).toBe(false);
    expect(lawn.costs.total).toBe(333.74);
    expect(lawn.minimumCollectedAnnualPrice).toBeGreaterThanOrEqual(506);
    expect(lawn.minimumCollectedAnnualPrice).toBeLessThan(507);
    expect(lawn.margin).toBeCloseTo(0.421, 3);
    expect(lawn.pricingBasis).toBe('TABLE_INTERPOLATION');
    expect(lawn.pricingSource).toBe('MARKET_TABLE');
    expect(lawn.selected.marketAnnual).toBe(576);
  });

  test('Lawn V2 receives WaveGuard percent discounts', () => {
    const estimate = generateEstimate(baseInput({
      measuredTurfSf: 4250,
      services: {
        pest: { frequency: 'quarterly' },
        lawn: { track: 'st_augustine', lawnFreq: 9 },
      },
    }));
    const lawn = estimate.lineItems.find(i => i.service === 'lawn_care');

    expect(estimate.waveGuard).toMatchObject({
      tier: 'silver',
      qualifyingCount: 2,
      activeServices: ['pest_control', 'lawn_care'],
    });
    expect(lawn.annual).toBe(576);
    // Owner 2026-07-17 ("forget all pricing floors"): the program minimum is
    // disarmed, so Silver 10% applies IN FULL — $576 × 0.90 = $518.40/yr =
    // $43.20/mo. The guard/cap fields are never set anymore.
    expect(lawn.annualAfterDiscount).toBe(518.4);
    expect(lawn.monthlyAfterDiscount).toBe(43.2);
    expect(lawn.programMinimumGuardApplied).toBeUndefined();
    expect(lawn.discountCapped).toBeUndefined();
    expect(lawn.requestedDiscountPct).toBeUndefined();
    expect(lawn.actualDiscountPct).toBeUndefined();
    expect(lawn.discount).toMatchObject({
      discountable: true,
      requestedDiscountPercent: 0.10,
      appliedDiscountPercent: 0.10,
      effectiveDiscount: 0.10,
    });
  });

  test('re-armed: WaveGuard cannot discount lawn below its 35% collected-margin floor', () => {
    const estimate = generateEstimate(baseInput({
      measuredTurfSf: 5012,
      features: { shrubs: 'heavy', trees: 'moderate', complexity: 'complex', hasPrivacyFence: true },
      useLawnCostFloor: true,
      services: {
        pest: { frequency: 'quarterly' },
        lawn: { track: 'st_augustine', lawnFreq: 9 },
      },
    }));
    const lawn = estimate.lineItems.find(i => i.service === 'lawn_care');

    expect(lawn.minimumCollectedAnnualPrice).toBeGreaterThan(600);
    expect(lawn.annualAfterDiscount).toBeCloseTo(lawn.minimumCollectedAnnualPrice, 2);
    expect(lawn.marginFloorGuardApplied).toBe(true);
    expect(lawn.discountCapped).toBe(true);
    const collectedMargin = (lawn.annualAfterDiscount - lawn.costs.total)
      / lawn.annualAfterDiscount;
    expect(collectedMargin).toBeGreaterThanOrEqual(0.35 - 0.0001);
    // An at-floor cap is NOT a breach — the report signal stays quiet.
    expect(lawn.belowMarginFloor).toBe(false);
    expect(estimate.marginWarnings.find((w) => w.type === 'waveguard_discount_below_margin_floor'))
      .toBeUndefined();
  });

  test('a WaveGuard-discounted lawn line below 35% surfaces the report-only signal while disarmed', () => {
    // Same complex bundle, floors disarmed: Silver discounts the 5,012 sqft lawn
    // line below its collected-margin floor. Nothing caps it — but the
    // estimator gets the same belowMarginFloor / finalMargin signals pest
    // and tree/shrub emit, plus a Pricing Review Note via marginWarnings
    // (codex P2, round 7 on #2827).
    const estimate = generateEstimate(baseInput({
      measuredTurfSf: 5012,
      features: { shrubs: 'heavy', trees: 'moderate', complexity: 'complex', hasPrivacyFence: true },
      services: {
        pest: { frequency: 'quarterly' },
        lawn: { track: 'st_augustine', lawnFreq: 9 },
      },
    }));
    const lawn = estimate.lineItems.find(i => i.service === 'lawn_care');

    expect(lawn.marginFloorGuardApplied).toBeUndefined();
    expect(lawn.discountCapped).toBeFalsy();
    const collectedMargin = (lawn.annualAfterDiscount - lawn.costs.total)
      / lawn.annualAfterDiscount;
    expect(collectedMargin).toBeLessThan(0.35);
    expect(lawn.belowMarginFloor).toBe(true);
    expect(lawn.finalMargin).toBeCloseTo(Math.round(collectedMargin * 1000) / 1000, 3);
    const warning = estimate.marginWarnings.find((w) => (
      w.service === 'lawn_care' && w.type === 'waveguard_discount_below_margin_floor'
    ));
    expect(warning).toBeTruthy();
    expect(warning.message).toContain('price stands as discounted');
  });

  test('manual recurring discounts include WaveGuard-discounted Lawn V2 pricing', () => {
    const estimate = generateEstimate(baseInput({
      measuredTurfSf: 4250,
      services: {
        pest: { frequency: 'quarterly' },
        lawn: { track: 'st_augustine', lawnFreq: 9 },
      },
      manualDiscount: { type: 'PERCENT', value: 10 },
      lawnMinimumPerVisitAfterDiscount: 0, // this test pins discount math, not the $55 minimum
    }));
    const lawn = estimate.lineItems.find(i => i.service === 'lawn_care');

    // Owner 2026-07-17 ("forget all pricing floors"): lawn takes the full
    // Silver 10% ($576 → $518.40), so the manual-discount base is pest
    // 403.20 + lawn 518.40 = 921.60 (pest base 112, owner ruling 2026-08-03).
    expect(lawn.annualAfterDiscount).toBe(518.4);
    expect(estimate.summary.manualDiscount.discountableBase).toBeCloseTo(921.6, 2);
    // With no floor to protect, the 10% manual discount (92.16) applies in
    // full, uncapped — no lawn_program_minimum cap exists anymore.
    expect(estimate.summary.manualDiscount.amount).toBe(92.16);
    expect(estimate.summary.manualDiscount.capped).toBe(false);
    expect(estimate.summary.manualDiscount.capReason).toBeNull();
    expect(estimate.summary.manualDiscount.eligibleServices).toContain('lawn_care_enhanced');
    expect(estimate.summary.manualDiscount.excludedServices).not.toContain('lawn_care_enhanced');
  });

  // Re-armed variants of the #2795 margin-guard suite (useLawnCostFloor
  // arms cost-floor selection AND the post-discount margin-floor caps —
  // disarmed by default since the 2026-07-17 owner ruling; the machinery is
  // kept and these pins prove a re-arm restores the full #2795 behavior).
  test('re-armed: manual lawn discounts are capped at the collected-margin floor before persistence', () => {
    const estimate = generateEstimate(baseInput({
      measuredTurfSf: 5012,
      features: { shrubs: 'heavy', trees: 'moderate', complexity: 'complex', hasPrivacyFence: true },
      useLawnCostFloor: true,
      services: { lawn: { track: 'st_augustine', lawnFreq: 9 } },
      manualDiscount: { type: 'PERCENT', value: 50 },
    }));
    const lawn = estimate.lineItems.find(i => i.service === 'lawn_care');

    expect(lawn.minimumCollectedAnnualPrice).toBeGreaterThan(600);
    expect(estimate.summary.recurringAnnualAfterDiscount)
      .toBeGreaterThanOrEqual(lawn.minimumCollectedAnnualPrice - 0.01);
    expect(estimate.summary.manualDiscount).toEqual(expect.objectContaining({
      capped: true,
      capReason: 'lawn_margin_floor',
    }));
    expect(estimate.marginWarnings.find((warning) => (
      warning.service === 'lawn_care' && warning.type === 'manual_discount_below_margin_floor'
    ))).toBeUndefined();
  });

  test('re-armed: manual discount audit allocates non-lawn-first — floored lawn keeps its price, pest absorbs the cut', () => {
    // Complex 5,012 sqft: lawn is WaveGuard-capped at its margin floor (zero
    // headroom); pest holds its Silver-discounted annual. A 30% manual discount
    // fits entirely inside the non-lawn headroom, so the aggregate guard lets
    // it through uncapped — the per-line audit must attribute ALL of it to
    // pest, not proportionally smear it across the protected lawn.
    const estimate = generateEstimate(baseInput({
      measuredTurfSf: 5012,
      features: { shrubs: 'heavy', trees: 'moderate', complexity: 'complex', hasPrivacyFence: true },
      services: {
        pest: { frequency: 'quarterly' },
        lawn: { track: 'st_augustine', lawnFreq: 9 },
      },
      useLawnCostFloor: true,
      lawnMinimumPerVisitAfterDiscount: 0, // this test pins the cost-floor audit, not the $55 minimum
      manualDiscount: { type: 'PERCENT', value: 30, source: 'test', eligibilityConfirmed: true },
    }));
    const lawn = estimate.lineItems.find(i => i.service === 'lawn_care');
    const pest = estimate.lineItems.find(i => i.service === 'pest_control');

    expect(lawn.annualAfterDiscount).toBeCloseTo(lawn.minimumCollectedAnnualPrice, 2);
    expect(estimate.summary.manualDiscount.capped).toBe(false);
    // Lawn's audited final never dips below its floor — its price never moved.
    expect(lawn.manualFinalAnnual).toBeCloseTo(lawn.minimumCollectedAnnualPrice, 2);
    expect(lawn.manualMarginWarning).toBeUndefined();
    expect(estimate.marginWarnings.find((warning) => warning.service === 'lawn_care'))
      .toBeUndefined();
    // Pest absorbs the FULL pooled cut (421.20 − 315.61 = 105.59) and the
    // margin warning reports that share truthfully — a proportional split
    // (≈$126 share) would have hidden the below-floor pest margin entirely.
    expect(pest.manualFinalAnnual).toBeCloseTo(pest.annualAfterDiscount - estimate.summary.manualDiscount.amount, 2);
    expect(pest.manualMarginWarning).toBe(true);
    expect(pest.manualFinalMargin).toBeLessThan(0.35);
    const warning = estimate.marginWarnings.find((w) => (
      w.service === 'pest_control' && w.type === 'manual_discount_below_margin_floor'
    ));
    expect(warning).toBeTruthy();
    expect(warning.manualDiscountShare).toBeCloseTo(estimate.summary.manualDiscount.amount, 2);
  });

  test('re-armed: a manual discount inside non-lawn headroom leaves the lawn at its floor and raises no pest warning', () => {
    const estimate = generateEstimate(baseInput({
      measuredTurfSf: 5012,
      services: {
        pest: { frequency: 'quarterly' },
        lawn: { track: 'st_augustine', lawnFreq: 9 },
      },
      useLawnCostFloor: true,
      manualDiscount: { type: 'PERCENT', value: 10, source: 'test', eligibilityConfirmed: true },
    }));
    const lawn = estimate.lineItems.find(i => i.service === 'lawn_care');
    const pest = estimate.lineItems.find(i => i.service === 'pest_control');

    expect(estimate.summary.manualDiscount.capped).toBe(false);
    expect(lawn.manualFinalAnnual).toBeGreaterThanOrEqual(lawn.minimumCollectedAnnualPrice - 0.01);
    expect(pest.manualFinalAnnual).toBeCloseTo(pest.annualAfterDiscount - estimate.summary.manualDiscount.amount, 2);
    // Pest still clears the 35% margin floor under full absorption.
    expect(pest.manualFinalMargin).toBeGreaterThanOrEqual(0.35);
    // The lawn line may warn: its reported cost (owner minutes) is not the cost the armed floor is built on.
    expect(estimate.marginWarnings.find((w) => w.type === 'manual_discount_below_margin_floor' && w.service !== 'lawn_care'))
      .toBeUndefined();
  });

  test('re-armed: monthly CEILs when the WaveGuard lawn margin floor binds (never rebuilds a cent under the floor)', () => {
    // Complex 4,495 sqft: margin floor $642.86/yr. 642.86/12 = 53.5716... —
    // nearest-cent rounding gives $53.57/mo which rebuilds $642.84/yr, under
    // the protected floor. The public ladder ceils this case
    // (clampLawnLadderEntry), so the engine must emit $53.58 to stay
    // cent-identical with what the customer sees and accepts.
    const estimate = generateEstimate(baseInput({
      measuredTurfSf: 4495,
      features: { shrubs: 'heavy', trees: 'moderate', complexity: 'complex', hasPrivacyFence: true },
      useLawnCostFloor: true,
      services: {
        pest: { frequency: 'quarterly' },
        lawn: { track: 'st_augustine', lawnFreq: 9 },
      },
    }));
    const lawn = estimate.lineItems.find(i => i.service === 'lawn_care');

    expect(lawn.marginFloorGuardApplied).toBe(true);
    expect(lawn.annualAfterDiscount).toBeCloseTo(lawn.minimumCollectedAnnualPrice, 2);
    // Fixture guard: this floor must round DOWN at the cent, or the case
    // can't distinguish ceil from round.
    expect(Math.round(lawn.annualAfterDiscount / 12 * 100) / 100)
      .toBeLessThan(Math.ceil(lawn.annualAfterDiscount / 12 * 100) / 100);
    // Same ceiling expression as the public ladder (estimate-public.js
    // clampLawnLadderEntry).
    expect(lawn.monthlyAfterDiscount).toBe(Math.ceil((lawn.annualAfterDiscount / 12) * 100) / 100);
    expect(lawn.monthlyAfterDiscount * 12).toBeGreaterThanOrEqual(lawn.annualAfterDiscount);
    // Summary follows the same rule while the floor is pinned.
    expect(estimate.summary.recurringMonthlyAfterDiscount * 12)
      .toBeGreaterThanOrEqual(estimate.summary.recurringAnnualAfterDiscount);
  });

  test('re-armed: summary monthly CEILs when a manual discount pins lawn exactly on its margin floor', () => {
    // Lawn-only at 4,632 sqft ($603 authored, $601.45 floor): a 50% manual
    // discount clamps to the $1.55 of headroom, leaving the plan billing the
    // floor. round(601.45/12) = $50.12 would understate it; the stored
    // monthly_total must carry the ladder's $50.13.
    const estimate = generateEstimate(baseInput({
      measuredTurfSf: 4632,
      useLawnCostFloor: true,
      services: { lawn: { track: 'st_augustine', lawnFreq: 9 } },
      manualDiscount: { type: 'PERCENT', value: 50, source: 'test', eligibilityConfirmed: true },
    }));
    const lawn = estimate.lineItems.find(i => i.service === 'lawn_care');

    expect(estimate.summary.manualDiscount.capReason).toBe('lawn_margin_floor');
    expect(estimate.summary.recurringAnnualAfterDiscount)
      .toBeCloseTo(lawn.minimumCollectedAnnualPrice, 2);
    expect(estimate.summary.recurringMonthlyAfterDiscount)
      .toBe(Math.ceil((estimate.summary.recurringAnnualAfterDiscount / 12) * 100) / 100);
    expect(estimate.summary.recurringMonthlyAfterDiscount * 12)
      .toBeGreaterThanOrEqual(estimate.summary.recurringAnnualAfterDiscount);
    // Audit field sits exactly on the floor, never below.
    expect(lawn.manualFinalAnnual).toBeCloseTo(lawn.minimumCollectedAnnualPrice, 2);
  });

  test('a manual discount on a lawn-only estimate applies in full — program minimum disarmed (owner 2026-07-17)', () => {
    // Lawn-only, enhanced/9x at 4,500 sqft (standard/6x is retired for new
    // sales 2026-09-24 and hidden — a lawnFreq:6 request here would now
    // silently resolve at the enhanced price instead, so this generic
    // discount-math test moved to a still-sold cadence): the $48/mo bracket
    // cell sells at its market $576/yr, and the 10% manual discount ($57.60)
    // applies in full — no lawn_program_minimum cap, plan bills $518.40.
    const estimate = generateEstimate(baseInput({
      measuredTurfSf: 4500,
      services: {
        lawn: { track: 'st_augustine', lawnFreq: 9 },
      },
      manualDiscount: { type: 'PERCENT', value: 10 },
    }));
    const lawn = estimate.lineItems.find(i => i.service === 'lawn_care');
    expect(lawn.annual).toBe(576);
    expect(lawn.programMinimumApplied).toBe(false);
    expect(estimate.summary.manualDiscount.recurringAmount).toBe(57.6);
    expect(estimate.summary.manualDiscount.capped).toBe(false);
    expect(estimate.summary.manualDiscount.capReason).toBeNull();
    expect(estimate.summary.recurringAnnualAfterDiscount).toBe(518.4);
  });

  test('requesting the retired 4-application tier falls back to enhanced (quarterly retired 2026-07-09)', () => {
    const property = calculatePropertyProfile(baseInput({ measuredTurfSf: 4500 }));
    const lawn = priceLawnCare(property, {
      track: 'st_augustine', tier: 'basic', lawnFreq: 4,
    });

    expect(lawn.tiers).toHaveLength(2);
    expect(lawn.tiers.map(t => t.tier)).toEqual(['enhanced', 'premium']);
    expect(lawn.selected.tier).toBe('enhanced');
    expect(lawn.tier).toBe('enhanced');
    expect(lawn.frequency).toBe(9);

    // Full retirement (owner 2026-08-04): includeHiddenTiers no longer
    // resurrects basic — legacy replays land on the enhanced default too.
    // (includeHiddenTiers DOES still expose standard/6x — see the dedicated
    // test above — basic and standard are retired one step apart on
    // purpose: basic is fully removed, standard stays as the anchor.)
    const withHidden = priceLawnCare(property, {
      track: 'st_augustine', tier: 'basic', lawnFreq: 4, includeHiddenTiers: true,
    });
    expect(withHidden.selected.tier).toBe('enhanced');
    expect(withHidden.frequency).toBe(9);
  });

  test('requesting the retired 6-application/bi-monthly tier falls back to enhanced (owner directive 2026-09-24)', () => {
    const property = calculatePropertyProfile(baseInput({ measuredTurfSf: 4500 }));
    const lawn = priceLawnCare(property, {
      track: 'st_augustine', tier: 'standard', lawnFreq: 6,
    });

    expect(lawn.tiers).toHaveLength(2);
    expect(lawn.tiers.map(t => t.tier)).toEqual(['enhanced', 'premium']);
    expect(lawn.selected.tier).toBe('enhanced');
    expect(lawn.tier).toBe('enhanced');
    expect(lawn.frequency).toBe(9);

    // Hidden, not removed (owner directive 2026-09-24 stops one step short
    // of the 2026-08-04 basic/4x full removal): includeHiddenTiers still
    // resolves standard/6x — it stays the internal price anchor
    // (lookupLawnBracket's 9x/12x discount caps, priceOneTimeLawn).
    const withHidden = priceLawnCare(property, {
      track: 'st_augustine', tier: 'standard', lawnFreq: 6, includeHiddenTiers: true,
    });
    expect(withHidden.selected.tier).toBe('standard');
    expect(withHidden.frequency).toBe(6);
  });

  test('a deep lawn-only manual discount surfaces the below-margin warning while disarmed (report-only)', () => {
    // 4,500 sqft enhanced/9x (standard/6x is retired for new sales
    // 2026-09-24 and hidden — moved off it, same reasoning as the discount
    // test above): market $576/yr, 50% manual → $288 collected. Nothing
    // caps it (floors disarmed), but the owner still gets the "looks low"
    // signal — the same warn path pest/tree lines already have (codex P2 on
    // the #2827 main-merge: guardedLineCost had no lawn branch).
    const estimate = generateEstimate(baseInput({
      measuredTurfSf: 4500,
      services: { lawn: { track: 'st_augustine', lawnFreq: 9 } },
      manualDiscount: { type: 'PERCENT', value: 50 },
      lawnMinimumPerVisitAfterDiscount: 0, // this test pins the margin warning, not the $55 minimum
    }));
    const lawn = estimate.lineItems.find(i => i.service === 'lawn_care');

    expect(estimate.summary.manualDiscount.capped).toBe(false);
    expect(estimate.summary.recurringAnnualAfterDiscount).toBe(288);
    expect(lawn.manualFinalAnnual).toBe(288);
    expect(lawn.manualFinalMargin).toBeLessThan(0.35);
    expect(lawn.manualMarginWarning).toBe(true);
    const warning = estimate.marginWarnings.find((w) => (
      w.service === 'lawn_care' && w.type === 'manual_discount_below_margin_floor'
    ));
    expect(warning).toBeTruthy();
  });

  test('re-armed: the live DB switch arms cost-floor selection for direct priceLawnCare callers', () => {
    // Direct callers (weekly invariant sweep, public lawn assessment,
    // snapshots) pass no option — the destructuring default reads the live
    // lawn_pricing_v2.useLawnCostFloor switch so a no-deploy re-arm reaches
    // them exactly like generateEstimate (codex P2 on the #2827 main-merge).
    const property = calculatePropertyProfile(baseInput({
      measuredTurfSf: 4500,
      features: { shrubs: 'heavy', trees: 'moderate', complexity: 'complex', hasPrivacyFence: true },
    }));
    const prior = LAWN_PRICING_V2.useLawnCostFloor;
    LAWN_PRICING_V2.useLawnCostFloor = true;
    try {
      const lawn = priceLawnCare(property, { track: 'st_augustine', lawnFreq: 9 });
      // Complex 4,500 sqft V13 floor ($621.63) sits above the $576 market cell,
      // so armed selection must take the floor.
      expect(lawn.selected.costFloorApplied).toBe(true);
      expect(lawn.selected.pricingSource).toBe('COST_FLOOR');
      expect(lawn.selected.annual).toBeGreaterThan(588);
    } finally {
      LAWN_PRICING_V2.useLawnCostFloor = prior;
    }
  });

  test('the engine stamps its resolved cost-floor arm state into pricingMetadata', () => {
    // The stamp is the authoritative record of what priced the saved result
    // — estimate-public reads it first so a later global switch flip can't
    // change how a sent quote replays (codex P2, round 8 on #2827).
    const disarmed = generateEstimate(baseInput({
      measuredTurfSf: 4500,
      services: { lawn: { track: 'st_augustine', lawnFreq: 9 } },
    }));
    expect(disarmed.pricingMetadata.lawnCostFloorArmed).toBe(false);

    const armed = generateEstimate(baseInput({
      measuredTurfSf: 4500,
      useLawnCostFloor: true,
      services: { lawn: { track: 'st_augustine', lawnFreq: 9 } },
    }));
    expect(armed.pricingMetadata.lawnCostFloorArmed).toBe(true);
  });

  test('the engine stamps its resolved program minimum into pricingMetadata', () => {
    // Same replay rule as the arm stamp (pre-push codex P0, round 9): the
    // minimum that priced the run rides the result, so view/accept and the
    // converter's prepay protection clamp a sent quote at ITS minimum, not
    // whatever the global holds at render time.
    const disarmed = generateEstimate(baseInput({
      measuredTurfSf: 4500,
      services: { lawn: { track: 'st_augustine', lawnFreq: 9 } },
    }));
    expect(disarmed.pricingMetadata.lawnProgramMinimumMonthly).toBe(0);

    const prior = LAWN_PRICING_V2.programMinimumMonthly;
    LAWN_PRICING_V2.programMinimumMonthly = 50;
    try {
      const armed = generateEstimate(baseInput({
        measuredTurfSf: 4500,
        services: { lawn: { track: 'st_augustine', lawnFreq: 9 } },
      }));
      expect(armed.pricingMetadata.lawnProgramMinimumMonthly).toBe(50);
    } finally {
      LAWN_PRICING_V2.programMinimumMonthly = prior;
    }
  });

  test('input-level floor overrides replay a saved estimate under its own state, not the live globals', () => {
    // estimate-public's engine-input replay threads the saved stamps back in
    // (pre-push codex P0, round 9 on #2827): a quote saved under a re-armed
    // $50 minimum reprices clamped even though the global is 0…
    const replayArmed = generateEstimate(baseInput({
      measuredTurfSf: 3000,
      lawnProgramMinimumMonthly: 50,
      services: { lawn: { track: 'st_augustine', lawnFreq: 6 } },
    }));
    const lawn = replayArmed.lineItems.find((li) => li.service === 'lawn_care');
    expect(lawn.monthly).toBeGreaterThanOrEqual(50);
    expect(replayArmed.pricingMetadata.lawnProgramMinimumMonthly).toBe(50);

    // …and a quote saved DISARMED replays unclamped after a global re-arm
    // (explicit 0 beats the live value).
    const prior = LAWN_PRICING_V2.programMinimumMonthly;
    LAWN_PRICING_V2.programMinimumMonthly = 50;
    try {
      const replayDisarmed = generateEstimate(baseInput({
        measuredTurfSf: 3000,
        lawnProgramMinimumMonthly: 0,
        services: { lawn: { track: 'st_augustine', lawnFreq: 6 } },
      }));
      const disarmedLawn = replayDisarmed.lineItems.find((li) => li.service === 'lawn_care');
      expect(disarmedLawn.monthly).toBeLessThan(50);
      expect(replayDisarmed.pricingMetadata.lawnProgramMinimumMonthly).toBe(0);
    } finally {
      LAWN_PRICING_V2.programMinimumMonthly = prior;
    }
  });

  test('pest floor arm + per-visit value replay input-first and stamp into pricingMetadata', () => {
    // Saved-armed replay under a disarmed global: the tier rows carry the
    // floor metadata at the SAVED per-visit value, and the stamps record it.
    const replayArmed = generateEstimate(baseInput({
      measuredTurfSf: 3000,
      pestProgramFloorArmed: true,
      pestProgramFloorPerVisit: 79,
      services: { pest: { frequency: 'quarterly' }, lawn: { track: 'st_augustine', lawnFreq: 6 } },
    }));
    const pest = replayArmed.lineItems.find((li) => li.service === 'pest_control');
    const quarterly = (pest.tiers || []).find((t) => t.frequency === 'quarterly');
    expect(quarterly.programFloorPerVisit).toBeCloseTo(79, 2);
    expect(replayArmed.pricingMetadata.pestProgramFloorArmed).toBe(true);

    // Disarmed default: no floor metadata on tiers, stamp records disarmed.
    const disarmed = generateEstimate(baseInput({
      measuredTurfSf: 3000,
      services: { pest: { frequency: 'quarterly' }, lawn: { track: 'st_augustine', lawnFreq: 6 } },
    }));
    const disarmedPest = disarmed.lineItems.find((li) => li.service === 'pest_control');
    expect((disarmedPest.tiers || []).find((t) => t.frequency === 'quarterly').programFloorPerVisit)
      .toBeUndefined();
    expect(disarmed.pricingMetadata.pestProgramFloorArmed).toBe(false);
  });

  test('the LIST-price bottom replays at the saved per-visit floor, not the live one (pre-push P0, round 13)', () => {
    // A floor-bound quote saved under one pest_base.floor must replay at
    // THAT bottom even after the live floor moves — basePrice reads the
    // same resolved value as the post-discount metadata.
    const { PEST } = require('../services/pricing-engine/constants');
    const prior = PEST.floor;
    PEST.floor = 200; // live floor moved after save — binds basePrice hard
    try {
      const replayed = generateEstimate(baseInput({
        measuredTurfSf: 3000,
        pestProgramFloorArmed: true,
        pestProgramFloorPerVisit: 79,
        services: { pest: { frequency: 'quarterly' }, lawn: { track: 'st_augustine', lawnFreq: 6 } },
      }));
      const replayedPest = replayed.lineItems.find((li) => li.service === 'pest_control');
      // Saved $79 bottom: the quote's own base+adj price stands (< 200).
      expect(replayedPest.perApp).toBeLessThan(200);
      expect(replayed.pricingMetadata.pestProgramFloorPerVisit).toBe(79);

      // No override: a live run bottoms at the live $200 floor.
      const live = generateEstimate(baseInput({
        measuredTurfSf: 3000,
        services: { pest: { frequency: 'quarterly' }, lawn: { track: 'st_augustine', lawnFreq: 6 } },
      }));
      expect(live.lineItems.find((li) => li.service === 'pest_control').perApp)
        .toBeGreaterThanOrEqual(200);
    } finally {
      PEST.floor = prior;
    }
  });

  test('useLawnCostFloor defaults to false — cost-floor math is reporting-only (owner 2026-07-17)', () => {
    const property = calculatePropertyProfile(baseInput({
      measuredTurfSf: 4500,
      features: { shrubs: 'heavy', trees: 'moderate', complexity: 'complex', hasPrivacyFence: true },
    }));
    const lawn = priceLawnCare(property, { track: 'st_augustine', lawnFreq: 9 });

    // The floor math still runs and is emitted for margin reporting…
    expect(lawn.selected.costFloorAnnual).toBeGreaterThan(0);
    // …and here on a complex/fenced 4,500 sqft lawn it sits ABOVE the $576
    // market cell ($621.63 vs $576) — yet the quote stays market-priced,
    // proving the default is disarmed.
    expect(lawn.selected.costFloorAnnual).toBeGreaterThan(lawn.selected.marketAnnual);
    expect(lawn.selected.costFloorApplied).toBe(false);
    expect(lawn.selected.pricingSource).toBe('MARKET_TABLE');
    expect(lawn.selected.annual).toBe(576);
  });
});

describe('lawn $55 minimum per visit after discounts (owner 2026-11-06)', () => {
  // The customer never pays under $55 an application after the WaveGuard
  // tier % and a typed discount; the LIST (crossed-out) price is raised, not
  // the discount cut, so the customer still sees the full discount.
  const lawnOf = (estimate) => estimate.lineItems.find(i => i.service === 'lawn_care');
  // 2,870 sq ft lists at $516/yr ($57.33/app); Silver alone would collect $51.60.
  const silverQuote = (extra = {}) => generateEstimate(baseInput({
    homeSqFt: 2720,
    lotSqFt: 7200,
    measuredTurfSf: 2870,
    features: { complexity: 'simple' },
    services: { pest: { frequency: 'quarterly' }, lawn: { track: 'st_augustine', lawnFreq: 9 } },
    ...extra,
  }));

  test('Silver: real list stays $516 ($57.33/app) and the discounted price clamps at $55/app', () => {
    const estimate = silverQuote();
    const lawn = lawnOf(estimate);
    expect(lawn.discount.effectiveDiscount).toBe(0.1);
    expect([lawn.annual, lawn.perApp, lawn.annualAfterDiscount, lawn.monthlyAfterDiscount]).toEqual([516, 57.33, 495, 41.25]);
    expect(lawn.minimumAfterDiscountApplied).toBe(true);
    expect(lawn.minimumAfterDiscountPerVisit).toBe(55);
    expect(lawn.tiers.map((t) => [t.visits, t.annual])).toEqual([[9, 516], [12, 660]]);
    expect(estimate.pricingMetadata.lawnMinimumPerVisitAfterDiscount).toBe(55);
    expect(estimate.pricingMetadata.legacyLawnMinRaiseList).toBe(false);
    expect(lawn.legacyLawnMinRaiseList).toBe(false);
  });

  test('a quote saved Nov 6-28 (legacyLawnMinRaiseList) replays the raised list: $550 ($61.11/app) so 10% off lands on $55/app', () => {
    const estimate = silverQuote({ legacyLawnMinRaiseList: true });
    const lawn = lawnOf(estimate);
    expect([lawn.annual, lawn.perApp, lawn.annualAfterDiscount, lawn.monthlyAfterDiscount]).toEqual([550, 61.11, 495, 41.25]);
    expect(lawn.minimumAfterDiscountApplied).toBe(true);
    expect(lawn.tiers.map((t) => [t.visits, t.annual])).toEqual([[9, 550], [12, 733.33]]);
    expect(estimate.pricingMetadata.legacyLawnMinRaiseList).toBe(true);
    expect(lawn.legacyLawnMinRaiseList).toBe(true);
  });

  test('a real list under $55/app is lifted to $55/app (never inflated further), with or without Silver', () => {
    const bronze = generateEstimate(baseInput({
      measuredTurfSf: 1450,
      services: { lawn: { track: 'st_augustine', lawnFreq: 9 } },
    }));
    const lawn = lawnOf(bronze);
    expect([lawn.annual, lawn.perApp, lawn.annualAfterDiscount]).toEqual([495, 55, 495]);
    const silver = lawnOf(silverQuote({ measuredTurfSf: 1450 }));
    expect([silver.annual, silver.perApp, silver.annualAfterDiscount]).toEqual([495, 55, 495]);
  });

  test('a quote saved before the rule (stamped 0) replays at its old price', () => {
    const lawn = lawnOf(silverQuote({ lawnMinimumPerVisitAfterDiscount: 0 }));
    expect([lawn.annual, lawn.annualAfterDiscount]).toEqual([516, 464.4]);
    expect(lawn.minimumAfterDiscountApplied).toBeUndefined();
  });

  test('a lawn already above the minimum after discount is untouched', () => {
    const lawn = lawnOf(generateEstimate(baseInput({
      measuredTurfSf: 8000,
      services: { pest: { frequency: 'quarterly' }, lawn: { track: 'st_augustine', lawnFreq: 9 } },
    })));
    expect(lawn.minimumAfterDiscountApplied).toBeUndefined();
    expect(lawn.annualAfterDiscount / 9).toBeGreaterThan(55);
  });

  test('typed percent on top of Silver: lawn stays on the real list and pays $55/app (no list inflation)', () => {
    const estimate = silverQuote({ manualDiscount: { type: 'PERCENT', value: 10 } });
    const lawn = lawnOf(estimate);
    expect(lawn.annual).toBe(516);
    expect(lawn.annualAfterDiscount).toBe(495);
    // The typed 10% is absorbed by the non-lawn line; the lawn is never taken under its $55/app net.
    expect(estimate.summary.manualDiscount.capped).toBe(false);
    expect(estimate.summary.manualDiscount.amount).toBe(89.46);
  });

  test('legacy replay: typed percent on top of Silver, list covers both, lawn pays $55/app', () => {
    const estimate = silverQuote({ legacyLawnMinRaiseList: true, manualDiscount: { type: 'PERCENT', value: 10 } });
    const lawn = lawnOf(estimate);
    expect(lawn.annual).toBe(611.11);
    expect(lawn.annualAfterDiscount).toBe(550);
    // The typed 10% of the lawn's $550 leaves $495 = 9 x $55.
    const md = estimate.summary.manualDiscount;
    expect(md.capped).toBe(false);
    expect(Math.round((lawn.annualAfterDiscount * (1 - md.value / 100)) * 100) / 100).toBe(495);
  });

  test('typed dollar discount (new quote): lawn keeps the real list and never pays under $55/app', () => {
    const solo = generateEstimate(baseInput({
      measuredTurfSf: 1450,
      services: { lawn: { track: 'st_augustine', lawnFreq: 9 } },
      manualDiscount: { type: 'FIXED', value: 50 },
    }));
    expect(lawnOf(solo).tiers.map((t) => [t.visits, t.annual])).toEqual([[9, 495], [12, 660]]);
    expect(lawnOf(solo).annualAfterDiscount).toBe(495);
    expect(solo.summary.recurringAnnualAfterDiscount).toBe(495);
  });

  test('legacy replay: typed dollar discount, list covers the lawn share, lawn pays $55/app', () => {
    // Lawn only: the whole $50 comes off the lawn, on whichever cadence.
    const solo = generateEstimate(baseInput({
      legacyLawnMinRaiseList: true,
      measuredTurfSf: 1450,
      services: { lawn: { track: 'st_augustine', lawnFreq: 9 } },
      manualDiscount: { type: 'FIXED', value: 50 },
    }));
    expect(lawnOf(solo).tiers.map((t) => [t.visits, t.annual])).toEqual([[9, 545], [12, 710]]);
    expect(solo.summary.manualDiscount.amount).toBe(50);
    expect(solo.summary.recurringAnnualAfterDiscount).toBe(495);

    // The selected cadence can clear the minimum while the other does not:
    // 2,870 sq ft, $10 off. Every 6 weeks stays $516 ($56.22 after); monthly
    // ($660 list) would be $650 after the $10, so it lists at $670 (codex #7709 P1).
    const mixed = generateEstimate(baseInput({
      legacyLawnMinRaiseList: true,
      measuredTurfSf: 2870,
      services: { lawn: { track: 'st_augustine', lawnFreq: 9 } },
      manualDiscount: { type: 'FIXED', value: 10 },
    }));
    expect(lawnOf(mixed).tiers.map((t) => [t.visits, t.annual])).toEqual([[9, 516], [12, 670]]);
    expect(mixed.summary.recurringAnnualAfterDiscount).toBe(506);

    // Bundle: the $50 is spread by price, and the lawn's share still leaves $495.
    const bundle = silverQuote({ legacyLawnMinRaiseList: true, measuredTurfSf: 1450, manualDiscount: { type: 'FIXED', value: 50 } });
    const lawn = lawnOf(bundle);
    const md = bundle.summary.manualDiscount;
    const lawnPays = lawn.annualAfterDiscount - md.amount * (lawn.annualAfterDiscount / md.discountableBase);
    expect(lawnPays).toBeGreaterThanOrEqual(495 - 0.01);
    expect(lawnPays).toBeLessThan(495.05);
  });

  test('the public price range starts the lawn row at the minimum; a minimum of 0 turns it off', () => {
    const { computePublicPricingRanges } = require('../services/pricing-engine/public-ranges');
    const { constants } = require('../services/pricing-engine');
    const lawnRow = () => computePublicPricingRanges({ refresh: true }).services.find((r) => r.key === 'lawn_care_program');
    expect(lawnRow().low).toBe(55);
    const prior = constants.LAWN_PRICING_V2.minimumPerVisitAfterDiscount;
    try {
      constants.LAWN_PRICING_V2.minimumPerVisitAfterDiscount = 0;
      expect(lawnRow().low).toBeLessThan(55);
    } finally {
      constants.LAWN_PRICING_V2.minimumPerVisitAfterDiscount = prior;
    }
  });
});

describe('lawn $55/application minimum, honest display on the public ladder (owner 2026-11-28)', () => {
  const { clampLawnLadderEntry } = require('../routes/estimate-public');
  const row = { monthlyBase: 43, monthly: 38.7, annual: 464.4, perTreatment: 51.6, visits: 9, manualDiscount: null, marginFloorArmed: false, programMinMonthly: 0 };

  test('a new quote clamps the discounted cadence at $55/application and says so', () => {
    const clamped = clampLawnLadderEntry({ ...row, netMinPerVisit: 55 });
    expect([clamped.monthly, clamped.annual, clamped.perTreatment]).toEqual([41.25, 495, 55]);
    expect(clamped.netMinimumApplied).toBe(true);
    expect(clamped.flooredAtMinimum).toBe(false);
  });

  test('a cadence already above the minimum is untouched, and a legacy replay (no net minimum) keeps its stored numbers', () => {
    const above = clampLawnLadderEntry({ ...row, monthly: 45, annual: 540, perTreatment: 60, netMinPerVisit: 55 });
    expect([above.monthly, above.annual, above.perTreatment]).toEqual([45, 540, 60]);
    expect(above.netMinimumApplied).toBeFalsy();
    const legacy = clampLawnLadderEntry({ ...row, netMinPerVisit: 0 });
    expect([legacy.monthly, legacy.annual, legacy.perTreatment]).toEqual([38.7, 464.4, 51.6]);
  });

  test('every cadence nets $55/application: 6, 9 and 12 applications', () => {
    for (const visits of [6, 9, 12]) {
      const c = clampLawnLadderEntry({ ...row, visits, monthly: 20, annual: 240, perTreatment: 240 / visits, netMinPerVisit: 55 });
      expect(c.perTreatment).toBeGreaterThanOrEqual(55);
      expect(c.perTreatment).toBeLessThan(55.01);
    }
  });
});

describe('lawn $55/application minimum on inputs-only ladders and split cards (owner 2026-11-28)', () => {
  const { lawnFrequenciesFromEngineResult, frequencyFromTreatmentRow } = require('../routes/estimate-public');
  const silverEngine = (extra = {}) => generateEstimate(baseInput({
    homeSqFt: 2720,
    lotSqFt: 7200,
    measuredTurfSf: 1450,
    features: { complexity: 'simple' },
    services: { pest: { frequency: 'quarterly' }, lawn: { track: 'st_augustine', lawnFreq: 9 } },
    ...extra,
  }));

  test('an inputs-only estimate (no stored lawn rows) re-clamps every cadence at $55/application', () => {
    const result = silverEngine();
    const pestFree = generateEstimate(baseInput({ measuredTurfSf: 1450, existingWaveGuardTier: 'silver', services: { lawn: { track: 'st_augustine', lawnFreq: 9 } } }));
    for (const engineResult of [pestFree]) {
      const ladder = lawnFrequenciesFromEngineResult(engineResult, { engineInputs: { services: { lawn: { track: 'st_augustine' } } } });
      expect(ladder.length).toBeGreaterThan(0);
      for (const entry of ladder) expect(entry.perTreatment).toBeGreaterThanOrEqual(55);
    }
    expect(result.pricingMetadata.legacyLawnMinRaiseList).toBe(false);
  });

  test('an inputs-only estimate generated under a legacy stamp keeps the old (unclamped) ladder', () => {
    const legacy = generateEstimate(baseInput({ legacyLawnMinRaiseList: true, measuredTurfSf: 1450, existingWaveGuardTier: 'silver', services: { lawn: { track: 'st_augustine', lawnFreq: 9 } } }));
    const ladder = lawnFrequenciesFromEngineResult(legacy, { engineInputs: { services: { lawn: { track: 'st_augustine' } } } });
    for (const entry of ladder) expect(entry.minimumAfterDiscountApplied).toBeUndefined();
  });

  test('a split lawn card keeps the minimum markers from its treatment row', () => {
    const row = { service: 'lawn_care', label: 'Lawn Care', perTreatment: 57.33, displayPrice: 55, visitsPerYear: 9, minimumAfterDiscountApplied: true, minimumAfterDiscountPerVisit: 55 };
    const freq = frequencyFromTreatmentRow({ key: 'quarterly', label: 'Quarterly' }, 'lawn_care', row, { service: 'lawn_care' });
    expect(freq.minimumAfterDiscountApplied).toBe(true);
    expect(freq.minimumAfterDiscountPerVisit).toBe(55);
    const plain = frequencyFromTreatmentRow({ key: 'quarterly', label: 'Quarterly' }, 'lawn_care', { ...row, minimumAfterDiscountApplied: undefined }, { service: 'lawn_care' });
    expect(plain.minimumAfterDiscountApplied).toBeUndefined();
  });
});

describe('lawn minimum markers on tiers the engine already lifted (owner 2026-11-28)', () => {
  const { lawnFrequenciesFromEngineResult, lawnFrequenciesFromResultStats } = require('../routes/estimate-public');
  const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
  const small = () => generateEstimate(baseInput({ measuredTurfSf: 1450, services: { lawn: { track: 'st_augustine', lawnFreq: 9 } } }));

  test('engine-result ladder: a small lawn with no discount still says the minimum applies', () => {
    const ladder = lawnFrequenciesFromEngineResult(small(), { engineInputs: { services: { lawn: { track: 'st_augustine' } } } });
    expect(ladder.length).toBeGreaterThan(0);
    for (const entry of ladder) {
      expect(entry.perTreatment).toBeGreaterThanOrEqual(55);
      expect(entry.minimumAfterDiscountApplied).toBe(true);
      expect(entry.minimumAfterDiscountPerVisit).toBe(55);
    }
  });

  test('stored-row ladder (mapped result): the tier provenance carries the marker', () => {
    const estimate = small();
    const stored = { engineResult: estimate, result: mapV1ToLegacyShape(estimate) };
    const ladder = lawnFrequenciesFromResultStats(stored);
    expect(ladder.length).toBeGreaterThan(0);
    for (const entry of ladder) expect(entry.minimumAfterDiscountPerVisit).toBe(55);
  });
});

describe('a discount blocked on the selected cadence still prices alternates (owner 2026-11-28)', () => {
  const { lawnFrequenciesFromEngineResult, lawnFrequenciesFromResultStats } = require('../routes/estimate-public');
  const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
  const quote = (lawnFreq) => generateEstimate(baseInput({
    measuredTurfSf: 2870,
    manualDiscount: { type: 'FIXED', value: 50 },
    services: { lawn: { track: 'st_augustine', lawnFreq } },
  }));
  const inputs = { engineInputs: { services: { lawn: { track: 'st_augustine' } } } };

  test('both ladders match the engine on the 9-application cadence', () => {
    const selected12 = quote(12);
    const engine9 = quote(9);
    const engine9Annual = engine9.summary.recurringAnnualAfterDiscount;
    expect(engine9Annual).toBeCloseTo(495, 2);
    const stored = { engineResult: selected12, result: mapV1ToLegacyShape(selected12) };
    for (const ladder of [lawnFrequenciesFromEngineResult(selected12, inputs), lawnFrequenciesFromResultStats(stored)]) {
      const enhanced = ladder.find((e) => e.key === 'enhanced');
      expect(enhanced).toBeDefined();
      expect(enhanced.annual).toBeCloseTo(engine9Annual, 2);
      for (const entry of ladder) expect(entry.perTreatment).toBeGreaterThanOrEqual(55);
    }
  });

  test('an operator-authorized below-minimum cadence drops the minimum marker; alternates keep it', () => {
    const breached = generateEstimate(baseInput({
      measuredTurfSf: 1450,
      manualDiscount: { type: 'FIXED', value: 50, floorBreachAcknowledged: true },
      services: { lawn: { track: 'st_augustine', lawnFreq: 9 } },
    }));
    const stored = { engineResult: breached, result: mapV1ToLegacyShape(breached) };
    for (const ladder of [lawnFrequenciesFromEngineResult(breached, { ...inputs, engineResult: breached }), lawnFrequenciesFromResultStats(stored)]) {
      const authorized = ladder.find((e) => e.key === 'enhanced');
      expect(authorized.perTreatment).toBeLessThan(55);
      expect(authorized.minimumAfterDiscountApplied).toBeUndefined();
      expect(ladder.some((e) => e.key !== 'enhanced' && e.minimumAfterDiscountApplied === true)).toBe(true);
    }
  });
});
