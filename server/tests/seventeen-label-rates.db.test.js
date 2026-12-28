// The seventeen labels read (migration 20261228080000, owner 2026-12-28), on the migrated database inside a transaction that is
// rolled back. Skips without DATABASE_URL; CI runs it.
const migration = require('../models/migrations/20261228080000_label_rates_for_seventeen_products');
const TARGETS = require('../config/target-rates');

const SKIP = !process.env.DATABASE_URL;
(SKIP ? describe.skip : describe)('seventeen label rates', () => {
  const db = require('../models/db');
  let trx;
  beforeEach(async () => { trx = await db.transaction(); jest.spyOn(console, 'log').mockImplementation(() => {}); });
  afterEach(async () => { await trx.rollback(); jest.restoreAllMocks(); });
  afterAll(() => db.destroy());

  const byName = (name) => trx('products_catalog').where({ name }).first();
  const range = (row) => [row.min_label_rate_per_1000, row.max_label_rate_per_1000].map(Number);

  test('every one is in the catalog with its label read, and has its rates by target', async () => {
    for (const { name } of migration.LABELS) {
      const row = await byName(name);
      expect([name, Boolean(row?.label_verified_at)]).toEqual([name, true]);
      expect([name, TARGETS[name]?.length > 0]).toEqual([name, true]);
    }
    expect(range(await byName('Hydretain Liquid'))).toEqual([3, 9]);
    expect(range(await byName('LESCO Stonewall 0.37% 18-0-10'))).toEqual([3.1, 9.3]);
  });

  test('another EPA number or unit is kept, the default rate never moves, and a second run writes nothing', async () => {
    await trx('products_catalog').where({ name: 'Extinguish Plus' }).update({ epa_reg_number: '1-1', label_verified_at: null });
    await trx('products_catalog').where({ name: 'Hydretain Liquid' }).update({ rate_unit: 'gal', min_label_rate_per_1000: 6 });
    await trx('products_catalog').where({ name: 'Anuew EZ Plant Growth Regulator' }).update({ min_label_rate_per_1000: 0.2, max_label_rate_per_1000: 0.8 });
    const before = await byName('Anuew EZ Plant Growth Regulator');
    await migration.up(trx);
    expect((await byName('Extinguish Plus')).label_verified_at).toBeNull();
    expect(range(await byName('Hydretain Liquid'))[0]).toBe(6);
    const after = await byName('Anuew EZ Plant Growth Regulator');
    expect(range(after)).toEqual([0.4, 1.2]);
    expect(after.default_rate_per_1000).toBe(before.default_rate_per_1000);
    console.log.mockClear();
    await migration.up(trx);
    expect(console.log.mock.calls.flat().join('\n')).not.toMatch(/became/);
    expect(await byName(after.name)).toEqual(after);
  });
});
