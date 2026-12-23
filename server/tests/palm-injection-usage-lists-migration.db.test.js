// Migration 20261222190000 on real Postgres. Runs inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('one product list per palm injection treatment (real PG)', () => {
  const migration = require('../models/migrations/20261222190000_palm_injection_usage_lists');
  const LISTS = {
    'Palm Nutrition Injection': ['Arborjet Palm-Jet Palm Nutrition', '0.5 fl_oz'],
    'Palm Insecticide Injection': ['Arborjet Ima-Jet 10', '0.5 fl_oz'],
    'Palm Fungal Injection': ['Arborjet PHOSPHO-Jet Systemic Fungicide', '1.35 fl_oz'],
    'Palm Lethal Bronzing Injection': ['Arborjet Arbor OTC Fungicide 5 oz', '2.8 g'],
    'Palm Tree-Age Injection': ['Arborjet Tree-Age G-4 Injectable Insecticide', '1 fl_oz'],
  };
  const TYPES = Object.keys(LISTS);
  let db;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });

  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      const ids = {};
      for (const [name] of Object.values(LISTS)) {
        const found = await trx('products_catalog').where({ name, active: true }).first('id');
        ids[name] = found ? found.id : (await trx('products_catalog').insert({ name, category: 'insecticide', active: true }).returning('id'))[0].id;
      }
      await trx('service_product_usage').whereIn('service_type', TYPES).del();
      await work(trx, ids);
      throw rollback;
    })).rejects.toBe(rollback);
  };
  const lists = async (trx) => Object.fromEntries((await trx('service_product_usage as u')
    .join('products_catalog as p', 'p.id', 'u.product_id').whereIn('u.service_type', TYPES).select('u.*', 'p.name'))
    .map((r) => [r.service_type, [r.name, `${Number(r.usage_amount)} ${r.usage_unit}`]]));

  test('adds the five lists once, and down() removes them', () => rolledBack(async (trx) => {
    await migration.up(trx);
    await migration.up(trx);
    expect(await lists(trx)).toEqual(LISTS);
    expect(await trx('service_product_usage').whereIn('service_type', TYPES)).toHaveLength(5);
    expect(await trx('audit_log').where('action', 'migration:20261222190000:usage').whereRaw('created_at = now()')).toHaveLength(5);
    await migration.down(trx);
    expect(await lists(trx)).toEqual({});
  }));

  test('an office list and an inactive product are left alone, and down() keeps an edited list', () => rolledBack(async (trx, ids) => {
    await trx('service_product_usage').insert({
      service_type: 'Palm Fungal Injection', product_id: ids['Arborjet Ima-Jet 10'], usage_amount: 3, usage_unit: 'oz', is_primary: true,
    });
    await trx('products_catalog').where({ name: 'Arborjet Tree-Age G-4 Injectable Insecticide' }).update({ active: false });
    await migration.up(trx);
    const after = await lists(trx);
    expect(after['Palm Fungal Injection']).toEqual(['Arborjet Ima-Jet 10', '3 oz']);
    expect(after).not.toHaveProperty(['Palm Tree-Age Injection']);
    await trx('service_product_usage').where({ service_type: 'Palm Nutrition Injection' }).update({ usage_amount: 0.7 });
    await migration.down(trx);
    expect(Object.keys(await lists(trx)).sort()).toEqual(['Palm Fungal Injection', 'Palm Nutrition Injection']);
  }));
});
