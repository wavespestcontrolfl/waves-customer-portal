'use strict';

// Spoken alerts for the glasses (owner 2026-12-21, "ok start"): the server decides what Waves says and writes it to
// spoken_alerts. A technician who turned speech on and has a phone that can speak gets it as its own push
// (spoken-alert-push.js), never part of the text's own alert. For everyone else the row stays a dry run.
//
// Three triggers:
//   - noteText: a customer's text, after its own alert was handed off. Speaks only while the engine is off.
//   - noteMissedCall: a customer's call nobody answered, after its own bell. The same timing as a text.
//   - noteEngineOff: the truck's trip-end. One message, most important first: texts from this customer, other texts,
//     missed calls (all not read and not heard), then, only when he has just arrived at a visit, this house (at most
//     3 facts, once) and an earlier visit of today whose report is still open (once).
// Only customers on that day's route count, and only the technician who has both the truck and the visit.
// An engine state that is unknown or older than 12 hours counts as driving.
//
// An item is said again at the next engine off until the phone reports that it was heard.
//
// Callers never wait for these and never see an error. No word of a text, no name and no phone number is stored or
// logged, and no fact about a house: a row holds ids and short codes.
const db = require('../models/db');
const logger = require('./logger');
const { etDateString, parseETDateTime } = require('../utils/datetime-et');
const { phoneIdentityKey } = require('../utils/phone');
const { isStandaloneMessageRow } = require('../utils/call-link-override');
const { isSmsReaction, isCourtesyOnly } = require('./sms-intent');
const { normalizeEventType, tripEndTime, tripIdentity, tripStartTime } = require('./bouncie-payload');
const { composeMessage } = require('./spoken-alert-words');
const spokenPush = require('./spoken-alert-push');

const ENGINE_STATE_MAX_MS = 12 * 60 * 60 * 1000;
// A message is worth hearing for 90 seconds: from the trip-end's own time, or from when the text or the call came in.
const VALID_MS = 90 * 1000;
// The arrival mark lands a median 12 seconds before the engine goes off. An older arrival is an earlier stop.
const ARRIVED_THIS_TRIP_MS = 10 * 60 * 1000;
// Parked at the stop: at 653 of 670 engine offs within 10 minutes of an arrival (60 days) the truck was this close to the
// house. At the other 17 it had gone on to somewhere else. An older position proves nothing (665 of 670 were under 30 s).
const AT_STOP_M = 250;
const POSITION_MAX_AGE_S = 30;
// A truck clock a little ahead of ours counts as now. Further ahead is no time to trust.
const CLOCK_SKEW_MAX_MS = 60 * 1000;
const HOUSE_FACTS_MAX = 3;
const OFF_ROUTE_STATUSES = ['cancelled', 'canceled', 'rescheduled', 'skipped', 'no_show'];
// The inbound texts that ring an alert. A picker answer ("1") or an applicant's reply is consumed under another type.
const ALERTED_TEXT_TYPES = ['inbound', 'domain_lead', 'van_lead', 'lead_intake', 'mail_home_text_to_book'];

// The first match wins. Time words are the loosest ("here", "home", "today"), so they come last.
const TOPICS = [
  ['way_in', /\b(?:gates?|codes?|keys?|lock(?:s|ed|box)?|unlock(?:ed)?|open|doors?|side yard|fence|garage)\b/i],
  ['bill', /\b(?:bill(?:s|ed|ing)?|invoices?|pay\w*|paid|charge\w*|cards?|prices?|costs?|quotes?|receipts?|refund\w*)\b/i],
  ['pet', /\b(?:dogs?|cats?|pets?|pupp(?:y|ies))\b/i],
  ['work', /\b(?:ants?|roach\w*|spiders?|bugs?|termites?|rats?|mice|mouse|rodents?|wasps?|bees?|mosquito\w*|fleas?|ticks?|weeds?|grass|lawn|brown|sod|fertiliz\w*|spray\w*|treat\w*)\b/i],
  ['photo', /\b(?:photos?|pictures?|pics?)\b/i],
  ['time', /\b(?:time|when|today|tomorrow|morning|afternoon|\d{1,2}\s*(?:am|pm)|arriv\w*|eta|late|early|resched\w*|cancel\w*|appointment|coming|here|home|minutes?|hours?)\b/i],
];

