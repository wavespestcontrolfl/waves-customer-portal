// client/src/lib/lawn-product-tabs.js
//
// The lawn sheet's products in sections, A to Z (owner 2026-12-30), and the tank a section's sprays share.
import { surfactantRule } from '@surfactant-rules';
import { normalizeApplicationMethod } from '@application-method';
import { lawnProductGroup, productServiceLines } from './fast-complete-products';
import { fieldName } from './field-names';

const HERBICIDES = new Set(['herbicide', 'pre-emergent', 'post-emergent']);
export const PRODUCT_TABS = ['Dyes', 'Fertilizer', 'Fungicide', 'Herbicide', 'Insecticide', 'Micros', 'Soil'];

const idOf = (value) => String(value ?? '').toLowerCase();
const onHandOf = (product) => (product.inventory_on_hand == null || product.inventory_on_hand === '' ? null : Number(product.inventory_on_hand));

// What the boxes add. A dye or a soil wetting agent is an adjuvant too, never this: it has its own card.
export const isSurfactant = (product) => /surfactant$/i.test(String(product?.name || '').trim());

// The catalog files these under "fertilizer", "adjuvant" and others, so their names say what they are.
const NAMED_TABS = [
  ['Dyes', /\b(dye|colorant|indicator|indicate 5)\b/i],
  ['Soil', /\b(kelp|seaweed|humic|carbonpro|biostimulant|hydretain|wetting agent|mycorrhizae)\b/i],
  ['Micros', /\b(micronutrient|micro mix|chelated|sequestar|manganese|green flo 6-0-0)\b/i],
];
const CATEGORY_TABS = { fungicide: 'Fungicide', insecticide: 'Insecticide' };

/** The section a product is in. A surfactant is with the weed killers it is mixed with. */
export function tabOf(product) {
  const category = String(product?.category || '').trim().toLowerCase();
  if (HERBICIDES.has(category) || isSurfactant(product)) return 'Herbicide';
  if (CATEGORY_TABS[category]) return CATEGORY_TABS[category];
  const named = NAMED_TABS.find(([, words]) => words.test(product?.name));
  if (named) return named[0];
  return category === 'adjuvant' ? 'Herbicide' : 'Fertilizer';
}

const SEDGE = /sedge|kyllinga/i;
const GRASS = /grass|foxtail|poa annua/i;

/** The heading a weed killer is under, from what it is rated for, the main weed first. */
export function weedGroupOf(product) {
  const said = `${product.name} ${product.subcategory || ''}`;
  const targets = Array.isArray(product.target_pests) ? product.target_pests : [];
  // One of these kills the lawn too, so it is never listed beside the ones that do not.
  if (/non-selective|roundup|prosecutor|ranger pro|diquat/i.test(said)) return 'Non-selective';
  if (SEDGE.test(targets[0] || said)) return 'Sedge';
  if (/pre-emergent/i.test(targets[0]) || /\bpre-emergent|prodiamine|dithiopyr|stonewall/i.test(said)) return 'Pre-emergent';
  return targets.length && targets.every((target) => GRASS.test(target)) ? 'Grass' : 'Broadleaf';
}

/** 'out', 'low' or '' from the counted stock. */
export function stockState(product) {
  const onHand = onHandOf(product);
  if (onHand === null) return '';
  if (onHand <= 0) return 'out';
  return onHand <= Number(product.low_stock_threshold || 0) ? 'low' : '';
}

// Palm feeds and trunk injections carry the lawn tag too. One nobody has counted is not offered on a lawn.
const isPalmProduct = (product) => /\b(palm|arborjet)\b/i.test(product.name);
const byName = (a, b) => fieldName(a.name).localeCompare(fieldName(b.name), 'en', { numeric: true, sensitivity: 'base' });

/**
 * The products of one section, A to Z: every lawn product, the month's own (`monthIds`: the plan's and the program's) and what is on the visit
 * (`onIds`). A surfactant is there only while it is on the visit: the boxes add it. One held for this lawn, or for mapped take-all areas only
 * (`heldIds`), is in the search alone unless it is counted.
 */
