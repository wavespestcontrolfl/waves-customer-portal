'use strict';
// What the palm injection card is given for each visit: the products the program names, each label's doses, the pictures and the labels.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const logger = require('../services/logger');
const { attachPalmCards, withPalmCard } = require('../services/palm-injection-card');

const connWith = (rows) => () => { const q = { whereIn: () => q, where: () => q, select: async () => rows }; return q; };
const visit = async (visitNumber, conn = connWith([])) => {
  const procedure = { programKey: 'palm_injection', visitNumber };
  await attachPalmCards([procedure, null], conn);
  return procedure.palm;
};
const find = (card, key) => card.finds.find((each) => each.key === key);
beforeEach(() => jest.clearAllMocks());

test('each visit has its own steps, and only the visits that inject name a product', async () => {
  expect((await visit(1)).parts).toEqual(['Bring', 'Check', 'Test', 'Finish']);
  expect((await visit(3)).parts).toEqual(['Bring', 'Check', 'Finish']);
  expect((await visit('4')).parts).toEqual(['Bring', 'Check', 'Mix', 'Inject', 'Finish']);
  expect((await visit(1)).finds).toEqual([]);
  expect((await visit(4)).finds.map(({ name, epa }) => [name, epa])).toEqual([['Arbor-OTC', '74578-7']]);
});

test('visit 2 has every product of the program with its EPA number, and none for the two that are not pesticides', async () => {
  const card = await visit(2);
  expect(card.finds.map(({ name, epa }) => [name, epa])).toEqual([['Arbor-OTC', '74578-7'], ['IMA-jet 10', '74578-6'], ['IMA-jet 10', '74578-6'],
    ['Tree-Age G-4', '74578-10'], ['PHOSPHO-jet', '74578-3'], ['PALM-jet Mg', null], ['Mn-jet Fe', null]]);
  expect(card.finds.filter(({ gloves14 }) => gloves14).map(({ key }) => key)).toEqual(['weevil']);
});

test('visit 2 keeps what the program asks for first: a negative test for Arbor-OTC, the soil way for bugs and plant food', async () => {
  const card = await visit(2);
  expect(find(card, 'bronzing').before).toContain('Negative UF test on file, or on the 3-month plan');
  for (const key of ['sucking', 'royal_palm_bug', 'manganese']) expect(find(card, key).before[0]).toMatch(/^Soil/);
});

// Copied from the labels: Tree-Age G-4 low column, IMA-jet 10 per inch, Arbor-OTC by clear trunk.
test('the doses are the labels\' own', async () => {
  const card = await visit(2);
  expect(find(card, 'weevil').widths.map(({ from, rows: [[, low, high]] }) => [from, low, high])).toEqual([[4, 10, 20], [7, 20, 30], [10, 25, 35], [13, 30, 45],
    [16, 40, 55], [19, 50, 60], [22, 55, 70], [25, 65, 80], [28, 70, 90], [31, 80, 100], [34, 85, 110], [37, 90, 120], [40, 120, 240]]);
  const rates = (key) => find(card, key).widths.map(({ from, rows }) => [from, ...rows.map(([, low, high]) => [low, high])]);
  expect(rates('sucking')).toEqual([[0, [1, 2], [2, 4]], [12, [2, 4], [3, 6]], [24, [3, 6]]]);
  expect(rates('royal_palm_bug')).toEqual([[0, [2, 2], [4, 4]], [12, [4, 4], [6, 6]], [24, [6, 6]]]);
  expect(card.otc).toEqual({ sizes: [['Under 6 ft', 16], ['6 to 15 ft', 26], ['Over 15 ft', 35]], batch: { ml: 26.4, grams: 2.8, waterTsp: 5 } });
});

test('every product and tool has its picture, and a product its label when one is on file', async () => {
  const card = await visit(2, connWith([{ name: 'Arborjet Ima-Jet 10', label_url: '/labels/ima-jet-10.pdf' }]));
  expect([...card.finds.map(({ picture }) => picture), ...Object.values(card.pictures)].every(Boolean)).toBe(true);
  expect(find(card, 'royal_palm_bug').labelUrl).toBe('https://portal.wavespestcontrol.com/labels/ima-jet-10.pdf');
  expect(find(card, 'weevil').labelUrl).toBeNull();
});

test('a catalog that cannot be read still leaves the card, with no labels', async () => {
  const card = await visit(4, () => { throw new Error('down'); });
  expect(card.finds[0]).toMatchObject({ name: 'Arbor-OTC', labelUrl: null });
  expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('[palm-injection-card]'));
});

test('only a palm injection visit gets the card, on a stop and in an SOP', async () => {
  const others = [{ programKey: 'tree_shrub', visitNumber: 1 }, { programKey: 'palm_injection', visitNumber: null }];
  await attachPalmCards(others, connWith([]));
  expect(others.map(({ palm }) => palm)).toEqual([undefined, undefined]);
  const sop = { available: true, service: { programKey: 'palm_injection', visitNumber: 3 } };
  expect((await withPalmCard(sop, connWith([]))).palm).toMatchObject({ visit: 3 });
  for (const other of [{ ...sop, service: { programKey: 'pest', visitNumber: 1 } }, { available: false }, null]) expect(await withPalmCard(other, connWith([]))).toBe(other);
});
