'use strict';

// The short path for a SPOKEN Intelligence Bar command (GATE_IB_VOICE_FAST, owner 2026-12-21). One small model call
// says which action the words ask for; code then reads the days, times, amounts and codes from the words itself
// (voice-words.js), finds the one customer and the one visit, and hands the bar the same tool call the long path
// would make. The route proposes it the usual way, so every check, pin and confirm card is the bar's own.
//   - The model never sees a customer record. It gets the words, a calendar and what kind of record is open on screen.
//   - The model and the code read a value differently, or two people or visits fit = one short question, no card.
//   - Anything else (an action not listed here, words left over, no price, the monthly limit, an error) = today's path,
//     with the same words, once.

const db = require('../../models/db');
const logger = require('../logger');
const MODELS = require('../../config/models');
const { callAnthropic } = require('../llm/call');
const { classifyAppointmentType } = require('../appointment-tagger');
const TaskContext = require('./task-context');
const Spend = require('./voice-spend');
const Words = require('./voice-words');
const Question = require('./voice-question');
const { saidExactly, withoutSaid } = require('./voice-exact');
const { nextStop, mySchedule, nextVisit, clockText } = require('./voice-answers');
const { unknownWords, saysWhere, streetType } = require('./voice-known-words');
const { holdsCode } = require('./house-note-tools');
const { replyClaimsUngroundedLabelTiming } = require('../sms-label-facts');
const { isReService } = require('../re-service');
const { customerCopyViolations } = require('../service-report/technician-report-copy');
const { isPlacedOrLegacyDateOnly, placedOrLegacySql } = require('../stops-ahead');
const { ACTIONS, SCHEMA, SYSTEM, UNITS, modelInput, longDay } = require('./voice-fields');
const { TERMINAL_APPOINTMENT_STATUSES } = require('./proposal-pins');
const { etDateString, dateOnlyString } = require('../../utils/datetime-et');

const LANE = 'ib_voice_fast';
const MAX_WORDS = 400; // characters: a longer dictation is not one short command
const MAX_OUTPUT_TOKENS = 2000;
const TIMEOUT_MS = 5000;
const CODES = { gate_code: 'property_gate_code', community_gate_code: 'neighborhood_gate_code', garage_code: 'garage_code', lockbox_code: 'lockbox_code' };

const dollars = (n) => `$${Number(n).toFixed(2).replace(/\.00$/, '')}`;

