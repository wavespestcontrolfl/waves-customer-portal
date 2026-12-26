// What the Mix pop-up offers for a product, and what the amount depends on. `lines` are the service lines it was opened for; none
// means any.
import { computeSiteMix } from "../../lib/product-use-rates";

/** A product's reviewed uses. A granule that has none, but is on the spreader chart, is offered at the chart's rates. */
export function usesOf(product) {
  if (product.useSiteRates?.length) return product.useSiteRates;
  return (product.spreader?.rows || []).map(({ lbPer1000 }) => ({
    site: `chart-${lbPer1000}`, siteLabel: `${lbPer1000} lb per 1,000 sq ft`, serviceLines: ["lawn"], chart: true,
    basis: "per_1000", unit: "lb", defaultRate: lbPer1000,
  }));
}

/** A product with no line of its own ("general") is for any. */
export const fits = (use, lines) => !lines.length || use.serviceLines?.some((line) => line === "general" || lines.includes(line));

/** The use to open with, the first line first. None: a rate for another service shows only once it is picked. */
export const firstUse = (uses, lines) => lines.map((line) => uses.find(({ serviceLines }) => serviceLines?.includes(line))).find(Boolean)
  || uses.find((use) => fits(use, lines));

/** [heading, products], in the order of the list: for these lines, for another one, and with no rate on file. */
export function groupProducts(products, lines) {
  const groups = { "": [], "Other services": [], "No rate on file": [] };
  for (const product of products) {
    const uses = usesOf(product);
    if (!uses.length) groups["No rate on file"].push(product);
    else groups[uses.some((use) => fits(use, lines)) ? "" : "Other services"].push(product);
  }
  return Object.entries(groups);
}

const SIZES = { per_100_bed: "bedSqft", per_dbh_in: "dbhIn", per_shrub_ft: "shrubHeightFt", direct: "" };
/** The size to ask for, by the name computeSiteMix gives it. Something ready to use needs none. */
export function sizeOf({ basis, unit, carrierGalPer1000 }) {
  if (basis === "per_1000" && /^lbs?$/i.test(unit) && !carrierGalPer1000) return "sqft";
  return SIZES[basis] ?? "gallons";
}
/** A rate per 1,000 sq ft in a tank also depends on the water put on that area. */
export const byWater = (use) => use.basis === "per_1000" && sizeOf(use) === "gallons";

/** Whether there is a rate to change: a chart's rate is picked, and something put down as it is may have no dose. */
export const hasRate = (use) => !use.chart && (sizeOf(use) !== "" || use.defaultRate > 0);

/** A number with its unit: 1 block, not 1 blocks. */
export const counted = (number, unit) => `${number} ${Number(number) === 1 ? unit.replace(/s$/, "") : unit}`;

const ACRE = 43560;
/** A pest's rate per gallon, moved to stay inside the label's amount per acre for the area it covers. In mL. */
export function acreMix({ defaultRate, perAcre }, gallons, covers) {
  if (!(Number(gallons) > 0) || !(Number(covers) > 0)) return {};
  const label = defaultRate * Number(gallons);
  const acres = Number(covers) / ACRE;
  const amount = Math.min(Math.max(label, perAcre.min * acres), perAcre.max * acres);
  const limit = (amount < label && "Most the label allows per acre") || (amount > label && "Least the label allows per acre");
  return { formatted: `${Math.round(amount * 100) / 100} mL`, ...(limit && { limit }) };
}

/** The amount, once every number it needs is there. */
export function mixOf({ product, use, rate, carrier, sizes }) {
  const size = sizeOf(use);
  if (!size && !hasRate(use)) return { formatted: "Ready to use" };
  if (!size) return Number(rate) > 0 ? { formatted: counted(rate, use.unit) } : {};
  const needed = [rate, sizes[size], byWater(use) ? carrier : 1];
  if (!needed.every((typed) => Number(typed) > 0)) return {};
  if (use.unit === "mL") return { formatted: `${Math.round((rate / carrier) * sizes[size] * 10) / 10} mL`, coverageSqft: Math.round((sizes[size] / carrier) * 1000) };
  return computeSiteMix({ product, site: use, rate, carrier, [size]: Number(sizes[size]) });
}

/** The label's limits for a rate, and what is wrong with this one. */
export function rateLimits({ rateMin, rateMax }, rate) {
  if (!(rateMax > 0)) return {};
  const help = rateMin !== rateMax && `Label ${rateMin > 0 ? `${rateMin} to ` : ""}${rateMax}`; // a fixed rate is said once
  if (rate > rateMax + 1e-6) return { help, error: "Above the label" };
  return { help, error: rate > 0 && rate < rateMin - 1e-6 && "Below the label" };
}

/** The spreader chart's row for this rate, within 3 percent of it. */
export function dialFor(rows, rate) {
  const off = (row) => Math.abs(row.lbPer1000 - rate) / row.lbPer1000;
  const [near] = [...rows].sort((a, b) => off(a) - off(b));
  return near && off(near) <= 0.03 + 1e-9 ? near : null;
}

/** Why a granule has no dial number. */
export const noDial = (spreader) => spreader?.noNumber?.reason || spreader?.weighTestOnly?.reason;
