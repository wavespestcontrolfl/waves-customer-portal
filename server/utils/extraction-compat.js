/**
 * Compatibility adapter for v1.0.0 nested extraction ↔ old flat format.
 *
 * flatView() maps nested paths to the legacy flat keys so existing helper
 * functions (resolveSchedulableCallService, validatePhoneCallAppointmentCustomer,
 * findCustomerForCallContact, etc.) work with both schema versions during
 * the transition period.
 *
 * isV2Extraction() detects the schema version via meta.schema_version.
 */

function isV2Extraction(extraction) {
  return !!(extraction && extraction.meta && extraction.meta.schema_version);
}

// prices_signature (schema 1.13.0, codex #4722 r1 P1, extended r2
// push-gate P1): price_count alone collapses two extractors that both
// return 2 prices but disagree on the SECONDARY entry's contents — the
// count matches while the actual prices differ. This builds a
// deterministic per-entry signature so replay variance can see that
// disagreement. Order-sensitive by design (prices[0] is always the
// canonical primary, so a reorder is itself a meaningful change).
// Includes stated_by and accepted (a v9 extractor that silently swaps a
// competitor's price from caller to agent, or a legacy accepted-only
// entry's acceptance, must not read as unchanged) and evidence PRESENCE
// only — never the verbatim evidence_quote text itself, which is free
// text and never diffed (matching price_has_evidence's own convention).
function priceEntrySignature(entry) {
  const e = entry || {};
  const fields = ['amount_usd', 'amount_max_usd', 'unit', 'caller_response', 'accepted', 'stated_by', 'prepay_term', 'tier_mentioned']
    .map((key) => (e[key] === null || e[key] === undefined ? '' : String(e[key])));
  const hasEvidence = typeof e.evidence_quote === 'string' && e.evidence_quote.trim() ? '1' : '0';
  return [...fields, hasEvidence].join('|');
}

function pricesSignature(prices) {
  if (!Array.isArray(prices)) return null;
  return prices.map(priceEntrySignature).join(';');
}

// The caller's answer to an estimate Waves already sent (schema 1.31.0).
const ESTIMATE_RESPONSES = new Set(['accepted', 'accepted_with_condition', 'undecided', 'declined']);

