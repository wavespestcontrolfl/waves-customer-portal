// Headlines for the social and portal use charts. How they work: chartHeadlines.js.
import { leader } from "../components/dashboard/slide-parts";
import { count, soleLeader } from "./chartHeadlines";

// `rows` count posts that were sent or failed; scheduled and draft posts have no result yet.
export function socialHeadline(rows) {
  const failed = rows.reduce((sum, row) => sum + row.failed, 0);
  const tried = rows.reduce((sum, row) => sum + row.posted, failed);
  const about = "Social posts by place";
  if (tried === 0) return { say: "No posts sent yet", sub: about };
  if (failed === 0) return { say: "No posts failed", sub: `${about}, ${count(tried)} sent` };
  const worst = soleLeader(rows, (row) => row.failed);
  const share = worst?.failed === failed ? "all the" : "the most";
  const has = failed === 1 ? "the only failed post" : `${share} failed posts`;
  const say = worst ? `${worst.label} has ${has}` : "Some posts failed";
  return { say, sub: `${about}, ${count(failed)} of ${count(tried)} failed`, bad: true };
}

export function weeklyPostsHeadline({ places, total, since }) {
  const top = soleLeader(places, (place) => place.posts);
  return { say: top ? `${top.label} gets the most posts` : `${count(total)} ${total === 1 ? "post" : "posts"} sent`, sub: `Posts each week by place, ${count(total)} since ${since}` };
}

export function usageHeadline({ rows, days, everyone }) {
  const top = soleLeader(rows, (row) => row.days);
  const who = everyone ? "The team opens" : "You open";
  return { say: top ? `${who} ${top.label} the most` : `${who} several pages equally`, sub: `Most used pages, days opened in the last ${days}` };
}

// CSR Coach: why calls were lost.
const LOSS_LABELS = {
  bad_lead: "Bad leads (CSR couldn't save)",
  csr_missed_script: "CSR missed script",
  pricing: "Price objection unhandled",
  no_availability: "No availability",
  customer_shopping: "Customer shopping",
  after_hours: "After hours",
  no_answer: "No answer",
};

// A tie, or fewer than five lost calls, names no reason.
export function lostCallsHeadline(reasons = []) {
  const sub = "Lost calls by reason, last 30 days";
  if (reasons.length === 0) return { say: "No reasons recorded for lost calls", sub };
  const top = soleLeader(reasons, (r) => r.count);
  if (!top || reasons.reduce((sum, r) => sum + r.count, 0) < 5) return { say: "Why calls were lost", sub };
  return { say: `Top reason for a lost call: ${LOSS_LABELS[top.reason] || top.reason}, ${top.pct}%`, sub };
}

export const lostCallRows = (reasons = []) => reasons.map((r) => ({ key: r.reason, label: LOSS_LABELS[r.reason] || r.reason, amount: r.count, value: `${r.pct}%` }));

export function workloadHeadline(rows, month) {
  const name = "Tech workload";
  const top = leader(rows, (row) => row.amount);
  return top ? { say: `${top.label} has the most visits, ${count(top.amount)}`, sub: `${name}, ${month}` } : { say: name, sub: month };
}

export function payoutHeadline(rows) {
  const name = "Leaderboard";
  const top = leader(rows, (row) => row.amount);
  return top ? { say: `${top.label} earned the most, ${top.value}`, sub: name } : { say: name };
}

const JOB_TIME_TARGET = 70;
export function utilizationWords(latest) {
  const share = Math.round(latest);
  const side = share === JOB_TIME_TARGET ? "right at" : share > JOB_TIME_TARGET ? "above" : "below";
  return `Utilization was ${share}% in the latest week, ${side} the ${JOB_TIME_TARGET}% target`;
}
