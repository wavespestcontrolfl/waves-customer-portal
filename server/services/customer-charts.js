/**
 * The charts of the Dashboard tab in Customers, for one period of Eastern days. Read-only.
 * A plan customer joins on the day they became a customer and leaves on their exit day, as in recurring-plans-bridge, so
 * the months agree with the Overview.
 */
const { etDateString } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');
const { chartWindow } = require('./chart-window');
const { planMemberRows, exitDateOf, planRateOf, reasonsLeft, keptByJoinMonth, monthKeysEndingAt } = require('./recurring-plans-bridge');

const STAY_MONTHS = 6; // the fewest join months the last chart shows
const MONTHS_TO_MATURE = 4; // a join month is complete 90 days after its last day

async function customerCharts(period, now = new Date()) {
  const { unit, unfinished, buckets } = chartWindow(period, now);
  const [start, end] = [buckets[0].start, buckets.at(-1).end];
  const rows = await planMemberRows();
  const members = rows.filter((row) => planRateOf(row) > 0).map((row) => ({ joined: dateOnlyString(row.conversion_date), left: exitDateOf(row) }));
  const count = (key, bucket) => members.filter((m) => m[key] && m[key] >= bucket.start && m[key] <= bucket.end).length;
  const months = unit === 'month' ? Math.max(STAY_MONTHS, buckets.length) : STAY_MONTHS;
  return {
    period, unit, unfinished,
    buckets: buckets.map((bucket) => ({ ...bucket, joined: count('joined', bucket), left: count('left', bucket) })),
    reasons: reasonsLeft(rows, start, end),
    stayed: keptByJoinMonth(rows, monthKeysEndingAt(end, months + MONTHS_TO_MATURE), etDateString(now)).slice(-months),
  };
}

module.exports = { customerCharts };
