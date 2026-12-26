/**
 * @deprecated Since 2026-04-15. Retained until Session 11.
 *
 * Consumed by EstimatePage.jsx and EstimateViewPage.jsx which depend on this
 * file's flat-return shape ({ property, recurring, oneTime, results, totals,
 * specItems, fieldVerify, urgency, urgLabel, urgMult, modifiers, ... }).
 *
 * The server modular engine at POST /admin/pricing-config/estimate returns a
 * different shape ({ summary, waveGuard, lineItems, ... }) and does not emit
 * tier arrays, fieldVerify, urgency labels, modifiers, or specItems. A
 * drop-in migration is not possible without extending the modular engine.
 *
 * Full retirement planned as part of Session 11 when v1's generateEstimate
 * emits the full tier/specialty/urgency/modifiers shape needed by the UI.
 * Session 11 also absorbs v2 server retirement + property-lookup-v2 rewrite.
 *
 * DO NOT extend. Add new pricing features to server/services/pricing-engine/.
 *
 * Waves Pest Control — Estimate Calculation Engine v1.5
 * Ported from waves-estimator.html weCalculate() function.
 * Pure calculation — no DOM, no side effects.
 *
 * v1.5 changes:
 * - Tree & Shrub: bed area cap raised 8k→12k, access difficulty modifier (+8/+15 min)
 * - Palm Injection: requires explicit treated palm count, flags missing measurement data
 * - Mosquito: irrigation modifier (+0.08 pressure), cap raised 1.50→1.60
 * - Rodent Bait: matrix scoring (footprint + lot + water + trees) replaces OR logic
 * - One-Time Lawn: higher standalone fungicide base ($95 floor vs $73)
 * - Trenching: concrete cap raised 0.50→0.60 for full-cage + 3-car garage
 * - Bora-Care: multi-day pricing for 4,500+ sf attics, labor cap raised 6→10 hrs
 * - Bed Bug Heat: equipment cost for in-house treatments ($150 + $75/extra room)
 *
 * v1.4 changes:
 * - Roach modifier: one-time initial knockdown fee, no recurring % premium
 * - Tiered hardscape marginal: 3% up to 15k, 5% above (was flat 3%)
 * - Fungicide multiplier: 1.55 (was 1.38)
 * - Margin floor check at 35% for WaveGuard tiers
 * - Tier commitment data for billing reconciliation
 */

// Lawn V2 cost floor — single source of truth shared with the server pricing
// engine (@waves/lawn-cost-floor) so the previewed price and the server-
// authoritative billed price cannot drift.
import {
  LAWN_V13_WHOLE_LAWN_PER_1K_YR,
  LAWN_V13_SPOT_RESERVE_PER_1K_VISIT,
  LAWN_V13_ANNUAL_PER_1K_YR,
  lawnMaterialBudget,
  lawnMaterialCostPerVisit,
  lawnComplexityMinutes,
  computeLawnCostFloor,
  computeLawnReportedCost,
} from '@waves/lawn-cost-floor';
import { assertNoAreaAddOns } from './areaAddOns';
import { setLawnStandardRetired } from '../constants/retiredSaleLabels';

// Current catalog/wholesale bottle & lawn V13 cost basis (2026-11-28 audit) for
// margin reporting parity. Customer-facing quote list prices keep their frozen
// pricing-basis constants (Taurus SC $95.00, Bora-Care $91.98, Foam $39.08) so
// cheaper vendor swaps stay with Waves and quote list prices do not drift.
export const CATALOG_BOTTLE_COST_BASIS = Object.freeze({
  taurusSc78oz: 86.63,
  boraCareGal: 88.75,
  termidorFoamCan: 37.37,
  lawnV13WholeLawnPer1kYr: LAWN_V13_WHOLE_LAWN_PER_1K_YR,
  lawnV13SpotReservePer1kVisit: LAWN_V13_SPOT_RESERVE_PER_1K_VISIT,
  lawnV13AnnualPer1kYr: LAWN_V13_ANNUAL_PER_1K_YR,
});

/* ── helpers ────────────────────────────────────────────────── */

const MOSQUITO_TOUCHING_WATER_DISTANCES = new Set(['ON_PROPERTY', 'ADJACENT']);
const MOSQUITO_NON_TOUCHING_WATER_DISTANCES = new Set(['WITHIN_200FT', 'WITHIN_500FT']);
const MOSQUITO_TOUCHING_WATER_TYPES = new Set([
  'POND_ON_PROPERTY', 'CANAL_ADJACENT', 'LAKE_ADJACENT', 'WETLAND_ADJACENT', 'ADJACENT',
]);

function clientMosquitoYardTouchingWater({
  nearWater,
  nearWaterManualOverride,
  hasDock,
  waterDistance,
  waterProximity,
}) {
  if (nearWaterManualOverride === true) return Boolean(nearWater);
  if (hasDock === true) return true;
  const dist = String(waterDistance || '').trim().toUpperCase();
  const prox = String(waterProximity || nearWater || '').trim().toUpperCase();
  if (MOSQUITO_TOUCHING_WATER_DISTANCES.has(dist)) return prox !== 'NONE' && prox !== 'NO';
  if (MOSQUITO_NON_TOUCHING_WATER_DISTANCES.has(dist)) return false;
  if (MOSQUITO_TOUCHING_WATER_TYPES.has(prox)) return true;
  if (prox === 'RETENTION_NEARBY' || prox === 'NONE' || prox === 'NO') return false;
  return Boolean(nearWater);
}

const MQ_ANCHORS = {
  seasonal9: [[8000, 77], [12000, 80], [18000, 83], [35000, 90], [64500, 102]],
  monthly12: [[8000, 69], [12000, 72], [18000, 77], [35000, 81], [73500, 90]],
};

function mqInterp(anchors, sqft) {
  const stepped = Math.ceil(Math.max(0, sqft) / 500) * 500;
  if (stepped <= anchors[0][0]) return anchors[0][1];
  for (let i = 1; i < anchors.length; i++) {
    if (stepped <= anchors[i][0]) {
      const [as, ap] = anchors[i - 1];
      const [bs, bpr] = anchors[i];
      return Math.round(ap + ((stepped - as) / (bs - as)) * (bpr - ap));
    }
  }
  return anchors[anchors.length - 1][1];
}

function priceClientMosquitoAtArea({ lot, treatable, treeDensity, landscapeComplexity, hasPool, touchingWater }) {
  const categoryOrder = ['SMALL', 'QUARTER', 'THIRD', 'HALF', 'ACRE'];
  const grossLotCategory = lot >= 43560 ? 'ACRE'
    : lot >= 21780 ? 'HALF'
      : lot >= 14520 ? 'THIRD'
        : lot >= 10890 ? 'QUARTER'
          : 'SMALL';
  const treatableCategory = treatable >= 35000 ? 'ACRE'
    : treatable >= 18000 ? 'HALF'
      : treatable >= 12000 ? 'THIRD'
        : treatable >= 8000 ? 'QUARTER'
          : 'SMALL';
  const sz = categoryOrder[Math.max(
    categoryOrder.indexOf(treatableCategory),
    categoryOrder.indexOf(grossLotCategory) - 1
  )];
  const mqCategoryFloor = { SMALL: 0, QUARTER: 8000, THIRD: 12000, HALF: 18000, ACRE: 35000 };
  const mqPricingSqFt = Math.max(treatable, mqCategoryFloor[sz] || 0);
  let pr = 1.0;
  if (treeDensity === 'HEAVY') pr += 0.15;
  else if (treeDensity === 'MODERATE') pr += 0.05;
  if (landscapeComplexity === 'COMPLEX') pr += 0.10;
  else if (landscapeComplexity === 'MODERATE') pr += 0.05;
  if (hasPool) pr += 0.05;
  if (touchingWater) pr += 0.10;
  if (mqPricingSqFt >= 35000) pr += 0.15;
  else if (mqPricingSqFt >= 18000) pr += 0.05 + ((mqPricingSqFt - 18000) / 17000) * 0.10;
  else if (mqPricingSqFt >= 12000) pr += ((mqPricingSqFt - 12000) / 6000) * 0.05;
  pr = Math.min(2.0, pr);
  const mqSeasonalBase = mqInterp(MQ_ANCHORS.seasonal9, mqPricingSqFt);
  const mqMonthlyBase = Math.min(mqInterp(MQ_ANCHORS.monthly12, mqPricingSqFt), mqSeasonalBase);
  return {
    pr,
    sz,
    grossLotCategory,
    seasonalPv: Math.round(mqSeasonalBase * pr),
    monthlyPv: Math.round(mqMonthlyBase * pr),
  };
}

function estimateClientHardscape({ lotSqFt, propertyType, hasPool, hasPoolCage }) {
  const pt = (propertyType || '').toLowerCase();
  let hardscape = 0;
  if (pt.includes('commercial')) {
    hardscape = Math.round(lotSqFt * 0.15);
  } else {
    const base = 800;
    if (pt.includes('town') || pt.includes('duplex')) {
      hardscape = 400 + Math.max(0, Math.round((lotSqFt - 7500) * 0.02));
    } else if (pt.includes('condo')) {
      hardscape = 200 + Math.max(0, Math.round((lotSqFt - 7500) * 0.05));
    } else {
      const tier1 = Math.max(0, Math.min(lotSqFt, 15000) - 7500) * 0.03;
      const tier2 = Math.max(0, lotSqFt - 15000) * 0.05;
      hardscape = base + Math.round(tier1 + tier2);
    }
  }
  if (hasPoolCage) hardscape += 600;
  else if (hasPool) hardscape += 450;
  return hardscape;
}

export function recommendClientMosquitoProgram(inputs = {}) {
  const lotSqFt = Math.max(0, Number(inputs.lotSqFt) || 0);
  const homeSqFt = Math.max(0, Number(inputs.homeSqFt) || 0);
  const stories = Math.max(1, Number(inputs.stories) || 1);
  const explicitFootprint = Number(inputs.footprint);
  const footprint = Number.isFinite(explicitFootprint) && explicitFootprint > 0
    ? Math.round(explicitFootprint)
    : (homeSqFt > 0 ? Math.round(homeSqFt / stories) : 0);
  const hasPool = Boolean(inputs.hasPool);
  const hasPoolCage = Boolean(inputs.hasPoolCage);
  const hardscape = estimateClientHardscape({
    lotSqFt,
    propertyType: inputs.propertyType,
    hasPool,
    hasPoolCage,
  });
  const explicitTreatable = Number(inputs.mosquitoTreatableSqFt);
  const treatableSqFt = Number.isFinite(explicitTreatable) && explicitTreatable > 0
    ? Math.round(explicitTreatable)
    : Math.max(0, Math.round(lotSqFt - footprint - hardscape));
  const touchingWater = clientMosquitoYardTouchingWater({
    nearWater: inputs.nearWater,
    nearWaterManualOverride: inputs.nearWaterManualOverride,
    hasDock: inputs.hasDock,
    waterDistance: inputs.waterDistance,
    waterProximity: inputs.waterProximity,
  });
  const baseMq = priceClientMosquitoAtArea({
    lot: lotSqFt,
    treatable: treatableSqFt,
    treeDensity: inputs.treeDensity,
    landscapeComplexity: inputs.landscapeComplexity,
    hasPool: hasPool || hasPoolCage,
    touchingWater,
  });
  const reasons = [];
  if (baseMq.pr >= 1.30) reasons.push('pressure_at_or_above_1_30');
  if (inputs.treeDensity === 'HEAVY') reasons.push('heavy_trees');
  const recommendedProgram = reasons.length > 0 ? 'monthly12' : 'seasonal9';
  if (recommendedProgram === 'seasonal9') reasons.push('seasonal_default_low_pressure');
  return {
    recommendedProgram,
    pressure: Math.round(baseMq.pr * 100) / 100,
    reasons,
    touchingWater,
    treatableSqFt,
  };
}

// One-time mosquito list minimum after the recurring-customer perk; mirrors
// server ONE_TIME.mosquito.floor (owner 2026-10-25).
export const ONE_TIME_MOSQUITO_FLOOR = 199;

// One-time mosquito base price for a treatable area, mirroring the
// server-authoritative band (server/services/pricing-engine/constants.js
// ONE_TIME.mosquito, repriced 2026-10-25 to a $199 start whose steps shrink
// as yards grow) and the server's 500-sf-step interpolation between bucket
// anchors (service-pricing.js ONE_TIME_MOSQUITO_ANCHOR_SQFT +
// interpolateMosquitoPrice). Anchors and the over-acre increment ($26 / 10k sf
// over an acre) must stay in sync with the server so previewed prices match
// what the server actually charges. Also used by the schedule modal to show
// the auto (lot-based) charge before submission.
export function oneTimeMosquitoLadderPrice(treatableSqFt) {
  let p;
  if (treatableSqFt > 43560) {
    // Repriced 2026-10-25 (owner): 309 base + $26/10k.
    p = 309 + Math.ceil((treatableSqFt - 43560) / 10000) * 26;
  } else {
    const otAnchors = [[7500, 199], [11000, 212], [16000, 230], [24000, 255], [32000, 278], [43560, 309]];
    const stepped = Math.ceil(Math.max(0, treatableSqFt) / 500) * 500;
    p = otAnchors[otAnchors.length - 1][1];
    if (stepped <= otAnchors[0][0]) {
      p = otAnchors[0][1];
    } else {
      for (let i = 1; i < otAnchors.length; i++) {
        if (stepped <= otAnchors[i][0]) {
          const [as, ap] = otAnchors[i - 1];
          const [bs, bp2] = otAnchors[i];
          p = Math.round(ap + ((stepped - as) / (bs - as)) * (bp2 - ap));
          break;
        }
      }
    }
  }
  return p;
}

export function interpolate(v, b) {
  if (v <= b[0].at) return b[0].adj;
  if (v >= b[b.length - 1].at) return b[b.length - 1].adj;
  for (let i = 1; i < b.length; i++) {
    if (v <= b[i].at) {
      return b[i - 1].adj;
    }
  }
  return 0;
}

function interpolateLinear(v, b) {
  if (v <= b[0].at) return b[0].adj;
  if (v >= b[b.length - 1].at) return b[b.length - 1].adj;
  for (let i = 0; i < b.length - 1; i++) {
    const lo = b[i];
    const hi = b[i + 1];
    if (v >= lo.at && v <= hi.at) {
      const span = hi.at - lo.at;
      if (span === 0) return lo.adj;
      return lo.adj + ((v - lo.at) / span) * (hi.adj - lo.adj);
    }
  }
  return b[b.length - 1].adj;
}

export function fmt(n) {
  if (n === undefined || n === null || isNaN(n)) return '$0.00';
  return '$' + Number(n).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function fmtInt(n) {
  if (n === undefined || n === null || isNaN(n)) return '$0';
  return '$' + Math.round(Number(n)).toLocaleString();
}

export function termiteBaitSystemLabel(value) {
  const key = String(value || '').trim().toLowerCase();
  return key === 'trelona' ? 'Trelona' : 'Advance';
}

export function termiteBaitMonitoringLabel(value) {
  const key = String(value || '').trim().toLowerCase();
  return key === 'premier' ? 'Premier' : 'Basic';
}

export function termiteBaitSelectionLabel(tmBait = {}, fallback = {}) {
  const system = tmBait.selectedSystem || tmBait.system || fallback.termiteBaitSystem;
  const tier = tmBait.selectedMonitoringTier || tmBait.monitoringTier || fallback.termiteMonitoringTier;
  return `${termiteBaitSystemLabel(system)} ${termiteBaitMonitoringLabel(tier)}`;
}

export function normalizeCommercialString(value) {
  if (value === null || value === undefined) return "";
  return String(value)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/_+/g, "_");
}

export function normalizePropertyType(value) {
  const normalized = normalizeCommercialString(value);
  if (!normalized) return "";
  const commercialAliases = [
    "commercial",
    "commercial_property",
    "business",
    "office",
    "office_retail",
    "retail",
    "shop",
    "storefront",
    "plaza",
    "warehouse",
    "warehouse_light",
    "light_warehouse",
    "apartment",
    "apartments",
    "apartment_common",
    "multi_family",
    "multifamily",
    "multifamily_common_area_residential",
    "multifamily_common_area_commercial",
    "commercial_multifamily",
    "hoa",
    "hoa_common",
    "hoa_common_area",
    "hoa_common_area_residential",
    "hoa_common_area_commercial",
    "residential_hoa",
    "residential_common_area",
    "commercial_hoa",
    "business_park",
    "condo_association",
    "common_area",
    "restaurant",
    "restaurant_food_service",
    "food_service",
    "medical",
    "medical_office",
    "clinic",
    "industrial",
    "school",
    "daycare",
    "school_daycare",
    "government",
    "municipal",
    "government_municipal",
  ];
  if (commercialAliases.includes(normalized)) {
    return "commercial";
  }
  const commercialTokens = [
    "commercial",
    "business",
    "office",
    "retail",
    "shop",
    "storefront",
    "plaza",
    "warehouse",
    "apartment",
    "apartments",
    "multifamily",
    "hoa",
    "restaurant",
    "medical",
    "clinic",
    "industrial",
    "school",
    "daycare",
    "government",
    "municipal",
  ];
  const tokens = normalized.split("_").filter(Boolean);
  if (normalized.includes("multi_family")) return "commercial";
  if (normalized.includes("common_area")) return "commercial";
  if (normalized.includes("food_service")) return "commercial";
  if (commercialTokens.some((token) => tokens.includes(token))) return "commercial";
  if (normalized === "residential") return "single_family";
  if (normalized === "single_family" || normalized === "single_family_home") return "single_family";
  if (normalized === "townhome_interior" || normalized === "town_home_interior") return "townhome_interior";
  if (normalized === "townhome" || normalized === "town_home" || normalized === "townhouse") return "townhome_end";
  if (normalized === "duplex") return "duplex";
  if (normalized === "condo_upper" || normalized === "upper_condo") return "condo_upper";
  if (normalized === "condo" || normalized === "condo_ground" || normalized === "condominium") return "condo_ground";
  if ((tokens.includes("townhome") || tokens.includes("townhouse")) && tokens.includes("interior")) return "townhome_interior";
  if (tokens.includes("townhome") || tokens.includes("townhouse")) return "townhome_end";
  if (tokens.includes("town") && tokens.includes("home") && tokens.includes("interior")) return "townhome_interior";
  if (tokens.includes("town") && tokens.includes("home")) return "townhome_end";
  if (tokens.includes("duplex")) return "duplex";
  if ((tokens.includes("condo") || tokens.includes("condominium")) && tokens.includes("upper")) return "condo_upper";
  if (tokens.includes("condo") || tokens.includes("condominium")) return "condo_ground";
  if (tokens.includes("single") || tokens.includes("family") || tokens.includes("home") || tokens.includes("residential")) return "single_family";
  return normalized;
}

const RESIDENTIAL_PROPERTY_TYPES = new Set([
  "single_family",
  "townhome_end",
  "townhome_interior",
  "duplex",
  "condo_ground",
  "condo_upper",
]);

export function isCommercialEstimateInput(input = {}) {
  const commercialFlag = input.isCommercial === true ||
    ["yes", "true", "commercial"].includes(String(input.isCommercial || "").trim().toLowerCase());
  const explicitResidentialOverride = input.isCommercial === false ||
    ["no", "false", "residential"].includes(String(input.isCommercial || "").trim().toLowerCase());
  const propertyType = normalizePropertyType(input.propertyType);
  const hasResidentialPropertyType = RESIDENTIAL_PROPERTY_TYPES.has(propertyType);
  if (!commercialFlag && hasResidentialPropertyType) {
    return false;
  }
  if (explicitResidentialOverride && propertyType !== "commercial") {
    return false;
  }

  return !!(
    commercialFlag ||
    propertyType === "commercial" ||
    normalizePropertyType(input.category) === "commercial" ||
    input.commercialSubtype
  );
}

const LOOKUP_PROPERTY_TYPE_LABELS = {
  single_family: "Single Family",
  townhome_end: "Townhome",
  townhome_interior: "Townhome Interior",
  duplex: "Duplex",
  condo_ground: "Condo",
  condo_upper: "Condo Upper",
};

// The server surfaces 'Unknown' when a lookup resolved no trusted type
// (GATE_UNIT_SCOPE_GUARDRAILS). It autofills NOTHING for the
// classification fields: an unresolved lookup has no classification to
// offer, and writing one would clobber whatever is in the form.
//
// Deliberately not a CLEAR (codex r37 P1): the form does not record which
// values a lookup populated versus which the operator typed, so clearing
// would wipe an operator's explicit Commercial/Condo classification. This
// is strictly better than the pre-change behavior, where an unresolved
// lookup returned 'Single Family' and overwrote the operator's choice with
// a wrong positive label. The remaining gap — a stale classification (and
// stale sqft/lot/stories) left over from a PRIOR address's lookup — needs
// the same autofill-provenance mechanism for both halves and is recorded
// as a follow-up in the PR body.
const UNKNOWN_LOOKUP_PROPERTY_TYPES = new Set(["unknown", "unresolved"]);

export function resolveLookupPropertyTypeAutofill(propertyType, category) {
  const normalizedPropertyType = normalizePropertyType(propertyType);
  // A COMMERCIAL category still classifies (the branch below).
  if (UNKNOWN_LOOKUP_PROPERTY_TYPES.has(normalizedPropertyType)
    && normalizePropertyType(category) !== "commercial") {
    return {};
  }
  if (normalizedPropertyType === "commercial") {
    return { propertyType: "Commercial", isCommercial: "YES" };
  }
  if (LOOKUP_PROPERTY_TYPE_LABELS[normalizedPropertyType]) {
    return {
      propertyType: LOOKUP_PROPERTY_TYPE_LABELS[normalizedPropertyType],
      isCommercial: "NO",
      commercialSubtype: "",
    };
  }

  const normalizedCategory = normalizePropertyType(category);
  if (normalizedCategory === "commercial") {
    return { propertyType: "Commercial", isCommercial: "YES" };
  }
  if (!normalizedPropertyType && LOOKUP_PROPERTY_TYPE_LABELS[normalizedCategory]) {
    return {
      propertyType: LOOKUP_PROPERTY_TYPE_LABELS[normalizedCategory],
      isCommercial: "NO",
      commercialSubtype: "",
    };
  }
  return {};
}

function commercialManualQuoteItem(service, input = {}) {
  const isLawn = service === "commercial_lawn" || service === "lawn_care";
  const canonical = isLawn ? "commercial_lawn" : "commercial_pest";
  const reason = isLawn
    ? "Commercial turf treatment requires manual quote or commercial pilot pricing."
    : "Commercial pest requires manual quote or commercial pilot pricing.";
  return {
    service: canonical,
    name: isLawn ? "Commercial Turf Treatment Program" : "Commercial Pest Control",
    price: null,
    det: reason,
    detail: reason,
    originalRequestedService: isLawn ? "lawn_care" : "pest_control",
    propertyType: "commercial",
    isCommercial: true,
    commercialSubtype: input.commercialSubtype || null,
    commercialPricingMode: "manual_quote",
    quoteRequired: true,
    requiresManualReview: true,
    autoQuoteRequiresAdminApproval: true,
    manualReviewReasons: ["commercial_property_manual_quote_required"],
    reason,
    taxable: !isLawn,
    taxCategory: isLawn ? "lawn_spraying_or_treatment" : "nonresidential_pest_control",
    pricingConfidence: "LOW",
  };
}

const COMMERCIAL_LAWN_FALLBACK_FLAGS = [
  "svcLawn",
  "svcOnetimeLawn",
  "svcTopdress",
  "svcDethatch",
  "svcPlugging",
  "svcTs",
  "svcInjection",
];

const COMMERCIAL_PEST_FALLBACK_FLAGS = [
  "svcPest",
  "svcOnetimePest",
  "svcMosquito",
  "svcOnetimeMosquito",
  "svcTermiteBait",
  "svcRodentBait",
  "svcTrenching",
  "svcBoracare",
  "svcFoam",
  "svcRodentTrap",
  "svcFlea",
  "svcWasp",
  "svcRoach",
  "svcBedbug",
  "svcExclusion",
];

function hasAnySelectedFlag(input = {}, flags = []) {
  return flags.some((flag) => !!input[flag]);
}

function needsCommercialPestFallback(input = {}) {
  return hasAnySelectedFlag(input, COMMERCIAL_PEST_FALLBACK_FLAGS)
    || (Boolean(input.svcPreslab) && input.commercialOneTimeScoped !== true);
}

const LAWN_TABLE_MAX_SQFT = 20000;
const LAWN_FREQS = [6, 9, 12];
const LAWN_PRICING_V2 = {
  targetCollectedMarginFloor: 0.35,
  // Mirrors server constants.LAWN_PRICING_V2.programMinimumMonthly.
  // DISARMED (owner ruling 2026-07-17: "forget all floors") — 0 is the
  // designed disable value; every reader below guards on > 0. Server is
  // authoritative on save.
  programMinimumMonthly: 0,
  // Mirrors server constants.LAWN_PRICING_V2.minimumPerVisitAfterDiscount.
  minimumPerVisitAfterDiscount: 55,
  // Mirrors server constants.LAWN_PRICING_V2.useLawnCostFloor (cost-floor
  // enforcement arm switch, in-code false). A live DB re-arm reaches this
  // fallback engine via applyServerLawnPricingConfig, so the preview's
  // floor SELECTION matches the server-recomputed save (codex P2 on the
  // #2827 main-merge).
  useLawnCostFloor: false,
  // Mirrors server edgeParityFloorArmed (>20k per-app parity floor arm;
  // false = rolled-back edge-parity schedule, caps at every size).
  edgeParityFloorArmed: true,
  // Mirrors server constants.LAWN_PRICING_V2.cadenceFreqDiscountArmed
  // (codex #3274 r3 P1): default ON — the baked grid ships discounted.
  // migrate:down of 20260807120000 writes false on the lawn_pricing_v2 row
  // so a rollback disarms the -4%/-8% runtime caps here too via
  // applyServerLawnPricingConfig; the 2026-07-29 12x-never-above-9x bound
  // is not governed by this switch.
  cadenceFreqDiscountArmed: true,
  pricingMode: 'THIRTY_FIVE_MARGIN_FLOOR',
  // _SPOT_RESERVE (2026-07-17): material budgets now fund the protocol
  // spot-treatment reserves (owner-approved) — estimates stamped with the
  // prior _DENSE_35_FLOOR were priced on scheduled-only budgets.
  // _LADDER_CAP (2026-07-29): Premium 12x column retuned + cap so 12x
  // per-app never exceeds 9x per-app (server mirror).
  // _GRID_500 (2026-08-04): 500-sqft re-grid + sub-3,000 taper + basic/4x
  // retirement — fallback saves must stamp the schedule they priced on
  // (codex #3190 P2), and applyServerLawnPricingConfig below syncs the live
  // row's version so a mid-flight admin change stamps correctly too.
  // _FREQ_DISCOUNT (2026-08-07): 9x/12x carry a -4%/-8% per-application
  // discount off the 6x anchor (server mirror).
  // _EDGE_PARITY (2026-08-07, owner ruling on #3274): >20k extrapolated
  // 9x/12x carry a per-app parity floor against the 6x anchor (server
  // mirror) — the discount ends at the table edge.
  pricingVersion: 'LAWN_PRICING_V2_EDGE_PARITY',
  laborRateLoaded: 35,
  equipmentReservePerVisit: 0,
  adminAnnualDefault: 51,
  callbackReservePerVisitDefault: 2,
  laborMinutesBase: 12,
  laborMinutesPer1000Sqft: 2.5,
  defaultRouteDensity: 'DENSE',
  routeDensityMinutes: { DENSE: 5, NORMAL: 10, LOOSE: 15, SPARSE: 20 },
};
// Captured at module load, BEFORE applyServerLawnPricingConfig can mutate
// the object: the kill-value reset below must restore the declared in-code
// default, not a duplicated string that goes stale when the version
// advances (pre-push audit P1 on #3274 — the reset stamped retired
// _GRID_500 under freshly _FREQ_DISCOUNT-priced fallback estimates).
const LAWN_PRICING_V2_DEFAULT_VERSION = LAWN_PRICING_V2.pricingVersion;
// 6x/standard retired for new sales 2026-09-24 (server LAWN_TIERS.standard.hidden).
let lawnStandardHidden = true;
// Live server override for the lawn program minimum. The static 0 above is
// only the DISARMED default — a live DB re-arm (pricing_config
// lawn_pricing_v2.programMinimumMonthly, the documented no-deploy path) must
// reach this fallback engine too, or estimates without an enriched property
// would preview/save below-minimum rows the public route then refuses to
// accept (codex P1 on #2827). EstimatePage fetches the row on mount and
// applies it here; on any fetch failure the disarmed default (0) stands.
function lawnMinVisitAnnualFor(rowOrVisits) {
  const perVisit = Number(LAWN_PRICING_V2.minimumPerVisitAfterDiscount);
  const v = Number(rowOrVisits && typeof rowOrVisits === 'object' ? rowOrVisits.v : rowOrVisits);
  return Number.isFinite(perVisit) && perVisit > 0 && Number.isFinite(v) && v > 0
    ? Math.round(perVisit * v * 100) / 100
    : 0;
}

function applyLawnListNetMinimum(row) {
  const minAnnual = lawnMinVisitAnnualFor(row.f.v);
  if (row.ann > 0 && minAnnual > row.ann) {
    row.ann = minAnnual;
    row.minimumAfterDiscountApplied = true;
    row.minimumAfterDiscountPerVisit = Number(LAWN_PRICING_V2.minimumPerVisitAfterDiscount);
  }
}

export function applyServerLawnPricingConfig(config) {
  const n = Number(config?.programMinimumMonthly);
  LAWN_PRICING_V2.programMinimumMonthly = Number.isFinite(n) && n > 0 ? n : 0;
  const rawMinPerVisit = config?.minimumPerVisitAfterDiscount;
  const minPerVisit = Number(rawMinPerVisit);
  LAWN_PRICING_V2.minimumPerVisitAfterDiscount = rawMinPerVisit != null
    && rawMinPerVisit !== ''
    && typeof rawMinPerVisit !== 'boolean'
    && Number.isFinite(minPerVisit)
    && minPerVisit >= 0
    ? minPerVisit
    : 55;
  // Cost-floor enforcement arm switch rides the same row — absent/non-true
  // resolves to the disarmed default, exactly like db-bridge on the server.
  LAWN_PRICING_V2.useLawnCostFloor = config?.useLawnCostFloor === true;
  // Cadence discount arm switch: ONLY an explicit false disarms (written by
  // migrate:down of 20260807120000); absent/invalid restores the in-code
  // armed default — same kill-value shape as the version stamp below.
  LAWN_PRICING_V2.cadenceFreqDiscountArmed = config?.cadenceFreqDiscountArmed !== false;
  // >20k edge-parity floor arm (same kill-value shape; migrate:down of
  // 20260808000000 writes false to revert behavior with the version label).
  LAWN_PRICING_V2.edgeParityFloorArmed = config?.edgeParityFloorArmed !== false;
  // Version stamp rides the same row too (codex #3190 P2): fallback saves
  // stamp the pricing schedule they were priced under, so the live DB value
  // wins over the baked default; absent/invalid resets the in-code default —
  // the kill-value pattern.
  const version = typeof config?.pricingVersion === 'string' ? config.pricingVersion.trim() : '';
  LAWN_PRICING_V2.pricingVersion = version || LAWN_PRICING_V2_DEFAULT_VERSION;
  applyServerLawnTierConfig(config);
  return LAWN_PRICING_V2.programMinimumMonthly;
}

// 6x/standard sellability — mirrors db-bridge: tiers.standard.hidden wins,
// else customerFacing is its inverse; absent restores the in-code default
// (hidden since 2026-09-24), so a DB re-enable reaches this engine too.
// Exported alone for surfaces (EstimateToolViewV2) that read only the tier
// metadata off the lawn_pricing_v2 row.
export function applyServerLawnTierConfig(config) {
  const standardMeta = config?.tiers?.standard;
  if (typeof standardMeta?.hidden === 'boolean') lawnStandardHidden = standardMeta.hidden;
  else if (typeof standardMeta?.customerFacing === 'boolean') lawnStandardHidden = !standardMeta.customerFacing;
  else lawnStandardHidden = true;
  setLawnStandardRetired(lawnStandardHidden);
  return !lawnStandardHidden;
}

