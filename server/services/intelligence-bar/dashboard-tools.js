/**
 * Intelligence Bar — Dashboard & Analytics Tools
 * server/services/intelligence-bar/dashboard-tools.js
 *
 * Gives Claude access to real-time KPIs, period-over-period comparison,
 * pipeline/funnel analysis, and business health metrics.
 */

const db = require('../../models/db');
const { MONTHLY_LANE_SQL } = require('../billing-lane');
const { computeMrrBreakdown } = require('../mrr-breakdown');
const { pendingPrepayIds } = require('../mrr-snapshot');
const logger = require('../logger');
const { whereLiveCustomer, CUSTOMER_STAGES, CONVERSION_DATE_SQL } = require('../customer-stages');
const { etDateString, etMonthStart, etMonthEnd, etQuarterStart, etYearStart, etWeekStart, addETDays, parseETDateTime, validCalendarDate, dateOnlyString } = require('../../utils/datetime-et');

// Internal/test customers excluded from sales-funnel analytics. Names are
// matched lowercase against both estimates.customer_name (denormalized
// string) and the joined customers row, so a misspelled denormalization
// can't sneak past. Add new names here as they come up.
// Shared so the MRR breakdown + snapshot exclude the same accounts this tool does.
const { INTERNAL_TEST_CUSTOMERS, whereNotInternalTestCustomer } = require('../internal-test-customers');
const { exitDateOf, planRateOf } = require('../recurring-plans-bridge');
const { whereNotUndeliveredSelfServe, sentAtSql, countableViewAtSql } = require('../self-serve-estimates');
const { bookedWinSql } = require('../estimate-disposition');
const { NON_PERFORMED_VISIT_OUTCOMES } = require('../pest-pressure/first-visit');
const { INVOICE_UNCOLLECTIBLE_STATUSES } = require('../invoice-helpers');
const { daysOverdueOn } = require('../collections/account-anchor');
const { customerVisibleServiceRecordPredicate } = require('../pest-pressure/history-filter');
const { CANONICAL_SIBLING } = require('../completion-record-invariants');
const { REPORT_QUESTION_TOPICS } = require('../service-report/report-assistant');

// Returns a Knex builder with the standard exclusion applied to a
// query against the `estimates` table aliased as `e`. Use this on every
// funnel-style query so internal test estimates never inflate sales
// metrics. Caller is responsible for the leftJoin to customers as `c`.
function excludeInternalEstimates(qb) {
  if (INTERNAL_TEST_CUSTOMERS.length === 0) return qb;
  return qb
    .whereNotIn(db.raw("LOWER(COALESCE(e.customer_name, ''))"), INTERNAL_TEST_CUSTOMERS)
    .whereNotIn(
      db.raw("LOWER(COALESCE(c.first_name, '') || ' ' || COALESCE(c.last_name, ''))"),
      INTERNAL_TEST_CUSTOMERS,
    );
}

// Same exclusion but for queries against the `customers` table directly
// (alias `c`). Use on customer-acquisition / churn / new-customer counts.
function excludeInternalCustomers(qb) {
  if (INTERNAL_TEST_CUSTOMERS.length === 0) return qb;
  return qb.whereNotIn(
    db.raw("LOWER(COALESCE(c.first_name, '') || ' ' || COALESCE(c.last_name, ''))"),
    INTERNAL_TEST_CUSTOMERS,
  );
}

// Same exclusion for `payments` queries — joins to customers as `c` and
// drops payments tied to a known internal/test customer so revenue
// totals reflect real cash from real prospects.
function excludeInternalPayments(qb) {
  if (INTERNAL_TEST_CUSTOMERS.length === 0) return qb;
  return qb.whereNotIn(
    db.raw("LOWER(COALESCE(c.first_name, '') || ' ' || COALESCE(c.last_name, ''))"),
    INTERNAL_TEST_CUSTOMERS,
  );
}

// ─── Date helpers ───────────────────────────────────────────────

function dateRange(period) {
  const now = new Date();
  const today = etDateString(now);
  const ranges = { today };

  ranges.month_start = etMonthStart(now);
  ranges.month_end = today;

  ranges.last_month_start = etMonthStart(now, -1);
  ranges.last_month_end = etMonthEnd(now, -1);

  // This week (Mon-Sun), ET-anchored
  const mon = etWeekStart(now);
  ranges.week_start = mon;
  ranges.week_end = etDateString(addETDays(parseETDateTime(mon + 'T12:00'), 6));

  // Last week
  ranges.last_week_start = etDateString(addETDays(parseETDateTime(mon + 'T12:00'), -7));
  ranges.last_week_end = etDateString(addETDays(parseETDateTime(mon + 'T12:00'), -1));

  ranges.quarter_start = etQuarterStart(now);
  ranges.quarter_end = today;

  ranges.year_start = etYearStart(now);
  ranges.year_end = today;

  return ranges;
}

// The Eastern calendar days from..to (YYYY-MM-DD, both inclusive) as the
// half-open window [fromTs, toTs) of real instants, for a timestamptz
// column (codex pre-push P1): a naive 'YYYY-MM-DDT00:00:00' string reads in
// the database session's zone, 4-5 hours off the business day.
// get_report_engagement, get_estimate_funnel and compare_periods all read
// their bounds here.
function etDayWindow(from, to) {
  if (!validCalendarDate(from) || !validCalendarDate(to)) {
    return { error: 'date_from and date_to must be real YYYY-MM-DD dates' };
  }
  const fromTs = parseETDateTime(`${from}T00:00`);
  const toTs = parseETDateTime(`${etDateString(addETDays(parseETDateTime(`${to}T12:00`), 1))}T00:00`);
  if (!(fromTs < toTs)) return { error: 'date_from must be on or before date_to' };
  return { fromTs, toTs };
}

// whereRaw arguments: the timestamptz SQL `instantSql` (a code constant,
// never input) falls in an etDayWindow.
function inWindowRaw(instantSql, { fromTs, toTs }) {
  return [`${instantSql} >= ? AND ${instantSql} < ?`, [fromTs, toTs]];
}

const DASHBOARD_TOOLS = [
  {
    name: 'get_kpi_snapshot',
    description: `Get current business KPIs: Revenue MTD, MRR, active customers, new customers, pending estimates, services this week, avg estimate response time, Google review stats, outstanding balances. Use for "how are we doing?" or "give me the numbers."`,
    input_schema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'compare_periods',
    description: `Compare two time periods across any metric: revenue, services completed, new customers, estimates sent/accepted, churn. 
Use for "how did we do this week vs last week?", "compare March to February revenue", "is this month better than last month?"
period can be: "this_week", "last_week", "this_month", "last_month", "this_quarter", "ytd", or custom dates.`,
    input_schema: {
      type: 'object',
      properties: {
        period_a: { type: 'string', description: 'First period: this_week, last_week, this_month, last_month, this_quarter, ytd, or YYYY-MM-DD' },
        period_b: { type: 'string', description: 'Second period to compare against (same options)' },
        metrics: {
          type: 'array',
          items: { type: 'string', enum: ['revenue', 'services', 'new_customers', 'estimates_sent', 'estimates_accepted', 'churn', 'all'] },
          description: 'Which metrics to compare. Default: all',
        },
      },
      required: ['period_a', 'period_b'],
    },
  },
  {
    name: 'get_mrr_trend',
    description: `Get Monthly Recurring Revenue trend over time. Shows MRR by month, growth rate, and breakdown by tier. Use for "what's my MRR trend?" or "how has recurring revenue changed?"`,
    input_schema: {
      type: 'object',
      properties: {
        months: { type: 'number', description: 'How many months back to look (default 6)' },
      },
    },
  },
  {
    name: 'get_revenue_breakdown',
    description: `Break down revenue by service type, tier, city/zone, or customer. Use for "where does our revenue come from?" or "what's our biggest service line?"`,
    input_schema: {
      type: 'object',
      properties: {
        group_by: { type: 'string', enum: ['service_type', 'tier', 'city', 'customer', 'month'], description: 'How to group revenue' },
        date_from: { type: 'string', description: 'YYYY-MM-DD start (default: start of current month)' },
        date_to: { type: 'string', description: 'YYYY-MM-DD end (default: today)' },
      },
      required: ['group_by'],
    },
  },
  {
    name: 'get_estimate_funnel',
    description: `Get estimate/sales funnel metrics: sent → viewed → accepted → converted to customer. Shows conversion rates at each stage. Use for "what's our close rate?" or "how's the pipeline?"`,
    input_schema: {
      type: 'object',
      properties: {
        date_from: { type: 'string' },
        date_to: { type: 'string' },
      },
    },
  },
  {
    name: 'get_churn_analysis',
    description: `Analyze customer churn: who churned, when, what tier, estimated revenue lost. Use for "how much churn this month?" or "who did we lose?"`,
    input_schema: {
      type: 'object',
      properties: {
        date_from: { type: 'string' },
        date_to: { type: 'string' },
      },
    },
  },
  {
    name: 'get_service_mix',
    description: `Analyze the service mix: what services are most common, revenue per service type, growth trends. Use for "what's our service breakdown?" or "is lawn care growing?"`,
    input_schema: {
      type: 'object',
      properties: {
        date_from: { type: 'string' },
        date_to: { type: 'string' },
      },
    },
  },
  {
    name: 'get_report_engagement',
    description: `Service-report engagement: of the completed-visit reports SENT to customers in a period (report email via the delivery queue and/or the completion SMS), how many were opened, the open rate, the median minutes from first send to first open, and what customers did inside the report (PDF download, photo opened, map interacted, re-entry timer viewed, review link clicked, referral clicked, add-on requested, follow-up requested, question asked). Split by service line (pest, lawn, tree_shrub, mosquito, termite, rodent, palm; 'unknown' for older records) plus a total row. Also returns a top-level reserviceWithin14Days: { pest, lawn } (each {visits, reserviced, rate_pct}, rate_pct in percent 0-100) — of the performed visits on that line in the period whose 14-day follow-up window has fully closed, how many got a same-customer same-line re-service 1-14 days later; this is independent of report sends, so it's always present even for a line with no reports sent in the period. Also returns questionTopics: { <service_line>: { <topic>: count } } — Waves AI questions customers asked on their reports in the period, by what the answer covered (reentry, watering, findings, next_steps, next_visit, applied, results, summary, unrouted; the question text itself is never stored). Use for "what are customers asking on their lawn reports?",  "are customers opening their reports?", "report open rate", "which service line reads its report least?", "how fast do people open the report?", "does the pest report content cut re-services?". Defaults to the last 30 days.`,
    input_schema: {
      type: 'object',
      properties: {
        date_from: { type: 'string', description: 'YYYY-MM-DD (ET). Default: 30 days ago' },
        date_to: { type: 'string', description: 'YYYY-MM-DD (ET). Default: today' },
      },
    },
  },
  {
    name: 'get_customer_acquisition',
    description: `Analyze customer acquisition: new customers over time, lead sources, conversion from lead to active. Use for "where are new customers coming from?" or "which lead source converts best?"`,
    input_schema: {
      type: 'object',
      properties: {
        date_from: { type: 'string' },
        date_to: { type: 'string' },
      },
    },
  },
  {
    name: 'get_outstanding_balances',
    description: `Get outstanding balance summary: total owed, overdue invoices, aging breakdown, top debtors. Use for "who owes us money?" or "what's outstanding?"`,
    input_schema: {
      type: 'object',
      properties: {
        min_amount: { type: 'number', description: 'Minimum balance to include (default $0)' },
      },
    },
  },
  {
    name: 'get_payer_ar_aging',
    description: `Get third-party PAYER accounts-receivable aging ("AR by terms"): the outstanding NET-terms statement balance bucketed by days past due (current / 1-15 / 16-30 / 31-45 / 45+), split by terms (net15 / net30), plus the top past-due payers (the collections worklist). This is the BILL-TO/payer AR layer (builders, property managers, HOAs), separate from per-customer self-pay invoices. Use for "payer AR", "AR by terms", "which payers owe us?". Returns zeros until NET-terms statements exist.`,
    input_schema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'get_today_briefing',
    description: `Get a comprehensive daily briefing: today's schedule, unread messages, pending estimates, overdue customers, at-risk accounts, upcoming renewals. Use for "morning briefing" or "what do I need to know today?"`,
    input_schema: {
      type: 'object',
      properties: {},
    },
  },
];


