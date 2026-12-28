// Migration 20261228130000 on real Postgres, inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;
jest.setTimeout(30000);

(SKIP ? describe.skip : describe)('JT Eaton off for its price (real PG)', () => {
  const migration = require('../models/migrations/20261228130000_jt_eaton_off_for_price');
  const NAMES = ['Contrac Blox', 'JT Eaton Bait Block 2G'];
  let db;
  beforeAll(() => { db = require('../models/db'); require('../routes/admin-inventory'); }, 60000);
  afterAll(async () => { if (db) await db.destroy(); });

  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      await trx('products_catalog').whereIn('name', NAMES).update({ name: trx.raw("name || ' (set aside)'"), epa_reg_number: null });
      await trx('vendors').where({ code: 10 }).orWhere({ name: 'Veseris' }).update({ name: trx.raw("name || ' (set aside)'"), code: null });
      await trx('vendors').insert({ name: 'Veseris', code: 10, type: 'online', active: true });
      await trx('products_catalog').insert(NAMES.map((name) => ({ name, category: 'test', active: true, container_size: '16 lb', unit_size_oz: 256 })));
      await trx('approved_product_generics').where({ generic_name: NAMES[1] }).del();
      await trx('approved_product_generics').insert({ product_name: NAMES[0], generic_name: NAMES[1], approved_on: '2026-12-02' });
      await work(trx);
      throw rollback;
    })).rejects.toBe(rollback);
  };
  const product = (trx, name) => trx('products_catalog').where({ name }).first();
  const pricesOf = async (trx, name) => (await trx('vendor_pricing').where({ product_id: (await product(trx, name)).id })).map((row) => Number(row.price));

  test('both prices are saved, and the pair and the product are off for the price', () => rolledBack(async (trx) => {
    await migration.up(trx);
    await migration.up(trx);
    expect([await pricesOf(trx, NAMES[0]), await pricesOf(trx, NAMES[1])]).toEqual([[99.5], [92.08]]);
    expect(await trx('approved_product_generics').where({ generic_name: NAMES[1] }).first()).toMatchObject({ active: false, off_for_price: true });
    expect([(await product(trx, NAMES[0])).active, (await product(trx, NAMES[1])).active]).toEqual([true, false]);
  }));

  test('one in stock keeps its product, and a price saved later stays', () => rolledBack(async (trx) => {
    await trx('products_catalog').where({ name: NAMES[1] }).update({ inventory_on_hand: 4 });
    const { id } = await trx('vendors').where({ code: 10 }).first();
    await trx('vendor_pricing').insert({ product_id: (await product(trx, NAMES[0])).id, vendor_id: id, price: 101, quantity: '18 lb', approval_status: 'approved', is_active: true, last_checked_at: '2026-12-29T12:00:00Z' });
    await migration.up(trx);
    expect(await pricesOf(trx, NAMES[0])).toEqual([101]);
    expect((await product(trx, NAMES[1])).active).toBe(true);
    expect((await trx('approved_product_generics').where({ generic_name: NAMES[1] }).first()).active).toBe(false);
  }));
});
