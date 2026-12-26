/**
 * The first three charts of the Dashboard's Business tab, for one period of Eastern days. Read-only.
 * Office cost per stop is the figure stored each month (monthly-financial-snapshot.js), so a month still running has none.
 * Who did the stops is ops-buyer-metrics.js. Stops an hour is the Stops / Hour tile's: visits over the hours logged on them,
 * read from the visits themselves, because the daily tile history holds month-to-date values only.
 */
const db = require('../models/db');
const { chartWindow, inBucket } = require('./chart-window');
const { whereNotInternalTestCustomer } = require('./internal-test-customers');
const { getOfficeCostPerStopSeries } = require('./monthly-financial-snapshot');
const { stopsByOwner } = require('./ops-buyer-metrics');

const MONTHS_KEPT = 36;

const visitsByDay = (from, to) => db('service_records').modify(whereNotInternalTestCustomer, 'service_records.customer_id')
  .whereBetween('service_date', [from, to]).whereNotNull('revenue').where('labor_hours', '>', 0)
  .groupBy('service_date').select(db.raw("to_char(service_date, 'YYYY-MM-DD') as day, COUNT(*)::int as stops, SUM(labor_hours)::float as hours"));

async function officeCost(from, to) {
  const { months } = await getOfficeCostPerStopSeries({ months: MONTHS_KEPT, db });
  return months.filter(({ month }) => month >= `${from.slice(0, 7)}-01` && month <= to)
    .map((stored) => ({ month: stored.month, stops: stored.paidStops, perStop: stored.officeCostPerStop, ownerTime: stored.ownerAllowance > 0 }));
}

async function businessCharts(period, now = new Date()) {
  const { unit, unfinished, buckets } = chartWindow(period, now);
  const [from, to] = [buckets[0].start, buckets.at(-1).end];
  const [office, owner, days] = await Promise.all([officeCost(from, to), stopsByOwner(db, from, to), visitsByDay(from, to)]);
  return {
    period, unit, unfinished, office, owner,
    buckets: buckets.map((bucket) => {
      const rows = inBucket(days, bucket);
      return { ...bucket, stops: rows.reduce((all, row) => all + row.stops, 0), hours: rows.reduce((all, row) => all + row.hours, 0) };
    }),
  };
}

module.exports = { businessCharts };
