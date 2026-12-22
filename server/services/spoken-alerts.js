'use strict';

// Spoken alerts for the glasses, step 1 (owner 2026-12-21, "ok start"): the server decides what Waves would say and
// writes it to spoken_alerts. Nothing speaks and nothing is sent.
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
// Callers never wait for these and never see an error. No word of a text, no name and no phone number is stored or
// logged, and no fact about a house: a row holds ids and short codes.
const db = require('../models/db');
const logger = require('./logger');
const { etDateString, parseETDateTime } = require('../utils/datetime-et');
const { phoneIdentityKey } = require('../utils/phone');
const { isStandaloneMessageRow } = require('../utils/call-link-override');
const { isSmsReaction, isCourtesyOnly } = require('./sms-intent');
const { normalizeEventType, tripEndTime, tripIdentity, tripStartTime } = require('./bouncie-payload');

const ENGINE_STATE_MAX_MS = 12 * 60 * 60 * 1000;
// A parked message is worth hearing for 90 seconds from the trip-end's own time.
const PARKED_VALID_MS = 90 * 1000;
// The arrival mark lands a median 12 seconds before the engine goes off. An older arrival is an earlier stop.
const ARRIVED_THIS_TRIP_MS = 10 * 60 * 1000;
const HOUSE_FACTS_MAX = 3;
// One message is at most 20 seconds. The end is dropped, and what was dropped stays unheard.
const MESSAGE_MAX_WORDS = 50;
// "Jane texted. Press twice to hear it.", "You missed a call from Jane.", "The report for Jane is not sent yet."
const ITEM_WORDS = { text: 7, call: 6, report: 8 };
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
    if (words.test(text) || (code === 'photo' && hasPhoto)) return code;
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

const textItem = (row) => ({ id: `text:${row.twilio_sid}`, code: topicOf(row.message_body, hasPhotoOf(row)), words: ITEM_WORDS.text });

// The later of trip-start and trip-end for this truck, by the event's own time (never later than when it reached us).
// A tie, or a start with no time of its own, leans to driving. null = unknown.
async function engineState(imei, now) {
  const rows = await db('bouncie_webhook_log')
    .where({ vehicle_imei: imei })
    .whereIn('event_type', ['trip-start', 'tripStart', 'trip-end', 'tripEnd'])
    .where('received_at', '>=', new Date(now.getTime() - ENGINE_STATE_MAX_MS))
    .orderBy('id', 'desc').limit(20)
    .select('event_type', 'payload', 'received_at');
  let latest = null;
  for (const row of rows) {
    const on = normalizeEventType(row.event_type) === 'trip-start';
    const receivedMs = new Date(row.received_at).getTime();
    const statedMs = Date.parse(String(on ? tripStartTime(row.payload) : tripEndTime(row.payload)));
    if (!on && !Number.isFinite(statedMs)) continue;
    const atMs = Number.isFinite(statedMs) ? Math.min(statedMs, receivedMs) : receivedMs;
    if (!latest || atMs > latest.atMs || (atMs === latest.atMs && on)) latest = { on, atMs };
  }
  return latest && now.getTime() - latest.atMs <= ENGINE_STATE_MAX_MS ? latest : null;
}

const routeOn = (now) => db('scheduled_services')
  .where({ scheduled_date: etDateString(now) }).whereNotIn('status', OFF_ROUTE_STATUSES)
  .select('id', 'customer_id', 'technician_id', 'status', 'arrived_at');

// Complete is what sends the report, so a day with every visit completed has nothing left to say.
const dayIsDone = (visits) => visits.every((visit) => visit.status === 'completed');

const dayStart = (now) => parseETDateTime(`${etDateString(now)}T00:00`);

// Today's unread texts worth saying, each with the customer it belongs to. A second phone on an account has no
// customer on its row: the saved household contact names the customer. A one-off site contact's reply is unlinked on
// purpose, so it never borrows a customer who happens to have the same phone saved.
async function speakableTexts(now, messageSid = null) {
  const query = db('sms_log as s')
    .leftJoin('messages as m', function sameText() { this.on('m.twilio_sid', 's.twilio_sid').andOnVal('m.channel', 'sms'); })
    .where('s.direction', 'inbound').whereIn('s.message_type', ALERTED_TEXT_TYPES)
    .where('s.created_at', '>=', dayStart(now)).where('s.created_at', '<=', now)
    .whereRaw('COALESCE(m.is_read, s.is_read, false) = false')
    .orderBy('s.created_at')
    .select('s.twilio_sid', 's.customer_id', 's.from_phone', 's.message_body', 's.metadata');
  if (messageSid) query.where('s.twilio_sid', messageSid);
  const rows = (await query).filter((row) => row.twilio_sid && !isQuietText(row));
  const unlinked = rows.filter((row) => !row.customer_id && !isStandaloneMessageRow(row)).map((row) => row.from_phone);
  const contacts = unlinked.length
    ? await require('./sms-household-link').resolveSavedHouseholdSmsContactsBatch(db, unlinked) : new Map();
  return rows.map((row) => ({
    item: textItem(row),
    customerId: row.customer_id
      || (!isStandaloneMessageRow(row) && contacts.get(phoneIdentityKey(row.from_phone))?.customerId) || null,
  }));
}

async function missedCalls(route, now, callLogId = null) {
  const calls = await require('./missed-call-bell').callsStillMissed({
    customerIds: [...new Set(route.map((visit) => visit.customer_id).filter(Boolean))], since: dayStart(now), until: now, callLogId,
  });
  return calls.map((call) => ({
    item: { id: `call:${call.id}`, code: 'missed', words: ITEM_WORDS.call }, customerId: call.customer_id,
  }));
}

