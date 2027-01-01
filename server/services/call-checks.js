// Calls with an open check the office answers on the call itself (owner 2027-01-01, Triage retiring).
// Left out: the cards the owner decides in Agents, Waiting, and a promise card whose promise is open in Promises.
const db = require('../models/db');
const { staleAiRowSql } = require('./call-commitments');

const OPEN = ['open', 'in_progress'];
const IN_WAITING = ['call_prepay_choice', 'call_phone_yes', 'do_not_contact_requested', 'cancellation_request', 'prior_complaint_unresolved'];
// Each card and the open promise of ours that says the same thing.
const VISIT = ['schedule_visit', 'send_appointment_confirmation'];
const IN_PROMISES = { quote_promised: ['send_estimate'], not_confirmed: VISIT, time_ambiguous: VISIT };

const openChecks = (card) => card.from('triage_items as t')
    .whereIn('t.status', OPEN).whereNotIn('t.reason_code', IN_WAITING)
    .whereRaw("t.payload->'cancel_proposal' IS NULL AND t.payload->'reschedule_proposal' IS NULL")
    .whereNotExists((p) => p.select(db.raw('1')).from('call_commitments as cc')
      .whereRaw('cc.call_log_id = t.call_log_id').where({ 'cc.status': 'open', 'cc.party': 'waves' })
      .whereRaw(`NOT ${staleAiRowSql('cc')}`) // Promises leaves these out too
      .where((same) => Object.entries(IN_PROMISES).forEach(([reason, kinds]) => same
        .orWhere((one) => one.where('t.reason_code', reason).whereIn('cc.kind', kinds)))));

// GET /ai/admin/calls?checks=1 (call_log as cl): the Check filter's own list.
function whereCallChecks(qb, query) {
  if (query?.checks === '1') qb.whereExists((card) => openChecks(card).select(db.raw('1')).whereRaw('t.call_log_id = cl.id'));
}

// What a closed row in the Check list uses. Opening the call reads the rest by its id, so the words of the call, its
// notes and its summaries stay out of the list.
const ROW = ['id', 'customer_id', 'direction', 'from_phone', 'to_phone', 'twilio_call_sid', 'duration_seconds', 'answered_by',
  'call_outcome', 'recording_url', 'recording_sid', 'processing_status', 'created_at', 'caller_city', 'caller_state'];
const METADATA = ['customerPhone', 'leadPhone', 'lead_phone', 'customerNumber', 'customer_number', 'phone', 'bridgeCallerId', 'preconnect_screen'];

// GET /ai/admin/calls: the call_log columns to read. A row needs only to know there is a transcript: its first letter.
const callColumns = (query) => (query?.checks !== '1' ? ['cl.*']
  : [...ROW, 'processing_token', 'metadata', 'ai_extraction'].map((column) => `cl.${column}`).concat(db.raw('LEFT(cl.transcription, 1) AS transcription')));

const pick = (value, keys) => Object.fromEntries(keys.filter((key) => value?.[key] != null).map((key) => [key, value[key]]));
function checkRow(call) {
  let heard = null;
  try { heard = JSON.parse(call.ai_extraction); } catch { /* no name heard */ }
  return {
    ...pick(call, [...ROW, 'transcription', 'first_name', 'last_name', 'customer_phone', 'partner_name', 'profile_closed']),
    metadata: pick(call.metadata, METADATA), ai_extraction: pick(heard, ['first_name', 'last_name']),
  };
}

/** What each listed call still needs, for its row: one read for the whole list. */
async function withChecks(calls, query, conn = db) {
  if (query?.checks !== '1' || !calls.length) return calls;
  const cards = await openChecks(conn.queryBuilder()).whereIn('t.call_log_id', calls.map((call) => call.id))
    .orderByRaw("(t.severity = 'blocking') DESC, t.created_at").select('t.call_log_id', 't.reason_code');
  return calls.map((call) => ({ ...checkRow(call), checks: [...new Set(cards.filter((card) => card.call_log_id === call.id).map((card) => card.reason_code))] }));
}

module.exports = { callColumns, whereCallChecks, withChecks };
