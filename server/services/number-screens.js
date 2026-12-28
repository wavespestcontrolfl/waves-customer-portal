'use strict';

/**
 * The same number on every screen that shows it, and no jump that cannot be real (owner 2026-12-26). Part of number-checks.js.
 * Each reader is the screen's own code, never a copy of its query, so a screen that starts to count differently is seen the next
 * morning. A Waves AI chart is written for each question, so its reader is the query the chart builder is told to write.
 * This finds screens that disagree. A number that is wrong the same way everywhere is number-checks.js' work.
 */
const { etDateString, etMonthStart } = require('../utils/datetime-et');
const { chartWindow } = require('./chart-window');
const { runReadOnlyAnalyticsQuery } = require('./analytics-sql-sandbox');
const { executeDashboardTool } = require('./intelligence-bar/dashboard-tools');
const { diffDateOnlyDays } = require('../utils/date-only');

// Screens leave out test customers, or a payment still on its way, in slightly different ways: that is not a wrong number.
const NEAR = 0.02;
const NEAR_COUNT = 2;
const NEAR_USD = 50;
// A month is judged only when it had enough in it: 2 reviews and then 7 is not a wrong number.
const ENOUGH = 20;
const ENOUGH_USD = 1000;

const MAIN_SITE = 'wavespestcontrol.com';

const count = (n) => Number(n).toLocaleString('en-US');
const usd = (n) => `$${Math.round(n).toLocaleString('en-US')}`;
const monthName = (day) => new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', timeZone: 'UTC' });
const sum = (rows, value) => rows.reduce((all, row) => all + Number(value(row)), 0);

/** What a screen's address answers, from its last handler: the ones before it only check who asks and keep a copy. */
function screen(router, path, query = {}) {
  const { route } = router.stack.find((layer) => layer.route?.path === path && layer.route.methods.get);
  return new Promise((resolve, reject) => {
    const res = { code: 200, status(code) { this.code = code; return this; }, json(body) { return this.code < 400 ? resolve(body) : reject(new Error('screen refused')); } };
    route.stack.at(-1).handle({ query }, res, reject);
  });
}
const dashboard = (path, query) => screen(require('../routes/admin-dashboard'), path, query);
async function wavesAi(tool, input = {}, execute = executeDashboardTool) {
  const answer = await execute(tool, input);
  if (answer.error) throw new Error('Waves AI did not answer');
  return answer;
}
const aiChart = async (sql) => Number((await runReadOnlyAnalyticsQuery(sql)).rows[0].n);

// Last month and this one so far: `from` is the first of last month. The charts of a page end in the same two months.
const lastMonth = (now) => ({ from: etMonthStart(now, -1), to: etDateString(now) });
const twoMonths = (buckets, value) => sum(buckets.slice(-2), value);
// The two latest finished months, the older first.
const finished = (now) => [etMonthStart(now, -2), etMonthStart(now, -1)];
const finishedMonths = (now, rows, monthOf, value) => finished(now).map((month) => Number(value(rows.find((row) => monthOf(row).slice(0, 7) === month.slice(0, 7)) || {}) || 0));

async function activeCustomers() {
  const [tile, answer] = [await dashboard('/'), await wavesAi('get_kpi_snapshot')];
  const list = await require('./intelligence-bar/tools').executeTool('query_customers', { filters: { current_customer: true }, limit: 1 });
  return { screens: {
    Dashboard: tile.kpis.activeCustomers,
    'Waves AI': answer.active_customers,
    'Waves AI customer list': list.total_matching,
    'Waves AI charts': await aiChart('SELECT COUNT(*) AS n FROM ai_customers WHERE is_live_customer = true'),
  } };
}

// Plans are a count that moves slowly, so last month is held against this one, and half as many again is already too much.
async function plans(field) {
  const [{ recurringPlans }, chart] = [await dashboard('/'), await dashboard('/recurring-plans-bridge')];
  const [before, latest] = chart.months.slice(-2);
  return {
    screens: { 'Dashboard total': recurringPlans[field], 'Dashboard chart': chart.summary[field] },
    months: [before.month, latest.month], values: [before[field], latest[field]], most: 1.5,
  };
}

