'use strict';

const {
  buildEnrichedProfile,
  translateV2CallToV1Input,
  _private: lookupPrivate,
} = require('../routes/property-lookup-v2');
const { _private: draftPrivate, buildEngineInput } = require('../services/estimator-engine/draft-builder');
const { _internals: publicQuotePrivate } = require('../routes/public-quote');
const { _private: customerPricingPrivate } = require('../services/customer-pricing-ai');
const { generateEstimate } = require('../services/pricing-engine/estimate-engine');
const { mosquitoYardTouchingWater } = require('../services/pricing-engine/property-calculator');
const {
  savedLegacyMosquitoWaterFlatSignal,
  savedFloorReplaySignals,
} = require('../services/estimate-floor-signal-replay');
const { sanitizeClientIdentityFields } = require('../services/estimate-client-identity-fields');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');

describe('vision confidence 0..1 normalization and $0 cache-hit repair', () => {
  const {
    normalizeConfidencePercent,
    repairDecimalAiConfidence,
    normalizeSatelliteAnalysis,
    mergeAiAnalyses,
    isValidSatelliteVisionAnalysis,
    buildSatelliteVisionPrompt,
  } = lookupPrivate;

  test('scales fractional 0..1 confidence values to 0..100 integers without changing 0..100 values', () => {
    expect(normalizeConfidencePercent(0.92)).toBe(92);
    expect(normalizeConfidencePercent(0.85)).toBe(85);
    expect(normalizeConfidencePercent(88)).toBe(88);
    expect(normalizeConfidencePercent(0)).toBe(0);
    expect(normalizeSatelliteAnalysis({ confidenceScore: 0.92 }).confidenceScore).toBe(92);
    expect(normalizeSatelliteAnalysis({ confidenceScore: '0.88' }).confidenceScore).toBe(88);
  });

  test('mergeAiAnalyses preserves 0..100 scale across merged and per-field confidence stamps', () => {
    const merged = mergeAiAnalyses([{
      provider: 'gemini',
      analysis: {
        confidenceScore: 0.92,
        estimatedBedAreaSf: 850,
        estimatedTreeCount: 4,
        estimatedPalmCount: 3,
        structureAttachment: 'DETACHED',
        nearWater: 'NONE',
        waterDistance: 'WITHIN_500FT',
      },
    }]);
    expect(merged.confidenceScore).toBe(92);
    expect(merged._geminiConfidence).toBe(92);
    expect(merged._bedAreaConfidence).toBe(92);
    expect(merged._treeCountConfidence).toBe(92);
    expect(merged._palmCountConfidence).toBe(92);
    expect(merged._structureAttachmentConfidence).toBe(92);
    expect(merged.waterDistance).toBe('NONE');
  });

  test('repairDecimalAiConfidence recovers pre-fix corrupted cache rows (1% -> 92%) without mutating healthy rows', () => {
    const corrupted = {
      confidenceScore: 1,
      _geminiConfidence: 0.92,
      _bedAreaConfidence: 0.92,
      _treeCountConfidence: 0.92,
      _palmCountConfidence: 0.92,
      _structureAttachmentConfidence: 0.92,
      nearWater: 'NONE',
      waterDistance: 'WITHIN_500FT',
      shrubDensity: 'HEAVY',
      estimatedTurfSf: 4500,
    };
    const repaired = repairDecimalAiConfidence(corrupted);
    expect(repaired.confidenceScore).toBe(92);
    expect(repaired._geminiConfidence).toBe(92);
    expect(repaired._bedAreaConfidence).toBe(92);
    expect(repaired._treeCountConfidence).toBe(92);
    expect(repaired._palmCountConfidence).toBe(92);
    expect(repaired._structureAttachmentConfidence).toBe(92);
    expect(corrupted.confidenceScore).toBe(1); // non-mutating

    const healthy = { confidenceScore: 88, _geminiConfidence: 88 };
    expect(repairDecimalAiConfidence(healthy)).toBe(healthy);

    const enriched = buildEnrichedProfile(
      { squareFootage: 2000, lotSize: 10000, stories: 1, propertyType: 'Single Family' },
      corrupted,
      27.33,
      -82.53,
    );
    expect(enriched.aiConfidence).toBe(92);
    expect(enriched.waterDistance).toBe('NONE');
    expect(enriched.modifiers.pestGarageAdj).toBeUndefined();
  });

  test('vision prompt and validator enforce integer 0-100 confidence, rubrics, and waterDistance enum', () => {
    const prompt = buildSatelliteVisionPrompt('123 Palm Ave, Sarasota, FL', null);
    expect(prompt).toContain('integer 0-100');
    expect(prompt).toContain('LIGHT = 0-2 trees');
    expect(prompt).toContain('SIMPLE = plain lawn');
    expect(prompt).toContain('never count swimming pools');
    expect(prompt).toContain('NONE whenever nearWater is NONE');

    const valid = normalizeSatelliteAnalysis({
      estimatedTurfSf: 4000,
      estimatedBedAreaSf: 600,
      estimatedPalmCount: 2,
      estimatedTreeCount: 3,
      sharedWallCount: 0,
      outbuildingCount: 0,
      confidenceScore: 0.9,
      imperviousSurfacePercent: 35,
      shadeCoveragePercent: 20,
      propertyUse: 'RESIDENTIAL',
      structureAttachment: 'DETACHED',
      pool: 'NO',
      poolCage: 'NO',
      poolCageSize: 'NONE',
      largeDriveway: 'NO',
      shrubDensity: 'MODERATE',
      treeDensity: 'LIGHT',
      landscapeComplexity: 'SIMPLE',
      nearWater: 'NONE',
      waterDistance: 'WITHIN_500FT',
      overallPestPressureEstimate: 'MODERATE',
    });
    expect(valid.confidenceScore).toBe(90);
    expect(valid.waterDistance).toBe('NONE');
    expect(isValidSatelliteVisionAnalysis(valid)).toBe(true);
    expect(isValidSatelliteVisionAnalysis({ ...valid, waterDistance: 'CLOSE_ISH' })).toBe(false);
  });
});

