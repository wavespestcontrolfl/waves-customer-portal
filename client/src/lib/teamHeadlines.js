// Titles for the social, AI agent and portal use charts. How titles work: chartHeadlines.js.
import { MIN_BASE, STEADY_PCT, dollars, plural, soleLeader } from "./chartHeadlines";

export function socialTitle(rows) {
  const failed = rows.reduce((sum, row) => sum + row.failed, 0);
  if (failed === 0) return "No social posts failed";
  const worst = soleLeader(rows, (row) => row.failed);
  if (!worst) return `${plural(failed, "social post")} failed`;
  if (worst.failed === failed) return `${worst.label} has ${failed === 1 ? "our only failed post" : `all ${failed} failed posts`}`;
  return `${worst.label} has ${worst.failed} of our ${failed} failed posts`;
}

// A cost or `perCall` of null means some calls have no known price, so nothing is said about cost.
export function agentsTitle({ rows, costed }) {
  const calls = rows.reduce((sum, row) => sum + row.calls, 0);
  const judged = rows.filter((row) => row.calls >= MIN_BASE);
  const worst = soleLeader(judged, (row) => row.errorPct || 0);
  if (worst && worst.errorPct >= STEADY_PCT) {
    const dearest = costed && judged.every((row) => row.perCall != null) && soleLeader(judged, (row) => row.perCall);
    return dearest === worst
      ? `${worst.label} costs the most per call and has the highest error rate`
      : `${worst.label} has the highest error rate, ${worst.errorPct}% of its calls`;
  }
  const cost = costed && rows.every((row) => row.cost != null) ? rows.reduce((sum, row) => sum + row.cost, 0) : 0;
  return `AI agents handled ${plural(calls, "call")}${cost >= 1 ? ` for ${dollars(cost)}` : ""}`;
}

export function usageTitle({ rows, days, everyone }) {
  const top = soleLeader(rows, (row) => row.days);
  if (!top) return `Pages ${everyone ? "the team" : "you"} opened in the last ${days} days`;
  return `${everyone ? "The team" : "You"} used ${top.label} on ${top.days} of the last ${days} days`;
}
