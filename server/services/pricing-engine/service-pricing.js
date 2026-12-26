// ============================================================
// service-pricing.js — All service line pricing calculations
// ============================================================
const { validDateOnly } = require('../../utils/date-only');
const { lawnTreatmentKey } = require('../../config/one-time-lawn-names');
const {
  GLOBAL, PROPERTY_TYPE_ADJ, PEST, LAWN_TIERS, LAWN_SOLD_TIERS, LAWN_PRICING_V2, BERMUDA_SUPPRESSION_COST_DEFAULTS, LAWN_BERMUDA_REMOVAL_SPRAYS_PER_YEAR, LAWN_FREQS,
  LAWN_TABLE_MAX_SQFT, LAWN_TRACK_DISPLAY, GRASS_TYPE_ALIASES, LAWN_ONE_LANE, LAWN_BRACKETS,
  LAWN_ENHANCED_MONTHLY_CAP_RATIO, LAWN_PREMIUM_MONTHLY_CAP_RATIO,
  TREE_SHRUB, COMMERCIAL_LAWN, COMMERCIAL_TREE_SHRUB, COMMERCIAL_PEST,
  COMMERCIAL_MOSQUITO, COMMERCIAL_TERMITE_BAIT, COMMERCIAL_RODENT_BAIT,
  BED_DENSITY, BED_AREA_REVIEW_SQFT, TREE_SHRUB_FALLBACK_BED_SQFT, PALM, MOSQUITO, MOSQUITO_MISTING, TERMITE, RODENT, ONE_TIME, AREA_ADDONS, SPECIALTY, BED_BUG, URGENCY,
  WAVEGUARD,
} = require('./constants');
const { newRuleListPrice } = require('./one-time-pest-price');
const { normalizeConstruction, normalizeFoundation, wdoWallColumn, foundationIsCrawlClass } = require('./structural-facts');
const { areaAddOnLimitVerdict, limitText } = require('./area-addon-limits');
const { areaAddOnKnobsFor } = require('./area-addon-config');
const { resolveLawnCostPlusBasis, costPlusFloorTuning, liveLawnMarketSchedule } = require('./lawn-cost-plus-knobs');
const {
  mosquitoYardTouchingWater,
  resolveMosquitoTreatableArea,
  resolveMosquitoLotCategory,
  treeShrubBedBasisSqFt,
} = require('./property-calculator');
const {
  resolveTreeShrubDensityMultiplier,
  resolveMosquitoPressureMultiplier,
} = require('./commercial-risk-multipliers');
// Single source of truth for the Lawn V2 cost-floor math, shared with the client
// estimate preview so the shown price and the billed price cannot drift.
const {
  lawnMaterialBudget,
  lawnMaterialCostPerVisit,
  lawnComplexityMinutes,
  computeLawnReportedCost,
  computeLawnCostFloor,
} = require('@waves/lawn-cost-floor');
// Pest post-discount program floor (owner decision 2026-07-09). Tier rows
// carry the floor amounts so downstream payload shapers (v1-legacy-mapper →
// estimate-public shapeFromV1) can hold the customer-visible discounted price
// at the floor without re-deriving cadence math from constants.
const { pestProgramFloorPerVisit, pestProgramFloorAnnual } = require('./discount-engine');
const { deriveModifiers } = require('./modifiers');
const {
  sanitizePricerOptions, sanitizePreSlabOptions, sanitizeTrenchingCall, resolveWireMeshMultipliers,
  allowedPricerKnobs, allowedPricerFlag, allowedPricerValue, allowedBedBugSubcontractCost,
} = require('./operator-price-adjustments');
// One-time lawn for new quotes (one lawn price lane): code constants, read once here so no Settings sync or restore reaches them.
const ONE_TIME_LAWN_NEW_RULE = ONE_TIME.lawn.newRule;

function roundMoney(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function roundRatio(value) {
  return Math.round((Number(value) || 0) * 1000) / 1000;
}

function effectivePestFootprintBrackets(brackets, useLargeHomeBrackets) {
  if (useLargeHomeBrackets !== true) return brackets;
  const overrides = PEST.largeHomeFootprintOverrides || {};
  return (brackets || []).map((b) => {
    if (!b || !Object.prototype.hasOwnProperty.call(overrides, b.sqft)) return b;
    return { ...b, adj: Math.max(Number(b.adj) || 0, Number(overrides[b.sqft]) || 0) };
  });
}

function resolvePestGateOption(optionValue, readerName) {
  return typeof optionValue === 'boolean'
    ? optionValue
    : Boolean(require('../../config/feature-gates')[readerName]?.());
}

function pestMaxFootprintMeta(footprint) {
  const limit = Number(PEST.maxResidentialFootprintSqFt) || 20000;
  if (!(footprint > limit)) return { overLimit: false, reasons: [], warnings: [] };
  return {
    overLimit: true,
    reasons: ['residential_pest_footprint_over_20000'],
    warnings: ['Residential building footprint exceeds 20,000 sq ft — confirm footprint and review quote manually.'],
  };
}

function applyOneTimeMemberPerkClamp({ price, recurringVisitOneCost, isRecurringCustomer, isExistingRecurringMember, memberPerkUnclamped }) {
  const existingMember = typeof isExistingRecurringMember === 'boolean'
    ? isExistingRecurringMember
    : isRecurringCustomer === true;
  const skipClampForMemberPerk = existingMember && memberPerkUnclamped === true;
  const clamped = !skipClampForMemberPerk && price <= recurringVisitOneCost;
  return { price: clamped ? recurringVisitOneCost + 1 : price, recurringIncentiveClampApplied: clamped };
}

function pestConfidenceAndReviewMeta(footprintResolution, productionDiagnostics, maxFootprintGuard) {
  const diagnosticsReasons = productionDiagnostics?.manualReviewReasons || productionDiagnostics?.reviewReasons || [];
  const mappedDiagnosticsReasons = diagnosticsReasons.map(mapPestProductionReason);
  const lowConfidenceReasons = uniqueList([
    ...(productionDiagnostics?.lowConfidenceReasons || []),
    ...maxFootprintGuard.reasons,
  ]);
  const forceLow = footprintResolution.requiresManualReview || maxFootprintGuard.overLimit;
  const pricingConfidence = forceLow
    ? lowerConfidence('low', productionDiagnostics?.pricingConfidence || 'high')
    : (productionDiagnostics?.pricingConfidence || 'high');
  const requiresManualReview = !!(
    forceLow || productionDiagnostics?.manualReview || pricingConfidence === 'medium' || pricingConfidence === 'low'
  );
  const manualReviewReasons = combineManualReviewMetadata(
    footprintResolution.manualReviewReasons,
    maxFootprintGuard.reasons,
    diagnosticsReasons,
    mappedDiagnosticsReasons,
  );
  return { lowConfidenceReasons, pricingConfidence, requiresManualReview, manualReviewReasons };
}

// Pest footprint step. The footprint table is live as on main (Settings edits move its prices). Above 5,500 sq ft a NEW quote adds a
// premium on top of the table price (owner 2026-11-26): +$8 per visit at quarterly for each 1,000 sq ft above the start point,
// pro-rated to the square foot, no cap. The start point and the rate are CODE constants (PEST.aboveTableStartSqFt,
// PEST.aboveTablePer1000), never read from the table, so a Settings edit of the last bracket cannot move the premium on a quote
// already sent. A quote saved before the rule (legacyPestAboveTable stamp) carries no premium, as it was sold.
function pestFootprintAdjustment(footprint, brackets, legacyPestAboveTable = false) {
  const table = interpolate(footprint, brackets);
  if (legacyPestAboveTable) return table;
  const start = Number(PEST.aboveTableStartSqFt);
  const per1000 = Number(PEST.aboveTablePer1000);
  if (!Number.isFinite(start) || !Number.isFinite(per1000) || per1000 <= 0) return table;
  return table + per1000 * Math.max(0, footprint - start) / 1000;
}

// ── Utility: Linear interpolation between brackets ────────────
function interpolate(value, brackets, valueKey = 0, resultKey = 1) {
  if (!brackets.length) return 0;
  if (value <= brackets[0][valueKey]) return brackets[0][resultKey];
  if (value >= brackets[brackets.length - 1][valueKey]) return brackets[brackets.length - 1][resultKey];
  for (let i = 0; i < brackets.length - 1; i++) {
    const lo = brackets[i], hi = brackets[i + 1];
    if (value >= lo[valueKey] && value <= hi[valueKey]) {
      const span = hi[valueKey] - lo[valueKey];
      if (span === 0) return lo[resultKey];
      const ratio = (value - lo[valueKey]) / span;
      return lo[resultKey] + ratio * (hi[resultKey] - lo[resultKey]);
    }
  }
  return brackets[brackets.length - 1][resultKey];
}

// ── Labor cost helpers (report-only margin models) ───────────
// Customer-facing pricing keeps GLOBAL.DRIVE_TIME untouched; report-only
// margin models use GLOBAL.REPORTING_DRIVE_MINUTES (12 min, owner 2026-12-02).
function reportingDriveMinutes() {
  const value = Number(GLOBAL.REPORTING_DRIVE_MINUTES);
  return Number.isFinite(value) && value >= 0 ? value : 12;
}

function laborCost(onSiteMinutes) {
  return GLOBAL.LABOR_RATE * (reportingDriveMinutes() + onSiteMinutes) / 60;
}

function uniqueList(values = []) {
  return [...new Set((values || []).filter(Boolean))];
}

function positiveFiniteNumber(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function hasValue(value) {
  return value !== undefined && value !== null && value !== '';
}

function parsePositiveMeasurement(value) {
  return positiveFiniteNumber(value);
}

function parseNonNegativeMeasurement(value) {
  if (!hasValue(value)) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function assertNonNegativeQuantity(value, name) {
  const parsed = parseNonNegativeMeasurement(value);
  if (!['number', 'string'].includes(typeof value) || String(value).trim() === '' || parsed === null) {
    throw buildPricingError(`${name} must be a non-negative number`, { field: name });
  }
  return parsed;
}

// Null is an unpriced/manual quote and zero can be included work. NaN and
// Infinity are calculation failures and must never fall through `price || 0`.
function assertFinitePriceFields(items) {
  const fields = ['price', 'total', 'annual', 'monthly', 'perApp', 'perVisit',
    'priceAfterDiscount', 'totalAfterDiscount', 'annualAfterDiscount',
    'monthlyAfterDiscount', 'annualAfterCredits', 'monthlyAfterCredits',
    'initial', 'followUp', 'installation'];
  for (const item of items) {
    for (const field of fields) {
      if (typeof item?.[field] === 'number' && !Number.isFinite(item[field])) {
        throw buildPricingError('Unable to calculate a valid service price. Check the service quantities.', {
          service: item.service, field,
        });
      }
    }
  }
}

function normalizeToken(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
}

function positiveStories(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

function livingAreaToFootprint(value, stories) {
  const parsed = positiveFiniteNumber(value);
  if (parsed === null) return null;
  return Math.max(1, Math.round(parsed / positiveStories(stories)));
}

function optionMeasurements(options = {}) {
  return options && typeof options.measurements === 'object' && options.measurements !== null
    ? options.measurements
    : {};
}

function collectManualOverride(options = {}, fieldNames = []) {
  const measurements = optionMeasurements(options);
  for (const field of fieldNames) {
    if (hasValue(options[field])) return options[field];
    if (hasValue(measurements[field])) return measurements[field];
  }
  return undefined;
}

function resolvePositiveMeasurement({
  manualValue,
  propertySources = [],
  manualReason = 'termite_measurement_manual_override_used',
  missingReason,
  invalidReason,
  manualSource = 'manual_override',
}) {
  const warnings = [];
  const manualReviewReasons = [];

  if (hasValue(manualValue)) {
    const parsed = parsePositiveMeasurement(manualValue);
    if (parsed !== null) {
      warnings.push(manualReason);
      manualReviewReasons.push(manualReason);
      return {
        value: parsed,
        source: manualSource,
        wasDefaulted: false,
        wasManualOverride: true,
        requiresMeasurement: false,
        requiresManualReview: true,
        manualReviewReasons,
        warnings,
      };
    }
    warnings.push(invalidReason);
    manualReviewReasons.push(invalidReason);
    return {
      value: null,
      source: manualSource,
      wasDefaulted: false,
      wasManualOverride: true,
      requiresMeasurement: true,
      requiresManualReview: true,
      manualReviewReasons,
      warnings,
    };
  }

  let sawInvalidPropertyValue = false;
  for (const [source, rawValue] of propertySources) {
    if (!hasValue(rawValue)) continue;
    const parsed = parsePositiveMeasurement(rawValue);
    if (parsed !== null) {
      return {
        value: parsed,
        source,
        wasDefaulted: false,
        wasManualOverride: false,
        requiresMeasurement: false,
        requiresManualReview: false,
        manualReviewReasons,
        warnings,
      };
    }
    sawInvalidPropertyValue = true;
  }

  const reason = sawInvalidPropertyValue ? invalidReason : missingReason;
  warnings.push(reason);
  manualReviewReasons.push(reason);
  return {
    value: null,
    source: 'missing',
    wasDefaulted: false,
    wasManualOverride: false,
    requiresMeasurement: true,
    requiresManualReview: true,
    manualReviewReasons,
    warnings,
  };
}

function normalizeTermiteComplexity(property = {}, options = {}) {
  const raw = normalizeToken(options.complexity || options.layoutComplexity || property.features?.complexity);
  if (raw === 'complex' || raw === 'moderate') return raw;
  return 'standard';
}

function normalizeTermiteSystem(value) {
  const requestedSystem = value;
  // Menu is Trelona-only (owner 2026-07-28): an ABSENT system now defaults
  // to Trelona. Explicit legacy values (old estimates' replayable inputs
  // always stored their system) keep pricing as Advance — the system stays
  // fully priceable off-menu, so replays never silently reprice.
  const fallback = TERMITE.defaultSystem || 'trelona';
  const raw = normalizeToken(value || fallback);
  const aliases = {
    advance: 'advance',
    advanced: 'advance',
    active: 'advance',
    sentricon: 'advance',
    sentricon_recruit_hd: 'advance',
    trelona: 'trelona',
  };
  const selectedSystem = aliases[raw] || fallback;
  const warnings = raw && !aliases[raw] ? [`invalid_termite_system_defaulted_to_${fallback}`] : [];
  return { requestedSystem, selectedSystem, warnings };
}

// Station-check monthly by 5-station bracket (owner 2026-07-28): ≤10
// stations → baseMonthly; each further bracket of `bracketStations` adds
// stepMonthly. Anchored so a ~23-station home lands $34/mo gross — the
// market-standard ~$29/mo a WaveGuard Gold member sees. Replaces the flat
// Basic/Premier tiers (Premier was never defined or sold).
function termiteMonitoringMonthlyForStations(stations) {
  const m = TERMITE.monitoring || {};
  const bracketSize = Number(m.bracketStations) > 0 ? Number(m.bracketStations) : 5;
  const count = Math.max(1, Number(stations) || 0);
  const steps = Math.max(0, Math.ceil(count / bracketSize) - 2);
  return Math.round((Number(m.baseMonthly) + steps * Number(m.stepMonthly)) * 100) / 100;
}

function normalizeTermiteMonitoringTier(value) {
  const requestedMonitoringTier = value;
  const raw = normalizeToken(value || 'basic');
  const aliases = {
    basic: 'basic',
    standard: 'basic',
    premier: 'premier',
    premium: 'premier',
  };
  const selectedMonitoringTier = aliases[raw] || 'basic';
  const warnings = raw && !aliases[raw] ? ['invalid_termite_monitoring_tier_defaulted_to_basic'] : [];
  return { requestedMonitoringTier, selectedMonitoringTier, warnings };
}

function normalizePositiveTermiteModifier(value, fallback, warningName) {
  if (!hasValue(value)) return { value: fallback, warnings: [] };
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return { value: fallback, warnings: [warningName] };
  }
  return { value: parsed, warnings: [] };
}

function normalizeFiniteTermiteModifier(value, fallback, warningName) {
  if (!hasValue(value)) return { value: fallback, warnings: [] };
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return { value: fallback, warnings: [warningName] };
  return { value: parsed, warnings: [] };
}

function measurementObject(value, source) {
  return { value, source: source || 'missing' };
}

function mergeMeasurementState(...states) {
  const warnings = uniqueList(states.flatMap(s => s?.warnings || []));
  const manualReviewReasons = uniqueList(states.flatMap(s => s?.manualReviewReasons || []));
  return {
    warnings,
    manualReviewReasons,
    requiresMeasurement: states.some(s => !!s?.requiresMeasurement),
    requiresManualReview: states.some(s => !!s?.requiresManualReview),
  };
}

function resolveTermiteFootprint(property = {}, options = {}) {
  const manualValue = collectManualOverride(options, ['footprintSqFt', 'footprint', 'buildingFootprintSqFt']);
  return resolvePositiveMeasurement({
    manualValue,
    missingReason: 'missing_termite_footprint',
    invalidReason: 'invalid_termite_footprint',
    // A unit-scoped profile's footprint/homeSqFt is one unit's interior
    // floor area — only a measurement the operator entered may price
    // termite work (codex r3 P1 #4862).
    propertySources: property.unitScoped === true ? [] : [
      ['property_footprint', property.footprint],
      ['property_footprint', property.footprintSqFt],
      ['property_alias', property.buildingFootprintSqFt],
      ['property_alias', property.structureFootprintSqFt],
      ['property_alias', property.livingAreaSqFt],
      ['property_alias', property.homeSqFt],
      ['property_alias', property.buildingSqFt],
    ],
  });
}

// Today's formula for a home of this footprint, in whole feet.
function termiteFormulaPerimeter(footprintSqFt, property, options) {
  const complexity = normalizeTermiteComplexity(property, options);
  const perimMult = (complexity === 'complex' || complexity === 'moderate')
    ? TERMITE.perimeterMultiplier.complex
    : TERMITE.perimeterMultiplier.standard;
  return Math.round(4 * Math.sqrt(footprintSqFt) * perimMult);
}

// The county's wall length for this home, in the resolver's shape, or null.
// Residential bait only; its office-check reasons never set requiresManualReview
// (the converter drops a priced recurring line that carries it).
function countyBaitPerimeter(property, options, { knobs, system }) {
  const footprint = resolveTermiteFootprint(property, options).value;
  const rule = resolveTermiteStationRule(TERMITE.systems[system], null);
  const county = require('./termite-bait-length').resolveCountyBaitLength({
    property,
    knobs,
    formulaFt: footprint === null ? null : termiteFormulaPerimeter(footprint, property, options),
    stationsFor: (ft) => countTermiteStations(ft, { minStations: TERMITE.minStations, ...rule }),
  });
  return county && {
    value: county.feet,
    source: county.source,
    wasDefaulted: false,
    wasManualOverride: false,
    requiresMeasurement: false,
    requiresManualReview: false,
    manualReviewReasons: county.reviewReasons,
    warnings: [],
    kept: county,
  };
}

function resolveTermiteBaitPerimeter(property = {}, options = {}) {
  const manualValue = collectManualOverride(options, ['perimeterLF', 'perimeterLf', 'perimeter']);
  if (hasValue(manualValue)) {
    return resolvePositiveMeasurement({
      manualValue,
      missingReason: 'missing_termite_perimeter_lf',
      invalidReason: 'invalid_termite_perimeter_lf',
      manualReason: 'termite_perimeter_manual_override_used',
      propertySources: [],
    });
  }

  const propertyPerimeterWarnings = [];
  const propertyPerimeterReasons = [];
  const propertyPerimeterSources = [
    ['property_perimeter', property.perimeterLF],
    ['property_perimeter', property.perimeterLf],
    [property.perimeterSource || 'property_perimeter', property.perimeter],
  ];
  for (const [source, rawValue] of propertyPerimeterSources) {
    if (!hasValue(rawValue) || source === 'computed_from_footprint') continue;
    const parsed = parsePositiveMeasurement(rawValue);
    if (parsed !== null) {
      return {
        value: parsed,
        source: 'property_perimeter',
        wasDefaulted: false,
        wasManualOverride: false,
        requiresMeasurement: false,
        requiresManualReview: false,
        manualReviewReasons: [],
        warnings: [],
      };
    }
    propertyPerimeterWarnings.push('invalid_termite_perimeter_lf');
    propertyPerimeterReasons.push('invalid_termite_perimeter_lf');
  }

  const footprintResolution = resolveTermiteFootprint(property, options);
  if (footprintResolution.value === null) return footprintResolution;

  return {
    value: termiteFormulaPerimeter(footprintResolution.value, property, options),
    source: 'computed_from_footprint',
    wasDefaulted: false,
    wasManualOverride: false,
    requiresMeasurement: false,
    requiresManualReview: footprintResolution.requiresManualReview || propertyPerimeterReasons.length > 0,
    manualReviewReasons: uniqueList([...footprintResolution.manualReviewReasons, ...propertyPerimeterReasons]),
    warnings: uniqueList([...footprintResolution.warnings, ...propertyPerimeterWarnings]),
    computedFromFootprintSqFt: footprintResolution.value,
  };
}

function resolvePropertyPerimeter(property = {}, options = {}) {
  const allowComputedPerimeter = !!(
    options.allowComputedPerimeterFromFootprint ||
    options.estimateFromFootprint ||
    options.useComputedPerimeter
  );
  const perimeterSourceIsComputed = property.perimeterSource === 'computed_from_footprint';
  // "Estimate from footprint" cannot apply to one unit inside a building:
  // its footprint is interior floor area, not the structure's exterior
  // (codex r3 P1 #4862).
  const propertyPerimeter = perimeterSourceIsComputed && (!allowComputedPerimeter || property.unitScoped === true)
    ? undefined
    : property.perimeter;
  return resolvePositiveMeasurement({
    manualValue: collectManualOverride(options, ['perimeterLF', 'perimeterLf', 'perimeter']),
    missingReason: 'missing_termite_perimeter_lf',
    invalidReason: 'invalid_termite_perimeter_lf',
    manualReason: 'perimeter_lf_manual_override_used',
    propertySources: [
      [perimeterSourceIsComputed ? 'computed_from_footprint' : 'property_perimeter', propertyPerimeter],
      ['property_perimeter', property.perimeterLF],
      ['property_perimeter', property.perimeterLf],
    ],
  });
}

function normalizeConcretePct(value) {
  if (!hasValue(value)) return null;
  let parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return { value: null, warnings: ['invalid_trenching_concrete_pct'] };
  if (parsed > 1) parsed /= 100;
  if (parsed > SPECIALTY.trenching.concretePctCap) {
    return {
      value: SPECIALTY.trenching.concretePctCap,
      warnings: ['concrete_pct_clamped'],
    };
  }
  return { value: parsed, warnings: [] };
}

function resolveFeatureConcretePct(property = {}) {
  const f = property.features || {};
  let concretePct = SPECIALTY.trenching.concretePctBase;
  if (f.poolCage) concretePct = SPECIALTY.trenching.concretePctCage;
  else if (f.pool) concretePct = SPECIALTY.trenching.concretePctPool;
  return Math.min(concretePct, SPECIALTY.trenching.concretePctCap);
}

function resolveTrenchingMeasurements(property = {}, options = {}) {
  const perimeterResolution = resolvePropertyPerimeter(property, options);
  const warnings = [...perimeterResolution.warnings];
  const manualReviewReasons = [...perimeterResolution.manualReviewReasons];

  if (perimeterResolution.value === null) {
    return {
      perimeter: null,
      perimeterSource: perimeterResolution.source,
      perimeterWasManualOverride: perimeterResolution.wasManualOverride,
      concretePct: null,
      concretePctSource: 'missing',
      concreteLF: null,
      concreteLFSource: 'missing',
      dirtLF: null,
      dirtLFSource: 'missing',
      measurementWarnings: uniqueList(warnings),
      requiresMeasurement: true,
      requiresManualReview: true,
      manualReviewReasons: uniqueList(manualReviewReasons),
    };
  }

  const perimeter = perimeterResolution.value;
  const manualConcreteLF = collectManualOverride(options, ['concreteLF', 'concreteLf', 'concreteSlabLF', 'slabDrillLF']);
  const manualDirtLF = collectManualOverride(options, ['dirtLF', 'dirtLf']);
  const manualConcretePct = collectManualOverride(options, ['concretePct', 'concretePercentage']);
  let concreteLF = null;
  let concreteLFSource = 'missing';
  let dirtLF = null;
  let dirtLFSource = 'missing';
  let concretePct = null;
  let concretePctSource = 'missing';
  let invalidConcreteLF = false;
  let invalidDirtLF = false;

  if (hasValue(manualConcreteLF)) {
    const parsedConcreteLF = parseNonNegativeMeasurement(manualConcreteLF);
    if (parsedConcreteLF === null) {
      warnings.push('invalid_trenching_concrete_lf');
      manualReviewReasons.push('invalid_trenching_concrete_lf');
      invalidConcreteLF = true;
    } else if (parsedConcreteLF > perimeter) {
      warnings.push('concrete_lf_exceeds_perimeter');
      manualReviewReasons.push('concrete_lf_exceeds_perimeter');
      invalidConcreteLF = true;
      concreteLF = parsedConcreteLF;
      concreteLFSource = 'manual_override';
    } else {
      concreteLF = parsedConcreteLF;
      concreteLFSource = 'manual_override';
      concretePct = roundRatio(concreteLF / perimeter);
      concretePctSource = 'manual_override';
      dirtLF = Math.max(0, Math.round(perimeter - concreteLF));
      dirtLFSource = 'derived_from_perimeter_minus_concrete_lf';
      warnings.push('concrete_lf_manual_override_used');
      manualReviewReasons.push('concrete_lf_manual_override_used');
    }
  }

  if (!invalidConcreteLF && concreteLF === null && hasValue(manualDirtLF)) {
    const parsedDirtLF = parseNonNegativeMeasurement(manualDirtLF);
    if (parsedDirtLF === null || parsedDirtLF > perimeter) {
      warnings.push('invalid_trenching_dirt_lf');
      manualReviewReasons.push('invalid_trenching_dirt_lf');
      invalidDirtLF = true;
    } else {
      dirtLF = parsedDirtLF;
      dirtLFSource = 'manual_override';
      concreteLF = Math.max(0, Math.round(perimeter - dirtLF));
      concreteLFSource = 'derived_from_perimeter_minus_dirt_lf';
      concretePct = roundRatio(concreteLF / perimeter);
      concretePctSource = 'derived_from_dirt_lf';
      warnings.push('termite_measurement_manual_override_used');
      manualReviewReasons.push('termite_measurement_manual_override_used');
    }
  }

  if (!invalidConcreteLF && !invalidDirtLF && hasValue(manualConcreteLF) && hasValue(manualDirtLF)) {
    const parsedConcreteLF = parseNonNegativeMeasurement(manualConcreteLF);
    const parsedDirtLF = parseNonNegativeMeasurement(manualDirtLF);
    if (parsedConcreteLF !== null && parsedDirtLF !== null && Math.abs((parsedConcreteLF + parsedDirtLF) - perimeter) > 5) {
      warnings.push('trenching_lf_sum_mismatch');
      manualReviewReasons.push('trenching_lf_sum_mismatch');
    }
  }

  if (!invalidConcreteLF && !invalidDirtLF && concreteLF === null) {
    const normalizedPct = normalizeConcretePct(manualConcretePct);
    if (normalizedPct && normalizedPct.value !== null) {
      concretePct = normalizedPct.value;
      concretePctSource = 'manual_override';
      warnings.push(...normalizedPct.warnings, 'termite_measurement_manual_override_used');
      manualReviewReasons.push(...normalizedPct.warnings, 'termite_measurement_manual_override_used');
    } else if (normalizedPct && normalizedPct.value === null) {
      warnings.push(...normalizedPct.warnings);
      manualReviewReasons.push(...normalizedPct.warnings);
      concretePct = resolveFeatureConcretePct(property);
      concretePctSource = 'feature_estimate';
    } else {
      concretePct = resolveFeatureConcretePct(property);
      concretePctSource = 'feature_estimate';
    }
    concretePct = roundRatio(concretePct);
    concreteLF = Math.round(perimeter * concretePct);
    concreteLFSource = concretePctSource === 'manual_override' ? 'derived_from_manual_pct' : 'feature_estimate';
    dirtLF = Math.round(perimeter * (1 - concretePct));
    dirtLFSource = concretePctSource === 'manual_override' ? 'derived_from_manual_pct' : 'feature_estimate';
  }

  const requiresMeasurement = invalidConcreteLF || invalidDirtLF || perimeterResolution.requiresMeasurement;
  const requiresManualReview = requiresMeasurement || warnings.length > 0 || perimeterResolution.requiresManualReview;
  return {
    perimeter,
    perimeterSource: perimeterResolution.source,
    perimeterWasManualOverride: perimeterResolution.wasManualOverride,
    concretePct,
    concretePctSource,
    concreteLF,
    concreteLFSource,
    dirtLF,
    dirtLFSource,
    measurementWarnings: uniqueList(warnings),
    requiresMeasurement,
    requiresManualReview,
    manualReviewReasons: uniqueList(manualReviewReasons),
  };
}

function resolveBoraCareSqFt(input, options = {}) {
  if (typeof input !== 'object' && hasValue(input)) {
    const parsed = parsePositiveMeasurement(input);
    if (parsed !== null) {
      return {
        value: parsed,
        source: 'direct_argument',
        wasDefaulted: false,
        wasManualOverride: false,
        requiresMeasurement: false,
        requiresManualReview: false,
        manualReviewReasons: [],
        warnings: [],
      };
    }
    return {
      value: null,
      source: 'direct_argument',
      wasDefaulted: false,
      wasManualOverride: false,
      requiresMeasurement: true,
      requiresManualReview: true,
      manualReviewReasons: ['invalid_boracare_attic_sqft'],
      warnings: ['invalid_boracare_attic_sqft'],
    };
  }
  const property = input && typeof input === 'object' ? input : {};
  const manualValue = collectManualOverride(options, ['atticSqFt', 'atticAreaSqFt', 'rawWoodSqFt', 'woodTreatmentSqFt']);
  return resolvePositiveMeasurement({
    manualValue,
    missingReason: 'missing_boracare_attic_sqft',
    invalidReason: 'invalid_boracare_attic_sqft',
    propertySources: [
      ['property_attic_sqft', property.atticSqFt],
      ['property_attic_sqft', property.atticAreaSqFt],
      ['property_alias', property.rawWoodSqFt],
      ['property_alias', property.woodTreatmentSqFt],
    ],
  });
}

// Surface treatment is measured by linear feet of an accessible run (wall,
// foundation, framing, block), converted to treatable area via surface height
// (linear ft × height). The result is folded into the BoraCare area so
// coverage/labor/margin math is unchanged. Returns surfaceSqFt 0 (and no
// warnings) when no surface input is present — surface treatment is optional.
// Legacy `wall*` aliases are still accepted on input for back-compat.
function resolveBoraCareSurfaceSqFt(input, options = {}) {
  const property = input && typeof input === 'object' ? input : {};
  const linearRaw = collectManualOverride(options, ['surfaceLinearFt', 'boraCareSurfaceLinearFt', 'surfaceLinealFt', 'surfaceLF', 'wallLinearFt', 'boraCareWallLinearFt', 'wallLinealFt', 'wallLF'])
    ?? (hasValue(property.surfaceLinearFt) ? property.surfaceLinearFt : undefined)
    ?? (hasValue(property.boraCareSurfaceLinearFt) ? property.boraCareSurfaceLinearFt : undefined)
    ?? (hasValue(property.wallLinearFt) ? property.wallLinearFt : undefined)
    ?? (hasValue(property.boraCareWallLinearFt) ? property.boraCareWallLinearFt : undefined);

  if (!hasValue(linearRaw)) {
    return { surfaceSqFt: 0, surfaceLinearFt: null, surfaceHeightFt: null, source: 'none', warnings: [], invalid: false, heightInvalid: false };
  }

  const linear = parsePositiveMeasurement(linearRaw);
  if (linear === null) {
    return {
      surfaceSqFt: 0,
      surfaceLinearFt: null,
      surfaceHeightFt: null,
      source: 'invalid',
      warnings: ['invalid_boracare_surface_linear_ft'],
      invalid: true,
      heightInvalid: false,
    };
  }

  const heightRaw = collectManualOverride(options, ['surfaceHeightFt', 'boraCareSurfaceHeightFt', 'wallHeightFt', 'boraCareWallHeightFt'])
    ?? (hasValue(property.surfaceHeightFt) ? property.surfaceHeightFt : undefined)
    ?? (hasValue(property.boraCareSurfaceHeightFt) ? property.boraCareSurfaceHeightFt : undefined)
    ?? (hasValue(property.wallHeightFt) ? property.wallHeightFt : undefined)
    ?? (hasValue(property.boraCareWallHeightFt) ? property.boraCareWallHeightFt : undefined);

  const warnings = [];
  let heightInvalid = false;
  let height = parsePositiveMeasurement(heightRaw);
  if (height === null) {
    // A provided-but-invalid height (0, negative, non-numeric) defaults to 8 ft
    // but is flagged for review so the bad measurement is not silently priced.
    if (hasValue(heightRaw)) {
      warnings.push('invalid_boracare_surface_height_defaulted');
      heightInvalid = true;
    }
    height = SPECIALTY.boraCare.defaultSurfaceHeightFt;
  }

  return {
    surfaceSqFt: linear * height,
    surfaceLinearFt: linear,
    surfaceHeightFt: height,
    source: 'surface_linear_ft',
    warnings,
    invalid: false,
    heightInvalid,
  };
}

function resolvePreSlabSqFt(input, options = {}) {
  if (typeof input !== 'object' && hasValue(input)) {
    const parsed = parsePositiveMeasurement(input);
    if (parsed !== null) {
      return {
        value: parsed,
        source: 'direct_argument',
        wasDefaulted: false,
        wasManualOverride: false,
        requiresMeasurement: false,
        requiresManualReview: false,
        manualReviewReasons: [],
        warnings: [],
      };
    }
    return {
      value: null,
      source: 'direct_argument',
      wasDefaulted: false,
      wasManualOverride: false,
      requiresMeasurement: true,
      requiresManualReview: true,
      manualReviewReasons: ['invalid_pre_slab_sqft'],
      warnings: ['invalid_pre_slab_sqft'],
    };
  }
  const property = input && typeof input === 'object' ? input : {};
  const manualValue = collectManualOverride(options, ['slabSqFt', 'foundationSqFt', 'buildingSlabSqFt', 'newConstructionSlabSqFt']);
  return resolvePositiveMeasurement({
    manualValue,
    missingReason: 'missing_pre_slab_sqft',
    invalidReason: 'invalid_pre_slab_sqft',
    propertySources: [
      ['property_slab_sqft', property.slabSqFt],
      ['property_alias', property.foundationSqFt],
      ['property_alias', property.buildingSlabSqFt],
      ['property_alias', property.newConstructionSlabSqFt],
    ],
  });
}

function normalizePreSlabVolumeDiscount(value) {
  const requestedVolumeDiscount = value;
  const raw = normalizeToken(value || 'none');
  const aliases = {
    none: 'none',
    no_discount: 'none',
    '5': '5plus',
    '5plus': '5plus',
    '5_plus': '5plus',
    '5+': '5plus',
    five_plus: '5plus',
    fiveplus: '5plus',
    '10': '10plus',
    '10plus': '10plus',
    '10_plus': '10plus',
    '10+': '10plus',
    ten_plus: '10plus',
    tenplus: '10plus',
  };
  const volumeDiscount = aliases[raw] || 'none';
  return {
    requestedVolumeDiscount,
    volumeDiscount,
    warnings: raw && !aliases[raw] ? ['invalid_pre_slab_volume_discount_defaulted_to_none'] : [],
  };
}

function normalizePreSlabWarranty(value) {
  const requestedWarrantyTier = value;
  const raw = normalizeToken(value || 'basic');
  const aliases = {
    none: 'none',
    no: 'none',
    no_warranty: 'none',
    basic: 'basic',
    basic_1yr: 'basic',
    basic_1_year: 'basic',
    one_year: 'basic',
    one_year_included: 'basic',
    included: 'basic',
    extended: 'extended',
    extended_5yr: 'extended',
    extended_5_year: 'extended',
    five_year: 'extended',
    five_year_extended: 'extended',
    '5yr': 'extended',
    '5_year': 'extended',
  };
  const warrantyTier = aliases[raw] || 'basic';
  const labels = {
    none: 'No warranty',
    basic: 'Basic 1-yr warranty',
    extended: 'Extended 5-yr warranty',
  };
  return {
    requestedWarrantyTier,
    warrantyTier,
    warrantyLabel: labels[warrantyTier],
    warnings: raw && !aliases[raw] ? ['invalid_pre_slab_warranty_defaulted_to_basic'] : [],
  };
}

function normalizePreSlabJobContext(value, volumeDiscount = 'none') {
  const requestedJobContext = value;
  const raw = normalizeToken(value || '');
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
  const jobContext = aliases[raw] || (
    volumeDiscount === '5plus' || volumeDiscount === '10plus' ? 'builderBatch' : 'standalone'
  );
  return {
    requestedJobContext,
    jobContext,
    warnings: raw && !aliases[raw] ? ['invalid_pre_slab_job_context_defaulted'] : [],
  };
}

function lookupPreSlabMinimum(slabSqFt, jobContext) {
  const cfg = SPECIALTY.preSlabTermiticide || {};
  const minimums = cfg.minimums || {};
  const tiers = minimums[jobContext] || minimums.standalone || [{ maxSqFt: Infinity, floor: 600 }];
  const tier = tiers.find(row => Number(slabSqFt) <= Number(row.maxSqFt)) || tiers[tiers.length - 1];
  const labels = {
    standalone: 'Standalone one-off job',
    builderBatch: 'Builder batch / same site',
    sameTripAddOn: 'Same-trip add-on',
  };
  return {
    floor: Number(tier.floor) || 0,
    maxSqFt: tier.maxSqFt,
    basis: `${labels[jobContext] || labels.standalone}, ${Number(tier.maxSqFt) === Infinity ? 'over 1,250' : `up to ${tier.maxSqFt}`} sqft`,
  };
}

function normalizePreSlabTermiticideProduct(value, options = {}) {
  const cfg = SPECIALTY.preSlabTermiticide || {};
  const requestedProductKey = value;
  const defaultProductKey = cfg.defaultProductKey || 'termidor_sc';
  if (!hasValue(value)) {
    return {
      requestedProductKey,
      productKey: defaultProductKey,
      warnings: [],
      requiresManualReview: false,
      manualReviewReasons: [],
    };
  }

  const raw = normalizeToken(value).replace(/\//g, '_').replace(/_+/g, '_');
  const aliases = {
    termidor: 'termidor_sc',
    termidor_sc: 'termidor_sc',
    taurus: 'taurus_sc',
    taurus_sc: 'taurus_sc',
    bifen: 'bifen_it',
    bifen_it: 'bifen_it',
    bifen_i_t: 'bifen_it',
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
  if (options.legacyPayload || options.allowIngredientAliases) {
    aliases.fipronil = 'termidor_sc';
    aliases.bifenthrin = 'bifen_it';
  }
  const productKey = aliases[raw];
  if (productKey && cfg.products?.[productKey]) {
    return {
      requestedProductKey,
      productKey,
      warnings: [],
      requiresManualReview: false,
      manualReviewReasons: [],
    };
  }

  const warning = options.legacyPayload
    ? 'unknown_legacy_pre_slab_product_defaulted_to_termidor_sc'
    : 'unknown_pre_slab_termiticide_product_requires_review';
  return {
    requestedProductKey,
    productKey: defaultProductKey,
    warnings: [warning],
    requiresManualReview: !options.legacyPayload,
    manualReviewReasons: options.legacyPayload ? [] : ['invalid_pre_slab_termiticide_product'],
  };
}

function optionPositiveNumber(options = {}, key, fallback) {
  const parsed = positiveFiniteNumber(options[key]);
  return parsed !== null ? parsed : fallback;
}

function optionNonNegativeNumber(options = {}, key, fallback) {
  if (!hasValue(options[key])) return fallback;
  const parsed = Number(options[key]);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function optionBooleanTrue(value) {
  return value === true || value === 'true' || value === 'TRUE' || value === 'YES' || value === 'yes';
}

// Size basis of the whole-home services (bed bug treatment, rodent guarantee). 'total_living_area' is the live rule (owner
// 2026-11-26 "whole home"; the cockroach treatment went back to the ground-floor footprint, owner 2026-11-27). 'ground_floor'
// is the rule before it (living area / stories), kept ONLY so a stored estimate quoted that way replays at the price it was
// sent at (property.wholeHomeSizingLegacy, set by the engine from the estimate's own stamp: estimate-floor-signal-replay.js
// savedLegacyWholeHomeSizingSignal), and for a COMMERCIAL building
// (property.wholeHomeSizingCommercial, the engine's own commercial verdict): the whole-home rule is for homes, and a commercial
// caller sends a measured building footprint beside a placeholder homeSqFt, so a commercial line keeps the footprint path exactly.
const HOME_SIZE_BASIS_TOTAL = 'total_living_area';
const HOME_SIZE_BASIS_GROUND_FLOOR = 'ground_floor';
const HOME_SIZE_UNCLEAR_WARNING = 'Home size may be ground floor only: confirm total living area before sending.';
const wholeHomeBasisOf = (property) => (property && (property.wholeHomeSizingLegacy === true || property.wholeHomeSizingCommercial === true)
  ? HOME_SIZE_BASIS_GROUND_FLOOR
  : HOME_SIZE_BASIS_TOTAL);

function resolvePestFootprint(property = {}, options = {}) {
  const fallback = positiveFiniteNumber(options.fallback) || 2000;
  const manualReviewReasons = [];
  const warnings = [];
  const aliases = [
    ['footprint', property.footprint, positiveFiniteNumber],
    ['footprintSqFt', property.footprintSqFt, positiveFiniteNumber],
    ['homeSqFt', property.homeSqFt, value => livingAreaToFootprint(value, property.stories)],
    ['buildingSqFt', property.buildingSqFt, positiveFiniteNumber],
    ['livingAreaSqFt', property.livingAreaSqFt, value => livingAreaToFootprint(value, property.stories)],
  ];
  // footprintUnknown: the lookup explicitly refused to claim a ground-floor
  // footprint (association aggregate with an unknown story count) — only the
  // EXPLICIT footprint aliases may price. The derived aliases would divide
  // the summed living area by a DEFAULTED story count and fabricate a 100k+
  // sf "slab" (buildingSqFt carries the same summed-interior ambiguity), but
  // an explicit measured footprint — e.g. the rep's termite measurement
  // injected as property.footprint/footprintSqFt — is exactly the field
  // measurement this flag asks for and must win (codex P1 r7 #2721).
  const EXPLICIT_FOOTPRINT_SOURCES = new Set(['footprint', 'footprintSqFt']);

  for (const [source, value, parser] of aliases) {
    if (property.footprintUnknown === true && !EXPLICIT_FOOTPRINT_SOURCES.has(source)) continue;
    const parsed = parser(value);
    if (parsed !== null) {
      return {
        footprint: parsed,
        // A condo's living area is not a building the technician walks around, nor is a home's over an assumed single floor.
        groundSqFt: /condo/i.test(property.propertyType) || ((property.storiesAssumed || property.storiesSource === 'default') && parsed === Number(property.homeSqFt)) ? null : parsed,
        source,
        wasDefaulted: false,
        requiresManualReview: false,
        manualReviewReasons,
        warnings,
      };
    }
  }

  // No explicit measurement under footprintUnknown — take the defaulted /
  // manual-review path, which commercial pest (and its mirrors) turns into a
  // quote-required line until a real building size is measured (codex P1
  // #2721).
  if (property.footprintUnknown === true) {
    manualReviewReasons.push('footprint_unknown_field_measurement_required');
    warnings.push('footprint_unknown_field_measurement_required');
    return {
      footprint: fallback,
      source: 'footprint_unknown_fallback',
      wasDefaulted: true,
      requiresManualReview: true,
      manualReviewReasons,
      warnings,
    };
  }

  const hadInvalidFootprint = aliases.some(([, value]) => hasValue(value));
  const reason = hadInvalidFootprint
    ? 'invalid_or_zero_pest_footprint'
    : 'missing_pest_footprint_fallback';
  manualReviewReasons.push(reason);
  warnings.push(reason);

  return {
    footprint: fallback,
    source: hadInvalidFootprint ? 'invalid_or_zero_footprint_fallback' : 'fallback_2000',
    wasDefaulted: true,
    requiresManualReview: true,
    manualReviewReasons,
    warnings,
  };
}

function normalizePestFrequency(value) {
  const requestedFrequency = value;
  const raw = normalizeToken(value);
  const aliases = {
    qtr: 'quarterly',
    quarter: 'quarterly',
    quarterly: 'quarterly',
    bi_monthly: 'bimonthly',
    bimonthly: 'bimonthly',
    every_other_month: 'bimonthly',
    monthly: 'monthly',
  };
  const frequency = aliases[raw] || 'quarterly';
  const frequencyWasDefaulted = raw ? !aliases[raw] : true;
  const frequencyWarnings = raw && !aliases[raw]
    ? ['invalid_pest_frequency_defaulted_to_quarterly']
    : [];
  return {
    requestedFrequency,
    frequency,
    frequencyWasDefaulted,
    frequencyWarnings,
    frequencySource: frequencyWasDefaulted ? 'defaulted' : 'requested',
  };
}

function normalizePestPricingVersion(value) {
  const requestedPricingVersion = value;
  const raw = normalizeToken(value);
  const allowed = { v1: 'v1', v2: 'v2' };
  const pricingVersion = allowed[raw] || 'v2';
  const pricingVersionWasDefaulted = raw ? !allowed[raw] : true;
  const pricingVersionWarnings = raw && !allowed[raw]
    ? ['invalid_pest_pricing_version_defaulted_to_v2']
    : [];
  return {
    requestedPricingVersion,
    pricingVersion,
    pricingVersionWasDefaulted,
    pricingVersionWarnings,
    pricingVersionSource: pricingVersionWasDefaulted ? 'defaulted' : 'requested',
  };
}

function normalizeRoachType(value) {
  const requestedRoachType = value;
  const raw = normalizeToken(value);
  const aliases = {
    none: 'none',
    no: 'none',
    false: 'none',
    regular: 'regular',
    palmetto: 'regular',
    american: 'regular',
    smoky: 'regular',
    smoky_brown: 'regular',
    australian: 'regular',
    florida_woods: 'regular',
    native: 'regular',
    roach: 'regular',
    cockroach: 'regular',
    german: 'german',
    kitchen: 'german',
    small_indoor: 'german',
    german_roach: 'german',
    german_cockroach: 'german',
  };
  const roachType = aliases[raw] || 'none';
  const roachTypeWasDefaulted = raw ? !aliases[raw] : true;
  const roachWarnings = raw && !aliases[raw]
    ? ['invalid_roach_type_defaulted_to_none']
    : [];
  return {
    requestedRoachType,
    roachType,
    roachTypeWasDefaulted,
    roachWarnings,
  };
}

function normalizeRoachSeverity(value) {
  const raw = normalizeToken(value);
  const aliases = {
    light: 'light',
    low: 'light',
    moderate: 'moderate',
    medium: 'moderate',
    heavy: 'heavy',
    high: 'heavy',
    severe: 'severe',
  };
  if (!raw) return { severity: null, warnings: [] };
  const severity = aliases[raw] || null;
  return {
    severity,
    warnings: severity ? [] : ['invalid_roach_severity_ignored'],
  };
}

function normalizePestDensity(value, field = 'density') {
  const raw = normalizeToken(value);
  const aliases = {
    none: 'none',
    no: 'none',
    light: 'light',
    low: 'light',
    sparse: 'light',
    moderate: 'moderate',
    medium: 'moderate',
    med: 'moderate',
    standard: 'moderate',
    heavy: 'heavy',
    high: 'heavy',
    dense: 'heavy',
  };
  const density = aliases[raw] || 'moderate';
  const defaulted = raw ? !aliases[raw] : false;
  const warning = field === 'trees'
    ? 'invalid_tree_density_defaulted_to_moderate'
    : field === 'shrubs'
      ? 'invalid_shrub_density_defaulted_to_moderate'
      : 'invalid_pest_density_defaulted_to_moderate';
  return {
    requested: value,
    value: density,
    wasDefaulted: defaulted,
    warnings: defaulted ? [warning] : [],
  };
}

function normalizePestComplexity(value) {
  const raw = normalizeToken(value);
  const aliases = {
    simple: 'simple',
    easy: 'simple',
    low: 'simple',
    moderate: 'moderate',
    medium: 'moderate',
    med: 'moderate',
    standard: 'moderate',
    normal: 'moderate',
    complex: 'complex',
    high: 'complex',
    heavy: 'complex',
  };
  const complexity = aliases[raw] || 'moderate';
  const defaulted = raw ? !aliases[raw] : false;
  return {
    requested: value,
    value: complexity,
    wasDefaulted: defaulted,
    warnings: defaulted ? ['invalid_pest_complexity_defaulted_to_moderate'] : [],
  };
}

function normalizePestPropertyType(value) {
  const requestedPropertyType = value;
  const raw = normalizeToken(value);
  const aliases = {
    single_family: 'single_family',
    singlefamily: 'single_family',
    townhouse_end: 'townhome_end',
    townhome_end: 'townhome_end',
    townhome_interior: 'townhome_interior',
    townhouse_interior: 'townhome_interior',
    duplex: 'duplex',
    condo_ground: 'condo_ground',
    ground_condo: 'condo_ground',
    condo_upper: 'condo_upper',
    upper_condo: 'condo_upper',
  };
  const propertyType = aliases[raw] || 'single_family';
  const propertyTypeWasDefaulted = raw ? !aliases[raw] : true;
  return {
    requestedPropertyType,
    propertyType,
    propertyTypeWasDefaulted,
    propertyTypeWarnings: raw && !aliases[raw]
      ? ['invalid_property_type_defaulted_to_single_family']
      : [],
  };
}

function normalizePestFeatures(features = {}) {
  const shrubs = normalizePestDensity(features.shrubs, 'shrubs');
  const trees = normalizePestDensity(features.trees, 'trees');
  const complexity = normalizePestComplexity(features.complexity);
  const featureWarnings = uniqueList([
    ...shrubs.warnings,
    ...trees.warnings,
    ...complexity.warnings,
  ]);

  return {
    normalizedFeatures: {
      ...features,
      shrubs: shrubs.value,
      trees: trees.value,
      complexity: complexity.value,
    },
    featureWarnings,
    featureNormalization: {
      shrubs,
      trees,
      complexity,
    },
  };
}

function normalizePestAgeAdjustment(value) {
  if (!hasValue(value)) {
    return { pestAgeAdj: 0, pestAgeAdjWarnings: [] };
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return {
      pestAgeAdj: 0,
      pestAgeAdjWarnings: ['invalid_pest_age_adjustment_defaulted_to_zero'],
    };
  }
  const clamped = Math.max(-50, Math.min(75, parsed));
  return {
    pestAgeAdj: clamped,
    pestAgeAdjWarnings: clamped !== parsed ? ['pest_age_adjustment_clamped'] : [],
  };
}

function normalizePoolCageSize(value, hasPoolCage = false) {
  const raw = String(value || '').trim().toLowerCase();
  if (['small', 'medium', 'large', 'oversized'].includes(raw)) return raw;
  return hasPoolCage ? 'medium' : 'none';
}

function resolvePoolCagePricing(features = {}) {
  const hasPoolCage = !!features.poolCage;
  const rawSize = String(features.poolCageSize || '').trim().toLowerCase();
  if (!hasPoolCage) {
    return {
      adjustment: 0,
      poolCageSize: 'none',
      poolCageSizeSource: 'none',
      poolCageSizeInferred: false,
      warnings: [],
    };
  }
  const size = ['small', 'medium', 'large', 'oversized'].includes(rawSize) ? rawSize : null;
  if (!size) {
    return {
      adjustment: PEST.additionalAdjustments.poolCage || 0,
      poolCageSize: null,
      poolCageSizeSource: rawSize ? 'invalid' : 'missing',
      poolCageSizeInferred: true,
      warnings: ['pool_cage_size_missing_default_adjustment_used'],
    };
  }
  const key = {
    small: 'poolCageSmall',
    medium: 'poolCageMedium',
    large: 'poolCageLarge',
    oversized: 'poolCageOversized',
  }[size];
  return {
    adjustment: PEST.additionalAdjustments[key] ?? PEST.additionalAdjustments.poolCage,
    poolCageSize: size,
    poolCageSizeSource: 'explicit',
    poolCageSizeInferred: false,
    warnings: [],
  };
}

function poolCageAdjustment(features = {}) {
  return resolvePoolCagePricing(features).adjustment;
}

function hasAttachedGarageForPest(property = {}) {
  return !!(property.attachedGarage || property.features?.attachedGarage);
}

function mapPestProductionReason(reason) {
  return {
    stories_estimated: 'pest_production_stories_default_or_estimated',
    pool_cage_size_inferred: 'pest_pool_cage_size_inferred',
    large_lot: 'pest_large_lot_manual_review',
    very_large_lot: 'pest_low_confidence_large_lot',
    large_pool_cage: 'pest_large_or_oversized_pool_cage',
    oversized_pool_cage: 'pest_large_or_oversized_pool_cage',
    complex_heavy_vegetation: 'pest_complex_heavy_landscape',
    multiple_outbuildings: 'pest_multiple_outbuildings',
    estimated_service_time_45_plus: 'pest_estimated_minutes_above_manual_review_threshold',
    estimated_service_time_60_plus: 'pest_estimated_minutes_above_low_confidence_threshold',
  }[reason] || reason;
}

function combineManualReviewMetadata(...groups) {
  return uniqueList(groups.flatMap(group => group || []));
}

function confidenceRank(confidence) {
  return { high: 0, medium: 1, low: 2 }[confidence] ?? 0;
}

function lowerConfidence(a, b) {
  return confidenceRank(a) >= confidenceRank(b) ? a : b;
}

function calculatePestProductionDiagnostics(property) {
  const cfg = PEST.productionDiagnostics || {};
  const f = property.features || {};
  const footprint = Number(property.footprint) || 0;
  const lotSqFt = Number(property.lotSqFt) || 0;
  const homeSqFt = Number(property.homeSqFt) || 0;
  const storiesSource = String(property.storiesSource || '').toLowerCase();
  const poolCageSize = normalizePoolCageSize(f.poolCageSize, !!f.poolCage);
  const rawPoolCageSize = String(f.poolCageSize || '').trim().toLowerCase();
  const poolCageSizeInferred = !!f.poolCage && !['small', 'medium', 'large', 'oversized'].includes(rawPoolCageSize);
  const round1 = value => Math.round(value * 10) / 10;
  const outbuildingCount = Math.max(0, Math.floor(Number(property.outbuildingCount) || 0));

  const breakdown = {
    baseStop: cfg.baseStopMinutes || 20,
    footprint: round1(interpolate(footprint, cfg.footprintMinutes || [], 'sqft', 'minutes')),
    lot: round1(interpolate(lotSqFt, cfg.lotMinutes || [], 'sqft', 'minutes')),
    poolCage: f.poolCage ? (cfg.poolCageMinutes?.[poolCageSize] || 0) : 0,
    pool: !f.poolCage && f.pool ? (cfg.poolNoCageMinutes || 0) : 0,
    shrubs: cfg.shrubMinutes?.[f.shrubs] || 0,
    complexity: cfg.complexityMinutes?.[f.complexity] || 0,
    nearWater: f.nearWater ? (cfg.nearWaterMinutes || 0) : 0,
    attachedGarage: hasAttachedGarageForPest(property) ? (cfg.attachedGarageMinutes || 0) : 0,
    outbuildings: outbuildingCount * (cfg.outbuildingMinutes || 0),
  };

  const estimatedMinutes = Math.max(10, round1(Object.values(breakdown).reduce((sum, n) => sum + (Number(n) || 0), 0)));
  const manualReviewReasons = [];
  const lowConfidenceReasons = [];

  if (!homeSqFt || !footprint) lowConfidenceReasons.push('missing_home_sqft');
  if (storiesSource === 'default' || storiesSource === 'estimated') manualReviewReasons.push('stories_estimated');
  if (poolCageSizeInferred) manualReviewReasons.push('pool_cage_size_inferred');
  // Owner rulings 2026-11-27 & 2026-12-15: lot size, estimated service minutes (45+/60+ min),
  // and confirmed measured large pool cages (+$12 under the two-size rule) are informational
  // production diagnostics only — never force manualReview or lowConfidence. Legacy oversized
  // cages, unmeasured/inferred cages (pool_cage_size_inferred above), and conflicting/missing
  // saved seed evidence (poolCageReview) still stay held.
  if (poolCageSize === 'oversized') lowConfidenceReasons.push('oversized_pool_cage');
  else if (f.poolCage && f.poolCageReview === true) manualReviewReasons.push('large_pool_cage');
  // Tree density is excluded from pest entirely (owner directive 2026-07-30,
  // extending the 2026-07-16 price retirement to production diagnostics) —
  // only shrubs trigger the heavy-vegetation review flag now.
  if (f.complexity === 'complex' && f.shrubs === 'heavy') manualReviewReasons.push('complex_heavy_vegetation');
  if (outbuildingCount >= 2) manualReviewReasons.push('multiple_outbuildings');

  const reviewReasons = [...new Set([...lowConfidenceReasons, ...manualReviewReasons])];
  const pricingConfidence = lowConfidenceReasons.length ? 'low' : manualReviewReasons.length ? 'medium' : 'high';

  return {
    estimatedMinutes,
    breakdown,
    poolCageSize,
    poolCageSizeSource: f.poolCage ? (poolCageSizeInferred ? 'inferred' : 'explicit') : 'none',
    poolCageSizeInferred,
    pricingMode: 'shadow_only',
    pricingConfidence,
    confidence: pricingConfidence,
    manualReview: reviewReasons.length > 0,
    reviewReasons,
    manualReviewReasons: reviewReasons,
    lowConfidenceReasons,
  };
}

// ── Urgency multiplier helper (matches v2 applyOT — urgency only, ────
// not recurring-customer discount which is handled by discount-engine) ─
// The rush multipliers here stay the fixed numbers (1.25 / 1.50 soon, 1.50 / 2.00 urgent); they do NOT read the
// onetime_urgency Settings row, which only drives the one-time lawn and pest prices. The input is upper-cased so a
// lower-case 'urgent' is no longer silently routine (owner 2026-11-26). legacyCase: an estimate priced before this
// change keeps the case-sensitive match it was priced with (input.legacyPricingRules, estimate-engine.js).
function applyUrgency(price, urgency = 'ROUTINE', afterHours = false, legacyCase = false) {
  const key = legacyCase ? urgency : String(urgency || '').toUpperCase();
  let mult = 1.0;
  if (key === 'SOON') mult = afterHours ? 1.50 : 1.25;
  else if (key === 'URGENT') mult = afterHours ? 2.0 : 1.50;
  return Math.round(price * mult);
}

function getOneTimeUrgencyMultiplier({ urgency = 'NONE', afterHours = false } = {}) {
  const key = String(urgency || 'NONE').toUpperCase();
  const cfg = URGENCY[key] || URGENCY.NONE;
  return afterHours ? (cfg.afterHours || cfg.standard || 1) : (cfg.standard || 1);
}

function applyOneTimeRecurringCustomerDiscount(price, { isRecurringCustomer = false } = {}) {
  const rate = isRecurringCustomer ? WAVEGUARD.recurringCustomerOneTimePerk : 0;
  const discounted = Math.round(price * (1 - rate));
  return {
    price: discounted,
    rate,
    amount: Math.max(0, Math.round(price) - discounted),
  };
}

function applyOneTimeFloor(price, floor) {
  return Math.max(floor, price);
}

function normalizeMosquitoProgramSelection(value) {
  const requestedTier = value;
  if (value == null || String(value).trim() === '') {
    return { requestedTier, normalizedRequestedTier: null, warnings: [] };
  }
  const raw = String(value).trim().toLowerCase();
  const aliases = {
    seasonal9: 'seasonal9',
    monthly12: 'monthly12',
    seasonal: 'seasonal9',
    monthly: 'monthly12',
    residual_seasonal: 'seasonal9',
    scion_seasonal: 'seasonal9',
    upgraded_seasonal: 'seasonal9',
    upgrade_seasonal: 'seasonal9',
    residual_monthly: 'monthly12',
    scion_monthly: 'monthly12',
    scion: 'monthly12',
    upgraded: 'monthly12',
    upgrade: 'monthly12',
    bronze: 'seasonal9',
    silver: 'monthly12',
    gold: 'monthly12',
    platinum: 'monthly12',
  };
  return {
    requestedTier,
    normalizedRequestedTier: aliases[raw] || raw,
    warnings: [],
  };
}

function normalizeMosquitoProgramKey(value) {
  return normalizeMosquitoProgramSelection(value).normalizedRequestedTier;
}

function normalizeMosquitoWaterMultiplier(value) {
  if (value == null || value === '') {
    return {
      waterMultiplier: 1.0,
      waterMultiplierSource: 'default',
      warnings: [],
    };
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return {
      waterMultiplier: 1.0,
      waterMultiplierSource: 'defaulted_invalid',
      warnings: ['invalid_mosquito_water_multiplier_defaulted'],
    };
  }
  if (parsed < 1.0) {
    return {
      waterMultiplier: 1.0,
      waterMultiplierSource: 'defaulted_below_one',
      warnings: ['mosquito_water_multiplier_below_one_defaulted'],
    };
  }
  const upperBound = Number.isFinite(Number(MOSQUITO.pressureCap)) && Number(MOSQUITO.pressureCap) > 1
    ? Number(MOSQUITO.pressureCap)
    : 2.0;
  if (parsed > upperBound) {
    return {
      waterMultiplier: upperBound,
      waterMultiplierSource: 'clamped',
      warnings: ['mosquito_water_multiplier_clamped'],
    };
  }
  return {
    waterMultiplier: parsed,
    waterMultiplierSource: 'provided',
    warnings: [],
  };
}

function normalizeMosquitoAddOnCount(value, key) {
  if (value == null || value === '') return { count: 0, warnings: [] };
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return {
      count: 0,
      warnings: [`invalid_${key}_count_defaulted`],
    };
  }
  if (parsed < 0) {
    return {
      count: 0,
      warnings: [`negative_${key}_count_clamped`],
    };
  }
  const rounded = Math.round(parsed);
  return {
    count: rounded,
    warnings: Number.isInteger(parsed) ? [] : [`fractional_${key}_count_rounded`],
  };
}

// ============================================================
// PEST CONTROL
// ============================================================
// Per-visit cost model shared by the footprint pricer and the bedroom-band
// pricer — fully allocated (on-site + drive time + real house chemicals + callback reserve).
// Adds 7.8% callback reserve
// and indoor time/chemical cost when indoor service is selected (owner 2026-12-02 "all rec").
// `perimeterFt`, else `groundSqFt` (the home's ground floor) sets the minutes outside; without either (a condo) they are the flat ones.
const measuredHomeFeet = (property) => (property.perimeterSource === 'property_perimeter' && !property.unitScoped && !/condo/i.test(property.propertyType || '')
  ? property.perimeter : undefined);
function pestVisitCostModel({ roachType = 'none', frequency = 'quarterly', visitsPerYear = 4, annual = 0, indoor = false, groundSqFt, perimeterFt } = {}) {
  const { SERVICE_TIME_STANDARDS, recurringPestMinutes } = require('../scheduling/service-time-standards');
  // Real house chemical costs, the two-tank amounts service_product_usage holds since 2026-12-24 for a home 240 ft around:
  // Taurus SC 0.292 fl oz on quarterly visits only (4x/yr label cap); every visit takes Crosscheck 1.25 fl oz, Surfactant
  // 0.125 fl oz, Antapex 1 g and the sign kit. $2.26 quarterly, $1.94 otherwise.
  const chemCost = { bifenthrin: 0.302, taurus: 0.324, surfactant: 0.035, antapex: 0.281, signKit: 1.32 };
  const taurusPerVisit = frequency === 'quarterly' ? chemCost.taurus : 0;
  const baseMaterial = roachType === 'german'
    ? 15
    : roachType === 'regular'
      ? 10
      : roundMoney(chemCost.bifenthrin + taurusPerVisit + chemCost.surfactant + chemCost.antapex + chemCost.signKit);
  const materialPerVisit = roundMoney(baseMaterial + (indoor ? 4.00 : 0));
  const kind = { monthly: 'monthlyPest', bimonthly: 'biMonthlyPest' }[frequency] || 'quarterlyPest';
  const onSiteMin = (recurringPestMinutes(kind, { groundSqFt, perimeterFt }) ?? SERVICE_TIME_STANDARDS[kind].workMinutes) + (indoor ? 12 : 0);
  const onSiteLaborCost = GLOBAL.LABOR_RATE * onSiteMin / 60;
  const driveLaborCost = GLOBAL.LABOR_RATE * reportingDriveMinutes() / 60;
  const directServiceCost = onSiteLaborCost + materialPerVisit; // no drive
  const baseFullyAllocated = directServiceCost + driveLaborCost;
  const callbackReservePerVisit = baseFullyAllocated * 0.078; // 7.8% callback reserve
  const fullyAllocatedCost = baseFullyAllocated + callbackReservePerVisit;
  const annualCost = fullyAllocatedCost * visitsPerYear + GLOBAL.ADMIN_ANNUAL;
  const margin = annual > 0 ? (annual - annualCost) / annual : 0;
  return { materialPerVisit, onSiteLaborCost, driveLaborCost, directServiceCost, callbackReservePerVisit, fullyAllocatedCost, annualCost, margin };
}

function pricePestControl(property, options = {}) {
  options = sanitizePricerOptions('pest', options, property, deriveModifiers);
  const {
    frequency: requestedFrequencyInput = 'quarterly', roachType: requestedRoachTypeInput = 'none',
    // v2 cadence curve is the live default (owner directive 2026-07-23:
    // monthly at 0.70 underpriced the visit — cost only drops ~5 on-site
    // minutes at monthly cadence). Pass 'v1' explicitly to reprice legacy
    // estimates under the old curve.
    pricingVersion: requestedPricingVersionInput = 'v2',
    modifiers = {},
  } = options;

  // Post-discount floor arm + per-visit floor VALUE: caller overrides first
  // (saved-estimate replays — pre-push codex P0s, round 9/13 on #2827),
  // then the live DB-synced constants. The resolved value feeds BOTH the
  // list-price bottom (basePrice below) and the post-discount floor
  // metadata — a live pest_base.floor change must never re-price a saved
  // quote's replay in either place.
  const pestFloorArmedResolved = typeof options.pestProgramFloorArmed === 'boolean'
    ? options.pestProgramFloorArmed
    : PEST.enforceFloorPostDiscount === true;
  const pestFloorPerVisitResolved = (() => {
    const override = Number(options.pestProgramFloorPerVisit);
    if (Number.isFinite(override) && override > 0) return override;
    const live = Number(PEST.floor);
    return Number.isFinite(live) && live > 0 ? live : 0;
  })();

  const footprintResolution = resolvePestFootprint(property);
  const footprint = footprintResolution.footprint;
  const frequencyMeta = normalizePestFrequency(requestedFrequencyInput);
  const versionMeta = normalizePestPricingVersion(requestedPricingVersionInput);
  const roachMeta = normalizeRoachType(requestedRoachTypeInput);
  const propertyTypeMeta = normalizePestPropertyType(property.propertyType);
  const {
    normalizedFeatures,
    featureWarnings,
    featureNormalization,
  } = normalizePestFeatures(property.features || {});
  // Home age changes no NEW pest price (owner 2026-11-26): only a quote saved before the rule keeps the step it was sold with
  // (options.legacyOneTimePestBuffer, from the quote's own stamp).
  const pestAgeMeta = normalizePestAgeAdjustment(options.legacyOneTimePestBuffer === true ? modifiers.pestAgeAdj : 0);
  const poolCageMeta = resolvePoolCagePricing(normalizedFeatures);
  const attachedGarageAdj = hasAttachedGarageForPest({ ...property, features: normalizedFeatures })
    ? (PEST.additionalAdjustments.attachedGarage || 0)
    : 0;
  const useLargeHomeBrackets = resolvePestGateOption(options.pestLargeHomeBrackets, 'pestLargeHomeBracketsLive');
  const maxFootprintGuard = pestMaxFootprintMeta(footprint);
  const warningList = uniqueList([
    ...footprintResolution.warnings,
    ...frequencyMeta.frequencyWarnings,
    ...versionMeta.pricingVersionWarnings,
    ...roachMeta.roachWarnings,
    ...propertyTypeMeta.propertyTypeWarnings,
    ...featureWarnings,
    ...pestAgeMeta.pestAgeAdjWarnings,
    ...poolCageMeta.warnings,
    ...maxFootprintGuard.warnings,
  ]);
  const footprintAdj = pestFootprintAdjustment(
    footprint,
    effectivePestFootprintBrackets(PEST.footprintBrackets, useLargeHomeBrackets).map(b => [b.sqft, b.adj]),
    options.legacyPestAboveTable === true
  );

  let additionalAdj = 0;
  const f = normalizedFeatures;
  if (f.indoor) additionalAdj += PEST.additionalAdjustments.indoor;
  if (f.shrubs === 'heavy') additionalAdj += PEST.additionalAdjustments.shrubs_heavy;
  else if (f.shrubs === 'moderate') additionalAdj += PEST.additionalAdjustments.shrubs_moderate;
  else if (f.shrubs === 'light') additionalAdj += (PEST.additionalAdjustments.shrubs_light || 0);
  if (f.poolCage) additionalAdj += poolCageMeta.adjustment;
  else if (f.pool) additionalAdj += PEST.additionalAdjustments.poolNoCage;
  if (f.complexity === 'complex') additionalAdj += PEST.additionalAdjustments.complexity_complex;
  else if (f.complexity === 'moderate') additionalAdj += (PEST.additionalAdjustments.complexity_moderate || 0);
  else if (f.complexity === 'simple') additionalAdj += (PEST.additionalAdjustments.complexity_simple || 0);
  if (f.nearWater) additionalAdj += PEST.additionalAdjustments.nearWater;
  additionalAdj += attachedGarageAdj;

  const propAdj = PROPERTY_TYPE_ADJ[propertyTypeMeta.propertyType] || 0;
  const ageAdj = pestAgeMeta.pestAgeAdj;
  let basePrice = Math.max(pestFloorPerVisitResolved, PEST.base + Math.round(footprintAdj) + additionalAdj + propAdj + ageAdj);

  const roachMod = PEST.roachModifier[roachMeta.roachType] || 0;
  // Session 11a Step 2b-3: 2-decimal rounding matches v2 (pricing-engine-v2.js:743).
  const roachAddOn = Math.round(basePrice * roachMod * 100) / 100;

  const pricingVersion = versionMeta.pricingVersion;
  const frequency = frequencyMeta.frequency;
  const roachType = roachMeta.roachType;
  const freqDiscounts = pricingVersion === 'v2' ? PEST.frequencyDiscounts.v2 : PEST.frequencyDiscounts.v1;
  const freqMult = freqDiscounts[frequency] || 1.0;
  const visitsPerYear = PEST.frequencies[frequency] || 4;

  // 2-decimal rounding to match v2 (pricing-engine-v2.js:758). Prior integer
  // round was the source of $0.02/mo drift on bimonthly/monthly cadences vs
  // v2's live output.
  const perApp = Math.round((basePrice * freqMult + roachAddOn) * 100) / 100;
  const annual = Math.round(perApp * visitsPerYear * 100) / 100;
  const monthly = Math.round(annual / 12 * 100) / 100;

  // Cost estimate — fully allocated (on-site + drive time + real house chemicals + 7.8% callback reserve)
  const {
    materialPerVisit, onSiteLaborCost, driveLaborCost, directServiceCost,
    callbackReservePerVisit, fullyAllocatedCost, annualCost, margin,
  } = pestVisitCostModel({ roachType, frequency, visitsPerYear, annual, indoor: Boolean(normalizedFeatures.indoor), groundSqFt: footprintResolution.groundSqFt, perimeterFt: measuredHomeFeet(property) });

  // ── Tier array: quarterly / bimonthly / monthly pre-priced ──
  // Consumed by property-lookup-v2 /calculate-estimate and future tier UIs.
  const tiers = Object.keys(PEST.frequencies).map((freqKey) => {
    const v = PEST.frequencies[freqKey];
    const fm = freqDiscounts[freqKey] || 1.0;
    const pa = Math.round((basePrice * fm + roachAddOn) * 100) / 100;
    const ann = Math.round(pa * v * 100) / 100;
    // Post-discount program floor for this cadence. Emitted only while
    // enforcement is on: estimates generated with the floor keep it for the
    // life of the stored payload (snapshot semantics); flipping the DB kill
    // switch stops NEW estimates from carrying it. Arm state and floor value
    // resolve caller-first (saved-estimate replays — pre-push codex P0,
    // round 9 on #2827), then the live constants.
    const floorAnn = pestFloorArmedResolved
      ? pestProgramFloorAnnual(fm, v, pestFloorPerVisitResolved)
      : null;
    return {
      frequency: freqKey,
      freq: v,
      perApp: pa,
      annual: ann,
      monthly: Math.round(ann / 12 * 100) / 100,
      ...(floorAnn !== null ? {
        programFloorPerVisit: pestProgramFloorPerVisit(fm, pestFloorPerVisitResolved),
        programFloorAnnual: floorAnn,
        programFloorMonthly: Math.round(floorAnn / 12 * 100) / 100,
      } : {}),
      label: freqKey === 'monthly' ? 'Monthly' : freqKey === 'bimonthly' ? 'Bi-Monthly' : 'Quarterly',
      recommended: freqKey === frequency,
      selected: freqKey === frequency,
      isSelected: freqKey === frequency,
      systemRecommended: false,
      isRecommended: false,
    };
  });

  const diagnosticsProperty = {
    ...property,
    footprint,
    propertyType: propertyTypeMeta.propertyType,
    attachedGarage: hasAttachedGarageForPest({ ...property, features: normalizedFeatures }),
    features: normalizedFeatures,
  };
  const productionDiagnostics = calculatePestProductionDiagnostics(diagnosticsProperty);
  const {
    lowConfidenceReasons,
    pricingConfidence,
    requiresManualReview,
    manualReviewReasons,
  } = pestConfidenceAndReviewMeta(footprintResolution, productionDiagnostics, maxFootprintGuard);
  const diagnosticEstimatedMinutes = productionDiagnostics?.estimatedMinutes;
  const diagnosticOnSiteLaborCost = Number.isFinite(Number(diagnosticEstimatedMinutes))
    ? GLOBAL.LABOR_RATE * Number(diagnosticEstimatedMinutes) / 60
    : null;
  const diagnosticAnnualCost = diagnosticOnSiteLaborCost === null
    ? null
    : Math.round((diagnosticOnSiteLaborCost + materialPerVisit + driveLaborCost) * visitsPerYear + GLOBAL.ADMIN_ANNUAL);
  const diagnosticMargin = diagnosticAnnualCost === null || annual <= 0
    ? null
    : Math.round(((annual - diagnosticAnnualCost) / annual) * 1000) / 1000;

  return {
    service: 'pest_control',
    basePrice, footprintAdj: Math.round(footprintAdj), additionalAdj, propAdj,
    roachType, requestedRoachType: roachMeta.requestedRoachType, roachTypeWasDefaulted: roachMeta.roachTypeWasDefaulted,
    roachAddOn, freqMult, frequency, visitsPerYear, pricingVersion,
    requestedFrequency: frequencyMeta.requestedFrequency,
    selectedFrequency: frequency,
    frequencySource: frequencyMeta.frequencySource,
    frequencyWasDefaulted: frequencyMeta.frequencyWasDefaulted,
    requestedPricingVersion: versionMeta.requestedPricingVersion,
    pricingVersionWasDefaulted: versionMeta.pricingVersionWasDefaulted,
    requestedPropertyType: propertyTypeMeta.requestedPropertyType,
    propertyType: propertyTypeMeta.propertyType,
    propertyTypeWasDefaulted: propertyTypeMeta.propertyTypeWasDefaulted,
    normalizedFeatures,
    featureNormalization,
    featureWarnings,
    pestAgeAdj: ageAdj,
    pestAgeAdjWarnings: pestAgeMeta.pestAgeAdjWarnings,
    poolCageSize: poolCageMeta.poolCageSize,
    poolCageSizeSource: poolCageMeta.poolCageSizeSource,
    poolCageSizeInferred: poolCageMeta.poolCageSizeInferred,
    attachedGarageAdj,
    perApp, annual, monthly,
    tiers,
    costs: {
      materialPerVisit: Math.round(materialPerVisit * 100) / 100,
      onSiteLaborCost: Math.round(onSiteLaborCost * 100) / 100,
      driveLaborCost: Math.round(driveLaborCost * 100) / 100,
      directServiceCost: Math.round(directServiceCost * 100) / 100,
      callbackReservePerVisit: Math.round(callbackReservePerVisit * 100) / 100,
      fullyAllocatedCost: Math.round(fullyAllocatedCost * 100) / 100,
      annualCost: Math.round(annualCost),
    },
    margin: Math.round(margin * 1000) / 1000,
    marginFloorOk: margin >= GLOBAL.MARGIN_FLOOR,
    initialFee: PEST.initialFee,
    footprintUsed: footprint,
    footprintSource: footprintResolution.source,
    footprintWasDefaulted: footprintResolution.wasDefaulted,
    requiresManualReview,
    manualReviewReasons,
    pricingConfidence,
    lowConfidenceReasons,
    warnings: warningList,
    productionDiagnostics,
    diagnosticEstimatedMinutes,
    diagnosticAnnualCost,
    diagnosticMargin,
    diagnosticMarginFloorOk: diagnosticMargin === null ? null : diagnosticMargin >= GLOBAL.MARGIN_FLOOR,
    diagnosticPricingMode: 'shadow_only',
    pestLargeHomeBrackets: useLargeHomeBrackets,
  };
}

// ============================================================
// PEST — INITIAL ROACH KNOCKDOWN (one-time)
// ============================================================
// Auto-added by estimate-engine when recurring pest is booked with a
// non-none roach type. Covers the heavier visit-1 treatment cost
// regardless of whether the customer keeps the recurring program —
// closes the adverse-selection gap left by the old multiplicative
// roachModifier (which only paid back after ~3 visits).
//
// Sliding scale by footprint and species — German is materially harder
// than palmetto (longer visit, more product, multi-visit follow-up).
// The dedicated `priceGermanRoach` ($450+ multi-visit cleanout) is
// still available for severe colonies; this is the auto-fire for the
// everyday "I saw one or two" case.
// Real house roach COGS helper (owner 2026-12-02 "all rec"):
// Advion 1 tube ($7.46) + Antapex 10g ($2.81) + 4 glue boards ($1.00) = $11.27/visit + Tekko Pro IGR ($5.50 once per package).
function roachInitialCostModel({ roachType, standalone, treatments, price }) {
  const { SERVICE_TIME_STANDARDS } = require('../scheduling/service-time-standards');
  const isGerman = roachType === 'german';
  const visits = Math.max(1, Number(treatments) || 1);
  const followUps = Math.max(0, visits - 1);
  const followUpMin = isGerman ? SERVICE_TIME_STANDARDS.germanRoachFollowUp.workMinutes : SERVICE_TIME_STANDARDS.cockroachFollowUp.workMinutes;
  const driveMinPerVisit = reportingDriveMinutes();
  const perVisitChem = isGerman ? 11.27 : 13.89; // native standalone includes $2.62 exterior perimeter
  const igrOnce = 5.50;
  if (standalone) {
    const firstMin = isGerman ? SERVICE_TIME_STANDARDS.germanRoach.workMinutes : SERVICE_TIME_STANDARDS.cockroach.workMinutes;
    const totalOnSiteMin = firstMin + followUps * followUpMin;
    const totalDriveMin = visits * driveMinPerVisit;
    const materialCost = roundMoney(visits * perVisitChem + igrOnce);
    const onSiteLaborCost = GLOBAL.LABOR_RATE * totalOnSiteMin / 60;
    const driveLaborCost = GLOBAL.LABOR_RATE * totalDriveMin / 60;
    const totalCost = roundMoney(materialCost + onSiteLaborCost + driveLaborCost);
    const margin = price > 0 ? (price - totalCost) / price : 0;
    return {
      costs: {
        extraMaterial: materialCost,
        extraLaborMin: totalOnSiteMin,
        driveLaborMin: totalDriveMin,
        onSiteLaborCost: roundMoney(onSiteLaborCost),
        driveLaborCost: roundMoney(driveLaborCost),
        treatments: visits,
        incrementalCost: totalCost,
        totalCost,
      },
      margin,
    };
  }
  const extraOnSiteMin = (isGerman ? 25 : 15) + followUps * followUpMin;
  const followUpDriveMin = followUps * driveMinPerVisit;
  const extraMaterial = roundMoney(visits * 11.27 + igrOnce);
  const extraLabor = GLOBAL.LABOR_RATE * (extraOnSiteMin + followUpDriveMin) / 60;
  const incrementalCost = roundMoney(extraMaterial + extraLabor);
  const margin = price > 0 ? (price - incrementalCost) / price : 0;
  return {
    costs: {
      extraMaterial,
      extraLaborMin: extraOnSiteMin,
      ...(followUpDriveMin > 0 ? { driveLaborMin: followUpDriveMin } : {}),
      treatments: visits,
      incrementalCost,
    },
    margin,
  };
}

function germanRoachCleanoutCostModel(visits, price) {
  const { SERVICE_TIME_STANDARDS } = require('../scheduling/service-time-standards');
  const count = Math.max(1, Number(visits) || 1);
  const totalOnSiteMin = SERVICE_TIME_STANDARDS.germanRoach.workMinutes
    + Math.max(0, count - 1) * SERVICE_TIME_STANDARDS.germanRoachFollowUp.workMinutes;
  const totalDriveMin = count * reportingDriveMinutes();
  const materialCost = roundMoney(count * 11.27 + 5.50); // Advion $7.46 + Antapex $2.81 + boards $1.00 per visit + Tekko Pro $5.50 once
  const onSiteLaborCost = roundMoney(GLOBAL.LABOR_RATE * totalOnSiteMin / 60);
  const driveLaborCost = roundMoney(GLOBAL.LABOR_RATE * totalDriveMin / 60);
  const totalCost = roundMoney(materialCost + onSiteLaborCost + driveLaborCost);
  const margin = price > 0 ? roundRatio((price - totalCost) / price) : 0;
  return {
    costs: { materialCost, onSiteLaborCost, driveLaborCost, totalCost, totalOnSiteMin, totalDriveMin, visits: count },
    margin,
  };
}

function pricePestInitialRoach(property, options = {}) {
  options = sanitizePricerOptions('initialRoach', options);
  const {
    roachType: requestedRoachTypeInput = 'none',
    severity: requestedSeverityInput,
    severitySource,
    standalone = false, autoFiredFromRecurringPest = false, source,
    priceOverride,
    // Public keyed package (catalog cockroach_control): the treatment count
    // the customer was promised and the verified catalog identity ride the
    // engine INPUT — the wizard draft freezes that input and every send /
    // view regenerates from it, so the promise and the identity survive a
    // later admin display-config edit (codex #3842 r3 P1 ×2). Absent for
    // every other caller, where the display config stays live.
    packageTreatments,
    catalogServiceKey,
    // Public route signal: the lookup found no real building size and the
    // route substituted its synthetic 2,000 sqft, which resolvePestFootprint
    // cannot tell from a measurement (the engine derives property.footprint
    // from it). Same decisive override priceCommercialPest honors: the
    // bracket is a guess — manual review, never a firm price (codex #3842
    // r4 P1). Staff paths never set the flag and are unchanged.
    buildingSizeMeasured,
  } = options;
  const roachMeta = normalizeRoachType(requestedRoachTypeInput);
  const severityMeta = normalizeRoachSeverity(requestedSeverityInput);
  const roachType = roachMeta.roachType;
  if (roachType === 'none') return null;
  const footprintResolution = resolvePestFootprint(property);

  // Standalone Cockroach Treatment (without recurring pest) uses a higher
  // scale — no future visits to amortize the heavier visit-1 burden across.
  const scaleKey = standalone && roachType === 'regular' ? 'regular_standalone' : roachType;
  const scale = PEST.pestInitialRoach?.[scaleKey];
  if (!Array.isArray(scale) || scale.length === 0) return null;
  const footprint = footprintResolution.footprint;
  const bracket = scale.find((b) => footprint < b.sqft) || scale[scale.length - 1];
  const bracketPrice = bracket.price;

  // Per-estimate operator override. The bracket price stays on the result
  // (`bracketPrice`) so the audit trail shows what the engine would have
  // charged. A present-but-invalid override must not silently fall back to
  // the bracket price — surface it so the operator sees the number they
  // typed was not applied.
  const overrideProvided = priceOverride !== undefined && priceOverride !== null
    && String(priceOverride).trim() !== '';
  const overrideValue = overrideProvided ? Number(priceOverride) : NaN;
  // Validate the ROUNDED amount: a sub-cent entry like 0.004 rounds to $0.00
  // and would ship a free knockdown stamped priceOverridden (codex P3 #3223).
  const overrideRounded = Number.isFinite(overrideValue) ? roundMoney(overrideValue) : NaN;
  const overrideValid = Number.isFinite(overrideValue) && overrideValue > 0 && overrideRounded >= 0.01;
  const price = overrideValid ? overrideRounded : bracketPrice;

  const isGerman = roachType === 'german';
  const unmeasuredFootprint = buildingSizeMeasured === false;
  const manualReviewReasons = uniqueList([
    ...footprintResolution.manualReviewReasons,
    ...(unmeasuredFootprint ? ['building_size_unmeasured_pest_footprint'] : []),
    ...(severityMeta.severity === 'severe' && !isGerman
      ? ['severe_native_roach_activity_manual_review']
      : []),
  ]);
  const warnings = uniqueList([
    ...footprintResolution.warnings,
    ...roachMeta.roachWarnings,
    ...severityMeta.warnings,
    ...(severityMeta.severity === 'severe' && isGerman
      ? ['Severe German roach activity should use German Roach Cleanout, not only the one-time German Cockroach Treatment.']
      : []),
    ...(overrideProvided && !overrideValid
      ? ['Ignoring invalid initial roach fee override — the bracket price applies. Enter a positive dollar amount to override.']
      : []),
  ]);
  // Customer-facing name + treatment-visit count come from the admin-editable
  // display config (pest_base.initial_roach.display via db-bridge). Owner
  // 2026-07-30: the name carries no "Initial", and the configured treatment
  // count renders on the estimate. Fallbacks keep the line well-formed if a
  // stale config row predates the display key.
  const displayConfig = PEST.pestInitialRoach?.display?.[scaleKey] || {};
  const label = typeof displayConfig.name === 'string' && displayConfig.name.trim()
    ? displayConfig.name.trim()
    : (isGerman ? 'German Cockroach Treatment' : 'Cockroach Treatment');
  const frozenTreatments = Number.isInteger(packageTreatments) && packageTreatments > 0 ? packageTreatments : null;
  const treatments = frozenTreatments
    ?? (Number.isFinite(Number(displayConfig.treatments)) && Number(displayConfig.treatments) > 0
      ? Math.round(Number(displayConfig.treatments))
      : 1);
  const treatmentsNote = `Includes ${treatments} treatment visit${treatments === 1 ? '' : 's'}.`;
  const baseDetail = isGerman
    ? 'Heavier treatment for German roaches (the small indoor / kitchen kind) — interior spray, gel bait at hot spots, and a growth regulator to break the breeding cycle.'
    : 'Heavier treatment for SWFL native roaches (American / palmetto, smoky brown, Australian, Florida woods) — interior spray, bait at hot spots, and perimeter granular.';
  const roachCosting = roachInitialCostModel({ roachType, standalone, treatments, price });
  return {
    service: 'pest_initial_roach',
    label,
    detail: `${baseDetail} ${treatmentsNote}`,
    treatments,
    // Emitted under its OWN name: `serviceKey` is an engine-family field
    // other pricers already use (priceFlea → 'flea'), never a catalog key
    // (codex #3842 r5 P1).
    ...(typeof catalogServiceKey === 'string' && catalogServiceKey.trim() ? { catalogServiceKey: catalogServiceKey.trim() } : {}),
    price,
    bracketPrice,
    priceOverridden: overrideValid,
    requestedRoachType: roachMeta.requestedRoachType,
    roachType,
    roachTypeWasDefaulted: roachMeta.roachTypeWasDefaulted,
    severity: severityMeta.severity,
    severitySource: severitySource || (severityMeta.severity ? 'admin' : undefined),
    scaleKey,
    standalone: !!standalone,
    autoFiredFromRecurringPest: !!autoFiredFromRecurringPest,
    source: source || (autoFiredFromRecurringPest
      ? 'recurring_pest_roach_activity'
      : standalone ? 'standalone_native_cockroach_treatment' : 'pest_initial_roach_selected'),
    noRecurringDiscount: true,
    oneTime: true,
    footprintBracket: bracket.sqft === Infinity ? '2500+' : `<${bracket.sqft}`,
    footprintUsed: footprint,
    footprintSource: footprintResolution.source,
    footprintWasDefaulted: footprintResolution.wasDefaulted,
    requiresManualReview: footprintResolution.requiresManualReview || manualReviewReasons.length > 0,
    manualReviewReasons,
    warnings,
    costs: roachCosting.costs,
    margin: Math.round(roachCosting.margin * 1000) / 1000,
  };
}

// ============================================================
// LAWN CARE
// ============================================================
// Alias match only — null for a value no track claims, so callers can tell
// "recognized" apart from "defaulted". An unsupported type (paspalum, seashore
// varieties) must never be silently priced off the St. Augustine table.
function matchGrassTrack(grassType) {
  const raw = String(grassType || '').trim();
  const upper = raw.toUpperCase();
  const compact = upper.replace(/[^A-Z0-9]/g, '');
  for (const [track, aliases] of Object.entries(GRASS_TYPE_ALIASES)) {
    if (raw === track) return track;
    for (const alias of aliases) {
      const aliasRaw = String(alias).trim();
      const aliasCompact = aliasRaw.toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (upper === aliasRaw.toUpperCase() || compact === aliasCompact) return track;
    }
  }
  return null;
}

function normalizeGrassType(grassType) {
  return matchGrassTrack(grassType) || 'st_augustine';
}

function resolveLawnTier(tier, lawnFreq) {
  const freq = Number(lawnFreq);
  if (LAWN_FREQS.includes(freq)) {
    const match = Object.entries(LAWN_TIERS).find(([, cfg]) => cfg.freq === freq);
    if (match) return match[0];
  }
  // basic/4x is fully retired (owner 2026-08-04) — a legacy stored
  // lawnFreq=4 or tier='basic' replays at the enhanced default, matching
  // the client mirror's resolveLawnFreq(4) -> 9.
  return LAWN_TIERS[tier] ? tier : 'enhanced';
}

// Cadence frequency-discount cap (owner directive 2026-08-07, superseding the
// 2026-07-28 premium-only ladder cap). Each higher-frequency cadence must land
// at or below a fixed per-application discount off the 6x anchor at the same
// size: 9x ≤ -4%, 12x ≤ -8% (LAWN_CADENCE_DISCOUNT). Expressed on the monthly
// cell, since pa(v) = monthly × 12 / v.
//
// The bracket TABLE carries capped endpoint cells, but each tier interpolates
// and rounds independently between endpoints (and extrapolates above table
// max), so the invariant must also be enforced on the looked-up result
// (codex #3041 r1: 4,125 sqft st_augustine rounded enhanced to $47 and
// premium to $63 → $63/app vs $62.67/app).
//
// The premium leg keeps the older 12x-never-above-9x cap as a second bound.
// The -8%/-4% spread implies it, but only against an UNCAPPED enhanced cell —
// binding it to the capped enhanced value keeps the ladder monotonic even if
// an operator edits a single cell through the admin bracket panel.
function lookupLawnBracket(lawnSqFt, tierIndex, track = 'st_augustine', schedule = liveLawnMarketSchedule()) {
  const result = lookupLawnBracketUncapped(lawnSqFt, tierIndex, track, schedule);
  if (!(result.monthly > 0) || tierIndex === LAWN_TIERS.standard.index) return result;
  // Armed = the discounted schedule is live (in-code default true;
  // migrate:down of 20260807120000 writes lawn_pricing_v2.
  // cadenceFreqDiscountArmed=false so the DOCUMENTED rollback also reverts
  // these runtime caps instead of re-clamping restored cells — codex #3274
  // r3 P1). The 2026-07-29 12x-never-above-9x bound is NOT gated: it
  // pre-dates the discount and must survive its rollback.
  //
  // The discount also ends at the table edge (owner ruling 2026-08-07 on
  // #3274): above LAWN_TABLE_MAX_SQFT every quote is custom-quote-flagged
  // and priced on site — industry practice (TruGreen/Lawn Doctor) publishes
  // no pricing at all past ~a half acre — and a flat -4% there makes the
  // 9x cadence LESS profitable than 6x (incremental visit cost outgrows the
  // capped revenue, ≈-$33/yr at 30k). Merely skipping the caps is NOT
  // enough up there: the extrapolation slope itself derives from the
  // DISCOUNTED 15k/20k anchor cells, so the discount would leak past the
  // table edge through the slope. Above the table the discount is removed
  // by a per-application PARITY FLOOR against the extrapolated 6x anchor —
  // 9x/12x per-app never lands BELOW the 6x per-app (m9 ≥ ceil(m6·9/6),
  // m12 ≥ ceil(m6·12/6)) — which is literally "no frequency discount" and
  // restores 12x > 9x > 6x profit ordering (per-app parity ⇒ profit scales
  // with visits). Uses only the live extrapolated anchor — no shadow grid.
  const discountLive = schedule.cadenceFreqDiscountArmed;
  // inTable ALSO covers a rolled-back edge-parity schedule (migrate:down of
  // 20260808000000 writes edgeParityFloorArmed=false): >20k then falls back
  // to the _FREQ_DISCOUNT semantics — caps applied at every size — so the
  // restored version label and the runtime behavior revert together.
  const inTable = lawnSqFt <= LAWN_TABLE_MAX_SQFT
    || !schedule.edgeParityFloorArmed;
  const standard = discountLive
    ? lookupLawnBracketUncapped(lawnSqFt, LAWN_TIERS.standard.index, track, schedule)
    : null;
  if (tierIndex === LAWN_TIERS.enhanced.index) {
    if (standard && standard.monthly > 0) {
      result.monthly = inTable
        ? Math.min(result.monthly, Math.floor(standard.monthly * LAWN_ENHANCED_MONTHLY_CAP_RATIO))
        : Math.max(result.monthly, Math.ceil(standard.monthly * (LAWN_TIERS.enhanced.freq / LAWN_TIERS.standard.freq)));
    }
    return result;
  }
  if (tierIndex === LAWN_TIERS.premium.index) {
    const enhancedUncapped = lookupLawnBracketUncapped(lawnSqFt, LAWN_TIERS.enhanced.index, track, schedule).monthly;
    if (standard && standard.monthly > 0) {
      if (inTable) {
        const bounds = [Math.floor(standard.monthly * LAWN_PREMIUM_MONTHLY_CAP_RATIO)];
        const enhancedCapped = Math.min(
          enhancedUncapped,
          Math.floor(standard.monthly * LAWN_ENHANCED_MONTHLY_CAP_RATIO),
        );
        if (enhancedCapped > 0) {
          bounds.push(Math.floor(enhancedCapped * (LAWN_TIERS.premium.freq / LAWN_TIERS.enhanced.freq)));
        }
        result.monthly = Math.min(result.monthly, ...bounds);
      } else {
        // Parity floor first, then the 2026-07-29 12x-never-above-9x bound
        // measured against the parity-floored enhanced value (the floored
        // enhanced is ≥ std·1.5, so the bound can never undo the floor).
        const enhancedFloored = Math.max(
          enhancedUncapped,
          Math.ceil(standard.monthly * (LAWN_TIERS.enhanced.freq / LAWN_TIERS.standard.freq)),
        );
        result.monthly = Math.max(
          result.monthly,
          Math.ceil(standard.monthly * (LAWN_TIERS.premium.freq / LAWN_TIERS.standard.freq)),
        );
        if (enhancedFloored > 0) {
          result.monthly = Math.min(
            result.monthly,
            Math.floor(enhancedFloored * (LAWN_TIERS.premium.freq / LAWN_TIERS.enhanced.freq)),
          );
        }
      }
    } else if (enhancedUncapped > 0) {
      // Disarmed: the pre-discount premium bound measured against the
      // as-stored enhanced cell, exactly the 2026-07-29 behavior.
      result.monthly = Math.min(
        result.monthly,
        Math.floor(enhancedUncapped * (LAWN_TIERS.premium.freq / LAWN_TIERS.enhanced.freq)),
      );
    }
  }
  return result;
}

function lookupLawnBracketUncapped(lawnSqFt, tierIndex, track, schedule) {
  const brackets = schedule.brackets[track];
  if (!brackets || !brackets.length) {
    return { monthly: 0, pricingBasis: 'TABLE_INTERPOLATION', pricingSource: 'MARKET_TABLE' };
  }

  if (lawnSqFt <= brackets[0][0]) {
    return { monthly: brackets[0][tierIndex + 1], pricingBasis: 'TABLE_INTERPOLATION', pricingSource: 'MARKET_TABLE' };
  }
  if (lawnSqFt > LAWN_TABLE_MAX_SQFT) {
    const lo = brackets[brackets.length - 2];
    const hi = brackets[brackets.length - 1];
    const slope = (hi[tierIndex + 1] - lo[tierIndex + 1]) / (hi[0] - lo[0]);
    return {
      monthly: Math.round(hi[tierIndex + 1] + (lawnSqFt - hi[0]) * slope),
      pricingBasis: 'EXTRAPOLATED_ABOVE_TABLE_MAX',
      pricingSource: 'EXTRAPOLATED_TABLE',
    };
  }
  if (lawnSqFt >= brackets[brackets.length - 1][0]) {
    return { monthly: brackets[brackets.length - 1][tierIndex + 1], pricingBasis: 'TABLE_INTERPOLATION', pricingSource: 'MARKET_TABLE' };
  }

  for (let i = 0; i < brackets.length - 1; i++) {
    if (lawnSqFt >= brackets[i][0] && lawnSqFt <= brackets[i + 1][0]) {
      const lo = brackets[i], hi = brackets[i + 1];
      const ratio = (lawnSqFt - lo[0]) / (hi[0] - lo[0]);
      return {
        monthly: Math.round(lo[tierIndex + 1] + ratio * (hi[tierIndex + 1] - lo[tierIndex + 1])),
        pricingBasis: 'TABLE_INTERPOLATION',
        pricingSource: 'MARKET_TABLE',
      };
    }
  }
  return { monthly: brackets[brackets.length - 1][tierIndex + 1], pricingBasis: 'TABLE_INTERPOLATION', pricingSource: 'MARKET_TABLE' };
}

// One-time lawn anchor inside a FLAT stretch of the 6-visit market column (owner 2026-11-26, "fix all seven").
// The recurring table repeats one 6x price across several bracket rows (St. Augustine $38 a month from 3,000
// to 5,500 sq ft), so a one-time treatment priced off it cost the same for a 3,000 and a 5,500 sq ft lawn.
// Inside such a stretch the one-time anchor rises linearly from the price at the start of the stretch to the
// next higher bracket price. The price at the stretch start, at the next higher bracket and everywhere
// outside a flat stretch stays what the table gives, and the result never goes below the table price.
// The recurring plan table and every recurring price are untouched: only priceOneTimeLawn reads this.
// Returns the fractional 6x monthly anchor, or null when the table price already stands.
function oneTimeLawnPlateauMonthly(lawnSqFt, track, schedule = liveLawnMarketSchedule()) {
  const brackets = schedule?.brackets?.[track];
  if (!brackets || brackets.length < 3) return null;
  const col = LAWN_TIERS.standard.index + 1;
  if (!(lawnSqFt > brackets[0][0]) || lawnSqFt >= brackets[brackets.length - 1][0]) return null;
  let j = 0;
  while (j + 1 < brackets.length && brackets[j + 1][0] <= lawnSqFt) j += 1;
  const value = brackets[j][col];
  let start = j;
  while (start > 0 && brackets[start - 1][col] === value) start -= 1;
  let end = j + 1;
  while (end < brackets.length && brackets[end][col] === value) end += 1;
  // A stretch of one row, or one with no higher bracket after it, already follows the table.
  if (end >= brackets.length || end - start < 2 || !(brackets[end][col] > value)) return null;
  if (!(lawnSqFt > brackets[start][0])) return null;
  const ratio = (lawnSqFt - brackets[start][0]) / (brackets[end][0] - brackets[start][0]);
  return value + ratio * (brackets[end][col] - value);
}

// The tuning numbers behind one cadence's cost floor. In cost-plus mode
// (options.costPlusBasis) they come ONLY from the resolved basis and every
// caller option is ignored; otherwise the caller options override the live
// config exactly as before.
function lawnCostFloorTuning(visits, property, options) {
  options = sanitizePricerOptions('lawn', options);
  if (options.costPlusBasis) return costPlusFloorTuning(options.costPlusBasis, visits, property);
  const num = (v, fallback) => (Number.isFinite(Number(v)) ? Math.max(0, Number(v)) : fallback);
  const routeDensity = String(options.routeDensity || property.routeDensity || LAWN_PRICING_V2.defaultRouteDensity)
    .toUpperCase();
  const margin = Number(options.targetLawnGrossMargin);
  return {
    materialCostPerK: num(options.lawnMaterialCostPerK, 8),
    annualMaterialBudget: Number.isFinite(Number(options.annualMaterialBudget)) ? Number(options.annualMaterialBudget) : null,
    laborMinutesBase: num(options.lawnLaborMinutesBase, LAWN_PRICING_V2.laborMinutesBase),
    laborMinutesPerK: num(options.lawnLaborMinutesPerK, LAWN_PRICING_V2.laborMinutesPer1000Sqft),
    routeDensity,
    routeDriveMinutes: num(options.routeDriveMinutes, num(property.routeDriveMinutes,
      LAWN_PRICING_V2.routeDensityMinutes[routeDensity] ?? LAWN_PRICING_V2.routeDensityMinutes[LAWN_PRICING_V2.defaultRouteDensity])),
    targetGrossMargin: margin > 0 && margin < 1 ? margin : LAWN_PRICING_V2.targetCollectedMarginFloor,
    annualAdmin: num(options.adminAnnual, LAWN_PRICING_V2.adminAnnualDefault),
    laborRate: LAWN_PRICING_V2.laborRateLoaded || GLOBAL.LABOR_RATE,
    callbackReserveDefault: LAWN_PRICING_V2.callbackReservePerVisitDefault,
    equipmentReserve: LAWN_PRICING_V2.equipmentReservePerVisit,
  };
}

// The cost behind the REPORTED lawn margin: the owner's visit minutes for this lawn and the default callback reserve, never a price input.
// A saved cost-plus quote (options.costPlusBasis) keeps reporting the cost it was priced on.
function lawnReportedCost(tune, floorCosts, { lawnSqFt, visits, materialCostPerVisit, costPlus }) {
  if (costPlus) return floorCosts;
  const reported = computeLawnReportedCost({
    lawnSqFt,
    visits,
    materialCostPerVisit,
    laborRate: tune.laborRate,
    callbackReservePerVisit: tune.callbackReserveDefault,
    equipmentReservePerVisit: tune.equipmentReserve,
    adminAnnual: tune.annualAdmin,
    driveMinutes: reportingDriveMinutes(),
  });
  return Object.fromEntries(Object.entries(reported).map(([key, value]) => [key, roundMoney(value)]));
}

function calcLawnAnnualCostFloorDetails(lawnSqFt, track, visits, property = {}, options = {}) {
  const turfK = lawnSqFt / 1000;
  const tune = lawnCostFloorTuning(visits, property, options);
  const features = property.features || {};
  const complexity = String(features.complexity || property.landscapeComplexity || '').toLowerCase();
  const shrubs = String(features.shrubs || property.shrubDensity || '').toLowerCase();
  const maintenance = String(property.maintenanceCondition || '').toUpperCase().replace(/[\s-]+/g, '_');
  const pressure = String(property.overallPestPressure || '').toUpperCase().replace(/[\s-]+/g, '_');
  const complexityMinutes = lawnComplexityMinutes({
    landscapeComplexity: complexity,
    shrubDensity: shrubs,
    hasPrivacyFence: (property.fenceType || features.gate || features.accessDifficulty || '')
      .toString().toLowerCase().includes('privacy'),
  });
  const callbackReservePerVisit =
    tune.callbackReserveDefault +
    (['POOR', 'DEFERRED'].includes(maintenance) ? 5 : 0) +
    (['HIGH', 'SEVERE', 'VERY_HIGH'].includes(pressure) ? 5 : 0);

  // Material-per-visit: shared (unclamped) budget scaling, or the $/K fallback.
  const materialCostPerVisit = tune.annualMaterialBudget !== null
    ? lawnMaterialCostPerVisit(tune.annualMaterialBudget, lawnSqFt, visits)
    : turfK * tune.materialCostPerK;
  const floor = computeLawnCostFloor({
    lawnSqFt,
    visits,
    materialCostPerVisit,
    laborMinutesBase: tune.laborMinutesBase,
    laborMinutesPer1000Sqft: tune.laborMinutesPerK,
    complexityMinutes,
    laborRate: tune.laborRate,
    routeDriveMinutes: tune.routeDriveMinutes,
    callbackReservePerVisit,
    equipmentReservePerVisit: tune.equipmentReserve,
    adminAnnual: tune.annualAdmin,
    targetGrossMargin: tune.targetGrossMargin,
  });
  const floorCosts = {
    annualMaterial: roundMoney(floor.annualMaterial),
    annualLabor: roundMoney(floor.annualLabor),
    annualDrive: roundMoney(floor.annualDrive),
    annualEquipment: roundMoney(floor.annualEquipment),
    annualCallbackReserve: roundMoney(floor.annualCallbackReserve),
    annualAdmin: roundMoney(floor.annualAdmin),
    annualCost: roundMoney(floor.annualCost),
  };
  return {
    ...floorCosts,
    reportedCost: lawnReportedCost(tune, floorCosts, { lawnSqFt, visits, materialCostPerVisit, costPlus: Boolean(options.costPlusBasis) }),
    minimumCollectedAnnualPrice: floor.minimumCollectedAnnualPrice,
    laborMinutesPerVisit: roundMoney(floor.laborMinutesPerVisit),
    routeDriveMinutes: tune.routeDriveMinutes,
    routeDensity: tune.routeDensity,
    targetCollectedMarginFloor: tune.targetGrossMargin,
    pricingMode: LAWN_PRICING_V2.pricingMode,
    pricingVersion: LAWN_PRICING_V2.pricingVersion,
  };
}

// Annual cost of the bermuda removal add-on (GATE_LAWN_BERMUDA_REMOVAL), for margin
// reporting only: sprays per year x (product cost over the whole lawn + labor). The
// prices and minutes are LAWN_PRICING_V2.bermudaSuppression.cost, read here at call
// time, so a pricing_config edit changes the cost with no deploy (see
// BERMUDA_SUPPRESSION_COST_DEFAULTS for the sources). A key the row lacks or holds as a
// non-number or non-positive value reads as its code default.
function bermudaRemovalCostConfig() {
  const row = LAWN_PRICING_V2.bermudaSuppression?.cost || {};
  const pick = (key) => (Number.isFinite(Number(row[key])) && Number(row[key]) > 0 ? Number(row[key]) : BERMUDA_SUPPRESSION_COST_DEFAULTS[key]);
  return {
    productPer1000: pick('recognitionPer1000') + pick('fusiladePer1000') + pick('surfactantPer1000'),
    mixMinutes: pick('mixMinutes'),
    minutesPer1000: pick('minutesPer1000'),
  };
}

function calcBermudaRemovalAnnualCost(lawnSqFt) {
  const c = bermudaRemovalCostConfig();
  const turfK = lawnSqFt / 1000;
  const laborRate = LAWN_PRICING_V2.laborRateLoaded || GLOBAL.LABOR_RATE;
  const perSpray = c.productPer1000 * turfK
    + ((c.mixMinutes + c.minutesPer1000 * turfK) / 60) * laborRate;
  return Math.round(LAWN_BERMUDA_REMOVAL_SPRAYS_PER_YEAR * perSpray * 100) / 100;
}

function calcLawnAnnualCostFloor(lawnSqFt, track, visits, property = {}, options = {}) {
  return calcLawnAnnualCostFloorDetails(lawnSqFt, track, visits, property, options).minimumCollectedAnnualPrice;
}

// What one lawn calculation prices from. Cost-plus mode (saved-quote replay
// only; live env gate retired after owner 2026-11-06 ruled cost-plus list OFF
// for new quotes) runs only when options.costPlusList === true; new quotes and
// the one-time anchor always use the market table. In replay mode everything
// comes from the cost basis: options.costPlusListBasis is the server-only
// snapshot a saved estimate was priced with, and without it the live server
// config is resolved. An unusable basis fails the calculation instead of
// silently pricing off the market table (same posture as the Bermuda knob
// error); persistence rethrows failClosed errors rather than CLIENT_FALLBACK.
function lawnPriceBasis(options) {
  options = sanitizePricerOptions('lawn', options);
  const on = options.costPlusList === true;
  if (!on) return { costPlusBasis: null, costPlusKnobs: null, marketSchedule: liveLawnMarketSchedule() };
  const { basis, error } = resolveLawnCostPlusBasis(options.costPlusListBasis);
  if (error) {
    const err = new Error(`Lawn cost-plus list cost basis is invalid: ${error}. The mode never silently prices off the market table.`);
    err.statusCode = 400;
    err.code = 'LAWN_COST_PLUS_LIST_KNOBS_INVALID';
    err.failClosed = true;
    throw err;
  }
  return { costPlusBasis: basis, costPlusKnobs: basis.costPlusList, marketSchedule: basis.market };
}

// One lawn price lane (owner 2026-11-26, new quotes only): the rows of the market table that price this lawn. A quote saved
// before the rule (options.legacyLawnOneLane === true, read from its own stamp) reads its grass's own rows, so its lookup is the
// one it was sold on, unchanged. A new bermuda or zoysia plan reads the LAWN_ONE_LANE.priceTrack rows, and the one-time anchor
// (options.oneLaneAnchor, set only by priceOneTimeLawn) reads them for every grass. Only the market lookup moves: the material
// budget, the cost floor, the cost-plus list, the Bermuda add-on, the bahia review and the track the line reports keep the real grass.
function lawnMarketTrack(track, options) {
  if (options.legacyLawnOneLane === true) return track;
  if (options.oneLaneAnchor === true || LAWN_ONE_LANE.recurringTracks.includes(track)) return LAWN_ONE_LANE.priceTrack;
  return track;
}

function priceLawnCare(property, options = {}) {
  options = sanitizePricerOptions('lawn', options);
  const {
    track = 'st_augustine', tier = 'enhanced', lawnFreq,
    // Cost-floor pricing DISARMED by default (owner ruling 2026-07-17:
    // "forget all floors" — the market table prices every quote; the floor
    // math still runs for margin REPORTING: minimumCollectedAnnualPrice and
    // margin stay on every quote for the owner/estimator to judge).
    // The default reads the live re-arm switch (lawn_pricing_v2.
    // useLawnCostFloor via db-bridge, in-code false) so direct callers —
    // weekly invariant sweep, public lawn assessment, pricing snapshots —
    // track the same arm state as generateEstimate; an explicit option
    // still overrides either way (codex P2 on the #2827 main-merge).
    useLawnCostFloor = LAWN_PRICING_V2.useLawnCostFloor === true,
    includeHiddenTiers = false,
    // Internal-only escape hatch for callers that need the raw market
    // baseline (one-time lawn derives its base from recurring perApp and
    // must not inherit the recurring program minimum). NOT wired to
    // estimate-engine input — sold recurring plans always get the floor.
    applyProgramMinimum = true,
    // Bermuda-in-St.-Augustine suppression add-on: per-application adder
    // baked into every tier's per-app price (owner ruling 2026-08-07).
    // St. Augustine track only — the Recognition + Fusilade II 2(ee) is a
    // remove-bermuda-FROM-St.-Augustine program.
    bermudaSuppression = false,
    // Callers that re-price something already sold (a stored estimate replay) or that are not the
    // v13 program (the one-time anchor) skip the v13 bahia review below.
    skipBahiaNoProgramReview = false,
  } = options;
  // Cost-plus mode reads the market schedule from its basis, so a saved
  // quote replays against the table it was priced with.
  const { costPlusBasis, costPlusKnobs, marketSchedule } = lawnPriceBasis(options);

  const requestedGrassType = String(track || '').trim();
  const matchedTrack = matchGrassTrack(track);
  // An EXPLICIT unmatched grass type (paspalum etc.) prices off the
  // St. Augustine table as before but must say so and park for review —
  // never a silent substitution. An empty/absent track is the ordinary
  // default, not an unknown.
  const grassTypeWasDefaulted = !matchedTrack && requestedGrassType !== '';
  const normalizedTrack = matchedTrack || 'st_augustine';
  const selectedTier = resolveLawnTier(tier, lawnFreq);
  const tierConfig = LAWN_TIERS[selectedTier];
  if (!tierConfig) throw new Error(`Unknown lawn tier: ${selectedTier}`);

  const hasTurfSf = property.turfSf !== undefined && property.turfSf !== null && property.turfSf !== '';
  const hasLawnSqFt = property.lawnSqFt !== undefined && property.lawnSqFt !== null && property.lawnSqFt !== '';
  const turfSqFt = Number(property.turfSf);
  const legacyLawnSqFt = Number(property.lawnSqFt);
  const lawnSqFt = hasTurfSf && Number.isFinite(turfSqFt) && turfSqFt >= 0
    ? turfSqFt
    : (hasLawnSqFt && Number.isFinite(legacyLawnSqFt) && legacyLawnSqFt >= 0 ? legacyLawnSqFt : 4500);

  // Annual material budget at the 4,500 sqft reference — sourced from the shared
  // @waves/lawn-cost-floor table (same data the client preview uses), keyed by
  // track → visits. Sun/shade is NOT a pricing input.
  const annualMaterial = lawnMaterialBudget(normalizedTrack, tierConfig.freq);

  // Labor: v4 protocol uses $26.96/visit across all tracks
  const laborPerVisit = 26.96;
  const annualLabor = laborPerVisit * tierConfig.freq;

  // Scale material by lawn size relative to reference (4500 sqft)
  const sizeRatio = Math.max(0.6, Math.min(2.5, lawnSqFt / 4500));
  const scaledMaterial = Math.round(annualMaterial * sizeRatio);

  const annualCost = scaledMaterial + annualLabor + GLOBAL.ADMIN_ANNUAL;

  // ── Tier array: 4 Apps / 6 Apps / 9 Apps / 12 Apps ──
  const TIER_LIST = includeHiddenTiers ? Object.keys(LAWN_TIERS) : LAWN_SOLD_TIERS;
  // Program minimum (owner directive 2026-07-09): every sold lawn plan bills
  // at least this per month regardless of track/size/cadence. Annual is the
  // source of truth; ceil to a whole-dollar-per-app multiple like the cost
  // floor so perApp stays clean.
  // Caller override first (saved-estimate replays thread the minimum the
  // quote was priced with — pre-push codex P0, round 9 on #2827; 0 = an
  // explicit disarmed save), then the live DB-synced constant.
  const programMinimumMonthly = options.programMinimumMonthly != null
    && Number.isFinite(Number(options.programMinimumMonthly))
    && Number(options.programMinimumMonthly) >= 0
    ? Number(options.programMinimumMonthly)
    : Number(LAWN_PRICING_V2.programMinimumMonthly);
  const programMinimumAnnual = applyProgramMinimum
    && Number.isFinite(programMinimumMonthly) && programMinimumMonthly > 0
    ? Math.round(programMinimumMonthly * 12 * 100) / 100
    : 0;
  // Bermuda suppression adder: eligibility is the St. Augustine track only.
  // The adder rides INSIDE the lawn line (annual/monthly recomputed from the
  // raised per-app), so WaveGuard discounting, plan-rate sum semantics, and
  // the audit shape all see one lawn price. Suppression materials are not in
  // the cost-floor model (floors are disarmed; margin stays reporting-only).
  const bsCfg = LAWN_PRICING_V2.bermudaSuppression || {};
  const bermudaSuppressionEligible = normalizedTrack === 'st_augustine';
  const bermudaRemovalLive = require('../../config/feature-gates').lawnBermudaRemovalLive?.() === true;
  let bermudaSuppressionPerApp = 0;
  if (bermudaSuppression === true && bermudaSuppressionEligible) {
    // Gate enforcement lives HERE, the deepest chokepoint, so every entry
    // point — the V2 translator, persisted estimateData.engineInputs
    // replays, direct generateEstimate/priceLawnCare callers — hits the
    // same wall (codex: translator-only enforcement was bypassable).
    // failClosed rides the persistence rethrow rail, never CLIENT_FALLBACK.
    // Shared parser so the UI-availability check and enforcement can never
    // disagree on what counts as "on".
    if (!require('../../config/feature-gates').gateEnvValue('GATE_BERMUDA_SUPPRESSION')) {
      const err = new Error('Bermudagrass suppression is not enabled on this environment (GATE_BERMUDA_SUPPRESSION) — uncheck the add-on or flip the gate.');
      err.statusCode = 400;
      err.code = 'BERMUDA_SUPPRESSION_GATED';
      err.failClosed = true;
      throw err;
    }
    // A selected add-on must price POSITIVE or fail the calculation — a
    // malformed admin edit to the DB knobs (missing key, non-numeric, zero)
    // silently zeroing the adder would return a successful unchanged lawn
    // price for a checked option (codex #3272 r1). Fail closed instead;
    // persistence rethrows failClosed errors rather than CLIENT_FALLBACK.
    const base = Number(bsCfg.perAppBase);
    const per1000 = Number(bsCfg.perAppPer1000Sqft);
    const adder = Math.round((base + per1000 * (lawnSqFt / 1000)) * 100) / 100;
    if (!Number.isFinite(base) || base < 0 || !Number.isFinite(per1000) || per1000 < 0 || !(adder > 0)) {
      const err = new Error('Bermudagrass suppression pricing knobs are invalid (lawn_pricing_v2.bermudaSuppression) — fix perAppBase/perAppPer1000Sqft; a selected add-on never silently prices $0.');
      err.statusCode = 400;
      err.code = 'BERMUDA_SUPPRESSION_KNOBS_INVALID';
      err.failClosed = true;
      throw err;
    }
    bermudaSuppressionPerApp = adder;
  }
  // Add-on spray cost for margin reporting (gate on only). Added to the cost the
  // margin and the WaveGuard "looks low" check read, never to the cost-floor
  // details: floors stay exactly what they were without the add-on.
  const bermudaRemovalCost = bermudaRemovalLive && bermudaSuppressionPerApp > 0
    ? calcBermudaRemovalAnnualCost(lawnSqFt)
    : 0;
  // Discount scope mirrors lookupLawnBracket: armed AND inside the table —
  // above LAWN_TABLE_MAX_SQFT the discount (and therefore its floor-lift
  // resolution) does not apply (owner ruling 2026-08-07 on #3274), unless
  // the edge-parity schedule is rolled back, which restores the
  // _FREQ_DISCOUNT everywhere-semantics the lift shipped with.
  const cadenceDiscountArmed = marketSchedule.cadenceFreqDiscountArmed
    && (lawnSqFt <= LAWN_TABLE_MAX_SQFT || !marketSchedule.edgeParityFloorArmed);
  // The market rows that price this lawn (one lawn price lane): the grass's own for a quote saved before the rule.
  const marketTrack = lawnMarketTrack(normalizedTrack, options);
  const tierCalcs = TIER_LIST.map((t) => {
    const tc = LAWN_TIERS[t];
    if (!tc) return null;
    const tierAnnualBudget = lawnMaterialBudget(normalizedTrack, tc.freq);
    const market = lookupLawnBracket(lawnSqFt, tc.index, marketTrack, marketSchedule);
    const marketMonthly = market.monthly;
    const marketAnnual = Math.round(marketMonthly * 12);
    // Cost-plus mode: the basis is the ONLY source of tuning numbers; the
    // caller's options are not passed on.
    const costFloorOpts = costPlusBasis
      ? { costPlusBasis }
      : { ...options, ...(Number.isFinite(Number(options.lawnMaterialCostPerK)) ? {} : { annualMaterialBudget: tierAnnualBudget }) };
    const costFloorDetails = calcLawnAnnualCostFloorDetails(lawnSqFt, normalizedTrack, tc.freq, property, costFloorOpts);
    const costFloorAnnual = costFloorDetails.minimumCollectedAnnualPrice;
    // Every mechanism that can set this cadence's price, as [name, annual].
    // The highest one sets it; on a tie the earlier one names it. A price
    // that is not the market's is charged in whole dollars per application.
    // Cost-plus mode adds list = cost / (1 - listMargin) and the per-visit
    // minimum, and keeps the collected-margin floor as a list candidate: a
    // listMargin set under the floor margin must not list a line below a 35%
    // margin. Discounts no longer stop at it (owner 2026-11-02); the engine
    // reports a discounted line that lands under it.
    const costPlusListAnnual = costPlusKnobs
      ? Math.ceil(roundMoney(costFloorDetails.annualCost / (1 - costPlusKnobs.listMargin)) / tc.freq) * tc.freq
      : null;
    const [base, baseAnnual] = [
      ['MARKET', marketAnnual],
      ...(costPlusKnobs ? [['COST_PLUS_LIST', costPlusListAnnual], ['MINIMUM_PER_VISIT', costPlusKnobs.minimumPerVisit * tc.freq]] : []),
      ...(useLawnCostFloor || costPlusKnobs ? [['COST_FLOOR', costFloorAnnual]] : []),
    ].reduce((best, candidate) => (candidate[1] > best[1] ? candidate : best));
    let ann = base === 'MARKET' ? marketAnnual : Math.ceil(baseAnnual / tc.freq) * tc.freq;
    const programMinimumApplied = programMinimumAnnual > 0 && ann < programMinimumAnnual;
    if (programMinimumApplied) ann = Math.ceil(programMinimumAnnual / tc.freq) * tc.freq;
    return {
      t, tc, market, marketMonthly, marketAnnual, costFloorDetails, costFloorAnnual, base, programMinimumApplied, ann,
      costPlusListAnnual, cadenceLadderLiftApplied: false,
    };
  }).filter(Boolean);

  // Cadence-ladder lift under ARMED cost floors (codex #3274 r3 P2). Each
  // cadence floors independently above, so a live useLawnCostFloor re-arm
  // could invert the per-application ladder the frequency discount promises
  // (e.g. a floored 9x per-app landing ABOVE the 6x per-app). Floors only
  // ever raise, so the resolution direction is UP: lift the lower-frequency
  // legs until the same relations lookupLawnBracket enforces on market
  // lookups hold on the floored results — no cadence is ever lowered below
  // its own floor. Order matters: enhanced lifts against premium first, then
  // standard lifts against the (possibly lifted) enhanced and premium.
  // Disarmed floors — today's prod default (owner 2026-07-17) — skip this
  // entirely, and the lift rides the discount arm switch so migrate:down
  // restores the pre-discount floor behavior bit-for-bit.
  if (cadenceDiscountArmed && tierCalcs.some((c) => c.base !== 'MARKET')) {
    const byTier = {};
    for (const calc of tierCalcs) byTier[calc.t] = calc;
    const lift = (leg, neededAnnual) => {
      if (!leg || !(neededAnnual > leg.ann)) return;
      leg.ann = Math.ceil(neededAnnual / leg.tc.freq) * leg.tc.freq;
      leg.cadenceLadderLiftApplied = true;
    };
    const { standard, enhanced, premium } = byTier;
    // pa12 <= pa9  ⇔  ann9 >= ann12 * 9/12
    if (enhanced && premium) lift(enhanced, premium.ann * (enhanced.tc.freq / premium.tc.freq));
    // pa9 <= 0.96*pa6  ⇔  ann6 >= ann9 / 1.44 ; pa12 <= 0.92*pa6  ⇔  ann6 >= ann12 / 1.84
    if (standard && enhanced) lift(standard, enhanced.ann / LAWN_ENHANCED_MONTHLY_CAP_RATIO);
    if (standard && premium) lift(standard, premium.ann / LAWN_PREMIUM_MONTHLY_CAP_RATIO);
  }

  const allTiers = tierCalcs.map((calc) => {
    const { t, tc, market, marketMonthly, marketAnnual, costFloorDetails, costFloorAnnual, base, programMinimumApplied, cadenceLadderLiftApplied, costPlusListAnnual } = calc;
    // A cadence-lifted leg outranks its own mechanisms in the label: its
    // final annual exceeds whatever floor/minimum/market set it, so
    // stamping the leg MARKET_TABLE (or COST_FLOOR) would store a
    // non-market price as market-derived with no record of the lift
    // (codex #3274 r4 P2).
    const setBy = (cadenceLadderLiftApplied && 'CADENCE_LADDER_LIFT') || (programMinimumApplied && 'PROGRAM_MINIMUM') || base;
    const [pricingBasis, pricingSource] = {
      CADENCE_LADDER_LIFT: [LAWN_PRICING_V2.pricingMode, 'CADENCE_LADDER_LIFT'],
      PROGRAM_MINIMUM: ['PROGRAM_MINIMUM_MONTHLY', 'PROGRAM_MINIMUM'],
      COST_PLUS_LIST: ['COST_PLUS_LIST_MARGIN', 'COST_PLUS_LIST'],
      MINIMUM_PER_VISIT: ['MINIMUM_PER_VISIT_PRICE', 'MINIMUM_PER_VISIT'],
      COST_FLOOR: [LAWN_PRICING_V2.pricingMode, 'COST_FLOOR'],
      MARKET: [market.pricingBasis, market.pricingSource],
    }[setBy];
    let { ann } = calc;
    // Bermuda suppression bakes into the per-app AFTER floor/minimum
    // resolution — the adder is add-on revenue, never a way to satisfy them.
    // INTENTIONAL plan-spread pricing (owner ruling 2026-08-07, "a number
    // baked into the per application"): the adder raises EVERY application's
    // price, annualizing the program — the plan then INCLUDES up to 2
    // suppression treatments per growing season (the label ceiling) plus the
    // week-5-6 inspection, the same way plan pricing already spreads
    // seasonal work (pre-emergent, fungicide windows) across level
    // payments. It is NOT a per-treatment fee: on a 12x plan the owner
    // chose +adder x 12/yr as the program's annual price, with material
    // cost ~$6.54/1,000 sqft per treatment x2 covered by it. Display and
    // completion billing agree by construction — both read the same raised
    // per-app.
    if (bermudaSuppressionPerApp > 0) ann = Math.round((ann + bermudaSuppressionPerApp * tc.freq) * 100) / 100;
    const perApp = Math.round(ann / tc.freq * 100) / 100;
    return {
      bermudaSuppressionPerApp: bermudaSuppressionPerApp > 0 ? bermudaSuppressionPerApp : null,
      ...(bermudaRemovalCost > 0 ? { bermudaRemovalAnnualCost: bermudaRemovalCost } : {}),
      cadenceLadderLiftApplied: cadenceLadderLiftApplied || undefined,
      tier: t,
      index: tc.index,
      visits: tc.freq,
      freq: tc.freq,
      perApp,
      annual: ann,
      monthly: Math.round(ann / 12 * 100) / 100,
      label: tc.label,
      recommended: t === selectedTier,
      pricingBasis,
      pricingSource,
      programMinimumApplied,
      programMinimumMonthly: programMinimumAnnual > 0 ? programMinimumMonthly : null,
      marketMonthly,
      marketAnnual,
      marketSource: market.pricingSource,
      costFloorAnnual,
      costFloorApplied: base === 'COST_FLOOR',
      costFloorDetails,
      minimumCollectedAnnualPrice: costFloorAnnual,
      ...(costPlusKnobs
        ? {
          costPlusListApplied: setBy === 'COST_PLUS_LIST',
          listMargin: costPlusKnobs.listMargin,
          costPlusListAnnual,
        }
        : {}),
    };
  }).filter(Boolean);
  const tiers = includeHiddenTiers
    ? allTiers
    : allTiers.filter(t => !LAWN_TIERS[t.tier]?.hidden);
  const selected = tiers.find(t => t.tier === selectedTier) || tiers.find(t => t.tier === 'enhanced') || tiers[0];
  const monthly = selected.monthly;
  const annual = selected.annual;
  const perApp = selected.perApp;
  const selectedCosts = selected.costFloorDetails?.reportedCost || {};
  const selectedAnnualCost = (Number.isFinite(Number(selectedCosts.annualCost)) ? Number(selectedCosts.annualCost) : annualCost)
    + bermudaRemovalCost;
  const margin = annual > 0 ? (annual - selectedAnnualCost) / annual : 0;
  const customQuoteFlag = lawnSqFt > LAWN_TABLE_MAX_SQFT;
  const display = LAWN_TRACK_DISPLAY[normalizedTrack] || LAWN_TRACK_DISPLAY.st_augustine;
  // Review gate (mirrors the pest confidence gate's contract): LOW-graded turf
  // is a provenance guess (county prior / lot fallback / implausible vision),
  // not a measurement — it may not produce a customer-ready price unreviewed.
  // A FIELD_VERIFY_TURF_SQFT flag parks at ANY grade: computeTurfArea emits it
  // on MEDIUM when a vision estimate had to be capped to the plausible max
  // (codex P1 — client mirror parity). MEDIUM without the flag (the ordinary
  // vision measurement) stays unparked by design; whether it should carry a
  // softer signal is an open owner ruling.
  const lowConfidenceTurf = String(property.turfConfidence || '').toUpperCase() === 'LOW'
    || (Array.isArray(property.turfFlags) && property.turfFlags.includes('FIELD_VERIFY_TURF_SQFT'));
  // GATE_LAWN_V13 has no bahia program (Celsius and Blindside are not labeled for bahiagrass), so a
  // new bahia lawn plan is never a normal priced quote: it parks for review (owner 2026-09-30:
  // bahia is dropped from the lawn program). The table price stays for the reviewer.
  const bahiaNoProgram = !skipBahiaNoProgramReview && require('../lawn-program').bahiaHasNoProgram(matchedTrack);
  const manualReviewReasons = [
    ...(bahiaNoProgram ? ['lawn_v13_bahia_no_program'] : []),
    ...(grassTypeWasDefaulted ? ['unknown_grass_type_priced_st_augustine'] : []),
    ...(lowConfidenceTurf ? ['low_confidence_turf_requires_field_verification'] : []),
  ];
  const requiresManualReview = manualReviewReasons.length > 0;

  return {
    service: 'lawn_care',
    track: normalizedTrack,
    grassCode: display.code,
    grassType: display.label,
    requestedGrassType: requestedGrassType || null,
    grassTypeWasDefaulted,
    requiresManualReview,
    manualReviewReasons,
    // The ENFORCED flag: v1-legacy-mapper's quoteRequiredItems, the
    // estimate-delivery send guard, and the client pages' deep scan all key
    // on quoteRequired/requiresCustomQuote — requiresManualReview alone is
    // advisory there (GH codex P1). Staff resolve it via the authored-
    // proposal path (clearQuoteRequirementFlags in admin-estimates).
    ...(requiresManualReview
      ? { requiresCustomQuote: true, customQuoteReason: manualReviewReasons[0] }
      : {}),
    tier: selected.tier,
    lawnSqFt,
    turfSf: lawnSqFt,
    turfEstimated: property.turfEstimated,
    turfConfidence: property.turfConfidence,
    turfBasis: property.turfBasis,
    frequency: LAWN_TIERS[selected.tier]?.freq ?? tierConfig.freq,
    monthly, annual, perApp,
    tiers,
    selected,
    recommended: selected,
    wgMonthly: selected.monthly,
    pricingBasis: selected.pricingBasis,
    pricingSource: selected.pricingSource,
    customQuoteFlag,
    // Cadence-independent by design: the per-app adder is the same on every
    // tier, and a tier-stamped annual would go stale when the customer accepts
    // a different cadence (annual = perApp x accepted tier's visits).
    bermudaSuppression: bermudaSuppressionPerApp > 0
      ? { perApp: bermudaSuppressionPerApp }
      : null,
    notes: [
      ...(customQuoteFlag
        ? [`Turf area exceeds ${LAWN_TABLE_MAX_SQFT.toLocaleString()} sq ft. Pricing was extrapolated and requires field verification/custom quote.`]
        : []),
      ...(bahiaNoProgram
        ? ['Bahiagrass has no v13 lawn program (Celsius and Blindside are not labeled for bahiagrass). A new bahia lawn plan needs review before it is sold.']
        : []),
      ...(grassTypeWasDefaulted
        ? [`Grass type "${requestedGrassType}" is not a supported track — priced off the St. Augustine table pending review.`]
        : []),
      ...(lowConfidenceTurf
        ? ['Turf area is a low-confidence estimate and requires field verification before this price is customer-ready.']
        : []),
      ...(bermudaSuppression === true && !bermudaSuppressionEligible
        ? ['Bermudagrass suppression applies to St. Augustine lawns only — not included in this price.']
        : []),
    ],
    // Read-only calibrated duration (tapered above 20k turf sf; never mutates cost floor or price).
    estimatedOnSiteMinutes: require('./service-duration')._internals.lawnOnSiteMinutes({ lawnSqFt }, property),
    marketMonthly: selected.marketMonthly,
    marketAnnual: selected.marketAnnual,
    // Lawn V2 is cost-floor authoritative; the bracket table is reference-only.
    // Exposed as a nested object (per pricing spec) so consumers can show an
    // old-vs-new comparison without mistaking it for the charged price. Flat
    // marketMonthly/marketAnnual above are retained for back-compat.
    marketReference: {
      monthly: selected.marketMonthly,
      annual: selected.marketAnnual,
      perApp: Math.round((selected.marketAnnual / (LAWN_TIERS[selected.tier]?.freq ?? tierConfig.freq)) * 100) / 100,
      source: selected.marketSource || 'MARKET_TABLE',
    },
    costFloorAnnual: selected.costFloorAnnual,
    costFloorApplied: selected.costFloorApplied,
    programMinimumApplied: selected.programMinimumApplied === true,
    programMinimumMonthly: selected.programMinimumMonthly ?? null,
    costs: {
      annualMaterial: roundMoney(selectedCosts.annualMaterial ?? scaledMaterial),
      annualLabor: roundMoney(selectedCosts.annualLabor ?? annualLabor),
      annualDrive: roundMoney(selectedCosts.annualDrive ?? 0),
      annualEquipment: roundMoney(selectedCosts.annualEquipment ?? 0),
      annualCallbackReserve: roundMoney(selectedCosts.annualCallbackReserve ?? 0),
      annualAdmin: roundMoney(selectedCosts.annualAdmin ?? GLOBAL.ADMIN_ANNUAL),
      ...(bermudaRemovalCost > 0 ? { annualBermudaRemoval: roundMoney(bermudaRemovalCost) } : {}),
      total: roundMoney(selectedAnnualCost),
    },
    minimumCollectedAnnualPrice: selected.minimumCollectedAnnualPrice,
    pricingMode: selected.costFloorDetails?.pricingMode,
    pricingVersion: selected.costFloorDetails?.pricingVersion,
    margin: Math.round(margin * 1000) / 1000,
    marginFloorOk: margin >= GLOBAL.MARGIN_FLOOR,
  };
}

// ============================================================
// TREE & SHRUB
// ============================================================
function hasNonNegativePricingNumber(value) {
  return value !== undefined &&
    value !== null &&
    value !== '' &&
    Number.isFinite(Number(value)) &&
    Number(value) >= 0;
}

function hasPositivePricingNumber(value) {
  return value !== undefined &&
    value !== null &&
    value !== '' &&
    Number.isFinite(Number(value)) &&
    Number(value) > 0;
}

function normalizeTreeShrubEnum(value, fallback = '') {
  return String(value || fallback || '').trim().toLowerCase();
}

function getTreeShrubShrubDensity(property = {}) {
  return normalizeTreeShrubEnum(
    property.shrubDensity || property.features?.shrubs,
    'moderate'
  );
}

function getTreeShrubComplexity(property = {}) {
  return normalizeTreeShrubEnum(
    property.complexity || property.landscapeComplexity || property.features?.complexity,
    'standard'
  );
}

function normalizeTreeShrubPressure(value) {
  return normalizeTreeShrubEnum(value).replace(/[\s-]+/g, '_');
}

function hasKnownTreeShrubPressure(property = {}) {
  const directSignals = [
    property.pestPressure,
    property.diseasePressure,
    property.features?.pestPressure,
    property.features?.diseasePressure,
  ];
  for (const signal of directSignals) {
    if (signal === true) return true;
    const normalized = normalizeTreeShrubPressure(signal);
    if (normalized && !['false', 'no', 'none', 'low', 'unknown'].includes(normalized)) {
      return true;
    }
  }

  const overallPressure = normalizeTreeShrubPressure(
    property.overallPestPressure || property.features?.overallPestPressure
  );
  return ['high', 'very_high', 'severe'].includes(overallPressure);
}

function estimateTreeShrubBedAreaFromLot(property = {}, knobs = null) {
  const lotSqFt = Number(property.lotSqFt) || 0;
  if (lotSqFt <= 0) return null;

  const shrubDensity = getTreeShrubShrubDensity(property);
  const complexity = getTreeShrubComplexity(property);
  const density = BED_DENSITY[shrubDensity] || BED_DENSITY.moderate;
  let pct = density.basePct;
  if (complexity === 'complex' || complexity === 'moderate') pct += density.complexAdd;

  // Open-area basis (owner audit 2026-10-21): lot − footprint − hardscape
  // when the property carries them (the calculatePropertyProfile shape);
  // a bare { lotSqFt } caller still prices on the gross lot. See
  // property-calculator.js#treeShrubBedBasisSqFt. A replayed pre-audit
  // quote (knobs.lotBedBasis 'gross_lot') keeps the gross-lot basis it was
  // sent with (Codex #6398 r2).
  const basisSqFt = knobs && knobs.lotBedBasis === 'gross_lot'
    ? lotSqFt
    : treeShrubBedBasisSqFt(
      lotSqFt,
      treeShrubFootprintOf(property),
      property.hardscape,
    );
  const rawBedArea = Math.max(0, Math.round(basisSqFt * pct));
  // Owner ruling 2026-08-10: never clamped — the pricer routes large areas
  // (>= BED_AREA_REVIEW_SQFT) to manual review instead.
  return { bedArea: rawBedArea, rawBedArea, basisSqFt };
}

// Quote-time T&S knob reader: a finite number inside [min, max], else null.
function treeShrubKnobNumber(value, min, max) {
  const n = Number(value);
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
}

// The fallback bed size a quote with no bed signal prices. A replayed quote
// carries its own stamped size (options.knobs.fallbackBedSqFt); fresh quotes
// use the live pricing_config value (TREE_SHRUB.fallbackBedSqFt, default 1200).
function treeShrubFallbackBedSqFt(knobs) {
  const stamped = treeShrubKnobNumber(knobs && knobs.fallbackBedSqFt, 100, 20000);
  if (stamped !== null) return stamped;
  const live = treeShrubKnobNumber(TREE_SHRUB.fallbackBedSqFt, 100, 20000);
  return live !== null ? live : TREE_SHRUB_FALLBACK_BED_SQFT;
}

// The treeDensity→count backstop a quote prices with: a stamped table replays
// verbatim (each key a non-negative whole number ≤ 50), else the live table.
function treeShrubDensityCountsFor(knobs) {
  const stamped = knobs && knobs.treeDensityCounts;
  if (stamped && typeof stamped === 'object') {
    const out = {};
    let valid = true;
    for (const key of ['none', 'light', 'moderate', 'heavy']) {
      const n = Number(stamped[key]);
      if (!Number.isInteger(n) || n < 0 || n > 50) { valid = false; break; }
      out[key] = n;
    }
    if (valid) return out;
  }
  return { ...(TREE_SHRUB.treeDensityCounts || {}) };
}

// The footprint the T&S open-parcel basis prices on: the caller-vouched one
// when the profile carries it (public quote: server-measured), else the
// profile's own footprint.
function treeShrubFootprintOf(property = {}) {
  return property.treeShrubFootprintSqFt ?? property.footprint ?? property.footprintSqFt;
}

// Open-parcel coverage guard shared by the residential and commercial T&S
// pricers (Codex #6398 security P2 / r3): the public quote takes homeSqFt
// from an unauthenticated body, so an inflated footprint shrinks a lot-based
// bed and the price. Footprint + hardscape above half the lot is implausible
// for a parcel — the caller prices what the inputs say but parks the line.
function openParcelCoverageOverHalfLot(property = {}) {
  const lot = Number(property.lotSqFt) || 0;
  const fp = Number(treeShrubFootprintOf(property));
  const hs = Number(property.hardscape);
  const covered = (Number.isFinite(fp) && fp > 0 ? fp : 0) + (Number.isFinite(hs) && hs > 0 ? hs : 0);
  return lot > 0 && covered > lot * 0.5 ? { lot, covered } : null;
}
const OPEN_PARCEL_COVERAGE_REASON = 'open_parcel_basis_footprint_over_half_lot';
// The caller said it has NO trusted footprint for the open-parcel basis
// (public quote with no server-measured building): the bed was inferred
// from a footprint nobody vouched for, so the line parks for review rather
// than publishing (Codex #6398 security r11).
const OPEN_PARCEL_UNTRUSTED_FOOTPRINT_REASON = 'open_parcel_basis_unconfirmed_footprint';
const OPEN_PARCEL_UNTRUSTED_FOOTPRINT_WARNING = 'The lot-based bed area was priced on an unconfirmed building footprint — confirm the home size before sending.';
function openParcelReviewFor(property, lotBedBasis) {
  if (lotBedBasis === 'gross_lot') return { reasons: [], warnings: [] };
  const reasons = []; const warnings = [];
  const coverage = openParcelCoverageOverHalfLot(property);
  if (coverage) { reasons.push(OPEN_PARCEL_COVERAGE_REASON); warnings.push(openParcelCoverageWarning(coverage)); }
  if (property.treeShrubFootprintTrusted === false) { reasons.push(OPEN_PARCEL_UNTRUSTED_FOOTPRINT_REASON); warnings.push(OPEN_PARCEL_UNTRUSTED_FOOTPRINT_WARNING); }
  return { reasons, warnings };
}
function openParcelCoverageWarning({ lot, covered }) {
  const sq = (v) => `${Math.round(Number(v)).toLocaleString()} sq ft`;
  return `Building footprint + hardscape (${sq(covered)}) cover more than half the ${sq(lot)} lot;`
    + ' the lot-based bed area was priced on the remaining open parcel — confirm the home and lot sizes.';
}

function treeShrubFallbackWarning(sqft) {
  return `Tree & Shrub bed area was not provided; fallback ${Math.round(sqft).toLocaleString('en-US')} sqft was used.`;
}

function resolveTreeShrubBedArea(property = {}, warnings = [], knobs = null) {
  const sourceHint = normalizeTreeShrubEnum(property.bedAreaSource);
  const fallbackSqFt = treeShrubFallbackBedSqFt(knobs);
  if (sourceHint === 'fallback') {
    warnings.push(treeShrubFallbackWarning(fallbackSqFt));
    return {
      bedArea: fallbackSqFt,
      bedAreaSource: 'fallback',
      pricingConfidence: 'low',
      requiresManualReview: true,
    };
  }

  if (hasPositivePricingNumber(property.bedArea)) {
    // Resolve source from the upstream hint so the lot-derived label from
    // calculatePropertyProfile survives the explicit-bedArea branch and
    // priceTreeShrub can distinguish a lot-density inference from a
    // customer-supplied estimate.
    let bedAreaSource;
    if (sourceHint === 'lot_based') bedAreaSource = 'lot_based';
    else if (sourceHint === 'estimated') bedAreaSource = 'estimated';
    else bedAreaSource = 'explicit';
    const pricingConfidence = bedAreaSource === 'explicit' ? 'high' : 'medium';
    return {
      bedArea: Number(property.bedArea),
      bedAreaSource,
      pricingConfidence,
      requiresManualReview: false,
    };
  }

  const estimatedBedAreaValue = hasPositivePricingNumber(property.estimatedBedArea)
    ? property.estimatedBedArea
    : property.estimatedBedAreaSf;
  if (hasPositivePricingNumber(estimatedBedAreaValue)) {
    // Owner ruling 2026-08-10: no clamp — priced in full; large areas route
    // to review via bed_area_at_or_above_8000 in priceTreeShrub.
    return {
      bedArea: Number(estimatedBedAreaValue),
      bedAreaSource: 'estimated',
      pricingConfidence: 'medium',
      requiresManualReview: false,
    };
  }

  const lotEstimate = estimateTreeShrubBedAreaFromLot(property, knobs);
  if (lotEstimate) {
    return {
      bedArea: lotEstimate.bedArea,
      bedAreaSource: 'lot_based',
      pricingConfidence: 'medium',
      requiresManualReview: false,
    };
  }

  warnings.push(treeShrubFallbackWarning(fallbackSqFt));
  return {
    bedArea: fallbackSqFt,
    bedAreaSource: 'fallback',
    pricingConfidence: 'low',
    requiresManualReview: true,
  };
}

// Internal: full recommendation result with reason codes. The recommended
// tier is always the mandated 6-visit Standard; the reason codes are advisory
// signals (admin UI, customer proposal) that the property warrants the full
// program (Light 4x and 9x are retired for new sales — replay only). `recommendTreeShrubTier` is the
// back-compat string-returning wrapper used by older callers and tests.
function evaluateTreeShrubTierRecommendation(property = {}, knobs = null) {
  // 6-visit Standard is the MANDATED default program (protocol six_x). We
  // always recommend it. The 4-visit Light tier was retired
  // for new sales 2026-09-24 and is priced only to replay the grandfathered
  // quarterly plan. The reason codes below are retained for admin/customer
  // surfaces as "signals the property warrants the full 6x program"; they
  // never change the tier.
  let bedArea = 0;
  let bedAreaFromFallback = false;
  if (hasPositivePricingNumber(property.bedArea)) {
    bedArea = Number(property.bedArea);
  } else if (hasPositivePricingNumber(property.estimatedBedArea)) {
    bedArea = Number(property.estimatedBedArea);
  } else if (hasPositivePricingNumber(property.estimatedBedAreaSf)) {
    bedArea = Number(property.estimatedBedAreaSf);
  } else {
    const lotEstimate = estimateTreeShrubBedAreaFromLot(property);
    if (lotEstimate && lotEstimate.bedArea > 0) {
      bedArea = lotEstimate.bedArea;
    } else {
      bedArea = treeShrubFallbackBedSqFt(knobs);
      bedAreaFromFallback = true;
    }
  }
  const heavyDensity = getTreeShrubShrubDensity(property) === 'heavy';
  const complex = ['moderate', 'complex'].includes(getTreeShrubComplexity(property));
  const highTreeCount = Number(property.treeCount || property.features?.treeCount || 0) >= 8;
  const difficultAccess = normalizeTreeShrubEnum(property.access || property.features?.access) === 'difficult';
  const knownPressure = hasKnownTreeShrubPressure(property);

  const reasons = [];
  if (bedArea >= 2000) reasons.push('bed_area_at_or_above_2000');
  if (heavyDensity) reasons.push('heavy_density');
  if (complex) reasons.push('moderate_or_complex_property');
  if (highTreeCount) reasons.push('tree_count_at_or_above_8');
  if (difficultAccess) reasons.push('difficult_access');
  if (knownPressure) reasons.push('high_pest_pressure');
  if (bedAreaFromFallback) reasons.push('fallback_bed_area_used');

  // Standard (6x) is the mandate — never auto-escalate or auto-downsell.
  const recommendedTier = TREE_SHRUB.recommendedTier || TREE_SHRUB.defaultTier || 'standard';

  return { recommendedTier, recommendationReasons: reasons };
}

function recommendTreeShrubTier(property = {}) {
  return evaluateTreeShrubTierRecommendation(property).recommendedTier;
}

// Structured warning codes for retired tiers. Emitted alongside the prose
// warning so downstream consumers (admin UI, log aggregation, dashboards) can
// match on a stable identifier. The legacy `premium` code is retained for
// back-compat; premium (12x) maps to the 6-visit Standard, while enhanced
// (9x, off new quotes since 2026-12-24) still prices as itself for saved data.
const TS_PREMIUM_DEPRECATED_WARNING_CODE = 'tree_shrub_premium_deprecated_mapped_to_standard';
// Kept for saved-payload consumers that filter on the historical code;
// nothing emits it now.
const TS_ENHANCED_DEPRECATED_WARNING_CODE = 'tree_shrub_enhanced_deprecated_mapped_to_standard';

function normalizeTreeShrubTier(requestedTier, warnings = [], warningCodes = []) {
  const normalized = normalizeTreeShrubEnum(requestedTier, TREE_SHRUB.defaultTier || 'standard');
  if (normalized === 'premium') {
    warnings.push('Premium Tree & Shrub has been retired; the 6-visit Standard plan was used.');
    warningCodes.push(TS_PREMIUM_DEPRECATED_WARNING_CODE);
    return { tier: 'standard', legacyTierRequested: 'premium' };
  }
  if (!TREE_SHRUB.tiers[normalized]) throw new Error(`Unknown T&S tier: ${requestedTier}`);
  return { tier: normalized, legacyTierRequested: null };
}

function priceTreeShrub(property, options = {}) {
  property = property || {};
  const warnings = [];
  const warningCodes = [];
  const access = normalizeTreeShrubEnum(options.access || property.access || property.features?.access, 'easy');
  // treeCount drives labor minutes AND the per-tree material term (v4.6).
  // When no count is supplied at all, fall back to an estimate from the
  // property's treeDensity enum instead of silently pricing zero trees.
  const treeCountRaw = options.treeCount ?? property.treeCount ?? property.features?.treeCount;
  let treeCount;
  let treeCountSource = 'explicit';
  if (treeCountRaw === undefined || treeCountRaw === null || String(treeCountRaw).trim() === '') {
    const treeDensity = normalizeTreeShrubEnum(
      property.treeDensity || property.features?.trees || property.features?.treeDensity, ''
    );
    // A replayed quote keeps the density→count table it was sent with
    // (stamped pricingKnobs.treeDensityCounts; the 2026-10-21 audit moved the
    // live table from 3/6/10 to 2/4/6 — Codex #6398 r2).
    const densityCount = treeShrubDensityCountsFor(allowedPricerKnobs(options))[treeDensity];
    if (densityCount !== undefined && densityCount > 0) {
      treeCount = densityCount;
      treeCountSource = 'density_estimate';
      warnings.push(`Tree count was not provided; estimated ${densityCount} trees from ${treeDensity} tree density.`);
    } else {
      treeCount = 0;
      treeCountSource = treeDensity ? 'density_estimate' : 'default_zero';
    }
  } else {
    treeCount = Math.max(0, Number(treeCountRaw) || 0);
  }
  const recommendationInput = {
    ...property,
    access,
    treeCount,
    features: {
      ...(property.features || {}),
      access,
      treeCount,
    },
  };
  // Quote-time knob snapshot (options.knobs) beats the live config. These
  // knobs mutate global constants, and estimate-public replays stored engine
  // inputs through generateEstimate on every view/accept — without an
  // input-level override an admin flip would re-price an ALREADY-SENT quote
  // and then lock/bill the new amount. Same input-first replay mechanism the
  // lawn/pest floor state uses (estimate-public#savedFloorReplayOverrides).
  const knobs = allowedPricerKnobs(options) || {};
  const knobNumber = treeShrubKnobNumber;
  const { recommendedTier, recommendationReasons } = evaluateTreeShrubTierRecommendation(recommendationInput, knobs);
  const requestedTier = options.tier || recommendedTier;
  const { tier, legacyTierRequested } = normalizeTreeShrubTier(requestedTier, warnings, warningCodes);
  const tierConfig = TREE_SHRUB.tiers[tier];

  const bedAreaInfo = resolveTreeShrubBedArea(property, warnings, knobs);
  const bedArea = bedAreaInfo.bedArea;

  // v4.7: shrub density now multiplies the MEASURED-bed terms (per-sqft
  // material + the bedArea-derived minutes) — previously it only shaped the
  // lot-based bed estimate, so a known bed area erased the difference
  // between sparse and packed plantings. Ships neutral (all factors 1).
  // MEASURED sources only: lot_based bed area is ALREADY density-scaled by
  // estimateTreeShrubBedAreaFromLot (10/18/25% of lot), so a factor there
  // would apply density twice; the fallback bed size is a guess, not a
  // measurement, and gets no adjustment either.

  const shrubDensity = getTreeShrubShrubDensity(property);
  const densityEligibleSource = bedAreaInfo.bedAreaSource === 'explicit'
    || bedAreaInfo.bedAreaSource === 'estimated';
  const snapshotDensityFactor = knobNumber(knobs.densityFactor, 0.5, 2);
  const densityFactor = snapshotDensityFactor !== null
    ? snapshotDensityFactor
    : (densityEligibleSource ? (TREE_SHRUB.densityFactors?.[shrubDensity] ?? 1) : 1);

  // v4.7 routine palm-care reserve. The service-line option wins (the
  // estimator's T&S line carries what the caller actually said), then the
  // property record. This is palms-on-property for the recurring program —
  // NOT palm_injection's treated-palm count with its mandatory-measurement
  // override machinery (resolvePalmCount); that stays palm_injection
  // semantics. Absent / invalid reads as 0 palms, zeroing both reserve
  // terms. treeCount is NON-palm trees wherever both are supplied — the
  // per-tree material term and this reserve must never both bill one palm.
  const palmCountRaw = options.palmCount
    ?? property.palmCount ?? property.palmInventory?.palmCount ?? property.features?.palmCount;
  const palmCountParsed = Number(palmCountRaw);
  // Engine-side defense matching the intent/public contracts' 1–200 bound:
  // an oversized count from any producer clamps (with a warning) instead of
  // scaling reserve dollars without limit.
  let palmCount = Number.isInteger(palmCountParsed) && palmCountParsed > 0 ? palmCountParsed : 0;
  if (palmCount > 200) {
    warnings.push(`Palm count ${palmCount} exceeds the 200-palm residential bound; clamped to 200.`);
    palmCount = 200;
  }
  const palmCountSource = palmCount > 0
    ? (options.palmCount !== undefined && options.palmCount !== null && String(options.palmCount).trim() !== ''
      ? 'service_line' : 'property')
    : 'none';
  const liveReserve = TREE_SHRUB.routinePalmCareReserve || {};
  const snapshotPerPalmAnnual = knobNumber(knobs.perPalmAnnual, 0, 200);
  const snapshotPalmMinutes = knobNumber(knobs.minutesPerPalmVisit, 0, 10);
  const snapshotLargePalmFactor = knobNumber(knobs.largePalmFactor, 1, 5);
  const palmReserve = {
    perPalmAnnual: snapshotPerPalmAnnual !== null ? snapshotPerPalmAnnual : (liveReserve.perPalmAnnual ?? 0),
    minutesPerPalmVisit: snapshotPalmMinutes !== null ? snapshotPalmMinutes : (liveReserve.minutesPerPalmVisit ?? 0),
    largePalmFactor: snapshotLargePalmFactor !== null ? snapshotLargePalmFactor : (liveReserve.largePalmFactor ?? 1),
  };
  // Of those palms, the admin estimate's count of LARGE ones (canopy wider
  // than ~15 ft; owner ruling 2026-09-26 — never asked of customers). Each
  // counts as largePalmFactor regular palms in the ARMED reserve terms
  // below; the unarmed legacy fold, the review gate and every displayed
  // palm count stay physical palms. More large palms than palms clamps.
  const largePalmParsed = Number(options.largePalmCount);
  const largePalmCount = Number.isInteger(largePalmParsed) && largePalmParsed > 0
    ? Math.min(largePalmParsed, palmCount) : 0;
  const palmUnits = palmCount + largePalmCount * (palmReserve.largePalmFactor - 1);
  // Neutral-rollout bridge (pre-push P0): before v4.7 the intent prompt
  // classified stated palms INTO treeCount, so they priced the generic
  // per-tree material + 1.5 min/visit. The producers now split the counts,
  // and with a reserve term unarmed those palms would price as NOTHING —
  // an immediate underprice. While a term is unarmed, SERVICE-LINE palms
  // fold back into the matching legacy term (byte-identical to the
  // pre-split quote, tier factors included). Property-level palm counts
  // stay out while unarmed — they never fed T&S pricing, so folding them
  // in would be the opposite un-neutrality.
  //
  // The two legs arm INDEPENDENTLY (P0 r7): arming only perPalmAnnual must
  // not silently delete the legacy palm LABOR, and arming only
  // minutesPerPalmVisit must not delete the legacy palm MATERIAL. Each leg
  // is either reserve-priced or legacy-priced, never neither.
  const palmMaterialArmed = (palmReserve.perPalmAnnual ?? 0) > 0;
  const palmLaborArmed = (palmReserve.minutesPerPalmVisit ?? 0) > 0;
  const palmReserveActive = palmMaterialArmed || palmLaborArmed;
  const foldablePalmCount = palmCountSource === 'service_line' ? palmCount : 0;
  // De-duplicated NON-PALM tree base. A density-INFERRED treeCount cannot
  // be trusted to exclude palms — treeDensity describes woody plants
  // generally, so those inferred trees may BE the palms being counted
  // separately. It is suppressed whenever palms are actually PRICED:
  //  - unarmed: only service-line palms price (folded into the legacy
  //    term), so only they suppress — property palms don't price at all
  //    while unarmed, leaving the inferred trees as the sole (pre-v4.7,
  //    unchanged) charge (P0 r8).
  //  - armed: every palm prices through the reserve, so a property-lookup
  //    shape (property palmCount + treeDensity) must not ALSO bill those
  //    plants as inferred trees (P0 r9/r10).
  // A caller-stated non-palm treeCount is real signal and always survives.
  // The suppression is PER LEG (P0 r11): with only the material knob armed,
  // labor palms still ride the legacy minutes, so the labor leg must keep
  // its inferred trees — suppressing both legs off either knob deleted the
  // unarmed leg's cost, the same class of bug as r7.
  const inferredTrees = treeCountSource === 'density_estimate';
  const suppressFor = (legArmed) => inferredTrees
    && (foldablePalmCount > 0 || (legArmed && palmCount > 0));
  // A LOOKUP-sourced palm count (draft-builder, owner ruling 2026-10-05) must
  // never lower the plant total below the density estimate: one trusted palm
  // on a property whose density says ~10 trees would otherwise suppress all
  // 10 and price a single plant. The palms price as palms, so only the
  // palms' share comes off the inferred tree count, on both legs and
  // whether or not the reserve is armed. A caller-stated count keeps the
  // suppression above (replayed sent quotes depend on it).
  const palmsFromLookup = options.palmCountFromLookup === true && palmCountSource === 'service_line';
  const lookupNetTrees = inferredTrees && palmsFromLookup ? Math.max(treeCount - palmCount, 0) : null;
  const materialBaseTreeCount = lookupNetTrees ?? (suppressFor(palmMaterialArmed) ? 0 : treeCount);
  const laborBaseTreeCount = lookupNetTrees ?? (suppressFor(palmLaborArmed) ? 0 : treeCount);
  // Per-leg counts: palms ride the legacy per-tree term only where their
  // replacement is still unarmed.
  const materialTreeCount = materialBaseTreeCount + (palmMaterialArmed ? 0 : foldablePalmCount);
  const laborTreeCount = laborBaseTreeCount + (palmLaborArmed ? 0 : foldablePalmCount);
  const palmMinutesPerVisit = Math.round((palmLaborArmed ? palmUnits : 0) * (palmReserve.minutesPerPalmVisit ?? 0));

  const accessMin = TREE_SHRUB.accessMinutes[access] || 0;
  const onSiteMin = Math.max(
    25,
    20 + Math.round((bedArea / 500) * densityFactor) + Math.round(laborTreeCount * 1.5) + palmMinutesPerVisit + accessMin,
  );

  const frequency = tierConfig.frequency;
  // Protocol-derived ANNUAL material model (v4.6); every term is already
  // amortized across the year — do NOT multiply by frequency. See
  // constants.js TREE_SHRUB block for the per-term derivation.
  const materialModel = TREE_SHRUB.materialModel || {};
  const tierMaterialFactor = tier === 'light' ? (materialModel.lightFactor ?? 0.75)
    : tier === 'enhanced' ? (materialModel.enhancedFactor ?? 1.25)
    : 1;
  // Palm reserve material sits OUTSIDE the tier factor: it budgets the
  // annual palm nutrition/systemic calendar, which doesn't grow with extra
  // foliar visits — the per-visit palm labor already scales with frequency.
  // While the MATERIAL leg is unarmed, service-line palms ride the per-tree
  // term inside the tier factor instead (materialTreeCount — pre-split).
  const palmReserveAnnual = (palmReserve.perPalmAnnual ?? 0) * (palmMaterialArmed ? palmUnits : 0);
  const modeledMaterialCost = (
    (materialModel.fixedAnnual ?? 15)
    + (materialModel.perTreeAnnual ?? 4) * materialTreeCount
    + (materialModel.perSqFtAnnual ?? 0.055) * bedArea * densityFactor
  ) * tierMaterialFactor + palmReserveAnnual;
  const materialCost = Math.max(frequency * 10, modeledMaterialCost);

  const laborPerVisit = GLOBAL.LABOR_RATE * ((onSiteMin + 10) / 60);
  const laborAnnual = laborPerVisit * frequency;

  // Callback reserve mirrors the commercial pricers' knob; 0 until real
  // residential callback data earns a value (Phase-1 audit found zero).
  const snapshotCallbackReserve = knobNumber(knobs.callbackReservePerVisit, 0, 50);
  const callbackReservePerVisit = snapshotCallbackReserve !== null
    ? snapshotCallbackReserve
    : (TREE_SHRUB.callbackReservePerVisit ?? 0);
  const callbackReserveAnnual = callbackReservePerVisit * frequency;

  const annualDirectCost = materialCost + laborAnnual + callbackReserveAnnual;
  // Admin-INCLUSIVE margin target (v4.6): price = (direct + admin) / (1 - target).
  // The displayed margin below equals marginTarget exactly when no floor binds.
  // A replayed quote keeps the target it was SENT at (options.knobs — the
  // 2026-10-21 move from 0.45 to 0.40 must not reprice a sent estimate on
  // view/accept; Codex #6398); fresh quotes read the live config.
  const snapshotMarginTarget = knobNumber(knobs.marginTarget, 0.05, 0.95);
  const marginTarget = snapshotMarginTarget !== null
    ? snapshotMarginTarget
    : (TREE_SHRUB.marginTarget ?? GLOBAL.MARGIN_TARGET_TS ?? 0.40);
  const baseAnnualPrice = (annualDirectCost + GLOBAL.ADMIN_ANNUAL) / (1 - marginTarget);
  const monthlyCalc = baseAnnualPrice / 12;
  // Monthly floor is a PRE-DISCOUNT list-price floor — discounts may take the
  // collected price below this floor, but only as far as the post-discount
  // T&S margin guard (discount-engine.js#applyMarginGuard) permits.
  const monthly = Math.max(tierConfig.monthlyFloor, roundMoney(monthlyCalc));
  const annual = roundMoney(monthly * 12);
  const internalPerVisitRevenue = roundMoney(annual / frequency);
  const baseMarginRaw = annual > 0 ? (annual - annualDirectCost - GLOBAL.ADMIN_ANNUAL) / annual : 0;
  const baseMargin = roundRatio(baseMarginRaw);

  // Manual review reasons — structured codes that mirror the prose warnings
  // already pushed into `warnings`. Reason codes are stable identifiers for
  // dashboards and routing logic; warnings stay human-readable.
  const manualReviewReasonsSet = new Set();
  if (bedAreaInfo.bedAreaSource === 'fallback' || bedAreaInfo.requiresManualReview) {
    manualReviewReasonsSet.add('missing_bed_area_fallback');
  }
  // Owner ruling 2026-08-10: bed areas are never clamped. Large areas price
  // IN FULL and carry a review marker — the routing (draft-builder,
  // lead-estimate-automation, public-quote) refuses to auto-send a line
  // with manualReviewReasons, so a big measurement gets human eyes without
  // being silently underpriced.
  const bedSqFtText = (value) => `${Math.round(Number(value)).toLocaleString()} sq ft`;
  if (bedArea >= BED_AREA_REVIEW_SQFT) {
    manualReviewReasonsSet.add('bed_area_at_or_above_8000');
    warnings.push(
      `Tree & Shrub bed area of ${bedSqFtText(bedArea)} is at or above the ${bedSqFtText(BED_AREA_REVIEW_SQFT)} review threshold.`
      + ' It was priced IN FULL — confirm the measurement.',
    );
  }
  // Open-parcel basis guard (Codex security P2 on #6398): the public quote
  // takes homeSqFt from an unauthenticated body, so an inflated footprint
  // shrinks the lot-based bed and the price. A footprint + hardscape above
  // half the lot is implausible for a residential parcel — price it as
  // entered but park the line for review so it never auto-sends. Only when
  // the open parcel IS the basis: a pre-change quote replayed on its stamped
  // gross-lot basis was not priced on the open parcel, so the guard must not
  // change the review state of an already-issued quote (Codex #6398 r6).
  if (bedAreaInfo.bedAreaSource === 'lot_based') {
    const review = openParcelReviewFor(property, knobs.lotBedBasis === 'gross_lot' ? 'gross_lot' : 'open_parcel');
    for (const reason of review.reasons) manualReviewReasonsSet.add(reason);
    warnings.push(...review.warnings);
  }
  // Plant-count review gate. Unarmed: trees plus SERVICE-LINE palms only —
  // exactly what the pre-split classification counted (property palms never
  // reached T&S pricing, so counting them would change neutral behavior).
  // Armed: property palms drive real material/labor too, so a property with
  // 20 known palms must trip the gate rather than auto-price a big job.
  // Same de-duplicated base, taking the LARGER leg count so a half-armed
  // config errs toward review rather than away from it.
  const gatePlantCount = Math.max(materialBaseTreeCount, laborBaseTreeCount)
    + (palmReserveActive ? palmCount : foldablePalmCount);
  if (gatePlantCount >= 15) {
    manualReviewReasonsSet.add('tree_count_at_or_above_15');
    warnings.push('High tree count; manual review recommended.');
  }
  if (access === 'difficult' && bedArea >= 4000) {
    manualReviewReasonsSet.add('difficult_access_large_bed_area');
    warnings.push('Difficult access with large bed area; manual review recommended.');
  }
  // Call pipeline: the caller named no palm count and no trusted lookup count
  // exists, so a zero here means "unknown", not "no palms". The reserve
  // priced nothing; a human counts palms on the aerial photo before sending.
  if (options.palmCountUnverified === true && palmCount === 0) {
    manualReviewReasonsSet.add('palm_count_unverified');
    warnings.push('Palm count not verified; count palms on the aerial photo before sending.');
  }
  const manualReviewReasons = [...manualReviewReasonsSet];
  const manualReview = manualReviewReasons.length > 0;

  return {
    service: 'tree_shrub',
    tier,
    selectedTier: tier,
    ...(legacyTierRequested ? { legacyTierRequested } : {}),
    recommendedTier,
    recommendationReasons,
    recommended: tier === recommendedTier,
    // Light (4x/quarterly) is hidden:true (owner directive 2026-09-24) — out
    // of the default offered list, same as priceLawnCare's customer-facing
    // tiers array. options.includeHiddenTiers (the internal/legacy escape
    // hatch, mirroring priceLawnCare's) restores the full key set for a
    // caller that genuinely needs it (e.g. rendering the one grandfathered
    // quarterly customer's existing plan).
    availableTiers: options.includeHiddenTiers
      ? Object.keys(TREE_SHRUB.tiers)
      : Object.keys(TREE_SHRUB.tiers).filter((k) => !TREE_SHRUB.tiers[k].hidden),
    frequency,
    // Expose visitsPerYear (mirrors `frequency`) so cost/audit consumers that
    // key off visits — admin-pricing-config margin preview, estimate-pricing
    // -audit visitsFor — read the real cadence instead of a stale fallback.
    visitsPerYear: frequency,
    bedArea,
    bedAreaUsed: bedArea,
    bedAreaSource: bedAreaInfo.bedAreaSource,
    pricingConfidence: bedAreaInfo.pricingConfidence,
    bedAreaConfidence: bedAreaInfo.pricingConfidence,
    treeCount,
    treeCountSource,
    materialTreeCount,
    laborTreeCount,
    shrubDensity,
    densityFactor,
    palmCount,
    largePalmCount,
    palmCountSource,
    ...(palmsFromLookup ? { palmCountFromLookup: true } : {}),
    palmReserveActive,
    palmMaterialArmed,
    palmLaborArmed,
    // Quote-time knob snapshot. Persisted with the estimate so a later
    // admin flip cannot re-price an already-sent quote on replay
    // (estimate-public#savedFloorReplayOverrides injects these back).
    pricingKnobs: {
      densityFactor,
      perPalmAnnual: palmReserve.perPalmAnnual ?? 0,
      minutesPerPalmVisit: palmReserve.minutesPerPalmVisit ?? 0,
      largePalmFactor: palmReserve.largePalmFactor,
      callbackReservePerVisit,
      // The bed size a no-bed-signal quote prices (1,200 since 2026-10-05,
      // 2,000 before). Stamped so a replay of a sent fallback quote keeps
      // its original size.
      fallbackBedSqFt: treeShrubFallbackBedSqFt(knobs),
      // The admin-inclusive margin the quote priced at (0.40 since the
      // 2026-10-21 owner audit; 0.45 before). Stamped so a sent quote
      // replays its own target, never the live one.
      marginTarget,
      // The two inferred-input rules the same audit changed, stamped for the
      // same reason: a lot-based bed on the open parcel (gross lot before)
      // and the treeDensity→count backstop (3/6/10 before).
      lotBedBasis: (knobs.lotBedBasis === 'gross_lot') ? 'gross_lot' : 'open_parcel',
      treeDensityCounts: treeShrubDensityCountsFor(knobs),
    },
    access,
    onSiteMin,
    estimatedOnSiteMinutes: Number.isFinite(Number(onSiteMin)) && Number(onSiteMin) > 0 ? Math.round(Number(onSiteMin)) : null,
    materialModel: {
      fixedAnnual: materialModel.fixedAnnual ?? 15,
      perTreeAnnual: materialModel.perTreeAnnual ?? 4,
      perSqFtAnnual: materialModel.perSqFtAnnual ?? 0.055,
      tierFactor: tierMaterialFactor,
      densityFactor,
      perPalmAnnual: palmReserve.perPalmAnnual ?? 0,
      minutesPerPalmVisit: palmReserve.minutesPerPalmVisit ?? 0,
    },
    monthly,
    annual,
    internalPerVisitRevenue,
    perApp: internalPerVisitRevenue,
    costs: {
      materialCost: roundMoney(materialCost),
      laborCost: roundMoney(laborAnnual),
      palmReserveCost: roundMoney(palmReserveAnnual),
      callbackReserveCost: roundMoney(callbackReserveAnnual),
      adminCost: GLOBAL.ADMIN_ANNUAL,
      directCost: roundMoney(annualDirectCost),
      totalWithAdmin: roundMoney(annualDirectCost + GLOBAL.ADMIN_ANNUAL),
      total: roundMoney(annualDirectCost + GLOBAL.ADMIN_ANNUAL),
    },
    marginTarget,
    baseMargin,
    margin: baseMargin,
    marginFloorOk: baseMarginRaw >= (TREE_SHRUB.marginFloor || GLOBAL.MARGIN_FLOOR),
    requiresManualReview: manualReview,
    manualReview,
    manualReviewReasons,
    warnings: [...new Set(warnings)],
    ...(warningCodes.length > 0 ? { warningCodes: [...new Set(warningCodes)] } : {}),
  };
}

// ============================================================
// COMMERCIAL LAWN — cost-buildup auto-pricer (constants COMMERCIAL_LAWN)
// ============================================================
// Reuses the shared lawn cost-floor arithmetic with commercial knobs. Prices
// ALL commercial turf (no size cap, owner directive 2026-06-28) and flags the
// result as an estimate to be confirmed on site. Turf basis is the same
// property.turfSf the residential pricer reads (profile-resolved: measured →
// lawnSqFt → satellite estimate → lot-derived), so accuracy on large commercial
// rides on the satellite estimate — hence pricingConfidence + the disclaimer.
function resolveCommercialTurfSqFt(property = {}) {
  const candidates = [
    ['turfSf', property.turfSf],
    ['lawnSqFt', property.lawnSqFt],
    ['estimatedTurfSf', property.estimatedTurfSf],
  ];
  for (const [basis, raw] of candidates) {
    // Respect an explicit numeric value INCLUDING 0 — turf measured as absent
    // (all-hardscape lot) is authoritative and must price at the account
    // minimum, not fall through to an invented lot-based estimate. Only a
    // genuinely missing value (null/undefined/'') falls through.
    if (raw === null || raw === undefined || raw === '') continue;
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) {
      return {
        turfSf: n,
        turfBasis: property.turfBasis || basis,
        estimated: basis === 'turfSf' ? !!property.turfEstimated : true,
      };
    }
  }
  const lot = Number(property.lotSqFt);
  if (Number.isFinite(lot) && lot > 0) {
    // No measured/estimated turf: assume ~45% of the lot is maintained turf.
    return { turfSf: Math.round(lot * 0.45), turfBasis: 'commercialLotFallback', estimated: true };
  }
  return { turfSf: 8000, turfBasis: 'commercialDefault', estimated: true };
}

function priceCommercialLawn(property = {}, options = {}) {
  const cfg = COMMERCIAL_LAWN;
  const { turfSf, turfBasis, estimated } = resolveCommercialTurfSqFt(property);
  // Admin apps/year override (estimator "Lawn cadence override"). Labor, drive,
  // and reserves scale with the visit count; the annual material budget is
  // turf-driven and stays constant (the same agronomic program spread over the
  // sold visit count). Billing stays monthly (annual/12) at any cadence.
  const visits = Number.isFinite(options.lawnVisits) && options.lawnVisits > 0
    ? options.lawnVisits
    : cfg.programVisits;
  const annualMaterial = cfg.materialAnnualPerK * (turfSf / 1000);
  const materialCostPerVisit = annualMaterial / visits;

  const floor = computeLawnCostFloor({
    lawnSqFt: turfSf,
    visits,
    materialCostPerVisit,
    laborMinutesBase: cfg.laborMinutesBase,
    laborMinutesPer1000Sqft: cfg.laborMinutesPerK,
    complexityMinutes: 0,
    laborRate: GLOBAL.LABOR_RATE,
    routeDriveMinutes: cfg.routeDriveMinutes,
    callbackReservePerVisit: cfg.callbackReservePerVisit,
    equipmentReservePerVisit: cfg.equipmentReservePerVisit,
    adminAnnual: cfg.adminAnnual,
    targetGrossMargin: cfg.targetGrossMargin,
  });

  const computedAnnual = floor.minimumCollectedAnnualPrice;
  // Floors are disarmed (owner 2026-08-17, extends the 2026-07-17 no-floors
  // ruling to commercial) — minApplied is a report-only signal, never a clamp
  // for NEW pricing. options.floorsArmed re-arms the clamp for saved-estimate
  // replays only (savedFloorReplayOverrides): an outstanding tokenized
  // estimate quoted at the minimum must keep its quoted price.
  const minApplied = computedAnnual < cfg.minAnnual;
  const annual = roundMoney(allowedPricerFlag(options, 'floorsArmed') ? Math.max(cfg.minAnnual, computedAnnual) : computedAnnual);
  const monthly = roundMoney(annual / 12);
  const perApp = roundMoney(annual / visits);
  const margin = annual > 0 ? roundRatio((annual - floor.annualCost) / annual) : 0;
  const pricingConfidence = (turfSf > cfg.lowConfidenceTurfSf || estimated) ? 'LOW' : 'MEDIUM';

  return {
    service: 'commercial_lawn',
    name: 'Commercial Turf Treatment Program',
    originalRequestedService: 'lawn_care',
    propertyType: 'commercial',
    isCommercial: true,
    commercialSubtype: options.commercialSubtype || property.commercialSubtype || null,
    commercialPricingMode: 'auto_estimate',
    estimatedPricing: true,
    // Flat commercial pricing — never WaveGuard/recurring-discountable. Carried
    // so the accept/recurring helpers exclude it from % discounts even where a
    // service key normalizes to "lawn".
    discountable: false,
    excludeFromPctDiscount: true,
    quoteRequired: false,
    requiresManualReview: false,
    // Reframe (owner 2026-07-01): a TURF HEALTH program, not "8 fertilizer
    // visits" — SWFL N/P fertilizer rules are LOCAL (Jun 1–Sep 30 N/P blackout in
    // Naples/Charlotte/Sarasota/Cape Coral/unincorp. Lee, but Collier has no
    // N-ban), so "varies by season … and local fertilizer ordinances" is the safe
    // wording. Also disambiguates from mowing/maintenance.
    detail: 'Fertilization, weed control, and insect control for commercial turf. Visit contents vary by season, turf condition, product label, and local fertilizer ordinances. Does not include mowing, edging, trimming, or landscape maintenance. Estimated from property data — final price confirmed on site.',
    disclaimer: 'Estimated from property data — final price confirmed on site.',
    turfSf,
    turfBasis,
    turfEstimated: estimated,
    frequency: visits,
    visitsPerYear: visits,
    monthly,
    annual,
    perApp,
    perVisit: perApp,
    pricingBasis: 'COMMERCIAL_COST_BUILDUP',
    pricingConfidence,
    minApplied,
    // Durable provenance for the floor replay (codex #3432 r6 P0): an armed
    // replay's output may be persisted back over the stored rows, so the
    // stamp — not the (replay-added) post-split fields — carries the legacy
    // evidence forward. Once legacy, always legacy.
    ...(options.floorsArmed === true ? { legacyFloorArmed: true } : {}),
    // The app-mix breakdown describes the default 8-visit program; at an
    // overridden cadence the mix shifts on-site, so claiming the default
    // split would be wrong — omit it rather than misstate it.
    ...(visits === cfg.programVisits
      ? { program: { fertApps: 4, preEmergentApps: 2, postEmergentApps: 4, insectApps: 2 } }
      : {}),
    taxable: cfg.taxable,
    taxCategory: cfg.taxCategory,
    costs: {
      annualMaterial: roundMoney(floor.annualMaterial),
      annualLabor: roundMoney(floor.annualLabor),
      annualDrive: roundMoney(floor.annualDrive),
      annualCallbackReserve: roundMoney(floor.annualCallbackReserve),
      annualAdmin: roundMoney(floor.annualAdmin),
      total: roundMoney(floor.annualCost),
    },
    margin,
    marginFloorOk: margin >= cfg.targetGrossMargin - 0.01,
  };
}

// ============================================================
// COMMERCIAL PEST — cost-buildup auto-pricer (COMMERCIAL_PEST)
// ============================================================
// Building footprint (interior treatment) + perimeter (exterior barrier) drive
// the cost. Perimeter is taken from the profile when present, else derived from
// the footprint (square approximation) so the pricer is self-contained. Unlike
// commercial lawn/tree, commercial pest is TAXED in FL (the line carries
// taxable:true / taxCategory:'nonresidential_pest_control'; tax-calculator also
// applies 7% to commercial pest off isCommercial). Monthly is the commercial
// baseline cadence — the rep confirms the actual frequency on site.
function resolveCommercialPestFootprint(property = {}) {
  const res = resolvePestFootprint(property);
  const footprint = Number(res.footprint) || 0;
  // Perimeter: honor the profile-computed perimeter when positive, else derive
  // from the footprint (a square's perimeter = 4·√area) so a missing perimeter
  // never zeroes the exterior-barrier labor.
  const explicitPerimeter = Number(property.perimeter ?? property.perimeterLF ?? property.perimeterLf);
  const perimeterExplicit = Number.isFinite(explicitPerimeter) && explicitPerimeter > 0;
  const perimeter = perimeterExplicit
    ? explicitPerimeter
    : (footprint > 0 ? 4 * Math.sqrt(footprint) : 0);
  // TOTAL interior area, every floor (owner 2026-11-26, "fix all seven"). Interior treatment walks every floor,
  // so a two-story building is not a smaller job than a one-story building of the same square footage. Resolved
  // on its own, not from the footprint's source: a measured total living area wins (unless the lookup refused to
  // claim a footprint, whose summed aggregate is ambiguous), else a ground-floor footprint is multiplied by its
  // stories. A building-area field and the defaulted fallback keep the footprint (ambiguous, so no raise).
  const measuredTotal = property.footprintUnknown === true
    ? null
    : (positiveFiniteNumber(property.homeSqFt) ?? positiveFiniteNumber(property.livingAreaSqFt));
  const explicitFootprint = ['footprint', 'footprintSqFt'].includes(res.source);
  const stackedFootprint = explicitFootprint ? footprint * positiveStories(property.stories) : footprint;
  // A living-area source IS the total. With an explicit footprint beside it the total is capped at footprint x
  // stories: the profile clears footprintUnknown once a footprint is entered, so an association's summed area must
  // not price as one building's interior. Never below the footprint, so a one-story building keeps its price.
  const interiorArea = Math.max(
    footprint,
    !explicitFootprint && measuredTotal !== null ? measuredTotal : Math.min(measuredTotal ?? stackedFootprint, stackedFootprint),
  );
  return {
    footprint,
    interiorArea,
    perimeter,
    perimeterExplicit,
    footprintSource: res.source,
    // True when resolvePestFootprint fell back to its 2,000 sqft default — i.e.
    // NO usable building size was supplied. Commercial pest prices off the
    // BUILDING footprint (interior treatment), which (unlike turf/bed) is NOT
    // lot-derivable, so a defaulted footprint can't auto-price (see below).
    defaulted: res.wasDefaulted === true,
  };
}

function priceCommercialPest(property = {}, options = {}) {
  const cfg = COMMERCIAL_PEST;
  const { footprint, interiorArea: totalInteriorArea, perimeter, perimeterExplicit, footprintSource, defaulted } = resolveCommercialPestFootprint(property);
  // Interior labor and material scale with the TOTAL interior area; the exterior terms stay on the footprint and
  // perimeter. A stored estimate replayed as sold (options.legacyInteriorFootprint) keeps the footprint basis.
  const interiorArea = options.legacyInteriorFootprint === true ? footprint : totalInteriorArea;
  // Risk-type cadence override (office 4/yr … restaurant 12/yr); default 12.
  const visits = Number.isFinite(options.pestVisits) && options.pestVisits > 0 ? options.pestVisits : cfg.programVisits;
  // Interior service is customer-selectable (on by default, owner 2026-08-17).
  // Resolved BEFORE the size guard: exterior-only pricing is perimeter-driven,
  // so an explicit measured perimeter can auto-price it without a building
  // footprint (codex #3432 r3 P2).
  const interiorSelected = options.interiorService !== 'excluded';

  // No real building size → DON'T auto-price (and bill/prepay) off the 2,000 sqft
  // fallback, which is unrelated to the actual building. Fall back to a manual
  // quote until a building/home/footprint sqft is provided. (Lawn/tree are
  // lot-derivable so they still auto-price; pest is not.) A caller can also force
  // this via buildingSizeMeasured:false — the public wizard sets it when the
  // building size is its synthetic confirm-step default, which would otherwise
  // resolve as a real footprint (and could equally taint a profile-computed
  // perimeter, so that override stays absolute). The one auto-priceable
  // exception: an EXTERIOR-ONLY program with an explicit measured perimeter —
  // its buildup never reads the footprint.
  // allowEstimatedFootprint: a commercial suite sized off the business-type
  // default (estimator engine) — not measured, but a real footprint the
  // owner wants priced; generateEstimate grades the line LOW.
  const unmeasured = options.buildingSizeMeasured === false && options.allowEstimatedFootprint !== true;
  if (unmeasured || (defaulted && (interiorSelected || !perimeterExplicit))) {
    return {
      service: 'commercial_pest',
      name: 'Commercial Pest Control',
      originalRequestedService: 'pest_control',
      propertyType: 'commercial',
      isCommercial: true,
      commercialSubtype: options.commercialSubtype || property.commercialSubtype || null,
      commercialPricingMode: 'manual_quote',
      estimatedPricing: false,
      quoteRequired: true,
      requiresManualReview: true,
      autoQuoteRequiresAdminApproval: true,
      manualReviewReasons: ['commercial_pest_missing_building_footprint'],
      detail: 'Commercial pest pricing needs the building size — your Waves account manager will confirm the quote.',
      taxable: cfg.taxable,
      taxCategory: cfg.taxCategory,
      price: null,
      monthly: null,
      annual: null,
      perApp: null,
      pricingConfidence: 'LOW',
    };
  }

  // Exterior base component: perimeter barrier + monitoring. Carries the
  // per-visit overhead, drive, and annual admin — they're incurred whether or
  // not interior is selected.
  const extMaterialPerVisit = cfg.exterior.materialPerVisitBase;
  const extOnSiteMin = cfg.exterior.laborMinutesBase
    + cfg.exterior.laborMinutesPerimeterPer100Lf * (perimeter / 100);
  const extLaborPerVisit = GLOBAL.LABOR_RATE * ((extOnSiteMin + cfg.laborOverheadMinutesPerVisit) / 60);
  const drivePerVisit = GLOBAL.LABOR_RATE * (cfg.routeDriveMinutes / 60);

  // Interior service component: footprint-driven treatment time + product.
  // No overhead/drive/admin share — those ride the exterior base.
  const intMaterialPerVisit = cfg.interior.materialPerVisitBase
    + cfg.interior.materialPerKSqFtPerVisit * (interiorArea / 1000);
  const intOnSiteMin = cfg.interior.laborMinutesBase
    + cfg.interior.laborMinutesPerKSqFt * (interiorArea / 1000);
  const intLaborPerVisit = GLOBAL.LABOR_RATE * (intOnSiteMin / 60);

  const materialPerVisit = extMaterialPerVisit + intMaterialPerVisit;
  const onSiteMinCombined = extOnSiteMin + intOnSiteMin;

  const extAnnualCost = (extMaterialPerVisit + extLaborPerVisit + drivePerVisit) * visits + cfg.adminAnnual;
  const intAnnualCost = (intMaterialPerVisit + intLaborPerVisit) * visits;
  const combinedAnnualCost = extAnnualCost + intAnnualCost;

  const computedExteriorAnnual = extAnnualCost / (1 - cfg.targetGrossMargin);
  const computedCombinedAnnual = combinedAnnualCost / (1 - cfg.targetGrossMargin);
  // floorsArmed: saved-estimate replay of a pre-disarm floored quote
  // (savedFloorReplayOverrides) — clamp both variants so the replayed price
  // matches what was quoted. Never set for new pricing.
  const floorsArmed = options.floorsArmed === true;
  const exteriorOnlyAnnual = roundMoney(floorsArmed ? Math.max(cfg.minAnnual, computedExteriorAnnual) : computedExteriorAnnual);
  const combinedAnnual = roundMoney(floorsArmed ? Math.max(cfg.minAnnual, computedCombinedAnnual) : computedCombinedAnnual);

  // Both variants rounded once, deltas taken between the rounded values so the
  // customer-visible arithmetic is exact: exteriorOnly + add === combined.
  const variantFigures = (annualR, mins, detail) => ({
    annual: annualR,
    monthly: roundMoney(annualR / 12),
    perApp: roundMoney(annualR / visits),
    onSiteMin: roundMoney(mins),
    // Scope description travels with the variant so the toggle endpoint can
    // rewrite the stored row's customer-facing detail to match the sold scope.
    detail,
  });
  const combinedFigures = variantFigures(
    combinedAnnual,
    onSiteMinCombined,
    'Commercial pest program (interior service + exterior barrier + monitoring). Estimated from property data — final price confirmed on site.',
  );
  const exteriorFigures = variantFigures(
    exteriorOnlyAnnual,
    extOnSiteMin,
    'Commercial pest program (exterior barrier + monitoring; interior service available as an add-on). Estimated from property data — final price confirmed on site.',
  );
  // No snapshot on a defaulted footprint (exterior-only priced off an explicit
  // perimeter): the interior component would be priced off the 2,000 sqft
  // fallback, so the toggle must not offer it — adding interior goes through
  // the office with a real building size.
  const interiorOption = defaulted ? null : {
    key: 'interior_service',
    label: 'Interior service',
    selected: interiorSelected,
    annualAdd: roundMoney(combinedFigures.annual - exteriorFigures.annual),
    monthlyAdd: roundMoney(combinedFigures.monthly - exteriorFigures.monthly),
    perAppAdd: roundMoney(combinedFigures.perApp - exteriorFigures.perApp),
    combined: combinedFigures,
    exteriorOnly: exteriorFigures,
  };

  // All headline figures reflect the SELECTED scope — downstream margin checks
  // (IB estimate tools) and tech-time comparisons (pricing-reality-check,
  // estimate-actuals) read these and must see what was actually sold.
  const selected = interiorSelected ? combinedFigures : exteriorFigures;
  const annualCost = interiorSelected ? combinedAnnualCost : extAnnualCost;
  const computedAnnual = interiorSelected ? computedCombinedAnnual : computedExteriorAnnual;
  const annualMaterial = (interiorSelected ? materialPerVisit : extMaterialPerVisit) * visits;
  const annualLabor = (interiorSelected ? extLaborPerVisit + intLaborPerVisit : extLaborPerVisit) * visits;
  const annualDrive = drivePerVisit * visits;
  // Floors disarmed (owner 2026-08-17) — minApplied is report-only, never a clamp.
  const minApplied = computedAnnual < cfg.minAnnual;
  const { annual, monthly, perApp } = selected;
  const margin = annual > 0 ? roundRatio((annual - annualCost) / annual) : 0;
  // A defaulted footprint (exterior-only priced off an explicit perimeter)
  // is always LOW confidence — the building size itself is unverified.
  // A commercial suite sized off the business-type default is caught too,
  // but centrally — generateEstimate's single post-pricing pass grades
  // EVERY commercial line LOW when input.footprintSizeEstimated is true
  // (primary review of PR #4840 r5 P1: threading it into each pricer
  // individually left commercial termite-bait/rodent-bait ungraded).
  const pricingConfidence = (defaulted || footprint > cfg.lowConfidenceFootprintSf) ? 'LOW' : 'MEDIUM';

  return {
    service: 'commercial_pest',
    name: 'Commercial Pest Control',
    originalRequestedService: 'pest_control',
    propertyType: 'commercial',
    isCommercial: true,
    commercialSubtype: options.commercialSubtype || property.commercialSubtype || null,
    commercialPricingMode: 'auto_estimate',
    estimatedPricing: true,
    // Flat commercial pricing — never WaveGuard/recurring-discountable. Carried
    // so the accept/recurring helpers exclude it from % discounts even where a
    // service key normalizes to "pest".
    discountable: false,
    excludeFromPctDiscount: true,
    quoteRequired: false,
    requiresManualReview: false,
    detail: selected.detail,
    disclaimer: 'Estimated from property data — final price confirmed on site.',
    footprint,
    footprintUsed: footprint,
    interiorAreaUsed: interiorArea,
    footprintSource,
    footprintEstimated: defaulted,
    perimeter: roundMoney(perimeter),
    frequency: visits,
    visitsPerYear: visits,
    onSiteMin: selected.onSiteMin,
    monthly,
    annual,
    perApp,
    internalPerVisitRevenue: perApp,
    perVisit: perApp,
    // Sold-scope marker, present even when no interiorOption snapshot can be
    // offered (defaulted footprint + explicit perimeter): acceptance derives
    // the tech EXTERIOR ONLY preference from this, never from the optional
    // snapshot alone (codex #3432 r4 P1).
    interiorScope: interiorSelected ? 'included' : 'excluded',
    interiorOption,
    pricingBasis: 'COMMERCIAL_COST_BUILDUP',
    pricingConfidence,
    minApplied,
    // Durable floor-replay provenance (r6 P0) — see priceCommercialLawn.
    ...(floorsArmed ? { legacyFloorArmed: true } : {}),
    taxable: cfg.taxable,
    taxCategory: cfg.taxCategory,
    costs: {
      materialCost: roundMoney(annualMaterial),
      laborCost: roundMoney(annualLabor),
      driveCost: roundMoney(annualDrive),
      adminCost: cfg.adminAnnual,
      directCost: roundMoney(annualMaterial + annualLabor + annualDrive),
      total: roundMoney(annualCost),
      componentCosts: {
        exteriorAnnualCost: roundMoney(extAnnualCost),
        interiorAnnualCost: roundMoney(intAnnualCost),
      },
    },
    margin,
    marginFloorOk: margin >= cfg.targetGrossMargin - 0.01,
  };
}

// ============================================================
// COMMERCIAL MOSQUITO / TERMITE-BAIT / RODENT-BAIT — cost-buildup auto-pricers
// ============================================================
// Same FL-taxed cost-buildup + return shape as commercial pest; each supplies
// its own per-visit material $ and on-site labor minutes (driven by treatable
// area / perimeter / footprint). Mosquito's driver (treatable area) is
// lot-derivable so it ALWAYS prices; termite/rodent price off the building
// footprint and fall back to a manual quote when no real building size exists
// (mirrors priceCommercialPest, incl. the buildingSizeMeasured:false override).

// Build a priced commercial pest-family line from the supplied per-visit
// material $ and on-site minutes. Identical buildup/margin/shape across the
// three services (45% target margin, FL-taxed; floors report-only).
// Cadence word for a commercial visit count — used in customer-facing detail copy
// so a monthly program isn't described as quarterly after a risk-type override.
function commercialCadenceLabel(visits) {
  const v = Number(visits);
  if (v >= 12) return 'monthly';
  if (v >= 6) return 'bimonthly';
  if (v >= 4) return 'quarterly';
  return null;
}

function buildCommercialPestFamilyLine({ cfg, materialPerVisit, onSiteMin, service, name, originalRequestedService, detail, extra = {}, visits: visitsOverride, priceMultiplier = 1, floorsArmed = false }) {
  // Risk-type cadence override (commercial pest/rodent visits-per-year vary by
  // business type). Falls back to the program default when not supplied.
  const visits = Number.isFinite(visitsOverride) && visitsOverride > 0 ? visitsOverride : cfg.programVisits;
  // Risk multiplier (e.g. mosquito pressure): scales the VARIABLE cost buildup so
  // the target margin is preserved. Fixed admin overhead is not scaled. Default 1.
  const mult = Number.isFinite(priceMultiplier) && priceMultiplier > 0 ? priceMultiplier : 1;
  const laborPerVisit = GLOBAL.LABOR_RATE * ((onSiteMin + cfg.laborOverheadMinutesPerVisit) / 60);
  const drivePerVisit = GLOBAL.LABOR_RATE * (cfg.routeDriveMinutes / 60);
  const annualMaterial = materialPerVisit * visits * mult;
  const annualLabor = laborPerVisit * visits * mult;
  const annualDrive = drivePerVisit * visits * mult;
  const annualCost = annualMaterial + annualLabor + annualDrive + cfg.adminAnnual;
  const computedAnnual = annualCost / (1 - cfg.targetGrossMargin);
  // Floors disarmed (owner 2026-08-17) — minApplied is report-only, never a
  // clamp for new pricing; floorsArmed re-arms it for saved-estimate replays
  // only (savedFloorReplayOverrides — quoted prices must not drift).
  const minApplied = computedAnnual < cfg.minAnnual;
  const annual = roundMoney(floorsArmed === true ? Math.max(cfg.minAnnual, computedAnnual) : computedAnnual);
  const monthly = roundMoney(annual / 12);
  const perApp = roundMoney(annual / visits);
  const margin = annual > 0 ? roundRatio((annual - annualCost) / annual) : 0;
  return {
    service,
    name,
    originalRequestedService,
    propertyType: 'commercial',
    isCommercial: true,
    commercialPricingMode: 'auto_estimate',
    estimatedPricing: true,
    // Flat commercial pricing — never WaveGuard/recurring-discountable.
    discountable: false,
    excludeFromPctDiscount: true,
    quoteRequired: false,
    requiresManualReview: false,
    detail,
    disclaimer: 'Estimated from property data — final price confirmed on site.',
    frequency: visits,
    visitsPerYear: visits,
    onSiteMin: roundMoney(onSiteMin),
    monthly,
    annual,
    perApp,
    internalPerVisitRevenue: perApp,
    perVisit: perApp,
    pricingBasis: 'COMMERCIAL_COST_BUILDUP',
    minApplied,
    // Durable floor-replay provenance (r6 P0) — see priceCommercialLawn.
    ...(floorsArmed === true ? { legacyFloorArmed: true } : {}),
    taxable: cfg.taxable,
    taxCategory: cfg.taxCategory,
    costs: {
      materialCost: roundMoney(annualMaterial),
      laborCost: roundMoney(annualLabor),
      driveCost: roundMoney(annualDrive),
      adminCost: cfg.adminAnnual,
      directCost: roundMoney(annualMaterial + annualLabor + annualDrive),
      total: roundMoney(annualCost),
    },
    margin,
    marginFloorOk: margin >= cfg.targetGrossMargin - 0.01,
    ...extra,
  };
}

// Manual-quote fallback when no real building size exists (termite/rodent only —
// mirrors priceCommercialPest's defaulted-footprint branch).
function commercialPestFamilyManualLine({ service, name, originalRequestedService, cfg, reason, detail, commercialSubtype }) {
  return {
    service,
    name,
    originalRequestedService,
    propertyType: 'commercial',
    isCommercial: true,
    commercialSubtype: commercialSubtype || null,
    commercialPricingMode: 'manual_quote',
    estimatedPricing: false,
    quoteRequired: true,
    requiresManualReview: true,
    autoQuoteRequiresAdminApproval: true,
    manualReviewReasons: [reason],
    detail,
    taxable: cfg.taxable,
    taxCategory: cfg.taxCategory,
    price: null,
    monthly: null,
    annual: null,
    perApp: null,
    pricingConfidence: 'LOW',
  };
}

function priceCommercialMosquito(property = {}, options = {}) {
  const cfg = COMMERCIAL_MOSQUITO;
  const area = resolveMosquitoTreatableArea(property);
  const treatableSqFt = Math.max(0, Number(area.mosquitoTreatableSqFt) || 0);
  // Commercial mosquito auto-prices ONLY off a REAL measured outdoor area: an
  // explicit treatable area, or a positive area computed from a REAL lot. Any
  // softer basis is a fabricated/guessed number and must go to MANUAL review —
  // owner directive: never auto-BILL a commercial customer off a guessed area.
  // The non-real bases this rejects:
  //   • missing_or_zero_fallback → no area data at all.
  //   • lot_category_proxy / gross_lot_proxy → a lot-size BUCKET guess.
  //     getLotCategory() returns a category even for lotSqFt:0 (an admin/API
  //     estimate with homeSqFt but no parcel), yielding e.g. a 'SMALL' 6k-sqft
  //     proxy that is NOT a measurement.
  //   • lotSizeMeasured:false → a synthetic/default lot (the public wizard's
  //     sqft×4, lead-automation's DEFAULT_LOT_SQFT, the IB tool's homeSqFt*4).
  //     calculatePropertyProfile pre-derives property.mosquitoTreatableSqFt from
  //     input.lotSqFt, so in the engine path resolveMosquitoTreatableArea reports
  //     'explicit_mosquito_treatable_sqft' even for a synthetic lot — the FLAG
  //     (not the source) is what distinguishes synthetic from real, so it's
  //     checked separately from the source allowlist below.
  // CALLER CONTRACT: any caller that SYNTHESIZES a default lot when none was
  // supplied MUST pass lotSizeMeasured:false (real lot → true/omit) so this never
  // auto-bills off a guessed lot. public-quote / lead-estimate-automation /
  // intelligence-bar estimate-tools all do; property-lookup-v2 + customer-pricing-ai
  // pass a real-or-zero lot (no positive synthetic default), so a missing lot there
  // resolves to a rejected proxy/zero source above.
  const REAL_TREATABLE_AREA_SOURCES = new Set([
    'explicit_mosquito_treatable_sqft',
    'computed_lot_minus_footprint_hardscape',
  ]);
  const hasRealTreatableArea = treatableSqFt > 0
    && REAL_TREATABLE_AREA_SOURCES.has(area.source)
    && options.lotSizeMeasured !== false;
  if (!hasRealTreatableArea) {
    return commercialPestFamilyManualLine({
      service: 'commercial_mosquito',
      name: 'Commercial Mosquito',
      originalRequestedService: 'mosquito',
      cfg,
      reason: 'commercial_mosquito_missing_treatable_area',
      detail: 'Commercial mosquito pricing needs the lot or treatable outdoor area — your Waves account manager will confirm the quote.',
      commercialSubtype: options.commercialSubtype || property.commercialSubtype,
    });
  }
  // Mosquito pressure multiplier (rep-set): low 0.85 / normal 1.0 / high 1.35;
  // SEVERE (chronic complaint / preserve / mangrove / drainage) → manual quote.
  const pressure = resolveMosquitoPressureMultiplier(options.mosquitoPressure);
  if (pressure.forceManual) {
    return commercialPestFamilyManualLine({
      service: 'commercial_mosquito',
      name: 'Commercial Mosquito',
      originalRequestedService: 'mosquito',
      cfg,
      reason: 'commercial_mosquito_severe_pressure_manual_quote',
      detail: 'Severe mosquito pressure needs a site visit — your Waves account manager will confirm the quote.',
      commercialSubtype: options.commercialSubtype || property.commercialSubtype,
    });
  }
  return buildCommercialPestFamilyLine({
    cfg,
    priceMultiplier: pressure.multiplier,
    floorsArmed: options.floorsArmed === true,
    materialPerVisit: cfg.materialPerVisitBase + cfg.materialPerKSqFtPerVisit * (treatableSqFt / 1000),
    onSiteMin: cfg.laborMinutesBase + cfg.laborMinutesPerKSqFt * (treatableSqFt / 1000),
    service: 'commercial_mosquito',
    name: 'Commercial Mosquito',
    originalRequestedService: 'mosquito',
    detail: 'Commercial mosquito program (exterior barrier + larvicide). Estimated from property data — final price confirmed on site.',
    extra: {
      commercialSubtype: options.commercialSubtype || property.commercialSubtype || null,
      treatableSqFt,
      treatableSource: area.source,
      mosquitoPressureMultiplier: pressure.multiplier,
      pricingConfidence: (treatableSqFt > cfg.lowConfidenceTreatableSf || area.confidence === 'low') ? 'LOW' : 'MEDIUM',
    },
  });
}

// Commercial termite SCOPE-split (owner 2026-07-01 — liability control). Bond,
// warranty, and initial-install scopes carry liability that must be quoted from a
// site inspection + written proposal — never auto-billed. Inspection / monitoring
// / bait-monitoring (no warranty) auto-price via the perimeter cost-buildup below.
// Default when unset = bait_monitoring_no_warranty (auto). Admin-only in Phase 1b.
// The AUTO set is the single source of truth: anything NOT in it (the bond /
// warranty / initial-install liability scopes, or any unrecognized value) fails
// closed to a manual quote.
const COMMERCIAL_TERMITE_AUTO_SCOPES = new Set(['inspection_only', 'monitoring_only', 'bait_monitoring_no_warranty']);
const DEFAULT_COMMERCIAL_TERMITE_SCOPE = 'bait_monitoring_no_warranty';
const COMMERCIAL_TERMITE_SCOPE_MANUAL_DETAIL = 'Termite bond, warranty, or bait-system installation requires a site inspection and written proposal — your Waves account manager will confirm the quote.';
const COMMERCIAL_TERMITE_SCOPE_AUTO_NOTE = 'Treatment, bait-system installation, bond, warranty, or damage coverage require a site inspection and written proposal.';

// Empty/undefined → the auto default (backward compatible: the public path and
// pre-scope estimates never send a scope). A recognized scope passes through
// (lower-cased). An unrecognized NON-EMPTY scope (typo, tampered saved JSON, or a
// future liability scope not yet whitelisted) is returned as-is so the pricer
// FAILS CLOSED to a manual quote below — a liability control must never
// auto-price a scope it does not recognize.
function normalizeCommercialTermiteScope(scope) {
  const s = String(scope || '').trim().toLowerCase();
  return s || DEFAULT_COMMERCIAL_TERMITE_SCOPE;
}

function priceCommercialTermiteBait(property = {}, options = {}) {
  const cfg = COMMERCIAL_TERMITE_BAIT;
  // Liability gate takes priority over building-size auto-pricing. Auto-price ONLY
  // a recognized auto scope; every other value — the explicit bond/warranty/
  // initial-install liability scopes AND any unrecognized scope — fails closed to
  // a manual quote (site inspection + written proposal required).
  const termiteScope = normalizeCommercialTermiteScope(options.termiteScope);
  if (!COMMERCIAL_TERMITE_AUTO_SCOPES.has(termiteScope)) {
    return commercialPestFamilyManualLine({
      service: 'commercial_termite_bait',
      name: 'Commercial Termite Bait Monitoring',
      originalRequestedService: 'termite_bait',
      cfg,
      reason: 'commercial_termite_scope_requires_manual_quote',
      detail: COMMERCIAL_TERMITE_SCOPE_MANUAL_DETAIL,
      commercialSubtype: options.commercialSubtype || property.commercialSubtype,
    });
  }
  // Admin-entered termite measurements (services.termite.measurements →
  // footprintSqFt / perimeterLF) take precedence over the property-derived
  // building size: an operator who measured the building on a lot-only estimate
  // must auto-price off that measurement (not fall to a manual quote), and a
  // divergent homeSqFt must never override the supplied termite values. Perimeter
  // is termite's cost driver; footprint only sets pricing confidence here.
  const measuredFootprint = Number(options.footprintSqFt);
  const measuredPerimeter = Number(options.perimeterLF);
  const hasMeasuredFootprint = Number.isFinite(measuredFootprint) && measuredFootprint > 0;
  const hasMeasuredPerimeter = Number.isFinite(measuredPerimeter) && measuredPerimeter > 0;
  const hasTermiteMeasurement = hasMeasuredFootprint || hasMeasuredPerimeter;
  const resolved = resolveCommercialPestFootprint(hasTermiteMeasurement
    ? {
        ...property,
        // Set BOTH footprint aliases so the measurement wins over any existing
        // property.footprint (resolvePestFootprint reads `footprint` first).
        ...(hasMeasuredFootprint ? { footprint: measuredFootprint, footprintSqFt: measuredFootprint } : {}),
        // A measured perimeter wins. Otherwise, when only a measured FOOTPRINT is
        // supplied, CLEAR any property.perimeter (computed from the top-level home
        // size) so resolveCommercialPestFootprint re-derives the perimeter from the
        // measured footprint (4·√area) — else a corrected footprint would still
        // price the monitoring line off the stale home-derived perimeter.
        ...(hasMeasuredPerimeter
          ? { perimeter: measuredPerimeter }
          : (hasMeasuredFootprint ? { perimeter: undefined, perimeterLF: undefined, perimeterLf: undefined } : {})),
      }
    : property);
  const { footprint, perimeter } = resolved;
  const footprintSource = hasMeasuredFootprint ? 'termite_measurement' : resolved.footprintSource;
  // A supplied termite measurement means a real building exists — don't fall to a
  // manual quote even on a lot-only estimate or under buildingSizeMeasured:false.
  if (!hasTermiteMeasurement && (resolved.defaulted || options.buildingSizeMeasured === false)) {
    return commercialPestFamilyManualLine({
      service: 'commercial_termite_bait',
      name: 'Commercial Termite Bait Monitoring',
      originalRequestedService: 'termite_bait',
      cfg,
      reason: 'commercial_termite_missing_building_footprint',
      detail: 'Commercial termite monitoring needs the building size — your Waves account manager will confirm the quote.',
      commercialSubtype: options.commercialSubtype || property.commercialSubtype,
    });
  }
  return buildCommercialPestFamilyLine({
    cfg,
    floorsArmed: options.floorsArmed === true,
    materialPerVisit: cfg.materialPerVisitBase + cfg.materialPer100LfPerVisit * (perimeter / 100),
    onSiteMin: cfg.laborMinutesBase + cfg.laborMinutesPer100Lf * (perimeter / 100),
    service: 'commercial_termite_bait',
    name: 'Commercial Termite Bait Monitoring',
    originalRequestedService: 'termite_bait',
    detail: `Commercial termite bait-station monitoring (quarterly). ${COMMERCIAL_TERMITE_SCOPE_AUTO_NOTE} Estimated from property data — final price confirmed on site.`,
    extra: {
      commercialSubtype: options.commercialSubtype || property.commercialSubtype || null,
      termiteScope,
      footprint,
      perimeter: roundMoney(perimeter),
      footprintSource,
      pricingConfidence: footprint > cfg.lowConfidenceFootprintSf ? 'LOW' : 'MEDIUM',
    },
  });
}

function priceCommercialRodentBait(property = {}, options = {}) {
  const cfg = COMMERCIAL_RODENT_BAIT;
  const { footprint, footprintSource, defaulted } = resolveCommercialPestFootprint(property);
  if (defaulted || options.buildingSizeMeasured === false) {
    return commercialPestFamilyManualLine({
      service: 'commercial_rodent_bait',
      name: 'Commercial Rodent Bait Stations',
      originalRequestedService: 'rodent_bait',
      cfg,
      reason: 'commercial_rodent_missing_building_footprint',
      detail: 'Commercial rodent station pricing needs the building size — your Waves account manager will confirm the quote.',
      commercialSubtype: options.commercialSubtype || property.commercialSubtype,
    });
  }
  // Resolve the risk-type cadence override once (warehouse/restaurant rodent
  // 12/yr; default 4) so both the priced line AND the detail copy agree — never
  // describe a monthly program as quarterly.
  const rodentVisits = Number.isFinite(options.rodentVisits) && options.rodentVisits > 0
    ? options.rodentVisits
    : cfg.programVisits;
  const rodentCadence = commercialCadenceLabel(rodentVisits);
  // Same bracket ladder as residential (owner directive 2026-08-29): the
  // building footprint resolves the SAME station allowance and per-visit
  // price; the cost-buildup pricer is retired for rodent bait. A higher
  // risk-type cadence keeps the same per-visit price × more visits. The
  // commercial discount posture is unchanged: flat, never WaveGuard.
  const { stations, perVisit: bracketPerVisit, extended } = rodentBaitBracketFor(footprint);
  const bracketAnnual = roundMoney(bracketPerVisit * rodentVisits);
  // Armed floor replay (saved-estimate re-pricing only — floors disarmed
  // for fresh pricing, owner 2026-08-17): a pre-realignment commercial
  // quote clamped to the $900 account minimum must reproduce its quoted
  // figure, never drift to the (lower) bracket buildup.
  const minApplied = bracketAnnual < cfg.minAnnual;
  const armed = options.floorsArmed === true;
  const annual = armed ? Math.max(cfg.minAnnual, bracketAnnual) : bracketAnnual;
  const perVisit = roundMoney(annual / rodentVisits);
  const monthly = roundMoney(annual / 12);
  return {
    service: 'commercial_rodent_bait',
    name: 'Commercial Rodent Bait Stations',
    originalRequestedService: 'rodent_bait',
    propertyType: 'commercial',
    isCommercial: true,
    commercialPricingMode: 'auto_estimate',
    estimatedPricing: true,
    // Flat commercial pricing — never WaveGuard/recurring-discountable.
    discountable: false,
    excludeFromPctDiscount: true,
    quoteRequired: false,
    requiresManualReview: false,
    // Commercial programs bill MONTHLY (the documented exception to the
    // per-application unit rule — public-quote MONTHLY_BILLED_SERVICE_KEYS),
    // so the customer-facing detail states the monthly figure like the
    // sibling commercial lines, never a per-application price the quote
    // email would contradict (codex #3591 r10 P2). perApp/perVisit stay as
    // internal cadence provenance, exactly like every other commercial line.
    detail: `Commercial rodent bait-station program${rodentCadence ? ` (${rodentCadence})` : ''} · up to ${stations} stations · $${monthly}/mo, billed monthly (${rodentVisits} applications per year).`,
    disclaimer: 'Estimated from property data — final price confirmed on site.',
    frequency: rodentVisits,
    visitsPerYear: rodentVisits,
    stations,
    bracketExtended: extended,
    monthly,
    annual,
    perApp: perVisit,
    internalPerVisitRevenue: perVisit,
    perVisit,
    pricingBasis: 'RODENT_BAIT_BRACKET',
    minApplied,
    ...(armed ? { legacyFloorArmed: true } : {}),
    taxable: cfg.taxable,
    taxCategory: cfg.taxCategory,
    commercialSubtype: options.commercialSubtype || property.commercialSubtype || null,
    footprint,
    footprintSource,
    pricingConfidence: footprint > cfg.lowConfidenceFootprintSf ? 'LOW' : 'MEDIUM',
  };
}

// ============================================================
// COMMERCIAL TREE & SHRUB — cost-buildup auto-pricer (COMMERCIAL_TREE_SHRUB)
// ============================================================
// Bed area resolves explicit → estimated → lot density. (Since the owner
// ruling 2026-08-10 removed the residential clamp, no upstream cap-recovery
// is needed here — every path already carries the full area.)
function resolveCommercialBedArea(property = {}) {
  // Respect an explicit numeric bed area. A ZERO bed area is authoritative ONLY
  // when it's a deliberate/explicit measurement (all-hardscape lot, beds
  // measured as absent) — NOT an inferred/estimated zero. The admin V2 form
  // sends estimatedBedAreaSf: 0 as its blank default, which
  // calculatePropertyProfile resolves to bedArea: 0 with bedAreaSource:
  // 'estimated'; honoring that as "no beds" would misprice a real commercial
  // property, so an estimated/lot_based zero falls through to the lot-density
  // estimate instead. (A positive value is always honored; an explicit zero
  // routes to a manual quote in priceCommercialTreeShrub.)
  if (property.bedArea !== null && property.bedArea !== undefined && property.bedArea !== '') {
    const explicit = Number(property.bedArea);
    const src = property.bedAreaSource;
    const isInferredZero = explicit === 0 && src && src !== 'explicit';
    if (Number.isFinite(explicit) && explicit >= 0 && !isInferredZero) {
      return {
        bedArea: explicit,
        bedBasis: src || 'explicit',
        estimated: src ? src !== 'explicit' : false,
      };
    }
  }
  // An estimated bed area is only authoritative when positive — an estimated
  // zero is the blank-default case above, never a real "no beds" measurement.
  const estRaw = property.estimatedBedArea ?? property.estimatedBedAreaSf;
  if (estRaw !== null && estRaw !== undefined && estRaw !== '') {
    const est = Number(estRaw);
    if (Number.isFinite(est) && est > 0) {
      return { bedArea: est, bedBasis: 'estimated', estimated: true };
    }
  }
  const lotEstimate = estimateTreeShrubBedAreaFromLot(property);
  if (lotEstimate && lotEstimate.rawBedArea > 0) {
    return { bedArea: lotEstimate.rawBedArea, bedBasis: 'lot_based', estimated: true };
  }
  return { bedArea: 3000, bedBasis: 'commercialDefault', estimated: true };
}

function priceCommercialTreeShrub(property = {}, options = {}) {
  const cfg = COMMERCIAL_TREE_SHRUB;
  const { bedArea, bedBasis, estimated } = resolveCommercialBedArea(property);
  // An explicit measured-zero bed area (all-hardscape lot) used to price at the
  // $900 minimum; with floors disarmed it would price at the admin-only buildup
  // (~$220/yr), which is not a sellable ornamental program — manual quote.
  // FRESH pricing only (codex #3432 r6 P0): a floors-armed replay of a
  // pre-disarm zero-bed estimate must reproduce its quoted $900 line, not
  // demote an outstanding tokenized quote to a manual-quote block.
  // Only the explicit path can surface zero here (the resolver routes
  // estimated/lot-based zeros to the lot-density estimate).
  if (bedArea === 0 && !estimated && !allowedPricerFlag(options, 'floorsArmed')) {
    return commercialPestFamilyManualLine({
      service: 'commercial_tree_shrub',
      name: 'Commercial Tree & Shrub',
      originalRequestedService: 'tree_shrub',
      cfg,
      reason: 'commercial_tree_shrub_explicit_zero_bed_manual_quote',
      detail: 'No plant beds on file for this property — your Waves account manager will confirm the ornamental program and quote.',
      commercialSubtype: options.commercialSubtype || property.commercialSubtype,
    });
  }
  // Tree count resolution (mirrors residential priceTreeShrub):
  //  1. Only a POSITIVE count is authoritative — callers (e.g. the public quote
  //     adapter) may pass treeCount: 0 to mean "omitted", which must NOT
  //     suppress the fallback or the per-tree material term is priced away.
  //  2. When no positive count exists, estimate from the tree-DENSITY enum
  //     (public quote enrichment supplies features.trees), instead of pricing
  //     zero trees on a light/moderate/heavy commercial property.
  const positiveTreeCount = [
    Number(options.treeCount),
    Number(property.treeCount),
    Number(property.features?.treeCount),
  ].find((n) => Number.isFinite(n) && n > 0);
  let treeCount;
  if (positiveTreeCount !== undefined) {
    treeCount = positiveTreeCount;
  } else {
    const treeDensity = normalizeTreeShrubEnum(
      property.treeDensity || property.features?.trees || property.features?.treeDensity, ''
    );
    // Commercial keeps its own backstop counts (COMMERCIAL_TREE_SHRUB): the
    // 2026-10-21 residential audit lowered TREE_SHRUB.treeDensityCounts and
    // did not reprice the commercial ornamental program.
    const densityCount = (COMMERCIAL_TREE_SHRUB.treeDensityCounts || TREE_SHRUB.treeDensityCounts)?.[treeDensity];
    treeCount = (densityCount !== undefined && densityCount > 0) ? densityCount : 0;
  }
  treeCount = Math.max(0, Number(treeCount) || 0);
  const visits = cfg.programVisits;

  // Plant-density multiplier (rep-set): low 0.75 / normal 1.0 / high 1.5;
  // VERY HIGH (resort entrances / palm-heavy / whitefly ficus / disease-prone) →
  // manual quote. Scales the VARIABLE cost buildup so the target margin holds.
  const density = resolveTreeShrubDensityMultiplier(options.treeShrubDensity);
  if (density.forceManual) {
    return commercialPestFamilyManualLine({
      service: 'commercial_tree_shrub',
      name: 'Commercial Tree & Shrub',
      originalRequestedService: 'tree_shrub',
      cfg,
      reason: 'commercial_tree_shrub_very_high_density_manual_quote',
      detail: 'Very high ornamental density needs a site visit — your Waves account manager will confirm the quote.',
      commercialSubtype: options.commercialSubtype || property.commercialSubtype,
    });
  }
  const densityMult = density.multiplier;

  const annualMaterial = (cfg.materialFixedAnnual
    + cfg.materialPerSqFtAnnual * bedArea
    + cfg.materialPerTreeAnnual * treeCount) * densityMult;

  const onSiteMin = cfg.laborMinutesBase
    + (bedArea / 100) * cfg.laborMinutesPerHundredSqFt
    + treeCount * cfg.laborMinutesPerTree;
  const laborPerVisit = GLOBAL.LABOR_RATE * ((onSiteMin + cfg.laborOverheadMinutesPerVisit) / 60);
  const drivePerVisit = GLOBAL.LABOR_RATE * (cfg.routeDriveMinutes / 60);
  const annualLabor = laborPerVisit * visits * densityMult;
  const annualDrive = drivePerVisit * visits * densityMult;

  const annualCost = annualMaterial + annualLabor + annualDrive + cfg.adminAnnual;
  const computedAnnual = annualCost / (1 - cfg.targetGrossMargin);
  // Floors disarmed (owner 2026-08-17) — minApplied is report-only, never a
  // clamp for new pricing; options.floorsArmed re-arms it for saved-estimate
  // replays only (savedFloorReplayOverrides — quoted prices must not drift).
  const minApplied = computedAnnual < cfg.minAnnual;
  const annual = roundMoney(allowedPricerFlag(options, 'floorsArmed') ? Math.max(cfg.minAnnual, computedAnnual) : computedAnnual);
  const monthly = roundMoney(annual / 12);
  const perApp = roundMoney(annual / visits);
  const margin = annual > 0 ? roundRatio((annual - annualCost) / annual) : 0;
  const pricingConfidence = (bedArea > cfg.lowConfidenceBedSf || estimated) ? 'LOW' : 'MEDIUM';
  // Same implausible-coverage guard as the residential pricer (Codex #6398
  // r3): a lot-based bed on a parcel whose footprint + hardscape exceed half
  // the lot prices as entered but parks for review instead of auto-publishing.
  // Only on the open-parcel basis — a replayed pre-change quote keeps its
  // stamped gross-lot basis and its review state (Codex #6398 r6).
  const lotBedBasis = options.lotBedBasis === 'gross_lot' ? 'gross_lot' : 'open_parcel';
  const openParcelReview = bedBasis === 'lot_based' ? openParcelReviewFor(property, lotBedBasis) : { reasons: [], warnings: [] };

  return {
    service: 'commercial_tree_shrub',
    name: 'Commercial Tree & Shrub',
    originalRequestedService: 'tree_shrub',
    propertyType: 'commercial',
    isCommercial: true,
    commercialSubtype: options.commercialSubtype || property.commercialSubtype || null,
    commercialPricingMode: 'auto_estimate',
    estimatedPricing: true,
    // Flat commercial pricing — never WaveGuard/recurring-discountable. Carried
    // so the accept/recurring helpers exclude it from % discounts even where a
    // service key normalizes to "lawn".
    discountable: false,
    excludeFromPctDiscount: true,
    quoteRequired: false,
    requiresManualReview: openParcelReview.reasons.length > 0,
    ...(openParcelReview.reasons.length ? { manualReviewReasons: openParcelReview.reasons, warnings: openParcelReview.warnings } : {}),
    detail: 'Commercial ornamental program (shrub/tree fertilization + insect + bed weed control). Estimated from property data — final price confirmed on site.',
    disclaimer: 'Estimated from property data — final price confirmed on site.',
    bedArea,
    bedAreaUsed: bedArea,
    bedAreaSource: bedBasis,
    bedAreaEstimated: estimated,
    // Quote-time stamp of the one inferred-input rule the 2026-10-21 audit
    // changed for commercial too (the lot-based bed basis; the 3/6/10 tree
    // table is unchanged here). treeShrubKnobSignalForReplay reads it back
    // so a sent lot-inferred commercial quote replays its own basis.
    pricingKnobs: { lotBedBasis },
    treeCount,
    treeShrubDensityMultiplier: densityMult,
    frequency: visits,
    visitsPerYear: visits,
    onSiteMin: roundMoney(onSiteMin),
    monthly,
    annual,
    perApp,
    internalPerVisitRevenue: perApp,
    perVisit: perApp,
    pricingBasis: 'COMMERCIAL_COST_BUILDUP',
    pricingConfidence,
    minApplied,
    // Durable floor-replay provenance (r6 P0) — see priceCommercialLawn.
    ...(options.floorsArmed === true ? { legacyFloorArmed: true } : {}),
    taxable: cfg.taxable,
    taxCategory: cfg.taxCategory,
    costs: {
      materialCost: roundMoney(annualMaterial),
      laborCost: roundMoney(annualLabor),
      driveCost: roundMoney(annualDrive),
      adminCost: cfg.adminAnnual,
      directCost: roundMoney(annualMaterial + annualLabor + annualDrive),
      total: roundMoney(annualCost),
    },
    margin,
    marginFloorOk: margin >= cfg.targetGrossMargin - 0.01,
  };
}

// ============================================================
// PALM INJECTION
// ============================================================
// Customer-facing lethal bronzing disclosure (owner 2026-10-05). Shown on the
// estimate card through the line's scopeNote and carried in the warning below.
const LETHAL_BRONZING_CUSTOMER_NOTE = 'Each injection leaves a small permanent hole in the trunk. We offer this only for healthy palms or palms next to an affected palm.';

const PALM_WARNING_TEXT = {
  nutrition: 'Corrective injection; not a replacement for full granular palm fertilization.',
  fungal: 'Diagnosis/product-driven treatment.',
  lethalBronzing: `Preventive program only; not a cure for symptomatic or positive palms. ${LETHAL_BRONZING_CUSTOMER_NOTE}`,
  treeAge: 'Priced at full per-visit charge (no 24-month residual promise on palms); schedule follow-up inspection by pest and site.',
};

function roundCurrency(value) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function isMissingPrice(value) {
  return value === null || value === undefined || value === '';
}

function assertPositiveInteger(value, name) {
  if (!Number.isInteger(value) || value <= 0) {
    throw buildPricingError(`${name} must be a positive integer`, { field: name, value });
  }
  return value;
}

function hasPalmCountCandidate(value) {
  return value !== undefined && value !== null && String(value).trim() !== '';
}

function parsePositivePalmInteger(value) {
  if (!hasPalmCountCandidate(value)) return null;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function resolvePalmCount(property = {}, options = {}) {
  const warnings = [];
  const manualReviewReasons = [];
  const invalidCandidates = [];
  const addInvalid = (source, value) => {
    invalidCandidates.push({ source, value });
    warnings.push('invalid_palm_count');
    manualReviewReasons.push('invalid_palm_count');
  };
  const readCandidate = (source, value) => {
    if (!hasPalmCountCandidate(value)) return null;
    const palmCount = parsePositivePalmInteger(value);
    if (palmCount) return { palmCount, source };
    addInvalid(source, value);
    return null;
  };

  const serviceDirectPresent = hasPalmCountCandidate(options.palmCount);
  const serviceMeasurementPresent = hasPalmCountCandidate(options.measurements?.palmCount);
  const propertyDirect = readCandidate('property_palm_count', property.palmCount);
  const propertyInventory = readCandidate('property_palm_inventory', property.palmInventory?.palmCount);

  // palmCount is required for every palm injection price. The service-level
  // value means palms treated for this line; property-level count is only a
  // default/prefill because not every palm on the property is necessarily treated.
  if (serviceDirectPresent) {
    const serviceDirect = readCandidate('service_manual_override', options.palmCount);
    if (serviceDirect) {
      warnings.push('palm_count_manual_override_used');
      const propertyPalmCount = propertyDirect?.palmCount ?? propertyInventory?.palmCount;
      const differs = parsePositivePalmInteger(propertyPalmCount) && serviceDirect.palmCount !== propertyPalmCount;
      if (differs) warnings.push('service_palm_count_differs_from_property_palm_count');
      return {
        ...serviceDirect,
        wasManualOverride: true,
        wasDefaulted: false,
        requiresMeasurement: false,
        requiresManualReview: false,
        manualReviewReasons: [...new Set(manualReviewReasons)],
        warnings: [...new Set(warnings)],
        servicePalmCountDiffersFromPropertyPalmCount: differs,
        propertyPalmCount: propertyPalmCount || undefined,
        invalidCandidates,
      };
    }
    return {
      palmCount: undefined,
      source: 'missing',
      wasManualOverride: false,
      wasDefaulted: false,
      requiresMeasurement: true,
      requiresManualReview: true,
      manualReviewReasons: [...new Set(manualReviewReasons)],
      warnings: [...new Set(warnings)],
      invalidCandidates,
    };
  }

  if (serviceMeasurementPresent) {
    const serviceMeasurement = readCandidate('service_manual_override', options.measurements.palmCount);
    if (serviceMeasurement) {
      warnings.push('palm_count_manual_override_used');
      const propertyPalmCount = propertyDirect?.palmCount ?? propertyInventory?.palmCount;
      const differs = parsePositivePalmInteger(propertyPalmCount) && serviceMeasurement.palmCount !== propertyPalmCount;
      if (differs) warnings.push('service_palm_count_differs_from_property_palm_count');
      return {
        ...serviceMeasurement,
        wasManualOverride: true,
        wasDefaulted: false,
        requiresMeasurement: false,
        requiresManualReview: false,
        manualReviewReasons: [...new Set(manualReviewReasons)],
        warnings: [...new Set(warnings)],
        servicePalmCountDiffersFromPropertyPalmCount: differs,
        propertyPalmCount: propertyPalmCount || undefined,
        invalidCandidates,
      };
    }
    return {
      palmCount: undefined,
      source: 'missing',
      wasManualOverride: false,
      wasDefaulted: false,
      requiresMeasurement: true,
      requiresManualReview: true,
      manualReviewReasons: [...new Set(manualReviewReasons)],
      warnings: [...new Set(warnings)],
      invalidCandidates,
    };
  }

  if (propertyDirect) {
    warnings.push('palm_count_property_fallback');
    manualReviewReasons.push('palm_count_property_fallback');
    return {
      ...propertyDirect,
      wasManualOverride: false,
      wasDefaulted: true,
      requiresMeasurement: false,
      requiresManualReview: true,
      manualReviewReasons: [...new Set(manualReviewReasons)],
      warnings: [...new Set(warnings)],
      servicePalmCountDiffersFromPropertyPalmCount: false,
      invalidCandidates,
    };
  }

  if (propertyInventory) {
    warnings.push('palm_count_property_fallback');
    manualReviewReasons.push('palm_count_property_fallback');
    return {
      ...propertyInventory,
      wasManualOverride: false,
      wasDefaulted: true,
      requiresMeasurement: false,
      requiresManualReview: true,
      manualReviewReasons: [...new Set(manualReviewReasons)],
      warnings: [...new Set(warnings)],
      servicePalmCountDiffersFromPropertyPalmCount: false,
      invalidCandidates,
    };
  }

  warnings.push('missing_palm_count');
  manualReviewReasons.push('missing_palm_count');
  return {
    palmCount: undefined,
    source: 'missing',
    wasManualOverride: false,
    wasDefaulted: false,
    requiresMeasurement: true,
    requiresManualReview: true,
    manualReviewReasons: [...new Set(manualReviewReasons)],
    warnings: [...new Set(warnings)],
    invalidCandidates,
  };
}

function assertPositiveNumber(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw buildPricingError(`${name} must be a positive number`, { field: name, value });
  }
  return value;
}

function assertEnum(value, allowedValues, name) {
  if (!allowedValues.includes(value)) {
    throw buildPricingError(`${name} must be one of: ${allowedValues.join(', ')}`, {
      field: name,
      value,
      allowedValues,
    });
  }
  return value;
}

function buildPricingError(message, metadata = {}) {
  const err = new Error(message);
  err.name = 'PricingError';
  err.status = 400;
  err.statusCode = 400;
  err.code = 'PRICING_VALIDATION_ERROR';
  err.isOperational = true;
  err.failClosed = true; // Invalid pricing must not enter the save-time client fallback.
  err.metadata = metadata;
  return err;
}

function assertCustomPriceIfPresent(customPricePerPalm) {
  if (isMissingPrice(customPricePerPalm)) return;
  if (typeof customPricePerPalm !== 'number' || !Number.isFinite(customPricePerPalm)) {
    throw new Error('customPricePerPalm must be a finite number');
  }
  if (customPricePerPalm < 0) {
    throw new Error('customPricePerPalm must be non-negative');
  }
}

function resolveQuotePrice(customPricePerPalm, floorPerPalm) {
  assertCustomPriceIfPresent(customPricePerPalm);
  if (isMissingPrice(customPricePerPalm)) {
    return {
      pricePerPalm: floorPerPalm,
      quoteFloorApplied: false,
      customPriceProvided: false,
    };
  }

  return {
    pricePerPalm: Math.max(customPricePerPalm, floorPerPalm),
    quoteFloorApplied: customPricePerPalm < floorPerPalm,
    customPriceProvided: true,
  };
}

function resolveAppsPerYear(treatment, options = {}) {
  if (!isMissingPrice(options.appsPerYear)) {
    return assertPositiveNumber(options.appsPerYear, 'appsPerYear');
  }
  if (!isMissingPrice(options.intervalMonths)) {
    return roundCurrency(12 / assertPositiveNumber(options.intervalMonths, 'intervalMonths'));
  }
  if (treatment.intervalMonths) {
    const intervalAppsPerYear = 12 / treatment.intervalMonths;
    if (typeof treatment.appsPerYear === 'number') return treatment.appsPerYear;
    return roundCurrency(intervalAppsPerYear);
  }
  if (typeof treatment.defaultAppsPerYear === 'number') return treatment.defaultAppsPerYear;
  if (typeof treatment.appsPerYear === 'number') return treatment.appsPerYear;
  throw new Error('appsPerYear could not be resolved for palm treatment');
}

function getTierByPalmSize(treatment, palmSize) {
  if (!palmSize) throw new Error('palmSize is required for this palm treatment');
  const tier = (treatment.tiers || []).find(t => t.size === palmSize);
  if (!tier) throw new Error('palmSize must be one of: small, medium, large');
  return tier;
}

function getTreeAgeTier(treatment, dbhInches) {
  return (treatment.tiers || []).find(t => t.dbhMax === null || dbhInches <= t.dbhMax);
}

function formatInterval(intervalMonths) {
  if (!intervalMonths) return undefined;
  const unit = intervalMonths === 1 ? 'month' : 'months';
  return `every ${intervalMonths} ${unit}`;
}

function shouldIncludePalmInternalCostBasis(options) {
  return options.includeInternalCostBasis === true
    && (options.internal === true || options.isInternal === true || options.admin === true || options.isAdmin === true);
}

// Frozen legacy combo schedule used ONLY when replaying persisted estimates that were
// issued before the 2026-12-01 retirement of Nutrition + Insecticide combo.
const LEGACY_COMBO_TREATMENT = Object.freeze({
  label: 'Nutrition + Insecticide',
  pricingType: 'tiered',
  defaultAppsPerYear: 2,
  products: Object.freeze(['Palm-Jet Mg', 'Ima-Jet']),
  requiresPalmSize: true,
  tiers: Object.freeze([
    Object.freeze({ size: 'small', pricePerPalm: 65 }),
    Object.freeze({ size: 'medium', pricePerPalm: 75 }),
    Object.freeze({ size: 'large', pricePerPalm: 95 }),
  ]),
  quoteBasedWhen: Object.freeze(['highDose', 'largeDiameter', 'nonstandardProduct']),
});

function resolvePalmTreatment(treatmentType, legacyComboReplay = false) {
  if (!treatmentType) throw new Error('Palm treatmentType is required');
  if (treatmentType === 'combo') {
    if (legacyComboReplay === true) return LEGACY_COMBO_TREATMENT;
    throw new Error('Palm Nutrition + Insecticide combo is retired — quote nutrition and insecticide separately per product labels');
  }
  const treatment = PALM.treatments[treatmentType];
  if (!treatment) throw new Error(`Unknown palm treatment: ${treatmentType}`);
  return treatment;
}

function applyPalmReplayCadence(treatmentType, appsPerYear, intervalMonths, replayApps) {
  const saved = Number(replayApps);
  if (!Number.isFinite(saved) || saved <= 0) return { appsPerYear, intervalMonths };
  if (treatmentType === 'treeAge' && saved === 0.5) {
    return { appsPerYear: 0.5, intervalMonths: 24 };
  }
  if (treatmentType === 'insecticide' || treatmentType === 'combo' || treatmentType === 'treeAge') {
    return { appsPerYear: saved, intervalMonths };
  }
  return { appsPerYear, intervalMonths };
}

function resolveTierBasePrice(treatmentType, tierPrice, options) {
  const savedRate = Number(options.legacyComboPricePerPalmReplay);
  if (treatmentType === 'combo' && options.legacyComboReplay === true && Number.isFinite(savedRate) && savedRate > 0) {
    return savedRate;
  }
  return tierPrice;
}

function resolveReplayedPalmLabTestFee(labTestMode, palmCount, options) {
  if (labTestMode === 'none') return null;
  if (options.labTestFeeReplay === undefined || options.labTestFeeReplay === null) return null;
  const savedFee = Number(options.labTestFeeReplay);
  if (!Number.isFinite(savedFee) || savedFee < 0) return null;
  if (options.labTestModeReplay && options.labTestModeReplay !== labTestMode) return null;
  if (labTestMode === 'individual' && Number.isInteger(options.labTestPalmCountReplay) && options.labTestPalmCountReplay !== palmCount) {
    return null;
  }
  return roundCurrency(savedFee);
}

function resolvePalmLabTest(palmPricingV2, treatmentType, palmCount, options) {
  if (!palmPricingV2 || treatmentType !== 'lethalBronzing') return {};
  const raw = options.labTestMode;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { labTestMode: null, labTestFee: 0 };
  }
  const labTestMode = String(raw).trim();
  const fees = { pool: PALM.labTestPoolFee, individual: roundCurrency(palmCount * PALM.labTestPerPalmFee), none: 0 };
  if (!Object.hasOwn(fees, labTestMode)) throw new Error('labTestMode must be one of: pool, individual, none');
  const replayedFee = resolveReplayedPalmLabTestFee(labTestMode, palmCount, options);
  return { labTestMode, labTestFee: replayedFee ?? fees[labTestMode] };
}

function resolvePalmV2Fields(palmPricingV2, options) {
  const defaultMin = !palmPricingV2
    ? PALM.minPerVisit
    : (options.stackedWithScheduledVisit === true ? PALM.v2MinPerVisitStacked : PALM.v2MinPerVisitStandalone);
  const minPerVisit = Number(options.minPerVisit) > 0 ? Number(options.minPerVisit) : defaultMin;
  const creditFields = palmPricingV2
    ? { flatCredit: 0, flatCreditPerPalm: 0, flatCreditMinTier: null, stackedWithScheduledVisit: options.stackedWithScheduledVisit === true }
    : { flatCredit: PALM.flatCreditPerPalm, flatCreditPerPalm: PALM.flatCreditPerPalm, flatCreditMinTier: PALM.flatCreditMinTier };
  return { minPerVisit, creditFields };
}

function buildV2PalmAssessmentIfRequired(palmPricingV2, treatmentType, treatment, palmCount, options) {
  if (!palmPricingV2 || (treatmentType !== 'insecticide' && treatmentType !== 'treeAge')) return null;
  const warnings = PALM_WARNING_TEXT[treatmentType] ? [PALM_WARNING_TEXT[treatmentType]] : [];
  return {
    service: 'palm_injection',
    treatmentType,
    treatmentLabel: treatment.label,
    pricingType: treatment.pricingType,
    palmCount,
    palmSize: options.palmSize,
    dbhInches: options.dbhInches,
    pricePerPalm: null,
    quoteBased: true,
    quoteRequired: true,
    quoteFloorApplied: false,
    customPriceProvided: false,
    appsPerYear: treatment.defaultAppsPerYear ?? resolveAppsPerYear(treatment),
    intervalMonths: treatment.intervalMonths,
    minimumProgramMonths: treatment.minimumProgramMonths,
    rawPerVisit: null,
    perVisit: null,
    minPerVisit: null,
    minimumApplied: false,
    minimumShortfallPerVisit: 0,
    rawAnnual: null,
    annualBeforeCredits: null,
    monthlyBeforeCredits: null,
    annual: null,
    monthly: null,
    price: null,
    discountable: false,
    tierQualifier: false,
    excludeFromPctDiscount: true,
    flatCredit: 0,
    flatCreditPerPalm: 0,
    flatCreditMinTier: null,
    palmPricingV2: true,
    stackedWithScheduledVisit: options.stackedWithScheduledVisit === true,
    requiresManualReview: true,
    requiresCustomQuote: true,
    customQuoteReason: 'palm_injection_assessment_required',
    reason: 'palm_injection_assessment_required',
    manualReviewReasons: ['palm_injection_assessment_required'],
    warnings,
  };
}

function resolvePalmPricingV2Mode(treatmentType, options) {
  const palmPricingV2 = typeof options.palmPricingV2 === 'boolean'
    ? options.palmPricingV2
    : (require('../../config/feature-gates').palmPricingV2Live?.() === true);
  if (palmPricingV2 && treatmentType === 'nutrition' && options.legacyNutritionReplay !== true) {
    throw new Error('Palm Nutrition trunk injection is retired — use root-zone palm fertilization or Tree & Shrub care');
  }
  return palmPricingV2;
}

function pricePalmInjection(property, options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('Palm injection options are required');
  options = sanitizePricerOptions('palm', options);
  const { treatmentType, customPricePerPalm } = options;
  const treatment = resolvePalmTreatment(treatmentType, options.legacyComboReplay === true);
  const palmPricingV2 = resolvePalmPricingV2Mode(treatmentType, options);

  const palmCount = assertPositiveInteger(options.palmCount, 'palmCount');
  const v2Assessment = buildV2PalmAssessmentIfRequired(palmPricingV2, treatmentType, treatment, palmCount, options);
  if (v2Assessment) return v2Assessment;
  assertCustomPriceIfPresent(customPricePerPalm);
  const labTestFields = resolvePalmLabTest(palmPricingV2, treatmentType, palmCount, options);

  let palmSize;
  let dbhInches;
  let intervalMonths;
  let appsPerYear;
  let pricePerPalm;
  let quoteBased = treatment.quoteBased === true;
  let quoteFloorApplied = false;
  let customPriceProvided = false;
  const warnings = [];
  if (PALM_WARNING_TEXT[treatmentType]) warnings.push(PALM_WARNING_TEXT[treatmentType]);

  if (treatment.pricingType === 'fixed') {
    if (!isMissingPrice(options.appsPerYear)) {
      appsPerYear = assertPositiveNumber(options.appsPerYear, 'appsPerYear');
      if (!treatment.allowedAppsPerYear.includes(appsPerYear)) {
        throw new Error(`appsPerYear for ${treatmentType} must be one of: ${treatment.allowedAppsPerYear.join(', ')}`);
      }
    } else {
      appsPerYear = treatment.defaultAppsPerYear;
    }
    pricePerPalm = treatment.pricePerPalm;
  } else if (treatment.pricingType === 'tiered') {
    palmSize = options.palmSize;
    const tier = getTierByPalmSize(treatment, palmSize);
    appsPerYear = treatment.defaultAppsPerYear;

    const baseTierPrice = resolveTierBasePrice(treatmentType, tier.pricePerPalm, options);
    const quoteFlags = treatment.quoteBasedWhen || [];
    const requiresQuotePrice = quoteFlags.some(flag => options[flag] === true);
    if (requiresQuotePrice) {
      if (isMissingPrice(customPricePerPalm)) {
        throw new Error(`customPricePerPalm is required for quote-based ${treatmentType} palm pricing`);
      }
      const quotePrice = resolveQuotePrice(customPricePerPalm, baseTierPrice);
      pricePerPalm = quotePrice.pricePerPalm;
      quoteFloorApplied = quotePrice.quoteFloorApplied;
      customPriceProvided = quotePrice.customPriceProvided;
      quoteBased = true;
    } else {
      pricePerPalm = baseTierPrice;
    }
  } else if (treatmentType === 'fungal') {
    if (options.diagnosisConfirmed !== true) {
      throw new Error('diagnosisConfirmed must be true for fungal palm treatment pricing');
    }
    if (!options.selectedProduct) {
      throw new Error('selectedProduct is required for fungal palm treatment pricing');
    }
    if (!treatment.products.includes(options.selectedProduct)) {
      throw new Error(`selectedProduct must be one of: ${treatment.products.join(', ')}`);
    }
    if (isMissingPrice(options.appsPerYear) && isMissingPrice(options.intervalMonths)) {
      throw new Error('fungal palm treatment pricing requires appsPerYear or intervalMonths');
    }
    intervalMonths = !isMissingPrice(options.intervalMonths)
      ? assertPositiveNumber(options.intervalMonths, 'intervalMonths')
      : undefined;
    appsPerYear = resolveAppsPerYear(treatment, options);
    const quotePrice = resolveQuotePrice(customPricePerPalm, treatment.floorPerPalm);
    pricePerPalm = quotePrice.pricePerPalm;
    quoteFloorApplied = quotePrice.quoteFloorApplied;
    customPriceProvided = quotePrice.customPriceProvided;
  } else if (treatmentType === 'lethalBronzing') {
    const palmStatus = options.palmStatus;
    if (!palmStatus) throw new Error('palmStatus is required for lethal bronzing palm pricing');
    if (treatment.ineligibleStatuses.includes(palmStatus)) {
      throw new Error('Palm is not eligible for lethal bronzing injection pricing and should be handled outside this service');
    }
    if (!treatment.eligibleStatuses.includes(palmStatus)) {
      throw new Error(`Unknown or invalid lethal bronzing palmStatus: ${palmStatus}`);
    }
    intervalMonths = treatment.intervalMonths;
    appsPerYear = resolveAppsPerYear(treatment);
    const quotePrice = resolveQuotePrice(customPricePerPalm, treatment.floorPerPalm);
    pricePerPalm = quotePrice.pricePerPalm;
    quoteFloorApplied = quotePrice.quoteFloorApplied;
    customPriceProvided = quotePrice.customPriceProvided;
  } else if (treatmentType === 'treeAge') {
    dbhInches = assertPositiveNumber(options.dbhInches, 'dbhInches');
    const tier = getTreeAgeTier(treatment, dbhInches);
    const tierFloor = tier.pricePerPalm || 110;
    if (tier.quoteBased && isMissingPrice(customPricePerPalm)) {
      throw new Error('customPricePerPalm is required for Tree-Age pricing above 20 DBH inches');
    }
    if ((options.product === 'Tree-Age R10' || options.restrictedUseProduct === true) && options.licensedApplicator !== true) {
      throw new Error('licensedApplicator is required for restricted-use Tree-Age product pricing');
    }
    intervalMonths = treatment.intervalMonths;
    appsPerYear = resolveAppsPerYear(treatment);
    const quotePrice = resolveQuotePrice(customPricePerPalm, tierFloor);
    pricePerPalm = quotePrice.pricePerPalm;
    quoteFloorApplied = quotePrice.quoteFloorApplied;
    customPriceProvided = quotePrice.customPriceProvided;
  } else {
    throw new Error(`Unsupported palm treatment pricing type: ${treatment.pricingType}`);
  }

  // Preserve quote-time frequency on persisted estimate replays without affecting fresh quotes.
  ({ appsPerYear, intervalMonths } = applyPalmReplayCadence(treatmentType, appsPerYear, intervalMonths, options.appsPerYearReplay));

  // The quote-time minimum rides the saved row (minPerVisit) so a replay prices under the minimum the quote was sold
  // with, never a later Settings edit (options.minPerVisit, input.palmMinPerVisitReplay in estimate-engine.js).
  const { minPerVisit, creditFields } = resolvePalmV2Fields(palmPricingV2, options);
  const rawPerVisit = roundCurrency(pricePerPalm * palmCount);
  const perVisit = roundCurrency(Math.max(rawPerVisit, minPerVisit));
  const minimumApplied = perVisit > rawPerVisit;
  const minimumShortfallPerVisit = minimumApplied ? roundCurrency(perVisit - rawPerVisit) : 0;
  const rawAnnual = roundCurrency(rawPerVisit * appsPerYear);
  const annualBeforeCredits = roundCurrency(perVisit * appsPerYear);
  const monthlyBeforeCredits = roundCurrency(annualBeforeCredits / 12);

  const result = {
    service: 'palm_injection',

    treatmentType,
    treatmentLabel: treatment.label,
    pricingType: treatment.pricingType,

    palmCount,
    palmSize,
    dbhInches,

    pricePerPalm: roundCurrency(pricePerPalm),
    quoteBased,
    quoteFloorApplied,
    customPriceProvided,

    appsPerYear,
    intervalMonths,
    minimumProgramMonths: treatment.minimumProgramMonths,

    rawPerVisit,
    perVisit,
    minPerVisit,
    minimumApplied,
    minimumShortfallPerVisit,

    rawAnnual,
    annualBeforeCredits,
    monthlyBeforeCredits,

    annual: annualBeforeCredits,
    monthly: monthlyBeforeCredits,

    tierQualifier: PALM.tierQualifier,
    excludeFromPctDiscount: PALM.excludeFromPctDiscount,

    ...creditFields,
    palmPricingV2,
    ...labTestFields,

    warnings,
  };

  if (treatmentType === 'lethalBronzing') result.scopeNote = LETHAL_BRONZING_CUSTOMER_NOTE;

  if (intervalMonths) {
    result.displayFrequency = formatInterval(intervalMonths);
    result.annualized = intervalMonths > 12;
  }
  if (options.selectedProduct) result.selectedProduct = options.selectedProduct;
  if (shouldIncludePalmInternalCostBasis(options)) result.internalCostBasis = PALM.internalCostBasis;

  return result;
}

// ============================================================
// MOSQUITO
// ============================================================
// Piecewise-linear price curve between bucket anchors, quantized to 500-sf
// steps (MOSQUITO.priceStepSqFt). Anchor prices are the DB-authoritative
// bucket prices, pinned at each bucket's top edge — so the increment added
// per 500 sf shrinks as lots grow (drive + setup dominate visit cost, not
// spray time) instead of flat-bucket pricing jumping at every boundary.
function interpolateMosquitoPrice(anchors, sqft) {
  const step = MOSQUITO.priceStepSqFt || 500;
  const stepped = Math.ceil(Math.max(0, Number(sqft) || 0) / step) * step;
  if (stepped <= anchors[0].sqft) return anchors[0].price;
  for (let i = 1; i < anchors.length; i++) {
    if (stepped <= anchors[i].sqft) {
      const a = anchors[i - 1];
      const b = anchors[i];
      const t = (stepped - a.sqft) / (b.sqft - a.sqft);
      return Math.round(a.price + t * (b.price - a.price));
    }
  }
  return anchors[anchors.length - 1].price;
}

// Recurring anchors: each category's per-visit price sits at its top edge
// (SMALL 8k / QUARTER 12k / THIRD 18k / HALF 35k). The terminal (ACRE) anchor
// extends past one acre at no more than the previous segment's slope, so the
// per-500-sf increment keeps DECLINING into the widest lots instead of
// steepening (owner directive); the curve holds flat once the ACRE price is
// reached. Derived from the live prices so admin-panel reprices keep the shape.
function mosquitoRecurringAnchors(programIndex) {
  const cats = MOSQUITO.lotCategories;
  const anchors = cats
    .filter((c) => Number.isFinite(c.maxSqFt))
    .map((c) => ({ sqft: c.maxSqFt + 1, price: MOSQUITO.basePrices[c.key][programIndex] }));
  const terminal = cats[cats.length - 1];
  const terminalPrice = MOSQUITO.basePrices[terminal.key][programIndex];
  const last = anchors[anchors.length - 1];
  const prev = anchors[anchors.length - 2];
  const prevSlope = last && prev ? (last.price - prev.price) / (last.sqft - prev.sqft) : 0;
  const step = MOSQUITO.priceStepSqFt || 500;
  let terminalSqFt = 43560;
  if (last && terminalPrice > last.price && prevSlope > 0) {
    const span = Math.ceil((terminalPrice - last.price) / prevSlope / step) * step;
    terminalSqFt = Math.max(43560, last.sqft + span);
  }
  anchors.push({ sqft: terminalSqFt, price: terminalPrice });
  return anchors;
}

// Cadence bound for the mosquito programs (owner GO 2026-08-08): the
// Monthly-12 per-visit price never lands ABOVE the Seasonal-9 per-visit at
// the same treatable size. The relation is baked into mosquito_base_prices
// (~7-12% under Seasonal at every bucket), but the table is admin-editable
// with nothing else enforcing it — a reprice that inverted a cell would
// silently sell the denser program at a premium per visit while the cards
// present it as the value option. Same class as the lawn 12x≤9x lookup
// bound (2026-07-29). Pressure multiplies both programs identically, so
// bounding the interpolated base bounds the final per-visit too.
function mosquitoBoundedBasePrice(programIndex, pricingSqFt) {
  const base = interpolateMosquitoPrice(mosquitoRecurringAnchors(programIndex), pricingSqFt);
  const monthlyIdx = MOSQUITO.programs.indexOf('monthly12');
  const seasonalIdx = MOSQUITO.programs.indexOf('seasonal9');
  if (programIndex !== monthlyIdx || monthlyIdx < 0 || seasonalIdx < 0) return base;
  const seasonal = interpolateMosquitoPrice(mosquitoRecurringAnchors(seasonalIdx), pricingSqFt);
  return seasonal > 0 ? Math.min(base, seasonal) : base;
}

// Continuous lot-size pressure: ramps up to lot_half by the HALF boundary and
// to lot_acre by the ACRE boundary — matching the old categorical values where
// each category began — so the customer price has no boundary jumps.
function mosquitoLotSizePressure(sqft) {
  const bound = (key) => {
    const c = MOSQUITO.lotCategories.find((x) => x.key === key);
    return c && Number.isFinite(c.maxSqFt) ? c.maxSqFt + 1 : null;
  };
  const rampStart = bound('QUARTER') || 12000; // ramp in across the THIRD band
  const halfStart = bound('THIRD') || 18000;   // HALF begins where THIRD ends
  const acreStart = bound('HALF') || 35000;    // ACRE begins where HALF ends
  const halfFactor = MOSQUITO.pressureFactors.lot_half || 0;
  const acreFactor = MOSQUITO.pressureFactors.lot_acre || 0;
  if (sqft >= acreStart) return acreFactor;
  if (sqft >= halfStart) return halfFactor + ((sqft - halfStart) / (acreStart - halfStart)) * (acreFactor - halfFactor);
  if (sqft >= rampStart) return ((sqft - rampStart) / (halfStart - rampStart)) * halfFactor;
  return 0;
}

// Owner 2026-11-26 ("fix this"): the recurring mosquito curve holds flat once
// the ACRE anchor is reached (about 64,500 sq ft), so a 2-acre, 3-acre and
// 5-acre lot all price the same. Above 2 acres (87,120 sq ft) the owner sets
// the price by hand: the line carries this review reason, which every system
// send path already reads as "manual quote line" (requiresManualReview /
// manualReviewReasons: public quote, lead automation, call-quote draft lane,
// voice agent, add-service offers). The price below 2 acres is unchanged and
// an admin can still set a price and send the estimate.
// Owner 2026-11-26 (evening, supersedes the hand price above for NEW quotes): a lot above 2 acres is priced. The per-visit price is
// the 2-acre visit price plus $85 for each added acre, pro-rated by the square foot (seasonal 9-visit: 2 ac $117, 3 ac $202,
// 4 ac $287). The monthly program keeps its existing ratio to seasonal (mosquitoBoundedBasePrice), no cap. CODE constants, not
// Settings; options.legacySpecialty1126 (estimate stamp legacySpecialty1126, estimate-engine.js) keeps the hand-price hold and the
// flat curve for a quote priced before it.
const MOSQUITO_ADDED_ACRE_PER_VISIT = 85;
const MOSQUITO_SQFT_PER_ACRE = 43560;
const MOSQUITO_LOT_ABOVE_2_ACRES_SQFT = 87120;
const MOSQUITO_LOT_ABOVE_2_ACRES_REASON = 'mosquito_lot_above_2_acres';
// Staff wording (draft lane reason, office bell, estimate tool). Never shown to a customer.
const MOSQUITO_LOT_ABOVE_2_ACRES_TEXT = 'Lot above 2 acres: set the mosquito price by hand';
// Property records stop a home lot at 200,000 sq ft (4.59 acres): the county and AI lookups (ai-property-lookup LOT_SQFT_MAX), the
// website quote (public-quote LOT_CAP) and the customer's saved lot each store a larger parcel as exactly that number. So a lot AT
// that number means "4.59 acres or more", not a size. Its added acres are not priced: it keeps the hand-price hold and the flat
// price it has on main. A number above it can only be typed by staff or verified by a tech, and is priced as entered.
const MOSQUITO_RECORD_LOT_CAP_SQFT = 200000;
const MOSQUITO_LOT_AT_RECORD_CAP_TEXT = 'Lot is 4.59 acres or more (property records stop there): enter the real lot size to price mosquito, or set the price by hand';

// Each program's price per visit is its base times the yard factor. Quotes made before the 2026-12-25 prices keep the treatable-area
// curve; a caller that names no rule (public ranges) follows the live gate.
const legacyMosquitoPlanRule = (options) => options.legacyMosquitoPlanPrices ?? !require('../../config/feature-gates').mosquitoPlanPricesLive();
function mosquitoPlanBasis({ options, lotSqFtUsed, pricingSqFt, pressure, pressureBeforeCap, yardPressure }) {
  if (legacyMosquitoPlanRule(options)) return { base: (idx) => mosquitoBoundedBasePrice(idx, pricingSqFt), factor: pressure, beforeCap: pressureBeforeCap, round: Math.round };
  const { planTablePrice } = require('./mosquito-plan-prices');
  // Lot size is already in the table, so the factor is trees, layout, pool and water alone. $190 x 1.15 is $218.50, so $219: the
  // sum of the shares is a hair off 1.15 in binary, which must not decide the dollar.
  const round = (price) => Math.round(Number(price.toFixed(6)));
  return { base: (idx) => planTablePrice(MOSQUITO.programs[idx], lotSqFtUsed), factor: Math.min(yardPressure, MOSQUITO.pressureCap), beforeCap: yardPressure, round };
}

// At any lot size, a visit on the new plan prices never costs more than one one-time visit to the same home. List price against list
// price: each then takes its own discounts (a plan the WaveGuard tier, a one-time visit the member's), as before these prices.
function mosquitoVisitLimit(property, options) {
  return legacyMosquitoPlanRule(options) ? Infinity : priceOneTimeMosquito(property).price;
}

function applyMosquitoWaterAndIrrigationPressure(basePressure, property, f, modifiers, isLegacy) {
  if (!isLegacy) {
    // Owner ruling 2026-12-01 ("mosquito flat 10"): flat +10% when water touches
    // the yard (no graduated water multiplier, no irrigation surcharge).
    const pressure = basePressure + (mosquitoYardTouchingWater(property) ? MOSQUITO.pressureFactors.nearWater : 0);
    return {
      waterMeta: { waterMultiplier: 1.0, waterMultiplierSource: 'default', warnings: [] },
      pressure,
      recommendByWater: false,
    };
  }
  const waterMeta = normalizeMosquitoWaterMultiplier((modifiers || {}).mosquitoWaterMult);
  const waterMultiplier = waterMeta.waterMultiplier;
  let pressure = basePressure;
  if (f.nearWater && !(waterMultiplier > 1.0)) pressure += MOSQUITO.pressureFactors.nearWater;
  if (f.irrigation) pressure += MOSQUITO.pressureFactors.irrigation;
  return {
    waterMeta,
    pressure,
    recommendByWater: waterMultiplier >= 1.20,
    applyMult: true,
  };
}

// Minutes on site behind the reported mosquito cost (MOSQUITO.visitCost); a full tank exactly used needs no refill.
function mosquitoCostMinutes(sprayedSqFt, gallons) {
  const std = MOSQUITO.visitCost;
  const refills = Math.max(0, Math.ceil(gallons / std.tankGallons - 1e-9) - 1);
  const minutes = std.fixedMinutes + std.fieldMinutes * sprayedSqFt / std.fieldSqFt + std.refillMinutes * refills;
  return Math.ceil(minutes / std.roundToMinutes - 1e-9) * std.roundToMinutes;
}

// The average visit of the planned year: the first visit's mix, then bifenthrin and PolyZone in turn (12 visits are 1, 6 and 5).
function mosquitoPlannedVisit(sprayedSqFt, visits) {
  const counts = { start: 1, bifenthrin: Math.ceil((visits - 1) / 2), polyzone: Math.floor((visits - 1) / 2) };
  const year = { material: 0, minutes: 0 };
  for (const [mix, count] of Object.entries(counts)) {
    const { sqFtPerGallon, ozPerGallon } = MOSQUITO.productUsage.mixes[mix];
    const gallons = sprayedSqFt / sqFtPerGallon;
    const perGallon = Object.entries(ozPerGallon).reduce((sum, [product, oz]) => sum + oz * MOSQUITO.productCosts[product], 0);
    year.material += count * gallons * perGallon;
    year.minutes += count * mosquitoCostMinutes(sprayedSqFt, gallons);
  }
  return { materialPerVisit: roundMoney(year.material / visits), minutes: year.minutes / visits };
}

function computeMosquitoAnnualAndMargin({ materialPerVisit, minutes, visits, addOnCost, annual }) {
  const { driveMinutes, vehicle, callbackReserve } = MOSQUITO.visitCost;
  const laborPerVisitCost = GLOBAL.LABOR_RATE * (minutes + driveMinutes) / 60;
  const annualCostRaw = (materialPerVisit + laborPerVisitCost + vehicle + callbackReserve) * visits + addOnCost + GLOBAL.ADMIN_ANNUAL;
  const margin = annual > 0 ? (annual - annualCostRaw) / annual : 0;
  return {
    laborPerVisitCost,
    annualCost: roundMoney(annualCostRaw),
    margin: Math.round(margin * 1000) / 1000,
    marginFloorOk: margin >= GLOBAL.MARGIN_FLOOR,
  };
}

function priceMosquito(property, options = {}) {
  const {
    tier = null, stationCount = 0, dunkCount = 0,
    modifiers = {},
  } = sanitizePricerOptions('mosquito', options, property, deriveModifiers);

  property = property || {};
  const areaResolution = resolveMosquitoTreatableArea(property);
  const categoryResolution = resolveMosquitoLotCategory(property, areaResolution);
  const lotCategory = categoryResolution.lotCategory || (property.mosquitoLotCategory ? null : 'SMALL');
  const basePrices = MOSQUITO.basePrices[lotCategory];
  if (!basePrices) throw new Error(`Unknown lot category: ${lotCategory}`);
  // Interpolate on treatable sf, floored at the resolved category's lower
  // edge so the gross-lot guardrail still lifts suspiciously-low derivations.
  const categoryIndex = MOSQUITO.lotCategories.findIndex((c) => c.key === lotCategory);
  const categoryFloorSqFt = categoryIndex > 0 ? MOSQUITO.lotCategories[categoryIndex - 1].maxSqFt + 1 : 0;
  const pricingSqFt = Math.max(areaResolution.mosquitoTreatableSqFt || 0, categoryFloorSqFt);

  // Pressure multiplier
  let pressure = 1.00;
  const f = property.features || {};
  if (f.trees === 'heavy') pressure += MOSQUITO.pressureFactors.trees_heavy;
  else if (f.trees === 'moderate') pressure += MOSQUITO.pressureFactors.trees_moderate;
  if (f.complexity === 'complex') pressure += MOSQUITO.pressureFactors.complexity_complex;
  else if (f.complexity === 'moderate') pressure += MOSQUITO.pressureFactors.complexity_moderate;
  if (f.pool || f.poolCage) pressure += MOSQUITO.pressureFactors.pool;
  const waterRes = applyMosquitoWaterAndIrrigationPressure(
    pressure, property, f, modifiers, options.legacyMosquitoWaterFlat === true,
  );
  const waterMeta = waterRes.waterMeta;
  const waterMultiplier = waterMeta.waterMultiplier;
  pressure = waterRes.pressure + mosquitoLotSizePressure(pricingSqFt);
  if (waterRes.applyMult) pressure *= waterMultiplier;
  const pressureBeforeCap = pressure;
  pressure = Math.min(pressure, MOSQUITO.pressureCap);

  const recommendationReasons = [];
  if (pressure >= 1.30) recommendationReasons.push('pressure_at_or_above_1_30');
  if (waterRes.recommendByWater) recommendationReasons.push('water_multiplier_at_or_above_1_20');
  if (f.trees === 'heavy') recommendationReasons.push('heavy_trees');
  const recommendedProgram = recommendationReasons.length > 0 ? 'monthly12' : 'seasonal9';
  if (recommendedProgram === 'seasonal9') recommendationReasons.push('seasonal_default_low_pressure');

  const programMeta = normalizeMosquitoProgramSelection(tier);
  const normalizedRequestedTier = programMeta.normalizedRequestedTier;
  const selectedProgram = normalizedRequestedTier || recommendedProgram;
  const tierIndex = MOSQUITO.programs.indexOf(selectedProgram);
  if (tierIndex < 0) throw new Error(`Unknown mosquito program: ${tier}`);
  const tierWasForced = !!normalizedRequestedTier && selectedProgram !== recommendedProgram;
  if (tierWasForced) recommendationReasons.push('forced_by_request');

  // The lot the pricer used: the gross parcel or the treatable area, whichever is larger (an explicit treatable area can stand
  // without a parcel). An unmeasured lot (lotSizeMeasured:false) is not a size: the unverified-area hold below speaks for it.
  const lotSqFtUsed = Math.max(Number(property.lotSqFt) || 0, areaResolution.mosquitoTreatableSqFt || 0);
  const lotAbove2Acres = options.lotSizeMeasured !== false && lotSqFtUsed > MOSQUITO_LOT_ABOVE_2_ACRES_SQFT;
  // A lot at the record cap is a truncated size (4.59 acres or more): hand price, as a quote priced before the rule. The gross
  // parcel is checked on its own: a larger treatable area beside a parcel at the cap does not make the parcel's real size known.
  const lotAtRecordCap = lotAbove2Acres
    && (Number(property.lotSqFt) === MOSQUITO_RECORD_LOT_CAP_SQFT || lotSqFtUsed === MOSQUITO_RECORD_LOT_CAP_SQFT);
  const legacyHandPrice = options.legacySpecialty1126 === true || lotAtRecordCap;
  // The acres past the second (pro-rated), priced for a new quote; zero for a lot at or under 2 acres and for a legacy quote.
  const addedAcres = lotAbove2Acres && !legacyHandPrice
    ? (lotSqFtUsed - MOSQUITO_LOT_ABOVE_2_ACRES_SQFT) / MOSQUITO_SQFT_PER_ACRE
    : 0;
  // A lot above 2 acres is anchored at the 2-acre boundary: this pricer's own answer for the same home on exactly 2 acres (same
  // footprint, features and pressure inputs; options.twoAcreProperty carries the profile re-derived at 2 acres, else the lot is capped
  // here), then the seasonal visit plus $85 for each added acre, and the other program at its existing ratio to seasonal at 2 acres.
  const seasonalIndex = MOSQUITO.programs.indexOf('seasonal9');
  const basis = mosquitoPlanBasis({ options, lotSqFtUsed, pricingSqFt, pressure, pressureBeforeCap, yardPressure: waterRes.pressure });
  let listedPerVisit = (idx) => basis.round(basis.base(idx) * basis.factor);
  if (addedAcres > 0 && seasonalIndex >= 0) {
    const cappedProperty = options.twoAcreProperty && typeof options.twoAcreProperty === 'object'
      ? options.twoAcreProperty
      : {
        ...property,
        lotSqFt: Math.min(Number(property.lotSqFt) || 0, MOSQUITO_LOT_ABOVE_2_ACRES_SQFT),
        ...(Number(property.mosquitoTreatableSqFt) > MOSQUITO_LOT_ABOVE_2_ACRES_SQFT ? { mosquitoTreatableSqFt: MOSQUITO_LOT_ABOVE_2_ACRES_SQFT } : {}),
      };
    const atTwoAcres = priceMosquito(cappedProperty, { ...options, twoAcreProperty: undefined, legacySpecialty1126: true });
    const twoAcrePv = Object.fromEntries(atTwoAcres.tiers.map((t) => [t.tier, t.perVisit]));
    const seasonalAbove = twoAcrePv.seasonal9 + MOSQUITO_ADDED_ACRE_PER_VISIT * addedAcres;
    listedPerVisit = (programIndex) => {
      const name = MOSQUITO.programs[programIndex];
      if (programIndex === seasonalIndex || !(twoAcrePv.seasonal9 > 0)) return Math.round(seasonalAbove);
      return Math.round(seasonalAbove * (twoAcrePv[name] / twoAcrePv.seasonal9));
    };
  }

  const resolveTierPerVisit = (idx) => Math.min(listedPerVisit(idx), mosquitoVisitLimit(property, options));
  const perVisit = resolveTierPerVisit(tierIndex);
  const visits = MOSQUITO.tierVisits[selectedProgram];
  const stationMeta = normalizeMosquitoAddOnCount(stationCount, 'station');
  const dunkMeta = normalizeMosquitoAddOnCount(dunkCount, 'dunk');
  const stationQty = stationMeta.count;
  const dunkQty = dunkMeta.count;
  // Recurring mosquito add-ons are annual add-ons, not per-visit add-ons.
  const stationAddOn = stationQty * MOSQUITO.addOns.in2CareStation.price;
  const dunkAddOn = dunkQty * MOSQUITO.addOns.dunkTablet.price;
  const annualAddOns = stationAddOn + dunkAddOn;
  const annual = perVisit * visits + annualAddOns;
  const monthly = Math.round(annual / 12 * 100) / 100;

  // Cost estimate
  const costs = MOSQUITO.productCosts;
  const { materialPerVisit, minutes } = mosquitoPlannedVisit(lotSqFtUsed * MOSQUITO.productUsage.sprayedLotShare, visits);
  const addOnCost = stationQty * costs.in2CareStation + dunkQty * costs.summitDunkTablet;
  const prodCosting = computeMosquitoAnnualAndMargin({ materialPerVisit, minutes, visits, addOnCost, annual });
  const estimatedOnSiteMinutes = require('./service-duration')._internals.mosquitoOnSiteMinutes(
    { mosquitoTreatableSqFt: areaResolution.mosquitoTreatableSqFt, pricingSqFt },
    property,
  );
  const diagCosting = computeMosquitoAnnualAndMargin({ materialPerVisit, minutes: estimatedOnSiteMinutes, visits, addOnCost, annual });

  const tiers = MOSQUITO.programs.map((name, idx) => {
    const pv = resolveTierPerVisit(idx);
    const v = MOSQUITO.tierVisits[name];
    const ann = pv * v + annualAddOns;
    return {
      tier: name,
      perVisit: pv,
      visits: v,
      annual: ann,
      monthly: Math.round(ann / 12 * 100) / 100,
      name: MOSQUITO.programLabels[name] || name.charAt(0).toUpperCase() + name.slice(1),
      selected: name === selectedProgram,
      recommended: name === recommendedProgram,
      pressureRecommended: name === recommendedProgram,
      isSelected: name === selectedProgram,
      isRecommended: name === recommendedProgram,
    };
  });

  const manualReviewReasons = uniqueList([
    // First, so the reason a customer-facing hold and the office read
    // (manualReviewReasons[0]) names the real cause. A new quote prices the lot (addedAcres) and carries no hold for size.
    lotAbove2Acres && legacyHandPrice ? MOSQUITO_LOT_ABOVE_2_ACRES_REASON : null,
    ...areaResolution.manualReviewReasons,
    ...categoryResolution.manualReviewReasons,
    // A synthetic/default lot (caller passed lotSizeMeasured:false) is not a
    // treatable-area measurement — resolveMosquitoTreatableArea grades any
    // positive lot MEDIUM, so the flag is the only thing that distinguishes
    // a parcel from a guess (same contract as priceCommercialMosquito and
    // priceOneTimeMosquito; owner ruling 2026-09-03).
    options.lotSizeMeasured === false ? 'mosquito_treatable_area_unverified' : null,
    basis.beforeCap > MOSQUITO.pressureCap ? 'pressure_cap_reached' : null,
    stationQty >= 6 ? 'high_station_count' : null,
    dunkQty >= 10 ? 'high_dunk_count' : null,
    lotCategory === 'ACRE' ? 'acre_or_larger_property' : null,
  ]);
  const warnings = uniqueList([
    ...areaResolution.warnings,
    ...categoryResolution.warnings,
    ...waterMeta.warnings,
    ...programMeta.warnings,
    ...stationMeta.warnings,
    ...dunkMeta.warnings,
  ]);

  return {
    service: 'mosquito',
    tier: selectedProgram,
    selectedProgram,
    selectedTier: selectedProgram,
    recommendedProgram,
    recommendedTier: recommendedProgram,
    recommendationReasons: uniqueList(recommendationReasons),
    requestedTier: tier,
    normalizedRequestedTier,
    tierWasForced,
    lotCategory,
    grossLotCategory: categoryResolution.grossLotCategory || property.lotCategory,
    lotCategorySource: categoryResolution.lotCategorySource,
    lotCategoryGuardrailApplied: categoryResolution.lotCategoryGuardrailApplied,
    originalLotCategory: categoryResolution.originalLotCategory,
    adjustedLotCategory: categoryResolution.adjustedLotCategory,
    mosquitoTreatableSqFt: areaResolution.mosquitoTreatableSqFt,
    mosquitoTreatableSqFtSource: areaResolution.source,
    mosquitoTreatableSqFtConfidence: areaResolution.confidence,
    fallbackTreatableSqFt: areaResolution.fallbackTreatableSqFt,
    missingAreaData: areaResolution.missingAreaData,
    pricingSqFt,
    // Acres past the second that this price carries ($85 per visit each, pro-rated); 0 on a lot at or under 2 acres.
    ...(addedAcres > 0 ? { mosquitoAddedAcres: Math.round(addedAcres * 1000) / 1000, mosquitoAddedAcreAdder: MOSQUITO_ADDED_ACRE_PER_VISIT } : {}),
    // The lot is the record cap, so the real lot may be larger: staff read MOSQUITO_LOT_AT_RECORD_CAP_TEXT beside the hold.
    ...(lotAtRecordCap ? { mosquitoLotAtRecordCap: true } : {}),
    basePrice: basis.base(tierIndex), pressureMultiplier: basis.factor,
    pressureBeforeCap: basis.beforeCap,
    perVisit, visits, annual, monthly,
    tiers,
    addOns: {
      stationCount: stationQty,
      dunkCount: dunkQty,
      stationAddOn,
      dunkAddOn,
      annualAddOns,
    },
    costs: {
      adulticide: 'Deltamethrin and bifenthrin in turn',
      igr: 'Pyriproxyfen + Novaluron',
      materialPerVisit,
      addOnCost: Math.round(addOnCost * 100) / 100,
      laborPerVisit: Math.round(prodCosting.laborPerVisitCost * 100) / 100,
      vehiclePerVisit: MOSQUITO.visitCost.vehicle,
      callbackReservePerVisit: MOSQUITO.visitCost.callbackReserve,
      annualCost: prodCosting.annualCost,
    },
    margin: prodCosting.margin,
    marginFloorOk: prodCosting.marginFloorOk,
    // Read-only calibrated duration & shadow diagnostic margin (scheduling's minutes; never mutates laborCost or marginFloorOk).
    estimatedOnSiteMinutes,
    diagnosticEstimatedMinutes: estimatedOnSiteMinutes,
    diagnosticLaborPerVisit: Math.round(diagCosting.laborPerVisitCost * 100) / 100,
    diagnosticAnnualCost: diagCosting.annualCost,
    diagnosticMargin: diagCosting.margin,
    diagnosticMarginFloorOk: diagCosting.marginFloorOk,
    requiresManualReview: manualReviewReasons.length > 0,
    manualReviewReasons,
    warnings,
    waterMultiplier,
    waterMultiplierSource: waterMeta.waterMultiplierSource,
  };
}

// ============================================================
// TERMITE BAIT STATIONS
// ============================================================
// Termite bond (re-treatment warranty rider, owner 2026-07-20). Fixed
// quarterly rate by term, riding the same quarterly station check as the
// bait program — so it prices per application, exact by construction
// (annual = quarterly x 4; monthly = annual / 12, all whole cents for the
// seeded 60/54/45 rates). The NAME is a load-bearing contract: the
// termite_bonds lifecycle sync recognizes completed visits by the
// "Termite Bond" + "(N-Year" fragments in service_type and mints the bond
// row at that term.
function priceTermiteBond(term) {
  const cfg = TERMITE.bond[term];
  if (!cfg) return null;
  const quarterly = cfg.quarterly;
  const annual = Math.round(quarterly * 4 * 100) / 100;
  return {
    service: 'termite_bond',
    bondTerm: term,
    bondYears: cfg.years,
    name: `Termite Bond (${cfg.label} Term)`,
    annual,
    monthly: Math.round((annual / 12) * 100) / 100,
    perApp: quarterly,
    visitsPerYear: TERMITE.monitoringVisitsPerYear,
    // Fixed warranty rate: no WaveGuard tier count, no bundle % discount.
    discountable: false,
  };
}

// Station rental uplift (owner 2026-07-26). The customer pays $0 to install;
// the install price they did NOT pay is recovered as a fixed per-application
// charge on the same quarterly station check the monitoring rides.
//
// Deliberately a SEPARATE line item rather than a bump to the monitoring
// rate, mirroring priceTermiteBond: termite_bait is WaveGuard-tier-counting
// and bundle-discountable, so folding hardware recovery into its monthly
// would let a Platinum bundle discount eat the station cost. This line is
// registered in excludedFromPercentDiscount instead.
//
// The uplift does not expire — recoveryQuarters is the amortization horizon
// used to size it, not a term after which it stops (owner ruling).
function priceTermiteStationRental(installPrice) {
  const quarters = Number(TERMITE.rental?.recoveryQuarters);
  const price = Number(installPrice);
  if (!Number.isFinite(quarters) || quarters <= 0) return null;
  if (!Number.isFinite(price) || price <= 0) return null;
  // Whole dollars: this is a doorstep line on a customer-facing quote, and
  // the annual/monthly derivations below stay exact only if perApp is clean.
  const perApp = Math.round(price / quarters);
  if (perApp <= 0) return null;
  const visitsPerYear = TERMITE.monitoringVisitsPerYear;
  const annual = Math.round(perApp * visitsPerYear * 100) / 100;
  return {
    service: 'termite_station_rental',
    name: 'Termite Station Rental',
    perApp,
    annual,
    monthly: Math.round((annual / 12) * 100) / 100,
    visitsPerYear,
    // What the stations would have cost to buy outright — drives the
    // "$0 today / $NNN value" framing on the options comparison.
    retailValue: Math.round(price),
    recoveryQuarters: quarters,
    // Waves owns the hardware; cancelling ends the rental and the stations
    // come out of the ground. Load-bearing for the agreement copy.
    retainedOwnership: true,
    discountable: false,
  };
}

// Mosquito misting SYSTEM (scope ~/mosquito-misting-scope-20260924.md 4.3).
// Install (tier price + nozzle/riser overage) is a one-time charge; the plan
// is a fixed fee per monthly application; refills bill per refill application and are NOT in
// `annual` (refill.annualEstimate is informational). DRAFT constants, dealer
// cost unknown: the estimate engine only calls this behind GATE_MOSQUITO_MISTING.
// `risers` is the number of risers requested; the first includedRisers are free.
// priceMosquitoMisting is a short orchestrator over the pure helpers below (each stays under the complexity limit).
const isPlainObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

// Tier and refill solution. A replay (options.knobs, the stored quote-time snapshot) resolves an IMPLICIT tier or solution from the
// stamp itself, so a saved input like `mosquitoMisting: true` replays the system it was sold as even after the live defaults
// change. An explicit option still wins; a mismatch with the stamp still skips the stamp (resolveMistingBasis).
function resolveMistingChoice(options) {
  const M = MOSQUITO_MISTING;
  const reasons = [];
  const stamped = allowedPricerKnobs(options);
  // An invalid explicit choice records its reason and falls back to the STAMPED normalized choice on a replay (the tier or
  // solution the sent quote was actually priced as), and to the live default only on a fresh quote (Codex #6503 r11).
  const stampedTier = stamped && hasOwn(M.tiers, String(stamped.tier ?? '').toLowerCase()) ? String(stamped.tier).toLowerCase() : null;
  const stampedSolution = stamped && hasOwn(M.refills, String(stamped.refillSolution ?? '').toLowerCase()) ? String(stamped.refillSolution).toLowerCase() : null;
  let tier = String(options.tier ?? stampedTier ?? M.defaultTier).trim().toLowerCase();
  if (!hasOwn(M.tiers, tier)) {
    reasons.push('mosquito_misting_unknown_tier');
    tier = stampedTier || M.defaultTier;
  }
  let solution = String(options.solution ?? stampedSolution ?? M.defaultSolution).trim().toLowerCase();
  if (!hasOwn(M.refills, solution)) {
    reasons.push('mosquito_misting_unknown_solution');
    solution = stampedSolution || M.defaultSolution;
  }
  return { tier, solution, reasons };
}

// Pricing basis: the live (DB-synced) constants, or the knobs a sent estimate was priced under (options.knobs, injected by the
// replay paths from the stored row). A knob stamped for a different tier or solution does not apply (the whole snapshot is
// skipped, like the termite "stamped for THIS system" rule); a missing or non-finite knob falls back per field.
function mistingKnobReader(snap) {
  return (name, live, { positive = false, whole = false } = {}) => {
    const v = snap ? snap[name] : undefined;
    const ok = typeof v === 'number' && Number.isFinite(v) && (positive ? v > 0 : v >= 0) && (!whole || Number.isInteger(v));
    return ok ? v : live;
  };
}
function resolveMistingBasis({ tier, solution }, knobs) {
  const M = MOSQUITO_MISTING;
  const tierCfg = M.tiers[tier];
  const refillCfg = M.refills[solution];
  const matches = isPlainObject(knobs)
    && (!knobs.tier || knobs.tier === tier)
    && (!knobs.refillSolution || knobs.refillSolution === solution);
  const knob = mistingKnobReader(matches ? knobs : null);
  // Smart-never-below-Essential floor (owner 2026-11-27): on fresh smart quotes,
  // carry the comparable Essential tier basis so Smart never undercuts Essential
  // at 29+ nozzles. On a legacy replay (matching knobs without essentialTierPrice),
  // keep both null so already-sent quotes replay verbatim at their stamped price.
  const essentialCfg = M.tiers.essential;
  const essentialTierPrice = tier === 'smart'
    ? (matches ? knob('essentialTierPrice', null) : (essentialCfg ? essentialCfg.price : null))
    : null;
  const essentialIncludedNozzles = tier === 'smart'
    ? (matches ? knob('essentialIncludedNozzles', null, { positive: true, whole: true }) : (essentialCfg ? essentialCfg.includedNozzles : null))
    : null;
  return {
    tierPrice: knob('tierPrice', tierCfg.price),
    hardwareCost: knob('hardwareCost', tierCfg.hardwareCost),
    includedNozzles: knob('includedNozzles', tierCfg.includedNozzles, { positive: true, whole: true }),
    essentialTierPrice,
    essentialIncludedNozzles,
    extraNozzlePrice: knob('extraNozzlePrice', M.extraNozzlePrice),
    extraNozzleCost: knob('extraNozzleCost', M.extraNozzleCost),
    includedRisers: knob('includedRisers', M.includedRisers, { whole: true }),
    extraRiserPrice: knob('extraRiserPrice', M.extraRiserPrice),
    extraRiserCost: knob('extraRiserCost', M.extraRiserCost),
    installTechs: knob('installTechs', M.install.techs, { positive: true }),
    installHours: knob('installHours', M.install.hours),
    laborRate: knob('laborRate', GLOBAL.LABOR_RATE, { positive: true }),
    planMonthly: knob('planMonthly', M.plan.monthly, { positive: true }),
    planVisitsPerYear: knob('planVisitsPerYear', M.plan.visitsPerYear, { positive: true }),
    laborMinutesPerVisit: knob('laborMinutesPerVisit', M.plan.laborMinutesPerVisit),
    partsReservePerMonth: knob('partsReservePerMonth', M.plan.partsReservePerMonth),
    refillPrice: knob('refillPrice', refillCfg.price),
    refillProductCost: knob('refillProductCost', refillCfg.productCost),
    serviceCallNoPlan: knob('serviceCallNoPlan', M.serviceCallNoPlan),
    // The layout limits a sent quote was validated under (Codex #6503 r7): replayed from the stamp so a later change to the
    // code-owned limits cannot turn a priced quote into a manual one, or reset its refill count.
    minNozzles: knob('minNozzles', M.minNozzles, { positive: true, whole: true }),
    maxNozzles: knob('maxNozzles', M.maxNozzles, { positive: true, whole: true }),
    maxRisers: knob('maxRisers', M.maxRisers, { whole: true }),
    maxRefillsPerYear: knob('maxRefillsPerYear', M.maxRefillsPerYear, { whole: true }),
    defaultRefillsPerYear: knob('defaultRefillsPerYear', M.defaultRefillsPerYear, { whole: true }),
  };
}

// The requested counts, validated (reasons are appended in the order the checks run).
function resolveMistingNozzles(raw, basis, reasons) {
  // A physical count is a whole number: a fractional input is invalid (reason + fallback), never silently rounded
  // into a different quote (Codex #6503 r8).
  let nozzles = raw == null ? basis.includedNozzles : Number(raw);
  if (!Number.isInteger(nozzles) || nozzles < basis.minNozzles) {
    reasons.push('mosquito_misting_invalid_nozzles');
    nozzles = basis.includedNozzles;
  }
  const oversize = nozzles > basis.maxNozzles;
  if (oversize) reasons.push('mosquito_misting_oversize');
  return { nozzles, oversize };
}
function resolveMistingRisers(raw, basis, reasons) {
  let risers = raw == null ? 0 : Number(raw);
  if (!Number.isInteger(risers) || risers < 0) {
    reasons.push('mosquito_misting_invalid_risers');
    risers = 0;
  }
  const oversize = risers > basis.maxRisers;
  if (oversize) reasons.push('mosquito_misting_oversize_risers');
  return { risers, oversize };
}
function resolveMistingRefills(raw, basis, reasons) {
  let refillsPerYear = raw == null ? basis.defaultRefillsPerYear : Number(raw);
  // Refills are discrete applications: a whole number from 0 to the stamped cap (Codex #6503 r9).
  if (!Number.isInteger(refillsPerYear) || refillsPerYear < 0 || refillsPerYear > basis.maxRefillsPerYear) {
    reasons.push('mosquito_misting_invalid_refills');
    refillsPerYear = basis.defaultRefillsPerYear;
  }
  return refillsPerYear;
}

// The knobs this line was priced under, stamped on the line (replayed from the stored row).
function mistingPricingKnobs(choice, basis) {
  return {
    tier: choice.tier,
    tierPrice: basis.tierPrice,
    hardwareCost: basis.hardwareCost,
    includedNozzles: basis.includedNozzles,
    ...(choice.tier === 'smart' && basis.essentialTierPrice != null && basis.essentialIncludedNozzles != null
      ? {
        essentialTierPrice: basis.essentialTierPrice,
        essentialIncludedNozzles: basis.essentialIncludedNozzles,
      }
      : {}),
    extraNozzlePrice: basis.extraNozzlePrice,
    extraNozzleCost: basis.extraNozzleCost,
    includedRisers: basis.includedRisers,
    extraRiserPrice: basis.extraRiserPrice,
    extraRiserCost: basis.extraRiserCost,
    installTechs: basis.installTechs,
    installHours: basis.installHours,
    laborRate: basis.laborRate,
    minNozzles: basis.minNozzles,
    maxNozzles: basis.maxNozzles,
    maxRisers: basis.maxRisers,
    maxRefillsPerYear: basis.maxRefillsPerYear,
    planMonthly: basis.planMonthly,
    planVisitsPerYear: basis.planVisitsPerYear,
    laborMinutesPerVisit: basis.laborMinutesPerVisit,
    partsReservePerMonth: basis.partsReservePerMonth,
    refillSolution: choice.solution,
    refillPrice: basis.refillPrice,
    refillProductCost: basis.refillProductCost,
    defaultRefillsPerYear: basis.defaultRefillsPerYear,
    serviceCallNoPlan: basis.serviceCallNoPlan,
  };
}

// Manual quote above the largest standard layout: the requested work stays visible, nothing is priced.
function mistingOversizeResult(base, reasons) {
  return {
    ...base,
    annual: null,
    monthly: null,
    installation: { price: null, retailValue: null, materialCost: null, laborCost: null, totalCost: null, margin: null },
    quoteRequired: true,
    requiresManualReview: true,
    manualReviewReasons: reasons,
  };
}

function buildMistingPricedResult(base, basis, reasons) {
  const { extraNozzles, extraRisers } = base;
  // Cents are kept: the DB-authoritative row may hold fractional tier or overage prices (Codex #6503 r11).
  const rawPrice = Math.round((basis.tierPrice + extraNozzles * basis.extraNozzlePrice + extraRisers * basis.extraRiserPrice) * 100) / 100;
  const essentialComparablePrice = base.tier === 'smart'
    && basis.essentialTierPrice != null
    && basis.essentialIncludedNozzles != null
    ? Math.round((
      basis.essentialTierPrice
      + Math.max(0, base.nozzles - basis.essentialIncludedNozzles) * basis.extraNozzlePrice
      + extraRisers * basis.extraRiserPrice
    ) * 100) / 100
    : null;
  const price = essentialComparablePrice != null ? Math.max(rawPrice, essentialComparablePrice) : rawPrice;
  const materialCost = Math.round((basis.hardwareCost + extraNozzles * basis.extraNozzleCost + extraRisers * basis.extraRiserCost) * 100) / 100;
  const laborCost = Math.round(basis.installTechs * basis.installHours * basis.laborRate * 100) / 100;
  const totalCost = Math.round((materialCost + laborCost) * 100) / 100;
  // annual = per-application price × the configured cadence (pre-push audit P1: an edited visitsPerYear must move annual).
  const annual = Math.round(basis.planMonthly * basis.planVisitsPerYear * 100) / 100;
  const planCostAnnual = Math.round(
    ((basis.laborMinutesPerVisit / 60) * basis.laborRate * basis.planVisitsPerYear + basis.partsReservePerMonth * 12) * 100,
  ) / 100;
  return {
    ...base,
    annual,
    // The monthly AVERAGE of the configured annual (per application × cadence / 12).
    monthly: Math.round(annual / 12 * 100) / 100,
    // The plan is monthly applications: customer surfaces read "per application".
    perApp: basis.planMonthly,
    perVisit: basis.planMonthly,
    installation: {
      price,
      retailValue: price,
      materialCost,
      laborCost,
      totalCost,
      margin: price > 0 ? Math.round(((price - totalCost) / price) * 1000) / 1000 : null,
    },
    plan: {
      monthly: basis.planMonthly,
      annual,
      costAnnual: planCostAnnual,
      margin: annual > 0 ? Math.round(((annual - planCostAnnual) / annual) * 1000) / 1000 : null,
    },
    quoteRequired: false,
    requiresManualReview: reasons.length > 0,
    manualReviewReasons: reasons,
  };
}

function priceMosquitoMisting(property, options = {}) {
  const choice = resolveMistingChoice(options);
  const { reasons } = choice;
  const basis = resolveMistingBasis(choice, allowedPricerKnobs(options));
  const { nozzles, oversize: nozzlesOversize } = resolveMistingNozzles(options.nozzles, basis, reasons);
  const { risers, oversize: risersOversize } = resolveMistingRisers(options.risers, basis, reasons);
  const refillsPerYear = resolveMistingRefills(options.refillsPerYear, basis, reasons);
  const refillCfg = MOSQUITO_MISTING.refills[choice.solution];

  const base = {
    service: 'mosquito_misting',
    name: 'Mosquito Misting Service Plan',
    tier: choice.tier,
    tierLabel: MOSQUITO_MISTING.tiers[choice.tier].label,
    solution: choice.solution,
    nozzles,
    risers,
    installEstimatedOnSiteMinutes: (nozzlesOversize || risersOversize)
      ? null
      : require('./service-duration')._internals.mosquitoMistingInstallMinutes({ nozzles, risers }),
    extraNozzles: Math.max(0, nozzles - basis.includedNozzles),
    extraRisers: Math.max(0, risers - basis.includedRisers),
    refill: {
      solution: choice.solution,
      label: refillCfg.label,
      perFill: basis.refillPrice,
      productCost: basis.refillProductCost,
      refillsPerYear,
      annualEstimate: Math.round(basis.refillPrice * refillsPerYear * 100) / 100,
    },
    refillsBilledPerApplication: true,
    visitsPerYear: basis.planVisitsPerYear,
    requiresMeasurement: false,
    pricingKnobs: mistingPricingKnobs(choice, basis),
  };
  if (nozzlesOversize || risersOversize) return mistingOversizeResult(base, reasons);
  const result = buildMistingPricedResult(base, basis, reasons);
  assertFinitePriceFields([result]);
  return result;
}

// Termite program cost model (plan 2026-09-03 §A1, LAB-006 — REPORT ONLY).
// Install = hardware + laborMaterial + misc per station plus the computed
// (never billed) install labor. Steady-state annual = service labor
// (5 min/station + the shared drive time, per visit × visits) + cartridge
// replacement (installed cartridges × label-driven replacement rate × the
// cartridge cost) + an ASSUMED activity follow-up reserve (fraction of one
// service visit's labor). Cartridge inputs live on TERMITE.cartridges and
// are DB-tunable via pricing_config.termite_install; the station and
// cartridge costs may come from the inventory catalog (db-bridge link),
// which is what materialCostSource reports.
// Install-price knobs for one quote: the replayed snapshot's values where
// present and sane, else the live system/config values. See priceTermiteBait.
// The station-count rule for one quote: { spacingFt, lineAllowanceFt }. `snap` is the
// saved quote's snapshot or null; one from before the stamp keeps its old rule.
function resolveTermiteStationRule(sys, snap) {
  const live = { spacingFt: sys.spacingFt || TERMITE.stationSpacing, lineAllowanceFt: sys.lineAllowanceFt || 0 };
  if (!snap) return live;
  if (Number(snap.spacingFt) > 0) return { spacingFt: Number(snap.spacingFt), lineAllowanceFt: Math.max(0, Number(snap.lineAllowanceFt) || 0) };
  return { spacingFt: sys.unstampedSpacingFt || live.spacingFt, lineAllowanceFt: 0 };
}

const countTermiteStations = (wallFt, { minStations, spacingFt, lineAllowanceFt }) => (
  Math.max(minStations, Math.ceil((wallFt + lineAllowanceFt) / spacingFt)));

function resolveTermiteInstallBasis(sys, selectedSystem, knobs) {
  const snap = knobs && typeof knobs === 'object' && (!knobs.system || knobs.system === selectedSystem) ? knobs : null;
  const positive = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);
  const nonNegative = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : null);
  const replayedStationCost = snap ? positive(snap.stationCost) : null;
  return {
    stationCost: replayedStationCost ?? sys.stationCost,
    stationCostSource: replayedStationCost != null ? 'replay' : (sys.stationCostSource === 'catalog' ? 'catalog' : 'config'),
    laborMaterial: (snap && nonNegative(snap.laborMaterial)) ?? sys.laborMaterial,
    misc: (snap && nonNegative(snap.misc)) ?? sys.misc,
    installMultiplier: (snap && positive(snap.installMultiplier)) ?? TERMITE.installMultiplier,
    minStations: (snap && positive(snap.minStations)) ?? TERMITE.minStations,
    ...resolveTermiteStationRule(sys, snap),
  };
}

// Steady-state annual program cost for a termite line that persisted only
// its station count (the Admin V1 CLIENT_FALLBACK envelope carries no costs
// block) — the same model priceTermiteBait emits, on the LIVE basis, for
// the production pricing audit's COGS view (codex #4313 r8 P1). Report only.
function termiteProgramAnnualCostForStations(stations, system = TERMITE.defaultSystem, { visitsPerYear = null } = {}) {
  const n = Number(stations);
  if (!(n > 0)) return null;
  const selected = TERMITE.systems[system] ? system : TERMITE.defaultSystem;
  const sys = TERMITE.systems[selected];
  const stationCost = Number(sys?.stationCost) || 0;
  // The stored row says how many service visits the program bills — 4 on
  // the quarterly program, 1 on the annual plan (codex #4424 r1 P2).
  const visits = Number(visitsPerYear) > 0 ? Number(visitsPerYear) : TERMITE.monitoringVisitsPerYear;
  const model = termiteProgramCostModel({
    stations: n,
    installMaterialCost: n * (stationCost + (Number(sys?.laborMaterial) || 0) + (Number(sys?.misc) || 0)),
    installLabor: n * 0.083 * GLOBAL.LABOR_RATE,
    visitsPerYear: visits,
    stationCost,
    system: selected,
  });
  return model.annualTotal;
}

// Annual protection plan basis (ruling A-1 = P1): the replayed snapshot's
// plan constants where stamped, else the live TERMITE.annualPlan (which the
// DB bridge may have overlaid from pricing_config.termite_annual_plan).
// [key, default] — a stamped or live value is accepted only inside
// TERMITE.annualPlanBounds, the SAME bands the admin validator enforces at
// write time (one home, constants.js), so a value outside them can only be a
// forged or corrupted stamp, never a saved config; it is ignored and the live
// value (or default) prices instead. The engine is the dollar authority: a
// replay stamp may pin WHICH saved constants price a quote, never invent
// amounts the config could not hold. A stamped yearly quote missing a key takes
// the code default, never the live setting: a settings edit cannot move it.
// setupPerStationAfter has no default of its own: unless all three setup values are usable, every station is at setupPerStation.
const TERMITE_ANNUAL_PLAN_KNOBS = Object.freeze([
  ['setupPerStation', 30], ['setupFirstStations', 8], ['setupPerStationAfter', null],
  ['annualBase', 249], ['annualStep', 50], ['bracketStations', 5], ['bracketFloor', 10],
]);
const TERMITE_ANNUAL_PLAN_MODES = new Set(['annual_protection', 'annual_monitoring']);
function resolveTermiteAnnualPlanBasis(knobs) {
  const { annualPlan: live, annualPlanBounds: bounds } = TERMITE;
  // An empty snapshot is a saved quote that kept only its inputs: older than any settings change, like its 15 ft count.
  const snap = TERMITE_ANNUAL_PLAN_MODES.has(knobs?.plan) || (knobs && Object.keys(knobs).length === 0) ? knobs : null;
  const stampedCount = (key, max, fallback) => {
    const n = Number(snap?.[key]);
    if (Number.isInteger(n) && n >= 1 && n <= max) return n;
    return Number(live[key]) > 0 ? Number(live[key]) : fallback;
  };
  const basis = {
    visitsPerYear: stampedCount('visitsPerYear', 24, 1),
    coverageMonths: stampedCount('coverageMonths', 120, 12),
    label: typeof snap?.label === 'string' && snap.label.trim() && snap.label.length <= 120
      ? snap.label : (live.label || 'Subterranean Termite Protection'),
  };
  const source = snap || live;
  for (const [key, fallback] of TERMITE_ANNUAL_PLAN_KNOBS) {
    const { min = 0, max = Infinity, integer = false } = bounds[key] || {};
    // Numbers only: Number(null), Number('') and Number(true) would read as 0 and 1.
    const accept = (v) => Number.isFinite(v) && v >= min && v <= max && (!integer || Number.isInteger(v));
    basis[key] = accept(source[key]) ? source[key] : fallback;
  }
  const slides = ['setupPerStation', 'setupFirstStations'].every((key) => basis[key] === source[key]);
  basis.setupPerStationAfter = (slides && basis.setupPerStationAfter) || basis.setupPerStation;
  return basis;
}

// Station setup (owner 2026-12-24 "ok good"): one rate for the first stations, another for each one after them.
function termiteSetupFeeForStations(stations, plan) {
  const first = Math.min(stations, plan.setupFirstStations);
  return Math.round(first * plan.setupPerStation + (stations - first) * plan.setupPerStationAfter);
}

// annual = base + step × max(0, ceil((stations − floor) / bracket)) — whole dollars.
function termiteAnnualPlanFeeForStations(stations, plan = resolveTermiteAnnualPlanBasis(null)) {
  const n = Math.max(1, Number(stations) || 0);
  const brackets = Math.max(0, Math.ceil((n - plan.bracketFloor) / plan.bracketStations));
  return Math.round(plan.annualBase + brackets * plan.annualStep);
}

// The program shape a termite quote is billed under — resolved ONCE so the
// pricer carries no per-field plan/quarterly branching.
//   quarterly:         install (or $0 on a rental) + bracketed station checks × 4
//   annual_protection: station SETUP fee + prepaid annual fee × 1 (ruling A-1 = P1)
// Margin on what is actually BILLED for the hardware — the outright install
// on the quarterly program, the station setup fee on the annual plan (ruling
// A-1 accepts its ≈ −10 %). A RENTAL keeps reporting the retail install
// margin exactly as it did before this lane (the amortized uplift carries the
// hardware; nothing here changes the shipped rental feature's figures).
const billedMargin = (billed, cost) => (billed > 0 ? (billed - cost) / billed : 0);
function resolveAnnualTermiteProgram({ mode, annualPlan, stations, installCost, operatorTerms = null }) {
  const isProtection = mode === 'annual_protection';
  const regularSetupFee = termiteSetupFeeForStations(stations, annualPlan);
  const ourAnnualFee = termiteAnnualPlanFeeForStations(stations, annualPlan);
  // Staff-entered terms settle here, before any monthly, annual or per-application figure is derived.
  const setupFee = operatorTerms ? 0 : regularSetupFee;
  const annualFee = require('./termite-operator-terms').matchedYearlyFee(ourAnnualFee, operatorTerms);
  return {
    plan: mode,
    isRentedStations: false,
    ownership: isProtection ? 'plan' : 'own',
    stationsOwnedBy: 'waves',
    installKind: 'setup',
    billedInstallPrice: setupFee,
    billedInstallMargin: billedMargin(setupFee, installCost),
    visitsPerYear: isProtection ? annualPlan.visitsPerYear : 1,
    monitoringMonthly: Math.round((annualFee / 12) * 100) / 100,
    monitoringAnnual: annualFee,
    monitoringModel: mode,
    perApp: annualFee,
    planFields: {
      ...(isProtection ? {
        planLabel: annualPlan.label,
        planTerms: { coverageMonths: annualPlan.coverageMonths, visitsPerYear: annualPlan.visitsPerYear, retreatOnly: true, subterraneanOnly: true, renewal: 'annual' },
      } : {}),
      setup: {
        price: setupFee, perStation: annualPlan.setupPerStation, stations, tierDiscountable: false,
        firstStations: annualPlan.setupFirstStations, perStationAfter: annualPlan.setupPerStationAfter,
        ...(operatorTerms ? { waived: true } : {}),
      },
      annualFee,
      // Staff screens only: stripped from every customer payload (STRIPPED_INTERNAL_KEYS).
      ...(operatorTerms ? {
        termiteTermsApplied: { regularSetupFee, ourAnnualFee, otherYearlyPrice: operatorTerms.otherYearlyPrice, needsPestAtHome: operatorTerms.needsPestAtHome },
      } : {}),
    },
    planKnobs: { plan: mode, ...Object.fromEntries(TERMITE_ANNUAL_PLAN_KNOBS.map(([key]) => [key, annualPlan[key]])) },
  };
}

function resolveTermiteProgram({ isAnnualPlan, isAnnualMonitoring, annualPlan, stations, installPrice, installCost, ownership, operatorTerms }) {
  if (isAnnualPlan) return resolveAnnualTermiteProgram({ mode: 'annual_protection', annualPlan, stations, installCost });
  if (isAnnualMonitoring) return resolveAnnualTermiteProgram({ mode: 'annual_monitoring', annualPlan, stations, installCost, operatorTerms });
  const isRentedStations = ownership === 'rent';
  const monitoringMonthly = termiteMonitoringMonthlyForStations(stations);
  return {
    plan: 'quarterly',
    isRentedStations,
    ownership,
    stationsOwnedBy: isRentedStations ? 'waves' : 'customer',
    installKind: 'install',
    billedInstallPrice: isRentedStations ? 0 : installPrice,
    billedInstallMargin: billedMargin(installPrice, installCost),
    visitsPerYear: TERMITE.monitoringVisitsPerYear,
    monitoringMonthly,
    monitoringAnnual: monitoringMonthly * 12,
    monitoringModel: 'station_brackets',
    perApp: Math.round(monitoringMonthly * (12 / TERMITE.monitoringVisitsPerYear) * 100) / 100,
    planFields: {},
    // Stamp the billed program even when the annual-plan gate is off. A
    // saved request can still contain plan='annual_protection'; replay must
    // therefore use the stored RESULT's quarterly identity rather than a
    // later live gate that would reinterpret the original request.
    planKnobs: { plan: 'quarterly' },
  };
}

// Calibrated 2026-12-02 (owner ruling) from live field station checks: 36 min / 17 sta, 29 min / 22 sta (~36 min for 15 sta = 2.4 min/station).
const TERMITE_SERVICE_MINUTES_PER_STATION = 2.4;
function termiteProgramCostModel({ stations, installMaterialCost, installLabor, visitsPerYear, stationCost, system }) {
  // TERMITE.cartridges describes Trelona ATBS (two cartridges per station,
  // Trelona replacement rate and cartridge cost). Advance stays priceable
  // for stored-estimate replay only and has no consumable model here —
  // its cartridge terms are zero, never Trelona's (codex #4313 r1 P2).
  const hasCartridgeModel = system === 'trelona' && TERMITE.cartridges && typeof TERMITE.cartridges === 'object';
  const c = hasCartridgeModel ? TERMITE.cartridges : {};
  const nonNegative = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : 0);
  const cartridgesPerStation = nonNegative(c.cartridgesPerStation);
  const replacementRate = nonNegative(c.replacementRate);
  const cartridgeCost = nonNegative(c.cartridgeCost);
  const followUpVisitReserve = nonNegative(c.followUpVisitReserve);
  const visits = nonNegative(visitsPerYear);
  const onSiteMinutes = stations * TERMITE_SERVICE_MINUTES_PER_STATION;
  const serviceLaborPerVisit = laborCost(onSiteMinutes);
  const serviceLaborAnnual = serviceLaborPerVisit * visits;
  const cartridgeReplacementAnnual = stations * cartridgesPerStation * replacementRate * cartridgeCost;
  const followUpReserveAnnual = followUpVisitReserve * serviceLaborPerVisit;
  return {
    installMaterial: roundMoney(installMaterialCost),
    installLabor: roundMoney(installLabor),
    installTotal: roundMoney(installMaterialCost + installLabor),
    stationCost: roundMoney(nonNegative(stationCost)),
    cartridgeCost: roundMoney(cartridgeCost),
    cartridgesPerStation,
    cartridgeReplacementRate: replacementRate,
    followUpVisitReserve,
    serviceMinutesPerVisit: onSiteMinutes + reportingDriveMinutes(),
    serviceLaborPerVisit: roundMoney(serviceLaborPerVisit),
    serviceVisitsPerYear: visits,
    serviceLaborAnnual: roundMoney(serviceLaborAnnual),
    cartridgeReplacementAnnual: roundMoney(cartridgeReplacementAnnual),
    followUpReserveAnnual: roundMoney(followUpReserveAnnual),
    annualTotal: roundMoney(serviceLaborAnnual + cartridgeReplacementAnnual + followUpReserveAnnual),
    cartridgeModel: hasCartridgeModel ? 'trelona' : 'none',
  };
}

// Everything priceTermiteBait resolves BEFORE it can price: the system and
// tier requests, the footprint / perimeter measurements and their state, the
// property install modifiers, and the warning / review lists they produce.
// Pure resolution — no price is computed here (extracted so the pricer
// itself stays under the complexity limit, codex #4313 r9 P2).
function resolveTermiteBaitContext(property, options, { system, monitoringTier, modifiers, knobs = null }) {
  const systemResolution = normalizeTermiteSystem(system);
  const monitoringResolution = normalizeTermiteMonitoringTier(monitoringTier);
  const selectedSystem = systemResolution.selectedSystem;
  const selectedMonitoringTier = monitoringResolution.selectedMonitoringTier;
  const footprintResolution = resolveTermiteFootprint(property, options);
  // A length staff typed for the bait wins; then the county's walls; then today's order.
  const ownResolution = resolveTermiteBaitPerimeter(property, options);
  const perimeterResolution = (!ownResolution.wasManualOverride && ownResolution.source !== 'manual_override'
    && countyBaitPerimeter(property, options, { knobs, system: selectedSystem })) || ownResolution;
  const complexity = normalizeTermiteComplexity(property, options);
  const computedPerimeter = footprintResolution.value !== null
    ? termiteFormulaPerimeter(footprintResolution.value, property, options)
    : null;
  const footprintRequired = perimeterResolution.source !== 'manual_override';
  const measurementState = footprintRequired
    ? mergeMeasurementState(footprintResolution, perimeterResolution)
    : mergeMeasurementState(perimeterResolution);
  const constructionMult = normalizePositiveTermiteModifier(
    modifiers.termiteConstructionMult,
    1.0,
    'invalid_termite_construction_multiplier_defaulted_to_1'
  );
  const foundationAdj = normalizeFiniteTermiteModifier(
    modifiers.termiteFoundationAdj,
    0,
    'invalid_termite_foundation_adjustment_defaulted_to_0'
  );
  const measurementWarnings = uniqueList([
    ...measurementState.warnings,
    ...systemResolution.warnings,
    ...monitoringResolution.warnings,
    ...constructionMult.warnings,
    ...foundationAdj.warnings,
  ]);
  const storiesSourceForBait = String(property.storiesSource || '').toLowerCase();
  const manualReviewReasons = uniqueList([
    ...measurementState.manualReviewReasons,
    ...constructionMult.warnings,
    ...foundationAdj.warnings,
    // Perimeter derived from a footprint whose stories count was a guess —
    // a 2-story home defaulted to 1 story doubles the footprint and inflates
    // the station count. Review-surfacing only; the price is unchanged.
    ...((storiesSourceForBait === 'default' || storiesSourceForBait === 'estimated') &&
      perimeterResolution.source === 'computed_from_footprint'
      ? ['stories_estimated']
      : []),
  ]);
  return {
    systemResolution, monitoringResolution, selectedSystem, selectedMonitoringTier,
    footprintResolution, perimeterResolution, complexity, computedPerimeter, footprintRequired,
    measurementState, constructionMult, foundationAdj, measurementWarnings, manualReviewReasons,
  };
}

function priceTermiteBait(property, options = {}) {
  const {
    // No destructure default (codex P2): an absent system must reach
    // normalizeTermiteSystem, whose fallback is TERMITE.defaultSystem
    // (Trelona-only menu, owner 2026-07-28) — a literal here would shadow
    // it and quote 10-ft Advance for direct callers.
    system,
    // Quote-time cost-basis snapshot replayed from a stored estimate
    // (estimate-tree-shrub-knob-replay#termiteKnobSignalForReplay, injected
    // by both authoritative replay paths). Absent on fresh quotes, which
    // resolve the live constant / catalog-linked station cost.
    knobs = null, operatorTerms, // operatorTerms: termiteTermsForPricing in termite-operator-terms.js
    // 'annual_protection' = the Waves Subterranean Termite Protection plan
    // (ruling A-1 = P1): station setup fee + prepaid annual fee, one
    // inspection a year. Passed by estimate-engine ONLY behind
    // GATE_TERMITE_ANNUAL_PLAN; anything else prices the quarterly program.
    plan = null,
    monitoringTier = 'basic',
    // 'own' (customer buys the stations, one-time install charge) or 'rent'
    // (Waves retains ownership, $0 install, recovery rides the quarterly).
    // Anything unrecognized falls back to 'own' — the long-standing behavior.
    ownership: requestedOwnership = 'own',
    modifiers = {},
  } = sanitizePricerOptions('termiteBait', options, property, deriveModifiers);
  const ownership = String(requestedOwnership).toLowerCase() === 'rent' ? 'rent' : 'own';

  property = property || {};
  const {
    systemResolution, monitoringResolution, selectedSystem, selectedMonitoringTier,
    footprintResolution, perimeterResolution, complexity, computedPerimeter, footprintRequired,
    measurementState, constructionMult, foundationAdj, measurementWarnings, manualReviewReasons,
  } = resolveTermiteBaitContext(property, options, { system, monitoringTier, modifiers, knobs });
  if (perimeterResolution.value === null) {
    return {
      service: 'termite_bait',
      system: selectedSystem,
      selectedSystem,
      requestedSystem: systemResolution.requestedSystem,
      monitoringTier: selectedMonitoringTier,
      selectedMonitoringTier,
      requestedMonitoringTier: monitoringResolution.requestedMonitoringTier,
      ownership,
      complexity,
      footprintSqFt: footprintResolution.value,
      footprintSource: footprintResolution.source,
      perimeter: null,
      computedPerimeter,
      perimeterSource: perimeterResolution.source,
      perimeterWasManualOverride: perimeterResolution.wasManualOverride,
      stations: null,
      measurements: {
        footprintSqFt: measurementObject(footprintResolution.value, footprintResolution.source),
        perimeterLF: measurementObject(null, perimeterResolution.source),
      },
      measurementWarnings,
      requiresMeasurement: true,
      quoteRequired: true,
      requiresManualReview: true,
      manualReviewReasons: uniqueList([
        ...manualReviewReasons,
        ...(footprintRequired ? ['termite_quote_requires_field_verification'] : []),
      ]),
      inputSourceSummary: {
        footprintSqFt: footprintResolution.source,
        perimeterLF: perimeterResolution.source,
      },
      installation: {
        materialCost: 0,
        laborCost: 0,
        totalCost: 0,
        price: null,
        margin: 0,
      },
      monitoring: {
        monthly: 0,
        annual: 0,
        // No perimeter → no station count; quote the smallest program's
        // rate as the "from" figure (min-station bracket).
        quotedMonthly: termiteMonitoringMonthlyForStations(TERMITE.minStations),
        quotedAnnual: termiteMonitoringMonthlyForStations(TERMITE.minStations) * 12,
      },
      annual: 0,
      monthly: 0,
    };
  }

  const perimeter = perimeterResolution.value;
  const sys = TERMITE.systems[selectedSystem]
    || TERMITE.systems[TERMITE.defaultSystem]
    || TERMITE.systems.advance;
  // Every install-price knob this quote prices under, resolved ONCE: a
  // replayed snapshot wins (only when it was stamped for THIS system — a
  // stored Trelona quote must never lend its basis to an Advance replay),
  // otherwise the live values (station cost possibly from the catalog). The
  // full set is stamped back as pricingKnobs so a later change to ANY of
  // them — station cost, per-station buildup, multiplier, station floor, spacing —
  // cannot re-price an already-sent install on replay (codex #4313 r5 P1).
  const basis = resolveTermiteInstallBasis(sys, selectedSystem, knobs);
  const stations = countTermiteStations(perimeter, basis);
  const isAnnualPlan = plan === 'annual_protection';
  const isAnnualMonitoring = plan === 'annual_monitoring';
  const annualPlan = TERMITE_ANNUAL_PLAN_MODES.has(plan) ? resolveTermiteAnnualPlanBasis(knobs) : null;

  const conMult = constructionMult.value;
  const foundAdj = foundationAdj.value;
  const { stationCost, stationCostSource } = basis;
  const installMaterialCost = stations * (stationCost + basis.laborMaterial + basis.misc);
  // 5 min per station — calibrated Apr 2026 against All U Need invoice
  // (21 Sentricon stations installed in 78 min by one tech = 3.7 min/sta).
  // Prior value was 0.25 hr (15 min/sta), ~4x the observed pace, which made
  // reported install margin look artificially negative under the 1.45x mult.
  const installLabor = stations * 0.083 * GLOBAL.LABOR_RATE;
  const installCost = installMaterialCost + installLabor;
  const installPrice = Math.round(installMaterialCost * basis.installMultiplier * conMult + foundAdj);
  const installMargin = installPrice > 0 ? (installPrice - installCost) / installPrice : 0;
  // Rental: the customer is charged nothing to install. The full install
  // price stays on the line as installation.retailValue so the options sheet
  // can show what the stations are worth, and so the rental uplift has an
  // amount to amortize — but installation.price is what the one-time mapper
  // reads (it only emits a line when price > 0), so zeroing it here is what
  // actually drops the charge.
  // The billed program: today's quarterly station checks (install, or $0 on
  // a rental) or the annual protection plan (station SETUP fee + prepaid
  // annual fee, one inspection a year; rental / bond have no meaning there).
  const program = resolveTermiteProgram({ isAnnualPlan, isAnnualMonitoring, annualPlan, stations, installPrice, installCost, ownership, operatorTerms });
  const { billedInstallPrice, billedInstallMargin, visitsPerYear, monitoringMonthly, monitoringAnnual } = program;
  const costs = termiteProgramCostModel({
    stations,
    installMaterialCost,
    installLabor,
    visitsPerYear,
    stationCost,
    system: selectedSystem,
  });

  return {
    service: 'termite_bait',
    system: selectedSystem,
    selectedSystem,
    requestedSystem: systemResolution.requestedSystem,
    monitoringTier: selectedMonitoringTier,
    selectedMonitoringTier,
    requestedMonitoringTier: monitoringResolution.requestedMonitoringTier,
    ownership: program.ownership,
    // Who owns the in-ground hardware. Carried onto the persisted estimate so
    // conversion can stamp termite_stations.owned_by at install time. The
    // annual plan keeps the stations Waves-owned (retrieved when coverage ends).
    stationsOwnedBy: program.stationsOwnedBy,
    // The program shape this line was priced under: 'quarterly' (today's
    // station-check program) or 'annual_protection' (ruling A-1 = P1).
    plan: program.plan,
    ...program.planFields,
    complexity,
    footprintSqFt: footprintResolution.value,
    footprintSource: footprintResolution.source,
    perimeter,
    computedPerimeter,
    perimeterSource: perimeterResolution.source,
    perimeterWasManualOverride: perimeterResolution.wasManualOverride,
    stations,
    // Install visit duration ONLY (30 + stations * 3); quarterly monitoring checks remain untouched at catalog default.
    installEstimatedOnSiteMinutes: require('./service-duration')._internals.termiteBaitInstallMinutes({ stations }),
    measurements: {
      footprintSqFt: measurementObject(footprintResolution.value, footprintResolution.source),
      perimeterLF: measurementObject(perimeter, perimeterResolution.source),
    },
    measurementWarnings,
    requiresMeasurement: false,
    // stories_estimated stays OUT of requiresManualReview on a priced line:
    // estimate-converter drops recurring lines flagged requiresManualReview,
    // so promoting the note here would silently omit a priced termite program
    // from conversion/scheduling (codex P1). The reason rides in
    // manualReviewReasons (hoisted to estimate-level metadata) only.
    requiresManualReview: measurementState.requiresManualReview || measurementWarnings.length > 0,
    manualReviewReasons,
    inputSourceSummary: {
      footprintSqFt: footprintResolution.source,
      perimeterLF: perimeterResolution.source,
    },
    installation: {
      materialCost: Math.round(installMaterialCost),
      laborCost: Math.round(installLabor),
      totalCost: Math.round(installCost),
      // On the annual plan this is the STATION SETUP fee (kind 'setup'),
      // otherwise the outright install charge (or 0 on a rental).
      kind: program.installKind,
      price: billedInstallPrice,
      // Undiscounted install price regardless of ownership — on a rental
      // this is the "$0 today, $NNN of hardware" figure, and it is the base
      // priceTermiteStationRental amortizes.
      retailValue: installPrice,
      // Margin on the BILLED figure (setup fee on the plan); retailMargin is
      // the outright-install formula's margin for reference.
      margin: Math.round(billedInstallMargin * 1000) / 1000,
      retailMargin: Math.round(installMargin * 1000) / 1000,
    },
    monitoring: {
      monthly: monitoringMonthly,
      annual: monitoringAnnual,
      model: program.monitoringModel,
    },
    // Where the hardware cost behind installation.price came from (plan
    // 2026-09-03 §A1): 'catalog' = the inventory catalog's approved vendor
    // price on the last pricing sync, 'config' = pricing_config /
    // constants fallback, 'replay' = the stamped cost of an already-sent
    // quote. Never silent — a stale catalog prices as 'config'.
    materialCostSource: {
      station: stationCostSource,
      // The cartridge model is Trelona's (two pre-baited cartridges per
      // ATBS station); a legacy Advance replay carries no consumable model.
      cartridge: costs.cartridgeModel === 'trelona'
        ? (TERMITE.cartridges?.cartridgeCostSource === 'catalog' ? 'catalog' : 'config')
        : 'none',
    },
    // Quote-time cost-basis snapshot (plan §A1 replay rule — the T&S
    // pricingKnobs shape). Persisted with the estimate so a later constant,
    // pricing_config or catalog change cannot re-price an already-sent
    // install on replay; the knob-replay module reads it back and both
    // authoritative replay paths inject it as options.knobs.
    pricingKnobs: {
      system: selectedSystem,
      // EXACT values, never rounded: the replay guarantee is "reprices to
      // the cent" (codex #4313 r1 P2).
      stationCost,
      stationCostSource,
      laborMaterial: basis.laborMaterial,
      misc: basis.misc,
      installMultiplier: basis.installMultiplier,
      baitLength: perimeterResolution.kept, // the county wall length it counted on; absent on every other source
      minStations: basis.minStations, spacingFt: basis.spacingFt, lineAllowanceFt: basis.lineAllowanceFt,
      // The plan's own constants replay from day one (plan §A2 replay row).
      ...program.planKnobs,
    },
    // Report-only program cost model (LAB-006): install cost plus the
    // steady-state annual cost of servicing the stations — service labor per
    // visit, label-driven cartridge replacement, and the activity follow-up
    // reserve. Feeds margin reporting; nothing here changes a price.
    costs,
    annual: monitoringAnnual,
    monthly: monitoringMonthly,
    // Quarterly station checks, billed per application (owner 2026-07-20).
    // perApp = monthly x 12 / visits, exact by construction (annual is
    // monthly x 12): $35/mo -> $105/application, 4 applications/yr. The
    // v1 mapper forwards these onto the persisted recurring services row,
    // which is what flips the estimate view, accept billing cadence,
    // per_application_fee, and series seeding to per-application. On the
    // annual plan: 1 visit, perApp = the annual fee.
    visitsPerYear,
    perApp: program.perApp,
  };
}

// ============================================================
// RODENT BAIT STATIONS
// ============================================================
// Footprint-bracket resolver (owner directive 2026-08-29). Inclusive
// maxSqFt; above the last bracket the ladder EXTENDS (+1 station / +$10
// per extension step of 1,000 sq ft) — size alone never forces a manual
// quote. Shared by residential AND commercial (same pricing, owner
// directive 2026-08-29) — commercial passes the building footprint.
function rodentBaitBracketFor(footprintSqFt) {
  const brackets = RODENT.baitBrackets;
  const ext = RODENT.baitBracketExtension || { perSqFt: 1000, stationsPerStep: 1, perVisitPerStep: 10 };
  const fp = Number(footprintSqFt);
  // Default matches the client fallback engine: an unknown footprint prices
  // the 2,500 sf bracket rather than the smallest home.
  const fpEff = Number.isFinite(fp) && fp > 0 ? fp : 2500;
  for (const b of brackets) {
    if (fpEff <= b.maxSqFt) {
      return { stations: b.stations, perVisit: b.perVisit, footprintUsed: fpEff, extended: false };
    }
  }
  const top = brackets[brackets.length - 1];
  const steps = Math.ceil((fpEff - top.maxSqFt) / ext.perSqFt);
  return {
    stations: top.stations + steps * ext.stationsPerStep,
    perVisit: Math.round((top.perVisit + steps * ext.perVisitPerStep) * 100) / 100,
    footprintUsed: fpEff,
    extended: true,
  };
}

function priceRodentBait(property, options = {}) {
  // Legacy replay compat: postExclusion / modifiers.rodentRoofAdj are
  // accepted and IGNORED — the post-exclusion modifier and roof adjustment
  // were retired with the 2026-08-29 bracket realignment (one price for
  // everyone; a stored options payload must never crash or reprice lower).
  void options;
  const { stations, perVisit, footprintUsed, extended } = rodentBaitBracketFor(property.footprint);

  const visitsPerYear = RODENT.baitVisitsPerYear || 4;
  const annual = Math.round(perVisit * visitsPerYear * 100) / 100;
  const monthly = Math.round(annual / 12 * 100) / 100;

  // Cost estimate scales with the station allowance: the owner's minutes for a
  // check on its own stop + $1.50 bait material per station per visit,
  // $7.50/station/yr hardware amortization. Report-only — nothing moves the price.
  const onSiteMin = require('../scheduling/service-time-standards').rodentBaitMinutes({ baitStations: stations });
  const materialPerVisit = Math.round(stations * 1.5 * 100) / 100;
  const stationAmortAnnual = Math.round(stations * 7.5 * 100) / 100;
  const laborPerVisitCost = laborCost(onSiteMin);
  const annualCost =
    (materialPerVisit + laborPerVisitCost) * visitsPerYear
    + stationAmortAnnual
    + GLOBAL.ADMIN_ANNUAL;
  const margin = annual > 0 ? (annual - annualCost) / annual : 0;

  return {
    service: 'rodent_bait',
    name: 'Rodent Bait Stations',
    stations,
    monthly,
    annual,
    perApp: perVisit,
    perVisit,
    visitsPerYear,
    // Billing-unit marker (2026-08-29): distinguishes new per-application
    // rows from legacy monthly-billed rodent plans in every downstream
    // billing-unit gate (public-quote perApplicationForLine, admin-customers
    // schedule lines).
    perApplicationBilled: true,
    footprintUsed,
    bracketExtended: extended,
    detail: `Up to ${stations} stations · $${perVisit} per application (quarterly)`,
    costs: {
      materialPerVisit,
      laborPerVisit: Math.round(laborPerVisitCost * 100) / 100,
      stationAmortAnnual,
      annualCost: Math.round(annualCost),
    },
    margin: Math.round(margin * 1000) / 1000,
    marginFloorOk: margin >= GLOBAL.MARGIN_FLOOR,
    tierQualifier: RODENT.tierQualifier,
    excludeFromPctDiscount: RODENT.excludeFromPctDiscount,
  };
}

// ============================================================
// RODENT TRAPPING (One-Time)
// ============================================================
// Standard is the ONLY trapping plan (owner directive 2026-08-26): flat
// $350 covering the setup visit plus ONE trap check for the same active
// trapping job (owner ruling 2026-09-26). Visit 3+ is not priced on the
// estimate — the office books the separate "Rodent Trap Check -
// Additional" catalog row ($95) when the job needs it, so the extra checks
// never enter a bundle discount. The Unlimited tier, the mid-program
// upgrade, and estimate-time callback extras stay retired; legacy plan/
// upgrade/callback-count inputs from saved estimates are accepted and
// ignored so a re-price never crashes. Trap-only monitoring is priced
// separately and is not a warranty.
//
// Inputs:
//   property: { footprint, lotSqFt, features }
//   options:
//     emergency: boolean — same-day / urgent surcharge
function _bracketLookup(value, brackets, key) {
  for (const b of brackets) {
    if (value <= b[key]) return b;
  }
  return brackets[brackets.length - 1];
}

function priceRodentTrapping(property, options = {}) {
  const cfg = RODENT.trapping;
  const { emergency = false } = options;
  const catalogAdditionalCheckPrice = Number(options.additionalCheckPrice);
  const additionalCheckPrice = Number.isFinite(catalogAdditionalCheckPrice) && catalogAdditionalCheckPrice > 0
    ? Math.round(catalogAdditionalCheckPrice * 100) / 100
    : cfg.additionalCheckPrice;
  const callbacksUsed = Math.max(0, Math.floor(Number(options.callbacksUsed) || 0));
  const requestedExtraCallbacks = Math.max(0, Math.floor(Number(options.extraCallbackCount) || 0));
  const trappingBasePrice = cfg.standardPrice;

  let emergencySurcharge = 0;
  if (emergency) {
    const pctSurcharge = trappingBasePrice * (cfg.emergencyMultiplier - 1);
    emergencySurcharge = Math.max(pctSurcharge, cfg.emergencyMinimumSurcharge);
  }

  const price = Math.round(trappingBasePrice + emergencySurcharge);
  const name = 'Rodent Trapping - Standard';
  const warnings = [
    `Includes the setup visit and ${cfg.includedFollowUps} trap check for the same active trapping job; book any further check as "Rodent Trap Check - Additional" ($${additionalCheckPrice}).`,
  ];
  if (requestedExtraCallbacks > 0) {
    warnings.push('Extra trap checks are not priced on the estimate — book them as "Rodent Trap Check - Additional" when needed.');
  }
  const detail = cfg.invoiceDescriptions.standard(additionalCheckPrice);

  return {
    service: 'rodent_trapping',
    name,
    price,
    finalPrice: price,
    lineItems: [
      {
        service: 'rodent_trapping',
        name,
        price: trappingBasePrice,
        discountEligible: false,
        detail,
      },
      ...(emergencySurcharge > 0 ? [{
        service: 'rodent_trapping_emergency_surcharge',
        name: 'Emergency surcharge',
        price: Math.round(emergencySurcharge),
        discountEligible: false,
        detail: '20% or $75 minimum, whichever is greater.',
      }] : []),
    ],
    base: trappingBasePrice,
    trappingBasePrice,
    rodentTrappingPlan: 'standard',
    includedCallbacks: cfg.includedFollowUps,
    callbacksUsed,
    extraCallbackCount: 0,
    extraCallbackPrice: 0,
    extraCallbackAllowed: false,
    additionalCheckPrice,
    unlimitedCallbacks: false,
    emergency,
    emergencySurcharge: Math.round(emergencySurcharge),
    emergencySurchargeApplied: emergencySurcharge > 0,
    emergencySurchargeAmount: Math.round(emergencySurcharge),
    includedFollowUps: cfg.includedFollowUps,
    activeWindowDays: null,
    customRecommended: false,
    requiresCustomQuote: false,
    quoteRequired: false,
    customQuoteReason: null,
    reason: null,
    detail,
    invoiceDescription: detail,
    floorsApplied: [],
    discounts: [],
    warnings,
    warrantyEligible: false,
    pricingSource: 'rodent_trapping_standard_only_2026',
    pricingBasis: {
      standardPrice: cfg.standardPrice,
      includedFollowUps: cfg.includedFollowUps,
      additionalCheckPrice,
      emergencyMultiplier: cfg.emergencyMultiplier,
      emergencyMinimumSurcharge: cfg.emergencyMinimumSurcharge,
    },
  };
}

// ============================================================
// RODENT TRAPPING — ADDITIONAL FOLLOW-UP VISITS
// ============================================================
// Legacy explicit trap-check rows on saved estimates. No current surface
// sends this input; estimates that carry it were sold while checks were
// included (owner 2026-08-26), and the 2026-09-26 ruling grandfathers
// those jobs — so the rows stay $0. New extra checks are never priced on
// an estimate: the office books "Rodent Trap Check - Additional".
function priceRodentTrappingFollowups(count = 1) {
  const n = Math.max(0, Math.floor(count));
  if (n === 0) return null;

  return {
    service: 'rodent_trapping_followup',
    count: n,
    perVisit: 0,
    price: 0,
    included: true,
    requiresCustomQuote: false,
    quoteRequired: false,
    customQuoteReason: null,
    reason: null,
    detail: `${n} trap check${n === 1 ? '' : 's'} included for the same active trapping job`,
  };
}

function priceTrapOnlyRetainer(options = {}) {
  const cfg = RODENT.trapOnlyRetainer;
  const planKey = cfg.plans[options.plan] ? options.plan : 'standard';
  const plan = cfg.plans[planKey];
  const billing = options.billing === 'monthly' ? 'monthly' : 'annual';
  const responseCallbacksUsed = Math.max(0, Math.floor(Number(options.responseCallbacksUsed) || 0));
  const requestedExtraCallbacks = Math.max(0, Math.floor(Number(options.extraCallbackCount) || 0));
  const extraCallbackCount = responseCallbacksUsed >= plan.responseCallbacksIncluded ? requestedExtraCallbacks : 0;
  const extraCallbackPrice = extraCallbackCount * cfg.extraCallbackRate;
  const annualPrepaid = billing === 'annual';
  const attachedToCompletedTrappingJob = !!options.attachedToCompletedTrappingJob || !!options.activeTrappingClosedAt;
  const waiveSetupFee = annualPrepaid || attachedToCompletedTrappingJob || allowedPricerFlag(options, 'waiveSetupFee');
  const setupFee = waiveSetupFee ? 0 : cfg.setupFee;
  const retainerPrice = annualPrepaid ? plan.annualPrice : plan.monthlyPrice;
  const finalPrice = retainerPrice + setupFee + extraCallbackPrice;
  const warnings = [cfg.warning, 'Confirm the retainer payment schedule and monitoring appointments before sending.'];
  if (requestedExtraCallbacks > 0 && extraCallbackCount === 0) {
    warnings.push('Extra response callbacks can only be billed after included retainer response callbacks are used.');
  }

  return {
    service: 'trap_only_retainer',
    name: plan.label,
    trapOnlyRetainerPlan: planKey,
    trapOnlyRetainerBilling: billing,
    requiresManualReview: true,
    manualReviewReasons: ['retainer_payment_and_monitoring_schedule_confirmation'],
    // Customer-facing terms read the billing mode off the row (codex #3823 r8 P1).
    retainerBilling: billing,
    trapOnlyRetainerAnnualPrice: plan.annualPrice,
    trapOnlyRetainerMonthlyPrice: plan.monthlyPrice,
    trapOnlyScheduledVisitsIncluded: plan.scheduledVisitsIncluded,
    trapOnlyResponseCallbacksIncluded: plan.responseCallbacksIncluded,
    trapOnlyResponseCallbacksUsed: responseCallbacksUsed,
    trapOnlySetupFee: setupFee,
    trapOnlyActivationDate: options.activationDate || null,
    trapOnlyRenewalDate: options.renewalDate || null,
    price: finalPrice,
    subtotal: finalPrice,
    finalPrice,
    discounts: [],
    floorsApplied: [],
    warnings,
    warrantyEligible: false,
    rodentExclusionDeclined: true,
    discountEligible: false,
    // WaveGuard exclusion rides discountEligible:false (read by the
    // estimate-public line predicates) — there is no separate
    // excludedFromWaveGuardDiscounts flag; nothing ever read one.
    excludedFromCoupons: true,
    excludedFromBundleDiscounts: true,
    lineItems: [
      {
        service: 'trap_only_retainer',
        name: `${plan.label} - ${billing === 'annual' ? 'Annual prepaid' : 'Monthly, 12-month agreement'}`,
        price: retainerPrice,
        discountEligible: false,
        retainerBilling: billing,
        detail: billing === 'annual'
          ? `$${plan.annualPrice}/year. Includes ${plan.scheduledVisitsIncluded} scheduled checks and ${plan.responseCallbacksIncluded} response callbacks per year.`
          : `$${plan.monthlyPrice}/month with 12-month agreement. Includes ${plan.scheduledVisitsIncluded} scheduled checks and ${plan.responseCallbacksIncluded} response callbacks per year.`,
      },
      ...(setupFee > 0 ? [{
        service: 'trap_only_setup',
        name: 'Trap-only setup / inspection',
        price: setupFee,
        discountEligible: false,
      }] : []),
      ...(extraCallbackCount > 0 ? [{
        service: 'trap_only_extra_callback',
        name: 'Trap-only extra response callback',
        count: extraCallbackCount,
        perVisit: cfg.extraCallbackRate,
        price: extraCallbackPrice,
        discountEligible: false,
      }] : []),
    ],
    detail: 'Trap-only monitoring is not a rodent guarantee because exclusion was declined.',
    pricingSource: 'trap_only_monitoring_retainer_2026',
    pricingBasis: {
      setupFee: cfg.setupFee,
      extraCallbackRate: cfg.extraCallbackRate,
      plan,
    },
  };
}

function priceRodentWireMesh(options = {}) {
  const cfg = RODENT.wireMesh;
  const substrateKey = cfg.substrates[options.meshSubstrate] ? options.meshSubstrate : 'wood_soft';
  const substrate = cfg.substrates[substrateKey];
  const meshLinearFeet = Math.max(0, Number(options.meshLinearFeet) || 0);
  const measuredOrEstimated = options.measuredOrEstimated === 'measured' ? 'measured' : 'estimated';
  const meshBase = meshLinearFeet * substrate.ratePerLinearFoot;
  const basePrice = Math.max(meshBase, substrate.minimum);
  const { storyMult, roofMult, constructionMult } = resolveWireMeshMultipliers(options);
  const adjusted = Math.max(substrate.minimum, Math.round(basePrice * storyMult * roofMult * constructionMult));
  const warnings = [];
  const requiresFieldVerification = measuredOrEstimated === 'estimated' && (
    meshLinearFeet > 40 ||
    substrateKey === 'roofline_soffit_eave' ||
    substrateKey === 'tile_steep_fragile_roofline'
  );
  if (requiresFieldVerification) warnings.push('Field verification required before final quote.');
  if (substrate.customQuoteRecommended) warnings.push('Tile, steep, or fragile roofline mesh may require custom quote review.');

  return {
    service: 'rodent_wire_mesh',
    name: 'Rodent Wire Mesh Exclusion Service',
    meshLinearFeet,
    meshSubstrate: substrateKey,
    meshRatePerLinearFoot: substrate.ratePerLinearFoot,
    meshMinimum: substrate.minimum,
    meshMeasuredOrEstimated: measuredOrEstimated,
    measuredOrEstimated,
    meshPrice: adjusted,
    price: adjusted,
    subtotal: adjusted,
    finalPrice: adjusted,
    lineItems: [{
      service: 'rodent_wire_mesh',
      name: 'Wire mesh exclusion',
      price: adjusted,
      detail: `${meshLinearFeet} LF at $${substrate.ratePerLinearFoot}/LF (${substrate.label})`,
    }],
    discounts: [],
    floorsApplied: adjusted === substrate.minimum ? [{ service: 'rodent_wire_mesh', floor: substrate.minimum }] : [],
    warnings,
    requiresFieldVerification,
    customQuoteRecommended: !!substrate.customQuoteRecommended,
    warrantyEligible: true,
    pricingSource: 'rodent_wire_mesh_lf_2026',
    pricingBasis: { meshBase, substrate, storyMult, roofMult, constructionMult },
  };
}

function estimateRodentWireMeshLinearFeet(homeSqFt = 0) {
  const roundUpToNearest5 = (value) => Math.ceil(value / 5) * 5;
  const typicalMeshLF = roundUpToNearest5((Number(homeSqFt) || 0) / 100);
  return {
    typicalMeshLF,
    lightMeshLF: Math.max(10, roundUpToNearest5(typicalMeshLF * 0.65)),
    heavyMeshLF: roundUpToNearest5(typicalMeshLF * 1.40),
  };
}

function priceRodentBirdBoxes(options = {}) {
  const cfg = RODENT.birdBoxes;
  const type = cfg[options.birdBoxType] ? options.birdBoxType : 'standard_bird_box';
  const qty = Math.max(0, Math.floor(Number(options.birdBoxQuantity) || 0));
  if (qty === 0) return null;
  let price = 0;
  if (type === 'standard_bird_box') {
    price = cfg.standard_bird_box + Math.max(0, qty - 1) * cfg.additional_standard_same_visit;
  } else {
    price = cfg[type] * qty;
  }
  return {
    service: 'rodent_bird_box',
    name: 'Roof-Entry Cover / Bird Box Service',
    birdBoxType: type,
    birdBoxQuantity: qty,
    birdBoxPrice: price,
    price,
    subtotal: price,
    finalPrice: price,
    lineItems: [{
      service: 'rodent_bird_box',
      name: 'Roof-Entry Cover / Bird Box Service',
      count: qty,
      price,
      detail: type === 'standard_bird_box' && qty > 1
        ? `$${cfg.standard_bird_box} first standard box + $${cfg.additional_standard_same_visit} each additional same visit`
        : `${qty} ${type.replace(/_/g, ' ')} at $${cfg[type]} each`,
    }],
    discounts: [],
    floorsApplied: price / qty <= 195 ? [{ service: 'rodent_bird_box', floor: 195 }] : [],
    warnings: type === 'oversized_complex_custom' ? ['Complex roof-entry cover may require custom quote review.'] : [],
    warrantyEligible: true,
    pricingSource: 'rodent_bird_box_unit_2026',
    pricingBasis: { rates: cfg },
  };
}

// ============================================================
// RODENT SANITATION (bleach + wipe; CDC-aligned cleanup)
// ============================================================
// Three tiers — light / standard / heavy — with affected-sqft scaling
// and per-cu-ft contaminated-debris pricing.
//
// Inputs:
//   tier:                  'light' | 'standard' | 'heavy' (alias 'medium' → 'standard')
//   affectedSqFt:          actual cleanup area on site
//   insulationRemovalCuFt: contaminated debris volume to dispose
//   accessType:            'normal' | 'crawlspace' | 'tight' (heavy tier only)
//
// Pricing formula:
//   tier base
//   + max(0, affectedSqFt - includedSqFt)   * additionalPerSqFt
//   + max(0, debrisCuFt    - includedDebris) * additionalDebrisPerCuFt
//   * accessMultiplier (heavy tier)
//
// Heavy tier requires custom-quote review when debris > 25 cu ft (this is
// the cutoff at which most real attic insulation removal jobs need a sub
// or HEPA truck — we flag rather than silently underprice).
function priceSanitation(options = {}) {
  const {
    tier: rawTier = 'standard',
    affectedSqFt = 0,
    insulationRemovalCuFt = 0,
    accessType = 'normal',
  } = options;

  const aliasedTier = RODENT.sanitation.legacyAliases?.[rawTier] || rawTier;
  const cfg = RODENT.sanitation[aliasedTier];
  if (!cfg || aliasedTier === 'legacyAliases') {
    throw new Error(`Unknown sanitation tier: ${rawTier}`);
  }

  const sqFtOverage = Math.max(0, affectedSqFt - cfg.includedSqFt);
  const debrisOverage = Math.max(0, insulationRemovalCuFt - (cfg.includedDebrisCuFt || 0));
  const sqFtCharge = sqFtOverage * cfg.additionalPerSqFt;
  const debrisCharge = debrisOverage * (cfg.additionalDebrisPerCuFt || 0);

  let raw = cfg.base + sqFtCharge + debrisCharge;

  // Heavy-tier access multipliers
  let accessMult = 1.0;
  if (aliasedTier === 'heavy') {
    if (accessType === 'crawlspace') accessMult = cfg.crawlspaceMultiplier || 1.0;
    else if (accessType === 'tight') accessMult = cfg.tightAccessMultiplier || 1.0;
  }
  raw *= accessMult;

  const price = Math.max(cfg.floor, Math.round(raw / 5) * 5);

  // Flag for custom quote when debris exceeds heavy-tier ceiling
  const customQuoteRecommended = aliasedTier === 'heavy' && insulationRemovalCuFt > 25 + 25;

  // Read-only calibrated duration (never mutates price or margin).
  const durationFields = require('./service-duration').durationMetadataFields(
    require('./service-duration')._internals.sanitationOnSiteMinutes({ tier: aliasedTier, sqFtOverage, debrisOverage, accessType, accessMult }),
  );

  return {
    service: 'rodent_sanitation',
    tier: aliasedTier,
    name: `Rodent Sanitation (${cfg.label})`,
    price,
    base: cfg.base,
    sqFtOverage,
    debrisOverage,
    sqFtCharge: Math.round(sqFtCharge * 100) / 100,
    debrisCharge: Math.round(debrisCharge),
    accessType,
    accessMult,
    ...durationFields,
    customQuoteRecommended,
    requiresManualReview: customQuoteRecommended,
    manualReviewReasons: customQuoteRecommended ? ['sanitation_debris_custom_quote_recommended'] : [],
    warnings: customQuoteRecommended ? ['Sanitation debris exceeds 50 cu ft; a custom quote is recommended.'] : [],
    detail: `${cfg.label} — ${cfg.durationMin} min | ${affectedSqFt} sf affected`
      + (debrisOverage > 0 ? ` | +${debrisOverage} cu ft debris` : '')
      + (accessMult > 1 ? ` | ${accessType} access ×${accessMult}` : ''),
  };
}

// ============================================================
// DEAD RODENT REMOVAL & ODOR TREATMENT (one-time; GATE_DEAD_ANIMAL_REMOVAL)
// ============================================================
// Owner approved 2026-10-26. Fixed tier prices from RODENT.deadAnimalRemoval
// (the owner's add-on cost formula is documented there and in the pricing
// engine README; it is NOT evaluated here).
//
// Input: { tier: 'reachable' | 'attic' | 'in_wall', sanitation: 'light' (optional) }
//   sanitation 'light'  sells Dead Rodent Removal & Sanitation instead (owner 2026-12-24): the tier's price plus the
//              light sanitation price, no bundle discount. Light scope only (its included square feet); a larger area
//              is this removal plus a separate sanitation line.
//   reachable  easy reach (garage, crawl-space opening, under a cabinet, attic floor near the hatch)
//   attic      attic search (found by smell, insulation moved as needed)
//   in_wall    inside a wall or ceiling (needs an opening): a CUSTOM QUOTE, never priced here
//   no tier    not chosen: a CUSTOM QUOTE (there is no default tier)
// One price per access tier (owner 2026-10-29: "think we just have the 3 options,
// and can discount if they have other work"): other rodent work on the same
// estimate does not lower it. Staff give a discount on the estimate itself
// (input.manualDiscount, percent or dollars), which reaches this line.
//
// Gate (NEW QUOTES ONLY): enforced here, the deepest chokepoint, like
// assertAreaAddOnsEnabled. Off = a 400 failClosed error, never a silent drop.
// An estimate saved with the line before the gate went off stays a normal
// estimate: nothing in send, accept, booking or completion calls this pricer.
function assertDeadAnimalRemovalEnabled() {
  if (require('../../config/feature-gates').deadAnimalRemovalLive?.() === true) return;
  const err = new Error('Dead Rodent Removal is not enabled on this environment (GATE_DEAD_ANIMAL_REMOVAL) - remove the service or flip the gate.');
  err.name = 'PricingError';
  err.status = 400;
  err.statusCode = 400;
  err.code = 'DEAD_ANIMAL_REMOVAL_GATED';
  err.isOperational = true;
  err.failClosed = true;
  throw err;
}

// The tier a request names, or null when none was chosen. An unknown non-empty
// tier is a typo, not "unchosen": it throws instead of becoming a custom quote.
function normalizeDeadAnimalTier(rawTier) {
  if (rawTier === undefined || rawTier === null || rawTier === '') return null;
  if (typeof rawTier !== 'string' || !RODENT.deadAnimalRemoval.tiers.includes(rawTier)) {
    throw buildPricingError(`deadAnimalRemoval.tier must be one of: ${RODENT.deadAnimalRemoval.tiers.join(', ')}`, { field: 'deadAnimalRemoval.tier', value: rawTier });
  }
  return rawTier;
}

// The cleanup sold with the removal (owner 2026-12-24: "light scope only, up to 300 sq ft"). The estimator, the customer
// copy and the job card say this number, so the price is the light tier's for this area, whatever its included area is set to.
const DEAD_RODENT_SANITATION_SQFT = 300;

function wantsLightSanitation(raw, separateSanitation) {
  if (raw === undefined || raw === null) return false;
  // One cleanup, one charge.
  if (separateSanitation) {
    throw buildPricingError('Dead Rodent Removal & Sanitation already includes light sanitation. For a larger area, take it off the removal and price Rodent Sanitation on its own.', { field: 'deadAnimalRemoval.sanitation' });
  }
  if (raw === 'light') return true;
  throw buildPricingError("deadAnimalRemoval.sanitation must be 'light' or left out", { field: 'deadAnimalRemoval.sanitation' });
}

// The estimate input, checked before the commercial hand-off too: a manual quote never hides a bad or double cleanup.
function readDeadAnimalInput({ deadAnimalRemoval: input, sanitation: separateSanitation }) {
  assertDeadAnimalRemovalEnabled();
  if (input !== true && Object.prototype.toString.call(input) !== '[object Object]') {
    throw buildPricingError('deadAnimalRemoval must be an object like { tier }', { field: 'deadAnimalRemoval' });
  }
  const { tier, sanitation, sameDayDate } = input;
  wantsLightSanitation(sanitation, separateSanitation);
  // The day the customer contacted us, as a real date: the booking is checked against it.
  if (sameDayDate !== undefined && sameDayDate !== null && !validDateOnly(sameDayDate)) {
    throw buildPricingError('deadAnimalRemoval.sameDayDate must be a YYYY-MM-DD date or left out', { field: 'deadAnimalRemoval.sameDayDate' });
  }
  return { tier, sanitation, separateSanitation, sameDayDate };
}

function priceDeadAnimalRemoval(options = {}) {
  assertDeadAnimalRemovalEnabled();
  const cfg = RODENT.deadAnimalRemoval;
  const tier = normalizeDeadAnimalTier(options.tier);
  const withSanitation = wantsLightSanitation(options.sanitation, options.separateSanitation);
  const base = {
    ...(withSanitation
      ? { service: 'rodent_dead_animal_sanitation', name: 'Dead Rodent Removal & Sanitation' }
      : { service: 'rodent_dead_animal_removal', name: 'Dead Rodent Removal' }),
    tier,
    oneTime: true,
  };
  const customQuote = (reason) => ({
    ...base,
    price: null,
    quoteRequired: true,
    requiresCustomQuote: true,
    customQuoteReason: reason,
    requiresManualReview: true,
    manualReviewReasons: [reason],
    warnings: [],
    detail: tier === 'in_wall'
      ? 'Inside a wall or ceiling - needs an opening, custom quote'
      : 'Access not chosen - custom quote',
  });
  if (tier === null) return customQuote('dead_animal_access_not_chosen');
  if (tier === 'in_wall') return customQuote('dead_animal_in_wall_custom_quote');

  const tierCfg = cfg[tier];
  if (withSanitation) {
    const durationMin = tierCfg.durationMin + RODENT.sanitation.light.durationMin;
    // No stated cost: like the sanitation line, its material is not in the price table.
    return {
      ...base,
      price: tierCfg.alone + priceSanitation({ tier: 'light', affectedSqFt: DEAD_RODENT_SANITATION_SQFT }).price,
      pricingBasis: 'fixed_tier',
      durationMin,
      sanitationSqFt: DEAD_RODENT_SANITATION_SQFT,
      manualReviewReasons: [],
      warnings: [],
      // Customer-visible: no access tier, no minutes.
      detail: `Includes light sanitation up to ${DEAD_RODENT_SANITATION_SQFT} sq ft`,
    };
  }
  // `alone` is the tier's one price (the key predates the one-price rule; the stored
  // pricing_config row keeps it).
  const price = tierCfg.alone;
  // The cost this price stands for, stated for the pricing audit (it reads costs.total when
  // no inventory mapping exists). Never used to compute the price.
  const driveMin = reportingDriveMinutes();
  const adminCost = AREA_ADDONS.adminPerJob;
  const laborCost = (tierCfg.durationMin + driveMin) * GLOBAL.LABOR_RATE / 60;
  const totalCost = tierCfg.material + laborCost + adminCost;
  return {
    ...base,
    price,
    pricingBasis: 'fixed_tier',
    durationMin: tierCfg.durationMin,
    costs: {
      material: roundMoney(tierCfg.material),
      labor: roundMoney(laborCost),
      admin: adminCost,
      onSiteMin: tierCfg.durationMin,
      driveMin,
      total: roundMoney(totalCost),
    },
    margin: Math.round((price - totalCost) / price * 1000) / 1000,
    manualReviewReasons: [],
    warnings: [],
    detail: `${tierCfg.label} - ${tierCfg.durationMin} min on site`,
  };
}

// ============================================================
// BAIT-STATION SETUP FEE — non-WaveGuard members only (owner 2026-08-29)
// ============================================================
// $99 one-time, charged ONLY when the customer has no OTHER WaveGuard
// qualifying recurring service (on the estimate or already active). The
// caller decides membership and passes waived; a waived setup never emits
// a line. Flat fee: excluded from the recurring-customer one-time perk and
// every percentage discount.
function priceBaitSetup(options = {}) {
  const { waived = true, isCommercial = false } = options;
  return {
    service: 'rodent_bait_setup',
    name: 'Bait Station Setup',
    price: waived ? 0 : RODENT.baitSetupFee,
    waived,
    discountable: false,
    discountEligible: false,
    excludeFromPctDiscount: true,
    ...(isCommercial
      ? {
          propertyType: 'commercial',
          isCommercial: true,
          taxable: true,
          taxCategory: 'nonresidential_pest_control',
        }
      : {}),
    // Copy names the actual rule (codex #3591 r21 P2): the rodent line alone
    // makes a Bronze member, yet the setup still applies — only ANOTHER
    // qualifying recurring service (on the estimate or already active)
    // waives it.
    detail: waived
      ? 'Waived — another WaveGuard recurring service is on the plan'
      : `One-time $${RODENT.baitSetupFee} setup — waived with any other WaveGuard recurring service`,
  };
}

// ============================================================
// ONE-TIME PEST
// ============================================================
function priceOneTimePest(property, options = {}) {
  const {
    urgency = 'NONE',
    afterHours = false,
    isRecurringCustomer = false,
    recurringPestPerApp = null,
    roachType: requestedRoachTypeInput = 'none',
  } = options;
  // A quote saved before the new rule (legacyOneTimePestBuffer stamp) runs the existing multiplier path below unchanged.
  const legacy = options.legacyOneTimePestBuffer === true;
  const useLargeHomeBrackets = resolvePestGateOption(options.pestLargeHomeBrackets, 'pestLargeHomeBracketsLive');
  const memberPerkUnclamped = resolvePestGateOption(options.oneTimePestMemberPerkUnclamped, 'oneTimePestMemberPerkUnclampLive');

  const roachMeta = normalizeRoachType(requestedRoachTypeInput);
  const footprintResolution = resolvePestFootprint(property);
  const warnings = [...roachMeta.roachWarnings, ...footprintResolution.warnings];
  let base;
  let baseSource;
  let baselinePest = null;
  // `base` is always the QUARTERLY per-app rate. Callers passing
  // `recurringPestPerApp` MUST pass the quarterly per-app (== pest line
  // `basePrice`), never a discounted bimonthly/monthly per-app — otherwise the
  // one-time anchor is understated. `basePrice` is frequency-independent
  // (quarterly freqMult is 1.0, so quarterly perApp === basePrice), which is
  // why the estimate engine hands us `basePrice`.
  const recurringPerApp = Number(recurringPestPerApp);
  if (Number.isFinite(recurringPerApp) && recurringPerApp > 0) {
    const roachMod = PEST.roachModifier[roachMeta.roachType] || 0;
    // Legacy guard: roach modifiers are currently zero, but keep the backout
    // harmless if an old saved estimate or future config reintroduces a value.
    base = recurringPerApp / (1 + roachMod);
    baseSource = 'recurringPestPerApp';
  } else {
    if (hasValue(recurringPestPerApp)) warnings.push('invalid_recurring_pest_per_app_ignored');
    baselinePest = pricePestControl(property, {
      frequency: 'quarterly',
      roachType: 'none',
      legacyOneTimePestBuffer: legacy,
      // A quote saved before the above-table rule keeps the flat footprint step for its own baseline too.
      legacyPestAboveTable: options.legacyPestAboveTable === true,
      pestLargeHomeBrackets: useLargeHomeBrackets,
    });
    base = baselinePest.basePrice;
    baseSource = 'computed_quarterly_baseline';
  }

  // One-time = quarterly per-app × multiplier. The quarterly rate already
  // encodes the active pest metrics (footprint, shrubs, pool/cage,
  // complexity, type, and age). Tree density and driveway size remain
  // context-only. The multiplier >= 2 (+ the $199 floor) keeps a one-off
  // visit above a recurring customer's visit-1 cost ($99 setup + quarterly),
  // preserving the incentive to commit.
  // New quotes: max(newRuleMultiplier x quarterly, the first-visit minimum) from one-time-pest-price.js; the floor, urgency, perk
  // and visit-1 clamp below are the same for both.
  const newRule = legacy ? null : newRuleListPrice(base);
  // The new rule's floor is a code constant too (ONE_TIME.pest.newRule.floor); a legacy quote keeps the live onetime_pest.floor.
  const otFloor = newRule ? ONE_TIME.pest.newRule.floor : ONE_TIME.pest.floor;
  const multiplier = newRule
    ? newRule.multiplier
    : (Number.isFinite(Number(ONE_TIME.pest.multiplier)) && Number(ONE_TIME.pest.multiplier) > 0
      ? Number(ONE_TIME.pest.multiplier)
      : 1);
  const multipliedPrice = newRule ? newRule.price : Math.round(base * multiplier);
  const preUrgencyPrice = applyOneTimeFloor(
    multipliedPrice,
    otFloor
  );
  const urgencyMultiplier = getOneTimeUrgencyMultiplier({ urgency, afterHours });
  const discountBase = preUrgencyPrice * urgencyMultiplier;
  const discounted = applyOneTimeRecurringCustomerDiscount(discountBase, { isRecurringCustomer });
  let price = applyOneTimeFloor(discounted.price, otFloor);

  // Recurring-incentive clamp. The 15% loyalty perk is applied AFTER the floor,
  // so on small homes (where the multiple sits near the floor) it could push a
  // one-time visit to/below a recurring customer's visit-1 cost (quarterly +
  // $99 setup) — making a one-off no more expensive than committing. Never let
  // that happen: one-time stays STRICTLY above recurring visit-1 (prices are
  // whole dollars, so +1 is the minimal strict margin). Only binds for recurring
  // customers on small homes with no urgency surcharge; for everyone else the
  // multiple already clears it (guaranteed by the db-bridge invariant).
  const recurringVisitOneCost = Math.round((base + (PEST.initialFee || 0)) * 100) / 100;
  // Existing WaveGuard recurring members do not pay the $99 setup fee, so when GATE_ONE_TIME_PEST_MEMBER_PERK_UNCLAMP
  // is on they receive their full 15% perk down to the $199 one-time floor instead of being clamped at Visit 1 + $1.
  const clamped = applyOneTimeMemberPerkClamp({
    price,
    recurringVisitOneCost,
    isRecurringCustomer,
    isExistingRecurringMember: options.isExistingRecurringMember,
    memberPerkUnclamped,
  });
  price = clamped.price;
  const recurringIncentiveClampApplied = clamped.recurringIncentiveClampApplied;

  return {
    service: 'one_time_pest',
    price,
    urgency,
    afterHours,
    isRecurringCustomer,
    basePrice: Math.round(base * 100) / 100,
    quarterlyPerApp: Math.round(base * 100) / 100,
    multiplier,
    ...(newRule ? { firstVisitBufferPct: newRule.bufferPct, firstVisitBufferPrice: newRule.bufferPrice } : {}),
    recurringVisitOneCost,
    recurringIncentiveClampApplied,
    oneTimePestMemberPerkUnclamped: memberPerkUnclamped,
    pestLargeHomeBrackets: useLargeHomeBrackets,
    baseSource,
    baselinePestBasePrice: baselinePest?.basePrice ?? null,
    selectedFloor: otFloor,
    floorAppliedBeforeUrgency: preUrgencyPrice > multipliedPrice,
    floorAppliedAfterDiscount: price > discounted.price,
    requestedRoachType: roachMeta.requestedRoachType,
    roachType: roachMeta.roachType,
    roachTypeWasDefaulted: roachMeta.roachTypeWasDefaulted,
    preUrgencyPrice,
    urgencyMultiplier,
    subtotalBeforeRecurringCustomerDiscount: Math.round(discountBase),
    recurringCustomerDiscountRate: discounted.rate,
    recurringCustomerDiscountAmount: Math.max(0, Math.round(discountBase) - price),
    discountHandledByPricingFunction: true,
    footprintUsed: baselinePest?.footprintUsed ?? footprintResolution.footprint,
    footprintSource: baselinePest?.footprintSource ?? footprintResolution.source,
    footprintWasDefaulted: baselinePest?.footprintWasDefaulted ?? footprintResolution.wasDefaulted,
    requiresManualReview: !!(baselinePest?.requiresManualReview || footprintResolution.requiresManualReview),
    manualReviewReasons: combineManualReviewMetadata(baselinePest?.manualReviewReasons, footprintResolution.manualReviewReasons),
    warnings: uniqueList([...warnings, ...(baselinePest?.warnings || [])]),
  };
}

// ── Residential-unit bedroom-band pricing (GATE_UNIT_BAND_PRICING) ──
// The estimator engine resolves the band row (pricing-engine/unit-band-
// pricing.js) and passes it INSIDE engineInput.unitBandPricing, so the
// engine stays synchronous and a stored draft replays the row that priced
// it. These pricers never look at square footage: the per-visit dollars
// ARE the band (owner ruling 2026-08-11 #1 — a band must never masquerade
// as imputed sqft through the footprint brackets).

const UNIT_BAND_LABELS = {
  studio: 'Studio',
  one_bedroom: '1 bedroom',
  two_bedroom: '2 bedrooms',
  three_bedroom: '3 bedrooms',
  four_plus: '4+ bedrooms',
};

// Band rows exist for quarterly and bi-monthly only (same per-visit
// price); the public ladder renders whatever tiers the line carries.
const UNIT_BAND_TIER_FREQUENCIES = ['quarterly', 'bimonthly'];

// Number(null) is 0 — a missing count must stay null, never read as a studio.
function statedBedroomCount(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

// Fail-closed line for a unit-band snapshot the engine cannot honor
// (signature/address/key/cadence mismatch): NO dollars and quoteRequired,
// so a stored quote visibly stops instead of silently re-pricing on the
// footprint ladder. An operator re-drafts; the public page shows the row
// as quote-required (price null), never a changed amount.
function unitBandQuoteRequiredLine(service, reason) {
  const recurring = service === 'pest_control';
  return {
    service,
    quoteRequired: true,
    requiresManualReview: true,
    pricingConfidence: 'low',
    manualReviewReasons: [`unit_band_snapshot_${reason || 'unverified'}`],
    reason: 'Unit pricing could not be verified for this estimate — re-draft it before sending.',
    pricingBasis: 'caller_stated_bedroom_count',
    footprintUsed: null,
    footprintSource: 'bedroom_band',
    footprintWasDefaulted: false,
    ...(recurring
      // visitsPerYear stays positive: the engine's post-rounding divides
      // annual by it (0/0 would be NaN on a line that must read $0).
      ? { basePrice: 0, perApp: 0, annual: 0, monthly: 0, visitsPerYear: 4, tiers: [], roachType: 'none', pricingVersion: 'unit_band' }
      : { price: 0, roachType: 'none' }),
    warnings: [`unit_band_snapshot_${reason || 'unverified'}`],
  };
}

function pricePestControlUnitBand(property, options = {}) {
  const band = options.band || {};
  const perVisit = Number(band.recurringPrice);
  if (!(perVisit > 0)) {
    throw new Error('pricePestControlUnitBand requires a positive band recurringPrice');
  }
  const frequencyMeta = normalizePestFrequency(options.frequency || band.intentFrequency || 'quarterly');
  const frequency = frequencyMeta.frequency;
  if (!UNIT_BAND_TIER_FREQUENCIES.includes(frequency)) {
    throw new Error(`pricePestControlUnitBand has no band for cadence '${frequency}'`);
  }
  const visitsPerYear = PEST.frequencies[frequency] || 4;
  const perApp = Math.round(perVisit * 100) / 100;
  const annual = Math.round(perApp * visitsPerYear * 100) / 100;
  const monthly = Math.round(annual / 12 * 100) / 100;
  const costs = pestVisitCostModel({
    roachType: 'none',
    frequency,
    visitsPerYear,
    annual,
    indoor: /^interior_/i.test(String(band.includedScope || '')),
  });
  const tiers = UNIT_BAND_TIER_FREQUENCIES.map((freqKey) => {
    const v = PEST.frequencies[freqKey];
    const ann = Math.round(perApp * v * 100) / 100;
    return {
      frequency: freqKey,
      freq: v,
      perApp,
      annual: ann,
      monthly: Math.round(ann / 12 * 100) / 100,
      label: freqKey === 'bimonthly' ? 'Bi-Monthly' : 'Quarterly',
      recommended: freqKey === frequency,
      selected: freqKey === frequency,
      isSelected: freqKey === frequency,
      systemRecommended: false,
      isRecommended: false,
    };
  });
  return {
    service: 'pest_control',
    basePrice: perApp,
    footprintAdj: 0,
    additionalAdj: 0,
    propAdj: 0,
    roachType: 'none',
    requestedRoachType: 'none',
    roachTypeWasDefaulted: false,
    roachAddOn: 0,
    freqMult: 1,
    frequency,
    visitsPerYear,
    // Not a footprint curve version — replays and the public ladder read
    // this and must never re-derive a curve from the stored line.
    pricingVersion: 'unit_band',
    requestedFrequency: frequencyMeta.requestedFrequency,
    selectedFrequency: frequency,
    frequencySource: frequencyMeta.frequencySource,
    frequencyWasDefaulted: frequencyMeta.frequencyWasDefaulted,
    requestedPropertyType: property?.propertyType,
    propertyType: 'residential_unit',
    propertyTypeWasDefaulted: false,
    perApp, annual, monthly,
    tiers,
    costs: {
      materialPerVisit: Math.round(costs.materialPerVisit * 100) / 100,
      onSiteLaborCost: Math.round(costs.onSiteLaborCost * 100) / 100,
      driveLaborCost: Math.round(costs.driveLaborCost * 100) / 100,
      directServiceCost: Math.round(costs.directServiceCost * 100) / 100,
      fullyAllocatedCost: Math.round(costs.fullyAllocatedCost * 100) / 100,
      annualCost: Math.round(costs.annualCost),
    },
    margin: Math.round(costs.margin * 1000) / 1000,
    marginFloorOk: costs.margin >= GLOBAL.MARGIN_FLOOR,
    initialFee: PEST.initialFee,
    // Provenance — never a number: the band did not measure anything.
    footprintUsed: null,
    footprintSource: 'bedroom_band',
    footprintWasDefaulted: false,
    pricingBasis: 'caller_stated_bedroom_count',
    pricingBand: band.band,
    pricingBandLabel: UNIT_BAND_LABELS[band.band] || band.band,
    bedroomCount: statedBedroomCount(options.bedroomCount),
    includedScope: band.includedScope || null,
    scopeExclusions: Array.isArray(band.scopeExclusions) ? [...band.scopeExclusions] : [],
    // Customer-facing scope line (ruling #5) — the legacy mapper carries it
    // onto the service row's detail so the public estimate shows it.
    scopeNote: band.scopeNote || null,
    bandEffectiveDate: band.effectiveDate || null,
    requiresManualReview: false,
    manualReviewReasons: [],
    pricingConfidence: 'high',
    warnings: uniqueList([...frequencyMeta.frequencyWarnings]),
  };
}

function priceOneTimePestUnitBand(property, options = {}) {
  const band = options.band || {};
  const bandPrice = Number(band.recurringPrice);
  if (!(bandPrice > 0)) {
    throw new Error('priceOneTimePestUnitBand requires a positive band price');
  }
  const {
    urgency = 'NONE',
    afterHours = false,
    isRecurringCustomer = false,
  } = options;
  // The seeded one-time row already carries the one-time rule (2.2× band,
  // $199 floor) TO THE CENT ($202.40 / $217.80 / $239.80) and the table is
  // DB-authoritative, so the math runs in integer cents and an unmodified
  // row reaches the customer exactly as seeded. Urgency, after-hours and
  // the recurring-customer discount stack in the footprint pricer's order,
  // then the floor re-applies so a discount can never undercut it.
  const preUrgencyCents = Math.round(bandPrice * 100);
  const preUrgencyPrice = preUrgencyCents / 100;
  const urgencyMultiplier = getOneTimeUrgencyMultiplier({ urgency, afterHours });
  const discountBaseCents = Math.round(preUrgencyCents * urgencyMultiplier);
  const recurringCustomerDiscountRate = isRecurringCustomer ? (WAVEGUARD.recurringCustomerOneTimePerk || 0) : 0;
  const discountedCents = Math.round(discountBaseCents * (1 - recurringCustomerDiscountRate));
  const floorCents = Math.round((ONE_TIME.pest.floor || 0) * 100);
  let priceCents = Math.max(floorCents, discountedCents);
  const recurringPerVisit = Number(options.recurringPerVisit) > 0 ? Number(options.recurringPerVisit) : null;
  const recurringVisitOneCost = recurringPerVisit === null
    ? null
    : Math.round((recurringPerVisit + (PEST.initialFee || 0)) * 100) / 100;
  const recurringIncentiveClampApplied = recurringVisitOneCost !== null
    && priceCents <= Math.round(recurringVisitOneCost * 100);
  if (recurringIncentiveClampApplied) priceCents = Math.round(recurringVisitOneCost * 100) + 100;
  const price = priceCents / 100;
  const discountBase = discountBaseCents / 100;
  return {
    service: 'one_time_pest',
    price,
    urgency,
    afterHours,
    isRecurringCustomer,
    basePrice: recurringPerVisit,
    quarterlyPerApp: recurringPerVisit,
    multiplier: null,
    recurringVisitOneCost,
    recurringIncentiveClampApplied,
    baseSource: 'unit_band_row',
    baselinePestBasePrice: null,
    selectedFloor: ONE_TIME.pest.floor,
    floorAppliedBeforeUrgency: false,
    floorAppliedAfterDiscount: priceCents > discountedCents,
    requestedRoachType: 'none',
    roachType: 'none',
    roachTypeWasDefaulted: false,
    preUrgencyPrice,
    urgencyMultiplier,
    subtotalBeforeRecurringCustomerDiscount: discountBase,
    recurringCustomerDiscountRate,
    recurringCustomerDiscountAmount: Math.max(0, discountBaseCents - priceCents) / 100,
    discountHandledByPricingFunction: true,
    // Customer-facing scope line — the one-time row's detail on the public
    // estimate (legacy mapper reads li.detail).
    detail: band.scopeNote || null,
    scopeNote: band.scopeNote || null,
    footprintUsed: null,
    footprintSource: 'bedroom_band',
    footprintWasDefaulted: false,
    pricingBasis: 'caller_stated_bedroom_count',
    pricingBand: band.band,
    pricingBandLabel: UNIT_BAND_LABELS[band.band] || band.band,
    bedroomCount: statedBedroomCount(options.bedroomCount),
    includedScope: band.includedScope || null,
    scopeExclusions: Array.isArray(band.scopeExclusions) ? [...band.scopeExclusions] : [],
    bandEffectiveDate: band.effectiveDate || null,
    requiresManualReview: false,
    manualReviewReasons: [],
    pricingConfidence: 'high',
    warnings: [],
  };
}

// ============================================================
// ONE-TIME LAWN
// ============================================================
// The rule a one-time lawn quote prices on. One lawn price lane (owner 2026-11-26, new quotes only): the anchor is the
// St. Augustine 6-visit per-application price for every grass, times 1.8, at one price for fertilizer and weed work and +20% for
// insect or fungus work (ONE_TIME.lawn.newRule, code constants). A quote saved before the rule (options.legacyLawnOneLane, read
// from its own stamp) runs the code it was sold on, unchanged: its own grass's rows, the Settings multiple (2.2) and the Settings
// treatment factors. `anchor` is the pair of options lawnMarketTrack reads to pick the market rows.
function oneTimeLawnRule(options) {
  if (options.legacyLawnOneLane === true) {
    return {
      multiplier: ONE_TIME.lawn.oneTimeMultiplier,
      treatmentMultipliers: ONE_TIME.lawn.treatmentMultipliers,
      anchor: { legacyLawnOneLane: true },
    };
  }
  return { ...ONE_TIME_LAWN_NEW_RULE, anchor: { oneLaneAnchor: true } };
}

function priceOneTimeLawn(property, options = {}) {
  const {
    treatmentType = 'weed',
    urgency = 'NONE',
    afterHours = false,
    isRecurringCustomer = false,
    track = 'st_augustine',
    // tier/lawnFreq are still accepted from callers describing the requested
    // plan, but no longer select the one-time base — see the anchor note on
    // the priceLawnCare call below.
  } = options;

  const normalizedTreatment = ['fertilization', 'fertilizer'].includes(treatmentType) ? 'fert' : treatmentType;
  // The rule first, then its own treatment list (pre-push audit P1): a treatment only the Settings list holds fails closed on a
  // new quote instead of taking a 1.0 factor; a quote saved before the rule checks the Settings list, as before.
  const rule = oneTimeLawnRule(options);
  assertEnum(normalizedTreatment, Object.keys(rule.treatmentMultipliers), 'treatmentType');
  const lawnResult = priceLawnCare(property, {
    track,
    // The market rows the anchor reads: the one price lane for a new quote, the grass's own for a quote saved before the rule.
    ...rule.anchor,
    // The one-time anchor is not the v13 lawn program: no bahia review here.
    skipBahiaNoProgramReview: true,
    // One-time work anchors on the STANDARD (6x) per-app — the column the
    // cadence frequency discount never moves (codex #3274 r4 P1). A
    // standalone treatment makes no frequency commitment, so deriving from
    // the selected cadence (default 9x) silently handed every qualifying
    // one-time quote part of the recurring -4%/-8% discount once those
    // columns were discounted. Matches how one-time pest derives from its
    // undiscounted anchor. The caller's tier/lawnFreq still describe the
    // requested plan elsewhere; they no longer pick the one-time base.
    tier: 'standard',
    // The 6x/standard tier stopped being SOLD 2026-09-24 (owner directive) —
    // LAWN_TIERS.standard.hidden is now true, which drops it from the
    // customer-facing tiers array priceLawnCare returns by default. This
    // anchor call is not a customer selection, it is the fixed internal
    // reference point one-time pricing has used since #3274 — without
    // includeHiddenTiers the hidden-tier fallback (existing behavior for any
    // requested-but-unlisted tier) would silently substitute enhanced's
    // (9x, discounted) per-app here, inflating every one-time lawn quote.
    includeHiddenTiers: true,
    useLawnCostFloor: false,
    // The anchor is the raw market rate, never the recurring cost-plus list.
    costPlusList: false,
    // One-time derives from the raw recurring per-app market rate; the
    // recurring program minimum (a floor on sold PLANS) must not inflate it.
    applyProgramMinimum: false,
  });
  // Flat-stretch rise (owner 2026-11-26): only on the plain market anchor, and never for a stored estimate
  // replayed as sold (options.legacyOneTimePlateau), which keeps the price it was quoted at.
  const plateauMonthly = options.legacyOneTimePlateau === true || lawnResult.pricingSource !== 'MARKET_TABLE'
    || lawnResult.pricingBasis !== 'TABLE_INTERPOLATION' || lawnResult.bermudaSuppressionPerApp
    ? null
    // The rise reads the same rows the anchor was priced from.
    : oneTimeLawnPlateauMonthly(lawnResult.lawnSqFt, lawnMarketTrack(lawnResult.track, rule.anchor));
  const tableMonthly = Number(lawnResult.perApp) * LAWN_TIERS.standard.freq / 12;
  const anchorPerApp = plateauMonthly !== null && plateauMonthly > tableMonthly
    ? plateauMonthly * 12 / LAWN_TIERS.standard.freq
    : lawnResult.perApp;
  const base = Math.max(ONE_TIME.lawn.floor, Math.round(anchorPerApp * rule.multiplier));

  const treatMult = rule.treatmentMultipliers[normalizedTreatment] || 1.0;
  const preUrgencyPrice = applyOneTimeFloor(Math.round(base * treatMult), ONE_TIME.lawn.floor);
  const urgencyMultiplier = getOneTimeUrgencyMultiplier({ urgency, afterHours });
  const discountBase = preUrgencyPrice * urgencyMultiplier;
  const discounted = applyOneTimeRecurringCustomerDiscount(discountBase, { isRecurringCustomer });
  const price = applyOneTimeFloor(discounted.price, ONE_TIME.lawn.floor);

  return {
    service: 'one_time_lawn',
    catalogServiceKey: lawnTreatmentKey(normalizedTreatment),
    price,
    treatmentType: normalizedTreatment,
    // The track the underlying lawn pricer ACTUALLY priced (its grass
    // normalizer silently coerces unknown tracks to the St. Augustine
    // table). classifyLane compares this against the intent's requested
    // track so a coerced one-time-only quote parks yellow like the
    // recurring line does.
    track: lawnResult.track,
    grassType: lawnResult.grassType,
    urgency,
    afterHours,
    isRecurringCustomer,
    basePrice: base,
    treatmentMultiplier: treatMult,
    preUrgencyPrice,
    urgencyMultiplier,
    subtotalBeforeRecurringCustomerDiscount: Math.round(discountBase),
    recurringCustomerDiscountRate: discounted.rate,
    recurringCustomerDiscountAmount: Math.max(0, Math.round(discountBase) - price),
    discountHandledByPricingFunction: true,
    baselinePerApp: lawnResult.perApp,
    baselinePricingBasis: lawnResult.pricingBasis,
    baselinePricingSource: lawnResult.pricingSource,
    customQuoteFlag: lawnResult.customQuoteFlag,
    // Review contract rides through from the underlying lawn pricer —
    // a one-time-only paspalum or low-confidence-turf quote must park for
    // every consumer, not only classifyLane's track comparison (codex P1).
    // requiresCustomQuote is the ENFORCED flag the mapper/send gates read.
    requestedGrassType: lawnResult.requestedGrassType,
    grassTypeWasDefaulted: lawnResult.grassTypeWasDefaulted,
    requiresManualReview: lawnResult.requiresManualReview,
    manualReviewReasons: lawnResult.manualReviewReasons,
    ...(lawnResult.requiresManualReview
      ? { requiresCustomQuote: true, customQuoteReason: lawnResult.customQuoteReason }
      : {}),
    notes: lawnResult.notes || [],
  };
}

// ============================================================
// ONE-TIME MOSQUITO
// ============================================================
function getOneTimeMosquitoAreaBucket(mosquitoTreatableSqFt) {
  const sqft = Math.max(0, Math.round(Number(mosquitoTreatableSqFt) || 0));
  if (sqft <= 7500) return 'SMALL';
  if (sqft <= 11000) return 'STANDARD';
  if (sqft <= 16000) return 'LARGE';
  if (sqft <= 24000) return 'XL';
  if (sqft <= 32000) return 'ESTATE';
  if (sqft <= 43560) return 'ACRE_CLASS';
  return 'OVER_ACRE';
}

// One-time anchors: bucket prices pinned at each bucket's top edge, so the
// price climbs in 500-sf steps between them (see interpolateMosquitoPrice)
// instead of jumping at bucket boundaries.
const ONE_TIME_MOSQUITO_ANCHOR_SQFT = [
  ['SMALL', 7500],
  ['STANDARD', 11000],
  ['LARGE', 16000],
  ['XL', 24000],
  ['ESTATE', 32000],
  ['ACRE_CLASS', 43560],
];

function getOneTimeMosquitoBase(mosquitoTreatableSqFt) {
  const sqft = Math.max(0, Math.round(Number(mosquitoTreatableSqFt) || 0));
  const areaBucket = getOneTimeMosquitoAreaBucket(sqft);
  if (areaBucket !== 'OVER_ACRE') {
    const anchors = ONE_TIME_MOSQUITO_ANCHOR_SQFT.map(([bucket, anchorSqFt]) => ({
      sqft: anchorSqFt,
      price: ONE_TIME.mosquito[bucket] || ONE_TIME.mosquito.SMALL,
    }));
    return { areaBucket, basePrice: interpolateMosquitoPrice(anchors, sqft), requiresManualReview: false };
  }
  const base = ONE_TIME.mosquito.OVER_ACRE || ONE_TIME.mosquito.ACRE_CLASS || ONE_TIME.mosquito.SMALL;
  const overageSqFt = Math.max(0, sqft - 43560);
  const incrementCount = Math.ceil(overageSqFt / ONE_TIME.mosquito.overAcreIncrementSqFt);
  return {
    areaBucket,
    basePrice: base + incrementCount * ONE_TIME.mosquito.overAcreIncrementPrice,
    requiresManualReview: true,
    overageSqFt,
    incrementCount,
  };
}

function priceOneTimeMosquito(property, options = {}) {
  property = property || {};
  const areaResolution = resolveMosquitoTreatableArea(property);
  const mosquitoTreatableSqFt = Math.max(0, Math.round(areaResolution.mosquitoTreatableSqFt || 0));
  const base = getOneTimeMosquitoBase(mosquitoTreatableSqFt);
  const stationMeta = normalizeMosquitoAddOnCount(options.stationCount, 'station');
  const dunkMeta = normalizeMosquitoAddOnCount(options.dunkCount, 'dunk');
  const stationCount = stationMeta.count;
  const dunkCount = dunkMeta.count;
  const stationAddOnTotal = stationCount * ONE_TIME.mosquito.stationAddOn;
  const dunkAddOnTotal = dunkCount * ONE_TIME.mosquito.dunkAddOn;
  const subtotalBeforeRecurringCustomerDiscount = base.basePrice + stationAddOnTotal + dunkAddOnTotal;
  const discounted = applyOneTimeRecurringCustomerDiscount(subtotalBeforeRecurringCustomerDiscount, {
    isRecurringCustomer: !!options.isRecurringCustomer,
  });
  // The $199 list minimum (owner 2026-10-25) binds after the recurring-customer
  // perk, the same order as one-time pest: a member's small-yard visit is
  // $199, not $169. 0 = no minimum.
  const selectedFloor = Math.max(0, Number(ONE_TIME.mosquito.floor) || 0);
  const price = applyOneTimeFloor(discounted.price, selectedFloor);
  const detailParts = [];
  if (stationCount > 0) detailParts.push(`${stationCount} mosquito station${stationCount === 1 ? '' : 's'} (+$${Math.round(stationAddOnTotal)})`);
  if (dunkCount > 0) detailParts.push(`${dunkCount} Bti dunk tablet${dunkCount === 1 ? '' : 's'} (+$${Math.round(dunkAddOnTotal)})`);
  const manualReviewReasons = uniqueList([
    ...areaResolution.manualReviewReasons,
    // A synthetic/default lot (caller passed lotSizeMeasured:false) is not
    // a treatable-area measurement — resolveMosquitoTreatableArea grades any
    // positive lot MEDIUM, so the flag is the only thing that distinguishes a
    // parcel from a guess (same contract as priceCommercialMosquito).
    options.lotSizeMeasured === false ? 'mosquito_treatable_area_unverified' : null,
    base.requiresManualReview ? 'over_acre_mosquito_treatment' : null,
    stationCount >= 6 ? 'high_station_count' : null,
    dunkCount >= 10 ? 'high_dunk_count' : null,
  ]);
  const warnings = uniqueList([
    ...areaResolution.warnings,
    ...stationMeta.warnings,
    ...dunkMeta.warnings,
  ]);
  return {
    service: 'one_time_mosquito',
    key: 'oneTimeMosquito',
    name: 'One-Time Mosquito Treatment',
    recurring: false,
    price,
    mosquitoTreatableSqFt,
    mosquitoTreatableSqFtSource: areaResolution.source,
    mosquitoTreatableSqFtConfidence: areaResolution.confidence,
    fallbackTreatableSqFt: areaResolution.fallbackTreatableSqFt,
    missingAreaData: areaResolution.missingAreaData,
    areaBucket: base.areaBucket,
    lotCategory: base.areaBucket,
    basePrice: base.basePrice,
    stationCount,
    stationAddOnTotal,
    dunkCount,
    dunkAddOnTotal,
    subtotalBeforeRecurringCustomerDiscount,
    recurringCustomerDiscountRate: discounted.rate,
    // The discount the customer actually gets once the minimum binds.
    recurringCustomerDiscountAmount: Math.max(0, Math.round(subtotalBeforeRecurringCustomerDiscount) - price),
    selectedFloor,
    floorAppliedAfterDiscount: price > discounted.price,
    requiresManualReview: manualReviewReasons.length > 0,
    manualReviewReasons,
    warnings,
    overageSqFt: base.overageSqFt || 0,
    incrementCount: base.incrementCount || 0,
    detail: detailParts.join(' + '),
    addOns: {
      stationCount,
      dunkCount,
      stationAddOn: stationAddOnTotal,
      dunkAddOn: dunkAddOnTotal,
      stationAddOnTotal,
      dunkAddOnTotal,
    },
    discountHandledByPricingFunction: true,
  };
}

// ============================================================
// SPECIALTY SERVICES
// ============================================================

function normalizeTrenchingTermiticideProduct(value, options = {}) {
  const cfg = SPECIALTY.trenching || {};
  const requestedProductKey = value;
  const defaultProductKey = cfg.defaultProductKey || 'taurus_sc';
  if (!hasValue(value)) {
    return {
      requestedProductKey,
      productKey: defaultProductKey,
      warnings: [],
      requiresManualReview: false,
      manualReviewReasons: [],
    };
  }

  const raw = normalizeToken(value).replace(/\//g, '_').replace(/_+/g, '_');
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
  const productKey = aliases[raw];
  if (productKey && cfg.products?.[productKey]) {
    return {
      requestedProductKey,
      productKey,
      warnings: [],
      requiresManualReview: false,
      manualReviewReasons: [],
    };
  }

  const warning = options.legacyPayload
    ? 'unknown_legacy_trenching_product_defaulted_to_taurus_sc'
    : 'unknown_trenching_termiticide_product_requires_review';
  return {
    requestedProductKey,
    productKey: defaultProductKey,
    warnings: [warning],
    requiresManualReview: !options.legacyPayload,
    manualReviewReasons: options.legacyPayload ? [] : ['invalid_trenching_termiticide_product'],
  };
}

function normalizeTrenchingApplicationRate(value) {
  const requestedApplicationRate = value;
  if (!hasValue(value)) {
    return { requestedApplicationRate, applicationRate: SPECIALTY.trenching.defaultApplicationRate || 'standard', warnings: [] };
  }
  const raw = normalizeToken(value)
    .replace(/%/g, '')
    .replace(/\./g, '_')
    .replace(/_+/g, '_');
  const aliases = {
    standard: 'standard',
    regular: 'standard',
    '0_06': 'standard',
    standard_0_06: 'standard',
    high: 'high',
    high_rate: 'high',
    '0_125': 'high',
    '0_12': 'high',
    problem_soil: 'high',
    active_subterranean: 'high',
    formosan: 'high',
    asian_subterranean: 'high',
  };
  const applicationRate = aliases[raw] || 'standard';
  return {
    requestedApplicationRate,
    applicationRate,
    warnings: raw && !aliases[raw] ? ['invalid_trenching_application_rate_defaulted_to_standard'] : [],
  };
}

function defaultTrenchingWarrantyTier(product = {}) {
  return product.chemistryType === 'repellent_pyrethroid' ? 'none' : 'one_year_retreat';
}

function normalizeTrenchingWarrantyTier(value, product = {}) {
  const requestedWarrantyTier = value;
  if (!hasValue(value)) {
    return {
      requestedWarrantyTier,
      warrantyTier: defaultTrenchingWarrantyTier(product),
      warnings: [],
    };
  }
  const raw = normalizeToken(value).replace(/_+/g, '_');
  const aliases = {
    none: 'none',
    no_warranty: 'none',
    standard: 'one_year_retreat',
    one_year: 'one_year_retreat',
    '1_year': 'one_year_retreat',
    one_year_retreat: 'one_year_retreat',
    retreat: 'one_year_retreat',
    three_year: 'three_year_repair_retreat',
    '3_year': 'three_year_repair_retreat',
    three_year_repair_retreat: 'three_year_repair_retreat',
    repair_retreat_3_year: 'three_year_repair_retreat',
    five_year: 'five_year_repair_retreat',
    '5_year': 'five_year_repair_retreat',
    five_year_repair_retreat: 'five_year_repair_retreat',
    repair_retreat_5_year: 'five_year_repair_retreat',
  };
  return {
    requestedWarrantyTier,
    warrantyTier: aliases[raw] || defaultTrenchingWarrantyTier(product),
    warnings: raw && !aliases[raw] ? ['invalid_trenching_warranty_tier_defaulted'] : [],
  };
}

// Linear depth premium measured from the baseline trench depth. At the default
// 0.15 premium per additional half-foot the standard depth tiers land on
// 0.5 ft ×1.00 · 1.0 ft ×1.15 · 1.5 ft ×1.30. Depths at/below the baseline get
// no discount (multiplier floored at 1.0) so the baseline never prices below the
// LF install model.
function resolveTrenchDepthPriceMultiplier(cfg = {}, trenchDepthFt) {
  const baseline = Number(cfg.baselineTrenchDepthFt) > 0 ? Number(cfg.baselineTrenchDepthFt) : 0.5;
  const premiumPerHalfFt = Number(cfg.trenchDepthPremiumPerHalfFt) >= 0
    ? Number(cfg.trenchDepthPremiumPerHalfFt)
    : 0;
  const depth = Number(trenchDepthFt) > 0 ? Number(trenchDepthFt) : baseline;
  const halfFeetAboveBaseline = Math.max(0, (depth - baseline) / 0.5);
  return 1 + halfFeetAboveBaseline * premiumPerHalfFt;
}

// Owner 2026-11-18: talstar_p and bifen_it name the LESCO Crosscheck Plus bottle since then, under the same keys. A label check on
// either counts only when the caller says it was made for that bottle (options.labelBottle: the estimate tool sends it; a request
// or engine input saved before then lacks it) AND the configured product names that bottle, so a check made for the earlier
// bottle never carries over to a replay or re-price, and a Crosscheck Plus check never counts for a product that still names
// Talak (one an admin edited, which the 2026-11-19 migration leaves alone). The product is the one this engine resolves and
// prices, aliases included. Fipronil checks are unchanged.
const BIFENTHRIN_LABEL_BOTTLE = 'lesco_crosscheck_plus';
const BIFENTHRIN_TERMITICIDE_KEYS = new Set(['talstar_p', 'bifen_it']);
// The names this bottle goes by, letters and digits only: its catalog row ("LESCO Crosscheck Plus"), the code label ("Crosscheck
// Plus - Bifenthrin") and the inventory spelling ("LESCO Cross Check Plus"). Another Crosscheck product is not this bottle.
const CROSSCHECK_PLUS_NAMES = new Set(['crosscheckplus', 'lescocrosscheckplus', 'crosscheckplusbifenthrin', 'lescocrosscheckplusbifenthrin']);
// The bottle a configured product names: every name it carries, its catalog link (pre-slab) and its label (a trenching product
// has no link). Each comes from pricing_config over the code field by field, so a partial overlay can mix them (a Talak label over
// the code's Crosscheck Plus link): every name present must be one of this bottle's.
const namesBottle = (product, bottleNames) => {
  const names = [product.catalogProductName, product.label]
    .map((name) => String(name ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')).filter(Boolean);
  return names.length > 0 && names.every((name) => bottleNames.has(name));
};
const namesCrosscheckPlus = (product = {}) => namesBottle(product, CROSSCHECK_PLUS_NAMES);
// The earlier bottle under the same keys, Atticus Talak 7.9 F (EPA 91234-145), by its code label and catalog name. Its label carries
// the same Volume Adjustment Chart as Crosscheck Plus, so the trench half volume holds for it too (priceTrenching).
const TALAK_79F_NAMES = new Set(['talak79f', 'talak79fbifenthrin', 'atticustalak79f', 'atticustalak79fbifenthrin']);
// A bottle whose label was read for the trench half volume: a product an admin renamed to any other bottle keeps the full volume.
// Both Crosscheck Plus and the earlier Atticus Talak 7.9 F carry the same chart, so a partial overlay mixing Crosscheck's
// catalog link with a Talak label still qualifies while any third bottle (e.g. Bifen I/T, Crosscheck G) stays full volume.
const HALF_VOLUME_LABEL_NAMES = new Set([...CROSSCHECK_PLUS_NAMES, ...TALAK_79F_NAMES]);
const namesHalfVolumeLabel = (product = {}) => namesBottle(product, HALF_VOLUME_LABEL_NAMES);
function labelCheckCounts(options, productKey, product) {
  if (!optionBooleanTrue(options.labelConfirmed)) return false;
  return !BIFENTHRIN_TERMITICIDE_KEYS.has(productKey)
    || (options.labelBottle === BIFENTHRIN_LABEL_BOTTLE && namesCrosscheckPlus(product));
}

// A replayed quote keeps the product surcharge its stored trench line priced with (replay = input.trenchingTermiticidePricingKnobs,
// set only by the server replay paths from estimate-tree-shrub-knob-replay; a save never carries it) when it prices the same
// product, rate and product oz. Custom inputs count too: a replay re-prices the stored inputs, and a custom rate, cost or
// container size still takes the rest of its cost basis from config (a custom cost divides by the configured container oz).
// A quote priced before the label's volume adjustment stored the product for the full labeled volume, so that oz matches too.
function trenchReplayPinApplies(replay, priced) {
  if (!replay || typeof replay !== 'object') return false;
  // The replay reader emits numbers only; a null or blank figure is no pin, never a $0 one (pre-push audit 17).
  const pinned = replay.productSurcharge;
  const samePricing = replay.productKey === priced.productKey && replay.applicationRate === priced.applicationRate
    && typeof replay.productOz === 'number' && [priced.productOz, priced.labeledProductOz].includes(replay.productOz);
  return samePricing && Number.isInteger(pinned) && pinned >= 0;
}

// The label volume chart's verdict on a trench line (priceTrenching), by the chart pair its final dilution and volume make: the 0.06%
// pair (0) has none; the half-volume pair (1) and no pair (-1, off the chart) each keep the line in review, at every rate and with a
// counted label check, with their own warning and reason (Codex review: a table, not a branch per case in priceTrenching).
const TRENCH_CHART_VERDICTS = new Map([
  // The label allows a reduced volume only where the soil will not accept the labeled volume and a continuous barrier can still be
  // achieved (pre-push audit 29). Only this engine knows whether it applies the volume adjustment (the configured dilution and
  // bottle), so the warning names both conditions on the line, and the estimate tool's label box confirms the label rate and trench
  // depth, never a volume (pre-push audits 30 and at the second push: a configured high rate of 1.5 fl oz per gallon keeps the full
  // volume).
  [1, {
    reason: 'reduced_volume_confirmation_required',
    warning: () => 'Stronger dilution at a reduced finished volume, the same active ingredient per foot (label volume adjustment). The label allows it only where the soil will not accept the labeled volume and a continuous barrier can still be achieved. Requires label confirmation.',
  }],
  [-1, {
    reason: 'off_label_chart_confirmation_required',
    warning: (chartPairs, oz, gallons) => `The configured dilution and finished volume, ${roundMoney(oz)} fl oz a finished gallon at ${roundMoney(gallons)} gal per 10 linear feet per foot of depth, are not a pair on the label's volume adjustment chart (${chartPairs.map(([pairOz, pairGallons]) => `${roundMoney(pairOz)} fl oz at ${roundMoney(pairGallons)} gal`).join(', or ')}). Requires review before sending.`,
  }],
]);

function trenchingIncludedProductCostPerOz(includedProduct) {
  const configuredCost = Number(includedProduct?.configuredContainerCost);
  const configuredOz = Number(includedProduct?.configuredContainerOz);
  const hasConfigured = Number.isFinite(configuredCost) && configuredCost > 0
    && Number.isFinite(configuredOz) && configuredOz > 0;
  const cost = hasConfigured ? configuredCost : includedProduct.containerCost;
  const oz = hasConfigured ? configuredOz : includedProduct.containerOz;
  return cost / oz;
}

function trenchingClampWarnings(measurements) {
  return measurements.measurementWarnings.includes('concrete_pct_clamped')
    ? ['Manual concrete coverage exceeded the 60% cap and was clamped to 60% — confirm actual concrete vs. dirt linear footage on site before finalizing.']
    : [];
}

function resolveTermiteTreatmentRenewalOffer(knobs, annualPrice = 249) {
  const k = knobs && typeof knobs === 'object' && !Array.isArray(knobs) ? knobs : null;
  const hasStamp = k && Object.prototype.hasOwnProperty.call(k, 'annualRenewalOptIn');
  const enabled = hasStamp
    ? k.annualRenewalOptIn === true
    : require('../../config/feature-gates').termiteTreatmentRenewal249Live?.() === true;
  if (!enabled) return null;
  const price = Number.isFinite(Number(k?.annualRenewalPrice)) && Number(k?.annualRenewalPrice) > 0
    ? Math.round(Number(k.annualRenewalPrice))
    : Math.round(annualPrice);
  return {
    available: true,
    optIn: true,
    includedInTotal: false,
    annualPrice: price,
    type: 'retreatment_only',
    label: `Optional Annual Retreatment Warranty Renewal ($${price}/yr)`,
  };
}

function trenchingRenewalMeta(cfg, replay, warrantyQuoteRequired) {
  const offer = warrantyQuoteRequired
    ? null
    : resolveTermiteTreatmentRenewalOffer(replay, cfg.optInRenewalGated || 249);
  return {
    renewal: offer ? offer.annualPrice : cfg.renewal,
    renewalFrequency: 'annual',
    renewalLabel: offer ? offer.label : 'Annual trenching renewal',
    annualRenewalOffer: offer,
  };
}

function priceTrenching(property = {}, options = {}, replay, renewalReplay) {
  [options, replay, renewalReplay] = sanitizeTrenchingCall(options, replay, renewalReplay);
  const measurements = resolveTrenchingMeasurements(property || {}, options || {});
  const cfg = SPECIALTY.trenching;
  const hasExplicitTrenchingOptions = [
    'productKey', 'applicationRate', 'trenchDepthFt', 'concreteVolumePadPct', 'warrantyTier',
    'labelConfirmed', 'customProductCost', 'customProductOzPerFinishedGallon', 'customContainerOz', 'customPriceOverride',
  ].some((key) => hasValue(options[key])) || hasValue(options.measurements);
  const legacyTrenchingPayload = !hasExplicitTrenchingOptions;
  const explicitProductPayload = hasValue(options.productKey);
  const productResolution = normalizeTrenchingTermiticideProduct(options.productKey, {
    legacyPayload: !explicitProductPayload,
  });
  const product = cfg.products?.[productResolution.productKey] || cfg.products?.[cfg.defaultProductKey];
  const rateResolution = normalizeTrenchingApplicationRate(options.applicationRate);
  const rateConfig = cfg.applicationRates?.[rateResolution.applicationRate] || cfg.applicationRates?.standard || {};
  const productOzPerFinishedGallon = optionPositiveNumber(
    options,
    'customProductOzPerFinishedGallon',
    rateResolution.applicationRate === 'high'
      ? product.productOzPerFinishedGallonAtHighRate
      : product.productOzPerFinishedGallonAtStandardRate,
  );
  // A label that allows a stronger dilution only at a reduced volume (the bifenthrin bottles) charts one adjustment: its 0.12%
  // dilution at half the labeled finished volume, so the active ingredient per foot stays the 0.06% amount. The bottle names that
  // dilution in code (labelHalfVolumeOzPerFinishedGallon), and the cut applies to it only: the high rate's, or the same one typed as
  // a custom dilution (pre-push audit 12). Any other dilution is off the chart, whatever the configured rates (a standard and high
  // pair moved together keeps their ratio, not the label's dilution): it keeps the full volume, as on main, and a custom one stays
  // a manual override sent to review (pre-push audits 20 and 21). The code field outlives a config rename, so the configured product
  // must still name a bottle whose label was read (Crosscheck Plus or Talak 7.9 F; pre-push audit 22). The chart halves the label's
  // own volume (labelFinishedGallonsPer10LFPerFtDepth, 4.0 gal per 10 LF per foot of depth): a configured volume off the chart keeps
  // it too, since half of it is not the label's reduced volume (pre-push audit at the fourth push). That stronger dilution at a
  // volume off the chart is neither labeled amount, so its line goes to review (pre-push audit at the eighth push).
  // The label's volume adjustment chart lists two pairs per 10 LF per foot of depth: its 0.06% (half the stronger dilution) at its
  // full volume, then its 0.12% at half that volume. The final dilution and volume must be one of them, at either rate, whatever the
  // label check and however the volume was set (this engine's half, or a configured volume); any other pair takes the off-chart
  // verdict and never shows the 0.06% label. A list of the label's own pairs, not a rule per case: the pre-push audits at the eighth
  // to twelfth pushes each named another pair (2 fl oz at 3 gal, 1 fl oz at 3 gal, 2 fl oz at a configured 2 gal, 1.6 fl oz at 2.5 gal).
  const gallonsPer10LFPerFtDepth = cfg.finishedGallonsPer10LFPerFtDepth || 4;
  const chartPairs = product.labelHalfVolumeOzPerFinishedGallon > 0 && namesHalfVolumeLabel(product) ? [
    [product.labelHalfVolumeOzPerFinishedGallon / 2, product.labelFinishedGallonsPer10LFPerFtDepth],
    [product.labelHalfVolumeOzPerFinishedGallon, product.labelFinishedGallonsPer10LFPerFtDepth / 2],
  ] : [];
  const chartPairAt = (gallons) => chartPairs.findIndex(([oz, chartGallons]) => Math.abs(productOzPerFinishedGallon - oz) < 1e-9
    && Math.abs(gallons - chartGallons) < 1e-9);
  // The stronger dilution at the label's full volume makes the half-volume pair at half that volume, so this engine halves it.
  const volumeFactor = chartPairAt(gallonsPer10LFPerFtDepth / 2) === 1 ? 0.5 : 1;
  const finalGallonsPer10LFPerFtDepth = gallonsPer10LFPerFtDepth * volumeFactor;
  const chartVerdict = chartPairs.length > 0 && TRENCH_CHART_VERDICTS.get(chartPairAt(finalGallonsPer10LFPerFtDepth));
  const containerCost = optionPositiveNumber(options, 'customProductCost', product.containerCost);
  const containerOz = optionPositiveNumber(options, 'customContainerOz', product.containerOz);
  const { defaultTrenchDepthFt } = cfg;
  // A replayed quote saved without a depth keeps the depth its stored line priced at, not today's default.
  const trenchDepthFt = optionPositiveNumber(options, 'trenchDepthFt', optionPositiveNumber({ ...renewalReplay }, 'trenchDepthFt', defaultTrenchDepthFt));
  const defaultConcreteVolumePadPct = cfg.defaultConcreteVolumePadPct || 0;
  const concreteVolumePadPct = optionNonNegativeNumber(options, 'concreteVolumePadPct', defaultConcreteVolumePadPct);
  const warrantyResolution = normalizeTrenchingWarrantyTier(options.warrantyTier, product);
  const warrantyTier = cfg.warrantyTiers?.[warrantyResolution.warrantyTier]
    ? warrantyResolution.warrantyTier
    : defaultTrenchingWarrantyTier(product);
  const warrantyConfig = cfg.warrantyTiers?.[warrantyTier] || cfg.warrantyTiers?.none || {};
  const labelConfirmed = labelCheckCounts(options, productResolution.productKey, product);
  // A bifenthrin bottle always needs its label confirmed, a legacy payload's configured default included (the bottle changed
  // 2026-11-18; pre-push audit 13). Other legacy payloads keep main's exemption.
  const labelConfirmationRequiredForPayload = !legacyTrenchingPayload || BIFENTHRIN_TERMITICIDE_KEYS.has(productResolution.productKey);
  const warningList = [
    ...(product.warnings || []),
    ...productResolution.warnings,
    ...rateResolution.warnings,
    ...warrantyResolution.warnings,
  ];
  if (chartVerdict) {
    warningList.push(chartVerdict.warning(chartPairs, productOzPerFinishedGallon, finalGallonsPer10LFPerFtDepth));
  } else if (rateResolution.applicationRate === 'high') {
    warningList.push('High/problem-soil rate increases chemical usage and requires label confirmation.');
  }
  if (product.chemistryType === 'repellent_pyrethroid') {
    warningList.push('Repellent pyrethroid barrier; not equivalent to non-repellent fipronil.');
  }
  if (measurements.concreteLF > 0 && concreteVolumePadPct > 0) {
    warningList.push('Concrete/slab drilling and rodding can consume additional finished solution; volume pad applied.');
  }
  warningList.push(...trenchingClampWarnings(measurements));
  const manualReviewReasons = [
    ...measurements.manualReviewReasons,
    ...productResolution.manualReviewReasons,
    ...rateResolution.warnings,
    ...warrantyResolution.warnings,
  ];
  if (rateConfig.requiresManualReview && rateConfig.manualReviewReason) {
    manualReviewReasons.push(rateConfig.manualReviewReason);
  }
  if (labelConfirmationRequiredForPayload && !labelConfirmed) {
    manualReviewReasons.push('label_confirmation_required');
  }
  if (chartVerdict) {
    manualReviewReasons.push(chartVerdict.reason);
  }
  if (hasValue(options.customProductCost) || hasValue(options.customProductOzPerFinishedGallon)) {
    manualReviewReasons.push('product_manual_override_used');
  }
  if (hasValue(options.trenchDepthFt) && Number(options.trenchDepthFt) !== Number(defaultTrenchDepthFt)) {
    manualReviewReasons.push('trench_depth_manual_override_used');
  }
  if (hasValue(options.concreteVolumePadPct) && concreteVolumePadPct > defaultConcreteVolumePadPct) {
    manualReviewReasons.push('significant_concrete_volume_pad_applied');
  }

  const chemistryAllowedForWarranty = (warrantyConfig.allowedChemistryTypes || []).includes(product.chemistryType);
  const repellentWarrantyRisk = !chemistryAllowedForWarranty && product.chemistryType === 'repellent_pyrethroid';
  let warrantyQuoteRequired = false;
  if (repellentWarrantyRisk) {
    warningList.push('Long retreatment warranty on bifenthrin is high risk and requires admin approval or custom quote.');
    if (warrantyConfig.repellentQuoteRequired && !(
      options.allowWarrantyOverride || options.managerOverride || options.customManagerOverride
    )) {
      warrantyQuoteRequired = true;
    }
    if (warrantyConfig.manualReviewReason) {
      manualReviewReasons.push(warrantyConfig.manualReviewReason);
    }
  }

  const baseResult = {
    service: 'trenching',
    productKey: productResolution.productKey,
    productLabel: product.label,
    activeIngredient: product.activeIngredient,
    chemistryType: product.chemistryType,
    positioning: product.positioning,
    applicationRate: rateResolution.applicationRate,
    requestedApplicationRate: rateResolution.requestedApplicationRate,
    // The label names the dilution the line priced, whatever its volume: a bottle with a volume adjustment chart shows its 0.06% label
    // only at that dilution (the chart's first pair's), at either rate, and the high rate's label at any other; an off-chart volume
    // goes to review on its own reason (pre-push audits 28, and at the ninth, twelfth and fifteenth pushes: 1 fl oz a gallon at 3 gal
    // is still the 0.06% dilution). Any other bottle names its rate, as on main.
    concentrationLabel: ((chartPairs.length > 0 ? Math.abs(productOzPerFinishedGallon - chartPairs[0][0]) > 1e-9 : rateResolution.applicationRate === 'high')
      ? product.highConcentrationLabel
      : product.standardConcentrationLabel) || rateConfig.concentrationLabel,
    trenchDepthFt,
    perimeter: measurements.perimeter,
    perimeterSource: measurements.perimeterSource,
    perimeterWasManualOverride: measurements.perimeterWasManualOverride,
    concretePct: measurements.concretePct,
    concretePctSource: measurements.concretePctSource,
    dirtLF: measurements.dirtLF,
    dirtLFSource: measurements.dirtLFSource,
    concreteLF: measurements.concreteLF,
    concreteLFSource: measurements.concreteLFSource,
    concreteVolumePadPct,
    dirtFinishedGallons: null,
    concreteFinishedGallons: null,
    concreteVolumePadGallons: null,
    finishedGallons: null,
    productOzPerFinishedGallon,
    productOz: null,
    chemicalCostPerOz: null,
    allocatedChemicalCost: null,
    includedChemicalCost: null,
    chemicalPremiumCost: null,
    productSurcharge: null,
    chemicalCostPerLF: null,
    containersRequired: null,
    baseInstallBeforePremium: null,
    trenchDepthPriceMultiplier: null,
    highRatePriceMultiplier: null,
    baseInstallPrice: null,
    warrantyTier,
    requestedWarrantyTier: warrantyResolution.requestedWarrantyTier,
    warrantyLabel: warrantyConfig.label || warrantyTier,
    warrantyAdder: null,
    priceBeforeWarranty: null,
    price: null,
    labelConfirmed,
    requiresLabelConfirmation: true,
    certificateOfTreatmentRequired: true,
    warnings: uniqueList(warningList),
    measurements: {
      perimeterLF: measurementObject(measurements.perimeter, measurements.perimeterSource),
      concreteLF: measurementObject(measurements.concreteLF, measurements.concreteLFSource),
      dirtLF: measurementObject(measurements.dirtLF, measurements.dirtLFSource),
      concretePct: measurementObject(measurements.concretePct, measurements.concretePctSource),
    },
    measurementWarnings: uniqueList([
      ...measurements.measurementWarnings,
      ...productResolution.warnings,
      ...rateResolution.warnings,
      ...warrantyResolution.warnings,
    ]),
    requiresMeasurement: measurements.requiresMeasurement,
    // A reason pushed above already counts here: an invalid product, the rate's warnings, a missing label check and a product
    // override each push one. A custom price counts here too, before it adds its own reason to the priced line.
    requiresManualReview: manualReviewReasons.length > 0 ||
      measurements.requiresManualReview ||
      !!rateConfig.requiresManualReview ||
      repellentWarrantyRisk ||
      hasValue(options.customPriceOverride),
    manualReviewReasons: uniqueList(manualReviewReasons),
    inputSourceSummary: {
      perimeterLF: measurements.perimeterSource,
      concreteLF: measurements.concreteLFSource,
      dirtLF: measurements.dirtLFSource,
      concretePct: measurements.concretePctSource,
    },
    renewal: cfg.renewal,
    renewalFrequency: 'annual',
    renewalLabel: 'Annual trenching renewal',
    annualRenewalOffer: null,
  };

  if (measurements.requiresMeasurement) {
    return {
      ...baseResult,
      price: null,
      quoteRequired: true,
    };
  }

  const finishedGallonsPerLFPerFtDepth = gallonsPer10LFPerFtDepth / 10;
  const labeledDirtGallons = measurements.dirtLF * finishedGallonsPerLFPerFtDepth * trenchDepthFt;
  const labeledConcreteGallons = measurements.concreteLF *
    finishedGallonsPerLFPerFtDepth *
    trenchDepthFt *
    (1 + concreteVolumePadPct);
  const labeledGallons = labeledDirtGallons + labeledConcreteGallons;
  const dirtFinishedGallons = labeledDirtGallons * volumeFactor;
  const concreteFinishedGallons = labeledConcreteGallons * volumeFactor;
  // The concrete volume pad (main's default 20%) is solution that drilling and rodding consume beyond the applied volume, an
  // allowance and not a pair on the label's chart, so the chart check reads the volume before it. The line reports the pad's
  // gallons on their own, beside the gallons that include them (pre-push audit at the fourteenth push).
  const concreteVolumePadGallons = concreteFinishedGallons * (concreteVolumePadPct / (1 + concreteVolumePadPct));
  const finishedGallons = dirtFinishedGallons + concreteFinishedGallons;
  const productOz = finishedGallons * productOzPerFinishedGallon;
  const chemicalCostPerOz = containerCost / containerOz;
  const allocatedChemicalCost = productOz * chemicalCostPerOz;
  const includedProduct = cfg.products?.[cfg.defaultIncludedProductKey] || cfg.products?.[cfg.defaultProductKey] || product;
  // The install price includes the included product at its configured baseline
  // rate over the labeled volume — kept separate from catalog cost ratchets so
  // a wholesale increase on the included product raises standard retail instead
  // of widening the allowance subtracted from premium products.
  const includedChemicalCost = labeledGallons *
    includedProduct.productOzPerFinishedGallonAtStandardRate *
    trenchingIncludedProductCostPerOz(includedProduct);
  const chemicalPremiumCost = Math.max(0, allocatedChemicalCost - includedChemicalCost);
  const surchargePinned = trenchReplayPinApplies(replay, {
    productKey: productResolution.productKey,
    applicationRate: rateResolution.applicationRate,
    productOz: roundMoney(productOz),
    labeledProductOz: roundMoney(labeledGallons * productOzPerFinishedGallon),
  });
  const productSurcharge = surchargePinned
    ? Number(replay.productSurcharge)
    : Math.round(chemicalPremiumCost * (cfg.productPremiumMultiplier || 1));
  const totalLF = Math.max(1, measurements.dirtLF + measurements.concreteLF);
  const chemicalCostPerLF = allocatedChemicalCost / totalLF;
  const containersRequired = Math.max(1, Math.ceil(productOz / containerOz));
  // LF install model, floored, then scaled by the trench-depth and high-rate
  // install premiums. At the 0.5 ft baseline + standard rate both multipliers are
  // 1.0, so the LF model (and every previously-quoted standard job) is unchanged.
  const baseInstallBeforePremium = Math.max(
    cfg.floor,
    measurements.dirtLF * cfg.dirtPerLF + measurements.concreteLF * cfg.concretePerLF,
  );
  const trenchDepthPriceMultiplier = resolveTrenchDepthPriceMultiplier(cfg, trenchDepthFt);
  const highRatePriceMultiplier = rateResolution.applicationRate === 'high'
    ? (Number(cfg.highRatePriceMultiplier) >= 1 ? Number(cfg.highRatePriceMultiplier) : 1)
    : 1;
  const baseInstallPrice = Math.round(
    baseInstallBeforePremium * trenchDepthPriceMultiplier * highRatePriceMultiplier,
  );
  const priceBeforeWarranty = baseInstallPrice + productSurcharge;
  const warrantyAdder = Math.round(priceBeforeWarranty * (Number(warrantyConfig.priceAdderPct) || 0));
  const calculatedPrice = priceBeforeWarranty + warrantyAdder;
  const customPrice = positiveFiniteNumber(options.customPriceOverride);
  const price = warrantyQuoteRequired
    ? null
    : (customPrice !== null ? Math.round(customPrice) : calculatedPrice);
  const finalManualReviewReasons = customPrice !== null
    ? uniqueList([...manualReviewReasons, 'product_manual_override_used'])
    : uniqueList(manualReviewReasons);

  const trenchingDurationFields = require('./service-duration').durationMetadataFields(
    require('./service-duration')._internals.trenchingOnSiteMinutes({ dirtLF: measurements.dirtLF, concreteLF: measurements.concreteLF }),
  );

  return {
    ...baseResult,
    ...trenchingDurationFields,
    dirtFinishedGallons: roundMoney(dirtFinishedGallons),
    concreteFinishedGallons: roundMoney(concreteFinishedGallons),
    concreteVolumePadGallons: roundMoney(concreteVolumePadGallons),
    finishedGallons: roundMoney(finishedGallons),
    productOz: roundMoney(productOz),
    chemicalCostPerOz: roundMoney(chemicalCostPerOz),
    allocatedChemicalCost: roundMoney(allocatedChemicalCost),
    includedChemicalCost: roundMoney(includedChemicalCost),
    chemicalPremiumCost: roundMoney(chemicalPremiumCost),
    productSurcharge,
    chemicalCostPerLF: roundMoney(chemicalCostPerLF),
    containersRequired,
    baseInstallBeforePremium,
    trenchDepthPriceMultiplier: roundMoney(trenchDepthPriceMultiplier),
    highRatePriceMultiplier: roundMoney(highRatePriceMultiplier),
    baseInstallPrice,
    warrantyAdder,
    priceBeforeWarranty,
    price,
    quoteRequired: warrantyQuoteRequired,
    manualReviewReasons: finalManualReviewReasons,
    ...trenchingRenewalMeta(cfg, renewalReplay, warrantyQuoteRequired),
  };
}

const BORACARE_TREATMENT_TYPES = new Set(['curative', 'preventative']);
const BORACARE_ATTIC_HEIGHTS = new Set(['standard', 'tall']);
const BORACARE_ATTIC_DIFFICULTIES = new Set(['standard', 'difficult']);

function normalizeBoraCareEnum(raw, allowed, fallback, warningCode, warnings, manualReviewReasons) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const norm = String(raw).trim().toLowerCase();
  if (allowed.has(norm)) return norm;
  warnings.push(warningCode);
  manualReviewReasons.push(warningCode);
  return fallback;
}

function normalizeBoraCareAtticV2Options(options = {}) {
  const k = allowedPricerKnobs(options);
  const warnings = [];
  const manualReviewReasons = [];
  const treatmentType = normalizeBoraCareEnum(
    options.treatmentType ?? k?.treatmentType,
    BORACARE_TREATMENT_TYPES,
    'curative',
    'invalid_boracare_treatment_type_defaulted',
    warnings,
    manualReviewReasons,
  );
  const atticHeight = normalizeBoraCareEnum(
    options.atticHeight ?? k?.atticHeight,
    BORACARE_ATTIC_HEIGHTS,
    'standard',
    'invalid_boracare_attic_height_defaulted',
    warnings,
    manualReviewReasons,
  );
  const atticDifficulty = normalizeBoraCareEnum(
    options.atticDifficulty ?? k?.atticDifficulty,
    BORACARE_ATTIC_DIFFICULTIES,
    'standard',
    'invalid_boracare_attic_difficulty_defaulted',
    warnings,
    manualReviewReasons,
  );
  return { treatmentType, atticHeight, atticDifficulty, warnings, manualReviewReasons };
}

function boraCareRenewalOffer(knobs) {
  return resolveTermiteTreatmentRenewalOffer(knobs, SPECIALTY.boraCare.optInRenewalGated || 249);
}

function resolveBoraCareBasis(options) {
  const k = allowedPricerKnobs(options);
  const pick = (key, live, allowZero = false) => {
    const v = k ? Number(k[key]) : NaN;
    return Number.isFinite(v) && (allowZero ? v >= 0 : v > 0) ? v : live;
  };
  const v2Defaults = SPECIALTY.boraCare.atticV2;
  // Replay knobs win over the live gate: a pre-gate quote stamped without atticV2
  // replays on the legacy formula even after GATE_BORACARE_ATTIC_V2 is flipped on,
  // and a V2 quote replays on V2 even if the gate is flipped off. Direct callers
  // (including public-ranges.js) resolve the live gate when atticV2 is not explicit.
  const atticV2 = k
    ? k.atticV2 === true
    : (typeof options?.atticV2 === 'boolean'
      ? options.atticV2
      : require('../../config/feature-gates').boraCareAtticV2Live?.() === true);
  const renewalOffer = boraCareRenewalOffer(k);
  const base = {
    galCost: pick('galCost', SPECIALTY.boraCare.galCost),
    coverage: pick('coverage', SPECIALTY.boraCare.coverage),
    equipCost: pick('equipCost', SPECIALTY.boraCare.equipCost, true),
    marginDivisor: pick('marginDivisor', SPECIALTY.boraCare.marginDivisor),
    minJobPrice: pick('minJobPrice', SPECIALTY.boraCare.minJobPrice, true),
    surfaceLaborSqFtPerHour: pick('surfaceLaborSqFtPerHour', SPECIALTY.boraCare.surfaceLaborSqFtPerHour),
    laborRate: pick('laborRate', GLOBAL.LABOR_RATE),
    annualRenewalOptIn: Boolean(renewalOffer),
    ...(renewalOffer ? { annualRenewalPrice: renewalOffer.annualPrice } : {}),
  };
  if (!atticV2) return base;
  return {
    ...base,
    atticV2: true,
    finishedSqFtPerGal: pick('finishedSqFtPerGal', v2Defaults.finishedSqFtPerGal),
    woodMultiplierStandard: pick('woodMultiplierStandard', v2Defaults.woodMultiplierStandard),
    woodMultiplierTall: pick('woodMultiplierTall', v2Defaults.woodMultiplierTall),
    solutionPartsCurative: pick('solutionPartsCurative', v2Defaults.solutionPartsCurative),
    solutionPartsPreventative: pick('solutionPartsPreventative', v2Defaults.solutionPartsPreventative),
    difficultyLaborMultiplier: pick('difficultyLaborMultiplier', v2Defaults.difficultyLaborMultiplier),
    tankSizeGal: pick('tankSizeGal', v2Defaults.tankSizeGal),
    baseTankCount: pick('baseTankCount', v2Defaults.baseTankCount, true),
    refillHrsPerTank: pick('refillHrsPerTank', v2Defaults.refillHrsPerTank, true),
    maxLaborHrsStandard: pick('maxLaborHrsStandard', v2Defaults.maxLaborHrsStandard),
    maxLaborHrsMultiDay: pick('maxLaborHrsMultiDay', v2Defaults.maxLaborHrsMultiDay),
  };
}

function isDirectRawWoodInput(input, options, measurement) {
  if (measurement?.source === 'property_alias') return true;
  if (options && typeof options === 'object') {
    const m = options.measurements && typeof options.measurements === 'object' ? options.measurements : null;
    const hasFloorOpt = hasValue(options.atticSqFt) || hasValue(options.atticAreaSqFt)
      || hasValue(m?.atticSqFt) || hasValue(m?.atticAreaSqFt);
    const hasRawWoodOpt = hasValue(options.rawWoodSqFt) || hasValue(options.woodTreatmentSqFt)
      || hasValue(m?.rawWoodSqFt) || hasValue(m?.woodTreatmentSqFt);
    if (!hasFloorOpt && hasRawWoodOpt) return true;
  }
  return false;
}

function computeBoraCareV2Metrics({ atticSqFt, surfaceSqFt, totalSqFt, surfaceOnly, directWoodSurface, basis, v2Opts }) {
  const woodMultiplier = directWoodSurface
    ? 1
    : (v2Opts.atticHeight === 'tall'
      ? basis.woodMultiplierTall
      : basis.woodMultiplierStandard);
  const solutionParts = v2Opts.treatmentType === 'preventative'
    ? basis.solutionPartsPreventative
    : basis.solutionPartsCurative;
  const difficultyMultiplier = !surfaceOnly && v2Opts.atticDifficulty === 'difficult'
    ? basis.difficultyLaborMultiplier
    : 1;
  const atticWoodSqFt = atticSqFt > 0 ? atticSqFt * woodMultiplier : 0;
  const surfaceWoodSqFt = surfaceSqFt > 0 ? surfaceSqFt : 0;
  const rawWoodSurfaceSqFt = atticWoodSqFt + surfaceWoodSqFt;
  const woodSurfaceSqFt = Math.round(rawWoodSurfaceSqFt);
  const rawFinishedGallons = rawWoodSurfaceSqFt / basis.finishedSqFtPerGal;
  const finishedGallons = Math.round(rawFinishedGallons * 100) / 100;
  const gallonsFloor = surfaceOnly ? 1 : 3;
  const gallons = Math.max(gallonsFloor, Math.ceil(rawFinishedGallons / solutionParts));
  const isMultiDay = totalSqFt > 4500;
  let laborHrs;
  if (surfaceOnly) {
    laborHrs = Math.min(6, totalSqFt / basis.surfaceLaborSqFtPerHour);
  } else {
    const baseAtticHrs = isMultiDay
      ? Math.max(6, 1.5 + totalSqFt / 800)
      : Math.max(2, 1.5 + totalSqFt / 1000);
    const extraTankRefills = Math.max(0, Math.ceil(rawFinishedGallons / basis.tankSizeGal) - basis.baseTankCount);
    const refillHrs = extraTankRefills * basis.refillHrsPerTank;
    const cap = isMultiDay ? basis.maxLaborHrsMultiDay : basis.maxLaborHrsStandard;
    laborHrs = Math.min(cap, (baseAtticHrs + refillHrs) * difficultyMultiplier);
  }
  const materialCost = roundMoney(gallons * basis.galCost);
  const cost = materialCost + laborHrs * basis.laborRate + basis.equipCost;
  const rawPrice = Math.round(cost / basis.marginDivisor);
  return {
    gallons,
    materialCost,
    laborHrs,
    isMultiDay,
    cost,
    rawPrice,
    woodSurfaceSqFt,
    finishedGallons,
    stampedKnobs: {
      ...basis,
      treatmentType: v2Opts.treatmentType,
      atticHeight: v2Opts.atticHeight,
      atticDifficulty: v2Opts.atticDifficulty,
    },
  };
}

function finalizeBoraCarePrice(options, { atticSqFt, surfaceSqFt, surfaceOnly, basis, rawPrice }) {
  const k = allowedPricerKnobs(options);
  const pinned = k ? Number(k.pinnedPrice) : NaN;
  const hasScope = k && (k.pinnedAtticSqFt !== undefined || k.pinnedSurfaceSqFt !== undefined);
  if (Number.isFinite(pinned) && pinned > 0 && hasScope) {
    const atticMatch = (k.pinnedAtticSqFt ?? 0) === (atticSqFt ?? 0);
    const surfaceMatch = (k.pinnedSurfaceSqFt ?? 0) === (surfaceSqFt ?? 0);
    if (atticMatch && surfaceMatch) {
      const price = Math.round(pinned * 100) / 100;
      return {
        price,
        pricingKnobs: { ...basis, pinnedPrice: price, pinnedAtticSqFt: atticSqFt, pinnedSurfaceSqFt: surfaceSqFt },
      };
    }
  }
  return {
    price: surfaceOnly ? Math.max(basis.minJobPrice, rawPrice) : rawPrice,
    pricingKnobs: basis,
  };
}

function priceBoraCare(input, options = {}) {
  const measurement = resolveBoraCareSqFt(input, options);
  const surface = resolveBoraCareSurfaceSqFt(input, options);
  const basis = resolveBoraCareBasis(options);
  const v2Opts = basis.atticV2 ? normalizeBoraCareAtticV2Options(options) : null;

  const hasAttic = measurement.value !== null;
  const hasSurface = surface.surfaceSqFt > 0;
  // Attic input was provided (valid or invalid) when the resolver landed on a
  // source other than the synthetic 'missing'. An invalid property value also
  // resolves to source 'missing', so check the review reasons to tell a truly
  // absent attic apart from a rejected one — only the former may be suppressed.
  const atticInvalid = measurement.manualReviewReasons.includes('invalid_boracare_attic_sqft')
    || measurement.warnings.includes('invalid_boracare_attic_sqft');
  const atticTrulyMissing = measurement.source === 'missing' && !atticInvalid;
  // When surface treatment covers the job, a missing attic measurement is
  // expected and must not be surfaced as noise — but a rejected attic value
  // still needs review.
  const suppressAtticGaps = hasSurface && atticTrulyMissing;

  const warnings = [...surface.warnings, ...(v2Opts ? v2Opts.warnings : [])];
  const manualReviewReasons = [...(v2Opts ? v2Opts.manualReviewReasons : [])];
  if (!suppressAtticGaps) {
    warnings.push(...measurement.warnings);
    manualReviewReasons.push(...measurement.manualReviewReasons);
  }
  if (surface.invalid) manualReviewReasons.push('invalid_boracare_surface_linear_ft');
  if (surface.heightInvalid) manualReviewReasons.push('invalid_boracare_surface_height_defaulted');

  const requiresMeasurement = !hasAttic && !hasSurface;
  const requiresManualReview = surface.invalid
    || surface.heightInvalid
    || (v2Opts ? v2Opts.manualReviewReasons.length > 0 : false)
    || (!suppressAtticGaps && measurement.requiresManualReview);

  const atticSqFt = hasAttic ? measurement.value : null;
  const surfaceSqFt = hasSurface ? surface.surfaceSqFt : null;
  const totalSqFt = (hasAttic ? measurement.value : 0) + (hasSurface ? surface.surfaceSqFt : 0);

  const baseResult = {
    service: 'bora_care',
    atticSqFt,
    atticSqFtSource: measurement.source,
    atticSqFtWasManualOverride: measurement.wasManualOverride,
    surfaceLinearFt: surface.surfaceLinearFt,
    surfaceHeightFt: surface.surfaceHeightFt,
    surfaceSqFt,
    totalSqFt: requiresMeasurement ? null : totalSqFt,
    ...(v2Opts ? {
      treatmentType: v2Opts.treatmentType,
      atticHeight: v2Opts.atticHeight,
      atticDifficulty: v2Opts.atticDifficulty,
    } : {}),
    measurements: {
      atticSqFt: measurementObject(atticSqFt, measurement.source),
      surfaceLinearFt: measurementObject(surface.surfaceLinearFt, surface.source),
      surfaceSqFt: measurementObject(surfaceSqFt, surface.source),
      totalSqFt: measurementObject(requiresMeasurement ? null : totalSqFt, hasSurface ? 'computed_attic_plus_surface' : measurement.source),
    },
    measurementWarnings: uniqueList(warnings),
    requiresMeasurement,
    requiresManualReview,
    manualReviewReasons: uniqueList(manualReviewReasons),
    inputSourceSummary: {
      atticSqFt: measurement.source,
      surfaceLinearFt: surface.source,
    },
  };

  if (requiresMeasurement) {
    return {
      ...baseResult,
      gallons: null,
      laborHrs: null,
      isMultiDay: false,
      cost: null,
      price: null,
      quoteRequired: true,
    };
  }

  // A surface-only job (linear-ft spray, no attic/raw-wood input) has none of
  // the attic-access overhead the floors were built for, so it prices on actual
  // gallons + actual labor and is floored at minJobPrice instead. Attic jobs
  // (attic-only or attic+surface) keep the proven 3-gallon / 2-hour floors.
  const surfaceOnly = !hasAttic;
  if (basis.atticV2) {
    const directWoodSurface = isDirectRawWoodInput(input, options, measurement);
    const v2 = computeBoraCareV2Metrics({ atticSqFt: atticSqFt || 0, surfaceSqFt: surfaceSqFt || 0, totalSqFt, surfaceOnly, directWoodSurface, basis, v2Opts });
    const { price, pricingKnobs } = finalizeBoraCarePrice(options, { atticSqFt, surfaceSqFt, surfaceOnly, basis: v2.stampedKnobs, rawPrice: v2.rawPrice });
    return {
      ...baseResult,
      woodSurfaceSqFt: v2.woodSurfaceSqFt,
      finishedGallons: v2.finishedGallons,
      gallons: v2.gallons,
      materialCost: v2.materialCost,
      laborHrs: Math.round(v2.laborHrs * 10) / 10,
      estimatedOnSiteMinutes: require('./service-duration')._internals.boraCareOnSiteMinutes({ gallons: v2.gallons, laborHrs: v2.laborHrs }),
      isMultiDay: v2.isMultiDay,
      cost: Math.round(v2.cost),
      price,
      quoteRequired: false,
      annualRenewalOffer: boraCareRenewalOffer(pricingKnobs),
      pricingKnobs,
    };
  }

  const gallonsFloor = surfaceOnly ? 1 : 3;
  const gallons = Math.max(gallonsFloor, Math.ceil(totalSqFt / basis.coverage));
  const isMultiDay = totalSqFt > 4500;
  const laborHrs = isMultiDay
    ? Math.min(10, Math.max(6, 1.5 + totalSqFt / 800))
    : surfaceOnly
      ? Math.min(6, totalSqFt / basis.surfaceLaborSqFtPerHour)
      : Math.min(6, Math.max(2, 1.5 + totalSqFt / 1000));
  const materialCost = roundMoney(gallons * basis.galCost);
  const cost = materialCost + laborHrs * basis.laborRate + basis.equipCost;
  const rawPrice = Math.round(cost / basis.marginDivisor);
  const { price, pricingKnobs } = finalizeBoraCarePrice(options, { atticSqFt, surfaceSqFt, surfaceOnly, basis, rawPrice });

  return {
    ...baseResult,
    gallons,
    materialCost,
    laborHrs: Math.round(laborHrs * 10) / 10,
    estimatedOnSiteMinutes: require('./service-duration')._internals.boraCareOnSiteMinutes({ gallons, laborHrs }),
    isMultiDay,
    cost: Math.round(cost),
    price,
    quoteRequired: false,
    annualRenewalOffer: boraCareRenewalOffer(pricingKnobs),
    pricingKnobs,
  };
}

const DEFAULT_PRE_SLAB_LARGE_RULES = Object.freeze({
  thresholdSqFt: 5000,
  rigSqFtPerHourAboveThreshold: 2200,
  maxHours: 16,
  minRatePerSqFtAboveThreshold: 0.12,
  warrantyBaseSqFt: 2500,
  warrantyExtraPer1000SqFt: 50,
});

function computePreSlabLaborHours(sqFt, laborCfg, largeCfg, preSlabLargeRules) {
  const minHours = laborCfg.minHours || 1;
  const baseHours = laborCfg.baseHours || 0.5;
  const perSqFt = laborCfg.hoursPerSqFt || (1 / 1500);
  if (preSlabLargeRules && sqFt > largeCfg.thresholdSqFt) {
    const hrsAtThreshold = baseHours + largeCfg.thresholdSqFt * perSqFt;
    const raw = hrsAtThreshold + (sqFt - largeCfg.thresholdSqFt) / largeCfg.rigSqFtPerHourAboveThreshold;
    return Math.min(largeCfg.maxHours, Math.max(minHours, raw));
  }
  return Math.min(laborCfg.maxHours || 5, Math.max(minHours, baseHours + sqFt * perSqFt));
}

function resolvePreSlabExtendedWarrantyPrice(selected, sqFt, cfg, largeCfg, preSlabLargeRules) {
  if (!selected) return 0;
  if (!preSlabLargeRules || sqFt === null || sqFt <= largeCfg.warrantyBaseSqFt) {
    return cfg.warrantyExtended;
  }
  return cfg.warrantyExtended + Math.ceil((sqFt - largeCfg.warrantyBaseSqFt) / 1000) * largeCfg.warrantyExtraPer1000SqFt;
}

function computePreSlabLargeFloors(slabSqFt, largeCfg, preSlabLargeRules, options, volumeDiscountMultiplier) {
  options = sanitizePricerOptions('preSlab', options);
  if (!preSlabLargeRules || slabSqFt <= largeCfg.thresholdSqFt) {
    return { beforeVolume: 0, afterVolume: 0 };
  }
  const baseFloor = Math.round(slabSqFt * largeCfg.minRatePerSqFtAboveThreshold);
  return {
    beforeVolume: hasValue(options.customFloorBeforeVolumeDiscount) ? 0 : baseFloor,
    afterVolume: hasValue(options.customFloorAfterVolumeDiscount) ? 0 : Math.round(baseFloor * volumeDiscountMultiplier),
  };
}

function resolvePreSlabLargeRulesMeta(options, measurement, largeCfg) {
  const preSlabLargeRules = typeof options.preSlabLargeRules === 'boolean'
    ? options.preSlabLargeRules
    : Boolean(require('../../config/feature-gates').preSlabLargeRulesLive?.());
  const largeSlabAdvisory = measurement.value !== null && measurement.value > largeCfg.thresholdSqFt
    ? ['Large slab (>5,000 sq ft): verify footings, penetrations, pour count, final exterior perimeter, and commercial warranty terms.']
    : [];
  return { preSlabLargeRules, largeSlabAdvisory };
}

function pricePreSlabTermiticide(input, options = {}) {
  options = sanitizePreSlabOptions(options);

  const cfg = SPECIALTY.preSlabTermiticide;
  const productResolution = normalizePreSlabTermiticideProduct(options.productKey, {
    legacyPayload: !!options.legacyPayload,
  });
  const product = cfg.products[productResolution.productKey] || cfg.products[cfg.defaultProductKey];
  const measurement = resolvePreSlabSqFt(input, options);
  const volumeResolution = normalizePreSlabVolumeDiscount(options.volumeDiscount || 'none');
  let warrantyResolution = normalizePreSlabWarranty(
    hasValue(options.warranty)
      ? options.warranty
      : (hasValue(options.warrantyTier) ? options.warrantyTier : options.preslabWarranty)
  );
  const volumeDiscountMultiplier = cfg.volumeDiscounts[volumeResolution.volumeDiscount] || 1.0;
  const jobContextResolution = normalizePreSlabJobContext(options.jobContext || options.preSlabJobContext, volumeResolution.volumeDiscount);
  const productOzPer10SqFt = optionPositiveNumber(options, 'customProductOzPer10SqFt', product.productOzPer10SqFt);
  const containerCost = optionPositiveNumber(options, 'customContainerCost', product.containerCost);
  const containerOz = optionPositiveNumber(options, 'customContainerOz', product.containerOz);
  const laborCfg = cfg.labor || {};
  const largeCfg = Object.assign({}, DEFAULT_PRE_SLAB_LARGE_RULES, cfg.largeSlabRules);
  const { preSlabLargeRules, largeSlabAdvisory } = resolvePreSlabLargeRulesMeta(options, measurement, largeCfg);
  const warrantyExtendedSelected = !!(
    options.includeWarrantyExtended ||
    options.warrantyExtended ||
    warrantyResolution.warrantyTier === 'extended'
  );
  if (warrantyExtendedSelected && warrantyResolution.warrantyTier !== 'extended') {
    warrantyResolution = {
      ...warrantyResolution,
      warrantyTier: 'extended',
      warrantyLabel: 'Extended 5-yr warranty',
    };
  }
  const warrantyExtendedPrice = resolvePreSlabExtendedWarrantyPrice(
    warrantyExtendedSelected,
    measurement.value,
    cfg,
    largeCfg,
    preSlabLargeRules,
  );
  const warrantyAdder = warrantyExtendedPrice;
  const labelConfirmed = labelCheckCounts(options, productResolution.productKey, product);
  const requiresLabelConfirmation = product.requiresLabelConfirmation === true;
  const labelManualReviewReasons = requiresLabelConfirmation && !labelConfirmed
    ? ['pre_slab_label_confirmation_required']
    : [];
  const warningList = uniqueList([
    ...(product.warnings || []),
    ...measurement.warnings,
    ...volumeResolution.warnings,
    ...productResolution.warnings,
    ...warrantyResolution.warnings,
    ...jobContextResolution.warnings,
    ...largeSlabAdvisory,
  ]);
  const manualReviewReasons = uniqueList([
    ...measurement.manualReviewReasons,
    ...volumeResolution.warnings,
    ...productResolution.manualReviewReasons,
    ...warrantyResolution.warnings,
    ...jobContextResolution.warnings,
    ...labelManualReviewReasons,
  ]);
  const contextualMinimum = measurement.value === null
    ? lookupPreSlabMinimum(0, jobContextResolution.jobContext)
    : lookupPreSlabMinimum(measurement.value, jobContextResolution.jobContext);
  const floorBeforeVolumeDiscount = optionNonNegativeNumber(
    options,
    'customFloorBeforeVolumeDiscount',
    contextualMinimum.floor,
  );
  const floorAfterVolumeDiscount = optionNonNegativeNumber(
    options,
    'customFloorAfterVolumeDiscount',
    contextualMinimum.floor,
  );
  const volumeTierApplied = volumeResolution.volumeDiscount !== 'none' && volumeDiscountMultiplier < 1;
  const baseResult = {
    service: 'pre_slab_termiticide',
    legacyService: productResolution.productKey === 'termidor_sc' ? 'pre_slab_termidor' : null,
    // Builder volume tiers (5+ / 10+) already carry a negotiated volume discount;
    // block manual/custom discounts from stacking on top of the volume tier.
    ...(volumeTierApplied ? { discountable: false, discountEligible: false, nonDiscountable: true } : {}),
    productKey: productResolution.productKey,
    requestedProductKey: productResolution.requestedProductKey,
    productLabel: product.label,
    activeIngredient: product.activeIngredient,
    chemistryType: product.chemistryType,
    positioning: product.positioning,
    slabSqFt: measurement.value,
    slabSqFtSource: measurement.source,
    slabSqFtWasManualOverride: measurement.wasManualOverride,
    productOzPer10SqFt,
    productOz: null,
    units: null,
    bottles: null,
    containersRequired: null,
    containerOz,
    containerCost,
    chemicalCostPerOz: roundMoney(containerCost / containerOz),
    allocatedProductCost: null,
    productCost: null,
    fullContainerProductCost: null,
    laborHrs: null,
    laborCost: null,
    equipCost: cfg.equipCost,
    complianceAdminCost: cfg.complianceAdminCost || 0,
    driveCost: null,
    includeDriveCost: cfg.includeDriveCostByContext?.[jobContextResolution.jobContext] === true,
    cost: null,
    marginDivisor: product.marginDivisor,
    targetMargin: 1 - product.marginDivisor,
    rawPrice: null,
    usageStepSqFt: Number(cfg.usageStepSqFt) > 0 ? Number(cfg.usageStepSqFt) : 0,
    usageStepPricedSqFt: null,
    usageStepPrice: null,
    jobContext: jobContextResolution.jobContext,
    preSlabJobContext: jobContextResolution.jobContext,
    requestedJobContext: jobContextResolution.requestedJobContext,
    contextualFloor: contextualMinimum.floor,
    contextualMinimumBasis: contextualMinimum.basis,
    floorBeforeVolumeDiscount,
    floorAfterVolumeDiscount,
    preSlabLargeRules: !!preSlabLargeRules,
    largeSlabFloorApplied: false,
    priceBeforeVolumeDiscount: null,
    volumeDiscount: volumeResolution.volumeDiscount,
    requestedVolumeDiscount: volumeResolution.requestedVolumeDiscount,
    volumeDiscountMultiplier,
    volumeDiscountWarnings: volumeResolution.warnings,
    priceAfterVolumeDiscount: null,
    treatmentPrice: null,
    price: null,
    warrantyTier: warrantyResolution.warrantyTier,
    requestedWarrantyTier: warrantyResolution.requestedWarrantyTier,
    warrantyLabel: warrantyResolution.warrantyLabel,
    warrantyAdder,
    warrantyAdd: warrantyAdder,
    warrantyExtendedSelected,
    warrantyExtendedPrice,
    warrantyStatus: warrantyExtendedSelected ? 'Extended 5-year warranty' : 'No extended warranty selected',
    addOns: warrantyExtendedSelected
      ? [{
          code: 'pre_slab_extended_warranty',
          label: 'Extended warranty',
          price: warrantyExtendedPrice,
        }]
      : [],
    labelConfirmed,
    requiresLabelConfirmation,
    certificateOfComplianceRequired: true,
    requiresCertificateOfCompliance: true,
    warnings: warningList,
    measurementWarnings: uniqueList([
      ...measurement.warnings,
      ...volumeResolution.warnings,
      ...productResolution.warnings,
      ...jobContextResolution.warnings,
    ]),
    requiresMeasurement: measurement.requiresMeasurement,
    requiresManualReview: measurement.requiresManualReview ||
      volumeResolution.warnings.length > 0 ||
      productResolution.requiresManualReview ||
      jobContextResolution.warnings.length > 0 ||
      labelManualReviewReasons.length > 0,
    manualReviewReasons,
    measurements: {
      slabSqFt: measurementObject(measurement.value, measurement.source),
    },
    inputSourceSummary: {
      slabSqFt: measurement.source,
    },
  };

  if (measurement.value === null) {
    return {
      ...baseResult,
      quoteRequired: true,
    };
  }

  const slabSqFt = measurement.value;
  const chemicalCostPerOz = containerCost / containerOz;
  const complianceAdminCost = Number(cfg.complianceAdminCost || 0);
  const includeDriveCost = cfg.includeDriveCostByContext?.[jobContextResolution.jobContext] === true;
  // One cost-plus evaluator for both the actual slab and the usage-step
  // bucket, so the step can never drift from the real formula.
  const costPlusAt = (sqFt) => {
    const oz = sqFt / 10 * productOzPer10SqFt;
    const hrs = computePreSlabLaborHours(sqFt, laborCfg, largeCfg, preSlabLargeRules);
    const drive = includeDriveCost ? GLOBAL.LABOR_RATE * GLOBAL.DRIVE_TIME / 60 : 0;
    const totalCost = oz * chemicalCostPerOz + hrs * GLOBAL.LABOR_RATE + cfg.equipCost + complianceAdminCost + drive;
    return { oz, hrs, drive, totalCost, price: Math.round(totalCost / product.marginDivisor) };
  };
  const actual = costPlusAt(slabSqFt);
  const productOz = actual.oz;
  const units = Math.max(1, Math.ceil(productOz / containerOz));
  const allocatedProductCost = productOz * chemicalCostPerOz;
  const fullContainerProductCost = units * containerCost;
  const laborHrs = actual.hrs;
  const laborCost = laborHrs * GLOBAL.LABOR_RATE;
  const driveCost = actual.drive;
  const cost = actual.totalCost;
  const rawPrice = actual.price;
  // Usage-step (owner decision 2026-07-10): the list price floors at the
  // cost-plus of the slab rounded UP to the next usageStepSqFt sq ft, so
  // price climbs with product usage instead of flat-lining across the wide
  // contextual-minimum buckets (and keeps stepping past the last bucket —
  // no table cap). Reported quantities (productOz/units/cost fields) stay
  // actual-usage. Volume discounts still apply to the stepped price; the
  // static contextual floor remains the absolute post-discount minimum.
  const usageStepSqFt = Number(cfg.usageStepSqFt) > 0 ? Number(cfg.usageStepSqFt) : 0;
  const usageStepPricedSqFt = usageStepSqFt > 0 ? Math.ceil(slabSqFt / usageStepSqFt) * usageStepSqFt : null;
  const usageStepPrice = usageStepPricedSqFt !== null && usageStepPricedSqFt !== slabSqFt
    ? costPlusAt(usageStepPricedSqFt).price
    : rawPrice;
  const largeFloors = computePreSlabLargeFloors(slabSqFt, largeCfg, preSlabLargeRules, options, volumeDiscountMultiplier);
  const preVolMax = Math.max(rawPrice, usageStepPrice, floorBeforeVolumeDiscount);
  const priceBeforeVolumeDiscount = Math.max(preVolMax, largeFloors.beforeVolume);
  const priceAfterVolumeDiscount = Math.max(
    Math.round(priceBeforeVolumeDiscount * volumeDiscountMultiplier),
    floorAfterVolumeDiscount,
    largeFloors.afterVolume,
  );
  const largeSlabFloorApplied = largeFloors.beforeVolume > preVolMax;
  const price = priceAfterVolumeDiscount + warrantyExtendedPrice;

  return {
    ...baseResult,
    productOz: roundMoney(productOz),
    units,
    bottles: units,
    containersRequired: units,
    chemicalCostPerOz: roundMoney(chemicalCostPerOz),
    allocatedProductCost: roundMoney(allocatedProductCost),
    productCost: roundMoney(allocatedProductCost),
    fullContainerProductCost: roundMoney(fullContainerProductCost),
    laborHrs: roundMoney(laborHrs),
    // Read-only calibrated duration by treated slabSqFt (never mutates laborCost or customer price).
    estimatedOnSiteMinutes: require('./service-duration')._internals.preSlabOnSiteMinutes({ slabSqFt, laborHrs }),
    laborCost: roundMoney(laborCost),
    complianceAdminCost: roundMoney(complianceAdminCost),
    driveCost: roundMoney(driveCost),
    cost: roundMoney(cost),
    rawPrice,
    usageStepSqFt,
    usageStepPricedSqFt,
    usageStepPrice,
    largeSlabFloorApplied,
    priceBeforeVolumeDiscount,
    priceAfterVolumeDiscount,
    treatmentPrice: priceAfterVolumeDiscount,
    price,
    quoteRequired: false,
  };
}

function pricePreSlabTermidor(input, volumeDiscount = 'none', extraOptions = {}) {
  let options = extraOptions || {};
  let discountInput = volumeDiscount;
  if (volumeDiscount && typeof volumeDiscount === 'object') {
    options = volumeDiscount;
    discountInput = options.volumeDiscount || 'none';
  } else if (extraOptions && typeof extraOptions === 'object' && hasValue(extraOptions.volumeDiscount)) {
    discountInput = extraOptions.volumeDiscount;
  }

  const productKey = options.productKey || 'termidor_sc';
  // A legacy payload never asked for a label check, so it defaults to one, for fipronil only. Nobody made that default for the
  // Crosscheck Plus bottle: a bifenthrin legacy quote counts its check only when the caller confirms it, with the bottle mark
  // (options.labelBottle passes through as sent), as every other path does.
  const bifenthrin = BIFENTHRIN_TERMITICIDE_KEYS.has(normalizePreSlabTermiticideProduct(productKey, { legacyPayload: true }).productKey);
  return pricePreSlabTermiticide(input, {
    ...options,
    legacyPayload: true,
    productKey,
    volumeDiscount: discountInput,
    labelConfirmed: hasValue(options.labelConfirmed) ? options.labelConfirmed : !bifenthrin,
  });
}

function priceCommercialGermanRoach(property = {}, options = {}) {
  const rawSqFt = [
    options.sqFt,
    property.homeSqFt,
    property.buildingSqFt,
    property.footprint,
    property.footprintSqFt,
  ].map(Number).find((n) => Number.isFinite(n) && n > 0) || 0;
  const sqFt = Math.round(rawSqFt);
  const buildingMeasured = options.buildingSizeMeasured !== undefined
    ? options.buildingSizeMeasured !== false
    : property.buildingSizeMeasured !== false;
  const commercialBase = {
    propertyType: 'commercial',
    isCommercial: true,
    discountable: false,
    excludeFromPctDiscount: true,
    taxable: true,
    taxCategory: 'nonresidential_pest_control',
  };
  if (sqFt <= 0 || !buildingMeasured) {
    return {
      ...commercialBase,
      service: 'german_roach',
      label: 'Commercial German Roach Cleanout — Custom Quote',
      price: null,
      total: null,
      visits: 4,
      commercialPricingMode: 'manual_quote',
      requiresMonthlyPestPlan: true,
      quoteRequired: true,
      requiresMeasurement: sqFt <= 0 || !buildingMeasured,
      requiresCustomQuote: true,
      customQuoteReason: 'Commercial German roach cleanout requires verified building square footage',
      warnings: ['Requires verified building sq ft and an active monthly commercial pest plan.'],
    };
  }
  if (sqFt > 10000) {
    return {
      ...commercialBase,
      service: 'german_roach',
      label: 'Commercial German Roach Cleanout — Custom Quote',
      price: null,
      total: null,
      visits: 4,
      commercialPricingMode: 'manual_quote',
      requiresMonthlyPestPlan: true,
      quoteRequired: true,
      requiresCustomQuote: true,
      customQuoteReason: 'Commercial German roach cleanout over 10,000 sq ft requires a custom quote',
      warnings: ['Requires an active monthly commercial pest plan.'],
    };
  }
  const extraSteps = sqFt > 2500 ? Math.ceil((sqFt - 2500) / 1500) : 0;
  const price = 650 + extraSteps * 100;
  if (!options.hasActiveCommercialPestPlan) {
    return {
      ...commercialBase,
      service: 'german_roach',
      label: 'Commercial German Roach Cleanout — Staff Review Required',
      price: null,
      total: null,
      estimatedPrice: price,
      visits: 4,
      sqFt,
      commercialPricingMode: 'manual_quote',
      requiresMonthlyPestPlan: true,
      requiresManualReview: true,
      manualReviewReasons: ['commercial_german_roach_requires_monthly_pest_plan'],
      quoteRequired: true,
      requiresCustomQuote: true,
      customQuoteReason: 'commercial_german_roach_requires_monthly_pest_plan',
      warnings: ['Requires an active or bundled monthly commercial pest plan before acceptance.'],
    };
  }
  return {
    ...commercialBase,
    service: 'german_roach',
    label: 'Commercial German Roach Cleanout — 4 Visit Kitchen Program',
    price,
    total: price,
    visits: 4,
    sqFt,
    commercialPricingMode: 'auto_estimate',
    requiresMonthlyPestPlan: true,
    noRecurringDiscount: true,
    setupCharge: 0,
    quoteRequired: false,
    warnings: ['Requires an active monthly commercial pest plan.'],
  };
}

function replayLegacyStandaloneFireAntRow(area, legacyPriceReplay, addonCfg, catalogServiceKey, history) {
  const limitVerdict = areaAddOnLimitVerdict('fire_ant_yard', history);
  if (limitVerdict) {
    return {
      service: 'area_addon_fire_ant_yard',
      addOnKey: 'fire_ant_yard',
      catalogServiceKey,
      name: addonCfg.name || 'Fire Ant Yard Treatment',
      label: 'Fire Ant Yard Treatment — Staff Review Required',
      areaSqFt: area,
      price: null,
      discountable: false,
      detail: limitVerdict.detail,
      requiresManualReview: true,
      manualReviewReasons: [limitVerdict.reason],
      quoteRequired: true,
      requiresCustomQuote: true,
      customQuoteReason: limitVerdict.reason,
      ...(limitVerdict.nextAllowedOn ? { limit: { count: limitVerdict.count, max: limitVerdict.max, lastAppliedOn: limitVerdict.lastAppliedOn, nextAllowedOn: limitVerdict.nextAllowedOn } } : {}),
      warnings: [limitVerdict.detail],
    };
  }
    const onSiteMinutes = Math.ceil(Number(addonCfg.setupMin ?? 6) + 15 + (area / 1000) * Number(addonCfg.minPer1000 ?? 2.5));
    return {
      service: 'area_addon_fire_ant_yard',
      addOnKey: 'fire_ant_yard',
      catalogServiceKey,
      name: addonCfg.name || 'Fire Ant Yard Treatment',
      label: 'Fire Ant Yard Treatment (Annual Broadcast)',
      areaSqFt: area,
      onSiteMinutes,
      price: legacyPriceReplay,
      quoteRequired: false,
      detail: `~${area.toLocaleString()} sf yard | Annual TopChoice broadcast (1x/yr label max)`,
      warnings: [],
    };
}

function buildStandaloneFireAntLine(area, options, catalogServiceKey, addonCfg) {
  if (area <= 0) {
    return {
      service: 'area_addon_fire_ant_yard',
      addOnKey: 'fire_ant_yard',
      catalogServiceKey,
      name: addonCfg.name || 'Fire Ant Yard Treatment',
      label: 'Fire Ant Yard Treatment (Annual Broadcast)',
      areaSqFt: 0,
      price: null,
      discountable: false,
      quoteRequired: true,
      requiresMeasurement: true,
      warnings: ['Treatable yard sq ft is required for Fire Ant Yard Treatment.'],
    };
  }
  const legacyPriceReplay = Number(allowedPricerValue(options, 'legacyPriceReplay'));
  if (Number.isFinite(legacyPriceReplay) && legacyPriceReplay > 0 && area <= 20000) {
    return replayLegacyStandaloneFireAntRow(area, legacyPriceReplay, addonCfg, catalogServiceKey, options.history);
  }
  const visitContext = options.visitContext === 'sameTripAddOn' ? 'sameTripAddOn' : 'standalone';
  const line = priceAreaAddOn('fire_ant_yard', {
    areaSqFt: area,
    visitContext,
    history: options.history,
    pricingKnobs: allowedPricerKnobs(options, 'pricingKnobs'),
    [BYPASS_AREA_ADDON_GATE]: true,
  });
  if (line.requiresCustomQuote) {
    const overMaxTier = line.customQuoteReason === 'area_addon_area_above_largest_tier';
    const tiers = areaAddOnKnobsFor('fire_ant_yard', allowedPricerKnobs(options, 'pricingKnobs')).tiers;
    const maxTier = Array.isArray(tiers) && tiers.length ? tiers[tiers.length - 1] : 20000;
    return {
      ...line,
      service: 'area_addon_fire_ant_yard',
      catalogServiceKey,
      label: overMaxTier ? 'Fire Ant Yard Treatment — Custom Quote' : 'Fire Ant Yard Treatment — Staff Review Required',
      warnings: overMaxTier
        ? [`Properties above ${Number(maxTier).toLocaleString()} sq ft require a custom quote.`]
        : (line.detail ? [line.detail] : []),
    };
  }
  const onSiteMinutes = line.costs?.onSiteMin != null ? Math.ceil(line.costs.onSiteMin) : undefined;
  return {
    ...line,
    service: 'area_addon_fire_ant_yard',
    catalogServiceKey,
    label: 'Fire Ant Yard Treatment (Annual Broadcast)',
    quoteRequired: false,
    ...(onSiteMinutes !== undefined ? { onSiteMinutes } : {}),
    detail: `~${area.toLocaleString()} sf yard (up to ${line.tierSqFt.toLocaleString()} sf tier) | Annual TopChoice broadcast (1x/yr label max)`,
    warnings: [],
  };
}

function priceFireAntYardStandalone(property = {}, options = {}) {
  const addonCfg = AREA_ADDONS.items?.fire_ant_yard || {
    name: 'Fire Ant Yard Treatment',
    serviceKey: 'area_addon_fire_ant_yard',
    setupMin: 6,
    minPer1000: 2.5,
  };
  const catalogServiceKey = addonCfg.serviceKey || 'area_addon_fire_ant_yard';
  const area = Math.max(0, Math.round(Number(options.areaSqFt ?? property.lawnSqFt) || 0));
  return buildStandaloneFireAntLine(area, options, catalogServiceKey, addonCfg);
}

function priceTickControl(property = {}, options = {}) {
  const area = Math.max(0, Math.round(Number(options.areaSqFt ?? property.lawnSqFt) || 0));
  if (area <= 0) {
    return {
      service: 'tick_control',
      catalogServiceKey: 'tick_control',
      label: 'Tick Control Yard Treatment',
      areaSqFt: 0,
      visits: 1,
      price: null,
      quoteRequired: true,
      requiresMeasurement: true,
      warnings: ['Treatable yard sq ft is required for Tick Control.'],
    };
  }
  if (area > 20000) {
    return {
      service: 'tick_control',
      catalogServiceKey: 'tick_control',
      label: 'Tick Control Yard Treatment — Custom Quote',
      areaSqFt: area,
      visits: 1,
      price: null,
      quoteRequired: true,
      requiresCustomQuote: true,
      customQuoteReason: 'Tick control over 20,000 sq ft requires a custom quote',
      warnings: ['Properties above 20,000 sq ft require a custom quote.'],
    };
  }
  const ext = priceFleaExterior(area, { source: 'MEASURED_TURF' });
  if (!ext.priced) {
    return {
      service: 'tick_control',
      catalogServiceKey: 'tick_control',
      label: 'Tick Control Yard Treatment — Custom Quote',
      areaSqFt: area,
      visits: 1,
      price: null,
      quoteRequired: true,
      requiresCustomQuote: true,
      customQuoteReason: ext.customQuoteReason || 'Tick control area requires manual pricing',
      warnings: ext.warnings || [],
    };
  }
  const price = Math.max(175, Math.round(ext.initial));
  return {
    service: 'tick_control',
    catalogServiceKey: 'tick_control',
    label: 'Tick Control Yard Treatment (One-Time)',
    areaSqFt: area,
    visits: 1,
    price,
    detail: `~${area.toLocaleString()} sf yard | Single exterior knockdown`,
    quoteRequired: false,
    warnings: [],
  };
}

function priceGermanRoach(property, options = {}) {
  const cfg = SPECIALTY.germanRoach;
  const severityMeta = normalizeRoachSeverity(options.severity);
  // 'severe' collapses into the top (heavy) tier. Missing/invalid severity
  // must NOT silently underquote as 'light' (owner 2026-11-28 A4 ruling) —
  // hold as an unpriced custom-quote line requiring manual review.
  const requestedTier = severityMeta.severity === 'severe' ? 'heavy' : severityMeta.severity;
  const tierKey = requestedTier && cfg.tiers[requestedTier] ? requestedTier : null;
  if (!tierKey) {
    return {
      service: 'german_roach',
      label: 'German Roach Cleanout Service — Severity Required',
      price: null,
      total: null,
      visits: null,
      setupCharge: 0,
      source: options.source || 'german_roach_cleanout_selected',
      pricingModel: 'german_roach_severity_tier_cleanout',
      legacyPricingModel: 'german_roach_three_visit_cleanout',
      severity: null,
      severitySource: 'missing',
      severityWasDefaulted: false,
      noRecurringDiscount: true,
      quoteRequired: true,
      requiresCustomQuote: true,
      customQuoteReason: 'german_roach_severity_required',
      requiresManualReview: true,
      manualReviewReasons: ['german_roach_severity_required'],
      reason: 'Select German roach infestation severity (light, moderate, or heavy) to price this cleanout.',
      warnings: uniqueList([...severityMeta.warnings, 'German roach infestation severity is required before quoting a price.']),
    };
  }
  const tier = cfg.tiers[tierKey];
  const price = tier.price;
  const visits = tier.visits;
  const { costs, margin } = germanRoachCleanoutCostModel(visits, price);

  return {
    service: 'german_roach',
    label: `German Roach Cleanout Service — ${visits} Visit Program`,
    price,
    source: options.source || 'german_roach_cleanout_selected',
    pricingModel: 'german_roach_severity_tier_cleanout',
    legacyPricingModel: 'german_roach_three_visit_cleanout',
    severity: tierKey,
    severitySource: options.severitySource || 'admin',
    severityWasDefaulted: false,
    noRecurringDiscount: true,
    setupCharge: 0,
    total: price,
    visits,
    costs,
    margin,
    marginFloorOk: margin >= GLOBAL.MARGIN_FLOOR,
    warnings: uniqueList([...severityMeta.warnings]),
  };
}

// Legacy explicit German roach initial. The current v2 adapter uses
// pest_initial_roach for recurring German roach auto-fire; this remains for
// older direct engine callers that still pass services.germanRoachInitial.
function priceGermanRoachInitial(options = {}) {
  const {
    urgency = 'NONE',
    afterHours = false,
    isRecurringCustomer = false,
  } = options;
  const BASE = 100;
  const urgencyMult = afterHours
    ? (URGENCY[urgency] || URGENCY.NONE).afterHours || 1
    : (URGENCY[urgency] || URGENCY.NONE).standard;
  const rcDisc = isRecurringCustomer ? (1 - WAVEGUARD.recurringCustomerOneTimePerk) : 1;
  const price = Math.round(BASE * urgencyMult * rcDisc);
  return {
    service: 'german_roach_initial',
    name: 'German Roach Initial Service (3-Visit)',
    price,
    visits: 3,
  };
}

function normalizeBedBugEnum(value) {
  if (value === null || value === undefined || value === '') return undefined;
  return String(value).trim().toUpperCase();
}

function readBedBugEnum(value) {
  if (value === null || value === undefined || value === '') return undefined;
  return typeof value === 'string' ? value.trim() : value;
}

function readBedBugPropertyNumber(value) {
  if (value === null || value === undefined || value === '' || value === 0 || value === '0') {
    return undefined;
  }
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function normalizeBedBugOptions(property = {}, options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw buildPricingError('Bed bug options are required', { field: 'options' });
  }

  const method = readBedBugEnum(options.method ?? options.bedbugMethod);
  if (!method) throw buildPricingError('Bed bug method is required', { field: 'method' });
  if (method === 'BOTH') {
    throw buildPricingError('Bed bug method BOTH is invalid; use HYBRID for heat plus targeted residual protection', {
      field: 'method',
      value: method,
    });
  }
  assertEnum(method, BED_BUG.allowedMethods, 'method');

  const roomsValue = options.rooms ?? options.bedbugRooms;
  if (roomsValue === null || roomsValue === undefined || roomsValue === '') {
    throw buildPricingError('Bed bug rooms is required', { field: 'rooms' });
  }
  const rooms = assertPositiveInteger(roomsValue, 'rooms');

  const severity = options.severity ?? options.bedbugSeverity;
  if (!severity) throw buildPricingError('Bed bug severity is required', { field: 'severity' });
  assertEnum(severity, Object.keys(BED_BUG.severity), 'severity');

  const prepStatus = options.prepStatus ?? options.bedbugPrepStatus;
  if (!prepStatus) throw buildPricingError('Bed bug prepStatus is required', { field: 'prepStatus' });
  assertEnum(prepStatus, Object.keys(BED_BUG.prepStatus), 'prepStatus');
  const quoteRequiredReason = BED_BUG.severity[severity].quoteRequired
    ? 'SEVERE_INFESTATION'
    : ((BED_BUG.prepStatus[prepStatus].quoteRequired || BED_BUG.prepStatus[prepStatus].allowed === false)
        ? 'PREP_REFUSED'
        : null);

  const occupancyType = options.occupancyType ?? options.bedbugOccupancyType;
  if (!occupancyType) throw buildPricingError('Bed bug occupancyType is required', { field: 'occupancyType' });
  assertEnum(occupancyType, Object.keys(BED_BUG.occupancyType), 'occupancyType');

  const hasOptionFootprint = options.footprint !== null &&
    options.footprint !== undefined &&
    options.footprint !== '';
  const propertyFootprint = property.footprint;
  const footprintValue = hasOptionFootprint
    ? options.footprint
    : (
        propertyFootprint === 0 || propertyFootprint === '0'
          ? undefined
          : propertyFootprint
      );
  const groundFloorFootprint = footprintValue === null || footprintValue === undefined || footprintValue === ''
    ? undefined
    : assertPositiveNumber(footprintValue, 'footprint');

  const storiesValue = options.stories ?? property.stories;
  const stories = storiesValue === null || storiesValue === undefined || storiesValue === ''
    ? undefined
    : assertPositiveInteger(storiesValue, 'stories');

  // The size modifier steps on the home's TOTAL living area (owner 2026-11-26 "whole home"), not the ground-floor footprint.
  // A stored estimate quoted before that replays the footprint (property.wholeHomeSizingLegacy). With no size evidence at all
  // the modifier stays 1 and priceBedBugTreatment routes the line to review, as before.
  const homeSizeBasis = wholeHomeBasisOf(property);
  let homeSizeResolution = null;
  let footprint;
  // The area a whole-home heat treatment heats when the caller gave no heat area of its own. Ground-floor basis: the profile's
  // homeSqFt, as sold. Whole-home basis: the resolved whole home, the same size the modifier steps on, so one treatment never
  // prices on two areas (homeSqFt 1,500 beside livingAreaSqFt 3,000 heats 3,000).
  let wholeHomeHeatAreaSqFt = property.homeSqFt;
  if (homeSizeBasis === HOME_SIZE_BASIS_GROUND_FLOOR) {
    footprint = groundFloorFootprint;
  } else {
    homeSizeResolution = resolveWholeHomeBasisSize({
      ...property,
      stories,
      ...(hasOptionFootprint ? { footprint: options.footprint, wholeHomeExplicitFootprint: options.footprint } : {}),
    });
    // No size evidence (the resolver's 2,000 fallback is not a measurement): the modifier stays 1 and the heat area is read as before.
    if (!homeSizeResolution.wasDefaulted) {
      footprint = homeSizeResolution.footprint;
      wholeHomeHeatAreaSqFt = footprint;
    }
  }

  const equipmentValue = options.equipment ?? options.bedbugEquipment;
  const equipment = readBedBugEnum(equipmentValue);
  const heatScope = readBedBugEnum(options.heatScope ?? options.bedbugHeatScope);
  const warnings = [];
  let heatAreaSqFt;

  if (method === 'CHEMICAL') {
    if (equipment) warnings.push('Equipment was supplied for CHEMICAL bed bug pricing and was ignored.');
    if (heatScope) {
      assertEnum(heatScope, BED_BUG.heat.heatScope.allowed, 'heatScope');
      warnings.push('heatScope was supplied for CHEMICAL bed bug pricing and was ignored.');
    }
  } else {
    if (!equipment) throw buildPricingError('equipment is required for HEAT and HYBRID bed bug pricing', { field: 'equipment' });
    assertEnum(equipment, BED_BUG.heat.allowedEquipment, 'equipment');
    if (!heatScope) throw buildPricingError('heatScope is required for HEAT and HYBRID bed bug pricing', { field: 'heatScope' });
    assertEnum(heatScope, BED_BUG.heat.heatScope.allowed, 'heatScope');
    if (heatScope === 'WHOLE_HOME') {
      heatAreaSqFt = readBedBugPropertyNumber(
        options.heatAreaSqFt ?? options.heatSqFt ?? options.homeSqFt ?? wholeHomeHeatAreaSqFt ?? property.squareFootage,
      );
    }
  }

  const subcontractCostValue = allowedBedBugSubcontractCost(options);
  let subcontractCost;
  if (quoteRequiredReason) {
    if (method !== 'CHEMICAL' && equipment === 'SUBCONTRACT' && subcontractCostValue !== null && subcontractCostValue !== undefined && subcontractCostValue !== '') {
      subcontractCost = assertPositiveNumber(subcontractCostValue, 'subcontractCost');
    } else if (subcontractCostValue !== null && subcontractCostValue !== undefined && subcontractCostValue !== '') {
      warnings.push('subcontractCost was supplied for non-subcontract bed bug pricing and was ignored.');
    }

    return {
      method,
      rooms,
      footprint,
      heatAreaSqFt,
      stories,
      severity,
      prepStatus,
      occupancyType,
      equipment: method === 'CHEMICAL' ? undefined : equipment,
      heatScope: method === 'CHEMICAL' ? undefined : heatScope,
      subcontractCost,
      quoteRequiredReason,
      // A held row keeps the same size evidence a priced row has (priceBedBugTreatment reads both).
      homeSizeBasis,
      homeSizeResolution,
      urgency: options.urgency ?? options.bedbugUrgency ?? 'standard',
      afterHours: options.afterHours ?? options.isAfterHours ?? false,
      includeInternalCostBasis: options.includeInternalCostBasis === true,
      isInternal: options.internal === true || options.isInternal === true || options.admin === true || options.isAdmin === true || options.debug === true,
      warnings,
    };
  }

  if (method !== 'CHEMICAL' && equipment === 'SUBCONTRACT') {
    subcontractCost = subcontractCostValue === null || subcontractCostValue === undefined || subcontractCostValue === ''
      ? undefined
      : assertPositiveNumber(subcontractCostValue, 'subcontractCost');
    if (subcontractCost === undefined) {
      throw buildPricingError('subcontractCost is required when equipment is SUBCONTRACT', {
        field: 'subcontractCost',
        reason: 'MISSING_VENDOR_COST',
      });
    }
  } else if (subcontractCostValue !== null && subcontractCostValue !== undefined && subcontractCostValue !== '') {
    warnings.push('subcontractCost was supplied for non-subcontract bed bug pricing and was ignored.');
  }

  if ((method === 'HEAT' || method === 'HYBRID') && heatScope === 'WHOLE_HOME' && footprint === undefined && heatAreaSqFt === undefined) {
    throw buildPricingError('footprint is required when heatScope is WHOLE_HOME', {
      field: 'footprint',
      reason: 'WHOLE_HOME_REQUIRES_FOOTPRINT',
    });
  }

  return {
    method,
    rooms,
    footprint,
    homeSizeBasis,
    // Whole-home basis only (null on the ground-floor basis): the resolver's answer, read by priceBedBugTreatment.
    homeSizeResolution,
    heatAreaSqFt,
    stories,
    severity,
    prepStatus,
    occupancyType,
    equipment: method === 'CHEMICAL' ? undefined : equipment,
    heatScope: method === 'CHEMICAL' ? undefined : heatScope,
    subcontractCost,
    urgency: options.urgency ?? options.bedbugUrgency ?? 'standard',
    afterHours: options.afterHours ?? options.isAfterHours ?? false,
    includeInternalCostBasis: options.includeInternalCostBasis === true,
    isInternal: options.internal === true || options.isInternal === true || options.admin === true || options.isAdmin === true || options.debug === true,
    warnings,
  };
}

function getStoryMultiplier(stories) {
  if (!stories) return 1;
  if (stories <= BED_BUG.stories.one.maxStories) return BED_BUG.stories.one.multiplier;
  if (stories <= BED_BUG.stories.two.maxStories) return BED_BUG.stories.two.multiplier;
  return BED_BUG.stories.threePlus.multiplier;
}

function getFootprintModifier(footprint, modifierRules = []) {
  if (footprint === undefined || footprint === null) return 1;
  for (const rule of modifierRules) {
    if (rule.minFootprintExclusive !== undefined && footprint > rule.minFootprintExclusive) return rule.multiplier;
    if (rule.maxFootprintExclusive !== undefined && footprint < rule.maxFootprintExclusive) return rule.multiplier;
  }
  return 1;
}

function getUrgencyMultiplier(options = {}) {
  const afterHours = options.afterHours === true || String(options.afterHours || '').toUpperCase() === 'YES';
  const key = String(options.urgency || 'standard').trim().replace(/[^a-zA-Z]/g, '').toLowerCase();
  if (key === 'soonafterhours') return BED_BUG.urgencyMultipliers.soonAfterHours;
  if (key === 'emergencyafterhours' || key === 'urgentafterhours') return BED_BUG.urgencyMultipliers.emergencyAfterHours;
  if (key === 'soon') return afterHours ? BED_BUG.urgencyMultipliers.soonAfterHours : BED_BUG.urgencyMultipliers.soon;
  if (key === 'emergency' || key === 'urgent') return afterHours ? BED_BUG.urgencyMultipliers.emergencyAfterHours : BED_BUG.urgencyMultipliers.emergency;
  return BED_BUG.urgencyMultipliers.standard;
}

function getBedBugLaborRate() {
  const globalRate = Number(GLOBAL.LABOR_RATE);
  return Number.isFinite(globalRate) && globalRate > 0
    ? globalRate
    : BED_BUG.laborRate;
}

function getBedBugDriveMinutes() {
  const globalDrive = Number(GLOBAL.DRIVE_TIME);
  return Number.isFinite(globalDrive) && globalDrive >= 0
    ? globalDrive
    : BED_BUG.driveMinutes;
}

function roundPrice(value) {
  return Math.round(value);
}

function roundedRatio(value) {
  return Math.round(value * 1000) / 1000;
}

function getBedBugMultipliers(normalized, footprintRules) {
  return {
    footprint: getFootprintModifier(normalized.footprint, footprintRules),
    severity: BED_BUG.severity[normalized.severity].multiplier,
    prep: BED_BUG.prepStatus[normalized.prepStatus].multiplier,
    occupancy: BED_BUG.occupancyType[normalized.occupancyType].multiplier,
    stories: getStoryMultiplier(normalized.stories),
    urgency: getUrgencyMultiplier(normalized),
    recurring: 1,
  };
}

// Keep subcontract heat above the rounded-up 1.25x vendor markup even on <1,200 sf (0.95x) homes.
function applySubcontractHeatFloor(price, normalized, vendorBasedPrice, legacySubcontractFloor, residualAddonPrice = 0) {
  if (legacySubcontractFloor || normalized.equipment !== 'SUBCONTRACT' || vendorBasedPrice === undefined) {
    return price;
  }
  const vendorFloor = Math.ceil(roundCurrency(vendorBasedPrice)) + residualAddonPrice;
  return Math.max(price, vendorFloor);
}

const EPRO_600_CAPACITY_REASON = 'bed_bug_heat_exceeds_single_unit_600sqft';
const EPRO_600_CAPACITY_WARNING =
  'In-house GreenTech ePro 600 heater covers up to 600 sq ft (66A across circuits); confirm multi-stage heat plan or subcontract before sending.';

// GreenTech ePro 600 covers up to 600 sq ft per event; multi-stage whole-home >600 sf or 3+ rooms need review.
function applyBedBugHeatUnitCapacityReview(normalized, result, defaultFootprint) {
  if ((normalized.method !== 'HEAT' && normalized.method !== 'HYBRID') || normalized.equipment !== 'INHOUSE') {
    return;
  }
  const effectiveHeatArea = Number(result.heatAreaSqFt ?? defaultFootprint);
  const exceedsWholeHome = normalized.heatScope === 'WHOLE_HOME' && Number.isFinite(effectiveHeatArea) && effectiveHeatArea > 600;
  if (!exceedsWholeHome && normalized.rooms < 3) return;
  result.requiresManualReview = true;
  result.manualReviewReasons = combineManualReviewMetadata(result.manualReviewReasons, [EPRO_600_CAPACITY_REASON]);
  result.warnings = uniqueWarnings(result.warnings, [EPRO_600_CAPACITY_WARNING]);
}

function applyBedBugMultipliers(basePrice, multipliers) {
  return basePrice
    * multipliers.footprint
    * multipliers.severity
    * multipliers.prep
    * multipliers.occupancy
    * multipliers.stories
    * multipliers.urgency;
}

function uniqueWarnings(...groups) {
  return [...new Set(groups.flat().filter(Boolean))];
}

function bedBugPrepWarnings(normalized) {
  return BED_BUG.prepStatus[normalized.prepStatus].warnings || [];
}

function bedBugMethodLabel(method) {
  if (method === 'CHEMICAL') return BED_BUG.chemical.label;
  if (method === 'HEAT') return BED_BUG.heat.label;
  if (method === 'HYBRID') return BED_BUG.hybrid.label;
  return 'Bed Bug Treatment';
}

function buildBedBugChemicalProtocol(includedVisits) {
  const chemical = BED_BUG.chemical;
  return {
    ...(chemical.protocol || {}),
    includedVisits,
    followUpDays: chemical.followUpDays,
  };
}

function buildBedBugHeatProtocol() {
  const heat = BED_BUG.heat;
  return {
    targetAmbientTempF: heat.protocol.targetAmbientTempF,
    requiredMinimumTempF: heat.protocol.requiredMinimumTempF,
    minimumHoldTimeMinutes: heat.protocol.minimumHoldTimeMinutes,
    minSensors: heat.protocol.minSensors,
    activeMonitoringRequired: heat.protocol.activeMonitoringRequired,
    requiresPrepChecklist: heat.protocol.requiresPrepChecklist,
    requiresHeatSensitiveItemPlan: heat.protocol.requiresHeatSensitiveItemPlan,
  };
}

function buildBedBugHybridProtocol(heatProtocol) {
  return {
    ...heatProtocol,
    ...(BED_BUG.hybrid.protocol || {}),
    postInspectionDays: BED_BUG.hybrid.postInspectionDays,
  };
}

function buildBedBugQuoteRequired(normalized, reason, warnings = []) {
  const label = `${bedBugMethodLabel(normalized.method)} — ${normalized.rooms} room(s) — Quote Required`;
  const detail = reason === 'PREP_REFUSED'
    ? 'Prep refused requires inspection/manager quote before treatment.'
    : 'Inspection and custom quote required before treatment.';
  return {
    service: BED_BUG.service,
    label,
    method: normalized.method,
    rooms: normalized.rooms,
    footprint: normalized.footprint,
    heatAreaSqFt: normalized.heatAreaSqFt,
    stories: normalized.stories,
    severity: normalized.severity,
    prepStatus: normalized.prepStatus,
    occupancyType: normalized.occupancyType,
    equipment: normalized.equipment,
    heatScope: normalized.heatScope,
    quoteRequired: true,
    reason,
    detail,
    warnings: uniqueWarnings(warnings, normalized.warnings, bedBugPrepWarnings(normalized)),
    treatmentLines: [],
    recurringDiscountEligible: false,
    maxRecurringDiscountPct: BED_BUG.maxRecurringDiscountPct,
    recurringDiscountApplied: 0,
    requiresInspection: true,
    requiresPrepChecklist: true,
    requiresCustomerAcknowledgement: true,
    warrantyEligible: false,
  };
}

function bedBugCommonResult(normalized, fields) {
  const warnings = uniqueWarnings(fields.warnings || [], normalized.warnings, bedBugPrepWarnings(normalized));
  const price = fields.price;
  return {
    service: BED_BUG.service,
    label: fields.label,
    method: normalized.method,
    rooms: normalized.rooms,
    footprint: normalized.footprint,
    heatAreaSqFt: normalized.heatAreaSqFt,
    stories: normalized.stories,
    severity: normalized.severity,
    prepStatus: normalized.prepStatus,
    occupancyType: normalized.occupancyType,
    equipment: normalized.equipment,
    heatScope: normalized.heatScope,
    quoteRequired: false,
    treatmentLines: (fields.treatmentLines || []).map(line => ({
      ...line,
      warnings: uniqueWarnings(line.warnings || [], warnings),
    })),
    basePrice: roundCurrency(fields.basePrice),
    totalBeforeDiscounts: price,
    totalAfterDiscounts: price,
    price,
    multipliers: fields.multipliers,
    recurringDiscountEligible: false,
    maxRecurringDiscountPct: BED_BUG.maxRecurringDiscountPct,
    recurringDiscountApplied: 0,
    requiresInspection: true,
    requiresPrepChecklist: true,
    requiresCustomerAcknowledgement: true,
    // Owner ruling 2026-09-03: bed bug treatment IS guaranteed (the site's
    // written 30-day guarantee on the treated areas); the copy pack reads
    // this flag. Metadata only — no billing path consumes it.
    warrantyEligible: true,
    warnings,
    discountHandledByPricingFunction: true,
    recurringCustomerDiscountRate: 0,
    recurringCustomerDiscountAmount: 0,
    ...(fields.extra || {}),
  };
}

// The direct cost and the cost-ratio base price of a chemical job of `rooms` rooms (visit minutes, material and the severity's visit
// count). Room 1 of this curve is the first-room price of the added-room rule below.
function bedBugChemicalCost(normalized, rooms) {
  const chemical = BED_BUG.chemical;
  const extraRooms = rooms - 1;
  const severityConfig = BED_BUG.severity[normalized.severity];
  const laborRate = getBedBugLaborRate();
  const driveMinutes = getBedBugDriveMinutes();

  const visit1Minutes =
    chemical.visitMinutes.visit1.setupBase
    + chemical.visitMinutes.visit1.applicationBase
    + chemical.visitMinutes.visit1.perExtraRoom * extraRooms
    + driveMinutes;
  const visit2Minutes =
    chemical.visitMinutes.visit2.followUpBase
    + chemical.visitMinutes.visit2.perExtraRoom * extraRooms
    + driveMinutes;
  const visit1Material = chemical.materialPerRoomVisit1 * rooms;
  const visit2Material = chemical.materialPerRoomVisit1 * rooms * chemical.materialPerRoomVisit2Factor;

  let directCost =
    visit1Material
    + visit2Material
    + laborRate * visit1Minutes / 60
    + laborRate * visit2Minutes / 60;

  const includedVisits = Math.max(chemical.includedVisits, severityConfig.visits);
  if (includedVisits > 2) {
    const extraVisitCount = includedVisits - 2;
    const extraVisitMinutes =
      chemical.visitMinutes.extraFollowUp.followUpBase
      + chemical.visitMinutes.extraFollowUp.perExtraRoom * extraRooms
      + driveMinutes;
    const extraVisitMaterial =
      chemical.materialPerRoomVisit1
      * rooms
      * chemical.extraFollowUpMaterialFactor;
    directCost += extraVisitCount * (
      extraVisitMaterial
      + laborRate * extraVisitMinutes / 60
    );
  }

  const costRatioPrice = directCost / chemical.targetCostRatio;
  const minimumPrice = chemical.minimumBase + chemical.minimumAdditionalRoom * extraRooms;
  return { directCost, includedVisits, basePrice: Math.max(costRatioPrice, minimumPrice) };
}

// Chemical bed bug price (owner 2026-11-26, new quotes only): the first room is the price the engine already gives one room, with
// every factor it has today (the cost-ratio price or the $400 minimum with the severity's visit count, then footprint, severity,
// prep, occupancy, story and urgency), and each room after the first adds the flat BED_BUG.chemical.addedRoomPrice ($349) to that
// FINAL price. The added rooms take no factor. options.legacySpecialty1126 (estimate stamp legacySpecialty1126, estimate-engine.js)
// keeps the old per-room cost curve for a quote priced before the rule.
function resolveChemicalPrice(normalized, { legacyRoomRate = false } = {}) {
  const chemical = BED_BUG.chemical;
  const rooms = normalized.rooms;
  const extraRooms = rooms - 1;
  const { directCost, includedVisits, basePrice: curvePrice } = bedBugChemicalCost(normalized, rooms);
  const useFlatRooms = !legacyRoomRate && extraRooms > 0;
  // The first-room base: the one-room cost curve under the new rule, the whole curve (all rooms) under the old one.
  const baseChemicalPrice = useFlatRooms ? bedBugChemicalCost(normalized, 1).basePrice : curvePrice;
  const multipliers = getBedBugMultipliers(normalized, chemical.sizeModifiers);
  const addedRoomsTotal = useFlatRooms ? chemical.addedRoomPrice * extraRooms : 0;
  const price = roundPrice(applyBedBugMultipliers(baseChemicalPrice, multipliers)) + addedRoomsTotal;
  const warnings = uniqueWarnings(chemical.warnings);
  const protocol = buildBedBugChemicalProtocol(includedVisits);
  const estimatedGrossMargin = price > 0 ? roundedRatio((price - directCost) / price) : 0;

  return bedBugCommonResult(normalized, {
    label: `${chemical.label} — ${rooms} room(s), ${includedVisits} visit(s)`,
    basePrice: baseChemicalPrice,
    price,
    multipliers,
    warnings,
    treatmentLines: [{
      label: `${chemical.label} — ${rooms} room(s), ${includedVisits} visit(s)`,
      method: normalized.method,
      price,
      includedVisits,
      followUpDays: chemical.followUpDays,
      protocol,
      directCostEstimate: roundCurrency(directCost),
      costRatio: chemical.targetCostRatio,
      actualCostRatio: price > 0 ? roundedRatio(directCost / price) : 0,
      estimatedGrossMargin,
      warnings,
    }],
    extra: {
      includedVisits,
      followUpDays: chemical.followUpDays,
      directCostEstimate: roundCurrency(directCost),
      costRatio: chemical.targetCostRatio,
      actualCostRatio: price > 0 ? roundedRatio(directCost / price) : 0,
      estimatedGrossMargin,
      pricingModel: chemical.pricingModel,
      targetCostRatio: chemical.targetCostRatio,
      protocol,
      ...(addedRoomsTotal > 0 ? { addedRoomsTotal, addedRoomPrice: chemical.addedRoomPrice } : {}),
    },
  });
}

function getHeatRoomRate(rooms) {
  if (rooms === 1) return BED_BUG.heat.roomRates.oneRoom;
  if (rooms === 2) return BED_BUG.heat.roomRates.twoRooms;
  return BED_BUG.heat.roomRates.threePlusRooms;
}

function resolveHeatPrice(property, normalized, options = {}) {
  const { applyCommonModifiers = true, legacySubcontractFloor = false } = options;
  const heat = BED_BUG.heat;
  const rooms = normalized.rooms;
  const extraRooms = rooms - 1;
  const roomRate = getHeatRoomRate(rooms);
  let roomBasedPrice = roomRate * rooms;
  let equipmentFee = 0;
  let vendorBasedPrice;

  if (normalized.equipment === 'INHOUSE') {
    equipmentFee = heat.inHouseEquipmentFee.base + heat.inHouseEquipmentFee.perExtraRoom * extraRooms;
    roomBasedPrice += equipmentFee;
    roomBasedPrice = Math.max(roomBasedPrice, heat.minimums.inHouse);
  } else if (normalized.equipment === 'SUBCONTRACT') {
    vendorBasedPrice = normalized.subcontractCost * heat.subcontractMarkup;
    roomBasedPrice = Math.max(roomBasedPrice, vendorBasedPrice, heat.minimums.subcontract);
  }

  let sqftBasedPrice;
  let baseHeatPrice = roomBasedPrice;
  if (normalized.heatScope === 'WHOLE_HOME') {
    const sqftRate = normalized.equipment === 'INHOUSE'
      ? heat.sqftRates.inHouse
      : heat.sqftRates.subcontract;
    const heatAreaSqFt = normalized.heatAreaSqFt ?? normalized.footprint;
    sqftBasedPrice = heatAreaSqFt * sqftRate;
    baseHeatPrice = Math.max(roomBasedPrice, sqftBasedPrice);
  }

  const multipliers = getBedBugMultipliers(normalized, heat.sizeModifiers);
  const price = applyCommonModifiers
    ? applySubcontractHeatFloor(
      roundPrice(applyBedBugMultipliers(baseHeatPrice, multipliers)),
      normalized,
      vendorBasedPrice,
      legacySubcontractFloor,
    )
    : roundCurrency(baseHeatPrice);
  const warnings = uniqueWarnings(heat.warnings);
  const protocol = buildBedBugHeatProtocol();
  const line = {
    label: `${heat.label} — ${rooms} room(s) — ${normalized.equipment}`,
    method: normalized.method,
    price,
    includedTreatmentEvents: heat.includedTreatmentEvents,
    includePostInspection: heat.includePostInspection,
    postInspectionDays: heat.postInspectionDays,
    heatScope: normalized.heatScope,
    equipment: normalized.equipment,
    subcontractCost: normalized.subcontractCost,
    protocol,
    warnings,
  };

  const result = {
    label: line.label,
    basePrice: baseHeatPrice,
    price,
    multipliers,
    treatmentLines: [line],
    warnings,
    extra: {
      roomRate,
      roomBasedPrice: roundCurrency(roomBasedPrice),
      equipmentFee,
      vendorBasedPrice: vendorBasedPrice === undefined ? undefined : roundCurrency(vendorBasedPrice),
      subcontractCost: normalized.subcontractCost,
      sqftBasedPrice: sqftBasedPrice === undefined ? undefined : roundCurrency(sqftBasedPrice),
      includedTreatmentEvents: heat.includedTreatmentEvents,
      includePostInspection: heat.includePostInspection,
      postInspectionDays: heat.postInspectionDays,
      protocol: line.protocol,
    },
  };

  if (!applyCommonModifiers) return result;
  return bedBugCommonResult(normalized, result);
}

function resolveHybridPrice(property, normalized, options = {}) {
  const { legacySubcontractFloor = false } = options;
  const heatBase = resolveHeatPrice(property, normalized, { applyCommonModifiers: false });
  const residualAddOnBase =
    BED_BUG.hybrid.residualAddOn.base
    + BED_BUG.hybrid.residualAddOn.perRoom * normalized.rooms;
  const combinedBase = heatBase.basePrice + residualAddOnBase;
  const multipliers = getBedBugMultipliers(normalized, BED_BUG.heat.sizeModifiers);
  const residualAddonScaled = roundPrice(applyBedBugMultipliers(residualAddOnBase, multipliers));
  const price = applySubcontractHeatFloor(
    roundPrice(applyBedBugMultipliers(combinedBase, multipliers)),
    normalized,
    heatBase.extra.vendorBasedPrice,
    legacySubcontractFloor,
    residualAddonScaled,
  );
  const warnings = uniqueWarnings(BED_BUG.heat.warnings, BED_BUG.hybrid.warnings);
  const note = 'Hybrid is heat plus targeted residual protection, not a duplicate full chemical program.';
  const protocol = buildBedBugHybridProtocol(heatBase.treatmentLines[0].protocol);

  return bedBugCommonResult(normalized, {
    label: `${BED_BUG.hybrid.label} — ${normalized.rooms} room(s)`,
    basePrice: combinedBase,
    price,
    multipliers,
    warnings,
    treatmentLines: [{
      label: `${BED_BUG.hybrid.label} — ${normalized.rooms} room(s)`,
      method: normalized.method,
      price,
      includedTreatmentEvents: BED_BUG.heat.includedTreatmentEvents,
      heatEvent: true,
      residualApplication: true,
      residualAddOnBase,
      includePostInspection: BED_BUG.hybrid.includePostInspection,
      postInspectionDays: BED_BUG.hybrid.postInspectionDays,
      heatScope: normalized.heatScope,
      equipment: normalized.equipment,
      subcontractCost: normalized.subcontractCost,
      protocol,
      warnings,
      note,
    }],
    extra: {
      heatEvent: true,
      residualApplication: true,
      residualAddOnBase,
      combinedBase: roundCurrency(combinedBase),
      heatBasePrice: roundCurrency(heatBase.basePrice),
      subcontractCost: normalized.subcontractCost,
      includePostInspection: BED_BUG.hybrid.includePostInspection,
      postInspectionDays: BED_BUG.hybrid.postInspectionDays,
      protocol,
      note,
    },
  });
}

function priceBedBugTreatment(property, options) {
  const normalized = normalizeBedBugOptions(property, options);
  // The size the modifier used. Whole-home basis (sized): the total living area, the resolver's source, and the review mark when a
  // building measurement on a multi-story home may be the ground floor only. Ground-floor basis: the footprint as given.
  const sized = normalized.homeSizeResolution;
  const footprintResolution = normalized.footprint
    ? {
        footprint: normalized.footprint,
        source: sized ? sized.source : 'footprint',
        wasDefaulted: false,
        requiresManualReview: sized ? sized.sizeReviewReasons.length > 0 : false,
        manualReviewReasons: sized ? sized.sizeReviewReasons : [],
        warnings: sized ? sized.sizeWarnings : [],
      }
    : resolvePestFootprint(property);
  const severityConfig = BED_BUG.severity[normalized.severity];
  const prepConfig = BED_BUG.prepStatus[normalized.prepStatus];
  // The size evidence every bed bug row carries, held or priced: the size, its source, the basis, and (a website quote on the
  // whole-home basis only) the posted size the server lookup's measured home replaced. A held row needs it as much as a priced
  // one: the replay and a staff revision restore the measured home from the stored row.
  const sizeEvidence = {
    footprintUsed: footprintResolution.footprint,
    footprintSource: footprintResolution.source,
    footprintWasDefaulted: footprintResolution.wasDefaulted,
    homeSizeBasis: normalized.homeSizeBasis,
    ...sized?.postedSizeFields,
  };

  if (severityConfig.quoteRequired) {
    const quote = buildBedBugQuoteRequired(normalized, 'SEVERE_INFESTATION', [
      'Severe bed bug infestations require inspection and custom quote.',
    ]);
    return {
      ...quote,
      ...sizeEvidence,
      requiresManualReview: true,
      manualReviewReasons: combineManualReviewMetadata(footprintResolution.manualReviewReasons, ['SEVERE_INFESTATION']),
      warnings: uniqueWarnings(quote.warnings, footprintResolution.warnings),
    };
  }
  if (prepConfig.quoteRequired || prepConfig.allowed === false) {
    const quote = buildBedBugQuoteRequired(normalized, 'PREP_REFUSED', [
      'Prep refused requires inspection/manager quote before treatment.',
    ]);
    return {
      ...quote,
      ...sizeEvidence,
      requiresManualReview: true,
      manualReviewReasons: combineManualReviewMetadata(footprintResolution.manualReviewReasons, ['PREP_REFUSED']),
      warnings: uniqueWarnings(quote.warnings, footprintResolution.warnings),
    };
  }

  let result;
  const legacySubcontractFloor = allowedPricerFlag(options, 'legacyBedBugSubcontractFloor');
  if (normalized.method === 'CHEMICAL') result = resolveChemicalPrice(normalized, { legacyRoomRate: options.legacySpecialty1126 === true });
  else if (normalized.method === 'HEAT') result = resolveHeatPrice(property, normalized, { legacySubcontractFloor });
  else result = resolveHybridPrice(property, normalized, { legacySubcontractFloor });

  if (normalized.includeInternalCostBasis && normalized.isInternal) {
    result.internalCostBasis = BED_BUG.internalCostBasis;
  }
  Object.assign(result, sizeEvidence);
  result.estimatedOnSiteMinutes = require('./service-duration')._internals.bedBugOnSiteMinutes({
    rooms: normalized.rooms,
    method: normalized.method,
  });
  result.requiresManualReview = footprintResolution.requiresManualReview;
  result.manualReviewReasons = footprintResolution.manualReviewReasons;
  result.warnings = uniqueWarnings(result.warnings, footprintResolution.warnings);
  applyBedBugHeatUnitCapacityReview(normalized, result, footprintResolution.footprint);
  return result;
}

// Deprecated compatibility wrapper for old direct imports. New callers must
// use priceBedBugTreatment(property, options) with strict method/risk inputs.
function priceBedBug(rooms, method = 'CHEMICAL', footprint = 2000) {
  const normalizedMethod = normalizeBedBugEnum(method);
  if (normalizedMethod === 'BOTH') throw buildPricingError('Bed bug method BOTH is invalid; use HYBRID');
  assertEnum(normalizedMethod, BED_BUG.allowedMethods, 'method');
  return priceBedBugTreatment({ footprint, stories: 1 }, {
    rooms,
    method: normalizedMethod,
    severity: 'light',
    prepStatus: 'ready',
    occupancyType: 'singleFamily',
    equipment: normalizedMethod === 'CHEMICAL' ? undefined : 'INHOUSE',
    heatScope: normalizedMethod === 'CHEMICAL' ? undefined : 'ROOMS_ONLY',
  });
}

// The home's living area on a property: the one helper the WDO table reads (homeSqFt first, then livingAreaSqFt).
const wdoLivingArea = (property) => positiveFiniteNumber(property.homeSqFt) ?? positiveFiniteNumber(property.livingAreaSqFt);

// Size = the home's living area, from the engine's own living-area inputs (homeSqFt, then livingAreaSqFt, the order the flea
// pricer reads them); a quote with none prices on the footprint the legacy path reads. A wrong-premise lookup's sizes describe a
// neighbouring parcel (homeSizeTrusted false, lookup-confidence): no size at all, so the smallest tier (`unconfirmed`).
function wdoSizeTier(property, footprint) {
  const tiers = SPECIALTY.wdo.sizeTable.tiers;
  if (property.homeSizeTrusted === false) return { size: null, tier: tiers[0], unconfirmed: true };
  const size = wdoLivingArea(property) || footprint;
  return { size, tier: tiers.find((t) => size <= t.maxSqFt) || tiers[tiers.length - 1], unconfirmed: false };
}

// Walls: whatever text arrives is normalized by the shared normalizer (structural-facts.js), and a reading counts only when it is
// stamped trusted (=== true). An unstamped, untrusted or unrecognised reading is unknown (null): block + a staff note, never a guess up.
function wdoWallClass(property, options) {
  if ((options.constructionTrusted ?? property.constructionTrusted) !== true) return null;
  return wdoWallColumn(normalizeConstruction(options.constructionType ?? property.constructionMaterial));
}

// Foundation: same rule. An untrusted reading is not used (the home prices as on a slab); `dropped` = that discarded read claimed a
// crawl space or raised foundation.
function wdoFoundation(property, options) {
  const claimsCrawl = foundationIsCrawlClass(normalizeFoundation(options.foundationType ?? property.foundationType));
  const trusted = (options.foundationTrusted ?? property.foundationTrusted) === true;
  return { crawl: claimsCrawl && trusted, dropped: claimsCrawl && !trusted };
}

// A trusted crawl space is a stated fact on its own and wins; the walls decide the rest.
const wdoTableColumn = (crawl, wallClass) => (crawl ? 'crawl' : (wallClass === 'frame' ? 'frame' : 'block'));

// An internal staff note that names the price chosen and what a confirmed alternative would cost. Three cases: the walls are
// unknown or untrusted (and no trusted crawl space prices the home), a crawl-space / raised-foundation read was dropped as untrusted,
// or both. A trusted crawl space with unknown walls is a stated fact: no note (null).
function wdoStaffNote({ tier, column, wallsKnown, crawl, dropped }) {
  if (!((!wallsKnown && !crawl) || dropped)) return null;
  let because = 'the home construction is not verified';
  if (wallsKnown) because = 'the crawl space or raised foundation read is not verified';
  else if (dropped) because = 'the home construction and the crawl space or raised foundation read are not verified';
  const alternatives = [
    column === 'block' ? `wood frame on a slab would be $${tier.frame}` : null,
    `a confirmed crawl space or raised foundation would be $${tier.crawl}`,
  ].filter(Boolean).join('; ');
  const asPriced = `priced as ${column === 'frame' ? 'wood frame' : 'concrete block'} on a slab ($${tier[column]})`;
  return `${SPECIALTY.wdo.sizeTable.staffNoteMarker} ${asPriced}: ${because}. If confirmed, ${alternatives}. Confirm before sending.`;
}

// options.legacyWdoFlat (from the quote's own rule stamp, see estimate-engine legacyWdoFlat) runs the flat price the quote was
// sold at, unchanged. Otherwise the size + construction table. The construction and size read are the ones on the property passed
// in: a replay passes the quote's stored inputs, never a live lookup. constructionTrusted / foundationTrusted === false marks a
// lookup value the record's own evidence flags as weak; only a stamped-true reading is used, per field: never a guess up.
function priceWDO(input, options = {}) {
  const property = typeof input === 'number' || typeof input === 'string'
    ? { footprint: input }
    : (input || {});
  const footprintResolution = resolvePestFootprint(property);
  const footprint = footprintResolution.footprint;
  const base = {
    service: 'wdo_inspection',
    footprintUsed: footprint,
    footprintSource: footprintResolution.source,
    footprintWasDefaulted: footprintResolution.wasDefaulted,
    requiresManualReview: footprintResolution.requiresManualReview,
    manualReviewReasons: footprintResolution.manualReviewReasons,
    warnings: footprintResolution.warnings,
  };
  if (options.legacyWdoFlat === true) {
    const brackets = SPECIALTY.wdo.brackets;
    const bracket = brackets.find((b) => footprint <= b.maxSqFt) || brackets[brackets.length - 1];
    return { ...base, price: bracket.price, bracketLabel: bracket.maxSqFt === Infinity ? '>3500' : `<=${bracket.maxSqFt}` };
  }
  const { size, tier, unconfirmed } = wdoSizeTier(property, footprint);
  const wallClass = wdoWallClass(property, options);
  const { crawl, dropped } = wdoFoundation(property, options);
  const column = wdoTableColumn(crawl, wallClass);
  const wallsKnown = wallClass !== null;
  const { tiers, staffNoteMarker } = SPECIALTY.wdo.sizeTable;
  // An unconfirmed size sends the line to review, as a quote with no size does, with a note that says why.
  const notes = [
    unconfirmed ? `${staffNoteMarker} priced at the smallest size ($${tier[column]}): the address needs confirmation, so the looked-up home size is not used. Confirm the home size before sending.` : null,
    wdoStaffNote({ tier, column, wallsKnown, crawl, dropped }),
  ].filter(Boolean);
  return {
    ...base,
    ...(unconfirmed ? { requiresManualReview: true, manualReviewReasons: [...base.manualReviewReasons, 'wdo_home_size_unconfirmed'] } : {}),
    warnings: [...(base.warnings || []), ...notes],
    price: tier[column],
    sizeUsed: size,
    bracketLabel: tier.maxSqFt === Infinity ? `>${tiers[tiers.length - 2].maxSqFt}` : `<=${tier.maxSqFt}`,
    wdoConstructionClass: column,
    wdoConstructionKnown: wallsKnown || crawl,
  };
}

function normalizeFleaAreaSource(value) {
  const raw = String(value || '').trim().toUpperCase();
  if (['AI_ESTIMATE', 'CONFIRMED_SQ_FT', 'MEASURED_TURF', 'MANUAL_OVERRIDE', 'UNKNOWN'].includes(raw)) return raw;
  return 'UNKNOWN';
}

function fleaSourceLabel(source) {
  return {
    AI_ESTIMATE: 'AI estimate',
    CONFIRMED_SQ_FT: 'Confirmed Sq Ft',
    MEASURED_TURF: 'Measured turf',
    MANUAL_OVERRIDE: 'Manual override',
    UNKNOWN: 'Unknown',
  }[source] || 'Unknown';
}

function priceFleaExterior(areaSqFt, options = {}) {
  const cfg = SPECIALTY.flea.exterior || {};
  const area = Math.max(0, Math.round(Number(areaSqFt) || 0));
  const source = normalizeFleaAreaSource(options.source || options.fleaExteriorAreaSource || 'UNKNOWN');
  const warningForZero = 'Treatable lawn area must be confirmed before exterior flea pricing.';
  if (cfg.enabled === false || area <= 0) {
    return { areaSqFt: area, source, sourceLabel: fleaSourceLabel(source), initial: 0, followUp: 0, total: 0, priced: false, requiresCustomQuote: false, customQuoteReason: null, warning: area <= 0 ? warningForZero : null, warnings: area <= 0 ? [warningForZero] : [], needsConfirmation: area <= 0 };
  }
  if (area > Number(cfg.maxSqFt || 20000)) {
    const reason = 'Exterior flea treatment over 20,000 sq ft requires a custom quote';
    const warning = 'Properties above 20,000 sq ft require a custom quote due to product volume and treatment time.';
    return { areaSqFt: area, source, sourceLabel: fleaSourceLabel(source), initial: 0, followUp: 0, total: 0, priced: false, requiresCustomQuote: true, customQuoteReason: reason, warning, warnings: [warning], needsConfirmation: true };
  }
  if (source === 'UNKNOWN') {
    const warning = 'Exterior flea pricing needs a confirmed treatable lawn area.';
    return { areaSqFt: area, source, sourceLabel: fleaSourceLabel(source), initial: 0, followUp: 0, total: 0, priced: false, requiresCustomQuote: false, customQuoteReason: null, warning, warnings: [warning], needsConfirmation: true };
  }
  const tier = (cfg.tiers || []).find(t => area >= Number(t.min) && area <= Number(t.max));
  if (!tier) {
    const reason = 'Exterior flea treatment over 20,000 sq ft requires a custom quote';
    const warning = 'Properties above 20,000 sq ft require a custom quote due to product volume and treatment time.';
    return { areaSqFt: area, source, sourceLabel: fleaSourceLabel(source), initial: 0, followUp: 0, total: 0, priced: false, requiresCustomQuote: true, customQuoteReason: reason, warning, warnings: [warning], needsConfirmation: true };
  }
  const initial = Math.round(Number(tier.initial) || 0);
  const followUp = Math.round(Number(tier.followUp) || 0);
  const warnings = source === 'AI_ESTIMATE'
    ? ['AI estimate detected. Please confirm before finalizing the quote.', 'flea_exterior_area_ai_estimate_needs_confirmation']
    : [];
  return { areaSqFt: area, source, sourceLabel: fleaSourceLabel(source), initial, followUp, total: initial + followUp, priced: true, requiresCustomQuote: false, customQuoteReason: null, warning: warnings[0] || null, warnings, needsConfirmation: source === 'AI_ESTIMATE' };
}

function getFleaUrgencyMultiplier(urgency, afterHours = false) {
  const raw = String(urgency || 'STANDARD').trim().toUpperCase();
  return getOneTimeUrgencyMultiplier({
    urgency: raw === 'ROUTINE' || raw === 'STANDARD' ? 'NONE' : raw,
    afterHours,
  });
}

function isTruthyPricingFlag(value) {
  if (value === true) return true;
  if (value === false || value === undefined || value === null) return false;
  return ['TRUE', 'YES', 'Y', '1'].includes(String(value).trim().toUpperCase());
}

function fleaAdjustment(initial = 0, followUp = 0) {
  return { initial: Math.round(Number(initial) || 0), followUp: Math.round(Number(followUp) || 0) };
}

function normalizeFleaComplexity(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (['moderate', 'heavy'].includes(raw)) return raw;
  return 'light';
}

function fleaComplexityAdjustment(complexity, config = {}) {
  const configured = config?.[complexity] || {};
  if (configured.initial !== undefined || configured.followUp !== undefined || configured.followup !== undefined) {
    return fleaAdjustment(configured.initial, configured.followUp ?? configured.followup);
  }
  if (complexity === 'heavy') return fleaAdjustment(75, 35);
  if (complexity === 'moderate') return fleaAdjustment(35, 15);
  return fleaAdjustment(0, 0);
}

// Flea is sold ONLY as the two-visit Elimination Package (owner ruling
// 2026-09-03); a requested offer key is ignored — the single-visit knockdown
// offer no longer exists in the config or the defaults.
const FLEA_OFFER_KEY = 'flea_elimination_two_visit';
const RETIRED_FLEA_SINGLE_KEYS = new Set(['flea_knockdown_single', 'knockdown', 'single', 'one_visit']);

function fleaOfferConfig(cfg) {
  const configured = Array.isArray(cfg.offers)
    ? cfg.offers.find(offer => offer?.offerKey === FLEA_OFFER_KEY || offer?.offer_key === FLEA_OFFER_KEY)
    : null;
  const defaults = {
    service: 'flea_package',
    displayName: 'Flea Elimination Package',
    visitCount: 2,
    warrantyType: 'conditional_retreat',
    baseInitial: cfg.initial?.base ?? 225,
    floorInitial: cfg.initial?.floor ?? 185,
    baseFollowUp: cfg.followUp?.base ?? 125,
    floorFollowUp: cfg.followUp?.floor ?? 95,
    packageFloor: (cfg.initial?.floor ?? 185) + (cfg.followUp?.floor ?? 95),
    guaranteeWindowDaysAfterFollowUp: 30,
    maxIncludedRetreats: 1,
    exteriorAddOnMode: 'two_visit',
  };
  if (!configured) return defaults;
  return {
    ...defaults,
    ...configured,
    displayName: configured.displayName || configured.display_name || defaults.displayName,
    // Package-DEFINING fields are pinned, not configurable: the public
    // menu, the flea_tick completion profile (engine key flea_package), and
    // the customer copy all promise two visits with the conditional retreat
    // guarantee, so an admin edit of the row can move the prices but never
    // turn the package back into a one-visit sale or re-name the line's
    // service identity (GH codex #3845 r1 P1, r3 P1).
    service: defaults.service,
    visitCount: defaults.visitCount,
    warrantyType: defaults.warrantyType,
    guaranteeWindowDaysAfterFollowUp: defaults.guaranteeWindowDaysAfterFollowUp,
    maxIncludedRetreats: defaults.maxIncludedRetreats,
    exteriorAddOnMode: defaults.exteriorAddOnMode,
    baseInitial: configured.baseInitial ?? configured.base_initial ?? defaults.baseInitial,
    floorInitial: configured.floorInitial ?? configured.floor_initial ?? defaults.floorInitial,
    baseFollowUp: configured.baseFollowUp ?? configured.base_follow_up ?? defaults.baseFollowUp,
    floorFollowUp: configured.floorFollowUp ?? configured.floor_follow_up ?? defaults.floorFollowUp,
    packageFloor: configured.packageFloor ?? configured.package_floor ?? defaults.packageFloor,
  };
}

// Flea interior size basis. 'total_living_area' is the live rule; 'ground_floor'
// is the pre-2026-11-26 rule (living area / stories), kept ONLY so a stored
// estimate quoted that way replays at the price it was sent at.
const FLEA_SIZE_BASIS_TOTAL = 'total_living_area';
const FLEA_SIZE_BASIS_GROUND_FLOOR = 'ground_floor';

// The size a whole-home service steps on: the home's total living area (flea interior, bed bug treatment; owner 2026-11-26
// "whole home"). Same result shape as resolvePestFootprint. Order: the living-area inputs
// first (homeSqFt, livingAreaSqFt; see the provenance flags below), then a measured ground-floor footprint
// scaled up by the story count (a footprint alone is the best evidence left
// of the whole home; buildingSqFt is a footprint too and scales the same way).
// footprintUnknown (an association
// aggregate whose summed living area is not one home) keeps the pest
// footprint rules untouched: explicit footprint only, else the 2,000 fallback
// with manual review.
function resolveWholeHomeSize(property = {}) {
  // The profile clears footprintUnknown when a measured footprint exists, so the engine also passes the original flag.
  if (property.footprintUnknown === true || property.wholeHomeFootprintUnknown === true) {
    return resolvePestFootprint({ ...property, footprintUnknown: true });
  }
  // The public quote route substituted its 2,000 sq ft default for a missing home size and passes the server lookup's measured
  // whole home beside it (route-set, never from a client body): the measured value is the home, the default is not.
  if (property.fleaHomeSqFtIsDefault === true && positiveFiniteNumber(property.fleaMeasuredHomeSqFt) !== null) {
    return {
      footprint: Math.round(positiveFiniteNumber(property.fleaMeasuredHomeSqFt)),
      source: 'lookup_measured_home',
      wasDefaulted: false,
      requiresManualReview: false,
      manualReviewReasons: [],
      warnings: [],
      // The size the request posted, which the measured home replaced. It rides onto a bed bug or rodent guarantee row under the key
      // the flea row gave it (priceFlea writes its own): a revision of the sent quote compares it to tell whether the operator
      // edited the size (estimate-flea-size-replay generateWithFleaRecord).
      postedSizeFields: Number(property.homeSqFt) > 0 ? { fleaPostedHomeSqFt: Math.round(Number(property.homeSqFt)) } : {},
    };
  }
  const stories = positiveStories(property.stories);
  const scaled = (value) => {
    const parsed = positiveFiniteNumber(value);
    return parsed === null ? null : Math.max(1, Math.round(parsed * stories));
  };
  // homeSqFt and livingAreaSqFt are the home's total living area; a supplied footprint never beats them. The Intelligence
  // Bar cannot tell a building footprint from a living area in buildingSqFt (its lookup credential certifies buildingSqFt
  // from the property's home_sqft, a living area), and it aliases buildingSqFt into homeSqFt, so that alias is read as a
  // living area: the reading that never inflates a quote. buildingSizeMeasured is not read either (the tool defaults it
  // to false beside a real homeSqFt). Through generateEstimate only a SUPPLIED footprint counts: the profile's footprint
  // is homeSqFt / stories when none was supplied; a direct caller's footprint fields are read as given.
  const suppliedFootprint = Object.prototype.hasOwnProperty.call(property, 'wholeHomeExplicitFootprint')
    ? [['footprintSqFt', property.wholeHomeExplicitFootprint, scaled]]
    : [['footprint', property.footprint, scaled], ['footprintSqFt', property.footprintSqFt, scaled]];
  // homeSqFt equal to buildingSqFt may be the Intelligence Bar's alias of a building measurement rather than a living area.
  // An explicit livingAreaSqFt wins over it. Otherwise the supplied value prices as a living area (never inflated) and the
  // line routes to review on a multi-story home: an unclear size never raises the price without review. A supplied footprint
  // x stories is used only when there is no homeSqFt, livingAreaSqFt or buildingSqFt value at all (a true footprint-only input).
  const homeIsBuildingAlias = Number(property.buildingSqFt) > 0 && Number(property.homeSqFt) === Number(property.buildingSqFt);
  const aliases = [
    ...(homeIsBuildingAlias ? [['livingAreaSqFt', property.livingAreaSqFt, positiveFiniteNumber]] : []),
    ['homeSqFt', property.homeSqFt, positiveFiniteNumber],
    ['livingAreaSqFt', property.livingAreaSqFt, positiveFiniteNumber],
    ['buildingSqFt', property.buildingSqFt, positiveFiniteNumber],
    ...suppliedFootprint,
  ];
  for (const [source, value, parser] of aliases) {
    const parsed = parser(value);
    if (parsed !== null) {
      return { footprint: parsed, source, wasDefaulted: false, requiresManualReview: false, manualReviewReasons: [], warnings: [] };
    }
  }
  // Nothing usable. resolvePestFootprint reads the same fields with the same
  // positive-number test, so it reaches the same dead end and returns the
  // shared 2,000 fallback with its review reasons.
  return resolvePestFootprint(property);
}

// The home size the rodent guarantee tiers on, and the fields its line carries about that size (lineFields).
// Live rule: the home's total living area. A caller's own homeSqFt (the Admin V2 path passes the profile's) is the total living
// area and is read as given, with one exception: when the server lookup's measured home replaced the route's placeholder, a
// caller's copy of that same placeholder is not a size, and the measured home tiers the guarantee as it sizes the other lines.
// Without a caller size: the shared resolver's size, null when the property carries no size evidence (the 2,000 fallback is not a
// measurement). The caller passes the story count the guarantee prices with in property.stories, so a footprint is scaled by the
// same count that picks the tier.
// lineFields: the size evidence a bed bug row carries (basis, size, source, and the posted size a measured home
// replaced: the replay restores the measurement from the row, estimate-flea-size-replay.js), plus the resolver's review reasons
// and warnings when there is no usable size or the size may be the ground floor only.
// Ground-floor basis (a quote priced before the rule, property.wholeHomeSizingLegacy, or a commercial building): the caller's
// size, else the profile's ground-floor footprint, exactly as the guarantee read it then, and no added field.
function resolveGuaranteeHomeSize(property = {}, callerHomeSqFt) {
  if (wholeHomeBasisOf(property) === HOME_SIZE_BASIS_GROUND_FLOOR) return { homeSqFt: callerHomeSqFt || property.footprint || null, lineFields: {} };
  const sized = resolveWholeHomeBasisSize(property);
  const callerIsPlaceholder = sized.source === 'lookup_measured_home' && Number(callerHomeSqFt) === Number(property.homeSqFt);
  if (callerHomeSqFt && !callerIsPlaceholder) {
    return {
      homeSqFt: callerHomeSqFt,
      lineFields: {
        homeSizeBasis: HOME_SIZE_BASIS_TOTAL, footprintUsed: positiveFiniteNumber(callerHomeSqFt), footprintSource: 'service_home_sqft', footprintWasDefaulted: false,
      },
    };
  }
  // The resolver's own reasons (no usable size at all: the 2,000 fallback) and the unclear-size reason alike.
  const manualReviewReasons = uniqueList([...sized.manualReviewReasons, ...sized.sizeReviewReasons]);
  return {
    homeSqFt: sized.wasDefaulted ? null : sized.footprint,
    lineFields: {
      homeSizeBasis: sized.homeSizeBasis, footprintUsed: sized.footprint, footprintSource: sized.source, footprintWasDefaulted: sized.wasDefaulted,
      ...sized.postedSizeFields,
      ...(manualReviewReasons.length
        ? { requiresManualReview: true, manualReviewReasons, warnings: uniqueList([...sized.warnings, ...sized.sizeWarnings]) }
        : {}),
    },
  };
}

// The size the bed bug treatment prices on, under the basis the estimate was priced with. Live rule:
// the total living area. A quote priced before the rule (property.wholeHomeSizingLegacy): the ground-floor footprint
// (resolvePestFootprint, the code it was sold on). Same shape as resolvePestFootprint, plus homeSizeBasis and the review reason
// and warning for a size that may be the ground floor only (sizeReviewReasons / sizeWarnings: always lists, empty when the size
// is clear and on the ground-floor basis). They stay separate from the resolver's own lists so each caller keeps its reason order.
function resolveWholeHomeBasisSize(property = {}) {
  if (wholeHomeBasisOf(property) === HOME_SIZE_BASIS_GROUND_FLOOR) {
    return { ...resolvePestFootprint(property), homeSizeBasis: HOME_SIZE_BASIS_GROUND_FLOOR, sizeReviewReasons: [], sizeWarnings: [] };
  }
  const resolution = resolveWholeHomeSize(property);
  const unclear = wholeHomeSizeSourceUnclear(property, resolution);
  return {
    ...resolution,
    homeSizeBasis: HOME_SIZE_BASIS_TOTAL,
    sizeReviewReasons: unclear ? ['home_size_source_unclear'] : [],
    sizeWarnings: unclear ? [HOME_SIZE_UNCLEAR_WARNING] : [],
  };
}

// Home size that may be the ground floor only (a buildingSqFt measurement, or the Intelligence Bar's alias of it in homeSqFt,
// on a multi-story home): priced as a living area, never inflated, but a person confirms the total living area before it
// goes out. Decided from the inputs, so every entry point (compute_estimate, the draft path, a replay) agrees.
function wholeHomeSizeSourceUnclear(property, resolution) {
  return positiveStories(property.stories) > 1
    && (resolution.source === 'buildingSqFt'
      || (resolution.source === 'homeSqFt' && Number(property.buildingSqFt) > 0 && Number(property.homeSqFt) === Number(property.buildingSqFt)));
}

const FLEA_LARGE_HOME_CAP_SQFT = 4000;
const FLEA_LARGE_HOME_REVIEW_REASON = 'flea_home_over_4000_sqft_review';
const FLEA_LARGE_HOME_WARNING =
  'Home size exceeds the 4,000 sq ft flea pricing table cap; confirm labor and product volume before sending.';

// Flea footprint adjustments plateau flat at $525 above 4,000 sq ft; flag oversized homes for office check.
function applyFleaLargeHomeReview(result) {
  if (!(result.footprintUsed > FLEA_LARGE_HOME_CAP_SQFT)) return result;
  result.requiresManualReview = true;
  result.manualReviewReasons = uniqueList([...result.manualReviewReasons, FLEA_LARGE_HOME_REVIEW_REASON]);
  result.warnings = uniqueList([...result.warnings, FLEA_LARGE_HOME_WARNING]);
  result.warning = result.warnings[0] || null;
  return result;
}

function priceFlea(property = {}) {
  const cfg = SPECIALTY.flea;
  const services = property.services || {};
  const fleaOptions = typeof services.flea === 'object' && services.flea !== null ? services.flea : {};
  const offerKey = FLEA_OFFER_KEY;
  const offer = fleaOfferConfig(cfg);
  // A caller that still asks for the retired single-visit knockdown is not
  // silently repriced: the package prices, but the line routes to review so
  // a person confirms the two-visit scope before it reaches a customer
  // (pre-push codex P0). Absent/unknown keys are the ordinary default.
  const requestedOfferKey = String(
    property.fleaOfferKey ?? property.offerKey ?? services.fleaOfferKey ?? fleaOptions.offerKey ?? fleaOptions.fleaOfferKey ?? ''
  ).trim().toLowerCase();
  const singleVisitRequested = RETIRED_FLEA_SINGLE_KEYS.has(requestedOfferKey);
  // The interior package is sized on the home's TOTAL living area (owner ruling
  // 2026-11-26 "whole home"): fleas live on every floor, so a 3,000 sq ft
  // two-story home prices like a 3,000 sq ft one-story home. A stored estimate
  // that was quoted on the ground-floor footprint replays with fleaSizeBasis
  // 'ground_floor' (estimate-flea-size-replay.js) and keeps its price.
  const fleaSizeBasis = property.fleaSizeBasis === FLEA_SIZE_BASIS_GROUND_FLOOR
    ? FLEA_SIZE_BASIS_GROUND_FLOOR
    : FLEA_SIZE_BASIS_TOTAL;
  const footprintResolution = fleaSizeBasis === FLEA_SIZE_BASIS_GROUND_FLOOR
    ? resolvePestFootprint({
      ...property,
      homeSqFt: property.homeSqFt
        ? Math.round(Number(property.homeSqFt) / Number(property.stories || 1))
        : property.homeSqFt,
    })
    : resolveWholeHomeSize(property);
  // Named `footprint` for the adjustment table (its keys keep the name), but
  // under the whole-home basis it is the total living area, not a footprint.
  const footprint = footprintResolution.footprint;
  const lotSqFt = Number(property.lotSqFt ?? property.lotSizeSqFt ?? 7500) || 7500;
  const features = property.features || {};
  const treeDensity = String(property.treeDensity ?? features.trees ?? 'light').toLowerCase();
  const landscapeComplexity = String(property.landscapeComplexity ?? features.complexity ?? 'simple').toLowerCase();
  const infestationComplexity = normalizeFleaComplexity(
    property.fleaComplexity
    ?? property.infestationComplexity
    ?? services.fleaComplexity
    ?? fleaOptions.complexity
    ?? fleaOptions.fleaComplexity
  );
  const exteriorSourceSuspected = isTruthyPricingFlag(
    property.fleaExteriorSourceSuspected
    ?? property.exteriorSourceSuspected
    ?? services.fleaExteriorSourceSuspected
    ?? fleaOptions.exteriorSourceSuspected
  );
  const exteriorSelected = !!(property.fleaExterior || services.fleaExterior || fleaOptions.fleaExterior);
  const exteriorArea = Number(property.fleaExteriorAreaSqFt ?? services.fleaExteriorAreaSqFt ?? fleaOptions.fleaExteriorAreaSqFt ?? 0) || 0;
  const exteriorSource = normalizeFleaAreaSource(
    property.fleaExteriorAreaSource
    ?? services.fleaExteriorAreaSource
    ?? fleaOptions.fleaExteriorAreaSource
    ?? (exteriorSelected && exteriorArea > 0 ? 'MANUAL_OVERRIDE' : 'UNKNOWN')
  );
  const exterior = exteriorSelected ? priceFleaExterior(exteriorArea, { source: exteriorSource }) : priceFleaExterior(0, { source: exteriorSource });
  const hasPricedExteriorFleaSpray = exteriorSelected && exterior.priced === true;

  const footprintAdj = fleaAdjustment(
    interpolate(footprint, cfg.footprintAdjustments?.initial || [], 'at', 'adj'),
    interpolate(footprint, cfg.footprintAdjustments?.followUp || [], 'at', 'adj')
  );
  const lotAdj = fleaAdjustment(0, 0);
  const treeCfg = cfg.treeDensityAdjustments?.[treeDensity] || cfg.treeDensityAdjustments?.light || {};
  const complexityCfg = cfg.landscapeComplexityAdjustments?.[landscapeComplexity] || cfg.landscapeComplexityAdjustments?.simple || {};
  const treeDensityAdj = hasPricedExteriorFleaSpray ? fleaAdjustment(treeCfg.initial, treeCfg.followUp) : fleaAdjustment(0, 0);
  const landscapeComplexityAdj = hasPricedExteriorFleaSpray ? fleaAdjustment(complexityCfg.initial, complexityCfg.followUp) : fleaAdjustment(0, 0);
  const infestationComplexityAdj = fleaComplexityAdjustment(infestationComplexity, cfg.complexityAdjustments);

  const baseInitial = Math.round(Number(offer.baseInitial) || 225);
  const baseFollowUp = Math.round(Number(offer.baseFollowUp) || 0);
  const baseFloorInitial = Math.round(Number(offer.floorInitial) || 185);
  const baseFloorFollowUp = Math.round(Number(offer.floorFollowUp) || 0);
  const pricedExteriorInitial = offer.exteriorAddOnMode === 'none' ? 0 : exterior.initial;
  const pricedExteriorFollowUp = offer.exteriorAddOnMode === 'two_visit' ? exterior.followUp : 0;
  const rawInitial = Math.max(baseFloorInitial, baseInitial + footprintAdj.initial + lotAdj.initial + treeDensityAdj.initial + landscapeComplexityAdj.initial + infestationComplexityAdj.initial) + pricedExteriorInitial;
  const rawFollowUp = offer.visitCount > 1
    ? Math.max(baseFloorFollowUp, baseFollowUp + footprintAdj.followUp + lotAdj.followUp + treeDensityAdj.followUp + landscapeComplexityAdj.followUp + infestationComplexityAdj.followUp) + pricedExteriorFollowUp
    : 0;
  const urgencyMultiplier = getFleaUrgencyMultiplier(property.urgency ?? fleaOptions.urgency, property.afterHours ?? fleaOptions.afterHours);
  const isRecurringCustomer = (
    isTruthyPricingFlag(property.isRecurringCustomer)
    || isTruthyPricingFlag(property.recurringCustomer)
    || isTruthyPricingFlag(fleaOptions.isRecurringCustomer)
    || isTruthyPricingFlag(fleaOptions.recurringCustomer)
  );
  const rawTotal = rawInitial + rawFollowUp;
  const discounted = applyOneTimeRecurringCustomerDiscount(rawTotal, { isRecurringCustomer });
  const recurringCustomerMultiplier = 1 - discounted.rate;
  const packageFloor = Math.round(Number(offer.packageFloor) || (baseFloorInitial + baseFloorFollowUp));
  const discountedStandard = Math.max(packageFloor, discounted.price);
  const rushPremium = Math.round(rawTotal * Math.max(0, urgencyMultiplier - 1));
  const total = Math.round(discountedStandard + rushPremium);
  const initial = rawTotal > 0 ? Math.round(total * (rawInitial / rawTotal)) : 0;
  const followUp = total - initial;
  const exteriorDetail = exteriorSelected && exterior.areaSqFt > 0
    ? `Exterior flea spray — ${exterior.areaSqFt.toLocaleString()} sf${exterior.source === 'AI_ESTIMATE' ? ' AI estimate' : ''}`
    : null;
  const manualReviewReasons = [...footprintResolution.manualReviewReasons];
  // Home size that may be the ground floor only (a buildingSqFt measurement, or the Intelligence Bar's alias of it in homeSqFt,
  // on a multi-story home): priced as a living area, never inflated, but a person confirms the total living area before it
  // goes out. Decided here from the inputs, so every entry point (compute_estimate, the draft path, a replay) agrees.
  const homeSizeSourceUnclear = fleaSizeBasis === FLEA_SIZE_BASIS_TOTAL && wholeHomeSizeSourceUnclear(property, footprintResolution);
  if (homeSizeSourceUnclear) manualReviewReasons.push('flea_home_size_source_unclear');
  if (exteriorSelected && exterior.source === 'UNKNOWN') {
    manualReviewReasons.push('flea_exterior_area_source_unknown');
  }
  if (exteriorSelected && exterior.source === 'AI_ESTIMATE') {
    manualReviewReasons.push('flea_exterior_area_ai_estimate_needs_confirmation');
  }
  if (exterior.requiresCustomQuote) {
    manualReviewReasons.push('flea_exterior_area_custom_quote_required');
  }
  if (singleVisitRequested) {
    manualReviewReasons.push('flea_single_visit_offer_retired');
  }
  const warnings = uniqueList([
    ...footprintResolution.warnings,
    ...(homeSizeSourceUnclear ? ['Home size may be ground floor only: confirm total living area before sending.'] : []),
    ...(exteriorSelected ? (exterior.warnings || []) : []),
    ...(exteriorSourceSuspected && !exteriorSelected ? ['Exterior flea source suspected; guarantee scope is limited to treated interior areas.'] : []),
    ...(singleVisitRequested ? ['A single-visit flea knockdown was requested; flea is sold only as the two-visit Elimination Package — confirm the scope before sending.'] : []),
  ]);
  const guaranteeScope = exteriorSelected && hasPricedExteriorFleaSpray
    ? 'interior_and_treated_exterior_zones'
    : 'interior_only';
  const guaranteeExclusions = uniqueList([
    ...(exteriorSourceSuspected && !exteriorSelected ? ['exterior_source_declined'] : []),
    ...(offer.warrantyType === 'conditional_retreat'
      ? ['untreated_pets', 'prep_not_completed', 'missed_follow_up', 'untreated_or_inaccessible_areas', 'reintroduction_after_service']
      : []),
  ]);
  const warrantyLabel = offer.warrantyType === 'conditional_retreat'
    ? 'Conditional retreat guarantee'
    : 'No retreat warranty included';
  // Top-level `name` like every sibling one-time pricer (roach, mosquito,
  // bed bug): the public breakdown labels a raw engine line from its
  // top-level fields and maps a bare service key to the category label,
  // so a display-only name rendered the row as "One-Time Pest Control".
  const packageName = 'Flea Elimination Package — 2 visits';

  return applyFleaLargeHomeReview({
    service: offer.service,
    name: packageName,
    serviceKey: 'flea',
    billingCadence: 'one_time',
    offerKey,
    pricingConfigKey: 'flea_2026_v1',
    visits: offer.visitCount,
    initial,
    followUp,
    total,
    base: { initial: baseInitial, followUp: baseFollowUp },
    adjustments: {
      footprint: footprintAdj,
      lot: lotAdj,
      treeDensity: treeDensityAdj,
      landscapeComplexity: landscapeComplexityAdj,
      infestationComplexity: infestationComplexityAdj,
      exteriorArea: { areaSqFt: exterior.areaSqFt, source: exterior.source, initial: pricedExteriorInitial, followUp: pricedExteriorFollowUp, total: pricedExteriorInitial + pricedExteriorFollowUp, status: exteriorSelected ? (exterior.priced ? 'priced' : 'requires_confirmation') : 'not_included' },
    },
    modifiers: { urgencyMultiplier, recurringCustomerMultiplier, rushPremium },
    display: {
      name: packageName,
      detail: `$${initial} initial + $${followUp} follow-up`,
      exteriorDetail,
    },
    detail: `$${initial} initial + $${followUp} follow-up`,
    exteriorDetail,
    scope: 'Exterior flea treatment is applied to eligible targeted outdoor areas where flea activity is likely, such as shaded pet resting areas, under decks, kennels, foundation edges, mulch beds, and other approved areas. Final treatment area is subject to technician confirmation and product label directions.',
    requiresCustomQuote: !!exterior.requiresCustomQuote,
    quoteRequired: !!exterior.requiresCustomQuote,
    customQuoteReason: exterior.customQuoteReason || null,
    reason: exterior.customQuoteReason || null,
    warning: warnings[0] || null,
    warnings,
    requiresManualReview: footprintResolution.requiresManualReview || homeSizeSourceUnclear || singleVisitRequested || !!(exteriorSelected && (exterior.needsConfirmation || exterior.requiresCustomQuote)),
    manualReviewReasons: uniqueList(manualReviewReasons),
    areaSource: exterior.source,
    footprintUsed: footprint,
    footprintSource: footprintResolution.source,
    footprintWasDefaulted: footprintResolution.wasDefaulted,
    // The size the interior package was stepped on and the rule that chose it.
    // fleaSizeBasis rides onto the stored row: the replay reads it to keep a
    // sent estimate on the rule it was quoted under.
    interiorSizeSqFt: footprint,
    fleaSizeBasis,
    // The size the request posted when the route replaced it with the server lookup's measured home: a revision of the sent quote
    // compares it to tell whether the operator edited the size (estimate-flea-size-replay generateWithFleaRecord).
    ...(property.fleaHomeSqFtIsDefault === true && Number(property.homeSqFt) > 0 ? { fleaPostedHomeSqFt: Math.round(Number(property.homeSqFt)) } : {}),
    infestationComplexity,
    warrantyType: offer.warrantyType,
    warrantyLabel,
    guaranteeWindowDaysAfterFollowUp: offer.guaranteeWindowDaysAfterFollowUp || null,
    maxIncludedRetreats: offer.maxIncludedRetreats || 0,
    guaranteeScope,
    guaranteeStatus: exteriorSourceSuspected && !exteriorSelected ? 'limited' : (offer.warrantyType === 'conditional_retreat' ? 'eligible_with_conditions' : 'none'),
    guaranteeExclusions,
    prepChecklistRequired: offer.warrantyType === 'conditional_retreat',
    petSourceAttestationRequired: offer.warrantyType === 'conditional_retreat',
    exteriorStatus: exteriorSelected ? (exterior.priced ? 'priced' : 'requires_confirmation') : 'not_included',
    raw: { initial: rawInitial, followUp: rawFollowUp, total: rawTotal },
    fleaExteriorZones: property.fleaExteriorZones || services.fleaExteriorZones || fleaOptions.fleaExteriorZones || [],
    discountHandledByPricingFunction: true,
    recurringCustomerDiscountRate: discounted.rate,
    subtotalBeforeRecurringCustomerDiscount: rawTotal,
    discountedStandard,
  });
}

function priceTopDressing(lawnSqFt, depth = 'eighth', _hasRecurringLawn = false) {
  const lawnEst = Number(lawnSqFt) || 0;
  const k = lawnEst / 1000;
  const cfg = SPECIALTY.topDressing[depth];

  const materialCost = depth === 'eighth'
    ? (k * 1.04 * cfg.sandRate + k * cfg.deliveryRate)
    : (k * 2.08 * cfg.sandRate + k * cfg.deliveryRate);
  const laborMin = depth === 'eighth' ? (lawnEst / 130 + 30) : (lawnEst / 130 * 1.5 + 45);
  const laborCostVal = GLOBAL.LABOR_RATE * laborMin / 60;
  let price = Math.round((materialCost + laborCostVal) / cfg.marginDivisor);
  price = Math.max(cfg.floor, price);

  const estimatedOnSiteMinutes = Math.round(laborMin);
  return {
    service: 'top_dressing',
    depth,
    lawnSqFt: Math.round(lawnEst),
    price,
    materialCost: roundMoney(materialCost),
    estimatedOnSiteMinutes,
  };
}

function normalizeDethatchingChoice(value, choices, fallback, warningCode) {
  const raw = normalizeToken(value || fallback);
  if (Object.prototype.hasOwnProperty.call(choices || {}, raw)) {
    return { key: raw, warning: null };
  }
  return { key: fallback, warning: warningCode };
}

function normalizeDethatchingGrassType(options = {}) {
  const requestedGrassType = options.grassType ?? options.track ?? options.turfTrack ?? options.grassTrack;
  if (!hasValue(requestedGrassType)) {
    return {
      requestedGrassType,
      grassType: 'unknown',
      isStAugustine: false,
      isKnown: false,
      warnings: ['grass_type_not_recorded'],
    };
  }

  const raw = normalizeToken(requestedGrassType);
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
    parseNonNegativeMeasurement(options.thatchProbe1Inches),
    parseNonNegativeMeasurement(options.thatchProbe2Inches),
    parseNonNegativeMeasurement(options.thatchProbe3Inches),
  ];
  const validProbeValues = probeValues.filter(value => value !== null);
  const explicitDepth = parseNonNegativeMeasurement(options.thatchDepthInches);
  const averageDepth = explicitDepth !== null
    ? explicitDepth
    : (validProbeValues.length > 0
      ? validProbeValues.reduce((sum, value) => sum + value, 0) / validProbeValues.length
      : null);
  const warnings = [];
  if (validProbeValues.length > 0 && validProbeValues.length < 3) {
    warnings.push('partial_thatch_probe_readings');
  }
  if ((optionBooleanTrue(options.requireThatchDepth) || optionBooleanTrue(options.requireThatchProbe)) && averageDepth === null) {
    warnings.push('thatch_depth_not_recorded');
  }
  return {
    thatchDepthInches: averageDepth === null ? null : roundMoney(averageDepth),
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
  const raw = typeof value === 'string' ? normalizeToken(value) : '';
  return DETHATCHING_MANAGER_APPROVAL_REASONS.has(raw) ? raw : null;
}

function priceDethatching(lawnSqFt, options = {}) {
  const cfg = SPECIALTY.dethatching;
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
  const debrisRemovalRequested = optionBooleanTrue(options.debrisRemovalIncluded);
  const cleanupLevel = cleanupChoice.key === 'none' && debrisRemovalRequested ? 'light' : cleanupChoice.key;
  const cleanup = cfg.cleanup[cleanupLevel] || cfg.cleanup.none;
  const debrisRemovalIncluded = debrisRemovalRequested || cleanupLevel !== 'none';
  const manuallyEnteredLawnSqFt = options.manuallyEnteredLawnSqFt ?? null;
  const equipmentMetadata = {
    ...(cfg.equipment || {}),
    internalOnly: true,
  };
  const grass = normalizeDethatchingGrassType(options);
  if (lawnEst <= 0) {
    return {
      service: 'dethatching',
      lawnSqFt: 0,
      manuallyEnteredLawnSqFt,
      price: null,
      estimatedPrice: null,
      basePrice: null,
      cleanupLevel,
      requestedCleanupLevel: cleanupChoice.key,
      cleanupLabel: cleanup.label,
      debrisRemovalIncluded,
      access: accessChoice.key,
      grassType: grass.grassType,
      requestedGrassType: grass.requestedGrassType,
      requiresManualReview: true,
      manualReviewReasons: ['missing_dethatching_area_sqft'],
      quoteRequired: true,
      requiresMeasurement: true,
      requiresCustomQuote: true,
      autoQuoteRequiresAdminApproval: true,
      customQuoteReason: 'missing_dethatching_area_sqft',
      reason: 'Lawn sq ft is required to price dethatching.',
      warnings: uniqueList([
        cleanupChoice.warning,
        accessChoice.warning,
        'missing_dethatching_area_sqft',
        ...grass.warnings,
      ]),
      equipmentMetadata,
      detail: 'Lawn sq ft required',
    };
  }
  const probe = resolveDethatchingProbe(options);
  const timeModel = cfg.timeModel || {};
  const basePrimaryMin = lawnEst / (timeModel.primaryPassSqFtPerMin || 100);
  const baseCrossMin = lawnEst / (timeModel.crossPassSqFtPerMin || 200);
  const setupMin = Number(timeModel.setupMin || 30);
  const cleanupMin = (lawnEst / 1000) * cleanup.minutesPer1K;
  const accessMin = cfg.accessMinutes[accessChoice.key] || 0;
  const timeMin = basePrimaryMin + baseCrossMin + setupMin + cleanupMin + accessMin;
  const laborCostVal = GLOBAL.LABOR_RATE * timeMin / 60;
  const materialCost = (lawnEst / 1000) * cfg.materialPer1K;
  const cleanupPriceAdder = (lawnEst / 1000) * cleanup.pricePer1K;
  const equipmentCost = Number(cfg.equipCost) || 0;
  const rawCost = laborCostVal + materialCost + equipmentCost;
  const basePrice = Math.max(cfg.floor, Math.round(rawCost / cfg.marginDivisor));
  const calculatedPrice = Math.round(basePrice + cleanupPriceAdder);
  const managerApproved = optionBooleanTrue(allowedPricerValue(options, 'managerApproved'));
  const managerApprovalOverrideReason = normalizeDethatchingManagerApprovalReason(allowedPricerValue(options, 'managerApprovalReason'));
  const requiresManagerApproval = !!(cfg.manualReview?.stAugustineRequiresApproval && grass.isStAugustine);
  const warnings = uniqueList([
    cleanupChoice.warning,
    accessChoice.warning,
    ...grass.warnings,
    ...probe.warnings,
    cleanupLevel === 'none' && !debrisRemovalIncluded ? 'base_price_excludes_bagging_or_debris_hauling' : null,
    requiresManagerApproval ? 'Dethatching St. Augustine / Floratam can damage stolons. Manager approval required.' : null,
  ]);
  const manualReviewReasons = [];
  const largeLawnSqFt = Number(cfg.manualReview?.largeLawnSqFt || 10000);
  const heavyCleanupSqFt = Number(cfg.manualReview?.heavyCleanupSqFt || 6000);

  if (lawnEst >= largeLawnSqFt) manualReviewReasons.push('large_lawn_dethatching_manual_review');
  if (cleanupLevel === 'heavy' && lawnEst >= heavyCleanupSqFt) manualReviewReasons.push('heavy_cleanup_required');
  if (accessChoice.key === 'difficult') manualReviewReasons.push('difficult_access_dethatching');
  if (grass.grassType === 'unknown') manualReviewReasons.push('unknown_grass_dethatching_review');
  if ((optionBooleanTrue(options.requireThatchDepth) || optionBooleanTrue(options.requireThatchProbe)) && probe.thatchDepthInches === null) {
    manualReviewReasons.push('thatch_depth_not_recorded');
  }
  if (requiresManagerApproval && !managerApproved) {
    manualReviewReasons.push('st_augustine_dethatching_manager_approval_required');
  }
  if (requiresManagerApproval && managerApproved && !managerApprovalOverrideReason) {
    manualReviewReasons.push('st_augustine_dethatching_manager_approval_reason_missing');
  }
  if (optionBooleanTrue(options.isCommercial) || normalizeToken(options.propertyType) === 'commercial') {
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
  const manualReviewReasonList = uniqueList(manualReviewReasons);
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

  const blockReason = approvalBlockReason || manualReviewBlockReason;
  return {
    service: 'dethatching',
    lawnSqFt: lawnEst,
    manuallyEnteredLawnSqFt,
    price: quoteRequired ? null : calculatedPrice,
    estimatedPrice: calculatedPrice,
    basePrice,
    rawCost: roundMoney(rawCost),
    timeMin: roundMoney(timeMin),
    estimatedOnSiteMinutes: Math.round(timeMin),
    laborCost: roundMoney(laborCostVal),
    materialCost: roundMoney(materialCost),
    equipmentCost: roundMoney(equipmentCost),
    cleanupLevel,
    requestedCleanupLevel: cleanupChoice.key,
    cleanupLabel: cleanup.label,
    cleanupMin: roundMoney(cleanupMin),
    cleanupPriceAdder: roundMoney(cleanupPriceAdder),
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
    customQuoteReason: blockReason,
    reason: blockReason,
    requiresManagerApproval,
    managerApproved,
    managerApprovalSatisfied,
    managerApprovalReason: requiresManagerApproval ? 'st_augustine_dethatching' : null,
    managerApprovalOverrideReason,
    warnings,
    warning: requiresManagerApproval
      ? 'Dethatching St. Augustine / Floratam can damage stolons. Manager approval required.'
      : null,
    equipmentMetadata,
    detail: detailParts.join(' | '),
  };
}

// ============================================================
// AREA ADD-ON TREATMENTS (cost-plus, tiered by treated area)
// ============================================================
const AREA_ADDON_VISIT_CONTEXTS = ['standalone', 'sameTripAddOn'];
// Module-private bypass symbol for standalone Fire Ant (GATE_ESTIMATOR_NEW_SERVICES_V1), so external callers and JSON
// inputs can never pass a truthy flag to circumvent GATE_AREA_ADDONS on priceAreaAddOn.
const BYPASS_AREA_ADDON_GATE = Symbol('bypassAreaAddonGate');

// What a line says about its visit. One own visit carries ONE drive allowance
// for every add-on on it (priceAreaAddOnList): the line that carries it says
// "Own visit", the others say they ride on that same visit.
function areaAddOnVisitDetail(visitContext, carriesDrive) {
  if (visitContext === 'sameTripAddOn') return 'Same visit as a booked service';
  return carriesDrive ? 'Own visit' : 'Own visit, shared with the other add-ons';
}

// Gate enforcement lives here, the deepest chokepoint, like
// GATE_BERMUDA_SUPPRESSION in priceLawnCare: the estimate engine, persisted
// engineInputs replays and direct callers all hit the same wall. Read at call
// time so a gate flip takes effect without a restart. failClosed rides the
// persistence rethrow rail, never CLIENT_FALLBACK.
function assertAreaAddOnsEnabled() {
  if (require('../../config/feature-gates').gateEnvValue('GATE_AREA_ADDONS')) return;
  const err = new Error('Area add-on treatments are not enabled on this environment (GATE_AREA_ADDONS) - remove the add-on or flip the gate.');
  err.statusCode = 400;
  err.code = 'AREA_ADDONS_GATED';
  err.failClosed = true;
  throw err;
}

// Round UP to the next price ending in 9 ($95.40 -> $99, $99 stays $99).
function roundUpToNine(value) {
  return Math.ceil((value - 9) / 10) * 10 + 9;
}

// Plain data only: a class instance, array, Date or null is not an add-on
// entry or options bag.
function isPlainAreaAddOnObject(value) {
  if (Object.prototype.toString.call(value) !== '[object Object]') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// The ONE validator for an add-on request. priceAreaAddOn (direct callers) and
// the estimate engine's services.areaAddOns block both call it, so the rules
// cannot drift between the two doors: known key (exact, case-sensitive),
// visitContext and a positive area for tiered keys. An area above the largest
// tier is VALID input (it prices as a custom quote), not an error. Version 1
// sells one application per estimate, so there is no count to validate. It
// does not check the gate and prices nothing.
function normalizeAreaAddOnInput(addOnKey, options = {}) {
  assertEnum(addOnKey, Object.keys(AREA_ADDONS.items), 'addOnKey');
  if (!isPlainAreaAddOnObject(options)) {
    throw buildPricingError('Area add-on options must be an object', { field: 'areaAddOns', addOnKey });
  }
  const cfg = AREA_ADDONS.items[addOnKey];
  // The tiers this line is judged against: the live row, or the ones a stored estimate was priced with (replay).
  const tiers = areaAddOnKnobsFor(addOnKey, allowedPricerKnobs(options, 'pricingKnobs')).tiers;
  // Not silently priced as one: a caller asking for several applications
  // would be quoted a single visit.
  if (options.applications !== undefined) {
    throw buildPricingError('applications is not supported: each area add-on is one application per estimate, and a second application is a new estimate', { field: 'applications', addOnKey });
  }
  const visitContext = options.visitContext ?? 'standalone';
  assertEnum(visitContext, AREA_ADDON_VISIT_CONTEXTS, 'visitContext');
  let areaSqFt = null;
  let tierSqFt = null;
  if (tiers) {
    // Only a number or a numeric string is an area: Number(true) is 1 and
    // Number([1200]) is 1200, which would quote malformed input.
    const rawArea = options.areaSqFt;
    const scalarArea = typeof rawArea === 'number'
      || (typeof rawArea === 'string' && rawArea.trim() !== '');
    areaSqFt = scalarArea ? Number(rawArea) : NaN;
    if (!Number.isFinite(areaSqFt) || areaSqFt <= 0) {
      throw buildPricingError(`areaSqFt is required for ${addOnKey} (the ${cfg.areaLabel} area in sq ft)`, { field: 'areaSqFt', value: options.areaSqFt });
    }
    tierSqFt = tiers.find((top) => areaSqFt <= top) ?? null;
  }
  // Alias match only: an unknown or missing grass is null, never a default.
  const grassTrack = matchGrassTrack(options.grassType ?? options.track);
  return { addOnKey, cfg, visitContext, areaSqFt, tierSqFt, grassTrack };
}

// One-time add-on treatment priced from AREA_ADDONS (see constants.js for
// the formula and the owner rulings). `areaSqFt` is the TREATED area; the
// line prices at the top of the tier that holds it. An area above the
// largest tier returns an unpriced custom-quote line instead of extrapolating.
// One application per estimate (owner ruling 2026-10-08): the price is for one
// visit and bills once; a second application is a new estimate.
//
// visitContext 'sameTripAddOn' drops the drive minutes, so it is only true
// when a host visit exists. This function cannot see the rest of the
// estimate: generateEstimate checks that a priced host line is on the same
// estimate (services.areaAddOns block), and a direct caller owns that check.
// Selling a same-visit add-on to an EXISTING customer against an already
// booked visit is not supported yet (it needs scheduling evidence).
// `carriesDrive: false` prices an own-visit add-on that rides the drive of
// another add-on on the same visit (the visit is chosen once for the whole
// group, see priceAreaAddOnList).
function isTurfPricingV2UnblockedAddOn(addOnKey, pricingKnobs = null) {
  if (addOnKey !== 'fire_ant_yard' && addOnKey !== 'web_sweep') return false;
  if (pricingKnobs && typeof pricingKnobs === 'object' && pricingKnobs.items && pricingKnobs.items[addOnKey]) {
    return true;
  }
  const { turfPricingV2Live } = require('../../config/feature-gates');
  return Boolean(turfPricingV2Live && turfPricingV2Live());
}

function priceAreaAddOn(addOnKey, options = {}) {
  if ((!options || !options[BYPASS_AREA_ADDON_GATE]) && !isTurfPricingV2UnblockedAddOn(addOnKey, allowedPricerKnobs(options, 'pricingKnobs'))) {
    assertAreaAddOnsEnabled();
  }
  const {
    cfg, visitContext, areaSqFt, tierSqFt, grassTrack,
  } = normalizeAreaAddOnInput(addOnKey, options);
  // The visit's one drive allowance. A direct caller prices a group of one, so
  // it carries the drive; priceAreaAddOnList hands it to the first PRICED
  // add-on only (a custom quote never carries it).
  const carriesDrive = options.carriesDrive !== false;
  // The visit's one booking-and-invoicing charge (adminPerJob): the same rule,
  // and the same first priced line, as the drive. A direct caller carries it.
  const carriesAdmin = options.carriesAdmin !== false;

  const base = {
    service: 'area_addon',
    addOnKey,
    name: cfg.name,
    visitContext,
    carriesVisitDrive: false,
    carriesJobAdmin: false,
    // The add-on's own catalog identity and family travel on the line so
    // nothing downstream guesses a service from the display name.
    catalogServiceKey: cfg.serviceKey,
    addOnCategory: cfg.category,
    // No recurring-customer perk and no WaveGuard percentage on add-ons.
    discountable: false,
  };
  const customQuote = (reason, extra = {}) => ({
    ...base,
    ...extra,
    price: null,
    requiresManualReview: true,
    manualReviewReasons: [reason],
    quoteRequired: true,
    requiresCustomQuote: true,
    customQuoteReason: reason,
  });

  // The yearly limit (area-addon-limits.js): an add-on whose product is at its limit at this property, or
  // whose history could not be read, is a custom quote with a staff-readable detail. No history given
  // (no known customer) means no limit applies. The engine only reads the injected summary.
  const limitVerdict = areaAddOnLimitVerdict(addOnKey, options.history);
  if (limitVerdict) {
    return customQuote(limitVerdict.reason, {
      areaSqFt, tierSqFt, grassType: grassTrack, detail: limitVerdict.detail,
      ...(limitVerdict.nextAllowedOn ? { limit: { count: limitVerdict.count, max: limitVerdict.max, lastAppliedOn: limitVerdict.lastAppliedOn, nextAllowedOn: limitVerdict.nextAllowedOn } } : {}),
    });
  }
  // A label-bound row (the Arena 2(ee) rate is St. Augustine only) prices
  // only for that verified grass; another or unknown grass is a custom quote.
  if (cfg.requiresGrassTrack && grassTrack !== cfg.requiresGrassTrack) {
    return customQuote('area_addon_grass_not_covered_by_label_rate', { areaSqFt, tierSqFt, grassTrack });
  }
  if (cfg.tiers && tierSqFt === null) {
    return customQuote('area_addon_area_above_largest_tier', { areaSqFt, tierSqFt: null });
  }

  // The knobs this price is made of: the live pricing_config row, or, on a replay of a stored estimate, the ones it was
  // priced with. Stamped on the line (pricingKnobs) so a later edit never re-prices a sent quote.
  const knobs = areaAddOnKnobsFor(addOnKey, allowedPricerKnobs(options, 'pricingKnobs'));
  const tierK = (tierSqFt || 0) / 1000;
  const materialCost = tierK * knobs.materialPer1000;
  const onSiteMin = knobs.setupMin + knobs.minPer1000 * tierK;
  const driveMin = visitContext === 'standalone' && carriesDrive ? knobs.driveMinutes : 0;
  const laborCost = (onSiteMin + driveMin) * knobs.laborRate / 60;
  const adminCost = carriesAdmin ? knobs.adminPerJob : 0;
  const cost = materialCost + laborCost + adminCost;
  const price = roundUpToNine(cost / (1 - knobs.targetMargin));

  const detailParts = [];
  if (tierSqFt) detailParts.push(`Up to ${tierSqFt.toLocaleString()} sq ft ${cfg.areaLabel} area`);
  detailParts.push(areaAddOnVisitDetail(visitContext, driveMin > 0));

  return {
    ...base,
    carriesVisitDrive: driveMin > 0,
    carriesJobAdmin: carriesAdmin,
    price,
    areaSqFt,
    tierSqFt,
    // The grass that authorized a grass-bound rate (the Arena 2(ee) rate is St. Augustine only):
    // the booked visit carries it so the technician sees the evidence, not only the price.
    ...(cfg.requiresGrassTrack ? { grassType: grassTrack } : {}),
    manualReviewReasons: [],
    pricingKnobs: knobs,
    detail: detailParts.join(' | '),
    costs: {
      material: roundMoney(materialCost),
      labor: roundMoney(laborCost),
      admin: adminCost,
      onSiteMin: roundMoney(onSiteMin),
      driveMin,
      total: roundMoney(cost),
    },
    margin: Math.round((price - cost) / price * 1000) / 1000,
  };
}

// The estimate's grass for an entry that does not carry one. An explicit null
// on the entry (or its `track` alias) means "the rep has not chosen a grass":
// it prices exactly like the client's 'unknown' (a label-bound add-on quotes as
// custom). Only an ABSENT field falls back to the estimate's grass, which is
// the engine-door convenience for callers that never send one.
function areaAddOnEntryGrass(entry, estimateGrass) {
  for (const field of ['grassType', 'track']) {
    if (entry[field] === null) return 'unknown';
    if (entry[field] !== undefined) return entry[field];
  }
  return estimateGrass;
}

// The visit is a property of the add-on GROUP: a per-entry visitContext would
// let an old client double-charge the drive, so it is refused, not honored.
function assertGroupVisitOnly(entry, index) {
  if (entry.visitContext === undefined) return;
  throw buildPricingError('visitContext is set once for all area add-ons (services.areaAddOnVisit), not on each add-on - update the estimator and send areaAddOnVisit', { field: 'visitContext', index, reason: 'AREA_ADDON_VISIT_PER_ENTRY' });
}

// The group's visit: 'standalone' (default, the add-ons are their own visit)
// or 'sameTripAddOn' (they ride a priced ONE-TIME service on the same estimate).
function normalizeAreaAddOnVisit(visit) {
  const value = visit ?? 'standalone';
  assertEnum(value, AREA_ADDON_VISIT_CONTEXTS, 'areaAddOnVisit');
  return value;
}

// Prices a whole services.areaAddOns list for the estimate engine: every
// entry is validated in full FIRST (so a commercial property cannot turn an
// unknown key or a bad value into a manual-quote line), a key may appear once
// (version 1 sells one application per estimate; a second application is a new estimate),
// then each entry is priced unless `isCommercialManualQuote(entry, family)`
// claims it (web sweep = pest control family, the rest = lawn care).
// `grassSources` name the estimate's grass for entries that do not carry one.
//
// ONE visit for the group (owner ruling 2026-10-08): `visit` ('standalone' |
// 'sameTripAddOn') applies to every add-on. On their own visit the add-ons
// share ONE drive allowance, carried by the FIRST listed add-on that is
// actually priced (a custom quote or a commercial manual quote never carries
// it); every other add-on prices with no drive. On a same visit no add-on
// carries a drive. The visit's one adminPerJob (booking + invoicing) rides on
// the first priced add-on the same way, on either visit: a second add-on does
// not cost a second booking.
// Returns the priced lines, the normalized requests and the visit (for the host check).
function priceAreaAddOnList(entries, { grassSources = [], isCommercialManualQuote, visit, history, pricingKnobs, driveAlreadyCarried = false, adminAlreadyCarried = false } = {}) {
  // The estimate's grass: the first source (lawn service, request, property)
  // that names one, by `track` then `grassType`.
  const grassType = grassSources
    .flatMap((source) => [source?.track, source?.grassType])
    .find((value) => value !== undefined && value !== null && value !== '');
  if (entries === undefined) return { lines: [], requests: [], visit: 'standalone' };
  const visitContext = normalizeAreaAddOnVisit(visit);
  if (!Array.isArray(entries)) {
    throw buildPricingError('services.areaAddOns must be an array of { key, areaSqFt }', { field: 'areaAddOns' });
  }
  if (entries.length > 0 && !entries.every((e) => e && isTurfPricingV2UnblockedAddOn(e.key, pricingKnobs))) {
    assertAreaAddOnsEnabled();
  }
  const seenKeys = new Set();
  const requests = entries.map((entry, index) => {
    if (!isPlainAreaAddOnObject(entry)) {
      throw buildPricingError('Each services.areaAddOns entry must be an object', { field: 'areaAddOns', index });
    }
    assertGroupVisitOnly(entry, index);
    // pricingKnobs is the server's replay signal for the whole list, never an entry's own field.
    const options = { ...entry, grassType: areaAddOnEntryGrass(entry, grassType), visitContext, pricingKnobs };
    const normalized = normalizeAreaAddOnInput(entry.key, options);
    if (seenKeys.has(normalized.addOnKey)) {
      throw buildPricingError(`services.areaAddOns lists ${normalized.addOnKey} more than once - each add-on is sold once per estimate (a second application is a new estimate)`, { field: 'areaAddOns', index, key: normalized.addOnKey });
    }
    seenKeys.add(normalized.addOnKey);
    return { entry, options, normalized };
  });
  let driveCarried = Boolean(driveAlreadyCarried);
  let adminCarried = Boolean(adminAlreadyCarried);
  const lines = requests
    .filter(({ entry, normalized }) => !isCommercialManualQuote?.(entry, normalized.addOnKey === 'web_sweep' ? 'pest_control' : 'lawn_care'))
    .map(({ options, normalized }) => {
      const line = priceAreaAddOn(normalized.addOnKey, { ...options, history, carriesDrive: !driveCarried, carriesAdmin: !adminCarried });
      driveCarried = driveCarried || line.carriesVisitDrive === true;
      adminCarried = adminCarried || line.carriesJobAdmin === true;
      return line;
    });
  return { lines, requests, visit: visitContext };
}

// The estimator screen's add-on catalog, built from AREA_ADDONS so the screen
// never hardcodes the table. maxPerYear / minDaysApart / limitText state the
// yearly limit (area-addon-limits.js reads the same table) for the screen.
function areaAddOnCatalog() {
  return Object.entries(AREA_ADDONS.items).map(([key, cfg]) => ({
    key,
    name: cfg.name,
    category: cfg.category,
    areaLabel: cfg.areaLabel,
    tiers: cfg.tiers ? [...cfg.tiers] : null,
    maxPerYear: cfg.maxPerYear,
    minDaysApart: cfg.minDaysApart || null,
    limitText: limitText(cfg),
    requiresGrassTrack: cfg.requiresGrassTrack || null,
  }));
}

// Same-visit area add-ons ride a host visit: the price drops the drive
// minutes, which is only true when the accepted visit is a priced SERVICE that
// shares the estimate. The host is priced FIELD WORK on a ONE-TIME line (it
// survives the one-time acceptance profile, oneTimeProfileServices, and is
// booked as a visit): the add-ons are booked by the ONE-TIME acceptance (a
// recurring accept is refused when the estimate carries an add-on,
// AREA_ADDONS_ONE_TIME_ACCEPT_ONLY), so a recurring service cannot host them
// until a recurring-host booking path exists. Never a host: a recurring line, a
// fee, bond, rental, rider or surcharge that rides another line, a setup fee, a
// discount row, an unpriced line (custom quote, commercial manual quote), an
// add-on (it never hosts add-ons), and the roach fee that rides a recurring pest
// plan. The STANDALONE Cockroach Treatment is priced field work booked as its own
// visit, so it hosts. A pest estimate that only OFFERS a one-time choice has no
// one-time line here and is refused too, so the customer's choice can never change
// which price applies. Call it on the FINAL line list.
const AREA_ADDON_NON_HOST_SERVICES = new Set([
  'area_addon', 'waveguard_setup', 'manual_discount', 'rodent_bundle_discount', 'rodent_guarantee',
  // Fees, riders and agreements that ride another line (no visit of their own).
  'rodent_bait_setup', 'rodent_trapping_emergency_surcharge', 'dead_rodent_same_day_fee', 'termite_bond', 'termite_station_rental',
  'trap_only_retainer', 'trap_only_setup', 'trap_only_extra_callback',
]);
// pest_initial_roach is one service key for two lines: the first-visit fee the engine adds to a recurring pest plan
// (`standalone: false`, no visit of its own) and the sold-alone Cockroach Treatment (`standalone: true`, a booked visit).
const isRecurringPlanRoachFee = (line) => line.service === 'pest_initial_roach' && line.standalone !== true;
const AREA_ADDON_HOST_MISSING_MESSAGE = 'Same visit needs a one-time service on this estimate. Sell the add-on on its own visit, or on its own estimate.';
function assertAreaAddOnHostVisit({ visit, requests }, lineItems) {
  if (visit !== 'sameTripAddOn' || requests.length === 0) return;
  const { RECURRING_SERVICES } = require('./v1-legacy-mapper');
  const isHost = (line) => !!line
    && !AREA_ADDON_NON_HOST_SERVICES.has(line.service)
    && !isRecurringPlanRoachFee(line)
    && !RECURRING_SERVICES.has(line.service)
    && line.quoteRequired !== true
    && line.requiresCustomQuote !== true
    && [line.price, line.total].some((amount) => Number(amount) > 0);
  if (!lineItems.some(isHost)) {
    throw buildPricingError(AREA_ADDON_HOST_MISSING_MESSAGE, { field: 'areaAddOnVisit', visitContext: 'sameTripAddOn', reason: 'AREA_ADDON_HOST_MISSING' });
  }
}

// ============================================================
// PLUGGING (sod plug install by spacing)
// ============================================================
// Urgency handling matches v2 applyOT (urgency multiplier only — rc discount
// is applied downstream by the discount engine for one-time services).
const PLUGGING_OVER_4_TRAYS_REASON = 'plugging_over_4_trays_suggest_sod';

function isPluggingV2Active(options = {}) {
  if (typeof options.pluggingV2 === 'boolean') return options.pluggingV2;
  const { turfPricingV2Live } = require('../../config/feature-gates');
  return Boolean(turfPricingV2Live && turfPricingV2Live());
}

function resolvePluggingV2Knobs(cfg, stored) {
  const v2 = cfg.v2 || {};
  const k = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
  const pos = (val, fallback) => (Number.isFinite(Number(val)) && Number(val) > 0 ? Number(val) : fallback);
  const nonNeg = (val, fallback) => (Number.isFinite(Number(val)) && Number(val) >= 0 ? Number(val) : fallback);
  const margin = Number(k.marginDivisor);
  const plugsPerTray = pos(k.plugsPerTray, v2.plugsPerTray || cfg.plugsPerTray || 64);
  const liveTrayCost = roundMoney(plugsPerTray * cfg.costPerPlug);
  return {
    version: 2,
    plugsPerTray,
    trayCost: pos(k.trayCost, liveTrayCost || v2.trayCost),
    laborPerPlugs: pos(k.laborPerPlugs, cfg.v2LaborPerPlugs || v2.laborPerPlugs || 80),
    setupMin: nonNeg(k.setupMin, v2.setupMin ?? 15),
    driveMinutes: nonNeg(k.driveMinutes, GLOBAL.DRIVE_TIME),
    laborRate: pos(k.laborRate, GLOBAL.LABOR_RATE),
    marginDivisor: Number.isFinite(margin) && margin > 0 && margin < 1 ? margin : cfg.marginDivisor,
    floor: nonNeg(k.floor, cfg.floor),
    maxAutoQuoteTrays: pos(k.maxAutoQuoteTrays, v2.maxAutoQuoteTrays || 4),
  };
}

function pricePluggingV2(lawnSqFt, spacing, options, cfg) {
  assertEnum(spacing, [12], 'pluggingSpacing');
  const { urgency = 'ROUTINE', afterHours = false } = options;
  const knobs = resolvePluggingV2Knobs(cfg, allowedPricerKnobs(options, 'pluggingPricingKnobs'));
  const totalPlugs = Math.ceil(lawnSqFt * 1.0);
  const trays = Math.ceil(totalPlugs / knobs.plugsPerTray);
  const maxSqFt = knobs.maxAutoQuoteTrays * knobs.plugsPerTray;
  const label = '12" Spacing';
  if (trays > knobs.maxAutoQuoteTrays) {
    return {
      service: 'plugging', name: 'Lawn Plugging Service', price: null,
      quoteRequired: true, requiresCustomQuote: true, requiresManualReview: true,
      customQuoteReason: PLUGGING_OVER_4_TRAYS_REASON, manualReviewReasons: [PLUGGING_OVER_4_TRAYS_REASON],
      warnings: [PLUGGING_OVER_4_TRAYS_REASON],
      detail: `${label} | ${lawnSqFt.toLocaleString()} sf | ${trays} trays — over ${knobs.maxAutoQuoteTrays} trays (${maxSqFt} sq ft); sod is usually more cost-effective (custom quote required)`,
      lawnSqFt, spacing: 12, totalPlugs, trays, perSf: null, label,
      sodWarning: true, pluggingV2: true, pricingKnobs: knobs,
    };
  }
  const materialCost = roundMoney(trays * knobs.trayCost);
  const installMin = (totalPlugs / knobs.laborPerPlugs) * 60;
  const laborCost = ((installMin + knobs.setupMin + knobs.driveMinutes) / 60) * knobs.laborRate;
  let price = Math.max(knobs.floor, Math.round((materialCost + laborCost) / knobs.marginDivisor));
  price = applyUrgency(price, urgency, afterHours, options.legacyUrgency === true);
  const perSf = Math.round((price / Math.max(1, lawnSqFt)) * 100) / 100;
  const estimatedOnSiteMinutes = Math.round(installMin + knobs.setupMin);
  return {
    service: 'plugging', name: 'Lawn Plugging Service', price,
    detail: `${label} | ${lawnSqFt.toLocaleString()} sf | ${trays} tray${trays === 1 ? '' : 's'} (${totalPlugs.toLocaleString()} plugs) | $${perSf}/sf`,
    lawnSqFt, spacing: 12, totalPlugs, trays, perSf, label, materialCost, estimatedOnSiteMinutes,
    ...(estimatedOnSiteMinutes > 480 ? { multiDay: true } : {}),
    sodWarning: false, pluggingV2: true, pricingKnobs: knobs,
  };
}

function pricePlugging(lawnSqFt, spacing = 12, options = {}) {
  lawnSqFt = assertNonNegativeQuantity(lawnSqFt, 'pluggingArea');
  spacing = assertNonNegativeQuantity(spacing, 'pluggingSpacing');
  const cfg = SPECIALTY.plugging;
  if (isPluggingV2Active(options)) {
    return pricePluggingV2(lawnSqFt, spacing, options, cfg);
  }
  assertEnum(spacing, [6, 9, 12], 'pluggingSpacing');
  const { urgency = 'ROUTINE', afterHours = false } = options;
  const ppsf = cfg.spacingRates[`${spacing}inch`] || cfg.spacingRates['12inch'];
  const label = spacing === 6 ? '6" Premium' : spacing === 9 ? '9" Standard' : '12" Economy';
  const totalPlugs = Math.ceil(lawnSqFt * ppsf);
  const trays = Math.ceil(totalPlugs / cfg.plugsPerTray);
  const cost = totalPlugs * cfg.costPerPlug + (totalPlugs / cfg.laborPerPlugs) * GLOBAL.LABOR_RATE;
  // Uses DB-backed floor & marginDivisor (defaults: 250 floor, 0.55 marginDivisor)
  let price = Math.max(cfg.floor, Math.round(cost / cfg.marginDivisor));
  price = applyUrgency(price, urgency, afterHours, options.legacyUrgency === true);
  const perSf = Math.round(price / Math.max(1, lawnSqFt) * 100) / 100;
  const estimatedOnSiteMinutes = Math.round((totalPlugs / cfg.laborPerPlugs) * 60);
  const materialCost = roundMoney(totalPlugs * cfg.costPerPlug);
  return {
    service: 'plugging',
    name: 'Lawn Plugging Service',
    price,
    detail: `${label} | ${lawnSqFt.toLocaleString()} sf | ${totalPlugs.toLocaleString()} plugs | $${perSf}/sf`,
    lawnSqFt, spacing, totalPlugs, trays, perSf, label,
    materialCost,
    estimatedOnSiteMinutes,
    ...(estimatedOnSiteMinutes > 480 ? { multiDay: true } : {}),
    sodWarning: spacing === 6,
  };
}

// Plugging is priced only from the area to plug, never the whole lawn (owner
// 2026-10-31: the whole-lawn fallback priced a 12,000 sq ft lawn at about
// $29,300 for a few bare patches). With
// no area the line carries no dollars and the same measurement contract as a
// pre-slab job with no slab sq ft, so every send, accept and public-quote gate
// holds it until someone enters the area.
const PLUGGING_AREA_REQUIRED_REASON = 'missing_plugging_area_sqft';
function pluggingAreaRequiredLine(spacing = 12, options = {}) {
  spacing = assertNonNegativeQuantity(spacing, 'pluggingSpacing');
  const v2 = isPluggingV2Active(options);
  assertEnum(spacing, v2 ? [12] : [6, 9, 12], 'pluggingSpacing');
  const label = v2 ? '12" Spacing' : (spacing === 6 ? '6" Premium' : spacing === 9 ? '9" Standard' : '12" Economy');
  return {
    service: 'plugging',
    name: 'Lawn Plugging Service',
    price: null,
    quoteRequired: true,
    requiresMeasurement: true,
    requiresManualReview: true,
    manualReviewReasons: [PLUGGING_AREA_REQUIRED_REASON],
    warnings: [PLUGGING_AREA_REQUIRED_REASON],
    detail: `${label} | area to plug not entered`,
    lawnSqFt: null, spacing, totalPlugs: null, trays: null, perSf: null, label,
    sodWarning: !v2 && spacing === 6,
    ...(v2 ? { pluggingV2: true } : {}),
  };
}

// ============================================================
// FOAM & DRILL (termite perimeter injection)
// ============================================================
function resolveFoamDrillTier(points, tiers = SPECIALTY.foamDrill.tiers) {
  const pointCount = Number(points);
  if (!Number.isInteger(pointCount) || pointCount < 1) {
    const err = new Error('Foam drill point count must be a positive whole number.');
    err.code = 'FOAM_POINTS_OUT_OF_RANGE';
    throw err;
  }
  const tier = tiers.find(t => pointCount <= t.maxPoints);
  if (!tier) {
    const max = tiers[tiers.length - 1]?.maxPoints || 0;
    const err = new Error(`Foam drill point count ${pointCount} exceeds the configured ${max}-point maximum.`);
    err.code = 'FOAM_POINTS_OUT_OF_RANGE';
    throw err;
  }
  return { pointCount, tier };
}

function foamDrillTierLabel(tier) {
  return tier.label + (tier.maxPoints === 5 ? ' (1–5)' : tier.maxPoints === 10 ? ' (6–10)' : tier.maxPoints === 15 ? ' (11–15)' : '');
}

function foamKnobNum(k, key, live, allowZero = false) {
  const v = k ? Number(k[key]) : NaN;
  const ok = Number.isFinite(v) && (allowZero ? v >= 0 : v > 0);
  return ok ? v : live;
}

function resolveFoamCadenceFields(k, cadence, rec) {
  const sameCadence = k?.cadence === cadence || k?.cadence == null;
  const multRaw = sameCadence ? Number(k?.cadenceMultiplier) : NaN;
  const visitsRaw = sameCadence ? Number(k?.visits) : NaN;
  return {
    cadence,
    cadenceMultiplier: Number.isFinite(multRaw) && multRaw > 0 && multRaw <= 1 ? multRaw : rec.cadenceMultipliers[cadence],
    visits: Number.isInteger(visitsRaw) && visitsRaw > 0 ? visitsRaw : rec.frequencies[cadence],
  };
}

function resolveOneTimeFoamFloor(k, cfg, cadence) {
  if (cadence !== null) return 0;
  if (k && Object.prototype.hasOwnProperty.call(k, 'floor')) {
    return foamKnobNum(k, 'floor', 0, true);
  }
  const gated = require('../../config/feature-gates').foamSpotFloor225Live?.() === true;
  return gated ? Math.max(cfg.floor || 0, cfg.spotFloorGated || 225) : foamKnobNum(k, 'floor', cfg.floor, true);
}

function resolveFoamBasis(options = {}, cadence = null) {
  const cfg = SPECIALTY.foamDrill;
  const rec = SPECIALTY.foamDrillRecurring;
  const k = allowedPricerKnobs(options);
  const marginRaw = k ? Number(k.marginDivisor) : NaN;
  const basis = {
    canCost: foamKnobNum(k, 'canCost', cfg.canCost),
    bitsCost: foamKnobNum(k, 'bitsCost', cfg.bitsCost, true),
    floor: resolveOneTimeFoamFloor(k, cfg, cadence),
    marginDivisor: Number.isFinite(marginRaw) && marginRaw > 0 && marginRaw < 1 ? marginRaw : cfg.marginDivisor,
    laborRate: foamKnobNum(k, 'laborRate', GLOBAL.LABOR_RATE),
  };
  return cadence === null ? basis : { ...basis, ...resolveFoamCadenceFields(k, cadence, rec) };
}

function priceFoamDrill(points = 5, options = {}) {
  const { urgency = 'ROUTINE', afterHours = false } = options;
  const cfg = SPECIALTY.foamDrill;
  const basis = resolveFoamBasis(options);
  const { pointCount, tier } = resolveFoamDrillTier(points, cfg.tiers);
  const cost = tier.cans * basis.canCost + tier.laborHrs * basis.laborRate + basis.bitsCost;
  // Floor removed (owner directive 2026-06-25): true tiered cost ÷ margin.
  let price = Math.max(basis.floor, Math.round(cost / basis.marginDivisor));
  price = applyUrgency(price, urgency, afterHours, options.legacyUrgency === true);
  const label = foamDrillTierLabel(tier);
  // Read-only calibrated duration (~8 min/hole + 15m setup; never mutates tier cost or price).
  const estimatedOnSiteMinutes = require('./service-duration')._internals.foamOnSiteMinutes({ points: pointCount });
  const materialCost = Math.round((tier.cans * basis.canCost + basis.bitsCost) * 100) / 100;
  return {
    service: 'foam_drill',
    name: 'Termite Foam Service',
    price,
    detail: `${label} | ${tier.cans} can${tier.cans > 1 ? 's' : ''}`,
    points: pointCount, tier: label, cans: tier.cans,
    laborHours: tier.laborHrs,
    materialCost,
    estimatedOnSiteMinutes,
    pricingKnobs: basis,
  };
}

// Recurring spot-foam termite program. Per-visit price is the one-time foam
// cost basis (material + labor ÷ margin, NO floor) × cadence multiplier, so a
// more frequent cadence buys a deeper per-visit discount vs the one-time
// service. Returned as a recurring line item (.annual / .monthly) that is
// STANDALONE — the estimate engine does not add it to activeServiceKeys, and
// WAVEGUARD.excludedFromPercentDiscount[foam_recurring] keeps it out of the
// bundle % discount, so the cadence multiplier is its only discount.
function priceRecurringFoam(points = 5, options = {}) {
  const cfg = SPECIALTY.foamDrill;
  const rec = SPECIALTY.foamDrillRecurring;
  const { pointCount, tier } = resolveFoamDrillTier(points, cfg.tiers);
  // Normalize cadence aliases — the billing/estimate stack also uses the
  // bi_monthly key for the two-month cadence; without this a {cadence:'bi_monthly'}
  // caller/replay silently falls back to quarterly (4 visits at the quarterly
  // multiplier instead of the intended 6-visit bimonthly plan).
  const CADENCE_ALIASES = { bi_monthly: 'bimonthly', 'bi-monthly': 'bimonthly', bimonth: 'bimonthly' };
  const requestedCadence = options.cadence
    ? (CADENCE_ALIASES[String(options.cadence).toLowerCase()] || options.cadence)
    : options.cadence;
  const cadence = rec.cadenceMultipliers[requestedCadence] ? requestedCadence : rec.defaultCadence;
  const basis = resolveFoamBasis(options, cadence);
  const multiplier = basis.cadenceMultiplier;
  const visits = basis.visits;
  const cost = tier.cans * basis.canCost + tier.laborHrs * basis.laborRate + basis.bitsCost;
  const oneTimePerVisit = Math.round(cost / basis.marginDivisor); // no floor
  const perVisit = Math.round(oneTimePerVisit * multiplier);
  const annual = perVisit * visits;
  const monthly = Math.round(annual / 12 * 100) / 100;
  const discountVsOneTime = Math.round((1 - multiplier) * 100);
  const cadenceLabel = { quarterly: 'Quarterly', bimonthly: 'Bimonthly', monthly: 'Monthly' }[cadence];
  const tierLabel = foamDrillTierLabel(tier);
  return {
    service: 'foam_recurring',
    name: `Recurring Termite Foam Service (${cadenceLabel})`,
    annual,
    monthly,
    perVisit,
    perTreatment: perVisit,
    visitsPerYear: visits,
    cadence,
    // Drill-and-foam labor hours by tier (1.0–3.0h) → slot duration, so
    // self-booking reserves a long-enough window (estimate-slot-availability
    // durationForService) instead of the generic 45-min fallback.
    laborHours: tier.laborHrs,
    estimatedDurationMinutes: Math.round(tier.laborHrs * 60),
    // Owner directive: the cadence multiplier is foam_recurring's ONLY discount.
    // This flag keeps the annual-prepay calculator (estimate-converter
    // isNonDiscountableRecurringLine) from stacking the generic prepay % on top.
    discountable: false,
    oneTimePerVisit,
    discountVsOneTime,
    detail: `${tierLabel} | ${tier.cans} can${tier.cans > 1 ? 's' : ''} | ${visits} visits/yr | ${discountVsOneTime}% off one-time`,
    points: pointCount, tier: tierLabel, cans: tier.cans,
    pricingKnobs: basis,
  };
}

// ============================================================
// STINGING INSECT (wasps, hornets, bees)
// ============================================================
const FREE_TIER1_WASP_SPECIES = new Set(['', 'PAPER_WASP', 'PAPER_WASPS', 'MUD_DAUBER', 'MUD_DAUBERS']);

function resolveFreeWaspBundleApplied({
  freeWithRecurringPest,
  hasRecurringPest,
  safeTierIndex,
  highRiskRemovalSelected,
  species,
}) {
  if (!freeWithRecurringPest || !hasRecurringPest || safeTierIndex !== 0 || highRiskRemovalSelected) {
    return false;
  }
  return FREE_TIER1_WASP_SPECIES.has(normalizeToken(species).toUpperCase());
}

function priceWasp(property = {}, options = {}) {
  const cfg = SPECIALTY.wasp;
  const rawTier = options.baseTier ?? options.tier ?? 2;
  let tierIndex = Number.isFinite(Number(rawTier))
    ? Math.max(0, Math.min(cfg.tiers.length - 1, Number(rawTier) - 1))
    : cfg.tiers.findIndex((_, idx) => normalizeToken(rawTier) === `tier_${idx + 1}`);
  if (tierIndex < 0) tierIndex = 1;
  const safeTierIndex = tierIndex;
  let basePrice = cfg.tiers[safeTierIndex];
  const addOns = [];
  const warnings = [];

  const addFlat = (name, amount) => {
    const value = Number(amount) || 0;
    if (value > 0) {
      basePrice += value;
      addOns.push({ name, amount: value });
    }
  };

  const aggressive = normalizeToken(options.aggressiveness ?? options.aggressive ?? 'NO').toUpperCase();
  if (aggressive === 'MILD') addFlat('aggressiveness', cfg.addons.aggressiveness[0]);
  else if (aggressive === 'HIGH') addFlat('aggressiveness', cfg.addons.aggressiveness[1]);
  else if (aggressive === 'EXTREME') addFlat('aggressiveness', cfg.addons.aggressiveness[2]);

  const height = normalizeToken(options.height ?? 'GROUND').toUpperCase();
  if (height === 'MID') addFlat('height', cfg.addons.height[0]);
  else if (height === 'HIGH') addFlat('height', cfg.addons.height[1]);

  const confined = normalizeToken(options.confinedSpace ?? options.confined ?? 'NO').toUpperCase();
  if (confined === 'YES' || confined === 'TRUE') {
    addFlat('confinedSpace', safeTierIndex + 1 >= 3 ? cfg.addons.confinedSpace[1] : cfg.addons.confinedSpace[0]);
  }

  const removalKey = normalizeToken(options.removalType ?? options.removal ?? 'NONE');
  const removalPrice = cfg.removal?.[removalKey] || 0;

  // URGENT wins over same-day when both are set, and the urgent multiplier covers the base AND the removal
  // add-on (owner 2026-11-26, "fix all seven"). Before, same-day (or SOON) took the flat fee even with URGENT
  // set, and the multiplier ran before the removal price was added, so removal escaped the urgent increase.
  // No quote path calls priceWasp today, so no stored price depends on the old order.
  const urgency = normalizeToken(options.urgency ?? 'ROUTINE').toUpperCase();
  const urgentSelected = options.urgent === true || urgency === 'URGENT';
  const sameDaySelected = options.sameDay === true || urgency === 'SOON';
  if (urgentSelected) {
    // Removal rides inside the multiplied figure, then comes back out so the subtotal below still adds it once.
    basePrice = Math.round((basePrice + removalPrice) * cfg.addons.urgent) - removalPrice;
    addOns.push({ name: 'urgent', multiplier: cfg.addons.urgent });
  } else if (sameDaySelected) {
    addFlat('sameDay', cfg.addons.sameDay);
  }
  if (options.afterHours === true) addFlat('afterHours', cfg.addons.afterHours);

  if (removalPrice > 0) addOns.push({ name: `removal_${removalKey}`, amount: removalPrice });

  const hasRecurringPest = !!(options.hasRecurringPest ?? property.hasRecurringPest);
  const freeWithRecurringPest = options.freeWithRecurringPest ?? cfg.freeWithRecurringPest;
  const highRiskRemovalSelected = removalPrice > 0 || addOns.length > 0;
  const freeWithRecurringPestApplied = resolveFreeWaspBundleApplied({
    freeWithRecurringPest,
    hasRecurringPest,
    safeTierIndex,
    highRiskRemovalSelected,
    species: options.species,
  });
  if (freeWithRecurringPest && hasRecurringPest && highRiskRemovalSelected) {
    warnings.push('wasp_bundle_not_applied_to_high_risk_removal');
  }

  const subtotal = basePrice + removalPrice;
  const price = freeWithRecurringPestApplied ? 0 : subtotal;
  return {
    service: 'wasp',
    price,
    baseTier: safeTierIndex + 1,
    basePrice: cfg.tiers[safeTierIndex],
    addOns,
    freeWithRecurringPestApplied,
    requiresManualReview: false,
    manualReviewReasons: [],
    warnings,
    pricingBreakdown: {
      subtotal,
      removal: removalPrice,
      bundledCredit: freeWithRecurringPestApplied ? subtotal : 0,
    },
  };
}

function resolveMemberWaspWarnings(perkEnabled, highRisk, hasPestOrEligible, eligibleStandalone, capReached, unavailable) {
  const warnings = [];
  if (perkEnabled && hasPestOrEligible && highRisk) warnings.push('wasp_bundle_not_applied_to_high_risk_removal');
  if (eligibleStandalone && capReached) warnings.push('member_free_wasp_yearly_cap_reached');
  if (eligibleStandalone && unavailable) warnings.push('member_free_wasp_usage_unavailable');
  return warnings;
}

function resolveMemberWaspPricing(params) {
  const { cfg, species, tierNumber, highRiskRemovalSelected, hasRecurringPest, memberFreeTier1WaspEligible, memberFreeTier1WaspUsage, total } = params;
  const perkEnabled = Boolean(cfg.freeWithRecurringPest);
  const qualifiesTier1 = perkEnabled && ['PAPER_WASP', 'MUD_DAUBER'].includes(species) && tierNumber <= 1 && !highRiskRemovalSelected;
  const includedOnProgram = qualifiesTier1 && Boolean(hasRecurringPest);
  const memberFreeTier1WaspApplied = !includedOnProgram && qualifiesTier1 && Boolean(memberFreeTier1WaspEligible);
  const warnings = resolveMemberWaspWarnings(
    perkEnabled, highRiskRemovalSelected, Boolean(hasRecurringPest || memberFreeTier1WaspEligible),
    !includedOnProgram && qualifiesTier1, params.memberFreeTier1WaspCapReached, params.memberFreeTier1WaspUsageUnavailable,
  );
  return {
    includedOnProgram,
    memberFreeTier1WaspApplied,
    warnings,
    price: (includedOnProgram || memberFreeTier1WaspApplied) ? 0 : total,
    usedCount: Number.isInteger(memberFreeTier1WaspUsage?.usedCount) ? memberFreeTier1WaspUsage.usedCount : undefined,
    cap: Number.isInteger(memberFreeTier1WaspUsage?.cap) ? memberFreeTier1WaspUsage.cap : 2,
  };
}

function priceStingingInsect(options = {}) {
  const {
    species = 'PAPER_WASP', tier = 2, removal = 'NONE',
    aggressive = 'NO', height = 'GROUND', confined = 'NO',
    urgency = 'ROUTINE', afterHours = false,
    hasRecurringPest = false,
  } = options;
  const cfg = SPECIALTY.wasp;
  // options.legacySpecialty1126 (estimate stamp legacySpecialty1126, estimate-engine.js): a quote priced before the 2026-11-26
  // specialty prices keeps the $250 second level and the species names it was sold with.
  const legacySpecialty = options.legacySpecialty1126 === true;
  const speciesNames = {
    PAPER_WASP: 'Paper Wasps', YJ_AERIAL: 'Yellow Jackets (aerial)',
    YJ_GROUND: 'Yellow Jackets (ground)', MUD_DAUBER: 'Mud Daubers',
    HONEYBEE_NEW: 'Honeybees (new)', HONEYBEE_EST: 'Honeybees (established)',
    CARPENTER: 'Carpenter Bees', BALDFACED: 'Baldfaced Hornets',
    AFRICANIZED: 'Africanized Bees',
    // The estimator's call/Intelligence Bar intent names YELLOW_JACKET, HORNET, and HONEY_BEE; legacy quotes keep raw tokens.
    ...(legacySpecialty ? {} : { YELLOW_JACKET: 'Yellow Jackets', HORNET: 'Hornets', HONEY_BEE: 'Honeybees' }),
  };

  const tierNumber = assertPositiveInteger(assertNonNegativeQuantity(tier, 'stingingTier'), 'stingingTier');
  const levelPrices = legacySpecialty && Array.isArray(cfg.legacyTiers) ? cfg.legacyTiers : cfg.tiers;
  let price = levelPrices[Math.min(levelPrices.length - 1, tierNumber - 1)];
  const mods = [];
  // v2 parity: raw addon values (not r'd). Base tiers stay r'd-matched.
  if (aggressive === 'MILD') { price += 75; mods.push('+$75 aggressive'); }
  else if (aggressive === 'HIGH') { price += 150; mods.push('+$150 aggressive'); }
  else if (aggressive === 'EXTREME') { price += 200; mods.push('+$200 aggressive'); }

  if (height === 'MID') { price += 75; mods.push('+$75 height'); }
  else if (height === 'HIGH') { price += 150; mods.push('+$150 height'); }

  if (confined === 'YES') {
    const add = tier >= 3 ? 200 : 100;
    price += add; mods.push(`+$${add} confined`);
  }

  let removalPrice = 0, removalLabel = '';
  // v2 parity: raw removal values
  if (removal === 'SMALL') { removalPrice = 75; removalLabel = 'Small nest'; }
  else if (removal === 'LARGE') { removalPrice = 250; removalLabel = 'Large comb'; }
  else if (removal === 'HONEYCOMB') { removalPrice = 375; removalLabel = 'Honeycomb extraction'; }
  else if (removal === 'RELOCATE') { removalPrice = 450; removalLabel = 'Live bee relocation'; }

  // The urgent multiplier covers the base AND the removal add-on (owner 2026-11-26). Before, it ran before the
  // removal was added, so removal escaped the increase. options.legacyUrgentRemoval keeps an estimate priced
  // before this change at the figure it was priced with (input.legacyPricingRules, estimate-engine.js).
  // The urgency word is matched upper-case for a new quote; an estimate priced before this change
  // (options.legacyUrgentRemoval, input.legacyPricingRules) keeps the case-sensitive match it was priced with.
  const urgencyKey = options.legacyUrgentRemoval === true ? urgency : String(urgency || '').toUpperCase();
  if (urgencyKey === 'SOON') { price += 75; mods.push('+$75 same-day'); }
  else if (urgencyKey === 'URGENT') {
    const covered = options.legacyUrgentRemoval === true ? 0 : removalPrice;
    price = Math.round((price + covered) * 1.5) - covered;
    mods.push('+50% emergency');
  }
  if (afterHours) { price += 75; mods.push('+$75 after-hours'); }

  const total = price + removalPrice;
  const highRiskRemovalSelected = removalPrice > 0 || mods.length > 0;
  const waspPerk = resolveMemberWaspPricing({
    cfg, species, tierNumber, highRiskRemovalSelected, hasRecurringPest, total,
    memberFreeTier1WaspEligible: options.memberFreeTier1WaspEligible === true,
    memberFreeTier1WaspCapReached: options.memberFreeTier1WaspCapReached === true,
    memberFreeTier1WaspUsageUnavailable: options.memberFreeTier1WaspUsageUnavailable === true,
    memberFreeTier1WaspUsage: options.memberFreeTier1WaspUsage || null,
  });
  const detailSuffix = waspPerk.memberFreeTier1WaspApplied ? ' | Included (Recurring Pest Member, 2/yr limit)' : '';

  return {
    service: 'stinging_insect',
    name: `Stinging Insect — ${speciesNames[species] || species}`,
    price: waspPerk.price,
    ...(waspPerk.memberFreeTier1WaspApplied ? {
      priceBeforeDiscount: total,
      priceAfterDiscount: 0,
      subtotalBeforeRecurringCustomerDiscount: total,
      recurringCustomerDiscountRate: 0,
      discountHandledByPricingFunction: true,
      memberFreeTier1WaspCap: waspPerk.cap,
      ...(waspPerk.usedCount !== undefined ? { memberFreeTier1WaspUsedThisYear: waspPerk.usedCount } : {}),
    } : {}),
    detail: `Tier ${tier} — ${speciesNames[species] || species}${mods.length ? ' | ' + mods.join(', ') : ''}${detailSuffix}`,
    species, tier, mods,
    removal: removalPrice > 0 ? { name: removalLabel, price: removalPrice } : null,
    includedOnProgram: waspPerk.includedOnProgram,
    freeWithRecurringPestApplied: waspPerk.includedOnProgram || waspPerk.memberFreeTier1WaspApplied,
    memberFreeTier1WaspApplied: waspPerk.memberFreeTier1WaspApplied,
    warnings: waspPerk.warnings,
  };
}

// ============================================================
// EXCLUSION (rodent entry-point sealing)
// ============================================================
// V1+V2 unified pricer: per-entry-point structure (V1) with home-size
// minimums and story/roof/construction multipliers (V2).
//
// Multipliers apply to the (moderate + advanced) subtotal only — simple
// interior gaps don't scale by structure access.
//
// Inputs:
//   simple/moderate/advanced: entry-point counts
//   specialty:                 specialty repair count (custom $275+ each)
//   homeSqFt:                  for minimum-floor lookup
//   stories:                   1 / 2 / 3+ (numeric)
//   roofType:                  shingle / flat / metal / tile / steep_or_fragile
//   constructionType:          block / stucco / frame / mixed
//   waiveInspection:           caller-controlled
//   hasServiceOptIn:           legacy auto-waive (any rodent service)
//   approvedTotalForWaiver:    waive if total approved work exceeds $995
//   urgency / afterHours:      passed to applyUrgency
function isExclusionInspectionWaived(options, workSubtotal, ins) {
  options = sanitizePricerOptions('exclusion', options);
  if (options.waiveInspection || options.hasServiceOptIn) return true;
  if (options.exclusionPricingV2 === true && options.sealScope === 'whole_home' && options.sameDayWholeHomeEligible === true) return true;
  if (Number(options.approvedTotalForWaiver || 0) >= ins.waiveIfApprovedTotalOver) return true;
  if (options.legacyRodentAudit1202 === true) return false;
  return options.waveGuardMember === true || workSubtotal >= ins.waiveIfApprovedTotalOver;
}

function priceExclusion(options = {}) {
  options = sanitizePricerOptions('exclusion', options);
  const {
    simple = 0, moderate = 0, advanced = 0, specialty = 0,
    specialtyCustomTotal = 0,   // caller-supplied custom amount when specialty > 0
    homeSqFt = 2000,
    stories = 1,
    roofType = 'shingle',
    constructionType = 'block',
    urgency = 'ROUTINE', afterHours = false,
  } = options;

  const cfg = SPECIALTY.exclusion;
  const ins = RODENT.inspection || { fee: cfg.inspectionFee, waiveIfApprovedTotalOver: 995 };

  const simpleSubtotal = simple * cfg.perPoint.simple;
  const accessSubtotal = (moderate * cfg.perPoint.moderate) + (advanced * cfg.perPoint.advanced);

  const storiesNum = Number(stories) || 1;
  const storyKey = storiesNum >= 3 ? 'three' : (storiesNum === 2 ? 'two' : 'one');
  const storyMult = cfg.storyMultipliers?.[storyKey] ?? 1.0;
  const roofMult = cfg.roofMultipliers?.[roofType] ?? 1.0;
  const constructionMult = cfg.constructionMultipliers?.[constructionType] ?? 1.0;

  const accessAdjusted = accessSubtotal * storyMult * roofMult * constructionMult;

  // Specialty: caller may provide a custom total; otherwise charge the floor per unit
  const specialtyTotal = specialty > 0
    ? Math.max(specialtyCustomTotal, specialty * cfg.perPoint.specialtyMinimum)
    : 0;

  const rawSubtotal = simpleSubtotal + accessAdjusted + specialtyTotal;

  // Home-size minimum lookup
  const minBracket = _bracketLookup(homeSqFt, cfg.minimumsByHomeSqFt, 'maxSqFt');
  const minimumFloor = minBracket.minimum;

  const epSubtotal = Math.max(minimumFloor, Math.round(rawSubtotal / 10) * 10);
  const subtotalWithUrgency = applyUrgency(epSubtotal, urgency, afterHours, options.legacyUrgency === true);

  // Inspection waiver: explicit waive, OR any-rodent-service opt-in (legacy),
  // OR active WaveGuard member, OR approved total / standalone install >= $995.
  const inspectionWaived = isExclusionInspectionWaived(options, subtotalWithUrgency, ins);
  const insp = inspectionWaived ? 0 : ins.fee;

  const total = subtotalWithUrgency + insp;

  let tier = 'Basic';
  if (advanced > 0) tier = 'Advanced (Roof)';
  else if (moderate > 0) tier = 'Moderate';
  if (specialty > 0) tier += ' + Specialty';

  const inspectDetail = insp > 0
    ? ` + $${insp} inspect`
    : (inspectionWaived ? ' (inspect waived)' : '');

  return {
    service: 'exclusion',
    name: 'Rodent Exclusion',
    price: total,
    detail: `${tier} — ${simple + moderate + advanced + specialty} points${inspectDetail}`,
    points: { simple, moderate, advanced, specialty },
    subtotalBeforeMin: Math.round(rawSubtotal),
    minimumFloor,
    inspectionFee: insp,
    inspectionWaived,
    tier,
    storyMult,
    roofMult,
    constructionMult,
    customRecommended: !!minBracket.customRecommended,
  };
}

// Whole-home seal terms (owner 2026-11-19). Null for a spot seal, so every caller keeps the
// spot-seal path byte for byte. A whole-home seal swaps the job floor for a home-size minimum
// and includes the 1-year re-entry guarantee in the price. The gate (GATE_EXCLUSION_WHOLE_HOME)
// is decided once, in the estimate engine (wholeHomeSealInputs); the pricer only prices the pick.
function wholeHomeSealTerms(options = {}) {
  options = sanitizePricerOptions('exclusion', options);
  if (options.sealScope !== 'whole_home') return null;
  const sized = Number(options.homeSqFt) > 0;
  const sqFt = sized ? Number(options.homeSqFt) : 2000;
  // The same home-size table the spot-seal pricer reads: Settings (pricing_config
  // onetime_exclusion.minimums_by_home_sqft, hydrated by db-bridge) reaches whole-home quotes.
  // A saved estimate's quote-time minimum (frozenMinimum) beats the live table; older rows without one use it.
  const frozen = Number(options.frozenMinimum) > 0 ? Number(options.frozenMinimum) : null;
  const { wholeHomeMinimumV2 } = require('./exclusion-pricing-v2');
  const liveMinimum = options.exclusionPricingV2 === true
    ? wholeHomeMinimumV2(sqFt)
    : _bracketLookup(sqFt, SPECIALTY.exclusion.minimumsByHomeSqFt, 'maxSqFt').minimum;
  const minimum = frozen ?? liveMinimum;
  return {
    minimum,
    homeSqFt: sqFt,
    guaranteeHomeSqFt: Number(options.guaranteeHomeSqFt) > 0 ? Number(options.guaranteeHomeSqFt) : sqFt,
    sized,
    stories: options.stories,
    roofType: options.roofType,
    frozenRenewal: options.frozenRenewal,
  };
}

// The job floor: a whole-home seal's home-size minimum, else the spot-seal floor.
function exclusionJobFloor(cfg, wholeHome, totalLinearMeshLF) {
  if (wholeHome) return wholeHome.minimum;
  return totalLinearMeshLF > 0 ? cfg.floors.includesLinearMesh : cfg.floors.pointOnly;
}

// The included re-entry guarantee keys of a whole-home result ({} for a spot seal). The renewal
// price is the tier priceRodentGuarantee charges for the same home.
function wholeHomeGuaranteeFields(wholeHome, equivalentExclusionPoints, totalLinearMeshLF) {
  if (!wholeHome) return {};
  return {
    // No measured home size: the minimum rests on a guessed 2,000 sq ft, so the estimator's
    // guessed-size guard (footprintWasDefaulted) makes staff enter the size before the quote goes out.
    ...(wholeHome.sized ? {} : { footprintWasDefaulted: true }),
    sealScope: 'whole_home',
    includesReentryGuarantee: true,
    reentryGuaranteeMonths: RODENT.exclusionV2.wholeHomeReentryGuaranteeMonths,
    // The renewal price the quote carried (frozenRenewal) beats the live tier price.
    guaranteeRenewalPrice: Number(wholeHome.frozenRenewal) > 0 ? Number(wholeHome.frozenRenewal) : priceRodentGuarantee({
      homeSqFt: wholeHome.guaranteeHomeSqFt || wholeHome.homeSqFt,
      stories: wholeHome.stories,
      roofType: wholeHome.roofType,
      equivalentExclusionPoints,
      totalLinearMeshLF,
    }).price,
    // The quote-time minimum rides the saved row so a replay can restore it (estimate-whole-home-replay.js).
    wholeHomeMinimum: wholeHome.minimum,
  };
}

// Roof style terms (GATE_EXCLUSION_ROOF_STYLE_PRICING, owner 2026-11-19 choice 2A). Null without a pick, so every
// caller keeps the no-pick path byte for byte. The gate is decided once, in the estimate engine (roofStyleInputs); the
// pricer only prices the pick. A saved estimate's quote-time rates (frozen*) beat the live constants, field by field.
const TILE_ROOF_STYLES = ['flat_tile', 'barrel_tile'];
function roofStyleTerms(options, cfg) {
  options = sanitizePricerOptions('exclusion', options);
  const style = options.roofStyle;
  if (!style) return null;
  const positive = (value, fallback) => (Number(value) > 0 ? Number(value) : fallback);
  const tile = TILE_ROOF_STYLES.includes(style);
  const barrel = style === 'barrel_tile';
  return {
    style,
    tile,
    barrel,
    // One tile multiplier source: quote-time frozen rate first, else V2 1.5x when GATE_EXCLUSION_PRICING_V2 is live, else Settings/code default.
    multiplier: tile
      ? positive(
        options.frozenTileMultiplier,
        options.exclusionPricingV2 === true
          ? require('./exclusion-pricing-v2').EXCLUSION_PRICING_V2_TILE_MULTIPLIER
          : positive(SPECIALTY.exclusion.roofMultipliers?.tile, cfg.tileRoofMultiplier),
      )
      : 1,
    eaveFt: barrel ? Math.max(0, Number(options.barrelEaveFt) || 0) : 0,
    perFt: positive(options.frozenBarrelPerFt, cfg.barrelEaveClosure.perFt),
    minimum: positive(options.frozenBarrelMinimum, cfg.barrelEaveClosure.minimum),
  };
}

// The roof style keys of a priced result and each of its rows ({} without a pick). The quote-time multiplier and
// per-foot terms ride the saved rows so a replay can restore them (estimate-roof-style-replay.js).
function roofStyleFields(roof) {
  if (!roof) return {};
  return {
    roofStyle: roof.style,
    ...(roof.tile ? { tileRoofMultiplier: roof.multiplier } : {}),
    ...(roof.barrel ? { barrelEavePerFt: roof.perFt, barrelEaveMinimum: roof.minimum } : {}),
  };
}

// The minimum row's name for the floor that lifted the price.
function exclusionMinimumRowText(wholeHome, floor) {
  if (!wholeHome) {
    return { component: 'job_minimum', label: 'Rodent Exclusion — Job Minimum', detail: `Exclusion jobs carry a $${floor} minimum.` };
  }
  return {
    component: 'whole_home_minimum',
    label: 'Rodent Exclusion — Whole-home seal minimum',
    detail: `Whole-home seal minimum for a ${wholeHome.homeSqFt.toLocaleString('en-US')} sq ft home.`,
  };
}

// The hold for a barrel tile roof with no eave footage: the existing quote-required flags, which the staff send and the
// lead auto-send both refuse, and no warranty until the footage is entered. One shape for the V2 rows and the
// legacy-shaped exclusion (estimate-engine), so no exclusion shape can send an unmeasured barrel quote.
function barrelMeasurementHold({ legacyShape = false } = {}) {
  return {
    quoteRequired: true,
    requiresCustomQuote: true,
    customQuoteReason: 'barrel_eave_footage_required',
    requiresManualReview: true,
    manualReviewReasons: [legacyShape
      ? 'Barrel tile roof: switch this quote to the per-point exclusion and enter the eave footage before it is sent.'
      : 'Barrel tile roof: enter the eave footage before this quote is sent.'],
    warrantyEligible: false,
  };
}

// ============================================================
// RODENT EXCLUSION V2 (unified mesh-point + bird-box + linear-mesh)
// ============================================================
// Replaces legacy simple/moderate/advanced model and the separate
// rodentWireMesh / rodentBirdBoxes line items with a single unified
// calculation. Per-item difficulty is captured at input time — no
// blanket tile/roof multiplier applied to the whole property.
function priceRodentExclusionV2(options = {}) {
  const {
    standardWireMeshPoints = 0,
    advancedWireMeshPoints = 0,
    standardBirdBoxes = 0,
    tileHighBirdBoxes = 0,
    customBirdBoxes = 0,
    meshSoftLF = 0,
    meshConcreteLF = 0,
    urgency = 'ROUTINE',
    afterHours = false,
  } = options;

  const cfg = RODENT.exclusionV2;
  const wholeHome = wholeHomeSealTerms(options);
  const roof = roofStyleTerms(options, cfg);
  const ins = RODENT.inspection || { fee: cfg.inspectionFee, waiveIfApprovedTotalOver: 995 };

  const stdPts = Math.max(0, Number(standardWireMeshPoints) || 0);
  const advPts = Math.max(0, Number(advancedWireMeshPoints) || 0);
  const stdBoxes = Math.max(0, Number(standardBirdBoxes) || 0);
  const tileBoxes = Math.max(0, Number(tileHighBirdBoxes) || 0);
  const custBoxes = Math.max(0, Number(customBirdBoxes) || 0);
  const softLF = Math.max(0, Number(meshSoftLF) || 0);
  const hardLF = Math.max(0, Number(meshConcreteLF) || 0);

  // Two-story factor (owner 2026-11-26, "fix this"): the roof/high points of a home of two or more stories take
  // RODENT.exclusionV2.modifiers.twoStory on top of the roof-style multiplier. Roof/high points ONLY: ground points,
  // bird boxes, linear mesh, the barrel closure, the job floor and the inspection never take it. A quote priced before
  // the rule keeps its price: options.legacyTwoStory (from input.legacyTwoStoryRoof, the estimate-level rule stamp the
  // estimate engine reads, see estimate-floor-signal-replay.js) drops the factor. Stories come from the inputs being priced.
  const twoStoryRaw = require('./exclusion-pricing-v2').twoStoryMultiplierForExclusion(options, cfg);
  const twoStoryFactor = options.legacyTwoStory !== true && Number(options.stories) >= 2 && twoStoryRaw > 0 ? twoStoryRaw : 1;
  const { standard: standardPointRate, roofHigh: advancedPointRate } = require('./seal-spot-price').sealSpotRates(cfg.wireMeshPoints, (roof ? roof.multiplier : 1) * twoStoryFactor, { wholeHome: !!wholeHome, legacy: options.legacySealSpotPrice });

  const wireMeshPointSubtotal =
    stdPts * standardPointRate +
    advPts * advancedPointRate;

  const birdBoxSubtotal =
    stdBoxes * cfg.birdBoxes.standard +
    tileBoxes * cfg.birdBoxes.tileHighAccess +
    custBoxes * cfg.birdBoxes.customOversized;

  const linearMeshSubtotal =
    softLF * cfg.linearMesh.softRatePerLF +
    hardLF * cfg.linearMesh.hardRatePerLF;

  const totalLinearMeshLF = softLF + hardLF;

  // Barrel tile eave closure: per measured foot with a minimum for the line; no feet, no line.
  const barrelClosureSubtotal = roof && roof.eaveFt > 0
    ? Math.max(roof.minimum, Math.round(roof.eaveFt * roof.perFt * 100) / 100)
    : 0;

  const rawInstall =
    wireMeshPointSubtotal +
    birdBoxSubtotal +
    linearMeshSubtotal +
    barrelClosureSubtotal;

  const floor = exclusionJobFloor(cfg, wholeHome, totalLinearMeshLF);

  const installPrice = Math.max(floor, Math.round(rawInstall));
  const installWithUrgency = applyUrgency(installPrice, urgency, afterHours, options.legacyUrgency === true);

  const inspectionWaived = isExclusionInspectionWaived(options, installWithUrgency, ins); const sameDayCreditApplied = require('./exclusion-pricing-v2').wasWaivedSolelyBySameDayCredit(options, installWithUrgency, ins);
  const inspectionFee = inspectionWaived ? 0 : ins.fee;

  const total = installWithUrgency + inspectionFee;

  const w = cfg.equivalentPointWeights;
  const equivalentExclusionPoints =
    stdPts * w.standardWireMeshPoint +
    advPts * w.advancedWireMeshPoint +
    stdBoxes * w.standardBirdBox +
    tileBoxes * w.tileHighBirdBox +
    custBoxes * w.customBirdBox +
    Math.ceil(totalLinearMeshLF / w.linearMeshLFPer);

  const totalItems = stdPts + advPts + stdBoxes + tileBoxes + custBoxes;

  // Barrel tile picked with no eave footage: the closure has no price yet, so the quote is parked with the
  // existing quote-required flags (the staff send and the lead auto-send both refuse them) until the footage
  // is entered, and it carries no re-entry guarantee until then (owner 2026-11-26, "fix all seven"). A stored
  // estimate replayed after it was sent (options.legacyBarrelUnmeasured) keeps the terms it was sent with.
  const barrelNeedsMeasurement = !!(roof && roof.barrel && roof.eaveFt <= 0);
  const barrelHold = barrelNeedsMeasurement && options.legacyBarrelUnmeasured !== true;
  const barrelHoldFields = barrelHold
    ? {
      ...barrelMeasurementHold(),
      // A held whole-home seal advertises no included guarantee until the footage is entered.
      ...(wholeHome ? { includesReentryGuarantee: false, reentryGuaranteeMonths: undefined } : {}),
    }
    : {};

  const guaranteeFields = {
    ...wholeHomeGuaranteeFields(wholeHome, equivalentExclusionPoints, totalLinearMeshLF),
    ...roofStyleFields(roof),
    ...barrelHoldFields,
  };

  const parts = [];
  if (stdPts + advPts > 0)
    parts.push(`${stdPts + advPts} wire-mesh point${stdPts + advPts !== 1 ? 's' : ''}`);
  if (stdBoxes + tileBoxes + custBoxes > 0)
    parts.push(`${stdBoxes + tileBoxes + custBoxes} bird-box exclusion${stdBoxes + tileBoxes + custBoxes !== 1 ? 's' : ''}`);
  if (totalLinearMeshLF > 0)
    parts.push(`${totalLinearMeshLF} LF mesh`);
  if (barrelClosureSubtotal > 0)
    parts.push(`${roof.eaveFt} ft barrel tile eave closure`);
  const inspectDetail = inspectionFee > 0
    ? ` + $${inspectionFee} inspect`
    : (inspectionWaived ? ' (inspect waived)' : '');
  const detail = parts.length > 0
    ? `${parts.join(', ')}${inspectDetail}`
    : `Rodent Exclusion${inspectDetail}`;

  // Per-section line items (owner directive 2026-08-26): each exclusion
  // section quotes as its own line on the estimate instead of one combined
  // price. All rows keep service 'rodent_exclusion' so catalog linking,
  // family classification/adoption, and completion profiles see the same
  // identity as the old single row; rows sum EXACTLY to `total`. The word
  // "inspection" is deliberately avoided in names/labels — estimate-public's
  // isInspectionReviewOneTimeItem would classify such a row non-billable.
  // Rows must reconcile to installPrice to the CENT: a fractional measured
  // quantity (20.1 LF) makes the component subtotals fractional, and a
  // delta computed against the ROUNDED raw install would leave the rows
  // summing $0.40 over the price the estimate persists (codex #3521 r2 P2).
  // Each component is rounded to cents and the minimum delta is taken
  // against that cent-rounded component sum.
  // The pricer's install price is a WHOLE-dollar figure (max(floor,
  // round(raw))), so the cent-rounded rows can land above OR below it by
  // under a dollar. The remainder is one number: when the job minimum
  // lifted the price it is the minimum row; otherwise (pre-push P0 on
  // #3521 — fractional work above the minimum) it folds into the last
  // component row, so the rows never exceed the price the engine charges.
  const cents = (value) => Math.round(value * 100) / 100;
  const componentSubtotal = cents(
    cents(wireMeshPointSubtotal) + cents(birdBoxSubtotal) + cents(linearMeshSubtotal) + cents(barrelClosureSubtotal)
  );
  const minimumApplied = floor > Math.round(rawInstall);
  const reconcileDelta = cents(installPrice - componentSubtotal);
  const floorDelta = minimumApplied ? Math.max(0, reconcileDelta) : 0;
  const roundingDelta = minimumApplied ? 0 : reconcileDelta;
  const urgencyDelta = Math.max(0, cents(installWithUrgency - installPrice));
  const { _internals: durationInternals, durationMetadataFields } = require('./service-duration');
  const jobEstimatedOnSiteMinutes = durationInternals.rodentExclusionOnSiteMinutes({
    quantities: {
      standardWireMeshPoints: stdPts,
      advancedWireMeshPoints: advPts,
      standardBirdBoxes: stdBoxes,
      tileHighBirdBoxes: tileBoxes,
      customBirdBoxes: custBoxes,
      meshSoftLF: softLF,
      meshConcreteLF: hardLF,
    },
    barrelEaveFt: roof ? roof.eaveFt : 0,
    roofStyle: roof ? roof.style : null,
    sealScope: wholeHome ? 'whole_home' : null,
    homeSqFt: wholeHome ? wholeHome.homeSqFt : null,
  }, { stories: twoStoryFactor > 1 ? 2 : 1 });
  const exclusionDurationFields = jobEstimatedOnSiteMinutes
    ? { ...durationMetadataFields(jobEstimatedOnSiteMinutes), jobEstimatedOnSiteMinutes }
    : {};

  const componentLineItems = [];
  const pushComponent = (component, label, price, componentDetail) => {
    componentLineItems.push({
      service: 'rodent_exclusion',
      component,
      name: label,
      label,
      price: cents(price),
      detail: componentDetail,
      pricingVersion: 'RODENT_EXCLUSION_V2_MESH_BIRD_BOX',
      ...(jobEstimatedOnSiteMinutes ? { jobEstimatedOnSiteMinutes } : {}),
      ...guaranteeFields, ...require('./exclusion-pricing-v2').sameDayCreditLineFields(sameDayCreditApplied),
    });
  };
  const unitParts = (pairs) => pairs.filter(([count]) => count > 0)
    .map(([count, text]) => `${count} ${text}`).join(', ');
  if (wireMeshPointSubtotal > 0) {
    pushComponent('wire_mesh_points', 'Rodent Exclusion — Wire Mesh Points', wireMeshPointSubtotal,
      unitParts([
        [stdPts, `standard @ $${standardPointRate}/pt`],
        [advPts, roof && roof.tile
          ? `roof/high tile${twoStoryFactor > 1 ? ' two-story' : ''} @ $${advancedPointRate.toFixed(2)}/pt`
          : (twoStoryFactor > 1
            ? `roof/high two-story @ $${advancedPointRate.toFixed(2)}/pt`
            : `roof/high @ $${advancedPointRate}/pt`)],
      ]));
  }
  if (birdBoxSubtotal > 0) {
    pushComponent('bird_boxes', 'Rodent Exclusion — Bird Boxes', birdBoxSubtotal,
      unitParts([
        [stdBoxes, `standard @ $${cfg.birdBoxes.standard}`],
        [tileBoxes, `tile/high @ $${cfg.birdBoxes.tileHighAccess}`],
        [custBoxes, `custom @ $${cfg.birdBoxes.customOversized}+`],
      ]));
  }
  if (linearMeshSubtotal > 0) {
    pushComponent('linear_mesh', 'Rodent Exclusion — Linear Mesh', linearMeshSubtotal,
      unitParts([
        [softLF, `LF soft @ $${cfg.linearMesh.softRatePerLF}/LF`],
        [hardLF, `LF hard @ $${cfg.linearMesh.hardRatePerLF}/LF`],
      ]));
  }
  if (barrelClosureSubtotal > 0) {
    pushComponent('barrel_eave_closure', `Barrel tile eave closure (${roof.eaveFt} ft)`, barrelClosureSubtotal,
      `${roof.eaveFt} ft of eave @ $${roof.perFt}/ft, $${roof.minimum} minimum for this line.`);
  }
  // A whole-home seal with no counted points still quotes its home-size minimum as a row.
  if (componentLineItems.length > 0 || wholeHome) {
    if (floorDelta > 0) {
      const minimumRow = exclusionMinimumRowText(wholeHome, floor);
      pushComponent(minimumRow.component, minimumRow.label, floorDelta, minimumRow.detail);
    } else if (roundingDelta !== 0) {
      // Round once: the install total takes the whole-dollar rounding; a barrel closure row keeps its exact cent amount
      // (max(minimum, feet x rate)). The remainder (|r| <= $0.50) goes to the LARGEST non-closure row that stays >= 0 after
      // the adjustment (ties: the later row); if none can absorb it, the closure row takes it (it is >= the minimum, so it
      // always can). No row is ever negative, and the rows always sum to the price. Without a roof style pick the long-standing
      // rule is kept byte for byte: the last row takes it, unless that would make it negative.
      const absorbs = componentLineItems.filter((row) => row.component !== 'barrel_eave_closure' && row.price + roundingDelta >= 0);
      const largest = absorbs.reduce((best, row) => (!best || row.price >= best.price ? row : best), null);
      const lastRow = componentLineItems[componentLineItems.length - 1];
      const target = (!roof && lastRow.price + roundingDelta >= 0 ? lastRow : largest)
        || componentLineItems.find((row) => row.component === 'barrel_eave_closure')
        || lastRow;
      target.price = cents(target.price + roundingDelta);
    }
    if (urgencyDelta > 0) {
      pushComponent('urgency_surcharge', 'Rodent Exclusion — Urgency Surcharge', urgencyDelta,
        'Same-day / after-hours scheduling surcharge.');
    }
    if (inspectionFee > 0) {
      pushComponent('inspect_fee', 'Rodent Exclusion — Inspect & Assessment', inspectionFee,
        `$${inspectionFee} inspect fee — waived with rodent service opt-in or approved work over $${ins.waiveIfApprovedTotalOver}.`);
    } else if (inspectionWaived) {
      componentLineItems[0].detail = `${componentLineItems[0].detail} (inspect waived)`;
    }
  }

  return {
    service: 'rodent_exclusion',
    name: 'Rodent Exclusion',
    pricingVersion: 'RODENT_EXCLUSION_V2_MESH_BIRD_BOX',
    price: total,
    detail,

    // Per-section rows for the estimate (empty when nothing is quoted —
    // callers fall back to this summary object as the single line item).
    lineItems: componentLineItems,

    quantities: {
      standardWireMeshPoints: stdPts,
      advancedWireMeshPoints: advPts,
      standardBirdBoxes: stdBoxes,
      tileHighBirdBoxes: tileBoxes,
      customBirdBoxes: custBoxes,
      meshSoftLF: softLF,
      meshConcreteLF: hardLF,
      totalLinearMeshLF,
    },

    subtotals: {
      wireMeshPointSubtotal,
      birdBoxSubtotal,
      linearMeshSubtotal,
      rawInstall,
    },

    floor,
    floorApplied: installPrice > rawInstall,
    inspectionFee,
    inspectionWaived,
    installPrice: installWithUrgency,
    total,

    equivalentExclusionPoints,
    ...exclusionDurationFields,
    warrantyEligible: true,
    exclusionCompleted: total > 0,
    ...guaranteeFields, ...require('./exclusion-pricing-v2').sameDayCreditLineFields(sameDayCreditApplied),
    // Barrel tile picked with no measured eave: no closure line, and the tool says it needs a measurement.
    ...(barrelNeedsMeasurement ? { barrelClosureNeedsMeasurement: true } : {}),
  };
}

// ============================================================
// RODENT INSPECTION (standalone diagnostic visit)
// ============================================================
// Creditable toward exclusion or full remediation when approved within 14
// days. Used when a customer wants a paid inspection without committing to
// remediation work upfront.
function priceRodentInspection(options = {}) {
  const ins = RODENT.inspection;
  const legacy = options && options.legacyRodentAudit1202 === true;
  if (!legacy && options && options.waveGuardMember === true) {
    return {
      service: 'rodent_inspection',
      name: 'Rodent Inspection',
      price: 0,
      waived: true,
      waiveReason: 'waveguard_member_free_assessment',
      discountable: false,
      excludeFromPctDiscount: true,
      creditableWithinDays: ins.creditableWithinDays,
      detail: 'FREE Rodent Assessment — included for active WaveGuard members',
    };
  }
  if (options && options.wholeHomeExclusionCredit === true) {
    return {
      service: 'rodent_inspection',
      name: 'Rodent Inspection',
      price: 0,
      waived: true,
      waiveReason: 'whole_home_exclusion_same_day_credit',
      discountable: false,
      excludeFromPctDiscount: true,
      creditableWithinDays: ins.creditableWithinDays,
      detail: `$${ins.fee} Rodent Inspection credited toward same-day whole-home exclusion`,
    };
  }
  return {
    service: 'rodent_inspection',
    name: 'Rodent Inspection',
    price: ins.fee,
    creditableWithinDays: ins.creditableWithinDays,
    detail: `$${ins.fee} inspection (creditable for ${ins.creditableWithinDays} days toward remediation work)`,
  };
}

// ============================================================
// RODENT GUARANTEE (gated, 3 tiers by complexity)
// ============================================================
// Eligibility: trap + exclusion + no activity after final trap check.
// Sanitation is NOT required (owner ruling 2026-11-23, matches the signed
// agreement). Caller passes the eligibility flags and home-complexity
// facts; we determine tier and price.
function priceRodentGuarantee(options = {}) {
  const {
    homeSqFt = 2000,
    stories = 1,
    roofType = 'shingle',
    sealedPoints = 0,
    equivalentExclusionPoints = null,
    totalLinearMeshLF = 0,
    eligibility = {},
  } = options;

  const cfg = RODENT.guarantee;

  // Eligibility check — caller signals each flag; missing = not eligible
  // A stored pricing_config list that still names a retired flag (sanitation)
  // cannot re-impose it.
  const retired = new Set(cfg.retiredEligibilityFlags || []);
  const required = cfg.eligibilityRequires.filter(flag => !retired.has(flag));
  const missing = required.filter(flag => !eligibility[flag]);
  const eligible = missing.length === 0;

  // V2 callers pass equivalentExclusionPoints (weighted: bird boxes count
  // heavier); V1 callers pass raw sealedPoints. Use whichever is available.
  const effectivePoints = Number(equivalentExclusionPoints ?? sealedPoints) || 0;
  const meshLF = Number(totalLinearMeshLF) || 0;
  const storiesNum = Number(stories) || 1;
  const homeSqFtNum = Number(homeSqFt) || 0;
  // Roof type arrives from property lookup / verified overrides in mixed case
  // (e.g. 'TILE'); case-fold so tile roofs reliably promote the tier.
  const roofTypeNorm = String(roofType || '').trim().toLowerCase();

  let tier = 'standard';
  if (homeSqFtNum > 4000 || effectivePoints > 15 || meshLF > 150) {
    tier = 'estate';
  } else if (
    homeSqFtNum > 2500 ||
    storiesNum >= 2 ||
    roofTypeNorm === 'tile' ||
    effectivePoints >= 9 ||
    (meshLF > 75 && meshLF <= 150)
  ) {
    tier = 'complex';
  }

  const price = cfg[tier];

  return {
    service: 'rodent_guarantee',
    name: `Rodent Guarantee Service (${tier})`,
    price,
    tier,
    eligible,
    eligibilityMissing: missing,
    effectivePoints,
    // Fixed per-tier price. WAVEGUARD.excludedFromPercentDiscount blocks the
    // automatic paths, but the manual/coupon pass filters on line-level flags
    // only (see isManualOneTimeDiscountEligible) — same treatment as the
    // trap-only retainer.
    discountEligible: false,
    excludedFromCoupons: true,
    detail: eligible
      ? `$${price}/yr — 12-month re-entry warranty, renewable annually (${tier} tier)`
      : `INELIGIBLE — missing: ${missing.join(', ')}`,
  };
}

// ============================================================
// SPEC FUNCTIONS — Missing services pricing spec (April 2026)
// Distinct from legacy pest/lawn pricers above. Spec doc:
// ~/Downloads/missing-services-pricing-spec.md
// ============================================================

function _applyMargin(cost, targetMargin) {
  return cost / (1 - targetMargin);
}
function _round5(price) {
  return Math.round(price / 5) * 5;
}

// 1. Rodent Plugging (entry-point sealing)
function calculatePluggingPrice(config = {}) {
  const {
    entryPoints = 0,
    materialType = 'caulkSealant',
    isStandalone = true,
    accessDifficulty = 'standard',
  } = config;
  const MATERIAL_COSTS = { copperMesh: 0.85, steelWool: 0.40, xcluder: 1.50, caulkSealant: 0.30 };
  const MINUTES_PER_POINT = { standard: 3, difficult: 5 };
  const TRIP_CHARGE = isStandalone ? 45.00 : 0;
  const materialCost = entryPoints * (MATERIAL_COSTS[materialType] ?? 1.00);
  const laborMinutes = entryPoints * (MINUTES_PER_POINT[accessDifficulty] ?? 3);
  const laborCost = (laborMinutes / 60) * GLOBAL.LABOR_RATE;
  const MINIMUM_PRICE = isStandalone ? 95 : 45;
  const totalCost = materialCost + laborCost + TRIP_CHARGE;
  const price = Math.max(MINIMUM_PRICE, _applyMargin(totalCost, 0.65));
  return {
    service: 'rodent_plugging',
    name: 'Rodent Entry-Point Plugging',
    price: _round5(price),
    detail: `${entryPoints} pt${entryPoints === 1 ? '' : 's'} | ${materialType}${isStandalone ? ' | standalone' : ' | add-on'}`,
    materialCost: Math.round(materialCost * 100) / 100,
    laborCost: Math.round(laborCost * 100) / 100,
    tripCharge: TRIP_CHARGE,
    upsellExclusion: entryPoints >= 16,
  };
}

// 2. Termite Foam (Termidor Foam spot treatment)
function calculateFoamPrice(config = {}) {
  const {
    applicationPoints = 0,
    cansEstimated,
    isAddOnToLiquid = false,
    accessType = 'accessible',
  } = sanitizePricerOptions('foam', config);
  const FOAM_COST_PER_CAN = 30.00;
  const cans = cansEstimated || Math.max(1, Math.ceil(applicationPoints / 10));
  const materialCost = cans * FOAM_COST_PER_CAN;
  const MINUTES_PER_POINT = { accessible: 2, drillRequired: 4 };
  const laborMinutes = applicationPoints * (MINUTES_PER_POINT[accessType] ?? 2);
  const laborCost = (laborMinutes / 60) * GLOBAL.LABOR_RATE;
  const setupLabor = (10 / 60) * GLOBAL.LABOR_RATE;
  const BUNDLE_DISCOUNT = isAddOnToLiquid ? 0.15 : 0;
  const totalCost = materialCost + laborCost + setupLabor;
  const preDiscountPrice = _applyMargin(totalCost, 0.62);
  const price = preDiscountPrice * (1 - BUNDLE_DISCOUNT);
  // Owner directive 2026-06-25: foam minimum removed for all foam (mirrors foamDrill.floor 0);
  // true tiered cost/margin flows through. Clamp kept only to prevent a negative price.
  const MINIMUM_PRICE = 0;
  return {
    service: 'termite_foam',
    name: 'Termidor Foam Spot Treatment',
    price: Math.max(MINIMUM_PRICE, _round5(price)),
    detail: `${applicationPoints} pt${applicationPoints === 1 ? '' : 's'} | ${cans} can${cans === 1 ? '' : 's'}${isAddOnToLiquid ? ' | bundled (-15%)' : ''}`,
    materialCost: Math.round(materialCost * 100) / 100,
    laborCost: Math.round((laborCost + setupLabor) * 100) / 100,
    cansUsed: cans,
    bundleDiscount: BUNDLE_DISCOUNT > 0,
  };
}

// 3. Stinging Insect (multiplier-stack spec version)
function calculateStingingPrice(config = {}) {
  const {
    nestCount = 1,
    nestType = 'wasp',
    location = 'eave',
    isUrgent = false,
    isAfterHours = false,
  } = config;
  const NEST_TYPE_MULTIPLIER = { mudDauber: 1.0, wasp: 1.2, hornet: 1.5, yellowJacket: 1.8 };
  const LOCATION_MULTIPLIER = { ground: 1.0, eave: 1.1, tree: 1.2, wall: 1.4, attic: 1.5, high: 1.6 };
  const BASE_MATERIAL_PER_NEST = 12.00;
  const laborMinutes = 15 + (Math.max(0, nestCount - 1) * 8);
  const laborCost = (laborMinutes / 60) * GLOBAL.LABOR_RATE;
  const materialCost = nestCount * BASE_MATERIAL_PER_NEST;
  const typeMult = NEST_TYPE_MULTIPLIER[nestType] ?? 1.2;
  const locationMult = LOCATION_MULTIPLIER[location] ?? 1.0;
  const URGENT_SURCHARGE = isUrgent ? 1.25 : 1.0;
  const AFTER_HOURS_SURCHARGE = isAfterHours ? 1.50 : 1.0;
  const baseCost = materialCost + laborCost;
  const adjustedCost = baseCost * typeMult * locationMult;
  const preMarginPrice = _applyMargin(adjustedCost, 0.68);
  const price = preMarginPrice * URGENT_SURCHARGE * AFTER_HOURS_SURCHARGE;
  const MIN = isAfterHours ? 175 : isUrgent ? 125 : 95;
  return {
    service: 'stinging_insect_v2',
    name: `Stinging Insect — ${nestType}`,
    price: Math.max(MIN, _round5(price)),
    detail: `${nestCount} nest${nestCount === 1 ? '' : 's'} | ${nestType} | ${location}${isUrgent ? ' | urgent' : ''}${isAfterHours ? ' | after-hours' : ''}`,
    materialCost: Math.round(materialCost * 100) / 100,
    laborCost: Math.round(laborCost * 100) / 100,
    nestCount, nestType,
    surcharges: { urgent: isUrgent, afterHours: isAfterHours },
    riskLevel: typeMult >= 1.5 ? 'high' : 'moderate',
  };
}

// 4. Exclusion V2 (sqft-tiered, roof/construction-aware)
function calculateExclusionPrice(config = {}) {
  const {
    sqft = 0,
    stories = 1,
    roofType = 'shingle',
    entryPointsFound,
    includesScreening = false,
    constructionType = 'stucco',
  } = config;
  const estimatedPoints = entryPointsFound || (Math.ceil(sqft / 200) + (stories > 1 ? 8 : 0));
  const BLENDED_MATERIAL_PER_POINT = 3.50;
  const materialCost = estimatedPoints * BLENDED_MATERIAL_PER_POINT;
  const screeningCost = includesScreening ? (sqft * 0.015) + 45 : 0;
  const ROOF_MULTIPLIER = { shingle: 1.0, flat: 1.0, metal: 1.2, tile: 1.4 };
  const baseMinutesPerPoint = 5;
  const roofMult = ROOF_MULTIPLIER[roofType] ?? 1.0;
  const storyMult = stories > 1 ? 1.3 : 1.0;
  const laborMinutes = (estimatedPoints * baseMinutesPerPoint * roofMult * storyMult)
    + 30 + (includesScreening ? 45 : 0);
  const laborCost = (laborMinutes / 60) * GLOBAL.LABOR_RATE;
  const CONSTRUCTION_MULT = { block: 1.0, stucco: 1.1, frame: 1.2 };
  const constructionMult = CONSTRUCTION_MULT[constructionType] ?? 1.1;
  const totalCost = (materialCost + screeningCost + laborCost) * constructionMult;
  const price = _applyMargin(totalCost, 0.60);
  const MIN_BY_TIER = { small: 395, medium: 595, large: 895, xlarge: 1295 };
  const tier = sqft < 1500 ? 'small' : sqft < 2500 ? 'medium' : sqft < 4000 ? 'large' : 'xlarge';
  return {
    service: 'exclusion_v2',
    name: 'Full Rodent Exclusion',
    price: Math.max(MIN_BY_TIER[tier], _round5(price)),
    detail: `${tier} (${sqft} sf) | ${estimatedPoints} pts | ${roofType} roof, ${stories}-story${includesScreening ? ' | +screening' : ''}`,
    materialCost: Math.round((materialCost + screeningCost) * 100) / 100,
    laborCost: Math.round(laborCost * 100) / 100,
    estimatedPoints, tier,
    estimatedHours: Math.round(laborMinutes / 60 * 10) / 10,
    multiVisit: laborMinutes > 240,
    // Sold-scope flag the customer estimate's copy pack reads (codex #3823
    // r5 P1): vent screening is promised only when it was priced.
    includesScreening: includesScreening === true,
  };
}

// 5. Rodent Guarantee Combo (Exclusion + Bait Stations + guarantee premium)
function calculateRodentGuaranteeCombo(config = {}) {
  const {
    sqft = 0, stories = 1, roofType = 'shingle', entryPointsFound,
    includesScreening = false, constructionType = 'stucco',
    baitStationTier = 'enhanced',
    stationCount,
    guaranteeTerm = 12,
  } = config;

  const exclusion = calculateExclusionPrice({
    sqft, stories, roofType, entryPointsFound, includesScreening, constructionType,
  });

  // Bait stations at the standard footprint bracket (owner 2026-08-29): the
  // post-exclusion modifier (~28% off, $55/mo floor) is RETIRED — one price
  // for everyone — so the combo prices the same per-application figure a
  // standalone quote would, and the station count is the bracket allowance
  // unless the caller states one (codex #3591 r14 P2).
  const bait = priceRodentBait({ footprint: sqft, lawnSqFt: 0, lotSqFt: sqft, features: {}, roofType });
  const stations = stationCount
    ? assertPositiveInteger(assertNonNegativeQuantity(stationCount, 'stationCount'), 'stationCount')
    : bait.stations;
  const exceedsStationAllowance = stations > bait.stations;
  const baitQuarterly = Number(bait.perVisit) || 0;

  const GUARANTEE_PREMIUM = { 12: 0.15, 24: 0.25 };
  const term = GUARANTEE_PREMIUM[guaranteeTerm] ? guaranteeTerm : 12;
  const guaranteePremiumRate = GUARANTEE_PREMIUM[term];
  const baitTotal = baitQuarterly * (term === 24 ? 8 : 4);
  const componentTotal = exclusion.price + baitTotal;
  const bundleDiscount = 0;
  const guaranteeSurcharge = componentTotal * guaranteePremiumRate;
  const totalPackagePrice = componentTotal + guaranteeSurcharge;

  const MINIMUM_COMBO = { 12: 695, 24: 995 };
  const finalPrice = Math.max(MINIMUM_COMBO[term], _round5(totalPackagePrice));
  const upfrontRevenue = exclusion.price + guaranteeSurcharge;

  return {
    service: 'rodent_guarantee_combo',
    name: `Rodent Guarantee Combo (${term} mo)`,
    price: finalPrice,
    detail: `Exclusion + ${stations} bait stations + ${term}-mo guarantee`,
    breakdown: {
      exclusionPrice: exclusion.price,
      baitStationQuarterly: baitQuarterly,
      baitStationTotal: baitTotal,
      bundleDiscount,
      baitExcludedFromBundleDiscount: true,
      guaranteePremium: guaranteePremiumRate,
      guaranteeSurcharge: _round5(guaranteeSurcharge),
    },
    guaranteeTerm: term,
    stationCount: stations,
    requiresManualReview: exceedsStationAllowance,
    manualReviewReasons: exceedsStationAllowance ? ['rodent_combo_station_allowance_exceeded'] : [],
    warnings: exceedsStationAllowance ? [`Requested ${stations} stations exceeds the priced allowance of ${bait.stations}; confirm the scope before sending.`] : [],
    exclusionDetails: {
      estimatedPoints: exclusion.estimatedPoints,
      estimatedHours: exclusion.estimatedHours,
      multiVisit: exclusion.multiVisit,
    },
    upfrontRevenue: _round5(upfrontRevenue),
    recurringRevenue: baitQuarterly,
  };
}

// ============================================================
// RODENT BUNDLE DISCOUNTS (combo selector)
// ============================================================
// Given the priced components present in the estimate, returns the
// discount factor and floor that should apply, plus the bundle name.
// Returns null when no bundle qualifies.
function selectRodentBundle({ hasTrapping, hasExclusion, hasSanitation, sanitationTier }) {
  const cfg = RODENT.bundles;
  if (hasTrapping && hasExclusion && hasSanitation) {
    const tier = RODENT.sanitation.legacyAliases?.[sanitationTier] || sanitationTier || 'standard';
    const floor = cfg.fullRemediation.floors[tier] || cfg.fullRemediation.floors.standard;
    return { kind: 'fullRemediation', discount: cfg.fullRemediation.discount, floor };
  }
  if (hasTrapping && hasExclusion) {
    return { kind: 'trapExclusion', discount: cfg.trapExclusion.discount, floor: cfg.trapExclusion.floor };
  }
  if (hasTrapping && hasSanitation) {
    return { kind: 'trapSanitation', discount: cfg.trapSanitation.discount, floor: cfg.trapSanitation.floor };
  }
  return null;
}

function applyRodentBundle(componentTotal, bundle) {
  if (!bundle) return { discounted: componentTotal, savings: 0 };
  const discounted = componentTotal * (1 - bundle.discount);
  const floored = Math.max(bundle.floor, Math.round(discounted / 10) * 10);
  const finalTotal = Math.min(componentTotal, floored);
  return {
    discounted: finalTotal,
    savings: Math.max(0, Math.round(componentTotal - finalTotal)),
  };
}

module.exports = {
  assertFinitePriceFields,
  resolveGuaranteeHomeSize,
  barrelMeasurementHold,
  oneTimeLawnPlateauMonthly,
  calcBermudaRemovalAnnualCost,
  pricePestControl, pricePestInitialRoach, priceLawnCare, priceTreeShrub,
  priceCommercialLawn, priceCommercialTreeShrub, priceCommercialPest,
  priceCommercialMosquito, priceCommercialTermiteBait, priceCommercialRodentBait, pricePalmInjection,
  normalizeCommercialTermiteScope, COMMERCIAL_TERMITE_AUTO_SCOPES,
  priceMosquito, MOSQUITO_LOT_ABOVE_2_ACRES_REASON, MOSQUITO_LOT_ABOVE_2_ACRES_TEXT, MOSQUITO_LOT_ABOVE_2_ACRES_SQFT, MOSQUITO_RECORD_LOT_CAP_SQFT, MOSQUITO_LOT_AT_RECORD_CAP_TEXT, priceMosquitoMisting, priceTermiteBait, priceTermiteBond, priceTermiteStationRental, termiteProgramAnnualCostForStations, termiteAnnualPlanFeeForStations,
  termiteMonitoringMonthlyForStations,
  priceRodentBait, rodentBaitBracketFor, priceRodentTrapping,
  priceRodentTrappingFollowups, priceSanitation, priceBaitSetup,
  priceDeadAnimalRemoval, readDeadAnimalInput, withSameDayFee: require('./dead-rodent-lines').withSameDayFee,
  priceRodentInspection, priceTrapOnlyRetainer, priceRodentWireMesh,
  estimateRodentWireMeshLinearFeet, priceRodentBirdBoxes,
  selectRodentBundle, applyRodentBundle,
  priceOneTimePest, priceOneTimeLawn, priceOneTimeMosquito,
  pricePestControlUnitBand, priceOneTimePestUnitBand, unitBandQuoteRequiredLine,
  priceTrenching, priceBoraCare, pricePreSlabTermiticide, pricePreSlabTermidor,
  priceGermanRoach, priceCommercialGermanRoach, priceGermanRoachInitial,
  priceFireAntYardStandalone, priceTickControl, priceBedBug, priceBedBugTreatment, priceWDO, priceFlea, priceFleaExterior,
  priceTopDressing, priceDethatching,
  priceAreaAddOn,
  priceAreaAddOnList,
  areaAddOnCatalog,
  assertAreaAddOnHostVisit,
  AREA_ADDON_NON_HOST_SERVICES,
  normalizeAreaAddOnInput,
  isPlainAreaAddOnObject,
  assertAreaAddOnsEnabled,
  buildPricingError,
  pricePlugging, priceFoamDrill, priceRecurringFoam, priceWasp, priceStingingInsect, priceExclusion, priceRodentExclusionV2, priceRodentGuarantee,
  pluggingAreaRequiredLine, PLUGGING_AREA_REQUIRED_REASON,
  // Spec functions (Apr 2026)
  calculatePluggingPrice, calculateFoamPrice, calculateStingingPrice,
  calculateExclusionPrice, calculateRodentGuaranteeCombo,
  interpolate, laborCost,
  getOneTimeUrgencyMultiplier, applyOneTimeRecurringCustomerDiscount,
  applyOneTimeFloor, getOneTimeMosquitoAreaBucket, getOneTimeMosquitoBase,
  normalizeMosquitoProgramKey, normalizeMosquitoWaterMultiplier,
  normalizeGrassType, calcLawnAnnualCostFloor,
  recommendTreeShrubTier,
  evaluateTreeShrubTierRecommendation,
  resolveTreeShrubBedArea,
  resolvePestFootprint,
  parsePositiveMeasurement,
  resolveTermiteFootprint,
  resolveTermiteBaitPerimeter,
  resolveTrenchingMeasurements,
  resolvePalmCount,
  normalizeTrenchingTermiticideProduct,
  normalizeTrenchingApplicationRate,
  // The migration 20261119020000 reads a Crosscheck Plus name by this same rule (pre-push audit at the sixteenth push).
  namesCrosscheckPlus,
  resolveBoraCareSqFt,
  resolveBoraCareSurfaceSqFt,
  resolvePreSlabSqFt,
  normalizePreSlabTermiticideProduct,
  normalizePreSlabVolumeDiscount,
  normalizePreSlabWarranty,
  normalizePreSlabJobContext,
  BIFENTHRIN_LABEL_BOTTLE,
  normalizePestFrequency,
  normalizePestPricingVersion,
  normalizeRoachType,
  normalizeRoachSeverity,
  normalizePestDensity,
  normalizePestComplexity,
  normalizePestPropertyType,
  TS_PREMIUM_DEPRECATED_WARNING_CODE,
  TS_ENHANCED_DEPRECATED_WARNING_CODE,
};
