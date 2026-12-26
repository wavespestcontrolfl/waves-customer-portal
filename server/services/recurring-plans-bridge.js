'use strict';

/**
 * All Recurring Plans trend & monthly movement bridge across EVERY billing
 * lane (per-application, annual prepay, monthly dues, per-visit).
 *
 * Distinct from MRR (#3669): MRR (`mrr_snapshots`, `customer_mrr_snapshots`)
 * measures the monthly-dues lane only. This module surfaces the full WaveGuard
 * recurring-plan population (MEMBERSHIP_TIER_SQL + monthly_rate > 0, internal
 * accounts excluded) reconstructed from customer lifecycle dates at current
 * plan rates — clearly marked `reconstructed: true` so it never masquerades as
 * snapshot-exact MRR.
 *
 * Read-only, $0 cost.
 */
const db = require('../models/db');
const { etDateString, addETDays, parseETDateTime } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');
const { MEMBERSHIP_TIER_SQL, resolveBillingLane } = require('./billing-lane');
const { CUSTOMER_STAGES, CONVERSION_DATE_SQL } = require('./customer-stages');
const { excludeInternalTestCustomers } = require('./mrr-breakdown');
const { PLAN_START_SQL } = require('./monthly-snapshot-buyer-columns');
const { CODE_LABELS } = require('./churn-pareto');

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function monthKeysEndingAt(today, count) {
  const y = Number(String(today).slice(0, 4));
  const m = Number(String(today).slice(5, 7));
  const keys = [];
  for (let i = count - 1; i >= 0; i -= 1) {
    const d = new Date(Date.UTC(y, m - 1 - i, 1));
    const yy = d.getUTCFullYear();
    const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
    keys.push(`${yy}-${mm}-01`);
  }
  return keys;
}

function monthLabelOf(monthKey) {
  const mIdx = Number(String(monthKey).slice(5, 7)) - 1;
  return `${MONTH_ABBR[mIdx]} ’${String(monthKey).slice(2, 4)}`;
}

function isLivePlanMember(row) {
  return row.active === true
    && row.deleted_at == null
    && CUSTOMER_STAGES.includes(row.pipeline_stage);
}

// The ET day a former plan member left: the cancel date, else the day the stage moved to churned or
// dormant, else the delete day. Null for a live member.
function exitDateOf(row) {
  if (isLivePlanMember(row)) return null;
  return dateOnlyString(row.churned_at)
    || (['churned', 'dormant'].includes(row.pipeline_stage) ? dateOnlyString(row.stage_changed_et) : null)
    || dateOnlyString(row.deleted_et);
}

function exitMonthOf(row) {
  const day = exitDateOf(row);
  return day ? day.slice(0, 7) : null;
}

// What the plan is worth a month. GATE_CANCEL_FLOW_V2 clears monthly_rate + waveguard_tier on cancel
// after snapshotting the plan rate into churn_mrr, so a former member reads churn_mrr. 0 = no price.
function planRateOf(row) {
  const rate = isLivePlanMember(row)
    ? parseFloat(row.monthly_rate) || 0
    : parseFloat(row.monthly_rate) || parseFloat(row.churn_mrr) || 0;
  return Math.max(0, rate);
}

// Of what plans were worth a month 12 months ago, how much is still on a plan (owner 2026-12-22). A member
// whose exit day is unknown is left out. A customer of years who took a plan lately counts from the day the
// plan began. Rates are today's or the one saved at cancellation, so a price change is not counted. pct is
// null when nobody was on a plan that long ago.
function planRevenueKept(rows, today = etDateString()) {
  const day = String(today);
  const since = `${Number(day.slice(0, 4)) - 1}${day.slice(4, 10)}`.replace('-02-29', '-02-28');
  const kept = { since, customers: 0, monthly: 0, keptCustomers: 0, keptMonthly: 0 };
  for (const row of rows) {
    const start = dateOnlyString(row.plan_start);
    const live = isLivePlanMember(row);
    const exit = exitDateOf(row);
    const rate = planRateOf(row);
    if (!(rate > 0) || !start || start >= since || !(live || (exit && exit >= since))) continue;
    kept.customers += 1;
    kept.monthly += rate;
    if (live) {
      kept.keptCustomers += 1;
      kept.keptMonthly += rate;
    }
  }
  return {
    ...kept,
    monthly: round2(kept.monthly),
    keptMonthly: round2(kept.keptMonthly),
    pct: kept.monthly > 0 ? Math.round((kept.keptMonthly / kept.monthly) * 1000) / 10 : null,
  };
}

const daysAfter = (day, count) => etDateString(addETDays(parseETDateTime(`${day}T12:00`), count));

// Of the plan customers who joined in each month, the share still on a plan 90 days after they joined (owner 2026-12-22).
// A month shows once its last joiner has had the 90 days. A member whose exit day is unknown is left out.
const EARLY_DAYS = 90;
function keptByJoinMonth(rows, keys, today = etDateString()) {
  const matureBefore = daysAfter(today, -EARLY_DAYS);
  const byMonth = new Map(keys.filter((key) => key < matureBefore.slice(0, 8)).map((key) => [key.slice(0, 7), { joined: 0, kept: 0 }]));
  for (const row of rows) {
    const start = dateOnlyString(row.plan_start);
    const month = start && byMonth.get(start.slice(0, 7));
    const exit = exitDateOf(row);
    if (!month || !(planRateOf(row) > 0) || !(isLivePlanMember(row) || exit)) continue;
    month.joined += 1;
    if (!exit || exit >= daysAfter(start, EARLY_DAYS)) month.kept += 1;
  }
  return [...byMonth].filter(([, m]) => m.joined > 0)
    .map(([ym, m]) => ({ month: `${ym}-01`, ...m, pct: Math.round((m.kept / m.joined) * 1000) / 10 }));
}

