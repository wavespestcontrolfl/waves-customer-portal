/**
 * Intelligence Bar: the amount and the strengths in an operator's spoken shelf count
 * server/services/shelf-count-words.js
 *
 * The one amount in his words, read here and never by the model: "a jug and a half" is 1.5 containers, "two 50 pound bags"
 * is 2 containers of 50 lb. Two amounts, or a number with no unit, is a question for him and never a guess.
 */
const ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen',
  'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const VALUES = new Map([...ONES.map((word, i) => [word, i]), ...TENS.map((word, i) => [word, (i + 2) * 10])]);
const NUMBER_WORDS_RE = new RegExp(`\\b(${TENS.join('|')})(?:[\\s-]+(${ONES.slice(1, 10).join('|')}))?\\b|\\b(${ONES.join('|')})\\b`, 'g');
// A code on its own is only one that is not also a word ("get me"); after a number ("2F") any of them counts.
const CODES = 'sc|ec|ew|cs|wdg|wsg|wsp|wg|wp|df|dg|sl|tl';
const STRENGTH_RE = new RegExp(`(?<![\\d.-])(\\d+(?:\\.\\d+)?)\\s*(?:%|percent\\b|(${CODES}|se|me|sp|tg|fl|f|g|l)\\b)|(?<![\\d.-])(\\d+\\.\\d+)|(?<![a-z0-9'])(${CODES})\\b`, 'g');
const ANALYSIS_RE = /\b\d{1,2}[\s-]+\d{1,2}[\s-]+\d{1,2}\b/g;
// A number with its unit: "40 ounces", "2 jugs".
const AMOUNT_RE = /(?:\b\d+(?:\.\d+)?|\.\d+)\s*(?:fl\.?\s*oz|ounces?|oz|gal(?:lon)?s?|quarts?|qts?|pints?|pts?|pounds?|lbs?|grams?|gm?|kg|ml|liters?|l|bags?|jugs?|bottles?|tubes?|cans?|pails?|buckets?|containers?|each)\b/gi;

const lower = (text) => String(text || '').toLowerCase();

/** The strengths ("7.9", "20") and formulation codes ("wdg") in a name or in speech. A fertilizer's analysis is not one. */
function strengthsIn(text) {
  const found = [...lower(text).replace(ANALYSIS_RE, ' ').matchAll(STRENGTH_RE)];
  return new Set(found.flatMap(([, number, code, decimal, alone]) => [number || decimal, code || alone]).filter(Boolean)
    .map((item) => (/^\d/.test(item) ? String(Number(item)) : item.replace(/^wdg$/, 'wg'))));
}

