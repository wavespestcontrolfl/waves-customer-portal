/**
 * Triage auto-resolve sweep — the dead-letter drain.
 *
 * Why this exists: triage_items had accumulated ~1,800 open cards against 32
 * ever resolved (2026-05-28 → 07-30). Nothing ages out, and the only paths
 * off the queue are per-card human verdicts — so genuinely actionable cards
 * (a confirmed-but-unbooked callback, an owed quote) drown among hundreds of
 * advisory flags whose moment has passed. The queue must be a park for
 * EXCEPTIONS, not a landfill.
 *
 * Policy (owner rule: hands-off + exception-based — deterministic green
 * auto-applies with an audit trail, exceptions stay parked):
 *
 *   RESOLVE (the flagged condition is PROVABLY moot now):
 *   - address flags → a trusted, pre-existing, live customer record has a
 *     service address on file AND the call supplied no address of its own
 *   - missing_last_name → a trusted, pre-existing, live customer record has
 *     a surname the call did not itself supply, for a caller whose first
 *     name agrees with that record
 *   - email_bounce_reverify → the card's own customer, still the call's and
 *     live, holds a different valid email, and no email field on the record
 *     is an address the card says bounced (bounceCardAnswered; owner
 *     2026-11-03: a hand-fixed email left the card open with a stale guess)
 *   (Scheduling-doubt cards get NO booking-based auto-resolution from call
 *   linkage alone: linkage timestamps can't distinguish a current routing
 *   outcome from a stale pre-reprocess booking. The evidence rule below
 *   beats that only by requiring the booking to postdate the CARD.)
 *
 *   RESOLVE ON EVIDENCE (GATE_TRIAGE_AUTO_RESOLVE_EVIDENCE, layered on the
 *   gate above — the owed action was PERFORMED after the card was filed):
 *   - quote_promised → an estimate DIRECTLY linked to the call (estimator
 *     stamp / minted-lead FK) delivered after the card
 *   - email_unverified → the call-captured address opened/clicked a later
 *     message (delivery alone proves only that a mailbox exists)
 *   - caller_not_authorized → a human added the caller's number as a
 *     service contact after the card, and it is on a slot now
 *   - not_confirmed → a live booking created after the card: this call's
 *     own (source_call_log_id), or a same-customer one inside the requested
 *     window for the requested service on a single-property account
 *   - address flags → a visit COMPLETED after the card for a single-property
 *     customer whose on-file street matches every address the call named
 *
 *   - booking_time_conflict / booking_out_of_hours → the visit this call
 *     booked (the card's scheduled_service_id, source_call_log_id = the call)
 *     was completed, or its day has passed with the visit still live
 *     (2026-10-19 audit: calls fcc1aa1c, 08c56b2a, b0c32964, 714b22a8)
 *
 *   - quote_promised / not_confirmed → the same promise, tracked in Promises, was
 *     settled there: kept, not needed, or the customer left (promise_settled,
 *     owner 2027-01-01)
 *
 *   RESOLVE ON STAFF WORK (same evidence gate — a person did the work by hand
 *   after the card was filed. The ONLY thing waived against the rules above is
 *   the link to the call; the card's own ask must still be answered. 2026-10-05
 *   audit: 2 of 157 open cards from one week of calls would close without it):
 *   - quote_promised → an estimate to the call's current customer, really
 *     delivered after the card within STAFF_WORK_MAX_AGE_DAYS, that covers the
 *     card's quote_scope; the customer has ONE open quote card
 *     (quote_sent_to_customer)
 *   - not_confirmed → a hand-made live booking after the card within
 *     STAFF_WORK_MAX_AGE_DAYS that answers the card's snapshotted ask
 *     (bookingCoversRequest, handMade); one open card, contest clear
 *     (staff_booked_after_card)
 *   - address flags → such a booking at the single active property that the
 *     card was filed against (street, unit and locality all agree with its
 *     on-file snapshot) (staff_booked_at_account_address)
 *
 *   DISMISS (informational card aged out unactioned):
 *   - spam_or_wrong_number after SPAM_AGE_DAYS
 *   - listed informational flags after ADVISORY_AGE_DAYS
 *   - quiet_aged (owner 2026-11-09): a card nobody touched for QUIET_AGE_DAYS
 *     (created_at AND updated_at both that old, status 'open' — never
 *     'in_progress') and whose code is on QUIET_AGE_CODES, at ANY severity.
 *     Evaluated LAST, so every evidence rule above still wins for the same
 *     card. Why: production held 1,172 open cards (717 older than 30 days);
 *     the agent files about 18 a day and people close under 1 a day. The
 *     queue is a park for exceptions, not a landfill.
 *     The list is fail-closed and reader-based: a code may be on it ONLY if
 *     no code path reads cards of that code as state outside the filing site,
 *     this sweep, the admin triage UI routes and tests (2026-11-09 audit).
 *     The codes that DO carry state stay off it and never age out here:
 *     quote_promised and not_confirmed (this sweep's own claimant and contest
 *     readers count the customer's OTHER open cards of the code: dismissing one
 *     would let another close on a booking or estimate that answers the
 *     first), name_email_mismatch (a live card vetoes the automatic email
 *     release, loadUnambiguousEmailEvidence),
 *     email_unverified / email_invalid (lead-first-touch-resume holds the
 *     first-touch email while one is live and treats a dismissed one as
 *     'email_review_dismissed'), missing_unit_number (estimate-clarify-asks,
 *     the processor's unit waiver), property_role_confirm and
 *     secondary_contact_captured (recipient-optin), the booking and street-
 *     level hold cards (outbound_booking_review,
 *     attached_booking_followup_unbooked, on_file_house_number_conflict:
 *     street-level-hold, outbound-review-confirm), the reschedule family
 *     (reschedule_or_cancel, existing_appointment_coordination: call-
 *     reschedule-proposals / -apply / call-held-visits), cancellation_request
 *     (call-cancel-guard), callback_number_needed / text_number_differs
 *     (disclaimed-number-holds), call_prepay_choice, call_phone_yes, customer_creation_failed,
 *     email_bounce_reverify, family_account_candidates,
 *     reschedule_link_promise, do_not_contact_requested, after_hours_emergency,
 *     and the spam / extraction-failure cards other rules own.
 *     An age-out dismissal is NOT an evidence close: nothing proves the owed
 *     ask was answered. Contract: a quiet_aged dismissal means the office
 *     stopped tracking the card. It is not an office decision and not
 *     evidence. So: (1) a reader that asks "did the office decide this call?"
 *     must not read it as a decision: officeClosedCall (call-booking-miss-
 *     watchdog, call-held-visits) counts it as still open. (2) a reader that
 *     asks "is tracked work pending for this customer?" reads it as not
 *     pending: the SMS courtesy-reply guard (sms-gratitude-context, a lane
 *     that is off: GATE_SMS_GRATITUDE_REPLIES) is held by the customer's open
 *     promises, service requests, inbox items and still-open cards, not by a
 *     card the office no longer tracks. Codes that hold a booking, an email,
 *     a text or a number are never on the list.
 *     Cards keep their payload; a recurrence files a fresh
 *     card (the open-unique index frees on a terminal status). Roll back with
 *     scripts/reopen-quiet-aged-cards.js.
 *   Dismissed — not resolved — deliberately: knowledge-index
 *   resolution-sync builds learning artifacts from RESOLVED cards only, and
 *   an aged-out card carries no resolution knowledge.
 *
 *   NEVER TOUCHED (fail-closed allowlist — any reason_code not explicitly
 *   listed is skipped): owed-work and held-booking cards (quote_promised,
 *   cancellation_request, after_hours_emergency, prior_complaint_unresolved,
 *   commercial_requires_quote, auto_booking_skipped_after_approval, the
 *   existing-appointment holds, outbound_booking_review, …),
 *   email_bounce_reverify on anything but the rule above (filing,
 *   annotation and reopen stay in email-bounce-reverify.js; it never ages
 *   out), extraction/v2 failures, and anything in_progress (human-claimed).
 *
 * Mirrors the event-driven auto-resolution precedent (outbound-review-confirm,
 * customer-email-fanout, the processor's hallucination dismissal) including
 * the call_log.review_status re-sync that admin-triage's transitionCore does.
 * Dark by default behind GATE_TRIAGE_AUTO_RESOLVE; writes only triage_items
 * transitions + call_log.review_status. Kill switch: unset the gate.
 */

const db = require('../models/db');
const logger = require('./logger');
const { lockTriageCall, syncCallReviewStatus } = require('../utils/triage-locks');
const { etCalendarDayOf } = require('../utils/datetime-et');
const { churnedAfter } = require('./customer-stages');
const { mismatchedCallIds, ADDRESS_CONFIRMATION_REASONS } = require('./address-ask-notice');
const { v2PrimaryLabelForCategory, composeWordsForV2Category } = require('../utils/lead-service-interest');

const SPAM_AGE_DAYS = 7;
const ADVISORY_AGE_DAYS = 30;
// quiet_aged (owner 2026-11-09): days a card must sit with no create AND no
// update before it falls off, the same idea as admin alerts that fall off
// after 3 quiet days.
const QUIET_AGE_DAYS = 7;
// The resolution_rule the quiet_aged sweep stamps on a card it dismisses. One
// name for the rule table, the reopen code and the office-closed readers.
const QUIET_AGED_RULE = 'quiet_aged';
// Stamped by a person's Confirm on the address box (address-ask-confirm.js), never by this sweep.
const ADDRESS_CONFIRMED_RULE = 'address_confirmed';
// not_confirmed's bare-ask fallback (bookingCoversRequest below): how soon
// after the CARD a live booking must be created to count as the call
// finally getting scheduled. A booking weeks later is not evidence this
// call's own ask was answered — the office likely fielded an unrelated,
// later request from the same customer.
const NOT_CONFIRMED_BOOKING_MAX_AGE_DAYS = 7;
// Per-run transition cap: the historical backlog drains over a few nightly
// runs instead of one giant write burst (also bounds the knowledge-index
// re-sync triggered by updated_at bumps).
const MAX_TRANSITIONS_PER_RUN = 500;
// Staff-work rules (quote_sent_to_customer / staff_booked_after_card /
// staff_booked_at_account_address): how long after the CARD a hand-made
// estimate or booking still reads as the answer to it. Later work is more
// likely an unrelated request from the same customer.
const STAFF_WORK_MAX_AGE_DAYS = 14;

const ADDRESS_MOOT_CODES = new Set([
  'missing_service_address', 'low_confidence_address', 'address_unverifiable',
  'address_unverified', 'address_validation_unavailable',
  // The central routing gate's own address reason files an address_review
  // card too; it carries the same snapshots and answers to the same visit.
  'address_not_validated',
]);
// missing_unit_number is deliberately NOT address-moot: the moot rule fires on
// street + zip existing on file, and a multi-unit building address has both
// while the unit is still uncollected — the ask stands until performed.
//
// It gets NO event-driven auto-resolution either (unlike the email cards). A
// later call validating some unit at the same building does not answer THIS
// call's ask: a landlord whose first call was about unit A without naming it,
// followed by a call about unit B, would have A's task closed by B's
// acceptance. Nothing in the data ties an accepted unit to a specific earlier
// unit-less ask — the earlier extraction has no unit by definition. So the
// card is a human verdict, exactly like its siblings in the owed-confirmation
// list below.

// Mirror of FAIL_OPEN_CUSTOMER_STAGES in call-recording-processor.js: only
// these pipeline stages carry a trustworthy on-file address. Terminal and
// dormant records (lost, disqualified, duplicate, churned, …) hold stale
// data that routing deliberately refuses to recover from — the sweep must
// not treat it as authoritative either.
const TRUSTED_CUSTOMER_STAGES = new Set(['active_customer', 'won', 'at_risk']);

// Informational flags with no owed work attached — they inform a record edit
// or a callback that either happened long ago or never will. Aged cards keep
// their payload (nothing is deleted) and dedup re-arms on terminal status,
// so a recurrence files a fresh card.
//
// Age dismissal additionally requires the ROW's severity = 'advisory': the
// same reason code can be inserted blocking at one site and advisory at
// another (insert-site severity in call-recording-processor), and a blocking
// card is owed review no matter how old it gets.
//
// NOT listed on purpose — advisory-by-design cards that carry an OWED
// office confirmation which stands until performed, no matter how old
// (an appointment booked 30+ days out still needs its read-back):
// address_recovered / address_readback (street read-back before the visit),
// caller_phone_not_on_file (identity check before the ANI is saved),
// email_unverified / email_invalid (dictated-email read-back; fanout
// resolves them on correction), implied_consent_non_ani_recipient
// (recipient confirmation before the held SMS), caller_not_authorized
// (account-holder confirmation), rental_or_tenant_occupied (access/
// property confirmation), second_service_address and
// secondary_contact_captured (captured data awaiting application),
// missing_first_name / missing_last_name (owed name capture — first_name_moot / name_moot close it
// on independent surname evidence), missing_unit_number (owed unit capture
// for a multi-unit building — street+zip on file does NOT answer it), and
// low_extraction_confidence / name_email_mismatch (the office owes
// confirming the doubted fields; analogous to email_unverified — advisory,
// never a booking hold, per the 2026-09-26 ruling for name_email_mismatch).
//
// What remains is purely informational: multi-property mentions, the
// SMS-only consent-capture notes (consent enforcement lives in the
// messaging validators, not this card), and voicemail markers.
const ADVISORY_AGE_CODES = new Set([
  'multi_property_call',
  'no_sms_consent_captured', 'sms_consent_missing',
  'voicemail',
]);

// quiet_aged allowlist (owner 2026-11-09). FAIL-CLOSED and reader-based: a
// code is listed only when nothing outside (a) the site that files the card,
// (b) this sweep, (c) the admin triage UI routes and (d) tests/docs reads
// cards of that code as state. Audit 2026-11-09 of every triage_items reader
// in server/. Status-agnostic readers that look at ANY code and so cannot be
// avoided by a list. Contract: a quiet_aged dismissal means the office stopped
// tracking the card. It is not an office decision and not evidence. So: (1) a
// reader that asks "did the office decide this call?" must not read it as a
// decision: officeClosedCall (call-booking-miss-watchdog, call-held-visits)
// counts it as still open, unless a person later settled a newer card of the
// same reason on that call. (2) a reader that asks "is tracked work pending for
// this customer?" reads it as not pending: the SMS courtesy-reply guard
// (sms-gratitude-context, a lane that is off: GATE_SMS_GRATITUDE_REPLIES) is
// held by the customer's open promises, service requests, inbox items and
// still-open cards, not by a card the office no longer tracks. Codes that hold
// a booking, an email, a text or a number are never on the list.
// An unknown or new code is NEVER swept; add a code here only after the same
// search (the literal, constants that hold it, and triage_items reads with a
// category, a reason_code IN list or no reason filter). That search includes
// THIS file: a code whose live cards another card's decision reads as a veto,
// a claim or a contest stays off the list (quote_promised and not_confirmed:
// loadCardClaimants, soleClaimant, computeContestedNotConfirmedIds;
// name_email_mismatch: the mismatchLive veto in loadUnambiguousEmailEvidence).
// The evidence loaders' own status === 'open' filters only pick the card being
// judged, so they decide nothing for another card.
const QUIET_AGE_CODES = new Set([
  // Owed-ask and note cards whose only readers are filing, this sweep, the
  // UI and the callback-spam repair scans (those scans only CLOSE open cards
  // of CALLBACK_SPAM_MOOT_CODES; a dismissed card has nothing left to close).
  'missing_service_address', 'missing_last_name',
  'address_unverified', 'address_unverifiable',
  'ambiguous_pest_or_service', 'ambiguous_scheduling',
  'low_extraction_confidence',
  // Customer email NOT captured: only resolvers read it (customer-email-fanout
  // closes an open card when a valid email lands). It never holds a send:
  // only email_unverified / email_invalid do.
  'customer_email_missing',
  // Identity, access and property notes for the office.
  'caller_not_authorized', 'name_spelling_differs',
  'rental_or_tenant_occupied', 'second_service_address', 'multi_property_call',
  'caller_phone_not_on_file',
  // Address read-back notes. The replay and readiness scripts read
  // address_recovered with NO status filter, so a dismissal changes nothing.
  'address_recovered', 'address_readback',
  // HOA, area and competing-quote notes (prior_complaint_unresolved and
  // commercial_requires_quote stay permanent human holds — owner 2026-12-19).
  'hoa_common_area_requires_approval', 'out_of_service_area',
  'competing_quotes_active',
  // Voicemail marker.
  'voicemail',
]);

const RULE_NOTES = {
  address_moot: 'Auto-resolved: customer record now has a service address on file (street + zip); address flag is moot.',
  name_moot: 'Auto-resolved: customer record now has a last name; flag is moot.',
  first_name_moot: 'Auto-resolved: customer record now has a first name (the card was filed while it was blank); flag is moot.',
  bounced_email_replaced: 'Auto-resolved: the customer record now holds a different, valid email, and the bounced address is on none of its email fields.',
  // Evidence rules (GATE_TRIAGE_AUTO_RESOLVE_EVIDENCE) — each proves the
  // owed action was PERFORMED after the card was filed.
  quote_fulfilled: 'Auto-resolved: an estimate linked to this call was delivered after the call; the promised quote went out.',
  quote_sent_to_customer: 'Auto-resolved: an estimate covering the promised quote was delivered to this customer after the call (not linked to the call by the system); the promised quote went out.',
  staff_booked_after_card: 'Auto-resolved: staff booked an appointment answering this call\'s request (not linked to the call by the system) after the card was filed.',
  staff_booked_at_account_address: 'Auto-resolved: staff booked an appointment at the account\'s only service address after the call; the address question is answered.',
  promise_settled: 'Auto-resolved: this promise was settled in Promises.',
  email_engaged: 'Auto-resolved: the email captured on this call opened or clicked a later message; the read-back is moot.',
  // Keyed from the release engine's constant: the ledger tells this approval
  // from an operator's by resolution_rule (codex #4622 r4 P1, gate re-asked
  // at the send), never by this wording.
  [require('./lead-first-touch-resume').FIRST_TOUCH_AUTO_RELEASE_RULE]: 'Auto-resolved: the email was dictated unambiguously (V1, V2 and the release target agree, no digit doubt, domain accepts mail); released without a read-back.',
  caller_phone_added: "Auto-resolved: the caller's number was added as a service contact on the account after this call.",
  booking_created: 'Auto-resolved: a live appointment matching the requested window was booked after this card was filed.',
  visit_completed_at_address: 'Auto-resolved: a visit was completed at the address this call named; the address is proven.',
  callback_spam: 'Auto-resolved: the office called this voicemail back and reached a solicitor; the ask is moot.',
  spam_aged: `Auto-dismissed: spam/wrong-number advisory unactioned after ${SPAM_AGE_DAYS} days.`,
  advisory_aged: `Auto-dismissed: informational flag unactioned after ${ADVISORY_AGE_DAYS} days.`,
  [QUIET_AGED_RULE]: `Auto-dismissed: no one acted on this card for ${QUIET_AGE_DAYS} days (owner 2026-11-09).`,
  customer_left: 'Auto-resolved: the customer cancelled after this call, so its quote or visit is no longer owed.',
  visit_passed: 'Auto-resolved: the visit this call booked was completed, or its day has passed; the overlap / out-of-hours note is moot.',
  house_number_adopted: 'Auto-resolved: the customer record now carries the house number the caller stated; the disagreement is settled.',
};

// scheduled_services statuses that are a booking still going to happen or
// one that did (scheduled_services_status_check minus cancelled /
// rescheduled / skipped / no_show).
const LIVE_BOOKING_STATUSES = new Set(['pending', 'confirmed', 'en_route', 'on_site', 'completed']);
// service-contact-events `source` values written by a person: the admin
// customer PUT and the portal account-holder save. 'call' (pipeline) and
// 'dedupe' / 'dedupe_undo' (merges) are automated.
const HUMAN_CONTACT_SOURCES = new Set(['admin', 'portal']);
// Category words too generic to prove a visit is for the requested service.
const SERVICE_STOPWORDS = new Set(['control', 'care', 'service', 'services', 'treatment', 'general', 'and', 'the', 'of']);
// A SPECIFIC catalog name the caller used sheds only connectors and the
// bare "service" wrapper: the subtype words a category sheds ("control",
// "treatment") are what tell "Rodent Control" from "Rodent Exclusion", so
// the narrowing requirement keeps them (codex r34 P1).
const SPECIFIC_STOPWORDS = new Set(['service', 'services', 'and', 'the', 'of']);
// The meaningful service words of a text. Digits are words: the catalog
// tells "Termite Bond Service (5-Year Term)" from "(10-Year Term)" by the
// number alone (codex r37 P1).
const tokensOf = (text, stopwords) => [...new Set(String(text || '').toLowerCase().split(/[^a-z0-9]+/).filter((t) => t && !stopwords.has(t)))];
const serviceTokens = (text) => tokensOf(text, SERVICE_STOPWORDS);
const specificServiceTokens = (text) => tokensOf(text, SPECIFIC_STOPWORDS);
// The words that make a record an inspection — the ONE vocabulary the
// intent rule reads (isInspection) and the inspection_only CATEGORY asks
// with: the enum's own spelling would demand the word "only", which no
// inspection booking or line ("WDO Inspection", "Waves Assessment")
// carries, so the card could never close (codex r39 P2).
const INSPECTION_WORDS = ['inspection', 'inspections', 'assessment', 'assessments'];

function parseMaybeJson(raw) {
  if (raw == null) return null;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined; // unparseable — callers fail closed
  }
}

function toDate(value) {
  const d = value ? new Date(value) : null;
  return d && !Number.isNaN(d.getTime()) ? d : null;
}

function strictlyAfter(value, boundary) {
  const a = toDate(value);
  const b = toDate(boundary);
  return Boolean(a && b && a > b);
}

// Canonicalize Florida state-highway spellings right after the house number
// ("10106 Florida 64 East" / "10106 State Road 64 E" / "10106 State Route 64" /
// "10106 S.R. 64 E" / "10106 FL-64 E" → "10106 SR 64 E") so Google Address
// Validation's "Florida 64" agrees with staff-typed "SR 64". Anchored to the
// leading house number + 1–4 digit route number so non-highway streets and
// 5-digit ZIP codes stay untouched, and directionals stay intact.
function normalizeHighwayStreet(street) {
  return String(street || '').replace(
    /^(\d+[a-z]?\s+(?:(?:north|south|east|west|northeast|northwest|southeast|southwest|n\.?|s\.?|e\.?|w\.?|ne|nw|se|sw)\s+)?)(?:state\s+(?:road|route)|s\.?\s*r\.?|florida|fl)[\s-]+(\d{1,4})\b/i,
    '$1SR $2',
  );
}

// The shared suffix-canonical, unit-stripped street key (customer-properties):
// "1234 Palm Ave" == "1234 Palm Avenue Unit 2", but != "1234 Palm St". Heard
// addresses may carry a trailing ", City" — only the street segment keys.
// Null unless it starts with a house number (a bare street proves nothing).
function addressKey(text) {
  const { streetKey } = require('./customer-properties');
  const street = String(text || '').split(',')[0].trim();
  if (!/^\d/.test(street)) return null;
  return streetKey(normalizeHighwayStreet(street)) || null;
}

// Every address the CALL supplied (payload as-heard, the snapshotted V2
// street/raw) must agree with the on-file address — street key AND whatever
// locality the reading carries (city, ZIP). Fail closed: no heard address
// (nothing to prove), an unparseable extraction, or any heard address that
// keys or localizes differently keeps the card.
const cityKey = (v) => String(v || '').toLowerCase().replace(/[^a-z]/g, '');
const zip5 = (v) => (String(v || '').match(/\b\d{5}\b/) || [null])[0];

