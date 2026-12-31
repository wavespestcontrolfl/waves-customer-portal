/**
 * Communications -> Voicemail tab (owner 2026-12-21).
 *
 * The tab's count is the open voicemails callers left for Waves in the last
 * 30 days: inbound calls that reached voicemail, not done, and not dead air.
 * Dead air mirrors CallLogTabV2's isDeadAirVm: an unknown caller (no
 * customer) whose voicemail is a transcriber sentinel, a rejected recording, or
 * a hang-up with no recording and no transcript after a 10-minute grace.
 * Outbound calls that reached the other party's voicemail are listed in the tab
 * but are not counted: nobody is waiting on Waves.
 *
 * Done is the 1-tap stamp (voicemail_done_at) or a return after the voicemail
 * (owner 2026-12-21): a staff call back that reached the person, a delivered
 * staff text, an email or portal message a person sent (staff-contact.js, as the
 * voicemail callback reminder reads them; owner 2026-12-28, "any form of communication"),
 * or the caller's later call a person or the AI answered. A return is read,
 * never stamped, so one from any screen counts. Reopen sets
 * voicemail_reopened_at: only a later return counts again.
 *
 * A missed call takes the same Done and the same returns, so Messages can list
 * every call still waiting in one place (?waiting=1, owner 2026-12-23).
 *
 * This module never sends a text, email or call.
 */

const db = require('../models/db');
const { personCallBackSql, operatorReplySql, smsDeliveredSql, personPortalMessages } = require('./staff-contact');
const { personSentFilter } = require('./email/email-customer-link');
const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');

const WINDOW_DAYS = 30;
const RETURNED_IDS_MAX = 200;
const DEAD_AIR_GRACE_MINUTES = 10;
const DEAD_AIR_TRANSCRIPTS = ['[NO SPEECH]', '[VOICEMAIL]'];
const DEAD_AIR_REJECTED_PREFIX = '[Recording had no usable speech';

function whereVoicemail(qb, t = '') {
  qb.where((q) => q.where(`${t}answered_by`, 'voicemail').orWhere(`${t}call_outcome`, 'voicemail'));
}

// Nobody answered and nothing was said, as the screens' isReallyMissed reads it (client callClassification.js).
function whereMissed(qb) {
  qb.where((q) => q.whereNull('answered_by').orWhere('answered_by', 'missed'))
    .whereRaw("COALESCE(call_outcome, '') NOT IN ('voicemail', 'ai_handled', 'ai_transferred')")
    .whereRaw("COALESCE(duration_seconds, 0) <= 5 AND COALESCE(transcription, '') = ''")
    .whereNull('recording_sid').whereNull('recording_url')
    // Still ringing is not missed yet; a row whose end never arrived counts once the grace is over.
    .whereRaw(`(COALESCE(status, '') NOT IN ('queued', 'initiated', 'ringing', 'in-progress')
      OR created_at < now() - interval '${DEAD_AIR_GRACE_MINUTES} minutes')`)
    .whereRaw("COALESCE(metadata->>'preconnect_screen', '') <> 'gated'");
}

// GET /ai/admin/calls (call_log as cl), apart from the Calls search and page:
// ?voicemail=1 is the Voicemail tab's own list, ?waiting=1 every call somebody still has to return,
// ?promised=1 every call with an open callback promise of ours.
function whereVoicemailList(qb, query) {
  if (query?.voicemail === '1') whereVoicemail(qb, 'cl.');
  if (query?.waiting === '1') qb.whereIn('cl.id', waitingCalls());
  if (query?.promised === '1') {
    qb.whereIn('cl.id', db('call_commitments').select('call_log_id').where({ status: 'open', party: 'waves', kind: 'callback' }));
  }
}

// Every test is null-safe: under NOT, one NULL would hide a real voicemail.
const TRANSCRIPT = "coalesce(btrim(transcription), '')";
function whereNotDeadAir(qb) {
  qb.whereNot((dead) => dead.whereNull('customer_id').andWhere((why) => why
    .whereRaw(`${TRANSCRIPT} = ANY(?)`, [DEAD_AIR_TRANSCRIPTS])
    .orWhereRaw(`${TRANSCRIPT} LIKE ?`, [`${DEAD_AIR_REJECTED_PREFIX}%`])
    .orWhere((hangUp) => hangUp
      .whereNull('recording_url')
      .whereRaw(`${TRANSCRIPT} = ''`)
      .whereRaw(`created_at < now() - interval '${DEAD_AIR_GRACE_MINUTES} minutes'`))));
}