// Is the 6x lawn tier currently sold? The estimator dropdown reads this.
export function isLawnStandardSold() {
  return !lawnStandardHidden;
}

// Mirrors server constants PEST enforceFloorPostDiscount (the pest_base
// enforce_floor_post_discount DB key, in-code false). While armed, the
// fallback engine stamps floorPa/floorAnn/floorMo on pest tiers and applies
// the WaveGuard give-back — matching the server's applyMarginGuard lift —
// so a no-enriched-profile pest estimate can't be saved/accepted below the
// re-armed floor (codex P2 round 8 on #2827).
const PEST_BASE = { enforceFloorPostDiscount: false, floorPerVisit: 89, basePerVisit: 112 };

// One-time pest for NEW quotes (owner 2026-11-26, "only new estimtes"): the multiple and the minimum over the first visit of a plan
// are CODE constants, as on the server (ONE_TIME.pest.newRule): not a Setting, so nothing fetched, nothing that moves a price on a
// link already sent. The floor is the client's existing $199, as before this rule.
const ONE_TIME_PEST_NEW_RULE = Object.freeze({ floor: 199, multiplier: 1.8, firstVisitBufferPct: 0.1 });

// The list for a quarterly visit on a new quote: the multiple, or the minimum over the first visit of a plan, whichever is more,
// then the floor. Mirrors server one-time-pest-price.js newRuleListPrice; cents first, then whole dollars, as the server does.
export function oneTimePestNewRuleList(quarterlyBase) {
  const live = ONE_TIME_PEST_NEW_RULE;
  const bufferPrice = Math.round(Math.round((quarterlyBase + 99) * (1 + live.firstVisitBufferPct) * 100) / 100);
  return Math.max(live.floor, Math.round(quarterlyBase * live.multiplier), bufferPrice);
}

// The amount the estimate page / preview shows beside a plan: the list, then strictly above visit 1 (the same clamp the engine
// applies). At the fixed 10% the list already clears visit 1 for every home; the clamp is kept so the two stay one rule.
export function oneTimePestNewRuleChoice(quarterlyBase) {
  const floored = oneTimePestNewRuleList(quarterlyBase);
  const visitOne = Math.round((quarterlyBase + 99) * 100) / 100;
  return floored <= visitOne ? visitOne + 1 : floored;
}

const CLIENT_PEST_BASE_BRACKETS = [
  { at: 800, adj: -15 }, { at: 1200, adj: -10 }, { at: 1500, adj: -5 },
  { at: 1750, adj: -5 }, { at: 2000, adj: 0 }, { at: 2500, adj: 3 },
  { at: 3000, adj: 6 }, { at: 4000, adj: 10 }, { at: 5500, adj: 16 },
];
const CLIENT_PEST_LARGE_OVERRIDES = { 3000: 12, 4000: 20, 5500: 32 };

function clientPestFootprintBrackets(useLargeHomeBrackets) {
  if (!useLargeHomeBrackets) return CLIENT_PEST_BASE_BRACKETS;
  return CLIENT_PEST_BASE_BRACKETS.map((b) => (
    b.at in CLIENT_PEST_LARGE_OVERRIDES ? { at: b.at, adj: CLIENT_PEST_LARGE_OVERRIDES[b.at] } : b
  ));
}

function clientOneTimePestWithClamp(discountedOneTimePrice, quarterlyBase, inputs, isRC) {
  const fp = Math.max(ONE_TIME_PEST_NEW_RULE.floor, discountedOneTimePrice);
  const unclamp = isRC && inputs.oneTimePestMemberPerkUnclamped === true;
  return !unclamp && fp <= quarterlyBase + 99 ? quarterlyBase + 100 : fp;
}

export function applyServerPestPricingConfig(config) {
  PEST_BASE.enforceFloorPostDiscount = (
    config?.enforce_floor_post_discount ?? config?.enforceFloorPostDiscount
  ) === true;
  // Live-configurable per-visit base (pest_base.base) — the same value the
  // server prices from (PEST.base, db-bridge synced), so an env whose base
  // was admin-tuned away from the in-code 112 previews and saves fallback
  // estimates at the SAME base the server recompute uses (pre-push codex
  // P0 on this PR). Absent/invalid resets the in-code default — the
  // kill-value pattern — and rounding mirrors the bridge's whole-dollar r().
  const base = Number(config?.base);
  PEST_BASE.basePerVisit = Number.isFinite(base) && base > 0
    ? Math.round(base)
    : 112;
  // Live-configurable per-visit floor (pest_base.floor) — the same value the
  // server's pestProgramFloorPerVisit reads (PEST.floor, db-bridge synced),
  // so a re-arm at a floor other than $89 stamps/gives back the SAME floor
  // the server normalizes and view/accept clamps at (pre-push codex P0,
  // round 9 on #2827). Absent/invalid resets the in-code default — the
  // kill-value pattern. ROUNDING MUST MIRROR THE BRIDGE: db-bridge applies
  // r() (whole-dollar round; PROCESSING_ADJUSTMENT is 1.00) to
  // pest_base.floor, so a fractional configured floor like $89.50 becomes
  // $90 server-side — a cents-keeping client would price the bound tier
  // BELOW the server floor and the save gate would 409 every fallback save.
  const floor = Number(config?.floor);
  PEST_BASE.floorPerVisit = Number.isFinite(floor) && floor > 0
    ? Math.round(floor)
    : 89;
  return PEST_BASE.enforceFloorPostDiscount;
}

// Termite bond quarterly rates by term — DB-tunable via
// pricing_config.termite_bond (db-bridge synced server-side). The fallback
// engine must preview the LIVE rates (pre-push P1 on #2915): a baked table
// would make every selected-bond fallback quote unsavable after an admin
// rate edit (assertLiveTermiteBondRates fails the save closed, and
// "recalculate" would reprice from the same stale table). Absent/invalid
// values reset the in-code defaults — the kill-value pattern. CENT
// precision mirrors the bridge's bondRate() (never the whole-dollar r()).
const TERMITE_BOND_RATES = { '1yr': 60, '5yr': 54, '10yr': 45 };
const TERMITE_BOND_DEFAULT_RATES = { '1yr': 60, '5yr': 54, '10yr': 45 };
const TERMITE_BOND_TERM_META = {
  '1yr': { label: '1-Year', years: 1 },
  '5yr': { label: '5-Year', years: 5 },
  '10yr': { label: '10-Year', years: 10 },
};

export function applyServerTermiteBondPricingConfig(config) {
  const rate = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null;
  };
  TERMITE_BOND_RATES['1yr'] = rate(config?.term_1yr) ?? TERMITE_BOND_DEFAULT_RATES['1yr'];
  TERMITE_BOND_RATES['5yr'] = rate(config?.term_5yr) ?? TERMITE_BOND_DEFAULT_RATES['5yr'];
  TERMITE_BOND_RATES['10yr'] = rate(config?.term_10yr) ?? TERMITE_BOND_DEFAULT_RATES['10yr'];
  return { ...TERMITE_BOND_RATES };
}

// Station rental amortization horizon — DB-tunable via
// pricing_config.termite_rental (db-bridge synced server-side). Same
// live-rates posture as the bond table above: the fallback engine must
// preview what the server will price, or an admin horizon change silently
// diverges the fallback quote from the saved one. Absent/invalid resets the
// in-code default (kill-value pattern). Whole quarters only, matching the
// bridge — a fractional horizon has no business meaning.
const TERMITE_RENTAL_DEFAULT_QUARTERS = 20;
let TERMITE_RENTAL_QUARTERS = TERMITE_RENTAL_DEFAULT_QUARTERS;

export function applyServerTermiteRentalPricingConfig(config) {
  const n = Number(config?.recovery_quarters ?? config?.recoveryQuarters);
  TERMITE_RENTAL_QUARTERS = Number.isFinite(n) && n > 0
    ? Math.round(n)
    : TERMITE_RENTAL_DEFAULT_QUARTERS;
  return TERMITE_RENTAL_QUARTERS;
}

// Station hardware cost basis (plan 2026-09-03 §A1) — DB-tunable via
// pricing_config.termite_install AND, on the server, overlaid by the
// inventory catalog link. GET /admin/pricing-config/termite_install serves
// the ENGINE'S effective values under `effective` (station cost + its
// source), so this fallback previews — and stamps — the same hardware cost
// the server will price. Same live-rates posture as the appliers above;
// absent/invalid resets the in-code default (kill-value pattern).
const TERMITE_INSTALL_DEFAULTS = Object.freeze({
  trelonaStationCost: 24.00, // $384 / 16-station box (owner 2026-09-02)
  trelonaStationCostSource: 'config',
  cartridgeCostSource: 'config',
  advanceStationCost: 13.16,
  laborMaterial: 5.25,
  misc: 0.75,
  multiplier: 1.45,
  minStations: 8,
});
let TERMITE_INSTALL = { ...TERMITE_INSTALL_DEFAULTS };
const positiveNumber = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);
const nonNegativeNumber = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : null);
// One row per knob: the engine-effective key first, then the row aliases the
// server bridge reads, then the in-code default (table-driven so the applier
// carries no per-key branching — codex #4313 r5 P2).
const TERMITE_INSTALL_KNOBS = [
  { key: 'trelonaStationCost', effective: 'trelona_station_cost', row: ['trelona_bait', 'trelona_station_cost'], parse: positiveNumber },
  { key: 'advanceStationCost', effective: 'advance_station_cost', row: ['advance_bait', 'advance_station_cost'], parse: positiveNumber },
  { key: 'laborMaterial', effective: 'labor_material_per_station', row: ['labor_per_station', 'labor_material_per_station'], parse: nonNegativeNumber },
  { key: 'misc', effective: 'misc_per_station', row: ['misc_per_station'], parse: nonNegativeNumber },
  { key: 'multiplier', effective: 'install_multiplier', row: ['multiplier', 'install_multiplier'], parse: positiveNumber },
  { key: 'minStations', effective: 'min_stations', row: ['min_stations', 'minStations'], parse: positiveNumber },
];
function firstParsed(parse, source, keys) {
  for (const k of keys) {
    const v = source ? parse(source[k]) : null;
    if (v != null) return v;
  }
  return null;
}

export function applyServerTermiteInstallPricingConfig(config, effective = config?.effective) {
  const eff = effective && typeof effective === 'object' ? effective : null;
  const row = config && typeof config === 'object' ? config : null;
  const next = { ...TERMITE_INSTALL_DEFAULTS };
  for (const knob of TERMITE_INSTALL_KNOBS) {
    next[knob.key] = firstParsed(knob.parse, eff, [knob.effective]) ?? firstParsed(knob.parse, row, knob.row) ?? TERMITE_INSTALL_DEFAULTS[knob.key];
  }
  // Provenance rides only with an effective value (the row alone is 'config').
  next.trelonaStationCostSource = eff?.trelona_station_cost_source === 'catalog' && firstParsed(positiveNumber, eff, ['trelona_station_cost']) != null ? 'catalog' : 'config';
  next.cartridgeCostSource = eff?.cartridge_cost_source === 'catalog' ? 'catalog' : 'config';
  TERMITE_INSTALL = next;
  return { ...TERMITE_INSTALL };
}

// Station-check brackets (owner 2026-07-28) — DB-tunable via
// pricing_config.termite_monitoring, same live-rates posture as the bond and
// rental appliers above. monthly = base + step × max(0, ceil(sta/bracket)−2):
// ≤10 stations $19 · 11-15 $24 · 16-20 $29 · 21-25 $34 · … The flat
// Basic/Premier tiers are retired (Premier was never defined or sold).
const TERMITE_MONITORING_DEFAULTS = { baseMonthly: 19, stepMonthly: 5, bracketStations: 5 };
let TERMITE_MONITORING = { ...TERMITE_MONITORING_DEFAULTS };

// Rodent bait footprint brackets (owner 2026-08-29) — DB-tunable via
// pricing_config.rodent_bait_brackets + rodent_setup_fee (admin-editable
// since #3591), same live-rates posture as the termite appliers above: the
// retained fallback must price from what the server will use, or a save
// that lands on the CLIENT_FALLBACK path (no replayable inputs / server
// recompute error) is sent and accepted at a stale literal ladder (codex
// #3591 r10 P1). Cents-preserving, mirroring db-bridge.
const RODENT_BAIT_DEFAULTS = {
  brackets: [
    { maxSqFt: 1750, stations: 4, perVisit: 79 },
    { maxSqFt: 2750, stations: 5, perVisit: 89 },
    { maxSqFt: 3750, stations: 6, perVisit: 99 },
    { maxSqFt: 4750, stations: 7, perVisit: 109 },
    { maxSqFt: 5750, stations: 8, perVisit: 119 },
    { maxSqFt: 6750, stations: 9, perVisit: 129 },
  ],
  extension: { perSqFt: 1000, stationsPerStep: 1, perVisitPerStep: 10 },
  setupFee: 99,
  // pricing_config.rodent_waveguard (admin-editable): tier-counted and
  // bundle-%-discountable by default (owner 2026-08-29).
  tierQualifier: true,
  excludeFromPctDiscount: false,
};
let RODENT_BAIT = {
  brackets: RODENT_BAIT_DEFAULTS.brackets.map((b) => ({ ...b })),
  extension: { ...RODENT_BAIT_DEFAULTS.extension },
  setupFee: RODENT_BAIT_DEFAULTS.setupFee,
  tierQualifier: RODENT_BAIT_DEFAULTS.tierQualifier,
  excludeFromPctDiscount: RODENT_BAIT_DEFAULTS.excludeFromPctDiscount,
};

export function applyServerRodentBaitBracketsPricingConfig(config) {
  const cents = (v) => Math.round(Number(v) * 100) / 100;
  const parsed = (Array.isArray(config?.brackets) ? config.brackets : [])
    .map((b) => ({
      maxSqFt: Number(b?.max_sq_ft ?? b?.maxSqFt),
      stations: Number(b?.stations),
      perVisit: cents(b?.per_visit ?? b?.perVisit),
    }))
    .filter((b) => Number.isFinite(b.maxSqFt) && b.maxSqFt > 0
      && Number.isFinite(b.stations) && b.stations > 0
      && Number.isFinite(b.perVisit) && b.perVisit > 0)
    .sort((a, b) => a.maxSqFt - b.maxSqFt);
  const ext = config?.extension || {};
  const perSqFt = Number(ext.per_sq_ft ?? ext.perSqFt);
  const stationsPerStep = Number(ext.stations_per_step ?? ext.stationsPerStep);
  const perVisitPerStep = Number(ext.per_visit_per_step ?? ext.perVisitPerStep);
  RODENT_BAIT = {
    brackets: parsed.length ? parsed : RODENT_BAIT_DEFAULTS.brackets.map((b) => ({ ...b })),
    extension: {
      perSqFt: Number.isFinite(perSqFt) && perSqFt > 0 ? perSqFt : RODENT_BAIT_DEFAULTS.extension.perSqFt,
      stationsPerStep: Number.isInteger(stationsPerStep) && stationsPerStep >= 0
        ? stationsPerStep
        : RODENT_BAIT_DEFAULTS.extension.stationsPerStep,
      perVisitPerStep: Number.isFinite(perVisitPerStep) && perVisitPerStep > 0
        ? cents(perVisitPerStep)
        : RODENT_BAIT_DEFAULTS.extension.perVisitPerStep,
    },
    setupFee: RODENT_BAIT.setupFee,
    tierQualifier: RODENT_BAIT.tierQualifier,
    excludeFromPctDiscount: RODENT_BAIT.excludeFromPctDiscount,
  };
  return { ...RODENT_BAIT, brackets: RODENT_BAIT.brackets.map((b) => ({ ...b })) };
}

// The live WaveGuard posture (codex #3591 r12 P1): the server's qualifying
// and %-exclusion maps follow pricing_config.rodent_waveguard, so a
// CLIENT_FALLBACK save must count/discount rodent exactly as generateEstimate
// would. Booleans only; anything else keeps the current value.
export function applyServerRodentWaveguardPricingConfig(config) {
  RODENT_BAIT = {
    ...RODENT_BAIT,
    tierQualifier: typeof config?.tier_qualifier === 'boolean'
      ? config.tier_qualifier
      : (config == null ? RODENT_BAIT_DEFAULTS.tierQualifier : RODENT_BAIT.tierQualifier),
    excludeFromPctDiscount: typeof config?.exclude_from_pct_discount === 'boolean'
      ? config.exclude_from_pct_discount
      : (config == null ? RODENT_BAIT_DEFAULTS.excludeFromPctDiscount : RODENT_BAIT.excludeFromPctDiscount),
  };
  return { tierQualifier: RODENT_BAIT.tierQualifier, excludeFromPctDiscount: RODENT_BAIT.excludeFromPctDiscount };
}

export function rodentBaitWaveguardFlags() {
  return { tierQualifier: RODENT_BAIT.tierQualifier, excludeFromPctDiscount: RODENT_BAIT.excludeFromPctDiscount };
}

// True when a service picked on the estimate form CAN read Tree density. The
// estimate tool shows the Tree density box only then; the form value itself
// always flows unchanged (hidden, never cleared).
//
// Service-level on purpose. Whether a picked service reads the density for
// THIS estimate also depends on other inputs (a tree count, a measured lawn
// area, the exterior flea area, a commercial property). The form does not
// mirror those engine rules: one missed case would hide a control that
// changes a price. So the box may show where it changes nothing, as it did on
// every estimate before, and it hides only when no picked service has any
// read of it. Add a service's flag here when its pricer starts to read
// tree density.
//
// Readers (server pricing-engine): Tree & Shrub (the no-count tree estimate),
// recurring mosquito (tree pressure, monthly recommendation), the lawn family
// priced from lawn area (the fallback lawn estimate's complexity score and
// the "heavy tree canopy" turf review; commercial lawn too), and the flea
// exterior spray (its tree-density adjustment). Non-readers: recurring and
// one-time pest (owner directive 2026-07-30), one-time mosquito, misting,
// palm injection, plugging, termite, rodent and the other specialty services.
export function pickedServiceCanReadTreeDensity(form = {}) {
  return !!(
    form.svcTs ||
    form.svcMosquito ||
    form.svcLawn ||
    form.svcOnetimeLawn ||
    form.svcDethatch ||
    form.svcTopdress ||
    form.svcFleaExterior
  );
}

// Estimator panel note for the rodent bait row, derived from the EMITTED
// result (row-level tier/discount posture + whether the setup line fired)
// and the live setup fee — never the migration-default literals (codex
// #3591 r13 P2): staff read the policy the estimate they are about to send
// actually follows.
export function rodentBaitPolicyNote(E = {}) {
  const row = (E?.recurring?.services || []).find((s) => s?.service === 'rodent_bait');
  if (!row) return 'Not included in WaveGuard bundle discount — priced separately';
  const setupLine = (E?.oneTime?.items || []).find((i) => i?.service === 'rodent_bait_setup');
  const counts = row.countsTowardWaveGuardTier !== false && row.tierQualifier !== false;
  const discountable = row.discountable !== false && row.excludeFromPctDiscount !== true;
  // The EMITTED row's amount is the frozen figure the customer sees and
  // acceptance invoices; the live config is only the fallback when no row
  // fired (codex #3591 r22 P2).
  const fee = setupLine && Number(setupLine.price) > 0
    ? Number(setupLine.price)
    : (Number(RODENT_BAIT.setupFee) || 0);
  const feeText = fee > 0
    ? (setupLine
      ? `$${fee} setup applies (no other qualifying service)`
      : `$${fee} setup waived (another qualifying service / member)`)
    : 'no setup fee';
  return `${counts ? 'WaveGuard qualifying service' : 'Not counted toward the WaveGuard tier'} — ${discountable ? 'tier discount applies' : 'excluded from the tier %'}; ${feeText}`;
}

// Zero is the documented "fee disabled" value; a missing row keeps the
// in-code default (same as db-bridge).
// The per-visit palm minimum (pricing_config.palm_pricing.min_per_visit, applied the way the server's db-bridge does):
// the fallback's gross visit price and the cap on the per-palm credit both read it. Default $75.
const PALM_MIN_PER_VISIT_DEFAULT = 75;
let PALM_MIN_PER_VISIT = PALM_MIN_PER_VISIT_DEFAULT;
export function applyServerPalmPricingConfig(config) {
  const min = Number(config?.min_per_visit);
  PALM_MIN_PER_VISIT = Number.isFinite(min) && min > 0 ? min : PALM_MIN_PER_VISIT_DEFAULT;
  return PALM_MIN_PER_VISIT;
}

export function applyServerRodentSetupFeePricingConfig(config) {
  const fee = Number(config?.value);
  RODENT_BAIT = {
    ...RODENT_BAIT,
    setupFee: Number.isFinite(fee) && fee >= 0 ? Math.round(fee * 100) / 100 : RODENT_BAIT_DEFAULTS.setupFee,
  };
  return RODENT_BAIT.setupFee;
}

export function rodentBaitBracketForFootprint(footprintSqFt) {
  const fpEff = Number(footprintSqFt) > 0 ? Number(footprintSqFt) : 2500;
  const found = RODENT_BAIT.brackets.find((b) => fpEff <= b.maxSqFt);
  if (found) return { stations: found.stations, perVisit: found.perVisit, extended: false };
  const top = RODENT_BAIT.brackets[RODENT_BAIT.brackets.length - 1];
  const ext = RODENT_BAIT.extension;
  const steps = Math.ceil((fpEff - top.maxSqFt) / ext.perSqFt);
  return {
    stations: top.stations + steps * ext.stationsPerStep,
    perVisit: Math.round((top.perVisit + steps * ext.perVisitPerStep) * 100) / 100,
    extended: true,
  };
}

export function rodentBaitSetupFee() {
  return RODENT_BAIT.setupFee;
}

export function applyServerTermiteMonitoringPricingConfig(config) {
  const pos = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);
  const nonNeg = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : null);
  // Whole dollars, matching the server validator + bridge — cents cannot
  // survive the engine's whole-dollar annualization.
  TERMITE_MONITORING = {
    baseMonthly: Math.round(pos(config?.base_monthly) ?? TERMITE_MONITORING_DEFAULTS.baseMonthly),
    stepMonthly: Math.round(nonNeg(config?.step_monthly) ?? TERMITE_MONITORING_DEFAULTS.stepMonthly),
    bracketStations: pos(config?.bracket_stations)
      ? Math.round(Number(config.bracket_stations))
      : TERMITE_MONITORING_DEFAULTS.bracketStations,
  };
  return { ...TERMITE_MONITORING };
}

// Annual monitoring plan knobs — DB-tunable via pricing_config.termite_annual_plan
// (mirrored in db-bridge.js). Keeps browser fallback previews and snapshots
// aligned with server pricing.
const TERMITE_ANNUAL_PLAN_DEFAULTS = Object.freeze({
  setupPerStation: 30,
  setupFirstStations: 8,
  setupPerStationAfter: null, // null = the same rate for every station
  annualBase: 249,
  annualStep: 50,
  bracketStations: 5,
  bracketFloor: 10,
});
let TERMITE_ANNUAL_PLAN = { ...TERMITE_ANNUAL_PLAN_DEFAULTS };

const TERMITE_ANNUAL_PLAN_KNOBS = [
  ['setupPerStation', 'setup_per_station', (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v) * 100) / 100 : null)],
  ['setupFirstStations', 'setup_first_stations', (v) => (Number.isInteger(Number(v)) && Number(v) >= 1 ? Number(v) : null)],
  ['setupPerStationAfter', 'setup_per_station_after', (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v) * 100) / 100 : null)],
  ['annualBase', 'annual_base', (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v) * 100) / 100 : null)],
  ['annualStep', 'annual_step', (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.round(Number(v) * 100) / 100 : null)],
  ['bracketStations', 'bracket_stations', (v) => (Number.isInteger(Number(v)) && Number(v) >= 1 ? Number(v) : null)],
  ['bracketFloor', 'bracket_floor', (v) => (Number.isInteger(Number(v)) && Number(v) >= 0 ? Number(v) : null)],
];

export function applyServerTermiteAnnualPlanPricingConfig(config) {
  const ap = config && typeof config === 'object' && !Array.isArray(config) ? config : null;
  const next = { ...TERMITE_ANNUAL_PLAN_DEFAULTS };
  if (ap) {
    for (const [camel, snake, parse] of TERMITE_ANNUAL_PLAN_KNOBS) {
      const parsed = firstParsed(parse, ap, [snake, camel]);
      if (parsed != null) next[camel] = parsed;
    }
  }
  TERMITE_ANNUAL_PLAN = next;
  return { ...TERMITE_ANNUAL_PLAN };
}

// Bora-Care V1 & Attic V2 knobs — DB-tunable via pricing_config.onetime_boracare
// (mirrored in db-bridge.js). Keeps browser fallback previews aligned with server pricing.
const BORACARE_PRICING_DEFAULTS = Object.freeze({
  galCost: 91.98,
  coverage: 275,
  equipCost: 17.50,
  marginDivisor: 0.45,
  minJobPrice: 150,
  surfaceLaborSqFtPerHour: 640,
  laborRate: null,
  finishedSqFtPerGal: 400,
  woodMultiplierStandard: 3.5,
  woodMultiplierTall: 4.5,
  solutionPartsCurative: 2,
  solutionPartsPreventative: 6,
  difficultyLaborMultiplier: 1.4,
  tankSizeGal: 4,
  baseTankCount: 3,
  refillHrsPerTank: 0.25,
  maxLaborHrsStandard: 8,
  maxLaborHrsMultiDay: 12,
  atticV2Available: false,
});
let BORACARE_PRICING = { ...BORACARE_PRICING_DEFAULTS };

const unitDivisorNumber = (v) => (v != null && v !== '' && Number.isFinite(Number(v)) && Number(v) > 0 && Number(v) < 1 ? Number(v) : null);
const strictPos = (v) => (v != null && v !== '' ? positiveNumber(v) : null);
const strictNonNeg = (v) => (v != null && v !== '' ? nonNegativeNumber(v) : null);

const BORACARE_TOP_KNOBS = [
  ['galCost', ['bc_gal', 'galCost', 'gal_cost'], strictPos],
  ['coverage', ['bc_cov', 'coverage', 'coverage_sqft'], strictPos],
  ['equipCost', ['bc_equip', 'equipCost', 'equip_cost'], strictNonNeg],
  ['marginDivisor', ['marginDivisor', 'margin_divisor'], unitDivisorNumber],
  ['minJobPrice', ['min_job_price', 'minJobPrice'], strictNonNeg],
  ['surfaceLaborSqFtPerHour', ['surface_labor_sqft_per_hr', 'surfaceLaborSqFtPerHour'], strictPos],
  ['laborRate', ['labor_rate', 'laborRate'], strictPos],
];
const BORACARE_V2_KNOBS = [
  ['finishedSqFtPerGal', ['finished_sqft_per_gal', 'finishedSqFtPerGal'], strictPos],
  ['woodMultiplierStandard', ['wood_multiplier_standard', 'woodMultiplierStandard'], strictPos],
  ['woodMultiplierTall', ['wood_multiplier_tall', 'woodMultiplierTall'], strictPos],
  ['solutionPartsCurative', ['solution_parts_curative', 'solutionPartsCurative'], strictPos],
  ['solutionPartsPreventative', ['solution_parts_preventative', 'solutionPartsPreventative'], strictPos],
  ['difficultyLaborMultiplier', ['difficulty_labor_multiplier', 'difficultyLaborMultiplier'], strictPos],
  ['tankSizeGal', ['tank_size_gal', 'tankSizeGal'], strictPos],
  ['baseTankCount', ['base_tank_count', 'baseTankCount'], strictNonNeg],
  ['refillHrsPerTank', ['refill_hrs_per_tank', 'refillHrsPerTank'], strictNonNeg],
  ['maxLaborHrsStandard', ['max_labor_hrs_standard', 'maxLaborHrsStandard'], strictPos],
  ['maxLaborHrsMultiDay', ['max_labor_hrs_multiday', 'maxLaborHrsMultiDay'], strictPos],
];

const plainRecordOrNull = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);

function applyBoraCareKnobGroup(next, knobs, primary, fallback = null) {
  if (!primary) return;
  for (const [key, aliases, parse] of knobs) {
    const parsed = firstParsed(parse, primary, aliases) ?? firstParsed(parse, fallback, aliases);
    if (parsed != null) next[key] = parsed;
  }
}

const BORACARE_EFFECTIVE_KNOBS = [
  ['galCost', ['bc_gal', 'galCost', 'gal_cost'], strictPos],
  ['laborRate', ['labor_rate', 'laborRate'], strictPos],
];

export function applyServerBoraCarePricingConfig(config, effective = config?.effective, atticV2Available = null) {
  const bc = plainRecordOrNull(config);
  const eff = plainRecordOrNull(effective);
  const next = { ...BORACARE_PRICING_DEFAULTS };
  applyBoraCareKnobGroup(next, BORACARE_TOP_KNOBS, bc);
  applyBoraCareKnobGroup(next, BORACARE_V2_KNOBS, plainRecordOrNull(bc?.attic_v2) || plainRecordOrNull(bc?.atticV2) || bc, bc);
  applyBoraCareKnobGroup(next, BORACARE_EFFECTIVE_KNOBS, eff);
  const gateFlag = [atticV2Available, eff?.attic_v2_available, bc?.boraCareAtticV2].find((v) => typeof v === 'boolean');
  if (gateFlag !== undefined) next.atticV2Available = gateFlag;
  BORACARE_PRICING = next;
  return { ...BORACARE_PRICING };
}

// Mirrors server termiteMonitoringMonthlyForStations exactly.
function termiteMonitoringMonthly(stations) {
  const m = TERMITE_MONITORING;
  const steps = Math.max(0, Math.ceil(Math.max(1, Number(stations) || 0) / m.bracketStations) - 2);
  return Math.round((m.baseMonthly + steps * m.stepMonthly) * 100) / 100;
}

// Mirrors server priceTermiteStationRental: whole-dollar per-application
// uplift, annual = x4. Returns null when there is nothing worth billing.
function termiteStationRentalLine(installPrice) {
  const price = Number(installPrice);
  if (!Number.isFinite(price) || price <= 0) return null;
  const perApp = Math.round(price / TERMITE_RENTAL_QUARTERS);
  if (perApp <= 0) return null;
  const annual = Math.round(perApp * 4 * 100) / 100;
  return {
    perApp,
    annual,
    monthly: Math.round((annual / 12) * 100) / 100,
    retailValue: Math.round(price),
    recoveryQuarters: TERMITE_RENTAL_QUARTERS,
  };
}

function termiteBondOptionsTable() {
  return ['1yr', '5yr', '10yr'].map((key) => {
    const quarterly = TERMITE_BOND_RATES[key];
    const annual = Math.round(quarterly * 4 * 100) / 100;
    const meta = TERMITE_BOND_TERM_META[key];
    return {
      key,
      label: meta.label,
      years: meta.years,
      quarterly,
      perApp: quarterly,
      annual,
      monthly: Math.round((annual / 12) * 100) / 100,
      name: `Termite Bond (${meta.label} Term)`,
      serviceKey: `termite_bond_${key}`,
    };
  });
}

