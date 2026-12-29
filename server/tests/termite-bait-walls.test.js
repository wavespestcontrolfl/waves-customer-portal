/** Reading the county drawing after a lookup: gate, callers, caching, failures. No network; every home is made up. */
jest.mock('../services/property-lookup/lookup-cache', () => ({ attachCountyWallsToCachedLookup: jest.fn().mockResolvedValue() }));
jest.mock('../services/exclusion-starter-footprint', () => ({ fetchStarterFootprint: jest.fn() }));
const { attachCountyWallsToCachedLookup: save } = require('../services/property-lookup/lookup-cache');
const { fetchStarterFootprint } = require('../services/exclusion-starter-footprint');
const { withTermiteBaitWalls, countyWallsForVisit } = require('../services/property-lookup/termite-bait-walls');
const { lookupOptionsFor } = require('../services/property-lookup/lookup-callers');

const ADDRESS = '1 Test St, Bradenton, FL 34205';
const ROW = { PARID: 'P1', CARD: '1', DESCRIB: '', VECT: 'A1A0CU40R50D40L50', AREA: '2000' };
// A lot of about 40 x 44 m around the home's point, and a roof in the middle of the 60 m photo.
const LOT = [[[-82.5002, 27.3998], [-82.5002, 27.4002], [-82.4998, 27.4002], [-82.4998, 27.3998], [-82.5002, 27.3998]]];
const PARCEL = { situsAddress: '1 TEST ST', situsCity: 'UNINCORPORATED', situsZip: '34205', county: 'Manatee', paoParcelId: 'P1', livingAreaSqft: 1800, residentialUnits: 1, polygon: LOT };
const roofAt = (x, y) => [{ x, y }, { x: x + 0.2, y }, { x: x + 0.2, y: y + 0.2 }, { x, y: y + 0.2 }, { x, y }];
const home = (record = {}, enriched = {}) => ({
  propertyRecord: { propertyType: 'Single Family', _parcel: PARCEL, ...record },
  enriched: { propertyType: 'Single Family', aiConfidence: 90, pool: 'YES', ...enriched },
  satellite: { lat: 27.4, lng: -82.5 },
  aiAnalysis: { poolCage: 'YES' },
  meta: { attemptId: 'A1', cachedAt: null },
});
// What a write names: the drawing it completes, and the lookup row it was measured for.
const over = (replaces) => ({ replaces, attemptId: 'A1', dataSavedAt: null });
// Two photo readers that gave different answers about shared walls.
const readers = (second) => ({
  poolCage: 'YES', structureAttachment: 'DETACHED',
  aiDivergences: [{ field: 'structureAttachment', primary: 'a', a: 'DETACHED', b: second }],
});
const answer = (rows) => ({ ok: true, json: async () => JSON.stringify({ cols: [], rows }) });
const run = (result = home(), options = { termiteBaitWalls: true }) => withTermiteBaitWalls(ADDRESS, result, options);
const STAMP = { wallsFt: 180, aroundCageFt: null, photoFt: 190, cageSeen: true, livingSqFt: 1800 };
const realFetch = global.fetch;

beforeEach(() => {
  jest.clearAllMocks();
  process.env.GATE_TERMITE_COUNTY_WALLS = 'true';
  global.fetch = jest.fn().mockResolvedValue(answer([ROW]));
  fetchStarterFootprint.mockResolvedValue({ perimeterFt: 190, points: roofAt(0.4, 0.4) });
});
afterAll(() => { delete process.env.GATE_TERMITE_COUNTY_WALLS; global.fetch = realFetch; });

test('a detached Manatee home is measured once and kept by parcel', async () => {
  const result = await run();
  expect(result.enriched.termiteBaitWalls).toEqual(STAMP);
  expect(global.fetch).toHaveBeenCalledTimes(1);
  // The drawing first, then the same drawing with its photo.
  const drawing = expect.objectContaining({ parcelId: 'P1', ok: true, wallsFt: 180, photoFt: null });
  expect(save.mock.calls).toEqual([[ADDRESS, drawing, over(null)], [ADDRESS, expect.objectContaining({ wallsFt: 180, photoFt: 190 }), over(drawing)]]);
});

