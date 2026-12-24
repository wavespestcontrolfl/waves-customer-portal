// admin-ui-standard: v1
// The slides of the two cards in Quotes, from /admin/leads/analytics/speed and /admin/estimates/results
// (server/services/quote-charts.js). Pure: no React, no fetches. A slide's shape is in SliderCard.jsx.
import { CHART_ALERT, CHART_BAR, CHART_BAR_SOFT } from "../../../components/dashboard/chartPrimitives";
import { money } from "../dashboard/key-numbers";
import { blank, compact, monthColumn, sum } from "../dashboard/money-cards";

const SHOWN = 6;
const pct = (part, whole) => (whole > 0 ? Math.round((part / whole) * 100) : 0);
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
  const answer = now.minutes == null ? { value: "—", sub: "no first contact recorded this month" } : { value: duration(now.minutes), sub: "typical time to first contact this month" };
  return {
    name: "Speed", ...answer, chart: "Typical time to first contact by month",
    columns: months.map((m) => ({
      ...monthColumn(m.month, m === now), value: m.minutes == null ? "—" : duration(m.minutes), sub: m.leads ? `typical, from ${count(m.leads, "lead")}` : "no first contact recorded",
      text: m.minutes == null ? "—" : shortTime(m.minutes), bars: [{ from: 0, to: m.minutes ?? 0, color: m === now ? CHART_BAR : CHART_BAR_SOFT }],
    })),
  };
}

function reached({ cohort, reachedWithin, reachedLater, neverReached, notJudged, withinMinutes }, days) {
  if (!cohort) return { name: "Reached", value: "—", sub: `no leads in the last ${days} days` };
  const row = (key, label, amount, color) => ({ key, label, amount, color, value: `${amount}` });
  return {
    name: "Reached", value: `${pct(reachedWithin, cohort)}%`, sub: `of ${count(cohort, "lead")} heard from a person within ${withinMinutes} minutes, last ${days} days`,
    chart: "Leads by whether a person reached them", whole: cohort, note: notJudged > 0 && `${count(notJudged, "lead")} left out: the time is unclear`,
    rows: [row("within", `Within ${withinMinutes} minutes`, reachedWithin, CHART_BAR), row("later", "Later", reachedLater, CHART_BAR_SOFT), row("never", "Not reached", neverReached, CHART_ALERT)],
  };
}

const SPEED_LABELS = { min15: "Within 15 minutes", hour: "15 minutes to 1 hour", day: "1 hour to 1 day", later: "Over a day" };
function bookedBySpeed(groups) {
  const all = sum(groups, (g) => g.leads);
  if (!all) return { name: "Booked", value: "—", sub: "no first contact recorded in the last 12 months" };
  const [fast] = groups;
  const lead = fast.leads ? { value: `${pct(fast.won, fast.leads)}%`, sub: "of leads contacted within 15 minutes booked, last 12 months" }
    : { value: `${pct(sum(groups, (g) => g.won), all)}%`, sub: "of contacted leads booked, last 12 months" };
  return {
    name: "Booked", ...lead, chart: "Share of leads booked by time to first contact", whole: 100,
    rows: groups.map((g, i) => ({
      key: g.key, label: SPEED_LABELS[g.key], amount: pct(g.won, g.leads), color: i === 0 ? CHART_BAR : CHART_BAR_SOFT, value: g.leads ? `${pct(g.won, g.leads)}% of ${g.leads}` : "No leads",
    })),
  };
}

export function speedSlides(feed, error) {
  if (!feed) return [blank("Speed", feed, error)];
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
  if (!sent) return { name: "Steps", value: "—", sub: `no estimates sent in the last ${days} days` };
  const row = (label, amount, color) => ({ key: label, label, amount, color, value: label === "Sent" ? `${amount}` : `${amount} (${pct(amount, sent)}%)` });
  return {
    name: "Steps", value: `${pct(accepted, sent)}%`, sub: `of the ${count(sent, "estimate")} sent in the last ${days} days ${accepted === 1 ? "is" : "are"} accepted so far`, chart: "Estimates sent, opened and accepted",
    rows: [row("Sent", sent, CHART_BAR_SOFT), row("Opened", viewed, CHART_BAR_SOFT), row("Accepted", accepted, CHART_BAR)],
  };
}

export function resultSlides(feed, error) {
  if (!feed) return [blank("Results", feed, error)];
  const months = feed.months.slice(-SHOWN);
  const now = months[months.length - 1];
  return [
    { name: "Count", value: `${now.accepted.count}`, sub: `accepted this month, ${now.expired.count} expired, ${now.declined.count} declined`, chart: "Estimates accepted, expired and declined by month",
      columns: sideBySide(months, (o) => o.count, String, (won, lost) => `${won} / ${lost}`), legend: OUTCOMES },
    { name: "Value", value: money(now.accepted.value), sub: `accepted this month, counting a year of each plan. ${money(now.expired.value + now.declined.value)} expired or declined`, chart: "Value of estimates accepted, expired and declined by month",
      columns: sideBySide(months, (o) => o.value, money, (won) => compact(won)), legend: OUTCOMES },
    steps(feed.steps, feed.recentDays),
  ];
}
