jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { getHourlyRainOutlook, getHourlyRainOutlookForScreen, _test } = require('../services/weather-forecast');

const BASE = Date.parse('2026-10-07T10:00:00Z');
const NWS_RAIN = 80;
const BACKUP_RAIN = 30;
const bodies = {
  points: { properties: { forecastHourly: 'https://api.weather.gov/gridpoints/hourly' } },
  hourly: { properties: { periods: [{ startTime: '2026-10-07T06:00:00-04:00', probabilityOfPrecipitation: { value: NWS_RAIN } }] } },
  backup: {
    hourly: {
      time: [0, 1, 2].map((i) => BASE / 1000 + i * 3600),
      precipitation_probability: [BACKUP_RAIN, BACKUP_RAIN, BACKUP_RAIN],
      temperature_2m: [84, 84, 84],
      wind_speed_10m: [5, 5, 5],
    },
  },
};
const kindOf = (url) => (String(url).includes('open-meteo.com') ? 'backup' : String(url).includes('/points/') ? 'points' : 'hourly');

// Each source answers after its own delay, or never (null), and stops when its read is aborted, as fetch does.
function network(delays) {
  global.fetch = jest.fn((url, { signal } = {}) => new Promise((resolve, reject) => {
    const kind = kindOf(url);
    signal?.addEventListener('abort', () => reject(new Error('aborted')));
    if (delays[kind] != null) setTimeout(() => resolve({ ok: true, json: async () => bodies[kind] }), delays[kind]);
  }));
}
const reads = (kind) => global.fetch.mock.calls.filter(([url]) => kindOf(url) === kind).length;

async function timed(read, lat) {
  const from = Date.now();
  let done = null;
  const answer = read(lat, -82.4).then((hours) => { done = { ms: Date.now() - from, rain: hours ? hours[0].rainChance : null }; });
  while (!done && Date.now() - from < 20000) await jest.advanceTimersByTimeAsync(10);
  await answer;
  return done;
}

describe('the forecast for a screen someone waits on', () => {
  let lat = 27.1;
  beforeEach(() => {
    jest.useFakeTimers({ now: BASE });
    process.env.OPEN_METEO_API_KEY = 'test-key';
    _test._cache.clear();
    _test._hourlyCache.clear();
    lat += 0.05; // its own map square, so no read is shared between tests
  });
  afterEach(async () => {
    await jest.advanceTimersByTimeAsync(20000);
    jest.useRealTimers();
    delete global.fetch;
    delete process.env.OPEN_METEO_API_KEY;
  });

  test('NWS at its usual speed answers as before, and the backup is never read', async () => {
    network({ points: 250, hourly: 450, backup: 200 });
    const got = await timed(getHourlyRainOutlookForScreen, lat);
    expect(got.rain).toBe(NWS_RAIN);
    expect(got.ms).toBeLessThan(800);
    expect(reads('backup')).toBe(0);
  });

  test('a slow NWS still wins inside the wait, though the backup answered sooner', async () => {
    network({ points: 1000, hourly: 1000, backup: 200 });
    const got = await timed(getHourlyRainOutlookForScreen, lat);
    expect(got.rain).toBe(NWS_RAIN);
    expect(got.ms).toBeLessThan(2100);
  });

  test('NWS slower than the wait: the backup answers at 2.5 s, and the late NWS answer serves the next look', async () => {
    network({ points: 2000, hourly: 2000, backup: 200 });
    const got = await timed(getHourlyRainOutlookForScreen, lat);
    expect(got.rain).toBe(BACKUP_RAIN);
    expect(got.ms).toBeLessThanOrEqual(2550);
    await jest.advanceTimersByTimeAsync(2000);
    const next = await timed(getHourlyRainOutlookForScreen, lat);
    expect(next.rain).toBe(NWS_RAIN);
    expect(next.ms).toBeLessThan(50);
  });

  test('NWS hangs on the second read: 2.5 s and a forecast, where the plain read takes longer', async () => {
    network({ points: 2000, hourly: null, backup: 200 });
    const got = await timed(getHourlyRainOutlookForScreen, lat);
    expect(got.rain).toBe(BACKUP_RAIN);
    expect(got.ms).toBeLessThanOrEqual(2550);
    await jest.advanceTimersByTimeAsync(20000);
    _test._hourlyCache.clear();
    expect((await timed(getHourlyRainOutlook, lat + 0.02)).ms).toBeGreaterThan(4400);
  });

  test('both sources hang: no forecast after 2.5 s, never an error', async () => {
    network({ points: null, hourly: null, backup: null });
    const got = await timed(getHourlyRainOutlookForScreen, lat);
    expect(got.rain).toBeNull();
    expect(got.ms).toBeLessThanOrEqual(2550);
  });

  test('no map pin: no forecast and no read', async () => {
    network({});
    expect(await getHourlyRainOutlookForScreen(null, null)).toBeNull();
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
