// admin-ui-standard: v1
// The cards of the Dashboard tab in Quotes, from GET /admin/leads/analytics/quotes and the open estimates. Pure: no React,
// no fetches. A slide's shape is in SliderCard.jsx; `words` are what else finds it in the search box.
import { CHART_ALERT, CHART_BAR, CHART_BAR_SOFT } from "../../../components/dashboard/chartPrimitives";
import { formatETDateOnly } from "../../../lib/timezone";
import { blankSlide, money } from "../dashboard/key-numbers";
import { compact, sum } from "../dashboard/money-cards";
import { isCallTodayEstimate } from "@estimate-call-today";
import { isFollowUpOverdueEstimate, isGoingColdEstimate, isSentGroupEstimate } from "../PipelineAnalytics";
import { classifyEstimateForPipeline } from "../EstimatePage";
import { estimateListWords } from "./estimateSearch";

const TOP_ROWS = 6;
const pct = (part, whole) => (whole > 0 ? Math.round((part / whole) * 100) : 0);
const tenth = (n) => Math.round(n * 10) / 10;
const count = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const row = (key, label, amount, color = CHART_BAR, value = `${amount}`) => ({ key, label, amount, color, value });

export function duration(minutes) {
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 1440) return count(tenth(minutes / 60), "hour");
  return count(tenth(minutes / 1440), "day");
}
const shortTime = (minutes) => duration(minutes).replace(/ (m|h|d).*/, "$1");

const day = (date, options) => formatETDateOnly(date, { month: "short", day: "numeric", ...options });
function weekName({ start, end }) {
  if (start === end) return day(start);
  return `${day(start)} to ${start.slice(0, 7) === end.slice(0, 7) ? Number(end.slice(8)) : day(end)}`;
}
// A week or a month of the line: what it is called when tapped, and under the chart.
function timeOf(bucket, { unit, unfinished, buckets }) {
  if (unit === "week") return { key: bucket.start, name: weekName(bucket), label: day(bucket.start) };
  const month = formatETDateOnly(bucket.start, { month: "short" });
  return { key: bucket.start, name: unfinished && bucket === buckets.at(-1) ? `${month} so far` : month, label: formatETDateOnly(bucket.start, { month: "narrow" }) };
}

