// ============================================================
// db-bridge.js — Syncs admin-editable pricing constants from DB
// Reads pricing_config table (JSONB) and applies to engine constants
// Called on server startup; re-syncs every 60s on next estimate
// ============================================================
const constants = require('./constants');
// Pristine in-code mosquito brackets, captured at module load. `constants` is a
// mutable singleton that every sync writes through, so rejecting a bad DB row has
// to ASSIGN these back — merely skipping the assignment leaves whatever a prior
// sync applied live while the DB and admin UI show the rejected values.
const MOSQUITO_DEFAULT_LOT_CATEGORIES = constants.MOSQUITO.lotCategories.map(c => ({ ...c }));
// Pristine in-code roach display defaults (same reasoning as above): the
// display merge rebases on these every sync, so a name/count the admin
// removes from the DB row reverts to the code default on the NEXT sync
// instead of lingering until a process restart.
const PEST_INITIAL_ROACH_DISPLAY_DEFAULTS = JSON.parse(JSON.stringify(constants.PEST.pestInitialRoach.display));
// Pristine in-code values for standardPestPriceRowsAreComplete (below), read
// before any sync changes the constants: the value of the one optional pest
// field, the property types and the tiers the engine knows, and the service
// count that earns each tier.
const PEST_ATTACHED_GARAGE_DEFAULT = constants.PEST.additionalAdjustments.attachedGarage;
const PEST_PROPERTY_TYPE_KEYS = Object.freeze(Object.keys(constants.PROPERTY_TYPE_ADJ));
const WAVEGUARD_TIER_KEYS = Object.freeze(Object.keys(constants.WAVEGUARD.tiers));
// The engine's tier picker (determineWaveGuardTier, discount-engine.js) counts
// by these fixed thresholds and never reads the minServices a sync loads. The
// pest price rows suite pins the picker to them.
const WAVEGUARD_TIER_ENGINE_MIN_SERVICES = Object.freeze(Object.fromEntries(
  WAVEGUARD_TIER_KEYS.map((tier) => [tier, constants.WAVEGUARD.tiers[tier].minServices]),
));
// Pristine code defaults for the rodent bracket ladder (codex #3591 r54
// P1): a DB row that disappears or invalidates after a prior sync must
// fall back to these, not keep the stale process-global values.
const RODENT_ADDITIONAL_CHECK_DEFAULT = constants.RODENT.trapping.additionalCheckPrice;
const RODENT_BRACKET_DEFAULTS = JSON.parse(JSON.stringify({
  baitBrackets: constants.RODENT.baitBrackets,
  baitBracketExtension: constants.RODENT.baitBracketExtension,
  baitVisitsPerYear: constants.RODENT.baitVisitsPerYear,
  baitSetupFee: constants.RODENT.baitSetupFee,
  tierQualifier: constants.RODENT.tierQualifier,
  excludeFromPctDiscount: constants.RODENT.excludeFromPctDiscount,
}));
// Dead Rodent Removal & Odor Treatment: the pristine prices and minutes, so a deleted or
// malformed pricing_config row restores them on the next sync instead of pinning an old edit.
const DEAD_ANIMAL_REMOVAL_DEFAULTS = JSON.parse(JSON.stringify(constants.RODENT.deadAnimalRemoval));
const DEFAULT_BORACARE_ATTIC_V2 = Object.freeze({ ...constants.SPECIALTY.boraCare.atticV2 });
const DEFAULT_BORACARE_CONSTANTS = Object.freeze({ ...constants.SPECIALTY.boraCare, atticV2: DEFAULT_BORACARE_ATTIC_V2 });
const DEFAULT_FOAM_DRILL = Object.freeze({
  canCost: constants.SPECIALTY.foamDrill.canCost,
  bitsCost: constants.SPECIALTY.foamDrill.bitsCost,
  floor: constants.SPECIALTY.foamDrill.floor,
  marginDivisor: constants.SPECIALTY.foamDrill.marginDivisor,
  linkContainerCostsToCatalog: true,
});
const DEFAULT_FOAM_RECURRING_MULTS = Object.freeze({ ...constants.SPECIALTY.foamDrillRecurring.cadenceMultipliers });
const DEFAULT_PLUGGING = Object.freeze({
  costPerPlug: constants.SPECIALTY.plugging.costPerPlug,
  plugsPerTray: constants.SPECIALTY.plugging.plugsPerTray,
  laborPerPlugs: constants.SPECIALTY.plugging.laborPerPlugs,
  marginDivisor: constants.SPECIALTY.plugging.marginDivisor,
  floor: constants.SPECIALTY.plugging.floor,
});
const DEFAULT_TOP_DRESSING = Object.freeze({
  eighth: Object.freeze({ ...constants.SPECIALTY.topDressing.eighth }),
  quarter: Object.freeze({ ...constants.SPECIALTY.topDressing.quarter }),
});
const DEFAULT_DETHATCHING = Object.freeze({
  floor: constants.SPECIALTY.dethatching.floor,
  marginDivisor: constants.SPECIALTY.dethatching.marginDivisor,
  materialPer1K: constants.SPECIALTY.dethatching.materialPer1K,
  equipCost: constants.SPECIALTY.dethatching.equipCost,
});
const r = (val) => Math.round(val * constants.PROCESSING_ADJUSTMENT);
const money = (val) => Math.round(Number(val) * constants.PROCESSING_ADJUSTMENT * 100) / 100;

async function readRodentAdditionalCheckPriceFromCatalog(dbInstance) {
  const db = dbInstance || require('../../models/db');
  try {
    if (!(await db.schema.hasTable('services'))) return RODENT_ADDITIONAL_CHECK_DEFAULT;
    const extraCheck = await db('services')
      .where({ service_key: 'rodent_trap_check_additional', is_active: true })
      .first('base_price');
    const price = Number(extraCheck?.base_price);
    return Number.isFinite(price) && price > 0
      ? money(price)
      : RODENT_ADDITIONAL_CHECK_DEFAULT;
  } catch (err) {
    console.warn('[pricing-engine] rodent extra-check catalog price read skipped:', err.message);
    return RODENT_ADDITIONAL_CHECK_DEFAULT;
  }
}

function readFiniteNumber(value) {
  if (value === null || value === undefined || value === '') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function setNumber(target, key, value, transform = Number) {
  const parsed = readFiniteNumber(value);
  if (parsed !== undefined) target[key] = transform(parsed);
}

function setBoolean(target, key, value) {
  if (typeof value === 'boolean') target[key] = value;
}

function setString(target, key, value) {
  if (typeof value === 'string' && value.trim()) target[key] = value.trim();
}

function setStringArray(target, key, value) {
  if (!Array.isArray(value)) return;
  const strings = value.map(v => String(v).trim()).filter(Boolean);
  if (strings.length) target[key] = strings;
}

function mergePlainObject(target, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  Object.assign(target, value);
}

// Termite trenching copy is retreatment only (owner ruling 2026-11-25; see SPECIALTY.trenching.warrantyTiers). A
// stored pricing_config row written before that ruling can carry a tier label or a product warning that still
// says repair. Tier labels are the code's own, by tier key (a stored label never wins); warnings are rewritten.
const TRENCHING_TIER_LABELS = Object.fromEntries(
  Object.entries(constants.SPECIALTY.trenching.warrantyTiers).map(([key, tier]) => [key, tier.label]),
);

function applyRetreatOnlyTrenchingCopy(trenching) {
  for (const [key, tier] of Object.entries(trenching.warrantyTiers || {})) {
    if (tier && TRENCHING_TIER_LABELS[key]) tier.label = TRENCHING_TIER_LABELS[key];
  }
  for (const product of Object.values(trenching.products || {})) {
    if (Array.isArray(product?.warnings)) {
      product.warnings = product.warnings.map((w) => String(w).replace(/repair(\s*\+\s*|[\s-]+and[\s-]+|\s*&\s*)retreat\w*/gi, 'retreatment'));
    }
  }
}

function deepMergePlainObject(target, value) {
  if (!target || typeof target !== 'object' || Array.isArray(target)) return;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (
      target[key] &&
      child &&
      typeof target[key] === 'object' &&
      typeof child === 'object' &&
      !Array.isArray(target[key]) &&
      !Array.isArray(child)
    ) {
      deepMergePlainObject(target[key], child);
    } else {
      target[key] = child;
    }
  }
}

function isFiniteNumber(value) {
  return Number.isFinite(Number(value));
}

function isPositiveNumber(value) {
  return isFiniteNumber(value) && Number(value) > 0;
}

function isNonNegativeNumber(value) {
  return isFiniteNumber(value) && Number(value) >= 0;
}

function isTerminalInfinity(value) {
  return value === Infinity || value === 'Infinity';
}

function validateSortedBrackets(errors, name, rows, key, valueKey, options = {}) {
  if (!Array.isArray(rows) || rows.length === 0) {
    errors.push(`${name} must contain at least one bracket`);
    return;
  }
  let previous = -Infinity;
  rows.forEach((row, index) => {
    const rawBound = row?.[key];
    const bound = rawBound === Infinity || rawBound === 'Infinity' || rawBound === null
      ? Infinity
      : Number(rawBound);
    if (!(Number.isFinite(bound) || (options.allowTerminalInfinity && bound === Infinity))) {
      errors.push(`${name}[${index}].${key} must be finite${options.allowTerminalInfinity ? ' or terminal Infinity' : ''}`);
    }
    if (bound < previous) errors.push(`${name} must be sorted ascending`);
    previous = bound;
    if (!isFiniteNumber(row?.[valueKey])) errors.push(`${name}[${index}].${valueKey} must be finite`);
  });
  if (options.requireTerminalInfinity) {
    const last = rows[rows.length - 1]?.[key];
    if (!(last === Infinity || last === 'Infinity' || last === null)) {
      errors.push(`${name} must end with Infinity`);
    }
  }
}

function requirePalmTierSizes(errors, treatment, name) {
  const sizes = new Set((treatment?.tiers || []).map(t => t.size));
  for (const size of ['small', 'medium', 'large']) {
    if (!sizes.has(size)) errors.push(`PALM.treatments.${name}.tiers must include ${size}`);
  }
}

function validatePalmV2Fields(errors, palm) {
  if (!isPositiveNumber(palm.v2MinPerVisitStandalone)) errors.push('PALM.v2MinPerVisitStandalone must be positive');
  if (!isPositiveNumber(palm.v2MinPerVisitStacked)) errors.push('PALM.v2MinPerVisitStacked must be positive');
  if (!isNonNegativeNumber(palm.labTestPoolFee)) errors.push('PALM.labTestPoolFee must be non-negative');
  if (!isNonNegativeNumber(palm.labTestPerPalmFee)) errors.push('PALM.labTestPerPalmFee must be non-negative');
}

function syncPalmV2Config(palm, p) {
  const rules = [
    ['v2_min_per_visit_standalone', 'v2MinPerVisitStandalone', true],
    ['v2_min_per_visit_stacked', 'v2MinPerVisitStacked', true],
    ['lab_test_pool_fee', 'labTestPoolFee', false],
    ['lab_test_per_palm_fee', 'labTestPerPalmFee', false],
  ];
  for (const [src, dest, mustBePositive] of rules) {
    if (p[src] == null) continue;
    const val = Number(p[src]);
    if (Number.isFinite(val) && (mustBePositive ? val > 0 : val >= 0)) {
      palm[dest] = r(val);
    }
  }
}

