// admin-ui-standard: v1
// The dashboard's Key numbers (owner 2026-12-22): five numbers that show whether Waves is growing, and today at a glance,
// built from feeds the dashboard already loads. Pure: no React, no fetches.
// A number is { id, label, when, value, sub, caveat?, tone?, state?, mini, views }; a caveat always shows beside the value. A view is { name, kind, data, head, rows }: `kind`
// picks the chart (KeyNumberChart.jsx), and `head` with `rows` are the same figures as a table.
import { fmtMonth } from "../../../components/dashboard/chartPrimitives";
import { formatETDateOnly, isETToday } from "../../../lib/timezone";
import { MISSING_SUB } from "./owner-scorecard";

const DASH = "—";
export const money = (n) => `${n < 0 ? "−" : ""}$${Math.round(Math.abs(n)).toLocaleString("en-US")}`;
export const signedMoney = (n) => (Math.round(n) > 0 ? `+${money(n)}` : money(n));
export const percent = (n) => `${n < 0 ? "−" : ""}${Math.abs(n)}%`;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const fullMonth = (month) => formatETDateOnly(month, { month: "long", year: "numeric" });

function blank(item, feed, failed) {
  let state = feed == null ? "loading" : "none";
  if (failed) state = "unavailable";
  return { ...item, value: DASH, sub: MISSING_SUB[state], state, mini: null, views: [] };
}

function recurringRevenue({ recurringPlansBridge: bridge }, errors) {
  const item = { id: "growth", label: "Recurring revenue", when: "This month" };
  if (!bridge?.months?.length) return blank(item, bridge, errors.recurringPlansBridge);
  const data = bridge.months.map((m) => ({
    label: fmtMonth(m.month), full: m.inProgress ? `${fullMonth(m.month)} so far` : fullMonth(m.month),
    gained: m.added.monthly, lost: -m.lost.monthly, net: m.net, total: m.monthly, added: m.added.count, left: m.lost.count,
  }));
  const now = data[data.length - 1];
  return {
    ...item,
    value: signedMoney(now.net),
    sub: `${now.added} added, ${now.left} lost`,
    tone: now.net < 0 ? "bad" : undefined,
    mini: { kind: "bars", values: data.map((d) => d.net) },
    views: [
      { name: "Gained and lost", kind: "gainedLost", data, months: true, head: ["Month", "Added", "Lost", "Net"],
        rows: data.map((d) => [d.label, `${d.added} (${money(d.gained)})`, `${d.left} (${money(-d.lost)})`, signedMoney(d.net)]) },
      { name: "Total", kind: "total", data, months: true, head: ["Month", "Total", "Change"],
        rows: data.map((d) => [d.label, money(d.total), signedMoney(d.net)]) },
    ],
  };
}

function routeDay({ opsMetrics }, errors) {
  const item = { id: "route", label: "Revenue per route day", when: "Last 28 days" };
  const route = opsMetrics?.routeDays;
  if (route?.perRouteDay == null) return blank(item, opsMetrics, errors.opsMetrics || opsMetrics?.errors?.routeDays);
  const data = route.days.map((d) => ({
    label: formatETDateOnly(d.date, { month: "short", day: "numeric" }),
    full: formatETDateOnly(d.date, { weekday: "long", month: "short", day: "numeric" }),
    value: d.perRouteDay, stops: d.stops, techs: d.routeDays,
  }));
  return {
    ...item,
    value: money(route.perRouteDay),
    sub: `${route.stopsPerRouteDay} stops a day`,
    mini: { kind: "bars", values: data.map((d) => d.value) },
    views: [{ name: "By day", kind: "days", data, average: route.perRouteDay, head: ["Day", "Techs", "Stops", "Per route day"],
      rows: data.map((d) => [d.label, d.techs, d.stops, money(d.value)]) }],
  };
}

// Bars for a ranked view. Each row is [label, size of its bar, text].
const ranked = (name, rows, head) => ({
  name, kind: "ranked", data: rows.map(([label, value, text]) => ({ label, value, text })), head, rows: rows.map(([label, , text]) => [label, text]),
});

function costToWin({ capAlloc }, errors) {
  const item = { id: "cost", label: "Cost to win a plan customer", when: "Last 90 days" };
  if (!capAlloc?.headline) return blank(item, capAlloc, errors.capAlloc);
  const { blendedCac, blendedPlanCustomers } = capAlloc.headline;
  const channels = capAlloc.channels || [];
  const spendOf = (c) => c.allInSpend ?? c.adSpend ?? 0;
  // A measured zero stays: a source that wins nobody is the one to see. Null means there was nothing to measure.
  const by = (key) => channels.filter((c) => c[key] != null).sort((a, b) => b[key] - a[key]);
  // Money that won nobody has no cost per customer, so it leads the list with no bar.
  const wasted = channels.filter((c) => spendOf(c) > 0 && !(c.planCustomers > 0));
  const cost = by("costPerPlanCustomer");
  return {
    ...item,
    value: blendedCac == null ? DASH : money(blendedCac),
    sub: blendedCac == null ? "No paid plan customers" : `${plural(blendedPlanCustomers, "plan")} won`,
    mini: cost.length ? { kind: "rows", values: cost.slice(0, 4).map((c) => c.costPerPlanCustomer) } : null,
    views: [
      ranked("Cost", [...wasted.map((c) => [c.source, 0, `${money(spendOf(c))} spent, none won`]),
        ...cost.map((c) => [c.source, c.costPerPlanCustomer, money(c.costPerPlanCustomer)])], ["Source", "Cost each"]),
      ranked("Plans won", by("planCustomers").map((c) => [c.source, c.planCustomers, String(c.planCustomers)]), ["Source", "Plans won"]),
      ranked("Close rate", by("closeRate").map((c) => [c.source, c.closeRate, percent(c.closeRate)]), ["Source", "Close rate"]),
    ],
  };
}

