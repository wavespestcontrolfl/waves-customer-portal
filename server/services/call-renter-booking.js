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

const APPROVER = '(?:landlord|land lord|landlady|property manage(?:r|ment)|manage(?:r|ment)|realty|leasing(?: office| agent)?|owner|rental (?:office|company|agency))';
// "I need to ask my landlord", "let me check with the property manager", "I'll run it by the owner".
const APPROVAL_OWED_RE = new RegExp(
  "\\b(?:need(?:s)? to|have to|has to|got to|gotta|should|must|let me|gonna|going to|want to|i'll|i will|we'll|we will|until i|before i|once i|after i)\\b"
  + `[^.?!\\n]{0,30}\\b(?:ask|check|talk|speak|call|text|email|confirm|clear|run (?:it|this|that) (?:by|past)|hear|get (?:approval|permission|the ok|the okay))\\b[^.?!\\n]{0,30}\\b${APPROVER}\\b(?![^.?!\\n]{0,30}\\b(?:bill|invoice|receipt|reimburse)\\b)`,
  'i',
);
// "the landlord said no", "my landlord won't allow it", "management hasn't approved it".
const APPROVAL_REFUSED_RE = new RegExp(
  `\\b${APPROVER}\\b[^.?!\\n]{0,40}\\b(?:said no|says no|won't (?:allow|approve|let)|will not (?:allow|approve|let)|(?:doesn't|does not|didn't|did not) (?:want|allow|approve|authorize)|(?:hasn't|has not|haven't|have not) (?:approved|authorized|okayed|agreed|said yes)|refuse[sd]?|denied)\\b`,
  'i',
);
const NEEDS_APPROVAL_RE = /\b(?:need|get|waiting (?:for|on)|wait for)\b[^.?!\n]{0,20}\b(?:approval|permission|authorization)\b/i;

// The renter told us approval is still owed, or was refused. Read from the caller's own turns;
// a transcript with no caller turn cannot be checked, so it counts as withheld.
function approvalWithheld(transcript) {
  const callerTurns = String(transcript || '').replace(/[\u2018\u2019]/g, "'").split(/\n+/)
    .filter((line) => /^\s*caller\b[^:]{0,20}:/i.test(line));
  if (!callerTurns.length) return true;
  return callerTurns.some((turn) => [APPROVAL_OWED_RE, APPROVAL_REFUSED_RE, NEEDS_APPROVAL_RE].some((re) => re.test(turn)));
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
// gets the same note, once.
async function addRenterNoteToVisit(trx, row, { renterBooking = false, skip = false } = {}) {
  if (!renterBooking || skip || !row?.id || String(row.notes || '').includes(RENTER_VISIT_NOTE)) return row;
  const [updated] = await trx('scheduled_services').where({ id: row.id })
    .update({ notes: [RENTER_VISIT_NOTE, row.notes].filter(Boolean).join(' '), updated_at: new Date() }).returning('*');
  return updated || row;
}

module.exports = {
  RENTER_VISIT_NOTE, staffOnCall, approvalWithheld, renterAgreedTimeWithStaff, renterVisitNote, renterCardExtraction, addRenterNoteToVisit,
};
