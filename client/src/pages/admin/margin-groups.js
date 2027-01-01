// admin-ui-standard: v1
// Pricing > Margins: one row a service, with its plans and jobs under it. Pure.
import { ENOUGH, row } from "../../components/dashboard/slide-parts";
import { CHART_BAR, CHART_BAR_SOFT } from "../../components/dashboard/chartPrimitives";
import { money } from "./margin-heads";

const FIGURES = ["price", "minutes", "labor", "driveMinutes", "drive", "products", "kept"];
const COUNTS = ["visits", "unbilled", "noProducts", "noTime"];
const total = (list, valueOf) => list.reduce((sum, item) => sum + valueOf(item), 0);

/** The average visit over some plans, each counted by the visits it really had. */
function average(plans, side) {
  const visits = total(plans, ({ made }) => made.visits);
  const figures = Object.fromEntries(FIGURES.map((part) => [part, total(plans, (plan) => plan[side][part] * plan.made.visits) / visits]));
  return { ...figures, marginPct: figures.price > 0 ? (figures.kept / figures.price) * 100 : null };
}

/** The dollars a service kept under its goal on the visits it did, or null: no goal, no visits or nothing short. */
export function shortOf({ should, made }) {
  if (!should || !made?.visits) return null;
  const dollars = (should.kept - made.kept) * made.visits;
  return Math.round(dollars) > 0 ? dollars : null;
}

/** The largest shortfall first. Those with none keep the order of the server. */
const byShort = (services) => [...services].sort((a, b) => (shortOf(b) || 0) - (shortOf(a) || 0));

/** One row for the lines of a service. With no visits nobody knows the mix, and a line with visits and no goal leaves a hole: no goal then. */
function combined(name, lines) {
  const visited = lines.filter(({ made, noPlan }) => made?.visits && !noPlan);
  const missing = visited.find(({ should }) => !should);
  return {
    key: name.toLowerCase(),
    name,
    lines,
    missing: missing && `${missing.name}: ${missing.waiting}`,
    should: visited.length && !missing ? average(visited, "should") : null,
    made: visited.length ? { ...average(visited, "made"), ...Object.fromEntries(COUNTS.map((part) => [part, total(visited, ({ made }) => made[part])])) } : null,
  };
}

/** The rows of the screen. A service with one line is that line, under the name of the service. */
export function marginRows(services) {
  const shown = new Map();
  for (const service of services) shown.set(service.of, [...(shown.get(service.of) || []), service]);
  return byShort([...shown].map(([name, lines]) => (lines.length === 1 ? { ...lines[0], name, single: true } : combined(name, lines))));
}

/** What is inside a row: its plans, its one-time jobs, then visits that are neither. Headings only where it has both. */
export function partsOf({ lines }) {
  const planned = lines.filter(({ noPlan }) => !noPlan);
  const parts = [["Recurring", planned.filter(({ recurring }) => recurring)], ["One-time", planned.filter(({ recurring }) => !recurring)]].filter(([, own]) => own.length);
  return [...parts.map(([title, own]) => [parts.length > 1 && title, byShort(own)]), [null, lines.filter(({ noPlan }) => noPlan)]];
}

// What a visit can lose money on, and the sentence when it is the largest.
const LOSSES = [
  ["price", "Price", (amount) => `Bills are ${amount} under the goal`],
  ["labor", "Time on site", (amount) => `Time on site cost ${amount} more than planned`],
  ["drive", "Driving", (amount) => `Driving cost ${amount} more than planned`],
  ["products", "Products", (amount) => `Products cost ${amount} more than planned`],
  ["rest", "Other costs", (amount) => `Other costs came to ${amount}`],
];

/** Every cost that is not labor, driving or products, so what is shown always adds up to what was kept. */
const rest = ({ price, labor, drive, products, kept }) => price - labor - drive - products - kept;

/** Where the shortfall of a service comes from, the largest part first. What went better than planned is under it with a minus, so the parts add up. Null for a few visits, or with no part worth a dollar. */
export function whyUnder({ should, made }) {
  const short = shortOf({ should, made });
  if (!short || made.visits < ENOUGH) return null;
  const over = (part) => (part === "price" ? should.price - made.price : part === "rest" ? rest(made) - rest(should) : made[part] - should[part]);
  const parts = LOSSES.map(([key, label, say]) => ({ key, label, say, amount: over(key) * made.visits })).filter(({ amount }) => Math.round(amount) !== 0).sort((a, b) => b.amount - a.amount);
  if (!(parts[0]?.amount > 0)) return null; // a shortfall made of parts under a dollar
  return {
    say: parts[0].say(money(parts[0].amount)),
    sub: `What makes up the ${money(short)}`,
    rows: parts.map(({ key, label, amount }) => row(key, label, Math.abs(amount), amount > 0 ? CHART_BAR : CHART_BAR_SOFT, money(amount))),
  };
}
