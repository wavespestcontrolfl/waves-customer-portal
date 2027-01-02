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

const NO_FIGURE = { value: "no figure", text: "no figure" };
// From the first to the last one with a figure. One without, in between, stays as a gap in the line.
const span = (list, has) => list.slice(list.findIndex(has), list.findLastIndex(has) + 1);

function officeCost({ office }) {
  const saved = (m) => m.perStop !== null;
  const months = office.filter(saved);
  if (!months.length) return null;
  const [first, last] = [months[0], months.at(-1)];
  return {
    say: `Each stop takes ${money(last.perStop)} of office costs${first.ownerTime !== last.ownerTime ? "" : change(Math.round(first.perStop), Math.round(last.perStop), money)}`,
    note: ownerTimeNote(months),
    line: span(office, saved).map((m) => ({ ...timeOf({ start: m.month }, { unit: "month" }), amount: m.perStop, ...(saved(m) ? { value: `${money(m.perStop)} a stop, ${m.stops} stops`, text: money(m.perStop) } : NO_FIGURE) })),
  };
}

function withoutYou({ owner: { owner, other, reason } }) {
  const all = owner + other;
  if (reason || !all) return null;
  const share = pct(other, all);
  return { say: `${share}% of stops are done without you`, whole: all, rows: [row("team", "The team", other, CHART_BAR, `${share}%`), row("owner", "You", owner, CHART_BAR_SOFT, `${100 - share}%`)] };
}

// A visit's minutes are saved with it, and the standard for most services changed up to this day, so an hour from before it is
// not the same hour. Weeks and months from then on are compared; older ones only make an average.
const SAME_MINUTES_FROM = "2027-01-01";

// Compares the first and the last time with enough stops to judge, never one still running; without two, it says the average of
// them all.
function stopsAnHour(feed) {
  const worked = (b) => b.hours > 0;
  const known = feed.buckets.filter(worked);
  if (!known.length) return null;
  const later = feed.buckets.filter((b) => b.start >= SAME_MINUTES_FROM);
  const buckets = later.some(worked) ? later.filter(worked) : known;
  const rate = (b) => (b.stops / b.hours).toFixed(1);
  const all = { stops: sum(buckets, (b) => b.stops), hours: sum(buckets, (b) => b.hours) };
  const running = feed.unfinished && feed.buckets.at(-1);
  const judged = later.filter((b) => b.stops >= ENOUGH && worked(b) && b !== running);
  const points = span(later, worked).map((b) => ({ ...timeOf(b, feed), ...(worked(b) ? { amount: b.stops / b.hours, value: `${rate(b)} an hour, ${b.stops} stops`, text: rate(b) } : { amount: null, ...NO_FIGURE }) }));
  return {
    say: judged.length > 1 ? `Routes fit ${rate(judged.at(-1))} stops an hour${change(Number(rate(judged[0])), Number(rate(judged.at(-1))), (n) => n.toFixed(1))}` : `Routes fit ${rate(all)} stops an hour`,
    ...(points.length > 1
      ? { line: points, unfinished: running && worked(running) }
      : { note: `${all.stops} stops in ${Math.round(all.hours)}h`, rows: [row("all", "Stops an hour", all.stops / all.hours, CHART_BAR, rate(all))] }),
  };
}

const CARDS = [["Office cost", officeCost], ["Without you", withoutYou], ["Stops an hour", stopsAnHour]];

/** The three cards, without any that have nothing to show. A feed that could not be read has none: the tab says so once. */
export function businessSlides({ value, error }) {
  if (error && !value) return [];
  if (!value) return CARDS.map(([name]) => blankSlide(name, value));
  return CARDS.map(([name, build]) => ({ name, card: build(value) })).filter(({ card }) => card).map(({ name, card }) => ({ name, ...card }));
}
