// admin-ui-standard: v1
// The cards of the Dashboard tab in Quotes, from GET /admin/leads/analytics/quotes and the open estimates. Pure: no React,
// no fetches. A slide's shape is in SliderCard.jsx; `words` are what else finds it in the search box.
import { CHART_ALERT, CHART_BAR, CHART_BAR_SOFT } from "../../../components/dashboard/chartPrimitives";
import { change, day, ENOUGH, pct, row, timeOf } from "../../../components/dashboard/slide-parts";
import { blankSlide, money } from "../dashboard/key-numbers";
import { compact, sum } from "../dashboard/money-cards";
import { isCallTodayEstimate } from "@estimate-call-today";
import { isFollowUpOverdueEstimate, isGoingColdEstimate, isSentGroupEstimate } from "../PipelineAnalytics";
import { classifyEstimateForPipeline } from "../EstimatePage";
import { estimateListWords } from "./estimateSearch";

const TOP_ROWS = 6;
const tenth = (n) => Math.round(n * 10) / 10;
const count = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

export function duration(minutes) {
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 1440) return count(tenth(minutes / 60), "hour");
  return count(tenth(minutes / 1440), "day");
}
const shortTime = (minutes) => duration(minutes).replace(/ (m|h|d).*/, "$1");

// Won beside lost over time. `of` is "count" or "value".
function wonAndLost(feed, of, format, text) {
  return {
    unfinished: feed.unfinished, legend: [["Won", CHART_BAR], ["Lost", CHART_ALERT]],
    line: feed.buckets.map((b) => ({ ...timeOf(b, feed), amount: b.won[of], bad: b.lost[of], value: `${format(b.won[of])} won, ${format(b.lost[of])} lost`, text: text(b.won[of]) })),
  };
}
// Which side is ahead, with the bigger number first.
function wonOrLost(feed, of, what, show) {
  const [won, lost] = ["won", "lost"].map((side) => sum(feed.buckets, (b) => b[side][of]));
  if (show(won) === show(lost)) return `You won as many ${what} as you lost, ${show(won)} each`;
  if (won > lost) return `You won more ${what} than you lost, ${show(won)} to ${show(lost)}`;
  return `You lost more ${what} than you won, ${show(lost)} to ${show(won)}`;
}
const noneDecided = (feed) => feed.buckets.every((b) => b.won.count + b.lost.count === 0);
function wonLost(feed) {
  if (noneDecided(feed)) return { say: "None won or lost yet" };
  return { say: wonOrLost(feed, "count", "quotes", String), ...wonAndLost(feed, "count", String, String) };
}
function value(feed) {
  if (noneDecided(feed)) return { say: "No dollars won yet" };
  return { say: wonOrLost(feed, "value", "dollars", money), ...wonAndLost(feed, "value", money, compact) };
}

function steps({ steps: { asked, contacted, sent, opened, won } }) {
  if (!asked) return { say: "Nobody asked yet" };
  const share = pct(won, asked);
  const step = (label, amount, color = CHART_BAR_SOFT) => row(label, label, amount, color, `${amount} (${pct(amount, asked)}%)`);
  return {
    say: `${Math.abs(share - 50) <= 3 ? "Half the" : `${share}% of`} people who ask say yes`,
    rows: [row("Asked", "Asked", asked, CHART_BAR_SOFT), step("Contacted", contacted), step("Estimate sent", sent), step("Opened", opened), step("Won", won, CHART_BAR)],
  };
}

