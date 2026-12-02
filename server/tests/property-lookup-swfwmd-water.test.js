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

  test('buildSearchGeometry sends true parcel polygon + 50 ft distance and falls back to 75 ft point for missing, degenerate, or giant master parcels', () => {
    // Rotated diamond residential lot (~140ft across, intentionally unclosed ring to verify auto-close)
    const diamondPolygon = [[
      [-82.5300, 27.3302],
      [-82.5298, 27.3304],
      [-82.5296, 27.3302],
      [-82.5298, 27.3300],
    ]];
    const lotGeom = swfwmdPrivate.buildSearchGeometry({ lat: 27.3302, lng: -82.5298, polygon: diamondPolygon });
    expect(lotGeom.geometryMode).toBe('parcel_50ft');
    expect(lotGeom.geometryType).toBe('esriGeometryPolygon');
    expect(lotGeom.distanceFt).toBe(50);
    expect(lotGeom.bufferFt).toBe(50);
    expect(lotGeom.geometry.rings).toHaveLength(1);
    expect(lotGeom.geometry.rings[0]).toHaveLength(5);
    expect(lotGeom.geometry.rings[0][4]).toEqual([-82.5300, 27.3302]);

    // Degenerate collinear polygon falls back to 75 ft point buffer
    const collinear = [[
      [-82.5300, 27.3300],
      [-82.5299, 27.3301],
      [-82.5298, 27.3302],
    ]];
    const degenGeom = swfwmdPrivate.buildSearchGeometry({ lat: 27.3301, lng: -82.5299, polygon: collinear });
    expect(degenGeom.geometryMode).toBe('point_75ft');
    expect(degenGeom.geometryType).toBe('esriGeometryPoint');
    expect(degenGeom.distanceFt).toBe(75);

    // Giant 2,000ft condo/HOA master parcel falls back to 75ft point around geocoded unit
    const masterPolygon = [[
      [-82.535, 27.330],
      [-82.528, 27.330],
      [-82.528, 27.336],
      [-82.535, 27.336],
      [-82.535, 27.330],
    ]];
    const masterGeom = swfwmdPrivate.buildSearchGeometry({ lat: 27.331, lng: -82.531, polygon: masterPolygon });
    expect(masterGeom.geometryMode).toBe('point_75ft');
    expect(masterGeom.geometryType).toBe('esriGeometryPoint');
    expect(masterGeom.distanceFt).toBe(75);
    expect(masterGeom.geometry).toEqual({ x: -82.531, y: 27.331, spatialReference: { wkid: 4326 } });

    // Missing polygon falls back to 75ft point
    const ptGeom = swfwmdPrivate.buildSearchGeometry({ lat: 27.331, lng: -82.531, polygon: null });
    expect(ptGeom.geometryMode).toBe('point_75ft');
    expect(ptGeom.geometryType).toBe('esriGeometryPoint');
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

  test('lookupWaterGisByParcel sends POST polygon/point distance queries, honors kill switch, and fails open on error', async () => {
    const diamond = [[
      [-82.5300, 27.3302],
      [-82.5298, 27.3304],
      [-82.5296, 27.3302],
      [-82.5298, 27.3300],
      [-82.5300, 27.3302],
    ]];
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        features: [{ attributes: { FLUCCSCODE: 5300, FLUCSDESC: 'RESERVOIRS' } }],
      }),
    });
    const hit = await lookupWaterGisByParcel({ lat: 27.3302, lng: -82.5298, polygon: diamond });
    expect(hit).toMatchObject({
      checked: true,
      nearWater: true,
      waterProximity: 'LAKE_ADJACENT',
      waterDistance: 'ADJACENT',
      geometryMode: 'parcel_50ft',
      source: 'swfwmd_lulc_2023',
    });
    const [reqUrl, reqOpts] = global.fetch.mock.calls[0];
    expect(reqUrl).toMatch(/LandUseLandCoverPost2014\/MapServer\/3\/query$/);
    expect(reqOpts.method).toBe('POST');
    const bodyParams = new URLSearchParams(reqOpts.body);
    expect(bodyParams.get('geometryType')).toBe('esriGeometryPolygon');
    expect(bodyParams.get('distance')).toBe('50');
    expect(bodyParams.get('units')).toBe('esriSRUnit_Foot');
    expect(bodyParams.get('returnGeometry')).toBe('false');
    expect(JSON.parse(bodyParams.get('geometry')).rings).toEqual(diamond);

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
      geometryMode: 'point_75ft',
      source: 'swfwmd_lulc_2023',
    });
    const ptParams = new URLSearchParams(global.fetch.mock.calls[0][1].body);
    expect(ptParams.get('geometryType')).toBe('esriGeometryPoint');
    expect(ptParams.get('distance')).toBe('75');
    expect(ptParams.get('units')).toBe('esriSRUnit_Foot');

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