function topicOf(body, hasPhoto = false) {
  const text = String(body || '');
  for (const [code, words] of TOPICS) {
    if (code === 'photo' && !hasPhoto) {
      if (words.test(text)) return 'about_photo';
    } else if (words.test(text) || code === 'photo') return code;
  }
  return 'none';
}

const hasPhotoOf = (row) => Array.isArray(row.metadata?.media) && row.metadata.media.length > 0;

// "ok", "thanks" and every tapback stay silent, also when they answer a question. A photo is never quiet.
function isQuietText(row) {
  if (isSmsReaction(row.message_body)) return true;
  if (hasPhotoOf(row)) return false;
  return !String(row.message_body || '').trim() || isCourtesyOnly(row.message_body, { awaitingAnswer: false });
}

// A private text is announced by its topic only: its words never go into a push.
const textItem = (row, isPrivate) => ({
  id: `text:${row.twilio_sid}`, code: topicOf(row.message_body, hasPhotoOf(row)), ...(isPrivate ? { private: true } : { body: row.message_body }),
});

// The later of trip-start and trip-end for this truck, by the event's own time (never later than when it reached us).
// A tie, or a start with no time of its own, leans to driving. null = unknown.
async function engineState(imei, now) {
  const rows = await db('bouncie_webhook_log')
    .where({ vehicle_imei: imei })
    .whereIn('event_type', ['trip-start', 'tripStart', 'trip-end', 'tripEnd'])
    .where('received_at', '>=', new Date(now.getTime() - ENGINE_STATE_MAX_MS))
    .orderBy('id', 'desc').limit(20)
    .select('event_type', 'payload', 'received_at', 'webhook_verified');
  let latest = null;
  for (const row of rows) {
    const on = normalizeEventType(row.event_type) === 'trip-start';
    const receivedMs = new Date(row.received_at).getTime();
    const statedMs = Date.parse(String(on ? tripStartTime(row.payload) : tripEndTime(row.payload)));
    // An end with no time, or one from the future, proves nothing.
    if (!on && !(statedMs - receivedMs <= CLOCK_SKEW_MAX_MS)) continue;
    const atMs = Number.isFinite(statedMs) ? Math.min(statedMs, receivedMs) : receivedMs;
    if (!latest || atMs > latest.atMs || (atMs === latest.atMs && on)) latest = { on, atMs, verified: row.webhook_verified === true };
  }
  return latest && now.getTime() - latest.atMs <= ENGINE_STATE_MAX_MS ? latest : null;
}

const routeOn = (now) => require('./visit-hold').excludeHeld(db('scheduled_services as s').leftJoin('customers as c', 'c.id', 's.customer_id')
  .where('s.scheduled_date', etDateString(now)).whereNotIn('s.status', OFF_ROUTE_STATUSES)
  // A held slot, or a visit nobody has a customer for yet, would match every text from a number we do not know.
  .whereNotNull('s.customer_id').whereNull('s.reservation_expires_at'), 's')
  .select('s.id', 's.visit_id', 's.customer_id', 's.property_id', 's.technician_id', 's.status', 's.arrived_at', 'c.first_name', 'c.last_name', 'c.company_name',
    's.lat as service_lat', 's.lng as service_lng', 's.service_address_line1', 's.service_address_city', 's.service_address_zip',
    'c.address_line1 as customer_address_line1', 'c.city as customer_city', 'c.zip as customer_zip',
    'c.latitude as customer_latitude', 'c.longitude as customer_longitude');

// The name to say for each customer on the route: the first name, or the full name when two of them share it.
function namesOn(route) {
  const first = new Map(route.map((visit) => [visit.customer_id, (visit.first_name || visit.company_name || 'a customer').trim()]));
  const shared = (name) => [...first.values()].filter((other) => other.toLowerCase() === name.toLowerCase()).length > 1;
  return new Map(route.map((visit) => {
    const name = first.get(visit.customer_id);
    return [visit.customer_id, shared(name) && visit.last_name ? `${name} ${visit.last_name.trim()}` : name];
  }));
}

// A second phone on the account is never said to be the customer.
function whoTexted(contact, name) {
  if (!contact) return name;
  const own = (contact.contactName || '').trim().split(/\s+/)[0];
  return `${own && contact.contactName !== 'Household Contact' ? own : 'Someone'} at ${name}'s home`;
}

// Complete is what sends the report, so a day with every visit completed has nothing left to say.
const dayIsDone = (visits) => visits.every((visit) => visit.status === 'completed');

