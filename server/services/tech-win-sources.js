'use strict';

const { etDateString } = require('../utils/datetime-et');
const { LADDER_TIERS, SERVICE_RATE_CAPS_BPS } = require('./dynamic-sales-ladder');
const { getPolicyStrict, withMonthRank, isOverMonthlyCap } = require('./review-incentives');
const { SOURCE_TYPE } = require('./payroll-commission');

// No prospect, current route assignment, estimate author or message recipient
// can stand in for a recorded seller. A sale is not a commission decision.
function accepted(conn, id) {
  return conn('estimates as e')
    .where({ 'e.sold_by_technician_id': id, 'e.status': 'accepted' })
    .whereNull('e.archived_at').whereNotNull('e.customer_id')
    .whereColumn('e.sold_by_set_at', '<=', 'e.accepted_at');
}

async function creditedReviews(conn, id, since, now) {
  // Only an actual credit, still matched to the same review and customer.
  // One stable key per review even if an office correction replaces a payout.
  const policy = await getPolicyStrict(conn).catch((err) => {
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
    .where('p.amount_cents', '>', 0).where('p.earned_at', '<=', now)
    .whereBetween(creditedAt, [since, now])
    .select('p.status', 'g.id as sourceId', { at: creditedAt });
  if (!policy.monthlyCapCount) return payouts;
  const rows = await withMonthRank(conn, payouts, { minRating: policy.minRating });
  return rows.filter((row) => row.month_rank && !isOverMonthlyCap(row, policy.monthlyCapCount))
    .map(({ sourceId, at }) => ({ sourceId, at }));
}

async function higherTiers(conn, id, since, now) {
  // First attainment of each actual locked ladder rate. A capped or
  // previewed rate, a flat sale and a repeat at the same tier do not count.
  // Match verified-commission-plan's sale boundary, including self-booked quotes.
  const sales = conn('estimates as e').where('e.sold_by_technician_id', id)
    // Booking retires a successful wizard draft. Only the first valid
    // booking below can supply the sale date for that archived draft.
    .where((q) => q.whereNull('e.archived_at')
      .orWhere({ 'e.source': 'quote_wizard', 'e.status': 'draft', 'e.accepted_at': null }))
    .whereNotNull('e.customer_id')
    .select('e.id', 'e.customer_id', 'e.sold_by_set_at',
      conn.raw(`coalesce(e.accepted_at, case when e.source = 'quote_wizard' then
        (select min(ss.created_at) from scheduled_services ss
          where ss.source_estimate_id = e.id and ss.status <> 'cancelled') end) as sale_at`));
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
    .select('p.service_category', 'p.ladder_tier', 'p.locked_rate_bps', 'p.created_at as at');
  return locks.filter((p) => p.locked_rate_bps <= SERVICE_RATE_CAPS_BPS[p.service_category]
    && LADDER_TIERS.slice(1).some((tier) => tier.key === p.ladder_tier && tier.rateBps === p.locked_rate_bps))
    .map((p) => ({ sourceId: `${p.ladder_tier}-${p.locked_rate_bps}`, at: p.at }));
}

function finalizedCommissions(conn, id, since, now) {
  // Mirror Friday pay proof. A finalized future check waits for payday.
  return conn('payroll_checks as c').join('payroll_runs as r', 'r.id', 'c.run_id')
    .where({ 'c.technician_id': id, 'c.status': 'finalized', 'r.status': 'finalized' })
    .where('c.commission_cents', '>', 0).where('c.pay_date', '<=', etDateString(now))
    .where('r.finalized_at', '<=', now)
    .whereExists(conn('payroll_pay_lines as l').whereColumn('l.check_id', 'c.id')
      .where({ 'l.technician_id': id, 'l.kind': 'commission', 'l.status': 'paid', 'l.source_type': SOURCE_TYPE })
      .where('l.amount_cents', '>', 0))
    .whereRaw("greatest(r.finalized_at, c.pay_date::timestamp at time zone 'America/New_York') >= ?", [since])
    .select('c.id as sourceId', 'r.finalized_at as at');
}

async function readWinSources(conn, id, since, now) {
  const sources = {
    commission: await finalizedCommissions(conn, id, since, now),
    tier: await higherTiers(conn, id, since, now),
    review: await creditedReviews(conn, id, since, now),
    estimate: await accepted(conn, id).whereBetween('e.accepted_at', [since, now])
      .select('e.id as sourceId', 'e.accepted_at as at'),
  };
  return Object.entries(sources).flatMap(([kind, rows]) => rows.map((row) => ({ kind, ...row })));
}

module.exports = { readWinSources };
