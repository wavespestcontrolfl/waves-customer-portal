const { readSearchPeriod } = require('../../shared/search-period.cjs');

// A Tuesday.
const TODAY = '2026-12-29';
const read = (text, today = TODAY) => {
  const { from, to, words } = readSearchPeriod(text, today);
  return [from, to, words];
};

test.each([
  ['today', '2026-12-29', '2026-12-29', ''],
  ["today's calls", '2026-12-29', '2026-12-29', 'calls'],
  ['yesterday richard', '2026-12-28', '2026-12-28', 'richard'],
  ['this week', '2026-12-28', '2027-01-03', ''],
  ['last week', '2026-12-21', '2026-12-27', ''],
  ['last month', '2026-11-01', '2026-11-30', ''],
  ['this year', '2026-01-01', '2026-12-31', ''],
  ['past 10 days', '2026-12-19', '2026-12-29', ''],
  ['last friday', '2026-12-25', '2026-12-25', ''],
  ['last tuesday', '2026-12-22', '2026-12-22', ''],
  ['richard dec 19', '2026-12-19', '2026-12-19', 'richard'],
  ['December 19th, 2025', '2025-12-19', '2025-12-19', ''],
  ['12/19', '2026-12-19', '2026-12-19', ''],
  ['12/19/25', '2025-12-19', '2025-12-19', ''],
  ['2026-12-01 rain', '2026-12-01', '2026-12-01', 'rain'],
  ['in may', '2026-05-01', '2026-05-31', ''],
  ['november invoices', '2026-11-01', '2026-11-30', 'invoices'],
  ['june 2025', '2025-06-01', '2025-06-30', ''],
  ['feb 2024', '2024-02-01', '2024-02-29', ''],
  ['siteone since dec 1', '2026-12-01', null, 'siteone'],
  ['after last month', '2026-12-01', null, ''],
  ['before december', null, '2026-11-30', ''],
  ['until yesterday', null, '2026-12-28', ''],
  ['from 12/1 to 12/5 rain', '2026-12-01', '2026-12-05', 'rain'],
  ['dec 1 - dec 15', '2026-12-01', '2026-12-15', ''],
  ['dec 1 to 12/15', '2026-12-01', '2026-12-15', ''],
  ['last month to today', '2026-11-01', '2026-12-29', ''],
  ['in december 2025', '2025-12-01', '2025-12-31', ''],
  ['gate between dec 1 and dec 5', '2026-12-01', '2026-12-05', 'gate'],
  // An end with no year follows its start; a start with no year comes before an end that has one.
  ['nov 15 to jan 15', '2026-11-15', '2027-01-15', ''],
  ['dec 1 to dec 30', '2026-12-01', '2026-12-30', ''],
  ['dec 1 to dec 5 2025', '2025-12-01', '2025-12-05', ''],
  ['in march 2026 to feb 2025', '2026-03-01', '2026-03-31', 'to feb 2025'],
  ['since dec 1 until dec 5', '2026-12-01', '2026-12-05', ''],
  ['after 12/1 to 12/5', '2026-12-02', '2026-12-05', ''],
  ['signed report since december', '2026-12-01', null, 'signed report'],
  ['"last week" ants yesterday', '2026-12-28', '2026-12-28', '"last week" ants'],
])('%s', (typed, from, to, words) => {
  expect(read(typed)).toEqual([from, to, words]);
});

test('a day with no year is the last one that came round', () => {
  expect(read('12/31')).toEqual(['2025-12-31', '2025-12-31', '']);
  expect(read('last december')).toEqual(['2025-12-01', '2025-12-31', '']);
  expect(read('december', '2027-01-04')).toEqual(['2026-12-01', '2026-12-31', '']);
  expect(read('last month', '2027-01-04')).toEqual(['2026-12-01', '2026-12-31', '']);
  expect(read('last week', '2027-01-03')).toEqual(['2026-12-21', '2026-12-27', '']);
});

test('on a calendar a day with no year is the nearest one, and "this friday" is the coming one', () => {
  const ahead = (text) => {
    const { from, to } = readSearchPeriod(text, TODAY, { ahead: true });
    return [from, to];
  };
  expect(ahead('jan 5')).toEqual(['2027-01-05', '2027-01-05']);
  expect(ahead('dec 19')).toEqual(['2026-12-19', '2026-12-19']);
  expect(ahead('in january')).toEqual(['2027-01-01', '2027-01-31']);
  expect(ahead('this friday')).toEqual(['2027-01-01', '2027-01-01']);
  expect(ahead('2/30')).toEqual([null, null]);
  expect(ahead('tomorrow')).toEqual(['2026-12-30', '2026-12-30']);
  expect(ahead('next week')).toEqual(['2027-01-04', '2027-01-10']);
  expect(ahead('next month')).toEqual(['2027-01-01', '2027-01-31']);
  expect(ahead('next tuesday')).toEqual(['2027-01-05', '2027-01-05']);
});

// Names, house numbers and other numbers stay words.
test.each(['may smith', 'jan smith', 'april', 'june allen', 'august way', '1450 main', '2/30', '13/40', '#12/19', 'bid 24/7', '941-555-0100', '555-1234', '100 days inn', 'marching', 'november@example.com', 'see you tomorrow', 'next week', 'invoice_2026-12-01.pdf', '2026-12-01_invoice.pdf', 'invoice 2026-12-01.pdf', 'report.12/1/2026', '"last week"', ''])('%s is no date', (typed) => {
  expect(read(typed)).toEqual([null, null, typed]);
});

test('a February 29 with no such day in the next year ends no range', () => {
  expect(readSearchPeriod('june 1 2028 to feb 29', '2028-12-29')).toEqual({ from: '2028-06-01', to: '2028-06-01', words: 'to feb 29' });
});
