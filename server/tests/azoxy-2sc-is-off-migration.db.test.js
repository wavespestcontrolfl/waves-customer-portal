// Migration 20261230080000 on real Postgres, inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;
jest.setTimeout(30000);

(SKIP ? describe.skip : describe)('Azoxy 2SC Select no longer stands in for Artavia (real PG)', () => {
  const migration = require('../models/migrations/20261230080000_azoxy_2sc_is_off');
  const PAIR = { product_name: 'Artavia 2 SC (Azoxy)', generic_name: 'Azoxy 2SC Select' };
  const ACTION = 'migration:20261230080000:pair_off';
  let db;
  beforeAll(() => { db = require('../models/db'); }, 60000);
  afterAll(async () => { if (db) await db.destroy(); });

  test.each([
    ['on', { active: true, off_for_price: false }],
    ['off for its price, which the weekly check could bring back', { active: false, off_for_price: true }],
  ])('a pair that is %s goes off for good, is written down once, and no other pair changes', async (_state, before) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      const pairs = () => trx('approved_product_generics');
      await pairs().where(PAIR).del();
      const [{ id }] = await pairs().insert({ ...PAIR, ...before, approved_on: '2026-12-02' }).returning('id');
      const others = () => pairs().whereNot({ id }).orderBy('id');
      const untouched = await others();
      await migration.up(trx);
      await migration.up(trx);
      expect(await pairs().where({ id }).first()).toMatchObject({ ...PAIR, active: false, off_for_price: false });
      expect(await others()).toEqual(untouched);
      expect(await trx('audit_log').where({ action: ACTION, resource_id: id })).toHaveLength(1);
      throw rollback;
    })).rejects.toBe(rollback);
  });
});
