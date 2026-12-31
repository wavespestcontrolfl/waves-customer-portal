/**
 * Waves Pest Insider issue dates (services/pest-insider/schedule.js): the 1st and 3rd Thursday.
 * The table's CHECKs are in pest-insider-issues-migration-postgres.test.js (CI).
 */
const { issueDatesInMonth, isIssueDate } = require('../services/pest-insider/schedule');

describe('issueDatesInMonth', () => {
  // One month starting on each weekday (Sun..Sat), then the DST months.
  test.each([
    [2026, 2, ['2026-02-05', '2026-02-19']], // Feb 1 2026 is a Sunday
    [2026, 6, ['2026-06-04', '2026-06-18']], // Mon
    [2026, 9, ['2026-09-03', '2026-09-17']], // Tue
    [2026, 7, ['2026-07-02', '2026-07-16']], // Wed
    [2026, 10, ['2026-10-01', '2026-10-15']], // Thu: the 1st itself
    [2026, 5, ['2026-05-07', '2026-05-21']], // Fri
    [2026, 8, ['2026-08-06', '2026-08-20']], // Sat
    [2026, 12, ['2026-12-03', '2026-12-17']],
    [2026, 3, ['2026-03-05', '2026-03-19']], // DST starts Mar 8 2026
    [2026, 11, ['2026-11-05', '2026-11-19']], // DST ends Nov 1 2026
    [2027, 1, ['2027-01-07', '2027-01-21']],
  ])('%i-%i', (year, month, expected) => {
    expect(issueDatesInMonth(year, month)).toEqual(expected);
  });

  test('every issue date is a Thursday on day 1-7 or 15-21, for five years', () => {
    for (let year = 2026; year <= 2030; year += 1) {
      for (let month = 1; month <= 12; month += 1) {
        const [first, third] = issueDatesInMonth(year, month);
        for (const [d, lo, hi] of [[first, 1, 7], [third, 15, 21]]) {
          const day = Number(d.slice(8));
          expect(new Date(`${d}T12:00:00Z`).getUTCDay()).toBe(4);
          expect(day >= lo && day <= hi).toBe(true);
        }
      }
    }
  });
});

describe('isIssueDate', () => {
  test('isIssueDate', () => {
    expect(isIssueDate('2026-12-03')).toBe(true);
    expect(isIssueDate('2026-12-17')).toBe(true);
    expect(isIssueDate('2026-12-10')).toBe(false); // 2nd Thursday
    expect(isIssueDate('2026-12-24')).toBe(false); // 4th Thursday
    expect(isIssueDate('2026-12-31')).toBe(false); // 5th Thursday
    expect(isIssueDate('2026-12-04')).toBe(false); // Friday
    expect(isIssueDate('2026-10-01')).toBe(true); // Thursday the 1st
  });

  test('isIssueDate refuses text that is not a real date', () => {
    expect(() => isIssueDate('2026-02-30')).toThrow(/real calendar date/);
    expect(() => isIssueDate('12/03/2026')).toThrow(/YYYY-MM-DD/);
  });
});