// City / ZIP hints from a raw "123 Main St, Bradenton, FL 34205" reading,
// through the shared raw-address parser: a unit segment after the street
// ("77 Oak St, Unit 4, Bradenton, FL 34205") belongs to the street, never
// to the city (codex r24 P2).
function localityOfRaw(text) {
  const { parseRawAddress } = require('../utils/address-normalizer');
  const parsed = parseRawAddress(text);
  return { city: parsed.city || null, zip: zip5(parsed.zip) };
}

// Does a reading's locality agree with the on-file one? Only the fields the
// reading carries are compared — but a field the reading carries and the
// file LACKS cannot be established, so it fails (two readings naming
// different cities must not both pass a street-only file). A reading with
// neither city nor ZIP still has to pass the street key.
// The unit named by an address: an explicit line2 ("Apt 4" / "#4") or one
// embedded in the street ("100 Main St Apt 4"), through the shared
// customer-properties keys so "Apt 4" == "Unit 4" == "#4".
function unitOf(line1, line2) {
  const { unitKey, streetEmbeddedUnitKey } = require('./customer-properties');
  return unitKey(line2) || streetEmbeddedUnitKey(line1) || '';
}
// The on-file address the EVIDENCE arms compare against: the one the card
// snapshotted at filing (payload.on_file_address, call-routing-gates —
// the linked customer's columns at that moment), never the customer's
// current columns: a record moved from property A to B after the card
// must not let evidence at B close the call's implicit property-A ask
// (codex r29 P1). A card filed without the snapshot (the backlog) has no
// on-file address for these arms — fail closed. address_moot (the record
// NOW carries an address) keeps reading the live columns by design.
function onFileAddress(item) {
  const a = parseMaybeJson(item.payload)?.on_file_address;
  return a && typeof a === 'object' && String(a.address_line1 || '').trim() ? a : null;
}
const onFileUnit = (item) => { const a = onFileAddress(item); return a ? unitOf(a.address_line1, a.address_line2) : ''; };

// A heard reading's unit must equal the on-file unit when it names one (a
// unit the file lacks cannot be established); a reading without a unit
// still has to pass the street key and locality.
function heardUnitMatches(item, reading) {
  const heardUnit = unitOf(reading.text, reading.line2);
  return !heardUnit || heardUnit === onFileUnit(item);
}

function localityAgrees(file, { city, zip }) {
  const heardZip = zip5(zip);
  if (heardZip && heardZip !== zip5(file.zip)) return false;
  const heardCity = cityKey(city);
  if (heardCity && heardCity !== cityKey(file.city)) return false;
  return true;
}
const localityMatches = (item, reading) => localityAgrees(onFileAddress(item) || {}, reading);
// ZIP-wins variant for the house-number lane (codex r33 P2 / r34 P1):
// postal-city names alias (Bradenton / Lakewood Ranch share a ZIP), so
// agreeing ZIPs settle the locality on their own — the detector's own rule.
function localityAgreesZipWins(file, reading) {
  const a = zip5(reading?.zip);
  const b = zip5(file?.zip);
  if (a && b) return a === b;
  return localityAgrees(file || {}, reading || {});
}

// Readings come ONLY from the card: payload.address_as_heard and the
// heard_address snapshot call-routing-gates stamps at filing. Never the
// call's rolling extraction columns — a force-reprocess rewrites those while
// the open card keeps its ask. A card with neither fails closed.
function heardAddressMatchesOnFile(item) {
  const onFile = addressKey(onFileAddress(item)?.address_line1);
  if (!onFile) return false;
  const heard = [];
  const payload = parseMaybeJson(item.payload);
  if (!payload || typeof payload !== 'object') return false;
  if (payload.address_as_heard) heard.push({ text: payload.address_as_heard, ...localityOfRaw(payload.address_as_heard) });
  const snap = payload.heard_address;
  if (snap && typeof snap === 'object') {
    if (snap.street_line_1) heard.push({ text: snap.street_line_1, line2: snap.street_line_2, city: snap.city, zip: snap.postal_code });
    if (snap.raw_text) heard.push({ text: snap.raw_text, ...localityOfRaw(snap.raw_text) });
    // A unit / city / ZIP fragment with no street is an ask about SOME
    // address that cannot be keyed.
    if (!snap.street_line_1 && !snap.raw_text && [snap.street_line_2, snap.city, snap.postal_code].some((v) => String(v || '').trim())) return false;
  }
  const readings = heard.filter((h) => String(h.text || '').trim());
  if (!readings.length) return false;
  // Every reading must key AND agree — one unkeyable representation (a bare
  // street, a fragment) is unverified evidence, not ignorable.
  return readings.every((h) => readingMatchesOnFile(item, h));
}

// One heard reading against the on-file address: street key, locality, unit.
function readingMatchesOnFile(item, reading) {
  const onFile = addressKey(onFileAddress(item)?.address_line1);
  return Boolean(onFile) && addressKey(reading.text) === onFile
    && localityMatches(item, reading) && heardUnitMatches(item, reading);
}

const nonBlankText = (v) => typeof v === 'string' && v.trim().length > 0;
const { addressSnapshotRestatesOnFileLocality: checkOnFileLocalitySnapshot } = require('./call-onfile-locality');

function addressSnapshotRestatesOnFileLocality(item, snap, opts = {}) {
  return checkOnFileLocalitySnapshot(item, snap, onFileAddress(item), opts);
}

function heardLocalityRestatesOnFile(item, opts = {}) {
  const payload = parseMaybeJson(item.payload) || {};
  if (payload.address_as_heard) return false;
  return addressSnapshotRestatesOnFileLocality(item, payload.heard_address, opts);
}

// The card's filing-time ask: scheduling_window on the scheduling-shaped
// cards, quote_scope on quote_promised — the same snapshot under two keys.
function requestAsk(item) {
  const payload = parseMaybeJson(item.payload);
  return payload?.scheduling_window || payload?.quote_scope || null;
}

// The readings of ONE named address: its structured street (unit, city,
// ZIP beside it) and its raw text.
const addressReadings = (a) => [
  { text: a.street_line_1, line2: a.street_line_2, city: a.city, zip: a.postal_code },
  { text: a.raw_text, ...localityOfRaw(a.raw_text) },
].filter((r) => String(r.text || '').trim());

// The readings of the PRIMARY address the card's filing-time ask
// (requested_address — never the call's rolling extraction) named, or null
// when it cannot be read (no snapshot, or a unit / city / ZIP fragment with
// no street). An empty list = the ask named no address, i.e. the on-file one.
function requestedAddressReadings(item, opts = {}) {
  const ask = requestAsk(item)?.requested_address;
  if (!ask || typeof ask !== 'object') return null;
  if (!nonBlankText(ask.street_line_1) && !nonBlankText(ask.street_line_2) && addressSnapshotRestatesOnFileLocality(item, ask, opts)) {
    return [];
  }
  const readings = addressReadings(ask);
  if (!readings.length && [ask.street_line_2, ask.city, ask.postal_code].some((v) => String(v || '').trim())) {
    return null;
  }
  return readings;
}

// The OTHER properties the call named, each as its readings — or null when
// the snapshot says some were named but does not carry every one with a
// street (a card filed before the list existed, or a property heard without
// a street): an address that cannot be read cannot be proven served (codex
// r24 P2). Empty when the call named one address.
function additionalAddressReadings(item) {
  const ask = requestAsk(item)?.requested_address;
  const named = Number(ask?.additional_properties) || 0;
  if (!named) return [];
  const extra = Array.isArray(ask.additional) ? ask.additional.filter((a) => a && typeof a === 'object').map(addressReadings) : [];
  return extra.length === named && extra.every((r) => r.length) ? extra : null;
}

// Every address the card asked for — the primary first — each as its
// readings, or null when any of them cannot be read. Coverage is judged
// address by address: a two-property ask is answered only when every
// property is served.
function requestedPlaces(item, opts = {}) {
  const primary = requestedAddressReadings(item, opts);
  const extra = additionalAddressReadings(item);
  return primary && extra ? [primary, ...extra] : null;
}

// Did the ask name no address at all, or exactly the on-file one — and
// nothing else? A second property, a different street, or an unreadable
// snapshot is not an ask the on-file address alone answers.
function requestedAddressIsOnFile(item, opts = {}) {
  const readings = requestedAddressReadings(item, opts);
  if (!readings || additionalAddressReadings(item)?.length !== 0) return false;
  return readings.every((r) => readingMatchesOnFile(item, r))
    || addressSnapshotRestatesOnFileLocality(item, requestAsk(item)?.requested_address, opts);
}

// The address a booking is POSITIVELY at: its stamped service_address_*
// when the stamp carries a locality (a street-only legacy stamp — the
// backfill leaves those — cannot prove WHICH "123 Main St"), else the
// active property row it points at, else null.
function bookingPlace(visit, places) {
  if (visit.service_address_line1 && (zip5(visit.service_address_zip) || cityKey(visit.service_address_city))) {
    return { key: addressKey(visit.service_address_line1), line1: visit.service_address_line1, unit: unitOf(visit.service_address_line1, visit.service_address_line2), city: visit.service_address_city, zip: visit.service_address_zip };
  }
  return visit.property_id ? places.get(String(visit.property_id)) || null : null;
}

// Is a booking at ONE address the CARD asked for, given that address's
// readings? None (the ask named no address) or exactly the on-file one →
// the booking must be positively at the on-file address. Another address →
// positively at THAT one (every reading keys to it, locality and unit
// agreeing), and only when some reading carries a locality of its own: a
// street-only off-file ask ("5 Pine Ave", no city, no ZIP) cannot prove
// WHICH 5 Pine Ave, exactly as a street-only visit stamp cannot, so it
// binds nothing — a multi-property customer's same-named streets or a
// reprocessed booking in the wrong city would otherwise answer it (codex
// r28 P1). A reprocess that moved the extracted property and minted this
// call's own booking elsewhere must not close the original ask.
function bookingAtReadings(item, visit, places, readings) {
  if (!readings.length || readings.every((r) => readingMatchesOnFile(item, r))) return visitAtOnFileAddress(item, visit, places);
  if (!readings.some((r) => zip5(r.zip) || cityKey(r.city))) return false;
  const place = bookingPlace(visit, places);
  if (!place || !place.key) return false;
  if (place.customer_id && String(place.customer_id) !== String(item.call_customer_id)) return false;
  return readings.every((r) => {
    const unit = unitOf(r.text, r.line2);
    return addressKey(r.text) === place.key && (!unit || unit === place.unit) && localityAgrees(place, r);
  });
}
// ...at ANY address the card asked for; an ask that cannot be read in full
// (a second property the snapshot did not record) binds nothing.
function bookingAtRequestedAddress(item, visit, places) {
  const asked = requestedPlaces(item);
  return Boolean(asked) && asked.some((readings) => bookingAtReadings(item, visit, places, readings));
}

// The requested service categories the CARD snapshotted at filing time
// (call-routing-gates writes scheduling_window.requested_service_categories)
// as match requirements — ONE requirement PER CATEGORY, because a
// multi-service ask (pest + lawn) is fulfilled only when bookings cover every
// category. A requirement is the token lists that each answer it: the
// category enum's own words (the engine's estimate lines carry the enum as
// their service key), the service words the compose path scans the enum as
// (composeWordsForV2Category — bundled_waveguard IS pest control there and
// in the legacy category map, and a card that snapshotted the bundle with
// no specific service is otherwise answerable only by a row literally
// stamped "bundled waveguard", codex r27 P2) and, when the enum stands for
// ONE catalog service, that service's words through
// v2PrimaryLabelForCategory — the identity maps the compose path already
// reads, never a local copy: the catalog books stinging_insect as "Bee /
// Wasp Nest Removal" under the specialty category, so neither a booking's
// service_type nor its snapshot says "stinging" or "insect" (codex r22
// P2). Never the call's ai_extraction_enriched: that
// column is a rolling snapshot a force-reprocess overwrites while the open
// card keeps its original ask. A card filed before the snapshot existed
// yields no categories, so its association arm stays closed. The
// inspection_only category names no service: it asks with the inspection
// vocabulary itself (codex r39 P2).
function requestedServiceTokens(item) {
  const ask = requestAsk(item);
  const cats = ask?.requested_service_categories;
  if (!Array.isArray(cats)) return [];
  const out = [];
  for (const c of cats) {
    const readings = c === 'inspection_only' ? INSPECTION_WORDS : [c, composeWordsForV2Category(c), v2PrimaryLabelForCategory(c)];
    const answers = [...new Map(readings.map(serviceTokens).filter((tokens) => tokens.length).map((tokens) => [tokens.join(' '), tokens])).values()];
    if (answers.length) out.push(answers);
  }
  // The specific service the caller named REPLACES the PRIMARY category —
  // one requirement, not two: a flea treatment filed under pest_general is
  // not answered by a generic quarterly pest booking (its words carry no
  // "flea"), and a second pest_general the model listed as a separate
  // request stays its own requirement needing its own booking (codex r17
  // P1). Replacing, not narrowing: a call-created booking stores the
  // catalog name alone ("Flea Treatment", specialty category, no
  // service_category_snapshot), so a requirement that also demanded the
  // coarse category's words could never be answered by the exact booking
  // (codex r31 P2). Its subtype words stay: "Rodent Control" is not
  // answered by a rodent exclusion booking or quote (codex r34 P1).
  const specific = specificServiceTokens(ask?.requested_specific_service);
  if (specific.length) {
    // Beside its words, the catalog service's REGISTERED identity (codex
    // r37 P2): the engine identity the public menu maps its service_key
    // to, and the specialty pest family the compose vocabulary reads from
    // its name — so a priced line is judged by what it IS before by how
    // it is spelled ("Stinging Insect — Paper Wasp" answers "Bee / Wasp
    // Nest Removal Service"; a seasonal9 mosquito line answers "Seasonal
    // Mosquito Control Service" without the word).
    const requirement = [specific];
    requirement.identity = engineIdentityForCatalogKey(item.requested_specific_service_key, item.requested_specific_service_engine_keys);
    requirement.family = specialtyFamilyOf(ask.requested_specific_service);
    if (out.length) out[0] = requirement;
    else out.push(requirement);
  }
  return out;
}

// The catalog service_key of the specific service each card names, from the
// live catalog (exact name, either side of the cadence-convention rename)
// — and the engine keys the catalog row registers (services.engine_keys,
// the accept path's own identity link) — stamped on the item so the sync
// matchers can read the registry.
const engineKeysOf = (row) => {
  const raw = parseMaybeJson(row?.engine_keys);
  return Array.isArray(raw) ? raw.filter((k) => typeof k === 'string' && k.trim()).map((k) => k.trim().toLowerCase()) : [];
};
// Only a UNIQUE live catalog row is evidence — the catalog-name rule the
// booking path applies (service-catalog-names: services.name is not
// unique, the Service Library can reactivate an old spelling as its own
// row): a name two live rows share, or a name whose rename counterpart is
// live as well, resolves to nothing rather than to whichever row the
// unordered read returned last, whose engine keys could then close a card
// by identity for a different product (codex r40 P1). Inactive rows are
// not in the catalog.
function stampSpecificServiceKeys(items, catalogRows) {
  const { counterpartServiceName } = require('../config/service-name-aliases');
  const byName = new Map();
  for (const row of catalogRows || []) {
    if (typeof row?.name !== 'string' || !row.service_key || row.is_active === false) continue;
    const key = row.name.trim().toLowerCase();
    byName.set(key, byName.has(key) ? null : row);
  }
  for (const item of items) {
    const name = requestAsk(item)?.requested_specific_service;
    if (typeof name !== 'string' || !name.trim()) continue;
    const alt = counterpartServiceName(name);
    const hits = [byName.get(name.trim().toLowerCase()), alt ? byName.get(String(alt).trim().toLowerCase()) : undefined].filter((r) => r !== undefined);
    const row = hits.length === 1 ? hits[0] : null;
    item.requested_specific_service_key = row?.service_key || null;
    item.requested_specific_service_engine_keys = engineKeysOf(row);
  }
}

// The engine identity a catalog service prices as — the engine service
// ids that ARE this product: the request the public menu sends the engine
// for that service_key (PUBLIC_QUOTE_REQUESTS — the ONE map from instant
// public product to engine options) read back as the engine service id the
// pricers emit plus the cadence REQUEST_CADENCE gives that option, and the
// engine keys the catalog row itself registers (services.engine_keys — a
// quote-on-request product such as termite_slab_pretreat →
// pre_slab_termiticide has no public request, codex r39 P2). Cadence-family
// keys carry no engine_keys by design (the menu request owns their cadence)
// and a registered key has no cadence of its own. Services neither prices
// (bonds, nest removal) have no engine identity and are judged by words /
// family.
const ENGINE_SERVICE_BY_REQUEST = { pest: 'pest_control', oneTimePest: 'one_time_pest', lawn: 'lawn_care', mosquito: 'mosquito', oneTimeMosquito: 'mosquito', treeShrub: 'tree_shrub', rodentBait: 'rodent_bait', termite: 'termite_bait', pestInitialRoach: 'pest_initial_roach' };
function engineIdentityForCatalogKey(serviceKey, engineKeys = []) {
  if (!serviceKey) return null;
  const { PUBLIC_QUOTE_REQUESTS, REQUEST_CADENCE } = require('./public-services-menu');
  const [family, options] = Object.entries(PUBLIC_QUOTE_REQUESTS[serviceKey] || {})[0] || [];
  const service = ENGINE_SERVICE_BY_REQUEST[family] || null;
  const services = [...new Set([service, ...(Array.isArray(engineKeys) ? engineKeys : [])].filter((k) => typeof k === 'string' && k.trim()).map((k) => k.trim().toLowerCase()))];
  if (!services.length) return null;
  const program = (service && (options?.tier || options?.frequency)) || null;
  const cadence = service ? REQUEST_CADENCE[family] : null;
  const visits = Array.isArray(cadence) ? cadence[0] : (program && cadence?.[program]?.[0]) || null;
  return { services, program, visits };
}
const SPECIALTY_FAMILIES = new Set(['flea', 'stinging', 'bed_bug']);
function specialtyFamilyOf(text) {
  const { familiesIn } = require('../utils/lead-service-interest');
  const keys = [...new Set(familiesIn(String(text || '')).map((f) => f.key))].filter((k) => SPECIALTY_FAMILIES.has(k));
  return keys.length === 1 ? keys[0] : null;
}
// A record's identity answers a requirement's: the same engine service at
// the asked cadence (visits per year, or the same program key), or the
// same specialty pest family. A record with no identity answers nothing
// here — its words still can.
function identityAnswers(requirement, identity) {
  if (!identity) return false;
  const want = requirement.identity;
  if (want && identity.engine && want.services.includes(identity.engine.service)
    && (want.visits == null || identity.engine.visits === want.visits || (want.program && identity.engine.program === want.program))) return true;
  return Boolean(requirement.family && Array.isArray(identity.families) && identity.families.includes(requirement.family));
}

// Every requirement answered by a DIFFERENT record: a caller who asked for
// a flea treatment AND a separate general-pest visit is not answered by one
// flea booking that happens to match both token lists. Backtracking over
// tiny lists (a handful of requirements, a customer's live bookings).
function coveredByDistinct(requirements, records, wordsOf, identityOf = () => null) {
  const used = new Set();
  const place = (i) => {
    if (i === requirements.length) return true;
    for (const r of records) {
      if (used.has(r) || !serviceTypeMatches(wordsOf(r), requirements[i], identityOf(r))) continue;
      used.add(r);
      if (place(i + 1)) return true;
      used.delete(r);
    }
    return false;
  };
  return requirements.length > 0 && place(0);
}

