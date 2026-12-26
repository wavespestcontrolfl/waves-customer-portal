/**
 * Intelligence Bar — Revenue Tools
 * server/services/intelligence-bar/revenue-tools.js
 *
 * Focused tools for the Revenue page. Supplements the base query_revenue,
 * dashboard compare_periods, and procurement analyze_margins tools with
 * service-line P&L, ad attribution, and RPMH analysis.
 */

const db = require('../../models/db');
const { LIFETIME_REVENUE_SQL } = require('../customer-lifetime-revenue');
const { computeMrrBreakdown } = require('../mrr-breakdown');
const logger = require('../logger');
const { etDateString, etMonthStart, etMonthEnd, etQuarterStart, etYearStart, parseETDateTime, addETDays } = require('../../utils/datetime-et');

// Canonical classifier — shared with admin-revenue.js and the dashboard's
// margin-by-line card (services/service-line.js). This module's old local
// copy had drifted: it lacked the One-Time branch, so one-time services
// misfiled under Pest Control here while the revenue page filed them under
// One-Time.
const { classifyServiceLine } = require('../service-line');
const { adResults } = require('../ads/ad-results');
const { formatSourceName } = require('../source-names');
const { whereNotInternalTestCustomer } = require('../internal-test-customers');
const { executeDashboardTool } = require('./dashboard-tools');
const { comparedDays } = require('./compared-days');
const { dateOnlyString } = require('../../utils/date-only');

