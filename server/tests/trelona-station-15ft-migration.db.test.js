// Migration 20261222190000 on real Postgres. Runs inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('Trelona stations read 1 each/15ft, the quoted spacing (real PG)', () => {
  const migration = require('../models/migrations/20261222190000_trelona_station_15ft');
  const NAME = 'Trelona ATBS Bait Station';
  const ACTION = 'migration:20261222190000_trelona_station_15ft:catalog_row';
  let db;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });

  const rolledBack = async (row, work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      await trx('products_catalog').where({ name: NAME }).update({ active: false });
      const [{ id }] = await trx('products_catalog').insert({ name: NAME, category: 'termite', active: true, ...row }).returning('id');
      await work(trx, id);
      throw rollback;
    })).rejects.toBe(rollback);
  };
  const rate = async (trx, id) => {
    const row = await trx('products_catalog').where({ id }).first('default_rate', 'default_unit');
    return `${row.default_rate} ${row.default_unit}`;
  };
  const events = (trx, id) => trx('audit_log').where({ action: ACTION, resource_id: String(id) });

  test('the label-maximum row becomes the quoted spacing, once, in the unit the engine and /complete use', () => (
    rolledBack({ default_rate: '1', default_unit: 'each/20ft' }, async (trx, id) => {
      await migration.up(trx);
      await migration.up(trx);
      expect(await rate(trx, id)).toBe('1 each/15ft');
      expect(await events(trx, id)).toHaveLength(1);
      const { TERMITE } = require('../services/pricing-engine/constants');
      expect(`each/${TERMITE.systems.trelona.spacingFt}ft`).toBe('each/15ft');
      expect(require('../../shared/rate-units.json')).toContain('each/15ft');
    })
  ));

  test('a rate the office set is kept', () => rolledBack({ default_rate: '1', default_unit: 'each/10ft' }, async (trx, id) => {
    await migration.up(trx);
    expect(await rate(trx, id)).toBe('1 each/10ft');
    expect(await events(trx, id)).toHaveLength(0);
  }));
});