const UNIT = 'fl_oz|oz|gal|qt|pt|lb|kg|ml|g|l|each|container';
const N = '\\d+(?:\\.\\d+)?';
const sum = (all, a, b) => String(Number(a) + Number(b));
const parts = (all, n) => String(Number(n) * 0.25);
// Spoken amounts to digits and stock units, one step at a time. A case, a box or a pack is not the container on file, so it has no unit here.
const STEPS = [
  [/(\d),(?=\d{3}\b)/g, '$1'], [/(?<!\d)\.(?=\d)/g, '0.'], [/½/g, ' 1/2'], [/¼/g, ' 1/4'], [/¾/g, ' 3/4'],
  [NUMBER_WORDS_RE, (all, ten, one, small) => String(VALUES.get(ten || small) + (one ? VALUES.get(one) : 0))],
  [/\b(\d+)[\s-]+(\d+)\/(\d+)\b/g, (all, whole, a, b) => String(Number(whole) + a / b)], [/\b(\d+)\/(\d+)\b/g, (all, a, b) => String(a / b)],
  [/\b(\d+|a) hundred(?: and)?(?: (\d{1,2})\b)?/g, (all, n, rest) => String((n === 'a' ? 1 : Number(n)) * 100 + Number(rest || 0))],
  [/\b(?:a )?couple(?: of)?\b/g, '2'], [/\b(\d+|a) dozen\b/g, (all, n) => String((n === 'a' ? 1 : Number(n)) * 12)],
  [/\b(\d+) quarters\b(?: of)?(?: an?\b)?/g, parts], [/\b(?:an? |1 )?half\b(?: of)?(?: an?\b)?/g, '0.5'], [/\b(?:a |1 )?quarter\b(?: of)?(?: a\b)?/g, '0.25'],
  [new RegExp(`\\b(${N}) and (0\\.\\d+)`, 'g'), sum],
  [/\bfl(?:uid|\.)?\s*(?:oz|ounces?)\b/g, 'fl_oz'], [/\bounces?\b/g, 'oz'], [/\bgal(?:lon)?s?\b/g, 'gal'], [/\b(?:quarts?|qts)\b/g, 'qt'], [/\b(?:pints?|pts)\b/g, 'pt'],
  [/\b(?:pounds?|lbs)\b/g, 'lb'], [/\b(?:grams?|gms?)\b/g, 'g'], [/\blit(?:er|re)s?\b/g, 'l'], [/\bpieces?\b/g, 'each'],
  [/\b(?:bags?|jugs?|bottles?|tubes?|cans?|pails?|buckets?|containers?)\b/g, 'container'],
  [new RegExp(`(\\d)(${UNIT})\\b`, 'g'), '$1 $2'], [new RegExp(`\\ban? (?=(?:${UNIT})\\b)`, 'g'), '1 '],
  [new RegExp(`\\b(${N}) (${UNIT}) and (0\\.\\d+)(?! (?:${UNIT})\\b)`, 'g'), (all, a, unit, b) => `${sum(all, a, b)} ${unit}`],
];
// "two 50 lb containers": the first number counts the containers, the second is the size of one.
const EXPRESSION_RE = new RegExp(`\\b(${N}) (?:(${N}) (${UNIT}) container|(${UNIT}))\\b`, 'g');
const LEFT_OVER_RE = new RegExp(`\\d|\\b(?:${UNIT.replace('|g|l|', '|')})\\b`);
const NONE_RE = /\b(?:none|empty|out of|(?:all|are|re|is) out|no (?:more|container|[a-z]+ left))\b/;

/** The words without the numbers of the product's own name ("7.9 F", "90/10", "91-0-13"): those are never the amount. */
function withoutNameNumbers(text, names) {
  const own = lower(names.join(' ')).match(/\d[\w./-]*/g) || [];
  const strengths = new RegExp(`\\b${N}\\s*(?:%|percent\\b|(?:${CODES}|se|me|sp|tg|f)\\b)`, 'g');
  return own.reduce((words, number) => words.replace(new RegExp(`(?<![\\w.])${number.replace(/[.\\/-]/g, '\\$&')}(?![\\w]|\\.\\d|\\s*(?:fl|oz|ounce|gal|quart|qt|pint|pt|pound|lb|gram|bag|jug|bottle|tube|can|pail|bucket|container)s?\\b)`, 'g'), ' '),
    lower(text)).replace(ANALYSIS_RE, ' ').replace(strengths, ' ').replace(/\b[a-z]+\d[a-z0-9]*\b/g, ' '); // "In2Mix", "XLR8"
}

// Nothing but the number, the product and small words: "3 traps", never "3 cases".
const SMALL_WORDS = new Set(['the', 'of', 'and', 'a', 'an', 'we', 'i', 'have', 'got', 'has', 'is', 'are', 'there', 'on', 'in', 'at', 'here', 'now', 'left', 'only', 'just', 'total', 'shelf', 'truck', 'shop']);
const isBare = (words, names) => (words.match(/[a-z]+/g) || []).every((word) => SMALL_WORDS.has(word) || lower(names.join(' ')).includes(word.replace(/s$/, '')));

/**
 * The one amount in the words: { amount, unit, size }, where unit is a stock unit or 'container' and size is what he said one
 * container holds. Otherwise { ask: 'none' | 'unit' | 'several', amount, bare }; bare: he named no other kind of container.
 */
