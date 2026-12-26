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
// "⅓" and "2½" are "1/3" and "2 1/2", whatever fraction it is.
const clean = (text) => lower(text).replace(/\p{No}/gu, (sign) => ` ${sign.normalize('NFKC').replace('\u2044', '/')}`).replace(/['’]/g, '').replace(/(?<![\w.])[-−](?=\.?\d)/g, ' minus ').replace(/\b(?:ive|weve|have|has) got\b/g, 'have');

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
  [/(\d),(?=\d{3}\b)/g, '$1'], [/(?<!\d)\.(?=\d)/g, '0.'],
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
// An empty shelf has its own short list: "no count for it", "no full jugs" and "none counted" say nothing about what is left,
// and neither do two of its words together ("no empty jugs").
const NONE_RE = /\b(?:none|empty|out(?! (?:on|in|at|to|for|there|here)\b)|no|0)\b/g;
const NOT_EMPTY_RE = /\bfull\b|[1-9]/;
const NONE_WORDS = new Set(('none empty out no more any left container fl_oz oz gal qt pt lb kg ml g l each stock inventory remaining the of a we i have is are were there theres that its it on in at my our shelf shelves shop garage storage '
  + 'now so ok okay and').split(' '));
const isNone = (words, bare, names) => (words.match(NONE_RE) || []).length === 1 && !NOT_EMPTY_RE.test(`${words} ${bare}`) && !/\b(?:none|empty|out|no)\b/.test(clean(names.join(' '))) && !strangeWords(words, names, NONE_WORDS).length;

const UNIT_WORDS = '(?:fl|oz|ounce|gal|gallon|quart|qt|pint|pt|pound|lb|gram|gm|g|kg|ml|liter|litre|l|each|piece|bag|jug|bottle|tube|can|pail|bucket|container)s?\\b';
const MORE_NUMBER_RE = new RegExp(`^[\\s-]+(?:[\\d.]|and\\b|half|quarter|hundred|dozen|${[...ONES, ...TENS].join('|')})`);

const PERCENT_RE = new RegExp(`(?<![\\d.])(${N})\\s*(?:%|percent\\b)`, 'g');

/** The words without the numbers of the product's own name ("7.9 F", "90/10", "91-0-13", "XLR8"): those are never the amount. */
function withoutNameNumbers(text, names) {
  const own = lower(names.join(' ')).match(/\d[\w./-]*/g) || [];
  // "XLR8" in the name is no amount; "x2" beside it is one.
  const codes = new Set(clean(names.join(' ')).match(/\b[a-z]+\d[a-z0-9]*\b/g));
  const strengths = new RegExp(`\\b${N}\\s*(?:${CODES}|se|me|sp|tg|f)\\b`, 'g');
  // "9.1%" is a strength when the name has it. Any other percentage, or "50% of a bag", says how full it is.
  const percents = new Set([...lower(names.join(' ; ')).matchAll(PERCENT_RE)].map(([, number]) => Number(number)));
  const percent = (all, number, at, whole) => (percents.has(Number(number)) && !/^\s*(?:of|full|empty|left|remaining)\b/.test(whole.slice(at + all.length)) ? ' ' : all);
  // A plain number that runs into another one ("Mefenoxam 2 1/2 gallons") could be the name's or the amount's: it stays, on its own.
  // So does one with a container behind it: an alias's "25 refills" never takes the 25 out of "25 sachets".
  // Nor does it when the same thing is counted again: "25 refills and 5 refills".
  const counts = (after) => {
    const [, thing, rest] = after.match(/^\s*([a-z]+)(.*)/s) || [];
    return MORE_NUMBER_RE.test(after) || /^\s*(?:%|percent\b)/.test(after) || OWN_COUNT_WORDS.has(thing) || (Boolean(thing) && new RegExp(`\\b${thing.replace(/s$/, '')}s?\\b`).test(rest));
  };
  const drop = (number) => (all, at, whole) => (/^[\d.]+$/.test(number) && counts(whole.slice(at + all.length)) ? `${number} ; ` : ' ');
  // "6.2 G" in a name is a formulation, so "Dylox 6.2G" is never 6.2 grams.
  const grades = (lower(names.join(' ; ')).match(/\d+(?:\.\d+)?\s*[gl]\b/g) || []).map((grade) => new RegExp(`(?<![\\w./])${grade.replace('.', '\\.').replace(/\s*([gl])$/, '\\s*$1')}\\b`, 'g'));
  const said = grades.reduce((words, grade) => words.replace(grade, ' '), clean(text)).replace(PERCENT_RE, percent);
  return own.reduce((words, number) => words.replace(new RegExp(`(?<![\\w./])${number.replace(/[.\\/-]/g, '\\$&')}(?![\\w/]|\\.\\d|\\s*${UNIT_WORDS})`, 'g'), drop(number)), said)
    .replace(ANALYSIS_RE, ' ').replace(strengths, ' ').replace(/\b[a-z]+\d[a-z0-9]*\b/g, (code) => (codes.has(code) ? ' ' : code));
}

/** The words that are neither small nor the product's own. A case, a box or a pack never counts as its own. */
function strangeWords(words, names, small = SMALL_WORDS) {
  const own = new Set(clean(names.join(' ')).match(/[a-z]+/g));
  const known = (word) => small.has(word) || ((own.has(word) || own.has(word.replace(/s$/, ''))) && !/^(?:case|box|boxe|pack|carton|pair)s?$/.test(word));
  return (words.match(/[a-z]+/g) || []).filter((word) => !known(word));
}

const inUnits = (text) => STEPS.reduce((said, [pattern, to]) => said.replace(pattern, to), text).replace(/\s+/g, ' ');
const nameSizes = (names) => new Set([...inUnits(clean(names.join(' ; '))).matchAll(new RegExp(`(?<![\\d./-])(${N}) (${UNIT})\\b`, 'g'))].map(([, amount, unit]) => `${Number(amount)} ${unit}`));

/**
 * The one amount in the words: { amount, unit, size }, where unit is a stock unit or 'container' and size is what he said one
 * container holds. Otherwise { ask: 'none' | 'unit' | 'several' | 'words', amount, words }, with the words nobody here knows.
 */
function readAmount(text, names) {
  const bare = withoutNameNumbers(text, names);
  const words = inUnits(bare);
  const found = [...words.matchAll(EXPRESSION_RE)];
  if (isNone(words, bare, names)) return { amount: 0, unit: found[0]?.[4] || null, size: null };
  const numbers = words.match(new RegExp(N, 'g')) || [];
  // No number, or a zero that is not an empty shelf ("zero full jugs").
  if (!Number(numbers[0])) return { ask: 'none' };
  const rest = words.replace(EXPRESSION_RE, ' ');
  const strange = strangeWords(rest, names).join(' ');
  if (found.length === 1 && !LEFT_OVER_RE.test(rest)) {
    const [, amount, sizeAmount, sizeUnit, unit] = found[0];
    if (strange) return { ask: 'words', words: strange };
    // "Floramite SC/LS 8 oz" may be only the name, with its bottle's size.
    if (!sizeAmount && nameSizes(names).has(`${Number(amount)} ${unit}`)) return { ask: 'words', words: found[0][0].replace('_', ' ') };
    return { amount: Number(amount), unit: unit || 'container', size: sizeAmount ? { amount: Number(sizeAmount), unit: sizeUnit } : null };
  }
  if (found.length || numbers.length > 1) return { ask: 'several' };
  return { ask: 'unit', amount: Number(numbers[0]), words: strange };
}

// A sign that is no punctuation: "+2", "<2", "~2".
const SIGN_RE = /[^\p{L}\p{N}\s.,:;!?"“”()/%&#=–—-]/gu;
// Words that leave only their own count unclear, never the counts beside it.
const OWN_COUNT_WORDS = new Set(('none empty out no any third thirds fifth fifths eighth eighths tenth tenths dozen case cases box boxes pack packs packet packets carton cartons pair pairs roll rolls '
  + 'tray trays sachet sachets them ones it almost nearly mostly maybe some few several less than partial partially opened open percent hundred couple minus').split(' '));
/**
 * What a count says that the shelf walk does not know: a word that is no product's, no amount's and no small one, or a sign
 * ("+2", "<2"). "Bought", "not", "borrowed" and "truck" may change every count of the message, so any of these stops them all.
 */
function unknownIn(text, known) {
  const said = clean(text);
  const sign = (said.match(SIGN_RE) || []).find((one) => one !== '+') || (/\+\s*\d/.test(inUnits(said)) && '+');
  if (sign) return sign;
  const words = inUnits(said).replace(new RegExp(`\\b(?:${UNIT}|${CODES}|se|me|sp|tg|fl|f)\\b|[a-z]*\\d[a-z0-9.]*`, 'g'), ' ').match(/\p{L}+/gu) || [];
  return words.find((word) => !SMALL_WORDS.has(word) && !OWN_COUNT_WORDS.has(word) && !known.has(word) && !known.has(word.replace(/s$/, '')));
}

/** The words of a message, numbers in one form ("1½" and "1 1/2" are the same). */
const spoken = (text) => STEPS.slice(0, 2).reduce((said, [pattern, to]) => said.replace(pattern, to), clean(text)).match(new RegExp(`\\d+(?:\\.\\d+)?(?:/\\d+)?[a-z]*|[a-z0-9]+|%|${SIGN_RE.source}`, 'gu')) || [];
// Words that may follow "no Zorvex" outside its quote. Any other may be its end ("no Zorvex count today").
const JOINING = new Set('and also then next now please thanks thank you ok okay so um uh'.split(' '));

// A quote may not end inside an amount: "2 jugs and half" beside "a bag", or "2" beside "50 pound bags".
const NUMBER_END_RE = new RegExp(`^(?:\\d.*|half|quarters?|thirds?|hundred|dozen|couple|minus|${[...ONES, ...TENS].join('|')})$`);
const AMOUNT_START_RE = new RegExp(`^(?:\\d.*|an?|of|half|quarters?|thirds?|hundred|dozen|couple|cases?|box(?:es)?|packs?|cartons?|pairs?|${UNIT_WORDS}|${[...ONES, ...TENS].join('|')})$`);
// "A jug" quoted out of "a jug and a half": the half belongs to it, unless it starts the next count ("and half a bag").
const CUT_HALF_RE = new RegExp(`^and (?:(?:an?|one|two|three|\\d+) )?(?:half|quarters?|thirds?|\\d+/\\d+)\\b(?! (?:an?\\b|of\\b|${UNIT_WORDS}))`);

/**
 * What his message says beyond the quoted counts: { missing } is a quote he did not say, { words } the words around the counts
 * that are not small ones. "Bought", "not", a cut-off "and a half" or a forgotten count all show up here.
 */
function aroundCounts(text, quotes) {
  const said = spoken(text);
  const used = new Set();
  const ends = [];
  for (const quote of [...quotes].sort((a, b) => b.length - a.length)) {
    const words = spoken(quote);
    const at = said.findIndex((_, i) => words.length && words.every((word, k) => said[i + k] === word && !used.has(i + k)));
    if (at < 0) return { missing: quote };
    words.forEach((_, k) => used.add(at + k));
    const [before, after] = [at, at + words.length];
    if ([before, after].some((edge) => NUMBER_END_RE.test(said[edge - 1] || '') && AMOUNT_START_RE.test(said[edge] || '')) || CUT_HALF_RE.test(said.slice(after).join(' '))) return { words: said.slice(Math.max(0, before - 1), after + 1) };
    if (/\b(?:none|empty|out|no|zero|0)\b/.test(words.join(' '))) ends.push(at + words.length);
  }
  for (const end of ends) {
    const next = said.findIndex((_, i) => i >= end && used.has(i));
    const after = said.slice(end, next < 0 ? undefined : next);
    if (after.some((word) => !JOINING.has(word))) return { words: after };
  }
  return { words: said.filter((word, i) => !used.has(i) && !SMALL_WORDS.has(word)) };
}

module.exports = { AMOUNT_RE, ANALYSIS_RE, SMALL_WORDS, aroundCounts, readAmount, strengthsIn, unknownIn };
