/**
 * Revenue, job profit, callbacks and lost plan customers by the customer's ZIP, last 12 months. Read-only.
 * GET /api/admin/dashboard/profit-by-zip (Profit tab). Job profit is service_records.gross_profit (revenue less labor,
 * products and drive); callbacks count completed visits the Schedule marks is_callback, as the Callback Rate tile does;
 * a lost customer is a former plan member by the recurring-plans bridge's own exit date.
 */
const db = require('../models/db');
const { etDateString, addETDays } = require('../utils/datetime-et');
const { excludeInternalTestCustomers } = require('./mrr-breakdown');
const { planMemberRows, planRateOf, exitDateOf } = require('./recurring-plans-bridge');

const TOP_ZIPS = 8;
const ZIP_SQL = "COALESCE(NULLIF(LEFT(TRIM(c.zip), 5), ''), 'No ZIP')";
const COUNTS = ['revenue', 'profit', 'visits', 'callbacks', 'cancels'];
const emptyRow = (zip) => ({ zip, ...Object.fromEntries(COUNTS.map((key) => [key, 0])) });
const addTo = (target, row) => { for (const key of COUNTS) target[key] += Number(row[key]) || 0; };

// The biggest ZIPs by revenue, or by profit; the rest fold into one "Other" row, so every column still adds up.
function topZips(rows, by = 'revenue') {
  const sorted = [...rows].sort((a, b) => b[by] - a[by] || a.zip.localeCompare(b.zip));
  if (sorted.length <= TOP_ZIPS + 1) return sorted;
  const other = emptyRow('Other');
  sorted.slice(TOP_ZIPS).forEach((row) => addTo(other, row));
  return [...sorted.slice(0, TOP_ZIPS), other];
}

/** The last 12 months, or the ET days of `window` ({ from, to }). */
async function computeProfitByZip({ conn = db, now = new Date(), window = { from: etDateString(addETDays(now, -364)), to: etDateString(now) }, by } = {}) {
  const [money, visits, members] = await Promise.all([
    conn('service_records as sr').join('customers as c', 'c.id', 'sr.customer_id')
      .where('sr.status', 'completed').whereBetween('sr.service_date', [window.from, window.to])
      .modify(excludeInternalTestCustomers(conn))
      .select(conn.raw(`${ZIP_SQL} AS zip`)).sum({ revenue: 'sr.revenue', profit: 'sr.gross_profit' }).groupByRaw('1'),
    conn('scheduled_services as ss').join('customers as c', 'c.id', 'ss.customer_id')
      .where('ss.status', 'completed').whereBetween('ss.scheduled_date', [window.from, window.to])
      .modify(excludeInternalTestCustomers(conn))
      .select(conn.raw(`${ZIP_SQL} AS zip, COUNT(*) AS visits, COUNT(*) FILTER (WHERE ss.is_callback) AS callbacks`)).groupByRaw('1'),
    planMemberRows(conn, [conn.raw(`${ZIP_SQL} AS zip`)]),
  ]);
  const cancels = members
    .filter((row) => planRateOf(row) > 0 && exitDateOf(row) >= window.from && exitDateOf(row) <= window.to)
    .map((row) => ({ zip: row.zip, cancels: 1 }));
  const byZip = new Map();
  for (const row of [...money, ...visits, ...cancels]) {
    if (!byZip.has(row.zip)) byZip.set(row.zip, emptyRow(row.zip));
    addTo(byZip.get(row.zip), row);
  }
  return { window, zips: topZips([...byZip.values()], by) };
}

module.exports = { computeProfitByZip, topZips };
