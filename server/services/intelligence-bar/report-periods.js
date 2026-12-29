/**
 * The dates behind a period named in an Ask Waves money report. A period it does not know is null, never this month:
 * the ad report once answered "last 90 days" with this month's numbers.
 */
const {
  etDateString, etMonthStart, etMonthEnd, etParts, etQuarterStart, etYearStart, parseETDateTime, addETDays, validCalendarDate,
} = require('../../utils/datetime-et');

const PERIODS = 'month, last_month, quarter, last_quarter, last_30_days or any last_N_days up to 730 (today included), ytd, last_year, YYYY-MM, YYYY-Q1 to YYYY-Q4, YYYY, or two dates as YYYY-MM-DD..YYYY-MM-DD';

const pad = (n) => String(n).padStart(2, '0');
const lastDay = (year, month) => new Date(Date.UTC(year, month, 0)).getUTCDate();
const months = (year, first, last, label) => ({ start: `${year}-${pad(first)}-01`, end: `${year}-${pad(last)}-${lastDay(year, last)}`, label });
const quarter = (year, q) => months(year, q * 3 - 2, q * 3, `Q${q} ${year}`);
const nameOf = (year, month) => parseETDateTime(`${year}-${pad(month)}-15T12:00`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'America/New_York' });

const named = (now, today) => {
  const { year, month } = etParts(now);
  const q = Math.ceil(month / 3);
  return {
    month: { start: etMonthStart(now), end: today, label: 'This Month' },
    last_month: { start: etMonthStart(now, -1), end: etMonthEnd(now, -1), label: 'Last Month' },
    quarter: { start: etQuarterStart(now), end: today, label: 'This Quarter' },
    last_quarter: q === 1 ? quarter(year - 1, 4) : quarter(year, q - 1),
    ytd: { start: etYearStart(now), end: today, label: 'YTD' },
    last_year: months(year - 1, 1, 12, String(year - 1)),
  };
};

const WRITTEN = [
  [/^last_(\d{1,3})_days$/, ([, n], now, today) => (n >= 1 && n <= 730 ? { start: etDateString(addETDays(now, 1 - n)), end: today, label: `Last ${Number(n)} Days` } : null)],
  [/^(\d{4})-(0[1-9]|1[0-2])$/, ([, y, m]) => months(Number(y), Number(m), Number(m), nameOf(y, Number(m)))],
  [/^(\d{4})-q([1-4])$/, ([, y, q]) => quarter(Number(y), Number(q))],
  [/^(20\d{2})$/, ([, y]) => months(Number(y), 1, 12, y)],
  [/^(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})$/, ([, start, end]) => (validCalendarDate(start) && validCalendarDate(end) && start <= end ? { start, end, label: `${start} to ${end}` } : null)],
];

function periodDates(period, now = new Date()) {
  const text = String(period ?? '').trim().toLowerCase().replace(/[\s_]+/g, '_').replace(/^this_/, '');
  const today = etDateString(now);
  const known = named(now, today);
  if (Object.hasOwn(known, text)) return known[text];
  const [pattern, dates] = WRITTEN.find(([p]) => p.test(text)) || [];
  return pattern ? dates(pattern.exec(text), now, today) : null;
}

const unknownPeriod = (period) => `Unknown period "${period}". Use ${PERIODS}.`;

module.exports = { PERIODS, periodDates, unknownPeriod };
