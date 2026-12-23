// Pure dosage helpers for Fast Complete sheets.
// When GATE_PROPERTY_SIZED_PRODUCT_AUTOFILL is OFF: helpers return 1-tap
// suggestion objects ({ amount, unit, label }) without auto-filling inputs.
// When GATE_PROPERTY_SIZED_PRODUCT_AUTOFILL is ON (owner 2026-12-08 "all rec",
// reversing 2026-12-03 no-autofill rule): General Pest opens sized to 3/4/6/8
// gal by home sq ft (stamping Taurus SC at 0.4 fl oz/gal = 0.03% and keeping
// Crosscheck Plus <= 0.64 fl oz/gal), and Mosquito / Fire Ant / Tick open
// pre-filled from verified/estimated treatable area while failing closed on
// TopChoice EPA 432-1217 1x/12-month cap and never auto-filling bait station
// cartridges. Every pre-filled input stays 1-tap editable.

import { flOzAmount } from '@taurus-concentration';
import { TSP_PER_FL_OZ } from './measure-units';
import palmFeedSizes from '../../../shared/palm-feed-sizes.json';

const round1 = (value) => Math.round(value * 10) / 10;
const roundQuarter = (value) => Math.max(0.5, Math.round(value * 4) / 4);
const fmtNum = (value) => String(round1(value));
const fmtSqft = (sqft) => `${Math.round(sqft).toLocaleString('en-US')} sq ft`;
const fmtLinearFt = (ft) => `${Math.round(ft).toLocaleString('en-US')} ft perimeter`;

// General Pest FlowZone tank tiers calibrated against 60d applied history and
// EPA label caps (Taurus SC 0.4 fl oz/gal = 0.03%; Crosscheck Plus <= 0.64 fl oz/gal).
export const PEST_TANK_TIERS = [
  { gal: 3, maxSqft: 1799, maxLinearFt: 180, taurus: 1.2, crosscheck: 1.9, crosscheckRate: 0.63, surfactant: 0.2 },
  { gal: 4, maxSqft: 2799, maxLinearFt: 240, taurus: 1.6, crosscheck: 2.5, crosscheckRate: 0.625, surfactant: 0.25 },
  { gal: 6, maxSqft: 4199, maxLinearFt: 310, taurus: 2.4, crosscheck: 3.75, crosscheckRate: 0.625, surfactant: 0.375 },
  { gal: 8, maxSqft: Infinity, maxLinearFt: Infinity, taurus: 3.2, crosscheck: 5.0, crosscheckRate: 0.625, surfactant: 0.5 },
];

const HOUSE_MIX_SPECS = [
  { key: 'taurus', match: /^taurus\s*sc\b/i, isTaurus: true },
  { key: 'crosscheck', match: /^lesco\s*cross-?check\s*plus\b/i, isCrosscheck: true },
  { key: 'surfactant', match: /^lesco\s*90\s*\/?\s*10\b/i },
];

// Which house mix product a name is ('taurus', 'crosscheck', 'surfactant'), or null.
export const houseMixKey = (name) => HOUSE_MIX_SPECS.find((spec) => spec.match.test(String(name || '').trim()))?.key || null;

const TOPCHOICE_NAME_RE = /\btop\s*choice\b/i;
const TOPCHOICE_EPA_RE = /(?:^|[^0-9])432-1217(?:[^0-9]|$)/;

const HOUSE_FOUR_GAL = [
  { match: /^taurus\s*sc\b/i, four: 1.6, six: 2.4, isTaurus: true },
  { match: /^lesco\s*cross-?check\s*plus\b/i, four: 2.5, six: 3.75 },
  { match: /^lesco\s*90\s*\/?\s*10\b/i, four: 0.25, six: 0.375 },
];

