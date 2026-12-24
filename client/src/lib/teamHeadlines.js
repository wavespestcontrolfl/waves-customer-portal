// Headlines for the social and portal use charts. How they work: chartHeadlines.js.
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
