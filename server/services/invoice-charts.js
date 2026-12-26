/**
 * The charts of the Dashboard tab in Invoices, for one period of Eastern days. Read-only.
 * What is owed is the receivables read every other screen uses, as it stands now. Days to pay runs from the first time an
 * invoice was sent to the day it was paid, and counts in the week or month it was paid. An invoice paid without being sent
 * is left out.
 */
const db = require('../models/db');
const { etDateString } = require('../utils/datetime-et');
const { chartWindow } = require('./chart-window');
const { executeDashboardTool } = require('./intelligence-bar/dashboard-tools');
const { excludeInternalTestCustomers } = require('./mrr-breakdown');

// A resend can move the invoice's own times, so the sends in the activity log count too.
const FIRST_SENT = 'LEAST(i.sent_at, i.sms_sent_at, i.email_sent_at, logged.at)';

function paidInvoices(from, before) {
  const logged = db('activity_log').where('action', 'invoice_sent').groupByRaw("metadata->>'invoiceId'")
    .select(db.raw("metadata->>'invoiceId' as invoice_id"), db.raw('MIN(created_at) as at')).as('logged');
  return db('invoices as i').leftJoin(logged, 'logged.invoice_id', db.raw('i.id::text')).join('customers as c', 'c.id', 'i.customer_id').modify(excludeInternalTestCustomers(db))
    .where('i.status', 'paid').whereNull('i.archived_at').where('i.paid_at', '>=', from).where('i.paid_at', '<', before)
    .whereRaw(`${FIRST_SENT} IS NOT NULL`)
    .select('i.paid_at', db.raw(`GREATEST(EXTRACT(EPOCH FROM i.paid_at - ${FIRST_SENT}) / 86400, 0)::float as days`));
}

async function invoiceCharts(period, now = new Date()) {
  const { unit, unfinished, buckets, from, before } = chartWindow(period, now);
  const [owed, paid] = await Promise.all([executeDashboardTool('get_outstanding_balances', { min_amount: 0 }), paidInvoices(from, before)]);
  if (owed.error) throw new Error(`receivables read failed: ${owed.error}`);
  const invoices = paid.map((invoice) => ({ day: etDateString(invoice.paid_at), days: invoice.days }));
  return {
    period, unit, unfinished,
    aging: owed.aging,
    buckets: buckets.map((bucket) => {
      const inBucket = invoices.filter(({ day }) => day >= bucket.start && day <= bucket.end);
      const days = inBucket.reduce((all, invoice) => all + invoice.days, 0);
      return { ...bucket, paid: inBucket.length, days: inBucket.length ? days / inBucket.length : null };
    }),
  };
}

module.exports = { invoiceCharts };
