const { correctEmailDomain, meetsConfidence } = require('../utils/email-typo-correction');
const { toE164, isLikelyE164, isImpossibleNanpPhone } = require('../utils/phone');
const { looksGarbledTranscriptEmail } = require('../utils/intake-normalize');
const { sameGmailInbox } = require('../utils/email-equivalence');
const { isExcludedLocality, isExcludedZip, sharedZipNeedsCity } = require('./excluded-localities');
const { isMultiHouseAddress, normalizeSwflTown, swflCitiesCorroborate, isRecognizedSwflTown, isServedServiceAreaZip } = require('./address-validation/shared-resolver');
const { sharedAddressResolverLive } = require('../config/feature-gates');
const { parseRawAddress, splitStreetLineUnit, splitUnitFirstLine, normalizeStreetLine, normalizeState, normalizeUnitLine, unitLineValueKey, unitAnywhereOnLine, STREET_SUFFIX_ALIASES } = require('../utils/address-normalizer');
const { isAuthorizedRodentInspectionArrangerBooking } = require('./call-realtor-buyer');

// Owner ruling 2026-09-30: DeSoto County (Arcadia) is NOT served; owner ruling
// 2026-10-22: the city of Punta Gorda (inside Charlotte County) is NOT served, and
// a place can be held until a second technician is hired
// (services/excluded-localities.js). The three
// served counties plus the south-Hillsborough towns (config/locations.js
// SOUTH_HILLSBOROUGH_CITIES, city-keyed, not county-keyed) are the footprint.
const SERVICE_AREA_COUNTIES = new Set(['Manatee', 'Sarasota', 'Charlotte']);

// A reachable number, not a withheld-caller-ID placeholder. Twilio delivers
// blocked/unavailable caller ID as text ("anonymous", "unknown", "restricted",
// "unavailable") rather than a dialable E.164, so "truthy" is not enough — we
// require at least 10 digits before treating an ANI as a real callback number.
// An impossible NANP number (a spoken "173-303-8616") has the digits but no
// line behind it: it is never dialable, so a spoken callback like that never
// counts as a way to reach the caller. The ten-digit floor matches the shared
// phone utilities (toE164, isLikelyE164, comparablePhoneKey): a number they
// cannot normalize must not count as reachable here either.
function isDialablePhone(value) {
  if (!value) return false;
  if (isImpossibleNanpPhone(value)) return false;
  return String(value).replace(/\D/g, '').length >= 10;
}

// Pure predicate: did THIS caller disclaim the ANI as not their own with no
// spoken callback number backing it up? Single source of truth (schema
// 1.14.0) — computeDeterministicTriageFlags derives callback_number_needed
// from it, and every other consumer that needs the same fact (the
// crm_notes stamp in extraction-compat.js, the CSR-coaching addendum in
// csr-coach.js) calls this instead of re-deriving the condition, so a
// future refinement here can't silently desync from the flag.
//
// Requires EVIDENCE of a DIFFERENT callback number (Codex round-1 P1,
// tightened round 8 P1). A schema-valid model response can set
// caller_id_disclaimed:true and still put the disclaimed ANI in phone_e164 —
// under phone_source 'caller_id' (the model recording caller ID), and ALSO
// under 'spoken'/'both' when the caller simply repeats the shared office
// number aloud while saying it isn't theirs (the schema defines 'both' as a
// spoken number that MATCHES the ANI). Neither is a replacement callback:
// treating it as one cleared the flag, so no card and no hold, and the
// confirmation/reminder SMS went to the exact number the caller disclaimed.
//
// The disclaimer is therefore unresolved (returns true) unless phone_e164
// is a real, dialable number AND:
//   - with a dialable ANI (opts.ani): phone_e164 is DISTINCT from it, both
//     normalized to E.164 — whatever phone_source says. A number within one
//     or two digits of the ANI counts as the SAME number (the processor's
//     resolveCallContactPhone keeps the ANI for such a near miss, so the
//     SMS would go to the disclaimed number anyway).
//   - with no dialable ANI to compare (nothing to repeat aloud): the
//     round-1 rule stands — phone_source 'spoken'/'both' counts as a
//     callback the caller spoke; 'caller_id'/unknown fails closed to
//     "still needed".
function comparablePhoneKey(value) {
  const e164 = toE164(value);
  if (typeof e164 === 'string' && isLikelyE164(e164)) return e164.replace(/\D/g, '');
  const digits = String(value || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits : null;
}

// Same rule as call-recording-processor.js's phoneNearMissOfAni: equal
// length, same prefix, last 7 digits differing in 1–2 places.
function nearMissPhoneKeys(a, b) {
  if (!a || !b || a === b || a.length !== b.length || a.length < 10) return false;
  if (a.slice(0, -7) !== b.slice(0, -7)) return false;
  let diff = 0;
  for (let i = 1; i <= 7; i += 1) if (a[a.length - i] !== b[b.length - i]) diff += 1;
  return diff > 0 && diff <= 2;
}

function sameCallbackAsAni(phone, ani) {
  const a = comparablePhoneKey(phone);
  const b = comparablePhoneKey(ani);
  if (!a || !b) return true; // uncomparable — fail closed to "same"
  return a === b || nearMissPhoneKeys(a, b);
}

function callerIdDisclaimedNeedsCallback(caller, opts = {}) {
  if (!caller || caller.caller_id_disclaimed !== true) return false;
  if (!isDialablePhone(caller.phone_e164)) return true;
  const ani = opts.ani;
  if (isDialablePhone(ani)) return sameCallbackAsAni(caller.phone_e164, ani);
  return !(caller.phone_source === 'spoken' || caller.phone_source === 'both');
}

// The extraction to read ani_cannot_text / text_phone_e164 from: only a VALID V2 payload speaks for
// them. A schema_failed / normalization_failed payload is stored raw for audit but must never arm the
// number-wide SMS hold, file the card or raise the flag, in shadow or enforce mode.
function noTextSafeExtraction(v2Result, extraction = v2Result?.extraction) {
  if (!extraction || v2Result?.status === 'valid') return extraction;
  const caller = extraction.caller;
  if (!caller || (caller.ani_cannot_text == null && caller.text_phone_e164 == null)) return extraction;
  // The model's own callback_number_needed flag rides along: on a failed payload it can only be
  // justified by a disclaimer (caller_id_disclaimed true); otherwise it came from the no-text claim
  // being cleared here and must go with it, or the shadow bridge arms the hold anyway (codex r14 P1).
  const flags = Array.isArray(extraction.triage_flags) && caller.caller_id_disclaimed !== true
    ? extraction.triage_flags.filter((f) => f !== 'callback_number_needed') : extraction.triage_flags;
  return { ...extraction, triage_flags: flags, caller: { ...caller, ani_cannot_text: null, text_phone_e164: null } };
}

// True only for an explicit ani_cannot_text (schema 1.28.0). One reader for the hold, the
// card dedupe and the booking-link skip.
function aniCannotText(caller) {
  return !!caller && caller.ani_cannot_text === true;
}

// The card for a no-text line is text_number_differs, which carries both numbers and the
// ask. callback_number_needed also fires for the hold, but its card would say the same
// thing twice (and its Resolve means "this number is fine to text"), so it is dropped
// unless the caller ALSO disclaimed the number.
function aniCannotTextOnly(extraction) {
  const caller = extraction?.caller;
  // Any caller_id_disclaimed keeps the callback card: its hold rests on the ANI comparison, and its
  // Resolve is the only release for it.
  return aniCannotText(caller) && caller.caller_id_disclaimed !== true;
}

// The callback_number_needed flag: the caller disclaimed the number, or said the line cannot get texts.
function callbackNumberNeeded(caller, opts) {
  return callerIdDisclaimedNeedsCallback(caller, opts) || aniCannotText(caller);
}

// Cards this extraction does not need (see aniCannotTextOnly), and whether the bridge files the
// callback_number_needed card for the flags it was handed.
function noTextDroppedCards(extraction) {
  return aniCannotTextOnly(extraction) ? ['callback_number_needed'] : [];
}
function callbackCardWanted(flags, extraction) {
  return flags.includes('callback_number_needed') && !aniCannotTextOnly(extraction);
}

// Role/shared mailboxes whose local-part legitimately won't contain a person's
// name — don't treat these as a name↔email mismatch.
const GENERIC_EMAIL_LOCALPARTS = new Set([
  'info', 'office', 'sales', 'admin', 'contact', 'support', 'service',
  'billing', 'accounts', 'accounting', 'hello', 'noreply', 'mail', 'email',
]);

// Common, non-name mailbox affixes. A delimited segment that is one of these
// is NOT evidence of a different person (jsmith.home@, maria.work@).
const NON_NAME_EMAIL_AFFIXES = new Set([
  'home', 'work', 'family', 'personal', 'official', 'real', 'team', 'group',
  'online', 'here', 'only', 'usa', 'dev', 'biz', 'llc', 'inc', 'mail', 'email',
]);
const EMAIL_PREFIX_NAME_EQUIVALENTS = new Map([
  ['ronnie', 'ronni'],
]);

function nameTokenMatchesEmailLocal(token, local) {
  const t = String(token || '').replace(/[^a-z]/g, '');
  if (t.length < 3) return false;
  if (local.includes(t)) return true;

  // Known spoken/extracted spelling drift from reviewed call ground truth:
  // Ronni is often extracted as Ronnie while the email remains ronnir.
  const equivalentPrefix = EMAIL_PREFIX_NAME_EQUIVALENTS.get(t);
  if (equivalentPrefix && local.startsWith(equivalentPrefix)) {
    return true;
  }

  return false;
}

// Detects when the extracted caller name is NOT corroborated by the email's
// local-part — e.g. spoken "Jeanette" with email gennettryan@ (really Ryan
// Gennett). We do NOT guess the right name (email-based inference is
// unreliable); we only flag the contradiction so it routes to name_review
// instead of auto-booking a name we can't corroborate. Conservative: skips
// when there's no usable name, no name-shaped email, or a generic mailbox.
function hasNameEmailMismatch(caller = {}) {
  const email = String(caller.email || '').toLowerCase();
  const at = email.indexOf('@');
  if (at < 1) return false;
  const localRaw = email.slice(0, at);              // keep separators for (2)
  const local = localRaw.replace(/[^a-z]/g, '');
  if (local.length < 4) return false;            // too short to reason about
  if (GENERIC_EMAIL_LOCALPARTS.has(local)) return false;
  // Multi-segment role mailbox with no personal name at all (office.sales@,
  // sales.support@): every delimited segment is a role/affix word. The collapsed
  // form ("officesales") isn't an exact generic match, so guard it here before
  // the zero-token check below would wrongly flag a clean shared-mailbox booking.
  const localSegments = localRaw.split(/[^a-z]+/).filter((s) => s.length >= 2);
  if (localSegments.length > 0
    && localSegments.every((s) => GENERIC_EMAIL_LOCALPARTS.has(s) || NON_NAME_EMAIL_AFFIXES.has(s))) {
    return false;
  }
  const tokens = [...new Set(
    [caller.first_name, caller.last_name, caller.name_full]
      .filter(Boolean)
      .flatMap((n) => String(n).toLowerCase().split(/\s+/))
      .map((t) => t.replace(/[^a-z]/g, ''))
      .filter((t) => t.length >= 3)
  )];
  if (tokens.length === 0) return false;          // no usable name to check

  const present = tokens.filter((t) => nameTokenMatchesEmailLocal(t, local));

  // (1) Not one extracted name token appears anywhere → uncorroborated name.
  // This is what caught the real incident (spoken "Jeanette", surname extracted
  // as null, email gennettryan@ — "jeanette" appears nowhere).
  if (present.length === 0) return true;

  // (2) A separator-delimited segment names someone else. Only act on EXPLICIT
  // boundaries (john.smith@, j_smith@, maria-rodriguez@): a delimited segment of
  // name length (>=4) that matches no extracted token — and isn't a known
  // mailbox affix (home/work/family/...) — while an extracted token is still
  // missing means the email encodes a different name than we captured.
  // We deliberately do NOT mine separator-less concatenations (jsmithhome,
  // gennettryan): once a token is a substring, "home" vs "ryan" can't be told
  // apart from an affix without a name dictionary, and over-triaging common
  // first-initial+surname+suffix mailboxes costs more than missing a rare
  // concatenated typo — a wholly wrong name is already caught by (1).
  if (present.length < tokens.length) {
    const foreignSegment = localRaw
      .split(/[^a-z]+/)
      .filter((seg) => seg.length >= 4
        && !NON_NAME_EMAIL_AFFIXES.has(seg)
        && !GENERIC_EMAIL_LOCALPARTS.has(seg)) // a delimited role mailbox (office.john@) is not a name
      .some((seg) => !tokens.some((t) => nameTokenMatchesEmailLocal(t, seg) || seg.includes(t) || t.includes(seg)));
    if (foreignSegment) return true;
  }
  return false;
}

function editDistance(a, b) {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = prev[j];
      prev[j] = Math.min(above + 1, prev[j - 1] + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
      diagonal = above;
    }
  }
  return prev[b.length];
}

// The model sometimes "corrects" an email that the caller only SAID so that it matches
// the name the caller SPELLED: the transcript reads "<word> at outlook.com", the spelled
// surname is one letter away from <word>, and the extraction carries the surname as the
// email. hasNameEmailMismatch then sees a name and an email that agree, and the conflict
// the transcript holds never reaches the office. On the reviewed call that showed this,
// gpt-5.6-sol made the change in about half of its runs, and three prompt wordings (keep
// the email as heard / use the spelled name / both with the example rewritten) did not
// make it choose one way (3 to 5 of 8 runs each, 2026-10-09). So the server reads the
// transcript.
//
// True only when ALL hold:
//   - the transcript says the email's domain after a single word ("<word> at outlook",
//     "<word>@outlook") at least once;
//   - the extracted local part is NOT what stands before the domain in any of those
//     places. Letters and digits are compared with everything else removed, so an email
//     spelled letter by letter ("j, a, n, e at ...") counts as said;
//   - one of those words is 1 or 2 letters away from the extracted local part, and the
//     change is what made the email agree with the name: the extracted local part
//     holds a caller name token that the said word does not hold.
// The model stays free to build an email from spelled letters, from phonetic markers
// and from "my first name dot my last name": none of those leaves a near-identical
// word before the domain. A local part that only adds letters around the said word
// ("j" + "smith") is not a rewrite either. Without a transcript the answer is false.
// Measured on 60 days of stored calls (151 with an email, 2026-10-09): it fires on 2.
// Wide enough for a surname spelled with a marker word on every letter.
const EMAIL_SAID_CONTEXT_CHARS = 400;
const PHONETIC_MARKER_RE = /\b([a-z0-9])[\s,]+(?:as in|like in|as|like|for)\s+[a-z]+\b[\s,.]*/g;
function emailRewrittenFromSpoken(caller = {}, transcript = '') {
  const email = String(caller.email || '').toLowerCase();
  const at = email.indexOf('@');
  if (at < 1 || !transcript) return false;
  const local = email.slice(0, at).replace(/[^a-z0-9]/g, '');
  const domainLabel = email.slice(at + 1).split('.')[0].replace(/[^a-z0-9-]/g, '');
  if (local.length < 4 || domainLabel.length < 2) return false;
  const nameTokens = [caller.first_name, caller.last_name, caller.name_full]
    .filter(Boolean)
    .flatMap((n) => String(n).toLowerCase().split(/\s+/))
    .map((t) => t.replace(/[^a-z]/g, ''))
    .filter((t) => t.length >= 3 && local.includes(t));
  if (nameTokens.length === 0) return false;

  const text = String(transcript).toLowerCase();
  const saidDomain = new RegExp(`(?:@|\\bat\\s+)${domainLabel}\\b`, 'g');
  let sawNearWord = false;
  for (let m = saidDomain.exec(text); m; m = saidDomain.exec(text)) {
    const rawBefore = text.slice(Math.max(0, m.index - EMAIL_SAID_CONTEXT_CHARS), m.index);
    // "H as in hotel", "b like in boy", "v for victor": keep the letter, drop the marker
    // word, so a phonetic spelling counts as said (codex #6247 r1 P2).
    const before = rawBefore.replace(PHONETIC_MARKER_RE, '$1 ');
    if (before.replace(/[^a-z0-9]/g, '').endsWith(local)) return false;
    const word = (rawBefore.trim().split(/\s+/).pop() || '').replace(/[^a-z0-9]/g, '');
    if (word.length < 4 || local.includes(word) || word.includes(local)) continue;
    const distance = editDistance(word, local);
    if (distance >= 1 && distance <= 2 && nameTokens.some((t) => !word.includes(t))) sawNearWord = true;
  }
  return sawNearWord;
}

// Normalized lookup: lowercase, " county" suffix stripped, whitespace collapsed.
const SERVICE_AREA_COUNTIES_NORMALIZED = new Set(
  [...SERVICE_AREA_COUNTIES].map((c) => normalizeCounty(c))
);

