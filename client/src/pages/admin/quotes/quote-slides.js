// admin-ui-standard: v1
// The slides of the two cards in Quotes, from the feeds QuoteCharts.jsx reads. Pure: no React, no fetches. A slide's shape is in SliderCard.jsx.
import { CHART_ALERT, CHART_BAR, CHART_BAR_SOFT } from "../../../components/dashboard/chartPrimitives";
import { blankSlide, money } from "../dashboard/key-numbers";
import { compact, monthColumn, sum } from "../dashboard/money-cards";
import { lostReasonLabel } from "../../../lib/leadLostReasons";
import { isCallTodayEstimate } from "@estimate-call-today";
import { isFollowUpOverdueEstimate, isGoingColdEstimate, isPickReasonEstimate, isSentGroupEstimate } from "../PipelineAnalytics";
import { classifyEstimateForPipeline } from "../EstimatePage";
import { estimateListWords } from "./estimateSearch";

const SHOWN = 6;
const pct = (part, whole) => (whole > 0 ? Math.round((part / whole) * 100) : 0);
const TOP_ROWS = 6;
const count = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const tenth = (n) => Math.round(n * 10) / 10;

export function duration(minutes) {
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 1440) return count(tenth(minutes / 60), "hour");
  return count(tenth(minutes / 1440), "day");
}
const shortTime = (minutes) => duration(minutes).replace(/ (m|h|d).*/, "$1");

function speedByMonth(months) {
  const now = months[months.length - 1];
  return {
    name: "Speed", say: now.minutes == null ? "No first contact yet this month" : `${duration(now.minutes)} to first contact`, sub: "Typical time to first contact by month",
    columns: months.map((m) => ({
      ...monthColumn(m.month, m === now), value: m.minutes == null ? "—" : duration(m.minutes), sub: m.leads ? `typical, from ${count(m.leads, "lead")}` : "no first contact recorded",
      text: m.minutes == null ? "—" : shortTime(m.minutes), bars: [{ from: 0, to: m.minutes ?? 0, color: m === now ? CHART_BAR : CHART_BAR_SOFT }],
    })),
  };
}

function reached({ cohort, reachedWithin, reachedLater, neverReached, notJudged, withinMinutes }, days) {
  if (!cohort) return { name: "Reached", say: "No leads yet", sub: `Last ${days} days` };
  const row = (key, label, amount, color) => ({ key, label, amount, color, value: `${amount}` });
  return {
    name: "Reached", say: `${pct(reachedWithin, cohort)}% reached within ${withinMinutes} minutes`, sub: `${count(cohort, "lead")} by how soon a person reached them, last ${days} days`,
    whole: cohort, note: notJudged > 0 && `${count(notJudged, "lead")} left out: the time is unclear`,
    rows: [row("within", `Within ${withinMinutes} minutes`, reachedWithin, CHART_BAR), row("later", "Later", reachedLater, CHART_BAR_SOFT), row("never", "Not reached", neverReached, CHART_ALERT)],
  };
}

const SPEED_LABELS = { min15: "Within 15 minutes", hour: "15 minutes to 1 hour", day: "1 hour to 1 day", later: "Over a day" };
function bookedBySpeed(groups) {
  const all = sum(groups, (g) => g.leads);
  if (!all) return { name: "Booked", say: "No first contact yet", sub: "Last 12 months" };
  const [fast] = groups;
  const say = fast.leads ? `${pct(fast.won, fast.leads)}% book when contacted fast` : `${pct(sum(groups, (g) => g.won), all)}% of contacted leads book`;
  return {
    name: "Booked", say, sub: "Share of leads booked by time to first contact, last 12 months", whole: 100,
    rows: groups.map((g, i) => ({
      key: g.key, label: SPEED_LABELS[g.key], amount: pct(g.won, g.leads), color: i === 0 ? CHART_BAR : CHART_BAR_SOFT, value: g.leads ? `${pct(g.won, g.leads)}% of ${g.leads}` : "No leads",
    })),
  };
}

export function speedSlides(feed, error) {
  if (!feed) return [blankSlide("Speed", feed, error)];
  return [speedByMonth(feed.months.slice(-SHOWN)), reached(feed.reach, feed.recentDays), bookedBySpeed(feed.booked)];
}

