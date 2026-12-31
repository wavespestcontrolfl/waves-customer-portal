// A new home whose satellite picture is older than the house: the lawn is read off the county's newer photo, as a
// suggested size only (GATE_COUNTY_PHOTO_LAWN). Runs the real lookup; only the network, cache and county roll are faked.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../models/db', () => jest.fn(() => { throw new Error('no database in this test'); }));
jest.mock('../services/property-lookup/lookup-cache', () => ({
  getVerifiedOverrides: jest.fn(async () => null),
  getCachedLookup: jest.fn(async () => null),
  applyVerifiedOverrides: jest.fn((record) => record),
  attachCountyPhotoLawnToCachedLookup: jest.fn(async () => {}),
  getStoredCountyPhotoLawn: jest.fn(async () => undefined),
}));
jest.mock('../services/property-lookup/fema-nfhl', () => ({ lookupFloodZoneByPoint: jest.fn(async () => null) }));
let mockRecord;
jest.mock('../services/property-lookup/ai-property-lookup', () => ({
  ...jest.requireActual('../services/property-lookup/ai-property-lookup'),
  lookupPropertyFromAITrio: jest.fn(async () => mockRecord),
  lookupStoriesEvidenceFromAI: jest.fn(async () => null),
}));

const sharp = require('sharp');
const lookupCache = require('../services/property-lookup/lookup-cache');
const { performPropertyLookup, buildEnrichedProfile, needsTurfManualConfirmation } = require('../routes/property-lookup-v2');
const { publicEnrichedProfile } = require('../routes/public-property-lookup')._test;
const { COUNTY_IMAGERY } = require('../services/roof-imagery-geometry');

const ADDRESS = '200 Example Way, Bradenton, FL 34203';
const PHOTO_YEAR = COUNTY_IMAGERY.manatee.year;
const LAT = 27.4;
const LNG = -82.4;
const SEEN = {
  propertyUse: 'RESIDENTIAL', structureAttachment: 'DETACHED', sharedWallCount: 0,
  pool: 'NO', poolCage: 'NO', poolCageSize: 'NONE', largeDriveway: 'NO',
  shrubDensity: 'LIGHT', treeDensity: 'LIGHT', landscapeComplexity: 'SIMPLE',
  estimatedTurfSf: 3200, estimatedBedAreaSf: 300, estimatedPalmCount: 2,
  estimatedTreeCount: 1, outbuildingCount: 0, confidenceScore: 90,
  imperviousSurfacePercent: 45, shadeCoveragePercent: 5, nearWater: 'NONE',
  overallPestPressureEstimate: 'LOW', analysisNotes: '',
};
const BARE = { ...SEEN, estimatedTurfSf: 0, estimatedBedAreaSf: 0, imperviousSurfacePercent: 0 };
const KEYS = ['GOOGLE_MAPS_API_KEY', 'GEMINI_API_KEY', 'OPENAI_API_KEY', 'GATE_COUNTY_PHOTO_LAWN', 'GATE_MANATEE_PIXEL_TURF_LIVE', 'GATE_LLM_CALL_LEDGER', 'GATE_LLM_DISPATCH_METRICS'];
const savedEnv = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
const savedFetch = global.fetch;
let photo;
let reads;
let countyRequests;

function newHome(yearBuilt = PHOTO_YEAR - 1) {
  const d = 0.00012;
  return {
    squareFootage: 1827, lotSize: 6275, propertyType: 'Single Family', stories: 1, yearBuilt, county: 'Manatee',
    _source: 'county', _storiesSource: 'county',
    _fieldEvidence: Object.fromEntries(['lotSize', 'squareFootage', 'yearBuilt', 'propertyType'].map((f) => [f, { sourceType: 'county' }])),
    _parcel: {
      county: 'Manatee', yearBuilt, polygonAreaSqft: 6275,
      polygon: [[[LNG - d, LAT - d], [LNG + d, LAT - d], [LNG + d, LAT + d], [LNG - d, LAT + d], [LNG - d, LAT - d]]],
    },
  };
}

