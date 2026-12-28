// Owner 2026-12-26: "will it rain at 3?" and "how's tomorrow?" get each work hour, from the shared hourly reader.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/weather-forecast', () => ({ getHourlyRainOutlook: jest.fn() }));
const mockDays = [];
jest.mock('../models/db', () => {
  const chain = {};
  for (const method of ['join', 'whereNotIn', 'orderByRaw', 'limit', 'select', 'timeout']) chain[method] = () => chain;
  chain.where = (terms) => { mockDays.push(terms['ss.scheduled_date']); return chain; };
  chain.then = (resolve) => Promise.resolve([{ status: 'confirmed', latitude: 27.61, longitude: -82.61 }]).then(resolve);
  return Object.assign(() => chain, { raw: (sql) => sql });
});

const { getHourlyRainOutlook } = require('../services/weather-forecast');
const { executeTechTool } = require('../services/intelligence-bar/tech-tools');

const hour = (startTime, more = {}) => ({ startTime, rainChance: 10, shortForecast: 'Sunny', hasThunder: false, temperatureF: 80.4, windMph: 6, windDirection: 'E', ...more });
const ask = (when) => executeTechTool('get_weather_conditions', { when }, { techId: 'tech-1' });

beforeEach(() => {
  mockDays.length = 0;
  jest.useFakeTimers({ now: new Date('2026-07-10T14:20:00-04:00'), doNotFake: ['nextTick', 'setImmediate'] });
  getHourlyRainOutlook.mockResolvedValue([
    hour('2026-07-10T13:00:00-04:00'), hour('2026-07-10T14:00:00-04:00'),
    hour('2026-07-10T15:00:00-04:00', { rainChance: 60, hasThunder: true, shortForecast: 'Thunderstorms' }),
    hour('2026-07-10T16:00:00-04:00', { windMph: 15 }), hour('2026-07-10T17:00:00-04:00', { windMph: null }),
    hour('2026-07-10T23:00:00-04:00'), hour('2026-07-11T05:00:00-04:00'), hour('2026-07-11T07:00:00-04:00'), hour('2026-07-12T09:00:00-04:00'),
  ]);
});
afterEach(() => jest.useRealTimers());

test('today: the work hours left, and a missing reading is never called good', async () => {
  const answer = await ask('today');
  expect(answer).toMatchObject({ date: '2026-07-10', location_source: 'next_stop' });
  expect(answer.hours.map(({ time, spray_conditions }) => [time, spray_conditions])).toEqual([['2 PM', 'good'], ['3 PM', 'rain_likely'], ['4 PM', 'too_windy'], ['5 PM', 'unknown']]);
  expect(answer.hours[1]).toMatchObject({ forecast: 'Thunderstorms', rain_probability: 60, thunder: true, temperature: 80 });
});

test('tomorrow: that day\'s work hours, at that day\'s first stop', async () => {
  expect((await ask('tomorrow')).hours.map(({ time }) => time)).toEqual(['7 AM']);
  expect(mockDays).toEqual(['2026-07-11']);
  expect(getHourlyRainOutlook).toHaveBeenCalledWith(27.61, -82.61);
});

test('a forecast that cannot be read says so', async () => {
  getHourlyRainOutlook.mockResolvedValue(null);
  expect(await ask('tomorrow')).toEqual({ error: 'Could not fetch the forecast' });
});
