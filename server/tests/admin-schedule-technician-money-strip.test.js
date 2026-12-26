/**
 * Owner 2026-12-23: a technician sees the prices on their visits. The day, week and list feeds keep every money field
 * and lose the lead score and who else pays the bill. The feed wiring is pinned against real PostgreSQL in
 * admin-schedule-technician-money-feed.test.js.
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { sanitizeTechScheduleRows } = require('../services/tech-response-filter');

function row(overrides = {}) {
  return {
    id: 'svc-1',
    scheduledDate: '2099-01-15',
    monthlyRate: 89,
    leadScore: 70,
    estimatedPrice: 120,
    prepaidAmount: 0,
    checkoutInvoiceTotal: 120,
    payerId: 'payer-1',
    poNumber: 'PO-1',
    selfPayOverride: true,
    billingLane: {
      mode: 'monthly_membership',
      monthlyRate: 89,
      openBalance: 45,
      openInvoiceCount: 1,
      hasOverdue: true,
      duesPaidThisMonth: true,
      prediction: { kind: 'invoice', amount: 120, grossAmount: 135 },
    },
    ...overrides,
  };
}

describe('sanitizeTechScheduleRows', () => {
  test('a technician gets every price on a visit, today or not, without the lead score or the payer', () => {
    const { leadScore: _l, payerId: _p, poNumber: _n, selfPayOverride: _s, ...visible } = row();
    const rows = [row()];
    sanitizeTechScheduleRows({ techRole: 'technician', technicianId: 't1' }, rows);
    expect(rows[0]).toEqual(visible);
  });

  test('a visit billed to a third party says so, without the payer', () => {
    const rows = [row({ billedToPayer: { id: 'payer-1', name: 'Fixture Property Group' } }), row({ billedToPayer: null })];
    sanitizeTechScheduleRows({ techRole: 'technician', technicianId: 't1' }, rows);
    expect(rows.map((r) => r.billedToPayer)).toEqual([true, null]);
    expect(JSON.stringify(rows)).not.toMatch(/payer-1|Fixture Property Group/);
  });

  test('an admin still gets every field', () => {
    const billed = { billedToPayer: { id: 'payer-1', name: 'Fixture Property Group' } };
    const rows = [row(billed)];
    sanitizeTechScheduleRows({ techRole: 'admin' }, rows);
    expect(rows[0]).toEqual(row(billed));
  });
});
