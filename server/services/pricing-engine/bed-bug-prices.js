'use strict';

/**
 * Bed bug prices of 2026-12-28 (owner, new quotes only): our own heat is priced by the sq ft heated, spray added to heat is a flat
 * amount, and the first chemical room has a higher minimum (BED_BUG.newPrices, code constants).
 * Quotes made before keep theirs (estimate stamp legacyBedBugPrices1228, true = old).
 */
const { BED_BUG } = require('./constants');

const STAMP = 'legacyBedBugPrices1228';
// The prices a revised quote stays on, as the server read them from the stored quote: a symbol, so no request can carry it (see
// QUOTED_ON_OLD_PRICES in mosquito-plan-prices.js).
const QUOTED_ON_OLD_BED_BUG_PRICES = Symbol('quotedOnOldBedBugPrices');

// Bed bug work added to a quote that never had it, and every new quote, take the new prices.
function legacyBedBugPrices(input) {
  if (Array.isArray(input?.addedServiceKeys) && input.addedServiceKeys.includes('bed_bug')) return false;
  return (input?.[QUOTED_ON_OLD_BED_BUG_PRICES] ?? input?.[STAMP]) === true;
}

// The heat price for a size; null over the largest size, which is a custom quote. Beetle heat reads the same table.
function heatPriceForSqFt(sqFt) {
  return BED_BUG.newPrices.heatBySqFt.find((step) => sqFt <= step.maxSqFt)?.price ?? null;
}

// Our own heat on a new quote: its price, or the reason it needs a custom quote. {} = the job is priced another way.
function newHeatPrice(normalized, legacy) {
  if (legacy || normalized.method === 'CHEMICAL' || normalized.equipment !== 'INHOUSE') return {};
  const sqFt = normalized.heatAreaSqFt ?? (normalized.heatScope === 'WHOLE_HOME' ? normalized.footprint : undefined);
  if (!sqFt) return { reason: 'HEAT_AREA_REQUIRED', message: 'Enter the heated area to price the heat treatment.' };
  const price = heatPriceForSqFt(sqFt);
  if (price === null) return { reason: 'HEAT_OVER_600_SQ_FT', message: 'Heat over 600 sq ft is a custom quote.' };
  return { price };
}

module.exports = { STAMP, QUOTED_ON_OLD_BED_BUG_PRICES, legacyBedBugPrices, heatPriceForSqFt, newHeatPrice };
