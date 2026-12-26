/**
 * Net-MRR bridge — decompose each month's MRR movement into WHY:
 *
 *   start (prior month) → +new → +reactivated → +expansion
 *                       → −contraction → −churned → end (this month)
 *
 * Exact months diff consecutive `customer_mrr_snapshots` months (per-customer
 * point-in-time rates, daily upsert + month-end freeze — see mrr-snapshot.js):
 *   - in this month only:  conversion (CONVERSION_DATE_SQL) in-month ⇒ NEW,
 *     otherwise REACTIVATED (a returning former customer)
 *   - in prior month only: CHURNED (at their prior-month rate)
 *   - in both:             rate delta ⇒ EXPANSION (+) or CONTRACTION (−)
 *   Every customer lands in exactly one bucket, so start + Σbuckets = end to
 *   the cent — the bridge is additive by construction.
 *
 * Snapshots are forward-only (first capture 2026-06). Months without BOTH
 * their own and the prior month's snapshot DEGRADE, don't hide: a two-sided
 * approximation from the customers table (conversion month ⇒ new, exit month
 * ⇒ churned — churned_at, else pipeline_stage_changed_at for churned/dormant,
 * else deleted_at; same convention as the retention cohort) valued at CURRENT
 * rates, flagged `degraded: true` so the UI can hatch it and footnote why.
 *
 * The in-progress current month is flagged (`inProgress`) — its end value
 * moves daily until the month-end freeze.
 *
 * Pure core (buildBridgeMonths) + a thin DB wrapper (computeMrrBridge).
 */

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const ymOf = (monthKey) => String(monthKey).slice(0, 7); // 'YYYY-MM-01' → 'YYYY-MM'

// #3669: customer_mrr_snapshots months before this boundary were captured
// with the old wide `monthly_rate > 0` population; months from the boundary
// on hold the corrected monthly-lane population. Historical rows are
// PRESERVED (never rewritten — deleting them would zero valid history under
// the retention cohort, Codex r4 P0), so a diff that CROSSES the boundary
// would misread every residue row as churned MRR. Cross-boundary month
// pairs therefore degrade to the customers-table approximation, exactly
// like months with no snapshot; wide-vs-wide pairs inside history stay
// diffable (internally consistent). First full month on the corrected
// population: 2026-09. If this ships later than September, bump the
// boundary to the first month fully captured post-deploy.
const LANE_DEFINITION_BOUNDARY = '2026-09-01';

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function monthLabelOf(monthKey) {
  const ym = ymOf(monthKey);
  return `${MONTH_ABBR[Number(ym.slice(5, 7)) - 1]} ’${ym.slice(2, 4)}`;
}

/**
 * buildBridgeMonths — pure.
 * @param {string[]} monthKeys ascending 'YYYY-MM-01' keys to report
 * @param {Map<string, Map<string, number>>} snapshotsByMonth monthKey → (customerId → rate)
 * @param {Map<string, string>} conversionMonthById customerId → 'YYYY-MM' (ET conversion month)
 * @param {Map<string, {newMrr:number,newCount:number,churnedMrr:number,churnedCount:number}>} degradedByMonth
 *   customers-table approximation for months that can't diff snapshots
 * @param {string} currentMonthKey 'YYYY-MM-01' of the in-progress ET month
 * @param {Map<string, Set<string>>} laneSwitchedIdsByMonth monthKey → ids
 *   that LEFT the population in that month's diff while the customer stayed
 *   live on a non-monthly lane (a monthly member who bought an annual
 *   prepay, was moved to per-application, …). Their dues stream ended but
 *   the CUSTOMER was retained, so the prior-only branch books them as
 *   CONTRACTION (dues → 0), never churn (Codex #3669 r10). Resolved PER
 *   EXIT MONTH by the caller — a customer who genuinely churned in an
 *   earlier displayed month and only later reactivated on a non-monthly
 *   lane keeps that earlier churn.
 */
