/**
 * Tests for PR #2B:
 * - server/services/recurring-plans-bridge.js (pure lifecycle reconstruction across all billing lanes)
 * - GET /api/admin/dashboard/recurring-plans-bridge
 * - GET /api/admin/billing-health includes recurring_plans alongside monthly-dues total_billable
 */
const {
  buildRecurringPlansSeries,
  exitDateOf,
  monthKeysEndingAt,
  planRateOf,
  planRevenueKept,
  keptByJoinMonth,
  reasonsLeft,
} = require('../services/recurring-plans-bridge');

describe('planRevenueKept', () => {
  const live = { active: true, pipeline_stage: 'active_customer', monthly_rate: '50', waveguard_tier: 'Bronze', plan_start: '2025-06-01' };
  const left = { active: false, pipeline_stage: 'churned', monthly_rate: null, churn_mrr: '30', plan_start: '2025-06-01' };

  test('weighs who stayed by plan rate, among those on a plan 12 months ago', () => {
    expect(planRevenueKept([
      live,
      { ...left, churned_at: '2026-03-10' },
      { ...left, churned_at: '2025-11-01' }, // left before the window
      { ...live, plan_start: '2026-02-01' }, // joined inside it
      { ...live, monthly_rate: '0' }, // no plan price: a one-time customer
      { ...left, pipeline_stage: 'active_customer', churned_at: null }, // exit day unknown
    ], '2026-12-22')).toEqual({ since: '2025-12-22', customers: 2, monthly: 80, keptCustomers: 1, keptMonthly: 50, pct: 62.5 });
  });

  test('has no percentage when nobody was on a plan 12 months ago, and reads a leap day', () => {
    expect(planRevenueKept([{ ...live, plan_start: '2026-02-01' }], '2026-12-22').pct).toBeNull();
    expect(planRevenueKept([], '2028-02-29').since).toBe('2027-02-28');
  });
});

describe('who stayed and why they left', () => {
  const live = { active: true, pipeline_stage: 'active_customer', monthly_rate: '50', waveguard_tier: 'Bronze', plan_start: '2026-07-10' };
  const left = { active: false, pipeline_stage: 'churned', monthly_rate: null, churn_mrr: '30', plan_start: '2026-07-10' };

  test('a month joins the 90-day line only once every joiner has had 90 days', () => {
    const rows = [
      live,
      { ...left, churned_at: '2026-10-07' }, // day 89: did not make it
      { ...left, churned_at: '2026-10-08' }, // day 90: made it
      { ...left, pipeline_stage: 'active_customer', churned_at: null }, // exit day unknown
      { ...live, monthly_rate: '0' }, // one-time customer
      { ...live, plan_start: '2026-09-02' },
    ];
    const keys = monthKeysEndingAt('2026-12-22', 6);
    // 90 days before Dec 22 is Sep 23, so September still has joiners short of 90 days.
    expect(keptByJoinMonth(rows, keys, '2026-12-22')).toEqual([{ month: '2026-07-01', joined: 3, kept: 2, pct: 66.7 }]);
  });

  test('counts why plan customers left, with no reason on file as its own row', () => {
    expect(reasonsLeft([
      live,
      { ...left, churned_at: '2026-10-07', churn_reason_code: 'price' },
      { ...left, churned_at: '2026-10-08', churn_reason_code: null },
      { ...left, churned_at: '2026-10-09', churn_reason_code: 'unclassified' },
      { ...left, churned_at: '2025-10-07', churn_reason_code: 'price' }, // before the window
      { ...left, churn_mrr: '0', churned_at: '2026-10-07', churn_reason_code: 'price' }, // no plan price
    ], '2025-12-22')).toEqual([{ label: 'No reason given', customers: 2 }, { label: 'Price', customers: 1 }]);
  });
});

