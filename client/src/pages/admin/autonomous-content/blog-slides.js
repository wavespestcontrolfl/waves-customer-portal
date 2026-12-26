// admin-ui-standard: v1
// The cards of the Impact tab in Blog, from GET /admin/content/charts. Pure: no React, no fetches.
import { CHART_BAR, CHART_BAR_SOFT } from "../../../components/dashboard/chartPrimitives";
import { mostWords, pct, row, timeOf } from "../../../components/dashboard/slide-parts";
import { blankSlide } from "../dashboard/key-numbers";
import { sum } from "../dashboard/money-cards";
import { NO_VERDICT, VERDICTS } from "./verdicts";

const NONE = "No clicks from Google yet";
const count = (n) => n.toLocaleString("en-US");

function clicks(feed) {
  if (!sum(feed.buckets, (b) => b.clicks)) return { say: NONE };
  return {
    say: mostWords(feed, (b) => b.clicks, "click"), unfinished: feed.unfinished,
    line: feed.buckets.map((b) => ({ ...timeOf(b, feed), amount: b.clicks, value: `${count(b.clicks)} clicks`, text: count(b.clicks) })),
  };
}

// The stored verdict weighs position and clicks together, so no word here says a post moved up on Google.
function after({ after: { posts, ...counts } }) {
  if (!posts) return { say: "No posts published yet" };
  const known = Object.keys(VERDICTS).map((key) => row(key, VERDICTS[key].text, counts[key], key === "improved" ? CHART_BAR : CHART_BAR_SOFT));
  return {
    say: `${counts.improved} of ${posts} post${posts === 1 ? "" : "s"} improved`,
    rows: [...known, row("none", NO_VERDICT.text, posts - sum(known, (r) => r.amount), CHART_BAR_SOFT)],
  };
}

function posts({ posts: list, buckets }) {
  if (!list.length) return { say: NONE };
  return {
    say: `The top post brings ${pct(list[0].clicks, sum(buckets, (b) => b.clicks))}% of clicks`,
    rows: list.map((post, i) => row(post.url, post.title, post.clicks, i === 0 ? CHART_BAR : CHART_BAR_SOFT, count(post.clicks))),
  };
}

/** The three cards. A feed not read yet, or not readable, says so on each. */
export const blogSlides = ({ value, error }) => [["Clicks", clicks], ["After publishing", after], ["Posts", posts]]
  .map(([name, build]) => (value ? { name, ...build(value) } : blankSlide(name, value, error)));
