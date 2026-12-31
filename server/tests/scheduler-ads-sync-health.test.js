/**
 * The daily Google (6:00) and Meta (6:15) ad-sync crons must report failures
 * to job_health. Google was not under runExclusive at all (no job_health row)
 * and every sync swallowed API errors into [] — so a dead sync read as success.
 * Same mocking shape as email-division-area-intel-cron.test.js.
 */
jest.mock('../utils/scheduled-cron', () => ({ schedule: jest.fn(), scheduleTimeout: jest.fn(), scheduleInterval: jest.fn() }));
jest.mock('../models/db', () => {
  const db = jest.fn(() => ({ where() { return this; }, del: jest.fn().mockResolvedValue(0) }));
  db.raw = jest.fn().mockResolvedValue({ rows: [] });
  db.fn = { now: jest.fn() };
  return db;
});
jest.mock('../services/twilio', () => ({}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../config/feature-gates', () => ({
  isEnabled: jest.fn((name) => name === 'cronJobs'), gateEnvValue: jest.fn(() => false), logGateStatus: jest.fn(),
  adsNegativesLive: jest.fn(() => false),
  adPaidClicksLive: jest.fn(() => false),
  lsaLeadFeedbackEnabled: jest.fn(() => false),
  lsaGapFillMode: jest.fn(() => 'off'),
}));
jest.mock('../services/ads/lsa-gap-fill', () => ({ runLsaGapFill: jest.fn().mockResolvedValue({}) }));
jest.mock('../services/ads/campaign-link', () => ({ linkCampaigns: jest.fn().mockResolvedValue({ checked: 0, linked: { gclid_click_view: 0 }, unlinked: 0 }) }));
jest.mock('../services/ads/negative-keyword-actions', () => ({ syncOwnerWords: jest.fn().mockResolvedValue({ pushed: 0, failed: 0, removed: 0, googleFailed: 0 }) }));
// Pass-through lock that (like the real runExclusive) records a failed body
// by name and rethrows it.
const mockJobOutcomes = {};
jest.mock('../utils/cron-lock', () => ({
  runExclusive: jest.fn(async (name, task) => {
    try {
      const out = await task();
      mockJobOutcomes[name] = 'success';
      return out;
    } catch (err) {
      mockJobOutcomes[name] = `failed: ${err.message}`;
      throw err;
    }
  }),
  settleDeadRunningJobs: jest.fn(async () => []),
  recordMissedTick: jest.fn(),
}));
jest.mock('../services/ads/google-ads', () => ({
  isConfigured: jest.fn(() => true),
  syncCampaigns: jest.fn(),
  syncDailyPerformance: jest.fn(),
  syncSearchTerms: jest.fn(),
}));
jest.mock('../services/ads/meta-ads', () => ({
  isConfigured: jest.fn(() => true),
  syncCampaigns: jest.fn(),
  syncDailyPerformance: jest.fn(),
}));
jest.mock('../services/ads/google-lsa', () => ({
  isConfigured: jest.fn(() => true),
  runDailySync: jest.fn(),
  getCustomer: jest.fn(() => ({})),
  _private: { customerId: jest.fn(() => '7636809139') },
}));
jest.mock('../services/ads/google-lsa-leads', () => ({ runLeadSync: jest.fn() }));
jest.mock('../services/ads/google-lsa-feedback', () => ({
  runLeadFeedback: jest.fn().mockResolvedValue({ mode: 'shadow', evaluated: 0, decided: 0, sent: 0, skipped: 0, failed: 0 }),
}));
jest.mock('../services/ads/paid-page-health', () => ({
  runPaidPageHealth: jest.fn().mockResolvedValue({ total: 8, activeFailed: 0, pausedFailed: 0 }),
}));
jest.mock('../services/ads/ad-match-health', () => ({
  runAdMatchHealth: jest.fn().mockResolvedValue({ issueCount: 0 }),
}));

const cron = require('../utils/scheduled-cron');
const logger = require('../services/logger');
const { runExclusive } = require('../utils/cron-lock');
const googleAds = require('../services/ads/google-ads');
const gates = require('../config/feature-gates');
const negativeActions = require('../services/ads/negative-keyword-actions');
const metaAds = require('../services/ads/meta-ads');
const googleLsa = require('../services/ads/google-lsa');
const googleLsaLeads = require('../services/ads/google-lsa-leads');
const googleLsaFeedback = require('../services/ads/google-lsa-feedback');
const paidPageHealth = require('../services/ads/paid-page-health');
const adMatchHealth = require('../services/ads/ad-match-health');
const { initScheduledJobs } = require('../services/scheduler');