// ─── EXECUTION ──────────────────────────────────────────────────

async function executeDashboardTool(toolName, input) {
  try {
    switch (toolName) {
      case 'get_kpi_snapshot': return await getKpiSnapshot();
      case 'compare_periods': return await comparePeriods(input);
      case 'get_mrr_trend': return await getMrrTrend(input.months || 6);
      case 'get_revenue_breakdown': return await getRevenueBreakdown(input);
      case 'get_estimate_funnel': return await getEstimateFunnel(input);
      case 'get_churn_analysis': return await getChurnAnalysis(input);
      case 'get_service_mix': return await getServiceMix(input);
      case 'get_report_engagement': return await getReportEngagement(input);
      case 'get_customer_acquisition': return await getCustomerAcquisition(input);
      case 'get_outstanding_balances': return await getOutstandingBalances(input);
      case 'get_payer_ar_aging': return await getPayerArAging();
      case 'get_today_briefing': return await getTodayBriefing();
      default: return { error: `Unknown dashboard tool: ${toolName}` };
    }
  } catch (err) {
    logger.error(`[intelligence-bar:dashboard] Tool ${toolName} failed:`, err);
    return { error: err.message };
  }
}


// ─── IMPLEMENTATIONS ────────────────────────────────────────────

async function getKpiSnapshot() {
  const r = dateRange();

  const [revMTD, revLastMonth, activeCount, newCount, pendingEst, servicesWeek, mrr, balances, healthDist] = await Promise.all([
    db('payments').where({ status: 'paid' }).whereBetween('payment_date', [r.month_start, r.month_end]).sum('amount as total').first(),
    db('payments').where({ status: 'paid' }).whereBetween('payment_date', [r.last_month_start, r.last_month_end]).sum('amount as total').first(),
    // Real customers only — active=true defaults true for leads, so match the
    // dashboard tile's pipeline_stage filter (whereLiveCustomer) instead of
    // counting prospects. Keeps the IB answer consistent with the tile.
    db('customers').modify(whereLiveCustomer).count('* as c').first(),
    // New customers this month = conversion date (member_since, an ET DATE) in
    // the window — matches the dashboard tile.
    db('customers').modify(whereLiveCustomer)
      .whereRaw(`${CONVERSION_DATE_SQL} >= ?`, [r.month_start])
      .count('* as c').first(),
    // archived_at: the conversion-guard sweep archives converted customers'
    // estimates WITHOUT changing status, so status alone over-counts.
    db('estimates').whereIn('status', ['sent', 'viewed']).whereNull('archived_at').count('* as c').first(),
    db('scheduled_services').whereBetween('scheduled_date', [r.week_start, r.week_end]).select(
      db.raw("COUNT(*) as total"),
      db.raw("COUNT(*) FILTER (WHERE status = 'completed') as completed"),
    ).first(),
    // Headline MRR = the shared breakdown (monthly lane ∪ payment-pending
    // prepay, internal excluded) — one definition with the dashboard tile and
    // the snapshot, so the IB answer can't sit below them while an annual
    // invoice awaits payment (Codex #3669 r3).
    computeMrrBreakdown(db),
    getOutstandingBalances({}),
    // Latest per customer keys on scored_at (current rows are updated in
    // place, so created_at never moves); created_at is the tie/null fallback.
    db('customer_health_scores as h')
      .join(db.raw("(SELECT customer_id, MAX(COALESCE(scored_at, created_at)) as max_scored FROM customer_health_scores GROUP BY customer_id) latest ON h.customer_id = latest.customer_id AND COALESCE(h.scored_at, h.created_at) = latest.max_scored"))
      // Archived customers keep their score rows — scope like the MRR/active counts above.
      .whereNotExists(function () { this.select(1).from('customers as ac').whereRaw('ac.id = h.customer_id').whereNotNull('ac.deleted_at'); })
      .select('h.churn_risk', db.raw('COUNT(*) as count')).groupBy('h.churn_risk'),
  ]);

  const revMTDVal = parseFloat(revMTD?.total || 0);
  const revLMVal = parseFloat(revLastMonth?.total || 0);
  const mrrVal = parseFloat(mrr?.total || 0);

  const healthMap = {};
  healthDist.forEach(h => { healthMap[h.churn_risk] = parseInt(h.count); });

  return {
    revenue_mtd: revMTDVal,
    revenue_last_month: revLMVal,
    revenue_change_pct: revLMVal > 0 ? Math.round((revMTDVal - revLMVal) / revLMVal * 100) : null,
    mrr: mrrVal,
    arr_estimate: mrrVal * 12,
    active_customers: parseInt(activeCount?.c || 0),
    new_customers_this_month: parseInt(newCount?.c || 0),
    estimates_pending: parseInt(pendingEst?.c || 0),
    services_this_week: {
      total: parseInt(servicesWeek?.total || 0),
      completed: parseInt(servicesWeek?.completed || 0),
    },
    outstanding_balances: {
      total_owed: balances.total_outstanding,
      overdue: balances.total_overdue,
      invoice_count: balances.invoice_count,
    },
    customer_health: healthMap,
    period: { month_start: r.month_start, today: r.today },
  };
}


