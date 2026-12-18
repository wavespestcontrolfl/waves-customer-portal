const {
  FAILURE_THRESHOLD,
  recordDictationFailure,
  recordDictationSuccess,
  resetDictationHealth,
} = require('../services/dictation-health');

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

describe('dictation-health (silent failure monitor)', () => {
  beforeEach(() => resetDictationHealth());

  test('raises one alert per lane per ET day once failures reach threshold', async () => {
    const raiseAlert = jest.fn(async () => ({ id: 'alert-1' }));
    const now = new Date('2026-12-17T20:00:00Z');

    expect(recordDictationFailure('cleanup', 'http_404', { now, raiseAlert })).toBe(false);
    expect(recordDictationFailure('cleanup', 'http_404', { now, raiseAlert })).toBe(false);
    expect(recordDictationFailure('cleanup', 'http_404', { now, raiseAlert })).toBe(true);
    // Fourth failure same day is deduped.
    expect(recordDictationFailure('cleanup', 'http_404', { now, raiseAlert })).toBe(false);

    await new Promise((r) => setImmediate(r));
    expect(raiseAlert).toHaveBeenCalledTimes(1);
    expect(raiseAlert).toHaveBeenCalledWith('cleanup', FAILURE_THRESHOLD, 'http_404', '2026-12-17');
  });

  test('success clears failure streak before threshold', () => {
    const raiseAlert = jest.fn(async () => ({}));
    const now = new Date('2026-12-17T20:00:00Z');
    recordDictationFailure('live', 'string_above_max_length', { now, raiseAlert });
    recordDictationFailure('live', 'string_above_max_length', { now, raiseAlert });
    recordDictationSuccess('live');
    expect(recordDictationFailure('live', 'string_above_max_length', { now, raiseAlert })).toBe(false);
    expect(raiseAlert).not.toHaveBeenCalled();
  });

  test('retries alert if writer returns null', async () => {
    const raiseAlert = jest.fn(async () => null);
    const now = new Date('2026-12-17T20:00:00Z');
    recordDictationFailure('cleanup', 'http_500', { now, raiseAlert });
    recordDictationFailure('cleanup', 'http_500', { now, raiseAlert });
    expect(recordDictationFailure('cleanup', 'http_500', { now, raiseAlert })).toBe(true);
    await new Promise((r) => setImmediate(r));
    expect(recordDictationFailure('cleanup', 'http_500', { now, raiseAlert })).toBe(true);
  });

  test('prunes failures older than 24 hours', () => {
    const raiseAlert = jest.fn(async () => ({}));
    const day1 = new Date('2026-12-16T10:00:00Z');
    const day2 = new Date('2026-12-17T12:00:00Z');
    recordDictationFailure('cleanup', 'http_404', { now: day1, raiseAlert });
    recordDictationFailure('cleanup', 'http_404', { now: day1, raiseAlert });
    expect(recordDictationFailure('cleanup', 'http_404', { now: day2, raiseAlert })).toBe(false);
  });
});