// Row time `at` is after the voicemail was left, or reopened.
const sinceLeft = (at) => `${at} > COALESCE(call_log.voicemail_reopened_at, call_log.created_at)`;

// Row `t` is with the caller of the outer call_log voicemail (its `peer` phone),
// after the voicemail was left (or reopened): the same customer, or the same 10-digit phone.
const digits = (col) => `RIGHT(regexp_replace(COALESCE(${col}, ''), '[^0-9]', '', 'g'), 10)`;
function withCallerSince(q, t, peer = 'to_phone') {
  q.whereRaw(sinceLeft(`${t}.created_at`))
    .whereRaw(`(${t}.customer_id = call_log.customer_id
      OR (length(${digits('call_log.from_phone')}) = 10 AND ${digits(`${t}.${peer}`)} = ${digits('call_log.from_phone')}))`);
}

const calledBack = () => db('call_log as r')
  .where('r.direction', 'outbound')
  .modify((q) => whereNotSandboxCall(q, 'r.source'))
  .whereRaw(personCallBackSql('r'))
  .modify(withCallerSince, 'r');

const textedBack = () => db('sms_log as s')
  .where('s.direction', 'outbound')
  .whereRaw(operatorReplySql('s'))
  .whereRaw(smsDeliveredSql('s'))
  .modify((q) => excludeUnresolvedSendReservations(q, 's'))
  .modify(withCallerSince, 's');

// An email a person sent the caller's customer record: email-customer-link.js emailCustomerLink as SQL. Every
// recipient is known (Cc and Bcc were captured), the customer's own address is one of them, no other customer's is,
// and nobody else's mail is in the thread. Never one the lead agent sent by itself (auto_sent).
// Display names and comments go first ("a@b.com" <c@d.com> was sent to c@d.com only), as extractEmailAddresses reads a header.
const MAILBOXES = [String.raw`"(\\.|[^"\\])*"`, String.raw`\([^()]*\)`, '[^,;<>]*<'].reduce((sql, name) => `regexp_replace(${sql}, '${name}', '', 'g')`,
  "LOWER(CONCAT_WS(',', e.to_address, e.cc_address, e.bcc_address))");
const RECIPIENTS = `regexp_split_to_array(${MAILBOXES}, '[][[:space:],;:<>(){}"]+')`;
const emailedBack = () => db('emails as e')
  .joinRaw('JOIN customers ec ON ec.id = call_log.customer_id AND ec.deleted_at IS NULL')
  .whereRaw(sinceLeft('e.received_at'))
  .whereRaw(personSentFilter('e'))
  .whereNotNull('e.cc_address').whereNotNull('e.bcc_address')
  .whereRaw(`LOWER(TRIM(ec.email)) = ANY(${RECIPIENTS})`)
  .whereRaw(`NOT EXISTS (SELECT 1 FROM customers oc WHERE oc.deleted_at IS NULL AND oc.id <> ec.id AND LOWER(TRIM(oc.email)) = ANY(${RECIPIENTS}))`)
  .whereRaw(`NOT EXISTS (SELECT 1 FROM emails et WHERE et.gmail_thread_id = e.gmail_thread_id
    AND (et.customer_id <> ec.id OR et.draft_gmail_id = 'auto_sent:' || e.gmail_id))`);

const portalBack = () => personPortalMessages(db)
  .whereRaw('pc.customer_id = call_log.customer_id')
  .whereRaw(sinceLeft('pm.created_at'));

// Never a call that asked for a callback itself (voicemail_callback_alerted_at: the AI's provider-failure callback).
const answeredBy = (who, t) => () => db(`call_log as ${t}`)
  .where({ [`${t}.direction`]: 'inbound', [`${t}.status`]: 'completed', [`${t}.answered_by`]: who })
  .whereNull(`${t}.voicemail_callback_alerted_at`)
  .modify((q) => whereNotSandboxCall(q, `${t}.source`))
  .modify(withCallerSince, t, 'from_phone');