test('a kept measurement is used with no request, for a cache-only caller too', async () => {
  const kept = { _countyWalls: { parcelId: 'P1', ok: true, wallsFt: 180, aroundCageFt: null, photoFt: 190 } };
  expect((await run(home(kept))).enriched.termiteBaitWalls).toEqual(STAMP);
  expect((await run(home(kept), { termiteBaitWalls: true, cacheOnly: true })).enriched.termiteBaitWalls).toEqual(STAMP);
  expect(global.fetch).not.toHaveBeenCalled();
});

test.each([
  ['the gate is off', () => { process.env.GATE_TERMITE_COUNTY_WALLS = 'false'; return run(); }],
  ['the caller did not declare it', () => run(home(), {})],
  ['a cache-only caller finds nothing kept', () => run(home(), { termiteBaitWalls: true, cacheOnly: true })],
  ['a kept drawing was already refused', () => run(home({ _countyWalls: { parcelId: 'P1', ok: false, reason: 'unknown_section' } }))],
  ['the home is a townhome', () => run(home({}, { propertyType: 'Townhome' }))],
  ['the home is one unit', () => run(home({}, { residentialUnitLookup: true }))],
  ['the address may be the wrong house', () => run(home({}, { fieldVerifyFlags: [{ field: 'address', priority: 'HIGH' }] }))],
  ['the photo shows a shared wall', () => run({ ...home(), aiAnalysis: { structureAttachment: 'ATTACHED_INTERIOR' } })],
  ['the photo counts a shared wall', () => run({ ...home(), aiAnalysis: { structureAttachment: 'UNKNOWN', sharedWallCount: 1 } })],
  ['one of two photo readers sees one', () => run({ ...home(), aiAnalysis: readers('ATTACHED_END') })],
  ['the home type is a guess', () => run(home({}, { _observed: { propertyType: false } }))],
  ['the lot is on another street with that house number', () => run(home({ _parcel: { ...PARCEL, situsAddress: '1 TEST ST E' } }))],
  ['the lot is in another ZIP', () => run(home({ _parcel: { ...PARCEL, situsZip: '34219' } }))],
  ['the typed ZIP has no comma before its state', () => withTermiteBaitWalls('1 Test St, Bradenton FL 34219', home(), { termiteBaitWalls: true })],
  ['the lot has no ZIP', () => run(home({ _parcel: { ...PARCEL, situsZip: null } }))],
  ['the lot is one unit', () => run(home({ _parcel: { ...PARCEL, situsAddress: '1 TEST ST UNIT 2' } }))],
  ['the lot has no address', () => run(home({ _parcel: { ...PARCEL, situsAddress: null } }))],
  ['the address has a bare unit of its own', () => withTermiteBaitWalls('1 Test St, 2B, Bradenton, FL 34205', home(), { termiteBaitWalls: true })],
  ['the address has a bare unit where its city goes', () => withTermiteBaitWalls('1 Test St, 2B, FL 34205', home(), { termiteBaitWalls: true })],
  ['the quote is for one unit', () => withTermiteBaitWalls('1 Test St Apt 2, Bradenton, FL 34205', home(), { termiteBaitWalls: true })],
  ['several addresses share the parcel', () => run(home({}, { multiSitusMasterParcel: true }))],
  ['the property is commercial', () => run(home({}, { isCommercial: true }))],
  ['the county is another one', () => run(home({ _parcel: { ...PARCEL, county: 'Charlotte' } }))],
  ['the county counts two homes on the lot', () => run(home({ _parcel: { ...PARCEL, residentialUnits: 2 } }))],
  ['the county does not say how many homes', () => run(home({ _parcel: { ...PARCEL, residentialUnits: null } }))],
  ['the lot has two buildings', () => run(home({ _parcel: { ...PARCEL, buildingCount: 2 } }))],
])('nothing is asked or added when %s', async (_name, act) => {
  expect((await act()).enriched).not.toHaveProperty('termiteBaitWalls');
  expect(global.fetch).not.toHaveBeenCalled();
});

