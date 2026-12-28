// Pure dosage helpers for Fast Complete sheets.
// When GATE_PROPERTY_SIZED_PRODUCT_AUTOFILL is OFF: helpers return 1-tap
// suggestion objects ({ amount, unit, label }) without auto-filling inputs.
// When GATE_PROPERTY_SIZED_PRODUCT_AUTOFILL is ON (owner 2026-12-08 "all rec",
// reversing 2026-12-03 no-autofill rule): General Pest opens on the home's own Taurus tank and
// Crosscheck tank (pest-tanks.js; Taurus SC stamped 0.4 fl oz/gal = 0.03%, Crosscheck Plus
// 0.625 fl oz/gal), and Mosquito / Fire Ant / Tick open
// pre-filled from verified/estimated treatable area while failing closed on
// TopChoice 1x/12-month cap and never auto-filling bait station
// cartridges. Every pre-filled input stays 1-tap editable.

import { flOzAmount } from '@taurus-concentration';
import { TSP_PER_FL_OZ } from './measure-units';
import { gallonsOf } from './lawn-weed-gallons';
import { mosquitoMixFor } from './mosquito-short-form';
import { isPerGallonUnit } from './product-rate-prefill';
import { nestRateFor, outsideSprayFor, outsideSprayMix } from './outside-spray-rules';
import { DEFAULT_HOME_FEET, PER_GALLON, flOzIn, gallonsText, isTested, pestHomeSize, pestTanks, pickedFeetByStop, pickerFeet } from './pest-tanks';
import palmFeedSizes from '../../../shared/palm-feed-sizes.json';

const round1 = (value) => Math.round(value * 10) / 10;
const roundQuarter = (value) => Math.max(0.5, Math.round(value * 4) / 4);
const fmtNum = (value) => String(round1(value));
const fmtSqft = (sqft) => `${Math.round(sqft).toLocaleString('en-US')} sq ft`;

const HOUSE_MIX_SPECS = [
  { key: 'taurus', match: /^taurus\s*sc\b/i, isTaurus: true },
  { key: 'crosscheck', match: /^lesco\s*cross-?check\s*plus\b/i, isCrosscheck: true },
  { key: 'surfactant', match: /^lesco\s*90\s*\/?\s*10\b/i },
];

// Which house mix product a name is ('taurus', 'crosscheck', 'surfactant'), or null.
export const houseMixKey = (name) => HOUSE_MIX_SPECS.find((spec) => spec.match.test(String(name || '').trim()))?.key || null;

const TOPCHOICE_NAME_RE = /\btop\s*choice\b/i;
const TOPCHOICE_EPA_RE = /(?:^|[^0-9])(?:432-1217|101563-36)(?:[^0-9]|$)/;

// A barrier product's dose in this visit's mix, or null when the mix does not hold it.
function mosquitoDose(name, dosageHints, { carrierOf, amountOf }) {
  const sqft = Number(dosageHints?.mosquitoAreaSqft);
  const { products, sqftPerGallon } = mosquitoMixFor(dosageHints?.mix);
  const { flOzPerGallon } = products.find((item) => String(name).toLowerCase().startsWith(item.name.toLowerCase())) || {};
  if (!(sqft > 0) || !flOzPerGallon) return null;
  const gal = carrierOf(sqft / sqftPerGallon);
  if (!(gal > 0)) return null;
  const est = dosageHints.mosquitoAreaEstimated ? ' (Estimated)' : '';
  const amount = amountOf(gal * flOzPerGallon);
  return amount === '0' ? null : { amount, unit: 'fl_oz', label: `~${gal} gal · ${fmtSqft(sqft)}${est}` };
}

const mosquitoSuggestedDose = (name, dosageHints) => mosquitoDose(name, dosageHints, { carrierOf: roundQuarter, amountOf: fmtNum });

function fireAntSuggestedDose(row, dosageHints) {
  const sqft = Number(dosageHints?.lawnSqft);
  if (!(sqft > 0) || !isTopchoiceProduct(row)) return null;
  const est = dosageHints?.lawnSqftEstimated ? ' (Estimated)' : '';
  const amount = Math.max(0.5, round1((sqft / 1000) * 2));
  return { amount: fmtNum(amount), unit: 'lb', label: `2 lb/1k · ${fmtSqft(sqft)}${est}` };
}

// One floored carrier volume for BOTH the displayed mix label and the product amounts,
// so mixing the shown quantities never exceeds the card's rates.
const floor1 = (value) => Math.floor(value * 10 + 1e-9) / 10;
const mosquitoAutofillDose = (name, dosageHints) => mosquitoDose(name, dosageHints, { carrierOf: floor1, amountOf: (value) => String(floor1(value)) });

