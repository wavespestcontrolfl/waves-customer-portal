// Headlines for the search and website charts. How they work: chartHeadlines.js.
import { STEADY_PCT, changePct, count } from "./chartHeadlines";

const movedWords = (what, change) => (Math.abs(change) < STEADY_PCT ? `${what} held steady` : `${what} are ${change > 0 ? "up" : "down"} ${Math.abs(change)}%`);

export function visitsHeadline({ now, before, days }) {
  const change = changePct(now, before);
  if (change === null) return { say: "Website visits", sub: `Last ${days} days and the ${days} days before` };
  return { say: movedWords("Website visits", change), sub: `${count(now)} in ${days} days vs the ${days} days before` };
}

export function clicksHeadline({ first, last, since }) {
  const change = changePct(last, first);
  const sub = `Clicks by week since ${since}`;
  if (change === null) return { say: "Google clicks", sub: `${sub}, latest ${count(last)}` };
  return { say: movedWords("Google clicks", change), sub: `${sub}, latest ${count(last)}` };
}

// Fewer answers than this is too few to say "most".
const FEW_ANSWERS = 5;

// `named` and `leftOut` count the answers whose sources were read. With none read, the one fact known is
// how many of the searches that were checked show an answer at all.
export function aiAnswersHeadline({ named, leftOut, shown = 0, checked = 0 }) {
  const about = "AI answers in Google";
  const read = named + leftOut;
  if (read === 0) return { say: `${count(shown)} of ${count(checked)} searches show an AI answer`, sub: about };
  if (read < FEW_ANSWERS) {
    const bad = leftOut > named;
    return { say: `${bad ? leftOut : named} of ${read} AI answers ${bad ? "leave us out" : "name Waves"}`, sub: about, bad };
  }
  if (leftOut > named) return { say: "Most AI answers leave us out", sub: `${about}, ${count(leftOut)} of the ${count(read)} we read`, bad: true };
  return { say: named === leftOut ? "Half of AI answers name Waves" : "Most AI answers name Waves", sub: `${about}, ${count(named)} of the ${count(read)} we read` };
}

export function rankingsHeadline({ firstPage, total, up, down }) {
  if (down >= 5 && down >= up * 1.5) return { say: "More searches fell than rose", sub: `Google rankings, ${count(down)} down and ${count(up)} up this week`, bad: true };
  return { say: `${count(firstPage)} of ${count(total)} searches are on page one`, sub: "Google rankings by search" };
}

// `first` and `last` are the oldest and newest link counts on the line.
export function linksHeadline({ first, last, since }) {
  const change = changePct(last, first);
  const sub = `Links to our site since ${since}`;
  if (change !== null) return { say: movedWords("Links", change), sub };
  return { say: first === last ? `Links held at ${count(last)}` : `Links went from ${count(first)} to ${count(last)}`, sub };
}
