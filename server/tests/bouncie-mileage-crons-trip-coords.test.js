// The daily 1:00 AM Bouncie cron fills trip coordinates after Bouncie sync,
// runs locked auto-job-match tagging, and then computes daily summaries.
const mockOrder = [];
const mockHandlers = {};

jest.mock('../utils/scheduled-cron', () => ({
  schedule: jest.fn((expr, fn) => { mockHandlers[expr] = fn; }),
}));
jest.mock('../utils/cron-lock', () => ({
  // Matches real cron-lock.js: returns fn()'s result directly on success.
  runExclusive: jest.fn(async (_name, fn) => fn()),
  runWithHealth: jest.fn(async (_name, fn) => fn()),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../models/db', () => {
  const chain = {
    where: () => chain, whereNotNull: () => chain, distinct: () => chain,
    pluck: async () => { mockOrder.push('vehicles'); return ['equip-1']; },
  };
  return jest.fn(() => chain);
});
jest.mock('../services/bouncie-mileage', () => ({
  computeDailySummary: jest.fn(async () => { mockOrder.push('summary'); }),
  tagJobReturnTrips: jest.fn(async () => ({ tagged: 0 })),
  tagAllBusinessTrips: jest.fn(async () => { mockOrder.push('allBusiness'); return { tagged: 0 }; }),
  autoMatchUnclassifiedTrips: jest.fn(async () => {
    mockOrder.push('autoMatch');
    return { scanned: 2, matched: 1, autoTagged: 1, ratePending: 0, promoted: 0 };
  }),
}));
jest.mock('../services/bouncie', () => ({ syncMileage: jest.fn(async () => { mockOrder.push('sync'); return { tripsImported: 0 }; }) }));
jest.mock('../services/vehicle-mileage', () => ({ fillTripGallons: jest.fn(async () => { mockOrder.push('gallons'); return 1; }) }));
jest.mock('../services/mileage-trip-coords', () => ({
  fillRecentTripCoordinates: jest.fn(async () => { mockOrder.push('fill'); return {}; }),
}));

const { initBouncieMileageCrons } = require('../services/bouncie-mileage-crons');
const mileageService = require('../services/bouncie-mileage');
const coords = require('../services/mileage-trip-coords');
const logger = require('../services/logger');
const { runExclusive, runWithHealth } = require('../utils/cron-lock');

beforeEach(() => { mockOrder.length = 0; jest.clearAllMocks(); });

test('daily cron runs sync, coordinate fill, locked auto-match, then daily summary and logs real counts', async () => {
  initBouncieMileageCrons();
  await mockHandlers['0 1 * * *']();
  expect(mockOrder).toEqual(['sync', 'fill', 'gallons', 'autoMatch', 'allBusiness', 'vehicles', 'summary']);
  expect(coords.fillRecentTripCoordinates).toHaveBeenCalledTimes(1);
  expect(runExclusive).toHaveBeenCalledWith('bouncie-mileage-auto-match', expect.any(Function));
  expect(mileageService.autoMatchUnclassifiedTrips).toHaveBeenCalledWith({ sinceDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
  expect(mileageService.computeDailySummary).toHaveBeenCalledWith('equip-1', expect.any(String));
  expect(logger.info).toHaveBeenCalledWith('[bouncie-crons] Daily auto-match: 1 tagged, 0 rate-pending, 0 promoted (2 scanned)');
});

test('a fill that reports an error (it never throws) still lets auto-match and summary run', async () => {
  coords.fillRecentTripCoordinates.mockImplementationOnce(async () => { mockOrder.push('fill'); return { skipped: 'error' }; });
  initBouncieMileageCrons();
  await mockHandlers['0 1 * * *']();
  expect(mockOrder).toEqual(['sync', 'fill', 'gallons', 'autoMatch', 'allBusiness', 'vehicles', 'summary']);
});

test('weekly cron runs locked auto-match over the past 7 days', async () => {
  initBouncieMileageCrons();
  await mockHandlers['0 3 * * 0']();
  expect(runExclusive).toHaveBeenCalledWith('bouncie-mileage-auto-match', expect.any(Function));
  expect(mileageService.autoMatchUnclassifiedTrips).toHaveBeenCalledWith({ sinceDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
});

test('a failed Bouncie sync still summarizes the trips on file, then fails the job', async () => {
  require('../services/bouncie').syncMileage.mockRejectedValueOnce(new Error('boom'));
  initBouncieMileageCrons();
  await mockHandlers['0 1 * * *']();
  expect(mockOrder).toEqual(['fill', 'gallons', 'autoMatch', 'allBusiness', 'vehicles', 'summary']);
  expect(runWithHealth).toHaveBeenCalledWith('bouncie-mileage-daily-sync', expect.any(Function));
  await expect(runWithHealth.mock.results[0].value).rejects.toThrow('Bouncie sync failed');
  expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining('Daily sync complete'));
});
