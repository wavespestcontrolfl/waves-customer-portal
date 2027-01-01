/**
 * Lawn size from the county photo and the height survey, on a made-up home in open water: a 100 by 120 foot lot with a
 * 50 by 40 foot house, a 10 foot strip and then a 24 foot road along its south side. Nothing here is a real place.
 */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const gates = require('../config/feature-gates');
const model = require('../services/property-lookup/lawn-height-model.json');
const { grassChance } = require('../services/property-lookup/lawn-height-math');
const { listTiles } = require('../services/property-lookup/lawn-height-points');
const {
  applyLawnHeightPrice, carryLawnHeight, measureHome, recordLawnHeight, startFirstQuoteLawn,
} = require('../services/property-lookup/lawn-height');
const {
  applyLiveManateePixelTurf, reapplyStoredManateePixelTurf, resolvePixelTurfFieldsForEngine,
} = require('../services/property-lookup/manatee-pixel-turf');
const { wgs84ToFloridaWestFeet } = require('../services/property-lookup/manatee-pixel-turf-math');

const FIXTURES = path.join(__dirname, 'fixtures', 'lawn-height');
const TILE = fs.readFileSync(path.join(FIXTURES, 'tile.laz'));
const [LAT, LNG] = [27.2, -83.5]; // The lot's south-west corner.
const DEG_PER_FT_LAT = 0.3048 / 110800;
const DEG_PER_FT_LNG = 0.3048 / (111320 * Math.cos((LAT * Math.PI) / 180));
const at = (east, north) => [LNG + east * DEG_PER_FT_LNG, LAT + north * DEG_PER_FT_LAT];
const LOT = [at(0, 0), at(100, 0), at(100, 120), at(0, 120), at(0, 0)];
const HOME = { parcelId: 'SYNTHETIC-1', county: 'Sarasota', polygon: [LOT] };
const PROFILE = { propertyType: 'Single Family', yearBuilt: 2005, lotSqFt: 12000, estimatedTurfSf: 7000, turfSource: 'vision' };

const HARD_TO_TELL = [120, 122, 104];
const COLORS = { grass: [98, 122, 74], road: [150, 150, 150], roof: [196, 190, 186] };

function groundAt(east, north) {
  if (east > 25 && east < 75 && north > 40 && north < 80) return 'roof';
  return north < -10 && north > -34 ? 'road' : 'grass';
}
const box = (west, south, east, north) => [at(west, south), at(east, south), at(east, north), at(west, north), at(west, south)];
const NEIGHBORS = [[box(-100, 0, 0, 120)], [box(100, 0, 200, 120)], [box(0, 120, 100, 240)]];

/** Paints the photo the county would return for the asked frame. */
function paintPhoto(query, colors, ground) {
  const [left, bottom, , top] = query.get('bbox').split(',').map(Number);
  const [w, h] = query.get('size').split(',').map(Number);
  const [x0, y0] = wgs84ToFloridaWestFeet(LNG, LAT);
  const bytes = Buffer.alloc(w * h * 3);
  for (let i = 0; i < w * h; i += 1) {
    const east = left + ((i % w) + 0.5) / 2 - x0;
    const north = top - (Math.floor(i / w) + 0.5) / 2 - y0;
    const shade = ((i * 7919) % 25) - 12; // Grain, as a real photo has.
    colors[ground(east, north)].forEach((c, band) => { bytes[i * 3 + band] = c + shade; });
  }
  expect(top - bottom).toBeCloseTo(h / 2, 3);
  return sharp(bytes, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
}

function fakeSources({ colors = COLORS, lots = [[LOT], ...NEIGHBORS], ground = groundAt } = {}) {
  const json = (body) => ({ ok: true, json: async () => body });
  return jest.fn(async (url) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith('/exportImage') || pathname.endsWith('/export')) {
      const png = await paintPhoto(searchParams, colors, ground);
      return { ok: true, arrayBuffer: async () => png };
    }
    if (pathname.endsWith('/query')) {
      return json({ features: lots.map((rings) => ({ geometry: { rings: rings.map((r) => r.map(([x, y]) => wgs84ToFloridaWestFeet(x, y))) } })) });
    }
    if (pathname.endsWith('/ept.json')) {
      const [x, y] = [(LNG * Math.PI * 6378137) / 180, Math.log(Math.tan(Math.PI / 4 + (LAT * Math.PI) / 360)) * 6378137];
      return json({ bounds: [x - 500, y - 500, -500, x + 500, y + 500, 500] });
    }
    if (pathname.endsWith('/0-0-0-0.json')) return json({ '0-0-0-0': 17000 });
    return { ok: true, arrayBuffer: async () => TILE.buffer.slice(TILE.byteOffset, TILE.byteOffset + TILE.length) };
  });
}

