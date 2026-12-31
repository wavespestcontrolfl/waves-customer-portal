// admin-ui-standard: v1
// The scorecard on the dashboard's Today tab: the numbers a buyer of a pest control company reads first, built from
// feeds the dashboard already loads. Pure: no React, no fetches. Numbers and short labels only, no explanations
// (owner 2026-12-21: "make it clean").
// A number is { id, label, value, sub, series, format, state? }: `sub` is two or three words under the label; `series` is
// [{ label, value }] oldest first for the trend line, or null when no monthly history is stored.
import { fmtInt, fmtMoney, fmtMoneyCompact, fmtMonth } from "../../../components/dashboard/chartPrimitives";
import { FEW_OLD_PLANS } from "./key-numbers";
import { signed } from "./KpiTile";

const DASH = "—";
const pct = (n) => (n == null ? DASH : `${n}%`);
// A figure resting on fewer than 12 stored months says so under its label.
const window12 = (counted, full) => (counted != null && counted < 12 ? `${counted} of 12 months` : full);

export const MISSING_SUB = { loading: "Loading", unavailable: "Unavailable", none: "No data yet" };

// Why a number has no value, never shown as a zero: its request or its own metric failed, its feed has not arrived,
// or the feed arrived without it.
function missingState(feed, failed) {
  if (failed) return "unavailable";
  return feed == null ? "loading" : "none";
}

function missing(item, feed, failed) {
  const state = missingState(feed, failed);
  return { ...item, value: DASH, sub: MISSING_SUB[state], series: null, state };
}

function monthSeries(rows, pick) {
  const points = (rows || []).map((row) => ({ label: fmtMonth(row.month), value: pick(row) ?? null }));
  return points.filter((point) => point.value != null).length >= 2 ? points : null;
}

// The big number: what every recurring plan is worth a month, across all billing types.
function recurringRevenue({ recurringPlansBridge: bridge }, errors) {
  const item = { id: "recurring", label: "Recurring revenue a month", format: "money" };
  if (!bridge?.summary) return missing(item, bridge, errors.recurringPlansBridge);
  return {
    ...item,
    value: fmtMoney(bridge.summary.monthly),
    sub: `${fmtInt(bridge.summary.customers)} plan customers`,
    series: monthSeries(bridge.months, (m) => m.monthly),
  };
}

function netCustomers({ recurringPlansBridge: bridge }, errors) {
  const item = { id: "netCustomers", label: "Net new plan customers", format: "int" };
  const months = bridge?.months;
  const current = months?.[months.length - 1];
  if (!current) return missing(item, bridge, errors.recurringPlansBridge);
  const net = (m) => m.added.count - m.lost.count;
  return { ...item, value: signed(net(current), fmtInt), sub: "this month", series: monthSeries(months, net) };
}

// Of what plans were worth a month 12 months ago, the share still on a plan. One-time customers are left out.
function planRevenueKept({ recurringPlansBridge: bridge }, errors) {
  const item = { id: "retention", label: "Plan revenue kept", format: "pct" };
  if (bridge?.kept?.pct == null || bridge.kept.customers < FEW_OLD_PLANS) return missing(item, bridge, errors.recurringPlansBridge);
  return { ...item, value: pct(bridge.kept.pct), sub: "last 12 months", series: null };
}

// Every plan customer has one address, so a plan customer is a household.
function planHousehold({ recurringPlansBridge: bridge }, errors) {
  const item = { id: "planHousehold", label: "Plan revenue per household", format: "money" };
  const { customers, monthly } = bridge?.summary || {};
  if (!customers) return missing(item, bridge, errors.recurringPlansBridge);
  return { ...item, value: fmtMoney((monthly * 12) / customers), sub: "a year", series: null };
}

// Industry recurring share: NPMA 2025, 246 firms.
function recurringShare({ buyerView }, errors) {
  const item = { id: "recurringShare", label: "Recurring share", format: "pct" };
  if (buyerView?.recurring?.share == null) return missing(item, buyerView, errors.buyerView);
  return {
    ...item,
    value: pct(buyerView.recurring.share),
    sub: `${window12(buyerView.recurring.monthsCounted, "of revenue")} · industry 74%`,
    series: monthSeries(buyerView.series, (m) => m.recurringSharePct),
  };
}