function validatePestPricingConfig(snapshot = constants) {
  const errors = [];
  const { PEST, PROPERTY_TYPE_ADJ, ONE_TIME, SPECIALTY, BED_BUG, TERMITE, MOSQUITO, PALM, WAVEGUARD, RODENT } = snapshot;

  if (!isPositiveNumber(PEST.base)) errors.push('PEST.base must be positive');
  if (!isPositiveNumber(PEST.floor)) errors.push('PEST.floor must be positive');
  // NOTE: floor > base is intentionally allowed. The price is
  // `max(floor, base + adjustments)`, so a floor above base just raises the
  // minimum quote for small/low-adjustment properties while larger/adjusted
  // homes still exceed it — a valid "raise the minimum" config, not an error.
  if (!isNonNegativeNumber(PEST.initialFee)) errors.push('PEST.initialFee must be non-negative');
  validateSortedBrackets(errors, 'PEST.footprintBrackets', PEST.footprintBrackets, 'sqft', 'adj');

  for (const [key, value] of Object.entries(PEST.additionalAdjustments || {})) {
    if (!isFiniteNumber(value)) errors.push(`PEST.additionalAdjustments.${key} must be finite`);
  }
  if (!Object.prototype.hasOwnProperty.call(PEST.additionalAdjustments || {}, 'attachedGarage')) {
    errors.push('PEST.additionalAdjustments.attachedGarage is required');
  }
  for (const [key, value] of Object.entries(PROPERTY_TYPE_ADJ || {})) {
    if (!isFiniteNumber(value)) errors.push(`PROPERTY_TYPE_ADJ.${key} must be finite`);
  }
  for (const version of ['v1', 'v2']) {
    for (const frequency of ['quarterly', 'bimonthly', 'monthly']) {
      const mult = PEST.frequencyDiscounts?.[version]?.[frequency];
      if (!isFiniteNumber(mult)) {
        errors.push(`PEST.frequencyDiscounts.${version}.${frequency} is required`);
      } else if (!(Number(mult) > 0 && Number(mult) <= 1)) {
        // Per-visit multipliers must be in (0, 1] — quarterly is the 1.0
        // reference; deeper cadences discount per visit. A value >1, 0, or
        // negative would over/under-price or invert the price.
        errors.push(`PEST.frequencyDiscounts.${version}.${frequency} must be in (0, 1]`);
      }
    }
  }
  for (const frequency of ['quarterly', 'bimonthly', 'monthly']) {
    if (!isPositiveNumber(PEST.frequencies?.[frequency])) errors.push(`PEST.frequencies.${frequency} must be positive`);
  }
  for (const type of ['german', 'regular', 'none']) {
    if (!isFiniteNumber(PEST.roachModifier?.[type])) errors.push(`PEST.roachModifier.${type} must be finite`);
  }
  for (const scale of ['regular', 'german', 'regular_standalone']) {
    validateSortedBrackets(errors, `PEST.pestInitialRoach.${scale}`, PEST.pestInitialRoach?.[scale], 'sqft', 'price', {
      allowTerminalInfinity: true,
      requireTerminalInfinity: true,
    });
    const display = PEST.pestInitialRoach?.display?.[scale];
    if (!display || typeof display.name !== 'string' || !display.name.trim()) {
      errors.push(`PEST.pestInitialRoach.display.${scale}.name must be a non-empty string`);
    }
    if (!isPositiveNumber(display?.treatments)) {
      errors.push(`PEST.pestInitialRoach.display.${scale}.treatments must be positive`);
    }
  }
  const diag = PEST.productionDiagnostics || {};
  for (const key of ['baseStopMinutes', 'manualReviewLotSqFt', 'lowConfidenceLotSqFt', 'manualReviewMinutes', 'lowConfidenceMinutes']) {
    if (!isPositiveNumber(diag[key])) errors.push(`PEST.productionDiagnostics.${key} must be positive`);
  }

  // one-time = max(otFloor, quarterlyPerApp × multiplier).
  if (!isPositiveNumber(ONE_TIME.pest?.multiplier)) errors.push('ONE_TIME.pest.multiplier must be positive');
  if (!isPositiveNumber(ONE_TIME.pest?.floor)) errors.push('ONE_TIME.pest.floor must be positive');
  // Combined incentive invariant: one-time must stay STRICTLY ABOVE a recurring
  // customer's visit-1 cost (PEST.floor quarterly + PEST.initialFee setup) for
  // every property — otherwise a one-off visit is no more expensive than
  // committing, and the incentive collapses. Both `multiplier` and `floor` are
  // admin-editable, so validate them together. Checked over the SAME dollar
  // rounding the pricer uses (`max(otFloor, round(q × multiplier))`), because a
  // near-boundary config can pass the unrounded math yet round down to a tie.
  // The minimum gap sits around the floor↔multiple transition (q* = otFloor /
  // multiplier); the floor regime decreases toward it and the multiple regime
  // increases away from it, so scanning [PEST.floor, ceil(q*)+2] covers the
  // whole reachable range — large quarterly bases only widen the gap.
  const otMult = Number(ONE_TIME.pest?.multiplier);
  const otFloor = Number(ONE_TIME.pest?.floor);
  if (isPositiveNumber(otMult) && isPositiveNumber(otFloor) && isPositiveNumber(PEST.floor) && isNonNegativeNumber(PEST.initialFee)) {
    const qMin = Math.floor(Number(PEST.floor));
    const qMax = Math.ceil(Math.max(Number(PEST.floor), otFloor / otMult)) + 2;
    const setup = Number(PEST.initialFee);
    let incentiveViolated = false;
    for (let q = qMin; q <= qMax; q++) {
      const oneTime = Math.max(otFloor, Math.round(q * otMult));
      if (!(oneTime > q + setup)) { incentiveViolated = true; break; }
    }
    if (incentiveViolated) {
      errors.push('ONE_TIME.pest floor/multiplier too low: one-time (after dollar rounding) must stay strictly above recurring visit-1 (PEST.floor + PEST.initialFee) for every property');
    }
  }

  const mosquitoCategories = Array.isArray(MOSQUITO.lotCategories) ? MOSQUITO.lotCategories : [];
  const mosquitoPrograms = Array.isArray(MOSQUITO.programs) ? MOSQUITO.programs : ['seasonal9', 'monthly12'];
  if (!mosquitoCategories.length) errors.push('MOSQUITO.lotCategories is required');
  let previousMosquitoMax = -Infinity;
  for (const [index, category] of mosquitoCategories.entries()) {
    if (!category?.key) errors.push(`MOSQUITO.lotCategories[${index}].key is required`);
    const maxSqFt = category?.maxSqFt;
    const normalizedMax = maxSqFt === Infinity || maxSqFt === 'Infinity' || maxSqFt === null
      ? Infinity
      : Number(maxSqFt);
    if (!(Number.isFinite(normalizedMax) || normalizedMax === Infinity)) {
      errors.push(`MOSQUITO.lotCategories[${index}].maxSqFt must be finite or Infinity`);
    }
    if (normalizedMax < previousMosquitoMax) errors.push('MOSQUITO.lotCategories must be sorted ascending');
    previousMosquitoMax = normalizedMax;
    const prices = MOSQUITO.basePrices?.[category?.key];
    if (!Array.isArray(prices) || prices.length < mosquitoPrograms.length) {
      errors.push(`MOSQUITO.basePrices.${category?.key} must include all programs`);
    } else {
      mosquitoPrograms.forEach((program, programIndex) => {
        if (!isPositiveNumber(prices[programIndex])) {
          errors.push(`MOSQUITO.basePrices.${category.key}.${program} must be positive`);
        }
      });
    }
  }
  for (const program of ['seasonal9', 'monthly12']) {
    if (!isPositiveNumber(MOSQUITO.tierVisits?.[program])) {
      errors.push(`MOSQUITO.tierVisits.${program} must be positive`);
    }
  }
  for (const [key, addOn] of Object.entries(MOSQUITO.addOns || {})) {
    if (!isNonNegativeNumber(addOn?.price)) errors.push(`MOSQUITO.addOns.${key}.price must be non-negative`);
    if (!isNonNegativeNumber(addOn?.cost)) errors.push(`MOSQUITO.addOns.${key}.cost must be non-negative`);
  }
  for (const [key, value] of Object.entries(MOSQUITO.pressureFactors || {})) {
    if (!isFiniteNumber(value)) errors.push(`MOSQUITO.pressureFactors.${key} must be finite`);
  }
  if (!isPositiveNumber(MOSQUITO.pressureCap)) errors.push('MOSQUITO.pressureCap must be positive');

  const onetimeMosquito = ONE_TIME.mosquito || {};
  for (const bucket of ['SMALL', 'STANDARD', 'LARGE', 'XL', 'ESTATE', 'ACRE_CLASS', 'OVER_ACRE']) {
    if (!isPositiveNumber(onetimeMosquito[bucket])) errors.push(`ONE_TIME.mosquito.${bucket} must be positive`);
  }
  if (!isPositiveNumber(onetimeMosquito.overAcreIncrementSqFt)) {
    errors.push('ONE_TIME.mosquito.overAcreIncrementSqFt must be positive');
  }
  if (!isPositiveNumber(onetimeMosquito.overAcreIncrementPrice)) {
    errors.push('ONE_TIME.mosquito.overAcreIncrementPrice must be positive');
  }
  if (!isNonNegativeNumber(onetimeMosquito.stationAddOn)) errors.push('ONE_TIME.mosquito.stationAddOn must be non-negative');
  if (!isNonNegativeNumber(onetimeMosquito.dunkAddOn)) errors.push('ONE_TIME.mosquito.dunkAddOn must be non-negative');
  if (!isNonNegativeNumber(onetimeMosquito.floor)) errors.push('ONE_TIME.mosquito.floor must be non-negative');

  const germanRoach = SPECIALTY.germanRoach || {};
  const germanRoachTiers = germanRoach.tiers || {};
  if (!germanRoach.defaultSeverity || !germanRoachTiers[germanRoach.defaultSeverity]) {
    errors.push('SPECIALTY.germanRoach.defaultSeverity must reference an existing tier');
  }
  ['light', 'moderate', 'heavy'].forEach((tierKey) => {
    const tier = germanRoachTiers[tierKey];
    if (!tier || !isPositiveNumber(tier.price)) {
      errors.push(`SPECIALTY.germanRoach.tiers.${tierKey}.price must be positive`);
    }
    if (!tier || !isPositiveNumber(tier.visits)) {
      errors.push(`SPECIALTY.germanRoach.tiers.${tierKey}.visits must be positive`);
    }
  });

  if (!Array.isArray(BED_BUG.allowedMethods) || !BED_BUG.allowedMethods.includes('HYBRID')) {
    errors.push('BED_BUG.allowedMethods must include HYBRID');
  }
  if (BED_BUG.recurringDiscountEligible !== false || Number(BED_BUG.maxRecurringDiscountPct) !== 0) {
    errors.push('BED_BUG must remain excluded from recurring discounts');
  }

  const flea = SPECIALTY.flea || {};
  if (!isPositiveNumber(flea.initial?.base) || !isPositiveNumber(flea.initial?.floor)) {
    errors.push('SPECIALTY.flea.initial base/floor must be positive');
  }
  if (!isPositiveNumber(flea.followUp?.base) || !isPositiveNumber(flea.followUp?.floor)) {
    errors.push('SPECIALTY.flea.followUp base/floor must be positive');
  }
  validateSortedBrackets(errors, 'SPECIALTY.flea.exterior.tiers', flea.exterior?.tiers, 'max', 'initial');

  const wasp = SPECIALTY.wasp || {};
  if (!Array.isArray(wasp.tiers) || wasp.tiers.some(v => !isPositiveNumber(v))) {
    errors.push('SPECIALTY.wasp.tiers must be positive');
  }
  for (const [key, value] of Object.entries(wasp.removal || {})) {
    if (!isNonNegativeNumber(value)) errors.push(`SPECIALTY.wasp.removal.${key} must be non-negative`);
  }

  validateSortedBrackets(errors, 'SPECIALTY.wdo.brackets', SPECIALTY.wdo?.brackets, 'maxSqFt', 'price', {
    allowTerminalInfinity: true,
    requireTerminalInfinity: true,
  });

  const exclusion = SPECIALTY.exclusion || {};
  for (const [key, value] of Object.entries(exclusion.perPoint || {})) {
    if (!isPositiveNumber(value)) errors.push(`SPECIALTY.exclusion.perPoint.${key} must be positive`);
  }

  if (!isPositiveNumber(TERMITE.stationSpacing)) errors.push('TERMITE.stationSpacing must be positive');
  if (!isPositiveNumber(TERMITE.minStations)) errors.push('TERMITE.minStations must be positive');
  if (!isPositiveNumber(TERMITE.installMultiplier)) errors.push('TERMITE.installMultiplier must be positive');
  for (const system of ['advance', 'trelona']) {
    for (const key of ['stationCost', 'laborMaterial', 'misc']) {
      if (!isNonNegativeNumber(TERMITE.systems?.[system]?.[key])) {
        errors.push(`TERMITE.systems.${system}.${key} must be non-negative`);
      }
    }
  }
  // Bracketed station-check pricing (owner 2026-07-28): base + step must be
  // positive/non-negative or every termite quote prices NaN.
  if (!isPositiveNumber(TERMITE.monitoring?.baseMonthly)) {
    errors.push('TERMITE.monitoring.baseMonthly must be positive');
  }
  if (!isNonNegativeNumber(TERMITE.monitoring?.stepMonthly)) {
    errors.push('TERMITE.monitoring.stepMonthly must be non-negative');
  }
  if (!isPositiveNumber(TERMITE.monitoring?.bracketStations)) {
    errors.push('TERMITE.monitoring.bracketStations must be positive');
  }

  const trenching = SPECIALTY.trenching || {};
  if (!isPositiveNumber(trenching.dirtPerLF)) errors.push('SPECIALTY.trenching.dirtPerLF must be positive');
  if (!isPositiveNumber(trenching.concretePerLF)) errors.push('SPECIALTY.trenching.concretePerLF must be positive');
  if (!isPositiveNumber(trenching.floor)) errors.push('SPECIALTY.trenching.floor must be positive');
  if (!isNonNegativeNumber(trenching.renewal)) errors.push('SPECIALTY.trenching.renewal must be non-negative');
  for (const key of ['concretePctBase', 'concretePctCage', 'concretePctPool', 'concretePctCap']) {
    if (!isFiniteNumber(trenching[key]) || Number(trenching[key]) < 0 || Number(trenching[key]) > 1) {
      errors.push(`SPECIALTY.trenching.${key} must be between 0 and 1`);
    }
  }
  if (!trenching.products?.[trenching.defaultProductKey]) {
    errors.push('SPECIALTY.trenching.defaultProductKey must reference a configured product');
  }
  if (!trenching.products?.[trenching.defaultIncludedProductKey]) {
    errors.push('SPECIALTY.trenching.defaultIncludedProductKey must reference a configured product');
  }
  if (!isPositiveNumber(trenching.finishedGallonsPer10LFPerFtDepth)) {
    errors.push('SPECIALTY.trenching.finishedGallonsPer10LFPerFtDepth must be positive');
  }
  if (!isFiniteNumber(trenching.defaultConcreteVolumePadPct) ||
    Number(trenching.defaultConcreteVolumePadPct) < 0 ||
    Number(trenching.defaultConcreteVolumePadPct) > 1) {
    errors.push('SPECIALTY.trenching.defaultConcreteVolumePadPct must be between 0 and 1');
  }
  if (!isPositiveNumber(trenching.productPremiumMultiplier) || Number(trenching.productPremiumMultiplier) < 1) {
    errors.push('SPECIALTY.trenching.productPremiumMultiplier must be at least 1');
  }
  if (!isPositiveNumber(trenching.baselineTrenchDepthFt)) {
    errors.push('SPECIALTY.trenching.baselineTrenchDepthFt must be positive');
  }
  if (!isNonNegativeNumber(trenching.trenchDepthPremiumPerHalfFt)) {
    errors.push('SPECIALTY.trenching.trenchDepthPremiumPerHalfFt must be non-negative');
  }
  if (!isPositiveNumber(trenching.highRatePriceMultiplier) || Number(trenching.highRatePriceMultiplier) < 1) {
    errors.push('SPECIALTY.trenching.highRatePriceMultiplier must be at least 1');
  }
  for (const key of ['termidor_sc', 'taurus_sc', 'bifen_it', 'talstar_p']) {
    const product = trenching.products?.[key] || {};
    if (!isPositiveNumber(product.containerCost)) {
      errors.push(`SPECIALTY.trenching.products.${key}.containerCost must be positive`);
    }
    if (!isPositiveNumber(product.containerOz)) {
      errors.push(`SPECIALTY.trenching.products.${key}.containerOz must be positive`);
    }
    if (!isPositiveNumber(product.productOzPerFinishedGallonAtStandardRate)) {
      errors.push(`SPECIALTY.trenching.products.${key}.productOzPerFinishedGallonAtStandardRate must be positive`);
    }
    if (!isPositiveNumber(product.productOzPerFinishedGallonAtHighRate) ||
      Number(product.productOzPerFinishedGallonAtHighRate) < Number(product.productOzPerFinishedGallonAtStandardRate)) {
      errors.push(`SPECIALTY.trenching.products.${key}.productOzPerFinishedGallonAtHighRate must be at least standard rate`);
    }
  }
  for (const [key, tier] of Object.entries(trenching.warrantyTiers || {})) {
    if (!isNonNegativeNumber(tier.priceAdderPct)) {
      errors.push(`SPECIALTY.trenching.warrantyTiers.${key}.priceAdderPct must be non-negative`);
    }
  }

  const boraCare = SPECIALTY.boraCare || {};
  if (!isPositiveNumber(boraCare.coverage)) errors.push('SPECIALTY.boraCare.coverage must be positive');
  if (!isPositiveNumber(boraCare.galCost)) errors.push('SPECIALTY.boraCare.galCost must be positive');
  if (!isPositiveNumber(boraCare.marginDivisor) || Number(boraCare.marginDivisor) >= 1) {
    errors.push('SPECIALTY.boraCare.marginDivisor must be positive and less than 1');
  }
  // surfaceLaborSqFtPerHour is a divisor in priceBoraCare — a 0/negative value
  // would blow up surface-only labor, so it must fail closed.
  if (!isPositiveNumber(boraCare.surfaceLaborSqFtPerHour)) {
    errors.push('SPECIALTY.boraCare.surfaceLaborSqFtPerHour must be positive');
  }
  if (!isPositiveNumber(boraCare.minJobPrice)) errors.push('SPECIALTY.boraCare.minJobPrice must be positive');

  const preSlab = SPECIALTY.preSlabTermidor || {};
  if (!isPositiveNumber(preSlab.coverage)) errors.push('SPECIALTY.preSlabTermidor.coverage must be positive');
  if (!isPositiveNumber(preSlab.bottleCost)) errors.push('SPECIALTY.preSlabTermidor.bottleCost must be positive');
  if (!isPositiveNumber(preSlab.marginDivisor) || Number(preSlab.marginDivisor) >= 1) {
    errors.push('SPECIALTY.preSlabTermidor.marginDivisor must be positive and less than 1');
  }
  for (const key of ['none', '5plus', '10plus']) {
    if (!isPositiveNumber(preSlab.volumeDiscounts?.[key])) {
      errors.push(`SPECIALTY.preSlabTermidor.volumeDiscounts.${key} is required`);
    }
  }
  if (!isNonNegativeNumber(preSlab.warrantyExtended)) {
    errors.push('SPECIALTY.preSlabTermidor.warrantyExtended must be non-negative');
  }

  const preSlabTermiticide = SPECIALTY.preSlabTermiticide || {};
  const products = preSlabTermiticide.products || {};
  if (!products[preSlabTermiticide.defaultProductKey]) {
    errors.push('SPECIALTY.preSlabTermiticide.defaultProductKey must reference a configured product');
  }
  if (!isPositiveNumber(preSlabTermiticide.equipCost)) {
    errors.push('SPECIALTY.preSlabTermiticide.equipCost must be positive');
  }
  if (!isNonNegativeNumber(preSlabTermiticide.warrantyExtended)) {
    errors.push('SPECIALTY.preSlabTermiticide.warrantyExtended must be non-negative');
  }
  for (const key of ['none', '5plus', '10plus']) {
    if (!isPositiveNumber(preSlabTermiticide.volumeDiscounts?.[key])) {
      errors.push(`SPECIALTY.preSlabTermiticide.volumeDiscounts.${key} is required`);
    }
  }
  for (const context of ['standalone', 'builderBatch', 'sameTripAddOn']) {
    const tiers = preSlabTermiticide.minimums?.[context];
    if (!Array.isArray(tiers) || tiers.length === 0) {
      errors.push(`SPECIALTY.preSlabTermiticide.minimums.${context} is required`);
    } else {
      let previousMax = 0;
      tiers.forEach((tier, index) => {
        const terminal = isTerminalInfinity(tier.maxSqFt);
        const maxSqFt = terminal ? Infinity : Number(tier.maxSqFt);
        if (!terminal && !isPositiveNumber(tier.maxSqFt)) {
          errors.push(`SPECIALTY.preSlabTermiticide.minimums.${context}.${index}.maxSqFt must be positive`);
        }
        if (terminal && index !== tiers.length - 1) {
          errors.push(`SPECIALTY.preSlabTermiticide.minimums.${context}.${index}.maxSqFt terminal Infinity must be last`);
        }
        if (!terminal && Number.isFinite(maxSqFt) && maxSqFt <= previousMax) {
          errors.push(`SPECIALTY.preSlabTermiticide.minimums.${context} must be sorted by ascending maxSqFt`);
        }
        previousMax = maxSqFt;
        if (!isNonNegativeNumber(tier.floor)) {
          errors.push(`SPECIALTY.preSlabTermiticide.minimums.${context}.${index}.floor must be non-negative`);
        }
      });
      if (!isTerminalInfinity(tiers[tiers.length - 1]?.maxSqFt)) {
        errors.push(`SPECIALTY.preSlabTermiticide.minimums.${context} must end with terminal Infinity maxSqFt`);
      }
    }
    if (typeof preSlabTermiticide.includeDriveCostByContext?.[context] !== 'boolean') {
      errors.push(`SPECIALTY.preSlabTermiticide.includeDriveCostByContext.${context} must be boolean`);
    }
  }
  if (!isNonNegativeNumber(preSlabTermiticide.complianceAdminCost)) {
    errors.push('SPECIALTY.preSlabTermiticide.complianceAdminCost must be non-negative');
  }
  // 0 = usage-step disabled (the kill switch), so non-negative not positive.
  if (!isNonNegativeNumber(preSlabTermiticide.usageStepSqFt)) {
    errors.push('SPECIALTY.preSlabTermiticide.usageStepSqFt must be a non-negative number');
  }
  for (const key of ['termidor_sc', 'taurus_sc', 'bifen_it', 'talstar_p']) {
    const product = products[key] || {};
    if (!isPositiveNumber(product.containerCost)) {
      errors.push(`SPECIALTY.preSlabTermiticide.products.${key}.containerCost must be positive`);
    }
    if (!isPositiveNumber(product.containerOz)) {
      errors.push(`SPECIALTY.preSlabTermiticide.products.${key}.containerOz must be positive`);
    }
    if (!isPositiveNumber(product.productOzPer10SqFt)) {
      errors.push(`SPECIALTY.preSlabTermiticide.products.${key}.productOzPer10SqFt must be positive`);
    }
    if (!isPositiveNumber(product.marginDivisor) || Number(product.marginDivisor) >= 1) {
      errors.push(`SPECIALTY.preSlabTermiticide.products.${key}.marginDivisor must be positive and less than 1`);
    }
  }

  const palm = PALM || {};
  const palmTreatments = palm.treatments || palm.treatmentTypes || {};
  if (!isPositiveNumber(palm.minPerVisit)) errors.push('PALM.minPerVisit must be positive');
  validatePalmV2Fields(errors, palm);
  if (!isNonNegativeNumber(palm.flatCreditPerPalm)) errors.push('PALM.flatCreditPerPalm must be non-negative');
  if (!WAVEGUARD?.tiers?.[palm.flatCreditMinTier]) errors.push('PALM.flatCreditMinTier must be a valid WaveGuard tier');
  if (palm.tierQualifier !== false) errors.push('PALM.tierQualifier must remain false');
  if (palm.excludeFromPctDiscount !== true) errors.push('PALM.excludeFromPctDiscount must remain true');

  for (const key of ['nutrition', 'insecticide', 'fungal', 'lethalBronzing', 'treeAge']) {
    if (!palmTreatments[key]?.pricingType) errors.push(`PALM.treatments.${key}.pricingType is required`);
  }
  const nutrition = palmTreatments.nutrition || {};
  if (!isPositiveNumber(nutrition.pricePerPalm)) errors.push('PALM.treatments.nutrition.pricePerPalm must be positive');
  if (!Array.isArray(nutrition.allowedAppsPerYear) || !nutrition.allowedAppsPerYear.includes(1) || !nutrition.allowedAppsPerYear.includes(2)) {
    errors.push('PALM.treatments.nutrition.allowedAppsPerYear must include 1 and 2');
  }
  requirePalmTierSizes(errors, palmTreatments.insecticide, 'insecticide');
  const fungal = palmTreatments.fungal || {};
  if (!isPositiveNumber(fungal.floorPerPalm)) errors.push('PALM.treatments.fungal.floorPerPalm must be positive');
  if (!Array.isArray(fungal.products) || !fungal.products.includes('PHOSPHO-Jet') || !fungal.products.includes('Propizol')) {
    errors.push('PALM.treatments.fungal.products must include PHOSPHO-Jet and Propizol');
  }
  const lethalBronzing = palmTreatments.lethalBronzing || {};
  if (!isPositiveNumber(lethalBronzing.floorPerPalm)) errors.push('PALM.treatments.lethalBronzing.floorPerPalm must be positive');
  if (Number(lethalBronzing.intervalMonths) !== 3) errors.push('PALM.treatments.lethalBronzing.intervalMonths must be 3');
  if (Number(lethalBronzing.appsPerYear) !== 4) errors.push('PALM.treatments.lethalBronzing.appsPerYear must be 4');
  if (Number(lethalBronzing.minimumProgramMonths) !== 24) errors.push('PALM.treatments.lethalBronzing.minimumProgramMonths must be 24');
  if (!Array.isArray(lethalBronzing.eligibleStatuses) || lethalBronzing.eligibleStatuses.length === 0) {
    errors.push('PALM.treatments.lethalBronzing.eligibleStatuses must be non-empty');
  }
  if (!Array.isArray(lethalBronzing.ineligibleStatuses) || lethalBronzing.ineligibleStatuses.length === 0) {
    errors.push('PALM.treatments.lethalBronzing.ineligibleStatuses must be non-empty');
  }
  const treeAge = palmTreatments.treeAge || {};
  if (!isPositiveNumber(treeAge.floorPerPalm)) errors.push('PALM.treatments.treeAge.floorPerPalm must be positive');
  if (Number(treeAge.appsPerYear) !== 1) errors.push('PALM.treatments.treeAge.appsPerYear must be 1');
  const dbhMaxes = new Set((treeAge.tiers || []).map(t => t.dbhMax));
  for (const max of [10, 15, 20, null]) {
    if (!dbhMaxes.has(max)) errors.push(`PALM.treatments.treeAge.tiers must include DBH max ${max}`);
  }
  if (!palm.internalCostBasis || typeof palm.internalCostBasis !== 'object') {
    errors.push('PALM.internalCostBasis is required');
  }

  // Rodent bait brackets (owner directive 2026-08-29): the ladder must be
  // non-empty, strictly sorted, and positively priced — a hand-edited DB row
  // must never boot an engine that can't resolve a bracket.
  const rodent = RODENT || {};
  validateSortedBrackets(errors, 'RODENT.baitBrackets', rodent.baitBrackets, 'maxSqFt', 'perVisit');
  for (const b of rodent.baitBrackets || []) {
    if (!isPositiveNumber(b.stations)) errors.push('RODENT.baitBrackets stations must be positive');
  }
  const rodentExt = rodent.baitBracketExtension || {};
  if (!isPositiveNumber(rodentExt.perSqFt)) errors.push('RODENT.baitBracketExtension.perSqFt must be positive');
  if (!isPositiveNumber(rodentExt.perVisitPerStep)) errors.push('RODENT.baitBracketExtension.perVisitPerStep must be positive');

  return { valid: errors.length === 0, errors };
}

function assertValidPestPricingConfig(snapshot = constants) {
  const result = validatePestPricingConfig(snapshot);
  if (!result.valid) {
    throw new Error(`Invalid pest pricing config: ${result.errors.join('; ')}`);
  }
  return result;
}

function clonePricingObject(value, seen = new WeakMap()) {
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);

  const clone = Array.isArray(value) ? [] : {};
  seen.set(value, clone);
  for (const [key, child] of Object.entries(value)) {
    clone[key] = clonePricingObject(child, seen);
  }
  return clone;
}

function replaceObjectInPlace(target, source) {
  for (const key of Object.keys(target)) delete target[key];
  Object.assign(target, source);
}

function replaceValueInPlace(key, source) {
  const target = constants[key];
  if (Array.isArray(target) && Array.isArray(source)) {
    target.length = 0;
    target.push(...source);
    return;
  }
  if (
    target &&
    source &&
    typeof target === 'object' &&
    typeof source === 'object' &&
    !Array.isArray(target) &&
    !Array.isArray(source)
  ) {
    replaceObjectInPlace(target, source);
    return;
  }
  constants[key] = source;
}

function snapshotPricingConstants() {
  return clonePricingObject(constants);
}

function restorePricingConstants(snapshot) {
  if (!snapshot) return;
  for (const [key, source] of Object.entries(snapshot)) {
    replaceValueInPlace(key, source);
  }
}

