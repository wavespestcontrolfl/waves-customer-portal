/**
 * Intelligence Bar: the amount and the strengths in an operator's spoken shelf count
 * server/services/shelf-count-words.js
 *
 * The one amount in his words, read here and never by the model: "a jug and a half" is 1.5 containers, "two 50 pound bags"
 * is 2 containers of 50 lb. It is a closed list, not a list of traps: every word of a count must be the product, the
 * amount or a small word below, and so must every word around the counts. Anything else is a question for him, never a guess.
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
const AMOUNT_RE = /(?:\b\d+(?:\.\d+)?|\.\d+)\s*(?:fl(?:uid|\.)?\s*(?:oz|ounces?)|ounces?|oz|gal(?:lon)?s?|quarts?|qts?|pints?|pts?|pounds?|lbs?|grams?|gm?|kg|ml|liters?|l|bags?|jugs?|bottles?|tubes?|cans?|pails?|buckets?|containers?|each)\b/gi;

// Words that never change what a count means. "Got" alone may be a purchase, so only "have got" is one of them.
const SMALL_WORDS = new Set(('the of and a an we i have has is are were there theres here heres that thats this these those it its on in at for to my our you me so ok okay alright all right now then next also '
  + 'left only just still total shelf shelves shop garage storage walk count counts counted counting stock inventory save record log enter update set please hey hi thanks thank um uh today done '
  + 'about around roughly approximately exactly full remaining').split(' '));
const lower = (text) => String(text || '').toLowerCase();
const clean = (text) => lower(text).replace(/['’]/g, '').replace(/(?<![\w.])[-−](?=\.?\d)/g, ' minus ').replace(/\b(?:ive|weve|have|has) got\b/g, 'have');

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
  [/(?<![\d.])(\d+(?:\.\d+)?|a) hundred(?: and)?(?: (\d{1,2})\b)?/g, (all, n, rest) => String((n === 'a' ? 1 : Number(n)) * 100 + Number(rest || 0))],
  [/\b(?:a )?couple(?: of)?\b/g, '2'],
  [/\b(\d+) quarters\b(?: of)?(?: an?\b)?/g, parts], [/\b(?:an? |1 )?half\b(?: of)?(?: an?\b)?/g, '0.5'], [/\b(?:a |1 )?quarter\b(?: of)?(?: a\b)?/g, '0.25'],
  [new RegExp(`\\b(${N}) and (0\\.\\d+)`, 'g'), sum], [new RegExp(`(?<![\\d.])(${N}|a) dozen\\b`, 'g'), (all, n) => String((n === 'a' ? 1 : Number(n)) * 12)],
  [/\bfl(?:uid|\.)?\s*(?:oz|ounces?)\b/g, 'fl_oz'], [/\bounces?\b/g, 'oz'], [/\bgal(?:lon)?s?\b/g, 'gal'], [/\b(?:quarts?|qts)\b/g, 'qt'], [/\b(?:pints?|pts)\b/g, 'pt'],
  [/\b(?:pounds?|lbs)\b/g, 'lb'], [/\b(?:grams?|gms?)\b/g, 'g'], [/\blit(?:er|re)s?\b/g, 'l'], [/\bpieces?\b/g, 'each'],
  [/\b(?:full )?(?:bags?|jugs?|bottles?|tubes?|cans?|pails?|buckets?|containers?)\b/g, 'container'],
  [new RegExp(`(\\d)(${UNIT})\\b`, 'g'), '$1 $2'], [new RegExp(`\\ban? (?=(?:${UNIT})\\b)`, 'g'), '1 '],
  [new RegExp(`\\b(${N}) (${UNIT}) and (0\\.\\d+)(?! (?:${UNIT})\\b)`, 'g'), (all, a, unit, b) => `${sum(all, a, b)} ${unit}`],
];
// "two 50 lb containers": the first number counts the containers, the second is the size of one.
const EXPRESSION_RE = new RegExp(`\\b(${N}) (?:(${N}) (${UNIT}) container|(${UNIT}))\\b`, 'g');
const LEFT_OVER_RE = new RegExp(`\\d|\\b(?:${UNIT.replace('|g|l|', '|')})\\b`);
const NONE_RE = /\b(?:none|empty|out|no)\b/;
// "No count for it", "none counted" and "out in the van" are a missing count, not an empty shelf.
const NO_COUNT_RE = /\b(?:about|around|roughly|approximately|count(?:s|ed|ing)?|total|record|update|out (?:on|in|at|to|for|there|here))\b/;
const isNone = (words, names) => NONE_RE.test(words) && !NO_COUNT_RE.test(words)
  && !strangeWords(words.replace(/\b(?:none|empty|out|no|more|any|container)\b/g, ' '), names).length;

const UNIT_WORDS = '(?:fl|oz|ounce|gal|gallon|quart|qt|pint|pt|pound|lb|gram|gm|g|kg|ml|liter|litre|l|each|piece|bag|jug|bottle|tube|can|pail|bucket|container)s?\\b';
const MORE_NUMBER_RE = new RegExp(`^\\s+(?:[\\d.½¼¾]|and\\b|half|quarter|hundred|dozen|${[...ONES, ...TENS].join('|')})`);

/** The words without the numbers of the product's own name ("7.9 F", "90/10", "91-0-13", "XLR8"): those are never the amount. */
function withoutNameNumbers(text, names) {
  const own = lower(names.join(' ')).match(/\d[\w./-]*/g) || [];
  const strengths = new RegExp(`\\b${N}\\s*(?:%|percent\\b|(?:${CODES}|se|me|sp|tg|f)\\b)`, 'g');
  // A plain number that runs into another one ("Mefenoxam 2 1/2 gallons") could be the name's or the amount's: it stays, on its own.
  const drop = (number) => (all, at, whole) => (/^[\d.]+$/.test(number) && MORE_NUMBER_RE.test(whole.slice(at + all.length)) ? `${number} ; ` : ' ');
  // "6.2 G" in a name is a formulation, so "Dylox 6.2G" is never 6.2 grams.
  const grades = (lower(names.join(' ; ')).match(/\d+(?:\.\d+)?\s*[gl]\b/g) || []).map((grade) => new RegExp(`(?<![\\w./])${grade.replace('.', '\\.').replace(/\s*([gl])$/, '\\s*$1')}\\b`, 'g'));
  const said = grades.reduce((words, grade) => words.replace(grade, ' '), clean(text));
  return own.reduce((words, number) => words.replace(new RegExp(`(?<![\\w./])${number.replace(/[.\\/-]/g, '\\$&')}(?![\\w/]|\\.\\d|\\s*${UNIT_WORDS})`, 'g'), drop(number)), said)
    .replace(ANALYSIS_RE, ' ').replace(strengths, ' ').replace(/\b[a-z]+\d[a-z0-9]*\b/g, ' ');
}

