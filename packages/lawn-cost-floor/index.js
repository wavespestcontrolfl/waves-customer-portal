/**
 * @waves/lawn-cost-floor — single source of truth for the Lawn V2 cost floor.
 *
 * The server pricing engine (server/services/pricing-engine/service-pricing.js,
 * authoritative on save) AND the client estimate preview
 * (client/src/lib/estimateEngine.js) both import this module, so the cost-floor
 * math can no longer drift between the price a customer is shown and the price
 * the system bills. (PRs #1328 server-authoritative, #1335 client parity moved
 * the two into agreement; this module makes them structurally identical.)
 *
 * Pure CommonJS, zero dependencies — consumable by the CJS server via require()
 * and by the ESM/Vite client via import (esbuild handles the CJS interop). The
 * caller resolves all knobs (the server passes its DB-tunable LAWN_PRICING_V2;
 * the client passes its static copy), so this module owns the ARITHMETIC and the
 * static material budgets, not the runtime configuration.
 */

// Default knobs — mirror server constants.js LAWN_PRICING_V2 (+ GLOBAL admin/labor).
// The server overrides these at runtime from DB config; the client uses them as-is.
const LAWN_COST_FLOOR_DEFAULTS = {
  // Mirrors LAWN_PRICING_V2.targetCollectedMarginFloor (35% collected-margin
  // floor). Callers always pass their own targetGrossMargin; this default is a
  // documentation anchor, not a live knob. (A stale 0.55 sat here from the
  // retired 55%-floor-is-price model — never consumed, but regression bait.)
  targetCollectedMarginFloor: 0.35,
  laborRateLoaded: 35,
  equipmentReservePerVisit: 0,
  adminAnnualDefault: 51,
  callbackReservePerVisitDefault: 2,
  laborMinutesBase: 12,
  laborMinutesPer1000Sqft: 2.5,
  defaultRouteDensity: 'DENSE',
  routeDensityMinutes: { DENSE: 5, NORMAL: 10, LOOSE: 15, SPARSE: 20 },
};

// Visits per sold/hidden tier.
const LAWN_TIER_VISITS = { basic: 4, standard: 6, enhanced: 9, premium: 12 };

// FROZEN: everything from here to lawnMaterialCostPerVisit prices the cost FLOOR, and a saved quote that replays with the floor
// armed sells at it, so changing a figure changes a price already sent. The reported cost reads LAWN_REPORTED_MATERIAL below.
// Lawn V13 cost basis (2026-11-28 audit): one unified V13 program for
// every grass track — $22.87/1k/yr whole-lawn product base (12 visits) plus
// $0.75/1k/visit spot-treatment reserve ($9.00/1k/yr at 12 visits = $31.87/1k/yr).
// Replaces the retired July 2026 $50/1k protocols.json.lawn budgets.
const LAWN_V13_WHOLE_LAWN_PER_1K_YR = 22.87;
const LAWN_V13_WHOLE_LAWN_9X_PER_1K_YR = 20.35;
const LAWN_V13_SPOT_RESERVE_PER_1K_VISIT = 0.75;
const LAWN_V13_ANNUAL_PER_1K_YR = Math.round((LAWN_V13_WHOLE_LAWN_PER_1K_YR + 12 * LAWN_V13_SPOT_RESERVE_PER_1K_VISIT) * 100) / 100; // 31.87

const MATERIAL_REFERENCE_SQFT = 4500;

// Annual material budget at the 4,500 sqft reference for `visits` visits under
// Lawn V13 (ceil so the funded cost basis always covers the audited reserve).
// 4→$48, 6→$72, 9→$108, 12→$144 (vs retired July $225 = $50/1k).
function v13ReferenceBudget(visits) {
  const wholeLawnPer1k = visits === 9
    ? LAWN_V13_WHOLE_LAWN_9X_PER_1K_YR
    : LAWN_V13_WHOLE_LAWN_PER_1K_YR * (visits / 12);
  const spotReservePer1k = LAWN_V13_SPOT_RESERVE_PER_1K_VISIT * visits;
  return Math.ceil((wholeLawnPer1k + spotReservePer1k) * (MATERIAL_REFERENCE_SQFT / 1000));
}

const LAWN_V13_BASE_BUDGETS = {
  4: v13ReferenceBudget(4),
  6: v13ReferenceBudget(6),
  9: v13ReferenceBudget(9),
  12: v13ReferenceBudget(12),
};