describe('no-pool screened porch guard across channels', () => {
  test('Website websiteCageFeatures drops lookup no-pool porch while keeping explicit customer quick-taps', () => {
    const { websiteCageFeatures, websiteWaterSignals } = publicQuotePrivate;
    const lookupPorch = websiteCageFeatures(
      { pool: 'NO', poolCage: 'YES', poolCageSize: 'MEDIUM' },
      { pool: 'NO', poolCage: 'YES', poolCageSize: 'MEDIUM' },
    );
    expect(lookupPorch.pool).toBe(false);
    expect(lookupPorch.poolCage).toBe(false);
    expect(lookupPorch.poolCageSize).toBeUndefined();

    // Explicit quick-tap omits pool='NO' and still prices as a pool cage.
    const quickTap = websiteCageFeatures(
      { poolCage: 'YES', poolCageSize: 'MEDIUM' },
      { pool: 'NO', poolCage: 'NO' },
    );
    expect(quickTap.pool).toBe(true);
    expect(quickTap.poolCage).toBe(true);
    expect(quickTap.poolCageSize).toBe('medium');

    // Server lookup owns all water fields atomically — client cannot spoof waterDistance over a server waterfront read.
    const serverOwned = websiteWaterSignals(
      { waterProximity: 'NONE', waterDistance: 'WITHIN_500FT', hasDock: false },
      { waterProximity: 'LAKE_ADJACENT', waterDistance: undefined, hasDock: true },
    );
    expect(serverOwned).toEqual({ waterProximity: 'LAKE_ADJACENT', hasDock: true });

    // Falls back to posted profile only when server re-read carries no water read.
    const clientFallback = websiteWaterSignals(
      { waterProximity: 'CANAL_ADJACENT', waterDistance: 'ADJACENT', hasDock: true },
      {},
    );
    expect(clientFallback).toEqual({ waterProximity: 'CANAL_ADJACENT', waterDistance: 'ADJACENT', hasDock: true });
  });

  test('Call Draft agentDraftCageProfile drops poolCage when pool is not YES', () => {
    const { agentDraftCageProfile } = require('../services/property-lookup/office-cage-start');
    const shaped = agentDraftCageProfile({
      pool: 'NO',
      poolCage: 'YES',
      poolCageSize: 'MEDIUM',
      shrubDensity: 'MODERATE',
      landscapeComplexity: 'SIMPLE',
      nearWater: 'NONE',
    });
    const porch = draftPrivate.lookupFeatureModifiers(shaped);
    expect(porch.pool).toBe(false);
    expect(porch.poolCage).toBe(false);
    expect(porch.poolCageSize).toBeUndefined();
  });

  test('Customer Portal drops lookup no-pool screened porch on both high and low AI grades while keeping real pools', async () => {
    const customer = {
      id: 'cust-porch-parity',
      monthly_rate: 55,
      address_line1: '100 Main St',
      city: 'Sarasota',
      state: 'FL',
      zip: '34236',
    };

    const trustedPorch = await customerPricingPrivate.resolvePropertyContext({
      customer,
      turfProfile: null,
      propertyLookup: async () => ({
        enriched: {
          homeSqFt: 2000,
          lotSqFt: 9000,
          aiConfidence: 90,
          pool: 'NO',
          poolCage: 'YES',
          poolCageSqft: 340,
          poolCageSize: 'MEDIUM',
          _observed: { pool: true, poolCage: true, poolCageSize: true },
        },
      }),
    });
    expect(trustedPorch.propertyInput.features.pool).toBe(false);
    expect(trustedPorch.propertyInput.features.poolCage).toBe(false);
    expect(trustedPorch.propertyInput.features.poolCageSize).toBeUndefined();

    const lowConfPorch = await customerPricingPrivate.resolvePropertyContext({
      customer,
      turfProfile: null,
      propertyLookup: async () => ({
        enriched: {
          homeSqFt: 2000,
          lotSqFt: 9000,
          aiConfidence: 35,
          pool: 'NO',
          poolCage: 'YES',
          poolCageSqft: 340,
          poolCageSize: 'MEDIUM',
        },
      }),
    });
    expect(lowConfPorch.propertyInput.features.poolCage).toBe(false);
    expect(lowConfPorch.propertyInput.features.poolCageSize).toBeUndefined();

    const realPoolCage = await customerPricingPrivate.resolvePropertyContext({
      customer,
      turfProfile: null,
      propertyLookup: async () => ({
        enriched: {
          homeSqFt: 2000,
          lotSqFt: 9000,
          aiConfidence: 35,
          pool: 'YES',
          poolSource: 'county',
          poolCage: 'YES',
          poolCageSqft: 520,
          poolCageSize: 'MEDIUM',
        },
      }),
    });
    expect(realPoolCage.propertyInput.features.pool).toBe(true);
    expect(realPoolCage.propertyInput.features.poolCage).toBe(true);
    expect(realPoolCage.propertyInput.features.poolCageSize).toBe('medium');
  });
});

