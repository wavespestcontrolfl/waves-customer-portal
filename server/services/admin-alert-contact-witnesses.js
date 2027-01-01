/**
 * Witnesses for the customer-contact classes of admin-alert-relevance.js
 * (owner 2026-10-24: "most of these should close
 * automatically ... text sent, agent confirms resolved, appt booked,
 * rescheduled"). A bell about a customer reaching out is done once a person
 * answered. Every "it was handled" fact below is the repo's existing
 * definition, read here and never re-derived:
 *   - a text that needs no (more) reply: loadPendingSmsConversations
 *     (sms-pending-conversations.js, the Messages badge and Unanswered filter:
 *     it already counts a person's reply, a person's call after the text and a
 *     courtesy text);
 *   - a text a person sent: operatorReplySql + smsDeliveredSql
 *     (staff-contact.js), minus a proactive draft (call-commitments.js
 *     withoutProactiveDraft), the call-contact check's own text witness;
 *   - a call a person placed and spoke on: personCallBackSql (staff-contact.js);
 *     every call is judged by when it ENDED (callEndedAtSql, the Messages
 *     reader's definition): a row inserted after the call was over and carrying
 *     no end stamp from Twilio has no trustworthy end and counts for nothing;
 *     an inbound call a human answered: answered_by = 'human', as the Messages
 *     reader reads it. Never a bare call_log row, bridged_at or a duration;
 *   - a quote that reached the customer: handedOffWithin +
 *     whereEstimateCustomerOwnership (call-commitments.js), never sent_at;
 *   - a visit booked: the new-lead class's live top-level visit predicate,
 *     passed in as `bookedVisits`;
 *   - an email a person answered: a Gmail SENT row in the customer's thread
 *     (personSentFilter + emailCustomerLink, email-customer-link.js);
 *   - a visit that moved after a voicemail (visitsMovedAfter, owner 2026-12-27 "en route should
 *     clear voicemail alerts too"): the voicemail's customer, by customer id and never by phone,
 *     had En route pressed, or was arrived at or completed, after the call's start on the same Eastern day.
 *   - a visit done after a text-note bell (text_note_checked class, customer items): the
 *     customer's own visit (by customer id, never by phone) with completed_at after the bell,
 *     in a status that ran, on ANY Eastern day (visitsCompletedAfterBell, which shares the
 *     predicate above; read-only, called by the relevance loader for that class only).
 *   - a staff action after a text (sms items only): a visit
 *     a person booked in the admin, or a payment a person recorded, for the text's customer
 *     (by customer id, never by phone) within 24 hours after the text
 *     (sms-staff-action-answers.js, the one definition the Messages reader shares).
 *   - an email a person sent (every kind but `email`, owner 2026-12-24: emailing someone back
 *     clears their text, voicemail, missed call and new lead too): a Gmail SENT row after the
 *     item, in ANY thread, that emailCustomerLink links to that customer, or that names no
 *     customer and went to the lead's own address (personEmailsAfter, which missed-call-bell.js
 *     reads as well). Never a reply the lead agent sent by itself.
 * read_at is never evidence. Read-only: nothing here writes, locks or sends.
 *
 * Each item is judged only by events AFTER its own anchor: the text, call or
 * email the bell is about (its own time), else the bell's. Callers pass plain
 * references (ids, a phone); this module knows no notification metadata shape.
 *
 * A lead that other open leads may share a phone with (refs.exclusive, the new-lead reminder) is matched by the rule
 * lead-contact-sync.js judgeLeads uses: a text or call tied to a customer counts only when that is the lead's own
 * customer, never when the lead has none; one tied to no customer counts by the lead's own phone, which the caller
 * leaves out when another open lead holds it. The customer's file phone is not added for it (exclusiveMatch).
 */

const { phoneIdentityKey } = require('../utils/phone');
const { callStartedAt } = require('../utils/call-timeline');
const { etDateString } = require('../utils/datetime-et');
const { VISIT_NEVER_RAN_STATUSES } = require('./invoice-helpers');
const { phoneIdentitySql } = require('./sms-response-policy');
const { operatorReplySql, smsDeliveredSql, personCallBackSql, personPortalMessages } = require('./staff-contact');
const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');
const { personSentFilter, emailCustomerLink, extractEmailAddresses } = require('./email/email-customer-link');
const staffActionDef = require('./sms-staff-action-answers');

const DAY_MS = 24 * 60 * 60 * 1000;
// When the star-key hold sent a call in to voicemail (call_log.metadata.conference_path.hold.voicemail_at, an ISO
// stamp); null for any other call. Same shape check as callEndedAtSql, so a bad value never breaks the cast.
const HOLD_VOICEMAIL_AT_SQL = `CASE WHEN cl.metadata #>> '{conference_path,hold,voicemail_at}' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]{8,12}Z$'
    THEN CAST(cl.metadata #>> '{conference_path,hold,voicemail_at}' AS timestamptz) END`;
const asDate = (v) => {
  const d = v ? new Date(v) : null;
  return d && !Number.isNaN(d.getTime()) ? d : null;
};
const later = (a, b) => (!b || (a && a.getTime() >= b.getTime()) ? a : b);
const unique = (list) => [...new Set(list.filter(Boolean))];

// Does a grouped witness row ({customer_id, peer, at}) name this item?
//  - Both carry a customer id: only the same id does, whatever the phone. The
//    schema lets different people share a phone, so a text or call to customer B
//    on a number A also has is never contact for A.
//  - Either has no customer id (an unknown caller or sender, or an unlinked
//    text): the phone identity names it.
function namesItem(row, item) {
  if (item.customerId && row.customer_id) return String(row.customer_id) === item.customerId;
  return !!row.peer && item.peers.has(row.peer);
}

