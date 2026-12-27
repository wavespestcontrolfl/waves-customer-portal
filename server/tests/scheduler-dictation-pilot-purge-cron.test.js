/**
 * Dictation pilot deletion: clips outlive the capture gate, so the purge must run with that gate and
 * GATE_CRON_JOBS both off. Mock baseline shared by the scheduler cron tests.
 */
process.env.GATE_CRON_JOBS = 'false';
delete process.env.GATE_DICTATION_PILOT_CAPTURE;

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
jest.mock('../services/consultation-outcomes', () => ({ reconcileOpenConsultationOutcomes: jest.fn() }));
jest.mock('../services/dictation-pilot-storage', () => ({ deleteExpiredPilotClips: jest.fn(async () => ({ deleted: 2 })) }));
jest.mock('../services/diagnose-reads', () => ({ purgeOldReads: jest.fn(async () => 0) }));

const cron = require('../utils/scheduled-cron');
const { runExclusive } = require('../utils/cron-lock');
const { reconcileOpenConsultationOutcomes } = require('../services/consultation-outcomes');
const { deleteExpiredPilotClips } = require('../services/dictation-pilot-storage');
const { purgeOldReads } = require('../services/diagnose-reads');
const logger = require('../services/logger');
const { initScheduledJobs } = require('../services/scheduler');

function hourlyTick() {
  initScheduledJobs();
  const jobs = cron.schedule.mock.calls.filter(([expression]) => expression === '27 * * * *');
  expect(jobs).toHaveLength(1);
  return jobs[0][1]();
}

beforeEach(() => jest.clearAllMocks());

test('every hour, with the pilot gate and cron jobs off, the pilot purge runs even when the job before it fails', async () => {
  reconcileOpenConsultationOutcomes.mockRejectedValueOnce(new Error('reconcile down'));
  await hourlyTick();
  expect(runExclusive).toHaveBeenCalledWith('dictation-pilot-purge', expect.any(Function));
  expect(deleteExpiredPilotClips).toHaveBeenCalledTimes(1);
  expect(purgeOldReads).toHaveBeenCalledTimes(1); // the year-old Diagnose photos, in the same tick
});

test('a refused delete is logged and never thrown out of the tick', async () => {
  deleteExpiredPilotClips.mockRejectedValueOnce(new Error('Failed to delete'));
  await expect(hourlyTick()).resolves.toBeUndefined();
  expect(logger.error).toHaveBeenCalledWith('[dictation-pilot-purge] tick failed: Failed to delete');
});