// A record answers a requirement only when EVERY token of one of its
// answers appears in the record's words (a booking's service_type plus the
// canonical category snapshot admin-schedule stamps; an estimate line's
// names and families): "Subterranean Termite" is not drywood_termite,
// "Rodent Control" is not rodent_exclusion.
// A registered identity answers before the words do (codex r37 P2).
function serviceTypeMatches(serviceText, requirement, identity = null) {
  if (identityAnswers(requirement, identity)) return true;
  const words = new Set(String(serviceText || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
  return requirement.some((tokens) => tokens.length > 0 && tokens.every((t) => words.has(t)));
}

// The ET wall clock ('YYYY-MM-DDTHH:MM') the call CONFIRMED, from the
// card's snapshot — null when the snapshot carries no clock time. ONE
// reading for both the day and the hour, and the same one the processor
// books scheduled_date / window_start from (v2IsoToEtWallClock: an ET
// offset is the agreed wall clock verbatim even when the seasonal offset is
// wrong, any other encoding is an instant rendered in ET) — rendering the
// day as an instant instead would compare a different calendar day than
// the booking path wrote near midnight.
function confirmedWall(item) {
  const raw = parseMaybeJson(item.payload)?.scheduling_window?.confirmed_start_at;
  if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(raw)) return null;
  const { v2IsoToEtWallClock } = require('./call-recording-processor');
  return v2IsoToEtWallClock(raw) || null;
}
const confirmedWallClock = (item) => confirmedWall(item)?.slice(11, 16) || null;

// The part of day a booking lands in, from its window_start or its legacy
// time_window band — the bands route-reorder and the IB booking tool
// already define (morning 08:00–12:00, afternoon 12:00–17:00, evening
// after), each legacy band read at its start. Null when the row carries no
// clock at all.
const LEGACY_BAND_START = { morning: '08:00', afternoon: '12:00', evening: '17:00' };
function bookingPartOfDay(visit) {
  const band = String(visit.time_window || '').trim().toLowerCase();
  const start = visit.window_start ? String(visit.window_start).slice(0, 5) : LEGACY_BAND_START[band] || null;
  if (!start || !/^\d{2}:\d{2}$/.test(start)) return null;
  const hour = Number(start.slice(0, 2));
  return hour < 12 ? 'morning' : hour < 17 ? 'afternoon' : 'evening';
}

// Does the booking honor the time of day the card snapshotted? A morning /
// afternoon / evening preference is part of the ask: a Tuesday-afternoon
// booking does not answer "Tuesday morning". 'any' / 'unspecified' /
// null bind nothing. A row with no clock cannot prove the preference.
const TIME_OF_DAY_BANDS = new Set(['morning', 'afternoon', 'evening']);
function timeOfDayMatches(item, visit) {
  const pref = parseMaybeJson(item.payload)?.scheduling_window?.preferred_time_of_day;
  if (!TIME_OF_DAY_BANDS.has(pref)) return true;
  return bookingPartOfDay(visit) === pref;
}

// What answers each snapshotted service intent — ONE table for the booking
// arm (a scheduled_services row) and the estimate arm (a priced line): the
// cadences the record may carry, whether it must be an inspection, and
// whether a booking can answer it at all. A recurring-plan ask is answered
// only by a recurring series (a one-time visit in the same category is not
// the plan the caller asked for); an explicit one-time ask and a follow-up
// on existing service only by a single visit or a one-time line (a series
// booked instead is not that ask); an active infestation by either; an
// inspection ask only by an inspection — a termite TREATMENT booking or
// quote is not the termite inspection the caller asked for, and an
// inspection answers no treatment ask (codex r24 P1); a quote-only ask by a
// delivered quote of either subtype — the category / specific-service
// tokens say what was quoted, and a WDO-inspection quote must close the
// WDO quote promise (codex r28 P2) — and never by a booking. A complaint, a callback or a
// cancellation is not an ask a booking or a quote answers, and a snapshot
// without an intent binds nothing: both fail closed.
const INTENT_RULES = {
  recurring_membership_inquiry: { recurring: true, oneTime: false, inspection: false, booking: true },
  preventative_one_time: { recurring: false, oneTime: true, inspection: false, booking: true },
  active_infestation_treatment: { recurring: true, oneTime: true, inspection: false, booking: true },
  follow_up_existing_service: { recurring: false, oneTime: true, inspection: false, booking: true },
  inspection_only: { recurring: true, oneTime: true, inspection: true, booking: true },
  quote_only: { recurring: true, oneTime: true, inspection: null, booking: false },
};
const intentRule = (item) => INTENT_RULES[requestAsk(item)?.requested_service_intent] || null;
// An inspection is a record that says so — or the catalog's own
// consultation: the call pipeline books an uncertain "come look / diagnose"
// ask as "Waves Assessment" (service_key lawn_inspection), and that
// structured identity answers an inspection ask the way the word does; a
// treatment row carries neither (codex r35 P2). Read as words, so the
// lawn_inspection key is one.
const isInspection = (words) => tokensOf(words, new Set()).some((w) => INSPECTION_WORDS.includes(w));
// A record — a booking's service words and cadence, or an estimate line —
// answers the intent when it carries a cadence the rule allows and is an
// inspection exactly when the rule wants one (null: either).
function intentAnswered(rule, { recurring, oneTime, words }) {
  return Boolean(rule) && ((recurring && rule.recurring) || (oneTime && rule.oneTime))
    && (rule.inspection === null || isInspection(words) === rule.inspection);
}
function cadenceMatches(item, visit) {
  const rule = intentRule(item);
  if (!rule || !rule.booking) return false;
  const recurring = visit.is_recurring === true;
  return intentAnswered(rule, { recurring, oneTime: !recurring, words: `${visit.service_type || ''} ${visit.service_category_snapshot || ''}` });
}

// The calendar days (ET, YYYY-MM-DD) the caller asked for, from the card's
// scheduling payload. Inclusive; a single requested date is a one-day window.
// A confirmed start pins BOTH bounds to the day of the confirmed wall clock
// above — a residual requested range beside it ("Tuesday to Thursday, then
// confirmed Tuesday at 10") is not the ask any more, and a Thursday booking
// must not close a Tuesday confirmation (codex r21 P1). Only the requested
// range is read as instants.
function requestedWindow(item) {
  const payload = parseMaybeJson(item.payload);
  const w = payload?.scheduling_window || {};
  const wall = confirmedWall(item);
  if (wall) return { start: wall.slice(0, 10), end: wall.slice(0, 10) };
  const startRaw = w.requested_date_range_start;
  if (!startRaw || !toDate(startRaw)) return null;
  const start = etCalendarDayOf(startRaw);
  const end = w.requested_date_range_end && toDate(w.requested_date_range_end) ? etCalendarDayOf(w.requested_date_range_end) : start;
  return end >= start ? { start, end } : { start: end, end: start };
}

// The ET days the caller excluded from the requested range, as snapshotted
// at filing. A booking on one of them is not the appointment asked for.
function blackoutDays(item) {
  const raw = parseMaybeJson(item.payload)?.scheduling_window?.blackout_dates;
  return new Set((Array.isArray(raw) ? raw : []).filter((d) => toDate(d)).map((d) => etCalendarDayOf(d)));
}

function phoneDigits(value) {
  const digits = String(value || '').replace(/\D/g, '');
  return digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
}

function callerPhone(item) {
  return String(item.call_direction || '').startsWith('outbound') ? item.call_to_phone : item.call_from_phone;
}

// Is the caller's number on one of the account's five phone slots now?
// Mirror of the processor's caller_phone_not_on_file identity check.
function callerPhoneOnFile(item) {
  const ani = phoneDigits(callerPhone(item));
  if (!ani) return false;
  return [
    item.customer_phone, item.customer_service_contact_phone,
    item.customer_service_contact2_phone, item.customer_service_contact3_phone,
    item.customer_secondary_phone,
  ].some((slot) => phoneDigits(slot) === ani);
}

// The address THIS card is about: the release target the processor
// snapshotted onto the card at filing time (payload.email_release_target).
// Never the card's email_candidates (alternative spellings awaiting the
// read-back — one may be another customer's real address), never the hold's
// held_email (mutable: fanout retargets it when the customer's email
// changes), never the call's rolling extraction columns. A card filed
// without a target (the dictation demoted every reading, or it predates
// the snapshot) has no evidence and waits for a human.
function capturedEmails(item) {
  const payload = parseMaybeJson(item.payload);
  const e = String(payload?.email_release_target || '').trim().toLowerCase();
  return e ? [e] : [];
}

function ageDays(createdAt, now) {
  const created = createdAt ? new Date(createdAt) : null;
  if (!created || Number.isNaN(created.getTime())) return 0;
  return (now.getTime() - created.getTime()) / (24 * 3600 * 1000);
}

// Did THIS call supply new address evidence (heard address, recovery
// candidates)? The routing guard (call-triage-flags.js fail-open recovery)
// only falls back to the on-file address when the call carried no new
// address — mirror that: a card holding a NEW address for validation must
// not be resolved just because the customer's unrelated primary address
// exists. Base-payload cards ({flag, confidence, scheduling_status}) carry
// no such evidence and stay moot-eligible.
function hasNewAddressEvidence(payloadRaw) {
  let payload = payloadRaw;
  if (!payload) return false;
  if (typeof payload === 'string') {
    try {
      payload = JSON.parse(payload);
    } catch {
      return true; // unparseable → fail closed, keep the card
    }
  }
  const snap = payload.heard_address;
  return Boolean(
    payload.address_as_heard
    || (Array.isArray(payload.address_candidates) && payload.address_candidates.length)
    || payload.address_recovered
    // The filing-time snapshot of the address the call named is new
    // evidence in its own right — a later reprocess clearing the rolling
    // extraction must not make the card moot against the on-file address.
    || (snap && typeof snap === 'object' && Object.values(snap).some((v) => String(v ?? '').trim() !== '')),
  );
}

// Did the CALL's own extractions supply a service address? The blocking-loop
// insert sites create address cards with BASE payloads (no address fields),
// so the payload check above cannot see the held-for-validation case there —
// the authoritative signals are the stored extractions. BOTH are checked:
// the V1↔V2 bridge deliberately opens a blocking address_unverified card
// when V2 heard no address but V1 captured one, so V2 alone would wrongly
// prove "no address supplied" exactly there. Fail closed: a missing V2 or
// an unparseable extraction keeps the card (we cannot prove the call
// supplied nothing).
function callSuppliedAddress(v2Raw, v1Raw) {
  let v2 = v2Raw;
  if (!v2) return true;
  if (typeof v2 === 'string') {
    try {
      v2 = JSON.parse(v2);
    } catch {
      return true;
    }
  }
  // Full component set of the routing guard — partial evidence (a unit /
  // street_line_2 or a subdivision alone) is still NEW location evidence
  // that holds the card for review.
  const addr = v2?.property?.service_address || {};
  if (String(addr.raw_text || '').trim()
      || String(addr.street_line_1 || '').trim()
      || String(addr.street_line_2 || '').trim()
      || String(addr.city || '').trim()
      || String(addr.postal_code || '').trim()
      || String(addr.subdivision_or_community || '').trim()) {
    return true;
  }
  // V1 (legacy flat shape): a null V1 means no legacy evidence to consult;
  // an unparseable one fails closed.
  let v1 = v1Raw;
  if (v1 == null) return false;
  if (typeof v1 === 'string') {
    try {
      v1 = JSON.parse(v1);
    } catch {
      return true;
    }
  }
  return Boolean(
    String(v1?.address_line1 || '').trim()
    // A unit alone ("it's Unit B at the same street") is new partial
    // address evidence — the routing demotion treats address_line2 as such.
    || String(v1?.address_line2 || '').trim()
    || String(v1?.city || '').trim()
    || String(v1?.zip || '').trim(),
  );
}

// Does the caller's heard FIRST name agree with the linked customer record?
// The phone matcher deliberately falls back to the sole phone owner even
// when name matching fails — a spouse or new phone owner can be linked to
// an account whose surname is not theirs, and that surname must not moot
// the caller's own full-name task. Fail closed: no heard first name or an
// unparseable extraction keeps the card.
function callerMatchesCustomerFirstName(item) {
  const onFile = String(item.customer_first_name || '').trim().toLowerCase();
  if (!onFile) return false;
  const names = heardNames(item);
  return Boolean(names) && names.first.length > 0 && names.first.includes(onFile);
}

// Was the customer record created BEFORE this call? If the record was born
// from (or after) the call, its on-file address most plausibly came from
// this very call's unvalidated extraction — resolving the card against it
// would be circular. Fail closed on missing timestamps.
function customerPredatesCall(item) {
  const cust = item.customer_created_at ? new Date(item.customer_created_at) : null;
  const call = item.call_created_at ? new Date(item.call_created_at) : null;
  if (!cust || !call || Number.isNaN(cust.getTime()) || Number.isNaN(call.getTime())) return false;
  return cust < call;
}

// Did this call CONFIRM an appointment that never became a booking? With
// GATE_CALL_FAIL_OPEN_BOOKING off, a confirmed call from an existing
// customer can be held solely on its address card — that card is then the
// ONLY visible trace of the lost booking, and resolving it as "address
// moot" would hide a confirmed-but-unbooked appointment. Confirmed by the
// card's filing-time status OR the call's rolling extraction (a reprocess
// may have rewritten either reading of the same call), and booked ONLY by
// the booking arm's `booking_after_card` — a live row answering the card's
// snapshotted ask (service, address, day, hour) — never any live row that
// points at the call: a force-reprocess that minted a booking for a
// different ask would otherwise release this guard and close the original
// ask's only trace before the booking arm ever judged it (codex r27 P1).
// The arm is gated, so with the evidence gate off a confirmed call's
// address card stays held. Fail closed on an unparseable extraction.
function callConfirmedUnbooked(item, ev) {
  let v2 = item.call_extraction;
  if (typeof v2 === 'string') {
    try {
      v2 = JSON.parse(v2);
    } catch {
      return true;
    }
  }
  if (cardSchedulingStatus(item) !== 'confirmed' && v2?.scheduling?.status !== 'confirmed') return false;
  return !(ev && ev.booking_after_card);
}

// The CARD's answer to the same question, for the evidence arms: its
// filing-time scheduling status (scheduling_window.status when the card
// carries the window, else the base payload's scheduling_status every card
// records) — never the rolling extraction a force-reprocess rewrites from
// confirmed to requested. A confirmed call counts as booked ONLY when the
// booking arm found a live booking answering the card's snapshotted ask
// (service, address, days — `booking_after_card`), not any row that
// happens to point at the call: a skipped visit or a reprocessed booking
// for another service is not the appointment the caller confirmed. A card
// with no status at all cannot prove the appointment was not confirmed
// and fails closed.
function cardSchedulingStatus(item) {
  const payload = parseMaybeJson(item.payload);
  const window = payload?.scheduling_window;
  if (window && typeof window === 'object' && window.status !== undefined) return window.status;
  return payload?.scheduling_status;
}
function cardConfirmedUnbooked(item, ev) {
  const status = cardSchedulingStatus(item);
  if (status === undefined) return true;
  if (status !== 'confirmed') return false;
  return !(ev && ev.booking_after_card);
}

// Does the customer's current surname match what THIS call's extractions
// heard? backfillCustomerFromAppointmentContact writes last_name onto even
// PRE-EXISTING customers from the call's merged extraction (a V1-only
// surname survives the merge while V2 emits missing_last_name) — a matching
// surname is therefore not independent evidence. Fail closed on an
// unparseable extraction.
// The names THIS card heard, snapshotted at filing: payload.heard_name
// (the V2 caller, call-routing-gates) and payload.heard_name_v1 (the merged
// V1 extraction the processor passes — the one the surname backfill writes
// from). Never the call's rolling extraction columns: a force-reprocess
// rewrites those while the open card keeps its original ask, and a
// surname the rewrite dropped would then read as independent evidence
// (codex r18 P1). Null when the card predates the snapshot.
function heardNames(item) {
  const payload = parseMaybeJson(item.payload);
  // The merged V1 names are the ones the surname backfill writes from: a
  // card carrying only the V2 caller (filed by an insert site that passed
  // no V1 snapshot) cannot separate a backfilled surname from an
  // independent one — fail closed, as a pre-snapshot card does (codex r19
  // P1).
  const v1 = payload?.heard_name_v1;
  if (!v1 || typeof v1 !== 'object') return null;
  const snaps = [payload?.heard_name, v1].filter((s) => s && typeof s === 'object');
  const pick = (key) => snaps.map((s) => String(s[key] || '').trim().toLowerCase()).filter(Boolean);
  return { first: pick('first_name'), last: pick('last_name') };
}

function surnameCameFromCall(item) {
  const onFile = String(item.customer_last_name || '').trim().toLowerCase();
  if (!onFile) return false;
  const names = heardNames(item);
  // No filing-time names (a pre-snapshot card): not independent evidence.
  if (!names) return true;
  return names.last.includes(onFile);
}

// A customer whose record is independent evidence for a moot rule: not
// soft-deleted, in a trusted pipeline stage, and older than the call (a
// customer created FROM this call cannot moot its own cards).
function trustedPreexistingCustomer(item) {
  return !item.customer_deleted_at
    && TRUSTED_CUSTOMER_STAGES.has(String(item.customer_pipeline_stage || '').trim().toLowerCase())
    && customerPredatesCall(item);
}
const filled = (v) => String(v || '').trim() !== '';

// email_bounce_reverify: answered once the card's own customer (still the
// call's customer, live) holds a valid primary email and no mail field on
// the record is an address the card says bounced (bouncedEmailReplaced, the
// rule the bounce alert closes on too). A card still analyzing is never
// judged: the re-listen's final write reopens a card closed mid-analysis.
function bounceCardAnswered(item) {
  const p = parseMaybeJson(item.payload) || {};
  if (p.analyzing || !p.customer_id || item.customer_deleted_at) return false;
  if (String(p.customer_id) !== String(item.call_customer_id || '')) return false;
  return require('../utils/email-equivalence').bouncedEmailReplaced({
    replacement: item.customer_email,
    onFile: [item.customer_service_contact_email, item.customer_service_contact2_email,
      item.customer_service_contact3_email, item.customer_billing_email],
    bounced: [p.bounced_email, ...(Array.isArray(p.additional_bounced_emails) ? p.additional_bounced_emails : [])],
  });
}
// The record now names the SAME premise the caller stated on a
// house-number-conflict card: same street key (house + street name, unit
// and suffix spelling aside) and, where both sides carry one, the same ZIP.
// Leading digits alone would let '120 Unrelated Ave' close a card about
// '120 Example St' (pre-push audit P1).
// The card is settled only for the customer it was FILED against: after
// a relink the newly linked customer's columns say nothing about the
// original dispute — the human path refuses until a reprocess refreshes
// the card, and the sweep must not settle it either (codex r27 + r28 P1).
function disputeBoundToCallCustomer(item) {
  const payload = parseMaybeJson(item.payload);
  if (!payload?.dispute_customer_id || item.call_customer_id === undefined) return true;
  return String(payload.dispute_customer_id) === String(item.call_customer_id || '');
}
function recordCarriesStatedStreet(item) {
  const payload = parseMaybeJson(item.payload);
  if (!disputeBoundToCallCustomer(item)) return false;
  // The detector's own street key, so N / North and St / Street resolve
  // exactly as they were detected (codex #4666 P2).
  // …including the suffix-less equivalence the detector applies ("1250
  // Main" answers a card about "1250 Main St").
  const { sameHouseNumberStreet } = require('./call-triage-flags');
  if (!sameHouseNumberStreet(payload?.stated_street, item.customer_address_line1)) return false;
  // A stated unit must be on the record too: the validated DOOR is the
  // premise, not the building (codex r12 P1).
  if (String(payload?.stated_unit || '').trim()) {
    const recordUnit = unitOf(item.customer_address_line1, item.customer_address_line2);
    if (!recordUnit || recordUnit !== unitOf(payload.stated_street, payload.stated_unit)) return false;
  }
  // The stated locality must hold on the record too (same helper the
  // address-moot rules use): a ZIP or city the caller gave that the record
  // now lacks or contradicts is not the same premise (pre-push audit P1).
  // Postal-city aliases (Lakewood Ranch / Bradenton share a ZIP): agreeing
  // ZIPs settle the locality on their own, the same ZIP-wins rule the
  // detector applies at filing (codex r33 P2).
  return localityAgreesZipWins(
    { city: item.customer_city, zip: item.customer_zip },
    { city: payload?.stated_city, zip: payload?.stated_zip },
  );
}

// The rules, in precedence order — ONE table (codex r28 P2). `when` reads
// the joined card row, its evidence flags (`ev`, null while the evidence
// gate is off — every evidence rule requires it) and the sweep clock.
// Order matters: moot-condition resolves outrank the evidence arms, which
// outrank age-based dismissal, so a card that is BOTH old and moot records
// the real reason it closed.
const CLASSIFY_RULES = [
  // The office called the voicemail back and reached a solicitor: every ask a
  // return call would have answered is moot. The processor closes them the
  // moment the verdict lands (closeParentOnCallbackSpam); this rule re-closes
  // what a later reprocess of the voicemail filed again. Same code set, same verdict.
  { rule: 'callback_spam', action: 'resolve',
    when: (item, ev) => ev?.callback_spam === true && require('./call-triage-flags').CALLBACK_SPAM_MOOT_CODES.has(item.reason_code) },
  // Address cards are moot ONLY for a pre-existing trusted customer with a
  // full on-file address whose call supplied no address of its own
  // (payload evidence AND the call's extraction both empty) — the mirror
  // of the routing guard's on-file-address recovery condition. A call that
  // DID state an address keeps its card held for validation.
  { rule: 'address_moot', action: 'resolve',
    when: (item, ev) => ADDRESS_MOOT_CODES.has(item.reason_code)
      && trustedPreexistingCustomer(item)
      && !hasNewAddressEvidence(item.payload)
      && !callSuppliedAddress(item.call_extraction, item.call_extraction_v1)
      && !callConfirmedUnbooked(item, ev)
      && filled(item.customer_address_line1) && filled(item.customer_zip) },
  // Same provenance guards as addresses: a pre-existing customer whose
  // surname was BACKFILLED from this call's merged extraction cannot moot
  // its own identity card. Only a surname that predates the call (record
  // older than the call AND not matching what the call heard) is
  // independent evidence.
  { rule: 'name_moot', action: 'resolve',
    when: (item) => item.reason_code === 'missing_last_name'
      && trustedPreexistingCustomer(item)
      && callerMatchesCustomerFirstName(item)
      && !surnameCameFromCall(item)
      && filled(item.customer_last_name) },
  // GATE_CALL_FIRST_NAME_ADVISORY's missing_first_name card lists EVERY customer the
  // call left owing a first name (payload.customer_ids; a pre-list card's scalar
  // customer_id counts as one). Each is loaded directly — never through the call's
  // current link — and the ask is fulfilled when ALL of them are live with a nonblank
  // first name, whatever its spelling: a name that later appears on the record IS the
  // fulfilment (Customer 360's save does not bump updated_at, so no timestamp is
  // needed). An empty list, or a listed customer that is gone or still blank, keeps
  // the card.
  { rule: 'first_name_moot', action: 'resolve',
    when: (item) => item.reason_code === 'missing_first_name'
      && Number(item.owed_total) > 0
      && Number(item.owed_named) === Number(item.owed_total) },
  // A bounce card asks for a working address after its address hard-bounced
  // (see bounceCardAnswered).
  { rule: 'bounced_email_replaced', action: 'resolve',
    when: (item) => item.reason_code === 'email_bounce_reverify' && bounceCardAnswered(item) },
  // Evidence rules: each flag is true only when the proof postdates the
  // CARD — see loadEvidence for the exact predicates.
  { rule: 'quote_fulfilled', action: 'resolve', when: (item, ev) => item.reason_code === 'quote_promised' && ev?.estimate_direct === true },
  // Staff work after the card, not linked to the call — evidence arms
  // loadStaffEstimateEvidence / loadVisitEvidence. Distinct rule names keep
  // them auditable apart from the linked-proof rules above. Never for
  // caller_not_authorized, commercial, out-of-area or do-not-contact.
  { rule: 'quote_sent_to_customer', action: 'resolve',
    when: (item, ev) => item.reason_code === 'quote_promised' && ev?.estimate_sent_to_customer === true && !item.customer_deleted_at },
  { rule: 'promise_settled', action: 'resolve', when: (item, ev) => ev?.promise_settled === true },
  { rule: 'email_engaged', action: 'resolve', when: (item, ev) => item.reason_code === 'email_unverified' && ev?.email_engaged === true },
  // GATE_FIRST_TOUCH_AUTO_RELEASE: the read-back question answers itself
  // when the dictation left nothing to read back — see
  // unambiguousDictationTarget / loadUnambiguousEmailEvidence.
  { rule: require('./lead-first-touch-resume').FIRST_TOUCH_AUTO_RELEASE_RULE, action: 'resolve', when: (item, ev) => item.reason_code === 'email_unverified' && ev?.email_unambiguous === true },
  // Clearing the authorization question must not make a confirmed-but-
  // unbooked call (the routing block kept its appointment from being
  // created, and no not_confirmed sibling exists) read as fully resolved
  // — the promised appointment is still owed.
  { rule: 'caller_phone_added', action: 'resolve',
    when: (item, ev) => item.reason_code === 'caller_not_authorized' && ev?.caller_phone_added === true
      && callerPhoneOnFile(item) && !cardConfirmedUnbooked(item, ev) },
  { rule: 'booking_created', action: 'resolve', when: (item, ev) => item.reason_code === 'not_confirmed' && ev?.booking_after_card === true },
  { rule: 'staff_booked_after_card', action: 'resolve',
    when: (item, ev) => item.reason_code === 'not_confirmed' && ev?.staff_booked_after_card === true && !item.customer_deleted_at },
  // A confirmed call held solely on its address card has no not_confirmed
  // sibling: an unrelated recurring visit completing at the address must
  // not close the call's only trace while the confirmed appointment was
  // never created.
  { rule: 'visit_completed_at_address', action: 'resolve',
    when: (item, ev) => ADDRESS_MOOT_CODES.has(item.reason_code) && ev?.visit_completed_at_address === true
      && !item.customer_deleted_at && heardAddressMatchesOnFile(item) && !cardConfirmedUnbooked(item, ev) },
  // A person booked the account's only address after the card. Same
  // provenance guards as the completed-visit rule: the call must have
  // named no address, named the one on file, or restated only the matching
  // single-property locality/landmark, and a confirmed call still needs a
  // booking matching its ask.
  { rule: 'staff_booked_at_account_address', action: 'resolve',
    when: (item, ev) => ADDRESS_MOOT_CODES.has(item.reason_code) && ev?.staff_booked_at_account_address === true
      && !item.customer_deleted_at && !cardConfirmedUnbooked(item, ev)
      && (heardAddressMatchesOnFile(item)
        || heardLocalityRestatesOnFile(item, { singleProperty: true })
        || (!hasNewAddressEvidence(item.payload) && !callSuppliedAddress(item.call_extraction, item.call_extraction_v1))) },
  // The house-number disagreement answers itself when the record's street
  // now carries the number the caller stated (an operator or the correction
  // lane adopted it). Any other edit keeps the ask — the office still has
  // to pick a number. Never aged out: it gates an estimate send.
  // A confirmed call held on this card has no other scheduling card (the
  // hold suppresses the skipped-booking fallback), so the corrected record
  // settles the address but not the still-unbooked appointment — the
  // confirmed-unbooked guard keeps the card until a booking lands
  // (pre-push audit P1).
  { rule: 'house_number_adopted', action: 'resolve',
    when: (item, ev) => item.reason_code === 'on_file_house_number_conflict'
      && !item.customer_deleted_at
      // Settled only for the customer the card was FILED against, on BOTH
      // branches — the durable cleared marker must not bypass the identity
      // check after a relink (codex r28 P1).
      && disputeBoundToCallCustomer(item)
      // …or the processor cleared the disagreement durably (the record's
      // own number validated on a later pass) and the card stands only for
      // its scheduling ask (codex r23 P1).
      && (recordCarriesStatedStreet(item) || !!parseMaybeJson(item.payload)?.address_dispute_cleared_at)
      && !cardConfirmedUnbooked(item, ev)
      // A card that also records a PROMISED follow-up (visit 2 the hold
      // kept from booking) is settled by staff: booking evidence for the
      // primary says nothing about visit 2 (local audit P1 after r20).
      && !parseMaybeJson(item.payload)?.follow_up_plan
      // …and one that records a RETAINED same-call visit still carrying the
      // disputed number: another booking covering the ask says nothing
      // about that visit's address — staff settle it (codex r38 P1).
      && !parseMaybeJson(item.payload)?.retained_service_id },
  // The overlap / out-of-hours note is about ONE visit's slot. Once that visit
  // is done, or its day is behind us, nobody can act on it (2026-10-19 audit:
  // four of these stayed open on completed visits). Evidence arm
  // loadSlotNoteVisitEvidence proves the visit is the call's own and done.
  { rule: 'visit_passed', action: 'resolve',
    when: (item, ev) => BOOKING_SLOT_NOTE_CODES.has(item.reason_code) && ev?.slot_note_visit_done === true },
  // The customer left after the card (owner 2026-12-28). Quote and visit asks only: a complaint, a bill, a
  // cancellation or an authorization card still needs a person.
  { rule: 'customer_left', action: 'resolve',
    when: (item) => LEFT_MOOT_CODES.has(item.reason_code) && !item.customer_deleted_at && item.customer_pipeline_stage === 'churned'
      && !!churnedAfter({ pipeline_stage: 'churned', churned_at: item.customer_churned_at, pipeline_stage_changed_at: item.customer_stage_changed_at }, cardBoundary(item)) },
  { rule: 'spam_aged', action: 'dismiss', when: (item, ev, now) => item.reason_code === 'spam_or_wrong_number' && ageDays(item.created_at, now) >= SPAM_AGE_DAYS },
  { rule: 'advisory_aged', action: 'dismiss',
    when: (item, ev, now) => ADVISORY_AGE_CODES.has(item.reason_code) && item.severity === 'advisory' && ageDays(item.created_at, now) >= ADVISORY_AGE_DAYS },
  // LAST: every moot / evidence / age rule above still wins for the same card.
  // Any severity; both clocks must be old (a card a person or a recurrence
  // touched restarts it). A missing updated_at reads as age 0: fail closed.
  { rule: QUIET_AGED_RULE, action: 'dismiss',
    when: (item, ev, now) => (QUIET_AGE_CODES.has(item.reason_code)
      || (item.reason_code === 'commercial_requires_quote' && item.severity === 'advisory'))
      && ageDays(item.created_at, now) >= QUIET_AGE_DAYS && ageDays(item.updated_at, now) >= QUIET_AGE_DAYS },
];

// The only rules that may close a card whose call heard a street that is none of the customer's homes: the caller was a
// solicitor, or the record was corrected to the stated number.
const MISMATCH_SAFE_RULES = new Set(['callback_spam', 'house_number_adopted']);

// Pure classifier, exported for tests. `item` is a triage_items row joined
// with its call's customer fields; `ctx.evidence` is the per-item proof map
// loadEvidence() built (empty when GATE_TRIAGE_AUTO_RESOLVE_EVIDENCE is
// off). Returns { action: 'resolve'|'dismiss', rule } or null (untouched).
function classifyTriageItem(item, ctx, { now = new Date() } = {}) {
  if (item.status !== 'open') return null;
  if (item.payload?.reschedule_link_promise) return null;
  // A reviewed request needs a scheduling outcome, including during gate rollback.
  if (item.payload?.reschedule_proposal || item.payload?.cancel_proposal) return null;
  const ev = (ctx.evidence instanceof Map && ctx.evidence.get(item.id)) || null;
  // A real address mismatch (owner 2026-12-24, an exception to quiet_aged): age, a booking or a finished visit never
  // closes it. house_number_adopted stands: there the record already carries the street the caller stated.
  const rules = ev?.address_mismatch ? CLASSIFY_RULES.filter(({ rule }) => MISMATCH_SAFE_RULES.has(rule)) : CLASSIFY_RULES;
  const hit = rules.find(({ when }) => when(item, ev, now));
  return hit ? { action: hit.action, rule: hit.rule } : null;
}

async function runTriageAutoResolve({ now = new Date() } = {}) {
  const { isEnabled } = require('../config/feature-gates');
  const { runExclusive } = require('../utils/cron-lock');
  if (!isEnabled('triageAutoResolve')) {
    // With the master gate off, the sweep still re-closes the moot cards a
    // reprocess filed again after a standing callback-spam verdict, that rule only.
    return runExclusive('triage-auto-resolve', () => sweep({ now, only: 'callback_spam' }));
  }
  return runExclusive('triage-auto-resolve', async () => {
    // Owner 2026-12-19: expire unapplied spoken call-field suggestions after 14 days
    // during the nightly triage sweep (never auto-applies spoken fields to customers).
    try {
      const { expireStaleCandidates } = require('./call-field-candidates');
      const { expired } = await expireStaleCandidates({ now });
      if (expired > 0) logger.info(`[triage-sweep] expired ${expired} stale customer_field_candidates (>14d)`);
    } catch (err) {
      logger.warn(`[triage-sweep] stale customer_field_candidates expiry skipped: ${err.message}`);
    }
    return sweep({ now });
  });
}

// Non-claimant resolution rules safe to evaluate over a scoped subset of sibling
// call_log IDs (never runs quote_promised/not_confirmed claimant/contest rules on a
// partial customer slice, and never runs quiet_aged/advisory age-outs on fresh calls).
const EPISODE_SAFE_SWEEP_RULES = Object.freeze(new Set([
  'address_moot',
  'staff_booked_at_account_address',
  'visit_completed_at_address',
  'house_number_adopted',
  'name_moot',
  'first_name_moot',
]));

async function reconcileSiblingCallsNow({ callIds = [], now = new Date() } = {}) {
  const ids = [...new Set((Array.isArray(callIds) ? callIds : []).filter(Boolean))];
  if (!ids.length) return { skipped: true, reason: 'no_calls', applied: 0 };
  const { isEnabled } = require('../config/feature-gates');
  if (!isEnabled('triageAutoResolve')) return { skipped: true, reason: 'gated_off', applied: 0 };
  return sweep({ now, callIds: ids, allowedRules: EPISODE_SAFE_SWEEP_RULES });
}

// The joined evidence rows the classifier consumes. OPEN only —
// in_progress is human-claimed and must never be swept. With `itemIds`,
// reloads exactly those cards (still open-only) — used for the locked
// revalidation pass. With `callIds`, scopes the initial scan to those calls.
function loadCandidateItems(conn, itemIds = null, callIds = null) {
  const q = conn('triage_items as t')
    .leftJoin('call_log as cl', 'cl.id', 't.call_log_id')
    .leftJoin('customers as c', 'c.id', 'cl.customer_id')
    // The customers a missing_first_name card is owed on (payload.customer_ids, or the scalar
    // customer_id of a pre-list card), each read directly: how many, and how many are
    // fulfilled (live with a nonblank first name, following an active merge to its survivor —
    // the shared owedCustomerNamedSql). A listed id whose row is gone counts as owed, not named.
    .joinRaw(`left join lateral (
      select count(*) as owed_total,
        count(*) filter (where ${require('../utils/missing-first-name-card').owedCustomerNamedSql('ids.id')}) as owed_named
      from jsonb_array_elements_text(
        case when jsonb_typeof(t.payload->'customer_ids') = 'array' then t.payload->'customer_ids'
             when t.payload->>'customer_id' is not null then jsonb_build_array(t.payload->>'customer_id')
             else '[]'::jsonb end) as ids(id)
      where t.reason_code = 'missing_first_name'
    ) fnc on true`)
    .where('t.status', 'open')
    .select(
      't.id', 't.call_log_id', 't.reason_code', 't.status', 't.severity',
      't.created_at', 't.updated_at', 't.payload',
      'cl.created_at as call_created_at',
      'cl.ai_extraction_enriched as call_extraction',
      'cl.ai_extraction as call_extraction_v1',
      'cl.ai_validation as call_ai_validation',
      // Evidence-rule inputs: the call's identity for the estimate linkage
      // (call-commitments' resolveFulfillment reads these) and the caller's
      // number for the phone-slot check.
      'cl.customer_id as call_customer_id',
      'cl.direction as call_direction',
      'cl.from_phone as call_from_phone',
      'cl.to_phone as call_to_phone',
      'cl.duration_seconds as call_duration_seconds',
      'cl.bridged_at as call_bridged_at',
      'cl.twilio_call_sid as call_twilio_call_sid',
      'cl.metadata as call_metadata',
      'fnc.owed_total',
      'fnc.owed_named',
      'c.created_at as customer_created_at',
      'c.deleted_at as customer_deleted_at',
      'c.pipeline_stage as customer_pipeline_stage',
      'c.churned_at as customer_churned_at',
      'c.pipeline_stage_changed_at as customer_stage_changed_at',
      'c.address_line1 as customer_address_line1',
      'c.address_line2 as customer_address_line2',
      'c.zip as customer_zip',
      'c.city as customer_city',
      'c.first_name as customer_first_name',
      'c.last_name as customer_last_name',
      // The bounce card's rule: the primary address and every other mail
      // field on the record (bounceCardAnswered).
      'c.email as customer_email',
      'c.service_contact_email as customer_service_contact_email',
      'c.service_contact2_email as customer_service_contact2_email',
      'c.service_contact3_email as customer_service_contact3_email',
      conn.raw('(SELECT np.billing_email FROM notification_prefs np WHERE np.customer_id = c.id LIMIT 1) as customer_billing_email'),
      'c.phone as customer_phone',
      'c.service_contact_phone as customer_service_contact_phone',
      'c.service_contact2_phone as customer_service_contact2_phone',
      'c.service_contact3_phone as customer_service_contact3_phone',
      'c.secondary_phone as customer_secondary_phone',
    );
  if (itemIds) q.whereIn('t.id', itemIds);
  if (callIds) q.whereIn('t.call_log_id', callIds);
  return q;
}

// Time-sanity notes the booking pass files on the visit it just created
// (call-recording-processor: an overlap with another visit, or a visit that
// starts or runs past close, or one that adds a long drive). Advisory; they describe one visit's slot.
const BOOKING_SLOT_NOTE_CODES = new Set(['booking_time_conflict', 'booking_out_of_hours', 'booking_long_drive']);

// What a customer who left no longer needs (customer_left).
const LEFT_MOOT_CODES = new Set(['quote_promised', 'not_confirmed', ...BOOKING_SLOT_NOTE_CODES]);

const EVIDENCE_CODES = new Set([
  'quote_promised', 'email_unverified', 'caller_not_authorized', 'not_confirmed',
  ...BOOKING_SLOT_NOTE_CODES,
  ...ADDRESS_MOOT_CODES,
  // callback_spam: the asks a return call would have answered.
  ...require('./call-triage-flags').CALLBACK_SPAM_MOOT_CODES,
  // house_number_adopted needs booking_after_card for a confirmed call
  // (its booking is held on this very card).
  'on_file_house_number_conflict',
]);

// ── Evidence arms ───────────────────────────────────────────────────────
// One loader per rule; loadEvidence below runs them and hands each a
// `flag(itemId, key)` writer. Every predicate compares against the CARD's
// created_at (strict >): evidence that predates the card — including
// anything the filing pass itself wrote — never counts.

// The boundary a card's evidence must follow: the later of the card and
// its call (a card cannot predate its call, but the guard is free).
const cardBoundary = (item) => new Date(Math.max(
  toDate(item.created_at)?.getTime() || 0,
  toDate(item.call_created_at)?.getTime() || 0,
));

// quote_promised → an estimate DIRECTLY linked to this call, delivered
// after the CARD (call-commitments' batched direct routes — three queries
// for the whole backlog, each card its own boundary; association-strength
// matches — same customer, unlinked — are ignored on purpose). The proof
// must also belong to the call's CURRENT customer (or, unowned, carry the
// caller's number): a relink moves the call and its lead but not the
// estimates, and the old customer's estimate proves nothing to the new one.
// And it must COVER the card's filing-time quote_scope — the services asked
// for, at the address asked for (estimateCoversAsk): a reprocess that moved
// the service or the property, or an estimate pricing part of a multi-
// service ask, does not keep the promise this card recorded.
// callback_spam: an office callback (call_log.source admin-callback, naming
// this call in metadata.relatedCallId) that settled as spam and was dialed to
// the number this call came from. Not bounded by the card's filing time: the
// case this rule exists for is a card re-filed AFTER that callback.
async function loadCallbackSpamEvidence(conn, items, flag) {
  const { CALLBACK_SPAM_MOOT_CODES } = require('./call-triage-flags');
  const candidates = items.filter((i) => CALLBACK_SPAM_MOOT_CODES.has(i.reason_code) && String(i.call_direction || '').startsWith('inbound'));
  if (!candidates.length) return;
  const callIds = [...new Set(candidates.map((i) => String(i.call_log_id)))];
  const children = await conn('call_log')
    .where('direction', 'like', 'outbound%')
    .where({ source: 'admin-callback', processing_status: 'spam' })
    .whereNull('processing_token')
    .whereRaw("metadata->>'placed_by_role' = 'admin'")
    .whereIn(conn.raw("metadata->>'relatedCallId'"), callIds)
    // Share-locked: inside the apply transaction (the re-verify under the call
    // locks) a reprocess that would claim the callback waits for the card
    // write to commit, so a card never closes on a verdict a pass is replacing.
    .forShare()
    .select('to_phone', 'customer_id', 'created_at', conn.raw("metadata->>'relatedCallId' as parent_id"));
  if (!children.length) return;
  // The same eligibility the processor's writer applies (lockCallbackPair):
  // the parent is an inbound VOICEMAIL, and the callback went to its number
  // or its customer. A callback from the Call Log action on an answered call
  // proves nothing about that call's asks.
  // The parent is read UNLOCKED, the sweep's contract (no call_log row lock
  // after the triage rows: operator recording adoption locks call_log first,
  // then the same triage rows, and a FOR SHARE here deadlocked against it;
  // codex #6271 r36). The apply phase fences the card write instead: the
  // callback_spam UPDATE re-checks the parent's settled-voicemail state in
  // the statement itself (settledParentSql), so a claim or adoption that
  // committed since this read makes the write skip the card.
  const parents = new Map((await conn('call_log').whereIn('id', [...new Set(children.map((c) => String(c.parent_id)))])
    .select('id', 'from_phone', 'customer_id', 'call_outcome', 'answered_by', 'processing_status', 'processing_token', 'recording_sid', 'created_at', 'duration_seconds')).map((p) => [String(p.id), p]));
  const voicemail = (p) => p.call_outcome === 'voicemail' || p.answered_by === 'voicemail' || p.processing_status === 'voicemail';
  // The callback must postdate the voicemail's end (the processor's lockCallbackPair boundary).
  // ...and the parent must have ended and settled (a reported duration, no live token), as lockCallbackPair requires.
  const { isSettledParentRow } = require('./call-commitments');
  const afterEnd = (c, p) => isSettledParentRow(p)
    && new Date(c.created_at).getTime() > new Date(p.created_at).getTime() + Math.max(0, Number(p.duration_seconds) || 0) * 1000;
  const key = (v) => { const d = String(v || '').replace(/\D/g, ''); return d.length === 11 && d.startsWith('1') ? d.slice(1) : d; };
  for (const item of candidates) {
    const parent = parents.get(String(item.call_log_id));
    if (!parent || !voicemail(parent)) continue;
    // Phone evidence only (the processor's lockCallbackPair rule): a customer link can be relinked away.
    const hit = children.some((c) => String(c.parent_id) === String(item.call_log_id) && afterEnd(c, parent)
      && key(c.to_phone) && key(c.to_phone) === key(parent.from_phone));
    if (hit) flag(item.id, 'callback_spam');
  }
}

async function loadEstimateEvidence(conn, items, flag) {
  const quoteItems = items.filter((i) => i.reason_code === 'quote_promised');
  if (!quoteItems.length) return;
  const { directEstimatesSentAfter } = require('./call-commitments');
  try {
    const proofs = await directEstimatesSentAfter(conn, quoteItems.map((item) => ({
      key: item.id,
      callId: item.call_log_id,
      twilioCallSid: item.call_twilio_call_sid,
      callStartedAt: item.call_created_at,
      customerId: item.call_customer_id || null,
      phone: callerPhone(item),
      after: cardBoundary(item),
      covers: (row, siblings) => estimateCoversAsk(item, row, siblings),
    })));
    for (const item of quoteItems) {
      const proof = proofs.get(item.id);
      if (proof && strictlyAfter(proof.matched_at, item.created_at)) flag(item.id, 'estimate_direct');
    }
  } catch (err) {
    logger.warn(`[triage-sweep] estimate evidence lookup failed: ${err.message}`);
  }
}

// A quote or visit card repeats a promise of ours that Promises tracks with its own rules for what settles it. The card
// closes once its promise is settled (owner 2027-01-01). `settled` is the promise the card is about; while `blocks` is
// also open, the card stays. A promise that only ran out of days proves nothing, so its card stays too.
const CARD_PROMISES = {
  quote_promised: { settled: 'send_estimate', blocks: [] },
  not_confirmed: { settled: 'schedule_visit', blocks: ['send_appointment_confirmation'] },
};
const promiseSettled = (p) => p.status === 'fulfilled'
  || (p.status === 'dismissed' && (p.human_state === 'dismissed' || p.basis === 'customer_left_after_promise'));

async function loadPromiseEvidence(conn, items, flag) {
  const cards = items.filter((i) => CARD_PROMISES[i.reason_code]);
  if (!cards.length) return;
  try {
    const { staleAiRowSql } = require('./call-commitments');
    const promises = await conn('call_commitments as cc').whereIn('cc.call_log_id', cards.map((i) => i.call_log_id))
      .where('cc.party', 'waves').whereRaw(`NOT ${staleAiRowSql('cc')}`)
      .select('cc.call_log_id', 'cc.kind', 'cc.status', 'cc.human_state', conn.raw("cc.fulfillment ->> 'basis' AS basis"));
    for (const card of cards) {
      const { settled, blocks } = CARD_PROMISES[card.reason_code];
      const mine = promises.filter((p) => p.call_log_id === card.call_log_id && [settled, ...blocks].includes(p.kind));
      if (mine.some((p) => p.kind === settled) && mine.every(promiseSettled)) flag(card.id, 'promise_settled');
    }
  } catch (err) {
    logger.warn(`[triage-sweep] promise lookup failed: ${err.message}`);
  }
}

// The customers' OPEN or in_progress cards of one reason code, by the
// customer their call is linked to: customer id → Set of card ids. The
// staff-work rules close a card only when it is the customer's ONLY claimant
// of that evidence (one estimate or one booking cannot answer two different
// cards). Read from the table, never from the sweep's batch: the locked
// revalidation pass reloads only the cards it is about to close, and a
// human-claimed sibling is never in either. Returns null — not an empty
// map — when the lookup fails: unknown is not "no sibling", so callers fail
// closed.
async function loadCardClaimants(conn, customerIds, reasonCode, { statuses = ['open', 'in_progress'] } = {}) {
  if (!customerIds.length) return new Map();
  try {
    const rows = await conn('triage_items as t')
      .leftJoin('call_log as cl', 'cl.id', 't.call_log_id')
      .where('t.reason_code', reasonCode)
      .whereIn('t.status', statuses)
      .whereIn('cl.customer_id', customerIds)
      .select('t.id', 'cl.customer_id as call_customer_id');
    const out = new Map();
    for (const r of rows) {
      if (!r.call_customer_id) continue;
      const key = String(r.call_customer_id);
      out.set(key, (out.get(key) || new Set()).add(String(r.id)));
    }
    return out;
  } catch (err) {
    logger.warn(`[triage-sweep] ${reasonCode} claimant lookup failed: ${err.message}`);
    return null;
  }
}

// This card is the customer's one claimant: the batch cards handed in plus
// whatever the table holds, counted by id, come to exactly this card.
function soleClaimant(item, claimants, batch) {
  if (!claimants) return false;
  const ids = new Set(claimants.get(String(item.call_customer_id)) || []);
  for (const other of batch) {
    if (other.reason_code === item.reason_code && String(other.call_customer_id) === String(item.call_customer_id)) ids.add(String(other.id));
  }
  return ids.size === 1 && ids.has(String(item.id));
}

// Verified estimate email (To or CC, never fuzzy hintOnly) delivered to the
// caller's own non-shared mailbox within STAFF_WORK_MAX_AGE_DAYS — catches
// quotes emailed on a colleague's lead with this caller CC'd.
async function loadStaffCcEstimateEvidence(conn, items, flag) {
  const { estimateEmailDeliveredTo } = require('./call-commitments');
  for (const item of items) {
    const created = toDate(item.created_at);
    if (!created) continue;
    try {
      const hit = await estimateEmailDeliveredTo(conn, {
        call: { id: item.call_log_id, twilio_call_sid: item.call_twilio_call_sid, created_at: item.call_created_at },
        customerId: item.call_customer_id,
        leadIds: [],
        associated: { after: cardBoundary(item), until: new Date(created.getTime() + STAFF_WORK_MAX_AGE_DAYS * 86400000) },
      }, (row, siblings = []) => estimateCoversAsk(item, row, siblings, { sentAt: row._hit?.msg?.sent_at }), { keepEstimateData: true });
      if (hit && !hit.hintOnly && strictlyAfter(hit.at, item.created_at)
        && ageDays(item.created_at, toDate(hit.at)) <= STAFF_WORK_MAX_AGE_DAYS) {
        flag(item.id, 'estimate_sent_to_customer');
      }
    } catch (err) {
      logger.warn(`[triage-sweep] staff cc estimate lookup failed: ${err.message}`);
    }
  }
}

// quote_promised → an estimate to the call's CURRENT customer (linked or not)
// OR a verified To/CC estimate email delivered to the caller's mailbox within
// STAFF_WORK_MAX_AGE_DAYS that COVERS the card's quote_scope (estimateCoversAsk).
// Multiple open chase cards for the same quote are each judged individually on
// scope + post-card timing; any human-claimed (in_progress) sibling still holds
// the customer's quote cards back for that human.
async function loadStaffEstimateEvidence(conn, items, flag) {
  const quoteItems = items.filter((i) => i.reason_code === 'quote_promised' && i.call_customer_id);
  if (!quoteItems.length) return;
  const inProgress = await loadCardClaimants(conn, [...new Set(quoteItems.map((i) => i.call_customer_id))], 'quote_promised', { statuses: ['in_progress'] });
  if (!inProgress) return;
  const eligible = quoteItems.filter((item) => !(inProgress.get(String(item.call_customer_id))?.size));
  if (!eligible.length) return;
  const { directEstimatesSentAfter } = require('./call-commitments');
  const matched = new Set();
  try {
    const proofs = await directEstimatesSentAfter(conn, eligible.map((item) => ({
      key: item.id,
      callId: item.call_log_id,
      twilioCallSid: null,
      customerWide: true,
      customerId: item.call_customer_id,
      phone: callerPhone(item),
      after: cardBoundary(item),
      covers: (row, siblings) => estimateCoversAsk(item, row, siblings),
    })));
    for (const item of eligible) {
      const proof = proofs.get(item.id);
      if (proof && strictlyAfter(proof.matched_at, item.created_at)
        && ageDays(item.created_at, toDate(proof.matched_at)) <= STAFF_WORK_MAX_AGE_DAYS) {
        flag(item.id, 'estimate_sent_to_customer');
        matched.add(item.id);
      }
    }
  } catch (err) {
    logger.warn(`[triage-sweep] staff estimate evidence lookup failed: ${err.message}`);
  }
  await loadStaffCcEstimateEvidence(conn, eligible.filter((item) => !matched.has(item.id)), flag);
}

// email_unverified → the card's release target ENGAGED (opened/clicked — a
// delivery alone only proves some mailbox exists) with a message SENT
// after the card (an older message opened later proves nothing about
// this call's capture), and never bounced/complained.
async function loadEmailEvidence(conn, items, flag) {
  // Bound to the CUSTOMER the call is linked to: an address can be
  // duplicated across customers (or used by a test send), and another
  // recipient's open answers nothing about this caller's read-back. A card
  // on an unlinked call has no customer to bind to and gets no evidence.
  const bound = items.filter((i) => i.reason_code === 'email_unverified' && i.call_customer_id);
  if (!bound.length) return;
  // A call an owner verdict DENIED (first_touch_holds.last_error =
  // 'email_denied_await_correction', stamped by admin-triage and cleared
  // only by an explicit approval there or the correction fanout) gets no
  // email evidence: a force-reprocess can file a fresh card on that call,
  // and engagement on the address a human already ruled wrong is not this
  // sweep's to overrule — closing the card here would strand the
  // deny-stamped hold, which the ledger sweep excludes, pending forever.
  const denied = new Set((await conn('first_touch_holds')
    .whereIn('call_log_id', [...new Set(bound.map((i) => i.call_log_id))])
    .where('last_error', 'email_denied_await_correction')
    .select('call_log_id')).map((h) => String(h.call_log_id)));
  const emailItems = bound.filter((i) => !denied.has(String(i.call_log_id)));
  const emailsByItem = new Map(emailItems.map((i) => [i.id, capturedEmails(i)]));
  const allEmails = [...new Set([...emailsByItem.values()].flat())];
  if (!allEmails.length) return;
  const rows = await conn('email_messages')
    .where('recipient_type', 'customer')
    .whereIn('recipient_id', [...new Set(emailItems.map((i) => String(i.call_customer_id)))])
    .whereRaw('LOWER(recipient_email_snapshot) IN (' + allEmails.map(() => '?').join(', ') + ')', allEmails)
    .whereNotNull('sent_at')
    .whereNull('bounced_at')
    .whereNull('complained_at')
    .whereNotIn('status', ['bounced', 'failed', 'complained', 'dropped'])
    .where(function engaged() {
      this.whereNotNull('opened_at').orWhereNotNull('clicked_at');
    })
    .orderBy('id', 'asc')
    .select('recipient_id', 'recipient_email_snapshot', 'sent_at', 'opened_at', 'clicked_at');
  for (const item of emailItems) {
    const mine = new Set(emailsByItem.get(item.id));
    const hit = rows.some((r) => String(r.recipient_id) === String(item.call_customer_id)
      && mine.has(String(r.recipient_email_snapshot || '').toLowerCase())
      && strictlyAfter(r.sent_at, item.created_at)
      && (strictlyAfter(r.opened_at, item.created_at) || strictlyAfter(r.clicked_at, item.created_at)));
    if (hit) flag(item.id, 'email_engaged');
  }
}

// email_unverified → the dictation was UNAMBIGUOUS, so there is nothing to
// read back (GATE_FIRST_TOUCH_AUTO_RELEASE; 2026-09-20 audit finding 3:
// 123 holds pending, oldest 2026-08-04, 9 released ever — every
// call-captured email waits on a read-back card nobody works, and a fresh
// lead with no other email sent can never produce the engagement evidence
// the rule above needs). Pure and exported for tests: returns the lower-
// cased release target, or null.
const FIRST_TOUCH_AUTO_RELEASE_MAX_AGE_DAYS = (() => {
  const n = Number(process.env.FIRST_TOUCH_AUTO_RELEASE_MAX_AGE_DAYS);
  return Number.isFinite(n) && n > 0 ? n : 7;
})();
const UNAMBIGUOUS_MIN_CONFIDENCE = 0.9;
const emailLc = (v) => String(v || '').trim().toLowerCase();
// A clearly spelled address files a card with NO decoder candidates (the
// decoder heard one spelling, so the card carries the release target and a
// confidence only); it qualifies on its own confidence below.
function unambiguousDictationTarget(item, { now = new Date(), maxAgeDays = FIRST_TOUCH_AUTO_RELEASE_MAX_AGE_DAYS } = {}) {
  if (item.reason_code !== 'email_unverified' || !item.call_customer_id) return null;
  // An archived customer gets no first-touch mail (codex #4622 r4 P1): the
  // candidate join carries the soft-delete stamp, and the release engine
  // re-asks this at the send.
  if (item.customer_deleted_at) return null;
  // The first touch has a shelf life: a read-back left for a week is stale
  // work for a human, never a late automatic send. Aged from the CALL as
  // well as the card (codex r1 P1): a force-reprocess of an old call mints
  // a fresh card and a fresh hold, and must not reset the shelf life of
  // the customer's actual inquiry.
  if (ageDays(item.created_at, now) > maxAgeDays) return null;
  if (item.call_created_at && ageDays(item.call_created_at, now) > maxAgeDays) return null;
  const payload = parseMaybeJson(item.payload) || {};
  // An arbiter that could not decide ("adopt_with_confirmation": the
  // digits were heard three ways; "review"; "reject") is exactly the doubt
  // a read-back exists for. Only NO arbiter (the decoders agreed and no
  // quarantine was needed) or a decisive adopt qualifies.
  const verdict = payload.arbiter?.verdict;
  if (verdict && verdict !== 'adopt') return null;
  const candidates = Array.isArray(payload.email_candidates) ? payload.email_candidates : [];
  // No candidates: the caller's spelled letters were heard once. Only for a
  // card that carries its own filing-time confidence and no V1/V2
  // disagreement; every check below still runs.
  const spelledCard = candidates.length === 0;
  if (candidates.length !== 1 && !spelledCard) return null;
  if (spelledCard && (payload.email_disagreement
    || typeof payload.confidence !== 'number'
    || !(payload.confidence >= UNAMBIGUOUS_MIN_CONFIDENCE))) return null;
  const top = spelledCard ? null : (candidates[0] || {});
  if (top && !(Number(top.confidence) >= UNAMBIGUOUS_MIN_CONFIDENCE)) return null;
  // The FILING-TIME release target is required (codex r1 P1): a card with
  // no snapshot — legacy, or a recovery marker — treats its candidates as
  // spellings awaiting read-back and fails closed, the same contract the
  // engagement arm keeps. The candidate is compared against it, never
  // substituted for it.
  const target = emailLc(payload.email_release_target);
  if (!target || !/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(target)) return null;
  if (top && emailLc(top.value) !== target) return null;
  // V1 and V2 heard the same address as the target — three-way agreement.
  const v1 = parseMaybeJson(item.call_extraction_v1) || {};
  const v2 = parseMaybeJson(item.call_extraction) || {};
  if (emailLc(v1.email) !== target || emailLc(v2.caller?.email) !== target) return null;
  // The name/email mismatch flag is its own doubt about this address.
  const flags = Array.isArray(v2.triage_flags) ? v2.triage_flags : [];
  if (flags.includes('name_email_mismatch')) return null;
  return target;
}

// Domain deliverability comes from the ONE classifier the intake arbiter
// already uses (contact-quarantine-arbiter.gatherEmailDomainEvidence: MX,
// null-MX, implicit-MX A/AAAA fallback, transient-vs-authoritative
// errors — codex r2 P1: no parallel DNS classifier). Verdicts are cached
// process-wide for a short while: the sweep runs this loader once unlocked
// and once more inside the locked revalidation pass, and a DNS wait must
// never sit on the per-call advisory locks admin triage transitions take.
// The unlocked pass fills the cache; the locked pass reads it.
const DOMAIN_CACHE_TTL_MS = 10 * 60 * 1000;
const domainVerdicts = new Map(); // domain → { deliverable, at }
async function deliverableDomains(targets, dnsDeps, now = Date.now()) {
  const out = new Map();
  const lookup = [];
  for (const target of targets) {
    const domain = target.split('@')[1];
    const hit = domainVerdicts.get(domain);
    if (hit && now - hit.at < DOMAIN_CACHE_TTL_MS) out.set(domain, hit.deliverable === true);
    else if (!lookup.includes(target)) lookup.push(target);
  }
  if (lookup.length) {
    const { gatherEmailDomainEvidence } = require('./contact-quarantine-arbiter');
    let evidence = [];
    try {
      evidence = await gatherEmailDomainEvidence(lookup, dnsDeps || {});
    } catch (_e) {
      evidence = []; // fail closed: unknown stays unknown, nothing releases
    }
    for (const e of evidence) {
      domainVerdicts.set(e.domain, { deliverable: e.deliverable, at: now });
      out.set(e.domain, e.deliverable === true);
    }
  }
  return out;
}

async function loadUnambiguousEmailEvidence(conn, items, flag, {
  now = new Date(), dnsDeps = null, suppressed = null, ownedByOther = null, enabled = null,
} = {}) {
  const isOn = enabled || (() => require('../config/feature-gates').isEnabled('firstTouchAutoRelease'));
  if (!isOn()) return;
  const targets = new Map();
  for (const item of items) {
    const target = unambiguousDictationTarget(item, { now });
    if (target) targets.set(item.id, { item, target });
  }
  if (!targets.size) return;
  const callIds = [...new Set([...targets.values()].map(({ item }) => item.call_log_id))];
  // The hold that would actually send must be pending, un-denied, and
  // aimed at this exact address — the ledger, not the card, carries the
  // send target.
  const holds = await conn('first_touch_holds')
    .whereIn('call_log_id', callIds)
    .where({ status: 'pending' })
    .whereNot('held_email', '')
    .where(function notDenied() {
      this.whereNull('last_error').orWhereNot('last_error', 'email_denied_await_correction');
    })
    .select('call_log_id', 'held_email', 'customer_id');
  const heldByCall = new Map(holds.map((h) => [String(h.call_log_id), { email: emailLc(h.held_email), customerId: String(h.customer_id || '') }]));
  // A LIVE name/email mismatch card is an unanswered identity question about
  // this very address, whatever the rolling flags say after a force-reprocess
  // (codex r1 P1); the ledger's own release guard (emailReviewBlocksRelease)
  // only watches the two EMAIL_REVIEW_REASON_CODES, so it is checked here.
  // This is narrower than a hold: it only withholds the fully-AUTOMATIC
  // bypass-the-human-read-back release for an email_unverified card that is
  // otherwise unambiguous — the underlying hold is the email_unverified card
  // itself (unaffected by the 2026-09-26 ruling, which only stopped
  // name_email_mismatch from holding a booking or the first-touch email on
  // its own).
  const mismatchLive = new Set((await conn('triage_items')
    .whereIn('call_log_id', callIds)
    .where({ reason_code: 'name_email_mismatch' })
    .whereIn('status', ['open', 'in_progress'])
    .select('call_log_id')).map((r) => String(r.call_log_id)));
  const isSuppressed = suppressed || require('./lead-first-touch-resume').emailSuppressedForNewLead;
  const isOwnedByOther = ownedByOther || require('./email-bounce-recovery').correctedAddressOwnedByOther;
  const eligible = [];
  for (const [itemId, { item, target }] of targets) {
    const held = heldByCall.get(String(item.call_log_id));
    if (!held || held.email !== target) continue;
    // The ledger row must still belong to the customer the call is linked
    // to NOW (codex #4622 r3 P1): an operator relink moves the call, not
    // the hold, and the release engine enrolls the HOLD's customer.
    if (held.customerId !== String(item.call_customer_id)) continue;
    if (mismatchLive.has(String(item.call_log_id))) continue;
    // Fail closed on every external check: a suppressed address (a prior
    // hard bounce) stays open for the owner's correction instead of
    // parking the hold behind a resolved card; an address on file for
    // ANOTHER customer is the privacy leak the intake and bounce paths
    // already refuse (codex r1 P1 x2).
    let blocked = true;
    try {
      blocked = (await isSuppressed(target, conn)) || (await isOwnedByOther(target, item.call_customer_id, conn));
    } catch (_e) { blocked = true; }
    if (blocked) continue;
    eligible.push({ itemId, target });
  }
  if (!eligible.length) return;
  const verdicts = await deliverableDomains(eligible.map(({ target }) => target), dnsDeps, now.getTime());
  for (const { itemId, target } of eligible) {
    if (verdicts.get(target.split('@')[1]) === true) flag(itemId, 'email_unambiguous');
  }
}

// caller_not_authorized → a HUMAN (admin or portal account holder — never
// the call pipeline or a dedupe merge) added a service contact, or changed
// one's PHONE, to EXACTLY the caller's number after the card: the event's
// keyed phone fingerprint (service-contact-events writes it next to the
// masked number, the source and the changed fields) equals the caller's.
// The masked …1234 alone is ambiguous and is never compared; events
// written before the fingerprint existed cannot match. The classifier
// additionally requires the number to be on a slot NOW.
async function loadContactEvidence(conn, items, flag) {
  const authItems = items.filter((i) => i.reason_code === 'caller_not_authorized' && i.call_customer_id);
  if (!authItems.length) return;
  const { phoneFingerprint } = require('./service-contact-events');
  const rows = await conn('activity_log')
    .whereIn('customer_id', [...new Set(authItems.map((i) => i.call_customer_id))])
    .whereIn('action', ['service_contact_added', 'service_contact_updated'])
    .select('customer_id', 'action', 'created_at', 'metadata');
  for (const item of authItems) {
    const callerPrint = phoneFingerprint(callerPhone(item));
    if (!callerPrint) continue;
    const hit = rows.some((r) => {
      if (String(r.customer_id) !== String(item.call_customer_id)) return false;
      if (!strictlyAfter(r.created_at, item.created_at)) return false;
      const meta = parseMaybeJson(r.metadata);
      if (!HUMAN_CONTACT_SOURCES.has(String(meta?.source || ''))) return false;
      // An update event also fires for name/email/role-only edits and still
      // carries the unchanged phone — only a phone change is evidence.
      if (r.action === 'service_contact_updated'
        && !(Array.isArray(meta?.changed_fields) && meta.changed_fields.includes('phone'))) return false;
      return Boolean(meta?.phone_fingerprint) && meta.phone_fingerprint === callerPrint;
    });
    if (hit) flag(item.id, 'caller_phone_added');
  }
}

// POSITIVE linkage between a scheduled_services row and the card's on-file
// address, or nothing: the row's effective address is its stamped
// service_address_* when present, else the ACTIVE property row of this
// customer it points at — street key AND locality must agree. A row with
// neither is only associated with the customer and proves nothing about
// where service happens. The unit is part of the identity: Unit B is not
// Unit A, and a unit-less stamp cannot prove a unit.
// A booking positively at the address the CALLER stated on a house-number
// card (stated_street / stated_unit / stated_city / stated_zip) — the
// filing-time on-file snapshot cannot vouch once the office adopted the
// caller's number (pre-push audit P1 on #4666): key, unit and locality
// all against the stated premise.
function visitAtStatedAddress(item, visit, places) {
  const payload = parseMaybeJson(item.payload);
  if (!String(payload?.stated_street || '').trim()) return false;
  const place = bookingPlace(visit, places);
  if (!place || !place.key) return false;
  if (place.customer_id && String(place.customer_id) !== String(item.call_customer_id)) return false;
  // The DETECTOR's comparator (directionals, suffixless spellings), not the
  // property key — the record and the manual booking may carry an
  // equivalent spelling of the stated street (codex r8 P2).
  const { sameHouseNumberStreet } = require('./call-triage-flags');
  if (!sameHouseNumberStreet(payload.stated_street, place.line1 || '')) return false;
  const unit = unitOf(payload.stated_street, payload.stated_unit);
  return (!unit || unit === place.unit)
    && localityAgreesZipWins(place, { city: payload.stated_city, zip: payload.stated_zip });
}

function visitAtOnFileAddress(item, visit, places) {
  const onFile = addressKey(onFileAddress(item)?.address_line1);
  if (!onFile) return false;
  const place = bookingPlace(visit, places);
  if (!place) return false;
  if (place.customer_id && String(place.customer_id) !== String(item.call_customer_id)) return false;
  return place.key === onFile && place.unit === onFileUnit(item) && localityMatches(item, place);
}

// The date / hour / blackout signals a card's filing-time ask can bind, as
// their own predicate — shared by inAsk below (cadence-checked, for a card
// that DOES snapshot a service ask) and bareNotConfirmedBookingCoversCall
// (no cadence to check, for one that doesn't). Same rules either way: a
// CONFIRMED call binds the agreed hour, not merely its day; a REQUESTED ask
// with a morning / afternoon / evening preference binds that band; a day
// the caller excluded from the range is never answered by a booking on it;
// a card that asked for no date binds none.
function withinRequestedTiming(item, visit) {
  const window = requestedWindow(item);
  const hour = confirmedWallClock(item);
  const blackout = blackoutDays(item);
  if (hour && String(visit.window_start || '').slice(0, 5) !== hour) return false;
  if (!hour && !timeOfDayMatches(item, visit)) return false;
  if (blackout.size && (!toDate(visit.scheduled_date) || blackout.has(etCalendarDayOf(visit.scheduled_date)))) return false;
  if (!window) return true;
  if (!toDate(visit.scheduled_date)) return false;
  const day = etCalendarDayOf(visit.scheduled_date);
  return day >= window.start && day <= window.end;
}

// The not_confirmed bare-ask fallback applies only when the card's OWN
// filing-time status says the caller actually made a scheduling ask.
// call-recording-processor's noSchedulingAsk (~L9741) already draws this
// line for whether to file the card at ALL: 'none' / '' / null / undefined
// means no ask (a quote request, a service question, a plain cancellation)
// and has filed no not_confirmed card since that guard shipped — but
// legacy cards filed before it still sit open, and 'ambiguous' /
// 'reschedule_requested' / 'canceled' (the extraction schema's other
// scheduling.status values, call-extraction.persisted.schema.json) are
// each a different, more specific situation than "asked for a time, never
// confirmed it" — closing one of those on an unrelated later booking is
// not this fallback's job. Only 'requested' and 'offered' are that plain
// ask (codex pre-push P1, 2026-09-26).
const BARE_ASK_SCHEDULING_STATUSES = new Set(['requested', 'offered']);

// Does the card's snapshot name ANY real service ask, read from the RAW
// fields directly — never through requestedServiceTokens() (which returns
// [] the instant requested_service_categories isn't an array, even when
// requested_specific_service names a real one, e.g. "Flea Treatment" with
// no categories list — codex pre-push P1 round 2) and never through
// intentRule()'s lookup (whose null already conflates "no ask" with "an
// intent the table has no booking rule for" — codex pre-push P1 round 1).
// Any non-empty value of any of the three disqualifies, whatever shape
// requested_service_categories takes (array or not).
function hasRawServiceAsk(item) {
  const ask = requestAsk(item);
  if (!ask || typeof ask !== 'object') return false;
  if (String(ask.requested_specific_service || '').trim()) return true;
  if (String(ask.requested_service_intent || '').trim()) return true;
  const cats = ask.requested_service_categories;
  return Array.isArray(cats) ? cats.length > 0 : Boolean(cats);
}

// Is this card the bare not_confirmed ask the fallback below exists for:
// NO real service ask at all (hasRawServiceAsk) and a filing-time status
// that says the caller actually asked for a time? Exported so the
// evidence pass (loadVisitEvidence) can find every bare card without
// re-deriving this in two places.
function isBareNotConfirmedAsk(item) {
  return item.reason_code === 'not_confirmed'
    && BARE_ASK_SCHEDULING_STATUSES.has(cardSchedulingStatus(item))
    && !hasRawServiceAsk(item);
}

// The bookings a not_confirmed card could plausibly CLAIM, by timing,
// provenance and address alone — never by service/category, so this is
// deliberately looser than an actual resolution and applies to EVERY
// not_confirmed card, bare or service-specific: live PARENT rows created
// after the card, honoring every date/time signal the card DID capture
// (withinRequestedTiming) and positively matching at least one address the
// card's ask named (bookingAtReadings — the on-file address when it named
// none). For a BARE card this is its actual resolution (a bare card has
// nothing else to check), so it ALSO carries the bare fallback's own two
// tighter rules: created within NOT_CONFIRMED_BOOKING_MAX_AGE_DAYS of the
// card, and source_call_log_id NULL (hand-made) or equal to THIS card's
// own call — never another call's (codex pre-push P1 round 2: a later
// call that itself got the appointment booked leaves no triage sibling,
// but its booking still carries that OTHER call's id and answers nothing
// about this one). For a SERVICE-SPECIFIC card, neither of those two
// applies here: its REAL resolution (bookingCoversRequest's strict path,
// below) has no age cap on `strictlyAfter` and no source_call_log_id check
// on its association arm at all — a claim-detector any tighter than that
// would miss a booking the real path accepts, which is exactly what let a
// service-specific sibling and a bare card both claim the same one
// undetected (codex pre-push P1 round 3). Widening the claim only makes
// MORE cards contest each other, never lets one resolve wrongly, so this
// stays the one shared function rather than a second mechanism. Exported:
// bareNotConfirmedBookingCoversCall uses it for actual bare resolution;
// the evidence pass uses it for EVERY not_confirmed card to tell whether
// the SAME booking would answer two different SIBLING cards
// (loadVisitEvidence's contest check, computeContestedNotConfirmedIds) —
// one booking is not evidence a customer got scheduled twice, whatever
// shape the competing cards are in.
function notConfirmedClaimedBookings(item, mine, places, opts = {}) {
  const asked = requestedPlaces(item, opts);
  if (!asked) return [];
  const bare = isBareNotConfirmedAsk(item);
  const candidates = mine.filter((v) => !v.parent_service_id && !v.recurring_parent_id
    && strictlyAfter(v.created_at, item.created_at)
    && (!bare || ageDays(item.created_at, toDate(v.created_at) || new Date(NaN)) <= NOT_CONFIRMED_BOOKING_MAX_AGE_DAYS)
    && (!bare || !v.source_call_log_id || String(v.source_call_log_id) === String(item.call_log_id))
    && withinRequestedTiming(item, v));
  return candidates.filter((v) => asked.some((readings) => bookingAtReadings(item, v, places, readings)));
}

// not_confirmed's bare-ask fallback: the card snapshotted NO real service
// ask at all (hasRawServiceAsk) — what every REAL not_confirmed payload
// does (2026-09-26 prod audit: 74 such cards filed since 08-01, 0
// auto-resolved by this sweep, because bookingCoversRequest returned false
// on the categories check below before ever looking at a booking — the
// scheduling extraction snapshots a service ask only when the transcript
// actually named one, which a "didn't confirm a time" call usually
// didn't). This asks the plainer question a human triager already answers
// by hand: did the SAME customer get a live PARENT booking, created after
// the card and within NOT_CONFIRMED_BOOKING_MAX_AGE_DAYS of it, at the
// address this call was about (the on-file address when the call named
// none), with no OTHER call's fingerprint on it? Every date/time signal
// the card DID capture still binds, through withinRequestedTiming — this
// only lifts the service ask, because there is no ask left to check a
// booking's cadence against. The address check is a POSITIVE one-to-one
// match on the booking's own stamp or property (bookingAtReadings →
// visitAtOnFileAddress for "named no address"), never an inference from
// account shape, so this needs no singleProperty guard: a two-property
// account is fine as long as the booking that answers it is stamped at the
// address the call was about — the assignment's own instruction not to
// loosen multi-property matching beyond that positive per-visit check.
// Whether a SIBLING not_confirmed card (bare OR service-specific) would
// ALSO claim the SAME booking is not this function's question — see
// loadVisitEvidence's contest check (computeContestedNotConfirmedIds),
// which gates the flag this feeds, not this predicate.
function bareNotConfirmedBookingCoversCall(item, mine, places, opts = {}) {
  const asked = requestedPlaces(item, opts);
  if (!asked) return false;
  const claimed = notConfirmedClaimedBookings(item, mine, places, opts);
  return asked.every((readings) => claimed.some((v) => bookingAtReadings(item, v, places, readings)));
}

// One booking cannot be evidence that a customer got scheduled for two
// DIFFERENT not_confirmed calls (codex pre-push P1, two rounds, 2026-09-26)
// — two rounds of edge cases on the SAME heuristic (a bare-vs-bare
// contest, then a service-specific sibling the first version ignored)
// means the chokepoint itself was too narrow, not the case list, so this
// now covers EVERY not_confirmed card, bare or service-specific: a card
// resolves via `bookingCoversRequest` only when it is the customer's ONLY
// open-or-in_progress not_confirmed card whose own 7-day span could
// plausibly claim the SAME booking (notConfirmedClaimedBookings — timing,
// provenance and address, deliberately never service/category, so a
// service-specific sibling's own stricter resolution logic is untouched;
// this only widens who ELSE gets to veto a shared booking). Pure and
// exported: `visitItems` is the sweep's candidate rows PLUS any in_progress
// siblings the caller wants counted (only call_customer_id / call_log_id /
// id / reason_code / payload / created_at are read), `visitsByCustomer`
// maps customer id → their live parent-eligible visits (the same shape
// loadVisitEvidence already builds), `places` the same active-property map
// bookingAtReadings reads. Returns the SET of not_confirmed item ids that
// share at least one claimed booking with ANOTHER not_confirmed card for
// the same customer — simplest safe rule (no attempt at a one-to-one
// pairing): any contested booking leaves EVERY card sharing it open for a
// human, even one of them also has an independent, uncontested booking of
// its own.
function computeContestedNotConfirmedIds(visitItems, visitsByCustomer, places, soleProperty) {
  const soleSet = soleProperty || new Set();
  const byCustomer = new Map();
  for (const item of visitItems) {
    if (item.reason_code !== 'not_confirmed' || !item.call_customer_id) continue;
    const list = byCustomer.get(String(item.call_customer_id)) || [];
    list.push(item);
    byCustomer.set(String(item.call_customer_id), list);
  }
  const contested = new Set();
  for (const cards of byCustomer.values()) {
    if (cards.length < 2) continue;
    const claimants = new Map(); // booking id → Set of card ids claiming it
    for (const item of cards) {
      const mine = visitsByCustomer.get(String(item.call_customer_id)) || [];
      const singleProperty = soleSet.has(String(item.call_customer_id));
      for (const v of notConfirmedClaimedBookings(item, mine, places, { singleProperty })) {
        const ids = claimants.get(v.id) || new Set();
        ids.add(item.id);
        claimants.set(v.id, ids);
      }
    }
    for (const ids of claimants.values()) {
      if (ids.size > 1) for (const id of ids) contested.add(id);
    }
  }
  return contested;
}

// not_confirmed → bookings created after the card that COLLECTIVELY cover
// every service category the card snapshotted at filing. Booking
// provenance is PARENT rows only (follow-up children are not the booking
// the call asked for). Direct = this call's own booking; association =
// same customer, single ACTIVE property, the card's filing-time ask named
// no address or exactly the on-file one, scheduled inside the requested
// days, positively linked to the on-file address. Direct bookings are held
// to the snapshot too — the service AND the requested address: a reprocess
// that re-classified the call or moved its property and minted a different
// booking must not close the original ask. A card with no snapshot (filed before it
// existed — the historical backlog) gets NO booking evidence: without the
// requested service there is nothing to prove a booking answered, and a
// reprocess could have re-classified the call — EXCEPT the bare-ask
// fallback above, scoped to not_confirmed alone, when the snapshot names
// NO real service ask at all (hasRawServiceAsk): the address / authorization /
// house-number cards that share this evidence arm through the
// confirmed-unbooked guard (cardConfirmedUnbooked / callConfirmedUnbooked)
// keep the strict `return false` here unweakened.
function bookingCoversRequest(item, mine, { singleProperty, places, handMade = false }) {
  const categories = requestedServiceTokens(item);
  if (!categories.length) {
    // isBareNotConfirmedAsk reads the snapshot's RAW ask fields directly
    // (hasRawServiceAsk), never requestedServiceTokens() (whose own
    // categories.length check above already missed a card that names
    // requested_specific_service with no requested_service_categories
    // array — codex pre-push P1 round 2) and never intentRule()'s lookup
    // (null for a valid intent the table has no booking rule for —
    // complaint_or_callback, cancellation_request — as much as for a
    // genuinely absent one, round 1). A card that snapshotted ANY of the
    // three has asked something specific and must keep failing closed on
    // the strict path below, not fall into the no-ask bypass. It also
    // requires the card's OWN filing-time status to say the caller
    // actually asked for a time ('requested' / 'offered'), excluding
    // legacy cards with no scheduling ask at all and the schema's other,
    // differently-shaped statuses.
    if (!isBareNotConfirmedAsk(item)) return false;
    return bareNotConfirmedBookingCoversCall(item, mine, places, { singleProperty });
  }
  // Parent rows only: neither a follow-up child (parent_service_id) nor a
  // recurring series occurrence (recurring_parent_id) is a booking the
  // call created — an existing plan generating its next visit inside the
  // requested window would otherwise answer a new-membership ask (codex
  // r31 P1). The completed-visit address arm keeps both.
  const parents = mine.filter((v) => !v.parent_service_id && !v.recurring_parent_id && strictlyAfter(v.created_at, item.created_at));
  const window = requestedWindow(item);
  const inAsk = (v) => cadenceMatches(item, v) && withinRequestedTiming(item, v);
  const asked = requestedPlaces(item, { singleProperty });
  if (!asked) return false;
  // handMade (the staff-work rule): a booking carrying NO call id answers the
  // ask too — the service, cadence, window, hour and address binding below
  // are unchanged, only the call link is not required.
  const direct = parents.filter((v) => (String(v.source_call_log_id) === String(item.call_log_id) || (handMade && !v.source_call_log_id)) && inAsk(v));
  // A house-number card whose record now carries the STATED street: the
  // office adopted the caller's number and booked by hand (admin bookings
  // carry no source_call_log_id) — the filing-time on-file snapshot can no
  // longer vouch, but the corrected record does (pre-push audit P1 on
  // #4666). Service, cadence, window and hour checks still apply.
  const adoptedAddress = item.reason_code === 'on_file_house_number_conflict' && recordCarriesStatedStreet(item);
  const association = singleProperty && (requestedAddressIsOnFile(item, { singleProperty }) || adoptedAddress) && window
    ? parents.filter((v) => inAsk(v) && (adoptedAddress ? visitAtStatedAddress(item, v, places) : visitAtOnFileAddress(item, v, places)))
    : [];
  // A house-number dispute the processor durably CLEARED (the stated
  // premise is a saved secondary property, or the record validated): its
  // preserved requested premise is the ask, and a manual booking there
  // (no source_call_log_id) covers it — service, cadence, window, hour and
  // unit checks still apply through inAsk + bookingAtReadings (codex r36
  // P1).
  const clearedDispute = item.reason_code === 'on_file_house_number_conflict' && !!parseMaybeJson(item.payload)?.address_dispute_cleared_at;
  const clearedAssociation = singleProperty && clearedDispute && window && asked.length === 1
    ? parents.filter((v) => inAsk(v) && bookingAtReadings(item, v, places, asked[0]))
    : [];
  // Every address the call named needs its own covering bookings — a
  // two-property ask is not answered by bookings at one of them (codex r24
  // P2); the association pool applies only to a one-address on-file ask.
  const words = (v) => `${v.service_type || ''} ${v.service_category_snapshot || ''}`;
  return asked.every((readings, i) => coveredByDistinct(categories,
    direct.filter((v) => bookingAtReadings(item, v, places, readings)).concat(i === 0 ? association.concat(clearedAssociation) : []), words));
}

// The priced LINES an estimate carries, each with its own service words
// and cadence — a delivered quote is judged line by line: distinct
// requested services need distinct priced lines, and the line answering a
// service must carry the asked cadence (codex r19 P1 ×2). Three sources,
// in order: an AUTHORED commercial proposal is the quote (its lines replace
// the engine's entirely — the pricing audit's rule — because the engine's
// manual-quote placeholders stay in the blob with their quote-required
// booleans cleared and no price, codex r20 P1); else the engine result's
// typed lists; else, for a legacy or manual row with no typed lines, ONE
// line at the cadence its totals columns show. A line is one that PRICES
// something: a quote-required / manual-review entry or one with no positive
// amount is a placeholder, not a quote. Never estimate_text (the rendered
// document's boilerplate names services it does not price), never the
// category column (RESIDENTIAL / COMMERCIAL), and never an input flag
// beside typed lines (the flag selects a service; only a line prices it).
const RECURRING = { recurring: true, oneTime: false };
const ONE_TIME = { recurring: false, oneTime: true };
// Where the engine result prices its lines and which field carries the
// price: recurring programs (monthly — or annual / per-application for a
// termite bond or a per-visit program, codex r21 P2), the one-time job
// lists, and the raw lineItems read row by row. An item included ON the
// program is priced into the recurring plan and quotes no standalone job.
const RECURRING_AMOUNT_KEYS = ['mo', 'monthly', 'monthlyTotal', 'monthly_total', 'annual', 'annualTotal', 'annual_total', 'perApplication', 'pricePerApplication', 'amount'];
const ONE_TIME_AMOUNT_KEYS = ['price', 'amount', 'total'];
const amountOf = (entry, keys) => keys.map((k) => Number(entry?.[k])).find((n) => Number.isFinite(n) && n > 0) || 0;
const RECURRING_LINE = { cadence: RECURRING, amountKeys: RECURRING_AMOUNT_KEYS };
const ONE_TIME_LINE = { cadence: ONE_TIME, amountKeys: ONE_TIME_AMOUNT_KEYS };
// The raw engine result's lineItems — the shape the public quote and the
// automated estimator persist, with no typed containers — mix cadences, so
// each row is read by the engine's own rule (estimate-engine's
// recurringItems / oneTimeItems, the pricing audit's normalizeEngineLineItems
// and its net / gross aliases): a row carrying recurring money — monthly,
// annual, per-application — is a program; a row carrying one-time money —
// price, total — is a one-time job (codex r23 P2). A generic `amount` on a
// raw row is a discount or credit line's figure, never a price, so it
// witnesses neither (pre-push codex P1).
const RAW_RECURRING_KEYS = ['monthlyAfterDiscount', 'monthly', 'mo', 'manualFinalAnnual', 'annualAfterDiscount', 'annual', 'perTreatment', 'perApp', 'perVisit'];
const RAW_ONE_TIME_KEYS = ['manualFinalOneTime', 'priceAfterDiscount', 'price', 'totalAfterDiscount', 'total'];
const RAW_RECURRING_LINE = { cadence: RECURRING, amountKeys: RAW_RECURRING_KEYS };
const RAW_ONE_TIME_LINE = { cadence: ONE_TIME, amountKeys: RAW_ONE_TIME_KEYS };
const rawLine = (entry) => (amountOf(entry, RAW_RECURRING_KEYS) > 0 ? RAW_RECURRING_LINE : RAW_ONE_TIME_LINE);
const ENGINE_LINE_SOURCES = [
  { list: (root) => root.recurring?.services, line: () => RECURRING_LINE },
  { list: (root) => root.oneTime?.items, line: () => ONE_TIME_LINE },
  { list: (root) => root.oneTime?.specItems, line: () => ONE_TIME_LINE },
  { list: (root) => root.specItems, line: () => ONE_TIME_LINE },
  { list: (root) => root.lineItems, line: rawLine },
];
// A placeholder is what the send gate refuses to deliver (containsQuoteRequirement
// in estimate-delivery-options: quoteRequired / requiresCustomQuote). A
// PRICED line that merely asks for review (requiresManualReview — a
// German-roach double selection, a turf-derived add-on) is sent once the
// operator acknowledges it, so it was delivered and stays in scope (codex
// r39 P2); an unpriced one still fails the amount check.
const isPlaceholder = (entry) => entry.quoteRequired === true || entry.requiresCustomQuote === true;
// A recurring engine row's cadence, as the catalog spells it: raw rows
// (pricePestControl, priceLawnCare) carry a service key plus a numeric
// visitsPerYear / frequency and no cadence word, while the catalog name a
// card cites ("Quarterly Pest Control Service", "Bi-Monthly Lawn Care
// Service") keeps its cadence word as a token — so the frozen line names
// carry the same label the public menu prints (codex r35 P2).
const CADENCE_KEY_BY_VISITS = { 12: 'monthly', 9: 'every_6_weeks', 8: 'every_6_weeks', 6: 'bimonthly', 4: 'quarterly', 2: 'semiannual', 1: 'annual' };
const CADENCE_KEY_BY_WORD = { monthly: 'monthly', bimonthly: 'bimonthly', everyweeks: 'every_6_weeks', quarterly: 'quarterly', semiannual: 'semiannual', biannual: 'semiannual', annual: 'annual', yearly: 'annual' };
// The structured program identity wins over a visit count: the seasonal
// mosquito program (selectedProgram 'seasonal9', 9 visits) is "Seasonal",
// not the lawn / tree nine-visit cadence (codex r36 P2). An authored
// proposal program carries frequencyPerYear (codex r36 P2).
const CADENCE_KEY_BY_PROGRAM = [[/seasonal/, 'seasonal_feb_oct'], [/monthly/, 'monthly']];
// The structured identity a frozen line keeps beside its words: the engine
// service id, the program key and the visits per year the entry carries
// (codex r37 P2) — what the registry compares before spelling.
const visitsOf = (entry) => {
  for (const raw of [entry.frequencyPerYear, entry.visitsPerYear, entry.visits, entry.frequency]) {
    if (typeof raw === 'number' && Number.isFinite(raw)) return Math.round(raw);
    if (typeof raw === 'string' && /^\d+$/.test(raw)) return Number(raw);
  }
  return null;
};
const programOf = (entry) => [entry.selectedProgram, entry.tier, entry.program, entry.programKey].find((v) => typeof v === 'string' && v.trim()) || null;
function lineIdentity(service, entry) {
  return service ? { service: String(service).trim().toLowerCase(), program: programOf(entry), visits: visitsOf(entry) } : null;
}
// The cadence readings of an entry in precedence order, each with the
// lookup that reads it: the program keys by name pattern, then nine
// visits on the MOSQUITO family as the seasonal program — not the lawn /
// tree six-week cadence (codex r37 P2) — then the cadence fields by visit
// count or word. The first reading that yields a key wins.
const cadenceKeyOfProgram = (raw) => (CADENCE_KEY_BY_PROGRAM.find(([re]) => re.test(String(raw).toLowerCase())) || [])[1] || null;
const cadenceKeyOfValue = (raw) => (Number.isFinite(Number(raw))
  ? CADENCE_KEY_BY_VISITS[Math.round(Number(raw))]
  : CADENCE_KEY_BY_WORD[String(raw).toLowerCase().replace(/[^a-z]/g, '')]) || null;
const cadenceReadings = (entry) => [
  ...[entry.selectedProgram, entry.program, entry.programKey].map((raw) => [raw, cadenceKeyOfProgram]),
  [/mosquito/.test(String(entry.service || '').toLowerCase()) && visitsOf(entry) === 9 ? 'seasonal_feb_oct' : null, (key) => key],
  ...[entry.frequency, entry.recurringPattern, entry.frequencyPerYear, entry.visitsPerYear, entry.visits].map((raw) => [raw, cadenceKeyOfValue]),
];
function cadenceWord(entry) {
  const { CADENCE_LABELS } = require('./public-services-menu');
  for (const [raw, keyOf] of cadenceReadings(entry)) {
    const key = raw == null || raw === '' ? null : keyOf(raw);
    if (key) return CADENCE_LABELS[key] || null;
  }
  return null;
}
const entryNames = (entry) => [entry.service, entry.serviceKey, entry.service_key, entry.name, entry.label, entry.description, entry.detail, entry.det];

// One line per priced entry — its own name fields plus the service family
// the shared line reader's text patterns assign them; the same entry
// persisted under both result roots is one line, not two.
function lineCollector() {
  const lines = [];
  const seen = new Set();
  const add = (rawNames, cadence, priced, { authored = false, identity = null } = {}) => {
    if (!priced) return;
    const names = rawNames.filter((w) => typeof w === 'string' && w.trim());
    const key = [...names, cadence.recurring].join('|');
    if (seen.has(key)) return;
    seen.add(key);
    lines.push({ names, ...cadence, ...(authored ? { authored } : {}), ...(identity ? { identity } : {}) });
  };
  return { lines, add };
}

// A delivered line's matchable words: its names plus the service families
// the shared reader infers from them — derived at SWEEP time from the
// frozen names, so the matcher's vocabulary stays current while the
// content it judges stays what was delivered. For an AUTHORED line the
// reader's families count only where the compose path's word-bounded
// family scan (familiesIn) confirms them: operator text is not catalog
// text, and the reader's substring patterns read the bare word "general"
// as Pest Control (and "advanced" as termite, "plant" as ant), so "General
// lawn maintenance" would gain a pest family and close a pest
// quote_promised card no pest line ever priced (codex r27 P1). The scan's
// own grouping is NOT the reader's (flea, stinging and bed bug are their
// own compose families), so a confirmed family is one the reader assigns
// to the scan's label as well — one vocabulary judging, the other
// vouching, never a local copy of either. The structured identity the
// normalizer validated is among an authored line's names.
// The public menu's family label rides beside the reader's: the catalog
// names a caller cites say "Mosquito Control Service" where the reader's
// label is the bare "Mosquito", and a specific name keeps its "control"
// (r34 P1) — the menu's wording is the customer-facing one (codex r36
// P2). The two maps key pest / lawn differently.
const MENU_FAMILY_KEY = { pest: 'pest_control', lawn: 'lawn_care' };
function lineWords(line) {
  const { serviceKeysFromText, SERVICE_LINE_LABELS } = require('./estimate-service-lines');
  const { FAMILY_LABELS } = require('./public-services-menu');
  const names = Array.isArray(line.names) ? line.names.filter((w) => typeof w === 'string' && w.trim()) : [];
  let keys = serviceKeysFromText(...names);
  if (line.authored === true) {
    const { familiesIn } = require('../utils/lead-service-interest');
    const vouched = new Set(familiesIn(names.join('. ')).flatMap((fam) => serviceKeysFromText(fam.label)));
    keys = keys.filter((k) => vouched.has(k));
  }
  const families = keys.flatMap((k) => (k && k !== 'unknown' ? [k, SERVICE_LINE_LABELS[k], FAMILY_LABELS[MENU_FAMILY_KEY[k] || k]] : []));
  return [...names, ...families].filter(Boolean).join(' ');
}

// An authored proposal's lines from the CANONICAL normalizer (the shape
// the PDF, billing and the pricing audit read): programs → recurring,
// building line items per their frequency (a line's service is its
// description, the normalizer's one name field; the building it sits under
// is a place, not a service — codex r22 P2), corrective work → one-time.
// Each line's structured identity — the program family the normalizer
// validated against PROGRAM_FAMILIES, the corrective line's engine service
// id — rides as names with its catalog label, so a program answers its
// family even when its authored label does not name it (lineWords).
function proposalLines(row, add) {
  const { SERVICE_LINE_LABELS } = require('./estimate-service-lines');
  const proposal = require('./estimate-proposal').normalizeProposal(row);
  if (proposal.enabled !== true) return;
  const AUTHORED = { authored: true };
  const family = (key) => (key && key !== 'other' ? [key, SERVICE_LINE_LABELS[key]] : []);
  // An authored program's family is the engine service it stands for
  // (pest / lawn / mosquito / tree & shrub price as one engine service
  // each); its frequencyPerYear is its cadence. A building line item
  // carries frequency + visitsPerYear too (codex r37 P2).
  const PROGRAM_ENGINE_SERVICE = { pest: 'pest_control', lawn: 'lawn_care', mosquito: 'mosquito', tree_shrub: 'tree_shrub' };
  for (const program of proposal.programs || []) {
    add([program.label, ...family(program.service), cadenceWord(program)], RECURRING, program.annual > 0,
      { ...AUTHORED, identity: lineIdentity(PROGRAM_ENGINE_SERVICE[program.service], program) });
  }
  for (const building of proposal.buildings || []) {
    for (const item of building.lineItems || []) {
      const cadence = item.frequency === 'one_time' ? ONE_TIME : RECURRING;
      add([item.description, ...(cadence.recurring ? [cadenceWord(item)] : [])], cadence, item.amount > 0, AUTHORED);
    }
  }
  // A corrective line's engine service id is its identity too, so a
  // registered catalog identity (pre-slab) answers through an authored
  // "Pre-Slab Termiticide Treatment" whose words are not the catalog's
  // (codex r40 P2).
  for (const work of proposal.correctiveWork || []) {
    add([work.label, ...family(work.service)], ONE_TIME, work.amount > 0,
      { ...AUTHORED, identity: lineIdentity(work.service && work.service !== 'other' ? work.service : null, work) });
  }
}

// The engine result's typed lines, from both persisted roots. Priced
// entries sharing a service identity (`service` / `serviceKey`) at one
// cadence are ONE line with their names pooled: the engine flattens a
// project's components — wire mesh, bird boxes, minimum, urgency,
// inspection fee — into lineItems, each carrying the parent's service key
// and its words, and as separate records they would let one requirement
// be "answered" by a component of another (a rodent-exclusion quote
// closing a rodent-control ask, codex r31 P1). Entries with no identity
// stay their own lines. The roots are the containers the delivered quote
// is read from (estimateLines decides which).
function engineLines(roots, add) {
  const { SERVICE_LINE_LABELS } = require('./estimate-service-lines');
  const identityOf = (entry) => [entry.service, entry.serviceKey, entry.service_key].find((v) => typeof v === 'string' && v.trim()) || null;
  const pooled = new Map();
  const collect = (entry, cadence, priced) => {
    const identity = identityOf(entry);
    if (!identity) return add(entryNames(entry), cadence, priced);
    const key = `${identity.trim().toLowerCase()}|${cadence.recurring}`;
    const line = pooled.get(key) || { names: [], cadence, priced: false, identity: lineIdentity(identity, entry) };
    line.names.push(...entryNames(entry), ...(cadence.recurring ? [cadenceWord(entry)] : []));
    line.priced = line.priced || priced;
    pooled.set(key, line);
    return undefined;
  };
  for (const root of roots.filter((r) => r && typeof r === 'object')) {
    for (const source of ENGINE_LINE_SOURCES) {
      const entries = source.list(root);
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object' || isPlaceholder(entry)) continue;
        const onProgram = entry.onProg === true || entry.includedOnProgram === true;
        const { cadence, amountKeys } = source.line(entry);
        collect(entry, onProgram ? RECURRING : cadence, onProgram || amountOf(entry, amountKeys) > 0);
      }
    }
    const injection = root.results?.injection || root.injection || {};
    add(['palm_injection', SERVICE_LINE_LABELS.palm_injection], RECURRING,
      amountOf(injection, ['mo', 'monthly']) > 0 || amountOf(root.recurring || {}, ['palmInjectionMo', 'palm_injection_mo']) > 0);
  }
  for (const line of pooled.values()) add([...new Set(line.names)], line.cadence, line.priced, { identity: line.identity });
}

