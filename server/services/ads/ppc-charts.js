/**
 * The charts at the top of the PPC Dashboard tab, for one period of whole Eastern days. Read-only.
 * Spend, leads, booked and paid are the ad results' own figures (ad-results.js), so they agree with the morning audit.
 * Today is left out: Google sends a day's spend the morning after.
 */
const db = require('../../models/db');
const { etDateString, parseETDateTime } = require('../../utils/datetime-et');
const { dateOnlyString } = require('../../utils/date-only');
const { addStaffWorkDays } = require('../../utils/staff-time-work-date');
const { chartWindow } = require('../chart-window');
const { SERVICE_LINE_LABELS } = require('../estimate-service-lines');
const { adResults } = require('./ad-results');

const cents = (n) => Math.round((Number(n) || 0) * 100) / 100;
const add = (rows, of) => rows.reduce((all, row) => all + (Number(row[of]) || 0), 0);
const dollars = (n) => (n == null ? null : Number(n));

// The period's weeks or months, ended at yesterday. 30 and 90 days are the ones up to yesterday.
function wholeDays(period, now) {
  const yesterday = addStaffWorkDays(etDateString(now), -1);
  const asOf = ['30d', '90d'].includes(period) ? parseETDateTime(`${yesterday}T12:00`) : now;
  const { unit, unfinished, buckets } = chartWindow(period, asOf);
  return {
    unit, unfinished,
    buckets: buckets.filter(({ start }) => start <= yesterday).map(({ start, end }) => ({ start, end: end < yesterday ? end : yesterday })),
  };
}

/**
 * A campaign's daily budget on a past day, worked out from the changes logged for it (oldest first): the highest one in
 * force that day. null when it cannot be known: the amount before one change is not what the change before it left, so
 * someone changed it in Google Ads in between. With no change logged, it is today's budget.
 */
function budgetOn(changes, current) {
  const spans = [{ from: '', amount: dollars(changes.length ? changes[0].previous_budget : current) }];
  changes.forEach((change, i) => {
    const next = dollars(changes[i + 1] ? changes[i + 1].previous_budget : current);
    const amount = dollars(change.new_budget);
    spans.push({ from: etDateString(new Date(change.created_at)), amount: amount === next ? amount : null });
  });
  return (day) => {
    const amounts = spans.filter(({ from }, i) => from <= day && (!spans[i + 1] || spans[i + 1].from >= day)).map(({ amount }) => amount);
    return amounts.includes(null) ? null : Math.max(...amounts);
  };
}

// The days each campaign was shown, with that day's budget. A paused day has no budget to spend.
async function budgetDays(campaigns, start, end) {
  const [shown, log] = await Promise.all([
    db('ad_performance_daily').whereBetween('date', [start, end]).where((q) => q.where('cost', '>', 0).orWhere('impressions', '>', 0)).select('campaign_id', 'date'),
    // A change that never reached Google was not in force. Older changes do not say.
    db('ad_budget_log').whereRaw('google_ads_updated IS DISTINCT FROM false').orderBy('created_at').orderBy('id').select('campaign_id', 'previous_budget', 'new_budget', 'created_at'),
  ]);
  const budgets = new Map(campaigns.map((c) => [c.id, budgetOn(log.filter((l) => l.campaign_id === c.id), c.daily_budget_current)]));
  return shown.map((row) => ({ day: dateOnlyString(row.date), budget: budgets.get(row.campaign_id)(dateOnlyString(row.date)) }));
}

function spendByBucket(buckets, rows, budgets) {
  return buckets.map((bucket) => {
    const inside = (day) => day >= bucket.start && day <= bucket.end;
    const days = budgets.filter(({ day }) => inside(day));
    return {
      ...bucket, spend: cents(add(rows.filter(({ date }) => inside(date)), 'spend')),
      budget: days.some(({ budget }) => budget == null) ? null : cents(add(days, 'budget')),
    };
  });
}

// Spend and leads by campaign. Local Services is one campaign, so all of its leads are that campaign's. Any other lead
// with no campaign keeps its own line: the lead is real, but which campaign paid for it is not known.
function byCampaign(rows, campaigns) {
  const local = campaigns.filter((c) => c.platform === 'google_lsa');
  const keyOf = ({ campaign_id: id, platform }) => id || (platform === 'google_lsa' && local.length === 1 ? local[0].id : platform);
  const groups = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return [...groups].map(([key, list]) => {
    const campaign = campaigns.find((c) => c.id === key);
    return {
      key, name: campaign?.campaign_name || null, platform: campaign?.platform || key, spend: cents(add(list, 'spend')), leads: add(list, 'leads'),
      // Google mixes Performance Max calls into these leads, so its cost per lead cannot be told apart.
      costKnown: Boolean(campaign) && campaign.metadata?.performance_max_present !== true,
    };
  }).filter(({ spend, leads }) => spend > 0 || leads > 0);
}

const serviceName = (line) => SERVICE_LINE_LABELS[line] || (line ? line.charAt(0).toUpperCase() + line.slice(1).replace(/_/g, ' ') : 'Not known');

async function ppcCharts(period, now = new Date()) {
  const { unit, unfinished, buckets } = wholeDays(period, now);
  const feed = { period, unit, unfinished };
  if (!buckets.length) return { ...feed, buckets, campaigns: [], steps: { leads: 0, booked: 0, paid: 0 }, services: [] };
  const [since, until] = [buckets[0].start, buckets.at(-1).end];
  const [{ rows, totals, services }, campaigns] = await Promise.all([
    adResults({ since, until }), db('ad_campaigns').select('id', 'campaign_name', 'platform', 'daily_budget_current', 'metadata'),
  ]);
  return {
    ...feed, buckets: spendByBucket(buckets, rows, await budgetDays(campaigns, since, until)),
    campaigns: byCampaign(rows, campaigns),
    steps: { leads: totals.leads, booked: totals.booked, paid: totals.paid_customers },
    services: services.map(({ line, leads }) => ({ name: serviceName(line), leads })).sort((a, b) => b.leads - a.leads),
  };
}

module.exports = { ppcCharts, budgetOn };