function normalizeCounty(value) {
  if (!value) return null;
  return String(value)
    .toLowerCase()
    .replace(/\s+county\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim() || null;
}

function isInServiceAreaCounty(county) {
  const normalized = normalizeCounty(county);
  return normalized !== null && SERVICE_AREA_COUNTIES_NORMALIZED.has(normalized);
}

// 0.5 is the prompt rubric's "very uncertain" boundary. The old 0.7 sat in
// the "inferred with reasonable confidence" band and, combined with a rubric
// that scored completeness rather than fidelity, flagged 19 clear calls in
// the 2026-09-02..08 audit (short calls with no address to extract scored
// 0.05-0.45). The rubric now scores only what was returned; this threshold
// catches genuinely garbled extractions, not short ones.
const DEFAULT_CONFIDENCE_THRESHOLD = 0.5;
const DEFAULT_ADDRESS_CONFIDENCE_THRESHOLD = 0.6;

// Relationships that make the caller a third party to the property. 'owner'
// is the account holder; 'unknown' is NOT non-owner (owner ruling
// 2026-07-31, call a771fa15) — most homeowners never state "it's my house",
// so the model returns 'unknown' plus on_site_authorization=false and the
// pair used to hard-block every ordinary call (31 of 65 processed calls in
// the 2026-09-02..08 audit, none of them a real third party). A spouse or
// partner on the household is an authorized party for pest service, not a
// stranger arranging it for someone else, so it is owner-equivalent here.
const OWNER_EQUIVALENT_RELATIONSHIPS = new Set(['owner', 'spouse_partner', 'unknown']);
function isExplicitlyNonOwner(relationship) {
  const r = String(relationship || 'unknown').trim().toLowerCase() || 'unknown';
  return !OWNER_EQUIVALENT_RELATIONSHIPS.has(r);
}

// The model emits triage_flags of its own (same vocabulary). A model-emitted
// caller_not_authorized is only as good as the relationship it rests on:
// when the caller is not explicitly a third party, drop it so the merge
// cannot reintroduce the block the deterministic pass no longer raises.
function suppressUnsupportedModelFlags(modelFlags, extraction, opts = {}) {
  const flags = Array.isArray(modelFlags) ? modelFlags : [];
  if (!flags.includes('caller_not_authorized')) return flags;
  if (isExplicitlyNonOwner(extraction?.caller?.relationship_to_property)) {
    if (isAuthorizedThirdPartyBooking(extraction, opts)) {
      return flags.filter((f) => f !== 'caller_not_authorized');
    }
    return flags;
  }
  return flags.filter((f) => f !== 'caller_not_authorized');
}

// A WDO inspection is identified the same way call-recording-processor.js's
// catalog anchoring does: the V2 structured category ('wdo') OR the specific
// catalog service name containing "WDO" (the "WDO Inspection Service" row —
// see project-types.js's wdo_inspection.defaultTitle and
// call-recording-processor.js's WDO_KEYWORDS_* / catalog list). Matching on
// the word boundary rather than an exact string tolerates minor model
// rephrasing ("WDO Inspection", "WDO Report") without matching an unrelated
// service that merely mentions "wdo" mid-word (there is none in the catalog,
// but \b keeps this future-proof).
//
// specific_service_name is free-text model output, not a catalog key — a
// lender/realtor call the model itself labels "WDO Treatment Service" or
// "Wood-Destroying Organism Treatment" matched the bare identity regex below
// and, through isAuthorizedWdoArrangerBooking, cleared caller_not_authorized
// on a third party's TREATMENT request (codex #4890 post-merge review P1).
// The owner ruling covers only an INSPECTION/report arranged for a lender or
// closing. A treatment-word blocklist kept missing inflections ("treatments",
// "retreatment", "tented", "baited" — codex #4966 r2 P1), so the name is now
// an ALLOWLIST: after normalizing case and punctuation it must be exactly a
// WDO inspection name ("WDO", "WDO Inspection", "WDO Inspection Service",
// "Wood-Destroying Organism (WDO) Inspection", optionally "report"/"letter"/
// "clearance letter"/"certificate"). Any other word anywhere fails closed.
// There is no catalog service_key here (this predicate is pure over the
// extraction, by design — see isAuthorizedWdoArrangerBooking's no-clock
// note). The coarse 'wdo' category below is schema-enumerated
// (call-extraction.persisted.schema.json), not free text, and that enum has
// no WDO-treatment value (WDO treatment is categorized 'termite'), so it
// stays a safe inspection-only signal on its own.
const WDO_INSPECTION_NAME_RE = /^(?:wdo|wood destroying organisms?(?: wdo)?)(?: inspection)?(?: service| report| letter| clearance(?: letter)?| certificate)?$/;
function normalizeWdoServiceName(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}
function isWdoInspectionRequest(serviceRequest = {}) {
  // The extraction's own intent must be an inspection: a treatment (or any
  // other) intent paired with a catalog-looking "WDO Inspection Service" name
  // is a model-field inconsistency and fails closed (codex #4966 r1 P1).
  if (serviceRequest?.service_intent !== 'inspection_only') return false;
  // A named specific service is the booking's final choice
  // (resolveCallBookingCatalogService), so when one is present it must itself
  // be the WDO row — the coarse category cannot override a contradictory pick
  // like "Termite Inspection Service" (codex #4890 r6 P1).
  const specific = String(serviceRequest?.specific_service_name || '').trim();
  if (specific) {
    // The acronym or the spelled-out form ("Wood-Destroying Organism
    // Inspection"), the same equivalence service-normalizer.js uses (codex
    // #4890 r7 P2).
    return WDO_INSPECTION_NAME_RE.test(normalizeWdoServiceName(specific));
  }
  return serviceRequest?.primary_service_category === 'wdo';
}

// Owner ruling 2026-09-26 (call 17ed9362): a lender or realtor ARRANGING a
// WDO inspection is an authorized caller when staff agreed the time on the
// call — the same bar a homeowner's own booking meets (scheduling.status
// 'confirmed' with a real confirmed_start_at). This is deliberately narrower
// than, and independent of, the general agent-commitment demotion
// (hasAgentCommittedEvidence): it does not touch that closed-vocabulary
// transcript-grounding grammar, which still guards every OTHER third-party
// case (family members, property managers, tenants) — a lender/realtor
// arranging a WDO refinance/closing inspection is a routine, recognized
// professional relationship to the property that the office does not need
// an agent-spoken confirmation quote to trust.
//
// A buyer under contract ordering their own WDO inspection is covered too
// (owner ruling 2026-09-26, the rulebook's "WDO buyers" decision). Schema
// 1.15.0 gave buyers their own relationship value, home_buyer. Before that
// they landed on 'other', which also covers strangers, so a rule keyed on
// 'other' could not tell them apart. The inspection-only and confirmed-time
// requirements below apply to buyers exactly as they do to lenders and
// realtors. Direction-independent by construction: this reads only the
// extraction (caller/service_request/scheduling), never call direction, so
// an outbound call with the identical extraction shape is authorized the
// same way an inbound one is.
const WDO_ARRANGER_RELATIONSHIPS = new Set(['real_estate_agent', 'lender', 'home_buyer']);
// Pure (no clock): the route decision must stay a function of the call so a
// force-reprocess under the same decision version reproduces it (codex #4890
// r6 P1). An elapsed agreed day is refused where the visit is WRITTEN — see
// slotElapsedAtBookingTime in call-recording-processor.js (codex #4890 r5 P1).
function isAuthorizedWdoArrangerBooking(extraction) {
  const relationship = String(extraction?.caller?.relationship_to_property || '').trim().toLowerCase();
  if (!WDO_ARRANGER_RELATIONSHIPS.has(relationship)) return false;
  if (!isWdoInspectionRequest(extraction?.service_request || {})) return false;
  const scheduling = extraction?.scheduling || {};
  return scheduling.status === 'confirmed' && !!scheduling.confirmed_start_at;
}

// Owner ruling 2026-09-28: a family member of the homeowner or resident
// (grandchild, child, parent, sibling, in-law, etc.) booking service AT THAT
// RELATIVE'S HOME, with a time CONFIRMED on the call, is an authorized
// caller — the office does not need the account holder on the line to trust
// a grandchild arranging pest control for their grandfather's house. Live
// miss (call f5a54dbd, 2026-09-28, inbound): the caller booked a paper-wasp
// nest knockdown at "my grandfather's house", confirmed Sun Oct 4 11am, and
// the booking blocked with routing.reason "triage_flags" /
// appointment_blocking_flags ["caller_not_authorized"] because schema
// pre-1.18.0 forced the caller onto relationship_to_property "other", which
// also covers strangers arranging service at a property they have no tie to.
// Schema 1.18.0 gives family callers their own value, family_member.
//
// Deliberately independent of isAuthorizedWdoArrangerBooking: it is not
// scoped to WDO inspections or to lenders/realtors/buyers — ANY service
// type qualifies, because the authorization here rests on the FAMILY
// relationship to the resident, not on a recognized professional role
// arranging a specific transaction. A spouse/partner is not a "family
// member" for this purpose — they ARE the household (OWNER_EQUIVALENT_
// RELATIONSHIPS already covers spouse_partner and never reaches this
// predicate at all).
//
// Pure (no clock), same discipline as isAuthorizedWdoArrangerBooking: the
// route decision must stay a function of the call so a force-reprocess
// under the same decision version reproduces it. The on-the-hour guard
// (confirmedStartOnTheHour) and the elapsed-slot guard
// (slotElapsedAtBookingTime, call-recording-processor.js) are NOT
// duplicated here — they are enforced centrally, after routing, for every
// allowed booking regardless of which authorization path cleared it (see
// the central on-the-hour gate and slotElapsedAtBookingTime call sites), so
// an unconfirmed-time or already-elapsed family booking still cannot
// auto-create a visit.
//
// An UNCONFIRMED family_member call (no scheduling.status === 'confirmed'
// and a real confirmed_start_at) keeps today's behavior: it still hard-
// blocks on caller_not_authorized like any other explicit third party,
// until staff (or a later call) actually agrees a time.
function isAuthorizedFamilyMemberBooking(extraction) {
  const relationship = String(extraction?.caller?.relationship_to_property || '').trim().toLowerCase();
  if (relationship !== 'family_member') return false;
  const scheduling = extraction?.scheduling || {};
  return scheduling.status === 'confirmed' && !!scheduling.confirmed_start_at;
}

function isAuthorizedThirdPartyBooking(extraction, opts = {}) {
  return isAuthorizedWdoArrangerBooking(extraction)
    || isAuthorizedFamilyMemberBooking(extraction)
    || isAuthorizedRodentInspectionArrangerBooking(extraction, opts);
}

function computeDeterministicTriageFlags(extraction, opts = {}) {
  if (!extraction || !extraction.meta) return [];

  const flags = [];
  const caller = extraction.caller || {};
  const property = extraction.property || {};
  const addr = property.service_address || {};
  const consent = extraction.consent || {};
  const scheduling = extraction.scheduling || {};
  const confidence = extraction.confidence || {};
  const sentiment = extraction.sentiment_and_lead || {};
  const history = extraction.customer_history || {};
  const overallThreshold = opts.confidenceThreshold || DEFAULT_CONFIDENCE_THRESHOLD;
  const addressThreshold = opts.addressConfidenceThreshold || DEFAULT_ADDRESS_CONFIDENCE_THRESHOLD;

  if (extraction.meta.is_voicemail) flags.push('voicemail');
  if (extraction.meta.is_spam) flags.push('spam_or_wrong_number');

  // Address flags. When Google Address Validation produced a decisive verdict
  // (opts.addressValidation), it is authoritative for both address validity and
  // service area — it supersedes the model's confidence guess and county string.
  // Otherwise (validation disabled, no address to check, or the API errored) we
  // fall back to the model/confidence signals.
  const av = opts.addressValidation || null;
  const avStatus = av?.status || null;
  const avDecisive = avStatus && avStatus !== 'not_attempted' && avStatus !== 'api_unavailable';

  if (avDecisive) {
    if (avStatus === 'out_of_service_area') {
      flags.push('out_of_service_area');
    } else if (avStatus === 'confirm_needed' || avStatus === 'missing_component' || avStatus === 'ambiguous') {
      flags.push('address_unverified');
    } else if (typeof confidence.service_address === 'number' && confidence.service_address < addressThreshold) {
      // AV accepted a REAL premise — but the model wasn't sure it heard the
      // right street. "Palm Ave" misheard as "Park Ave" validates cleanly at
      // the wrong (real) house; the model's low confidence was the only
      // signal, and it used to be discarded here. Advisory: the call still
      // auto-routes on AV's verdict, the office just reads the street back.
      flags.push('address_readback');
    }
    // validated_accept / corrected → clean, no blocking address flag (the
    // whole point: a corrected bad zip clears triage instead of holding the
    // call).

    // AV resolved the BUILDING but Google reports the unit designator
    // missing (condo/townhome address given without a unit). Advisory by
    // construction — deliberately NOT in BLOCKING_TRIAGE_FLAGS — because it
    // never stands alone: this shape always carries the unresolved status
    // above, whose address_unverified hold is what keeps the call in
    // review. (The call processor also refuses street recovery on this
    // shape, so the hold can never be swapped for an accepted wrong-parcel
    // verdict.) This flag only NAMES the specific ask behind that hold:
    // "which unit?" instead of "could not be verified".
    //
    // opts.canonicalRecord is the MERGED flat record the pipeline will
    // actually dispatch against. It must be consulted, not the extraction:
    // adoptV2PrimaryFields retains a V1 unit that V2 dropped for the same
    // address, so the AV verdict can report a missing subpremise the
    // canonical record already supplies (codex r16 P1). Omitting the opt
    // preserves the old behavior for callers with no merged record.
    // `inServiceArea === false` is checked as well as the status, not instead
    // of it: deriveStatus tests completeness BEFORE service area, so a
    // resolved PREMISE in an unsupported county returns `ambiguous` and never
    // reaches the out_of_service_area branch (codex r17 P2). Collecting a
    // unit cannot make an out-of-area building serviceable, so that ask is
    // busywork the office can never usefully perform.
    if (avStatus !== 'out_of_service_area'
        && av?.inServiceArea !== false
        && isMissingUnitNumber(av)
        && !(opts.canonicalRecord && recordCarriesUnit(opts.canonicalRecord))) {
      flags.push('missing_unit_number');
    }
  } else {
    if (!addr.street_line_1 && !addr.city && !addr.postal_code) {
      flags.push('missing_service_address');
    }
    if (typeof confidence.service_address === 'number' && confidence.service_address < addressThreshold) {
      flags.push('low_confidence_address');
    }
    if (addr.county && !isInServiceAreaCounty(addr.county)) {
      flags.push('out_of_service_area');
    } else if (isExcludedLocality(addr.city) || isExcludedZip(addr.postal_code)) {
      // Punta Gorda (owner ruling 2026-10-22) and any place held until a second technician is hired
      // (excluded-localities.js; none is held now) sit inside served counties, so the county check alone passes them.
      flags.push('out_of_service_area');
    } else if (sharedZipNeedsCity(addr.city, addr.postal_code)) {
      // A ZIP Punta Gorda shares with a served town, with no city: the area is unknown, so hold the address for review.
      flags.push('address_unverified');
    }
    // Validation was attempted with a real address but the API was unreachable.
    // Don't silently auto-route an address we couldn't verify — hold for review.
    if (avStatus === 'api_unavailable') {
      flags.push('address_validation_unavailable');
    }
  }

  if (scheduling.status === 'ambiguous') {
    flags.push('ambiguous_scheduling');
  }

  if (scheduling.status === 'reschedule_requested' || scheduling.status === 'canceled') {
    flags.push('reschedule_or_cancel');
  }

  if (consent.do_not_contact_request === true) {
    flags.push('do_not_contact_requested');
  }

  // caller.phone_e164 is the SPOKEN callback number — usually null because the
  // caller doesn't re-state their number. We almost always have the Twilio ANI
  // (passed as opts.contactPhone), so only flag when there's genuinely no way to
  // reach them. The ANI must be a DIALABLE number — a withheld caller ID arrives
  // as "anonymous"/"unknown" text, which must NOT count as reachable (else we'd
  // auto-route a customer we can't call or text back). Without the ANI threaded
  // in, this fired on nearly every inbound call and sent everything to triage.
  // A spoken number that is not dialable (an impossible NANP number such as a
  // 173 area code) is no better than none: the call-recording guard nulls it,
  // and a bare !phone_e164 test here would let an unusable spoken value hide
  // that neither it nor the ANI can reach the caller.
  if (!isDialablePhone(caller.phone_e164) && !isDialablePhone(opts.contactPhone)) {
    flags.push('caller_phone_missing');
  }

  // callback_number_needed (schema 1.14.0, live miss 2026-09-25, call
  // 6fee5f34: "this is our office line... I pick up, and then text"). The
  // caller explicitly disclaimed the ANI as NOT their own AND gave us no
  // spoken number to use instead — the only number on file is one we now
  // KNOW is wrong to text. Distinct from caller_phone_missing above, which
  // fires when there is no reachable number at all; here the ANI IS
  // dialable, it's just not this caller's. SMS-only: see SMS_ONLY_FLAGS /
  // ADVISORY_TRIAGE_FLAGS — the appointment still books, the confirmation/
  // reminder SMS leg holds. The predicate itself lives in
  // callerIdDisclaimedNeedsCallback (single source of truth — pre-push
  // review P1: the crm_notes stamp and CSR-coaching addendum call it too,
  // rather than re-deriving the condition).
  // ani_cannot_text (schema 1.28.0, owner ruling 2026-10-08, card-only): the caller said
  // the line they called from cannot get texts. Automation never texts a number the caller
  // dictated, so the call's texts to the ANI hold through this same flag; the
  // text_number_differs card (not a callback_number_needed card) asks the office to fix the
  // phones. Not caller_id_disclaimed: the caller still owns the line for calls.
  if (callbackNumberNeeded(caller, { ani: opts.contactPhone })) {
    flags.push('callback_number_needed');
  }

  if (hasNameEmailMismatch(caller) || emailRewrittenFromSpoken(caller, opts.transcript)) {
    flags.push('name_email_mismatch');
  }

  if (sentiment.lead_quality === 'spam_or_solicitation' || sentiment.lead_quality === 'wrong_number') {
    if (!flags.includes('spam_or_wrong_number')) flags.push('spam_or_wrong_number');
  }

  if (sentiment.lead_quality === 'out_of_service_area') {
    if (!flags.includes('out_of_service_area')) flags.push('out_of_service_area');
  }

  if (property.hoa_common_area_service === true) {
    flags.push('hoa_common_area_requires_approval');
  }

  if (history.prior_complaint_mentioned === true) {
    flags.push('prior_complaint_unresolved');
  }

  if (typeof confidence.overall === 'number' && confidence.overall < overallThreshold) {
    flags.push('low_extraction_confidence');
  }

  if (caller.on_site_authorization === false && isExplicitlyNonOwner(caller.relationship_to_property)
      && !isAuthorizedThirdPartyBooking(extraction, opts)) {
    flags.push('caller_not_authorized');
  }

  if (property.property_type === 'commercial' || property.hoa_common_area_service === true) {
    if (!flags.includes('hoa_common_area_requires_approval')) {
      flags.push('commercial_requires_quote');
    }
  }

  // Advisory identity signals — emitted here (not just in the shadow bridge) so
  // they survive once CALL_EXTRACTION_V2_DRIVES_ROUTING is promoted and the
  // bridge is guarded off. They are ADVISORY (see ADVISORY_TRIAGE_FLAGS): they
  // reach Needs Review but do NOT block an otherwise-routable appointment.
  if (caller.first_name && !String(caller.last_name || '').trim()
      && (sentiment.lead_quality === 'hot' || sentiment.lead_quality === 'warm')) {
    flags.push('missing_last_name');
  }
  if (detectRentalSignal({ extracted: { call_summary: extraction.meta.call_summary }, callerRelationship: caller.relationship_to_property })) {
    flags.push('rental_or_tenant_occupied');
  }
  // Multi-property + promised-quote signals — deterministic from the extraction
  // body so they reach Needs Review even when the model omitted the flag.
  // Both ADVISORY: they inform the office, never hold an appointment.
  if (Array.isArray(property.additional_properties) && property.additional_properties.length > 0) {
    flags.push('multi_property_call');
  }
  if (extraction.service_request?.quote_promised === true) {
    flags.push('quote_promised');
  }
  // A second person was named as a party to the service (realtor's buyer,
  // landlord's tenant) — deterministic from the extraction body. ADVISORY:
  // the office confirms their contact info; the booking itself is fine.
  const secondary = extraction.secondary_contact;
  if (secondary && (secondary.name_full || secondary.first_name || secondary.phone_e164 || secondary.email)) {
    flags.push('secondary_contact_captured');
  }

  // A decisive AV acceptance is authoritative for the address + service area —
  // drop any address flags reached above (incl. a lead_quality-sourced
  // out_of_service_area) so a verified in-area address is not held.
  return suppressAddressFlagsForAV(flags, opts.addressValidation);
}

const SMS_ONLY_FLAGS = new Set([
  'no_sms_consent_captured',
  'sms_consent_missing',
  // Disclaimed caller ID, no spoken callback (see computeDeterministicTriageFlags):
  // the SMS leg holds, never the appointment. Also registered in
  // ADVISORY_TRIAGE_FLAGS so it files a Needs Review card without holding
  // the booking; listed here too so a reader grepping SMS-blocking flags
  // finds it.
  'callback_number_needed',
]);

// Pure decision: does callback_number_needed hold the confirmation/reminder
// SMS leg for this call? Extracted so call-recording-processor.js's
// v2SmsBlocked assignment is unit-testable without a DB/LLM — mirrors
// checkTcpaConsent's own testability (call-routing-gates.js). Whatever TCPA
// consent decided, the caller told us the ANI reaches someone who isn't
// them, so it never overrides this hold.
function callbackNumberNeededBlocksSms(finalTriageFlags) {
  return Array.isArray(finalTriageFlags) && finalTriageFlags.includes('callback_number_needed');
}

// Advisory flags — they surface in the Needs Review inbox (informational: missing
// surname, rental/tenant-occupied, a second service address) but must NOT block
// an otherwise-routable appointment. Excluded from appointmentBlockingFlags.
const ADVISORY_TRIAGE_FLAGS = new Set([
  'missing_last_name',
  'rental_or_tenant_occupied',
  'second_service_address',
  // Recovered-street read-back reminder — informs the callback, never blocks
  // routing (the recovered premise passed Address Validation).
  'address_recovered',
  // AV accepted a real premise but the model's own address confidence was low
  // (possible valid-but-wrong-street mishear) — read the street back on the
  // confirmation call; never blocks the AV-approved routing.
  'address_readback',
  // AV resolved a multi-unit building given without its unit (missing
  // subpremise) — names the specific ask for the callback. The call is
  // already held by the address_unverified hard flag; this must not add a
  // second block.
  'missing_unit_number',
  // Caller discussed more than one property — the extra addresses are recorded
  // (customer_properties) / surfaced on the lead; the booked visit itself is fine.
  'multi_property_call',
  // Agent promised to send a quote after the call — work is owed to the caller,
  // but the appointment that was ALSO booked must still auto-route.
  'quote_promised',
  // A second contact (buyer/tenant/spouse) was named on the call — the office
  // confirms their info; never holds the appointment.
  'secondary_contact_captured',
  // Prior-complaint mention (owner ruling 2026-07-31): a returning customer
  // saying "last time the ants came back — can you come Tuesday at 10" is a
  // BOOKING, not a dispute. The card tells the office to review the history
  // before the visit; it never holds the appointment.
  'prior_complaint_unresolved',
  // Caller is also shopping competitor quotes — a SALES signal, not a safety
  // one: if they agreed to a time, book it and tell the office there's
  // competitive pressure. Advisory in the pre-refactor design too (the old
  // call-triage-safety.js ADVISORY set); blocking here was an unintended
  // regression, now pinned by the schema-classification contract test.
  'competing_quotes_active',
  // The caller disclaimed the ANI as not their own and gave no spoken
  // callback: booking proceeds (the ANI is the only key available), only
  // the SMS leg holds — see the SMS gate in call-recording-processor.js
  // and SMS_ONLY_FLAGS above. Never auto-resolved (not listed in
  // triage-auto-resolve.js): a "get a real callback number" ask is a
  // human-only verdict, same as missing_unit_number.
  'callback_number_needed',
  // Owner ruling 2026-09-26: nicknames, initials, and personal/work email
  // handles must not block anything, and every call-agent rule behaves the
  // same on outbound and inbound calls. name_email_mismatch still files the
  // name_review card (an uncorroborated name is worth a human look) but never
  // holds the appointment or the first-touch email.
  'name_email_mismatch',
]);

// Explicit allowlist of flags allowed to HOLD an appointment (owner ruling
// 2026-07-31): the model's triage_flags vocabulary evolves with the prompt/
// schema, and the previous advisory-blocklist design meant any NEW (or
// hallucinated) flag name silently blocked bookings. Flags outside every
// known set now demote to failedOpenFlags in canAutoRoute — advisory card
// files, booking proceeds. Sources of truth: the deterministic emitters
// above + the model-output schema triage_flags enum.
// Blocking flags that mean "someone must act on an existing visit". The
// enforce path opens call_log.review_status when one of these holds the
// call, so the change has a visible owner and not just a triage card.
const SCHEDULING_CHANGE_REVIEW_FLAGS = ['cancellation_request', 'reschedule_or_cancel', 'existing_appointment_coordination'];

const BLOCKING_TRIAGE_FLAGS = new Set([
  'out_of_service_area',
  'hoa_common_area_requires_approval',
  'commercial_requires_quote',
  'caller_not_authorized',
  'do_not_contact_requested',
  'address_unverifiable',
  'address_unverified',
  'missing_service_address',
  'low_confidence_address',
  'address_validation_unavailable',
  'low_extraction_confidence',
  'ambiguous_pest_or_service',
  'spam_or_wrong_number',
  'after_hours_emergency',
  'cancellation_request',
  'manual_review_requested',
  'ambiguous_scheduling',
  'reschedule_or_cancel',
  'existing_appointment_coordination',
  'voicemail',
  'caller_phone_missing',
]);

// Flags that mean "this is not a customer we should write to canonical tables."
// When any of these fire, skip customer upsert + lead creation entirely — the
// call is recorded in call_log + triage_items for audit, but does not pollute
// the customers/leads pipeline. Soft blocks (not_confirmed, ambiguous, hoa,
// caller_not_authorized, etc.) are still real prospects and DO create a
// customer/lead; they only block the appointment auto-creation.
const CANONICAL_WRITE_BLOCKING_FLAGS = new Set([
  'spam_or_wrong_number',
  'out_of_service_area',
  'do_not_contact_requested',
]);

// Cards nobody needs (2026-10-05 call-agent audit: 136 cards on 49 calls in a
// week, 4 worked by a person). The routing verdict is NOT changed — a call
// these rules quiet is still held from auto-booking exactly as before; only
// the Needs Review cards it would file are trimmed. Each rule is a shape the
// audit found filed with nothing for the office to do:
//   1. One scheduling change, one card. A cancellation files
//      cancellation_request; a reschedule files reschedule_or_cancel. The
//      catch-all existing_appointment_coordination (and, on a cancel, the
//      generic reschedule_or_cancel) said the same thing a second and third
//      time.
//   2. existing_appointment_coordination on a call that asked for no change
//      (scheduling.status none): "I'm out front", "running ten minutes
//      late", "what should I move before the treatment". The tech settled it
//      live. Promises made on such a call ("Adam will let you know when")
//      are tracked by call_commitments, which owns that follow-through.
//   3. Address cards on a call that asks for no visit and no quote (a
//      status check, a cancellation, a support question) AND states no
//      street: missing_service_address, and the model's address_unverifiable
//      when the call named no street. With no stated street nothing can be
//      backfilled onto the record, so the card is nobody's work. A stated
//      street keeps every address card (Step 3's backfill can copy it onto
//      an empty record, and only the card gets it reviewed). A new service
//      ask, a quote, or any time asked, offered or confirmed keeps them all.
//      out_of_service_area is never touched.
//   3b. address_unverifiable beside missing_service_address: the model's
//      flag repeats the deterministic one (no address was given at all), so
//      the second card is dropped; the routing verdict keeps both flags.
//   4. caller_not_authorized on a call that asked for no visit time (status
//      none / canceled) from a caller the owner treats as authorized: a
//      family member (owner ruling 2026-09-28), a client's own employee, or a
//      realtor / lender / buyer arranging a WDO inspection (owner ruling
//      2026-09-26). With no time asked there is nothing to authorize. Any
//      time requested, offered or confirmed keeps the card: there the flag
//      may still be the routing veto, and the card is the only trace of the
//      unbooked visit (confirmed family / WDO-arranger bookings are already
//      cleared upstream by isAuthorizedFamilyMemberBooking /
//      isAuthorizedWdoArrangerBooking). Tenants, property managers, HOA
//      members and "other" keep the card.
//   6. missing_last_name when the customer the call is linked to was on file
//      before the call and already has a real last name (2026-11-09 audit: 24
//      of 57 cards in 60 days; the extraction took the staff member's first
//      name, matched the customer's own first name, or a spouse called from
//      the customer's number). The record has a last name, so the card is
//      nobody's work. The caller decides lastNameOnFile (the pass's pre-call
//      customer, not one this call created, with a non-placeholder last name;
//      a failed read says false). Card only: the flag, the route decision and
//      the routing verdict are untouched.
const SCHEDULING_NO_ASK_STATUSES = new Set(['none', 'canceled']);
const EXISTING_SERVICE_INTENTS = new Set(['follow_up_existing_service', 'complaint_or_callback', 'cancellation_request']);
const NO_ASK_ADDRESS_CARDS = new Set(['address_unverifiable', 'missing_service_address']);
// The asks a return call would have answered. When the office's callback to a
// voicemail reached a solicitor (call_log.metadata.callback_verdict.spam, written
// by closeParentOnCallbackSpam), these cards are moot on the voicemail: the
// settlement resolves them, and a later reprocess of the voicemail files none
// of them again (codex #6271 r3). Cards that judge on-file data, authorization,
// email or a property role are human verdicts and are not in this set; nor is
// callback_number_needed: the caller said the inbound number was not theirs,
// so a callback to that number reaching a solicitor answers nothing (r4 P1).
// The processor applies this set at its card-filter sites; see
// callbackVerdictSpam there.
const CALLBACK_SPAM_MOOT_CODES = new Set([
  'missing_service_address', 'low_confidence_address', 'address_unverifiable',
  'address_unverified', 'address_validation_unavailable', 'address_not_validated',
  'missing_first_name', 'missing_last_name', 'missing_required_customer_fields',
  'not_confirmed', 'quote_promised',
  'ambiguous_pest_or_service', 'ambiguous_scheduling', 'low_extraction_confidence',
  'call_dropped_mid_intake',
]);
const AUTHORIZED_THIRD_PARTY_RELATIONSHIPS = new Set(['family_member', 'employee']);

function callMakesNoServiceAsk(extraction) {
  const status = String(extraction?.scheduling?.status || 'none');
  if (!SCHEDULING_NO_ASK_STATUSES.has(status)) return false;
  const sr = extraction?.service_request || {};
  if (sr.quote_requested === true || sr.quote_promised === true) return false;
  return !sr.service_intent || EXISTING_SERVICE_INTENTS.has(sr.service_intent);
}

// A pre-construction pre-treat (a new slab) has no unit to ask about,
// commercial jobs included (owner 2026-10-07): the advisory "which unit?"
// card is skipped. The caller decides preConstructionPretreat (every view of
// the call's service resolves to the allowlist, no condo/apartment wording);
// any address hold on the booking is unchanged. A named predicate keeps this
// decision out of dropUnneededCallCards' complexity.
function pretreatDroppedCards(preConstructionPretreat) {
  return preConstructionPretreat ? ['missing_unit_number'] : [];
}

// Rule 6 above, kept out of dropUnneededCallCards' complexity. The caller decides
// lastNameOnFile; only a literal true drops the card.
function lastNameOnFileDroppedCards(lastNameOnFile) {
  return lastNameOnFile === true ? ['missing_last_name'] : [];
}

// The cards that say the same thing as address_unverified: the model's own
// "could not verify the address" and the deterministic "no address given".
const ADDRESS_UNVERIFIED_PEERS = ['address_unverifiable', 'missing_service_address'];
// The 2026-10-19 audit rule, kept out of dropUnneededCallCards' complexity.
// `dropped` is what the rules before it already dropped.
function duplicateAddressCards(list, dropped) {
  // address_unverified, address_unverifiable and missing_service_address are
  // the same ask on one call (30 filed beside 54 and 53, 3 and 7 closed). One
  // address card per call, and the survivor is address_unverified: it is the
  // only one that carries the near-miss address candidates
  // (addressRecoveryPayload) staff act on (Codex #6347 r1). When an earlier
  // rule already dropped it, the peers stay, so the call never ends with none.
  // The routing verdict keeps every flag: nothing that blocks or allows a
  // booking changes.
  if (!list.includes('address_unverified') || dropped.has('address_unverified')) return [];
  return ADDRESS_UNVERIFIED_PEERS.filter((f) => list.includes(f));
}

// A job applicant or a vendor/partner on the line
// is not a customer: the cards that ask the office to finish a CUSTOMER record
// (service address, name, email read-back, SMS consent capture, an unconfirmed
// visit) have nothing to act on. Same shape as noActionCallCards: card codes
// only. The route decision, the flags and the routing verdict keep everything.
// `callback_number_needed`
// and `caller_phone_missing` are NOT here: the office needs a number to reach
// the applicant back. `caller_not_authorized` IS here: a vendor, lender or tax
// office is not a customer who must be authorized to book (2026-11-04 audit: 6
// vendor/applicant calls filed blocking address or authorization cards).
const THIRD_PARTY_CALL_NATURES = new Set(['job_applicant', 'vendor_or_partner']);
const THIRD_PARTY_CUSTOMER_ONLY_CARDS = Object.freeze([
  'missing_service_address', 'low_confidence_address', 'missing_unit_number',
  'address_unverified', 'address_unverifiable', 'address_validation_unavailable',
  'address_not_validated', 'address_readback', 'address_recovered', 'out_of_service_area',
  'second_service_address', 'multi_property_call',
  'missing_first_name', 'missing_last_name', 'missing_required_customer_fields', 'name_email_mismatch',
  'email_unverified', 'email_invalid',
  'no_sms_consent_captured', 'sms_consent_missing',
  'not_confirmed', 'ambiguous_scheduling', 'caller_not_authorized',
]);

function isThirdPartyCallNature(extraction) {
  return THIRD_PARTY_CALL_NATURES.has(extraction?.call_nature);
}

// The intents the model files by default on applicant and vendor calls. They
// say nothing about a property service by themselves (2026-11-04 audit: 4 of 6
// vendor/applicant calls carried 'inspection_only', 1 'quote_only', with no
// service category, pest or address).
const THIRD_PARTY_DEFAULT_INTENTS = new Set(['quote_only', 'inspection_only']);

// Any sign the call is about a property: a service category beyond 'other', a
// pest, or a stated service address (street, city, postal code or raw text).
function thirdPartyCallHasPropertyServiceEvidence(extraction) {
  const sr = extraction?.service_request || {};
  const category = String(sr.primary_service_category || '').trim();
  if (category && category !== 'other') return true;
  if (Array.isArray(sr.secondary_categories) && sr.secondary_categories.length) return true;
  if (Array.isArray(sr.pests_observed) && sr.pests_observed.length) return true;
  const addr = extraction?.property?.service_address || {};
  return [addr.street_line_1, addr.city, addr.postal_code, addr.raw_text]
    .some((part) => String(part || '').trim());
}

// PROMISE SLA (recordCallCommitments' thirdPartyCall flag): a third-party call
// asks no service of its own only when it carries no scheduling, no quote or
// price evidence and no service intent beyond the 'quote_only' default the model
// files on applicant and vendor calls (AGENTS.md: address cards drop on the
// service ask, never on a nature label alone). Unlike callMakesNoServiceAsk, an
// existing-service intent (a callback, a complaint, a cancellation) IS a service
// ask here: those promises keep their SLA tracking. An applicant who asks for
// service at their own home keeps every card. This is the wide, promise-keeping
// test; the card filter uses the narrower thirdPartyCallNeedsNoCustomerCards.
function thirdPartyCallMakesNoServiceAsk(extraction) {
  const status = String(extraction?.scheduling?.status || 'none');
  if (!SCHEDULING_NO_ASK_STATUSES.has(status)) return false;
  const sr = extraction?.service_request || {};
  if (sr.quote_requested === true || sr.quote_promised === true || sr.price_discussed === true) return false;
  return !sr.service_intent || sr.service_intent === 'quote_only';
}

// CARDS ONLY (thirdPartyCustomerOnlyCards): the customer-record cards have
// nothing to act on when the call carries no scheduling, no quote ask and no
// property-service evidence, whatever default intent the model filed. The
// 'quote_only' and 'inspection_only' defaults do not count as an ask, and
// price_discussed does not count without a category, pest or address (a
// technician's own pay is not a service price). It differs from
// thirdPartyCallMakesNoServiceAsk on purpose: a staff promise on such a call
// (a tax office's callback request) still keeps its follow-up tracking. Any
// other intent (new service, an existing-service callback, complaint or
// cancellation) is an ask and keeps the cards.
function thirdPartyCallNeedsNoCustomerCards(extraction) {
  const status = String(extraction?.scheduling?.status || 'none');
  if (!SCHEDULING_NO_ASK_STATUSES.has(status)) return false;
  const sr = extraction?.service_request || {};
  if (sr.quote_requested === true || sr.quote_promised === true) return false;
  if (thirdPartyCallHasPropertyServiceEvidence(extraction)) return false;
  return !sr.service_intent || THIRD_PARTY_DEFAULT_INTENTS.has(sr.service_intent);
}

function thirdPartyCustomerOnlyCards(extraction) {
  if (!isThirdPartyCallNature(extraction)) return [];
  if (!thirdPartyCallNeedsNoCustomerCards(extraction)) return [];
  return [...THIRD_PARTY_CUSTOMER_ONLY_CARDS];
}

function isServedStreetlessCity(rawCity) {
  if (!rawCity) return true;
  return isRecognizedSwflTown(rawCity) && !isExcludedLocality(rawCity) && !isExcludedLocality(normalizeSwflTown(rawCity));
}

function isServedStreetlessZip(rawZip) {
  if (!rawZip) return true;
  return isServedServiceAreaZip(rawZip) && !isExcludedZip(rawZip);
}

function streetlessCityZipConsistent(rawCity, rawZip) {
  if (!rawCity || !rawZip) return true;
  const { zipToCity } = require('../utils/zip-to-city');
  const primary = zipToCity(rawZip);
  return Boolean(primary && swflCitiesCorroborate(rawCity, primary, rawZip));
}

function isInAreaStreetlessLocalityCard(extraction, status, statedStreet) {
  if (!sharedAddressResolverLive() || statedStreet || status === 'confirmed') return false;
  const sa = extraction?.property?.service_address || {};
  const state = normalizeState(sa.state);
  if (state && state !== 'FL') return false;
  const rawCity = String(sa.city || '').trim();
  const rawZip = String(sa.postal_code || '').trim();
  return [
    Boolean(rawCity || rawZip),
    isServedStreetlessCity(rawCity),
    isServedStreetlessZip(rawZip),
    !sharedZipNeedsCity(rawCity, rawZip),
    streetlessCityZipConsistent(rawCity, rawZip),
  ].every(Boolean);
}

const NON_BOOKING_REDUNDANT_AUTH_RELATIONSHIPS = new Set(['home_buyer', 'real_estate_agent', 'lender', 'property_manager', 'other', 'family_member', 'employee']);

const QUOTE_DROP_AUTH_STATUSES = new Set(['requested']);

function isDefaultNoAskAuthDrop(status, relationship, extraction) {
  if (!SCHEDULING_NO_ASK_STATUSES.has(status)) return false;
  if (AUTHORIZED_THIRD_PARTY_RELATIONSHIPS.has(relationship)) return true;
  return WDO_ARRANGER_RELATIONSHIPS.has(relationship) && isWdoInspectionRequest(extraction?.service_request || {});
}

const EXPLICIT_DAYPARTS = new Set(['morning', 'afternoon', 'evening']);
const TIME_SENSITIVE_URGENCY = new Set(['emergency_same_day', 'within_48_hours', 'within_one_week']);

function hasOutstandingSchedulingWindow(sched = {}, extraction = null) {
  const pref = String(sched.preferred_time_of_day || '').trim().toLowerCase();
  const notes = String(sched.scheduling_notes_raw || '').trim();
  const urgency = String(extraction?.service_request?.urgency || '').trim().toLowerCase();
  return [
    sched.agent_committed_booking, sched.caller_accepted_slot,
    sched.confirmed_start_at, sched.proposed_start_at,
    sched.requested_date_range_start, sched.requested_date_range_end,
    sched.callback_window_start, sched.callback_window_end,
    sched.follow_up_start_at, sched.follow_up_mentioned === true,
    notes, EXPLICIT_DAYPARTS.has(pref), TIME_SENSITIVE_URGENCY.has(urgency),
    Array.isArray(sched.blackout_dates) && sched.blackout_dates.length > 0,
  ].some(Boolean);
}

function survivingVisibleSiblings({ list, dropped, extraction, canonicalStreet, callbackSpam = false }) {
  const laterDropped = new Set([
    ...noActionCallCards(extraction, { canonicalStreet }),
    ...thirdPartyCustomerOnlyCards(extraction),
    ...(callbackSpam ? CALLBACK_SPAM_MOOT_CODES : []),
  ]);
  return list.filter((f) => f !== 'caller_not_authorized' && !dropped.has(f) && !laterDropped.has(f) && !SMS_ONLY_FLAGS.has(f));
}

function shouldDropRedundantAuthCard({ status, relationship, extraction, list, dropped, canonicalStreet, callbackSpam }) {
  if (isDefaultNoAskAuthDrop(status, relationship, extraction)) return true;
  if (!NON_BOOKING_REDUNDANT_AUTH_RELATIONSHIPS.has(relationship)) return false;
  const otherVisible = survivingVisibleSiblings({ list, dropped, extraction, canonicalStreet, callbackSpam });
  if (!otherVisible.length) return false;
  if (status === 'none') return true;
  const sched = extraction?.scheduling || {};
  return QUOTE_DROP_AUTH_STATUSES.has(status)
    && !hasOutstandingSchedulingWindow(sched, extraction)
    && !hasIndependentBookingCommitment(extraction)
    && otherVisible.includes('quote_promised');
}

const BOOKING_COMMITMENT_INTENTS = new Set(['active_infestation_treatment', 'preventative_one_time', 'follow_up_existing_service', 'inspection_only']);

const ACCEPTED_RESPONSES = new Set(['accepted', 'accepted_with_condition']);

function hasIndependentBookingCommitment(extraction) {
  const sr = extraction?.service_request || {};
  const prices = [sr.price, ...(Array.isArray(sr.prices) ? sr.prices : [])].filter(Boolean);
  const priceAccepted = sr.price_accepted_by_caller === true
    || ACCEPTED_RESPONSES.has(sr.estimate_response)
    || prices.some((p) => p.accepted === true || ACCEPTED_RESPONSES.has(p.caller_response));
  return priceAccepted || BOOKING_COMMITMENT_INTENTS.has(String(sr.service_intent || '').trim().toLowerCase());
}

function redundantNotConfirmedCards(extraction, keptFlags = []) {
  if (!extraction) return [];
  const sched = extraction.scheduling || {};
  if (String(sched.status || 'none') !== 'requested'
    || hasOutstandingSchedulingWindow(sched, extraction)
    || hasIndependentBookingCommitment(extraction)) return [];
  const surviving = Array.isArray(keptFlags) ? keptFlags : [];
  const disp = extraction.recommended_disposition;
  if (disp === 'estimate_send' && surviving.includes('quote_promised')) return ['not_confirmed'];
  if (disp === 'complaint_escalated' && surviving.includes('prior_complaint_unresolved')) return ['not_confirmed'];
  return [];
}

function dropScheduleDuplicateCards(has, status, dropped) {
  if (has('cancellation_request')) {
    dropped.add('reschedule_or_cancel');
    dropped.add('existing_appointment_coordination');
  } else if (has('reschedule_or_cancel') || status === 'none') {
    dropped.add('existing_appointment_coordination');
  }
}

function dropNoStreetAddressCards(has, status, extraction, statedStreet, dropped) {
  if (statedStreet) return;
  if (callMakesNoServiceAsk(extraction)) {
    for (const f of NO_ASK_ADDRESS_CARDS) dropped.add(f);
  }
  if (has('missing_service_address')) dropped.add('address_unverifiable');
  if (has('address_unverified') && isInAreaStreetlessLocalityCard(extraction, status, statedStreet)) {
    dropped.add('address_unverified');
  }
}

function dropUnneededCallCards(flags, extraction, options) {
  const { canonicalStreet, preConstructionPretreat, lastNameOnFile, callbackSpam } = options || {};
  const list = Array.isArray(flags) ? flags : [];
  const dropped = new Set(noTextDroppedCards(extraction));
  const has = (f) => list.includes(f);
  const status = String(extraction?.scheduling?.status || 'none');
  dropScheduleDuplicateCards(has, status, dropped);
  const statedStreet = String(extraction?.property?.service_address?.street_line_1 || canonicalStreet || '').trim();
  dropNoStreetAddressCards(has, status, extraction, statedStreet, dropped);
  duplicateAddressCards(list, dropped).forEach((f) => dropped.add(f));
  pretreatDroppedCards(preConstructionPretreat).forEach((f) => dropped.add(f));
  lastNameOnFileDroppedCards(lastNameOnFile).forEach((f) => dropped.add(f));
  const relationship = String(extraction?.caller?.relationship_to_property || '').trim().toLowerCase();
  if (shouldDropRedundantAuthCard({ status, relationship, extraction, list, dropped, canonicalStreet, callbackSpam })) {
    dropped.add('caller_not_authorized');
  }
  const kept = list.filter((f) => !dropped.has(f));
  return { flags: kept, dropped: list.filter((f) => dropped.has(f)) };
}

// 5. A call that ended with nothing to do (2026-10-10 call audit: 8 cards in
//    48 hours on callers who heard the price and said no, wanted a product
//    Waves does not carry, or were outside the service area and were told
//    so). The model's own verdict is recommended_disposition
//    no_action_needed, and the call left no open thread: no time agreed,
//    offered or accepted, no promised callback or follow-up, no promised
//    quote, not a voicemail. Scheduling status 'requested' means only that
//    the caller wanted a visit, not that the caller dropped it, so on its own
//    it keeps every card: it qualifies only with the call's own evidence
//    that the request ended (the caller declined the stated price and
//    accepted no other, or the urgency reads no_appointment_needed). Such a call holds on "not_confirmed" or on its
//    address, and the card that files is nobody's work. Returned as card
//    codes, not as a flag filter, because not_confirmed is the routing
//    reason and never one of the call's flags. The routing verdict and the
//    flags are untouched. A stated street keeps the address cards, for the
//    same reason as rule 3 (Step 3's backfill can copy it onto a record).
// The caller said no to the price staff stated, and said yes to no other.
function callerDeclinedThePrice(serviceRequest) {
  const sr = serviceRequest || {};
  const all = [sr.price, ...(Array.isArray(sr.prices) ? sr.prices : [])].filter(Boolean);
  if (all.some((p) => p.caller_response === 'accepted' || p.accepted === true)) return false;
  return sr.price?.caller_response === 'declined';
}

function requestedVisitWasDropped(extraction) {
  const sr = extraction?.service_request || {};
  return sr.urgency === 'no_appointment_needed' || callerDeclinedThePrice(sr);
}

const NO_ACTION_HOLD_CARDS = ['not_confirmed', 'ambiguous_scheduling'];
const NO_ACTION_ADDRESS_CARDS = ['missing_service_address', 'address_unverifiable', 'address_unverified', 'low_confidence_address'];

function callEndedWithNothingToDo(extraction) {
  if (!extraction || extraction.recommended_disposition !== 'no_action_needed') return false;
  if (extraction.meta?.is_voicemail === true) return false;
  const scheduling = extraction.scheduling || {};
  const status = String(scheduling.status || 'none');
  if (status === 'requested' ? !requestedVisitWasDropped(extraction) : status !== 'none') return false;
  const openThread = scheduling.confirmed_start_at
    || scheduling.agent_committed_booking === true
    || scheduling.caller_accepted_slot === true
    || scheduling.follow_up_mentioned === true
    || scheduling.callback_window_start
    || scheduling.callback_window_end;
  if (openThread) return false;
  return extraction.service_request?.quote_promised !== true;
}


function noActionCallCards(extraction, { canonicalStreet } = {}) {
  if (!callEndedWithNothingToDo(extraction)) return [];
  const statedStreet = String(extraction?.property?.service_address?.street_line_1 || canonicalStreet || '').trim();
  return statedStreet ? [...NO_ACTION_HOLD_CARDS] : [...NO_ACTION_HOLD_CARDS, ...NO_ACTION_ADDRESS_CARDS];
}

function hasCanonicalWriteBlock(flags) {
  return (flags || []).some((f) => CANONICAL_WRITE_BLOCKING_FLAGS.has(f));
}

// Address/service-area flags that a decisive AV acceptance overrides. These can
// be emitted by the MODEL (extraction.triage_flags) as well as deterministically,
// so when AV affirmatively accepts/corrects an in-area premise they must be
// stripped from BOTH sources — otherwise a stale model `out_of_service_area`
// would still hard-veto an address AV just verified.
const ADDRESS_FLAGS_SUPERSEDED_BY_AV = new Set([
  'missing_service_address',         // deterministic
  'low_confidence_address',          // deterministic
  'address_unverified',              // deterministic (AV confirm_needed/missing/ambiguous)
  'address_validation_unavailable',  // deterministic (AV api error)
  'out_of_service_area',             // model + deterministic
  'address_unverifiable',            // MODEL flag (schema enum / prompt). The model marks nearly every call address_unverifiable; AV accept/correct authoritatively resolves the address, so this must clear too or clean addresses never auto-route.
  'missing_unit_number',             // deterministic (AV premise w/ missing subpremise) — clears ONLY on a SUB_PREMISE-granularity accept (exact door validated); see the filter's granularity exception below.
]);

// AV resolved a real building (PREMISE) but Google lists the unit designator
// (subpremise) as the missing input — a multi-unit condo/townhome building
// address given without the unit number. County rolls model these communities
// as building-level master parcels, so without the unit nothing downstream
// (parcel match, dispatch, interior treatment) can target the right home.
/**
 * SHADOW-MODE guard for the unit ask (codex r12 P1). The AV verdict describes
 * the address V2 sent; in shadow mode the LEGACY V1 record is what the lead
 * and the review card actually hold. "Ask which unit" is only useful — and
 * only true — when those are the same building, so the ask is filed just when
 * AV's resolved building corroborates the legacy street (suffix-insensitive,
 * unit designators irrelevant here since the whole point is that there is no
 * unit) AND the place agrees where both sides state one — the same rule the
 * adoption path's sameLocation uses, because "100 Main St" exists in several
 * cities (codex r13 P1). Fails closed: a V1/V2 street or place disagreement, a
 * legacy record with no street, or an AV result with no normalized street
 * files nothing — the generic address_unverified hold already covers the call,
 * and a unit task pointing at a building the record does not hold is worse
 * than none (it is human-only work, never auto-resolved).
 *
 * The enforce lane does NOT use this street/place corroboration — there V2 IS
 * the record — but it DOES share recordCarriesUnit below.
 */
/**
 * Does this flat record already state a unit? Both shapes count: a dedicated
 * line 2, and a unit peeled out of the street line ("100 Example Ct Apt 4").
 *
 * Shared by BOTH lanes on purpose. The unit ask is never auto-resolved, so
 * filing one for a unit the record already holds creates a permanent,
 * unanswerable task — and each lane reaches that state by its own route:
 * shadow mode via the legacy V1 record (codex r14 P1), enforce mode via
 * adoptV2PrimaryFields, which deliberately RETAINS a V1 address_line2 that V2
 * omitted for the same address (extraction-compat.js; codex r16 P1) — so the
 * canonical record can carry a unit that V2's extraction, and therefore the
 * AV verdict built from it, never saw.
 */
function recordCarriesUnit(flatRecord = {}) {
  const { splitStreetLineUnit } = require('../utils/address-normalizer');
  if (String(flatRecord.address_line2 || '').trim()) return true;
  return !!splitStreetLineUnit(flatRecord.address_line1).unit;
}

function unitAskCorroborated(av, extracted = {}) {
  if (!isMissingUnitNumber(av)) return false;
  // Out-of-area buildings get no unit ask — same reasoning as the enforce
  // lane: the status is `ambiguous` because completeness outranks the
  // service-area test, and a unit cannot make the address serviceable.
  if (av?.inServiceArea === false) return false;
  const { splitStreetLineUnit, normalizeStreetLine } = require('../utils/address-normalizer');
  if (recordCarriesUnit(extracted)) return false;
  // Compare through the CANONICAL suffix table, not streetCompareKey's
  // hand-written strip list (codex r15 P1): that list omits pairs the
  // normalizer already aliases — "100 Example Loop" vs Google's "100 Example
  // Lp" — and a false mismatch here silently suppresses the ask, leaving the
  // office with the generic hold and no instruction to collect the unit.
  // streetCompareKey itself is deliberately left alone: the adoption rule and
  // the second-address check are calibrated to its narrower matching.
  const buildingKey = (line) => normalizeStreetLine(splitStreetLineUnit(line).street)
    .toLowerCase().replace(/[^a-z0-9]/g, '');
  const avKey = buildingKey(av?.normalized?.street_line_1);
  const legacyKey = buildingKey(extracted.address_line1);
  if (!avKey || !legacyKey || avKey !== legacyKey) return false;
  const placeKey = (v) => String(v ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const zip5 = (z) => (String(z || '').match(/^\d{5}/) || [''])[0];
  const avZip = zip5(av?.normalized?.postal_code);
  const legacyZip = zip5(extracted.zip);
  if (avZip && legacyZip && avZip !== legacyZip) return false;
  const avCity = placeKey(av?.normalized?.city);
  const legacyCity = placeKey(extracted.city);
  // Postal-city names alias (Bradenton / Lakewood Ranch share 34211), so a
  // city mismatch only disqualifies when no ZIP pair already agreed.
  if (!(avZip && legacyZip) && avCity && legacyCity && avCity !== legacyCity) return false;
  return true;
}

function isMissingUnitNumber(av) {
  return !!(av && av.granularity === 'PREMISE'
    && Array.isArray(av.missingComponents)
    // The unit must be the ONLY thing missing (codex r11 P1). With another
    // component missing too, the address is not merely unit-less — the
    // street itself is incompletely resolved, which IS recoverable input,
    // so this must not claim it as a unit-only ask and skip recovery.
    && av.missingComponents.length === 1
    && av.missingComponents[0] === 'subpremise');
}

// Whole-structure services (owner ruling 2026-09-30, call-booker gates review
// item 7): a WDO inspection or a termite pre-treat / perimeter treatment works
// on the BUILDING, so a caller who gives a duplex address with no unit number
// must not be held because Google wants a subpremise. Deliberately a small
// explicit list, never a keyword match — anything not named here (interior
// pest, bed bugs, spot/foam termite work, bait, bonds, a condo unit
// inspection) keeps today's hold. Keys are `services.service_key`, and the
// call must RESOLVE a bookable catalog row with one of them: a coarse label
// with no catalog row (query failure, inactive or not-booking-enabled row) is
// never enough, because that booking would land with no service_id.
const WHOLE_STRUCTURE_SERVICE_KEYS = new Set([
  'wdo_inspection',
  'termite_pretreatment',
  'termite_slab_pretreat',
  'termite_trenching',
  'termite_liquid',
]);
// Building types where a unit-less address still names ONE structure. condo /
// unknown / commercial-ish types never qualify: a condo WDO is a unit-level
// inspection, and an unknown type cannot prove it is not one.
const WHOLE_STRUCTURE_PROPERTY_TYPES = new Set(['single_family', 'multi_family', 'townhouse', 'mobile_home']);
const SIDE_DIRECTION_RE = '(?:left(?:[- ]hand)?|right(?:[- ]hand)?|north|south|east|west|front|back|rear|top|bottom|upper|lower|first|second|third|fourth|1st|2nd|3rd|4th|one|our|my|this|that)';
const FLOOR_SCOPE_RE = '(?:(?:first|second|third|fourth|1st|2nd|3rd|4th|top|bottom|upper|lower|ground)\\s+(?:floor|level|story)|upstairs|downstairs)';
const BUILDING_DET_RE = '(?:(?:the|a|an|this|that|our|my)\\s+)?(?:duplex|triplex|fourplex|building|house|property|structure)';
const NUM_LABEL_RE = '(?:(?:is\\s+|would\\s+be\\s+)?(?:number|no\\.?|num\\.?)\\s*(?:is\\s+|would\\s+be\\s+)?#?\\s*|(?:is|would\\s+be)\\s+#?\\s*|#\\s*)?';
const FULL_SEP_RE = '(?::\\s*|[\\s-]+)';
const ABBR_SEP_RE = '(?:[.:]\\s*|[\\s-]+)';
const SPOKEN_NUM_RE = '(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[-\\s]+(?:one|two|three|four|five|six|seven|eight|nine))?)';
const UNIT_ID_RE = `(?:\\d+[a-z]?|[a-z]{1,3}\\d+[a-z]?|${SPOKEN_NUM_RE}|[a-z])`;
const UNIT_ID_NON_A_RE = `(?:\\d+[a-z]?|[a-z]{1,3}\\d+[a-z]?|${SPOKEN_NUM_RE}|[b-z])`;
const MEASURE_UNIT_NEG_LOOKAHEAD = '(?!\\s+(?:acres?|sq\\.?|square|f(?:oo|ee)?t|yards?|meters?|miles?|half|quarter|third|percent|%))';
const ADDRESS_HASH_UNIT_RE = /#\s*[a-z0-9]+\b/i;
const ADDRESS_EMBEDDED_UNIT_RE = new RegExp(
  `(?:#\\s*[a-z0-9]+|\\b(?:lot|space|building|trailer|slip|room|floor|suite|apartment|unit|bay)(?:${FULL_SEP_RE}${NUM_LABEL_RE}${UNIT_ID_RE}|:?\\s*#\\s*[a-z0-9]+)|\\b(?:spc|bldg|trlr|rm|flr|ste|apt)(?:${ABBR_SEP_RE}${NUM_LABEL_RE}${UNIT_ID_RE}|[.:]?\\s*#\\s*[a-z0-9]+)|\\b(?:lot|spc|space|bldg|building|trlr|trailer|slip|rm|room|flr|floor|ste|suite|apt|apartment|unit|bay)\\d+[a-z]?|\\b(?:apt|unit|bldg)[a-rt-z])\\b`,
  'i',
);
const ACCESS_CODE_HASH_RE = /\b(?:gate|access|door|entry|alarm|lockbox|lock\s+box|keypad|security|pin|box)\s*(?:code|pin|number|#)?\s*(?:is\s*)?#\s*[a-z0-9]+\b/gi;
const SCOPE_ACTION_RE = '(?:(?:wdo|inspection|treatment|pretreat|pre-treat|service|quote|estimate)\\s+(?:for|on|in)|for|inspect|treat|check|spray|do|need|want|have|get|book|schedule|own|rent|lease|buy|buying)';
const SIDE_DOOR_TIME_NEG_LOOKAHEAD = '(?!\\s+(?:of\\s+(?:the\\s+)?(?:door|gate|garage|yard|porch|driveway|fence|pool|patio|wall|lockbox)|hour|hr|minute|min|day|month|year))';
const BUILDING_A_END_RE = 'a(?=\\s*(?:[,.;:!?\\n]|$|fl\\b|\\d{5}|in\\b|at\\b|on\\b|of\\b|for\\b|and\\b|is\\b))';
const UNIT_LEVEL_WORDING_RE = new RegExp(
  `\\b(?:condo(?:minium)?s?|apartments?|apts?|(?:suite|unit)(?:${FULL_SEP_RE}${NUM_LABEL_RE}${UNIT_ID_RE}|:?\\s*#\\s*[a-z0-9]+)|ste(?:${ABBR_SEP_RE}${NUM_LABEL_RE}${UNIT_ID_RE}|[.:]?\\s*#\\s*[a-z0-9]+)|(?:apt|apartment|unit|ste|suite|lot|spc|space|bldg|building|trlr|trailer|bay)\\d+[a-z]?|(?:apt|unit|bldg)[a-rt-z]\\b|(?:our|my|this|that|each|single|one)\\s+(?:unit|suite|bay)\\b|(?:one|each|single)\\s+of\\s+(?:the\\s+)?(?:(?:two|three|four|\\d+)\\s+)?(?:units?|suites?|bays?)\\b|(?:(?<!\\b(?:a\\/?c|hvac|air|window|wall|pool|pump|power|generator)\\s+)unit|suite|bay)\\s+(?:on|in)\\s+(?:the\\s+)?(?:${SIDE_DIRECTION_RE}(?:\\s+(?:side|half))?|${FLOOR_SCOPE_RE})\\b${SIDE_DOOR_TIME_NEG_LOOKAHEAD}|lot(?:${FULL_SEP_RE}(?:${NUM_LABEL_RE}${UNIT_ID_NON_A_RE}\\b${MEASURE_UNIT_NEG_LOOKAHEAD}|(?:is\\s+)?(?:number|no\\.?|num\\.?)\\s*(?:is\\s+)?#?\\s*a\\b|is\\s+#?\\s*a\\b(?!\\s+(?:day|week|month|year|time|more|less|bit|little|lot|new|good|big|small|duplex|house|home|building|property|half|quarter|third|full|flat|corner|vacant|wooded|cleared|acre))|#\\s*a\\b|a\\b(?!\\s+(?:day|week|month|year|time|more|less|bit|little|lot|half|quarter|third|acre)))|:?\\s*#\\s*[a-z0-9]+\\b)|spc(?:${ABBR_SEP_RE}${NUM_LABEL_RE}${UNIT_ID_RE}|[.:]?\\s*#\\s*[a-z0-9]+)\\b|(?<!crawl\\s+)space(?:${FULL_SEP_RE}(?:${NUM_LABEL_RE}${UNIT_ID_NON_A_RE}|(?:is\\s+)?(?:number|no\\.?|num\\.?)\\s*(?:is\\s+)?#?\\s*a|#\\s*a|a(?!\\s+(?:little|bit|few|lot|couple|problem|issue|very|pretty|really|more|less)))|:?\\s*#\\s*[a-z0-9]+)\\b|bldg(?:${ABBR_SEP_RE}${NUM_LABEL_RE}${UNIT_ID_RE}|[.:]?\\s*#\\s*[a-z0-9]+)\\b|building(?:${FULL_SEP_RE}(?:${NUM_LABEL_RE}${UNIT_ID_NON_A_RE}|${BUILDING_A_END_RE})|\\s*(?:#|(?:is\\s+)?(?:number|no\\.?|num\\.?)\\s*(?:is\\s+)?)#?\\s*a)\\b|trlr(?:${ABBR_SEP_RE}${NUM_LABEL_RE}${UNIT_ID_RE}|[.:]?\\s*#\\s*[a-z0-9]+)\\b|trailer(?:${FULL_SEP_RE}${NUM_LABEL_RE}${UNIT_ID_RE}|:?\\s*#\\s*[a-z0-9]+)\\b|bay(?:${FULL_SEP_RE}${NUM_LABEL_RE}${UNIT_ID_RE}|:?\\s*#\\s*[a-z0-9]+)\\b|side(?:${FULL_SEP_RE}${NUM_LABEL_RE}|\\s*#\\s*)(?:[a-z0-9]|one|two|three|four)\\b|the\\s+[a-z0-9]\\s+side\\b|[a-z0-9]\\s+side\\s+of\\s+${BUILDING_DET_RE}\\b|${SIDE_DIRECTION_RE}\\s+(?:side|half|unit|suite|bay)\\s+of\\s+${BUILDING_DET_RE}\\b|half\\s+(?:of\\s+)?${BUILDING_DET_RE}\\b|${SIDE_DIRECTION_RE}\\s+(?:side|half|unit|suite|bay)\\s+only\\b|${FLOOR_SCOPE_RE}\\s+(?:only|of\\s+${BUILDING_DET_RE})\\b|(?:${SIDE_DIRECTION_RE}\\s+(?:side|half|unit|suite|bay)|${FLOOR_SCOPE_RE})\\s+(?:inspected|treated|checked|sprayed|serviced|covered|done)\\b|(?:only|just)\\s+(?:(?:own|rent|lease|buy|buying|need|want)\\s+)?(?:the\\s+)?(?:${SIDE_DIRECTION_RE}\\s+(?:side|half|unit|suite|bay)|${FLOOR_SCOPE_RE})\\b|${SCOPE_ACTION_RE}\\s+(?:the\\s+)?${FLOOR_SCOPE_RE}\\b|${SCOPE_ACTION_RE}\\s+(?:the\\s+)?${SIDE_DIRECTION_RE}\\s+(?:side|half|unit|suite|bay)\\b${SIDE_DOOR_TIME_NEG_LOOKAHEAD}|strip\\s+(?:mall|center|centre)|shopping\\s+(?:center|centre)|multi-tenant|tenant\\s+space)\\b`,
  'i',
);
const UNIT_QA_ID_RE = `(?:\\d+[a-z]?|[a-z]{1,3}\\d+[a-z]?|${SPOKEN_NUM_RE}|[a-z](?=\\s*(?:[.,!?\\n]|$)))`;
const UNIT_QA_FILLER_RE = "(?:(?:yes|yeah|yep|sure|uh|um|er|well|oh|like|okay|ok|actually|it(?:'s| is| would be|'d be)|that(?:'s| is| would be)|number)\\b[\\s,]*)+";
const UNIT_QA_ANSWER_RE = new RegExp(
  `\\b(?:(?:unit|suite|apt|apartment|bldg)(?:\\s+(?:or\\s+(?:unit|suite|apt|lot|space)\\s+)?(?:number|no\\.?|letter|id))?|(?:lot|space|building)\\s+(?:number|no\\.?|letter|id)|which\\s+(?:unit|suite|apt|lot|space|bldg|building))[^\\n]{0,40}\\?\\s*(?:(?:caller|customer)\\s*:\\s*)?(?:${UNIT_QA_FILLER_RE}(?:#\\s*)?${UNIT_QA_ID_RE}\\b${MEASURE_UNIT_NEG_LOOKAHEAD}|#\\s*[a-z0-9]+\\b|${UNIT_QA_ID_RE}(?=\\s*(?:[.,!?\\n]|$))${MEASURE_UNIT_NEG_LOOKAHEAD})`,
  'i',
);
const UNIT_TEXT_PATTERNS = [UNIT_LEVEL_WORDING_RE, ADDRESS_HASH_UNIT_RE, UNIT_QA_ANSWER_RE];

function addressLineHasUnit(line) {
  const s = String(line || '');
  return Boolean(unitAnywhereOnLine(s)) || ADDRESS_EMBEDDED_UNIT_RE.test(s);
}

function isWholeStructureService({ serviceKey = null } = {}) {
  return !!serviceKey && WHOLE_STRUCTURE_SERVICE_KEYS.has(String(serviceKey));
}

/**
 * Whole-structure unit waiver: rewrite an Address Validation verdict whose
 * ONLY problem is the missing unit into the accepted verdict it would have been
 * for a building-level job. Returns the SAME object untouched unless every
 * condition holds, so every non-qualifying call is byte-identical:
 *   - the call's resolved service is on the allowlist;
 *   - the verdict is exactly "PREMISE resolved, only subpremise missing"
 *     (isMissingUnitNumber) — no other missing component;
 *   - every other address check that deriveStatus would have applied still
 *     holds: in service area, nothing unconfirmed, nothing replaced (a
 *     corrected street/ZIP on this shape was never adopted, so it is not
 *     waived either);
 *   - the property is not commercial/HOA and not typed or worded as a
 *     condo/apartment/unit-level job.
 * The waived copy keeps the original evidence under
 * `wholeStructureUnitWaived` and clears missingComponents so nothing downstream
 * re-raises the unit ask. Persisted ai_address_validation keeps the ORIGINAL.
 */
function applyWholeStructureUnitWaiver(av, opts = {}) {
  if (!isWholeStructureService(opts) || !isMissingUnitNumber(av)) return av;
  const confirmedBusiness = av.addressUse?.business === true && av.addressUse?.residential === false;
  if ([av.inServiceArea !== true, Boolean(av.hasUnconfirmed), Boolean(av.hasReplaced), opts.commercial === true, opts.partialOccupancy === true, opts.hasUnitLine === true, confirmedBusiness].includes(true)) return av;
  if ((opts.addressLines || []).some(addressLineHasUnit)) return av;
  if (!WHOLE_STRUCTURE_PROPERTY_TYPES.has(String(opts.propertyType || ''))) return av;
  const cleanText = String(opts.text || '').replace(/[‘’]/g, "'").replace(ACCESS_CODE_HASH_RE, ' ');
  if (UNIT_TEXT_PATTERNS.some((re) => re.test(cleanText))) return av;
  return {
    ...av,
    status: 'validated_accept',
    missingComponents: [],
    wholeStructureUnitWaived: { missingComponents: [...av.missingComponents], originalStatus: av.status },
  };
}

// The extraction JUDGES the language (owner ruling 2026-10-01; the
// service_request.price_is_final precedent in call-commercial-dictated-booking.js):
// property.whole_building_occupancy_final says the claim stood unhedged,
// uncorrected, unshared and neither a question nor a condition for the WHOLE
// call. The code only VERIFIES. It screens the pinned QUOTE TEXT itself (a
// fragment that carries its own hedge, negation, question or condition is not a
// plain statement) and keeps two hard vetoes for EXPLICIT signals across the
// call: a unit designator with a number or letter in a caller turn, and
// multi-tenant center wording in any turn. Chatty asides never decide it.
// Uncertainty IN the pinned quote itself: the caller is guessing, not stating. A LOCAL superset on purpose: the shared hedge screen
// (turnHasNegationOrHedge) is calibrated for agent commitments and other
// callers depend on it as it is. Tested on the normalized turn ("I'm" reads
// "i m", "I'd" reads "i d").
const UNCERTAINTY_RE = new RegExp('(?:^| )(?:'
  + 'i (?:think|thought|believe|guess|suppose|assume|reckon|hope|figure|d (?:assume|guess|say|think)|'
  + '(?:m|am) (?:pretty|fairly|almost|not|kinda|kind of) (?:sure|certain|positive))'
  + '|pretty sure|fairly sure|probably|prob|maybe|might|may|perhaps|possibly|supposedly|presumably|allegedly|apparently'
  + '|as far as i know|to my knowledge|should be|kind of|kinda|sort of|sorta|not sure|unsure|not certain|not positive'
  + '|no idea|think so|believe so|hopefully|more or less'
  + ')(?: |$)');
// A designator followed by a number or a single letter ("suite 4", "unit B",
// "bay 3", "apt 2B", "# 12"): the caller named a specific unit. "unit" alone, or
// "suite of services", is not a designator.
const UNIT_DESIGNATOR_RE = /\b(?:suite|ste|unit|apt|apartment|bay|condo(?:minium)?|room)\.?\s*#?\s*(?:\d+[a-z]?|[a-z])\b|#\s*\d/i;
// An interrogative quote is not an assertion. Punctuation is only a hint in a
// transcript, so a question opener ("do we", "is it", "are we") counts too,
// after any leading filler word.
const QUESTION_FILLER_RE = /^(?:(?:well|so|and|but|okay|ok|um|uh|yeah|yes|no|hmm|like|then) )+/;
const QUESTION_OPENER_RE = /^(?:do|does|did|is|are|was|were|am|will|would|can|could|should|shall|have|has|what|how|why|who|which|where|when)\b/;
// The quote is a plain statement: no negation, hedge, open condition,
// uncertainty or question inside the quote text itself.
function quoteIsPlainStatement(quote) {
  const nq = normalizeForGrounding(quote);
  return !turnHasNegationOrHedge(nq)
    && !turnHasUnresolvedConditional(nq)
    && !UNCERTAINTY_RE.test(nq)
    && !/\?/.test(quote)
    && !QUESTION_OPENER_RE.test(nq.replace(QUESTION_FILLER_RE, ''));
}

// Outbound speaker labels have been swapped before (diarization): the lead is
// labeled Agent and Waves staff Caller. A plain staff self-introduction at the
// start of a turn ("Hi, this is Sam with Waves ...") is a deterministic tell.
// On an OUTBOUND call, when a Caller-labeled turn introduces itself that way
// and no Agent-labeled turn does, swap the roles. Both or neither introducing
// is ambiguous and keeps the raw labels (fail closed). Inbound never swaps.
const STAFF_INTRO_RE = /^\s*(?:(?:hi|hello|hey|good (?:morning|afternoon|evening|day)|thanks? for (?:calling|taking))\b[\s,.!:-]*)*this is [a-z'.-]+(?: [a-z'.-]+){0,3}? (?:calling )?(?:with|from|at) waves\b/i;
function orientTranscriptForOutbound(transcript, outbound) {
  if (outbound !== true) return transcript;
  const { parseTurns } = require('./call-reschedule-agreement').groundingTools;
  const turns = parseTurns(transcript);
  if (!turns) return transcript;
  const callerIntro = turns.some((t) => !t.agent && STAFF_INTRO_RE.test(t.raw));
  const agentIntro = turns.some((t) => t.agent && STAFF_INTRO_RE.test(t.raw));
  if (!callerIntro || agentIntro) return transcript;
  return String(transcript).replace(/^(\s*)(agent|caller)(\s*:)/gim,
    (_m, lead, who, colon) => `${lead}${who.toLowerCase() === 'agent' ? 'Caller' : 'Agent'}${colon}`);
}

// Wording that says the building sits in a multi-tenant center.
const MULTI_TENANT_WORDING_RE = /\b(?:strip\s+(?:mall|center|centre|plaza)|plaza|shopping\s+(?:center|centre|mall|plaza)|mall|(?:office|business|industrial)\s+park|(?:office|apartment|business)\s+complex)\b/i;
const BUSINESS_WHOLE_BUILDING_WAIVER_REASON = 'business_whole_building';

/**
 * GATE_CALL_BUSINESS_WHOLE_BUILDING_NO_UNIT (owner ruling 2026-10-06): skip the
 * "which unit?" hold when Google says the address is a BUSINESS address AND the
 * caller says they own, bought, lease or occupy the WHOLE building. The owner
 * accepted the risk of a strip-mall caller who has a suite.
 *
 * Sibling of applyWholeStructureUnitWaiver with the same return contract: the
 * SAME object untouched unless every condition holds, so gate-off (and every
 * non-qualifying call) is byte-identical. Conditions:
 *   - the gate is on and the verdict is exactly "PREMISE resolved, only
 *     subpremise missing", in service area, nothing unconfirmed or replaced;
 *   - Google's addressUse says business AND residential === false (unknown
 *     residential keeps the hold);
 *   - V2 property_type is commercial;
 *   - V2 property.whole_building_occupancy AND whole_building_occupancy_final
 *     are both true. The extraction judges the language (owner ruling
 *     2026-10-01; the price_is_final precedent); this code only verifies that
 *     its pinned quote (field_path /property/whole_building_occupancy, speaker
 *     caller) is word for word inside a CALLER turn of a fully labeled
 *     two-speaker transcript (roles swapped first on an outbound call whose
 *     labels look swapped) and that the QUOTE TEXT itself carries no negation,
 *     hedge, uncertainty, open condition or question;
 *   - no caller turn names a unit designator with a number or letter (suite 4,
 *     unit B, bay 3, apt 2B), and no turn at all names a strip mall, plaza,
 *     shopping center, mall, office/business/industrial park or office/
 *     apartment/business complex. A chatty aside never decides the call.
 * The waived copy carries the same wholeStructureUnitWaived marker as the
 * whole-structure waiver plus reason 'business_whole_building', so
 * reconstructWaivedAddressValidation and the offline audits rebuild it.
 */
function applyBusinessWholeBuildingUnitWaiver(av, opts = {}) {
  if (!opts.enabled) return av;
  if (!isMissingUnitNumber(av)) return av;
  if (av.inServiceArea !== true || av.hasUnconfirmed || av.hasReplaced) return av;
  // Both halves must be AFFIRMATIVE: unknown (null/absent) residential keeps the hold.
  if (av.addressUse?.business !== true || av.addressUse?.residential !== false) return av;
  if (opts.propertyType !== 'commercial') return av;
  if (opts.wholeBuildingOccupancy !== true || opts.wholeBuildingFinal !== true) return av;
  // Lazy: call-reschedule-agreement requires this module at load time.
  const { parseTurns, turnsHolding } = require('./call-reschedule-agreement').groundingTools;
  const turns = parseTurns(orientTranscriptForOutbound(opts.transcript, opts.outbound));
  if (!turns || new Set(turns.map((t) => t.agent)).size < 2) return av;
  const quotes = (Array.isArray(opts.evidence) ? opts.evidence : [])
    .filter((e) => e?.field_path === '/property/whole_building_occupancy' && e.speaker === 'caller' && typeof e.quote === 'string');
  const grounded = quotes.some((e) => turnsHolding(turns, e.quote, 'caller').length > 0
    && quoteIsPlainStatement(e.quote));
  if (!grounded) return av;
  if (turns.some((t) => !t.agent && UNIT_DESIGNATOR_RE.test(t.raw))) return av;
  if (turns.some((t) => MULTI_TENANT_WORDING_RE.test(t.raw))) return av;
  return {
    ...av,
    status: 'validated_accept',
    missingComponents: [],
    wholeStructureUnitWaived: {
      missingComponents: [...av.missingComponents],
      originalStatus: av.status,
      reason: BUSINESS_WHOLE_BUILDING_WAIVER_REASON,
    },
  };
}

// Offline audits judge a FRESH extraction against the persisted verdict of the
// PRIOR one. Whether the waiver stamped on that row carries to the candidate:
//   - a business whole-building waiver is recomputed against the candidate's own
//     property fields, pinned evidence and the transcript, so a candidate that
//     drops or misgrounds the /property/whole_building_occupancy pin keeps the
//     hold even when the scalar inputs happen to match;
//   - any other waiver (whole-structure) carries when the caller-supplied
//     scalar inputs (service and property type) match: `scalarInputsMatch`.
// `stored` is the persisted (unwaived, marker-stamped) verdict.
const RESIDENTIAL_V2_UNSETTLED_FLAGS = new Set(['ambiguous_pest_or_service', 'multi_property_call']);

function residentialWaiverCarriesToCandidate(stored, candidate, transcript) {
  const prop = candidate.property || {};
  const addr = prop.service_address || {};
  const lines = [addr.street_line_1, addr.raw_text].filter(Boolean);
  const waiver = stored.wholeStructureUnitWaived;
  const v2SingleBlocked = waiver.v1Retired === true && [
    [candidate.service_request?.secondary_categories, prop.additional_properties].some((a) => Array.isArray(a) && a.length > 0),
    [candidate.triage_flags].flat().some((f) => RESIDENTIAL_V2_UNSETTLED_FLAGS.has(f)),
  ].includes(true);
  if ([v2SingleBlocked, prop.service_address_occupancy === 'commercial', [prop.whole_building_occupancy, prop.whole_building_occupancy_final].includes(false), Boolean([addr.street_line_2].join('').trim()), lines.some(addressLineHasUnit)].includes(true)) {
    return false;
  }
  const serviceKey = waiver.service;
  if (!serviceKey) return true;
  const replayExtracted = {
    pain_points: [candidate.sentiment_and_lead?.objections_raised].flat().filter(Boolean).join('; '),
    ...require('../utils/extraction-compat').flatView(candidate),
  };
  if (serviceKey === 'wdo_inspection' && require('./call-booking-catalog').hasExplicitWdoRefusal({ extracted: replayExtracted, v2Extraction: candidate, transcription: transcript })) return false;
  return applyWholeStructureUnitWaiver(stored, {
    serviceKey,
    propertyType: prop.property_type,
    commercial: [prop.property_type === 'commercial', prop.hoa_common_area_service === true].includes(true),
    addressLines: lines,
    text: [transcript, candidate.meta?.call_summary, ...lines].filter(Boolean).join('\n'),
  }) !== stored;
}

function waiverCarriesToCandidate(stored, candidate, opts) {
  const o = opts || {};
  const waiver = stored?.wholeStructureUnitWaived;
  if (waiver?.reason !== BUSINESS_WHOLE_BUILDING_WAIVER_REASON) {
    if (o.scalarInputsMatch === false) return false;
    if (!waiver || !candidate || typeof candidate !== 'object') return true;
    return residentialWaiverCarriesToCandidate(stored, candidate, o.transcript || '');
  }
  const property = candidate?.property || {};
  return applyBusinessWholeBuildingUnitWaiver(stored, {
    enabled: true,
    propertyType: property.property_type,
    wholeBuildingOccupancy: property.whole_building_occupancy,
    wholeBuildingFinal: property.whole_building_occupancy_final,
    evidence: candidate?.evidence,
    transcript: o.transcript || '',
    outbound: o.outbound === true,
  }) !== stored;
}

// Offline audits (v2-promotion-readiness, verify-v2-shadow-path, replay
// variance) read the PERSISTED verdict, which keeps the original ambiguous
// status. A pass that waived the unit hold stamps `wholeStructureUnitWaived` on
// that persisted row (the processor writes it after the waiver); this rebuilds
// the verdict the routing gate actually saw so the audits agree with
// production. Idempotent: an in-memory waived verdict passes through.
function reconstructWaivedAddressValidation(stored) {
  if (!stored || !stored.wholeStructureUnitWaived || stored.status === 'validated_accept') return stored;
  return { ...stored, status: 'validated_accept', missingComponents: [] };
}

function suppressAddressFlagsForAV(flags, addressValidation) {
  const s = addressValidation?.status;
  if (s !== 'validated_accept' && s !== 'corrected') return flags || [];
  // The unit ask only clears on AFFIRMATIVE unit validation: an accept at
  // SUB_PREMISE granularity means Google confirmed the exact door. A
  // PREMISE-level accept proves the building only — it says nothing about
  // which unit, so a stale unit ask survives it (pre-push audit P1).
  return (flags || []).filter((f) => !ADDRESS_FLAGS_SUPERSEDED_BY_AV.has(f)
    || (f === 'missing_unit_number' && addressValidation?.granularity !== 'SUB_PREMISE'));
}

function mergeTriageFlags(modelFlags, deterministicFlags) {
  return [...new Set([...(modelFlags || []), ...(deterministicFlags || [])])];
}

// Address flags that fail-open booking treats as recoverable ONLY for an
// EXISTING customer with an address already on file (Google-verified at
// signup) — they didn't restate it because they're known. Never includes
// out_of_service_area, which stays a hard block. New-customer addresses are
// still governed by Google Address Validation.
const FAIL_OPEN_KNOWN_CUSTOMER_ADDRESS_FLAGS = new Set([
  'address_unverifiable', 'missing_service_address', 'low_confidence_address', 'address_unverified',
]);

// Normalization for quote↔transcript grounding: case-, punctuation- and
// whitespace-insensitive so transcription formatting differences don't break
// a genuine verbatim match.
function normalizeForGrounding(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

// Grounds a claimed AGENT quote against the SOURCE transcript's speaker
// turns. The extraction's evidence objects (quote AND speaker label) are
// model output — untrusted; a hallucinated evidence entry must never clear a
// hard block. So the quote must actually appear inside a single
// "Agent:"-attributed turn of the labeled transcript we extracted from.
// Fail closed: no transcript, a quote found only in caller turns, or ANY
// speaker-attribution ambiguity. Labeling must be COMPLETE — every non-empty
// line carries an Agent:/Caller: prefix, and both speakers appear (codex P1:
// a partially-labeled transcript would otherwise let a third party's or the
// caller's unlabeled line be attributed to the agent turn above it; and an
// agent-only labeling is a one-sided call that cannot contain a two-party
// commitment). A legitimately labeled multi-line turn fails this check —
// conservative and accepted; the main transcription is one line per turn.
// The 12-char normalized minimum keeps trivial fillers ("okay", "sounds
// good") from grounding a commitment claim. A quote the model stitched
// across two turns fails per-turn containment — also closed, also correct:
// the commitment sentence is a single agent utterance.
// Negation/hedge screen (codex round-6 P1): the model can pin a VERBATIM
// FRAGMENT that strips the negation around it — "Sunday at 10 AM" grounds
// inside the agent turn "Sunday at 10 AM won't work, but I'll ask someone to
// call you back", and the slot matcher would then see a clean single
// mention. Deterministic containment can't parse negation, so the screen is
// applied to the WHOLE turn the quote grounds in: any negation or hedge
// token in that turn fails the grounding. Curated, conservative, fail-closed
// — a benign turn containing "not" is sacrificed to triage rather than
// risking a booking the agent rejected.
// Codex round 10, P1 (:655): a bare rejection token ("Yeah, but no.") named
// none of the phrases below, so a caller's flat "no"/"nope"/"nah" never
// tripped this screen on its own — only multi-word hedges did. Added as
// defense in depth alongside pulling "but" out of the shared commitment
// vocabulary (above): either fix alone already closes the specific "Yeah,
// but no." regression, but a bare rejection token is exactly the shape this
// screen exists to catch, so it belongs here regardless.
const NEGATION_HEDGE_TOKENS = [
  ' not ', ' won t ', ' wont ', ' can t ', ' cant ', ' cannot ', ' don t ',
  ' dont ', ' doesn t ', ' doesnt ', ' isn t ', ' isnt ', ' unable ',
  ' instead ', ' unless ', ' rather ', ' maybe ', ' might ',
  ' unfortunately ', ' call you back ', ' have to check ', ' let me check ',
  ' see if ', ' ask someone ', ' no ', ' nope ', ' nah ',
];
// Codex round 22, P1 (:611): the bare noncommittal "We'll see." / "Let's
// see." — whitelisted words only, and "see if" was the only see-hedge.
// Anchored to the END of the sentence (a courtesy tail aside), so the
// commitment heads "we'll see you/him/her/them" never match.
const SEE_HEDGE_RE = /(?:^| )(?:(?:we|i) (?:ll|will|shall)(?: (?:just|have to|just have to))? see|let s see|let us see)(?: (?:then|thanks|thank you|okay|ok|so))*$/;
function turnHasNegationOrHedge(normalizedTurn) {
  // "No problem." is an affirmation, not the bare-"no" rejection (codex
  // round 10, P2) — drop the phrase before the token screen.
  const padded = ` ${normalizedTurn} `.replace(/ no problem(?= )/g, '');
  return NEGATION_HEDGE_TOKENS.some((t) => padded.includes(t))
    || SEE_HEDGE_RE.test(normalizedTurn);
}

// Conditional-language screen (codex P0): "If the homeowner approves, we
// will see you Sunday at noon" is not a commitment — authorization does not
// exist yet. A blacklist cannot anticipate every conditional phrasing, so
// this fails CLOSED on conditional structure: any conditional token rejects
// the turn outright, and "if" rejects unless it opens one of the benign
// closing phrases agents actually use ("just let us know if anything
// changes"). Everything unrecognized goes to triage.
const CONDITIONAL_TOKENS = [
  ' unless ', ' assuming ', ' provided ', ' as long as ', ' pending ',
  ' depends ', ' depending ', ' when ', ' once ', ' should the ',
  ' subject to ',
];
// "if" is exempt ONLY inside the exact recognized closing construction —
// "(just) let us know if <benign follower>" (codex P0, round 7g: "we will
// book you for Sunday at noon IF ANYTHING CHANGES" is a conditional booking
// even though the follower matches, so the follower alone is not enough:
// the words BEFORE the "if" must be the let-us-know closer).
const BENIGN_IF_PRECEDER_RE = /(?:^| )(?:just )?let us know $/;
// Codex round 18, P1 (:1590): the follower was matched as a PREFIX, so
// "Let us know if anything changes, and then we will put you down." read
// as a closed conditional and its appended booking consequent was never
// checked. The follower must now END the sentence — only a courtesy tail
// ("thanks", "thank you so much", "bye") may follow it.
const BENIGN_IF_FOLLOWER_RE = /^if (?:anything changes|that changes|anything comes up|something comes up|you need anything|you have any questions)(?: (?:thanks|thank you|so much|much|bye|talk to you soon))* $/;
function turnHasUnresolvedConditional(normalizedTurn) {
  const padded = ` ${normalizedTurn} `;
  if (CONDITIONAL_TOKENS.some((t) => padded.includes(t))) return true;
  let idx = padded.indexOf(' if ');
  while (idx !== -1) {
    if (!BENIGN_IF_PRECEDER_RE.test(padded.slice(0, idx + 1))
      || !BENIGN_IF_FOLLOWER_RE.test(padded.slice(idx + 1))) return true;
    idx = padded.indexOf(' if ', idx + 1);
  }
  return false;
}

// Affirmative commitment contract (codex P0, final form): blacklists cannot
// enumerate every conditional/tentative phrasing ("subject to homeowner
// approval", "pencil you in", …), so the decision is inverted into a CLOSED
// VOCABULARY: every word of the grounding turn must come from the small set
// a plain affirmative commitment sentence is built from — discourse openers,
// first-person commitment heads and verbs, slot glue, day/date/time words,
// and the benign closers agents actually say. Conditional, tentative,
// approval-seeking, or otherwise unexpected language is OUT of vocabulary by
// construction and fails closed to triage. Numbers are permitted as tokens;
// what they may MEAN is validated separately by quoteBindsConfirmedSlot.
// The negation/conditional screens above stay as defense in depth.
// Codex round 10, P1 (:655): "yeah" and "but" were added here (codex round
// 9) only because the real PINNED grounding sentence started with "But
// yeah, …" — but this Set was also the closed vocabulary an OTHER
// sentence's stripped text was checked against under the (now-removed,
// owner ruling 2026-09-25) other-sentence whitelist, so a free "but" here
// let an OTHER sentence go contrastive-clean too: "We'll see you Sunday at
// noon. Yeah, but no." named no scheduling predicate and no declarative-
// poison term, and every token (yeah/but/no) happened to be vocabulary, so
// the rejection the caller actually spoke ("no") read as a benign aside.
// Moot under the single-sentence rule (any OTHER sentence besides a bare
// acknowledgement now fails closed regardless), but "but"/"yeah" are
// discourse OPENERS, not ordinary content words that belong anywhere in a
// sentence — they already live in COMMITMENT_OPENER_TOKENS for exactly that
// reason. Pulled out of the shared/base vocabulary; commitmentTurnVocabularyOk
// (the PINNED-sentence-only check, below) now admits them via
// COMMITMENT_OPENER_TOKENS as an explicit extra set instead, so "But yeah,
// we'll see you Sunday at noon." still grounds as the pinned sentence.
const COMMITMENT_TURN_VOCAB = new Set([
  'so', 'ok', 'okay', 'alright', 'awesome', 'perfect', 'great', 'sounds',
  'good', 'yep', 'yes', 'and', 'then', 'all', 'set', 'right',
  'we', 'i', 'll', 'will', 're', 'are', 'you', 'your', 'it', 'that', 's',
  // Third-party point-of-contact commitments ("we'll see him Monday", a
  // booking made for someone other than the caller — codex P1, live miss
  // 17ed9362, a lender scheduling a WDO inspection for the homeowner) use
  // the ordinary object pronoun in place of "you"; the closed vocabulary
  // must carry it too.
  'him', 'her', 'them',
  'see', 'confirm', 'confirmed', 'confirming', 'book', 'booked', 'booking',
  'schedule', 'scheduled', 'have', 'put', 'get', 'got', 'be', 'come',
  'coming', 'out', 'there', 'down', 'visit', 'appointment', 'inspection',
  'for', 'at', 'on', 'the', 'this', 'of', 'to', 'in',
  'noon', 'midnight', 'am', 'pm', 'a', 'm', 'p', 'o', 'clock', 'morning', 'afternoon',
  'sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday',
  'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august',
  'september', 'october', 'november', 'december',
  'just', 'let', 'us', 'know', 'anything', 'changes', 'if', 'comes', 'up',
  'need', 'needs', 'questions', 'thanks', 'thank', 'much', 'bye', 'talk',
  'soon', 'welcome', 'care', 'no', 'problem',
  // Ordinary, clearly non-contingent filler: "go" (ordinary movement verb —
  // "it should go to him"); "made"/"send"/"momentarily" (small-talk / "I'll
  // send you a text momentarily" filler). Still reachable on the PINNED
  // commitment sentence and on a later-turn restatement
  // (commitmentTurnVocabularyOk), so kept even though the OTHER-sentence
  // whitelist that originally motivated widening this Set is gone (owner
  // ruling 2026-09-25, single-sentence rule — see
  // COMMITMENT_TURN_ACKNOWLEDGEMENTS, below).
  'go', 'made', 'send', 'momentarily',
]);
function turnVocabularyTokenOk(tok, extraSets) {
  if (!tok) return true;
  if (COMMITMENT_TURN_VOCAB.has(tok)) return true;
  if (extraSets && extraSets.some((set) => set.has(tok))) return true;
  if (/^\d{1,4}$/.test(tok)) return true;
  if (/^\d{1,2}(st|nd|rd|th)$/.test(tok)) return true;
  return false;
}
// PINNED-sentence-only vocabulary check (codex round 10, P1 :655): openers
// like "but"/"yeah" are valid ONLY at the head of the pinned commitment
// sentence itself (COMMITMENT_OPENER_TOKENS, below — turnHasAffirmativeCommitmentForm
// already requires them there), never as free tokens OTHER sentences can
// also draw on, so they're passed here as an explicit extra set rather than
// living in the shared COMMITMENT_TURN_VOCAB.
function commitmentTurnVocabularyOk(normalizedTurn) {
  return normalizedTurn.split(' ').every((tok) => turnVocabularyTokenOk(tok, [COMMITMENT_OPENER_TOKENS]));
}

// Affirmative sentence FORM (codex P0, interrogatives): normalization strips
// punctuation, so "Will you be there Sunday at noon?" survives the closed
// vocabulary. After optional discourse openers, the turn must BEGIN with a
// first-person commitment head — interrogative-initial forms (will/are/can
// leading) never match and fail closed.
const COMMITMENT_OPENER_TOKENS = new Set([
  'so', 'ok', 'okay', 'alright', 'awesome', 'perfect', 'great', 'sounds',
  'good', 'yep', 'yes', 'yeah', 'but', 'and', 'then', 'all', 'right',
]);
// Full head+predicate templates (codex P0, round 7f): a bare first-person
// prefix accepted non-commitments ("we will NEED YOU TO CONFIRM…"). The
// commitment PREDICATE is part of the template — anything after the subject
// that isn't an explicit commitment verb phrase fails closed. "See him"/
// "see her"/"see them" (codex P1, live miss 17ed9362) cover a booking made
// for a third-party point of contact, not the caller.
const COMMITMENT_HEADS = [
  'we ll see you ', 'we will see you ', 'i ll see you ', 'i will see you ',
  'we ll see him ', 'we will see him ', 'i ll see him ', 'i will see him ',
  'we ll see her ', 'we will see her ', 'i ll see her ', 'i will see her ',
  'we ll see them ', 'we will see them ', 'i ll see them ', 'i will see them ',
  'we ll confirm ', 'we will confirm ', 'i ll confirm ', 'i will confirm ',
  'we ll be there ', 'we will be there ', 'we ll be out ', 'we will be out ',
  'we ll come ', 'we will come ',
  'we ll book you ', 'we will book you ',
  'we ll get you on the schedule ', 'we will get you on the schedule ',
  'we ll put you on the schedule ', 'we will put you on the schedule ',
  'we ll have you down ', 'we will have you down ',
  'we re confirmed', 'we are confirmed', 'we re on for ', 'we are on for ',
  'you re confirmed', 'you are confirmed', 'you re booked', 'you are booked',
  'you re all set', 'you are all set', 'you re on the schedule',
  'you are on the schedule', 'it s confirmed',
];
// Complete-sentence grammar (codex P0, round 7k): a prefix-only head check
// accepted meaning-inverting tails ("you are all set TO CONFIRM Sunday at
// noon", "we will see you Sunday at noon AND YOU NEED TO CONFIRM"). The
// whole sentence must now parse as: openers* + commitment head + slot words
// only + at most one exact benign closer. Slot words are the closed glue/
// day/date/time set — anything else after the head fails closed.
const SLOT_WORDS = new Set([
  'for', 'at', 'on', 'the', 'this', 'it', 'of',
  // "in the morning" / "in the afternoon" (codex round 30, P2) — the day
  // period is parsed by parseSpokenSlot and must match the slot.
  'in', 'morning', 'afternoon',
  'noon', 'midnight', 'am', 'pm', 'a', 'm', 'p', 'o', 'clock',
  'sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday',
  'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august',
  'september', 'october', 'november', 'december',
]);
const BENIGN_CLOSERS = [
  'and just let us know if anything changes',
  'just let us know if anything changes',
  'and let us know if anything changes',
  'let us know if anything changes',
  'and thanks so much', 'thanks so much', 'thank you', 'see you then',
];
function turnHasAffirmativeCommitmentForm(normalizedTurn) {
  const toks = normalizedTurn.split(' ').filter(Boolean);
  let i = 0;
  while (i < toks.length && COMMITMENT_OPENER_TOKENS.has(toks[i])) i += 1;
  let rest = `${toks.slice(i).join(' ')} `;
  const head = COMMITMENT_HEADS.find((h) => rest.startsWith(h));
  if (!head) return false;
  rest = rest.slice(head.length).trim();
  for (const closer of BENIGN_CLOSERS) {
    if (rest === closer || rest.endsWith(` ${closer}`)) {
      rest = rest.slice(0, rest.length - closer.length).trim();
      break;
    }
  }
  return rest.split(' ').every((tok) => (
    !tok
    || SLOT_WORDS.has(tok)
    || /^\d{1,4}$/.test(tok)
    || /^\d{1,2}(st|nd|rd|th)$/.test(tok)
  ));
}

// Shared normalization for commitment text: lowercase alnum tokens with the
// punctuated day-period collapse ("10 a.m." → "10 am") applied consistently
// to quotes AND sentences, so containment never breaks on formatting.
function normalizeCommitmentText(s) {
  return ` ${normalizeForGrounding(s)} `.replace(/ ([ap]) m(?= )/g, ' $1m').replace(/\s+/g, ' ').trim();
}

// SENTENCE-scoped grounding (codex P0, round 7i): checking form on the TURN
// while binding the slot from the QUOTE let a splice through — "We will see
// you Tuesday at 10 AM. Are you booked Sunday at noon?" with the second
// sentence pinned passed the form check via the first. Sentence boundaries
// are preserved (split on .!?; after collapsing "a.m."/"p.m." so the
// abbreviation dots don't split), and the PINNED sentence (the one
// containing the quote) must: pass the negation/conditional screens,
// satisfy the closed vocabulary AND the affirmative commitment form, and
// bind the slot. A quote spanning sentences grounds nowhere and fails
// closed; if the quote appears in several sentences, EVERY one must pass
// (ambiguity fails closed).
//
// OTHER sentences of the same turn (codex P1, live miss 17ed9362, through
// codex round 27) went through 18+ rounds of an ever-more-precise
// blacklist-then-whitelist clearance test (otherSentenceIsClean and its
// conditional-clause/scheduling-predicate/benign-topic machinery), each
// round finding a new phrasing that slipped past the round before it. Owner
// ruling 2026-09-25 (SINGLE-SENTENCE RULE) replaced all of that: an OTHER
// sentence is no longer judged on its content at all — see
// COMMITMENT_TURN_ACKNOWLEDGEMENTS and agentCommitmentSentenceVerified,
// below, where any OTHER sentence besides a bare acknowledgement now fails
// the turn closed to triage, whatever it says.
// Splits one speaker turn into its sentences. Sentence chunks KEEP their
// terminator (codex P0, round 7n): splitting on [.!?;]+ discarded the "?"
// that makes "So we will confirm it for noon on Sunday?" a QUESTION — an
// interrogative sentence can never be the commitment sentence. "a.m."/
// "p.m." abbreviation dots are collapsed first so they don't split a
// sentence in two.
// Codex round 30, P1 (:851): non-ASCII question marks (fullwidth "？",
// Arabic "؟", Greek ";", "‽", "⁇"/"⁈"/"⁉", reversed "⸮") terminate a
// sentence and mark it interrogative exactly like "?", and an inverted "¿"
// marks it interrogative; fullwidth/ideographic full stops and "！" end a
// sentence like "." / "!". Folded to ASCII before splitting so every
// downstream interrogative check sees them.
const UNICODE_QUESTION_MARKS_RE = /[\uFF1F\u061F\u037E\u203D\u2047\u2048\u2049\u2E2E]/g;
const UNICODE_STOPS_RE = /[\u3002\uFF0E]/g;
function splitSentences(turn) {
  const folded = String(turn)
    .replace(UNICODE_QUESTION_MARKS_RE, '?')
    .replace(UNICODE_STOPS_RE, '.')
    .replace(/\uFF01/g, '!');
  // Codex round 32, P2: collapsing "a.m."/"p.m." used to eat the period that
  // also ENDS the sentence ("… at 10 a.m. Okay." became one sentence ending
  // "am okay" and held a real booking). The final dot stays a sentence break
  // when a new capitalized word follows that is not a weekday/month (so "10
  // a.m. Sunday" still stays one sentence).
  const collapsed = folded.replace(/\b([ap])\.\s?m(\.?)(?=(\s+)(\S+)|)/gi, (_m, ap, dot, _gap, next) => {
    const nextWord = String(next || '').replace(/[^A-Za-z]/g, '');
    const newSentence = dot && /^[A-Z]/.test(nextWord)
      && !WEEKDAY_NAMES.includes(nextWord.toLowerCase()) && !MONTH_NAMES.includes(nextWord.toLowerCase());
    return `${ap.toLowerCase()}m${newSentence ? '.' : ''}`;
  });
  const chunks = (collapsed.match(/[^.!?;]+[.!?;]*/g) || []);
  return chunks
    .map((c) => ({ raw: c, ns: normalizeCommitmentText(c), interrogative: /[?\u00BF]/.test(c) }))
    .filter((s) => s.ns);
}

// LATER-TURN SINGLE-SENTENCE RULE (owner ruling 2026-09-25, round 28
// extension). Codex rounds 23-27 built the same kind of ever-widening
// term-list/restatement screen for LATER turns (RETRACTION_MARKER_TERMS,
// LATER_TURN_SLOT_TERMS, a same-slot-restatement carve-out on the agent
// side, CALLER_CAVEAT_TERMS/CALLER_REFUSAL_STEM_RE on the caller side) that
// the committing-turn whitelist had already gone through 18 rounds of before
// the owner replaced it outright (see COMMITMENT_TURN_ACKNOWLEDGEMENTS,
// below) -- round 28 found four more open threads on exactly this
// later-turn screen (a withdrawal that named no retraction-marker term, a
// non-slot condition read as preserving the commitment, a pronoun-based
// approval deferral, and a bare calendar date read as a later slot change).
// The owner ruling now applies the SAME single-sentence rule to every turn
// AFTER the committing one, whoever is speaking: laterSentenceRetracts,
// below (defined after COMMITMENT_TURN_ACKNOWLEDGEMENTS, which it shares).
// SINGLE-SENTENCE RULE (owner ruling 2026-09-25, final). 18 Codex rounds of
// otherSentenceIsClean each found a new phrasing in an OTHER sentence of the
// committing turn that slipped past the closed-vocabulary/allowlist screen
// of the round before it ("We need you confirming it.", "Let us know if
// anything changes, and then we will put you down.", "Okay will come in the
// email.", "It should go to him." — round 18 alone). Rather than keep
// chasing new phrasings, the owner ruled MORE RESTRICTIVE than every prior
// round: a committing agent turn now grounds ONLY when the pinned
// commitment sentence stands ALONE in that turn. Any other sentence sends
// the call to triage for a human look, even one that would have cleared the
// old whitelist — the owner explicitly accepts that some real bookings will
// now get a human review instead of auto-booking.
//
// The one narrow allowance: a whole OTHER sentence that, after
// normalization, is EXACTLY one of this tiny acknowledgement list. Matched
// whole-sentence only (otherSentenceIsBareAcknowledgement, below) — never a
// prefix, never a combination of list words, never a substring — so "Okay
// will come in the email." (round 18) does NOT read as "Okay" plus a
// tolerated remainder: splitSentences only ever splits on [.!?;], so this
// unpunctuated sentence is one unit and its full normalized text is checked
// against the whole list, not any prefix of it.
const COMMITMENT_TURN_ACKNOWLEDGEMENTS = new Set([
  'yes', 'yeah', 'okay', 'ok', 'alright', 'all right', 'perfect', 'great',
  'awesome', 'sounds good', 'thank you', 'thanks', 'no problem',
]);
// A sentence made ENTIRELY of listed phrases, back to back ("Okay, thank
// you." → "okay thank you", "Alright, bye.") is still nothing but
// acknowledgement — requiring a single exact phrase sent the most common
// real wrap-up ("Okay, thank you.") to triage. Every token must belong to a
// listed phrase; any other word ("Okay will come in the email.") fails, so a
// sequence can never carry a withdrawal, condition or deferral.
function isPhraseSequence(ns, phraseSets) {
  const toks = String(ns || '').split(' ').filter(Boolean);
  if (!toks.length) return false;
  const reachable = [true];
  for (let i = 0; i < toks.length; i += 1) {
    if (!reachable[i]) continue;
    for (const set of phraseSets) {
      for (const phrase of set) {
        const words = phrase.split(' ');
        if (words.every((w, k) => toks[i + k] === w)) reachable[i + words.length] = true;
      }
    }
  }
  return reachable[toks.length] === true;
}
// A question-marked acknowledgement ("We'll see you Sunday at noon. Okay?")
// is a tag question asking the caller to confirm, not an acknowledgement
// (Codex round 29) — it never qualifies, in the committing turn or later.
function otherSentenceIsBareAcknowledgement(other) {
  return !other.interrogative && isPhraseSequence(other.ns, [COMMITMENT_TURN_ACKNOWLEDGEMENTS]);
}
// LATER_TURN_CLOSERS extends the acknowledgement list with the call-ending
// phrases a routine wrap-up actually uses that a mid-call acknowledgement
// would not (owner ruling 2026-09-25, round 28 extension) — still
// whole sentences made only of listed phrases (isPhraseSequence), same as
// COMMITMENT_TURN_ACKNOWLEDGEMENTS.
const LATER_TURN_CLOSERS = new Set([
  'bye', 'goodbye', 'have a good day', 'have a great day', 'you too',
  'thank you so much', 'talk to you then', 'see you then',
]);
// True when a sentence in a turn AFTER the committing one is anything other
// than an exact acknowledgement/closer match — the single rule that
// replaces every later-turn term list and restatement carve-out rounds
// 23-27 built, for both speakers alike.
function laterSentenceRetracts(sentence) {
  return sentence.interrogative
    || !isPhraseSequence(sentence.ns, [COMMITMENT_TURN_ACKNOWLEDGEMENTS, LATER_TURN_CLOSERS]);
}
function agentCommitmentSentenceVerified(quote, transcript, confirmedStartAt, callStartedAt) {
  const q = normalizeCommitmentText(quote);
  if (!q || q.length < 12) return false;
  const turns = [];
  for (const line of String(transcript || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const m = line.match(/^\s*(agent|caller)\s*:\s*(.*)$/i);
    if (!m) return false;
    turns.push({ agent: m[1].toLowerCase() === 'agent', text: m[2] });
  }
  if (!turns.some((turn) => turn.agent) || !turns.some((turn) => !turn.agent)) return false;
  const containing = [];
  for (let t = 0; t < turns.length; t += 1) {
    if (!turns[t].agent) continue;
    const sentences = splitSentences(turns[t].text);
    for (let i = 0; i < sentences.length; i += 1) {
      const s = sentences[i];
      if (!s.ns.includes(q)) continue;
      // Single-sentence rule: every OTHER sentence in this turn must be a
      // bare acknowledgement, or the turn is multi-sentence and fails
      // closed to triage.
      const otherSentencesClean = sentences.every((other, j) => j === i
        || otherSentenceIsBareAcknowledgement(other));
      // Later-turn single-sentence rule (owner ruling 2026-09-25, round 28):
      // every sentence in every turn AFTER the committing one, from either
      // speaker, must be a bare acknowledgement/closer or the call fails to
      // triage — "Caller: No, Sunday does not work for me." holds, and so
      // does anything else that isn't an exact list match.
      const laterTurnsClean = turns.slice(t + 1).every((later) => splitSentences(later.text)
        .every((ls) => !laterSentenceRetracts(ls)));
      containing.push({ ...s, otherSentencesClean: otherSentencesClean && laterTurnsClean });
    }
  }
  if (!containing.length) return false;
  return containing.every(({ ns, interrogative, otherSentencesClean }) => !interrogative
    && otherSentencesClean
    // codex round 4: the PINNED sentence gets the same unconditional
    // declarative-poison screen as every other sentence — "we'll see you
    // Sunday, he still needs to confirm" already fails
    // turnHasAffirmativeCommitmentForm's slot-word-only tail below, but
    // that's the form check's accident, not a guarantee this screen makes
    // explicit.
    && !sentenceHasDeclarativePoisonVocabulary(ns)
    && commitmentTurnVocabularyOk(ns)
    && !turnHasNegationOrHedge(ns)
    && !turnHasUnresolvedConditional(ns)
    && turnHasAffirmativeCommitmentForm(ns)
    && quoteBindsConfirmedSlot(ns, confirmedStartAt, callStartedAt));
}

// Slot binding (codex round-2 P1): the grounded commitment quote must refer
// to the SAME slot the extraction put in confirmed_start_at — a call that
// discusses several dates can otherwise pair an agent commitment to Tuesday
// at 10 with a model mix-up that left Sunday noon in confirmed_start_at, and
// the unauthorized Sunday appointment books. Deterministic token check on the
// normalized quote: it must contain BOTH the confirmed slot's ET weekday
// name AND its ET hour in a spoken form ("noon"/"midnight" or the 12-hour
// number). Relative-day commitments ("we'll see you tomorrow at 10") fail —
// conservative and accepted: the call date isn't threaded here, so relative
// days can't be verified and those calls stay in triage.
const WEEKDAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MONTH_NAMES = ['january', 'february', 'march', 'april', 'may', 'june', 'july',
  'august', 'september', 'october', 'november', 'december'];

// Declarative poison vocabulary (codex P1, rounds 1-2 of this PR's local+
// Codex audit): a sentence naming who has to sign off, the act of
// approving/authorizing, an unmet-approval DECLARATIVE ("Homeowner approval
// is still required."), or a plain statement that someone/something is
// unavailable poisons the pinned commitment REGARDLESS of conditional
// structure — none of "That still needs the homeowner's sign-off.",
// "Homeowner approval is still required.", or "The technician is
// unavailable." carries an "if"/"unless"/"subject to" trigger word, so a
// conditional-gated screen alone never sees them. Checked unconditionally,
// before any conditional-structure test. Built as two proper phrase lists
// (not a single narrow token like the old ` unable `) so a future round
// adds a phrase here without touching the flow below.
const AUTHORIZATION_PARTY_OR_ACT_TERMS = [
  ' homeowner ', ' owner ', ' landlord ', ' tenant ',
  ' approve ', ' approves ', ' approved ', ' approval ',
  ' sign off ', ' authorize ', ' authorizes ', ' authorized ', ' authorization ',
  ' permission ', ' confirm with ', ' check with ', ' run it by ',
  ' needs to okay ', ' decision maker ', ' decision ', ' okay with ', ' ok with ',
  ' still required ', ' still needs ', ' still need ',
  ' needs approval ', ' need approval ', ' pending approval ',
  ' waiting on ', ' waiting to hear ', ' need to confirm ', ' needs to confirm ',
  ' have to confirm ', ' has to confirm ', ' get back to you ', ' getting back to you ',
  ' need the go ahead ', ' needs the go ahead ', ' need the ok ', ' needs the ok ',
];
const UNAVAILABILITY_TERMS = [
  ' unavailable ', ' not available ', ' no availability ', ' booked up ',
  ' fully booked ', ' no openings ', ' no opening ', ' cant make ', ' can t make ',
  ' cannot make ', ' cannot ', ' unable ', ' not free ', ' has no time ',
  ' doesn t have time ', ' does not have time ',
  // Codex round 11, P1 (:1331): "We are (all) booked." is the business
  // stating it has NO capacity — the same meaning as "booked up"/"fully
  // booked". Anchored to the first-person-plural subject so "You're all
  // booked." / "It's booked." (the caller's slot) are untouched.
  ' we are booked ', ' we re booked ', ' we are all booked ', ' we re all booked ',
];
// Anchored companion to AUTHORIZATION_PARTY_OR_ACT_TERMS (codex round 4,
// finding 1): "I need him to confirm the appointment." names no term from
// that phrase list, and every one of its individual WORDS (i/need/him/to/
// confirm/the/appointment) is ordinary COMMITMENT_TURN_VOCAB on its own —
// round 3's assumption that these two lists are "by construction" excluded
// from the base vocabulary was true only because the words each list uses
// happened not to overlap with base vocab THEN; "him"/"need"/"confirm" are
// all base vocab now. Two anchored SHAPES (never an ever-growing word list):
//   (a) "need(s)"/"going to need" + a PARTY (him/her/them/someone/the
//       owner/the homeowner/the client — codex round 8: also the CALLER
//       themself, you/us/me/you guys/y'all, normalized text strips
//       apostrophes so "y all" — "I need YOU to okay it." names no party
//       from the original third-party-only list, since the caller isn't a
//       third party) + "to" + an AUTHORIZATION VERB (confirm/approve/sign
//       off/sign/okay/ok/authorize), with an optional trailing object
//       (codex round 8: "okay IT"/"sign off ON IT"/"confirm IT" are the
//       same shape as the bare verb, just with a pronoun object) — the
//       third-party INFINITIVE form, "I need him/you TO confirm (it)".
//   (b) codex round 6, P1: "We need your okay." names no party/verb pair
//       from shape (a) either (it's a DIRECT OBJECT, not "him to confirm").
//       "need(s)/going to need/waiting on/waiting for" + a POSSESSIVE
//       (your/his/her/their/the owner's/the homeowner's/the client's —
//       normalized text strips apostrophes, so "owner s") + an
//       AUTHORIZATION NOUN (okay/ok/approval/confirmation/go ahead/sign
//       off/permission/authorization/blessing) directly, no "to <verb>".
// Codex round 13, P1 (:1084): "We need your yes." — a bare "yes" is an
// authorization noun too ("your yes" = your approval), as is "green light".
// One shared alternative for every approval-noun shape below (possessive,
// request, non-possessive), so a noun added once poisons in all three.
// ("go-ahead"/"sign-off" normalize to "go ahead"/"sign off".)
// The OBJECT-form approval PARTY shared by every anchored approval shape
// below (third parties and the caller themself; normalized text strips
// apostrophes, so "y all"). Codex round 14, P1 (:1037): hoisted into one
// alternative so the delegated-decision shape reuses exactly this set, with
// "my boss"/"the boss" added (only ever widens what poisons).
const APPROVAL_PARTY_ALT = '(?:him|her|them|someone|the owner|the homeowner|the client|you|us|me|you guys|y all|my boss|the boss|his boss|her boss)';
const AUTHORIZATION_NOUN_ALT = '(?:okay|ok|yes|approval|confirmation|go ahead|green light|sign off|permission|authorization|blessing)';
const AUTHORIZATION_NEED_RE = new RegExp(`\\b(?:(?:need|needs|going to need) ${APPROVAL_PARTY_ALT} to (?:confirm|approve|sign off|sign|okay|ok|authorize)(?: it| on it)?|(?:need|needs|going to need|waiting on|waiting for) (?:your|his|her|their|the owner s|the homeowner s|the client s) ${AUTHORIZATION_NOUN_ALT})\\b`);
// codex round 7, P1(b): AUTHORIZATION_NEED_RE covers "need"/"waiting on"
// TRIGGERS; this covers the ACT of chasing that authorization down —
// "should get your okay.", "have to get his sign off.", "once we have your
// go ahead" — none of which say "need" or "waiting on" at all. Anchored
// SHAPE, not a word list: (get/getting/obtain/secure/have/wait for/waiting
// for) + a POSSESSIVE (your/his/her/their/the owner's/the homeowner's/the
// client's — normalized text strips apostrophes) + an AUTHORIZATION NOUN.
const APPROVAL_REQUEST_RE = new RegExp(`\\b(?:get|getting|obtain|secure|have|wait for|waiting for) (?:your|his|her|their|the (?:owner|homeowner|client) s) ${AUTHORIZATION_NOUN_ALT}\\b`);
// Codex round 10, P1 (:1044): the NON-possessive form — "We need the
// okay." / "Just have to get an approval." — names the same outstanding
// authorization with an article instead of an owner. Fails closed: "we
// have the okay" also poisons, which only ever leaves a turn in triage.
// Codex round 16, P1 (:1109): DEMONSTRATIVE determiners — "We need that
// okay." / "need this approval" — are the same outstanding-authorization
// shape, so that/this/any join the determiner set.
// Codex round 22, P1 (:1121): ASR/elliptical "We need yes." drops the
// determiner. For the unambiguous NEED verbs (need/require/wait for) the
// determiner is now optional; get/have keep requiring one, since "have
// okay"/"get yes" are not natural and "okay"/"yes" double as openers.
const NON_POSSESSIVE_APPROVAL_RE = new RegExp(`\\b(?:(?:need|needs|needed|require|requires|get|getting|obtain|secure|have|wait for|waiting for) (?:the|an|a|some|that|this|any)|need|needs|needed|require|requires|wait for|waiting for) ${AUTHORIZATION_NOUN_ALT}\\b`);
// Codex round 9, P1 (:713): neither AUTHORIZATION_NEED_RE nor
// APPROVAL_REQUEST_RE covers a DIRECTIVE the agent gives to have a third
// party grant approval — "I will tell him to okay it." names no "need"/
// "waiting"/"get...your" trigger, and every one of its words
// (i/will/him/to/okay/it) is ordinary COMMITMENT_TURN_VOCAB; "tell" itself
// only reached the sentence because BENIGN_CONDITIONAL_GLUE_WORDS is passed
// to turnVocabularyTokenOk for EVERY other sentence in otherSentenceIsClean,
// not just a conditional one (see that Set's comment) — so the whole
// sentence read as clean. A third anchored SHAPE, same family as (a)/(b)
// above: (tell/ask/have/get) + a PARTY (the same third-party/caller set as
// AUTHORIZATION_NEED_RE) + an optional "to" + an AUTHORIZATION VERB
// (confirm/approve/sign off/sign/okay/ok/authorize), with the same optional
// trailing object ("it"/"on it") — "tell him to okay it", "ask her to
// approve it", "have him sign off on it". "to" is optional because the
// causative forms ("have"/"get") read naturally without it ("have him sign
// off"); being lenient here only widens what poisons, never what grounds.
// Codex round 20, P1 (:1138): the directive can go through a CHANNEL —
// "We'll text him to okay it." / "We'll send him a link to approve it." —
// and stripBenignTopicPhrases later removes the channel verb, leaving only
// whitelisted words. Channel verbs join the directive set, and up to three
// object words ("a link", "the email") may sit between the party and "to".
const THIRD_PARTY_APPROVAL_DIRECTIVE_RE = new RegExp(`\\b(?:tell|ask|have|get|text|txt|email|e mail|message|call|phone|ring|remind|ping|contact|send|shoot) ${APPROVAL_PARTY_ALT} (?:(?:[a-z]+ ){0,3}to )?(?:confirm|approve|sign off|sign|okay|ok|authorize)(?: it| on it)?\\b`);
// Codex round 9, P1 (:1048): AUTHORIZATION_NEED_RE's shape (a) only covers
// "need(s) <PARTY> to <verb>" where the party needing to act is the OBJECT
// of "need" — it never matches a SUBJECT-LED phrasing where the party
// needing to act IS the sentence's subject: "You need to okay it." names no
// object party at all (there's nothing between "need" and "to"), and every
// one of its words (you/need/to/okay/it) is ordinary COMMITMENT_TURN_VOCAB,
// so it read as clean. A fourth anchored SHAPE, same family as (a)/(b)/the
// third-party directive above: a PARTY (the same third-party/caller set,
// now including the "he/she/they" subject forms and "you"/"y'all"/"you
// guys" for the caller) as the SENTENCE'S SUBJECT, directly followed by a
// need-auxiliary (need/needs/have/has/got/gotta/must), an optional "to",
// and an AUTHORIZATION VERB, with the same optional trailing object
// ("it"/"on it") as the other shapes — "you need to okay it", "he has to
// sign off", "they must approve it", "you guys gotta authorize it". Also
// covers the phrase-verb "give the go ahead" (no trailing-object variant
// needed; the phrase already ends the verb).
// Codex round 11, P1 (:1126): FIRST-PERSON subjects — "I need to okay
// it." / "We need to okay it." — are the same outstanding-approval shape
// (the agent's side still has to authorize), so "i"/"we" join the subject
// set. The auxiliary + authorization-verb anchor is unchanged: "We have
// confirmed" / "I have okayed it" never match ("confirm"/"okay" must end at
// a word boundary), so the past-tense reinforcement forms still ground.
// Codex round 12, P1 (:1137): a FUTURE/MODAL auxiliary between the subject
// and the need-auxiliary — "You'll need to okay it." normalizes to "you ll
// need to okay it", and "ll"/"will" are whitelisted, so the subject was never
// directly followed by "need". Up to two modal/adverb tokens (ll/will/would/
// d/should/may/might/shall/re going to/are going to/going to/gonna/still/
// also/just) may now sit between them — "you'll need to", "you will have
// to", "they're going to need to", "he'll still have to". Only widens what
// poisons; the auxiliary + authorization-verb anchor is unchanged.
// Codex round 19, P1 (:1169, :1215): the subject can also be MISSING —
// an ASR fragment ("Need to okay it.", "Have to okay it.") at the start of
// the sentence after at most two openers — or INHERITED through a
// coordinator ("You may get a text and need to okay it." — the benign
// routing span carried the subject, so no subject sits before "need").
// Both now take the same slot as a named subject; the auxiliary +
// authorization-verb anchor is unchanged.
const SUBJECT_LED_APPROVAL_NEED_RE = /(?:^(?:(?:so|and|but|yeah|yep|yes|ok|okay|alright) ){0,2}|\b(?:i|we|you|he|she|they|someone|the owner|the homeowner|the client|y all|you guys|and|or|but|then|so|also) )(?:(?:ll|will|would|d|should|may|might|shall|re going to|are going to|is going to|going to|re gonna|are gonna|gonna|still|also|just) ){0,2}(?:need|needs|have|has|got|gotta|must)(?: to)? (?:confirm|approve|sign off|sign|okay|ok|authorize|give the go ahead)(?: it| on it)?\b/;
// Unconditional declarative-poison check (codex rounds 2, 4, 7, 9 and this
// round): either term list, or any anchored shape, anywhere in the sentence
// poisons regardless of conditional structure. Restored as a real function
// and run FIRST in otherSentenceIsClean's whitelist (codex round 4, finding
// 1) — round 3 assumed the vocabulary early-return alone would already
// reject these words, but "him"/"need"/"confirm"/"the"/"appointment" are all
// in COMMITMENT_TURN_VOCAB, so commitmentTurnVocabularyOk(other.ns) returned
// true and short-circuited past clauseIsBenign entirely, before it ever
// ran. This screen must run BEFORE the whitelist early return, not after.
// It also guards the PINNED commitment sentence
// (agentCommitmentSentenceVerified's final check, below) as a second,
// independent layer: "we'll see you Sunday, he still needs to confirm"
// already fails turnHasAffirmativeCommitmentForm's slot-word-only tail
// today, but that's an accident of the form check, not a guarantee — this
// check makes the safety property explicit rather than incidental.
// Codex round 14, P1 (:1037): a DELEGATED decision — "It's up to him." —
// names no approval verb or noun at all, and every word (it/s/up/to/him) is
// ordinary COMMITMENT_TURN_VOCAB. Anchored shape: (it's/that's) + optional
// "all" + (up to/on) + APPROVAL_PARTY_ALT ("It's up to him", "That's on the
// owner"), a bare "up to <PARTY>" fragment ("Up to you."), or a SUBJECT
// party that decides ("He decides", "The owner has the final say", "You
// make the call").
const DELEGATED_DECISION_RE = new RegExp(`\\b(?:(?:(?:it s|it is|its|that s|that is|thats) (?:all )?)?up to ${APPROVAL_PARTY_ALT}|(?:it s|it is|its|that s|that is|thats) (?:all )?on ${APPROVAL_PARTY_ALT}|(?:he|she|they|someone|the owner|the homeowner|the client|you|y all|you guys|my boss|the boss|his boss|her boss) (?:decides|decide|makes the call|make the call|has the final say|have the final say|has to decide|have to decide|gets to decide|get to decide))\\b`);
// Codex round 14, P1 (:1476): agent/caller-side MODAL uncertainty — "We may
// get you in." — stayed clean because "may" is vocabulary (the month). A
// subject + (may/might/could possibly/should be able to/may|might|could be
// able to) poisons. The month use never has a subject directly before it
// followed by a word ("see you May 3rd"/"May the 3rd" are excluded by the
// lookahead; "in May" has no subject), and the benign notification-routing
// modals ("it may go to him", "you may get a text") are removed first by
// BENIGN_MODAL_ROUTING_RE, an anchored phrase, before the test.
// Codex round 15, P1 (:1192): stripping the benign span whole also stripped
// its SUBJECT, so a verb coordinated onto it — "It may go to him and may put
// you down." / "…go to him, may put you down." — lost the subject the
// regex keys on. The benign span is now replaced by its own subject (the
// span is exempt, the subject is not), and a coordinator (and/or/but/then/
// so/also) directly before the modal counts as carrying the subject over.
// "It may go to him." / "You may get a text." alone still leave only the
// bare subject behind, so they stay benign.
const MODAL_UNCERTAINTY_RE = /\b(?:we|i|you|it|that|this|he|she|they|and|or|but|then|so|also) (?:may(?= [a-z])(?! the \d)|might|could possibly|should be able to|may be able to|might be able to|could be able to)\b/;
// Codex round 18, P1 (:746): a bare "It may go to him." names no topic and
// can route the decision itself, so the pronoun form is benign only with
// the notification/email/text named.
const BENIGN_MODAL_ROUTING_RE = /\b(?:(you) may (?:get|receive) (?:a|an|the) (?:text message|text|email|notification|confirmation text|confirmation email)|(it|that) may (?:go|be sent|be going) to (?:him|her|them|you) the (?:notification|email|text))\b/g;
function sentenceHasModalUncertainty(ns) {
  return MODAL_UNCERTAINTY_RE.test(ns.replace(BENIGN_MODAL_ROUTING_RE, (_span, you, itThat) => you || itThat));
}
// Codex round 17, P1 (:1020): an approval named as the SUBJECT of a future
// or pending verb — "The okay will come in the email." / "Your approval
// should come through." — is still outstanding authorization, and once the
// benign topic ("email") is stripped every remaining token is whitelisted.
// Anchored shape on the RAW sentence: a determiner + an approval noun
// (AUTHORIZATION_NOUN_ALT minus "confirmation", which names the ordinary
// booking-confirmation message: "The confirmation will come by text.") + a
// future/pending auxiliary.
// Codex round 18, P1 (:1213): ASR drops the article — "Okay will come in
// the email." The determiner is now optional for the unambiguous approval
// nouns anywhere, and for okay/ok/yes (also ordinary discourse openers) at
// the start of the sentence, after at most one opener.
const PENDING_APPROVAL_AUX_ALT = '(?:will|ll|would|should|shall|is going to|s going to|has to|needs to|still|is still|s still|is coming|s coming|comes|come|is pending|s pending)';
const PENDING_APPROVAL_SUBJECT_RE = new RegExp(
  `\\b(?:(?:the|your|his|her|their|that|this|an|a|our) )?(?:approval|go ahead|green light|sign off|permission|authorization|blessing) ${PENDING_APPROVAL_AUX_ALT}\\b`
  + `|\\b(?:the|your|his|her|their|that|this|an|a|our) (?:okay|ok|yes) ${PENDING_APPROVAL_AUX_ALT}\\b`
  + `|^(?:(?:so|and|but|yeah|yep|yes|ok|okay|alright) )?(?:okay|ok|yes) ${PENDING_APPROVAL_AUX_ALT}\\b`,
);
// Codex round 21, P1 (:1143, :1181): the approval-verb family, closed at
// the VERB instead of per carrier. Every shape so far — directives ("tell
// him to okay it", "send the email to him to okay it"), needs ("need to
// okay it"), future promises ("You will okay it.") — puts an authorization
// verb right after an infinitive "to" or a modal/future auxiliary. That
// position alone now poisons, whoever the subject is and whatever
// channel or object sits before it. "confirm" is left out on purpose: it
// is a pinned commitment head ("We'll confirm you for…") and already a
// SCHEDULING_PREDICATE_TERMS entry for every other sentence.
const APPROVAL_VERB_USE_RE = /\b(?:to|will|ll|would|d|should|shall|can|could|must|gonna|may|might|please) (?:approve|sign off|sign|okay|ok|authorize|give the go ahead|give the okay|give the green light)\b/;
function sentenceHasDeclarativePoisonVocabulary(ns) {
  const padded = ` ${ns} `;
  return AUTHORIZATION_PARTY_OR_ACT_TERMS.some((t) => padded.includes(t))
    || UNAVAILABILITY_TERMS.some((t) => padded.includes(t))
    || AUTHORIZATION_NEED_RE.test(ns)
    || APPROVAL_REQUEST_RE.test(ns)
    || NON_POSSESSIVE_APPROVAL_RE.test(ns)
    || THIRD_PARTY_APPROVAL_DIRECTIVE_RE.test(ns)
    || SUBJECT_LED_APPROVAL_NEED_RE.test(ns)
    || DELEGATED_DECISION_RE.test(ns)
    || PENDING_APPROVAL_SUBJECT_RE.test(ns)
    || APPROVAL_VERB_USE_RE.test(ns)
    || sentenceHasModalUncertainty(ns);
}
// Codex rounds 1-27 built an ever-more-precise CLEARANCE test for one OTHER
// sentence in the committing turn (conditional-clause extraction, a
// scheduling-predicate screen, a curated non-booking-topic allowlist, a
// closed OTHER_SENTENCE_ALLOWED_SHAPES allowlist) -- otherSentenceIsClean,
// clauseIsBenign, extractConditionalClauses, stripBenignTopicPhrases,
// sentenceHasSchedulingPredicate and their supporting term lists/regexes.
// Owner ruling 2026-09-25 (SINGLE-SENTENCE RULE, see
// COMMITMENT_TURN_ACKNOWLEDGEMENTS above) replaced all of that machinery: an
// OTHER sentence no longer gets judged on its content at all -- it is either
// a bare acknowledgement or the turn fails closed. Removed as dead code
// rather than left unreachable.

// Canonical ET wall clock (codex P0, round 7h): the BOOKING path preserves
// the LITERAL wall clock of an ET-offset timestamp even when the seasonal
// offset is wrong (see v2IsoToEtWallClock in call-recording-processor.js —
// a July "12:00-05:00" books NOON, not the 13:00 EDT instant). Binding must
// validate the same wall clock booking writes, or a quote for 1 PM could
// authorize a visit that books at noon. Mirrors that helper exactly:
// ET offsets → literal wall clock; Z/foreign offsets → instant rendered in
// ET; no offset → literal. Returns "YYYY-MM-DDTHH:MM" or null.
function etWallClockOfConfirmedStart(value) {
  const raw = String(value || '');
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(raw)) return null;
  if (/(?:-04:?00|-05:?00)$/.test(raw)) return raw.slice(0, 16);
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw)) {
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) {
      try {
        const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
          timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
          hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
        }).formatToParts(parsed).map((p) => [p.type, p.value]));
        return `${parts.year}-${parts.month}-${parts.day}T${parts.hour === '24' ? '00' : parts.hour}:${parts.minute}`;
      } catch { return null; }
    }
    return null;
  }
  return raw.slice(0, 16);
}