// Annual material budgets at the 4,500 sqft reference, by track → visits.
// Sun/shade is NOT a pricing input — every lawn uses its grass track's V13
// material basis:
// - st_augustine: V13 baseline ($22.87/1k/yr whole-lawn + $0.75/1k/visit spot = 48/72/108/144)
// - bermuda: V13 baseline + dollar-spot / leaf-spot fungicide reserve (+2/+3/+5/+6)
// - zoysia: V13 baseline + large-patch / rust fungicide reserve (+16/+23/+35/+41)
// - bahia: low-input turf basis (~0.62x V13 base, no intensive fungicide/herbicide program)
const LAWN_MATERIAL_BUDGETS = {
  st_augustine: { ...LAWN_V13_BASE_BUDGETS },
  bermuda: { 4: 50, 6: 75, 9: 127, 12: 150 },
  zoysia: { 4: 64, 6: 95, 9: 157, 12: 185 },
  bahia: { 4: 32, 6: 48, 9: 68, 12: 88 },
};

// Annual material budget (at the reference sqft) for a track/visits combo.
function lawnMaterialBudget(track, visits) {
  const trackBudgets = LAWN_MATERIAL_BUDGETS[track] || LAWN_MATERIAL_BUDGETS.st_augustine;
  return trackBudgets[visits] || 100;
}

// Per-visit material cost: the annual budget scaled linearly by turf size,
// UNCLAMPED. (A clamp here was the historical client/server drift source.)
function lawnMaterialCostPerVisit(annualMaterialBudget, lawnSqFt, visits) {
  const sf = Number(lawnSqFt) || 0;
  return (annualMaterialBudget * (sf / MATERIAL_REFERENCE_SQFT)) / visits;
}

// Extra labor minutes/visit from landscape complexity.
function lawnComplexityMinutes({ landscapeComplexity, shrubDensity, hasPrivacyFence } = {}) {
  const complexity = String(landscapeComplexity || '').toLowerCase();
  const shrubs = String(shrubDensity || '').toLowerCase();
  return (
    (complexity === 'moderate' ? 5 : 0) +
    (complexity === 'complex' ? 10 : 0) +
    (shrubs === 'heavy' ? 5 : 0) +
    (hasPrivacyFence ? 5 : 0)
  );
}

// Minutes on site for a lawn visit (owner 2026-12-25, his Lawn Service Times page), the ONE formula route planning, job costing
// and the reported quote cost share. Each part is rounded up. The spreader reloads past every 20,000 sq ft and the spray rig
// refills past every 55,000. Every visit also spot-treats weeds.
const LAWN_FIELD_TIMES = Object.freeze({
  granular: Object.freeze({ fixed: 10, per1000: 1, loadSqFt: 20000, reloadMinutes: 3 }),
  spray: Object.freeze({ fixed: 11, per1000: 1.5, loadSqFt: 55000, reloadMinutes: 10 }),
});
const wholeMinutes = (fixed, per1000, turfSqFt) => fixed + Math.ceil((per1000 * turfSqFt) / 1000);

function lawnVisitMinutes(turfSqFt, method = 'spray') {
  const t = LAWN_FIELD_TIMES[method] || LAWN_FIELD_TIMES.spray;
  const reloads = Math.max(0, Math.ceil(turfSqFt / t.loadSqFt) - 1);
  return wholeMinutes(t.fixed, t.per1000, turfSqFt) + reloads * t.reloadMinutes + wholeMinutes(2, 1.5, turfSqFt);
}

// A visit that only treats spots (a lawn re-service).
function lawnSpotVisitMinutes(turfSqFt) {
  return wholeMinutes(8, 1.5, turfSqFt);
}

// The average visit of a plan: the program spreads granules in February, April, May and October, 4 visits a year on the
// 9-visit and the 12-visit plan alike, and sprays on the rest. Shorter plans take the 12-visit share.
// Not counted, for the reported cost only: the 12-visit plan's July potassium (owner 2026-12-30), neither its product nor its shorter visit.
function lawnPlanVisitMinutes(turfSqFt, visits) {
  const granularShare = 4 / (Number(visits) === 9 ? 9 : 12);
  return granularShare * lawnVisitMinutes(turfSqFt, 'granular') + (1 - granularShare) * lawnVisitMinutes(turfSqFt, 'spray');
}

// For the REPORTED cost and margin only: on-site minutes with no lawn size on file, and the 12-minute report-only drive (owner
// 2026-12-02). computeLawnCostFloor below keeps its own minutes: saved cost-plus quotes and a re-armed floor price from them.
const LAWN_REPORTING_MINUTES = Object.freeze({ onSite: 25, drive: 12 });

// What the program uses, for the REPORTED cost only (owner 2026-12-30): one program and one figure for every grass, at the
// 2026-12-30 catalog prices. Whole-lawn products per 1,000 sq ft a year (12 visits include July 0-0-50 at 1 lb), plus a flat
// amount a visit for spot spray (Celsius $3.11, Arena $1.64).
const LAWN_REPORTED_MATERIAL = Object.freeze({
  wholeLawnPer1000: Object.freeze({ 9: 14.45, 12: 16.02 }),
  spotPerVisit: 2.62,
});

