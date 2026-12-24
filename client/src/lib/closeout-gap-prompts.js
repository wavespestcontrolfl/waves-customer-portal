/**
 * Pure deterministic ($0) helpers for Phase 2 One-Breath Stop Closeout:
 * - Missing-field gap prompts derived from real sheet holds
 * - Deterministic slot parser for 1-tap follow-up voice answers (no extra LLM call)
 * - Client-side leftover explicit office-note marker check
 * - Deterministic note hash for 1-settled-run caching
 */

import { UNIT_CHOICES } from './fast-complete-products';

const EXPLICIT_OFFICE_MARKER_RE = /(?:^|[\s.!?,;:-])(?:(?:office|internal|dispatch)\s+notes?\s*[:\-–—]\s*|note\s+(?:to|for)(?:\s+the)?\s+(?:office|dispatch)\s*[:\-–—]\s*|(?:(?:office|internal|dispatch)\s+note|note\s+(?:to|for)(?:\s+the)?\s+(?:office|dispatch))(?:\s*,\s*|\s+))/gi;
const PROSE_BEFORE_OFFICE_RE = /\b(?:the|a|an|my|our|your|their|this|that|per|from|in|on|of|see|saw|read|check|checked|left|leave|leaving|previous|prior|last|old)\s*$/i;
const GAP_NEGATION_RE = /\b(?:not|no|never|don'?t|didn'?t|actually|wait|scratch)\b/i;

const ONES_WORDS = Object.freeze({
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
});
const TENS_WORDS = Object.freeze({
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
});
const WORD_NUMS = Object.freeze({
  quarter: 0.25, half: 0.5, third: 0.33,
  ...ONES_WORDS, ...TENS_WORDS,
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
});

const UNIT_MATCHERS = Object.freeze([
  ['fl_oz', /\b(?:fl\.?\s*oz|fluid\s+ounces?)\b/i],
  ['gal', /\b(?:gallons?|gals?)\b/i],
  ['tsp', /\b(?:teaspoons?|tsps?)\b/i],
  ['oz', /\b(?:ounces?|oz)\b/i],
  ['lb', /\b(?:pounds?|lbs?)\b/i],
  ['g', /\b(?:grams?|g)\b/i],
  ['each', /\b(?:each|stations?|traps?|blocks?|tubes?)\b/i],
]);

const METHOD_MATCHERS = Object.freeze([
  ['perimeter_spray', /\b(?:perimeter|foundation|band)\b/i],
  ['spot_treatment', /\b(?:spot(?:\s+treat\w*)?|crack|crevice)\b/i],
  ['bait_placement', /\b(?:bait|gel|station)\b/i],
  ['granular_broadcast', /\b(?:granul\w*|spreader)\b/i],
  ['broadcast_spray', /\b(?:broadcast|blanket)\b/i],
  ['fog_ulv', /\b(?:fog|ulv|mist\w*)\b/i],
  ['soil_drench', /\b(?:drench|trench)\b/i],
]);