// Won beside lost over time. `of` is "count" or "value".
function wonAndLost(feed, of, format, text) {
  return {
    unfinished: feed.unfinished, legend: [["Won", CHART_BAR], ["Lost", CHART_ALERT]],
    line: feed.buckets.map((b) => ({ ...timeOf(b, feed), amount: b.won[of], bad: b.lost[of], value: `${format(b.won[of])} won, ${format(b.lost[of])} lost`, text: text(b.won[of]) })),
  };
}
const noneDecided = (feed) => feed.buckets.every((b) => b.won.count + b.lost.count === 0);
function wonLost(feed) {
  if (noneDecided(feed)) return { say: "None won or lost yet" };
  return { say: `${sum(feed.buckets, (b) => b.won.count)} won, ${sum(feed.buckets, (b) => b.lost.count)} lost`, ...wonAndLost(feed, "count", String, String) };
}
function value(feed) {
  if (noneDecided(feed)) return { say: "No dollars won yet" };
  return { say: `${money(sum(feed.buckets, (b) => b.won.value))} won`, ...wonAndLost(feed, "value", money, compact) };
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

// A week or month with no first contact has no point: at zero it would read as an instant answer.
function speed(feed) {
  const known = feed.buckets.filter((b) => b.speed.minutes != null);
  if (!known.length) return { say: "No first contact yet" };
  const [first, now] = [known[0].speed.minutes, known.at(-1).speed.minutes];
  let verb = "takes";
  if (known.length > 1 && first !== now) verb = now < first ? "is down to" : "is up to";
  return {
    say: `First contact ${verb} ${duration(now)}`, unfinished: feed.unfinished && known.length > 1 && known.at(-1) === feed.buckets.at(-1),
    line: known.map((b) => ({ ...timeOf(b, feed), amount: b.speed.minutes, value: duration(b.speed.minutes), text: shortTime(b.speed.minutes) })),
  };
}

// The words for each reason the feed counts. Another code is said in its own words.
const REASONS = {
  price: "Price", competitor: "Went with someone else", diy: "Doing it themselves", not_ready: "Not ready", no_response: "No response", out_of_area: "Outside our area",
  no_need: "No need", other: "Other", none: "No reason given", expired_unviewed: "Never opened", expired_viewed: "Opened, no answer",
  archived_unresolved: "Put away without an answer", declined_by_customer: "Said no online",
};
const reasonWords = (reason) => REASONS[reason] || reason.replace(/_/g, " ");
function lostReasons({ lostReasons: reasons }) {
  const all = sum(reasons, (r) => r.count);
  if (!all) return { say: "Nobody lost" };
  const [top] = reasons;
  return {
    say: { price: "Price loses the most", none: "Most have no reason given" }[top.reason] || `Top reason: ${reasonWords(top.reason)}`,
    rows: reasons.slice(0, TOP_ROWS).map((r) => row(r.reason, reasonWords(r.reason), r.count, r === top ? CHART_BAR : CHART_BAR_SOFT, `${r.count} (${pct(r.count, all)}%)`)),
  };
}

const ENOUGH = 10; // fewer decided estimates than this cannot name a winner
function services({ services: lines }) {
  const shown = lines.slice(0, TOP_ROWS);
  if (!shown.length) return { say: "None won or lost yet" };
  const [best] = shown.filter((s) => s.total >= ENOUGH).sort((a, b) => b.winRatePct - a.winRatePct);
  return {
    say: best ? `${best.label} wins ${Math.round(best.winRatePct)}%` : "Too few to name a winner", whole: 100,
    rows: shown.map((s) => row(s.key, s.label, s.winRatePct, s === best ? CHART_BAR : CHART_BAR_SOFT, `${Math.round(s.winRatePct)}% of ${s.total}`)),
  };
}

// What needs someone now, whatever the time picked. Each row is the list it opens.
const NEEDS = [["call_today", isCallTodayEstimate], ["follow_up_overdue", isFollowUpOverdueEstimate, CHART_ALERT], ["going_cold", isGoingColdEstimate]];
function openNow({ estimates, truncated, newLeads }, onList) {
  const live = estimates.filter((e) => !e.archivedAt);
  const open = live.filter((e) => isSentGroupEstimate({ ...e, _class: classifyEstimateForPipeline(e) })); // what typing "sent" lists
  const needs = NEEDS.map(([list, isOne, color]) => row(list, estimateListWords(list), live.filter((e) => isOne(e)).length, color));
  return {
    say: `${open.length} open now, ${money(sum(open, (e) => Number(e.monthlyTotal) || 0))} a month`, note: truncated && "Older estimates are not counted",
    rows: [row("new", "New, not contacted", newLeads, CHART_ALERT), ...needs].map((r) => ({ ...r, onPick: () => onList(r.key) })),
  };
}

const CHARTS = [
  ["Won and lost", "estimates accepted declined expired", wonLost],
  ["Value", "money dollars worth", value],
  ["Steps", "funnel leads", steps],
  ["Speed", "time minutes", speed],
  ["Open", "need today", null],
  ["Lost reasons", "why", lostReasons],
  ["Services", "win rate best", services],
];

/** The seven cards. `charts` and `open` are { value, error }; one not read yet, or not readable, says so on its own cards. */
export const quoteSlides = (charts, open, onList) => CHARTS.map(([name, words, build]) => {
  const feed = build ? charts : open;
  if (!feed.value) return { ...blankSlide(name, feed.value, feed.error), words };
  return { name, words, ...(build ? build(feed.value) : openNow(feed.value, onList)) };
});

const plain = (text) => text.toLowerCase().replace(/[^a-z0-9$%]+/g, " ").trim();
/** Whether every typed word is on the card or is one of its other names. */
export function slideMatches(slide, typed) {
  const text = plain([slide.name, slide.words, slide.say, ...(slide.rows || []).map((r) => r.label)].join(" "));
  return plain(typed).split(" ").every((word) => text.includes(word));
}