function syncBedBugPricingConfig(bedBugConfig) {
  if (!bedBugConfig || typeof bedBugConfig !== 'object' || Array.isArray(bedBugConfig)) return;

  const target = constants.BED_BUG;
  setBoolean(target, 'recurringDiscountEligible', bedBugConfig.recurringDiscountEligible);
  setNumber(target, 'maxRecurringDiscountPct', bedBugConfig.maxRecurringDiscountPct);
  setStringArray(target, 'allowedMethods', bedBugConfig.allowedMethods);

  if (bedBugConfig.severity && typeof bedBugConfig.severity === 'object') {
    for (const [key, cfg] of Object.entries(bedBugConfig.severity)) {
      if (!target.severity[key] || !cfg || typeof cfg !== 'object') continue;
      setString(target.severity[key], 'label', cfg.label);
      setNumber(target.severity[key], 'visits', cfg.visits, Number);
      setNumber(target.severity[key], 'multiplier', cfg.multiplier);
      setBoolean(target.severity[key], 'quoteRequired', cfg.quoteRequired);
    }
  }

  if (bedBugConfig.prepStatus && typeof bedBugConfig.prepStatus === 'object') {
    for (const [key, cfg] of Object.entries(bedBugConfig.prepStatus)) {
      if (!target.prepStatus[key] || !cfg || typeof cfg !== 'object') continue;
      setString(target.prepStatus[key], 'label', cfg.label);
      setNumber(target.prepStatus[key], 'multiplier', cfg.multiplier);
      setBoolean(target.prepStatus[key], 'allowed', cfg.allowed);
      setBoolean(target.prepStatus[key], 'quoteRequired', cfg.quoteRequired);
      setStringArray(target.prepStatus[key], 'warnings', cfg.warnings);
    }
  }

  if (bedBugConfig.occupancyType && typeof bedBugConfig.occupancyType === 'object') {
    for (const [key, cfg] of Object.entries(bedBugConfig.occupancyType)) {
      if (!target.occupancyType[key] || !cfg || typeof cfg !== 'object') continue;
      setString(target.occupancyType[key], 'label', cfg.label);
      setNumber(target.occupancyType[key], 'multiplier', cfg.multiplier);
    }
  }

  if (bedBugConfig.stories && typeof bedBugConfig.stories === 'object') {
    for (const [key, cfg] of Object.entries(bedBugConfig.stories)) {
      if (!target.stories[key] || !cfg || typeof cfg !== 'object') continue;
      setNumber(target.stories[key], 'maxStories', cfg.maxStories, Number);
      setNumber(target.stories[key], 'multiplier', cfg.multiplier);
    }
  }

  if (bedBugConfig.urgencyMultipliers && typeof bedBugConfig.urgencyMultipliers === 'object') {
    for (const [key, value] of Object.entries(bedBugConfig.urgencyMultipliers)) {
      setNumber(target.urgencyMultipliers, key, value);
    }
  }

  const chemical = bedBugConfig.chemical || {};
  if (chemical && typeof chemical === 'object') {
    setString(target.chemical, 'label', chemical.label);
    setNumber(target.chemical, 'includedVisits', chemical.includedVisits, Number);
    setNumber(target.chemical, 'followUpDays', chemical.followUpDays, Number);
    setNumber(target.chemical, 'materialPerRoomVisit1', chemical.materialPerRoomVisit1 ?? chemical.material_per_room);
    setNumber(target.chemical, 'materialPerRoomVisit2Factor', chemical.materialPerRoomVisit2Factor);
    setNumber(target.chemical, 'extraFollowUpMaterialFactor', chemical.extraFollowUpMaterialFactor);
    setString(target.chemical, 'pricingModel', chemical.pricingModel);
    setNumber(target.chemical, 'targetCostRatio', chemical.targetCostRatio);
    setNumber(target.chemical, 'minimumBase', chemical.minimumBase ?? chemical.floor_base, money);
    setNumber(target.chemical, 'minimumAdditionalRoom', chemical.minimumAdditionalRoom ?? chemical.floor_per_extra_room, money);
    if (chemical.additionalFollowUpPrice) {
      setNumber(target.chemical.additionalFollowUpPrice, 'base', chemical.additionalFollowUpPrice.base, money);
      setNumber(target.chemical.additionalFollowUpPrice, 'perRoom', chemical.additionalFollowUpPrice.perRoom, money);
    }
    if (chemical.visitMinutes && typeof chemical.visitMinutes === 'object') {
      for (const [visitKey, cfg] of Object.entries(chemical.visitMinutes)) {
        if (!target.chemical.visitMinutes[visitKey] || !cfg || typeof cfg !== 'object') continue;
        for (const [field, value] of Object.entries(cfg)) {
          setNumber(target.chemical.visitMinutes[visitKey], field, value, Number);
        }
      }
    }
    if (Array.isArray(chemical.sizeModifiers)) target.chemical.sizeModifiers = chemical.sizeModifiers.map(rule => ({ ...rule }));
    if (chemical.productBasis) mergePlainObject(target.chemical.productBasis, chemical.productBasis);
    if (chemical.protocol) mergePlainObject(target.chemical.protocol, chemical.protocol);
    setStringArray(target.chemical, 'warnings', chemical.warnings);
  }

  const heat = bedBugConfig.heat || {};
  if (heat && typeof heat === 'object') {
    setString(target.heat, 'label', heat.label);
    setNumber(target.heat, 'includedTreatmentEvents', heat.includedTreatmentEvents, Number);
    setBoolean(target.heat, 'includePostInspection', heat.includePostInspection);
    setNumber(target.heat, 'postInspectionDays', heat.postInspectionDays, Number);
    setStringArray(target.heat, 'allowedEquipment', heat.allowedEquipment);
    if (heat.roomRates) {
      setNumber(target.heat.roomRates, 'oneRoom', heat.roomRates.oneRoom ?? heat.per_room_1, money);
      setNumber(target.heat.roomRates, 'twoRooms', heat.roomRates.twoRooms ?? heat.per_room_2, money);
      setNumber(target.heat.roomRates, 'threePlusRooms', heat.roomRates.threePlusRooms ?? heat.per_room_3, money);
    } else {
      setNumber(target.heat.roomRates, 'oneRoom', heat.per_room_1, money);
      setNumber(target.heat.roomRates, 'twoRooms', heat.per_room_2, money);
      setNumber(target.heat.roomRates, 'threePlusRooms', heat.per_room_3, money);
    }
    if (heat.inHouseEquipmentFee) {
      setNumber(target.heat.inHouseEquipmentFee, 'base', heat.inHouseEquipmentFee.base, money);
      setNumber(target.heat.inHouseEquipmentFee, 'perExtraRoom', heat.inHouseEquipmentFee.perExtraRoom, money);
    }
    setNumber(target.heat, 'subcontractMarkup', heat.subcontractMarkup);
    if (heat.minimums) {
      setNumber(target.heat.minimums, 'inHouse', heat.minimums.inHouse, money);
      setNumber(target.heat.minimums, 'subcontract', heat.minimums.subcontract, money);
    }
    if (heat.heatScope) setStringArray(target.heat.heatScope, 'allowed', heat.heatScope.allowed);
    if (heat.sqftRates) {
      setNumber(target.heat.sqftRates, 'inHouse', heat.sqftRates.inHouse);
      setNumber(target.heat.sqftRates, 'subcontract', heat.sqftRates.subcontract);
    }
    if (Array.isArray(heat.sizeModifiers)) target.heat.sizeModifiers = heat.sizeModifiers.map(rule => ({ ...rule }));
    if (heat.protocol) mergePlainObject(target.heat.protocol, heat.protocol);
    setStringArray(target.heat, 'warnings', heat.warnings);
  }

  const hybrid = bedBugConfig.hybrid || {};
  if (hybrid && typeof hybrid === 'object') {
    setString(target.hybrid, 'label', hybrid.label);
    setBoolean(target.hybrid, 'heatEvent', hybrid.heatEvent);
    setBoolean(target.hybrid, 'residualApplication', hybrid.residualApplication);
    setBoolean(target.hybrid, 'includePostInspection', hybrid.includePostInspection);
    setNumber(target.hybrid, 'postInspectionDays', hybrid.postInspectionDays, Number);
    if (hybrid.residualAddOn) {
      setNumber(target.hybrid.residualAddOn, 'base', hybrid.residualAddOn.base, money);
      setNumber(target.hybrid.residualAddOn, 'perRoom', hybrid.residualAddOn.perRoom, money);
    }
    if (hybrid.protocol) mergePlainObject(target.hybrid.protocol, hybrid.protocol);
    setStringArray(target.hybrid, 'warnings', hybrid.warnings);
  }
}

let _lastSync = 0;
const SYNC_INTERVAL = 60_000; // 1 minute cache
// Counted for withSettingsForUnattendedPrice (near the end of this file).
let _invalidations = 0; // every invalidatePricingConfigCache()

// Are the rows of the standard pest price complete?
// A sync keeps what the engine had for a row or a field that is missing: the
// in-code default on a cold start, an earlier value on a warm process (two
// processes can then hold different prices). That is the answer every
// surface a person reads shows. A price that nobody watches must come from
// the rows, so that caller asks standardPestPriceRowsAreComplete() (same
// idea as mistingRefillPriceIsFromRow).
//
// The rows are every pricing_config row that the engine's standard pest price
// reads (the footprint ladder, pricePestControl): the four pest rows and the
// tier row. The frequency discounts, the roach modifiers and the home-age
// steps are in-code only. The answer is yes when the rows of the last
// SUCCESSFUL sync carried EVERY required field as a number:
//   pest_base           base and floor, each above 0
//   pest_footprint      breakpoints: a list, each entry with sqft and adj
//   pest_features       each field the sync reads but attached_garage
//   pest_property_type  each property type the engine knows
//   waveguard_tiers     for each tier the engine knows: discount (0 up to,
//                       not including, 1, the bound the Pricing Logic route
//                       saves) and min_services (the count the engine's tier
//                       picker uses for that tier: 1, 2, 3, 4)
// That is what the migrated schema seeds and what production carries, and
// the route refuses a save that drops a stored key. A direct write or a
// migration can still leave a row without a field.
// min_services is the one field the engine's own picker does not read: it
// counts by fixed thresholds, and the estimate converter picks the tier of an
// accepted estimate from the loaded ones. The route saves any whole number of
// 1 or more, and with a threshold other than the picker's the two disagree
// (a silver threshold of 1: the engine quotes one pest service at bronze, the
// converter starts it at silver). Such a row does not state the price the
// engine quotes, so the answer is no for it.
// The answer is about ROWS and the CONSTANTS they feed: the constants of the
// standard pest price and of the tier table are what the rows state. It is
// not about a quote. A quote can get its pest price in a way these rows do
// not decide, and a caller that vouches for a quote must check the path that
// quote took:
// - another price source: a trusted bedroom band (trustedUnitBand; the
//   ladder never runs for that line) or the commercial pricer;
// - an input of the ladder that the quote overrides: a saved quote's own
//   floor (pestProgramFloorArmed, pestProgramFloorPerVisit) or an explicit
//   legacy pricing version;
// - a bundle, or a home that already has a service: the other service's own
//   rows, and the rodent rows that say whether rodent bait counts toward the
//   tier (rodent_waveguard, or rodent_rules), which decide the tier discount
//   of the pest line.
// The first caller (the pricer's strict option) prices pest control alone on
// the standard ladder with no override, for a home with no other service,
// and checks that itself.
// The answer is a function of the rows of that ONE sync. It does not depend
// on what an earlier sync of the process loaded, so a process that just
// started and a warm one answer the same for the same rows.
// Two fields are optional, and each has one value in every process when the
// row leaves it out. A row that carries one must carry the kind the sync
// reads it as; null is "left out", as the sync reads it.
// - pest_features.attached_garage (no row has carried it). The sync rebases
//   it to its in-code value before it reads the row, so a process that once
//   took a value from a row does not keep it either. A row that carries it
//   must carry a number, like a required field: the sync applies what its
//   arithmetic can read (true becomes 1, "5" becomes 5), and such a value is
//   not a price input the row states.
// - pest_base.enforce_floor_post_discount (the program floor switch, false
//   when left out). The sync takes it only as a boolean and reads anything
//   else as false. A row that carries "true" as text, or 1, asks for the
//   floor and the engine would price without it, so the row must carry a
//   boolean.
// The answer moves together with _lastSync: a failed sync restores the
// constants and leaves this answer as it was.
// While a sync is in flight the answer is no. A sync puts the rows into the
// engine first and then awaits its other reads. Only at its end does it
// succeed (this answer moves) or fail (the constants go back). In between,
// the engine can hold values of rows that this answer has not judged, or
// values that will not stay. So a caller asks in the same tick as it
// computes the price, with no await in between: yes then means that the
// engine holds what the last successful sync loaded, and nothing newer.
//
// The fields the sync loads from these rows, one line per field. The sync's
// loaders and the answer walk the SAME tables, so the sync cannot load a
// field through them that the answer does not judge. A field is required
// unless its line says optional. An optional field needs one value in every
// process when the row leaves it out, so the sync must rebase it to its
// in-code value before it reads the row (as it does for attached_garage).
// pest_property_type has no table: its loader and the answer both go by the
// property types the engine holds.
const roundSigned = (val) => (val >= 0 ? r(val) : -r(Math.abs(val)));
const asStored = (val) => val;
// A value a row carries as a number. Not isFiniteNumber above, which also
// takes null and text.
const isRowNumber = (value) => typeof value === 'number' && Number.isFinite(value);
// pest_base: the price fields. Each sets the PEST constant of its own name,
// rounded whole. (The sync reads two more fields of this row by name: the
// floor switch, which the answer judges below, and initial_roach, the
// visit-1 knockdown, which is not this price.)
const PEST_BASE_PRICE_ROW_FIELDS = Object.freeze(['base', 'floor']);
// pest_footprint: the fields of one breakpoint and how the sync reads each.
const PEST_FOOTPRINT_BREAKPOINT_FIELDS = Object.freeze([
  { field: 'sqft', read: asStored },
  { field: 'adj', read: roundSigned },
]);
// pest_features: the adjustment each field sets (PEST.additionalAdjustments)
// and how the sync reads its value.
const PEST_FEATURE_ROW_FIELDS = Object.freeze([
  { field: 'pool_cage', adjustment: 'poolCage', read: r },
  { field: 'pool_cage_small', adjustment: 'poolCageSmall', read: r },
  { field: 'pool_cage_medium', adjustment: 'poolCageMedium', read: r },
  { field: 'pool_cage_large', adjustment: 'poolCageLarge', read: r },
  { field: 'pool_cage_oversized', adjustment: 'poolCageOversized', read: r },
  { field: 'pool_no_cage', adjustment: 'poolNoCage', read: r },
  { field: 'shrubs_heavy', adjustment: 'shrubs_heavy', read: r },
  { field: 'shrubs_moderate', adjustment: 'shrubs_moderate', read: r },
  { field: 'shrubs_light', adjustment: 'shrubs_light', read: roundSigned },
  { field: 'landscape_complex', adjustment: 'complexity_complex', read: roundSigned },
  { field: 'landscape_moderate', adjustment: 'complexity_moderate', read: roundSigned },
  { field: 'landscape_simple', adjustment: 'complexity_simple', read: roundSigned },
  { field: 'near_water', adjustment: 'nearWater', read: asStored },
  { field: 'indoor', adjustment: 'indoor', read: r },
  { field: 'attached_garage', adjustment: 'attachedGarage', read: r, optional: true },
]);
const PEST_REQUIRED_FEATURE_ROW_FIELDS = Object.freeze(PEST_FEATURE_ROW_FIELDS.filter((entry) => !entry.optional).map((entry) => entry.field));
const PEST_OPTIONAL_FEATURE_ROW_FIELDS = Object.freeze(PEST_FEATURE_ROW_FIELDS.filter((entry) => entry.optional).map((entry) => entry.field));
// waveguard_tiers: the fields of one tier, the key each sets in
// WAVEGUARD.tiers[tier] (as stored), and when a row states it: a discount
// from 0 up to, not including, 1, and the service count the engine's tier
// picker uses for that tier.
const WAVEGUARD_TIER_ROW_FIELDS = Object.freeze([
  { field: 'discount', key: 'discount', states: (value) => isRowNumber(value) && value >= 0 && value < 1 },
  { field: 'min_services', key: 'minServices', states: (value, tier) => isRowNumber(value) && value === WAVEGUARD_TIER_ENGINE_MIN_SERVICES[tier] },
]);
const pestPriceRow = (config, key) => (config[key] && typeof config[key] === 'object' ? config[key] : {});
const RECURRING_PEST_PRICE_ROW_FIELDS = Object.freeze([
  ...PEST_BASE_PRICE_ROW_FIELDS.map((field) => `pest_base.${field}`),
  'pest_footprint.breakpoints',
  ...PEST_REQUIRED_FEATURE_ROW_FIELDS.map((field) => `pest_features.${field}`),
  ...PEST_PROPERTY_TYPE_KEYS.map((type) => `pest_property_type.${type}`),
  ...WAVEGUARD_TIER_KEYS.flatMap((tier) => WAVEGUARD_TIER_ROW_FIELDS.map(({ field }) => `waveguard_tiers.${tier}.${field}`)),
]);
// The required fields that the rows of one sync (its parsed `config`) carry.
function recurringPestPriceFieldsInRows(config) {
  const fields = new Set();
  const add = (name, carried) => { if (carried) fields.add(name); };
  const row = (key) => pestPriceRow(config, key);
  for (const field of PEST_BASE_PRICE_ROW_FIELDS) add(`pest_base.${field}`, isRowNumber(row('pest_base')[field]) && row('pest_base')[field] > 0);
  const breakpoints = row('pest_footprint').breakpoints;
  add('pest_footprint.breakpoints', Array.isArray(breakpoints) && breakpoints.length > 0
    && breakpoints.every((bp) => PEST_FOOTPRINT_BREAKPOINT_FIELDS.every(({ field }) => isRowNumber(bp?.[field]))));
  for (const field of PEST_REQUIRED_FEATURE_ROW_FIELDS) add(`pest_features.${field}`, isRowNumber(row('pest_features')[field]));
  for (const type of PEST_PROPERTY_TYPE_KEYS) add(`pest_property_type.${type}`, isRowNumber(row('pest_property_type')[type]));
  for (const tier of WAVEGUARD_TIER_KEYS) {
    const values = row('waveguard_tiers')[tier] || {};
    for (const { field, states } of WAVEGUARD_TIER_ROW_FIELDS) add(`waveguard_tiers.${tier}.${field}`, states(values[field], tier));
  }
  return fields;
}
// Do the rows of one sync (its parsed `config`) state every price input the
// sync applies? Every required field is carried, and an optional field is
// left out or of its kind: a number in the features row, a boolean for the
// floor switch.
function rowsStateRecurringPestPrice(config) {
  const carried = recurringPestPriceFieldsInRows(config);
  const features = pestPriceRow(config, 'pest_features');
  const floorSwitch = pestPriceRow(config, 'pest_base').enforce_floor_post_discount;
  return RECURRING_PEST_PRICE_ROW_FIELDS.every((name) => carried.has(name))
    && PEST_OPTIONAL_FEATURE_ROW_FIELDS.every((field) => features[field] == null || isRowNumber(features[field]))
    && (floorSwitch == null || typeof floorSwitch === 'boolean');
}
let _pestPriceRowsComplete = false; // the answer of the last successful sync
function standardPestPriceRowsAreComplete() {
  return _pestPriceRowsComplete && !isSyncInFlight();
}

// ── Pre-slab inventory-price link (owner decision 2026-07-10) ─────────────
// Approved inventory prices drive pre-slab container costs: each product
// with a catalogProductName is looked up in products_catalog, and an active,
// priced (needs_pricing=false, best_price>0, unit_size_oz>0) row whose
// best_vendor_pricing_id points at an ACTIVE, APPROVED/auto-approved
// vendor_pricing row overrides containerCost/containerOz for this sync.
// Fail-open everywhere — a missing table/row/field, an unapproved or
// inactive backing vendor price, or a per-oz price outside [0.5x, 2x] of
// the pricing_config value (fat-finger/bad-scrape guard), keeps the config
// value for that product. Runs every sync AFTER config re-applies the base costs, so
// disabling the link or fixing the catalog self-heals within one sync.
async function syncPreSlabContainerCostsFromCatalog(db) {
  const termiticide = constants.SPECIALTY.preSlabTermiticide;
  if (termiticide?.linkContainerCostsToCatalog !== true) return;
  const entries = Object.entries(termiticide.products || {}).filter(
    ([, product]) => typeof product?.catalogProductName === 'string' && product.catalogProductName.trim()
  );
  if (!entries.length) return;
  try {
    const byName = await loadApprovedCatalogRows(
      db,
      entries.map(([, product]) => product.catalogProductName.trim()),
      ['name', 'best_price', 'unit_size_oz', 'best_vendor_pricing_id'],
    );
    for (const [key, product] of entries) {
      const row = byName.get(product.catalogProductName.trim());
      if (!row) continue;
      const price = Number(row.best_price);
      const oz = Number(row.unit_size_oz);
      if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(oz) || oz <= 0) continue;
      const configPerOz = Number(product.containerCost) / Number(product.containerOz);
      const catalogPerOz = price / oz;
      if (!withinCatalogSanityBand(catalogPerOz, configPerOz)) {
        warnCatalogRefusalOnce(`preslab.${key}.band`, `[pricing-engine] pre-slab ${key}: catalog $${catalogPerOz.toFixed(4)}/oz outside sanity band of config $${configPerOz.toFixed(4)}/oz — keeping config value`);
        continue;
      }
      product.containerCost = price;
      product.containerOz = oz;
    }
  } catch (err) {
    console.warn('[pricing-engine] pre-slab inventory-price link skipped:', err.message);
  }
}

// Config-floor catalog cost link for trenching termiticide bottles
// (owner 2026-11-27): uses max(configured $/oz, approved catalog $/oz) within
// the [0.5x, 2x] sanity band so vendor price spikes protect margin while
// cheaper generic swaps never auto-cut below the configured basis. Stateless
// across restarts/replicas; retains the last synced bottle cost for unchanged
// config rows if a catalog read transiently fails. Kill switch: link_container_costs_to_catalog = false.
function firstDefinedKey(obj, keys) {
  for (const key of keys) {
    if (obj && obj[key] != null) return obj[key];
  }
  return undefined;
}

const TRENCHING_PRODUCT_KEYS = ['termidor_sc', 'taurus_sc', 'bifen_it', 'talstar_p'];
const TRENCHING_PRODUCT_DEFAULTS = Object.freeze(Object.fromEntries(
  TRENCHING_PRODUCT_KEYS
    .filter((key) => constants.SPECIALTY.trenching?.products?.[key])
    .map((key) => {
      const product = constants.SPECIALTY.trenching.products[key];
      return [key, Object.freeze({
        ...product,
        containerCost: Number(product.containerCost),
        containerOz: Number(product.containerOz),
        ...(Array.isArray(product.warnings) ? { warnings: Object.freeze([...product.warnings]) } : {}),
      })];
    }),
));

// Last successfully synced catalog cost per product, used ONLY to fail safe if
// a subsequent catalog read throws (so a transient DB outage cannot silently
// drop an active catalog price increase back to the lower configured cost).
const lastSyncedTrenchingCatalogCost = new Map();

function resetTrenchingCatalogFallbackCache() {
  lastSyncedTrenchingCatalogCost.clear();
}

function trenchingConfigSignature(product) {
  return `${Number(product.containerCost)}:${Number(product.containerOz)}:${String(product.catalogProductName || '').trim()}`;
}

function applyTrenchingOverlayToStaged(staged, data) {
  if (!data || typeof data !== 'object') return;
  const strFields = [
    ['label', ['label']],
    ['catalogProductName', ['catalogProductName', 'catalog_product_name']],
    ['activeIngredient', ['activeIngredient', 'active_ingredient']],
    ['chemistryType', ['chemistryType', 'chemistry_type']],
    ['positioning', ['positioning']],
    ['defaultWarrantyPositioning', ['defaultWarrantyPositioning', 'default_warranty_positioning']],
    ['warrantyRisk', ['warrantyRisk', 'warranty_risk']],
    ['standardConcentrationLabel', ['standardConcentrationLabel', 'standard_concentration_label']],
    ['highConcentrationLabel', ['highConcentrationLabel', 'high_concentration_label']],
  ];
  const numFields = [
    ['containerCost', ['containerCost', 'container_cost']],
    ['containerOz', ['containerOz', 'container_oz']],
    ['productOzPerFinishedGallonAtStandardRate', ['productOzPerFinishedGallonAtStandardRate', 'product_oz_per_finished_gallon_at_standard_rate']],
    ['productOzPerFinishedGallonAtHighRate', ['productOzPerFinishedGallonAtHighRate', 'product_oz_per_finished_gallon_at_high_rate']],
  ];
  for (const [targetKey, keys] of strFields) setString(staged, targetKey, firstDefinedKey(data, keys));
  for (const [targetKey, keys] of numFields) setNumber(staged, targetKey, firstDefinedKey(data, keys), Number);
  setStringArray(staged, 'warnings', data.warnings);
}