function fireAntAutofillDose(row, dosageHints) {
  const sqft = Number(dosageHints?.lawnSqft);
  if (!(sqft > 0) || !isTopchoiceProduct(row)) return null;
  const est = dosageHints?.lawnSqftEstimated ? ' (Estimated)' : '';
  // Floor to 0.1 lb with no minimum bump so autofill never exceeds 2 lb / 1,000 sq ft on small areas.
  const amount = Math.floor(((sqft / 1000) * 2) * 10 + 1e-9) / 10;
  if (!(amount > 0)) return null;
  return { amount: String(amount), unit: 'lb', label: `2 lb/1k · ${fmtSqft(sqft)}${est}` };
}

// The tick card's one tank, at 1 gallon per 1,000 sq ft (server/config/protocols.json, pest visit 4; owner 2026-12-27).
const TICK_FL_OZ_PER_GALLON = [[/cross-?check\s*plus/i, 0.5], [/tekko\s*pro/i, 0.66]];

function tickDose(name, dosageHints, carrierOf) {
  const sqft = Number(dosageHints?.lawnSqft);
  const rate = TICK_FL_OZ_PER_GALLON.find(([product]) => product.test(name))?.[1];
  const gal = sqft > 0 && rate ? carrierOf(sqft / 1000) : 0;
  // Rounded down, so the tank is never stronger than the card.
  const amount = Math.floor(gal * rate * 100 + 1e-9) / 100;
  if (!(amount > 0)) return null;
  const est = dosageHints.lawnSqftEstimated ? ' (Estimated)' : '';
  return { amount: String(amount), unit: 'fl_oz', label: `~${gal} gal · ${fmtSqft(sqft)}${est}` };
}

const tickSuggestedDose = (name, dosageHints) => tickDose(name, dosageHints, roundQuarter);
// The water is rounded down too, so a small lawn never gets more than its share.
const tickAutofillDose = (name, dosageHints) => tickDose(name, dosageHints, (gallons) => Math.floor(gallons * 10 + 1e-9) / 10);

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
  !spec.isTaurus || row.rateInput == null || Number(row.rateInput) === row.mixedAt?.amount || Math.abs(Number(row.rateInput) - 0.4) < 0.01
);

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
    // The program rate on the visit card (tree-shrub-dose-plan.js), rounded down like the card so four rounds stay under the label's year.
    const amount = Math.max(0.1, Math.floor((sqft / 1000) * 3.4 * 10 + 1e-9) / 10);
    return { amount: fmtNum(amount), unit: 'lb', label: `1 cup/100 sq ft · ${fmtSqft(sqft)} bed` };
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

/** The same for whichever station visit on the sheet uses the row's product. */
export const stationBaitDoseFor = (row, stationBaits) => (stationBaits || [])
  .map(({ stationBait, count }) => suggestedStationBaitDose(row, stationBait, count)).find(Boolean) || null;

function formatMixAmountForUnit(flOz, amountUnit) {
  return String(Math.round(flOz * (amountUnit === 'tsp' ? TSP_PER_FL_OZ : 1) * 1000) / 1000);
}

const houseMixRow = (rows, spec) => (Array.isArray(rows) ? rows : []).find((row) => row && spec.match.test(String(row.name || '').trim()));

// The strength this visit's mix sheet was slid to (visit-rates.js), in fluid ounces a gallon.
const mixedFlOz = (row) => (row.mixedAt?.unit === 'fl_oz' ? row.mixedAt.amount : null);

// The other outside sprays on the visit (outside-spray-rules.js), and each one's amount for a home this many feet around.
const feetRows = (rows) => (Array.isArray(rows) ? rows : []).filter((row) => row?.takesFeet);
function outsideSprayPatch(row, feet, band) {
  const sized = outsideSprayFor(row.product, feet, band);
  if (!sized) return {};
  const amountUnit = row.amountUnit === 'tsp' ? 'tsp' : 'fl_oz';
  const perGal = mixedFlOz(row) || sized.perGal;
  return {
    totalAmount: formatMixAmountForUnit(perGal === sized.perGal ? sized.flOz : flOzIn(perGal, sized.gallons), amountUnit), amountUnit, plannedGallons: sized.gallons, sprayedGallons: '', gallonsOther: false,
    mixRate: String(perGal), rateInput: String(perGal), rateMethod: null, rateUnitOverride: 'fl_oz/gal', rateAutoSized: true,
  };
}

// The visit card's own rate, the house mix and a lane's own work keep theirs.
const hasOwnRate = (row, method) => Boolean(row.lane) || row.mixRate != null
  || (row.rateInput != null && (row.rateMethod == null || row.rateMethod === method));