test.each([
  ['the county site is down', () => Promise.reject(new Error('timeout'))],
  ['the county answers with an error page', async () => ({ ok: false, status: 503 })],
  ['the drawing is for another parcel', async () => answer([{ ...ROW, PARID: 'P2' }])],
])('the formula stays and nothing is kept when %s', async (_name, reply) => {
  global.fetch = jest.fn(reply);
  expect((await run()).enriched).not.toHaveProperty('termiteBaitWalls');
  expect(save).not.toHaveBeenCalled();
});

test('a drawing that does not check out keeps the formula and is not asked for again', async () => {
  global.fetch.mockResolvedValue(answer([{ ...ROW, AREA: '2600' }]));
  expect((await run()).enriched).not.toHaveProperty('termiteBaitWalls');
  expect(save).toHaveBeenCalledWith(ADDRESS, { parcelId: 'P1', ok: false, reason: 'section_area_mismatch', photoFt: null }, over(null));
});

test('a missing photo is tried again later without asking the county again', async () => {
  const kept = { _countyWalls: { parcelId: 'P1', ok: true, wallsFt: 180, aroundCageFt: null, photoFt: null } };
  expect((await run(home(kept))).enriched.termiteBaitWalls.photoFt).toBe(190);
  expect(global.fetch).not.toHaveBeenCalled();
});

test.each([
  ['the roof found is on the next lot', () => fetchStarterFootprint.mockResolvedValue({ perimeterFt: 190, points: roofAt(0.8, 0.4) }), home()],
  ['most of the roof is on the next lot', () => fetchStarterFootprint.mockResolvedValue({ perimeterFt: 190, points: roofAt(0.75, 0.4) }), home()],
  ['most corners are on this lot but most of the roof is on the next', () => fetchStarterFootprint.mockResolvedValue({
    perimeterFt: 190,
    points: [[0.95, 0.4], [0.95, 0.6], [0.8, 0.6], [0.79, 0.58], [0.78, 0.56], [0.77, 0.54], [0.77, 0.46], [0.78, 0.44], [0.8, 0.4], [0.95, 0.4]].map(([x, y]) => ({ x, y })),
  }), home()],
  ['the roof runs out of the photo, most of it off this lot', () => fetchStarterFootprint.mockResolvedValue({
    perimeterFt: 190, points: [[0.62, 0.4], [1.2, 0.4], [1.2, 0.6], [0.62, 0.6], [0.62, 0.4]].map(([x, y]) => ({ x, y })),
  }), home()],
  ['the lot has no outline to check the roof against', () => {}, home({ _parcel: { ...PARCEL, polygon: null } })],
])('the photo confirms nothing when %s', async (_name, arrange, result) => {
  arrange();
  expect((await run(result)).enriched.termiteBaitWalls).toMatchObject({ wallsFt: 180, photoFt: null });
});

test.each([
  ['the photo readers disagreed on it', { aiAnalysis: { poolCage: 'YES', aiDivergences: [{ field: 'poolCage' }] } }],
  ['no photo reader saw one', { aiAnalysis: { poolCage: 'NO' } }],
  ['the photo read was poor', home({}, { aiConfidence: 20 })],
  ['the photo read has no score', home({}, { aiConfidence: undefined })],
  ['the photo is older than the home', home({}, { turfObservation: 'unobservable' })],
  ['the pool itself is not confirmed', home({}, { pool: 'POSSIBLE' })],
  ['a technician verified there is no pool', home({}, { pool: 'NO', poolSource: 'verified' })],
  ['the pool is marked to verify', home({}, { fieldVerifyFlags: [{ field: 'poolCage' }] })],
])('a cage is not confirmed when %s', async (_name, over) => {
  expect((await run({ ...home(), ...over })).enriched.termiteBaitWalls.cageSeen).toBe(false);
});

test('an open pool or screen permit counts as a cage only when the drawing has none', async () => {
  const lookup = (aroundCageFt, openPoolPermit) => ({
    ...home({ _parcel: { ...PARCEL, openPoolPermit }, _countyWalls: { parcelId: 'P1', ok: true, wallsFt: 180, aroundCageFt, photoFt: 190 } }), aiAnalysis: { poolCage: 'NO' },
  });
  const seen = async (...args) => (await run(lookup(...args))).enriched.termiteBaitWalls.cageSeen;
  expect(await seen(null, true)).toBe(true);
  expect(await seen(null, undefined)).toBe(false);
  expect(await seen(230, true)).toBe(false); // the photo still has to confirm a drawn cage
});