function stageTrenchingCatalogState(ot = null) {
  const linkFlag = ot ? firstDefinedKey(ot, ['link_container_costs_to_catalog', 'linkContainerCostsToCatalog']) : undefined;
  const linkContainerCostsToCatalog = typeof linkFlag === 'boolean' ? linkFlag : true;
  const trenchingProducts = (ot && (ot.products || ot.product_costs)) || {};
  const products = {};
  for (const [key, defaults] of Object.entries(TRENCHING_PRODUCT_DEFAULTS)) {
    const staged = {
      ...defaults,
      ...(Array.isArray(defaults.warnings) ? { warnings: [...defaults.warnings] } : {}),
    };
    delete staged.configuredContainerCost;
    delete staged.configuredContainerOz;
    const overlay = (ot && (trenchingProducts[key] || ot[key])) || null;
    applyTrenchingOverlayToStaged(staged, overlay);
    // Do not inherit the code default catalog link onto an admin-renamed bottle
    // (e.g. retained Talak label without an explicit catalogProductName).
    const explicitLink = overlay && firstDefinedKey(overlay, ['catalogProductName', 'catalog_product_name']);
    if (!explicitLink && staged.label && defaults.label && staged.label !== defaults.label) {
      staged.catalogProductName = null;
    }
    products[key] = staged;
  }
  return { linkContainerCostsToCatalog, products };
}

function publishStagedTrenchingCatalogState(staged) {
  const trenching = constants.SPECIALTY.trenching;
  if (!trenching || !staged) return;
  trenching.linkContainerCostsToCatalog = staged.linkContainerCostsToCatalog;
  for (const [key, nextProduct] of Object.entries(staged.products)) {
    const target = trenching.products?.[key];
    if (!target) continue;
    Object.assign(target, nextProduct);
    if (nextProduct.configuredContainerCost === undefined) delete target.configuredContainerCost;
    if (nextProduct.configuredContainerOz === undefined) delete target.configuredContainerOz;
  }
  applyRetreatOnlyTrenchingCopy(trenching);
}

function applyTrenchingCatalogPrice(key, product, row) {
  const configCost = Number(product.containerCost);
  const configOz = Number(product.containerOz);
  const configPerOz = configCost / configOz;
  const sig = trenchingConfigSignature(product);
  const price = row ? Number(row.best_price) : NaN;
  const oz = row ? Number(row.unit_size_oz) : NaN;
  const catalogPerOz = Number.isFinite(price) && price > 0 && Number.isFinite(oz) && oz > 0 ? price / oz : NaN;
  if (!Number.isFinite(catalogPerOz) || catalogPerOz <= configPerOz) {
    lastSyncedTrenchingCatalogCost.delete(key);
    return;
  }
  if (!withinCatalogSanityBand(catalogPerOz, configPerOz)) {
    warnCatalogRefusalOnce(`trenching.${key}.band`, `[pricing-engine] trenching ${key}: catalog $${catalogPerOz.toFixed(4)}/oz outside sanity band of config $${configPerOz.toFixed(4)}/oz — keeping config value`);
    lastSyncedTrenchingCatalogCost.delete(key);
    return;
  }
  // Keep the pre-catalog configured bottle cost separate so rising costs on
  // the included product (Taurus SC) never inflate the included chemical
  // allowance subtracted from standard/premium trenching retail prices.
  product.configuredContainerCost = configCost;
  product.configuredContainerOz = configOz;
  product.containerCost = price;
  product.containerOz = oz;
  lastSyncedTrenchingCatalogCost.set(key, { configSignature: sig, containerCost: price, containerOz: oz });
}

function restoreLastSyncedTrenchingCatalogCosts(entries) {
  for (const [key, product] of entries) {
    const cached = lastSyncedTrenchingCatalogCost.get(key);
    if (!cached || cached.configSignature !== trenchingConfigSignature(product)) continue;
    product.configuredContainerCost = Number(product.containerCost);
    product.configuredContainerOz = Number(product.containerOz);
    product.containerCost = cached.containerCost;
    product.containerOz = cached.containerOz;
  }
}

async function syncTrenchingContainerCostsFromCatalog(db, staged = null) {
  const targetState = staged || stageTrenchingCatalogState(null);
  if (targetState.linkContainerCostsToCatalog !== true) {
    lastSyncedTrenchingCatalogCost.clear();
    publishStagedTrenchingCatalogState(targetState);
    return;
  }
  const entries = Object.entries(targetState.products || {}).filter(
    ([, product]) => typeof product?.catalogProductName === 'string' && product.catalogProductName.trim()
  );
  if (!entries.length) {
    publishStagedTrenchingCatalogState(targetState);
    return;
  }
  try {
    const byName = await loadApprovedCatalogRows(
      db,
      entries.map(([, product]) => product.catalogProductName.trim()),
      ['name', 'best_price', 'unit_size_oz', 'best_vendor_pricing_id'],
    );
    for (const [key, product] of entries) {
      applyTrenchingCatalogPrice(key, product, byName.get(product.catalogProductName.trim()) || null);
    }
  } catch (err) {
    restoreLastSyncedTrenchingCatalogCosts(entries);
    console.warn('[pricing-engine] trenching inventory-price link skipped (retaining last synced costs):', err.message);
  }
  // Publish staged config + catalog costs synchronously in one step AFTER all awaits,
  // so concurrent quote requests never see a transient pre-catalog reset value.
  publishStagedTrenchingCatalogState(targetState);
}

function parseStrictNumber(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const n = Number(raw);
    return Number.isFinite(n) ? n : NaN;
  }
  return NaN;
}

function setPosIfValid(target, key, raw, max = Infinity) {
  const n = parseStrictNumber(raw);
  if (Number.isFinite(n) && n > 0 && n <= max) {
    target[key] = n;
  }
}

function setNonNegIfValid(target, key, raw, max = Infinity) {
  const n = parseStrictNumber(raw);
  if (Number.isFinite(n) && n >= 0 && n <= max) {
    target[key] = n;
  }
}

function syncFoamConfig(fm) {
  Object.assign(constants.SPECIALTY.foamDrill, DEFAULT_FOAM_DRILL);
  constants.SPECIALTY.foamDrillRecurring.cadenceMultipliers = { ...DEFAULT_FOAM_RECURRING_MULTS };
  if (!fm) return;
  setPosIfValid(constants.SPECIALTY.foamDrill, 'canCost', fm.can_cost ?? fm.canCost);
  setNonNegIfValid(constants.SPECIALTY.foamDrill, 'bitsCost', fm.bits_cost ?? fm.bitsCost);
  setNonNegIfValid(constants.SPECIALTY.foamDrill, 'floor', fm.floor);
  setPosIfValid(constants.SPECIALTY.foamDrill, 'marginDivisor', fm.margin_divisor ?? fm.marginDivisor, 1);
  setBoolean(constants.SPECIALTY.foamDrill, 'linkContainerCostsToCatalog', fm.link_container_costs_to_catalog ?? fm.linkContainerCostsToCatalog);
  const mults = fm.recurring_multipliers || fm.recurringMultipliers;
  if (mults && typeof mults === 'object') {
    for (const k of ['quarterly', 'bimonthly', 'monthly']) {
      setPosIfValid(constants.SPECIALTY.foamDrillRecurring.cadenceMultipliers, k, mults[k], 1);
    }
  }
}

function syncPluggingAndDethatchConfig(pl, dt) {
  Object.assign(constants.SPECIALTY.plugging, DEFAULT_PLUGGING);
  if (pl) {
    setPosIfValid(constants.SPECIALTY.plugging, 'costPerPlug', pl.cost_per_plug ?? pl.costPerPlug);
    setPosIfValid(constants.SPECIALTY.plugging, 'plugsPerTray', pl.plugs_per_tray ?? pl.plugsPerTray);
    setPosIfValid(constants.SPECIALTY.plugging, 'laborPerPlugs', pl.labor_per_plugs ?? pl.laborPerPlugs);
    setPosIfValid(constants.SPECIALTY.plugging, 'marginDivisor', pl.margin_divisor ?? pl.marginDivisor, 1);
    setNonNegIfValid(constants.SPECIALTY.plugging, 'floor', pl.floor);
  }
  Object.assign(constants.SPECIALTY.dethatching, DEFAULT_DETHATCHING);
  if (dt) {
    setNonNegIfValid(constants.SPECIALTY.dethatching, 'floor', dt.floor);
    setPosIfValid(constants.SPECIALTY.dethatching, 'marginDivisor', dt.margin_divisor ?? dt.marginDivisor, 1);
    setNonNegIfValid(constants.SPECIALTY.dethatching, 'materialPer1K', dt.material_per_1k ?? dt.materialPer1K);
    setNonNegIfValid(constants.SPECIALTY.dethatching, 'equipCost', dt.equip_cost ?? dt.equipCost);
  }
}

function syncTopDressingConfig(td) {
  constants.SPECIALTY.topDressing.eighth = { ...DEFAULT_TOP_DRESSING.eighth };
  constants.SPECIALTY.topDressing.quarter = { ...DEFAULT_TOP_DRESSING.quarter };
  if (!td) return;
  setPosIfValid(constants.SPECIALTY.topDressing.eighth, 'sandRate', td.eighth_sand_rate ?? td.eighthSandRate);
  setNonNegIfValid(constants.SPECIALTY.topDressing.eighth, 'deliveryRate', td.eighth_delivery_rate ?? td.eighthDeliveryRate);
  setPosIfValid(constants.SPECIALTY.topDressing.eighth, 'marginDivisor', td.eighth_margin_divisor ?? td.eighthMarginDivisor, 1);
  setNonNegIfValid(constants.SPECIALTY.topDressing.eighth, 'floor', td.eighth_floor ?? td.eighthFloor);
  setPosIfValid(constants.SPECIALTY.topDressing.quarter, 'sandRate', td.quarter_sand_rate ?? td.quarterSandRate);
  setNonNegIfValid(constants.SPECIALTY.topDressing.quarter, 'deliveryRate', td.quarter_delivery_rate ?? td.quarterDeliveryRate);
  setPosIfValid(constants.SPECIALTY.topDressing.quarter, 'marginDivisor', td.quarter_margin_divisor ?? td.quarterMarginDivisor, 1);
  setNonNegIfValid(constants.SPECIALTY.topDressing.quarter, 'floor', td.quarter_floor ?? td.quarterFloor);
}

function syncSpecialtyOneTimeConfigs(config) {
  constants.SPECIALTY.boraCare.linkContainerCostsToCatalog = true;
  if (config.onetime_boracare) {
    const bc = config.onetime_boracare;
    setBoolean(constants.SPECIALTY.boraCare, 'linkContainerCostsToCatalog', bc.link_container_costs_to_catalog ?? bc.linkContainerCostsToCatalog);
  }
  syncFoamConfig(config.onetime_foam);
  syncPluggingAndDethatchConfig(config.onetime_plugging, config.onetime_dethatch);
  syncTopDressingConfig(config.onetime_topdress);
}

const lastSyncedBoraFoamRatchet = new Map();

function computeUpwardUnitCostRatchet(base, row, expectedUnitOz) {
  const price = Number(row?.best_price);
  const actualOz = Number(row?.unit_size_oz);
  if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(actualOz) || actualOz <= 0) return base;
  const normalized = Math.round((price * (expectedUnitOz / actualOz)) * 100) / 100;
  if (Number.isFinite(normalized) && normalized > base && normalized <= base * 2.5) {
    return normalized;
  }
  return base;
}

// One-way upward catalog cost ratchet for Bora-Care (128 oz gal) and Termidor Foam (21 oz can):
// deterministic from live DB (Math.max(configBase, oz-normalized catalog price) within 2.5x band)
// so every worker computes the identical cost across restarts. Retains last synced cost only across
// transient catalog lookup failures, and returns a commit callback run after validation passes.
async function syncBoraCareAndFoamCatalogRatchet(db) {
  const linkBora = constants.SPECIALTY.boraCare.linkContainerCostsToCatalog !== false;
  const linkFoam = constants.SPECIALTY.foamDrill.linkContainerCostsToCatalog !== false;
  const staged = new Map();
  const names = [...(linkBora ? ['Bora-Care'] : []), ...(linkFoam ? ['Termidor Foam'] : [])];
  if (names.length) {
    try {
      const byName = await loadApprovedCatalogRows(db, names, ['name', 'best_price', 'unit_size_oz', 'best_vendor_pricing_id']);
      if (linkBora) {
        const next = computeUpwardUnitCostRatchet(Number(constants.SPECIALTY.boraCare.galCost), byName.get('Bora-Care'), 128);
        constants.SPECIALTY.boraCare.galCost = next;
        staged.set('Bora-Care', next);
      }
      if (linkFoam) {
        const next = computeUpwardUnitCostRatchet(Number(constants.SPECIALTY.foamDrill.canCost), byName.get('Termidor Foam'), 21);
        constants.SPECIALTY.foamDrill.canCost = next;
        staged.set('Termidor Foam', next);
      }
    } catch (err) {
      if (linkBora && lastSyncedBoraFoamRatchet.has('Bora-Care')) {
        const base = Number(constants.SPECIALTY.boraCare.galCost);
        const cached = lastSyncedBoraFoamRatchet.get('Bora-Care');
        if (cached > base && cached <= base * 2.5) constants.SPECIALTY.boraCare.galCost = cached;
      }
      if (linkFoam && lastSyncedBoraFoamRatchet.has('Termidor Foam')) {
        const base = Number(constants.SPECIALTY.foamDrill.canCost);
        const cached = lastSyncedBoraFoamRatchet.get('Termidor Foam');
        if (cached > base && cached <= base * 2.5) constants.SPECIALTY.foamDrill.canCost = cached;
      }
      console.warn('[pricing-engine] bora-care/foam catalog ratchet skipped (retaining last synced costs):', err.message);
    }
  }
  return () => {
    if (!linkBora) lastSyncedBoraFoamRatchet.delete('Bora-Care');
    else if (staged.has('Bora-Care')) lastSyncedBoraFoamRatchet.set('Bora-Care', staged.get('Bora-Care'));
    if (!linkFoam) lastSyncedBoraFoamRatchet.delete('Termidor Foam');
    else if (staged.has('Termidor Foam')) lastSyncedBoraFoamRatchet.set('Termidor Foam', staged.get('Termidor Foam'));
  };
}

// Catalog rows the pricing engine may price from: ACTIVE, priced rows whose
// best_price is backed by an ELIGIBLE vendor_pricing row (the repo's one
// predicate: positive, active, approved/auto-approved, unexpired). Some
// inventory recalc paths cache the lowest vendor_pricing.price without
// filtering approval_status/is_active, and a pending scrape or a lapsed
// quote must never reprice customer quotes (codex r1). Shared by the
// pre-slab and the termite links — one trust rule, one round trip each.
async function loadApprovedCatalogRows(db, names, columns) {
  if (!names.length || !(await db.schema.hasTable('products_catalog'))) return new Map();
  const rows = await db('products_catalog')
    .whereIn('name', names)
    .where({ active: true, needs_pricing: false })
    .select(...columns);
  const backingIds = rows.map((row) => row.best_vendor_pricing_id).filter(Boolean);
  const approvedBackingIds = new Set();
  if (backingIds.length) {
    // The ONE definition of a vendor price that may steer money: positive,
    // active, approved/auto-approved AND unexpired (codex #4313 r1 P1 — a
    // reduced copy here accepted an expired approval).
    const { eligibleVendorPricing } = require('../vendor-pricing-eligibility');
    const backing = await eligibleVendorPricing(db('vendor_pricing').whereIn('vendor_pricing.id', backingIds))
      .select('vendor_pricing.id');
    for (const row of backing) approvedBackingIds.add(row.id);
  }
  return new Map(rows
    .filter((row) => row?.best_vendor_pricing_id && approvedBackingIds.has(row.best_vendor_pricing_id))
    .map((row) => [row.name, row]));
}

// Fat-finger / bad-scrape guard shared by every catalog link: a per-unit
// catalog price outside [0.5x, 2x] of the CONFIG value keeps the config value.
function withinCatalogSanityBand(catalogPerUnit, configPerUnit) {
  return Number.isFinite(catalogPerUnit) && Number.isFinite(configPerUnit) && configPerUnit > 0
    && catalogPerUnit <= configPerUnit * 2 && catalogPerUnit >= configPerUnit * 0.5;
}

// A refused catalog price is refused on EVERY sync (≥ once a minute); warn
// once per (key, value) so the log carries the fact, not a flood.
const catalogRefusalsLogged = new Map();
function warnCatalogRefusalOnce(key, message) {
  if (catalogRefusalsLogged.get(key) === message) return;
  catalogRefusalsLogged.set(key, message);
  console.warn(message);
}

// In-code annual-plan defaults, captured ONCE at load (see the termite
// branch of the sync — same reset-then-apply posture as the cost basis).
const TERMITE_ANNUAL_PLAN_DEFAULTS = Object.freeze({ ...(constants.TERMITE.annualPlan || {}) });
function resetTermiteAnnualPlanDefaults() {
  if (!constants.TERMITE.annualPlan) return;
  for (const key of ['setupPerStation', 'annualBase', 'annualStep', 'bracketStations', 'bracketFloor']) {
    if (TERMITE_ANNUAL_PLAN_DEFAULTS[key] != null) constants.TERMITE.annualPlan[key] = TERMITE_ANNUAL_PLAN_DEFAULTS[key];
  }
}

// In-code termite cost-basis defaults, captured ONCE at load (before any
// sync mutates the constants) so every sync can restore them before the DB
// row and the catalog link re-apply — see the termite branch of the sync.
const TERMITE_CARTRIDGE_INPUT_KEYS = ['cartridgeCost', 'cartridgesPerStation', 'replacementRate', 'followUpVisitReserve'];
const TERMITE_COST_BASIS_DEFAULTS = Object.freeze({
  linkStationCostsToCatalog: constants.TERMITE.linkStationCostsToCatalog === true,
  trelonaStationCost: Number(constants.TERMITE.systems?.trelona?.stationCost),
  cartridges: Object.freeze(Object.fromEntries(
    TERMITE_CARTRIDGE_INPUT_KEYS.map((key) => [key, Number(constants.TERMITE.cartridges?.[key])]),
  )),
});
function resetTermiteCostBasisDefaults() {
  const termite = constants.TERMITE;
  termite.linkStationCostsToCatalog = TERMITE_COST_BASIS_DEFAULTS.linkStationCostsToCatalog;
  if (termite.systems?.trelona) {
    if (Number.isFinite(TERMITE_COST_BASIS_DEFAULTS.trelonaStationCost)) {
      termite.systems.trelona.stationCost = TERMITE_COST_BASIS_DEFAULTS.trelonaStationCost;
    }
    termite.systems.trelona.stationCostSource = 'config';
  }
  if (termite.cartridges) {
    // Every DB-backed cartridge input (codex #4313 r1 P2): a key removed from
    // the row — most directly a rollback restoring the pre-A1 blob — must
    // fall back to the default on the next sync, not survive until restart.
    for (const key of TERMITE_CARTRIDGE_INPUT_KEYS) {
      const value = TERMITE_COST_BASIS_DEFAULTS.cartridges[key];
      if (Number.isFinite(value)) termite.cartridges[key] = value;
    }
    termite.cartridges.cartridgeCostSource = 'config';
  }
}

// Termite station + cartridge cost from the inventory catalog (owner
// 2026-09-03: "termite bait stations should be linked to inventory for
// price changes"). Same trust rules as the pre-slab link above: the catalog
// row named TERMITE.systems.trelona.catalogProductName (station) and
// TERMITE.cartridges.catalogProductName (cartridge) is used ONLY when its
// best_price is backed by an ACTIVE, APPROVED vendor price and the per-unit
// figure sits inside the sanity band of the config value. Bait hardware is
// counted, not measured in ounces, so the per-unit cost is best_price ÷ the
// pack count the inventory module parses from container_size ("1 station",
// "16 stations", "25 cartridges"; an unparseable label such as
// "16 cartridges/box" or "Box of 16", or a container noun such as "1 box",
// is refused, never guessed at 1).
// Fail-open: any miss keeps the config value. The winning source is stamped
// on the constants (stationCostSource / cartridgeCostSource) so the priced
// line can carry materialCostSource — a stale or missing catalog price is
// never silent. Runs every sync AFTER the defaults reset and the config
// row re-apply the base costs.
async function syncTermiteStationCostsFromCatalog(db) {
  const termite = constants.TERMITE;
  if (termite?.linkStationCostsToCatalog !== true) return;
  const targets = [
    { key: 'station', target: termite.systems?.trelona, costKey: 'stationCost', sourceKey: 'stationCostSource', units: ['station', 'each'] },
    { key: 'cartridge', target: termite.cartridges, costKey: 'cartridgeCost', sourceKey: 'cartridgeCostSource', units: ['cartridge', 'each'] },
  ].filter(({ target }) => typeof target?.catalogProductName === 'string' && target.catalogProductName.trim());
  if (!targets.length) return;
  try {
    const { parsePackCount } = require('../product-costing');
    const byName = await loadApprovedCatalogRows(
      db,
      targets.map(({ target }) => target.catalogProductName.trim()),
      ['name', 'best_price', 'container_size', 'best_vendor_pricing_id'],
    );
    for (const { key, target, costKey, sourceKey, units } of targets) {
      const row = byName.get(target.catalogProductName.trim());
      if (!row) continue;
      const price = Number(row.best_price);
      const pack = parsePackCount(row.container_size);
      if (!Number.isFinite(price) || price <= 0) continue;
      // The pack must be counted in the unit we divide into — a container
      // noun ("1 box", "2 cases") has no known box-to-station conversion and
      // would price the whole box as one station (codex #4313 r1 P1).
      if (!pack || !units.includes(pack.unit)) {
        warnCatalogRefusalOnce(`termite.${key}.pack`, `[pricing-engine] termite ${key}: catalog container_size ${JSON.stringify(row.container_size)} is not a count of ${units[0]}s — keeping config value`);
        continue;
      }
      const perUnit = Math.round((price / pack.count) * 100) / 100;
      const configPerUnit = Number(target[costKey]);
      if (!withinCatalogSanityBand(perUnit, configPerUnit)) {
        warnCatalogRefusalOnce(`termite.${key}.band`, `[pricing-engine] termite ${key}: catalog $${perUnit.toFixed(2)}/unit outside sanity band of config $${configPerUnit.toFixed(2)}/unit — keeping config value`);
        continue;
      }
      target[costKey] = perUnit;
      target[sourceKey] = 'catalog';
    }
  } catch (err) {
    console.warn('[pricing-engine] termite inventory-price link skipped:', err.message);
  }
}

