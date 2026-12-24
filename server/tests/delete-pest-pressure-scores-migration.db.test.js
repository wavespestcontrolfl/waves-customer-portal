// Migration 20261224130000 on real Postgres. Runs inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('the saved pest pressure scores are deleted (real PG)', () => {
  const migration = require('../models/migrations/20261224130000_delete_pest_pressure_scores');
  const AUDIT = 'migration:20261224130000_delete_pest_pressure_scores';
  let db;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });

  test('deletes every score once, and keeps the visit, the typed ratings and the rating settings', async () => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      const add = async (table, row) => (await trx(table).insert(row).returning('id'))[0].id;
      const customer = await add('customers', { first_name: 'Test', last_name: 'Only', phone: '+15555550100' });
      const visit = await add('service_records', {
        customer_id: customer, service_date: '2026-12-01', service_type: 'Pest Control', pressure_index: 2.5, client_pest_rating: 3,
      });
      await trx('pest_pressure_scores').insert({
        customer_id: customer, service_record_id: visit, service_date: '2026-12-01', displayed_score: 2.5, config_snapshot: '{}', calculation_version: 'v1',
      });
      await trx('neighborhood_pressure_aggregates').insert({
        county: 'Test', service_line: 'pest', period_start: '2026-11-01', period_end: '2026-11-30', avg_pressure_index: 2.5, sample_size: 9,
      });
      const before = await trx('service_records').where({ id: visit }).first();
      const configs = await trx('pest_pressure_configs').select();

      await migration.up(trx);
      await migration.up(trx);

      expect(await trx('pest_pressure_scores').select('id')).toEqual([]);
      expect(await trx('neighborhood_pressure_aggregates').select('id')).toEqual([]);
      expect(await trx('service_records').where({ id: visit }).first()).toEqual({ ...before, pressure_index: null });
      expect(await trx('pest_pressure_configs').select()).toEqual(configs);
      const audits = await trx('audit_log').where({ action: AUDIT }).orderBy('created_at', 'desc');
      expect(audits.filter((row) => row.metadata.deleted.pest_pressure_scores > 0)).toHaveLength(1);
      throw rollback;
    })).rejects.toBe(rollback);
  });
});
