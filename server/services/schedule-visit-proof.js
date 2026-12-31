'use strict';

// What keeps a promise to schedule a visit: a live visit on the books that somebody created, or moved, after the
// promise. Nothing said in a text keeps it. When staff offered a time by text and the customer said yes, the visit
// still has to be booked; agreedTimes finds those promises so the follow-up pager can say so.

const { LOGGED_MOVE_SQL, DESCRIBES_CURRENT_SQL } = require('./sms-commitment-fulfillment');
const { CUSTOMER_INITIATORS } = require('./auto-dispatch/eligibility');
const { loadThreadMessages } = require('./sms-commitment-thread-close');
const { phoneIdentityKey } = require('../utils/phone');

// Off the books: cancelled, the legacy reschedule's original row, or skipped by the office.
const OFF_BOOKS = ['cancelled', 'canceled', 'rescheduled', 'skipped'];
// reschedule_log.initiated_by for a move staff made or the customer agreed to. The rest (auto_dispatch, day_replan,
// booking_make_room, system) are our own planners.
const PERSON_MOVERS = ['admin', 'admin_ib', 'admin_bulk', 'operator', 'tech', ...CUSTOMER_INITIATORS];

// Narrows a scheduled_services query to visits made for a promise standing from `since`: created after it by someone
// (never a visit the system generated: a series top-up, a booking's seeded follow-up), or moved after it by a person and
// not since put back in the slot it held then.
function whereMadeSince(query, conn, since) {
  return query.where(function madeSince() {
    this.where((q) => q.where('scheduled_services.created_at', '>', since).whereNull('recurring_parent_id').whereNull('parent_service_id'))
      .orWhereExists(conn('reschedule_log as r').select(conn.raw('1')).whereRaw('r.scheduled_service_id = scheduled_services.id')
        .whereRaw(LOGGED_MOVE_SQL('r')).whereIn('r.initiated_by', PERSON_MOVERS).where('r.created_at', '>', since)
        .whereRaw(`NOT EXISTS (SELECT 1 FROM (SELECT f.original_date AS d, f.original_window AS w FROM reschedule_log f
          WHERE f.scheduled_service_id = scheduled_services.id AND ${LOGGED_MOVE_SQL('f')} AND f.created_at > ?
          ORDER BY f.created_at ASC LIMIT 1) held WHERE ${DESCRIBES_CURRENT_SQL('held')})`, [since]));
  });
}

// Which of a customer's several homes a promise to schedule a visit is about: the one whose address the call named.
// Null when they have one home, or the call named none of them or more than one: any visit of theirs then counts.
async function promisedPropertyId(conn, { kind, call_log_id: callId, customer_id: customerId }) {
  if (kind !== 'schedule_visit' || !customerId) return null;
  const homes = await conn('customer_properties').where({ customer_id: customerId, active: true }).select('id', 'address_line1', 'address_line2', 'city', 'zip');
  if (homes.length < 2) return null;
  const call = await conn('call_log').where({ id: callId }).first(conn.raw("ai_extraction_enriched #> '{property}' as property"));
  const { statedAddressCorroborates } = require('./call-family-name-link');
  const { service_address: main, additional_properties: more } = call?.property || {};
  const stated = [main, ...(Array.isArray(more) ? more : [])];
  const named = homes.filter((home) => stated.some((address) => statedAddressCorroborates(address, home)));
  return named.length === 1 ? named[0].id : null;
}
// Narrows a scheduled_services query to that home. A visit that names no home is at the main one (account-properties.js).
const atProperty = (propertyId) => (query) => {
  if (propertyId) query.whereRaw('? = COALESCE(scheduled_services.property_id, (SELECT p.id FROM customer_properties p WHERE p.customer_id = scheduled_services.customer_id AND p.active AND p.is_primary LIMIT 1))', [propertyId]);
};

async function liveVisitSince(conn, { customerIds, since, propertyId = null }) {
  if (!customerIds.length) return null;
  return whereMadeSince(conn('scheduled_services').whereIn('customer_id', customerIds).whereNotIn('status', OFF_BOOKS), conn, since)
    .modify(atProperty(propertyId))
    .orderBy('created_at', 'asc').first('id');
}

// ── A time offered by text, and the customer's yes ──────────────────────────

