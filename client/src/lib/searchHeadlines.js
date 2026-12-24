// Titles for the search and website charts. How titles work: chartHeadlines.js.
import { STEADY_PCT, changePct, plural } from "./chartHeadlines";

export function visitsTitle({ now, before, days }) {
  const change = changePct(now, before);
  if (change === null) return `Website visits, last ${days} days`;
  if (Math.abs(change) < STEADY_PCT) return `Website visits held steady over the last ${days} days`;
  return `The website had ${Math.abs(change)}% ${change > 0 ? "more" : "fewer"} visits than the ${days} days before`;
}

export function clicksTitle({ first, last, since }) {
  const change = changePct(last, first);
  if (change === null) return `Weekly clicks from Google since ${since}`;
  if (Math.abs(change) < STEADY_PCT) return `Weekly clicks from Google have held steady since ${since}`;
  return `Weekly clicks from Google are ${change > 0 ? "up" : "down"} ${Math.abs(change)}% since ${since}`;
}

export function aiAnswersTitle({ named, leftOut, total }) {
  const answers = named + leftOut;
  if (answers === 0) return `Google shows no AI answer for the ${plural(total, "search", "searches")} we track`;
  if (leftOut > named) return `Google’s AI leaves us out of ${plural(leftOut, "search", "searches")} we track`;
  return `Google’s AI names Waves in ${named} of ${plural(answers, "answer")}`;
}

export function rankingsTitle({ firstPage, total, up, down }) {
  if (down >= 5 && down >= up * 1.5) return `More searches moved down than up on Google this week, ${down} against ${up}`;
  return `We are on Google’s first page for ${firstPage} of ${plural(total, "search", "searches")}`;
}
