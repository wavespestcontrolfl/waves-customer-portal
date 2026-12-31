'use strict';
// The Program tab: what goes down, by service and month, read from the same program lines as the step cards.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../models/db', () => jest.fn());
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

test('July has a whole-lawn product and spots, and a use for one grass names it', () => {
  expect(visit('lawn', 'Jul').sections.map(({ title }) => title)).toEqual(['Whole lawn, per 1,000 sq ft', 'If found, per 1,000 sq ft']);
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
  expect(rows('pest', 'Regular', 'Per gallon').map(({ value }) => value)).toEqual(['0.625 fl oz', '0.4 fl oz', '0.0625 fl oz', '10 g', '1 fl oz']);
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

describe('a product of the program, opened', () => {
  const db = require('../models/db');
  const { programProduct } = require('../services/program-by-month');
  const catalog = [
    { id: '00000000-0000-4000-8000-000000000001', name: 'LESCO Crosscheck Plus', category: 'insecticide', epa_reg_number: '10404-120', active_ingredient: 'Bifenthrin', target_pests: ['Fire ants', 'Ticks'] },
    { id: '00000000-0000-4000-8000-000000000002', name: 'Tekko Pro IGR', category: 'IGR', epa_reg_number: '53883-335', active_ingredient: 'Pyriproxyfen', target_pests: null },
    { id: '00000000-0000-4000-8000-000000000003', name: 'Floramite SC/LS 8 oz', category: 'insecticide', epa_reg_number: '70506-537', active_ingredient: 'Bifenazate', target_pests: [] },
    { id: '00000000-0000-4000-8000-000000000004', name: 'Merit 2F', category: 'insecticide', epa_reg_number: '432-1312', active_ingredient: 'Imidacloprid', target_pests: null },
    { id: '00000000-0000-4000-8000-000000000005', name: 'Atticus Antapex WSG', category: 'insecticide', epa_reg_number: '91234-401', active_ingredient: 'Dinotefuran', target_pests: null },
    { id: '00000000-0000-4000-8000-000000000006', name: 'Advion Ant Bait Gel', category: 'bait', epa_reg_number: '100-1498', active_ingredient: 'Indoxacarb', target_pests: null },
  ];
  beforeEach(() => {
    db.mockImplementation((table) => {
      const query = { where: () => query, whereIn: () => query, andWhere: () => query, select: () => query, then: (done, failed) => Promise.resolve(table === 'products_catalog' ? catalog : []).then(done, failed) };
      return query;
    });
  });

  test('says what it works on, from the catalog, and what of its visit may share the tank', async () => {
    const { id, worksOn, pairs } = await programProduct({ service: 'pest', visit: 'Ticks', name: 'LESCO Crosscheck Plus' });
    expect([id, worksOn]).toEqual([catalog[0].id, ['Fire ants', 'Ticks']]);
    expect(pairs.map(({ productBName, verdict, jarTestRequired }) => [productBName, verdict, jarTestRequired])).toEqual([['Tekko Pro IGR', 'ok', true]]);
  });

  test('an empty list falls back to the label, and a name that differs is found by its EPA number', async () => {
    const floramite = programByMonth().services.find(({ key }) => key === 'trees').visits.find(({ sections }) => sections.some(({ rows: all }) => all.some(({ name }) => name === 'Floramite SC')));
    const { id, worksOn } = await programProduct({ service: 'trees', visit: floramite.key, name: 'Floramite SC' });
    expect(id).toBe(catalog[2].id);
    expect(worksOn).toContain('Twospotted spider mites');
  });

  test('a tree product found keeps its label limits, and its most is not rounded up', () => {
    const found = programByMonth().services.find(({ key }) => key === 'trees').visits.flatMap(({ sections }) => sections.flatMap(({ title, rows: all }) => (/If found/.test(title) ? all : [])));
    const first = (name, see) => found.find((row) => row.name === name && row.note === see);
    expect(first('Merit 2F', 'Borers').limits).toContain('A year, per 1,000 sq ft: 0.59 fl oz at most. Lawn imidacloprid counts');
    const tristar = first('TriStar 8.5 SL', 'Whitefly');
    expect(tristar.value).toBe('0.085 to 0.165 fl oz');
    expect(tristar.limits).toEqual(['Mix per 1,000 sq ft: 3.5 gal at most', 'A year, per 1,000 sq ft: 2.12 fl oz at most', 'At most 4 sprays a year, 7 days apart']);
    expect(first('TriTek 1%', 'Mites').value).toBe('1.28 fl oz');
    expect(first('Reliant Systemic Fungicide', 'Root rot on file').value).toBe('0.33 to 0.66 fl oz');
    const dipel = first('DiPel PRO DF', 'Caterpillars, ornamental and shade trees');
    expect([dipel.plants, dipel.value, ...dipel.amount]).toEqual(['Ornamental and shade trees', '0.08 to 0.16 oz', 'Shrubs, flowers and bedding plants: 0.2 to 0.7 oz of product per 1,000 sq ft treated']);
    expect(dipel.limits).toContain('Shrubs, flowers and bedding plants: Measure by area, not by gallons sprayed');
    for (const row of found.filter(({ name }) => !/Manganese/.test(name))) expect(row.limits).not.toEqual([]);
  });

  test('a pest or mosquito spray says how much of the mix goes down', () => {
    const amounts = (service, visit) => programByMonth().services.find(({ key }) => key === service).visits.find(({ key }) => key === visit).sections
      .flatMap(({ title, rows: all }) => (/per gallon/i.test(title) ? all.map(({ name, amount }) => [name, ...amount].join(': ')) : []));
    expect(amounts('pest', 'Regular')).toEqual(['LESCO Crosscheck Plus: Spray about 1.5 gal per 1,000 sq ft', 'Taurus SC: Spray 2 qt per 160 linear ft',
      'LESCO 90/10 Nonionic Surfactant: 0.25 fl oz in the 4 gal FlowZone', 'Atticus Antapex WSG: Spray 1 gal per 1,000 sq ft', 'Gentrol IGR: Spray 1 gal per 1,500 sq ft']);
    expect(amounts('mosquito', 'Barrier').filter((line) => /Polyzone/.test(line))).toEqual(['Suspend Polyzone: Spray 1 gal per 1,500 sq ft', 'Suspend Polyzone: Spray 1 gal per 1,000 sq ft']);
  });

  test('a spread product says where it does not go', () => {
    const spread = programByMonth().services.find(({ key }) => key === 'trees').visits.flatMap(({ sections }) => sections.flatMap(({ title, rows: all }) => (title === 'If due' ? all : [])));
    expect(spread.find(({ name }) => /Snapshot/.test(name)).stop).toEqual(['Annual flowers, now or within a year', 'New plants, until the soil settles', 'Groundcover still filling in']);
    for (const row of spread.filter(({ name }) => /^LESCO/.test(name))) expect(row.how.join()).toMatch(/10 ft from ponds/);
  });

  test('a spray alone on its visit can still be checked with another product; a bait cannot', async () => {
    expect(await programProduct({ service: 'pest', visit: 'Ants', name: 'Atticus Antapex WSG' })).toMatchObject({ sprayed: true, pairs: [] });
    expect(await programProduct({ service: 'pest', visit: 'Ants', name: 'Advion Ant Bait Gel' })).toMatchObject({ sprayed: false, pairs: [] });
  });

  test('a soil drench on a tree has no tank, and a product not on the visit is refused', async () => {
    const month = programByMonth().services.find(({ key }) => key === 'trees').visits.find(({ sections }) => sections.some(({ rows: all }) => all.some(({ name }) => name === 'Merit 2F')));
    expect(await programProduct({ service: 'trees', visit: month.key, name: 'Merit 2F' })).toMatchObject({ sprayed: false, pairs: [] });
    expect(await programProduct({ service: 'pest', visit: 'Regular', name: 'Velista' })).toBeNull();
    expect(await programProduct({ service: 'nope', visit: 'Regular', name: 'Velista' })).toBeNull();
  });
});
