// Migration 20261224140000 on real Postgres. Runs inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;

jest.setTimeout(30000);

(SKIP ? describe.skip : describe)('fipronil stronger soil mixes (real PG)', () => {
  const migration = require('../models/migrations/20261224140000_fipronil_stronger_soil_mixes');
  const { calculateProductMix } = require('../services/product-use-rates');
  const NAMES = ['Taurus SC', 'Navigator SC'];
  const site = (key, siteLabel, rate, line) => ({ site: key, siteLabel, unit: 'fl oz', basis: 'per_gallon', rateMin: rate, rateMax: rate, defaultRate: rate, serviceLines: [line], note: 'Label note.' });
  const SITES = [site('pest_perimeter_003', 'Band', 0.4, 'pest'), site('termite_trench_006', 'Termite trench / rod / pre-slab (0.06%)', 0.8, 'termite')];
  const WARNING = 'Outside only. 5 ft from wells. Never from a tank that held borates.';
  let db;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });
  const product = (trx, name) => trx('products_catalog').where({ name }).first();
  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      await trx('products_catalog').whereIn('name', NAMES).update({ name: trx.raw("name || ' (set aside)'"), epa_reg_number: null });
      await trx('products_catalog').insert([['Taurus SC', '53883-279'], ['Navigator SC', '93182-23']].map(([name, epa]) => ({
        name, epa_reg_number: epa, category: 'termiticide', use_site_rates: JSON.stringify(SITES), burn_or_site_warning: WARNING, label_verified_at: '2026-12-23',
      })));
      await work(trx); throw rollback;
    })).rejects.toBe(rollback);
  };

  test('soil work still starts at 0.8, the two stronger label mixes are their own choices, and a second run changes nothing', () => rolledBack(async (trx) => {
    await migration.up(trx);
    for (const name of NAMES) {
      const row = await product(trx, name);
      // The lines it had are untouched, in the same order.
      expect(row.use_site_rates.slice(0, 2)).toEqual(SITES);
      expect(row.use_site_rates.map((entry) => entry.defaultRate)).toEqual([0.4, 0.8, 1.2, 1.6]);
      const mix = (siteKey, rate) => calculateProductMix({ product: row, serviceLine: 'termite', siteKey, gallons: 10, customRate: rate ?? null });
      expect(mix(null).amount).toBe(8);
      expect(mix('termite_trench_009').amount).toBe(12);
      expect(mix('termite_trench_0125').amount).toBe(16);
      // The label has no mix between its three, so 1.4 is off every one of them.
      for (const key of ['termite_trench_006', 'termite_trench_009', 'termite_trench_0125']) expect(mix(key, 1.4).warnings.join(' ')).toMatch(/site label (minimum|maximum)/);
    }
    expect((await product(trx, 'Navigator SC')).burn_or_site_warning).toMatch(/5 ft from wells and cisterns, and 5 to 10 ft from either by the backfill method only/);
    // Navigator's label prints 156 fl oz for a 98-gallon tank, not 98 times 1.6.
    expect((await product(trx, 'Navigator SC')).use_site_rates[3].note).toMatch(/156 fl oz for 98 gal/);
    expect((await product(trx, 'Taurus SC')).use_site_rates[3].note).not.toMatch(/big tank/);
    expect((await product(trx, 'Taurus SC')).burn_or_site_warning).toBe(WARNING);
    const once = await product(trx, 'Navigator SC');
    await migration.up(trx);
    expect(await product(trx, 'Navigator SC')).toEqual(once);
  }));

  test('a product with no rates still gets the well and cistern rule, and stays without rates', () => rolledBack(async (trx) => {
    await trx('products_catalog').where({ name: 'Navigator SC' }).update({ use_site_rates: null });
    await migration.up(trx);
    expect(await product(trx, 'Navigator SC')).toMatchObject({ use_site_rates: null, burn_or_site_warning: expect.stringMatching(/cisterns/) });
  }));

  test.each([
    [null, 'Stay 5 ft from wells and cisterns, and 5 to 10 ft from either by the backfill method only.'],
    ['Office wording.', 'Office wording. Stay 5 ft from wells and cisterns, and 5 to 10 ft from either by the backfill method only.'],
    ['Office: mind the cistern.', 'Office: mind the cistern. Stay 5 ft from wells and cisterns, and 5 to 10 ft from either by the backfill method only.'],
    ['Office: within 10 ft of a well or cistern, backfill only.', 'Office: within 10 ft of a well or cistern, backfill only.'],
  ])('the well and cistern rule joins the warning %p', (from, to) => rolledBack(async (trx) => {
    await trx('products_catalog').where({ name: 'Navigator SC' }).update({ burn_or_site_warning: from });
    await migration.up(trx);
    await migration.up(trx);
    expect((await product(trx, 'Navigator SC')).burn_or_site_warning).toBe(to);
  }));

  test('a 0.8 line the office took off termite work gets no stronger mix beside it', () => rolledBack(async (trx) => {
    const edited = [{ ...SITES[1], serviceLines: ['pest'] }];
    await trx('products_catalog').where({ name: 'Taurus SC' }).update({ use_site_rates: JSON.stringify(edited) });
    await migration.up(trx);
    expect((await product(trx, 'Taurus SC')).use_site_rates).toEqual(edited);
  }));

  test('an office edit to the 0.8 line stays, and a product without that line gets nothing', () => rolledBack(async (trx) => {
    const edited = [{ ...SITES[1], note: 'Office note.' }];
    await trx('products_catalog').where({ name: 'Taurus SC' }).update({ use_site_rates: JSON.stringify(edited) });
    await trx('products_catalog').where({ name: 'Navigator SC' }).update({ use_site_rates: JSON.stringify([SITES[0]]) });
    await migration.up(trx);
    expect((await product(trx, 'Taurus SC')).use_site_rates[0]).toEqual(edited[0]);
    expect((await product(trx, 'Navigator SC')).use_site_rates).toEqual([SITES[0]]);
  }));
});
