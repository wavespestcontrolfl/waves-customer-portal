// The storm warnings on Board: which ones, for how long, and what is said when the weather service does not answer.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const NOW = Date.parse('2026-12-24T21:20:00Z');
const later = (minutes) => NOW + minutes * 60000;
const [MANATEE, COLUMBIA] = ['012081', '012023'];
const SHAPE = { type: 'Polygon', coordinates: [[[-82.71, 27.45], [-82.29, 27.73], [-82.13, 27.47], [-82.71, 27.45]]] };
const warning = (event, more = {}) => ({
  geometry: SHAPE, properties: { id: event, event, ends: '2026-12-24T16:45:00-05:00', expires: '2026-12-24T16:30:00-05:00', geocode: { SAME: [MANATEE] }, ...more },
});
const realFetch = global.fetch;
let getStormWarnings;
const answer = (features) => { global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ features }) })); };
const down = () => { global.fetch = jest.fn(async () => ({ ok: false, status: 503 })); };

beforeEach(() => { jest.isolateModules(() => { ({ getStormWarnings } = require('../services/weather-forecast')); }); });
afterEach(() => { global.fetch = realFetch; });

it('gives the warnings of our counties with their outline and end, the worst first', async () => {
  answer([
    warning('Severe Thunderstorm Warning'), warning('Tornado Warning', { ends: null }), warning('Hurricane Warning'),
    warning('Flood Warning'), warning('Tornado Warning', { geocode: { SAME: [COLUMBIA] } }),
  ]);
  const all = await getStormWarnings(NOW);
  expect(all.map(({ event }) => event)).toEqual(['Tornado Warning', 'Hurricane Warning', 'Severe Thunderstorm Warning']);
  expect(all[2]).toEqual({
    id: 'Severe Thunderstorm Warning', event: 'Severe Thunderstorm Warning', ends: '2026-12-24T16:45:00-05:00',
    areas: [[{ lat: 27.45, lng: -82.71 }, { lat: 27.73, lng: -82.29 }, { lat: 27.47, lng: -82.13 }, { lat: 27.45, lng: -82.71 }]],
  });
  expect(all[0].ends).toBe('2026-12-24T16:30:00-05:00');
});

it('takes one with no outline, and one in several pieces', async () => {
  answer([warning('Hurricane Warning', {}), warning('Flash Flood Warning')]);
  const features = (await (await global.fetch()).json()).features;
  features[0].geometry = null;
  features[1].geometry = { type: 'MultiPolygon', coordinates: [SHAPE.coordinates, SHAPE.coordinates] };
  expect((await getStormWarnings(NOW)).map(({ areas }) => areas.length)).toEqual([0, 2]);
});

it('asks once a minute, however many boards are open, and drops one that is over', async () => {
  answer([warning('Severe Thunderstorm Warning')]);
  const both = await Promise.all([getStormWarnings(NOW), getStormWarnings(NOW)]);
  expect(both.map((all) => all.length)).toEqual([1, 1]);
  await getStormWarnings(NOW + 30000);
  expect(global.fetch).toHaveBeenCalledTimes(1);
  expect(await getStormWarnings(later(26))).toEqual([]);
  expect(global.fetch).toHaveBeenCalledTimes(2);
});

it('keeps what it knew for 5 minutes without an answer, then does not know: that is never "none"', async () => {
  answer([warning('Severe Thunderstorm Warning')]);
  await getStormWarnings(NOW);
  down();
  expect(await getStormWarnings(later(4))).toHaveLength(1);
  expect(await getStormWarnings(later(5))).toBeNull();
  answer([]);
  expect(await getStormWarnings(later(6))).toEqual([]);
});

it('asks once a minute too while the weather service is down, and the boards that wait share its answer', async () => {
  down();
  const all = await Promise.all([getStormWarnings(NOW), getStormWarnings(NOW)]);
  for (const second of [1, 2, 30, 59]) all.push(await getStormWarnings(NOW + second * 1000));
  expect(all).toEqual(Array(6).fill(null));
  expect(global.fetch).toHaveBeenCalledTimes(1);
  answer([]);
  expect(await getStormWarnings(later(1))).toEqual([]);
});