// This visit's feet: the technician's own pick, else the home's. Null when neither is known.
function feetOnFile({ visit, dosageHints, propertySizedAutofill, blankStart } = {}) {
  // A re-service is spot work: the home's size says nothing about it.
  if (blankStart) return null;
  const home = pestHomeSize(dosageHints);
  return pickedFeetByStop.get(visit?.id) || (propertySizedAutofill && home.known && home.feet) || null;
}

/**
 * A product as it lands on the sheet, sized when it is an outside spray with a label rule: this home's feet (the technician's own
 * pick first), or its strength alone when no size is known. Every other row comes back as it was.
 */
export function withOutsideSpray(row, ctx, method) {
  if (hasOwnRate(row, method)) return row;
  const nest = nestRateFor(row.product, ctx?.visitReason);
  if (nest) return { ...row, methodInput: 'spot_treatment', mixRate: String(nest) };
  const band = ctx?.dosageHints?.pestBand;
  const mix = method === 'perimeter_spray' ? outsideSprayMix(row.product, band) : null;
  if (!mix) return row;
  return { ...row, takesFeet: true, mixRate: String(mix.perGal), ...outsideSprayPatch(row, feetOnFile(ctx), band) };
}

/**
 * A row once the way it goes down has changed (its own How, or the visit's): sized for the home when it becomes a spray around it,
 * and that amount taken back when it stops being one. An amount the technician entered stays either way.
 */
export function sizedForMethod(row, ctx, method) {
  // Gallons the technician picked make the amount theirs, at the strength it was mixed.
  const picked = gallonsOf(row);
  const entered = Number(row.totalAmount) > 0 && (picked || !row.rateAutoSized);
  if (!row.takesFeet) return row.added && !entered && method === 'perimeter_spray' ? withOutsideSpray(row, ctx, method) : row;
  if (method === 'perimeter_spray') return row;
  const kept = { ...row, takesFeet: false, plannedGallons: null, mixRate: picked ? row.mixRate : undefined };
  return entered ? kept : { ...kept, totalAmount: '', sprayedGallons: '', gallonsOther: false, rateInput: null, rateMethod: null, rateUnitOverride: null, rateAutoSized: false };
}

// Each product's amount for a home this many feet around. Taurus and Crosscheck also stamp their per-gallon rate WITH its unit
// (perimeter_spray would fall back to a bare 'oz', and Crosscheck to the catalog's lawn rate) and as mixRate, the strength new
// gallons are worked out from (spray-gallons.js), and every row writes amountUnit
// beside the total, so a 'gal' unit picked earlier can never record a 128x overdose (EPA 53883-279 and 10404-120).
export function pestTankPatches(rows, feet, band = null) {
  const tanks = pestTanks(feet, band);
  const perGallon = { ...PER_GALLON, ...(band && { crosscheck: band.crosscheckPerGal }) };
  const patches = {};
  for (const spec of HOUSE_MIX_SPECS) {
    const row = houseMixRow(rows, spec);
    if (!row) continue;
    const amountUnit = row.amountUnit === 'tsp' ? 'tsp' : 'fl_oz';
    const each = mixedFlOz(row) || perGallon[spec.key];
    patches[row.productId] = {
      totalAmount: formatMixAmountForUnit(flOzIn(each, spec.isTaurus ? tanks.taurusGal : tanks.crosscheckGal), amountUnit),
      amountUnit,
      // The plan for this home. What was sprayed is only ever the technician's tap (owner 2026-12-24).
      plannedGallons: spec.isTaurus ? tanks.taurusGal : tanks.crosscheckGal,
      sprayedGallons: '',
      gallonsOther: false,
      ...((spec.isTaurus || spec.isCrosscheck) && { mixRate: String(each), rateInput: String(each), rateMethod: null, rateUnitOverride: 'fl_oz/gal', rateAutoSized: true }),
    };
  }
  for (const row of feetRows(rows)) patches[row.productId] = outsideSprayPatch(row, feet, band);
  return patches;
}

/** The house-mix rows in one outside tank, switched off ones too: Taurus alone, or Crosscheck with its surfactant. */
export function pestTankRows(rows, tank) {
  return HOUSE_MIX_SPECS.filter((spec) => (spec.key === 'taurus') === (tank === 'taurus'))
    .map((spec) => ({ spec, row: houseMixRow(rows, spec) }))
    .filter(({ row }) => row?.plannedGallons || row?.tapGallons);
}

/**
 * One tap for a whole tank: each product in it gets the amount those gallons took, a switched off one too, so it comes back on right.
 * With none picked the planned amounts stand.
 */