// Slot facts of the confirmed start, from the CANONICAL ET wall clock — the
// same value booking writes (see etWallClockOfConfirmedStart above). Null
// when the slot is unreadable or outside the calendar window below.
//
// Calendar disambiguation (codex round-5 P1, tightened round 7): a weekday
// name alone cannot distinguish "this Sunday" from "next Sunday". Compare
// ET CALENDAR dates (an absolute 168h window is not calendar-unique around
// DST transitions) and require the slot to fall 1–6 ET days after the
// call's ET date: same-day is rejected (a "Sunday" spoken on a Sunday is
// ambiguous between today and next week) and day 7 is rejected (same
// weekday again). Within 1–6 days every weekday names exactly one date.
function confirmedSlotFacts(confirmedStartAt, callStartedAt) {
  const wall = etWallClockOfConfirmedStart(confirmedStartAt);
  const call = new Date(String(callStartedAt || ''));
  if (!wall || Number.isNaN(call.getTime())) return null;
  const [year, month, day, hour] = [[0, 4], [5, 7], [8, 10], [11, 13]].map(([a, b]) => Number(wall.slice(a, b)));
  let dayDiff;
  try {
    const callYmd = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(call);
    dayDiff = (Date.UTC(year, month - 1, day) - Date.parse(`${callYmd}T00:00:00Z`)) / 86400000;
  } catch { return null; }
  // A calendar date is timezone-free, so the UTC day-of-week of the wall
  // date is exact.
  const weekday = WEEKDAY_NAMES[new Date(Date.UTC(year, month - 1, day)).getUTCDay()];
  const monthName = MONTH_NAMES[month - 1];
  if (!(dayDiff >= 1 && dayDiff <= 6) || !weekday || !monthName) return null;
  return { year, month, day, weekday, monthName, hour24: hour, hour12: hour % 12 || 12, period: hour >= 12 ? 'pm' : 'am' };
}

