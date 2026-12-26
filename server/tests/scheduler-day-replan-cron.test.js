/**
 * Day re-plan shadow job in its own 4:40 AM ET cron (server/services/scheduler.js, '40 4 * * *', GATE_DAY_REPLAN):
 * registered once after the 4:20 reorder pass; gate off returns before any lock or read; on, it runs under
 * 'day-replan-nightly' nested inside the 4:10 writer lock ('auto-dispatch-recurring', no health row of its own),
 * and any run that is not clean is logged, never thrown out of the tick.
 *
 * Mock baseline copied from scheduler-morning-banner-cron.test.js.
 */
jest.mock('../utils/scheduled-cron', () => ({
  runAsScheduledTick: jest.fn((fn) => fn()), isScheduledTick: jest.fn(() => false),
  schedule: jest.fn(), scheduleTimeout: jest.fn(), scheduleInterval: jest.fn(),
}));
jest.mock('../models/db', () => {
  const db = jest.fn(() => ({ where() { return this; }, whereIn() { return this; }, select: async () => [], del: jest.fn().mockResolvedValue(0) }));
  db.raw = jest.fn().mockResolvedValue({ rows: [] });
  db.fn = { now: jest.fn() };
  return db;
});
jest.mock('../services/twilio', () => ({}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../config/feature-gates', () => ({
  isEnabled: jest.fn(), gateEnvValue: jest.fn(() => false), logGateStatus: jest.fn(),
  recurringSeriesTopUpLive: jest.fn(() => false), dayReplanMode: jest.fn(() => 'off'), autoDispatchMultidaySolverMode: jest.fn(() => 'off'),
}));
jest.mock('../utils/cron-lock', () => ({
  runExclusive: jest.fn(async (_key, task) => task()), settleDeadRunningJobs: jest.fn(async () => []),
  DEAD_RUN_ERROR: jest.requireActual('../utils/cron-lock').DEAD_RUN_ERROR,
  DEPLOY_INTERRUPTED_STATUS: jest.requireActual('../utils/cron-lock').DEPLOY_INTERRUPTED_STATUS,
  interruptCountFromError: jest.requireActual('../utils/cron-lock').interruptCountFromError,
}));
jest.mock('../services/auto-dispatch', () => ({ runAutoDispatch: jest.fn() }));
jest.mock('../services/auto-dispatch/audit', () => ({ flagUnplacedVisits: jest.fn() }));
jest.mock('../services/time-tracking-crons', () => ({ initTimeTrackingCrons: jest.fn() }));
jest.mock('../services/equipment-crons', () => ({ initEquipmentCrons: jest.fn() }));
jest.mock('../services/bouncie-mileage-crons', () => ({ initBouncieMileageCrons: jest.fn() }));
jest.mock('../services/analytics/ga4-crons', () => ({ initGA4Crons: jest.fn() }));
jest.mock('../services/intelligence-bar/threads', () => ({ purgeExpiredThreads: jest.fn().mockResolvedValue({ deleted: 0 }) }));
jest.mock('../services/intelligence-bar/tasks', () => ({ purgeExpiredTasks: jest.fn().mockResolvedValue(1) }));
jest.mock('../services/recurring-series-topup', () => ({ runRecurringSeriesTopUpSweep: jest.fn() }));

jest.mock('../services/day-replan', () => ({ runDayReplanIfEnabled: jest.fn() }));
jest.mock('../services/day-replan/open-blocks-alert', () => ({ runOpenBlocksAlert: jest.fn() }));
jest.mock('../services/day-replan/route-check', () => ({ runRouteCheck: jest.fn() }));
jest.mock('../services/auto-dispatch/nightly-audit-email', () => ({ runAutoDispatchAuditEmail: jest.fn() }));

const db = require('../models/db');
const cron = require('../utils/scheduled-cron');
const { runExclusive, settleDeadRunningJobs, DEAD_RUN_ERROR, DEPLOY_INTERRUPTED_STATUS } = require('../utils/cron-lock');
const { retryDeployKilledJobs } = require('../utils/deploy-kill-retry');
const { isEnabled, dayReplanMode, autoDispatchMultidaySolverMode } = require('../config/feature-gates');
const { runDayReplanIfEnabled } = require('../services/day-replan');
const { runOpenBlocksAlert } = require('../services/day-replan/open-blocks-alert');
const { runRouteCheck } = require('../services/day-replan/route-check');
const { runAutoDispatchAuditEmail } = require('../services/auto-dispatch/nightly-audit-email');
const logger = require('../services/logger');
const { initScheduledJobs } = require('../services/scheduler');

