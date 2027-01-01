const mockSync = jest.fn();
const mockLastRead = jest.fn();
let mockLive = true;
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../utils/cron-lock', () => ({ runExclusive: (_name, fn) => fn() }));
jest.mock('../utils/railway-deployment', () => ({ isDeployedProduction: () => mockLive }));
jest.mock('../services/prospects/association-sync', () => ({ syncAssociations: (...args) => mockSync(...args) }));
jest.mock('../services/prospects/association-list', () => ({ lastRead: (...args) => mockLastRead(...args) }));

const logger = require('../services/logger');
const { catchUp } = require('../services/prospects/association-job');

const NOW = Date.parse('2027-01-20T12:00:00Z');
const daysAgo = (n) => new Date(NOW - n * 24 * 60 * 60 * 1000);
beforeEach(() => { mockLive = true; mockSync.mockReset().mockResolvedValue({ rows: 1 }); mockLastRead.mockReset(); logger.error.mockReset(); });

it.each([
  ['there was never a good read', null, 1],
  ['the last good read is 9 days old', daysAgo(9), 1],
  ['the last good read is a week old', daysAgo(7), 0],
])('at a start, when %s, reads or waits', async (_why, last, times) => {
  mockLastRead.mockResolvedValue(last);
  await catchUp({ now: NOW });
  expect(mockSync).toHaveBeenCalledTimes(times);
});

it('reads nothing outside the live portal', async () => {
  mockLive = false;
  await catchUp({ now: NOW });
  expect(mockLastRead).not.toHaveBeenCalled();
  expect(mockSync).not.toHaveBeenCalled();
});

it('never throws into the start of the server', async () => {
  mockLastRead.mockRejectedValue(new Error('no database'));
  await expect(catchUp({ now: NOW })).resolves.toBeUndefined();
  mockLastRead.mockResolvedValue(null);
  mockSync.mockRejectedValue(new Error('county HTTP 500'));
  await expect(catchUp({ now: NOW })).resolves.toBeUndefined();
  expect(logger.error).toHaveBeenCalledTimes(2);
});

it('is a job the health check knows, under the name the list reads', () => {
  const { isRegisteredCronJob } = jest.requireActual('../utils/registered-cron-jobs');
  const list = require('fs').readFileSync(require.resolve('../services/prospects/association-list'), 'utf8');
  const name = list.match(/const SYNC_JOB = '([\w-]+)'/)[1];
  expect(isRegisteredCronJob(name)).toBe(true);
});
