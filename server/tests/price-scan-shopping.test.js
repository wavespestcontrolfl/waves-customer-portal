const PRODUCT = { product_id: 'p1', name: 'Zorvex TC Insecticide', productName: 'Zorvex TC Insecticide', epaReg: '1234-56', quantity: '1 gal' };
const VENDOR = { id: 'v-google' };
const item = (fields) => ({ type: 'google_shopping_serp', title: 'Zorvex TC Insecticide 1 gal', seller: 'Store A', price: 60, currency: 'USD', ...fields });

const mockKeep = jest.fn(async (results) => results.flatMap(({ scan }) => scan.verified).length);
jest.mock('../services/price-scan/keep-prices', () => ({ keepPrices: (...args) => mockKeep(...args) }));
const { runShopping, offersOf, MAX_SEARCHES } = require('../services/price-scan/shopping');

describe('what a results page gives', () => {
  const offers = (...items) => offersOf(items.map(item), PRODUCT, VENDOR);

  test('our product, cheapest delivered per ounce first, each with its seller and pack', () => {
    const found = offers(
      { seller: 'Store A', price: 60, delivery_info: { delivery_price: { current: 20 } } },
      { seller: 'Store B', price: 70, delivery_info: { delivery_message: 'Free delivery by Friday' } },
      { seller: 'Store C', title: 'Zorvex TC Insecticide 2.5 gal', price: 100, delivery_info: { delivery_message: 'Free shipping' } },
    );
    expect(found.map((one) => [one.seller_name, one.quantity, one.landedPrice])).toEqual([['Store C', '2.5 gal', 100], ['Store B', '1 gal', 70], ['Store A', '1 gal', 80]]);
  });
  test('delivery that is free only over an amount is a guess', () => {
    const [found] = offers({ delivery_info: { delivery_message: 'Free delivery over $99' } });
    expect(found.shipping.basis).toBe('estimated');
  });
  test('nothing for another product, no size, no seller, other money, a monthly price or a resale site', () => {
    expect(offers({ title: 'Quilbar Fungicide 1 gal' }, { title: 'Zorvex TC Insecticide' }, { seller: null }, { currency: 'CAD' }, { price_multiplier: 24 }, { seller: 'eBay - bugguy' })).toEqual([]);
  });
  test('items inside a carousel count, and at most five are kept', () => {
    const many = Array.from({ length: 8 }, (_, i) => item({ seller: `Store ${i}`, price: 60 + i }));
    expect(offersOf([{ type: 'google_shopping_carousel', items: many }], PRODUCT, VENDOR)).toHaveLength(5);
  });
});

describe('a daily run', () => {
  const NOW = new Date('2026-12-30T12:00:00Z');
  const connOf = (claimed) => {
    const chain = {};
    for (const step of ['whereRaw', 'insert', 'onConflict', 'merge', 'where']) chain[step] = () => chain;
    chain.first = async () => VENDOR;
    chain.returning = async () => (claimed ? [{ key: 'k' }] : []);
    return () => chain;
  };
  const clientOf = () => ({
    configured: true,
    request: jest.fn(async (path, body) => {
      if (path.endsWith('/tasks_ready')) return { tasks: [{ result: [{ id: 't1', tag: 'price-scan:p1' }, { id: 't2', tag: 'someone-else' }] }] };
      if (path.includes('/task_get/')) return { tasks: [{ data: { tag: 'price-scan:p1' }, result: [{ items: [item()] }] }] };
      return { tasks: body.map(() => ({ status_code: 20100 })) };
    }),
  });
  const posted = (client) => client.request.mock.calls.filter(([path]) => path.endsWith('/task_post'));
  beforeEach(() => { process.env.GATE_PRICE_SCAN_SHOPPING = 'true'; mockKeep.mockClear(); });
  afterEach(() => { delete process.env.GATE_PRICE_SCAN_SHOPPING; });

  test('reads its own finished searches, keeps the prices, and asks again', async () => {
    const client = clientOf();
    expect(await runShopping([PRODUCT], { conn: connOf(true), now: NOW, client })).toEqual({ read: 1, kept: 1, asked: 1 });
    expect(mockKeep.mock.calls[0][0][0].scan.verified[0]).toMatchObject({ vendor_id: 'v-google', seller_name: 'Store A', price: 60 });
    expect(posted(client)[0][2]).toBe(1); // sent once: a repeat may be billed
  });
  test('never pays for more than the daily limit', async () => {
    const client = clientOf();
    await runShopping(Array.from({ length: 900 }, (_, i) => ({ ...PRODUCT, product_id: `p${i}` })), { conn: connOf(true), now: NOW, client });
    expect(posted(client).flatMap(([, tasks]) => tasks)).toHaveLength(MAX_SEARCHES);
    expect(MAX_SEARCHES).toBe(240);
  });
  test('a product on both lists is paid for once', async () => {
    const client = clientOf();
    expect(await runShopping([PRODUCT, { ...PRODUCT }], { conn: connOf(true), now: NOW, client })).toMatchObject({ asked: 1 });
  });
  test('pays once a day, also when the check runs again', async () => {
    const client = clientOf();
    expect(await runShopping([PRODUCT], { conn: connOf(false), now: NOW, client })).toMatchObject({ asked: 0 });
    expect(posted(client)).toEqual([]);
  });
  test('off, it asks nothing', async () => {
    delete process.env.GATE_PRICE_SCAN_SHOPPING;
    const client = clientOf();
    expect(await runShopping([PRODUCT], { conn: connOf(true), now: NOW, client })).toBeNull();
    expect(client.request).not.toHaveBeenCalled();
  });
  test('a failure never stops the price check', async () => {
    const client = { configured: true, request: async () => { throw new Error('down'); } };
    expect(await runShopping([PRODUCT], { conn: connOf(true), now: NOW, client })).toBeNull();
  });
});
