// The office-only 4x tree & shrub quote (four_x, owner 2026-12-22): when it is still
// consistent, how a dollar discount splits across its visits, and what one visit costs.
const db = require('../models/db');

// Read when called: the quote page and this file use each other.
const quotePage = () => require('../routes/estimate-public');
const roundCents = (value) => Math.round(Number(value || 0) * 100) / 100;

// An office 4x quote is current only while 4x is its one program and its saved shrub row
// says 4x on every key. A 4x choice beside 6x or 9x was never sold: requote.
function quoteInconsistent(estData, rows) {
  const { acceptanceServiceLists, isOfficeFourVisitTreeShrubRow, recurringServiceKey } = quotePage();
  const shrubs = (acceptanceServiceLists(estData).recurringSvcList || []).filter((svc) => recurringServiceKey(svc) === 'tree_shrub');
  return rows.length !== 1 || Number(rows[0].v) !== 4 || !shrubs.length || !shrubs.every(isOfficeFourVisitTreeShrubRow);
}

// A fixed-dollar staff discount on an office 4x bundle comes off each visit by the split the
// engine saved on the rows. Every other bundle keeps the plan-level
// credit (planCreditFirstVisitSlice in estimate-public.js).
function fixedCreditSlice(frequency, { preferences, services }) {
  const { isOfficeFourVisitTreeShrubRow, recurringServiceKey, sameDayVisitRowAmounts, treatmentVisitsForPricingRow } = quotePage();
  const md = frequency.manualDiscount;
  if (md.type !== 'FIXED' || !(services || []).some(isOfficeFourVisitTreeShrubRow)) return null;
  const rows = (sameDayVisitRowAmounts(frequency, { preferences, services }) || []).map(({ row, amount }) => {
    const saved = services.find((svc) => recurringServiceKey(svc) === recurringServiceKey(row));
    const credit = Number(saved?.annualAfterDiscount) - Number(saved?.manualFinalAnnual ?? saved?.annualAfterDiscount);
    const visits = treatmentVisitsForPricingRow(row);
    return { visits, slice: roundCents(credit / visits), left: roundCents(amount - roundCents(credit / visits)) };
  });
  const total = (pick) => roundCents(rows.reduce((sum, row) => sum + pick(row), 0));
  const drift = Math.abs(total((row) => row.slice * row.visits) - Number(md.recurringAmount ?? md.amount));
  if (!rows.length || !rows.every((row) => row.slice >= 0 && row.left > 0) || !(drift <= 0.005 * total((row) => row.visits) + 0.02)) return null;
  return { label: String(md.label || 'Discount').trim() || 'Discount', firstVisitSlice: total((row) => row.slice), rowSlices: rows.map((row) => row.slice) };
}

// One visit of each recurring service as an online accept of this quote bills it, for the
// cadences the quote was saved with. The accept's own row amounts and discount slices, so
// staff booking an office 4x quote (admin-customers.js) cannot land on another price.
// Reads the whole row: a caller's partial one has no updated_at, and would share a
// cached price from before an edit.
async function acceptedVisitPrices(estimateId) {
  const {
    acceptanceServiceLists, buildPricingBundle, normalizePrefs, parseEstimateDataSafe,
    planCreditFirstVisitSlice, recurringServiceKey, sameDayVisitRowAmounts, treatmentVisitsForPricingRow,
  } = quotePage();
  const estimate = await db('estimates').where({ id: estimateId }).first();
  const { frequencies } = await buildPricingBundle(estimate);
  const estData = parseEstimateDataSafe(estimate);
  const services = acceptanceServiceLists(estData).recurringSvcList || [];
  const opts = { services, preferences: normalizePrefs(estData.preferences) };
  const soldVisits = new Map(services.map((svc) => [recurringServiceKey(svc), Number(svc.visitsPerYear)]));
  for (const frequency of frequencies || []) {
    const rows = sameDayVisitRowAmounts(frequency, opts) || [];
    if (!rows.length || !rows.every(({ row }) => treatmentVisitsForPricingRow(row) === soldVisits.get(recurringServiceKey(row)))) continue;
    const slices = (services.length > 1 && planCreditFirstVisitSlice(frequency, opts)?.rowSlices) || [];
    return new Map(rows.map(({ row, amount }, index) => [recurringServiceKey(row), roundCents(amount - (slices[index] || 0))]));
  }
  return new Map();
}

module.exports = { acceptedVisitPrices, fixedCreditSlice, quoteInconsistent };
