import { houseMixKey, pestTankTierForProperty } from "./fast-complete-dosage";
import { taurusLeftOutLine } from "./taurus-yearly-limit";
import { formatMeasuredRange } from "./mix-amount";

// The outside tank for a general pest stop: the gallons this home takes (the close-out's own sizes) and each product's
// amount for every fill, from the visit's own published per-gallon rates.

const FULL_TANK = 4; // the FlowZone holds 4 gal: a bigger job is a second fill, never a double dose in one tank
export const tankFills = (gallons) => (gallons > FULL_TANK ? [FULL_TANK, gallons - FULL_TANK] : [gallons]);

function sizeText({ known, homeSqft, linearFtPerimeter }) {
  if (!known) return "Home size not on file";
  return homeSqft ? `Home ${homeSqft.toLocaleString("en-US")} sq ft` : `${linearFtPerimeter.toLocaleString("en-US")} ft around`;
}

// Null unless the visit's own card is the house mix: the other pest cards (ant, tick, fire ant) use these products at other rates.
export function pestTankPlan(card) {
  if (card?.serviceLine !== "pest") return null;
  const mix = (card.protocol?.procedure?.mixRates || []).filter((row) => row.perGallon?.amount > 0 && houseMixKey(row.product));
  if (new Set(mix.map((row) => houseMixKey(row.product))).size < 3) return null;
  const tier = pestTankTierForProperty(card.pestSizing);
  const taurus = taurusLeftOutLine(card.pestSizing?.taurusYearly);
  const leftOut = (row) => Boolean(taurus) && houseMixKey(row.product) === "taurus";
  return {
    gallons: tier.gal,
    size: sizeText(tier),
    productIds: mix.map((row) => String(row.productId)),
    products: mix.filter((row) => !leftOut(row)),
    skip: mix.filter(leftOut).map((row) => ({ name: row.product, reason: taurus })),
  };
}

export const fillAmounts = ({ perGallon }, gallons) => tankFills(gallons).map((fill) => formatMeasuredRange(perGallon.amount * fill, null, perGallon.unit));
