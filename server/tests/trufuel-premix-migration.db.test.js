// Migrations 20261227210000 and 20261227211000 on real Postgres. Each test runs inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('TruFuel 50:1 premix (real PG)', () => {
  const migration = require('../models/migrations/20261227210000_trufuel_50_1_premix');
  const level = require('../models/migrations/20261227211000_trufuel_owner_level');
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

  test.each([
    ['never counted, no unit', null, null, [16, 'fl_oz']],
    ['a full can in fluid ounces', 32, 'fl_oz', [16, 'fl_oz']],
    ['one can by the piece', 1, 'each', [0.5, 'each']],
    ['more than one can', 3, 'each', [3, 'each']],
    ['a unit it does not know', 1, 'lb', [1, 'lb']],
  ])('sets the listed can to half full: %s', async (_label, amount, unit, expected) => {
    await trx('products_catalog').insert({ name: 'TruFuel 50:1 Pre-Mixed Fuel + Oil (2-cycle)', active: true, inventory_unit: unit, inventory_on_hand: amount });
    for (const step of [migration, level, level]) await step.up(trx);
    const rows = await cans();
    expect(rows.map((row) => [Number(row.inventory_on_hand), row.inventory_unit])).toEqual([expected]);
  });

  test('sets the level on a can listed as "Tru-Fuel"', async () => {
    await trx('products_catalog').insert({ name: 'Tru-Fuel 50:1', active: true, inventory_unit: 'each', inventory_on_hand: 1 });
    for (const step of [migration, level]) await step.up(trx);
    expect((await cans()).map((row) => [row.name, Number(row.inventory_on_hand)])).toEqual([['Tru-Fuel 50:1', 0.5]]);
  });

  test('keeps a count made after the owner spoke', async () => {
    const [{ id }] = await trx('products_catalog').insert({ name: 'TruFuel 50:1', active: true, inventory_unit: 'fl_oz', inventory_on_hand: 10 }).returning('id');
    await trx('product_inventory_movements').insert({ product_id: id, movement_type: 'usage', quantity: -6, unit: 'fl_oz', stock_before: 16, stock_after: 10, created_at: '2026-12-28T12:00:00Z' });
    await level.up(trx);
    expect((await cans()).map((row) => Number(row.inventory_on_hand))).toEqual([10]);
  });
});
