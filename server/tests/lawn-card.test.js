'use strict';
// What the lawn card is given for a month: the program's own products and rates, what treats each spot on that grass, the equipment, and
// what a visit knows about the home.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const mockAreas = { propertyOf: jest.fn(), loadActive: jest.fn(), loadActiveLargePatch: jest.fn() };
jest.mock('../services/lawn-trouble-areas', () => mockAreas);
const logger = require('../services/logger');
const { attachLawnCard, withLawnCard } = require('../services/lawn-card');
const v13 = require('../config/lawn-protocol-v13.json');

const step = (grass, month) => v13[grass].visits.find((visit) => visit.month === month);
const split = (text) => text.split('\n').filter(Boolean);
const sopFor = (grass, month) => ({ available: true, service: { programKey: grass, month }, primaryLines: split(step(grass, month).primary), secondaryLines: split(step(grass, month).secondary) });
const card = async (month, grass = 'st_augustine') => (await withLawnCard(sopFor(grass, month), null)).lawn;
const uses = ({ spots }, see) => spots.find((spot) => spot.see === see)?.uses;
const MONTHS = v13.st_augustine.visits.map(({ month }) => month);

const conn = ({ treated = [], nextDay = null } = {}) => Object.assign((table) => {
  const q = { then: (ok) => Promise.resolve(treated).then(ok), first: async (...cols) => (cols.length === 1 ? nextDay && { day: nextDay } : { id: 'v1', property_id: 'p1', scheduled_date: '2026-07-10' }) };
  for (const each of ['where', 'whereIn', 'whereNull', 'whereNotNull', 'orderBy', 'limit', 'select']) q[each] = () => q;
  return table && q;
}, { raw: (sql) => sql });

beforeEach(() => {
  process.env.GATE_LAWN_V13 = 'true';
  jest.clearAllMocks();
  mockAreas.propertyOf.mockResolvedValue('p1');
  mockAreas.loadActive.mockResolvedValue([]);
  mockAreas.loadActiveLargePatch.mockResolvedValue([]);
});

test('each month goes down by hose or spreader as the program has it', async () => {
  const ways = Object.fromEntries(await Promise.all(MONTHS.map(async (month) => [month, (await card(month)).ways.join()])));
  expect(ways).toEqual({ Jan: 'Spray', Feb: 'Spread', Mar: 'Spray', Apr: 'Spread', May: 'Spread', Jun: 'Spray', Jul: 'Spread', Aug: 'Spray', Sep: 'Spray', Oct: 'Spread', Nov: 'Spray', Dec: 'Spray' });
});

test('the whole-lawn rate, the dial and the stain warning are the program\'s own', async () => {
  expect((await card('Jan')).whole).toEqual([expect.objectContaining({ rate: { low: 6, high: null, unit: 'fl oz', gal: 2 }, stains: true })]);
  expect((await card('Feb')).whole).toEqual([expect.objectContaining({ rate: { low: 2.1, high: null, unit: 'lb', gal: null }, dial: expect.objectContaining({ setting: 8 }), stains: false })]);
  // July's 0-0-50 at 1 lb, not its catalog 2 lb (dial 9).
  expect((await card('Jul')).whole).toEqual([expect.objectContaining({ rate: { low: 1, high: null, unit: 'lb', gal: null }, dial: expect.objectContaining({ setting: 7 }), stains: false })]);
});

// A fire ant broadcast is an add-on the office sells, with its own service.
test.each(Object.keys(v13))('%s: every spot product of every month is on its card, and nothing else', async (grass) => {
  const other = { st_augustine: /\bon (bermuda|zoysia)/, bermuda: /\bon zoysia/, zoysia: /\bon bermuda(?! and)/ }[grass];
  for (const month of MONTHS) {
    const { spots, weeds } = await card(month, grass);
    const shown = new Set([...spots.flatMap((spot) => spot.uses.map(({ product }) => product)), ...(weeds?.mix || []).map(({ name }) => name), weeds?.blindside?.name].filter(Boolean));
    const written = split(step(grass, month).secondary).filter((line) => !/^Topchoice/.test(line) && line.split(' — ')[1].split('; ').some((words) => !other.test(words))).map((line) => line.split(' — ')[0]);
    expect([month, [...shown].sort()]).toEqual([month, [...new Set([...written, 'Zylam Insecticide'])].sort()]);
  }
});

