// admin-ui-standard: v1
// The cards of the Dashboard tab in Equipment, from GET /admin/equipment-maintenance/charts. Pure: no React, no fetches.
import { CHART_BAR, CHART_BAR_SOFT } from "../../components/dashboard/chartPrimitives";
import { change, longMonth, row, timeOf } from "../../components/dashboard/slide-parts";
import { blankSlide, money } from "./dashboard/key-numbers";
import { compact, sum } from "./dashboard/money-cards";

const DAYS_A_MONTH = 365 / 12;
const TOP = 6;

// Two months that ended are compared. Weeks, or one month alone, give the total.
function repairWords({ unit, unfinished }, buckets) {
  const ended = unfinished ? buckets.slice(0, -1) : buckets;
  if (unit === "week" || ended.length < 2) return `Repairs cost ${money(sum(buckets, (b) => b.repairs))}`;
  const [first, last] = [ended[0], ended.at(-1)];
  return `Repairs cost ${money(last.repairs)} in ${longMonth(last.start)}${change(first.repairs, last.repairs, money)}`;
}

// The line starts with the first repair written down: before it nobody kept a record, so a zero would be a guess.
function repairs(feed) {
  const first = feed.buckets.findIndex((b) => b.repairs > 0);
  if (first < 0) return { say: "No repairs written down" };
  const buckets = feed.buckets.slice(first);
  return {
    say: repairWords(feed, buckets), unfinished: feed.unfinished,
    line: buckets.map((b) => ({ ...timeOf(b, feed), amount: b.repairs, value: money(b.repairs), text: compact(b.repairs) })),
  };
}

const leads = (items, key) => (items.length === 1 || items[0][key] > items[1][key]);
const colorOf = (i, leader) => (i === 0 && leader ? CHART_BAR : CHART_BAR_SOFT);

function cost({ items, buckets }) {
  if (!items.length) return { say: "No repairs or fuel written down" };
  const days = Math.round((new Date(buckets.at(-1).end) - new Date(buckets[0].start)) / 86400000) + 1;
  const months = Math.max(1, days / DAYS_A_MONTH);
  const shown = months >= 1.5 ? (amount) => `${money(amount / months)} a month` : money;
  const leader = leads(items, "cost");
  const rest = items.slice(TOP);
  return {
    say: leader ? `${items[0].name} costs the most to keep running` : "No one item costs the most to run",
    rows: [
      ...items.slice(0, TOP).map((item, i) => row(item.id, item.name, item.cost, colorOf(i, leader), shown(item.cost))),
      ...(rest.length ? [row("rest", "Everything else", sum(rest, (item) => item.cost), CHART_BAR_SOFT, shown(sum(rest, (item) => item.cost)))] : []),
    ],
  };
}

const hoursText = (hours) => `${hours < 10 ? Number(hours.toFixed(1)) : Math.round(hours).toLocaleString("en-US")} ${hours === 1 ? "hour" : "hours"}`;

function downTime({ down }) {
  if (!down.length) return { say: "Nothing was down" };
  const leader = leads(down, "hours");
  return {
    say: leader ? `${down[0].name} was down the longest` : "No one item was down the longest",
    rows: down.slice(0, TOP).map((item, i) => row(item.id, item.name, item.hours, colorOf(i, leader), `${hoursText(item.hours)}${item.still_down ? ", still down" : ""}`)),
  };
}

/** The three cards. A feed not read yet, or not readable, says so on each. */
export const equipmentSlides = ({ value, error }) => [["Repairs", repairs], ["Cost", cost], ["Down time", downTime]]
  .map(([name, build]) => (value ? { name, ...build(value) } : blankSlide(name, value, error)));
