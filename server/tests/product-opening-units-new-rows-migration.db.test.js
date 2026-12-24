// Migration 20261224190000 and the Friday "No unit set" line on real Postgres. Always rolled back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('product opening units, rows added the same day (real PG)', () => {
  const migration = require('../models/migrations/20261224190000_product_opening_units_new_rows');
  const { PRODUCTS } = require('../models/migrations/20261224142700_generics_own_rows');
  const { _private: { checkFridaySupplies } } = require('../services/morning-ops-audit-checks');
  const PRODIAMINE = 'Quali-Pro Prodiamine 4L';
  const shipped = PRODUCTS.find((entry) => entry.row.name === PRODIAMINE).row;
  let db;
  beforeAll(() => { db = require('../models/db'); }, 60000);
  afterAll(async () => { if (db) await db.destroy(); });

  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      await trx('products_catalog').update({ active: false, name: trx.raw("'set aside ' || id") });
      await trx('products_catalog').insert(migration.FIXES.map((fix) => ({ name: fix.name, epa_reg_number: fix.epa, category: 'test', active: true, ...fix.from,
        ...(fix.name === PRODIAMINE && { default_rate_per_1000: 0.5, use_site_rates: JSON.stringify(shipped.use_site_rates), mixing_instructions: shipped.mixing_instructions }) })));
      await work(trx);
      throw rollback;
    })).rejects.toBe(rollback);
  };
  const row = (trx, name) => trx('products_catalog').where({ name }).first();
  const events = (trx) => trx('audit_log').where({ action: 'migration:20261224190000_product_opening_units_new_rows' })
    .whereIn('resource_id', trx('products_catalog').where({ category: 'test' }).select('id'));
  const noUnitLine = async (trx) => (await checkFridaySupplies(trx, new Date())).meta.lines.find((line) => line.startsWith('No unit set'));

  test('each row gets its label unit and per-spray band once, and the Friday line clears', () => rolledBack(async (trx) => {
    expect(await noUnitLine(trx)).toBe('No unit set: 3 active product(s) open in oz on the job form (Quali-Pro Abamectin 0.15 EC, Termidor Foam, Vendra II Herbicide).');
    await migration.up(trx);
    await migration.up(trx);
    expect((await row(trx, 'Vendra II Herbicide')).default_unit).toBe('fl_oz');
    expect((await row(trx, 'Quali-Pro Abamectin 0.15 EC')).default_unit).toBe('fl_oz');
    expect((await row(trx, 'Termidor Foam')).default_unit).toBe('oz');
    const prodiamine = await row(trx, PRODIAMINE);
    expect(Number(prodiamine.min_label_rate_per_1000) * 43.56).toBeGreaterThanOrEqual(16);
    expect(Number(prodiamine.max_label_rate_per_1000) * 43.56).toBeLessThanOrEqual(32);
    expect(prodiamine).toMatchObject({ default_rate_per_1000: '0.5000', use_site_rates: [{ site: 'turf_pre_emergent', rateMin: 0.37, rateMax: 0.73, defaultRate: 0.5, carrierGalPer1000: 0.5 }] });
    expect(prodiamine.use_site_rates[0].note).toMatch(/initial 16-32 .* Other warm-season grass: 21-48/);
    expect(prodiamine.mixing_instructions).toMatch(/^St\. Augustine, initial rate: 0\.37 to 0\.73 fl oz/);
    expect(await events(trx)).toHaveLength(4);
    expect(await noUnitLine(trx)).toBeUndefined();
  }));

  test('an office edit or another label under the name is left alone; supplies and hidden products never count as missing a unit', () => rolledBack(async (trx) => {
    await trx('products_catalog').where({ name: 'Vendra II Herbicide' }).update({ default_unit: 'ml' });
    await trx('products_catalog').where({ name: 'Termidor Foam' }).update({ epa_reg_number: '1-1' });
    await trx('products_catalog').where({ name: PRODIAMINE }).update({ max_label_rate_per_1000: 0.7 });
    await trx('products_catalog').insert([{ name: 'Yard sign', category: 'supplies', active: true }, { name: 'Office only', category: 'test', active: true, tech_selectable: false }]);
    await migration.up(trx);
    expect((await row(trx, 'Vendra II Herbicide')).default_unit).toBe('ml');
    expect((await row(trx, PRODIAMINE)).use_site_rates[0].rateMax).toBe(1.1);
    expect(await events(trx)).toHaveLength(1);
    expect(await noUnitLine(trx)).toMatch(/^No unit set: 1 active product\(s\).*\(Termidor Foam\)\.$/);
  }));

  test("an office's own site note stays while both limits still move together", () => rolledBack(async (trx) => {
    const edited = [{ ...shipped.use_site_rates[0], note: 'Office: not on new sod.' }];
    await trx('products_catalog').where({ name: PRODIAMINE }).update({ use_site_rates: JSON.stringify(edited) });
    await migration.up(trx);
    expect(await row(trx, PRODIAMINE)).toMatchObject({ max_label_rate_per_1000: '0.7346', use_site_rates: [{ ...edited[0], rateMin: 0.37, rateMax: 0.73 }] });
  }));
});