// A legacy or manual row with no typed lines: service_interest, the
// families the shared reader infers from its inputs and text, and the
// engine's svc* input flags — at the cadence its totals columns show.
function legacyLine(row, data) {
  const { inferEstimateServiceLines, SERVICE_LINE_LABELS } = require('./estimate-service-lines');
  const words = [row.service_interest];
  for (const line of inferEstimateServiceLines(row)) {
    if (line.key && line.key !== 'unknown') words.push(line.key, SERVICE_LINE_LABELS[line.key]);
  }
  for (const inputs of [data.inputs, data.engineInputs].filter((i) => i && typeof i === 'object')) {
    for (const [k, v] of Object.entries(inputs)) {
      if (k.startsWith('svc') && v) words.push(k.slice(3).replace(/([a-z])([A-Z])/g, '$1 $2'));
    }
  }
  return {
    names: words.filter((w) => typeof w === 'string' && w.trim()),
    recurring: Number(row.monthly_total) > 0 || Number(row.annual_total) > 0,
    oneTime: Number(row.onetime_total) > 0,
  };
}

function estimateLines(row) {
  const data = require('./estimate-service-lines').parseEstimateData(row.estimate_data) || {};
  const { lines, add } = lineCollector();
  if (data.proposal?.enabled === true) proposalLines(row, add);
  // A SERVER-authoritative reprice rewrites data.result WHOLESALE and
  // leaves the earlier engineResult behind (admin-estimate-persistence), so
  // there an engine row the result no longer carries is a removed or
  // re-priced service — the pricing audit's stale-container rule — and only
  // the result is the delivered quote; every other shape is the legitimate
  // mixed one and both roots merge (codex r40 P1).
  const staleEngineResult = String(row.pricing_authority || '').toUpperCase() === 'SERVER' && !!data.result && data.result !== data.engineResult;
  if (!lines.length) engineLines([data.result, ...(staleEngineResult ? [] : [data.engineResult])], add);
  return lines.length ? lines : [legacyLine(row, data)];
}