async function collected(now) {
  const { from, to } = lastMonth(now);
  const { months } = await dashboard('/revenue-by-month');
  const { period_a: last, period_b: current } = await wavesAi('compare_periods', { period_a: 'last_month', period_b: 'this_month', metrics: ['revenue'] });
  const banking = await require('./stripe-banking').getCashFlow(from, to);
  return {
    screens: {
      Dashboard: twoMonths(months, (row) => row.total),
      Banking: sum(banking.daily, (row) => row.revenue),
      'Waves AI': last.metrics.revenue + current.metrics.revenue,
      'Waves AI charts': await aiChart(`SELECT COALESCE(SUM(amount), 0) AS n FROM ai_payments WHERE status = 'paid' AND payment_date >= '${from}' AND payment_date <= '${to}'`),
    },
    values: finishedMonths(now, months, (row) => row.month, (row) => row.total),
  };
}

const leadsPage = async (start_date, end_date) => (await screen(require('../routes/admin-leads'), '/analytics/overview', { start_date, end_date })).total;

async function leads(now) {
  const bySource = await dashboard('/leads-by-source', { from: lastMonth(now).from });
  const { from, to } = bySource.period; // the Dashboard may start later, at the day its lead count began
  const [older, last] = finished(now);
  return {
    screens: {
      'Dashboard by source': bySource.total_leads,
      'Dashboard by channel': (await dashboard('/channel-mix', { from })).total_leads,
      Leads: await leadsPage(from, to),
      'Waves AI charts': await aiChart(`SELECT COUNT(*) AS n FROM ai_leads WHERE status NOT IN ('cancelled', 'spam', 'duplicate', 'handled') AND first_contact_at >= '${from}'`),
    },
    values: [await leadsPage(older, chartWindow('6m', now).buckets.at(-3).end), await leadsPage(last, chartWindow('6m', now).buckets.at(-2).end)],
  };
}

async function quotesWon(now) {
  const { buckets } = await require('./quote-charts').quoteCharts('6m', now);
  return {
    screens: { Dashboard: (await dashboard('/sales-capture', { from: lastMonth(now).from })).wonCount, Quotes: twoMonths(buckets, (row) => row.won.count) },
    values: finishedMonths(now, buckets, (row) => row.start, (row) => row.won.count),
  };
}

async function visitsDone(now) {
  const { from, to } = lastMonth(now);
  const months = chartWindow('6m', now).buckets.slice(-3, -1);
  const inMonth = async ({ start, end }) => (await wavesAi('get_service_mix', { date_from: start, date_to: end })).total_services;
  return {
    screens: {
      Dashboard: (await dashboard('/service-mix', { from })).total_services,
      'Waves AI': sum((await wavesAi('get_revenue_breakdown', { group_by: 'service_type', date_from: from, date_to: to })).rows, (row) => row.count),
      'Waves AI charts': await aiChart(`SELECT COUNT(*) AS n FROM ai_service_records WHERE service_date >= '${from}' AND service_date <= '${to}'`),
    },
    values: [await inMonth(months[0]), await inMonth(months[1])],
  };
}

async function googleReviews(now) {
  const { trend } = await dashboard('/review-trend');
  const { buckets } = await require('./review-charts').reviewCharts('6m', now);
  return {
    screens: {
      Dashboard: twoMonths(trend, (row) => row.count),
      Reviews: twoMonths(buckets, (row) => row.reviews),
      'Waves AI charts': await aiChart(`SELECT COUNT(*) AS n FROM ai_reviews WHERE review_created_at >= '${lastMonth(now).from}'`),
    },
    values: finishedMonths(now, trend, (row) => row.month, (row) => row.count),
  };
}

async function owed() {
  const { executeTaxTool } = require('./intelligence-bar/tax-tools');
  return { screens: {
    Dashboard: (await dashboard('/aging')).total_outstanding,
    Invoices: (await require('./invoice').getStats()).totalOutstanding,
    'Waves AI': (await wavesAi('get_ar_aging', {}, executeTaxTool)).total_outstanding,
  } };
}

// Both months of ads, today included: the PPC charts end at yesterday, and today has no spend yet.
async function ads(now) {
  const { executeRevenueTool } = require('./intelligence-bar/revenue-tools');
  const days = diffDateOnlyDays(lastMonth(now).from, etDateString(now)) + 1;
  const steps = await screen(require('../routes/admin-ads'), '/funnel', { period: `${days}d` });
  const [last, current] = [await wavesAi('get_ad_attribution', { period: 'last_month' }, executeRevenueTool), await wavesAi('get_ad_attribution', { period: 'month' }, executeRevenueTool)];
  return { steps, ofWavesAi: (field) => last.all_ads[field] + current.all_ads[field] };
}

