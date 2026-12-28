// checkUnscheduledAskGates: an active cadence and a queued or in-flight ask
// refuse; earlier delivered asks never do (owner 2026-12-26). The staffComposer
// option (Quick Links "send anytime") also skips the active-cadence block.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../utils/cron-lock', () => ({
  runExclusive: jest.fn(async (_key, fn) => fn()),
  wasLockSkipped: r => !!(r && r.skipped === true),
}));
const ReviewService = require('../services/review-request');

describe('checkUnscheduledAskGates', () => {
  let cadence;
  let pending;
  beforeEach(() => {
    cadence = false;
    pending = null;
    jest.spyOn(ReviewService, '_activeCadenceFor').mockImplementation(async () => cadence);
    jest.spyOn(ReviewService, '_pendingOneOffAsk').mockImplementation(async () => pending);
  });
  afterEach(() => jest.restoreAllMocks());

  test('default: only an active cadence refuses', async () => {
    cadence = true;
    expect(await ReviewService.checkUnscheduledAskGates('c1')).toEqual({ allowed: false, outcome: 'in_cadence' });
    cadence = false;
    expect(await ReviewService.checkUnscheduledAskGates('c1')).toEqual({ allowed: true });
  });

  test('staffComposer: an active cadence no longer refuses', async () => {
    cadence = true;
    expect(await ReviewService.checkUnscheduledAskGates('c1', { staffComposer: true })).toEqual({ allowed: true });
    expect(ReviewService._activeCadenceFor).not.toHaveBeenCalled();
  });

  test.each([[{}], [{ staffComposer: true }]])('a queued or in-flight one-off ask still refuses (%j)', async (opts) => {
    pending = { outcome: 'in_flight' };
    expect(await ReviewService.checkUnscheduledAskGates('c1', opts)).toEqual({ allowed: false, outcome: 'in_flight' });
    pending = { outcome: 'already_queued', queuedId: 'q1' };
    expect(await ReviewService.checkUnscheduledAskGates('c1', opts)).toMatchObject({ allowed: false, outcome: 'already_queued' });
  });
});
