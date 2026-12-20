// The eight scorecard tiles, built from feeds the dashboard already loads. Pure: no React, no fetches.
// Each tile: { id, label, value, sub, meaning, detail?, series?, format }. `sub` is two or three words for the tile; `detail`
// is the fuller sentence shown in the panel once the tile is tapped. `series` is [{ label, value }] oldest first
// for the trend chart, or null when no monthly history is stored for that number. A feed that has not arrived shows a
// dash and says why, never a zero.
import { fmtInt, fmtMoney, fmtMoneyCompact, fmtMonth } from "../../../components/dashboard/chartPrimitives";
import { signed } from "./KpiTile";

const DASH = "—";
const pct = (n) => (n == null ? DASH : `${n}%`);
// A figure resting on fewer than 12 stored months says so on the tile itself.
const window12 = (counted, full) => (counted != null && counted < 12 ? `${counted} of 12 months` : full);
const sentences = (...parts) => parts.filter(Boolean).join(" ") || null;

function missing(tile, error) {
  return { ...tile, value: DASH, sub: error ? "Unavailable right now" : "Loading", series: null };
}

function monthSeries(rows, pick) {
  const points = (rows || []).map((row) => ({ label: fmtMonth(row.month), value: pick(row) ?? null }));
  return points.filter((point) => point.value != null).length >= 2 ? points : null;
}

function revenueDetail(buyerView) {
  const revenue = buyerView?.revenue;
  if (!revenue?.monthsCounted) return null;
  const growth = revenue.growthPct == null
    ? ""
    : `, ${revenue.growthPct >= 0 ? "up" : "down"} ${Math.abs(revenue.growthPct)}% on the 12 months before`;
  return `All revenue, last ${revenue.monthsCounted} months: ${fmtMoneyCompact(revenue.value)}${growth}.`;
}

function recurringTile({ recurringPlansBridge: bridge, buyerView }, errors) {
  const tile = {
    id: "recurring",
    label: "Recurring revenue",
    format: "money",
    meaning: "What plan customers pay in an average month. A buyer pays the most for this, because it repeats.",
  };
  if (!bridge?.summary) return missing(tile, errors.recurringPlansBridge);
  return {
    ...tile,
    value: fmtMoney(bridge.summary.monthly),
    sub: "a month",
    detail: sentences(`${fmtInt(bridge.summary.customers)} plan customers.`, revenueDetail(buyerView)),
    series: monthSeries(bridge.months, (m) => m.monthly),
  };
}

function netCustomersTile({ recurringPlansBridge: bridge }, errors) {
  const tile = {
    id: "netCustomers",
    label: "Net new plan customers",
    format: "int",
    meaning: "Plan customers gained minus plan customers lost. Above zero means the customer base is growing.",
  };
  const months = bridge?.months;
  const current = months?.[months.length - 1];
  if (!current) return missing(tile, errors.recurringPlansBridge);
  const net = (m) => m.added.count - m.lost.count;
  return {
    ...tile,
    value: signed(net(current), fmtInt),
    sub: "this month",
    detail: `${fmtInt(current.added.count)} new and ${fmtInt(current.lost.count)} lost so far this month.`,
    series: monthSeries(months, net),
  };
}

function retentionTile({ kpis, buyerView }, errors, targets) {
  const tile = {
    id: "retention",
    label: "Customers kept",
    format: "pct",
    meaning: "Of the customers you had at the start of the period, the share still with you.",
  };
  if (kpis?.retention?.pct == null) return missing(tile, errors.kpis);
  const target = targets?.retention_pct?.target;
  const kept = buyerView?.planRevenueKept;
  return {
    ...tile,
    value: pct(kpis.retention.pct),
    sub: (kpis.periodLabel || "this period").toLowerCase(),
    detail: sentences(
      `${fmtInt(kpis.retention.lost)} lost.`,
      target != null && `Your target is ${target}%.`,
      kept?.pct != null && `Plan revenue kept from a year ago: ${kept.pct}% (price rises not counted).`,
    ),
    series: null,
  };
}

function recurringShareTile({ buyerView }, errors) {
  const tile = {
    id: "recurringShare",
    label: "Recurring share",
    format: "pct",
    meaning: "The part of visit revenue that comes from plan customers, not one-time jobs. Higher is more predictable.",
  };
  if (buyerView?.recurring?.share == null) return missing(tile, errors.buyerView);
  return {
    ...tile,
    value: pct(buyerView.recurring.share),
    sub: window12(buyerView.recurring.monthsCounted, "of revenue"),
    series: monthSeries(buyerView.series, (m) => m.recurringSharePct),
  };
}