export function productsForTab(tab, { catalog, monthIds, onIds, heldIds = [] }) {
  const own = new Set([...monthIds, ...onIds].map(idOf));
  const on = new Set(onIds.map(idOf));
  const held = new Set(heldIds.map(idOf));
  const offered = (product) => lawnProductGroup(product) === 'pest' && (onHandOf(product) !== null || !(isPalmProduct(product) || held.has(idOf(product.id))));
  const shown = (product) => (isSurfactant(product) ? on.has(idOf(product.id)) : own.has(idOf(product.id)) || offered(product));
  return catalog.filter((product) => tabOf(product) === tab && shown(product)).sort(byName);
}

/** A product with none on hand, one nobody has ever counted too. */
export const notInStock = (product) => onHandOf(product) === null || stockState(product) === 'out';

/** A section's products under their headings: `{ lists: [[heading, products]], out }`, the month's own first and what is not in stock apart. */
export function productSections(tab, products, monthIds) {
  const month = monthIds.map(idOf);
  const isMonth = (product) => month.includes(idOf(product.id));
  const headingOf = (product) => {
    if (isMonth(product)) return 'This month';
    return tab === 'Herbicide' ? weedGroupOf(product) : 'In stock';
  };
  const listed = products.filter((product) => isMonth(product) || !notInStock(product));
  const headings = ['This month', ...[...new Set(listed.map(headingOf))].filter((heading) => heading !== 'This month').sort()];
  return {
    lists: headings.map((heading) => [heading, listed.filter((product) => headingOf(product) === heading)]).filter(([, list]) => list.length),
    out: products.filter((product) => !listed.includes(product)),
  };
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
  if (isMoundDrench(row)) return null;
  if (!row.carrierAssumed && Number(row.plannedCarrierGalPer1000) > 0) return Number(row.plannedCarrierGalPer1000);
  const sites = Array.isArray(row.product?.use_site_rates) ? row.product.use_site_rates : [];
  return Number(sites.find((site) => site?.serviceLines?.includes('lawn') && site.carrierGalPer1000 > 0)?.carrierGalPer1000) || null;
}

/** Whether a spot product has a fire ant mound dose, asked by the number of mounds. */
export const takesMounds = (row) => !!row.plannedFlOzPerMound && normalizeApplicationMethod(row.method) === 'spot_treatment';

/** A row entered by its mounds, or one with no other use this month. Its ounces go by the mound: they never say gallons or square feet, and it shares no tank. */
export const isMoundDrench = (row) => takesMounds(row) && (!row.plannedRatePer1000 || Number(row.mounds) > 0);

// What feeds or conditions the lawn goes in one tank, and a dye goes in with the weed killers.
const TANKS = { Dyes: 'Herbicide', Micros: 'Fertilizer', Soil: 'Fertilizer' };

/** Which tank a row goes in, spots apart from the whole lawn. Null for a granule. `tankId`: the one its sheet says. */
export function tankKeyOf(row) {
  if (row.tankId !== undefined) return row.tankId;
  if (isSpread(row)) return null;
  if (isMoundDrench(row)) return 'mounds';
  const tab = tabOf(row.product || row);
  return `${TANKS[tab] || tab}:${normalizeApplicationMethod(row.method) === 'spot_treatment' ? 'spots' : 'lawn'}`;
}

/**
 * The rows with one water rate for each tank, the most any of its products calls for: products sprayed together go down in the same
 * gallons, so each one's amount is its own rate per 1,000 sq ft in that water, never more than its rate. `waterKnown`: one of them has a
 * water rate on file. Without one the usual water works out the amounts, and never an area.
 */
export function inSharedWater(rows) {
  const water = new Map();
  for (const row of rows.filter(tankKeyOf)) water.set(tankKeyOf(row), Math.max(water.get(tankKeyOf(row)) || 0, waterOf(row) || 0));
  return rows.map((row) => (tankKeyOf(row) ? { ...row, plannedCarrierGalPer1000: water.get(tankKeyOf(row)) || USUAL_WATER, waterKnown: water.get(tankKeyOf(row)) > 0 } : row));
}
