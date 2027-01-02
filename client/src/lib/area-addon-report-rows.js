// The product rows of an area add-on visit on the Fast Complete sheet: the add-on's own product at its governed rate (the
// schedule row's `areaAddOnOwn`), and the treated square feet its application record needs. The total follows from the two,
// as /complete works it out (services/area-addon-governed-rate.js).
import { isChemicalAreaAddOnKey, isGovernedProduct, isSpotSpray, missingAddOnActuals } from './areaAddOns';

const SQFT_PER_ACRE = 43560;
// The add-ons that cover the whole area, and how: granules whatever the catalog row says of the product's form, or a spray
// over the whole lawn. The other two are spot treatments, the sheet's own default.
const BROADCAST_ADD_ONS = {
  area_addon_bed_pre_emergent: 'granular_broadcast',
  area_addon_fire_ant_yard: 'granular_broadcast',
  area_addon_lawn_insect_preventive: 'broadcast_spray',
};

const positive = (value) => value !== '' && value != null && Number(value) > 0;

const RATE_UNIT_BY_DIMENSION = { liquid: 'fl_oz', weight: 'oz', count: 'each' };

// A row's rate as this visit takes it: a product whose label names no usable unit is rated in its own measure per 1,000 sq ft.
export const addOnRateOf = (row, { rate, rateUnit }) => ({ rate, rateUnit: rateUnit || RATE_UNIT_BY_DIMENSION[row.dimension] || 'oz' });

// The amount a rate comes to over an area, in the rate's own unit, or null for a rate with no area in it (a tank mix).
export function areaTotal(rate, rateUnit, areaSqFt) {
  const [, unit, basis] = /^([a-z_]+)(\/(?:1000sf|acre))?$/i.exec(String(rateUnit || '')) || [];
  if (!unit || !positive(rate) || !positive(areaSqFt)) return null;
  const total = Number(rate) * (Number(areaSqFt) / (/acre/i.test(basis || '') ? SQFT_PER_ACRE : 1000));
  return { totalAmount: String(Math.round(total * 1000) / 1000), amountUnit: unit.toLowerCase() };
}

// The change a typed rate or area makes to a row, with the total it now comes to.
export function addOnRowPatch(change, { rate, rateUnit, areaSqFt }) {
  const next = { rate, areaSqFt, ...change };
  const typedRate = 'rate' in change ? { rateInput: change.rate, rateMethod: null, rateUnitOverride: rateUnit || null } : {};
  const area = 'areaSqFt' in change ? { areaSqFt: change.areaSqFt, areaEstimated: false } : {};
  // Without both numbers the last total no longer stands; a tank-mix rate leaves the total to the tech.
  const total = areaTotal(next.rate, rateUnit, next.areaSqFt) || (areaTotal(1, rateUnit, 1) ? { totalAmount: '' } : {});
  return { ...typedRate, ...area, ...total };
}

// The rows a chemical add-on visit opens with: its governed product, ready for the area. A rate the server holds back
// (an unverified label, the wrong grass) stays blank, never the catalog's own rate.
export function seedAddOnRows(own, products, buildRow) {
  const governed = own?.governed;
  const product = products.find((row) => isGovernedProduct(governed, row));
  if (!isChemicalAreaAddOnKey(own?.key) || !product) return [];
  const rate = governed.withheld ? '' : String(governed.ratePer1000);
  // The whole area starts at what the estimate sold it for. Spot work is only what was treated, so the tech enters it.
  const sold = BROADCAST_ADD_ONS[own.key] && positive(own.areaSqFt) ? String(own.areaSqFt) : '';
  return [{
    ...buildRow(product),
    ...(BROADCAST_ADD_ONS[own.key] && { methodInput: BROADCAST_ADD_ONS[own.key] }),
    rateInput: rate,
    rateMethod: null,
    rateUnitOverride: governed.rateUnit,
    amountUnit: governed.rateUnit,
    ...(sold && { areaSqFt: sold, areaEstimated: true, ...areaTotal(rate, governed.rateUnit, sold) }),
  }];
}

// The sheet's rows with each spot spray the add-on allows marked `spotSpray`: it takes a plain amount, never square feet.
export const withSpotSprays = (own, rows) => (own?.plan || own?.spotSprayIds?.length
  ? rows.map((row) => (isSpotSpray(own, row) ? { ...row, spotSpray: true } : row)) : rows);

// Is this row the add-on's own, so its total follows its area and rate (AreaAddOnAmounts)?
export const isAddOnRow = (row) => isChemicalAreaAddOnKey(row.lane) && !row.spotSpray;

// What a chemical add-on's rows still need before the report, or ''.
export function addOnRowsHold(lane, rows, rateOf) {
  if (!isChemicalAreaAddOnKey(lane)) return '';
  for (const row of rows.filter(({ spotSpray }) => !spotSpray)) {
    const missing = missingAddOnActuals({ ...addOnRateOf(row, rateOf(row)), areaValue: row.areaSqFt, areaUnit: 'sqft', totalAmount: row.totalAmount });
    if (missing.length) return `Enter the ${missing.join(' and ')} for ${row.name}: see Area treated.`;
  }
  return '';
}