test('a shared wall only the second photo reader counted still keeps the formula', async () => {
  const { mergeAiAnalyses } = require('../routes/property-lookup-v2')._private;
  const read = (provider, structureAttachment, sharedWallCount, confidenceScore) => ({ provider, analysis: { poolCage: 'YES', structureAttachment, sharedWallCount, confidenceScore } });
  const merged = (second) => ({ ...home(), aiAnalysis: mergeAiAnalyses([read('a', 'DETACHED', 0, 90), read('b', 'UNKNOWN', second, 80)]) });
  expect((await run(merged(1))).enriched).not.toHaveProperty('termiteBaitWalls');
  expect((await run(merged(0))).enriched.termiteBaitWalls).toEqual(STAMP);
});

test('a photo reader that could not tell does not stop the measurement', async () => {
  expect((await run({ ...home(), aiAnalysis: readers('UNKNOWN') })).enriched.termiteBaitWalls).toEqual(STAMP);
});

test('lookups at the same moment share the roof request, and each photo-only retry completes its own kept drawing', async () => {
  const kept = { parcelId: 'P1', ok: true, wallsFt: 150, aroundCageFt: null, photoFt: null };
  const other = { ...kept, wallsFt: 210 };
  const results = await Promise.all([run(home({ _countyWalls: kept })), run(home({ _countyWalls: other })), run()]);
  expect(results.map((result) => result.enriched.termiteBaitWalls.wallsFt)).toEqual([150, 210, 180]);
  expect(fetchStarterFootprint).toHaveBeenCalledTimes(1);
  expect(save.mock.calls.map(([, walls, { replaces }]) => [walls.wallsFt, replaces])).toEqual(expect.arrayContaining([[150, kept], [210, other], [180, null], [180, expect.objectContaining({ wallsFt: 180, photoFt: null })]]));
});

test('a parcel with no outline never asks for a roof it could not place', async () => {
  const result = await run(home({ _parcel: { ...PARCEL, polygon: null } }));
  expect(result.enriched.termiteBaitWalls).toEqual({ ...STAMP, photoFt: null });
  expect(fetchStarterFootprint).not.toHaveBeenCalled();
});

test('a malformed photo record leaves the lookup as it was', async () => {
  for (const aiAnalysis of [{ aiDivergences: 'bad' }, { aiDivergences: { field: 'x' } }]) {
    expect((await run({ ...home(), aiAnalysis })).enriched.propertyType).toBe('Single Family');
  }
});

test('two lookups of one parcel at the same moment ask the county once and each address keeps it', async () => {
  const options = { termiteBaitWalls: true };
  const results = await Promise.all([run(), withTermiteBaitWalls('1 Test Street, Bradenton, FL 34205', home(), options)]);
  results.forEach((result) => expect(result.enriched.termiteBaitWalls).toEqual(STAMP));
  expect(global.fetch).toHaveBeenCalledTimes(1);
  expect(new Set(save.mock.calls.map(([address]) => address))).toEqual(new Set([ADDRESS, '1 Test Street, Bradenton, FL 34205']));
});

test('a lookup out of time answers without the length, which is still kept for the next one', async () => {
  let reply;
  global.fetch = jest.fn(() => new Promise((resolve) => { reply = () => resolve(answer([ROW])); }));
  const result = await withTermiteBaitWalls(ADDRESS, home(), { termiteBaitWalls: true }, Date.now() - 4000);
  expect(result.enriched).not.toHaveProperty('termiteBaitWalls');
  reply();
  await new Promise((resolve) => { setImmediate(resolve); });
  expect(save).toHaveBeenCalledWith(ADDRESS, expect.objectContaining({ ok: true, wallsFt: 180 }), expect.objectContaining({ replaces: null }));
});