// A household safety note (schema 1.30.0) as flat text: a non-empty string, else null.
function safetyNote(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function flatView(extraction) {
  if (!extraction) return {};
  if (!isV2Extraction(extraction)) return extraction;

  const caller = extraction.caller || {};
  const property = extraction.property || {};
  const addr = property.service_address || {};
  const svc = extraction.service_request || {};
  const price = svc.price || {};
  const sched = extraction.scheduling || {};
  const meta = extraction.meta || {};
  const sentiment = extraction.sentiment_and_lead || {};
  const history = extraction.customer_history || {};
  const consent = extraction.consent || {};
  const secondary = canonicalV2Secondary(extraction);

  return {
    first_name: caller.first_name || null,
    last_name: caller.last_name || null,
    email: caller.email || null,
    phone: caller.phone_e164 || null,
    // caller_id_disclaimed / phone_note (schema 1.14.0) — the caller said the
    // incoming ANI is not their own. Tri-state boolean like price_accepted:
    // null (never addressed) is distinct from false, which the model never
    // sets (see the schema description) — a genuine "no" reads as null too.
    // Watched by replay variance (FIELD_GROUPS medium).
    caller_id_disclaimed: typeof caller.caller_id_disclaimed === 'boolean' ? caller.caller_id_disclaimed : null,
    phone_note: caller.phone_note || null,
    // ani_cannot_text / text_phone (schema 1.25.0, owner ruling 2026-10-07) —
    // the line the caller called from cannot take texts and they gave another
    // number for texts. NOT caller_id_disclaimed (that means the number is not
    // theirs). Tri-state like caller_id_disclaimed. Watched by replay variance.
    ani_cannot_text: typeof caller.ani_cannot_text === 'boolean' ? caller.ani_cannot_text : null,
    text_phone: caller.text_phone_e164 || null,
    // sms_declined (schema 1.19.0, codex P1 on #5292) — the dedicated
    // explicit-SMS-refusal field, distinct from sms_consent_given=false
    // ("never asked"). Tri-state like caller_id_disclaimed: null (never
    // judged, including every pre-1.19 row) is distinct from an explicit
    // false. Watched by replay variance (FIELD_GROUPS medium).
    sms_declined: typeof consent.sms_declined === 'boolean' ? consent.sms_declined : null,

    address_line1: addr.street_line_1 || null,
    address_line2: addr.street_line_2 || null,
    city: addr.city || null,
    state: addr.state || null,
    zip: addr.postal_code || null,

    requested_service: svc.primary_service_category || null,
    matched_service: mapServiceCategoryToLegacy(svc.primary_service_category),
    specific_service_name: svc.specific_service_name || null,
    quoted_price: typeof svc.quoted_price_usd === 'number' ? svc.quoted_price_usd : null,
    quote_requested: svc.quote_requested === true,
    quote_promised: svc.quote_promised === true,
    // service_request.price (schema 1.12.0) — ANY price the agent/caller
    // stated on the call, accepted or not; a range, unit, tier, or prepay
    // term. Broader than quoted_price above, which stays accepted-total-only
    // and is unaffected by this. Replay variance watches these (FIELD_GROUPS
    // medium in replay-call-extraction-variance.js) so a v8 extractor that
    // drops or changes an unaccepted/ranged/tiered price cannot go unnoticed
    // by the weekly replay/bake-off (codex #4707 P1).
    price_amount_usd: typeof price.amount_usd === 'number' ? price.amount_usd : null,
    price_amount_max_usd: typeof price.amount_max_usd === 'number' ? price.amount_max_usd : null,
    price_unit: price.unit || null,
    price_accepted: typeof price.accepted === 'boolean' ? price.accepted : null,
    // caller_response (schema 1.13.0, #4707 follow-up) — the explicit signal
    // accepted is now derived from (accepted/declined/no_response/
    // not_at_issue). Watched by replay variance (FIELD_GROUPS medium).
    price_caller_response: price.caller_response || null,
    price_prepay_term: price.prepay_term || null,
    price_tier_mentioned: price.tier_mentioned || null,
    price_stated_by: price.stated_by || null,
    // Presence only: the quote is verbatim free text (never diffed), but a
    // later extractor that keeps the numbers and drops the quote must show
    // up in replay variance (codex #4707 r3).
    price_has_evidence: typeof price.evidence_quote === 'string' && price.evidence_quote.trim() ? true : (price.amount_usd != null ? false : null),
    // prices[] (schema 1.13.0, #4707 follow-up) — one call can state more
    // than one distinct price (a one-time price AND a monthly price); price
    // above stays the single PRIMARY entry so every existing reader keeps
    // working. Only the COUNT is flattened here — each array entry is not
    // flattened individually, per the #4707 follow-up scope.
    price_count: Array.isArray(svc.prices) ? svc.prices.length : null,
    // Content signature (codex #4722 r1 P1) — price_count alone can't tell
    // two 2-price extractions with a differing secondary entry apart.
    // Watched by replay variance (FIELD_GROUPS medium).
    prices_signature: pricesSignature(svc.prices),
    additional_properties: mapAdditionalPropertiesToLegacy(property.additional_properties),
    service_address_occupancy: property.service_address_occupancy || null,
    service_address_is_primary_residence: typeof property.service_address_is_primary_residence === 'boolean'
      ? property.service_address_is_primary_residence
      : null,
    // Whole-building occupancy (schema 1.23.0): the extraction's judgement that
    // the caller owns/leases/occupies the ENTIRE building at the service
    // address. null when absent (every older row). It decides one thing: a
    // business address with no unit is not held for a unit ask
    // (GATE_CALL_BUSINESS_WHOLE_BUILDING_NO_UNIT), so replay variance watches it.
    whole_building_occupancy: typeof property.whole_building_occupancy === 'boolean'
      ? property.whole_building_occupancy
      : null,
    // The extraction's final judgement of the above over the whole call (schema
    // 1.23.0): unhedged, uncorrected, unshared, not a question or a condition.
    whole_building_occupancy_final: typeof property.whole_building_occupancy_final === 'boolean'
      ? property.whole_building_occupancy_final
      : null,
    // Caller-stated unit bedroom count (schema 1.10.0) — the bedroom-band
    // pricing basis; replay variance watches it (FIELD_GROUPS medium).
    bedroom_count: Number.isInteger(property.bedroom_count) ? property.bedroom_count : null,
    // Household safety notes the CALLER stated (schema 1.30.0): children or elderly at the home,
    // areas not to spray, a chemical sensitivity. Trimmed text or null; replay variance watches
    // them (FIELD_GROUPS medium) because the technician's visit brief shows what they file.
    household_children_or_elderly: safetyNote(property.household_children_or_elderly),
    no_spray_areas: safetyNote(property.no_spray_areas),
    chemical_sensitivity_note: safetyNote(property.chemical_sensitivity_note),
    secondary_contact: secondary,
    secondary_contacts: mapSecondaryContactsToLegacy(extraction.secondary_contacts),
    // Flat mirrors of the first other party's on-site flags (schema 1.22.0) so
    // replay variance watches them (FIELD_GROUPS high — they decide whether the
    // recipient gets the opt-in ask). False when absent, like
    // agent_committed_booking.
    secondary_wants_appointment_texts: secondary?.wants_appointment_texts === true,
    secondary_on_site: secondary?.on_site === true,
    // Order-stable per-contact signature over the whole secondary_contacts[]
    // (phone-identity:role:wants-notifications:text-intent:on-site:text-scope, '|'-joined, '' when none;
    // text-scope = the entry's own normalized appointment_texts_scope, schema 1.32.0, which decides
    // whether the person gets every visit's texts or only the booked one's) so a
    // flag flipping on entries 2+ shows in replay variance too (FIELD_GROUPS
    // high). The singleton is ALWAYS fingerprinted first ('S=' entry), then
    // the array: a candidate whose singleton drifts from secondary_contacts[0]
    // (the live resolver reads both) cannot pass replay unnoticed.
    secondary_contacts_consent_signature: (() => {
      // The scope is read from the RAW V2 entry (the flat shape does not carry it).
      const sig = (c, raw) => `${secondaryIdentityKey(c)}:${c.role || 'unknown'}:${c.wants_notifications ? 1 : 0}:${c.wants_appointment_texts ? 1 : 0}:${c.on_site ? 1 : 0}:${appointmentTextsScope(raw && raw.appointment_texts_scope)}`;
      // The same entries mapSecondaryContactsToLegacy keeps (empty shells drop, cap 3), each with its raw entry.
      const rawList = Array.isArray(extraction.secondary_contacts) ? extraction.secondary_contacts : [];
      const list = rawList.map((raw) => [mapSecondaryContactToLegacy(raw), raw]).filter(([c]) => c).slice(0, 3);
      // The RAW singleton (not the canonical merge, which falls back to the
      // array mirror): its own drift is what the 'S=' entry watches.
      const rawSingle = mapSecondaryContactToLegacy(extraction.secondary_contact);
      return [...(rawSingle ? [`S=${sig(rawSingle, extraction.secondary_contact)}`] : []), ...list.map(([c, raw]) => sig(c, raw))].join('|');
    })(),

    appointment_confirmed: sched.status === 'confirmed',
    preferred_date_time: sched.confirmed_start_at || null,
    proposed_start_at: sched.proposed_start_at || null,
    agent_committed_booking: sched.agent_committed_booking === true,
    caller_accepted_slot: sched.caller_accepted_slot === true,
    moved_appointment_date: sched.moved_appointment_date || null,
    // Verbatim-words fields (schema 1.17.0) that the reschedule applier
    // checks against their evidence quotes instead of parsing speech.
    agreed_slot_words: sched.agreed_slot_words || null,
    moved_appointment_words: sched.moved_appointment_words || null,
    // Language judgements (schema 1.20.0): tri-state, null = not judged, which
    // the reschedule applier fails closed on.
    definite_commitment: typeof sched.definite_commitment === 'boolean' ? sched.definite_commitment : null,
    relative_date_used: typeof sched.relative_date_used === 'boolean' ? sched.relative_date_used : null,
    moved_appointment_relative_date_used: typeof sched.moved_appointment_relative_date_used === 'boolean'
      ? sched.moved_appointment_relative_date_used : null,
    // Commercial dictated booking judgements (schema 1.21.0): tri-state, null =
    // not judged, which the path fails closed on.
    price_offered_by_staff: typeof svc.price_offered_by_staff === 'boolean' ? svc.price_offered_by_staff : null,
    price_accepted_by_caller: typeof svc.price_accepted_by_caller === 'boolean' ? svc.price_accepted_by_caller : null,
    price_is_final: typeof svc.price_is_final === 'boolean' ? svc.price_is_final : null,
    // Whole-call judgement that ANY price came up (schema 1.24.0): null when absent (every older
    // row). The no-price assessment booking (GATE_CALL_COMMERCIAL_ASSESSMENT_BOOKING) needs exactly
    // false, so replay variance watches it.
    price_discussed: typeof svc.price_discussed === 'boolean' ? svc.price_discussed : null,
    // The billing plan the CALLER chose for a recurring plan (schema 1.29.0): null when absent
    // (every older row) or not one of the two plans. A claim only; the pinned caller quote decides.
    billing_choice: svc.billing_choice === 'annual_prepay' || svc.billing_choice === 'per_application'
      ? svc.billing_choice : null,
    // The caller's answer to an estimate Waves already sent (schema 1.31.0): null when absent
    // (every older row) or not one of the four answers. A claim only; nothing reads it yet.
    estimate_response: ESTIMATE_RESPONSES.has(svc.estimate_response) ? svc.estimate_response : null,
    staff_accepted_proposed_slot: typeof sched.staff_accepted_proposed_slot === 'boolean' ? sched.staff_accepted_proposed_slot : null,
    selected_day_words: typeof sched.selected_day_words === 'string' ? sched.selected_day_words : null,
    follow_up_visit_mentioned: sched.follow_up_mentioned === true,
    follow_up_date_time: sched.follow_up_start_at || null,

    is_voicemail: meta.is_voicemail || false,
    is_spam: meta.is_spam || false,

    sentiment: sentiment.sentiment || null,
    lead_quality: mapLeadQualityToLegacy(sentiment.lead_quality),
    pain_points: (sentiment.objections_raised || []).join('; ') || null,
    call_summary: meta.call_summary || null,

    _v2: extraction,
  };
}

// V2 property.additional_properties entries → the legacy flat shape the
// processor's multi-property persistence expects (same keys as the V1
// extraction's additional_properties). Entries without a street are dropped —
// there is nothing to record or dedup against without one.
function mapAdditionalPropertiesToLegacy(entries) {
  if (!Array.isArray(entries)) return [];
  return entries
    .filter((p) => p && typeof p === 'object' && String(p.street_line_1 || '').trim())
    .map((p) => ({
      address_line1: p.street_line_1,
      address_line2: p.street_line_2 || null,
      city: p.city || null,
      state: p.state || null,
      zip: p.postal_code || null,
      is_rental: p.occupancy === 'rental_investment',
      // Full role classification (1.9.0) — is_rental above stays for legacy
      // consumers; property-role staging reads these two.
      occupancy: p.occupancy || null,
      is_primary_residence: typeof p.is_primary_residence === 'boolean' ? p.is_primary_residence : null,
      property_type: p.property_type || null,
      notes: p.notes || null,
    }));
}

// V2 secondary_contact → the legacy flat shape the processor's secondary-
// contact persistence expects (same keys as the V1 extraction's
// secondary_contact). An entry with no name, phone, or email is dropped —
// there is nothing to persist or review without one.

// The singleton secondary_contact and secondary_contacts[0] are usually the
// same person written twice. They count as one only when the two V2 shapes
// positively agree on identity (shared phone, email, or full name) and neither
// states a conflicting phone/email: otherwise one person's flags must never
// attach to the other (pre-push codex P1).
function sameV2Person(a, b) {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const last10 = (v) => String(v || '').replace(/\D/g, '').slice(-10);
  const norm = (v) => String(v || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const nameOf = (c) => norm(c.name_full) || norm([c.first_name, c.last_name].filter(Boolean).join(' '));
  // CONFLICTS veto first: two shapes that both state a phone or an email and
  // DISAGREE are different people even when the names coincide.
  if (a.phone_e164 && b.phone_e164 && last10(a.phone_e164) !== last10(b.phone_e164)) return false;
  if (a.email && b.email && norm(a.email) !== norm(b.email)) return false;
  if (a.phone_e164 && b.phone_e164 && last10(a.phone_e164) === last10(b.phone_e164)) return true;
  if (a.email && b.email && norm(a.email) === norm(b.email)) return true;
  const an = nameOf(a); const bn = nameOf(b);
  return !!an && an === bn && an.includes(' ');
}

// The singleton and secondary_contacts[0] mirror each other, and a model may put
// the on-site flags on only ONE of the two shapes. When they are the same
// person (sameV2Person) the canonical contact ORs the flags, BEFORE any V1/V2
// merge or replay fingerprint. A different person in entry 0 never lends its
// flags.
function canonicalV2Secondary(extraction) {
  const single = mapSecondaryContactToLegacy(extraction?.secondary_contact);
  const first = extraction?.secondary_contacts?.[0];
  const mirror = mapSecondaryContactToLegacy(first);
  // Array-only payload: the mirror IS the canonical contact (flags kept).
  if (!single) return mirror;
  if (!mirror) return single;
  // A singleton with NO phone / email of its own also pairs with a mirror of
  // the same (even one-word) name, or one whose full name starts with it
  // ("John" / "John Smith") — nothing on it can conflict; otherwise the
  // strict same-person rule applies.
  const nameOf = (c) => [c.first_name, c.last_name].filter(Boolean).join(' ').trim().toLowerCase();
  const sparseSameName = !single.phone && !single.email && !!nameOf(single)
    && (nameOf(single) === nameOf(mirror) || nameOf(mirror).startsWith(`${nameOf(single)} `));
  if (!sparseSameName && !sameV2Person(extraction.secondary_contact, first)) return single;
  // Same person: the mirror fills any field the singleton left empty or
  // 'unknown' (a name-only singleton with the phone on the mirror keeps the
  // phone; an 'unknown' role takes the mirror's tenant / home_buyer), and the
  // flags OR together.
  const filled = { ...single };
  for (const [k, v] of Object.entries(mirror)) {
    if ([null, undefined, '', 'unknown'].includes(filled[k])) filled[k] = v;
  }
  // A flag rides only with the role of the shape that stated it: a mirror
  // whose (specific) role conflicts with the canonical one lends no flags —
  // a same-phone 'lender' mirror never makes a 'spouse_partner' singleton
  // on-site (fail closed).
  const mirrorFlagsCarry = mirror.role === filled.role;
  return {
    ...filled,
    wants_appointment_texts: single.wants_appointment_texts || (mirrorFlagsCarry && mirror.wants_appointment_texts),
    on_site: single.on_site || (mirrorFlagsCarry && mirror.on_site),
  };
}

// Stable identity of a secondary contact for replay signatures: phone last-10,
// else lowercased email, else normalized full name, else ''. Binds each entry
// to WHO it is about, so two runs that swap flags between two people (or
// reorder them) read as variance.
function secondaryIdentityKey(c) {
  const phone = String(c?.phone || '').replace(/\D/g, '').slice(-10);
  if (phone) return phone;
  const email = String(c?.email || '').trim().toLowerCase();
  if (email) return email;
  return [c?.first_name, c?.last_name].map((v) => String(v || '').trim().toLowerCase()).filter(Boolean).join(' ').replace(/\s+/g, ' ');
}

// Schema 1.32.0 secondary_contact(s).appointment_texts_scope, read from the V2 entry itself (the flat V1 shape above does not
// carry it). Anything but the two explicit answers
// (missing, null, a typo, another type) is "unspecified": the owner ruling of 2026-11-25 reads that as
// every visit, and only an explicit "this_visit" limits the person to the booked visit.
const APPOINTMENT_TEXTS_SCOPES = ['ongoing', 'this_visit'];
function appointmentTextsScope(value) {
  return APPOINTMENT_TEXTS_SCOPES.includes(value) ? value : 'unspecified';
}

function mapSecondaryContactToLegacy(contact) {
  if (!contact || typeof contact !== 'object') return null;
  // A V2 contact can arrive with only name_full populated ("Joseph Haught"
  // unsplit) — derive first/last from it so the name survives the flat
  // mapping instead of producing an unnamed (or dropped) contact.
  let firstName = contact.first_name || null;
  let lastName = contact.last_name || null;
  if (!firstName && !lastName && String(contact.name_full || '').trim()) {
    const parts = String(contact.name_full).trim().split(/\s+/);
    firstName = parts[0];
    lastName = parts.slice(1).join(' ') || null;
  }
  const mapped = {
    first_name: firstName,
    last_name: lastName,
    phone: contact.phone_e164 || null,
    email: contact.email || null,
    role: contact.role || 'unknown',
    wants_notifications: contact.wants_notifications === true,
    // On-site flags (schema 1.22.0): strict booleans, false when the extraction
    // lacks them (older V2 rows). They only trigger the recipient opt-in ASK
    // (call-recording-processor onSiteOptinAskTrigger); consent is the
    // recipient's own YES.
    wants_appointment_texts: contact.wants_appointment_texts === true,
    on_site: contact.on_site === true,
    is_billing_party: contact.is_billing_party === true,
    notes: contact.notes || null,
  };
  if (!mapped.first_name && !mapped.last_name && !mapped.phone && !mapped.email) return null;
  return mapped;
}

// 1.4.0 array — every entry through the same single-contact mapper; empty
// shells drop; hard cap 3 (the slot budget).
function mapSecondaryContactsToLegacy(list) {
  if (!Array.isArray(list)) return [];
  return list.map(mapSecondaryContactToLegacy).filter(Boolean).slice(0, 3);
}

function mapServiceCategoryToLegacy(category) {
  if (!category) return null;
  const map = {
    pest_general: 'General Pest Control',
    termite: 'Termite Inspection',
    rodent: 'Rodent Control',
    mosquito: 'Mosquito Control',
    stinging_insect: null,
    lawn_care: 'Lawn Care',
    palm_injection: 'Tree & Shrub Care',
    bed_bug: 'Bed Bug Treatment',
    wdo: 'WDO Inspection',
    exclusion: 'Rodent Control',
    inspection_only: null,
    bundled_waveguard: 'General Pest Control',
    other: null,
  };
  return map[category] || null;
}

function mapLeadQualityToLegacy(quality) {
  if (!quality) return null;
  const map = {
    hot: 'hot',
    warm: 'warm',
    cold: 'cold',
    tire_kicker: 'cold',
    wrong_number: 'spam',
    spam_or_solicitation: 'spam',
    out_of_service_area: 'cold',
  };
  return map[quality] || null;
}

// The V1 extractor's parse-failure stub summary. Exported so the processor's
// stub and the adoption layer's replace-the-sentinel rule can never drift.
const EXTRACTION_INVALID_JSON_SUMMARY = 'AI extraction returned invalid JSON';

// V2 sentiment enum is a superset of the legacy one; downstream readers
// (call_log.sentiment, lead activity metadata) only know the legacy values.
const LEGACY_SENTIMENTS = new Set(['positive', 'neutral', 'negative', 'frustrated']);
function mapSentimentToLegacy(sentiment) {
  if (!sentiment) return null;
  if (LEGACY_SENTIMENTS.has(sentiment)) return sentiment;
  const map = { angry: 'frustrated', urgent_distress: 'frustrated', confused: 'neutral' };
  return map[sentiment] || null;
}

// V2 call_nature → the legacy call_type enum (new_inquiry / existing_customer_* /
// complaint / billing / spam / wrong_number / voicemail / other). Vendor pitches
// and robocalls fold into legacy 'spam' exactly as the V1 prompt defines it.
function mapCallNatureToLegacy(nature) {
  if (!nature) return null;
  const map = {
    new_lead: 'new_inquiry',
    existing_customer_service: 'existing_customer_service',
    existing_customer_scheduling: 'existing_customer_scheduling',
    billing_question: 'billing',
    vendor_or_partner: 'spam',
    job_applicant: 'other',
    spam_solicitation: 'spam',
    robocall: 'spam',
    wrong_number: 'wrong_number',
    voicemail_message: 'voicemail',
    silent_or_noise: 'voicemail',
    other: 'other',
  };
  return map[nature] || null;
}

// ── V2-PRIMARY adoption (owner promotion 2026-07-23) ──
// When the V2 extraction is VALID, its values drive the pipeline's canonical
// writes (customer / lead / scheduling inputs) instead of only gating them.
// Before this, a V1 parse failure produced a null-name stub and the whole
// downstream chain (customer → lead → appointment → confirmation SMS)
// silently no-oped even when V2 had captured everything (2026-07-23 incident:
// a booked 8 AM recurring-service call produced no record at all).
//
// The merged object keeps the legacy FLAT shape — legacy keys only, the
// nested V2 object never leaks into canonical ai_extraction (shadow-mode
// reader contract). `etWallClock` is injected by the processor
// (v2IsoToEtWallClock) so this module stays dependency-free.
//
// Adoption tiers, deliberately asymmetric:
//   • v2-wins — service address, scheduling verdict (+ demotion of a V1
//     'confirmed' the V2 leg affirmatively rejects), quoted price. The
//     enforce gate already treats V2 as authoritative for these.
//   • identity — V2 fills an empty V1 name; on a CONFLICT the V2 name wins
//     only at caller.name_confidence ≥ 0.9 (the V2 prompt decodes
//     spelled-out names; below that, V1 wins unmerged — same anti-chimera
//     rule as resolveCallSecondaryContact).
//   • OR flags — is_spam / is_voicemail / quote flags: a true from either
//     leg wins; a V2 false never un-flags V1 (fail-safe direction).
//   • fill-gap — narrative + contact channels (summary, sentiment, lead
//     quality, service labels, call_type/is_lead, email, spoken phone): V1
//     keeps its value when present. email only fills the gap so the
//     dictation/arbiter/ownership lanes downstream keep final say; phone
//     adopts only a SPOKEN callback number, never a caller-ID echo.
//     matched_service is fill-gap ON PURPOSE — the deterministic
//     recurring-intent backstop (owner rule) already ran on the V1 value,
//     and the enforce path re-adopts + re-asserts it for approved bookings.
//   • email DISAGREEMENT is the one exception to fill-gap's "V1 present
//     wins" rule (owner ruling, 2026-09-25 — call 78798d5c: a spelled-out
//     email had one letter drop between the two legs, e.g. V1 heard
//     "janedoee@example.com", V2 heard the correct "janedoe@example.com",
//     and plain fill-gap let V1's wrong spelling win onto the customer
//     record — a same-day call had the reverse, V1 right and V2 wrong).
//     Neither extractor's spelled-letter guess is trustworthy over the
//     other, so when BOTH are present and normalize (trim + lowercase) to
//     DIFFERENT values, merged.email is nulled and BOTH raw candidates ride
//     on merged.email_candidates for the read-back card — never picked
//     here. Equal-normalized values, V1-only, and V2-only are unaffected.
const { concreteServiceText } = require('./workable-lead-signal');

const V2_CATEGORY_COARSE_ALIASES = {
  pest_general: 'General Pest Control',
  rodent: 'Rodent Control',
  mosquito: 'Mosquito Control',
  lawn_care: 'Lawn Care',
  stinging_insect: 'General Pest Control',
  exclusion: 'Rodent Control',
  palm_injection: 'Tree & Shrub Care',
};

function coarseAliasForV2Category(v2Category) {
  return V2_CATEGORY_COARSE_ALIASES[v2Category] || null;
}

function nonAssessmentServiceLabel(value) {
  const s = concreteServiceText(value);
  return s && !/^waves\s+assessment$/i.test(s) ? s : null;
}

function preciseV2ServiceLabel(v1Specific, flatSpecific, v2CategoryLabel) {
  const v1Pick = nonAssessmentServiceLabel(v1Specific);
  const v2Pick = nonAssessmentServiceLabel(flatSpecific);
  if (v1Pick && v1Pick.toLowerCase() !== (v2Pick || '').toLowerCase()) return null;
  return v2Pick || v2CategoryLabel || null;
}

function adoptV2PrimaryFields(extracted = {}, v2Extraction = null, { etWallClock, callerPhone = null } = {}) {
  const adoptedFields = [];
  if (!isV2Extraction(v2Extraction)) return { merged: extracted, adoptedFields };

  const flat = flatView(v2Extraction);
  const merged = { ...extracted };
  const caller = v2Extraction.caller || {};
  const sched = v2Extraction.scheduling || {};
  const toWallClock = typeof etWallClock === 'function'
    ? etWallClock
    : (v) => {
      const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?(?:[+-]\d{2}:?\d{2})?$/.exec(String(v || '').trim());
      return m ? m[1] : null;
    };

  const has = (v) => !(v === null || v === undefined || (typeof v === 'string' && !v.trim()));
  // A V1 parse-failure stub carries the sentinel summary AND a fabricated
  // 'cold' lead_quality — both are placeholders, not judgments, so the stub's
  // lead_quality is treated as absent for the fill-gap tier below.
  const v1IsStub = merged.call_summary === EXTRACTION_INVALID_JSON_SUMMARY;
  const adopt = (key, value) => {
    if (merged[key] !== value) adoptedFields.push(key);
    merged[key] = value;
  };
  const winner = (key, v2Value) => { if (has(v2Value) && merged[key] !== v2Value) adopt(key, v2Value); };
  const filler = (key, v2Value) => { if (!has(merged[key]) && has(v2Value)) adopt(key, v2Value); };

  // Identity — three regimes (codex r1 + r2):
  //   1. V1 empty → V2 fills both parts.
  //   2. OVERLAPPING parts genuinely disagree → at name_confidence ≥ 0.9 the
  //      V2 name replaces the V1 name AS A UNIT, clearing a part V2 did not
  //      hear (keeping V1's surname under a V2 first name would mint a
  //      chimera identity no extractor produced); below 0.9 V1 wins unmerged.
  //   3. Non-overlapping COMPLEMENTARY parts (V1 first + V2 last) merge —
  //      treating a missing part as a conflict would clear the very
  //      first_name customer creation gates on (codex r2 P2).
  const norm = (v) => String(v || '').trim().toLowerCase();
  // The V2 schema permits both split name fields to be null while name_full
  // is present — derive the split (same rule as mapSecondaryContactToLegacy)
  // so a name_full-only caller still rescues the customer-create gate
  // (codex r6 P2: leaving it unsplit re-creates the very no-name dead end
  // this promotion exists to fix).
  let v2First = flat.first_name;
  let v2Last = flat.last_name;
  if (has(caller.name_full) && (!has(v2First) || !has(v2Last))) {
    // Fill ANY missing split part from name_full, not just the both-null
    // case — the schema permits one split field null beside a complete
    // name_full, and skipping derivation there persisted a customer without
    // the available surname (codex r7 P2). Present split fields stay
    // authoritative for their own slot, and the fill must respect them
    // POSITIONALLY: a surname-only name_full ("Galliano" beside
    // last_name:"Galliano") contains NO first name — naively taking
    // parts[0] minted the surname as a first name and broke the
    // surname-only conflict regime (caught by CI).
    // WHOLE-TOKEN derivation only (codex r9 P2): 'Ann' beside 'Anna Smith'
    // must never slice out 'a Smith', and a name_full that DISAGREES with
    // the present part ('Rita' vs 'Jane Garcia') fills nothing — combining
    // two disagreeing identities would corrupt the customer name.
    const tokens = String(caller.name_full).trim().split(/\s+/);
    const joinLower = (arr) => arr.join(' ').toLowerCase();
    if (has(v2First) && !has(v2Last)) {
      const firstTokens = String(v2First).trim().split(/\s+/);
      if (tokens.length > firstTokens.length
        && joinLower(tokens.slice(0, firstTokens.length)) === joinLower(firstTokens)) {
        v2Last = tokens.slice(firstTokens.length).join(' ');
      }
    } else if (!has(v2First) && has(v2Last)) {
      const lastTokens = String(v2Last).trim().split(/\s+/);
      if (tokens.length > lastTokens.length
        && joinLower(tokens.slice(-lastTokens.length)) === joinLower(lastTokens)) {
        v2First = tokens.slice(0, tokens.length - lastTokens.length).join(' ');
      }
    } else {
      v2First = tokens[0] || null;
      v2Last = tokens.slice(1).join(' ') || null;
    }
  }
  const v1HasName = has(merged.first_name) || has(merged.last_name);
  const v2HasName = has(v2First) || has(v2Last);
  const nameConfident = typeof caller.name_confidence === 'number' && caller.name_confidence >= 0.9;
  const firstConflict = has(merged.first_name) && has(v2First) && norm(merged.first_name) !== norm(v2First);
  const lastConflict = has(merged.last_name) && has(v2Last) && norm(merged.last_name) !== norm(v2Last);
  if (v2HasName && !v1HasName) {
    winner('first_name', v2First);
    winner('last_name', v2Last);
  } else if (v2HasName && (firstConflict || lastConflict)) {
    if (nameConfident && has(v2First)) {
      // V2 heard the FIRST name — it owns the identity as a unit, clearing a
      // surname V2 did not hear (r2 anti-chimera).
      if (merged.first_name !== (v2First || null)) adopt('first_name', v2First || null);
      if (merged.last_name !== (v2Last || null)) adopt('last_name', v2Last || null);
    } else if (nameConfident && has(v2Last)) {
      // V2 heard ONLY a conflicting surname — adopt it, but NEVER null the
      // V1 first name: customer creation gates on first_name, and one
      // extractor did capture it (codex r3 P2).
      adopt('last_name', v2Last);
    }
  } else if (v2HasName) {
    filler('first_name', v2First);
    filler('last_name', v2Last);
  }

  // Service address — v2-wins (the AV / enforce lanes downstream validate and
  // may further normalize exactly these fields). When V2 heard a DIFFERENT
  // address, the whole address is V2's — including clearing a V1-only unit
  // (address_line2), which otherwise rides along onto a property V2 never
  // placed it at. "Same address" means street AND city AND zip agree wherever
  // both legs captured them — a same-street-different-city call is a
  // different property and must not inherit the old unit (codex r2 P2).
  // Truly identical address → V1's unit survives as extra detail V2 simply
  // didn't capture.
  // The whole block is gated on V2 having heard a STREET: a partial V2
  // address (city/zip only) must not overwrite the V1 city/zip under a V1
  // street — that mints a service address neither extractor produced
  // (codex r3 P2). No V2 street → V1's address stands untouched.
  if (has(flat.address_line1)) {
    // CANONICAL comparison (codex r9 P2): '123 Main St' and '123 Main
    // Street' (or a 5-digit ZIP vs ZIP+4) are the SAME property — a raw
    // string compare read them as different and cleared a V1-only unit that
    // nothing downstream restores. Suffix map mirrors the common USPS forms.
    const STREET_SUFFIXES = {
      st: 'street', ave: 'avenue', av: 'avenue', rd: 'road', dr: 'drive',
      ln: 'lane', blvd: 'boulevard', ct: 'court', cir: 'circle',
      ter: 'terrace', hwy: 'highway', pkwy: 'parkway', trl: 'trail',
      pl: 'place', way: 'way', loop: 'loop',
    };
    const canonStreet = (v) => String(v || '').toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/).filter(Boolean)
      .map((tok) => STREET_SUFFIXES[tok] || tok)
      .join(' ');
    const zip5 = (v) => String(v || '').replace(/\D/g, '').slice(0, 5);
    const partConflicts = (a, b) => has(a) && has(b) && norm(a) !== norm(b);
    const sameAddress = has(merged.address_line1)
      && canonStreet(merged.address_line1) === canonStreet(flat.address_line1)
      && !partConflicts(merged.city, flat.city)
      // Same street + city with a STATE disagreement is a different property
      // (Springfield FL vs Springfield VA) — the V1 unit must not ride along
      // (codex r10 P2).
      && !partConflicts(merged.state, flat.state)
      && !(has(merged.zip) && has(flat.zip) && zip5(merged.zip) !== zip5(flat.zip));
    winner('address_line1', flat.address_line1);
    if (sameAddress) {
      // Same property — V2 components refine, V1 detail V2 didn't capture
      // (a unit, the zip) survives.
      if (has(flat.address_line2)) winner('address_line2', flat.address_line2);
      winner('city', flat.city);
      winner('state', flat.state);
      winner('zip', flat.zip);
    } else {
      // DIFFERENT address — the whole thing is V2's, INCLUDING clearing
      // components V2 did not hear: a V1 city/zip/unit under a V2 street is
      // a service address neither extractor produced (codex r2 + r4 P2).
      const unit = (key, value) => {
        const next = has(value) ? value : null;
        if (merged[key] !== next) adopt(key, next);
      };
      unit('address_line2', flat.address_line2);
      unit('city', flat.city);
      unit('state', flat.state);
      unit('zip', flat.zip);
    }
  }

  // Scheduling verdict — v2-wins in BOTH directions. Only a confirmed status
  // WITH a parseable ET wall clock books; an affirmative non-confirmed V2
  // status (none/requested/offered/canceled/reschedule_requested) demotes a
  // V1 'confirmed' so a reschedule or a vague ask can't auto-book. An
  // 'ambiguous' status leaves the V1 verdict alone.
  if (sched.status === 'confirmed') {
    const wallClock = toWallClock(sched.confirmed_start_at);
    if (wallClock) {
      if (merged.appointment_confirmed !== true) adopt('appointment_confirmed', true);
      if (merged.preferred_date_time !== wallClock) adopt('preferred_date_time', wallClock);
    } else if (merged.appointment_confirmed === true) {
      // V2 says confirmed but carries NO parseable start time — the routing
      // gate blocks this as confirmed_without_start_time, so the canonical
      // fields must not keep claiming a booking at the stale V1 time
      // (codex r4 P2). The triage card carries the follow-up.
      adopt('appointment_confirmed', false);
      if (merged.preferred_date_time !== null) adopt('preferred_date_time', null);
    }
  } else if (has(sched.status) && sched.status !== 'ambiguous' && merged.appointment_confirmed === true) {
    adopt('appointment_confirmed', false);
    if (merged.preferred_date_time !== null) adopt('preferred_date_time', null);
  }
  if (flat.follow_up_visit_mentioned === true && merged.follow_up_visit_mentioned !== true) {
    adopt('follow_up_visit_mentioned', true);
    const followUp = toWallClock(flat.follow_up_date_time);
    if (followUp && merged.follow_up_date_time !== followUp) adopt('follow_up_date_time', followUp);
  }

  // quoted_price is v2-wins in BOTH directions: an explicit V2 null means
  // "no price was quoted AND accepted" — a stale V1 number surviving it
  // would persist a hallucinated price into canonical ai_extraction on
  // soft-blocked routes (codex r10 P2).
  {
    const v2Quote = typeof flat.quoted_price === 'number' ? flat.quoted_price : null;
    if (merged.quoted_price !== v2Quote && (v2Quote !== null || merged.quoted_price != null)) {
      adopt('quoted_price', v2Quote);
    }
  }

  // Spam is V2-verdict-first. The V1 legacy classifier calls a legitimate
  // vendor, referral or property-manager call "spam" (call_type=spam) and
  // the terminal skip keys on extracted.is_spam, so a V1 verdict killed
  // calls V2's structured spam_verdict had already cleared — a property
  // manager arranging service at a tenant's home was discarded with no
  // summary and no task (2026-09-03 audit). When V2 explicitly says the
  // CONTENT is not spam and the nature is not a hard-spam class, V1's flag
  // is cleared; otherwise the OR below still lets either leg raise it.
  const HARD_SPAM_CALL_NATURES = new Set(['spam_solicitation', 'robocall', 'wrong_number']);
  const v2ContentNotSpam = v2Extraction.spam_verdict?.is_spam_content === false
    && !HARD_SPAM_CALL_NATURES.has(v2Extraction.call_nature);
  if (v2ContentNotSpam && merged.is_spam === true) adopt('is_spam', false);
  // OR flags — true from either leg wins.
  if (flat.is_spam === true && merged.is_spam !== true && !v2ContentNotSpam) adopt('is_spam', true);
  if (flat.is_voicemail === true && merged.is_voicemail !== true) adopt('is_voicemail', true);
  if (flat.quote_requested === true && merged.quote_requested !== true) adopt('quote_requested', true);
  if (flat.quote_promised === true && merged.quote_promised !== true) adopt('quote_promised', true);
  // A spam-class call_nature trips the spam flag itself, not just call_type:
  // the terminal spam skip keys on extracted.is_spam, and customer creation
  // only checks name/phone/non-voicemail — without this a V2-primary rescue
  // of a robocall/wrong-number/vendor call could mint a customer row before
  // the lead veto catches it (codex r2 P2).
  // vendor_or_partner is spam-class ONLY when V2 did not clear the content:
  // a vendor referring a customer or a property manager booking for a
  // tenant is a callback, not a discard.
  const SPAM_CALL_NATURES = new Set([...HARD_SPAM_CALL_NATURES, 'vendor_or_partner']);
  if (SPAM_CALL_NATURES.has(v2Extraction.call_nature) && merged.is_spam !== true && !v2ContentNotSpam) adopt('is_spam', true);
  // Voicemail-class natures likewise trip the voicemail flag itself: the
  // voicemail skip path keys on extracted.is_voicemail, and a schema-valid
  // extraction can carry call_nature='voicemail_message' with meta.is_voicemail
  // false — without this a one-sided noise recording could mint a customer
  // (codex r3 P2).
  const VOICEMAIL_CALL_NATURES = new Set(['voicemail_message', 'silent_or_noise']);
  if (VOICEMAIL_CALL_NATURES.has(v2Extraction.call_nature) && merged.is_voicemail !== true) adopt('is_voicemail', true);

  // Fill-gap tier, except email disagreement (see the comment block above
  // adoptV2PrimaryFields): a normalized-different V1/V2 pair is held for
  // the read-back card, not fill-gapped.
  if (has(merged.email) && has(caller.email) && norm(merged.email) !== norm(caller.email)) {
    const v1Email = merged.email;
    const v2Email = caller.email;
    merged.email = null;
    merged.email_candidates = [v1Email, v2Email];
    adoptedFields.push('email_disagreement');
  } else {
    filler('email', caller.email);
  }
  // A V2 SPOKEN callback number replaces an empty V1 phone OR a V1 phone that
  // is just the caller-ID echo: normalizeCallExtraction backfills
  // extracted.phone from the Twilio ANI even when V1 heard no callback, so a
  // plain filler would silently discard the number the caller actually gave
  // (codex P2). A V1 phone that differs from the ANI is a real V1-heard
  // callback and is kept. phone_source 'both' matches the ANI by definition —
  // nothing to replace.
  if (caller.phone_source === 'spoken' && has(caller.phone_e164)) {
    const last10 = (v) => String(v || '').replace(/\D/g, '').slice(-10);
    const v1PhoneIsAniEcho = has(merged.phone) && has(callerPhone) && last10(merged.phone) === last10(callerPhone);
    if (!has(merged.phone) || v1PhoneIsAniEcho) {
      if (merged.phone !== caller.phone_e164) adopt('phone', caller.phone_e164);
    }
  }
  // Category-aware service label: flatView's coarse category map drops or
  // broadens some families (stinging_insect → null, exclusion → "Rodent
  // Control", palm_injection → "Tree & Shrub Care"), so prefer the same
  // per-family primary labels the V2 lead-composition path uses before
  // falling back to the coarse map (codex r2 P2). Lazy require keeps this
  // module load-order-free (lead-service-interest is dependency-free).
  const v2Category = (v2Extraction.service_request || {}).primary_service_category || null;
  let v2CategoryLabel = null;
  try {
    v2CategoryLabel = require('./lead-service-interest').v2PrimaryLabelForCategory(v2Category);
  } catch (_e) { /* coarse map below still applies */ }
  const v2ServiceLabel = nonAssessmentServiceLabel(flat.specific_service_name)
    || v2CategoryLabel
    || flat.matched_service
    || concreteServiceText(flat.specific_service_name)
    || null;
  filler('matched_service', v2ServiceLabel);
  filler('requested_service', v2ServiceLabel);
  filler('specific_service_name', flat.specific_service_name);
  // A precise family label also REPLACES the coarse legacy label its own
  // category degrades to — fill-gap alone let a V1 'General Pest Control'
  // outrank the actual wasp-nest family (codex r3 P2). Scoped to the exact
  // coarse alias per category so a cross-family V1 label (or the recurring
  // program from the owner backstop) is never overridden.
  const coarseAlias = coarseAliasForV2Category(v2Category);
  // An explicit V2 catalog pick outranks the family label, and BOTH replace
  // the category's own coarse alias — with a catalog pick present, the
  // fillers alone left a V1 'General Pest Control' canonically mislabeled
  // (codex r9 P2). Cross-family V1 labels and retained V1 specific picks are
  // never overridden.
  const preciseV2Label = preciseV2ServiceLabel(extracted.specific_service_name, flat.specific_service_name, v2CategoryLabel);
  if (preciseV2Label && coarseAlias) {
    for (const key of ['matched_service', 'requested_service']) {
      if (merged[key] === coarseAlias) adopt(key, preciseV2Label);
    }
  }
  if ((!has(merged.call_summary) || merged.call_summary === EXTRACTION_INVALID_JSON_SUMMARY) && has(flat.call_summary)) {
    adopt('call_summary', flat.call_summary);
  }
  filler('sentiment', mapSentimentToLegacy((v2Extraction.sentiment_and_lead || {}).sentiment));
  if ((v1IsStub || !has(merged.lead_quality)) && has(flat.lead_quality) && merged.lead_quality !== flat.lead_quality) {
    adopt('lead_quality', flat.lead_quality);
  }
  filler('pain_points', flat.pain_points);
  // call_type / is_lead are V2-WINS, not fill-gap: Step 4b's non-lead veto
  // reads only these legacy fields, and a V1 'new_inquiry' surviving over a
  // V2 billing/existing-customer/applicant classification would keep minting
  // leads for calls the promoted extractor identified as non-sales
  // (codex r4 P2). Null call_nature leaves V1's verdict alone.
  if (has(v2Extraction.call_nature)) {
    // A vendor call V2 cleared of spam is a non-lead 'other' in the legacy
    // enum, not 'spam' (codex r3 P2): is_spam=false beside call_type='spam'
    // would hand every legacy reader a contradictory record.
    const clearedVendor = v2ContentNotSpam && v2Extraction.call_nature === 'vendor_or_partner';
    winner('call_type', clearedVendor ? 'other' : mapCallNatureToLegacy(v2Extraction.call_nature));
    const v2IsLead = v2Extraction.call_nature === 'new_lead';
    if (merged.is_lead !== v2IsLead) adopt('is_lead', v2IsLead);
  }

  return { merged, adoptedFields };
}

// caller_id_disclaimed (schema 1.14.0, live miss 2026-09-25, call 6fee5f34):
// the caller told us the Twilio ANI is NOT their own number (a shared/office
// line) and gave no spoken callback to use instead — the ANI is still the
// only key we have to create/link a customer, but it must not read as a
// verified personal number. There is no dedicated phone-verification/
// line_type column for this meaning (customers.line_type is Twilio Lookup's
// physical line type — mobile vs. landline/VOIP — a different signal from
// "not this caller's phone"), so the fallback is the same operator-note
// convention customer-dedupe.js's predictNoteAppends uses: a timestamped
// stamp appended to crm_notes. Pure/testable; the caller does the DB write
// (fail-open, after the customer row already exists). The disclaim
// predicate itself is NOT re-derived here (pre-push review P1) — it calls
// call-triage-flags.js's callerIdDisclaimedNeedsCallback, the same function
// computeDeterministicTriageFlags uses for callback_number_needed, so this
// can never silently disagree with the flag. The date is the server's own
// ET calendar day (AGENTS.md America/New_York discipline) — Railway runs
// UTC, so a raw toISOString() date would misdate every call after ~7pm ET.
function callerIdDisclaimedNoteText(caller, { now = new Date(), ani = null } = {}) {
  const { callerIdDisclaimedNeedsCallback } = require('../services/call-triage-flags');
  if (!callerIdDisclaimedNeedsCallback(caller, { ani })) return null;
  const said = typeof caller.phone_note === 'string' && caller.phone_note.trim()
    ? caller.phone_note.trim()
    : null;
  const { etDateString } = require('./datetime-et');
  const dateStr = etDateString(now);
  return `[${dateStr}] Caller ID number is UNVERIFIED — caller said this is a shared/office line, not their own`
    + (said ? ` ("${said}")` : '')
    + `. Confirm a personal callback number before relying on this number for texts.`;
}

module.exports = {
  sameV2Person,
  canonicalV2Secondary,
  isV2Extraction,
  flatView,
  mapSecondaryContactsToLegacy,
  mapServiceCategoryToLegacy,
  mapLeadQualityToLegacy,
  mapAdditionalPropertiesToLegacy,
  mapSecondaryContactToLegacy,
  appointmentTextsScope,
  mapSentimentToLegacy,
  mapCallNatureToLegacy,
  adoptV2PrimaryFields,
  callerIdDisclaimedNoteText,
  EXTRACTION_INVALID_JSON_SUMMARY,
};
