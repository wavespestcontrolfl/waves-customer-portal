// Migration 20261222200000 on real Postgres. Runs inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('Propizol has its own palm list (real PG)', () => {
  const migration = require('../models/migrations/20261222200000_palm_propizol_usage_list');
  const TYPE = 'Palm Fusarium Wilt Injection';
  const NAME = 'Arborjet Propizol Injectable Fungicide';
  let db;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });

  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      if (!(await trx('products_catalog').where({ name: NAME, active: true }).first('id'))) {
        await trx('products_catalog').insert({ name: NAME, category: 'fungicide', active: true });
      }
      await trx('service_product_usage').where({ service_type: TYPE }).del();
      await work(trx);
      throw rollback;
    })).rejects.toBe(rollback);
  };
  const list = async (trx) => (await trx('service_product_usage as u').join('products_catalog as p', 'p.id', 'u.product_id')
    .where('u.service_type', TYPE).select('u.*', 'p.name')).map((r) => `${r.name} ${Number(r.usage_amount)} ${r.usage_unit}`);

  test('adds the list once, and down() removes it', () => rolledBack(async (trx) => {
    await migration.up(trx);
    await migration.up(trx);
    expect(await list(trx)).toEqual([`${NAME} 2.7 fl_oz`]);
    expect(await trx('audit_log').where('action', 'migration:20261222200000:usage').whereRaw('created_at = now()')).toHaveLength(1);
    await migration.down(trx);
    expect(await list(trx)).toEqual([]);
  }));

  test('an inactive product adds nothing, and down() keeps an edited list', () => rolledBack(async (trx) => {
    await trx('products_catalog').where({ name: NAME }).update({ active: false });
    await migration.up(trx);
    expect(await list(trx)).toEqual([]);
    await trx('products_catalog').where({ name: NAME }).update({ active: true });
    await migration.up(trx);
    await trx('service_product_usage').where({ service_type: TYPE }).update({ usage_amount: 3 });
    await migration.down(trx);
    expect(await list(trx)).toEqual([`${NAME} 3 fl_oz`]);
  }));
});