test('a lookup out of time takes the drawing without its photo: the drawing is already kept, the photo follows', async () => {
  let photo;
  fetchStarterFootprint.mockReturnValue(new Promise((resolve) => { photo = () => resolve({ perimeterFt: 190, points: roofAt(0.4, 0.4) }); }));
  const kept = { parcelId: 'P1', ok: true, wallsFt: 150, aroundCageFt: null, photoFt: null };
  const slow = (record) => withTermiteBaitWalls(ADDRESS, home(record), { termiteBaitWalls: true }, Date.now() + 50);
  const results = await Promise.all([slow(), slow({ _countyWalls: kept })]);
  expect(results.map((result) => result.enriched.termiteBaitWalls)).toEqual([
    { ...STAMP, photoFt: null }, { ...STAMP, wallsFt: 150, photoFt: null },
  ]);
  expect(save.mock.calls.map(([, walls, { replaces }]) => [walls.wallsFt, walls.photoFt, replaces])).toEqual([[180, null, null]]);
  photo();
  await new Promise((resolve) => { setImmediate(resolve); });
  expect(save.mock.calls.map(([, walls]) => [walls.wallsFt, walls.photoFt])).toEqual(expect.arrayContaining([[180, 190], [150, 190]]));
});

test('a slow save never costs the caller a drawing that came in on time', async () => {
  save.mockReturnValueOnce(new Promise(() => {}));
  const result = await withTermiteBaitWalls(ADDRESS, home(), { termiteBaitWalls: true }, Date.now() + 50);
  expect(result.enriched.termiteBaitWalls).toEqual({ ...STAMP, photoFt: null });
});

test('nor a roof that came in on time', async () => {
  save.mockResolvedValueOnce().mockReturnValueOnce(new Promise(() => {}));
  const result = await withTermiteBaitWalls(ADDRESS, home(), { termiteBaitWalls: true }, Date.now() + 50);
  expect(result.enriched.termiteBaitWalls).toEqual(STAMP);
});

test('a shared roof request is judged on each lookup\'s own parcel outline', async () => {
  const blank = home({ _parcel: { ...PARCEL, polygon: null } });
  const elsewhere = home({ _parcel: { ...PARCEL, polygon: [LOT[0].map(([lng, lat]) => [lng + 0.001, lat])] } });
  for (const results of [await Promise.all([run(), run(blank), run(elsewhere)]), await Promise.all([run(elsewhere), run(blank), run()])]) {
    expect(results.map((r) => r.enriched.termiteBaitWalls.photoFt).filter(Boolean)).toEqual([190]);
  }
  expect(fetchStarterFootprint).toHaveBeenCalledTimes(2);
});

test.each(['1 Test St, Bradenton, FL 34205', '1 Test Street, Bradenton FL 34205-1234', '1 Test St, Bradenton, Florida 34205, USA', '1 Test St, Bradenton, 34205', '1 Test St, St. Petersburg, FL 34205'])('a whole address however written: %s', async (address) => {
  expect((await withTermiteBaitWalls(address, home(), { termiteBaitWalls: true })).enriched.termiteBaitWalls).toEqual(STAMP);
});

test('a read-only lookup writes nothing', async () => {
  await run(home(), { termiteBaitWalls: true, persist: false });
  expect(save).not.toHaveBeenCalled();
});

test('a cache-only read measures only for the technician tool, which stops at the cached lookup', async () => {
  const read = (caller) => run(home(), lookupOptionsFor(caller, { cacheOnly: true, persist: false, termiteBaitBackfill: true }));
  expect((await read('public_quote')).enriched).not.toHaveProperty('termiteBaitWalls');
  expect(global.fetch).not.toHaveBeenCalled();
  expect((await read('tech_estimate_tool')).enriched.termiteBaitWalls).toEqual(STAMP);
  expect(save).toHaveBeenCalledTimes(2);
});

test('only callers that price a new bait quote declare it, and a call site cannot turn it on', () => {
  expect(lookupOptionsFor('admin_estimate_tool').termiteBaitWalls).toBe(true);
  expect(lookupOptionsFor('report_cross_sell', { termiteBaitWalls: true }).termiteBaitWalls).toBeUndefined();
});