// In-code mosquito product costs, captured ONCE at load (before any sync
// mutates the constants): every sync restores them before the catalog link
// re-applies, so a missing or refused catalog price falls back to the code
// value, never to the last catalog value (the termite link's posture).
const MOSQUITO_PRODUCT_COST_DEFAULTS = Object.freeze({ ...(constants.MOSQUITO?.productCosts || {}) });
const MOSQUITO_COUNT_UNITS = ['each', 'tablet', 'dunk', 'briquet'];

// Per-unit catalog price for a mosquito product: per ounce from unit_size_oz,
// per count from a pack count of generic or tablet/dunk units ("20 count").
// A container noun ("1 box") or a missing size is null, never guessed.
function mosquitoCatalogPerUnit(row, per, parsePackCount) {
  const price = Number(row.best_price);
  if (per === 'oz') {
    const oz = Number(row.unit_size_oz);
    return Number.isFinite(oz) && oz > 0 ? Math.round((price / oz) * 10000) / 10000 : null;
  }
  const pack = parsePackCount(row.container_size);
  return pack && MOSQUITO_COUNT_UNITS.includes(pack.unit) ? Math.round((price / pack.count) * 10000) / 10000 : null;
}

// Mosquito bifenthrin (Talak) and Bti dunk costs from the inventory catalog
// (owner 2026-11-01: "talak, summit should be in inventory", then "go").
// Same trust rules as the pre-slab and termite links: the named row's
// best_price must be backed by an ACTIVE, APPROVED vendor price, and the
// per-unit figure must sit inside the sanity band of the code value.
// Fail-open: any miss keeps the code value. These costs feed the mosquito
// margin report only; the mosquito price comes from its brackets.
async function syncMosquitoProductCostsFromCatalog(db) {
  const costs = constants.MOSQUITO?.productCosts;
  if (!costs) return;
  const links = Object.entries(constants.MOSQUITO.productCostCatalog || {})
    .filter(([key, link]) => key in costs && typeof link?.catalogProductName === 'string' && link.catalogProductName.trim());
  for (const [key] of links) {
    if (Number.isFinite(MOSQUITO_PRODUCT_COST_DEFAULTS[key])) costs[key] = MOSQUITO_PRODUCT_COST_DEFAULTS[key];
  }
  if (!links.length) return;
  try {
    const { parsePackCount } = require('../product-costing');
    const byName = await loadApprovedCatalogRows(
      db,
      links.map(([, link]) => link.catalogProductName.trim()),
      ['name', 'best_price', 'unit_size_oz', 'container_size', 'best_vendor_pricing_id'],
    );
    for (const [key, link] of links) {
      const row = byName.get(link.catalogProductName.trim());
      if (!row || !(Number(row.best_price) > 0)) continue;
      const perUnit = mosquitoCatalogPerUnit(row, link.per, parsePackCount);
      if (perUnit === null) {
        warnCatalogRefusalOnce(`mosquito.${key}.unit`, `[pricing-engine] mosquito ${key}: catalog size ${JSON.stringify(row.container_size ?? row.unit_size_oz)} is not per ${link.per} — keeping code value`);
      } else if (!withinCatalogSanityBand(perUnit, costs[key])) {
        warnCatalogRefusalOnce(`mosquito.${key}.band`, `[pricing-engine] mosquito ${key}: catalog $${perUnit.toFixed(4)} outside sanity band of code $${Number(costs[key]).toFixed(4)} — keeping code value`);
      } else {
        costs[key] = perUnit;
      }
    }
  } catch (err) {
    console.warn('[pricing-engine] mosquito inventory-price link skipped:', err.message);
  }
}

// Counter, not a boolean: overlapping direct callers (route + admin config
// + proposal approval) must all be tracked — the first to finish must not
// clear the flag while another sync is still mutating constants.
let _syncsInFlight = 0;
function isSyncInFlight() {
  return _syncsInFlight > 0;
}

// Serialize syncs: overlapping direct callers (route, admin config,
// proposal approval) must not interleave — a later sync's snapshot taken
// mid-mutation of an earlier one could restore mixed constants on failure.
let _syncQueue = Promise.resolve();
let _pendingRun = null;
function syncConstantsFromDB(dbInstance) {
  // Coalesce waiters: while a sync is queued-but-not-started, additional
  // callers share that pending run instead of enqueueing duplicates (N
  // concurrent readers trigger ONE refresh, not N serial DB reads). A caller
  // arriving while no run is pending still gets a run that starts after any
  // active sync — admin post-write callers always see their edit applied.
  if (_pendingRun) return _pendingRun;
  const run = _syncQueue.then(() => {
    _pendingRun = null;
    return _syncConstantsFromDBUnserialized(dbInstance);
  });
  _pendingRun = run;
  _syncQueue = run.catch(() => {});
  return run;
}