// What ONE normalized sentence says about a slot, parsed once into a flat
// mention structure (codex round 13, P2: the binder used to interleave
// parsing and comparison in one 57-branch function). Every field is
// slot-independent; SLOT_BINDING_CHECKS, below, compares it to the slot.
//
// Numbers: every RUN of consecutive number tokens is kept with its
// position (codex round-7j/7k: position matters, not just membership —
// "Sunday 8/2/2 at noon" must not bind a 2026-08-02 slot because the
// trailing 2 happens to equal the day). A lone number directly after
// "the", a weekday, or a month name is in DATE position (codex round 11,
// P1 :1605 — "Sunday the 10 at 10 o'clock" must match the slot DAY, not
// just the hour) unless the next token marks it as an hour (am/pm/o'clock:
// "the 10 o'clock slot", "Sunday 10 am").
//
// Times (codex round-5 P1 — exact binding, not presence): period-attached
// hours ("10 am", "10 00 am"), noon (12 pm) / midnight (12 am), "N
// o'clock" with an optional attached period, and a bare "at N" ONLY when
// it ends the sentence or precedes "on <weekday>" (anywhere else "at 10" is
// too likely an address or unrelated number). A form with no attached
// period (live miss 17ed9362: "at 10 o'clock") takes the sentence's
// STANDALONE period when it states one (codex round 13, P1 :1659: "We'll
// see you Sunday PM at 10." is 22:00, not the inferred 10:00), and only
// otherwise infers one from the Waves business day (7–11 morning, 12 noon,
// 1–6 afternoon). Mentions dedupe by meaning ("12 pm" + "noon" is one);
// any unparseable hour is an invalid mention and fails the binding.
// Codex round 30, P1 (:1341): the date prepositions "for"/"on" also put a
// lone cardinal in date position ("confirmed for 10 Sunday", "Sunday on 10
// at 10 o'clock" — ASR drops the article/ordinal), still exempt when the
// next token marks an hour ("for 10 o'clock", "on 10 am").
const DATE_POSITION_PREV = new Set(['the', 'for', 'on', ...WEEKDAY_NAMES, ...MONTH_NAMES]);
// Codex round 30, P2 (:1350): spoken day periods ("10 o'clock in the
// morning", "3 o'clock in the afternoon") state the period like a standalone
// am/pm — they take precedence over business-hours inference and must match
// the slot's period.
const SPOKEN_DAY_PERIODS = { morning: 'am', afternoon: 'pm' };
const SPOKEN_DAY_PERIOD_HOURS = { morning: [5, 11], afternoon: [12, 17] };
const HOUR_MARKER_NEXT = new Set(['am', 'pm', 'o', 'oclock']);
// A period token is ATTACHED when it follows an hour ("10 pm", "10 00 pm")
// or an o'clock ("10 o'clock pm"); any other am/pm is a STANDALONE period.
const PERIOD_ATTACHED_PREV_RE = /^(?:\d{1,2}|clock|oclock)$/;
const DAY_NUMBER_RE = /^\d{1,2}(?:st|nd|rd|th)?$/;
const ORDINAL_DAY_RE = /^\d{1,2}(?:st|nd|rd|th)$/;
const SPOKEN_TIME_RES = [
  /(?:^| )(\d{1,2})(?: 00)? (am|pm)(?= |$)/g,
  /(?:^| )(\d{1,2}) o ?clock(?: (am|pm))?(?= |$)/g,
  new RegExp(`(?:^| )at (\\d{1,2})(?= $| on (?:${WEEKDAY_NAMES.join('|')})(?= |$))`, 'g'),
];
function inferPeriodFromBusinessHours(n) {
  if (n >= 7 && n <= 11) return 'am';
  return n >= 1 && n <= 12 ? 'pm' : null;
}
function parseSpokenSlot(normalizedSentence) {
  const ns = String(normalizedSentence || '');
  const toks = ns.split(' ');
  const at = (i) => toks[i] || '';
  const numberRuns = [];
  toks.forEach((tok, i) => {
    if (!/^\d{1,4}$/.test(tok)) return;
    if (!/^\d{1,4}$/.test(at(i - 1))) numberRuns.push({ nums: [], prev: at(i - 1) });
    numberRuns[numberRuns.length - 1].nums.push(Number(tok));
    numberRuns[numberRuns.length - 1].next = at(i + 1);
  });
  const periods = new Set([
    ...toks.filter((t, i) => (t === 'am' || t === 'pm') && !PERIOD_ATTACHED_PREV_RE.test(at(i - 1))),
    ...toks.filter((t) => SPOKEN_DAY_PERIODS[t]).map((t) => SPOKEN_DAY_PERIODS[t]),
  ]);
  // More than one standalone period ("AM … PM") states no single period.
  const statedPeriod = periods.size === 1 ? [...periods][0] : null;
  const times = new Set(SPOKEN_TIME_RES.flatMap((re) => [...` ${ns} `.matchAll(re)].map((m) => {
    const n = Number(m[1]);
    const period = m[2] || (periods.size ? statedPeriod : inferPeriodFromBusinessHours(n));
    return n >= 1 && n <= 12 && period ? `${n} ${period}` : 'invalid';
  })));
  if (toks.includes('noon')) times.add('12 pm');
  if (toks.includes('midnight')) times.add('12 am');
  // Codex round 17, P1 (:1705): a LONE period initial right after the hour
  // ("10 o'clock p." → "10 o clock p") states a period the parser can't
  // read; falling back to business-hours inference would bind the wrong
  // half of the day. Reject the time outright (fails binding) instead.
  if (toks.some((t, i) => (t === 'a' || t === 'p') && PERIOD_ATTACHED_PREV_RE.test(at(i - 1)))) times.add('invalid');
  return {
    weekdays: new Set(toks.filter((t) => WEEKDAY_NAMES.includes(t))),
    months: new Set(toks.filter((t) => MONTH_NAMES.includes(t))),
    // The day number directly after each month name ("August 2nd").
    monthDays: toks.flatMap((t, i) => (MONTH_NAMES.includes(t) && DAY_NUMBER_RE.test(at(i + 1)) ? [parseInt(at(i + 1), 10)] : [])),
    ordinals: toks.filter((t) => ORDINAL_DAY_RE.test(t)).map((t) => parseInt(t, 10)),
    // Codex round 31, P1 (:1359): a LONE number must now be EXPLAINED by its
    // position — hour position (an hour marker follows: am/pm/o'clock, or
    // "at" precedes it) or date position (see DATE_POSITION_PREV) — and is
    // otherwise unexplained and fails binding. Position used to matter only
    // for date position, so a lone number anywhere else passed merely by
    // equalling the hour ("We'll see you 10 Sunday at 10 o'clock" for a
    // Sunday-the-2nd slot). Guilty unless positioned, not one more
    // preposition at a time.
    numberRuns: numberRuns.map(({ nums, prev, next }) => {
      const hourPosition = nums.length === 1 && (HOUR_MARKER_NEXT.has(next) || prev === 'at');
      const datePosition = nums.length === 1 && !hourPosition && DATE_POSITION_PREV.has(prev);
      return { nums, hourPosition, datePosition };
    }),
    spokenDayPeriods: new Set(toks.filter((t) => SPOKEN_DAY_PERIODS[t])),
    periods,
    times,
  };
}

