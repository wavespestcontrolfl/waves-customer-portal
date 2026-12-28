// Migration 20261228130000 on real Postgres. Each test runs inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('gels counted in grams (real PG)', () => {
  const migration = require('../models/migrations/20261228130000_gels_counted_in_grams');
  let db;
  let trx;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });
  beforeEach(async () => { trx = await db.transaction(); });
  afterEach(async () => { await trx.rollback(); });
  const add = async (row) => (await trx('products_catalog').insert({ active: true, category: 'bait', inventory_unit: 'each', ...row }).returning('id'))[0].id;
  const unit = async (id) => (await trx('products_catalog').where({ id }).first('inventory_unit')).inventory_unit;

  test('an uncounted gel moves to grams once, with its old unit on the audit log', async () => {
    const byName = await add({ name: 'Fixture Roach Gel Bait' });
    const byForm = await add({ name: 'Fixture Plus', formulation: 'gel bait' });
    await migration.up(trx);
    await migration.up(trx);
    expect([await unit(byName), await unit(byForm)]).toEqual(['g', 'g']);
    const audits = await trx('audit_log').where({ resource_id: String(byName) });
    expect(audits.map((row) => row.metadata.unitBefore)).toEqual(['each']);
  });

  test('a counted gel, and anything that is not a gel, keeps its unit', async () => {
    const kept = [
      await add({ name: 'Fixture Counted Gel', inventory_on_hand: 4 }),
      await add({ name: 'Fixture Low Gel', low_stock_threshold: 2 }),
      await add({ name: 'Fixture Bait Station' }),
      await add({ name: 'Fixture Angel Traps' }),
      await add({ name: 'Fixture Gel Knee Pads', category: 'supplies' }),
    ];
    await migration.up(trx);
    expect(await Promise.all(kept.map(unit))).toEqual(kept.map(() => 'each'));
  });
});
