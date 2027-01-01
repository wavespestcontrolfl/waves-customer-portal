/** The county's first-floor size: reading it, keeping it, and pricing on it. No network; every home is made up. */
jest.mock('../services/property-lookup/lookup-cache', () => ({ attachCountyWallsToCachedLookup: jest.fn().mockResolvedValue() }));
jest.mock('../services/exclusion-starter-footprint', () => ({ fetchStarterFootprint: jest.fn().mockResolvedValue(null) }));
const { attachCountyWallsToCachedLookup: save } = require('../services/property-lookup/lookup-cache');
const { fetchStarterFootprint } = require('../services/exclusion-starter-footprint');
const { manateeFirstFloor, sarasotaFirstFloor } = require('../services/property-lookup/county-first-floor');
const { withCountyDrawing } = require('../services/property-lookup/termite-bait-walls');
const { lookupOptionsFor } = require('../services/property-lookup/lookup-callers');
const { generateEstimate } = require('../services/pricing-engine');
const { translateV2CallToV1Input } = require('../routes/property-lookup-v2');

const row = (ID, LLINE, DESCRIB, AREA, more = {}) => ({ PARID: 'P1', CARD: '1', ID, LLINE, DESCRIB, AREA: String(AREA), VECT: 'A1A0CU40R50D40L50', TYPE: 'D', ...more });
// 1,000 on both floors, 150 more downstairs and a 450 room over the garage: 2,600 in all, 1,150 of it on the ground.
const DRAWING = [
  row(1, '0', '', 1000), row(2, '1', 'ATTACHED GARAGE', 450), row(3, '1', 'BASE ONE STORY ADDITION', 450),
  row(4, '2', 'BASE +ONE STORY ADDN', 150), row(5, '2', 'BALCONY', 150), row(6, '1', 'CAGE 1 STORY', 800, { TYPE: 'O' }),
];

describe('Manatee', () => {
  test('a room over the garage is upstairs; an addition on the ground, with a balcony over it, is not', () => {
    expect(manateeFirstFloor(DRAWING, 2600, 1600)).toBe(1150);
  });
  test('a one-story home is its whole living area', () => expect(manateeFirstFloor([row(1, '0', '', 2000)], 2000, 2000)).toBe(2000));
  test.each([
    ['the floors do not add up', DRAWING, 3300],
    ['there are two buildings', [...DRAWING, row(7, '0', '', 500, { CARD: '2' })], 2600],
    ['there are two main sections', [...DRAWING, row(7, '5', '', 500)], 2600],
    ['a living section stands alone', [...DRAWING, row(7, '5', 'BASE AREA-DETACHED', 20)], 2620],
    ['an area is unreadable', [row(1, '0', '', 'x')], 2000],
    ['there is no drawing', [], 2000],
  ])('no answer when %s', (_name, rows, living, underRoof = 1600) => expect(manateeFirstFloor(rows, living, underRoof)).toBeNull());
  test('no answer when the ground floor is not the county\'s own size with its garage and porches, or that size is missing', () => {
    expect(manateeFirstFloor(DRAWING, 2600, 2050)).toBeNull();
    expect(manateeFirstFloor(DRAWING, 2600, null)).toBeNull();
  });
});

describe('Sarasota', () => {
  const MAIN = { name: 'Main Living Area Res/Condo', area: 1444 };
  const UPPER = { name: 'Upper Living Area Res/Condo', area: 652 };
  test('the main floor, without the upper one', () => expect(sarasotaFirstFloor([MAIN, UPPER, { name: 'Att Garage Avg', area: 440 }], 2096)).toBe(1444));
  test('no answer with a lower floor, no main floor, or floors that do not add up', () => {
    expect(sarasotaFirstFloor([MAIN, UPPER, { name: 'Lower Living Area - Res/Condo', area: 300 }], 2396)).toBeNull();
    expect(sarasotaFirstFloor([UPPER], 652)).toBeNull();
    expect(sarasotaFirstFloor([MAIN, UPPER], 2600)).toBeNull();
  });
});