// How soon each person who asked heard back from one of us, as a share of everyone. Someone we picked up for as they called has a row of their own.
const SPEED_ROWS = [
  ["live", "Picked up live"], ["five", "Within 5 min"], ["hour", "Within 1 hour"], ["day", "Same day"], ["later", "Next day or later"],
  ["booked", "Booked, no reply on record"], ["unclear", "Not clear"], ["none", "Not answered"],
];
const RARE = ["booked", "unclear"]; // no row when there is nobody in it
const startDay = (since) => day(since, { year: "numeric" });
function speedRows({ people }, counts) {
  return SPEED_ROWS.filter(([key]) => counts[key] || !RARE.includes(key))
    .map(([key, label]) => row(key, label, counts[key], { none: CHART_ALERT, live: CHART_BAR_SOFT }[key], `${counts[key]} (${pct(counts[key], people)}%)`));
}
const nobodyYet = ({ since }) => ({ say: since ? `Nobody asked since ${startDay(since)}` : "Nobody asked yet" });
function speedSays({ people, real: { none, unclear, booked } }) {
  const of = `of ${people} ${people === 1 ? "person" : "people"}`;
  if (none) return `${none} ${of} got no answer`;
  if (unclear) return `${unclear} ${of} may have no answer`;
  return booked ? "Everyone got an answer or booked" : "Everyone got an answer";
}
function speed({ speed: all, buckets }) {
  if (!all.people) return nobodyYet(all);
  return {
    say: speedSays(all), rows: speedRows(all, all.real), whole: all.people,
    note: `${all.since > buckets[0].start ? `Counting from ${startDay(all.since)}. ` : ""}Personal phone calls are not counted`,
  };
}
function officeSpeed({ speed: all }) {
  if (!all.people) return nobodyYet(all);
  const { live, five, hour } = all.office;
  return { say: `${pct(live + five + hour, all.people)}% answered within 1 hour, counting open hours only`, rows: speedRows(all, all.office), whole: all.people };
}

// A week or month with nobody answered has no point: at zero it would read as an instant answer.
function usualWait(feed) {
  const known = feed.buckets.filter((b) => b.speed.minutes != null);
  if (!known.length) return { say: "No first answer yet" };
  const [first, last] = [known[0].speed, known.at(-1).speed];
  const moved = Math.min(first.people, last.people) >= ENOUGH ? change(first.minutes, last.minutes, duration) : "";
  return {
    say: `Missed calls and messages wait ${duration(last.minutes)} for a first answer${moved}`,
    unfinished: feed.unfinished && known.length > 1 && known.at(-1) === feed.buckets.at(-1),
    line: known.map((b) => ({ ...timeOf(b, feed), amount: b.speed.minutes, value: duration(b.speed.minutes), text: shortTime(b.speed.minutes) })),
  };
}

// Who still waits for a first answer, longest first, whatever the time picked.
const NAMES = 12;
function stillWaiting({ waiting }, { onLead }, now = Date.now()) {
  if (!waiting.length) return { say: "Nobody is waiting" };
  return {
    say: waiting.length === 1 ? "1 person is waiting now" : `${waiting.length} people are waiting now`,
    rows: waiting.slice(0, NAMES).map(({ leadId, name, askedAt }) => {
      const minutes = Math.max(0, Math.round((now - Date.parse(askedAt)) / 60000));
      return { ...row(leadId, name, minutes, CHART_ALERT, duration(minutes)), onPick: () => onLead(leadId) };
    }),
    note: waiting.length > NAMES && `And ${waiting.length - NAMES} more`,
  };
}

// The words for each reason the feed counts. Another code is said in its own words.
const REASONS = {
  price: "Price", competitor: "Went with someone else", diy: "Doing it themselves", not_ready: "Not ready", no_response: "No response", out_of_area: "Outside our area",
  no_need: "No need", other: "Other", none: "No reason given", expired_unviewed: "Never opened", expired_viewed: "Opened, no answer",
  archived_unresolved: "Put away without an answer", declined_by_customer: "Said no online",
};
const reasonWords = (reason) => REASONS[reason] || reason.replace(/_/g, " ");
function lostWords([top, next], all) {
  if (top.count === next?.count) return "No one reason loses the most";
  const share = `${pct(top.count, all)}% of losses`;
  if (top.reason === "none") return `${share} have no reason given`;
  return top.reason === "price" ? `Price loses the most, ${share}` : `${reasonWords(top.reason)} is the top reason you lose, ${share}`;
}
function lostReasons({ lostReasons: reasons }) {
  const all = sum(reasons, (r) => r.count);
  if (!all) return { say: "Nobody lost" };
  const [top] = reasons;
  return {
    say: lostWords(reasons, all),
    rows: reasons.slice(0, TOP_ROWS).map((r) => row(r.reason, reasonWords(r.reason), r.count, r === top ? CHART_BAR : CHART_BAR_SOFT, `${r.count} (${pct(r.count, all)}%)`)),
  };
}