function mockNetwork({ satellite = BARE, county = SEEN, countyUp = true } = {}) {
  global.fetch = jest.fn(async (url, options) => {
    const target = String(url);
    if (target.includes('/geocode/')) {
      return { ok: true, json: async () => ({ status: 'OK', results: [{ formatted_address: ADDRESS, types: ['street_address'], geometry: { location: { lat: LAT, lng: LNG }, location_type: 'ROOFTOP' } }] }) };
    }
    if (target.includes('staticmap')) return { ok: true, arrayBuffer: async () => Buffer.from('satellite') };
    if (target.startsWith(COUNTY_IMAGERY.manatee.exportUrl)) {
      countyRequests += 1;
      return countyUp ? new Response(photo, { headers: { 'content-type': 'image/jpeg' } }) : new Response('', { status: 503 });
    }
    if (target.includes('generativelanguage.googleapis.com')) {
      const body = JSON.parse(options.body);
      reads.push(body);
      const answer = reads.length === 1 ? satellite : county;
      return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(answer) }] }, finishReason: 'STOP' }] }) };
    }
    throw new Error('unexpected request');
  });
}

const lookup = (options) => performPropertyLookup(ADDRESS, { persist: false, prioritizeAccuracy: true, ...options });

beforeAll(async () => {
  const noise = Buffer.from(Array.from({ length: 256 * 256 * 3 }, (_, i) => (i * 7919) % 256));
  photo = await sharp(noise, { raw: { width: 256, height: 256, channels: 3 } }).jpeg().toBuffer();
});
beforeEach(() => {
  for (const key of KEYS) delete process.env[key];
  Object.assign(process.env, { GOOGLE_MAPS_API_KEY: 'test', GEMINI_API_KEY: 'test', GATE_COUNTY_PHOTO_LAWN: 'true' });
  mockRecord = newHome();
  reads = [];
  countyRequests = 0;
});
afterEach(() => {
  global.fetch = savedFetch;
  for (const key of KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]; else process.env[key] = savedEnv[key];
  }
});

test('suggests the county photo lawn, and lawn pricing still waits for a person', async () => {
  mockNetwork();
  const { enriched, propertyRecord, aiAnalysis } = await lookup();
  expect(reads.length).toBe(2);
  expect(JSON.stringify(reads[1]).includes('outlined in RED')).toBe(true);
  expect(enriched.countyPhotoLawn).toMatchObject({ turfSf: 3200, flown: COUNTY_IMAGERY.manatee.flown });
  expect(enriched.estimatedTurfSf).toBe(0);
  expect(enriched.turfObservation).toBe('unobservable');
  expect(needsTurfManualConfirmation(enriched, ['LAWN'])).toMatchObject({ field: 'measuredTurfSf' });
  expect(publicEnrichedProfile(enriched)).not.toHaveProperty('countyPhotoLawn');
  // Turning the switch off hides a saved reading at once.
  delete process.env.GATE_COUNTY_PHOTO_LAWN;
  expect(buildEnrichedProfile(propertyRecord, aiAnalysis, LAT, LNG).countyPhotoLawn).toBeUndefined();
});

test.each([
  ['the switch is off', () => { process.env.GATE_COUNTY_PHOTO_LAWN = '1'; }, {}],
  ['the home was built in the year of the photo', () => { mockRecord = newHome(PHOTO_YEAR); }, {}],
  ['the satellite picture shows the home', () => {}, { satellite: SEEN }],
  ['the county has no lot line', () => { delete mockRecord._parcel.polygon; }, {}],
  ['a website visitor is waiting', () => {}, {}, { prioritizeAccuracy: false }],
])('pays for no second read when %s', async (_why, arrange, network, options = {}) => {
  arrange();
  mockNetwork(network);
  const { enriched } = await lookup(options);
  expect(reads.length).toBe(1);
  expect(countyRequests).toBe(0);
  expect(enriched.countyPhotoLawn).toBeUndefined();
});

test('pays for no second read when the county photos do not load', async () => {
  mockNetwork({ countyUp: false });
  const { enriched } = await lookup();
  expect(reads.length).toBe(1);
  expect(enriched.countyPhotoLawn).toBeUndefined();
  expect(enriched.turfObservation).toBe('unobservable');
});

test.each([
  ['still shows bare dirt', BARE],
  ['shows a roof but no lawn yet', { ...SEEN, estimatedTurfSf: 0 }],
  ['reads a lawn as big as the lot', { ...SEEN, estimatedTurfSf: 6275 }],
  ['is a low-confidence read', { ...SEEN, confidenceScore: 40 }],
])('keeps the lot estimate when the county photo %s', async (_why, county) => {
  mockNetwork({ county });
  const { enriched } = await lookup();
  expect(reads.length).toBe(2);
  expect(enriched.countyPhotoLawn).toBeUndefined();
  expect(enriched.turfFallbackPreviewSf).toBeGreaterThan(0);
});

