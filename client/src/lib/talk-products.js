// client/src/lib/talk-products.js
//
// The talk-first pest Complete sheet (owner 2026-12-26): it opens with no products, the technician says what was used, and
// the list fills in. Pure helpers: what "the usual" means, and which house-mix rows the words bring.
//
//   - "the usual" is the whole house mix, less Taurus at a home already at its yearly limit;
//   - a house-mix product that is named comes sized for the home's linear feet, unless an amount was said for it;
//   - Crosscheck is mixed with the surfactant, so naming Crosscheck brings it. Taurus alone never does;
//   - nothing else is ever added.
import { PEST_DEFAULT_MIX, pestDefaultMixSelections } from './pest-default-mix';
import { applyPropertySizedPestRows } from './fast-complete-dosage';
import { pickedFeetByStop, shownFeetByStop } from './pest-tanks';

const USUAL_RE = /\b(?:the|our|my|did)\s+usual\b|\busual\s+(?:mix|spray|treatment|outside|exterior|perimeter|service|products?)\b|\bhouse\s+mix\b/i;
const NOT_BEFORE_RE = /\b(?:not|no|never|without|skipped|skip|instead\s+of|except|didn['’]?t|did\s+not|couldn['’]?t|could\s+not|wasn['’]?t)\b[^.;!?]{0,30}$/i;
const FEET_RE = /\b(?:linear|square)(?:\s+(?:linear|square))*\s+f(?:ee|oo)t(?:age)?\b/i;
const FILLER_RE = /\b(?:i|we|it|a|an|and|the|our|my|did|do|used|using|sprayed|spray|treated|put|down|applied|applying|based|on|by|from|of|with|for|to|as|home|house|homes|whole|around|outside|exterior|perimeter|mix|treatment|service|products?|today|same|all)\b|[^a-z0-9]+/gi;
// The words say only this: nothing is left that could be a product or an amount.
const isOnly = (heard, re) => re.test(heard) && !heard.replace(re, ' ').replace(FILLER_RE, '');

/** True when the note says the usual mix went down. "Didn't do the usual" does not. */
export function saysUsualMix(note) {
  return String(note || '').split(/[.;!?\n]+/).some((sentence) => {
    const match = USUAL_RE.exec(sentence);
    return !!match && !NOT_BEFORE_RE.test(sentence.slice(0, match.index));
  });
}

const mixKeyOf = (name) => PEST_DEFAULT_MIX.find(({ pattern }) => pattern.test(String(name || '').trim()))?.key || null;

/** The house mix as rows sized for this home. `makeRow(product, totalAmount)` is the sheet's own row. */
export function sizedHouseMix(ctx, makeRow) {
  const rows = pestDefaultMixSelections(ctx.products).map(({ product, totalAmount }) => makeRow(product, totalAmount));
  const stop = ctx.visit?.id;
  return applyPropertySizedPestRows(rows, {
    shownFeet: pickedFeetByStop.get(stop) || shownFeetByStop.get(stop),
    propertySizedAutofill: ctx.propertySizedAutofill,
    dosageHints: ctx.dosageHints,
  });
}

/**
 * The server's fill with what the words bring along: the usual mix, and Crosscheck's surfactant. `usualIds` are the
 * products "the usual" stands for at this home; `mix` the whole house mix; `rows` what is on the sheet now.
 */
export function withTalkRules(fill, { note, usualIds, mix, rows }) {
  const id = (value) => String(value);
  const usual = saysUsualMix(note);
  const onSheet = new Set(rows.map((row) => id(row.productId)));
  const products = (fill.products || []).map((product) => ({ ...product, sameAsLast: false }));
  const said = new Set(products.map((product) => id(product.productId)));
  const bring = (row) => {
    const key = id(row.productId);
    if (said.has(key) || onSheet.has(key)) return;
    said.add(key);
    products.push({ productId: key, heard: 'usual', amount: null, unit: null, method: '', sameAsLast: false });
  };
  if (usual) mix.filter((row) => usualIds.has(id(row.productId))).forEach(bring);
  const byKey = (key) => mix.find((row) => mixKeyOf(row.name) === key);
  const crosscheck = byKey('crosscheck');
  const surfactant = byKey('surfactant');
  // Only as Crosscheck goes on: a surfactant the technician took off stays off.
  if (crosscheck && surfactant && said.has(id(crosscheck.productId)) && !onSheet.has(id(crosscheck.productId))) bring(surfactant);
  // "The usual" is answered above, and "by linear feet" is only how the amounts are worked out: neither is left to check.
  const settled = (heard) => (usual && isOnly(heard, USUAL_RE)) || isOnly(heard, FEET_RE);
  // The house mix first, in its own order (surfactant under Crosscheck), then what was used on a spot.
  const place = (product) => { const at = mix.findIndex((row) => id(row.productId) === id(product.productId)); return at < 0 ? mix.length : at; };
  products.sort((a, b) => place(a) - place(b));
  return { ...fill, products, unclear: (fill.unclear || []).filter((item) => !settled(String(item?.heard || ''))) };
}

/** A house-mix product picked from the list, sized like a spoken one, Crosscheck with its surfactant. Null for any other. */
export function pickedRows(mix, product) {
  const row = mix.find((item) => String(item.productId) === String(product.id));
  if (!row) return null;
  return mixKeyOf(row.name) === 'crosscheck' ? mix.filter((item) => item === row || mixKeyOf(item.name) === 'surfactant') : [row];
}

/** Whether a read changed the list the technician is about to send. */
export function listChanged(before, after) {
  const key = (rows) => rows.filter((row) => row.active).map((row) => `${row.productId}|${row.totalAmount}|${row.amountUnit}`).join();
  return key(before) !== key(after);
}
