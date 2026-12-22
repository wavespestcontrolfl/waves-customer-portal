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

async function liveVisitSince(conn, { customerIds, since }) {
  if (!customerIds.length) return null;
  return whereMadeSince(conn('scheduled_services').whereIn('customer_id', customerIds).whereNotIn('status', OFF_BOOKS), conn, since)
    .orderBy('created_at', 'asc').first('id');
}

// ── A time offered by text, and the customer's yes ──────────────────────────

const TIME_WORDS = /\b(?:\d{1,2}(?::\d{2})?\s*(?:a\.?m|p\.?m)\b|noon|midday|today|tonight|tomorrow|(?:mon|tues|wednes|thurs|fri|satur|sun)day|(?:this|next)\s+week|morning|afternoon|evening)/i;
const NO = /\b(?:no longer|cancel|(?:found|hired|went with|going with)\s+(?:some(?:one|body)|another|a different)|(?:won'?t|don'?t|do not|will not)\s+(?:be\s+)?need|(?:can'?t|cannot|won'?t|doesn'?t|does not|don'?t|isn'?t|is not|not)\s+(?:gonna\s+|going\s+to\s+|able\s+to\s+|be\s+able\s+to\s+)?(?:work|make|do|good|be)\b)/i;
// A reply opening with no or sorry declines, unless it is only a courtesy or goes on to accept without naming another time.
const OPENS_NO = /^\W*(?:no(?!\s+(?:problem|prob|worries|rush)\b)|nope|sorry(?!\s+(?:for|about)\b))\b/i;
const COUNTERS = /\b(?:better|instead)\b/i;
const YES = /^\W*(?:yes|yep|yeah|yup|sure|ok|okay|perfect|great|absolutely|definitely|sounds\s+(?:good|great|perfect)|works|that(?:'?s|\s+is|\s+will|'?ll)?\s+(?:be\s+)?(?:works?|fine|good|great|perfect)|see\s+you)\b|\byes\b|\b(?:works|will\s+work|(?:is|be|'s)\s+(?:fine|good|great|perfect))\b/i;

const declines = (text) => NO.test(text) || (OPENS_NO.test(text) && (!YES.test(text) || COUNTERS.test(text)));
const offersATime = (text) => text.includes('?') && TIME_WORDS.test(text);

// When the customer said yes to a time staff offered, or null: no offer, no yes, or a later no. `messages` is the
// thread oldest first, each { who: 'customer' | 'waves_staff', text, created_at }.
function agreedAt(messages) {
  let offered = false;
  let agreed = null;
  for (const m of messages) {
    const text = String(m.text || '').replace(/[‘’]/g, "'");
    if (m.who === 'waves_staff') offered = offered || offersATime(text);
    else if (declines(text)) { offered = false; agreed = null; }
    else if (offered && !agreed && YES.test(text)) agreed = new Date(m.created_at);
  }
  return agreed;
}

const contactPhone = (row) => (String(row.direction || '').startsWith('outbound') ? row.to_phone : row.from_phone);

// The accounts a caller's visit would be on: the promise's customer, else whoever carries the number by now.
async function customerIdsFor(conn, row) {
  if (row.customer_id) return [row.customer_id];
  const phone = contactPhone(row);
  if (!phoneIdentityKey(phone)) return [];
  return require('./call-commitments').phoneWhereAny(conn('customers'), 'phone', [phone]).whereNull('deleted_at').pluck('id');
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
  return at && !await liveVisitSince(conn, { customerIds: await customerIdsFor(conn, row), since }) ? at : null;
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

module.exports = { OFF_BOOKS, whereMadeSince, liveVisitSince, agreedAt, agreedTimes };
