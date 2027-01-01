/**
 * Rain engine — MRMS-primary ladder (GATE_RAIN_MRMS).
 *
 * Pins: (1) gate off = pre-engine behavior, ZERO extra external calls;
 * (2) merge semantics — closed days take the MRMS observation, gaps fall to
 * Open-Meteo, the unclosed visit day takes max(observation, model), a day
 * with neither fails the merge; (3) shadow mode logs but returns Open-Meteo;
 * (4) live mode returns the merged week with per-day provider stamps.
 */

// The IEM readers ask through patientFetch (node:https); these tests answer it with global.fetch.
jest.mock('../utils/patient-fetch', () => ({ patientFetch: (...args) => global.fetch(...args) }));
// NOAA answers nothing unless a test says so, so every day is asked of the relay.
jest.mock('../services/mrms-noaa', () => ({ noaaRainInches: jest.fn(async () => null) }));
const { noaaRainInches } = require('../services/mrms-noaa');
const { mergeMrmsIntoWeek, rainMrmsMode } = require('../services/service-report/application-conditions');
const { fetchMrmsDailyRain, _test: mrmsInternals } = require('../services/mrms-qpe');

const OM_WEEK = {
  rainInches: 1.18,
  et0Inches: 1.4,
  dailyRain: [
    { date: '2026-07-24', inches: 0.03 },
    { date: '2026-07-25', inches: 0 },
    { date: '2026-07-26', inches: 0.45 },
    { date: '2026-07-27', inches: 0.65 },
    { date: '2026-07-28', inches: 0 },
    { date: '2026-07-29', inches: 0 },
    { date: '2026-07-30', inches: 0.05 },
  ],
  rainConfidence: null,
  rainSource: 'property_point',
};

const mrmsDays = (values) => ({
  days: OM_WEEK.dailyRain.map((d, i) => ({ date: d.date, inches: values[i] })),
  complete: values.every((v) => v != null),
});

describe('rainMrmsMode', () => {
  const OLD = process.env.GATE_RAIN_MRMS;
  afterEach(() => { if (OLD === undefined) delete process.env.GATE_RAIN_MRMS; else process.env.GATE_RAIN_MRMS = OLD; });
  test('unset → off; shadow → shadow; true → live', () => {
    delete process.env.GATE_RAIN_MRMS;
    expect(rainMrmsMode()).toBe('off');
    process.env.GATE_RAIN_MRMS = 'shadow';
    expect(rainMrmsMode()).toBe('shadow');
    process.env.GATE_RAIN_MRMS = 'true';
    expect(rainMrmsMode()).toBe('live');
    process.env.GATE_RAIN_MRMS = 'false';
    expect(rainMrmsMode()).toBe('off');
  });
});