function buildBridgeMonths({
  monthKeys = [],
  snapshotsByMonth = new Map(),
  conversionMonthById = new Map(),
  degradedByMonth = new Map(),
  currentMonthKey = null,
  laneBoundaryKey = LANE_DEFINITION_BOUNDARY,
  laneSwitchedIdsByMonth = new Map(),
} = {}) {
  return monthKeys.map((key, i) => {
    const prevKey = i > 0 ? monthKeys[i - 1] : prevMonthKey(key);
    const curr = snapshotsByMonth.get(key);
    const prev = snapshotsByMonth.get(prevKey);
    const inProgress = key === currentMonthKey;
    const crossesLaneBoundary = !!laneBoundaryKey && prevKey < laneBoundaryKey && key >= laneBoundaryKey;

    if (!curr || !prev || crossesLaneBoundary) {
      // Degrade, don't hide: two-sided customers-table approximation.
      const d = degradedByMonth.get(key) || { newMrr: 0, newCount: 0, churnedMrr: 0, churnedCount: 0 };
      return {
        month: key,
        label: monthLabelOf(key),
        degraded: true,
        inProgress,
        startMrr: null,
        endMrr: null,
        net: round2(d.newMrr - d.churnedMrr),
        new: { mrr: round2(d.newMrr), count: d.newCount },
        reactivated: { mrr: 0, count: 0 },
        expansion: { mrr: 0, count: 0 },
        contraction: { mrr: 0, count: 0 },
        churned: { mrr: round2(d.churnedMrr), count: d.churnedCount },
      };
    }

    const ym = ymOf(key);
    let startMrr = 0;
    let endMrr = 0;
    const buckets = {
      new: { mrr: 0, count: 0 },
      reactivated: { mrr: 0, count: 0 },
      expansion: { mrr: 0, count: 0 },
      contraction: { mrr: 0, count: 0 },
      churned: { mrr: 0, count: 0 },
    };

    for (const [id, rate] of curr) {
      endMrr += rate;
      if (!prev.has(id)) {
        const b = conversionMonthById.get(id) === ym ? buckets.new : buckets.reactivated;
        b.mrr += rate;
        b.count += 1;
      }
    }
    for (const [id, prevRate] of prev) {
      startMrr += prevRate;
      const currRate = curr.get(id);
      if (currRate == null) {
        // Still a live customer on a non-monthly lane = a lane SWITCH, not
        // a lost customer: the dues stream contracted to zero.
        const switched = laneSwitchedIdsByMonth.get(key);
        const b = switched && switched.has(String(id)) ? buckets.contraction : buckets.churned;
        b.mrr += prevRate;
        b.count += 1;
      } else if (currRate > prevRate) {
        buckets.expansion.mrr += currRate - prevRate;
        buckets.expansion.count += 1;
      } else if (currRate < prevRate) {
        buckets.contraction.mrr += prevRate - currRate;
        buckets.contraction.count += 1;
      }
    }

    return {
      month: key,
      label: monthLabelOf(key),
      degraded: false,
      inProgress,
      startMrr: round2(startMrr),
      endMrr: round2(endMrr),
      net: round2(endMrr - startMrr),
      new: { mrr: round2(buckets.new.mrr), count: buckets.new.count },
      reactivated: { mrr: round2(buckets.reactivated.mrr), count: buckets.reactivated.count },
      expansion: { mrr: round2(buckets.expansion.mrr), count: buckets.expansion.count },
      contraction: { mrr: round2(buckets.contraction.mrr), count: buckets.contraction.count },
      churned: { mrr: round2(buckets.churned.mrr), count: buckets.churned.count },
    };
  });
}