// Shorter plans take their share of the 12-visit figure.
function lawnReportedAnnualMaterial(lawnSqFt, visits) {
  const { wholeLawnPer1000, spotPerVisit } = LAWN_REPORTED_MATERIAL;
  const per1000 = wholeLawnPer1000[visits] ?? wholeLawnPer1000[12] * (visits / 12);
  return per1000 * ((Number(lawnSqFt) || 0) / 1000) + spotPerVisit * visits;
}

// Reported annual cost of a lawn plan, with no allowance for return visits (owner 2026-12-28). It never sets a price.
function computeLawnReportedCost({
  lawnSqFt,
  visits,
  annualMaterial = lawnReportedAnnualMaterial(lawnSqFt, visits),
  laborRate,
  equipmentReservePerVisit = 0,
  adminAnnual,
  onSiteMinutes = Number(lawnSqFt) > 0 ? lawnPlanVisitMinutes(Number(lawnSqFt), visits) : LAWN_REPORTING_MINUTES.onSite,
  driveMinutes = LAWN_REPORTING_MINUTES.drive,
}) {
  const annualLabor = (laborRate * onSiteMinutes / 60) * visits;
  const annualDrive = (laborRate * driveMinutes / 60) * visits;
  const annualEquipment = equipmentReservePerVisit * visits;
  return {
    annualMaterial,
    annualLabor,
    annualDrive,
    annualEquipment,
    annualCallbackReserve: 0,
    annualAdmin: adminAnnual,
    annualCost: annualMaterial + annualLabor + annualDrive + annualEquipment + adminAnnual,
  };
}

// The canonical collected-margin cost-floor arithmetic (the caller's
// targetGrossMargin — 35% today — sets the floor). All inputs are fully
// resolved numbers supplied by the caller. Returns the per-component annual
// breakdown plus minimumCollectedAnnualPrice (annual is the source of truth;
// callers derive perApp = ceil(that / visits) and monthly = round(annual/12)).
function computeLawnCostFloor({
  lawnSqFt,
  visits,
  materialCostPerVisit,
  laborMinutesBase,
  laborMinutesPer1000Sqft,
  complexityMinutes = 0,
  laborRate,
  routeDriveMinutes,
  callbackReservePerVisit,
  equipmentReservePerVisit = 0,
  adminAnnual,
  targetGrossMargin,
}) {
  const turfK = (Number(lawnSqFt) || 0) / 1000;
  const laborMinutesPerVisit = laborMinutesBase + turfK * laborMinutesPer1000Sqft + complexityMinutes;
  const laborCostPerVisit = laborRate * laborMinutesPerVisit / 60;
  const driveCostPerVisit = laborRate * routeDriveMinutes / 60;

  const annualMaterial = materialCostPerVisit * visits;
  const annualLabor = laborCostPerVisit * visits;
  const annualDrive = driveCostPerVisit * visits;
  const annualEquipment = equipmentReservePerVisit * visits;
  const annualCallbackReserve = callbackReservePerVisit * visits;
  const annualCost = annualMaterial + annualLabor + annualDrive + annualEquipment + annualCallbackReserve + adminAnnual;
  const minimumCollectedAnnualPrice = Math.round((annualCost / (1 - targetGrossMargin)) * 100) / 100;

  return {
    materialCostPerVisit,
    laborMinutesPerVisit,
    annualMaterial,
    annualLabor,
    annualDrive,
    annualEquipment,
    annualCallbackReserve,
    annualAdmin: adminAnnual,
    annualCost,
    minimumCollectedAnnualPrice,
  };
}

module.exports = {
  LAWN_COST_FLOOR_DEFAULTS,
  LAWN_TIER_VISITS,
  LAWN_V13_WHOLE_LAWN_PER_1K_YR,
  LAWN_V13_SPOT_RESERVE_PER_1K_VISIT,
  LAWN_V13_ANNUAL_PER_1K_YR,
  LAWN_MATERIAL_BUDGETS,
  MATERIAL_REFERENCE_SQFT,
  lawnMaterialBudget,
  lawnMaterialCostPerVisit,
  lawnComplexityMinutes,
  LAWN_REPORTING_MINUTES,
  LAWN_REPORTED_MATERIAL,
  lawnReportedAnnualMaterial,
  lawnVisitMinutes,
  lawnSpotVisitMinutes,
  lawnPlanVisitMinutes,
  computeLawnReportedCost,
  computeLawnCostFloor,
};
