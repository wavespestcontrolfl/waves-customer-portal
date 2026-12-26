// Real migrated PostgreSQL, made-up records, rolled back after every test.
// Collected money less what was refunded of it reads the same on the Dashboard, in Banking and in Waves AI; and the monthly dues
// lost and at risk read the price saved at cancel and the Dashboard's own list of open bills.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  db.transaction = (...args) => db.connection.transaction(...args);
  Object.defineProperty(db, 'schema', { get: () => db.connection.schema });
  Object.defineProperty(db, 'fn', { get: () => db.connection.fn });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomUUID } = require('node:crypto');
const { etMonthStart } = require('../utils/datetime-et');

postgres('money after refunds against migrated PostgreSQL', () => {
  let database;
  let trx;
  const DAY = '2003-02-11'; // no migration seed writes money here

  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    if (!['localhost', '127.0.0.1'].includes(new URL(connection).hostname)) throw new Error('Use a disposable local or CI database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => {
    trx = await database.transaction();
    require('../models/db').connection = trx;
  });
  afterEach(async () => { await trx.rollback(); });
  afterAll(async () => { await database.destroy(); });

  async function customer(fields = {}) {
    const id = randomUUID();
    await trx('customers').insert({
      id, first_name: 'Synthetic', last_name: `Fixture ${id.slice(0, 8)}`, email: `${id}@example.invalid`, phone: `fixture-${id.slice(0, 8)}`,
      address_line1: '100 Test Lane', city: 'Test City', zip: '00000', active: true, pipeline_stage: 'active_customer', monthly_rate: 0, ...fields,
    });
    return id;
  }

  test('a partial refund comes off collected money on every screen, and a full one leaves nothing', async () => {
    const id = await customer();
    await trx('payments').insert([
      { customer_id: id, payment_date: DAY, amount: 100, status: 'paid' },
      { customer_id: id, payment_date: DAY, amount: 200, refund_amount: 50, refund_status: 'partial', status: 'paid' },
      { customer_id: id, payment_date: DAY, amount: 80, refund_amount: 80, refund_status: 'full', status: 'refunded' },
    ]);
    const { paidRevenueTotal, paidRevenueDaily } = require('../routes/admin-dashboard')._internals;
    expect(await paidRevenueTotal(DAY, DAY)).toBe(250);
    expect(await paidRevenueDaily(DAY, DAY)).toEqual([{ date: DAY, total: 250 }]);

    const { daily, summary } = await require('../services/stripe-banking').getCashFlow(DAY, DAY);
    expect([daily[0].revenue, summary.total_revenue, summary.operating_cash_flow]).toEqual([250, 250, 250]);

    const { executeDashboardTool } = require('../services/intelligence-bar/dashboard-tools');
    for (const group_by of ['customer', 'month']) {
      const { rows } = await executeDashboardTool('get_revenue_breakdown', { group_by, date_from: DAY, date_to: DAY });
      expect(rows).toEqual([expect.objectContaining({ total: 250, payments: 2 })]);
    }

    const charted = await trx('ai_payments').where({ customer_id: id }).orderBy('amount').select('amount', 'refund_amount', 'status');
    expect(charted.map((row) => [Number(row.amount), Number(row.refund_amount), row.status])).toEqual([[0, 80, 'refunded'], [100, 0, 'paid'], [150, 50, 'paid']]);
  });

  test('monthly dues lost count the price saved at cancel, for members who paid monthly dues only', async () => {
    const { computeMrrBridge } = require('../services/mrr-bridge');
    await trx('customer_mrr_snapshots').del(); // no snapshots near these months: each is the approximation from the customers table
    const month = etMonthStart(new Date(), -1);
    const lost = async () => (await computeMrrBridge({ months: 3, conn: trx })).months.find((row) => row.month === month).churned;
    const before = await lost();
    const left = { active: false, pipeline_stage: 'churned', churned_at: month, monthly_rate: null, waveguard_tier: null };
    await customer({ ...left, churn_mrr: 60, billing_mode: 'monthly_membership' });
    const byTier = { ...left, billing_mode: null };
    const [gold, commercial] = [await customer({ ...byTier, churn_mrr: 45 }), await customer({ ...byTier, churn_mrr: 300 })];
    await customer({ ...byTier, churn_mrr: 200 }); // nothing says what this plan was
    await trx('customer_mrr_snapshots').insert([
      { customer_id: gold, period_month: '2019-01-01', monthly_rate: 45, waveguard_tier: 'Gold' },
      { customer_id: commercial, period_month: '2019-01-01', monthly_rate: 300, waveguard_tier: 'Commercial' },
    ]);
    await customer({ ...left, churn_mrr: 70, billing_mode: 'per_application' });
    await customer({ ...left, churn_mrr: 500, billing_mode: null, waveguard_tier: 'Commercial' });
    await customer({ ...left, churn_mrr: null, billing_mode: 'monthly_membership' });
    const after = await lost();
    expect([after.mrr - before.mrr, after.count - before.count]).toEqual([105, 2]);
  });

  test('a bill that is refunded, archived or covered in full does not put the plan at risk; an open late one does', async () => {
    const { listAtRiskMrrAccounts } = require('../services/mrr-breakdown');
    const member = () => customer({ monthly_rate: 50, billing_mode: 'monthly_membership', waveguard_tier: 'Gold' });
    const bill = async (fields) => {
      const id = await member();
      await trx('invoices').insert({
        customer_id: id, invoice_number: `FIX-${id.slice(0, 8)}`, token: randomUUID().replace(/-/g, ''), status: 'sent', total: 90, due_date: '2020-01-01', ...fields,
      });
      return id;
    };
    const late = await bill({});
    const notLate = [
      await bill({ status: 'refunded' }), await bill({ status: 'canceled' }), await bill({ archived_at: new Date() }), await bill({ credit_applied: 90 }), await member(),
    ];
    const atRisk = await listAtRiskMrrAccounts(trx);
    expect(atRisk.find(({ id }) => id === late).causes).toEqual(['overdue']);
    expect(atRisk.filter(({ id }) => notLate.includes(id))).toEqual([]);
  });
});
