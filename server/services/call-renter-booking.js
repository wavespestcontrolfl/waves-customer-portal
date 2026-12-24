// Owner ruling 2026-12-24 (live miss: call 5ee5f03b). A renter who agreed a visit time with
// Waves staff on the call IS booked. The property manager's approval is settled from the site,
// by a note on the technician's job card, instead of holding the booking on
// caller_not_authorized. Every other third party keeps the hold.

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

const LANDLORD = '(?:landlord|land lord|landlady|property manage(?:r|ment)|realty|leasing(?: office| agent)?|rental (?:office|company|agency))';
const APPROVER = `(?:${LANDLORD}|manage(?:r|ment)|owner)`;
const NOT_NEGATED = "(?<!\\b(?:don't|do not|didn't|did not|doesn't|does not|never|won't|wouldn't)(?: even| really| actually)? )";
const OKAY = '(?:me |us )?(?:the |an? )?(?:ok|okay|approval|permission|go[- ]ahead)';
// Still to come ("has to approve", "until she approves"), never the past "approved".
const APPROVE = `(?:approves?|authorizes?|(?<!be )(?:okays?|oks?)|agrees?|signs? off|says? (?:yes|ok|okay)|gives? ${OKAY})\\b`;
const re = (source) => new RegExp(source, 'i');
// "I need to ask my landlord", "let me check with the property manager", "I'll run it by the owner".
const APPROVAL_OWED_RE = re(
  `${NOT_NEGATED}\\b(?:need(?:s)? to|have to|has to|got to|gotta|should|must|let me|gonna|going to|want to|i'll|i will|we'll|we will|until i|before i|once i|after i)\\b`
  + `[^.?!\\n]{0,30}\\b(?:ask|check|talk|speak|call|text|email|confirm|clear|run (?:it|this|that) (?:by|past)|hear|get (?:approval|permission|the ok|the okay))\\b[^.?!\\n]{0,30}\\b${APPROVER}\\b(?![^.?!\\n]{0,30}\\b(?:bill|invoice|receipt|reimburse)\\b)`,
);
// "my landlord has to approve it first", "once the property manager says yes".
const APPROVER_OWES_RE = re(
  `\\b(?:${APPROVER}|they|he|she)\\b[^.?!\\n]{0,20}${NOT_NEGATED}\\b(?:has to|have to|needs? to|must|should|got to|wants to)\\b[^.?!\\n]{0,20}\\b${APPROVE}`
  + `|\\b(?:until|once|if|when|after|unless)\\b[^.?!\\n]{0,15}\\b${APPROVER}\\b[^.?!\\n]{0,15}\\b${APPROVE}`,
);
// "the landlord said no", "my landlord won't allow it", "management hasn't approved it".
const APPROVAL_REFUSED_RE = re(
  `\\b${APPROVER}\\b[^.?!\\n]{0,40}\\b(?:said no(?! (?:problem|worries|issue))|says no(?! (?:problem|worries|issue))|won't (?:allow|approve|let)|will not (?:allow|approve|let)|(?:doesn't|does not|didn't|did not) (?:want|allow|approve|authorize)|(?:hasn't|has not|haven't|have not) (?:approved|authorized|okayed|agreed|said yes)|refuse[sd]?|denied)\\b`,
);
// "I have to get approval", "I don't have permission yet", "waiting on my landlord". Not "I do
// not need approval" or "I don't have to get permission".
const PERMISSION = '[^.?!\\n]{0,20}\\b(?:approval|permission|authorization)\\b';
const NEEDS_APPROVAL_RE = re([
  `${NOT_NEGATED}\\bneed\\b${PERMISSION}`,
  `(?<!(?:n't|not|never) (?:need|have) to )\\bget\\b${PERMISSION}`,
  `(?:n't|\\bnot|\\bnever) (?:have|get|got|gotten)\\b(?! to\\b)${PERMISSION}`,
  `\\b(?:waiting (?:for|on)|wait for|hear back from)\\b[^.?!\\n]{0,20}\\b(?:${APPROVER}|approval|permission|authorization)\\b`,
].join('|'));
const APPROVAL_OPEN = [APPROVAL_OWED_RE, APPROVER_OWES_RE, APPROVAL_REFUSED_RE, NEEDS_APPROVAL_RE];
const OWN_LANDLORD_RE = re(`\\b(?:my|our)\\b[^.?!\\n]{0,15}\\b${LANDLORD}\\b`);

const turnsOf = (transcript) => String(transcript || '').replace(/[\u2018\u2019]/g, "'").split(/\n+/);
const isCallerTurn = (line) => /^\s*caller\b[^:]{0,20}:/i.test(line);

// Speaker labels can be swapped (outbound calls above all), so a line not labeled Caller counts
// when a refusal is stated, or when it speaks of "my landlord" the way only a renter would. A
// question ("Do you need to ask your landlord?") states nothing.
function otherLineOpen(line) {
  return (line.match(/[^.?!]+[.?!]?/g) || []).filter((sentence) => !sentence.endsWith('?')).some((sentence) => (
    APPROVAL_REFUSED_RE.test(sentence) || (OWN_LANDLORD_RE.test(sentence) && APPROVAL_OPEN.some((r) => r.test(sentence)))
  ));
}

// The call says approval is still owed, or was refused.
function approvalStillOpen(transcript) {
  return turnsOf(transcript).some((line) => (
    isCallerTurn(line) ? APPROVAL_OPEN.some((r) => r.test(line)) : otherLineOpen(line)
  ));
}

// A transcript with no caller turn cannot be checked, so it counts as withheld.
function approvalWithheld(transcript) {
  return !turnsOf(transcript).some(isCallerTurn) || approvalStillOpen(transcript);
}

// Staff agreeing to the time does not overrule a landlord who has not: a renter's hold stays put.
function renterApprovalOpen(extraction, transcript) {
  return extraction?.caller?.relationship_to_property === 'tenant' && approvalStillOpen(transcript);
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
  ].every(Boolean) && !approvalWithheld(opts.transcript);
}

const renterVisitNote = (renterBooking) => (renterBooking === true ? RENTER_VISIT_NOTE : null);

// The office's advisory card says why the call is not held, ahead of the call summary.
function renterCardExtraction(flag, routingResult, extraction) {
  if (flag !== 'caller_not_authorized' || routingResult?.renterBooking !== true) return extraction;
  const lead = 'The renter agreed this time with staff, so the call is not held. The technician has a note to call the property manager from the site before starting.';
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
  RENTER_VISIT_NOTE, staffOnCall, approvalWithheld, renterApprovalOpen, renterAgreedTimeWithStaff, renterVisitNote, renterCardExtraction, addRenterNoteToVisit,
};
