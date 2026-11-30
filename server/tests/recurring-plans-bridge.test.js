/**
 * Tests for PR #2B:
 * - server/services/recurring-plans-bridge.js (pure lifecycle reconstruction across all billing lanes)
 * - GET /api/admin/dashboard/recurring-plans-bridge
 * - GET /api/admin/billing-health includes recurring_plans alongside monthly-dues total_billable
 */
const {
  buildRecurringPlansSeries,
  monthKeysEndingAt,
} = require('../services/recurring-plans-bridge');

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
