// Migrations 20261228230000, 20261228230100 and 20261228230200 on real Postgres. Each test runs inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('uniform pants, belt, shirt and patches (real PG)', () => {
  const migration = require('../models/migrations/20261228230000_uniform_items');
  const MATCH = "(name ~* 'modern ambition|jukmo|k110ls|k540ls|polo|uniform|(tactical|work) belt|(waves|logo).*patch')";
  const PANTS = 'Waves uniform pants, black, 36 x 34 (Modern Ambition 5-Pocket)';
  const BELT = 'Waves uniform belt, blue (JUKMO Tactical Belt)';
  const SHIRT = 'Waves uniform polo shirt, long sleeve, Rich Red, L, with logo (Port Authority K110LS)';
  const PATCHES = 'Waves logo patches for uniform shirts';
  let db;
  let trx;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });
  beforeEach(async () => {
    trx = await db.transaction();
    // The migrated database already has the items: put them out of the way, with their vendors.
    await trx('products_catalog').whereRaw(MATCH).update({ name: trx.raw("'Renamed ' || id") });
    await trx('vendors').whereIn('code', [29, 30]).update({ code: null, name: trx.raw("'Renamed ' || id") });
  });
  afterEach(async () => { await trx.rollback(); });

  const count = (row) => (row.inventory_on_hand == null ? null : Number(row.inventory_on_hand));
  const found = () => trx('products_catalog').whereRaw(MATCH).orderBy('name').select('*');
  const item = (name) => trx('products_catalog').where({ name }).first();
  const moves = async (id) => (await trx('product_inventory_movements').where({ product_id: id })).map((move) => [Number(move.quantity), Number(move.stock_after), move.unit]);
  const prices = (id) => trx('vendor_pricing').join('vendors', 'vendors.id', 'vendor_pricing.vendor_id').where({ product_id: id })
    .orderBy('vendor_pricing.price', 'desc').select('vendors.name', 'vendors.code', 'vendor_pricing.price', 'vendor_pricing.is_best_price');

  test('adds the four items once, staff only, with the owner\'s counts', async () => {
    await trx('products_catalog').insert({ name: 'Large Patch Fungicide', category: 'fungicide' });
    await migration.up(trx);
    await migration.up(trx);
    const rows = await found();
    expect(rows.map((row) => [row.name, count(row)])).toEqual([[PATCHES, null], [BELT, 1], [PANTS, 8], [SHIRT, 3]]);
    expect(rows.every((row) => row.active && row.category === 'supplies' && row.inventory_unit === 'each' && row.customer_visibility === 'internal_only')).toBe(true);
    expect(await Promise.all(rows.map((row) => moves(row.id)))).toEqual([[], [[1, 1, 'each']], [[8, 8, 'each']], [[3, 3, 'each']]]);
  });

  test('nothing it adds can order itself', async () => {
    await migration.up(trx);
    const rows = await found();
    expect(rows.map((row) => [row.auto_reorder_enabled, row.auto_reorder_vendor_id, row.low_stock_threshold])).toEqual(rows.map(() => [false, null, null]));
    expect(await trx('product_restock_requests').whereIn('product_id', rows.map((row) => row.id))).toEqual([]);
  });

  test('the shirt lists both stores, the cheaper one as best; the pants and belt get specs but no made-up price', async () => {
    await migration.up(trx);
    const shirt = await item(SHIRT);
    expect((await prices(shirt.id)).map((p) => [p.name, p.code, Number(p.price), p.is_best_price])).toEqual([['Jiffy', 29, 18.78, false], ['WebstaurantStore', 30, 15.95, true]]);
    expect([Number(shirt.best_price), shirt.best_vendor, shirt.sku, shirt.manufacturer]).toEqual([15.95, 'WebstaurantStore', 'K110LS', 'Port Authority']);
    expect(shirt.label_source_note).toContain('UPF 30');
    const [pants, belt] = [await item(PANTS), await item(BELT)];
    expect([pants, belt].map((row) => [row.sku, row.best_price, row.needs_pricing])).toEqual([['1863714', null, true], [null, null, true]]);
    expect(pants.label_source_note).toContain('57% recycled polyester');
    expect(belt.label_source_note).toContain('1.5 in nylon web');
  });

  test('the belt already on the list is not added again: its blanks are filled and its name and note stay', async () => {
    const name = 'JUKMO tactical work belt (blue, medium)';
    await trx('products_catalog').insert({ name, category: 'supplies', label_source_note: 'Office note' });
    await migration.up(trx);
    await migration.up(trx);
    const belts = (await found()).filter((row) => /belt/i.test(row.name));
    expect(belts.map((row) => [row.name, row.manufacturer, row.label_source_note, count(row)])).toEqual([[name, 'JUKMO', 'Office note', 1]]);
    expect(await moves(belts[0].id)).toEqual([[1, 1, 'each']]);
  });

  test('a count the office already made stays', async () => {
    await trx('products_catalog').insert({ name: 'JUKMO belt', category: 'supplies', inventory_on_hand: 4, inventory_unit: 'each' });
    await migration.up(trx);
    const belt = await item('JUKMO belt');
    expect([count(belt), await moves(belt.id)]).toEqual([4, []]);
  });

  test('other pants, and our own shirt switched off, are left exactly as they are', async () => {
    await trx('products_catalog').insert([{ name: 'Uniform Pants', category: 'supplies' }, { name: 'Red polo K110LS', category: 'supplies', active: false }]);
    await migration.up(trx);
    expect((await found()).map((row) => [row.name, row.manufacturer, count(row)])).toEqual([
      ['Red polo K110LS', null, null], ['Uniform Pants', null, null], [PATCHES, null, null], [BELT, 'JUKMO', 1],
    ]);
  });

  test('a store and a price the office already added stay', async () => {
    const [jiffy] = await trx('vendors').insert({ name: 'jiffy', active: true }).returning('id');
    const [shirt] = await trx('products_catalog').insert({ name: SHIRT, category: 'supplies', container_size: '1 shirt' }).returning('id');
    await trx('vendor_pricing').insert({ product_id: shirt.id, vendor_id: jiffy.id, price: 17, quantity: '1 shirt' });
    await migration.up(trx);
    expect((await prices(shirt.id)).map((p) => [p.name, p.code, Number(p.price)])).toEqual([['jiffy', 29, 17], ['WebstaurantStore', 30, 15.95]]);
  });

  describe('sized "1 each"', () => {
    const each = require('../models/migrations/20261228230100_uniform_items_counted_each');

    test('every item is counted by the price calculator, and a later shirt price reaches the catalog', async () => {
      await migration.up(trx);
      await each.up(trx);
      await each.up(trx);
      const { parsePackCount } = require('../services/product-costing');
      const rows = await found();
      expect(rows.map((row) => parsePackCount(row.container_size))).toEqual(['each', 'each', 'pair', 'each'].map((unit) => ({ count: 1, unit })));
      const { id } = await item(SHIRT);
      await trx('vendor_pricing').where({ product_id: id, vendor_sku: '39B1394444' }).update({ price: 14, price_amount: 14, landed_cost: 14 });
      await require('../routes/admin-inventory').recalcBestPrice(id, trx);
      const shirt = await item(SHIRT);
      expect([Number(shirt.best_price), shirt.best_vendor, shirt.needs_pricing, shirt.best_price_status]).toEqual([14, 'WebstaurantStore', false, 'current']);
    });

    test('a size the office wrote stays', async () => {
      await trx('products_catalog').insert({ name: 'JUKMO belt', category: 'supplies', container_size: '1 belt' });
      await migration.up(trx);
      await each.up(trx);
      expect((await item('JUKMO belt')).container_size).toBe('1 belt');
    });
  });

  describe('the 3 counted shirts are K540LS', () => {
    const k540 = require('../models/migrations/20261228230200_counted_shirts_are_k540ls');
    const K540 = 'Waves uniform polo shirt, long sleeve, Red, L, with logo (Port Authority K540LS)';

    test('the 3 move to their own item once; K110LS keeps its prices and has none on hand', async () => {
      await migration.up(trx);
      await k540.up(trx);
      await k540.up(trx);
      const [k110, counted] = [await item(SHIRT), await item(K540)];
      expect([count(k110), count(counted)]).toEqual([0, 3]);
      expect(await moves(k110.id)).toEqual(expect.arrayContaining([[3, 3, 'each'], [-3, 0, 'each']]));
      expect(await moves(counted.id)).toEqual([[3, 3, 'each']]);
      expect([Number(k110.best_price), counted.best_price, counted.needs_pricing, await prices(counted.id)]).toEqual([15.95, null, true, []]);
      expect([counted.category, counted.customer_visibility, counted.sku, counted.auto_reorder_enabled, counted.low_stock_threshold]).toEqual(['supplies', 'internal_only', 'K540LS', false, null]);
      expect(counted.label_source_note).not.toMatch(/Dry Zone|UPF/);
    });

    test('a shirt count the office made, or stock that has moved since, stays', async () => {
      await trx('products_catalog').insert({ name: SHIRT, category: 'supplies', inventory_on_hand: 3, inventory_unit: 'each' });
      await migration.up(trx);
      await k540.up(trx);
      expect([count(await item(SHIRT)), await item(K540)]).toEqual([3, undefined]);
    });
  });
});