describe('mergeMrmsIntoWeek', () => {
  test('full MRMS week wins every closed day and stamps providers', () => {
    const merged = mergeMrmsIntoWeek({
      om: OM_WEEK,
      mrms: mrmsDays([0.29, 0, 1.14, 1.1, 0, 0, 0.39]),
      todayYmd: '2026-07-30',
    });
    expect(merged.rainSource).toBe('mrms');
    expect(merged.rainInches).toBeCloseTo(2.92, 2);
    expect(merged.dailyRain.every((d) => d.provider === 'mrms')).toBe(true);
    expect(merged.et0Inches).toBe(1.4);
  });

  test('a gap day falls back to Open-Meteo → mixed source', () => {
    const merged = mergeMrmsIntoWeek({
      om: OM_WEEK,
      mrms: mrmsDays([0.29, 0, null, 1.1, 0, 0, 0.39]),
      todayYmd: '2026-07-30',
    });
    expect(merged.rainSource).toBe('mrms+open_meteo');
    const gapDay = merged.dailyRain.find((d) => d.date === '2026-07-26');
    expect(gapDay).toEqual({ date: '2026-07-26', inches: 0.45, provider: 'open_meteo' });
  });

  test('unclosed visit day takes max(observation, model)', () => {
    const merged = mergeMrmsIntoWeek({
      om: { ...OM_WEEK, dailyRain: OM_WEEK.dailyRain.map((d) => (d.date === '2026-07-30' ? { ...d, inches: 0.8 } : d)) },
      mrms: mrmsDays([0.29, 0, 1.14, 1.1, 0, 0, 0.39]),
      todayYmd: '2026-07-30',
    });
    const today = merged.dailyRain.find((d) => d.date === '2026-07-30');
    expect(today.inches).toBe(0.8);
    expect(today.provider).toBe('open_meteo');
  });

  test('a day with neither source fails the whole merge', () => {
    const merged = mergeMrmsIntoWeek({
      om: { ...OM_WEEK, dailyRain: OM_WEEK.dailyRain.slice(0, 6) },
      mrms: mrmsDays([0.29, 0, 1.14, 1.1, 0, 0, null]),
      todayYmd: '2026-07-29',
    });
    expect(merged).toBeNull();
  });

  test('MRMS-complete CLOSED week survives an Open-Meteo outage', () => {
    const merged = mergeMrmsIntoWeek({
      om: { rainInches: null, et0Inches: null, dailyRain: null, rainConfidence: null, rainSource: null },
      mrms: mrmsDays([0.29, 0, 1.14, 1.1, 0, 0, 0.39]),
      todayYmd: '2026-07-31',
    });
    expect(merged.rainSource).toBe('mrms');
    expect(merged.rainInches).toBeCloseTo(2.92, 2);
    expect(merged.et0Inches).toBeNull();
  });

  test('missing MRMS row for today uses the model and keeps closed-day measurements (r3)', () => {
    const merged = mergeMrmsIntoWeek({
      om: OM_WEEK,
      mrms: mrmsDays([0.29, 0, 1.14, 1.1, 0, 0, null]),
      todayYmd: '2026-07-30',
    });
    expect(merged.rainSource).toBe('mrms+open_meteo');
    const today = merged.dailyRain.find((d) => d.date === '2026-07-30');
    expect(today).toEqual({ date: '2026-07-30', inches: 0.05, provider: 'open_meteo' });
    expect(merged.dailyRain.filter((d) => d.provider === 'mrms')).toHaveLength(6);
  });

  test('unclosed day with MRMS-so-far but no model value fails the merge (r2)', () => {
    const merged = mergeMrmsIntoWeek({
      om: { rainInches: null, et0Inches: null, dailyRain: null, rainConfidence: null, rainSource: null },
      mrms: mrmsDays([0.29, 0, 1.14, 1.1, 0, 0, 0.39]),
      todayYmd: '2026-07-30',
    });
    expect(merged).toBeNull();
  });

  test('all-gaps MRMS adds nothing → null (caller keeps Open-Meteo)', () => {
    expect(mergeMrmsIntoWeek({
      om: OM_WEEK,
      mrms: mrmsDays([null, null, null, null, null, null, null]),
      todayYmd: '2026-07-30',
    })).toBeNull();
    expect(mergeMrmsIntoWeek({ om: OM_WEEK, mrms: null, todayYmd: '2026-07-30' })).toBeNull();
  });

  test("city-collective 'low' badge survives only when OM days remain", () => {
    const lowOm = { ...OM_WEEK, rainConfidence: 'low', rainSource: 'city_collective' };
    const mixed = mergeMrmsIntoWeek({ om: lowOm, mrms: mrmsDays([0.29, 0, null, 1.1, 0, 0, 0.39]), todayYmd: '2026-07-30' });
    expect(mixed.rainConfidence).toBe('low');
    const allMrms = mergeMrmsIntoWeek({ om: lowOm, mrms: mrmsDays([0.29, 0, 1.14, 1.1, 0, 0, 0.39]), todayYmd: '2026-07-31' });
    expect(allMrms.rainConfidence).toBeNull();
  });
});

