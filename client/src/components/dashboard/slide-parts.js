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

export const longMonth = (date) => formatETDateOnly(date, { month: "long" });
/** The one with the most, or nothing when two share it or fewer than two have any. */
export function leader(list, amountOf) {
  const [first, second] = [...list].sort((a, b) => amountOf(b) - amountOf(a));
  return second && amountOf(second) > 0 && amountOf(first) > amountOf(second) ? first : null;
}

// The first week of a period can be up to 10 days. It leads only when it is also ahead for its length.
const longerWeek = ({ start, end }, unit) => (unit === "week" ? Math.max(1, ((Date.parse(end) - Date.parse(start)) / 864e5 + 1) / 7) : 1);
/** The week or month with the most, out of how many: "November brought the most new reviews, 24 of 86". With no such one, how many in all. */
export function mostWords({ buckets, unit }, amountOf, noun) {
  const show = (n) => n.toLocaleString("en-US");
  const all = buckets.reduce((total, b) => total + amountOf(b), 0);
  const top = leader(buckets, amountOf);
  if (!top || leader(buckets, (b) => amountOf(b) / longerWeek(b, unit)) !== top) return `${show(all)} ${noun}${all === 1 ? "" : "s"}`;
  return `${unit === "week" ? `The week of ${day(top.start)}` : longMonth(top.start)} brought the most ${noun}s, ${show(amountOf(top))} of ${show(all)}`;
}

/** ", up from $180" after a headline's number, or nothing when the two read the same. */
export function change(before, now, show) {
  if (show(before) === show(now)) return "";
  return `, ${now > before ? "up" : "down"} from ${show(before)}`;
}
