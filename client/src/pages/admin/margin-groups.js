// admin-ui-standard: v1
// Pricing > Margins: one row a service under Recurring or One-time, with its plans under it. Pure.
import { row } from "../../components/dashboard/slide-parts";
import { CHART_BAR, CHART_SUCCESS } from "../../components/dashboard/chartPrimitives";
import { PLENTY, money } from "./margin-heads";

const FIGURES = ["price", "minutes", "labor", "driveMinutes", "drive", "products", "other", "fees", "returnsCost", "kept"];
const COUNTS = ["visits", "unbilled", "noProducts", "noTime"];
const total = (list, valueOf) => list.reduce((sum, item) => sum + valueOf(item), 0);

/** The average visit over some plans, each counted by its visits in `of`: what they made, or what those with a goal made (`planned`). */
function average(plans, side, of = side) {
  const visits = total(plans, (plan) => plan[of].visits);
  const figures = Object.fromEntries(FIGURES.map((part) => [part, total(plans, (plan) => (plan[side][part] || 0) * plan[of].visits) / visits]));
  return { ...figures, marginPct: figures.price > 0 ? (figures.kept / figures.price) * 100 : null };
}

/** Why a row has no margin: nothing was billed, or a cost is on none of its visits. Null when it has one. */
export function lacking({ visits, marginPct, noProducts, noTime }) {
  if (marginPct == null) return "Billed $0";
  if (noProducts === visits) return "No products";
  return noTime === visits ? "No time" : null;
}

/** The dollars the visits with a goal kept under it, or null: no goal, no visits, a cost nobody logged, or nothing short. */
export function shortOf({ should, planned }) {
  if (!should || !planned || /products|time/.test(lacking(planned))) return null;
  const dollars = (should.kept - planned.kept) * planned.visits;
  return Math.round(dollars) > 0 ? dollars : null;
}

const inOrder = (services) => [...services].sort((a, b) => (a.label || a.name).localeCompare(b.label || b.name, "en", { numeric: true }));

const madeBy = (lines, side) => (lines.length ? { ...average(lines, side), ...Object.fromEntries(COUNTS.map((part) => [part, total(lines, (line) => line[side][part])])) } : null);

/** A line whose Actual is of the visits its Target is for. `outside` counts its other visits. With no visit under the target there is none, and Actual is of them all.
 * `every` keeps what all its visits made, for a service that ends up with no target. */
function sameVisits(line) {
  const { should, made, planned = made } = line;
  if (!should || !made?.visits) return { ...line, planned, every: made };
  return planned?.visits ? { ...line, planned, made: planned, every: made, outside: made.visits - planned.visits } : { ...line, should: null, every: made };
}

/** One row for the lines of a service. With a target, both figures are of the visits that have one: a plan with none keeps its visits on its own line.
 * A line that should have a target and lacks one leaves a hole: no target then, and Actual is of every visit. */
function combined(name, lines) {
  const visited = lines.filter(({ made }) => made?.visits);
  const missing = visited.find(({ waiting }) => waiting);
  const aimed = missing ? [] : visited.filter(({ should }) => should);
  const made = aimed.length ? madeBy(aimed, "made") : madeBy(visited, "every");
  return {
    key: name.toLowerCase(),
    name,
    heading: lines[0].heading,
    lines: [...inOrder(visited), ...lines.filter(({ made }) => !made?.visits)].map((line) => ({ ...line, label: labelOf(line) })),
    waiting: missing && `${missing.name}: ${missing.waiting}`,
    should: aimed.length ? average(aimed, "should", "made") : null,
    made,
    planned: madeBy(aimed, "made"),
    outside: aimed.length ? total(visited, (line) => line.made.visits + (line.outside || 0)) - made.visits : 0,
  };
}

/** The total of the rows with visits under a heading, when every visit has a target and no row lacks its products or time. Else null. */
function totalOf(name, rows) {
  const visited = rows.filter(({ made }) => made?.visits);
  return visited.length > 1 && visited.every(({ should, made, outside }) => should && !outside && !/products|time/.test(lacking(made))) ? combined(name, visited) : null;
}

/** The name of a row without the word its heading says: "Recurring pest" is "Pest". */
function labelOf({ name }) {
  const short = name.replace(/^(Recurring|One-time) /, "");
  return short.charAt(0).toUpperCase() + short.slice(1);
}

