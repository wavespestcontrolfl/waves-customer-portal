/**
 * The two charts of the Taxes overview: where each dollar goes, and profit over time. Read-only. Every figure is the
 * profit and loss report's own (pnl-report.js), run for the whole period and for each week or month in it.
 */
const db = require('../models/db');
const { chartWindow } = require('./chart-window');
const { buildPnlReport } = require('./pnl-report');

async function figures({ start, end }) {
  const report = await buildPnlReport(db, start, end);
  return {
    revenue: report.revenue.total, jobs: report.cogs.total, office: report.operatingExpenses.total,
    wear: report.deductions.total, profit: report.netIncome, wearComplete: report.deductions.depreciationComplete !== false,
  };
}

async function taxCharts(period, now = new Date()) {
  const { unit, unfinished, buckets } = chartWindow(period, now);
  const total = await figures({ start: buckets[0].start, end: buckets.at(-1).end });
  const read = [];
  // One at a time: each report is a dozen reads.
  for (const bucket of buckets) read.push({ ...bucket, ...(await figures(bucket)) });
  return { period, unit, unfinished, total, buckets: read };
}

module.exports = { taxCharts };
