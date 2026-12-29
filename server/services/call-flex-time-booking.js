'use strict';

/**
 * Flexible-Time Call Auto-Dispatch Booking (GATE_CALL_FLEX_TIME_AUTO_BOOK, owner ruling 2026-12-01).
 *
 * When staff and caller agree on an appointment day (or short date range <= 7 days) with an
 * explicit flexible time window ("all day", "morning", "afternoon") and staff commits to booking it,
 * picks the best route slot inside that agreed window via auto-dispatch rules (`findAvailableSlots`
 * + active technician capabilities + 60-minute same-day ET buffer).
 * Conditional callbacks, missing time windows, caller-only questions, and Marin calls fail closed.
 */

const db = require('../models/db');
const {
  addDateOnlyDays,
  dateOnlyString,
  dateOnlyWeekday,
  diffDateOnlyDays,
  validDateOnly,
} = require('../utils/date-only');
const { etDateString, parseETDateTime } = require('../utils/datetime-et');
const {
  FAIL_OPEN_KNOWN_CUSTOMER_ADDRESS_FLAGS,
  DEFAULT_CONFIDENCE_THRESHOLD,
  dispatchesToOnFileAddress,
} = require('./call-triage-flags');

const MAX_FLEX_RANGE_DAYS = 7;
const SAME_DAY_BUFFER_MS = 60 * 60 * 1000;
const TIME_HHMM_RE = /^(\d{2}):(\d{2})(?::\d{2})?$/;

// Owner 2026-12-29: "the morning" on a day with nothing scheduled is 9 AM and
// "the afternoon" is noon. A day that already has stops keeps the best route slot.
const BLANK_DAY_START = Object.freeze({ morning: '09:00', afternoon: '12:00' });

const TIME_OF_DAY_WINDOWS = Object.freeze({
  morning: Object.freeze({ dayStartHour: 8, dayEndHour: 12, label: 'morning' }),
  afternoon: Object.freeze({ dayStartHour: 12, dayEndHour: 17, label: 'afternoon' }),
  any: Object.freeze({ dayStartHour: 8, dayEndHour: 17, label: 'any' }),
  flexible: Object.freeze({ dayStartHour: 8, dayEndHour: 17, label: 'any' }),
});

// Conditional or tentative callback phrases that must hold for human triage instead of auto-booking.
const CONDITIONAL_CALLBACK_RE = /\bif\s+(?:he|she|they)\s+feels?\s+like\b|\bcall\s+(?:you\s+)?back\s+if\b|\blet\s+me\s+check\s+(?:with|if|whether)\b|\bnot\s+sure\s+if\s+(?:we|he|she)\b|\bno\s+appointment\b|\bwithout\s+(?:a\s+)?book(?:ing)?\b/i;

