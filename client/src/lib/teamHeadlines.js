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
  const top = soleLeader(rows, (row) => row.days);
  const page = top ? top.label : `${everyone ? "its" : "your"} top pages`;
  return { figure: Math.max(0, ...rows.map((row) => row.days)), line: `of ${days} days ${everyone ? "the team" : "you"} used ${page}` };
}
