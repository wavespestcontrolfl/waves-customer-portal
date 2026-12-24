// Migration 20261224110000 on real Postgres. Runs inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('one In2Care station on the product list (real PG)', () => {
  const migration = require('../models/migrations/20261224110000_in2care_one_product');
  const { isCountCorrection } = require('../services/inventory-count-guard');
  const KEPT = 'In2Care Mosquito Station';
  const DUPLICATE = 'In2Care Mosquito Station (empty unit, no refill)';
  let db;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });

  const rolledBack = async (work, { onHand = 34, active = false } = {}) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      await trx('products_catalog').whereIn('name', [KEPT, DUPLICATE]).update({ name: 'Renamed for this test' });
      const add = async (row) => (await trx('products_catalog').insert({ category: 'mosquito', inventory_unit: 'each', ...row }).returning('id'))[0].id;
      const kept = await add({ name: KEPT, active: true, inventory_on_hand: onHand });
      const duplicate = await add({ name: DUPLICATE, active, inventory_on_hand: 4 });
      await trx('product_inventory_movements').insert({ product_id: duplicate, movement_type: 'correction', quantity: 4, unit: 'each' });
      await work(trx, { kept, duplicate });
      throw rollback;
    })).rejects.toBe(rollback);
  };
  const stock = async (trx, id) => Number((await trx('products_catalog').where({ id }).first()).inventory_on_hand);
  const exists = async (trx, id) => Boolean(await trx('products_catalog').where({ id }).first('id'));

  test('sets the count to 4 once, as a physical count, and deletes the duplicate', () => rolledBack(async (trx, { kept, duplicate }) => {
    await migration.up(trx);
    await migration.up(trx);
    expect(await stock(trx, kept)).toBe(4);
    const movements = await trx('product_inventory_movements').where({ product_id: kept });
    expect(movements).toHaveLength(1);
    expect(isCountCorrection(movements[0])).toBe(true);
    expect(await exists(trx, duplicate)).toBe(false);
    const saved = await trx('audit_log').where({ resource_id: duplicate }).first();
    expect(saved.metadata.before.name).toBe(DUPLICATE);
    expect(saved.metadata.movements).toHaveLength(1);
  }));

  test('leaves a stock amount that moved since the owner looked', () => rolledBack(async (trx, { kept }) => {
    await migration.up(trx);
    expect(await stock(trx, kept)).toBe(33);
  }, { onHand: 33 }));

  test('keeps the duplicate while it is active', () => rolledBack(async (trx, { duplicate }) => {
    await migration.up(trx);
    expect(await exists(trx, duplicate)).toBe(true);
  }, { active: true }));

  test.each([
    ['a usage list', (trx, id) => trx('service_product_usage').insert({ service_type: 'Test', product_id: id, usage_amount: 1, usage_unit: 'each' })],
    ['a visit that used its stock', (trx, id) => trx('product_inventory_movements').insert({ product_id: id, movement_type: 'usage', quantity: 1, unit: 'each' })],
    ['a table that blocks the delete', (trx, id) => trx('product_limits').insert({ product_id: id, limit_type: 'annual_max_apps' })],
  ])('keeps the duplicate, and still sets the count, when it is named by %s', (_name, addRecord) => rolledBack(async (trx, { kept, duplicate }) => {
    await addRecord(trx, duplicate);
    await migration.up(trx);
    expect(await exists(trx, duplicate)).toBe(true);
    expect(await stock(trx, kept)).toBe(4);
  }));
});
