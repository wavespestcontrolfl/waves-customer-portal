// client/src/lib/pest-sheet-rows.js
//
// The products on a general pest visit and a pest re-service (owner 2026-12-26): one fixed unit each (never teaspoons), the gallons in
// sight under each spray, and a re-service that starts blank, with no home size behind it.
import { HOUSE_TAURUS_FL_OZ, flOzAmount } from '@taurus-concentration';
import { houseMixKey, pestGallonsPatches, pestTankRows } from './fast-complete-dosage';
import { TSP_PER_FL_OZ, submittedAmount } from './measure-units';
import { UNIT_CHOICES, hasAmount, rowAmount } from './fast-complete-products';
import { GALLON_CHOICES, gallonsOf } from './lawn-weed-gallons';
import { flOzNumber } from './mix-amount';
import { DEFAULT_HOME_FEET, PER_GALLON, gallonsText, isTested, pestHomeSize, pestTanks, pickedFeetByStop, shownFeetByStop } from './pest-tanks';
import { isCountedFipronil } from './taurus-yearly-limit';
import { SPRAYED as SPRAY_METHODS, gallonsPatch, perGallonOf } from './spray-gallons';

// The indoor sprays, in the order they stand after the outside tanks (owner 2026-12-29): Antapex where ants are active, 10 g per
// gallon, then regular Gentrol at its label's 1 fl oz per gallon. Never Gentrol Complete EC3, which carries a pyrethroid.
// What an average home takes inside (owner 2026-12-29): a tenth of a gallon, so 1 g of Antapex and 0.1 fl oz of Gentrol.
const USUAL_INSIDE_GALLONS = 0.1;
const ANTAPEX = { match: /\bantapex\b/i, perGallon: 10, amountUnit: 'g', dimension: 'weight' };
const GENTROL = { match: /^gentrol igr\b/i, perGallon: 1, amountUnit: 'fl_oz', dimension: 'liquid' };
// Crosscheck's label: 1 fl oz per 1,000 sq ft, on the 6 ft band.
const CROSSCHECK_MAX_FL_OZ_PER_FT = 6 / 1000;

/** A teaspoon row in fluid ounces; any other as it is. */
export const inOneUnit = (row) => (row.amountUnit === 'tsp'
  ? { ...row, amountUnit: 'fl_oz', totalAmount: hasAmount(row) ? String(Math.round((row.totalAmount / TSP_PER_FL_OZ) * 1000) / 1000) : row.totalAmount }
  : row);

/** The rows of a re-service: off and with no amount, until the technician taps the gallons (or enters the amount) of what was used. */
export const blankRows = (rows, band = null) => rows.map((row) => {
  const key = houseMixKey(row.name);
  const mixRate = row.mixRate ?? (key === 'crosscheck' && band?.crosscheckPerGal ? band.crosscheckPerGal : PER_GALLON[key]);
  return { ...inOneUnit(row), totalAmount: '', active: false, waiting: true, tapGallons: Boolean(key), ...(mixRate != null && { mixRate: String(mixRate) }) };
});

/** The indoor sprays' rows, each off until it is tapped, then at what a home usually takes; none for a product the catalog does not have. A re-service (`blankStart`) has Antapex alone, blank. */
export function insideSprayRows(products, makeRow, blankStart = false) {
  const usual = (perGallon) => (blankStart ? {} : { plannedGallons: USUAL_INSIDE_GALLONS, totalAmount: String(perGallon * USUAL_INSIDE_GALLONS) });
  return (blankStart ? [ANTAPEX] : [ANTAPEX, GENTROL]).flatMap(({ match, perGallon, ...unit }) => {
    const product = products.find((item) => match.test(String(item?.name || '')));
    return product ? [{ ...makeRow(product), ...unit, methodInput: 'spot_treatment', mixRate: String(perGallon), ...usual(perGallon), active: false, waiting: true }] : [];
  });
}

/** What goes in each gallon, `{ amount, unit }`; null for a product not sprayed by the gallon. */
export function eachGallon(row, method) {
  const key = houseMixKey(row.name);
  if (row.plannedGallons && key || row.tapGallons) return { amount: row.mixedAt?.amount || Number(row.mixRate) || PER_GALLON[key], unit: 'fl_oz' };
  return perGallonOf(row, method);
}

