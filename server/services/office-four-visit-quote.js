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
// engine saved on the rows. When the customer picked another program for a line, that split no
// longer adds up: the same dollars spread over the other lines by size, never onto lawn (it has
// a minimum price). Every other bundle keeps the plan-level credit (planCreditFirstVisitSlice).
function fixedCreditSlice(frequency, { preferences, services }) {
  const { isOfficeFourVisitTreeShrubRow, recurringServiceKey, sameDayVisitRowAmounts, treatmentVisitsForPricingRow } = quotePage();
  const md = frequency.manualDiscount;
  if (md.type !== 'FIXED' || !(services || []).some(isOfficeFourVisitTreeShrubRow)) return null;
  const credit = Number(md.recurringAmount ?? md.amount);
  const rows = (sameDayVisitRowAmounts(frequency, { preferences, services }) || []).map(({ row, amount }) => {
    const key = recurringServiceKey(row);
    const saved = services.find((svc) => recurringServiceKey(svc) === key);
    const visits = treatmentVisitsForPricingRow(row);
    return {
      amount, visits, saved: Number(saved?.annualAfterDiscount) - Number(saved?.manualFinalAnnual ?? saved?.annualAfterDiscount), size: key === 'lawn_care' ? 0 : amount * visits,
    };
  });
  const size = rows.reduce((sum, row) => sum + row.size, 0);
  const splits = [rows.map((row) => row.saved), rows.map((row) => (credit * row.size) / size)];
  const rowSlices = splits.map((split) => split.map((annual, index) => roundCents(annual / rows[index].visits)))
    .find((slices) => slicesAddUp(slices, rows, credit));
  if (!rowSlices) return null;
  return { label: String(md.label || 'Discount').trim() || 'Discount', firstVisitSlice: roundCents(rowSlices.reduce((sum, slice) => sum + slice, 0)), rowSlices };
}

// Every visit keeps a price, and the year's slices are the discount give or take cent rounding.
function slicesAddUp(slices, rows, credit) {
  if (!rows.length || !slices.every((slice, index) => slice >= 0 && roundCents(rows[index].amount - slice) > 0)) return false;
  const year = slices.reduce((sum, slice, index) => sum + slice * rows[index].visits, 0);
  return Math.abs(year - credit) <= 0.005 * rows.reduce((sum, row) => sum + row.visits, 0) + 0.02;
}

// One visit of each recurring service as an online accept of this quote bills it, for the
// cadences the quote was saved with. The accept's own row amounts and discount slices, so
// staff booking an office 4x quote (admin-customers.js) cannot land on another price.
// Reads the whole row: a caller's partial one has no updated_at, and would share a
// cached price from before an edit. Once the customer has accepted online, the price is
// the one on the visits that accept booked: they may have picked another program.
async function acceptedVisitPrices(estimateId) {
  const {
    acceptanceServiceLists, buildPricingBundle, normalizePrefs, parseEstimateDataSafe,
    planCreditFirstVisitSlice, recurringServiceKey, sameDayVisitRowAmounts, treatmentVisitsForPricingRow,
  } = quotePage();
  const estimate = await db('estimates').where({ id: estimateId }).first();
  if (estimate.accepted_frequency_key) return bookedVisitPrices(estimateId);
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

async function bookedVisitPrices(estimateId) {
  const { recurringServiceKey } = quotePage();
  const visits = await db('scheduled_services').where({ source_estimate_id: estimateId }).whereNotNull('estimated_price')
    .orderBy('scheduled_date', 'desc').select('service_type', 'estimated_price');
  return new Map(visits.map((visit) => [recurringServiceKey({ name: visit.service_type }), Number(visit.estimated_price)]));
}

module.exports = { acceptedVisitPrices, fixedCreditSlice, quoteInconsistent };