function mosquitoSuggestedDose(name, dosageHints) {
  const sqft = Number(dosageHints?.mosquitoAreaSqft);
  if (!(sqft > 0)) return null;
  const gal = roundQuarter(sqft / 1500);
  const est = dosageHints?.mosquitoAreaEstimated ? ' (Estimated)' : '';
  const suffix = `~${gal} gal · ${fmtSqft(sqft)}${est}`;
  if (/suspend\s*polyzone/i.test(name)) {
    return { amount: fmtNum(gal * 1.1), unit: 'fl_oz', label: suffix };
  }
  if (/tekko\s*pro/i.test(name)) {
    return { amount: fmtNum(gal * 1.0), unit: 'fl_oz', label: suffix };
  }
  return null;
}

function fireAntSuggestedDose(row, dosageHints) {
  const sqft = Number(dosageHints?.lawnSqft);
  if (!(sqft > 0) || !isTopchoiceProduct(row)) return null;
  const est = dosageHints?.lawnSqftEstimated ? ' (Estimated)' : '';
  const amount = Math.max(0.5, round1((sqft / 1000) * 2));
  return { amount: fmtNum(amount), unit: 'lb', label: `2 lb/1k · ${fmtSqft(sqft)}${est}` };
}

function mosquitoAutofillDose(name, dosageHints) {
  const sqft = Number(dosageHints?.mosquitoAreaSqft);
  if (!(sqft > 0)) return null;
  // Use one floored carrier volume for BOTH the displayed mix label and product amounts
  // so mixing the shown quantities never exceeds the 1.1 / 1.0 fl oz/gal card rates.
  const gal = Math.floor((sqft / 1500) * 10 + 1e-9) / 10;
  if (!(gal > 0)) return null;
  const est = dosageHints?.mosquitoAreaEstimated ? ' (Estimated)' : '';
  const suffix = `~${gal} gal · ${fmtSqft(sqft)}${est}`;
  if (/suspend\s*polyzone/i.test(name)) {
    const amount = Math.floor((gal * 1.1) * 10 + 1e-9) / 10;
    return amount > 0 ? { amount: String(amount), unit: 'fl_oz', label: suffix } : null;
  }
  if (/tekko\s*pro/i.test(name)) {
    const amount = Math.floor((gal * 1.0) * 10 + 1e-9) / 10;
    return amount > 0 ? { amount: String(amount), unit: 'fl_oz', label: suffix } : null;
  }
  return null;
}

function fireAntAutofillDose(row, dosageHints) {
  const sqft = Number(dosageHints?.lawnSqft);
  if (!(sqft > 0) || !isTopchoiceProduct(row)) return null;
  const est = dosageHints?.lawnSqftEstimated ? ' (Estimated)' : '';
  // Floor to 0.1 lb with no minimum bump so autofill never exceeds 2 lb / 1,000 sq ft on small areas.
  const amount = Math.floor(((sqft / 1000) * 2) * 10 + 1e-9) / 10;
  if (!(amount > 0)) return null;
  return { amount: String(amount), unit: 'lb', label: `2 lb/1k · ${fmtSqft(sqft)}${est}` };
}

function tickSuggestedDose(name, dosageHints) {
  const sqft = Number(dosageHints?.lawnSqft);
  if (!(sqft > 0)) return null;
  const gal = roundQuarter(sqft / 1000);
  const est = dosageHints?.lawnSqftEstimated ? ' (Estimated)' : '';
  const suffix = `~${gal} gal · ${fmtSqft(sqft)}${est}`;
  if (/cross-?check\s*plus|tekko\s*pro/i.test(name)) {
    return { amount: fmtNum(gal * 1.0), unit: 'fl_oz', label: suffix };
  }
  return null;
}

