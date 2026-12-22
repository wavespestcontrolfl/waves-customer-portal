// Migration 20261222050000 on real Postgres. Runs inside a transaction that is always rolled back.
// Audit rows are counted by this transaction's now(): a migrated database already holds the migration's own.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('pest product usage matches the protocol (real PG)', () => {
  const migration = require('../models/migrations/20261222050000_pest_usage_matches_protocol');
  const TYPES = ['Bi-Monthly Pest Control', 'Monthly Pest Control', 'General Pest Perimeter'];
  const TANK = [['LESCO Crosscheck Plus', 2.5, 'fl_oz', true], ['LESCO 90/10 Nonionic Surfactant', 0.25, 'fl_oz', false]];
  const VISIT = { 'LESCO Crosscheck Plus': '2.5 fl_oz', 'LESCO 90/10 Nonionic Surfactant': '0.25 fl_oz', 'Atticus Antapex WSG': '1 g' };
  let db;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });

  const productId = async (trx, name) => {
    const found = await trx('products_catalog').where({ name, active: true }).first('id');
    if (found) return found.id;
    const [row] = await trx('products_catalog').insert({ name, category: 'insecticide', active: true }).returning('id');
    return row.id;
  };
  const seed = async (trx, serviceType, rows) => {
    for (const [name, usage_amount, usage_unit, is_primary] of rows) {
      await trx('service_product_usage').insert({ service_type: serviceType, product_id: await productId(trx, name), usage_amount, usage_unit, is_primary });
    }
  };
  // What production holds after 20261119120000 and 20261126220000.
  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      await productId(trx, 'Atticus Antapex WSG');
      await trx('service_product_usage').whereIn('service_type', TYPES).del();
      await seed(trx, 'Bi-Monthly Pest Control', TANK);
      await seed(trx, 'General Pest Perimeter', TANK);
      await work(trx);
      throw rollback;
    })).rejects.toBe(rollback);
  };
  const list = async (trx, serviceType) => Object.fromEntries((await trx('service_product_usage as u')
    .join('products_catalog as p', 'p.id', 'u.product_id').where('u.service_type', serviceType)
    .select('p.name', 'u.usage_amount', 'u.usage_unit')).map((r) => [r.name, `${Number(r.usage_amount)} ${r.usage_unit}`]));

  test('Bi-Monthly and Monthly hold the protocol visit, General Pest Perimeter is gone, Quarterly is untouched', () => rolledBack(async (trx) => {
    const quarterly = await list(trx, 'Quarterly Pest Control');
    await migration.up(trx);
    expect(await list(trx, 'Bi-Monthly Pest Control')).toEqual(VISIT);
    expect(await list(trx, 'Monthly Pest Control')).toEqual(VISIT);
    expect(await list(trx, 'General Pest Perimeter')).toEqual({});
    expect(await list(trx, 'Quarterly Pest Control')).toEqual(quarterly);
    await migration.up(trx);
    expect(await trx('audit_log').where('action', 'migration:20261222050000:usage').whereRaw('created_at = now()')).toHaveLength(3);
  }));

  test('a list the office changed is kept', () => rolledBack(async (trx) => {
    await trx('service_product_usage').where({ service_type: 'Bi-Monthly Pest Control', usage_amount: 2.5 }).update({ usage_amount: 2 });
    await seed(trx, 'Monthly Pest Control', [['LESCO Crosscheck Plus', 1, 'fl_oz', true]]);
    await migration.up(trx);
    expect(await list(trx, 'Bi-Monthly Pest Control')).toEqual({ 'LESCO Crosscheck Plus': '2 fl_oz', 'LESCO 90/10 Nonionic Surfactant': '0.25 fl_oz' });
    expect(await list(trx, 'Monthly Pest Control')).toEqual({ 'LESCO Crosscheck Plus': '1 fl_oz' });
  }));
});
