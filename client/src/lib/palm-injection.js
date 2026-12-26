// What each palm injection takes (owner 2026-12-26). The doses are the ones on file: server/config/protocols.json and
// migration 20261222190000_palm_injection_usage_lists.js, which quote the labels. Never in mL (owner 2026-12-22).
import { hasAmount } from './fast-complete-products';

export const PALM_SIZES = [['small', 'Small'], ['medium', 'Medium'], ['large', 'Large']];
const ML_PER_FL_OZ = 29.5735;
const round = (value, places) => Math.round(value * 10 ** places) / 10 ** places;
const sizesOf = (key) => PALM_SIZES.map(([size]) => key[size]);

// The label's mL for each inch of trunk, the middle of its range: light then heavy infestation, by trunk width.
const IMA_JET_ML_PER_INCH = [[12, { light: 1.5, heavy: 3 }], [24, { light: 3, heavy: 4.5 }], [Infinity, { light: 4.5, heavy: 4.5 }]];
// Palms take the label's low column, by trunk width: the middle of each range, in mL for the whole palm.
const TREE_AGE_ML = [[7, 15], [10, 25], [13, 30], [16, 37.5], [19, 47.5], [22, 55], [25, 62.5], [28, 72.5], [31, 80], [34, 90], [37, 97.5], [40, 105]];
const upTo = (table, inches) => table.find(([limit]) => inches < limit)?.[1];

export const PALM_INJECTIONS = [
  {
    treatment: 'lethalBronzing', name: /\barbor[\s-]*otc\b/i, dimension: 'weight', unit: 'g',
    sizes: { small: { is: 'under 6 ft', each: 1.7, text: '1.7 g' }, medium: { is: '6 to 15 ft', each: 2.8, text: '2.8 g' }, large: { is: 'over 15 ft', each: 3.7, text: '3.7 g' } },
    measure: 'Trunk height', waterTspPerGram: 5 / 2.8,
  },
  {
    treatment: 'nutrition', name: /\bpalm-?jet\b/i, dimension: 'liquid', unit: 'fl_oz', measure: 'Fronds, tip to tip',
    sizes: { small: { is: '6 to 12 ft', each: 0.25, text: '0.25 fl oz' }, medium: { is: '12 to 24 ft', each: 0.5, text: '0.5 fl oz' }, large: { is: '24 to 48 ft', each: 0.85, text: '0.85 fl oz' } },
  },
  {
    treatment: 'fungal', name: /\bphospho-?jet\b/i, dimension: 'liquid', unit: 'fl_oz', measure: 'Fronds, tip to tip',
    sizes: { small: { is: 'under 13 ft', each: 0.67, text: '0.67 fl oz' }, medium: { is: '13 to 24 ft', each: 1.35, text: '1.35 fl oz' }, large: { is: 'over 24 ft', each: 2, text: '2 fl oz' } },
  },
  {
    treatment: 'insecticide', name: /\bima-?jet\b/i, dimension: 'liquid', unit: 'fl_oz', pressures: true,
    eachFor: (inches, pressure) => (inches * upTo(IMA_JET_ML_PER_INCH, inches)[pressure]) / ML_PER_FL_OZ,
  },
  {
    treatment: 'treeAge', name: /\btree-?age\s*g-?4\b/i, dimension: 'liquid', unit: 'fl_oz',
    eachFor: (inches) => (inches >= 4 && upTo(TREE_AGE_ML, inches) / ML_PER_FL_OZ) || null,
  },
];

export const palmInjectionOf = (row) => PALM_INJECTIONS.find((one) => one.name.test(row?.name || row?.product?.name || '')) || null;

/** How many palms the row's boxes say were injected. */
export function palmsOf(row) {
  const counts = row.palms || {};
  return palmInjectionOf(row)?.sizes ? sizesOf(counts).reduce((sum, count) => sum + (Number(count) || 0), 0) : Number(counts.all) || 0;
}

/** The dose for one palm of a product that goes by the trunk's width, in fluid ounces; null until the width is known. */
export function eachPalmOf(row) {
  const injection = palmInjectionOf(row);
  const inches = Number(row.trunkInches);
  const each = injection?.eachFor && inches > 0 ? injection.eachFor(inches, row.pressure || 'light') : null;
  return each ? round(each, 2) : null;
}

/** What the palms on the row take in all: `{ totalAmount, amountUnit }`, else null. */
export function palmDoseOf(row) {
  const injection = palmInjectionOf(row);
  if (!injection || !palmsOf(row)) return null;
  const total = injection.sizes
    ? PALM_SIZES.reduce((sum, [size]) => sum + (Number(row.palms[size]) || 0) * injection.sizes[size].each, 0)
    : palmsOf(row) * (eachPalmOf(row) || 0);
  return total ? { totalAmount: String(round(total, 2)), amountUnit: injection.unit } : null;
}

/** Arbor-OTC goes in as a mix: the teaspoons of purified water for its grams, else null. */
export function mixWaterTsp(row) {
  const perGram = palmInjectionOf(row)?.waterTspPerGram;
  return perGram && hasAmount(row) ? round(Number(row.totalAmount) * perGram, 1) : null;
}

const soldCounts = ({ palmCount, palmSize }, injection) => {
  if (!palmCount) return {};
  if (!injection.sizes) return { all: String(palmCount) };
  return PALM_SIZES.some(([size]) => size === palmSize) ? { [palmSize]: String(palmCount) } : {};
};

/** The sheet's injection lines: only what the estimate sold, else each injection in the catalog. Nothing is on until it is tapped. */
export function palmInjectionRows(products, sold, makeRow) {
  const found = PALM_INJECTIONS.map((injection) => ({ injection, product: products.find((product) => injection.name.test(product.name)) })).filter(({ product }) => product);
  const planned = found.filter(({ injection }) => injection.treatment === sold?.treatmentType);
  return (planned.length ? planned : found).map(({ injection, product }) => ({
    ...makeRow(product), methodInput: 'trunk_injection', active: false, planned: planned.length > 0,
    dimension: injection.dimension, amountUnit: injection.unit, totalAmount: '',
    palms: planned.length ? soldCounts(sold, injection) : {}, trunkInches: planned.length && sold.dbhInches ? String(sold.dbhInches) : '',
  }));
}
