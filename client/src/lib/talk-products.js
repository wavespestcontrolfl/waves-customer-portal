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
// "The usual was not used", another visit, or a plan: not what went down today. "Same as last time" is today.
const NOT_AFTER_RE = /^[^.;!?,]{0,20}?(?:\b(?:was|were|is|did|had)\s+not\b|\b(?:was|were|is|did|had)n['’]?t\b|\bnot\s+(?:used|done|needed|applied)\b)/i;
const SAME_AS_LAST_RE = /\bsame\s+(?:thing\s+)?as\s+(?:the\s+)?last\s+(?:time|visit)\b/gi;
const OTHER_VISIT_RE = /\b(?:last|next|previous|prior)\s+(?:time|visit|week|month|quarter|service)\b|\b(?:yesterday|tomorrow|usually|normally|if|when|unless|will|would|should|could|needs?\s+to|going\s+to|wants?|plan)\b|['’]ll\b/i;
const FEET_RE = /\b(?:linear|square)(?:\s+(?:linear|square))*\s+f(?:ee|oo)t(?:age)?\b/i;
const FILLER_RE = /\b(?:i|we|it|a|an|and|the|our|my|did|do|used|using|sprayed|spray|treated|put|down|applied|applying|based|on|by|from|of|with|for|to|as|home|house|homes|whole|around|outside|exterior|perimeter|mix|treatment|service|products?|today|same|all)\b|[^a-z0-9]+/gi;
// The words say only this: nothing is left that could be a product or an amount.
const isOnly = (heard, re) => re.test(heard) && !heard.replace(re, ' ').replace(FILLER_RE, '');

const sentencesOf = (note) => String(note || '').split(/[.;!?\n]+/);

/** True when the note says the usual mix went down on this visit. "Didn't do the usual" does not. */
export function saysUsualMix(note) {
  return sentencesOf(note).some((sentence) => {
    const match = USUAL_RE.exec(sentence);
    return !!match && !NOT_BEFORE_RE.test(sentence.slice(0, match.index)) && !NOT_AFTER_RE.test(sentence.slice(match.index + match[0].length))
      && !OTHER_VISIT_RE.test(sentence.replace(SAME_AS_LAST_RE, ''));
  });
}

const LEFT_OUT = String.raw`\b(?:no|not|without|except(?:\s+for)?|minus|skip(?:ped)?|left\s+out|leave\s+out|did\s+not|didn['’]?t)\b[^.;!?,]{0,25}?`;
const LEFT_OUT_OF_MIX = {
  taurus: new RegExp(`${LEFT_OUT}\\b(?:taurus|fipronil|termidor)`, 'i'),
  crosscheck: new RegExp(`${LEFT_OUT}\\b(?:cross\\W?\\s?check|bifenthrin)`, 'i'),
  surfactant: new RegExp(`${LEFT_OUT}\\b(?:surfactant|sticker|nis)\\b`, 'i'),
};
// "The usual minus …": what comes off must be a product of the mix or a place, or the usual is not known.
const EXCEPT_RE = /\b(?:except(?:\s+for)?|minus|without)\s+(?:for\s+|the\s+|any\s+|in\s+|on\s+)*(.*)$/i;
const PLACE_RE = /^(?:(?:back|front|left|right|north|south|east|west|inside|interior|garage|lanai|patio|pool|side|gated)\b|yard\b|eaves\b)/i;

/** The house-mix products the note says were left out, and whether it leaves out something it does not make clear. */
function leftOutOfMix(note) {
  const keys = new Set(Object.keys(LEFT_OUT_OF_MIX).filter((key) => sentencesOf(note).some((sentence) => LEFT_OUT_OF_MIX[key].test(sentence))));
  // The surfactant only rides with Crosscheck.
  if (keys.has('crosscheck')) keys.add('surfactant');
  const unknown = sentencesOf(note).some((sentence) => {
    const rest = USUAL_RE.test(sentence) && EXCEPT_RE.exec(sentence)?.[1];
    return !!rest && !PLACE_RE.test(rest) && !Object.values(LEFT_OUT_OF_MIX).some((re) => re.test(sentence));
  });
  return { keys, unknown };
}

/** What every other visit gets: the words bring nothing along, and a picked product is the sheet's own row. */
export const NO_TALK = { on: false, usual: () => [], rowFor: () => null, pick: () => null, rules: (fill) => fill, planCtx: (ctx) => ctx };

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
  const leftOut = leftOutOfMix(note);
  const usual = saysUsualMix(note) && !leftOut.unknown;
  const onSheet = new Set(rows.map((row) => id(row.productId)));
  const products = (fill.products || []).map((product) => ({ ...product, sameAsLast: false }));
  const said = new Set(products.map((product) => id(product.productId)));
  const bring = (row) => {
    const key = id(row.productId);
    if (said.has(key) || onSheet.has(key) || leftOut.keys.has(mixKeyOf(row.name))) return;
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
