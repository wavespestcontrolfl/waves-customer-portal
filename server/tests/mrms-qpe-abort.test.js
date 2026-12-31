// fetchMrmsDailyRain accepts an optional caller AbortSignal (P30: the live
// close-out's own short deadline cancels the in-flight request). Without it the
// helper behaves as before. fetch is mocked; no network.

// The IEM readers ask through patientFetch (node:https); these tests answer it with global.fetch.
jest.mock('../utils/patient-fetch', () => ({ patientFetch: (...args) => global.fetch(...args) }));
// NOAA answers nothing here, so every day is asked of the relay.
jest.mock('../services/mrms-noaa', () => ({ noaaRainInches: jest.fn(async () => null) }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const logger = require('../services/logger');
const { fetchMrmsDailyRain } = require('../services/mrms-qpe');

const ARGS = { latitude: 27.5, longitude: -82.5, start: '2026-10-07', end: '2026-10-07' };
const OK_BODY = { data: [{ date: '2026-10-07', mrms_precip_in: 0.4 }] };

describe('fetchMrmsDailyRain caller cancellation', () => {
  const realFetch = global.fetch;
  afterEach(() => { global.fetch = realFetch; });

  test('aborting the caller signal aborts the in-flight request and resolves null', async () => {
    let requestSignal;
    global.fetch = jest.fn((_url, { signal }) => new Promise((_resolve, reject) => {
      requestSignal = signal;
      signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    }));
    const caller = new AbortController();
    const pending = fetchMrmsDailyRain({ ...ARGS, signal: caller.signal });
    await new Promise(setImmediate);
    expect(requestSignal.aborted).toBe(false);
    caller.abort();
    expect(await pending).toBeNull();
    expect(requestSignal.aborted).toBe(true);
  });

  test('an already-aborted signal never starts a live request', async () => {
    global.fetch = jest.fn((_url, { signal }) => (signal.aborted
      ? Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      : Promise.resolve({ ok: true, json: async () => OK_BODY })));
    const caller = new AbortController();
    caller.abort();
    expect(await fetchMrmsDailyRain({ ...ARGS, signal: caller.signal })).toBeNull();
  });

  test('no signal: unchanged behavior; a signal that is never aborted changes nothing', async () => {
    global.fetch = jest.fn(async () => ({ ok: true, json: async () => OK_BODY }));
    const plain = await fetchMrmsDailyRain(ARGS);
    expect(plain).toEqual({ days: [{ date: '2026-10-07', inches: 0.4 }], complete: true });
    const withSignal = await fetchMrmsDailyRain({ ...ARGS, signal: new AbortController().signal });
    expect(withSignal).toEqual(plain);
  });
});

describe('fetchMrmsDailyRain when the connection drops', () => {
  const realFetch = global.fetch;
  const dropped = () => Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new AggregateError([
      Object.assign(new Error('connect ETIMEDOUT 192.0.2.1:443'), { code: 'ETIMEDOUT' }),
      Object.assign(new Error('connect ENETUNREACH 2001:db8::1:443'), { code: 'ENETUNREACH' }),
    ]), { code: 'ETIMEDOUT' }),
  });
  const good = { ok: true, json: async () => OK_BODY };
  beforeEach(() => { jest.useFakeTimers(); jest.clearAllMocks(); });
  afterEach(() => { jest.useRealTimers(); global.fetch = realFetch; });

  test('asks the same window once more and returns its rain', async () => {
    global.fetch = jest.fn().mockRejectedValueOnce(dropped()).mockResolvedValue(good);
    const pending = fetchMrmsDailyRain({ ...ARGS, askLater: true });
    await jest.advanceTimersByTimeAsync(5900);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(100);
    expect((await pending).days).toEqual([{ date: '2026-10-07', inches: 0.4 }]);
    const urls = global.fetch.mock.calls.map(([url]) => url);
    expect(urls).toEqual([urls[0], urls[0]]);
  });

  test('gives up after the second drop and logs each address tried, not the property', async () => {
    global.fetch = jest.fn().mockRejectedValue(dropped());
    const pending = fetchMrmsDailyRain({ ...ARGS, askLater: true });
    await jest.advanceTimersByTimeAsync(5900);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(100);
    expect(await pending).toBeNull();
    expect(global.fetch).toHaveBeenCalledTimes(2);
    const [line] = logger.warn.mock.calls[0];
    expect(line).toBe('[mrms-qpe] fetch failed: fetch failed (ETIMEDOUT: connect ETIMEDOUT 192.0.2.1:443; ENETUNREACH: connect ENETUNREACH 2001:db8::1:443)');
  });

  test('someone waiting on the answer gets one try, with no wait for a second', async () => {
    global.fetch = jest.fn().mockRejectedValue(dropped());
    expect(await fetchMrmsDailyRain(ARGS)).toBeNull();
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  test('a caller that cancels during the wait gets no second request; a refusal is asked once', async () => {
    global.fetch = jest.fn().mockRejectedValue(dropped());
    const caller = new AbortController();
    const pending = fetchMrmsDailyRain({ ...ARGS, askLater: true, signal: caller.signal });
    await jest.advanceTimersByTimeAsync(100);
    caller.abort();
    await jest.advanceTimersByTimeAsync(6000);
    expect(await pending).toBeNull();
    expect(global.fetch).toHaveBeenCalledTimes(1);
    global.fetch = jest.fn(async () => ({ ok: false, status: 429 }));
    expect(await fetchMrmsDailyRain({ ...ARGS, askLater: true })).toBeNull();
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });
});