test('a use on another grass is left out', async () => {
  expect(uses(await card('Mar'), 'Rust')).toBeUndefined();
  expect(uses(await card('Mar', 'bermuda'), 'Rust')).toBeUndefined();
  expect(uses(await card('Mar', 'zoysia'), 'Rust').map(({ product }) => product)).toEqual(['Velista', 'Gravex 20 EW']);
});

test('spot rates and water are those of the use\'s own words', async () => {
  const july = await card('Jul');
  expect(uses(july, 'Fairy ring')[0].rate).toEqual({ low: 0.5, high: 0.7, unit: 'oz', gal: 2 });
  expect(uses(july, 'Mole crickets')[0].rate).toEqual({ low: 0.5, high: 1, unit: 'fl oz', gal: 2 });
  expect(uses(july, 'Chinch bugs').map(({ product, rate }) => [product, rate])).toEqual([['Arena 50 WDG', { low: 6.2, high: null, unit: 'g', gal: 4 }], ['Dylox 420 SL T&O Insecticide', { low: 6.9, high: null, unit: 'fl oz', gal: 2 }]]);
  expect(uses(await card('Apr'), 'Chinch bugs')[0].rate).toEqual({ low: 6.2, high: null, unit: 'g', gal: 4 });
  expect(uses(await card('Oct', 'zoysia'), 'Dollar spot')[0].rate).toEqual({ low: 0.3, high: 0.5, unit: 'oz', gal: 2 });
  expect(uses(await card('Oct'), 'Take-all')[0].rate).toEqual({ low: 3, high: null, unit: 'fl oz', gal: 5 });
});

test('grubs are Arena at 8.3 g, then Dylox 420 SL; caterpillars have no Crosscheck; each mound has its own amount (owner 2027-01-01)', async () => {
  for (const grass of Object.keys(v13)) {
    const october = await card('Oct', grass);
    expect(uses(october, 'Grubs').map(({ product, rate }) => [product, rate])).toEqual([['Arena 50 WDG', { low: 8.3, high: null, unit: 'g', gal: 4 }], ['Dylox 420 SL T&O Insecticide', { low: 6.9, high: null, unit: 'fl oz', gal: 2 }]]);
    expect(uses(october, 'Mole crickets')).toBeUndefined();
    expect(uses(october, 'Caterpillars').map(({ product }) => product)).toEqual(['Acelepryn Insecticide']);
    for (const month of MONTHS) expect(uses(await card(month, grass), 'Fire ant mounds').map(({ product, mound, when }) => [product, mound, when])).toEqual([
      ['LESCO Crosscheck Plus', { gal: 1, flOz: 1 }, 'Up to 12 in across'], ['LESCO Crosscheck Plus', { gal: 2, flOz: 1 }, 'Over 12 in across']]);
  }
});

test('chinch bugs are Arena, then Dylox 420 SL, in every month from April to October (owner 2027-01-01)', async () => {
  for (const grass of Object.keys(v13)) {
    for (const month of ['Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct']) {
      const chinch = uses(await card(month, grass), 'Chinch bugs');
      expect([grass, month, chinch.map(({ product }) => product)]).toEqual([grass, month, ['Arena 50 WDG', 'Dylox 420 SL T&O Insecticide']]);
      expect(chinch[1].tell).toEqual(['Water it in today, ¼ in']);
    }
  }
});

