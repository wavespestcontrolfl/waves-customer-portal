/**
 * Admin-only scheduled jobs that re-alerted or double-ran (scheduler.js):
 *   - dashboard-alerts-cron: throws AFTER the state write when an alert read
 *     failed (or the check itself failed), so job_health records it.
 *   - morning email digest: runs under runExclusive('email-digest-daily') and
 *     raises its bell under a per-ET-day dedupeKey.
 *   - SEO Advisor weekly report: runs under runExclusive, so a deploy overlap
 *     makes one report and one paid analysis, not two. (The Sunday Tax Advisor
 *     tick is unchanged: it has never run, and fixing it is the owner's call.)
 *
 * Mock baseline copied from scheduler-alert-retention-cron.test.js.
 */
jest.mock('../utils/scheduled-cron', () => ({
  schedule: jest.fn(), scheduleTimeout: jest.fn(), scheduleInterval: jest.fn(),
}));
jest.mock('../models/db', () => {
  const db = jest.fn(() => ({ where() { return this; }, del: jest.fn().mockResolvedValue(0) }));
  db.raw = jest.fn().mockResolvedValue({ rows: [] });
  db.fn = { now: jest.fn() };
  return db;
});
jest.mock('../services/twilio', () => ({}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../config/feature-gates', () => ({
  isEnabled: jest.fn(), gateEnvValue: jest.fn(() => false), logGateStatus: jest.fn(),
  recurringSeriesTopUpLive: jest.fn(() => false),
}));
jest.mock('../utils/cron-lock', () => ({ runExclusive: jest.fn(async (_key, task) => task()), settleDeadRunningJobs: jest.fn(async () => []) }));
jest.mock('../services/auto-dispatch', () => ({ runAutoDispatch: jest.fn() }));
jest.mock('../services/auto-dispatch/audit', () => ({ flagUnplacedVisits: jest.fn() }));
jest.mock('../services/time-tracking-crons', () => ({ initTimeTrackingCrons: jest.fn() }));
jest.mock('../services/equipment-crons', () => ({ initEquipmentCrons: jest.fn() }));
jest.mock('../services/bouncie-mileage-crons', () => ({ initBouncieMileageCrons: jest.fn() }));
jest.mock('../services/analytics/ga4-crons', () => ({ initGA4Crons: jest.fn() }));
jest.mock('../services/intelligence-bar/threads', () => ({ purgeExpiredThreads: jest.fn().mockResolvedValue({ deleted: 0 }) }));
jest.mock('../services/intelligence-bar/tasks', () => ({ purgeExpiredTasks: jest.fn().mockResolvedValue(1) }));
jest.mock('../services/recurring-series-topup', () => ({ runRecurringSeriesTopUpSweep: jest.fn() }));

jest.mock('../services/dashboard-alerts-cron', () => ({
  runDashboardAlertsCheck: jest.fn(),
  COUNT_ESCALATION_COOLDOWN_MS: {},
}));
jest.mock('../services/seo/seo-advisor', () => ({ generateWeeklyReport: jest.fn() }));
jest.mock('../services/ads/campaign-advisor', () => ({
  hasModelReportToday: jest.fn(async () => false),
  generateDailyAdvice: jest.fn(),
}));
jest.mock('../services/ads/negative-keyword-actions', () => ({
  ringNegativeBells: jest.fn(async () => 0),
}));

const cron = require('../utils/scheduled-cron');
const db = require('../models/db');
const { runExclusive } = require('../utils/cron-lock');
const { isEnabled } = require('../config/feature-gates');
const { runDashboardAlertsCheck } = require('../services/dashboard-alerts-cron');
const SEOAdvisor = require('../services/seo/seo-advisor');
const NotificationService = require('../services/notification-service');
const { etDateString } = require('../utils/datetime-et');
const logger = require('../services/logger');
const { initScheduledJobs } = require('../services/scheduler');

const baseDb = db.getMockImplementation();

// The cron callback registered on `expression` whose body names `job`
// (several crons share an expression).
function tickFor(expression, job) {
  isEnabled.mockImplementation((name) => name === 'cronJobs');
  initScheduledJobs();
  const matches = cron.schedule.mock.calls.filter(([expr, fn]) => expr === expression && String(fn).includes(`'${job}'`));
  expect(matches).toHaveLength(1);
  return matches[0][1];
}

// The promise runExclusive returned for the job: what job_health sees.
const healthOutcome = (job) => runExclusive.mock.results[
  runExclusive.mock.calls.findIndex(([name]) => name === job)
].value;

beforeEach(() => {
  jest.clearAllMocks();
  runExclusive.mockImplementation(async (_key, task) => task());
});

