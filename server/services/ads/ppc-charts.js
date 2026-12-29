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
const { rebuildWindow } = require('./google-lsa');
const { campaignCharts } = require('./ppc-campaign-charts');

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

// The changes that were in force and the budget now, with null for an amount the log cannot vouch for.
// - A change of mode logs the budget Google was running. A change that keeps the mode can be an edit of the base budget,
//   which logs the base it replaced: not what Google ran before it, nor after it while throttled or frozen.
// - A change Google refused was never in force, yet it can be saved as today's budget, or logged by the next change as
//   the budget it replaced.
function changesInForce(log, current) {
  let refused = [];
  const known = (amount) => (refused.includes(dollars(amount)) ? null : dollars(amount));
  const changes = [];
  for (const l of log) {
    const before = dollars(l.previous_budget);
    const after = dollars(l.new_budget);
    if (l.google_ads_updated === false) {
      if (before !== after) refused.push(after);
      continue;
    }
    const sameMode = l.new_mode === l.previous_mode;
    changes.push({ from: etDateString(new Date(l.created_at)), before: sameMode ? null : known(before), after: sameMode && l.new_mode !== 'base' ? null : after });
    refused = [];
  }
  return { changes, now: known(current) };
}

/**
 * A campaign's daily budget on a past day, worked out from the changes logged for it (oldest first): the highest one in
 * force that day. null when it cannot be known: the amount before one change is not what the change before it left, so
 * someone changed it in Google Ads in between. With no change logged, it is today's budget.
 */
function budgetOn(log, current) {
  const { changes, now } = changesInForce(log, current);
  const spans = [{ from: '', amount: changes.length ? changes[0].before : now }];
  changes.forEach(({ from, after }, i) => {
    const next = changes[i + 1] ? changes[i + 1].before : now;
    spans.push({ from, amount: after === next ? after : null });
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
    db('ad_budget_log').orderBy('created_at').orderBy('id').select('campaign_id', 'previous_mode', 'new_mode', 'previous_budget', 'new_budget', 'google_ads_updated', 'created_at'),
  ]);
  const budgets = new Map(campaigns.map((c) => [c.id, budgetOn(log.filter((l) => l.campaign_id === c.id), c.daily_budget_current)]));
  return shown.map((row) => ({ campaign: row.campaign_id, day: dateOnlyString(row.date), budget: budgets.get(row.campaign_id)(dateOnlyString(row.date)) }));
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
function groupRows(rows, campaigns) {
  const local = campaigns.filter((c) => c.platform === 'google_lsa');
  const keyOf = ({ campaign_id: id, platform }) => id || (platform === 'google_lsa' && local.length === 1 ? local[0].id : platform);
  const groups = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return groups;
}

// Google mixes Performance Max calls into the Local Services leads, so their cost per lead cannot be told apart. The
// sync marks that for the days it reads again each night only: `localKnown` is whether the period is inside them.
const costKnown = (campaign, localKnown) => campaign.platform !== 'google_lsa' || (localKnown && campaign.metadata?.performance_max_present !== true);

function byCampaign(groups, campaigns, localKnown) {
  return [...groups].map(([key, list]) => {
    const campaign = campaigns.find((c) => c.id === key);
    return {
      key, name: campaign?.campaign_name || null, platform: campaign?.platform || key, spend: cents(add(list, 'spend')), leads: add(list, 'leads'),
      costKnown: Boolean(campaign) && costKnown(campaign, localKnown),
    };
  }).filter(({ spend, leads }) => spend > 0 || leads > 0);
}

const serviceName = (line) => SERVICE_LINE_LABELS[line] || (line ? line.charAt(0).toUpperCase() + line.slice(1).replace(/_/g, ' ') : 'Not known');

async function ppcCharts(period, now = new Date()) {
  const { unit, unfinished, buckets } = wholeDays(period, now);
  const feed = { period, unit, unfinished };
  if (!buckets.length) return { ...feed, buckets, campaigns: [], steps: { leads: 0, booked: 0, paid: 0 }, services: [], each: {} };
  const [since, until] = [buckets[0].start, buckets.at(-1).end];
  const [{ rows, totals, services, leads_booked: booked }, campaigns] = await Promise.all([
    adResults({ since, until, listMax: Infinity }), db('ad_campaigns').select('id', 'campaign_name', 'platform', 'campaign_type', 'daily_budget_current', 'metadata'),
  ]);
  const budgets = await budgetDays(campaigns, since, until);
  const groups = groupRows(rows, campaigns);
  const localKnown = since >= rebuildWindow(now).since;
  const rowsOf = (id) => groups.get(id) || [];
  const bucketsOf = (id) => spendByBucket(buckets, rowsOf(id), budgets.filter(({ campaign }) => campaign === id));
  return {
    ...feed, buckets: spendByBucket(buckets, rows, budgets),
    each: await campaignCharts({ campaigns, since, until, now, rowsOf, bucketsOf, knownFor: (campaign) => costKnown(campaign, localKnown) }),
    campaigns: byCampaign(groups, campaigns, localKnown),
    steps: { leads: totals.leads, booked, paid: totals.paid_customers },
    services: services.map(({ line, leads }) => ({ name: serviceName(line), leads })).sort((a, b) => b.leads - a.leads),
  };
}

module.exports = { ppcCharts, budgetOn };