const HEADINGS = ["Recurring", "One-time", "Other"];
const ALWAYS = ["Lawn", "Lawn fertilization", "Lawn fungus control", "Lawn pest control", "Lawn weed control", "Mosquito", "Pest", "Termite bait stations", "Tree and shrub"]; // a row under each heading we sell it under, visits or not

/** `rows` have visits, `groups` are the headings with theirs (the server names each, margin-rows.js), and `idle` is what nobody had. A service with one line is that line, under the name of the service. */
export function marginRows(services) {
  const byService = new Map(); // Map.groupBy needs iOS 17.4; the app runs on 17.2
  for (const line of services.map(sameVisits)) byService.set(line.of, [...(byService.get(line.of) || []), line]);
  const all = [...byService].map(([name, lines]) => (lines.length === 1 ? { ...lines[0], name, single: true } : combined(name, lines))).map((row) => ({ ...row, label: labelOf(row) }));
  const rows = all.filter(({ made }) => made?.visits);
  const listed = all.filter(({ made, label }) => made?.visits || ALWAYS.includes(label));
  const groups = HEADINGS.map((name) => ({ name, rows: inOrder(listed.filter(({ heading }) => heading === name)) })).filter((group) => group.rows.length);
  return {
    rows,
    groups: groups.map((group) => ({ ...group, total: totalOf(group.name, group.rows) })),
    idle: all.filter((row) => !listed.includes(row)).map((row) => ({ ...row, label: null, idle: true })).sort((a, b) => a.name.localeCompare(b.name)),
  };
}

/** A service whose margin can be judged: plenty of visits, and under a third of them with no product cost or no time. */
const sure = ({ visits, noProducts, noTime }) => visits >= PLENTY && Math.max(noProducts, noTime) * 3 < visits;

/** The services the most dollars below target over the time shown, the largest first. One with few visits is not judged. */
export function underPlan(services, months) {
  const short = services.filter(({ made }) => made && sure(made)).map((service) => ({ ...service, dollars: shortOf(service) })).filter(({ dollars }) => dollars).sort((a, b) => b.dollars - a.dollars).slice(0, 4);
  if (!short.length) return null;
  return {
    say: `${short[0].name} is ${money(short[0].dollars)} below target`,
    sub: `${months} months`,
    rows: short.map(({ key, name, dollars }) => row(key, name, dollars, CHART_BAR, money(dollars))),
  };
}

// What a visit can lose money on: its name, the sentence when it is the largest, and its name when it went better than the target.
const over = (words) => (amount) => `${words} ${amount} over target`;
const LOSSES = [
  ["price", "Revenue", (amount) => `Revenue is ${amount} below target`, "Revenue above target"],
  ["labor", "Labor", over("Labor is"), "Labor saved"],
  ["drive", "Driving", over("Driving is"), "Driving saved"],
  ["products", "Products", over("Products are"), "Products saved"],
  ["fees", "Payment fees", over("Payment fees are"), "Payment fees saved"],
  ["returnsCost", "Callbacks", over("Callbacks are"), "Callbacks saved"],
  ["other", "Other bills", over("Other bills are"), "Other bills saved"],
];

/** Where the shortfall of a service comes from, the largest part first. What went better than the target is under it, green and named as saved. Null with no part worth a dollar. */
export function whyUnder({ should, planned: made }) {
  const short = shortOf({ should, planned: made });
  if (!short) return null;
  const lost = (part) => ((made[part] || 0) - (should[part] || 0)) * (part === "price" ? -1 : 1) * made.visits;
  const parts = LOSSES.map(([key, label, say, saved]) => ({ key, label, say, saved, amount: lost(key) })).sort((a, b) => b.amount - a.amount);
  parts[0].amount += short - total(parts, ({ amount }) => amount); // the cents a visit was rounded by, so the parts add up
  const shown = parts.filter(({ amount }) => Math.round(amount) !== 0);
  if (!(shown[0]?.amount > 0)) return null; // a shortfall made of parts under a dollar
  return {
    say: shown[0].say(money(shown[0].amount)),
    sub: `Shortfall, ${money(short)}`,
    rows: shown.map(({ key, label, saved, amount }) => row(key, amount > 0 ? label : saved, Math.abs(amount), amount > 0 ? CHART_BAR : CHART_SUCCESS, money(Math.abs(amount)))),
  };
}
