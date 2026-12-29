// Jobs that repeat every few minutes start on their own second of the same minute, so they never all start at once.
const nodeCron = jest.requireActual('node-cron');
const TimeMatcher = require('node-cron/src/time-matcher');
const scheduledCron = require('../utils/scheduled-cron');

const registered = (expression, task = () => {}) => {
  const spy = jest.spyOn(nodeCron, 'schedule').mockReturnValue({ stop() {} });
  try {
    scheduledCron.schedule(expression, task);
    return spy.mock.calls.at(-1)[0];
  } finally { spy.mockRestore(); }
};
const jobs = Array.from({ length: 60 }, (_, i) => new Function(`return ${i}`));
const secondOf = (expression) => Number(expression.split(' ')[0]);

test.each(['*/5 * * * *', '0 */5 * * * *'])('%s runs once in each of its own minutes, on one fixed second', (expression) => {
  for (const job of jobs) {
    const spread = registered(expression, job);
    expect(registered(expression, job)).toBe(spread);
    expect(secondOf(spread)).toBeGreaterThanOrEqual(1);
    expect(secondOf(spread)).toBeLessThanOrEqual(55);
    expect(spread.split(' ').slice(1).join(' ')).toBe('*/5 * * * *');
  }
  const matcher = new TimeMatcher(registered(expression, jobs[0]));
  const fired = [];
  for (let second = 0; second < 3600; second += 1) {
    const at = new Date(2026, 0, 6, 10, 0, second);
    if (matcher.match(at)) fired.push(at.getMinutes());
  }
  expect(fired).toEqual([0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55]);
});

test('sixty jobs on one minute no longer start together', () => {
  const perSecond = new Map();
  for (const job of jobs) {
    const second = secondOf(registered('*/15 * * * *', job));
    perSecond.set(second, (perSecond.get(second) || 0) + 1);
  }
  expect(Math.max(...perSecond.values())).toBeLessThanOrEqual(6);
});

test.each([
  '* * * * *', '0 * * * *', '40 * * * *', '0 9 * * *', '50 23 * * *', '4,14,24,34,44,54 * * * *', '*/5 8-20 * * *', '*/15 * * * 1-5', '30 */5 * * * *', '0 0 */2 * * *',
])('%s names its own time and keeps it', (expression) => {
  expect(registered(expression)).toBe(expression);
});
