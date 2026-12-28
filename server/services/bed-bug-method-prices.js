'use strict';

/**
 * The same bed bug job priced each way, so staff can offer chemical and heat side by side (owner 2026-12-28).
 * Staff preview only: the estimate itself still sells the one method that is picked.
 */
const METHODS = ['CHEMICAL', 'HEAT', 'HYBRID'];

function bedBugMethodPrices(v1Input, generateEstimate) {
  const bedBug = v1Input?.services?.bedBug;
  if (!bedBug || typeof bedBug !== 'object') return null;
  const priceFor = (method) => {
    try {
      const heat = method === 'CHEMICAL'
        ? { equipment: undefined, heatScope: undefined, subcontractCost: undefined }
        : { equipment: bedBug.equipment || 'INHOUSE', heatScope: bedBug.heatScope || 'ROOMS_ONLY' };
      const result = generateEstimate({ ...v1Input, services: { bedBug: { ...bedBug, ...heat, method } } });
      const line = result.lineItems.find((item) => item.service === 'bed_bug');
      return Number(line?.price) > 0 ? Number(line.price) : null;
    } catch {
      return null; // A method this job cannot be priced with (a vendor cost not typed yet) shows as a quote.
    }
  };
  const prices = Object.fromEntries(METHODS.map((method) => [method, priceFor(method)]));
  return Object.values(prices).some(Boolean) ? prices : null;
}

module.exports = { bedBugMethodPrices };
