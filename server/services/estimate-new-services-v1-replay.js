'use strict';

const { storedEstimateContainer } = require('./estimate-result-container');

function collectRows(container) {
  if (!container || typeof container !== 'object') return [];
  const nested = container.results && container.results.oneTime;
  return [
    container.oneTime && container.oneTime.items,
    container.oneTime && container.oneTime.specItems,
    nested && nested.items,
    nested && nested.specItems,
    container.specItems,
    container.quoteRequiredItems,
    container.lineItems,
  ].filter(Array.isArray).flat().filter((row) => row && typeof row === 'object');
}

function parseEstData(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }
  return typeof raw === 'object' ? raw : null;
}

function positiveAmountOf(row) {
  for (const field of ['price', 'amount', 'total', 'priceAfterDiscount']) {
    const num = Number(row[field]);
    if (row[field] !== null && row[field] !== undefined && row[field] !== '' && Number.isFinite(num) && num > 0) {
      return num;
    }
  }
  return undefined;
}

/**
 * Server-derived state for GATE_ESTIMATOR_NEW_SERVICES_V1 rows on a stored estimate:
 *  - savedNewServicesV1Keys: which gated new services were already saved on the row
 *    (allows replay without HTTP 400 if the gate toggles off later);
 *  - savedStandaloneFireAntPrice: stored price of an unstamped pre-unification Fire Ant row
 *    (preserves $199+ legacy quotes instead of repricing them onto the area add-on tiers).
 */
function savedNewServicesV1KeysForReplay(estDataRaw, options = {}) {
  const data = parseEstData(estDataRaw);
  if (!data) return [];
  const container = storedEstimateContainer(data, options) || data;
  const rows = collectRows(container);
  const keys = new Set();
  for (const row of rows) {
    if (row.service === 'area_addon_fire_ant_yard') keys.add('area_addon_fire_ant_yard');
    else if (row.service === 'tick_control') keys.add('tick_control');
    else if (row.service === 'german_roach' && row.isCommercial === true && row.commercialPricingMode === 'auto_estimate') {
      keys.add('commercial_german_roach');
    }
  }
  return [...keys];
}

function savedStandaloneFireAntPriceForReplay(estDataRaw, options = {}) {
  const data = parseEstData(estDataRaw);
  if (!data) return undefined;
  const container = storedEstimateContainer(data, options) || data;
  const rows = collectRows(container);
  for (const row of rows) {
    if (row.service !== 'area_addon_fire_ant_yard') continue;
    if (row.quoteRequired === true || row.requiresCustomQuote === true) continue;
    if (row.pricingKnobs && typeof row.pricingKnobs === 'object') continue;
    const price = positiveAmountOf(row);
    if (price !== undefined) return price;
  }
  return undefined;
}

function savedNewServicesV1ReplayOverrides(estData, options = {}) {
  const out = { savedNewServicesV1Keys: savedNewServicesV1KeysForReplay(estData, options) };
  const legacyPrice = savedStandaloneFireAntPriceForReplay(estData, options);
  if (legacyPrice !== undefined) out.savedStandaloneFireAntPrice = legacyPrice;
  return out;
}

module.exports = {
  savedNewServicesV1KeysForReplay,
  savedStandaloneFireAntPriceForReplay,
  savedNewServicesV1ReplayOverrides,
};