// The complete MULTI-number shapes a slot explains: [hour12, 00] (spoken
// ":00") · [month, day] · [month, day, year] with a 2- or 4-digit slot
// year. A lone number is checked by position instead (SLOT_BINDING_CHECKS,
// codex round 31). Anything else — extra components, stray street numbers,
// prices, a 3–4 digit non-year — fails closed.
const NUMBER_RUN_SHAPES = [
  (r, s) => r.length === 2 && r[0] === s.hour12 && r[1] === 0,
  (r, s) => r.length === 2 && r[0] === s.month && r[1] === s.day,
  (r, s) => r.length === 3 && r[0] === s.month && r[1] === s.day && (r[2] === s.year || r[2] === s.year % 100),
];
// Every check must hold. Negations can't be parsed deterministically, so any
// SECOND weekday or time mention fails closed — the extraction prompt
// directs the model to pin the single final commitment sentence.
const SLOT_BINDING_CHECKS = [
  // Exactly one weekday, the slot's.
  (said, slot) => said.weekdays.size === 1 && said.weekdays.has(slot.weekday),
  // Exactly one time mention, the slot's hour AND period.
  (said, slot) => said.times.size === 1 && said.times.has(`${slot.hour12} ${slot.period}`),
  // A standalone period ("Sunday PM at 10") must be the slot's (codex round 13).
  (said, slot) => [...said.periods].every((p) => p === slot.period),
  // Explicit calendar dates (codex P1): "Sunday, August 9, at noon" shares
  // weekday+time with an August 2 slot. Any month name must be the slot's
  // only month, immediately followed by the slot's day number.
  (said, slot) => !said.months.size
    || (said.months.size === 1 && said.months.has(slot.monthName) && said.monthDays[0] === slot.day),
  // Any ordinal ("the 9th") must be the slot's day.
  (said, slot) => said.ordinals.every((d) => d === slot.day),
  // Every number run is a complete shape the slot explains, and a lone
  // number in date position is the slot's day.
  (said, slot) => said.numberRuns.every((run) => {
    if (run.nums.length === 1) {
      if (run.hourPosition) return run.nums[0] === slot.hour12;
      if (run.datePosition) return run.nums[0] === slot.day;
      return false;
    }
    return NUMBER_RUN_SHAPES.some((fits) => fits(run.nums, slot));
  }),
  // Codex round 31, P1 (:1400): a spoken day period must actually contain
  // the slot's hour — "morning" 5–11, "afternoon" 12–17 — not just share its
  // am/pm ("10 o'clock in the afternoon" never binds 22:00).
  (said, slot) => [...said.spokenDayPeriods].every((word) => {
    const [from, to] = SPOKEN_DAY_PERIOD_HOURS[word];
    return slot.hour24 >= from && slot.hour24 <= to;
  }),
];