const dayStart = (now) => parseETDateTime(`${etDateString(now)}T00:00`);

// Words that never go into a push: what a technician's screen holds back too (card, account and sign-in details, a longer
// number, a link), any code for a gate or a door, and every code on file for this customer, whichever home it is for.
// `redact` hides those; when they could not be read, everything is private.
const codesOf = (customerId) => require('./customer-code-redactor').customerCodeRedactor(db, customerId).catch(() => null);
function isPrivate(words, redact) {
  return !redact || redact(words) !== words || require('./tech-visit-texts').screenBodyForTechnician(words) === 'held'
    || require('./context-aggregator').redactAccessCodes(words) !== words;
}

async function privateTexts(rows) {
  const pieces = await require('./tech-visit-texts').numberPieces(db, rows.map(({ row }) => ({ from: row.from_phone, body: row.message_body, at: row.created_at, sid: row.twilio_sid })));
  const customers = [...new Set(rows.map(({ customerId }) => customerId))];
  const codes = new Map(await Promise.all(customers.map(async (id) => [id, await codesOf(id)])));
  return rows.map(({ row, customerId }, i) => pieces[i] || isPrivate(row.message_body || '', codes.get(customerId)));
}

// Today's unread texts of these customers worth saying, each with the customer it belongs to. A second phone on an account has no
// customer on its row: the saved household contact names the customer. A one-off site contact's reply is unlinked on
// purpose, so it never borrows a customer who happens to have the same phone saved.
async function speakableTexts(now, customers, messageSid = null) {
  const query = db('sms_log as s')
    .leftJoin('messages as m', function sameText() { this.on('m.twilio_sid', 's.twilio_sid').andOnVal('m.channel', 'sms'); })
    .where('s.direction', 'inbound').whereIn('s.message_type', ALERTED_TEXT_TYPES)
    .where('s.created_at', '>=', dayStart(now)).where('s.created_at', '<=', now)
    .whereRaw('COALESCE(m.is_read, s.is_read, false) = false')
    .orderBy('s.created_at')
    .select('s.twilio_sid', 's.customer_id', 's.from_phone', 's.message_body', 's.metadata', 's.message_type', 's.created_at');
  if (messageSid) query.where('s.twilio_sid', messageSid);
  const { isTechnicianHiddenText } = require('./tech-visit-texts');
  // A text from somebody who pays another person's bill is the office's alone.
  const rows = (await query).filter((row) => row.twilio_sid && !isQuietText(row) && !isTechnicianHiddenText({ ...row, body: '' }));
  const unlinked = rows.filter((row) => !row.customer_id && !isStandaloneMessageRow(row)).map((row) => row.from_phone);
  const contacts = unlinked.length
    ? await require('./sms-household-link').resolveSavedHouseholdSmsContactsBatch(db, unlinked) : new Map();
  const known = rows.map((row) => {
    const contact = row.customer_id || isStandaloneMessageRow(row) ? null : contacts.get(phoneIdentityKey(row.from_phone));
    return { row, customerId: row.customer_id || contact?.customerId || null, contact };
  }).filter(({ customerId }) => customers.has(customerId));
  const hidden = await privateTexts(known);
  return known.map(({ row, customerId, contact }, i) => ({ item: textItem(row, hidden[i]), customerId, contact, at: row.created_at }));
}

async function missedCalls(route, now, callLogId = null) {
  const calls = await require('./missed-call-bell').callsStillMissed({
    customerIds: [...new Set(route.map((visit) => visit.customer_id).filter(Boolean))], since: dayStart(now), until: now, callLogId,
  });
  return calls.map((call) => ({
    item: { id: `call:${call.id}`, code: 'missed' }, customerId: call.customer_id,
  }));
}

const named = ({ item, customerId, contact }, names) => ({ ...item, customer: customerId, who: whoTexted(contact, names.get(customerId)) });

// Keyed by the home, so two visits at one stop do not say it twice, and a customer's second home has its own say.
const homeOf = (visit) => visit.property_id || visit.customer_id;
async function houseItems(current) {
  const codes = await codesOf(current.customer_id);
  const facts = (await require('./tech-instant-answers').houseFacts(db, current.id)).filter(({ say }) => !isPrivate(say, codes));
  return facts.slice(0, HOUSE_FACTS_MAX).map(({ code, say }) => (
    { id: `house:${code}:${homeOf(current)}`, code, customer: current.customer_id, say }));
}