const TIME_WORDS = /\b(?:\d{1,2}(?::\d{2})?\s*(?:a\.?m|p\.?m)\b|noon|midday|today|tonight|tomorrow|(?:mon|tues|wednes|thurs|fri|satur|sun)day|(?:this|next)\s+week|morning|afternoon|evening)/i;
const NO = /\b(?:no longer|cancel|(?<!(?:\bno|\bnot|n't)\s+)(?:need|want|like|have)\s+to\s+re-?schedule|(?:found|hired|went with|going with)\s+(?:some(?:one|body)|another|a different)|(?:won'?t|don'?t|do not|will not)\s+(?:be\s+)?need|(?:can'?t|cannot|won'?t|doesn'?t|does not|don'?t|isn'?t|is not|not)\s+(?:gonna\s+|going\s+to\s+|able\s+to\s+|be\s+able\s+to\s+)?(?:work|make|do|good|be)\b)/i;
// A reply opening with no or sorry declines, unless it is only a courtesy or goes on to accept without naming another time.
const OPENS_NO = /^\W*(?:no(?!\s+(?:problem|prob|worries|rush)\b)|nope|sorry(?!\s+(?:for|about)\b))\b/i;
const COUNTERS = /\b(?:better|instead)\b/i;
const NAMES_A_TIME = new RegExp(`${TIME_WORDS.source}|${COUNTERS.source}|\\bthat\\s+(?:time|day|slot|works)\\b|\\bappointment\\b`, 'i');
const YES = /^\W*(?:yes|yep|yeah|yup|sure|ok|okay|perfect|great|absolutely|definitely|sounds\s+(?:good|great|perfect)|works|that(?:'?s|\s+is|\s+will|'?ll)?\s+(?:be\s+)?(?:works?|fine|good|great|perfect)|see\s+you)\b|\byes\b|\b(?:works|will\s+work|(?:is|be|'s)\s+(?:fine|good|great|perfect))\b/i;

const declines = (text) => NO.test(text) || (OPENS_NO.test(text) && (!YES.test(text) || COUNTERS.test(text)));
// A text offers a time when it names one (a greeting is not one), asks something, and is about coming then: it says we
// can or have an opening, or a question in it is about coming or names the time itself ("How's around 11 AM?").
const GREETING = /\bgood\s+(?:morning|afternoon|evening)\b/gi;
const SEND_A_PERSON = '(?:send|have)\\s+(?:\\w+\\s+){0,2}(?:tech|someone|somebody)';
// "I can email the quote tomorrow", "Can I call you tomorrow?": no visit offered.
const NO_VISIT = `(?:also\\s+|just\\s+)?(?:e-?mail|text|call|mail|check\\s+(?:with|back|in|if|my|our)|look|let|get\\s+(?:back|you\\s+(?:a|an|the|that|your)\\s+(?!appointment|visit|tech))|follow|(?!${SEND_A_PERSON})(?:send|have\\s+(?:a|an|the|that|your|it|my|our)))\\b`;
const WE_CAN = new RegExp(`\\b(?:we|i)\\s+(?:can|could)\\s+(?!${NO_VISIT})[^.!?\\n]*${TIME_WORDS.source}`, 'i');
const WE_HAVE_ROOM = /\b(?:we|i)(?:\s+have|'ve)\b[^.!?\n]*\b(?:open|openings?|available|availability|spots?|slots?)\b/i;
const ABOUT_COMING = /\b(?:send\s+(?:\w+\s+){0,2}(?:tech|someone|somebody)\w*|works?|suits?|come|(?:stop|swing|drop)\s+by|be\s+(?:there|out|home|around)|get\s+(?:in|out)|available|availability|around|schedule|book|(?:put|pencil)\s+you|like\s+us\s+(?:there|out)|prefer|any\s+(?:problem|issue)s?\s+with\s+(?:this|that)|that\s+(?:time|day|slot|appointment))\b/i;
// "How are the ants this morning?", "Did you get our email today?": a time, but no offer.
const HOW_IT_WENT = /\b(?:did(?!\s+you\s+want)|was|were|how\s+are)\b/i;
const CAN_WE_WRITE = new RegExp(`\\b(?:can|could|may|should)\\s+(?:we|i)\\s+${NO_VISIT}`, 'i');
const asksAboutATime = (question) => !CAN_WE_WRITE.test(question)
  && (ABOUT_COMING.test(question) || (TIME_WORDS.test(question) && !HOW_IT_WENT.test(question)));
// What a staff text asks: 'time' (it offers one), 'coming' (about the visit, with no time named), 'other', or null.
function asksWhat(raw) {
  const text = raw.replace(GREETING, ' ').replace(/\b([ap])\.m\b\.?/gi, '$1m');
  const questions = text.match(/[^.!?\n]*\?/g);
  if (!questions) return null;
  const aboutComing = questions.some(asksAboutATime);
  if (WE_CAN.test(text) || ((aboutComing || WE_HAVE_ROOM.test(text)) && TIME_WORDS.test(text))) return 'time';
  return aboutComing ? 'coming' : 'other';
}

// When the customer said yes to a time staff offered, or null: no offer, no yes, or a later no. `messages` is the
// thread oldest first, each { who: 'customer' | 'waves_staff', text, created_at }. Once staff have asked about
// something else, a bare yes or no answers that; only words about the visit still speak to the offer.
function agreedAt(messages) {
  let aside = false; // staff's last question was about something else, asked once the offer was answered
  let unanswered = false;
  let offered = false;
  let agreed = null;
  for (const m of messages) {
    const text = String(m.text || '').replace(/[‘’]/g, "'");
    if (m.who === 'waves_staff') {
      const asked = asksWhat(text);
      if (asked === 'time') { offered = true; unanswered = true; }
      if (asked) aside = asked === 'other' && !unanswered;
      continue;
    }
    unanswered = false;
    const aboutTheOffer = !aside || NAMES_A_TIME.test(text);
    if (NO.test(text) || (aboutTheOffer && declines(text))) { offered = false; agreed = null; }
    else if (offered && !agreed && aboutTheOffer && YES.test(text)) agreed = new Date(m.created_at);
    aside = false;
  }
  return agreed;
}

const contactPhone = (row) => (String(row.direction || '').startsWith('outbound') ? row.to_phone : row.from_phone);

// The accounts a caller's visit would be on: the promise's customer, else the one person who carries the number by now
// (none when two people share it: a visit of either says nothing about this caller).
async function customerIdsFor(conn, row) {
  if (row.customer_id) return [row.customer_id];
  const phone = contactPhone(row);
  if (!phoneIdentityKey(phone)) return [];
  const { sameNameNumberOwners, phoneDigits } = require('./call-commitments');
  return (await sameNameNumberOwners(conn, [phone])).get(phoneDigits(phone)) || [];
}

async function agreedTimeOf(conn, row) {
  const since = new Date(row.call_started_at || row.created_at);
  const phone = contactPhone(row);
  const key = phoneIdentityKey(phone);
  if (!row.customer_id && !key) return null;
  const message = { id: row.id, customer_id: row.customer_id, created_at: since, direction: 'inbound', from_phone: phone,
    any_customer_phone: Boolean(row.customer_id), ...(row.customer_id ? {} : { phone_identity: key }) };
  const { records } = await loadThreadMessages(conn, message, null);
  const at = agreedAt(records);
  if (!at) return null;
  const customerIds = await customerIdsFor(conn, row);
  // One account only: with the same person on two, a home of one says nothing about a visit on the other.
  const propertyId = customerIds.length === 1 ? await promisedPropertyId(conn, { ...row, customer_id: customerIds[0] }) : null;
  return await liveVisitSince(conn, { customerIds, since, propertyId }) ? null : at;
}

// Map of promise id -> when the customer agreed, for the schedule_visit promises among `rows` that have a yes to a
// time staff offered and no visit made for it. A failed read throws: the caller must not read it as "none".
async function agreedTimes(conn, rows) {
  const agreed = new Map();
  for (const row of (rows || []).filter((r) => r.kind === 'schedule_visit')) {
    const at = await agreedTimeOf(conn, row);
    if (at) agreed.set(String(row.id), at);
  }
  return agreed;
}

module.exports = { PERSON_MOVERS, OFF_BOOKS, whereMadeSince, promisedPropertyId, atProperty, liveVisitSince, agreedAt, agreedTimes };
