'use strict';
// What the termite foam card is given: the pictures, the label, and the holes and cans its own estimate sold.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const logger = require('../services/logger');
const { attachFoamCards, withFoamCard } = require('../services/termite-foam-card');
const { generateEstimate } = require('../services/pricing-engine/estimate-engine');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');

const connWith = ({ estimateData, label = 'https://example.com/foam.pdf' } = {}) => (table) => {
  const rows = {
    scheduled_services: { id: 'v1', customer_id: 'c1', source_estimate_id: 'e1' },
    estimates: estimateData && { estimate_data: estimateData, pricing_authority: 'SERVER' },
    products_catalog: { label_url: label },
  };
  const q = { where: () => q, whereNull: () => q, orderBy: () => q, limit: () => q, select: async () => [], first: async () => rows[table] || null };
  return q;
};
const visit = async (conn, visitNumber = 4) => {
  const procedure = { programKey: 'termite', visitNumber };
  await attachFoamCards([procedure, null], 'v1', conn);
  return procedure.foam;
};
const row = (service, points) => ({ service, name: 'Fixture foam', points, price: 100 });
const sold = (...items) => ({ result: { oneTime: { items } } });
beforeEach(() => jest.clearAllMocks());

test.each([[5, 1], [6, 2], [10, 2], [15, 3], [20, 4]])('%i holes sold bring %i cans', async (holes, cans) => {
  expect(await visit(connWith({ estimateData: sold(row('foam_drill', holes)) }))).toMatchObject({ holes, cans });
});

test('reads the holes from an estimate the pricing engine wrote', async () => {
  const priced = generateEstimate({ homeSqFt: 2000, lotSqFt: 8000, stories: 1, services: { foam: { points: 8 } } });
  expect(await visit(connWith({ estimateData: { result: mapV1ToLegacyShape(priced), engineResult: priced } }))).toMatchObject({ holes: 8, cans: 2 });
});

test('no estimate, no foam on it, or two foam lines that disagree: no holes and no cans', async () => {
  const mixed = sold(row('foam_drill', 5), row('foam_recurring', 12));
  for (const estimateData of [undefined, sold({ service: 'trenching' }), mixed]) {
    expect(await visit(connWith({ estimateData }))).toMatchObject({ holes: null, cans: null, epa: '499-563' });
  }
});

test('every piece has its picture', async () => {
  const { pictures } = await visit(connWith());
  expect(Object.keys(pictures).filter((key) => !pictures[key])).toEqual([]);
  expect(new Set(Object.values(pictures)).size).toBe(Object.keys(pictures).length);
});

test('a visit or label that cannot be read still has its card', async () => {
  const down = () => { const q = { where: () => q, first: async () => { throw new Error('down'); } }; return q; };
  expect(await visit(down)).toMatchObject({ holes: null, labelUrl: null, parts: ['Bring', 'Check', 'Drill', 'Foam', 'Finish'] });
  expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('[termite-foam-card]'));
});

test('only a foam procedure gets the card', async () => {
  expect(await visit(connWith(), 7)).toBeUndefined();
  expect(await visit(connWith(), '4')).toBeDefined();
});

test('an SOP shows the card for a foam visit, with no holes in the library, and any other SOP stays as it is', async () => {
  const conn = connWith({ estimateData: sold(row('foam_drill', 10)) });
  const sop = { available: true, service: { programKey: 'termite', visitNumber: 4 } };
  expect((await withFoamCard(sop, conn)).foam.holes).toBeNull();
  expect((await withFoamCard(sop, conn, 'v1')).foam.holes).toBe(10);
  for (const other of [{ ...sop, service: { programKey: 'termite', visitNumber: 5 } }, { available: false }, null]) expect(await withFoamCard(other, conn, 'v1')).toBe(other);
});
