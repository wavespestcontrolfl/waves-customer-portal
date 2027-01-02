// Migration 20270102030000 on real Postgres, inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;
jest.setTimeout(30000);

(SKIP ? describe.skip : describe)('Cyzmic CS takes the place of Demand CS (real PG)', () => {
  const migration = require('../models/migrations/20270102030000_cyzmic_replaces_demand_for_spiders');
  const PRODUCTS = ['Cyzmic CS', 'Onslaught Fastcap', 'LESCO Crosscheck Plus', 'Demand CS'];
  const PAIR = { product_name: 'Demand CS', generic_name: 'Cyzmic CS' };
  let db;
  beforeAll(() => { db = require('../models/db'); require('../routes/admin-inventory'); }, 60000);
  afterAll(async () => { if (db) await db.destroy(); });

  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      await trx('products_catalog').whereIn('name', PRODUCTS).update({ name: trx.raw("name || ' (set aside)'"), epa_reg_number: null });
      await trx('products_catalog').insert(PRODUCTS.map((name) => ({ name, category: 'test', active: true, container_size: '1 gal', unit_size_oz: 128, best_price: 299.92 })));
      await trx('approved_product_generics').where(PAIR).del();
      await trx('approved_product_generics').insert({ ...PAIR, approved_on: '2026-12-28', active: true, buy_ok: false });
      const [vendor] = await trx('vendors').insert({ name: 'Cyzmic test store', type: 'online', active: true }).returning('id');
      await trx('vendor_pricing').insert({ product_id: (await cyzmic(trx)).id, vendor_id: vendor.id || vendor, price: 74.98, price_amount: 74.98, landed_cost: 74.98, quantity: '32 oz', approval_status: 'approved', is_active: true, last_checked_at: '2026-12-28T12:00:00Z' });
      await work(trx);
      throw rollback;
    })).rejects.toBe(rollback);
  };
  const cyzmic = (trx) => trx('products_catalog').where({ name: 'Cyzmic CS' }).first();
  const rules = async (trx) => {
    const { id } = await cyzmic(trx);
    return trx('product_mix_rules').where({ product_a_id: id }).orWhere({ product_b_id: id });
  };

  test('never in one tank with the other two, may be bought, and priced as the 32 fl oz bottle; twice changes nothing more', () => rolledBack(async (trx) => {
    await migration.up(trx);
    await migration.up(trx);
    expect((await rules(trx)).map(({ verdict }) => verdict)).toEqual(['never', 'never']);
    expect(await trx('approved_product_generics').where(PAIR).first()).toMatchObject({ buy_ok: true });
    const row = await cyzmic(trx);
    expect([row.container_size, Number(row.unit_size_oz), Number(row.best_price), row.inventory_on_hand]).toEqual(['32 fl oz', 32, 74.98, null]);
    await migration.down(trx);
    expect(await rules(trx)).toEqual([]);
  }));

  test('a pack size and a rule the office changed stay', () => rolledBack(async (trx) => {
    await trx('products_catalog').where({ name: 'Cyzmic CS' }).update({ container_size: '8 fl oz', unit_size_oz: 8 });
    await migration.up(trx);
    expect((await cyzmic(trx)).container_size).toBe('8 fl oz');
    const [first] = await rules(trx);
    await trx('product_mix_rules').where({ id: first.id }).update({ verdict: 'caution', version: 2 });
    await migration.up(trx);
    await migration.down(trx);
    expect(await rules(trx)).toEqual([expect.objectContaining({ id: first.id, verdict: 'caution' })]);
  }));
});
