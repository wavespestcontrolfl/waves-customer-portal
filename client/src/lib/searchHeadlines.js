// Headlines for the search and website charts. How they work: chartHeadlines.js.
import { STEADY_PCT, changePct, count } from "./chartHeadlines";

export function visitsHeadline({ now, before, days }) {
  const change = changePct(now, before);
  const than = `the ${days} days before`;
  const versus = Math.abs(change) < STEADY_PCT ? `level with ${than}` : `${Math.abs(change)}% ${change > 0 ? "more" : "fewer"} than ${than}`;
  return { figure: count(now), line: `in ${days} days${change === null ? "" : `, ${versus}`}` };
}

export function clicksHeadline({ first, last, since }) {
  const change = changePct(last, first);
  const moved = Math.abs(change) < STEADY_PCT ? "level" : `${change > 0 ? "up" : "down"} ${Math.abs(change)}%`;
  return { figure: count(last), line: `in the last 7 days${change === null ? "" : `, ${moved} since ${since}`}` };
}

export function aiAnswersHeadline({ named, leftOut, total }) {
  if (named + leftOut === 0) return { figure: count(total), line: "searches, none with an AI answer" };
  if (leftOut > named) return { figure: count(leftOut), line: `of ${count(named + leftOut)} AI answers leave us out`, bad: true };
  return { figure: count(named), line: `of ${count(named + leftOut)} AI answers name Waves` };
}

export function rankingsHeadline({ firstPage, total, up, down }) {
  if (down >= 5 && down >= up * 1.5) return { figure: count(down), line: `searches moved down this week, ${up} moved up`, bad: true };
  return { figure: count(firstPage), line: `of ${count(total)} searches are on the first page` };
}
