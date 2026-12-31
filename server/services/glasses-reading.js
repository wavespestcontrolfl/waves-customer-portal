'use strict';

/**
 * Rates, protocol steps, safety gear and pest ID read aloud in the glasses (owner "Yes, build the reading aloud",
 * 2026-12-29, GATE_GLASSES_READING). As in glasses-answers.js the model only picks the lookup: every word said here comes
 * from what the lookup returned, so a rate the model gets wrong is not heard. The product, the use and the visit are always
 * named. When the question does not say which one, no rate is guessed: he is asked, and can answer. Limits come
 * right after the rate. No line is cut: what does not fit is on the phone, and he hears that too.
 */
const { etParts } = require('../utils/datetime-et');

const LONGEST = 300;
const MORE = 'More is on your phone.';
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

// ── Words for the ear ──

const UNITS = { 'fl oz': 'fluid ounce', oz: 'ounce', gal: 'gallon', lbs: 'pound', lb: 'pound', g: 'gram', mm: 'millimeter' };
const RANGE = /(?<![\d.-])(\d+(?:\.\d+)?)[–-](\d+(?:\.\d+)?)(?![\d-]|\.\d)/g; // "4-8", never an analysis such as 24-0-11
const AMOUNT = /(\d[\d,.]*\+?)\s?(fl oz|oz|gal|lbs?|g|mm)\b/g;

function forTheEar(text) {
  return String(text).replace(/\*\*/g, '').replace(/\s*\([^()]*\$[^()]*\)/g, '').replace(RANGE, '$1 to $2')
    .replace(AMOUNT, (_all, number, unit) => `${number} ${UNITS[unit]}${number === '1' ? '' : 's'}`)
    .replace(/(?<=[a-z])\/(?=\d)/g, ' per ').replace(/\b1k\b/g, '1,000 square feet').replace(/\bsq ft\b/g, 'square feet').replace(/\bft\b/g, 'feet').replace(/\s*—\s*/g, ', ').replace(/\s+/g, ' ').trim();
}
const sentence = (text) => forTheEar(text).replace(/[.;,:]+$/, '').replace(/(?<!\?)$/, '.');
const HAS_COST = /\$|\bdollars?\b(?! spot)/i;

/** The first sentence, then as many whole ones as fit. Something left out is told of. Null when the first does not fit. */
function saidWithin(first, rest, { more = false } = {}) {
  const lines = rest.filter(Boolean);
  let say = sentence(first);
  let count = 0;
  for (const line of lines) {
    const next = `${say} ${sentence(line)}`;
    if (HAS_COST.test(forTheEar(line)) || next.length + MORE.length + 1 > LONGEST) break;
    say = next;
    count += 1;
  }
  const left = more || count < lines.length;
  if (left) say = `${say} ${MORE}`;
  return say.length <= LONGEST && !HAS_COST.test(say) ? { say, ends: left ? 'phone' : null } : null;
}

/** A question he can answer: his next words go to the bar with this one, as after any question he heard (glasses-commands.js). */
function questionWith(first, choices) {
  const asked = saidWithin(first, choices);
  return asked && { ...asked, asksAloud: true };
}

// ── What he asked about ──

// "Rate" stays apart from "rat".
const stem = (word) => word.replace(/^rates?$/, 'rating').replace(/^cockroach/, 'roach').replace(/s$/, '').replace(/e$/, '').replace(/y$/, 'i');
const stems = (text) => (String(text).toLowerCase().match(/[a-z]+|\d+/g) || []).map(stem);
const GEAR = /\b(?:wear|gloves?|goggles|glasses|respirator|mask|ppe|safety|gear|protect\w*)\b/i;
// The same lookups answer other questions too: what is in stock, what it costs, what is in it. Those stay on the phone.
const ANOTHER_SUBJECT = new RegExp(['stock', 'on hand', 'left', 'remaining', '(?:we|i|you)(?: still)? (?:have|got)\\b(?! to)', 'have we', 'did (?:we|i|you)', 'used', 'costs?', 'prices?', 'charge', 'worth', 'pay',
  '(?:re)?order', 'buy', 'bought', 'ingredients?', 'active', 'moa', 'mode of action', 'irac', 'frac', 'hrac', 'epa', 'registration', 'sds', 'expires?', 'how (?:long|often|many)'].map((word) => `\\b(?:${word})\\b`).join('|'), 'i');