export function hashCloseoutNote(note) {
  const s = String(note || '').trim().replace(/\s+/g, ' ').toLowerCase();
  if (!s) return '';
  let h = 2166136261;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${s.length}:${(h >>> 0).toString(36)}`;
}

export function hasLeftoverOfficeMarker(note) {
  const s = String(note || '');
  EXPLICIT_OFFICE_MARKER_RE.lastIndex = 0;
  let match = EXPLICIT_OFFICE_MARKER_RE.exec(s);
  while (match) {
    const hasPunct = /[:\-–—]/.test(match[0]);
    const before = s.slice(0, match.index).trimEnd();
    if (hasPunct || !PROSE_BEFORE_OFFICE_RE.test(before)) return true;
    match = EXPLICIT_OFFICE_MARKER_RE.exec(s);
  }
  return false;
}

function rowUnitsForDimension(row) {
  const dimension = row?.dimension || row?.measure || 'liquid';
  if (Array.isArray(row?.units) && row.units.length) return { dimension, units: row.units };
  const choices = UNIT_CHOICES[dimension] || UNIT_CHOICES.liquid;
  return { dimension, units: choices.map((c) => c.value) };
}

function promptForRow(row, hasAmountFn, needsMethodFn) {
  if (typeof hasAmountFn === 'function' && !hasAmountFn(row)) {
    const { dimension, units } = rowUnitsForDimension(row);
    return {
      id: `amount:${row.productId}`,
      slot: 'amount',
      productId: row.productId,
      productName: row.name,
      dimension,
      measure: dimension,
      units,
      ...(dimension === 'block'
        ? { prompt: `How many blocks of ${row.name} in all?`, hint: 'Say the count, like "eight blocks"' }
        : { prompt: `How much ${row.name} did you apply?`, hint: 'Say the amount and unit (e.g. "1.5 gallons" or "4 oz")' }),
    };
  }
  if (typeof needsMethodFn === 'function' && needsMethodFn(row)) {
    return {
      id: `method:${row.productId}`,
      slot: 'method',
      productId: row.productId,
      productName: row.name,
      allowedMethods: Array.isArray(row.allowedMethods) ? row.allowedMethods : null,
      prompt: `How did you apply ${row.name}?`,
      hint: 'Say perimeter spray, spot treatment, bait, or granules',
    };
  }
  return null;
}

export function buildCloseoutGapPrompts({ activeRows = [], needsProduct = false, hasAmountFn, needsMethodFn } = {}) {
  const rows = Array.isArray(activeRows) ? activeRows : [];
  if (needsProduct && !rows.length) {
    return [{
      id: 'product',
      slot: 'product',
      prompt: 'Which product did you use?',
      hint: 'Say the product and amount (e.g. "Taurus SC, 1 gallon")',
    }];
  }
  const prompts = [];
  for (const row of rows) {
    const item = promptForRow(row, hasAmountFn, needsMethodFn);
    if (item) prompts.push(item);
    if (prompts.length >= 2) break;
  }
  return prompts;
}

const FRACTION_PHRASES = Object.freeze([
  [/^two[-\s]thirds?$/, 0.67],
  [/^three[-\s](?:quarters?|fourths?)$/, 0.75],
  [/^(?:one|a)[-\s]third$/, 0.33],
  [/^(?:one|a)[-\s](?:quarter|fourth)$/, 0.25],
  [/^(?:one|a)[-\s]half$/, 0.5],
]);
const LEAD_FILLER_RE = /^(?:(?:i|we)\s+)?(?:applied|used|put\s+down|sprayed|placed|about|around|roughly|just|only|maybe|like|it'?s|was|were)\s+/i;

function parseExactQuantityPhrase(phrase) {
  const s = String(phrase || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!s) return null;
  if (/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(s)) return Number(s);
  const frac = /^(\d+)\s*\/\s*(\d+)$/.exec(s);
  if (frac && Number(frac[2]) > 0) return Math.round((Number(frac[1]) / Number(frac[2])) * 100) / 100;
  const mixed = /^(one|two|three|four|five|six|seven|eight|nine|ten|\d+)\s+and\s+a\s+half$/.exec(s);
  if (mixed) {
    const base = /^\d+$/.test(mixed[1]) ? Number(mixed[1]) : WORD_NUMS[mixed[1]];
    return base > 0 ? base + 0.5 : null;
  }
  const fp = FRACTION_PHRASES.find(([re]) => re.test(s));
  if (fp) return fp[1];
  const compound = /^(twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)[-\s]+(one|two|three|four|five|six|seven|eight|nine)$/.exec(s);
  if (compound) return TENS_WORDS[compound[1]] + ONES_WORDS[compound[2]];
  return Object.prototype.hasOwnProperty.call(WORD_NUMS, s) ? WORD_NUMS[s] : null;
}

function findUnitMatch(raw) {
  for (const [code, re] of UNIT_MATCHERS) {
    const match = re.exec(raw);
    if (match) return { code, index: match.index, end: match.index + match[0].length };
  }
  return null;
}

function hasAmbiguousTrailingUnit(raw, unitEnd) {
  const after = raw.slice(unitEnd).trim();
  if (!after) return false;
  if (/\b(?:per|each|every)\b|\//i.test(after)) return true;
  return UNIT_MATCHERS.some(([, re]) => re.test(after));
}

function resolveUnitForSlot(unitCode, promptItem) {
  let unit = unitCode;
  if (!unit) return null;
  const dimension = promptItem?.dimension || promptItem?.measure || 'liquid';
  if (unit === 'oz' && dimension === 'liquid') unit = 'fl_oz';
  const allowed = Array.isArray(promptItem?.units) && promptItem.units.length
    ? promptItem.units
    : (UNIT_CHOICES[dimension] || UNIT_CHOICES.liquid).map((c) => c.value);
  return allowed.includes(unit) ? unit : null;
}

function extractLeadingQuantityPhrase(raw, unitIndex) {
  let qty = raw.slice(0, unitIndex).replace(/\bof(?:\s+(?:a|an))?\s*$/i, '').trim();
  while (LEAD_FILLER_RE.test(qty)) qty = qty.replace(LEAD_FILLER_RE, '').trim();
  return qty;
}

function parseAmountGapAnswer(promptItem, raw) {
  if (GAP_NEGATION_RE.test(raw)) return { matched: false };
  // bait is answered "eight blocks" and no more: "four stations" is where they went, "two blocks a box" is a rate
  if (promptItem.dimension === 'block' ? !/\bblocks?\W*$/i.test(raw) : /\bblocks?\b/i.test(raw)) return { matched: false };
  const unitHit = findUnitMatch(raw);
  if (!unitHit || hasAmbiguousTrailingUnit(raw, unitHit.end)) return { matched: false };
  const unit = resolveUnitForSlot(unitHit.code, promptItem);
  const amount = parseExactQuantityPhrase(extractLeadingQuantityPhrase(raw, unitHit.index));
  if (!(amount > 0) || amount > 500 || !unit) return { matched: false };
  return {
    matched: true,
    slot: 'amount',
    productId: promptItem.productId,
    patch: { totalAmount: String(amount), amountUnit: unit },
    heard: raw.slice(0, 120),
  };
}

function parseMethodGapAnswer(promptItem, raw) {
  const allowed = Array.isArray(promptItem.allowedMethods) && promptItem.allowedMethods.length ? promptItem.allowedMethods : null;
  const hit = METHOD_MATCHERS.find(([code, re]) => re.test(raw) && (!allowed || allowed.includes(code)));
  return hit
    ? { matched: true, slot: 'method', productId: promptItem.productId, patch: { method: hit[0] }, heard: raw.slice(0, 120) }
    : { matched: false };
}

/**
 * Deterministically parses a short follow-up voice answer for a known missing
 * slot (amount or method) with zero LLM call.
 */
export function parseDeterministicGapAnswer(promptItem, transcript) {
  const raw = String(transcript || '').trim();
  if (!promptItem || !raw) return { matched: false };
  if (promptItem.slot === 'amount') return parseAmountGapAnswer(promptItem, raw);
  if (promptItem.slot === 'method') return parseMethodGapAnswer(promptItem, raw);
  return { matched: false };
}
