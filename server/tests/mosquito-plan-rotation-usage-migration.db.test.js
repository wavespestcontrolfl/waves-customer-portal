// Migrations 20261226090000, 20261226110000, 20261226120000 and 20270101050000 on real Postgres. Each test runs inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('each mosquito plan has its own usage list (real PG)', () => {
  const shared = require('../models/migrations/20261226090000_mosquito_plan_rotation_usage');
  const split = require('../models/migrations/20261226110000_mosquito_plan_usage_by_visits');
  const referenceLot = require('../models/migrations/20261226120000_mosquito_plan_usage_reference_lot');
  const adjourn = require('../models/migrations/20270101050000_mosquito_adjourn_then_crosscheck');
  const { MOSQUITO } = require('../services/pricing-engine/constants');
  const { MOSQUITO_PLAN_LISTS } = require('../services/estimate-pricing-audit');
  const { usageAmountForArea } = require('../services/product-costing');
  const { priceMosquito } = require('../services/pricing-engine/service-pricing');
  const SHARED = 'Mosquito Treatment - Monthly & Seasonal Plans';
  const LISTS = [SHARED, ...Object.values(MOSQUITO_PLAN_LISTS)];
  const COST = { 'Adjourn SC': 'adjournOz', 'LESCO Crosscheck Plus': 'bifenthrinOz', 'Tekko Pro IGR': 'tekkoProOz' };
  let db;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });

  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      for (const name of [...Object.keys(COST), 'Suspend Polyzone']) {
        if (!(await trx('products_catalog').where({ name, active: true }).first('id'))) {
          await trx('products_catalog').insert({ name, category: 'insecticide', active: true, epa_reg_number: name === 'Adjourn SC' ? '91234-243' : null });
        }
      }
      await trx('service_product_usage').whereIn('service_type', LISTS).del();
      await work(trx);
      throw rollback;
    })).rejects.toBe(rollback);
  };
  const list = (trx, types = LISTS) => trx('service_product_usage as u').join('products_catalog as p', 'p.id', 'u.product_id')
    .whereIn('u.service_type', types).select('p.name', 'u.*').orderBy('p.name');
  const upAll = async (trx) => { await shared.up(trx); await split.up(trx); await referenceLot.up(trx); await adjourn.up(trx); };

  test.each([[12, 'monthly12'], [9, 'seasonal9']])('the %i-visit list costs a visit what the quote reports', (visits, tier) => rolledBack(async (trx) => {
    await upAll(trx);
    const rows = await list(trx, [MOSQUITO_PLAN_LISTS[visits]]);
    expect(rows.map((row) => row.name).sort()).toEqual(Object.keys(COST).sort());
    for (const lotSqFt of [5000, 10000, 20000]) {
      const cost = rows.reduce((sum, row) => sum + usageAmountForArea(row, lotSqFt) * MOSQUITO.productCosts[COST[row.name]], 0);
      const quoted = priceMosquito({ lotSqFt, homeSqFt: 2000 }, { tier }).costs.materialPerVisit;
      expect(Math.abs(cost - quoted)).toBeLessThan(0.02);
    }
  }));

  test('without a lot size a row reads its 10,000 sq ft amount, and an amount the office set stays', () => rolledBack(async (trx) => {
    await shared.up(trx);
    await split.up(trx);
    const [edited] = await list(trx, [MOSQUITO_PLAN_LISTS[9]]);
    await trx('service_product_usage').where({ id: edited.id }).update({ usage_amount: 2 });
    await referenceLot.up(trx);
    await referenceLot.up(trx);
    for (const row of await list(trx)) {
      expect(usageAmountForArea(row)).toBeCloseTo(row.id === edited.id ? 2 : usageAmountForArea(row, 10000), 4);
    }
  }));

  test.each([['amount', { usage_amount: 2 }], ['note', { notes: 'Office note' }]])('a plan list with an %s the office changed keeps both its sprays', (_what, edit) => rolledBack(async (trx) => {
    await shared.up(trx); await split.up(trx); await referenceLot.up(trx);
    const monthly = (await list(trx, [MOSQUITO_PLAN_LISTS[12]])).find((row) => row.name === 'LESCO Crosscheck Plus');
    await trx('service_product_usage').where({ id: monthly.id }).update(edit);
    const before = await list(trx, [MOSQUITO_PLAN_LISTS[12]]);
    await adjourn.up(trx);
    expect(await list(trx, [MOSQUITO_PLAN_LISTS[12]])).toEqual(before);
    expect((await list(trx, [MOSQUITO_PLAN_LISTS[9]])).map((row) => row.name)).toContain('Adjourn SC');
  }));

  test('the shared list is gone afterwards, and running the split again adds nothing', () => rolledBack(async (trx) => {
    await upAll(trx);
    await split.up(trx);
    expect(await list(trx, [SHARED])).toEqual([]);
    expect(await list(trx)).toHaveLength(6);
  }));

  test('a missing product, or a list the office changed first, is left alone', () => rolledBack(async (trx) => {
    await trx('products_catalog').where({ name: 'LESCO Crosscheck Plus' }).update({ active: false });
    await upAll(trx);
    expect(await list(trx)).toEqual([]);
    const { id } = await trx('products_catalog').where({ name: 'Suspend Polyzone', active: true }).first('id');
    await trx('service_product_usage').insert({ service_type: SHARED, product_id: id, usage_amount: 2, usage_unit: 'fl_oz' });
    await trx('products_catalog').where({ name: 'LESCO Crosscheck Plus' }).update({ active: true });
    await upAll(trx);
    expect((await list(trx)).map((row) => row.service_type)).toEqual([SHARED]);
  }));
});
