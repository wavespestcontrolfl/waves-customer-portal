// client/src/lib/lawn-weed-gallons.js
//
// Weed spots (owner 2026-12-21) and every other spot spray (owner 2026-12-26) are measured in gallons sprayed: the technician picks the gallons and the sheet works out what each
// product of the mix came to. ounces = gallons / carrier x rate per 1,000 sq ft, both from the month's staged program rows (sent on the
// plan item); the surfactant is a share of the tank (the area the gallons went on: lawn-spray-entry.js). Shared by the lawn Complete sheet and
// the lawn re-service sheet.
import { hasOunceCup, measureUnit, rowAmount } from './fast-complete-products';
import { surfactantSpotPlan } from './lawn-tank-warnings';

/** The gallons every spray on every Complete sheet offers, before Other (owner 2026-12-26). */
export const GALLON_CHOICES = [[0.25, '¼'], [0.5, '½'], [0.75, '¾'], [1, '1'], [2, '2'], [3, '3'], [4, '4']];
// The server keeps nothing above this (lawn-weed-mix.js MAX_SPRAYED_GALLONS).
export const MAX_GALLONS = 40;
// Gallons worked out from an amount or square feet (`tankEntry`) are not the ones picked, and only work out the other products.
const mostGallons = (row) => (['amount', 'sqft'].includes(row.tankEntry) ? 1000 : MAX_GALLONS);

const UNIT_SCALE = {
  liquid: { tsp: 1 / 6, fl_oz: 1, gal: 128 },
  weight: { g: 1, oz: 28.3495, lb: 453.592 },
  count: { each: 1 },
};
/** One measure's amount in another of its units, or null when either is not one of the measure's. */
export function convertAmount(amount, from, to, dimension) {
  const scale = UNIT_SCALE[dimension];
  if (!scale || !(from in scale) || !(to in scale)) return null;
  return amount * (scale[from] / scale[to]);
}

/** A row's gallons as a number the record takes, else null. */
export function gallonsOf(row, most = MAX_GALLONS) {
  const gallons = Number(row?.sprayedGallons);
  return gallons > 0 && gallons <= most ? gallons : null;
}

/** What Complete waits for on a weed spot with no amount: the gallons, else (no program rate on file) the product's own amount. */
export const weedSpotAsk = (row, amountAsk) => (gallonsOf(row) ? amountAsk : 'Pick how many gallons you sprayed on the weed spots.');

/** The mix a set of products makes: the rows added together carry it (`weedGroup`) and share one card. */
export const mixKeyOf = (items) => items.map((item) => String(item.productId).toLowerCase()).sort().join('|');

/** The rows of each mix, in the order the mixes were added. */
export function mixesOf(rows) {
  const mixes = new Map();
  for (const row of rows) mixes.set(row.weedGroup, [...(mixes.get(row.weedGroup) || []), row]);
  return [...mixes.values()];
}

/** The gallons an area takes at the mix's own carrier rate, as the row's own fields; null with no carrier or size on file, or above
 * MAX_GALLONS. A whole lawn's is to a tenth. A typed patch's (`typed`) shows to a hundredth, and `patchGallons` keeps it unrounded for the
 * dose: rounded water on a small patch would put down more than the rate. */
function lawnGallons(mix, sqft, typed) {
  const parts = typed ? 100 : 10;
  const carrier = mix.map((row) => Number(row.plannedCarrierGalPer1000)).find((gallons) => gallons > 0);
  const gallons = Math.round((carrier * sqft * parts) / 1000) / parts;
  return gallons > 0 && gallons <= mostGallons(mix[0]) ? { sprayedGallons: gallons, gallonsFigured: true, ...(typed && { patchGallons: (carrier * sqft) / 1000 }) } : null;
}