describe('the lookup', () => {
  const ADDRESS = '1 Test St, Bradenton, FL 34205';
  const PARCEL = { situsAddress: '1 TEST ST', situsCity: 'UNINCORPORATED', situsZip: '34205', county: 'Manatee', paoParcelId: 'P1', livingAreaSqft: 2600, firstFloorUnderRoofSqft: 1600, residentialUnits: 1, polygon: null };
  const home = (record = {}, enriched = {}) => ({
    propertyRecord: { propertyType: 'Single Family', _parcel: PARCEL, ...record },
    enriched: { propertyType: 'Single Family', aiConfidence: 90, homeSqFt: 2600, stories: 2, ...enriched },
    satellite: { lat: 27.4, lng: -82.5 }, aiAnalysis: {}, meta: { attemptId: 'A1', cachedAt: null },
  });
  const run = (result = home(), options = { countyFirstFloor: true }) => withCountyDrawing(ADDRESS, result, options);
  const STAMP = { sqFt: 1150, livingSqFt: 2600, stories: 2 };
  const realFetch = global.fetch;
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.GATE_COUNTY_FIRST_FLOOR = 'true';
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ cols: [], rows: DRAWING }) });
  });
  afterEach(() => { delete process.env.GATE_COUNTY_FIRST_FLOOR; global.fetch = realFetch; });

  test('the slab, attic and perimeter prefills stand on the same floor, and stay empty where the lookup left them empty', async () => {
    const split = { estimatedSlabSqFt: 1300, estimatedAtticSqFt: 1300, estimatedPerimeterLF: 195 };
    expect((await run(home({}, split))).enriched).toMatchObject({ estimatedSlabSqFt: 1150, estimatedAtticSqFt: 1150, estimatedPerimeterLF: 183 });
    const none = { estimatedSlabSqFt: null, estimatedAtticSqFt: null, estimatedPerimeterLF: null };
    expect((await run(home({}, none))).enriched).toMatchObject({ ...none, firstFloor: STAMP });
    process.env.GATE_COUNTY_FIRST_FLOOR = '';
    expect((await run(home({}, split))).enriched).toMatchObject(split);
  });

  test('leaves the first floor on the profile, keeps the drawing and asks for no roof', async () => {
    const { enriched } = await run();
    expect(enriched.firstFloor).toEqual(STAMP);
    expect(enriched).not.toHaveProperty('termiteBaitWalls');
    expect(save).toHaveBeenCalledWith(ADDRESS, expect.objectContaining({ parcelId: 'P1', firstFloorSqFt: 1150 }), expect.objectContaining({ replaces: null }));
    expect(fetchStarterFootprint).not.toHaveBeenCalled();
  });
  test('a kept drawing gains the floor once and keeps its walls, even one refused for walls', async () => {
    for (const kept of [{ parcelId: 'P1', ok: true, wallsFt: 180, aroundCageFt: null, photoFt: 190 }, { parcelId: 'P1', ok: false, reason: 'unknown_section' }]) {
      save.mockClear();
      expect((await run(home({ _countyWalls: kept }))).enriched.firstFloor).toEqual(STAMP);
      expect(save.mock.calls).toEqual([[ADDRESS, { ...kept, firstFloorSqFt: 1150 }, expect.objectContaining({ replaces: kept })]]);
    }
    global.fetch.mockClear();
    const done = home({ _countyWalls: { parcelId: 'P1', ok: false, reason: 'x', firstFloorSqFt: 1150 } });
    expect((await run(done, { countyFirstFloor: true, cacheOnly: true })).enriched.firstFloor).toEqual(STAMP);
    expect(global.fetch).not.toHaveBeenCalled();
  });
  test('a county that is down never costs a termite quote the walls it already had', async () => {
    process.env.GATE_TERMITE_COUNTY_WALLS = 'true';
    global.fetch = jest.fn().mockRejectedValue(new Error('down'));
    const kept = { parcelId: 'P1', ok: true, wallsFt: 180, aroundCageFt: null, photoFt: 190 };
    const { enriched } = await run(home({ _countyWalls: kept }), { countyFirstFloor: true, termiteBaitWalls: true });
    delete process.env.GATE_TERMITE_COUNTY_WALLS;
    expect(enriched.termiteBaitWalls.wallsFt).toBe(180);
    expect(enriched).not.toHaveProperty('firstFloor');
  });
  test.each([
    ['the gate is off', () => { delete process.env.GATE_COUNTY_FIRST_FLOOR; return run(); }],
    ['the caller did not declare it', () => run(home(), {})],
    ['the home size in use is not the county\'s', () => run(home({}, { homeSqFt: 2900 }))],
    ['the home is a townhome', () => run(home({}, { propertyType: 'Townhome' }))],
    ['a cache-only caller finds nothing kept', () => run(home(), { countyFirstFloor: true, cacheOnly: true })],
  ])('keeps the split, with no request, when %s', async (_name, ask) => {
    expect((await ask()).enriched).not.toHaveProperty('firstFloor');
    expect(global.fetch).not.toHaveBeenCalled();
  });
  describe('the ground under roof, for pest prices', () => {
    const ROOF = { livingSqFt: 2600, stories: 2, underRoofSqFt: 1600 };
    const sarasota = (stories, record = {}) => home(
      { _parcel: { ...PARCEL, county: 'Sarasota', firstFloorUnderRoofSqft: undefined, groundAreaSqft: 3400 }, ...record },
      { stories, storiesSource: 'ai' },
    );
    beforeEach(() => { delete process.env.GATE_COUNTY_FIRST_FLOOR; process.env.GATE_PEST_GARAGE_PORCH = 'true'; });
    afterEach(() => { delete process.env.GATE_PEST_GARAGE_PORCH; });

    test('comes with the parcel, with no request, even for a cache-only caller', async () => {
      expect((await run()).enriched.firstFloor).toEqual(ROOF);
      expect((await run(home(), { countyFirstFloor: true, cacheOnly: true })).enriched.firstFloor).toEqual(ROOF);
      expect(global.fetch).not.toHaveBeenCalled();
    });
    test('sits beside the drawn floor when both switches are on, and outlasts a county that is down', async () => {
      process.env.GATE_COUNTY_FIRST_FLOOR = 'true';
      expect((await run()).enriched.firstFloor).toEqual({ ...STAMP, underRoofSqFt: 1600 });
      global.fetch = jest.fn().mockRejectedValue(new Error('down'));
      expect((await run()).enriched.firstFloor).toEqual(ROOF);
    });
    test('Sarasota adds the upstairs in, so only a home on record with one floor counts', async () => {
      expect((await run(sarasota(1))).enriched.firstFloor).toEqual({ livingSqFt: 2600, stories: 1, underRoofSqFt: 3400 });
      expect((await run(sarasota(2))).enriched).not.toHaveProperty('firstFloor');
      expect((await run(sarasota(1, { _storiesEvidence: { basis: 'estimated' } }))).enriched).not.toHaveProperty('firstFloor');
      const guessed = sarasota(1);
      guessed.enriched.storiesSource = 'default';
      expect((await run(guessed)).enriched).not.toHaveProperty('firstFloor');
    });
    test.each([
      ['the gate is off', () => { delete process.env.GATE_PEST_GARAGE_PORCH; return run(); }],
      ['the caller did not declare it', () => run(home(), {})],
      ['the home size in use is not the county\'s', () => run(home({}, { homeSqFt: 2900 }))],
      ['the home is a townhome', () => run(home({}, { propertyType: 'Townhome' }))],
      ['the county has no number', () => run(home({ _parcel: { ...PARCEL, firstFloorUnderRoofSqft: null } }))],
    ])('is left out when %s', async (_name, ask) => {
      expect((await ask()).enriched).not.toHaveProperty('firstFloor');
    });
  });

  test('a caller may decline it, and one that is not declared cannot ask', () => {
    expect(lookupOptionsFor('public_quote', {}).countyFirstFloor).toBe(true);
    expect(lookupOptionsFor('public_quote', { countyFirstFloor: false })).not.toHaveProperty('countyFirstFloor');
    expect(lookupOptionsFor('property_service_areas', { countyFirstFloor: true })).not.toHaveProperty('countyFirstFloor');
  });
});

