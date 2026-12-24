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

const COMMITMENT = '/scheduling/agent_committed_booking';
const BOOKING_FIELDS = ['/scheduling/status', '/scheduling/confirmed_start_at', COMMITMENT];

// The agreement is in the recording, not only in the reading of it. The booking agreement checker
// decides (each side quoted from its own turn, plainly said: no "cannot", no hedge, no question).
// It wants a staff commitment, which this ruling does not (the live miss had none), so staff's own
// booking quotes stand in for it, each on its own: one "we cannot see you at five" holds the call
// whatever the others say. A staff question ("How does five sound?") neither agrees nor refuses.
// Which time was agreed is the extraction's to judge, as for every phone booking (#6437,
// groundAcceptedNewBooking): no word list here re-reads the hour.
function agreementGrounded(extraction, { transcript, callStartedAt }) {
  // Lazy: that module requires call-triage-flags, which requires this file.
  const { groundNewBookingAgreement } = require('./call-reschedule-agreement');
  const evidence = (Array.isArray(extraction.evidence) ? extraction.evidence : []).filter((e) => e && typeof e.quote === 'string');
  const others = evidence.filter((e) => e.field_path !== COMMITMENT);
  const scheduling = { ...extraction.scheduling, agent_committed_booking: true };
  const holdsUp = (e) => groundNewBookingAgreement({
    v2: { ...extraction, scheduling, evidence: [...others, { ...e, field_path: COMMITMENT }] }, transcript, callStartedAt, acceptedSlot: true,
  }).ok;
  const staffSaid = evidence.filter((e) => e.speaker === 'agent' && BOOKING_FIELDS.includes(e.field_path) && !/\?\s*$/.test(e.quote));
  return staffSaid.length > 0 && staffSaid.every(holdsUp);
}

// Staff agreeing to the time does not overrule a landlord who has not: a renter's hold stays put.
function renterApprovalOpen(extraction, transcript) {
  return extraction?.caller?.relationship_to_property === 'tenant' && landlordApprovalOpen(transcript);
}

// Every check here goes by who said what, so the labels must be trusted as for the other call
// booking rules, and on a call staff placed Waves must introduce itself under Agent.
function speakersKnown({ transcriptLabelsTrusted, callDirection, transcript }) {
  if (transcriptLabelsTrusted !== true) return false;
  if (!String(callDirection || '').toLowerCase().startsWith('outbound')) return true;
  // Lazy: that module requires call-triage-flags, which requires this file.
  return require('./call-commercial-dictated-booking').outboundStaffIdentityProven(transcript);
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
    // Null is fine (the live miss had none); an explicit false is staff who did not commit.
    scheduling.agent_committed_booking !== false,
    opts.staffOnCall === true,
    meta.is_voicemail !== true,
    property.property_type !== 'commercial',
    property.hoa_common_area_service !== true,
  ].every(Boolean) && speakersKnown(opts) && !landlordApprovalOpen(opts.transcript) && agreementGrounded(extraction, opts);
}

const renterVisitNote = (renterBooking) => (renterBooking === true ? RENTER_VISIT_NOTE : null);

const RENTER_CARD_LEAD = "The renter agreed this time with staff, so the property manager's approval does not hold the booking. Once the visit is on the schedule, its notes tell the technician to call the property manager from the site before starting.";

// The office's advisory card says why approval does not hold the call, ahead of the call summary.
// It is filed before the visit is written, so it promises neither the visit nor its note.
function renterCardExtraction(flag, routingResult, extraction) {
  if (flag !== 'caller_not_authorized' || routingResult?.renterBooking !== true) return extraction;
  return { ...extraction, meta: { ...extraction.meta, call_summary: [RENTER_CARD_LEAD, extraction.meta?.call_summary].filter(Boolean).join(' ') } };
}

// A card an earlier, held pass left open keeps its row, so its text is brought up to date there.
// Text only: who works the card and where it stands are staff's.
async function refreshRenterCard(trx, item) {
  if (!String(item?.summary || '').startsWith(RENTER_CARD_LEAD)) return;
  await trx('triage_items').where({ call_log_id: item.call_log_id, reason_code: item.reason_code })
    .whereIn('status', ['open', 'in_progress']).update({ summary: item.summary });
}

// The way back: a later pass holds the call after all, and its blocking card cannot be filed over
// the advisory one this ruling left open. Only a card with this ruling's text, and only while this
// pass still owns the call.
async function restoreRenterHold(conn, item, procToken) {
  if (item?.reason_code !== 'caller_not_authorized') return;
  await conn('triage_items').where({ call_log_id: item.call_log_id, reason_code: item.reason_code, severity: 'advisory' })
    .whereIn('status', ['open', 'in_progress'])
    .where('summary', 'like', `${RENTER_CARD_LEAD}%`)
    .whereIn('call_log_id', conn('call_log').where({ id: item.call_log_id, processing_token: procToken }).select('id'))
    .update({ severity: 'blocking', summary: item.summary, updated_at: new Date() });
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
  RENTER_VISIT_NOTE, staffOnCall, renterApprovalOpen, renterAgreedTimeWithStaff, renterVisitNote, renterCardExtraction, refreshRenterCard, restoreRenterHold,
  addRenterNoteToVisit,
};
