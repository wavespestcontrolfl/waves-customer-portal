import { houseMixKey } from "./fast-complete-dosage";
import { taurusLeftOutLine } from "./taurus-yearly-limit";
import { formatMeasuredRange } from "./mix-amount";
import { amountInTank, pestHomeSize, pestTanks, tankFills } from "./pest-tanks";

// The outside spray for a general pest stop, in order: the Taurus tank, then the Crosscheck tank, each with its own gallons
// and amounts from the visit's own published per-gallon rates (client/src/lib/pest-tanks.js has the sizes).

// Null unless the visit's own card is the house mix: the other pest cards (ant, tick, fire ant) use these products at other rates.
// `picked`: feet around the home chosen on the Job tab in place of its own.
export function pestTankPlan(card, picked = null) {
  if (card?.serviceLine !== "pest") return null;
  const mix = (card.protocol?.procedure?.mixRates || []).filter((row) => row.perGallon?.amount > 0 && houseMixKey(row.product));
  if (new Set(mix.map((row) => houseMixKey(row.product))).size < 3) return null;
  const home = pestHomeSize(card.pestSizing);
  const feet = picked ?? home.feet;
  const { taurusGal, crosscheckGal } = pestTanks(feet);
  const skipReason = taurusLeftOutLine(card.pestSizing?.taurusYearly);
  const isTaurus = (row) => houseMixKey(row.product) === "taurus";
  const taurus = mix.filter(isTaurus);
  return {
    feet,
    homeFeet: home.feet,
    size: home.size,
    productIds: mix.map((row) => String(row.productId)),
    tanks: [
      ...(skipReason ? [] : [{ name: "Taurus", gallons: taurusGal, products: taurus, rinseFirst: false }]),
      { name: "Crosscheck", gallons: crosscheckGal, products: mix.filter((row) => !isTaurus(row)), rinseFirst: !skipReason },
    ],
    skip: skipReason ? taurus.map((row) => ({ name: row.product, reason: skipReason })) : [],
  };
}

// Under 1 fl oz goes in with measuring spoons: down to the eighth of a teaspoon (48 to the fl oz), never over the label rate.
const spoonable = (flOz) => (flOz < 1 ? Math.floor(flOz * 48 + 1e-9) / 48 : flOz);
export const fillAmounts = ({ perGallon }, gallons) => tankFills(gallons).map((fill) => formatMeasuredRange(spoonable(amountInTank(perGallon.amount, fill)), null, perGallon.unit));
