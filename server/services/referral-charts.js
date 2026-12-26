/**
 * The charts of the Overview tab in Referrals, for one period of Eastern days. Read-only.
 * A referral counts in the period it was made, whatever became of it since. A replaced one (superseded) never counts as
 * a customer. Link opens are the unique ones.
 */
const db = require('../models/db');
const { etDateString } = require('../utils/datetime-et');
const { chartWindow } = require('./chart-window');

const BECAME_CUSTOMER = "(r.status IN ('signed_up', 'credited') AND r.referrer_reward_status IS DISTINCT FROM 'superseded')";

async function referralCharts(period, now = new Date()) {
  const { unit, unfinished, buckets, from, before } = chartWindow(period, now);
  const inPeriod = (table, column) => db(table).where(column, '>=', from).where(column, '<', before);
  const [referrals, opens] = await Promise.all([
    inPeriod('referrals as r', 'r.created_at').leftJoin('referral_promoters as p', 'p.id', 'r.promoter_id')
      .select('r.created_at', 'r.promoter_id', 'p.first_name', 'p.last_name', db.raw(`${BECAME_CUSTOMER} as customer`)),
    inPeriod('referral_clicks', 'created_at').where({ is_unique: true }).count('* as n').first(),
  ]);
  const made = referrals.map((referral) => etDateString(referral.created_at));
  const promoters = new Map();
  for (const { promoter_id: id, first_name: first, last_name: last } of referrals.filter((r) => r.customer && r.promoter_id)) {
    const sofar = promoters.get(id)?.customers || 0;
    promoters.set(id, { id, name: [first, last].filter(Boolean).join(' ') || 'No name', customers: sofar + 1 });
  }
  return {
    period, unit, unfinished,
    buckets: buckets.map((bucket) => ({ ...bucket, referrals: made.filter((day) => day >= bucket.start && day <= bucket.end).length })),
    steps: { opened: Number(opens.n), referred: referrals.length, customers: referrals.filter((r) => r.customer).length },
    promoters: [...promoters.values()].sort((a, b) => b.customers - a.customers || a.name.localeCompare(b.name)).slice(0, 6),
  };
}

module.exports = { referralCharts };
