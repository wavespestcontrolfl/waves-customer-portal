/**
 * Dictation pilot deletion: clips outlive the capture gate, so the purge must run with that gate off (like
 * every retention job it still needs GATE_CRON_JOBS). Mock baseline shared by the scheduler cron tests.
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

jest.mock('../config', () => ({ ...jest.requireActual('../config'), s3: { bucket: 'private-test' } }));
jest.mock('../services/booking-funnel-canary', () => ({ runBookingFunnelCanary: jest.fn() }));
jest.mock('../services/dictation-pilot-storage', () => ({ deleteExpiredPilotClips: jest.fn(async () => ({ deleted: 2 })) }));

const cron = require('../utils/scheduled-cron');
const { runExclusive } = require('../utils/cron-lock');
const { isEnabled } = require('../config/feature-gates');
const { runBookingFunnelCanary } = require('../services/booking-funnel-canary');
const { deleteExpiredPilotClips } = require('../services/dictation-pilot-storage');
const logger = require('../services/logger');
const { initScheduledJobs } = require('../services/scheduler');

function sixHourTick() {
  isEnabled.mockImplementation((name) => name === 'cronJobs');
  initScheduledJobs();
  const jobs = cron.schedule.mock.calls.filter(([expression, task]) => expression === '37 */6 * * *' && String(task).includes('runDictationPilotPurge'));
  expect(jobs).toHaveLength(1);
  return jobs[0][1]();
}

beforeEach(() => jest.clearAllMocks());

test('every 6 hours, with the pilot gate off, the pilot purge runs even when the job before it fails', async () => {
  runBookingFunnelCanary.mockRejectedValueOnce(new Error('canary down'));
  await sixHourTick();
  expect(runExclusive).toHaveBeenCalledWith('dictation-pilot-purge', expect.any(Function));
  expect(deleteExpiredPilotClips).toHaveBeenCalledTimes(1);
});

test('a refused delete is logged and never thrown out of the tick', async () => {
  deleteExpiredPilotClips.mockRejectedValueOnce(new Error('Failed to delete'));
  await expect(sixHourTick()).resolves.toBeUndefined();
  expect(logger.error).toHaveBeenCalledWith('[dictation-pilot-purge] tick failed: Failed to delete');
});
