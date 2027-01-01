'use strict';

/**
 * Bed Weed Control, the plan: 6 visits a year, one price a visit for the size of the beds (owner 2027-01-01, "Yes." to $79, $89 and
 * $119 with a $79 minimum). The prices sit beside the one-time ones (pricing_config `area_addon_pricing`, items.bed_pre_emergent
 * .planPrices), and the minutes are that job's minutes, so the two never disagree. It takes the WaveGuard tier % and does not count
 * toward a tier (WAVEGUARD.tierDiscountOnlyServices). Beds above the largest size, or with no size, are a quote by hand.
 */
const { AREA_ADDONS, BED_WEED_PLAN } = require('./constants');

const SERVICE = 'bed_weed_control';
const NAME = 'Bed Weed Control';
const round2 = (value) => Math.round(value * 100) / 100;

// What a line is priced with: the saved quote's own stamp, else the live settings.
function knobsFor(stored) {
  const { tiers, planPrices, setupMin, minPer1000 } = AREA_ADDONS.items.bed_pre_emergent;
  return stored || { tiers: [...tiers], planPrices: [...planPrices], setupMin, minPer1000, minimumPerVisit: BED_WEED_PLAN.minimumPerVisit, visitsPerYear: BED_WEED_PLAN.visitsPerYear };
}

const IDENTITY = { service: SERVICE, name: NAME, cadence: 'bimonthly', countsTowardWaveGuardTier: false };

function byHand(areaSqFt, reason, largest) {
  return {
    ...IDENTITY, annual: null, monthly: null, perVisit: null, perApp: null, visitsPerYear: null, areaSqFt: areaSqFt || null,
    quoteRequired: true, requiresManualReview: true, manualReviewReasons: [reason],
    detail: reason === 'bed_area_required' ? 'Bed size needed to price this' : `Beds above ${largest.toLocaleString('en-US')} sq ft are quoted by hand`,
  };
}

function priceBedWeedPlan({ areaSqFt: rawArea, knobs: stored } = {}) {
  const knobs = knobsFor(stored);
  const areaSqFt = Number(rawArea);
  const largest = knobs.tiers[knobs.tiers.length - 1];
  if (!(Number.isFinite(areaSqFt) && areaSqFt > 0)) return byHand(null, 'bed_area_required', largest);
  const size = knobs.tiers.findIndex((tier) => areaSqFt <= tier);
  if (size === -1) return byHand(areaSqFt, 'bed_area_above_largest_size', largest);
  const tierSqFt = knobs.tiers[size];
  const perVisit = Math.max(knobs.planPrices[size], knobs.minimumPerVisit);
  const annual = round2(perVisit * knobs.visitsPerYear);
  return {
    ...IDENTITY, annual, monthly: round2(annual / 12), perVisit, perApp: perVisit, visitsPerYear: knobs.visitsPerYear, areaSqFt, tierSqFt,
    estimatedOnSiteMinutes: Math.round(knobs.setupMin + (knobs.minPer1000 * tierSqFt) / 1000),
    detail: `Up to ${tierSqFt.toLocaleString('en-US')} sq ft of beds | ${knobs.visitsPerYear} visits/yr`,
    pricingKnobs: knobs,
  };
}

// The plan's line for a quote. Fresh: only while GATE_BED_WEEDS is on. A saved plan quote (its stamp rides in `knobs`) is refused while
// the gate is off, never repriced without the line. Only a size someone entered is priced, never the property's guessed bed area.
function planLines(selection, knobs) {
  if (!require('../../config/feature-gates').bedWeedsLive()) {
    if (!knobs) return [];
    throw Object.assign(new Error('Bed Weed Control is not on sale (GATE_BED_WEEDS). Remove it or turn the gate on.'), { statusCode: 400, code: 'BED_WEEDS_GATED', failClosed: true });
  }
  return [priceBedWeedPlan({ areaSqFt: selection.areaSqFt, knobs })];
}

// The least a year of visits can come to after every discount.
const minimumAnnual = (line) => round2(line.pricingKnobs.minimumPerVisit * line.pricingKnobs.visitsPerYear);

// The plan after its tier %: never under the minimum a visit. Sets the line's own after-discount fields.
function applyPlanDiscount(line, discountedAnnual) {
  const floor = minimumAnnual(line);
  line.annualAfterDiscount = Math.max(discountedAnnual, floor);
  if (discountedAnnual >= floor) return;
  line.discountCapped = true;
  line.postDiscountFloorAnnual = floor;
}

// The stamp a saved quote replays: the numbers its own plan row was priced with.
function bedWeedPlanKnobsFromRows(rows) {
  const row = (Array.isArray(rows) ? rows : []).find((entry) => entry?.service === SERVICE && entry.pricingKnobs && typeof entry.pricingKnobs === 'object');
  return row ? row.pricingKnobs : null;
}

module.exports = { SERVICE, NAME, priceBedWeedPlan, planLines, applyPlanDiscount, bedWeedPlanKnobsFromRows };
