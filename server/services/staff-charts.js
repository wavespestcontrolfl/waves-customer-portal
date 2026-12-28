/**
 * The charts of the Dashboard tab in Staff, for one period of Eastern work dates. Read-only, office only. Paid hours are
 * the clocked shift less a stored unpaid meal, from the daily summaries. A shift still open is not in them yet.
 */
const db = require('../models/db');
const { chartWindow, inBucket } = require('./chart-window');
const { visitRevenue, revenueOf } = require('./staff-revenue');

const PAID_MINUTES = 'GREATEST(d.total_shift_minutes - COALESCE(d.unpaid_meal_minutes, 0), 0)';

const daysWorked = (from, to) => db('time_entry_daily_summary as d').join('technicians as t', 't.id', 'd.technician_id')
  .whereBetween('d.work_date', [from, to])
  .select('t.id', 't.name', 'd.job_count as jobs', db.raw("to_char(d.work_date, 'YYYY-MM-DD') as day"),
    db.raw(`${PAID_MINUTES}::float as paid`), db.raw('COALESCE(d.total_job_minutes, 0)::float as on_jobs'));

const total = (rows, key) => rows.reduce((all, row) => all + row[key], 0);

// Only people who did a job: an office day earns no revenue of its own.
function revenueAnHour(rows) {
  const people = [...new Set(rows.map(({ id }) => id))].map((id) => rows.filter((row) => row.id === id));
  return people.filter((days) => total(days, 'jobs') > 0 && total(days, 'paid') > 0)
    .map((days) => ({ id: days[0].id, name: days[0].name, hours: total(days, 'paid') / 60, revenue: total(days, 'revenue') }))
    .sort((a, b) => b.revenue / b.hours - a.revenue / a.hours);
}

async function staffCharts(period, now = new Date()) {
  const { unit, unfinished, buckets } = chartWindow(period, now);
  const [from, to] = [buckets[0].start, buckets.at(-1).end];
  const [days, earned] = await Promise.all([daysWorked(from, to), visitRevenue(from, to)]);
  const rows = days.map((row) => ({ ...row, revenue: revenueOf(earned, row.id, row.day) }));
  return {
    period, unit, unfinished, techs: revenueAnHour(rows),
    buckets: buckets.map((bucket) => {
      const worked = inBucket(rows, bucket);
      return { ...bucket, paidHours: total(worked, 'paid') / 60, jobHours: total(worked, 'on_jobs') / 60 };
    }),
  };
}

module.exports = { staffCharts };
