const { secondsUntilClear } = require('./helpers/clear-of-midnight');

test('a suite waits only in the last five minutes of the day in Florida, and starts just after midnight', () => {
  const wait = (at) => secondsUntilClear(new Date(at));
  expect(wait('2026-12-29T23:54:59-05:00')).toBe(0);
  expect(wait('2026-12-29T23:55:00-05:00')).toBe(301);
  expect(wait('2026-12-29T23:59:59-05:00')).toBe(2);
  expect(wait('2026-12-30T00:00:00-05:00')).toBe(0);
  expect(wait('2026-07-01T23:59:30-04:00')).toBe(31);
});
