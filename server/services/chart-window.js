/** The times a Dashboard tab can show (Quotes, Banking, Customers, Invoices), as Eastern days cut into weeks or months. */
const { etDateString, etMonthEnd, etMonthStart, parseETDateTime } = require('../utils/datetime-et');
const { addStaffWorkDays } = require('../utils/staff-time-work-date');

const PERIODS = ['month', '30d', '90d', '6m', 'year', 'last_year'];

// Seven days each. A period of 30 or 90 days ends on a full week, so the odd days fall at its start: a few days there
// join the first full week, because on their own they would read as a slow one.
function weeklyBuckets(period, today) {
  const days = { '30d': 30, '90d': 90 }[period];
  const from = days ? addStaffWorkDays(today, 1 - days) : etMonthStart(parseETDateTime(`${today}T12:00`));
  const starts = [from];
  let next = days && days % 7 >= 4 ? days % 7 : 7 + ((days || 0) % 7);
  for (; addStaffWorkDays(from, next) <= today; next += 7) starts.push(addStaffWorkDays(from, next));
  return starts.map((start, i) => ({ start, end: starts[i + 1] ? addStaffWorkDays(starts[i + 1], -1) : today }));
}

function monthlyBuckets(period, now) {
  const month = Number(etDateString(now).slice(5, 7));
  const [first, last] = { '6m': [-5, 0], year: [1 - month, 0], last_year: [-11 - month, -month] }[period];
  return Array.from({ length: last - first + 1 }, (_, i) => ({
    start: etMonthStart(now, first + i), end: first + i === 0 ? etDateString(now) : etMonthEnd(now, first + i),
  }));
}

/** The period as `buckets` of ET days, weeks up to 90 days and calendar months past that, and its first and last instants. */
function chartWindow(period, now = new Date()) {
  const weekly = ['month', '30d', '90d'].includes(period);
  const buckets = weekly ? weeklyBuckets(period, etDateString(now)) : monthlyBuckets(period, now);
  return {
    unit: weekly ? 'week' : 'month', buckets, unfinished: ['month', '6m', 'year'].includes(period),
    from: parseETDateTime(`${buckets[0].start}T00:00`), before: parseETDateTime(`${addStaffWorkDays(buckets.at(-1).end, 1)}T00:00`),
  };
}

/** Keeps the rows whose `day` ('YYYY-MM-DD') falls in the bucket. */
const inBucket = (rows, { start, end }) => rows.filter(({ day }) => day >= start && day <= end);

/** Answers GET ...?period= with `read(period)`; `usual` is the time when none is asked for. */
function sendCharts(usual, read) {
  return async (req, res, next) => {
    try {
      const { period = usual } = req.query;
      if (!PERIODS.includes(period)) return res.status(400).json({ error: `period must be one of ${PERIODS.join(', ')}` });
      return res.json(await read(period));
    } catch (err) { return next(err); }
  };
}

module.exports = { PERIODS, chartWindow, inBucket, sendCharts };
