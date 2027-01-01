// client/src/lib/pest-product-tabs.js
//
// The pest sheet's products on a phone (owner 2026-12-30): four tabs of cards that slide. The visit's own stand first, then every pest
// product somebody has counted, A to Z, with what is out of stock last.
import { houseMixKey } from './fast-complete-dosage';
import { hasAmount, productGroup, productServiceLines } from './fast-complete-products';
import { fieldName } from './field-names';
import { stockState } from './lawn-product-tabs';
import { flOzNumber } from './mix-amount';

export const PEST_TABS = ['Spray', 'Bait', 'Granules', 'Dust'];

const BAIT = /\bbait\b|\bgel\b|rodenticide|\bstations?\b/i;
const DUST = /\bdust\b|\bcimexa\b/i;
const GRANULE = /granul|\bgranules?\b|\btopchoice\b|\bbriquets?\b/i;
const DISPERSIBLE = /\b(?:WDG|WG|WSG|WP|SP|DF)\b|water[- ]?(?:dispersible|soluble)/i;

/** The tab a product is in, from its name, its formulation and its category. A granular bait is a bait. */
export function pestTabOf(product) {
  const said = [product?.name, product?.formulation, product?.category].filter(Boolean).join(' ');
  if (DUST.test(said)) return 'Dust';
  if (BAIT.test(said)) return 'Bait';
  return GRANULE.test(said) && !DISPERSIBLE.test(said) ? 'Granules' : 'Spray';
}

export const rowTab = (row) => pestTabOf(row.product || row);
const idOf = (value) => String(value ?? '').toLowerCase();
const isCounted = (product) => product.inventory_on_hand != null && product.inventory_on_hand !== '';
const isAdjuvant = (product) => /^adjuvant$/i.test(String(product.category || '').trim());

// One nobody has counted, that only goes in with another, or that is not tagged for pest in Inventory, is in the search alone (owner
// 2026-12-30: only the products of the service).
const isOffered = (product) => productGroup(product) === 'pest' && !isAdjuvant(product) && isCounted(product)
  && (productServiceLines(product) || []).includes('pest');

/** Counted, with none on hand: its card has Order. */
export const isOut = (row) => stockState(row.product || {}) === 'out';
const byStockThenName = (a, b) => Number(isOut(a)) - Number(isOut(b))
  || fieldName(a.name).localeCompare(fieldName(b.name), 'en', { numeric: true, sensitivity: 'base' });

/** The surfactant that is a box on the Crosscheck card, or null where there is no Crosscheck card. */
export const boxedSurfactant = (rows) => (rows.some((row) => houseMixKey(row.name) === 'crosscheck')
  ? rows.find((row) => houseMixKey(row.name) === 'surfactant') || null : null);

/** One tab's cards: `{ planned, more }`. `planned`: what the sheet opened with, in its order, then `picks`, the products its card names to choose from. `more`: what was added and what can be (`offered`). `rated`: on a one-pest visit, the ids of the products its pest is on the label of (owner 2026-12-31). */
export function pestCards({ rows, catalog, tab, picks = [], rated = null }) {
  const boxed = boxedSurfactant(rows);
  const here = rows.filter((row) => row !== boxed && rowTab(row) === tab);
  const listed = new Set(rows.map((row) => idOf(row.productId)));
  const pickIds = picks.map((item) => idOf(item.id));
  const isPick = (row) => pickIds.includes(idOf(row.productId));
  const fits = (product) => isOffered(product) && (!rated || rated.includes(product.id));
  const offered = catalog.filter((product) => !listed.has(idOf(product.id)) && pestTabOf(product) === tab && (fits(product) || pickIds.includes(idOf(product.id))))
    .map((product) => ({ productId: product.id, name: product.name, product, active: false, offered: true }));
  const extra = [...here.filter((row) => row.added), ...offered];
  const picked = extra.filter(isPick).sort((a, b) => pickIds.indexOf(idOf(a.productId)) - pickIds.indexOf(idOf(b.productId)));
  return { planned: [...here.filter((row) => !row.added), ...picked], more: extra.filter((row) => !isPick(row)).sort(byStockThenName) };
}

/** The tabs to show: all four, and on a one-pest visit (`rated`) only Spray and the ones with a product in them. */
export const tabsShown = (sheet) => PEST_TABS.filter((tab, index) => {
  if (!sheet.rated || index === 0) return true;
  const { planned, more } = pestCards({ ...sheet, tab });
  return planned.length + more.length > 0;
});

/** The tab a sheet opens on: its first product on the visit, else its first. */
export const openingTab = (rows) => {
  const first = rows.find((row) => row.active || row.waiting) || rows[0];
  return first ? rowTab(first) : PEST_TABS[0];
};

/** What a card says of its product's stock. */
export const stockWords = (row) => ({ low: 'Low stock', out: 'Out of stock' }[stockState(row.product || {})] || null);

/** "0.8 fl oz", or null while the surfactant is off or has no amount. */
export const surfactantText = (row) => (row?.active && hasAmount(row) ? `${flOzNumber(Number(row.totalAmount))} fl oz` : null);
