// Migration 20261230220000 on real Postgres, inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;
jest.setTimeout(30000);

(SKIP ? describe.skip : describe)('Chlorothalonil 720 and DominAnt bait (real PG)', () => {
  const migration = require('../models/migrations/20261230220000_chlorothalonil_720_dominant_bait');
  const { CHLOROTHALONIL, DOMINANT, BRAND } = migration;
  const NAMES = [CHLOROTHALONIL.row.name, DOMINANT.row.name, BRAND];
  let db;
  beforeAll(() => { db = require('../models/db'); require('../routes/admin-inventory'); }, 60000);
  afterAll(async () => { if (db) await db.destroy(); });

  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      await trx('approved_product_generics').where({ product_name: BRAND }).del();
      await trx('products_catalog').whereIn('name', NAMES).orWhereIn('epa_reg_number', ['53883-310', '64405-24']).update({ name: trx.raw("name || ' (set aside)'"), epa_reg_number: null });
      await trx('vendors').where({ name: 'Solutions Pest & Lawn' }).orWhere({ code: 3 }).update({ name: trx.raw("name || ' (set aside)'"), code: null });
      await trx('vendors').insert({ name: 'Solutions Pest & Lawn', code: 3, type: 'online', active: true });
      await trx('products_catalog').insert({ name: BRAND, epa_reg_number: '60063-7-10404', category: 'fungicide', active: true });
      await work(trx);
      throw rollback;
    })).rejects.toBe(rollback);
  };
  const product = (trx, name) => trx('products_catalog').where({ name }).first();

  test.each([[CHLOROTHALONIL.row.name, 116.25, ['tree_shrub']], [DOMINANT.row.name, 25.05, ['pest']]])('%s has a price, a label, a safety sheet and no stock', (name, price, lines) => rolledBack(async (trx) => {
    await migration.up(trx);
    const row = await product(trx, name);
    expect(row).toMatchObject({ active: true, needs_pricing: false, customer_visibility: 'internal_only', auto_reorder_enabled: false, service_lines: lines });
    expect([Number(row.best_price), Number(row.inventory_on_hand || 0), Boolean(row.label_url && row.sds_url)]).toEqual([price, 0, true]);
  }));

  test('Chlorothalonil is paired with Manicure and warns inside 7 days', () => rolledBack(async (trx) => {
    await migration.up(trx);
    const generic = await product(trx, CHLOROTHALONIL.row.name);
    expect(await trx('approved_product_generics').where({ product_name: BRAND })).toMatchObject([{ generic_name: 'Chlorothalonil 720 SFT', active: true, buy_ok: false, generic_product_id: generic.id, product_id: (await product(trx, BRAND)).id }]);
    expect((await trx('product_limits').where({ product_id: generic.id })).map((row) => [row.limit_type, Number(row.limit_value), row.severity])).toEqual([['min_interval_days', 7, 'warning']]);
  }));

  test('a second run adds nothing, and what the office changed stays', () => rolledBack(async (trx) => {
    await migration.up(trx);
    await trx('approved_product_generics').where({ product_name: BRAND }).update({ active: false });
    await trx('products_catalog').where({ name: DOMINANT.row.name }).update({ name: 'DominAnt' });
    const count = () => Promise.all(['products_catalog', 'vendor_pricing', 'approved_product_generics', 'product_limits', 'audit_log'].map(async (table) => Number((await trx(table).count('* as n').first()).n)));
    const before = await count();
    await migration.up(trx);
    expect(await count()).toEqual(before);
    expect(await trx('approved_product_generics').where({ product_name: BRAND }).pluck('active')).toEqual([false]);
  }));
});