function tickAutofillDose(name, dosageHints) {
  const sqft = Number(dosageHints?.lawnSqft);
  if (!(sqft > 0) || !/cross-?check\s*plus|tekko\s*pro/i.test(name)) return null;
  // Floor carrier volume & product amount together to 0.1 so displayed mix never exceeds 1.0 fl oz / gal.
  const gal = Math.floor((sqft / 1000) * 10 + 1e-9) / 10;
  if (!(gal > 0)) return null;
  const est = dosageHints?.lawnSqftEstimated ? ' (Estimated)' : '';
  return { amount: String(gal), unit: 'fl_oz', label: `~${gal} gal · ${fmtSqft(sqft)}${est}` };
}

function fireAntDoseFor(row, { dosageHints, topchoiceYearly, propertySizedAutofill }) {
  if (!isTopchoiceProduct(row)) return null;
  if (propertySizedAutofill && topchoiceYearly?.eligible !== true) return null;
  if (topchoiceYearly && topchoiceYearly.eligible === false) return null;
  return propertySizedAutofill
    ? fireAntAutofillDose(row, dosageHints)
    : fireAntSuggestedDose(row, dosageHints);
}

export function suggestedSpecialtyDose(row, {
  programKey, visitReason, dosageHints, topchoiceYearly = null, propertySizedAutofill = false,
} = {}) {
  const name = String(row?.name || '').trim();
  if (!name || !dosageHints) return null;
  if (programKey === 'mosquito') {
    return propertySizedAutofill ? mosquitoAutofillDose(name, dosageHints) : mosquitoSuggestedDose(name, dosageHints);
  }
  if (programKey === 'pest' && visitReason === 'fire_ant_service') {
    return fireAntDoseFor(row, { dosageHints, topchoiceYearly, propertySizedAutofill });
  }
  if (programKey === 'pest' && visitReason === 'tick_service') {
    return propertySizedAutofill ? tickAutofillDose(name, dosageHints) : tickSuggestedDose(name, dosageHints);
  }
  return null;
}

const rowFlOz = (row) => flOzAmount(row?.totalAmount, row?.amountUnit, { nullUnitIsFlOz: true });

const taurusAtStandardRate = ({ spec, row }) => (
  !spec.isTaurus || row.rateInput == null || Math.abs(Number(row.rateInput) - 0.4) < 0.01
);

const LEGACY_TANK_UNITS = new Set(['', 'fl_oz', 'oz', 'tsp']);
const isLegacyTankUnit = (row) => LEGACY_TANK_UNITS.has(String(row?.amountUnit || '').trim().toLowerCase());

export function largeHomePestChip(rows, homeSqft) {
  const sqft = Number(homeSqft);
  if (!(sqft > 3500) || !Array.isArray(rows) || !rows.length) return null;
  const matched = HOUSE_FOUR_GAL.map((spec) => {
    const row = rows.find((candidate) => spec.match.test(String(candidate?.name || '').trim()));
    return row ? { spec, row } : null;
  });
  if (matched.some((item) => !item || !item.row.active || !isLegacyTankUnit(item.row) || !taurusAtStandardRate(item))) return null;

  const isScaled = matched.every(({ spec, row }) => Math.abs(rowFlOz(row) - spec.six) < 0.01);
  const isBase = matched.every(({ spec, row }) => Math.abs(rowFlOz(row) - spec.four) < 0.01);
  if (!isScaled && !isBase) return null;

  const targetScaled = !isScaled;
  const patches = Object.fromEntries(
    matched.map(({ spec, row }) => {
      const targetOz = targetScaled ? spec.six : spec.four;
      const totalAmount = String(row.amountUnit === 'tsp' ? Math.round(targetOz * TSP_PER_FL_OZ * 100) / 100 : targetOz);
      const taurusPatch = spec.isTaurus ? { rateInput: targetScaled ? '0.4' : null, rateMethod: null } : {};
      return [row.productId, { totalAmount, ...taurusPatch }];
    }),
  );
  return {
    isScaled,
    label: isScaled
      ? `Using 6 gal (1.5x · ${fmtSqft(sqft)}) — tap for 4 gal`
      : `Scale to 6 gal mix (1.5x · ${fmtSqft(sqft)})`,
    patches,
  };
}

