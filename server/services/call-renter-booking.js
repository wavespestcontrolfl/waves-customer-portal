// Owner ruling 2026-12-24 (live miss: call 5ee5f03b). A renter who agreed a visit time with
// Waves staff on the call IS booked. The property manager's approval is settled from the site,
// by a note on the technician's job card, instead of holding the booking on
// caller_not_authorized. Every other third party keeps the hold.

const { landlordApprovalOpen } = require('./call-renter-approval');

const RENTER_VISIT_NOTE = 'Call the property manager from the site before starting: confirm approval, the price and who gets the bill.';

const NO_STAFF_ANSWERED_BY = new Set(['voicemail', 'missed', 'ai_agent']);

// A person on our side was on the line. Inbound rows say so ('human'); an outbound row is a
// call staff placed, and it carries a value only when nobody was reached.
function staffOnCall(call) {
  if (!call) return false;
  const answeredBy = String(call.answered_by || '').toLowerCase();
  if (String(call.direction || '').toLowerCase().startsWith('outbound')) {
    return !NO_STAFF_ANSWERED_BY.has(answeredBy) && String(call.call_outcome || '').toLowerCase() !== 'voicemail';
  }
  return answeredBy === 'human';
}

const SPOKEN_HOURS = ['twelve', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven'];

// "five", "5", "5:00", "5pm" for a 5 PM start; "noon" for 12 PM.
function statesHour(normalizedQuote, startAt) {
  const wall = require('./call-triage-flags').etWallClockOfConfirmedStart(startAt);
  if (!wall) return false;
  const hour = Number(wall.slice(11, 13));
  const named = { 0: '|midnight', 12: '|noon' }[hour] || '';
  return new RegExp(`\\b(?:(?:${hour % 12 || 12}|${SPOKEN_HOURS[hour % 12]})(?: ?00)?(?: ?[ap] ?m)?${named})\\b`).test(normalizedQuote);
}

// The agreement is in the recording, not only in the reading of it: the caller's acceptance and
// staff's side of the booking are each quoted word for word from that speaker's own turn, and one
// of the booking quotes says the hour that would be booked. A null agent_committed_booking is fine.
function agreementGrounded(extraction, transcript) {
  // Lazy: that module requires call-triage-flags, which requires this one.
  const { parseTurns, turnsHolding, normalize } = require('./call-reschedule-agreement').groundingTools;
  const turns = parseTurns(transcript);
  if (!turns) return false;
  const quoted = (Array.isArray(extraction.evidence) ? extraction.evidence : []).filter((e) => (
    ['agent', 'caller'].includes(e?.speaker) && turnsHolding(turns, e.quote, e.speaker).length > 0
  ));
  const booking = quoted.filter((e) => ['status', 'confirmed_start_at', 'agent_committed_booking'].some((k) => e.field_path === `/scheduling/${k}`));
  return quoted.some((e) => e.field_path === '/scheduling/caller_accepted_slot' && e.speaker === 'caller')
    && booking.some((e) => e.speaker === 'agent')
    && booking.some((e) => statesHour(normalize(e.quote), extraction.scheduling.confirmed_start_at));
}

// Staff agreeing to the time does not overrule a landlord who has not: a renter's hold stays put.
function renterApprovalOpen(extraction, transcript) {
  return extraction?.caller?.relationship_to_property === 'tenant' && landlordApprovalOpen(transcript);
}

// Pure: decides from the extraction and the call's own facts, no clock and no database.
function renterAgreedTimeWithStaff(extraction, opts = {}) {
  const sections = Object.fromEntries(Object.entries({ ...extraction }).filter(([, section]) => section));
  const { meta, caller, scheduling, property } = { meta: {}, caller: {}, scheduling: {}, property: {}, ...sections };
  return [
    caller.relationship_to_property === 'tenant',
    scheduling.status === 'confirmed',
    Boolean(scheduling.confirmed_start_at),
    scheduling.caller_accepted_slot === true,
    // Null is fine (the live miss had none); an explicit false is staff still checking.
    scheduling.agent_committed_booking !== false,
    scheduling.definite_commitment !== false,
    opts.staffOnCall === true,
    meta.is_voicemail !== true,
    property.property_type !== 'commercial',
    property.hoa_common_area_service !== true,
  ].every(Boolean) && !landlordApprovalOpen(opts.transcript) && agreementGrounded(extraction, opts.transcript);
}

const renterVisitNote = (renterBooking) => (renterBooking === true ? RENTER_VISIT_NOTE : null);

// The office's advisory card says why approval does not hold the call, ahead of the call summary.
// It is filed before the visit is written, so it promises neither the visit nor its note.
function renterCardExtraction(flag, routingResult, extraction) {
  if (flag !== 'caller_not_authorized' || routingResult?.renterBooking !== true) return extraction;
  const lead = "The renter agreed this time with staff, so the property manager's approval does not hold the booking. Once the visit is on the schedule, its notes tell the technician to call the property manager from the site before starting.";
  return { ...extraction, meta: { ...extraction.meta, call_summary: [lead, extraction.meta?.call_summary].filter(Boolean).join(' ') } };
}

// A visit that already exists for this call (a reprocess, or one staff booked by hand first)
// gets the same note, once. Never a finished visit or one another call booked, and written onto
// the notes as they are now, so an edit staff saved meanwhile is kept.
async function addRenterNoteToVisit(trx, row, { renterBooking = false, skip = false, callId = null } = {}) {
  // Lazy: this file loads with the pure routing rules, which take no database.
  const { TERMINAL_BOOKING_STATUSES } = require('./call-realtor-buyer');
  if (!renterBooking || skip || !row?.id || TERMINAL_BOOKING_STATUSES.has(String(row.status || ''))) return row;
  if (callId && row.source_call_log_id && String(row.source_call_log_id) !== String(callId)) return row;
  const [updated] = await trx('scheduled_services')
    .where({ id: row.id })
    .whereNotIn('status', [...TERMINAL_BOOKING_STATUSES])
    .whereRaw("position(? in COALESCE(notes, '')) = 0", [RENTER_VISIT_NOTE])
    .update({
      notes: trx.raw("CASE WHEN COALESCE(BTRIM(notes), '') = '' THEN ? ELSE ? || ' ' || notes END", [RENTER_VISIT_NOTE, RENTER_VISIT_NOTE]),
      updated_at: new Date(),
    })
    .returning('*');
  return updated || row;
}

module.exports = {
  RENTER_VISIT_NOTE, staffOnCall, renterApprovalOpen, renterAgreedTimeWithStaff, renterVisitNote, renterCardExtraction, addRenterNoteToVisit,
};
