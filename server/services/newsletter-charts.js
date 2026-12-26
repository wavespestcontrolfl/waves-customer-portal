/**
 * The charts of the Dashboard tab in Newsletter, for one period of Eastern days. Read-only.
 * The open rate is what was opened of what was delivered, over the newsletters sent in a week or month. One sent in the
 * last two days has not had its chance to be opened, and a test to a handful of people says nothing: both are left out.
 * Subscribers are as they stand now.
 */
const db = require('../models/db');
const { etDateString } = require('../utils/datetime-et');
const { chartWindow } = require('./chart-window');
const { computeSendRates } = require('./newsletter-analytics');

const OPEN_WAIT_MS = 48 * 60 * 60 * 1000;
const FEWEST_DELIVERED = 20;

async function newsletterCharts(period, now = new Date()) {
  const { unit, unfinished, buckets, from, before } = chartWindow(period, now);
  const [sends, byStatus] = await Promise.all([
    db('newsletter_sends').where({ status: 'sent' }).where('delivered_count', '>=', FEWEST_DELIVERED)
      .where('sent_at', '>=', from).where('sent_at', '<', before).where('sent_at', '<=', new Date(now.getTime() - OPEN_WAIT_MS))
      .select('sent_at', 'delivered_count', 'opened_count'),
    db('newsletter_subscribers').groupBy('status').select('status', db.raw('COUNT(*)::int as people')),
  ]);
  const sent = sends.map((send) => ({ ...send, day: etDateString(send.sent_at) }));
  const all = (list, column) => list.reduce((n, send) => n + Number(send[column] || 0), 0);
  return {
    period, unit, unfinished,
    buckets: buckets.map((bucket) => {
      const inBucket = sent.filter(({ day }) => day >= bucket.start && day <= bucket.end);
      const counts = { delivered_count: all(inBucket, 'delivered_count'), opened_count: all(inBucket, 'opened_count') };
      return { ...bucket, sends: inBucket.length, openRate: computeSendRates(counts).openRate };
    }),
    subscribers: Object.fromEntries(byStatus.map(({ status, people }) => [status, people])),
  };
}

module.exports = { newsletterCharts };
