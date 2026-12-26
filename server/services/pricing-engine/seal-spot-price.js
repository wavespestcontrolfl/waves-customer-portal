/**
 * Spot sealing repairs: $175 a spot (owner 2026-12-25 "175"), NEW quotes only, behind GATE_SEAL_SPOT_PRICE_175.
 *
 * A ground or roof spot is $175. A roof spot on a two-story or tile home already costs more and keeps its rate. A whole-home seal keeps
 * the older per-spot rates inside its home-size price. Quotes made before keep theirs (estimate stamp legacySealSpotPrice, true = old).
 */
const SEAL_SPOT_PRICE = 175;

// The price a revised quote's spots stay on, as the server read it from the stored quote: a symbol, so no request can carry it (see
// QUOTED_ON_OLD_PRICES in mosquito-plan-prices.js).
const QUOTED_ON_OLD_SPOT_PRICE = Symbol('quotedOnOldSpotPrice');

const gateLive = () => require('../../config/feature-gates').sealSpotPrice175Live();

// A saved quote replays the rule it was priced under; sealing added to a quote that never had it, and every new quote, follow the live gate.
function legacySealSpotPrice(input) {
  if (typeof input?.[QUOTED_ON_OLD_SPOT_PRICE] === 'boolean') return input[QUOTED_ON_OLD_SPOT_PRICE];
  const added = Array.isArray(input?.addedServiceKeys) && input.addedServiceKeys.includes('rodent_exclusion');
  if (!added && typeof input?.legacySealSpotPrice === 'boolean') return input.legacySealSpotPrice;
  return !gateLive();
}

// `points` holds the older rates; `roofFactor` is what the roof style and a second story multiply a roof spot by.
function sealSpotRates(points, roofFactor, { wholeHome, legacy = !gateLive() }) {
  const [standard, roofHigh] = [points.standard, points.advancedRoofHigh * roofFactor];
  if (wholeHome || legacy) return { standard, roofHigh };
  return { standard: SEAL_SPOT_PRICE, roofHigh: Math.max(SEAL_SPOT_PRICE, roofHigh) };
}

// What the staff form shows for a saved quote's spots: the flat price it was made at, 0 for the older rates, undefined with no sealing on it.
function savedSealSpotPrice(estimateData) {
  const legacy = require('../estimate-floor-signal-replay').quotedSealRule(estimateData)[QUOTED_ON_OLD_SPOT_PRICE];
  return legacy === undefined ? undefined : Number(!legacy) * SEAL_SPOT_PRICE;
}

module.exports = { SEAL_SPOT_PRICE, QUOTED_ON_OLD_SPOT_PRICE, legacySealSpotPrice, sealSpotRates, savedSealSpotPrice };
