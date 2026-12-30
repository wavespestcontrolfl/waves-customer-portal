// Migration 20261230020000 on the migrated database, inside a transaction that is rolled back. Skips without DATABASE_URL; CI runs it.
const migration = require('../models/migrations/20261230020000_alfalfa_and_acidifier_off_the_lawn_sheet');

const ALFALFA = 'Espoma Organic Alfalfa Meal 2-0-2';
const ACIDIFIER = 'Espoma Organic Soil Acidifier';
const OTHER = 'Espoma Organic Plant-tone (test)';
const SKIP = !process.env.DATABASE_URL;
(SKIP ? describe.skip : describe)('alfalfa and soil acidifier off the lawn sheet', () => {
  const db = require('../models/db');
  let trx;
  beforeEach(async () => {
    trx = await db.transaction();
    await trx('products_catalog').whereILike('name', 'Espoma Organic%').update({ name: trx.raw("'was ' || name") });
  });
  afterEach(async () => { await trx.rollback(); });
  afterAll(() => db.destroy());

  const add = (name, tags) => trx('products_catalog').insert({ name, category: 'fertilizer', active: true, service_lines: tags && JSON.stringify(tags) });
  const read = async (name) => trx('products_catalog').where({ name }).first('active', 'service_lines');
  const events = () => trx('audit_log').where({ action: 'migration:20261230020000_alfalfa_and_acidifier_off_the_lawn_sheet:tags' });

  test('both leave the lawn list and stay in inventory, each on the record once; another product and another tag stay', async () => {
    await add(ALFALFA, ['lawn', 'tree_shrub']);
    await add(ACIDIFIER, null);
    await add(OTHER, ['lawn']);
    const already = (await events()).length;
    await migration.up(trx);
    await migration.up(trx);
    expect(await read(ALFALFA)).toEqual({ active: true, service_lines: ['tree_shrub'] });
    expect(await read(ACIDIFIER)).toEqual({ active: true, service_lines: [] });
    expect(await read(OTHER)).toEqual({ active: true, service_lines: ['lawn'] });
    expect(await events()).toHaveLength(already + 2);
  });
});
