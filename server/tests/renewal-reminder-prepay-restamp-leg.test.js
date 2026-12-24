jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
// The prepaid-year-end bell has its own suite; this one is about the other legs.
jest.mock('../services/prepay-year-end-bell', () => ({ runPrepayYearEndBell: jest.fn(async () => ({ raised: 0, closed: 0 })) }));
jest.mock('../services/termite-bond-ask', () => ({ runTermiteBondBell: jest.fn(async () => ({ raised: 0, closed: 0 })) }));
jest.mock('../utils/cron-lock', () => ({ runExclusive: jest.fn(async (name, fn) => fn()) }));
jest.mock('../services/annual-prepay-renewals', () => ({
  activatePaidPendingTerms: jest.fn(async () => {}),
  restampUnstampedActiveTerms: jest.fn(async () => ({})),
  reconcileCoveredTermsSweep: jest.fn(async () => ({})),
}));

const logger = require('../services/logger');
const { runExclusive } = require('../utils/cron-lock');
const prepay = require('../services/annual-prepay-renewals');
const renewalReminder = require('../services/workflows/renewal-reminder');

describe('daily workflow: annual-prepay restamp leg', () => {
  beforeEach(() => jest.clearAllMocks());

  test('runs under the SAME lease as the hourly tick, and before the covered-term sweep', async () => {
    await renewalReminder.checkAndSend();

    expect(runExclusive).toHaveBeenCalledWith('annual-prepay-restamp-sweep', expect.any(Function));
    expect(prepay.restampUnstampedActiveTerms).toHaveBeenCalledTimes(1);
    expect(prepay.restampUnstampedActiveTerms.mock.invocationCallOrder[0])
      .toBeLessThan(prepay.reconcileCoveredTermsSweep.mock.invocationCallOrder[0]);
  });

  test('a failing leg is logged and never silences the covered-term sweep, then fails the run', async () => {
    prepay.restampUnstampedActiveTerms.mockRejectedValueOnce(new Error('boom'));

    await expect(renewalReminder.checkAndSend()).rejects.toThrow('renewal-reminders: 1 step(s) failed (prepay restamp)');

    expect(logger.error).toHaveBeenCalledWith(expect.stringMatching(/restamp sweep failed: boom/));
    expect(prepay.reconcileCoveredTermsSweep).toHaveBeenCalledTimes(1);
  });
});

// runExclusive records a job failure only when the body throws, so every step
// that logs its own failure is named, the later steps still run, and the run
// throws once at the end.
describe('daily workflow: a failed step fails the run after every step ran', () => {
  const { runPrepayYearEndBell } = require('../services/prepay-year-end-bell');

  beforeEach(() => {
    jest.clearAllMocks();
    prepay.restampUnstampedActiveTerms.mockResolvedValue({});
    prepay.reconcileCoveredTermsSweep.mockResolvedValue({});
  });

  test('every failing step is named after the last step ran', async () => {
    prepay.activatePaidPendingTerms.mockRejectedValueOnce(new Error('boom'));
    prepay.reconcileCoveredTermsSweep.mockRejectedValue(new Error('boom'));
    runPrepayYearEndBell.mockRejectedValueOnce(new Error('boom'));

    await expect(renewalReminder.checkAndSend()).rejects.toThrow(
      'renewal-reminders: 3 step(s) failed (prepay activation, prepay covered-term sweep, prepay year end bell)',
    );
    expect(prepay.restampUnstampedActiveTerms).toHaveBeenCalledTimes(1);
  });

  test('a pass the prepay service logged and skipped (failedPasses) fails the run', async () => {
    prepay.reconcileCoveredTermsSweep.mockResolvedValue({ terms: 0, failedPasses: ['covered-term query'] });
    prepay.restampUnstampedActiveTerms.mockResolvedValue({ failedPasses: ['restamp query'] });

    await expect(renewalReminder.checkAndSend()).rejects.toThrow(
      'renewal-reminders: 2 step(s) failed (prepay restamp, prepay covered-term sweep)',
    );
  });
});
