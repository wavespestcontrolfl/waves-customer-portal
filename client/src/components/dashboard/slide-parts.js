// admin-ui-standard: v1
// Parts every section's chart cards are made of. Pure: no React, no fetches. A slide's shape is in SliderCard.jsx.
import { formatETDateOnly } from "../../lib/timezone";
import { CHART_BAR } from "./chartPrimitives";

export const ENOUGH = 10; // fewer than this cannot name a winner
export const pct = (part, whole) => (whole > 0 ? Math.round((part / whole) * 100) : 0);
export const row = (key, label, amount, color = CHART_BAR, value = `${amount}`) => ({ key, label, amount, color, value });

export const day = (date, options) => formatETDateOnly(date, { month: "short", day: "numeric", ...options });
function weekName({ start, end }) {
  if (start === end) return day(start);
  return `${day(start)} to ${start.slice(0, 7) === end.slice(0, 7) ? Number(end.slice(8)) : day(end)}`;
}
// A week or a month of the line: what it is called when tapped, and under the chart.
export function timeOf(bucket, { unit, unfinished, buckets }) {
  if (unit === "week") return { key: bucket.start, name: weekName(bucket), label: day(bucket.start) };
  const month = formatETDateOnly(bucket.start, { month: "short" });
  return { key: bucket.start, name: unfinished && bucket === buckets.at(-1) ? `${month} so far` : month, label: formatETDateOnly(bucket.start, { month: "narrow" }) };
}

const whenOf = ({ start }, unit) => (unit === "week" ? `the week of ${day(start)}` : `in ${formatETDateOnly(start, { month: "long" })}`);
/** How many in all, and the week or month with the most: "86 new reviews, the most in November". The last one leads when it is the best. */
export function mostWords({ buckets, unit }, amountOf, noun) {
  const amounts = buckets.map(amountOf);
  const best = Math.max(...amounts);
  const say = (n) => `${n.toLocaleString("en-US")} ${noun}${n === 1 ? "" : "s"}`;
  const all = say(amounts.reduce((a, b) => a + b, 0));
  if (amounts.filter((n) => n === best).length > 1) return all;
  const top = buckets[amounts.indexOf(best)];
  if (top !== buckets.at(-1) || buckets.length === 1) return buckets.length === 1 ? all : `${all}, the most ${whenOf(top, unit)}`;
  return `${say(best)} ${whenOf(top, unit)}, the most of these ${buckets.length} ${unit}s`;
}

export const longMonth = (date) => formatETDateOnly(date, { month: "long" });

/** ", up from $180" after a headline's number, or nothing when the two read the same. */
export function change(before, now, show) {
  if (show(before) === show(now)) return "";
  return `, ${now > before ? "up" : "down"} from ${show(before)}`;
}