// The house amount for each palm size, the same as the visit card (server/services/tree-shrub-dose-plan.js).
const palmTotal = (sizes) => palmFeedSizes.reduce((sum, size) => sum + (Number(sizes?.[size.key]) || 0), 0);

// Sizes saved on the property, no palms included, stand over the last visit's count; a typed total or large count
// replaces that part and the saved small palms stay small. Without saved sizes only large palms are known.
function palmsBySize({ palmCount, palmLarge, lastPalms, palmSizes }) {
  if (!palmSizes) {
    const counts = palmTotals(palmCount, palmLarge, lastPalms);
    return counts && { small: 0, medium: counts.total - counts.large, large: counts.large };
  }
  const total = Number(palmCount) || palmTotal(palmSizes);
  if (!total) return null;
  const large = Math.min(total, Number(palmLarge || palmSizes.large) || 0);
  const small = Math.min(total - large, Number(palmSizes.small) || 0);
  return { small, medium: total - large - small, large };
}

function palmTotals(palmCount, palmLarge, lastPalms) {
  const typedTotal = Number(palmCount);
  if (typedTotal > 0) {
    const large = Math.min(typedTotal, Math.max(0, Number(palmLarge) || 0));
    return { total: typedTotal, large };
  }
  const lastTotal = Number(lastPalms?.count);
  if (lastTotal > 0) {
    const large = Math.min(lastTotal, Math.max(0, Number(lastPalms?.large) || 0));
    return { total: lastTotal, large };
  }
  return null;
}

const PALM_GRANULAR_NAME_RE = /\b(?:8-0-12|8-2-12|palm\s*(?:special|fert(?:ilizer)?|&\s*tropical)|lesco.*palm)\b/i;
const PALM_NON_GRANULAR_NAME_RE = /\b(?:jet|inject|liquid|micro)\b/i;

export function isGranularPalmFertilizer(row) {
  const name = String(row?.name || '').trim();
  if (!PALM_GRANULAR_NAME_RE.test(name) || PALM_NON_GRANULAR_NAME_RE.test(name)) return false;
  if (row?.dimension && row.dimension !== 'weight') return false;
  if (row?.method === 'trunk_injection') return false;
  const meta = row?.product ?? row;
  const cat = String(meta?.category || '').toLowerCase();
  const form = String(meta?.formulation || '').toLowerCase();
  return (!cat || /fert/.test(cat)) && (!form || /gran/.test(form));
}

export function suggestedTreeShrubDose(row, { bedSqft, palmCount, palmLarge, lastPalms, palmSizes } = {}) {
  const name = String(row?.name || '').trim();
  if (!name) return null;
  if (/\bsnapshot\b/i.test(name) && Number(bedSqft) > 0) {
    const sqft = Number(bedSqft);
    const amount = Math.max(0.1, round1((sqft / 1000) * 3.45));
    return { amount: fmtNum(amount), unit: 'lb', label: `3.45 lb/1k · ${fmtSqft(sqft)} bed` };
  }
  if (/\b13-0-13\b/i.test(name)) {
    const sqft = Number(row?.areaValue) > 0 ? Number(row.areaValue) : Number(bedSqft);
    if (!(sqft > 0)) return null;
    // Floor to 2 decimals so suggested cap doses never exceed 0.75 lb/100 sq ft (7.5 lb/1k).
    const maxDose = Math.floor(((sqft / 100) * 0.75) * 100 + 1e-9) / 100;
    if (!(maxDose > 0)) return null;
    return { amount: String(maxDose), unit: 'lb', label: `0.75 lb/100 sq ft max · ${fmtSqft(sqft)}` };
  }
  if (isGranularPalmFertilizer(row)) {
    const counts = palmsBySize({ palmCount, palmLarge, lastPalms, palmSizes });
    if (!counts) return null;
    const total = palmTotal(counts);
    const amount = palmFeedSizes.reduce((sum, size) => sum + (counts[size.key] || 0) * size.lb, 0);
    return {
      amount: fmtNum(amount),
      unit: 'lb',
      label: `${total} palm${total === 1 ? '' : 's'} (${palmFeedSizes.map((size) => `${size.lb} lb ${size.key}`).join(' / ')})`,
    };
  }
  return null;
}