// Why plan customers left since `since` (through `until`, when given), most common first. No reason on file is its own row, never hidden.
function reasonsLeft(rows, since, until = null) {
  const counts = new Map();
  for (const row of rows) {
    const exit = exitDateOf(row);
    if (!exit || exit < since || (until && exit > until) || !(planRateOf(row) > 0)) continue;
    const label = row.churn_reason_code === 'unclassified' ? null : CODE_LABELS[row.churn_reason_code];
    counts.set(label || 'No reason given', (counts.get(label || 'No reason given') || 0) + 1);
  }
  return [...counts].map(([label, customers]) => ({ label, customers })).sort((a, b) => b.customers - a.customers);
}

function buildRecurringPlansSeries(rows, { months = 12, today = etDateString() } = {}) {
  const clamped = Math.max(1, Math.min(24, parseInt(months, 10) || 12));
  const keys = monthKeysEndingAt(today, clamped);
  const currentYm = String(today).slice(0, 7);

  const normalized = rows.map((r) => {
    const live = isLivePlanMember(r);
    const rate = planRateOf(r);
    const convDate = dateOnlyString(r.conversion_date);
    const convYm = convDate ? convDate.slice(0, 7) : null;
    const exitYm = exitMonthOf(r);
    const lane = resolveBillingLane(r).mode || 'other';
    return { rate, convYm, exitYm, live, lane };
  }).filter((r) => r.rate > 0);

  const series = keys.map((key) => {
    const ym = key.slice(0, 7);
    let activeMonthly = 0;
    let activeCustomers = 0;
    let addedMonthly = 0;
    let addedCount = 0;
    let lostMonthly = 0;
    let lostCount = 0;

    for (const r of normalized) {
      if (r.convYm === ym) {
        addedMonthly += r.rate;
        addedCount += 1;
      }
      if (r.exitYm === ym) {
        lostMonthly += r.rate;
        lostCount += 1;
      }
      const startedByEnd = r.convYm != null && r.convYm <= ym;
      const activeAtEnd = ym === currentYm
        ? r.live
        : startedByEnd && (r.live || (r.exitYm != null && r.exitYm > ym));
      if (activeAtEnd) {
        activeMonthly += r.rate;
        activeCustomers += 1;
      }
    }

    return {
      month: key,
      label: monthLabelOf(key),
      inProgress: ym === currentYm,
      reconstructed: true,
      monthly: round2(activeMonthly),
      customers: activeCustomers,
      added: { monthly: round2(addedMonthly), count: addedCount },
      lost: { monthly: round2(lostMonthly), count: lostCount },
      net: round2(addedMonthly - lostMonthly),
    };
  });

  const kept = planRevenueKept(rows, today);
  const byLane = {};
  let currentCustomers = 0;
  let currentMonthly = 0;
  for (const r of normalized) {
    if (!r.live) continue;
    currentCustomers += 1;
    currentMonthly += r.rate;
    byLane[r.lane] = (byLane[r.lane] || 0) + 1;
  }

  return {
    today,
    reconstructed: true,
    basis: 'customers_lifecycle',
    summary: {
      customers: currentCustomers,
      monthly: round2(currentMonthly),
      byLane,
    },
    kept: { ...kept, byJoinMonth: keptByJoinMonth(rows, keys, today), reasonsLeft: reasonsLeft(rows, kept.since) },
    months: series,
  };
}

// Every plan member, live or former, with what exitDateOf and planRateOf read. `extra` adds columns.
function planMemberRows(conn = db, extra = []) {
  return conn('customers as c')
    .where((qb) => {
      qb.where((live) => live.where('c.monthly_rate', '>', 0).whereRaw(MEMBERSHIP_TIER_SQL))
        .orWhere((woundDown) => woundDown
          .where('c.churn_mrr', '>', 0)
          .where((tier) => tier.whereNull('c.waveguard_tier').orWhereRaw(MEMBERSHIP_TIER_SQL))
          .where((inactive) => inactive
            .where('c.active', false)
            .orWhereNotNull('c.deleted_at')
            .orWhereNotIn('c.pipeline_stage', CUSTOMER_STAGES))
          .where((exit) => exit.whereNotNull('c.churned_at').orWhereIn('c.pipeline_stage', ['churned', 'dormant'])));
    })
    .modify(excludeInternalTestCustomers(conn))
    .select(
      'c.id',
      'c.active',
      'c.pipeline_stage',
      'c.monthly_rate',
      'c.churn_mrr',
      'c.billing_mode',
      'c.waveguard_tier',
      'c.churned_at',
      'c.churn_reason_code',
      'c.deleted_at',
      conn.raw(`${CONVERSION_DATE_SQL} as conversion_date`),
      conn.raw(`${PLAN_START_SQL} as plan_start`),
      conn.raw("(c.pipeline_stage_changed_at AT TIME ZONE 'America/New_York')::date as stage_changed_et"),
      conn.raw("(c.deleted_at AT TIME ZONE 'America/New_York')::date as deleted_et"),
      ...extra,
    );
}

async function computeRecurringPlansBridge(months = 12, conn = db) {
  return buildRecurringPlansSeries(await planMemberRows(conn), { months });
}

module.exports = {
  planMemberRows,
  exitDateOf,
  planRateOf,
  planRevenueKept,
  keptByJoinMonth,
  reasonsLeft,
  buildRecurringPlansSeries,
  computeRecurringPlansBridge,
  monthKeysEndingAt,
};
