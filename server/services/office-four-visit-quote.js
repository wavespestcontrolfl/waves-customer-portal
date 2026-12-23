// The office-only 4x tree & shrub quote (four_x, owner 2026-12-22): when it is still
// consistent, and what one visit costs.
const db = require('../models/db');

// Read when called: the quote page and this file use each other.
const quotePage = () => require('../routes/estimate-public');
const roundCents = (value) => Math.round(Number(value || 0) * 100) / 100;

// Every saved shrub row, repeats included, says 4x on every key.
function soldFourVisits(estData) {
  const { acceptanceServiceLists, isOfficeFourVisitTreeShrubRow, recurringServiceKey } = quotePage();
  const shrubs = (acceptanceServiceLists(estData, { preserveDuplicates: true }).recurringSvcList || []).filter((svc) => recurringServiceKey(svc) === 'tree_shrub');
  return shrubs.length > 0 && shrubs.every(isOfficeFourVisitTreeShrubRow);
}

// An office 4x quote is current only while 4x is its one program. A 4x choice beside
// 6x or 9x, or one also named as another tier, was never sold: requote.
function quoteInconsistent(estData, [row, ...others]) {
  const tiers = [row.key, row.tier].filter(Boolean);
  return others.length > 0 || Number(row.v) !== 4 || tiers.some((tier) => tier !== 'four_x') || !soldFourVisits(estData);
}

// One visit of each recurring service as an online accept of this quote bills it, for the
// cadences the quote was saved with. The accept's own row amounts and discount slices, so
// staff booking an office 4x quote (admin-customers.js) cannot land on another price.
// Reads the whole row: a caller's partial one has no updated_at, and would share a
// cached price from before an edit. Empty when one visit has no certain price: the
// customer already accepted online (they may have picked another program), or a bundle
// carries a staff discount that stays a plan-level credit (planCreditFirstVisitSlice).
async function acceptedVisitPrices(estimateId) {
  const {
    acceptanceServiceLists, buildPricingBundle, normalizePrefs, parseEstimateDataSafe,
    planCreditFirstVisitSlice, recurringServiceKey, sameDayVisitRowAmounts, treatmentVisitsForPricingRow,
  } = quotePage();
  const estimate = await db('estimates').where({ id: estimateId }).first();
  if (estimate.accepted_frequency_key) return new Map();
  const { frequencies } = await buildPricingBundle(estimate);
  const estData = parseEstimateDataSafe(estimate);
  const services = acceptanceServiceLists(estData).recurringSvcList || [];
  const opts = { services, preferences: normalizePrefs(estData.preferences) };
  const soldVisits = new Map(services.map((svc) => [recurringServiceKey(svc), Number(svc.visitsPerYear)]));
  for (const frequency of frequencies || []) {
    const rows = sameDayVisitRowAmounts(frequency, opts) || [];
    if (!rows.length || !rows.every(({ row }) => treatmentVisitsForPricingRow(row) === soldVisits.get(recurringServiceKey(row)))) continue;
    const discounted = services.length > 1 && Number(frequency.manualDiscount?.recurringAmount ?? frequency.manualDiscount?.amount) > 0;
    const slices = discounted ? planCreditFirstVisitSlice(frequency, opts)?.rowSlices : [];
    if (!slices) return new Map();
    return new Map(rows.map(({ row, amount }, index) => [recurringServiceKey(row), roundCents(amount - (slices[index] || 0))]));
  }
  return new Map();
}

module.exports = { acceptedVisitPrices, quoteInconsistent, soldFourVisits };