export function servicedOrActiveStationCount(stationStatuses) {
  if (!Array.isArray(stationStatuses)) return 0;
  return stationStatuses.filter(([, status]) => status === 'serviced' || status === 'activity').length;
}

export function suggestedStationBaitDose(row, stationBait, servicedOrActiveCount) {
  if (!row || !stationBait || !(stationBait.perStation > 0) || !(servicedOrActiveCount > 0)) return null;
  if (String(row.productId) !== String(stationBait.productId)) return null;
  const total = Math.round(servicedOrActiveCount * stationBait.perStation);
  return {
    amount: String(total),
    unit: stationBait.unit || 'each',
    label: `${servicedOrActiveCount} serviced/active × ${stationBait.perStation}`,
  };
}

export function pestTankTierForHomeSqft(homeSqft) {
  const sqft = Number(homeSqft);
  if (!(sqft > 0)) {
    return { ...PEST_TANK_TIERS[1], known: false, homeSqft: null, linearFtPerimeter: null };
  }
  const rounded = Math.round(sqft);
  const tier = PEST_TANK_TIERS.find((item) => rounded <= item.maxSqft) || PEST_TANK_TIERS[PEST_TANK_TIERS.length - 1];
  return { ...tier, known: true, homeSqft: rounded, linearFtPerimeter: null };
}

export function pestTankTierForProperty(dosageHints) {
  const sqft = Number(dosageHints?.homeSqft);
  const linearFt = Number(dosageHints?.linearFtPerimeter);
  const hasSqft = sqft > 0;
  const hasLinear = linearFt > 0;
  if (!hasSqft && !hasLinear) {
    return { ...PEST_TANK_TIERS[1], known: false, homeSqft: null, linearFtPerimeter: null };
  }
  const roundedSqft = hasSqft ? Math.round(sqft) : null;
  const roundedLinear = hasLinear ? Math.round(linearFt) : null;
  const sqftTier = hasSqft ? (PEST_TANK_TIERS.find((item) => roundedSqft <= item.maxSqft) || PEST_TANK_TIERS[PEST_TANK_TIERS.length - 1]) : null;
  const linearTier = hasLinear ? (PEST_TANK_TIERS.find((item) => roundedLinear <= item.maxLinearFt) || PEST_TANK_TIERS[PEST_TANK_TIERS.length - 1]) : null;
  const chosen = sqftTier && linearTier
    ? (linearTier.gal > sqftTier.gal ? linearTier : sqftTier)
    : (sqftTier || linearTier);
  return { ...chosen, known: true, homeSqft: roundedSqft, linearFtPerimeter: roundedLinear };
}

function formatMixAmountForUnit(flOz, amountUnit) {
  if (amountUnit === 'tsp') return String(Math.round(flOz * TSP_PER_FL_OZ * 100) / 100);
  return String(flOz);
}

function tierRatePatchFor(spec, tier) {
  if (spec.isTaurus) {
    return tier.gal === 4
      ? { rateInput: null, rateMethod: null, rateUnitOverride: null, rateAutoSized: false }
      : { rateInput: '0.4', rateMethod: null, rateUnitOverride: 'fl_oz/gal', rateAutoSized: true };
  }
  if (spec.isCrosscheck) {
    // Always preserve Crosscheck Plus's pest per-gallon dilution (0.625–0.63 fl_oz/gal)
    // across all tiers including 4-gal, so General Pest reports never fall back to
    // Crosscheck's 0.5 fl_oz/1k lawn turf catalog rate.
    return { rateInput: String(tier.crosscheckRate), rateMethod: null, rateUnitOverride: 'fl_oz/gal', rateAutoSized: true };
  }
  return {};
}