async function _syncConstantsFromDBUnserialized(dbInstance) {
  const db = dbInstance || require('../../models/db');
  _syncsInFlight += 1;
  let constantsSnapshot = null;
  let mistingProvenanceSnapshot = null;

  // The finally below is the ONLY decrement — early returns (missing table,
  // empty config) and throws all pass through it, so the counter can't leak.
  try {
    const hasTable = await db.schema.hasTable('pricing_config');
    if (!hasTable) return false;

    // Check for JSONB 'data' column (route-created schema)
    const rows = await db('pricing_config').select('config_key', 'data');
    if (!rows.length || rows[0].data === undefined) return false;

    const config = {};
    for (const row of rows) {
      if (row.data != null) {
        config[row.config_key] = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
      }
    }
    if (Object.keys(config).length === 0) return false;
    constantsSnapshot = snapshotPricingConstants();
    mistingProvenanceSnapshot = require('./mosquito-misting-config').snapshotMistingRefillProvenance();

    // ── Global ───────────────────────────────────────────────
    if (config.global_labor_rate?.value) constants.GLOBAL.LABOR_RATE = config.global_labor_rate.value;
    if (config.global_drive_time?.value) constants.GLOBAL.DRIVE_TIME = config.global_drive_time.value;
    if (config.global_admin_annual?.value) constants.GLOBAL.ADMIN_ANNUAL = config.global_admin_annual.value;
    if (config.global_margin_floor?.value) {
      constants.GLOBAL.MARGIN_FLOOR = config.global_margin_floor.value;
      constants.TREE_SHRUB.marginFloor = config.global_margin_floor.value;
    }
    if (config.global_margin_target_ts?.value) {
      // v4.6 semantics change: the value is now an admin-INCLUSIVE margin
      // target, not a direct-cost ratio. A pre-migration row (0.43, ratio
      // semantics) applied as a margin would silently misprice, so the
      // migration stamps `semantics` and the bridge only honors rows that
      // carry the marker; unstamped rows fall back to the constants default.
      const tsTarget = Number(config.global_margin_target_ts.value);
      const tsSemanticsOk = config.global_margin_target_ts.semantics === 'margin_admin_inclusive';
      if (tsSemanticsOk && tsTarget > 0 && tsTarget < 1) {
        constants.GLOBAL.MARGIN_TARGET_TS = tsTarget;
        constants.TREE_SHRUB.marginTarget = tsTarget;
      }
    }
    if (config.global_conditional_ceiling?.value) constants.GLOBAL.CONDITIONAL_CEILING = config.global_conditional_ceiling.value;

    // Lawn floor kill values: the constants object is mutated in place
    // across syncs, so EVERY sync restores the in-code DISARMED defaults
    // (owner ruling 2026-07-17) before the row merges. Without this,
    // removing a key (or the whole lawn_pricing_v2 row) after a temporary
    // live re-arm would leave stale enforcement clamping quotes until a
    // restart (codex P2 on #2827 — same trap as the pest
    // enforce_floor_post_discount flag below). Explicit DB values re-arm
    // via the deepMerge: programMinimumMonthly > 0 arms the program
    // minimum; useLawnCostFloor: true arms cost-floor selection plus the
    // post-discount and public-ladder margin-floor caps.
    constants.LAWN_PRICING_V2.programMinimumMonthly = 0;
    constants.LAWN_PRICING_V2.useLawnCostFloor = false;
    // The lawn minimum after discounts rebases to its in-code default (55)
    // the same way; an explicit DB value (0 disables) merges over it.
    constants.LAWN_PRICING_V2.minimumPerVisitAfterDiscount = 55;
    // Cadence frequency-discount arm switch rebases to its in-code default
    // (ON) — only an explicit false on the row (written by migrate:down of
    // 20260807120000) disarms the -4%/-8% runtime caps, and deleting the
    // key re-arms on the next sync rather than leaving a stale disarm
    // resident until restart (codex #3274 r3 P1).
    constants.LAWN_PRICING_V2.cadenceFreqDiscountArmed = true;
    // Same kill-value shape for the >20k edge-parity floor (migrate:down of
    // 20260808000000 writes false; deleting the key re-arms on next sync).
    constants.LAWN_PRICING_V2.edgeParityFloorArmed = true;
    // Same rebase rule for the bermuda-suppression knobs: the singleton is
    // mutated in place across syncs, so deleting the DB key (or the row)
    // after an admin edit must restore the in-code defaults on the next
    // sync, never leave the edited values resident until restart.
    constants.LAWN_PRICING_V2.bermudaSuppression = { perAppBase: 15, perAppPer1000Sqft: 2, cost: { ...constants.BERMUDA_SUPPRESSION_COST_DEFAULTS } };
    // Cost-plus list knobs rebase the same way; a row without the key keeps
    // the in-code defaults, a row with it deep-merges over them.
    constants.LAWN_PRICING_V2.costPlusList = JSON.parse(JSON.stringify(constants.LAWN_COST_PLUS_LIST_DEFAULTS));
    // Tier sellability rebases too: a row that drops tiers.<key> (or the
    // row itself) must restore the in-code default — standard hidden since
    // 2026-09-24 — never leave a temporary DB re-enable resident.
    for (const [tierKey, tier] of Object.entries(constants.LAWN_TIERS)) {
      tier.hidden = tierKey === 'standard';
    }
    if (config.lawn_pricing_v2) {
      deepMergePlainObject(constants.LAWN_PRICING_V2, config.lawn_pricing_v2);
      // Tier availability: the row's per-tier metadata drives which lawn
      // cadences are sellable without a deploy. hidden wins when present;
      // customerFacing is the older flag from the 2026-06-15 metadata
      // migration and is honored as its inverse. Unknown tier keys are
      // ignored (never invent a tier from config).
      const tierMeta = config.lawn_pricing_v2.tiers;
      if (tierMeta && typeof tierMeta === 'object' && !Array.isArray(tierMeta)) {
        for (const [tierKey, meta] of Object.entries(tierMeta)) {
          if (!constants.LAWN_TIERS[tierKey] || !meta || typeof meta !== 'object') continue;
          if (typeof meta.hidden === 'boolean') constants.LAWN_TIERS[tierKey].hidden = meta.hidden;
          else if (typeof meta.customerFacing === 'boolean') constants.LAWN_TIERS[tierKey].hidden = !meta.customerFacing;
        }
      }
    }

    // ── Estimate acceptance deposit (flat per service class) ──
    if (config.estimate_deposit) {
      const recurring = Number(config.estimate_deposit.recurringAmount);
      const oneTime = Number(config.estimate_deposit.oneTimeAmount);
      if (Number.isFinite(recurring) && recurring > 0) constants.DEPOSIT.recurringAmount = r(recurring);
      if (Number.isFinite(oneTime) && oneTime > 0) constants.DEPOSIT.oneTimeAmount = r(oneTime);
    }

    // ── Inspection credit (flat amount + creditable window) ──
    if (config.inspection_credit) {
      const amount = Number(config.inspection_credit.amount);
      const days = Number(config.inspection_credit.creditableWithinDays);
      // money() not r(): the credit is a customer-facing dollar promise and
      // must survive cents exactly as saved (same rule as the no-show fee).
      if (Number.isFinite(amount) && amount > 0) constants.INSPECTION_CREDIT.amount = money(amount);
      if (Number.isFinite(days) && days > 0) constants.INSPECTION_CREDIT.creditableWithinDays = Math.round(days);
    }

    // ── One-time card-on-file hold (no-show fee + cancel window) ──
    if (config.estimate_card_hold) {
      const fee = Number(config.estimate_card_hold.noShowFeeAmount);
      const windowHours = Number(config.estimate_card_hold.cancelWindowHours);
      // money() not r() (Codex #3164 P2): the admin route accepts
      // cent-denominated fees (e.g. $49.50) — whole-dollar rounding here
      // would disclose and charge a different amount than Pricing Logic
      // saved.
      if (Number.isFinite(fee) && fee > 0) constants.CARD_HOLD.noShowFeeAmount = money(fee);
      if (Number.isFinite(windowHours) && windowHours > 0) constants.CARD_HOLD.cancelWindowHours = Math.round(windowHours);
    }

    // ── Pest Control ─────────────────────────────────────────
    // Post-discount program-floor kill switch: the constants object is
    // mutated in place across syncs, so EVERY sync restores the in-code
    // default unless the DB carries an explicit boolean override. The
    // default is FALSE since the 2026-07-17 owner ruling ("forget all
    // floors") — an absent key (e.g. a route-created pest_base row) must
    // not re-arm floor-metadata stamping, which view/accept treats as an
    // enforceable snapshot. Explicit true in the DB re-arms reporting.
    constants.PEST.enforceFloorPostDiscount =
      typeof config.pest_base?.enforce_floor_post_discount === 'boolean'
        ? config.pest_base.enforce_floor_post_discount
        : false;
    if (config.pest_base) {
      for (const field of PEST_BASE_PRICE_ROW_FIELDS) {
        if (config.pest_base[field]) constants.PEST[field] = r(config.pest_base[field]);
      }
      // Initial Roach Knockdown sliding scale — DB shape mirrors the constants:
      //   { regular: [{sqft, price}, ...], german: [{sqft, price}, ...],
      //     regular_standalone: [{sqft, price}, ...] }
      // Stored as an object so the admin Pricing Logic panel can re-tune the
      // brackets per-species without redeploying. Replace whole-cloth (no
      // partial merge) — we want admin edits to be authoritative.
      if (config.pest_base.initial_roach && typeof config.pest_base.initial_roach === 'object') {
        const ir = config.pest_base.initial_roach;
        const next = { ...constants.PEST.pestInitialRoach };
        for (const species of ['regular', 'german', 'regular_standalone']) {
          if (Array.isArray(ir[species])) {
            next[species] = ir[species].map((b) => ({
              sqft: b.sqft === null || b.sqft === 'Infinity' ? Infinity : Number(b.sqft),
              price: money(b.price),
            }));
          }
        }
        // Customer-facing name + treatment-visit count per scale key. Rebased
        // on the PRISTINE in-code defaults every sync (not the mutated
        // runtime constants) and then overlaid with whatever the row carries,
        // so: a row written before this key existed keeps sane values, an
        // empty name or non-positive treatments never reaches the engine, and
        // a species the admin deletes from the row reverts to the code
        // default on this sync rather than after a restart.
        const display = JSON.parse(JSON.stringify(PEST_INITIAL_ROACH_DISPLAY_DEFAULTS));
        if (ir.display && typeof ir.display === 'object' && !Array.isArray(ir.display)) {
          for (const species of ['regular', 'german', 'regular_standalone']) {
            const d = ir.display[species];
            if (!d || typeof d !== 'object' || Array.isArray(d)) continue;
            const name = typeof d.name === 'string' && d.name.trim() ? d.name.trim() : null;
            const treatments = Number.isFinite(Number(d.treatments)) && Number(d.treatments) > 0
              ? Math.round(Number(d.treatments))
              : null;
            display[species] = {
              ...display[species],
              ...(name ? { name } : {}),
              ...(treatments ? { treatments } : {}),
            };
          }
        }
        next.display = display;
        constants.PEST.pestInitialRoach = next;
      }
    }
    // attached_garage is the one optional field of the pest rows (no row has
    // carried it). It rebases to its in-code value on EVERY sync, like the
    // flag above: a process that took a value from a row must not keep it
    // after the row loses the field, and then price differently from a
    // process that just started (standardPestPriceRowsAreComplete).
    constants.PEST.additionalAdjustments.attachedGarage = PEST_ATTACHED_GARAGE_DEFAULT;
    if (config.pest_features) {
      const adj = constants.PEST.additionalAdjustments;
      for (const { field, adjustment, read } of PEST_FEATURE_ROW_FIELDS) {
        const value = config.pest_features[field];
        if (value != null) adj[adjustment] = read(value);
      }
    }
    if (config.pest_footprint?.breakpoints) {
      constants.PEST.footprintBrackets = config.pest_footprint.breakpoints.map((bp) => Object.fromEntries(
        PEST_FOOTPRINT_BREAKPOINT_FIELDS.map(({ field, read }) => [field, read(bp[field])])));
    }
    if (config.pest_property_type) {
      for (const [type, val] of Object.entries(config.pest_property_type)) {
        if (constants.PROPERTY_TYPE_ADJ[type] !== undefined) {
          constants.PROPERTY_TYPE_ADJ[type] = val >= 0 ? r(val) : -r(Math.abs(val));
        }
      }
    }

    // ── Tree & Shrub ─────────────────────────────────────────
    // v4.7 knobs rebase to their NEUTRAL in-code defaults on EVERY sync —
    // same mutate-in-place trap as the lawn floor kill values above: after
    // a valid value loads, deleting its key (or writing an out-of-range
    // replacement) must reassert neutral on the next sync, not leave the
    // old value resident until restart with pods drifting apart. An
    // out-of-range value therefore degrades to NEUTRAL (fail-safe toward
    // "no adjustment"), never to whatever loaded before it.
    constants.TREE_SHRUB.densityFactors = { light: 1, moderate: 1, heavy: 1 };
    constants.TREE_SHRUB.routinePalmCareReserve = { perPalmAnnual: 0, minutesPerPalmVisit: 0, largePalmFactor: 1 };
    constants.TREE_SHRUB.callbackReservePerVisit = 0;
    constants.TREE_SHRUB.fallbackBedSqFt = constants.TREE_SHRUB_FALLBACK_BED_SQFT;
    if (config.ts_material_rates) {
      const rates = config.ts_material_rates;
      const model = constants.TREE_SHRUB.materialModel;
      // v4.6 material model keys. The legacy flat-rate keys ('4x_light' /
      // '6x_standard' $/sqft, plus retired 9x/12x) are ignored — a
      // pre-migration row simply leaves the constants defaults in place.
      if (model) {
        if (Number(rates.fixed) > 0) model.fixedAnnual = Number(rates.fixed);
        if (Number(rates.per_tree) > 0) model.perTreeAnnual = Number(rates.per_tree);
        if (Number(rates.per_sqft) > 0) model.perSqFtAnnual = Number(rates.per_sqft);
        if (Number(rates.light_factor) > 0 && Number(rates.light_factor) <= 1) {
          model.lightFactor = Number(rates.light_factor);
        }
        // Enhanced (9x) scales material UP from the Standard budget; a value
        // below 1 would price 9 visits on less product than 6, and anything
        // past 3x is a fat-finger, not a program.
        if (Number(rates.enhanced_factor) >= 1 && Number(rates.enhanced_factor) <= 3) {
          model.enhancedFactor = Number(rates.enhanced_factor);
        }
      }
      // v4.7 knobs (reprice lane 2026-08-08). All ship neutral in constants;
      // real values arrive via this row when the owner flips them. Bounds
      // are fat-finger guards, not calibration opinions.
      const density = constants.TREE_SHRUB.densityFactors;
      if (density) {
        for (const key of ['light', 'moderate', 'heavy']) {
          const val = Number(rates[`density_${key}`]);
          // 0.5–2x: outside that a density multiplier is a typo, not a
          // planting style.
          if (val >= 0.5 && val <= 2) density[key] = val;
        }
      }
      const reserve = constants.TREE_SHRUB.routinePalmCareReserve;
      if (reserve) {
        const perPalm = Number(rates.palm_per_palm_annual);
        // $0–200/palm/yr — the specialty injection ladder starts around
        // $35/palm per EVENT; a routine reserve above $200/yr means someone
        // typed a palm_injection price into the wrong box.
        if (perPalm >= 0 && perPalm <= 200) reserve.perPalmAnnual = perPalm;
        const perPalmMin = Number(rates.palm_minutes_per_visit);
        // 0–10 min/palm/visit; beyond that a 12-palm property books 2h of
        // palm time per visit.
        if (perPalmMin >= 0 && perPalmMin <= 10) reserve.minutesPerPalmVisit = perPalmMin;
        const largeFactor = Number(rates.palm_large_factor);
        // 1–5x: a large palm prices at least like a regular one, and past 5
        // regular palms' worth is a typo, not a canopy.
        if (largeFactor >= 1 && largeFactor <= 5) reserve.largePalmFactor = largeFactor;
      }
      // Bed size a quote with NO bed signal prices (owner ruling 2026-10-05:
      // 1,200). 100-20000 sqft: below 100 is not a landscape and past 20000
      // is a typo for a no-data guess. Out of range keeps the in-code default.
      const fallbackBed = Number(rates.fallback_bed_sqft);
      if (Number.isFinite(fallbackBed) && fallbackBed >= 100 && fallbackBed <= 20000) {
        constants.TREE_SHRUB.fallbackBedSqFt = fallbackBed;
      }
      const callbackReserve = Number(rates.callback_reserve_per_visit);
      if (callbackReserve >= 0 && callbackReserve <= 50) {
        constants.TREE_SHRUB.callbackReservePerVisit = callbackReserve;
      }
    }
    if (config.ts_monthly_floors) {
      for (const [tier, val] of Object.entries(config.ts_monthly_floors)) {
        if (constants.TREE_SHRUB.tiers[tier]) constants.TREE_SHRUB.tiers[tier].monthlyFloor = r(val);
      }
    }

    // ── Palm Injection ───────────────────────────────────────
    if (config.palm_pricing) {
      const p = config.palm_pricing;
      const tt = constants.PALM.treatments || constants.PALM.treatmentTypes;
      const setTier = (treatment, size, value) => {
        const tier = treatment?.tiers?.find(t => t.size === size);
        if (tier && value != null) tier.pricePerPalm = r(value);
      };
      if (p.nutrition != null) tt.nutrition.pricePerPalm = r(p.nutrition);
      if (p.nutrition_default_apps_per_year != null) {
        const apps = Number(p.nutrition_default_apps_per_year);
        if (Number.isFinite(apps) && apps > 0) tt.nutrition.defaultAppsPerYear = apps;
      }
      if (Array.isArray(p.nutrition_allowed_apps_per_year)) {
        const allowed = p.nutrition_allowed_apps_per_year
          .map(Number)
          .filter(v => Number.isFinite(v) && v > 0);
        if (allowed.length) tt.nutrition.allowedAppsPerYear = allowed;
      }
      setTier(tt.insecticide, 'small', p.insecticide_small ?? p.preventive_insecticide_small);
      setTier(tt.insecticide, 'medium', p.insecticide_medium ?? p.preventive_insecticide_medium);
      setTier(tt.insecticide, 'large', p.insecticide_large ?? p.preventive_insecticide_large);
      // Legacy combo_* DB keys are ignored now that Nutrition + Insecticide combo is retired.
      if (p.fungal_floor != null) tt.fungal.floorPerPalm = r(p.fungal_floor);
      if (p.lethal_bronzing_floor) tt.lethalBronzing.floorPerPalm = r(p.lethal_bronzing_floor);
      if (p.tree_age_floor) {
        tt.treeAge.floorPerPalm = r(p.tree_age_floor);
        const firstTier = tt.treeAge.tiers?.find(t => t.dbhMax === 10);
        if (firstTier) firstTier.pricePerPalm = r(p.tree_age_floor);
      }
      if (p.min_per_visit != null) {
        const min = Number(p.min_per_visit);
        if (Number.isFinite(min) && min > 0) constants.PALM.minPerVisit = r(min);
      }
      syncPalmV2Config(constants.PALM, p);
      if (p.flat_credit_per_palm != null) {
        const credit = Number(p.flat_credit_per_palm);
        if (Number.isFinite(credit) && credit >= 0) constants.PALM.flatCreditPerPalm = credit;
      }
      if (p.flat_credit_min_tier && constants.WAVEGUARD.tiers[p.flat_credit_min_tier]) {
        constants.PALM.flatCreditMinTier = p.flat_credit_min_tier;
      }
      if (typeof p.tier_qualifier === 'boolean') constants.PALM.tierQualifier = p.tier_qualifier;
      if (typeof p.exclude_from_pct_discount === 'boolean') constants.PALM.excludeFromPctDiscount = p.exclude_from_pct_discount;
    }

    // ── Termite ──────────────────────────────────────────────
    // The station/cartridge cost basis and the catalog-link switch mutate in
    // place across syncs (the catalog link below writes over them), so
    // EVERY sync restores the in-code defaults before the row (if any) is
    // applied — a removed key or a link turned off must fall back to the
    // default, not to the last catalog value (same pattern as the pre-slab
    // link switch). The sanity band then anchors on the config value.
    resetTermiteCostBasisDefaults();
    if (config.termite_install) {
      const t = config.termite_install;
      setNumber(constants.TERMITE, 'installMultiplier', t.multiplier ?? t.install_multiplier, Number);
      // station_spacing_ft is RETIRED (owner 2026-07-28): spacing is
      // per-system LABEL truth (Trelona 15 ft, Advance 10 — systems[].spacingFt
      // in constants), so every normalized system bypasses the global
      // fallback and syncing this key would change nothing while the admin
      // UI reported success. The admin PUT strips the key on save
      // (normalizeIncomingConfigData) for the same reason.
      setNumber(constants.TERMITE, 'minStations', t.min_stations ?? t.minStations, Number);
      setNumber(constants.TERMITE.systems.advance, 'stationCost', t.advance_bait ?? t.advance_station_cost, Number);
      setNumber(constants.TERMITE.systems.trelona, 'stationCost', t.trelona_bait ?? t.trelona_station_cost, Number);
      const laborPerStation = t.labor_per_station ?? t.labor_material_per_station;
      if (laborPerStation != null) {
        constants.TERMITE.systems.advance.laborMaterial = Number(laborPerStation);
        constants.TERMITE.systems.trelona.laborMaterial = Number(laborPerStation);
      }
      if (t.misc_per_station != null) {
        constants.TERMITE.systems.advance.misc = Number(t.misc_per_station);
        constants.TERMITE.systems.trelona.misc = Number(t.misc_per_station);
      }
      setBoolean(constants.TERMITE, 'linkStationCostsToCatalog', t.link_station_costs_to_catalog ?? t.linkStationCostsToCatalog);
      const cartridges = constants.TERMITE.cartridges;
      if (cartridges) {
        // Report-only cost inputs (plan 2026-09-03 §A1) — none of these
        // change a price; they feed the termite line's costs block.
        setNumber(cartridges, 'cartridgeCost', t.cartridge_cost ?? t.cartridgeCost, Number);
        setNumber(cartridges, 'cartridgesPerStation', t.cartridges_per_station ?? t.cartridgesPerStation, Number);
        setNumber(cartridges, 'replacementRate', t.cartridge_replacement_rate ?? t.cartridgeReplacementRate, Number);
        setNumber(cartridges, 'followUpVisitReserve', t.follow_up_visit_reserve ?? t.followUpVisitReserve, Number);
      }
    }
    if (config.termite_monitoring) {
      const tm = config.termite_monitoring;
      // Bracketed shape (owner 2026-07-28): base_monthly + step_monthly per
      // bracket_stations. The legacy flat keys (basic/premier) are IGNORED —
      // they priced a retired model, and honoring `basic` as a bracket base
      // would silently double the small-home rate ($35 vs $19). The
      // migration rewrites the prod row to the new shape; an un-migrated
      // row simply leaves the in-code bracket defaults in force.
      // WHOLE dollars (matches the admin validator): the engine's annual is
      // whole-dollar by design, so cents here would make monthly x 12 /
      // monthly x 3 disagree across server, client fallback, and persisted
      // payloads. A legacy/hand-edited cent row rounds rather than desyncs.
      if (isPositiveNumber(Number(tm.base_monthly))) {
        constants.TERMITE.monitoring.baseMonthly = Math.round(money(Number(tm.base_monthly)));
      }
      if (isNonNegativeNumber(Number(tm.step_monthly))) {
        constants.TERMITE.monitoring.stepMonthly = Math.round(money(Number(tm.step_monthly)));
      }
      if (isPositiveNumber(Number(tm.bracket_stations))) {
        constants.TERMITE.monitoring.bracketStations = Math.round(Number(tm.bracket_stations));
      }
    }
    if (config.termite_bond) {
      const tb = config.termite_bond;
      // Belt-and-suspenders with the admin route's termite_bond validation:
      // only strictly-positive finite rates overwrite the runtime constants —
      // a legacy/hand-edited row can never sync a negative or NaN warranty
      // price (codex #2915 r2). CENT precision, not the whole-dollar r()
      // helper (pre-push P0): the validator accepts cents, so $54.50 must
      // quote and bill $54.50 — never a silently-rounded $55.
      const bondRate = (v) => (Number.isFinite(Number(v)) && Number(v) > 0
        ? Math.round(Number(v) * 100) / 100
        : null);
      const tb1 = bondRate(tb.term_1yr);
      const tb5 = bondRate(tb.term_5yr);
      const tb10 = bondRate(tb.term_10yr);
      if (tb1) constants.TERMITE.bond['1yr'].quarterly = tb1;
      if (tb5) constants.TERMITE.bond['5yr'].quarterly = tb5;
      if (tb10) constants.TERMITE.bond['10yr'].quarterly = tb10;
    }
    // Annual protection plan (ruling A-1 = P1). Reset to the in-code
    // defaults every sync, then apply the row — a removed key falls back to
    // the default, never a stale prior value (pre-slab pattern).
    resetTermiteAnnualPlanDefaults();
    if (config.termite_annual_plan) {
      const ap = config.termite_annual_plan;
      const plan = constants.TERMITE.annualPlan;
      setNumber(plan, 'setupPerStation', ap.setup_per_station ?? ap.setupPerStation, money);
      setNumber(plan, 'annualBase', ap.annual_base ?? ap.annualBase, money);
      // A ZERO step is a valid shape (flat annual fee regardless of station
      // count — the admin validator allows it); only a negative or
      // non-finite step is refused and falls back to the default.
      const step = readFiniteNumber(ap.annual_step ?? ap.annualStep);
      if (step !== undefined && step >= 0) plan.annualStep = money(step);
      const bracket = Number(ap.bracket_stations ?? ap.bracketStations);
      if (Number.isInteger(bracket) && bracket > 0) plan.bracketStations = bracket;
      const floor = Number(ap.bracket_floor ?? ap.bracketFloor);
      if (Number.isInteger(floor) && floor >= 0) plan.bracketFloor = floor;
    }
    if (config.termite_rental) {
      // Amortization horizon for the station-rental uplift. Same posture as
      // the bond rates: only a strictly-positive finite value overwrites the
      // runtime constant, so a hand-edited row can never sync a zero (which
      // would divide the install price by nothing) or a negative (which would
      // pay the customer to rent). Whole quarters — a fractional horizon has
      // no business meaning and would only add rounding noise to the uplift.
      const quarters = Number(config.termite_rental.recovery_quarters
        ?? config.termite_rental.recoveryQuarters);
      if (Number.isFinite(quarters) && quarters > 0) {
        constants.TERMITE.rental.recoveryQuarters = Math.round(quarters);
      }
    }

    // ── Rodent ───────────────────────────────────────────────
    // Bait stations (footprint brackets, per quarterly visit — owner
    // directive 2026-08-29). The retired knobs' rows (rodent_monthly,
    // rodent_setup_fee, rodent_post_exclusion) are deliberately NOT read:
    // their constants no longer exist, and migration 20260829000040 retires
    // the rows themselves.
    // Rebase to the pristine ladder BEFORE applying the optional row
    // (codex #3591 r54 P1) — every snapshot starts from code defaults, so a
    // deleted/invalidated DB row cannot pin stale values in this process
    // while a fresh pod prices from defaults.
    constants.RODENT.baitBrackets = JSON.parse(JSON.stringify(RODENT_BRACKET_DEFAULTS.baitBrackets));
    constants.RODENT.baitBracketExtension = JSON.parse(JSON.stringify(RODENT_BRACKET_DEFAULTS.baitBracketExtension));
    constants.RODENT.baitVisitsPerYear = RODENT_BRACKET_DEFAULTS.baitVisitsPerYear;
    constants.RODENT.baitSetupFee = RODENT_BRACKET_DEFAULTS.baitSetupFee;
    if (config.rodent_bait_brackets) {
      const rb = config.rodent_bait_brackets;
      if (Array.isArray(rb.brackets) && rb.brackets.length > 0) {
        // Cents-preserving (codex #3591 r9 P2): the admin card shows the
        // exact saved figure, so the runtime must price the same cents —
        // r() rounds to whole dollars and would quote $90 for a saved $89.50.
        const parsed = rb.brackets
          .map((b) => ({
            maxSqFt: Number(b.max_sq_ft ?? b.maxSqFt),
            stations: Number(b.stations),
            perVisit: Math.round(Number(b.per_visit ?? b.perVisit) * 100) / 100,
          }))
          .filter((b) => Number.isFinite(b.maxSqFt) && b.maxSqFt > 0
            && Number.isFinite(b.stations) && b.stations > 0
            && Number.isFinite(b.perVisit) && b.perVisit > 0)
          .sort((a, b) => a.maxSqFt - b.maxSqFt);
        if (parsed.length > 0) constants.RODENT.baitBrackets = parsed;
      }
      if (rb.extension) {
        const ext = rb.extension;
        if (Number(ext.per_sq_ft ?? ext.perSqFt) > 0) {
          constants.RODENT.baitBracketExtension.perSqFt = Number(ext.per_sq_ft ?? ext.perSqFt);
        }
        // Zero is a VALID increment (price grows past the top bracket while
        // the station allowance stays flat) and the admin validator accepts
        // it — the sync must honor it, not silently keep the old value
        // (codex #3591 r5 P2).
        const stationsPerStep = Number(ext.stations_per_step ?? ext.stationsPerStep);
        if (Number.isInteger(stationsPerStep) && stationsPerStep >= 0) {
          constants.RODENT.baitBracketExtension.stationsPerStep = stationsPerStep;
        }
        if (Number(ext.per_visit_per_step ?? ext.perVisitPerStep) > 0) {
          constants.RODENT.baitBracketExtension.perVisitPerStep = Math.round(Number(ext.per_visit_per_step ?? ext.perVisitPerStep) * 100) / 100;
        }
      }
      // Quarterly is an INVARIANT, not a knob (codex #3591 r45 P2): customer
      // copy and follow-up seeding are hard-quarterly (admin PUT enforces
      // exactly 4), so a seeded/imported row with any other cadence must not
      // reach the pricer — it would charge for N applications while
      // describing and scheduling four.
      const rbVisits = Number(rb.visits_per_year);
      if (rbVisits === 4) {
        constants.RODENT.baitVisitsPerYear = 4;
      } else if (rbVisits > 0) {
        console.warn(`[db-bridge] rodent_bait_brackets.visits_per_year=${rbVisits} rejected — the bait program is quarterly by invariant (4); keeping ${constants.RODENT.baitVisitsPerYear}`);
      }
    }
    // One-time setup fee for non-WaveGuard members (owner 2026-08-29: $99;
    // migration 20260829000040 rewrites the legacy $199 row). A zero/absent
    // value disables the fee entirely. Negative values never reach the
    // runtime (codex #3591 r9 P2 — the engine drops a non-positive setup
    // row, so a negative sync would silently disable the required charge);
    // the admin validator rejects them up front, this is the belt.
    if (config.rodent_setup_fee?.value != null) {
      const setupFee = Number(config.rodent_setup_fee.value);
      if (Number.isFinite(setupFee) && setupFee >= 0) {
        constants.RODENT.baitSetupFee = Math.round(setupFee * 100) / 100;
      }
    }

    // Inspection
    if (config.rodent_inspection) {
      const i = config.rodent_inspection;
      if (i.fee != null) constants.RODENT.inspection.fee = r(i.fee);
      if (i.creditable_within_days != null) constants.RODENT.inspection.creditableWithinDays = Number(i.creditable_within_days);
      if (i.waive_if_approved_total_over != null) constants.RODENT.inspection.waiveIfApprovedTotalOver = r(i.waive_if_approved_total_over);
    }

    // Trapping (new structure)
    if (config.rodent_trapping) {
      const t = config.rodent_trapping;
      // standard_price is NOT overlaid: the flat $350 Standard plan is fixed
      // by directive (owner 2026-08-26) and is the single dollar authority for
      // the engine, the catalog row (20260826000005), and the client mirror —
      // a DB-editable copy left three prices to drift (codex #3521).
      // unlimited_price / upgrade_to_unlimited_price / unlimited_floor are
      // retired (Standard is the only plan, owner 2026-08-26) — stale rows
      // may still carry them; they are deliberately not mapped.
      if (t.included_followups != null) {
        constants.RODENT.trapping.includedFollowUps =
          String(t.included_followups).toLowerCase() === 'unlimited'
            ? 'unlimited'
            : Number(t.included_followups);
      }
      // additional_followup_rate is deliberately not mapped: the $95 extra
      // check (owner ruling 2026-09-26) is billed by the office-booked
      // "Rodent Trap Check - Additional" catalog row, whose base_price is
      // the booking authority. additionalCheckPrice (customer copy) is
      // overlaid from that row below, so copy and invoice never drift.
      if (t.emergency_multiplier != null) constants.RODENT.trapping.emergencyMultiplier = Number(t.emergency_multiplier);
      if (t.emergency_minimum_surcharge != null) constants.RODENT.trapping.emergencyMinimumSurcharge = r(t.emergency_minimum_surcharge);
      // home_size_adjustments / lot_adjustments / pressure_adjustments are deliberately not read: the flat $350
      // Standard price has no size, lot or pressure bands (migration 20260826000001 removed them from the row).
    }

    if (config.rodent_trap_only_retainer) {
      const ret = config.rodent_trap_only_retainer;
      if (ret.setup_fee != null) constants.RODENT.trapOnlyRetainer.setupFee = r(ret.setup_fee);
      if (ret.extra_callback_rate != null) constants.RODENT.trapOnlyRetainer.extraCallbackRate = r(ret.extra_callback_rate);
      if (ret.plans && typeof ret.plans === 'object') {
        for (const [key, plan] of Object.entries(ret.plans)) {
          if (!constants.RODENT.trapOnlyRetainer.plans[key] || !plan) continue;
          if (plan.annual_price != null) constants.RODENT.trapOnlyRetainer.plans[key].annualPrice = r(plan.annual_price);
          if (plan.monthly_price != null) constants.RODENT.trapOnlyRetainer.plans[key].monthlyPrice = r(plan.monthly_price);
          if (plan.scheduled_visits_included != null) {
            constants.RODENT.trapOnlyRetainer.plans[key].scheduledVisitsIncluded = Number(plan.scheduled_visits_included);
          }
          if (plan.response_callbacks_included != null) {
            constants.RODENT.trapOnlyRetainer.plans[key].responseCallbacksIncluded = Number(plan.response_callbacks_included);
          }
        }
      }
    }

    if (config.rodent_wire_mesh?.substrates) {
      for (const [key, value] of Object.entries(config.rodent_wire_mesh.substrates)) {
        if (!constants.RODENT.wireMesh.substrates[key] || !value) continue;
        if (value.rate_per_linear_foot != null) {
          constants.RODENT.wireMesh.substrates[key].ratePerLinearFoot = r(value.rate_per_linear_foot);
        }
        if (value.minimum != null) constants.RODENT.wireMesh.substrates[key].minimum = r(value.minimum);
        if (typeof value.custom_quote_recommended === 'boolean') {
          constants.RODENT.wireMesh.substrates[key].customQuoteRecommended = value.custom_quote_recommended;
        }
      }
    }

    if (config.rodent_bird_boxes) {
      const bb = config.rodent_bird_boxes;
      for (const key of Object.keys(constants.RODENT.birdBoxes)) {
        if (bb[key] != null) constants.RODENT.birdBoxes[key] = r(bb[key]);
      }
    }

    // Sanitation (light / standard / heavy)
    if (config.rodent_sanitation) {
      const sa = config.rodent_sanitation;
      ['light', 'standard', 'heavy'].forEach(tier => {
        if (sa[tier]) {
          const t = sa[tier];
          if (t.base !== undefined) constants.RODENT.sanitation[tier].base = r(t.base);
          if (t.floor !== undefined) constants.RODENT.sanitation[tier].floor = r(t.floor);
          if (t.included_sqft !== undefined) constants.RODENT.sanitation[tier].includedSqFt = Number(t.included_sqft);
          if (t.additional_per_sqft !== undefined) constants.RODENT.sanitation[tier].additionalPerSqFt = Number(t.additional_per_sqft);
          if (t.included_debris_cuft !== undefined) constants.RODENT.sanitation[tier].includedDebrisCuFt = Number(t.included_debris_cuft);
          if (t.additional_debris_per_cuft !== undefined) constants.RODENT.sanitation[tier].additionalDebrisPerCuFt = r(t.additional_debris_per_cuft);
        }
      });
      if (sa.heavy) {
        if (sa.heavy.crawlspace_multiplier !== undefined) constants.RODENT.sanitation.heavy.crawlspaceMultiplier = Number(sa.heavy.crawlspace_multiplier);
        if (sa.heavy.tight_access_multiplier !== undefined) constants.RODENT.sanitation.heavy.tightAccessMultiplier = Number(sa.heavy.tight_access_multiplier);
      }
    }

    // Dead Rodent Removal & Odor Treatment: four prices and two durations. The
    // whole row or nothing (a malformed row leaves the code defaults; the
    // constants were already restored to the defaults at the start of this sync).
    for (const tier of ['reachable', 'attic']) {
      Object.assign(constants.RODENT.deadAnimalRemoval[tier], DEAD_ANIMAL_REMOVAL_DEFAULTS[tier]);
    }
    if (config.rodent_dead_animal_removal) {
      const applied = require('./dead-animal-removal-config')
        .applyDeadAnimalRemovalConfig(config.rodent_dead_animal_removal, constants.RODENT.deadAnimalRemoval);
      if (!applied) {
        console.warn('[pricing-engine] rodent_dead_animal_removal row ignored (malformed); code defaults stand');
      }
    }

    // Bundle discounts
    if (config.rodent_bundles) {
      const b = config.rodent_bundles;
      if (b.trap_exclusion) {
        if (b.trap_exclusion.discount != null) constants.RODENT.bundles.trapExclusion.discount = Number(b.trap_exclusion.discount);
        if (b.trap_exclusion.floor != null) constants.RODENT.bundles.trapExclusion.floor = r(b.trap_exclusion.floor);
      }
      if (b.trap_sanitation) {
        if (b.trap_sanitation.discount != null) constants.RODENT.bundles.trapSanitation.discount = Number(b.trap_sanitation.discount);
        if (b.trap_sanitation.floor != null) constants.RODENT.bundles.trapSanitation.floor = r(b.trap_sanitation.floor);
      }
      if (b.full_remediation) {
        if (b.full_remediation.discount != null) constants.RODENT.bundles.fullRemediation.discount = Number(b.full_remediation.discount);
        if (b.full_remediation.floors) {
          for (const tier of ['light', 'standard', 'heavy']) {
            if (b.full_remediation.floors[tier] != null) {
              constants.RODENT.bundles.fullRemediation.floors[tier] = r(b.full_remediation.floors[tier]);
            }
          }
        }
      }
    }

    // Guarantee tiers
    if (config.rodent_guarantee) {
      const g = config.rodent_guarantee;
      if (g.standard != null) constants.RODENT.guarantee.standard = r(g.standard);
      if (g.complex != null) constants.RODENT.guarantee.complex = r(g.complex);
      if (g.estate != null) constants.RODENT.guarantee.estate = r(g.estate);
      if (Array.isArray(g.eligibility_requires)) {
        // Drop retired flags (sanitation, owner ruling 2026-11-23) so an old stored list cannot re-impose them.
        const retired = new Set(constants.RODENT.guarantee.retiredEligibilityFlags || []);
        constants.RODENT.guarantee.eligibilityRequires = g.eligibility_requires.map(String).filter((f) => !retired.has(f));
      }
    }

    // Rebase the qualification/exclusion policy to code defaults BEFORE the
    // optional row applies (codex #3591 r56 P1) — a removed rodent_waveguard
    // row must return this pod to the same posture a fresh pod boots with,
    // in BOTH the RODENT flags and the WAVEGUARD maps.
    constants.RODENT.tierQualifier = RODENT_BRACKET_DEFAULTS.tierQualifier;
    constants.RODENT.excludeFromPctDiscount = RODENT_BRACKET_DEFAULTS.excludeFromPctDiscount;
    {
      const defaultQualifies = RODENT_BRACKET_DEFAULTS.tierQualifier;
      const qi = constants.WAVEGUARD.qualifyingServices.indexOf('rodent_bait');
      if (defaultQualifies && qi === -1) constants.WAVEGUARD.qualifyingServices.push('rodent_bait');
      if (!defaultQualifies && qi !== -1) constants.WAVEGUARD.qualifyingServices.splice(qi, 1);
      if (RODENT_BRACKET_DEFAULTS.excludeFromPctDiscount) {
        constants.WAVEGUARD.excludedFromPercentDiscount.rodent_bait = true;
      } else {
        delete constants.WAVEGUARD.excludedFromPercentDiscount.rodent_bait;
      }
    }
    if (config.rodent_waveguard || config.rodent_rules) {
      const rw = config.rodent_waveguard || config.rodent_rules;
      // The RODENT flags and the WAVEGUARD maps must move TOGETHER — the
      // discount engine reads BOTH (serviceExcludedFromPercentDiscount reads
      // the map, lineFlagsBlockPercentDiscount reads the line-stamped flag).
      // Before 2026-08-29 only the RODENT flags synced, so flipping the admin
      // toggle silently changed nothing (the hard-coded map still excluded).
      if (typeof rw.tier_qualifier === 'boolean') {
        constants.RODENT.tierQualifier = rw.tier_qualifier;
        const idx = constants.WAVEGUARD.qualifyingServices.indexOf('rodent_bait');
        if (rw.tier_qualifier && idx === -1) constants.WAVEGUARD.qualifyingServices.push('rodent_bait');
        if (!rw.tier_qualifier && idx !== -1) constants.WAVEGUARD.qualifyingServices.splice(idx, 1);
      }
      if (typeof rw.exclude_from_pct_discount === 'boolean') {
        constants.RODENT.excludeFromPctDiscount = rw.exclude_from_pct_discount;
        if (rw.exclude_from_pct_discount) {
          constants.WAVEGUARD.excludedFromPercentDiscount.rodent_bait = true;
        } else {
          delete constants.WAVEGUARD.excludedFromPercentDiscount.rodent_bait;
        }
      }
      if (rw.setup_credit != null) constants.RODENT.setupCredit = r(rw.setup_credit);
    }

    // ── WaveGuard ────────────────────────────────────────────
    if (config.waveguard_tiers) {
      for (const [tier, val] of Object.entries(config.waveguard_tiers)) {
        if (constants.WAVEGUARD.tiers[tier]) {
          for (const { field, key } of WAVEGUARD_TIER_ROW_FIELDS) {
            if (val[field] !== undefined) constants.WAVEGUARD.tiers[tier][key] = val[field];
          }
        }
      }
    }

    // ── Mosquito ─────────────────────────────────────────────
    // Admin edits in the Pricing Logic Mosquito tab are authoritative. Legacy
    // rows used metal-tier keys; current rows use program keys.
    if (config.mosquito_base_prices) {
      const next = { ...constants.MOSQUITO.basePrices };
      for (const [lot, tierMap] of Object.entries(config.mosquito_base_prices)) {
        if (tierMap && typeof tierMap === 'object' && constants.MOSQUITO.basePrices[lot]) {
          const legacyProgramPrice = tierMap.silver ?? tierMap.monthly ?? tierMap.bronze;
          next[lot] = [
            r(Number(tierMap.seasonal9 ?? tierMap.seasonal ?? legacyProgramPrice ?? constants.MOSQUITO.basePrices[lot][0])),
            r(Number(tierMap.monthly12 ?? tierMap.monthly ?? legacyProgramPrice ?? constants.MOSQUITO.basePrices[lot][1])),
          ];
        }
      }
      constants.MOSQUITO.basePrices = next;
    }
    if (config.mosquito_visits) {
      if (config.mosquito_visits.seasonal9 != null || config.mosquito_visits.seasonal != null) {
        constants.MOSQUITO.tierVisits.seasonal9 = Number(config.mosquito_visits.seasonal9 ?? config.mosquito_visits.seasonal);
      }
      if (config.mosquito_visits.monthly12 != null || config.mosquito_visits.monthly != null) {
        constants.MOSQUITO.tierVisits.monthly12 = Number(config.mosquito_visits.monthly12 ?? config.mosquito_visits.monthly);
      }
    }
    if (config.mosquito_lot_sizes) {
      // MOSQUITO.lotCategories brackets TREATABLE sf (footprint + hardscape
      // already subtracted), but the original April 2026 seed stored GROSS lot
      // acreage (1/4 acre = 10889 ... 1 acre = 43559). Applying those widens
      // every bracket ~36% and drops most homes a bracket. Migration
      // 20260724130000 rewrote the row to treatable-sf values, so this guard is
      // inert on any migrated DB — it stays only to protect a DB that somehow
      // still carries the acreage seed. `validatePestPricingConfig` cannot
      // catch it: the acreage values are ascending and finite, so they pass.
      const smallMax = Number(config.mosquito_lot_sizes.SMALL?.maxSqFt ?? config.mosquito_lot_sizes.SMALL?.max_sqft);
      const halfMax = Number(config.mosquito_lot_sizes.HALF?.maxSqFt ?? config.mosquito_lot_sizes.HALF?.max_sqft);
      const isLegacyGrossLotSeed = smallMax === 10889 && halfMax === 43559;
      if (isLegacyGrossLotSeed) {
        // Kill-value pattern: reject the row AND reassert the in-code brackets.
        // Skipping the assignment would leave thresholds from an earlier sync
        // live on this mutable singleton — the admin PUT re-runs this sync, so a
        // save of the legacy seed would otherwise keep quoting the previous
        // custom brackets until the process restarted.
        constants.MOSQUITO.lotCategories = MOSQUITO_DEFAULT_LOT_CATEGORIES.map(c => ({ ...c }));
      } else {
        const next = MOSQUITO_DEFAULT_LOT_CATEGORIES.map(c => ({ ...c }));
        for (const c of next) {
          const cfg = config.mosquito_lot_sizes[c.key];
          const maxSqFt = cfg?.maxSqFt ?? cfg?.max_sqft;
          if (maxSqFt != null) c.maxSqFt = Number(maxSqFt) >= 999999 ? Infinity : Number(maxSqFt);
        }
        constants.MOSQUITO.lotCategories = next;
      }
    }
    if (config.mosquito_pressure) {
      const p = config.mosquito_pressure;
      const pf = constants.MOSQUITO.pressureFactors;
      // DB uses snake_case `near_water`; engine uses camelCase `nearWater`.
      // All other keys are snake_case in both places.
      const KEY_MAP = { near_water: 'nearWater' };
      for (const [k, v] of Object.entries(p)) {
        if (k === 'cap') continue;
        const target = KEY_MAP[k] || k;
        if (target in pf && typeof v === 'number') pf[target] = v;
      }
      if (typeof p.cap === 'number') constants.MOSQUITO.pressureCap = p.cap;
    }
    if (config.onetime_mosquito) {
      const next = { ...constants.ONE_TIME.mosquito };
      const legacyMap = {
        QUARTER: 'STANDARD',
        THIRD: 'LARGE',
        HALF: 'XL',
        ACRE: 'ACRE_CLASS',
      };
      for (const bucket of ['SMALL', 'STANDARD', 'LARGE', 'XL', 'ESTATE', 'ACRE_CLASS', 'OVER_ACRE']) {
        const legacyKey = Object.entries(legacyMap).find(([, mapped]) => mapped === bucket)?.[0];
        const raw = config.onetime_mosquito[bucket] ?? (legacyKey ? config.onetime_mosquito[legacyKey] : undefined);
        if (raw != null) next[bucket] = r(Number(raw));
      }
      if (config.onetime_mosquito.overAcreIncrementSqFt != null) {
        next.overAcreIncrementSqFt = Number(config.onetime_mosquito.overAcreIncrementSqFt);
      }
      if (config.onetime_mosquito.overAcreIncrementPrice != null) {
        next.overAcreIncrementPrice = r(Number(config.onetime_mosquito.overAcreIncrementPrice));
      }
      if (config.onetime_mosquito.stationAddOn != null) {
        next.stationAddOn = r(Number(config.onetime_mosquito.stationAddOn));
      }
      if (config.onetime_mosquito.dunkAddOn != null) {
        next.dunkAddOn = r(Number(config.onetime_mosquito.dunkAddOn));
      }
      // List minimum after the recurring-customer perk (owner 2026-10-25);
      // 0 turns it off. A row without the key keeps the in-code default.
      if (config.onetime_mosquito.floor != null) {
        next.floor = r(Number(config.onetime_mosquito.floor));
      }
      constants.ONE_TIME.mosquito = next;
    }

    // Area add-on treatments (pricing_config `area_addon_pricing`): rebased onto the in-code defaults on EVERY sync, then the
    // row applied only when the whole row is valid. A deleted or malformed row leaves the defaults (never the previous edit,
    // never half a row); the label-bound fields (yearly limits, grass, product) are not in the row's reach.
    require('./area-addon-config').syncAreaAddOnPricingConfig(config.area_addon_pricing, constants.AREA_ADDONS);

    // Mosquito misting system (pricing_config `mosquito_misting_pricing`): same rebase-then-apply posture; labels and the
    // nozzle/riser/refill bounds are code-owned and no row reaches them.
    require('./mosquito-misting-config').syncMosquitoMistingPricingConfig(config.mosquito_misting_pricing, constants.MOSQUITO_MISTING);

    // ── One-Time / Specialty ─────────────────────────────────
    if (config.onetime_urgency) {
      if (config.onetime_urgency.soon) constants.URGENCY.SOON.standard = config.onetime_urgency.soon;
      if (config.onetime_urgency.soon_after_hours) constants.URGENCY.SOON.afterHours = config.onetime_urgency.soon_after_hours;
      if (config.onetime_urgency.urgent) constants.URGENCY.URGENT.standard = config.onetime_urgency.urgent;
      if (config.onetime_urgency.urgent_after_hours) constants.URGENCY.URGENT.afterHours = config.onetime_urgency.urgent_after_hours;
    }
    if (config.onetime_recurring_discount) {
      if (config.onetime_recurring_discount.discount != null) {
        constants.WAVEGUARD.recurringCustomerOneTimePerk = Number(config.onetime_recurring_discount.discount);
      } else if (config.onetime_recurring_discount.multiplier != null) {
        constants.WAVEGUARD.recurringCustomerOneTimePerk = 1 - Number(config.onetime_recurring_discount.multiplier);
      }
    }
    if (config.onetime_pest) {
      const ot = config.onetime_pest;
      if (ot.floor != null) constants.ONE_TIME.pest.floor = r(Number(ot.floor));
      // one-time = quarterlyPerApp × multiplier. Only read the `multiplier` key.
      // Legacy keys (`premium_multiplier` 1.2, `setup_equivalent`) are obsolete
      // and intentionally ignored — their values are incompatible with the pure
      // multiple (1.2 would fail the >= 2 guard). The companion migration writes
      // `multiplier` to every row before this code runs, so un-migrated rows
      // only occur transiently and safely fall back to the code default.
      if (ot.multiplier != null) {
        constants.ONE_TIME.pest.multiplier = Number(ot.multiplier);
      }
    }
    if (config.onetime_lawn) {
      const ot = config.onetime_lawn;
      if (ot.floor != null) constants.ONE_TIME.lawn.floor = r(Number(ot.floor));
      if (ot.fungicide_floor != null) constants.ONE_TIME.lawn.fungicideFloor = r(Number(ot.fungicide_floor));
      if (ot.recurringPerAppMultiplier != null || ot.markup_multiplier != null) {
        constants.ONE_TIME.lawn.oneTimeMultiplier = Number(ot.recurringPerAppMultiplier ?? ot.markup_multiplier);
      }
      if (ot.treatment_multipliers && typeof ot.treatment_multipliers === 'object') {
        constants.ONE_TIME.lawn.treatmentMultipliers = {
          ...constants.ONE_TIME.lawn.treatmentMultipliers,
          ...ot.treatment_multipliers,
        };
      }
      if (ot.fert_mult != null) constants.ONE_TIME.lawn.treatmentMultipliers.fert = Number(ot.fert_mult);
      if (ot.weed_mult != null) constants.ONE_TIME.lawn.treatmentMultipliers.weed = Number(ot.weed_mult);
      if (ot.pest_mult != null) constants.ONE_TIME.lawn.treatmentMultipliers.pest = Number(ot.pest_mult);
      if (ot.fungicide_mult != null) constants.ONE_TIME.lawn.treatmentMultipliers.fungicide = Number(ot.fungicide_mult);
    }
    // onetime_wdo was seeded 20260414000026 but never read — the estimate
    // engine kept pricing off stale constants while the admin row sat inert
    // (the Q8 three-way fee disagreement). DB shape {brackets: [{max_sqft,
    // price}]} maps onto SPECIALTY.wdo.brackets; a terminal max_sqft >=
    // 999999 becomes Infinity so the sorted-brackets validation (which
    // requires terminal Infinity) holds. Malformed rows are ignored — the
    // post-sync validation snapshot-restores on errors anyway.
    if (Array.isArray(config.onetime_wdo?.brackets) && config.onetime_wdo.brackets.length) {
      const mapped = config.onetime_wdo.brackets
        .map((b) => ({
          maxSqFt: Number(b.max_sqft ?? b.maxSqFt) >= 999999 ? Infinity : Number(b.max_sqft ?? b.maxSqFt),
          price: r(Number(b.price)),
        }))
        .filter((b) => (b.maxSqFt === Infinity || b.maxSqFt > 0) && Number.isFinite(b.price) && b.price > 0)
        .sort((a, b) => (a.maxSqFt === Infinity ? 1 : b.maxSqFt === Infinity ? -1 : a.maxSqFt - b.maxSqFt));
      if (mapped.length && mapped[mapped.length - 1].maxSqFt === Infinity) {
        constants.SPECIALTY.wdo.brackets = mapped;
      }
    }
    const stagedTrenching = stageTrenchingCatalogState(config.onetime_trenching || null);
    if (config.onetime_trenching) {
      const ot = config.onetime_trenching;
      if (ot.per_lf_dirt != null) constants.SPECIALTY.trenching.dirtPerLF = r(Number(ot.per_lf_dirt));
      if (ot.per_lf_concrete != null) constants.SPECIALTY.trenching.concretePerLF = r(Number(ot.per_lf_concrete));
      if (ot.floor != null) constants.SPECIALTY.trenching.floor = r(Number(ot.floor));
      if (ot.renewal != null) constants.SPECIALTY.trenching.renewal = r(Number(ot.renewal));
      setNumber(constants.SPECIALTY.trenching, 'concretePctBase', ot.concretePctBase ?? ot.concrete_pct_base, Number);
      setNumber(constants.SPECIALTY.trenching, 'concretePctCage', ot.concretePctCage ?? ot.concrete_pct_cage, Number);
      setNumber(constants.SPECIALTY.trenching, 'concretePctPool', ot.concretePctPool ?? ot.concrete_pct_pool, Number);
      setNumber(constants.SPECIALTY.trenching, 'concretePctCap', ot.concretePctCap ?? ot.concrete_pct_cap, Number);
      setString(constants.SPECIALTY.trenching, 'defaultProductKey', ot.defaultProductKey ?? ot.default_product_key);
      setString(constants.SPECIALTY.trenching, 'defaultIncludedProductKey', ot.defaultIncludedProductKey ?? ot.default_included_product_key);
      setString(constants.SPECIALTY.trenching, 'defaultApplicationRate', ot.defaultApplicationRate ?? ot.default_application_rate);
      setNumber(constants.SPECIALTY.trenching, 'defaultTrenchDepthFt', ot.defaultTrenchDepthFt ?? ot.default_trench_depth_ft, Number);
      setNumber(constants.SPECIALTY.trenching, 'finishedGallonsPer10LFPerFtDepth', ot.finishedGallonsPer10LFPerFtDepth ?? ot.finished_gallons_per_10_lf_per_ft_depth, Number);
      setNumber(constants.SPECIALTY.trenching, 'defaultConcreteVolumePadPct', ot.defaultConcreteVolumePadPct ?? ot.default_concrete_volume_pad_pct, Number);
      setNumber(constants.SPECIALTY.trenching, 'productPremiumMultiplier', ot.productPremiumMultiplier ?? ot.product_premium_multiplier, Number);
      setNumber(constants.SPECIALTY.trenching, 'baselineTrenchDepthFt', ot.baselineTrenchDepthFt ?? ot.baseline_trench_depth_ft, Number);
      setNumber(constants.SPECIALTY.trenching, 'trenchDepthPremiumPerHalfFt', ot.trenchDepthPremiumPerHalfFt ?? ot.trench_depth_premium_per_half_ft, Number);
      setNumber(constants.SPECIALTY.trenching, 'highRatePriceMultiplier', ot.highRatePriceMultiplier ?? ot.high_rate_price_multiplier, Number);
      if (ot.applicationRates || ot.application_rates) {
        mergePlainObject(constants.SPECIALTY.trenching.applicationRates, ot.applicationRates || ot.application_rates);
      }
      if (ot.warrantyTiers || ot.warranty_tiers) {
        mergePlainObject(constants.SPECIALTY.trenching.warrantyTiers, ot.warrantyTiers || ot.warranty_tiers);
      }
      applyRetreatOnlyTrenchingCopy(constants.SPECIALTY.trenching);
    }
    // Reset Bora-Care constants from immutable defaults on every sync so removing
    // a DB override restores identical behavior across all workers.
    Object.assign(constants.SPECIALTY.boraCare, DEFAULT_BORACARE_CONSTANTS);
    constants.SPECIALTY.boraCare.atticV2 = { ...DEFAULT_BORACARE_ATTIC_V2 };
    if (config.onetime_boracare) {
      const bc = config.onetime_boracare;
      const setPositive = (key, raw, max = Infinity) => {
        const n = Number(raw);
        if (raw != null && raw !== '' && Number.isFinite(n) && n > 0 && n <= max) {
          constants.SPECIALTY.boraCare[key] = n;
        }
      };
      setPositive('galCost', firstDefinedKey(bc, ['bc_gal', 'galCost', 'gal_cost']));
      setPositive('coverage', firstDefinedKey(bc, ['bc_cov', 'coverage', 'coverage_sqft']));
      setNumber(constants.SPECIALTY.boraCare, 'equipCost', firstDefinedKey(bc, ['bc_equip', 'equipCost', 'equip_cost']), Number);
      setPositive('marginDivisor', firstDefinedKey(bc, ['marginDivisor', 'margin_divisor']), 1);
      setNumber(constants.SPECIALTY.boraCare, 'minJobPrice', firstDefinedKey(bc, ['min_job_price', 'minJobPrice']), Number);
      setPositive('surfaceLaborSqFtPerHour', firstDefinedKey(bc, ['surface_labor_sqft_per_hr', 'surfaceLaborSqFtPerHour']));
      const v2 = constants.SPECIALTY.boraCare.atticV2;
      const v2Src = (bc.attic_v2 && typeof bc.attic_v2 === 'object' ? bc.attic_v2 : null)
        || (bc.atticV2 && typeof bc.atticV2 === 'object' ? bc.atticV2 : null)
        || bc;
      const setV2Pos = (key, aliases) => {
        const raw = firstDefinedKey(v2Src, aliases) ?? firstDefinedKey(bc, aliases);
        const n = Number(raw);
        if (raw != null && raw !== '' && Number.isFinite(n) && n > 0) v2[key] = n;
      };
      const setV2NonNeg = (key, aliases) => {
        const raw = firstDefinedKey(v2Src, aliases) ?? firstDefinedKey(bc, aliases);
        const n = Number(raw);
        if (raw != null && raw !== '' && Number.isFinite(n) && n >= 0) v2[key] = n;
      };
      setV2Pos('finishedSqFtPerGal', ['finished_sqft_per_gal', 'finishedSqFtPerGal']);
      setV2Pos('woodMultiplierStandard', ['wood_multiplier_standard', 'woodMultiplierStandard']);
      setV2Pos('woodMultiplierTall', ['wood_multiplier_tall', 'woodMultiplierTall']);
      setV2Pos('solutionPartsCurative', ['solution_parts_curative', 'solutionPartsCurative']);
      setV2Pos('solutionPartsPreventative', ['solution_parts_preventative', 'solutionPartsPreventative']);
      setV2Pos('difficultyLaborMultiplier', ['difficulty_labor_multiplier', 'difficultyLaborMultiplier']);
      setV2Pos('tankSizeGal', ['tank_size_gal', 'tankSizeGal']);
      setV2NonNeg('baseTankCount', ['base_tank_count', 'baseTankCount']);
      setV2NonNeg('refillHrsPerTank', ['refill_hrs_per_tank', 'refillHrsPerTank']);
      setV2Pos('maxLaborHrsStandard', ['max_labor_hrs_standard', 'maxLaborHrsStandard']);
      setV2Pos('maxLaborHrsMultiDay', ['max_labor_hrs_multiday', 'maxLaborHrsMultiDay']);
    }
    // Pre-slab step/link kill switches mutate in place across syncs, so EVERY
    // sync restores the in-code defaults before the row (if any) is applied —
    // a removed key must fall back to the default, not a stale prior value
    // (same pattern as the pest program-floor kill switch above).
    constants.SPECIALTY.preSlabTermiticide.usageStepSqFt = 100;
    constants.SPECIALTY.preSlabTermiticide.linkContainerCostsToCatalog = true;
    if (config.onetime_preslab) {
      const ps = config.onetime_preslab;
      setNumber(constants.SPECIALTY.preSlabTermidor, 'bottleCost', ps.ps_btl ?? ps.bottleCost, Number);
      setNumber(constants.SPECIALTY.preSlabTermidor, 'coverage', ps.ps_cov ?? ps.coverage, Number);
      setNumber(constants.SPECIALTY.preSlabTermidor, 'equipCost', ps.ps_equip ?? ps.equipCost, Number);
      setNumber(constants.SPECIALTY.preSlabTermidor, 'marginDivisor', ps.marginDivisor ?? ps.margin_divisor, Number);
      if (ps.volumeDiscounts && typeof ps.volumeDiscounts === 'object') {
        Object.assign(constants.SPECIALTY.preSlabTermidor.volumeDiscounts, ps.volumeDiscounts);
        Object.assign(constants.SPECIALTY.preSlabTermiticide.volumeDiscounts, ps.volumeDiscounts);
      }
      if (ps.volume_discounts && typeof ps.volume_discounts === 'object') {
        Object.assign(constants.SPECIALTY.preSlabTermidor.volumeDiscounts, ps.volume_discounts);
        Object.assign(constants.SPECIALTY.preSlabTermiticide.volumeDiscounts, ps.volume_discounts);
      }
      setNumber(constants.SPECIALTY.preSlabTermidor, 'warrantyExtended', ps.warrantyExtended ?? ps.warranty_extended, money);
      const termiticide = constants.SPECIALTY.preSlabTermiticide;
      setString(termiticide, 'defaultProductKey', ps.defaultProductKey ?? ps.default_product_key);
      // Usage-step + inventory link (owner decision 2026-07-10). 0 sqft = step
      // off; false = link off — both are the no-deploy kill switches.
      setNumber(termiticide, 'usageStepSqFt', ps.usage_step_sqft ?? ps.usageStepSqFt, Number);
      setBoolean(termiticide, 'linkContainerCostsToCatalog', ps.link_container_costs_to_catalog ?? ps.linkContainerCostsToCatalog);
      setNumber(termiticide, 'equipCost', ps.ps_equip ?? ps.equipCost ?? ps.equip_cost, Number);
      setNumber(termiticide, 'complianceAdminCost', ps.complianceAdminCost ?? ps.compliance_admin_cost, money);
      setNumber(termiticide, 'warrantyExtended', ps.warrantyExtended ?? ps.warranty_extended, money);
      // Contextual floors are stored as flat top-level array keys
      // (minimums_<context>) so the admin panel's inline table editor persists
      // them; a nested `minimums` / `minimums_by_context` object is still
      // accepted for back-compat.
      const flatMinimumKeyByContext = {
        standalone: 'minimums_standalone',
        builderBatch: 'minimums_builderBatch',
        sameTripAddOn: 'minimums_sameTripAddOn',
      };
      const nestedMinimumsOverlay = ps.minimums || ps.minimums_by_context;
      const nestedMinimums = nestedMinimumsOverlay && typeof nestedMinimumsOverlay === 'object' && !Array.isArray(nestedMinimumsOverlay)
        ? nestedMinimumsOverlay
        : {};
      for (const context of ['standalone', 'builderBatch', 'sameTripAddOn']) {
        const flatTiers = ps[flatMinimumKeyByContext[context]];
        const tiers = Array.isArray(flatTiers) ? flatTiers : nestedMinimums[context];
        if (!Array.isArray(tiers)) continue;
        termiticide.minimums[context] = tiers
          .map((tier) => ({
            maxSqFt: tier.maxSqFt === Infinity || tier.maxSqFt === 'Infinity' || tier.max_sqft === Infinity || tier.max_sqft === 'Infinity'
              ? 'Infinity'
              : Number(tier.maxSqFt ?? tier.max_sqft),
            floor: money(tier.floor ?? tier.minimum),
          }))
          .filter((tier) => (Number.isFinite(tier.maxSqFt) || tier.maxSqFt === Infinity || tier.maxSqFt === 'Infinity') && Number.isFinite(tier.floor));
      }
      const includeDriveOverlay = ps.includeDriveCostByContext || ps.include_drive_cost_by_context;
      if (includeDriveOverlay && typeof includeDriveOverlay === 'object' && !Array.isArray(includeDriveOverlay)) {
        for (const context of ['standalone', 'builderBatch', 'sameTripAddOn']) {
          setBoolean(termiticide.includeDriveCostByContext, context, includeDriveOverlay[context]);
        }
      }
      const productOverlays = ps.products || ps.product_costs || {};
      const productKeys = ['termidor_sc', 'taurus_sc', 'bifen_it', 'talstar_p'];
      const applyPreSlabProductOverlay = (key, data = {}) => {
        const target = termiticide.products?.[key];
        if (!target || !data || typeof data !== 'object') return;
        setString(target, 'label', data.label);
        setString(target, 'catalogProductName', data.catalogProductName ?? data.catalog_product_name);
        setString(target, 'supplierSku', data.supplierSku ?? data.supplier_sku);
        setString(target, 'packageLabel', data.packageLabel ?? data.package_label);
        setString(target, 'activeIngredient', data.activeIngredient ?? data.active_ingredient);
        setString(target, 'chemistryType', data.chemistryType ?? data.chemistry_type);
        setString(target, 'positioning', data.positioning);
        setNumber(target, 'containerCost', data.containerCost ?? data.container_cost ?? data.bottleCost ?? data.bottle_cost, Number);
        setNumber(target, 'containerOz', data.containerOz ?? data.container_oz ?? data.bottleOz ?? data.bottle_oz, Number);
        setNumber(target, 'productOzPer10SqFt', data.productOzPer10SqFt ?? data.product_oz_per_10_sqft, Number);
        setNumber(target, 'marginDivisor', data.marginDivisor ?? data.margin_divisor, Number);
        setBoolean(target, 'requiresLabelConfirmation', data.requiresLabelConfirmation ?? data.requires_label_confirmation);
        setBoolean(target, 'requiresCertificateOfCompliance', data.requiresCertificateOfCompliance ?? data.requires_certificate_of_compliance);
        setStringArray(target, 'warnings', data.warnings);
      };
      productKeys.forEach((key) => {
        applyPreSlabProductOverlay(key, productOverlays[key] || ps[key]);
      });
      applyPreSlabProductOverlay('termidor_sc', {
        containerCost: ps.termidor_sc_container_cost ?? ps.termidorContainerCost ?? ps.ps_btl ?? ps.bottleCost,
        containerOz: ps.termidor_sc_container_oz ?? ps.termidorContainerOz,
        productOzPer10SqFt: ps.termidor_sc_product_oz_per_10_sqft,
      });
    }
    if (config.onetime_exclusion) {
      const ex = config.onetime_exclusion;
      if (ex.simple) constants.SPECIALTY.exclusion.perPoint.simple = r(ex.simple);
      if (ex.moderate) constants.SPECIALTY.exclusion.perPoint.moderate = r(ex.moderate);
      if (ex.advanced) constants.SPECIALTY.exclusion.perPoint.advanced = r(ex.advanced);
      if (ex.specialty_minimum) constants.SPECIALTY.exclusion.perPoint.specialtyMinimum = r(ex.specialty_minimum);
      if (ex.inspection) constants.SPECIALTY.exclusion.inspectionFee = r(ex.inspection);
      if (Array.isArray(ex.minimums_by_home_sqft)) {
        constants.SPECIALTY.exclusion.minimumsByHomeSqFt = ex.minimums_by_home_sqft.map(b => ({
          maxSqFt: b.max_sqft === null || b.max_sqft === 'Infinity' ? Infinity : Number(b.max_sqft),
          minimum: r(b.minimum),
          customRecommended: !!b.custom_recommended,
        }));
      }
      if (ex.story_multipliers && typeof ex.story_multipliers === 'object') {
        for (const [k, v] of Object.entries(ex.story_multipliers)) {
          if (constants.SPECIALTY.exclusion.storyMultipliers[k] !== undefined) {
            constants.SPECIALTY.exclusion.storyMultipliers[k] = Number(v);
          }
        }
      }
      if (ex.roof_multipliers && typeof ex.roof_multipliers === 'object') {
        for (const [k, v] of Object.entries(ex.roof_multipliers)) {
          if (constants.SPECIALTY.exclusion.roofMultipliers[k] !== undefined) {
            constants.SPECIALTY.exclusion.roofMultipliers[k] = Number(v);
          }
        }
      }
      if (ex.construction_multipliers && typeof ex.construction_multipliers === 'object') {
        for (const [k, v] of Object.entries(ex.construction_multipliers)) {
          if (constants.SPECIALTY.exclusion.constructionMultipliers[k] !== undefined) {
            constants.SPECIALTY.exclusion.constructionMultipliers[k] = Number(v);
          }
        }
      }
    }
    if (config.onetime_bed_bug) {
      syncBedBugPricingConfig(config.onetime_bed_bug);
    }
    if (config.onetime_flea) {
      const flea = config.onetime_flea;
      const target = constants.SPECIALTY.flea;
      const initial = flea.initial || {};
      const followUp = flea.followUp || flea.followup || {};
      setNumber(target.initial, 'base', initial.base ?? flea.initial_base, money);
      setNumber(target.initial, 'floor', initial.floor ?? flea.initial_floor, money);
      setNumber(target.followUp, 'base', followUp.base ?? flea.followup_base ?? flea.followUp_base, money);
      setNumber(target.followUp, 'floor', followUp.floor ?? flea.followup_floor ?? flea.followUp_floor, money);
      const syncFleaOfferPricing = (offer) => {
        if (offer.offerKey === 'flea_knockdown_single') {
          return {
            ...offer,
            baseInitial: target.initial.base,
            floorInitial: target.initial.floor,
            baseFollowUp: 0,
            floorFollowUp: 0,
            packageFloor: target.initial.floor,
          };
        }
        if (offer.offerKey === 'flea_elimination_two_visit') {
          return {
            ...offer,
            baseInitial: target.initial.base,
            floorInitial: target.initial.floor,
            baseFollowUp: target.followUp.base,
            floorFollowUp: target.followUp.floor,
            packageFloor: target.initial.floor + target.followUp.floor,
          };
        }
        return offer;
      };

      if (Array.isArray(flea.offers)) {
        target.offers = flea.offers.map(offer => syncFleaOfferPricing({
          ...offer,
          offerKey: offer.offerKey || offer.offer_key,
          displayName: offer.displayName || offer.display_name,
          billingCadence: offer.billingCadence || offer.billing_cadence,
          visitCount: Number(offer.visitCount ?? offer.visit_count ?? 1),
          warrantyType: offer.warrantyType || offer.warranty_type,
          exteriorAddOnMode: offer.exteriorAddOnMode || offer.exterior_add_on_mode,
        })).filter(offer => offer.offerKey);
      } else if (Array.isArray(target.offers)) {
        target.offers = target.offers.map(syncFleaOfferPricing);
      }

      if (flea.complexityAdjustments && typeof flea.complexityAdjustments === 'object') {
        for (const [key, value] of Object.entries(flea.complexityAdjustments)) {
          if (!value || typeof value !== 'object') continue;
          const current = target.complexityAdjustments[key] || {};
          target.complexityAdjustments[key] = {
            initial: value.initial !== undefined ? money(value.initial) : money(current.initial || 0),
            followUp: value.followUp !== undefined || value.followup !== undefined ? money(value.followUp ?? value.followup) : money(current.followUp || 0),
          };
        }
      }

      if (flea.exterior && typeof flea.exterior === 'object') {
        setBoolean(target.exterior, 'enabled', flea.exterior.enabled);
        setNumber(target.exterior, 'maxSqFt', flea.exterior.maxSqFt ?? flea.exterior.max_sqft, Number);
        if (Array.isArray(flea.exterior.tiers)) {
          target.exterior.tiers = flea.exterior.tiers
            .map(t => ({
              min: Number(t.min),
              max: Number(t.max),
              initial: money(t.initial),
              followUp: money(t.followUp ?? t.followup),
            }))
            .filter(t => Number.isFinite(t.min) && Number.isFinite(t.max));
        }
      }

      if (flea.footprint && typeof flea.footprint === 'object') {
        if (Array.isArray(flea.footprint.initial)) {
          target.footprintAdjustments.initial = flea.footprint.initial.map(b => ({ at: Number(b.at), adj: money(b.adj) }));
        }
        if (Array.isArray(flea.footprint.followUp)) {
          target.footprintAdjustments.followUp = flea.footprint.followUp.map(b => ({ at: Number(b.at), adj: money(b.adj) }));
        }
      }

      if (flea.lot && typeof flea.lot === 'object') {
        if (Array.isArray(flea.lot.initial)) {
          target.lotAdjustments.initial = flea.lot.initial.map(b => ({ at: Number(b.at), adj: money(b.adj) }));
        }
        if (Array.isArray(flea.lot.followUp)) {
          target.lotAdjustments.followUp = flea.lot.followUp.map(b => ({ at: Number(b.at), adj: money(b.adj) }));
        }
      }
    }

    // ── Rodent extra trap check: catalog base_price is the authority ──
    // (owner ruling 2026-09-26). Reset to the code default first so a
    // removed/inactive row never leaves a stale overlay behind.
    // A failed catalog read keeps the code default rather than failing the
    // whole pricing sync — this number only feeds customer copy; booking
    // stamps the catalog price itself.
    constants.RODENT.trapping.additionalCheckPrice = await readRodentAdditionalCheckPriceFromCatalog(db);

    // ── Lawn Care Brackets (all 4 grass tracks) ──────────────
    // Table: lawn_pricing_brackets (grass_track, sqft_bracket, tier, monthly_price)
    // Edited via Pricing Logic UI → GET/PUT /admin/pricing-config/lawn-brackets
    if (await db.schema.hasTable('lawn_pricing_brackets')) {
      const lawnRows = await db('lawn_pricing_brackets')
        .orderBy('grass_track').orderBy('sqft_bracket').orderBy('tier');
      if (lawnRows.length) {
        // basic/4x fully retired (owner 2026-08-04): its DB rows (idx
        // undefined) are skipped so a legacy row can never seed a column.
        const TIER_INDEX = { standard: 0, enhanced: 1, premium: 2 };
        const byTrack = {};
        for (const row of lawnRows) {
          const track = row.grass_track;
          const sqft = Number(row.sqft_bracket);
          const idx = TIER_INDEX[row.tier];
          if (idx === undefined) continue;
          if (!byTrack[track]) byTrack[track] = new Map();
          // [sqft, standard 6x, enhanced 9x, premium 12x]: the code-default
          // row shape. A fifth slot (left from the retired basic tier) failed
          // the cost-plus basis check, which requires one column per cadence.
          if (!byTrack[track].has(sqft)) {
            byTrack[track].set(sqft, [sqft, 0, 0, 0]);
          }
          byTrack[track].get(sqft)[idx + 1] = r(Number(row.monthly_price));
        }
        for (const [track, bracketMap] of Object.entries(byTrack)) {
          if (!constants.LAWN_BRACKETS[track]) continue;
          const sorted = [...bracketMap.values()].sort((a, b) => a[0] - b[0]);
          // Drop the sqft=0 seed row (lookup uses first bracket ≥ target)
          const filtered = sorted[0]?.[0] === 0 ? sorted.slice(1) : sorted;
          if (filtered.length) constants.LAWN_BRACKETS[track] = filtered;
        }
      }
    }

    syncSpecialtyOneTimeConfigs(config);
    await syncPreSlabContainerCostsFromCatalog(db);
    await syncTrenchingContainerCostsFromCatalog(db, stagedTrenching);
    await syncTermiteStationCostsFromCatalog(db);
    await syncMosquitoProductCostsFromCatalog(db);
    const commitBoraFoamRatchet = await syncBoraCareAndFoamCatalogRatchet(db);

    assertValidPestPricingConfig(constants);
    commitBoraFoamRatchet();

    _pestPriceRowsComplete = rowsStateRecurringPestPrice(config);
    _lastSync = Date.now();
    console.log(`[pricing-engine] Synced ${Object.keys(config).length} pricing configs from DB`);
    return true;
  } catch (err) {
    restorePricingConstants(constantsSnapshot);
    // The refill provenance travels with the constants: restored prices must not keep the failed apply's "from the row" answer.
    require('./mosquito-misting-config').restoreMistingRefillProvenance(mistingProvenanceSnapshot);
    console.error('[pricing-engine] DB sync failed, using defaults:', err.message);
    return false;
  } finally {
    _syncsInFlight = Math.max(0, _syncsInFlight - 1);
  }
}

