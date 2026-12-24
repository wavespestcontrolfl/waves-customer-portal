jest.mock('../services/dashboard-alerts', () => ({ computeDashboardAlerts: jest.fn() }));

const { computeDashboardAlerts } = require('../services/dashboard-alerts');
const { composeAdminAlert } = require('../services/admin-alert-compose');
const { CHECK_KINDS } = require('../services/attention-bell-checks');

const kindOf = (prefix) => CHECK_KINDS.find((kind) => kind.prefix === prefix);
const answer = (alerts, failures = []) => computeDashboardAlerts.mockResolvedValue({ alerts, failures });

describe('counted checks with no notification of their own', () => {
  test('every one can be written as a notification, for one record and for many', () => {
    for (const { group } of CHECK_KINDS) {
      for (const count of [1, 1234]) {
        expect(composeAdminAlert({
          area: group.area, action: group.action(count), why: 'Open the list to work through them.', link: group.link,
          severity: 'needs-you', who: 'person', subject: { type: 'check', id: 'x' }, doneWhen: 'list_empty',
        }).headline).toContain(group.area);
      }
    }
  });

  test('reads the records of its own check; none means done', async () => {
    answer([{ id: 'builder_warranty_expiring', count: 2, members: ['a', 'b'] }, { id: 'at_risk_mrr', count: 1, members: ['c'] }]);
    expect(await kindOf('builder-warranty:').load()).toEqual([{ id: 'a' }, { id: 'b' }]);
    answer([]);
    expect(await kindOf('builder-warranty:').load()).toEqual([]);
  });

  test('a failed read, or a count held through an outage, is an error and never "all done"', async () => {
    answer([], [{ id: 'at_risk_mrr' }]);
    await expect(kindOf('plan-at-risk:').load()).rejects.toThrow('check not read');
    answer([], [{ id: 'persisted_admin_alerts', alertIds: ['admin_lawn_pricing_invariant_sweep'] }]);
    await expect(kindOf('lawn-price:').load()).rejects.toThrow('check not read');
    answer([{ id: 'closeout_gaps_today', count: 2, heldThroughOutage: true }]);
    await expect(kindOf('closeout-gap:').load()).rejects.toThrow('records not known');
  });

  test('two open items on one visit count as one visit', () => {
    const { group } = kindOf('closeout-gap:');
    expect(group.action(group.countOf(['v1:report', 'v1:photos', 'v2:report']))).toBe('2 visits today not closed out');
  });
});
