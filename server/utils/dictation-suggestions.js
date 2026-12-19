/**
 * Pure ($0, 0ms) tap-to-fix suggestions for staff dictation.
 *
 * Surfaces concise, high-signal chips for:
 *  - Capitalized words that look like phonetic mishearings of the active
 *    customer's verified name ("Thomas" -> "Toma").
 *  - Bare clock times without AM/PM ("at 7:30" -> "7:30 AM" / "7:30 PM").
 *
 * Never invents confidence scores or mutates text automatically.
 */

const MAX_SUGGESTIONS = 4;

const COMMON_CAP_WORDS = new Set([
  'the', 'this', 'that', 'there', 'then', 'they', 'their', 'these', 'those',
  'tomorrow', 'today', 'tonight', 'thanks', 'thank', 'time', 'total', 'treat',
  'treated', 'treatment', 'tuesday', 'thursday', 'monday', 'wednesday', 'friday',
  'saturday', 'sunday', 'morning', 'afternoon', 'evening', 'hello', 'good',
  'please', 'sorry', 'gate', 'door', 'code', 'garage', 'here', 'will', 'just',
  'back', 'also', 'when', 'what', 'where', 'your', 'with', 'from', 'have',
  'need', 'want', 'check', 'price', 'quote', 'invoice', 'waves', 'pest', 'lawn',
]);

const BARE_TIME_RE = /\b(at|around|by|before|after)\s+((?:1[0-2]|[1-9])(?::[0-5]\d)?)\b(?!:|\.\d|[-–—]|[¼½¾⅐-⅞]|\s*(?:\d+\s*\/|a\.?m\.?|p\.?m\.?|o'?clock|\/|%|\$|dollars?|bucks?|minutes?|mins?|hours?|hrs?|days?|weeks?|months?|years?|gallons?|gals?|fl\.?(?:\s*oz)?|fluid\s+ounces?|oz|ounces?|lbs?|pounds?|ml|milliliters?|liters?|grams?|g\b|kg|kilograms?|tbsp|tsp|tablespoons?|teaspoons?|cups?|pints?|pts?|quarts?|qts?|cc|mils?|psi|mph|sq\.?\s*ft|sqft|square\s+feet|linear\s+feet|acres?|ft|feet|inches?|in\.|per\b|percent|degrees?|°|and\s+(?:a\s+)?(?:half|quarter|three[- ]quarters?)|half|quarter|visits?|stops?|coats?|bags?|traps?|stations?|drops?|packets?|blocks?|blox|tubes?|bait|granules?|sprays?))/gi;

function firstWordMatchIndex(src, phrase) {
  const escaped = String(phrase).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`(?<!\\w)${escaped}(?!\\w)`).exec(src);
  return m ? m.index : -1;
}

function editDistance(a, b) {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i += 1) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j += 1) {
      const tmp = dp[j];
      dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1]);
      prev = tmp;
    }
  }
  return dp[n];
}

function collectVerifiedNames({ recordName, customerNames } = {}) {
  const raw = [];
  if (recordName?.firstName) raw.push(recordName.firstName);
  if (recordName?.lastName) raw.push(recordName.lastName);
  if (Array.isArray(customerNames)) raw.push(...customerNames);
  const seen = new Set();
  const out = [];
  for (const entry of raw) {
    for (const token of String(entry || '').match(/[A-Za-z]{3,}/g) || []) {
      const lower = token.toLowerCase();
      if (seen.has(lower) || COMMON_CAP_WORDS.has(lower)) continue;
      seen.add(lower);
      out.push(token);
    }
  }
  return out;
}

function nameSuggestions(text, verifiedNames) {
  if (!verifiedNames.length) return [];
  const src = String(text || '');
  const exactSet = new Set(verifiedNames.map((n) => n.toLowerCase()));
  const foundSeen = new Set();
  const out = [];
  for (const match of src.matchAll(/\b([A-Z][a-z]{2,})\b/g)) {
    const word = match[1];
    const lower = word.toLowerCase();
    if (foundSeen.has(lower) || exactSet.has(lower) || COMMON_CAP_WORDS.has(lower)) continue;
    if (firstWordMatchIndex(src, word) !== match.index) continue;
    const maxDist = lower.length <= 3 ? 1 : 2;
    const matches = verifiedNames.filter((cand) => {
      const cl = cand.toLowerCase();
      return cl[0] === lower[0] && Math.abs(cl.length - lower.length) <= 2 && editDistance(lower, cl) <= maxDist;
    });
    if (matches.length) {
      foundSeen.add(lower);
      out.push({ kind: 'name', found: word, options: matches.slice(0, 2) });
    }
  }
  return out;
}

function timeSuggestions(text) {
  const src = String(text || '');
  const seen = new Set();
  const out = [];
  for (const match of src.matchAll(BARE_TIME_RE)) {
    const phrase = match[0];
    const prep = match[1];
    const t = match[2];
    const key = phrase.toLowerCase();
    if (seen.has(key)) continue;
    if (firstWordMatchIndex(src, phrase) !== match.index) continue;
    seen.add(key);
    out.push({ kind: 'time', found: phrase, options: [`${prep} ${t} AM`, `${prep} ${t} PM`] });
  }
  return out;
}

function buildDictationSuggestions(text, { recordName = null, customerNames = [], includeTimes = true } = {}) {
  const verified = collectVerifiedNames({ recordName, customerNames });
  const combined = [...nameSuggestions(text, verified), ...(includeTimes ? timeSuggestions(text) : [])];
  return combined.slice(0, MAX_SUGGESTIONS);
}

module.exports = { buildDictationSuggestions, editDistance };
