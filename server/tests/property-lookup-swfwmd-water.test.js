'use strict';

const {
  lookupWaterGisByParcel,
  _private: swfwmdPrivate,
} = require('../services/property-lookup/swfwmd-water');
const {
  buildEnrichedProfile,
  translateV2CallToV1Input,
  _private: lookupPrivate,
} = require('../routes/property-lookup-v2');
const { _internals: publicQuoteInternals } = require('../routes/public-quote');
const { _private: customerPricingPrivate } = require('../services/customer-pricing-ai');
const { _private: { countyMeasurements } } = require('../services/lead-draft-measurements');
const { waterIsRecordBacked } = require('../services/lookup-confidence');
const { generateEstimate } = require('../services/pricing-engine/estimate-engine');

describe('swfwmd-water.js geometry, FLUCCS classification, and fail-open contract', () => {
  const originalFetch = global.fetch;
  let savedDisabled;

  beforeEach(() => {
    savedDisabled = process.env.SWFWMD_WATER_DISABLED;
    delete process.env.SWFWMD_WATER_DISABLED;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    if (savedDisabled === undefined) delete process.env.SWFWMD_WATER_DISABLED;
    else process.env.SWFWMD_WATER_DISABLED = savedDisabled;
  });

  test('buildSearchEnvelope expands residential parcel polygon by 50 ft and falls back to 75 ft point for missing or giant master parcels', () => {
    // ~100ft x 100ft lot in Sarasota
    const lotPolygon = [[
      [-82.5300, 27.3300],
      [-82.5297, 27.3300],
      [-82.5297, 27.3303],
      [-82.5300, 27.3303],
      [-82.5300, 27.3300],
    ]];
    const lotEnv = swfwmdPrivate.buildSearchEnvelope({ lat: 27.33015, lng: -82.52985, polygon: lotPolygon });
    expect(lotEnv.geometryMode).toBe('parcel_50ft');
    expect(lotEnv.bufferFt).toBe(50);
    expect(lotEnv.envelope.xmin).toBeLessThan(-82.5300);
    expect(lotEnv.envelope.xmax).toBeGreaterThan(-82.5297);
    expect(lotEnv.envelope.ymin).toBeLessThan(27.3300);
    expect(lotEnv.envelope.ymax).toBeGreaterThan(27.3303);

    // Giant 2,000ft condo/HOA master parcel falls back to +/-75ft point around geocoded unit
    const masterPolygon = [[
      [-82.535, 27.330],
      [-82.528, 27.330],
      [-82.528, 27.336],
      [-82.535, 27.336],
      [-82.535, 27.330],
    ]];
    const masterEnv = swfwmdPrivate.buildSearchEnvelope({ lat: 27.331, lng: -82.531, polygon: masterPolygon });
    expect(masterEnv.geometryMode).toBe('point_75ft');
    expect(masterEnv.bufferFt).toBe(75);

    // Missing polygon falls back to +/-75ft point
    const ptEnv = swfwmdPrivate.buildSearchEnvelope({ lat: 27.331, lng: -82.531, polygon: null });
    expect(ptEnv.geometryMode).toBe('point_75ft');
  });

  test('classifyFluccsWaterFeatures maps FLUCCS 5000-6999 with canal/bay > wetland > lake/pond priority', () => {
    expect(swfwmdPrivate.classifyFluccsWaterFeatures([])).toEqual({
      nearWater: false,
      waterProximity: 'NONE',
      waterDistance: 'NONE',
      fluccsCodes: [],
      descriptions: [],
    });

    // Pond/reservoir (5300) within 50 ft -> LAKE_ADJACENT / ADJACENT
    expect(swfwmdPrivate.classifyFluccsWaterFeatures([
      { attributes: { FLUCCSCODE: 5300, FLUCSDESC: 'RESERVOIRS' } },
    ])).toMatchObject({
      nearWater: true,
      waterProximity: 'LAKE_ADJACENT',
      waterDistance: 'ADJACENT',
      fluccsCodes: [5300],
    });

    // Pond + Marsh (5300 + 6410) -> WETLAND_ADJACENT
    expect(swfwmdPrivate.classifyFluccsWaterFeatures([
      { attributes: { FLUCCSCODE: 5300, FLUCSDESC: 'RESERVOIRS' } },
      { attributes: { FLUCCSCODE: 6410, FLUCSDESC: 'FRESHWATER MARSHES' } },
    ])).toMatchObject({
      nearWater: true,
      waterProximity: 'WETLAND_ADJACENT',
      waterDistance: 'ADJACENT',
      fluccsCodes: [5300, 6410],
    });

    // Bay/canal (5400 / 5100) beats wetland/pond -> CANAL_ADJACENT
    expect(swfwmdPrivate.classifyFluccsWaterFeatures([
      { attributes: { FLUCCSCODE: 6410, FLUCSDESC: 'FRESHWATER MARSHES' } },
      { attributes: { FLUCCSCODE: 5400, FLUCSDESC: 'BAYS AND ESTUARIES' } },
    ])).toMatchObject({
      nearWater: true,
      waterProximity: 'CANAL_ADJACENT',
      waterDistance: 'ADJACENT',
    });

    // Non-water FLUCCS codes ignored
    expect(swfwmdPrivate.classifyFluccsWaterFeatures([
      { attributes: { FLUCCSCODE: 1200, FLUCSDESC: 'RESIDENTIAL MEDIUM DENSITY' } },
    ]).nearWater).toBe(false);
  });

  test('lookupWaterGisByParcel returns checked hit/zero-hit, honors kill switch, and fails open on error', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        features: [{ attributes: { FLUCCSCODE: 5300, FLUCSDESC: 'RESERVOIRS' } }],
      }),
    });
    const hit = await lookupWaterGisByParcel({ lat: 27.40, lng: -82.40 });
    expect(hit).toMatchObject({
      checked: true,
      nearWater: true,
      waterProximity: 'LAKE_ADJACENT',
      waterDistance: 'ADJACENT',
      source: 'swfwmd_lulc_2023',
    });

    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ features: [] }),
    });
    const dry = await lookupWaterGisByParcel({ lat: 27.49, lng: -82.57 });
    expect(dry).toMatchObject({
      checked: true,
      nearWater: false,
      waterProximity: 'NONE',
      waterDistance: 'NONE',
      source: 'swfwmd_lulc_2023',
    });

    // Fail-open on network/HTTP error by default, rethrow when asked (canary)
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 503 });
    expect(await lookupWaterGisByParcel({ lat: 27.49, lng: -82.57 })).toBeNull();
    await expect(
      lookupWaterGisByParcel({ lat: 27.49, lng: -82.57 }, { rethrowErrors: true }),
    ).rejects.toThrow(/SWFWMD LULC 503/);

    // Kill switch skips network call
    process.env.SWFWMD_WATER_DISABLED = '1';
    global.fetch = jest.fn();
    expect(await lookupWaterGisByParcel({ lat: 27.49, lng: -82.57 })).toBeNull();
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