// The scope a send DELIVERS — the lines the estimate prices (names + the
// cadence they carry) and where (its address column, and the property row
// it prices when it has one) — read from the row as it is at send time.
// admin-estimates stamps this beside the pricing bundle on every send
// (sendSnapshot.scope), and the sweep below judges a quote_promised card
// against the stamp, never against the row's live content: a commercial
// proposal re-authored in place keeps its deliveryState (no new handoff),
// so its live lines can grow to cover an ask the customer never received
// (codex r25 P1). Same contract as the handoff witness itself —
// lastDeliveredAt and the snapshot are written by the same send.
function deliveredEstimateScope(row) {
  const property = row.property_address_line1
    ? { address_line1: row.property_address_line1, address_line2: row.property_address_line2 || null, city: row.property_city || null, zip: row.property_zip || null }
    : null;
  return { lines: estimateLines(row), address: typeof row.address === 'string' && row.address.trim() ? row.address : null, property };
}

// The scopes a row delivered AFTER the card, oldest first: the stamp's
// scopeHistory entries past the boundary — a resend overwrites
// sendSnapshot.scope, so the latest scope alone cannot vouch for an
// earlier complete delivery that a later edit-and-resend narrowed before
// the sweep ran (codex r32 P2). A row with no revision past the boundary
// (stamped before the history existed, or witnessed by an acceptance of
// an earlier delivery) is judged on its latest scope, as before; a row
// with no stamp at all (sent before the stamp existed, or a sibling never
// in a group send) has no delivered content to judge — fail closed, the
// card parks for the owner. Each entry keeps its handoff instant — the
// GROUP's, stamped alike on the anchor and the siblings it published — so
// scopes one handoff delivered together can be paired; the fallback
// carries none.
const CC_SCOPE_MATCH_TOLERANCE_MS = 5 * 60 * 1000;
function deliveredScopesOf(row, after, { sentAt = null } = {}) {
  const snap = (require('./estimate-service-lines').parseEstimateData(row.estimate_data) || {}).sendSnapshot;
  const valid = (scope) => Boolean(scope && typeof scope === 'object' && Array.isArray(scope.lines));
  const rawHistory = Array.isArray(snap?.scopeHistory) ? snap.scopeHistory : [];
  if (sentAt !== null && sentAt !== undefined) {
    const sentDate = toDate(sentAt);
    if (!sentDate || !rawHistory.length) return [];
    // Require a single revision in the tolerance window BEFORE filtering by
    // card creation time: two sends straddling card creation are still
    // ambiguous and fail closed.
    const inWindow = rawHistory
      .filter((h) => {
        if (!h || typeof h !== 'object' || !valid(h.scope)) return false;
        const d = toDate(h.deliveredAt);
        return Boolean(d && Math.abs(d.getTime() - sentDate.getTime()) <= CC_SCOPE_MATCH_TOLERANCE_MS);
      })
      .map((h) => ({ deliveredAt: h.deliveredAt, scope: h.scope }));
    return inWindow.length === 1 && strictlyAfter(inWindow[0].deliveredAt, after) ? inWindow : [];
  }
  const revisions = rawHistory
    .filter((h) => h && typeof h === 'object' && valid(h.scope) && strictlyAfter(h.deliveredAt, after))
    .map((h) => ({ deliveredAt: h.deliveredAt, scope: h.scope }));
  if (revisions.length) return revisions;
  return valid(snap?.scope) ? [{ deliveredAt: null, scope: snap.scope }] : [];
}