function registration() {
  isEnabled.mockImplementation((name) => name === 'cronJobs');
  initScheduledJobs();
  // Other jobs also run at 4:40, so the job is identified by its lock name.
  const found = cron.schedule.mock.calls.filter(([expression, task]) => expression === '40 4 * * *' && String(task).includes("'day-replan-nightly'"));
  expect(found).toHaveLength(1);
  return found[0];
}

beforeEach(() => {
  jest.clearAllMocks();
  dayReplanMode.mockReturnValue('off');
  runDayReplanIfEnabled.mockResolvedValue({ status: 'completed', days: 1, failed: [] });
});

test('registered once at 4:40 AM Eastern, after the 4:20 reorder pass', () => {
  const [expression, , options] = registration();
  expect(expression).toBe('40 4 * * *');
  expect(options).toEqual({ timezone: 'America/New_York' });
  const expressions = cron.schedule.mock.calls.map(([e]) => e);
  expect(expressions).toContain('20 4 * * *');
});

test('gate off: the tick returns before the lock or any read', async () => {
  await registration()[1]();
  expect(runExclusive).not.toHaveBeenCalledWith('day-replan-nightly', expect.any(Function));
  expect(runDayReplanIfEnabled).not.toHaveBeenCalled();
});

test.each(['shadow', 'apply'])('gate %s: runs under day-replan-nightly, nested in the night writer lock', async (mode) => {
  dayReplanMode.mockReturnValue(mode);
  await registration()[1]();
  expect(runExclusive.mock.calls.map(([name]) => name)).toEqual(['day-replan-nightly', 'auto-dispatch-recurring']);
  expect(runExclusive.mock.calls[1][2]).toEqual({ recordHealth: false, waitForLockMs: 25 * 60 * 1000 });
  expect(runDayReplanIfEnabled).toHaveBeenCalledTimes(1);
  expect(logger.error).not.toHaveBeenCalled();
});

test('the inner writer-lock call waits up to 25 minutes; the outer lock does not', async () => {
  dayReplanMode.mockReturnValue('shadow');
  await registration()[1]();
  expect(runExclusive.mock.calls[0][2]).toBeUndefined();
  expect(runExclusive.mock.calls[1][2]).toEqual({ recordHealth: false, waitForLockMs: 25 * 60 * 1000 });
});

test('a run that is not clean is logged, never thrown out of the tick', async () => {
  dayReplanMode.mockReturnValue('shadow');
  runDayReplanIfEnabled.mockResolvedValueOnce({ status: 'completed_with_errors', failed: [{ date: '2026-11-04' }] });
  await expect(registration()[1]()).resolves.toBeUndefined();
  expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('day-replan run unhealthy: status=completed_with_errors'));
});

test('a held writer lock fails the tick loudly instead of passing as a run', async () => {
  dayReplanMode.mockReturnValue('shadow');
  runExclusive.mockImplementation(async (name, task) => (name === 'auto-dispatch-recurring' ? { skipped: true, reason: 'lease_held' } : task()));
  await registration()[1]();
  expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('the run lock was held'));
  runExclusive.mockImplementation(async (_key, task) => task());
});

