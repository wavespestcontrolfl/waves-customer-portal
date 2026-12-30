'use strict';

/**
 * What each chart on the Dashboard's first screen shows, as short facts a model may quote (dashboard-reader.js).
 * Code does all the counting here: every sum, share, change and ranking is worked out below, never by the model.
 * A fact is { text, about?, dir?, rank? }: `about` is the month, service or channel it belongs to, `dir` which way a change went,
 * and `rank` marks the one with the most or the least. A chart carries its `basis`, the exact part of the feed it was read from,
 * so the page can tell when its numbers have moved since (client/src/pages/admin/dashboard/written-headlines.js).
 * Chart keys are the page's own: `<card id>.<slide name>` from money-cards.js and growth-cards.js.
 */
const { etDateString } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');
const { screen } = require('./number-screens');
const logger = require('./logger');

const FEEDS = {
  compare: ['admin-dashboard', '/compare', { period: 'this_month', against: 'last_month' }],
  revenueByMonth: ['admin-dashboard', '/revenue-by-month'],
  revenueByService: ['admin-dashboard', '/revenue-by-service'],
  recurringPlansBridge: ['admin-dashboard', '/recurring-plans-bridge', { months: '12' }],
  buyerView: ['admin-dashboard', '/buyer-view'],
  cashForecast: ['admin-dashboard', '/cash-runway'],
  capAlloc: ['admin-ads', '/capital-allocation', { period: 'quarter' }],
};

