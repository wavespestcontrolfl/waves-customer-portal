// Migration 20261228100000 on real Postgres. Runs inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('bed bug visits plan Crossfire alone (real PG)', () => {
  const migration = require('../models/migrations/20261228100000_bed_bug_crossfire_only');
  const CROSSFIRE = 'MGK Crossfire Bed Bug Concentrate';
  const ANTAPEX = 'Atticus Antapex WSG';
  const TYPE = 'Bed Bug Treatment';
  let db;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });

  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      const ids = {};
      for (const name of [CROSSFIRE, ANTAPEX]) {
        const found = await trx('products_catalog').where({ name, active: true }).first('id');
        ids[name] = found ? found.id : (await trx('products_catalog').insert({ name, category: 'insecticide', active: true }).returning('id'))[0].id;
      }
      await trx('service_product_usage').where({ service_type: TYPE }).del();
      await trx('service_product_usage').insert([
        { service_type: TYPE, product_id: ids[CROSSFIRE], usage_amount: 3.2, usage_unit: 'fl_oz', is_primary: true, notes: 'Per bedroom: 1 quart mixed at 13 fl oz per gallon, covers 250 sq ft' },
        { service_type: TYPE, product_id: ids[ANTAPEX], usage_amount: 5, usage_unit: 'g', is_primary: false, notes: 'Per bedroom, off the bed only: 1 quart at 20 g per gallon' },
      ]);
      expect(await trx('services').where({ service_key: 'bed_bug_treatment' }).update({ default_products: JSON.stringify([CROSSFIRE, ANTAPEX]) })).toBe(1);
      await work(trx);
      throw rollback;
    })).rejects.toBe(rollback);
  };
  const usage = async (trx) => (await trx('service_product_usage as u').join('products_catalog as p', 'p.id', 'u.product_id')
    .where('u.service_type', TYPE).orderBy('p.name').select('p.name', 'u.usage_amount', 'u.usage_unit')).map((r) => `${r.name}: ${Number(r.usage_amount)} ${r.usage_unit}`);
  const planned = async (trx) => (await trx('services').where({ service_key: 'bed_bug_treatment' }).first('default_products')).default_products;

  test('Antapex leaves both lists and Crossfire covers its quart, once', () => rolledBack(async (trx) => {
    await migration.up(trx);
    await migration.up(trx);
    expect(await planned(trx)).toEqual([CROSSFIRE]);
    expect(await usage(trx)).toEqual([`${CROSSFIRE}: 6.5 fl_oz`]);
    expect(await trx('audit_log').where('action', 'like', 'migration:20261228100000:%').whereRaw('created_at = now()')).toHaveLength(2);
  }));

  test('a list the office changed is kept', () => rolledBack(async (trx) => {
    await trx('services').where({ service_key: 'bed_bug_treatment' }).update({ default_products: JSON.stringify([ANTAPEX]) });
    await trx('service_product_usage').where({ service_type: TYPE, usage_unit: 'g' }).update({ notes: 'Ask Adam first' });
    await migration.up(trx);
    expect(await planned(trx)).toEqual([ANTAPEX]);
    expect(await usage(trx)).toEqual([`${ANTAPEX}: 5 g`, `${CROSSFIRE}: 3.2 fl_oz`]);
  }));
});
