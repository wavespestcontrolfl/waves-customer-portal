// ============================================================
// property-calculator.js — Property measurement calculations
// ============================================================
const {
  HARDSCAPE, HARDSCAPE_ADDITIONS, BED_DENSITY, TURF_FACTORS,
  MOSQUITO,
} = require('./constants');

const PLAUSIBLE_TURF_OVERAGE_TOLERANCE_SF = 250;
const PLAUSIBLE_TURF_OVERAGE_TOLERANCE_RATIO = 0.05;

function calculateFootprint(homeSqFt, stories) {
  const sqft = Number(homeSqFt) || 0;
  return Math.round(sqft / Math.max(1, Number(stories) || 1));
}

// The first floor the county drew (`firstFloor`, left by a property lookup: property-lookup/termite-bait-walls.js, owner 2027-01-01),
// or 0. It describes this home only while the size and the story count are exactly the lookup's; a typed one goes back to the
// split. A quote saved without it replays on the split it was sold on.
const NOT_ONE_WHOLE_HOME = /condo|town|duplex|triplex|quad|attached|multi|villa|apartment|commercial/i;
function isHomeTheCountyDrew(input) {
  const wholeHome = input.isCommercial !== true && input.unitScoped !== true && input.footprintUnknown !== true
    && !NOT_ONE_WHOLE_HOME.test(String(input.propertyType || ''));
  return wholeHome && toPositiveNumber(input.firstFloor?.livingSqFt) === toPositiveNumber(input.homeSqFt)
    && Number(input.firstFloor?.stories) === (Number(input.stories) || 1);
}

function countyFirstFloorSqFt(input) {
  const sqFt = toPositiveNumber(input.firstFloor?.sqFt);
  return sqFt < toPositiveNumber(input.homeSqFt) && isHomeTheCountyDrew(input) ? sqFt : 0;
}

// The ground a pest visit goes around: the county's first floor with its garage and covered porches (`firstFloor.underRoofSqFt`, owner
// 2027-01-01), or nothing. Pest prices only. A footprint somebody measured already says what is on the ground. More than twice
// the living area is another building's or a misread.
function pestGround(input, footprint) {
  const sqFt = toPositiveNumber(input.firstFloor?.underRoofSqFt);
  const derived = [calculateFootprint(input.homeSqFt, input.stories || 1), countyFirstFloorSqFt(input)].includes(footprint);
  const plausible = sqFt > footprint && sqFt <= 2 * toPositiveNumber(input.homeSqFt);
  return derived && plausible && isHomeTheCountyDrew(input) ? { pestGroundSqFt: Math.round(sqFt) } : {};
}