test('Velista for dollar spot always says its lowest rate needs a second fungicide, as every line of that use does', async () => {
  for (const month of ['Apr', 'May', 'Jun', 'Oct', 'Nov']) {
    for (const grass of ['bermuda', 'zoysia']) {
      expect(uses(await card(month, grass), 'Dollar spot').find(({ product }) => product === 'Velista').how).toContain('At 0.3 oz: mix in a fungicide from another group');
    }
  }
});

test('take-all is never Artavia in October or December, though those lines name it', async () => {
  expect(uses(await card('Oct'), 'Take-all').map(({ product }) => product)).toEqual(['Headway Fungicide']);
  expect(uses(await card('Dec'), 'Take-all')).toBeUndefined();
});

test('large patch has no amount in January, whose lines name no water, and has one in February', async () => {
  expect(uses(await card('Jan'), 'Large patch').map(({ product, rate, held }) => [product, rate, held])).toEqual([['Artavia 2 SC (Azoxy)', null, true], ['Velista', null, true]]);
  expect(uses(await card('Feb'), 'Large patch')[0]).toMatchObject({ held: false, rate: { low: 0.5, high: 0.7, unit: 'oz', gal: 2 } });
});

test('the weed mix is Celsius alone in February and summer, Certainty waits for sedge in the other months, and Blindside is there only when the program has it', async () => {
  expect((await card('Jan')).weeds).toMatchObject({ alone: false, mix: [{ rate: { low: 0.085, unit: 'oz' } }, { rate: { percent: 0.25 } }, { rate: { low: 0.028, unit: 'oz' }, addOn: true, when: 'Only if you see sedge, kyllinga or crowfootgrass' }], blindside: { rate: { low: 0.149, unit: 'oz' } } });
  expect((await card('Feb')).weeds).toMatchObject({ alone: true, how: ['Light spots only, the lawn is greening up', 'In the morning'], blindside: null });
  expect((await card('Jul')).weeds).toMatchObject({ alone: true, how: ['In the morning', 'Watered lawns only'] });
  expect((await card('Apr')).weeds).toBeNull();
  // Alone it goes in 1 gal per 1,000 sq ft, in the Certainty mix 2 (owner 2026-12-28).
  for (const [month, gal] of [['Jan', 2], ['Feb', 1], ['Jul', 1], ['Oct', 2]]) expect((await card(month)).weeds.mix[0].rate.gal).toBe(gal);
});

test('red, sticky blades are Zylam at the label\'s home lawn rate, and the program says the same', async () => {
  for (const month of MONTHS) expect(uses(await card(month), 'Red, sticky blades')).toEqual([expect.objectContaining({ product: 'Zylam Insecticide', rate: { low: 1.8, unit: 'fl oz', gal: 2 } })]);
  for (const { notes } of Object.values(v13)) expect(notes.find((note) => note.startsWith('Pasture mealybug'))).toMatch(/Zylam \(dinotefuran\), 1\.8 fl oz per 1,000 sq ft in 2 gal of water/);
});

test('every picture is there, and the equipment is the month\'s', async () => {
  for (const month of MONTHS) {
    const { whole, spots, weeds, gear, pictures } = await card(month);
    const all = [...whole, ...spots.flatMap((spot) => spot.uses), ...(weeds?.mix || [])].map(({ picture }) => picture);
    expect([month, [...all, ...Object.values(gear).map(({ photo }) => photo), ...Object.values(pictures)].every(Boolean)]).toEqual([month, true]);
  }
  expect(Object.keys((await card('Jan')).gear)).toEqual(expect.arrayContaining(['lawn_rig', 'lawn_gun_tip']));
  expect((await card('Feb')).gear.lawn_rig).toBeUndefined();
  expect((await card('Jul')).gear.hand_spreader).toBeUndefined();
});

