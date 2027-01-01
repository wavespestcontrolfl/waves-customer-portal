import { formatMeasuredAmount } from "./mix-amount";

// What to measure a tank product with (owner 2026-12-28: docs/design/decisions/2026-12-28-measure-with.md). Only what the owner has
// shown or named. A dry cup's lines are that product's own weight, so it is never another product's.
const G_PER_OZ = 28.35;
const ounces = (n, unit) => (unit === "g" ? n / G_PER_OZ : n);
const grams = (n, unit) => (unit === "oz" ? n * G_PER_OZ : n);
const said = (n, unit) => `${Number(n.toPrecision(2))} ${unit}`;
const POUR_MAX_FL_OZ = 8; // a truck tank's amount is past any bottle's own measure
const bottle = (words) => ({ n, unit }) => (unit === "fl oz" && n > POUR_MAX_FL_OZ ? null : words);

// The cup starts at 0.17 oz, which is 4 gallons of the lawn mix: a 1 gallon mix is under its lowest line.
const CELSIUS_LOWEST_OZ = 0.17;
const celsius = ({ n, unit }) => (n && ounces(n, unit) < CELSIUS_LOWEST_OZ - 0.001 ? `Gram scale, ${said(grams(n, unit), "g")}` : "Celsius cup");
// Its tube is marked in ounces: 0.075, 0.15 and 0.23.
const blindside = ({ n, unit }) => (unit === "g" ? `Blindside tube, ${said(ounces(n, unit), "oz")}` : "Blindside tube");
const spoons = ({ n, unit }) => {
  if (unit === "fl oz" && n > POUR_MAX_FL_OZ) return null;
  const tsp = unit === "fl oz" && formatMeasuredAmount(n, unit);
  return tsp && tsp.includes("tsp") ? `Marked spoons, ${tsp}` : "Marked spoons";
};

const MEASURES = [
  [/\bcross\s*check\b|\bnavigator\b|\btaurus\b|\btekko pro\b|\bgentrol igr\b/i, bottle("Tip-to-pour bottle")],
  [/\bdemand\b|\bfastcap\b|\bpolyzone\b|\bdipel\b|\bsafari\b/i, bottle("The measure it comes with")],
  [/^celsius\b/i, celsius],
  [/^certainty\b/i, () => "Certainty measure"],
  [/\bantapex\b/i, () => "Antapex cup"],
  [/^blindside\b/i, blindside],
  // Its tube starts at whole ounces and says to weigh for a closer amount; a backpack takes a few grams.
  [/^arena\b/i, () => "Gram scale"],
  [/\bsurfactant\b|\bsurf-ac\b/i, spoons],
];

/** "Add 0.17 oz" of Celsius WG -> "Celsius cup". Null for a product with no known measure. */
export function measureWith(name, amount) {
  const found = MEASURES.find(([match]) => match.test(String(name || "").trim()));
  if (!found || /\d gal\b/.test(amount || "")) return null; // "2 gal + 4 fl oz" is a truck tank's
  // A range is read at its low end, the one a cup's lowest line can miss.
  const [, n, unit] = String(amount || "").match(/(\d*\.?\d+)(?: to [\d.]+)? (fl oz|oz|g)\b/) || [];
  return found[1]({ n: Number(n) || 0, unit });
}
