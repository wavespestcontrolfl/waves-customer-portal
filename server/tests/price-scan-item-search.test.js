// The shared store search: one status per store, and a guessed delivery cost never wins.
const { scanProduct } = require('../services/price-scan/scanner');
const { searchStores } = require('../services/price-scan/item-search');

const item = { name: 'Taurus SC', epaReg: '53883-279' };
const offer = (rest = {}) => ({
  name: 'Taurus SC Termiticide', text: 'EPA Reg. No. 53883-279', quantity: '78 oz', price: 100, currency: 'USD',
  availability: 'in_stock', source_url: 'https://store.example/taurus', shipping: { amount: 0, basis: 'free' }, ...rest,
});
// The real matching, with each store's page answer given here.
const search = (answers, wanted = item) => searchStores(wanted, Object.keys(answers).map((name) => ({ vendor_id: name, name })), {
  scan: (product, vendors) => scanProduct(product, vendors, {
    fetchCandidate: async (_adapter, vendor) => {
      const answer = answers[vendor.name];
      if (answer instanceof Error) throw answer;
      return answer;
    },
  }),
});
const store = (result, name) => result.stores.find((row) => row.store === name);

test('says found, not found, blocked and error apart', async () => {
  const result = await search({
    A: offer(), B: null, C: Object.assign(new Error('bot check'), { code: 'VENDOR_BLOCKED' }), D: new Error('timed out'),
  });
  expect(result.stores.map(({ store: name, status }) => [name, status])).toEqual([['A', 'found'], ['B', 'not_found'], ['C', 'blocked'], ['D', 'error']]);
  expect(store(result, 'A').offer).toMatchObject({ priceUsd: 100, shippingUsd: 0, deliveredUsd: 100, pack: '78 oz', url: 'https://store.example/taurus' });
  expect(store(result, 'A').offer.deliveredPerOz).toBeCloseTo(100 / 78);
  expect(result.best).toBe('A');
});

test('a page with only the name is a link to open, with no price; another product is not found', async () => {
  const result = await search({ A: offer({ text: '' }), B: offer({ name: 'Synthetic Repellent', text: '' }) });
  expect(result.stores.map((row) => [row.status, row.offer, row.url])).toEqual([['unproven', null, 'https://store.example/taurus'], ['not_found', null, null]]);
  expect(result.best).toBeNull();
});

test('with the pack size given, the name and size prove a price whose page prints no EPA number', async () => {
  const result = await search({ A: offer({ text: '' }), B: offer({ text: '', quantity: '20 oz' }) }, { ...item, quantity: '78 oz' });
  expect(store(result, 'A')).toMatchObject({ status: 'found', offer: { priceUsd: 100, epaOnPage: false } });
  expect(store(result, 'B')).toMatchObject({ status: 'unproven', offer: null });
});

test('a guessed delivery cost is no number and never the best, however low the price', async () => {
  const result = await search({ A: offer(), B: offer({ price: 10, shipping: { amount: 15, basis: 'estimated' } }) });
  expect(store(result, 'B').offer).toMatchObject({ priceUsd: 10, shippingUsd: null, shippingEstimated: true, deliveredUsd: null, deliveredPerOz: null });
  expect(result.best).toBe('A');
});

test('the best is the lowest delivered price per ounce among what can be bought now', async () => {
  const result = await search({
    A: offer(), B: offer({ price: 30, availability: 'out_of_stock' }), C: offer({ price: 90, shipping: { amount: 25, basis: 'flat' } }), D: offer({ price: 30, quantity: '20 oz' }),
  });
  expect(store(result, 'B').status).toBe('found');
  expect(result.best).toBe('A');
});