const RETURNS = [['call', calledBack, 'r'], ['text', textedBack, 's'],
  ['email', emailedBack, 'e', 'received_at'], ['portal', portalBack, 'pm'],
  ['answered', answeredBy('human', 'a'), 'a'], ['ai_answered', answeredBy('ai_agent', 'b'), 'b']];

// The caller of the outer call_log row has not been called back, written to or answered since.
function whereNotReturned(q) {
  RETURNS.forEach(([, query]) => q.whereNotExists(query().select(db.raw('1'))));
}

// A call somebody could still have to return: a voicemail with words in it, or a missed call.
function whereAsksForUs(qb) {
  qb.where('direction', 'inbound')
    .where((either) => either
      .where((left) => left.modify(whereVoicemail).modify(whereNotDeadAir))
      .orWhere((missed) => missed.modify(whereMissed)));
}

// Every call still waiting. A caller who tried again is one wait, not two: the later try stands for the earlier
// missed one, so Done on it settles both.
function waitingCalls() {
  return db('call_log').select('call_log.id')
    .modify((q) => whereNotSandboxCall(q, 'source'))
    .modify(whereAsksForUs)
    .whereNull('voicemail_done_at')
    .modify(whereNotReturned)
    .where((q) => q.modify(whereVoicemail).orWhereNotExists(db('call_log as again')
      .select(db.raw('1'))
      .modify((later) => whereNotSandboxCall(later, 'again.source'))
      .modify(whereAsksForUs)
      .whereRaw('again.created_at > call_log.created_at')
      .whereRaw(`length(${digits('call_log.from_phone')}) = 10 AND ${digits('again.from_phone')} = ${digits('call_log.from_phone')}`)));
}

// `only` narrows the query to the calls this login may open (services/tech-messages.js).
const everyCall = () => {};
async function summary(only = everyCall) {
  const row = await db('call_log')
    .modify(only)
    .where('direction', 'inbound')
    .modify((q) => whereNotSandboxCall(q, 'source'))
    .modify(whereVoicemail)
    .whereNull('voicemail_done_at')
    .whereRaw(`created_at > now() - interval '${WINDOW_DAYS} days'`)
    .modify(whereNotDeadAir)
    .modify(whereNotReturned)
    .count('* as count')
    .first();
  return { count: Number(row?.count) || 0 };
}

// The returns of the given open inbound voicemails: [{ id, via, at }], via
// 'call', 'text', 'email', 'portal', 'answered' or 'ai_answered', at the first return after the voicemail (or its reopen).
async function returned(ids, only = everyCall) {
  const wanted = [...new Set(ids)].slice(0, RETURNED_IDS_MAX);
  if (!wanted.length) return [];
  const rows = await db('call_log')
    .select('id', ...RETURNS.map(([via, query, t, at = 'created_at']) => query().min(`${t}.${at}`).as(via)))
    .modify(only)
    .whereIn('id', wanted)
    .where('direction', 'inbound')
    .modify(whereVoicemail)
    .whereNull('voicemail_done_at');
  return rows.map((r) => {
    const [first] = RETURNS.map(([via]) => ({ id: r.id, via, at: r[via] }))
      .filter((x) => x.at).sort((x, y) => new Date(x.at) - new Date(y.at));
    return first;
  }).filter(Boolean);
}

// done=true stamps the voicemail or missed call Done; done=false reopens it, so an earlier
// return no longer counts. Returns null for any other call.
async function setDone(callId, done, { technicianId, only = everyCall }) {
  const [row] = await db('call_log')
    .modify(only)
    .where('id', callId)
    .where((q) => q.modify(whereVoicemail).orWhere((missed) => missed.where('direction', 'inbound').modify(whereMissed)))
    .update(done
      ? { voicemail_done_at: db.fn.now(), voicemail_done_by: technicianId || null }
      : { voicemail_done_at: null, voicemail_done_by: null, voicemail_reopened_at: db.fn.now() })
    .returning(['id', 'voicemail_done_at', 'voicemail_done_by', 'voicemail_reopened_at']);
  return row || null;
}

module.exports = { summary, returned, setDone, whereMissed, whereVoicemail, whereVoicemailList, whereNotReturned, WINDOW_DAYS, RETURNED_IDS_MAX };
