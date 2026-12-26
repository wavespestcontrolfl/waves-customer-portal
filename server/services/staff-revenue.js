'use strict';

/**
 * What each person's visits brought in, by Eastern work date: the revenue recorded on the visit when it was costed, the
 * Dashboard's own figure. The price on the Schedule is not it: a visit of a monthly plan has none, and two people who timed
 * one visit would each get all of it. Read-only.
 */
const db = require('../models/db');
const { whereNotInternalTestCustomer } = require('./internal-test-customers');
const { dateOnlyString } = require('../utils/date-only');
const { staffWorkDateSql } = require('../utils/staff-time-work-date');

/** Rows { technician_id, day, revenue } for the days from..to, both included. */
function visitRevenue(from, to, conn = db) {
  return conn('service_records').modify(whereNotInternalTestCustomer, 'service_records.customer_id')
    .where('service_date', '>=', from).where('service_date', '<=', to)
    .whereNotNull('technician_id').whereNotNull('revenue')
    .groupBy('technician_id', 'service_date')
    .select('technician_id', conn.raw("to_char(service_date, 'YYYY-MM-DD') as day"), conn.raw('SUM(revenue)::float as revenue'));
}

/** Adds up one person's rows from..to. */
const revenueOf = (rows, id, from, to = from) => rows
  .filter((row) => row.technician_id === id && row.day >= from && row.day <= to)
  .reduce((all, row) => all + row.revenue, 0);

// Today's jobs of each person: how many are done, and the minutes so far, a job still open counted up to now.
const jobsToday = (today, conn) => conn('time_entries').where('entry_type', 'job').where('status', '!=', 'voided')
  .whereRaw(`${staffWorkDateSql()} = ?::date`, [today])
  .groupBy('technician_id')
  .select('technician_id', conn.raw("(COUNT(*) FILTER (WHERE status <> 'active'))::int as jobs"),
    conn.raw("SUM(COALESCE(duration_minutes, GREATEST(EXTRACT(EPOCH FROM (now() - clock_in)) / 60, 0)))::float as minutes"));

/**
 * The daily summaries of from..today with the revenue of the visits, and today's jobs as they finish: a summary is written
 * at clock-out, so until then it has none. A day with work and no summary yet gets a row of its own, without hours.
 */
async function withWorkSoFar(dailies, from, today, conn = db) {
  const [revenue, jobs] = await Promise.all([visitRevenue(from, today, conn), jobsToday(today, conn)]);
  const key = (id, day) => `${id} ${day}`;
  const rows = new Map(dailies.map((row) => [key(row.technician_id, dateOnlyString(row.work_date)), { ...row, revenue_generated: 0 }]));
  const rowOf = (id, day) => {
    if (!rows.has(key(id, day))) rows.set(key(id, day), { technician_id: id, work_date: day, job_count: 0, total_job_minutes: 0, total_shift_minutes: 0, revenue_generated: 0 });
    return rows.get(key(id, day));
  };
  for (const row of revenue) rowOf(row.technician_id, row.day).revenue_generated = row.revenue;
  for (const row of jobs) Object.assign(rowOf(row.technician_id, today), { job_count: row.jobs, total_job_minutes: row.minutes });
  return [...rows.values()];
}

module.exports = { visitRevenue, revenueOf, withWorkSoFar };
