/**
 * customer_plan_snapshots on real PostgreSQL: the migrated table, the plan
 * member population (a plan level or explicit monthly dues, every billing lane,
 * unpriced members at 0, sentinel tiers and inactive accounts left out) and the
 * month's upsert + prune against real rows.
 *
 * DB-gated: skips without DATABASE_URL, runs in CI against the migrated database.
 * Every write happens inside a transaction that is rolled back, so the synthetic
 * customers and their snapshot rows never persist.
 */
const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;

jest.setTimeout(60000);
jest.mock('../services/logger', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));

const { randomUUID } = require('node:crypto');
const { testPhone } = require('./helpers/test-phone');
const db = require('../models/db');
const { etMonthStart } = require('../utils/datetime-et');
const { recordCustomerPlanSnapshots } = require('../services/mrr-snapshot');

describeDb('customer_plan_snapshots (Postgres)', () => {
  afterAll(async () => {
    await db.destroy();
  });

  test('saves every plan member with its price, then keeps the month in step with the live plans', async () => {
    const trx = await db.transaction();
    try {
      const month = etMonthStart();
      const seed = async (overrides) => {
        const tag = randomUUID().slice(0, 8);
        const [row] = await trx('customers').insert({
          first_name: 'Jordan', last_name: `Example ${tag}`, email: `jordan.${tag}@example.test`,
          phone: testPhone(),
          address_line1: `${(parseInt(tag, 16) % 9000) + 100} Example Test Ln`, city: 'Parrish', state: 'FL', zip: '34219',
          active: true, pipeline_stage: 'won', ...overrides,
        }).returning('*');
        return row;
      };
      const perApplication = await seed({ waveguard_tier: 'Gold', monthly_rate: 55.5, billing_mode: 'per_application' });
      const dues = await seed({ waveguard_tier: 'Silver', monthly_rate: 40, billing_mode: 'monthly_membership' });
      const unpriced = await seed({ waveguard_tier: 'Gold', monthly_rate: 0, billing_mode: 'per_visit' });
      const oneTime = await seed({ waveguard_tier: 'One-Time', monthly_rate: 30 });
      // Monthly dues with no plan level: in. Inactive: out, so the either-or stays inside the active filter.
      const duesNoLevel = await seed({ waveguard_tier: null, monthly_rate: 35, billing_mode: 'monthly_membership' });
      const inactiveDues = await seed({ waveguard_tier: null, monthly_rate: 25, billing_mode: 'monthly_membership', active: false });
      const ours = async () => (await trx('customer_plan_snapshots')
        .whereIn('customer_id', [perApplication.id, dues.id, unpriced.id, oneTime.id, duesNoLevel.id, inactiveDues.id])
        .select('customer_id', 'monthly_rate', 'waveguard_tier', 'billing_mode', trx.raw('period_month::text as period_month'))
        .orderBy('monthly_rate', 'desc'))
        .map((row) => ({ ...row, monthly_rate: Number(row.monthly_rate) }));

      await recordCustomerPlanSnapshots(month, trx);
      expect(await ours()).toEqual([
        { customer_id: perApplication.id, monthly_rate: 55.5, waveguard_tier: 'Gold', billing_mode: 'per_application', period_month: month },
        { customer_id: dues.id, monthly_rate: 40, waveguard_tier: 'Silver', billing_mode: 'monthly_membership', period_month: month },
        { customer_id: duesNoLevel.id, monthly_rate: 35, waveguard_tier: null, billing_mode: 'monthly_membership', period_month: month },
        { customer_id: unpriced.id, monthly_rate: 0, waveguard_tier: 'Gold', billing_mode: 'per_visit', period_month: month },
      ]);

      // The same month again: a new price refreshes its row, and a plan that ended leaves the month.
      await trx('customers').where({ id: perApplication.id }).update({ monthly_rate: 60 });
      await trx('customers').where({ id: dues.id }).update({ active: false });
      await recordCustomerPlanSnapshots(month, trx);
      expect(await ours()).toEqual([
        { customer_id: perApplication.id, monthly_rate: 60, waveguard_tier: 'Gold', billing_mode: 'per_application', period_month: month },
        { customer_id: duesNoLevel.id, monthly_rate: 35, waveguard_tier: null, billing_mode: 'monthly_membership', period_month: month },
        { customer_id: unpriced.id, monthly_rate: 0, waveguard_tier: 'Gold', billing_mode: 'per_visit', period_month: month },
      ]);
    } finally {
      await trx.rollback();
    }
  });
});
