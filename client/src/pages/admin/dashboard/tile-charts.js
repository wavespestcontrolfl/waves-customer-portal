// admin-ui-standard: v1
// The Business number tiles as chart cards: one sentence from fixed rules, then the bars or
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
export const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

// The first day whose stored figure was worked out the way today's is. An older one counted other visits, leads, invoices or
// minutes, so it is no comparison. Every date here is more than two months old from March 2, 2027: this list can go then.
const COMPARABLE_FROM = {
  completion_rate: "2026-12-28", callback_rate: "2026-12-22", lead_conversion: "2026-12-24", ar_days: "2026-12-20",
  revenue_per_job: "2027-01-02", revenue_per_labor_hour: "2027-01-02", stops_per_hour: "2027-01-02",
};

// The same day of an earlier month, or null. `history` is null unless the period is this month.
function sameDay(history, key, monthsBack) {
  const [year, month, day] = etDateString().split("-").map(Number);
  const then = new Date(Date.UTC(year, month - 1 - monthsBack, day, 12));
  if (then.getUTCDate() !== day) return null; // no such day that month
  const date = then.toISOString().slice(0, 10);
  if (date < COMPARABLE_FROM[key]) return null;
  const value = history?.[key]?.find((p) => p.date === date)?.value;
  return value == null ? null : { date, value };
}

// A number the server could not read: its card stays, with a dash.
const unread = (name, ...known) => ({ name, title: name, sub: facts(...known), unread: true });
const group = (label, ...slides) => ({ label, slides: slides.filter(Boolean) });
const missed = (metric, value, targets) => kpiTargetTone(value, resolveTargetDef(metric, targets)) === "bad";

const SIDES = { [-1]: "under", 0: "right at", 1: "above" };
// A rate beside the same day last month and the goal.
function againstGoal({ name, value, metric, historyKey = metric, say, show = share, goalWords = show, whole = 100, count, notes, now, was = "Same day last month" }, { targets, history }) {
  if (value == null) return null;
  const few = count < FEW;
  const [goal, before] = few ? [] : [resolveTargetDef(metric, targets), sameDay(history, historyKey, 1)];
  const target = Number(goal?.target);
  const bad = kpiTargetTone(value, goal) === "bad";
  return {
    name, bad, whole,
    title: goal ? `${say}, ${SIDES[Math.sign(value - target)]} your ${goalWords(target)} goal` : say,
    rows: [
      row("now", now, value, bad ? CHART_ALERT : CHART_BAR, show(value)),
      before && row("before", was, before.value, CHART_BAR_SOFT, show(before.value)),
      goal && row("goal", "Goal", target, CHART_PRIOR, show(target)),
    ].filter(Boolean),
    sub: facts(...notes, few && "too few to judge"),
  };
}

// Inside last month, whatever its length.
const monthBefore = () => `${new Date(Date.UTC(Number(etDateString().slice(0, 4)), Number(etDateString().slice(5, 7)) - 2, 15)).toISOString().slice(0, 8)}15`;

// The same day of each month that is on record, and now.
function byMonth({ name, value, metric, words, show, notes }, { targets, history }) {
  if (value == null) return null;
  const point = (date, v, label) => ({ key: date, name: label, label: formatETDateOnly(date, { month: "short" }), value: v, text: v == null ? "no figure" : show(v) });
  const [older, last] = [2, 1].map((back) => sameDay(history, metric, back));
  const past = older && !last ? [older, { date: monthBefore(), value: null }] : [older, last].filter(Boolean); // a month with no figure leaves a gap
  const line = [...past.map((p) => point(p.date, p.value, formatETDateOnly(p.date, { month: "short", day: "numeric" }))), point(etDateString(), value, "Today")];
  const goal = resolveTargetDef(metric, targets);
  const bad = missed(metric, value, targets);
  const target = Number(goal?.target);
  return {
    name, title: `${words(show(value))}${last ? `${change(last.value, value, show)}${show(last.value) === show(value) ? "" : " a month ago"}` : ""}`,
    ...(line.length > 1 ? { line } : { rows: [row("now", "Now", value, bad ? CHART_ALERT : CHART_BAR, show(value)), goal && row("goal", "Goal", target, CHART_PRIOR, show(target))].filter(Boolean) }),
    bad, sub: facts(line.length > 1 && "same day each month", ...notes, goal && line.length > 1 && `goal ${show(target)}`),
  };
}

// Two sides of one change, or two kinds side by side.
const sides = (name, title, rows, { notes = [], ...extra } = {}) => ({ name, title, sub: facts(...notes), rows: rows.map(([label, amount, color, value]) => row(label, label, amount, color, value)), ...extra });
// A part and the rest of one whole, as one bar.
const split = (name, title, pieces, notes = []) => ({ name, title, sub: facts(...notes), parts: pieces.map(([label, amount, color, value]) => ({ label, amount, color, value })) });

