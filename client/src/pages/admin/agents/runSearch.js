import { etDateString } from "../../../lib/timezone";
import { takePeriod, taker } from "./agentSearch";

// The Runs search box: a period ("7 days", "yesterday"), a status ("failed", "waiting") and any other words, which must
// all be in the run's title, agent or subtitle. It replaces the status and period buttons
// (docs/design/decisions/2026-12-24-search-replaces-filters.md).

const MAX_DAYS = 14; // as far back as the feed reads (server/services/agent-activity.js)
const DAY_MS = 86_400_000;

// "Failed" also finds blocked runs: both are stuck. A bare "review" stays a word, because runs are named after reviews.
const STATUSES = [
  [["failed", "blocked", "awaiting_review"], /\bneeds? attention\b/],
  [["awaiting_review"], /\b(awaiting|waiting)( (for|on))?( (me|review))?\b|\bneeds? (me|review)\b/],
  [["failed", "blocked"], /\b(failed|failing|errors?|broken)\b/],
  [["blocked"], /\bblocked\b/],
  [["running"], /\brunning\b/],
  [["completed"], /\b(completed?|finished|done)\b/],
  [["skipped"], /\bskipped\b/],
];

// { hours to read, the label over the runs, and the ET day to keep when one was named }
function windowOf(period, hours) {
  if (hours) return { hours, label: `Last ${hours} hours`, daysAgo: null };
  if (!period) return { hours: 24, label: "Last 24 hours", daysAgo: null };
  // An hour over: the day the clocks go back has 25. runMatches then keeps the ET day alone.
  if (period.skip) return { hours: 49, label: "Yesterday", daysAgo: 1 };
  if (period.days === 0) return { hours: 25, label: "Today", daysAgo: 0 };
  const days = Math.min(MAX_DAYS, period.days);
  return { hours: days * 24, label: `Last ${days} days`, daysAgo: null };
}

export function readRunSearch(text) {
  const { take, rest } = taker(text);
  const typedHours = take(/\b(?:last |past )?(\d+) ?(?:hours?|hrs?|h)\b/);
  const hours = typedHours && Math.min(MAX_DAYS * 24, Math.max(1, Number(typedHours[1])));
  const window = windowOf(takePeriod(take), hours);
  const statuses = STATUSES.filter(([, re]) => take(re)).flatMap(([keys]) => keys);
  const words = rest().replace(/\b(at|for|in|on|by|the|over|of|runs?)\b/g, " ").split(/\s+/).filter(Boolean);
  return { ...window, statuses, words };
}

// Yesterday in ET, also on the days the clocks change: noon UTC is the same ET day all year.
function etDay(daysAgo, now) {
  return new Date(Date.parse(`${etDateString(now)}T12:00:00Z`) - daysAgo * DAY_MS).toISOString().slice(0, 10);
}

export function runMatches(run, ask, now = new Date()) {
  const text = [run.title, run.agent, run.subtitle].filter(Boolean).join(" ").toLowerCase();
  const at = run.eventAt || run.startedAt;
  return (ask.statuses.length === 0 || ask.statuses.includes(run.status))
    && ask.words.every((word) => text.includes(word))
    && (ask.daysAgo === null || (!!at && etDateString(new Date(at)) === etDay(ask.daysAgo, now)));
}
