// Migration 20261228191000 on real Postgres, inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;
jest.setTimeout(30000);

(SKIP ? describe.skip : describe)('Advion is the roach gel (real PG)', () => {
  const migration = require('../models/migrations/20261228191000_advion_is_the_roach_gel');
  const [ADVION, SAVITRI] = ['Advion Evolution Cockroach Gel Bait', 'Savitri Cockroach Gel Bait'];
  let db;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });

  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      await trx('products_catalog').whereIn('name', [ADVION, SAVITRI]).update({ name: trx.raw("name || ' (set aside)'"), epa_reg_number: null });
      await trx('approved_product_generics').where({ product_name: ADVION }).del();
      await trx('products_catalog').insert([
        { name: ADVION, category: 'test', active: true }, { name: SAVITRI, category: 'test', active: true },
      ]);
      await trx('approved_product_generics').insert({ product_name: ADVION, generic_name: 'Atticus Savitri Cockroach Gel Bait', approved_on: '2026-12-02' });
      await work(trx);
      throw rollback;
    })).rejects.toBe(rollback);
  };
  const product = (trx, name) => trx('products_catalog').where({ name }).first();

  test('Savitri and its pair go off, never to come back for its price; Advion stays', () => rolledBack(async (trx) => {
    await migration.up(trx);
    await migration.up(trx);
    expect([(await product(trx, SAVITRI)).active, (await product(trx, ADVION)).active]).toEqual([false, true]);
    expect(await trx('approved_product_generics').where({ product_name: ADVION }).first()).toMatchObject({ active: false, off_for_price: false });
    expect(await trx('knowledge_base').where('content', 'ilike', '%savitri%')).toEqual([]);
  }));

  test('one in stock stays until it is used up', () => rolledBack(async (trx) => {
    await trx('products_catalog').where({ name: SAVITRI }).update({ inventory_on_hand: 30, inventory_unit: 'g' });
    await migration.up(trx);
    expect((await product(trx, SAVITRI)).active).toBe(true);
  }));
});
