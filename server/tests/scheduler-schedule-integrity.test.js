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
jest.mock('../config/feature-gates', () => ({ isEnabled: jest.fn(), gateEnvValue: jest.fn(() => false), logGateStatus: jest.fn() }));
jest.mock('../utils/cron-lock', () => ({ runWithHealth: jest.fn(async (_key, task) => task()), runExclusive: jest.fn(async (_key, task) => task()), settleDeadRunningJobs: jest.fn(async () => []) }));
jest.mock('../services/auto-dispatch', () => ({ runAutoDispatch: jest.fn() }));
jest.mock('../services/auto-dispatch/audit', () => ({ flagUnplacedVisits: jest.fn() }));
jest.mock('../services/time-tracking-crons', () => ({ initTimeTrackingCrons: jest.fn() }));
jest.mock('../services/equipment-crons', () => ({ initEquipmentCrons: jest.fn() }));
jest.mock('../services/bouncie-mileage-crons', () => ({ initBouncieMileageCrons: jest.fn() }));
jest.mock('../services/analytics/ga4-crons', () => ({ initGA4Crons: jest.fn() }));

jest.mock('../services/schedule-integrity-watchdog', () => ({ runScheduleIntegrityWatchdog: jest.fn() }));
jest.mock('../services/sms-auto-send', () => ({
  processGratitudeAutoSendCandidates: jest.fn().mockResolvedValue({ sent: 0 }),
  reconcileAutoSendClaims: jest.fn().mockResolvedValue({ failed: 0 }),
}));
jest.mock('../services/sms-suggest-mode', () => ({
  recoverSuggestionHoldingStates: jest.fn().mockResolvedValue({ recovered: 0 }),
}));

const cron = require('../utils/scheduled-cron');
const { isEnabled } = require('../config/feature-gates');
const { runScheduleIntegrityWatchdog } = require('../services/schedule-integrity-watchdog');
const logger = require('../services/logger');
const { initScheduledJobs } = require('../services/scheduler');

beforeEach(() => {
  jest.clearAllMocks();
  isEnabled.mockImplementation((name) => name === 'cronJobs');
});

test.each([
  [{ acceptedScheduleCheckFailed: true }, 'ACCEPTED-SCHEDULE-CHECK-FAILED'],
  [{ acceptedScheduleGaps: 1 }, 'acceptedScheduleGaps=1'],
  [{ prepayCoverageGaps: 1 }, 'prepayCoverageGaps=1'],
])('the existing daily tick surfaces integrity-check status %j', async (result, message) => {
  runScheduleIntegrityWatchdog.mockResolvedValue({ skipped: false, unpricedSeries: 0,
    lawnEmailGaps: 0, lawnGapCheckFailed: false, acceptedScheduleGaps: 0,
    acceptedScheduleCheckFailed: false, prepayCoverageGaps: 0, alerted: 0, ...result });
  initScheduledJobs();
  // The earlier Google Ads upload shares 6:40; this watchdog is registered last.
  const registration = cron.schedule.mock.calls.filter(([expression]) => expression === '40 6 * * *').at(-1);
  expect(registration[2]).toEqual({ timezone: 'America/New_York' });
  await registration[1]();
  expect(runScheduleIntegrityWatchdog).toHaveBeenCalledTimes(1);
  expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(message));
});

test('gratitude runs on its own locked cron, not inside the scheduled-SMS sweep', async () => {
  const { processGratitudeAutoSendCandidates } = require('../services/sms-auto-send');
  initScheduledJobs();
  const scheduledSms = cron.schedule.mock.calls.filter(([expression, callback]) =>
    expression === '*/5 * * * *' && callback.toString().includes('recoverStaleScheduledSmsClaims'));
  expect(scheduledSms).toHaveLength(1);
  expect(scheduledSms[0][1].toString()).not.toContain('processGratitudeAutoSendCandidates');

  const registration = cron.schedule.mock.calls.find(([, callback]) =>
    callback.toString().includes('processGratitudeAutoSendCandidates'));
  expect(registration[0]).toBe('1,6,11,16,21,26,31,36,41,46,51,56 * * * *');
  expect(registration[2]).toEqual({ timezone: 'America/New_York' });

  isEnabled.mockImplementation(() => false);
  await registration[1]();
  expect(processGratitudeAutoSendCandidates).not.toHaveBeenCalled();

  // No cron lease (it would pin a pool connection under every send); an
  // in-process guard skips only an overlapping tick.
  const { runExclusive } = require('../utils/cron-lock');
  isEnabled.mockImplementation(name => name === 'smsGratitudeReplies');
  let finish;
  processGratitudeAutoSendCandidates.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const first = registration[1]();
  await registration[1]();
  expect(processGratitudeAutoSendCandidates).toHaveBeenCalledTimes(1);
  finish({ sent: 0 });
  await first;
  await registration[1]();
  expect(processGratitudeAutoSendCandidates).toHaveBeenCalledTimes(2);
  expect(runExclusive).not.toHaveBeenCalledWith('sms-gratitude-replies', expect.anything());
});

test('Sunday 7AM Tax Advisor cron calls generateWeeklyReport on the exported singleton under runExclusive', async () => {
  const { runExclusive } = require('../utils/cron-lock');
  const TaxAdvisor = require('../services/tax-advisor');
  const spy = jest.spyOn(TaxAdvisor, 'generateWeeklyReport').mockResolvedValue({});
  try {
    initScheduledJobs();
    const registration = cron.schedule.mock.calls.find(([expression, callback]) =>
      expression === '0 7 * * 0' && callback.toString().includes('tax-advisor'));
    expect(registration).toBeDefined();
    expect(registration[2]).toEqual({ timezone: 'America/New_York' });

    await registration[1]();
    expect(runExclusive).toHaveBeenCalledWith('tax-advisor-weekly', expect.any(Function));
    expect(spy).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledWith('Tax Advisor weekly report generated');
    expect(logger.error).not.toHaveBeenCalled();

    spy.mockClear();
    logger.info.mockClear();
    runExclusive.mockResolvedValueOnce({ ran: false, skipped: true });
    await registration[1]();
    expect(spy).not.toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalledWith('Tax Advisor weekly report generated');
    expect(logger.error).not.toHaveBeenCalled();

    // Scheduled Sunday run stays deterministic ($0, useAi: false) and reports
    // partial/failed status honestly instead of logging false success.
    spy.mockClear();
    logger.info.mockClear();
    logger.warn.mockClear();
    logger.error.mockClear();
    spy.mockResolvedValueOnce({ status: 'partial', stored: true, gaps: ['filing deadlines'] });
    await registration[1]();
    expect(spy).toHaveBeenCalledWith({ useAi: false });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('filing deadlines'));
    expect(logger.info).not.toHaveBeenCalledWith('Tax Advisor weekly report generated');

    spy.mockClear();
    logger.info.mockClear();
    logger.error.mockClear();
    spy.mockResolvedValueOnce({ status: 'failed', stored: false, storage_error: 'insert failed' });
    await registration[1]();
    expect(spy).toHaveBeenCalledWith({ useAi: false });
    await expect(runExclusive.mock.results.at(-1).value).rejects.toThrow('report storage failed');
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('report storage failed'));
    expect(logger.info).not.toHaveBeenCalledWith('Tax Advisor weekly report generated');
  } finally {
    spy.mockRestore();
  }
});