// Keyed by the home's customer, so two visits at one stop do not say it twice.
async function houseItems(current) {
  const facts = await require('./tech-instant-answers').houseFacts(db, current.id);
  return facts.slice(0, HOUSE_FACTS_MAX).map(({ code, say }) => (
    { id: `house:${code}:${current.customer_id}`, code, words: say.split(/\s+/).length }));
}

// A visit he reached before this one and did not complete. Never a visit at the house where he stands.
const openReports = (mine, current) => mine
  .filter((visit) => visit.status !== 'completed' && visit.customer_id !== current.customer_id
    && visit.arrived_at && new Date(visit.arrived_at) < new Date(current.arrived_at))
  .sort((a, b) => new Date(a.arrived_at) - new Date(b.arrived_at))
  .map((visit) => ({ id: `report:${visit.id}`, code: 'open', words: ITEM_WORDS.report }));

async function heardIds(trx, technicianId, now) {
  const rows = await trx('spoken_alerts').where({ technician_id: technicianId, outcome: 'dry_run' })
    .where('created_at', '>=', dayStart(now)).select('items');
  return new Set(rows.flatMap((row) => row.items.map((item) => item.id)));
}

const writeRow = (conn, row) => conn('spoken_alerts')
  .insert({
    ...row,
    dedupe_key: `${row.kind}:${row.trigger_ref}`,
    items: JSON.stringify((row.items || []).map(({ id, code }) => ({ id, code }))),
  })
  .onConflict('dedupe_key').ignore();

function fitMessage(items) {
  let words = 0;
  const end = items.findIndex((item, i) => { words += item.words; return i > 0 && words > MESSAGE_MAX_WORDS; });
  return end === -1 ? items : items.slice(0, end);
}

// A text and an engine off can decide at the same moment. What he already heard is read and the row is written under
// one lock per technician, so one text is never announced by both.
async function writeUnheard(row, now) {
  await db.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [`spoken-alerts:${row.technician_id}`]);
    const heard = await heardIds(trx, row.technician_id, now);
    const unheard = row.items.filter((item) => !heard.has(item.id));
    const items = fitMessage(unheard);
    if (items.length) await writeRow(trx, { ...row, items, dropped: unheard.length - items.length });
    else if (row.kind === 'parked') await writeRow(trx, { ...row, items, outcome: 'nothing_to_say' });
  });
}

// A text or a missed call that has just come in: said now when the engine is off, else kept for the next trip-end.
async function decideNow({ item, customerId }, route, now) {
  const visits = route.filter((visit) => visit.customer_id === customerId);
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
  return { ...row, items: [item], engine_event_at: new Date(engine.atMs), outcome: 'dry_run' };
}

async function decideText(messageSid, now) {
  const [text] = await speakableTexts(now, messageSid);
  return text?.customerId ? decideNow(text, await routeOn(now), now) : null;
}

async function decideCall(callLogId, now) {
  const route = await routeOn(now);
  const [call] = await missedCalls(route, now, callLogId);
  return call ? decideNow(call, route, now) : null;
}

async function parkedItems(mine, current, now) {
  if (dayIsDone(mine)) return [];
  const customers = new Set(mine.map((visit) => visit.customer_id));
  const unread = (await speakableTexts(now)).filter((text) => customers.has(text.customerId));
  const here = (text) => text.customerId === current?.customer_id;
  const waiting = [...unread.filter(here), ...unread.filter((text) => !here(text)), ...await missedCalls(mine, now)];
  return [...waiting.map((entry) => entry.item), ...(current ? [...await houseItems(current), ...openReports(mine, current)] : [])];
}

async function decideParked(tech, endedMs, now) {
  if (!Number.isFinite(endedMs)) return { outcome: 'no_engine_state' };
  const route = await routeOn(now);
  const mine = route.filter((visit) => visit.technician_id === tech.id);
  if (!mine.length) return { outcome: route.length ? 'other_tech' : 'nothing_to_say' };
  const sinceArrival = (visit) => (visit.arrived_at ? Math.abs(endedMs - new Date(visit.arrived_at).getTime()) : Infinity);
  const [current] = mine.filter((visit) => visit.status !== 'completed' && sinceArrival(visit) <= ARRIVED_THIS_TRIP_MS)
    .sort((a, b) => sinceArrival(a) - sinceArrival(b));

  const items = await parkedItems(mine, current, now);
  const row = { scheduled_service_id: current?.id || null, items };
  if (!items.length) return { ...row, outcome: 'nothing_to_say' };
  // Too late, or he already drove off: these items stay unheard for the next engine off.
  const engine = await engineState(tech.bouncie_imei, now);
  const droveOff = Boolean(engine?.on && engine.atMs >= endedMs);
  return { ...row, outcome: droveOff || now.getTime() - endedMs > PARKED_VALID_MS ? 'expired' : 'dry_run' };
}

// Only the error's code or class is logged: a database error's message can hold the statement and its values.
async function record(base, now, decide) {
  try {
    const decision = await decide();
    if (!decision) return;
    const row = { ...base, ...decision };
    await (row.items?.length ? writeUnheard(row, now) : writeRow(db, row));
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

async function noteEngineOff({ tech, payload, now = new Date() }) {
  const endedMs = Date.parse(String(tripEndTime(payload)));
  const endedAt = Number.isFinite(endedMs) ? new Date(endedMs) : null;
  const trip = tripIdentity(payload) || (endedAt && `${tech.id}:${endedAt.toISOString()}`);
  if (!trip) return;
  await record(
    { kind: 'parked', trigger_ref: trip, technician_id: tech.id, engine_event_at: endedAt },
    now,
    () => decideParked(tech, endedMs, now),
  );
}

module.exports = { noteText, noteMissedCall, noteEngineOff, topicOf };