function tick(expr, marker) {
  initScheduledJobs();
  const regs = cron.schedule.mock.calls.filter(([e, cb]) => e === expr && cb.toString().includes(marker));
  expect(regs).toHaveLength(1);
  return regs[0][1];
}

beforeEach(() => {
  jest.clearAllMocks();
  for (const k of Object.keys(mockJobOutcomes)) delete mockJobOutcomes[k];
  googleAds.isConfigured.mockReturnValue(true);
  metaAds.isConfigured.mockReturnValue(true);
  googleLsa.isConfigured.mockReturnValue(true);
  googleLsa.runDailySync.mockResolvedValue({ configured: true, synced: {} });
  googleLsa.getCustomer.mockReturnValue({});
  googleLsa._private.customerId.mockReturnValue('7636809139');
  googleLsaLeads.runLeadSync.mockResolvedValue({ configured: true, leads: 0 });
  googleLsaFeedback.runLeadFeedback.mockResolvedValue({ mode: 'shadow', evaluated: 0, decided: 0, sent: 0, skipped: 0, failed: 0 });
  gates.lsaLeadFeedbackEnabled.mockReturnValue(false);
  for (const fn of [googleAds.syncCampaigns, googleAds.syncDailyPerformance, googleAds.syncSearchTerms,
    metaAds.syncCampaigns, metaAds.syncDailyPerformance]) fn.mockResolvedValue([]);
});

describe('Google Ads 6:00 cron', () => {
  const googleTick = () => tick('0 6 * * *', 'google-ads');

  test('runs under runExclusive("google-ads-sync") with throwOnError on every step', async () => {
    await googleTick()();
    expect(runExclusive).toHaveBeenCalledWith('google-ads-sync', expect.any(Function));
    expect(mockJobOutcomes['google-ads-sync']).toBe('success');
    expect(googleAds.syncCampaigns).toHaveBeenCalledWith({ throwOnError: true });
    expect(googleAds.syncDailyPerformance).toHaveBeenCalledWith(7, { throwOnError: true });
    expect(googleAds.syncSearchTerms).toHaveBeenCalledWith(30, { throwOnError: true });
  });

  test('the owner\'s negative word list syncs as the fourth step only while GATE_ADS_NEGATIVES is on', async () => {
    const run = googleTick();
    await run();
    expect(negativeActions.syncOwnerWords).not.toHaveBeenCalled();
    gates.adsNegativesLive.mockReturnValue(true);
    await run();
    expect(negativeActions.syncOwnerWords).toHaveBeenCalledTimes(1);
    expect(mockJobOutcomes['google-ads-sync']).toBe('success');
    gates.adsNegativesLive.mockReturnValue(false);
  });

  test('a failed word-list sync fails the job after the other steps ran', async () => {
    gates.adsNegativesLive.mockReturnValue(true);
    negativeActions.syncOwnerWords.mockRejectedValueOnce(new Error('db down'));
    await googleTick()();
    expect(googleAds.syncSearchTerms).toHaveBeenCalled();
    expect(mockJobOutcomes['google-ads-sync']).toBe('failed: db down');
    gates.adsNegativesLive.mockReturnValue(false);
  });

  test('Google refusing a word fails the job, after the other steps ran', async () => {
    gates.adsNegativesLive.mockReturnValue(true);
    negativeActions.syncOwnerWords.mockResolvedValueOnce({ pushed: 1, failed: 2, removed: 0, googleFailed: 2 });
    await googleTick()();
    expect(googleAds.syncSearchTerms).toHaveBeenCalled();
    expect(mockJobOutcomes['google-ads-sync']).toBe('failed: negative keywords: Google did not take 2 change(s)');
    gates.adsNegativesLive.mockReturnValue(false);
  });

  test('a word held back because a search with it converted is not a failure', async () => {
    gates.adsNegativesLive.mockReturnValue(true);
    negativeActions.syncOwnerWords.mockResolvedValueOnce({ pushed: 0, failed: 2, removed: 0, googleFailed: 0 });
    await googleTick()();
    expect(mockJobOutcomes['google-ads-sync']).toBe('success');
    gates.adsNegativesLive.mockReturnValue(false);
  });

  test('a failed sync fails the job (job_health failed) but the remaining steps still run', async () => {
    googleAds.syncCampaigns.mockRejectedValue(new Error('invalid_grant'));
    await googleTick()(); // the tick itself logs and does not throw
    expect(mockJobOutcomes['google-ads-sync']).toBe('failed: invalid_grant');
    expect(googleAds.syncDailyPerformance).toHaveBeenCalled();
    expect(googleAds.syncSearchTerms).toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Google Ads sync failed: invalid_grant'));
  });

  test('not configured is a silent no-op: no lock, no job_health row', async () => {
    googleAds.isConfigured.mockReturnValue(false);
    await googleTick()();
    expect(runExclusive).not.toHaveBeenCalled();
    expect(googleAds.syncCampaigns).not.toHaveBeenCalled();
  });
});