function grossMargin({ buyerView }, errors) {
  const item = { id: "grossMargin", label: "Gross margin", format: "pct" };
  if (buyerView?.grossMargin?.bookPct == null) return missing(item, buyerView, errors.buyerView);
  return {
    ...item,
    value: pct(buyerView.grossMargin.bookPct),
    sub: window12(buyerView.grossMargin.bookMonthsCounted, "last 12 months"),
    series: monthSeries(buyerView.series, (m) => m.grossMarginPct),
  };
}

function ownerProfit({ buyerView }, errors) {
  const item = { id: "ownerProfit", label: "Profit after owner pay", format: "pct" };
  const profit = buyerView?.ownerProfit;
  if (profit?.marginPct == null) return missing(item, buyerView, errors.buyerView);
  // A counted month without the owner's office or field pay overstates this profit, so the label says so.
  const unpaid = profit.ownerPay?.missingMonths;
  return {
    ...item,
    value: pct(profit.marginPct),
    sub: unpaid > 0 ? `owner pay missing in ${unpaid} of ${profit.monthsCounted} months` : window12(profit.monthsCounted, "of revenue"),
    series: monthSeries(buyerView.series, (m) => m.ownerProfitPct),
  };
}

// Route fill for the next 28 days, by the server's planning count: scheduled stops against the route days of the
// technicians switched on in the portal, at the server's stops-per-day standard.
function routeFill({ opsMetrics }, errors) {
  const item = { id: "routeFill", label: "Stops booked", format: "int" };
  const fill = opsMetrics?.routeFill;
  if (fill?.fillRatio == null) return missing(item, opsMetrics, errors.opsMetrics || opsMetrics?.errors?.routeFill);
  return {
    ...item,
    value: `${fmtInt(fill.scheduledStops)} of ${fmtInt(fill.routeDaysAvailable * fill.stopsPerFullDay)}`,
    sub: `next 4 weeks, ${Math.round(fill.fillRatio * 100)}% full`,
    series: null,
  };
}

function routeDay({ opsMetrics }, errors) {
  const item = { id: "routeDay", label: "Revenue per route day", format: "money" };
  const year = opsMetrics?.revenuePerRouteDay?.last12Months;
  if (year?.revenuePerRouteDay == null) {
    return missing(item, opsMetrics, errors.opsMetrics || opsMetrics?.errors?.revenuePerRouteDay);
  }
  return { ...item, value: fmtMoney(year.revenuePerRouteDay), sub: "last 12 months", series: null };
}

// LTV (first-year profit) beside the cost to win a plan customer: both count plan customers from paid marketing over the last 90 days, so they compare.
export function lifetimeValuePair(capAlloc, error) {
  const headline = capAlloc?.headline;
  if (headline?.blendedLtv == null || headline.blendedCac == null) {
    return { id: "lifetimeValue", state: missingState(capAlloc, error) };
  }
  return { id: "lifetimeValue", state: "ready", ltv: fmtMoney(headline.blendedLtv), cac: fmtMoney(headline.blendedCac) };
}

export function buildOwnerScorecard(feeds, errors = {}) {
  const hero = recurringRevenue(feeds, errors);
  const pair = lifetimeValuePair(feeds.capAlloc, errors.capAlloc);
  const rows = [
    routeFill(feeds, errors),
    netCustomers(feeds, errors),
    planRevenueKept(feeds, errors),
    planHousehold(feeds, errors),
    recurringShare(feeds, errors),
    grossMargin(feeds, errors),
    ownerProfit(feeds, errors),
    routeDay(feeds, errors),
  ];
  // A whole feed or one metric inside it that failed offers the retry; a feed that is merely empty does not.
  const failed = [hero, pair, ...rows].some((item) => item.state === "unavailable");
  return { hero, pair, rows, failed };
}

const FORMATTERS = {
  money: (v) => fmtMoneyCompact(v),
  pct: (v) => `${v}%`,
  int: (v) => fmtInt(v),
};

export const scorecardFormat = (format) => FORMATTERS[format] || FORMATTERS.int;

// The big number's change over its chart: "up 34% since Jan ’26", or null when it cannot be worked out.
export function heroChange(item) {
  const points = (item.series || []).filter((point) => point.value != null);
  if (points.length < 2 || !(points[0].value > 0)) return null;
  const change = Math.round(((points[points.length - 1].value / points[0].value) - 1) * 100);
  if (change === 0) return { text: `level since ${points[0].label}`, tone: "neutral" };
  return { text: `${change > 0 ? "up" : "down"} ${Math.abs(change)}% since ${points[0].label}`, tone: change > 0 ? "good" : "bad" };
}
