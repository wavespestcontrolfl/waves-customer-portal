/**
 * The roads on Board's map, with the paid requests counted in live Postgres. Google is a stand-in; each test's rows are undone.
 */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const SKIP = !process.env.DATABASE_URL;
const maybeDescribe = SKIP ? describe.skip : describe;

const encode = (path) => {
  let had = [0, 0];
  return path.map(({ lat, lng }) => {
    const now = [Math.round(lat * 1e5), Math.round(lng * 1e5)];
    const words = now.map((value, i) => {
      const step = value - had[i];
      let left = step < 0 ? ~(step << 1) : step << 1;
      let word = '';
      while (left >= 32) { word += String.fromCharCode((32 | (left & 31)) + 63); left >>= 5; }
      return word + String.fromCharCode(left + 63);
    });
    had = now;
    return words.join('');
  }).join('');
};

maybeDescribe('the roads on the Board (live Postgres)', () => {
  const saved = { ...process.env };
  const realFetch = global.fetch;
  const NOW = new Date('2031-01-15T15:00:00Z');
  const later = (minutes) => new Date(NOW.getTime() + minutes * 60000);
  const TRUCK = { lat: 27.45, lng: -82.45 };
  const [A, B, C] = [{ lat: 27.5, lng: -82.45 }, { lat: 27.5, lng: -82.35 }, { lat: 27.4, lng: -82.35 }];
  // Each stand-in road goes around by its own corner.
  const corner = (from, to) => ({ lat: from.lat, lng: Number((to.lng + 0.02).toFixed(5)) });
  const place = ({ location: { latLng } }) => ({ lat: latLng.latitude, lng: latLng.longitude });
  let db;
  let trx;
  let roads;

  const google = () => jest.fn(async (url, { body }) => {
    const { origin, destination, intermediates } = JSON.parse(body);
    const points = [origin, ...intermediates, destination].map(place);
    const legs = points.slice(1).map((to, i) => ({ polyline: { encodedPolyline: encode([points[i], corner(points[i], to), to]) } }));
    return { ok: true, json: async () => ({ routes: [{ legs }] }) };
  });
  const roadOf = async (route, now = NOW) => (await roads.loadRoads([{ id: 't1', ...route }], { conn: trx, now })).t1;
  const count = async () => (await trx('road_lookups').where({ month: '2031-01' }).first())?.lookups ?? 0;

  beforeAll(() => { db = require('../models/db'); });
  beforeEach(async () => {
    jest.isolateModules(() => { roads = require('../services/scheduling/roads'); });
    trx = await db.transaction();
    process.env.GATE_BOARD_ROADS = 'true';
    process.env.GOOGLE_API_KEY = 'synthetic';
    global.fetch = google();
  });
  afterEach(async () => { await trx.rollback(); process.env = { ...saved }; global.fetch = realFetch; });
  afterAll(() => db.destroy());

  it('goes by the roads from the truck through each stop, in one paid request', async () => {
    const path = await roadOf({ from: TRUCK, stops: [A, B] });
    expect(path).toEqual([TRUCK, corner(TRUCK, A), A, A, corner(A, B), B]);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(await count()).toBe(1);
    expect(JSON.parse(global.fetch.mock.calls[0][1].body).routingPreference).toBe('TRAFFIC_UNAWARE');
  });

  it('asks nothing while the truck stays on the road, and shows only what is left of it', async () => {
    await roadOf({ from: TRUCK, stops: [A, B] });
    const half = { lat: TRUCK.lat, lng: -82.44 };
    expect((await roadOf({ from: half, stops: [A, B] }, later(20)))[0]).toEqual({ lat: 27.45, lng: expect.closeTo(-82.44, 5) });
    // A is done: the road from it is known.
    expect(await roadOf({ from: A, stops: [B] }, later(40))).toEqual([expect.objectContaining({ lat: 27.5 }), corner(A, B), B]);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('asks again when the truck leaves the road or a stop is new, at most every five minutes for one place', async () => {
    await roadOf({ from: TRUCK, stops: [A] });
    const away = { lat: 27.3, lng: -82.6 };
    expect(await roadOf({ from: away, stops: [A] }, later(1))).toEqual([away, A]);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    await roadOf({ from: away, stops: [A] }, later(6));
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(await roadOf({ from: away, stops: [A, C] }, later(7))).toContainEqual(corner(A, C));
    expect(global.fetch).toHaveBeenCalledTimes(3);
  });

  it('two open boards pay once', async () => {
    await Promise.all([roadOf({ from: TRUCK, stops: [A] }), roadOf({ from: TRUCK, stops: [A] })]);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('a long day is asked in parts of the cheaper size', async () => {
    const stops = Array.from({ length: 15 }, (_, i) => ({ lat: 27.5, lng: Number((-82.5 + i * 0.01).toFixed(5)) }));
    const path = await roadOf({ from: null, stops });
    for (const [i, to] of stops.slice(1).entries()) expect(path).toContainEqual(corner(stops[i], to));
    const sizes = global.fetch.mock.calls.map(([, { body }]) => JSON.parse(body).intermediates.length);
    expect(sizes).toEqual([10, 2]);
  });

  it('is straight, and not paid for, once the month is used up', async () => {
    await trx('road_lookups').insert({ month: '2031-01', lookups: roads.MONTH_LIMIT });
    expect(await roadOf({ from: TRUCK, stops: [A] })).toEqual([TRUCK, A]);
    expect(global.fetch).not.toHaveBeenCalled();
    expect(await count()).toBe(roads.MONTH_LIMIT);
  });

  it('is straight when the count cannot be kept or Google does not answer', async () => {
    const broken = { raw: async () => { throw new Error('no table'); } };
    expect(await roads.loadRoads([{ id: 't9', from: TRUCK, stops: [A] }], { conn: broken, now: NOW })).toEqual({ t9: [TRUCK, A] });
    expect(global.fetch).not.toHaveBeenCalled();
    global.fetch = jest.fn(async () => ({ ok: false, status: 500 }));
    expect(await roadOf({ from: TRUCK, stops: [A, B] })).toEqual([TRUCK, A, A, B]);
    // Not asked for the next road, or a minute later: each try is counted.
    await roadOf({ from: TRUCK, stops: [A, B] }, later(1));
    expect(global.fetch).toHaveBeenCalledTimes(1);
    global.fetch = google();
    expect(await roadOf({ from: TRUCK, stops: [A, B] }, later(6))).toContainEqual(corner(A, B));
  });

  it('says and asks nothing while it is switched off', async () => {
    delete process.env.GATE_BOARD_ROADS;
    expect(await roads.loadRoads([{ id: 't1', from: TRUCK, stops: [A] }], { conn: trx, now: NOW })).toEqual({});
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('takes only a list of places', () => {
    const read = (route) => roads.readRoutes({ routes: [{ id: 't1', from: null, stops: [A], ...route }] });
    expect(read()).toEqual([{ id: 't1', from: null, stops: [A] }]);
    for (const wrong of [{ id: 7 }, { from: { lat: 'x', lng: 1 } }, { from: {} }, { stops: [{}] }, { stops: null }, { stops: [{ lat: 91, lng: 0 }] }]) expect(read(wrong)).toBeNull();
    expect(roads.readRoutes({})).toBeNull();
  });
});
