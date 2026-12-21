const { computeMrrBreakdown, mrrPopulationQuery, excludeInternalTestCustomers } = require('./mrr-breakdown');
const { MEMBERSHIP_TIER_SQL, MONTHLY_LANE_SQL } = require('./billing-lane');
const { etMonthStart, etDateString } = require('../utils/datetime-et');
const logger = require('./logger');

// Knex writes the whole statement, bound values included, into err.message, so
// a failed batch upsert would log every customer's price: log Postgres's reason.
const dbReason = (err) => `${err?.code ? `${err.code} ` : ''}${String(err?.message || err).split(' - ').pop()}`;

// The payment-pending annual-prepay ids computeMrrBreakdown unions into its
// population (those rows sit on billing_mode 'per_application' until the
// prepay invoice is PAID, so the monthly-lane predicate alone would drop
// them). The AGGREGATE by-tier query unions the SAME set or the tiers stop
// reconciling to the same snapshot row's total_mrr (Codex #3669 r1 P1).
// The LONGITUDINAL per-customer query (customerRateRows) deliberately does
// NOT — see its comment (Codex #3669 r2 P2).
// Returns NULL on a lookup failure — never an empty array (Codex r14): an
// unavailable lookup is not proof that no pending accounts exist, and under
// the narrowed lane population a false-empty set would drop every pending
// prepay account. READ surfaces may degrade a null to "no union" (a live
// tile heals on the next request); the snapshot WRITER must not persist on
// null (recordMrrSnapshot skips the write and the previous row stands).
async function pendingPrepayIds(conn) {
  const { getPaymentPendingCustomerIds } = require('./annual-prepay-renewals');
  // throwOnError: the inner table probe must REJECT on a failed schema
  // probe instead of caching "no table" and resolving empty (Codex r15) —
  // otherwise this wrapper's null failure signal could never fire.
  const set = await Promise.resolve()
    .then(() => getPaymentPendingCustomerIds(etDateString(), conn, { throwOnError: true }))
    .catch(() => null);
  return set == null ? null : [...set];
}

// By-tier MRR over the SAME population computeMrrBreakdown uses (active,
// not-deleted, monthly_rate > 0, monthly lane OR payment-pending prepay,
// internal/test accounts excluded — mrrPopulationQuery is shared, not
// re-implemented, so the two can't drift), so the snapshot's tiers reconcile
// to its total AND match the live trend population.
// db is lazy-required so this module (and its tests) load without knex.
// `pendingIds`: pre-fetched pending-prepay ids — recordMrrSnapshot fetches
// ONE set and passes it to both this and computeMrrBreakdown, so a transient
// lookup failure between the two reads can't persist a snapshot whose
// by_tier disagrees with its own total_mrr (Codex #3669 r4). Three states,
// same contract as computeMrrBreakdown (Codex r15): omitted/undefined =
// fetched here (fail-soft); an array = used as-is; explicit NULL = the
// caller's shared lookup failed — degrade to no union WITHOUT refetching,
// so sibling reads in one response degrade identically. The snapshot
// WRITER never reaches here with null (it aborts first).
async function tierBreakdown(conn, pendingIds = undefined) {
  conn = conn || require('../models/db');
  const rows = await mrrPopulationQuery(conn, pendingIds !== undefined ? (pendingIds || []) : ((await pendingPrepayIds(conn)) || []))
    .select('c.waveguard_tier as waveguard_tier', conn.raw('SUM(c.monthly_rate) as mrr'), conn.raw('COUNT(*) as count'))
    .groupBy('c.waveguard_tier');
  return rows.map((r) => ({
    tier: r.waveguard_tier || 'None',
    mrr: parseFloat(r.mrr || 0),
    count: parseInt(r.count || 0, 10),
  }));
}

// Per-customer monthly_rate over the STABLE monthly-lane population (active,
// not-deleted, monthly_rate > 0, monthly lane, internal/test excluded). Feeds
// true point-in-time MRR retention: "what each customer was paying in month X"
// instead of applying today's rate retroactively.
//
// The payment-pending prepay union is deliberately EXCLUDED here (Codex #3669
// r2 P2): it is a transient collections overlay, and these rows are the
// LONGITUDINAL per-customer snapshots the Net MRR bridge diffs month over
// month. Unioning a pending customer in month M and then paying the prepay
// (which stamps billing_mode 'annual_prepay' and removes the id from month
// M+1's population) would make buildBridgeMonths classify a SUCCESSFUL prepay
// collection as churned MRR (mrr-bridge.js prior-only branch). The pending set
// stays aggregate-only: total_mrr / at_risk_mrr / by_tier carry it; the
// per-customer rows therefore sum to the committed monthly-lane population,
// not to total_mrr — by design. db is lazy-required so this module loads
// without knex.
async function customerRateRows(conn) {
  conn = conn || require('../models/db');
  const rows = await mrrPopulationQuery(conn)
    .select('c.id as customer_id', 'c.monthly_rate as monthly_rate', 'c.waveguard_tier as waveguard_tier');
  return rows.map((r) => ({
    customer_id: r.customer_id,
    monthly_rate: parseFloat(r.monthly_rate || 0),
    waveguard_tier: r.waveguard_tier || null,
  }));
}

