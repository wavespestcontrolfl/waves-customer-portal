/**
 * Communications -> Voicemail tab (owner 2026-12-21).
 *
 * The tab's count is the open voicemails callers left for Waves in the last
 * 30 days: inbound calls that reached voicemail, not marked Done, and not dead
 * air. Dead air mirrors CallLogTabV2's isDeadAirVm: an unknown caller (no
 * customer) whose voicemail is a transcriber sentinel, a rejected recording, or
 * a hang-up with no recording and no transcript after a 10-minute grace.
 * Outbound calls that reached the other party's voicemail are listed in the tab
 * but are not counted: nobody is waiting on Waves.
 *
 * Mark done / undo only stamp call_log.voicemail_done_at / _by. This module
 * never sends a text, email or call.
 */

const db = require('../models/db');

const WINDOW_DAYS = 30;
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

async function summary() {
  const row = await db('call_log')
    .where('direction', 'inbound')
    .modify(whereVoicemail)
    .whereNull('voicemail_done_at')
    .whereRaw(`created_at > now() - interval '${WINDOW_DAYS} days'`)
    .modify(whereNotDeadAir)
    .count('* as count')
    .first();
  return { count: Number(row?.count) || 0 };
}

// done=true stamps the voicemail Done; done=false reopens it. Returns null when
// the id is not a voicemail call.
async function setDone(callId, done, { technicianId }) {
  const [row] = await db('call_log')
    .where('id', callId)
    .modify(whereVoicemail)
    .update(done
      ? { voicemail_done_at: db.fn.now(), voicemail_done_by: technicianId || null }
      : { voicemail_done_at: null, voicemail_done_by: null })
    .returning(['id', 'voicemail_done_at', 'voicemail_done_by']);
  return row || null;
}

module.exports = { summary, setDone, WINDOW_DAYS };
