/**
 * termite-visit-record.js: a termite treatment's mix, gallons and typed record, for a visit finished from the Intelligence Bar.
 *
 * The phone form works the same things out in client/src/lib/termite-short-form.js. The numbers are shared
 * (shared/termite-short-form.json, shared/termite-pretreat-rates.json) and termite-short-form.test.js holds the two equal.
 */
const { work: WORK, soilMixes: SOIL_MIXES } = require('../../shared/termite-short-form.json');
const { products: RATES, verticalGalPerFtPerFtDepth } = require('../../shared/termite-pretreat-rates.json');
const { COUNTED_EPA_SOURCE, COUNTED_NAME_SOURCE } = require('../../shared/taurus-concentration.cjs');

const COUNTED_NAME = new RegExp(`${COUNTED_NAME_SOURCE}\\b`, 'i');
const COUNTED_EPA = new RegExp(COUNTED_EPA_SOURCE);
// Taurus, Navigator and Termidor SC, by name or by EPA number: all three mix the same.
const isFipronilSc = (product) => COUNTED_NAME.test(product.name) || COUNTED_EPA.test(product.epa_reg_number || '');

const workOf = (value) => WORK.find((work) => work.value === value);

function rateOf(name) {
  const key = String(name || '').trim().toLowerCase().replace(/\s+/g, ' ');
  return RATES[Object.keys(RATES).find((known) => key === known || key.startsWith(`${known} `))];
}

/** How a product goes on: a `mix` by the gallon, else by the amount used. `strength` is '' when it is not known. */
function termiteProduct(product, work, strength) {
  const rate = rateOf(product.name) || (isFipronilSc(product) ? RATES['taurus sc'] : null);
  if (rate?.concentrateOzPerGal) {
    const stronger = workOf(work).soilRun && isFipronilSc(product) && SOIL_MIXES.find((mix) => mix.strength === strength);
    return { kind: 'mix', ...(stronger || { strength: `${Number(rate.concentrationPct)}%`, ozPerGal: rate.concentrateOzPerGal }) };
  }
  if (rate?.kind === 'wood_treatment') return { kind: 'wood', strength: '1:1 mix' };
  if (/\bfoam\b/i.test(product.name)) return { kind: 'foam', strength: /\d*\.?\d+\s*%/.exec(product.active_ingredient || '')?.[0] || '' };
  return { kind: 'other', strength: '' };
}

/** The label's gallons for a run of soil: 4 per 10 ft for each foot of treatment depth. */
const soilGallons = (feet, depth) => Math.round(feet * verticalGalPerFtPerFtDepth * depth * 10) / 10;

function termiteApplication(product, work) {
  const { kind } = termiteProduct(product, work);
  if (kind === 'foam') return 'foam';
  if (kind === 'wood') return 'wood_spray';
  return kind === 'mix' && work === 'foam' ? 'spot_treatment' : workOf(work).application;
}

// "0.06%", or "0.06% (Termidor SC); 0.005% (Termidor Foam)" with several products.
const perProduct = (products, read) => products.map((product) => `${read(product)}${products.length > 1 ? ` (${product.row.name})` : ''}`).join('; ');

/** The typed termite_treatment record. `products` are { row, amount, unit, mix: { strength, gallons } }. */
function termiteValues({ work, feet, depth, notice, termite, evidence, areas, strength, products }) {
  const { method, soilRun } = workOf(work);
  const mixes = products.filter((product) => product.mix);
  const amounts = [
    ...(mixes.length ? [perProduct(mixes, (product) => `${product.mix.gallons} gal`)] : []),
    ...products.filter((product) => !product.mix).map((product) => `${product.amount} ${product.unit.replace(/_/g, ' ')} ${product.row.name}`),
  ];
  return {
    products_used: products.map((product) => product.row.name).join(', '),
    epa_registration: perProduct(products, (product) => product.row.epa_reg_number),
    gallons_or_amount: amounts.join('; '),
    ...(soilRun ? { linear_feet_or_stations: `${Math.round(feet)} ft`, treatment_depth_ft: String(depth) } : {}),
    treatment_method: method,
    percent_solution: perProduct(products, (product) => termiteProduct(product.row, work, strength).strength),
    posted_notice: notice ? 'Yes' : 'No',
    ...(termite ? { target_termite: termite } : {}),
    ...(evidence.length ? { termite_evidence: evidence.join(', ') } : {}),
    ...(areas.length ? { areas_treated: areas.join(', ') } : {}),
  };
}

module.exports = { WORK, SOIL_MIXES, workOf, termiteProduct, soilGallons, termiteApplication, termiteValues };
