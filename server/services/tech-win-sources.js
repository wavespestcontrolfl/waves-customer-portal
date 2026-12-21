'use strict';
const { etDateString } = require('../utils/datetime-et');
const { LADDER_TIERS, SERVICE_RATE_CAPS_BPS } = require('./dynamic-sales-ladder');
const { getPolicyForPayment, getPolicyStrict, withMonthRank, isOverMonthlyCap } = require('./review-incentives');
const { SOURCE_TYPE } = require('./payroll-commission');

// Credit only the seller on record at acceptance, independently of commission.
function accepted(conn, id, since, now, protect) {
  return conn('estimates as e')
    .where({ 'e.sold_by_technician_id': id, 'e.status': 'accepted', 'e.archived_at': null }).whereNotNull('e.customer_id')
    .whereColumn('e.sold_by_set_at', '<=', 'e.accepted_at').whereBetween('e.accepted_at', [since, now])
    .modify(protect, 'e').select('e.id as sourceId', 'e.accepted_at as at');
}

async function creditedReviews(conn, id, since, now, protect, claim) {
  // Key by review so a replacement payout cannot trigger a second banner.
  const policy = await (claim ? getPolicyForPayment : getPolicyStrict)(conn).catch((err) => {
    if (err.code !== 'review_policy_malformed') throw err;
    return null;
  });
  if (!policy) return [];
  const creditedAt = conn.raw(`case when p.attribution_snapshot->>'technicianAssignedAtMs' ~ '^[0-9]{13}$'
    then to_timestamp((p.attribution_snapshot->>'technicianAssignedAtMs')::bigint / 1000.0)
    else p.created_at end`);
  const payouts = conn('review_incentive_payouts as p')
    .join('google_reviews as g', 'g.id', 'p.google_review_id')
    .where({ 'p.technician_id': id, 'p.source': 'google_review' })
    .whereColumn('g.customer_id', 'p.customer_id').whereNull('g.missing_since')
    .where((q) => q.whereNull('g.link_source').orWhereNotIn('g.link_source', ['click_auto', 'manual_no_visit']))
    .whereBetween('g.star_rating', [policy.minRating, 5]).whereIn('p.status', ['earned', 'paid'])
    .where('p.amount_cents', '>', 0).where('p.earned_at', '<=', now).whereBetween(creditedAt, [since, now])
    .modify(protect, 'p', 'g').select('p.status', 'g.id as sourceId', { at: creditedAt });
  if (!policy.monthlyCapCount) return payouts;
  const rows = await withMonthRank(conn, payouts, { minRating: policy.minRating });
  return rows.filter((row) => row.month_rank && !isOverMonthlyCap(row, policy.monthlyCapCount))
    .map(({ sourceId, at }) => ({ sourceId, at }));
}

async function higherTiers(conn, id, since, now, protect, claim) {
  const sales = conn('estimates as e').where('e.sold_by_technician_id', id)
    // A retired wizard draft uses its first valid booking as its sale date.
    .where((q) => q.whereNull('e.archived_at')
      .orWhere({ 'e.source': 'quote_wizard', 'e.status': 'draft', 'e.accepted_at': null }))
    .whereNotNull('e.customer_id')
    .select('e.id', 'e.customer_id', 'e.sold_by_set_at',
      conn.raw(`coalesce(e.accepted_at, case when e.source = 'quote_wizard' then
        (select ss.created_at from scheduled_services ss
          where ss.source_estimate_id = e.id and ss.status <> 'cancelled'
          order by ss.created_at limit 1 ${claim ? 'for share nowait' : ''}) end) as sale_at`));
  const locks = await conn.from(sales.as('sale'))
    .join('commission_plan_events as p', 'p.estimate_id', 'sale.id')
    .where({ 'p.technician_id': id, 'p.is_recurring': true, 'p.quality_floor_applied': false })
    .whereColumn('p.customer_id', 'sale.customer_id').whereNull('p.cancelled_on')
    .whereColumn('sale.sold_by_set_at', '<=', 'sale.sale_at')
    .whereRaw("(sale.sale_at at time zone 'America/New_York')::date = p.accepted_on")
    .where('sale.sale_at', '<=', now).whereBetween('p.created_at', [since, now])
    .whereNotExists(conn('commission_plan_events as prior').where('prior.technician_id', id)
      .where('prior.is_recurring', true).where('prior.quality_floor_applied', false)
      .whereColumn('prior.locked_rate_bps', '>=', 'p.locked_rate_bps')
      .whereColumn('prior.created_at', '<', 'p.created_at'))
    .modify(protect, 'sale', 'p').select('p.service_category', 'p.ladder_tier', 'p.locked_rate_bps', 'p.created_at as at');
  return locks.filter((p) => p.locked_rate_bps <= SERVICE_RATE_CAPS_BPS[p.service_category]
    && LADDER_TIERS.slice(1).some((tier) => tier.key === p.ladder_tier && tier.rateBps === p.locked_rate_bps))
    .map((p) => ({ sourceId: `${p.ladder_tier}-${p.locked_rate_bps}`, at: p.at }));
}

function finalizedCommissions(conn, id, since, now, protect) {
  return conn('payroll_checks as c').join('payroll_runs as r', 'r.id', 'c.run_id')
    .where({ 'c.technician_id': id, 'c.status': 'finalized', 'r.status': 'finalized' })
    .where('c.commission_cents', '>', 0).where('c.pay_date', '<=', etDateString(now)).where('r.finalized_at', '<=', now)
    .whereExists(conn('payroll_pay_lines as l').whereColumn('l.check_id', 'c.id')
      .where({ 'l.technician_id': id, 'l.kind': 'commission', 'l.status': 'paid', 'l.source_type': SOURCE_TYPE })
      .where('l.amount_cents', '>', 0).modify(protect, 'l'))
    .whereRaw("greatest(r.finalized_at, c.pay_date::timestamp at time zone 'America/New_York') >= ?", [since])
    .modify(protect, 'c', 'r').select('c.id as sourceId', 'r.finalized_at as at');
}

async function readWinSources(conn, id, since, now, only) {
  const sources = { commission: finalizedCommissions, tier: higherTiers, review: creditedReviews, estimate: accepted };
  // At handoff, defer on concurrent edits and hold the credit only through the claim.
  const protect = (q, ...tables) => { if (only) q.forShare(...tables).noWait(); };
  const events = [];
  for (const kind of only ? [only] : Object.keys(sources)) {
    const rows = await sources[kind](conn, id, since, now, protect, only);
    events.push(...rows.map((row) => ({ kind, ...row })));
  }
  return events;
}
module.exports = { readWinSources };