// Binds one ALREADY-NORMALIZED commitment sentence (normalizeCommitmentText
// output) to the confirmed slot. Sentence-scoped by the caller: the slot
// facts come from the same utterance that passed the affirmative-form and
// vocabulary checks.
function quoteBindsConfirmedSlot(normalizedSentence, confirmedStartAt, callStartedAt) {
  const slot = confirmedSlotFacts(confirmedStartAt, callStartedAt);
  if (!slot) return false;
  const said = parseSpokenSlot(normalizedSentence);
  return SLOT_BINDING_CHECKS.every((check) => check(said, slot));
}

// True only when the model pinned an AGENT-spoken evidence quote for the
// scheduling.agent_committed_booking claim, that quote grounds against an
// agent turn of the source transcript (see agentQuoteGroundedInTranscript),
// AND the quote binds to the confirmed slot (see quoteBindsConfirmedSlot).
// The speaker label alone is NOT the trust boundary — it is model output like
// the rest of the extraction; the transcript grounding is what makes the
// commitment verifiable.
function hasAgentCommittedEvidence(extraction, transcript, callStartedAt) {
  return (Array.isArray(extraction?.evidence) ? extraction.evidence : []).some((e) => (
    String(e?.field_path || '') === '/scheduling/agent_committed_booking'
    && e?.speaker === 'agent'
    && agentCommitmentSentenceVerified(e?.quote, transcript, extraction?.scheduling?.confirmed_start_at, callStartedAt)
  ));
}

/**
 * True when `confirmed_start_at` lands exactly on an hour boundary (owner
 * rule: window_start is ALWAYS HH:00:00 — never :15/:30/:45). The booking
 * path copies this wall clock into window_start unchanged, so every gate
 * that newly ALLOWS a booking must check it.
 *
 * BOTH representations must be on the hour: the raw string's minutes AND
 * seconds (a schema-valid "T10:00:30" would copy a :30-second start), and
 * the canonical ET wall clock (a foreign offset like "+05:30" can carry raw
 * ":00" minutes yet book a ":30" ET wall time — the wall clock is what
 * booking writes, so it is the one that must be exact).
 */
function confirmedStartOnTheHour(confirmedStartAt) {
  // Minutes come from the canonical ET wall clock, NOT the raw string (codex
  // round-4 P2): a foreign offset like "2026-07-11T19:30:00+05:30" carries
  // raw :30 but converts to 10:00 ET, and the ET wall clock is what the
  // booking writes. Judging raw minutes parked valid hourly appointments.
  //
  // Seconds still come from the raw string, because
  // etWallClockOfConfirmedStart returns YYYY-MM-DDTHH:MM only — it has no
  // seconds to inspect. A schema-valid "T10:00:30" would otherwise copy a
  // :30-second start into window_start unchanged (the earlier round-4 P1
  // this guard was originally written for). Absent seconds count as zero.
  const rawSeconds = String(confirmedStartAt || '').match(/T\d{2}:\d{2}:(\d{2})/);
  if (rawSeconds && rawSeconds[1] !== '00') return false;
  const wall = etWallClockOfConfirmedStart(confirmedStartAt);
  return !!wall && wall.slice(14, 16) === '00';
}

// NO address-flag demotion lives here, deliberately (codex round-2 P1,
// 2026-08-01). An earlier revision of this PR demoted address_unverified /
// address_unverifiable when AV returned confirm_needed or missing_component
// with a normalized street at "premise-ish" granularity. That was unsound:
// address-validation/index.js derives those two statuses PRECISELY when the
// address is NOT verifiable — `missing_component` fires when granularity is
// not PREMISE/SUB_PREMISE (PREMISE_PROXIMITY means Google did NOT resolve a
// building), and `confirm_needed` fires on hasUnconfirmedComponents, whose
// own comment reads "Genuinely unverifiable ... Never auto-route these —
// hand to a human."
//
// There is also no narrower version worth writing: a verdict that IS a
// confirmed in-area premise already carries status validated_accept or
// corrected, neither of which raises an address block in the first place —
// so any such predicate is dead code by construction.
//
// An unverifiable address therefore keeps its hard block and reaches the
// office. The sanctioned way to rescue one is address-validation/recovery.js:
// when it confirms exactly ONE real premise the processor adopts it and files
// the advisory `address_recovered` read-back card. Do not re-add a
// routing-side demotion here.

// On-file address satisfaction (2026-09-20 call-agent audit, finding 1). A
// call from a customer we actively serve, whose record already carries a
// Google-verified address, and who stated NO address on this call — the V2
// extraction AND the merged V1 record agree, the same restatement rules the
// fail-open V1 conflict check applies — has nothing address-shaped to
// review: the tech is going where the tech always goes. In the 14 days to
// 2026-09-20, 67 BLOCKING address cards were filed on exactly this shape
// (every existing-customer scheduling call, even a plain cancellation), and
// the auto-resolver later closed them because "the customer record now has
// a service address on file". The four recoverable address flags are removed
// from BOTH the routing verdict and the card set, and recorded on the verdict
// (onFileAddressSatisfiedFlags) so ai_validation.routing keeps the audit
// trail. Never out_of_service_area — a hard block. Confirmed bookings are
// deliberately NOT touched here: they keep the gated fail-open contract in
// canAutoRoute, including its advisory read-back card.
// A COMPLETE on-file address: street AND ZIP, the same evidence the
// auto-resolver's address_moot rule demands — hasAddress alone is derived
// from address_line1 (codex r3 P2). Every path that lets the saved address
// stand in for one the caller did not state (on-file satisfaction, the
// confirmed-booking fail-open, dispatchesToOnFileAddress) asks this one
// predicate, so a legacy row with a street but no ZIP never dispatches — on
// an inbound or an outbound call.
function hasCompleteOnFileAddress(known) {
  return !!(known && known.hasAddress && String(known.addressLine1 || '').trim() && String(known.addressZip || '').trim());
}

function onFileAddressSatisfaction(flags, extraction, opts = {}) {
  const list = Array.isArray(flags) ? flags : [];
  const none = { flags: list, satisfied: [] };
  const known = opts.knownCustomer;
  if (!hasCompleteOnFileAddress(known)) return none;
  if (statesNewAddress(extraction, known)) return none;
  const rec = opts.canonicalRecord;
  if (rec && statesNewAddress({ property: { service_address: {
    street_line_1: rec.address_line1,
    street_line_2: rec.address_line2,
    city: rec.city,
    state: rec.state,
    postal_code: rec.zip,
  } } }, known)) return none;
  const satisfied = list.filter((f) => FAIL_OPEN_KNOWN_CUSTOMER_ADDRESS_FLAGS.has(f));
  if (!satisfied.length) return none;
  return { flags: list.filter((f) => !FAIL_OPEN_KNOWN_CUSTOMER_ADDRESS_FLAGS.has(f)), satisfied };
}

// GATE_CALL_UNCLEAR_SERVICE_ASSESSMENT x the whole-structure unit waiver: true
// when the extraction carries the service-unclear signal the Assessment gate
// demotes (the model's ambiguous_pest_or_service flag). With the Assessment gate
// on, such a call books the Waves Assessment row — a service OFF the whole-
// structure allowlist — so the unit waiver must not be what makes its address
// "trusted". Conservative on purpose: read from the raw extraction.
function serviceMayForceAssessment(extraction) {
  if (!extraction) return false;
  return Array.isArray(extraction.triage_flags) && extraction.triage_flags.includes('ambiguous_pest_or_service');
}

// GATE_CALL_UNCLEAR_SERVICE_ASSESSMENT — the booking-shape half. Gate on (and
// the fail-open booking it rides on), a CONFIRMED status with a start, an
// on-the-hour start, and a trusted address (positively validated, or dispatched
// to the verified on-file address). Callers only reach this inside the
// opts.failOpen + confirmed-with-start block.
function unclearServiceAssessmentApplies(extraction, opts, avPositivelyValidated) {
  if (opts.unclearServiceAssessment !== true || !opts.failOpen) return false;
  const scheduling = extraction.scheduling || {};
  if (scheduling.status !== 'confirmed' || !scheduling.confirmed_start_at) return false;
  if (!confirmedStartOnTheHour(scheduling.confirmed_start_at)) return false;
  return avPositivelyValidated || dispatchesToOnFileAddress(extraction, opts);
}

function resolveCommercialDictatedDemotion(extraction, opts, {
  confirmedWithStart, commitStartOnTheHour, appointmentBlockingFlags, unclearServiceDemotedFlags,
}) {
  if (!(opts.commercialDictatedBooking === true || opts.commercialAssessmentBooking === true)) return null;
  if (opts.transcriptLabelsTrusted !== true || !confirmedWithStart || !commitStartOnTheHour) return null;
  if (!appointmentBlockingFlags.includes('commercial_requires_quote')) return null;
  if (unclearServiceDemotedFlags.includes('ambiguous_pest_or_service')) return null;
  const res = require('./call-commercial-dictated-booking').commercialDictatedBookingGrounded({
    v2: extraction, transcript: opts.transcript, callStartedAt: opts.callStartedAt,
    quoteBookable: opts.commercialQuoteBookable,
    ...(opts.commercialAssessmentBooking === true ? {
      pricedPath: opts.commercialDictatedBooking === true,
      assessmentBooking: { bookable: opts.commercialAssessmentBookable, outbound: opts.commercialOutbound === true, v1Views: opts.commercialAssessmentV1Views, priceRecordMissing: opts.commercialAssessmentPriceRecordMissing === true },
    } : {}),
  });
  return res.ok ? res : null;
}

function canAutoRoute(extraction, opts = {}) {
  const out = {};
  const result = canAutoRouteDecision(extraction, opts, out);
  if (out.onFileAddressSatisfiedFlags?.length) result.onFileAddressSatisfiedFlags = out.onFileAddressSatisfiedFlags;
  return result;
}

function isLiveHumanBookedAfterHours(extraction, startOnTheHour, opts) {
  const s = extraction?.scheduling;
  if (!startOnTheHour || extraction?.meta?.is_voicemail === true) return false;
  if (opts?.transcriptLabelsTrusted !== true) return false;
  if (s?.agent_committed_booking !== true || s?.caller_accepted_slot !== true) return false;
  return hasAgentCommittedEvidence(extraction, opts?.transcript, opts?.callStartedAt);
}

function canAutoRouteDecision(extraction, opts = {}, out = {}) {
  if (!extraction) return { allowed: false, reason: 'no_extraction' };

  const modelFlags = suppressAddressFlagsForAV(suppressUnsupportedModelFlags(extraction.triage_flags, extraction, opts), opts.addressValidation);
  const deterministicFlags = computeDeterministicTriageFlags(extraction, opts);
  const mergedFlags = mergeTriageFlags(modelFlags, deterministicFlags);
  // Unconfirmed calls only — EVERY confirmed status keeps the fail-open
  // contract below (see onFileAddressSatisfaction), including a confirmed
  // booking still missing its start time: the operator resolving that time
  // must still see the address review (codex #4617 r2 P2).
  const bookingConfirmed = extraction.scheduling?.status === 'confirmed';
  const onFile = bookingConfirmed
    ? { flags: mergedFlags, satisfied: [] }
    : onFileAddressSatisfaction(mergedFlags, extraction, opts);
  out.onFileAddressSatisfiedFlags = onFile.satisfied;
  const finalFlags = onFile.flags;
  // Allowlist, not blocklist (owner ruling 2026-07-31): only flags in
  // BLOCKING_TRIAGE_FLAGS may hold the appointment. Flags outside every
  // known set (new prompt vocabulary, model drift, hallucinated names) are
  // advisory-by-default — carried on failedOpenFlags below so a review card
  // still files while the booking proceeds.
  let appointmentBlockingFlags = finalFlags.filter((f) => BLOCKING_TRIAGE_FLAGS.has(f));
  const unknownFlags = finalFlags.filter((f) => !BLOCKING_TRIAGE_FLAGS.has(f)
    && !SMS_ONLY_FLAGS.has(f) && !ADVISORY_TRIAGE_FLAGS.has(f));

  // Fail-open booking (opts.failOpen): a CONFIRMED appointment must not die over
  // recoverable contact-field flags. Grounded in live misses (2026-07-10):
  // bookings blocked because the caller didn't recite a callback number (the ANI
  // is present) or an existing customer didn't restate an address already on
  // file. (name_email_mismatch is advisory outright since the owner ruling of
  // 2026-09-26 — see ADVISORY_TRIAGE_FLAGS.) The flag is still returned
  // (failedOpenFlags) so the office can confirm the field — it just no longer
  // holds the appointment. Hard blocks (out_of_service_area, do_not_contact,
  // caller_not_authorized, spam) are NOT recoverable and stay in the filter —
  // the ONE gated exception is the agent-commitment block below, which demotes
  // caller_not_authorized (only) when OUR agent committed to the slot.
  // Fail-open exists for CONFIRMED bookings only (the feature's contract).
  // An unconfirmed call keeps every flag, so when it blocks on not_confirmed
  // the blocked branch still files the contact/address/name review cards
  // that protect the customer/lead writes — not just the time card.
  const failedOpenFlags = [];
  for (const f of unknownFlags) {
    if (!failedOpenFlags.includes(f)) failedOpenFlags.push(f);
  }
  const confirmedWithStart = extraction.scheduling?.status === 'confirmed'
    && !!extraction.scheduling?.confirmed_start_at;
  // Hoisted: the auto-route exit below also needs to know whether this booking
  // would dispatch to the customer's on-file (already Google-verified) address
  // rather than one stated on this call.
  const knownCustomerHasAddress = hasCompleteOnFileAddress(opts.knownCustomer);

  // Hoisted above the fail-open filter (GATE_CALL_UNCLEAR_SERVICE_ASSESSMENT
  // reads it there too).
  // A POSITIVE Address Validation verdict — Google accepted (or corrected)
  // the stated address AND placed it in the service area. One of the two
  // ways the central address-trust gate below is satisfied (codex round-3
  // P1): when AV is disabled or returns not_attempted,
  // computeDeterministicTriageFlags raises NO address flag for a populated,
  // high-confidence address, so without this gate nothing would stand
  // between an unvalidated address and an auto-dispatch (AGENTS.md
  // L367-370: never silent auto-route).
  const avPositivelyValidated = !!opts.addressValidation
    && ['validated_accept', 'corrected'].includes(String(opts.addressValidation.status || ''))
    && opts.addressValidation.inServiceArea === true;
  const newAddressGiven = statesNewAddress(extraction, opts.knownCustomer);
  let unclearServiceOk = false;
  // Flags THIS gate (and only this gate) took out of the blocking set — the
  // processor forces the Waves Assessment row for an ambiguous demotion and
  // demotes an already-open blocking card for each (reprocess).
  const unclearServiceDemotedFlags = [];
  // EVERY flag a gated demotion took out of the blocking set (this gate's and
  // GATE_CALL_COMMERCIAL_DICTATED_BOOKING's), gate-agnostic: the processor
  // demotes an already-open blocking card for each on a reprocess, whichever
  // gate waived it (codex #5377 r4 P1). Empty with every gate off.
  const startOnTheHour = confirmedStartOnTheHour(extraction.scheduling?.confirmed_start_at);
  const gateDemotedFlags = [];
  if (opts.failOpen && confirmedWithStart) {
    const aniPresent = String(opts.callerAni || '').replace(/\D/g, '').length >= 10;
    const knownCustomer = !!opts.knownCustomer;
    // A new lead's validated on-file address (addressOnly) lifts the address
    // flags below and nothing else; the confidence exemption stays with
    // established customers (codex #4685 r1 P1).
    const knownCustomerConfidenceTrusted = knownCustomer && !opts.knownCustomer.addressOnly;
    // Address fail-open applies ONLY when the caller did NOT give a new service
    // address on this call — i.e. we're using their on-file, Google-verified
    // address (Barbara's case: she didn't restate it). If they DID provide an
    // address and Google Address Validation couldn't accept it (that's why the
    // flag survived suppressAddressFlagsForAV), a new/secondary/ambiguous
    // address is NOT auto-approved — AV still governs new addresses. ANY
    // service-address component counts as "new address given" — a partial
    // location (city/ZIP/unit only) that AV returns missing_component/
    // unverified for must still stay blocked, or the booking fallback would
    // stamp the customer's on-file primary address instead of the stated one.
    // raw_text counts too: a spoken address the parser couldn't split into
    // components survives ONLY there, and it's still a new address. State/
    // region alone does NOT count — this is a Florida-only portal, "FL" by
    // itself locates nothing (buildAddressLines ignores state-only addresses
    // for the same reason), and treating it as evidence would keep the
    // on-file-address recovery dark for confirmed known-customer bookings.
    // A spoken community/subdivision ("the Lakewood Ranch property") is
    // location evidence too — without street/city/ZIP it can't be verified,
    // so it must hold for review, not fall back to the on-file primary.
    // The one exception is a community that names the on-file street itself
    // (restatesOnFileAddress compares it as a house-less street).
    unclearServiceOk = unclearServiceAssessmentApplies(extraction, opts, avPositivelyValidated);
    appointmentBlockingFlags = appointmentBlockingFlags.filter((f) => {
      if ((f === 'caller_phone_missing' && aniPresent) || (f === 'low_extraction_confidence' && knownCustomerConfidenceTrusted)) { failedOpenFlags.push(f); return false; }
      if (f === 'after_hours_emergency' && isLiveHumanBookedAfterHours(extraction, startOnTheHour, opts)) { failedOpenFlags.push(f); gateDemotedFlags.push(f); return false; }
      if (FAIL_OPEN_KNOWN_CUSTOMER_ADDRESS_FLAGS.has(f) && knownCustomerHasAddress && !newAddressGiven) { failedOpenFlags.push(f); return false; }
      // GATE_CALL_UNCLEAR_SERVICE_ASSESSMENT (owner-approved, 2026-09-30): the
      // service being unclear must not park a booking whose time and place are
      // both settled — the existing "Waves Assessment" catalog fallback books
      // it and the office keeps this advisory card to set the real service.
      // Every condition is required: gate on, CONFIRMED status with a start
      // (this block), an ON-THE-HOUR start, and a TRUSTED address (Google
      // positively validated it, or it dispatches to the verified on-file
      // one). Anything less keeps the hold. The service resolver's own vetoes
      // (unsupported / administrative-only) still run downstream and are not
      // touched here.
      if (unclearServiceOk && f === 'ambiguous_pest_or_service') { failedOpenFlags.push(f); unclearServiceDemotedFlags.push(f); gateDemotedFlags.push(f); return false; }
      return true;
    });
  }

  // caller_not_authorized now fires only for an EXPLICIT third party
  // (isExplicitlyNonOwner) — an 'unknown' relationship never raises it and a
  // model-emitted copy is dropped above — so the unknown-relationship
  // demotion that used to live here (owner ruling 2026-07-31) is satisfied
  // at derivation time. Explicit third parties still route through the
  // agent-commitment demotion below.

  // Agent-commitment authorization (opts.agentCommitFailOpen ←
  // GATE_CALL_AGENT_COMMIT_BOOKING): when OUR agent explicitly committed to
  // the confirmed slot on this call ("we'll confirm it for noon on Sunday"),
  // a third-party caller no longer hard-blocks the booking on
  // caller_not_authorized — the business side accepting the slot IS the
  // authorization. Grounded in a live miss (2026-07-30): a realtor confirming
  // a WDO inspection the owner verbally accepted on the call still parked in
  // triage, so the promised confirmation flow never ran. Guarded three ways:
  // the extraction must claim the commitment, the claim must be evidence-
  // pinned to an AGENT-spoken quote that GROUNDS against an agent turn of the
  // source transcript (evidence objects are untrusted model output — a
  // hallucinated quote or speaker label cannot clear a hard block; see
  // hasAgentCommittedEvidence), and the booking must be confirmed with a
  // start time. The flag is pushed to
  // failedOpenFlags so the enforce path files the advisory "confirm the
  // account holder" card — book-and-flag, never book-and-hide. Every other
  // hard block (spam, out_of_service_area, do_not_contact) is untouched.
  // Independent of opts.failOpen so the two gates flip separately.
  // On-the-hour guard (owner rule: appointment windows ALWAYS start on the
  // hour — never :15/:30/:45). The extraction legitimately confirms times
  // like 2:30 PM, and the booking path copies confirmed_start_at into
  // window_start unchanged — so an off-hour agent commitment must NOT unlock
  // the booking; it stays in triage for the office to place on an hour
  // boundary (codex P1).
  // Full time-component check (codex round-4 P1): minutes AND seconds must
  // be zero — a schema-valid "T10:00:30" would otherwise copy a :30-second
  // start into window_start unchanged. Absent seconds count as zero.
  // BOTH the raw string AND the canonical ET wall clock must be on the hour
  // (codex round-7h): a foreign offset like "+05:30" can carry raw ":00"
  // minutes yet book a ":30" ET wall time — the wall clock is what booking
  // writes, so it is the one that must be exact. Shared with the two
  // 2026-07-31 demotions via confirmedStartOnTheHour so all three gates
  // enforce the identical rule.
  const commitStartOnTheHour = startOnTheHour;
  // opts.transcriptLabelsTrusted (codex round-2 P1): the Agent:/Caller:
  // prefixes the grounding relies on are themselves produced by an LLM
  // labeling pass that is explicitly told to INFER unclear identities, and
  // its integrity check verifies words, not attribution — so complete-but-
  // SWAPPED labels would pass every guard here and let a caller's own
  // sentence clear the hard block. Until speaker labels come from a
  // deterministic source (dual-channel recording / channel-derived
  // diarization), the caller stays in review: the demotion additionally
  // requires this opt, wired to GATE_CALL_AGENT_COMMIT_TRUSTED_LABELS
  // (owner-flip; see feature-gates.js). Fail closed by default.
  if (opts.agentCommitFailOpen && opts.transcriptLabelsTrusted === true
      && confirmedWithStart
      && commitStartOnTheHour
      && extraction.scheduling?.agent_committed_booking === true
      && hasAgentCommittedEvidence(extraction, opts.transcript, opts.callStartedAt)) {
    // Owner ruling 2026-09-24: a commercial/HOA call is NEVER auto-booked on
    // an agreed price alone — only Waves personnel dictating the booking on
    // the recording (this same grounded agent commitment) clears
    // commercial_requires_quote. The flag rides in failedOpenFlags so the
    // office still gets the advisory card. Live miss (2026-09-23 audit): a
    // confirmed $100 commercial booking fell to the lead-response flow.
    appointmentBlockingFlags = appointmentBlockingFlags.filter((f) => {
      if (f === 'caller_not_authorized' || f === 'commercial_requires_quote') { failedOpenFlags.push(f); return false; }
      return true;
    });
  }

  // Commercial dictated booking (opts.commercialDictatedBooking ←
  // GATE_CALL_COMMERCIAL_DICTATED_BOOKING, owner ruling 2026-09-30): a SECOND
  // path beside the agent-commitment block above — that block and
  // hasAgentCommittedEvidence are untouched. The PROCESSOR decides where it
  // may run: inbound calls only (outbound speaker labels have swapped) and
  // only with GATE_CALL_AGENT_COMMIT_BOOKING on. Clears ONLY
  // commercial_requires_quote, and only when the staff commitment quote AND the
  // caller's acceptance quote each ground word for word in a turn of their own
  // speaker (the reschedule module's grounding) with a price agreed and
  // grounded on the call — see services/call-commercial-dictated-booking.js. A
  // missing/swapped speaker label fails closed there. Like the block above it
  // needs trusted labels, a confirmed start and an on-the-hour start; the
  // address, unit, capacity and every other hold below still apply. The flag
  // rides in failedOpenFlags so the office still gets the advisory card.
  // Required lazily: that module requires this one.
  // opts.commercialAssessmentBooking (GATE_CALL_COMMERCIAL_ASSESSMENT_BOOKING, owner
  // ruling 2026-10-06) opens the SAME block to a Waves Assessment booked with no price
  // discussed, outbound calls included: the processor passes the catalog check
  // (commercialAssessmentBookable) and whether the call is outbound (commercialOutbound,
  // which adds the staff-identity proof). The priced path stays exactly opts.commercialDictatedBooking.
  const commercialDemotion = resolveCommercialDictatedDemotion(extraction, opts, {
    confirmedWithStart, commitStartOnTheHour, appointmentBlockingFlags, unclearServiceDemotedFlags,
  });
  let commercialRangePrice = null;
  if (commercialDemotion) {
    appointmentBlockingFlags = appointmentBlockingFlags.filter((f) => {
      if (f === 'commercial_requires_quote') { failedOpenFlags.push(f); gateDemotedFlags.push(f); return false; }
      return true;
    });
    if (commercialDemotion.priceRange) {
      commercialRangePrice = { ...commercialDemotion.priceRange, amount: commercialDemotion.bookedPrice };
    }
  }

  if (appointmentBlockingFlags.length > 0) {
    // Carry demoted flags on blocked returns too (codex round-4 P2): a call
    // whose caller_not_authorized was demoted can STILL block on another flag
    // — the "confirm the account holder" advisory must not vanish exactly
    // when the office lands on the card. The processor's blocked branch files
    // advisory cards from this array, mirroring the allowed branch.
    return { allowed: false, reason: 'triage_flags', flags: finalFlags, appointmentBlockingFlags, failedOpenFlags: failedOpenFlags.length ? failedOpenFlags : undefined };
  }

  const confidence = extraction.confidence || {};
  const threshold = opts.confidenceThreshold || DEFAULT_CONFIDENCE_THRESHOLD;

  // Fail-open: a KNOWN caller with a CONFIRMED time + start isn't held over a low
  // overall-confidence score. Short familiar calls score low (Barbara scored 0),
  // but a returning customer confirming a slot is a real booking.
  // addressOnly trust (a new lead's validated on-file address) never lifts
  // this either (codex #4685 r1 P1).
  const failOpenLowConfidence = opts.failOpen && !!opts.knownCustomer && !opts.knownCustomer.addressOnly
    && extraction.scheduling?.status === 'confirmed' && !!extraction.scheduling?.confirmed_start_at;
  if (!failOpenLowConfidence && (typeof confidence.overall !== 'number' || confidence.overall < threshold)) {
    return { allowed: false, reason: 'low_confidence', overall: confidence.overall, failedOpenFlags: failedOpenFlags.length ? failedOpenFlags : undefined };
  }

  // failedOpenFlags rides these returns too (codex P2): a demoted flag whose
  // call then blocks on scheduling must still reach the office as an
  // advisory card — the processor's blocked branch files cards from
  // failedOpenFlags, so omitting it here made the promised advisory vanish
  // exactly when the call needed review. Mirrors the low_confidence and
  // do_not_contact returns, which already carry it.
  const scheduling = extraction.scheduling || {};
  if (scheduling.status !== 'confirmed') {
    return {
      allowed: false,
      reason: 'not_confirmed',
      schedulingStatus: scheduling.status,
      failedOpenFlags: failedOpenFlags.length ? failedOpenFlags : undefined,
    };
  }

  if (!scheduling.confirmed_start_at) {
    return {
      allowed: false,
      reason: 'confirmed_without_start_time',
      schedulingStatus: scheduling.status,
      failedOpenFlags: failedOpenFlags.length ? failedOpenFlags : undefined,
    };
  }

  if (extraction.consent?.do_not_contact_request === true) {
    return { allowed: false, reason: 'do_not_contact', failedOpenFlags: failedOpenFlags.length ? failedOpenFlags : undefined };
  }

  // CENTRAL address-trust gate (codex round-4 P1). AGENTS.md: auto-create
  // only when confidence ≥ threshold AND **the address validates** AND the
  // service maps AND no HOA/commercial flag — else triage.
  //
  // That contract was previously enforced only incidentally. When AV is
  // disabled or returns not_attempted, computeDeterministicTriageFlags
  // raises NO address flag for a populated, high-confidence address, so
  // whatever else happened to be blocking (caller_not_authorized,
  // prior_complaint_unresolved, competing_quotes_active) was the only thing
  // standing between an unvalidated address and an auto-dispatch. This PR
  // turns those advisory, so the contract now has to be stated directly.
  //
  // Two ways to satisfy it, both meaning "we know where the tech is going":
  //   1. Google positively validated THIS call's address, in service area.
  //   2. The booking dispatches to the customer's on-file address — a known
  //      customer who stated no new address on this call (the established
  //      fail-open recovery; that address was verified when it was saved).
  //
  // Consequence worth stating plainly: with ADDRESS_VALIDATION_ENABLED unset,
  // nothing auto-routes — calls park instead of booking blind. The flag is on
  // in production, and failing closed here is the documented posture.
  const dispatchesToOnFile = dispatchesToOnFileAddress(extraction, opts);
  if (!avPositivelyValidated && !dispatchesToOnFile) {
    return {
      allowed: false,
      reason: 'address_not_validated',
      avStatus: opts.addressValidation?.status || null,
      flags: finalFlags,
      failedOpenFlags: failedOpenFlags.length ? failedOpenFlags : undefined,
    };
  }

  // CENTRAL on-the-hour gate (codex round-3 P1). window_start is ALWAYS
  // HH:00:00 (AGENTS.md, owner 2026-07-27) and the booking path copies this
  // wall clock into window_start unchanged — so an off-hour confirmed start
  // must never auto-create an appointment, whatever cleared the flags.
  //
  // It sits here, at the single exit that every allowed booking passes
  // through, rather than on the individual demotions: this PR turns several
  // previously-blocking signals advisory (prior_complaint_unresolved,
  // competing_quotes_active, a missing email, unknown model flags), and each
  // of those newly-allowed paths would otherwise need its own copy of the
  // guard — and the pre-existing clean-call path never had one at all.
  //
  // Off-hour calls reach the office as a time card and are placed on an hour
  // boundary, exactly as the agent-commitment path has always done. Nothing
  // is rounded automatically: the caller was told a specific time, so moving
  // it is a human decision.
  if (!confirmedStartOnTheHour(scheduling.confirmed_start_at)) {
    return {
      allowed: false,
      reason: 'off_hour_start',
      confirmedStartAt: scheduling.confirmed_start_at,
      flags: finalFlags,
      failedOpenFlags: failedOpenFlags.length ? failedOpenFlags : undefined,
    };
  }

  return {
    allowed: true,
    flags: finalFlags,
    failedOpenFlags: failedOpenFlags.length ? failedOpenFlags : undefined,
    ...(!avPositivelyValidated && dispatchesToOnFile ? { usesOnFileAddress: true } : {}),
    // GATE_CALL_UNCLEAR_SERVICE_ASSESSMENT: an ambiguous-service demotion must
    // book the Waves Assessment row, never a service the resolver or a model
    // field happened to pick (the flag said the service is unclear), and the
    // resolver's unsupported-call veto must read the full transcript.
    ...(gateDemotedFlags.length ? { gateDemotedFlags } : {}),
    ...(commercialRangePrice ? { commercialRangePrice } : {}),
    ...(unclearServiceDemotedFlags.length ? {
      // Set whenever this gate admitted the call by waiving EITHER flag: the
      // processor's full-transcript unsupported-call veto rides this signal, not
      // the (narrower) forceAssessmentService.
      unclearServiceGateAdmitted: true,
      unclearServiceDemotedFlags,
      forceAssessmentService: unclearServiceDemotedFlags.includes('ambiguous_pest_or_service'),
    } : {}),
  };
}

