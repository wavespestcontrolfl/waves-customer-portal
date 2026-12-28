// Three catalog rates put right (migration 20261228060000, owner 2026-12-28), on the migrated database inside a transaction that is
// rolled back. Skips without DATABASE_URL; CI runs it.
const migration = require('../models/migrations/20261228060000_three_wrong_label_rates');

const DIMENSION = 'LESCO Dimension 0.21% 18-0-10 50% PolyPlus OPTI45 MOP Pre-Emergent Plus Fertilizer';

const SKIP = !process.env.DATABASE_URL;
(SKIP ? describe.skip : describe)('three wrong label rates', () => {
  const db = require('../models/db');
  let trx;
  beforeEach(async () => { trx = await db.transaction(); jest.spyOn(console, 'log').mockImplementation(() => {}); });
  afterEach(async () => { await trx.rollback(); jest.restoreAllMocks(); });
  afterAll(() => db.destroy());

  const byName = (name) => trx('products_catalog').where({ name }).first();
  const rates = (row) => [row.default_rate_per_1000, row.min_label_rate_per_1000, row.max_label_rate_per_1000].map((value) => (value == null ? null : Number(value)));
  const put = (name, values) => trx('products_catalog').where({ name }).update(values);

  test('the catalog holds the label rates after the migrations, and the Dimension label counts as read', async () => {
    expect(rates(await byName('Primo Maxx'))).toEqual([0.1, 0.1, 0.5]);
    expect(rates(await byName('LESCO 12-0-0 Chelated Iron Plus'))).toEqual([6, 6, 9]);
    expect(rates(await byName(DIMENSION))).toEqual([4.04, 4.04, 5.46]);
    expect((await byName(DIMENSION)).label_verified_at).toBeTruthy();
  });

  test('production\'s names are corrected too, a rate in another unit is kept, and a second run writes nothing', async () => {
    await put('Primo Maxx', { name: 'Primo Maxx Plant Growth Regulator for Turf', default_rate_per_1000: 0.35, min_label_rate_per_1000: 0.125 });
    await put('LESCO 12-0-0 Chelated Iron Plus', { name: 'LESCO Chelated Iron Plus', default_rate_per_1000: 3, rate_unit: 'gal' });
    await migration.up(trx);
    const primo = await byName('Primo Maxx Plant Growth Regulator for Turf');
    expect(rates(primo)).toEqual([0.1, 0.1, 0.5]);
    expect(rates(await byName('LESCO Chelated Iron Plus'))).toEqual([3, 6, 9]);
    console.log.mockClear();
    await migration.up(trx);
    expect(console.log.mock.calls.flat().join('\n')).not.toMatch(/became/);
    expect(await byName(primo.name)).toEqual(primo);
  });
});