/** The words that are neither small nor the product's own. A case, a box or a pack never counts as its own. */
function strangeWords(words, names) {
  const own = new Set(clean(names.join(' ')).match(/[a-z]+/g));
  const known = (word) => SMALL_WORDS.has(word) || ((own.has(word) || own.has(word.replace(/s$/, ''))) && !/^(?:case|box|boxe|pack|carton|pair)s?$/.test(word));
  return (words.match(/[a-z]+/g) || []).filter((word) => !known(word));
}

/**
 * The one amount in the words: { amount, unit, size }, where unit is a stock unit or 'container' and size is what he said one
 * container holds. Otherwise { ask: 'none' | 'unit' | 'several' | 'words', amount, words }, with the words nobody here knows.
 */
function readAmount(text, names) {
  const bare = withoutNameNumbers(text, names);
  // Beside a "6.2 G" name, another "9.3 G" may be a formulation too.
  const grade = /\d\s*[gl]\b/i.test(names.join(' ; ')) && bare.match(/[\d.]+\s*[gl]\b/);
  if (grade) return { ask: 'words', words: grade[0] };
  const words = STEPS.reduce((said, [pattern, to]) => said.replace(pattern, to), bare).replace(/\s+/g, ' ');
  const found = [...words.matchAll(EXPRESSION_RE)];
  const rest = words.replace(EXPRESSION_RE, ' ');
  const strange = strangeWords(rest, names).join(' ');
  if (found.length === 1 && !LEFT_OVER_RE.test(rest)) {
    const [, amount, sizeAmount, sizeUnit, unit] = found[0];
    if (strange) return { ask: 'words', words: strange };
    return { amount: Number(amount), unit: unit || 'container', size: sizeAmount ? { amount: Number(sizeAmount), unit: sizeUnit } : null };
  }
  const numbers = words.match(new RegExp(N, 'g')) || [];
  if (!numbers.length) return isNone(words, names) ? { amount: 0, unit: null, size: null } : { ask: 'none' };
  if (found.length || numbers.length > 1) return { ask: 'several' };
  return Number(numbers[0]) === 0 && !strange ? { amount: 0, unit: null, size: null } : { ask: 'unit', amount: Number(numbers[0]), words: strange };
}

/** A piece of a count that names nothing ("and a half", "40 ounces"): it belongs to another count, so neither can be trusted. */
const isPiece = (text) => !strangeWords(STEPS.reduce((said, [pattern, to]) => said.replace(pattern, to), clean(text)).replace(new RegExp(`\\b(?:${UNIT})\\b|\\d`, 'g'), ' '), []).length;

/** The words of a message, numbers in one form ("1½" and "1 1/2" are the same). */
const spoken = (text) => STEPS.slice(0, 5).reduce((said, [pattern, to]) => said.replace(pattern, to), clean(text)).match(/\d+(?:\.\d+)?(?:\/\d+)?[a-z]*|[a-z0-9]+/g) || [];

/**
 * What his message says beyond the quoted counts: { missing } is a quote he did not say, { words } the words around the counts
 * that are not small ones. "Bought", "not", a cut-off "and a half" or a forgotten count all show up here.
 */
function aroundCounts(text, quotes) {
  const said = spoken(text);
  const used = new Set();
  for (const quote of [...quotes].sort((a, b) => b.length - a.length)) {
    const words = spoken(quote);
    const at = said.findIndex((_, i) => words.length && words.every((word, k) => said[i + k] === word && !used.has(i + k)));
    if (at < 0) return { missing: quote };
    words.forEach((_, k) => used.add(at + k));
  }
  return { words: said.filter((word, i) => !used.has(i) && !SMALL_WORDS.has(word)) };
}

module.exports = { AMOUNT_RE, ANALYSIS_RE, aroundCounts, isPiece, readAmount, strengthsIn };
