/**
 * Pure deterministic ($0) helpers for Phase 2 One-Breath Stop Closeout:
 * - Missing-field gap prompts derived from real sheet holds
 * - Deterministic slot parser for 1-tap follow-up voice answers (no extra LLM call)
 * - Client-side leftover explicit office-note marker check
 * - Deterministic note hash for 1-settled-run caching
 */

const EXPLICIT_OFFICE_MARKER_RE = /(?:^|[\s.!?,;:-])(?:(?:office|internal|dispatch)\s+notes?\s*[:\-–—]\s*|note\s+(?:to|for)(?:\s+the)?\s+(?:office|dispatch)\s*[:\-–—]\s*|(?:(?:office|internal|dispatch)\s+note|note\s+(?:to|for)(?:\s+the)?\s+(?:office|dispatch))(?:\s*,\s*|\s+))/gi;
const PROSE_BEFORE_OFFICE_RE = /\b(?:the|a|an|my|our|your|their|this|that|per|from|in|on|of|see|saw|read|check|checked|left|leave|leaving|previous|prior|last|old)\s*$/i;
const GAP_NEGATION_RE = /\b(?:not|no|never|don'?t|didn'?t|actually|wait|scratch)\b/i;

const WORD_NUMS = Object.freeze({
  quarter: 0.25,
  half: 0.5,
  third: 0.33,
  one: 1, two: 2, three: 3, four: 4, five: 5,
  six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, fifteen: 15, twenty: 20,
  twentyfive: 25, thirty: 30, forty: 40, fifty: 50,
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

function promptForRow(row, hasAmountFn, needsMethodFn) {
  if (typeof hasAmountFn === 'function' && !hasAmountFn(row)) {
    return {
      id: `amount:${row.productId}`,
      slot: 'amount',
      productId: row.productId,
      productName: row.name,
      measure: row.measure || 'liquid',
      units: Array.isArray(row.units) ? row.units : null,
      prompt: `How much ${row.name} did you apply?`,
      hint: 'Say the amount and unit (e.g. "1.5 gallons" or "4 oz")',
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
  [/\btwo[-\s]thirds?\b/, 0.67],
  [/\bthree[-\s](?:quarters?|fourths?)\b/, 0.75],
  [/\b(?:one|a)[-\s](?:third)\b/, 0.33],
  [/\b(?:one|a)[-\s](?:quarter|fourth)\b/, 0.25],
  [/\b(?:one|a)[-\s]half\b/, 0.5],
]);

function parseSpokenAmountValue(raw) {
  const s = String(raw || '').toLowerCase().trim();
  const frac = /\b(\d+)\s*\/\s*(\d+)\b/.exec(s);
  if (frac && Number(frac[2]) > 0) return Math.round((Number(frac[1]) / Number(frac[2])) * 100) / 100;
  const mixedHalf = /\b(one|two|three|four|five|six|seven|eight|nine|ten|\d+)\s+and\s+a\s+half\b/.exec(s);
  if (mixedHalf) {
    const base = /^\d+$/.test(mixedHalf[1]) ? Number(mixedHalf[1]) : WORD_NUMS[mixedHalf[1]];
    return base > 0 ? base + 0.5 : null;
  }
  const phrase = FRACTION_PHRASES.find(([re]) => re.test(s));
  if (phrase) return phrase[1];
  const numMatches = [...s.matchAll(/(?:^|[^\d.])(\d+(?:\.\d+)?|\.\d+)\b/g)].map((m) => Number(m[1]));
  if (numMatches.length) return numMatches.length === 1 ? numMatches[0] : null;
  const wordHit = Object.entries(WORD_NUMS).find(([word]) => new RegExp(`\\b${word}\\b`).test(s));
  return wordHit ? wordHit[1] : null;
}

function resolveUnitForSlot(raw, promptItem) {
  let unit = null;
  for (const [code, re] of UNIT_MATCHERS) {
    if (re.test(raw)) {
      unit = code;
      break;
    }
  }
  if (!unit) return null;
  if (unit === 'oz' && promptItem?.measure === 'liquid') unit = 'fl_oz';
  if (Array.isArray(promptItem?.units) && promptItem.units.length && !promptItem.units.includes(unit)) return null;
  return unit;
}

/**
 * Deterministically parses a short follow-up voice answer for a known missing
 * slot (amount or method) with zero LLM call.
 */
export function parseDeterministicGapAnswer(promptItem, transcript) {
  const raw = String(transcript || '').trim();
  if (!promptItem || !raw) return { matched: false };

  if (promptItem.slot === 'amount') {
    if (GAP_NEGATION_RE.test(raw)) return { matched: false };
    const amount = parseSpokenAmountValue(raw);
    const unit = resolveUnitForSlot(raw, promptItem);
    if (!(amount > 0) || amount > 500 || !unit) return { matched: false };
    return {
      matched: true,
      slot: 'amount',
      productId: promptItem.productId,
      patch: { totalAmount: String(amount), amountUnit: unit },
      heard: raw.slice(0, 120),
    };
  }

  if (promptItem.slot === 'method') {
    for (const [code, re] of METHOD_MATCHERS) {
      if (!re.test(raw)) continue;
      if (Array.isArray(promptItem.allowedMethods) && promptItem.allowedMethods.length && !promptItem.allowedMethods.includes(code)) continue;
      return {
        matched: true,
        slot: 'method',
        productId: promptItem.productId,
        patch: { method: code },
        heard: raw.slice(0, 120),
      };
    }
  }
  return { matched: false };
}
