'use strict';

// Guard test for nightly Auto-Dispatch high-severity Bell alert (owner ruling 2026-12-07).
// Verifies notifyOnHighIssues passes bell: true so Main Bell persists it (Bell-only, no push/SMS).

const { bellAllowed } = require('../services/notification-bell-policy');
const { _private: { notifyOnHighIssues } } = require('../services/auto-dispatch/nightly-audit-email');

describe('nightly Auto-Dispatch high-severity Bell alert', () => {
  test('notifyOnHighIssues passes bell: true so bellAllowed permits Main Bell persistence', async () => {
    const raise = jest.fn(async () => ({ id: 'notif-1' }));
    await notifyOnHighIssues({ highCount: 2, text: 'Fixture dispatch report' }, '2026-12-07', raise);
    expect(raise).toHaveBeenCalledTimes(1);
    const [category, card, opts] = raise.mock.calls[0];
    expect(category).toBe('ops_digest');
    expect(card.severity).toBe('needs-you');
    expect(opts.bell).toBe(true);
    expect(await bellAllowed({ category, options: opts })).toBe(true);
  });

  test('notifyOnHighIssues does not raise a bell when highCount is 0', async () => {
    const raise = jest.fn();
    await notifyOnHighIssues({ highCount: 0, text: 'Clean dispatch report' }, '2026-12-07', raise);
    expect(raise).not.toHaveBeenCalled();
  });
});
