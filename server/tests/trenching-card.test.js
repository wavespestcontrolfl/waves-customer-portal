'use strict';
// What the termite trenching card is given: the feet, depth and product its own estimate sold, and never another product's directions.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const { attachTrenchingCards, withTrenchingCard } = require('../services/trenching-card');
const { generateEstimate } = require('../services/pricing-engine/estimate-engine');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');

const LABELS = [{ epa_reg_number: '53883-279', label_url: 'https://example.com/taurus.pdf' }];
const connWith = (estimateData) => (table) => {
  const rows = { scheduled_services: { id: 'v1', customer_id: 'c1', source_estimate_id: 'e1' }, estimates: estimateData && { estimate_data: estimateData, pricing_authority: 'SERVER' } };
  const q = { where: () => q, whereIn: () => q, whereNull: () => q, orderBy: () => q, limit: () => q, select: async () => (table === 'products_catalog' ? LABELS : []), first: async () => rows[table] || null };
  return q;
};
const visit = async (estimateData, visitNumber = 3) => {
  const procedure = { programKey: 'termite', visitNumber };
  await attachTrenchingCards([procedure, null], 'v1', connWith(estimateData));
  return procedure.trenching;
};
const names = (card) => card.products.map(({ name }) => name);
const line = (more) => ({ service: 'trenching', name: 'Trenching', price: 900, dirtLF: 120, concreteLF: 40, trenchDepthFt: 1, productKey: 'taurus_sc', ...more });
const sold = (...items) => ({ result: { oneTime: { items } } });

test('the feet, depth and product come from the estimate', async () => {
  const card = await visit(sold(line()));
  expect(card).toMatchObject({ soilFeet: 120, concreteFeet: 40, depthFt: 1 });
  expect(names(card)).toEqual(['Navigator SC', 'Taurus SC']); // Navigator takes the place of Taurus on a job sold with it
  expect(card.products[1].labelUrl).toBe('https://example.com/taurus.pdf');
  expect(card.notReady).toBeUndefined();
});

test('reads an estimate the pricing engine wrote, stored as text too', async () => {
  const priced = generateEstimate({ homeSqFt: 2000, lotSqFt: 8000, stories: 1, services: { trenching: { perimeterLF: 200, concreteLF: 50, productKey: 'termidor_sc', trenchDepthFt: 1.5 } } });
  const data = { result: mapV1ToLegacyShape(priced), engineResult: priced };
  for (const stored of [data, JSON.stringify(data)]) {
    const card = await visit(stored);
    expect(card).toMatchObject({ soilFeet: 150, concreteFeet: 50, depthFt: 1.5 });
    expect(names(card)).toEqual(['Termidor SC']);
  }
});

test('an estimate that kept the feet only in its words still gives them', async () => {
  expect(await visit(sold({ service: 'trenching', detail: '120 LF dirt + 40 LF concrete | Taurus SC' }))).toMatchObject({ soilFeet: 120, concreteFeet: 40 });
});

test('no estimate, or lines that disagree: no feet, and the technician picks the product', async () => {
  const none = { soilFeet: null, concreteFeet: null, depthFt: null };
  const card = await visit(undefined);
  expect(card).toMatchObject(none);
  expect(names(card)).toEqual(['Navigator SC', 'Taurus SC', 'Termidor SC']);
  expect(await visit(sold(line(), line({ dirtLF: 60, concreteLF: 10, trenchDepthFt: 2 })))).toMatchObject(none);
});

test('a product or strength the card has no directions for shows no other one in its place', async () => {
  expect(await visit(sold(line({ productKey: 'talstar_p' })))).toMatchObject({ products: [], notReady: 'LESCO Crosscheck Plus' });
  expect(await visit(sold(line({ applicationRate: 'high' })))).toMatchObject({ products: [], notReady: 'Taurus SC at 0.125%' });
});

test('a strength typed on the quote counts, whatever the rate says', async () => {
  const quote = (more) => {
    const priced = generateEstimate({ homeSqFt: 2000, lotSqFt: 8000, stories: 1, services: { trenching: { perimeterLF: 200, concreteLF: 50, productKey: 'taurus_sc', trenchDepthFt: 1, applicationRate: 'standard', ...more } } });
    return visit({ result: mapV1ToLegacyShape(priced), engineResult: priced });
  };
  expect(await quote({ customProductOzPerFinishedGallon: 1.6 })).toMatchObject({ products: [], notReady: 'Taurus SC at 0.125%' });
  expect(await quote({ customProductOzPerFinishedGallon: 1.2 })).toMatchObject({ products: [], notReady: 'Taurus SC at 1.2 fl oz a gallon' });
  expect(names(await quote({}))).toEqual(['Navigator SC', 'Taurus SC']);
  // One of two lines is enough.
  expect(await visit(sold(line(), line({ productKey: 'termidor_sc', applicationRate: 'high' })))).toMatchObject({ products: [], notReady: 'Termidor SC at 0.125%' });
});

test('a line of only soil and a line of only concrete never become one job', async () => {
  expect(await visit(sold(line({ concreteLF: 0 }), line({ dirtLF: 0 })))).toMatchObject({ soilFeet: null, concreteFeet: null });
  expect(await visit(sold(line({ concreteLF: 0 })))).toMatchObject({ soilFeet: 120, concreteFeet: 0 });
});

test('an authored proposal gives the sizes and leaves the product to the technician', async () => {
  const card = await visit({ ...sold(line()), proposal: { enabled: true } });
  expect(card.soilFeet).toBe(120);
  expect(names(card)).toHaveLength(3);
});

test('every piece has its picture', async () => {
  const { pictures, products } = await visit();
  expect(Object.keys(pictures).filter((key) => !pictures[key])).toEqual([]);
  expect(products.every(({ picture }) => picture)).toBe(true);
});

test('only trenching gets the card, and the library shows it with no job', async () => {
  expect(await visit(undefined, 7)).toBeUndefined();
  const conn = connWith(sold(line()));
  const sop = { available: true, service: { programKey: 'termite', visitNumber: 3 } };
  expect((await withTrenchingCard(sop, conn)).trenching).toMatchObject({ soilFeet: null, parts: ['Bring', 'Check', 'Mix', 'Treat', 'Finish'] });
  expect((await withTrenchingCard(sop, conn, 'v1')).trenching.soilFeet).toBe(120);
  for (const other of [{ ...sop, service: { programKey: 'termite', visitNumber: 4 } }, { available: false }, null]) expect(await withTrenchingCard(other, conn, 'v1')).toBe(other);
});
