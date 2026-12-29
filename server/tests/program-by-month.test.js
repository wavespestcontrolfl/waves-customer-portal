'use strict';
// The Program tab: what goes down, by service and month, read from the same program lines as the step cards.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const { programByMonth } = require('../services/program-by-month');

const saved = process.env.GATE_LAWN_V13;
beforeEach(() => { process.env.GATE_LAWN_V13 = 'true'; });
afterAll(() => { if (saved === undefined) delete process.env.GATE_LAWN_V13; else process.env.GATE_LAWN_V13 = saved; });

const visit = (service, key) => programByMonth().services.find((each) => each.key === service).visits.find((each) => each.key === key);
const rows = (service, key, title) => visit(service, key).sections.find((section) => section.title.startsWith(title))?.rows || [];
const everyRow = () => programByMonth().services.flatMap(({ key, visits }) => visits.flatMap((each) => each.sections.flatMap((section) => section.rows.map((row) => ({ at: `${key} ${each.key}`, ...row })))));

test('each service has its visits, by month where the program has months', () => {
  const keys = Object.fromEntries(programByMonth().services.map(({ key, visits }) => [key, visits.map((each) => each.key).join(' ')]));
  const year = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec';
  expect(keys).toEqual({ lawn: year, trees: year, pest: 'Regular Ants Ticks Fire ants', mosquito: 'Barrier Event Stations' });
});

test('a pre-emergent is never shown as for every lawn, and goes down in March and October only', () => {
  const found = everyRow().filter(({ at, note }) => at.startsWith('lawn') && /pre-emergent/i.test(note || ''));
  expect(found.map(({ at, name, note }) => [at, name, note])).toEqual([
    ['lawn Mar', 'Dimension 2EW Dithiopyr 24% Pre-Emergent Liquid Herbicide', 'Pre-emergent. Mature, dense lawns only'],
    ['lawn Oct', 'LESCO Stonewall 0.37% 18-0-10', 'Fertilizer and pre-emergent. Mature, dense lawns only'],
  ]);
});

test('nitrogen says so where North Port bans it, and no other month does', () => {
  expect(everyRow().filter(({ note }) => /North Port/.test(note || '')).map(({ at }) => at)).toEqual(['lawn Apr', 'lawn May']);
});

test('July is spots only, and a use for one grass names it', () => {
  expect(visit('lawn', 'Jul').sections.map(({ title }) => title)).toEqual(['If found, per 1,000 sq ft']);
  const rust = rows('lawn', 'Mar', 'If found').filter(({ note }) => note.startsWith('Rust'));
  expect(rust.map(({ name, note, value }) => [name, note, value])).toEqual([['Velista', 'Rust, zoysia', '0.3 to 0.5 oz'], ['Gravex 20 EW', 'Rust, zoysia', '1.2 fl oz']]);
});

test('every row has a name, an amount and a picture, and only January large patch has no rate yet', () => {
  const { pictures } = programByMonth();
  const all = everyRow();
  expect(all.length).toBeGreaterThan(150);
  expect(all.filter(({ name, value }) => !name || !value || /undefined|null|NaN/.test(value))).toEqual([]);
  expect([...new Set(all.map(({ name }) => name))].filter((name) => !pictures[name])).toEqual([]);
  expect(all.filter(({ value }) => value === 'Check label').map(({ at, note }) => `${at} ${note}`)).toEqual(['lawn Jan Large patch', 'lawn Jan Large patch']);
});

test('no two rows of a section look alike', () => {
  for (const { visits } of programByMonth().services) for (const { key, sections } of visits) for (const section of sections) {
    const names = section.rows.map(({ name, note }) => `${name} ${note}`);
    expect([key, names.length]).toEqual([key, new Set(names).size]);
  }
});

test('a plant dose by size keeps its own words, and an area dose shows its range', () => {
  const [snapshot, palm] = rows('trees', 'Mar', 'If due');
  expect([snapshot.value, snapshot.note]).toEqual(['2.3 to 4.6 lb', 'Weed barrier, per 1,000 sq ft']);
  expect([palm.value, palm.amount[0]]).toEqual(['By size', 'Palms: lb per palm from the canopy chart']);
});

test('pest and mosquito amounts and limits are the protocol\'s own', () => {
  expect(rows('pest', 'Regular', 'Per gallon').map(({ value }) => value)).toEqual(['0.625 fl oz', '0.4 fl oz', '0.0625 fl oz', '10 g']);
  // A choice stays with its rule: cut in two it would read as a rule of its own.
  expect(rows('pest', 'Regular', 'Per gallon')[1].limits[0]).toMatch(/^Per calendar year: 4 .*; or 2 .*; or 2 at 0\.8$/);
  expect(rows('pest', 'Fire ants', 'Nothing')[0]).toMatchObject({ value: '2 lb per 1,000 sq ft', how: expect.arrayContaining(['Certified applicator only (RUP)']) });
  expect(rows('mosquito', 'Barrier', 'Then in turns').map(({ name, value }) => [name, value])).toEqual([['LESCO Crosscheck Plus', '1 fl oz'], ['Suspend Polyzone', '0.75 fl oz']]);
});

test('without the v13 lawn program there is no lawn, never another program\'s amounts', () => {
  delete process.env.GATE_LAWN_V13;
  expect(programByMonth().services.map(({ key }) => key)).toEqual(['trees', 'pest', 'mosquito']);
});

test('it carries no price', () => {
  const { services } = programByMonth();
  expect(JSON.stringify(services)).not.toMatch(/\$|cost|price/i);
});