// On a SHARED phone (see sharedPhoneItems) the phone says nothing about WHO was
// reached, so a witness names the item only by customer id. (Only a known
// sender's text bell is judged on this path, so the subject always has an id.)
function ownMatch(row, item) {
  return !!item.customerId && !!row.customer_id && String(row.customer_id) === item.customerId;
}

// A lead among leads that may share its phone (refs.exclusive): a row tied to a customer names it only when that is the
// lead's own customer, never when the lead has none (a text to customer B on a number a lead with no customer also
// gave says nothing about that lead); a row tied to no customer names it by the phone the caller passed.
function exclusiveMatch(row, item) {
  if (row.customer_id) return !!item.customerId && String(row.customer_id) === item.customerId;
  return !!row.peer && item.peers.has(row.peer);
}

// The newest time among the witness rows that name this item.
function latestFor(rows, item, matches = namesItem) {
  let best = null;
  for (const row of rows) if (matches(row, item)) best = later(best, asDate(row.at));
  return best;
}

// WHERE (customer_id IN ids OR peer = ANY peers) over the given columns: a
// prefilter only. namesItem decides which rows name an item (a shared phone
// never crosses two different customer ids).
function whereIdentity(query, customerColumn, peerSql, customerIds, peers) {
  return query.where((w) => {
    if (customerIds.length) w.whereIn(customerColumn, customerIds);
    if (peers.length) w.orWhereRaw(`${peerSql} = ANY(?)`, [peers]);
  });
}

// The inbound text each sms item is about: its message (canonical unified row
// first, the legacy sms_log row beside it), giving the sender's phone, the
// customer and the time it arrived.
async function resolveTexts(conn, sids) {
  const found = new Map();
  if (!sids.length) return found;
  const add = (sid, row, phone, endpoint, source) => {
    const at = asDate(row.created_at);
    const entry = found.get(sid) || { at: null, customerId: null, phones: [], canonicalConv: null, legacyConv: null };
    if (at && (!entry.at || at.getTime() < entry.at.getTime())) entry.at = at;
    if (row.customer_id && !entry.customerId) entry.customerId = String(row.customer_id);
    if (phone) entry.phones.push(phone);
    const peer = phoneIdentityKey(phone);
    const ep = phoneIdentityKey(endpoint);
    if (peer && ep && at) entry[`${source}Conv`] = { peer, endpoint: ep, at };
    found.set(sid, entry);
  };
  const canonical = await conn('messages as m').join('conversations as c', 'c.id', 'm.conversation_id')
    .where('m.channel', 'sms').where('m.direction', 'inbound').whereIn('m.twilio_sid', sids)
    .select('m.twilio_sid', 'm.created_at', 'c.customer_id',
      conn.raw("COALESCE(NULLIF(m.metadata->>'sms_our_endpoint_id', ''), NULLIF(c.our_endpoint_id, '')) as endpoint"),
      conn.raw("COALESCE(NULLIF(m.metadata->>'sms_contact_phone', ''), NULLIF(c.contact_phone, '')) as phone"));
  for (const row of canonical) add(String(row.twilio_sid), row, row.phone, row.endpoint, 'canonical');
  // The shared reservation filter (sms-log-general-reader-source-guard): an inbound row by its own sid is never a
  // send reservation, so it changes nothing here; it keeps this reader on the one definition.
  const legacy = await excludeUnresolvedSendReservations(conn('sms_log').where('direction', 'inbound').whereIn('twilio_sid', sids))
    .select('twilio_sid', 'created_at', 'customer_id', 'from_phone', 'to_phone');
  for (const row of legacy) add(String(row.twilio_sid), row, row.from_phone, row.to_phone, 'legacy');
  return found;
}

// Who and when, per kind of item: the customer, the phones and the anchor, or
// null when the subject is not on file (its text or email is missing).
const SUBJECT_OF = {
  sms: ({ refs }, { texts }) => {
    const text = refs.sid ? texts.get(String(refs.sid)) : null;
    if (!text || !text.at) return null;
    const extras = [];
    for (const s of refs.extraSids || []) {
      const extra = texts.get(String(s));
      if (!extra || !extra.at) return null;
      extras.push(extra);
    }
    const extraPhones = extras.flatMap((t) => t.phones || []);
    const pendingAt = extras.reduce((earliest, t) => (t.at.getTime() < earliest.getTime() ? t.at : earliest), text.at);
    return {
      anchor: text.at,
      pendingAt,
      customerId: text.customerId,
      phones: [...text.phones, ...extraPhones],
      // Only the actionable displayed message's own (peer, endpoint, at), preferring legacy sms_log like Messages.
      primaryConv: text.legacyConv || text.canonicalConv || null,
    };
  },
  voice: ({ refs }, { calls }) => {
    const call = refs.callLogId ? calls.get(String(refs.callLogId)) : null;
    // A hold voicemail bell names its call only in metadata.callLogId (call-hold.js raiseVoicemailAlert): its contact
    // anchor stays the bell's time, but the Voicemail tab's stamps on that call count all the same.
    const tabCall = call || calls.get(String(refs.holdCallLogId)) || null;
    return {
      // When the customer placed the call (call-timeline.js callStartedAt): a row
      // inserted after the call was over carries a post-call created_at. Reopen in the
      // Voicemail tab moves it to the reopen, as the tab does (voicemail-inbox.js withCallerSince).
      anchor: asDate(tabCall?.voicemail_reopened_at) || (call ? callStartedAt(call) : null),
      customerId: call?.customer_id ? String(call.customer_id) : null,
      phones: [call?.direction === 'inbound' ? call.from_phone : null, refs.phone],
      voicemailDoneAt: tabCall?.voicemail_done_at || null,
    };
  },
  email: ({ refs }, { emails }) => {
    const email = refs.emailId ? emails.get(String(refs.emailId)) : null;
    return email ? { anchor: asDate(email.received_at), customerId: email.customer_id ? String(email.customer_id) : null, phones: [], email } : null;
  },
  lead: ({ refs }) => ({ anchor: null, customerId: null, phones: [refs.phone] }),
  // A portal chat hand-off: the customer alone (identify adds the customer's own phone), at the bell's anchor.
  // An unfinished-booking bell for a visitor with no customer on file passes the visitor's phone instead.
  customer: ({ refs }) => ({ anchor: null, customerId: null, phones: [refs.phone] }),
};