test('a visit adds the areas on file, what the last visit treated and the day of the next one', async () => {
  mockAreas.loadActive.mockResolvedValue([{ typeLabel: 'Weeds', placeLabel: 'Front' }, { typeLabel: 'Weeds', placeLabel: 'Back' }, { typeLabel: 'Fungus', placeLabel: 'Back' }]);
  mockAreas.loadActiveLargePatch.mockResolvedValue([{ placeLabel: 'Back' }]);
  const treated = [{ target_pest: 'Chinch bugs', application_date: '2026-06-10' }, { target_pest: 'weeds', application_date: '2026-06-10' }, { target_pest: 'Fairy ring', application_date: '2026-05-01' }];
  const { lawn } = await withLawnCard(sopFor('st_augustine', 'Jul'), conn({ treated, nextDay: '2026-08-10' }), 'v1');
  expect(lawn).toMatchObject({ nextDay: '2026-08-10', seen: { Weeds: 'Front, Back, on file', 'Large patch': 'Back, on file', 'Chinch bugs': 'Last visit' } });
  expect(lawn.seen['Fairy ring']).toBeUndefined();
});

test('a visit that cannot be read still has the month\'s card', async () => {
  const { lawn } = await withLawnCard(sopFor('st_augustine', 'Jul'), () => { throw new Error('down'); }, 'v1');
  expect(lawn).toMatchObject({ month: 'Jul', seen: {}, nextDay: null });
  expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('[lawn-card]'));
});

test('a stop\'s card is made from its own plan lines, and only for its lawn program', async () => {
  const lawn = { isAddon: false, procedure: { programKey: 'st_augustine', visitMonth: 'Feb' }, lines: [
    { role: 'base', raw: 'LESCO 24-0-10 75% PolyPlus OPTI45 Spar-TECH 10% Cl MOP Turfgrass Granular Fertilizer 50 lb. Bag — 2.1 lb per 1,000 sq ft (0.5 lb N), spreader', product: { name: 'Swapped bag' } },
    { role: 'conditional', raw: split(step('st_augustine', 'Feb').secondary)[0], product: { name: 'Celsius WG' } },
    { role: 'base', bermudaStep: true, raw: 'Fixture removal — 1 fl oz per 1,000 sq ft', product: { name: 'Fixture removal' } }] };
  const pest = { isAddon: true, procedure: { programKey: 'pest', visitMonth: null }, lines: [] };
  await attachLawnCard([lawn, pest], 'v1', conn());
  expect(lawn.procedure.lawn).toMatchObject({ ways: ['Spread'], whole: [{ name: 'Swapped bag' }], weeds: { alone: true } });
  expect(pest.procedure.lawn).toBeUndefined();
});

test('another lawn program keeps its written steps', async () => {
  delete process.env.GATE_LAWN_V13;
  expect(await card('Jan')).toBeUndefined();
});

test('a plan with a bag in a hose month has both steps and both sets of equipment', async () => {
  const sop = sopFor('st_augustine', 'Dec');
  const { lawn } = await withLawnCard({ ...sop, primaryLines: [...sop.primaryLines, 'LESCO Elite 0-0-28 — 1.8 lb per 1,000 sq ft, spreader'] }, null);
  expect(lawn.ways).toEqual(['Spray', 'Spread']);
  expect(Object.keys(lawn.gear)).toEqual(expect.arrayContaining(['lawn_rig', 'push_spreader']));
});

test('any other SOP stays as it is', async () => {
  for (const sop of [{ available: true, service: { programKey: 'pest', month: null } }, { available: false }, null]) expect(await withLawnCard(sop, null)).toBe(sop);
});

test('the chinch bug check is one spot with no can and no count, with pictures of the bug, its young and the look-alike (owner 2026-12-31)', async () => {
  const { chinch } = await card('Jun');
  expect(chinch.steps.join(' ')).toContain('hose or the truck');
  expect(chinch.steps.join(' ')).not.toMatch(/\b(?:can|count|4 spots)\b/i);
  expect(chinch.photos.map(({ id }) => id)).toEqual(['chinch-bug-2', 'chinch-bug-4', 'chinch-bug-1', 'chinch-bug-3']);
  expect(chinch.bigEyed).toHaveLength(1);
  expect((await card('Jan')).chinch).toBeNull();
});