/**
 * Upsert the CURRENT per-customer monthly rate into customer_mrr_snapshots for
 * `periodMonth`. One row per (period_month, customer_id); merge refreshes the
 * rate/tier so a mid-month change is captured and the month freezes at its last
 * value once it rolls over.
 *
 * Also DROPS this period's rows for customers who have since fallen out of the
 * population — deactivated, soft-deleted, or monthly_rate set to 0 mid-month.
 * The aggregate (mrr_snapshots.total_mrr) is recomputed from the live population
 * each refresh, so without this prune a dropped customer's stale row would
 * linger and the period's per-customer rows would stop reconciling to the
 * aggregate (they sum to its monthly-lane portion — the transient pending-
 * prepay overlay is aggregate-only, see customerRateRows). The cron
 * only ever refreshes the CURRENT month, so a closed month keeps its final
 * population. Returns how many rows were written and removed.
 *
 * @param {string} periodMonth  YYYY-MM-01
 * @param {import('knex')} [conn]
 */
async function recordCustomerMrrSnapshots(periodMonth, conn) {
  conn = conn || require('../models/db');
  // Never rewrite a PRE-BOUNDARY month with the corrected (narrow) lane
  // population (Codex #3669 r6 P1): a deploy landing before the 11:50pm ET
  // month-end capture (scheduler.js) would otherwise prune the closing
  // month's legacy residue rows while the bridge boundary still treats that
  // month as old-definition — the prior→closing diff would report every
  // pruned row as churn. The month keeps its last old-definition rows.
  // (recordMrrSnapshot skips pre-boundary months wholesale, so this guard
  // matters for DIRECT callers of this function.)
  const { LANE_DEFINITION_BOUNDARY } = require('./mrr-bridge');
  if (String(periodMonth) < LANE_DEFINITION_BOUNDARY) {
    return { period_month: periodMonth, count: 0, removed: 0, skipped: 'lane_definition_boundary' };
  }
  const records = (await customerRateRows(conn)).map((r) => ({
    period_month: periodMonth,
    customer_id: r.customer_id,
    monthly_rate: r.monthly_rate,
    waveguard_tier: r.waveguard_tier,
    captured_at: new Date(),
  }));
  if (!records.length) return { period_month: periodMonth, count: 0, removed: 0 };
  const removed = await conn.transaction(async (trx) => {
    await trx('customer_mrr_snapshots').insert(records).onConflict(['period_month', 'customer_id']).merge();
    return pruneMonth(trx('customer_mrr_snapshots'), periodMonth, records);
  });
  return { period_month: periodMonth, count: records.length, removed };
}

// Both month writers upsert (refreshing the rate, tier and captured_at of the
// in-progress month), then drop that month's rows for customers who left the
// population since an earlier refresh, so the rows keep tracking the live
// population. The two run in ONE transaction: a restart between them must not
// close a month with rows for customers who had already left it. An empty read
// (no qualifying customers, or the population query yielded none) skips both,
// so a transient empty read can't wipe the month; a real all-churned month is
// vanishingly rare for a live business. Each writer names its table literally
// in its insert (lead-writer-registry scans every dynamic-table insert).
function pruneMonth(monthRows, periodMonth, records) {
  return monthRows
    .where({ period_month: periodMonth })
    .whereNotIn('customer_id', records.map((r) => r.customer_id))
    .del();
}

/**
 * Upsert the CURRENT price of every recurring plan member, whatever its billing
 * lane, into customer_plan_snapshots for `periodMonth`, so revenue kept from
 * existing customers can be measured later. customer_mrr_snapshots keeps only
 * the monthly-dues lane (#3669). A member is either audience: a plan level
 * (MEMBERSHIP_TIER_SQL, computeRecurringPlans) or the monthly-dues lane
 * (MONTHLY_LANE_SQL), with no price filter. Members with no monthly price on
 * file are kept at 0, so each canonical population is these rows with a price.
 * Prices are read live, so only the current ET month is ever written: a past
 * month keeps the rows it closed with.
 *
 * @param {string} periodMonth  YYYY-MM-01
 * @param {import('knex')} [conn]
 */
async function recordCustomerPlanSnapshots(periodMonth, conn) {
  conn = conn || require('../models/db');
  if (String(periodMonth) !== etMonthStart()) {
    return { period_month: periodMonth, count: 0, removed: 0, skipped: 'not_current_month' };
  }
  const rows = await conn('customers as c')
    .where('c.active', true)
    .whereNull('c.deleted_at')
    .where(function planOrDuesMember() { this.whereRaw(MEMBERSHIP_TIER_SQL).orWhereRaw(MONTHLY_LANE_SQL); })
    .modify(excludeInternalTestCustomers(conn))
    .select('c.id as customer_id', 'c.monthly_rate as monthly_rate', 'c.waveguard_tier as waveguard_tier', 'c.billing_mode as billing_mode');
  const capturedAt = new Date();
  const records = rows.map((r) => ({
    period_month: periodMonth,
    customer_id: r.customer_id,
    monthly_rate: parseFloat(r.monthly_rate || 0),
    waveguard_tier: r.waveguard_tier || null,
    billing_mode: r.billing_mode || null,
    captured_at: capturedAt,
  }));
  if (!records.length) return { period_month: periodMonth, count: 0, removed: 0 };
  const removed = await conn.transaction(async (trx) => {
    await trx('customer_plan_snapshots').insert(records).onConflict(['period_month', 'customer_id']).merge();
    return pruneMonth(trx('customer_plan_snapshots'), periodMonth, records);
  });
  return { period_month: periodMonth, count: records.length, removed };
}

