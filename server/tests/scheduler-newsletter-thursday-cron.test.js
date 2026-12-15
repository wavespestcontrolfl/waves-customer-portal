/**
 * Weekly newsletter autopilot crons (server/services/scheduler.js): retired
 * 2026-12-15 by the owner Core Trim Pack (27 unsent drafts since May 26, 0 clicks).
 * Manual scheduled sends (newsletter-sender processScheduledSends) stay active.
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

const cron = require('../utils/scheduled-cron');
const { isEnabled } = require('../config/feature-gates');
const { initScheduledJobs } = require('../services/scheduler');

beforeEach(() => {
  jest.clearAllMocks();
  isEnabled.mockImplementation((name) => name === 'cronJobs');
  initScheduledJobs();
});

test('weekly newsletter autopilot and catch-up crons are retired and no longer registered', () => {
  const autopilotMatches = cron.schedule.mock.calls.filter(([, task]) => /newsletter-autopilot|autoDraftFlagship/.test(String(task)));
  expect(autopilotMatches).toEqual([]);
  const expressions = cron.schedule.mock.calls.map(([expression]) => expression);
  expect(expressions).not.toContain('15 7 * * 3');
  expect(expressions).not.toContain('0 14 * * 3');
  expect(expressions).not.toContain('30 4 * * 4');
});

test('manual newsletter scheduled-send tick stays registered', () => {
  const senderMatches = cron.schedule.mock.calls.filter(([expression, task]) => expression === '* * * * *' && String(task).includes('processScheduledSends'));
  expect(senderMatches).toHaveLength(1);
});