// Accepted beside what was lost, each month. `pick` reads the count or the dollars of an outcome.
function sideBySide(months, pick, format, text) {
  const now = months[months.length - 1];
  return months.map((m) => {
    const [won, expired, declined] = [m.accepted, m.expired, m.declined].map(pick);
    return {
      ...monthColumn(m.month, m === now), value: `${format(won)} accepted`, sub: `${format(expired)} expired, ${format(declined)} declined`, text: text(won, expired + declined),
      bars: [{ from: 0, to: won, color: CHART_BAR, lane: 0 }, { from: 0, to: expired, color: CHART_BAR_SOFT, lane: 1 }, { from: expired, to: expired + declined, color: CHART_ALERT, lane: 1 }],
    };
  });
}
const OUTCOMES = [["Accepted", CHART_BAR], ["Expired", CHART_BAR_SOFT], ["Declined", CHART_ALERT]];

function steps({ sent, viewed, accepted }, days) {
  if (!sent) return { name: "Steps", say: "No estimates sent yet", sub: `Last ${days} days` };
  const row = (label, amount, color) => ({ key: label, label, amount, color, value: label === "Sent" ? `${amount}` : `${amount} (${pct(amount, sent)}%)` });
  return {
    name: "Steps", say: `${pct(accepted, sent)}% accepted so far`, sub: `${count(sent, "estimate")} sent in the last ${days} days`,
    rows: [row("Sent", sent, CHART_BAR_SOFT), row("Opened", viewed, CHART_BAR_SOFT), row("Accepted", accepted, CHART_BAR)],
  };
}

export function resultSlides(feed, error) {
  if (!feed) return [blankSlide("Count", feed, error)];
  const months = feed.months.slice(-SHOWN);
  const now = months[months.length - 1];
  return [
    { name: "Count", say: `${now.accepted.count} accepted, ${now.expired.count + now.declined.count} lost this month`, sub: "Estimates accepted, expired and declined by month",
      columns: sideBySide(months, (o) => o.count, String, (won, lost) => `${won} / ${lost}`), legend: OUTCOMES },
    { name: "Value", say: `${money(now.accepted.value)} accepted this month`, sub: "Estimate value by month, counting a year of each plan",
      columns: sideBySide(months, (o) => o.value, money, (won) => compact(won)), legend: OUTCOMES },
    steps(feed.steps, feed.recentDays),
  ];
}

// Reasons, the most common first. `reasons` is [{ key, label, count }].
function whyLost(reasons, what, period) {
  const all = sum(reasons, (r) => r.count);
  if (!all) return { name: "Lost", say: `No lost ${what}s`, sub: period };
  return {
    name: "Lost", say: reasons[0].key === "none" ? "Most have no reason given" : `Top reason: ${reasons[0].label}`, sub: `${count(all, `lost ${what}`)} by reason, ${period}`,
    rows: reasons.slice(0, TOP_ROWS).map((r, i) => ({ key: r.key, label: r.label, amount: r.count, color: i === 0 ? CHART_BAR : CHART_BAR_SOFT, value: `${r.count} (${pct(r.count, all)}%)` })),
  };
}
// "Expired — never opened" is "Never opened" here.
const shortReason = (label) => label.replace(/^(Expired|Declined) — (.)/, (_all, _word, first) => first.toUpperCase());
const orBlank = (name, { value, error } = {}, build) => (value ? build(value) : blankSlide(name, value, error));

// Too few people to compare are counted, not turned into a percent.
function bookedOf({ booked, people, small }) {
  if (!people) return "Nobody";
  return small ? `${booked} of ${people}` : `${pct(booked, people)}% of ${people}`;
}

// The website price tool beside the plain request form, by person.
function askedOnline({ rows, bookedDays, windowDays }) {
  const people = sum(rows, (r) => r.people);
  const name = "Website";
  const fresh = sum(rows, (r) => r.stillOpen || 0);
  const note = fresh > 0 && `${count(fresh, "newer request")} not counted yet`;
  if (!people) return { name, say: fresh ? "Too soon to tell" : "No website requests yet", sub: `Requests from the last ${windowDays} days, ${bookedDays} days after they came in`, note };
  const [best] = [...rows].filter((r) => !r.small).sort((a, b) => b.booked / b.people - a.booked / a.people);
  return {
    name, say: best ? `${best.label}: ${pct(best.booked, best.people)}% book` : `${people} asked on the website`, sub: `New customers booked within ${bookedDays} days, by how they asked, last ${windowDays} days`, whole: 100, note,
    rows: rows.map((r) => ({ key: r.path, label: r.label, amount: pct(r.booked, r.people), color: r === best ? CHART_BAR : CHART_BAR_SOFT, value: bookedOf(r) })),
  };
}

