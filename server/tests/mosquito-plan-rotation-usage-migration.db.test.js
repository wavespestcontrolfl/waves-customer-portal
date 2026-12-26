// Migration 20261226090000 on real Postgres. Runs inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('the mosquito plans have their own usage list (real PG)', () => {
  const migration = require('../models/migrations/20261226090000_mosquito_plan_rotation_usage');
  const { MOSQUITO } = require('../services/pricing-engine/constants');
  const { usageAmountForArea } = require('../services/product-costing');
  const { priceMosquito } = require('../services/pricing-engine/service-pricing');
  const PLAN = 'Mosquito Treatment - Monthly & Seasonal Plans';
  const COST = { 'Suspend Polyzone': 'polyzoneOz', 'LESCO Crosscheck Plus': 'bifenthrinOz', 'Tekko Pro IGR': 'tekkoProOz' };
  let db;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });

  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      for (const name of Object.keys(COST)) {
        if (!(await trx('products_catalog').where({ name, active: true }).first('id'))) {
          await trx('products_catalog').insert({ name, category: 'insecticide', active: true });
        }
      }
      await trx('service_product_usage').where({ service_type: PLAN }).del();
      await work(trx);
      throw rollback;
    })).rejects.toBe(rollback);
  };
  const list = (trx) => trx('service_product_usage as u').join('products_catalog as p', 'p.id', 'u.product_id')
    .where('u.service_type', PLAN).select('p.name', 'u.*').orderBy('p.name');

  test('the list costs a 12-visit plan what the quote reports, and a second run adds nothing', () => rolledBack(async (trx) => {
    await migration.up(trx);
    await migration.up(trx);
    const rows = await list(trx);
    expect(rows.map((row) => row.name).sort()).toEqual(Object.keys(COST).sort());
    for (const lotSqFt of [5000, 10000, 20000]) {
      const cost = rows.reduce((sum, row) => sum + usageAmountForArea(row, lotSqFt) * MOSQUITO.productCosts[COST[row.name]], 0);
      const quoted = priceMosquito({ lotSqFt, homeSqFt: 2000 }, { tier: 'monthly12' }).costs.materialPerVisit;
      expect(Math.abs(cost - quoted)).toBeLessThan(0.02);
    }
  }));

  test('a list that is already there, or a missing product, is left alone', () => rolledBack(async (trx) => {
    await trx('products_catalog').where({ name: 'LESCO Crosscheck Plus' }).update({ active: false });
    await migration.up(trx);
    expect(await list(trx)).toEqual([]);
    const { id } = await trx('products_catalog').where({ name: 'Suspend Polyzone', active: true }).first('id');
    await trx('service_product_usage').insert({ service_type: PLAN, product_id: id, usage_amount: 2, usage_unit: 'fl_oz' });
    await trx('products_catalog').where({ name: 'LESCO Crosscheck Plus' }).update({ active: true });
    await migration.up(trx);
    expect(await list(trx)).toHaveLength(1);
  }));
});