describe('recurring-plans-bridge pure reconstruction', () => {
  test('monthKeysEndingAt builds ascending YYYY-MM-01 keys ending at current month', () => {
    expect(monthKeysEndingAt('2026-11-27', 3)).toEqual(['2026-09-01', '2026-10-01', '2026-11-01']);
  });

  test('reconstructs active count, monthly sum, adds, losses, and lane breakdown across all billing types', () => {
    const rows = [
      // Live per-application WaveGuard member since 2026-08
      {
        id: 'c1', active: true, pipeline_stage: 'active_customer', monthly_rate: '55.00',
        billing_mode: 'per_application', waveguard_tier: 'Bronze',
        conversion_date: '2026-08-15', churned_at: null, deleted_at: null,
      },
      // Live annual-prepay member converted in 2026-10
      {
        id: 'c2', active: true, pipeline_stage: 'active_customer', monthly_rate: '89.00',
        billing_mode: 'annual_prepay', waveguard_tier: 'Silver',
        conversion_date: '2026-10-04', churned_at: null, deleted_at: null,
      },
      // Monthly-dues member active in Sep & Oct, churned in Nov 2026 via
      // GATE_CANCEL_FLOW_V2 (clears monthly_rate + waveguard_tier, preserves churn_mrr)
      {
        id: 'c3', active: false, pipeline_stage: 'churned', monthly_rate: null, churn_mrr: '75.00',
        billing_mode: 'monthly_membership', waveguard_tier: null,
        conversion_date: '2026-07-01', churned_at: '2026-11-10', deleted_at: null,
      },
    ];

    const out = buildRecurringPlansSeries(rows, { months: 3, today: '2026-11-27' });
    expect(out.reconstructed).toBe(true);
    expect(out.basis).toBe('customers_lifecycle');
    expect(out.summary).toEqual({
      customers: 2,
      monthly: 144,
      byLane: { per_application: 1, annual_prepay: 1 },
    });
    expect(out.months.map((m) => ({
      month: m.month,
      customers: m.customers,
      monthly: m.monthly,
      added: m.added.count,
      lost: m.lost.count,
      net: m.net,
      inProgress: m.inProgress,
    }))).toEqual([
      { month: '2026-09-01', customers: 2, monthly: 130, added: 0, lost: 0, net: 0, inProgress: false },
      { month: '2026-10-01', customers: 3, monthly: 219, added: 1, lost: 0, net: 89, inProgress: false },
      { month: '2026-11-01', customers: 2, monthly: 144, added: 0, lost: 1, net: -75, inProgress: true },
    ]);
  });
});

describe('when a plan member left and what the plan was worth', () => {
  const former = (fields) => ({ active: false, deleted_at: null, pipeline_stage: 'churned', ...fields });

  test('a cancel is dated by its cancel date, else the day its stage moved, else the delete day', () => {
    expect(exitDateOf(former({ churned_at: '2026-12-03', stage_changed_et: '2026-12-09' }))).toBe('2026-12-03');
    expect(exitDateOf(former({ churned_at: null, stage_changed_et: '2026-12-09' }))).toBe('2026-12-09');
    expect(exitDateOf(former({ pipeline_stage: 'new_lead', active: true, deleted_at: '2026-12-11', deleted_et: '2026-12-11' })))
      .toBe('2026-12-11');
    expect(exitDateOf({ active: true, deleted_at: null, pipeline_stage: 'active_customer', churned_at: '2026-01-05' })).toBeNull();
  });

  test('a cancel is worth the price saved at cancel; a live plan its own price; no price at all is 0', () => {
    expect(planRateOf(former({ monthly_rate: '0', churn_mrr: '89.00' }))).toBe(89);
    expect(planRateOf(former({ monthly_rate: '0', churn_mrr: null }))).toBe(0);
    expect(planRateOf({ active: true, deleted_at: null, pipeline_stage: 'won', monthly_rate: '55.5', churn_mrr: '89' })).toBe(55.5);
  });
});
