// Plan revenue kept against real PostgreSQL, in one rolled-back transaction. All names and numbers are synthetic.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
const { randomUUID } = require('node:crypto');
const { computeRecurringPlansBridge } = require('../services/recurring-plans-bridge');
const { etDateString, addETDays } = require('../utils/datetime-et');

const daysAgo = (n) => etDateString(addETDays(new Date(), -n));

postgres('plan revenue kept (live Postgres)', () => {
  let database;
  let trx;
  beforeAll(async () => {
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL });
    trx = await database.transaction();
  });
  afterAll(async () => {
    await trx.rollback();
    await database.destroy();
  });

  const customer = async (fields) => {
    const id = randomUUID();
    await trx('customers').insert({
      id, first_name: 'Sample', last_name: 'Customer', phone: `fx-${id.slice(0, 8)}`, active: true, pipeline_stage: 'active_customer',
      waveguard_tier: 'Bronze', monthly_rate: 50, member_since: daysAgo(900), ...fields,
    });
    return id;
  };
  const planStarts = (customerId, date) => trx('scheduled_services').insert({
    id: randomUUID(), customer_id: customerId, scheduled_date: date, service_type: 'Pest Control Visit', status: 'completed', is_recurring: true,
  });

  it('counts from the day the plan began, not the day an older customer first bought', async () => {
    const before = (await computeRecurringPlansBridge(12, trx)).kept;
    await planStarts(await customer(), daysAgo(500));
    await planStarts(await customer({ active: false, pipeline_stage: 'churned', monthly_rate: null, waveguard_tier: null, churn_mrr: 30, churned_at: daysAgo(90) }), daysAgo(500));
    await planStarts(await customer({ monthly_rate: 70 }), daysAgo(100)); // a customer for years, on a plan for 100 days
    const after = (await computeRecurringPlansBridge(12, trx)).kept;
    expect([after.monthly - before.monthly, after.keptMonthly - before.keptMonthly]).toEqual([80, 50]);
  });
});
