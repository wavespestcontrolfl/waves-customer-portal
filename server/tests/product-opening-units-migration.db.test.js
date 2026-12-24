// Migration 20261224160000 on real Postgres. Runs inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('product opening units migration (real PG)', () => {
  const migration = require('../models/migrations/20261224160000_product_opening_units');
  const LONG = { '@LESCO 8-0-10 50% PolyPlus': 'LESCO 8-0-10 50% PolyPlus OPTI45 Palm', '@LESCO 8-2-12 100% Poly Plus': 'LESCO 8-2-12 100% Poly Plus OPTI Kieserite' };
  const liveName = (fix) => LONG[fix.name] || fix.name;
  let db;
  beforeAll(() => { db = require('../models/db'); }, 60000);
  afterAll(async () => { if (db) await db.destroy(); });

  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      await trx('products_catalog').where(function mine() {
        for (const fix of migration.FIXES) this.orWhere('name', 'like', `${fix.name.replace('@', '')}%`);
      }).update({ name: trx.raw("'set aside ' || id") });
      await trx('products_catalog').insert(migration.FIXES.map((fix) => ({ name: liveName(fix), category: 'test', active: true, ...fix.from })));
      await work(trx);
      throw rollback;
    })).rejects.toBe(rollback);
  };
  const row = (trx, name) => trx('products_catalog').where({ name }).first();
  const events = (trx) => trx('audit_log').where({ action: 'migration:20261224160000_product_opening_units' })
    .whereIn('resource_id', trx('products_catalog').where({ category: 'test' }).select('id'));

  test('every wrong row gets its label unit and rate, once, with an audit event', () => rolledBack(async (trx) => {
    await migration.up(trx);
    await migration.up(trx);
    for (const fix of migration.FIXES) {
      const saved = await row(trx, liveName(fix));
      for (const [key, value] of Object.entries(fix.to)) expect([fix.name, key, typeof value === 'number' ? Number(saved[key]) : saved[key]]).toEqual([fix.name, key, value]);
    }
    expect(await events(trx)).toHaveLength(migration.FIXES.length);
    // Never past the label's own 16-32 fl oz an acre.
    const stonewall = await row(trx, 'LESCO Stonewall 4FL Prodiamine 40.7% Pre-Emergent Liquid Herbicide');
    expect(Number(stonewall.min_label_rate_per_1000) * 43.56).toBeGreaterThanOrEqual(16);
    expect(Number(stonewall.max_label_rate_per_1000) * 43.56).toBeLessThanOrEqual(32);
    expect(await row(trx, 'Delta Dust')).toMatchObject({ rate_unit: 'lb', default_unit: 'lb', default_rate_per_1000: '0.5000' });
  }));

  test('a new product with no unit given opens in its stock unit, not oz', () => rolledBack(async (trx) => {
    const { createCatalogProduct } = require('../services/inventory-operations');
    for (const [name, inventoryUnit, unit] of [['Opening unit bag', 'lb', 'lb'], ['Opening unit jug', 'fl_oz', 'fl_oz'], ['Opening unit none', undefined, 'oz'], ['Opening unit pint', 'pt', 'fl_oz'], ['Opening unit quart', 'qt', 'fl_oz'], ['Opening unit liter', 'l', 'fl_oz'], ['Opening unit kilo', 'KG', 'lb'],
      ['Opening unit bags', 'lbs', 'lb'], ['Opening unit bottle', 'fl oz', 'fl_oz']]) {
      await createCatalogProduct({ name, inventoryUnit }, { trx });
      expect((await row(trx, name)).default_unit).toBe(unit);
    }
  }));

  test('an office edit, a retired row or a second row of the name is left alone', () => rolledBack(async (trx) => {
    await trx('products_catalog').where({ name: 'Delta Dust' }).update({ default_unit: 'g' });
    await trx('products_catalog').where({ name: 'Harris 30% Vinegar Concentrate' }).update({ active: false });
    // Another product's label under the same name keeps its own limits.
    const stonewall = 'LESCO Stonewall 4FL Prodiamine 40.7% Pre-Emergent Liquid Herbicide';
    await trx('products_catalog').where({ name: stonewall }).update({ epa_reg_number: '53883-1' });
    await trx('products_catalog').insert({ name: 'Elector PSP', category: 'test', active: true });
    await migration.up(trx);
    expect(await row(trx, 'Delta Dust')).toMatchObject({ default_unit: 'g', rate_unit: 'lb' });
    expect(await row(trx, 'Harris 30% Vinegar Concentrate')).toMatchObject({ default_unit: null });
    expect(await row(trx, 'Elector PSP')).toMatchObject({ default_unit: null });
    expect(await row(trx, stonewall)).toMatchObject({ max_label_rate_per_1000: '1.1000' });
    expect(await events(trx)).toHaveLength(migration.FIXES.length - 4);
  }));
});
