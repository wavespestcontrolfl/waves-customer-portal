'use strict';

// A promise staff made by text that only the calendar can keep (owner 2026-12-27, "fix alerts"): take the customer off
// the schedule, move their visit, or come out on a day. The SMS reader already saves the promise; this names what the
// calendar must show, so a later text, a thumbs-up or a thank-you never counts as doing it, and so the office hears of it
// before the promised day. Reads scheduled_services only: no model call, no write.
//
//   { type: 'remove', day }          no visit on that day, run or not (day = the visit they had next, when no day was said)
//   { type: 'move', day, clock, held }  a visit booked, or moved by a person, after the text (schedule-visit-proof.js), on
//                                    the day and at the clock it was to move to when the text said them, and one of the
//                                    visits they held then has left its old time
//   Both carry `service` when the text names one ("your lawn visit"): another service proves nothing.
//   { type: 'visit', day, clock }    a live visit that day, holding the clock when one was said
//
// A text that names two days, or no day at all for a visit, is left to the reader's ordinary rules.

const { parseQuotedETDay, etDateString, addETDays, etParts } = require('../utils/datetime-et');
const { linesOfServiceName } = require('./call-estimate-service-match');
const { ARRIVAL_WINDOW_MINUTES } = require('../utils/sms-time-format');
const { OFF_BOOKS, whereMadeSince, atProperty } = require('./schedule-visit-proof');

