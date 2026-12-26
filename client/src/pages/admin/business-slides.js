// admin-ui-standard: v1
// The first cards of the Dashboard's Business tab, from GET /admin/dashboard/charts. Pure: no React, no fetches.
import { CHART_BAR, CHART_BAR_SOFT } from "../../components/dashboard/chartPrimitives";
import { ENOUGH, change, pct, row, timeOf } from "../../components/dashboard/slide-parts";
import { blankSlide, money } from "./dashboard/key-numbers";
import { sum } from "./dashboard/money-cards";

// The owner's own office hours are in the cost only from the month they were entered in Settings.
function ownerTimeNote(months) {
  const counted = months.filter((m) => m.ownerTime).length;
  if (counted === months.length) return null;
  return counted ? "Your own office time is counted in some of these months only." : "Your own office time is not counted.";
}

function officeCost({ office }) {
  const months = office.filter((m) => m.perStop !== null);
  if (!months.length) return { say: "Each month is saved after it ends" };
  const [first, last] = [months[0], months.at(-1)];
  return {
    say: `Each stop takes ${money(last.perStop)} of office costs${first === last ? "" : change(Math.round(first.perStop), Math.round(last.perStop), money)}`,
    note: ownerTimeNote(months),
    line: months.map((m) => ({ ...timeOf({ start: m.month }, { unit: "month" }), amount: m.perStop, value: `${money(m.perStop)} a stop, ${m.stops} stops`, text: money(m.perStop) })),
  };
}

function withoutYou({ owner: { owner, other, reason } }) {
  if (reason) return { say: "Your own stops cannot be told apart" };
  const all = owner + other;
  if (!all) return { say: "No stops done yet" };
  const share = pct(other, all);
  return { say: `${share}% of stops are done without you`, whole: all, rows: [row("team", "The team", other, CHART_BAR, `${share}%`), row("owner", "You", owner, CHART_BAR_SOFT, `${100 - share}%`)] };
}

// Compares the first and the last time with enough stops to judge; without two, it says the average of them all.
function stopsAnHour(feed) {
  const buckets = feed.buckets.filter((b) => b.hours > 0);
  if (!buckets.length) return { say: "No hours on stops yet" };
  const rate = (b) => (b.stops / b.hours).toFixed(1);
  const enough = buckets.filter((b) => b.stops >= ENOUGH);
  const all = rate({ stops: sum(buckets, (b) => b.stops), hours: sum(buckets, (b) => b.hours) });
  return {
    say: enough.length > 1 ? `Routes fit ${rate(enough.at(-1))} stops an hour${change(Number(rate(enough[0])), Number(rate(enough.at(-1))), (n) => n.toFixed(1))}` : `Routes fit ${all} stops an hour`,
    unfinished: feed.unfinished && buckets.at(-1) === feed.buckets.at(-1),
    line: buckets.map((b) => ({ ...timeOf(b, feed), amount: b.stops / b.hours, value: `${rate(b)} an hour, ${b.stops} stops`, text: rate(b) })),
  };
}

/** The three cards. A feed not read yet, or not readable, says so on each. */
export const businessSlides = ({ value, error }) => [["Office cost", officeCost], ["Without you", withoutYou], ["Stops an hour", stopsAnHour]]
  .map(([name, build]) => (value ? { name, ...build(value) } : blankSlide(name, value, error)));
