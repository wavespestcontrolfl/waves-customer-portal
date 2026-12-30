// A GA4 sync reports its failure in its result instead of throwing. The cron turns that into a failed job.
jest.mock('../utils/scheduled-cron', () => ({ schedule: jest.fn() }));
jest.mock('../utils/cron-lock', () => ({ runWithHealth: jest.fn(async (_name, fn) => fn()) }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/analytics/google-analytics', () => ({ syncDailyData: jest.fn() }));

const cron = require('../utils/scheduled-cron');
const { runWithHealth } = require('../utils/cron-lock');
const GA4 = require('../services/analytics/google-analytics');
const { initGA4Crons } = require('../services/analytics/ga4-crons');

async function runTick(result) {
  GA4.syncDailyData.mockResolvedValueOnce(result);
  initGA4Crons();
  await cron.schedule.mock.calls[0][1]();
  return runWithHealth.mock.results[0].value;
}

beforeEach(() => jest.clearAllMocks());

test('a sync that returns an error fails the job', async () => {
  await expect(runTick({ synced: false, error: 'quota' })).rejects.toThrow('quota');
});

test('GA4 not set up is not a failure', async () => {
  await expect(runTick({ synced: false })).resolves.toEqual({ synced: false });
});