function getPeriodDates(period) {
  const now = new Date();
  const today = etDateString(now);
  switch (period) {
    case 'month': return { start: etMonthStart(now), end: today, label: 'This Month' };
    case 'last_month': return { start: etMonthStart(now, -1), end: etMonthEnd(now, -1), label: 'Last Month' };
    case 'quarter': return { start: etQuarterStart(now), end: today, label: 'This Quarter' };
    case 'ytd': return { start: etYearStart(now), end: today, label: 'YTD' };
    default:
      if (period && period.match(/^\d{4}-\d{2}$/)) {
        const [y, m] = period.split('-').map(Number);
        const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
        const start = `${y}-${String(m).padStart(2, '0')}-01`;
        const end = `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
        const label = parseETDateTime(`${y}-${String(m).padStart(2, '0')}-15T12:00`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'America/New_York' });
        return { start, end, label };
      }
      return { start: etMonthStart(now), end: today, label: 'This Month' };
  }
}

const REVENUE_TOOLS = [
  {
    name: 'get_revenue_overview',
    description: `Get the full revenue overview: gross revenue, gross margin, revenue per man-hour (RPMH), MRR, ARR, avg revenue per job, and comparison to the previous period.
Use for: "how's revenue this month?", "what's our gross margin?", "revenue per man-hour"`,
    input_schema: {
      type: 'object',
      properties: {
        period: { type: 'string', description: 'month, last_month, quarter, ytd, or YYYY-MM for a specific month' },
      },
    },
  },
  {
    name: 'get_service_line_pnl',
    description: `Get profit & loss by service line: revenue, cost, margin %, RPMH, service count, avg $/job for each service category (Pest Control, Lawn Care, Mosquito, Tree & Shrub, Termite, Rodent).
Use for: "which service line is most profitable?", "compare pest control vs lawn care margins", "RPMH by service type"`,
    input_schema: {
      type: 'object',
      properties: {
        period: { type: 'string' },
      },
    },
  },
  {
    name: 'get_ad_attribution',
    description: `Get ad results by platform (Google Ads, Google LSA, Facebook), as the PPC dashboard counts them: spend, clicks, leads, booked, paying customers, the money those customers paid in their first 90 days, ROAS, and cost per paying customer. Also the customers won in the period by lead source, ads or not. Google sends a day's spend the morning after.
Use for: "what's our ad ROAS?", "which marketing channel has the best ROI?", "how much are we spending on Google Ads?"`,
    input_schema: {
      type: 'object',
      properties: {
        period: { type: 'string' },
      },
    },
  },
  {
    name: 'get_tech_revenue_performance',
    description: `Revenue performance by technician: services completed, hours worked, revenue generated, RPMH (revenue per man-hour), and margin %.
Use for: "who's the most efficient tech?", "compare two techs' revenue", "tech RPMH rankings"`,
    input_schema: {
      type: 'object',
      properties: {
        period: { type: 'string' },
        tech_name: { type: 'string', description: 'Optional: filter to one tech' },
      },
    },
  },
  {
    name: 'compare_revenue_periods',
    description: `Side-by-side revenue comparison of two specific months or periods. Shows delta for every metric: revenue, margin, RPMH, services, avg job value. A period still running is compared with the same number of days of the other: \`comparison\` covers only the days in \`compared_days\`, while each period's own metrics are its full totals.
Use for: "compare March vs April revenue", "how does Q1 compare to Q2?", "this month vs same month last year"`,
    input_schema: {
      type: 'object',
      properties: {
        period_a: { type: 'string', description: 'First period (month, last_month, quarter, ytd, or YYYY-MM)' },
        period_b: { type: 'string', description: 'Second period' },
      },
      required: ['period_a', 'period_b'],
    },
  },
  {
    name: 'get_top_revenue_customers',
    description: `Rank customers by the revenue of their completed visits in a period (the price of the work, not money received). Shows visit revenue, visit count, tier, and lifetime revenue. A null revenue means no visit in the period had a price.
Use for: "who are our top 10 customers by revenue?", "highest value customers this quarter"`,
    input_schema: {
      type: 'object',
      properties: {
        period: { type: 'string' },
        limit: { type: 'number', description: 'How many to return (default 10)' },
      },
    },
  },
];


// ─── EXECUTION ──────────────────────────────────────────────────

async function executeRevenueTool(toolName, input) {
  try {
    switch (toolName) {
      case 'get_revenue_overview': return await getRevenueOverview(input.period);
      case 'get_service_line_pnl': return await getServiceLinePnl(input.period);
      case 'get_ad_attribution': return await getAdAttribution(input.period);
      case 'get_tech_revenue_performance': return await getTechRevenuePerformance(input);
      case 'compare_revenue_periods': return await compareRevenuePeriods(input.period_a, input.period_b);
      case 'get_top_revenue_customers': return await getTopRevenueCustomers(input);
      default: return { error: `Unknown revenue tool: ${toolName}` };
    }
  } catch (err) {
    logger.error(`[intelligence-bar:revenue] Tool ${toolName} failed:`, err);
    return { error: err.message };
  }
}


// ─── IMPLEMENTATIONS ────────────────────────────────────────────

async function fetchServiceRecords(start, end) {
  return db('service_records')
    .whereBetween('service_date', [start, end])
    .where('status', 'completed')
    .leftJoin('technicians', 'service_records.technician_id', 'technicians.id')
    .leftJoin('customers', 'service_records.customer_id', 'customers.id')
    .select('service_records.*', 'technicians.name as tech_name',
      'customers.waveguard_tier', 'customers.first_name', 'customers.last_name');
}

function computeTopline(services) {
  const totalRev = services.reduce((s, r) => s + parseFloat(r.revenue || 0), 0);
  const totalCost = services.reduce((s, r) => s + parseFloat(r.total_job_cost || 0), 0);
  const totalHours = services.reduce((s, r) => s + parseFloat(r.labor_hours || 0), 0);
  return {
    total_revenue: Math.round(totalRev),
    total_cost: Math.round(totalCost),
    gross_profit: Math.round(totalRev - totalCost),
    gross_margin_pct: totalRev > 0 ? Math.round((totalRev - totalCost) / totalRev * 100) : 0,
    rpmh: totalHours > 0 ? Math.round(totalRev / totalHours) : 0,
    total_services: services.length,
    total_hours: Math.round(totalHours * 10) / 10,
    avg_job_revenue: services.length > 0 ? Math.round(totalRev / services.length) : 0,
  };
}


async function getRevenueOverview(period = 'month') {
  const p = getPeriodDates(period);
  const services = await fetchServiceRecords(p.start, p.end);
  const topline = computeTopline(services);

  // Previous period for comparison (ET calendar days).
  const startAnchor = parseETDateTime(p.start + 'T12:00');
  const endAnchor = parseETDateTime(p.end + 'T12:00');
  const pDur = Math.round((endAnchor - startAnchor) / 86400000);
  const prevEnd = etDateString(addETDays(startAnchor, -1));
  const prevStart = etDateString(addETDays(startAnchor, -1 - pDur));
  const prevServices = await fetchServiceRecords(prevStart, prevEnd);
  const prevTopline = computeTopline(prevServices);

  // Headline MRR = the shared breakdown (monthly lane ∪ payment-pending
  // prepay, internal excluded) — one definition with the dashboard tile and
  // the snapshot (Codex #3669 r3).
  const mrr = await computeMrrBreakdown(db);
  const mrrVal = parseFloat(mrr?.total || 0);

  return {
    period: { ...p, period_key: period },
    topline: { ...topline, mrr: Math.round(mrrVal), arr: Math.round(mrrVal * 12) },
    vs_previous: {
      revenue_change: prevTopline.total_revenue > 0 ? Math.round((topline.total_revenue - prevTopline.total_revenue) / prevTopline.total_revenue * 100) : null,
      margin_change: prevTopline.gross_margin_pct > 0 ? topline.gross_margin_pct - prevTopline.gross_margin_pct : null,
      services_change: prevTopline.total_services > 0 ? Math.round((topline.total_services - prevTopline.total_services) / prevTopline.total_services * 100) : null,
      previous_revenue: prevTopline.total_revenue,
      previous_period: { start: prevStart, end: prevEnd },
    },
  };
}


async function getServiceLinePnl(period = 'month') {
  const p = getPeriodDates(period);
  const services = await fetchServiceRecords(p.start, p.end);

  const byLine = {};
  services.forEach(s => {
    const line = classifyServiceLine(s.service_type);
    if (!byLine[line]) byLine[line] = { revenue: 0, cost: 0, services: 0, hours: 0 };
    byLine[line].revenue += parseFloat(s.revenue || 0);
    byLine[line].cost += parseFloat(s.total_job_cost || 0);
    byLine[line].services++;
    byLine[line].hours += parseFloat(s.labor_hours || 0);
  });

  const lines = Object.entries(byLine).map(([name, data]) => ({
    service_line: name,
    revenue: Math.round(data.revenue),
    cost: Math.round(data.cost),
    profit: Math.round(data.revenue - data.cost),
    margin_pct: data.revenue > 0 ? Math.round((data.revenue - data.cost) / data.revenue * 100) : 0,
    rpmh: data.hours > 0 ? Math.round(data.revenue / data.hours) : 0,
    services: data.services,
    hours: Math.round(data.hours * 10) / 10,
    avg_job_revenue: data.services > 0 ? Math.round(data.revenue / data.services) : 0,
    below_margin_floor: data.revenue > 0 && ((data.revenue - data.cost) / data.revenue * 100) < 45,
    below_margin_target: data.revenue > 0 && ((data.revenue - data.cost) / data.revenue * 100) < 45,
  })).sort((a, b) => b.revenue - a.revenue);

  return { period: p, service_lines: lines, margin_floor: '45%', margin_target: '50-55%' };
}


async function getAdAttribution(period = 'month') {
  const p = getPeriodDates(period);
  const [{ rows, totals }, won] = await Promise.all([
    adResults({ since: p.start, until: p.end }),
    executeDashboardTool('get_customer_acquisition', { date_from: p.start, date_to: p.end }),
  ]);
  if (won.error) return won;

  const add = (list, key) => list.reduce((sum, row) => sum + row[key], 0);
  const money = (n) => Math.round(n * 100) / 100;
  const numbers = (list) => {
    const [spend, paid, customers] = [add(list, 'spend'), add(list, 'paid90'), add(list, 'paid_customers')];
    return {
      ad_spend: money(spend), clicks: add(list, 'clicks'), leads: add(list, 'leads'), booked: add(list, 'booked'),
      paying_customers: customers, plan_customers: add(list, 'plan_customers'), one_time_customers: add(list, 'one_time_customers'),
      paid_in_first_90_days: money(paid),
      roas: spend > 0 ? Math.round(paid / spend * 10) / 10 : null,
      cost_per_paying_customer: spend > 0 && customers > 0 ? money(spend / customers) : null,
    };
  };
  const platforms = [...new Set(rows.map((row) => row.platform))]
    .map((platform) => ({ platform: platform ? formatSourceName(platform) : 'Unknown', ...numbers(rows.filter((row) => row.platform === platform)) }))
    .sort((a, b) => b.ad_spend - a.ad_spend);

  return {
    period: p,
    ad_platforms: platforms,
    all_ads: numbers([totals]),
    customers_won: won.total_acquired,
    customers_won_by_source: won.by_source.map(({ source, count }) => ({ source, customers: count })),
  };
}


async function getTechRevenuePerformance(input) {
  const { period = 'month', tech_name } = input;
  const p = getPeriodDates(period);
  const services = await fetchServiceRecords(p.start, p.end);

  const byTech = {};
  services.forEach(s => {
    const tech = s.tech_name || 'Unassigned';
    if (tech_name && !tech.toLowerCase().includes(tech_name.toLowerCase())) return;
    if (!byTech[tech]) byTech[tech] = { revenue: 0, cost: 0, hours: 0, services: 0 };
    byTech[tech].revenue += parseFloat(s.revenue || 0);
    byTech[tech].cost += parseFloat(s.total_job_cost || 0);
    byTech[tech].hours += parseFloat(s.labor_hours || 0);
    byTech[tech].services++;
  });

  const techs = Object.entries(byTech).map(([name, data]) => ({
    tech: name,
    revenue: Math.round(data.revenue),
    cost: Math.round(data.cost),
    profit: Math.round(data.revenue - data.cost),
    margin_pct: data.revenue > 0 ? Math.round((data.revenue - data.cost) / data.revenue * 100) : 0,
    hours: Math.round(data.hours * 10) / 10,
    rpmh: data.hours > 0 ? Math.round(data.revenue / data.hours) : 0,
    services: data.services,
    avg_job: data.services > 0 ? Math.round(data.revenue / data.services) : 0,
  })).sort((a, b) => b.rpmh - a.rpmh);

  return { period: p, technicians: techs };
}


async function compareRevenuePeriods(periodA, periodB) {
  const a = getPeriodDates(periodA);
  const b = getPeriodDates(periodB);
  const [daysA, daysB] = comparedDays({ from: a.start, to: a.end }, { from: b.start, to: b.end }, etDateString());

  const [servicesA, servicesB] = await Promise.all([
    fetchServiceRecords(a.start, a.end),
    fetchServiceRecords(b.start, b.end),
  ]);
  const within = (services, { to }) => computeTopline(services.filter((s) => dateOnlyString(s.service_date) <= to));
  const topA = within(servicesA, daysA);
  const topB = within(servicesB, daysB);

  const comparison = Object.fromEntries(Object.keys(topA).map((key) => [key, {
    period_a: topA[key],
    period_b: topB[key],
    change: topA[key] - topB[key],
    pct: topB[key] > 0 ? Math.round((topA[key] - topB[key]) / topB[key] * 100) : null,
  }]));

  return {
    period_a: { ...a, metrics: computeTopline(servicesA) },
    period_b: { ...b, metrics: computeTopline(servicesB) },
    compared_days: { period_a: daysA, period_b: daysB },
    comparison,
  };
}


async function getTopRevenueCustomers(input) {
  const { period = 'month', limit: rawLimit } = input;
  const lim = Math.min(rawLimit || 10, 50);
  const p = getPeriodDates(period);

  const rows = await db('service_records')
    .whereBetween('service_date', [p.start, p.end])
    .where('status', 'completed')
    .modify(whereNotInternalTestCustomer, 'service_records.customer_id')
    .leftJoin('customers', 'service_records.customer_id', 'customers.id')
    .select(
      'customers.id', 'customers.first_name', 'customers.last_name',
      'customers.waveguard_tier', 'customers.monthly_rate',
      // Lifetime revenue, same computation as the customer list/detail
      // endpoints (customer-lifetime-revenue.js). Legal in the SELECT
      // because customers.id (the PK) is grouped.
      db.raw(`${LIFETIME_REVENUE_SQL} as lifetime_revenue_net`),
      db.raw('SUM(service_records.revenue) as period_revenue'),
      db.raw('COUNT(*) as services'),
      db.raw('AVG(service_records.revenue) as avg_per_visit'),
    )
    .groupBy('customers.id', 'customers.first_name', 'customers.last_name',
      'customers.waveguard_tier', 'customers.monthly_rate')
    .orderByRaw('SUM(service_records.revenue) DESC NULLS LAST')
    .limit(lim);

  return {
    period: p,
    customers: rows.map(r => ({
      id: r.id,
      name: `${r.first_name} ${r.last_name}`,
      tier: r.waveguard_tier,
      visit_revenue: r.period_revenue == null ? null : Math.round(parseFloat(r.period_revenue)),
      lifetime_revenue: Math.round(parseFloat(r.lifetime_revenue_net || 0)),
      monthly_rate: Math.round(parseFloat(r.monthly_rate || 0)),
      services: parseInt(r.services),
      avg_per_priced_visit: r.avg_per_visit == null ? null : Math.round(parseFloat(r.avg_per_visit)),
    })),
  };
}


module.exports = { REVENUE_TOOLS, executeRevenueTool, classifyServiceLine };