async function adSpend(now) {
  const { steps, ofWavesAi } = await ads(now);
  const { buckets } = await require('./ads/ppc-charts').ppcCharts('6m', now);
  const ofMonths = (months) => sum(buckets.filter(({ start }) => months.includes(start)), (row) => row.spend);
  const months = finished(now);
  return {
    screens: { 'PPC Dashboard': ofMonths([months[1], etMonthStart(now)]), 'PPC funnel': steps.totalSpend, 'Waves AI': ofWavesAi('ad_spend') },
    values: months.map((month) => ofMonths([month])),
  };
}

async function adLeads(now) {
  const { steps, ofWavesAi } = await ads(now);
  return { screens: { 'PPC funnel': steps.totalLeads, 'Waves AI': ofWavesAi('leads') } };
}

// The main site's full weeks, at most four, counted back from the last day Google sent.
async function searchClicks() {
  const weeks = (await require('./seo/weekly-clicks').weeklyClicks()).slice(-4);
  if (!weeks.length) throw Object.assign(new Error('no full week'), { code: 'a day of Google search clicks is missing' });
  const { executeSeoTool } = require('./intelligence-bar/seo-tools');
  const answer = await wavesAi('query_gsc_performance', { domain: MAIN_SITE, period_days: weeks.length * 7 }, executeSeoTool);
  return { screens: { SEO: sum(weeks, (week) => week.clicks), 'Waves AI': answer.total_clicks } };
}

/** `off` when two screens differ by more than the small change above, or the later month is `most` times the earlier or the reverse. */
function judge(name, { screens, months, values, most = 3 }, money) {
  const show = money ? usd : count;
  const shown = Object.values(screens);
  if (![...shown, ...(values || [])].every(Number.isFinite)) throw Object.assign(new Error('no number'), { code: 'a screen gave no number' });
  const [low, high] = [Math.min(...shown), Math.max(...shown)];
  const wrong = [];
  if (high - low > Math.max(money ? NEAR_USD : NEAR_COUNT, high * NEAR)) {
    wrong.push(`the screens differ (${Object.entries(screens).map(([where, value]) => `${where} ${show(value)}`).join(', ')})`);
  }
  if (values) {
    const [less, more] = [Math.min(...values), Math.max(...values)];
    if (more >= (money ? ENOUGH_USD : ENOUGH) && more > less * most) {
      wrong.push(`${show(values[0])} in ${monthName(months[0])}, then ${show(values[1])} in ${monthName(months[1])}, too big a change to trust`);
    }
  }
  return { off: wrong.length > 0, line: `${name}: ${wrong.length ? wrong.join('; ') : `the screens agree on ${show(shown[0])}`}.` };
}

const SCREENS = [
  ['number_screens_customers', 'Active customers', activeCustomers], ['number_screens_plans', 'Customers on a plan', () => plans('customers')],
  ['number_screens_recurring', 'Recurring revenue a month', () => plans('monthly'), true], ['number_screens_collected', 'Money collected since last month', collected, true],
  ['number_screens_leads', 'Leads since last month', leads], ['number_screens_won', 'Quotes won since last month', quotesWon],
  ['number_screens_visits', 'Visits done since last month', visitsDone], ['number_screens_reviews', 'Google reviews since last month', googleReviews],
  ['number_screens_owed', 'Money customers owe', owed, true], ['number_screens_ad_spend', 'Ad spend since last month', adSpend, true],
  ['number_screens_ad_leads', 'Leads from ads since last month', adLeads], ['number_screens_clicks', 'Google search clicks in the last 4 weeks', searchClicks],
];

/** In the shape of number-checks.js' CHECKS. The screens read the database themselves, so the connection is not used. */
const SCREEN_CHECKS = SCREENS.map(([key, name, read, money]) => [key, `${name} on every screen`,
  async (_conn, now) => judge(name, { months: finished(now), ...await read(now) }, money)]);

module.exports = { SCREEN_CHECKS, judge, screen };