function services({ services: lines }) {
  const shown = lines.slice(0, TOP_ROWS);
  if (!shown.length) return { say: "None won or lost yet" };
  const [best] = shown.filter((s) => s.total >= ENOUGH).sort((a, b) => b.winRatePct - a.winRatePct);
  return {
    say: best ? `${best.label} wins the most often, ${Math.round(best.winRatePct)}% of the time` : "Too few to name a winner", whole: 100,
    rows: shown.map((s) => row(s.key, s.label, s.winRatePct, s === best ? CHART_BAR : CHART_BAR_SOFT, `${Math.round(s.winRatePct)}% of ${s.total}`)),
  };
}

// What needs someone now, whatever the time picked. Each row is the list it opens.
const NEEDS = [["call_today", isCallTodayEstimate], ["follow_up_overdue", isFollowUpOverdueEstimate, CHART_ALERT], ["going_cold", isGoingColdEstimate]];
function openWords(open) {
  if (!open.length) return "No quotes are open";
  const worth = sum(open, (e) => Number(e.monthlyTotal) || 0);
  const are = open.length === 1 ? "is" : "are";
  return worth ? `${count(open.length, "open quote")} ${are} worth ${money(worth)} a month` : `${count(open.length, "quote")} ${are} open`; // one-time work has no monthly price
}
function openNow({ estimates, truncated, newLeads }, { onList }) {
  const live = estimates.filter((e) => !e.archivedAt);
  const open = live.filter((e) => isSentGroupEstimate({ ...e, _class: classifyEstimateForPipeline(e) })); // what typing "sent" lists
  const needs = NEEDS.map(([list, isOne, color]) => row(list, estimateListWords(list), live.filter((e) => isOne(e)).length, color));
  return {
    say: openWords(open), note: truncated && "Older estimates are not counted",
    rows: [row("new", "New, not contacted", newLeads, CHART_ALERT), ...needs].map((r) => ({ ...r, onPick: () => onList(r.key) })),
  };
}

const CHARTS = [
  ["Won and lost", "estimates accepted declined expired", wonLost],
  ["Value", "money dollars worth", value],
  ["Steps", "funnel leads", steps],
  ["Still waiting", "speed names not answered need today", stillWaiting],
  ["Speed", "time minutes first contact lead", speed],
  ["Office hours", "speed time first contact lead", officeSpeed],
  ["Usual wait", "speed time minutes first contact", usualWait],
  ["Open", "need today", null],
  ["Lost reasons", "why", lostReasons],
  ["Services", "win rate best", services],
];

/** The cards. `charts` and `open` are { value, error }; one not read yet, or not readable, says so on its own cards. */
export const quoteSlides = (charts, open, go) => CHARTS.map(([name, words, build]) => {
  const feed = build ? charts : open;
  if (!feed.value) return { ...blankSlide(name, feed.value, feed.error), words };
  return { name, words, ...(build ? build(feed.value, go) : openNow(feed.value, go)) };
});

const plain = (text) => text.toLowerCase().replace(/[^a-z0-9$%]+/g, " ").trim();
/** Whether every typed word is on the card or is one of its other names. */
export function slideMatches(slide, typed) {
  const text = plain([slide.name, slide.words, slide.say, ...(slide.rows || []).map((r) => r.label)].join(" "));
  return plain(typed).split(" ").every((word) => text.includes(word));
}
