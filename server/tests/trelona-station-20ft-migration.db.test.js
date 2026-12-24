// Migration 20261224150500 on real Postgres. Runs inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('Trelona records say 20 ft, the spacing a quote counts on (real PG)', () => {
  const migration = require('../models/migrations/20261224150500_trelona_station_20ft');
  const NAME = 'Trelona ATBS Bait Station';
  const NOTE_15 = 'Loaded station (2 cartridges included) — 1 per 15 linear ft perimeter (Trelona label default; engine spacingFt). Replacement cartridges are costed per station by the pricing engine, not here.';
  let db;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });

  const run = async (unit, notes, check) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      await trx('products_catalog').where({ name: NAME }).update({ active: false });
      await trx('service_product_usage').where({ service_type: 'Termite Bait' }).del();
      const [{ id }] = await trx('products_catalog').insert({ name: NAME, category: 'termite', active: true, default_rate: '1', default_unit: unit }).returning('id');
      const [usageRow] = await trx('service_product_usage').insert({ service_type: 'Termite Bait', product_id: id, usage_amount: 1, usage_unit: 'station', is_primary: true, notes }).returning('id');
      await migration.up(trx);
      await migration.up(trx);
      const product = await trx('products_catalog').where({ id }).first('default_rate', 'default_unit');
      const usage = await trx('service_product_usage').where({ service_type: 'Termite Bait' }).first('notes');
      const events = await trx('audit_log').where('action', 'like', 'migration:20261224150500_trelona_station_20ft:%')
        .whereIn('resource_id', [String(id), String(usageRow.id)]); // the CI database already ran the migration once
      check({ rate: `${product.default_rate} ${product.default_unit}`, notes: usage.notes, events });
      throw rollback;
    })).rejects.toBe(rollback);
  };

  test('both records change once, each with its audit event, in a unit the close-out knows', () => run('each/15ft', NOTE_15, ({ rate, notes, events }) => {
    const { TERMITE } = require('../services/pricing-engine/constants');
    expect(rate).toBe(`1 each/${TERMITE.systems.trelona.spacingFt}ft`);
    expect(require('../../shared/rate-units.json')).toContain('each/20ft');
    expect(notes).toContain('1 per 20 linear ft');
    expect(notes).not.toContain('15');
    expect(events.map((event) => event.resource_type).sort()).toEqual(['products_catalog', 'service_product_usage']);
  }));

  test('a rate or note the office set is kept', () => run('each/10ft', 'Office note', ({ rate, notes, events }) => {
    expect([rate, notes, events.length]).toEqual(['1 each/10ft', 'Office note', 0]);
  }));
});