describe('4-channel Mosquito flat +10% water parity and legacy replay freeze', () => {
  test('mosquitoYardTouchingWater respects distance, county dock, and Admin manual overrides', () => {
    expect(mosquitoYardTouchingWater({ waterProximity: 'LAKE_ADJACENT', waterDistance: 'ADJACENT', features: { nearWater: true } })).toBe(true);
    expect(mosquitoYardTouchingWater({ waterProximity: 'POND_ON_PROPERTY', waterDistance: 'ON_PROPERTY', features: { nearWater: true } })).toBe(true);
    expect(mosquitoYardTouchingWater({ waterProximity: 'RETENTION_NEARBY', waterDistance: 'WITHIN_500FT', features: { nearWater: true } })).toBe(false);
    expect(mosquitoYardTouchingWater({ waterProximity: 'CANAL_ADJACENT', waterDistance: 'WITHIN_200FT', features: { nearWater: true } })).toBe(false);
    expect(mosquitoYardTouchingWater({ waterProximity: 'NONE', waterDistance: 'NONE', hasDock: true, features: { nearWater: false } })).toBe(true);
    expect(mosquitoYardTouchingWater({
      waterProximity: 'LAKE_ADJACENT',
      waterDistance: 'ADJACENT',
      hasDock: true,
      nearWaterManualOverride: true,
      features: { nearWater: false },
    })).toBe(false);
    expect(mosquitoYardTouchingWater({
      waterProximity: 'RETENTION_NEARBY',
      waterDistance: 'WITHIN_500FT',
      nearWaterManualOverride: true,
      features: { nearWater: true },
    })).toBe(true);
  });

  async function priceAcrossChannels(waterFields) {
    const enriched = {
      homeSqFt: 2000,
      lotSqFt: 10000,
      stories: 1,
      propertyType: 'Single Family',
      aiConfidence: 90,
      pool: 'NO',
      poolCage: 'NO',
      shrubDensity: 'LIGHT',
      treeDensity: 'LIGHT',
      landscapeComplexity: 'SIMPLE',
      irrigationVisible: true,
      nearWater: waterFields.nearWater,
      waterProximity: waterFields.waterProximity,
      waterDistance: waterFields.waterDistance,
      hasDock: !!waterFields.hasDock,
      _observed: {
        pool: true,
        poolCage: true,
        nearWater: true,
        shrubDensity: true,
        treeDensity: true,
        landscapeComplexity: true,
        irrigationVisible: true,
      },
    };

    const adminInput = translateV2CallToV1Input(
      { ...enriched, nearWater: waterFields.nearWater !== 'NONE' ? 'YES' : 'NO' },
      ['MOSQUITO'],
      { mosquitoProgram: 'seasonal9' },
    );
    const adminEst = generateEstimate(adminInput);

    const draftInput = buildEngineInput({
      intent: {
        decision: 'draft',
        category: 'RESIDENTIAL',
        is_commercial: false,
        services: { mosquito: { tier: 'seasonal9' } },
      },
      propertyFacts: {
        home: { value: 2000, source: 'county_assessed' },
        lot: { value: 10000, source: 'county_assessed' },
      },
      context: {},
      lookupEnriched: enriched,
    });
    const draftEst = generateEstimate(draftInput);

    const portalCtx = await customerPricingPrivate.resolvePropertyContext({
      customer: { id: 'cust-mq', address_line1: '100 Bay St', city: 'Sarasota', state: 'FL', zip: '34236' },
      turfProfile: null,
      propertyLookup: async () => ({ enriched }),
    });
    const portalEst = generateEstimate({
      ...portalCtx.propertyInput,
      services: { mosquito: { tier: 'seasonal9' } },
    });

    const websiteEst = generateEstimate({
      homeSqFt: 2000,
      lotSqFt: 10000,
      stories: 1,
      propertyType: 'single_family',
      features: {
        trees: 'light',
        shrubs: 'light',
        complexity: 'simple',
        irrigation: true,
        nearWater: waterFields.nearWater !== 'NONE',
      },
      waterProximity: waterFields.waterProximity,
      waterDistance: waterFields.waterDistance,
      hasDock: !!waterFields.hasDock,
      services: { mosquito: { tier: 'seasonal9' } },
    });

    const pv = (est) => est.lineItems.find((l) => l.service === 'mosquito').perVisit;
    return {
      admin: pv(adminEst),
      draft: pv(draftEst),
      portal: pv(portalEst),
      website: pv(websiteEst),
      adminEst,
    };
  }

  test('all 4 channels match identically for yard-touching water, distant retention ponds, and county docks', async () => {
    const touching = await priceAcrossChannels({
      nearWater: 'LAKE_ADJACENT',
      waterProximity: 'LAKE_ADJACENT',
      waterDistance: 'ADJACENT',
    });
    expect(touching.admin).toBe(touching.draft);
    expect(touching.admin).toBe(touching.portal);
    expect(touching.admin).toBe(touching.website);

    const distant = await priceAcrossChannels({
      nearWater: 'RETENTION_NEARBY',
      waterProximity: 'RETENTION_NEARBY',
      waterDistance: 'WITHIN_500FT',
    });
    expect(distant.admin).toBe(distant.draft);
    expect(distant.admin).toBe(distant.portal);
    expect(distant.admin).toBe(distant.website);
    expect(touching.admin).toBeGreaterThan(distant.admin);
    expect(Math.round(distant.admin * 1.10)).toBe(touching.admin);

    const dockOnly = await priceAcrossChannels({
      nearWater: 'NONE',
      waterProximity: 'NONE',
      waterDistance: 'NONE',
      hasDock: true,
    });
    expect(dockOnly.admin).toBe(touching.admin);
    expect(dockOnly.draft).toBe(touching.admin);
    expect(dockOnly.portal).toBe(touching.admin);
    expect(dockOnly.website).toBe(touching.admin);
  });

  test('legacyMosquitoWaterFlat freezes pre-12-01 quotes while stamping new quotes false and stripping client claims', () => {
    const baseInput = {
      homeSqFt: 2000,
      lotSqFt: 10000,
      stories: 1,
      nearWater: 'ADJACENT',
      features: { trees: 'light', complexity: 'simple', nearWater: true, irrigation: true },
      services: { mosquito: { tier: 'seasonal9' } },
    };

    const fresh = generateEstimate(baseInput);
    const freshMq = fresh.lineItems.find((l) => l.service === 'mosquito');
    expect(fresh.pricingMetadata.legacyMosquitoWaterFlat).toBe(false);
    expect(freshMq.legacyMosquitoWaterFlat).toBe(false);
    expect(freshMq.waterMultiplier).toBe(1);
    expect(freshMq.pressureMultiplier).toBeCloseTo(1.10, 6);

    const legacy = generateEstimate({ ...baseInput, legacyMosquitoWaterFlat: true });
    const legacyMq = legacy.lineItems.find((l) => l.service === 'mosquito');
    expect(legacy.pricingMetadata.legacyMosquitoWaterFlat).toBe(true);
    expect(legacyMq.legacyMosquitoWaterFlat).toBe(true);
    expect(legacyMq.waterMultiplier).toBe(1.35);
    expect(legacyMq.perVisit).toBeGreaterThan(freshMq.perVisit);

    // Unstamped saved mosquito quote replays legacy; freshly stamped replays flat 10.
    expect(savedLegacyMosquitoWaterFlatSignal({
      engineInputs: baseInput,
      result: { lineItems: [{ service: 'mosquito', annual: 900 }] },
    })).toEqual({ legacyMosquitoWaterFlat: true });
    expect(savedFloorReplaySignals({ engineResult: fresh }).legacyMosquitoWaterFlat).toBe(false);

    // Adding mosquito to a legacy pest-only quote prices mosquito under flat 10 and keeps it on future replays.
    const addedToLegacy = generateEstimate({
      ...baseInput,
      legacyMosquitoWaterFlat: true,
      addedServiceKeys: ['mosquito'],
      services: { pest: { frequency: 'quarterly' }, mosquito: { tier: 'seasonal9' } },
    });
    const addedMq = addedToLegacy.lineItems.find((l) => l.service === 'mosquito');
    expect(addedMq.legacyMosquitoWaterFlat).toBe(false);
    expect(addedMq.perVisit).toBe(freshMq.perVisit);
    expect(savedLegacyMosquitoWaterFlatSignal({ result: mapV1ToLegacyShape(addedToLegacy) })).toEqual({
      legacyMosquitoWaterFlat: false,
    });

    // Client-supplied stamp is stripped as server-owned identity field.
    const posted = { legacyMosquitoWaterFlat: true, homeSqFt: 2000 };
    sanitizeClientIdentityFields(posted);
    expect(posted.legacyMosquitoWaterFlat).toBeUndefined();
  });
});