const REMOVE = /\b(?:pull|take|get|remove|drop|scratch|keep)(?:ing)?\b[^.!?]{0,40}\b(?:off|from)\b[^.!?]{0,20}\b(?:schedule|calendar|route|books)\b|\bcancel(?:l?ing)?\b[^.!?]{0,30}\b(?:visit|appointment|today|tomorrow|(?:mon|tues|wednes|thurs|fri|satur|sun)day)\b/i;
const MOVE = /\b(?:move|moving|reschedul(?:e|ing)|push(?:ing)?|bump(?:ing)?|switch(?:ing)?)\b[^.!?]{0,30}\b(?:you|visit|appointment|service|treatment|spray|to|back|out)\b/i;
const VISIT = /\bon the (?:schedule|calendar|books)\b|\bbe (?:there|out|over|by)\b|\b(?:come|coming|stop|stopping|swing|swinging|head|heading) (?:back|out|by|over)\b|\bsee (?:you|ya|y'?all)\b|\b(?:schedule|book|put|get|have) (?:you|someone|somebody|a tech(?:nician)?)\b[^.!?]{0,30}\b(?:for|on|in|out|down)\b/i;
// Not an appointment: money, paperwork and phone calls share words with the lists above ("cancel that invoice").
const NOT_A_VISIT = /\b(?:call|invoice|payment|charge|autopay|card|refund|subscription|estimate|quote|email|report|link)s?\b/i;
const DAY_WORD = /\b(?:today|tonight|tomorrow|tmrw|(?:this |next )?(?:sun|mon|tues|wednes|thurs|fri|satur)day|mon|tues?|wed|thu(?:rs?)?|fri|sat|(?:jan|feb|mar|apr|may|june?|july?|aug|sept?|oct|nov|dec)[a-z]*\.? \d{1,2}(?:st|nd|rd|th)?|\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)\b/gi;
const CLOCK = /\b(?:(at|by|around|before|after)\s+)?(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*([ap])\.?m\b/i;
const NOON = /\b(?:(at|by|around|before|after)\s+)?noon\b/i;
const CLOCK_24H = /\b(?:(at|by|around|before|after)\s+)?(1[3-9]|2[0-3]):([0-5]\d)\b/i;

// The one day a text names, against the time it was sent; null for none, two different ones, or one that cannot be read.
// "Sunday, Jan 3" is one day, said twice.
const WEEKDAY_OF_DATE = /\b(?:sun|mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?)(?:day)?,?\s+(?:the\s+)?(?=(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? \d|\d{1,2}\/\d)/gi;
function onlyDayIn(text, sentAt) {
  const named = [...new Set((String(text || '').replace(WEEKDAY_OF_DATE, '').match(DAY_WORD) || []).map((word) => parseQuotedETDay(word, new Date(sentAt))))];
  return named.length === 1 ? named[0] : undefined;
}
const namesADay = (text) => (String(text || '').match(DAY_WORD) || []).length > 0;

// Which side of the clock was promised: "by 1 PM" and "before 1" end there, "after 3 PM" starts there, the rest is the time.
const sideOf = (word) => ({ by: 'by', before: 'by', after: 'after' })[String(word || '').toLowerCase()] || 'at';
// "Tomorrow morning", "this afternoon", when no clock was said.
function daypartIn(text) {
  const word = /\b(morning|afternoon|evening)\b/i.exec(String(text || ''))?.[1].toLowerCase();
  if (!word) return null;
  return word === 'morning' ? { minutes: 12 * 60, side: 'by' } : { minutes: (word === 'evening' ? 16 : 12) * 60, side: 'after' };
}
const clockFields = (clock) => (clock ? { clock: hhmm(clock.minutes), ...(clock.side === 'at' ? {} : { side: clock.side }) } : {});

// "At 9", "by 2:30": a visit's hours run 7 AM to 7 PM, so each reads only one way.
const BARE_CLOCK = /\b(at|by|around|before|after)\s+(1[0-2]|0?[1-9])(?::([0-5]\d))?(?=\s*(?:$|[.,;!)]|o'?clock\b|sharp\b|today\b|tomorrow\b|on\b|(?:mon|tues|wednes|thurs|fri|satur|sun)day\b))/i;
function bareClockIn(text) {
  const match = BARE_CLOCK.exec(String(text || ''));
  const hour = Number(match?.[2]);
  if (!match) return null;
  return { minutes: (hour < 7 ? hour + 12 : hour) * 60 + Number(match[3] || 0), side: sideOf(match[1]) };
}

function clockIn(words) {
  const text = String(words || '').replace(/(\d)([ap])\b/gi, '$1$2m'); // "3p"
  const match = CLOCK.exec(text);
  const noon = NOON.exec(text);
  if (!match && noon) return { minutes: 12 * 60, side: sideOf(noon[1]) };
  const long = CLOCK_24H.exec(text);
  if (!match && long) return { minutes: Number(long[2]) * 60 + Number(long[3]), side: sideOf(long[1]) };
  if (!match) return bareClockIn(text);
  const hour = (Number(match[2]) % 12) + (match[4].toLowerCase() === 'p' ? 12 : 0);
  return { minutes: hour * 60 + Number(match[3] || 0), side: sideOf(match[1]) };
}
const hhmm = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

const typeOf = (words) => {
  if (NOT_A_VISIT.test(words)) return null;
  if (REMOVE.test(words)) return 'remove';
  if (MOVE.test(words)) return 'move';
  return VISIT.test(words) ? 'visit' : null;
};

// "Next week", "this weekend": the reader's date for these is only a last day, never the visit's.
const BROAD = /\b(?:mid|end of|weeks?|weekend|months?|few days|couple(?: of)? days|soon|as possible)\b/i;

// The visit's day: the one the promise itself names ("on the schedule for Friday", "cancel your Friday appointment"), whatever
// day we said we would do it ("today"); else the reader's own date, else the timing words. null for none, false for two, a
// broad one or one that cannot be read.
function statedDay(item, said, sentAt) {
  if (namesADay(item.description)) return onlyDayIn(item.description, sentAt) || false;
  if (BROAD.test(said) && !namesADay(said)) return false;
  if (item.due_date) return item.due_date;
  if (namesADay(said) && !onlyDayIn(said, sentAt)) return false;
  return item.due_at ? etDateString(new Date(item.due_at)) : onlyDayIn(said, sentAt) || null;
}

// A clock alone is its next occurrence: "9 a.m." said at 1 PM is tomorrow's.
function nextDayAt(clock, sentAt) {
  if (!clock) return null;
  const { hour, minute } = etParts(sentAt);
  return etDateString(clock.minutes > hour * 60 + minute ? sentAt : addETDays(sentAt, 1));
}

// The first clock in any of these, read one by one; the hours promised: a clock, else the part of the day.
const firstOf = (read, texts) => texts.map(read).find(Boolean);
const hoursIn = (...texts) => clockFields(firstOf(clockIn, texts) || firstOf(daypartIn, texts));

// "I'm going to move your visit ...": what is moved, and where, comes after the verb.
const afterMove = (words) => String(words || '').replace(/^.*?\b(?:mov|reschedul|push|bump|switch)\w*/i, '');
// Where a move goes: the words after "to", else after "for" or "until".
const goesTo = (words) => (/\bto\b(.*)$/i.exec(afterMove(words)) || /\b(?:for|until)\b(.*)$/i.exec(afterMove(words)))?.[1] || '';

// "Move your Tuesday visit to Friday at 10": the day after "to" is the promise; the one before it is the visit's old day.
function movePromise(item, sentAt, shortened) {
  const due = item.due_text || goesTo(item.quote);
  const to = goesTo(item.description);
  const target = namesADay(to) ? to : due;
  // "To next week": any move would look like it, so the ordinary rules judge it.
  if (!namesADay(target) && BROAD.test(`${item.description} ${due}`)) return null;
  const clock = hoursIn(`${to} ${due}`, goesTo(item.quote), goesTo(shortened));
  if (namesADay(target)) {
    // The reader's date is the new day unless the words tie a day to the visit as it stands.
    const day = onlyDayIn(target, sentAt) || (target === due && item.due_date);
    return day ? { type: 'move', day, ...clock } : null;
  }
  // Words that name no day the reader still dated ("to the 5th"), unless they name the old day.
  const read = namesADay(item.description) ? null : item.due_date;
  // "Move your Friday visit to 3 PM": which day it then stands on is not said.
  if (clock.clock && !read) return null;
  return { type: 'move', ...(read ? { day: read } : {}), ...clock };
}

function visitPromise(day, said, sentAt, previous) {
  const clock = firstOf(clockIn, said);
  const when = day || (clock && (onlyDayIn(previous?.message_body, previous?.created_at) || nextDayAt(clock, sentAt)));
  if (!when || when < etDateString(sentAt)) return null;
  return { type: 'visit', day: when, ...hoursIn(...said) };
}

// "Between 9 and 11", "9-11 AM": a range is no one clock.
const RANGE = /\bbetween\b|\d\s*(?:[ap]\.?m\.?)?\s*(?:[-\u2013]|\bto\b)\s*\d{1,2}(?::\d\d)?\s*(?:[ap]\.?m\b|noon\b|[.,!]|$)/i;
// "9 AM or 3 PM", or a clock the reader could not settle: which one we meant is not known.
const EITHER = /\d\s*(?:[ap]\.?m\.?)?,?\s+or\s+(?:at\s+)?\d/i;
const EITHER_DAY = new RegExp(`${DAY_WORD.source}\\s+or\\s+(?:on\\s+)?${DAY_WORD.source}`, 'i');
const unsureWhen = (item, said) => EITHER.test(said) || RANGE.test(said) || EITHER_DAY.test(said) || Boolean(item.timing_unverified && !clockIn(said));

// The reader's kinds that mean a visit; sending a link, a report or a confirmation is done by sending it.
const VISIT_KINDS = ['schedule_visit', 'technician_follow_up', 'other'];
const isOurPromise = (item, message) => VISIT_KINDS.includes(item.kind) && item.party === 'waves' && item.basis === 'promise' && message.direction === 'outbound';

// The reader may shorten "move your visit from Tuesday to Friday" to "move your visit": our own words then say which day.
const inFull = (item) => (!namesADay(item.description) && namesADay(item.quote) && typeOf(item.quote) === typeOf(String(item.description || ''))
  ? { ...item, description: item.quote } : item);

// `read`: one obligation of the reader. `previous`: the customer's own text just before ours, whose day a bare "yes, 9 a.m."
// answers. Returns the promise without a stored visit; intakePromise adds what needs the calendar.
function calendarPromise(read, message, previous = null) {
  const item = inFull(read);
  const type = isOurPromise(item, message) ? typeOf(String(item.description || '')) : null;
  if (!type) return null;
  const said = `${item.description} ${item.due_text || ''}`;
  // The reader may shorten "9 AM or 3 PM"; its flag sends us to the whole text.
  if (unsureWhen(item, `${said} ${item.quote || ''} ${item.timing_unverified ? message.message_body || '' : ''}`)) return null;
  const sentAt = new Date(message.created_at);
  if (type === 'move') return movePromise(item, sentAt, read.description);
  const day = statedDay(item, said, sentAt);
  if (day === false) return null;
  return type === 'remove' ? { type, day } : visitPromise(day, [said, item.quote, read.description], sentAt, previous);
}

// On the books and not on hold: a visit put on hold (visit-hold.js) is off the schedule until it is rebooked.
const notOnHold = (query) => require('./visit-hold').excludeHeld(query, 'scheduled_services');
const liveVisits = (conn, customerId, propertyId) => conn('scheduled_services').where({ customer_id: customerId }).modify(notOnHold)
  .where((q) => q.whereNull('status').orWhereNotIn('status', OFF_BOOKS)).modify(atProperty(propertyId));

// What to store with the promise at intake, or null. "We'll cancel your visit" with no day means the one they have next.
async function intakePromise(conn, { item: read, message, previous, customerId, propertyId }) {
  const item = inFull(read);
  const promise = calendarPromise(read, message, previous);
  if (!promise) return null;
  // "Your lawn and pest visits": two services are two things to show, so the ordinary rules judge it.
  const lines = linesOfServiceName(`${read.description} ${item.quote || ''}`);
  if (lines.length > 1) return null;
  const service = lines.length ? { service: lines[0] } : {};
  if (promise.type === 'visit') return { ...promise, ...service };
  const about = { types: await typesOfLine(conn, customerId, lines[0]), message, customerId, propertyId };
  if (promise.type === 'move') {
    // Without the visit as it stood, any booking would look like the move.
    const held = await heldNow(conn, { ...about, words: item.description });
    return held.length ? { ...promise, ...service, held } : null;
  }
  const day = promise.day || await nextVisitDay(conn, about);
  return day && await holdsOneMeant(conn, { ...about, day }) ? { ...promise, day, ...service } : null;
}

const cameOffSince = (at) => (query) => query.where((q) => q.whereIn('status', OFF_BOOKS).where('updated_at', '>=', at)).orWhere('held_at', '>=', at);
async function nextVisitDay(conn, { types, message, customerId, propertyId }) {
  const today = etDateString(new Date(message.created_at));
  // The reader runs after the text: when a visit has come off the books since, that was the one meant, not the next.
  const taken = await conn('scheduled_services').where({ customer_id: customerId }).modify(ofTypes(types)).where(cameOffSince(message.created_at))
   .where('scheduled_date', '>=', today).first('id');
  if (taken) return null;
  const next = await liveVisits(conn, customerId, propertyId).modify(ofTypes(types)).whereNot({ status: 'completed' }).where('scheduled_date', '>=', today)
    .orderBy('scheduled_date').first(conn.raw('scheduled_date::text as day'));
  return next?.day || null;
}

// The service lines a text names ("your lawn visit"), read the way the schedule's own names are (call-estimate-service-match.js),
// and the customer's service types in that line. Without one, every visit may be the one meant.
async function typesOfLine(conn, customerId, line) {
  if (!line) return null;
  const rows = await conn('scheduled_services').where({ customer_id: customerId }).distinct('service_type').select('service_type');
  return rows.map((row) => row.service_type).filter((type) => linesOfServiceName(type).includes(line));
}
const ofTypes = (types) => (query) => { if (types) query.whereIn('service_type', types); };
// Is there one that day to take off? With none, an empty day would prove a cancellation nobody made.
const holdsOneMeant = async (conn, { day, types, message, customerId, propertyId }) => Boolean(
  await liveVisits(conn, customerId, propertyId).where('scheduled_date', day)
    .where((q) => q.whereNull('completed_at').orWhere('completed_at', '>', message.created_at)).modify(ofTypes(types)).first('id'));

// Where the visits a move may be about stood when we promised it: [{ id, slot }]. None when one was already moved or taken off
// since the text (the reader runs a little later): the old time is gone, so the ordinary rules judge that promise. "Move your
// Tuesday visit to Friday" is about Tuesday's.
const SLOT = "scheduled_date::text || ' ' || COALESCE(window_start::text, '')";
async function heldNow(conn, { types, words, message, customerId, propertyId }) {
  const today = etDateString(new Date(message.created_at));
  const older = () => conn('scheduled_services').where({ customer_id: customerId }).where('scheduled_services.created_at', '<=', message.created_at)
    .modify(ofTypes(types));
  // The day named is the visit's own: only what still stands there can be compared.
  // It may come before the verb: "Tuesday's visit we will move to Friday".
  const moved = afterMove(words);
  const from = onlyDayIn(`${words.slice(0, words.length - moved.length)} ${moved.split(/\b(?:to|for|until)\b/i)[0]}`, message.created_at);
  const left = !from && (await older().where(cameOffSince(message.created_at)).where('scheduled_date', '>=', today).first('id')
    || await whereMadeSince(older(), conn, message.created_at).first('id'));
  if (left) return [];
  return liveVisits(conn, customerId, propertyId).modify(ofTypes(types)).whereNull('completed_at')
    .where('scheduled_date', '>=', today).where('created_at', '<=', message.created_at)
    .modify((query) => { if (from) query.where('scheduled_date', from); }).select('id', conn.raw(`${SLOT} as slot`));
}

// Those off the books, or at another time, now.
async function leftTheirSlot(conn, held) {
  const still = await conn('scheduled_services').whereIn('id', held.map((visit) => visit.id)).modify(notOnHold)
    .where((q) => q.whereNull('status').orWhereNotIn('status', OFF_BOOKS)).select('id', conn.raw(`${SLOT} as slot`));
  const now = new Map(still.map((visit) => [visit.id, visit.slot]));
  return conn('scheduled_services').whereIn('id', held.filter((visit) => now.get(visit.id) !== visit.slot).map((visit) => visit.id)).select('id', 'service_type');
}

// When the office must hear of it: two hours after the text, or at once when that would be after 9 PM or before 7 AM (the
// phone is quiet then, and the promised visit may be first thing).
const GRACE_MS = 2 * 3600000;
function promiseDueAt(message) {
  const sent = new Date(message.created_at);
  const due = new Date(sent.getTime() + GRACE_MS);
  return (require('./bell-banners').isNightQuiet(due) ? sent : due).toISOString();
}

// The visit holds the clock promised: the arrival window we give customers does (two hours from its start, however long the
// job runs), or the technician arrived then ("at": within the hour). One with no
// time set does not.
const ARRIVED = "(arrived_at AT TIME ZONE 'America/New_York')::time";
const HOLDS_CLOCK = {
  at: `(window_start <= ?::time AND window_start + INTERVAL '${ARRIVAL_WINDOW_MINUTES} minutes' >= ?::time) OR ABS(EXTRACT(EPOCH FROM (${ARRIVED} - ?::time))) <= 3600`,
  by: `window_start <= ?::time OR ${ARRIVED} <= ?::time`,
  after: `window_start >= ?::time OR ${ARRIVED} >= ?::time`,
};
function atClock(query, { clock, side = 'at' }) {
  const sql = HOLDS_CLOCK[side];
  query.whereRaw(`(${sql})`, Array(sql.split('?').length - 1).fill(clock));
}

// Does the calendar show it now?
async function calendarShows(conn, commitment, customerId) {
  const { calendar, property_id: propertyId, source_at: since } = commitment.sms_context;
  // A visit already done before the text is never the one meant.
  const visits = liveVisits(conn, customerId, propertyId).where((q) => q.whereNull('completed_at').orWhere('completed_at', '>', since));
  visits.modify(ofTypes(await typesOfLine(conn, customerId, calendar.service)));
  if (calendar.day) visits.where('scheduled_date', calendar.day);
  // One that ran anyway is a cancellation missed, never one made; so is one put in its place.
  if (calendar.type === 'remove') return !await visits.first('id');
  visits.whereRaw("status IS DISTINCT FROM 'no_show'"); // nobody was seen: they still wait for the visit
  if (calendar.type === 'move') {
    // The new visit is the old one moved, or the same service booked anew: never another visit that landed there.
    const gone = await leftTheirSlot(conn, calendar.held);
    visits.where((q) => q.whereIn('id', gone.map((visit) => visit.id)).orWhereIn('service_type', gone.map((visit) => visit.service_type)));
    whereMadeSince(visits, conn, since);
  }
  if (calendar.clock) atClock(visits, calendar);
  return Boolean(await visits.first('id'));
}

// What the alert says to do, by type.
const ACTION = {
  remove: (n) => `take ${n} off the schedule`,
  move: (n) => `move ${n}'s visit`,
  visit: (n) => `put ${n} on the schedule`,
};
const calendarAlert = (calendar) => (ACTION[calendar?.type]
  ? { area: 'Schedule', action: ACTION[calendar.type], open: 'the calendar does not show it' } : null);

module.exports = { calendarPromise, intakePromise, promiseDueAt, calendarShows, calendarAlert };
