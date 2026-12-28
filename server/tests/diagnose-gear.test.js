'use strict';
// Which of our equipment each Diagnose answer shows, and what there is to order. Synthetic Equipment rows.
let mockTables;
jest.mock('../models/db', () => jest.fn((table) => {
  const rows = mockTables[table];
  const query = { whereNotIn: () => query, where: () => query, whereIn: (_column, names) => { query.names = names; return query; },
    select: async () => { if (rows instanceof Error) throw rows; return rows.filter(({ name }) => !query.names || query.names.includes(name)); } };
  return query;
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const ANSWERS = require('../data/diagnose-answers.json');
const { gearFor, GEAR_FOR, WORDS } = require('../services/diagnose-gear');
const { GEAR } = require('../services/visit-gear');

const OURS = ['FlowZone Typhoon 2.5 #1', 'B&G 1 gal sprayer N124-S', 'LESCO 50 lb broadcast spreader', 'LESCO 5 lb handheld spreader', 'B&G Bulb Dust-R hand duster', 'FlowZone soil injector kit', 'Bucket with lid'].map((name) => ({ name, kit_key: null }));
const without = (word) => OURS.filter(({ name }) => !name.toLowerCase().includes(word));
const office = { isAdmin: true, actorId: 'office' };
const toolsOf = async (slug, viewer = office) => (await gearFor([slug], viewer)).get(slug);
beforeEach(() => { mockTables = { equipment: OURS, item_asks: [] }; });

test('every answer with a product says its tools, and no other slug is named', () => {
  expect(Object.keys(GEAR_FOR).sort()).toEqual(ANSWERS.filter(({ answer }) => answer === 'use').map(({ slug }) => slug).sort());
  const keys = [...new Set(Object.values(GEAR_FOR).flat().map(({ key }) => key))];
  expect(keys.filter((key) => !GEAR[key] || !WORDS[key])).toEqual([]);
  expect(Object.values(GEAR).map(({ machine }) => machine).filter((name) => OURS.some((row) => row.name === name)).length).toBeGreaterThan(5); // the names above are Equipment's own
});

test('a weed killer goes in the weed backpack alone, and iron only in the bucket', () => {
  const byProduct = (pattern) => ANSWERS.filter(({ use }) => use && pattern.test(use.products.join())).map(({ slug }) => GEAR_FOR[slug].map(({ key }) => key));
  expect(new Set(byProduct(/Celsius|Certainty|Sedgehammer|Dithiopyr/).map(String))).toEqual(new Set(['weed_backpack']));
  expect(Object.entries(GEAR_FOR).filter(([slug, gear]) => gear.some(({ key }) => key === 'weed_backpack') && !['doveweed', 'purple-nutsedge', 'yellow-nutsedge', 'crabgrass'].includes(slug))).toEqual([]);
  expect(new Set(byProduct(/Sequestar/).map(String))).toEqual(new Set(['bucket']));
});

test('shows a tool we have with its picture, and both where either one does it', async () => {
  expect(await toolsOf('fire-ant')).toEqual([{ key: 'hand_spreader', name: 'Hand spreader', note: 'Smallest setting', asked: null, photo: expect.stringMatching(/^data:image/), flow: undefined }]);
  expect((await toolsOf('chinch-bug')).map(({ name, missing }) => [name, missing])).toEqual([['FlowZone backpack', undefined], ['B&G sprayer', undefined]]);
  expect(await toolsOf('ghost-ant')).toEqual([]);
});

test('with one of two tools it shows the one we have; with neither, the first is there to order', async () => {
  mockTables.equipment = without('injector');
  expect((await toolsOf('tea-scale')).map(({ key, missing }) => [key, missing])).toEqual([['bucket', undefined]]);
  mockTables.equipment = without('injector').filter(({ name }) => !/bucket/i.test(name));
  expect((await toolsOf('tea-scale')).map(({ key, missing }) => [key, missing])).toEqual([['soil_injector', true]]);
});

test('a kit key counts whatever the row is called', async () => {
  mockTables.equipment = [{ name: 'Green one', kit_key: 'hand_spreader' }];
  expect((await toolsOf('mole-cricket'))[0].missing).toBeUndefined();
});

test('one on the Order list says so, and a technician is not told who else asked', async () => {
  mockTables = { equipment: without('bulb'), item_asks: [{ name: 'Bulb duster', technician_id: 'sam' }] };
  const asked = async (viewer) => (await toolsOf('yellowjacket', viewer))[0].asked;
  expect(await asked(office)).toBe('On the list');
  expect(await asked({ isAdmin: false, actorId: 'sam' })).toBe('Asked');
  expect(await asked({ isAdmin: false, actorId: 'lee' })).toBe('On the list');
});

test('when Equipment cannot be read nothing is called missing', async () => {
  mockTables.equipment = new Error('down');
  expect((await toolsOf('yellowjacket'))[0].missing).toBeUndefined();
});
