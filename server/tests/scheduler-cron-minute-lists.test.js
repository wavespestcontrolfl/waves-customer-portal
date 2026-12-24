// node-cron 3 reads a stepped range such as '4-59/10' as "values in the range
// divisible by the step" (10,20,30,40,50), not "start at 4, every 10". Five
// offset sweeps were written that way and all fired on :05/:10/... instead of
// their offset minutes. They are explicit minute lists now; this suite checks
// each one against node-cron's own matcher and keeps the stepped form out.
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
jest.mock('../utils/cron-lock', () => ({ runExclusive: jest.fn(async (_key, task) => task()), settleDeadRunningJobs: jest.fn(async () => []) }));
jest.mock('../services/auto-dispatch', () => ({ runAutoDispatch: jest.fn() }));
jest.mock('../services/auto-dispatch/audit', () => ({ flagUnplacedVisits: jest.fn() }));
jest.mock('../services/time-tracking-crons', () => ({ initTimeTrackingCrons: jest.fn() }));
jest.mock('../services/equipment-crons', () => ({ initEquipmentCrons: jest.fn() }));
jest.mock('../services/bouncie-mileage-crons', () => ({ initBouncieMileageCrons: jest.fn() }));
jest.mock('../services/analytics/ga4-crons', () => ({ initGA4Crons: jest.fn() }));

const TimeMatcher = require('node-cron/src/time-matcher');
const cron = require('../utils/scheduled-cron');
const { isEnabled } = require('../config/feature-gates');
const { initScheduledJobs } = require('../services/scheduler');

function firingMinutes(expression) {
  const matcher = new TimeMatcher(expression);
  const minutes = [];
  for (let minute = 0; minute < 60; minute += 1) {
    if (matcher.match(new Date(2026, 0, 6, 10, minute, 0))) minutes.push(minute);
  }
  return minutes;
}

function registrationFor(marker) {
  const matches = cron.schedule.mock.calls.filter(([, callback]) => callback.toString().includes(marker));
  expect(matches).toHaveLength(1);
  return matches[0];
}

const offsets = (start, step) => Array.from({ length: Math.ceil((60 - start) / step) }, (_, i) => start + i * step);

beforeEach(() => {
  jest.clearAllMocks();
  isEnabled.mockImplementation((name) => name === 'cronJobs');
  initScheduledJobs();
});

test.each([
  ['assessment-estimate-closeout', offsets(4, 10)],
  ['processGratitudeAutoSendCandidates', offsets(1, 5)],
  ['sms-unanswered-reply', offsets(3, 5)],
  ['portal-messages-day-ai', offsets(4, 5)],
  ['resumePendingVisitCompletions', offsets(2, 5)],
])('the %s sweep fires on exactly its offset minutes', (marker, minutes) => {
  const [expression] = registrationFor(marker);
  expect(firingMinutes(expression)).toEqual(minutes);
});

test('no registered schedule uses a stepped range node-cron 3 misreads', () => {
  const misread = cron.schedule.mock.calls.map(([expression]) => expression).filter((expression) =>
    expression.split(/\s+/).some((field) => field.split(',').some((part) => {
      const ranged = /^(\d+)-(\d+)\/(\d+)$/.exec(part);
      if (ranged) return Number(ranged[1]) % Number(ranged[3]) !== 0;
      return /^\d+\/\d+$/.test(part);
    })));
  expect(misread).toEqual([]);
});

test('the property alerts sweep no longer shares 10:05 with the pre-visit balance reminder', () => {
  expect(registrationFor('PrevisitBalanceReminder')[0]).toBe('5 10 * * *');
  expect(registrationFor('runPropertyAlertsSweep')[0]).toBe('6 10 * * *');
  const dailyAt1006 = cron.schedule.mock.calls.filter(([expression]) => expression === '6 10 * * *');
  expect(dailyAt1006).toHaveLength(1);
});

test('the 5 AM event normalizer is retired and no longer registered', () => {
  const matches = cron.schedule.mock.calls.filter(([, callback]) => callback.toString().includes('normalizeBatch'));
  expect(matches).toEqual([]);
});

test('the Sunday blog content audit is retired with the Blog Audit tab and no longer registered', () => {
  const matches = cron.schedule.mock.calls.filter(([, callback]) => /blog-auditor|ai_audits/.test(callback.toString()));
  expect(matches).toEqual([]);
});

test('paid DataForSEO rank, AI Overview, and link-indexer sweeps run weekly on DST-safe Sunday morning slots alongside daily free GSC/GBP syncs', () => {
  const rankExpr = registrationFor('RankTracker.trackRanks')[0];
  const aioExpr = registrationFor('AIOverviewTracker.trackDaily')[0];
  const indexerExpr = registrationFor('link-prospect-indexer')[0];

  expect(rankExpr).toBe('5 5 * * 0');
  expect(aioExpr).toBe('35 5 * * 0');
  expect(indexerExpr).toBe('25 5 * * 0');
  expect(registrationFor('SearchConsole.syncAllDomains')[0]).toBe('0 6 * * *');
  expect(registrationFor('GoogleBusiness.syncPerformanceDaily')[0]).toBe('30 6 * * *');

  // Verify every weekly Sunday slot fires cleanly outside DST missing/repeated hours
  // (2027-03-14 spring-forward skips 2:00-2:59 AM ET; 2026-11-01 fall-back repeats 1:00-1:59 AM ET).
  const dstSundays = [
    new Date('2027-03-14T09:05:00Z'), // 5:05 AM EDT (spring-forward Sunday)
    new Date('2026-11-01T10:05:00Z'), // 5:05 AM EST (fall-back Sunday)
  ];
  for (const [expr, minuteOffset] of [[rankExpr, 0], [indexerExpr, 20], [aioExpr, 30]]) {
    const matcher = new TimeMatcher(expr, 'America/New_York');
    for (const base of dstSundays) {
      expect(matcher.match(new Date(base.getTime() + minuteOffset * 60000))).toBe(true);
    }
  }
});