// A caller's own footprint wins, unless it is only the even split worked out again (the estimate tool sends that).
function resolveGroundFootprint(input) {
  const explicit = toPositiveNumber(input.footprintSqFt ?? input.footprint);
  const split = calculateFootprint(input.homeSqFt, input.stories || 1);
  if (explicit && explicit !== split) return explicit;
  return countyFirstFloorSqFt(input) || explicit || (input.footprintUnknown === true ? 0 : split);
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

function isAffirmative(value) {
  if (value === true) return true;
  if (typeof value === 'number') return value === 1;
  return ['YES', 'TRUE', 'Y', '1'].includes(String(value || '').trim().toUpperCase());
}

function hasAffirmative(...values) {
  return values.some(isAffirmative);
}

function isPresenceValue(value) {
  if (value === true) return true;
  if (typeof value === 'number') return value > 0;
  const raw = String(value || '').trim().toUpperCase();
  if (!raw) return false;
  return !['NO', 'NONE', 'FALSE', 'N', '0', 'UNKNOWN'].includes(raw);
}

function hasPresenceValue(...values) {
  return values.some(isPresenceValue);
}

function normalizeFeatureEnum(value) {
  const raw = String(value || '').trim().toLowerCase();
  return raw || undefined;
}

function normalizeFeatureInputs(input = {}) {
  const raw = input.features || {};
  const features = { ...raw };

  features.poolCage = hasAffirmative(raw.poolCage, raw.hasPoolCage, input.poolCage, input.hasPoolCage);
  features.pool = hasAffirmative(raw.pool, raw.hasPool, input.pool, input.hasPool) || features.poolCage;
  // largeDriveway is retired estimator-wide (owner directive 2026-07-30) —
  // stripped here so replayed legacy inputs can't carry it into new profiles.
  delete features.largeDriveway;

  const poolCageSize = raw.poolCageSize ?? input.poolCageSize;
  if (poolCageSize !== undefined && poolCageSize !== null && poolCageSize !== '') {
    features.poolCageSize = poolCageSize;
  }

  features.shrubs = normalizeFeatureEnum(raw.shrubs || raw.shrubDensity || input.shrubDensity || features.shrubs);
  features.trees = normalizeFeatureEnum(raw.trees || raw.treeDensity || input.treeDensity || features.trees);
  features.complexity = normalizeFeatureEnum(raw.complexity || raw.landscapeComplexity || input.landscapeComplexity || features.complexity);
  features.nearWater = hasPresenceValue(raw.nearWater, input.nearWater);
  features.attachedGarage = hasAffirmative(raw.attachedGarage, input.attachedGarage);

  return features;
}

function estimateHardscape(lotSqFt, propertyType, features = {}) {
  // Display-style types ('Townhome', 'Duplex', 'Condo') reach the public
  // quote unnormalized; the client mirror lowercases before matching, so
  // the server must too or a townhome prices single-family hardscape and
  // the open-parcel T&S bed drifts from the mirror (Codex #6398 r17).
  const type = String(propertyType || 'single_family').trim().toLowerCase() || 'single_family';
  let fn = HARDSCAPE.single_family;
  if (type === 'commercial') fn = HARDSCAPE.commercial;
  else if (type.includes('townhome') || type === 'duplex') fn = HARDSCAPE.townhome;
  else if (type.includes('condo')) fn = HARDSCAPE.condo;

  let hs = fn(lotSqFt);
  if (features.poolCage) hs += HARDSCAPE_ADDITIONS.poolCage;
  else if (features.pool) hs += HARDSCAPE_ADDITIONS.poolNoCage;
  return Math.round(hs);
}

function calculateComplexityScore(features = {}) {
  let score = 0;
  if (features.pool || features.poolCage) score += 2;
  if (features.poolCage) score += 2;  // cage adds extra
  if (features.shrubs === 'heavy') score += 2;
  else if (features.shrubs === 'moderate') score += 1;
  if (features.trees === 'heavy') score += 2;
  else if (features.trees === 'moderate') score += 1;
  if (features.complexity === 'complex') score += 2;
  else if (features.complexity === 'moderate') score += 1;
  if (features.bedRatio >= 0.20) score += 3;
  else if (features.bedRatio >= 0.10) score += 1;
  return Math.min(score, TURF_FACTORS.length - 1);
}

function estimateLawnSqFt(lotSqFt, footprint, hardscape, features = {}) {
  const outdoorArea = lotSqFt - footprint - hardscape;
  if (outdoorArea <= 0) return 0;
  const score = calculateComplexityScore(features);
  const turfFactor = TURF_FACTORS[score];
  return Math.round(outdoorArea * turfFactor);
}

function computeTurfArea(input, fallback = {}) {
  if (hasNonNegativeNumber(input.measuredTurfSf)) {
    const measured = Number(input.measuredTurfSf);
    return {
      turfSf: measured,
      turfEstimated: false,
      turfConfidence: 'HIGH',
      turfBasis: 'measuredTurfSf',
      turfFlags: [],
    };
  }

  if (hasNonNegativeNumber(input.lawnSqFt)) {
    const lawnSqFt = Number(input.lawnSqFt);
    return {
      turfSf: lawnSqFt,
      turfEstimated: false,
      turfConfidence: 'HIGH',
      turfBasis: 'lawnSqFt',
      turfFlags: [],
    };
  }

  const estimated = toPositiveNumber(input.estimatedTurfSf);
  if (estimated > 0) {
    // Turf provenance (rides in from the lookup profile via the translate
    // boundary). A county-prior seed is a ratio guess off county records —
    // NOT a vision measurement — so it grades LOW + field-verify instead of
    // the vision-grade MEDIUM. A parcel-clamped vision number keeps its
    // grade but carries the clamp reason as a flag.
    const isCountyPrior = String(input.turfSource || '').trim().toLowerCase() === 'county_prior';
    const parcelCapFlags = input.turfCappedToParcel === true ? ['TURF_CAPPED_TO_PARCEL'] : [];
    const hasKnownMaxEstimatedTurfSf = input.maxEstimatedTurfSfKnown === true &&
      hasNonNegativeNumber(input.maxEstimatedTurfSf);
    const maxEstimatedTurfSf = hasKnownMaxEstimatedTurfSf ? Number(input.maxEstimatedTurfSf) : 0;
    if (hasKnownMaxEstimatedTurfSf && estimated > maxEstimatedTurfSf) {
      const overage = estimated - maxEstimatedTurfSf;
      const tolerance = Math.max(
        PLAUSIBLE_TURF_OVERAGE_TOLERANCE_SF,
        maxEstimatedTurfSf * PLAUSIBLE_TURF_OVERAGE_TOLERANCE_RATIO
      );
      if (overage <= tolerance) {
        return {
          turfSf: maxEstimatedTurfSf,
          turfEstimated: true,
          turfConfidence: isCountyPrior ? 'LOW' : 'MEDIUM',
          turfBasis: 'plausibleMaxTurfCap',
          turfOpenArea: maxEstimatedTurfSf,
          turfFlags: ['FIELD_VERIFY_TURF_SQFT', 'TURF_ESTIMATE_EXCEEDS_PLAUSIBLE_MAX', ...parcelCapFlags],
        };
      }
      const hasFallbackTurf =
        fallback.turfSf !== undefined &&
        fallback.turfSf !== null &&
        fallback.turfSf !== '' &&
        Number.isFinite(Number(fallback.turfSf)) &&
        Number(fallback.turfSf) >= 0;
      const fallbackTurfSf = hasFallbackTurf
        ? Math.min(Number(fallback.turfSf), maxEstimatedTurfSf)
        : maxEstimatedTurfSf;
      return {
        turfSf: fallbackTurfSf,
        turfEstimated: true,
        turfConfidence: 'LOW',
        turfBasis: hasFallbackTurf ? 'legacyHardscapeEstimate' : 'plausibleMaxTurfCap',
        turfOpenArea: maxEstimatedTurfSf,
        turfFlags: ['FIELD_VERIFY_TURF_SQFT', 'TURF_ESTIMATE_EXCEEDS_PLAUSIBLE_MAX', ...parcelCapFlags],
      };
    }
    if (isCountyPrior) {
      return {
        turfSf: estimated,
        turfEstimated: true,
        turfConfidence: 'LOW',
        turfBasis: 'countyPrior',
        turfFlags: ['FIELD_VERIFY_TURF_SQFT', ...parcelCapFlags],
      };
    }
    return {
      turfSf: estimated,
      turfEstimated: true,
      turfConfidence: 'MEDIUM',
      turfBasis: 'estimatedTurfSf',
      turfFlags: parcelCapFlags,
    };
  }

  const lotSqFt = toPositiveNumber(input.lotSqFt);
  if (lotSqFt <= 0) {
    return {
      turfSf: 0,
      turfEstimated: true,
      turfConfidence: 'LOW',
      turfBasis: 'lotFallback',
      turfFlags: ['FIELD_VERIFY_TURF_SQFT'],
    };
  }

  const hasLotBasedTurfFields =
    hasNonNegativeNumber(input.imperviousSurfacePercent) ||
    hasNonNegativeNumber(input.imperviosSurfacePercent) ||
    hasNonNegativeNumber(input.estimatedBedAreaSf) ||
    hasNonNegativeNumber(input.estimatedBedAreaPercent);
  const hasExplicitBedArea = hasNonNegativeNumber(input.bedArea);

  const hasFallbackTurf =
    fallback.turfSf !== undefined &&
    fallback.turfSf !== null &&
    fallback.turfSf !== '' &&
    Number.isFinite(Number(fallback.turfSf)) &&
    Number(fallback.turfSf) >= 0;

  if (!hasLotBasedTurfFields && hasFallbackTurf) {
    const hasKnownMaxEstimatedTurfSf = input.maxEstimatedTurfSfKnown === true &&
      hasNonNegativeNumber(input.maxEstimatedTurfSf);
    const maxEstimatedTurfSf = hasKnownMaxEstimatedTurfSf ? Number(input.maxEstimatedTurfSf) : 0;
    const shouldCapFallback = !hasExplicitBedArea && hasKnownMaxEstimatedTurfSf;
    const fallbackTurfSf = shouldCapFallback
      ? Math.min(Number(fallback.turfSf), maxEstimatedTurfSf)
      : Number(fallback.turfSf);
    const turfFlags = ['FIELD_VERIFY_TURF_SQFT'];
    if (shouldCapFallback && Number(fallback.turfSf) > maxEstimatedTurfSf) {
      turfFlags.push('TURF_ESTIMATE_EXCEEDS_PLAUSIBLE_MAX');
    }
    return {
      turfSf: fallbackTurfSf,
      turfEstimated: true,
      turfConfidence: 'LOW',
      turfBasis: 'legacyHardscapeEstimate',
      turfOpenArea: shouldCapFallback ? maxEstimatedTurfSf : undefined,
      turfFlags,
    };
  }

  const rawImperviousPct = hasNonNegativeNumber(input.imperviousSurfacePercent)
    ? input.imperviousSurfacePercent
    : (hasNonNegativeNumber(input.imperviosSurfacePercent) ? input.imperviosSurfacePercent : 20);
  const imperviousPct = toNonNegativeNumber(rawImperviousPct, 20);
  const imperviousFraction = Math.min(1, Math.max(0, imperviousPct / 100));
  const turfOpenArea = Math.max(0, Math.round(lotSqFt * (1 - imperviousFraction)));
  const hasEstimatedBedPercent = hasNonNegativeNumber(input.estimatedBedAreaPercent);
  const hasBedArea = hasNonNegativeNumber(input.bedArea);
  const hasEstimatedBedArea = hasNonNegativeNumber(input.estimatedBedAreaSf);
  const explicitBedArea = hasBedArea
    ? Number(input.bedArea)
    : (hasEstimatedBedArea ? Number(input.estimatedBedAreaSf) : null);
  const bedArea = hasEstimatedBedPercent
    ? Math.max(0, Math.round(turfOpenArea * (Number(input.estimatedBedAreaPercent) / 100)))
    : (explicitBedArea !== null ? explicitBedArea : Math.round(turfOpenArea * 0.15));
  const lotFallbackTurfSf = Math.max(0, Math.round(turfOpenArea - bedArea));
  const hasKnownMaxEstimatedTurfSf = input.maxEstimatedTurfSfKnown === true &&
    hasNonNegativeNumber(input.maxEstimatedTurfSf);
  const maxEstimatedTurfSf = hasKnownMaxEstimatedTurfSf ? Number(input.maxEstimatedTurfSf) : 0;
  const hasRealFootprint = toPositiveNumber(input.footprintSqFt ?? input.footprint) > 0 ||
    toPositiveNumber(input.homeSqFt) > 0;
  const bedAreaSource = String(input.bedAreaSource || '').trim().toLowerCase();
  const estimatedBedAreaValue = hasEstimatedBedArea
    ? Number(input.estimatedBedAreaSf)
    : (hasBedArea && bedAreaSource === 'estimated' ? Number(input.bedArea) : null);
  const hasEstimatedBedAreaValue = estimatedBedAreaValue !== null && Number.isFinite(estimatedBedAreaValue);
  const hasZeroEstimatedBedArea = hasEstimatedBedAreaValue && estimatedBedAreaValue === 0;
  const hasManualBedArea = hasBedArea && bedAreaSource !== 'estimated';
  if (!hasManualBedArea && (!hasEstimatedBedAreaValue || (hasZeroEstimatedBedArea && hasRealFootprint)) && hasKnownMaxEstimatedTurfSf && lotFallbackTurfSf > maxEstimatedTurfSf) {
    const overage = lotFallbackTurfSf - maxEstimatedTurfSf;
    const tolerance = Math.max(
      PLAUSIBLE_TURF_OVERAGE_TOLERANCE_SF,
      maxEstimatedTurfSf * PLAUSIBLE_TURF_OVERAGE_TOLERANCE_RATIO
    );
    const cappedTurfSf = overage <= tolerance
      ? maxEstimatedTurfSf
      : (hasFallbackTurf ? Math.min(Number(fallback.turfSf), maxEstimatedTurfSf) : maxEstimatedTurfSf);
    return {
      turfSf: cappedTurfSf,
      turfEstimated: true,
      turfConfidence: overage <= tolerance ? 'MEDIUM' : 'LOW',
      turfBasis: overage <= tolerance || !hasFallbackTurf ? 'plausibleMaxTurfCap' : 'legacyHardscapeEstimate',
      turfOpenArea: maxEstimatedTurfSf,
      turfFlags: ['FIELD_VERIFY_TURF_SQFT', 'TURF_ESTIMATE_EXCEEDS_PLAUSIBLE_MAX'],
    };
  }

  return {
    turfSf: lotFallbackTurfSf,
    turfEstimated: true,
    turfConfidence: 'LOW',
    turfBasis: 'lotFallback',
    turfOpenArea,
    turfFlags: ['FIELD_VERIFY_TURF_SQFT'],
  };
}

// Tree & Shrub lot-based bed BASIS (owner audit 2026-10-21): landscape beds
// sit in the OPEN part of the parcel, but the density percentage used to be
// taken on the GROSS lot, so beds were billed under the house, the driveway
// and the pool cage — a 10,000 sq ft lot with a 2,500 sq ft home, drive and
// cage priced 1,800 sq ft of moderate beds where roughly 1,100 exist. The
// basis is lot − building footprint − hardscape (estimateHardscape already
// carries the pool / cage additions): the same subtraction the turf and
// mosquito areas make. A non-positive result (footprint + hardscape swallow
// the lot: bad or unit-scoped data) falls back to the gross lot so a real
// property never prices zero beds. Shared by calculatePropertyProfile and
// service-pricing.js#estimateTreeShrubBedAreaFromLot so the two paths agree.
function treeShrubBedBasisSqFt(lotSqFt, footprint, hardscape) {
  const lot = Number(lotSqFt) || 0;
  if (lot <= 0) return 0;
  const fp = Number(footprint);
  const hs = Number(hardscape);
  const open = lot
    - (Number.isFinite(fp) && fp > 0 ? fp : 0)
    - (Number.isFinite(hs) && hs > 0 ? hs : 0);
  return open > 0 ? Math.round(open) : lot;
}

// basisSqFt is the OPEN-area basis from treeShrubBedBasisSqFt (callers pass
// it in; a raw lot still works for callers with no footprint/hardscape).
function estimateBedArea(basisSqFt, shrubDensity = 'moderate', complexity = 'standard', options = {}) {
  const density = BED_DENSITY[shrubDensity] || BED_DENSITY.moderate;
  let pct = density.basePct;
  if (complexity === 'complex' || complexity === 'moderate') pct += density.complexAdd;
  const raw = Math.round(basisSqFt * pct);
  // Owner ruling 2026-08-10: never clamped — large estimates price IN FULL
  // and the pricer routes them to review (bed_area_at_or_above_8000).
  return raw;
}

function calculatePerimeter(footprint, complexity = 'standard') {
  const mult = (complexity === 'complex' || complexity === 'moderate') ? 1.35 : 1.25;
  return Math.round(4 * Math.sqrt(footprint) * mult);
}

function getLotCategory(lotSqFt) {
  // Non-finite (missing/NaN) lot must not fall through every `<` comparison
  // into 'ACRE'. Numeric behavior is unchanged — 0 still maps to 'SMALL'
  // (the commercial-mosquito gate documents callers relying on that).
  if (!Number.isFinite(Number(lotSqFt))) return null;
  if (lotSqFt < 10890) return 'SMALL';
  if (lotSqFt < 14520) return 'QUARTER';
  if (lotSqFt < 21780) return 'THIRD';
  if (lotSqFt < 43560) return 'HALF';
  return 'ACRE';
}

function getMosquitoTreatableCategory(mosquitoTreatableSqFt, grossLotCategory) {
  const categories = MOSQUITO.lotCategories;
  const rawIndex = categories.findIndex(c => mosquitoTreatableSqFt <= c.maxSqFt);
  const treatableIndex = rawIndex >= 0 ? rawIndex : categories.length - 1;
  const grossIndex = Math.max(0, categories.findIndex(c => c.key === grossLotCategory));
  const guardedIndex = Math.max(
    treatableIndex,
    grossIndex - (MOSQUITO.grossLotGuardrailMaxDrop || 1)
  );
  return categories[Math.min(guardedIndex, categories.length - 1)].key;
}

const MOSQUITO_CATEGORY_PROXY_SQFT = {
  SMALL: 6000,
  QUARTER: 10000,
  THIRD: 15000,
  HALF: 25000,
  ACRE: 43560,
};

function mosquitoCategoryKeys() {
  return (MOSQUITO.lotCategories || []).map(c => c.key);
}

function isValidMosquitoLotCategory(value) {
  return mosquitoCategoryKeys().includes(value);
}

function deriveMosquitoLotCategoryFromArea(mosquitoTreatableSqFt) {
  const sqft = Math.max(0, Math.round(Number(mosquitoTreatableSqFt) || 0));
  const category = (MOSQUITO.lotCategories || []).find(c => sqft <= c.maxSqFt);
  return category?.key || (MOSQUITO.lotCategories || [])[MOSQUITO.lotCategories.length - 1]?.key || null;
}

function uniqueList(values = []) {
  return [...new Set((values || []).filter(Boolean))];
}

function resolveMosquitoTreatableArea(property = {}) {
  const manualReviewReasons = [];
  const warnings = [];
  const explicit = Number(property.mosquitoTreatableSqFt);
  const explicitIsPositive = Number.isFinite(explicit) && explicit > 0;
  const lotSqFt = Number(property.lotSqFt);
  const footprint = Number(property.footprintSqFt ?? property.footprint);
  const hardscape = Number(property.hardscape);
  const hasPositiveLot = Number.isFinite(lotSqFt) && lotSqFt > 0;
  const hasMosquitoTreatableValue = property.mosquitoTreatableSqFt !== undefined &&
    property.mosquitoTreatableSqFt !== null &&
    property.mosquitoTreatableSqFt !== '';
  const derivedZeroWithoutLotData = hasMosquitoTreatableValue && !explicitIsPositive && !hasPositiveLot;
  const computedFootprint = Number.isFinite(footprint) && footprint >= 0 ? footprint : 0;
  const computedHardscape = Number.isFinite(hardscape) && hardscape >= 0 ? hardscape : 0;
  const fallbackTreatableSqFt = hasPositiveLot
    ? Math.max(0, Math.round(lotSqFt - computedFootprint - computedHardscape))
    : 0;
  const mosquitoLotCategory = !derivedZeroWithoutLotData && isValidMosquitoLotCategory(property.mosquitoLotCategory)
    ? property.mosquitoLotCategory
    : null;
  const grossLotCategory = isValidMosquitoLotCategory(property.lotCategory)
    ? property.lotCategory
    : null;

  let mosquitoTreatableSqFt;
  let source;
  let confidence;

  if (explicitIsPositive) {
    mosquitoTreatableSqFt = Math.round(explicit);
    source = 'explicit_mosquito_treatable_sqft';
    confidence = 'high';
  } else if (fallbackTreatableSqFt > 0) {
    mosquitoTreatableSqFt = fallbackTreatableSqFt;
    source = 'computed_lot_minus_footprint_hardscape';
    confidence = 'medium';
  } else if (mosquitoLotCategory) {
    mosquitoTreatableSqFt = MOSQUITO_CATEGORY_PROXY_SQFT[mosquitoLotCategory];
    source = 'lot_category_proxy';
    confidence = 'low';
    manualReviewReasons.push('missing_mosquito_treatable_area');
  } else if (grossLotCategory) {
    mosquitoTreatableSqFt = MOSQUITO_CATEGORY_PROXY_SQFT[grossLotCategory];
    source = 'gross_lot_proxy';
    confidence = 'low';
    manualReviewReasons.push('missing_mosquito_treatable_area');
  } else {
    mosquitoTreatableSqFt = 0;
    source = 'missing_or_zero_fallback';
    confidence = 'low';
    manualReviewReasons.push('missing_mosquito_treatable_area');
  }

  const missingAreaData = source !== 'explicit_mosquito_treatable_sqft' &&
    source !== 'computed_lot_minus_footprint_hardscape';

  return {
    mosquitoTreatableSqFt,
    source,
    confidence,
    requiresManualReview: manualReviewReasons.length > 0,
    manualReviewReasons: uniqueList(manualReviewReasons),
    warnings,
    lotCategoryFromArea: deriveMosquitoLotCategoryFromArea(mosquitoTreatableSqFt),
    fallbackTreatableSqFt,
    missingAreaData,
  };
}

function resolveMosquitoLotCategory(property = {}, areaResolution = resolveMosquitoTreatableArea(property)) {
  const manualReviewReasons = [];
  const warnings = [];
  const requestedMosquitoCategory = property.mosquitoLotCategory;
  const explicitMosquitoCategory = isValidMosquitoLotCategory(requestedMosquitoCategory)
    ? requestedMosquitoCategory
    : null;
  const grossLotCategory = isValidMosquitoLotCategory(property.lotCategory)
    ? property.lotCategory
    : null;

  if (requestedMosquitoCategory && !explicitMosquitoCategory) {
    manualReviewReasons.push('invalid_mosquito_lot_category');
    warnings.push('invalid_mosquito_lot_category');
  }

  if (explicitMosquitoCategory) {
    return {
      lotCategory: explicitMosquitoCategory,
      grossLotCategory,
      lotCategorySource: 'explicit_mosquito_lot_category',
      lotCategoryGuardrailApplied: false,
      manualReviewReasons,
      warnings,
    };
  }

  let lotCategory = null;
  let lotCategorySource = 'unknown';
  if (areaResolution.mosquitoTreatableSqFt > 0) {
    lotCategory = areaResolution.lotCategoryFromArea ||
      deriveMosquitoLotCategoryFromArea(areaResolution.mosquitoTreatableSqFt);
    lotCategorySource = areaResolution.source === 'gross_lot_proxy'
      ? 'gross_lot_category_fallback'
      : 'derived_from_treatable_area';
  } else if (grossLotCategory) {
    lotCategory = grossLotCategory;
    lotCategorySource = 'gross_lot_category_fallback';
  }

  let lotCategoryGuardrailApplied = false;
  let originalLotCategory = lotCategory;
  let adjustedLotCategory = lotCategory;
  if (
    lotCategory &&
    grossLotCategory &&
    areaResolution.source !== 'explicit_mosquito_treatable_sqft'
  ) {
    const categories = MOSQUITO.lotCategories || [];
    const lotIndex = categories.findIndex(c => c.key === lotCategory);
    const grossIndex = categories.findIndex(c => c.key === grossLotCategory);
    const maxDrop = Number.isFinite(Number(MOSQUITO.grossLotGuardrailMaxDrop))
      ? Number(MOSQUITO.grossLotGuardrailMaxDrop)
      : 1;
    const minimumIndex = Math.max(0, grossIndex - maxDrop);
    if (lotIndex >= 0 && grossIndex >= 0 && lotIndex < minimumIndex) {
      adjustedLotCategory = categories[minimumIndex].key;
      lotCategory = adjustedLotCategory;
      lotCategoryGuardrailApplied = true;
      manualReviewReasons.push('mosquito_lot_category_guardrail_applied');
    }
  }

  return {
    lotCategory,
    grossLotCategory,
    lotCategorySource,
    lotCategoryGuardrailApplied,
    originalLotCategory,
    adjustedLotCategory,
    manualReviewReasons: uniqueList(manualReviewReasons),
    warnings: uniqueList(warnings),
  };
}

// Owner ruling 2026-12-01 ("mosquito flat 10"): Mosquito barrier pricing applies
// a flat +10% water factor only when water actually touches or borders the yard
// (ON_PROPERTY / ADJACENT, a county-recorded dock, or an explicit Admin Yes/No
// override). Distant neighborhood ponds (WITHIN_200FT / WITHIN_500FT /
// RETENTION_NEARBY) do not add the water surcharge on Mosquito.
const MOSQUITO_TOUCHING_WATER_DISTANCES = new Set(['ON_PROPERTY', 'ADJACENT']);
const MOSQUITO_NON_TOUCHING_WATER_DISTANCES = new Set(['WITHIN_200FT', 'WITHIN_500FT']);
const MOSQUITO_TOUCHING_WATER_TYPES = new Set([
  'POND_ON_PROPERTY', 'CANAL_ADJACENT', 'LAKE_ADJACENT', 'WETLAND_ADJACENT', 'ADJACENT',
]);

function mosquitoYardTouchingWater(property = {}) {
  const f = property.features || {};
  if (property.nearWaterManualOverride === true) {
    return Boolean(f.nearWater);
  }
  if (property.hasDock === true) return true;

  const dist = String(property.waterDistance || '').trim().toUpperCase();
  const prox = String(property.waterProximity || property.nearWater || '').trim().toUpperCase();

  if (MOSQUITO_TOUCHING_WATER_DISTANCES.has(dist)) {
    return prox !== 'NONE' && prox !== 'NO';
  }
  if (MOSQUITO_NON_TOUCHING_WATER_DISTANCES.has(dist)) {
    return false;
  }
  if (MOSQUITO_TOUCHING_WATER_TYPES.has(prox)) return true;
  if (prox === 'RETENTION_NEARBY' || prox === 'NONE' || prox === 'NO') return false;

  return Boolean(f.nearWater);
}

function computeHeuristicMaxTurfSf(input, footprint, hardscape) {
  const inLot = Math.max(0, Math.round((Number(input.lotSqFt) || 0) - footprint - hardscape));
  const curbStrip = toPositiveNumber(input.pixelTurfStripSf) || 0;
  return inLot + curbStrip;
}

function calculatePropertyProfile(input) {
  // footprintUnknown = an association aggregate with unknown stories — the
  // summed living area divided by a defaulted 1 story is NOT a ground-floor
  // footprint, and deriving one here would re-arm the termite/perimeter
  // auto-pricing the lookup explicitly suppressed (codex P1 r4 #2721).
  const footprint = resolveGroundFootprint(input);
  // The footprint the Tree & Shrub open-parcel basis prices on. A caller
  // that cannot trust its own homeSqFt (the public quote) passes the
  // server-measured one here; every other caller's footprint is its own.
  const treeShrubFootprintSqFt = toPositiveNumber(input.treeShrubFootprintSqFt) || footprint;
  const treeShrubFootprintTrusted = typeof input.treeShrubFootprintTrusted === 'boolean' ? input.treeShrubFootprintTrusted : null;
  const explicitPerimeter = toPositiveNumber(input.perimeterLF ?? input.perimeterLf ?? input.perimeter);
  const normalizedFeatures = normalizeFeatureInputs(input);
  const hardscape = estimateHardscape(input.lotSqFt, input.propertyType, normalizedFeatures);
  const hasInputBedArea = hasNonNegativeNumber(input.bedArea);
  const estimatedBedAreaInput = hasNonNegativeNumber(input.estimatedBedAreaSf)
    ? input.estimatedBedAreaSf
    : input.estimatedBedArea;
  const hasEstimatedBedArea = hasNonNegativeNumber(estimatedBedAreaInput);
  const inputBedArea = hasInputBedArea ? Number(input.bedArea) : null;
  const providedEstimatedBedArea = hasEstimatedBedArea ? Number(estimatedBedAreaInput) : null;
  const explicitBedArea = inputBedArea !== null
    ? inputBedArea
    : providedEstimatedBedArea;
  const turfInput = hasEstimatedBedArea && !hasNonNegativeNumber(input.estimatedBedAreaSf)
    ? { ...input, estimatedBedAreaSf: estimatedBedAreaInput }
    : input;
  const bedRatio = explicitBedArea !== null && input.lotSqFt > 0 ? explicitBedArea / input.lotSqFt : 0;
  const features = { ...normalizedFeatures, bedRatio };
  const legacyLawnEstimate = estimateLawnSqFt(input.lotSqFt, footprint, hardscape, features);
  const heuristicMaxTurfSf = computeHeuristicMaxTurfSf(input, footprint, hardscape);
  const hasHeuristicMaxTurfSf = toPositiveNumber(input.lotSqFt) > 0;
  // TRUSTED county-facts turf ceiling (lot − building − assessed hardscape,
  // county-sourced dims only — the lookup nulls it when the facts are too
  // weak or the type's lawn spans beyond its own parcel). The in-lot
  // heuristic above derives footprint from living area (garage/lanai
  // missing) and guesses hardscape, so when both bounds exist the county
  // ceiling is the tighter, better-sourced plausible max for the vision
  // clamp in computeTurfArea.
  // The ceiling only TIGHTENS a lot-based max, never arms one on its own: a
  // trusted ceiling implies county lot data (so lotSqFt is present in any
  // real payload), and arming the cap lot-less would hand the over-tolerance
  // clamp a zero legacy fallback.
  //
  // Null-vs-zero matters (codex #3224 P1): a trusted ceiling of 0 is a REAL
  // bound — a fully-impervious parcel where the county says no turf remains
  // — and must clamp a positive vision estimate; only an ABSENT ceiling
  // (null/undefined) leaves the heuristic alone.
  const countyCeilingRaw = Number(input.countyTurfCeilingSf);
  const countyCeilingKnown = input.countyTurfCeilingSf != null
    && Number.isFinite(countyCeilingRaw) && countyCeilingRaw >= 0;
  const hasPlausibleMaxTurfSf = hasHeuristicMaxTurfSf;
  const plausibleMaxTurfSf = countyCeilingKnown && hasHeuristicMaxTurfSf
    ? Math.min(heuristicMaxTurfSf, countyCeilingRaw)
    : heuristicMaxTurfSf;
  const turfArea = computeTurfArea(
    { ...turfInput, maxEstimatedTurfSf: plausibleMaxTurfSf, maxEstimatedTurfSfKnown: hasPlausibleMaxTurfSf },
    { turfSf: legacyLawnEstimate }
  );
  const lawnSqFt = turfArea.turfSf;
  const sourceHint = String(input.bedAreaSource || '').trim().toLowerCase();
  const validSourceHint = ['explicit', 'estimated', 'lot_based', 'fallback'].includes(sourceHint) ? sourceHint : null;
  let bedArea;
  let bedAreaSource;
  let bedAreaPricingConfidence;
  // Owner ruling 2026-08-10: NO bed-area clamping anywhere — a typed 14,000
  // used to price as 8,000 (~43% low). Every source now carries in full;
  // the T&S pricer routes large areas (>= BED_AREA_REVIEW_SQFT) to manual
  // review instead.

  if (validSourceHint === 'fallback') {
    bedArea = 0;
    bedAreaSource = 'fallback';
    bedAreaPricingConfidence = 'low';
  } else if (inputBedArea !== null) {
    bedAreaSource = validSourceHint === 'estimated' ? 'estimated' : 'explicit';
    bedAreaPricingConfidence = bedAreaSource === 'estimated' ? 'medium' : 'high';
    bedArea = inputBedArea;
  } else if (providedEstimatedBedArea !== null) {
    bedArea = providedEstimatedBedArea;
    bedAreaSource = 'estimated';
    bedAreaPricingConfidence = 'medium';
  } else if (toPositiveNumber(input.lotSqFt) > 0) {
    // A replayed pre-2026-10-21 quote keeps the GROSS-lot basis it was sent
    // with (input.lotBedBasis from the stamped T&S knobs; Codex #6398 r2);
    // fresh quotes price the open parcel.
    bedArea = estimateBedArea(
      input.lotBedBasis === 'gross_lot' ? Number(input.lotSqFt) : treeShrubBedBasisSqFt(input.lotSqFt, treeShrubFootprintSqFt, hardscape),
      features.shrubs,
      features.complexity
    );
    // Lot-density inference is now distinguishable from a customer-supplied
    // estimate — `lot_based` is propagated through generateEstimate so the
    // T&S resolver and admin review surfaces can flag it differently.
    bedAreaSource = 'lot_based';
    bedAreaPricingConfidence = 'medium';
  } else {
    bedArea = 0;
    bedAreaSource = 'fallback';
    bedAreaPricingConfidence = 'low';
  }
  const perimeter = explicitPerimeter || calculatePerimeter(footprint, features.complexity);
  const perimeterSource = explicitPerimeter ? 'property_perimeter' : 'computed_from_footprint';
  const hasFiniteLot = Number.isFinite(Number(input.lotSqFt));
  const lotCategory = getLotCategory(input.lotSqFt);
  // Missing lot keeps the longstanding fail-expensive mosquito direction
  // (ACRE proxy) — previously reached accidentally via the NaN→'ACRE'
  // comparison fall-through, now explicit. Treatable sqft stays UNSET (not
  // 0): an explicit zero would suppress the mosquitoLotCategory proxy in
  // resolveMosquitoTreatableArea and drop cost math / one-time mosquito to
  // the smallest bucket (codex P2) — undefined lets the ACRE proxy carry
  // the same 43,560 sq ft it always has. Whether missing-lot mosquito
  // should instead fail cheap or hard quote-require is an owner policy call.
  // An explicit positive treatable area (the confirmed outdoor entry on an
  // unobservable-imagery profile) outranks the lot-geometry derivation —
  // that derivation is exactly the unverified default the confirmation gate
  // blocks, so honoring it here is what makes the gate mean something.
  const explicitMosquitoTreatableSqFt = toPositiveNumber(input.mosquitoTreatableSqFt);
  const mosquitoTreatableSqFt = explicitMosquitoTreatableSqFt > 0
    ? explicitMosquitoTreatableSqFt
    : (hasFiniteLot ? Math.max(0, input.lotSqFt - footprint - hardscape) : undefined);
  const mosquitoLotCategory = mosquitoTreatableSqFt !== undefined
    ? getMosquitoTreatableCategory(mosquitoTreatableSqFt, lotCategory)
    : 'ACRE';

  return {
    footprint, hardscape, lawnSqFt, turfSf: lawnSqFt,
    ...pestGround(input, footprint),
    // Persisted twin of the input flag (false once a real footprint exists):
    // consumers of the returned property — the admin price-breakdown fallback
    // included — must not re-derive homeSqFt/stories from a footprint of 0
    // (codex P1 #2721).
    footprintUnknown: input.footprintUnknown === true && !(footprint > 0),
    // One unit inside a building: `footprint` above is the unit's living
    // area — right for recurring pest, never a slab/attic/perimeter. The
    // termite pricers read this and require a measurement instead
    // (resolveTermiteFootprint / resolvePropertyPerimeter, codex r3 P1 #4862).
    unitScoped: input.unitScoped === true,
    turfEstimated: turfArea.turfEstimated,
    turfConfidence: turfArea.turfConfidence,
    turfBasis: turfArea.turfBasis,
    turfOpenArea: turfArea.turfOpenArea,
    turfFlags: turfArea.turfFlags,
    // Turf provenance passthrough — persists on the saved property profile so
    // a re-price weeks later still knows the number was a county-ratio seed
    // or a parcel-clamped vision estimate.
    turfSource: input.turfSource || null,
    countyTurfPriorSf: input.countyTurfPriorSf ?? null,
    countyTurfCeilingSf: input.countyTurfCeilingSf ?? null,
    turfCappedToParcel: input.turfCappedToParcel === true,
    bedArea,
    estimatedBedArea: bedAreaSource === 'estimated' ? bedArea : undefined,
    bedAreaSource,
    bedAreaPricingConfidence,
    palmCount: input.palmCount,
    palmInventory: input.palmInventory,
    perimeter,
    // termiteBaitWalls: county wall lengths for the termite bait count (pricing-engine/termite-bait-length.js); no other pricer reads them.
    perimeterSource, termiteBaitWalls: input.termiteBaitWalls,
    lotCategory,
    mosquitoTreatableSqFt, mosquitoLotCategory,
    complexityScore: calculateComplexityScore(features),
    homeSqFt: input.homeSqFt,
    lotSqFt: input.lotSqFt,
    // storiesAssumed: no one counted the floors, so `footprint` is the whole living area, too big for the walk around the home.
    stories: input.stories || 1, storiesAssumed: !(Number(input.stories) > 0),
    storiesSource: input.storiesSource || null,
    propertyType: input.propertyType || 'single_family',
    features,
    // Hedge / bed linear feet (owner 2026-10-21): the shrub line a tech
    // sprays, kept on the profile so the stored engineRequest carries it for
    // the spray-volume material model. Finite non-negative or null; nothing
    // downstream prices from it yet.
    hedgeLinearFt: Number.isFinite(Number(input.hedgeLinearFt)) && input.hedgeLinearFt !== null && input.hedgeLinearFt !== '' && Number(input.hedgeLinearFt) >= 0
      ? Number(input.hedgeLinearFt)
      : null,
    hedgeLinearFtSource: input.hedgeLinearFtSource || null,
    // The footprint the T&S lot-based basis used, and whether the caller
    // vouched for it (null = the caller's own footprint, no verdict).
    treeShrubFootprintSqFt,
    treeShrubFootprintTrusted,
    // v2 enriched fields — consumed by modifiers.deriveModifiers()
    yearBuilt: input.yearBuilt || null,
    constructionMaterial: input.constructionMaterial || null,
    foundationType: input.foundationType || null,
    // Lookup trust verdicts (false = weak evidence; for the home size, a wrong-premise lookup's size), read by the WDO price only.
    // Only a boolean is a verdict; anything else is left off (no verdict).
    ...Object.fromEntries(['constructionTrusted', 'foundationTrusted', 'homeSizeTrusted']
      .filter((key) => typeof input[key] === 'boolean').map((key) => [key, input[key]])),
    roofType: input.roofType || null,
    nearWater: input.nearWater || (features.nearWater ? 'CLOSE' : 'NONE'),
    waterProximity: input.waterProximity,
    waterDistance: input.waterDistance || null,
    hasDock: Boolean(input.hasDock),
    nearWaterManualOverride: Boolean(input.nearWaterManualOverride),
    isHOA: !!input.isHOA,
    hoaFee: input.hoaFee || null,
    isRental: !!input.isRental,
    isNewHomeowner: !!input.isNewHomeowner,
    fenceType: input.fenceType || null,
    outbuildingCount: input.outbuildingCount || 0,
    attachedGarage: !!features.attachedGarage,
    footprintSqFt: input.footprintSqFt,
    buildingSqFt: input.buildingSqFt,
    livingAreaSqFt: input.livingAreaSqFt,
    atticSqFt: input.atticSqFt,
    atticAreaSqFt: input.atticAreaSqFt,
    rawWoodSqFt: input.rawWoodSqFt,
    woodTreatmentSqFt: input.woodTreatmentSqFt,
    slabSqFt: input.slabSqFt,
    foundationSqFt: input.foundationSqFt,
    buildingSlabSqFt: input.buildingSlabSqFt,
    newConstructionSlabSqFt: input.newConstructionSlabSqFt,
    maintenanceCondition: input.maintenanceCondition || null,
    overallPestPressure: input.overallPestPressure || null,
  };
}

module.exports = {
  calculateFootprint, countyFirstFloorSqFt, resolveGroundFootprint, estimateHardscape, calculateComplexityScore,
  estimateLawnSqFt, computeTurfArea, toNonNegativeNumber,
  estimateBedArea, treeShrubBedBasisSqFt, calculatePerimeter,
  getLotCategory, getMosquitoTreatableCategory, deriveMosquitoLotCategoryFromArea,
  // The engine's own presence rule (NO/NONE/FALSE/N/0/UNKNOWN are negative,
  // anything else present). Exported so a consumer replaying stored engine
  // INPUTS into features derives them exactly as normalizeFeatureInputs
  // does, instead of hand-rolling a denylist that misses a spelling.
  hasPresenceValue,
  mosquitoYardTouchingWater,
  resolveMosquitoTreatableArea, resolveMosquitoLotCategory, calculatePropertyProfile,
};
