// admin-ui-standard: v1
// DRAFT for the owner's picture. The Business number tiles as chart cards: one sentence from fixed rules, then the bars or
// line that prove it. Pure: no React, no fetches.
import { CHART_ALERT, CHART_BAR, CHART_BAR_SOFT, CHART_PRIOR, fmtMoney, fmtMoneyCompact } from "../../../components/dashboard/chartPrimitives";
import { change, row } from "../../../components/dashboard/slide-parts";
import { etDateString, formatETDateOnly } from "../../../lib/timezone";
import { kpiTargetTone } from "@kpi-targets";
import { money } from "./key-numbers";
import { resolveTargetDef } from "./kpi-targets";

const FEW = 5; // fewer than this is no verdict, as on the tiles
const share = (n) => `${n}%`;
const facts = (...list) => list.filter(Boolean).join(" · ");
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

// The same day of an earlier month, or null. `history` is null unless the period is this month.
function sameDay(history, key, monthsBack) {
  const [year, month, day] = etDateString().split("-").map(Number);
  const then = new Date(Date.UTC(year, month - 1 - monthsBack, day, 12));
  if (then.getUTCDate() !== day) return null; // no such day that month
  const date = then.toISOString().slice(0, 10);
  const value = history?.[key]?.find((p) => p.date === date)?.value;
  return value == null ? null : { date, value };
}

// A rate beside the same day last month and the goal.
function againstGoal({ name, value, metric, historyKey = metric, say, show = share, goalWords = show, whole = 100, count, notes, now, was = "Same day last month", extra = [] }, { targets, history }) {
  if (value == null) return null;
  const few = count != null && count < FEW;
  const goal = few ? null : resolveTargetDef(metric, targets);
  const before = few ? null : sameDay(history, historyKey, 1);
  const tone = kpiTargetTone(value, goal);
  const side = goal && (value === Number(goal.target) ? "right at" : value > Number(goal.target) ? "above" : "under");
  return {
    name, bad: tone === "bad",
    title: goal ? `${say}, ${side} your ${goalWords(Number(goal.target))} goal` : say,
    whole,
    rows: [
      row("now", now, value, tone === "bad" ? CHART_ALERT : CHART_BAR, show(value)),
      before && row("before", was, before.value, CHART_BAR_SOFT, show(before.value)),
      goal && row("goal", "Goal", Number(goal.target), CHART_PRIOR, show(Number(goal.target))),
      ...extra,
    ].filter(Boolean),
    sub: facts(name, ...notes, few && "too few to judge"),
  };
}

// The same day of each month that is on record, and now.
function byMonth({ name, value, metric, words, show, notes }, { history }) {
  if (value == null) return null;
  const point = (date, v, label) => ({ key: date, name: label, label: formatETDateOnly(date, { month: "short" }), value: v, text: show(v) });
  const past = [2, 1].map((back) => sameDay(history, metric, back)).filter(Boolean);
  const last = sameDay(history, metric, 1);
  const line = [...past.map((p) => point(p.date, p.value, formatETDateOnly(p.date, { month: "short", day: "numeric" }))), point(etDateString(), value, "Today")];
  return {
    name, title: `${words(show(value))}${last ? `${change(last.value, value, show)}${show(last.value) === show(value) ? "" : " a month ago"}` : ""}`,
    ...(line.length > 1 ? { line } : { rows: [row("now", name, value, CHART_BAR, show(value))] }),
    sub: facts(name, line.length > 1 && "same day each month", ...notes),
  };
}

// Two sides of one change, or two kinds side by side.
const sides = (name, title, rows, { notes = [], ...extra } = {}) => ({ name, title, sub: facts(name, ...notes), rows: rows.map(([label, amount, color, value]) => row(label, label, amount, color, value)), ...extra });
// A part and the rest of one whole, as one bar.
const split = (name, title, pieces, notes = []) => ({ name, title, sub: facts(name, ...notes), parts: pieces.map(([label, amount, color, value]) => ({ label, amount, color, value })) });

const cards = (list) => list.filter(Boolean);

export function todayCharts({ service: s, periodLabel: now }, shared) {
  const costed = s.callbacks > 0 && s.callbackCost != null && s.callbacksCosted > 0;
  return cards([
    againstGoal({ name: "Jobs completed", metric: "completion_rate", value: s.completionRate, count: s.scheduled, now, say: `${s.completionRate}% of jobs are done`, notes: [`${s.completed} of ${s.scheduled} jobs`] }, shared),
    againstGoal({ name: "Callback rate", metric: "callback_rate", value: s.callbackRate, count: s.totalJobs, now, whole: null, say: `${s.callbackRate}% of jobs were callbacks`,
      extra: [row("industry", "Industry", 3, CHART_PRIOR, "3%")],
      notes: [plural(s.callbacks, "callback"), costed && `${fmtMoney(s.callbackCost / s.callbacksCosted)} each, industry $57`] }, shared),
  ]);
}

export function growthCharts({ sales: s, periodLabel: now }, shared) {
  if (!s || s.error) return [];
  const other = s.inboundCalls - s.bookedFromCalls;
  return cards([
    againstGoal({ name: "Leads booked", metric: "lead_conversion", value: s.conversion, count: s.leads, now, say: `${s.conversion}% of leads booked`, notes: [`${s.booked} of ${s.leads} leads`] }, shared),
    s.callToBooking != null && split("Calls booked", `${plural(s.inboundCalls, "call")} brought ${plural(s.bookedFromCalls, "booking")}, ${s.callToBooking}%`,
      [["Booked", s.bookedFromCalls, CHART_BAR, `${s.bookedFromCalls}`], ["Not booked", other, CHART_BAR_SOFT, `${other}`]], [now]),
  ]);
}

