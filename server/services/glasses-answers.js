'use strict';

/**
 * Answers about a stop, said aloud in the glasses (owner "Yes, add 3 through 8." 2026-12-28, GATE_GLASSES_ANSWERS). The model
 * picks the lookup; the sentence is made here from what the lookup returned, never from the model's words, so a wrong or
 * careless line of the model is not heard. Every sentence says whom and what it is about, so it is true also when he meant
 * something else. A code, a balance, a price, a phone number and staff notes are never said: people nearby can hear. He is
 * told that there is one, and it is on the phone.
 */
const db = require('../models/db');
const { actions, DISCOVERY_TOOL } = require('./intelligence-bar/action-registry');
const { executeTechTool } = require('./intelligence-bar/tech-tools');
const { redactFreeTextAccessCodes } = require('./technician-visit-scope');
const { TERMINAL_APPOINTMENT_STATUSES } = require('./intelligence-bar/proposal-pins');
const { longDay } = require('./intelligence-bar/voice-fields');
const { glassesAnswersLive, glassesReadingLive } = require('../config/feature-gates');
const { READING } = require('./glasses-reading');
const { etDateString } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');
const { visitHoldLive } = require('./visit-hold');

const LONGEST = 300;
const PRODUCTS_SAID = 3;
const UNITS = { fl_oz: 'fluid ounces', oz: 'ounces', gal: 'gallons', lb: 'pounds', g: 'grams', tsp: 'teaspoons', each: '' };

