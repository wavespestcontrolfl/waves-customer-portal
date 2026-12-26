// admin-ui-standard: v1
// The cards of the Dashboard tab in Customers, from GET /admin/customers/charts. Pure: no React, no fetches.
import { CHART_BAR, CHART_BAR_SOFT } from "../../components/dashboard/chartPrimitives";
import { pct, row, timeOf } from "../../components/dashboard/slide-parts";
import { blankSlide } from "./dashboard/key-numbers";
import { sum } from "./dashboard/money-cards";

const NO_REASON = "No reason given";

function joinedAndLeft(feed) {
  const [joined, left] = [sum(feed.buckets, (b) => b.joined), sum(feed.buckets, (b) => b.left)];
  if (!joined && !left) return { say: "No plans joined or left yet" };
  const more = `${Math.abs(joined - left)} more plans ${joined > left ? "joined than left" : "left than joined"}`;
  return {
    say: joined === left ? "As many plans joined as left" : more,
    unfinished: feed.unfinished, legend: [["Joined", CHART_BAR], ["Left", CHART_BAR_SOFT]],
    line: feed.buckets.map((b) => ({ ...timeOf(b, feed), amount: b.joined, soft: b.left, value: `${b.joined} joined, ${b.left} left`, text: `${b.joined}` })),
  };
}

function reasonWords(reasons, all) {
  const [first, second] = reasons;
  if (first.label === NO_REASON) return `${pct(first.customers, all)}% left without a reason on file`;
  return first.customers === second?.customers ? "No one reason stands out" : `${first.label} is the top reason plans end`;
}

function whyTheyLeave({ reasons }) {
  if (!reasons.length) return { say: "Nobody left" };
  return {
    say: reasonWords(reasons, sum(reasons, (r) => r.customers)),
    rows: reasons.map(({ label, customers }, i) => row(label, label, customers, i === 0 ? CHART_BAR : CHART_BAR_SOFT)),
  };
}

// Of everyone who joined in the months drawn, not of the last month alone: one month can be a handful of people.
function stillHere({ stayed }) {
  if (!stayed.length) return { say: "Nobody joined 90 days ago yet" };
  const [joined, kept] = [sum(stayed, (m) => m.joined), sum(stayed, (m) => m.kept)];
  return {
    say: `${pct(kept, joined)}% are still here 90 days after joining`,
    line: stayed.map((m) => {
      const { key, name, label } = timeOf({ start: m.month }, { unit: "month" });
      return { key, name: `Joined in ${name}`, label, amount: pct(m.kept, m.joined), value: `${m.kept} of ${m.joined} still here`, text: `${pct(m.kept, m.joined)}%` };
    }),
  };
}

/** The three cards. A feed not read yet, or not readable, says so on each. */
export const customerSlides = ({ value, error }) => [["Joined and left", joinedAndLeft], ["Why they leave", whyTheyLeave], ["Still here", stillHere]]
  .map(([name, build]) => (value ? { name, ...build(value) } : blankSlide(name, value, error)));
