// admin-ui-standard: v1
// The scorecard on the dashboard's Today tab: the numbers a buyer of a pest control company reads first, built from
// feeds the dashboard already loads. Pure: no React, no fetches.
// A number is { id, label, value, sub, meaning, detail?, series?, format }: `sub` is two or three words under the label;
// `meaning` and `detail` show once it is tapped. `series` is [{ label, value }] oldest first for the trend line, or null
// when no monthly history is stored. A feed that has not arrived shows a dash and says why, never a zero.
import { fmtInt, fmtMoney, fmtMoneyCompact, fmtMonth } from "../../../components/dashboard/chartPrimitives";
import { signed } from "./KpiTile";

const DASH = "—";
const pct = (n) => (n == null ? DASH : `${n}%`);
// A figure resting on fewer than 12 stored months says so under its label.
const window12 = (counted, full) => (counted != null && counted < 12 ? `${counted} of 12 months` : full);
const sentences = (...parts) => parts.filter(Boolean).join(" ") || null;

function missing(item, error) {
  return { ...item, value: DASH, sub: error ? "Unavailable right now" : "Loading", series: null };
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

// The big number: what every recurring plan is worth a month, across all billing types.
function recurringRevenue({ recurringPlansBridge: bridge, buyerView }, errors) {
  const item = {
    id: "recurring",
    label: "Recurring revenue a month",
    format: "money",
    meaning: "What all plan customers pay in an average month, across every billing type. A buyer pays the most for this, because it repeats. Past months are rebuilt from plan start and end dates at today's plan prices.",
  };
  if (!bridge?.summary) return missing(item, errors.recurringPlansBridge);
  return {
    ...item,
    value: fmtMoney(bridge.summary.monthly),
    sub: `${fmtInt(bridge.summary.customers)} plan customers`,
    detail: revenueDetail(buyerView),
    series: monthSeries(bridge.months, (m) => m.monthly),
  };
}

function netCustomers({ recurringPlansBridge: bridge }, errors) {
  const item = {
    id: "netCustomers",
    label: "Net new plan customers",
    format: "int",
    meaning: "Plan customers gained minus plan customers lost. Above zero means the customer base is growing.",
  };
  const months = bridge?.months;
  const current = months?.[months.length - 1];
  if (!current) return missing(item, errors.recurringPlansBridge);
  const net = (m) => m.added.count - m.lost.count;
  return {
    ...item,
    value: signed(net(current), fmtInt),
    sub: "this month",
    detail: `${fmtInt(current.added.count)} new and ${fmtInt(current.lost.count)} lost so far this month.`,
    series: monthSeries(months, net),
  };
}

function customersKept({ kpis, buyerView }, errors, targets) {
  const item = {
    id: "retention",
    label: "Customers kept",
    format: "pct",
    meaning: "Of the customers you had at the start of the period, the share still with you.",
  };
  if (kpis?.retention?.pct == null) return missing(item, errors.kpis);
  const target = targets?.retention_pct?.target;
  const kept = buyerView?.planRevenueKept;
  return {
    ...item,
    value: pct(kpis.retention.pct),
    sub: (kpis.periodLabel || "this period").toLowerCase(),
    detail: sentences(
      kpis.retention.lost != null && `${fmtInt(kpis.retention.lost)} lost.`,
      target != null && `Your target is ${target}%.`,
      kept?.pct != null && `Plan revenue kept from a year ago: ${kept.pct}% (price rises not counted).`,
    ),
    series: null,
  };
}

function recurringShare({ buyerView }, errors) {
  const item = {
    id: "recurringShare",
    label: "Recurring share",
    format: "pct",
    meaning: "The part of visit revenue that comes from plan customers, not one-time jobs. Higher is more predictable.",
  };
  if (buyerView?.recurring?.share == null) return missing(item, errors.buyerView);
  return {
    ...item,
    value: pct(buyerView.recurring.share),
    sub: window12(buyerView.recurring.monthsCounted, "of revenue"),
    series: monthSeries(buyerView.series, (m) => m.recurringSharePct),
  };
}

function grossMargin({ buyerView }, errors) {
  const item = {
    id: "grossMargin",
    label: "Gross margin",
    format: "pct",
    meaning: "What is left of each revenue dollar after chemicals, supplies and field wages, from the books.",
  };
  if (buyerView?.grossMargin?.bookPct == null) return missing(item, errors.buyerView);
  return {
    ...item,
    value: pct(buyerView.grossMargin.bookPct),
    sub: window12(buyerView.grossMargin.bookMonthsCounted, "last 12 months"),
    series: monthSeries(buyerView.series, (m) => m.grossMarginPct),
  };
}

function ownerProfit({ buyerView }, errors) {
  const item = {
    id: "ownerProfit",
    label: "Profit after owner pay",
    format: "pct",
    meaning: "Company profit after paying you a wage for your own hours. SDE is the same profit before any owner pay, the figure a buyer prices the business on.",
  };
  const profit = buyerView?.ownerProfit;
  if (profit?.marginPct == null) return missing(item, errors.buyerView);
  // The server counts the months that cost the owner's own time; a month without it would overstate this profit.
  const pay = profit.ownerPay;
  const payGap = pay?.months && (profit.monthsCounted < pay.months || pay.officeMonths < profit.monthsCounted)
    ? `Your own pay is costed in ${profit.monthsCounted} of ${pay.months} months, your office time in ${pay.officeMonths}.`
    : null;
  return {
    ...item,
    value: pct(profit.marginPct),
    sub: window12(profit.monthsCounted, "of revenue"),
    detail: sentences(payGap, profit.sdeMonthsCounted ? `SDE over the last ${profit.sdeMonthsCounted} months: ${fmtMoneyCompact(profit.sde)}.` : null),
    series: monthSeries(buyerView.series, (m) => m.ownerProfitPct),
  };
}

// Route fill for the next 28 days, by the server's planning count: scheduled stops against the route days of the
// technicians switched on in the portal, at the server's stops-per-day standard.
function routeFill({ opsMetrics }, errors) {
  const item = {
    id: "routeFill",
    label: "Stops booked",
    format: "int",
    meaning: "Visits on the schedule for the next 28 days, against what the technicians switched on in the portal can run. A technician's days count once their profile is switched on, training days included.",
  };
  const fill = opsMetrics?.routeFill;
  if (fill?.fillRatio == null) return missing(item, errors.opsMetrics);
  const capacity = fill.routeDaysAvailable * fill.stopsPerFullDay;
  const open = capacity - fill.scheduledStops;
  const crew = fill.activeTechnicians == null ? ""
    : ` for ${fmtInt(fill.activeTechnicians)} ${fill.activeTechnicians === 1 ? "technician" : "technicians"}`;
  return {
    ...item,
    value: `${fmtInt(fill.scheduledStops)} of ${fmtInt(capacity)}`,
    sub: `next 4 weeks, ${Math.round(fill.fillRatio * 100)}% full`,
    detail: open >= 0
      ? `${fmtInt(open)} open stops to fill, at ${fmtInt(fill.stopsPerFullDay)} stops a route day${crew}.`
      : `Booked ${fmtInt(-open)} stops past what the route days hold${crew}.`,
    series: null,
  };
}

function routeDay({ opsMetrics }, errors) {
  const item = {
    id: "routeDay",
    label: "Revenue per route day",
    format: "money",
    meaning: "Revenue earned for each day a truck is on the road. Tighter routes push it up without adding staff.",
  };
  const year = opsMetrics?.revenuePerRouteDay?.last12Months;
  if (year?.revenuePerRouteDay == null) return missing(item, errors.opsMetrics);
  const quarter = opsMetrics.revenuePerRouteDay.last90Days?.revenuePerRouteDay;
  return {
    ...item,
    value: fmtMoney(year.revenuePerRouteDay),
    sub: "last 12 months",
    detail: quarter != null ? `${fmtMoney(quarter)} over the last 90 days.` : null,
    series: null,
  };
}

function paybackWords(months) {
  if (months > 12) return "over 12 months";
  if (months < 1) return "under a month";
  return `${Math.round(months * 10) / 10} months`;
}

function ratioSentence(ratio) {
  if (!(ratio > 0)) return "Paid customers have not brought back any profit yet.";
  const times = ratio >= 3 ? Math.round(ratio) : Math.round(ratio * 10) / 10;
  if (ratio < 1) return `Each paid customer brings back only ${times} times what it cost to win them.`;
  return `Each paid customer brings back about ${times} times what it cost to win them.`;
}

// Where customers came from, in the server's order: best return first, sources that cost nothing last.
function sourceRows(channels) {
  return (Array.isArray(channels) ? channels : [])
    .filter((c) => Number(c.customers) > 0)
    .map((c) => ({
      key: c.sourceKey || c.source,
      source: c.source,
      value: fmtMoney(Number(c.lifetimeValue) / Number(c.customers)),
      cost: c.cac ? fmtMoney(c.cac) : "Free",
      ret: c.ltvCac == null ? "—" : `${c.ltvCac}x`,
    }));
}

function bestAndWeakest(headline) {
  const best = headline.topOpportunity?.source;
  const weakest = headline.biggestLeak?.source;
  return sentences(best && `Best return: ${best}.`, weakest && weakest !== best && `Weakest: ${weakest}.`);
}

// LTV (first-year profit) beside the cost to win a customer: both from paid ads over the last 90 days, so they compare.
export function lifetimeValuePair(capAlloc, error) {
  const item = {
    id: "lifetimeValue",
    meaning: "LTV here is the profit a customer from paid ads brings in over their first 12 months, after chemicals and labor. It is an estimate: a customer with no costed visits yet uses the company's target margin. Cost to win one is all paid marketing spent in the last 90 days, over the customers it won.",
  };
  const headline = capAlloc?.headline;
  if (!headline) return { ...item, state: error ? "unavailable" : "loading" };
  if (headline.blendedLtv == null || headline.blendedCac == null) return { ...item, state: "none" };
  return {
    ...item,
    state: "ready",
    ltv: fmtMoney(headline.blendedLtv),
    cac: fmtMoney(headline.blendedCac),
    sentence: ratioSentence(Number(headline.blendedLtvCac)),
    detail: sentences(
      headline.blendedPaybackMonths != null && `Paid ads earn back their cost in ${paybackWords(Number(headline.blendedPaybackMonths))}.`,
      headline.blendedConfidence === "low" && `Only ${fmtInt(headline.blendedCustomers)} paid customers so far, so treat this as rough.`,
      bestAndWeakest(headline),
    ),
    sources: sourceRows(capAlloc.channels),
  };
}

export function buildOwnerScorecard(feeds, errors = {}, targets = {}) {
  return {
    hero: recurringRevenue(feeds, errors),
    pair: lifetimeValuePair(feeds.capAlloc, errors.capAlloc),
    rows: [
      routeFill(feeds, errors),
      netCustomers(feeds, errors),
      customersKept(feeds, errors, targets),
      recurringShare(feeds, errors),
      grossMargin(feeds, errors),
      ownerProfit(feeds, errors),
      routeDay(feeds, errors),
    ],
  };
}

const FORMATTERS = {
  money: (v) => fmtMoneyCompact(v),
  pct: (v) => `${v}%`,
  int: (v) => fmtInt(v),
};

export const scorecardFormat = (format) => FORMATTERS[format] || FORMATTERS.int;

// "Up from 41% in Jan ’26": the first and last stored points of a trend, in words.
export function trendSentence(item) {
  const points = (item.series || []).filter((point) => point.value != null);
  if (points.length < 2) return null;
  const first = points[0];
  const last = points[points.length - 1];
  const fmt = scorecardFormat(item.format);
  if (last.value === first.value) return `Level with ${first.label} (${fmt(first.value)}).`;
  return `${last.value > first.value ? "Up" : "Down"} from ${fmt(first.value)} in ${first.label}.`;
}

// The big number's change over its chart: "up 34% since Jan ’26", or null when it cannot be worked out.
export function heroChange(item) {
  const points = (item.series || []).filter((point) => point.value != null);
  if (points.length < 2 || !(points[0].value > 0)) return null;
  const change = Math.round(((points[points.length - 1].value / points[0].value) - 1) * 100);
  if (change === 0) return { text: `level since ${points[0].label}`, tone: "neutral" };
  return { text: `${change > 0 ? "up" : "down"} ${Math.abs(change)}% since ${points[0].label}`, tone: change > 0 ? "good" : "bad" };
}
