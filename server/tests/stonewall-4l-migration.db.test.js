// Migration 20261224181700 on real Postgres, always rolled back.
const SKIP = !process.env.DATABASE_URL;
jest.setTimeout(30000);

(SKIP ? describe.skip : describe)('LESCO Stonewall 4L (real PG)', () => {
  const migration = require('../models/migrations/20261224181700_stonewall_4l_own_row');
  const { PRODUCT } = migration;
  const { calculateProductMix } = require('../services/product-use-rates');
  const { validateRule } = require('../services/service-report/lawn-watering-rule');
  const { productReentry } = require('../services/service-report/lawn-report-facts');
  const { approvedReportProductFacts } = require('../services/service-report/report-data');
  let db;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });
  const FL = { name: 'Stonewall 4FL (test)', category: 'herbicide', epa_reg_number: '100-1139-10404', best_price: 100 };
  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      await trx('products_catalog').where({ name: PRODUCT.name }).orWhere({ epa_reg_number: PRODUCT.epa_reg_number })
        .update({ name: trx.raw("name || ' (set aside)'"), epa_reg_number: null });
      await work(trx);
      throw rollback;
    })).rejects.toBe(rollback);
  };
  const added = (trx) => trx('products_catalog').where({ name: PRODUCT.name });

  test('it is added once, internal only, under the shared prodiamine cap; Stonewall 4FL does not change', () => rolledBack(async (trx) => {
    const [fl] = await trx('products_catalog').insert(FL).returning('*');
    await migration.up(trx);
    await migration.up(trx);
    const rows = await added(trx);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      epa_reg_number: '10404-122', signal_word: 'Caution', active_ingredient_cap_group: 'prodiamine', customer_visibility: 'internal_only',
      tech_selectable: true, approved_for_service_report: false, approved_for_public_page: false, best_price: null, sds_url: null,
    });
    expect(await trx('product_limits').where({ product_id: rows[0].id })).toEqual([expect.objectContaining({
      match_type: 'active_ingredient', match_value: 'prodiamine', limit_type: 'annual_max_rate', limit_value: '1.1000', severity: 'hard_block',
    })]);
    expect(await trx('products_catalog').where({ id: fl.id }).first()).toEqual(fl);
  }));

  test.each([[{ name: 'lesco stonewall 4l herbicide' }], [{ name: 'Office Stonewall', epa_reg_number: '10404-122' }]])('a row the office already added is left alone: %o', (row) => rolledBack(async (trx) => {
    await trx('products_catalog').insert({ category: 'herbicide', ...row });
    await migration.up(trx);
    expect(await added(trx)).toHaveLength(0);
  }));

  test('the amounts stay inside the label for St. Augustine, and the re-entry line reads "watered in and dry"', () => rolledBack(async (trx) => {
    expect(calculateProductMix({ product: PRODUCT, serviceLine: 'lawn', sqft: 5000 })).toMatchObject({ amount: 2.5 });
    expect(PRODUCT.min_label_rate_per_1000 * 43.56).toBeGreaterThanOrEqual(16);
    expect(PRODUCT.max_label_rate_per_1000 * 43.56).toBeLessThanOrEqual(32);
    expect(PRODUCT.max_annual_per_1000 * 43.56).toBeLessThanOrEqual(48);
    expect(validateRule(PRODUCT.post_application_watering)).toMatchObject({ valid: true });
    await migration.up(trx);
    const row = await added(trx).first();
    const facts = approvedReportProductFacts({ ...row, approved_for_service_report: true });
    expect(productReentry({ id: row.id, application_method: 'broadcast_spray', approved_report_product_facts: facts }).rule).toBe('watered_in_and_dry');
  }));
});