// A delivered scope as the address-bearing record the booking rules
// understand: its address through the canonical estimates.address parser
// (the one property linkage reads — "77 Oak St, Unit 4, Bradenton, FL
// 34205" is a street, a unit and a locality, never a city called "Unit 4",
// codex r23 P2) or, failing that, the property row it priced. A street with
// no locality cannot prove WHICH street, exactly as a street-only visit
// stamp cannot.
function estimateAsVisit(scope) {
  const { parseEstimateAddress } = require('./estimate-property-linkage');
  const parsed = parseEstimateAddress(scope.address);
  const property = scope.property?.address_line1
    ? { service_address_line1: scope.property.address_line1, service_address_line2: scope.property.address_line2 || null, service_address_city: scope.property.city || null, service_address_zip: scope.property.zip || null }
    : null;
  // A street-only column (a legacy / manual row: no city, no ZIP) cannot
  // prove WHICH street; the property row the estimate prices can (codex
  // r24 P2). With neither locality nor property the street stands alone
  // and fails the locality rule downstream.
  if (parsed && !parsed.city && !parsed.zip && property) return property;
  if (parsed) return { service_address_line1: parsed.address_line1, service_address_line2: parsed.address_line2 || null, service_address_city: parsed.city || null, service_address_zip: parsed.zip || null };
  return property;
}

