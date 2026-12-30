/**
 * In CI, a suite that would start in the last five minutes of the day in Florida starts just after midnight instead.
 *
 * Suites book visits for "today" and look for them there seconds later. One still running when the day changed failed on
 * whatever pull request it ran for. The longest suite takes a little over four minutes.
 */
const WINDOW_SECONDS = 5 * 60;

function secondsUntilClear(now = new Date()) {
  const [hours, minutes, seconds] = now.toLocaleTimeString('en-GB', { timeZone: 'America/New_York' }).split(':').map(Number);
  const left = 24 * 60 * 60 - (hours * 60 * 60 + minutes * 60 + seconds);
  return left <= WINDOW_SECONDS ? left + 1 : 0;
}

if (process.env.CI) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, secondsUntilClear() * 1000);

module.exports = { secondsUntilClear };