// Taurus, Navigator and Termidor SC above the house tank: the yearly label count reads such an amount as the stronger mix, so no
// strength is filled in for it: not the line's, nor any default.
export const isOverHouseTank = (row) => (isCountedFipronil(row) || isCountedFipronil(row.product)) && !(flOzAmount(row.totalAmount, row.amountUnit) <= HOUSE_TAURUS_FL_OZ);

/** An amount the technician typed, or a note gave on one of these lines (`saidOnLine`) and no gallons replaced. */
export const isEnteredAmount = (row) => Boolean(row.amountTyped || (row.saidOnLine && row.amountFilled && (row.ownMix || !gallonsOf(row))));

// A mix of its own is as strong as its amount over its gallons, once both are there: the label and yearly checks read it.
function mixedStrength(row) {
  const gallons = hasAmount(row) && gallonsOf(row);
  if (!gallons) return { rate: '', rateUnit: '' };
  // In the unit the amount is sent in: teaspoons go as fluid ounces.
  const { totalAmount, amountUnit } = submittedAmount(row.totalAmount, row.amountUnit);
  return { rate: String(Number((totalAmount / gallons).toFixed(4))), rateUnit: `${amountUnit}/gal` };
}

/**
 * The strength an entered amount goes on the record with, `{ rate, rateUnit }`: the one its line shows ("10 g per gallon"). Null when the
 * line shows none, a rate was entered, or the amount is the sheet's own.
 */
export function shownStrength(row, method) {
  if (row.ownMix) return mixedStrength(row);
  if (!isEnteredAmount(row) || !hasAmount(row) || Number(row.rateInput) > 0 || houseMixKey(row.name) === 'surfactant' || !SPRAY_METHODS.has(method)) return null;
  if (isOverHouseTank(row)) return { rate: '', rateUnit: '' };
  const each = eachGallon(row, method);
  return each ? { rate: String(each.amount), rateUnit: `${each.unit}/gal` } : null;
}

export const unitName = (row, unit = row.amountUnit) => UNIT_CHOICES[row.dimension]?.find((choice) => choice.value === unit)?.label || '';
export const rateText = (row, each) => `${each.amount} ${unitName(row, each.unit)} per gallon`;

/** A line's right side: "¾ gal · 0.3 fl oz", "10 g", or "How much?". */
export function pestAmountText(row) {
  if (!hasAmount(row)) return 'How much?';
  const counted = row.dimension === 'block' || row.dimension === 'count';
  const amount = counted ? rowAmount(row) : `${flOzNumber(Number(row.totalAmount))} ${unitName(row)}`;
  const gallons = gallonsOf(row) || row.plannedGallons;
  return gallons ? `${gallonsText(gallons)} · ${amount}` : amount;
}

/** This visit's feet around the home: picked on it, shown on its Job tab, else the home's own. Null when none is known. */
export function visitFeet({ visitId, dosageHints }) {
  const home = pestHomeSize(dosageHints);
  return pickedFeetByStop.get(visitId) || shownFeetByStop.get(visitId) || (home.known ? home.feet : null);
}

const fullFormFeet = (visitId, cardDefaults) => visitFeet({ visitId, dosageHints: cardDefaults?.pestSizing });

/** The outside tanks the full form starts on. No feet known: a typical home's at a tested sprayer's own mix, else null (its standing amounts). */
export function shownTanks(visitId, cardDefaults) {
  const feet = fullFormFeet(visitId, cardDefaults);
  const band = cardDefaults?.pestBand;
  if (feet) return pestTanks(feet, band);
  return isTested(band) ? pestTanks(DEFAULT_HOME_FEET, band) : null;
}

/** The full form's warning while its starting amounts are a typical home's, else null. */
export function feetMissingNote(rows, visitId, cardDefaults) {
  const typical = !fullFormFeet(visitId, cardDefaults) && rows.some((row) => row.pestDefaultMixProduct && row.totalAmountSeeded);
  return typical ? `Linear feet missing. Amounts are for ${DEFAULT_HOME_FEET} ft.` : null;
}

