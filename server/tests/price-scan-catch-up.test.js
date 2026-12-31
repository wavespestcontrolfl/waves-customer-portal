// Catch-up decision for the daily price scan: pure, driven by the job_health row.
const {
  decidePriceScanCatchUp,
  CATCH_UP_WINDOW_MS,
  STALLED_RUNNING_MS,
  MIN_GAP_AFTER_FINISH_MS,
  MAX_CONSECUTIVE_FAILURES,
  MAX_CUT_SHORT, MAX_KILLED,
} = require('../services/price-scan/catch-up');

const NOW = Date.parse('2026-10-26T14:20:00Z');
const ago = (ms) => new Date(NOW - ms);
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

const failedRow = (over = {}) => ({
  last_status: 'failed',
  last_started_at: ago(4 * HOUR),
  last_finished_at: ago(3 * HOUR),
  consecutive_failures: 1,
  ...over,
});

describe('decidePriceScanCatchUp', () => {
  test('no row, or no usable start time: no rerun', () => {
    expect(decidePriceScanCatchUp(null, NOW)).toEqual({ run: false, reason: 'no_row' });
    expect(decidePriceScanCatchUp(undefined, NOW).run).toBe(false);
    expect(decidePriceScanCatchUp({ last_status: 'failed', last_started_at: null }, NOW)).toEqual({ run: false, reason: 'no_start_time' });
    expect(decidePriceScanCatchUp({ last_status: 'failed', last_started_at: 'garbage' }, NOW).run).toBe(false);
  });

  test('a failed run that started inside 24 h reruns', () => {
    expect(decidePriceScanCatchUp(failedRow(), NOW)).toEqual({ run: true, reason: 'failed_recently' });
    expect(decidePriceScanCatchUp(failedRow({ last_started_at: ago(CATCH_UP_WINDOW_MS - MIN) }), NOW).run).toBe(true);
  });

  test('accepts ISO strings from the database as well as Dates', () => {
    const row = failedRow({ last_started_at: ago(4 * HOUR).toISOString(), last_finished_at: ago(3 * HOUR).toISOString() });
    expect(decidePriceScanCatchUp(row, NOW).run).toBe(true);
  });

  test('a failed run older than 24 h does not rerun', () => {
    expect(decidePriceScanCatchUp(failedRow({ last_started_at: ago(CATCH_UP_WINDOW_MS + MIN) }), NOW)).toEqual({ run: false, reason: 'too_old' });
  });

  test('a start time in the future never reruns', () => {
    expect(decidePriceScanCatchUp(failedRow({ last_started_at: new Date(NOW + HOUR) }), NOW).run).toBe(false);
  });

  test('a success or a clean skip never reruns', () => {
    expect(decidePriceScanCatchUp(failedRow({ last_status: 'success', consecutive_failures: 0 }), NOW)).toEqual({ run: false, reason: 'healthy' });
  });

  test('a failure that ended a few minutes ago waits for the next pass (rolling deploy)', () => {
    const row = failedRow({ last_started_at: ago(30 * MIN), last_finished_at: ago(MIN_GAP_AFTER_FINISH_MS - MIN) });
    expect(decidePriceScanCatchUp(row, NOW)).toEqual({ run: false, reason: 'too_soon' });
    expect(decidePriceScanCatchUp({ ...row, last_finished_at: ago(MIN_GAP_AFTER_FINISH_MS + MIN) }, NOW).run).toBe(true);
  });

  test('a failed row with no finish time (settled after a dead process) still reruns', () => {
    expect(decidePriceScanCatchUp(failedRow({ last_finished_at: null }), NOW).run).toBe(true);
  });

  test('stops after three failed reruns in a row', () => {
    for (let n = 1; n <= MAX_CONSECUTIVE_FAILURES; n += 1) {
      expect(decidePriceScanCatchUp(failedRow({ consecutive_failures: n }), NOW).run).toBe(true);
    }
    expect(decidePriceScanCatchUp(failedRow({ consecutive_failures: MAX_CONSECUTIVE_FAILURES + 1 }), NOW)).toEqual({ run: false, reason: 'attempts_exhausted' });
    expect(decidePriceScanCatchUp(failedRow({ consecutive_failures: null }), NOW).run).toBe(false);
  });

  test('a run still marked running after 3 h (killed before it recorded) reruns', () => {
    const row = { last_status: 'running', last_started_at: ago(STALLED_RUNNING_MS + MIN), last_finished_at: null, consecutive_failures: 0 };
    expect(decidePriceScanCatchUp(row, NOW)).toEqual({ run: true, reason: 'stalled_running' });
  });

  test('a run marked running for under 3 h is a normal 80-minute scan: leave it', () => {
    const row = { last_status: 'running', last_started_at: ago(80 * MIN), consecutive_failures: 0 };
    expect(decidePriceScanCatchUp(row, NOW)).toEqual({ run: false, reason: 'healthy' });
    expect(decidePriceScanCatchUp({ ...row, last_started_at: ago(STALLED_RUNNING_MS - MIN) }, NOW).run).toBe(false);
  });

  test('a stalled running row older than 24 h or past the failure cap does not rerun', () => {
    const base = { last_status: 'running', last_started_at: ago(STALLED_RUNNING_MS + HOUR), consecutive_failures: 0 };
    expect(decidePriceScanCatchUp({ ...base, last_started_at: ago(CATCH_UP_WINDOW_MS + MIN) }, NOW).run).toBe(false);
    expect(decidePriceScanCatchUp({ ...base, consecutive_failures: 4 }, NOW).run).toBe(false);
  });
});

describe('a run a release cut short', () => {
  const cutShort = (count, over = {}) => failedRow({ consecutive_failures: count, last_error: 'price scan interrupted: 25 products evaluated, got SIGTERM', ...over });
  test('carries on many times, but not for ever', () => {
    expect(decidePriceScanCatchUp(cutShort(MAX_CUT_SHORT), NOW).run).toBe(true);
    expect(decidePriceScanCatchUp(cutShort(MAX_CUT_SHORT + 1), NOW)).toEqual({ run: false, reason: 'attempts_exhausted' });
  });
  const killed = (times, over = {}) => failedRow({ last_status: 'deploy_interrupted', last_error: `process exited mid-run (advisory lock not held at boot) [interrupts=${times}]`, ...over });
  test('one the server stop killed outright carries on too, up to its own limit', () => {
    expect(decidePriceScanCatchUp(killed(4), NOW)).toEqual({ run: true, reason: 'deploy_interrupted' });
    expect(decidePriceScanCatchUp(killed(MAX_KILLED), NOW).run).toBe(true);
    expect(decidePriceScanCatchUp(killed(MAX_KILLED + 1), NOW)).toEqual({ run: false, reason: 'attempts_exhausted' });
  });
  test('several clean cut-offs and then a hard one do not end the reruns', () => {
    expect(decidePriceScanCatchUp(killed(2, { consecutive_failures: 6 }), NOW).run).toBe(true);
  });
  test('any other failure still stops after three', () => {
    expect(decidePriceScanCatchUp(cutShort(4, { last_error: 'price scan degraded: 25 products evaluated' }), NOW).run).toBe(false);
  });
});
