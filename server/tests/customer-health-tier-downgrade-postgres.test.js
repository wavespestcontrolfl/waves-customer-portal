/**
 * The health score's "plan downgraded" warning against REAL Postgres
 * (detectChurnSignals). The only stored record of an older plan level is the
 * history row self-booking-plan-sync writes when it lowers or clears a
 * label-only plan (activity_log waveguard_tier_auto_lapsed,
 * metadata.previous_tier). A lowering counts for 90 days, and only while the
 * plan is still below the level before it.
 *
 * Runs in the DB-gated CI step (DATABASE_URL on the migrated waves_test
 * database) or a local scratch Postgres migrated with `knex migrate:latest`;
 * it skips without one. Fixtures are fictitious. Every row it makes is removed
 * in afterAll.
 */
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomUUID } = require('node:crypto');

jest.setTimeout(60000);

// Sub-scores that raise no other warning, so only the plan check can add one.
const HEALTHY = {
  overall: 80, scoreChange30d: null, payment: 80, service: 80, engagement: 80, satisfaction: 80, loyalty: 80, growth: 80,
  serviceDetails: { cadenceGapDays: 91, daysSinceLastService: 10 },
  paymentDetails: { failedCount: 0 },
  engagementDetails: { daysSinceLastContact: 5 },
  satisfactionDetails: {},
  loyaltyDetails: { tenureMonths: 24 },
};

postgres('health score plan-downgrade warning (real Postgres)', () => {
  let db;
  let detectChurnSignals;
  const customerIds = [];

  async function makeCustomer(tier) {
    const id = randomUUID();
    await db('customers').insert({
      id, first_name: 'Synthetic', last_name: 'Fixture', phone: `fixture-${id.slice(0, 8)}`,
      address_line1: '100 Test Lane', city: 'Test City', zip: '00000', waveguard_tier: tier,
    });
    customerIds.push(id);
    return id;
  }

  // The history row self-booking-plan-sync writes when it moves a label-only plan.
  const planChange = (customerId, action, previousTier, daysAgo) => db('activity_log').insert({
    customer_id: customerId,
    action,
    description: 'Fixture plan change',
    metadata: { previous_tier: previousTier },
    created_at: db.raw("now() - (? * interval '1 day')", [daysAgo]),
  });

  const downgradeWarnings = async (customerId) => (await detectChurnSignals(customerId, HEALTHY))
    .filter((signal) => signal.signal === 'tier_downgrade');

  beforeAll(() => {
    db = require('../models/db');
    ({ detectChurnSignals } = require('../services/customer-health'));
  });

  afterAll(async () => {
    if (customerIds.length) {
      await db('activity_log').whereIn('customer_id', customerIds).del();
      await db('customers').whereIn('id', customerIds).del();
    }
    await db.destroy();
  });

  test('a plan lowered in the last 90 days raises the warning', async () => {
    const id = await makeCustomer('Silver');
    await planChange(id, 'waveguard_tier_auto_lapsed', 'Gold', 10);
    expect(await downgradeWarnings(id)).toEqual([
      { signal: 'tier_downgrade', severity: 'moderate', message: 'Downgraded from Gold to Silver' },
    ]);
  });

  test('a lowering older than 90 days no longer counts', async () => {
    const id = await makeCustomer('Silver');
    await planChange(id, 'waveguard_tier_auto_lapsed', 'Gold', 91);
    expect(await downgradeWarnings(id)).toEqual([]);
  });

  test('a plan back at its earlier level does not count, raised automatically or by hand', async () => {
    const raised = await makeCustomer('Gold');
    await planChange(raised, 'waveguard_tier_auto_lapsed', 'Gold', 20);
    await planChange(raised, 'waveguard_tier_auto_aligned', 'Silver', 5);
    const byHand = await makeCustomer('Gold');
    await planChange(byHand, 'waveguard_tier_auto_lapsed', 'Gold', 10);
    expect(await downgradeWarnings(raised)).toEqual([]);
    expect(await downgradeWarnings(byHand)).toEqual([]);
  });

  test('a plan raised part way back still counts against the level before the lowering', async () => {
    const id = await makeCustomer('Gold');
    await planChange(id, 'waveguard_tier_auto_lapsed', 'Platinum', 20);
    await planChange(id, 'waveguard_tier_auto_aligned', 'Silver', 5);
    expect(await downgradeWarnings(id)).toEqual([
      { signal: 'tier_downgrade', severity: 'moderate', message: 'Downgraded from Platinum to Gold' },
    ]);
  });

  test('a cleared plan, and a plan with no history, raise no downgrade warning', async () => {
    const cleared = await makeCustomer(null);
    await planChange(cleared, 'waveguard_tier_auto_lapsed', 'Gold', 10);
    const untouched = await makeCustomer('Bronze');
    expect(await downgradeWarnings(cleared)).toEqual([]);
    expect(await downgradeWarnings(untouched)).toEqual([]);
  });
});
