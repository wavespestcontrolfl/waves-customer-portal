/**
 * Missed calls and voicemails on a technician's own Waves number (owner 2026-12-21: a technician
 * sees these for their own number, and no others; every other call stays with the office).
 *
 * A row is an inbound call to that number which nobody answered: not the technician, not the
 * office list that rings next, not the AI. It leaves the list once someone returns it or marks the
 * voicemail Done. No transcript, summary or other call words are read here (owner 2026-11-04, D1 A);
 * the only audio is the voicemail. The caller is named only when the customer is on the
 * technician's own route, as on the text card; anyone else shows as a phone number.
 */
const db = require('../models/db');
const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');
const { whereVoicemail, whereNotReturned } = require('./voicemail-inbox');
const { technicianServicesCustomer } = require('./technician-visit-scope');
const { displayPhone } = require('./tech-line');

const WINDOW_DAYS = 14;
const MAX_CALLS = 20;
const UNANSWERED_STATUSES = ['no-answer', 'busy', 'canceled'];

// The "voicemail" labels are not proof: the recording processor also puts them on an answered call (a rejected
// transcript, or the model's reading). A recording is a voicemail only when the voicemail recorder made it
// (metadata.voicemail_recording_sid, routes/twilio-voice-webhook.js /voicemail-complete). A call a person
// accepted is never one. Everything here starts when the technician was given the number: it can have had another holder.
const FROM_RECORDER = "call_log.recording_sid = call_log.metadata->>'voicemail_recording_sid'";
const ACCEPTED = "COALESCE(call_log.metadata->'forward_acceptance'->>'accepted', '') = 'true'";
function ownMissedCalls(technicianId, lineNumber) {
  return db('call_log')
    .where({ 'call_log.direction': 'inbound', 'call_log.to_phone': lineNumber })
    .modify((q) => whereNotSandboxCall(q, 'call_log.source'))
    .whereRaw(`call_log.created_at > now() - interval '${WINDOW_DAYS} days'`)
    .whereRaw('call_log.created_at >= (SELECT t.twilio_number_assigned_at FROM technicians t WHERE t.id = ? AND t.twilio_number = ?)', [technicianId, lineNumber])
    .whereRaw(`NOT (${ACCEPTED})`)
    .whereRaw("COALESCE(call_log.call_outcome, '') NOT IN ('ai_handled', 'ai_transferred')")
    .where((q) => q
      .where((vm) => vm.where((label) => whereVoicemail(label, 'call_log.'))
        .where((made) => made.whereNull('call_log.recording_url').orWhereRaw(FROM_RECORDER)))
      .orWhere('call_log.answered_by', 'missed')
      .orWhere((none) => none.whereNull('call_log.answered_by').whereIn('call_log.status', UNANSWERED_STATUSES)))
    .whereNull('call_log.voicemail_done_at')
    .modify(whereNotReturned);
}

// The calls of an ownMissedCalls query, newest first, each caller named only when the customer is on this technician's route.
async function namedCalls(req, calls) {
  const rows = await calls
    .leftJoin('customers as c', (j) => j.on('c.id', 'call_log.customer_id').andOnNull('c.deleted_at'))
    .orderBy('call_log.created_at', 'desc')
    .limit(MAX_CALLS)
    .select('call_log.id', 'call_log.created_at', 'call_log.from_phone', 'call_log.recording_duration_seconds',
      db.raw(`(call_log.recording_url IS NOT NULL AND ${FROM_RECORDER}) AS has_voicemail`), 'c.id as customer_id', 'c.first_name', 'c.last_name');
  const ids = [...new Set(rows.map((r) => r.customer_id).filter(Boolean))];
  const own = new Set();
  for (const id of ids) if (await technicianServicesCustomer(req, id)) own.add(id);
  return rows.map((r) => ({
    id: r.id,
    at: r.created_at,
    customerId: own.has(r.customer_id) ? r.customer_id : null,
    caller: (own.has(r.customer_id) && [r.first_name, r.last_name].filter(Boolean).join(' ').trim()) || (r.from_phone && displayPhone(r.from_phone)) || 'Unknown number',
    voicemail: r.has_voicemail ? { seconds: Number(r.recording_duration_seconds) || null } : null,
  }));
}

const listOwnMissedCalls = (req, lineNumber) => namedCalls(req, ownMissedCalls(req.technicianId, lineNumber));

// The recording address of one voicemail on that number, or null: never an answered call's recording.
async function ownVoicemailUrl(req, lineNumber, callId) {
  const row = await ownMissedCalls(req.technicianId, lineNumber).where('call_log.id', callId)
    .whereRaw(FROM_RECORDER).first('call_log.recording_url');
  return row?.recording_url || null;
}

module.exports = { listOwnMissedCalls, ownVoicemailUrl, ownMissedCalls, namedCalls, FROM_RECORDER };
