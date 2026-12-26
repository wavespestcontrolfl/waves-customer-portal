/**
 * The charts of the Dashboard tab in Services, for one period of Eastern days. Read-only, office only.
 * Money by service line is the revenue overview's (service-line.js), ZIPs are profit-by-zip.js, and customers with two or
 * more services are the month-end counts cross-sell-rate.js stores, then today's. A margin counts only visits with a cost.
 */
const db = require('../models/db');
const { etMonthStart } = require('../utils/datetime-et');
const { chartWindow } = require('./chart-window');
const { getCrossSellSummary } = require('./cross-sell-rate');
const { whereNotInternalTestCustomer } = require('./internal-test-customers');
const { computeProfitByZip } = require('./profit-by-zip');
const { serviceLineTotals } = require('./service-line');

const MONTHS_KEPT = 36;

async function moneyByLine(from, to) {
  const visits = await db('service_records').modify(whereNotInternalTestCustomer, 'service_records.customer_id')
    .where('status', 'completed').whereBetween('service_date', [from, to]).select('service_type', 'revenue', 'total_job_cost');
  const costed = serviceLineTotals(visits.filter((visit) => visit.total_job_cost !== null));
  return Object.entries(serviceLineTotals(visits)).map(([line, { revenue, services }]) => ({
    line, revenue, visits: services, costed: costed[line]?.services || 0,
    margin: costed[line]?.revenue > 0 ? ((costed[line].revenue - costed[line].cost) / costed[line].revenue) * 100 : null,
  })).sort((a, b) => b.revenue - a.revenue);
}

// The stored months of the period, and today when the period runs up to it.
async function moreThanOne(period, from, to, now) {
  const { series, now: today, sources, pestOnly, pestOnlyTotal } = await getCrossSellSummary({ months: MONTHS_KEPT });
  const point = ({ recurringCustomers, multiServiceCustomers }) => ({ customers: recurringCustomers, withMore: multiServiceCustomers });
  const months = series.filter(({ month }) => month >= `${from.slice(0, 7)}-01` && month <= to).map((stored) => ({ month: stored.month, ...point(stored) }));
  if (period !== 'last_year') months.push({ month: etMonthStart(now), today: true, ...point(today) });
  return { months, sources, pestOnly, pestOnlyTotal };
}

async function serviceCharts(period, now = new Date()) {
  const { unit, unfinished, buckets } = chartWindow(period, now);
  const [from, to] = [buckets[0].start, buckets.at(-1).end];
  const [lines, more, areas] = await Promise.all([
    moneyByLine(from, to), moreThanOne(period, from, to, now), computeProfitByZip({ now, window: { from, to }, by: 'profit' }),
  ]);
  return { period, unit, unfinished, buckets, lines, more, zips: areas.zips };
}

module.exports = { moneyByLine, serviceCharts };