describe('the price', () => {
  const HOME = { homeSqFt: 3200, lotSqFt: 9000, stories: 2, propertyType: 'single_family', services: { pest: { frequency: 'quarterly' } } };
  const firstFloor = { sqFt: 2000, livingSqFt: 3200, stories: 2 };
  const pest = (more = {}) => generateEstimate({ ...HOME, ...more }).lineItems.find((line) => line.service === 'pest_control').perApp;
  const [split, real] = [pest(), pest({ homeSqFt: 2000, stories: 1 })];

  describe('with the garage and covered porches', () => {
    const roofed = { firstFloor: { livingSqFt: 3200, stories: 2, underRoofSqFt: 2500 } };
    const lines = (more = {}) => generateEstimate({ ...HOME, ...more }).lineItems;
    const ground = pest({ homeSqFt: 2500, stories: 1 });

    test('a pest visit takes the size step of all the ground under roof, with the drawn floor or without it', () => {
      expect(ground).toBeGreaterThan(real);
      expect(pest(roofed)).toBe(ground);
      expect(pest({ firstFloor: { ...roofed.firstFloor, sqFt: 2000 } })).toBe(ground);
      expect(pest({ ...roofed, footprint: 1600 })).toBe(ground); // the split the estimate tool sends along
    });
    test('a one-time visit follows the pest price, and nothing else moves', () => {
      const services = {
        pest: { frequency: 'quarterly', roachType: 'regular' }, oneTimePest: {}, lawn: { track: 'st_augustine', tier: 'enhanced' },
        mosquito: { tier: 'monthly12' }, termite: {}, rodentBait: {}, trenching: {}, germanRoach: {},
      };
      const [before, after] = [lines({ services }), lines({ services, ...roofed })];
      const moved = after.filter((line, i) => JSON.stringify([line.price, line.perApp, line.annual]) !== JSON.stringify([before[i].price, before[i].perApp, before[i].annual]));
      expect(after.length).toBeGreaterThan(5);
      expect(moved.map((line) => line.service).sort()).toEqual(['one_time_pest', 'pest_control']);
    });
    test.each([
      ['a home size typed over the lookup\'s', { homeSqFt: 3300 }],
      ['a story count typed over it', { stories: 1 }],
      ['a footprint someone measured', { footprint: 1900 }],
      ['a townhome', { propertyType: 'townhome' }],
      ['a commercial building', { isCommercial: true }],
      ['a number no home could have', { firstFloor: { ...roofed.firstFloor, underRoofSqFt: 6500 } }],
      ['a number smaller than the floor itself', { firstFloor: { ...roofed.firstFloor, underRoofSqFt: 900 } }],
    ])('is left out for %s', (_name, more) => {
      const priced = (input) => generateEstimate({ ...HOME, ...input }).lineItems.map((line) => [line.service, line.perApp]);
      expect(priced({ ...roofed, ...more })).toEqual(priced({ ...more, firstFloor: undefined }));
    });
  });

  test('a pest visit prices on the real first floor', () => {
    expect(real).toBeGreaterThan(split);
    expect(pest({ firstFloor })).toBe(real);
  });
  test('the even split the estimate tool sends along does not hide it; a footprint someone measured wins', () => {
    expect(pest({ firstFloor, footprintSqFt: 1600 })).toBe(real);
    expect(pest({ firstFloor, footprintSqFt: 1700 })).toBe(pest({ footprintSqFt: 1700 }));
  });
  test.each([
    ['a typed home size', { homeSqFt: 3400 }], ['a home size typed 50 sq ft larger', { homeSqFt: 3250 }], ['a typed story count', { stories: 1 }], ['a townhome', { propertyType: 'townhome' }],
    ['one unit', { unitScoped: true }], ['a size that is not under the whole home', { firstFloor: { ...firstFloor, sqFt: 3300 } }],
  ])('%s prices as it did before', (_name, more) => {
    expect(pest({ firstFloor, ...more })).toBe(pest({ ...more, firstFloor: undefined }));
  });
  test('a whole-home rodent seal is sized on it, a measured footprint or a size typed for the seal wins', () => {
    process.env.GATE_EXCLUSION_WHOLE_HOME = 'true';
    const seal = (more, exclusion = {}) => generateEstimate({
      ...HOME, homeSqFt: 4200, services: { exclusion: { pricingVersion: 'v2', sealScope: 'whole_home', simple: 1, ...exclusion } }, ...more,
    }).lineItems.find((line) => /exclusion/.test(line.service)).price;
    const floor = { firstFloor: { sqFt: 2800, livingSqFt: 4200, stories: 2 } };
    try {
      expect(seal({ footprintSqFt: 2800 })).toBeGreaterThan(seal({}));
      expect(seal(floor)).toBe(seal({ footprintSqFt: 2800 }));
      expect(seal({ ...floor, footprintSqFt: 2100 })).toBe(seal({ footprintSqFt: 2800 }));
      expect(seal({ ...floor, footprintSqFt: 2000 })).toBe(seal({ footprintSqFt: 2000 }));
      expect(seal(floor, { homeSqFt: 3000 })).toBe(seal({}, { homeSqFt: 3000 }));
      expect(seal({ ...floor, footprintUnknown: true })).toBe(seal({ footprintUnknown: true }));
    } finally { delete process.env.GATE_EXCLUSION_WHOLE_HOME; }
  });
  test('the visit is sized on the floor the quote was priced on', () => {
    const { extractEstimateSizing } = require('../services/property-sizing-sync');
    const sized = (more) => extractEstimateSizing({ engineInputs: { ...HOME, firstFloor, ...more } }).groundSqFt;
    expect(sized({})).toBe(2000);
    expect(sized({ footprintSqFt: 1600 })).toBe(2000);
    expect(sized({ footprintSqFt: 1700 })).toBe(1700);
  });
  test('the estimate tool\'s request carries it to the engine', () => {
    const profile = { homeSqFt: 3200, stories: 2, lotSqFt: 9000, footprint: 1600, propertyType: 'Single Family', firstFloor };
    expect(translateV2CallToV1Input(profile, ['PEST'], {})).toMatchObject({ firstFloor, footprintSqFt: 1600 });
  });
});