// The visits he needs no reminder about: closed and waiting out the 60-second undo, or he already answered
// "Finish Dana P.?" on the phone (truck-left-stop.js) for that arrival.
async function settledVisits(visits) {
  if (!visits.length) return new Set();
  const [sending, answered] = await Promise.all([
    db('staged_service_completions').whereIn('scheduled_service_id', visits.map((visit) => visit.id))
      .whereIn('status', ['pending', 'committing']).pluck('scheduled_service_id'),
    db('tech_notifications').where({ type: 'truck_left_stop' }).whereNotNull('dismissed_at')
      .whereIn(db.raw("split_part(dedupe_key, ':', 2)"), visits.map((visit) => visit.visit_id || visit.id))
      .select('created_at', db.raw("split_part(dedupe_key, ':', 2) AS door")),
  ]);
  const wasAsked = (visit) => answered.some((card) => card.door === (visit.visit_id || visit.id) && card.created_at > visit.arrived_at);
  return new Set(visits.filter((visit) => sending.includes(visit.id) || wasAsked(visit)).map((visit) => visit.id));
}

// A customer's other home is another house, when both visits name their home.
const sameHouse = (a, b) => a.customer_id === b.customer_id && (!a.property_id || !b.property_id || a.property_id === b.property_id);

// A visit he reached before this one and did not complete. Never a visit at the house where he stands.
async function openReports(mine, current, names) {
  const open = mine
    .filter((visit) => visit.status !== 'completed' && !sameHouse(visit, current)
      && visit.arrived_at && new Date(visit.arrived_at) < new Date(current.arrived_at))
    .sort((a, b) => new Date(a.arrived_at) - new Date(b.arrived_at));
  const settled = await settledVisits(open);
  return open.filter((visit) => !settled.has(visit.id))
    .map((visit) => ({ id: `report:${visit.id}`, code: 'open', customer: visit.customer_id, who: names.get(visit.customer_id) }));
}

// What needs no saying. Speech off: what a dry run already counted. Speech on: what the phone reported as heard, and
// what is on its way to the phone at this moment. `firstSentIn`: the first message each id went out in.
async function alreadySaid(trx, technicianId, now, speaking) {
  const rows = await trx('spoken_alerts').where({ technician_id: technicianId })
    .where('created_at', '>=', dayStart(now)).orderBy('created_at', 'desc').select('id', 'items', 'outcome', 'heard', 'sent_at', 'expires_at');
  const idsOf = (row) => row.items.map((item) => item.id);
  if (!speaking) return { heard: new Set(rows.filter((row) => row.outcome === 'dry_run').flatMap(idsOf)), firstSentIn: new Map() };
  const onItsWay = (row) => ['sending', 'sent'].includes(row.outcome) && new Date(row.expires_at) > now;
  return {
    heard: new Set(rows.flatMap((row) => row.heard || (onItsWay(row) ? idsOf(row) : []))),
    firstSentIn: new Map(rows.filter((row) => row.sent_at).flatMap((row) => idsOf(row).map((id) => [id, row.id]))),
  };
}

const writeRow = (conn, row) => conn('spoken_alerts')
  .insert({
    ...row,
    dedupe_key: `${row.kind}:${row.trigger_ref}`,
    items: JSON.stringify((row.items || []).map(({ id, code, customer }) => ({ id, code, customer }))),
  })
  .onConflict('dedupe_key').ignore().returning('id');

// Read again right before the push: it is still the same truck and it has not started since, every customer in the message is still on his route,
// and a note about a house, a report or the stop itself belongs to that very visit, still his and still open. Otherwise
// nothing goes out.
async function stillTrue({ technician_id: technicianId, scheduled_service_id: here }, items, { imei, atStop, offAtMs }, now) {
  const truck = await db('technicians').where({ id: technicianId }).first('bouncie_imei');
  const engine = await engineState(imei, now);
  // An engine off is its own proof of the stop, until the truck reports anything newer. A text or a call needs a proven state.
  const parked = offAtMs ? !engine || engine.atMs < offAtMs || (engine.atMs === offAtMs && !engine.on) : engine?.verified && !engine.on;
  if (truck?.bouncie_imei !== imei || !parked) return false;
  const mine = (await routeOn(now)).filter((visit) => visit.technician_id === technicianId);
  const isOpen = (id, customer) => mine.some((visit) => visit.id === id && visit.customer_id === customer && visit.status !== 'completed');
  const arrived = mine.find((visit) => visit.id === here && visit.arrived_at && visit.status !== 'completed');
  if (dayIsDone(mine) || (atStop && !arrived)) return false;
  return items.every(({ id, customer }) => {
    if (id.startsWith('house:')) return arrived?.customer_id === customer && id.endsWith(`:${homeOf(arrived)}`);
    if (id.startsWith('report:')) return isOpen(id.slice('report:'.length), customer);
    return mine.some((visit) => visit.customer_id === customer);
  });
}