// Owner 2026-12-26: a restart at 4:40:07 cut the run off and nothing ran it again that night.
describe('a restart that cuts the run off runs it again', () => {
  const JOB = 'day-replan-nightly';
  const NOW = new Date('2026-12-26T09:43:00Z');
  const killedRow = (startedAt) => ({
    job_name: JOB, last_status: DEPLOY_INTERRUPTED_STATUS, last_error: DEAD_RUN_ERROR,
    last_started_at: startedAt, consecutive_failures: 0,
  });
  // initScheduledJobs starts its own boot-time retry pass; it must finish before the killed row appears.
  const booted = async () => { const [, tick] = registration(); await new Promise((r) => { setImmediate(r); }); return tick; };
  const withKilledRow = (row) => db.mockImplementation(() => ({
    where() { return this; }, whereIn() { return this; }, select: async () => [row], del: jest.fn().mockResolvedValue(0),
  }));

  // Only the clock is faked: the retry reads the time of day.
  const setClock = (at) => jest.useFakeTimers({ now: new Date(at), doNotFake: ['setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'clearImmediate', 'nextTick', 'queueMicrotask', 'performance', 'hrtime'] });
  beforeEach(() => { setClock(NOW); });

  // clearAllMocks keeps an implementation, so the killed row would leak into every later test.
  const noRows = db.getMockImplementation();
  afterEach(() => { db.mockImplementation(noRows); jest.useRealTimers(); });

  test('the retry finishes the cut-off run under the same locks; the 4:40 tick starts a new one', async () => {
    const tick = await booted();
    dayReplanMode.mockReturnValue('apply');
    await tick('2026-12-26T09:40:00Z');
    expect(runDayReplanIfEnabled).toHaveBeenCalledWith(expect.objectContaining({ resume: false }));
    runDayReplanIfEnabled.mockClear();
    runExclusive.mockClear();
    withKilledRow(killedRow('2026-12-26T09:40:00Z'));
    expect(await retryDeployKilledJobs({ now: NOW.getTime() })).toEqual([JOB]);
    expect(runDayReplanIfEnabled).toHaveBeenCalledTimes(1);
    expect(runDayReplanIfEnabled).toHaveBeenCalledWith(expect.objectContaining({ resume: true }));
    expect(runExclusive.mock.calls.map(([name]) => name)).toEqual([`deploy-kill-retry:${JOB}`, JOB, 'auto-dispatch-recurring']);
  });

  test('a run that started more than two hours ago is left for the next night', async () => {
    await booted();
    dayReplanMode.mockReturnValue('apply');
    withKilledRow(killedRow('2026-12-26T07:40:00Z'));
    expect(await retryDeployKilledJobs({ now: NOW.getTime() })).toEqual([]);
    expect(runDayReplanIfEnabled).not.toHaveBeenCalled();
  });

  test('the 5:15 audit email waits for a cut-off run to be finished first', async () => {
    await booted();
    isEnabled.mockReturnValue(true);
    dayReplanMode.mockReturnValue('apply');
    runAutoDispatchAuditEmail.mockResolvedValue({ sent: true });
    withKilledRow(killedRow('2026-12-26T09:40:00Z'));
    runDayReplanIfEnabled.mockImplementationOnce(async () => { db.mockImplementation(noRows); return { status: 'completed' }; });
    const [, catchUp] = cron.schedule.mock.calls.find(([e, t]) => e === '15 5 * * *' && String(t).includes('triggerNightlyAuditEmail'));
    await catchUp();
    expect(settleDeadRunningJobs.mock.invocationCallOrder.at(-1)).toBeLessThan(runDayReplanIfEnabled.mock.invocationCallOrder[0]);
    expect(runDayReplanIfEnabled.mock.invocationCallOrder[0]).toBeLessThan(runAutoDispatchAuditEmail.mock.invocationCallOrder[0]);
  });

  test('the 5:15 email is held while the retry is still waiting: another instance has it', async () => {
    await booted();
    isEnabled.mockReturnValue(true);
    dayReplanMode.mockReturnValue('apply');
    withKilledRow(killedRow('2026-12-26T09:40:00Z'));
    runExclusive.mockImplementation(async (name, task) => (name.startsWith('deploy-kill-retry:') ? { skipped: true, reason: 'lease_held' } : task()));
    const [, catchUp] = cron.schedule.mock.calls.find(([e, t]) => e === '15 5 * * *' && String(t).includes('triggerNightlyAuditEmail'));
    await catchUp();
    runExclusive.mockImplementation(async (_key, task) => task());
    expect(runAutoDispatchAuditEmail).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('waiting for its retry'));
  });

  test('restarted again and again: no retry starts after 6:45 AM', async () => {
    await booted();
    dayReplanMode.mockReturnValue('apply');
    withKilledRow(killedRow('2026-12-26T10:30:00Z'));
    setClock('2026-12-26T11:48:00Z');
    expect(await retryDeployKilledJobs()).toEqual([]);
    setClock('2026-12-26T11:33:00Z');
    expect(await retryDeployKilledJobs()).toEqual([JOB]);
  });

  test.each([['2026-12-26T09:48:00Z', false], ['2026-12-26T10:18:00Z', true]])('a retry ending at %s sends the email as the catch-up: %s', async (at, isCatchUpTick) => {
    await booted();
    isEnabled.mockReturnValue(true);
    dayReplanMode.mockReturnValue('apply');
    runAutoDispatchAuditEmail.mockResolvedValue({ sent: true });
    // The retry's own start clears the killed row, as the real health record does.
    withKilledRow(killedRow('2026-12-26T09:40:00Z'));
    runDayReplanIfEnabled.mockImplementationOnce(async () => { db.mockImplementation(noRows); return { status: 'completed' }; });
    setClock(at);
    await retryDeployKilledJobs();
    expect(runAutoDispatchAuditEmail).toHaveBeenCalledWith(expect.objectContaining({ isCatchUpTick }));
  });

  test('switched off since the kill: no retry, no audit email, no shadow solver', async () => {
    await booted();
    withKilledRow(killedRow('2026-12-26T09:40:00Z'));
    isEnabled.mockReturnValue(true);
    autoDispatchMultidaySolverMode.mockClear();
    expect(await retryDeployKilledJobs({ now: NOW.getTime() })).toEqual([]);
    expect(runAutoDispatchAuditEmail).not.toHaveBeenCalled();
    expect(autoDispatchMultidaySolverMode).not.toHaveBeenCalled();
    expect(runDayReplanIfEnabled).not.toHaveBeenCalled();
  });
});

describe('07:05 open blocks to sell (owner 2026-11-18): reads the re-plan numbers, raises one admin row', () => {
  function openBlocksJob() {
    isEnabled.mockImplementation((name) => name === 'cronJobs');
    initScheduledJobs();
    const found = cron.schedule.mock.calls.filter(([, task]) => String(task).includes("'open-blocks-alert'"));
    expect(found).toHaveLength(1);
    return found[0];
  }

  test('registered once at 7:05 AM Eastern; runs under its own health lock with no gate', async () => {
    const [expression, task, options] = openBlocksJob();
    expect(expression).toBe('5 7 * * *');
    expect(options).toEqual({ timezone: 'America/New_York' });
    runOpenBlocksAlert.mockResolvedValueOnce({ status: 'raised', openMin: 325 });
    await task();
    expect(runExclusive.mock.calls.map(([name]) => name)).toEqual(['open-blocks-alert']);
    expect(runOpenBlocksAlert).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledWith('[open-blocks] raised openMin=325');
  });

  test('a failure is logged, never thrown out of the tick', async () => {
    runOpenBlocksAlert.mockRejectedValueOnce(new Error('db down'));
    await expect(openBlocksJob()[1]()).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith('[open-blocks] tick failed: db down');
  });
});

describe('hourly route check, shadow (owner 2026-11-19): measures the openings, writes only its own log', () => {
  function routeCheckJob() {
    isEnabled.mockImplementation((name) => name === 'cronJobs');
    initScheduledJobs();
    const found = cron.schedule.mock.calls.filter(([, task]) => String(task).includes("'route-check'"));
    expect(found).toHaveLength(1);
    return found[0];
  }

  test('registered once, every hour 7:30 AM to 7:30 PM Eastern, under its own health lock with no gate', async () => {
    const [expression, task, options] = routeCheckJob();
    expect(expression).toBe('30 7-19 * * *');
    expect(options).toEqual({ timezone: 'America/New_York' });
    runRouteCheck.mockResolvedValueOnce({ status: 'completed', totals: { next: { slots: 2 } } });
    await task();
    expect(runExclusive.mock.calls.map(([name]) => name)).toEqual(['route-check']);
    expect(logger.info).toHaveBeenCalledWith('[route-check] completed slots=2');
  });

  test('a failure is logged, never thrown out of the tick', async () => {
    runRouteCheck.mockRejectedValueOnce(new Error('db down'));
    await expect(routeCheckJob()[1]()).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith('[route-check] tick failed: db down');
  });

  // A second instance's run of an hour already recorded reports that hour's status (duplicate: true): a failed hour
  // stays a failure in job health.
  test.each([
    ['failed', false], ['completed_with_errors', false], ['failed', true],
  ])('a run recorded as %s (duplicate %s) still fails the health lock, and the tick does not throw', async (status, duplicate) => {
    runRouteCheck.mockResolvedValueOnce({ status, duplicate, totals: {} });
    let lockOutcome;
    runExclusive.mockImplementationOnce(async (_key, task) => {
      lockOutcome = task().then(() => 'ok', (err) => err.message);
      return lockOutcome.then((o) => { if (o !== 'ok') throw new Error(o); });
    });
    await expect(routeCheckJob()[1]()).resolves.toBeUndefined();
    expect(await lockOutcome).toBe(`route check ${status} (recorded)`);
    expect(logger.error).toHaveBeenCalledWith(`[route-check] tick failed: route check ${status} (recorded)`);
  });
});

describe('nightly audit email chains after 4:40 AM day-replan (5:15 AM catch-up retained, 4:25 AM retired)', () => {
  const findAuditCrons = () => ({
    audit25: cron.schedule.mock.calls.filter(([e, t]) => e === '25 4 * * *' && String(t).includes('triggerNightlyAuditEmail')),
    catchup15: cron.schedule.mock.calls.filter(([e, t]) => e === '15 5 * * *' && String(t).includes('triggerNightlyAuditEmail')),
    dayReplan40: cron.schedule.mock.calls.find(([e, t]) => e === '40 4 * * *' && String(t).includes("'day-replan-nightly'")),
  });

  test('retires 4:25 AM tick, retains 5:15 AM catch-up, and chains audit email after 4:40 AM day-replan', async () => {
    isEnabled.mockImplementation((name) => name === 'cronJobs' || name === 'autoDispatch');
    dayReplanMode.mockReturnValue('apply');
    runAutoDispatchAuditEmail.mockResolvedValue({ sent: true });
    initScheduledJobs();

    const { audit25, catchup15, dayReplan40 } = findAuditCrons();
    expect(audit25).toHaveLength(0);
    expect(catchup15).toHaveLength(1);
    expect(dayReplan40).toBeTruthy();

    await dayReplan40[1]();
    expect(runExclusive.mock.calls.map(([name]) => name)).toEqual([
      'day-replan-nightly',
      'auto-dispatch-recurring',
      'auto-dispatch-audit-email',
      'day-replan-nightly',
      'auto-dispatch-recurring',
    ]);
    expect(runAutoDispatchAuditEmail).toHaveBeenCalledWith(expect.objectContaining({ isCatchUpTick: false }));
  });

  test('fires audit email at 4:40 AM when day-replan is off or throws, preserving both job_health records without swallowing errors', async () => {
    isEnabled.mockImplementation((name) => name === 'cronJobs' || name === 'autoDispatch');
    runAutoDispatchAuditEmail.mockResolvedValueOnce({ sent: true });
    dayReplanMode.mockReturnValue('off');
    initScheduledJobs();
    const { dayReplan40 } = findAuditCrons();

    await dayReplan40[1]();
    expect(runDayReplanIfEnabled).not.toHaveBeenCalled();
    expect(runExclusive.mock.calls.map(([name]) => name)).toEqual([
      'auto-dispatch-audit-email',
      'day-replan-nightly',
      'auto-dispatch-recurring',
    ]);

    jest.clearAllMocks();
    const healthRecords = [];
    runExclusive.mockImplementation(async (name, task, opts) => {
      try {
        const res = await task();
        if (!opts || opts.recordHealth !== false) healthRecords.push({ name, status: 'success' });
        return res;
      } catch (err) {
        if (!opts || opts.recordHealth !== false) healthRecords.push({ name, status: 'failed', msg: err.message });
        throw err;
      }
    });
    isEnabled.mockImplementation((name) => name === 'cronJobs' || name === 'autoDispatch');
    dayReplanMode.mockReturnValue('apply');
    runDayReplanIfEnabled.mockRejectedValueOnce(new Error('replan boom'));
    runAutoDispatchAuditEmail.mockResolvedValueOnce({ error: true });

    await expect(dayReplan40[1]()).resolves.toBeUndefined();
    expect(healthRecords).toEqual([
      { name: 'day-replan-nightly', status: 'failed', msg: 'replan boom' },
      { name: 'auto-dispatch-audit-email', status: 'failed', msg: 'auto-dispatch audit email failed (send_error)' },
    ]);
    expect(logger.error).toHaveBeenCalledWith('[auto-dispatch-audit] cron failed: auto-dispatch audit email failed (send_error)');
    expect(logger.error).toHaveBeenCalledWith('Day re-plan run failed: replan boom');
    runExclusive.mockImplementation(async (_key, task) => task());
  });

  test('defers cleanly at 4:40 AM when 4:10 auto-dispatch has not finished yet, and skips audit on losing day-replan worker', async () => {
    isEnabled.mockImplementation((name) => name === 'cronJobs' || name === 'autoDispatch');
    dayReplanMode.mockReturnValue('apply');
    runAutoDispatchAuditEmail.mockResolvedValueOnce({ skipped: 'waiting_for_catchup', todayEt: '2026-12-14' });
    initScheduledJobs();
    const { dayReplan40 } = findAuditCrons();

    await dayReplan40[1]();
    expect(runAutoDispatchAuditEmail).toHaveBeenCalledWith(expect.objectContaining({ isCatchUpTick: false }));
    expect(logger.error).not.toHaveBeenCalled();

    jest.clearAllMocks();
    isEnabled.mockImplementation((name) => name === 'cronJobs' || name === 'autoDispatch');
    dayReplanMode.mockReturnValue('apply');
    runExclusive.mockImplementationOnce(async (name) => (name === 'day-replan-nightly' ? { skipped: true, reason: 'lease_held' } : undefined));
    await dayReplan40[1]();
    expect(runAutoDispatchAuditEmail).not.toHaveBeenCalled();
  });

  test('5:15 AM catch-up waits on both day-replan-nightly and auto-dispatch-recurring locks and fails health if either lock stays held', async () => {
    isEnabled.mockImplementation((name) => name === 'cronJobs' || name === 'autoDispatch');
    runAutoDispatchAuditEmail.mockResolvedValueOnce({ sent: true });
    initScheduledJobs();
    const { catchup15, dayReplan40 } = findAuditCrons();

    await catchup15[0][1]();
    expect(runExclusive.mock.calls.map(([name]) => name)).toEqual([
      'auto-dispatch-audit-email',
      'day-replan-nightly',
      'auto-dispatch-recurring',
    ]);
    expect(runExclusive.mock.calls[0][2]).toEqual({ waitForLockMs: 10 * 60 * 1000 });
    expect(runExclusive.mock.calls[1][2]).toEqual({ recordHealth: false, waitForLockMs: 10 * 60 * 1000 });
    expect(runExclusive.mock.calls[2][2]).toEqual({ recordHealth: false, waitForLockMs: 10 * 60 * 1000 });
    expect(runAutoDispatchAuditEmail).toHaveBeenCalledWith(expect.objectContaining({ isCatchUpTick: true }));

    // If a late 4:40 primary audit is still in flight at 5:15 AM, catch-up waits for it instead of getting dropped
    jest.clearAllMocks();
    isEnabled.mockImplementation((name) => name === 'cronJobs' || name === 'autoDispatch');
    dayReplanMode.mockReturnValue('off');
    let releasePrimary;
    const primaryWait = new Promise((resolve) => { releasePrimary = resolve; });
    const callOrder = [];
    runAutoDispatchAuditEmail.mockImplementation(async ({ isCatchUpTick }) => {
      callOrder.push(isCatchUpTick ? 'catchup-start' : 'primary-start');
      if (!isCatchUpTick) {
        await primaryWait;
        callOrder.push('primary-deferred');
        return { skipped: 'waiting_for_catchup', todayEt: '2026-12-14' };
      }
      callOrder.push('catchup-sent');
      return { sent: true };
    });
    const pPrimary = dayReplan40[1]();
    await new Promise((r) => setImmediate(r));
    const pCatchup = catchup15[0][1]();
    releasePrimary();
    await Promise.all([pPrimary, pCatchup]);
    expect(callOrder).toEqual(['primary-start', 'primary-deferred', 'catchup-start', 'catchup-sent']);

    // If a late day-replan still holds day-replan-nightly after wait timeout, fail health instead of sending stale email
    jest.clearAllMocks();
    isEnabled.mockImplementation((name) => name === 'cronJobs' || name === 'autoDispatch');
    let replanLockErr = null;
    runExclusive.mockImplementation(async (name, task) => {
      if (name === 'day-replan-nightly') return { skipped: true, reason: 'lease_held' };
      try { return await task(); } catch (err) { replanLockErr = err; throw err; }
    });
    await catchup15[0][1]();
    expect(replanLockErr).toBeInstanceOf(Error);
    expect(replanLockErr.message).toContain('day-replan still holds lock');
    expect(runAutoDispatchAuditEmail).not.toHaveBeenCalled();

    // If night writer still holds auto-dispatch-recurring after wait timeout, fail health loudly
    jest.clearAllMocks();
    isEnabled.mockImplementation((name) => name === 'cronJobs' || name === 'autoDispatch');
    let writerLockErr = null;
    runExclusive.mockImplementation(async (name, task) => {
      if (name === 'auto-dispatch-recurring') return { skipped: true, reason: 'lease_held' };
      try { return await task(); } catch (err) { writerLockErr = err; throw err; }
    });
    await catchup15[0][1]();
    expect(writerLockErr).toBeInstanceOf(Error);
    expect(writerLockErr.message).toContain('night writer still holds lock');
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('audit deferred (lease_held)'));
    runExclusive.mockImplementation(async (_key, task) => task());
  });
});