// Exposes when constants last successfully synced — public-ranges keys its
// payload cache to this so ANY sync (route-triggered or admin proposal
// approval) invalidates it, never only this module's own callers.
function getLastSyncAt() {
  return _lastSync;
}

function needsSync() {
  return Date.now() - _lastSync > SYNC_INTERVAL;
}

function invalidatePricingConfigCache() {
  _lastSync = 0;
  _invalidations += 1;
}

// ── The settings for a price nobody watches ─────────────────────────────
// (customer-pricing-ai's strictPriceSettings: the plan offer after a
// one-time job.)
// The engine prices from this process's constants, and they are shared:
// callers wait for one refresh, which reads on the handle of whoever asked
// first, and the constants then stay for a minute. An edit marks them stale
// only in the process that made it, and a refresh that ends after an edit
// overwrites that mark. For a card a person reads, that is fine. A caller
// that prices with nobody watching must know that the constants the engine
// read are the committed rows, loaded for its own call. This function is
// that one answer; such a caller asks nothing else of the cache.
//
// withSettingsForUnattendedPrice(price) is ONE operation in the queue of
// refreshes:
//   1. a refresh of its own. It is never shared with another caller's
//      refresh, and it reads on the app's connection, never on the caller's
//      handle: a transaction can hold an edit of the settings that never
//      commits, and what a refresh reads goes into the constants every
//      caller prices from. (So the caller must hold no transaction while it
//      waits here: its connection is one of the pool this read needs.)
//      The shared settings read stale while it runs;
//   2. three questions: did the refresh succeed; was an edit of the settings
//      signaled in this process since the moment before the refresh read
//      the rows (_invalidations); did the rows carry every input of the
//      standard pest price (standardPestPriceRowsAreComplete);
//   3. price(), called at once and synchronously. The next refresh in the
//      queue starts after this operation ends, so price() reads the
//      constants of step 1 and nothing else.
// It answers { priced: true, value } or { priced: false, reason }
// ('not_loaded', 'edited', 'rows'): "price again", never a price. Callers
// that overlap wait in the queue; none of them refuses another.
// On 'edited' it also marks the shared settings stale again: the end of its
// refresh marked them fresh, and the edit is not in them.
// price() must not return a promise: the queue would wait for it, and with
// it every refresh of the process. What price() throws, the caller gets.
//
// Not covered, by design: an edit that another process commits after the
// refresh read the rows. The price is the one that was true at that read.
function withSettingsForUnattendedPrice(price) {
  const run = _syncQueue.then(async () => {
    const invalidations = _invalidations;
    // While this refresh runs, the shared settings read stale, as they do during any shared refresh. A caller
    // of the shared refresh then waits in the queue. It does not price from constants that this refresh has
    // begun to change and may still put back. A refresh that succeeds marks them fresh at its end.
    _lastSync = 0;
    const loaded = await _syncConstantsFromDBUnserialized();
    if (loaded !== true) return { priced: false, reason: 'not_loaded' };
    if (invalidations !== _invalidations) {
      // The end of the refresh marked the settings fresh. The edit's mark goes back, so that the next caller
      // of the shared refresh reads the rows again.
      _lastSync = 0;
      return { priced: false, reason: 'edited' };
    }
    if (!standardPestPriceRowsAreComplete()) return { priced: false, reason: 'rows' };
    const value = price();
    if (value && typeof value.then === 'function') {
      // The mistake is thrown below. The promise itself may still reject, and nobody else will hear it.
      value.then(undefined, () => {});
      throw new Error('withSettingsForUnattendedPrice: price() must be synchronous');
    }
    return { priced: true, value };
  });
  _syncQueue = run.catch(() => {});
  return run;
}

module.exports = {
  getLastSyncAt,
  isSyncInFlight,
  syncConstantsFromDB,
  resetTrenchingCatalogFallbackCache,
  readRodentAdditionalCheckPriceFromCatalog,
  needsSync,
  invalidatePricingConfigCache,
  standardPestPriceRowsAreComplete,
  withSettingsForUnattendedPrice,
  validatePestPricingConfig,
  assertValidPestPricingConfig,
};
