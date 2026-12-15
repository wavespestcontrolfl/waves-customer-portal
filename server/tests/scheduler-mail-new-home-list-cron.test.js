/**
 * New-home mail list ticks (server/services/scheduler.js): retired 2026-12-15
 * by the owner Core Trim Pack (21 straight HTTP 403s, 0 mailed). Verify neither
 * the night/noon crons nor the deploy-kill retry are registered.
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
jest.mock('../utils/deploy-kill-retry', () => ({ registerDeployKillRetry: jest.fn(), retryDeployKilledJobs: jest.fn() }));
jest.mock('../services/auto-dispatch', () => ({ runAutoDispatch: jest.fn() }));
jest.mock('../services/auto-dispatch/audit', () => ({ flagUnplacedVisits: jest.fn() }));
jest.mock('../services/time-tracking-crons', () => ({ initTimeTrackingCrons: jest.fn() }));
jest.mock('../services/equipment-crons', () => ({ initEquipmentCrons: jest.fn() }));
jest.mock('../services/bouncie-mileage-crons', () => ({ initBouncieMileageCrons: jest.fn() }));
jest.mock('../services/analytics/ga4-crons', () => ({ initGA4Crons: jest.fn() }));
jest.mock('../services/intelligence-bar/threads', () => ({ purgeExpiredThreads: jest.fn().mockResolvedValue({ deleted: 0 }) }));
jest.mock('../services/intelligence-bar/tasks', () => ({ purgeExpiredTasks: jest.fn().mockResolvedValue(1) }));
jest.mock('../services/recurring-series-topup', () => ({ runRecurringSeriesTopUpSweep: jest.fn() }));

const cron = require('../utils/scheduled-cron');
const { registerDeployKillRetry } = require('../utils/deploy-kill-retry');
const { isEnabled } = require('../config/feature-gates');
const { initScheduledJobs } = require('../services/scheduler');

beforeEach(() => {
  jest.clearAllMocks();
  isEnabled.mockImplementation((name) => name === 'cronJobs');
  initScheduledJobs();
});

test('mail-new-home-list night and noon crons are retired and no longer registered', () => {
  const expressions = cron.schedule.mock.calls.map(([e]) => e);
  expect(expressions).not.toContain('31 21 * * *');
  expect(expressions).not.toContain('31 12 * * 1-5');
  const bodies = cron.schedule.mock.calls.map(([, fn]) => String(fn));
  expect(bodies.some((s) => /mail-new-home-list|new-home-list|runNewHomeList/.test(s))).toBe(false);
});

test('mail-new-home-list deploy-kill retry is retired and no longer registered', () => {
  const names = registerDeployKillRetry.mock.calls.map(([name]) => name);
  expect(names).not.toContain('mail-new-home-list');
});
