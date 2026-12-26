import { houseMixKey } from "./fast-complete-dosage";
import { taurusLeftOutLine } from "./taurus-yearly-limit";
import { formatMeasuredRange } from "./mix-amount";
import { flOzIn, pestHomeSize, pestTanks, tankFills } from "./pest-tanks";

// The outside spray for a general pest stop, in order, at the visit's own published per-gallon rates; `picked` feet replace the
// home's own. Null unless the card is the house mix: the ant, tick and fire ant cards use these products at other rates.
export function pestTankPlan(card, picked = null) {
  if (card?.serviceLine !== "pest") return null;
  const mix = (card.protocol?.procedure?.mixRates || []).filter((row) => row.perGallon?.amount > 0 && houseMixKey(row.product));
  if (new Set(mix.map((row) => houseMixKey(row.product))).size < 3) return null;
  const home = pestHomeSize(card.pestSizing);
  const feet = picked ?? home.feet;
  const band = card.pestSizing?.pestBand;
  const { taurusGal, crosscheckGal } = pestTanks(feet, band);
  const skipReason = taurusLeftOutLine(card.pestSizing?.taurusYearly);
  const isTaurus = (row) => houseMixKey(row.product) === "taurus";
  const taurus = mix.filter(isTaurus);
  return {
    feet,
    homeFeet: home.feet,
    homeKnown: home.known,
    cageFeet: home.withCage || null,
    size: home.size,
    productIds: mix.map((row) => String(row.productId)),
    tanks: [
      ...(skipReason ? [] : [{ name: "Taurus", gallons: taurusGal, products: taurus, rinseFirst: false }]),
      { name: "Crosscheck", gallons: crosscheckGal, products: mix.filter((row) => !isTaurus(row)), rinseFirst: !skipReason, note: band?.note },
    ],
    skip: skipReason ? taurus.map((row) => ({ name: row.product, reason: skipReason })) : [],
  };
}

export const fillAmounts = ({ perGallon }, gallons) => tankFills(gallons).map((fill) => formatMeasuredRange(flOzIn(perGallon.amount, fill), null, perGallon.unit, { spoons: false }));
