// client/src/lib/talk-products.js
//
// The talk-first pest Complete sheet (owner 2026-12-26): it opens on the usual mix, the technician says what was used, and
// the list follows the words. Pure helpers: what "the usual" means, and which house-mix rows the words bring or take off.
//
//   - "the usual" is the whole house mix, less Navigator at a home already at its yearly limit;
//   - a house-mix product that is named comes sized for the home's linear feet, unless an amount was said for it;
//   - Crosscheck is mixed with the surfactant, so naming Crosscheck brings it. Taurus alone never does;
//   - the mix the sheet or the words put on (`fromMix`) follows the note: words that name part of it, or say the usual was not
//     done, take the rest back off;
//   - Navigator and Taurus are the same foundation spray: naming one takes the other off the mix;
//   - nothing else is ever added.
import { pestDefaultMixSelections } from './pest-default-mix';
import { applyPropertySizedPestRows, houseMixKey } from './fast-complete-dosage';
import { inOneUnit } from './pest-sheet-rows';
import { pickedFeetByStop, shownFeetByStop } from './pest-tanks';
import { atMixedRate } from './spray-gallons';
import { amountByHand } from './fast-complete-voice-plan';
import { isFoundationProduct } from './taurus-yearly-limit';

const USUAL_RE = /\b(?:the|our|my|did)\s+usual\b|\busual\s+(?:mix|spray|treatment|outside|exterior|perimeter|service|products?)\b|\bhouse\s+mix\b/i;
const NOT_BEFORE_RE = /\b(?:not|no|never|without|skipped|skip|instead\s+of|except|didn['’]?t|did\s+not|couldn['’]?t|could\s+not|wasn['’]?t)\b[^.;!?]{0,30}$/i;
// "The usual was not used", another visit, or a plan: not what went down today. "Same as last time" is today.
const NOT_AFTER_RE = /^[^.;!?,]{0,20}?(?:\b(?:was|were|is|did|had)\s+not\b|\b(?:was|were|is|did|had)n['’]?t\b|\bnot\s+(?:used|done|needed|applied)\b)/i;
const SAME_AS_LAST_RE = /\bsame\s+(?:thing\s+)?as\s+(?:the\s+)?last\s+(?:time|visit)\b/gi;
const OTHER_VISIT_RE = /\b(?:last|next|previous|prior)\s+(?:time|visit|week|month|quarter|service)\b|\b(?:yesterday|tomorrow|usually|normally|if|when|unless|will|would|should|could|needs?\s+to|going\s+to|wants?|plan)\b|['’]ll\b/i;
const FEET_RE = /\b(?:linear|square)(?:\s+(?:linear|square))*\s+f(?:ee|oo)t(?:age)?\b/i;
const FILLER_RE = /\b(?:i|we|it|a|an|and|the|our|my|did|do|used|using|sprayed|spray|treated|put|down|applied|applying|based|on|by|from|of|with|for|to|as|home|house|homes|whole|around|outside|exterior|perimeter|mix|treatment|service|products?|today|same|all)\b|[^a-z0-9]+/gi;

const sentencesOf = (note) => String(note || '').split(/[.;!?\n]+/);

// "Didn't do the usual", "the usual was not used". "Will do the usual next visit" says nothing of today, and "didn't see the
// usual spiders" nothing of the mix.
const USUAL_THING_RE = /^\s+(?!(?:mix|spray|treatment|outside|exterior|perimeter|service|products?|was|were|is|did|had|today|this|because|since|as|so|and|but|at|on|due)\b|\w+n['’]?t\b)\w/i;
function saysNoUsualMix(note) {
  return sentencesOf(note).some((sentence) => {
    const match = USUAL_RE.exec(sentence);
    return !!match && !USUAL_THING_RE.test(sentence.slice(match.index + match[0].length)) && !OTHER_VISIT_RE.test(sentence.replace(SAME_AS_LAST_RE, ''))
      && (NOT_BEFORE_RE.test(sentence.slice(0, match.index)) || NOT_AFTER_RE.test(sentence.slice(match.index + match[0].length)));
  });
}

/** True when the note says the usual mix went down on this visit. "Didn't do the usual" does not. */
export function saysUsualMix(note) {
  return sentencesOf(note).some((sentence) => {
    const match = USUAL_RE.exec(sentence);
    return !!match && !NOT_BEFORE_RE.test(sentence.slice(0, match.index)) && !NOT_AFTER_RE.test(sentence.slice(match.index + match[0].length))
      && !OTHER_VISIT_RE.test(sentence.replace(SAME_AS_LAST_RE, ''));
  });
}

const MIX_NAMES = {
  taurus: /\b(?:navigator|taurus|fipronil|termidor)\b/gi,
  crosscheck: /\b(?:cross\W?\s?check|bifenthrin)\b/gi,
  surfactant: /\b(?:surfactant|sticker|nis)\b/gi,
};
// The words just before or after a name that say it was left out: "no Taurus", "except Taurus and surfactant", "Taurus was not used".
const USE_WORDS = String.raw`the|any|our|my|use|used|using|do|spray|sprayed|apply|applied|need|put|down|sc|plus|or|nor|navigator|taurus|crosscheck|surfactant`;
const OUT_BEFORE_RE = new RegExp(String.raw`\b(?:(?:no|not|skip(?:ped|ping)?|out\s+of|instead\s+of|\w+n['’]?t)(?:\s+(?:${USE_WORDS}))*|(?:without|except(?:\s+for)?|minus|(?:left|leave|leaving)\s+out)(?:\s+(?:${USE_WORDS}|and))*)\s+$`, 'i');
const OUT_AFTER_RE = /^(?:\s+(?:sc|plus))?\s+(?:out\b|(?:was|is|were)\s+(?:not|left\s+out|skipped|out)\b|(?:was|is|were)n['’]?t\b)/i;
// "No Taurus inside" says where, not that none was used.
const SOME_PLACE_RE = /^(?:\s+(?:sc|plus))?\s+(?:inside|indoors|outside|interior|exterior|by|near|around|along|at|(?:in|on)\s+(?!(?:this|today|the\s+(?:mix|tank|visit))\b))/i;
// "The usual minus …": what comes off must be a product of the mix or a place, or the usual is not known.
const EXCEPT_RE = /\b(?:except(?:\s+for)?|minus|without)\s+(?:for\s+|the\s+|any\s+|in\s+|on\s+)*(.*)$/i;
const PLACE_RE = /^(?:(?:back|front|left|right|north|south|east|west|inside|interior|garage|lanai|patio|pool|side|gated)\b|yard\b|eaves\b)/i;

// "Will not use Crosscheck next visit", "last time, no Taurus": about another visit, so it says nothing of today's list.
const CLAUSE_END_RE = /[,:]|\b(?:but|because|since|until|till|which|that|so|then)\b/i;
const NOT_TODAY_RE = /\b(?:last|next|previous|prior)\s+(?:time|visit|week|month|quarter|service)\b|\b(?:yesterday|tomorrow|usually|normally|will|won['’]?t|going\s+to)\b|['’]ll\b/i;
const OTHER_VISIT_FIRST_RE = /^\s*(?:(?:on|at|for|the)\s+)*(?:last|next|previous|prior)\s+(?:time|visit|week|month|quarter|service)\b/i;
function isAnotherVisit(sentence, at) {
  const words = sentence.replace(SAME_AS_LAST_RE, (same) => ' '.repeat(same.length));
  const clause = `${words.slice(0, at).split(CLAUSE_END_RE).pop()}${words.slice(at).split(CLAUSE_END_RE)[0]}`;
  return OTHER_VISIT_FIRST_RE.test(words) || (NOT_TODAY_RE.test(clause) && !/\b(?:today|this\s+(?:time|visit))\b/i.test(clause));
}

// A product is left out when some mention says so and no other mention says it was used.
function isLeftOut(note, name) {
  const mentions = sentencesOf(note).flatMap((sentence) => [...sentence.matchAll(name)].filter((match) => !isAnotherVisit(sentence, match.index)).map((match) => {
    const after = sentence.slice(match.index + match[0].length);
    return (OUT_BEFORE_RE.test(sentence.slice(0, match.index)) || OUT_AFTER_RE.test(after)) && !SOME_PLACE_RE.test(after);
  }));
  return mentions.length > 0 && mentions.every(Boolean);
}

/** The house-mix products the note says were left out, and whether it leaves out something it does not make clear. */
function leftOutOfMix(note) {
  const keys = new Set(Object.keys(MIX_NAMES).filter((key) => isLeftOut(note, MIX_NAMES[key])));
  const unknown = sentencesOf(note).some((sentence) => {
    const rest = USUAL_RE.test(sentence) && EXCEPT_RE.exec(sentence)?.[1];
    return !!rest && !PLACE_RE.test(rest) && !Object.values(MIX_NAMES).some((name) => rest.search(name) >= 0);
  });
  return { keys, unknown };
}

// The words of a "?" with everything the note already answers taken out: the usual, a product left out, the linear feet.
const LEFT_OUT_WORDS_RE = /\b(?:but|no|not|without|except|minus|skip(?:ped|ping)?|left|leave|leaving|out|ran|was|is|were|\w+n['’]t|needed|need|time|visit)\b/gi;
function isAnswered(heard, usual, leftOut) {
  let rest = heard.replace(FEET_RE, ' ');
  if (usual) rest = rest.replace(USUAL_RE, ' ');
  for (const key of leftOut.keys) rest = rest.replace(MIX_NAMES[key], ' ');
  if (rest === heard) return false;
  return !rest.replace(LEFT_OUT_WORDS_RE, ' ').replace(FILLER_RE, '');
}

/** What every other visit gets: the words bring nothing along, and a picked product is the sheet's own row. */
export const NO_TALK = { on: false, rowFor: () => null, pick: () => null, rules: (fill, note, rows) => ({ ...fill, kept: rows, dropped: [] }), planCtx: (ctx) => ctx };


/** The house mix as rows sized for this home. `makeRow(product, totalAmount)` is the sheet's own row. */
export function sizedHouseMix(ctx, makeRow) {
  const stop = ctx.visit?.id;
  const rows = atMixedRate(pestDefaultMixSelections(ctx.products).map(({ product, totalAmount }) => inOneUnit(makeRow(product, totalAmount))), stop);
  return applyPropertySizedPestRows(rows, {
    shownFeet: pickedFeetByStop.get(stop) || shownFeetByStop.get(stop),
    propertySizedAutofill: ctx.propertySizedAutofill,
    dosageHints: ctx.dosageHints,
  });
}

/**
 * The server's fill with what the words bring along: the usual mix, and Crosscheck's surfactant. `usualIds` are the
 * products "the usual" stands for at this home; `mix` the whole house mix; `rows` what is on the sheet now. A corrected note
 * ("the usual, but no Taurus") also takes a row off: `dropped` are those ids, `kept` the rows that stay. `catalog` is every
 * product the sheet knows, so a Taurus bottle that is not in the mix still counts as the foundation spray.
 */
export function withTalkRules(fill, { note, usualIds, mix, rows, catalog = [] }) {
  const id = (value) => String(value);
  const leftOut = leftOutOfMix(note);
  const usual = saysUsualMix(note) && !leftOut.unknown;
  const onSheet = new Set(rows.map((row) => id(row.productId)));
  const inMix = new Set(mix.map((row) => id(row.productId)));
  const keyOf = new Map([...catalog.filter(isFoundationProduct).map((product) => [id(product.id), 'taurus']), ...mix.map((row) => [id(row.productId), houseMixKey(row.name)])]);
  // The server's reader can still name a product that was only said to be left out ("the usual except Taurus").
  const used = (product) => product.amount || !leftOut.keys.has(keyOf.get(id(product.productId)));
  // The house mix is sized for this home; anything else keeps "same as last time".
  const products = (fill.products || []).filter(used).map((product) => (inMix.has(id(product.productId)) ? { ...product, sameAsLast: false } : product));
  const said = new Set(products.map((product) => id(product.productId)));
  // The surfactant only rides with Crosscheck.
  const without = (key) => leftOut.keys.has(keyOf.get(key)) || (keyOf.get(key) === 'surfactant' && leftOut.keys.has('crosscheck'));
  // The other foundation bottle was named, so the mix's own did not go down.
  const replaced = (key) => keyOf.get(key) === 'taurus' && [...said].some((other) => keyOf.get(other) === 'taurus');
  const contradicted = rows.filter((row) => row.active !== false && !said.has(id(row.productId)) && (without(id(row.productId)) || (row.fromMix && replaced(id(row.productId)))));
  // An amount the technician set by hand is theirs: that one is asked about.
  const dropped = contradicted.filter((row) => !amountByHand(row)).map((row) => id(row.productId));
  // Words that name what was used replace the mix on the sheet; a note that names none of it leaves it there.
  const named = products.some((product) => keyOf.has(id(product.productId)));
  const crosscheckSaid = [...said].some((key) => keyOf.get(key) === 'crosscheck');
  const stands = (row) => said.has(id(row.productId)) || amountByHand(row) || (crosscheckSaid && houseMixKey(row.name) === 'surfactant');
  if (!usual && (named || saysNoUsualMix(note))) {
    dropped.push(...rows.filter((row) => row.fromMix && row.active !== false && !stands(row)).map((row) => id(row.productId)).filter((key) => !dropped.includes(key)));
  }
  const bring = (row) => {
    const key = id(row.productId);
    if (said.has(key) || onSheet.has(key) || without(key) || replaced(key)) return;
    said.add(key);
    products.push({ productId: key, heard: 'usual', amount: null, unit: null, method: '', sameAsLast: false });
  };
  if (usual) mix.filter((row) => usualIds.has(id(row.productId))).forEach(bring);
  const byKey = (key) => mix.find((row) => houseMixKey(row.name) === key);
  const crosscheck = byKey('crosscheck');
  const surfactant = byKey('surfactant');
  // Only as Crosscheck goes on: a surfactant the technician took off stays off.
  if (crosscheck && surfactant && said.has(id(crosscheck.productId)) && !onSheet.has(id(crosscheck.productId))) bring(surfactant);
  // The house mix first, in its own order (surfactant under Crosscheck), then what was used on a spot.
  const place = (product) => { const at = mix.findIndex((row) => id(row.productId) === id(product.productId)); return at < 0 ? mix.length : at; };
  products.sort((a, b) => place(a) - place(b));
  const unclear = (fill.unclear || []).filter((item) => !isAnswered(String(item?.heard || ''), usual, leftOut));
  const asked = contradicted.filter((row) => amountByHand(row)).map((row) => ({ heard: row.name, reason: 'negated_product' }));
  return { ...fill, products, unclear: [...unclear, ...asked], dropped, kept: rows.filter((row) => !dropped.includes(id(row.productId))) };
}

/** A house-mix product picked from the list, sized like a spoken one, Crosscheck with its surfactant. Null for any other. */
export function pickedRows(mix, product) {
  const row = mix.find((item) => String(item.productId) === String(product.id));
  if (!row) return null;
  return houseMixKey(row.name) === 'crosscheck' ? mix.filter((item) => item === row || houseMixKey(item.name) === 'surfactant') : [row];
}

/** Whether a read changed the list the technician is about to send. */
export function listChanged(before, after) {
  const key = (rows) => rows.filter((row) => row.active).map((row) => `${row.productId}|${row.totalAmount}|${row.amountUnit}`).join();
  return key(before) !== key(after);
}
