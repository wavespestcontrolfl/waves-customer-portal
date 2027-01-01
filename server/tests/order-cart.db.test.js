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
const { buildOrderCart, currentCartSuggestions, counterStoresFor } = require('../services/procurement/order-cart');

const { etDateString } = require('../utils/datetime-et');

// One moment for the whole file: the list starts from today, so a run across midnight Eastern would drop the visits below.
const now = new Date();
const suggestions = () => currentCartSuggestions({ now });

// Until the rebuild behind the reader has landed.
const settled = async () => { while ((await suggestions()).refreshing) await new Promise((resolve) => { setTimeout(resolve, 20); }); };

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

  // Finding the sale note reads and parses a month of store sale emails, and the cart shows none.
  test('the cart and the store to stop at are read without the store sale mail', async () => {
    const asked = [];
    const note = ({ sql }) => asked.push(sql);
    mockTrx.on('query', note);
    try {
      expect((await buildOrderCart()).lines.length).toBeGreaterThan(0);
      await counterStoresFor(Object.values(ids));
    } finally { mockTrx.removeListener('query', note); }
    expect(asked.some((sql) => /from "vendor_pricing"/.test(sql))).toBe(true);
    expect(asked.filter((sql) => /from "emails"/.test(sql))).toEqual([]);
  });

  test('names a store to stop at only when it has a counter, never one that ships', async () => {
    expect((await counterStoresFor([ids.Priced, ids.Unpriced])).size).toBe(0);
    await mockTrx('vendors').where({ id: store }).update({ name: 'SiteOne Synthetic' });
    expect([...await counterStoresFor([ids.Priced, ids.Unpriced])]).toEqual([[ids.Priced, { name: 'SiteOne Synthetic', website: expect.any(String) }]]);
    await mockTrx('vendors').where({ id: store }).update({ name: 'Synthetic Store' });
  });

  test('what else is low, empty first, with enough containers, and what is on the list already says so', async () => {
    const { low } = await suggestions();
    expect(mine(low).Priced.order).toMatchObject({ onList: 'On the list', request: { count: 2 } });
    const found = mine(low.filter((item) => !item.order.onList));
    expect(Object.keys(found)).toEqual(['Empty', 'Low']);
    expect(found.Empty).toMatchObject({ note: 'Out of stock', count: 3 });
    // Near a sale the note also says it can wait.
    expect(found.Low).toMatchObject({ note: expect.stringMatching(/^1 oz left(, can wait for .+)?$/), count: 3, order: { orderSize: { key: 'pack:10:oz' } } });
  });

  test('a route with no lawn visit leaves an empty lawn product under running low, and the pest mix it uses under visits', async () => {
    const technician = randomUUID();
    const customer = randomUUID();
    await mockTrx('technicians').insert({ id: technician, name: 'Sam Sample', email: `${randomUUID()}@example.invalid`, role: 'technician', active: true });
    await mockTrx('customers').insert({ id: customer, first_name: 'Sample', last_name: 'Client', phone: '+12025550199', email: `${randomUUID()}@example.invalid` });
    const { resolveHouseMix } = require('../services/procurement/pest-house-mix');
    const catalog = await mockTrx('products_catalog').where('active', true).orderBy('category').orderBy('name').orderBy('id').select('id', 'name', 'inventory_unit');
    const mixed = resolveHouseMix(catalog).matched.find((m) => m.entry.key === 'crosscheck_plus').product;
    await mockTrx('products_catalog').where({ id: mixed.id }).update({ inventory_on_hand: 0, inventory_unit: 'fl_oz', container_size: '1 gal', updated_at: new Date() });
    const types = ['Pest Control Re-Service', 'Quarterly Pest Control Service', 'Quarterly Pest Control Service', 'Rodent Trapping Service', 'Cockroach Treatment'];
    await mockTrx('scheduled_services').insert(types.map((service_type) => ({ id: randomUUID(), service_type, scheduled_date: etDateString(now), status: 'confirmed', technician_id: technician, customer_id: customer })));
    await suggestions();
    await settled();
    const { low } = await suggestions();
    expect(low.find((item) => item.productId === String(mixed.id))).toMatchObject({ forVisits: true, note: expect.stringMatching(/^Out of stock, booked visits need /) });
    // Each says which services use it: CrossCheck by its protocols, a product no protocol names by neither.
    expect(low.find((item) => item.productId === String(mixed.id)).services.protocol).toEqual(expect.arrayContaining(['pest control', 'cockroach', 'mosquito']));
    expect(mine(low).Empty).toMatchObject({ forVisits: false, note: 'Out of stock', services: { protocol: [], recorded: [] } });
    // Once it is recorded on a visit, it says which.
    const record = randomUUID();
    await mockTrx('service_records').insert({ id: record, customer_id: customer, technician_id: technician, service_date: etDateString(now), service_type: 'Lawn Care Service' });
    await mockTrx('service_products').insert({ service_record_id: record, product_id: ids.Empty, product_name: 'Synthetic Empty' });
    const { servicesForProducts } = require('../services/product-services');
    expect((await servicesForProducts([ids.Empty, randomUUID()], { conn: mockTrx }))).toEqual(new Map([[ids.Empty, { protocol: [], recorded: ['Lawn Care Service'] }]]));
  });

  test('a second read is served at once from the last list, a moved visit refreshes it, and orders stay live', async () => {
    const visit = { id: randomUUID(), service_type: 'Synthetic', scheduled_date: etDateString(now), status: 'confirmed' };
    expect((await suggestions()).refreshing).toBe(false);
    await mockTrx('scheduled_services').insert(visit);
    expect((await suggestions()).refreshing).toBe(true);
    await settled();
    await mockTrx('scheduled_services').where({ id: visit.id }).update({ status: 'cancelled' });
    expect((await suggestions()).refreshing).toBe(true);
    await settled();
    await ask('Low');
    const { refreshing, low } = await suggestions();
    expect(refreshing).toBe(true);
    expect(mine(low).Low.order.onList).toBe('On the list');
    await settled();
  });

  test('the spare container the weekly list plans is in the count, with or without a shortage', () => {
    const { planGroups } = require('../services/procurement/weekly-buy-list');
    const { suggestedItems, forVisits } = require('../services/procurement/order-cart');
    const week = (onHand) => planGroups({
      techs: new Map([['a', { name: 'Alex Sample' }]]),
      products: new Map([['p1', { id: 'p1', name: 'Synthetic Liquid', unit: 'fl_oz', onHand, onOrder: 0, hold: false, picked: null, pack: { pack: 128 }, countOrder: false, packLabel: '1 gal', price: 100, packCents: 10000, floorKey: 'crosscheck_plus', catalogRow: {}, pricingRows: [] }]]),
      groups: new Map([['a', { demand: new Map([['p1', { qty: 10, unit: 'fl_oz', reasons: new Set(['pest_mix']) }]]), firstAt: '2026-12-07', unitProblems: new Set(), mixMissing: new Set(), extra: new Set(), lawnMismatch: new Set() }]]),
    });
    expect(suggestedItems([...week(0).values()])[0]).toMatchObject({ packs: 2, buyQty: 256 });
    expect(suggestedItems([...week(100).values()])[0]).toMatchObject({ packs: 1, shortQty: 0, buyQty: 128 });
    // Visits outrun an empty shelf; with 100 on hand only the spare is missing.
    expect([0, 100].map((onHand) => forVisits(suggestedItems([...week(onHand).values()])[0]))).toEqual([true, false]);
  });

  test('two technicians sharing a product: a shortage for the second one\'s visits counts, with what all the visits need', () => {
    const { planGroups } = require('../services/procurement/weekly-buy-list');
    const { suggestedItems, forVisits, noteOf } = require('../services/procurement/order-cart');
    const group = (firstAt) => ({ demand: new Map([['p1', { qty: 8, unit: 'fl_oz', reasons: new Set(['lawn_plan']) }]]), firstAt, unitProblems: new Set(), mixMissing: new Set(), extra: new Set(), lawnMismatch: new Set() });
    const [item] = suggestedItems([...planGroups({
      techs: new Map([['a', { name: 'Alex Sample' }], ['b', { name: 'Sam Sample' }]]),
      products: new Map([['p1', { id: 'p1', name: 'Synthetic Liquid', unit: 'fl_oz', onHand: 10, onOrder: 0, hold: false, picked: null, pack: { pack: 128 }, countOrder: false, packLabel: '1 gal', price: 100, packCents: 10000, floorKey: null, catalogRow: {}, pricingRows: [] }]]),
      groups: new Map([['a', group('2026-12-07')], ['b', group('2026-12-08')]]),
    }).values()]);
    expect(item).toMatchObject({ onHand: 10, shortQty: 6 });
    expect(forVisits(item)).toBe(true);
    expect(noteOf(item)).toBe('10 fl oz left, booked visits need 16 fl oz');
  });
});
