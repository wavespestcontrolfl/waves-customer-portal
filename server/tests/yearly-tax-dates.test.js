jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { yearlyTaxDates, addYearlyTaxDates } = require('../services/yearly-tax-dates');

// A filing calendar in memory: the two calls the service makes.
function calendar(rows = []) {
  const conn = () => ({
    whereIn: (_, labels) => ({ select: async () => rows.filter((row) => labels.includes(row.period_label)) }),
    insert: async (added) => { rows.push(...added); },
  });
  return { conn, rows };
}
const dueOf = (rows, label, type) => rows.find((row) => row.period_label === label && row.filing_type === type)?.due_date;

describe('yearly tax dates', () => {
  test('2027 has twelve sales tax months, four quarters and the 2026 return, moved off weekends and holidays', () => {
    const rows = yearlyTaxDates(2027);
    expect(rows.map((row) => `${row.period_label} ${row.due_date}`)).toEqual([
      'Jan 2027 2027-02-22', // the 20th is a Saturday
      'Feb 2027 2027-03-22', // Saturday
      'Mar 2027 2027-04-20',
      'Apr 2027 2027-05-20',
      'May 2027 2027-06-21', // Sunday
      'Jun 2027 2027-07-20',
      'Jul 2027 2027-08-20',
      'Aug 2027 2027-09-20',
      'Sep 2027 2027-10-20',
      'Oct 2027 2027-11-22', // Saturday
      'Nov 2027 2027-12-20',
      'Dec 2027 2028-01-20',
      'Q1 2027 2027-04-15',
      'Q2 2027 2027-06-15',
      'Q3 2027 2027-09-15',
      'Q4 2027 2028-01-18', // Saturday, then Monday is Martin Luther King Jr. Day
      'Tax Year 2026 2027-04-15',
    ]);
    expect(rows.at(-1).extended_due_date).toBe('2027-10-15');
  });

  test('in December it adds the next year once, and a second run adds nothing', async () => {
    const { conn, rows } = calendar([
      { filing_type: 'dr15_sales_tax', period_label: 'Dec 2026', status: 'upcoming', due_date: '2027-01-20' },
      { filing_type: '1040es_quarterly', period_label: 'Q4 2026', status: 'paid', due_date: '2027-01-15' },
      { filing_type: 'dr15_sales_tax', period_label: 'Nov 2026', status: 'filed', due_date: '2026-12-20' },
    ]);
    expect(await addYearlyTaxDates({ conn, today: '2026-12-28' })).toBe(17);
    expect(dueOf(rows, 'Jan 2027', 'dr15_sales_tax')).toBe('2027-02-22');
    expect(await addYearlyTaxDates({ conn, today: '2026-12-29' })).toBe(0);
    expect(rows).toHaveLength(20);
    expect(rows[1]).toMatchObject({ period_label: 'Q4 2026', status: 'paid', due_date: '2027-01-15' });
  });

  test('a row the owner marked is left alone and a past date is never added', async () => {
    const { conn, rows } = calendar([{ filing_type: 'dr15_sales_tax', period_label: 'May 2027', status: 'filed', due_date: '2027-06-21' }]);
    await addYearlyTaxDates({ conn, today: '2027-06-10' });
    expect(rows.filter((row) => row.period_label === 'May 2027')).toEqual([expect.objectContaining({ status: 'filed' })]);
    expect(rows.every((row) => row.due_date >= '2027-06-10')).toBe(true);
    expect(rows.some((row) => row.period_label === 'Jan 2028')).toBe(false);
  });
});