// Does a delivered estimate keep the quote THIS card recorded? Every
// requested service (the primary narrowed by the specific one, each
// secondary) must be priced by its OWN line — of the estimate or of a
// sibling in its group — at the cadence the ask carries, and each such
// estimate must price the address the ask named (the on-file one when it
// named none). Intent is the booking arm's rule (INTENT_RULES), applied to
// the line that answers the service: a recurring-plan ask needs a
// recurring line pricing THAT service (a one-time pest job beside a
// recurring lawn program is not a recurring pest quote), an explicit
// one-time ask a one-time line, an inspection ask an inspection line, and a
// snapshot with no intent nothing (codex r18 + r19 + r24 P1). Distinct
// requirements need distinct lines, exactly as bookings do — one flea line
// does not answer a flea treatment AND a separately requested general-pest
// quote (codex r19 P1). A card with no quote_scope (filed before the
// snapshot existed) has no ask to cover, so nothing qualifies. Every
// estimate is read as its last send DELIVERED it (deliveredScopeOf) — the
// live row is not the quote the customer holds (codex r25 P1).
function estimateCoversAsk(item, row, siblings = [], { sentAt = null } = {}) {
  const requirements = requestedServiceTokens(item);
  if (!requirements.length) return false;
  const rule = intentRule(item);
  if (!rule) return false;
  const asked = requestedPlaces(item);
  if (!asked) return false;
  // Every service must be priced AT each asked address: a sibling pricing
  // another property covers nothing for THIS one (codex r18 P1), the cited
  // estimate itself must price one of the asked addresses, and a
  // two-property ask is judged property by property — every named
  // property served, by the estimate or a delivered sibling at it (codex
  // r24 P2).
  const at = (scope, readings) => {
    const visit = estimateAsVisit(scope);
    return Boolean(visit) && bookingAtReadings(item, visit, new Map(), readings);
  };
  // Each revision the cited row delivered after the card is judged as ITS
  // OWN complete quote (revisions never pool — two incomplete ones are not
  // one complete one); a sibling contributes the scope it delivered in the
  // SAME group handoff (equal handoff instant), never a later or earlier
  // one — an anchor complete only at property A in delivery 1 beside a
  // sibling complete only at property B in delivery 2 is two incomplete
  // handoffs, not one quote (codex r33 P1). Legacy stamps with no
  // history pair on their absent instant, as before.
  const siblingRevisions = siblings.map((s) => deliveredScopesOf(s, item.created_at, { sentAt }));
  return deliveredScopesOf(row, item.created_at, { sentAt }).some(({ deliveredAt, scope: citedScope }) => {
    const cited = estimateAsVisit(citedScope);
    if (!cited || !bookingAtRequestedAddress(item, cited, new Map())) return false;
    const siblingScopes = siblingRevisions.map((revs) => revs.find((h) => h.deliveredAt === deliveredAt)?.scope).filter(Boolean);
    const group = [citedScope, ...siblingScopes];
    return asked.every((readings) => coveredByDistinct(requirements,
      group.filter((scope) => at(scope, readings)).flatMap((scope) => scope.lines.map((l) => ({ ...l, words: lineWords(l) }))).filter((l) => intentAnswered(rule, l)), (l) => l.words, lineRecordIdentity));
  });
}
// A frozen line's identity for the registry: the engine identity it was
// stamped with (older stamps carry none — words judge them) and the
// specialty families the compose vocabulary reads from its names.
function lineRecordIdentity(line) {
  const { familiesIn } = require('../utils/lead-service-interest');
  const names = Array.isArray(line.names) ? line.names.filter((w) => typeof w === 'string') : [];
  const engine = line.identity && typeof line.identity === 'object' && typeof line.identity.service === 'string' ? line.identity : null;
  return { engine, families: [...new Set(familiesIn(names.join('. ')).map((f) => f.key))] };
}

// in_progress not_confirmed cards for these customers — human-claimed, so
// loadCandidateItems' open-only query never surfaces them, but one can
// still be the card a shared booking actually answers (the booking contest
// check in loadVisitEvidence). Returns `null`, never `[]`, when the lookup
// itself fails: an EMPTY result and a FAILED one are not the same claim —
// [] says "checked, no in_progress sibling exists", a thrown query says
// nothing at all, and the caller must fail closed on that uncertainty
// (codex pre-push P1, round 3) rather than resolve a not_confirmed card on
// a booking that might belong to a sibling this lookup simply couldn't
// see. loadVisitEvidence reads the `null` and skips not_confirmed booking
// evidence for the WHOLE batch rather than guessing.
async function loadInProgressNotConfirmedSiblings(conn, customerIds) {
  if (!customerIds.length) return [];
  try {
    return await conn('triage_items as t')
      .leftJoin('call_log as cl', 'cl.id', 't.call_log_id')
      .where('t.reason_code', 'not_confirmed')
      .where('t.status', 'in_progress')
      .whereIn('cl.customer_id', customerIds)
      .select(
        't.id', 't.call_log_id', 't.reason_code', 't.created_at', 't.payload',
        'cl.customer_id as call_customer_id',
        'cl.ai_extraction_enriched as call_extraction',
        'cl.ai_validation as call_ai_validation',
      );
  } catch (e) {
    logger.warn(`[triage-sweep] in_progress sibling lookup for booking contest check failed: ${e.message}`);
    return null;
  }
}

// The live PARENT bookings a person made for the customer after the card:
// created strictly after it, within STAFF_WORK_MAX_AGE_DAYS, and carrying no
// OTHER call's fingerprint (a booking sourced from another call answers
// that call's ask — the same line notConfirmedClaimedBookings draws). A
// follow-up child or a series occurrence is the system's, never the
// booking staff made.
function staffBookingsAfterCard(item, mine) {
  return mine.filter((v) => !v.parent_service_id && !v.recurring_parent_id
    && strictlyAfter(v.created_at, item.created_at)
    && ageDays(item.created_at, toDate(v.created_at) || new Date(NaN)) <= STAFF_WORK_MAX_AGE_DAYS
    && (!v.source_call_log_id || String(v.source_call_log_id) === String(item.call_log_id))
    // The card's own date / hour / blackout signals still bind (the service
    // does not): a CONFIRMED hour the booking misses, or a day the caller
    // excluded, leaves the appointment the call agreed on unbooked.
    && withinRequestedTiming(item, v));
}

// Is this property the premise the card was FILED against: its on-file
// snapshot keys to the same street (a non-null house-number key), the same
// unit, and agrees on locality (ZIP, else city — a snapshot or property
// carrying neither cannot show it). A card with no snapshot fails closed.
function filedAgainstProperty(item, property) {
  const snap = onFileAddress(item);
  const key = addressKey(snap?.address_line1);
  if (!key || key !== addressKey(property.address_line1)) return false;
  if (unitOf(snap.address_line1, snap.address_line2) !== unitOf(property.address_line1, property.address_line2)) return false;
  const zip = zip5(snap.zip);
  if (zip || zip5(property.zip)) return zip === zip5(property.zip);
  return Boolean(cityKey(snap.city)) && cityKey(snap.city) === cityKey(property.city);
}

// Is a booking at the account's ONLY active property: pointing at it, or
// pointing at nothing (staff booked the account's one address by hand) —
// and in either case never STAMPED to another address. A stamp that cannot
// be keyed (no house number) or names another street, locality or unit is not
// evidence of this property.
function visitAtSoleProperty(visit, property) {
  if (!property) return false;
  if (visit.service_address_line1) {
    const key = addressKey(visit.service_address_line1);
    if (!key || key !== addressKey(property.address_line1)) return false;
    // The stamp must CARRY a locality and agree with the property's: both
    // ZIPs when either side has one, else the city. A street-only stamp, or
    // one naming another city, loses even when property_id points here.
    const zip = zip5(visit.service_address_zip);
    if (zip || zip5(property.zip)) {
      if (zip !== zip5(property.zip)) return false;
    } else if (!cityKey(visit.service_address_city) || cityKey(visit.service_address_city) !== cityKey(property.city)) return false;
    if (unitOf(visit.service_address_line1, visit.service_address_line2) !== unitOf(property.address_line1, property.address_line2)) return false;
  }
  if (visit.property_id) return String(visit.property_id) === String(property.id);
  return true;
}

// not_confirmed cards, address cards, and every card whose call CONFIRMED
// an appointment (the confirmed-unbooked guard is answered only by a
// booking matching the card's snapshotted ask).
const needsBooking = (i) => i.reason_code === 'not_confirmed' || cardSchedulingStatus(i) === 'confirmed';

// The facts the booking arms share, gathered once per batch: every card
// that needs a booking, its customers' ACTIVE properties, their live
// visits, and the not_confirmed contest. Null when no card needs a booking.
async function loadVisitFacts(conn, items) {
  // not_confirmed cards, address cards, and every card whose call CONFIRMED
  // an appointment (the confirmed-unbooked guard is answered only by a
  // booking matching the card's snapshotted ask).
  const visitItems = items.filter((i) => (needsBooking(i) || ADDRESS_MOOT_CODES.has(i.reason_code)) && i.call_customer_id);
  if (!visitItems.length) return null;
  const customerIds = [...new Set(visitItems.map((i) => i.call_customer_id))];
  // ACTIVE rows only — the uniqueness customer-properties'
  // soleActivePropertyId defines; an inactive historical duplicate does
  // not make an account multi-property.
  const propRows = await conn('customer_properties')
    .whereIn('customer_id', customerIds)
    .where('active', true)
    .orderBy('id', 'asc')
    .select('id', 'customer_id', 'address_line1', 'address_line2', 'city', 'zip');
  const places = new Map();
  const activeCount = new Map();
  const soleProperty = new Map(); // customer id → the property row, when exactly one is active
  for (const r of propRows) {
    places.set(String(r.id), { customer_id: r.customer_id, key: addressKey(r.address_line1), line1: r.address_line1, unit: unitOf(r.address_line1, r.address_line2), city: r.city, zip: r.zip });
    activeCount.set(String(r.customer_id), (activeCount.get(String(r.customer_id)) || 0) + 1);
    soleProperty.set(String(r.customer_id), r);
  }
  // The association and address arms need EXACTLY one active property —
  // an account with none (a legacy row whose only address is the customers
  // column) proves as little about WHICH address as one with several
  // (pre-push hook P1 on 12f3c751c).
  for (const [customerId, n] of activeCount) if (n !== 1) soleProperty.delete(customerId);

  // Positive allowlist: a live booking is one that is still going to happen
  // or did happen. cancelled / rescheduled / skipped / no_show rows prove
  // nothing. Children stay in: a completed follow-up child IS a visit at
  // the address (the booking arm filters parents itself).
  const visits = await conn('scheduled_services')
    .whereIn('customer_id', customerIds)
    .whereIn('status', [...LIVE_BOOKING_STATUSES])
    .orderBy('id', 'asc')
    .select('id', 'customer_id', 'source_call_log_id', 'parent_service_id', 'recurring_parent_id', 'status', 'service_type', 'service_category_snapshot', 'scheduled_date',
      'window_start', 'time_window', 'is_recurring', 'created_at', 'completed_at', 'service_address_line1', 'service_address_line2', 'service_address_city', 'service_address_zip', 'property_id');
  // Indexed once — the backlog is cards × a customer's own visits, not
  // cards × every fetched visit.
  const visitsByCustomer = new Map();
  for (const v of visits) {
    const list = visitsByCustomer.get(String(v.customer_id)) || [];
    list.push(v);
    visitsByCustomer.set(String(v.customer_id), list);
  }

  // One booking cannot be evidence that TWO SIBLING not_confirmed cards
  // (same customer) each got their own appointment — see
  // computeContestedNotConfirmedIds. Computed once over EVERY not_confirmed
  // card in this batch, bare or service-specific (two rounds of edge cases
  // on the bare-only version — a service-specific sibling, and a booking
  // whose source_call_log_id pointed at that sibling's own call — showed
  // the chokepoint itself was too narrow), not per item, so a contest is
  // caught however the sweep chunked the backlog. visitItems is OPEN-only
  // (loadCandidateItems / loadEvidence's candidates filter both restrict to
  // it), but a HUMAN-CLAIMED sibling (status in_progress) can still be the
  // card the booking actually answers — it must count as a claimant too,
  // or the open sibling would auto-close on evidence that belongs to the
  // claimed one (codex pre-push P1, 2026-09-26). Loaded separately and used
  // ONLY for this contest check: never added to visitItems, never made
  // sweep-eligible, never flagged itself.
  const openNotConfirmed = visitItems.filter((i) => i.reason_code === 'not_confirmed');
  const inProgressSiblings = openNotConfirmed.length
    ? await loadInProgressNotConfirmedSiblings(conn, customerIds)
    : [];
  // `null` means the lookup FAILED, not that no in_progress sibling
  // exists — an empty result and an unknown one are not the same claim,
  // and treating a failure as "safe to proceed" would let a not_confirmed
  // card resolve on a booking that might belong to a sibling this lookup
  // simply couldn't see (codex pre-push P1, round 3). Fail the WHOLE batch
  // closed for this evidence arm rather than guess card by card.
  const contestedNotConfirmed = inProgressSiblings === null
    ? new Set(openNotConfirmed.map((i) => i.id))
    : computeContestedNotConfirmedIds([...openNotConfirmed, ...inProgressSiblings], visitsByCustomer, places, soleProperty);
  return { visitItems, openNotConfirmed, visitsByCustomer, places, soleProperty, contestedNotConfirmed };
}

// Booking evidence for the not_confirmed / address arms.
function loadVisitEvidence(facts, flag, { ignoreGate = false } = {}) {
  if (!facts) return;
  const { visitItems, visitsByCustomer, places, soleProperty, contestedNotConfirmed } = facts;
  const singleProperty = (customerId) => soleProperty.has(String(customerId));
  for (const item of visitItems) {
    const mine = visitsByCustomer.get(String(item.call_customer_id)) || [];
    // At VERDICT time (ignoreGate) the association path is admitted for a
    // multi-property account too: the booking's own stamped address has
    // to match the approved premise there, so the single-property guard
    // (a nightly-sweep safety margin) would only file a duplicate task
    // for an appointment that exists (codex #4666 r24 P1).
    if (needsBooking(item) && (item.reason_code !== 'not_confirmed' || !contestedNotConfirmed.has(item.id))
      && bookingCoversRequest(item, mine, { singleProperty: ignoreGate || singleProperty(item.call_customer_id), places })) {
      flag(item.id, 'booking_after_card');
    }
    if (ADDRESS_MOOT_CODES.has(item.reason_code) && singleProperty(item.call_customer_id)) {
      // Address cards: a visit COMPLETED after the card, positively at the
      // on-file address, for a single-property customer. The classifier
      // adds the heard-address ↔ on-file match.
      const done = mine.some((v) => v.status === 'completed'
        && strictlyAfter(v.completed_at, item.created_at)
        && visitAtOnFileAddress(item, v, places));
      if (done) flag(item.id, 'visit_completed_at_address');
    }
  }
}

// A hand-made booking on a single-property account that names no property
// and no address is the account's one address: give it that property so the
// address binding (bookingAtReadings) can judge it like any stamped booking.
const withSoleProperty = (visit, property) => (property && !visit.property_id && !visit.service_address_line1
  ? { ...visit, property_id: property.id } : visit);

// not_confirmed → a booking staff made WITHOUT a call link, answering the
// card's own snapshotted ask (bookingCoversRequest's service, cadence,
// window, hour and address binding; handMade admits a booking carrying no
// call id). Single claimant: the contest check, in-progress siblings
// included, plus the customer's one open card.
async function loadStaffBookedEvidence(conn, facts, flag) {
  if (!facts?.openNotConfirmed.length) return;
  const { openNotConfirmed, visitsByCustomer, places, soleProperty, contestedNotConfirmed } = facts;
  const claimants = await loadCardClaimants(conn, [...new Set(openNotConfirmed.map((i) => i.call_customer_id))], 'not_confirmed');
  for (const item of openNotConfirmed) {
    const customer = String(item.call_customer_id);
    const sole = soleProperty.get(customer);
    const staffMade = staffBookingsAfterCard(item, (visitsByCustomer.get(customer) || []).map((v) => withSoleProperty(v, sole)));
    if (!contestedNotConfirmed.has(item.id) && soleClaimant(item, claimants, openNotConfirmed)
      && bookingCoversRequest(item, staffMade, { singleProperty: Boolean(sole), places, handMade: true })) {
      flag(item.id, 'staff_booked_after_card');
    }
  }
}

