// Migration 20261228080000 on the migrated database, inside a transaction that is rolled back. Skips without DATABASE_URL; CI runs it.
const migration = require('../models/migrations/20261228080000_kieserite_off_the_list');

const PALM = 'LESCO 8-2-12 100% Poly Plus OPTI Kieserite (test)';
const SKIP = !process.env.DATABASE_URL;
(SKIP ? describe.skip : describe)('Kieserite off the list', () => {
  const db = require('../models/db');
  let trx;
  beforeEach(async () => { trx = await db.transaction(); jest.spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(async () => { await trx.rollback(); jest.restoreAllMocks(); });
  afterAll(() => db.destroy());

  const named = (pattern) => trx('products_catalog').whereILike('name', pattern).orderBy('id').select('id', 'name', 'active', 'tech_selectable', 'updated_at');
  const events = () => trx('audit_log').where({ action: 'migration:20261228080000_kieserite_off_the_list:retired' });

  test('it is retired once, on the record, and the LESCO palm fertilizer with kieserite in its name is untouched', async () => {
    await trx('products_catalog').where({ name: 'Kieserite' }).update({ active: true, tech_selectable: true });
    await trx('products_catalog').insert({ name: PALM, category: 'fertilizer', active: true, tech_selectable: true });
    const palm = await named(PALM);
    const already = (await events()).length;
    await migration.up(trx);
    await migration.up(trx);
    expect(await named('Kieserite')).toEqual([expect.objectContaining({ active: false, tech_selectable: false })]);
    expect(await events()).toHaveLength(already + 1);
    expect(await named(PALM)).toEqual(palm);
  });
});