// 'YYYY-MM-01' → prior month's 'YYYY-MM-01' (pure string math, no Date — a
// UTC-parsed Date would drift the calendar day in ET).
function prevMonthKey(monthKey) {
  const y = Number(monthKey.slice(0, 4));
  const m = Number(monthKey.slice(5, 7));
  const idx = y * 12 + (m - 1) - 1;
  return `${String(Math.floor(idx / 12)).padStart(4, '0')}-${String((idx % 12) + 1).padStart(2, '0')}-01`;
}

// Normalize a period_month cell to 'YYYY-MM-01'. node-postgres parses DATE
// columns into local-midnight Date objects — LOCAL getters give the stored
// calendar date; toISOString would be off by the TZ offset.
function periodKeyOf(v) {
  if (typeof v === 'string') return v.slice(0, 10);
  const d = new Date(v);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// Replace the in-progress month's snapshot rows with LIVE customer rates.
// The morning upsert goes stale the moment a customer is added, churned, or
// repriced, and the other current-month surfaces (getMrrTrend, the Net MRR
// tile) compute live — without this overlay the bridge's end/net could
// disagree with the tile until the next cron. An empty live read keeps the
// snapshot rows (mirrors the cron's transient-empty guard). Pure.
function overlayLiveCurrentMonth(snapshotsByMonth, currentMonthKey, liveRows) {
  if (!Array.isArray(liveRows) || !liveRows.length) return snapshotsByMonth;
  const map = new Map();
  for (const r of liveRows) map.set(r.customer_id, Number(r.monthly_rate) || 0);
  snapshotsByMonth.set(currentMonthKey, map);
  return snapshotsByMonth;
}

/**
 * computeMrrBridge({ months, conn }) — assemble inputs and run the pure core.
 * `months` = how many trailing ET months to report (clamped 2–12).
 */
async function computeMrrBridge({ months = 6, conn } = {}) {
  const db = conn || require('../models/db');
  const { etMonthStart, etDateString } = require('../utils/datetime-et');
  const { CONVERSION_DATE_SQL, CUSTOMER_STAGES } = require('./customer-stages');
  const { whereNotInternalTestCustomer } = require('./internal-test-customers');
  const { MONTHLY_LANE_SQL, MEMBERSHIP_TIER_SQL } = require('./billing-lane');
  const { planRateOf } = require('./recurring-plans-bridge');

  const n = Math.max(2, Math.min(12, parseInt(months, 10) || 6));
  const currentMonthKey = etMonthStart();
  const monthKeys = [];
  for (let k = n - 1; k >= 0; k--) monthKeys.push(etMonthStart(new Date(), -k));
  const fetchKeys = [prevMonthKey(monthKeys[0]), ...monthKeys];

  // Snapshot rows for the window (+ the month before the first, for its diff).
  const snapshotsByMonth = new Map();
  let snapshotStart = null; // earliest snapshot month present at all
  try {
    const rows = await db('customer_mrr_snapshots')
      .whereIn('period_month', fetchKeys)
      .select('period_month', 'customer_id', 'monthly_rate');
    for (const r of rows) {
      const key = periodKeyOf(r.period_month);
      if (!snapshotsByMonth.has(key)) snapshotsByMonth.set(key, new Map());
      snapshotsByMonth.get(key).set(r.customer_id, parseFloat(r.monthly_rate) || 0);
    }
    const [first] = await db('customer_mrr_snapshots').min({ m: 'period_month' });
    snapshotStart = first?.m ? periodKeyOf(first.m) : null;
  } catch { /* table absent (pre-migration env) — every month degrades */ }

  // In-progress month: recompute from live rates via the SAME population query
  // the snapshot cron writes from (customerRateRows — active, not-deleted,
  // rate > 0, monthly lane, internal excluded), so today's adds/churns/reprices
  // show now instead of after the next 6:05am upsert. Falls back to the
  // snapshot rows. Suppressed for a PRE-BOUNDARY current month (deploy lands
  // mid-month): the live read is the corrected narrow population while that
  // month's frozen neighbors are wide — overlaying would manufacture the
  // cross-population churn surge inside a nominally diffable pair.
  if (currentMonthKey >= LANE_DEFINITION_BOUNDARY) {
    try {
      const { customerRateRows } = require('./mrr-snapshot');
      overlayLiveCurrentMonth(snapshotsByMonth, currentMonthKey, await customerRateRows(db));
    } catch { /* live read failed — keep the (possibly stale) snapshot rows */ }
  }

  // Conversion months for customers ENTERING a diffable month (new vs
  // reactivated split). One query over just those ids.
  const enteredIds = new Set();
  for (let i = 0; i < monthKeys.length; i++) {
    const key = monthKeys[i];
    const prev = snapshotsByMonth.get(i > 0 ? monthKeys[i - 1] : prevMonthKey(key));
    const curr = snapshotsByMonth.get(key);
    if (!prev || !curr) continue;
    for (const id of curr.keys()) if (!prev.has(id)) enteredIds.add(id);
  }
  const conversionMonthById = new Map();
  if (enteredIds.size) {
    const rows = await db('customers')
      .whereIn('id', [...enteredIds])
      .select('id', db.raw(`to_char(${CONVERSION_DATE_SQL}, 'YYYY-MM') as conv_month`));
    for (const r of rows) conversionMonthById.set(r.id, r.conv_month);
  }

  // Ids EXITING the IN-PROGRESS month's diff whose customer is still LIVE
  // on a non-monthly lane — a monthly member who converted to annual
  // prepay / per-application (payment stamps the new billing_mode and the
  // narrowed population drops the row). Booked as CONTRACTION, not churn
  // (Codex #3669 r10). Restricted to the current month DELIBERATELY (Codex
  // r10 follow-up): only there is the live customers row the exit-TIME
  // state — no per-month lane history exists, so classifying an older
  // frozen exit from today's row would relabel a genuine June churn as
  // contraction after a prepay reactivation (reactivation clears
  // churned_at, customer-stages.js), or miss a June switch that later
  // churned. Historical exits therefore keep the conservative churn label;
  // a durable historical classification needs a dated lane-change record,
  // which this PR does not introduce. Fail-soft to "churned" on a read
  // failure.
  const laneSwitchedIdsByMonth = new Map();
  const currIdx = monthKeys.indexOf(currentMonthKey);
  const currDiff = currIdx >= 0 ? snapshotsByMonth.get(currentMonthKey) : null;
  const currPrev = currIdx >= 0
    ? snapshotsByMonth.get(currIdx > 0 ? monthKeys[currIdx - 1] : prevMonthKey(currentMonthKey))
    : null;
  if (currDiff && currPrev) {
    const exitedNow = [...currPrev.keys()].filter((id) => !currDiff.has(id));
    if (exitedNow.length) {
      try {
        const { resolveBillingLane } = require('./billing-lane');
        const { CUSTOMER_STAGES: liveStages } = require('./customer-stages');
        const rows = await db('customers')
          .whereIn('id', exitedNow)
          .where('active', true)
          .whereNull('deleted_at')
          .whereIn('pipeline_stage', liveStages)
          .select('id', 'billing_mode', 'waveguard_tier', 'monthly_rate');
        const switched = new Set();
        for (const r of rows) {
          if (resolveBillingLane(r).mode !== 'monthly_membership') switched.add(String(r.id));
        }
        if (switched.size) laneSwitchedIdsByMonth.set(currentMonthKey, switched);
      } catch { /* unresolvable — exits stay classified as churn */ }
    }
  }

  // Customers-table approximation for months that can't diff snapshots.
  // Same population + exit convention as the retention cohort: converted
  // customers only (customer stages + churned/dormant), internal excluded;
  // exit month = churned_at, else stage-change month when the stage move IS
  // the exit, else deleted month. Valued at CURRENT rates — that's the
  // documented approximation, not an error.
  const degradedKeys = monthKeys.filter((key, i) => {
    const prevKey = i > 0 ? monthKeys[i - 1] : prevMonthKey(key);
    const crossesLaneBoundary = prevKey < LANE_DEFINITION_BOUNDARY && key >= LANE_DEFINITION_BOUNDARY;
    return !snapshotsByMonth.get(key) || !snapshotsByMonth.get(prevKey) || crossesLaneBoundary;
  });
  const degradedByMonth = new Map();
  if (degradedKeys.length) {
    try {
      const rows = await db('customers')
        .modify(whereNotInternalTestCustomer, 'customers.id')
        .whereIn('pipeline_stage', [...CUSTOMER_STAGES, 'churned', 'dormant'])
        .where((priced) => priced
          .where((live) => live.where('monthly_rate', '>', 0).whereRaw(MONTHLY_LANE_SQL))
          // The cancel flow clears the rate and the tier: the price is saved in churn_mrr, and a lane that came from the
          // tier (billing_mode NULL) is read from the tier on the customer's own monthly snapshots, never guessed.
          .orWhere((left) => left.where('churn_mrr', '>', 0).whereRaw('COALESCE(monthly_rate, 0) = 0')
            .where((lane) => lane.where('billing_mode', 'monthly_membership')
              .orWhere((byTier) => byTier.whereNull('billing_mode').whereNull('waveguard_tier')
                .whereExists((past) => past.select('id').from('customer_mrr_snapshots').whereRaw('customer_id = customers.id').whereRaw(MEMBERSHIP_TIER_SQL))))))
        .select(
          'monthly_rate',
          'churn_mrr',
          'active',
          'deleted_at',
          'pipeline_stage',
          db.raw(`to_char(${CONVERSION_DATE_SQL}, 'YYYY-MM') as conv_month`),
          db.raw("to_char(churned_at, 'YYYY-MM') as churned_month"),
          db.raw("to_char((pipeline_stage_changed_at AT TIME ZONE 'America/New_York')::date, 'YYYY-MM') as stage_changed_month"),
          db.raw("to_char((deleted_at AT TIME ZONE 'America/New_York')::date, 'YYYY-MM') as deleted_month"),
        );
      const degradedSet = new Set(degradedKeys.map(ymOf));
      const entry = (key) => {
        if (!degradedByMonth.has(key)) {
          degradedByMonth.set(key, { newMrr: 0, newCount: 0, churnedMrr: 0, churnedCount: 0 });
        }
        return degradedByMonth.get(key);
      };
      for (const r of rows) {
        const rate = planRateOf(r);
        if (r.conv_month && degradedSet.has(r.conv_month)) {
          const e = entry(`${r.conv_month}-01`);
          e.newMrr += rate;
          e.newCount += 1;
        }
        const live = r.active && !r.deleted_at && CUSTOMER_STAGES.includes(r.pipeline_stage);
        if (!live) {
          const exitMonth = r.churned_month
            || (['churned', 'dormant'].includes(r.pipeline_stage) ? r.stage_changed_month : null)
            || r.deleted_month;
          if (exitMonth && degradedSet.has(exitMonth)) {
            const e = entry(`${exitMonth}-01`);
            e.churnedMrr += rate;
            e.churnedCount += 1;
          }
        }
      }
    } catch { /* customers-shape mismatch — degraded months render as zeros */ }
  }

  const bridgeMonths = buildBridgeMonths({
    monthKeys,
    snapshotsByMonth,
    conversionMonthById,
    degradedByMonth,
    currentMonthKey,
    laneSwitchedIdsByMonth,
  });

  return {
    months: bridgeMonths,
    snapshotStart, // 'YYYY-MM-01' of the first per-customer snapshot ever taken
    today: etDateString(),
  };
}

module.exports = { buildBridgeMonths, computeMrrBridge, overlayLiveCurrentMonth, prevMonthKey, periodKeyOf, monthLabelOf, LANE_DEFINITION_BOUNDARY };
