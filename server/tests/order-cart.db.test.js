// The office's cart on the migrated PostgreSQL: which lines it shows, their store and cost, and what else it offers.
// Everything is written in one transaction that is rolled back.
const { randomUUID } = require('crypto');
const knex = require('knex');

let mockTrx;
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../models/db', () => new Proxy(function db() {}, {
  apply: (_target, _this, args) => mockTrx(...args),
  get: (_target, key) => mockTrx[key],
}));
const { buildOrderCart, buildCartSuggestions } = require('../services/procurement/order-cart');

jest.setTimeout(60000);
const SKIP = !process.env.DATABASE_URL;
(SKIP ? describe.skip : describe)('the order cart, on PostgreSQL', () => {
  let conn;
  const ids = {};
  const store = randomUUID();
  const add = async (key, fields = {}, price = null) => {
    ids[key] = randomUUID();
    await mockTrx('products_catalog').insert({ id: ids[key], name: `Synthetic ${key}`, active: true, category: 'Synthetic', inventory_unit: 'oz', container_size: '10 oz', inventory_on_hand: 1, low_stock_threshold: 25, ...fields });
    if (price) await mockTrx('vendor_pricing').insert({ id: randomUUID(), product_id: ids[key], vendor_id: store, price, price_amount: price, shipping_cost: 0, tax_rate: 0, quantity: '10 oz', is_best_price: true, is_active: true, approval_status: 'approved', vendor_product_url: 'https://store.example.com/item' });
  };
  const ask = (key, fields = {}) => mockTrx('product_restock_requests').insert({ id: randomUUID(), product_id: ids[key], status: 'open', source: 'admin_order_screen', requested_quantity: 20, unit: 'oz', ...fields });
  const mine = (rows) => Object.fromEntries(rows.filter((r) => r.name.startsWith('Synthetic')).map((r) => [r.name.slice(10), r]));

  beforeAll(async () => {
    conn = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
    mockTrx = await conn.transaction();
    await mockTrx('vendors').insert({ id: store, name: 'Synthetic Store', website: 'store.example.com', active: true });
    await add('Priced', {}, 40);
    await ask('Priced');
    await add('Unpriced');
    await ask('Unpriced', { requested_quantity: 7 });
    await add('Automatic', {}, 40);
    await ask('Automatic', { source: 'auto_reorder' });
    await add('Bought', {}, 40);
    await ask('Bought', { status: 'ordered' });
    await add('Low', {}, 40);
    await add('Empty', { inventory_on_hand: 0 });
  });
  afterAll(async () => {
    await mockTrx?.rollback();
    await conn?.destroy();
  });

  test('open lines with their store, cost and count; automatic and bought lines stay out', async () => {
    const lines = mine((await buildOrderCart()).lines);
    expect(Object.keys(lines).sort()).toEqual(['Priced', 'Unpriced']);
    expect(lines.Priced).toMatchObject({
      costCents: 8000, url: 'https://store.example.com/item', amountText: '2 \u00d7 10 oz',
      store: { name: 'Synthetic Store', website: 'https://store.example.com' },
      order: { request: { quantity: 20, count: 2 }, orderSize: { label: '10 oz' } },
    });
    // An odd amount cannot be stepped, and no price row means no store and no guess.
    expect(lines.Unpriced).toMatchObject({ costCents: null, store: null, url: null, amountText: '7 oz', order: { request: null } });
  });

  test('what else is low, empty first, with enough containers and without what is already on the list', async () => {
    const { low } = await buildCartSuggestions();
    const found = mine(low);
    expect(Object.keys(found)).toEqual(['Empty', 'Low']);
    expect(found.Empty).toMatchObject({ note: 'Out of stock', count: 3 });
    expect(found.Low).toMatchObject({ note: '1 oz left', count: 3, order: { orderSize: { key: 'pack:10:oz' } } });
  });
});