describe('Meta Ads 6:15 cron', () => {
  const metaTick = () => tick('15 6 * * *', 'metaAds');

  test('passes throwOnError to both steps (each owns its own runExclusive row)', async () => {
    await metaTick()();
    expect(metaAds.syncCampaigns).toHaveBeenCalledWith({ throwOnError: true });
    expect(metaAds.syncDailyPerformance).toHaveBeenCalledWith(7, { throwOnError: true });
    expect(logger.error).not.toHaveBeenCalled();
  });

  test('a failed campaign sync is surfaced (not swallowed) and performance still runs', async () => {
    metaAds.syncCampaigns.mockRejectedValue(new Error('Meta API campaigns: Invalid token'));
    await metaTick()();
    expect(metaAds.syncDailyPerformance).toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Meta Ads sync failed: Meta API campaigns: Invalid token'));
  });

  test('not configured is a silent no-op', async () => {
    metaAds.isConfigured.mockReturnValue(false);
    await metaTick()();
    expect(metaAds.syncCampaigns).not.toHaveBeenCalled();
  });
});

describe('Local Services Ads 5:10 and 6:10 cron', () => {
  const lsaTick = () => tick('10 5,6 * * *', 'google-lsa');

  test('runs the sync under runExclusive("google-lsa-sync")', async () => {
    await lsaTick()();
    expect(runExclusive).toHaveBeenCalledWith('google-lsa-sync', expect.any(Function));
    expect(googleLsa.runDailySync).toHaveBeenCalledTimes(1);
    expect(mockJobOutcomes['google-lsa-sync']).toBe('success');
    expect(logger.error).not.toHaveBeenCalled();
  });

  describe('a failed run', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    test('tries once more five minutes later, and the job then reads success', async () => {
      googleLsa.runDailySync.mockRejectedValueOnce(new Error('read: The service is currently unavailable.'));
      const done = lsaTick()();
      await jest.advanceTimersByTimeAsync(4 * 60000);
      expect(googleLsa.runDailySync).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(60000);
      await done;
      expect(googleLsa.runDailySync).toHaveBeenCalledTimes(2);
      expect(mockJobOutcomes['google-lsa-sync']).toBe('success');
      expect(logger.error).not.toHaveBeenCalled();
    });

    test('that fails both times fails the job (job_health failed) and the tick does not throw', async () => {
      googleLsa.runDailySync.mockRejectedValue(new Error('invalid_grant'));
      const done = lsaTick()();
      await jest.advanceTimersByTimeAsync(5 * 60000);
      await done;
      expect(googleLsa.runDailySync).toHaveBeenCalledTimes(2);
      expect(mockJobOutcomes['google-lsa-sync']).toBe('failed: invalid_grant');
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Google Local Services sync failed: invalid_grant'));
    });
  });

  test('the Local Services agent runs after the sync only with its switch on, and its failure is told, not thrown', async () => {
    const { runLsaGapFill } = require('../services/ads/lsa-gap-fill');
    const run = lsaTick();
    await run();
    expect(runLsaGapFill).not.toHaveBeenCalled();
    gates.lsaGapFillMode.mockReturnValue('shadow');
    runLsaGapFill.mockRejectedValueOnce(new Error('no answer'));
    try { await run(); } finally { gates.lsaGapFillMode.mockReturnValue('off'); }
    expect([mockJobOutcomes['google-lsa-sync'], mockJobOutcomes['lsa-gap-fill']]).toEqual(['success', 'failed: no answer']);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('no answer'));
  });

  test('not configured is a silent no-op: no lock, no job_health row', async () => {
    googleLsa.isConfigured.mockReturnValue(false);
    await lsaTick()();
    expect(runExclusive).not.toHaveBeenCalled();
    expect(googleLsa.runDailySync).not.toHaveBeenCalled();
  });
});

