// client/src/lib/lawn-product-tabs.js
//
// The lawn sheet's products in four tabs (owner 2026-12-28), and the tank each tab's sprays share.
import { isSurfactant, surfactantRule } from '@surfactant-rules';
import { normalizeApplicationMethod } from '@application-method';
import { lawnProductGroup, productServiceLines } from './fast-complete-products';

const HERBICIDES = new Set(['herbicide', 'pre-emergent', 'post-emergent']);
export const PRODUCT_TABS = ['Herbicide', 'Fungicide', 'Insecticide', 'Fertilizer'];

const idOf = (value) => String(value ?? '').toLowerCase();
const onHandOf = (product) => (product.inventory_on_hand == null || product.inventory_on_hand === '' ? null : Number(product.inventory_on_hand));

/** The tab a product is in. Whatever feeds or conditions the lawn is with the fertilizers; a surfactant is in the tank of the weed killers. */
export function tabOf(product) {
  const category = String(product?.category || '').trim().toLowerCase();
  if (HERBICIDES.has(category) || isSurfactant(product)) return 'Herbicide';
  return { fungicide: 'Fungicide', insecticide: 'Insecticide' }[category] || 'Fertilizer';
}

/** 'out', 'low' or '' from the counted stock. */
export function stockState(product) {
  const onHand = onHandOf(product);
  if (onHand === null) return '';
  if (onHand <= 0) return 'out';
  return onHand <= Number(product.low_stock_threshold || 0) ? 'low' : '';
}

/**
 * The products of one tab: this month's own first, in the program's order, then in stock, low and out. A lawn product nobody has ever counted
 * is not one we keep, so it is in the search only, until it is on the visit (`onIds`). `monthIds`: the plan's and the program's, in order.
 */
export function productsForTab(tab, { catalog, monthIds, onIds }) {
  const month = monthIds.map(idOf);
  const on = new Set(onIds.map(idOf));
  const shown = (product) => month.includes(idOf(product.id)) || on.has(idOf(product.id)) || (onHandOf(product) !== null && lawnProductGroup(product) === 'pest');
  const place = (product) => {
    const at = month.indexOf(idOf(product.id));
    return at < 0 ? month.length + ['', 'low', 'out'].indexOf(stockState(product)) : at;
  };
  return catalog.filter((product) => tabOf(product) === tab && !isSurfactant(product) && shown(product))
    .sort((a, b) => place(a) - place(b) || String(a.name).localeCompare(String(b.name)));
}

/** A product whose label takes a surfactant that is not already in it. */
export const takesSurfactant = (product) => ['needs', 'heat'].includes(surfactantRule(product?.name)?.use);

/** The surfactant the boxes add: the month's own, else the one with the most in stock. A dye or a soil wetting agent is an adjuvant too, never this. */
export function surfactantOf(catalog, monthIds) {
  const month = monthIds.map(idOf);
  const lawn = catalog.filter((product) => /surfactant$/i.test(product.name) && (month.includes(idOf(product.id)) || (productServiceLines(product) || ['lawn']).includes('lawn')));
  return lawn.find((product) => month.includes(idOf(product.id))) || [...lawn].sort((a, b) => (onHandOf(b) || 0) - (onHandOf(a) || 0))[0] || null;
}

/**
 * The rows with an added surfactant put down the way the products it goes in are, so it is in their tank and follows their gallons. A way the
 * technician picked for it stands, and so does its own when one of them goes down that way.
 */
export function withSurfactantMethod(rows) {
  const methods = rows.filter(takesSurfactant).map((row) => row.method).filter(Boolean);
  if (!methods.length) return rows;
  return rows.map((row) => (row.added && !row.methodPicked && isSurfactant(row.product) && !methods.includes(row.method) ? { ...row, method: methods[0] } : row));
}

// The portal's calculator mixes a lawn spray in this much water when its label gives none (product-use-rates.js).
const USUAL_WATER = 2;
const isSpread = (row) => normalizeApplicationMethod(row.method) === 'granular_broadcast';

function waterOf(row) {
  if (Number(row.plannedCarrierGalPer1000) > 0) return Number(row.plannedCarrierGalPer1000);
  const sites = Array.isArray(row.product?.use_site_rates) ? row.product.use_site_rates : [];
  return Number(sites.find((site) => site?.serviceLines?.includes('lawn') && site.carrierGalPer1000 > 0)?.carrierGalPer1000) || null;
}

/** Which tank a row goes in: its tab's, spots apart from the whole lawn. Null for a granule. */
export function tankKeyOf(row) {
  if (isSpread(row)) return null;
  return `${tabOf(row.product || row)}:${normalizeApplicationMethod(row.method) === 'spot_treatment' ? 'spots' : 'lawn'}`;
}

/**
 * The rows with one water rate for each tank, the most any of its products calls for: products sprayed together go down in the same
 * gallons, so each one's amount is its own rate per 1,000 sq ft in that water, never more than its rate.
 */
export function inSharedWater(rows) {
  const water = new Map();
  for (const row of rows.filter(tankKeyOf)) water.set(tankKeyOf(row), Math.max(water.get(tankKeyOf(row)) || 0, waterOf(row) || 0));
  return rows.map((row) => (tankKeyOf(row) ? { ...row, plannedCarrierGalPer1000: water.get(tankKeyOf(row)) || USUAL_WATER } : row));
}
