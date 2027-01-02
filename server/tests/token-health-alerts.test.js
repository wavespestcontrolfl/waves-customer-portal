// The 7 AM credential check's alerts (services/token-health.js). 2026-11-11 audit of the admin notifications:
// - 2026-11-10 07:00 ET OpenAI's model list answered HTTP 504 once. The check wrote "openai credential error"
//   to the bell and "System — renew an expired credential" to the owner's list for a credential that worked.
// - Neither row closed when the 11-11 check passed. No credential row ever closed on a pass: of 235 rows since
//   April, 232 were closed by the 30-day retention sweep.
// - A failure that stood wrote a new bell row every morning (one platform: 80 mornings in a row).
jest.mock('../models/db', () => {
  const query = { where: jest.fn().mockReturnThis(), whereIn: jest.fn().mockReturnThis(), whereNull: jest.fn().mockReturnThis(), whereRaw: jest.fn().mockReturnThis(), select: jest.fn(async () => []), first: jest.fn(async () => null), insert: jest.fn(async () => []), update: jest.fn(async () => 1), whereNotIn: jest.fn().mockReturnThis(), del: jest.fn(async () => 0), orderBy: jest.fn(async () => []) };
  const db = jest.fn(() => query); db._query = query; db.fn = { now: () => new Date() }; db.raw = jest.fn();
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../config/feature-gates', () => ({ alertEpisodesLive: jest.fn(() => true) }));
jest.mock('../services/notification-service', () => ({ notifyAdmin: jest.fn(async () => ({ id: 'n-1' })) }));
jest.mock('../services/admin-alert-episodes', () => ({
  raiseAdminAlertWithReopen: jest.fn(async () => ({ id: 'n-1', rang: true })),
  closeAdminAlertKeys: jest.fn(async () => 0),
  closeAdminAlertIds: jest.fn(async (_conn, ids) => ids.length),
}));
jest.mock('../services/owner-alerts', () => ({ recordOwnerAlert: jest.fn(async () => ({ ok: true, channel: 'in_app', id: 'n-2' })) }));
jest.mock('../services/ops-digest-fall-off', () => ({ retireIfClean: jest.fn(async () => 1) }));

const db = require('../models/db');
const { alertEpisodesLive } = require('../config/feature-gates');
const NotificationService = require('../services/notification-service');
const episodes = require('../services/admin-alert-episodes');
const { recordOwnerAlert } = require('../services/owner-alerts');
const { retireIfClean } = require('../services/ops-digest-fall-off');
const TokenHealthService = require('../services/token-health');

const { recheckErrors, settleTokenAlerts, RECHECK_DELAY_MS } = TokenHealthService._private;

const healthy = (platform) => ({ platform, status: 'healthy', lastError: null, expiresAt: null });
const failed = (platform, status, lastError) => ({ platform, status, lastError, expiresAt: null });

beforeEach(() => {
  jest.clearAllMocks();
  alertEpisodesLive.mockReturnValue(true);
  db._query.select.mockResolvedValue([]);
  episodes.raiseAdminAlertWithReopen.mockResolvedValue({ id: 'n-1', rang: true });
  episodes.closeAdminAlertKeys.mockResolvedValue(0);
});
afterEach(() => { jest.restoreAllMocks(); });

describe('recheckErrors: one wrong answer from a provider is not a credential problem', () => {
  test('a platform that read error is checked once more, and a pass replaces the first result', async () => {
    const checkSingle = jest.spyOn(TokenHealthService, 'checkSingle').mockResolvedValue(healthy('openai'));
    const out = await recheckErrors([healthy('stripe'), failed('openai', 'error', 'HTTP 504')], 1);
    expect(checkSingle).toHaveBeenCalledTimes(1);
    expect(checkSingle).toHaveBeenCalledWith('openai');
    expect(out).toEqual([healthy('stripe'), healthy('openai')]);
  });

  test('a second error stands', async () => {
    jest.spyOn(TokenHealthService, 'checkSingle').mockResolvedValue(failed('openai', 'error', 'HTTP 503'));
    const out = await recheckErrors([failed('openai', 'error', 'HTTP 504')], 1);
    expect(out).toEqual([failed('openai', 'error', 'HTTP 503')]);
  });

  test('expired is the provider\'s own verdict: it is not checked again', async () => {
    const checkSingle = jest.spyOn(TokenHealthService, 'checkSingle');
    const results = [failed('linkedin', 'expired', 'HTTP 401'), healthy('stripe')];
    expect(await recheckErrors(results, 1)).toBe(results);
    expect(checkSingle).not.toHaveBeenCalled();
  });

  test('no wait asked (the admin "check now" button): nothing is checked again', async () => {
    const checkSingle = jest.spyOn(TokenHealthService, 'checkSingle');
    const results = [failed('openai', 'error', 'HTTP 504')];
    expect(await recheckErrors(results, 0)).toBe(results);
    expect(checkSingle).not.toHaveBeenCalled();
  });
});

describe('settleTokenAlerts: one bell row per failing platform, closed when the platform passes', () => {
  test('a broken check is raised under its platform key; an expired key is the owner\'s alone', async () => {
    await settleTokenAlerts([failed('openai', 'error', 'HTTP 504'), failed('linkedin', 'expired', null)]);
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
    expect(episodes.raiseAdminAlertWithReopen.mock.calls.map(([category, title, body, opts]) => [category, title, body, opts.dedupeKey, opts.refreshOnDedupe, opts.link])).toEqual([
      ['token_alert', 'openai credential error', 'HTTP 504', 'token_alert:openai', true, '/admin/social-media'],
    ]);
  });

  test('a platform that passed, or whose key the owner now has to renew, closes its row; a broken or unconfigured one keeps it', async () => {
    episodes.closeAdminAlertKeys.mockResolvedValue(1);
    await settleTokenAlerts([healthy('openai'), healthy('stripe'), failed('linkedin', 'expired', 'HTTP 401'), failed('meta_ads', 'error', 'HTTP 500'), { platform: 'dataforseo', status: 'not_configured', lastError: 'Missing', expiresAt: null }]);
    expect(episodes.closeAdminAlertKeys).toHaveBeenCalledTimes(1);
    const [conn, keys, reason, opts] = episodes.closeAdminAlertKeys.mock.calls[0];
    expect(conn).toBe(db);
    expect(keys).toEqual(['token_alert:openai', 'token_alert:stripe', 'token_alert:linkedin']);
    expect(reason).toBe('credential_check_passed');
    expect(opts.resolution).toBe("Cleared: the check passed, or the key is on the owner's list to renew");
  });

  // Rows with no key: every row written before this change (one was open on 2026-11-11), and any row written
  // while ALERT_EPISODES is off. closeAdminAlertKeys cannot see them.
  describe('open rows with no platform key', () => {
    const unkeyed = [
      { id: 'old-openai', title: 'openai credential error' },
      { id: 'old-linkedin', title: 'linkedin credential expired' },
      { id: 'old-meta-audiences', title: 'meta_audiences credential error' },
    ];
    const closedIds = () => episodes.closeAdminAlertIds.mock.calls.map(([, ids, reason]) => [ids, reason]);

    test('the row of a platform that passed closes, read from open un-keyed token_alert rows only', async () => {
      db._query.select.mockResolvedValue(unkeyed);
      await settleTokenAlerts([healthy('openai'), healthy('meta_ads')]);
      expect(db).toHaveBeenCalledWith('notifications');
      expect(db._query.where).toHaveBeenCalledWith({ recipient_type: 'admin', category: 'token_alert' });
      expect(db._query.whereNull).toHaveBeenCalledWith('done_at');
      expect(db._query.whereRaw).toHaveBeenCalledWith("metadata->>'dedupeKey' IS NULL");
      // meta_ads passed; the meta_audiences row is another platform's and stays.
      expect(closedIds()).toEqual([[['old-openai'], 'credential_check_passed']]);
    });

    test('the row of a platform that still fails closes once its keyed row stands', async () => {
      db._query.select.mockResolvedValue(unkeyed);
      await settleTokenAlerts([failed('linkedin', 'error', 'HTTP 500')]);
      expect(closedIds()).toEqual([[['old-linkedin'], 'credential_alert_keyed']]);
    });

    test('a keyed write that left no row (muted) keeps the old row: it is the only one', async () => {
      db._query.select.mockResolvedValue(unkeyed);
      episodes.raiseAdminAlertWithReopen.mockResolvedValue({ id: null, suppressed: true, rang: false });
      await settleTokenAlerts([failed('linkedin', 'error', 'HTTP 500')]);
      expect(episodes.closeAdminAlertIds).not.toHaveBeenCalled();
    });
  });

  test('ALERT_EPISODES off: the write as it was, and nothing is closed', async () => {
    alertEpisodesLive.mockReturnValue(false);
    await settleTokenAlerts([healthy('stripe'), failed('openai', 'error', 'HTTP 504')]);
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
    const [category, title, body, opts] = NotificationService.notifyAdmin.mock.calls[0];
    expect([category, title, body]).toEqual(['token_alert', 'openai credential error', 'HTTP 504']);
    expect(opts).not.toHaveProperty('dedupeKey');
    expect(episodes.raiseAdminAlertWithReopen).not.toHaveBeenCalled();
    expect(episodes.closeAdminAlertKeys).not.toHaveBeenCalled();
    expect(episodes.closeAdminAlertIds).not.toHaveBeenCalled();
  });

  test('a failed alert write never fails the check', async () => {
    episodes.raiseAdminAlertWithReopen.mockRejectedValue(new Error('db down'));
    await expect(settleTokenAlerts([failed('openai', 'error', 'HTTP 504')])).resolves.toBeUndefined();
  });
});

describe('runDailyCheck: the scheduled 7 AM run and the owner\'s alert row', () => {
  test('it asks checkAll to check an error twice', async () => {
    const checkAll = jest.spyOn(TokenHealthService, 'checkAll').mockResolvedValue([healthy('openai')]);
    await TokenHealthService.runDailyCheck();
    expect(RECHECK_DELAY_MS).toBeGreaterThan(0);
    expect(checkAll).toHaveBeenCalledWith({ recheckDelayMs: RECHECK_DELAY_MS });
  });

  test('every check passed: the rows earlier mornings wrote are retired and no row is written', async () => {
    jest.spyOn(TokenHealthService, 'checkAll').mockResolvedValue([healthy('openai'), { platform: 'dataforseo', status: 'not_configured', lastError: 'Missing', expiresAt: null }]);
    expect(await TokenHealthService.runDailyCheck()).toEqual({ failures: 0, total: 2 });
    expect(retireIfClean).toHaveBeenCalledWith('owner-alert:credential-check');
    expect(recordOwnerAlert).not.toHaveBeenCalled();
  });

  test('a failure writes the day\'s row, which replaces the row of an earlier morning', async () => {
    jest.spyOn(TokenHealthService, 'checkAll').mockResolvedValue([healthy('stripe'), failed('openai', 'error', 'HTTP 503'), failed('linkedin', 'expired', 'HTTP 401')]);
    expect(await TokenHealthService.runDailyCheck()).toEqual({ failures: 2, total: 3 });
    expect(retireIfClean).not.toHaveBeenCalled();
    expect(recordOwnerAlert).toHaveBeenCalledTimes(1);
    const [kind, fields] = recordOwnerAlert.mock.calls[0];
    expect(kind).toBe('credential-check');
    expect(fields).toMatchObject({
      action: 'renew the LinkedIn key',
      why: 'LinkedIn refused our key; OpenAI did not pass the 7 AM check.',
      link: '/admin/settings?tab=integrations',
      subject: { type: 'check', id: 'credential-check' },
      itemKeys: ['linkedin', 'openai'],
      supersedePrior: true,
    });
    expect(fields.dedupeKey).toMatch(/^owner-alert:credential-check:\d{4}-\d{2}-\d{2}$/);
    expect(fields.text).toBe('Token Alert: 2 credential(s) need attention:\n- openai: error — HTTP 503\n- linkedin: expired — HTTP 401');
  });
});

describe('a key about to expire', () => {
  const linkedin = require('../services/linkedin');
  beforeEach(() => { linkedin.configured = true; });
  const check = (days, hasRefreshToken) => {
    jest.spyOn(linkedin, 'getStatus').mockResolvedValue({ configured: true, connected: true, companyId: '1', hasRefreshToken, tokenExpiresAt: new Date(Date.now() + days * 86_400_000).toISOString() });
    return TokenHealthService.checkSingle('linkedin');
  };

  test('LinkedIn warns 14 days ahead, unless it renews itself', async () => {
    expect((await check(20, false)).status).toBe('healthy');
    expect((await check(10, false)).status).toBe('expiring-soon');
    expect((await check(10, true)).status).toBe('healthy');
  });

  test('the owner is told it expires soon, not that it failed', async () => {
    jest.spyOn(TokenHealthService, 'checkAll').mockResolvedValue([failed('linkedin', 'expiring-soon', 'Expires Feb 24, 2027. Renew it before then.')]);
    await TokenHealthService.runDailyCheck();
    expect(recordOwnerAlert.mock.calls[0][1]).toMatchObject({ action: 'renew the LinkedIn key', why: 'LinkedIn will need a new key soon.', itemKeys: ['linkedin'] });
  });

  test('a check that only broke asks nobody to renew a key', async () => {
    jest.spyOn(TokenHealthService, 'checkAll').mockResolvedValue([failed('mercury', 'error', 'HTTP 503')]);
    await TokenHealthService.runDailyCheck();
    expect(recordOwnerAlert.mock.calls[0][1]).toMatchObject({ action: 'check why Mercury failed', why: 'Mercury did not pass the 7 AM check.' });
  });

  test('every name the check can report fits the alert rule', async () => {
    const { composeAdminAlert } = jest.requireActual('../services/admin-alert-compose');
    for (const platform of TokenHealthService.KNOWN_PLATFORMS) for (const status of ['expired', 'error', 'expiring-soon']) {
      recordOwnerAlert.mockClear();
      jest.spyOn(TokenHealthService, 'checkAll').mockResolvedValue([failed(platform, status, 'x')]);
      await TokenHealthService.runDailyCheck();
      const { action, why, subject, link } = recordOwnerAlert.mock.calls[0][1];
      expect(() => composeAdminAlert({ area: 'System', severity: 'needs-you', who: 'person', doneWhen: 'credential_renewed', action, why, subject, link })).not.toThrow();
    }
  });

  test('a mix of failures stays one sentence the alert rule takes, and no group is dropped', async () => {
    const { composeAdminAlert } = jest.requireActual('../services/admin-alert-compose');
    const whyFor = async (results) => {
      recordOwnerAlert.mockClear();
      jest.spyOn(TokenHealthService, 'checkAll').mockResolvedValue(results);
      await TokenHealthService.runDailyCheck();
      const { action, why, subject, link } = recordOwnerAlert.mock.calls[0][1];
      return composeAdminAlert({ area: 'System', severity: 'needs-you', who: 'person', doneWhen: 'credential_renewed', action, why, subject, link }) && why;
    };
    expect(await whyFor([failed('mercury', 'expired', 'x'), failed('openai', 'error', 'x')])).toBe('Mercury refused our key; OpenAI did not pass the 7 AM check.');
    const statuses = ['expired', 'error', 'expiring-soon'];
    const all = [...TokenHealthService.KNOWN_PLATFORMS].map((platform, i) => failed(platform, statuses[i % 3], 'x'));
    expect(await whyFor(all)).toMatch(/^\d+ refused our key; \d+ did not pass the 7 AM check; \d+ will need a new key soon\.$/);
  });

  test('with a failure beside it, both are counted', async () => {
    jest.spyOn(TokenHealthService, 'checkAll').mockResolvedValue([failed('openai', 'expired', 'HTTP 401'), failed('linkedin', 'expiring-soon', 'x')]);
    await TokenHealthService.runDailyCheck();
    expect(recordOwnerAlert.mock.calls[0][1]).toMatchObject({ action: 'renew 2 service keys', why: 'OpenAI refused our key; LinkedIn will need a new key soon.' });
  });
});

describe('retired Beehiiv integration removal', () => {
  test('beehiiv is excluded from KNOWN_PLATFORMS and checkSingle returns unknown platform without fetching', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch');
    expect(TokenHealthService.KNOWN_PLATFORMS.has('beehiiv')).toBe(false);
    const res = await TokenHealthService.checkSingle('beehiiv');
    expect(res).toEqual({
      platform: 'beehiiv',
      status: 'error',
      lastError: 'Unknown platform: beehiiv',
      expiresAt: null,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('KBService.getTokenStatus filters token_credentials to KNOWN_PLATFORMS and preserves DB errors', async () => {
    const KBService = require('../services/knowledge-base');
    db._query.orderBy.mockResolvedValueOnce([{ platform: 'stripe', status: 'healthy' }]);
    const rows = await KBService.getTokenStatus();
    expect(rows).toEqual([{ platform: 'stripe', status: 'healthy' }]);
    expect(db).toHaveBeenCalledWith('token_credentials');
    expect(db._query.whereIn).toHaveBeenCalledWith('platform', expect.not.arrayContaining(['beehiiv']));
    expect(db._query.whereIn).toHaveBeenCalledWith('platform', expect.arrayContaining(['stripe', 'sendgrid']));

    db._query.orderBy.mockRejectedValueOnce(new Error('db unavailable'));
    await expect(KBService.getTokenStatus()).rejects.toThrow('db unavailable');
  });

  test('appointment-tagger has no live Beehiiv API calls', () => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(path.join(__dirname, '../services/appointment-tagger.js'), 'utf8');
    expect(src).not.toContain('api.beehiiv.com');
    expect(src).not.toContain('BEEHIIV_API_KEY');
  });
});