export function pestTankPatchesForGallons(rows, gal) {
  const tier = PEST_TANK_TIERS.find((item) => item.gal === Number(gal));
  if (!tier || !Array.isArray(rows) || !rows.length) return {};
  const patches = {};
  for (const spec of HOUSE_MIX_SPECS) {
    const row = rows.find((candidate) => candidate && spec.match.test(String(candidate.name || '').trim()));
    if (!row) continue;
    const amountUnit = row.amountUnit === 'tsp' ? 'tsp' : 'fl_oz';
    const totalAmount = formatMixAmountForUnit(tier[spec.key], amountUnit);
    // CRITICAL EPA 53883-279 & 10404-120 guard: 3/6/8-gal Taurus & Crosscheck rows stamp
    // per-gallon rates WITH rateUnitOverride='fl_oz/gal' (so perimeter_spray never falls back
    // to bare 'oz' or stale 4-gal 2.5 oz), AND ALWAYS write amountUnit alongside totalAmount
    // so a previously selected 'gal' unit can never record a 128x overdose.
    patches[row.productId] = { totalAmount, amountUnit, ...tierRatePatchFor(spec, tier) };
  }
  return patches;
}

export function detectCurrentPestTankGal(rows) {
  if (!Array.isArray(rows) || !rows.length) return null;
  const matched = HOUSE_MIX_SPECS
    .map((spec) => {
      const row = rows.find((candidate) => candidate?.active && spec.match.test(String(candidate.name || '').trim()));
      return row ? { spec, row } : null;
    })
    .filter(Boolean);
  if (!matched.length) return null;
  if (matched.some((item) => !taurusAtStandardRate(item))) return null;
  for (const tier of PEST_TANK_TIERS) {
    if (matched.every(({ spec, row }) => Math.abs(rowFlOz(row) - tier[spec.key]) < 0.02)) {
      return tier.gal;
    }
  }
  return null;
}

export function applyPropertySizedPestRows(rows, dosageHints) {
  if (!Array.isArray(rows) || !rows.length) return rows;
  const tier = pestTankTierForProperty(dosageHints);
  if (!tier.known) {
    // Unknown home size keeps the 4-gal default totals, while still stamping
    // Crosscheck's 0.625 fl_oz/gal pest dilution so it never leaks the lawn 0.5 rate.
    return rows.map((row) => (
      row && /^lesco\s*cross-?check\s*plus\b/i.test(String(row.name || '').trim())
        ? { ...row, rateInput: '0.625', rateMethod: null, rateUnitOverride: 'fl_oz/gal', rateAutoSized: true }
        : row
    ));
  }
  const patches = pestTankPatchesForGallons(rows, tier.gal);
  return rows.map((row) => (patches[row.productId] ? { ...row, ...patches[row.productId] } : row));
}

export function isTopchoiceProduct(row) {
  if (!row || typeof row !== 'object') return false;
  const epa = String(row.epaRegNumber ?? row.epa_reg_number ?? row.product?.epa_reg_number ?? '').trim();
  if (epa && TOPCHOICE_EPA_RE.test(epa)) return true;
  return TOPCHOICE_NAME_RE.test(String(row.name || row.product?.name || '').trim());
}

export function topchoiceLimitNote(topchoiceYearly, rows = [], { programKey = null, visitReason = null } = {}) {
  const relevant = (programKey === 'pest' && visitReason === 'fire_ant_service')
    || (Array.isArray(rows) && rows.some((row) => row?.active !== false && isTopchoiceProduct(row)));
  if (!relevant) return null;
  if (topchoiceYearly && topchoiceYearly.eligible === false) {
    const when = topchoiceYearly.lastAppliedDate ? ` on ${topchoiceYearly.lastAppliedDate}` : '';
    return `TopChoice auto-fill skipped: already applied at this home${when} (EPA 432-1217 allows 1x per 12 months).`;
  }
  if (!topchoiceYearly || typeof topchoiceYearly.eligible !== 'boolean') {
    return 'TopChoice auto-fill skipped: 12-month history is unavailable. Confirm label eligibility before applying.';
  }
  return null;
}