export const leadSlides = ({ speed, lost, paths }) => [
  ...speedSlides(speed?.value, speed?.error),
  orBlank("Lost", lost, ({ reasons }) => whyLost(reasons.map((r) => ({ key: r.reason || "none", label: r.reason ? lostReasonLabel(r.reason) : "No reason given", count: Number(r.count) })), "lead", "this year")),
  orBlank("Website", paths, askedOnline),
];

// Open estimates that need someone, each row the list it opens.
const NEEDS = [
  ["call_today", isCallTodayEstimate], ["follow_up_overdue", isFollowUpOverdueEstimate, CHART_ALERT], ["going_cold", isGoingColdEstimate],
  ["pricing_risk", (e) => e.pricingRisk?.hasRisk], ["pick_reason", isPickReasonEstimate],
];
function openNow(estimates, truncated, onList) {
  const live = estimates.filter((e) => !e.archivedAt);
  const open = live.filter((e) => isSentGroupEstimate({ ...e, _class: classifyEstimateForPipeline(e) })); // what typing "sent" lists
  return {
    name: "Open", say: `${open.length} open, ${money(sum(open, (e) => Number(e.monthlyTotal) || 0))} a month`, sub: "Estimates that need something now", note: truncated && "Older estimates are not counted",
    rows: NEEDS.map(([list, needs, color = CHART_BAR]) => {
      const amount = live.filter((e) => needs(e)).length;
      return { key: list, label: estimateListWords(list), amount, color, value: `${amount}`, onPick: () => onList(list) };
    }),
  };
}

const ENOUGH = 10; // fewer decided estimates than this cannot name a winner
function byService(services, days) {
  const rows = services.filter((s) => s.total > 0).slice(0, TOP_ROWS);
  if (!rows.length) return { name: "Services", say: "Nothing decided yet", sub: `Last ${days} days` };
  const [best] = rows.filter((s) => s.total >= ENOUGH).sort((a, b) => b.winRatePct - a.winRatePct);
  return {
    name: "Services", say: best ? `${best.label} wins ${Math.round(best.winRatePct)}%` : `${sum(rows, (s) => s.total)} decided`, sub: `Share of estimates accepted by service, last ${days} days`, whole: 100,
    rows: rows.map((s) => ({ key: s.key, label: s.label, amount: s.winRatePct || 0, color: s === best ? CHART_BAR : CHART_BAR_SOFT, value: `${Math.round(s.winRatePct || 0)}% of ${s.total}` })),
  };
}

function visits(s) {
  const name = "Visits";
  if (!s.booked) return { name, say: "No assessment visits", sub: "Last 90 days" };
  const row = (label, amount, color) => ({ key: label, label, amount, color, value: `${amount}` });
  return {
    name, say: s.showed ? `${pct(s.won, s.showed)}% of assessment visits win` : "No visit has happened yet", sub: `${count(s.booked, "assessment visit")} booked, last 90 days`,
    rows: [row("Booked", s.booked, CHART_BAR_SOFT), row("Showed", s.showed || 0, CHART_BAR_SOFT), row("Won", s.won || 0, CHART_BAR), row("Still open", (s.warm || 0) + (s.cold || 0), CHART_BAR_SOFT), row("No-show", s.no_show || 0, CHART_ALERT)],
  };
}

export const estimateSlides = ({ results, slices, consultations }, { estimates, loading, error, truncated, onList }) => [
  ...resultSlides(results?.value, results?.error),
  !loading && !error ? openNow(estimates, truncated, onList) : blankSlide("Open", null, error),
  orBlank("Lost", slices, ({ byDisposition, days }) => whyLost(byDisposition.filter((d) => d.group === "lost").map((d) => ({ key: d.code, label: shortReason(d.label), count: d.count })), "estimate", `last ${days} days`)),
  orBlank("Services", slices, ({ byServiceLine, days }) => byService(byServiceLine, days)),
  orBlank("Visits", consultations, visits),
];
