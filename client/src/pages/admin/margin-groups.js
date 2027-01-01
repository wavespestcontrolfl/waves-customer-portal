// admin-ui-standard: v1
// Pricing > Margins: the plans of one service as one row, under Recurring and One-time. Pure.
import { ENOUGH, row } from "../../components/dashboard/slide-parts";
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

/** One row for the plans of a service. With no visits nobody knows the mix, and a plan with visits and no goal leaves a hole: no goal then. */
function combined(name, plans) {
  const visited = plans.filter(({ made }) => made?.visits);
  const missing = visited.find(({ should }) => !should);
  return {
    key: name.toLowerCase(),
    name,
    plans,
    missing: missing && `${missing.name}: ${missing.waiting}`,
    should: visited.length && !missing ? average(visited, "should") : null,
    made: visited.length ? { ...average(visited, "made"), ...Object.fromEntries(COUNTS.map((part) => [part, total(visited, ({ made }) => made[part])])) } : null,
  };
}

/** The rows of the screen, in the order the server gives them. A service with several plans stands where its first plan was. */
export function marginRows(services) {
  const shown = new Map();
  for (const service of services) shown.set(service.of || service.key, [...(shown.get(service.of || service.key) || []), service]);
  return [...shown].map(([name, own]) => ({ recurring: own[0].recurring, ...(own[0].of ? combined(name, own) : own[0]) }));
}

// What a visit can lose money on, and the sentence when it is the largest.
const LOSSES = [
  ["price", "Bills below the goal", (amount) => `Bills are ${amount} under the goal`],
  ["labor", "Time on site", (amount) => `Time on site costs ${amount} more than planned`],
  ["drive", "Driving", (amount) => `Driving costs ${amount} more than planned`],
  ["products", "Products", (amount) => `Products cost ${amount} more than planned`],
  ["rest", "Other costs", (amount) => `Other costs are ${amount} a visit`],
];

/** Every cost that is not labor, driving or products, so what is shown always adds up to what was kept. */
const rest = ({ price, labor, drive, products, kept }) => price - labor - drive - products - kept;

/** Why a service keeps less than its goal, in dollars a visit, the largest first. Null with no goal, few visits or nothing lost. */
export function whyUnder({ should, made }) {
  if (!should || !(made?.visits >= ENOUGH)) return null;
  const over = (part) => (part === "price" ? should.price - made.price : part === "rest" ? rest(made) - rest(should) : made[part] - should[part]);
  const lost = LOSSES.map(([key, label, say]) => ({ key, label, say, amount: over(key) })).filter(({ amount }) => Math.round(amount) > 0).sort((a, b) => b.amount - a.amount);
  if (!lost.length) return null;
  return { say: lost[0].say(money(lost[0].amount)), sub: "Dollars a visit", rows: lost.map(({ key, label, amount }) => row(key, label, amount, undefined, money(amount))) };
}