describe('a pest visit reads the same drawing (owner 2026-12-24)', () => {
  const settle = () => new Promise((resolve) => { setTimeout(resolve, 20); });
  // Its own parcel each time: a parcel is asked about once per process.
  const cachedRow = (parcelId, record = {}, enriched = {}) => ({
    property_record: { propertyType: 'Single Family', _parcel: { ...PARCEL, paoParcelId: parcelId }, ...record },
    enriched_snapshot: { propertyType: 'Single Family', aiConfidence: 90, ...enriched }, ai_analysis: {}, lat: '27.4', lng: '-82.5', payload_attempt_id: 'A1', data_saved_at: null,
  });
  const KEPT = { parcelId: 'V0', ok: true, wallsFt: 180, aroundCageFt: 230, photoFt: 190 };
  // The gate is for termite prices only.
  beforeEach(() => { delete process.env.GATE_TERMITE_COUNTY_WALLS; });

  test('a kept drawing answers at once, with no request', () => {
    expect(countyWallsForVisit(ADDRESS, cachedRow('V0', { _countyWalls: KEPT }))).toEqual(KEPT);
    expect(countyWallsForVisit(ADDRESS, cachedRow('V0', { _countyWalls: { parcelId: 'V0', ok: false, reason: 'several_buildings' } }))).toBeNull();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('with none kept the card does not wait: the county is asked once, and the answer is kept for the next card', async () => {
    let arrive;
    global.fetch = jest.fn(() => new Promise((resolve) => { arrive = () => resolve(answer([{ ...ROW, PARID: 'V1' }])); }));
    expect(countyWallsForVisit(ADDRESS, cachedRow('V1'))).toBeNull(); // an answer, not a promise
    expect(countyWallsForVisit(ADDRESS, cachedRow('V1'))).toBeNull();
    expect(global.fetch).toHaveBeenCalledTimes(1);
    arrive();
    await settle();
    expect(save.mock.calls[0]).toEqual([ADDRESS, expect.objectContaining({ parcelId: 'V1', ok: true, wallsFt: 180 }), over(null)]);
  });

  test('a county that is down, or has no drawing, breaks nothing and is not asked again by the next card', async () => {
    global.fetch = jest.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce(answer([]));
    for (const parcelId of ['V2', 'V2', 'V3', 'V3']) {
      expect(countyWallsForVisit(ADDRESS, cachedRow(parcelId))).toBeNull();
      await settle();
    }
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(save).not.toHaveBeenCalled();
  });

  test.each([
    ['no cached lookup', null],
    ['no Manatee parcel', cachedRow('V4', { _parcel: { ...PARCEL, paoParcelId: 'V4', county: 'Sarasota' } })],
    ['two units', cachedRow('V4', { _parcel: { ...PARCEL, paoParcelId: 'V4', residentialUnits: 2 } })],
    ['a townhome', cachedRow('V4', {}, { propertyType: 'Townhome' })],
    ['a malformed row', { property_record: 'nope' }],
  ])('%s asks for nothing', (_name, row) => {
    expect(countyWallsForVisit(ADDRESS, row)).toBeNull();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('a drawing kept by a visit moves no termite quote while its gate is off', async () => {
    const result = home({ _countyWalls: { ...KEPT, parcelId: 'P1' } });
    expect(await run(result)).toBe(result);
  });
});

describe('a Sarasota home (owner 2026-12-28)', () => {
  const LOT_ID = '9999990001';
  const TYPED = '1 Test St, Sarasota, FL 34237';
  const sarasota = (record = {}) => home({ _parcel: { ...PARCEL, county: 'Sarasota', paoParcelId: LOT_ID, situsAddress: '1 TEST ST SARASOTA FL, 34237', situsCity: 'SARASOTA', situsZip: '34237' }, ...record }, { pool: 'NO' });
  const page = `<img data-src="/sketches/9999/99/0001/_BLD/${LOT_ID}_001-1.GIF" /><table>
    <tr class="gridrow"><td>1</td><td>Main Living Area Res/Condo</td><td>1,800</td></tr></table>`;
  let picture;
  beforeAll(async () => {
    const line = '<svg width="400" height="300"><rect x="50.5" y="50.5" width="300" height="150" fill="none" stroke="black"/></svg>';
    picture = await require('sharp')(Buffer.from(line)).flatten({ background: '#fff' }).gif().toBuffer(); // 60 x 30 ft
  });
  beforeEach(() => {
    delete process.env.GATE_TERMITE_COUNTY_WALLS; // its own gate, on unless told otherwise
    global.fetch = jest.fn(async (url) => (String(url).includes('/sketches/')
      ? { ok: true, arrayBuffer: async () => picture } : { ok: true, text: async () => page }));
  });
  afterEach(() => { delete process.env.GATE_TERMITE_SARASOTA_WALLS; });
  const ask = (result = sarasota()) => withTermiteBaitWalls(TYPED, result, { termiteBaitWalls: true });

  test('is measured from the county picture, checked against the county roof outline, and kept', async () => {
    expect((await ask()).enriched.termiteBaitWalls).toEqual({ ...STAMP, cageSeen: false, roofConfirmed: true });
    expect(global.fetch.mock.calls.map(([url]) => String(url))).toEqual([
      `https://www.sarasotapropertyappraiser.gov/propertysearch/Building/Show?strap=${LOT_ID}&num=1`,
      `https://www.sarasotapropertyappraiser.gov/sketches/9999/99/0001/_BLD/${LOT_ID}_001-1.GIF`,
    ]);
    expect(fetchStarterFootprint).toHaveBeenCalledWith(27.4, -82.5, 'Sarasota', expect.anything());
    expect(save).toHaveBeenLastCalledWith(TYPED, expect.objectContaining({ parcelId: LOT_ID, wallsFt: 180, photoFt: 190 }), expect.anything());
  });

  test.each([
    ['the photo saw a pool cage', () => ({ ...sarasota(), enriched: { ...sarasota().enriched, pool: 'YES' } })],
    ['a pool permit is open', () => sarasota({ _parcel: { ...sarasota().propertyRecord._parcel, openPoolPermit: true } })],
  ])('keeps the formula, with no request, when %s: the county draws no cages', async (_name, build) => {
    const result = build();
    expect(await ask(result)).toBe(result);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  // 180 ft of wall is 10 stations; the roof counts 12 ft less than its outline.
  test.each([['none', null, false], ['3 stations more', 252, false], ['1 station more', 212, true], ['2 fewer', 158, false]])(
    'never waits for the office: with a roof outline that shows %s', async (_name, perimeterFt, measured) => {
      const { points } = await fetchStarterFootprint();
      fetchStarterFootprint.mockResolvedValue(perimeterFt && { points, perimeterFt });
      const result = sarasota();
      const answer = await ask(result);
      if (measured) expect(answer.enriched.termiteBaitWalls).toMatchObject({ wallsFt: 180, roofConfirmed: true });
      else expect(answer).toBe(result);
    },
  );

  test('keeps the formula, with no request, when its gate is false', async () => {
    process.env.GATE_TERMITE_SARASOTA_WALLS = 'false';
    process.env.GATE_TERMITE_COUNTY_WALLS = 'true';
    const result = sarasota();
    expect(await ask(result)).toBe(result);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test.each([
    ['another house number', '2 TEST ST SARASOTA FL, 34237'],
    ['another street', '1 OTHER ST SARASOTA FL, 34237'],
    ['a unit', '1 TEST ST UNIT 2 SARASOTA FL, 34237'],
    ['another ZIP in its line', '1 TEST ST SARASOTA FL, 34231'],
  ])('keeps the formula, with no request, when the lot has %s', async (_name, situsAddress) => {
    const result = sarasota({ _parcel: { ...sarasota().propertyRecord._parcel, situsAddress } });
    expect(await ask(result)).toBe(result);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('does not switch Manatee on', async () => {
    const result = home();
    expect(await run(result)).toBe(result);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('keeps the formula when the county is down', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 503 });
    const result = sarasota();
    expect(await ask(result)).toBe(result);
    expect(save).not.toHaveBeenCalled();
  });
});
