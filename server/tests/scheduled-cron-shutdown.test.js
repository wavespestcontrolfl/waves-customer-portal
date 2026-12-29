// On a deploy the old server gets SIGTERM while the new one is already up. It
// must start no more scheduled runs and wait for the ones already going.
const nodeCron = jest.requireActual('node-cron');

function deferred() {
  let resolve; let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('scheduled-cron at shutdown', () => {
  let cron;
  let spy;

  function register(body) {
    cron.schedule('0 8 * * *', body);
    return spy.mock.calls.at(-1)[1];
  }

  beforeEach(() => {
    jest.resetModules();
    spy = jest.spyOn(nodeCron, 'schedule').mockReturnValue({ stop() {} });
    jest.doMock('node-cron', () => nodeCron);
    cron = require('../utils/scheduled-cron');
  });
  afterEach(() => {
    spy.mockRestore();
    jest.useRealTimers();
  });

  test('waits for a job that is still running, then reports none left', async () => {
    const job = deferred();
    register(() => job.promise)();
    expect(cron.stopScheduledWork()).toBe(1);
    let left = null;
    const waiting = cron.waitForScheduledWork(5000).then((n) => { left = n; });
    await new Promise((resolve) => setImmediate(resolve));
    expect(left).toBeNull();
    job.resolve();
    await waiting;
    expect(left).toBe(0);
  });

  test('starts no cron tick, timeout, interval or tracked run after the stop', async () => {
    jest.useFakeTimers();
    const body = jest.fn(async () => {});
    const tick = register(body);
    cron.scheduleTimeout(body, 1000);
    const interval = cron.scheduleInterval(body, 1000);
    cron.stopScheduledWork();
    tick();
    cron.startWork(body);
    jest.advanceTimersByTime(3000);
    clearInterval(interval);
    expect(body).not.toHaveBeenCalled();
  });

  test('gives up after the limit and says how many are still running', async () => {
    register(() => new Promise(() => {}))();
    register(async () => {})();
    cron.stopScheduledWork();
    await expect(cron.waitForScheduledWork(20)).resolves.toBe(1);
  });

  test('a job that fails counts as finished, and its error still reaches node-cron', async () => {
    const job = deferred();
    const returned = register(() => job.promise)();
    cron.stopScheduledWork();
    const waiting = cron.waitForScheduledWork(5000);
    job.reject(new Error('job failed'));
    await expect(returned).rejects.toThrow('job failed');
    await expect(waiting).resolves.toBe(0);
  });

  test('runs normally before the stop, still marked as scheduled work', async () => {
    let scheduled = null;
    await register(async () => { scheduled = cron.isScheduledTick(); })();
    expect(scheduled).toBe(true);
    expect(cron.stopScheduledWork()).toBe(0);
  });
});