export function profitCharts({ financial: f, periodLabel: now }, shared) {
  return cards([
    againstGoal({ name: "Revenue per man-hour", metric: "revenue_per_man_hour", historyKey: "revenue_per_labor_hour", value: f.rpmh, now, show: money, whole: null, count: f.jobsDone, say: `An hour on the job brings in ${money(f.rpmh)}`, notes: [] }, shared),
    byMonth({ name: "Revenue per job", metric: "revenue_per_job", value: f.revPerJob, show: money, words: (n) => `Each job brings in ${n}`, notes: [`${f.jobsDone} jobs`] }, shared),
    f.utilization != null && split("Workday spent on jobs", `Techs spend ${f.utilization}% of the workday on jobs`,
      [["On jobs", f.utilization, CHART_BAR, share(f.utilization)], ["Rest of the day", Math.max(0, 100 - f.utilization), CHART_BAR_SOFT, share(Math.max(0, 100 - f.utilization))]],
      [`${f.laborHours}h logged`, plural(f.activeTechs, "tech")]),
    byMonth({ name: "Stops an hour", metric: "stops_per_hour", value: f.stopsPerHour, show: (n) => n.toFixed(1), words: (n) => `Techs finish ${n} stops an hour`, notes: [`${f.jobsDone} stops in ${f.laborHours}h`] }, shared),
  ]);
}

const moved = (net, up, down, level) => (net > 0 ? up : net < 0 ? down : level);

export function retentionCharts({ momentum, retention: r, periodLabel: now }, reports, shared) {
  const { mrr, customers: c } = momentum || {};
  const re = reports?.reserviceWithin14Days;
  const [pest, lawn] = [re?.pest, re?.lawn];
  const visits = (pest?.visits || 0) + (lawn?.visits || 0);
  const again = (pest?.reserviced || 0) + (lawn?.reserviced || 0);
  const rate = (part) => Math.round((part.reserviced / part.visits) * 1000) / 10;
  const opened = reports?.total?.open_rate_pct;
  return cards([
    mrr && { ...sides("Net plan revenue", moved(mrr.net, `Plans bring in ${money(mrr.net)} more a month`, `Plans bring in ${money(-mrr.net)} less a month`, "Plan revenue is level"),
      [["New", mrr.new, CHART_BAR, `+${money(mrr.new)}`], ["Lost", mrr.churned, CHART_ALERT, `−${money(mrr.churned)}`]], { notes: [now] }), bad: mrr.net < 0 },
    c && { ...sides("Net customers", moved(c.net, `You gained ${plural(c.net, "customer")}`, `You lost ${plural(-c.net, "customer")} more than you gained`, "You lost as many customers as you gained"),
      [["New", c.new, CHART_BAR, `+${c.new}`], ["Lost", c.lost, CHART_ALERT, `−${c.lost}`]], { notes: [now] }), bad: c.net < 0 },
    againstGoal({ name: "Plan customers kept", metric: "retention_pct", historyKey: "plan_customers_kept_pct", value: r.pct, count: r.of, now, say: `${r.pct}% of plan customers stayed`, notes: [`${r.lost} of ${r.of} left`] }, shared),
    visits > 0 && sides("Re-services within 14 days", `${again} of ${visits} visits needed another within 14 days, ${Math.round((again / visits) * 1000) / 10}%`,
      [["Pest", pest], ["Lawn", lawn]].filter(([, p]) => p?.visits > 0).map(([label, p]) => [label, rate(p), CHART_BAR, `${p.reserviced} of ${p.visits}, ${rate(p)}%`]),
      { notes: ["last 30 days", opened != null && `${opened}% of reports opened`] }),
  ]);
}

export function cashCharts({ billing: b, ar, periodLabel: now }, shared) {
  const before = sameDay(shared.history, "recurring_autopay_pct", 1);
  return cards([
    againstGoal({ name: "Collection rate", metric: "collection_rate", value: b?.collectionRate, count: b?.issuedCount, now, say: `${b?.collectionRate}% of billed money is in`,
      notes: [`${fmtMoneyCompact(b?.collected)} of ${fmtMoneyCompact(b?.billed)}`, `${b?.collectedCount} of ${b?.issuedCount} invoices paid`] }, shared),
    againstGoal({ name: "Average days unpaid", metric: "ar_days", value: ar.days, now: "Now", was: "A month ago", show: (n) => plural(n, "day"), goalWords: (n) => `${n}-day`, whole: null, say: `Unpaid invoices are ${plural(ar.days, "day")} old on average`,
      notes: [`${fmtMoneyCompact(ar.open)} open`, `${ar.overdueCount} overdue`] }, shared),
    b?.autopayPct != null && sides("On autopay", `${b.autopayPct}% of plans are on autopay${before ? `${change(before.value, b.autopayPct, share)} a month ago` : ""}`,
      [["Now", b.autopayPct, CHART_BAR, share(b.autopayPct)], ...(before ? [["A month ago", before.value, CHART_BAR_SOFT, share(before.value)]] : [])],
      { whole: 100, notes: [`${b.autopayCount} of ${b.customerBase} recurring plans`] }),
  ]);
}
