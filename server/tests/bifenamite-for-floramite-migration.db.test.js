// Migration 20261229020000 on real Postgres, inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;
jest.setTimeout(30000);

(SKIP ? describe.skip : describe)('Bifenamite 2SC for Floramite (real PG)', () => {
  const migration = require('../models/migrations/20261229020000_bifenamite_for_floramite');
  const NAMES = ['Floramite Miticide 1 qt', 'Bifenamite 2SC'];
  let db;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });

  test('the pair is on and linked to both products, and one the office switched off stays off', async () => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      await trx('approved_product_generics').where({ generic_name: NAMES[1] }).del();
      await trx('products_catalog').whereIn('name', NAMES).update({ name: trx.raw("name || ' (set aside)'"), epa_reg_number: null });
      const ids = (await trx('products_catalog').insert(NAMES.map((name) => ({ name, category: 'test', active: true }))).returning('id')).map((row) => row.id);
      const pair = () => trx('approved_product_generics').where({ product_name: NAMES[0], generic_name: NAMES[1] });
      await migration.up(trx);
      expect(await pair()).toMatchObject([{ active: true, buy_ok: false, product_id: ids[0], generic_product_id: ids[1] }]);
      await pair().update({ active: false });
      await migration.up(trx);
      expect(await pair()).toMatchObject([{ active: false }]);
      throw rollback;
    })).rejects.toBe(rollback);
  });
});