// Affirmative staff commitment phrases + staff-attributed clause check for prose notes/summaries.
const AFFIRMATIVE_BOOKING_RE = /\b(?:find\s+a\s+time|get\s+(?:a\s+tech(?:nician)?|someone)\s+out|send\s+(?:an?\s+)?(?:sms|text|email)?\s*confirmation|confirm(?:ation)?\s+within|book\s+(?:you|it|that|the)|schedule\s+(?:you|it|that|the)|put\s+you\s+on\s+(?:the\s+)?schedule|fit\s+you\s+in)\b/i;
const STAFF_ATTR_CLAUSE_RE = /\b(?:agent|staff|tech(?:nician)?|waves|we|i)\s+(?:said|agreed|promised|committed|confirmed|will|would|offered\s+to)\b/i;
const NEGATED_BOOKING_RE = /\b(?:can't|cannot|won't|wouldn't|don't|didn't|unable\s+to|not\s+(?:able\s+to|going\s+to))\s+(?:book|schedule|fit|confirm|put\s+you\s+on)\b|\b(?:wait\s+to\s+book|pending\s+approval|call\s+(?:you\s+)?back\s+to\s+(?:book|schedule|set\s+a\s+time))\b/i;
const QUESTION_LEADING_RE = /\b(?:can\s+you|could\s+you|would\s+you|will\s+you|do\s+you)\b[^.?]*\?/i;
const NEGATED_WINDOW_RE = /\b(?:not|no|except|avoid|never|can't|cannot|won't)\b[^.?!;\n]{0,30}\b(?:morning|afternoon)\b|\b(?:morning|afternoon)\b[^.?!;\n]{0,30}\b(?:does\s+not|doesn't|won't|not|no)\s+work\b/i;
const DAY_WINDOW_PAIR_RE = /\b(?:mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?|today|tomorrow)\s+(?:morning|afternoon|evening)\b/gi;

/** Map explicit `preferred_time_of_day` into strict hourly ET search bounds; missing/blank/unrecognized fails closed. */
function timeOfDayBounds(preferredTimeOfDay) {
  if (preferredTimeOfDay == null) return null;
  const key = String(preferredTimeOfDay).trim().toLowerCase();
  if (!key) return null;
  return TIME_OF_DAY_WINDOWS[key] || null;
}

function inferBoundsFromScheduling(scheduling) {
  const notes = String((scheduling && scheduling.scheduling_notes_raw) || '');
  const dayWindowPairs = notes.match(DAY_WINDOW_PAIR_RE) || [];
  if (dayWindowPairs.length >= 2) return null;
  const direct = timeOfDayBounds(scheduling && scheduling.preferred_time_of_day);
  if (direct) return direct;
  if (!notes || NEGATED_WINDOW_RE.test(notes) || dayWindowPairs.length > 0) return null;
  const hasMorning = /\bmorning\b/i.test(notes);
  const hasAfternoon = /\bafternoon\b/i.test(notes);
  if (hasMorning && hasAfternoon) {
    return /\b(?:all\s+day|any\s*time|whenever|open\s+schedule|flexible|morning\s+(?:or|and)\s+afternoon)\b/i.test(notes)
      ? TIME_OF_DAY_WINDOWS.any
      : null;
  }
  if (hasMorning) return TIME_OF_DAY_WINDOWS.morning;
  if (hasAfternoon) return TIME_OF_DAY_WINDOWS.afternoon;
  if (/\b(?:all\s+day|any\s*time|whenever|open\s+schedule|flexible)\b/i.test(notes)) return TIME_OF_DAY_WINDOWS.any;
  return null;
}

function dateDiffDays(dateFrom, dateTo) {
  if (!validDateOnly(dateFrom) || !validDateOnly(dateTo)) return null;
  return diffDateOnlyDays(dateFrom, dateTo);
}

function hasWeekendInRange(dateFrom, dateTo) {
  const diff = dateDiffDays(dateFrom, dateTo);
  if (diff == null || diff < 0) return false;
  for (let i = 0; i <= diff; i += 1) {
    const day = dateOnlyWeekday(addDateOnlyDays(dateFrom, i));
    if (day === 0 || day === 6) return true;
  }
  return false;
}

function extractAgentTurnsText(transcription) {
  const lines = String(transcription || '').split(/\r?\n/);
  const agentLines = [];
  for (const line of lines) {
    const m = line.match(/^\s*Agent:\s*(.+)$/i);
    if (m) agentLines.push(m[1]);
  }
  return agentLines.join(' ');
}

// The owner's own booking words: "I'll punch you in for the second", "pop you in
// for around 5 o'clock", "put you in the calendar" (owner 2026-12-29). The same
// verbs also send estimates, put callers in queues and tell of visits nobody booked,
// so the clause must say staff is doing it ("I'll", "we're going to", "let's"), name
// a day, a time or a visit (or the calendar), and carry no hedge or condition.
const SPOKEN_WHEN = '(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day|today|tomorrow|weekend|morning|afternoon|noon|first|second|third|(?:\\w+-)?(?:four|fif|six|seven|eigh|nin|ten|eleven|twelf|thir|twentie|thirtie)\\w*th|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\\d{1,2}(?:st|nd|rd|th)?)';
const SPOKEN_VISIT = '(?:re-?service|service|treatment|visit|appointment)';
const SPOKEN_DOING = "(?:(?:i|we)(?:'ll|\\s+will)|(?:i'm|i\\s+am|we're|we\\s+are)\\s+(?:gonna|going\\s+to)|let's|let\\s+me)(?:\\s+(?:just|go\\s+ahead\\s+and))*";
const SPOKEN_BOOKING_RE = new RegExp(`\\b${SPOKEN_DOING}\\s+(?:punch|put|pop)\\s+you\\s+(?:(?:in|down)\\s+(?:for|on|at)\\s+(?:[\\w']+\\s+){0,4}?(?:${SPOKEN_WHEN}|${SPOKEN_VISIT})\\b|(?:in|on)\\s+(?:the|our)\\s+calendar\\b)`, 'i');
const SPOKEN_HEDGE_RE = /\b(?:maybe|might|could|can|would|should|able|if|unless|probably|possibly|perhaps|not|never|nobody|cannot|\w+n't|want|once|when|until|before|after\s+(?:i|we|you|he|she|they|the)|as\s+soon|tentative(?:ly)?|hopefully|like|try|estimate|quote|call|queue)\b|\?/i;
// A plain yes and nothing else: small talk is stripped, and any word left over (a
// condition, a question, a refusal) holds the call.
const THANKS_NAME_RE = /(?<=\b[Tt]hank(?:s| you)),?\s+(?!No\b)[A-Z][a-z]+(?=\s*(?:[.!]|$))/g;
const CALLER_AGREES_RE = /\b(?:yes|yeah|yep|yup|sure|okay|ok|perfect|great|good|fine|works|absolutely|awesome|thanks|thank\s+you)\b/i;
const PLAIN_YES_RE = /\b(?:yes|yeah|yep|yup|sure|okay|ok|perfect|great|good|fine|works?|absolutely|awesome|excellent|wonderful|cool|alright|all\s+right|right|sounds|that(?:'s|'ll|'d|\s+would|\s+will)?|it|be|is|for\s+(?:me|us)|then|very|so|much|a\s+lot|thanks|thank\s+you|i\s+appreciate|appreciate|no\s+(?:problem|worries)|see\s+(?:you|ya)|(?:on\s+)?(?:mon|tues|wednes|thurs|fri|satur|sun)day|tomorrow|um+|uh+|oh|and|bye)\b|[^a-z?]+/gi;
const BOOKING_RETRACTED_RE = /\b(?:hold\s+off|never\s*mind|not\s+(?:yet|ready|sure)|cancel|let\s+me\s+(?:think|talk|check|call|text|get\s+back)|(?:i'll|i\s+will|i'd)\s+(?:have\s+to\s+|need\s+to\s+)?(?:think|let\s+you\s+know|get\s+back|call\s+you)|(?:can't|cannot|won't|don't|not)\s+(?:be\s+able\s+to\s+)?(?:punch|put|pop|book|schedule)\b)/i;

// "for four", "at 5 o'clock", "for 11 a.m.": an exact time is not a flexible
// window, and booking it as "afternoon" would put the visit at the wrong hour.
const CLOCK_HOUR = '(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\\d{1,2}(?::\\d{2})?)';
const SPOKEN_CLOCK_RE = new RegExp(`\\d{1,2}:\\d{2}|\\b${CLOCK_HOUR}(?:\\s*(?:o'?clock|[ap]m)|\\s+(?:in\\s+the\\s+(?:morning|afternoon)|thirty|fifteen)|\\s*-?ish)\\b|\\b(?:for|at|around|about|by|between|from)\\s+(?:(?:a|like|around|about)\\s+)*(?:noon|${CLOCK_HOUR})\\b(?!\\s*(?:minutes?|hours?|days?|weeks?|months?|years?)\\b)`, 'i');
// In the booking sentence itself a bare hour is enough ("Monday morning, 10"); "January 2" is a date.
const BARE_HOUR_RE = new RegExp(`(?<!\\b(?:january|february|march|april|may|june|july|august|september|october|november|december)\\s+)\\b${CLOCK_HOUR}\\b`, 'i');

// After the yes: a later change of day (either side), or a condition the caller adds.
const CALLER_CONDITION_RE = /\b(?:if|unless|until|depend(?:s|ing)|pending|assuming|(?:have|need|got|gotta|want)\s+(?:to\s+)?(?:check|ask|talk|see|confirm)|(?:ask|check\s+with)\s+my)\b/i;
const DAY_CHANGED_RE = /\b(?:(?:not|cannot|\w+n't)\b[^.!?;]{0,25}\b(?:work|do|make|good|there|here|home|around|available)|no\s+good|instead|rather|better|actually|(?:another|different|other)\s+(?:day|time|date)|re-?schedule|(?:is|are|we're|i'm)\s+(?:full|booked))\b/i;

function spokenClauses(transcription) {
  const clauses = [];
  String(transcription || '').split(/\r?\n/).forEach((line, turn) => {
    const m = line.replace(/\u2019/g, "'").replace(/\b([ap])\.\s?m\b\.?/gi, '$1m').match(/^\s*(Agent|Caller):\s*(.+)$/i);
    if (!m) return;
    const agent = m[1].toLowerCase() === 'agent';
    for (const text of m[2].match(/[^.!?;]+[.!?;]*/g) || []) clauses.push({ agent, turn, text });
  });
  return clauses;
}

/** Staff said they are putting the visit in, the caller answered yes, and nobody took it back afterwards. */
function hasAgreedSpokenBooking(transcription) {
  const clauses = spokenClauses(transcription);
  const isBooking = (c) => c.agent && SPOKEN_BOOKING_RE.test(c.text) && !SPOKEN_HEDGE_RE.test(c.text);
  const at = clauses.findLastIndex(isBooking);
  if (at < 0) return false;
  const after = clauses.slice(at + 1);
  if (after.some((c) => BOOKING_RETRACTED_RE.test(c.text) || DAY_CHANGED_RE.test(c.text)
    || (!c.agent && CALLER_CONDITION_RE.test(c.text)))) return false;
  const nextCallerTurn = after.find((c) => !c.agent)?.turn;
  const namesClock = (c) => SPOKEN_CLOCK_RE.test(c.text) || (isBooking(c) && BARE_HOUR_RE.test(c.text));
  if (clauses.some(namesClock)) return false;
  const answer = after.filter((c) => c.turn === nextCallerTurn).map((c) => c.text).join(' ');
  return CALLER_AGREES_RE.test(answer) && answer.replace(THANKS_NAME_RE, '').replace(PLAIN_YES_RE, '') === '';
}

function hasAffirmativeStaffClause(text) {
  const clauses = String(text || '').split(/[.!?\n;]+/);
  return clauses.some((clause) => (
    STAFF_ATTR_CLAUSE_RE.test(clause)
    && AFFIRMATIVE_BOOKING_RE.test(clause)
    && !NEGATED_BOOKING_RE.test(clause)
  ));
}

function hasAffirmativeAgentSpeech(transcriptText) {
  const agentSpeech = extractAgentTurnsText(transcriptText);
  if (!agentSpeech || NEGATED_BOOKING_RE.test(agentSpeech)) return false;
  const clauses = agentSpeech.split(/[.!;\n]+/);
  return clauses.some((clause) => !QUESTION_LEADING_RE.test(clause) && AFFIRMATIVE_BOOKING_RE.test(clause));
}

/** Verify Agent turns / staff-attributed clauses reflect affirmative staff commitment rather than a caller request, negation, or conditional callback. */
function hasAgentCommitmentToBook(extraction, transcription) {
  const scheduling = (extraction && extraction.scheduling) || {};
  if (scheduling.agent_committed_booking === false || scheduling.definite_commitment === false) return false;
  const notesRaw = String(scheduling.scheduling_notes_raw || '');
  const summaryRaw = String((extraction && extraction.meta && extraction.meta.call_summary) || '');
  const transcriptText = String(transcription || '');
  if ([notesRaw, summaryRaw, transcriptText].some((t) => CONDITIONAL_CALLBACK_RE.test(t) || NEGATED_BOOKING_RE.test(t))) {
    return false;
  }
  if (scheduling.status === 'confirmed' || scheduling.agent_committed_booking === true) return true;
  if (hasAffirmativeAgentSpeech(transcriptText) || hasAgreedSpokenBooking(transcriptText)) return true;
  return [notesRaw, summaryRaw].some((text) => hasAffirmativeStaffClause(text));
}

function isWaivedFlexFlag(flag, { aniPresent, onFileTrust }) {
  if (flag === 'caller_phone_missing') return aniPresent;
  if (FAIL_OPEN_KNOWN_CUSTOMER_ADDRESS_FLAGS.has(flag)) return onFileTrust;
  return false;
}

function blockingFlagsClearedForFlex(flags, ctx) {
  const list = Array.isArray(flags) ? flags : [];
  if (!list.length) return [];
  const opts = {
    aniPresent: String(ctx.contactPhone || '').replace(/\D/g, '').length >= 10,
    onFileTrust: dispatchesToOnFileAddress(ctx.extraction, ctx),
  };
  return list.filter((flag) => !isWaivedFlexFlag(flag, opts));
}

function hasPositiveAv(addressValidation) {
  const status = String((addressValidation && addressValidation.status) || '');
  return Boolean(addressValidation && (status === 'validated_accept' || status === 'corrected') && addressValidation.inServiceArea === true);
}

function validateFlexRoutingStatus(extraction, routingResult) {
  const reason = routingResult && routingResult.reason;
  const isRequested = reason === 'not_confirmed' && routingResult.schedulingStatus === 'requested';
  const isConfirmedNoTime = reason === 'confirmed_without_start_time';
  if (!isRequested && !isConfirmedNoTime && reason !== 'triage_flags') {
    return { ok: false, reason: 'routing_reason_ineligible' };
  }
  const scheduling = (extraction && extraction.scheduling) || {};
  if (scheduling.status !== 'requested' && scheduling.status !== 'confirmed') {
    return { ok: false, reason: 'scheduling_status_ineligible' };
  }
  if (scheduling.status === 'confirmed' && scheduling.confirmed_start_at) {
    return { ok: false, reason: 'has_specific_start' };
  }
  if (extraction && extraction.consent && extraction.consent.do_not_contact_request === true) {
    return { ok: false, reason: 'do_not_contact' };
  }
  return { ok: true, reason, scheduling };
}

function normalizeBlackoutDates(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  for (const item of rawList) {
    const str = dateOnlyString(typeof item === 'string' ? item.trim() : item);
    if (validDateOnly(str) && !out.includes(str)) out.push(str);
  }
  return out;
}

function allRangeDatesBlackedOut(dateFrom, dateTo, blackoutSet) {
  if (!blackoutSet || blackoutSet.size === 0) return false;
  const diff = dateDiffDays(dateFrom, dateTo);
  if (diff == null || diff < 0) return false;
  for (let i = 0; i <= diff; i += 1) {
    const day = addDateOnlyDays(dateFrom, i);
    if (!blackoutSet.has(day)) return false;
  }
  return true;
}

function validateFlexTrustAndFlags(opts) {
  const { extraction, routingResult, addressValidation, canonicalRecord, knownCustomer, failOpen, contactPhone } = opts;
  const remaining = blockingFlagsClearedForFlex(routingResult && routingResult.appointmentBlockingFlags, {
    extraction, addressValidation, canonicalRecord, knownCustomer, failOpen, contactPhone,
  });
  if (remaining.length > 0) return { ok: false, reason: 'blocking_flags_present' };
  const threshold = opts.confidenceThreshold || DEFAULT_CONFIDENCE_THRESHOLD;
  const overall = extraction && extraction.confidence && extraction.confidence.overall;
  if (typeof overall !== 'number' || overall < threshold) {
    return { ok: false, reason: 'low_confidence' };
  }
  const avPositive = hasPositiveAv(addressValidation);
  const onFileOk = dispatchesToOnFileAddress(extraction, { addressValidation, canonicalRecord, knownCustomer, failOpen });
  if (!avPositive && !onFileOk) return { ok: false, reason: 'address_not_validated' };
  return { ok: true, usesOnFileAddress: !avPositive && onFileOk };
}

function validateFlexDateWindow(scheduling, callDateET) {
  const dateFrom = scheduling.requested_date_range_start || scheduling.preferred_date || null;
  const dateTo = scheduling.requested_date_range_end || dateFrom;
  const diff = dateDiffDays(dateFrom, dateTo);
  if (diff == null || diff < 0 || diff > MAX_FLEX_RANGE_DAYS) {
    return { ok: false, reason: 'invalid_or_wide_date_range' };
  }
  if (validDateOnly(callDateET) && dateFrom < callDateET) {
    return { ok: false, reason: 'past_date_range' };
  }
  const blackoutDates = normalizeBlackoutDates(scheduling.blackout_dates);
  if (allRangeDatesBlackedOut(dateFrom, dateTo, new Set(blackoutDates))) {
    return { ok: false, reason: 'all_dates_blacked_out' };
  }
  const bounds = inferBoundsFromScheduling(scheduling);
  if (!bounds) return { ok: false, reason: 'unsupported_time_of_day' };
  return { ok: true, dateFrom, dateTo, bounds, blackoutDates };
}

/**
 * Determine whether a routing-blocked V2 call is eligible for flexible-time auto-dispatch booking.
 * Returns `{ eligible: true, dateFrom, dateTo, bounds, blackoutDates, originalReason, usesOnFileAddress }` or `{ eligible: false, reason }`.
 */
function isFlexTimeCallEligible(opts = {}) {
  if (opts.isMarin) return { eligible: false, reason: 'marin_call' };
  const routeCheck = validateFlexRoutingStatus(opts.extraction, opts.routingResult);
  if (!routeCheck.ok) return { eligible: false, reason: routeCheck.reason };
  const trustCheck = validateFlexTrustAndFlags(opts);
  if (!trustCheck.ok) return { eligible: false, reason: trustCheck.reason };
  const dateCheck = validateFlexDateWindow(routeCheck.scheduling, opts.callDateET);
  if (!dateCheck.ok) return { eligible: false, reason: dateCheck.reason };
  if (!hasAgentCommitmentToBook(opts.extraction, opts.transcription)) {
    return { eligible: false, reason: 'no_agent_booking_commitment' };
  }
  const fallbackReason = routeCheck.scheduling.status === 'confirmed' ? 'confirmed_without_start_time' : 'not_confirmed';
  return {
    eligible: true,
    dateFrom: dateCheck.dateFrom,
    dateTo: dateCheck.dateTo,
    bounds: dateCheck.bounds,
    blackoutDates: dateCheck.blackoutDates,
    originalReason: routeCheck.reason === 'triage_flags' ? fallbackReason : routeCheck.reason,
    usesOnFileAddress: trustCheck.usesOnFileAddress,
  };
}

function normalizeHourWindowStart(raw) {
  const m = String(raw || '').trim().match(/^(\d{2}):00(?::00)?$/);
  return m ? `${m[1]}:00` : null;
}

function normalizeTimeHHMM(raw) {
  const m = String(raw || '').trim().match(TIME_HHMM_RE);
  return m ? `${m[1]}:${m[2]}` : null;
}

function hourEndFromStart(windowStart, rawEnd) {
  const endNorm = normalizeTimeHHMM(rawEnd);
  if (endNorm) return endNorm;
  const startH = Number(windowStart.slice(0, 2));
  const endH = Math.min(23, startH + 1);
  return `${String(endH).padStart(2, '0')}:00`;
}

async function resolveFlexServiceCategory(serviceType, catalogRow, capabilityCategoryFn) {
  if (typeof capabilityCategoryFn === 'function') {
    return capabilityCategoryFn({ serviceType, catalogRow });
  }
  try {
    const { capabilitiesForServices } = require('./technician-capabilities');
    const [categories] = await capabilitiesForServices(db, [{
      service_type: serviceType,
      service_id: catalogRow ? catalogRow.id : null,
      service_key: catalogRow ? catalogRow.service_key : null,
      name: (catalogRow && catalogRow.name) || serviceType || '',
    }]);
    return categories || null;
  } catch {
    return null;
  }
}

async function loadCapabilityChecker(loadCapabilityMapFn, makeCapabilityFnImpl) {
  try {
    const useCustom = loadCapabilityMapFn && makeCapabilityFnImpl;
    const autoDispatch = useCustom ? null : require('./auto-dispatch/index')._internals;
    const capMap = await (loadCapabilityMapFn || autoDispatch.loadCapabilityMap)();
    return (makeCapabilityFnImpl || autoDispatch.makeCapabilityFn)(capMap);
  } catch {
    return null;
  }
}

function slotPassesSameDayBuffer(slotDate, windowStart, todayET, minSameDayMs) {
  if (slotDate !== todayET) return true;
  const startDt = parseETDateTime(`${slotDate}T${windowStart}:00`);
  return !Number.isNaN(startDt.getTime()) && startDt.getTime() >= minSameDayMs;
}

function slotTechId(candidate) {
  if (candidate.technician && candidate.technician.id) return candidate.technician.id;
  return candidate.technician_id || null;
}

function evaluateCandidateSlot(candidate, ctx) {
  if (!candidate) return null;
  const slotDate = dateOnlyString(candidate.date);
  if (!validDateOnly(slotDate) || slotDate < ctx.searchDateFrom || slotDate > ctx.dateTo) return null;
  if (ctx.blackoutSet && ctx.blackoutSet.has(slotDate)) return null;
  const windowStart = normalizeHourWindowStart(candidate.window_start || candidate.start_time);
  if (!windowStart) return null;
  const startHour = Number(windowStart.slice(0, 2));
  if (startHour < ctx.bounds.dayStartHour || startHour + 1 > ctx.bounds.dayEndHour) return null;
  if (!slotPassesSameDayBuffer(slotDate, windowStart, ctx.todayET, ctx.minSameDayMs)) return null;
  const technicianId = slotTechId(candidate);
  if (technicianId && ctx.category && ctx.capabilityFn(technicianId, ctx.category) === 'deactivated') return null;
  return {
    date: slotDate,
    windowStart,
    windowEnd: hourEndFromStart(windowStart, candidate.window_end || candidate.end_time),
    technicianId,
    rank: candidate.rank ?? 1,
    score: candidate.score ?? null,
    dateFrom: ctx.dateFrom,
    dateTo: ctx.dateTo,
    preferredTimeOfDay: ctx.bounds.label,
  };
}

function parseValidCoordinate(raw) {
  if (raw == null || typeof raw === 'boolean') return null;
  if (typeof raw === 'string' && raw.trim() === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function validateSelectSlotInputs(opts, todayET) {
  const numLat = parseValidCoordinate(opts.lat);
  const numLng = parseValidCoordinate(opts.lng);
  if (numLat == null || numLng == null || (numLat === 0 && numLng === 0)) return { error: 'missing_coordinates' };
  const bounds = timeOfDayBounds(opts.preferredTimeOfDay);
  if (!bounds) return { error: 'unsupported_time_of_day' };
  const diff = dateDiffDays(opts.dateFrom, opts.dateTo);
  if (diff == null || diff < 0 || diff > MAX_FLEX_RANGE_DAYS) return { error: 'invalid_date_range' };
  const searchDateFrom = opts.dateFrom < todayET ? todayET : opts.dateFrom;
  if (searchDateFrom > opts.dateTo) return { error: 'window_elapsed' };
  return { numLat, numLng, bounds, searchDateFrom };
}

async function candidateMatchesLineMap(slot, opts) {
  let picker = opts.lineTechnicianFn || null;
  if (!picker) {
    const lineTech = require('./scheduling/line-technician');
    if (!lineTech.lineMapLive()) return { ok: true };
    picker = (visit) => lineTech.pickLineTechnician(opts.conn || db, visit);
  }
  let pick;
  try {
    pick = await picker({
      serviceId: opts.catalogRow ? opts.catalogRow.id : null,
      serviceKey: opts.catalogRow ? opts.catalogRow.service_key : null,
      serviceType: opts.serviceType || null,
      customerId: opts.customerId || null,
      leadId: opts.leadId || null,
      date: slot.date,
      windowStart: slot.windowStart,
      windowEnd: slot.windowEnd,
      durationMinutes: opts.duration,
      lat: opts.lat,
      lng: opts.lng,
      zip: opts.zip || null,
      excludeCustomerId: opts.customerId || null,
      checkFree: true,
    });
  } catch {
    return { ok: false, fatal: true, reason: 'line_map_failed' };
  }
  if (!pick || !pick.mapped) return { ok: true };
  if (!pick.technicianId || !slot.technicianId) return { ok: false };
  return { ok: String(pick.technicianId) === String(slot.technicianId) };
}

async function candidateClearOfCommitOccupancy(picked, opts) {
  if (!opts.respectCommitOccupancy) return true;
  const checkConflicts = opts.findConflictingVisitsFn || require('./scheduling/occupancy').findConflictingVisits;
  const { ADMIN_OCCUPANCY_EXCLUDE_STATUSES } = require('./scheduling/window-rules');
  const conflicts = await checkConflicts({
    db: opts.conn || db,
    date: picked.date,
    windowStart: picked.windowStart,
    windowEnd: picked.windowEnd,
    excludeStatuses: ADMIN_OCCUPANCY_EXCLUDE_STATUSES,
    technicianId: picked.technicianId || null,
  });
  return !Array.isArray(conflicts) || conflicts.length === 0;
}

/** Ranked order kept, except that a blank technician-day is tried at its default hour first. */
function preferBlankDayDefault(candidates, windowLabel) {
  const defaultStart = BLANK_DAY_START[windowLabel];
  if (!defaultStart) return candidates;
  const dayKey = (c) => `${dateOnlyString(c.date)}|${slotTechId(c)}`;
  const defaults = new Map(candidates
    .filter((c) => c && c.stops_that_day === 0 && normalizeHourWindowStart(c.window_start || c.start_time) === defaultStart)
    .map((c) => [dayKey(c), c]));
  return [...new Set(candidates.flatMap((c) => (c && c.stops_that_day === 0 && defaults.has(dayKey(c)) ? [defaults.get(dayKey(c)), c] : [c])))];
}

/**
 * Pick the highest-ranked auto-dispatch slot inside `[dateFrom, dateTo]` and `preferredTimeOfDay` bounds,
 * clamping past ranges to today ET, emitting hourly candidates, preserving full service duration ends,
 * starting a blank day at 9 AM (morning) or noon (afternoon), honoring service-line/territory mapping, enforcing a 60-minute same-day ET buffer, and filtering deactivated techs.
 */
async function selectAutoDispatchSlotForFlexCall(opts = {}) {
  const now = opts.now || new Date();
  const todayET = etDateString(now);
  const valid = validateSelectSlotInputs(opts, todayET);
  if (valid.error) return { slot: null, reason: valid.error };

  const capabilityFn = await loadCapabilityChecker(opts.loadCapabilityMapFn, opts.makeCapabilityFnImpl);
  if (!capabilityFn) return { slot: null, reason: 'capability_load_failed' };

  const category = await resolveFlexServiceCategory(opts.serviceType || null, opts.catalogRow || null, opts.capabilityCategoryFn);
  const findSlots = opts.findAvailableSlotsFn || require('./scheduling/find-time').findAvailableSlots;
  const duration = Number(opts.durationMinutes) > 0 ? Number(opts.durationMinutes) : 60;
  const result = await findSlots({
    lat: valid.numLat,
    lng: valid.numLng,
    durationMinutes: duration,
    dateFrom: valid.searchDateFrom,
    dateTo: opts.dateTo,
    topN: 500,
    // The window floors the START; the route day still opens at 8, so the drive in
    // comes before noon and a noon start is offered.
    dayStartHour: TIME_OF_DAY_WINDOWS.any.dayStartHour,
    earliestStartMin: valid.bounds.dayStartHour * 60,
    dayEndHour: valid.bounds.dayEndHour,
    slotStepMinutes: 60,
    everyStepStart: true,
    includeWeekends: hasWeekendInRange(valid.searchDateFrom, opts.dateTo),
    serviceType: opts.serviceType || undefined,
    serviceKey: opts.catalogRow ? opts.catalogRow.service_key : undefined,
  });

  const blackoutSet = new Set(normalizeBlackoutDates(opts.blackoutDates));
  if (allRangeDatesBlackedOut(valid.searchDateFrom, opts.dateTo, blackoutSet)) {
    return { slot: null, reason: 'no_eligible_slot' };
  }
  const evalCtx = {
    dateFrom: opts.dateFrom,
    searchDateFrom: valid.searchDateFrom,
    dateTo: opts.dateTo,
    blackoutSet,
    bounds: valid.bounds,
    todayET,
    minSameDayMs: now.getTime() + SAME_DAY_BUFFER_MS,
    category,
    capabilityFn,
  };
  const lineCtx = { ...opts, lat: valid.numLat, lng: valid.numLng, duration };
  const candidates = preferBlankDayDefault(Array.isArray(result && result.slots) ? result.slots : [], valid.bounds.label);
  for (const candidate of candidates) {
    const picked = evaluateCandidateSlot(candidate, evalCtx);
    if (!picked) continue;
    const lineCheck = await candidateMatchesLineMap(picked, lineCtx);
    if (lineCheck.fatal) return { slot: null, reason: lineCheck.reason };
    if (!lineCheck.ok) continue;
    if (!(await candidateClearOfCommitOccupancy(picked, opts))) continue;
    return { slot: picked, reason: 'selected' };
  }
  return { slot: null, reason: 'no_eligible_slot' };
}

/** Lookup an existing non-cancelled visit created by this call so reprocessing stays idempotent. */
async function resolveExistingFlexVisit(conn, callId) {
  if (!conn || !callId) return null;
  const existing = await conn('scheduled_services')
    .where({ source_call_log_id: callId })
    .whereNot('status', 'cancelled')
    .orderBy('created_at', 'asc')
    .first('id', 'scheduled_date', 'window_start', 'window_end', 'technician_id');
  const dateStr = existing ? dateOnlyString(existing.scheduled_date) : null;
  if (!existing || !validDateOnly(dateStr) || !existing.window_start) return null;
  const windowStart = normalizeHourWindowStart(existing.window_start) || String(existing.window_start).slice(0, 5);
  return {
    id: existing.id,
    date: dateStr,
    windowStart,
    windowEnd: hourEndFromStart(windowStart, existing.window_end),
    technicianId: existing.technician_id || null,
    reusedExisting: true,
  };
}

function buildFlexTimeNote(flexSlot) {
  if (!flexSlot) return null;
  const range = flexSlot.dateTo && flexSlot.dateTo !== flexSlot.dateFrom
    ? `${flexSlot.dateFrom}..${flexSlot.dateTo}`
    : flexSlot.dateFrom;
  return `[AI auto-booked flex window: agreed ${range} (${flexSlot.preferredTimeOfDay}); auto-dispatch picked ${flexSlot.date} ${flexSlot.windowStart}.]`;
}

function linkageMatchesPrimary(linkageAddress, custGeo) {
  if (!linkageAddress || !linkageAddress.line1) return true;
  const { addressKey } = require('./customer-properties');
  const targetKey = addressKey({
    address_line1: linkageAddress.line1,
    address_line2: linkageAddress.line2 || null,
    city: linkageAddress.city || null,
    zip: linkageAddress.zip || null,
  });
  return Boolean(targetKey && targetKey === addressKey(custGeo));
}

async function resolveLinkageSnapshot(resolveLinkage) {
  if (typeof resolveLinkage !== 'function') return null;
  try {
    return await resolveLinkage();
  } catch {
    return null;
  }
}

async function resolveFlexCoordinates(conn, customerId, resolveLinkage) {
  const linkage = await resolveLinkageSnapshot(resolveLinkage);
  if (linkage && linkage.holdReason) return { lat: null, lng: null, zip: null };
  const linkageZip = (linkage && linkage.address && linkage.address.zip) || null;
  if (linkage && linkage.lat != null && linkage.lng != null) {
    return { lat: linkage.lat, lng: linkage.lng, zip: linkageZip };
  }
  if (!customerId) return { lat: null, lng: null, zip: linkageZip };
  const custGeo = await conn('customers').where({ id: customerId })
    .first('latitude', 'longitude', 'address_line1', 'address_line2', 'city', 'zip');
  const hasCustCoords = custGeo && custGeo.latitude != null && custGeo.longitude != null;
  const zip = linkageZip || (custGeo && custGeo.zip) || null;
  if (!hasCustCoords || !linkageMatchesPrimary(linkage && linkage.address, custGeo)) {
    return { lat: null, lng: null, zip: hasCustCoords ? linkageZip : zip };
  }
  return { lat: custGeo.latitude, lng: custGeo.longitude, zip };
}

function formatReusedFlexSlot(existing, candidate) {
  const bounds = candidate && candidate.bounds;
  return {
    ...existing,
    dateFrom: (candidate && candidate.dateFrom) || existing.date,
    dateTo: (candidate && candidate.dateTo) || existing.date,
    preferredTimeOfDay: (bounds && bounds.label) || 'any',
    technicianName: null,
  };
}

function flexTimeOfDayPreference(extraction, candidate) {
  const bounds = candidate && candidate.bounds;
  if (bounds && bounds.label) return bounds.label;
  const inferred = inferBoundsFromScheduling(extraction && extraction.scheduling);
  return inferred ? inferred.label : null;
}

function candidateBlackoutDates(opts, candidate) {
  const scheduling = opts.extraction && opts.extraction.scheduling;
  return normalizeBlackoutDates(candidate.blackoutDates || (scheduling && scheduling.blackout_dates));
}

async function resolveTechDisplayName(conn, technicianId) {
  if (!technicianId) return null;
  const tech = await conn('technicians').where({ id: technicianId }).first('name');
  return (tech && tech.name) || null;
}

/**
 * Resolve an existing call visit or pick an auto-dispatch slot inside the agreed flex window.
 * Keeps `call-recording-processor.js` orchestration concise and low-complexity.
 */
async function prepareFlexBookingForCall(opts = {}) {
  const conn = opts.conn || db;
  const existing = await resolveExistingFlexVisit(conn, opts.callId);
  if (existing) return { ok: true, flexSlot: formatReusedFlexSlot(existing, opts.candidate) };
  const { lat, lng, zip } = await resolveFlexCoordinates(conn, opts.customerId, opts.resolveLinkage);
  const catalog = opts.catalogRow || null;
  const candidate = opts.candidate || {};
  const selectFn = opts.selectSlotFn || selectAutoDispatchSlotForFlexCall;
  const picked = await selectFn({
    conn,
    lat,
    lng,
    zip,
    customerId: opts.customerId || null,
    leadId: opts.leadId || null,
    durationMinutes: (catalog && catalog.default_duration_minutes) || opts.defaultDurationMinutes || 60,
    serviceType: opts.serviceType,
    catalogRow: catalog,
    dateFrom: candidate.dateFrom,
    dateTo: candidate.dateTo,
    blackoutDates: candidateBlackoutDates(opts, candidate),
    preferredTimeOfDay: flexTimeOfDayPreference(opts.extraction, candidate),
    now: opts.now || new Date(),
  });
  if (!picked || !picked.slot) return { ok: false, reason: (picked && picked.reason) || 'no_eligible_slot' };
  const technicianName = await resolveTechDisplayName(conn, picked.slot.technicianId);
  return { ok: true, flexSlot: { ...picked.slot, technicianName } };
}

module.exports = {
  MAX_FLEX_RANGE_DAYS,
  SAME_DAY_BUFFER_MS,
  timeOfDayBounds,
  hasWeekendInRange,
  hasAgentCommitmentToBook,
  isFlexTimeCallEligible,
  selectAutoDispatchSlotForFlexCall,
  resolveExistingFlexVisit,
  buildFlexTimeNote,
  prepareFlexBookingForCall,
};