/**
 * Capture the CURRENT MRR (total / committed / at-risk + by-tier) as the
 * snapshot for `periodMonth` (a YYYY-MM-01 date, default this ET month). Upsert
 * by period_month: a daily cron keeps the in-progress month fresh and freezes
 * each month at its last value once the month rolls over.
 *
 * @param {string} periodMonth  YYYY-MM-01 (default: current ET month start)
 * @param {import('knex')} [conn]
 */
async function recordMrrSnapshot(periodMonth = etMonthStart(), conn) {
  conn = conn || require('../models/db');
  // Every plan's price first, in its own guard: it shares no rule with the
  // monthly-dues lane below, so a failure on either side never blocks the other.
  let planSnapshot = null;
  try {
    planSnapshot = await recordCustomerPlanSnapshots(periodMonth, conn);
    logger.info(`[mrr-snapshot] ${periodMonth}: plan price rows=${planSnapshot.count}`);
  } catch (err) {
    logger.error(`[mrr-snapshot] plan price snapshot failed for ${periodMonth}: ${dbReason(err)}`);
  }
  // Never rewrite a PRE-BOUNDARY month at all (Codex #3669 r6 + r14): the
  // month-end capture calls this on the CLOSING month, so a deploy landing
  // before it would overwrite the closing month's aggregate with the
  // corrected narrow population while its neighbors stay wide — the trend
  // could then never tell which month was the step. Skipping the whole
  // write makes LANE_DEFINITION_BOUNDARY deterministically the first
  // narrow month for BOTH the aggregate and per-customer series; the
  // closing month keeps its last old-definition row.
  const { LANE_DEFINITION_BOUNDARY } = require('./mrr-bridge');
  if (String(periodMonth) < LANE_DEFINITION_BOUNDARY) {
    logger.info(`[mrr-snapshot] ${periodMonth}: pre-boundary month — snapshot left at its old-definition capture`);
    return { period_month: periodMonth, skipped: 'lane_definition_boundary' };
  }
  // ONE pending-prepay set for the whole snapshot write — see tierBreakdown.
  // A null set = the lookup FAILED (not "no pending accounts"); persisting
  // without the union would freeze an incomplete total — permanently if
  // this is the month-end capture — so skip the write and let the previous
  // row stand until a healthy run (Codex r14).
  const pendingIds = await pendingPrepayIds(conn);
  if (pendingIds == null) {
    logger.error(`[mrr-snapshot] ${periodMonth}: pending-prepay lookup unavailable — snapshot write skipped`);
    return { period_month: periodMonth, skipped: 'pending_prepay_unavailable' };
  }
  const breakdown = await computeMrrBreakdown(conn, etDateString(), pendingIds);
  const by_tier = await tierBreakdown(conn, pendingIds);

  await conn('mrr_snapshots')
    .insert({
      period_month: periodMonth,
      total_mrr: breakdown.total,
      committed_mrr: breakdown.committed,
      at_risk_mrr: breakdown.atRisk,
      customer_count: breakdown.totalCount,
      by_tier: JSON.stringify(by_tier),
      captured_at: new Date(),
    })
    .onConflict('period_month')
    .merge(); // refresh total/committed/at_risk/count/by_tier/captured_at; keep created_at

  logger.info(
    `[mrr-snapshot] ${periodMonth}: total=${breakdown.total} committed=${breakdown.committed} atRisk=${breakdown.atRisk} count=${breakdown.totalCount}`,
  );

  // Per-customer rate snapshot (Phase 0 — forward-only data accrual for
  // point-in-time MRR retention). Isolated: a failure here must not regress the
  // live aggregate trend, which is already committed above.
  let customerSnapshot = null;
  try {
    customerSnapshot = await recordCustomerMrrSnapshots(periodMonth, conn);
    logger.info(`[mrr-snapshot] ${periodMonth}: per-customer rows=${customerSnapshot.count}`);
  } catch (err) {
    logger.error(`[mrr-snapshot] per-customer snapshot failed for ${periodMonth}: ${dbReason(err)}`);
  }

  return { period_month: periodMonth, ...breakdown, by_tier, customerSnapshot, planSnapshot };
}

module.exports = {
  recordMrrSnapshot, recordCustomerMrrSnapshots, recordCustomerPlanSnapshots, customerRateRows, tierBreakdown, pendingPrepayIds,
};
