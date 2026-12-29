// client/src/lib/lawn-product-tabs.js
//
// The lawn sheet's products in four tabs (owner 2026-12-28), and the tank each tab's sprays share.
import { surfactantRule } from '@surfactant-rules';
import { normalizeApplicationMethod } from '@application-method';
import { hasAmount, lawnProductGroup, productServiceLines } from './fast-complete-products';
import { MOST_LAWN_GALLONS } from './lawn-sheet-rows';
import { gallonsOf } from './lawn-weed-gallons';

const HERBICIDES = new Set(['herbicide', 'pre-emergent', 'post-emergent']);
export const PRODUCT_TABS = ['Herbicide', 'Fungicide', 'Insecticide', 'Fertilizer'];

const idOf = (value) => String(value ?? '').toLowerCase();
const onHandOf = (product) => (product.inventory_on_hand == null || product.inventory_on_hand === '' ? null : Number(product.inventory_on_hand));

// What the boxes add. A dye or a soil wetting agent is an adjuvant too, never this: it has its own card.
const isSurfactant = (product) => /surfactant$/i.test(String(product?.name || '').trim());

/** The tab a product is in. Whatever feeds or conditions the lawn, a soil wetting agent too, is with the fertilizers; what else goes in a tank is with the weed killers. */
export function tabOf(product) {
  const category = String(product?.category || '').trim().toLowerCase();
  if (HERBICIDES.has(category) || (category === 'adjuvant' && !/wetting agent/i.test(product.name)) || isSurfactant(product)) return 'Herbicide';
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
 * is not one we keep, so it is in the search only, until it is on the visit (`onIds`), and so is a surfactant. `monthIds`: the plan's and the
 * program's, in order.
 */
export function productsForTab(tab, { catalog, monthIds, onIds }) {
  const month = monthIds.map(idOf);
  const on = new Set(onIds.map(idOf));
  const shown = (product) => month.includes(idOf(product.id)) || on.has(idOf(product.id)) || (onHandOf(product) !== null && lawnProductGroup(product) === 'pest');
  const place = (product) => {
    const at = month.indexOf(idOf(product.id));
    return at < 0 ? month.length + ['', 'low', 'out'].indexOf(stockState(product)) : at;
  };
  return catalog.filter((product) => tabOf(product) === tab && (isSurfactant(product) ? on.has(idOf(product.id)) : shown(product)))
    .sort((a, b) => place(a) - place(b) || String(a.name).localeCompare(String(b.name)));
}

/** A tab's products under the headings a technician looks for them by, in their order. One nobody has counted is there only while it is on the visit. */
export function productSections(products, monthIds) {
  const month = monthIds.map(idOf);
  const placeOf = (product) => {
    if (month.includes(idOf(product.id))) return 'month';
    if (onHandOf(product) === null) return 'uncounted';
    return stockState(product) === 'out' ? 'out' : 'in';
  };
  const under = (place) => products.filter((product) => placeOf(product) === place);
  return { month: under('month'), inStock: under('in'), uncounted: under('uncounted'), out: under('out') };
}

/** A product whose label says to add a surfactant, always or on heavy weeds (Celsius). Its row has the box. */
export const takesSurfactant = (product) => ['needs', 'heat'].includes(surfactantRule(product?.name)?.use);

/** When the label wants it, beside the box. Celsius (EPA 432-1507): "where weed pressure is high", never above 90°F, and it can hurt a stressed lawn. */
export const surfactantBoxNote = (product) => (surfactantRule(product?.name)?.use === 'heat' ? 'For heavy weeds. Not above 90°F or on a stressed lawn.' : '');

/** The surfactant the boxes add: the month's own, else the one with the most in stock. */
export function surfactantOf(catalog, monthIds) {
  const month = monthIds.map(idOf);
  const lawn = catalog.filter((product) => isSurfactant(product) && (month.includes(idOf(product.id)) || (productServiceLines(product) || ['lawn']).includes('lawn')));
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

const isSpot = (row) => normalizeApplicationMethod(row.method) === 'spot_treatment';

/** An exact amount entered for a spray. Gallons picked for a whole lawn fill its amount in too, and are not one. */
export const isExact = (row) => !!row.amountEntered && (isSpot(row) || !gallonsOf(row, MOST_LAWN_GALLONS));

/** Whether a spray's own amount box is open: Other was tapped, an exact amount was entered, or it was cleared to enter another. */
export const isByHand = (row) => !!row.gallonsOther || isExact(row) || (!!row.amountPicked && !hasAmount(row));

const pickedIn = (rows, key) => rows.find((row) => tankKeyOf(row) === key && gallonsOf(row, MOST_LAWN_GALLONS));
const sameRow = (rows, row) => rows.find((other) => other.productId === row.productId);

// A row that moved to another tank: the amount its old gallons came to is gone, and gallons already picked there are its own now.
function moved(row, was, rows) {
  if (!was || !gallonsOf(row, MOST_LAWN_GALLONS) || tankKeyOf(was) === tankKeyOf(row)) return row;
  const taken = !tankKeyOf(row) || pickedIn(rows.filter((other) => other !== row), tankKeyOf(row));
  return { ...row, ...(isSpot(was) ? {} : { totalAmount: '', amountPicked: false, amountEntered: false }), ...(taken ? { sprayedGallons: '', gallonsOther: false } : {}) };
}

/**
 * The rows after a change, each tank still at the gallons picked for it: when the product they were picked on leaves the tank, or gets an
 * amount typed, the others in it keep them. A whole-lawn surfactant is worked out from its tank's, so it never holds any.
 */
export function keepTankGallons(before, after) {
  const rows = after.map((row) => moved(row, sameRow(before, row), after));
  const left = before.filter((row) => gallonsOf(row, MOST_LAWN_GALLONS)).filter((row) => {
    const now = sameRow(rows, row);
    return !now || tankKeyOf(now) !== tankKeyOf(row) || now.amountEntered;
  });
  return left.reduce((kept, gone) => {
    const key = tankKeyOf(gone);
    if (!key || pickedIn(kept, key)) return kept;
    const takes = (row) => tankKeyOf(row) === key && !row.amountEntered && !row.gallonsOther && (isSpot(row) || !isSurfactant(row.product));
    return kept.map((row) => (takes(row) ? { ...row, sprayedGallons: gone.sprayedGallons, gallonsOther: gone.gallonsOther } : row));
  }, rows);
}
