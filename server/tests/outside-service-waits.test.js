/**
 * Speed rule 6: a public page never waits more than 2.5 seconds on an outside service when there is something to show.
 * The outside calls are fakes that answer after a set time; the clock is faked, so the waits are exact.
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/pest-forecast/history', () => ({
  ...jest.requireActual('../services/pest-forecast/history'), historyEnabled: jest.fn(() => false), readPreviousForecast: jest.fn(async () => null),
  readSnapshot: jest.fn(async () => null),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/mrms-qpe', () => ({ fetchMrmsDailyRain: jest.fn() }));
jest.mock('../services/google-business', () => ({ listLocalPosts: jest.fn(async () => []) }));
jest.mock('../services/service-report/application-conditions', () => ({ fetchServiceWeekWeather: jest.fn() }));
jest.mock('../services/irrigation-weekly-email', () => ({ fetchUpcomingWeekForecast: jest.fn() }));

const { etDateString } = require('../utils/datetime-et');

const MIN = 60 * 1000;
const START = new Date('2026-07-15T14:00:00Z'); // 10 AM in Florida
const after = (ms, value) => new Promise((resolve) => { setTimeout(() => resolve(value), ms); });

// The answer and how long the page waited for it.
async function timed(start) {
  const from = Date.now();
  let done = null;
  start().then((value) => { done = { value, ms: Date.now() - from }; });
  for (let i = 0; i < 200 && !done; i += 1) await jest.advanceTimersByTimeAsync(100);
  return done;
}

let fetchBefore;
beforeEach(() => {
  jest.resetModules();
  jest.useFakeTimers({ now: START });
  fetchBefore = global.fetch;
});
afterEach(() => {
  global.fetch = fetchBefore;
  jest.useRealTimers();
});

describe('the pest forecast', () => {
  const PERIODS = [{ isDaytime: true, temperature: 94, probabilityOfPrecipitation: { value: 60 } }];
  function setup({ nwsMs = 100, rainMs = 100 }) {
    const waits = { nwsMs, rainMs, rain: 1.25 };
    global.fetch = jest.fn(async (url) => {
      await after(waits.nwsMs);
      const properties = String(url).includes('/points/') ? { forecast: 'https://api.weather.gov/f' } : { periods: PERIODS };
      return { ok: true, json: async () => ({ properties }) };
    });
    require('../services/mrms-qpe').fetchMrmsDailyRain.mockImplementation(({ start }) => after(waits.rainMs, { days: [{ date: start, inches: waits.rain }] }));
    const { getForecastForPage } = require('../services/pest-forecast/forecast');
    return { waits, ask: () => timed(() => getForecastForPage({ location: 'bradenton-fl' })) };
  }

  test('quick services: the full forecast, kept as long as before', async () => {
    const { value, ms } = await setup({}).ask();
    expect(ms).toBeLessThan(500);
    expect(value.forecast.weather).toMatchObject({ temp_high_f: 94, recent_rain_in: 1.25 });
    expect(value.freshUntil).toBe(START.getTime() + 180 * MIN);
  });

  test('a slow rain reading: the forecast without it at 2.5 seconds, kept by nobody, and the full one next', async () => {
    const { ask } = setup({ rainMs: 4000 });
    const first = await ask();
    expect(first.ms).toBe(2500);
    expect(first.value.forecast.weather).toMatchObject({ temp_high_f: 94, recent_rain_in: null });
    expect(first.value.freshUntil).toBe(0);
    await jest.advanceTimersByTimeAsync(3000);
    const next = await ask();
    expect(next.ms).toBeLessThanOrEqual(100);
    expect(next.value.forecast.weather.recent_rain_in).toBe(1.25);
  });

  test('a slow forecast: the rain that is already in counts in the answer at 2.5 seconds', async () => {
    const { ask } = setup({ nwsMs: 3000 });
    const first = await ask();
    expect(first.ms).toBe(2500);
    expect(first.value.forecast.weather).toMatchObject({ temp_high_f: null, recent_rain_in: 1.25 });
    expect(first.value.freshUntil).toBe(0);
    await jest.advanceTimersByTimeAsync(5000);
    expect((await ask()).value.forecast.weather).toMatchObject({ temp_high_f: 94, recent_rain_in: 1.25 });
  });

  test('last week still being read: the weather that is all in counts in the answer at 2.5 seconds', async () => {
    const { ask } = setup({ nwsMs: 1000 });
    const history = require('../services/pest-forecast/history');
    history.historyEnabled.mockReturnValue(true);
    history.readPreviousForecast.mockImplementation(() => after(2600, null));
    const first = await ask();
    expect(first).toMatchObject({ ms: 2500, value: { freshUntil: 0, forecast: { weather: { temp_high_f: 94, recent_rain_in: 1.25 } } } });
  });

  test('today\'s forecast past its time is shown at once, last week still compared, and the newer one next', async () => {
    const { waits, ask } = setup({});
    const history = require('../services/pest-forecast/history');
    history.historyEnabled.mockReturnValue(true);
    const { computeForecast } = require('../services/pest-forecast/forecast');
    const place = require('../services/pest-forecast/locations').BY_SLUG.get('bradenton-fl');
    const lastWeek = computeForecast(place, { hasWeather: true, tempHighF: 94, precipChance: 60, recentRainIn: 1.25, source: 'nws+mrms' }, new Date('2026-07-08T14:00:00Z'));
    history.readPreviousForecast.mockImplementation(async () => lastWeek);
    const morning = await ask();
    waits.rain = 2.5;
    waits.nwsMs = 3000;
    jest.setSystemTime(START.getTime() + 200 * MIN);
    const { value, ms } = await ask();
    expect(ms).toBe(0);
    expect(value).toEqual({ forecast: morning.value.forecast, freshUntil: 0 });
    await jest.advanceTimersByTimeAsync(7000);
    const next = await ask();
    expect(next.value.forecast.weather.recent_rain_in).toBe(2.5);
    expect(next.value.freshUntil).toBeGreaterThan(Date.now());
    expect(value.forecast.pests[0].week_over_week).toMatchObject({ previous_date: '2026-07-08', current_date: '2026-07-15' });
  });

  test('after a release, the forecast the daily history saved today is shown at once, and the live one next', async () => {
    const { ask } = setup({ nwsMs: 1000 });
    const history = require('../services/pest-forecast/history');
    history.historyEnabled.mockReturnValue(true);
    const { computeForecast } = require('../services/pest-forecast/forecast');
    const place = require('../services/pest-forecast/locations').BY_SLUG.get('bradenton-fl');
    const at = (iso) => computeForecast(place, { hasWeather: true, tempHighF: 88, precipChance: 60, recentRainIn: 0.5, source: 'nws+mrms' }, new Date(iso));
    const rows = { '2026-07-15': at('2026-07-15T12:15:00Z'), '2026-07-08': at('2026-07-08T12:15:00Z') };
    history.readSnapshot.mockImplementation((_forecast, day) => after(10, rows[day] || null));
    history.readPreviousForecast.mockImplementation((forecast) => after(10, rows[history.weekBefore(forecast.as_of_date)] || null));
    const first = await ask();
    expect(first.ms).toBeLessThanOrEqual(100);
    expect(first.value.freshUntil).toBe(0);
    expect(first.value.forecast.weather.temp_high_f).toBe(88);
    expect(first.value.forecast.pests[0].week_over_week).toMatchObject({ previous_date: '2026-07-08', current_date: '2026-07-15' });
    await jest.advanceTimersByTimeAsync(5000);
    expect((await ask()).value.forecast.weather.temp_high_f).toBe(94);
  });

  test('many visitors at once cost one read of each saved forecast, shared with the live one', async () => {
    const { ask } = setup({});
    const history = require('../services/pest-forecast/history');
    history.historyEnabled.mockReturnValue(true);
    history.readSnapshot.mockImplementation(() => after(10, null));
    history.readPreviousForecast.mockImplementation(() => after(10, null));
    await Promise.all([ask(), ask(), ask()]);
    expect(history.readSnapshot).toHaveBeenCalledTimes(1);
    expect(history.readPreviousForecast).toHaveBeenCalledTimes(1);
  });

  test.each([['no saved forecast', async () => null], ['a history that cannot be read', async () => { throw new Error('down'); }]])(
    'after a release with %s: the live forecast, as before', async (_name, read) => {
      const { ask } = setup({});
      const history = require('../services/pest-forecast/history');
      history.historyEnabled.mockReturnValue(true);
      history.readSnapshot.mockImplementation(read);
      const { value } = await ask();
      expect(value.forecast.weather.temp_high_f).toBe(94);
      expect(value.freshUntil).toBe(START.getTime() + 180 * MIN);
    },
  );

  test('a saved forecast from today is shown before one with missing weather; one from yesterday is not', async () => {
    const { waits, ask } = setup({});
    await ask();
    Object.assign(waits, { nwsMs: 3000, rainMs: 3000 });
    jest.setSystemTime(START.getTime() + 200 * MIN);
    const today = await ask();
    expect(today).toMatchObject({ ms: 0, value: { freshUntil: 0, forecast: { weather: { recent_rain_in: 1.25 } } } });
    await jest.advanceTimersByTimeAsync(20000);
    jest.setSystemTime(START.getTime() + 24 * 60 * MIN);
    const tomorrow = await ask();
    expect(tomorrow.ms).toBe(2500);
    expect(tomorrow.value.forecast.as_of_date).toBe('2026-07-16');
    expect(tomorrow.value.forecast.weather.recent_rain_in).toBeNull();
  });
});

describe('the watering plan', () => {
  function setup({ rain = { rainInches: 1.2, et0Inches: 1.1, rainSource: 'mrms' }, ms = 100 } = {}) {
    const waits = { rain, ms, forecastMs: 100 };
    require('../services/service-report/application-conditions').fetchServiceWeekWeather.mockImplementation(() => after(waits.ms, waits.rain));
    require('../services/irrigation-weekly-email').fetchUpcomingWeekForecast.mockImplementation(() => after(waits.forecastMs, { rainInches: 0.4, et0Inches: 1.2, days: 5 }));
    const { getPublicWateringPlan } = require('../services/public-watering-plan');
    return { waits, ask: () => timed(() => getPublicWateringPlan({ location: 'bradenton-fl' })) };
  }

  test('a slow read is answered from the weather saved earlier today, with no time left on it', async () => {
    const { waits, ask } = setup();
    const first = await ask();
    waits.ms = 4000;
    jest.setSystemTime(START.getTime() + 200 * MIN);
    const slow = await ask();
    expect(slow.ms).toBe(2500);
    expect(slow.value.body).toEqual(first.value.body);
    expect(slow.value.freshUntil).toBeLessThan(Date.now());
  });

  test('a slow forecast is answered with the rain that is already in, not the rain saved earlier', async () => {
    const { waits, ask } = setup();
    await ask();
    Object.assign(waits, { rain: { rainInches: 2.4, et0Inches: 1.1, rainSource: 'mrms' }, forecastMs: 4000 });
    jest.setSystemTime(START.getTime() + 200 * MIN);
    const slow = await ask();
    expect(slow.ms).toBe(2500);
    expect(slow.value.body).toMatchObject({ rain: { last7Inches: 2.4 }, forecast: { rainInches: 0.4 } });
  });

  test('with the rain in and no forecast read today it waits for the forecast', async () => {
    const { waits, ask } = setup();
    waits.forecastMs = 4000;
    const cold = await ask();
    expect(cold.ms).toBe(4000);
    expect(cold.value.body.forecast.rainInches).toBe(0.4);
  });

  test('with no rain saved from today it waits for the rain, so a wet lawn is never told to water', async () => {
    const { waits, ask } = setup({ ms: 4000 });
    const cold = await ask();
    expect(cold.ms).toBe(4000);
    expect(cold.value.body.rain.last7Inches).toBe(1.2);
    jest.setSystemTime(START.getTime() + 24 * 60 * MIN);
    waits.rain = { rainInches: 2, et0Inches: 1, rainSource: 'mrms' };
    const nextDay = await ask();
    expect(nextDay.ms).toBe(4000);
    expect(nextDay.value.body).toMatchObject({ asOf: etDateString(new Date()), rain: { last7Inches: 2 } });
  });
});

describe('the social feed', () => {
  // Only the YouTube source answers here; it marks each reading with its number.
  function setup() {
    const waits = { ms: 100 };
    let reading = 0;
    process.env.YOUTUBE_CHANNEL_ID = 'test-channel';
    global.fetch = jest.fn(async () => {
      reading += 1;
      const id = `video${reading}`;
      await after(waits.ms);
      return { ok: true, status: 200, text: async () => `<feed><entry><yt:videoId>${id}</yt:videoId><title>${id}</title><published>2026-07-01T00:00:00Z</published></entry></feed>`, json: async () => ({}) };
    });
    const { getFeed } = require('../services/social-feed');
    return { waits, ask: () => timed(() => getFeed()) };
  }
  afterEach(() => { delete process.env.YOUTUBE_CHANNEL_ID; });

  test('an old copy is shown at once for a day while the next is read, then only after 2.5 seconds', async () => {
    const { waits, ask } = setup();
    const first = await ask();
    expect(first.value.posts).toHaveLength(1);
    waits.ms = 4000;
    jest.setSystemTime(START.getTime() + 20 * 60 * MIN);
    const stale = await ask();
    expect(stale.ms).toBe(0);
    expect(stale.value).toBe(first.value);
    await jest.advanceTimersByTimeAsync(5000);
    const second = await ask();
    expect(second.value).not.toBe(first.value);
    jest.setSystemTime(Date.now() + 25 * 60 * MIN);
    const old = await ask();
    expect(old.ms).toBe(2500);
    expect(old.value).toBe(second.value);
    await jest.advanceTimersByTimeAsync(5000);
    waits.ms = 1000;
    jest.setSystemTime(Date.now() + 25 * 60 * MIN);
    const quick = await ask();
    expect(quick.ms).toBe(1000);
    expect(quick.value.generatedAt > second.value.generatedAt).toBe(true);
  });
});
