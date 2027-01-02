// The chart of Pricing > Margins: which months and services it can draw. No database.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const { trendLines } = require('../services/margin-trend');

const should = { price: 100, kept: 70 };
const made = (kept, more) => ({ visits: 10, noProducts: 0, noTime: 0, estimatedTime: 0, price: 100, kept, ...more });
const line = (of, kept, { heading = 'Recurring', ...more } = {}) => ({ of, heading, should, made: made(kept, more) });
const over = (...months) => trendLines(months.map((lines, i) => ({ month: `2026-0${i + 1}`, lines })));
const margins = (lines) => lines.map(({ name, months }) => [name, months.map(({ margin }) => margin)]);

it('has a line for each recurring service and one for all one-time work, the most dollars short first', () => {
  const month = [line('Recurring lawn', 60), line('Recurring pest', 40), line('Cockroach', 50, { heading: 'One-time', visits: 3 }), line('Flea', 80, { heading: 'One-time', visits: 3 }), line('Odd work', 1, { heading: 'Other' })];
  expect(margins(over(month, month, month))).toEqual([['Recurring pest', [40, 40, 40]], ['Recurring lawn', [60, 60, 60]], ['One-time services', [65, 65, 65]]]);
});

it('weighs the plans of a service by their visits, and counts only visits with a target', () => {
  const month = [line('Recurring pest', 40, { visits: 30 }), line('Recurring pest', 80), { ...line('Recurring pest', 0), should: null }, { ...line('Recurring pest', 0), planned: null }, { ...line('Recurring pest', 0), planned: made(50) }];
  expect(over(month, month, month)[0].months[0]).toEqual({ month: '2026-01', visits: 50, noProducts: 0, margin: 50, target: 70 });
});

it.each([
  ['under five visits', { visits: 4 }], ['nothing billed', { price: 0 }], ['no products on any visit', { noProducts: 10 }], ['most of the time an estimate', { estimatedTime: 4, noTime: 2 }],
])('leaves a gap for a month with %s', (_why, more) => {
  const good = [line('Recurring pest', 40)];
  expect(margins(over(good, [line('Recurring pest', 40, more)], good, good))).toEqual([['Recurring pest', [40, null, 40, 40]]]);
});

it('starts at the first month with a figure, and draws no service with under three', () => {
  const [good, few] = [[line('Recurring pest', 40), line('Recurring lawn', 10)], [line('Recurring pest', 40, { visits: 1 })]];
  const lines = over(few, good, good, [line('Recurring pest', 40)]);
  expect(margins(lines)).toEqual([['Recurring pest', [40, 40, 40]]]);
  expect(lines[0].months[0].month).toBe('2026-02');
  expect(over()).toEqual([]);
});