export function pestGallonsPatches(rows, tank, change) {
  const patches = {};
  // A tap is the technician's own amount: a voice fill that differs asks, never replaces it.
  const amountPicked = !!gallonsOf(change);
  for (const { spec, row } of pestTankRows(rows, tank)) {
    const typedRate = spec.key !== 'surfactant' && !row.rateAutoSized && isPerGallonUnit(row.rateUnitOverride) && Number(row.rateInput) > 0;
    const perGallon = Number(typedRate ? row.rateInput : mixedFlOz(row) || row.mixRate) || PER_GALLON[spec.key];
    const gallons = gallonsOf({ ...row, ...change }) || row.plannedGallons;
    const amountUnit = row.amountUnit === 'tsp' ? 'tsp' : 'fl_oz';
    patches[row.productId] = {
      ...change,
      totalAmount: gallons ? formatMixAmountForUnit(flOzIn(perGallon, gallons), amountUnit) : '',
      amountUnit,
      amountPicked,
      amountTyped: false,
      ...(!typedRate && spec.key !== 'surfactant' && { rateInput: String(perGallon), rateMethod: null, rateUnitOverride: 'fl_oz/gal', rateAutoSized: true }),
    };
  }
  return patches;
}

// The home size the rows' amounts belong to (this home's own first), or null when a technician changed one.
export function pestFeetInUse(rows, homeFeet, band = null) {
  const matched = HOUSE_MIX_SPECS.map((spec) => ({ spec, row: houseMixRow(rows, spec) })).filter(({ row }) => row?.active);
  const outside = feetRows(rows).filter((row) => row.active);
  if ((!matched.length && !outside.length) || matched.some((item) => !taurusAtStandardRate(item))) return null;
  return [homeFeet, ...pickerFeet(homeFeet)].find((feet) => {
    const sized = pestTankPatches(matched.map((item) => item.row), feet, band);
    return matched.every(({ row }) => Math.abs(rowFlOz(row) - rowFlOz(sized[row.productId])) < 0.005)
      && outside.every((row) => Math.abs(rowFlOz(row) - rowFlOz(outsideSprayPatch(row, feet, band))) < 0.005);
  }) ?? null;
}

// The feet the Job tab showed, else (with property sizing on) the home's own, else a typical home's at a tested sprayer's mix; with
// none of them the rows stay as they are.
export function applyPropertySizedPestRows(rows, { shownFeet = null, propertySizedAutofill = false, dosageHints = null } = {}) {
  const band = dosageHints?.pestBand;
  const feet = shownFeet || (propertySizedAutofill && pestHomeSize(dosageHints).feet) || (isTested(band) && DEFAULT_HOME_FEET);
  if (!Array.isArray(rows)) return rows;
  // With no size at all it is a typical home's plan at the house strengths. Every amount carries its rate: Taurus with none
  // would count as the strong mix against the yearly label limit.
  const patches = pestTankPatches(rows, feet || DEFAULT_HOME_FEET, feet ? band : null);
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
    return `TopChoice auto-fill skipped: already applied at this home${when} (EPA 101563-36 allows 1x per 12 months).`;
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

function tanksText(rows, feet, band) {
  const { taurusGal, crosscheckGal } = pestTanks(feet, band);
  const uses = (spec) => houseMixRow(rows, spec)?.active;
  return HOUSE_MIX_SPECS.flatMap((spec) => {
    if (spec.isTaurus && uses(spec)) return [`Taurus ${gallonsText(taurusGal)}`];
    return spec.isCrosscheck && uses(spec) ? [`Crosscheck ${gallonsText(crosscheckGal)}`] : [];
  }).join(', then ');
}

function pestSizingBadge(rows, dosageHints) {
  const { known, feet, size } = pestHomeSize(dosageHints);
  const band = dosageHints?.pestBand;
  const inUse = pestFeetInUse(rows, feet, band);
  if (inUse && inUse !== feet) {
    const tank = tanksText(rows, inUse, band);
    const picked = `${inUse.toLocaleString('en-US')} ft around`;
    return { text: ['Picked', tank, picked].filter(Boolean).join(' · '), tank, size: picked, unknown: false };
  }
  if (!known) return { text: 'Default · size unknown', unknown: true };
  if (!inUse) return { text: `Custom · ${size}`, tank: 'Custom', size, unknown: false };
  const tank = tanksText(rows, inUse, band);
  return { text: ['Auto', tank, size].filter(Boolean).join(' · '), tank, size, unknown: false };
}

export function productSizingBadge({
  houseMix = false, rows = [], dosageHints = null, programKey = null, visitReason = null, topchoiceYearly = null,
} = {}) {
  if (houseMix) return pestSizingBadge(rows, dosageHints);
  return specialtySizingBadge({ rows, programKey, visitReason, dosageHints, topchoiceYearly });
}