const YES = /^\W*(?:yes|yeah|yep|sure|ok|okay|right|that one)\b/i;
// How to recognize a pest, and nothing else that is asked of one ("tell me how to treat it").
const LOOKS = /\blooks? like\b|\bidentif\w+|\bid\b|\brecogni[sz]\w*|\bsigns? of\b|\bhow (?:do|can|would|could|to)(?: i| you| we)? (?:tell|know|spot)\b(?! (?:the customer|them|him|her|me)\b)/i;
const TREATMENT = /\b(?:treat\w*|steps?|kill\w*|spray\w*|products?|use|baits?|rid|controls?|prevent\w*|protocol|program|rates?|mix|do about|service|visit)\b/i;
const RATE = /\b(?:rates?|mix(?:ing)?|how much|amount|ounces?|grams?|gallons?|dose|dosage)\b/i;
const REENTRY = /\b(?:re-?entry|re-?enter|dry|dries|pets?|kids|children|back (?:in|on|inside))\b/i;

// ── One product ──

const PLACES = new Set(['lawn', 'inside', 'outside', 'indoor', 'outdoor'].map(stem));
// Where it is put down. A rate for one of these is never said for another ("Spiders, outside" when he asks for inside).
const WHERE = Object.entries({
  inside: 'inside indoor interior kitchen bath bathroom bedroom attic crawlspace crawl', outside: 'outside outdoor exterior perimeter foundation patio yard', lawn: 'lawn turf grass yard',
}).map(([place, words]) => [place, new Set(stems(words))]);
const placesIn = (text) => WHERE.filter(([, words]) => stems(text).some((word) => words.has(word))).map(([place]) => place);
function wrongPlace(use, words) {
  const [asked, on] = [placesIn(words), placesIn(use)];
  return asked.length > 0 && on.length > 0 && !on.some((place) => asked.includes(place));
}
const placeNote = (use, words) => (placesIn(words).length && !placesIn(use).length ? 'This rate does not say where, so check the label for that' : null);
const partsOf = (use) => use.replace(/\([^()]*\)/g, ' ').split(/,|\band\b|\bor\b|\//).map(stems).filter((part) => part.length);

// "Purple nutsedge, second spray": what comes after the target says how, and is no target itself.
const HOW = /\d|\b(?:first|second|spray|mound|whole|foam|mist|prevention|slows|alone|mixed|monthly|high-cut|band|frames|edges|voids|attics)\b/i;
const withoutPlaces = (part) => part.filter((word) => !PLACES.has(word));
function targetsOf(use) {
  const [first, ...rest] = use.replace(/\([^()]*\)/g, ' ').split(',');
  return partsOf([first, ...rest.filter((part) => !HOW.test(part))].join(',')).map(withoutPlaces).filter((part) => part.length);
}

/** How well each use fits the question: a whole target in it ("carpenter ants" over "ants"), then every part he named ("fire
 * ants, one mound"), then the place. 0 = not asked: "second spray" alone names nothing, unless all the uses are for one target. */
function fits(uses, words) {
  const asked = new Set(stems(words));
  const said = (part) => part.every((word) => asked.has(word));
  const oneTarget = new Set(uses.map(({ use }) => JSON.stringify(targetsOf(use)))).size === 1;
  return uses.map(({ use }) => {
    const parts = partsOf(use);
    const open = new Set(parts.flat());
    const not = (use.match(/\(not ([^()]*)\)/i)?.[1] || '').replace(/\b(?:and|or)\b/g, ' ');
    if (wrongPlace(use, words) || stems(not).some((word) => !open.has(word) && asked.has(word))) return 0;
    const targets = targetsOf(use).filter(said);
    const named = parts.map(withoutPlaces).filter((part) => part.length && said(part));
    if (!named.length || (!targets.length && !oneTarget)) return 0;
    return Math.max(0, ...targets.map((part) => part.length)) * 100 + named.length * 10 + [...open].filter((word) => PLACES.has(word) && asked.has(word)).length;
  });
}

// Words that ask for a rate and name no pest, place or grass.
const ASKING = new Set(stems(`a an and are at can do does for from get give go have hear how i in into is it its like me mix mixing much my need of on
  one please put rate read say should start tell tank that the them there this to today up use using want water we what whats when which will with would yard you your
  against kill killing treat treating some these those any about around by off inside outside indoor outdoor lawn
  amount dose label ounce fluid gram gallon pound square foot feet thousand hundred per yes yeah yep sure ok okay right product spray hey waves`));

/** With one use on file: is it safe to say? Not when a word of his is unknown here ("white grubs" for a caterpillar rate). */
function namesNothingElse(name, use, words) {
  const known = new Set(stems(`${name} ${use}`));
  return stems(words).every((word) => /^\d/.test(word) || word.length < 2 || known.has(word) || ASKING.has(word));
}

function usesAsked({ name, uses = [] }, words) {
  if (uses.length === 1 && !wrongPlace(uses[0].use, words) && namesNothingElse(name, uses[0].use.replace(/\(not [^()]*\)/i, ''), words)) return uses;
  const said = stems(words);
  const scores = fits(uses, words);
  // "Fire ants" is not on file as "Ants": a word of his right before the pest must be known too.
  const another = (use) => {
    const known = new Set(stems(`${name} ${use}`));
    return said.some((word, i) => i > 0 && known.has(word) && !PLACES.has(word) && !stems(name).includes(word) && !known.has(said[i - 1]) && !ASKING.has(said[i - 1]));
  };
  const scored = uses.map((use, i) => ({ use, score: another(use.use) ? 0 : scores[i] }));
  const best = Math.max(...scored.map(({ score }) => score));
  return best > 0 ? scored.filter(({ score }) => score === best).map(({ use }) => use) : [];
}

const stepWords = ({ step, rate }) => (step ? `${step} is ${rate}` : rate);
function amountWords({ amount, water_gal: water, covers_sqft: covers }) {
  if (!amount) return null;
  return `That is ${amount}${water && !/ in /.test(amount) ? ` in ${water} gal` : ''}${covers ? `, for ${covers} sq ft` : ''}`;
}

function rateWords({ name, warnings, conditions, yearly_limit: yearly }, use, words) {
  const { rates = [] } = use;
  const start = rates.find((rate) => rate.start_here) || (rates.length === 1 ? rates[0] : null);
  const limits = [placeNote(use.use, words), use.warning, start?.note, use.note, use.sprayer, yearly, ...[warnings, conditions].flat()].filter((text) => typeof text === 'string');
  if (!rates.length) return use.warning ? saidWithin(`${name}, ${use.use}: ${use.warning}`, []) : null;
  const first = start ? `${rates.length > 1 ? 'start at ' : ''}${start.rate}` : rates.map(stepWords).join('; ');
  const others = start ? rates.filter((rate) => rate !== start).map((rate) => [stepWords(rate), rate.note].filter(Boolean).join(', ')) : [];
  const water = start?.water || use.water;
  return saidWithin(`${name}, ${use.use}: ${first}`, [start && amountWords(start), ...limits, water && `Water: ${water}`, ...others]);
}

/** The rate he asked for, or the question which one. Only when he asks for a rate, names a pest or a place, or says yes to
 * the one he was offered. */
function rateOrQuestion(result, words) {
  const { name, uses = [] } = result;
  const wanted = RATE.test(words) || YES.test(words) || fits(uses, words).some(Boolean);
  if (!uses.length || !wanted) return null;
  const asked = usesAsked(result, words);
  if (asked.length === 1) return rateWords(result, asked[0], words);
  const which = (asked.length ? asked : uses).map(({ use }) => use);
  if (which.length === 1) return questionWith(`${name} has one rate here, for ${which[0]}. Is that the one?`, []);
  return questionWith(`${name} has ${which.length} rates${asked.length ? ' for that' : ''}. Which one?`, which);
}

function product(result, words) {
  const { name, safety = {}, not_used: notUsed } = result;
  if (!name || ANOTHER_SUBJECT.test(words)) return null;
  if (notUsed) return saidWithin(`We no longer use ${name}`, []);
  if (GEAR.test(words)) return safety.ppe ? saidWithin(`${name}: ${safety.ppe}`, [safety.reentry]) : null;
  if (REENTRY.test(words) && !RATE.test(words) && safety.reentry) return saidWithin(`${name}: ${safety.reentry}`, []);
  return rateOrQuestion(result, words);
}

// ── One visit of a protocol ──

const GENERAL = new Set(['treatment', 'visit', 'service', 'control', 'protocol', 'the', 'and', 'for', 'program'].map(stem));
const linesOf = (visit) => String(visit.primary || '').split('\n').map((line) => line.trim()).filter(Boolean);
const monthOf = (visit) => MONTHS.findIndex((month) => month.startsWith(String(visit.month).slice(0, 3)));

// Speech has no sure capitals, and "may" is also a verb: it is the month after "in", at the end, or before what a visit is called.
const MAY = /\b(?:in|for|of|during|next|last)\s+may\b|\bmay\W*$|\bmay(?:'s)?\s+(?:visit|steps?|treatment|lawn|trees?|shrubs?|service|program|protocol|round)\b/i;
const saysMonth = (month, words) => (month === 'May' ? MAY : new RegExp(`\\b${month}\\b`, 'i')).test(words);

/** By month: the one month he said, else next month or this one. "In 2 months", "the next visit" or two months: none is picked. */
function visitByMonth(visits, words) {
  const said = MONTHS.filter((month) => saysMonth(month, words));
  const thisMonth = etParts(new Date()).month - 1;
  const next = /\bnext month\b/i.test(words);
  const unclear = said.length > 1 || (!said.length && /\d|\bnext\b/i.test(words.replace(/\bnext month\b/i, '')));
  if (unclear) return null;
  const month = said.length ? MONTHS.indexOf(said[0]) : (thisMonth + (next ? 1 : 0)) % 12;
  return visits.find((visit) => monthOf(visit) === month);
}

/** By name: the one visit whose title fits his words best. In a tie only a title he said whole ("German Roach Treatment", with
 * a vehicle one beside it); "bed bug treatment" does not say which one. */
function visitByName(visits, words) {
  const asked = new Set(stems(words));
  const scored = visits.map((visit) => {
    const title = [...new Set(stems(linesOf(visit)[0]))].filter((word) => !GENERAL.has(word));
    const score = title.filter((word) => asked.has(word)).length;
    return { visit, score, whole: score === title.length };
  });
  const best = Math.max(...scored.map(({ score }) => score));
  const top = scored.filter(({ score }) => score === best);
  if (best === 0) return null;
  const [one, another] = top.length > 1 ? top.filter(({ whole }) => whole) : top;
  return one && !another ? one.visit : null;
}

const byMonth = (visits) => visits.every((visit) => monthOf(visit) >= 0);
const PROTOCOL_ASKING = new Set(stems(`${MONTHS.join(' ')} month now next step work job list walk through remind about lawn tree shrub
  wear glove goggles glasses respirator mask ppe safety gear protect protection protective`));

/** The visit he asked for, or null: also when he names something that visit is not about ("roof rats" is no "Roof-Entry Cover"). */
function visitAsked({ name }, visits, words) {
  const byName = visits.length === 1 ? visits[0] : visitByName(visits, words);
  const visit = byMonth(visits) ? visitByMonth(visits, words) : byName;
  if (!visit) return null;
  const known = new Set(stems(`${name} ${byMonth(visits) ? '' : linesOf(visit)[0]}`));
  return stems(words).every((word) => known.has(word) || word.length < 2 || [ASKING, GENERAL, PROTOCOL_ASKING].some((set) => set.has(word))) ? visit : null;
}

/** The gear of the visit he named, before the program's: one visit can need more than the rest (a respirator, thicker gloves). */
function gearWords(plan, visits, words) {
  const visit = visitAsked(plan, visits, words);
  if (!visit && visits.some(({ safety }) => safety?.length)) return saidWithin(`${plan.name}: the gear is not the same for every visit. Ask for the gear and name the visit`, [], { more: true });
  const rules = [...(visit?.safety || []), ...(plan.safety_rules || [])];
  const gear = rules.filter((rule) => GEAR.test(rule));
  const title = visit?.safety?.length ? linesOf(visit)[0] : plan.name;
  return rules.length ? saidWithin(`${title}, safety`, [...gear, ...rules.filter((rule) => !gear.includes(rule))]) : null;
}

function protocol({ protocol: plan }, words) {
  const visits = (plan?.visits || []).filter((visit) => linesOf(visit).length);
  if (!visits.length || ANOTHER_SUBJECT.test(words)) return null;
  if (GEAR.test(words)) return gearWords(plan, visits, words);
  const visit = visitAsked(plan, visits, words);
  if (!visit) return byMonth(visits) || visits.length === 1 ? null : questionWith(`${plan.name} has ${visits.length} visits. Which one?`, visits.map((each) => linesOf(each)[0]));
  const [title, ...steps] = byMonth(visits) ? [`${plan.name}, ${MONTHS[monthOf(visit)]}`, ...linesOf(visit)] : linesOf(visit);
  return saidWithin(title, steps, { more: Boolean(visit.secondary || visit.safety?.length) });
}

// ── A pest ──

/** Only the approved Pest ID entry, only its "How to recognize" line: the lines beside it can be staff notes. */
function pest({ results }, words) {
  const [first] = results || [];
  if (first?.category !== 'pest_id' || !LOOKS.test(words) || TREATMENT.test(words) || ANOTHER_SUBJECT.test(words)) return null;
  const title = first.title.replace(/\s*\([^()]*\)/g, '');
  const asked = new Set(stems(words));
  if (!stems(title).some((word) => word !== 'bug' && asked.has(word))) return null;
  const line = /^How to recognize: (.+)$/m.exec(first.snippet || '')?.[1];
  return line ? saidWithin(title, line.split(/;\s*/)) : null;
}

// ── His answer to "Which one?" ──

/** Only when every word of his is one of the choices' or says nothing: "outside" is an answer, "what about termites" is not. */
function answersChoice({ name, uses = [], protocol: plan }, words) {
  const choices = [name, ...uses.map(({ use }) => use.replace(/\(not [^()]*\)/i, '')), plan?.name, ...(plan?.visits || []).map((visit) => linesOf(visit)[0])];
  const known = new Set(stems(choices.join(' ')));
  return stems(words).every((word) => known.has(word) || ASKING.has(word) || GENERAL.has(word));
}

/** `before` = what he said earlier in this conversation. "Outside" after "mix rate for crickets" is read with it, from the
 * newest words back, and only when that settles it. */
const withEarlier = (make) => (result, words, before = []) => {
  const made = make(result, words);
  if ((made && !made.asksAloud) || !before.length || !answersChoice(result, words)) return made;
  const tries = before.map((_words, i) => make(result, [...before.slice(before.length - 1 - i), words].join(' ')));
  return tries.find((answer) => answer && !answer.asksAloud) || made || tries.find(Boolean) || null;
};

const READING = { get_product_info: withEarlier(product), get_protocol: withEarlier(protocol), search_knowledge_base: pest };

module.exports = { READING };