describe('fetchMrmsDailyRain payload handling', () => {
  const realFetch = global.fetch;
  afterEach(() => { global.fetch = realFetch; mrmsInternals.clearWindowLedger(); });

  test('parses IEM rows, materializes gaps for missing dates', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [
          { date: '2026-07-24', mrms_precip_in: 0.29 },
          { date: '2026-07-26', mrms_precip_in: 1.14 },
        ],
      }),
    });
    const out = await fetchMrmsDailyRain({ latitude: 27.54, longitude: -82.47, start: '2026-07-24', end: '2026-07-26' });
    expect(out.days).toEqual([
      { date: '2026-07-24', inches: 0.29 },
      { date: '2026-07-25', inches: null },
      { date: '2026-07-26', inches: 1.14 },
    ]);
    expect(out.complete).toBe(false);
  });

  test('null and empty-string rows stay gaps, never zeros (codex P2)', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [
          { date: '2026-07-24', mrms_precip_in: null },
          { date: '2026-07-25', mrms_precip_in: '' },
          { date: '2026-07-26', mrms_precip_in: 0 },
        ],
      }),
    });
    const out = await fetchMrmsDailyRain({ latitude: 27.54, longitude: -82.47, start: '2026-07-24', end: '2026-07-26' });
    expect(out.days).toEqual([
      { date: '2026-07-24', inches: null },
      { date: '2026-07-25', inches: null },
      { date: '2026-07-26', inches: 0 },
    ]);
    expect(out.complete).toBe(false);
  });

  test('non-OK, malformed, and thrown fetches all return null', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: false });
    expect(await fetchMrmsDailyRain({ latitude: 27, longitude: -82, start: '2026-07-24', end: '2026-07-26' })).toBeNull();
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ nope: true }) });
    expect(await fetchMrmsDailyRain({ latitude: 27, longitude: -82, start: '2026-07-24', end: '2026-07-26' })).toBeNull();
    global.fetch = jest.fn().mockRejectedValue(new Error('boom'));
    expect(await fetchMrmsDailyRain({ latitude: 27, longitude: -82, start: '2026-07-24', end: '2026-07-26' })).toBeNull();
  });

  // IEM caches a multiday response for an hour per ~8-mile cell, so a nearby
  // property can be handed the first requester's rain (2026-09-28: 22 of 31
  // Monday watering emails). The response names the 1 km cell it was read at.
  const HOME = { latitude: 27.5773, longitude: -82.429, start: '2026-09-28', end: '2026-09-29' };
  const HOME_CELL = { mrms_iemre_grid_i: 4357, mrms_iemre_grid_j: 457 };
  const NEIGHBOR_CELL = { mrms_iemre_grid_i: 4344, mrms_iemre_grid_j: 450 };
  const startOf = (url) => url.split('/multiday/')[1].split('/')[0];

  test("a neighbor's cached response is re-requested under another window and never returned", async () => {
    global.fetch = jest.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ ...NEIGHBOR_CELL, data: [{ date: '2026-09-28', mrms_precip_in: 0.91 }, { date: '2026-09-29', mrms_precip_in: 0.5 }] }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ...HOME_CELL,
          data: [
            { date: '2026-09-20', mrms_precip_in: 2 },
            { date: '2026-09-28', mrms_precip_in: 0.39 },
            { date: '2026-09-29', mrms_precip_in: 0 },
          ],
        }),
      });
    const out = await fetchMrmsDailyRain(HOME);
    expect(out).toEqual({ days: [{ date: '2026-09-28', inches: 0.39 }, { date: '2026-09-29', inches: 0 }], complete: true });
    expect(global.fetch).toHaveBeenCalledTimes(2);
    const [first, second] = global.fetch.mock.calls.map(([url]) => url);
    expect(startOf(first)).toBe('2026-09-28');
    expect(startOf(second) < '2026-09-28').toBe(true);
    expect(second.endsWith('/2026-09-29/27.5773/-82.4290/json')).toBe(true);
  });

  test('another cell on every attempt yields null (the caller falls back), each attempt under its own window', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ ...NEIGHBOR_CELL, data: [{ date: '2026-09-28', mrms_precip_in: 0.91 }] }),
    });
    expect(await fetchMrmsDailyRain(HOME)).toBeNull();
    expect(global.fetch).toHaveBeenCalledTimes(3);
    expect(new Set(global.fetch.mock.calls.map(([url]) => startOf(url))).size).toBe(3);
  });

  test('a re-request never leaves the start year (the relay returns no MRMS for a two-year window)', async () => {
    const neighbor = { ok: true, json: async () => ({ ...NEIGHBOR_CELL, data: [{ date: '2027-01-04', mrms_precip_in: 0.91 }] }) };
    global.fetch = jest.fn().mockResolvedValue(neighbor);
    expect(await fetchMrmsDailyRain({ ...HOME, start: '2027-01-04', end: '2027-01-10' })).toBeNull();
    const starts = global.fetch.mock.calls.map(([url]) => startOf(url));
    expect(starts.length).toBeGreaterThan(1);
    expect(new Set(starts).size).toBe(starts.length);
    expect(starts.every((s) => s >= '2027-01-01' && s <= '2027-01-04')).toBe(true);
    // A window that starts on January 1 cannot start earlier: the re-request ends later instead.
    global.fetch = jest.fn().mockResolvedValue(neighbor);
    expect(await fetchMrmsDailyRain({ ...HOME, start: '2027-01-01', end: '2027-01-03' })).toBeNull();
    const windows = global.fetch.mock.calls.map(([url]) => url.split('/multiday/')[1].split('/').slice(0, 2));
    expect(windows.length).toBe(3);
    expect(windows.every(([s, e]) => s === '2027-01-01' && e >= '2027-01-03' && e <= '2027-12-31')).toBe(true);
    expect(new Set(windows.map(([, e]) => e)).size).toBe(3);
  });

  test('a window that spans two years is asked one year at a time and joined', async () => {
    // The relay returns null MRMS for every day of a two-year window (seen live 2026-10-05).
    global.fetch = jest.fn(async (url) => {
      const [s, e] = url.split('/multiday/')[1].split('/');
      if (s.slice(0, 4) !== e.slice(0, 4)) return { ok: true, json: async () => ({ data: [{ date: s, mrms_precip_in: null }] }) };
      const data = s.startsWith('2026')
        ? [{ date: '2026-12-30', mrms_precip_in: 0.2 }, { date: '2026-12-31', mrms_precip_in: 0 }]
        : [{ date: '2027-01-01', mrms_precip_in: 0.5 }, { date: '2027-01-02', mrms_precip_in: 0.18 }];
      return { ok: true, json: async () => ({ ...HOME_CELL, data }) };
    });
    const out = await fetchMrmsDailyRain({ ...HOME, start: '2026-12-30', end: '2027-01-02' });
    expect(out).toEqual({
      days: [
        { date: '2026-12-30', inches: 0.2 },
        { date: '2026-12-31', inches: 0 },
        { date: '2027-01-01', inches: 0.5 },
        { date: '2027-01-02', inches: 0.18 },
      ],
      complete: true,
    });
    expect(global.fetch.mock.calls.map(([url]) => url.split('/multiday/')[1].split('/').slice(0, 2).join('..')).sort())
      .toEqual(['2026-12-30..2026-12-31', '2027-01-01..2027-01-02']);
  });

  test('one failed year leaves its days as gaps and keeps the other year', async () => {
    global.fetch = jest.fn(async (url) => (url.includes('/2027-01-01/')
      ? { ok: false }
      : { ok: true, json: async () => ({ ...HOME_CELL, data: [{ date: '2026-12-31', mrms_precip_in: 0.4 }] }) }));
    const out = await fetchMrmsDailyRain({ ...HOME, start: '2026-12-31', end: '2027-01-01' });
    expect(out).toEqual({ days: [{ date: '2026-12-31', inches: 0.4 }, { date: '2027-01-01', inches: null }], complete: false });
  });

  test("one year's timeout does not cancel the other year's re-request in flight", async () => {
    jest.useFakeTimers();
    try {
      const later = (ms, body, signal) => new Promise((resolve, reject) => {
        const t = setTimeout(() => resolve({ ok: true, json: async () => body }), ms);
        signal.addEventListener('abort', () => { clearTimeout(t); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); });
      });
      global.fetch = jest.fn((url, { signal }) => {
        // 2027 never answers: only its own 6 s timeout ends it.
        if (url.includes('/2027-01-01/')) return later(600000, {}, signal);
        // 2026: a neighbor's response at 4 s, then the re-request answers at 7 s.
        return url.includes('/2026-12-31/2026-12-31/')
          ? later(4000, { ...NEIGHBOR_CELL, data: [{ date: '2026-12-31', mrms_precip_in: 0.9 }] }, signal)
          : later(3000, { ...HOME_CELL, data: [{ date: '2026-12-31', mrms_precip_in: 0.4 }] }, signal);
      });
      const pending = fetchMrmsDailyRain({ ...HOME, start: '2026-12-31', end: '2027-01-01' });
      await jest.advanceTimersByTimeAsync(8000);
      expect(await pending).toEqual({ days: [{ date: '2026-12-31', inches: 0.4 }, { date: '2027-01-01', inches: null }], complete: false });
    } finally {
      jest.useRealTimers();
    }
  });

  test('the matching cell is taken on the first request; a cell-edge coordinate accepts either side', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ ...HOME_CELL, data: [{ date: '2026-09-28', mrms_precip_in: 0.1 }, { date: '2026-09-29', mrms_precip_in: 0 }] }),
    });
    expect((await fetchMrmsDailyRain(HOME)).complete).toBe(true);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    // 27.52 / -82.53 sit exactly on a 0.01 degree line on both axes.
    for (const cell of [{ mrms_iemre_grid_i: 4346, mrms_iemre_grid_j: 451 }, { mrms_iemre_grid_i: 4347, mrms_iemre_grid_j: 452 }]) {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ ...cell, data: [{ date: '2026-09-28', mrms_precip_in: 0.1 }, { date: '2026-09-29', mrms_precip_in: 0 }] }),
      });
      expect(await fetchMrmsDailyRain({ ...HOME, latitude: 27.52, longitude: -82.53 })).not.toBeNull();
      expect(global.fetch).toHaveBeenCalledTimes(1);
    }
  });
});