// Address cards → a booking staff made at the account's only property after
// the card, when that property is the one the card was FILED against (street
// key, unit and locality all agree with its on-file snapshot — a record
// moved or re-unitted since filing proves nothing). A card with no snapshot
// cannot show which premise it asked about and stays held.
function loadStaffAddressEvidence(facts, flag) {
  if (!facts) return;
  const { visitItems, visitsByCustomer, soleProperty } = facts;
  for (const item of visitItems.filter((i) => ADDRESS_MOOT_CODES.has(i.reason_code))) {
    const customer = String(item.call_customer_id);
    const sole = soleProperty.get(customer);
    if (sole && filedAgainstProperty(item, sole)
      && staffBookingsAfterCard(item, visitsByCustomer.get(customer) || []).some((v) => visitAtSoleProperty(v, sole))) {
      flag(item.id, 'staff_booked_at_account_address');
    }
  }
}

// booking_time_conflict / booking_out_of_hours → the visit the card names
// (payload.scheduled_service_id, and the +14d follow-up child when the card
// records one) is this call's own booking (source_call_log_id = the call for
// the primary) and is done: completed, or its ET day is before today with the
// visit still live (LIVE_BOOKING_STATUSES: never cancelled / rescheduled /
// skipped / no_show). A card that names no visit, a visit that is gone or
// belongs to another call, or one visit still ahead keeps the card.
async function loadSlotNoteVisitEvidence(conn, items, flag, now) {
  const idOf = (v) => (v === undefined || v === null || v === '' ? null : String(v));
  const wanted = new Map(); // card id -> { primary, followUp, tags }
  for (const item of items) {
    const payload = BOOKING_SLOT_NOTE_CODES.has(item.reason_code) && item.status === 'open' ? (parseMaybeJson(item.payload) || {}) : null;
    const primary = idOf(payload?.scheduled_service_id);
    if (!primary) continue;
    // Which of the call's visits the card is about (Codex #6347 r3): the
    // conflict rows tag each clash 'primary' or 'follow_up'; a card with no
    // tags (an out-of-hours note, an in-transaction fallback row) is about the
    // primary only.
    const tags = new Set([].concat(payload.conflicting_visits || []).map((v) => v?.overlaps_visit || 'primary'));
    // Time-sanity warnings are about the primary's slot, beside any clash tags.
    if ([].concat(payload.time_sanity_flags || []).length) tags.add('primary');
    wanted.set(item.id, { primary, followUp: idOf(payload.follow_up?.scheduled_service_id), tags: tags.size ? tags : new Set(['primary']) });
  }
  if (!wanted.size) return;
  const ids = [...new Set([...wanted.values()].flatMap((w) => [w.primary, w.followUp].filter(Boolean)))];
  const rows = await conn('scheduled_services').whereIn('id', ids).select('id', 'status', 'scheduled_date', 'source_call_log_id');
  const byId = new Map(rows.map((r) => [String(r.id), r]));
  const today = etCalendarDayOf(now);
  const done = (v) => Boolean(v) && (v.status === 'completed'
    || (LIVE_BOOKING_STATUSES.has(v.status) && toDate(v.scheduled_date) && etCalendarDayOf(v.scheduled_date) < today));
  for (const item of items) {
    const w = wanted.get(item.id);
    // The primary proves the card is this call's booking; only the visits the
    // card names must be done. A follow-up clash with no follow-up id on the
    // card cannot be checked (byId.get(null) is undefined), so it stays open.
    const primary = w && byId.get(w.primary);
    if (!primary || String(primary.source_call_log_id) !== String(item.call_log_id)) continue;
    const named = [...w.tags].map((t) => (t === 'follow_up' ? byId.get(w.followUp) : primary));
    if (named.every(done)) flag(item.id, 'slot_note_visit_done');
  }
}

// Per-item proof map for the evidence rules — the four arms above over the
// open evidence-coded cards. Empty when the evidence gate is off.
// `ignoreGate`: the verdict-time coverage check (admin-triage
// settleHeldConflictCard) must see a matching booking whether or not the
// NIGHTLY evidence resolution is switched on — with the gate off an
// empty map filed a duplicate booking task for an appointment that
// already existed (codex #4666 r22 P1).
async function loadEvidence(conn, items, { ignoreGate = false, now = new Date() } = {}) {
  const evidence = new Map();
  const { isEnabled } = require('../config/feature-gates');
  const flag = (id, key) => {
    const cur = evidence.get(id) || {};
    cur[key] = true;
    evidence.set(id, cur);
  };
  // callback_spam evidence runs independently: the verdict's fallback must not
  // hide behind the general evidence gate.
  await loadCallbackSpamEvidence(conn, items.filter((i) => i.status === 'open'), flag);
  // Ungated too: with the evidence gate off, the moot and age rules still run and must still leave a mismatch alone.
  const addressCards = items.filter((i) => i.status === 'open' && ADDRESS_CONFIRMATION_REASONS.includes(i.reason_code));
  const mismatched = await mismatchedCallIds(conn, addressCards.map((i) => i.call_log_id));
  for (const card of addressCards) if (mismatched.has(card.call_log_id)) flag(card.id, 'address_mismatch');
  if (!ignoreGate && !isEnabled('triageAutoResolveEvidence')) return evidence;
  const candidates = items.filter((i) => EVIDENCE_CODES.has(i.reason_code) && i.status === 'open');
  if (!candidates.length) return evidence;
  try {
    stampSpecificServiceKeys(candidates, await conn('services').select('service_key', 'name', 'engine_keys', 'is_active'));
  } catch (e) {
    logger.warn(`[triage-auto-resolve] catalog read for specific-service keys skipped: ${e.message}`);
  }
  await loadEstimateEvidence(conn, candidates, flag);
  await loadPromiseEvidence(conn, candidates, flag);
  await loadStaffEstimateEvidence(conn, candidates, flag);
  await loadEmailEvidence(conn, candidates, flag);
  await loadUnambiguousEmailEvidence(conn, candidates, flag);
  await loadContactEvidence(conn, candidates, flag);
  await loadSlotNoteVisitEvidence(conn, candidates, flag, now);
  const visitFacts = await loadVisitFacts(conn, candidates);
  loadVisitEvidence(visitFacts, flag, { ignoreGate });
  await loadStaffBookedEvidence(conn, visitFacts, flag);
  loadStaffAddressEvidence(visitFacts, flag);
  return evidence;
}

// The per-run cap (MAX_TRANSITIONS_PER_RUN), spent on the moot / evidence /
// age rules first: a large quiet_aged backlog drains over several nights and
// never crowds out a card an evidence rule can close. Order inside each group
// is kept.
function capDecisions(decisions, cap = MAX_TRANSITIONS_PER_RUN) {
  const ordered = [
    ...decisions.filter((d) => d.rule !== QUIET_AGED_RULE),
    ...decisions.filter((d) => d.rule === QUIET_AGED_RULE),
  ];
  return { applied: ordered.slice(0, cap), deferred: Math.max(0, ordered.length - cap) };
}

// Dry run for the quiet_aged rule. Reads the same candidate rows and runs the
// same classifier as the nightly sweep, so an evidence rule that would win for
// a card is honored; writes NOTHING. Returns counts by reason code and
// severity, the total, and how many the next run would apply under the cap.
// `ignoreGate` evaluates the evidence rules even when
// GATE_TRIAGE_AUTO_RESOLVE_EVIDENCE is off in this process (the stricter view:
// fewer cards left for quiet_aged).
async function planQuietAged({ now = new Date(), ignoreGate = false } = {}) {
  const items = await loadCandidateItems(db);
  const evidence = await loadEvidence(db, items, { now, ignoreGate });
  const byReason = {};
  let total = 0;
  let otherRules = 0;
  for (const item of items) {
    const decision = classifyTriageItem(item, { evidence }, { now });
    if (!decision) continue;
    if (decision.rule !== QUIET_AGED_RULE) { otherRules += 1; continue; }
    total += 1;
    const bucket = byReason[item.reason_code] || (byReason[item.reason_code] = { total: 0, bySeverity: {} });
    bucket.total += 1;
    bucket.bySeverity[item.severity] = (bucket.bySeverity[item.severity] || 0) + 1;
  }
  return {
    scanned: items.length, total, otherRulesPending: otherRules, byReason,
    wouldApplyNextRun: Math.max(0, Math.min(total, MAX_TRANSITIONS_PER_RUN - otherRules)),
  };
}

// Is card `a` newer than card `b`? Later created_at, ties by id: the one
// ordering for "a newer card of the same reason" (the rollback planner and
// officeClosedCall). Fails closed: a missing or invalid created_at or id on
// either card is never newer.
function cardIsNewer(a, b) {
  const at = (v) => (v ? new Date(v).getTime() : NaN);
  const ta = at(a?.created_at);
  const tb = at(b?.created_at);
  if (Number.isNaN(ta) || Number.isNaN(tb) || a.id == null || b.id == null) return false;
  return ta > tb || (ta === tb && String(a.id) > String(b.id));
}

// Rollback support. Which of the dismissed quiet_aged rows can go back to
// 'open': never two rows for one (call, reason) (the open-unique index allows
// one), and never one that a newer card of the same reason on the same call
// supersedes, whatever that card's status (a reprocess filed a fresh one after
// the dismissal, and staff may have resolved or dismissed it since: reopening
// the old one would undo that decision; the same rule as
// reopenParentOnCallbackCorrected). A live (open / in_progress) twin always
// blocks. Newest dismissal wins. Pure; `rows` are { id, call_log_id,
// reason_code, created_at, resolved_at }, `twins` every card on those calls
// { id, call_log_id, reason_code, status, created_at }.
function planQuietAgedReopen(rows, twins = []) {
  const key = (r) => `${r.call_log_id}|${r.reason_code}`;
  const at = (v) => (v ? new Date(v).getTime() : 0);
  const byKey = new Map();
  for (const t of twins) byKey.set(key(t), [...(byKey.get(key(t)) || []), t]);
  const supersededBy = (row) => (byKey.get(key(row)) || []).some((t) => t.status === 'open' || t.status === 'in_progress'
    || cardIsNewer(t, row));
  const picked = new Map();
  let skippedSuperseded = 0;
  const newestFirst = [...rows].sort((a, b) => at(b.resolved_at) - at(a.resolved_at));
  for (const row of newestFirst) {
    if (supersededBy(row)) { skippedSuperseded += 1; continue; }
    if (!picked.has(key(row))) picked.set(key(row), row);
  }
  const reopen = [...picked.values()];
  return { reopen, skippedSuperseded, skippedDuplicate: rows.length - skippedSuperseded - reopen.length };
}

// `onlyCallIds` (optional) limits the scan to those calls: the re-plan under
// locks must not touch a call whose lock it does not hold.
async function readQuietAgedReopenPlan(conn, since, onlyCallIds = null) {
  const query = conn('triage_items')
    .where({ status: 'dismissed', resolution_rule: QUIET_AGED_RULE })
    .where('resolved_at', '>=', since);
  if (onlyCallIds) query.whereIn('call_log_id', onlyCallIds);
  const rows = await query.select('id', 'call_log_id', 'reason_code', 'created_at', 'resolved_at');
  const callIds = [...new Set(rows.map((r) => r.call_log_id).filter(Boolean))];
  const twins = callIds.length
    ? await conn('triage_items').whereIn('call_log_id', callIds).select('id', 'call_log_id', 'reason_code', 'status', 'created_at')
    : [];
  return { rows, ...planQuietAgedReopen(rows.filter((r) => r.call_log_id), twins) };
}

// A rollback cutoff must name its zone: 'Z' or '+/-hh:mm'. An offset-less
// time would be read as UTC on the server, not Eastern, and reopen cards
// dismissed hours before the intended window. A Date is accepted as is.
// Throws before any read or write.
const ZONED_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
function parseRollbackSince(since) {
  const date = since instanceof Date ? since : (typeof since === 'string' && ZONED_ISO.test(since.trim()) ? new Date(since.trim()) : null);
  if (!date || Number.isNaN(date.getTime())) {
    throw new Error('since must be an ISO date-time with an explicit zone, for example 2026-11-10T03:00:00-05:00 or 2026-11-10T08:00:00Z');
  }
  return date;
}

// Undo the quiet_aged dismissals closed at or after `since`: status back to
// 'open', resolution fields cleared, call_log.review_status re-synced under
// the same per-call lock and helper the card writers share. A row a person
// closed since (no longer dismissed + quiet_aged) is left alone. Dry run by
// default. Reopened cards restart the 7-day clock (updated_at = now), so turn
// the rule off or expect them to fall off again in a week.
async function reopenQuietAged({ since, apply = false, now = new Date(), conn = db } = {}) {
  const sinceDate = parseRollbackSince(since);
  const plan = await readQuietAgedReopenPlan(conn, sinceDate);
  const byReason = {};
  for (const row of plan.reopen) byReason[row.reason_code] = (byReason[row.reason_code] || 0) + 1;
  const result = {
    found: plan.reopen.length + plan.skippedSuperseded + plan.skippedDuplicate,
    reopenable: plan.reopen.length, skippedSuperseded: plan.skippedSuperseded, skippedDuplicate: plan.skippedDuplicate,
    byReason, reopened: 0,
  };
  if (!apply || !plan.reopen.length) return result;
  result.reopened = await conn.transaction(async (trx) => {
    const callIds = [...new Set(plan.reopen.map((r) => r.call_log_id))].sort();
    for (const callId of callIds) await lockTriageCall(trx, callId);
    // Re-plan under the locks: a card filed since the first read must still win.
    // Only the locked calls: a card dismissed since the first read waits for the next run.
    const fresh = await readQuietAgedReopenPlan(trx, sinceDate, callIds);
    const ids = fresh.reopen.map((r) => r.id);
    if (!ids.length) return 0;
    const updated = await trx('triage_items')
      .whereIn('id', ids)
      .where({ status: 'dismissed', resolution_rule: QUIET_AGED_RULE })
      .update({ status: 'open', resolution_note: null, resolution_source: null, resolution_rule: null, resolved_at: null, updated_at: now })
      .returning('call_log_id');
    for (const callId of new Set(updated.map((r) => r.call_log_id ?? r))) await syncCallReviewStatus(trx, callId, 'resolved');
    return updated.length;
  });
  return result;
}

function ruleAllowedForSweep(decision, only, allowedRules) {
  if (!decision) return false;
  if (only && decision.rule !== only) return false;
  if (allowedRules && !allowedRules.has(decision.rule)) return false;
  return true;
}

async function sweep({ now = new Date(), only = null, callIds = null, allowedRules = null } = {}) {
  const items = await loadCandidateItems(db, null, callIds);
  if (!items.length) return { skipped: false, scanned: 0, applied: 0, deferred: 0, counts: {}, callsSynced: 0 };
  const evidence = await loadEvidence(db, items, { now });

  const decisions = [];
  for (const item of items) {
    const decision = classifyTriageItem(item, { evidence }, { now });
    if (ruleAllowedForSweep(decision, only, allowedRules)) decisions.push({ item, ...decision });
  }
  const { applied, deferred } = capDecisions(decisions);

  // Apply per rule in batched CAS updates (status='open' re-checked at write
  // time — an operator or event-driven resolver may have raced us). Touched
  // calls derive from RETURNING on the successful update only: a decision
  // whose row lost the race must not drive the review_status sync.
  //
  // The whole apply phase — transitions AND the review_status sync — runs in
  // ONE transaction: a crash between them would otherwise strand terminal
  // cards under a call still marked 'open', and the next sweep (which scans
  // only open cards) could never repair the stale aggregate. A failure rolls
  // everything back; the nightly rerun is idempotent.
  const counts = {};
  let callsSynced = 0;
  const itemCallById = new Map(applied.map((d) => [d.item.id, d.item.call_log_id]));
  await db.transaction(async (trx) => {
    // Per-call ADVISORY locks first (sorted), then the triage-row pre-locks
    // — the shared lockTriageCall contract with admin-triage's
    // transitionCore and verdict writers. Ordering our own row locks was
    // not enough: the admin verdict's bulk UPDATE acquires siblings in
    // planner order, so only a common per-call lock taken by BOTH writers
    // before any card write removes the deadlock and the interleaved-count
    // aggregate race.
    //
    // NO other row class is held. The evidence rows (customers, properties,
    // email_messages, scheduled_services, call_log) are re-read fresh below
    // but never FOR UPDATE: there is no verified global lock order across
    // the schedule and customer routes (property-role staging takes
    // customer → call; the on-site prepay switch takes visit → customer),
    // and every row class this sweep once held produced a new AB-BA
    // deadlock against an existing writer (#3811 r9, r12). The ACCEPTED
    // race is the gap between that fresh re-read and the CAS write, inside
    // one nightly job: a contact removal, property edit, bounce,
    // cancellation, or relink committing in those milliseconds is not
    // seen, and its worst case is one card closed as 'auto' that a human
    // would have kept — visible on the Resolved tab's Auto-closed filter
    // and reversible by reopening the card. Do not re-add row locks here
    // without a verified global order.
    const allCallIds = [...new Set(applied.map((d) => d.item.call_log_id))].sort();
    for (const callLogId of allCallIds) {
      await lockTriageCall(trx, callLogId);
    }
    if (allCallIds.length) {
      await trx('triage_items')
        .whereIn('call_log_id', allCallIds)
        .orderBy('id', 'asc')
        .forUpdate()
        .select('id');
    }
    // Re-verify every decision UNDER the call locks from FRESH evidence —
    // the pre-lock classification is a candidate list, not a verdict. The
    // joined card/call/customer rows (a customer soft-deleted, demoted, or
    // stripped of the address/surname since the scan must re-arm its
    // guards) and the evidence arms (booking provenance included) are all
    // reloaded inside the transaction.
    const freshRows = await loadCandidateItems(trx, applied.map((d) => d.item.id));
    const freshById = new Map(freshRows.map((r) => [r.id, r]));
    const freshEvidence = await loadEvidence(trx, freshRows, { now });
    const reverified = applied.filter((d) => {
      const fresh = freshById.get(d.item.id);
      if (!fresh) return false; // no longer open — lost the race
      const again = classifyTriageItem(fresh, { evidence: freshEvidence }, { now });
      return again && again.rule === d.rule && again.action === d.action;
    });
    const touchedCalls = new Map(); // call_log_id -> status we applied last
    for (const rule of Object.keys(RULE_NOTES)) {
      const group = reverified.filter((d) => d.rule === rule);
      if (!group.length) continue;
      const action = group[0].action;
      const status = action === 'resolve' ? 'resolved' : 'dismissed';
      const updatedRows = await trx('triage_items')
        .whereIn('id', group.map((d) => d.item.id))
        .where({ status: 'open' })
        // callback_spam: the parent must still be a settled voicemail AT THE
        // WRITE (no pass holding it, no replacement recording waiting): the
        // evidence read above took no lock on it (see loadCallbackSpamEvidence).
        .modify((q) => {
          if (rule !== 'callback_spam') return;
          const { settledParentSql } = require('./call-commitments');
          q.whereExists(function parentStillSettledVoicemail() {
            this.select(trx.raw('1')).from('call_log as p').whereRaw('p.id = triage_items.call_log_id')
              .whereRaw(settledParentSql('p'))
              .whereRaw("(p.call_outcome = 'voicemail' OR p.answered_by = 'voicemail' OR p.processing_status = 'voicemail')");
          });
        })
        .update({
          status,
          resolution_note: RULE_NOTES[rule],
          resolution_source: 'auto',
          // The stable key the first-touch ledger reads for gate provenance
          // (round-0 audit P1: never the note's wording).
          resolution_rule: rule,
          resolved_at: now,
          updated_at: now,
        })
        .returning('id');
      counts[rule] = updatedRows.length;
      for (const row of updatedRows) {
        const id = row?.id ?? row;
        const callLogId = itemCallById.get(id);
        if (callLogId) touchedCalls.set(callLogId, status);
      }
    }

    // Mirror admin-triage transitionCore's review_status sync: a call with
    // open/in_progress cards remaining stays 'open'; otherwise it takes the
    // status of the transition that cleared it. The sibling rows are already
    // locked by the up-front acquisition above, so a concurrent operator/
    // event-driven transition either committed before our locks (the count
    // sees it) or blocks until we commit (their subsequent count sees our
    // terminal rows) — interleaved counts can no longer strand
    // review_status 'open' on a fully-terminal call.
    for (const [callLogId, appliedStatus] of touchedCalls) {
      const remaining = await trx('triage_items')
        .where({ call_log_id: callLogId })
        .whereIn('status', ['open', 'in_progress'])
        .count({ n: '*' })
        .first();
      const next = Number(remaining?.n || 0) > 0 ? 'open' : appliedStatus;
      await trx('call_log').where({ id: callLogId }).update({ review_status: next, updated_at: now });
      callsSynced += 1;
    }
  });

  const totalApplied = Object.values(counts).reduce((a, b) => a + b, 0);
  logger.info(`[triage-sweep] scanned=${items.length} applied=${totalApplied} deferred=${deferred} rules=${JSON.stringify(counts)} callsSynced=${callsSynced}`);
  return { skipped: false, scanned: items.length, applied: totalApplied, deferred, counts, callsSynced };
}

module.exports = {
  isInspection,
  unambiguousDictationTarget,
  loadUnambiguousEmailEvidence,
  runTriageAutoResolve,
  reconcileSiblingCallsNow,
  EPISODE_SAFE_SWEEP_RULES,
  planQuietAged,
  reopenQuietAged,
  planQuietAgedReopen,
  cardIsNewer,
  parseRollbackSince,
  capDecisions,
  classifyTriageItem,
  hasNewAddressEvidence,
  callSuppliedAddress,
  customerPredatesCall,
  callConfirmedUnbooked,
  cardConfirmedUnbooked,
  surnameCameFromCall,
  heardAddressMatchesOnFile,
  callerPhoneOnFile,
  capturedEmails,
  requestedServiceTokens,
  stampSpecificServiceKeys,
  engineIdentityForCatalogKey,
  serviceTypeMatches,
  estimateCoversAsk,
  deliveredEstimateScope,
  requestedWindow,
  requestedAddressIsOnFile,
  bookingAtRequestedAddress,
  bookingCoversRequest,
  isBareNotConfirmedAsk,
  hasRawServiceAsk,
  notConfirmedClaimedBookings,
  computeContestedNotConfirmedIds,
  visitAtStatedAddress,
  loadEvidence,
  EVIDENCE_CODES,
  LIVE_BOOKING_STATUSES,
  HUMAN_CONTACT_SOURCES,
  ADDRESS_MOOT_CODES,
  ADVISORY_AGE_CODES,
  QUIET_AGE_CODES,
  QUIET_AGE_DAYS,
  QUIET_AGED_RULE,
  ADDRESS_CONFIRMED_RULE,
  RULE_NOTES,
  SPAM_AGE_DAYS,
  ADVISORY_AGE_DAYS,
  MAX_TRANSITIONS_PER_RUN,
  STAFF_WORK_MAX_AGE_DAYS,
  staffBookingsAfterCard,
  visitAtSoleProperty,
  addressKey,
  normalizeHighwayStreet,
  soleClaimant,
  filedAgainstProperty,
};