describe('a fresh lookup that replaces a saved one', () => {
  const photos = COUNTY_IMAGERY.manatee.source;
  afterEach(() => lookupCache.getStoredCountyPhotoLawn.mockReset());

  test.each([
    ['a size', { turfSf: 3100, source: photos }, {}],
    ['no lawn', { turfSf: null, source: photos }, {}],
    ['a size, when the website asks', { turfSf: 3100, source: photos }, { prioritizeAccuracy: false }],
  ])('keeps the reading of the same photos instead of paying again: %s', async (_what, reading, options) => {
    lookupCache.getStoredCountyPhotoLawn.mockResolvedValue(reading);
    mockNetwork();
    const { propertyRecord } = await lookup({ refresh: true, ...options });
    expect(propertyRecord._countyPhotoLawn).toEqual(reading);
    expect(reads.length).toBe(1);
  });

  test.each([
    ['the switch is off', () => { delete process.env.GATE_COUNTY_PHOTO_LAWN; }, {}],
    ['the satellite picture shows the home this time', () => {}, { satellite: SEEN }],
  ])('keeps the reading but does not show it when %s', async (_why, arrange, network) => {
    const reading = { turfSf: 3100, source: photos };
    lookupCache.getStoredCountyPhotoLawn.mockResolvedValue(reading);
    arrange();
    mockNetwork(network);
    const { propertyRecord, enriched } = await lookup({ refresh: true });
    expect(propertyRecord._countyPhotoLawn).toEqual(reading);
    expect(enriched.countyPhotoLawn).toBeUndefined();
    expect(reads.length).toBe(1);
  });

  test('reads newer photos again', async () => {
    lookupCache.getStoredCountyPhotoLawn.mockResolvedValue({ turfSf: 3100, source: 'older_photos' });
    mockNetwork();
    expect((await lookup({ refresh: true })).enriched.countyPhotoLawn.turfSf).toBe(3200);
  });

  test('does not pay when the saved lookup cannot be checked', async () => {
    lookupCache.getStoredCountyPhotoLawn.mockRejectedValue(new Error('database down'));
    mockNetwork();
    expect((await lookup({ refresh: true })).enriched.countyPhotoLawn).toBeUndefined();
    expect(reads.length).toBe(1);
  });
});

describe('a lookup saved without a county reading', () => {
  const saved = (over) => ({
    property_record: { ...mockRecord, _floodZone: { zone: 'X' }, _waterGis: {}, _poolPermits: {}, _addressAudit: {} },
    ai_analysis: { ...BARE }, lat: LAT, lng: LNG, payload_attempt_id: 'attempt-1', data_saved_at: new Date(), ...over,
  });
  const open = (row, options) => {
    lookupCache.getCachedLookup.mockResolvedValue(row);
    return performPropertyLookup(ADDRESS, { prioritizeAccuracy: true, ...options });
  };
  beforeEach(() => {
    lookupCache.attachCountyPhotoLawnToCachedLookup.mockClear();
    mockNetwork({ satellite: SEEN });
  });
  afterEach(() => lookupCache.getCachedLookup.mockResolvedValue(null));

  test('is read once when staff open it, and saved', async () => {
    const row = saved();
    expect((await open(row)).enriched).toMatchObject({ countyPhotoLawn: { turfSf: 3200 }, estimatedTurfSf: 0, turfObservation: 'unobservable' });
    expect((await open(row)).enriched.countyPhotoLawn.turfSf).toBe(3200);
    expect(reads.length).toBe(1);
    expect(lookupCache.attachCountyPhotoLawnToCachedLookup.mock.calls).toEqual([
      [ADDRESS, expect.objectContaining({ turfSf: 3200 }), expect.objectContaining({ attemptId: 'attempt-1' })],
    ]);
  });

  test('is not paid for twice when the county photo is bare too', async () => {
    mockNetwork({ satellite: BARE });
    const row = saved();
    await open(row);
    expect((await open(row)).enriched.countyPhotoLawn).toBeUndefined();
    expect(reads.length).toBe(1);
  });

  test.each([
    ['the website asks', {}, { prioritizeAccuracy: false }],
    ['only a saved copy is wanted', {}, { cacheOnly: true }],
    ['the lawn was already measured', { verified_overrides: { measuredTurfSf: { value: 3000 } } }, {}],
  ])('is not read when %s', async (_why, row, options) => {
    await open(saved(row), options);
    expect(reads.length).toBe(0);
    expect(countyRequests).toBe(0);
  });
});
