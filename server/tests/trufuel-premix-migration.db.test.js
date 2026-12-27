// Migration 20261227210000 on real Postgres. Each test runs inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('TruFuel 50:1 premix (real PG)', () => {
  const migration = require('../models/migrations/20261227210000_trufuel_50_1_premix');
  let db;
  let trx;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });
  beforeEach(async () => {
    trx = await db.transaction();
    await trx('products_catalog').whereILike('name', '%tru%fuel%').update({ name: 'Renamed for this test' });
  });
  afterEach(async () => { await trx.rollback(); });
  const cans = () => trx('products_catalog').whereILike('name', '%tru%fuel%');

  test('adds one half-full can, once, with its stock movement', async () => {
    await migration.up(trx);
    await migration.up(trx);
    const rows = await cans();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ category: 'supplies', container_size: '32 fl oz', inventory_unit: 'fl_oz', active: true, customer_visibility: 'internal_only' });
    expect(Number(rows[0].inventory_on_hand)).toBe(16);
    const moves = await trx('product_inventory_movements').where({ product_id: rows[0].id });
    expect(moves.map((move) => [Number(move.quantity), move.unit, Number(move.stock_after)])).toEqual([[16, 'fl_oz', 16]]);
  });

  test('leaves a can the office already lists, with its stock', async () => {
    await trx('products_catalog').insert({ name: 'Tru-Fuel 50:1', active: true, inventory_unit: 'each', inventory_on_hand: 3 });
    await migration.up(trx);
    const rows = await cans();
    expect(rows.map((row) => [row.name, Number(row.inventory_on_hand), row.inventory_unit])).toEqual([['Tru-Fuel 50:1', 3, 'each']]);
  });
});
