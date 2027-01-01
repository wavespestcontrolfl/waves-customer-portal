import { houseMixKey } from "./fast-complete-dosage";
import { taurusLeftOutLine } from "./taurus-yearly-limit";
import { formatFlOzRange } from "./mix-amount";
import { TARGET_GAL_PER_1000, flOzIn, pestHomeSize, pestTanks, tankFills } from "./pest-tanks";

const CROSSCHECK_LOW_PER_1000 = 0.33; // label (EPA 10404-120), outside perimeter: 0.33 to 1 fl oz per 1,000 sq ft
/** The Crosscheck band's rates: the house mix is the high one, as close to the label's most as this sprayer goes. */
function crosscheckSteps(perGal, galPer1000) {
  const low = CROSSCHECK_LOW_PER_1000 / galPer1000;
  return low < perGal ? [{ label: "Low", perGal: low }, { label: "Medium", perGal: (low + perGal) / 2 }, { label: "High", perGal }] : null;
}

const isTaurus = (row) => houseMixKey(row.product) === "taurus";
// The card's rows when it is the whole house mix, else null: the ant, tick and fire ant cards use these products at other rates.
function houseMixOf(card) {
  if (card?.serviceLine !== "pest") return null;
  const mix = (card.protocol?.procedure?.mixRates || []).filter((row) => row.perGallon?.amount > 0 && houseMixKey(row.product));
  return new Set(mix.map((row) => houseMixKey(row.product))).size < 3 ? null : mix;
}
// One strength (owner 2027-01-01), so it has no steps.
const foundationTank = (products, gallons) => ({ name: "Foundation", gallons, products, rinseFirst: false, lead: products[0]?.product, steps: null });
function crosscheckTank(products, gallons, band, rinseFirst) {
  const crosscheck = products.find((row) => houseMixKey(row.product) === "crosscheck");
  return { name: "Crosscheck", gallons, products, rinseFirst, note: band?.note, lead: crosscheck?.product, steps: crosscheck && crosscheckSteps(crosscheck.perGallon.amount, band?.galPer1000 || TARGET_GAL_PER_1000) };
}

// The outside spray for a general pest stop, in order, at the visit's own published per-gallon rates; `picked` feet replace the home's own.
export function pestTankPlan(card, picked = null) {
  const mix = houseMixOf(card);
  if (!mix) return null;
  const sizing = card.pestSizing || {};
  const home = pestHomeSize(card.pestSizing);
  const feet = picked ?? home.feet;
  const { taurusGal, crosscheckGal } = pestTanks(feet, sizing.pestBand);
  const skipReason = taurusLeftOutLine(sizing.taurusYearly);
  const taurus = mix.filter(isTaurus);
  return {
    feet,
    homeFeet: home.feet,
    homeKnown: home.known,
    cageFeet: home.withCage || null,
    size: home.size,
    productIds: mix.map((row) => String(row.productId)),
    tanks: [
      ...(skipReason ? [] : [foundationTank(taurus, taurusGal)]),
      crosscheckTank(mix.filter((row) => !isTaurus(row)), crosscheckGal, sizing.pestBand, !skipReason),
    ],
    skip: skipReason ? taurus.map((row) => ({ name: row.product, reason: skipReason })) : [],
  };
}

export const fillAmounts = ({ perGallon }, gallons) => tankFills(gallons).map((fill) => formatFlOzRange(flOzIn(perGallon.amount, fill), null, perGallon.unit));