// Admin-facing low-margin review notes (owner ruling 2026-07-17: margins are
// surfaced, never enforced). Reads the engine's report-only signals off a
// mapped estimate result — the marginWarnings array plus the per-line
// belowMarginFloor / belowProgramFloor / finalMargin flags on results.pest
// and results.tsMeta — and returns plain strings for the estimator's
// Pricing Review Notes panel. Nothing here moves a price; the owner adjusts
// the line in the estimator if it reads too thin.
export function collectMarginReviewNotes(E) {
  if (!E || typeof E !== "object") return [];
  const notes = [];
  const pct = (ratio) => {
    const n = Number(ratio);
    return Number.isFinite(n) ? `${(Math.round(n * 1000) / 10).toFixed(1)}%` : null;
  };
  const money = (value) => {
    const n = Number(value);
    return Number.isFinite(n) ? `$${(Math.round(n * 100) / 100).toFixed(2)}` : null;
  };
  const SERVICE_LABELS = {
    pest_control: "Pest Control",
    lawn_care: "Lawn Care",
    tree_shrub: "Tree & Shrub",
    mosquito: "Mosquito Control",
    termite_bait: "Termite Bait",
    rodent_bait: "Rodent Bait",
  };
  const label = (service) => SERVICE_LABELS[service] || service || "Service";

  const warnings = Array.isArray(E.marginWarnings)
    ? E.marginWarnings
    : Array.isArray(E.recurring?.marginWarnings)
      ? E.recurring.marginWarnings
      : [];
  for (const w of warnings) {
    if (!w) continue;
    if (w.type === "manual_discount_below_margin_floor") {
      const m = pct(w.margin);
      const floor = pct(w.marginFloor);
      notes.push(
        `${label(w.service)}: manual discount drops the post-discount margin to ${m || "below target"}${floor ? ` (review floor ${floor})` : ""}. Nothing was capped — raise the line if it reads too thin.`,
      );
    } else if (w.type === "manual_discount_below_pest_program_floor") {
      const finalAnn = money(w.finalAnnual);
      const floorAnn = money(w.programFloorAnnual);
      notes.push(
        `${label(w.service)}: manual discount takes the collected annual to ${finalAnn || "below the program-floor reference"}${floorAnn ? ` — under the ${floorAnn} program-floor reference` : ""}.`,
      );
    } else if (w.type === "waveguard_discount_below_margin_floor") {
      // Normalized like the manual branch — server-emitted messages start
      // with the raw service key ("lawn_care …"), which would slip past the
      // standing-lawn dedupe below and double-note a thin WaveGuard lawn
      // line (codex P3 round 13 on #2827).
      const m = pct(w.margin);
      const floorRatio = Number(w.marginFloor);
      const floorLabel = Number.isFinite(floorRatio) ? `${Math.round(floorRatio * 100)}%` : null;
      notes.push(
        `${label(w.service)}: WaveGuard discount drops collected margin to ${m || "below target"}${floorLabel ? ` (below the ${floorLabel} review floor)` : ""} — price stands as discounted.`,
      );
    } else if (w.message) {
      notes.push(String(w.message));
    }
  }

  const results = E.results || {};
  const lineSignals = [
    { row: results.pest, name: "Pest Control", floorAnn: results.pest?.floorAnn },
    { row: results.tsMeta, name: "Tree & Shrub", floorAnn: null },
  ];
  // Skipped when a discount warning above already covers the mosquito line.
  if (!notes.some((n) => n.startsWith("Mosquito Control"))) lineSignals.push({ row: results.mqMeta, name: "Mosquito Control", floorAnn: null });
  for (const { row, name, floorAnn } of lineSignals) {
    if (!row || typeof row !== "object") continue;
    if (row.belowMarginFloor === true) {
      const m = pct(row.finalMargin);
      notes.push(
        `${name}: post-discount margin${m ? ` ${m}` : ""} is below the margin review floor. Price stands as discounted — adjust the line if needed.`,
      );
    }
    if (row.belowProgramFloor === true) {
      const floor = money(floorAnn);
      notes.push(
        `${name}: discounted annual is below the program-floor reference for its cadence${floor ? ` (${floor}/yr)` : ""}.`,
      );
    }
  }

  // Standing lawn margin — no discount involved: a market-priced lawn line
  // already under the 35% review margin gets a report-only note too, since
  // enforcement is disarmed and this visibility IS the policy (codex P2
  // round 12 on #2827). Reads the fallback rows (costs.total vs annual) and
  // the mapped shapes (prov.margin / lawnMeta.margin). Skipped when a
  // discount warning above already covers the lawn line.
  if (!notes.some((n) => n.startsWith("Lawn Care"))) {
    const lawnRows = Array.isArray(E.results?.lawn) ? E.results.lawn : [];
    const selectedLawn = lawnRows.find((t) => t?.recommended === true) || null;
    let lawnMargin = null;
    if (selectedLawn) {
      const ann = Number(selectedLawn.ann ?? selectedLawn.annual);
      const cost = Number(selectedLawn.costs?.total);
      if (Number.isFinite(ann) && ann > 0 && Number.isFinite(cost)) {
        lawnMargin = (ann - cost) / ann;
      } else {
        const provMargin = Number(selectedLawn.prov?.margin ?? E.results?.lawnMeta?.margin);
        if (Number.isFinite(provMargin)) lawnMargin = provMargin;
      }
    } else if (Number.isFinite(Number(E.results?.lawnMeta?.margin))) {
      lawnMargin = Number(E.results.lawnMeta.margin);
    }
    if (lawnMargin != null && lawnMargin < 0.35 - 1e-4) {
      notes.push(
        `Lawn Care: collected margin ${pct(lawnMargin) || "below target"} is under the 35% review floor at the quoted price. Nothing was capped — adjust the line if it reads too thin.`,
      );
    }
  }
  return notes;
}

// Material budgets now live in @waves/lawn-cost-floor (lawnMaterialBudget),
// shared with the server so the table can't drift between preview and bill.
// Mirrors server LAWN_BRACKETS (2026-08-04 re-grid): [sqft, 6x, 9x, 12x] —
// basic/4x column fully retired; 500-sqft rows 1,500-8,000, 1,000-sqft
// rows to 12,000; leading 0-row clamps sub-1,500 to the 1,500 cells.
// Frequency discount 2026-08-07: 9x/12x cells capped at -4%/-8% per
// application off the 6x anchor (see server LAWN_CADENCE_DISCOUNT).
const LAWN_PRICES = {
  st_augustine: { name: 'St. Augustine', code: 'A', pts: [[0,30,34,40],[1500,30,34,40],[2000,32,38,44],[2500,35,42,49],[3000,38,44,55],[3500,38,47,58],[4000,38,47,62],[4500,38,48,64],[5000,38,50,66],[5500,38,53,69],[6000,39,56,71],[6500,40,57,73],[7000,42,60,77],[7500,44,63,80],[8000,47,67,86],[9000,50,72,92],[10000,54,77,99],[11000,58,83,106],[12000,62,89,114],[15000,73,105,134],[20000,91,131,167]] },
  bermuda: { name: 'Bermuda', code: 'C1', pts: [[0,31,36,42],[1500,31,36,42],[2000,34,40,46],[2500,37,44,52],[3000,39,46,56],[3500,40,49,59],[4000,42,51,63],[4500,42,51,65],[5000,42,51,68],[5500,42,54,72],[6000,42,57,76],[6500,42,60,77],[7000,43,61,79],[7500,45,64,82],[8000,47,67,86],[9000,51,73,93],[10000,55,79,101],[11000,59,84,108],[12000,63,90,115],[15000,74,106,136],[20000,94,135,172]] },
  zoysia: { name: 'Zoysia', code: 'C2', pts: [[0,31,36,42],[1500,31,36,42],[2000,34,40,46],[2500,37,44,52],[3000,39,46,56],[3500,40,49,59],[4000,42,51,63],[4500,42,51,66],[5000,42,52,69],[5500,42,55,73],[6000,42,58,77],[6500,43,60,79],[7000,44,63,80],[7500,45,64,82],[8000,47,67,86],[9000,51,73,93],[10000,56,80,103],[11000,59,84,108],[12000,63,90,115],[15000,75,108,138],[20000,95,136,174]] },
  bahia: { name: 'Bahia', code: 'D', pts: [[0,27,30,36],[1500,27,30,36],[2000,29,34,39],[2500,31,38,44],[3000,34,42,51],[3500,34,42,53],[4000,34,42,56],[4500,34,44,58],[5000,34,47,62],[5500,35,49,64],[6000,36,51,66],[6500,37,53,68],[7000,39,56,71],[7500,40,57,73],[8000,42,60,77],[9000,45,64,82],[10000,49,70,90],[11000,52,74,95],[12000,56,80,103],[15000,65,93,119],[20000,82,118,150]] },
};

// The exact pre-FREQ_DISCOUNT columns (2026-08-04 re-grid values), selected
// by lawnPricesFor when the discount is DISARMED (pre-push audit P0 on
// #3274 r3): a migrate:down restores these cells on the server's
// DB-authoritative brackets, and merely releasing the runtime caps left
// this fallback quoting the baked discounted grid — under the restored
// server prices (12,000 sqft st_augustine fallback 89/114 vs restored
// 92/122), violating the estimator dollar-authority rule. Only the
// 9x/12x columns differ from LAWN_PRICES (the 6x anchor never moved).
const LAWN_PRICES_PRE_FREQ_DISCOUNT = {
  st_augustine: { name: 'St. Augustine', code: 'A', pts: [[0,30,34,40],[1500,30,34,40],[2000,32,38,44],[2500,35,42,49],[3000,38,44,55],[3500,38,47,58],[4000,38,47,62],[4500,38,48,64],[5000,38,50,66],[5500,38,53,70],[6000,39,56,74],[6500,40,59,78],[7000,42,62,82],[7500,44,65,86],[8000,47,68,90],[9000,50,74,98],[10000,54,80,106],[11000,58,86,114],[12000,62,92,122],[15000,73,110,146],[20000,91,140,186]] },
  bermuda: { name: 'Bermuda', code: 'C1', pts: [[0,31,36,42],[1500,31,36,42],[2000,34,40,46],[2500,37,44,52],[3000,39,46,56],[3500,40,49,59],[4000,42,51,63],[4500,42,51,65],[5000,42,51,68],[5500,42,54,72],[6000,42,57,76],[6500,42,60,80],[7000,43,63,84],[7500,45,66,88],[8000,47,69,92],[9000,51,75,100],[10000,55,81,108],[11000,59,87,116],[12000,63,94,125],[15000,74,112,149],[20000,94,143,190]] },
  zoysia: { name: 'Zoysia', code: 'C2', pts: [[0,31,36,42],[1500,31,36,42],[2000,34,40,46],[2500,37,44,52],[3000,39,46,56],[3500,40,49,59],[4000,42,51,63],[4500,42,51,66],[5000,42,52,69],[5500,42,55,73],[6000,42,58,77],[6500,43,60,80],[7000,44,63,84],[7500,45,66,88],[8000,47,70,93],[9000,51,76,101],[10000,56,82,109],[11000,59,88,117],[12000,63,95,126],[15000,75,113,150],[20000,95,145,193]] },
  bahia: { name: 'Bahia', code: 'D', pts: [[0,27,30,36],[1500,27,30,36],[2000,29,34,39],[2500,31,38,44],[3000,34,42,51],[3500,34,42,53],[4000,34,42,56],[4500,34,44,58],[5000,34,47,62],[5500,35,49,65],[6000,36,52,69],[6500,37,54,72],[7000,39,57,76],[7500,40,59,78],[8000,42,62,82],[9000,45,67,89],[10000,49,73,97],[11000,52,78,103],[12000,56,83,110],[15000,65,99,132],[20000,82,125,166]] },
};

// Grid selector for every lawn lookup: the armed default reads the
// discounted LAWN_PRICES; an explicit cadenceFreqDiscountArmed:false from
// the lawn_pricing_v2 row (written by migrate:down of 20260807120000)
// selects the pre-discount columns so fallback quotes match the restored
// server brackets.
function lawnPricesFor(grassType) {
  const grid = LAWN_PRICING_V2.cadenceFreqDiscountArmed !== false
    ? LAWN_PRICES
    : LAWN_PRICES_PRE_FREQ_DISCOUNT;
  return grid[grassType] || grid.st_augustine;
}

// One lawn price lane (owner 2026-11-26; server mirror: LAWN_ONE_LANE and lawnMarketTrack in service-pricing.js). A bermuda or
// zoysia plan prices from the St. Augustine grid, and the one-time anchor reads that grid for every grass. The grass stays a real
// input everywhere else: the cost floor, the grass name and code a row reports, the dethatching eligibility. This estimator only
// prices new quotes, so it has no path for a quote saved before the rule (the server replays those).
const LAWN_ONE_LANE = { priceTrack: 'st_augustine', recurringTracks: ['bermuda', 'zoysia'] };
function lawnPlanPricesFor(grassType) {
  return lawnPricesFor(LAWN_ONE_LANE.recurringTracks.includes(grassType) ? LAWN_ONE_LANE.priceTrack : grassType);
}

function toPositiveNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function toNonNegativeNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function hasNonNegativeNumber(value) {
  return value !== undefined &&
    value !== null &&
    value !== '' &&
    Number.isFinite(Number(value)) &&
    Number(value) >= 0;
}

// Alias match only — null for a value no track claims (server mirror:
// matchGrassTrack in service-pricing.js). An unsupported type must never be
// silently priced off the St. Augustine table.
function matchGrassTrack(grassType) {
  const raw = String(grassType || '').trim();
  const compact = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  // Compact forms of every server GRASS_TYPE_ALIASES entry (constants.js) —
  // a value the server accepts must never be parked as unsupported here.
  const aliases = {
    st_augustine: ['A', 'B', 'STAUGUSTINE', 'STAUG', 'STAUGUST', 'STAUGUSTINESHADE'],
    bermuda: ['C1', 'BERMUDA'],
    zoysia: ['C2', 'ZOYSIA'],
    bahia: ['D', 'BAHIA'],
  };
  if (LAWN_PRICES[raw]) return raw;
  for (const [track, values] of Object.entries(aliases)) {
    if (values.includes(compact)) return track;
  }
  return null;
}

function normalizeGrassType(grassType) {
  return matchGrassTrack(grassType) || 'st_augustine';
}

const DETHATCHING_CONFIG = {
  floor: 150,
  marginDivisor: 0.40,
  materialPer1K: 2.10,
  // Mirrors SPECIALTY.dethatching.equipCost: Classen TR-20H at $2,453.99, $500 salvage, 7 years, 10 jobs a year.
  equipCost: Math.round(((2453.99 - 500) / (7 * 10)) * 100) / 100,
  timeModel: {
    primaryPassSqFtPerMin: 100,
    crossPassSqFtPerMin: 200,
    setupMin: 30,
  },
  cleanup: {
    none: { minutesPer1K: 0, pricePer1K: 0, label: 'No debris removal' },
    light: { minutesPer1K: 3, pricePer1K: 10, label: 'Light cleanup' },
    moderate: { minutesPer1K: 7, pricePer1K: 20, label: 'Moderate cleanup' },
    heavy: { minutesPer1K: 12, pricePer1K: 35, label: 'Heavy cleanup / bagging' },
  },
  accessMinutes: {
    easy: 0,
    moderate: 10,
    difficult: 20,
  },
  manualReview: {
    largeLawnSqFt: 10000,
    heavyCleanupSqFt: 6000,
    stAugustineRequiresApproval: true,
  },
};

function hasClientValue(value) {
  return value !== undefined && value !== null && value !== '';
}

