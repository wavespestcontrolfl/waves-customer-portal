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
const HOUR = `(?:1[0-2]|[1-9]|${SPOKEN_HOURS.join('|')}|noon|midnight)`;
const HALF_OF_DAY = '(?:am|pm|(?:in the|this) (?:morning|afternoon|evening)|tonight)';
const MONTH = '(?:january|february|march|april|may|june|july|august|september|october|november|december)';
const MINUTES = '(?:0?[1-9]|[1-5]\\d|five|ten|fifteen|twenty|thirty|forty|fifty)';

// The hour one spoken number names, 0-23 beside "am"/"pm" words, else 1-12 with `half` null.
function spokenHour(word, half) {
  if (word === 'noon') return { hour: 0, half: 'pm' };
  if (word === 'midnight') return { hour: 0, half: 'am' };
  const n = /^\d/.test(word) ? Number(word) : SPOKEN_HOURS.indexOf(word);
  return { hour: n % 12, half: half ? (/^am$|morning/.test(half) ? 'am' : 'pm') : null };
}

// The sentence says the start hour and no other: every small number in it must be that hour. So
// "5", "five", "5:00 pm" and "between five and six" for a 5 PM start, and not "5:30", "half past
// five", "5 AM", "between four and five" or "at four in apartment five". A number after a month is
// its day. `text` is lowercase words with "p.m." as "pm".
function statesHour(text, startAt) {
  // Lazy: call-triage-flags requires this file.
  const wall = require('./call-triage-flags').etWallClockOfConfirmedStart(startAt);
  if (!wall) return false;
  const start = Number(wall.slice(11, 13));
  const said = text.replace(new RegExp(`\\b${MONTH} \\d{1,2}(?:st|nd|rd|th)?\\b`, 'g'), ' ').replace(/\bone of\b/g, ' ')
    // An arrival window starts at its first hour.
    .replace(new RegExp(`\\b(?:between|from) (${HOUR}(?: 00)?(?: ${HALF_OF_DAY})?) (?:and|to) ${HOUR}(?: 00)?\\b`, 'g'), '$1');
  if (new RegExp(`\\b(?:past|after|before|to|til|till|until) ${HOUR}\\b|\\b${HOUR} ${MINUTES}\\b`).test(said)) return false;
  const hours = [...said.matchAll(new RegExp(`\\b(${HOUR})\\b(?: 00)?(?: (${HALF_OF_DAY})\\b)?`, 'g'))].map((m) => spokenHour(m[1], m[2]));
  return hours.length > 0 && hours.every(({ hour, half }) => hour === start % 12 && (!half || half === (start < 12 ? 'am' : 'pm')));
}

const BOOKING_FIELDS = ['status', 'confirmed_start_at', 'agent_committed_booking'].map((k) => `/scheduling/${k}`);

// The agreement is in the recording, not only in the reading of it. The booking agreement checker
// decides (each side quoted from its own turn, plainly said: no "cannot", no hedge, no question).
// It wants a staff commitment, which this ruling does not (the live miss had none), so staff's own
// booking quotes stand in for it. Then a plainly said booking quote must say the hour being booked,
// read from the whole sentence it was cut from ("see you at five" of "see you at five thirty").
function agreementGrounded(extraction, { transcript, callStartedAt }) {
  // Lazy: that module requires call-triage-flags, which requires this file.
  const { groundNewBookingAgreement, groundingTools } = require('./call-reschedule-agreement');
  const evidence = (Array.isArray(extraction.evidence) ? extraction.evidence : []).filter((e) => e && typeof e.quote === 'string');
  const booking = evidence.filter((e) => BOOKING_FIELDS.includes(e.field_path));
  const standIns = booking.filter((e) => e.speaker === 'agent').map((e) => ({ ...e, field_path: '/scheduling/agent_committed_booking' }));
  const v2 = { ...extraction, scheduling: { ...extraction.scheduling, agent_committed_booking: true }, evidence: [...evidence, ...standIns] };
  if (!groundNewBookingAgreement({ v2, transcript, callStartedAt, acceptedSlot: true }).ok) return false;
  const { parseTurns, turnsHolding, sentencesAround, isPlain } = groundingTools;
  const turns = parseTurns(transcript);
  const start = extraction.scheduling.confirmed_start_at;
  return [...booking, ...standIns].some(({ quote, speaker, field_path: field }) => {
    const holding = turnsHolding(turns, quote, speaker);
    return isPlain(holding, quote, field)
      && holding.every((turn) => sentencesAround(turn, quote).some((sentence) => statesHour(sentence.ns, start)));
  });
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
    // Null is fine (the live miss had none); an explicit false is staff who did not commit.
    scheduling.agent_committed_booking !== false,
    opts.staffOnCall === true,
    meta.is_voicemail !== true,
    property.property_type !== 'commercial',
    property.hoa_common_area_service !== true,
  ].every(Boolean) && !landlordApprovalOpen(opts.transcript) && agreementGrounded(extraction, opts);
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
