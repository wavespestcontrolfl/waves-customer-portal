// What else is low, on the migrated PostgreSQL: which products count, how much to buy, and what cannot be judged.
// Everything is written in one transaction that is rolled back.
const { randomUUID } = require('crypto');
const knex = require('knex');

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const { buildLowStock } = require('../services/procurement/low-stock-list');
const { addSaleWaits } = require('../services/procurement/sale-days');

jest.setTimeout(60000);
const SKIP = !process.env.DATABASE_URL;
const NOTHING = { technicians: [], unassigned: { items: [] } };
(SKIP ? describe.skip : describe)('low stock beside the week\'s list, on PostgreSQL', () => {
  let conn;
  let trx;
  const ids = {};
  const add = async (key, fields, { used = true } = {}) => {
    ids[key] = randomUUID();
    await trx('products_catalog').insert({ id: ids[key], name: `Synthetic ${key}`, active: true, category: 'Synthetic', inventory_unit: 'oz', container_size: '10 oz', ...fields });
    // One bare use a while back: enough to count as used, too old to set a use-based limit.
    if (used) await trx('product_inventory_movements').insert({ id: randomUUID(), product_id: ids[key], movement_type: 'usage', quantity: -1, unit: 'oz', created_at: new Date(Date.now() - 100 * 86400000) });
  };
  const ask = (key, fields) => trx('product_restock_requests').insert({ id: randomUUID(), product_id: ids[key], status: 'open', requested_quantity: 10, unit: 'oz', ...fields });
  const read = async (list = NOTHING, now = new Date()) => {
    const { lowStock, missing, candidates } = await buildLowStock({ knex: trx, list, now });
    await addSaleWaits(candidates, { knex: trx, now });
    return {
      items: Object.fromEntries(lowStock.items.filter((i) => i.name.startsWith('Synthetic')).map((i) => [i.name.slice(10), i])),
      missing: Object.fromEntries(missing.filter((m) => m.name.startsWith('Synthetic')).map((m) => [m.name.slice(10), m.lacks])),
    };
  };

  beforeAll(async () => {
    conn = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
    trx = await conn.transaction();
    await add('Spot', { inventory_on_hand: 0.1086 });
    await add('Typed', { inventory_on_hand: 5, low_stock_threshold: 28 }, { used: false });
    await add('Forgotten', { inventory_on_hand: 0 }, { used: false });
    await add('Full', { inventory_on_hand: 9 });
    await add('Not kept', { inventory_on_hand: 0, no_restock: true });
    await add('Coming', { inventory_on_hand: 1 });
    await ask('Coming', { status: 'ordered' });
    await add('Asked', { inventory_on_hand: 1 });
    await ask('Asked', {});
    await add('Automatic', { inventory_on_hand: 1 });
    await ask('Automatic', { source: 'auto_reorder' });
    await add('Uncounted', { inventory_on_hand: null, container_size: null });
    await add('Unitless', { inventory_on_hand: null, inventory_unit: null });
    await add('Pieces', { inventory_on_hand: 500, inventory_unit: 'each', container_size: null, low_stock_threshold: 100 });
  });
  afterAll(async () => {
    await trx?.rollback();
    await conn?.destroy();
  });

  test('used and low products are listed with whole packs back to the low level; the rest stay out', async () => {
    const { items } = await read();
    expect(Object.keys(items).sort()).toEqual(['Asked', 'Spot', 'Typed']);
    expect(items.Spot).toMatchObject({ packs: 1, packLabel: '10 oz', why: '0.1086 oz left, low at 2.5 oz' });
    expect(items.Typed).toMatchObject({ packs: 3, why: '5 oz left, low at 28 oz' });
    expect(items.Asked.why).toBe('1 oz left, low at 2.5 oz, on the order list');
  });

  test('a product the week\'s list names is not listed twice', async () => {
    const { items } = await read({ technicians: [{ items: [{ productId: ids.Spot }] }], unassigned: { items: [] } });
    expect(items.Spot).toBeUndefined();
  });

  test('a product with no recent use can wait for a sale near; one whose use is unknown cannot', async () => {
    const near = new Date('2027-02-01T15:00:00Z');
    const { items } = await read(NOTHING, near);
    expect(items.Spot.waitFor).toEqual({ name: "Presidents' Day", from: '2027-02-12', to: '2027-02-15' });
    // One use that converts and one that does not: the use on record is only part of it.
    const used = (quantity, unit) => trx('product_inventory_movements').insert({ id: randomUUID(), product_id: ids.Spot, movement_type: 'usage', quantity, unit, created_at: new Date() });
    await used(-0.01, 'oz');
    await used(-1, 'each');
    expect((await read(NOTHING, near)).items.Spot.waitFor).toBeUndefined();
  });

  test('a used product with no count, unit or container size is named with what it lacks', async () => {
    expect((await read()).missing).toEqual({ Uncounted: ['count', 'container size'], Unitless: ['count', 'unit'] });
  });
});