function grossMarginTile({ buyerView }, errors) {
  const tile = {
    id: "grossMargin",
    label: "Gross margin",
    format: "pct",
    meaning: "What is left of each revenue dollar after chemicals, supplies and field wages, from the books.",
  };
  if (buyerView?.grossMargin?.bookPct == null) return missing(tile, errors.buyerView);
  return {
    ...tile,
    value: pct(buyerView.grossMargin.bookPct),
    sub: window12(buyerView.grossMargin.bookMonthsCounted, "last 12 months"),
    series: monthSeries(buyerView.series, (m) => m.grossMarginPct),
  };
}

function ownerProfitTile({ buyerView }, errors) {
  const tile = {
    id: "ownerProfit",
    label: "Profit after owner pay",
    format: "pct",
    meaning: "Company profit after paying you a wage for your own hours. SDE is the same profit before any owner pay, the figure a buyer prices the business on.",
  };
  const profit = buyerView?.ownerProfit;
  if (profit?.marginPct == null) return missing(tile, errors.buyerView);
  return {
    ...tile,
    value: pct(profit.marginPct),
    sub: window12(profit.monthsCounted, "of revenue"),
    detail: profit.sdeMonthsCounted ? `SDE over the last ${profit.sdeMonthsCounted} months: ${fmtMoneyCompact(profit.sde)}.` : null,
    series: monthSeries(buyerView.series, (m) => m.ownerProfitPct),
  };
}

function paybackValue(months) {
  if (months > 12) return "Over 12 mo";
  if (months < 1) return "Under 1 mo";
  return `${Math.round(months * 10) / 10} mo`;
}

function paybackTile({ capAlloc }, errors) {
  const tile = {
    id: "payback",
    label: "Marketing payback",
    format: "int",
    meaning: "How many months of profit from a new customer it takes to earn back what it cost to win them. Under 12 is healthy.",
  };
  if (!capAlloc) return missing(tile, errors.capAlloc);
  const headline = capAlloc.headline || {};
  if (headline.blendedPaybackMonths == null) {
    return { ...tile, value: DASH, sub: "last 90 days", detail: "No customers came from paid ads in the last 90 days.", series: null };
  }
  const rough = headline.blendedConfidence === "low" && "Only a few customers so far, so treat this as rough.";
  return {
    ...tile,
    value: paybackValue(Number(headline.blendedPaybackMonths)),
    sub: "last 90 days",
    detail: sentences(headline.blendedCac != null && `${fmtMoney(headline.blendedCac)} spent to win each customer.`, rough),
    series: null,
  };
}

function routeDayTile({ opsMetrics }, errors) {
  const tile = {
    id: "routeDay",
    label: "Revenue per route day",
    format: "money",
    meaning: "Revenue earned for each day a truck is on the road. Tighter routes push it up without adding staff.",
  };
  const year = opsMetrics?.revenuePerRouteDay?.last12Months;
  if (year?.revenuePerRouteDay == null) return missing(tile, errors.opsMetrics);
  const quarter = opsMetrics.revenuePerRouteDay.last90Days?.revenuePerRouteDay;
  return {
    ...tile,
    value: fmtMoney(year.revenuePerRouteDay),
    sub: "last 12 months",
    detail: quarter != null ? `${fmtMoney(quarter)} over the last 90 days.` : null,
    series: null,
  };
}

export function buildOwnerScorecard(feeds, errors = {}, targets = {}) {
  return [
    recurringTile(feeds, errors),
    netCustomersTile(feeds, errors),
    retentionTile(feeds, errors, targets),
    recurringShareTile(feeds, errors),
    grossMarginTile(feeds, errors),
    ownerProfitTile(feeds, errors),
    paybackTile(feeds, errors),
    routeDayTile(feeds, errors),
  ];
}

const FORMATTERS = {
  money: (v) => fmtMoneyCompact(v),
  pct: (v) => `${v}%`,
  int: (v) => fmtInt(v),
};

export const scorecardFormat = (format) => FORMATTERS[format] || FORMATTERS.int;

// "Up from 41% in Jan ’26" — the first and last stored points of a trend, in words.
export function trendSentence(tile) {
  const points = (tile.series || []).filter((point) => point.value != null);
  if (points.length < 2) return null;
  const first = points[0];
  const last = points[points.length - 1];
  const fmt = scorecardFormat(tile.format);
  if (last.value === first.value) return `Level with ${first.label} (${fmt(first.value)}).`;
  return `${last.value > first.value ? "Up" : "Down"} from ${fmt(first.value)} in ${first.label}.`;
}
