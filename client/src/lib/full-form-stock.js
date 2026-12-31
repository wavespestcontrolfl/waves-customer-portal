// client/src/lib/full-form-stock.js
//
// What the full completion form needs so everything a visit uses comes off stock (owner 2026-12-29), as on the short sheets:
// a lawn spot spray measured in gallons, the units an amount is entered in, and what the completion sends for traps and materials.
import { inSharedWater } from './lawn-product-tabs';
import { convertAmount, gallonsOf } from './lawn-weed-gallons';
import { isPerBasisUnit } from './product-rate-prefill';

const LABELS = { tsp: 'tsp', oz: 'oz', fl_oz: 'fl oz', g: 'g', lb: 'lb', gal: 'gal', each: 'blocks' };
const UNITS = {
  liquid: ['tsp', 'oz', 'fl_oz', 'g', 'lb', 'gal'],
  // A gallon of a powder is a gallon of its mix, never an amount of it: that is what "Gallons sprayed" is for.
  weight: ['oz', 'g', 'lb'],
  block: ['each', 'oz', 'fl_oz', 'g', 'lb', 'gal'],
};
/** The units a product's total is entered in, `[value, label]`, by its measure (productDimension). */
export const amountUnitsFor = (dimension) => (UNITS[dimension] || UNITS.liquid.slice(1)).map((unit) => [unit, LABELS[unit]]);

/** A lawn spot spray with a rate per 1,000 sq ft: it can be entered in gallons. `lawn` and `method` are the row's own. */
export const takesSpotGallons = (row, { lawn, method }) => lawn && method === 'spot_treatment' && !row.areaAddOnKey
  && !!row.rateUnit && !isPerBasisUnit(row.rateUnit) && Number(row.rate) > 0;

// The amount in the unit the row shows, or in the rate's own when that is not one it converts to.
function spotDose(row, gallons, water) {
  const amount = (Number(row.rate) * gallons) / water;
  const [inPicked] = ['weight', 'liquid'].map((dimension) => convertAmount(amount, row.rateUnit, row.amountUnit, dimension)).filter((value) => value !== null);
  const [value, amountUnit] = inPicked === undefined ? [amount, row.rateUnit] : [inPicked, row.amountUnit];
  return { totalAmount: Math.round(value * 10000) / 10000, amountUnit, totalAmountManual: true, totalAmountSeeded: false };
}

/**
 * The rows with each spot spray's total worked out from its gallons: rate / water x gallons. Spots sprayed together go down in one
 * tank, in the most water any of them takes (inSharedWater), so Celsius is 1 gal per 1,000 sq ft alone and 2 with Certainty.
 * `about(row)` gives `{ lawn, method, product }`. Gallons on a row that stops being a spot spray go, with the total they made.
 */
export function withSpotGallons(rows, about) {
  if (!rows.some((row) => row.sprayedGallons)) return rows;
  const spots = rows.filter((row) => takesSpotGallons(row, about(row)));
  const water = inSharedWater(spots.map((row) => {
    const { product, method } = about(row);
    return { product, method, plannedCarrierGalPer1000: product.spot_water };
  }));
  return rows.map((row) => {
    if (!row.sprayedGallons) return row;
    const at = spots.indexOf(row);
    if (at < 0) return { ...row, sprayedGallons: '', gallonsOther: false, totalAmount: '', totalAmountManual: false };
    const gallons = gallonsOf(row);
    return gallons ? { ...row, ...spotDose(row, gallons, water[at].plannedCarrierGalPer1000) } : { ...row, totalAmount: '', totalAmountManual: false };
  });
}

/** One row with the gallons picked for it. Cleared gallons take the total they made with them. */
export const pickSpotGallons = (row, patch) => ({
  ...row, ...patch, ...('sprayedGallons' in patch && !patch.sprayedGallons && row.sprayedGallons ? { totalAmount: '', totalAmountManual: false } : {}),
});

/** A trapping visit that is not a setup counts the Victor traps it used or put back; a setup's own trap count comes off by itself. */
export const countsTrapsUsed = (sections) => {
  const values = sections.find((section) => section?.type === 'rodent_trapping')?.values;
  return !!values?.trap_visit_type && values.trap_visit_type !== 'Initial setup';
};