/** The warning for more Crosscheck than its label allows on this home's band, else null (none at a nest, `atNest`). It never holds Complete (owner 2026-12-26). */
export function crosscheckWarning(rows, feet) {
  const row = rows.find((item) => item.active && houseMixKey(item.name) === 'crosscheck');
  if (!feet || !row || row.atNest || row.amountUnit !== 'fl_oz') return null;
  const most = Math.floor(feet * CROSSCHECK_MAX_FL_OZ_PER_FT * 100 + 1e-9) / 100;
  return Number(row.totalAmount) > most ? `Over the label limit for ${feet} ft: ${most} fl oz.` : null;
}

/** The outside tank a row is sprayed from, or null. */
export const pestTankOf = (rows, row) => ['taurus', 'crosscheck'].find((tank) => pestTankRows(rows, tank).some((item) => item.row.productId === row.productId)) || null;

const ON = { active: true, waiting: false };
// The products of a roach visit's one tank that are on the visit, or still wait for its gallons.
export const tankMates = (rows, row) => (row.sharedTank ? rows.filter((item) => item.sharedTank && (item.active || item.waiting)) : []);
const ownGallons = (row, patch) => gallonsPatch(row, eachGallon(row, row.methodInput), patch);

/** What tapped gallons change: this product, and everything mixed in the same tank. */
export function gallonsPatches(rows, row, each, patch) {
  const mates = tankMates(rows, row);
  if (mates.length) return Object.fromEntries(mates.map((item) => [item.productId, { ...ownGallons(item, patch), ...ON }]));
  const tank = pestTankOf(rows, row);
  if (!tank) return { [row.productId]: { ...gallonsPatch(row, each, patch), ...ON } };
  const patches = pestGallonsPatches(rows, tank, patch);
  // The first tap on a tank puts everything mixed in it on the visit.
  return row.active ? patches : Object.fromEntries(Object.entries(patches).map(([id, item]) => [id, { ...item, ...ON }]));
}

// Cracks and crevices take a small part of the 1-gallon sprayer (owner 2026-12-28: "I only used probably a 16th of it").
const SMALL_SPRAY = /\b(?:antapex|gentrol)\b/i;
const SMALL_CHOICES = [[0.0625, '1/16'], [0.125, '⅛'], ...GALLON_CHOICES];

/** The gallons a spray offers, smaller ones first where it, or anything in its tank, is mixed in the 1-gallon sprayer; undefined for the usual ones. */
export const gallonChoicesOf = (rows, row) => row.gallonChoices || ([row, ...tankMates(rows, row)].some(({ name }) => SMALL_SPRAY.test(name)) ? SMALL_CHOICES : undefined);

// Another strength for a spray: its gallons stay and its amount follows, unless the technician typed the amount, or a note gave it.
function strengthPatch(row, amount) {
  if (isEnteredAmount(row)) return { mixRate: String(amount) };
  return gallonsPatch(row, { amount, unit: eachGallon(row, row.methodInput).unit }, {});
}

/** What a tapped infestation level changes: this spray's strength, and everything's in the same tank, taken off or not. */
export function levelPatches(rows, row, level) {
  const mixed = row.sharedTank ? rows.filter((item) => item.sharedTank && item.levels) : [row];
  return Object.fromEntries(mixed.map((item) => [item.productId, { ...strengthPatch(item, item.levels[level]), mixedAt: null }]));
}

/** Whether another product on the visit asks this one's gallons: the surfactant goes in the Crosscheck tank. */
export function sharesGallons(rows, row) {
  const mates = tankMates(rows, row);
  if (mates.length) return mates[0] !== row;
  const [lead] = pestTankRows(rows, pestTankOf(rows, row));
  return Boolean(pestTankOf(rows, row) && lead.row !== row && (lead.row.active || lead.row.waiting));
}

/** Taking a product off or back on. The surfactant goes with Crosscheck: it is mixed in the same tank. */
export function tapPatches(rows, row) {
  const change = { active: !row.active, waiting: false };
  const mate = change.active && tankMates(rows, row).find((item) => item !== row && gallonsOf(item));
  if (mate) return { [row.productId]: { ...ownGallons(row, { sprayedGallons: mate.sprayedGallons, gallonsOther: mate.gallonsOther }), ...change } };
  const mates = houseMixKey(row.name) === 'crosscheck' ? pestTankRows(rows, 'crosscheck').map((item) => item.row) : [row];
  return Object.fromEntries([row, ...mates].map((item) => [item.productId, change]));
}
