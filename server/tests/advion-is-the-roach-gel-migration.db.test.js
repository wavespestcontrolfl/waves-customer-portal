// Migration 20261228150000 on real Postgres, inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;
jest.setTimeout(30000);

(SKIP ? describe.skip : describe)('Advion is the roach gel (real PG)', () => {
  const migration = require('../models/migrations/20261228150000_advion_is_the_roach_gel');
  const [ADVION, SAVITRI, WOOL] = ['Advion Evolution Cockroach Gel Bait', 'Savitri Cockroach Gel Bait', 'Rhodes American steel wool, grade #2'];
  let db;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });

  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      await trx('products_catalog').whereIn('name', [ADVION, SAVITRI, WOOL]).update({ name: trx.raw("name || ' (set aside)'"), epa_reg_number: null });
      await trx('approved_product_generics').where({ product_name: ADVION }).del();
      await trx('products_catalog').insert([
        { name: ADVION, category: 'test', active: true }, { name: SAVITRI, category: 'test', active: true }, { name: WOOL, category: 'supplies', active: true, container_size: '1 bag' },
      ]);
      await trx('approved_product_generics').insert({ product_name: ADVION, generic_name: 'Atticus Savitri Cockroach Gel Bait', approved_on: '2026-12-02' });
      await work(trx);
      throw rollback;
    })).rejects.toBe(rollback);
  };
  const product = (trx, name) => trx('products_catalog').where({ name }).first();

  test('Savitri and its pair go off, never to come back for its price; Advion stays and a bag of steel wool is 12 pads', () => rolledBack(async (trx) => {
    await migration.up(trx);
    await migration.up(trx);
    expect([(await product(trx, SAVITRI)).active, (await product(trx, ADVION)).active]).toEqual([false, true]);
    expect(await trx('approved_product_generics').where({ product_name: ADVION }).first()).toMatchObject({ active: false, off_for_price: false });
    expect((await product(trx, WOOL)).container_size).toBe('12 pads');
    expect(require('../services/product-costing').parsePackCount('12 pads')).toEqual({ count: 12, unit: 'pad' });
    expect(await trx('knowledge_base').where('content', 'ilike', '%savitri%')).toEqual([]);
  }));

  test('one in stock stays until it is used up, and a size the office set stays', () => rolledBack(async (trx) => {
    await trx('products_catalog').where({ name: SAVITRI }).update({ inventory_on_hand: 30, inventory_unit: 'g' });
    await trx('products_catalog').where({ name: WOOL }).update({ container_size: '16 pads' });
    await migration.up(trx);
    expect([(await product(trx, SAVITRI)).active, (await product(trx, WOOL)).container_size]).toEqual([true, '16 pads']);
  }));
});
