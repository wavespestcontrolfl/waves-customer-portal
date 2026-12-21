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
 * Done is either the 1-tap stamp (call_log.voicemail_done_at) or a return the
 * caller got after the voicemail (owner 2026-12-21: "if you call someone back
 * or text back, this should be marked done"): a staff call back that reached
 * the person or a staff text that was delivered, by the same staff-contact.js
 * rules the voicemail callback reminder uses. A return is read, never stamped,
 * so a call or text from any screen counts. Reopen clears the stamp and sets
 * voicemail_reopened_at: only a return after it counts again.
 *
 * This module never sends a text, email or call.
 */

const db = require('../models/db');
const { personCallBackSql, operatorReplySql, smsDeliveredSql } = require('./staff-contact');
const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');

const WINDOW_DAYS = 30;
const RETURNED_IDS_MAX = 200;
const DEAD_AIR_GRACE_MINUTES = 10;
const DEAD_AIR_TRANSCRIPTS = ['[NO SPEECH]', '[VOICEMAIL]'];
const DEAD_AIR_REJECTED_PREFIX = '[Recording had no usable speech';

function whereVoicemail(qb) {
  qb.where((q) => q.where('answered_by', 'voicemail').orWhere('call_outcome', 'voicemail'));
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

// Outreach row `t` went to the caller of the outer call_log voicemail, after
// it was left (or reopened): the same customer, or the same 10-digit phone.
const digits = (col) => `RIGHT(regexp_replace(COALESCE(${col}, ''), '[^0-9]', '', 'g'), 10)`;
function toCallerSince(q, t) {
  q.whereRaw(`${t}.created_at > COALESCE(call_log.voicemail_reopened_at, call_log.created_at)`)
    .whereRaw(`(${t}.customer_id = call_log.customer_id
      OR (length(${digits('call_log.from_phone')}) = 10 AND ${digits(`${t}.to_phone`)} = ${digits('call_log.from_phone')}))`);
}

const calledBack = () => db('call_log as r')
  .where('r.direction', 'outbound')
  .whereRaw(personCallBackSql('r'))
  .modify(toCallerSince, 'r');

const textedBack = () => db('sms_log as s')
  .where('s.direction', 'outbound')
  .whereRaw(operatorReplySql('s'))
  .whereRaw(smsDeliveredSql('s'))
  .modify((q) => excludeUnresolvedSendReservations(q, 's'))
  .modify(toCallerSince, 's');

async function summary() {
  const row = await db('call_log')
    .where('direction', 'inbound')
    .modify(whereVoicemail)
    .whereNull('voicemail_done_at')
    .whereRaw(`created_at > now() - interval '${WINDOW_DAYS} days'`)
    .modify(whereNotDeadAir)
    .whereNotExists(calledBack().select(db.raw('1')))
    .whereNotExists(textedBack().select(db.raw('1')))
    .count('* as count')
    .first();
  return { count: Number(row?.count) || 0 };
}

// The returns of the given open inbound voicemails: [{ id, via, at }], via
// 'call' or 'text', at the first return after the voicemail (or its reopen).
async function returned(ids) {
  const wanted = [...new Set(ids)].slice(0, RETURNED_IDS_MAX);
  if (!wanted.length) return [];
  const rows = await db('call_log')
    .select('id',
      calledBack().min('r.created_at').as('called_at'),
      textedBack().min('s.created_at').as('texted_at'))
    .whereIn('id', wanted)
    .where('direction', 'inbound')
    .modify(whereVoicemail)
    .whereNull('voicemail_done_at');
  return rows.filter((r) => r.called_at || r.texted_at).map((r) => {
    const via = !r.texted_at || (r.called_at && r.called_at <= r.texted_at) ? 'call' : 'text';
    return { id: r.id, via, at: via === 'call' ? r.called_at : r.texted_at };
  });
}

// done=true stamps the voicemail Done; done=false reopens it, so an earlier
// return no longer counts. Returns null when the id is not a voicemail call.
async function setDone(callId, done, { technicianId }) {
  const [row] = await db('call_log')
    .where('id', callId)
    .modify(whereVoicemail)
    .update(done
      ? { voicemail_done_at: db.fn.now(), voicemail_done_by: technicianId || null }
      : { voicemail_done_at: null, voicemail_done_by: null, voicemail_reopened_at: db.fn.now() })
    .returning(['id', 'voicemail_done_at', 'voicemail_done_by']);
  return row || null;
}

module.exports = { summary, returned, setDone, WINDOW_DAYS, RETURNED_IDS_MAX };
