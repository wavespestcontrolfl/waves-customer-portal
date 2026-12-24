jest.mock('../models/db', () => jest.fn());
const { groupWeeks } = require('../services/seo/weekly-clicks');
const { addDateOnlyDays } = require('../utils/date-only');

const days = (latest, count, skip = []) => Array.from({ length: count }, (_, i) => i)
  .filter((i) => !skip.includes(i))
  .map((i) => ({ date: addDateOnlyDays(latest, -i), clicks: String(i < 7 ? 10 : 5) }));

describe('weekly Google clicks', () => {
  test('counts 7-day blocks back from the newest day, oldest first', () => {
    const weeks = groupWeeks(days('2026-12-21', 90), '2026-12-21');
    expect(weeks).toHaveLength(12);
    expect(weeks.at(-1)).toEqual({ start: '2026-12-15', end: '2026-12-21', clicks: 70 });
    expect(weeks[0].clicks).toBe(35);
  });

  test('stops at a block with a missing day instead of showing a false drop', () => {
    expect(groupWeeks(days('2026-12-21', 90, [16]), '2026-12-21').map((week) => week.end)).toEqual(['2026-12-14', '2026-12-21']);
  });

  test('reads a zero as a real day', () => {
    const rows = days('2026-12-21', 7).map((row) => ({ ...row, clicks: 0 }));
    expect(groupWeeks(rows, '2026-12-21')).toEqual([{ start: '2026-12-15', end: '2026-12-21', clicks: 0 }]);
  });
});
