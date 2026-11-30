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

/**
 * Server-derived list of GATE_ESTIMATOR_NEW_SERVICES_V1 service keys already present on a stored
 * estimate. Injected only by the authoritative replay paths so saved Fire Ant, Tick Control, and
 * auto-priced Commercial German Roach quotes keep replaying their stored prices instead of failing
 * with HTTP 400 if the feature gate is later toggled off.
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

function savedNewServicesV1ReplayOverrides(estData, options = {}) {
  return { savedNewServicesV1Keys: savedNewServicesV1KeysForReplay(estData, options) };
}

module.exports = { savedNewServicesV1KeysForReplay, savedNewServicesV1ReplayOverrides };