const bar = (reason) => ({ kind: 'full_bar', reason });
const CHOICES = 4;
const ask = (reason, question, choices = []) => ({ kind: 'ask', reason, question, choices: [...new Set(choices)].slice(0, CHOICES) });
const reply = (text) => ({ kind: 'answer', reply: text });
const norm = (value) => String(value || '').toLowerCase().replace(/[’']s\b/g, '').replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
const saidIn = (value, words) => {
  const said = new Set(`${norm(words)} ${norm(Words.fold(words))}`.split(' '));
  return norm(value).split(' ').every((word) => said.has(word));
};

// ── The people and visits the words name ────────────────────────────

const nameOf = (c) => [c.first_name, c.last_name].filter(Boolean).join(' ');

const VOWEL = { a: 'a', e: 'e', i: 'e', o: 'o', u: 'o' };
// How a name sounds, roughly (its consonants and first vowel): speech to text writes John for Jon and Smith for Smyth.
const soundOf = (name) => norm(name).split(' ').map((word) => word.replace(/ph/g, 'f').replace(/ck|c|q/g, 'k').replace(/z/g, 's').replace(/[hw]/g, '')
  .replace(/y/g, 'i').replace(/v/g, 'f')
  .replace(/(.)\1+/g, '$1').replace(/^([^aeiou]*)([aeiou])(.*)$/, (m, head, vowel, tail) => head + VOWEL[vowel] + tail.replace(/[aeiou]/g, ''))).join(' ');

/** Customers whose full, first or last name is what was said, and the live ones whose name only sounds like it. */
function namedLike(customers, said) {
  const names = (c) => [nameOf(c), ...(said.includes(' ') ? [] : [c.first_name, c.last_name])].filter(Boolean);
  const exact = customers.filter((c) => names(c).some((name) => norm(name) === said));
  const alike = exact.length ? customers.filter((c) => c.active && !exact.includes(c) && names(c).some((name) => soundOf(name) === soundOf(said))) : [];
  return { exact, alike };
}

// "Karen whitlocks visit": speech to text leaves the apostrophe out.
const withoutS = (name) => name.replace(/(?<=[a-z]{3})s$/, '');
// Only where it can be one: "cancel Karen whitlocks visit". In "text Alex Adams I'm outside" the s is his name.
const MODIFIER = '(?:next|first|upcoming|lawn|pest|control|care|mosquito|termite|rodent|tree|and|shrub|quarterly|today|tomorrow|[a-z]+day|january|february|march|april|may|june|july|august|september|october|november|december|\\d+|am|pm|morning|afternoon)';
function ownsIt({ action, person }, words) {
  const his = norm(person);
  if (['text_customer', 'house_note'].includes(action)) return new RegExp(`\\b${his} (?:house|home|place)\\b`).test(norm(words));
  return new RegExp(`\\b${his} (?:${MODIFIER} ){0,4}(?:visit|appointment|stop|service|job|house|home|place|gate|garage|lockbox|code|price|technician)s?\\b|\\b(?:to|at) ${his}$`).test(norm(words));
}
const nameSaid = (person, words) => saidIn(person, words) || (saidIn(`${norm(person)}s`, words) && ownsIt({ person: `${person}s` }, words));

async function allCustomers() {
  return db('customers').whereNull('deleted_at').orderByRaw('active DESC NULLS LAST').select('id', 'first_name', 'last_name', 'address_line1', 'city', 'active');
}

/** The customer's open visits from today on, soonest first. */
const VISIT_COLUMNS = ['id', 'scheduled_date', 'window_start', 'service_type', 'property_id', 'technician_id', 'service_address_line1', 'service_address_city', 'status', 'track_state', 'is_callback'];

async function openVisits(customerId, now = new Date()) {
  const rows = await db('scheduled_services').where({ customer_id: customerId }).where('scheduled_date', '>=', etDateString(now))
    .whereNotIn('status', TERMINAL_APPOINTMENT_STATUSES).orderBy([{ column: 'scheduled_date' }, { column: 'window_start' }]).limit(60)
    .select(VISIT_COLUMNS);
  return rows.map((row) => ({ ...row, date: dateOnlyString(row.scheduled_date), time: String(row.window_start || '').slice(0, 5) }));
}

/** What is really booked for the customer, soonest first: no visit that was moved away, is held, is over, or waits for a day. */
async function comingVisits(customerId, now = new Date()) {
  const { liveStops } = require('../visit-tech-relay');
  const { atStop } = require('../tech-instant-answers');
  const rows = await liveStops(db('scheduled_services').where({ customer_id: customerId }).where('scheduled_date', '>=', etDateString(now)), db)
    .whereRaw(placedOrLegacySql()).orderBy([{ column: 'scheduled_date' }, { column: 'window_start' }]).limit(60)
    .select(VISIT_COLUMNS);
  return rows.map((row) => ({ ...row, here: atStop(row), date: dateOnlyString(row.scheduled_date), time: String(row.window_start || '').slice(0, 5) }));
}

async function visitById(id) {
  return db('scheduled_services').where({ id }).first('id', 'customer_id');
}

/** The open stops of one day on this login's own route, in order; `here` = he is there now. Services of one customer at one time are one stop (stops-ahead.js). */
async function dayStops(technicianId, date) {
  const Day = require('../tech-instant-answers');
  const stops = new Map();
  for (const row of (await Day.dayStops(db, technicianId, date)).filter(isPlacedOrLegacyDateOnly)) { // one that waits for its place is no stop yet
    const key = `${row.customer_id}|${row.window_start || ''}`;
    const stop = stops.get(key) || { ...row, here: false, services: [] };
    stop.here ||= Day.atStop(row);
    stop.services.push(row.service_type);
    stops.set(key, stop);
  }
  return [...stops.values()].map(({ services, ...stop }) => ({ ...stop, service_type: [...new Set(services)].join(' and ') }));
}

const LOOKUPS = { dayStops, allCustomers, openVisits, comingVisits, visitById, customerById: TaskContext.customerById };

const asCustomer = (c) => ({ customer: { id: c.id, name: nameOf(c), city: norm(c.city), address: norm(c.address_line1) } });

const POINTS_AT_SCREEN = /^(?:this|that|the|her|him|them|his|their)(?: (?:customer|one|house|home|client|person|lady|guy|visit|stop))?$/;

const homeKey = (address) => norm(address).split(' ').map((word) => streetType(word) || word).join(' '); // "12 Oak St" is 12 Oak Street, not 12 Oak Avenue
const streetKey = (address) => (/^(?:\d+ )?[a-z0-9]+/.exec(norm(address)) || [''])[0];

/** The customers with that name, and the ones whose name sounds like it. */
function namedAs(everyone, fields, words) {
  const said = norm(fields.person);
  // "Cancel Alex Adams visit" can be Alex Adam's or Alex Adams': both, when both are customers.
  const spellings = [said, ownsIt(fields, words) && withoutS(said), !saidIn(said, words) && `${said}s`].filter(Boolean).map((name) => namedLike(everyone, name));
  const exact = [...new Set(spellings.flatMap((found) => found.exact))];
  return { exact, alike: [...new Set(spellings.flatMap((found) => found.alike))].filter((c) => !exact.includes(c)) };
}

/** "Mary Smith at 88 Lake Drive": the house number and the street's first word, both said. "Mary Smith in Bradenton": the city. */
function livingAt(found, street, words, person) {
  const said = ` ${norm(words)} `;
  if (!street) return found.filter((c) => norm(c.city) && ['in', person, 'the'].some((before) => said.includes(` ${before} ${norm(c.city)} ${before === 'the' ? 'one ' : ''}`) || said.includes(` ${norm(c.city)} ${person} `)));
  const type = new RegExp(` ${street} ([a-z]+) `).exec(said)?.[1]; // "Palm Drive" is not Palm Avenue
  return found.filter((c) => saidIn(street, words) && [streetKey(c.address_line1), streetKey(c.address_line1).replace(/^\d+ /, '')].includes(street)
    && (!streetType(type) || saysWhere(type, { address: c.address_line1 })));
}

// His message or note is for the customer or about the home. A city in it ("we are in Bradenton") does not say who is meant.
// Null when they are not found in what he said: then nothing tells which city is part of the message.
function withoutHisWords(fields, words) {
  if (!fields.message) return words;
  const [, afterName] = fields.person && norm(fields.message).startsWith(`${norm(fields.person)} `) ? fields.message.split(new RegExp(`^${norm(fields.person).replace(/ /g, '\\W+')}\\W+`, 'i')) : []; // the model may put the name in with them
  const request = withoutSaid(afterName || fields.message, words);
  // "Text him that Jane Doe is on the way": Jane is in the message, and somebody else gets it.
  return request && fields.person && /\b(?:him|her|them|customer)\b|\b(?:that|says?|saying) $/.test(norm(request).split(norm(fields.person))[0]) ? null : request;
}

async function customerOnScreen(fields, words, screen, find) {
  if (!screen.customerId) return ask('no_person', 'Which customer?');
  if (!fields.open_record && !fields.person) return { ...ask('no_person', `Do you mean ${screen.name}, the customer on your screen?`, [`Yes, ${screen.name}`]), people: [screen.customerId] };
  // The model can miss a name he did say: then it is not the one on his screen.
  const said = ` ${norm(words)} `;
  const everyone = await find.allCustomers();
  if (everyone.some((c) => String(c.id) !== String(screen.customerId) && norm(nameOf(c)).includes(' ') && said.includes(` ${norm(nameOf(c))} `))) return bar('another_person_named');
  const open = everyone.find((c) => String(c.id) === String(screen.customerId));
  if (!open) return bar('person_not_found');
  // "Her visit in Bradenton" with the Mary Smith of Sarasota open: another one.
  return norm(fields.street).split(' ').every((word) => !word || saysWhere(word, { city: open.city, address: open.address_line1 })) ? asCustomer(open) : bar('street_not_matched');
}

// The record he picked from the ones he was asked about. A name in his words that is not this customer's is somebody else.
async function customerPicked(fields, words, find, chosenId) {
  const everyone = await find.allCustomers();
  const chosen = everyone.find((c) => String(c.id) === String(chosenId));
  if (!chosen) return bar('person_not_found');
  const said = ` ${norm(words)} `;
  const another = everyone.some((c) => norm(nameOf(c)).includes(' ') && soundOf(nameOf(c)) !== soundOf(nameOf(chosen)) && said.includes(` ${norm(nameOf(c))} `));
  const { exact, alike } = fields.person ? namedAs([chosen], fields, words) : { exact: [chosen], alike: [] };
  return another || !(exact.length + alike.length || POINTS_AT_SCREEN.test(norm(fields.person)) || soundOf(fields.person) === soundOf(nameOf(chosen))) ? bar('another_person_named') : asCustomer(chosen);
}

/** "Sarasota Mary Smith": the city said before the name says which one, like "Mary Smith in Sarasota". */
function cityFirst(fields, everyone) {
  const person = norm(fields.person);
  const city = !fields.street && everyone.map((c) => norm(c.city)).find((place) => place && person.startsWith(`${place} `));
  return city && !namedLike(everyone, person).exact.length ? { ...fields, person: person.slice(city.length + 1), street: city } : fields;
}

async function findCustomer(heard, words, screen, find, chosenId) {
  let fields = heard;
  if (chosenId) return customerPicked(fields, words, find, chosenId);
  if (!fields.person || POINTS_AT_SCREEN.test(norm(fields.person))) return customerOnScreen(fields, words, screen, find);
  if (!nameSaid(fields.person, words)) return bar('person_not_in_words');
  const everyone = await find.allCustomers();
  fields = cityFirst(fields, everyone);
  const { exact, alike } = namedAs(everyone, fields, words);
  if (!exact.length) return bar('person_not_found');
  const found = everyone.filter((c) => exact.includes(c) || alike.includes(c)); // one order, whichever spelling was heard: "the second one"
  // "This Smith" with a Smith on screen is that Smith.
  const open = found.find((c) => String(c.id) === String(screen.customerId));
  const street = streetKey(fields.street);
  const inCity = found.filter((c) => norm(c.city) && norm(c.city) === norm(fields.street) && saidIn(norm(c.city), words)); // the city, in the box of the street
  const there = inCity.length ? inCity : livingAt(found, street, words, norm(fields.person));
  if (street && there.length !== 1) return bar('street_not_matched');
  const [one] = [there, found].find((list) => list.length === 1) || [fields.open_record && open];
  if (one) return asCustomer(one);
  const label = (c) => [nameOf(c), c.address_line1, c.city].filter(Boolean).join(', ');
  if (new Set(found.map(label)).size < found.length) return bar('people_look_the_same');
  if (found.length > CHOICES) return bar('too_many_people');
  return { ...ask('two_people', `More than one customer is named ${fields.person}. Which one?`, found.map(label)), people: found.map((c) => c.id) };
}

// Words that name a visit in a way this file does not follow ("her March visit", "the last one", "both visits"). Without
// them the next visit would be taken, so today's path gets the command. A price also stops at words for a single visit.
const VISIT = '(?:visit|appointment|stop|service|one)';
const OTHER_VISIT = new RegExp(`\\b(?:(?:last|final|second|third|fourth|fifth|2nd|3rd|4th|other|following|previous) (?:[a-z]+ ){0,2}${VISIT}|${VISIT} (?:after|before|in (?:march|may))|both|except|skip)\\b`);
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
// "Her March visit", "the January lawn visit": the month names the visit, it is not the day to move it to.
const MONTH_VISIT = new RegExp(`\\b(${MONTHS.join('|')}) (?=(?:(?!to |for |on )[a-z]+ )?(?:visit|appointment|stop|service)\\b)`, 'i');
const monthOfVisit = (words) => { const m = MONTH_VISIT.exec(words); return m ? MONTHS.indexOf(m[1].toLowerCase()) + 1 : null; };
const MANY_VISITS = /\b(?:visits|appointments|stops|all|every|each|everything|rest of)\b/;
const ONE_PRICE = new RegExp(`\\b(?:(?:next|first|upcoming) (?:[a-z]+ ){0,2}${VISIT}|just|only|once|one time|this time)\\b`);
// "Just this visit" is the open one, and said so.
const THIS_ONE = new RegExp(`\\b(?:just|only)(?: for)? (?=this (?:one )?${VISIT}\\b)|(?<=\\bthis (?:one )?${VISIT}) only\\b`, 'g');
// "This visit" is the one open on the screen, also when its customer is named. With no visit of that customer open, it is
// not a visit this file can pick.
const THIS_VISIT = /\bthis (?:one )?(?:visit|one|appointment|stop|(service))\b/;
function pointsAtVisit(words, customer, screen) {
  const m = THIS_VISIT.exec(norm(words));
  if (!m) return false;
  return screen.visitId && String(customer.id) === String(screen.customerId) ? true : !m[1] && bar('visit_not_followed');
}
function visitNotFollowed(action, words) {
  const said = norm(words);
  return OTHER_VISIT.test(said) || (action === 'visit_price' ? ONE_PRICE.test(said.replace(THIS_ONE, '')) : MANY_VISITS.test(said));
}

// The same kind of service (pest, lawn, mosquito); a service with no kind of its own is matched by its name.
const CALLBACK = /\b(?:call ?backs?|re ?services?|re ?treat(?:ment)?s?|warranty)\b/;
const ANY_SERVICE = new Set('control care treatment treatments service services visit visits appointment appt stop job program plan rate price spray spraying regular'.split(' '));
const KIND_SAID = new Set('pest pests bug bugs lawn lawns grass yard mosquito mosquitoes mosquitos termite termites rodent rodents'.split(' '));
/** Every word he says about the service must be the visit's own ("monthly" is not bi-monthly, "aeration" no lawn care), and of the same kind. */
function sameService(visit, service) {
  const [said, booked] = [service, visit.service_type].map((text) => norm(text).replace(/\b(bi|semi) (?=[a-z])/g, '$1'));
  const [asked, callback] = [CALLBACK.test(said), visit.is_callback === true || isReService({ serviceType: visit.service_type })];
  if (asked !== callback && (asked || /\bregular\b/.test(said))) return false; // a callback is not her regular visit, and the other way around
  const { tag } = classifyAppointmentType(service);
  const kinds = asked || tag === 'general' ? ANY_SERVICE : KIND_SAID;
  return said.replace(CALLBACK, ' ').split(' ').every((word) => !word || ANY_SERVICE.has(word) || kinds.has(word) || booked.split(' ').includes(word))
    && (asked || tag === 'general' || classifyAppointmentType(visit.service_type).tag === tag);
}

// "Her Tuesday morning visit": any visit that starts in that half of the day.
const atTime = (booked, said) => booked === said || (Boolean(booked) && ((said === 'morning' && booked < '12:00') || (said === 'afternoon' && booked >= '12:00')));

const visitText = (v) => `${v.service_type}, ${longDay(v.date)}${v.time ? ` at ${clockText(v.time)}` : ''}`;

// "Her pest and lawn visit" is two of them: one card cannot hold both.
const KIND = /\b(?:pest|lawn|mosquito|termite|rodent|tree|shrub|palm|wdo|flea|roach|bed bug)/g;
const manyKinds = (service) => new Set((norm(service).match(KIND) || []).map((kind) => kind.replace('shrub', 'tree'))).size > 1;

// "Her next appointment" is the next one booked, whichever is open.
const NEXT_VISIT = new RegExp(`\\b(?:next|upcoming) (?:[a-z]+ ){0,6}${VISIT}\\b`);

// One visit: the open one, else the next one that fits the service, day and time said. Two kinds of service, or the
// same service at two homes, is a question.
function pickVisit(visits, fields, said, screen) {
  if (!visits.length) return bar('no_open_visit');
  let fits = visits;
  if (said.pointed || (fields.open_record && !fields.person && screen.visitId && !said.next)) fits = fits.filter((v) => String(v.id) === String(screen.visitId));
  if (fields.service) {
    fits = fits.filter((v) => sameService(v, fields.service));
  }
  if (said.month) fits = fits.filter((v) => Number(v.date.slice(5, 7)) === said.month);
  if (said.currentDay) fits = fits.filter((v) => said.currentDay.includes(v.date));
  if (said.currentTime) fits = fits.filter((v) => said.currentTime.some((time) => atTime(v.time, time))); // a visit with no time on file is never "the three o'clock"
  if (!fits.length) return ask('no_visit_fits', 'I found no visit like that. Which one?', visits.map(visitText));
  // "Next Thursday" or "seven o'clock" can be two days or two hours: a visit on each is a question, not the first one.
  const twoWays = (readings, key) => readings?.length > 1 && new Set(fits.map((v) => v[key])).size > 1;
  if (twoWays(said.currentDay, 'date') || twoWays(said.currentTime, 'time')) return ask('two_visits', 'Which visit?', fits.map(visitText));
  const kinds = new Map(fits.map((v) => [`${v.service_type}|${v.property_id || ''}`, v]).reverse());
  if (kinds.size > 1) return ask('two_visits', 'Which visit?', [...kinds.values()].reverse().map(visitText));
  return { visit: fits[0] };
}

// ── The values the words say ────────────────────────────────────────

// The model's current and new value against the ones code read. Every value said must be used once, every value the
// model gives must have been said, and of two values the new one comes last, after "to", "for", "on", "at" or "make it".
const NEW_VALUE_NEXT = /\b(?:to|for|on|at|til|until|make (?:it|that|this)|(?:to|should) be)(?: the| a)? *$/;
function matchValues({ said, current, wanted, folded, format, what }) {
  const question = (values) => ask(`${what}_unclear`, `Which ${what}?`, values.flatMap((m) => m.readings).map(format));
  if ([current, wanted].filter(Boolean).length !== said.length || said.some((m) => !m.readings.length)) return question(said);
  const first = current ? said[0].readings : null;
  const last = wanted ? said[said.length - 1] : null;
  const wrong = (first && !first.includes(current)) || (last && !last.readings.includes(wanted));
  const newNotLast = first && last && !NEW_VALUE_NEXT.test(folded.slice(0, last.index));
  if (wrong || newNotLast) return question(said);
  if (last && last.readings.length > 1) return question([last]);
  return { wanted: wanted || null, current: first };
}

function readDayAndTime(fields, words, now) {
  const month = monthOfVisit(words);
  const folded = Words.fold(month ? words.replace(MONTH_VISIT, '') : words);
  const day = Words.daysIn(folded, now);
  const clock = Words.timesIn(day.rest);
  if (day.unsupported || clock.unsupported) return bar('day_or_time_not_read');
  // "New Year's Eve, December 31": one day, said twice in a row.
  const said = day.days.filter((d, i, all) => !(i && d.readings.length === 1 && String(d.readings) === String(all[i - 1].readings) && (fields.action === 'my_schedule' || !folded.slice(all[i - 1].end, d.index).trim())));
  // The model may put "March 22" in the year that is over; the words say no year, and code read the next one.
  const comingYear = (date) => (date && date < etDateString(now) && said.flatMap((d) => d.readings).find((read) => read.slice(4) === date.slice(4))) || date;
  // "Bump her Tuesday visit to Monday": the model gave only the new day; the first one names the visit.
  const namesTheVisit = fields.action === 'move_visit' && !fields.current_day && fields.day && said.length === 2 && said[0].readings.length
    && new RegExp(`^ (?:(?!to |for |on |until )[a-z]+ ){0,2}${VISIT}\\b`).test(folded.slice(said[0].end));
  const days = matchValues({ said, current: namesTheVisit ? said[0].readings[0] : comingYear(fields.current_day), wanted: comingYear(fields.day), folded, format: longDay, what: 'day' });
  if (days.kind) return days;
  const times = matchValues({ said: clock.times, current: fields.current_time, wanted: fields.time, folded: day.rest, format: clockText, what: 'time' });
  if (times.kind) return times;
  return { month, day: days.wanted, currentDay: days.current, time: times.wanted && clockText(times.wanted), currentTime: times.current };
}

const oneAmount = (reason, amounts, format) => ask(reason, 'Which amount?', amounts.map(format));

function readPrice(fields, words, now) {
  const { amounts, unclear, unsupported } = Words.amountsIn(monthOfVisit(words) ? words.replace(MONTH_VISIT, '') : words, now);
  if (unsupported) return bar('price_not_read');
  if (unclear.length) return oneAmount('price_unclear', unclear[0], String);
  const distinct = [...new Set(amounts)];
  const fromTo = distinct.length === 2 && /\bfrom \$?[\d.]+ (?:dollars |bucks )?to \$?[\d.]+/.test(Words.fold(words));
  const price = fromTo ? distinct[1] : distinct[0];
  if (!distinct.length) return ask('no_price', 'What price for each visit?');
  if ((distinct.length > 1 && !fromTo) || price !== fields.amount || !(price > 0)) return oneAmount('price_unclear', distinct, dollars);
  return { price };
}

function readStock(fields, words, now) {
  if (!fields.product || !saidIn(fields.product, words)) return bar('product_not_read');
  if (fields.unit === 'other') return bar('unit_not_read');
  const { rest } = Words.daysIn(Words.fold(words), now);
  if (Words.numberNotRead(rest)) return bar('amount_not_read');
  // A number in the product's own name ("Taurus 9.1") is not the amount.
  const inName = Words.numbersIn(Words.fold(fields.product)).map((n) => n.value);
  const numbers = Words.numbersIn(rest).filter((n) => !inName.includes(n.value));
  if (!numbers.length) return ask('no_amount', `How much ${fields.product}, and in what unit?`);
  if (!fields.unit) return ask('no_unit', `${numbers[0].value} what? Gallons, ounces, pounds?`);
  const withUnit = numbers.filter((n) => new RegExp(`^ ?(?:${UNITS[fields.unit]})\\b`).test(rest.slice(n.end)));
  if (numbers.length !== 1 || withUnit.length !== 1 || numbers[0].value !== fields.amount) {
    return oneAmount('amount_unclear', numbers, (n) => `${n.value} ${fields.unit.replace('_', ' ')}`);
  }
  return { quantity: numbers[0].value };
}

const CODE_TALK = new RegExp(`\\b(?:to get into|the|a|an|is|to|his|her|their|hoa|new|now|changed|update|updated|set|save|front|back|side|main|driveway|property|house|gate|gates|garage|lockbox|keypad|door|code|codes|community|neighborhood|entry|for|oh|\\d+|${Words.NUMBER_WORDS.join('|')})\\b`, 'g');

// "<name>'s garage code changed": the only wording whose name may be dropped. Anything more after the code ("... back door entry") may be a way in.
const NAMED_CODE = new RegExp(`^(?:\\w+ ){0,3}codes? ?(?:\\b(?:is|are|was|has|now|new|changed|updated?|oh|\\d+|${Words.NUMBER_WORDS.join('|')})\\b ?)*$`);

const WAY_IN = /\b(?:entry|entrance|keys? (?:is|are|under|behind))\b/; // "the key is under the mat"

// Nothing but words about the code itself: "driveway gate", "Tom Nguyen's garage code changed". "Main entry is the back door" is a way in.
function onlyTheCode(text, fields) {
  const plain = norm(text);
  if (/\bentry is (?:now )?(?:the|a|his|her|their)\b/.test(plain)) return false;
  const name = `${norm(fields.person)} `;
  if (!WAY_IN.test(plain)) return !plain.replace(name.trim(), '').replace(CODE_TALK, '').replace(/\bit\b/g, '').trim();
  const named = plain.startsWith(name) && NAMED_CODE.test(plain.slice(name.length));
  return !(named ? plain.slice(name.length) : plain).replace(CODE_TALK, '').trim();
}

function readAccess(fields, words) {
  const folded = Words.fold(words);
  // "Oh" beside a digit that fold() left alone: a zero of the code, or just "oh".
  if (/\b(?:pound|star|hash|asterisk|double|triple|oh \d+|\d+ oh)\b|[#*]/.test(folded)) return bar('code_not_read');
  const said = Words.digitRuns(folded);
  const input = {};
  for (const [field, param] of Object.entries(CODES)) {
    if (!fields[field]) continue;
    const at = said.indexOf(fields[field]);
    if (at < 0) return ask('code_unclear', 'Say the code again, one digit at a time?');
    said.splice(at, 1);
    input[param] = fields[field];
  }
  // A note that only repeats the code ("driveway gate code") is no note, and a code never goes into the note's free text.
  const saved = Object.values(input);
  const note = saved.length && onlyTheCode(fields.access_note, fields) ? '' : fields.access_note;
  if (Words.digitRuns(Words.fold(note)).some((run) => saved.includes(run))) return bar('code_in_note');
  // "Texted over her gate code", "use 9931 on the keypad": talk about the code that is no way in: today's path. "For entry it's the side gate" stays.
  if (saved.length && note && !WAY_IN.test(norm(note))) return bar('note_beside_a_code');
  if (fields.pets) input.pet_details = fields.pets;
  if (note) input.access_notes = note;
  const notes = `${fields.pets} ${note}`;
  const added = norm(notes).replace(/\b(?:there|is|are|a|an|the|and|has|have|on|in|do|to)\b/g, ' ').trim();
  if (added && !saidIn(added, words)) return bar('note_not_in_words');
  // "No dogs" must never be saved as "dogs".
  const negatives = (value) => (String(value).toLowerCase().match(/\b(?:no|not|never|none|without|nobody|don['’]?t|doesn['’]?t|isn['’]?t|aren['’]?t|can['’]?t|won['’]?t)\b/g) || []).length;
  if (negatives(notes) !== negatives(words)) return bar('note_negative_lost');
  const inNotes = Words.digitRuns(Words.fold(notes));
  if (said.some((run) => !inNotes.includes(run))) return ask('code_unclear', 'Which code goes where?');
  return Object.keys(input).length ? { input } : bar('nothing_to_save');
}

// ── From fields to the bar's own tool call ──────────────────────────

const call = (name, input) => ({ kind: 'action', toolUse: { name, input: Object.fromEntries(Object.entries(input).filter(([, v]) => v !== null && v !== undefined && v !== '')) } });

// "Can we do his pest service Wednesday" about a customer whose pest visit is on the calendar most likely moves it.
// Without a word that clearly books one more, ask: a second visit nobody wanted is a wrong card.
const BOOKS_ONE_MORE = /\b(?:book|another|extra|additional|one more|new (?:visit|appointment)|add (?:a|an|another)|schedule (?:a|an|another))\b/;
function alreadyBooked(fields, words, visits) {
  if (BOOKS_ONE_MORE.test(norm(words))) return null;
  const same = visits.find((v) => sameService(v, fields.service));
  return same ? ask('already_booked', `There is already a visit: ${visitText(same)}. Move that one, or book another?`, ['Move that one', 'Book another']) : null;
}

// "Cancel her visit" is one visit. "Cancel Jane Doe" may mean everything she has: today's path. So is a question, and any
// word that is not understood (voice-known-words.js): who is told, the bill, a condition, her plan.
// "Her visit is canceled" can be a question; "I need it canceled" is none.
const A_QUESTION = /^(?:(?:uh|um|hey|so|ok|okay|and|waves) )*(?:is|are|has|have|did|was|were|do|does)\b|\b(?:is|are|was|were|has|did|does) (?:her|his|their|the|this|that|it|she|he|they|we|you)\b/;
const ONE_VISIT = /\b(?:visit|appointment|stop)\b/;
// It removes something, so he must say so: a cancellation needs one of these, not only the absence of another request.
const CANCELS = /\b(?:cancel|(?:needs?|wants?|get|have|like|please)\b.*\bcancell?ed|call (?:\w+ ){0,4}off|(?:take|pull|yank|cross|knock|get|come|comes|scratch|strike)\b.*\b(?:off|(?:from|out of) the (?:schedule|calendar|books?))|get rid of|remove|drop|scratch|kill|nix|dump|ditch|axe|scrap|wipe|cut|clear|delete|strike)\b/;
const MAY_CANCEL = /\b(?:might|may|undo|uncancel|reminder|discount|can (?!you|we|i)\w+)\b/;
const OFF_A_ROUTE = /\b(?:routes?|my)\b|\b(?:his|her|their) (?:schedule|calendar|list)\b/; // "take her off my route": somebody else can still go
function cancelsOneVisit(words, { said, pointed, screen }) {
  const plain = norm(words).replace(/\b(?:on|from) my screen\b/, '').trim();
  const theOpenOne = Boolean(screen?.visitId) && /\bthis(?: (?:please|now|here|for me))*$/.test(plain); // "go ahead and cancel this"
  if (!CANCELS.test(plain) || MAY_CANCEL.test(plain) || A_QUESTION.test(plain)) return false;
  return (/\bcancel/.test(plain) || !OFF_A_ROUTE.test(plain)) && Boolean(ONE_VISIT.test(plain) || pointed || theOpenOne || said.currentDay || said.currentTime);
}
const HOUSE_NOTE = /\b(?:house|home) notes?\b/;
// A code has its own fields, which are kept from screens and models; the note is not the place (house-note-tools.js).
const A_CODE = /\b(?:codes?|pin|password|combo|combination|keypad|lockbox)\b/;
// The name he said, the city of the customer found and what he said of the street that is really in that address: the words
// around his own that need no place on the card.
const knownWords = (fields, { customer }) => [fields.person, `${norm(fields.person)}s`, customer.city, ...norm(fields.street).split(' ').filter((word) => onlyWhere(word, customer))].join(' ');

// What a text may say about a treatment is the label's matter: our own checks of customer copy and of the texting AI read it, and
// today's path has the facts. They hold any time at all, so when we arrive and "keep the dog inside" with no time are taken out first.
const A_NUMBER = `(?:\\d+|an?|few|couple(?: of)?|half|${Words.NUMBER_WORDS.join('|')})`;
const A_WHILE = `(?:(?:about|maybe|like|another|only|just) )*${A_NUMBER}(?:[- ]${A_NUMBER})? (?:minutes?|mins?|hours?)`;
const NOT_THE_LABEL = new RegExp([`(?:['’](?:m|re|s)|\\b(?:am|are|is|be|running)) ${A_WHILE} (?:out|late|behind|away|early)\\b(?! (?:of|from))`, `\\b(?:late|behind)(?: by)? ${A_WHILE}\\b`,
  `(?:^|[,.]|\\band) ?${A_WHILE} (?:out|away)\\b(?! (?:of|from))`, `\\b(?:i|we)['’](?:m|re|ll) (?:be )?(?:pulling|heading|rolling|coming|driving|swinging|stopping|getting|arriving|leaving)(?: \\w+){0,5} (?:in|within) ${A_WHILE}\\b`,
  `^(?:pulling|heading|rolling|coming|driving|swinging|stopping|getting|arriving|leaving)(?: \\w+){0,5} (?:in|within) ${A_WHILE}\\b`,
  `\\b(?:i|we)(?:['’](?:ll|m|re)| will| can| am| are)(?: be)?(?: there| over| back| at \\w+ \\w+| on (?:my|our) way)?,? (?:in|within) ${A_WHILE}\\b`,
  '\\b(?:put|keep|have|get|lock) (?:the|your) \\w+ (?:in|inside|up|away)(?= please|[.,!?]|$)'].join('|'), 'gi');
const needsTheLabel = (message) => customerCopyViolations(message.replace(NOT_THE_LABEL, ' ')).length > 0 || replyClaimsUngroundedLabelTiming(message.replace(NOT_THE_LABEL, ' '), '');
// "When is MY next stop at Tom's": another technician's visit is no answer.
const HIS_OWN = /\b(?:my|i)\b/;
// "I'm at the curb if she hasn't called yet": she is the one who gets it, so that part is for Waves.
const ONLY_IF_SHE = /\b(?:(?:if|unless|once|when|until|after|before|as soon as) (?:she|he)|only (?:if|when)|unless)\b/;
// "Pull John Carver off my route for the 29th" takes him off that day: no move to it.
const OFF_THE_ROUTE = /^(?=.*\b(?:off|from)\b).*\b(?:route|schedule|calendar|books?|list|board|sheet|run)\b/;

const BUILD = {
  async text_customer(fields, ctx) {
    const { customer, exact } = ctx;
    const message = saidExactly('message', fields.message, exact, knownWords(fields, ctx));
    if (message && ONLY_IF_SHE.test(norm(message))) return bar('condition_in_message');
    if (message && needsTheLabel(message)) return bar('label_facts_first');
    return message ? call('send_sms', { customer_id: customer.id, message }) : bar('message_not_exact');
  },
  async house_note(fields, ctx) {
    const { customer, exact } = ctx;
    if (!HOUSE_NOTE.test(norm(exact)) || A_CODE.test(norm(exact)) || holdsCode(exact)) return bar('note_or_code');
    const note = saidExactly('note', fields.message, exact, knownWords(fields, ctx));
    return note ? call('add_house_note', { customer_id: customer.id, note }) : bar('note_not_exact');
  },
  async cancel_visit(fields, ctx) {
    if (unknownWords('cancel_visit', { ...ctx, fields, words: monthOfVisit(ctx.words) ? ctx.words.replace(MONTH_VISIT, '') : ctx.words }).length) return bar('word_not_known');
    return cancelsOneVisit(ctx.words, ctx) ? call('cancel_appointment', { appointment_id: ctx.visit.id }) : bar('cancel_what');
  },
  async next_visit(fields, { customer, visits, words, now, technicianId, pointed, screen }) {
    if (/\bpull\b(?! up)/.test(norm(words)) || CANCELS.test(norm(words))) return bar('another_question'); // "pull his next visit": look it up, or take it off? "Nix her next visit" is no question
    if (pointed || (screen.visitId && !/\b(?:next|again|upcoming|due)\b/.test(norm(words)))) return bar('another_question'); // "what time is that appointment": the open one
    const day = Words.daysIn(Words.fold(words), now); // "is she booked Tuesday", "her next visit at 1 PM": not simply the next one
    const time = Words.timesIn(day.rest);
    if (day.days.length || day.unsupported || time.times.length || time.unsupported || unknownWords('next_visit', { words, fields, customer, now }).length) return bar('another_question');
    const next = visits.find((v) => !fields.service || sameService(v, fields.service));
    if (HIS_OWN.test(norm(words)) && next && String(next.technician_id) !== String(technicianId)) return bar('another_question');
    const kinds = norm(fields.service).match(KIND) || [];
    if (!next && visits.some((v) => kinds.some((kind) => norm(v.service_type).includes(kind)))) return bar('another_question'); // a termite inspection, when he asks for "termite"
    return reply(nextVisit(customer, visits, fields.service, next));
  },
  async move_visit(fields, { said, visit, words }) {
    if (OFF_THE_ROUTE.test(norm(words))) return bar('off_the_route');
    if (!said.day && !said.time) return { ...ask('no_day', 'What day and time should it move to?'), visitId: visit.id };
    if ((said.day || visit.date) === visit.date && (!said.time || fields.time === String(visit.time).slice(0, 5))) return bar('already_then');
    return call('reschedule_appointment', { appointment_id: visit.id, new_date: said.day || visit.date, new_time_window: said.time });
  },
  async book_visit(fields, { said, customer, words, now, find }) {
    if (!fields.service) return ask('no_service', 'What service should I book?');
    if (!saidIn(fields.service, words)) return bar('service_not_in_words');
    if (!said.day) return ask('no_day', 'What day should I book it for?');
    if (!said.time) return ask('no_time', 'What time should I book it for?');
    if (fields.amount || /\$|\bdollars?\b|\bbucks\b/i.test(words)) return bar('booking_with_price');
    return await alreadyBooked(fields, words, await find.openVisits(customer.id, now)) || call('create_appointment', { customer_id: customer.id, scheduled_date: said.day, service_type: fields.service, time_window: said.time });
  },
  async assign_technician(fields, { visit, words }) {
    if (!fields.technician) return { ...ask('no_technician', 'Which technician?'), visitId: visit.id };
    if (!saidIn(fields.technician, words)) return bar('technician_not_in_words');
    return call('assign_technician', { service_ids: [visit.id], technician_name: fields.technician });
  },
  async save_access(fields, { customer, words, exact }) {
    if (HOUSE_NOTE.test(norm(exact))) return bar('note_or_code'); // he asked for the note, and a code has no place in it
    const read = readAccess(fields, words);
    return read.input ? call('update_property_access', { customer_id: customer.id, ...read.input }) : read;
  },
  async visit_price(fields, { customer, visits, screen, words, now, pointed }) {
    const day = Words.daysIn(Words.fold(words), now);
    if (monthOfVisit(words)) return bar('price_of_one_visit');
    if (day.days.length || day.unsupported) return bar('price_from_a_day');
    const read = readPrice(fields, words, now);
    if (read.kind) return read;
    // "This visit" is one visit; a customer's name alone is every coming visit of that service.
    // "Starting with this visit" is that visit and every later one: today's path, unless it is the next one anyway. "From 40
    // dollars to 45" is the old price, not where it starts.
    const onward = pointed && /\b(?:start|starting|starts|from(?! \d)|since|beginning|forward|on out|future|after|onward|onwards)\b/.test(norm(Words.fold(words)));
    if (onward && String(visits[0]?.id) !== String(screen.visitId)) return bar('price_from_a_later_visit');
    const { among, only } = pointed && !onward
      ? { among: visits.filter((v) => String(v.id) === String(screen.visitId)), only: screen.visitId } : { among: visits, only: null };
    const picked = pickVisit(among, fields, {}, screen);
    if (!picked.visit) return picked;
    return call('reprice_future_visits', { customer_id: customer.id, service: fields.service || picked.visit.service_type, new_price: read.price, appointment_id: only });
  },
};

const STOCK = {
  stock_add: (fields, quantity) => ['adjust_stock', { product_name: fields.product, movement_type: 'restock', quantity, unit: fields.unit }],
  stock_lost: (fields, quantity) => ['adjust_stock', { product_name: fields.product, movement_type: 'damaged_lost', quantity, unit: fields.unit }],
  stock_count: (fields, quantity) => ['adjust_stock', { product_name: fields.product, movement_type: 'correction', set_total: quantity, unit: fields.unit }],
  restock_request: (fields, quantity) => ['create_restock_request', { product_name: fields.product, quantity, unit: fields.unit }],
};
const ON_A_VISIT = new Set(['move_visit', 'assign_technician', 'cancel_visit']);
const NEEDS_VISITS = new Set([...ON_A_VISIT, 'visit_price', 'next_visit']);
const REALLY_BOOKED = new Set(['cancel_visit', 'next_visit']); // what is read aloud as the next one is what is canceled
const MOVES = /\b(?:move|push|bump|slide|shift|reschedule|change)\b/i;
const WITH_A_DAY = new Set([...ON_A_VISIT, 'book_visit']);

/** He said the street or the city, or picked the customer by them, and a visit is at another home of this customer. */
function atAnotherHome({ customer, visits, exact, words, picked }) {
  const street = streetKey(customer.address).replace(/^\d+ /, '');
  const said = ` ${norm(`${exact} ${words}`)} `;
  if (!street || !(picked || [street, customer.city].some((place) => place && said.includes(` ${place} `)))) return false;
  return visits.some((v) => norm(v.service_address_line1) && (homeKey(v.service_address_line1) !== homeKey(customer.address) || (v.service_address_city && norm(v.service_address_city) !== customer.city)));
}

/** Why the visit found is not the one he means, or null. */
function notTheVisit({ visit, visitId, words, technicianId }) {
  if (visitId && String(visit.id) !== String(visitId)) return bar('visit_changed'); // the one he was asked about is gone
  return /\b(?:my|with me)\b/.test(norm(words)) && String(visit.technician_id) !== String(technicianId) ? bar('not_his_visit') : null; // "cancel my next visit with Jane"
}

// The customer's visits on ctx, and for a move or a technician the one visit meant. Returns a question, today's path, or null.
async function addVisits(fields, ctx, find) {
  if (visitNotFollowed(fields.action, ctx.words)) return bar('visit_not_followed');
  if (manyKinds(fields.service)) return bar('many_kinds');
  if (REALLY_BOOKED.has(fields.action) && fields.service && !saidIn(fields.service, ctx.words)) return bar('service_not_in_words');
  const pointed = pointsAtVisit(ctx.words, ctx.customer, ctx.screen);
  if (pointed.kind) return pointed;
  ctx.pointed = pointed;
  ctx.visits = await (REALLY_BOOKED.has(fields.action) ? find.comingVisits : find.openVisits)(ctx.customer.id, ctx.now);
  if (ctx.visits.some((v) => v.here)) return bar('visit_under_way'); // is "her next visit" this one or the one after it?
  if (atAnotherHome(ctx)) return bar('visit_at_another_home');
  if (!ON_A_VISIT.has(fields.action)) return null;
  const picked = pickVisit(ctx.visits, fields, { ...ctx.said, pointed, next: NEXT_VISIT.test(norm(ctx.words)) }, ctx.screen);
  ctx.visit = picked.visit;
  return picked.visit ? notTheVisit(ctx) : picked;
}

// "Visit" and "March visit" name no kind of service.
const GENERIC_SERVICE = new RegExp(`\\b(?:${MONTHS.join('|')}|visits?|appointments?|stops?|jobs?|slot)\\b`, 'gi');
// A model sometimes writes an empty field as "" with its quotes.
function cleaned(answer) {
  const fields = Object.fromEntries(Object.entries(answer || {}).map(([k, v]) => [k, typeof v === 'string' ? (/[a-z0-9]/i.test(v) ? v.replace(/^["'`\s]+|["'`\s]+$/g, '') : '') : v]));
  if (POINTS_AT_SCREEN.test(norm(fields.person))) Object.assign(fields, { person: '', open_record: true }); // "her" names nobody
  if (fields.action === 'next_stop' && fields.person) fields.action = 'next_visit'; // "Mary Smith's next stop" is hers, not his
  return { ...fields, service: String(fields.service || '').replace(GENERIC_SERVICE, ' ').replace(/\s+/g, ' ').trim() };
}

// The numbers of a street address are not a time, a price or a code, and neither is "the Venice one".
const withoutStreet = (fields, words, { city } = {}) => [streetKey(fields.street), city && `the ${city} one`].filter(Boolean)
  .reduce((left, where) => left.replace(new RegExp(`\\b${where.replace(/ /g, '\\s+')}\\b`, 'i'), ' '), words);

function groundStock(heardFields, words, now) {
  const fields = heardFields.unit === 'fl_oz' && !/\bfl/i.test(words) ? { ...heardFields, unit: 'oz' } : heardFields; // he said ounces
  const heard = Words.daysIn(Words.fold(words), now);
  // Stock that came in, was lost or was counted today is saved as now. Any other day, or a day to order by, is not on the card.
  const today = etDateString(now);
  const onlyToday = fields.action !== 'restock_request' && heard.days.every((d) => d.readings.length === 1 && d.readings[0] === today);
  if (heard.unsupported || (heard.days.length && !onlyToday)) return bar('stock_with_a_day');
  const read = readStock(fields, words, now);
  return read.kind ? read : call(...STOCK[fields.action](fields, read.quantity));
}

// A day said with a technician or a cancellation is the day the visit is on, whichever field the model used.
function readSaid(fields, words, now) {
  if (!['assign_technician', 'cancel_visit'].includes(fields.action)) return readDayAndTime(fields, words, now);
  if (MOVES.test(words)) return bar('move_and_assign');
  const on = { current_day: fields.current_day || fields.day, current_time: fields.current_time || fields.time, day: '', time: '' };
  // The model left out the one day he said ("scratch tomorrow's stop"): code read it, and it can only be the visit's.
  const { days } = Words.daysIn(Words.fold(words), now);
  if (!on.current_day && days.length === 1 && days[0].readings.length) [on.current_day] = days[0].readings;
  // "Karen's Thursday stop": the model gave the Thursday a week later. There must still be a visit on the day code read.
  const aWeekOff = on.current_day && days.length === 1 && days[0].readings.length === 1 && Date.parse(on.current_day) - Date.parse(days[0].readings[0]) === 7 * 864e5;
  if (aWeekOff && !/\b(?:next|following|week)\b|\d(?:st|nd|rd|th)\b/.test(Words.fold(words))) [on.current_day] = days[0].readings;
  return readDayAndTime({ ...fields, ...on }, words, now);
}

// The small model may take a question for the nearest one of these three. A word that is not known (another town,
// a technician, "last") goes to today's path: a wrong fact said aloud is as bad as a wrong card.
const AFTER_THIS_ONE = /\b(?:after|once|when) (?:this(?: (?:one|stop|house|visit|job|yard|lawn|place|customer))?|here|I(?:['’]m| am)? (?:done|finished?|wrap(?:ped)? up|leave|pull out|take off|roll out)(?: of)?(?: here| this(?: one)?)?)(?=[,.?!]|$| (?:where|who|what)(?:['’]?s)?\b)/i;

/** What is left of his own day, or another day of his. A day that is over has no open stops to tell. */
async function groundOwnDay(fields, words, { now, find, technicianId }) {
  if (!technicianId) return bar('no_own_route');
  const question = words.replace(AFTER_THIS_ONE, '').replace(/\bwhere (?:do |am |should )?I(?:['’]m)? (?:(?:gotta|got to|need to|have to|going to|gonna|supposed to) )?(?:drive|driving)\b/i, 'where');
  if (unknownWords(fields.action, { words: question, fields, now }).length) return bar('another_question');
  const today = etDateString(now);
  if (fields.action === 'next_stop') {
    const day = Words.daysIn(Words.fold(question), now); // "my next stop on December 30th", "at three"
    const time = Words.timesIn(day.rest);
    if (day.unsupported || day.days.some((d) => d.readings.some((date) => date !== today)) || time.times.length || time.unsupported) return bar('another_question');
    const stops = await find.dayStops(technicianId, today);
    // "After this" is after the stop he is at. On the road it could be the one after that.
    return question === words || stops.some((stop) => stop.here) ? reply(nextStop(stops)) : bar('another_question');
  }
  const said = readDayAndTime(fields, words, now);
  if (said.kind) return said;
  const date = said.day || today;
  if (said.time || date < today) return bar('day_not_answered');
  return reply(mySchedule(await find.dayStops(technicianId, date), date, date === today));
}

// With stock, "the tube busted open" changes nothing on the card. A second request, a condition or a number does.
const ANOTHER_REQUEST = /\d|\b(?:and|if|unless|then|also|but|not|text|call|email|tell|remind|order|request|move|book|cancel|assign|change|make)\b/;
const FILLER = /\b(?:okay|ok|uh|um|hey|so|well|yeah|yes|alright|actually|please|thanks|thank you|now|oh)\b/g;

// A new price is for every coming visit, so these add nothing to it.
const ONWARD = /\b(?:(?:going|moving) forward|from (?:now|here) on(?: out)?)\b/g;

/** "Office called in, so cancel Alice Brandt's visit": it comes before anybody is named, and asks for nothing. */
function isSmallTalk(fields, words) {
  const [said, left, person] = [words, fields.left_over, fields.person].map(norm);
  const [at, name] = [said.indexOf(left), person ? said.indexOf(person) : -1];
  return Boolean(left) && at === said.indexOf(left.split(' ')[0]) && at >= 0 && at < 20 && (name < 0 || at + left.length <= name) && !ANOTHER_REQUEST.test(left.replace(/\bso$/, ''));
}

/** Words the fields do not hold and the card would lose, or ''. "In Venice" stays, for onlyWhere() to compare with the customer. */
function leftOver(fields, words) {
  // Some answers copy the whole question here. It holds nothing the question itself does not (unknownWords reads it).
  if (ANSWERS.has(fields.action) && norm(words).startsWith(norm(fields.left_over))) return '';
  // "The garage code changed, it's now 2580": only the code again.
  if (fields.action === 'save_access' && onlyTheCode(fields.left_over, fields)) return '';
  if (!STOCK[fields.action] && isSmallTalk(fields, words)) return '';
  const left = norm(norm(fields.left_over).replace(FILLER, '').replace(fields.action === 'visit_price' ? ONWARD : /^over (?=in )| (?:visit|appointment|stop)$/g, ''));
  return STOCK[fields.action] && !ANOTHER_REQUEST.test(left) ? '' : left;
}

// "The Venice one on Elm Street": words left over that only say which customer, and are right about the one found.
const onlyWhere = (left, customer) => left.split(' ').every((word) => !word || saysWhere(word, customer));

// The fields each action puts on its card or checks. Anything else the model heard ("with Adam" on a move or a booking)
// would be lost without a word: today's path. In his message or note they are his words, and one outside it is refused
// there (saidExactly).
const DAY_AND_TIME = ['day', 'time', 'current_day', 'current_time'];
const HIS_WORDS = ['person', 'street', 'message', 'service', 'technician', 'product', 'pets', 'access_note', ...DAY_AND_TIME];
const STOCK_FIELDS = ['product', 'amount', 'unit', 'day'];
const USES = {
  move_visit: ['person', 'street', 'service', ...DAY_AND_TIME],
  book_visit: ['person', 'street', 'service', 'amount', ...DAY_AND_TIME],
  assign_technician: ['person', 'street', 'service', 'technician', ...DAY_AND_TIME],
  save_access: ['person', 'street', ...Object.keys(CODES), 'pets', 'access_note'],
  visit_price: ['person', 'street', 'service', 'amount', 'day'],
  cancel_visit: ['person', 'street', 'service', ...DAY_AND_TIME],
  text_customer: HIS_WORDS, house_note: HIS_WORDS,
  next_visit: ['person', 'street', 'service'], next_stop: ['day'], my_schedule: ['day'],
  stock_add: STOCK_FIELDS, stock_lost: STOCK_FIELDS, stock_count: STOCK_FIELDS, restock_request: STOCK_FIELDS,
};
const OWN_DAY = new Set(['next_stop', 'my_schedule']);
const ANSWERS = new Set([...OWN_DAY, 'next_visit']);
const ALWAYS_READ = ['action', 'open_record', 'left_over'];
const notUsed = (fields) => Object.keys(fields).some((key) => fields[key] && !ALWAYS_READ.includes(key) && !USES[fields.action].includes(key));

// "Do not cancel her visit", "move her if it rains": the model answers with the action all the same. His message, his note
// and what he said about pets or the way in may hold both; "see if you can" is only how he asks.
const ACTS = '(?:cancel|call off|move|push|bump|slide|shift|reschedule|change|book|schedule|add|text|send|tell|let|set|save|update|assign|put|give|take|drop|remove|order|request|raise|make)';
const TOLD_NOT_TO = new RegExp(`\\b(?:not|don t|dont|didn t|never|won t|can t|shouldn t|wouldn t|no need to)(?: (?:you|to|ever|even|please|go|going|gonna|ahead|and|want|need|have|like|let|supposed|us|me|him|her|them|anyone)){0,8} ${ACTS}\\b`);
const ONLY_IF = /\b(?:if|unless|whether)\b/;
const JUST_ASKING = /\b(?:see |check |wondering )?if (?:you|we|i) (?:can|could|would)\b/g;
function notAnOrder(fields, words) {
  const said = [fields.message, fields.pets, fields.access_note].map(norm).filter(Boolean).reduce((left, own) => left.replace(own, ' '), norm(words)).replace(JUST_ASKING, ' ');
  return TOLD_NOT_TO.test(said) || (WITH_A_DAY.has(fields.action) && ONLY_IF.test(said));
}

// Why the fields alone already send the command to today's path, or null.
function notFollowed(fields, left) {
  if (fields.action === 'full_bar' || !ACTIONS[fields.action]) return 'model_full_bar';
  if (left && !fields.person) return 'words_left_over';
  return notUsed(fields) ? 'field_not_used' : null;
}

// The customer of a command. For a text or a note his own words are taken out first, and an answer may only have said who.
const NOT_EXACT = { text_customer: 'message_not_exact', house_note: 'note_not_exact' };
async function whoIsMeant(fields, { words, answer, customerId, screen, find }) {
  const request = withoutHisWords(fields, words);
  if (request === null) return bar(NOT_EXACT[fields.action] || 'message_not_exact');
  const person = await findCustomer(fields, request, screen, find, customerId);
  const more = person.customer && NOT_EXACT[fields.action] && answer && !customerId && !Question.onlyWho(answer, Object.values(person.customer).join(' '));
  return more ? bar('more_than_who') : person;
}

/** The model's fields checked against the words: { kind: 'action', toolUse } | { kind: 'ask', question, choices } | { kind: 'full_bar', reason }. */
// `exact`, `answer`, `customerId`: when he answered a question, the first command as he said it, the answer, and the customer he picked.
async function ground(heard, { words, exact = words, answer, customerId, visitId, screen, now, find = LOOKUPS, technicianId }) {
  const fields = cleaned(heard);
  const left = leftOver(fields, words);
  const unread = notFollowed(fields, left);
  if (unread) return bar(unread);
  if (STOCK[fields.action]) return groundStock(fields, words, now);
  if (OWN_DAY.has(fields.action)) return groundOwnDay(fields, words, { now, find, technicianId });
  if (!ANSWERS.has(fields.action) && notAnOrder(fields, words)) return bar('not_an_order');
  const person = await whoIsMeant(fields, { words, answer, customerId, screen, find });
  if (!person.customer) return person;
  if (!onlyWhere(left, person.customer)) return bar('words_left_over');
  const ctx = { ...person, exact, words: withoutStreet(fields, words, person.customer), screen, now, find, technicianId, said: {}, visitId, picked: customerId };
  if (WITH_A_DAY.has(fields.action)) {
    ctx.said = readSaid(fields, ctx.words, now);
    if (ctx.said.kind) return ctx.said;
  }
  if (NEEDS_VISITS.has(fields.action)) {
    const stop = await addVisits(fields, ctx, find);
    if (stop) return stop;
  }
  return BUILD[fields.action](fields, ctx);
}

/** The customer and visit open on the operator's screen, read by id: { customerId, visitId, name } or {}. */
async function screenRecord(pageData, find = LOOKUPS) {
  const { error, customer_id: who, appointment_id: stop } = TaskContext.pageIds(pageData || {});
  if (error || !(who || stop)) return {};
  const visit = stop ? await find.visitById(stop) : { id: null, customer_id: who };
  if (!visit || (who && String(visit.customer_id) !== String(who))) return {};
  const customer = await find.customerById(visit.customer_id);
  return customer ? { customerId: customer.id, visitId: visit.id, name: nameOf(customer) } : {};
}

/** One paid call, inside the monthly limit: { fields, id } or { reason, id }. */
async function decide(words, { screen, taskId, now }) {
  const input = modelInput(words, { screen: screen.visitId ? 'one visit of one customer' : screen.customerId ? 'one customer' : '', now });
  // Three characters a token reads high for English; the schema is sent as input too.
  const maxInputTokens = Math.ceil((SYSTEM.length + input.length + JSON.stringify(SCHEMA).length) / 3) + 1000;
  const maxTokens = MAX_OUTPUT_TOKENS;
  const claim = await Spend.reserve({ lane: LANE, model: MODELS.VOICE_COMMAND, maxInputTokens, maxOutputTokens: Math.max(maxTokens, 8192), taskId, now });
  if (claim.refused) return { reason: claim.refused };
  const answer = await callAnthropic({ model: MODELS.VOICE_COMMAND, system: SYSTEM, text: input, jsonSchema: SCHEMA, maxTokens,
    effort: 'low', timeoutMs: TIMEOUT_MS, laneId: 'ib_voice_fast', cacheTtl: 'none' });
  await Spend.settle(claim, answer.usage);
  return answer.ok ? { fields: answer.json, id: claim.id } : { reason: answer.reason || 'model_error', id: claim.id };
}

// The short path does not read the conversation. An answer to a question, or a command about someone or something already
// talked about (it may correct a value the bar just said), needs it: today's path. `history` = the turns the bar would send.
const turnText = (turn) => norm(typeof turn?.content === 'string' ? turn.content : JSON.stringify(turn?.content || ''));
const asked = (history) => /\?/.test(JSON.stringify(history.filter((t) => t.role === 'assistant').slice(-1)));
function talkedAbout(fields, history) {
  if (!history.length) return false;
  const subject = norm(fields.product || fields.person).split(' ').filter((w) => w.length > 1);
  const before = new Set(history.map(turnText).join(' ').split(' '));
  return !subject.length || subject.some((w) => before.has(w));
}

/** One spoken command. Never throws: any failure is today's path. */
async function run({ words: heard, pageData, history = [], thread, taskId = null, now = new Date(), actorId, technicianId }) {
  let id = null;
  try {
    if (String(heard).length > MAX_WORDS) return bar('too_long');
    const screen = await screenRecord(pageData);
    const command = asked(history) ? await Question.finished(actorId, thread, heard, screen) : { words: heard };
    if (!command) return bar('answers_a_question');
    const decided = await decide(command.words, { screen, taskId, now });
    id = decided.id;
    if (!decided.fields) return { ...bar(decided.reason), id };
    const { action } = decided.fields;
    // The answer to a question finishes the command it was asked about, and no other.
    const changed = command.action ? action !== command.action : talkedAbout(decided.fields, history);
    if (changed) return { ...bar('follows_the_conversation'), id, action };
    return { ...(await ground(decided.fields, { ...command, screen, now, technicianId })), id, action, words: command.words, customerId: command.customerId, on: Question.onScreen(screen) };
  } catch (err) {
    logger.warn(`[ib-voice-fast] short path failed (${err?.code || err?.name || 'error'})`);
    return { ...bar('error'), id };
  }
}

/** Count how the command ended. Best effort: a count never fails a command. */
async function record(result, { outcome, reason = result.reason, startedAt }) {
  if (!result.id) return;
  await Spend.finish(result.id, { action: result.action || null, outcome, reason, total_ms: Date.now() - startedAt })
    .catch((err) => logger.warn(`[ib-voice-fast] outcome not saved (${err?.code || err?.name || 'error'})`));
}

/** A question or an answer of the short path as the bar's reply, or null when it is neither. */
function spokenReply({ kind, question, choices, people, reply: answer, reason, action, words, customerId, visitId, on }) {
  const none = { pendingActions: [], toolActivity: [] };
  if (kind === 'ask') return { response: question, choices, ...none, spokenAsk: { reason, action, words, people, customerId, visitId, on } };
  return kind === 'answer' ? { response: answer, ...none } : null;
}

// ── What the operator hears ─────────────────────────────────────────

const day = (value) => longDay(dateOnlyString(value));
const UNIT_SAID = { fl_oz: 'fluid ounces', oz: 'ounces', gal: 'gallons', qt: 'quarts', pt: 'pints', ml: 'milliliters', l: 'liters', lb: 'pounds', g: 'grams', kg: 'kilograms' };
const amountSaid = (n, unit) => `${n} ${Number(n) === 1 ? (UNIT_SAID[unit] || unit).replace(/s$/, '') : UNIT_SAID[unit] || unit}`;
const ACCESS_SAID = { property_gate_code: 'gate code', neighborhood_gate_code: 'community gate code', garage_code: 'garage code', lockbox_code: 'lockbox code', pet_details: 'pets', access_notes: 'way in' };
const REPLACES = { pet_details: ', in place of any earlier pet note:' }; // a way-in note is added on top of the old ones instead
const STOCK_SAID = { restock: 'Add', damaged_lost: 'Take off' };
// The card's own words may carry record ids; those are never read out.
const readable = (label) => !/\bid\b|[0-9a-f]{8}-[0-9a-f]{4}/i.test(label);
// The customer's message is part of the sentence itself.
const SAYS_THE_MESSAGE = new Set(['send_sms', 'cancel_appointment']);
const SAY = {
  send_sms: (input, card) => `Text ${card.pinned_recipient.name}: "${input.message}"`,
  add_house_note: (input, card) => `Add to the house note of ${card.customer_name}: "${card.adds}"`,
  cancel_appointment(input, card, contract) {
    const { appointment: visit, linked_visits: linked = [] } = card.cancellation;
    const also = linked.length ? ` ${linked.length} linked visit${linked.length === 1 ? ' is' : 's are'} canceled too.` : '';
    // The card's line can say that a fee stays or that the office looks at it, and that a message may go: not decided here.
    const bill = contract?.effects?.some((line) => line.kind === 'billing') ? ' The card says what happens to the bill.' : '';
    return `Cancel ${visit.customer_name}, ${visit.service_type}, ${day(visit.scheduled_date)}.${also}${bill}${contract?.notifies_customer ? ' The card says whether the customer gets a message.' : ''}`;
  },
  reschedule_appointment(input, card) {
    const from = card.pinned_appointment;
    const others = (card.series_move?.occurrences?.length || 1) - 1; // the plan's own list, this visit included
    const later = others > 0 ? ` This also moves ${others} later visit${others === 1 ? '' : 's'}.` : '';
    const was = `${day(from.scheduled_date)}${from.window_start ? ` at ${clockText(from.window_start)}` : ''}`;
    return `Move ${from.customer_name}, ${from.service_type}, from ${was} to ${day(input.new_date)}${input.new_time_window ? ` at ${input.new_time_window}` : ', same time'}.${later}`;
  },
  create_appointment(input, card) {
    const price = card.pinned_price?.amount != null ? `, ${dollars(card.pinned_price.amount)}` : '';
    return `Book ${card.pinned_price?.service_name || input.service_type} for ${card.pinned_customer.name} on ${day(input.scheduled_date)} at ${input.time_window}${price}.`;
  },
  assign_technician(input, card) {
    const [stop] = card.stops;
    return `Give ${stop.customer}, ${stop.service_type}, ${day(stop.scheduled_date)}, to ${card.would_assign_to}.`;
  },
  // From what the card will save, not from what was asked: a full note or a code already on file is left out, with the reason.
  update_property_access(input, { customer_name: name, would_update: saves = {}, kept = [] }) {
    // Codes digit by digit, so they can be checked by ear.
    const said = Object.entries(ACCESS_SAID).filter(([key]) => saves[key])
      .map(([key, label]) => `${label}${REPLACES[key] || ''} ${/_code$/.test(key) ? saves[key].split('').join(' ') : `"${saves[key].replace('(new first line) ', '')}"`}`);
    const left = kept.filter((line) => !/added as a new first line/.test(line))
      .map((line) => ` ${line.replace(/^\w+(?=:)/, (key) => `The ${ACCESS_SAID[key] || 'rest'}`)}`.replace(/\.?$/, '.'));
    return `${said.length ? `Save for ${name}: ${said.join(', ')}.` : `Nothing new to save for ${name}.`}${left.join('')}`;
  },
  adjust_stock(input, card) {
    if (card.product_choices) return null; // the picker card asks which product
    const now = `${amountSaid(card.stock_after, card.unit)} on hand after`;
    if (input.set_total != null) return `Set ${card.product.name} to ${amountSaid(input.set_total, input.unit)}. That is ${now}.`;
    return `${STOCK_SAID[input.movement_type]} ${amountSaid(input.quantity, input.unit)} of ${card.product.name}. That is ${now}.`;
  },
  create_restock_request: (input, card) => `Ask for ${amountSaid(card.requested_quantity, card.unit)} of ${card.product.name}. No order goes to a vendor.`,
  reprice_future_visits(input, card) {
    const n = card.visits.length;
    return `Change ${card.customer_name}, ${card.service_label}, to ${dollars(input.new_price)} a visit. ${n} visit${n === 1 ? '' : 's'} change${n === 1 ? 's' : ''}.`;
  },
};

/** The sentence read back with a card, made by code from the card's own preview and contract, never by a model. */
function readBack({ name, input }, preview, card) {
  const lines = card.contract?.effects || [];
  let sentence = null;
  try { sentence = SAY[name]?.(input, preview, card.contract); } catch { /* the card's own lines say it below */ }
  if (!sentence) sentence = `${[card.contract?.action_label, ...lines.filter((l) => l.kind !== 'comms' && readable(l.label)).slice(0, 3).map((l) => l.label)].filter(Boolean).join('. ')}.`;
  const message = !SAYS_THE_MESSAGE.has(name) && lines.some((l) => l.kind === 'comms') ? ' The customer gets a message, as the card says.' : '';
  return `${sentence}${message} Nothing changes until you confirm.`;
}

module.exports = { run, soundOf, record, readBack, spokenReply, ground, modelInput, screenRecord, LANE, SCHEMA, SYSTEM, ACTIONS };
