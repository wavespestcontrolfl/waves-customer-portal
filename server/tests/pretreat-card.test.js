'use strict';
// What the termite pre-treat card is given: the products that are cleared, and what the estimate sold.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const mockJob = jest.fn();
jest.mock('../services/pretreat-estimate-job', () => ({ resolvePretreatEstimateJob: (...args) => mockJob(...args) }));
const { attachPretreatCards, pretreatCard, withPretreatCard } = require('../services/pretreat-card');

const CATALOG = [{ epa_reg_number: '7969-210', label_url: 'https://example.test/termidor.pdf' }];
const conn = (table) => (table === 'products_catalog'
  ? { whereIn: () => ({ where: () => ({ select: async () => CATALOG }) }) }
  : { where: () => ({ first: async () => ({ id: 'v1', customer_id: 'c1' }) }) });
const names = (card) => card.products.map((product) => product.name);
const visit = async (job) => {
  mockJob.mockResolvedValue(job);
  const procedure = { programKey: 'termite', visitNumber: 7 };
  await attachPretreatCards([procedure, null], 'v1', conn);
  return procedure.pretreat;
};

afterEach(() => { delete process.env.GATE_PRETREAT_CROSSCHECK; });

test('Crosscheck Plus is offered only once its switch is on', async () => {
  expect(names(await pretreatCard(conn))).toEqual(['Termidor SC', 'Taurus SC']);
  process.env.GATE_PRETREAT_CROSSCHECK = 'true';
  expect(names(await pretreatCard(conn))).toEqual(['Termidor SC', 'Taurus SC', 'LESCO Crosscheck Plus']);
});

test('a visit shows the product and slab size its estimate sold', async () => {
  const card = await visit({ squareFootage: 2000, productName: 'Taurus SC' });
  expect(names(card)).toEqual(['Taurus SC']);
  expect(card).toMatchObject({ slabSqFt: 2000 });
  expect(card.notReady).toBeUndefined();
});

test('a job sold with a product that is not cleared never shows another product in its place', async () => {
  expect(await visit({ squareFootage: 2000, productName: 'LESCO Crosscheck Plus' })).toMatchObject({ products: [], notReady: 'LESCO Crosscheck Plus' });
});

test('with no estimate the technician picks the product', async () => {
  expect(names(await visit(null))).toEqual(['Termidor SC', 'Taurus SC']);
});

test('only the pre-treat procedure gets the card', async () => {
  const other = { programKey: 'termite', visitNumber: 3 };
  await attachPretreatCards([other], 'v1', conn);
  expect(other.pretreat).toBeUndefined();
});

test('every item has its picture, and the label opens when it is on file', async () => {
  const card = await pretreatCard(conn);
  expect(Object.values(card.pictures).every(Boolean)).toBe(true);
  expect(Object.values(card.steps).map((page) => page[0].title)).toEqual(['Safety', 'Safety']);
  expect(card.products[0]).toMatchObject({ labelUrl: 'https://example.test/termidor.pdf', picture: expect.any(String), labelPicture: expect.any(String) });
});

test('labels that cannot be read leave the card standing', async () => {
  expect(names(await pretreatCard(() => { throw new Error('down'); }))).toEqual(['Termidor SC', 'Taurus SC']);
});

test('an SOP shows the card for a pre-treat, and any other SOP stays as it is', async () => {
  const sop = { available: true, service: { programKey: 'termite', visitNumber: 7 } };
  mockJob.mockResolvedValue({ squareFootage: 900, productName: null });
  expect((await withPretreatCard(sop, conn)).pretreat).toMatchObject({ slabSqFt: null, parts: ['Bring', 'Check', 'Mix', 'Spray', 'Finish'] });
  expect((await withPretreatCard(sop, conn, 'v1')).pretreat.slabSqFt).toBe(900);
  for (const other of [{ ...sop, service: { programKey: 'termite', visitNumber: 3 } }, { available: false }, null]) {
    expect(await withPretreatCard(other, conn, 'v1')).toBe(other);
  }
});