// What the callbacks cost, and how many have no cost on file.
function callbackNotes({ callbacks, callbackCost, callbacksCosted }) {
  const known = callbacks > 0 && callbackCost != null;
  const left = known ? callbacks - callbacksCosted : 0;
  const each = known && callbacksCosted > 0 && `${fmtMoney(callbackCost / callbacksCosted)} each`;
  return [plural(callbacks, "callback"), each, "industry 3%, $57 each", left > 0 && (callbacksCosted > 0 ? `${left} not costed` : "cost not recorded")];
}

/** `leads` is the card WorkdayOverview.jsx makes of the same month. */
export function todayCharts({ service: s, periodLabel: now }, shared, leads) {
  return [group("Jobs and leads",
    againstGoal({ name: "Jobs completed", metric: "completion_rate", value: s.completionRate, count: s.scheduled, now, say: `${s.completionRate}% of jobs are done`, notes: [`${s.completed} of ${s.scheduled} jobs`] }, shared),
    againstGoal({ name: "Callback rate", metric: "callback_rate", value: s.callbackRate, count: s.totalJobs, now, whole: null, say: `${s.callbackRate}% of jobs were callbacks`, notes: callbackNotes(s) }, shared),
    leads,
  )];
}

function callsBooked(s, now) {
  const name = "Calls booked";
  if (s.error || s.inboundCalls == null) return unread(name);
  if (s.callToBooking == null) return null;
  const other = s.inboundCalls - s.bookedFromCalls;
  return split(name, `${plural(s.inboundCalls, "call")} brought ${plural(s.bookedFromCalls, "booking")}, ${s.callToBooking}%`,
    [["Booked", s.bookedFromCalls, CHART_BAR, `${s.bookedFromCalls}`], ["Not booked", other, CHART_BAR_SOFT, `${other}`]], [now]);
}

export function growthCharts({ sales, periodLabel: now }, shared) {
  const s = sales || {};
  return [group("Leads and calls booked",
    s.error ? unread("Leads booked") : againstGoal({ name: "Leads booked", metric: "lead_conversion", value: s.conversion, count: s.leads, now, say: `${s.conversion}% of leads booked`, notes: [`${s.booked} of ${s.leads} leads`] }, shared),
    callsBooked(s, now),
  )];
}

// With hours logged and no share, the technicians could not be counted: a dash.
function workday(f, { targets }) {
  const name = "Workday spent on jobs";
  if (!f.laborHours) return null;
  const notes = [`${f.laborHours}h logged`, f.activeTechs && plural(f.activeTechs, "tech")];
  if (f.utilization == null) return unread(name, ...notes);
  const rest = Math.max(0, 100 - f.utilization);
  return { ...split(name, `Techs spend ${f.utilization}% of the workday on jobs`,
    [["On jobs", f.utilization, CHART_BAR, share(f.utilization)], ["Rest of the day", rest, CHART_BAR_SOFT, share(rest)]], notes), bad: missed("tech_utilization", f.utilization, targets) };
}

export function profitCharts({ financial: f, periodLabel: now }, shared) {
  return [
    group("An hour of work",
      againstGoal({ name: "Revenue per man-hour", metric: "revenue_per_man_hour", historyKey: "revenue_per_labor_hour", value: f.rpmh, now, show: money, whole: null, count: f.jobsDone, say: `An hour on the job brings in ${money(f.rpmh)}`, notes: ["Revenue per man-hour"] }, shared),
      workday(f, shared)),
    group("Jobs month by month",
      byMonth({ name: "Revenue per job", metric: "revenue_per_job", value: f.revPerJob, show: money, words: (n) => `Each job brings in ${n}`, notes: [`${f.jobsDone} jobs`] }, shared),
      byMonth({ name: "Stops an hour", metric: "stops_per_hour", value: f.stopsPerHour, show: (n) => n.toFixed(1), words: (n) => `Techs finish ${n} stops an hour`, notes: [`${f.jobsDone} stops in ${f.laborHours}h`] }, shared)),
  ];
}

const sign = (mark, n, show = String) => `${n ? mark : ""}${show(n)}`; // a zero has no sign
const moved = (net, up, down, level) => (net > 0 ? up : net < 0 ? down : level);

function netPlans(mrr, now, { targets }) {
  if (!mrr) return unread("Net plan revenue");
  return { ...sides("Net plan revenue", moved(mrr.net, `Plans bring in ${money(mrr.net)} more a month`, `Plans bring in ${money(-mrr.net)} less a month`, "Plan revenue is level"),
    [["New", mrr.new, CHART_BAR, sign("+", mrr.new, money)], ["Lost", mrr.churned, CHART_ALERT, sign("−", mrr.churned, money)]], { notes: [now] }), bad: mrr.net < 0 || missed("net_mrr", mrr.net, targets) };
}

