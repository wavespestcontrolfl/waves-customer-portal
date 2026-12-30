'use strict';

/**
 * Rates, protocol steps, safety gear and pest ID read aloud in the glasses (owner "Yes, build the reading aloud",
 * 2026-12-29, GATE_GLASSES_READING). As in glasses-answers.js the model only picks the lookup: every word said here comes
 * from what the lookup returned, so a rate the model gets wrong is not heard. The product, the use and the visit are always
 * named. When the question does not say which one, no rate is guessed: he hears what to ask for. Limits come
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
const sentence = (text) => `${forTheEar(text).replace(/[.;,:]+$/, '')}.`;
const HAS_COST = /\$|\bdollars?\b/i;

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

// ── What he asked about ──

const stem = (word) => word.replace(/^cockroach/, 'roach').replace(/s$/, '').replace(/e$/, '').replace(/y$/, 'i');
const stems = (text) => (String(text).toLowerCase().match(/[a-z]+|\d+/g) || []).map(stem);
const GEAR = /\b(?:wear|gloves?|goggles|glasses|respirator|mask|ppe|safety|gear|protect\w*)\b/i;
const RATE = /\b(?:rates?|mix(?:ing)?|how much|amount|ounces?|grams?|gallons?)\b/i;
const REENTRY = /\b(?:re-?entry|re-?enter|dry|dries|pets?|kids|children|back (?:in|on|inside))\b/i;

// ── One product ──

const PLACES = new Set(['lawn', 'inside', 'outside', 'indoor', 'outdoor'].map(stem));
const partsOf = (use) => use.replace(/\([^()]*\)/g, ' ').split(/,|\band\b|\bor\b|\//).map(stems).filter((part) => part.length);

/** How well a use fits the question: a whole name in it ("carpenter ants" over "ants"), then the place. 0 = not asked. */
function fit(use, asked) {
  const parts = partsOf(use);
  const open = new Set(parts.flat());
  const not = (use.match(/\(not ([^()]*)\)/i)?.[1] || '').replace(/\b(?:and|or)\b/g, ' ');
  if (stems(not).some((word) => !open.has(word) && asked.has(word))) return 0;
  const named = parts.filter((part) => !part.every((word) => PLACES.has(word)) && part.every((word) => asked.has(word)));
  if (!named.length) return 0;
  return Math.max(...named.map((part) => part.length)) * 10 + [...open].filter((word) => PLACES.has(word) && asked.has(word)).length;
}

function usesAsked(uses, words) {
  if (uses.length === 1) return uses;
  const asked = new Set(stems(words));
  const scored = uses.map((use) => ({ use, score: fit(use.use, asked) }));
  const best = Math.max(...scored.map(({ score }) => score));
  return best > 0 ? scored.filter(({ score }) => score === best).map(({ use }) => use) : [];
}

const stepWords = ({ step, rate }) => (step ? `${step} is ${rate}` : rate);
function amountWords({ amount, water_gal: water, covers_sqft: covers }) {
  if (!amount) return null;
  return `That is ${amount}${water && !/ in /.test(amount) ? ` in ${water} gal` : ''}${covers ? `, for ${covers} sq ft` : ''}`;
}

function rateWords({ name, warnings, conditions, yearly_limit: yearly }, use) {
  const { rates = [] } = use;
  const start = rates.find((rate) => rate.start_here) || (rates.length === 1 ? rates[0] : null);
  const limits = [use.warning, start?.note, use.note, use.sprayer, yearly, ...[warnings, conditions].flat()].filter((text) => typeof text === 'string');
  if (!rates.length) return use.warning ? saidWithin(`${name}, ${use.use}: ${use.warning}`, []) : null;
  const first = start ? `${rates.length > 1 ? 'start at ' : ''}${start.rate}` : rates.map(stepWords).join('; ');
  const others = start ? rates.filter((rate) => rate !== start).map((rate) => [stepWords(rate), rate.note].filter(Boolean).join(', ')) : [];
  const water = start?.water || use.water;
  return saidWithin(`${name}, ${use.use}: ${first}`, [start && amountWords(start), ...limits, water && `Water: ${water}`, ...others]);
}

function product(result, words) {
  const { name, uses = [], safety = {}, not_used: notUsed } = result;
  if (!name) return null;
  if (notUsed) return saidWithin(`We no longer use ${name}`, []);
  if (GEAR.test(words)) return safety.ppe ? saidWithin(`${name}: ${safety.ppe}`, [safety.reentry]) : null;
  if (REENTRY.test(words) && !RATE.test(words) && safety.reentry) return saidWithin(`${name}: ${safety.reentry}`, []);
  const asked = usesAsked(uses, words);
  if (asked.length === 1) return rateWords(result, asked[0]);
  if (!uses.length) return null;
  const which = (asked.length ? asked : uses).map(({ use }) => use);
  return saidWithin(`${name} has ${which.length} rates${asked.length ? ' for that' : ''}. Ask again and say which`, which, { more: true });
}

// ── One visit of a protocol ──

const GENERAL = new Set(['treatment', 'visit', 'service', 'control', 'protocol', 'the', 'and', 'for', 'program'].map(stem));
const linesOf = (visit) => String(visit.primary || '').split('\n').map((line) => line.trim()).filter(Boolean);
const monthOf = (visit) => MONTHS.findIndex((month) => month.startsWith(String(visit.month).slice(0, 3)));

/** By month: the month he said, else this one. */
function visitByMonth(visits, words) {
  const said = MONTHS.findIndex((month) => new RegExp(`\\b${month}\\b`, month === 'May' ? '' : 'i').test(words));
  const month = said >= 0 ? said : etParts(new Date()).month - 1;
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

function protocol({ protocol: plan }, words) {
  const visits = (plan?.visits || []).filter((visit) => linesOf(visit).length);
  if (!visits.length) return null;
  if (GEAR.test(words)) {
    const rules = plan.safety_rules || [];
    const gear = rules.filter((rule) => GEAR.test(rule));
    return rules.length ? saidWithin(`${plan.name}, safety`, [...gear, ...rules.filter((rule) => !gear.includes(rule))]) : null;
  }
  if (visits.every((visit) => monthOf(visit) >= 0)) {
    const visit = visitByMonth(visits, words);
    return visit ? saidWithin(`${plan.name}, ${MONTHS[monthOf(visit)]}`, linesOf(visit), { more: Boolean(visit.secondary) }) : null;
  }
  const visit = visits.length === 1 ? visits[0] : visitByName(visits, words);
  if (visit) return saidWithin(linesOf(visit)[0], linesOf(visit).slice(1), { more: Boolean(visit.secondary) });
  return saidWithin(`${plan.name} has ${visits.length} visits. Ask again and say which`, visits.map((each) => linesOf(each)[0]), { more: true });
}

// ── A pest ──

/** Only the approved Pest ID entry, only its "How to recognize" line: the lines beside it can be staff notes. */
function pest({ results }, words) {
  const [first] = results || [];
  if (first?.category !== 'pest_id') return null;
  const title = first.title.replace(/\s*\([^()]*\)/g, '');
  const asked = new Set(stems(words));
  if (!stems(title).some((word) => word !== 'bug' && asked.has(word))) return null;
  const line = /^How to recognize: (.+)$/m.exec(first.snippet || '')?.[1];
  return line ? saidWithin(title, line.split(/;\s*/)) : null;
}

const READING = { get_product_info: product, get_protocol: protocol, search_knowledge_base: pest };

module.exports = { READING };