async function comparePeriods(input) {
  const { period_a, period_b, metrics = ['all'] } = input;
  const r = dateRange();
  const wantAll = metrics.includes('all');

  function resolvePeriod(p) {
    switch (p) {
      case 'this_week': return { from: r.week_start, to: r.week_end, label: 'This week' };
      case 'last_week': return { from: r.last_week_start, to: r.last_week_end, label: 'Last week' };
      case 'this_month': return { from: r.month_start, to: r.month_end, label: 'This month' };
      case 'last_month': return { from: r.last_month_start, to: r.last_month_end, label: 'Last month' };
      case 'this_quarter': return { from: r.quarter_start, to: r.quarter_end, label: 'This quarter' };
      case 'ytd': return { from: r.year_start, to: r.year_end, label: 'YTD' };
      default:
        if (p && p.match(/^\d{4}-\d{2}$/)) {
          const [y, m] = p.split('-').map(Number);
          const start = `${y}-${String(m).padStart(2, '0')}-01`;
          const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
          const end = `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
          return { from: start, to: end, label: parseETDateTime(`${y}-${String(m).padStart(2, '0')}-15T12:00`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'America/New_York' }) };
        }
        return { from: p, to: p, label: p };
    }
  }

  const a = resolvePeriod(period_a);
  const b = resolvePeriod(period_b);
  for (const period of [a, b]) {
    if (etDayWindow(period.from, period.to).error) {
      return { error: `Unknown period "${period.label}". Use this_week, last_week, this_month, last_month, this_quarter, ytd, YYYY-MM or YYYY-MM-DD.` };
    }
  }

  // Each metric query mirrors the funnel-fix discipline applied in
  // PR #247:
  //   - Use the *event* timestamp, not created_at (sent_at, accepted_at,
  //     payment_date, etc.). An estimate created Apr 5 and sent Apr 25
  //     belongs to the Apr-25 window, not Apr-5.
  //   - Filter out drafts / cancelled / void rows that aren't real
  //     business events.
  //   - Exclude INTERNAL_TEST_CUSTOMERS (Adam Martinez et al.) so test
  //     activity can't skew period-over-period deltas.
  async function getMetrics(from, to) {
    // Estimate events are timestamptz: Eastern calendar days, as the funnel
    // counts them.
    const bounds = etDayWindow(from, to);
    const m = {};
    if (wantAll || metrics.includes('revenue')) {
      const rev = await excludeInternalPayments(
        db({ p: 'payments' })
          .leftJoin({ c: 'customers' }, 'p.customer_id', 'c.id')
          .where('p.status', 'paid')
          .whereBetween('p.payment_date', [from, to])
      ).sum('p.amount as total').first();
      m.revenue = parseFloat(rev?.total || 0);
    }
    if (wantAll || metrics.includes('services')) {
      const svc = await db('scheduled_services')
        .whereBetween('scheduled_date', [from, to])
        .whereNotIn('status', ['cancelled'])
        .select(
          db.raw("COUNT(*) as total"),
          db.raw("COUNT(*) FILTER (WHERE status = 'completed') as completed"),
        ).first();
      m.services_total = parseInt(svc?.total || 0);
      m.services_completed = parseInt(svc?.completed || 0);
    }
    if (wantAll || metrics.includes('new_customers')) {
      const nc = await excludeInternalCustomers(
        db({ c: 'customers' })
          .where('c.active', true)
          .whereNull('c.deleted_at')
          .whereIn('c.pipeline_stage', CUSTOMER_STAGES)
          // Conversion date, same source of truth as the KPI snapshot.
          .whereRaw(`${CONVERSION_DATE_SQL} >= ?`, [from]).whereRaw(`${CONVERSION_DATE_SQL} <= ?`, [to])
      ).count('* as count').first();
      m.new_customers = parseInt(nc?.count || 0);
    }
    if (wantAll || metrics.includes('estimates_sent')) {
      const es = await excludeInternalEstimates(
        db({ e: 'estimates' })
          .leftJoin({ c: 'customers' }, 'e.customer_id', 'c.id')
          // A self-serve quote's sent_at (plan_restart, plan_start, the report
          // card's service_report_cta) is a synthetic publish stamp (the
          // customer self-served the quote; nothing was delivered) — it is
          // not an estimate SENT (codex GH
          // r19 P1 on #3671) UNLESS an operator later really delivered it:
          // the admin send path stamps deliveryState.firstDeliveredAt, the
          // same real-delivery witness estimate-source-performance counts
          // for these sources (r26 P2), and the send is dated by it, since a
          // later suppressed resend rewrites sent_at (sentAtSql; codex
          // pre-push r16 P1). NULL-aware (r20 P2): legacy rows carry source
          // NULL, which a bare NOT IN would drop from the count.
          .whereRaw(...inWindowRaw(sentAtSql('e'), bounds))
          .where(whereNotUndeliveredSelfServe('e'))
      ).count('* as count').first();
      m.estimates_sent = parseInt(es?.count || 0);
    }
    if (wantAll || metrics.includes('estimates_accepted')) {
      const ea = await excludeInternalEstimates(
        db({ e: 'estimates' })
          .leftJoin({ c: 'customers' }, 'e.customer_id', 'c.id')
          .where('e.status', 'accepted')
          .whereRaw(...inWindowRaw('e.accepted_at', bounds))
      ).count('* as count').first();
      m.estimates_accepted = parseInt(ea?.count || 0);
    }
    if (wantAll || metrics.includes('churn')) {
      // churned_at is a DATE: calendar days, both ends included. A row
      // without one falls back to updated_at, a timestamptz: the Eastern
      // bounds, so the database session's zone never moves it a day (codex
      // pre-push P1).
      const [updatedInWindow, updatedBounds] = inWindowRaw('c.updated_at', bounds);
      const ch = await excludeInternalCustomers(
        db({ c: 'customers' })
          .where('c.active', false)
          .whereNull('c.deleted_at')
          .whereRaw(`(c.churned_at BETWEEN ? AND ? OR (c.churned_at IS NULL AND ${updatedInWindow}))`, [from, to, ...updatedBounds])
      ).count('* as count').first();
      m.churned = parseInt(ch?.count || 0);
    }
    return m;
  }

  const [metricsA, metricsB] = await Promise.all([getMetrics(a.from, a.to), getMetrics(b.from, b.to)]);

  // Calculate changes
  const changes = {};
  for (const key of Object.keys(metricsA)) {
    const va = metricsA[key];
    const vb = metricsB[key];
    changes[key] = {
      period_a: va,
      period_b: vb,
      delta: va - vb,
      pct_change: vb > 0 ? Math.round((va - vb) / vb * 100) : null,
    };
  }

  return {
    period_a: { ...a, metrics: metricsA },
    period_b: { ...b, metrics: metricsB },
    changes,
  };
}


async function getMrrTrend(months) {
  const now = new Date();
  const windows = [];
  for (let i = months - 1; i >= 0; i--) {
    // Walk back i ET calendar months from now; anchor each window at ET midnight.
    const startDay = etMonthStart(now, -i);
    const endDay = etMonthEnd(now, -i);
    const d = parseETDateTime(`${startDay}T00:00`);
    const monthEnd = parseETDateTime(`${endDay}T23:59:59`);
    windows.push({
      start: d,
      end: monthEnd,
      startDay, endDay,
      label: d.toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'America/New_York' }),
    });
  }

  // Real recorded MRR per month (point-in-time snapshots). A past month reads
  // its snapshot's actual MRR; the current (in-progress) month and any month
  // recorded before snapshots existed fall back to the live recompute below
  // (which dates the right customers but at today's prices AND today's
  // billing lane — the customers row is current-state, so the fallback is a
  // current-state approximation either way; snapshots are the point-in-time
  // record that replaces it going forward). The lane predicate is applied to
  // the fallback for BOTH cases deliberately: without it, per-visit / prepay
  // / per-application rows that merely carry a monthly_rate inflate the
  // recomputed months — the exact #3140 distortion — and current lane is no
  // less historical than the current rate the same query already sums.
  const currentMonthStart = etMonthStart(now);
  const { LANE_DEFINITION_BOUNDARY } = require('../mrr-bridge');
  const snapshotsByMonth = {};
  try {
    const snaps = await db('mrr_snapshots').whereIn('period_month', windows.map(w => w.startDay));
    for (const s of snaps) {
      const key = s.period_month instanceof Date
        ? s.period_month.toISOString().slice(0, 10)
        : String(s.period_month).slice(0, 10);
      snapshotsByMonth[key] = s;
    }
  } catch (err) {
    logger.warn(`[mrr-trend] snapshot read failed, using live recompute: ${err.message}`);
  }

  function parseTier(v) {
    if (Array.isArray(v)) return v;
    if (typeof v === 'string') { try { return JSON.parse(v); } catch { return []; } }
    return [];
  }

  // Payment-pending annual-prepay ids: those customers sit on billing_mode
  // 'per_application' until the prepay invoice is PAID, so the lane predicate
  // alone would drop them from the CURRENT-month recompute while the
  // completed-month snapshots and the live headline (computeMrrBreakdown)
  // both union them — the chart's current point would sit below both sources
  // whenever an annual invoice awaits payment (Codex #3669 r3 P1). The union
  // is TODAY's transient set, so it applies only to the current window — a
  // historical fallback month gets the plain lane predicate, or today's
  // pending customers would inflate months they weren't pending (or even
  // prepay) in (Codex r4). A FAILED lookup (null) degrades to no union on
  // this read surface — the chart heals on the next request; the snapshot
  // WRITER, unlike this, refuses to persist on a failed lookup (r14).
  const pendingIds = (await pendingPrepayIds(db)) || [];

  function customersActiveAsOf(endIso, endDay, { includePendingUnion = false } = {}) {
    const unionIds = includePendingUnion ? pendingIds : [];
    return excludeInternalCustomers(
      db({ c: 'customers' })
        .where('c.created_at', '<=', endIso)
        .where('c.monthly_rate', '>', 0)
        // Monthly LANE, not merely rate-bearing (#3140) — see fallback note
        // above. Pending-prepay union per the note on pendingIds.
        .where(function laneOrPendingPrepay() { this.whereRaw(MONTHLY_LANE_SQL); if (unionIds.length) this.orWhereIn('c.id', unionIds); })
        .where(function () {
          this.where('c.active', true).orWhereNotNull('c.churned_at');
        })
        .where(function () {
          this.whereNull('c.deleted_at').orWhere('c.deleted_at', '>', endIso);
        })
        .where(function () {
          // churned_at is an ET DATE: compare days, so a customer lost on the 1st still counts in the month before.
          this.whereNull('c.churned_at').orWhere('c.churned_at', '>', endDay);
        }),
    );
  }

  // Batch: one query per month, all in parallel (instead of sequential awaits)
  const settled = await Promise.all(windows.map(async w => {
    // Use the snapshot for any COMPLETED month that has one; recompute the
    // current month live (snapshots only freeze at month rollover) — UNLESS
    // the current month predates the lane-definition boundary (deploy lands
    // mid-month): its snapshot is the old wide population and the writer
    // deliberately leaves it that way (recordMrrSnapshot pre-boundary skip),
    // so recomputing it narrow here would put the population step INSIDE
    // the pre-boundary series. Prefer the wide snapshot; the boundary month
    // is then deterministically the first narrow point (Codex #3669 r14).
    const currentIsPreBoundary = currentMonthStart < LANE_DEFINITION_BOUNDARY;
    const snap = (w.startDay !== currentMonthStart || currentIsPreBoundary)
      ? snapshotsByMonth[w.startDay]
      : null;
    if (snap) {
      return {
        month: w.label,
        date: w.startDay,
        mrr: parseFloat(snap.total_mrr || 0),
        committed_mrr: parseFloat(snap.committed_mrr || 0),
        at_risk_mrr: parseFloat(snap.at_risk_mrr || 0),
        customer_count: parseInt(snap.customer_count || 0),
        by_tier: parseTier(snap.by_tier),
        source: 'snapshot',
      };
    }
    const endIso = w.end.toISOString();
    const isCurrentMonth = w.startDay === currentMonthStart;
    const [mrrRow, byTier] = await Promise.all([
      customersActiveAsOf(endIso, w.endDay, { includePendingUnion: isCurrentMonth })
        .select(
          db.raw('SUM(c.monthly_rate) as mrr'),
          db.raw('COUNT(*) as customer_count'),
        ).first(),
      customersActiveAsOf(endIso, w.endDay, { includePendingUnion: isCurrentMonth })
        .select('c.waveguard_tier', db.raw('SUM(c.monthly_rate) as mrr'), db.raw('COUNT(*) as count'))
        .groupBy('c.waveguard_tier'),
    ]);
    return {
      month: w.label,
      date: w.startDay,
      mrr: parseFloat(mrrRow?.mrr || 0),
      committed_mrr: null,
      at_risk_mrr: null,
      customer_count: parseInt(mrrRow?.customer_count || 0),
      by_tier: byTier.map(t => ({ tier: t.waveguard_tier || 'None', mrr: parseFloat(t.mrr || 0), count: parseInt(t.count) })),
      source: 'computed',
    };
  }));

  const results = settled;

  // Growth rates. Never computed across the lane-definition boundary
  // (#3669, Codex r8+r14): pre-boundary points hold the old wide
  // population — guaranteed on BOTH deploy timings, because the writer
  // skips pre-boundary snapshot writes and the recompute above prefers a
  // pre-boundary current month's wide snapshot. Exactly one pair crosses
  // (into the boundary month); it reads null and drops out of
  // avg_growth_pct, which already skips nulls. Same rule and constant as
  // the Net MRR bridge.
  for (let i = 1; i < results.length; i++) {
    const prev = results[i - 1];
    const crossesLaneBoundary = prev.date < LANE_DEFINITION_BOUNDARY && results[i].date >= LANE_DEFINITION_BOUNDARY;
    results[i].growth_pct = (!crossesLaneBoundary && prev.mrr > 0)
      ? Math.round((results[i].mrr - prev.mrr) / prev.mrr * 100)
      : null;
  }

  return {
    trend: results,
    current_mrr: results[results.length - 1]?.mrr || 0,
    current_arr: (results[results.length - 1]?.mrr || 0) * 12,
    avg_growth_pct: results.filter(r => r.growth_pct != null).length > 0
      ? Math.round(results.filter(r => r.growth_pct != null).reduce((s, r) => s + r.growth_pct, 0) / results.filter(r => r.growth_pct != null).length)
      : null,
  };
}


async function getRevenueBreakdown(input) {
  const { group_by, date_from, date_to } = input;
  const r = dateRange();
  const from = date_from || r.month_start;
  const to = date_to || r.today;

  if (group_by === 'service_type') {
    const rows = await db('service_records')
      .whereBetween('service_date', [from, to])
      .where('status', 'completed')
      .select('service_type', db.raw('COUNT(*) as count'), db.raw('SUM(COALESCE(revenue, 0)) as revenue'))
      .groupBy('service_type').orderByRaw('SUM(COALESCE(revenue, 0)) DESC');
    return { group_by, period: { from, to }, rows: rows.map(r => ({ service_type: r.service_type, count: parseInt(r.count), revenue: parseFloat(r.revenue || 0) })) };
  }

  if (group_by === 'tier') {
    // Archived (soft-deleted) customers keep active=true — scope on deleted_at like whereLiveCustomer (services/customer-stages.js).
    const rows = await db('customers').where({ active: true }).whereNull('deleted_at')
      .select('waveguard_tier', db.raw('COUNT(*) as count'), db.raw('SUM(monthly_rate) as mrr'))
      .groupBy('waveguard_tier').orderByRaw('SUM(monthly_rate) DESC');
    return { group_by, rows: rows.map(r => ({ tier: r.waveguard_tier || 'None', count: parseInt(r.count), mrr: parseFloat(r.mrr || 0), arr: parseFloat(r.mrr || 0) * 12 })) };
  }

  if (group_by === 'city') {
    const rows = await db('customers').where({ active: true }).whereNull('deleted_at').whereNotNull('city').where('city', '!=', '')
      .select('city', db.raw('COUNT(*) as count'), db.raw('SUM(monthly_rate) as mrr'))
      .groupBy('city').orderByRaw('SUM(monthly_rate) DESC');
    return { group_by, rows: rows.map(r => ({ city: r.city, count: parseInt(r.count), mrr: parseFloat(r.mrr || 0) })) };
  }

  if (group_by === 'customer') {
    const rows = await db('payments').where({ status: 'paid' }).whereNull('payments.payer_id').whereBetween('payment_date', [from, to])
      .leftJoin('customers', 'payments.customer_id', 'customers.id')
      .select('customers.id', 'customers.first_name', 'customers.last_name', 'customers.waveguard_tier',
        db.raw('SUM(payments.amount) as total'), db.raw('COUNT(*) as payments'))
      .groupBy('customers.id', 'customers.first_name', 'customers.last_name', 'customers.waveguard_tier')
      .orderByRaw('SUM(payments.amount) DESC').limit(20);
    return { group_by, period: { from, to }, rows: rows.map(r => ({ id: r.id, name: `${r.first_name} ${r.last_name}`, tier: r.waveguard_tier, total: parseFloat(r.total || 0), payments: parseInt(r.payments) })) };
  }

  if (group_by === 'month') {
    const rows = await db('payments').where({ status: 'paid' }).whereBetween('payment_date', [from, to])
      .select(db.raw("TO_CHAR(payment_date, 'YYYY-MM') as month"), db.raw('SUM(amount) as total'), db.raw('COUNT(*) as payments'))
      .groupByRaw("TO_CHAR(payment_date, 'YYYY-MM')").orderByRaw("TO_CHAR(payment_date, 'YYYY-MM')");
    return { group_by, rows: rows.map(r => ({ month: r.month, total: parseFloat(r.total || 0), payments: parseInt(r.payments) })) };
  }

  return { error: 'Invalid group_by' };
}


async function getEstimateFunnel(input) {
  const r = dateRange();
  const from = input.date_from || r.month_start;
  const to = input.date_to || r.today;
  // Every date this funnel compares is a timestamptz: Eastern calendar days.
  const bounds = etDayWindow(from, to);
  if (bounds.error) return { error: bounds.error };

  // Each stage counts estimates whose stage *transition* timestamp
  // (sent_at / viewed_at / accepted_at / declined_at) falls in the
  // window — NOT created_at. The previous version counted draft rows
  // (status defaults to 'draft' on insert), which inflated the "Sent"
  // bucket with estimates the operator only started but never delivered.
  //
  // INTERNAL_TEST_CUSTOMERS are excluded at every stage via the
  // excludeInternalEstimates helper so funnel/close-rate metrics
  // reflect real prospect activity only.
  //
  // The funnel is the estimates staff delivered: every query here leaves out
  // a self-serve quote the customer opened from the portal or a report card
  // (plan restart, plan start, report card), whose sent_at is a mint stamp,
  // unless staff really delivered it
  // (whereNotUndeliveredSelfServe, as compare_periods counts sends; codex
  // pre-push P1). Every stage leaves out the same rows. Each stage still
  // counts by its own timestamp in the window (stage-transition volume, as
  // on main), so view_rate and close_rate are window ratios, not send-cohort
  // rates; the by-service block below is the cohort view.
  // compare_periods' accepted count still includes them (a count with no
  // rate). A delivered one counts as sent at its first delivery
  // (sentAtSql, in every query dated by the send; codex pre-push r16: a
  // suppressed resend rewrites sent_at) and as viewed only from its delivery
  // on (countableViewAtSql; codex pre-push r15): the portal look before the
  // send is not a viewed send.
  function stageQuery(instantSql, status) {
    let qb = db({ e: 'estimates' })
      .leftJoin({ c: 'customers' }, 'e.customer_id', 'c.id')
      .whereRaw(...inWindowRaw(instantSql, bounds))
      .where(whereNotUndeliveredSelfServe('e'));
    if (status) qb = qb.where('e.status', status);
    return excludeInternalEstimates(qb);
  }

  const [sent, viewed, accepted, declined] = await Promise.all([
    // Query #1 computes both sent volume AND the sent cohort's own outcomes in
    // one scan so conversion rates stay strictly within 0–100% even when short
    // windows (e.g. Today) include carry-over acceptances from earlier sends.
    stageQuery(sentAtSql('e')).select(
      db.raw('COUNT(*) as c'),
      db.raw(`COUNT(*) FILTER (WHERE ${countableViewAtSql('e')} >= ${sentAtSql('e')} AND ${countableViewAtSql('e')} < ?) as cohort_viewed`, [bounds.toTs]),
      // Require acceptance/decline within [sentAt, toTs) so neither pre-delivery
      // self-serve decisions nor post-window outcomes distort historical cohorts.
      db.raw(`COUNT(*) FILTER (WHERE e.status = 'accepted' AND e.accepted_at >= ${sentAtSql('e')} AND e.accepted_at < ?) as cohort_accepted`, [bounds.toTs]),
      db.raw(`COUNT(*) FILTER (WHERE e.status = 'declined' AND e.declined_at >= ${sentAtSql('e')} AND e.declined_at < ?) as cohort_declined`, [bounds.toTs]),
    ).first(),
    stageQuery(countableViewAtSql('e')).count('* as c').first(),
    stageQuery('e.accepted_at', 'accepted').count('* as c').first(),
    stageQuery('e.declined_at', 'declined').count('* as c').first(),
  ]);

  const [totalSent, totalViewed, totalAccepted, totalDeclined] = [sent, viewed, accepted, declined]
    .map((row) => parseInt(row?.c || 0));
  const cohortViewed = parseInt(sent?.cohort_viewed || 0);
  const cohortAccepted = parseInt(sent?.cohort_accepted || 0);
  const cohortDeclined = parseInt(sent?.cohort_declined || 0);

  const avgResponse = await excludeInternalEstimates(
    db({ e: 'estimates' })
      .leftJoin({ c: 'customers' }, 'e.customer_id', 'c.id')
      .where('e.status', 'accepted')
      .whereRaw(...inWindowRaw('e.accepted_at', bounds))
      // A response follows the send it answers: an acceptance before the send
      // anchor (a portal accept while a staff send was in flight, which the
      // send path keeps) has no response time, and still counts as accepted
      // above (codex pre-push P1). A NULL anchor drops the row, as before.
      .whereRaw(`e.accepted_at >= ${sentAtSql('e')}`)
      .where(whereNotUndeliveredSelfServe('e'))
  ).select(db.raw(`AVG(EXTRACT(EPOCH FROM (e.accepted_at - ${sentAtSql('e')})) / 3600) as avg_hrs`)).first();

  const totalValue = await excludeInternalEstimates(
    db({ e: 'estimates' })
      .leftJoin({ c: 'customers' }, 'e.customer_id', 'c.id')
      .where('e.status', 'accepted')
      .whereRaw(...inWindowRaw('e.accepted_at', bounds))
      .where(whereNotUndeliveredSelfServe('e'))
  ).select(db.raw('COALESCE(SUM(COALESCE(e.monthly_total,0) + COALESCE(e.onetime_total,0)), 0) as total')).first();

  // What leads asked for: the window's SENT cohort grouped by the free-text
  // service_interest captured at estimate creation, each row carrying the
  // cohort's current outcome (won / lost / still open). Cohort semantics on
  // purpose — the question is "of the estimates we sent, what services were
  // they for and how are they closing", not stage-transition volume like the
  // funnel above (an estimate sent last week and accepted today counts in ITS
  // sent-week cohort, not today's).
  //
  // lost = declined OR expired — expired is a terminal loss everywhere else
  // (sales-capture's won/lost semantics above; EstimatePage stats), so a dead
  // estimate must not read as still-open follow-up work here. Archived rows
  // are excluded entirely: the conversion-guard sweep archives WITHOUT
  // changing status, so without the filter they'd re-inflate service demand
  // (same reason the pending-estimates KPI filters archived_at).
  const SERVICE_KEY_SQL = "COALESCE(NULLIF(TRIM(e.service_interest), ''), 'Unspecified')";
  const byService = await excludeInternalEstimates(
    db({ e: 'estimates' })
      .leftJoin({ c: 'customers' }, 'e.customer_id', 'c.id')
      .whereNull('e.archived_at')
      .whereRaw(...inWindowRaw(sentAtSql('e'), bounds))
      .where(whereNotUndeliveredSelfServe('e'))
  )
    .select(
      db.raw(`${SERVICE_KEY_SQL} as service`),
      db.raw('COUNT(*) as sent'),
      // won = accepted, or an expired offer whose customer booked another way (the
      // reclaim's code, estimate-winloss isBookedOtherWayRow); that row is not lost. Dollars
      // stay accepted-only: the customer did not necessarily buy at this offer's price.
      db.raw(`COUNT(*) FILTER (WHERE e.status = 'accepted' OR ${bookedWinSql('e')}) as won`),
      db.raw(`COUNT(*) FILTER (WHERE e.status IN ('declined', 'expired') AND NOT ${bookedWinSql('e')}) as lost`),
      db.raw(`COALESCE(SUM(COALESCE(e.monthly_total,0) + COALESCE(e.onetime_total,0)) FILTER (WHERE e.status = 'accepted'), 0) as won_value`),
    )
    .groupBy(db.raw(SERVICE_KEY_SQL))
    .orderByRaw('COUNT(*) DESC')
    .limit(8);

  // Open follow-up work: the window's sent cohort still undecided RIGHT NOW
  // (status sent/viewed, not archived). A direct count — the old
  // sent−accepted−declined arithmetic mixed stage-transition windows, so a
  // period with carry-over wins/losses could go negative or understate the
  // live pipeline.
  const openNow = await excludeInternalEstimates(
    db({ e: 'estimates' })
      .leftJoin({ c: 'customers' }, 'e.customer_id', 'c.id')
      .whereNull('e.archived_at')
      .whereRaw(...inWindowRaw(sentAtSql('e'), bounds))
      .whereIn('e.status', ['sent', 'viewed'])
      .where(whereNotUndeliveredSelfServe('e'))
  ).count('* as c').first();

  return {
    period: { from, to },
    funnel: {
      sent: totalSent,
      viewed: totalViewed,
      accepted: totalAccepted,
      declined: totalDeclined,
      // Current open follow-ups from this window's sent cohort — NOT
      // sent−accepted−declined (those are per-stage transition counts whose
      // windows don't share a cohort; the subtraction could go negative).
      pending: parseInt(openNow?.c || 0, 10),
    },
    by_service: byService.map((r) => ({
      service: r.service,
      sent: parseInt(r.sent, 10),
      won: parseInt(r.won, 10),
      lost: parseInt(r.lost, 10),
      open: parseInt(r.sent, 10) - parseInt(r.won, 10) - parseInt(r.lost, 10),
      wonValue: parseFloat(r.won_value) || 0,
    })),
    cohort: {
      sent: totalSent,
      viewed: cohortViewed,
      accepted: cohortAccepted,
      declined: cohortDeclined,
    },
    rates: {
      view_rate: totalSent > 0 ? Math.round((cohortViewed / totalSent) * 100) : 0,
      close_rate: totalSent > 0 ? Math.round((cohortAccepted / totalSent) * 100) : 0,
      decline_rate: totalSent > 0 ? Math.round((cohortDeclined / totalSent) * 100) : 0,
    },
    avg_response_hours: parseFloat(avgResponse?.avg_hrs || 0).toFixed(1),
    total_accepted_value: parseFloat(totalValue?.total || 0),
    excluded_internal_customers: INTERNAL_TEST_CUSTOMERS,
  };
}


async function getChurnAnalysis(input) {
  const r = dateRange();
  const from = input.date_from || r.month_start;
  const to = input.date_to || r.today;
  // A cancel is a customer whose stage is churned now, dated and priced as the recurring plans card does it.
  // The cancel flow clears monthly_rate, so the value lost is the price saved at cancel (churn_mrr). A cancel
  // with no saved price is listed with a null price and left out of the totals, never counted as $0.
  const rows = await db('customers as c')
    .where('c.pipeline_stage', 'churned')
    .modify(whereNotInternalTestCustomer, 'c.id')
    .select('c.id', 'c.first_name', 'c.last_name', 'c.waveguard_tier', 'c.monthly_rate', 'c.churn_mrr', 'c.city',
      'c.member_since', 'c.active', 'c.pipeline_stage', 'c.churned_at', 'c.deleted_at',
      db.raw("(c.pipeline_stage_changed_at AT TIME ZONE 'America/New_York')::date as stage_changed_et"),
      db.raw("(c.deleted_at AT TIME ZONE 'America/New_York')::date as deleted_et"));
  const churned = rows
    .map((c) => ({ ...c, left_on: exitDateOf(c), price: planRateOf(c) || null }))
    .filter((c) => c.left_on && c.left_on >= from && c.left_on <= to)
    .sort((a, b) => (b.price || 0) - (a.price || 0));

  const byTier = {};
  let totalLostMRR = 0;
  for (const c of churned) {
    const tier = c.waveguard_tier || 'None';
    byTier[tier] = byTier[tier] || { count: 0, mrr_lost: 0, price_not_saved: 0 };
    byTier[tier].count++;
    if (c.price == null) byTier[tier].price_not_saved++;
    byTier[tier].mrr_lost += c.price || 0;
    totalLostMRR += c.price || 0;
  }
  const notSaved = churned.filter((c) => c.price == null).length;

  return {
    period: { from, to },
    total_churned: churned.length,
    price_not_saved: notSaved,
    total_mrr_lost: Math.round(totalLostMRR * 100) / 100,
    total_arr_lost: Math.round(totalLostMRR * 12 * 100) / 100,
    ...(notSaved > 0 && { note: `${notSaved} of ${churned.length} cancels have no saved plan price: the totals leave them out.` }),
    by_tier: byTier,
    customers: churned.map((c) => ({
      id: c.id,
      name: `${c.first_name} ${c.last_name}`,
      tier: c.waveguard_tier,
      monthly_rate: c.price,
      price_saved: c.price != null,
      city: c.city,
      member_since: c.member_since,
      churned_at: c.left_on,
    })),
  };
}


async function getServiceMix(input) {
  const r = dateRange();
  const from = input.date_from || r.month_start;
  const to = input.date_to || r.today;

  const category = "CASE WHEN sr.service_type ILIKE '%pest%' THEN 'Pest Control' WHEN sr.service_type ILIKE '%lawn%' OR sr.service_type ILIKE '%turf%' THEN 'Lawn Care' WHEN sr.service_type ILIKE '%mosquito%' THEN 'Mosquito' WHEN sr.service_type ILIKE '%termite%' THEN 'Termite' WHEN sr.service_type ILIKE '%tree%' OR sr.service_type ILIKE '%shrub%' THEN 'Tree & Shrub' WHEN sr.service_type ILIKE '%rodent%' THEN 'Rodent' ELSE 'Other' END";
  const mix = await excludeInternalCustomers(
    db({ sr: 'service_records' })
      .leftJoin({ c: 'customers' }, 'sr.customer_id', 'c.id')
      .whereBetween('sr.service_date', [from, to])
      .where('sr.status', 'completed'),
  )
    .select(
      db.raw(`${category} as category`),
      db.raw('COUNT(*) as service_count'),
      db.raw('SUM(COALESCE(sr.revenue, 0)) as revenue'),
      db.raw('COUNT(DISTINCT sr.customer_id) as unique_customers'),
    )
    .groupByRaw(category)
    .orderByRaw('COUNT(*) DESC');

  const total = mix.reduce((s, m) => s + parseInt(m.service_count), 0);

  return {
    period: { from, to },
    total_services: total,
    mix: mix.map(m => ({
      category: m.category,
      service_count: parseInt(m.service_count),
      pct_of_total: total > 0 ? Math.round(parseInt(m.service_count) / total * 100) : 0,
      revenue: parseFloat(m.revenue || 0),
      unique_customers: parseInt(m.unique_customers),
    })),
  };
}


// Report engagement — the read path for the service-report telemetry that
// completion + the public report page already write (service_report_events,
// service_report_deliveries.sent_at, service_records.report_viewed_at).
// Cohort = service_report_v1 records whose report was FIRST sent inside the
// window. Every send source is server-owned: the per-recipient email ledger
// (email_messages, keyed service_report_ready:<record>:<role> — the earliest
// recipient success, so a partial multi-recipient send still counts from its
// first delivery), the delivery queue's terminal sent_at, and the
// completion-SMS stamp the dispatch route / deferred sender write into
// service_records.structured_notes. The sms_sent/mms_sent EVENT rows are
// deliberately not used — the public token endpoint accepts those names, so
// a token holder could forge a send. Non-v1 completions text a generic
// portal link and stamp the same SMS status, so the cohort is filtered to
// report_template_version = service_report_v1. An open is the FIRST view at
// or after the first send, from either signal: the immutable first-view
// stamp (report_viewed_at) when it falls after the send, or the page-load
// service_report_viewed event (customer-only — the client never fires it for
// a staff token). The stamp alone would hide every later real open once a
// pre-send view had claimed it. In-report actions are distinct records with
// the (customer-written) event.
const REPORT_ACTION_EVENTS = [
  'pdf_downloaded',
  'photo_opened',
  'map_interacted',
  'reentry_timer_viewed',
  'review_request_clicked',
  'referral_cta_clicked',
  'cross_sell_requested',
  'followup_requested',
  'report_question_asked',
];

// 14-day re-service tracking (owner ask 2026-09-28): pest and lawn are the
// only two lines with a re-service program. There is NO foreign key from a
// re-service to the visit it follows up on, so a match is inferred: same
// customer, same service line, 1-14 days after a performed visit.
//
// The unit is the VISIT (scheduled_services), and ONE canonical completion
// record speaks for it (a record from before the booking back-link existed
// is its own visit) — CANONICAL_SIBLING from completion-record-invariants
// (the record pinned by the newest succeeded completion attempt, else the
// newest sibling, any status), exactly as closeout-status.js resolves it:
// service_records.scheduled_service_id is one-to-many, and siblings can
// disagree. That record's FROZEN completion-time evidence decides everything,
// never the booking row an admin can still edit after closeout
// (20260830000051_repair_recap_callback_flags.js): is_callback or
// service_data.completedServiceKey = re-service, service_line = the line
// (no line = excluded, never guessed), service_date = the day, for the
// period AND the 14-day window.
//
// Visits (the denominator) are PERFORMED, customer-visible visits only — a
// completed canonical record, outcome not incomplete / declined /
// inspection-only (the Pest Pressure prior-visit rule,
// pest-pressure/first-visit.js). A re-service counts whatever its outcome or
// record status (an incomplete callback is still a callback), and credits
// only ONE visit: the nearest performed visit before it on that line.
//
// Right-censoring: a visit from the last 14 days hasn't had its full 14-day
// follow-up window pass yet, so counting it as a "no re-service" visit
// biases the rate low. A visit exactly 14 days ago still has its 14th
// follow-up day running today, so `cutoff` (the caller's ET "today" minus
// 15 days — visit day D counts only when D + 14 < today) is an ADDITIONAL
// upper bound on the visit's own service date — never on the [from, to]
// window itself — so only visits whose window has fully closed are counted
// at all.
const RESERVICE_LINES = ['pest', 'lawn'];

// One classification of a completion record, shared by the linked
// (canonical) and legacy (unlinked) branches of the query below.
const recordFields = (alias) => `
             ${alias}.service_date,
             ${alias}.status AS record_status,
             NULLIF(${alias}.service_line, '') AS record_line,
             ${alias}.service_data->>'completedServiceKey' AS frozen_key,
             -- COALESCE both sides: a record with no frozen key must read
             -- false here, never NULL (NOT NULL would drop the visit).
             (COALESCE(${alias}.is_callback, false) = true
              OR COALESCE(${alias}.service_data->>'completedServiceKey', '') IN ('pest_re_service', 'lawn_re_service')) AS is_reservice,
             COALESCE(${alias}.structured_notes->>'visitOutcome', '') AS visit_outcome,
             (${customerVisibleServiceRecordPredicate(alias)}) AS customer_visible`;

async function getReserviceWithin14Days(from, to, cutoff) {
  // Every date that can matter: visits in [from, LEAST(to, cutoff)] and the
  // re-services (and nearer later visits) up to 14 days past that end.
  const { rows } = await db.raw(`
    WITH candidates AS (
      -- Bound the canonical-record resolution to bookings with a completion
      -- record dated in the window. The canonical record is always one of a
      -- booking's own records, so a booking whose canonical date is in the
      -- window is never dropped here; the exact date checks come after.
      SELECT DISTINCT s.scheduled_service_id AS id
      FROM service_records s
      WHERE s.scheduled_service_id IS NOT NULL
        AND s.service_date >= ?::date AND s.service_date <= LEAST(?::date, ?::date) + 14
    ),
    completed AS (
      SELECT ss.id, ss.customer_id, ${recordFields('srec')}
      FROM candidates c
      JOIN scheduled_services ss ON ss.id = c.id
      CROSS JOIN LATERAL (${CANONICAL_SIBLING}) canonical
      JOIN service_records srec ON srec.id = canonical.id
      WHERE ss.status = 'completed'
      UNION ALL
      -- Legacy records predating the booking back-link (migration
      -- 20260427000007 left them NULL, no backfill; their callback flag and
      -- line were backfilled since): each is its own visit, classified by
      -- the same fields.
      SELECT legacy.id, legacy.customer_id, ${recordFields('legacy')}
      FROM service_records legacy
      WHERE legacy.scheduled_service_id IS NULL
        AND legacy.service_date >= ?::date AND legacy.service_date <= LEAST(?::date, ?::date) + 14
    ),
    performed AS (
      -- Every performed treatment, visible or not: the nearest-visit choice
      -- below must see an internal-only treatment too, or its callback would
      -- land on an older visit. Visibility limits only the denominator.
      SELECT id, customer_id, service_date, record_line AS service_line, customer_visible
      FROM completed
      WHERE NOT is_reservice
        AND record_status = 'completed'
        AND visit_outcome NOT IN (${NON_PERFORMED_VISIT_OUTCOMES.map(() => '?').join(', ')})
    ),
    visits AS (
      SELECT id, customer_id, service_date, service_line
      FROM performed
      WHERE customer_visible
        AND service_date >= ?::date AND service_date <= LEAST(?::date, ?::date)
    ),
    reservices AS (
      SELECT id, customer_id, service_date,
             CASE
               WHEN frozen_key = 'pest_re_service' THEN 'pest'
               WHEN frozen_key = 'lawn_re_service' THEN 'lawn'
               ELSE record_line
             END AS service_line
      FROM completed
      WHERE is_reservice
    ),
    attributed AS (
      -- Each re-service credits ONE visit: the nearest performed visit before
      -- it on the same line (1-14 days), so two visits close together never
      -- both claim one callback. A nearer visit after the period wins too, so
      -- an in-period visit is never credited with someone else's callback.
      SELECT DISTINCT ON (r.id) r.id AS reservice_id, pv.id AS visit_id
      FROM reservices r
      JOIN performed pv
        ON pv.customer_id = r.customer_id
       AND pv.service_line = r.service_line
       AND r.service_date > pv.service_date
       AND r.service_date <= pv.service_date + INTERVAL '14 days'
      ORDER BY r.id, pv.service_date DESC, pv.id DESC
    )
    SELECT v.service_line,
           COUNT(DISTINCT v.id)::int AS visits,
           COUNT(DISTINCT att.visit_id)::int AS reserviced
    FROM visits v
    LEFT JOIN attributed att ON att.visit_id = v.id
    WHERE v.service_line IN (${RESERVICE_LINES.map(() => '?').join(', ')})
    GROUP BY v.service_line
  `, [from, to, cutoff, from, to, cutoff, ...NON_PERFORMED_VISIT_OUTCOMES, from, to, cutoff, ...RESERVICE_LINES]);

  const byLine = {};
  for (const row of rows) {
    const visits = parseInt(row.visits, 10) || 0;
    const reserviced = parseInt(row.reserviced, 10) || 0;
    byLine[row.service_line] = {
      visits,
      reserviced,
      // Percent (0-100), like this module's other rates (view_rate,
      // open_rate_pct); null when there were no visits to measure.
      rate_pct: visits > 0 ? Math.round((reserviced / visits) * 100) : null,
    };
  }
  return byLine;
}

// What customers ask Waves AI on their reports, by the topic each answer
// came from (report-assistant.js REPORT_QUESTION_TOPICS). The ask route
// never stores the question text, only its length and this key (owner
// ruling 2026-09-28). Keyed by service line, independent of report sends;
// questions asked before topics were recorded carry none and are left out.
// Only the ask route writes these rows: the report page's public events
// endpoint refuses this event (reports-public.js SERVER_ONLY_REPORT_EVENTS).
// Older rows could carry any metadata, so only the fixed topic list is
// counted and an arbitrary string never reaches the Intelligence Bar's model
// as a "topic".
async function getReportQuestionTopics(fromTs, toTs) {
  const { rows } = await db.raw(`
    SELECT COALESCE(NULLIF(srec.service_line, ''), 'unknown') AS service_line,
           sre.metadata->>'topic' AS topic,
           COUNT(*)::int AS questions
    FROM service_report_events sre
    JOIN service_records srec ON srec.id = sre.service_record_id
    WHERE sre.event_name = 'report_question_asked'
      AND sre.metadata->>'topic' IN (${REPORT_QUESTION_TOPICS.map(() => '?').join(', ')})
      AND sre.occurred_at >= ? AND sre.occurred_at < ?
    GROUP BY 1, 2
    ORDER BY 1, 3 DESC
  `, [...REPORT_QUESTION_TOPICS, fromTs, toTs]);
  const byLine = {};
  for (const row of rows) {
    if (!byLine[row.service_line]) byLine[row.service_line] = {};
    byLine[row.service_line][row.topic] = parseInt(row.questions, 10) || 0;
  }
  return byLine;
}

async function getReportEngagement(input = {}) {
  const now = new Date();
  // Inclusive lower bound: 29 days back + today = exactly 30 ET calendar days.
  const from = input.date_from || etDateString(addETDays(now, -29));
  const to = input.date_to || etDateString(now);
  // ET wall-clock day bounds as real Dates — the send timestamps are
  // timestamptz, so a naive string here would shift the window 4-5 hours.
  const bounds = etDayWindow(from, to);
  if (bounds.error) return { error: bounds.error };
  const { fromTs, toTs } = bounds;

  const actionFlags = REPORT_ACTION_EVENTS
    .map((name) => `BOOL_OR(sre.event_name = '${name}') AS ${name}`)
    .join(',\n           ');
  const actionPassthrough = REPORT_ACTION_EVENTS
    .map((name) => `act.${name}`)
    .join(',\n             ');
  const actionCounts = REPORT_ACTION_EVENTS
    .map((name) => `(COUNT(*) FILTER (WHERE opn.${name}))::int AS ${name}`)
    .join(',\n           ');
  const actionList = REPORT_ACTION_EVENTS.map((name) => `'${name}'`).join(', ');

  const { rows } = await db.raw(`
    WITH sends AS (
      SELECT service_record_id, MIN(sent_at) AS first_sent_at
      FROM (
        SELECT service_record_id, sent_at
        FROM service_report_deliveries
        WHERE status = 'sent' AND sent_at IS NOT NULL
        UNION ALL
        SELECT split_part(idempotency_key, ':', 2)::uuid AS service_record_id, sent_at
        FROM email_messages
        WHERE idempotency_key LIKE 'service_report_ready:%'
          AND split_part(idempotency_key, ':', 2) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          AND status IN ('sent', 'delivered', 'opened', 'clicked')
          AND sent_at IS NOT NULL
        UNION ALL
        SELECT id AS service_record_id,
               COALESCE(structured_notes->>'completionSmsDeferredDeliveredAt',
                        structured_notes->>'sentSmsAt')::timestamptz AS sent_at
        FROM service_records
        WHERE structured_notes->>'completionSmsStatus' = 'sent'
          AND COALESCE(structured_notes->>'completionSmsDeferredDeliveredAt',
                       structured_notes->>'sentSmsAt') ~ '^\\d{4}-\\d{2}-\\d{2}T'
      ) snd
      GROUP BY service_record_id
    ),
    cohort AS (
      SELECT srec.id,
             COALESCE(NULLIF(srec.service_line, ''), 'unknown') AS service_line,
             snd.first_sent_at,
             srec.report_viewed_at
      FROM sends snd
      JOIN service_records srec ON srec.id = snd.service_record_id
      WHERE srec.report_template_version = 'service_report_v1'
        AND snd.first_sent_at >= ? AND snd.first_sent_at < ?
    ),
    acts AS (
      SELECT sre.service_record_id,
           MIN(sre.occurred_at) FILTER (WHERE sre.event_name = 'service_report_viewed') AS first_view_event_at,
           ${actionFlags}
      FROM service_report_events sre
      JOIN cohort rpt ON rpt.id = sre.service_record_id
      WHERE sre.event_name IN ('service_report_viewed', ${actionList})
        AND sre.occurred_at >= rpt.first_sent_at
      GROUP BY sre.service_record_id
    ),
    opens AS (
      SELECT rpt.service_line,
             rpt.first_sent_at,
             LEAST(
               CASE WHEN rpt.report_viewed_at >= rpt.first_sent_at THEN rpt.report_viewed_at END,
               act.first_view_event_at
             ) AS first_open_at,
             ${actionPassthrough}
      FROM cohort rpt
      LEFT JOIN acts act ON act.service_record_id = rpt.id
    )
    SELECT opn.service_line,
           GROUPING(opn.service_line) AS is_total,
           COUNT(*)::int AS sent,
           (COUNT(*) FILTER (WHERE opn.first_open_at IS NOT NULL))::int AS opened,
           percentile_cont(0.5) WITHIN GROUP (
             ORDER BY EXTRACT(EPOCH FROM (opn.first_open_at - opn.first_sent_at)) / 60.0
           ) FILTER (WHERE opn.first_open_at IS NOT NULL) AS median_minutes_to_open,
           ${actionCounts}
    FROM opens opn
    GROUP BY ROLLUP (opn.service_line)
    ORDER BY is_total DESC, sent DESC
  `, [fromTs, toTs]);

  const shape = (row) => {
    const sent = parseInt(row.sent, 10) || 0;
    const opened = parseInt(row.opened, 10) || 0;
    const out = {
      sent,
      opened,
      open_rate_pct: sent > 0 ? Math.round(opened / sent * 100) : 0,
      median_minutes_to_open: row.median_minutes_to_open == null ? null : Math.round(parseFloat(row.median_minutes_to_open)),
    };
    for (const name of REPORT_ACTION_EVENTS) out[name] = parseInt(row[name], 10) || 0;
    return out;
  };
  const totalRow = rows.find((r) => Number(r.is_total) === 1);
  const byLine = rows.filter((r) => Number(r.is_total) !== 1);

  // Top-level, independent of the send/open cohort above: reserviceWithin14Days
  // is keyed off visit scheduled_date, not report-send date, so it must not
  // depend on a report having actually been sent for that line in the
  // window — a line with visits but no sent reports would otherwise silently
  // lose the metric. It uses the same [from, to] window the caller asked
  // for. reserviceCutoff (today ET minus 15 days, from the same `now` this
  // tool's own window defaults use — a visit exactly 14 days ago still has
  // its 14th follow-up day running today) right-censors it: a visit whose
  // 14-day follow-up window hasn't fully passed yet is excluded rather than
  // counted as "no re-service".
  const reserviceCutoff = etDateString(addETDays(now, -15));
  const reserviceByLine = await getReserviceWithin14Days(from, to, reserviceCutoff);
  const questionTopics = await getReportQuestionTopics(fromTs, toTs);
  const reserviceWithin14Days = {};
  for (const line of RESERVICE_LINES) {
    reserviceWithin14Days[line] = reserviceByLine[line] || { visits: 0, reserviced: 0, rate_pct: null };
  }

  return {
    period: { from, to },
    cohort: 'service_report_v1 records first sent to the customer (report email per the email ledger / delivery queue, or the completion SMS/MMS per the server-stamped send status) in the period',
    total: totalRow ? shape(totalRow) : shape({ sent: 0, opened: 0 }),
    by_service_line: byLine.map((r) => ({ service_line: r.service_line, ...shape(r) })),
    reserviceWithin14Days,
    questionTopics,
    notes: [
      'opened = the report was first viewed at or after the first send, per the customer-only page-load event or the first-view stamp. Staff previews with a staff JWT and portal static views never count, but a staff download through the plain customer PDF link stamps the first view (that link cannot carry the staff JWT), so a small share of opens can be internal QA. A view that predates every send does not count, and does not hide a later real open.',
      'median_minutes_to_open is over those post-send first opens',
      'action counts are distinct reports with at least one such event at or after the first send (pdf_downloaded shares the staff-download caveat above)',
      "service_line 'unknown' = records completed before the line was stamped on the record",
      'questionTopics counts Waves AI questions asked on reports in the period, by service line, by the topic each answer came from (reentry, watering, findings, next_steps, next_visit, applied, results, summary, unrouted); the question text is never stored, and questions asked before topics were recorded are not counted',
      'reserviceWithin14Days (pest and lawn only, top-level — independent of whether a report was sent) counts performed, customer-visible, non-re-service visits in the period that got a same-customer same-line re-service 1-14 days later (each re-service credits only its nearest earlier visit), classified from the canonical completion record of each visit (not the editable booking); rate_pct is a percent (0-100), null when there were no such visits; a visit is only counted once its 14-day follow-up window has fully closed (excluded until the day after)',
    ],
  };
}


async function getCustomerAcquisition(input) {
  const r = dateRange();
  const from = input.date_from || r.year_start;
  const to = input.date_to || r.today;

  // Real customers only (not leads), acquired by CONVERSION date (member_since,
  // an ET DATE) — consistent with the dashboard new-customer source of truth.
  const bySource = await db('customers')
    .modify(whereLiveCustomer)
    .whereRaw(`${CONVERSION_DATE_SQL} >= ?`, [from]).whereRaw(`${CONVERSION_DATE_SQL} <= ?`, [to])
    .select('lead_source', db.raw('COUNT(*) as count'), db.raw('SUM(monthly_rate) as total_mrr'))
    .groupBy('lead_source').orderByRaw('COUNT(*) DESC');

  const byMonth = await db('customers')
    .modify(whereLiveCustomer)
    .whereRaw(`${CONVERSION_DATE_SQL} >= ?`, [from]).whereRaw(`${CONVERSION_DATE_SQL} <= ?`, [to])
    .select(db.raw(`TO_CHAR(${CONVERSION_DATE_SQL}, 'YYYY-MM') as month`), db.raw('COUNT(*) as count'))
    .groupByRaw(`TO_CHAR(${CONVERSION_DATE_SQL}, 'YYYY-MM')`).orderByRaw(`TO_CHAR(${CONVERSION_DATE_SQL}, 'YYYY-MM')`);

  return {
    period: { from, to },
    total_acquired: bySource.reduce((s, r) => s + parseInt(r.count), 0),
    by_source: bySource.map(r => ({
      source: r.lead_source || 'Unknown',
      count: parseInt(r.count),
      mrr_added: parseFloat(r.total_mrr || 0),
    })),
    by_month: byMonth.map(r => ({ month: r.month, count: parseInt(r.count) })),
  };
}


// Six ST-style buckets so the oldest, least-collectible debt (91-120, 121+) is
// visible/chasable on its own instead of lumped into one "90+".
const AGING_BUCKETS = [
  [0, 'current'], [30, 'days_30'], [60, 'days_60'], [90, 'days_90'], [120, 'days_120'], [Infinity, 'days_120_plus'],
];

// The one receivables read: the dashboard's AR tile, aging card and 60-day
// alert, Billing Recovery, and the Intelligence Bar all take their numbers here.
async function getOutstandingBalances(input) {
  const minAmount = input.min_amount || 0;

  // Source-of-truth filter: an invoice is unpaid if `paid_at IS NULL` and it
  // is not an unsent draft, archived, or in a closed/in-flight status (the
  // Invoices page's own list). Never a status whitelist: a new unpaid state
  // would silently disappear from AR.
  // Report amount DUE (total − applied account credit), not gross total: a
  // partially credit-applied invoice owes the reduced amount, so it must filter,
  // age, sort, and surface on the cash the customer actually still owes.
  const invoices = await excludeInternalCustomers(
    db({ i: 'invoices' })
      .leftJoin({ c: 'customers' }, 'i.customer_id', 'c.id')
      .whereNull('i.paid_at')
      .whereNull('i.archived_at')
      .whereNotIn('i.status', ['draft', ...INVOICE_UNCOLLECTIBLE_STATUSES])
      .whereRaw('GREATEST(i.total - COALESCE(i.credit_applied, 0) - COALESCE(i.amount_paid, 0), 0) > ?', [minAmount])
  )
    .select(
      'i.id', 'i.invoice_number', 'i.total', 'i.status', 'i.created_at', 'i.due_date',
      db.raw('GREATEST(i.total - COALESCE(i.credit_applied, 0) - COALESCE(i.amount_paid, 0), 0) as amount_due'),
      'c.id as customer_id', 'c.first_name', 'c.last_name',
      'c.waveguard_tier', 'c.phone',
    )
    .orderByRaw('GREATEST(i.total - COALESCE(i.credit_applied, 0) - COALESCE(i.amount_paid, 0), 0) desc');

  const now = new Date();
  const aging = Object.fromEntries(AGING_BUCKETS.map(([, key]) => [key, 0]));
  // Overdue is derived from whole ET days past the due date, NOT the
  // `status='overdue'` string, which only flips when a cron flips it. due_date
  // is a Postgres DATE (a 'YYYY-MM-DD' string, or a JS Date at UTC midnight):
  // dateOnlyString takes that calendar day as-is, so a bill due today is current.
  const aged = invoices.map((row) => ({
    due: parseFloat(row.amount_due || 0),
    daysPastDue: row.due_date ? daysOverdueOn(now, dateOnlyString(row.due_date)) : 0,
  }));
  for (const { due, daysPastDue } of aged) {
    aging[AGING_BUCKETS.find(([max]) => daysPastDue <= max)[1]] += due;
  }
  const pastDue = (days) => aged.filter((row) => row.daysPastDue > days);
  const sumDue = (rows) => rows.reduce((sum, row) => sum + row.due, 0);
  const openDays = invoices.map((row) => (now - new Date(row.created_at)) / 86400000);
  // Back-compat alias = the old "90+" (now 61+ split into three).
  aging.days_90_plus = aging.days_90 + aging.days_120 + aging.days_120_plus;

  return {
    total_outstanding: sumDue(aged),
    total_overdue: sumDue(pastDue(0)),
    invoice_count: invoices.length,
    overdue_count: pastDue(0).length,
    over_60_count: pastDue(60).length,
    over_60_amount: sumDue(pastDue(60)),
    avg_days_open: openDays.length ? Math.round(openDays.reduce((sum, days) => sum + days, 0) / openDays.length) : null,
    aging,
    // The 15 largest, unless the caller shows the whole list (Billing Recovery).
    top_balances: (input.list_all ? invoices : invoices.slice(0, 15)).map((row, i) => ({
      invoice_id: row.id,
      invoice_number: row.invoice_number,
      customer_id: row.customer_id,
      customer: `${row.first_name} ${row.last_name}`,
      tier: row.waveguard_tier,
      phone: row.phone,
      amount: parseFloat(row.amount_due || 0),
      status: row.status,
      created: row.created_at,
      due_date: row.due_date,
      days_past_due: aged[i].daysPastDue,
    })),
    excluded_internal_customers: INTERNAL_TEST_CUSTOMERS,
  };
}


async function getTodayBriefing() {
  const today = etDateString();
  const r = dateRange();

  const [schedule, unread, pendingEst, overdueCustomers, atRisk, recentActivity] = await Promise.all([
    // Today's schedule
    db('scheduled_services').where({ scheduled_date: today }).whereNotIn('status', ['cancelled'])
      .leftJoin('customers', 'scheduled_services.customer_id', 'customers.id')
      .leftJoin('technicians', 'scheduled_services.technician_id', 'technicians.id')
      .select('scheduled_services.id', 'scheduled_services.service_type', 'scheduled_services.status',
        'customers.first_name', 'customers.last_name', 'customers.city',
        'technicians.name as tech_name')
      .orderByRaw('COALESCE(route_order, 999)'),

    // Unread SMS — recruiting rows stay out of the Intelligence Bar (PR #4623 r31)
    db('sms_log').where({ direction: 'inbound' }).where(function () {
      this.where({ is_read: false }).orWhereNull('is_read');
    }).modify((qb) => require('../../utils/recruiting-thread-scope').excludeRecruitingSmsLog(qb)).count('* as c').first(),

    // Pending estimates
    // archived_at: the conversion-guard sweep archives converted customers'
    // estimates WITHOUT changing status, so status alone over-counts.
    db('estimates').whereIn('status', ['sent', 'viewed']).whereNull('archived_at').count('* as c').first(),

    // Overdue customers (no service in 90+ days for active pest customers).
    // Uses ET-anchored "today" so the 90-day boundary doesn't drift at
    // midnight UTC.
    db('customers').where({ active: true }).whereNull('deleted_at')
      .whereExists(function () {
        this.select('*').from('service_records').whereRaw('service_records.customer_id = customers.id').whereILike('service_type', '%pest%');
      })
      .whereRaw("(SELECT MAX(service_date) FROM service_records WHERE service_records.customer_id = customers.id) < ((NOW() AT TIME ZONE 'America/New_York')::date - INTERVAL '90 days')")
      .count('* as c').first(),

    // At-risk customers — same ET anchoring on the 7-day threshold.
    // Freshness comes from scored_at: current rows are updated in place by
    // the nightly scorers, so created_at stays at first-insert time and
    // would wrongly age rows out of this window. 'high' is included because
    // the v3 scorer writes low/moderate/high/critical onto the same row the
    // CI scorer stamps at_risk/critical.
    db('customer_health_scores')
      .whereIn('churn_risk', ['at_risk', 'critical', 'high'])
      .whereRaw("COALESCE(scored_at, created_at) >= ((NOW() AT TIME ZONE 'America/New_York')::date - INTERVAL '7 days')")
      .count('* as c').first(),

    // Last 5 activity items
    db('activity_log').orderBy('created_at', 'desc').limit(5),
  ]);

  const byTech = {};
  const unassigned = [];
  schedule.forEach(s => {
    if (!s.tech_name) { unassigned.push(s); return; }
    if (!byTech[s.tech_name]) byTech[s.tech_name] = { total: 0, completed: 0, cities: new Set() };
    byTech[s.tech_name].total++;
    if (s.status === 'completed') byTech[s.tech_name].completed++;
    if (s.city) byTech[s.tech_name].cities.add(s.city);
  });

  return {
    date: today,
    schedule: {
      total: schedule.length,
      completed: schedule.filter(s => s.status === 'completed').length,
      unassigned: unassigned.length,
      by_tech: Object.entries(byTech).map(([name, data]) => ({
        name, total: data.total, completed: data.completed, cities: [...data.cities],
      })),
    },
    unread_messages: parseInt(unread?.c || 0),
    pending_estimates: parseInt(pendingEst?.c || 0),
    overdue_pest_customers: parseInt(overdueCustomers?.c || 0),
    at_risk_customers: parseInt(atRisk?.c || 0),
    recent_activity: recentActivity.map(a => ({ action: a.action, description: a.description, time: a.created_at })),
  };
}

// Third-party PAYER AR aging — the Bill-To/statement receivable layer (separate
// from per-customer self-pay invoices). Delegates to the shared payer-ar service
// so the IB tile and the admin /ar-aging endpoint report identical numbers.
async function getPayerArAging() {
  const { computePayerArAging } = require('../payer-ar');
  const ar = await computePayerArAging();
  return {
    as_of: ar.as_of,
    outstanding_total: ar.outstanding_total,
    past_due_total: ar.past_due_total,
    statement_count: ar.statement_count,
    oldest_days_past_due: ar.oldest_days_past_due,
    aging_buckets: ar.buckets,
    by_terms: ar.by_terms,
    top_past_due_payers: ar.payers.slice(0, 10),
  };
}


module.exports = { DASHBOARD_TOOLS, executeDashboardTool, INTERNAL_TEST_CUSTOMERS };