// A text and an engine off can decide at the same moment. What he already heard is read and the row is written under
// one lock per technician, so one text is never announced by both. The push goes out after the lock is gone.
async function writeUnheard({ speech, ...row }, now, clock) {
  const phones = speech && row.outcome === 'dry_run' ? await spokenPush.speakingPhones(row.technician_id) : [];
  const message = await db.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [`spoken-alerts:${row.technician_id}`]);
    const { heard, firstSentIn } = await alreadySaid(trx, row.technician_id, now, phones.length > 0);
    const { sentences, items, dropped } = composeMessage(row.items.filter((item) => !heard.has(item.id)).map((item) => ({ ...item, sentIn: firstSentIn.get(item.id) })));
    if (!items.length) {
      if (row.kind === 'parked') await writeRow(trx, { ...row, items, outcome: 'nothing_to_say' });
      return null;
    }
    const sending = phones.length ? { outcome: 'sending', sent_at: now, expires_at: new Date(speech.validUntilMs) } : {};
    const [written] = await writeRow(trx, { ...row, items, dropped, ...sending });
    return written && { id: written.id, sentences, items };
  });
  if (!message || !phones.length) return;
  await spokenPush.sendSpoken(row.technician_id, {
    ...message, ...speech, sentAt: now, isStillTrue: () => stillTrue(row, message.items, speech, now), isInTime: () => clock() <= speech.validUntilMs,
  });
}

const customersOf = (visits) => new Set(visits.map((visit) => visit.customer_id));

// A text or a missed call that has just come in: said now when the engine is off, else kept for the next trip-end.
async function decideNow(entry, route, now) {
  const visits = route.filter((visit) => visit.customer_id === entry.customerId);
  if (!visits.length) return null;
  const visit = visits.find((v) => v.status !== 'completed') || visits[0];
  if (dayIsDone(route.filter((v) => v.technician_id === visit.technician_id))) return null;

  const row = { technician_id: visit.technician_id, scheduled_service_id: visit.id };
  const tech = visit.technician_id
    ? await db('technicians').where({ id: visit.technician_id }).first('bouncie_imei') : null;
  if (!tech?.bouncie_imei) return { ...row, outcome: 'other_tech' };
  const engine = await engineState(tech.bouncie_imei, now);
  if (!engine) return { ...row, outcome: 'no_engine_state' };
  // Driving: the next trip-end picks this up.
  if (engine.on) return null;
  // A text counts from when it came in: too old by now, it waits for the next engine off. A missed call is known only now.
  const validUntilMs = new Date(entry.at || now).getTime() + VALID_MS;
  return {
    ...row, items: [named(entry, namesOn(route))], engine_event_at: new Date(engine.atMs),
    outcome: now.getTime() > validUntilMs ? 'expired' : 'dry_run',
    speech: engine.verified ? { imei: tech.bouncie_imei, validUntilMs, atStop: false } : null,
  };
}

async function decideText(messageSid, now) {
  const route = await routeOn(now);
  const [text] = await speakableTexts(now, customersOf(route), messageSid);
  return text ? decideNow(text, route, now) : null;
}

async function decideCall(callLogId, now) {
  const route = await routeOn(now);
  const [call] = await missedCalls(route, now, callLogId);
  return call ? decideNow(call, route, now) : null;
}

async function parkedItems(mine, current, names, now) {
  if (dayIsDone(mine)) return [];
  const unread = await speakableTexts(now, customersOf(mine));
  const here = (text) => text.customerId === current?.customer_id;
  const waiting = [...unread.filter(here), ...unread.filter((text) => !here(text)), ...await missedCalls(mine, now)];
  return [
    ...waiting.map((entry) => named(entry, names)),
    ...(current ? [...await houseItems(current), ...await openReports(mine, current, names)] : []),
  ];
}