describe('dashboard-alerts-cron', () => {
  test('an alert read that failed fails the job after the check ran', async () => {
    runDashboardAlertsCheck.mockResolvedValue({ fired: 0, cleared: 0, current: 1, failedIds: ['payments_failed_today', 'ar_overdue_60'] });
    const tick = tickFor('*/5 * * * *', 'dashboard-alerts-cron');
    await expect(tick()).resolves.toBeUndefined();
    expect(runDashboardAlertsCheck).toHaveBeenCalledTimes(1);
    await expect(healthOutcome('dashboard-alerts-cron')).rejects.toThrow('dashboard-alerts-cron: 2 alert read(s) failed (payments_failed_today, ar_overdue_60)');
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Dashboard alerts cron failed: dashboard-alerts-cron: 2 alert read(s) failed'));
  });

  test('a failed check or state write fails the job too', async () => {
    runDashboardAlertsCheck.mockResolvedValue({ fired: 0, cleared: 0, error: 'connection lost' });
    const tick = tickFor('*/5 * * * *', 'dashboard-alerts-cron');
    await tick();
    await expect(healthOutcome('dashboard-alerts-cron')).rejects.toThrow('dashboard-alerts-cron: the alert check or its state write failed');
  });

  test('a clean tick records success', async () => {
    runDashboardAlertsCheck.mockResolvedValue({ fired: 1, cleared: 0, current: 2 });
    const tick = tickFor('*/5 * * * *', 'dashboard-alerts-cron');
    await tick();
    await expect(healthOutcome('dashboard-alerts-cron')).resolves.toBeUndefined();
    expect(logger.error).not.toHaveBeenCalled();
  });
});

describe('morning email digest', () => {
  let notifyAdmin;
  // The mailbox reads, installed after initScheduledJobs ran on the baseline db mock.
  const useMailboxDb = () => db.mockImplementation(() => {
    const q = {
      where: () => q,
      count: () => q,
      first: async () => ({ c: '3' }),
      then: (resolve, reject) => Promise.resolve([]).then(resolve, reject),
    };
    return q;
  });
  beforeEach(() => {
    notifyAdmin = jest.spyOn(NotificationService, 'notifyAdmin').mockResolvedValue({ id: 'n1' });
  });
  afterEach(() => {
    notifyAdmin.mockRestore();
    db.mockImplementation(baseDb);
  });

  test('runs at 7:00 AM ET under its own lock with per-ET-day dedupeKey', async () => {
    const tick = tickFor('0 7 * * *', 'email-digest-daily');
    useMailboxDb();
    await tick();
    expect(runExclusive).toHaveBeenCalledWith('email-digest-daily', expect.any(Function));
    expect(notifyAdmin).toHaveBeenCalledTimes(1);
    const [category, title, , opts] = notifyAdmin.mock.calls[0];
    expect([category, title]).toEqual(['email_digest', 'Morning Email Digest']);
    expect(opts.dedupeKey).toBe(`email-digest:${etDateString()}`);
    expect(opts).toMatchObject({ link: '/admin/email' });
  });

  test('inbox-hygiene quarantine sweep runs at 8:00 PM ET (after the 7:00 AM morning action list)', () => {
    expect(tickFor('0 20 * * *', 'inbox-hygiene')).toEqual(expect.any(Function));
  });

  test('a tick another instance already holds posts nothing', async () => {
    runExclusive.mockResolvedValue({ skipped: true, reason: 'lease_held' });
    const tick = tickFor('0 7 * * *', 'email-digest-daily');
    useMailboxDb();
    await tick();
    expect(notifyAdmin).not.toHaveBeenCalled();
  });

  test('counts only real Gmail drafts: a claim, a settled thread or a refused draft is not one', async () => {
    const tick = tickFor('0 7 * * *', 'email-digest-daily');
    const rows = ['r-123', 'pending', 'reconciled_existing_draft', 'reconciled_replied', 'refused_blank', 'refused_verifier', null]
      .map((draftId, i) => ({ id: `e${i}`, draft_gmail_id: draftId }));
    db.mockImplementation(() => {
      const q = {
        where: () => q,
        count: () => q,
        first: async () => ({ c: '0' }),
        then: (resolve, reject) => Promise.resolve(rows).then(resolve, reject),
      };
      return q;
    });
    await tick();
    expect(notifyAdmin).toHaveBeenCalledTimes(1);
    expect(notifyAdmin.mock.calls[0][2]).toContain('1 reply drafted');
  });
});

describe('the weekly SEO Advisor report runs under a lock', () => {
  test('SEO Advisor: one report per lease; a held lease runs nothing', async () => {
    const tick = tickFor('0 7 * * 1', 'seo-advisor-weekly');
    await tick();
    expect(runExclusive).toHaveBeenCalledWith('seo-advisor-weekly', expect.any(Function));
    expect(SEOAdvisor.generateWeeklyReport).toHaveBeenCalledTimes(1);

    jest.clearAllMocks();
    runExclusive.mockResolvedValue({ skipped: true, reason: 'lease_held' });
    await tick();
    expect(SEOAdvisor.generateWeeklyReport).not.toHaveBeenCalled();
  });
});

describe('the weekly AI Campaign Advisor runs Mondays at 8 AM ET under a lock', () => {
  test('Ads Advisor: scheduled weekly (0 8 * * 1) and runs once per lease', async () => {
    const CampaignAdvisor = require('../services/ads/campaign-advisor');
    const tick = tickFor('0 8 * * 1', 'ads-daily-advisor');
    await tick();
    expect(runExclusive).toHaveBeenCalledWith('ads-daily-advisor', expect.any(Function));
    expect(CampaignAdvisor.generateDailyAdvice).toHaveBeenCalledTimes(1);
  });

  test('Negative-keyword bells still drain daily at 8:05 AM ET without running the model advisor', async () => {
    const { ringNegativeBells } = require('../services/ads/negative-keyword-actions');
    const tick = tickFor('5 8 * * *', 'ads-negative-bells');
    await tick();
    expect(runExclusive).toHaveBeenCalledWith('ads-negative-bells', expect.any(Function));
    expect(ringNegativeBells).toHaveBeenCalledTimes(1);
  });
});