describe('Local Services Ads lead match, hourly at :12', () => {
  const leadsTick = () => tick('12 * * * *', 'google-lsa-leads');

  test('runs the lead match under runExclusive("google-lsa-leads")', async () => {
    await leadsTick()();
    expect(runExclusive).toHaveBeenCalledWith('google-lsa-leads', expect.any(Function));
    expect(googleLsaLeads.runLeadSync).toHaveBeenCalledTimes(1);
    expect(mockJobOutcomes['google-lsa-leads']).toBe('success');
  });

  test('a failed run fails the job (job_health failed) and the tick does not throw', async () => {
    googleLsaLeads.runLeadSync.mockRejectedValue(new Error('read: invalid_grant'));
    await leadsTick()();
    expect(mockJobOutcomes['google-lsa-leads']).toBe('failed: read: invalid_grant');
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Google Local Services lead match failed'));
  });

  test('not configured is a silent no-op: no lock, no job_health row', async () => {
    googleLsa.isConfigured.mockReturnValue(false);
    await leadsTick()();
    expect(runExclusive).not.toHaveBeenCalled();
    expect(googleLsaLeads.runLeadSync).not.toHaveBeenCalled();
    expect(googleLsaFeedback.runLeadFeedback).not.toHaveBeenCalled();
  });

  test('google-lsa-feedback does not run while GATE_LSA_LEAD_FEEDBACK is off', async () => {
    gates.lsaLeadFeedbackEnabled.mockReturnValue(false);
    await leadsTick()();
    expect(runExclusive).toHaveBeenCalledTimes(1);
    expect(runExclusive).toHaveBeenCalledWith('google-lsa-leads', expect.any(Function));
    expect(googleLsaFeedback.runLeadFeedback).not.toHaveBeenCalled();
  });

  test('google-lsa-feedback runs under its own runExclusive lock when enabled and isolates failure from google-lsa-leads', async () => {
    gates.lsaLeadFeedbackEnabled.mockReturnValue(true);
    googleLsaFeedback.runLeadFeedback.mockResolvedValueOnce({ mode: 'live', evaluated: 1, decided: 1, sent: 0, skipped: 0, failed: 1 });
    await leadsTick()();
    expect(runExclusive).toHaveBeenCalledWith('google-lsa-leads', expect.any(Function));
    expect(runExclusive).toHaveBeenCalledWith('google-lsa-feedback', expect.any(Function));
    expect(mockJobOutcomes['google-lsa-leads']).toBe('success');
    expect(mockJobOutcomes['google-lsa-feedback']).toBe('failed: feedback failed (1)');
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Google Local Services lead feedback failed: feedback failed (1)'));
  });

  test('google-lsa-feedback does not run if google-lsa-leads fails', async () => {
    gates.lsaLeadFeedbackEnabled.mockReturnValue(true);
    googleLsaLeads.runLeadSync.mockRejectedValueOnce(new Error('read: invalid_grant'));
    await leadsTick()();
    expect(mockJobOutcomes['google-lsa-leads']).toBe('failed: read: invalid_grant');
    expect(googleLsaFeedback.runLeadFeedback).not.toHaveBeenCalled();
  });
});

describe('Daily morning paid-page (6:30 ET) health cron', () => {
  test('6:30 ET tick runs paid-page-health under runExclusive', async () => {
    await tick('30 6 * * *', 'paid-page-health')();
    expect(runExclusive).toHaveBeenCalledWith('paid-page-health', expect.any(Function));
    expect(paidPageHealth.runPaidPageHealth).toHaveBeenCalledTimes(1);
    expect(mockJobOutcomes['paid-page-health']).toBe('success');
  });

  test('7:25 ET tick runs ad-match-health under runExclusive', async () => {
    await tick('25 7 * * *', 'ad-match-health')();
    expect(runExclusive).toHaveBeenCalledWith('ad-match-health', expect.any(Function));
    expect(adMatchHealth.runAdMatchHealth).toHaveBeenCalledTimes(1);
    expect(mockJobOutcomes['ad-match-health']).toBe('success');
  });
});
