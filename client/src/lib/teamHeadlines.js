// Headlines for the social and portal use charts. How they work: chartHeadlines.js.
import { count, soleLeader } from "./chartHeadlines";

// `rows` count posts that were sent or failed; scheduled and draft posts have no result yet.
export function socialHeadline(rows) {
  const failed = rows.reduce((sum, row) => sum + row.failed, 0);
  const tried = rows.reduce((sum, row) => sum + row.posted, failed);
  if (failed === 0) return { figure: count(tried), line: `${tried === 1 ? "post" : "posts"} sent, none failed` };
  const worst = soleLeader(rows, (row) => row.failed);
  const all = failed === 1 ? "" : "all ";
  const where = worst ? `, ${worst.failed === failed ? all : `${worst.failed} `}on ${worst.label}` : "";
  return { figure: count(failed), line: `of ${count(tried)} posts failed${where}`, bad: true };
}

export function usageHeadline({ rows, days, everyone }) {
  const who = everyone ? "the team" : "you";
  const top = soleLeader(rows, (row) => row.days);
  if (!top) return { figure: rows.length, line: `pages ${who} used most in ${days} days` };
  return { figure: top.days, line: `of ${days} days ${who} used ${top.label}` };
}