// Suffix-insensitive street comparison shared by the shadow bridge and the
// second-address check, so "123 Main St" and "123 Main Street" compare equal
// (otherwise a benign expansion opens a false second_service_address review).
const streetHouseNum = (s) => (String(s || '').trim().match(/^\d+/) || [''])[0];
const STREET_SUFFIX_WORDS = new Set([...Object.keys(STREET_SUFFIX_ALIASES), ...Object.values(STREET_SUFFIX_ALIASES).map(value => value.toLowerCase())]);
const streetNameOnly = (s) => String(s || '').toLowerCase().replace(/[.,#]/g, ' ')
  .replace(/^\s*\d+\s*/, '')
  .replace(/\b(st|street|ave|avenue|rd|road|dr|drive|ln|lane|ct|court|blvd|boulevard|cir|circle|pl|place|ter|terrace|way|trl|trail|pkwy|parkway|hwy|highway)\b/g, '')
  .replace(/\s+/g, ' ').trim();
/** Normalized "<house> <street-name>" key with common suffixes stripped. */
function streetCompareKey(s) {
  return `${streetHouseNum(s)} ${streetNameOnly(s)}`.trim();
}

/**
 * Address/identity review bridge — pure decision used by the call processor when
 * V2 address validation runs in SHADOW (V2 enabled, not yet driving routing). It
 * lets the legacy live write consume just the AV verdict without taking on the
 * full enforce-mode routing gate. Given the AV result, the legacy flat
 * `extracted` record, and the V2 model triage flags, returns:
 *   - normalizedAddress: the {address_line1, city, state, zip} subset to adopt
 *     when AV decisively accepted/corrected an in-area premise (null otherwise),
 *   - normalizedEmail: a HIGH-confidence domain-typo correction of the captured
 *     email ("jane@gmial.com" → "jane@gmail.com") to adopt BEFORE the upsert and
 *     the first-touch sends read extracted.email (null otherwise) — catching at
 *     intake what bounce-recovery would otherwise repair after a bounce,
 *   - needsConfirmation: human-review reasons — an unverifiable / out-of-area
 *     address (only when a street was actually given), caller-not-owner, a
 *     missing surname on a real (hot/warm) prospect, and a transcription-spelled
 *     email (email_unverified / email_invalid) to read back on the callback.
 *     The email reasons are ADVISORY ONLY, mirroring address_unverified here:
 *     they ride needs_confirmation, never the routing triage flags — most
 *     spelled emails are fine and must not hold a call for review.
 * `addressRecovery` (optional) is the address-validation/recovery.js result for
 * an unverifiable street: when it confirmed exactly ONE real premise, that
 * premise is adopted as normalizedAddress and the review reason becomes
 * address_recovered (read the recovered street back on the callback) instead of
 * address_unverified — the transcription garbled the street ("C Phone Trl"),
 * recovery found what the caller plausibly said ("Seafoam Trl"), and a human
 * still confirms it before anyone drives there.
 * Pure: no side effects. The caller mutates `extracted` and persists the reasons.
 */
function deriveCallReviewBridge({ addressValidation, extracted = {}, v2TriageFlags = [], callerRelationship = null, addressRecovery = null, v2Extraction = null, realtorBuyerBooking, contactPhone } = {}) {
  const av = addressValidation || null;
  const status = av && av.status ? av.status : null;
  const hadStreet = !!String(extracted.address_line1 || '').trim();
  const needsConfirmation = [];
  let normalizedAddress = null;

  if (av && av.normalized && (status === 'validated_accept' || status === 'corrected')) {
    const n = av.normalized;
    const adopt = {};
    if (n.street_line_1) adopt.address_line1 = n.street_line_1;
    if (n.city) adopt.city = n.city;
    if (n.state) adopt.state = n.state;
    if (n.postal_code) adopt.zip = n.postal_code;
    // Google validated the V2 address is a real premise — NOT that the caller
    // said it. In shadow mode the legacy V1 extraction is source-of-record, so
    // adopt only when the validated street matches the legacy one (normalization
    // / ZIP correction). On a street disagreement, hold for review instead of
    // overwriting a possibly-correct legacy address with a V2 mix-up.
    const normTok = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    // Same PREMISE as what the caller (V1) said — not just a real address Google
    // happened to validate. Require a corroborating legacy house number (don't
    // graft a V2-only house number onto a street-only legacy address), full
    // street-name equality, and matching city/ZIP when both sides have them.
    const sameLocation = () => {
      if (adopt.address_line1) {
        const hn = streetHouseNum(adopt.address_line1), ho = streetHouseNum(extracted.address_line1);
        if (!hn || !ho || hn !== ho) return false;          // need a matching legacy house number
        const sn = streetNameOnly(adopt.address_line1), so = streetNameOnly(extracted.address_line1);
        if (sn && so && sn !== so) return false;            // different street → hold for review
      }
      // For validated_accept Google changed NOTHING, so a different city/ZIP means
      // V2 sent a different place → hold. For `corrected` the difference IS
      // Google's trusted correction (e.g. a bad ZIP), so don't reject on it.
      if (status === 'validated_accept') {
        if (adopt.city && extracted.city && normTok(adopt.city) !== normTok(extracted.city)) return false;
        if (adopt.zip && extracted.zip && normTok(adopt.zip) !== normTok(extracted.zip)) return false;
      }
      return true;
    };
    if (Object.keys(adopt).length) {
      if (!hadStreet) {
        // No legacy street to corroborate — don't adopt a V2-only address.
      } else if (!sameLocation()) {
        needsConfirmation.push('address_unverified'); // V1/V2 location disagreement -> review
      } else {
        normalizedAddress = adopt;
      }
    }
  } else if (hadStreet && (status === 'missing_component' || status === 'ambiguous' || status === 'confirm_needed')) {
    if (addressRecovery && addressRecovery.recovered && addressRecovery.recovered.address_line1) {
      const r = addressRecovery.recovered;
      normalizedAddress = {
        address_line1: r.address_line1,
        ...(r.city ? { city: r.city } : {}),
        ...(r.state ? { state: r.state } : {}),
        ...(r.zip ? { zip: r.zip } : {}),
      };
      needsConfirmation.push('address_recovered');
    } else {
      needsConfirmation.push('address_unverified');
    }
    // Building resolved but the unit designator is the missing piece — the
    // ask survives recovery too (recovery fixes a garbled street, not a
    // missing unit) and persists until the office collects it. Corroboration
    // rule below.
    if (unitAskCorroborated(av, extracted)) needsConfirmation.push('missing_unit_number');
  } else if (hadStreet && status === 'out_of_service_area') {
    needsConfirmation.push('out_of_service_area');
  }

  const flags = Array.isArray(v2TriageFlags) ? v2TriageFlags : [];
  // Same relationship rule as routing (codex r1 P2): in shadow mode the
  // processor hands the RAW V2 flags here, so a model-emitted
  // caller_not_authorized on an unknown / spouse caller would still open
  // the review card enforce mode no longer raises. Only an explicit third
  // party (tenant, agent, manager, other) carries the ask.
  // Same owner-ruling exception the enforce gate applies (2026-09-26): a
  // real_estate_agent/lender/home_buyer ordering a confirmed WDO inspection
  // is authorized, so this shadow-mode review card must not re-raise it
  // either. Same for a family_member with a confirmed time (owner ruling
  // 2026-09-28, isAuthorizedFamilyMemberBooking) — any service type.
  // v2Extraction is optional (older callers keep today's behavior) — the one
  // live call site (call-recording-processor.js) passes the full V2
  // extraction so the predicate can see service_request/scheduling.
  if (flags.includes('caller_not_authorized') && isExplicitlyNonOwner(callerRelationship)
      && !isAuthorizedThirdPartyBooking(v2Extraction, { realtorBuyerBooking, contactPhone })) needsConfirmation.push('caller_not_authorized');
  // Finding #4 (round 4 P1, PR #4807): callback_number_needed reaches this
  // function inside bridgeTriageFlags (the processor already merges
  // computeDeterministicTriageFlags's output in before calling this), but
  // nothing here ever copied it into needsConfirmation — the shadow bridge
  // filed no Needs Review card and the processor's SMS-hold arming (keyed
  // on callbackNumberNeededBlocksSms) only ran in the enforce-only branch,
  // so a disclaimed ANI kept getting texted while V2 is in shadow. Same
  // ADVISORY posture as every other flag here — this never holds the
  // booking, only the confirmation/reminder SMS leg (see SMS_ONLY_FLAGS).
  if (callbackCardWanted(flags, v2Extraction)) needsConfirmation.push('callback_number_needed');
  // The V2 deterministic pass (fed the same AV verdict) may also flag the
  // missing unit — consume it under the SAME corroboration rule, deduped
  // against the branch's own push.
  if (flags.includes('missing_unit_number')
      && unitAskCorroborated(av, extracted)
      && !needsConfirmation.includes('missing_unit_number')) {
    needsConfirmation.push('missing_unit_number');
  }

  if (extracted.first_name && !String(extracted.last_name || '').trim()
      && (extracted.lead_quality === 'hot' || extracted.lead_quality === 'warm')) {
    needsConfirmation.push('missing_last_name');
  }

  // Rental / tenant-occupied property — flagged so the office can plan property
  // access (occupant != owner) and decide whether to tag it a rental.
  if (detectRentalSignal({ extracted, callerRelationship })) {
    needsConfirmation.push('rental_or_tenant_occupied');
  }

  // Email review — shared with the enforce-mode/V2-off fallback in the call
  // processor, so email hygiene is never shadow-bridge-only.
  const emailReview = deriveEmailReview(extracted);
  needsConfirmation.push(...emailReview.needsConfirmation);

  return { normalizedAddress, normalizedEmail: emailReview.normalizedEmail, needsConfirmation };
}

// Syntactic sanity only — deliverability is unknowable until a send. Anything
// failing this is transcription garbage, not an address worth storing plans on.
const BASIC_EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/**
 * Email review — pure, extraction-mode-independent (the call processor runs
 * it via the shadow bridge OR directly in enforce/V2-off modes; first-touch
 * sends read extracted.email in every mode).
 *
 * A transcription-spelled email is the top source of hard bounces (letters
 * mishear: "A-L-L-E-N-S" → "K-L-L-E-N-S"; the mailbox can't be verified
 * live), and the first automated email fires within seconds of intake — so
 * every call-captured email gets a read-back reason, and a high-confidence
 * domain typo is corrected up front. Local parts are NEVER touched
 * (email-typo-correction contract): a wrong local part is only discoverable
 * by asking the caller, which is what the reason drives.
 * extracted.email_raw carries what intake normalization rejected (the
 * normalizer nulls non-regex emails before this runs) so invalid captures
 * still get their reason — and a missing-dot typo its fix.
 */
/**
 * Spelled-email trust (owner ruling 2026-10-05). An email the caller spelled
 * out letter by letter is trusted when the transcript decoder heard exactly
 * ONE spelling and that spelling is the address being saved: no read-back
 * card, so no first-touch hold either. The card stays when there is any
 * doubt the letters themselves carry — two spellings heard (decoder
 * candidates, or the V1/V2 disagreement payload), an arbiter verdict short of
 * a decisive adopt (adopt_with_confirmation, review, reject), a domain-typo correction that would
 * change the saved value, or a value that is not email-shaped. A bounce
 * later still files its own card through the bounce-recovery lane.
 *
 * Pure. `dictationEmailPayload` is the processor's decoder/arbiter payload;
 * `savedEmail` is extracted.email at card-decision time; `correctedEmail` is
 * deriveEmailReview's normalizedEmail (null when no correction is proposed).
 */
function spelledEmailSettled(dictationEmailPayload, savedEmail, correctedEmail = null) {
  const p = dictationEmailPayload;
  if (!p || p.email_disagreement) return false;
  const candidates = Array.isArray(p.email_candidates) ? p.email_candidates : [];
  if (candidates.length !== 1) return false;
  // Only a decisive arbiter adopt (or no arbiter at all — the decoders
  // agreed) settles it. adopt_with_confirmation is the arbiter saying the
  // evidence is circumstantial and the read-back must stay open
  // (contact-quarantine-arbiter.js).
  const verdict = p.arbiter?.verdict;
  if (verdict && verdict !== 'adopt') return false;
  const saved = String(savedEmail || '').trim().toLowerCase();
  if (!saved || !BASIC_EMAIL_SHAPE.test(saved)) return false;
  if (String(candidates[0]?.value || '').trim().toLowerCase() !== saved) return false;
  if (correctedEmail && String(correctedEmail).trim().toLowerCase() !== saved) return false;
  return true;
}

function deriveEmailReview(extracted = {}) {
  const needsConfirmation = [];
  let normalizedEmail = null;
  const rawEmail = String(extracted.email || extracted.email_raw || '').trim().toLowerCase();
  if (rawEmail) {
    // URL-shaped local part ("www.cw63@gmail.com") = transcription garble the
    // normalizer already demoted to email_raw. Classify it email_invalid
    // BEFORE domain correction — a garbled local part must never be repaired
    // into an adoptable address (the literal may be a stranger's mailbox).
    if (looksGarbledTranscriptEmail(rawEmail)) {
      needsConfirmation.push('email_invalid');
      return { normalizedEmail, needsConfirmation };
    }
    // Correction BEFORE shape classification: correctEmailDomain repairs
    // shapes the basic regex rejects ("jane@gmailcom" → missing-dot rule), so
    // classifying first would strand exactly the typos the adopt path fixes.
    const candidate = correctEmailDomain(rawEmail);
    if (candidate && meetsConfidence(candidate.confidence, 'high')) {
      normalizedEmail = candidate.corrected;
      needsConfirmation.push('email_unverified');
    } else if (!BASIC_EMAIL_SHAPE.test(rawEmail)) {
      needsConfirmation.push('email_invalid');
    } else {
      needsConfirmation.push('email_unverified');
    }
  }
  return { normalizedEmail, needsConfirmation };
}

/**
 * V1/V2 email disagreement hold (owner ruling, 2026-09-25). adoptV2PrimaryFields
 * (server/utils/extraction-compat.js) nulls extracted.email and stamps BOTH
 * raw candidates onto extracted.email_candidates when the two call extractors
 * captured normalized-DIFFERENT emails — neither spelled-letter guess is
 * trustworthy over the other (call 78798d5c: a one-letter-dropped spelled
 * email, e.g. V1 "janedoee@example.com" vs V2's correct "janedoe@example.com";
 * V1 won under the old fill-gap rule and wrote the wrong address to the
 * customer record).
 *
 * This runs LAST in the call processor's email pipeline, after the transcript
 * dictation decoder and its quarantine arbiter have had their turn — neither
 * of those gets to settle the disagreement either: this call re-nulls
 * extracted.email (undoing any adopt either pass may have made) and folds
 * both original candidates into the SAME dictationEmailPayload shape the
 * processor's decoder-only forced-card path already reads, so the office
 * sees both spellings on ONE card and resolves it exactly like a single
 * unverified email today — the standard triage resolve, or a customer-record
 * edit through the email-correction fanout (customer-email-fanout.js).
 *
 * Pure; no side effects. A no-op (returns the inputs unchanged) when
 * extracted.email_candidates does not carry the two-candidate disagreement
 * shape.
 *
 * @param {object} extracted — the call's canonical (legacy-flat) extraction.
 * @param {object|null} dictationEmailPayload — the processor's in-flight
 *   decoder/arbiter payload (may be null — no dictation ran).
 * @returns {{extracted: object, dictationEmailPayload: object|null}}
 */
function applyEmailDisagreementHold(extracted, dictationEmailPayload) {
  const candidates = Array.isArray(extracted?.email_candidates)
    ? extracted.email_candidates.filter((v) => v != null && String(v).trim())
    : [];
  if (candidates.length < 2) return { extracted, dictationEmailPayload };
  const [v1Email, v2Email] = candidates;
  const nextExtracted = { ...extracted, email: null };
  const payload = { ...(dictationEmailPayload || {}) };
  const existing = Array.isArray(payload.email_candidates) ? payload.email_candidates.slice() : [];
  const seen = new Set(existing.map((c) => String(c?.value || '').trim().toLowerCase()));
  for (const val of [v1Email, v2Email]) {
    const key = String(val || '').trim().toLowerCase();
    if (key && !seen.has(key)) {
      existing.push({ value: val });
      seen.add(key);
    }
  }
  payload.email_candidates = existing;
  if (!payload.email_as_heard) payload.email_as_heard = v1Email;
  // Gmail ignores dots in the mailbox name, so a pair that differs only by
  // those dots is one inbox (owner ruling 2026-09-29): the card still asks
  // for a human confirm — no address is saved automatically, since every
  // send path matches suppressions by exact spelling — but it says so, and
  // either spelling is right to confirm.
  // Only when EVERY candidate on the card is that one inbox — a decoder
  // candidate that genuinely differs keeps its own question (codex #5323 r4)
  // — and no decoder/arbiter question is already there: that one carries
  // the evidence-specific warning (a risk flag, a contradiction) and must
  // not be traded for the generic wording (codex #5323 r6).
  const oneInbox = !payload.confirmation_question && sameGmailInbox(existing.map((c) => c?.value));
  if (oneInbox) {
    payload.confirmation_question = `Both spellings are the same Gmail inbox (Gmail ignores dots) — confirm either one: "${v1Email}" or "${v2Email}".`;
    payload.gmail_same_inbox = oneInbox;
  } else if (!payload.confirmation_question) {
    payload.confirmation_question = `The call's two extraction passes heard different emails — read it back and confirm which is right: "${v1Email}" or "${v2Email}"?`;
  }
  payload.email_disagreement = { v1: v1Email, v2: v2Email };
  // A decisive-sounding arbiter verdict must not silently settle a
  // disagreement the owner ruled always needs a human — demote it to a
  // review verdict on the card without discarding its evidence.
  if (payload.arbiter && (payload.arbiter.verdict === 'adopt' || payload.arbiter.verdict === 'adopt_with_confirmation')) {
    payload.arbiter = { ...payload.arbiter, verdict: 'review' };
  }
  return { extracted: nextExtracted, dictationEmailPayload: payload };
}

/**
 * Spelled letters settle a V1/V2 email disagreement (owner 2026-11-04, "A"). The hold above exists because neither
 * extractor's guess is trusted over the other. The transcript dictation
 * decoder is a third reading of the letters the caller spelled: when it heard
 * exactly ONE spelling, its own adopt (past its ownership gate) already put
 * that spelling on extracted.email at FULL confidence, and the spelling is
 * exactly one of the two pass values, the caller's letters decide which pass
 * was right. Any doubt keeps the hold: no or several decoder spellings, a
 * spelling below full confidence (the decoder adopts from 0.75, and on a
 * 2026-09-28 card its 0.90 top spelling lost to the other pass), an arbiter
 * verdict short of a decisive adopt, a spelling that matches neither pass, or
 * a value that is not email-shaped. The caller still runs the do-not-email
 * check on both spellings before it skips the hold.
 *
 * Pure. Returns { email, otherSpelling } (both lowercased) or null.
 */
function spelledLettersSettleEmailDisagreement(extracted, dictationEmailPayload) {
  const passes = Array.isArray(extracted?.email_candidates)
    ? extracted.email_candidates.map((v) => String(v || '').trim().toLowerCase()).filter(Boolean)
    : [];
  if (passes.length !== 2 || passes[0] === passes[1]) return null;
  const p = dictationEmailPayload;
  if (!p || p.email_disagreement) return null;
  const heard = Array.isArray(p.email_candidates) ? p.email_candidates : [];
  if (heard.length !== 1 || !(Number(heard[0]?.confidence) >= 1)) return null;
  const verdict = p.arbiter?.verdict;
  if (verdict && verdict !== 'adopt') return null;
  const spelled = String(heard[0]?.value || '').trim().toLowerCase();
  if (!BASIC_EMAIL_SHAPE.test(spelled)) return null;
  if (String(extracted.email || '').trim().toLowerCase() !== spelled) return null;
  const at = passes.indexOf(spelled);
  if (at === -1) return null;
  return { email: spelled, otherSpelling: passes[1 - at] };
}

/**
 * Merge needs_confirmation reasons across calls on the same lead. Reasons are
 * read-back reminders that persist until the office confirms them — a later
 * call that never restates the address/email must not erase the earlier call's
 * warnings (the lead's extracted_data is otherwise a rolling latest-call
 * snapshot, so a quick follow-up call was wiping address_unverified /
 * email_unverified off the lead). Union of both, with two supersede rules: an
 * address recovered-and-validated on the newer call replaces the stale
 * address_unverified.
 *
 * missing_unit_number gets NO supersede rule and is owed until the office
 * performs it, like every other read-back reason here: a later call that
 * validates SOME unit at the building does not answer THIS ask (a landlord's
 * unnamed unit A followed by a call about unit B), and the earlier
 * extraction has no unit to tie the acceptance to. See the owed-confirmation
 * doctrine in triage-auto-resolve.js.
 */
function mergeNeedsConfirmation(prior, next) {
  const nextArr = Array.isArray(next) ? next : [];
  const merged = [...new Set([...(Array.isArray(prior) ? prior : []), ...nextArr])];
  return nextArr.includes('address_recovered')
    ? merged.filter((r) => r !== 'address_unverified')
    : merged;
}

/**
 * True when a call indicates a rental / tenant-occupied property — a non-owner-
 * occupant caller (tenant / property manager), OR an owner calling about their
 * tenants ("my tenants have ants"). Shared by the shadow bridge and the enforce-
 * path deterministic flags so the classification is identical in both modes.
 * `extracted` is a loose bag of free-text fields (pain_points / call_summary /
 * requested_service) — pass V1 `extracted` or `{ call_summary }` from V2.
 */
function detectRentalSignal({ extracted = {}, callerRelationship = null } = {}) {
  const rel = String(callerRelationship || '').toLowerCase();
  if (rel === 'tenant' || rel === 'property_manager') return true;
  return /\b(tenants?|renters?|rental|landlord)\b/i.test(
    `${extracted.pain_points || ''} ${extracted.call_summary || ''} ${extracted.requested_service || ''}`
  );
}

// Any field that means "the caller stated a service address on THIS call".
// One list, because two copies drift.
const NEW_ADDRESS_FIELDS = [
  'street_line_1', 'line1', 'street', 'street_line_2', 'line2', 'unit', 'apt',
  'city', 'locality', 'postal_code', 'zip', 'zip_code',
  'subdivision_or_community', 'raw_text',
];

/**
 * Did the caller state a NEW service address on this call? A known
 * customer's on-file address (opts.knownCustomer.addressLine1/addressCity/
 * addressZip) may be passed so that RESTATING it — "1234 Sample Palm", "I'm
 * in Parrish", "same zip" — is not mistaken for a second property. Live
 * misses (2026-09-05): a matched customer who said only "I'm in Parrish"
 * had the city-only fragment sent to Google, returned missing_component,
 * and lost the on-file trust that would have booked the confirmed estimate.
 * A restatement must AGREE with the file on every component it names; any
 * conflicting street, city or ZIP is a new address and holds for review.
 */
const OTHER_HOME_CUE_RE = /\b(?:(?:new|other|another|second|different|investment|vacation)\s+(?:house|home|place|property|condo|unit|building|address)|moved|moving|rental|renting|my\s+(?:mom|mother|dad|father|daughter|son|brother|sister|grandmother|grandfather)'?s)\b/i;
const THIRD_PARTY_ONFILE_BLOCK_ROLES = new Set([
  'realtor', 'real_estate_agent', 'listing_agent', 'property_manager', 'landlord',
]);
const LANDMARK_PREPOSITION_RE = /\b(?:near|next\s+to|close\s+to|right\s+by|by\s+the|around\s+the|behind|across\s+from|off\s+of|off\s+the|out\s+in|side\s+of\s+town|golf\s+course|country\s+club)\b/i;
const RAW_STREET_SUFFIX_RE = /\b(?:st|street|rd|road|ave|avenue|dr|drive|ln|lane|ct|court|blvd|boulevard|cir|circle|way|pl|place|trl|trail|ter|terrace|pkwy|parkway|cv|cove|loop|pass|run|hwy|highway|sr|cr)\b/i;
const RAW_UNIT_TOKEN_RE = /\b(?:apt|apartment|unit|ste|suite|bldg|building|lot|spc|space|trlr|rm|room)\b|#/i;

function blocksOnFileTrust(extraction, sa, knownCustomer) {
  if (!sharedAddressResolverLive()) return false;
  const known = knownCustomer || {};
  const ex = extraction || {};
  const role = String((ex.caller && ex.caller.relationship_to_property) || '').trim().toLowerCase();
  const extraProps = ex.property && ex.property.additional_properties;
  return [
    known.sharedPhoneAmbiguous === true,
    Number(known.propertyCount) > 1,
    THIRD_PARTY_ONFILE_BLOCK_ROLES.has(role),
    Array.isArray(extraProps) && extraProps.length > 0,
    isMultiHouseAddress(sa.street_line_1),
    isMultiHouseAddress(sa.raw_text),
    Boolean(sa.raw_text && OTHER_HOME_CUE_RE.test(String(sa.raw_text))),
  ].some(Boolean);
}

const SWFL_CITY_NAMES = [
  'bradenton', 'bradenton beach', 'lakewood ranch', 'parrish', 'palmetto', 'ellenton',
  'cortez', 'sarasota', 'venice', 'south venice', 'venice gardens', 'nokomis', 'osprey',
  'laurel', 'englewood', 'north port', 'port charlotte', 'punta gorda', 'anna maria',
  'holmes beach', 'longboat key', 'siesta key', 'lido key', 'bird key', 'casey key',
  'myakka city', 'myakka', 'duette', 'oneco', 'samoset', 'tallevast', 'bayshore gardens',
  'whitfield', 'terra ceia', 'rubonia', 'palmer ranch', 'university park', 'fruitville',
  'bee ridge', 'gulf gate', 'kensington park', 'desoto lakes', 'rotunda', 'rotonda west',
  'babcock ranch', 'lake suzy', 'arcadia', 'warm mineral springs', 'ruskin', 'apollo beach',
  'sun city center', 'wimauma', 'riverview', 'gibsonton', 'brandon', 'valrico', 'lithia',
  'tampa', 'st pete', 'st petersburg', 'clearwater',
];

function rawContainsConflictingSwflCity(raw, savedCity, savedZip, allowAlias) {
  const padded = ` ${cityKey(raw)} `;
  if (padded === '  ') return false;
  for (const name of SWFL_CITY_NAMES) {
    if (!padded.includes(` ${name} `)) continue;
    const agrees = name === savedCity || (allowAlias && swflCitiesCorroborate(name, savedCity, savedZip));
    if (!agrees) return true;
  }
  return false;
}

const ADDRESS_NEGATION_RE = /\b(?:not|isn'?t|aren'?t|wasn'?t|weren'?t|wrong|different|no\s+longer)\b/i;
const IN_PLACE_PHRASE_RE = /\bin\s+([a-z][a-z\s'-]{1,28}?)(?=\s*(?:,|\.|;|\b(?:fl|florida|near|next|close|right|by|around|behind|across|off|out|\d{5})\b|$))/gi;
const GENERIC_IN_PLACE_WORDS = new Set([
  'town', 'the', 'my', 'our', 'a', 'an', 'back', 'front', 'area', 'neighborhood',
  'community', 'florida', 'fl', 'manatee', 'sarasota', 'charlotte', 'county',
]);

function rawContainsConflictingInPlace(raw, savedCity, savedZip, allowAlias) {
  const text = String(raw || '').toLowerCase();
  IN_PLACE_PHRASE_RE.lastIndex = 0;
  let match;
  while ((match = IN_PLACE_PHRASE_RE.exec(text)) !== null) {
    const place = cityKey(match[1]);
    if (!place || GENERIC_IN_PLACE_WORDS.has(place)) continue;
    const firstWord = place.split(' ')[0];
    if (firstWord === 'the' || firstWord === 'my' || firstWord === 'our' || firstWord === 'a' || firstWord === 'an') continue;
    if (!localityCitiesAgree(place, savedCity, savedZip, allowAlias)) return true;
  }
  return false;
}

function rawIsSinglePropertyLandmarkLocality({ raw, sa, savedCity, savedZip, allowAlias, structured, units, hasPositiveLocality }) {
  if (!allowAlias || !raw || !hasPositiveLocality) return false;
  if (structured.length || units.length || String(sa.subdivision_or_community || '').trim()) return false;
  if (ADDRESS_NEGATION_RE.test(raw) || !LANDMARK_PREPOSITION_RE.test(raw)) return false;
  if (RAW_STREET_SUFFIX_RE.test(raw) || RAW_UNIT_TOKEN_RE.test(raw)) return false;
  const digitTokens = String(raw).match(/\d+(?:-\d{4})?/g) || [];
  if (digitTokens.some((tok) => !savedZip || tok.replace(/-\d{4}$/, '') !== savedZip)) return false;
  return !rawContainsConflictingSwflCity(raw, savedCity, savedZip, allowAlias)
    && !rawContainsConflictingInPlace(raw, savedCity, savedZip, allowAlias);
}

function statesNewAddress(extraction, knownCustomer = null) {
  const sa = extraction?.property?.service_address || {};
  if (blocksOnFileTrust(extraction, sa, knownCustomer)) return true;
  const state = normalizeState(sa.state);
  const stated = (state && state !== 'FL') || NEW_ADDRESS_FIELDS.some((k) => String(sa[k] || '').trim());
  if (!stated) return false;
  return !restatesOnFileAddress(sa, knownCustomer);
}

const zip5Of = (v) => (String(v || '').match(/\d{5}/) || [''])[0];
const cityKey = (v) => String(v || '').toLowerCase().replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();
// Canonical unit structure distinguishes Bldg 4 Apt 5 from Apt 45; a hyphen
// between a digit and a letter is formatting (4-B = 4B), but a hyphen
// between two DIGITS is a real separator (Apt 4-5 is not Apt 45 — codex
// r10 P1), so only the former is dropped.
const unitKey = value => unitLineValueKey(normalizeUnitLine(value)).replace(/(?<!\d)-|-(?!\d)/g, '');
const statedValues = values => values.map(value => String(value || '').trim()).filter(Boolean);
const UNIT_WORD = /^(?:#|apt|apartment|unit|ste|suite|bldg|building|fl|floor|lot|spc|space|rm|room)$/i;

// codex P2: "Parrish FL" / "Parrish, FL 34219" / "34219 Parrish" restate the
// on-file locality just as plainly as a bare "Parrish" — appending the
// already-agreed state and/or ZIP must not turn a locality restatement into
// unrecognized street evidence. True only when EVERY word of the phrase
// (after stripping the "in / I'm in" lead-in and punctuation) is consumed by
// the saved city, "FL"/"Florida", or the saved ZIP (zip5 or ZIP+4) — any one
// unmatched word (e.g. "Heights" in "Parrish Heights FL") still falls
// through to street-evidence comparison below.
function rawIsPureLocalityPhrase(raw, savedCity, savedZip, allowAlias = false) {
  if (!raw || !savedCity) return false;
  const stripped = String(raw).trim()
    .replace(/^(?:i\s*'?m\s+|i\s+am\s+|we\s*'?re\s+|we\s+are\s+)?in\s+/i, '')
    .trim();
  // Tokenize on anything that is not a letter, digit or ZIP+4 hyphen so
  // punctuation never hides a token — and NEVER strip digits: a ZIP that
  // is not the saved one ("34203 Parrish" against 34219) is a contradiction
  // the caller voiced, not noise (codex r9 P1).
  const tokens = stripped.toLowerCase().split(/[^a-z0-9-]+/).filter(Boolean);
  if (!tokens.length) return false;
  let consumedLocalityToken = false;
  const cityWords = [];
  for (const token of tokens) {
    if (token === 'fl' || token === 'florida') {
      consumedLocalityToken = true;
      continue;
    }
    if (/\d/.test(token)) {
      const zipHead = token.replace(/-\d{4}$/, '');
      if (!savedZip || zipHead !== savedZip) return false;
      consumedLocalityToken = true;
      continue;
    }
    cityWords.push(token);
  }
  if (!cityWords.length) return consumedLocalityToken;
  const spokenCity = cityKey(cityWords.join(' '));
  return spokenCity === savedCity || (allowAlias && swflCitiesCorroborate(spokenCity, savedCity, savedZip));
}
// Spoken directionals ("North Main Street") and the saved abbreviation
// ("N Main St") are the same street (codex r9 P2) — canonicalize both sides
// the way suffixes already are, so an AV-incomplete known-customer booking
// still recognizes its own saved address.
const DIRECTIONAL_ALIASES = {
  north: 'n', south: 's', east: 'e', west: 'w',
  northeast: 'ne', northwest: 'nw', southeast: 'se', southwest: 'sw',
};
function restatementStreetParts(line) {
  const tokens = normalizeStreetLine(line).toLowerCase().split(/\s+/).filter(Boolean)
    .map(token => String(STREET_SUFFIX_ALIASES[token] || DIRECTIONAL_ALIASES[token] || token).toLowerCase());
  const house = /^\d+$/.test(tokens[0]) ? tokens.shift() : '';
  return { house, ...streetNameParts(tokens) };
}

// Name + suffix-less name of an already house-less token list — a numbered
// street ("42 St") keeps its number (pre-push audit P1: re-parsing the
// remainder as a house number made 42 St and 43 St the same street).
const DIRECTIONAL_TOKENS = new Set(Object.values(DIRECTIONAL_ALIASES));
function streetNameParts(tokens) {
  const name = tokens.join(' ');
  const rest = [...tokens];
  // The suffix may sit BEFORE a trailing post-directional ("Main St N" vs
  // the suffixless "Main N") — strip the recognized suffix ahead of an
  // optional directional run (codex r6 P2).
  const tail = [];
  while (rest.length > 1 && DIRECTIONAL_TOKENS.has(rest[rest.length - 1])) tail.unshift(rest.pop());
  const suffix = rest.length > 1 && STREET_SUFFIX_WORDS.has(rest[rest.length - 1]) ? rest.pop() : '';
  const coreTokens = [...rest];
  const preDir = coreTokens.length > 1 && DIRECTIONAL_TOKENS.has(coreTokens[0]) ? coreTokens.shift() : '';
  return {
    name,
    withoutSuffix: [...rest, ...tail].join(' '),
    preDir,
    postDir: tail.join(' '),
    suffix,
    core: coreTokens.join(' '),
  };
}

function singleTypoStreetMatch(partName, expectedName) {
  if (!partName || !expectedName || partName[0] !== expectedName[0]) return false;
  if (partName.length < 5 || partName.length !== expectedName.length) return false;
  let diffs = 0;
  for (let i = 0; i < partName.length; i += 1) {
    if (partName[i] !== expectedName[i]) {
      diffs += 1;
      if (diffs > 1) return false;
    }
  }
  return diffs === 1;
}

function fuzzyComponentsAgree(part, expected) {
  if (part.suffix && part.suffix !== expected.suffix) return false;
  if (part.preDir !== expected.preDir || part.postDir !== expected.postDir) return false;
  return !/\d/.test(part.core) && !/\d/.test(expected.core);
}

function streetPartMatchesExpected(part, expected, allowFuzzySingleTypo, fromCommunity = false) {
  if (!part.name) return false;
  if (part.house && part.house !== expected.house) return false;
  if ([expected.name, expected.withoutSuffix].includes(part.name)) return true;
  if (fromCommunity || !allowFuzzySingleTypo || part.house || !fuzzyComponentsAgree(part, expected)) return false;
  return singleTypoStreetMatch(part.core, expected.core);
}

function isCityMatchingCommunity(spokenCommunity, savedCity, savedZip, structured) {
  if (!spokenCommunity || !savedCity || structured.length) return false;
  const nonStateWords = cityKey(spokenCommunity).replace(/\b(?:fl|florida)\b/g, ' ').replace(/\s+/g, ' ').trim();
  if (nonStateWords !== savedCity) return false;
  return rawIsPureLocalityPhrase(spokenCommunity, savedCity, savedZip);
}

function restatesStreetEvidence({ sa, structured, parsed, raw, rawIsLocality, acknowledgment, tailAgrees, hasPositiveLocality, rawAddress, savedCity, savedZip, savedUnit, onFile }) {
  const streetItems = structured.map(part => ({ street: part.street, fromCommunity: false }));
  const spokenCommunity = String(sa.subdivision_or_community || '').trim();
  const communityMatchesSavedCity = isCityMatchingCommunity(spokenCommunity, savedCity, savedZip, structured);
  if (spokenCommunity && !communityMatchesSavedCity) streetItems.push({ street: spokenCommunity, fromCommunity: true });
  if (raw && !rawIsLocality && !acknowledgment) {
    streetItems.push({ street: tailAgrees ? splitStreetLineUnit(parsed.line1).street : rawAddress, fromCommunity: false });
  }
  const activeItems = streetItems.filter(item => Boolean(item.street));
  const expected = restatementStreetParts(onFile.street);
  const allowFuzzySingleTypo = Boolean(
    !savedUnit && tailAgrees && hasPositiveLocality && (!structured.length || !/\d/.test(String(sa.street_line_1 || ''))),
  );
  const agree = activeItems.every(item => streetPartMatchesExpected(
    restatementStreetParts(item.street), expected, allowFuzzySingleTypo, item.fromCommunity,
  ));
  return { agree, streetEvidenceCount: activeItems.length, communityMatchesSavedCity };
}

function canTrustSinglePropertyAlias(saved) {
  return sharedAddressResolverLive() && Number(saved?.propertyCount) === 1;
}

function localityCitiesAgree(spoken, savedCity, savedZip, allowAlias) {
  return Boolean(spoken && savedCity) && (spoken === savedCity || (allowAlias && swflCitiesCorroborate(spoken, savedCity, savedZip)));
}

function restatesOnFileAddress(sa, knownCustomer) {
  const saved = knownCustomer || {};
  const onFile = splitStreetLineUnit(saved.addressLine1);
  if (!onFile.street) return false;
  const raw = String(sa.raw_text || '').trim()
    .replace(/,\s*same (?:as (?:before|always)|place|address)\.?$/i, '')
    .replace(/^(?:over )?(?:on|at)\s+/i, '');
  const { unit: leadingUnit, rest: rawAddress = raw } = splitUnitFirstLine(raw) || {};
  const parsed = parseRawAddress(rawAddress);
  const structured = statedValues([sa.street_line_1, sa.line1, sa.street]).map(splitStreetLineUnit);
  const rawUnits = [leadingUnit, unitAnywhereOnLine(rawAddress) || unitAnywhereOnLine(parsed.line1)].filter(Boolean);
  const parsedCityIsUnitWord = UNIT_WORD.test(parsed.city || '');
  const parsedCity = parsedCityIsUnitWord ? '' : parsed.city;
  const parsedState = parsedCityIsUnitWord ? '' : parsed.state;
  if (parsedCityIsUnitWord && parsed.state && !rawUnits.length) rawUnits.push(`${parsed.city} ${parsed.state}`);
  const savedUnit = unitKey(saved.addressLine2 || onFile.unit);
  const units = statedValues([sa.street_line_2, sa.line2, sa.unit, sa.apt, ...rawUnits, ...structured.map(part => part.unit)]);
  const cities = statedValues([sa.city, sa.locality]).map(cityKey);
  const zips = statedValues([sa.postal_code, sa.zip, sa.zip_code, parsed.zip]).map(zip5Of);
  const states = statedValues([sa.state, parsedState]).map(normalizeState);
  const savedCity = cityKey(saved.addressCity);
  const savedZip = zip5Of(saved.addressZip);
  const allowAlias = canTrustSinglePropertyAlias(saved);
  const cityAgrees = (value) => localityCitiesAgree(value, savedCity, savedZip, allowAlias);
  const comparisons = [
    ...cities.map(value => [cityAgrees(value) ? savedCity : value, savedCity]),
    ...zips.map(value => [value, savedZip]),
    ...states.map(value => [value, 'FL']), ...units.map(value => [unitKey(value), savedUnit]),
  ];
  if (comparisons.some(([value, expected]) => value && value !== expected)) return false;

  const rawCity = cityKey(parsedCity);
  const rawCityAgrees = cityAgrees(rawCity);
  const hasPositiveLocality = [cities.some(cityAgrees), Boolean(savedZip) && zips.includes(savedZip), rawCityAgrees].some(Boolean);
  const rawIsLocality = [
    raw === savedZip,
    rawIsPureLocalityPhrase(raw, savedCity, savedZip, allowAlias),
    rawIsSinglePropertyLandmarkLocality({ raw, sa, savedCity, savedZip, allowAlias, structured, units, hasPositiveLocality }),
  ].some(Boolean);
  const acknowledgment = /^(?:yes|(?:the )?same (?:place|address|as before|as always))\.?$/i.test(raw);
  const cityUnitLine = String(normalizeUnitLine(parsed.city) || '').toLowerCase();
  const cityIsUnit = Boolean(cityUnitLine) && rawUnits.some((unit) => {
    const line = String(normalizeUnitLine(unit) || '').toLowerCase();
    return line === cityUnitLine || line.endsWith(` ${cityUnitLine}`);
  });
  const tailAgrees = [!rawCity, rawCityAgrees, cityIsUnit].some(Boolean);
  const { agree, streetEvidenceCount, communityMatchesSavedCity } = restatesStreetEvidence({
    sa, structured, parsed, raw, rawIsLocality, acknowledgment, tailAgrees, hasPositiveLocality, rawAddress, savedCity, savedZip, savedUnit, onFile,
  });
  if (savedUnit && streetEvidenceCount && !units.length) return false;
  return agree && [streetEvidenceCount, cities.length, zips.length, acknowledgment, communityMatchesSavedCity, rawIsLocality && raw].some(Boolean);
}

/**
 * A validated call address that disagrees with the linked customer's on-file
 * street by HOUSE NUMBER ONLY (same street name, same locality where both
 * sides carry one). live incident, 2026-09-16: the web form saved 1260
 * Example Street (a number that does not exist), the call validated 1250
 * at premise level, and the never-overwrite-a-filled-field rule kept the
 * profile as it was — correctly — while nothing surfaced the disagreement.
 * The correction lane only acts on correction language ("actually", "wrong"),
 * and stating an address while asking for a quote is a mention by design, so
 * this is the one shape that had no owner: a typo'd number on the RIGHT
 * street. A different street is a second property (multi_property_call /
 * second_service_address own that); a different ZIP or city is not a typo.
 * Returns the evidence for an advisory review card, or null. Pure.
 */
// A fractional premise ("12 1/2 Main St") is ONE house token: without the
// fraction 12 1/2 reads as 12 (no conflict) or leaves "1/2" in the street
// name (a different street) — codex r16 P2.
const HOUSE_TOKEN = /^(\d+[a-z]?(?:-\d+[a-z]?)?(?:\s+\d\/\d)?)\b\s*/i;
function houseAndName(line) {
  const text = String(line || '').trim();
  const m = text.match(HOUSE_TOKEN);
  if (!m) return { house: '', name: '', withoutSuffix: '' };
  const tokens = normalizeStreetLine(text.slice(m[0].length)).toLowerCase().split(/\s+/).filter(Boolean)
    .map(token => String(STREET_SUFFIX_ALIASES[token] || DIRECTIONAL_ALIASES[token] || token).toLowerCase());
  return { house: m[1].toLowerCase().replace(/\s+/g, ' '), ...streetNameParts(tokens) };
}

// Do two street lines name the SAME house on the same street by the
// detector's own rules: equal house token, and the street names equal with
// or without a trailing suffix ("1250 Main" == "1250 Main St") — codex
// #4666 P2. False when either side carries no house token.
function sameHouseNumberStreet(a, b) {
  // Unit-first legacy lines ("Apt 4, 1250 Main St") are peeled on both
  // sides before the trailing-unit split (codex r9 P2).
  const peel = (line) => {
    const text = String(line || '');
    const rest = (splitUnitFirstLine(text) || {}).rest || text;
    return splitStreetLineUnit(rest).street || rest;
  };
  const x = houseAndName(peel(a));
  const y = houseAndName(peel(b));
  if (!x.house || !y.house || x.house !== y.house || !x.name || !y.name) return false;
  return [y.name, y.withoutSuffix].includes(x.name) || [x.name, x.withoutSuffix].includes(y.name);
}

function onFileHouseNumberConflict({ addressValidation = null, onFileAddress = null } = {}) {
  const av = addressValidation;
  if (!av || !(av.status === 'validated_accept' || av.status === 'corrected')) return null;
  const stated = String(av.normalized?.street_line_1 || '').trim();
  const onFile = String(onFileAddress?.address_line1 || '').trim();
  if (!stated || !onFile) return null;
  // House tokens may be alphanumeric or hyphenated (1250A, 12-14) — the
  // restatement parser's digits-only house would leave those unkeyed and
  // this exact disagreement unsurfaced (codex r2 P2).
  // A legacy unit-FIRST on-file line ("Apt 4, 1260 Main St") is peeled the
  // same way the restatement path peels it before the trailing-unit split
  // (codex r8 P2).
  const onFileStreetLine = (splitUnitFirstLine(onFile) || {}).rest || onFile;
  const a = houseAndName(splitStreetLineUnit(stated).street || stated);
  const b = houseAndName(splitStreetLineUnit(onFileStreetLine).street || onFileStreetLine);
  if (!a.house || !b.house || a.house === b.house) return null;
  if (!a.name || !b.name) return null;
  const sameStreet = [b.name, b.withoutSuffix].includes(a.name) || [a.name, a.withoutSuffix].includes(b.name);
  if (!sameStreet) return null;
  const statedZip = zip5Of(av.normalized?.postal_code);
  const onFileZip = zip5Of(onFileAddress.zip);
  if (statedZip && onFileZip && statedZip !== onFileZip) return null;
  const statedCity = cityKey(av.normalized?.city);
  const onFileCity = cityKey(onFileAddress.city);
  // Postal-city names alias (Bradenton / Lakewood Ranch share 34211) — the
  // same rule the address comparison above applies: a city mismatch vetoes
  // the conflict only when no ZIP pair already positively agreed (codex r30
  // P1).
  if (!(statedZip && onFileZip) && statedCity && onFileCity && statedCity !== onFileCity) return null;
  return {
    stated_street: stated,
    on_file_street: onFile,
    stated_house_number: a.house,
    on_file_house_number: b.house,
    // The stated locality rides along so the auto-resolve rule can hold the
    // record to the SAME premise, not just the same leading digits.
    stated_city: String(av.normalized?.city || '').trim() || null,
    stated_zip: statedZip || null,
  };
}

/**
 * Would this booking dispatch to the customer's ON-FILE (already Google-
 * verified) address rather than one stated on this call? That is the only
 * shape the address fail-open covers: a known customer who did not restate
 * their address. If they DID state one and it could not be validated, the
 * fail-open must not apply.
 *
 * EXPORTED and shared with the offline audits on purpose (codex round-19 P1):
 * the promotion-readiness backstop exempts these routes from the phantom
 * criterion, and a hand-copied "has an address on file" test silently
 * exempted low-confidence NEW-address routes too — hiding exactly the
 * auto-routes that criterion exists to catch. One predicate, both callers,
 * no drift.
 */
function dispatchesToOnFileAddress(extraction, opts = {}) {
  return !!(opts.failOpen
    && hasCompleteOnFileAddress(opts.knownCustomer)
    && !statesNewAddress(extraction, opts.knownCustomer));
}

module.exports = {
  hasCompleteOnFileAddress,
  onFileHouseNumberConflict,
  sameHouseNumberStreet,
  SCHEDULING_CHANGE_REVIEW_FLAGS,
  isExplicitlyNonOwner,
  // Shared with call-phone-yes-word.js: a price the caller said no to is no yes.
  callerDeclinedThePrice,
  isAuthorizedWdoArrangerBooking,
  isAuthorizedFamilyMemberBooking,
  isWdoInspectionRequest,
  suppressUnsupportedModelFlags,
  computeDeterministicTriageFlags,
  statesNewAddress,
  dispatchesToOnFileAddress,
  mergeTriageFlags,
  suppressAddressFlagsForAV,
  isMissingUnitNumber,
  applyWholeStructureUnitWaiver,
  applyBusinessWholeBuildingUnitWaiver,
  orientTranscriptForOutbound,
  // Shared with call-phone-yes-word.js: an outbound call's roles are known only when staff introduce themselves.
  STAFF_INTRO_RE,
  BUSINESS_WHOLE_BUILDING_WAIVER_REASON,
  waiverCarriesToCandidate,
  reconstructWaivedAddressValidation,
  serviceMayForceAssessment,
  isWholeStructureService,
  UNIT_LEVEL_WORDING_RE,
  EXISTING_SERVICE_INTENTS,
  WHOLE_STRUCTURE_SERVICE_KEYS,
  unitAskCorroborated,
  recordCarriesUnit,
  deriveCallReviewBridge,
  deriveEmailReview,
  spelledEmailSettled,
  dropUnneededCallCards,
  callEndedWithNothingToDo,
  noActionCallCards,
  redundantNotConfirmedCards,
  thirdPartyCustomerOnlyCards,
  thirdPartyCallMakesNoServiceAsk,
  isThirdPartyCallNature,
  THIRD_PARTY_CUSTOMER_ONLY_CARDS,
  CALLBACK_SPAM_MOOT_CODES,
  callMakesNoServiceAsk,
  applyEmailDisagreementHold,
  spelledLettersSettleEmailDisagreement,
  mergeNeedsConfirmation,
  detectRentalSignal,
  streetCompareKey,
  canAutoRoute,
  onFileAddressSatisfaction,
  SMS_ONLY_FLAGS,
  callbackNumberNeededBlocksSms,
  callerIdDisclaimedNeedsCallback,
  aniCannotText,
  noTextSafeExtraction,
  aniCannotTextOnly,
  ADVISORY_TRIAGE_FLAGS,
  BLOCKING_TRIAGE_FLAGS,
  CANONICAL_WRITE_BLOCKING_FLAGS,
  confirmedStartOnTheHour,
  quoteBindsConfirmedSlot,
  turnHasNegationOrHedge,
  turnHasUnresolvedConditional,
  normalizeCommitmentText,
  hasAgentCommittedEvidence,
  etWallClockOfConfirmedStart,
  FAIL_OPEN_KNOWN_CUSTOMER_ADDRESS_FLAGS,
  hasCanonicalWriteBlock,
  hasNameEmailMismatch,
  emailRewrittenFromSpoken,
  isDialablePhone,
  SERVICE_AREA_COUNTIES,
  normalizeCounty,
  isInServiceAreaCounty,
  DEFAULT_CONFIDENCE_THRESHOLD,
  DEFAULT_ADDRESS_CONFIDENCE_THRESHOLD,
};