// How far the truck stopped from the house; null when either place is unknown.
function metersFrom(visit, point) {
  const { distanceMeters, extractDestination } = require('./gps-arrival-detector');
  const stop = extractDestination(visit);
  return stop && point?.lat != null ? distanceMeters(point.lat, point.lng, stop.lat, stop.lng) : null;
}

const isFresh = (point) => point?.position_source === 'trip_end_gps'
  || (Number.isFinite(point?.last_location_gap_s) && point.last_location_gap_s <= POSITION_MAX_AGE_S);

async function decideParked(tech, { endedMs: statedMs, point, verified }, now) {
  if (!Number.isFinite(statedMs) || statedMs - now.getTime() > CLOCK_SKEW_MAX_MS) return { outcome: 'no_engine_state' };
  const endedMs = Math.min(statedMs, now.getTime());
  const route = await routeOn(now);
  const mine = route.filter((visit) => visit.technician_id === tech.id);
  if (!mine.length) return { outcome: route.length ? 'other_tech' : 'nothing_to_say' };
  const sinceArrival = (visit) => (visit.arrived_at ? Math.abs(endedMs - new Date(visit.arrived_at).getTime()) : Infinity);
  // The house he has just reached. Never one the truck has already left.
  const [current] = mine.filter((visit) => visit.status !== 'completed' && sinceArrival(visit) <= ARRIVED_THIS_TRIP_MS
    && !(metersFrom(visit, point) > AT_STOP_M))
    .sort((a, b) => sinceArrival(a) - sinceArrival(b));

  const items = await parkedItems(mine, current, namesOn(route), now);
  // Seen at that house, the phone may trust the truck for the first seconds. Anywhere else it asks its own sensor.
  const atStop = Boolean(current) && isFresh(point) && metersFrom(current, point) !== null;
  const validUntilMs = endedMs + VALID_MS;
  const row = { scheduled_service_id: current?.id || null, items, speech: verified ? { imei: tech.bouncie_imei, validUntilMs, atStop, offAtMs: endedMs } : null };
  if (!items.length) return { ...row, outcome: 'nothing_to_say' };
  // Too late, or he already drove off: these items stay unheard for the next engine off.
  const engine = await engineState(tech.bouncie_imei, now);
  const droveOff = Boolean(engine?.on && engine.atMs >= endedMs);
  return { ...row, outcome: droveOff || now.getTime() > validUntilMs ? 'expired' : 'dry_run' };
}

// `speech` is null when nobody proved that the event came from the truck: such a decision is written down, never sent.
// Only the error's code or class is logged: a database error's message can hold the statement and its values.
async function record(base, now, decide) {
  const startedAt = Date.now();
  try {
    const decision = await decide();
    if (!decision) return;
    const { speech, ...row } = { ...base, ...decision };
    await (row.items?.length ? writeUnheard({ ...row, speech }, now, () => now.getTime() + Date.now() - startedAt) : writeRow(db, row));
  } catch (err) {
    logger.warn(`[spoken-alerts] ${base.kind} decision failed (${err.code || err.name || 'error'})`);
    await writeRow(db, { ...base, outcome: 'error' }).catch(() => {});
  }
}

async function noteText({ messageSid, now = new Date() }) {
  if (!messageSid) return;
  await record({ kind: 'text', trigger_ref: messageSid }, now, () => decideText(messageSid, now));
}

async function noteMissedCall({ callLogId, now = new Date() }) {
  if (!callLogId) return;
  await record({ kind: 'call', trigger_ref: callLogId }, now, () => decideCall(callLogId, now));
}

async function noteEngineOff({ tech, payload, point = null, verified = false, now = new Date() }) {
  const endedMs = Date.parse(String(tripEndTime(payload)));
  const endedAt = Number.isFinite(endedMs) ? new Date(endedMs) : null;
  const trip = tripIdentity(payload) || (endedAt && `${tech.id}:${endedAt.toISOString()}`);
  if (!trip) return;
  await record(
    { kind: 'parked', trigger_ref: trip, technician_id: tech.id, engine_event_at: endedAt },
    now,
    () => decideParked(tech, { endedMs, point, verified }, now),
  );
}

module.exports = { noteText, noteMissedCall, noteEngineOff, topicOf };