/** Each mix, and each other spot spray the technician added, nobody has set gallons for, at the gallons the whole lawn takes (owner 2026-12-26), or the square feet typed for it (`treatedSqft`). `gallonsFigured` marks them. What the technician picks or types stands. */
export function withLawnGallons(rows, lawnSqft) {
  const byGallons = (row) => row.weedGroup || ((row.added || row.treatedSqft) && !row.amountEntered && isGallonSpot(row));
  // Square feet or an amount that were entered and then cleared leave the gallons empty too (`tankEntry`), and a mix of its own has only its own.
  const unset = (row) => byGallons(row) && !row.gallonsOther && !gallonsOf(row) && row.tankEntry !== 'mix' && !(row.tankEntry && !row.treatedSqft);
  return rows.map((row) => {
    const gallons = unset(row) ? lawnGallons(row.weedGroup ? rows.filter((other) => other.weedGroup === row.weedGroup) : [row], Number(row.treatedSqft) || lawnSqft, !!row.treatedSqft) : null;
    return gallons ? { ...row, ...gallons } : row;
  });
}

/** What goes in each gallon, `{ amount, unit, rate }`, or null when it is not known. `gallonRate` is a product's own outside the weed mix. */
export function perGallonOf(row) {
  const surfactant = surfactantSpotPlan(row);
  if (surfactant) return { amount: surfactant.flOzPerGal, unit: 'fl_oz', rate: { rate: surfactant.flOzPerGal, unit: 'fl_oz/gal' } };
  if (row.gallonRate !== undefined) return row.gallonRate;
  const unit = measureUnit(row.plannedRateUnit, row.dimension);
  const known = unit && row.plannedRatePer1000 > 0 && row.plannedCarrierGalPer1000 > 0;
  // No rate per 1,000 sq ft goes on the record: with no area measured, it would be a guess.
  return known ? { amount: row.plannedRatePer1000 / row.plannedCarrierGalPer1000, unit, rate: null } : null;
}

/** A spot spray outside the weed mix that is entered in gallons. */
export const isGallonSpot = (row) => !!row.spotRule && !row.weedGroup && !!perGallonOf(row);

/**
 * What the gallons come to for one product: `{ amount, unit, rate }`, or null (no gallons, or no program rate on file: the technician
 * enters the amount). Dry products in grams, liquids in fluid ounces, or in the unit the technician picked; three decimals, as recorded.
 */
export function gallonsDose(row) {
  const gallons = row.patchGallons || gallonsOf(row, mostGallons(row));
  const each = gallons && perGallonOf(row);
  if (!each) return null;
  const shown = row.unitPicked ? row.amountUnit : { weight: 'g', liquid: 'fl_oz' }[row.dimension];
  const amount = Math.round(convertAmount(each.amount * gallons, each.unit, shown, row.dimension) * 1000) / 1000;
  return amount > 0 ? { amount, unit: shown, rate: each.rate } : null;
}

/** "Celsius", "Certainty", "surfactant". */
export const mixName = (row) => (surfactantSpotPlan(row) ? 'surfactant' : String(row.name || '').trim().split(/\s+/)[0]);

const UNIT_WORDS = { fl_oz: 'fl oz' };
function amountWords(row) {
  if (hasOunceCup(row.name)) return `${rowAmount(row)} ${mixName(row)}`;
  const amount = Number(row.totalAmount);
  const places = row.amountUnit === 'g' && amount >= 0.1 ? 1 : 2;
  return `${Number(amount.toFixed(places))} ${UNIT_WORDS[row.amountUnit] || row.amountUnit} ${mixName(row)}`;
}

/** "0.0425 oz Celsius, 0.4 g Certainty, 0.32 fl oz surfactant per gallon": what goes in each gallon; '' with no program rate on file. */
export function perGallonLine(rows) {
  const each = rows.map((row) => ({ row, dose: gallonsDose({ ...row, unitPicked: false, sprayedGallons: 1, patchGallons: null }) })).filter((item) => item.dose);
  return each.length ? `${each.map(({ row, dose }) => amountWords({ ...row, unitPicked: false, totalAmount: dose.amount, amountUnit: dose.unit })).join(', ')} per gallon` : '';
}

/** "0.128 oz Celsius · 1.2 g Certainty · 0.96 fl oz surfactant", from the amounts the rows will record; '' with no gallons. */
export function resultLine(rows) {
  const worked = gallonsOf(rows[0]) ? rows.filter((row) => Number(row.totalAmount) > 0) : [];
  return worked.map(amountWords).join(' · ');
}
