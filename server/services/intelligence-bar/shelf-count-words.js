/**
 * Intelligence Bar: the amounts, units and strengths in an operator's spoken shelf count
 * server/services/intelligence-bar/shelf-count-words.js
 *
 * Read only to CHECK what the model passed against the words it quoted ("a jug and a half" holds 1.5, not 15). Generous on
 * purpose: a number these words could mean is allowed, and the card shows the words beside it. Never used to fill one in.
 */
const ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen',
  'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const VALUES = new Map([...ONES.map((word, i) => [word, i]), ...TENS.map((word, i) => [word, (i + 2) * 10]),
  ['a', 1], ['an', 1], ['none', 0], ['no', 0], ['empty', 0], ['out', 0], ['couple', 2], ['dozen', 12], ['hundred', 100],
  ['half', 0.5], ['quarter', 0.25], ['quarters', 0.25], ['½', 0.5], ['¼', 0.25], ['¾', 0.75]]);
const MULTIPLIERS = new Set([100, 12, 0.5, 0.25]);
// A code on its own is only one that is not also a word ("get me"); after a number ("2F") any of them counts.
const CODES = 'sc|ec|ew|cs|wdg|wsg|wsp|wg|wp|df|dg|sl|tl';
const STRENGTH_RE = new RegExp(`(?<![\\d.-])(\\d+(?:\\.\\d+)?)\\s*(?:%|percent\\b|(${CODES}|se|me|sp|tg|fl|f|g|l)\\b)|(?<![\\d.-])(\\d+\\.\\d+)|(?<![a-z0-9'])(${CODES})\\b`, 'g');
const ANALYSIS_RE = /\b\d{1,2}[\s-]+\d{1,2}[\s-]+\d{1,2}\b/g;
const UNIT_WORDS_RE = /\b(?:fl\.?\s*oz|fluid\s+ounces?|ounces?|oz|gal(?:lon)?s?|quarts?|qts?|pints?|pts?|pounds?|lbs?|grams?|g|kg|ml|liters?|each)\b/g;
// "oz" for fluid and dry ounces alike: spoken "ounces" may be either.
const UNIT_STEMS = [[/^(?:fl|oz|ounce)/, 'oz'], [/^gal/, 'gal'], [/^q/, 'qt'], [/^p(?:t|int)/, 'pt'], [/^(?:lb|pound)/, 'lb'], [/^g/, 'g'], [/^kg/, 'kg'], [/^ml/, 'ml'], [/^l/, 'l'], [/^each/, 'each'], [/^container/, 'container']];
const CONTAINERS_RE = /\b(?:bags?|jugs?|bottles?|tubes?|boxes|box|cans?|containers?|cases?|pails?|buckets?|packs?)\b/;

// A number with its unit: "40 ounces", "2 jugs".
const AMOUNT_RE = /\b\d+(?:\.\d+)?\s*(?:fl\.?\s*oz|ounces?|oz|gal(?:lon)?s?|quarts?|qts?|pints?|pts?|pounds?|lbs?|grams?|gm?|kg|ml|liters?|l|bags?|jugs?|bottles?|tubes?|boxes|box|cans?|containers?|each)\b/gi;

const lower = (text) => String(text || '').toLowerCase();

/** The strengths ("7.9", "20") and formulation codes ("wdg") in a name or in speech. A fertilizer's analysis is not one. */
function strengthsIn(text) {
  const found = [...lower(text).replace(ANALYSIS_RE, ' ').matchAll(STRENGTH_RE)];
  return new Set(found.flatMap(([, number, code, decimal, alone]) => [number || decimal, code || alone]).filter(Boolean)
    .map((item) => (/^\d/.test(item) ? String(Number(item)) : item.replace(/^wdg$/, 'wg'))));
}

function valueOf(token) {
  const fraction = /^(\d+)\/(\d+)$/.exec(token);
  if (fraction) return Number(fraction[1]) / Number(fraction[2]);
  return /^[\d.]/.test(token) ? Number(token.replace(/,/g, '')) : VALUES.get(token);
}

// "a jug and a half" 1 + 0.5, "forty two" 40 + 2, "two hundred" 2 x 100, "three quarters" 3 x 0.25.
function together(first, second) {
  const sums = second < 1 || first >= 100 || (first >= 20 && first % 10 === 0 && second < 10);
  return [sums && first + second, MULTIPLIERS.has(second) && first * second].filter((value) => value !== false);
}

/** The words without the strengths in them ("7.9 F", "20%", and any bare number that is the product's own strength). An amount with its unit stays. */
function withoutStrengths(text, own) {
  const amountOrStrength = new RegExp(`(${AMOUNT_RE.source})|${STRENGTH_RE.source}`, 'g');
  return lower(text).replace(amountOrStrength, (all, amount, number, code, decimal) => (amount || (decimal && !own.has(String(Number(decimal)))) ? all : ' '));
}

/** Every amount the words could mean. `own` = the strengths in the product's names, which are never amounts. */
function amountsSaid(text, own = new Set()) {
  const tokens = withoutStrengths(lower(text).replace(ANALYSIS_RE, ' '), own).replace(/\ba\s+(?=half|quarter)/g, '').match(/\d+\/\d+|\d[\d,]*(?:\.\d+)?|\.\d+|[½¼¾]|[a-z]+/g) || [];
  const values = tokens.map(valueOf).filter((value) => Number.isFinite(value));
  const all = new Set(values);
  let ending = [];
  for (const value of values) {
    ending = [value, ...ending.flatMap((before) => together(before, value))];
    ending.forEach((sum) => all.add(sum));
  }
  return all;
}

const unitStem = (word) => UNIT_STEMS.find(([stem]) => stem.test(lower(word)))?.[1] || lower(word);

/** The units the words name, by stem. */
function unitsSaid(text) {
  const words = lower(text);
  return new Set([...(words.match(UNIT_WORDS_RE) || []).map(unitStem), ...(CONTAINERS_RE.test(words) ? ['container'] : [])]);
}

module.exports = { AMOUNT_RE, ANALYSIS_RE, amountsSaid, strengthsIn, unitsSaid, unitStem };