function readAmount(text, names) {
  const words = STEPS.reduce((said, [pattern, to]) => said.replace(pattern, to), withoutNameNumbers(text, names)).replace(/\s+/g, ' ');
  const found = [...words.matchAll(EXPRESSION_RE)];
  if (found.length === 1 && !LEFT_OVER_RE.test(words.replace(EXPRESSION_RE, ' '))) {
    const [, amount, sizeAmount, sizeUnit, unit] = found[0];
    return { amount: Number(amount), unit: unit || 'container', size: sizeAmount ? { amount: Number(sizeAmount), unit: sizeUnit } : null };
  }
  const numbers = words.match(new RegExp(N, 'g')) || [];
  if (!numbers.length) return NONE_RE.test(words) ? { amount: 0, unit: null, size: null } : { ask: 'none' };
  if (found.length || numbers.length > 1) return { ask: 'several' };
  return Number(numbers[0]) === 0 ? { amount: 0, unit: null, size: null } : { ask: 'unit', amount: Number(numbers[0]), bare: isBare(words, names) };
}

const COUNTED_RE = new RegExp(`^(?:\\d|(?:${[...ONES, ...TENS].join('|')}|hundred|dozen|couple|half|quarters?)$)`);
// Words that make a number a purchase, a use or a "not", and so no count: "bought two jugs", "I don't have 3".
const NOT_A_COUNT_RE = /\b(?:bought|buy(?:ing)?|purchased?|order(?:ed|ing)?|receiv(?:ed|ing)|deliver(?:ed|y)|arrived|restock(?:ed|ing)?|picked|took|used|using|sprayed|threw|tossed|lost|spilled|leaked|damaged|gave|sold|return(?:ed|ing)|not|never|dont|doesnt|didnt|isnt|arent|wasnt|werent|than|without|except|should|if)\b|\badd(?:ed|ing)?\b(?! (?:this |these |the |a |my |our )?(?:stock |shelf |inventory )?counts?\b)/;
const LINKS = new Set(['and', 'a', 'an', 'of', 'plus']);
/** The words, each with whether a comma or a full stop stands before it. */
function spoken(text) {
  const found = STEPS.slice(0, 5).reduce((said, [pattern, to]) => said.replace(pattern, to), lower(text).replace(/['’]/g, '')).match(/\d+(?:\.\d+)?(?:\/\d+)?[a-z]*|[a-z0-9]+|[,;:.!?\n]/g) || [];
  return found.map((word, i) => ({ word, apart: i > 0 && word !== 'and' && /^\W$/.test(found[i - 1]) })).filter(({ word }) => /\w/.test(word));
}
/**
 * Do his words hold this quote as a count, with all of its amount? "two ounces" is not a quote of "forty two ounces", nor "a jug" of
 * "a jug and a half". `others` are the quotes of his other counts: a number that belongs to one of them is no part of this one.
 */
function quotedIn(text, quote, others = []) {
  const said = spoken(text);
  const places = (words) => said.map((_, i) => [i, i + words.length]).filter(([i]) => words.length && words.every(({ word }, k) => said[i + k]?.word === word));
  const taken = others.flatMap((other) => places(spoken(other)));
  const cut = (from, step) => {
    let i = from;
    const joined = () => said[i] && !said[step > 0 ? i : i + 1]?.apart && !taken.some(([a, b]) => i >= a && i < b);
    while (joined() && LINKS.has(said[i].word)) i += step;
    return Boolean(joined() && COUNTED_RE.test(said[i].word));
  };
  const counts = (start, end) => {
    const from = said.findLastIndex(({ apart }, i) => apart && i <= start);
    const to = said.findIndex(({ apart }, i) => apart && i >= end);
    return !NOT_A_COUNT_RE.test(said.slice(Math.max(from, 0), to < 0 ? undefined : to).map(({ word }) => word).join(' '));
  };
  return places(spoken(quote)).some(([start, end]) => !cut(start - 1, -1) && !cut(end, 1) && counts(start, end));
}
const sameWords = (a, b) => spoken(a).map(({ word }) => word).join(' ') === spoken(b).map(({ word }) => word).join(' ');

module.exports = { AMOUNT_RE, ANALYSIS_RE, quotedIn, readAmount, sameWords, strengthsIn };