const measure = (enriched = {}, parcel = {}, sources = {}) => measureHome({
  parcel: { ...HOME, ...parcel }, enriched: { ...PROFILE, ...enriched }, fetchImpl: fakeSources(sources),
});
const on = (name) => { process.env[name] = 'true'; };

afterEach(() => {
  delete process.env.GATE_LAWN_HEIGHT_RECORD;
  delete process.env.GATE_LAWN_HEIGHT_PRICING;
});

test('both switches are off unless exactly true, and neither turns the other on', () => {
  expect([gates.lawnHeightRecordLive({}), gates.lawnHeightPricingLive({})]).toEqual([false, false]);
  expect(gates.lawnHeightRecordLive({ GATE_LAWN_HEIGHT_RECORD: '1' })).toBe(false);
  expect(gates.lawnHeightPricingLive({ GATE_LAWN_HEIGHT_RECORD: 'true' })).toBe(false);
  expect(gates.lawnHeightRecordLive({ GATE_LAWN_HEIGHT_PRICING: 'true' })).toBe(false);
});

test('the model gives the same chances here as where it was trained, with and without heights', () => {
  const { rows, chance } = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'model-rows.json')));
  const layers = rows[0].map((_, f) => Float32Array.from(rows, (row) => row[f] ?? NaN));
  expect(rows.some((row) => row.includes(null))).toBe(true);
  grassChance(layers, model).forEach((p, i) => expect(p).toBeCloseTo(chance[i], 4));
});

