// Migration 20261222060000 on real Postgres. Runs inside a transaction that is always rolled back.
// Audit rows are counted by this transaction's now(): a migrated database already holds the migration's own.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('mosquito, rodent and bed bug usage match the protocols (real PG)', () => {
  const migration = require('../models/migrations/20261222060000_mosquito_rodent_bed_bug_usage');
  const keepNotes = require('../models/migrations/20261222070000_usage_lists_keep_office_notes');
  const BARRIER = 'Mosquito Treatment - Essential Barrier';
  const IGR = 'Mosquito Treatment - IGR';
  const TYPES = [BARRIER, IGR, 'Rodent Bait', 'Commercial Rodent Bait', 'Bed Bug Treatment'];
  const PRODUCTS = ['LESCO Crosscheck Plus', 'Tekko Pro IGR', 'Suspend Polyzone', 'Contrac Blox', 'Tomcat Bait Chunx with Bromethalin',
    'MGK Crossfire Bed Bug Concentrate', 'Atticus Antapex WSG'];
  let db;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });

  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      const ids = {};
      for (const name of PRODUCTS) {
        const found = await trx('products_catalog').where({ name, active: true }).first('id');
        ids[name] = found ? found.id : (await trx('products_catalog').insert({ name, category: 'insecticide', active: true }).returning('id'))[0].id;
      }
      await trx('service_product_usage').whereIn('service_type', TYPES).del();
      await trx('service_product_usage').insert([
        { service_type: BARRIER, product_id: ids['LESCO Crosscheck Plus'], usage_amount: 3, usage_unit: 'oz', usage_per_1000sf: 0.5, is_primary: true, notes: '[usage:max_base_or_per_1000] Standard barrier adulticide for monthly/seasonal mosquito programs.' },
        { service_type: IGR, product_id: ids['Tekko Pro IGR'], usage_amount: 1, usage_unit: 'oz', usage_per_1000sf: null, is_primary: false, notes: 'IGR added where breeding pressure exists.' },
        { service_type: 'Rodent Bait', product_id: ids['Contrac Blox'], usage_amount: 4, usage_unit: 'blocks', usage_per_1000sf: null, is_primary: true, notes: '2-4 blocks per tamper-resistant station' },
      ]);
      await work(trx);
      throw rollback;
    })).rejects.toBe(rollback);
  };
  const list = async (trx, serviceType) => Object.fromEntries((await trx('service_product_usage as u')
    .join('products_catalog as p', 'p.id', 'u.product_id').where('u.service_type', serviceType)
    .select('p.name', 'u.usage_amount', 'u.usage_unit', 'u.usage_per_1000sf'))
    .map((r) => [r.name, `${Number(r.usage_amount)} ${r.usage_unit}${r.usage_per_1000sf == null ? '' : ` +${Number(r.usage_per_1000sf)}/1000`}`]));

  test('each list holds the protocol products, once', () => rolledBack(async (trx) => {
    await migration.up(trx);
    await migration.up(trx);
    expect(await list(trx, BARRIER)).toEqual({ 'Suspend Polyzone': '3.3 fl_oz' });
    expect(await list(trx, IGR)).toEqual({ 'Tekko Pro IGR': '3 fl_oz' });
    expect(await list(trx, 'Rodent Bait')).toEqual({ 'Tomcat Bait Chunx with Bromethalin': '6 blocks' });
    expect(await list(trx, 'Commercial Rodent Bait')).toEqual({ 'Contrac Blox': '8 blocks' });
    expect(await list(trx, 'Bed Bug Treatment')).toEqual({ 'MGK Crossfire Bed Bug Concentrate': '3.2 fl_oz', 'Atticus Antapex WSG': '5 g' });
    expect(await trx('audit_log').where('action', 'migration:20261222060000:usage').whereRaw('created_at = now()')).toHaveLength(5);
  }));

  test('a list the office changed, or whose product is missing, is kept', () => rolledBack(async (trx) => {
    await trx('service_product_usage').where({ service_type: 'Rodent Bait' }).update({ usage_amount: 5 });
    await trx('products_catalog').where({ name: 'Suspend Polyzone' }).update({ active: false });
    await migration.up(trx);
    expect(await list(trx, 'Rodent Bait')).toEqual({ 'Contrac Blox': '5 blocks' });
    expect(await list(trx, BARRIER)).toEqual({ 'LESCO Crosscheck Plus': '3 oz +0.5/1000' });
    expect(await list(trx, IGR)).toEqual({ 'Tekko Pro IGR': '3 fl_oz' });
  }));

  test('a list whose notes the office edited comes back as it was; the others keep the protocol products', () => rolledBack(async (trx) => {
    await trx('service_product_usage').where({ service_type: 'Rodent Bait' }).update({ notes: 'Ask Adam first' });
    const before = await trx('service_product_usage').where({ service_type: 'Rodent Bait' });
    await migration.up(trx);
    await keepNotes.up(trx);
    await keepNotes.up(trx);
    expect(await trx('service_product_usage').where({ service_type: 'Rodent Bait' })).toEqual(before);
    expect(await list(trx, BARRIER)).toEqual({ 'Suspend Polyzone': '3.3 fl_oz' });
    expect(await list(trx, IGR)).toEqual({ 'Tekko Pro IGR': '3 fl_oz' });
    expect(await trx('audit_log').where('action', 'migration:20261222070000:usage').whereRaw('created_at = now()')).toHaveLength(1);
  }));

  test('a list the office changed after the update is left alone', () => rolledBack(async (trx) => {
    await trx('service_product_usage').where({ service_type: 'Rodent Bait' }).update({ notes: 'Ask Adam first' });
    await migration.up(trx);
    await trx('service_product_usage').where({ service_type: 'Rodent Bait' }).update({ usage_amount: 5 });
    await keepNotes.up(trx);
    expect(await list(trx, 'Rodent Bait')).toEqual({ 'Tomcat Bait Chunx with Bromethalin': '5 blocks' });
  }));
});