const stop = (text) => `${String(text).trim().replace(/[.;,]+$/, '')}.`;
const andList = (items) => (items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items.at(-1)}` : items[0]);
const named = (name) => String(name || '').replace(/ ?\bnull\b/g, '').trim() || 'this customer'; // the lookups join an empty last name as "null"
const street = (address) => String(address || '').split(',')[0].trim();
function atTime(time) {
  const [, hour, minute] = /^(\d{1,2}):(\d{2})/.exec(time || '') || [];
  return hour ? ` at ${hour % 12 || 12}${minute === '00' ? '' : `:${minute}`} ${hour >= 12 ? 'PM' : 'AM'}` : '';
}

// What a thief could use, also without a digit: a code in words, where the key is, that nobody is home.
const DIGIT_WORD = '(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)';
const TELLS_A_WAY_IN = new RegExp(`\\b(?:codes?|pins?|passcode|password|combo|combination|keys?|keypad|fob|lock ?box|alarm|hidden|hides?|unlocked|away|vacation|out of town|(?:not|nobody|no one)(?: is)?(?: at)? home|${DIGIT_WORD}[ ,-]+${DIGIT_WORD})\\b`, 'i');
const LONG_NUMBER = /\d{3}|\d[\s.-]+\d|[$#*@]|\[redacted\]/i;

// Money, also without a dollar sign.
const MONEY = /\b(?:dollars?|bucks|cents|cash|balance|ow(?:e|es|ed|ing)|due|prices?|costs?|fees?|bill(?:s|ed|ing)?|invoices?|charg(?:e|es|ed|ing)|pa(?:y|ys|id|ying)|payments?|autopay|credits?|refund(?:s|ed)?|discounts?)\b/i;

const wordsOf = (text) => String(text).toLowerCase().match(/[a-z0-9]+/g) || [];

/** True when a note holds a saved code, also one that is an ordinary word, or any word of it. */
function holdsCode(note, codes) {
  const said = wordsOf(note);
  return codes.map(wordsOf).some((code) => code.some((word) => word.length > 1 && said.includes(word)) || (code.length > 0 && said.join('').includes(code.join(''))));
}

/** A note as it may be said, or null: with a code, a way in, a phone number or money in it, it stays on the phone. */
function sayable(note, codes) {
  const text = String(note || '').replace(/\s+/g, ' ').trim();
  return text && !MONEY.test(text) && !holdsCode(text, codes) && !LONG_NUMBER.test(redactFreeTextAccessCodes(text)) && !TELLS_A_WAY_IN.test(text) ? text : null;
}

/** The ids of these visits that are on hold. The lookups list one like any other: its status stays pending or confirmed. */
const onHold = async (ids) => (visitHoldLive() ? db('scheduled_services').whereIn('id', ids).whereNotNull('held_at').pluck('id') : []);

// ── His next stop ──

/** From his own route, as a technician's login reads it: an office login's lookup lists every technician's stops. */
async function nextStop({ date }, { tech }) {
  if (date !== etDateString()) return null;
  const route = await executeTechTool('get_my_route', { date }, { techId: tech.id, techName: tech.name, techRole: 'technician' });
  if (!Array.isArray(route.stops)) return null;
  const held = await onHold(route.stops.map((item) => item.id));
  const open = route.stops.filter((item) => !TERMINAL_APPOINTMENT_STATUSES.includes(item.status) && !held.includes(item.id));
  const next = open.find((item) => item.status !== 'on_site');
  if (!next) return { parts: [open.length ? 'This is your last stop today.' : 'You have no more stops today.'] };
  return { parts: [
    stop(`Your next stop is ${named(next.customer)}${atTime(next.time_window)}, ${next.service_type}${street(next.address) && `, ${street(next.address)}`}`),
    open.length > 1 ? `${open.length} stops are open today.` : 'It is your last one today.',
  ] };
}

// ── One stop ──

/** Both shapes of the property block: the visit facts' and the saved preferences'. */
function accessOf(property) {
  const { codes, ...block } = property || {};
  return {
    codes: Object.values(codes || [block.neighborhood_gate_code, block.property_gate_code, block.garage_code, block.lockbox_code]).filter(Boolean),
    sensitive: Boolean(block.chemicalSensitivities),
    pets: [block.pets || block.pet_details, block.petsSecuredPlan || block.pets_secured_plan],
    access: [block.accessNotes || block.access_notes, block.side_gate_access, block.parkingNotes || block.parking_notes],
    other: Boolean(block.specialInstructions || block.special_instructions),
  };
}

function noteParts(label, notes, codes) {
  const written = notes.filter((note) => String(note || '').trim());
  const said = written.map((note) => sayable(note, codes)).filter(Boolean);
  return { said: said.length ? stop(`${label}: ${said.join('; ')}`) : null, held: said.length < written.length };
}

/** The visit the answer is about: today's, else the next one. */
const saidVisit = ({ todays_service: today, upcoming_visits: later = [] }) => today || later[0];

function visitWords({ todays_service: today, upcoming_visits: later = [] }) {
  if (today) return `${today.service_type} today${atTime(today.time_window)}`;
  const [next] = later;
  return next ? `${next.service_type} on ${longDay(next.date)}${atTime(next.time_window)}` : 'no visit coming up';
}

async function stopDetails(result) {
  const visit = saidVisit(result);
  const held = visit?.id ? await onHold([visit.id]) : [];
  const access = accessOf(result.property);
  const pets = noteParts('Pets', access.pets, access.codes);
  const way = noteParts('Access', access.access, access.codes);
  const notes = access.other || pets.held || way.held || Boolean(visit?.notes || result.customer.notes);
  const waiting = [access.codes.length > 0 && 'a gate or door code', notes && 'notes'].filter(Boolean);
  return {
    // Safety first: what is cut for length is at the end.
    parts: [stop(`${named(result.customer.name)}, ${visitWords(result)}${held.length ? ', on hold' : ''}`), access.sensitive && 'There is a chemical sensitivity on file, look at your phone.',
      waiting.length > 0 && `On your phone: ${andList(waiting)}.`, pets.said, way.said],
    onPhone: access.sensitive || waiting.length > 0,
  };
}

// ── The last visit ──

function productWords({ name, amount }) {
  const [, number, unit] = /^([\d.]+) (\S+)$/.exec(amount || '') || [];
  return unit in UNITS ? `${number} ${UNITS[unit]}`.trim().concat(` of ${name}`) : name;
}

function lastVisit({ customer, services }) {
  const [last] = services || [];
  if (!last) return null; // an older visit can be finished without a report, so "never" is not said
  const { products } = last;
  const more = products.length - PRODUCTS_SAID;
  const used = products.slice(0, PRODUCTS_SAID).map(productWords).concat(more > 0 ? `${more} more` : []);
  return {
    parts: [stop(`The last report for ${named(customer)} is from ${longDay(dateOnlyString(last.date))}, ${last.type}${last.tech ? `, by ${last.tech}` : ''}`),
      used.length ? stop(`Used ${andList(used)}`) : 'No products are on it.', last.notes && 'The notes are on your phone.'],
    onPhone: Boolean(last.notes) || more > 0,
  };
}

/** The lookups with a sentence of their own. A new one is a decision: what it returns, and who can hear it. */
const ANSWERS = { get_my_route: nextStop, get_stop_details: stopDetails, get_service_history: lastVisit };

/** Whole sentences up to what the ear can follow; the rest is on the phone. */
function fitted({ parts, onPhone = false }) {
  const all = parts.filter(Boolean);
  let count = all.length;
  while (count > 1 && all.slice(0, count).join(' ').length > LONGEST) count -= 1;
  const say = all.slice(0, count).join(' ');
  return say.length <= LONGEST ? { say, ends: onPhone || count < all.length ? 'phone' : null } : null;
}

const onlyLookedUp = (steps) => steps.every(({ tool }) => tool === DISCOVERY_TOOL.name || actions.get(tool)?.kind === 'read');

/** The lookups that have a sentence now: his stops and the reading each have a switch. */
const spokenNow = () => [...(glassesAnswersLive() ? Object.keys(ANSWERS) : []), ...(glassesReadingLive() ? Object.keys(READING) : [])];

/** The answer of the last lookup in code-made words, or null: then the bar's own rules decide what is said. `words` = his;
 * `before` = his words earlier in this conversation. */
async function answerAloud(holder, { status, body }, words = '', before = []) {
  const steps = body?.toolActivity;
  if (status >= 400 || !Array.isArray(steps) || body.modelFailure || body.spokenLimit || body.pendingActions?.length) return null;
  const last = steps.at(-1);
  if (last?.status !== 'done' || !spokenNow().includes(last.tool) || !onlyLookedUp(steps)) return null;
  return wordsFor(last.tool, body.structuredData, { holder, words, before });
}

async function wordsFor(action, result, { holder, words, before }) {
  if (!result || result.error || result.choices) return null;
  const reads = Object.hasOwn(READING, action);
  const made = reads ? READING[action](result, words, before) : await ANSWERS[action](result, holder);
  const answer = made && !reads ? fitted(made) : made;
  return answer && { outcome: 'answered', asksAloud: false, action, ...answer };
}

/** For a spoken request: the lookups it starts with, so no step is paid for finding them, and what the model is told of them. */
const spokenLookups = (req) => (req.spokenBudget ? spokenNow() : []);
const ABOUT = {
  get_my_route: 'his next stop, how many are left', get_stop_details: 'one customer\'s stop, pets, access', get_service_history: 'the last visit and what was used',
  get_product_info: 'one product\'s rate, mix, safety gear, when people and pets may be back', get_protocol: 'the steps or safety rules of a visit', search_knowledge_base: 'how to recognize a pest',
};
function lookupNote(req) {
  const lookups = spokenLookups(req).map((name) => `${name} (${ABOUT[name]})`);
  return lookups.length ? `\nThese answers are read aloud for you, so for such a question make one of them your last lookup: ${lookups.join(', ')}.` : '';
}

module.exports = { answerAloud, spokenLookups, lookupNote };
