/**
 * Bird boxes on a rodent exclusion quote: $225 standard, $295 tile or high, $395 custom (owner 2027-01-01 "225, 295, 395"), NEW quotes only,
 * behind GATE_BIRD_BOX_PRICES. A plain sealed spot is $175, so a fitted metal cover costs more than one.
 *
 * Quotes made before keep $150 / $210 / $250 (estimate stamp legacyBirdBoxPrices, true = old).
 */
const BIRD_BOX_PRICES = Object.freeze({ standard: 225, tileHighAccess: 295, customOversized: 395 });

// The prices a revised quote's boxes stay on, as the server read them from the stored quote: a symbol, so no request can carry it (see
// QUOTED_ON_OLD_SPOT_PRICE in seal-spot-price.js).
const QUOTED_ON_OLD_BIRD_BOX_PRICES = Symbol('quotedOnOldBirdBoxPrices');

const gateLive = () => require('../../config/feature-gates').birdBoxPricesLive();

// A saved quote replays the prices it was made at; sealing added to a quote that never had it, and every new quote, follow the live gate.
function legacyBirdBoxPrices(input) {
  const added = Array.isArray(input?.addedServiceKeys) && input.addedServiceKeys.includes('rodent_exclusion');
  const quoted = added ? undefined : [input?.[QUOTED_ON_OLD_BIRD_BOX_PRICES], input?.legacyBirdBoxPrices].find((flag) => typeof flag === 'boolean');
  return quoted ?? !gateLive();
}

/** What each box costs. `legacy` is the quote's own stamp; with none, a new quote's prices today. */
function birdBoxRates({ legacy = !gateLive() } = {}) {
  const { standard, tileHighAccess, customOversized } = legacy ? require('./constants').RODENT.exclusionV2.birdBoxes : BIRD_BOX_PRICES;
  return { standard, tileHighAccess, customOversized };
}

// What the staff form shows for a saved quote's boxes; undefined (today's prices) with no sealing on it, or for a draft whose stored price
// a revision does not reuse.
function savedBirdBoxRates(estimate) {
  if (!require('../estimate-tree-shrub-knob-replay').storedRowTrustedForRevisionReuse(estimate)) return undefined;
  const legacy = require('../estimate-floor-signal-replay').quotedSealRule(estimate.estimate_data)[QUOTED_ON_OLD_BIRD_BOX_PRICES];
  return legacy === undefined ? undefined : birdBoxRates({ legacy });
}

module.exports = { BIRD_BOX_PRICES, QUOTED_ON_OLD_BIRD_BOX_PRICES, legacyBirdBoxPrices, birdBoxRates, savedBirdBoxRates };