function normalizeDethatchingToken(value) {
  return String(value || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
}

function parseClientNonNegativeMeasurement(value) {
  if (!hasClientValue(value)) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function roundClientMoney(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function clientBooleanTrue(value) {
  return value === true || value === 'true' || value === 'TRUE' || value === 'YES' || value === 'yes';
}

function uniqueClientStrings(values = []) {
  return [...new Set((values || []).filter(Boolean))];
}

function normalizeDethatchingChoice(value, choices, fallback, warningCode) {
  const raw = normalizeDethatchingToken(value || fallback);
  if (Object.prototype.hasOwnProperty.call(choices || {}, raw)) {
    return { key: raw, warning: null };
  }
  return { key: fallback, warning: warningCode };
}

function normalizeDethatchingGrassType(options = {}) {
  const requestedGrassType = options.grassType ?? options.track ?? options.turfTrack ?? options.grassTrack;
  if (!hasClientValue(requestedGrassType)) {
    return {
      requestedGrassType,
      grassType: 'unknown',
      isStAugustine: false,
      isKnown: false,
      warnings: ['grass_type_not_recorded'],
    };
  }
  const raw = normalizeDethatchingToken(requestedGrassType);
  const compact = String(requestedGrassType).toLowerCase().replace(/[^a-z0-9]/g, '');
  if (
    ['a', 'b', 'st_augustine', 'staugustine', 'staug', 'floratam'].includes(raw) ||
    ['staugustine', 'staug'].includes(compact) ||
    compact.includes('floratam')
  ) {
    return { requestedGrassType, grassType: 'st_augustine', isStAugustine: true, isKnown: true, warnings: [] };
  }
  if (['c1', 'bermuda'].includes(raw)) {
    return { requestedGrassType, grassType: 'bermuda', isStAugustine: false, isKnown: true, warnings: [] };
  }
  if (['c2', 'zoysia'].includes(raw)) {
    return { requestedGrassType, grassType: 'zoysia', isStAugustine: false, isKnown: true, warnings: [] };
  }
  if (['d', 'bahia'].includes(raw)) {
    return { requestedGrassType, grassType: 'bahia', isStAugustine: false, isKnown: true, warnings: [] };
  }
  return {
    requestedGrassType,
    grassType: 'unknown',
    isStAugustine: false,
    isKnown: false,
    warnings: ['unknown_grass_type_requires_dethatching_review'],
  };
}

function resolveDethatchingProbe(options = {}) {
  const probeValues = [
    parseClientNonNegativeMeasurement(options.thatchProbe1Inches),
    parseClientNonNegativeMeasurement(options.thatchProbe2Inches),
    parseClientNonNegativeMeasurement(options.thatchProbe3Inches),
  ];
  const validProbeValues = probeValues.filter(value => value !== null);
  const explicitDepth = parseClientNonNegativeMeasurement(options.thatchDepthInches);
  const averageDepth = explicitDepth !== null
    ? explicitDepth
    : (validProbeValues.length > 0
      ? validProbeValues.reduce((sum, value) => sum + value, 0) / validProbeValues.length
      : null);
  const warnings = [];
  if (validProbeValues.length > 0 && validProbeValues.length < 3) warnings.push('partial_thatch_probe_readings');
  if ((clientBooleanTrue(options.requireThatchDepth) || clientBooleanTrue(options.requireThatchProbe)) && averageDepth === null) {
    warnings.push('thatch_depth_not_recorded');
  }
  return {
    thatchDepthInches: averageDepth === null ? null : roundClientMoney(averageDepth),
    thatchMeasurementSource: options.thatchMeasurementSource || (validProbeValues.length > 0 || explicitDepth !== null ? 'manual' : 'unknown'),
    probeMeasurements: {
      thatchProbe1Inches: probeValues[0],
      thatchProbe2Inches: probeValues[1],
      thatchProbe3Inches: probeValues[2],
    },
    warnings,
  };
}

const DETHATCHING_MANAGER_APPROVAL_REASONS = new Set([
  'verified_thatch_probe',
  'customer_requested_after_warning',
  'bermuda_or_zoysia_confirmed',
  'manager_override',
]);

function normalizeDethatchingManagerApprovalReason(value) {
  const raw = typeof value === 'string' ? normalizeDethatchingToken(value) : '';
  return DETHATCHING_MANAGER_APPROVAL_REASONS.has(raw) ? raw : null;
}

function priceDethatchingClient(lawnSqFt, options = {}) {
  const cfg = DETHATCHING_CONFIG;
  const lawnEst = Math.max(0, Number(lawnSqFt) || 0);
  const cleanupChoice = normalizeDethatchingChoice(
    options.cleanupLevel,
    cfg.cleanup,
    'none',
    'invalid_dethatching_cleanup_level_defaulted'
  );
  const accessChoice = normalizeDethatchingChoice(
    options.access ?? options.accessDifficulty,
    cfg.accessMinutes,
    'easy',
    'invalid_dethatching_access_defaulted'
  );
  const debrisRemovalRequested = clientBooleanTrue(options.debrisRemovalIncluded);
  const cleanupLevel = cleanupChoice.key === 'none' && debrisRemovalRequested ? 'light' : cleanupChoice.key;
  const cleanup = cfg.cleanup[cleanupLevel] || cfg.cleanup.none;
  const grass = normalizeDethatchingGrassType(options);
  const probe = resolveDethatchingProbe(options);
  const basePrimaryMin = lawnEst / cfg.timeModel.primaryPassSqFtPerMin;
  const baseCrossMin = lawnEst / cfg.timeModel.crossPassSqFtPerMin;
  const setupMin = cfg.timeModel.setupMin;
  const cleanupMin = (lawnEst / 1000) * cleanup.minutesPer1K;
  const accessMin = cfg.accessMinutes[accessChoice.key] || 0;
  const timeMin = basePrimaryMin + baseCrossMin + setupMin + cleanupMin + accessMin;
  const laborCost = 35 * timeMin / 60;
  const materialCost = (lawnEst / 1000) * cfg.materialPer1K;
  const cleanupPriceAdder = (lawnEst / 1000) * cleanup.pricePer1K;
  const equipmentCost = cfg.equipCost;
  const rawCost = laborCost + materialCost + equipmentCost;
  const basePrice = Math.max(cfg.floor, Math.round(rawCost / cfg.marginDivisor));
  const calculatedPrice = Math.round(basePrice + cleanupPriceAdder);
  const debrisRemovalIncluded = debrisRemovalRequested || cleanupLevel !== 'none';
  const managerApproved = clientBooleanTrue(options.managerApproved);
  const managerApprovalOverrideReason = normalizeDethatchingManagerApprovalReason(options.managerApprovalReason);
  const requiresManagerApproval = !!(cfg.manualReview.stAugustineRequiresApproval && grass.isStAugustine);
  const warnings = uniqueClientStrings([
    cleanupChoice.warning,
    accessChoice.warning,
    ...grass.warnings,
    ...probe.warnings,
    cleanupLevel === 'none' && !debrisRemovalIncluded ? 'base_price_excludes_bagging_or_debris_hauling' : null,
    requiresManagerApproval ? 'Dethatching St. Augustine / Floratam can damage stolons. Manager approval required.' : null,
  ]);
  const manualReviewReasons = [];
  if (lawnEst >= cfg.manualReview.largeLawnSqFt) manualReviewReasons.push('large_lawn_dethatching_manual_review');
  if (cleanupLevel === 'heavy' && lawnEst >= cfg.manualReview.heavyCleanupSqFt) manualReviewReasons.push('heavy_cleanup_required');
  if (accessChoice.key === 'difficult') manualReviewReasons.push('difficult_access_dethatching');
  if (grass.grassType === 'unknown') manualReviewReasons.push('unknown_grass_dethatching_review');
  if ((clientBooleanTrue(options.requireThatchDepth) || clientBooleanTrue(options.requireThatchProbe)) && probe.thatchDepthInches === null) {
    manualReviewReasons.push('thatch_depth_not_recorded');
  }
  if (requiresManagerApproval && !managerApproved) {
    manualReviewReasons.push('st_augustine_dethatching_manager_approval_required');
  }
  if (requiresManagerApproval && managerApproved && !managerApprovalOverrideReason) {
    manualReviewReasons.push('st_augustine_dethatching_manager_approval_reason_missing');
  }
  if (clientBooleanTrue(options.isCommercial) || normalizeDethatchingToken(options.propertyType) === 'commercial') {
    manualReviewReasons.push('commercial_dethatching_manual_quote_required');
  }

  let dethatchingRecommended = false;
  let recommendationReason = 'thatch_depth_not_recorded';
  if (probe.thatchDepthInches !== null) {
    if (grass.grassType === 'bermuda' || grass.grassType === 'zoysia') {
      dethatchingRecommended = probe.thatchDepthInches > 0.5;
      recommendationReason = dethatchingRecommended
        ? 'bermuda_zoysia_thatch_above_half_inch'
        : 'thatch_probe_threshold_not_met';
      if (!dethatchingRecommended) manualReviewReasons.push('thatch_probe_threshold_not_met');
    } else if (grass.isStAugustine) {
      recommendationReason = probe.thatchDepthInches > 0.75
        ? 'st_augustine_threshold_requires_manager_approval'
        : 'st_augustine_no_auto_recommendation';
    } else if (grass.grassType === 'unknown') {
      recommendationReason = 'unknown_grass_manual_review';
    } else {
      recommendationReason = 'grass_track_not_configured_for_auto_recommendation';
    }
  }

  const managerApprovalSatisfied = !requiresManagerApproval || (managerApproved && !!managerApprovalOverrideReason);
  const manualReviewReasonList = uniqueClientStrings(manualReviewReasons);
  const approvalBlocked = requiresManagerApproval && !managerApprovalSatisfied;
  const approvalBlockReason = approvalBlocked
    ? 'Manager approval is required before St. Augustine / Floratam dethatching can be quoted.'
    : null;
  const manualReviewBlockReason = !approvalBlockReason && manualReviewReasonList.length > 0
    ? `Dethatching requires admin review: ${manualReviewReasonList.join(', ')}.`
    : null;
  const quoteRequired = approvalBlocked || manualReviewReasonList.length > 0;
  const detailParts = [
    'Double-pass machine time',
    cleanup.label,
    accessChoice.key === 'easy' ? null : `${accessChoice.key} access`,
    debrisRemovalIncluded ? 'cleanup/debris removal included' : null,
    approvalBlocked ? 'manager approval required' : null,
  ].filter(Boolean);

  return {
    service: 'dethatching',
    lawnSqFt: lawnEst,
    manuallyEnteredLawnSqFt: options.manuallyEnteredLawnSqFt ?? null,
    price: quoteRequired ? null : calculatedPrice,
    estimatedPrice: calculatedPrice,
    basePrice,
    rawCost: roundClientMoney(rawCost),
    timeMin: roundClientMoney(timeMin),
    laborCost: roundClientMoney(laborCost),
    materialCost: roundClientMoney(materialCost),
    equipmentCost: roundClientMoney(equipmentCost),
    cleanupLevel,
    requestedCleanupLevel: cleanupChoice.key,
    cleanupLabel: cleanup.label,
    cleanupMin: roundClientMoney(cleanupMin),
    cleanupPriceAdder: roundClientMoney(cleanupPriceAdder),
    debrisRemovalIncluded,
    access: accessChoice.key,
    accessMin,
    grassType: grass.grassType,
    requestedGrassType: grass.requestedGrassType,
    thatchDepthInches: probe.thatchDepthInches,
    thatchMeasurementSource: probe.thatchMeasurementSource,
    probeMeasurements: probe.probeMeasurements,
    dethatchingRecommended,
    recommendationReason,
    requiresManualReview: quoteRequired,
    manualReviewReasons: manualReviewReasonList,
    quoteRequired,
    requiresCustomQuote: quoteRequired,
    autoQuoteRequiresAdminApproval: quoteRequired,
    customQuoteReason: approvalBlockReason || manualReviewBlockReason,
    reason: approvalBlockReason || manualReviewBlockReason,
    requiresManagerApproval,
    managerApproved,
    managerApprovalSatisfied,
    managerApprovalReason: requiresManagerApproval ? 'st_augustine_dethatching' : null,
    managerApprovalOverrideReason,
    warnings,
    warning: requiresManagerApproval
      ? 'Dethatching St. Augustine / Floratam can damage stolons. Manager approval required.'
      : null,
    equipmentMetadata: {
      equipmentAssetTag: 'LAWN-001',
      equipmentName: 'Classen TR-20H Dethatcher',
      seasonalUse: 'spring/fall',
      internalOnly: true,
    },
    detail: detailParts.join(' | '),
  };
}

function resolveFoamDrillTier(points) {
  const pointCount = Number(points === undefined ? 5 : points);
  if (!Number.isInteger(pointCount) || pointCount < 1) {
    throw new Error('Foam drill point count must be a positive whole number.');
  }
  const tiers = [
    { max: 5, c: 1, l: 1, n: 'Spot (1–5)' },
    { max: 10, c: 2, l: 1.5, n: 'Moderate (6–10)' },
    { max: 15, c: 3, l: 2, n: 'Extensive (11–15)' },
    { max: 20, c: 4, l: 3, n: 'Full Perimeter' },
  ];
  const tier = tiers.find(t => pointCount <= t.max);
  if (!tier) throw new Error(`Foam drill point count ${pointCount} exceeds the configured 20-point maximum.`);
  return { pointCount, tier };
}

const PRE_SLAB_TERMITICIDE_PRODUCTS = {
  termidor_sc: {
    label: 'Termidor SC - Fipronil',
    shortLabel: 'Termidor SC',
    activeIngredient: 'fipronil',
    chemistryType: 'non_repellent',
    positioning: 'premium_non_repellent',
    containerCost: 174.72,
    containerOz: 78,
    productOzPer10SqFt: 0.8,
    marginDivisor: 0.5294,
    warning: 'Premium fipronil non-repellent pre-slab treatment. Confirm label rate and builder documentation requirements.',
  },
  taurus_sc: {
    label: 'Taurus SC - Fipronil',
    shortLabel: 'Taurus SC',
    activeIngredient: 'fipronil',
    chemistryType: 'non_repellent',
    positioning: 'standard_non_repellent',
    containerCost: 86.63,
    containerOz: 78,
    productOzPer10SqFt: 0.8,
    marginDivisor: 0.5294,
    warning: 'Value fipronil non-repellent pre-slab treatment. Confirm label rate and product configuration.',
  },
  bifen_it: {
    label: 'Crosscheck Plus - Bifenthrin',
    shortLabel: 'Crosscheck Plus',
    activeIngredient: 'bifenthrin',
    chemistryType: 'repellent_pyrethroid',
    positioning: 'standard_repellent',
    containerCost: 30.90,
    containerOz: 128,
    productOzPer10SqFt: 1.0,
    marginDivisor: 0.5294,
    warning: 'Bifenthrin repellent barrier (LESCO Crosscheck Plus, EPA 10404-120). Confirm the Crosscheck Plus label supports pre-construction subterranean termite treatment.',
  },
  talstar_p: {
    label: 'Crosscheck Plus - Bifenthrin',
    shortLabel: 'Crosscheck Plus',
    activeIngredient: 'bifenthrin',
    chemistryType: 'repellent_pyrethroid',
    positioning: 'standard_repellent',
    containerCost: 30.90,
    containerOz: 128,
    productOzPer10SqFt: 1.0,
    marginDivisor: 0.5294,
    warning: 'Bifenthrin repellent barrier (LESCO Crosscheck Plus, EPA 10404-120). Confirm the Crosscheck Plus label supports pre-construction subterranean termite treatment.',
  },
};

// Floors reflect the 15%-across-the-board pre-slab price cut (orig x0.85,
// rounded to whole dollars). Mirrors server constants preSlabTermiticide.minimums.
const PRE_SLAB_TERMITICIDE_MINIMUMS = {
  standalone: [
    { maxSqFt: 250, floor: 191 },
    { maxSqFt: 750, floor: 276 },
    { maxSqFt: 1250, floor: 361 },
    { maxSqFt: Infinity, floor: 510 },
  ],
  builderBatch: [
    { maxSqFt: 250, floor: 128 },
    { maxSqFt: 750, floor: 213 },
    { maxSqFt: 1250, floor: 298 },
    { maxSqFt: Infinity, floor: 425 },
  ],
  sameTripAddOn: [
    { maxSqFt: 250, floor: 106 },
    { maxSqFt: 750, floor: 191 },
    { maxSqFt: 1250, floor: 276 },
    { maxSqFt: Infinity, floor: 425 },
  ],
};

const PRE_SLAB_JOB_CONTEXT_LABELS = {
  standalone: 'Standalone one-off job',
  builderBatch: 'Builder batch / same site',
  sameTripAddOn: 'Same-trip add-on',
};

const PRE_SLAB_COMPLIANCE_ADMIN_COST = 25;
// Usage-based price step (owner decision 2026-07-10): quoted price floors at
// the cost-plus of the slab rounded UP to the next 100 sqft. Mirrors server
// constants preSlabTermiticide.usageStepSqFt (pricing_config kill = 0).
const PRE_SLAB_USAGE_STEP_SQFT = 100;
const PRE_SLAB_INCLUDE_DRIVE_COST_BY_CONTEXT = {
  standalone: true,
  builderBatch: false,
  sameTripAddOn: false,
};
const PRE_SLAB_LARGE_RULES = Object.freeze({
  thresholdSqFt: 5000,
  rigSqFtPerHourAboveThreshold: 2200,
  maxHours: 16,
  minRatePerSqFtAboveThreshold: 0.12,
  warrantyBaseSqFt: 2500,
  warrantyExtraPer1000SqFt: 50,
});

const TRENCHING_TERMITICIDE_PRODUCTS = {
  termidor_sc: {
    label: 'Termidor SC - Fipronil',
    shortLabel: 'Termidor SC',
    activeIngredient: 'fipronil',
    chemistryType: 'non_repellent',
    positioning: 'premium_non_repellent',
    containerCost: 174.72, // mirrors SPECIALTY.trenching (SiteOne member price, read 2026-11-01)
    containerOz: 78,
    standardOzPerGal: 0.8,
    highOzPerGal: 1.6,
    warning: 'Premium fipronil non-repellent trench treatment. Confirm exact label rate, trench depth, and warranty obligation before treatment.',
  },
  taurus_sc: {
    label: 'Taurus SC - Fipronil',
    shortLabel: 'Taurus SC',
    activeIngredient: 'fipronil',
    chemistryType: 'non_repellent',
    positioning: 'standard_non_repellent',
    containerCost: 95.00, // mirrors SPECIALTY.trenching (SiteOne member price, read 2026-11-01)
    containerOz: 78,
    standardOzPerGal: 0.8,
    highOzPerGal: 1.6,
    warning: 'Value fipronil non-repellent trench treatment. Good default option for standard trenching when a fipronil barrier is desired.',
  },
  bifen_it: {
    label: 'Crosscheck Plus - Bifenthrin',
    shortLabel: 'Crosscheck Plus',
    activeIngredient: 'bifenthrin',
    chemistryType: 'repellent_pyrethroid',
    positioning: 'standard_repellent',
    containerCost: 30.90,
    containerOz: 128,
    standardOzPerGal: 1.0,
    highOzPerGal: 2.0,
    labelHalfVolumeOzPerGal: 2.0, // mirrors SPECIALTY.trenching: the label's 0.12% (2 fl oz a gallon) only at half the 0.06% volume
    warning: 'Bifenthrin repellent barrier (LESCO Crosscheck Plus, EPA 10404-120). Do not attach long retreatment warranty without admin approval.',
  },
  talstar_p: {
    label: 'Crosscheck Plus - Bifenthrin',
    shortLabel: 'Crosscheck Plus',
    activeIngredient: 'bifenthrin',
    chemistryType: 'repellent_pyrethroid',
    positioning: 'standard_repellent',
    containerCost: 30.90,
    containerOz: 128,
    standardOzPerGal: 1.0,
    highOzPerGal: 2.0,
    labelHalfVolumeOzPerGal: 2.0, // mirrors SPECIALTY.trenching: the label's 0.12% (2 fl oz a gallon) only at half the 0.06% volume
    warning: 'Bifenthrin repellent barrier (LESCO Crosscheck Plus, EPA 10404-120). Do not attach long retreatment warranty without admin approval.',
  },
};

// fallback: what an unrecognized value resolves to (the engine's default product; null tells a caller the value is unknown).
export function normalizeTrenchingProductKey(value, { fallback = 'taurus_sc' } = {}) {
  const raw = String(value || 'taurus_sc')
    .trim()
    .toLowerCase()
    .replace(/[\s/-]+/g, '_')
    .replace(/_+/g, '_');
  const aliases = {
    termidor: 'termidor_sc',
    termidor_sc: 'termidor_sc',
    basf: 'termidor_sc',
    taurus: 'taurus_sc',
    taurus_sc: 'taurus_sc',
    fipronil: 'taurus_sc',
    bifen: 'bifen_it',
    bifen_it: 'bifen_it',
    bifen_i_t: 'bifen_it',
    bifenthrin: 'bifen_it',
    talstar: 'talstar_p',
    talstar_p: 'talstar_p',
    talstar_pro: 'talstar_p',
    talstar_professional: 'talstar_p',
    talak: 'talstar_p',
    atticus_talak: 'talstar_p',
    crosscheck: 'talstar_p',
    crosscheck_plus: 'talstar_p',
    lesco_crosscheck_plus: 'talstar_p',
    cross_check: 'talstar_p',
    cross_check_plus: 'talstar_p',
    lesco_cross_check_plus: 'talstar_p',
  };
  // Own entries only: an inherited key such as "constructor" is no alias (pre-push audit at the thirteenth push).
  return Object.hasOwn(aliases, raw) ? aliases[raw] : fallback;
}

// The server's rate aliases and token rules (normalizeTrenchingApplicationRate in service-pricing.js), so "0.125%" is the high rate
// here as there. The estimate tool canonicalizes a saved alias with it, so the picker, the label box and the server agree (pre-push
// audit 31).
const TRENCHING_RATE_ALIASES = {
  standard: 'standard', regular: 'standard', '0_06': 'standard', standard_0_06: 'standard',
  high: 'high', high_rate: 'high', '0_125': 'high', '0_12': 'high', problem_soil: 'high',
  active_subterranean: 'high', formosan: 'high', asian_subterranean: 'high',
};
export function normalizeTrenchingRate(value, { fallback = 'standard' } = {}) {
  const raw = String(value || 'standard').trim().toLowerCase().replace(/[\s-]+/g, '_')
    .replace(/%/g, '').replace(/\./g, '_').replace(/_+/g, '_');
  // Own entries only: an inherited key such as "constructor" is no alias (pre-push audit at the thirteenth push).
  return Object.hasOwn(TRENCHING_RATE_ALIASES, raw) ? TRENCHING_RATE_ALIASES[raw] : fallback;
}

function normalizeTrenchingWarranty(value, product) {
  const raw = String(value || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!raw) return product.chemistryType === 'repellent_pyrethroid' ? 'none' : 'one_year_retreat';
  const aliases = {
    none: 'none',
    one_year: 'one_year_retreat',
    '1_year': 'one_year_retreat',
    one_year_retreat: 'one_year_retreat',
    three_year: 'three_year_repair_retreat',
    '3_year': 'three_year_repair_retreat',
    three_year_repair_retreat: 'three_year_repair_retreat',
    five_year: 'five_year_repair_retreat',
    '5_year': 'five_year_repair_retreat',
    five_year_repair_retreat: 'five_year_repair_retreat',
  };
  return aliases[raw] || (product.chemistryType === 'repellent_pyrethroid' ? 'none' : 'one_year_retreat');
}

export function normalizePreSlabProductKey(value, { fallback = 'termidor_sc' } = {}) {
  const raw = String(value || 'termidor_sc')
    .trim()
    .toLowerCase()
    .replace(/[\s/-]+/g, '_')
    .replace(/_+/g, '_');
  const aliases = {
    termidor: 'termidor_sc',
    termidor_sc: 'termidor_sc',
    fipronil: 'termidor_sc',
    taurus: 'taurus_sc',
    taurus_sc: 'taurus_sc',
    bifen: 'bifen_it',
    bifen_it: 'bifen_it',
    bifen_i_t: 'bifen_it',
    bifenthrin: 'bifen_it',
    talstar: 'talstar_p',
    talstar_p: 'talstar_p',
    talstar_professional: 'talstar_p',
    talak: 'talstar_p',
    atticus_talak: 'talstar_p',
    crosscheck: 'talstar_p',
    crosscheck_plus: 'talstar_p',
    lesco_crosscheck_plus: 'talstar_p',
    cross_check: 'talstar_p',
    cross_check_plus: 'talstar_p',
    lesco_cross_check_plus: 'talstar_p',
  };
  // Own entries only: an inherited key such as "constructor" is no alias (pre-push audit at the thirteenth push).
  return Object.hasOwn(aliases, raw) ? aliases[raw] : fallback;
}

function normalizePreSlabVolume(value) {
  const raw = String(value || 'NONE').trim().toUpperCase();
  if (raw === '10' || raw === '10PLUS' || raw === '10_PLUS') return { key: '10plus', label: '10+', multiplier: 0.85 };
  if (raw === '5' || raw === '5PLUS' || raw === '5_PLUS') return { key: '5plus', label: '5+', multiplier: 0.90 };
  return { key: 'none', label: 'NONE', multiplier: 1.00 };
}

function normalizePreSlabWarranty(value) {
  const raw = String(value || 'BASIC').trim().toUpperCase().replace(/[\s-]+/g, '_');
  const aliases = {
    NONE: 'NONE',
    NO: 'NONE',
    NO_WARRANTY: 'NONE',
    BASIC: 'BASIC',
    BASIC_1YR: 'BASIC',
    BASIC_1_YEAR: 'BASIC',
    ONE_YEAR: 'BASIC',
    ONE_YEAR_INCLUDED: 'BASIC',
    EXTENDED: 'EXTENDED',
    FIVE_YEAR: 'EXTENDED',
    FIVE_YEAR_EXTENDED: 'EXTENDED',
    '5_YEAR': 'EXTENDED',
  };
  const tier = aliases[raw] || 'BASIC';
  const labels = {
    NONE: 'No warranty',
    BASIC: 'Basic 1-yr warranty',
    EXTENDED: 'Extended 5-yr warranty',
  };
  return { tier, label: labels[tier] };
}

function normalizePreSlabJobContext(value, volumeKey = 'none') {
  const raw = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[\s/-]+/g, '_')
    .replace(/_+/g, '_');
  const aliases = {
    standalone: 'standalone',
    one_off: 'standalone',
    oneoff: 'standalone',
    single_job: 'standalone',
    builder: 'builderBatch',
    builderbatch: 'builderBatch',
    builder_batch: 'builderBatch',
    batch: 'builderBatch',
    same_site: 'builderBatch',
    same_trip: 'sameTripAddOn',
    sametripaddon: 'sameTripAddOn',
    same_trip_add_on: 'sameTripAddOn',
    same_trip_addon: 'sameTripAddOn',
    addon: 'sameTripAddOn',
    add_on: 'sameTripAddOn',
  };
  if (aliases[raw]) return aliases[raw];
  return volumeKey === '5plus' || volumeKey === '10plus' ? 'builderBatch' : 'standalone';
}

function lookupPreSlabMinimum(slabSqFt, jobContext) {
  const tiers = PRE_SLAB_TERMITICIDE_MINIMUMS[jobContext] || PRE_SLAB_TERMITICIDE_MINIMUMS.standalone;
  const tier = tiers.find(row => slabSqFt <= row.maxSqFt) || tiers[tiers.length - 1];
  return {
    floor: tier.floor,
    maxSqFt: tier.maxSqFt,
    basis: `${PRE_SLAB_JOB_CONTEXT_LABELS[jobContext] || PRE_SLAB_JOB_CONTEXT_LABELS.standalone}, ` +
      `${tier.maxSqFt === Infinity ? 'over 1,250' : `up to ${tier.maxSqFt}`} sqft`,
  };
}

function resolveLawnFreq(freq) {
  const parsed = Number(freq);
  // basic/4x is retired for new sales (owner directive 2026-07-09) — a stale
  // form value of 4 resolves to the 9-app default, matching the server's
  // hidden-tier fallback in resolveLawnTier/priceLawnCare. standard/6x is
  // likewise retired for new sales (owner directive 2026-09-24: stop
  // offering bi-monthly lawn care) — a stale form value of 6 resolves the
  // same way. LAWN_FREQS keeps 6 (the bracket table anchor lawnLookup still
  // reads for the 9x/12x cadence-discount caps), so this mapping is the
  // only thing stopping a NEW selection from landing on it.
  if (parsed === 4 || (parsed === 6 && lawnStandardHidden)) return 9;
  return LAWN_FREQS.includes(parsed) ? parsed : 9;
}

// Cadence frequency-discount cap — server mirror (2026-08-07, superseding the
// 2026-07-29 premium-only cap): 9x per-app ≤ -4% and 12x per-app ≤ -8% off the
// 6x anchor at the same size. Table endpoints are capped, but each column
// rounds its interpolation independently, so the cap must also apply to the
// looked-up result (matches lookupLawnBracket in server service-pricing).
const LAWN_ENH_MONTHLY_CAP_RATIO = 0.96 * 9 / 6;   // 1.44
const LAWN_PREM_MONTHLY_CAP_RATIO = 0.92 * 12 / 6; // 1.84
function lawnLookup(lp, sf, freqIdx) {
  const result = lawnLookupUncapped(lp, sf, freqIdx);
  // freqIdx 0 = standard(6x), 1 = enhanced(9x), 2 = premium(12x) after the
  // 4x column removal.
  if (freqIdx === 0 || !(result.monthly > 0)) return result;
  // Armed = the discounted schedule is live; a rollback of 20260807120000
  // disarms via applyServerLawnPricingConfig so the caps stop re-clamping
  // restored bracket values (codex #3274 r3 P1, server mirror). The
  // 2026-07-29 12x-never-above-9x bound below stays unconditional.
  // The discount also ends at the table edge (owner ruling 2026-08-07 on
  // #3274, server mirror): >LAWN_TABLE_MAX_SQFT is custom-quote territory.
  // Skipping the caps alone is not enough — the extrapolation slope derives
  // from the DISCOUNTED 15k/20k anchor cells, so the discount would leak
  // past the table edge through the slope. Above the table a per-app
  // PARITY FLOOR against the extrapolated 6x anchor removes it
  // (m9 ≥ ceil(m6·1.5), m12 ≥ ceil(m6·2)) and restores profit ordering.
  const discountLive = LAWN_PRICING_V2.cadenceFreqDiscountArmed !== false;
  // inTable also covers a rolled-back edge-parity schedule (server mirror):
  // >20k then reverts to caps-at-every-size with the version label.
  const inTable = sf <= LAWN_TABLE_MAX_SQFT
    || LAWN_PRICING_V2.edgeParityFloorArmed === false;
  const standard = discountLive ? lawnLookupUncapped(lp, sf, 0) : null;
  if (freqIdx === 1) {
    if (standard && standard.monthly > 0) {
      result.monthly = inTable
        ? Math.min(result.monthly, Math.floor(standard.monthly * LAWN_ENH_MONTHLY_CAP_RATIO))
        : Math.max(result.monthly, Math.ceil(standard.monthly * 1.5));
    }
    return result;
  }
  const enhancedUncapped = lawnLookupUncapped(lp, sf, 1).monthly;
  if (standard && standard.monthly > 0) {
    if (inTable) {
      const bounds = [Math.floor(standard.monthly * LAWN_PREM_MONTHLY_CAP_RATIO)];
      const enhancedCapped = Math.min(
        enhancedUncapped,
        Math.floor(standard.monthly * LAWN_ENH_MONTHLY_CAP_RATIO),
      );
      if (enhancedCapped > 0) bounds.push(Math.floor(enhancedCapped * 12 / 9));
      result.monthly = Math.min(result.monthly, ...bounds);
    } else {
      // Parity floor first, then the 2026-07-29 12x≤9x bound against the
      // parity-floored enhanced (≥ std·1.5, so it can't undo the floor).
      const enhancedFloored = Math.max(enhancedUncapped, Math.ceil(standard.monthly * 1.5));
      result.monthly = Math.max(result.monthly, Math.ceil(standard.monthly * 2));
      if (enhancedFloored > 0) {
        result.monthly = Math.min(result.monthly, Math.floor(enhancedFloored * 12 / 9));
      }
    }
  } else if (enhancedUncapped > 0) {
    // Disarmed: the pre-discount premium bound against the as-stored
    // enhanced column, exactly the 2026-07-29 behavior.
    result.monthly = Math.min(result.monthly, Math.floor(enhancedUncapped * 12 / 9));
  }
  return result;
}

// One-time lawn anchor inside a FLAT stretch of the 6-visit column (owner 2026-11-26; mirrors the server's
// oneTimeLawnPlateauMonthly): the one-time price rises linearly from the price at the start of the stretch to
// the next higher bracket price. Returns the fractional 6x monthly, or null when the table price stands.
function lawnPlateauMonthly(lp, sf) {
  // The client table carries a synthetic 0 sq ft row the server table does not have; it is not a bracket.
  const pts = (lp.pts || []).filter((pt) => pt[0] > 0);
  if (!pts || pts.length < 3 || !(sf > pts[0][0]) || sf >= pts[pts.length - 1][0]) return null;
  let j = 0;
  while (j + 1 < pts.length && pts[j + 1][0] <= sf) j += 1;
  const value = pts[j][1];
  let start = j;
  while (start > 0 && pts[start - 1][1] === value) start -= 1;
  let end = j + 1;
  while (end < pts.length && pts[end][1] === value) end += 1;
  if (end >= pts.length || end - start < 2 || !(pts[end][1] > value) || !(sf > pts[start][0])) return null;
  return value + ((sf - pts[start][0]) / (pts[end][0] - pts[start][0])) * (pts[end][1] - value);
}

function lawnLookupUncapped(lp, sf, freqIdx) {
  const pts = lp.pts;
  if (sf <= pts[0][0]) return { monthly: pts[0][freqIdx + 1], pricingBasis: 'TABLE_INTERPOLATION', pricingSource: 'MARKET_TABLE' };
  if (sf > LAWN_TABLE_MAX_SQFT) {
    const lo = pts[pts.length - 2], hi = pts[pts.length - 1];
    const slope = (hi[freqIdx + 1] - lo[freqIdx + 1]) / (hi[0] - lo[0]);
    return {
      monthly: Math.round(hi[freqIdx + 1] + (sf - hi[0]) * slope),
      pricingBasis: 'EXTRAPOLATED_ABOVE_TABLE_MAX',
      pricingSource: 'EXTRAPOLATED_TABLE',
    };
  }
  for (let i = 1; i < pts.length; i++) {
    if (sf <= pts[i][0]) {
      const lo = pts[i - 1], hi = pts[i];
      const ratio = (sf - lo[0]) / (hi[0] - lo[0]);
      return {
        monthly: Math.round(lo[freqIdx + 1] + ratio * (hi[freqIdx + 1] - lo[freqIdx + 1])),
        pricingBasis: 'TABLE_INTERPOLATION',
        pricingSource: 'MARKET_TABLE',
      };
    }
  }
  return { monthly: pts[pts.length - 1][freqIdx + 1], pricingBasis: 'TABLE_INTERPOLATION', pricingSource: 'MARKET_TABLE' };
}

// Delegates entirely to @waves/lawn-cost-floor so the preview floor is the same
// math the server bills. opts mirror the server's property/options:
//   complexityMinutes      extra labor minutes/visit — see lawnComplexityMinutes()
//   callbackReservePerVisit override of the $2 default (poor maintenance / high pressure)
function calcLawnFloorPrice(sf, grassType, visits, opts = {}) {
  const annualMaterialBudget = lawnMaterialBudget(grassType, visits);
  const materialCostPerVisit = lawnMaterialCostPerVisit(annualMaterialBudget, sf, visits);
  const floor = computeLawnCostFloor({
    lawnSqFt: sf,
    visits,
    materialCostPerVisit,
    laborMinutesBase: LAWN_PRICING_V2.laborMinutesBase,
    laborMinutesPer1000Sqft: LAWN_PRICING_V2.laborMinutesPer1000Sqft,
    complexityMinutes: Math.max(0, Number(opts.complexityMinutes) || 0),
    laborRate: LAWN_PRICING_V2.laborRateLoaded,
    routeDriveMinutes: LAWN_PRICING_V2.routeDensityMinutes[LAWN_PRICING_V2.defaultRouteDensity],
    callbackReservePerVisit: Number.isFinite(Number(opts.callbackReservePerVisit))
      ? Math.max(0, Number(opts.callbackReservePerVisit))
      : LAWN_PRICING_V2.callbackReservePerVisitDefault,
    equipmentReservePerVisit: LAWN_PRICING_V2.equipmentReservePerVisit,
    adminAnnual: LAWN_PRICING_V2.adminAnnualDefault,
    targetGrossMargin: LAWN_PRICING_V2.targetCollectedMarginFloor,
  });
  // Reported cost and margin: same shared math as the server, never a price input.
  const reported = computeLawnReportedCost({
    visits,
    materialCostPerVisit,
    laborRate: LAWN_PRICING_V2.laborRateLoaded,
    callbackReservePerVisit: LAWN_PRICING_V2.callbackReservePerVisitDefault,
    equipmentReservePerVisit: LAWN_PRICING_V2.equipmentReservePerVisit,
    adminAnnual: LAWN_PRICING_V2.adminAnnualDefault,
  });
  const pa = Math.ceil(floor.minimumCollectedAnnualPrice / visits);
  const ann = pa * visits;
  return {
    pa,
    ann,
    mo: Math.round(ann / 12 * 100) / 100,
    costFloorAnnual: floor.minimumCollectedAnnualPrice,
    costs: {
      annualMaterial: Math.round(reported.annualMaterial * 100) / 100,
      annualLabor: Math.round(reported.annualLabor * 100) / 100,
      annualDrive: Math.round(reported.annualDrive * 100) / 100,
      annualCallbackReserve: Math.round(reported.annualCallbackReserve * 100) / 100,
      annualAdmin: LAWN_PRICING_V2.adminAnnualDefault,
      total: Math.round(reported.annualCost * 100) / 100,
      pricingVersion: LAWN_PRICING_V2.pricingVersion,
    },
  };
}

/* ── main engine ────────────────────────────────────────────── */

// Mirrors TERMITE.systems.trelona in server/services/pricing-engine/constants.js (owner 2026-12-24: 20 ft on every new quote).
const TRELONA_SPACING_FT = 20;
const TRELONA_LINE_ALLOWANCE_FT = 12;

function buildTermiteClientKnobSnapshot(tmSystem, TI, isAnnualMonitoring) {
  const ap = TERMITE_ANNUAL_PLAN;
  return {
    system: tmSystem,
    stationCost: tmSystem === 'advance' ? TI.advanceStationCost : TI.trelonaStationCost,
    stationCostSource: tmSystem === 'advance' ? 'config' : TI.trelonaStationCostSource,
    laborMaterial: TI.laborMaterial,
    misc: TI.misc,
    installMultiplier: TI.multiplier,
    minStations: TI.minStations,
    spacingFt: tmSystem === 'advance' ? 10 : TRELONA_SPACING_FT,
    lineAllowanceFt: tmSystem === 'advance' ? 0 : TRELONA_LINE_ALLOWANCE_FT,
    ...(isAnnualMonitoring ? { plan: 'annual_monitoring', setupPerStation: ap.setupPerStation, setupFirstStations: ap.setupFirstStations, setupPerStationAfter: ap.setupPerStationAfter ?? ap.setupPerStation, annualBase: ap.annualBase, annualStep: ap.annualStep, bracketStations: ap.bracketStations, bracketFloor: ap.bracketFloor } : {}),
  };
}

function buildTermiteClientServiceRows({ monMonthly, isAnnualMonitoring, annualPlanFee, tmBond, rental, hasPestPlan }) {
  const rows = [{
    name: 'Termite Bait',
    service: 'termite_bait',
    mo: monMonthly,
    perTreatment: isAnnualMonitoring ? annualPlanFee : Math.round(monMonthly * 3 * 100) / 100,
    visitsPerYear: isAnnualMonitoring ? 1 : 4,
    ...(isAnnualMonitoring ? { plan: 'annual_monitoring', stationsOwnedBy: 'waves', annual: annualPlanFee, detail: `Annual station protection (1 annual inspection${hasPestPlan ? ' + quick check on bundled pest visits' : ''}; signed retreatment-only PDF)` } : {}),
    countsTowardWaveGuardTier: true,
    waveGuardTierEligible: true,
    discountable: false,
    discountEligible: false,
    waveGuardDiscountEligible: false,
    excludeFromPctDiscount: true,
    legacyTermiteBaitPercentDiscount: false,
  }];
  if (tmBond) {
    rows.push({
      name: tmBond.name, service: tmBond.serviceKey, bondTerm: tmBond.key, bondYears: tmBond.years,
      mo: tmBond.monthly, perTreatment: tmBond.perApp, visitsPerYear: 4, annual: tmBond.annual,
      discountable: false, discountEligible: false, waveGuardDiscountEligible: false, countsTowardWaveGuardTier: false,
    });
  }
  if (rental) {
    rows.push({
      name: 'Termite Station Rental', service: 'termite_station_rental', mo: rental.monthly,
      perTreatment: rental.perApp, visitsPerYear: 4, annual: rental.annual, retailValue: rental.retailValue,
      discountable: false, discountEligible: false, waveGuardDiscountEligible: false, countsTowardWaveGuardTier: false,
    });
  }
  return rows;
}

function buildTermiteClientMeasureFields({ fpEff, perim, termiteFootprintSqFt, termitePerimeterLF }) {
  return {
    footprintSqFt: { value: fpEff || null, source: termiteFootprintSqFt ? 'manual_override' : 'property_footprint' },
    perimeterLF: { value: perim, source: termitePerimeterLF ? 'manual_override' : 'computed_from_footprint' },
  };
}

function buildTermiteClientMaterialSource(tmSystem, TI) {
  return {
    station: tmSystem === 'advance' ? 'config' : TI.trelonaStationCostSource,
    cartridge: tmSystem === 'trelona' ? TI.cartridgeCostSource : 'none',
  };
}

function resolveTermiteClientPricing(perim, tmSystem, isAnnualMonitoring, TI) {
  const ap = TERMITE_ANNUAL_PLAN;
  const staAdv = Math.max(TI.minStations, Math.ceil(perim / 10));
  const staTre = Math.max(TI.minStations, Math.ceil((perim + TRELONA_LINE_ALLOWANCE_FT) / TRELONA_SPACING_FT));
  const sta = tmSystem === 'advance' ? staAdv : staTre;
  const setupFirst = Math.min(sta, ap.setupFirstStations);
  const annualSetupFee = Math.round(setupFirst * ap.setupPerStation + (sta - setupFirst) * (ap.setupPerStationAfter ?? ap.setupPerStation));
  const annualBrackets = Math.max(0, Math.ceil((sta - ap.bracketFloor) / ap.bracketStations));
  const annualPlanFee = Math.round(ap.annualBase + annualBrackets * ap.annualStep);
  const ai = isAnnualMonitoring ? annualSetupFee : Math.round((staAdv * (TI.advanceStationCost + TI.laborMaterial + TI.misc)) * TI.multiplier);
  const ti = isAnnualMonitoring ? annualSetupFee : Math.round((staTre * (TI.trelonaStationCost + TI.laborMaterial + TI.misc)) * TI.multiplier);
  const monMonthly = isAnnualMonitoring ? Math.round((annualPlanFee / 12) * 100) / 100 : termiteMonitoringMonthly(sta);
  return { sta, ai, ti, monMonthly, annualSetupFee, annualPlanFee };
}

function buildTermiteBaitClientQuote({ perim, fpEff, termiteFootprintSqFt, termitePerimeterLF, termiteBaitSystem, termiteBondTerm, termiteOwnership, termitePlan, hasPestPlan }) {
  const tmPlan = String(termitePlan || '').toLowerCase() === 'annual_monitoring' ? 'annual_monitoring' : 'quarterly';
  const isAnnualMonitoring = tmPlan === 'annual_monitoring';
  const tmSystem = isAnnualMonitoring ? 'trelona' : (termiteBaitSystem || 'trelona');
  const TI = TERMITE_INSTALL;
  const { sta, ai, ti, monMonthly, annualSetupFee, annualPlanFee } = resolveTermiteClientPricing(perim, tmSystem, isAnnualMonitoring, TI);
  const rentsStations = !isAnnualMonitoring && String(termiteOwnership || '').toLowerCase() === 'rent';
  const bondOptions = isAnnualMonitoring ? [] : termiteBondOptionsTable();
  const tmBond = isAnnualMonitoring ? null : (bondOptions.find((o) => o.key === termiteBondTerm) || null);
  const rental = rentsStations ? termiteStationRentalLine(tmSystem === 'advance' ? ai : ti) : null;
  const tmBait = {
    selectedSystem: tmSystem, system: tmSystem, selectedMonitoringTier: 'basic', monitoringTier: 'basic',
    monMonthly, ai, ti, bmo: monMonthly, pmo: monMonthly, perim, sta, plan: tmPlan,
    ...(isAnnualMonitoring ? { setupFee: annualSetupFee, setupPerStation: TERMITE_ANNUAL_PLAN.setupPerStation, annualFee: annualPlanFee, visitsPerYear: 1 } : {}),
    measurements: buildTermiteClientMeasureFields({ fpEff, perim, termiteFootprintSqFt, termitePerimeterLF }),
    pricingKnobs: buildTermiteClientKnobSnapshot(tmSystem, TI, isAnnualMonitoring),
    materialCostSource: buildTermiteClientMaterialSource(tmSystem, TI),
    bondOptions, selectedBondTerm: tmBond?.key ?? null,
    ownership: rentsStations ? 'rent' : 'own',
    stationsOwnedBy: (isAnnualMonitoring || rentsStations) ? 'waves' : 'customer',
    ...(rental ? { rented: true, stationRental: rental } : {}),
  };
  return { tmBait, tmBond, services: buildTermiteClientServiceRows({ monMonthly, isAnnualMonitoring, annualPlanFee, tmBond, rental, hasPestPlan }) };
}

function computeClientPreSlabHours(sqFt, useLargeRules) {
  if (useLargeRules && sqFt > PRE_SLAB_LARGE_RULES.thresholdSqFt) {
    const hrsAtThreshold = 0.5 + PRE_SLAB_LARGE_RULES.thresholdSqFt / 1500;
    const raw = hrsAtThreshold + (sqFt - PRE_SLAB_LARGE_RULES.thresholdSqFt) / PRE_SLAB_LARGE_RULES.rigSqFtPerHourAboveThreshold;
    return Math.min(PRE_SLAB_LARGE_RULES.maxHours, Math.max(1, raw));
  }
  return Math.min(5, Math.max(1, 0.5 + sqFt / 1500));
}

function clientPreSlabWarrantyAdd(warrantyTier, psSqft, useLargeRules) {
  if (warrantyTier !== 'EXTENDED') return 0;
  if (!useLargeRules || psSqft <= PRE_SLAB_LARGE_RULES.warrantyBaseSqFt) return 170;
  return 170 + Math.ceil((psSqft - PRE_SLAB_LARGE_RULES.warrantyBaseSqFt) / 1000) * PRE_SLAB_LARGE_RULES.warrantyExtraPer1000SqFt;
}

function buildPreSlabOneTimeItem(inputs, psSqft, isCommercial, { LABOR = 35, DRIVE = 20 } = {}) {
  if (isCommercial && inputs.commercialOneTimeScoped !== true) return null;
  const commercialFields = isCommercial ? {
    isCommercial: true,
    propertyType: 'commercial',
    commercialSubtype: inputs.commercialSubtype || null,
    taxable: true,
    taxCategory: 'nonresidential_pest_control',
  } : {};
  if (!(psSqft > 0)) {
    return {
      name: 'Pre-Slab',
      service: 'pre_slab_termiticide',
      price: null,
      detail: 'Slab sqft required',
      quoteRequired: true,
      ...commercialFields,
    };
  }
  const useLargeRules = inputs.preSlabLargeRules === true;
  const productKey = normalizePreSlabProductKey(inputs.preslabProductKey);
  const product = PRE_SLAB_TERMITICIDE_PRODUCTS[productKey];
  const vol = normalizePreSlabVolume(inputs.preslabVolume);
  const jobContext = normalizePreSlabJobContext(inputs.preslabJobContext, vol.key);
  const contextualMinimum = lookupPreSlabMinimum(psSqft, jobContext);
  const chemicalCostPerOz = product.containerCost / product.containerOz;
  const equipCost = 15;
  const complianceAdminCost = PRE_SLAB_COMPLIANCE_ADMIN_COST;
  const costPlusAt = (sqFt) => {
    const oz = sqFt / 10 * product.productOzPer10SqFt;
    const hrs = computeClientPreSlabHours(sqFt, useLargeRules);
    const drive = PRE_SLAB_INCLUDE_DRIVE_COST_BY_CONTEXT[jobContext] ? LABOR * DRIVE / 60 : 0;
    const totalCost = oz * chemicalCostPerOz + hrs * LABOR + equipCost + complianceAdminCost + drive;
    return { oz, hrs, drive, totalCost, price: Math.round(totalCost / product.marginDivisor) };
  };
  const actual = costPlusAt(psSqft);
  const productOz = actual.oz;
  const units = Math.max(1, Math.ceil(productOz / product.containerOz));
  const allocatedProductCost = productOz * chemicalCostPerOz;
  const fullContainerProductCost = units * product.containerCost;
  const usageStepPricedSqFt = PRE_SLAB_USAGE_STEP_SQFT > 0 ? Math.ceil(psSqft / PRE_SLAB_USAGE_STEP_SQFT) * PRE_SLAB_USAGE_STEP_SQFT : null;
  const usageStepPrice = usageStepPricedSqFt !== null && usageStepPricedSqFt !== psSqft ? costPlusAt(usageStepPricedSqFt).price : actual.price;
  const largeSlabFloorBeforeVolume = useLargeRules && psSqft > PRE_SLAB_LARGE_RULES.thresholdSqFt
    ? Math.round(psSqft * PRE_SLAB_LARGE_RULES.minRatePerSqFtAboveThreshold)
    : 0;
  const largeSlabFloorAfterVolume = Math.round(largeSlabFloorBeforeVolume * vol.multiplier);
  const preVolMax = Math.max(actual.price, usageStepPrice, contextualMinimum.floor);
  const priceBeforeVolumeDiscount = Math.max(preVolMax, largeSlabFloorBeforeVolume);
  const priceAfterVolumeDiscount = Math.max(Math.round(priceBeforeVolumeDiscount * vol.multiplier), contextualMinimum.floor, largeSlabFloorAfterVolume);
  const warranty = normalizePreSlabWarranty(inputs.preslabWarranty);
  const warrAdd = clientPreSlabWarrantyAdd(warranty.tier, psSqft, useLargeRules);
  const fp = priceAfterVolumeDiscount + warrAdd;
  const labelConfirmed = [true, 'true'].includes(inputs.preslabLabelConfirmed);
  const warrantyStatus = warranty.tier === 'EXTENDED' ? 'Extended 5-year warranty' : warranty.label;
  const detail = [
    psSqft.toLocaleString() + ' sf',
    product.shortLabel,
    Math.round(productOz * 100) / 100 + ' oz',
    units + (units === 1 ? ' unit' : ' units'),
    warrantyStatus,
    vol.key !== 'none' ? 'vol disc' : null,
  ].filter(Boolean).join(' | ');
  return {
    name: 'Pre-Slab',
    displayName: 'Pre-Slab Termiticide Treatment',
    service: 'pre_slab_termiticide',
    price: fp,
    detail,
    psSqft,
    productKey,
    productLabel: product.label,
    activeIngredient: product.activeIngredient,
    chemistryType: product.chemistryType,
    positioning: product.positioning,
    productOz: Math.round(productOz * 100) / 100,
    units,
    btl: units,
    containersRequired: units,
    containerOz: product.containerOz,
    containerCost: product.containerCost,
    chemicalCostPerOz: Math.round(chemicalCostPerOz * 10000) / 10000,
    allocatedProductCost: Math.round(allocatedProductCost * 100) / 100,
    productCost: Math.round(allocatedProductCost * 100) / 100,
    fullContainerProductCost: Math.round(fullContainerProductCost * 100) / 100,
    laborHrs: Math.round(actual.hrs * 100) / 100,
    laborCost: Math.round(actual.hrs * LABOR * 100) / 100,
    equipCost,
    complianceAdminCost,
    driveCost: Math.round(actual.drive * 100) / 100,
    includeDriveCost: PRE_SLAB_INCLUDE_DRIVE_COST_BY_CONTEXT[jobContext] === true,
    cost: Math.round(actual.totalCost * 100) / 100,
    rawPrice: actual.price,
    usageStepSqFt: PRE_SLAB_USAGE_STEP_SQFT,
    usageStepPricedSqFt,
    usageStepPrice,
    preSlabLargeRules: useLargeRules,
    largeSlabFloorApplied: largeSlabFloorBeforeVolume > preVolMax,
    jobContext,
    preSlabJobContext: jobContext,
    preSlabJobContextLabel: PRE_SLAB_JOB_CONTEXT_LABELS[jobContext] || PRE_SLAB_JOB_CONTEXT_LABELS.standalone,
    contextualFloor: contextualMinimum.floor,
    contextualMinimumBasis: contextualMinimum.basis,
    floorBeforeVolumeDiscount: contextualMinimum.floor,
    floorAfterVolumeDiscount: contextualMinimum.floor,
    priceBeforeVolumeDiscount,
    priceAfterVolumeDiscount,
    volDisc: vol.key !== 'none',
    volumeDiscount: vol.key,
    volumeDiscountMultiplier: vol.multiplier,
    basePrice: priceAfterVolumeDiscount,
    warrAdd,
    warrantyTier: warranty.tier,
    warrantyLabel: warranty.label,
    warrantyStatus,
    warrantyExtendedSelected: warranty.tier === 'EXTENDED',
    labelConfirmed,
    requiresManualReview: !labelConfirmed,
    manualReviewReasons: labelConfirmed ? [] : ['pre_slab_label_confirmation_required'],
    certificateOfComplianceRequired: true,
    warningText: product.warning,
    ...commercialFields,
    ...(isCommercial ? { commercialPricingMode: 'auto_estimate', excludeFromPctDiscount: true } : {}),
  };
}

function normalizeBoraCareV2Mode(token, allowed, fallback) {
  const clean = String(token || '').trim().toLowerCase();
  return allowed.includes(clean) ? allowed[0] : fallback;
}

function computeBoraCareV2GalAndHours({ bcEffectiveAtticSqft, bcDirectWoodSqft, bcSurfaceSqft, bcTotalSqft, bcSurfaceOnly, isMultiDay, opts }) {
  const b = BORACARE_PRICING;
  const treatmentType = normalizeBoraCareV2Mode(opts.boracareTreatmentType, ['preventative', 'preventive', 'pretreat', 'pre_treat', 'pre-treat', 'prevention'], 'curative');
  const atticHeight = normalizeBoraCareV2Mode(opts.boracareAtticHeight, ['tall', 'high', 'steep', 'over_6', '>6'], 'standard');
  const atticDifficulty = normalizeBoraCareV2Mode(opts.boracareAtticDifficulty, ['difficult', 'tight', 'hard', 'restricted', 'obstructed'], 'standard');
  const woodMultiplier = bcDirectWoodSqft > 0 ? 1 : (atticHeight === 'tall' ? b.woodMultiplierTall : b.woodMultiplierStandard);
  const solutionParts = treatmentType === 'preventative' ? b.solutionPartsPreventative : b.solutionPartsCurative;
  const rawWoodSurfaceSqFt = (bcEffectiveAtticSqft > 0 ? bcEffectiveAtticSqft * woodMultiplier : 0) + bcSurfaceSqft;
  const rawFinishedGallons = rawWoodSurfaceSqFt / b.finishedSqFtPerGal;
  const gal = Math.max(bcSurfaceOnly ? 1 : 3, Math.ceil(rawFinishedGallons / solutionParts));
  const baseAtticHrs = isMultiDay ? Math.max(6, 1.5 + bcTotalSqft / 800) : Math.max(2, 1.5 + bcTotalSqft / 1000);
  const extraTankRefills = Math.max(0, Math.ceil(rawFinishedGallons / b.tankSizeGal) - b.baseTankCount);
  const v2AtticHrs = (baseAtticHrs + extraTankRefills * b.refillHrsPerTank) * (atticDifficulty === 'difficult' ? b.difficultyLaborMultiplier : 1);
  const lhr = bcSurfaceOnly
    ? Math.min(6, bcTotalSqft / b.surfaceLaborSqFtPerHour)
    : Math.min(isMultiDay ? b.maxLaborHrsMultiDay : b.maxLaborHrsStandard, v2AtticHrs);
  return {
    gal,
    lhr,
    v2Meta: { woodSurfaceSqFt: Math.round(rawWoodSurfaceSqFt), finishedGallons: Math.round(rawFinishedGallons * 100) / 100, treatmentType, atticHeight, atticDifficulty },
  };
}

function resolveBoraCareClientArea(opts) {
  const posNum = (v) => (Number(v) > 0 ? Number(v) : 0);
  const bcAtticSqft = posNum(opts.bcSqft);
  const bcRawWoodVal = posNum(opts.bcRawWoodSqft ?? opts.bcRawWoodSqFtAlias);
  const bcDirectWoodSqft = bcAtticSqft === 0 ? bcRawWoodVal : 0;
  const bcEffectiveAtticSqft = bcAtticSqft > 0 ? bcAtticSqft : bcDirectWoodSqft;
  const bcSurfaceLinear = posNum(opts.bcSurfaceLF ?? opts.bcWallLF);
  const bcSurfaceHeightVal = posNum(opts.bcSurfaceHeight ?? opts.bcWallHeight) || 8;
  const bcSurfaceSqft = bcSurfaceLinear * bcSurfaceHeightVal;
  return {
    bcEffectiveAtticSqft,
    bcDirectWoodSqft,
    bcSurfaceSqft,
    bcTotalSqft: bcEffectiveAtticSqft + bcSurfaceSqft,
  };
}

function computeBoraCareV1GalAndHours({ bcTotalSqft, bcSurfaceOnly, isMultiDay }) {
  const b = BORACARE_PRICING;
  const lhr = isMultiDay
    ? Math.min(10, Math.max(6, 1.5 + bcTotalSqft / 800))
    : (bcSurfaceOnly ? Math.min(6, bcTotalSqft / b.surfaceLaborSqFtPerHour) : Math.min(6, Math.max(2, 1.5 + bcTotalSqft / 1000)));
  return { gal: Math.max(bcSurfaceOnly ? 1 : 3, Math.ceil(bcTotalSqft / b.coverage)), lhr, v2Meta: null };
}

const TERMITE_PRICING_GATE_DEFAULTS = Object.freeze({
  foamSpotFloor225: false,
  termiteTreatmentRenewal249: false,
});
let TERMITE_PRICING_GATES = { ...TERMITE_PRICING_GATE_DEFAULTS };

export function applyServerTermitePricingGates(flags) {
  const f = plainRecordOrNull(flags);
  TERMITE_PRICING_GATES = {
    foamSpotFloor225: f?.foamSpotFloor225 === true,
    termiteTreatmentRenewal249: f?.termiteTreatmentRenewal249 === true,
  };
  return { ...TERMITE_PRICING_GATES };
}

function resolveTermiteRenewal249Flag(flag) {
  return typeof flag === 'boolean' ? flag : TERMITE_PRICING_GATES.termiteTreatmentRenewal249 === true;
}

function resolveFoamSpotFloor225Flag(flag) {
  return typeof flag === 'boolean' ? flag : TERMITE_PRICING_GATES.foamSpotFloor225 === true;
}

function termiteOptInRenewalOffer(enabled) {
  if (!resolveTermiteRenewal249Flag(enabled)) return null;
  return {
    available: true,
    optIn: true,
    includedInTotal: false,
    annualPrice: 249,
    type: 'retreatment_only',
    label: 'Optional Annual Retreatment Warranty Renewal ($249/yr)',
  };
}

function trenchingClientRenewal(warrantyBlocked, enabled) {
  const offer = warrantyBlocked ? null : termiteOptInRenewalOffer(enabled);
  return { offer, ren: offer ? offer.annualPrice : 325 };
}

function foamOneTimeFloor(enabled) {
  return resolveFoamSpotFloor225Flag(enabled) ? 225 : 0;
}

function buildBoraCareClientItem(opts) {
  const b = BORACARE_PRICING;
  const area = resolveBoraCareClientArea(opts);
  if (!(area.bcTotalSqft > 0)) {
    return { name: 'Bora-Care Wood Treatment Service', price: null, detail: 'Attic/raw wood sqft or surface linear ft required', quoteRequired: true };
  }
  const bcSurfaceOnly = area.bcEffectiveAtticSqft <= 0;
  const isMultiDay = area.bcTotalSqft > 4500;
  const metrics = opts.boraCareAtticV2Flag === true
    ? computeBoraCareV2GalAndHours({ ...area, bcSurfaceOnly, isMultiDay, opts })
    : computeBoraCareV1GalAndHours({ bcTotalSqft: area.bcTotalSqft, bcSurfaceOnly, isMultiDay });
  const materialCost = Math.round(metrics.gal * b.galCost * 100) / 100;
  const laborRate = b.laborRate ?? opts.LABOR;
  const rawPrice = Math.round((materialCost + metrics.lhr * laborRate + b.equipCost) / b.marginDivisor);
  const fp = opts.otP(bcSurfaceOnly ? Math.max(b.minJobPrice, rawPrice) : rawPrice);
  const surfaceNote = area.bcSurfaceSqft > 0 ? ' (incl. ' + area.bcSurfaceSqft.toLocaleString() + ' sf surface)' : '';
  const detail = '~' + area.bcTotalSqft.toLocaleString() + ' sf' + surfaceNote + ' | ' + metrics.gal + ' gal | ' + metrics.lhr.toFixed(1) + ' hrs' + (isMultiDay ? ' (multi-day)' : '');
  const annualRenewalOffer = termiteOptInRenewalOffer(opts.termiteTreatmentRenewal249);
  return { name: 'Bora-Care Wood Treatment Service', price: fp, detail, atticIsEstimated: opts.atticIsEstimated, bcSqft: area.bcTotalSqft, gal: metrics.gal, lhr: metrics.lhr, isMultiDay, annualRenewalOffer, ...(metrics.v2Meta || {}) };
}

// Lines only the server prices. This engine's shrub ladder knows 6x only, so
// the office 4x program stops here instead of showing a 6x price.
function assertPricedHere(inputs) {
  assertNoAreaAddOns(inputs);
  if (inputs?.svcTs && inputs.tsTier === 'four_x') throw new Error('The 4x tree & shrub program is priced by the server. Generate the estimate again.');
}

export function calculateEstimate(inputs) {
  assertPricedHere(inputs);
  const {
    homeSqFt: _homeSqFt,
    stories: _stories,
    lotSqFt: _lotSqFt,
    propertyType,
    hasPool,
    hasPoolCage,
    poolCageSize,
    indoor,
    attachedGarage,
    shrubDensity,
    treeDensity,
    landscapeComplexity,
    nearWater,
    waterDistance,
    waterProximity,
    hasDock,
    nearWaterManualOverride,
    urgency,
    isAfterHours,
    isRecurringCustomer: isRC,
    bedArea: _bedArea,
    palmCount: _palmCount,
    palmTreatmentCount: _palmTreatmentCount,
    treeCount: _treeCount,
    roachModifier: roachMod,
    pestFreq: _pestFreq,
    plugArea: _plugArea,
    plugSpacing: _plugSpacing,
    topDressArea: _topDressArea,
    grassType: _grassType,
    lawnFreq: _lawnFreq,
    measuredTurfSf: _measuredTurfSf,
    estimatedTurfSf: _estimatedTurfSf,
    imperviousSurfacePercent: _imperviousSurfacePercent,
    imperviosSurfacePercent: _imperviosSurfacePercent,
    estimatedBedAreaPercent: _estimatedBedAreaPercent,
    mosquitoStationCount: _mosquitoStationCount,
    mosquitoDunkCount: _mosquitoDunkCount,
    otLawnType,
    exclSimple: exS,
    exclModerate: exM,
    exclAdvanced: exA,
    exclWaive: exW,
    bedbugRooms: _bedbugRooms,
    bedbugMethod,
    bedbugSeverity,
    bedbugPrepStatus,
    bedbugOccupancyType,
    bedbugHeatScope,
    bedbugSubcontractCost,
    termiteFootprintSqFt: _termiteFootprintSqFt,
    termitePerimeterLF: _termitePerimeterLF,
    termiteBaitComplexity,
    termiteBaitSystem,
    termiteMonitoringTier,
    termiteBondTerm,
    termiteOwnership,
    termitePlan,
    trenchingPerimeterLF: _trenchingPerimeterLF,
    trenchingConcreteLF: _trenchingConcreteLF,
    trenchingDirtLF: _trenchingDirtLF,
    trenchingConcretePct: _trenchingConcretePct,
    trenchingEstimateFromFootprint,
    trenchingProductKey,
    trenchingApplicationRate,
    trenchingDepthFt,
    trenchingWarrantyTier,
    trenchingLabelConfirmed,
    boracareSqft: bcSqft,
    boracareRawWoodSqFt: bcRawWoodSqft,
    rawWoodSqFt: bcRawWoodSqFtAlias,
    boracareSurfaceLinearFt: bcSurfaceLF,
    boracareSurfaceHeightFt: bcSurfaceHeight,
    boracareWallLinearFt: bcWallLF,
    boracareWallHeightFt: bcWallHeight,
    boracareTreatmentType,
    boracareAtticHeight,
    boracareAtticDifficulty,
    boraCareAtticV2: boraCareAtticV2Flag,
    preslabSqft: psSqft,
    foamPoints: _foamPoints,
    foamRecurringPoints: _foamRecurringPoints,
    foamRecurringFreq,
    roachType,
    roachSeverity,
    // Service selections (booleans)
    svcLawn,
    svcPest,
    svcTs,
    svcInjection,
    svcMosquito,
    svcTermiteBait,
    svcRodentBait,
    svcOnetimePest,
    svcOnetimeLawn,
    svcOnetimeMosquito,
    svcPlugging,
    svcTopdress,
    svcDethatch,
    dethatchingCleanupLevel,
    dethatchingDebrisRemovalIncluded,
    dethatchingAccess,
    dethatchingAccessDifficulty,
    dethatchingManagerApproved,
    dethatchingManagerApprovalReason,
    thatchProbe1Inches,
    thatchProbe2Inches,
    thatchProbe3Inches,
    thatchDepthInches,
    thatchMeasurementSource,
    svcTrenching,
    svcBoracare,
    svcPreslab,
    svcFoam,
    svcFoamRecurring,
    svcRodentTrap,
    svcFlea,
    svcWasp,
    svcRoach,
    svcBedbug,
    svcExclusion,
    // v1.5 inputs
    accessDifficulty,   // 'EASY' | 'MODERATE' | 'DIFFICULT' — gate access, narrow side yards
    hasIrrigation,      // boolean — extensive irrigation creates standing water
    injectablePalms: _injectablePalms, // legacy manual override for injectable palm count
    bedbugEquipment,    // 'SUBCONTRACT' | 'INHOUSE' — heat treatment equipment source
  } = inputs;

  const homeSqFt = Number(_homeSqFt) || 0;
  const stories = Math.max(1, Number(_stories) || 1);
  const lotSqFt = Number(_lotSqFt) || 0;
  const bedArea = Number(_bedArea) || 0;
  const palmCount = Number(_palmCount) || 0;
  const treeCount = Number(_treeCount) || 0;
  const pestFreq = Number(_pestFreq) || 4;
  const plugArea = Math.max(0, Number(_plugArea) || 0);
  const plugSpacing = Number(_plugSpacing) || 12;
  const topDressArea = Math.max(0, Number(_topDressArea) || 0);
  const bedbugRooms = Number(_bedbugRooms) || 1;
  const termiteFootprintSqFt = toPositiveNumber(_termiteFootprintSqFt);
  const termitePerimeterLF = toPositiveNumber(_termitePerimeterLF);
  const trenchingPerimeterLF = toPositiveNumber(_trenchingPerimeterLF);
  const hasTrenchingConcreteLF = hasNonNegativeNumber(_trenchingConcreteLF);
  const hasTrenchingDirtLF = hasNonNegativeNumber(_trenchingDirtLF);
  const hasTrenchingConcretePct = hasNonNegativeNumber(_trenchingConcretePct);
  const trenchingConcreteLF = hasTrenchingConcreteLF ? toNonNegativeNumber(_trenchingConcreteLF) : 0;
  const trenchingDirtLF = hasTrenchingDirtLF ? toNonNegativeNumber(_trenchingDirtLF) : 0;
  const trenchingConcretePctRaw = hasTrenchingConcretePct ? toNonNegativeNumber(_trenchingConcretePct) : 0;
  const trenchingConcretePct = trenchingConcretePctRaw > 1
    ? trenchingConcretePctRaw / 100
    : trenchingConcretePctRaw;
  const requestedGrassType = String(_grassType || '').trim();
  const grassType = normalizeGrassType(_grassType);
  // Explicit unmatched grass (paspalum etc.) — same defaulted-loudly contract
  // as the server engine; an empty track is the ordinary default, not unknown.
  const grassTypeWasDefaulted = matchGrassTrack(_grassType) === null && requestedGrassType !== '';
  const lawnFreq = resolveLawnFreq(_lawnFreq);
  const mosquitoStationCount = Math.max(0, Math.round(Number(_mosquitoStationCount) || 0));
  const mosquitoDunkCount = Math.max(0, Math.round(Number(_mosquitoDunkCount) || 0));

  const LABOR = 35, DRIVE = 20;
  const footprint = homeSqFt > 0 ? Math.round(homeSqFt / stories) : 0;
  // The bed bug treatment sizes on the home's TOTAL living area, not the ground-floor footprint (owner ruling 2026-11-26
  // "whole home"; mirrors the server's resolveWholeHomeSize for a plain living-area input). The cockroach treatment stays on
  // the ground-floor footprint (owner 2026-11-27).
  const wholeHomeSqFt = homeSqFt > 0 ? Math.round(homeSqFt) : 0;
  const treeNum = treeDensity === 'HEAVY' ? 2 : treeDensity === 'MODERATE' ? 1 : 0;
  const estimateHardscape = (targetLotSqFt = lotSqFt) => estimateClientHardscape({
    lotSqFt: targetLotSqFt,
    propertyType,
    hasPool,
    hasPoolCage,
  });

  const selectedServiceFlags = [
    svcLawn,
    svcPest,
    svcTs,
    svcInjection,
    svcMosquito,
    svcTermiteBait,
    svcRodentBait,
    svcOnetimePest,
    svcOnetimeLawn,
    svcOnetimeMosquito,
    svcPlugging,
    svcTopdress,
    svcDethatch,
    svcTrenching,
    svcBoracare,
    svcPreslab,
    svcFoam,
    svcFoamRecurring,
    svcRodentTrap,
    svcFlea,
    svcWasp,
    svcRoach,
    svcBedbug,
    svcExclusion,
  ];
  const preSlabOnly = !!svcPreslab && selectedServiceFlags.filter(Boolean).length === 1;
  // Recurring foam is priced from drill points + cadence, not footprint, so a
  // foam-only quote must not be gated on sqft (mirrors the V2 estimator).
  const foamRecurringOnly = !!svcFoamRecurring && selectedServiceFlags.filter(Boolean).length === 1;
  if (!preSlabOnly && !foamRecurringOnly && homeSqFt <= 0 && lotSqFt <= 0) {
    return { error: 'Enter home sq ft or lot size.' };
  }

  /* ── urgency multiplier ──────────────────────────────────── */
  let urgMult = 1.0, urgLabel = '';
  if (urgency === 'SOON') {
    urgMult = isAfterHours ? 1.50 : 1.25;
    urgLabel = isAfterHours ? 'Soon+AH (+50%)' : 'Soon (+25%)';
  } else if (urgency === 'URGENT') {
    urgMult = isAfterHours ? 2.0 : 1.50;
    urgLabel = isAfterHours ? 'Emerg AH (+100%)' : 'Emergency (+50%)';
  }

  const rD = isRC ? 0.85 : 1.0;
  function otP(b) { return Math.round(b * urgMult * rD); }

  /* ── field verify tracking ───────────────────────────────── */
  let fieldVerify = [];
  const bedAreaIsEstimated = !bedArea;
  // atticIsEstimated flag — caller can pass boracareSqftAuto if needed;
  // for now we assume auto-estimated when boracareSqft was auto-filled
  const atticIsEstimated = inputs.boracareSqftAuto || false;

  let R = {}, wgServices = [];
  let notes = [];
  const pricingMetadata = {
    warnings: [],
    manualReviewReasons: [],
    skippedServices: [],
    // Resolved floor arm state for THIS fallback pricing run. The save path
    // persists the result at estimate_data.result, so estimate-public's
    // estimateLawnFloorArmed reads the stamp and view/accept clamps exactly
    // as the quote was priced even if the global switch flips later —
    // matching the server engine's pricingMetadata stamp (codex P2 round 9
    // on #2827).
    lawnCostFloorArmed: LAWN_PRICING_V2.useLawnCostFloor === true,
    // This fallback prices under the 2026-11-26 rules it mirrors (palm credit minimum, one-time lawn rise), so the
    // server's saved-estimate reader replays the saved quote under them (estimate-floor-signal-replay.js).
    legacyPricingRules: false,
    // One-time pest for new quotes (2026-11-26): this fallback prices under the new rule.
    legacyOneTimePestBuffer: false,
    // Pest above the 5,500 sq ft table (2026-11-26): the premium is server-only (its rate and start are code constants there; this
    // mirror keeps the table as a literal, so it cannot price the premium in step with the server). At or below 5,500 the premium is
    // zero and the fallback is the new rule (false). Above it with pest requested the fallback priced the flat top, so it does not
    // claim the new rule (the stamp is left MISSING). The server refuses that save by the home size (409) and prices it itself.
    ...((svcPest || svcOnetimePest) && footprint > 5500 ? {} : { legacyPestAboveTable: false }),
    // Whole-home sizing (2026-11-26): this fallback sizes the bed bug treatment on total living area, as the server does, and
    // says so. It is the preview's own record only: the server never stores a browser-priced bed bug or rodent guarantee row
    // (409), and writes its own reading of this stamp on a save it could not price.
    legacyWholeHomeSizing: false,
    // One lawn price lane (2026-11-26): this fallback prices lawn plans and one-time lawn under the rule, and says so. It is the
    // preview's own record only: the server never stores a browser-priced lawn row (409), and writes its own reading of this stamp
    // on a save it could not price.
    legacyLawnOneLane: false,
    // Termite bait % discount exclusion (owner 2026-11-28): termite_bait counts toward WaveGuard tier, receives 0% discount.
    legacyTermiteBaitPercentDiscount: false,
    // Resolved program minimum for THIS run (0 = disarmed) — same replay
    // rule: estimate-public and the converter clamp/protect a saved fallback
    // quote at the minimum it was priced with, never the live global at
    // render time (pre-push codex P0, round 9). This also makes the
    // config-refresh fail-open self-consistent: whatever value priced the
    // quote is the value view/accept replays.
    lawnProgramMinimumMonthly: (() => {
      const n = Number(LAWN_PRICING_V2.programMinimumMonthly);
      return Number.isFinite(n) && n > 0 ? n : 0;
    })(),
    // Pest floor state mirrors the server engine's stamps so replay
    // resolution reads one shape everywhere.
    pestProgramFloorArmed: PEST_BASE.enforceFloorPostDiscount === true,
    pestProgramFloorPerVisit: PEST_BASE.floorPerVisit,
    // The base this quote priced from (pest_base.base, DB-synced). The save
    // gate fails closed on a mismatch — a stale bundle must not persist
    // yesterday's base after a pricing change (codex #3182 r2 P1).
    pestBasePerVisit: PEST_BASE.basePerVisit,
  };
  const uniqueStrings = values => [...new Set((values || []).filter(Boolean))];
  const addRoutingWarning = warning => {
    pricingMetadata.warnings = uniqueStrings([...pricingMetadata.warnings, warning]);
  };
  const addManualReviewReason = reason => {
    pricingMetadata.manualReviewReasons = uniqueStrings([...pricingMetadata.manualReviewReasons, reason]);
  };
  const addSkippedService = skipped => {
    if (!skipped) return;
    pricingMetadata.skippedServices.push(skipped);
    if (skipped.skippedDuplicateRoachLine) {
      pricingMetadata.skippedDuplicateRoachLine = true;
      pricingMetadata.skippedService = skipped.skippedService;
      pricingMetadata.skippedReason = skipped.skippedReason;
    }
  };
  const isCommercial = isCommercialEstimateInput(inputs);
  const commercialManualSpecItems = [];
  if (isCommercial && needsCommercialPestFallback(inputs)) {
    commercialManualSpecItems.push(commercialManualQuoteItem("commercial_pest", inputs));
  }
  if (isCommercial && hasAnySelectedFlag(inputs, COMMERCIAL_LAWN_FALLBACK_FLAGS)) {
    commercialManualSpecItems.push(commercialManualQuoteItem("commercial_lawn", inputs));
  }
  function addLawnCustomQuoteNote() {
    if (notes.some(n => n.type === 'LAWN_CUSTOM_QUOTE')) return;
    notes.push({
      type: 'LAWN_CUSTOM_QUOTE',
      text: 'Turf area exceeds 20,000 sq ft. Pricing was extrapolated and requires field verification/custom quote.',
      priority: 'HIGH',
    });
  }

  function estimateLegacyTurfArea() {
    let hardscapeEstimate = 800;
    const propertyTypeKey = String(propertyType || '').toLowerCase();
    if (propertyTypeKey.includes('town') || propertyTypeKey.includes('duplex')) {
      hardscapeEstimate = 400 + Math.max(0, Math.round((lotSqFt - 7500) * 0.02));
    } else if (propertyTypeKey.includes('condo')) {
      hardscapeEstimate = 200 + Math.max(0, Math.round((lotSqFt - 7500) * 0.05));
    }
    else if (propertyTypeKey.includes('commercial')) hardscapeEstimate = lotSqFt * 0.15;
    else {
      if (lotSqFt > 7500) hardscapeEstimate += (Math.min(lotSqFt, 15000) - 7500) * 0.03;
      if (lotSqFt > 15000) hardscapeEstimate += (lotSqFt - 15000) * 0.05;
    }
    if (hasPoolCage) hardscapeEstimate += 600;
    else if (hasPool) hardscapeEstimate += 450;

    const openArea = Math.max(0, Math.round(lotSqFt - footprint - hardscapeEstimate));
    let score = 0;
    if (hasPool) score += 2;
    if (hasPoolCage) score += 2;
    if (shrubDensity === 'MODERATE') score += 1; else if (shrubDensity === 'HEAVY') score += 2;
    if (treeDensity === 'MODERATE') score += 1; else if (treeDensity === 'HEAVY') score += 2;
    if (landscapeComplexity === 'MODERATE') score += 1; else if (landscapeComplexity === 'COMPLEX') score += 2;
    if (bedArea > 0 && lotSqFt > 0) {
      const bedRatio = bedArea / lotSqFt;
      if (bedRatio >= 0.20) score += 3;
      else if (bedRatio >= 0.10) score += 1;
    }
    const turfFactors = [0.78, 0.73, 0.68, 0.63, 0.58, 0.53, 0.48, 0.43, 0.38, 0.33];
    return {
      turfSf: Math.round(openArea * turfFactors[Math.min(score, 9)]),
      openArea,
    };
  }

  function computeTurfArea() {
    if (hasNonNegativeNumber(_measuredTurfSf)) {
      const measured = Number(_measuredTurfSf);
      return { turfSf: measured, turfEstimated: false, turfConfidence: 'HIGH', turfBasis: 'measuredTurfSf', turfFlags: [] };
    }
    const estimated = toPositiveNumber(_estimatedTurfSf);
    if (estimated > 0) {
      return { turfSf: estimated, turfEstimated: true, turfConfidence: 'MEDIUM', turfBasis: 'estimatedTurfSf', turfFlags: [] };
    }
    const hasLotBasedTurfFields =
      hasNonNegativeNumber(_imperviousSurfacePercent) ||
      hasNonNegativeNumber(_imperviosSurfacePercent) ||
      hasNonNegativeNumber(_estimatedBedAreaPercent);
    if (!hasLotBasedTurfFields) {
      const legacy = estimateLegacyTurfArea();
      return {
        turfSf: legacy.turfSf,
        turfEstimated: true,
        turfConfidence: 'LOW',
        turfBasis: 'legacyHardscapeEstimate',
        turfOpenArea: legacy.openArea,
        turfFlags: ['FIELD_VERIFY_TURF_SQFT'],
      };
    }
    const rawImperviousPct = hasNonNegativeNumber(_imperviousSurfacePercent)
      ? _imperviousSurfacePercent
      : (hasNonNegativeNumber(_imperviosSurfacePercent) ? _imperviosSurfacePercent : 20);
    const imperviousPct = toNonNegativeNumber(rawImperviousPct, 20);
    const openArea = Math.max(0, Math.round(lotSqFt * (1 - Math.min(1, imperviousPct / 100))));
    const hasBedPercent = hasNonNegativeNumber(_estimatedBedAreaPercent);
    const hasExplicitBedArea = _bedArea !== undefined && _bedArea !== null && _bedArea !== ''
      && Number.isFinite(Number(_bedArea)) && Number(_bedArea) >= 0;
    const turfBedArea = hasBedPercent
      ? Math.round(openArea * (Number(_estimatedBedAreaPercent) / 100))
      : (hasExplicitBedArea ? Number(_bedArea) : Math.round(openArea * 0.15));
    return {
      turfSf: Math.max(0, Math.round(openArea - turfBedArea)),
      turfEstimated: true,
      turfConfidence: 'LOW',
      turfBasis: 'lotFallback',
      turfOpenArea: openArea,
      turfFlags: ['FIELD_VERIFY_TURF_SQFT'],
    };
  }

  const turfArea = computeTurfArea();
  // LOW-graded turf is a provenance guess, not a measurement — turf-priced
  // results built on it carry the send-gate marker so a CLIENT_FALLBACK
  // persist can never store the guessed price as customer-ready (server
  // mirror: the lawn line's low_confidence_turf manualReviewReason).
  const lowConfidenceTurf = String(turfArea.turfConfidence || '').toUpperCase() === 'LOW'
    || (turfArea.turfFlags || []).includes('FIELD_VERIFY_TURF_SQFT');
  // Plugging is not here: it prices only from its own entered area (server mirror: turfPricedServicesSelected).
  const hasTurfPricedService = svcLawn || svcOnetimeLawn || svcTopdress || svcDethatch;
  if (hasTurfPricedService) {
    turfArea.turfFlags.forEach(flag => {
      if (!fieldVerify.includes(flag)) fieldVerify.push(flag);
    });
  }

  /* ── pricing modifiers tracking ─────────────────────────── */
  const modifiers = [];
  const addMod = (service, label, impact, type = 'info') => modifiers.push({ service, label, impact, type });
  const pestFootprintBrackets = clientPestFootprintBrackets(inputs.pestLargeHomeBrackets === true);
  const pestInterp = (v, b) => {
    if (v <= b[0].at) return b[0].adj;
    if (v >= b[b.length - 1].at) return b[b.length - 1].adj;
    for (let i = 1; i < b.length; i++) {
      if (v <= b[i].at) {
        const lo = b[i - 1];
        const hi = b[i];
        const ratio = (v - lo.at) / (hi.at - lo.at);
        return Math.round(lo.adj + ratio * (hi.adj - lo.adj));
      }
    }
    return 0;
  };
  const cageSize = ['SMALL', 'MEDIUM', 'LARGE', 'OVERSIZED'].includes(String(poolCageSize || '').toUpperCase())
    ? String(poolCageSize).toUpperCase()
    : 'MEDIUM';
  const cageAdjBySize = { SMALL: 5, MEDIUM: 8, LARGE: 12, OVERSIZED: 18 };
  // Deprecated client mirror of server/services/pricing-engine/constants.PEST.
  // Keep these literals synced until this file is retired. Synced to the v2
  // cadence curve (live default since 2026-07-23).
  const pestFrequencyTiers = [
    { f: 4, label: 'Quarterly', disc: 1.00, rec: pestFreq === 4 },
    { f: 6, label: 'Bi-Monthly', disc: 0.88, rec: pestFreq === 6 },
    { f: 12, label: 'Monthly', disc: 0.78, rec: pestFreq === 12 },
  ];

  // Track active pest price modifiers and non-pricing property context.
  addMod('property', `Home: ${homeSqFt.toLocaleString()} sq ft · ${stories} story`, 0, 'info');
  addMod('property', `Footprint: ${footprint.toLocaleString()} sq ft`, 0, 'info');
  addMod('property', `Lot: ${lotSqFt.toLocaleString()} sq ft`, 0, 'info');

  // Footprint impact — based on actual chemical cost + labor data
  const fpAdj = pestInterp(footprint, pestFootprintBrackets);
  addMod('pest', `Footprint: ${footprint.toLocaleString()} sq ft → ${fpAdj >= 0 ? '+' : ''}$${fpAdj}/visit`, fpAdj, fpAdj > 0 ? 'up' : fpAdj < 0 ? 'down' : 'info');


  // Pool
  if (hasPoolCage) addMod('pest', `Pool cage (${cageSize.toLowerCase()}): +$${cageAdjBySize[cageSize]}/visit`, cageAdjBySize[cageSize], 'up');
  else if (hasPool) addMod('pest', 'Pool (no cage): $0/visit', 0, 'info');
  else addMod('pest', 'No pool: $0/visit', 0, 'info');

  // Shrubs
  if (shrubDensity === 'HEAVY') addMod('pest', 'Heavy shrubs: +$6/visit', 6, 'up');
  else if (shrubDensity === 'MODERATE') addMod('pest', 'Moderate shrubs: $0/visit', 0, 'info');
  else if (shrubDensity === 'LIGHT') addMod('pest', 'Light shrubs: -$5/visit', -5, 'down');
  else addMod('pest', 'Shrubs: not specified', 0, 'info');

  // Complexity
  if (landscapeComplexity === 'COMPLEX') addMod('pest', 'Complex landscape: +$3/visit', 3, 'up');
  else if (landscapeComplexity === 'MODERATE') addMod('pest', 'Moderate landscape: $0/visit', 0, 'info');
  else if (landscapeComplexity === 'SIMPLE') addMod('pest', 'Simple landscape: -$5/visit', -5, 'down');
  else addMod('pest', `${landscapeComplexity || 'Simple'} landscape: $0/visit`, 0, 'info');

  // Water proximity
  const waterAdj = (nearWater && nearWater !== 'NONE' && nearWater !== 'NO' && nearWater !== false) ? 3 : 0;
  if (waterAdj > 0) addMod('pest', `Near water: +$3/visit`, waterAdj, 'up');
  else addMod('pest', 'No water nearby: $0/visit', 0, 'info');

  // Indoor treatment
  if (indoor) addMod('pest', 'Indoor treatment: +$15/visit', 15, 'up');
  else addMod('pest', 'Exterior only: $0/visit', 0, 'info');

  // Attached garage (server mirror: PEST.additionalAdjustments.attachedGarage)
  if (attachedGarage) addMod('pest', 'Attached garage: +$5/visit', 5, 'up');

  // Urgency
  if (urgency === 'SOON') addMod('one-time', `Urgency (Soon): +25%`, 25, 'up');
  else if (urgency === 'URGENT') addMod('one-time', `Urgency (Emergency): +50%`, 50, 'up');
  else addMod('one-time', 'Routine service: standard pricing', 0, 'info');

  // Property type adjustment
  const ptLower = (propertyType || '').toLowerCase();
  let propTypeAdj = 0;
  let propTypeLabel = 'Single Family';
  if (ptLower.includes('townhome') || ptLower.includes('town home') || ptLower.includes('townhouse')) {
    if (ptLower.includes('interior') || ptLower.includes('inner')) { propTypeAdj = -12; propTypeLabel = 'Townhome (interior)'; }
    else { propTypeAdj = -8; propTypeLabel = 'Townhome (end unit)'; }
  } else if (ptLower.includes('duplex')) { propTypeAdj = -10; propTypeLabel = 'Duplex'; }
  else if (ptLower.includes('condo')) {
    if (ptLower.includes('upper') || ptLower.includes('2nd') || ptLower.includes('3rd') || stories > 1) { propTypeAdj = -22; propTypeLabel = 'Condo (upper floor)'; }
    else { propTypeAdj = -18; propTypeLabel = 'Condo (ground floor)'; }
  }
  addMod('pest', `${propTypeLabel}: ${propTypeAdj >= 0 ? '+' : ''}$${propTypeAdj}/visit`, propTypeAdj, propTypeAdj < 0 ? 'down' : 'info');

  const pestBaseAdjustment = (fpEff) => {
    let adj = pestInterp(fpEff, pestFootprintBrackets);
    if (shrubDensity === 'LIGHT') adj -= 5;
    else if (shrubDensity === 'HEAVY') adj += 6;
    if (hasPoolCage) adj += cageAdjBySize[cageSize];
    if (landscapeComplexity === 'COMPLEX') adj += 3;
    else if (landscapeComplexity === 'SIMPLE') adj -= 5;
    if (nearWater && nearWater !== 'NONE' && nearWater !== 'NO' && nearWater !== false) adj += 3;
    if (indoor) adj += 15;
    if (attachedGarage) adj += 5;
    return adj + propTypeAdj;
  };
  const initialRoachPrice = (type, fpEff, standalone = false) => {
    const t = String(type || '').toUpperCase();
    if (t === 'REGULAR') {
      if (standalone) {
        if (fpEff < 1500) return 202.50;
        if (fpEff < 2501) return 239;
        return 289;
      }
      if (fpEff < 1500) return 119;
      if (fpEff < 2501) return 139;
      return 169;
    }
    if (t === 'GERMAN') {
      if (fpEff < 1500) return 169;
      if (fpEff < 2501) return 199;
      return 249;
    }
    return 0;
  };

  // Recurring customer
  if (isRC) addMod('one-time', 'Recurring customer: -15% one-time services', null, 'down');

  // Roach modifier — first-visit knockdown fee; recurring per-visit stays clean.
  if (svcPest && roachMod === 'GERMAN') addMod('one-time', 'German cockroach treatment: one-time fee', null, 'up');
  else if (svcPest && roachMod === 'REGULAR') addMod('one-time', 'Native cockroach treatment: one-time fee', null, 'up');

  /* ═══════════ RECURRING ═══════════ */
  let hasRec = false;

  /* ── LAWN ────────────────────────────────────────────────── */
  if (svcLawn && !isCommercial && lotSqFt > 0) {
    hasRec = true;

    const hardscape = estimateHardscape();
    const oa = Math.max(0, Math.round(lotSqFt - footprint - hardscape));

    // ── Complexity score ──
    let sc = 0;
    if (hasPool) sc += 2;
    if (hasPoolCage) sc += 2;
    if (shrubDensity === 'MODERATE') sc += 1; else if (shrubDensity === 'HEAVY') sc += 2;
    if (treeDensity === 'MODERATE') sc += 1; else if (treeDensity === 'HEAVY') sc += 2;
    if (landscapeComplexity === 'MODERATE') sc += 1; else if (landscapeComplexity === 'COMPLEX') sc += 2;
    // Bed coverage estimate from bed area ratio
    if (bedArea > 0 && lotSqFt > 0) {
      const bedRatio = bedArea / lotSqFt;
      if (bedRatio >= 0.20) sc += 3;
      else if (bedRatio >= 0.10) sc += 1;
    }

    // ── Smoothed turf factor (~5% per point) ──
    const tfTable = [0.78, 0.73, 0.68, 0.63, 0.58, 0.53, 0.48, 0.43, 0.38, 0.33];
    const tf = tfTable[Math.min(sc, 9)];
    // lp names the grass (its name and code on the row); lanePrices is the market grid that prices it (one lawn price lane).
    const lp = lawnPricesFor(grassType);
    const lanePrices = lawnPlanPricesFor(grassType);
    const lsf = turfArea.turfSf;
    const selectedFreq = resolveLawnFreq(lawnFreq);

    // 4x/Quarterly is retired for new sales (owner directive 2026-07-09) —
    // mirrors the server's LAWN_TIERS.basic hidden flag. 6x/Bi-monthly is
    // likewise retired for new sales (owner directive 2026-09-24) — mirrors
    // the server's new LAWN_TIERS.standard.hidden flag. Dropping the row
    // here (rather than keeping it and marking it dimmed) is safe for the
    // cadence-ladder lift below: the only lift leg that feeds a
    // customer-visible price is enhanced-vs-premium, which never reads the
    // standard/6x leg.
    const freqs = [
      ...(lawnStandardHidden ? [] : [{ name: '6x applications/yr', v: 6 }]),
      { name: '9x applications/yr', v: 9 },
      { name: '12x applications/yr', v: 12 },
    ];
    // Same complexity-minutes the server applies to the lawn cost floor, so the
    // preview matches the server-authoritative price (Decision #2).
    const lawnComplexityMin = lawnComplexityMinutes({ landscapeComplexity, shrubDensity });
    // Program minimum — same arithmetic as the server's priceLawnCare clamp.
    const lawnProgramMinMonthly = Number(LAWN_PRICING_V2.programMinimumMonthly);
    const lawnProgramMinAnnual = Number.isFinite(lawnProgramMinMonthly) && lawnProgramMinMonthly > 0
      ? Math.round(lawnProgramMinMonthly * 12 * 100) / 100
      : 0;
    R.lawn = [];
    const lawnCalcs = freqs.map((f) => {
      const freqIdx = LAWN_FREQS.indexOf(f.v);
      const marketPrice = lawnLookup(lanePrices, lsf, freqIdx);
      const floorPrice = calcLawnFloorPrice(lsf, grassType, f.v, { complexityMinutes: lawnComplexityMin });
      const marketAnnual = marketPrice.monthly * 12;
      // Cost-floor SELECTION disarmed by default (owner ruling 2026-07-17:
      // "forget all floors") — mirrors the server's useLawnCostFloor default
      // so the preview matches the server-recomputed save. A live DB re-arm
      // (lawn_pricing_v2.useLawnCostFloor, applied on mount via
      // applyServerLawnPricingConfig) restores the pre-ruling floor
      // selection here too. costFloorAnnual is still computed and emitted
      // below for margin visibility either way.
      const floorApplied = LAWN_PRICING_V2.useLawnCostFloor === true
        && floorPrice.costFloorAnnual > marketAnnual;
      let ann = floorApplied ? floorPrice.ann : marketAnnual;
      const programMinimumApplied = lawnProgramMinAnnual > 0 && ann < lawnProgramMinAnnual;
      if (programMinimumApplied) ann = Math.ceil(lawnProgramMinAnnual / f.v) * f.v;
      return { f, marketPrice, floorPrice, marketAnnual, floorApplied, programMinimumApplied, ann };
    });
    // Cadence-ladder lift under ARMED cost floors — server mirror (codex
    // #3274 r3 P2): floors resolve per cadence, so a re-arm could invert
    // the per-application ladder the frequency discount promises. Lift the
    // lower-frequency legs (never lowering any leg below its floor) until
    // the lawnLookup relations hold on the floored results: enhanced
    // against premium first, then standard against both. Rides both the
    // floor arm and the discount arm, so disarmed floors and a rolled-back
    // discount each keep the pre-existing behavior bit-for-bit.
    if (LAWN_PRICING_V2.useLawnCostFloor === true
      && LAWN_PRICING_V2.cadenceFreqDiscountArmed !== false
      && (lsf <= LAWN_TABLE_MAX_SQFT || LAWN_PRICING_V2.edgeParityFloorArmed === false)
      && lawnCalcs.some((c) => c.floorApplied)) {
      const byFreq = {};
      lawnCalcs.forEach((c) => { byFreq[c.f.v] = c; });
      const liftLeg = (leg, neededAnnual) => {
        if (!leg || !(neededAnnual > leg.ann)) return;
        leg.ann = Math.ceil(neededAnnual / leg.f.v) * leg.f.v;
        leg.cadenceLadderLiftApplied = true;
      };
      // pa12 <= pa9 ⇔ ann9 >= ann12 * 9/12
      if (byFreq[9] && byFreq[12]) liftLeg(byFreq[9], byFreq[12].ann * 9 / 12);
      // pa9 <= 0.96*pa6 ⇔ ann6 >= ann9/1.44 ; pa12 <= 0.92*pa6 ⇔ ann6 >= ann12/1.84
      if (byFreq[6] && byFreq[9]) liftLeg(byFreq[6], byFreq[9].ann / LAWN_ENH_MONTHLY_CAP_RATIO);
      if (byFreq[6] && byFreq[12]) liftLeg(byFreq[6], byFreq[12].ann / LAWN_PREM_MONTHLY_CAP_RATIO);
    }
    lawnCalcs.forEach(applyLawnListNetMinimum);
    lawnCalcs.forEach(({ f, marketPrice, floorPrice, marketAnnual, floorApplied, programMinimumApplied, ann, cadenceLadderLiftApplied, minimumAfterDiscountApplied, minimumAfterDiscountPerVisit }) => {
      const mo = Math.round(ann / 12 * 100) / 100;
      const pa = Math.round(ann / f.v * 100) / 100;
      const rec = f.v === selectedFreq, dim = !rec;
      R.lawn.push({
        cadenceLadderLiftApplied: cadenceLadderLiftApplied || undefined,
        minimumAfterDiscountApplied,
        minimumAfterDiscountPerVisit,
        pa,
        v: f.v,
        ann,
        mo,
        name: f.name,
        recommended: rec,
        dimmed: dim,
        programMinimumApplied,
        // Lift outranks the leg's own mechanisms in the label — a lifted
        // leg's price exceeds what floor/minimum/market set, so stamping it
        // market/floor-derived hides the raise (codex #3274 r4 P2, server
        // mirror).
        pricingBasis: cadenceLadderLiftApplied
          ? LAWN_PRICING_V2.pricingMode
          : (programMinimumApplied
            ? 'PROGRAM_MINIMUM_MONTHLY'
            : (floorApplied ? LAWN_PRICING_V2.pricingMode : marketPrice.pricingBasis)),
        pricingSource: cadenceLadderLiftApplied
          ? 'CADENCE_LADDER_LIFT'
          : (programMinimumApplied
            ? 'PROGRAM_MINIMUM'
            : (floorApplied ? 'COST_FLOOR' : marketPrice.pricingSource)),
        marketMonthly: marketPrice.monthly,
        marketAnnual,
        costFloorAnnual: floorPrice.costFloorAnnual,
        costFloorApplied: floorApplied,
        costs: floorPrice.costs,
      });
    });
    const selectedLawn = R.lawn.find(t => t.recommended) || R.lawn.find(t => t.v === 9) || R.lawn[1];
    wgServices.push({
      name: 'Lawn Care',
      service: 'lawn_care',
      mo: selectedLawn.mo,
      perTreatment: selectedLawn.pa,
      visitsPerYear: selectedLawn.v,
      discountable: true,
      discountEligible: true,
      waveGuardDiscountEligible: true,
      waveGuardTierEligible: true,
      countsTowardWaveGuardTier: true,
      discount: {
        discountable: true,
        requestedDiscountPercent: 0,
        appliedDiscountPercent: 0,
        effectiveDiscount: 0,
      },
      pricingVersion: selectedLawn.costs?.pricingVersion || LAWN_PRICING_V2.pricingVersion,
      pricingSource: selectedLawn.pricingSource,
    });
    const customQuoteFlag = lsf > LAWN_TABLE_MAX_SQFT;
    if (customQuoteFlag) {
      addLawnCustomQuoteNote();
    }
    if (grassTypeWasDefaulted && !notes.some(n => n.type === 'LAWN_UNKNOWN_GRASS')) {
      notes.push({
        type: 'LAWN_UNKNOWN_GRASS',
        text: `Grass type "${requestedGrassType}" is not a supported track — priced off the St. Augustine table pending review.`,
        priority: 'HIGH',
      });
    }
    R.lawnMeta = {
      lsf, sc, tf, oa, grassType, grassCode: lp.code, grassName: lp.name, hardscape,
      requestedGrassType: requestedGrassType || null,
      grassTypeWasDefaulted,
      // Consumed by the pages' estimateRequiresQuote deep scan — an
      // unsupported grass type or a low-confidence turf basis must not be
      // sendable from the client fallback without review (codex P1 ×2).
      ...(grassTypeWasDefaulted || lowConfidenceTurf ? { requiresCustomQuote: true } : {}),
      turfEstimated: turfArea.turfEstimated,
      turfConfidence: turfArea.turfConfidence,
      turfBasis: turfArea.turfBasis,
      customQuoteFlag,
      pricingBasis: selectedLawn.pricingBasis,
      pricingSource: selectedLawn.pricingSource,
    };
  }

  /* ── PEST — multi-frequency ──────────────────────────────── */
  if (svcPest && !isCommercial) {
    hasRec = true;
    const fpEff = footprint > 0 ? footprint : 2500; // default SWFL home fallback when sqft unknown
    const adj = pestBaseAdjustment(fpEff);
    // List-price bottom follows the LIVE configured floor — the server's
    // basePrice is Math.max(PEST.floor, PEST.base + adj) with PEST.floor
    // db-bridge-synced from pest_base.floor, so a tuned floor must move the
    // fallback's bottom cell too or preview/persisted totals drift from the
    // server recompute (codex P2 round 10 on #2827). Default 89 unchanged.
    const pp = Math.max(PEST_BASE.floorPerVisit, PEST_BASE.basePerVisit + adj);
    const roachAddOn = 0;
    R.pestTiers = [];
    pestFrequencyTiers.forEach(ft => {
      const perApp = Math.round((pp * ft.disc + roachAddOn) * 100) / 100;
      const ann = Math.round(perApp * ft.f * 100) / 100;
      const mo = Math.round(ann / 12 * 100) / 100;
      // Post-discount program floor metadata (floorPa/floorAnn/floorMo) is
      // stamped only while the pest floor is re-armed (live pest_base
      // enforce_floor_post_discount via applyServerPestPricingConfig) —
      // mirroring the server's snapshot semantics (service-pricing stamps
      // floor metadata only while PEST.enforceFloorPostDiscount is on;
      // normalizeClientPestFloorMetadata strips it from fallback saves
      // while off). Disarmed default (owner ruling 2026-07-17): no stamp.
      const pestFloorMeta = PEST_BASE.enforceFloorPostDiscount === true
        ? (() => {
            const floorPa = Math.round(PEST_BASE.floorPerVisit * ft.disc * 100) / 100;
            const floorAnn = Math.round(floorPa * ft.f * 100) / 100;
            const floorMo = Math.round(floorAnn / 12 * 100) / 100;
            return { floorPa, floorAnn, floorMo };
          })()
        : {};
      R.pestTiers.push({ pa: perApp, apps: ft.f, ann, mo, init: 99, rOG: roachAddOn, roachAddOn, label: ft.label, recommended: ft.rec, dimmed: !ft.rec, pricingVersion: 'v2', ...pestFloorMeta });
      if (ft.f === pestFreq) {
        R.pest = { pa: perApp, apps: ft.f, ann, mo, init: 99, rOG: roachAddOn, roachAddOn, label: ft.label, pricingVersion: 'v2', pestLargeHomeBrackets: inputs.pestLargeHomeBrackets === true, ...pestFloorMeta };
      }
    });
    R.pestRoachMod = roachMod;
    R.pestInitialRoachPrice = initialRoachPrice(roachMod, fpEff, false);
    wgServices.push({ name: 'Pest (' + R.pest.label + ')', service: 'pest_control', mo: R.pest.mo, perTreatment: R.pest.pa, visitsPerYear: R.pest.apps, pricingVersion: 'v2' });
  }

  /* ── TREE & SHRUB ────────────────────────────────────────── */
  if (svcTs && !isCommercial && lotSqFt > 0) {
    hasRec = true;
    let eb = bedArea;
    let inferredRawBedArea = 0;
    if (eb <= 0) {
      let bp = shrubDensity === 'HEAVY' ? 0.25 : shrubDensity === 'MODERATE' ? 0.18 : 0.10;
      // Server parity (audit 2026-07-18 P2): the pricing engine adds the
      // complexity bump for MODERATE too (property-calculator: 'complex' OR
      // 'moderate' → +complexAdd). Owner ruling 2026-08-10: bed areas are
      // NEVER clamped — the old 8,000 clamp priced a typed 14,000 as 8,000
      // (~43% low). Large areas price in full and carry the review marker.
      if (landscapeComplexity === 'COMPLEX' || landscapeComplexity === 'MODERATE') bp += 0.05;
      // Server parity (owner audit 2026-10-21, property-calculator.js
      // treeShrubBedBasisSqFt): the percentage runs on the OPEN parcel —
      // lot − building footprint − hardscape (pool/cage included) — not the
      // gross lot, which billed beds under the house, drive and cage. A
      // non-positive open area falls back to the gross lot.
      const tsOpenArea = lotSqFt - footprint - estimateHardscape();
      const tsBedBasis = tsOpenArea > 0 ? Math.round(tsOpenArea) : lotSqFt;
      eb = Math.round(tsBedBasis * bp);
      fieldVerify.push('bed area');
      inferredRawBedArea = eb;
    }
    // Server parity for the REVIEW SIGNAL (this client fallback runs when
    // the V1 estimator prices without Property Lookup, and V1 saves with no
    // replayable engineRequest — a silent large area here would be sendable
    // with an empty Pricing Review Notes panel). Mirrors service-pricing.js:
    // priced IN FULL, review at/above the threshold.
    if (eb >= 8000 || inferredRawBedArea >= 8000) {
      addManualReviewReason('bed_area_at_or_above_8000');
      addRoutingWarning(`Tree & Shrub bed area of ${Math.round(eb).toLocaleString()} sq ft is at or above the 8,000 sq ft review threshold. It was priced IN FULL — confirm the measurement.`);
    }
    // Tree count mirrors server v4.6 semantics: an explicit count (including
    // 0) is authoritative; only a MISSING count falls back to a treeDensity
    // estimate (heavy 6 / moderate 4 / light 2 / none 0 — constants.js
    // TREE_SHRUB.treeDensityCounts; owner audit 2026-10-21 lowered from
    // 10/6/3 so shade canopy is not billed as sprayed ornamentals).
    let et;
    if (_treeCount === '' || _treeCount === null || _treeCount === undefined) {
      et = treeDensity === 'HEAVY' ? 6 : treeDensity === 'MODERATE' ? 4 : treeDensity === 'LIGHT' ? 2 : 0;
      if (et > 0) fieldVerify.push('tree count');
    } else {
      et = treeCount;
    }
    // v1.5: access difficulty adds time for gate access, narrow side yards, split beds
    const accessMin = accessDifficulty === 'DIFFICULT' ? 15 : accessDifficulty === 'MODERATE' ? 8 : 0;
    const osm = Math.max(25, 20 + Math.round(eb / 500) + Math.round(et * 1.5) + accessMin);
    const lpv = LABOR * ((osm + 10) / 60);
    // Tiers mirror the server engine (constants.js TREE_SHRUB): 6-visit
    // Standard is the only program this ladder prices. The office's 4x
    // (four_x) is priced by the server; Light 4x, 9x and 12x are retired.
    // v4.6 material model is ANNUAL and protocol-derived:
    //   fixed $15 + $4/tree + $0.055/bed sqft
    // and price targets a 40% admin-INCLUSIVE margin (owner audit
    // 2026-10-21; 45% before):
    //   annual = (materials + labor + $51 admin) / (1 - 0.40)
    // The $35/mo floor is a backstop only.
    const TS_ADMIN_ANNUAL = 51;
    // Tier names are application counts (owner 2026-08-04: no Standard/
    // Enhanced/Premium naming) — mirrors server TREE_SHRUB.tiers labels.
    // Light (owner 2026-09-24) and 9x (owner 2026-12-24) left this ladder,
    // mirroring TREE_SHRUB.tiers[...].hidden server-side.
    const tst = [
      { n: '6x applications/yr', v: 6, f: 35, mf: 1 },
    ];
    R.ts = [];
    R.tsMeta = { eb, et, bedAreaIsEstimated };
    tst.forEach((t) => {
      const mc = Math.max(t.v * 10, (15 + 4 * et + 0.055 * eb) * t.mf);
      const lc = lpv * t.v;
      // Mirror server rounding exactly: round monthly first, annual = mo*12.
      const baseAnn = (mc + lc + TS_ADMIN_ANNUAL) / 0.60;
      const mo = Math.max(t.f, Math.round(baseAnn / 12 * 100) / 100);
      const ann = Math.round(mo * 12 * 100) / 100;
      const pa = Math.round(ann / t.v * 100) / 100;
      // Standard (6x) is the mandated default recommendation.
      const rec = t.v === 6, dim = t.v !== 6;
      R.ts.push({ pa, v: t.v, ann, mo, name: t.n, recommended: rec, dimmed: dim });
    });
    const tsStandard = R.ts.find(t => t.recommended) || R.ts.find(t => t.v === 6) || R.ts[0];
    wgServices.push({ name: 'Tree & Shrub', service: 'tree_shrub', mo: tsStandard.mo, perTreatment: tsStandard.pa, visitsPerYear: tsStandard.v });
  }

  /* ── PALM INJECTION ──────────────────────────────────────── */
  if (svcInjection && !isCommercial) {
    hasRec = true;
    const integerPalmCount = (value) => {
      const n = Number(value);
      return Number.isInteger(n) && n > 0 ? n : 0;
    };
    // Service-level count is the number of palms treated for this line. Property
    // palm count is only a prefill/default; never fall back to one palm or a
    // 30% satellite estimate because that hides missing measurement data.
    const ip = integerPalmCount(_palmTreatmentCount) || integerPalmCount(_injectablePalms) || integerPalmCount(_palmCount);
    if (!ip) {
      fieldVerify.push('injectable palm count');
      return { error: 'Palm count is required for palm injection pricing.' };
    } else {
      const palmEstimated = !integerPalmCount(_palmTreatmentCount) && !integerPalmCount(_injectablePalms);
      if (palmEstimated) fieldVerify.push('injectable palm count');
      // Client fallback mirrors the server adapter's insecticide/medium protocol (1x/yr per IMA-jet label; combo retired).
      const palmPerApp = 55;
      const appsPerYear = 1;
      const perVisit = Math.max(ip * palmPerApp, PALM_MIN_PER_VISIT);
      const inja = perVisit * appsPerYear, injMo = Math.round(inja / 12 * 100) / 100;
      R.injection = {
        palms: ip,
        ann: inja,
        mo: injMo,
        estimated: palmEstimated,
        pricePerPalm: palmPerApp,
        appsPerYear,
        palmSize: 'medium',
        perVisit,
        detail: `Preventive Palm Insecticide · medium palms · $${palmPerApp}/palm · ${appsPerYear}/yr${perVisit > ip * palmPerApp ? ` · $${perVisit} visit minimum applied` : ''}`,
      };
    }
    // Palm injection is excluded from WaveGuard percent discounts and does not
    // count toward tier qualification — billed separately like rodent bait.
  }

  /* ── MOSQUITO ────────────────────────────────────────────── */
  if (svcMosquito && !isCommercial && lotSqFt > 0) {
    hasRec = true;
    const treatableSqFt = Math.max(0, Math.round(lotSqFt - footprint - estimateHardscape()));
    const touchingWater = clientMosquitoYardTouchingWater({
      nearWater,
      nearWaterManualOverride,
      hasDock,
      waterDistance,
      waterProximity,
    });
    const baseMq = priceClientMosquitoAtArea({
      lot: lotSqFt,
      treatable: treatableSqFt,
      treeDensity,
      landscapeComplexity,
      hasPool: Boolean(hasPool || hasPoolCage),
      touchingWater,
    });
    const pr = baseMq.pr;
    const prDisplay = Math.round(pr * 100) / 100;
    const ri = (pr >= 1.30 || treeDensity === 'HEAVY') ? 1 : 0;

    let seasonalPv = baseMq.seasonalPv;
    let monthlyPv = baseMq.monthlyPv;
    const lotSqFtUsed = Math.max(lotSqFt, treatableSqFt);
    const lotAbove2Acres = lotSqFtUsed > 87120;
    const lotAtRecordCap = lotAbove2Acres && (Number(lotSqFt) === 200000 || lotSqFtUsed === 200000);
    if (lotAtRecordCap) {
      addManualReviewReason('mosquito_lot_above_2_acres');
      addRoutingWarning('Lot is 4.59 acres or more (property records stop there): enter the real lot size to price mosquito, or set the price by hand');
    } else if (lotAbove2Acres) {
      const cappedLot = 87120;
      const cappedTreatable = Math.max(0, Math.round(cappedLot - footprint - estimateHardscape(cappedLot)));
      const at2 = priceClientMosquitoAtArea({
        lot: cappedLot,
        treatable: cappedTreatable,
        treeDensity,
        landscapeComplexity,
        hasPool: Boolean(hasPool || hasPoolCage),
        touchingWater,
      });
      const addedAcres = (lotSqFtUsed - 87120) / 43560;
      const seasonalAbove = at2.seasonalPv + 85 * addedAcres;
      seasonalPv = Math.round(seasonalAbove);
      monthlyPv = at2.seasonalPv > 0
        ? Math.round(seasonalAbove * (at2.monthlyPv / at2.seasonalPv))
        : Math.round(seasonalAbove);
    }

    const mt = [
      { n: 'Seasonal Mosquito Program (9 visits)', pv: seasonalPv, v: 9, tier: 'seasonal9' },
      { n: 'Monthly Mosquito Program (12 visits)', pv: monthlyPv, v: 12, tier: 'monthly12' },
    ];
    R.mq = [];
    R.mqMeta = { pr: prDisplay, sz: baseMq.sz, ri, treatableSqFt, grossLotCategory: baseMq.grossLotCategory };
    mt.forEach((t, i) => {
      const ann = t.pv * t.v;
      const mo = Math.round(ann / 12 * 100) / 100;
      const rec = i === ri, dim = i !== ri;
      R.mq.push({ pv: t.pv, v: t.v, ann, mo, n: t.n, recommended: rec, dimmed: dim });
    });
    wgServices.push({ name: 'Mosquito (' + R.mq[ri].n + ')', service: 'mosquito', mo: R.mq[ri].mo, perTreatment: R.mq[ri].pv, visitsPerYear: R.mq[ri].v });
  }

  /* ── TERMITE BAIT ────────────────────────────────────────── */
  if (svcTermiteBait && !isCommercial) {
    const fpEff = termiteFootprintSqFt || footprint;
    const layout = termiteBaitComplexity || (landscapeComplexity === 'MODERATE' ? 'moderate' : landscapeComplexity === 'COMPLEX' ? 'complex' : 'standard');
    const pm = (layout === 'moderate' || layout === 'complex') ? 1.35 : 1.25;
    const perim = termitePerimeterLF || (fpEff > 0 ? Math.round(4 * Math.sqrt(fpEff) * pm) : 0);
    if (perim > 0) {
      hasRec = true;
      const builtTermite = buildTermiteBaitClientQuote({
        perim,
        fpEff,
        termiteFootprintSqFt,
        termitePerimeterLF,
        termiteBaitSystem,
        termiteBondTerm,
        termiteOwnership,
        termitePlan, hasPestPlan: Boolean(svcPest),
      });
      R.tmBait = builtTermite.tmBait;
      if (builtTermite.tmBond) R.tmBond = builtTermite.tmBond;
      wgServices.push(...builtTermite.services);
    } else {
      R.tmBait = {
        quoteRequired: true,
        requiresMeasurement: true,
        manualReviewReasons: ['missing_termite_footprint'],
      };
    }
  }

  /* ── RODENT BAIT ─────────────────────────────────────────── */
  if (svcRodentBait && !isCommercial) {
    hasRec = true;
    // Footprint-bracket quarterly pricing (owner directive 2026-08-29,
    // mirrors server rodentBaitBracketFor): station allowance + per-visit
    // price by home size; above 6,750 sf the ladder extends +1 station /
    // +$10 per 1,000 sf. Billed per quarterly application — the monthly
    // figure is display-only (annual / 12).
    // Live ladder (pricing_config.rodent_bait_brackets via
    // applyServerRodentBaitBracketsPricingConfig), never a second literal
    // dollar authority (codex #3591 r10 P1).
    const rbBracket = rodentBaitBracketForFootprint(footprint);
    const rbAnnual = Math.round(rbBracket.perVisit * 4 * 100) / 100;
    R.rodBaitMo = Math.round(rbAnnual / 12 * 100) / 100;
    R.rodBaitSize = rbBracket.stations <= 5 ? 'Small' : rbBracket.stations <= 7 ? 'Medium' : 'Large';
    R.rodBait = {
      stations: rbBracket.stations,
      perVisit: rbBracket.perVisit,
      visitsPerYear: 4,
      annual: rbAnnual,
      detail: `Up to ${rbBracket.stations} stations · $${rbBracket.perVisit} per application (quarterly)`,
    };
  }

  /* ═══════════ ONE-TIME ═══════════ */
  let hasOT = false, otItems = [];

  /* ── One-Time Pest ───────────────────────────────────────── */
  if (svcOnetimePest && !isCommercial) {
    hasOT = true;
    const fpEff = footprint > 0 ? footprint : 2500;
    // Mirror the server engine (server/services/pricing-engine/one-time-pest-price.js, new quotes, owner 2026-11-26): one-time =
    // max(quarterly base x 1.8, (quarterly base + $99) x 1.10), never below the floor ($199). The quarterly base already encodes
    // every property metric (home age is none of them), so one-time scales proportionally. Anchor on the QUARTERLY base
    // (frequency-independent), never R.pest.pa (discounted per-app). The trailing clamp keeps the loyalty perk from dropping
    // one-time to/below a recurring customer's visit-1 cost (quarterly + $99 setup) — strictly above (+1, whole-dollar
    // prices), matching the server engine.
    const quarterlyBase = Math.max(PEST_BASE.floorPerVisit, PEST_BASE.basePerVisit + pestBaseAdjustment(fpEff));
    const fp = clientOneTimePestWithClamp(otP(oneTimePestNewRuleList(quarterlyBase)), quarterlyBase, inputs, isRC);
    otItems.push({
      service: 'one_time_pest',
      name: 'One-Time Pest Control',
      displayName: 'One-Time Pest Control',
      label: 'One-Time Pest Control',
      price: fp,
      pestLargeHomeBrackets: inputs.pestLargeHomeBrackets === true,
      oneTimePestMemberPerkUnclamped: inputs.oneTimePestMemberPerkUnclamped === true,
      detail: indoor ? 'Interior + exterior' : 'Exterior (+ interior add-on)',
    });
  }

  /* ── One-Time Lawn ───────────────────────────────────────── */
  if (svcOnetimeLawn && !isCommercial && lotSqFt > 0) {
    hasOT = true;
    // One lawn price lane (owner 2026-11-26): the anchor reads the St. Augustine grid for every grass.
    const lp = lawnPricesFor(LAWN_ONE_LANE.priceTrack);
    // One-time anchors on the STANDARD (6x) column — the one the cadence
    // frequency discount never moves (codex #3274 r4 P1, server mirror): a
    // standalone treatment makes no frequency commitment, so deriving from
    // the selected cadence handed one-time quotes part of the recurring
    // -4%/-8% discount.
    const baselinePrice = lawnLookup(lp, turfArea.turfSf, 0);
    const baselineMonthly = baselinePrice.monthly;
    if (baselinePrice.pricingBasis === 'EXTRAPOLATED_ABOVE_TABLE_MAX') addLawnCustomQuoteNote();
    let baselinePerApp = Math.round((baselineMonthly * 12) / 6 * 100) / 100;
    // Flat-stretch rise (owner 2026-11-26): only on the plain market table, never below the table price.
    const plateauMonthly = baselinePrice.pricingSource === 'MARKET_TABLE' ? lawnPlateauMonthly(lp, turfArea.turfSf) : null;
    if (plateauMonthly !== null && plateauMonthly > baselineMonthly) baselinePerApp = (plateauMonthly * 12) / 6;
    // Server ONE_TIME.lawn.newRule (owner 2026-11-26, code constants there too): 1.80 x the anchor, at one price for
    // fertilizer and weed work and +20% for insect or fungus work.
    let bl = Math.max(115, Math.round(baselinePerApp * 1.80));
    let tm = 1.0, tl = 'Fertilization';
    if (otLawnType === 'WEED') { tl = 'Weed Control'; }
    else if (otLawnType === 'PEST') { tm = 1.20; tl = 'Lawn Pest'; }
    else if (otLawnType === 'FUNGICIDE') { tm = 1.20; tl = 'Fungicide'; }
    const fp = Math.max(115, otP(Math.max(115, Math.round(bl * tm))));
    if (grassTypeWasDefaulted && !notes.some(n => n.type === 'LAWN_UNKNOWN_GRASS')) {
      notes.push({
        type: 'LAWN_UNKNOWN_GRASS',
        text: `Grass type "${requestedGrassType}" is not a supported track — priced off the St. Augustine table pending review.`,
        priority: 'HIGH',
      });
    }
    otItems.push({
      name: 'OT Lawn (' + tl + ')', price: fp, detail: 'Single visit', lawnType: tl,
      // Same send-gate marker as the recurring lawnMeta — a one-time-only
      // quote on an unsupported grass type or low-confidence turf must not
      // be sendable unreviewed.
      ...(grassTypeWasDefaulted || lowConfidenceTurf
        ? { requiresCustomQuote: true, ...(grassTypeWasDefaulted ? { requestedGrassType } : {}) }
        : {}),
    });
  }

  /* ── One-Time Mosquito ───────────────────────────────────── */
  if (svcOnetimeMosquito && !isCommercial && lotSqFt > 0) {
    hasOT = true;
    const treatableSqFt = Math.max(0, Math.round(lotSqFt - footprint - estimateHardscape()));
    const p = oneTimeMosquitoLadderPrice(treatableSqFt);
    const addOns = mosquitoStationCount * 75 + mosquitoDunkCount * 15;
    // $199 list minimum after the recurring-customer perk (server ONE_TIME.mosquito.floor).
    const fp = Math.max(ONE_TIME_MOSQUITO_FLOOR, Math.round((p + addOns) * rD));
    const detailParts = [];
    if (mosquitoStationCount > 0) detailParts.push(`${mosquitoStationCount} stations`);
    if (mosquitoDunkCount > 0) detailParts.push(`${mosquitoDunkCount} Bti dunks`);
    otItems.push({ name: 'OT Mosquito', price: fp, detail: detailParts.join(' + ') || 'Rain re-spray guarantee' });
  }

  /* ── Plugging ────────────────────────────────────────────── */
  if (svcPlugging && !isCommercial && plugArea > 0) {
    hasOT = true;
    const cpp = 109.76 / 64, ir = 150; // mirrors SPECIALTY.plugging (Home Depot SodPods Floratam 64)
    let ppsf, sl;
    if (plugSpacing == 6) { ppsf = 4; sl = '6" Premium'; }
    else if (plugSpacing == 9) { ppsf = 1.78; sl = '9" Standard'; }
    else { ppsf = 1; sl = '12" Economy'; }
    const tp = Math.ceil(plugArea * ppsf), tr = Math.ceil(tp / 64);
    const fp = otP(Math.max(250, Math.round((tp * cpp + (tp / ir) * LABOR) / (1 - 0.45))));
    const ps = Math.round(fp / plugArea * 100) / 100;
    otItems.push({ name: 'Lawn Plugging Service', price: fp, detail: plugArea.toLocaleString() + ' sf | ' + tp.toLocaleString() + ' plugs | $' + ps + '/sf', spacing: sl, plugArea, plugSpacing, warn6: plugSpacing == 6 });
  }

  /* ── Top Dressing ────────────────────────────────────────── */
  const hasTurfEstimate = turfArea.turfSf !== undefined && turfArea.turfSf !== null && turfArea.turfSf !== '';
  const lawnEst = hasTurfEstimate
    ? turfArea.turfSf
    : (R.lawn ? Math.round(lotSqFt * 0.55 * (R.lawn[2] ? 0.65 : 0.55)) : Math.round(lotSqFt * 0.35));
  // An explicit top-dress area (e.g. just the front or back yard) is the exact
  // area to price — used as-is, bypassing the auto lawn estimate and the 0.65
  // non-recurring reduction. Blank falls back to the derived lawn area.
  const topDressingLawnEst = topDressArea > 0
    ? topDressArea
    : (svcLawn ? lawnEst : Math.round(lawnEst * 0.65));
  if (svcTopdress && !isCommercial && topDressingLawnEst > 0) {
    hasOT = true;
    const lk = topDressingLawnEst / 1000;
    // Server pricing is authoritative; keep these constants synced with
    // server/services/pricing-engine/constants.js. Divisor 0.35 means cost is
    // 35% of price, a 65% target gross margin.
    const e8 = otP(Math.max(250, Math.round((lk * 1.04 * 4.09 + lk * 2.62 + LABOR * (topDressingLawnEst / 130 + 30) / 60) / 0.40)));
    const e4 = otP(Math.max(450, Math.round((lk * 2.08 * 4.09 + lk * 5.24 + LABOR * (topDressingLawnEst / 130 * 1.5 + 45) / 60) / 0.35)));
    // Quote-only (owner 2026-10-29): the formula is a floor that loses money
    // on larger lawns, so the office prices every top dressing job by hand.
    // Mirrors the server line (estimate-engine.js): no sendable price, the
    // existing custom-quote markers, and the formula kept only as
    // baseEstimatePrice (the dethatching convention) for the parity tests.
    // A low-confidence turf basis (a blank area derived from a guessed turf
    // estimate; an explicit topDressArea is exact) keeps its own reason first.
    const topDressTurfReview = lowConfidenceTurf && !(topDressArea > 0);
    const topDressReasons = [
      ...(topDressTurfReview ? ['low_confidence_turf_requires_field_verification'] : []),
      'top_dressing_quote_only',
    ];
    topDressReasons.forEach(addManualReviewReason);
    otItems.push({
      name: 'Lawn Top Dressing Service', price: null, detail: 'St. Augustine standard', depth: '1/8"',
      baseEstimatePrice: e8,
      quoteRequired: true,
      requiresManualReview: true,
      requiresCustomQuote: true,
      customQuoteReason: topDressReasons[0],
      manualReviewReasons: topDressReasons,
    });
    R.tdTiers = [
      { name: '1/8" Depth', price: null, baseEstimatePrice: e8, quoteRequired: true, detail: 'St. Augustine standard' },
      { name: '1/4" Depth', price: null, baseEstimatePrice: e4, quoteRequired: true, detail: 'Bermuda / leveling — 2x material' },
    ];
  }

  /* ── Dethatching ─────────────────────────────────────────── */
  if (svcDethatch && !isCommercial && lawnEst > 0) {
    hasOT = true;
    const dth = priceDethatchingClient(lawnEst, {
      cleanupLevel: dethatchingCleanupLevel || 'none',
      debrisRemovalIncluded: dethatchingDebrisRemovalIncluded,
      access: dethatchingAccess || dethatchingAccessDifficulty || 'easy',
      grassType: _grassType || grassType,
      track: grassType,
      managerApproved: dethatchingManagerApproved,
      managerApprovalReason: dethatchingManagerApprovalReason,
      thatchProbe1Inches,
      thatchProbe2Inches,
      thatchProbe3Inches,
      thatchDepthInches,
      thatchMeasurementSource,
      manuallyEnteredLawnSqFt: _measuredTurfSf || null,
    });
    const sp = dth.quoteRequired ? null : otP(dth.price);
    R.dth = sp;
    R.dthMeta = { ...dth, price: sp, baseEstimatePrice: dth.estimatedPrice ?? dth.price };
    (dth.manualReviewReasons || []).forEach(addManualReviewReason);
    (dth.warnings || []).forEach(addRoutingWarning);
    otItems.push({
      ...dth,
      name: 'Lawn Dethatching Service',
      price: sp,
      baseEstimatePrice: dth.estimatedPrice ?? dth.price,
      detail: dth.detail || 'One-time service',
      // A dethatching area derived from a guessed turf estimate carries the
      // send-gate marker like the other turf-priced lines (a manual sqft
      // entry grades the turf HIGH, so lowConfidenceTurf is already false).
      ...(lowConfidenceTurf ? { requiresCustomQuote: true } : {}),
    });
  }

  /* ── Trenching ───────────────────────────────────────────── */
  if (svcTrenching && !isCommercial) {
    const layout = (landscapeComplexity === 'MODERATE' || landscapeComplexity === 'COMPLEX') ? 1.35 : 1.25;
    const estimatedPerim = footprint > 0 ? Math.round(4 * Math.sqrt(footprint) * layout) : 0;
    const perim = trenchingPerimeterLF || (trenchingEstimateFromFootprint ? estimatedPerim : 0);
    if (perim > 0) {
      hasOT = true;
      let cl;
      let dl;
      let cp;
      if (hasTrenchingConcreteLF) {
        cl = Math.min(Math.round(trenchingConcreteLF), Math.round(perim));
        dl = hasTrenchingDirtLF && Math.abs((trenchingDirtLF + trenchingConcreteLF) - perim) <= Math.max(5, perim * 0.02)
          ? Math.round(trenchingDirtLF)
          : Math.max(0, Math.round(perim - cl));
        cp = cl / perim;
      } else {
        cp = hasTrenchingConcretePct ? trenchingConcretePct : 0.25;
        if (!hasTrenchingConcretePct) {
          if (hasPoolCage) cp = 0.35;
          else if (hasPool) cp = 0.30;
        }
        cp = Math.min(0.60, cp);
        cl = Math.round(perim * cp);
        dl = Math.round(perim - cl);
      }
      const productKey = normalizeTrenchingProductKey(trenchingProductKey);
      const product = TRENCHING_TERMITICIDE_PRODUCTS[productKey];
      const applicationRate = normalizeTrenchingRate(trenchingApplicationRate);
      const depth = toPositiveNumber(trenchingDepthFt) || 1; // mirrors SPECIALTY.trenching.defaultTrenchDepthFt
      const concretePad = 0.20;
      const labeledDirtGallons = dl * 0.4 * depth;
      const labeledConcreteGallons = cl * 0.4 * depth * (1 + concretePad);
      // Mirrors server priceTrenching: a label that allows a stronger dilution only at a reduced volume (the bifenthrin
      // bottles) charts one adjustment, its 0.12% dilution (labelHalfVolumeOzPerGal) at half the volume; any other dilution
      // keeps the full volume. The included chemistry stays the labeled volume.
      const labelHalfVolume = applicationRate === 'high' && product.labelHalfVolumeOzPerGal > 0
        && Math.abs(product.highOzPerGal - product.labelHalfVolumeOzPerGal) < 1e-9;
      const volumeFactor = labelHalfVolume ? 0.5 : 1;
      const dirtFinishedGallons = labeledDirtGallons * volumeFactor;
      const concreteFinishedGallons = labeledConcreteGallons * volumeFactor;
      const finishedGallons = dirtFinishedGallons + concreteFinishedGallons;
      const productOzPerFinishedGallon = applicationRate === 'high' ? product.highOzPerGal : product.standardOzPerGal;
      const productOz = finishedGallons * productOzPerFinishedGallon;
      const allocatedChemicalCost = productOz * (product.containerCost / product.containerOz);
      const included = TRENCHING_TERMITICIDE_PRODUCTS.taurus_sc;
      const includedChemicalCost = (labeledDirtGallons + labeledConcreteGallons) * included.standardOzPerGal * (included.containerCost / included.containerOz);
      const chemicalPremiumCost = Math.max(0, allocatedChemicalCost - includedChemicalCost);
      const productSurcharge = Math.round(chemicalPremiumCost * 1.45);
      // Depth + high-rate install premiums (mirror of server SPECIALTY.trenching:
      // baseline 0.5 ft, +15%/half-foot, high rate +12%). 0.5 ft + standard = ×1.0.
      const baseInstallBeforePremium = Math.max(600, dl * 10 + cl * 14);
      const depthPriceMult = 1 + Math.max(0, (depth - 0.5) / 0.5) * 0.15;
      const highRateMult = applicationRate === 'high' ? 1.12 : 1;
      const baseInstallPrice = Math.round(baseInstallBeforePremium * depthPriceMult * highRateMult);
      const warrantyTier = normalizeTrenchingWarranty(trenchingWarrantyTier, product);
      const warrantyPct = warrantyTier === 'five_year_repair_retreat' ? 0.25 : warrantyTier === 'three_year_repair_retreat' ? 0.15 : 0;
      const warrantyAdder = Math.round((baseInstallPrice + productSurcharge) * warrantyPct);
      const warrantyBlocked = product.chemistryType === 'repellent_pyrethroid' && warrantyTier === 'five_year_repair_retreat';
      const fp = warrantyBlocked ? null : otP(baseInstallPrice + productSurcharge + warrantyAdder);
      const labelConfirmed = trenchingLabelConfirmed === true || trenchingLabelConfirmed === 'true';
      const { offer: trenchRenewalOffer, ren: trenchRen } = trenchingClientRenewal(warrantyBlocked, inputs.termiteTreatmentRenewal249);
      if (warrantyBlocked) {
        R.trenchQuoteRequired = {
          quoteRequired: true,
          manualReviewReasons: ['five_year_warranty_not_allowed_for_repellent_default'],
          productKey,
          productLabel: product.label,
        };
      } else {
        R.trench = { price: fp, ren: trenchRen, annualRenewalOffer: trenchRenewalOffer, dl, cl, perim, cp, productKey, productLabel: product.label };
      }
      otItems.push({
        name: 'Trenching',
        price: fp,
        renewal: trenchRen,
        annualRenewalOffer: trenchRenewalOffer,
        detail: dl + ' LF dirt + ' + cl + ' LF concrete | ' + product.shortLabel,
        productKey,
        productLabel: product.label,
        activeIngredient: product.activeIngredient,
        chemistryType: product.chemistryType,
        positioning: product.positioning,
        applicationRate,
        trenchDepthFt: depth,
        dirtFinishedGallons: Math.round(dirtFinishedGallons * 100) / 100,
        concreteFinishedGallons: Math.round(concreteFinishedGallons * 100) / 100,
        finishedGallons: Math.round(finishedGallons * 100) / 100,
        productOz: Math.round(productOz * 100) / 100,
        allocatedChemicalCost: Math.round(allocatedChemicalCost * 100) / 100,
        includedChemicalCost: Math.round(includedChemicalCost * 100) / 100,
        productSurcharge,
        baseInstallBeforePremium,
        trenchDepthPriceMultiplier: Math.round(depthPriceMult * 100) / 100,
        highRatePriceMultiplier: Math.round(highRateMult * 100) / 100,
        baseInstallPrice,
        warrantyTier,
        warrantyAdder,
        labelConfirmed,
        warningText: product.warning,
        requiresManualReview: !labelConfirmed || applicationRate === 'high' ||
          (product.chemistryType === 'repellent_pyrethroid' && warrantyTier === 'three_year_repair_retreat'),
        quoteRequired: warrantyBlocked,
      });
    } else {
      R.trenchQuoteRequired = { quoteRequired: true, requiresMeasurement: true, manualReviewReasons: ['missing_termite_perimeter_lf'] };
      otItems.push({ name: 'Trenching', price: null, detail: 'Perimeter LF required', quoteRequired: true });
    }
  }

  /* ── Bora-Care ───────────────────────────────────────────── */
  if (svcBoracare && !isCommercial) {
    const bcItem = buildBoraCareClientItem({
      bcSqft,
      bcRawWoodSqft,
      bcRawWoodSqFtAlias,
      bcSurfaceLF,
      bcWallLF,
      bcSurfaceHeight,
      bcWallHeight,
      boraCareAtticV2Flag: typeof boraCareAtticV2Flag === 'boolean' ? boraCareAtticV2Flag : BORACARE_PRICING.atticV2Available === true,
      boracareTreatmentType,
      boracareAtticHeight,
      boracareAtticDifficulty,
      LABOR,
      otP,
      atticIsEstimated,
      termiteTreatmentRenewal249: inputs.termiteTreatmentRenewal249,
    });
    if (!bcItem.quoteRequired) hasOT = true;
    otItems.push(bcItem);
  }

  /* ── Pre-Slab Termiticide ────────────────────────────────── */
  const psItem = svcPreslab ? buildPreSlabOneTimeItem(inputs, psSqft, isCommercial, { LABOR, DRIVE }) : null;
  if (psItem) {
    if (!psItem.quoteRequired) hasOT = true;
    otItems.push(psItem);
  }

  /* ── Foam Drill ──────────────────────────────────────────── */
  if (svcFoam && !isCommercial) {
    hasOT = true;
    const FM_CAN = 39.08, FM_BITS = 8;
    const { pointCount: fmPts, tier: t } = resolveFoamDrillTier(_foamPoints);
    const cost = t.c * FM_CAN + t.l * LABOR + FM_BITS;
    // GATE_FOAM_SPOT_FLOOR_225 (DARK): optional $225 floor for one-time Spot Termite Foam only.
    const foamFloor = foamOneTimeFloor(inputs.foamSpotFloor225);
    const fp = otP(Math.max(foamFloor, Math.round(cost / 0.45)));
    otItems.push({ name: 'Termite Foam Service', price: fp, detail: t.c + ' cans | ~$' + Math.round(fp / fmPts) + '/point', tierName: t.n });
  }

  /* ── Recurring Foam Treatment (standalone, no WaveGuard) ──── */
  // Auto-priced for commercial too (owner directive) — bypasses the commercial
  // manual-quote path that gates other services, matching the server engine.
  if (svcFoamRecurring) {
    hasRec = true;
    const FM_CAN = 39.08, FM_BITS = 8;
    const FOAM_REC_MULT = { quarterly: 0.90, bimonthly: 0.85, monthly: 0.80 };
    const FOAM_REC_VISITS = { quarterly: 4, bimonthly: 6, monthly: 12 };
    const FOAM_REC_LABEL = { quarterly: 'Quarterly', bimonthly: 'Bimonthly', monthly: 'Monthly' };
    const cad = FOAM_REC_MULT[foamRecurringFreq] ? foamRecurringFreq : 'quarterly';
    const { pointCount: frPts, tier: t } = resolveFoamDrillTier(_foamRecurringPoints || _foamPoints);
    const cost = t.c * FM_CAN + t.l * LABOR + FM_BITS;
    const oneTimePerVisit = Math.round(cost / 0.45); // no floor
    const perVisit = Math.round(oneTimePerVisit * FOAM_REC_MULT[cad]);
    const visits = FOAM_REC_VISITS[cad];
    const ann = perVisit * visits;
    const mo = Math.round(ann / 12 * 100) / 100;
    const off = Math.round((1 - FOAM_REC_MULT[cad]) * 100);
    const foamDurationMin = Math.round(t.l * 60);
    R.foamRec = { perVisit, ann, mo, visits, cadence: cad, points: frPts, tierName: t.n, oneTimePerVisit, off, estimatedDurationMinutes: foamDurationMin };
    wgServices.push({
      name: 'Recurring Termite Foam Service (' + FOAM_REC_LABEL[cad] + ')',
      service: 'foam_recurring',
      mo,
      // Exact engine annual (perVisit × visits, integer) so the server frequency/
      // prepay helpers lock the sold total (e.g. 1108) instead of recomputing the
      // rounded mo × 12 (92.33 × 12 = 1107.96).
      annual: ann,
      ann,
      perTreatment: perVisit,
      visitsPerYear: visits,
      // Mirror the server mapper's recurring.services foam row so downstream
      // (foamFrequenciesFromV1Services cadence/duration, prepay non-discountable
      // floor) works off a client-saved legacy estimate too.
      cadence: cad,
      frequencyKey: cad,
      estimatedDurationMinutes: foamDurationMin,
      discountable: false,
      discountEligible: false,
      countsTowardWaveGuardTier: false,
      detail: t.c + ' cans | ' + visits + ' visits/yr | ' + off + '% off one-time',
    });
  }

  /* ── Rodent Trapping ─────────────────────────────────────── */
  if (svcRodentTrap && !isCommercial) {
    hasOT = true;
    // Mirror of the server's standard-only trapping plan (owner
    // 2026-08-26): a FIXED $350 (not DB-configurable — one dollar authority
    // shared with the engine constant and the catalog row), covering the
    // setup visit + 1 trap check (owner ruling 2026-09-26), no
    // footprint/lot adjustments.
    const fp = otP(350);
    otItems.push({ name: 'Trapping', price: fp, detail: 'Setup visit + 1 trap check for the same active trapping job; additional checks billed separately' });
  }

  /* ── Cockroach Treatment (from pest roach modifier) ──────── */
  if (R.pest && (roachMod === 'GERMAN' || roachMod === 'REGULAR')) {
    hasOT = true;
    const fpEff = footprint > 0 ? footprint : 2500;
    const fp = initialRoachPrice(roachMod, fpEff, false);
    otItems.push({
      service: 'pest_initial_roach',
      // Static mirror of the server default (pest_base.initial_roach.display).
      // Saved estimates always use the server engine's config-driven label —
      // this local preview does not read pricing_config.
      name: roachMod === 'GERMAN' ? 'German Cockroach Treatment' : 'Cockroach Treatment Service',
      price: fp,
      detail: roachMod === 'GERMAN' ? 'First-visit gel bait + IGR' : 'First-visit knockdown',
      requestedRoachType: roachMod,
      roachType: roachMod === 'GERMAN' ? 'german' : 'regular',
      standalone: false,
      autoFiredFromRecurringPest: true,
      source: 'recurring_pest_roach_activity',
      noRecurringDiscount: true,
    });
  }

  /* ═══════════ SPECIALTY ═══════════ */
  let specItems = [...commercialManualSpecItems];

  /* ── Flea ────────────────────────────────────────────────── */
  if (svcFlea && !isCommercial) {
    // Interior package sized on the home's TOTAL living area (owner ruling 2026-11-26 "whole home"), not the
    // ground-floor footprint: a two-story 3,000 sq ft home prices like a one-story 3,000 sq ft home.
    const fleaSizeSqFt = homeSqFt > 0 ? homeSqFt : 0;
    let fi = 225, ff = 125;
    fi += interpolate(fleaSizeSqFt, [
      { at: 800, adj: -25 }, { at: 1200, adj: -15 }, { at: 1500, adj: -5 },
      { at: 2000, adj: 0 }, { at: 2500, adj: 15 }, { at: 3000, adj: 25 },
      { at: 4000, adj: 40 },
    ]);
    ff += interpolate(fleaSizeSqFt, [
      { at: 800, adj: -15 }, { at: 1200, adj: -10 }, { at: 1500, adj: -3 },
      { at: 2000, adj: 0 }, { at: 2500, adj: 8 }, { at: 3000, adj: 15 },
      { at: 4000, adj: 25 },
    ]);
    fi += interpolate(lotSqFt, [
      { at: 3000, adj: -15 }, { at: 5000, adj: -5 }, { at: 7500, adj: 0 },
      { at: 10000, adj: 10 }, { at: 15000, adj: 20 }, { at: 25000, adj: 35 },
    ]);
    ff += interpolate(lotSqFt, [
      { at: 3000, adj: -8 }, { at: 5000, adj: -3 }, { at: 7500, adj: 0 },
      { at: 10000, adj: 5 }, { at: 15000, adj: 12 }, { at: 25000, adj: 20 },
    ]);
    if (treeDensity === 'HEAVY') { fi += 20; ff += 10; }
    else if (treeDensity === 'MODERATE') { fi += 10; ff += 5; }
    if (landscapeComplexity === 'COMPLEX') { fi += 15; ff += 10; }
    else if (landscapeComplexity === 'MODERATE') { fi += 5; ff += 5; }
    fi = Math.max(185, fi);
    ff = Math.max(95, ff);
    specItems.push({ name: 'Flea (2-visit)', price: otP(fi + ff), det: '$' + fi + ' + $' + ff, fleaSizeBasis: 'total_living_area' });
  }

  /* ── Wasp ────────────────────────────────────────────────── */
  if (svcWasp && !isCommercial) {
    let wp = 150;
    wp += interpolate(treeNum, [{ at: 0, adj: 0 }, { at: 1, adj: 10 }, { at: 2, adj: 25 }]);
    if (landscapeComplexity === 'COMPLEX') wp += 15;
    else if (landscapeComplexity === 'MODERATE') wp += 5;
    wp += interpolate(lotSqFt, [
      { at: 5000, adj: 0 }, { at: 10000, adj: 5 },
      { at: 15000, adj: 15 }, { at: 25000, adj: 25 },
    ]);
    wp = Math.max(150, wp);
    if (R.pest) {
      specItems.push({ name: 'Wasp/Bee', price: 0, det: 'Included on ' + R.pest.label + ' program', onProg: true });
    } else {
      specItems.push({ name: 'Wasp/Bee', price: otP(wp), det: 'Standalone removal' });
    }
  }

  /* ── Roach (standalone specialty) ────────────────────────── */
  if (svcRoach && !isCommercial) {
    const rt = roachType;
    if (rt === 'REGULAR') {
      if (R.pestRoachMod !== 'REGULAR') {
        const fpEff = footprint > 0 ? footprint : 2500;
        specItems.push({
          service: 'pest_initial_roach',
          name: 'Cockroach Treatment Service',
          price: initialRoachPrice(rt, fpEff, true),
          det: 'Standalone knockdown',
          source: 'standalone_native_cockroach_treatment',
          standalone: true,
          roachType: 'regular',
          noRecurringDiscount: true,
        });
      } else {
        addSkippedService({
          skippedDuplicateRoachLine: true,
          skippedService: 'standalone_native_cockroach_treatment',
          skippedReason: 'recurring_pest_initial_roach_already_covers_regular_roach',
        });
      }
    } else {
      // Severity-based, all-in flat pricing — footprint no longer factors in and
      // there is no separate setup charge. Mirrors server priceGermanRoach.
      const GERMAN_ROACH_TIERS = {
        light: { price: 350, visits: 2 },
        moderate: { price: 450, visits: 3 },
        heavy: { price: 550, visits: 4 },
      };
      const sevAlias = {
        light: 'light', low: 'light',
        moderate: 'moderate', medium: 'moderate',
        heavy: 'heavy', high: 'heavy', severe: 'heavy',
      };
      const rawSev = String(roachSeverity || '').trim().toLowerCase();
      const tierKey = GERMAN_ROACH_TIERS[sevAlias[rawSev]] ? sevAlias[rawSev] : null;
      const bothSelected = R.pestRoachMod === 'GERMAN';
      const bothWarning = 'German initial knockdown and German Roach Cleanout are both selected. Verify this is intentional.';
      if (bothSelected) {
        addManualReviewReason('german_roach_initial_and_cleanout_both_selected');
        addRoutingWarning(bothWarning);
      }
      if (!tierKey) {
        const missingWarning = 'German roach infestation severity is required before quoting a price.';
        addManualReviewReason('german_roach_severity_required');
        addRoutingWarning(missingWarning);
        specItems.push({
          service: 'german_roach',
          name: 'German Roach Cleanout Service — Severity Required',
          price: null,
          det: 'Gel+IGR+monitoring',
          source: 'german_roach_cleanout_selected',
          pricingModel: 'german_roach_severity_tier_cleanout',
          severity: null,
          visits: null,
          setupCharge: 0,
          total: null,
          noRecurringDiscount: true,
          quoteRequired: true,
          requiresCustomQuote: true,
          customQuoteReason: 'german_roach_severity_required',
          reason: 'Select German roach infestation severity (light, moderate, or heavy) to price this cleanout.',
          requiresManualReview: true,
          manualReviewReasons: bothSelected
            ? ['german_roach_initial_and_cleanout_both_selected', 'german_roach_severity_required']
            : ['german_roach_severity_required'],
          warnings: bothSelected ? [bothWarning, missingWarning] : [missingWarning],
        });
      } else {
        const tier = GERMAN_ROACH_TIERS[tierKey];
        const price = tier.price;
        const visits = tier.visits;
        specItems.push({
          service: 'german_roach',
          name: `German Roach Cleanout Service — ${visits} Visit Program`,
          price,
          det: 'Gel+IGR+monitoring',
          source: 'german_roach_cleanout_selected',
          pricingModel: 'german_roach_severity_tier_cleanout',
          severity: tierKey,
          visits,
          setupCharge: 0,
          total: price,
          noRecurringDiscount: true,
          requiresManualReview: bothSelected,
          manualReviewReasons: bothSelected
            ? ['german_roach_initial_and_cleanout_both_selected']
            : [],
          warnings: bothSelected ? [bothWarning] : [],
        });
      }
    }
  }

  /* ── Bed Bug ─────────────────────────────────────────────── */
  if (svcBedbug && !isCommercial) {
    // Deprecated v1 fallback only. Source of truth is server/services/pricing-engine/
    // priceBedBugTreatment. TODO(2026-05-16, pricing-owner): remove after all
    // estimate surfaces use POST /admin/pricing-config/estimate for bed bugs.
    const rm = bedbugRooms;
    const meth = String(bedbugMethod || '').trim().toUpperCase();
    if (!['CHEMICAL', 'HEAT', 'HYBRID'].includes(meth)) {
      throw new Error('Invalid bedbugMethod. Use CHEMICAL, HEAT, or HYBRID.');
    }
    if (meth === 'HYBRID') {
      throw new Error('HYBRID bed bug pricing is server-only in the deprecated v1 estimator.');
    }
    const sev = bedbugSeverity || 'light';
    const prep = bedbugPrepStatus || 'ready';
    const occ = bedbugOccupancyType || 'singleFamily';
    if (sev !== 'light' || prep !== 'ready' || occ !== 'singleFamily') {
      throw new Error('Deprecated v1 bed bug pricing only supports light/ready/singleFamily; use server pricing endpoint.');
    }
    if (meth === 'HEAT' && String(bedbugHeatScope || 'ROOMS_ONLY').trim().toUpperCase() !== 'ROOMS_ONLY') {
      throw new Error('Whole-home bed bug heat pricing is server-only in the deprecated v1 estimator.');
    }
    if (meth === 'HEAT' && bedbugEquipment === 'SUBCONTRACT') {
      throw new Error('Subcontract bed bug heat pricing is server-only in the deprecated v1 estimator.');
    }
    if (bedbugSubcontractCost !== undefined && bedbugSubcontractCost !== null && bedbugSubcontractCost !== '') {
      throw new Error('Subcontract bed bug inputs are server-only in the deprecated v1 estimator.');
    }
    const bedBugP = (b) => Math.round(b * urgMult);
    if (meth === 'CHEMICAL') {
      const lv1 = 45 + Math.max(0, (rm - 1) * 30) + 30 + DRIVE;
      const lv2 = 25 + Math.max(0, (rm - 1) * 20) + DRIVE;
      const mpr = 50.42;
      let cp = Math.round((mpr * rm + LABOR * (lv1 / 60) + mpr * rm * 0.5 + LABOR * (lv2 / 60)) / 0.35 * 100) / 100;
      const fl = 400 + (rm - 1) * 250;
      if (cp < fl) cp = fl;
      if (wholeHomeSqFt > 2500) cp = Math.round(cp * 1.10);
      else if (wholeHomeSqFt > 1800) cp = Math.round(cp * 1.05);
      specItems.push({ name: 'Bed Bug Chemical', price: bedBugP(cp), det: rm + ' room' + (rm > 1 ? 's' : '') + ', 2 visits' });
    }
    if (meth === 'HEAT') {
      let hpr = rm === 1 ? 1000 : rm === 2 ? 850 : 750;
      let hp = hpr * rm;
      // v1.5: in-house heat adds equipment cost (heaters, fans, monitoring)
      // Subcontract rate already includes equipment in the per-room price
      if (bedbugEquipment === 'INHOUSE') {
        const equipCost = 150 + (rm - 1) * 75; // heater rental/depreciation + fans + monitors
        hp += equipCost;
      }
      if (wholeHomeSqFt > 2500) hp = Math.round(hp * 1.10);
      else if (wholeHomeSqFt < 1200) hp = Math.round(hp * 0.95);
      const fp = bedBugP(hp);
      specItems.push({ name: 'Bed Bug Heat', price: fp, det: rm + ' room' + (rm > 1 ? 's' : '') + ' — ' + fmtInt(fp / rm) + '/room' + (bedbugEquipment === 'INHOUSE' ? ' (in-house)' : '') });
    }
  }

  /* ── Exclusion ───────────────────────────────────────────── */
  if (svcExclusion && !isCommercial && (exS + exM + exA) > 0) {
    const sc = exS * 37.50 + exM * 75 + exA * 150;
    let ep = Math.max(150, Math.round(sc));
    // Static mirror of RODENT.inspection.fee ($75, owner 2026-08-26).
    let insp = exW ? 0 : 75;
    const tp = otP(ep) + insp;
    let tl = 'Basic';
    if (exA > 0) tl = 'Advanced (Roof)';
    else if (exM > 0) tl = 'Moderate';
    specItems.push({ name: 'Rodent Exclusion', price: tp, det: tl + ' — ' + (exS + exM + exA) + ' points' + (insp > 0 ? ' + $75 inspect' : '') + (exW ? ' (waived)' : '') });
  }

  /* ═══════════ WAVEGUARD TOTALS ═══════════ */
  let ac = 0, ra = 0;
  // Track per-line revenue for margin check
  const lineItems = [];
  const selectedRecurringLawn = R.lawn ? (R.lawn.find(t => t.recommended) || R.lawn.find(t => t.v === 9) || R.lawn[1]) : null;
  if (selectedRecurringLawn) { ac++; ra += selectedRecurringLawn.ann; lineItems.push({ name: 'Lawn Care', service: 'lawn_care', ann: selectedRecurringLawn.ann, discountable: true }); }
  if (R.pest) { ac++; ra += R.pest.ann; lineItems.push({ name: 'Pest Control', service: 'pest_control', ann: R.pest.ann, discountable: true }); }
  const selectedRecurringTs = R.ts ? (R.ts.find(t => t.recommended) || R.ts.find(t => t.v === 6) || R.ts[0]) : null;
  if (selectedRecurringTs) { ac++; ra += selectedRecurringTs.ann; lineItems.push({ name: 'Tree & Shrub', service: 'tree_shrub', ann: selectedRecurringTs.ann, discountable: true }); }
  // Palm Injection intentionally excluded from WaveGuard tier count + discounted total —
  // not a qualifying service, not eligible for percent bundle discount.
  if (R.mq) {
    const ri = R.mqMeta?.ri ?? 1;
    if (R.mq[ri]) { ac++; ra += R.mq[ri].ann; lineItems.push({ name: 'Mosquito', service: 'mosquito', ann: R.mq[ri].ann, discountable: true }); }
  }
  if (R.tmBait && !R.tmBait.quoteRequired && !R.tmBait.requiresMeasurement) {
    // Bracketed station-check monthly off the priced system's station count
    // (owner 2026-07-28) — or whole-dollar annualFee under annual_monitoring.
    const termiteMonthly = R.tmBait.monMonthly ?? termiteMonitoringMonthly(R.tmBait.sta);
    const termiteAnnual = R.tmBait.annualFee ?? (termiteMonthly * 12);
    ac++;
    ra += termiteAnnual;
    // Owner ruling 2026-11-28: termite_bait counts toward WaveGuard tier (ac++),
    // but receives 0% tier/bundle percentage discount on new quotes.
    lineItems.push({ name: 'Termite Bait', service: 'termite_bait', ann: termiteAnnual, discountable: false });
    // Bond rider: in the recurring totals, no tier count (no ac++), no
    // bundle % discount — mirrors server excludedFromPercentDiscount.
    if (R.tmBond) {
      ra += R.tmBond.annual;
      lineItems.push({ name: R.tmBond.name, service: 'termite_bond', ann: R.tmBond.annual, discountable: false });
    }
    // Station rental rider (codex P2, #2998 round 4): same posture as the
    // bond — in the recurring annual (EXACT line annual, so a $100/yr
    // rider doesn't decay to $99.96 via its rounded monthly), no tier
    // count, no bundle % discount. Without this the fallback's totals
    // omitted the rental entirely, so a client-priced save persisted and
    // displayed less than the rows promise.
    if (R.tmBait.stationRental) {
      ra += R.tmBait.stationRental.annual;
      lineItems.push({ name: 'Termite Station Rental', service: 'termite_station_rental', ann: R.tmBait.stationRental.annual, discountable: false });
    }
  }
  // Recurring Foam: standalone — flows into the recurring annual/monthly total
  // but does NOT count toward the WaveGuard tier (no ac++) and is not discountable
  // by the bundle %. The cadence multiplier is its only discount.
  if (R.foamRec) {
    ra += R.foamRec.ann;
    lineItems.push({ name: 'Recurring Foam', service: 'foam_recurring', ann: R.foamRec.ann, discountable: false });
  }
  // Rodent Bait Stations — full WaveGuard member since 2026-08-29 (owner
  // directive): tier-counted and bundle-%-discountable, INSIDE the recurring
  // totals (the old rba add-on is retired). $99 one-time setup for
  // non-members: fires only when rodent bait is the sole qualifying service
  // on the estimate (mirrors the server; existing-customer priors are only
  // known server-side).
  if (R.rodBait) {
    // Live WaveGuard posture (pricing_config.rodent_waveguard via
    // applyServerRodentWaveguardPricingConfig): tier count and bundle %
    // follow the flags the server's maps follow (codex #3591 r12 P1).
    const rbFlags = rodentBaitWaveguardFlags();
    const rbCountsTowardTier = rbFlags.tierQualifier !== false;
    const rbDiscountable = rbFlags.excludeFromPctDiscount !== true;
    if (rbCountsTowardTier) ac++;
    ra += R.rodBait.annual;
    lineItems.push({ name: 'Rodent Bait Stations', service: 'rodent_bait', ann: R.rodBait.annual, discountable: rbDiscountable });
    wgServices.push({
      name: 'Rodent Bait Stations',
      service: 'rodent_bait',
      mo: R.rodBaitMo,
      perTreatment: R.rodBait.perVisit,
      visitsPerYear: R.rodBait.visitsPerYear,
      // Billing-unit marker (mirrors the server pricer/mapper) — without it
      // the canonical rodentBaitLineBillsMonthly gate reads this row as a
      // legacy monthly plan and suppresses per-application provenance.
      perApplicationBilled: true,
      // EXPLICIT posture in both directions (codex #3591 r49 P1 — parity
      // with the server mapper and the compact quote mirror): the replay
      // signal needs the affirmative booleans too, or a later flag flip
      // re-prices a saved CLIENT_FALLBACK estimate.
      tierQualifier: !!rbCountsTowardTier,
      countsTowardWaveGuardTier: !!rbCountsTowardTier,
      excludeFromPctDiscount: !rbDiscountable,
      waveGuardDiscountEligible: !!rbDiscountable,
      ...(rbDiscountable ? {} : { discountable: false }),
    });
    // Setup only for NON-members: no other qualifying service on this
    // estimate AND no ACTIVE WaveGuard membership on the matched account.
    // The generic recurring-customer toggle (isRC) is NOT membership
    // evidence — a palm/foam-only account, or a staff member ticking the
    // loyalty box, has no other qualifying service and owes the fee, exactly
    // as generateEstimate's priorQualifyingServices decides (codex #3591 r10
    // P1). The estimator passes existingWaveGuardMember from the matched
    // customer's active tier (the same evidence that unlocks loyalty).
    const rbSetupFee = rodentBaitSetupFee();
    // Waiver evidence = an OTHER qualifying family already on the account
    // (existingOtherQualifyingService — the estimator derives it from the
    // canonical qualifying-service loader, the same identities
    // generateEstimate reads as priorQualifyingServices minus rodent_bait;
    // codex #3591 r13 P1), never the account-level tier/rate: a rodent-only
    // Bronze account owes the setup on a second rodent quote.
    const existingOtherQualifierWaives = inputs.existingOtherQualifyingService === true
      || (Array.isArray(inputs.existingQualifyingServices)
        && inputs.existingQualifyingServices.some((k) => k && k !== 'rodent_bait'));
    // "Sole qualifier" = no OTHER qualifying service on the estimate (rodent
    // never self-waives, whether or not it counts toward the tier).
    const otherQualifiersOnEstimate = ac - (rbCountsTowardTier ? 1 : 0);
    if (otherQualifiersOnEstimate === 0 && !existingOtherQualifierWaives && rbSetupFee > 0) {
      hasOT = true;
      otItems.push({
        service: 'rodent_bait_setup',
        name: 'Bait Station Setup',
        price: rbSetupFee,
        discountable: false,
        excludeFromPctDiscount: true,
        detail: `One-time $${rbSetupFee} setup — waived with any other WaveGuard recurring service`,
      });
    }
  }

  // WaveGuard tier discounts — must match server
  // pricing-engine/constants.WAVEGUARD.tiers (see docs/pricing/POLICY.md).
  // Platinum was 0.18 here for ages while the server quoted 0.20, so
  // Platinum customers were activated 2pp below their quoted discount.
  // This file is deprecated (Session 11 retirement); kept in sync as a
  // hardcoded literal until then since the server constants can't be
  // imported into the browser bundle.
  // Existing qualifying families on the MATCHED account (canonical keys the
  // estimator loaded — codex #3591 r21 P1) count toward the tier exactly as
  // generateEstimate's priorQualifyingServices do: a pest customer adding
  // rodent bait prices at Silver, not Bronze. Families already on this
  // estimate are not double-counted; rodent follows its live flag.
  const priorQualifyingFamilies = Array.isArray(inputs.existingQualifyingServices) ? inputs.existingQualifyingServices : [];
  if (priorQualifyingFamilies.length) {
    const onEstimate = new Set(lineItems.map((li) => li.service));
    const rbQualifiesLive = rodentBaitWaveguardFlags().tierQualifier !== false;
    for (const key of new Set(priorQualifyingFamilies)) {
      if (!['pest_control', 'lawn_care', 'mosquito', 'tree_shrub', 'termite_bait', 'rodent_bait'].includes(key)) continue;
      if (key === 'rodent_bait' && !rbQualifiesLive) continue;
      if (onEstimate.has(key)) continue;
      ac++;
    }
  }
  let wt = 'Bronze', wd = 0;
  if (ac >= 4) { wt = 'Platinum'; wd = 0.20; }
  else if (ac === 3) { wt = 'Gold'; wd = 0.15; }
  else if (ac === 2) { wt = 'Silver'; wd = 0.10; }
  else if (ac === 1) { wt = 'Bronze'; wd = 0; }
  if (R.injection) {
    const annualBeforeCredits = R.injection.ann;
    const flatCreditAnnual = wt === 'Gold' || wt === 'Platinum'
      ? Math.min(
        R.injection.palms * 10,
        // Mirror the server: the per-visit minimum holds after the credit.
        Math.max(0, annualBeforeCredits - PALM_MIN_PER_VISIT * (R.injection.appsPerYear || 2)),
      )
      : 0;
    const annualAfterCredits = Math.round((annualBeforeCredits - flatCreditAnnual) * 100) / 100;
    const monthlyAfterCredits = Math.round(annualAfterCredits / 12 * 100) / 100;
    R.injection = {
      ...R.injection,
      ann: annualAfterCredits,
      mo: monthlyAfterCredits,
      annualBeforeCredits,
      flatCreditAnnual,
      annualAfterCredits,
      monthlyAfterCredits,
    };
  }
  const waveGuardDiscountableAnnual = lineItems
    .filter(li => li.discountable !== false)
    .reduce((sum, li) => sum + li.ann, 0);
  let da = Math.round(waveGuardDiscountableAnnual * wd * 100) / 100;
  // Lawn program minimum — mirror the server's post-discount guards
  // (estimate-engine.js). This preview can persist via the CLIENT_FALLBACK
  // save path when server recompute is unavailable, so the aggregate
  // WaveGuard % gives back whatever would cut the lawn slice below the
  // floor, and the manual discount below is capped at the non-lawn room
  // plus lawn's above-floor headroom.
  const lawnProgramMinAnnualGuard = Number.isFinite(Number(LAWN_PRICING_V2.programMinimumMonthly))
    && Number(LAWN_PRICING_V2.programMinimumMonthly) > 0
    ? Math.round(Number(LAWN_PRICING_V2.programMinimumMonthly) * 12 * 100) / 100
    : 0;
  // Re-armed cost floor guards POST-DISCOUNT too (codex P2 round 9 on
  // #2827): selection only lifts a row whose floor exceeds market, but a
  // market-priced row still may not DISCOUNT below its own 35% cost floor
  // while the switch is armed — mirroring the server's WaveGuard/manual
  // caps so this fallback save matches what estimate-public re-clamps at
  // view/accept. Disarmed default: 0, guard falls back to the program
  // minimum alone.
  const lawnCostFloorAnnualGuard = LAWN_PRICING_V2.useLawnCostFloor === true
    && Number.isFinite(Number(selectedRecurringLawn?.costFloorAnnual))
    ? Math.round(Number(selectedRecurringLawn.costFloorAnnual) * 100) / 100
    : 0;
  const lawnPerVisitMinAnnualGuard = lawnMinVisitAnnualFor(selectedRecurringLawn);
  const lawnFloorAnnualGuard = Math.max(lawnProgramMinAnnualGuard, lawnCostFloorAnnualGuard, lawnPerVisitMinAnnualGuard);
  let lawnFloorProtectedAfterWg = 0;
  if (lawnFloorAnnualGuard > 0) {
    let wgGiveBack = 0;
    for (const li of lineItems) {
      if (li.service !== 'lawn_care' || li.discountable === false || !(li.ann > 0)) continue;
      const lineFloor = Math.min(li.ann, lawnFloorAnnualGuard);
      const afterWg = li.ann * (1 - wd);
      const clamped = Math.max(afterWg, lineFloor);
      wgGiveBack += clamped - afterWg;
      lawnFloorProtectedAfterWg += Math.min(clamped, lawnFloorAnnualGuard);
    }
    da = Math.round((da - wgGiveBack) * 100) / 100;
  }
  // Pest post-discount program floor give-back: DISARMED by default (owner
  // ruling 2026-07-17: "forget all floors" — the WaveGuard percent applies
  // in full, matching the server's report-only applyMarginGuard) but
  // restored while the live pest_base enforce_floor_post_discount key is
  // re-armed, mirroring the server's re-armed lift so the fallback save
  // can't undercut the floor (codex P2 round 8 on #2827). The floorAnn
  // metadata only exists on R.pest while armed (stamped above).
  let pestProgramFloorApplied = false;
  if (PEST_BASE.enforceFloorPostDiscount === true
    && R.pest && Number.isFinite(Number(R.pest.floorAnn)) && wd > 0) {
    const pestFloorAnn = Math.min(Number(R.pest.floorAnn), R.pest.ann);
    const pestOvershoot = Math.round((R.pest.ann * wd - (R.pest.ann - pestFloorAnn)) * 100) / 100;
    if (pestOvershoot > 0) {
      da = Math.round((da - pestOvershoot) * 100) / 100;
      pestProgramFloorApplied = true;
    }
  }
  const recurringAnnualAfterWaveGuard = Math.round((ra - da) * 100) / 100;
  const md = inputs.manualDiscount;
  let manualDiscountAmount = 0;
  let manualDiscountInfo = null;
  // Manual (admin-entered) recurring discounts stay scoped to the four core
  // programs on the server (MANUAL_RECURRING_DISCOUNT_SERVICES) — rodent
  // bait takes the automatic tier % but is NOT manually discountable, so
  // its post-WaveGuard annual leaves the manual base (codex #3591 r5 P1;
  // the server regression test asserts the manual amount stays zero on a
  // rodent-only estimate).
  // Subtract the rodent share ONLY when it is inside
  // waveGuardDiscountableAnnual — a rodent line the live flags marked
  // discountable:false (exclude_from_pct_discount) was never added there,
  // and subtracting it again would shrink the OTHER services' manual base
  // (codex #3591 r17 P1).
  const rodentLineForManualBase = lineItems.find((li) => li.service === 'rodent_bait');
  const rodentPostWgAnnual = R.rodBait && rodentLineForManualBase && rodentLineForManualBase.discountable !== false
    ? Math.round(R.rodBait.annual * (1 - wd) * 100) / 100
    : 0;
  const manualDiscountableRecurringAnnual = Math.max(0, waveGuardDiscountableAnnual - da - rodentPostWgAnnual);
  if (md && Number(md.value) > 0) {
    const v = Number(md.value);
    if (md.type === 'PERCENT') {
      if (v > 100) throw new Error('Manual percentage discount cannot exceed 100');
      manualDiscountAmount = Math.round(manualDiscountableRecurringAnnual * (v / 100) * 100) / 100;
    } else {
      manualDiscountAmount = Math.round(v * 100) / 100;
    }
    const requestedAmount = manualDiscountAmount;
    const manualHeadroom = Math.max(0, Math.round((manualDiscountableRecurringAnnual - lawnFloorProtectedAfterWg) * 100) / 100);
    manualDiscountAmount = Math.min(manualDiscountAmount, manualDiscountableRecurringAnnual, manualHeadroom);
    const lawnFloorCapApplied = manualDiscountAmount === manualHeadroom
      && requestedAmount > manualHeadroom
      && manualHeadroom < manualDiscountableRecurringAnnual;
    manualDiscountInfo = {
      ...md,
      type: md.type === 'PERCENT' ? 'PERCENT' : 'FIXED',
      value: v,
      requestedAmount,
      amount: manualDiscountAmount,
      label: md.label || (md.type === 'PERCENT' ? `Discount (${v}%)` : `Discount -$${v.toFixed(2)}`),
      discountableBase: manualDiscountableRecurringAnnual,
      capped: requestedAmount > manualDiscountAmount,
      capReason: lawnFloorCapApplied
        ? 'lawn_program_minimum'
        : (requestedAmount > manualDiscountAmount ? 'discountable_base' : null),
      scope: 'recurring_annual_after_waveguard',
      stackingOrder: 'after_waveguard',
    };
  }
  const ad = Math.round((recurringAnnualAfterWaveGuard - manualDiscountAmount) * 100) / 100;
  const mm = Math.round(ad / 12 * 100) / 100;

  // Discounts are reported as commercial terms only. They do not block or warn
  // estimates based on a hypothetical after-discount margin.
  const marginWarnings = [];
  // …except the report-only lawn "looks low" signal (owner ruling
  // 2026-07-17: margins surfaced, never enforced). Mirrors the server's
  // WaveGuard below-margin warning so fallback (no-enriched-profile) lawn
  // quotes still light up the Pricing Review Notes panel when the WaveGuard
  // percent drops collected margin under the 35% review floor (codex P2
  // round 8 on #2827). Same 1e-4 at-floor tolerance as the server.
  if (selectedRecurringLawn) {
    const lawnAnn = Number(selectedRecurringLawn.ann);
    const lawnCostTotal = Number(selectedRecurringLawn.costs?.total);
    if (Number.isFinite(lawnAnn) && lawnAnn > 0 && Number.isFinite(lawnCostTotal)) {
      let lawnAfterWg = lawnAnn * (1 - wd);
      if (lawnFloorAnnualGuard > 0) {
        lawnAfterWg = Math.max(lawnAfterWg, Math.min(lawnAnn, lawnFloorAnnualGuard));
      }
      lawnAfterWg = Math.round(lawnAfterWg * 100) / 100;
      const wgMargin = lawnAfterWg > 0 ? (lawnAfterWg - lawnCostTotal) / lawnAfterWg : -1;
      if (wd > 0 && wgMargin < 0.35 - 1e-4) {
        marginWarnings.push({
          service: 'lawn_care',
          type: 'waveguard_discount_below_margin_floor',
          margin: Math.round(wgMargin * 1000) / 1000,
          marginFloor: 0.35,
          finalAnnual: lawnAfterWg,
          message: `Lawn Care: WaveGuard discount drops collected margin to ${(wgMargin * 100).toFixed(1)}% (below the 35% review floor) — price stands as discounted.`,
        });
      }
      // Manual discounts too (codex P2 round 9): the aggregate manual cut is
      // unattributed, so lawn's share is proportional over the discountable
      // recurring base — a lawn-only quote takes the full cut. Mirrors the
      // server's warn-only manual_discount_below_margin_floor entries; the
      // review-notes collector already renders this type.
      if (manualDiscountAmount > 0 && manualDiscountableRecurringAnnual > 0) {
        const lawnManualCut = manualDiscountAmount
          * (Math.min(lawnAfterWg, manualDiscountableRecurringAnnual) / manualDiscountableRecurringAnnual);
        const lawnFinalAnnual = Math.round((lawnAfterWg - lawnManualCut) * 100) / 100;
        const manualMargin = lawnFinalAnnual > 0 ? (lawnFinalAnnual - lawnCostTotal) / lawnFinalAnnual : -1;
        if (manualMargin < 0.35 - 1e-4) {
          marginWarnings.push({
            service: 'lawn_care',
            type: 'manual_discount_below_margin_floor',
            margin: Math.round(manualMargin * 1000) / 1000,
            marginFloor: 0.35,
            finalAnnual: lawnFinalAnnual,
            manualDiscountShare: Math.round(lawnManualCut * 100) / 100,
            message: `Lawn Care: manual discount drops collected margin to ${(manualMargin * 100).toFixed(1)}% (below the 35% review floor). Nothing was capped — raise the line if it reads too thin.`,
          });
        }
      }
    }
  }

  let ot = 0;
  otItems.forEach(i => ot += i.price);
  specItems.forEach(s => { if (!s.onProg) ot += s.price; });
  // Rented stations are never billed as an install — the cost rides the
  // recurring termite_station_rental line instead (mirrors the server, where
  // installation.price is zeroed while retailValue keeps the hardware value).
  let tmInstall = R.tmBait && !R.tmBait.rented
    ? (((R.tmBait.system || 'trelona') === 'advance' ? R.tmBait.ai : R.tmBait.ti) || 0)
    : 0;
  ot = Math.round(ot * 100) / 100;

  // Rodent bait rides INSIDE ad since 2026-08-29 (WaveGuard member) — the
  // old rba add-on is gone.
  const palmAnn = R.injection ? R.injection.ann : 0;
  const palmMo = R.injection ? R.injection.mo : 0;
  const totalOT = ot + tmInstall;
  const y1 = Math.round((ad + palmAnn + totalOT) * 100) / 100;
  const y2 = Math.round((ad + palmAnn + (R.trench && !R.trench.quoteRequired && !R.trench.requiresMeasurement ? 325 : 0)) * 100) / 100;
  const y2mo = Math.round(y2 / 12 * 100) / 100;

  return {
    property: {
      type: propertyType,
      propertyType,
      isCommercial,
      commercialSubtype: inputs.commercialSubtype || null,
      commercialPricingMode: inputs.commercialPricingMode || "manual_quote",
      homeSqFt,
      lotSqFt,
      stories,
      footprint,
      turfSf: turfArea.turfSf,
      turfEstimated: turfArea.turfEstimated,
      turfConfidence: turfArea.turfConfidence,
      turfBasis: turfArea.turfBasis,
      pool: hasPool,
      poolCage: hasPoolCage,
      shrubs: shrubDensity,
      trees: treeDensity,
      complexity: landscapeComplexity,
      nearWater,
    },
    recurring: {
      services: wgServices,
      monthlyTotal: mm,
      annualBeforeDiscount: ra,
      annualAfterDiscount: ad,
      // EXACT full recurring annual, mirroring the server mapper (codex P2,
      // #2998 round 4): deriveTotalsFromEstimateData prefers this ahead of
      // reconstructing round(monthly) * 12, which drifts whenever a line's
      // annual isn't divisible by 12 (the station-rental rider).
      annualTotal: y2,
      waveGuardTier: wt,
      discount: wd,
      savings: da,
      pestProgramFloorApplied,
      // Since 2026-08-29 the rodent bait plan is a services ROW inside
      // monthlyTotal — the legacy scalar is emitted as 0 so the admin render
      // fallbacks (monthlyTotal + rodentBaitMo when grandTotal is absent)
      // cannot count the plan twice (codex #3591 r33 P2).
      rodentBaitMo: 0,
      palmInjectionMo: palmMo,
      palmInjectionAnn: palmAnn,
      foamRecurringMo: R.foamRec ? R.foamRec.mo : 0,
      foamRecurringAnn: R.foamRec ? R.foamRec.ann : 0,
      serviceCount: ac,
      // Tier commitment: if customer cancels services and drops below tier threshold,
      // downstream billing should reconcile to the new tier rate retroactively for that period.
      // tierServiceMin: minimum services required to maintain this tier
      tierServiceMin: wt === 'Platinum' ? 4 : wt === 'Gold' ? 3 : wt === 'Silver' ? 2 : 1,
      marginWarnings,
    },
    oneTime: {
      items: otItems,
      specItems: specItems
        .filter(s => !s.onProg && (s.quoteRequired || s.price > 0))
        .map(s => ({
          name: s.name,
          price: s.price,
          service: s.service,
          detail: s.detail || s.det,
          ...(s.fleaSizeBasis ? { fleaSizeBasis: s.fleaSizeBasis } : {}),
          quoteRequired: !!s.quoteRequired,
          reason: s.reason,
          ...(s.requiresCustomQuote !== undefined ? { requiresCustomQuote: !!s.requiresCustomQuote } : {}),
          ...(s.customQuoteReason !== undefined ? { customQuoteReason: s.customQuoteReason } : {}),
          commercialPricingMode: s.commercialPricingMode,
          isCommercial: !!s.isCommercial,
          commercialSubtype: s.commercialSubtype || null,
          originalRequestedService: s.originalRequestedService || null,
          requiresManualReview: !!s.requiresManualReview,
          autoQuoteRequiresAdminApproval: !!s.autoQuoteRequiresAdminApproval,
          manualReviewReasons: s.manualReviewReasons || [],
          warnings: s.warnings || [],
          source: s.source,
          pricingModel: s.pricingModel,
          visits: s.visits,
          setupCharge: s.setupCharge,
          total: s.total,
          standalone: s.standalone,
          autoFiredFromRecurringPest: s.autoFiredFromRecurringPest,
          requestedRoachType: s.requestedRoachType,
          roachType: s.roachType,
          severity: s.severity,
          noRecurringDiscount: s.noRecurringDiscount,
          taxable: s.taxable,
          taxCategory: s.taxCategory || null,
          pricingConfidence: s.pricingConfidence || null,
        })),
      tmInstall,
      total: totalOT,
      otSubtotal: ot,
    },
    totals: { year1: y1, year2: y2, year2mo: y2mo, manualDiscount: manualDiscountInfo },
    manualDiscount: manualDiscountInfo,
    results: R,
    specItems, // full array including onProg items for display
    pricingMetadata,
    routingMetadata: pricingMetadata,
    fieldVerify,
    notes,
    urgency,
    urgLabel,
    urgMult,
    isRecurringCustomer: isRC,
    hasRecurring: hasRec || ac > 0,
    hasOneTime: hasOT,
    modifiers,
  };
}