const money = (n) => `${Math.round(n) < 0 ? '−' : ''}$${Math.abs(Math.round(n)).toLocaleString('en-US')}`;
const share = (part, whole) => `${Math.round((part / whole) * 100)}%`;
const sum = (rows, pick) => rows.reduce((total, row) => total + (Number(pick(row)) || 0), 0);
const monthOf = (day) => new Date(`${dateOnlyString(day)}T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', timeZone: 'UTC' });
const dayOf = (day) => new Date(`${dateOnlyString(day)}T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' });

// Which way it went, by what the reader sees: a change that rounds to nothing is level.
function change(words, now, before, show = money) {
  const gap = Math.round((now - before) * 10) / 10;
  if (show(now) === show(before)) return { text: `${words}: level at ${show(now)}`, dir: 'level' };
  return { text: `${words}: ${gap > 0 ? 'up' : 'down'} ${show(Math.abs(gap))}, from ${show(before)} to ${show(now)}`, dir: gap > 0 ? 'up' : 'down' };
}

// One fact a row. The most and the least are marked only when one row stands alone there; a month still running is never the least.
function ranked(rows, { amount, about, text, running = () => false }) {
  const alone = (list, side) => {
    const sorted = [...list].sort((a, b) => side * (amount(a) - amount(b)));
    return sorted.length > 1 && amount(sorted[0]) !== amount(sorted[1]) ? sorted[0] : null;
  };
  const [top, low] = [alone(rows, -1), alone(rows.filter((row) => !running(row)), 1)];
  const rankOf = (row) => (row === top && 'most') || (row === low && 'least') || undefined;
  return rows.map((row) => ({ about: about(row), text: `${text(row)}${running(row) ? ' so far, the month is not over' : ''}`, rank: rankOf(row) }));
}

const isNow = (month) => dateOnlyString(month).slice(0, 7) === etDateString().slice(0, 7);
const byMonth = (rows, amount, text, words) => {
  const full = rows.filter((row) => !isNow(row.month));
  const facts = ranked(rows, { amount, about: (row) => monthOf(row.month), text: (row) => `${monthOf(row.month)}: ${text(row)}`, running: (row) => isNow(row.month) });
  if (full.length > 1) facts.push(change(`${words}, ${monthOf(full.at(-1).month)} against ${monthOf(full.at(-2).month)}`, amount(full.at(-1)), amount(full.at(-2))));
  return facts;
};

function revenueMonth({ period, against }) {
  const [now, before] = [period.totals.revenue, against.totals.revenue];
  return [
    { text: `Collected this month so far: ${money(now)}` },
    { text: `Collected in the same days last month: ${money(before)}` },
    change('This month against the same days last month', now, before),
    ...(before > 0 ? [{ text: `This month is ${share(now, before)} of the same days last month` }] : []),
  ];
}

const sinceFirst = (rows, amount) => rows.slice(Math.max(0, rows.findIndex((row) => amount(row) > 0)));

function revenueYear({ months }) {
  const rows = sinceFirst(months, (row) => row.total);
  return [{ text: `All months together: ${money(sum(rows, (row) => row.total))}` }, ...byMonth(rows, (row) => row.total, (row) => `${money(row.total)} collected`, 'Collected')];
}

const serviceName = (name) => (name === 'One-Time' ? 'One-time' : name);
function services(amounts) {
  const rows = Object.entries(amounts).filter(([, usd]) => usd > 0);
  const total = sum(rows, ([, usd]) => usd);
  return ranked(rows, { amount: ([, usd]) => usd, about: ([name]) => serviceName(name), text: ([name, usd]) => `${serviceName(name)}: ${money(usd)}, ${share(usd, total)} of the work` });
}
const doneIn = ({ services: amounts }) => sum(Object.values(amounts), Number);
function serviceYear({ months }) {
  const year = {};
  for (const month of months) for (const [name, usd] of Object.entries(month.services)) year[name] = (year[name] || 0) + usd;
  return services(year);
}

function planMonth({ months }) {
  const now = months.at(-1);
  return [
    { text: `Plans bring in ${money(now.monthly)} a month now` },
    change('Plan dollars a month since this month began', now.monthly, now.monthly - now.net),
    { text: `Added this month: ${now.added.count} plans, ${money(now.added.monthly)} a month` },
    { text: `Lost this month: ${now.lost.count} plans, ${money(now.lost.monthly)} a month` },
  ];
}

function planChanges({ months }) {
  const total = (side, field) => sum(months, (row) => row[side][field]);
  return [
    { text: `Added in ${months.length} months: ${total('added', 'count')} plans, ${money(total('added', 'monthly'))} a month` },
    { text: `Lost in ${months.length} months: ${total('lost', 'count')} plans, ${money(total('lost', 'monthly'))} a month` },
    ...ranked(months, {
      amount: (row) => row.net, about: (row) => monthOf(row.month), running: (row) => isNow(row.month),
      text: (row) => `${monthOf(row.month)}: ${money(row.net)} a month net`,
    }),
  ];
}

function planTotal({ months }) {
  return [change(`Plan dollars a month since ${monthOf(months[0].month)}`, months.at(-1).monthly, months[0].monthly),
    ...byMonth(months, (row) => row.monthly, (row) => `${money(row.monthly)} a month in plans`, 'Plan dollars a month')];
}

const FEW = 5; // the page leaves out a channel, or a year, with fewer plan customers: its average means nothing

function planKept({ kept }) {
  if (kept?.pct == null) return [];
  if (kept.customers < FEW) return [{ text: `Too early to say: plans that are a year old: ${kept.customers}` }];
  return [
    { text: `Plans a year ago: ${money(kept.monthly)} a month` },
    { text: `Still coming in: ${money(kept.keptMonthly)} a month, ${kept.pct}% of it` },
    { text: `Gone: ${money(kept.monthly - kept.keptMonthly)} a month` },
  ];
}
const plansOf = (row) => row.planCustomers || 0;
const channelFacts = (rows, amount, text) => ranked(rows, { amount, about: (row) => row.source, text: (row) => `${row.source}: ${text(row)}` });

const channelProfit = ({ channels }) => channelFacts(channels.filter((row) => plansOf(row) >= FEW), (row) => row.profitAfterCost, (row) => `${money(row.profitAfterCost)} first-year profit after cost`);
function channelValue({ channels, headline }) {
  const each = (row) => row.planLifetimeValue / plansOf(row);
  return [
    ...(headline.blendedLtv == null ? [] : [{ text: `A paid customer is worth ${money(headline.blendedLtv)} in first-year profit, a forecast${headline.blendedLtvCac == null ? '' : `, ${headline.blendedLtvCac}x the cost to win one`}` }]),
    ...(headline.backSoFar == null ? [] : [{ text: `Each marketing dollar brought back ${headline.backSoFar} dollars so far` }]),
    ...channelFacts(channels.filter((row) => plansOf(row) >= FEW && row.planLifetimeValue != null), each, (row) => `${money(each(row))} first-year profit a plan customer`),
  ];
}
function channelCost({ channels, headline }) {
  const spent = (row) => row.allInSpend ?? row.adSpend ?? 0;
  return [
    ...(headline.blendedCac == null ? [] : [{ text: `It costs ${money(headline.blendedCac)} to win a plan customer` }]),
    ...channels.filter((row) => spent(row) > 0 && plansOf(row) === 0).map((row) => ({ about: row.source, text: `${row.source}: ${money(spent(row))} spent, no plan customer won` })),
    ...channelFacts(channels.filter((row) => row.costPerPlanCustomer != null && plansOf(row) >= FEW), (row) => row.costPerPlanCustomer, (row) => `${row.partialCost ? 'at least ' : ''}${money(row.costPerPlanCustomer)} for each plan customer`),
  ];
}
function channelNew({ channels }) {
  const won = channels.filter((row) => plansOf(row) > 0);
  const total = sum(won, plansOf);
  return [{ text: `Plan customers won: ${total}` }, ...channelFacts(won, plansOf, (row) => `${plansOf(row)} of ${total} new plan customers, ${share(plansOf(row), total)}`)];
}

const closedMonths = ({ series }) => (series || []).filter((row) => row.ownerProfitPct != null);
function profitMonths(view) {
  const rows = closedMonths(view);
  const percent = (n) => `${n}%`;
  const facts = ranked(rows, { amount: (row) => row.ownerProfitPct, about: (row) => monthOf(row.month), text: (row) => `${monthOf(row.month)}: ${row.ownerProfitPct}% profit ${row.ownerPayCounted ? 'after' : 'before'} the owner's pay` });
  if (rows.length > 1) facts.push(change(`Profit, ${monthOf(rows.at(-1).month)} against ${monthOf(rows.at(-2).month)}`, rows.at(-1).ownerProfitPct, rows.at(-2).ownerProfitPct, percent));
  return facts;
}
const SPEND = [['fieldPay', 'Your field pay'], ['officePay', 'Your office pay'], ['jobs', 'Materials and crew'], ['office', 'Office costs'], ['other', 'Everything else']];
function profitCosts(view) {
  const row = closedMonths(view).at(-1);
  if (!row?.spend || !(row.revenue > 0)) return [];
  const costs = SPEND.filter(([key]) => row.spend[key] > 0);
  return [
    ...ranked(costs, { amount: ([key]) => row.spend[key], about: ([, name]) => name, text: ([key, name]) => `${name}: ${money((row.spend[key] / row.revenue) * 100)} of each $100` }),
    { about: 'profit', text: `Left as profit: ${money((row.spend.profit / row.revenue) * 100)} of each $100` },
  ];
}

function cashWeeks({ opening, lowest, week_ends: ends }) {
  if (opening?.bank_usd == null || !lowest?.booked || !ends?.length) return [];
  const [first, last] = [ends[0], ends.at(-1)];
  return [
    { text: `Lowest cash from booked work only: ${money(lowest.booked.usd)}, the week of ${dayOf(lowest.booked.week_start)}`, rank: 'least' },
    change(`Cash from booked work only, over the next ${ends.length} weeks`, last.booked, first.booked),
  ];
}

// key, what the chart shows, its feed, the parts of the feed it draws, and its facts.
const CHARTS = [
  ['revenue.Month', 'Money collected this month, beside the same days last month', 'compare', ['period.series', 'against.series'], revenueMonth],
  ['revenue.Year', 'Money collected each month', 'revenueByMonth', ['months'], revenueYear],
  ['services.Month', 'Completed work this month, by service', 'revenueByService', ['months'], ({ months }) => services(months.at(-1).services)],
  ['services.Trend', 'Completed work each month', 'revenueByService', ['months'], ({ months }) => byMonth(sinceFirst(months, doneIn), doneIn, (row) => `${money(doneIn(row))} of work done`, 'Work done')],
  ['services.Year', 'Completed work over the year, by service', 'revenueByService', ['months'], serviceYear],
  ['recurring.Month', 'Plan dollars a month: what was added and lost this month', 'recurringPlansBridge', ['months'], planMonth],
  ['recurring.Changes', 'Plan dollars added and lost each month', 'recurringPlansBridge', ['months'], planChanges],
  ['recurring.Total', 'Total plan dollars a month', 'recurringPlansBridge', ['months'], planTotal],
  ['recurring.Kept', "How much of last year's plan dollars still come in", 'recurringPlansBridge', ['kept'], planKept],
  ['customers.Profit', 'First-year profit by marketing channel, last 90 days', 'capAlloc', ['channels'], channelProfit],
  ['customers.LTV', 'First-year profit for each plan customer, by channel, last 90 days', 'capAlloc', ['channels', 'headline'], channelValue],
  ['customers.Cost', 'Marketing cost for each plan customer won, by channel, last 90 days', 'capAlloc', ['channels', 'headline'], channelCost],
  ['customers.New', 'New plan customers by channel, last 90 days', 'capAlloc', ['channels'], channelNew],
  ['profit.Month', 'Profit as a share of revenue, each closed month', 'buyerView', ['series'], profitMonths],
  ['profit.Costs', 'Where each $100 of the last closed month went', 'buyerView', ['series'], profitCosts],
  ['cash.Weeks', 'Cash at the end of each coming week, from booked work only', 'cashForecast', ['opening', 'lowest', 'week_ends'], cashWeeks],
];

const partOf = (feed, path) => path.split('.').reduce((value, key) => value?.[key], feed);
const basisOf = (feed, paths) => Object.fromEntries(paths.map((path) => [path, JSON.stringify(partOf(feed, path)) ?? null]));

// Read from the page's own addresses, so a chart and its facts can never come from two different queries. A feed that breaks leaves
// out its own charts only.
async function readFeeds(read = screen) {
  const feeds = {};
  await Promise.all(Object.entries(FEEDS).map(async ([key, [router, path, query]]) => {
    try { feeds[key] = await read(require(`../routes/${router}`), path, query); } catch (err) { logger.warn(`[dashboard-facts] ${key} not read (${err.code || err.name})`); }
  }));
  return feeds;
}

/** [{ key, shows, feed, basis, facts }] for every chart with at least two facts. */
function chartFacts(feeds) {
  return CHARTS.filter(([, , feed]) => feeds[feed]).map(([key, shows, feed, paths, build]) => {
    try { return { key, shows, feed, basis: basisOf(feeds[feed], paths), facts: build(feeds[feed]) }; } catch (err) {
      logger.warn(`[dashboard-facts] ${key} not counted (${err.name})`);
      return { key, facts: [] };
    }
  }).filter((chart) => chart.facts.length > 1);
}

module.exports = { chartFacts, readFeeds };
