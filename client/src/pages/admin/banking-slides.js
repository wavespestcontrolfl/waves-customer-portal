// admin-ui-standard: v1
// The cards of the Dashboard tab in Banking, from GET /admin/banking/charts. Pure: no React, no fetches.
import { CHART_BAR, CHART_BAR_SOFT } from "../../components/dashboard/chartPrimitives";
import { pct, row, timeOf } from "../../components/dashboard/slide-parts";
import { blankSlide, money } from "./dashboard/key-numbers";
import { compact, sum } from "./dashboard/money-cards";

const TOP_ROWS = 6;

function inAndOut(feed) {
  if (feed.buckets.every((b) => !b.in && !b.out)) return { say: "No money in or out yet" };
  const net = Math.round(sum(feed.buckets, (b) => b.in - b.out));
  const more = `${money(Math.abs(net))} more ${net > 0 ? "came in than went out" : "went out than came in"}`;
  return {
    say: net === 0 ? "As much came in as went out" : more,
    unfinished: feed.unfinished, legend: [["In", CHART_BAR], ["Out", CHART_BAR_SOFT]],
    line: feed.buckets.map((b) => ({ ...timeOf(b, feed), amount: b.in, soft: b.out, value: `${money(b.in)} in, ${money(b.out)} out`, text: compact(b.in) })),
  };
}

// The biggest categories, Stripe's fees always on their own line, and the rest together at the end.
function spending({ categories, stripeFees }) {
  const all = sum(categories, (c) => c.total) + stripeFees;
  if (all <= 0) return { say: "Nothing spent yet" };
  const line = (label, total, color = CHART_BAR_SOFT) => row(label, label, Math.max(0, total), color, `${money(total)} (${pct(total, all)}%)`);
  const named = categories.filter((c) => c.name && c.total > 0);
  const shown = [...named.slice(0, TOP_ROWS), { name: "Stripe fees", total: stripeFees }].filter((c) => c.total).sort((a, b) => b.total - a.total);
  const none = sum(categories.filter((c) => !c.name), (c) => c.total);
  const rest = all - none - sum(shown, (c) => c.total);
  const [top] = shown;
  const rows = shown.map((c) => line(c.name, c.total, c === top ? CHART_BAR : CHART_BAR_SOFT));
  if (none) rows.push(line("No category yet", none));
  if (Math.round(rest)) rows.push(line("Everything else", rest));
  if (!top || none > top.total) return { say: `${pct(none, all)}% of spending has no category yet`, rows };
  return { say: `${top.name} ${top.name.endsWith("s") ? "take" : "takes"} ${pct(top.total, all)}% of what you spend`, rows };
}

/** The two cards. A feed not read yet, or not readable, says so on each. */
export const bankingSlides = ({ value, error }) => [["In and out", inAndOut], ["Spending", spending]]
  .map(([name, build]) => (value ? { name, ...build(value) } : blankSlide(name, value, error)));