describe('water precedence (county_dock > swfwmd_gis > vision) and cross-channel Pest + Mosquito parity', () => {
  test('resolveEnrichedWaterSignals prioritizes county dock, then SWFWMD 50-ft GIS, then AI vision fallback', () => {
    const { resolveEnrichedWaterSignals } = lookupPrivate;

    // 1. County dock beats dry GIS and dry AI
    expect(resolveEnrichedWaterSignals(
      { hasDock: true, _waterGis: { checked: true, nearWater: false, waterProximity: 'NONE', waterDistance: 'NONE' } },
      { nearWater: 'NONE', waterDistance: 'NONE' },
    )).toEqual({
      waterProximity: 'CANAL_ADJACENT',
      waterDistance: 'ADJACENT',
      waterSource: 'county_dock',
    });

    // 2. Dry SWFWMD 50-ft GIS overrides noisy 500-ft AI retention-pond guess
    expect(resolveEnrichedWaterSignals(
      { _waterGis: { checked: true, nearWater: false, waterProximity: 'NONE', waterDistance: 'NONE' } },
      { nearWater: 'RETENTION_NEARBY', waterDistance: 'WITHIN_500FT' },
    )).toEqual({
      waterProximity: 'NONE',
      waterDistance: 'NONE',
      waterSource: 'swfwmd_gis',
    });

    // 3. Wet SWFWMD 50-ft GIS overrides missed AI read
    expect(resolveEnrichedWaterSignals(
      { _waterGis: { checked: true, nearWater: true, waterProximity: 'WETLAND_ADJACENT', waterDistance: 'ADJACENT' } },
      { nearWater: 'NONE', waterDistance: 'NONE' },
    )).toEqual({
      waterProximity: 'WETLAND_ADJACENT',
      waterDistance: 'ADJACENT',
      waterSource: 'swfwmd_gis',
    });

    // 4. Missing GIS (outage) falls back cleanly to AI vision
    expect(resolveEnrichedWaterSignals(
      {},
      { nearWater: 'LAKE_ADJACENT', waterDistance: 'ADJACENT' },
    )).toEqual({
      waterProximity: 'LAKE_ADJACENT',
      waterDistance: 'ADJACENT',
      waterSource: 'vision',
    });
  });

  test('buildEnrichedProfile exposes waterSource, waterGis, and record-backed provenance', () => {
    const wetProfile = buildEnrichedProfile(
      {
        squareFootage: 2000,
        lotSize: 10000,
        stories: 1,
        propertyType: 'Single Family',
        _waterGis: { checked: true, nearWater: true, waterProximity: 'LAKE_ADJACENT', waterDistance: 'ADJACENT', source: 'swfwmd_lulc_2023' },
      },
      { confidenceScore: 30, nearWater: 'NONE', waterDistance: 'NONE' },
      27.40,
      -82.40,
    );
    expect(wetProfile.nearWater).toBe('LAKE_ADJACENT');
    expect(wetProfile.waterDistance).toBe('ADJACENT');
    expect(wetProfile.waterSource).toBe('swfwmd_gis');
    expect(wetProfile._observed.nearWater).toBe(true);
    expect(waterIsRecordBacked(wetProfile)).toBe(true);

    const dryProfile = buildEnrichedProfile(
      {
        squareFootage: 2000,
        lotSize: 10000,
        stories: 1,
        propertyType: 'Single Family',
        _waterGis: { checked: true, nearWater: false, waterProximity: 'NONE', waterDistance: 'NONE', source: 'swfwmd_lulc_2023' },
      },
      { confidenceScore: 90, nearWater: 'RETENTION_NEARBY', waterDistance: 'WITHIN_500FT' },
      27.49,
      -82.57,
    );
    expect(dryProfile.nearWater).toBe('NONE');
    expect(dryProfile.waterDistance).toBe('NONE');
    expect(dryProfile.waterSource).toBe('swfwmd_gis');
    expect(dryProfile._observed.nearWater).toBe(true);
  });

  test('Website General Pest (+$3/visit) and Mosquito (+10%) match Admin and Portal on SWFWMD GIS parcels', async () => {
    const { websiteWaterSignals, websiteNearWaterBool } = publicQuoteInternals;

    // Waterfront GIS parcel (50 ft) -> Pest +$3/visit & Mosquito +10% on Website, Admin, and Portal
    const wetEnriched = buildEnrichedProfile(
      {
        squareFootage: 2000,
        lotSize: 10000,
        stories: 1,
        propertyType: 'Single Family',
        _waterGis: { checked: true, nearWater: true, waterProximity: 'LAKE_ADJACENT', waterDistance: 'ADJACENT', source: 'swfwmd_lulc_2023' },
      },
      { confidenceScore: 35, shrubDensity: 'MODERATE', treeDensity: 'LIGHT', landscapeComplexity: 'SIMPLE', nearWater: 'NONE' },
      27.40,
      -82.40,
    );
    const dryEnriched = buildEnrichedProfile(
      {
        squareFootage: 2000,
        lotSize: 10000,
        stories: 1,
        propertyType: 'Single Family',
        _waterGis: { checked: true, nearWater: false, waterProximity: 'NONE', waterDistance: 'NONE', source: 'swfwmd_lulc_2023' },
      },
      { confidenceScore: 90, shrubDensity: 'MODERATE', treeDensity: 'LIGHT', landscapeComplexity: 'SIMPLE', nearWater: 'RETENTION_NEARBY', waterDistance: 'WITHIN_500FT' },
      27.49,
      -82.57,
    );

    // Website helper resolves named SWFWMD enum and county dock to boolean nearWater
    expect(websiteNearWaterBool({}, wetEnriched)).toBe(true);
    expect(websiteNearWaterBool({ nearWater: 'YES' }, dryEnriched)).toBe(false); // server dry GIS beats client claim
    expect(websiteNearWaterBool({}, { hasDock: true })).toBe(true);
    expect(websiteNearWaterBool({ nearWater: 'YES' }, {})).toBe(true);
    expect(websiteNearWaterBool({ nearWater: 'NO' }, {})).toBe(false);

    // Price Pest + Mosquito via Website shape vs Admin vs Portal (note wetEnriched has low AI 35% — GIS still survives on Portal!)
    const webWet = generateEstimate({
      homeSqFt: 2000, lotSqFt: 10000, stories: 1, propertyType: 'single_family',
      features: { shrubs: 'moderate', trees: 'light', complexity: 'simple', nearWater: websiteNearWaterBool({}, wetEnriched) },
      ...websiteWaterSignals({}, wetEnriched),
      services: { pest: { frequency: 'quarterly' }, mosquito: { tier: 'seasonal9' } },
    });
    const webDry = generateEstimate({
      homeSqFt: 2000, lotSqFt: 10000, stories: 1, propertyType: 'single_family',
      features: { shrubs: 'moderate', trees: 'light', complexity: 'simple', nearWater: websiteNearWaterBool({}, dryEnriched) },
      ...websiteWaterSignals({}, dryEnriched),
      services: { pest: { frequency: 'quarterly' }, mosquito: { tier: 'seasonal9' } },
    });

    const adminWet = generateEstimate(translateV2CallToV1Input(
      { ...wetEnriched, nearWater: 'YES', treeDensity: 'LIGHT', landscapeComplexity: 'SIMPLE', shrubDensity: 'MODERATE' },
      ['PEST', 'MOSQUITO'],
      { pestFreq: 4, mosquitoProgram: 'seasonal9' },
    ));
    const adminDry = generateEstimate(translateV2CallToV1Input(
      { ...dryEnriched, nearWater: 'NO', treeDensity: 'LIGHT', landscapeComplexity: 'SIMPLE', shrubDensity: 'MODERATE' },
      ['PEST', 'MOSQUITO'],
      { pestFreq: 4, mosquitoProgram: 'seasonal9' },
    ));

    const portalWetCtx = await customerPricingPrivate.resolvePropertyContext({
      customer: { id: 'cust-gis-wet', address_line1: '100 Lake Ct', city: 'Sarasota', state: 'FL', zip: '34236' },
      turfProfile: null,
      propertyLookup: async () => ({ enriched: wetEnriched }),
    });
    expect(portalWetCtx.propertyInput.features.nearWater).toBe(true);
    expect(portalWetCtx.propertyInput.waterProximity).toBe('LAKE_ADJACENT');
    expect(portalWetCtx.propertyInput.waterDistance).toBe('ADJACENT');

    // Lead draft countyMeasurements also preserves GIS water even at low AI confidence (35%)
    const leadWet = countyMeasurements({
      propertyRecord: {
        formattedAddress: '100 Lake Ct, Sarasota, FL 34236',
        squareFootage: 2000,
        lotSize: 10000,
        stories: 1,
        propertyType: 'Single Family',
        _source: 'county',
        _parcel: { county: 'Sarasota', parcelId: '0000000001', lotSqft: 10000 },
        _fieldEvidence: {
          squareFootage: { sourceType: 'county', fieldVerify: false },
          lotSize: { sourceType: 'county', fieldVerify: false },
        },
      },
      enriched: wetEnriched,
      aiAnalysis: { aiDivergences: [] },
    });
    expect(leadWet.features.nearWater).toBe(true);

    const pestRate = (est) => est.lineItems.find((l) => l.service === 'pest_control').basePrice;
    const mqRate = (est) => est.lineItems.find((l) => l.service === 'mosquito').perVisit;
    expect(pestRate(webWet)).toBe(pestRate(adminWet));
    expect(pestRate(webDry)).toBe(pestRate(adminDry));
    expect(pestRate(webWet) - pestRate(webDry)).toBe(3);
    expect(mqRate(webWet)).toBe(mqRate(adminWet));
    expect(mqRate(webDry)).toBe(mqRate(adminDry));
    expect(mqRate(webWet)).toBeGreaterThan(mqRate(webDry));
  });
});
