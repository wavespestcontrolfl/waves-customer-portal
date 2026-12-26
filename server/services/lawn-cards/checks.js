'use strict';

/**
 * Lawn assessment cards, step 6: the fixed checks every customer-facing line
 * passes, whoever wrote it (a model or staff), when it is saved and again when
 * the page is built. The estimate walkthrough screen and the report scrubber
 * are reused; the rules here are the ones only this page needs.
 */

const { findDisallowedWalkthroughReason } = require('../estimate-walkthrough-sanitizer');
const { SUMMARY_CAUSE_RE, scrubCustomerText } = require('../lawn-diagnostic-report');
const { PRODUCT_CLASS } = require('../../config/lawn-expectations');
const { lawnResultTimingViolation } = require('../service-report/report-writer-rules');

const LIMITS = Object.freeze({ headline: 80, intro: 260, title: 70, see: 320, could_be: 320 });

const RULES = Object.freeze([
  ['measurement', /\d\s*(?:%|percent\b|sq\b|square\b|acres?\b|inch(?:es)?\b|feet\b|ft\b|oz\b|ounces?\b|lbs?\b|pounds?\b|gal(?:lons?)?\b)|\d+\s*\/\s*100\b/i],
  ['guarantee', /\b(?:warrant(?:y|ies|ed)|guarante\w*|eliminat\w*|eradicat\w*|cure[sd]?\b|free\s+(?:re|call|treat|serv|visit)\w*|promise\w*)\b/i],
  ['score_or_confidence', /\b(?:score[sd]?|certainty|confidence|rating|grade[sd]?)\b/i],
  // What we do comes from the action list, never from a sentence. "We" may only see, or not be able to tell.
  ['service_promise', /\bwe\b(?!\s+(?:(?:also|only|still)\s+)?(?:see|saw|noticed|need\s+to\s+see|looked|can(?:no|['’])t\s+(?:tell|see|be\s+sure)|could\s*n(?:o|['’])t\s+(?:tell|see))\b)|\bwe['’]\w+|\b(?:our\s+(?:tech\w*|team|crew)|your\s+technician|waves)\b/i],
  ['treatment', /\b(?:herbicide|fungicide|insecticide|pesticide|pre-?emergent|post-?emergent|fertili[sz]\w*|weed[- ]and[- ]feed|treatments?|re-?sod(?:ding)?|aerat\w+|nitrogen|dethatch\w*)\b/i],
  // Said in any voice: "the weeds will be treated" promises as much as "we will treat them".
  ['promise', /\bwill\b|\bgoing to\b|\btreat(?:s|ed|ing)?\b/i],
  // Advice about watering can conflict with new sod or a county rule, so water and sprinklers are only ever named as something seen or a cause.
  ['watering_advice', /\bsoak\w*|(?<!\buneven\s)\b(?:over|under)?-?watering\b|\birrigat\w*|(?<!\b(?:too little|too much|standing|pooled|pooling|for)\s)\bwater\b(?!\s+(?:stress|damage|spots?|may|can|could|might)\b)|\bsprinklers?\b(?!\s+(?:coverage|reach|heads?|gaps?|may|can|could|might)\b)/i],
  // Advice comes from the tip list, never from a sentence.
  ['advice', /\byou\s+(?:can(?!\s+see\b)|could|should|may|might|must|need|want|have to)\b|\bshould\b|\b(?:is|are|works?)\s+best\b|\bbest\s+(?:to|way|time)\b|\b(?:make sure|be sure to|recommend\w*)\b|(?:^|[.!?;:]\s*|\b(?:and|then|please|must|need to|try to)\s+|(?:^|[.!?;:]\s*)(?:for now|until then|meanwhile|in the meantime|today|first|next|also|if|when|to|at|each|every)\b[^,.!?]{0,60},\s*)(?:soak|sprinkle|turn|run(?!\s+(?:side|along|down|across)\b)|set|spray|apply|use|put|mow|pull|remove|rake|keep|avoid|stop|start|try|add|feed|give|let|call|buy|skip)\b(?!\s+(?:is|was|may|can|could|might|does|from)\b)/i],
  ['treatment_words', /\bweed[- ]?killers?\b|\bspray(?:s|ed|ing)?\b/i],
  ['blame', /\b(?:your fault|neglect\w*|poorly|badly (?:installed|laid|mowed)|careless\w*|installer)\b/i],
]);

// Every product the lawn program logs, by the word people say: "blindside", "velista". A name that is also an everyday word is
// left to OTHER_NAMES, which refuses any capitalized name inside a sentence.
const MAKERS = new Set(['lesco', 'atticus', 'quali-pro']);
const EVERYDAY = new Set(['three-way', 'dismiss', 'dimension', 'high', 'black', 'green', 'elite', 'chelated', 'arena', 'torque', 'barricade', 'headway', 'medallion', 'recognition', 'dispatch', 'drive', 'certainty', 'tenacity', 'moisture']);
const PRODUCT_WORDS = [...new Set([...PRODUCT_CLASS.keys()].map((name) => name.split(' ').find((word) => !MAKERS.has(word))))]
  .filter((word) => /^[a-z][a-z-]{3,}$/.test(word) && !EVERYDAY.has(word));
const PRODUCT_NAMES = new RegExp(`\\b(?:${[...MAKERS, ...PRODUCT_WORDS].join('|')})\\b`, 'i');
const OTHER_NAMES = /(?<=[a-z,;:’'"”)]\s+["“(]?)(?!(?:St|Augustine|Bermuda|Bahia|Zoysia|Florida|January|February|March|April|May|June|July|August|September|October|November|December)\b|(?:Bermuda|Bahia|Zoysia)grass)[A-Z][a-z]{2,}/;

const CAUSES = /\b(?:chinch|sod webworms?|armyworms?|webworms?|caterpillars?|grubs?|mole crickets?|mealybugs?|nematodes?|insects?|pests?|fung(?:us|al|i)|disease[sd]?|large patch|brown patch|gr[ae]y leaf spot|take-?all|root rot|pythium|rhizoctonia|dollar spot|fairy ring|rust|virus|mosaic|chlorosis|deficien\w*|drought|dormant|dormancy)\b/i;
const namesCause = (line) => CAUSES.test(line) || SUMMARY_CAUSE_RE.test(line);
const NAMED_PLANTS = /\b(?:bermuda(?:grass)?|zoysia|bahia(?:grass)?|centipede(?:grass)?|torpedo ?grass|crab ?grass|goose ?grass|nut ?sedge|sedges?|kyllinga|dollarweed|pennywort|clover|spurge|doveweed|chamberbitter|oxalis)\b/gi;
const HEDGE = /\b(?:could|may|might|can|possibl\w*|perhaps|sometimes|often|not sure|hard to tell)\b/i;
const MENTIONS_SOD = /\b(?:re)?sod(?:ded)?\b(?!\s*webworm)/i;

// "We found large patch that may spread", "This large patch may spread": the hedge is about something else than the name.
const POINTS = /\b(?:we|you|they|it|this|that|these|those|there|here|which)\b/i;
// Words that state something. "Chinch bugs are present and may spread" and "it could be dry soil, and chinch bugs are present" both state a cause.
const STATES = /\b(?:is|are|was|were|has|have|had|attack(?:s|ed)?|(?<!\bthe\s)caus(?:e|es|ed)|kill(?:s|ed)?|eats?|lives?|feeds?|spreads?|damages?\s+(?:the|your|this|it))\b|['’](?:s|re|ve)\b/i;
// "The chinch bugs in your lawn can spread", "chinch bugs can spread quickly": a named cause may only be said to look like or bring this.
const PLACED = /\b(?:the|your|our)\b/i;
const CAUSE_VERB = /^\s*(?:(?:also|often|sometimes|all|both|each)\s+)*(?:look|cause|leave|be|show|make|do|brown|turn|explain|bring)\b/i;
const JOINS_HEDGE = /\b(?:and|or|but|also|then)\s*$/i;
// A new thought inside a sentence: ", which can spread" does not hedge what came before it.
const CLAUSE_BREAK = /(?<=[.!?;:])\s+|\s+[-–—]+\s*|—|,?\s+(?=(?:which|but|so|because|and\s+(?:it|they|this|that|these|you|we))\b)/i;

// Two lawn phrases the shared screen reads as someone getting in with a code: "the grass is pressed flat", "letting weeds in".
// Only these words are swapped before it runs. Every other word on the line is screened as it stands.
const asScreened = (line) => line
  .replace(/\b(is|are|worn and)\s+pressed\s+(?:down|flat)\b/gi, '$1 flattened')
  .replace(/\b(?:lets?|letting)\s+(?:weeds?|seeds?|weed seeds)\s+in\b(?!\s+(?:through|with|by|using|at|the)\b)/gi, 'bringing weeds');
// "A large patch by the walk", "the brown patch": a spot that is seen. "Large patch" and "brown patch" bare are the disease.
const SEEN_PATCH = /\b(a|an|the|one|another)\s+(?:large|brown)\s+patch(?:es)?\b(?!\s+(?:disease|fung\w+))/gi;

const plantKey = (name) => String(name).toLowerCase().replace(/[^a-z]/g, '').replace(/grass$/, '');

// Why a line is refused, in the words staff read and the writer is asked again with. A code not listed reads as the general one.
const REASONS = Object.freeze({
  too_long: 'it is too long',
  not_hedged: 'say it as a possibility, with “could be” or “may”',
  named_cause: 'move the cause to “What it could be”',
  named_plant: 'move the plant name to “What it could be”',
  service_promise: 'leave out what we will do; “On your first visit” already says it',
  treatment: 'leave out treatments and products',
  watering_advice: 'leave out watering advice',
  promise: 'leave out what will happen or be treated; the visit line says it',
  advice: 'leave out advice; “What you can do now” gives it',
  treatment_words: 'leave out treatments and products',
  result_timing: 'leave out when it will get better',
  sod_not_on_file: 'it mentions sod, and this assessment has no sod date',
  dollar_amount: 'leave out prices',
  product_name: 'leave out product and company names',
  empty: 'it is blank',
});

/** Why a line may not go to a customer, as rule codes. `ctx`: { grass, hasSod }. */
function lineViolations(field, value, ctx = {}) {
  const line = typeof value === 'string' ? value.trim() : '';
  if (!line) return ['empty'];
  const found = [];
  if (line.length > LIMITS[field]) found.push('too_long');
  const screened = findDisallowedWalkthroughReason(asScreened(line), { serviceKey: 'lawn_care', estimateScope: 'none' });
  if (!screened.ok) found.push(screened.code);
  // The scrubber rewrites product names, contact details, addresses and "confirmed" claims: a line it would change fails.
  if (scrubCustomerText(line) !== line.replace(/\s{2,}/g, ' ')) found.push('scrubbed');
  RULES.forEach(([code, rule]) => { if (rule.test(line)) found.push(code); });
  if (PRODUCT_NAMES.test(line) || OTHER_NAMES.test(line)) found.push('product_name');
  if (lawnResultTimingViolation(line, { carePlanExempt: false })) found.push('result_timing');
  if (!ctx.hasSod && MENTIONS_SOD.test(line)) found.push('sod_not_on_file');
  return [...found, ...causeViolations(field, line, ctx)];
}

// A cause is hedged when the hedge comes before its name ("it could be large patch") or is its own verb ("insects can look the
// same"), and nothing else in the clause states anything about one. The word after the hedge is the hedge's own verb. A cause
// joined on with "and" after it can carry any verb of its own, so it always fails; "or" offers another possibility.
function statesIt(clause, names) {
  const hedge = clause.match(HEDGE);
  if (!hedge) return true;
  const before = clause.slice(0, hedge.index);
  const rest = clause.slice(hedge.index + hedge[0].length);
  const after = rest.replace(/^\s+\w+/, '');
  // "It could be dry soil and heat, chinch bugs or a dull blade" is one list: a cause right after "and" is not part of it.
  // Each item of that list answers for itself: "sod drying out before it roots, large patch or chinch bugs" states nothing about the last two.
  const items = (text) => (/^it\s+$/i.test(before) ? text.split(/,|\bor\b/i) : [text]);
  const joined = after.split(/\band\b/i).slice(1).map((part) => items(part)[0]);
  return (names(before) && (!CAUSE_VERB.test(rest) || [STATES, POINTS, PLACED, JOINS_HEDGE].some((rule) => rule.test(before)))) || items(after).some((item) => names(item) && (STATES.test(item) || POINTS.test(item)))
    || joined.some(names);
}

// Every cause on a card is a possibility, however sure the read was, so none needs the confidence gate that naming a finding does.
// A cause, and a plant only a close look can name, belong in "What it could be", each in a sentence that hedges it.
// The lawn's own grass is a fact.
function causeViolations(field, line, { grass }) {
  const plants = (text) => (text.match(NAMED_PLANTS) || []).some((name) => plantKey(name) !== grass);
  const names = (text) => namesCause(text) || plants(text);
  const spots = line.replace(SEEN_PATCH, '$1 spot');
  if (field === 'could_be') {
    const flat = spots.replace(/\bSt\.(?=\s)/g, 'St').split(CLAUSE_BREAK).some((clause) => names(clause) && statesIt(clause, names));
    return HEDGE.test(line) && !flat ? [] : ['not_hedged'];
  }
  // Bare "brown patches" says what is seen too, only here: as an answer to what it could be, it is the disease.
  const seen = spots.replace(/\bbrown\s+patch(?:es)?\b(?!\s+(?:disease|fung\w+))/gi, 'spot');
  return [...(namesCause(seen) ? ['named_cause'] : []), ...(plants(line) ? ['named_plant'] : [])];
}

/** { field: [codes] } for a finding's three lines; {} when it is clean. */
function findingViolations(finding, ctx) {
  return Object.fromEntries(['title', 'see', 'could_be']
    .map((field) => [field, lineViolations(field, finding[field], ctx)])
    .filter(([, codes]) => codes.length));
}

module.exports = { LIMITS, REASONS, lineViolations, findingViolations };
