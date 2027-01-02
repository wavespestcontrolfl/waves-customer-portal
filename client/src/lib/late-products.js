// client/src/lib/late-products.js
//
// The products of a visit already finished (owner 2026-12-30): what the card shows, and what a save sends. The sheet's rows are the
// Complete service sheet's own; a save names only what changed on a saved line, so nothing recorded is rewritten by opening the sheet.
import { measureUnit, recordedDimension, rowAmount } from './fast-complete-products';
import { houseMixKey } from './fast-complete-dosage';
import { PEST_DEFAULT_MIX } from './pest-default-mix';
import { gallonsText } from './pest-tanks';

const FIRST_DAY = '2026-10-01';
const NO_PRODUCTS = /inspection|assessment|appointment|estimate/i;
const AMOUNTS = ['totalAmount', 'amountUnit', 'sprayedGallons'];
const AREA = ['areaValue', 'areaUnit'];
const STRENGTH = ['rate', 'rateUnit', 'sprayEntry'];

const idOf = (value) => String(value || '').toLowerCase();
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const pick = (from, keys) => Object.fromEntries(keys.map((key) => [key, from[key] ?? null]));

/** Whether this finished visit looks like one with products, so its card has its place before the answer is in. The server decides. */
export const mayHaveProducts = ({ status, serviceType, scheduledDate }) => status === 'completed'
  && /\b(pest|lawn)\b|^bee\s*\/\s*wasp nest removal( service)?$/i.test(serviceType || '') && !NO_PRODUCTS.test(serviceType) && String(scheduledDate || '').slice(0, 10) >= FIRST_DAY;

/** What was recorded for a line: "¾ gal · 0.3 fl oz", "10 g", or '' when no amount was. Gallons only worked out from an amount were never sprayed as such. */
export function recordedAmount(line) {
  const gallons = Number(line.sprayedGallons) || 0;
  return [gallons > 0 && gallonsText(gallons), Number(line.totalAmount) > 0 && rowAmount(line)].filter(Boolean).join(' · ');
}

/** A recorded unit as the sheet's row has it: a plain "oz" is the product's own ounce, fluid for a liquid. */
export function recordedUnit(unit, own) {
  if (!unit) return {};
  const dimension = recordedDimension(unit, own) || own;
  return { dimension, amountUnit: measureUnit(unit, dimension) || unit };
}

// The usual pest products as the sheet lists them, then the rest.
const usualPlace = ({ name }) => (PEST_DEFAULT_MIX.findIndex(({ key }) => key === houseMixKey(name)) + 1) || PEST_DEFAULT_MIX.length + 1;

/** The card's lines, always in the same order: lines saved together carry one time. */
export const inCardOrder = (products) => [...products].sort((a, b) => usualPlace(a) - usualPlace(b) || String(a.name).localeCompare(String(b.name)));

/** The saved lines the sheet can change, one for each product. An add-on's own line stays as the visit recorded it. */
export function editableLines(products) {
  const seen = new Set();
  return products.filter(({ productId, addOn }) => {
    const id = idOf(productId);
    if (!id || addOn || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

// A new amount goes with its own gallons and strength: what the line had was for the old one.
function changeOf(line, opened, now) {
  const changed = [...AMOUNTS, ...AREA, ...STRENGTH].filter((key) => !same(opened[key], now[key]));
  if (!changed.length) return null;
  const resized = changed.some((key) => AMOUNTS.includes(key) || AREA.includes(key));
  return { id: line.id, productId: line.productId, ...pick(now, changed), ...(resized ? pick(now, [...AMOUNTS, ...STRENGTH]) : {}) };
}

/**
 * What a save sends: `{ products, removed }`. `opened` and `now`: the products as the record gets them, from the rows the sheet opened with
 * and the rows it has. A product that went down another way is taken off and recorded again.
 */
export function changesToSend(lines, opened, now) {
  const at = (list, line) => list.find(({ productId }) => idOf(productId) === idOf(line.productId));
  const products = [];
  const removed = [];
  for (const line of editableLines(lines)) {
    const next = at(now, line);
    const was = at(opened, line);
    if (!next || !same(was.applicationMethod, next.applicationMethod)) removed.push(line.id);
    else products.push(changeOf(line, was, next));
  }
  const kept = editableLines(lines).filter(({ id }) => !removed.includes(id));
  const added = now.filter((product) => !at(kept, product)).map((product) => {
    const line = at(lines.filter(({ id }) => removed.includes(id)), product);
    if (!line) return product;
    // Where it went down and for what stay as recorded.
    return { ...product, targets: product.targets?.length ? product.targets : line.targets, applicationArea: line.applicationArea ?? null, zoneIds: line.zoneIds || [] };
  });
  return { products: [...products.filter(Boolean), ...added], removed };
}