describe('measuring a home', () => {
  test('counts the grass inside the lot and the strip to the street, not the house or the road', async () => {
    const reading = await measure();
    expect(reading).toMatchObject({ status: 'ok', version: model.version, photoYear: 2026, reasons: [] });
    expect(reading.inLotSf).toBeGreaterThan(8000); // Painted grass reads a little under full.
    expect(reading.inLotSf).toBeLessThan(10600); // 12,000 lot less a 2,000 house.
    expect(reading.stripSf).toBeGreaterThan(800);
    expect(reading.stripSf).toBeLessThan(1400); // 100 by 10 feet, and the painted edges blur by a foot or two.
    expect(reading.totalSf - reading.inLotSf - reading.stripSf).toBeLessThanOrEqual(1);
    expect(reading.lowSf).toBeLessThan(reading.totalSf);
    expect(reading.highSf).toBeGreaterThan(reading.totalSf);
  }, 30000);

  test('the strip runs to the edge of the road, however wide it is', async () => {
    const wide = (east, north) => (north < 0 && north > -32 ? 'grass' : north <= -32 && north > -56 ? 'road' : groundAt(east, north));
    const { stripSf } = await measure({}, {}, { ground: wide });
    expect(stripSf).toBeGreaterThan(2700);
    expect(stripSf).toBeLessThan(3500); // 100 by 32 feet.
  }, 30000);

  test('a driveway across the strip is left out and does not shorten it', async () => {
    const drive = (east, north) => (east > 40 && east < 60 && north < 10 && north > -34 ? 'road' : groundAt(east, north));
    const [whole, cut] = [(await measure()).stripSf, (await measure({}, {}, { ground: drive })).stripSf];
    expect(cut).toBeGreaterThan(whole * 0.65);
    expect(cut).toBeLessThan(whole * 0.9);
  }, 30000);

  test('with no road in sight, Sarasota land that is on no lot is a street and Manatee land is not', async () => {
    const noRoad = (east, north) => (north < 0 ? 'grass' : groundAt(east, north));
    const { stripSf } = await measure({}, {}, { ground: noRoad });
    expect(stripSf).toBeGreaterThan(1000);
    expect(stripSf).toBeLessThan(1300); // 100 by 12 feet, on the one side without a neighbor.
    expect((await measure({}, { county: 'Manatee' }, { ground: noRoad })).stripSf).toBe(0);
  }, 30000);

  test('what lies far past the lot line does not change how the lawn is read', async () => {
    const far = (east, north) => (east < -26 || east > 126 || north < -36 || north > 146 ? 'roof' : groundAt(east, north));
    expect((await measure({}, {}, { ground: far })).inLotSf).toBe((await measure()).inLotSf);
  }, 30000);

  test('gray ground beside open water is a shore, not a road', async () => {
    const shore = (east, north) => (north > 135 && north < 160 ? 'road' : groundAt(east, north)); // No survey points past 160.
    const lots = [[LOT], NEIGHBORS[0], NEIGHBORS[1]];
    expect((await measure({}, {}, { lots, ground: shore })).stripSf).toBe((await measure()).stripSf);
  }, 30000);

  test('a neighbor lot beside the home adds no strip, even with a road beyond it', async () => {
    const lots = [[LOT], ...NEIGHBORS, [box(0, -10, 100, 0)]];
    expect((await measure({}, {}, { lots })).stripSf).toBe(0);
  }, 30000);

  test('a home built after the height survey is read from the photo alone, and can still be trusted', async () => {
    const [before, after] = [await measure({ yearBuilt: 2005 }), await measure({ yearBuilt: 2022 })];
    expect(after.reasons).toEqual([]);
    expect(after.inLotSf).not.toBe(before.inLotSf);
    expect(after.lowSf).toBe(Math.round(after.totalSf * 0.8));
  }, 30000);

  test('ground that could be grass or not is flagged and gets the wider range', async () => {
    const reading = await measure({}, {}, { colors: { ...COLORS, grass: HARD_TO_TELL } });
    expect(reading.reasons).toContain('hard_to_read');
    expect(reading.lowSf).toBe(Math.round(reading.totalSf * 0.6));
  }, 30000);

  test('a small lawn on a big lot is flagged', async () => {
    const pavedLot = (east, north) => (north > 25 ? 'roof' : groundAt(east, north));
    expect((await measure({}, {}, { ground: pavedLot })).reasons).toContain('little_grass');
  }, 30000);

  test('bare sand is flagged', async () => {
    const reading = await measure({}, {}, { colors: { ...COLORS, grass: [214, 196, 170] } });
    expect(reading.reasons).toContain('water_or_sand');
  }, 30000);

  test('a lot line through the house is flagged', async () => {
    const moved = [at(35, 0), at(135, 0), at(135, 120), at(35, 120), at(35, 0)];
    expect((await measure({}, { polygon: [moved] }, { lots: [[moved]] })).reasons).toContain('lot_line_off');
  }, 30000);

  test.each([
    ['other_county', {}, { county: 'Hillsborough' }],
    ['not_a_house', { propertyType: 'Condo' }, {}],
    ['not_a_house', { isCommercial: true }, {}],
    ['newer_than_photo', { yearBuilt: 2026 }, {}],
    ['no_lot_line', {}, { polygon: null }],
    ['lot_in_parts', {}, { polygon: [LOT, LOT] }],
    ['lot_too_large', {}, { polygon: [[at(0, 0), at(300, 0), at(300, 300), at(0, 300), at(0, 0)]] }],
  ])('%s is not measured and nothing is read', async (reason, enriched, parcel) => {
    const fetchImpl = fakeSources();
    const reading = await measureHome({ parcel: { ...HOME, ...parcel }, enriched: { ...PROFILE, ...enriched }, fetchImpl });
    expect(reading).toMatchObject({ status: 'fallback', reason });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('a source that fails gives no size', async () => {
    const reading = await measureHome({ parcel: HOME, enriched: PROFILE, fetchImpl: async () => ({ ok: false, status: 503 }) });
    expect(reading).toMatchObject({ status: 'fallback', reason: 'read_failed' });
    expect(reading.totalSf).toBeUndefined();
  });

  test('only the height tiles over the home are listed, and following a page of its own', async () => {
    const pages = {
      'ept-hierarchy/0-0-0-0.json': { '0-0-0-0': 9, '1-0-0-0': -1, '1-1-1-0': 5 },
      'ept-hierarchy/1-0-0-0.json': { '1-0-0-0': 7, '2-0-0-0': 3 },
    };
    const names = await listTiles({ cube: [0, 0, 0, 800, 800, 800], box: [10, 10, 20, 20], readJson: async (p) => pages[p] });
    expect(names).toEqual(['0-0-0-0', '1-0-0-0', '2-0-0-0']);
  });
});

const READING = {
  status: 'ok', version: model.version, photoYear: 2026, yearBuilt: 2005, lookupLotSqFt: 12000,
  inLotSf: 5000, stripSf: 400, totalSf: 5400, reasons: [],
};
const lookup = ({ reading = null, county = 'Manatee', ...enriched } = {}) => ({
  propertyRecord: { _parcel: { ...HOME, county }, ...(reading && { _lawnHeight: reading }) }, enriched: { ...PROFILE, ...enriched },
});

describe('recording', () => {
  const runWorker = jest.fn(async () => ({ status: 'ok', inLotSf: 5000, stripSf: 400, totalSf: 5400, reasons: [] }));

  test('off: nothing is read or stored', async () => {
    const [fetchImpl, attach, find] = [jest.fn(), jest.fn(), jest.fn()];
    const result = lookup();
    await carryLawnHeight(result, find);
    await recordLawnHeight({ result, attach, fetchImpl, runWorker });
    expect([fetchImpl, attach, find].map((f) => f.mock.calls.length)).toEqual([0, 0, 0]);
  });

  test('on: the new size is stored beside today\'s, and the home keeps today\'s size', async () => {
    on('GATE_LAWN_HEIGHT_RECORD');
    const attach = jest.fn();
    const result = lookup();
    const before = structuredClone(result.enriched);
    await recordLawnHeight({ result, attach, fetchImpl: fakeSources(), runWorker });
    expect(attach).toHaveBeenCalledWith(expect.objectContaining({ totalSf: 5400, todaySf: 7000, todaySource: 'vision' }));
    expect(applyLawnHeightPrice(lookup({ reading: READING }))).toBe(false);
    expect(result.enriched).toEqual(before);
  });

  test('a lot with a saved reading is not measured again', async () => {
    on('GATE_LAWN_HEIGHT_RECORD');
    const [fetchImpl, attach] = [jest.fn(), jest.fn()];
    const result = lookup();
    await carryLawnHeight(result, async () => READING);
    await recordLawnHeight({ result, attach, fetchImpl });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(attach).toHaveBeenCalledWith(expect.objectContaining({ totalSf: 5400, todaySf: 7000 }));
  });

  test.each([['rebuilt', { yearBuilt: 2024 }], ['one unit of a building', { unitScopedLookup: true }]])(
    'a saved reading is not used for a home that is %s', async (_, enriched) => {
      on('GATE_LAWN_HEIGHT_RECORD');
      const result = lookup(enriched);
      await carryLawnHeight(result, async () => READING);
      expect(result.propertyRecord._lawnHeight).toBeUndefined();
    },
  );
});

describe('pricing', () => {
  test('off: a saved size changes nothing about the home', () => {
    on('GATE_LAWN_HEIGHT_RECORD');
    const result = lookup({ reading: READING });
    const before = structuredClone(result.enriched);
    expect(applyLawnHeightPrice(result)).toBe(false);
    expect(result.enriched).toEqual(before);
  });

  test.each(['GATE_LAWN_HEIGHT_RECORD', 'GATE_LAWN_HEIGHT_PRICING'])('%s on: a lookup that found no property still works', async (gate) => {
    on(gate);
    const result = { propertyRecord: null, enriched: { ...PROFILE } };
    await carryLawnHeight(result, jest.fn(), startFirstQuoteLawn(null, jest.fn()));
    expect(applyLawnHeightPrice(result)).toBe(false);
    expect(result.enriched).toEqual(PROFILE);
  });

  test('on: a saved size with no doubts is what the quote prices from', () => {
    on('GATE_LAWN_HEIGHT_PRICING');
    const result = lookup({ reading: READING, countyTurfCeilingSf: 6000 });
    expect(applyLawnHeightPrice(result)).toBe(true);
    expect(resolvePixelTurfFieldsForEngine(result.enriched, 12000)).toEqual({
      estimatedTurfSf: 5400, turfSource: 'vision', pixelTurfStripSf: 400,
    });
    // A different lot typed on the quote drops it.
    expect(resolvePixelTurfFieldsForEngine(result.enriched, 9000).estimatedTurfSf).toBeUndefined();
  });

  test('on: the older Manatee count does not replace it, on a fresh or a saved lookup', async () => {
    on('GATE_LAWN_HEIGHT_PRICING');
    on('GATE_MANATEE_PIXEL_TURF_LIVE');
    const result = lookup();
    result.propertyRecord._pixelTurf = { inLotSf: 6000, stripSf: 100, totalSf: 6100 };
    await carryLawnHeight(result, async () => READING);
    const fetchImpl = jest.fn();
    expect(await applyLiveManateePixelTurf(result, { fetchImpl })).toBe(false);
    expect(reapplyStoredManateePixelTurf(result)).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result.enriched.estimatedTurfSf).toBe(5400);
    delete process.env.GATE_MANATEE_PIXEL_TURF_LIVE;
  });

  test.each([
    ['a Sarasota home', { reading: READING, county: 'Sarasota' }],
    ['a doubt', { reading: { ...READING, reasons: ['hard_to_read'] } }],
    ['no size', { reading: { ...READING, status: 'fallback' } }],
    ['an older model', { reading: { ...READING, version: 'old' } }],
    ['a size a person confirmed', { reading: READING, measuredTurfSf: 6500 }],
    ['a picture older than the house', { reading: READING, turfObservation: 'unobservable' }],
    ['another lot size', { reading: READING, lotSqFt: 9000 }],
    ['more grass than the county leaves room for', { reading: READING, countyTurfCeilingSf: 4000 }],
  ])('on: %s keeps today\'s size', (_, input) => {
    on('GATE_LAWN_HEIGHT_PRICING');
    const result = lookup(input);
    expect(applyLawnHeightPrice(result)).toBe(false);
    expect(result.enriched.estimatedTurfSf).toBe(7000);
  });
});

describe('a first quote', () => {
  const SIZE = { status: 'ok', inLotSf: 5000, stripSf: 400, totalSf: 5400, reasons: [] };
  const none = async () => undefined;
  const start = (result, find = none, runWorker = async () => SIZE) => startFirstQuoteLawn(
    { propertyType: 'Single Family', yearBuilt: 2005, ...result.propertyRecord }, find, { fetchImpl: fakeSources(), runWorker },
  );

  test.each([
    ['the pricing switch is off', 'GATE_LAWN_HEIGHT_RECORD', 'Manatee'],
    ['the home is in Sarasota', 'GATE_LAWN_HEIGHT_PRICING', 'Sarasota'],
  ])('nothing starts when %s', (_, gate, county) => {
    on(gate);
    const find = jest.fn(none);
    expect(start(lookup({ county }), find)).toBeNull();
    expect(find).not.toHaveBeenCalled();
  });

  test.each(['Manatee', 'Charlotte'])('on: a %s lot never seen before is measured and priced in the same lookup', async (county) => {
    on('GATE_LAWN_HEIGHT_PRICING');
    const result = lookup({ county });
    await carryLawnHeight(result, none, start(result));
    expect(result.enriched).toMatchObject({ estimatedTurfSf: 5400, turfMethod: 'county_photo_height' });
    expect(result.propertyRecord._lawnHeight).toMatchObject({ totalSf: 5400, todaySf: 7000, todaySource: 'vision', lookupLotSqFt: 12000 });
  });

  test('on: a lot with a saved size is not measured again', async () => {
    on('GATE_LAWN_HEIGHT_PRICING');
    const [result, runWorker] = [lookup(), jest.fn()];
    await carryLawnHeight(result, none, start(result, async () => READING, runWorker));
    expect(runWorker).not.toHaveBeenCalled();
    expect(result.enriched.estimatedTurfSf).toBe(5400);
  });

  test('on: a slow one holds the quote 2 seconds at most, and the home keeps today\'s size', async () => {
    on('GATE_LAWN_HEIGHT_PRICING');
    const result = lookup();
    const startedAt = Date.now();
    await carryLawnHeight(result, none, new Promise(() => {}));
    expect(Date.now() - startedAt).toBeLessThan(2500);
    expect(result.enriched.estimatedTurfSf).toBe(7000);
    expect(result.propertyRecord._lawnHeight).toBeUndefined();
  });

  test('on: a size that comes too late for the quote is still stored, and not measured twice', async () => {
    on('GATE_LAWN_HEIGHT_PRICING');
    on('GATE_LAWN_HEIGHT_RECORD');
    let finish;
    const runWorker = jest.fn(() => new Promise((resolve) => { finish = () => resolve(SIZE); }));
    const [result, attach, other] = [lookup(), jest.fn(), jest.fn()];
    await carryLawnHeight(result, none, start(result, none, runWorker));
    const stored = recordLawnHeight({ result, attach, fetchImpl: fakeSources(), runWorker });
    const elsewhere = { ...lookup(), propertyRecord: { _parcel: { ...HOME, parcelId: 'another' } } };
    await recordLawnHeight({ result: elsewhere, attach: other, fetchImpl: fakeSources(), runWorker });
    expect(attach).not.toHaveBeenCalled();
    finish();
    await stored;
    expect(attach).toHaveBeenCalledWith(expect.objectContaining({ totalSf: 5400, todaySf: 7000, lookupLotSqFt: 12000 }));
    expect(runWorker).toHaveBeenCalledTimes(1);
    expect(other).not.toHaveBeenCalled();
    expect(result.enriched.estimatedTurfSf).toBe(7000);
  });

  test.each([
    ['a saved size that cannot be read', async () => { throw new Error('down'); }, async () => SIZE],
    ['a measuring that crashes', none, async () => { throw new Error('crash'); }],
  ])('on: %s leaves the lookup working with today\'s size', async (_, find, runWorker) => {
    on('GATE_LAWN_HEIGHT_PRICING');
    const result = lookup();
    await carryLawnHeight(result, find, start(result, find, runWorker));
    expect(result.enriched.estimatedTurfSf).toBe(7000);
  });
});
