/**
 * The charts of the Dashboard tab in Banking, for one period of Eastern days. Read-only.
 * In is customer payments by the day they were paid. Out is expenses by their date and Stripe's fees by the day they were
 * taken. These are getCashFlow's own figures, so the chart and the Intelligence Bar agree.
 */
const db = require('../models/db');
const { chartWindow } = require('./chart-window');
const StripeBanking = require('./stripe-banking');

const cents = (n) => Math.round((Number(n) || 0) * 100) / 100;

async function spendingByCategory(start, end) {
  const rows = await db('expenses as e').leftJoin('expense_categories as c', 'c.id', 'e.category_id')
    .whereBetween('e.expense_date', [start, end])
    .groupBy('c.name').select('c.name', db.raw('SUM(e.amount) as total'));
  // The pay run category is named with a note for the bookkeeper: "Payroll (counted from pay runs)".
  return rows.map(({ name, total }) => ({ name: name && name.replace(/ \(.*\)$/, ''), total: cents(total) })).sort((a, b) => b.total - a.total);
}

async function bankingCharts(period, now = new Date()) {
  const { unit, unfinished, buckets } = chartWindow(period, now);
  const [start, end] = [buckets[0].start, buckets.at(-1).end];
  const [{ daily, summary }, categories] = await Promise.all([StripeBanking.getCashFlow(start, end), spendingByCategory(start, end)]);
  return {
    period, unit, unfinished,
    buckets: buckets.map((bucket) => {
      const days = daily.filter(({ date }) => date >= bucket.start && date <= bucket.end);
      return { ...bucket, in: cents(days.reduce((all, d) => all + d.revenue, 0)), out: cents(days.reduce((all, d) => all + d.expenses + d.fees, 0)) };
    }),
    categories, stripeFees: summary.stripe_fees,
  };
}

module.exports = { bankingCharts };