// IEM keys its one-hour cache on the window and the NEAREST 0.125 degree IEMRE
// point, and serves the first requester's 1 km cell to every later request
// there. On 2026-11-02 two neighbors held all three of one home's windows, in
// the same sweep order every Monday, so that home got no rain and no email.
describe('fetchMrmsDailyRain with NOAA first', () => {
  const realFetch = global.fetch;
  const noaa = (byDay) => noaaRainInches.mockImplementation(async ({ day }) => byDay[day] ?? null);
  const relay = (data) => { global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ data }) })); };
  const ask = () => fetchMrmsDailyRain({ latitude: 27.4, longitude: -82.5, start: '2026-07-28', end: '2026-07-31' });
  beforeEach(() => mrmsInternals.clearWindowLedger());
  afterEach(() => { global.fetch = realFetch; noaaRainInches.mockImplementation(async () => null); });

  test('days NOAA has never ask the relay, a measured 0 included', async () => {
    noaa({ '2026-07-28': 0, '2026-07-29': 0.583, '2026-07-30': 0.001, '2026-07-31': 1.2 });
    relay([]);
    expect(await ask()).toEqual({
      days: [{ date: '2026-07-28', inches: 0 }, { date: '2026-07-29', inches: 0.58 }, { date: '2026-07-30', inches: 0 }, { date: '2026-07-31', inches: 1.2 }],
      complete: true,
    });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('the relay is asked for the missing days only, and never replaces a NOAA reading', async () => {
    noaa({ '2026-07-28': 0.1, '2026-07-30': 0.3 });
    relay([{ date: '2026-07-29', mrms_precip_in: 0.2 }, { date: '2026-07-30', mrms_precip_in: 9 }]);
    const { days, complete } = await ask();
    expect(global.fetch.mock.calls[0][0]).toContain('/2026-07-29/2026-07-31/');
    expect(days.map((d) => d.inches)).toEqual([0.1, 0.2, 0.3, null]);
    expect(complete).toBe(false);
  });

  test('a silent relay keeps the days NOAA read; with neither there is no answer', async () => {
    global.fetch = jest.fn(async () => { throw new Error('silent'); });
    noaa({ '2026-07-28': 0.1 });
    expect((await ask()).days.map((d) => d.inches)).toEqual([0.1, null, null, null]);
    noaa({});
    expect(await ask()).toBeNull();
  });
});

