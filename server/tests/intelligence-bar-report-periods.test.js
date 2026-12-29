// A money report once answered "last 90 days" with this month's numbers. A period is its own dates, or it is refused.
jest.mock('../models/db', () => jest.fn(() => { throw new Error('no report may be read for a period that is not known'); }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const { periodDates } = require('../services/intelligence-bar/report-periods');
const { REVENUE_TOOLS, executeRevenueTool } = require('../services/intelligence-bar/revenue-tools');

// 11 PM Eastern on December 29, already the 30th in UTC.
const NOW = new Date('2026-12-30T04:00:00Z');
const span = (period, now = NOW) => { const p = periodDates(period, now); return p && [p.start, p.end, p.label]; };

test.each([
  ['month', '2026-12-01', '2026-12-29', 'This Month'], ['this_month', '2026-12-01', '2026-12-29', 'This Month'],
  ['last_month', '2026-11-01', '2026-11-30', 'Last Month'], ['quarter', '2026-10-01', '2026-12-29', 'This Quarter'],
  ['this_quarter', '2026-10-01', '2026-12-29', 'This Quarter'], ['last_quarter', '2026-07-01', '2026-09-30', 'Q3 2026'],
  ['last_90_days', '2026-10-01', '2026-12-29', 'Last 90 Days'], ['last 30 days', '2026-11-30', '2026-12-29', 'Last 30 Days'],
  ['ytd', '2026-01-01', '2026-12-29', 'YTD'], ['last_year', '2025-01-01', '2025-12-31', '2025'],
  ['2026-02', '2026-02-01', '2026-02-28', 'February 2026'], ['2026-Q2', '2026-04-01', '2026-06-30', 'Q2 2026'], ['2024', '2024-01-01', '2024-12-31', '2024'],
  ['2026-03-05..2026-03-09', '2026-03-05', '2026-03-09', '2026-03-05 to 2026-03-09'],
])('%s is %s to %s', (period, start, end, label) => {
  expect(span(period)).toEqual([start, end, label]);
});

test('last quarter in winter is the end of the year before', () => {
  expect(span('last_quarter', new Date('2027-02-10T17:00:00Z'))).toEqual(['2026-10-01', '2026-12-31', 'Q4 2026']);
});

test.each(['last_0_days', 'last_900_days', '2026-13', '2026-Q5', '2026-03-09..2026-03-05', '2026-02-30..2026-03-05', 'summer', 'constructor', '', undefined])('%s is not a period', (period) => {
  expect(periodDates(period, NOW)).toBeNull();
});

test('every money report refuses a period it does not know, and says which ones it does', async () => {
  for (const { name } of REVENUE_TOOLS) {
    const input = name === 'compare_revenue_periods' ? { period_a: 'month', period_b: 'summer' } : { period: 'summer' };
    expect(await executeRevenueTool(name, input)).toEqual({ error: expect.stringMatching(/^Unknown period "summer"\. Use month, .*last_quarter/) });
  }
});