function planRevenueKept({ recurringPlansBridge: bridge }, errors) {
  const item = { id: "kept", label: "Plan revenue kept", when: "Last 12 months" };
  if (!bridge?.kept) return blank(item, bridge, errors.recurringPlansBridge);
  const { pct, monthly, keptMonthly, byJoinMonth = [], reasonsLeft = [] } = bridge.kept;
  const data = byJoinMonth.map((m) => ({
    label: fmtMonth(m.month), full: `Joined in ${fullMonth(m.month)}`, value: m.pct, joined: m.joined, kept: m.kept,
  }));
  return {
    ...item,
    value: pct == null ? DASH : percent(pct),
    sub: pct == null ? "No plans that old yet" : `${money(keptMonthly)} of ${money(monthly)} a month`,
    mini: { kind: "line", values: data.map((d) => d.value) },
    views: [
      { name: "After 90 days", kind: "stayed", data, head: ["Joined", "Customers", "Still here after 90 days"],
        rows: data.map((d) => [d.label, d.joined, percent(d.value)]) },
      ranked("Why they left", reasonsLeft.map((r) => [r.label, r.customers, plural(r.customers, "customer")]), ["Reason", "Customers"]),
    ],
  };
}

const SPEND_LABELS = [
  ["fieldPay", "Your field pay"], ["officePay", "Your office pay"], ["jobs", "Materials and crew"], ["office", "Office costs"], ["other", "Everything else"],
];

function hundredView(month) {
  const { spend, revenue } = month;
  if (!spend || !(revenue > 0)) return ranked("Where $100 went", [], ["Where", "Of every $100"]);
  const share = (amount) => (amount / revenue) * 100;
  const costs = SPEND_LABELS.map(([key, label]) => [label, share(spend[key])]).filter(([, value]) => value > 0).sort((a, b) => b[1] - a[1]);
  const view = ranked("Where $100 went", [...costs, ["Profit", share(spend.profit)]].map(([label, value]) => [label, value, money(value)]), ["Where", "Of every $100"]);
  view.data[view.data.length - 1].good = true;
  return view;
}

function profitAfterPay({ buyerView }, errors) {
  const item = { id: "profit", label: "Profit after your pay", when: "Last full month" };
  const months = (buyerView?.series || []).filter((m) => m.ownerProfitPct != null);
  const latest = months[months.length - 1];
  if (!latest) return blank(item, buyerView, errors.buyerView);
  const data = months.map((m) => ({ label: fmtMonth(m.month), full: fullMonth(m.month), value: m.ownerProfitPct, unpaid: !m.ownerPayCounted }));
  const { ownerProfitPct: value, ownerPayCounted } = latest;
  // A month stored without the owner's own pay overstates the profit, so it never passes as the finished number.
  const caveat = ownerPayCounted ? undefined : "Your pay is not counted yet";
  return {
    ...item,
    when: fullMonth(latest.month),
    value: percent(value),
    caveat,
    sub: caveat ?? `${money(value)} of every $100`,
    tone: value < 0 ? "bad" : undefined,
    mini: { kind: "line", values: data.map((d) => d.value) },
    views: [
      { name: "By month", kind: "profit", data, head: ["Month", "Profit"], rows: data.map((d) => [d.label, d.unpaid ? `${percent(d.value)}, your pay not counted` : percent(d.value)]) },
      hundredView(latest),
    ],
  };
}

export function buildKeyNumbers(feeds, errors = {}) {
  return [recurringRevenue, routeDay, costToWin, planRevenueKept, profitAfterPay].map((build) => build(feeds, errors));
}

// Leads waiting for a first contact, or null when that check could not run (no entry means nobody waits).
function leadsWaiting(alerts) {
  const id = "leads_awaiting_contact";
  if (!alerts || alerts.failures?.some((failure) => failure.id === id)) return null;
  return alerts.alerts.find((alert) => alert.id === id)?.count ?? 0;
}

// Today: what each technician has earned so far, how far along the stops are, and what is waiting. A feed or check that
// could not be read is a dash, never a zero. So is a count kept from an earlier day, when a refresh failed past midnight.
const ifToday = (feed) => (isETToday(feed?.date) ? feed : null);
export function buildToday({ opsMetrics, today, staleVisits, aging, alerts }) {
  const route = ifToday(opsMetrics?.routeDays?.today);
  const day = ifToday(today);
  const leads = leadsWaiting(alerts);
  const overdue = staleVisits ? staleVisits.total ?? staleVisits.visits.length : null;
  const owed = aging?.total_overdue;
  return {
    perTech: route ? money(route.perRouteDay ?? 0) : DASH,
    stops: day && { done: day.completed ?? 0, total: day.total },
    needs: [
      { id: "visits", value: overdue ?? DASH, label: overdue === 1 ? "overdue visit" : "overdue visits", href: "/admin/alerts" },
      { id: "invoices", value: owed == null ? DASH : money(owed), label: "overdue invoices", href: "/admin/invoices" },
      { id: "leads", value: leads ?? DASH, label: leads === 1 ? "lead waiting" : "leads waiting", href: "/admin/leads" },
    ],
  };
}