describe('fetchMrmsDailyRain window ledger', () => {
  const realFetch = global.fetch;
  afterEach(() => { global.fetch = realFetch; mrmsInternals.clearWindowLedger(); jest.restoreAllMocks(); });

  const WEEK = { start: '2026-10-26', end: '2026-11-01' };
  const weekDates = ['2026-10-26', '2026-10-27', '2026-10-28', '2026-10-29', '2026-10-30', '2026-10-31', '2026-11-01'];
  const rainOf = (i, j) => (i - 4300) + (j - 400) / 100;
  const parse = (url) => {
    const [start, end, lat, lon] = url.split('/multiday/')[1].split('/');
    return { window: `${start}/${end}`, lat: Number(lat), lon: Number(lon) };
  };
  const ownCell = ({ lat, lon }) => ({ mrms_iemre_grid_i: Math.floor((lon + 126) * 100), mrms_iemre_grid_j: Math.floor((lat - 23) * 100) });
  const answer = (cell) => ({ ok: true, json: async () => ({ ...cell, data: weekDates.map((date) => ({ date, mrms_precip_in: rainOf(cell.mrms_iemre_grid_i, cell.mrms_iemre_grid_j) })) }) });
  // A relay with IEM's cache rule. Coordinates sit mid-cell, so float edges never matter.
  const fakeIem = () => {
    const cache = new Map();
    return jest.fn(async (url) => {
      const asked = parse(url);
      const key = `${asked.window}|${Math.round((asked.lon + 126) / 0.125)}:${Math.round((asked.lat - 23) / 0.125)}`;
      if (!cache.has(key)) cache.set(key, ownCell(asked));
      return answer(cache.get(key));
    });
  };
  // One home at the middle of each of the 144 1 km cells in the IEMRE cell around 27.5N / 82.375W.
  const homes = [];
  for (let a = 0; a < 12; a += 1) {
    for (let b = 0; b < 12; b += 1) homes.push({ latitude: Number((27.445 + 0.01 * b).toFixed(4)), longitude: Number((-82.425 + 0.01 * a).toFixed(4)) });
  }
  const ownRain = ({ latitude, longitude }) => Math.round(rainOf(Math.floor((longitude + 126) * 100), Math.floor((latitude - 23) * 100)) * 100) / 100;

  test('the cache cell is the nearest IEMRE point; a coordinate halfway between two points takes both', () => {
    // -82.43 is 0.56 of the way across its cell: nearest is the next point, not the floor.
    expect(mrmsInternals.iemreCacheCells(27.5, -82.43)).toEqual(['349:36']);
    expect(mrmsInternals.iemreCacheCells(27.5, -82.44)).toEqual(['348:36']);
    expect(mrmsInternals.iemreCacheCells(27.5, -82.4375)).toEqual(['348:36', '349:36']);
  });

  test('every home in one cache cell gets its own rain, one sweep after another', async () => {
    global.fetch = fakeIem();
    for (let sweep = 0; sweep < 2; sweep += 1) {
      for (const home of homes) {
        const out = await fetchMrmsDailyRain({ ...home, ...WEEK });
        expect(out).toEqual({ days: weekDates.map((date) => ({ date, inches: ownRain(home) })), complete: true });
      }
    }
    // One request per home per sweep: the ledger sends it straight to a window no neighbor holds.
    expect(global.fetch).toHaveBeenCalledTimes(2 * homes.length);
  });

  test('without the ledger the same sweep leaves a home with no rain (the 11-02 failure)', async () => {
    global.fetch = fakeIem();
    const missed = [];
    for (const home of homes) {
      mrmsInternals.clearWindowLedger();
      if (await fetchMrmsDailyRain({ ...home, ...WEEK }) == null) missed.push(home);
    }
    expect(missed.length).toBeGreaterThan(0);
  });

  test("a window the relay answered with a stranger's cell is skipped by the next home", async () => {
    const [home, neighbor] = homes;
    // Something outside this process asked the week first in this cache cell.
    const stranger = { mrms_iemre_grid_i: 4350, mrms_iemre_grid_j: 460 };
    global.fetch = jest.fn(async (url) => {
      const asked = parse(url);
      return answer(asked.window === `${WEEK.start}/${WEEK.end}` ? stranger : ownCell(asked));
    });
    expect((await fetchMrmsDailyRain({ ...home, ...WEEK })).complete).toBe(true);
    expect(global.fetch).toHaveBeenCalledTimes(2);
    global.fetch.mockClear();
    expect((await fetchMrmsDailyRain({ ...neighbor, ...WEEK })).complete).toBe(true);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(global.fetch.mock.calls[0][0]).not.toContain(`/${WEEK.start}/${WEEK.end}/`);
  });

  test('a hold ends after the hour, and the same home reuses its own window', async () => {
    const [home, neighbor] = homes;
    let now = Date.parse('2026-11-02T12:00:00Z');
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    global.fetch = fakeIem();
    await fetchMrmsDailyRain({ ...home, ...WEEK });
    await fetchMrmsDailyRain({ ...home, ...WEEK });
    expect(global.fetch.mock.calls.map(([url]) => parse(url).window)).toEqual([`${WEEK.start}/${WEEK.end}`, `${WEEK.start}/${WEEK.end}`]);
    global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ data: weekDates.map((date) => ({ date, mrms_precip_in: 0 })) }) }));
    await fetchMrmsDailyRain({ ...neighbor, ...WEEK });
    expect(global.fetch.mock.calls[0][0]).not.toContain(`/${WEEK.start}/${WEEK.end}/`);
    now += 65 * 60 * 1000;
    global.fetch.mockClear();
    await fetchMrmsDailyRain({ ...neighbor, ...WEEK });
    expect(global.fetch.mock.calls[0][0]).toContain(`/${WEEK.start}/${WEEK.end}/`);
  });
});
