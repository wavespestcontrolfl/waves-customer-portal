// admin-ui-standard: v1
// Pricing > Margins: one row a service, with its plans under it. Pure.
import { row } from "../../components/dashboard/slide-parts";
import { CHART_BAR, CHART_BAR_SOFT } from "../../components/dashboard/chartPrimitives";
import { money } from "./margin-heads";

const FIGURES = ["price", "minutes", "labor", "driveMinutes", "drive", "products", "kept"];
const COUNTS = ["visits", "unbilled", "noProducts", "noTime"];
const total = (list, valueOf) => list.reduce((sum, item) => sum + valueOf(item), 0);

/** The average visit over some plans, each counted by its visits in `of`: what they made, or what those with a goal made (`planned`). */
function average(plans, side, of = side) {
  const visits = total(plans, (plan) => plan[of].visits);
  const figures = Object.fromEntries(FIGURES.map((part) => [part, total(plans, (plan) => plan[side][part] * plan[of].visits) / visits]));
  return { ...figures, marginPct: figures.price > 0 ? (figures.kept / figures.price) * 100 : null };
}

/** Why a row has no margin: nothing was billed, or a cost is on none of its visits. Null when it has one. */
export function lacking({ visits, marginPct, noProducts, noTime }) {
  if (marginPct == null) return "No bill";
  if (noProducts === visits) return "No products";
  return noTime === visits ? "No time" : null;
}

/** The dollars the visits with a goal kept under it, or null: no goal, no visits, a cost nobody logged, or nothing short. */
export function shortOf({ should, planned }) {
  if (!should || !planned || /products|time/.test(lacking(planned))) return null;
  const dollars = (should.kept - planned.kept) * planned.visits;
  return Math.round(dollars) > 0 ? dollars : null;
}

/** What the visits kept together. */
export const keptOf = ({ made }) => made.kept * made.visits;

/** The largest shortfall first, then those that met their goal, then those with none by what they kept. */
const inOrder = (services) => [...services].sort((a, b) => Boolean(b.should) - Boolean(a.should) || (shortOf(b) || 0) - (shortOf(a) || 0) || keptOf(b) - keptOf(a));

const madeBy = (lines, side) => (lines.length ? { ...average(lines, side), ...Object.fromEntries(COUNTS.map((part) => [part, total(lines, (line) => line[side][part])])) } : null);

/** One row for the lines of a service. Made counts every visit, Should only the visits with a goal: `planned` is what those made.
 * A line that should have a goal and lacks one leaves a hole: no goal then. */
function combined(name, lines) {
  const visited = lines.filter(({ made }) => made?.visits);
  const aimed = visited.filter(({ should, planned }) => should && planned);
  const missing = visited.find(({ waiting }) => waiting);
  return {
    key: name.toLowerCase(),
    name,
    lines: [...inOrder(visited), ...lines.filter(({ made }) => !made?.visits)],
    waiting: missing && `${missing.name}: ${missing.waiting}`,
    should: aimed.length && !missing ? average(aimed, "should", "planned") : null,
    made: madeBy(visited, "made"),
    planned: madeBy(aimed, "planned"),
  };
}

/** The rows of the screen, and the services with no visit, by name. A line says what its visits with a goal made where that is not all of them. A service with one line is that line, under the name of the service. */
export function marginRows(services) {
  const byService = new Map();
  for (const line of services) byService.set(line.of, [...(byService.get(line.of) || []), { planned: line.made, ...line }]);
  const all = [...byService].map(([name, lines]) => (lines.length === 1 ? { ...lines[0], name, single: true } : combined(name, lines)));
  return { rows: inOrder(all.filter(({ made }) => made?.visits)), idle: all.filter(({ made }) => !made?.visits).map((service) => ({ ...service, idle: true })).sort((a, b) => a.name.localeCompare(b.name)) };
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

/** Where the shortfall of a service comes from, the largest part first. What went better than planned is under it with a minus, so the parts add up. Null with no part worth a dollar. */
export function whyUnder({ should, planned: made }) {
  const short = shortOf({ should, planned: made });
  if (!short) return null;
  const over = (part) => (part === "price" ? should.price - made.price : part === "rest" ? rest(made) - rest(should) : made[part] - should[part]);
  const parts = LOSSES.map(([key, label, say]) => ({ key, label, say, amount: over(key) * made.visits })).filter(({ amount }) => Math.round(amount) !== 0).sort((a, b) => b.amount - a.amount);
  if (!(parts[0]?.amount > 0)) return null; // a shortfall made of parts under a dollar
  return {
    say: parts[0].say(money(parts[0].amount)),
    sub: `What makes up the ${money(short)}`,
    rows: parts.map(({ key, label, amount }) => row(key, label, Math.abs(amount), amount > 0 ? CHART_BAR : CHART_BAR_SOFT, money(amount))),
  };
}