export function applyPropertySizedSpecialtyRows(rows, { programKey, visitReason, dosageHints, topchoiceYearly } = {}) {
  if (!Array.isArray(rows) || !rows.length || !dosageHints) return rows;
  return rows.map((row) => {
    if (!row || String(row.totalAmount || '').trim()) return row;
    if (isTopchoiceProduct(row) && topchoiceYearly?.eligible !== true) return row;
    const dose = suggestedSpecialtyDose(row, { programKey, visitReason, dosageHints, topchoiceYearly, propertySizedAutofill: true });
    if (!dose) return row;
    return { ...row, totalAmount: dose.amount, amountUnit: dose.unit };
  });
}

function rowMatchesSuggestedDose(row, dose) {
  const entered = Number(row?.totalAmount);
  const target = Number(dose?.amount);
  if (!Number.isFinite(entered) || !(entered > 0) || Math.abs(entered - target) > 1e-6) return false;
  const rowUnit = String(row?.amountUnit || dose.unit || '').trim().toLowerCase();
  const targetUnit = String(dose?.unit || '').trim().toLowerCase();
  return rowUnit === targetUnit;
}

function specialtySizingBadge({ rows, programKey, visitReason, dosageHints, topchoiceYearly }) {
  const isSpecialty = programKey === 'mosquito'
    || (programKey === 'pest' && (visitReason === 'fire_ant_service' || visitReason === 'tick_service'));
  if (!isSpecialty) return null;
  if (visitReason === 'fire_ant_service' && topchoiceYearly?.eligible !== true) return null;
  const active = (Array.isArray(rows) ? rows : []).filter((row) => row && row.active !== false);
  const matched = active
    .map((row) => ({ row, dose: suggestedSpecialtyDose(row, { programKey, visitReason, dosageHints, topchoiceYearly, propertySizedAutofill: true }) }))
    .filter((item) => item.dose);
  if (!matched.length) return { text: 'Size unknown · enter manually', unknown: true };
  const allMatch = matched.every(({ row, dose }) => rowMatchesSuggestedDose(row, dose));
  const label = matched[0].dose.label;
  if (allMatch) return { text: `Auto · ${label}`, unknown: false };
  const anyEntered = matched.some(({ row }) => String(row.totalAmount || '').trim() !== '');
  return anyEntered ? { text: `Custom · ${label}`, unknown: false } : null;
}

function pestSizeParts(tier) {
  return [
    tier.homeSqft ? fmtSqft(tier.homeSqft) : null,
    tier.linearFtPerimeter ? fmtLinearFt(tier.linearFtPerimeter) : null,
  ].filter(Boolean).join(' · ');
}

export function productSizingBadge({
  houseMix = false, rows = [], dosageHints = null, programKey = null, visitReason = null, topchoiceYearly = null,
} = {}) {
  if (houseMix) {
    const tier = pestTankTierForProperty(dosageHints);
    if (!tier.known) return { text: 'Default · size unknown', unknown: true };
    const sizeText = pestSizeParts(tier);
    const size = sizeText.replace(' · ', ', ');
    const currentGal = detectCurrentPestTankGal(rows);
    return currentGal
      ? { text: `Auto · ${currentGal} gal · ${sizeText}`, tank: `${currentGal} gal`, size, unknown: false }
      : { text: `Custom · ${sizeText}`, tank: 'Custom', size, unknown: false };
  }
  return specialtySizingBadge({ rows, programKey, visitReason, dosageHints, topchoiceYearly });
}