function netCustomers(c, now, { targets }) {
  if (!c) return unread("Net customers");
  return { ...sides("Net customers", moved(c.net, `You gained ${plural(c.net, "customer")}`, `You lost ${plural(-c.net, "customer")} more than you gained`, "You lost as many customers as you gained"),
    [["New", c.new, CHART_BAR, sign("+", c.new)], ["Lost", c.lost, CHART_ALERT, sign("−", c.lost)]], { notes: [now] }), bad: c.net < 0 || missed("net_customers", c.net, targets) };
}

const BAD_RESERVICE = 5; // percent of visits
// With no visit 14 days old yet there is no card: the opens are a box of their own (RetentionSection.jsx).
function reservices(reports) {
  const name = "Re-services within 14 days";
  const both = reports?.reserviceWithin14Days;
  const opened = reports?.total?.open_rate_pct;
  const opens = opened != null && `${opened}% of reports opened`;
  if (!both) return unread(name, opens);
  const kinds = [["Pest", both.pest], ["Lawn", both.lawn]].filter(([, part]) => part?.visits > 0);
  const [visits, again] = ["visits", "reserviced"].map((key) => kinds.reduce((sum, [, part]) => sum + (Number(part[key]) || 0), 0));
  if (!visits) return null;
  const rate = (count, of) => Math.round((count / of) * 1000) / 10;
  const bad = visits >= FEW && rate(again, visits) >= BAD_RESERVICE;
  return { ...sides(name, `${again} of ${visits} visits needed another within 14 days, ${rate(again, visits)}%`,
    kinds.map(([label, p]) => [label, rate(p.reserviced, p.visits), bad ? CHART_ALERT : CHART_BAR, `${p.reserviced} of ${p.visits}, ${rate(p.reserviced, p.visits)}%`]),
    { notes: ["re-services, last 30 days", opens, visits < FEW && "too few to judge"], whole: kinds.length === 1 ? 100 : null }), bad };
}

export function retentionCharts({ momentum, retention: r, periodLabel: now }, reports, shared) {
  const left = r.of != null && `${r.lost} of ${r.of} left`;
  return [
    group("Won and lost", netPlans(momentum?.mrr, now, shared), netCustomers(momentum?.customers, now, shared)),
    group("Who stayed and who needed us again",
      againstGoal({ name: "Plan customers kept", metric: "retention_pct", historyKey: "plan_customers_kept_pct", value: r.pct, count: r.of, now, say: `${r.pct}% of plan customers stayed`, notes: [left] }, shared) || unread("Plan customers kept", left),
      reservices(reports)),
  ];
}

// No invoice sent is nothing to collect; a count that could not be read is a dash.
function collection(b, now, shared) {
  if (b?.issuedCount === 0 && !b.collectionFailed) return null;
  if (!b || b.collectionFailed || b.collectionRate == null) return unread("Collection rate");
  return againstGoal({ name: "Collection rate", metric: "collection_rate", value: b.collectionRate, count: b.issuedCount, now, say: `${b.collectionRate}% of billed money is in`,
    notes: ["Collection rate", `${fmtMoneyCompact(b.collected)} of ${fmtMoneyCompact(b.billed)}`, `${b.collectedCount} of ${b.issuedCount} invoices paid`] }, shared);
}

function autopay(b, { targets, history }) {
  if (b?.customerBase === 0) return null;
  if (b?.autopayPct == null) return unread("On autopay");
  const before = sameDay(history, "recurring_autopay_pct", 1);
  const unit = b.autopayScope === "recurring_plans" ? "recurring plans" : "customers";
  return { ...sides("On autopay", `${b.autopayPct}% of plans are on autopay${before ? `${change(before.value, b.autopayPct, share)} a month ago` : ""}`,
    [["Now", b.autopayPct, CHART_BAR, share(b.autopayPct)], ...(before ? [["A month ago", before.value, CHART_BAR_SOFT, share(before.value)]] : [])],
    { whole: 100, notes: [`${b.autopayCount} of ${b.customerBase} ${unit}`] }), bad: missed("recurring_autopay_pct", b.autopayPct, targets) };
}

// Days unpaid is first: it counts the overdue invoices, so they show without a swipe.
export function cashCharts({ billing: b, ar, periodLabel: now }, shared) {
  const open = ar.open != null && facts(`${fmtMoneyCompact(ar.open)} open`, `${ar.overdueCount} overdue`);
  return [group("Unpaid, collected and autopay",
    againstGoal({ name: "Average days unpaid", metric: "ar_days", value: ar.days, now: "Now", was: "A month ago", show: (n) => plural(n, "day"), goalWords: (n) => `${n}-day`, whole: null, say: `Unpaid invoices are ${plural(ar.days, "day")} old on average`, notes: [open] }, shared) || unread("Average days unpaid", open),
    collection(b, now, shared),
    autopay(b, shared),
  )];
}
