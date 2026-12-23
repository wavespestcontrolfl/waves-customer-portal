const mockCalls = [];
let mockRows;
jest.mock('../models/db', () => jest.fn((table) => {
  const chain = { then: (ok, no) => Promise.resolve(table === 'products_catalog' ? mockRows : []).then(ok, no) };
  for (const method of ['where', 'whereRaw', 'whereIn', 'select', 'orderBy']) {
    chain[method] = (...args) => { mockCalls.push([table, method, ...args]); return chain; };
  }
  return chain;
}));
const router = require('../routes/public-products');

test('lists no restricted-use product, and adds the short name and group beside the stored name and category', async () => {
  mockRows = [{ id: 'p1', name: 'Dimension 2EW Dithiopyr 24% Pre-Emergent Liquid Herbicide', display_name: 'Dimension 2EW', category: 'herbicide', updated_at: '2026-12-01' }];
  const res = { json: jest.fn() };
  await router.stack[0].route.stack[0].handle({}, res, (err) => { throw err; });
  expect(mockCalls).toContainEqual(['products_catalog', 'whereRaw', 'restricted_use IS NOT TRUE']);
  expect(res.json.mock.calls[0][0].lastModified).toBe('2026-12-01T00:00:00.000Z');
  expect(res.json.mock.calls[0][0].serviceGroups[0].products[0]).toMatchObject({
    name: 'Dimension 2EW Dithiopyr 24% Pre-Emergent Liquid Herbicide', shortName: 'Dimension 2EW', category: 'herbicide', categoryGroup: 'Herbicide',
  });
});