// An item that cannot be identified is dropped: unknown, never judged.
function identify(item, lookups) {
  const found = SUBJECT_OF[item.kind](item, lookups);
  if (!found) return null;
  const customerId = item.refs.customerId || found.customerId || null;
  const anchor = found.anchor || item.bellAt;
  const peers = new Set(found.phones.map((p) => phoneIdentityKey(p)).filter(Boolean));
  const primaryConv = found.primaryConv || null;
  // One of: a customer, a phone, an email's thread, or a lead's own address (attachPersonEmails judges that one).
  const known = [customerId, peers.size, found.email?.gmail_thread_id, item.refs.email].some(Boolean);
  if (!anchor || !known) return null;
  return {
    // since: a person put the bell back then (bell-inbox.js), so an estimate or staff action counts only from there.
    item, customerId, peers, primaryConv, anchor, since: later(anchor, asDate(item.keptAt)), pendingAt: found.pendingAt || anchor, email: found.email || null,
    exclusive: item.refs.exclusive === true, voicemailDoneAt: found.voicemailDoneAt || null,
  };
}

// How far back a text or call row ties a customer to a phone when judging whether
// the phone is shared.
const SHARED_PHONE_LOOKBACK_DAYS = 365;

// The sms items whose phone is SHARED: some other customer (a different non-null
// customer id) is tied to one of the item's phone identities, by a live customers
// row with that phone, or by a text or call row on it carrying a customer id (or a
// thread of that customer). The schema lets different
// people share a phone, and the Messages reader judges a conversation by phone
// alone, so for a shared phone its verdict is not used (textAnswered).
async function sharedPhoneItems(conn, smsIdents, since) {
  const peers = unique(smsIdents.flatMap((i) => [...i.peers]));
  if (!peers.length) return new Set();
  const tied = new Map(); // peer -> Set(customer ids)
  const tie = (rows) => rows.forEach((r) => {
    if (!r.customer_id || !r.peer) return;
    if (!tied.has(r.peer)) tied.set(r.peer, new Set());
    tied.get(r.peer).add(String(r.customer_id));
  });
  const lookback = new Date(since.getTime() - SHARED_PHONE_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
  const onPeer = (sql) => `${phoneIdentitySql(sql)} = ANY(?)`;
  const logPeer = (alias) => `(CASE WHEN ${alias}.direction = 'inbound' THEN ${alias}.from_phone ELSE ${alias}.to_phone END)`;
  tie(await conn('customers').whereNull('deleted_at').whereRaw(onPeer('customers.phone'), [peers])
    .select('id as customer_id', conn.raw(`${phoneIdentitySql('customers.phone')} as peer`)));
  // Through the shared reservation filter (sms-log-general-reader-source-guard): a synthetic send placeholder
  // is not evidence that a customer is on the number.
  tie(await excludeUnresolvedSendReservations(conn('sms_log as sl'), 'sl').whereNotNull('sl.customer_id').where('sl.created_at', '>', lookback)
    .whereRaw(onPeer(logPeer('sl')), [peers])
    .distinct('sl.customer_id', conn.raw(`${phoneIdentitySql(logPeer('sl'))} as peer`)));
  tie(await conn('call_log as cl').whereNotNull('cl.customer_id').where('cl.created_at', '>', lookback).whereRaw(onPeer(logPeer('cl')), [peers])
    .distinct('cl.customer_id', conn.raw(`${phoneIdentitySql(logPeer('cl'))} as peer`)));
  tie(await conn('conversations as cv').whereNotNull('cv.customer_id').whereRaw(onPeer('cv.contact_phone'), [peers])
    .select('cv.customer_id', conn.raw(`${phoneIdentitySql('cv.contact_phone')} as peer`)));
  const shared = new Set();
  for (const ident of smsIdents) {
    const ids = new Set([...ident.peers].flatMap((peer) => [...(tied.get(peer) || [])]));
    // Known customer: shared when any other customer id is tied to the phone.
    // Unknown sender (tracking_text, customerId null): shared only when 2+ distinct
    // real customers share the phone, so a single converted customer stays unambiguous.
    const isShared = ident.customerId
      ? [...ids].some((id) => id !== ident.customerId)
      : ids.size > 1;
    if (isShared) shared.add(ident);
  }
  return shared;
}

// A person's reply to a customer on a SHARED phone, by customer id: the replies the
// Messages reader accepts as sent (sent or delivered), not only delivered ones, so
// a reply still on its way answers the customer it went to. Newest per customer / phone.
async function ownReplyRows(conn, { customerIds, peers, since }) {
  const { withoutProactiveDraft } = require('./call-commitments');
  const textPeer = phoneIdentitySql('os.to_phone');
  return whereIdentity(
    excludeUnresolvedSendReservations(conn('sms_log as os').where('os.direction', 'outbound'), 'os')
      .whereRaw(operatorReplySql('os')).whereIn('os.status', ['sent', 'delivered'])
      .modify(withoutProactiveDraft).where('os.created_at', '>', since),
    'os.customer_id', textPeer, customerIds, peers,
  ).select('os.customer_id', conn.raw(`${textPeer} as peer`)).max('os.created_at as at').groupByRaw('1, 2');
}

// What a person did, newest per customer / phone, after `since`: texts, calls
// they placed and spoke on, and calls in that a human answered.
async function personWitnesses(conn, { customerIds, peers, since, withAi }) {
  if (!customerIds.length && !peers.length) return { textRows: [], backRows: [], inRows: [], aiInRows: [] };
  const { withoutProactiveDraft } = require('./call-commitments');
  const textPeer = phoneIdentitySql('os.to_phone');
  const textRows = await whereIdentity(
    excludeUnresolvedSendReservations(conn('sms_log as os').where('os.direction', 'outbound'), 'os')
      .whereRaw(operatorReplySql('os')).whereRaw(smsDeliveredSql('os'))
      .modify(withoutProactiveDraft).where('os.created_at', '>', since),
    'os.customer_id', textPeer, customerIds, peers,
  ).select('os.customer_id', conn.raw(`${textPeer} as peer`)).max('os.created_at as at').groupByRaw('1, 2');
  // A call is judged by when it ENDED (the Messages reader's definition,
  // callEndedAtSql): a row inserted after the call was over (recovered or
  // status-callback rows) says nothing about when it happened, so without
  // Twilio's own end stamp it has no end and counts for nothing. The created_at
  // bound is only a prefilter for the index (no call runs a day).
  const { callEndedAtSql } = require('./sms-pending-conversations');
  const endedAt = callEndedAtSql('cl');
  const callQuery = (direction, peerColumn, atSql = endedAt) => {
    const peerSql = phoneIdentitySql(peerColumn);
    return whereIdentity(
      conn('call_log as cl').where('cl.direction', direction).where('cl.status', 'completed')
        .modify((q) => whereNotSandboxCall(q, 'cl.source'))
        .where('cl.created_at', '>', new Date(since.getTime() - DAY_MS))
        .whereRaw(`${atSql} > ?`, [since]),
      'cl.customer_id', peerSql, customerIds, peers,
    ).select('cl.customer_id', conn.raw(`${peerSql} as peer`), conn.raw(`MAX(${atSql}) as at`)).groupByRaw('1, 2');
  };
  const backRows = await callQuery('outbound', 'cl.to_phone').whereRaw(personCallBackSql('cl'));
  // A call in that the star-key hold sent to voicemail (GATE_CALL_HOLD, call-hold.js): a person talked with the
  // caller only until the hold went to voicemail, so the call answers a bell only up to that moment. It never
  // answers the callback bell its own hold raised (call-hold-voicemail:<CallSid>, rung at the voicemail).
  const inRows = await callQuery('inbound', 'cl.from_phone', `COALESCE(${HOLD_VOICEMAIL_AT_SQL}, ${endedAt})`)
    .where('cl.answered_by', 'human');
  // A call in the AI answered (owner 2026-12-21): voicemail bells only (withAi), never another kind's witness, and
  // never a call that asked for a callback itself (the AI's provider-failure callback for that very call).
  const aiInRows = withAi ? await callQuery('inbound', 'cl.from_phone').where('cl.answered_by', 'ai_agent')
    .whereNull('cl.voicemail_callback_alerted_at') : [];
  return { textRows, backRows, inRows, aiInRows };
}

// The newest message a person wrote in each customer's portal thread after `since`: Map(customer id -> time).
async function portalMessagesSince(conn, customerIds, since) {
  if (!customerIds.length) return new Map();
  const rows = await personPortalMessages(conn).whereIn('pc.customer_id', customerIds).where('pm.created_at', '>', since)
    .groupBy('pc.customer_id').select('pc.customer_id').max('pm.created_at as at');
  return new Map(rows.map((r) => [String(r.customer_id), r.at]));
}

// A quote handed off to the customer after the event: the promise lane's own
// witness. One small query per item, only for the text, call and email bells and
// only while nothing cheaper has settled the item. An estimate sent only by email
// answers a text too (owner 2026-12-24); a texted one already did (estimate_sent).
async function quoteHandedOff(conn, ident, bundle) {
  const { item, customerId, since } = ident;
  if (!customerId || !['sms', 'voice', 'email'].includes(item.kind)) return false;
  // None of these settles a text by itself: a booking is no answer to it, and Messages may still show it waiting.
  const cheaper = item.kind === 'sms' ? [] : [bundle.textAt, bundle.backAt, bundle.inAt, bundle.visitAt];
  if (cheaper.some((at) => at && at.getTime() > since.getTime())) return false;
  const { handedOffWithin, whereEstimateCustomerOwnership } = require('./call-commitments');
  return !!(await whereEstimateCustomerOwnership(handedOffWithin(conn('estimates'), since), customerId).first('estimates.id'));
}

// The customer's own visit moved after an event, on the same Eastern day: a technician pressed En route, arrived or
// completed it (owner 2026-12-27: "they can ask, hey, how long do you get here? We can press en route, and then that
// could count"). The missed-call bell's own rule (missed-call-bell.js VISIT_UNDERWAY_SQL) for a batch, by customer id
// only, and never a visit in a status that never ran (cancelled, no-show, skipped): that bell stays. Voicemail,
// "called back, we still owe" and the one-hour follow-up list read it.
// Items: { id, customerId, anchor }; answers Map(item id -> the first such time).
const VISIT_MOVED_COLUMNS = ['en_route_at', 'arrived_at', 'completed_at'];
async function visitsMovedAfter(conn, items) {
  const moved = new Map();
  const owners = items.filter((i) => i.customerId && i.anchor);
  if (!owners.length) return moved;
  const since = new Date(Math.min(...owners.map((i) => i.anchor.getTime())));
  const rows = await conn('scheduled_services').whereIn('customer_id', unique(owners.map((i) => String(i.customerId))))
    .where((w) => VISIT_MOVED_COLUMNS.forEach((col) => w.orWhere(col, '>', since)))
    .where((w) => w.whereNull('status').orWhereNotIn('status', VISIT_NEVER_RAN_STATUSES))
    .select('customer_id', ...VISIT_MOVED_COLUMNS);
  for (const { id, customerId, anchor } of owners) {
    const times = rows.filter((r) => String(r.customer_id) === String(customerId))
      .flatMap((r) => VISIT_MOVED_COLUMNS.map((col) => asDate(r[col])))
      .filter((at) => at && at > anchor && etDateString(at) === etDateString(anchor));
    if (times.length) moved.set(id, new Date(Math.min(...times)));
  }
  return moved;
}

// The visits that ran (completed_at set, a status that is not one that never ran) for these
// items' customers, completed after the earliest anchor: one query for the batch.
async function completedVisitRows(conn, withCustomer) {
  const since = new Date(Math.min(...withCustomer.map((i) => i.anchor.getTime())));
  return conn('scheduled_services as ss')
    .whereIn('ss.customer_id', unique(withCustomer.map((i) => i.customerId)))
    .whereNotNull('ss.completed_at').where('ss.completed_at', '>', since)
    .where((w) => w.whereNull('ss.status').orWhereNotIn('ss.status', VISIT_NEVER_RAN_STATUSES))
    .select('ss.customer_id', 'ss.completed_at');
}

// A visit done after a bell (the text_note_checked class): the customer's own visit (by customer
// id only) that completed after the bell, in a status that ran, on ANY Eastern day (no same-day
// rule: the text note is about the property, and the next visit may be days away). The same
// statuses as visitsMovedAfter, read-only. Items are { id, customerId, bellAt }; answers
// Map(notification id -> the earliest such completed_at). One query for the batch; an item with
// no customer id or no bell time has none.
async function visitsCompletedAfterBell(conn, items) {
  const done = new Map();
  const idents = items
    .map((item) => ({ item, customerId: item.customerId ? String(item.customerId) : null, anchor: asDate(item.bellAt) }))
    .filter((i) => i.customerId && i.anchor);
  if (!idents.length) return done;
  const rows = await completedVisitRows(conn, idents);
  for (const ident of idents) {
    const times = rows.filter((row) => String(row.customer_id) === ident.customerId).map((row) => asDate(row.completed_at)).filter((at) => at > ident.anchor);
    if (times.length) done.set(String(ident.item.id), new Date(Math.min(...times)));
  }
  return done;
}

// Delivered intake SMS rows for customers who self-booked via inspection_link,
// so the bell witness enforces the same conversation-tied check as Messages.
async function loadDeliveredIntakeSms(conn, visits, smsIdents, from, to) {
  const selfBookedCustomers = unique(
    visits.filter((v) => !staffActionDef.STAFF_VISIT_SOURCE_ACTIONS.includes(v.source_action)).map((v) => String(v.customer_id)),
  );
  if (!selfBookedCustomers.length) return [];
  const convPeers = unique(smsIdents.map((i) => i.primaryConv?.peer).filter(Boolean));
  const lookbackMs = staffActionDef.ASSESSMENT_INTAKE_LOOKBACK_DAYS * DAY_MS;
  const rows = await excludeUnresolvedSendReservations(
    conn('sms_log as intake_sms').where('intake_sms.direction', 'outbound'),
    'intake_sms',
  )
    .where((w) => {
      w.whereIn('intake_sms.customer_id', selfBookedCustomers);
      if (convPeers.length) w.orWhere((n) => n.whereNull('intake_sms.customer_id').whereRaw(`${phoneIdentitySql('intake_sms.to_phone')} = ANY(?)`, [convPeers]));
    })
    .whereIn('intake_sms.message_type', staffActionDef.ASSESSMENT_INTAKE_SMS_TYPES)
    .whereRaw(smsDeliveredSql('intake_sms'))
    .where('intake_sms.created_at', '>=', new Date(from.getTime() - lookbackMs))
    .where('intake_sms.created_at', '<=', to)
    .select('intake_sms.customer_id', 'intake_sms.to_phone', 'intake_sms.from_phone', 'intake_sms.created_at');
  return (rows || []).map((r) => ({
    customerId: r.customer_id ? String(r.customer_id) : null,
    at: asDate(r.created_at),
    peer: phoneIdentityKey(r.to_phone),
    endpoint: phoneIdentityKey(r.from_phone),
  }));
}

function hasMatchingConvIntake(intakes, ident, atMs) {
  const conv = ident.primaryConv;
  const convMs = conv.at.getTime();
  const maxMs = convMs + staffActionDef.STAFF_ACTION_WINDOW_HOURS * 60 * 60 * 1000;
  if (atMs <= convMs || atMs > maxMs) return false;
  const lookbackFloor = atMs - staffActionDef.ASSESSMENT_INTAKE_LOOKBACK_DAYS * DAY_MS;
  return intakes.some((m) => m.at
    && (!m.customerId || m.customerId === ident.customerId)
    && m.at.getTime() <= convMs
    && m.at.getTime() >= lookbackFloor
    && m.at.getTime() <= atMs
    && m.peer === conv.peer
    && m.endpoint === conv.endpoint);
}

function actionMatchesIdent(row, ident, intakeRows) {
  const at = asDate(row.at);
  const start = ident.anchor.getTime();
  const end = start + staffActionDef.STAFF_ACTION_WINDOW_HOURS * 60 * 60 * 1000;
  if (String(row.customer_id) !== ident.customerId || !at || at.getTime() <= ident.since.getTime() || at.getTime() > end) return null;
  if (row.kind !== staffActionDef.KIND_VISIT || staffActionDef.STAFF_VISIT_SOURCE_ACTIONS.includes(row.source_action)) return at;
  const conv = ident.primaryConv;
  if (!conv?.peer || !conv?.endpoint || !conv?.at) return null;
  return hasMatchingConvIntake(intakeRows, ident, at.getTime()) ? at : null;
}

// The earliest staff action (sms-staff-action-answers.js) after each sms item's text and
// within 24 hours of it, by notification id: { at, kind }. By customer id only, so an item
// with no customer id has none. One query per kind for the whole batch.
async function staffActionsAfterTexts(conn, smsIdents) {
  const found = new Map();
  const withCustomer = smsIdents.filter((i) => i.customerId);
  if (!withCustomer.length) return found;
  const customerIds = unique(withCustomer.map((i) => i.customerId));
  const from = new Date(Math.min(...withCustomer.map((i) => i.anchor.getTime())));
  const to = new Date(Math.max(...withCustomer.map((i) => i.anchor.getTime())) + staffActionDef.STAFF_ACTION_WINDOW_HOURS * 60 * 60 * 1000);
  const visits = await staffActionDef.visitFilter(conn('scheduled_services as ss')
    .whereIn('ss.customer_id', customerIds).where('ss.created_at', '>', from).where('ss.created_at', '<=', to))
    .select('ss.customer_id', 'ss.created_at as at', 'ss.source_action');
  const intakeRows = await loadDeliveredIntakeSms(conn, visits, withCustomer, from, to);
  const payments = await staffActionDef.paymentFilter(conn('invoices as inv')
    .whereIn('inv.customer_id', customerIds).where('inv.payment_recorded_at', '>', from).where('inv.payment_recorded_at', '<=', to))
    .select('inv.customer_id', 'inv.payment_recorded_at as at');
  const moves = await staffActionDef.moveFilter(conn('reschedule_log as rl')
    .whereIn('rl.customer_id', customerIds).where('rl.created_at', '>', from).where('rl.created_at', '<=', to))
    .select('rl.customer_id', 'rl.created_at as at');
  const rows = [
    ...visits.map((r) => ({ ...r, kind: staffActionDef.KIND_VISIT })),
    ...moves.map((r) => ({ ...r, kind: staffActionDef.KIND_MOVE })),
    ...payments.map((r) => ({ ...r, kind: staffActionDef.KIND_PAYMENT })),
  ];
  for (const ident of withCustomer) {
    let best = null;
    for (const row of rows) {
      const at = actionMatchesIdent(row, ident, intakeRows);
      if (at && (!best || at.getTime() < best.at.getTime())) best = { at, kind: row.kind };
    }
    if (best) found.set(String(ident.item.id), best);
  }
  return found;
}

// The bundle's staff-action fields: the earliest action found for the item, else both null.
function staffActionFields(found, item) {
  const action = found.get(String(item.id));
  return { staffActionAt: action ? action.at : null, staffActionKind: action ? action.kind : null };
}

// True when a Gmail SENT row actually addressed the inbound external sender (or
// non-internal reply_to), preventing internal forwards or attacker-set internal
// Reply-To headers from closing unanswered unlinked bells.
function sentReachesInboundSender(sentRow, inboundEmail) {
  const { isInternalEmailRecipient } = require('../utils/internal-email-recipients');
  const targets = new Set([
    ...extractEmailAddresses(inboundEmail?.from_address || ''),
    ...extractEmailAddresses(inboundEmail?.reply_to || ''),
  ].filter((addr) => !isInternalEmailRecipient(addr)));
  if (!targets.size) return false;
  const recipients = [
    ...extractEmailAddresses(sentRow.to_address || ''),
    ...extractEmailAddresses(sentRow.cc_address || ''),
    ...extractEmailAddresses(sentRow.bcc_address || ''),
  ];
  return recipients.some((addr) => targets.has(addr));
}

async function loadAutoSentGmailIds(conn, threadIds) {
  if (!threadIds.length) return new Set();
  const rows = await conn('emails').whereIn('gmail_thread_id', threadIds)
    .whereRaw("draft_gmail_id LIKE 'auto_sent:%'").select('draft_gmail_id');
  return new Set((rows || []).map((r) => String(r?.draft_gmail_id || '').slice('auto_sent:'.length).trim()).filter(Boolean));
}

// An email a person answered: a Gmail SENT row in its thread (linked to the
// customer when known, or addressed to the inbound sender/reply_to for unlinked
// inbound_email bells such as service contacts, open leads, and complaints).
async function attachEmailReplies(conn, idents, bundles) {
  const emailIdents = idents.filter((i) => i.item.kind === 'email' && i.email?.gmail_thread_id);
  if (!emailIdents.length) return;
  const threadIds = unique(emailIdents.map((i) => i.email.gmail_thread_id));
  const sent = await conn('emails as er').whereRaw(personSentFilter('er'))
    .whereIn('er.gmail_thread_id', threadIds)
    .select('er.id', 'er.gmail_id', 'er.gmail_thread_id', 'er.to_address', 'er.cc_address', 'er.bcc_address', 'er.received_at');
  const unlinkedThreadIds = unique(emailIdents.filter((i) => !i.customerId).map((i) => i.email.gmail_thread_id));
  const autoSentIds = await loadAutoSentGmailIds(conn, unlinkedThreadIds);
  for (const row of sent) {
    const at = asDate(row.received_at);
    const owners = emailIdents.filter((i) => i.email.gmail_thread_id === row.gmail_thread_id && at && at.getTime() > i.anchor.getTime());
    if (!owners.length) continue;
    const isAutoSent = Boolean(row.gmail_id) && autoSentIds.has(String(row.gmail_id));
    if (!isAutoSent) {
      for (const owner of owners.filter((o) => !o.customerId && sentReachesInboundSender(row, o.email))) {
        const bundle = bundles.get(String(owner.item.id));
        bundle.replyAt = later(bundle.replyAt, at);
      }
    }
    const linkedOwners = owners.filter((o) => o.customerId);
    if (!linkedOwners.length) continue;
    const { customerId: linked } = await emailCustomerLink(conn, row);
    for (const owner of linkedOwners.filter((o) => String(linked) === o.customerId)) {
      const bundle = bundles.get(String(owner.item.id));
      bundle.replyAt = later(bundle.replyAt, at);
    }
  }
}

// The newest email a person sent each item's customer (or a lead with no customer) after its anchor, in any thread:
// Map(item id -> time). Items: { id, customerId, email (a lead's own address, used only with no customerId), anchor }.
// A Gmail SENT row counts when a recipient is the item's address and emailCustomerLink names the same customer; for a
// lead with no customer, when it names no customer at all. A reply the lead agent sent by itself is not a person's.
// `emailIds` is filled with the id of the email behind each time.
// Bounded: only rows after the earliest anchor whose To/Cc/Bcc text holds one of the addresses are read.
async function personEmailsAfter(conn, items, emailIds = new Map()) {
  const found = new Map();
  const customerIds = unique(items.map((i) => i.customerId));
  const people = customerIds.length ? await conn('customers').whereIn('id', customerIds).whereNull('deleted_at').whereNotNull('email')
    .select('id', 'email') : [];
  const fileEmail = new Map(people.map((p) => [String(p.id), p.email]));
  const owners = items
    .map((i) => ({ ...i, addresses: extractEmailAddresses(i.customerId ? fileEmail.get(i.customerId) : i.email) }))
    .filter((o) => o.addresses.length);
  if (!owners.length) return found;
  const since = new Date(Math.min(...owners.map((o) => o.anchor.getTime())));
  const recipientText = "LOWER(CONCAT_WS(',', er.to_address, er.cc_address, er.bcc_address))";
  const sent = await conn('emails as er').whereRaw(personSentFilter('er')).where('er.received_at', '>', since)
    .whereRaw(`EXISTS (SELECT 1 FROM unnest(?::text[]) AS a(addr) WHERE strpos(${recipientText}, a.addr) > 0)`, [unique(owners.flatMap((o) => o.addresses))])
    .select('er.id', 'er.gmail_id', 'er.gmail_thread_id', 'er.to_address', 'er.cc_address', 'er.bcc_address', 'er.received_at');
  const autoSent = await loadAutoSentGmailIds(conn, unique(sent.map((row) => row.gmail_thread_id)));
  for (const row of sent.filter((r) => !autoSent.has(String(r.gmail_id)))) {
    const at = asDate(row.received_at);
    const recipients = new Set(extractEmailAddresses([row.to_address, row.cc_address, row.bcc_address].filter(Boolean).join(',')));
    const named = owners.filter((o) => at && at.getTime() > o.anchor.getTime() && o.addresses.some((a) => recipients.has(a)));
    if (!named.length) continue;
    const link = await emailCustomerLink(conn, row);
    const reaches = (o) => (o.customerId ? String(link.customerId) === o.customerId : link.namesNoCustomer);
    for (const owner of named.filter(reaches)) {
      const newest = later(found.get(owner.id), at);
      if (newest === at) emailIds.set(owner.id, row.id);
      found.set(owner.id, newest);
    }
  }
  return found;
}

// Any email a person sent answers these kinds. An `email` item keeps its own thread rule (attachEmailReplies).
const EMAIL_ANSWERED_KINDS = new Set(['sms', 'voice', 'lead', 'customer']);
async function attachPersonEmails(conn, idents, bundles) {
  const items = idents.filter((i) => EMAIL_ANSWERED_KINDS.has(i.item.kind))
    .map((i) => ({ id: String(i.item.id), customerId: i.customerId, email: i.item.refs.email, anchor: i.anchor }));
  for (const [id, at] of await personEmailsAfter(conn, items)) {
    const bundle = bundles.get(id);
    bundle.replyAt = later(bundle.replyAt, at);
  }
}

// How far before the alert's newest text an unanswered question of theirs still counts.
const EARLIER_ASK_MS = 48 * 3600000;

/**
 * @param {Array<{id, kind: 'sms'|'voice'|'email'|'lead'|'customer', bellAt: Date|null, refs: object}>} items
 *   refs by kind: sms {sid, customerId}; voice {callLogId, customerId, phone};
 *   email {emailId, customerId}; lead {customerId, phone, email}; customer {customerId, phone?} (anchor = bellAt;
 *   phone only for a visitor with no customer id). keptAt (any kind): when a person last put the bell back, if ever.
 * @param {{conn, bookedVisits: (customerIds: string[]) => Promise<Map>}} deps
 * @returns {Promise<Map<string, object>>} notification id -> bundle
 *   { anchor, shared (sms), pending (sms), textAt, portalAt (a person's message in the customer's portal), backAt, inAt, aiInAt (voice: a call in the AI answered),
 *     voicemailDoneAt (voice: Mark done in the Voicemail tab), visitAt, quote, replyAt,
 *     visitMovedAt (voice, or refs.visitMoves: visitsMovedAfter),
 *     staffActionAt, staffActionKind (sms) };
 *   an item whose subject cannot be identified is absent (never judged).
 */
async function loadContactBundles(items, { conn, bookedVisits }) {
  const bundles = new Map();
  if (!items.length) return bundles;

  const byIds = async (table, ids, columns) => new Map((ids.length ? await conn(table).whereIn('id', ids).select(...columns) : []).map((r) => [String(r.id), r]));
  const lookups = {
    texts: await resolveTexts(conn, unique(items.filter((i) => i.kind === 'sms').flatMap((i) => [i.refs.sid, ...(i.refs.extraSids || [])]))),
    calls: await byIds('call_log', unique(items.filter((i) => i.kind === 'voice').flatMap((i) => [i.refs.callLogId, i.refs.holdCallLogId])), ['id', 'created_at', 'customer_id', 'from_phone', 'direction', 'metadata', 'duration_seconds', 'recording_duration_seconds', 'voicemail_done_at', 'voicemail_reopened_at']),
    emails: await byIds('emails', unique(items.filter((i) => i.kind === 'email').map((i) => i.refs.emailId)), ['id', 'gmail_thread_id', 'received_at', 'customer_id', 'from_address', 'reply_to']),
  };
  const idents = items.map((item) => identify(item, lookups)).filter(Boolean);
  if (!idents.length) return bundles;

  // A known customer's own phone also names them (a text or call that carries no customer id). Not for an exclusive
  // item: only the lead's own phone, as the caller passed it, speaks for it.
  const customerIds = unique(idents.map((i) => i.customerId));
  if (customerIds.length) {
    const owners = await conn('customers').whereIn('id', customerIds).whereNull('deleted_at').select('id', 'phone');
    for (const owner of owners) {
      const peer = phoneIdentityKey(owner.phone);
      if (peer) idents.filter((i) => i.customerId === String(owner.id) && !i.exclusive).forEach((i) => i.peers.add(peer));
    }
  }
  const peers = unique(idents.flatMap((i) => [...i.peers]));
  const since = new Date(Math.min(...idents.map((i) => i.anchor.getTime())));

  // The Messages reader's own list of texts still waiting for a reply.
  let pendingPeers = new Set();
  const smsIdents = idents.filter((i) => i.item.kind === 'sms');
  if (smsIdents.length) {
    const { loadPendingSmsConversations } = require('./sms-pending-conversations');
    const sinceSms = new Date(Math.min(...smsIdents.map((i) => (i.pendingAt || i.anchor).getTime())) - 1000);
    const waiting = { includeLegacyOnly: true, since: sinceSms.toISOString() };
    pendingPeers = await require('./sms-closed-thread').peersStillWaiting(await loadPendingSmsConversations(waiting),
      (everyTextOf) => loadPendingSmsConversations({ ...waiting, since: new Date(sinceSms.getTime() - EARLIER_ASK_MS).toISOString(), everyTextOf }));
  }

  const withAi = idents.some((i) => i.item.kind === 'voice');
  const { textRows, backRows, inRows, aiInRows } = await personWitnesses(conn, { customerIds, peers, since, withAi });
  const shared = smsIdents.length ? await sharedPhoneItems(conn, smsIdents, since) : new Set();
  const replyRows = shared.size ? await ownReplyRows(conn, { customerIds, peers, since }) : [];
  const portalAt = await portalMessagesSince(conn, customerIds, since);
  const visits = await bookedVisits(customerIds);
  // Voicemails, and an item whose class counts it (refs.visitMoves: the "called back, we still owe" bell).
  const movedVisits = await visitsMovedAfter(conn, idents.filter((i) => i.item.kind === 'voice' || i.item.refs.visitMoves)
    .map((i) => ({ id: String(i.item.id), customerId: i.customerId, anchor: i.since })));
  const staffActed = await staffActionsAfterTexts(conn, smsIdents);
  for (const ident of idents) {
    const { item, customerId } = ident;
    // A shared phone: this customer's own evidence by customer id only (ownMatch). An exclusive item: exclusiveMatch.
    const own = shared.has(ident);
    const matches = own ? ownMatch : (ident.exclusive ? exclusiveMatch : namesItem);
    const bundle = {
      anchor: ident.anchor,
      customerId,
      shared: item.kind === 'sms' ? own : null,
      pending: item.kind === 'sms' ? [...ident.peers].some((peer) => pendingPeers.has(peer)) : null,
      textAt: own ? latestFor(replyRows, ident, ownMatch) : latestFor(textRows, ident, matches),
      portalAt: asDate(portalAt.get(customerId)),
      backAt: latestFor(backRows, ident, matches),
      inAt: latestFor(inRows, ident, matches),
      aiInAt: latestFor(aiInRows, ident, matches),
      voicemailDoneAt: asDate(ident.voicemailDoneAt),
      visitAt: customerId ? asDate(visits.get(customerId)) : null,
      quote: false,
      replyAt: null,
      visitMovedAt: movedVisits.get(String(item.id)),
      ...staffActionFields(staffActed, item),
    };
    bundle.quote = await quoteHandedOff(conn, ident, bundle);
    bundles.set(String(item.id), bundle);
  }
  await attachEmailReplies(conn, idents, bundles);
  await attachPersonEmails(conn, idents, bundles);
  return bundles;
}

module.exports = { loadContactBundles, personEmailsAfter, visitsMovedAfter, loadAutoSentGmailIds, visitsCompletedAfterBell, HOLD_VOICEMAIL_AT_SQL, sharedPhoneItems };
