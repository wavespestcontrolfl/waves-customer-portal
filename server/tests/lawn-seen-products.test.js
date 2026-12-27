// What Diagnose shows for a lawn with no visit: the month's own "only if you see it" lines at the program's rates. The program, its
// parser, the dose builder and the notes are the real ones; the staged rows and the catalog are fixtures.
const mockRows = new Map();
const mockCatalog = [];
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/waveguard-plan-engine', () => ({
  ...jest.requireActual('../services/waveguard-plan-engine'),
  getProducts: jest.fn(async () => mockCatalog),
  loadV13RowsForMonth: jest.fn(async () => mockRows),
}));

const { getProducts, loadV13RowsForMonth } = require('../services/waveguard-plan-engine');
const { lawnSeenProducts } = require('../services/lawn-seen-products');

const NAMES = { nutra: 'LESCO Nutra-TECH T&O Micronutrient Package', cel: 'Celsius WG', cert: 'Certainty Turf Herbicide', vel: 'Velista', art: 'Artavia 2 SC (Azoxy)' };
const DECEMBER = new Date('2026-12-26T17:00:00Z');
const saved = process.env.GATE_LAWN_V13;
beforeEach(() => {
  process.env.GATE_LAWN_V13 = 'true';
  mockCatalog.splice(0, mockCatalog.length, ...Object.entries(NAMES).map(([id, name]) => ({ id, name, aliases: [], rate_unit: 'oz', label_verified_at: id === 'cel' ? '2026-10-01' : null, cost_per_unit: 99 })));
  mockRows.clear();
  mockRows.set('nutra', { productId: 'nutra', ratePer1000: 6, rateUnit: 'fl oz', gates: {} });
  mockRows.set('cel', { productId: 'cel', applicationMode: 'spot', ratePer1000: 0.085, rateUnit: 'oz', carrierGalPer1000: 2, gates: {} });
  mockRows.set('cert', { productId: 'cert', applicationMode: 'spot', ratePer1000: 0.028, rateUnit: 'oz', carrierGalPer1000: 2, gates: { tankMixWith: 'Celsius WG' } });
  mockRows.set('vel', { productId: 'vel', applicationMode: 'spot', ratePer1000: null, rateUnit: 'label_rate', carrierGalPer1000: 2, gates: { rateRange: '0.5 to 0.7 oz per 1,000 sq ft' } });
});
afterAll(() => { if (saved === undefined) delete process.env.GATE_LAWN_V13; else process.env.GATE_LAWN_V13 = saved; });

const byId = ({ products }) => Object.fromEntries(products.map((product) => [product.id, product]));

test('is the month\'s own list for what is seen, at the program\'s rate, never its whole-lawn work', async () => {
  const answer = await lawnSeenProducts('st_augustine', { conn: 'conn', now: DECEMBER });
  expect(loadV13RowsForMonth).toHaveBeenCalledWith('conn', 'st_augustine', 'Dec');
  expect(getProducts).toHaveBeenCalledWith('conn', { strict: true });
  expect(answer).toMatchObject({ grass: 'st_augustine', month: 'Dec' });
  const { nutra, cel, cert } = byId(answer);
  expect(nutra).toBeUndefined();
  expect(cel).toMatchObject({ name: NAMES.cel, conditional: true, amountNote: null, lawnDose: { reason: 'Weed spots', rate: { ratePer1000: 0.085, unit: 'oz', galPer1000: 2 } } });
  expect(cel.lawnDose.rateSteps.map(({ ratePer1000 }) => ratePer1000)).toEqual([0.057, 0.085, 0.113]);
  expect(cert).toMatchObject({ amountNote: 'Label rate not yet verified', lawnDose: { notes: ['Tank mix with Celsius WG.'] } });
  expect(JSON.stringify(answer)).not.toMatch(/cost|price|99/);
});

test('a product on two lines shows once, and one the month has no staged row for is left out', async () => {
  const { products } = await lawnSeenProducts('st_augustine', { conn: 'conn', now: DECEMBER });
  expect(products.filter(({ id }) => id === 'vel')).toHaveLength(1);
  expect(products.some(({ id }) => id === 'art')).toBe(false);
});

test('the month is Florida\'s, not the server\'s', async () => {
  await lawnSeenProducts('zoysia', { conn: 'conn', now: new Date('2027-01-01T03:00:00Z') });
  expect(loadV13RowsForMonth).toHaveBeenLastCalledWith('conn', 'zoysia', 'Dec');
});

test('a grass with no lawn program has no answer', async () => {
  expect(await lawnSeenProducts('bahia', { conn: 'conn', now: DECEMBER })).toBeNull();
  expect(await lawnSeenProducts('constructor', { conn: 'conn', now: DECEMBER })).toBeNull();
});
