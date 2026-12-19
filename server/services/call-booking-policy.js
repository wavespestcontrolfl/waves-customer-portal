'use strict';

/**
 * Pure 4-path call booking policy classifier (Phase 1b, owner 2026-12-18 "go all").
 *
 * Classifies every call into one of four actionable outcomes (plus `no_action`)
 * without creating a second booking writer or issuing any customer comms:
 *   - `book_now`         : confirmed slot + routingResult.allowed -> canonical auto-booker owns it.
 *   - `hold_and_clarify` : confirmed on-the-hour slot blocked ONLY on missing/unverified residential
 *                          address with textable caller -> 1-fact address clarify (Phase 2) + 3m rescue.
 *   - `wide_net_offer`   : eligible missed inbound call / lead voicemail, unbooked scheduling request,
 *                          or quote ask (with no SMS refusal/suppression) -> Phase 2 gated SMS offer.
 *   - `rescue_staff`     : commercial commitment, third-party open draft, off-hour or staff-blocked
 *                          confirmed call, or SMS-suppressed address hold -> 3m/10m office rescue.
 *   - `no_action`        : spam, DNC, out-of-area, already booked, SMS-suppressed offer, or non-booking.
 */

const { confirmedStartOnTheHour, callerDeclinedThePrice } = require('./call-triage-flags');
const { missedCallShapeEligible, TERMINAL_STATUSES, VOICEMAIL_GRACE_MS } = require('./missed-call-bell');
const { failedPreconnectScreen } = require('./missed-call-text-back');

const TERMINAL_STATUS_SET = new Set(TERMINAL_STATUSES);

const POLICY_VERSION = 'cbp-1.0';

const TIERS = Object.freeze({
  BOOK_NOW: 'book_now',
  HOLD_AND_CLARIFY: 'hold_and_clarify',
  WIDE_NET_OFFER: 'wide_net_offer',
  RESCUE_STAFF: 'rescue_staff',
  NO_ACTION: 'no_action',
});

const NEXT_ACTIONS = Object.freeze({
  AUTO_BOOK: 'auto_book',
  CLARIFY_ADDRESS: 'clarify_address',
  OFFER_TWO_SLOTS: 'offer_two_slots',
  SEND_PRICE_LINK: 'send_price_link',
  INSTANT_MISSED_CALL_REPLY: 'instant_missed_call_reply',
  STAFF_RESCUE_PUSH: 'staff_rescue_push',
  NONE: 'none',
});

const ADDRESS_ONLY_BLOCKERS = new Set([
  'missing_service_address',
  'address_unverified',
  'address_unverifiable',
  'low_confidence_address',
  'address_not_validated',
  'v1_only_new_address',
]);

const HARD_NO_ACTION_FLAGS = new Set([
  'spam_or_wrong_number',
  'do_not_contact_requested',
  'out_of_service_area',
]);

const SMS_SUPPRESSION_FLAGS = new Set([
  'caller_id_disclaimed',
  'ani_cannot_text',
  'callback_number_needed',
  'text_number_differs',
  'caller_phone_missing',
]);

const COMMERCIAL_FLAGS = new Set([
  'commercial_requires_quote',
  'hoa_common_area_requires_approval',
]);

const NON_OFFER_NATURES = new Set([
  'billing_question',
  'billing_or_payment',
  'billing_or_account',
  'vendor_or_partner',
  'spam_solicitation',
  'robocall',
  'wrong_number',
  'job_applicant',
  'cancellation_request',
  'internal_or_staff',
]);

const REQUESTED_STATUSES = new Set(['requested', 'offered', 'ambiguous']);
const NON_OFFER_INTENTS = new Set(['', 'none', 'billing_or_account', 'complaint_or_callback', 'cancellation_request', 'spam']);
const LEAD_VOICEMAIL_INTENTS = new Set([
  'active_infestation_treatment', 'preventative_one_time', 'recurring_membership_inquiry',
  'inspection_only', 'quote_only',
]);
const STANDALONE_REASON_WRAPPERS = new Set(['', 'triage_flags', 'ok', 'auto_routable']);

function result(tier, reasonCode, nextAction, extra = {}) {
  return {
    policyVersion: POLICY_VERSION,
    tier,
    reasonCode,
    nextAction,
    missingFact: null,
    rescueMinutes: null,
    ...extra,
  };
}

// Keep booking blockers strictly to appointmentBlockingFlags / blockedReasons / standalone
// rejection reason so advisory flags (e.g. missing_last_name) never block hold_and_clarify.
// Suppress stale model `out_of_service_area` when authoritative addressValidation confirmed in-area.
function collectFlags(extraction, routingResult, addressValidation) {
  const rr = routingResult || {};
  const inAreaValidated = addressValidation && addressValidation.inServiceArea === true;
  const fromEx = (Array.isArray(extraction && extraction.triage_flags) ? extraction.triage_flags : [])
    .filter((f) => !(inAreaValidated && f === 'out_of_service_area'));
  const fromRoute = Array.isArray(rr.appointmentBlockingFlags) ? rr.appointmentBlockingFlags : [];
  const fromBlocked = Array.isArray(rr.blockedReasons) ? rr.blockedReasons : [];
  const fromAllRouteFlags = Array.isArray(rr.flags) ? rr.flags : [];
  const standalone = rr.allowed === false && typeof rr.reason === 'string' && !STANDALONE_REASON_WRAPPERS.has(rr.reason)
    ? [rr.reason] : [];
  const blockers = [...new Set([...fromRoute, ...fromBlocked, ...standalone].filter(Boolean))];
  return {
    all: new Set([...fromEx, ...fromAllRouteFlags, ...blockers].filter(Boolean)),
    blockers,
  };
}

function isCommercialCall(extraction, flags, isCommercial) {
  if (isCommercial === true) return true;
  const prop = (extraction && extraction.property) || {};
  const propType = String(prop.property_type || '').trim().toLowerCase();
  if (propType === 'commercial' || propType === 'hoa_common_area' || propType === 'hoa') return true;
  if (prop.hoa_common_area_service === true) return true;
  return [...COMMERCIAL_FLAGS].some((f) => flags.all.has(f));
}

function isSmsSuppressed(extraction, flags) {
  if (extraction && typeof extraction === 'object') {
    const consent = extraction.consent || {};
    const caller = extraction.caller || {};
    // Fail closed when extracted call lacks an explicit boolean sms_declined verdict
    // (mirrors call-booking-link-text.js sms_refusal_unrecorded guard).
    if (typeof consent.sms_declined !== 'boolean') return true;
    if (consent.sms_declined === true || consent.do_not_contact_request === true) return true;
    if (caller.ani_cannot_text === true || caller.caller_id_disclaimed === true) return true;
  }
  return [...SMS_SUPPRESSION_FLAGS].some((f) => flags.all.has(f));
}

function isInboundDirection(call) {
  if (!call || !call.direction) return true;
  return String(call.direction).trim().toLowerCase() === 'inbound';
}

const lowerStr = (v) => String(v || '').trim().toLowerCase();

function hasServiceRequestAsk(sr) {
  const intent = lowerStr(sr.service_intent);
  const cat = lowerStr(sr.primary_service_category);
  return LEAD_VOICEMAIL_INTENTS.has(intent)
    || Boolean(sr.specific_service_name)
    || (Boolean(cat) && !['other', 'unknown', 'none'].includes(cat));
}

function isLeadVoicemail(extraction, call) {
  if (!extraction?.meta?.is_voicemail || !isInboundDirection(call)) return false;
  if (NON_OFFER_NATURES.has(lowerStr(extraction.call_nature))) return false;
  const sr = extraction.service_request || {};
  const intent = lowerStr(sr.service_intent);
  if (NON_OFFER_INTENTS.has(intent) || !hasServiceRequestAsk(sr)) return false;
  return LEAD_VOICEMAIL_INTENTS.has(intent)
    || extraction.scheduling?.status === 'requested'
    || sr.quote_requested === true;
}

// Reuses missed-call-bell's canonical TERMINAL_STATUSES, VOICEMAIL_GRACE_MS, and
// missedCallShapeEligible (with unknownCallers=true) so ringing/in-progress calls,
// short hangups, robocall/spam markers, and fresh voicemails before grace are excluded.
function isTerminalMissedInbound(call, now = null) {
  if (!call || typeof call !== 'object') return false;
  if (!TERMINAL_STATUS_SET.has(String(call.status || '').trim().toLowerCase())) return false;
  if (failedPreconnectScreen(call)) return false;
  if (missedCallShapeEligible(call, { unknownCallers: true }) !== true) return false;
  const stampRaw = call.updated_at || call.created_at;
  if (stampRaw) {
    const stampMs = new Date(stampRaw).getTime();
    const nowMs = now ? new Date(now).getTime() : Date.now();
    if (!Number.isNaN(stampMs) && !Number.isNaN(nowMs) && (nowMs - stampMs) < VOICEMAIL_GRACE_MS) {
      return false;
    }
  }
  return true;
}

function onlyAddressBlockersRemain(blockers, addressValidation, flags) {
  if (!blockers.length) return false;
  if (addressValidation && addressValidation.inServiceArea === false) return false;
  if (flags && flags.all && flags.all.has('missing_unit_number')) return false;
  return blockers.every((b) => ADDRESS_ONLY_BLOCKERS.has(b));
}

function firstStaffMissingFact(flags, extraction) {
  if (flags.all.has('caller_not_authorized')) return 'authorization';
  if (flags.all.has('multi_property_call') || flags.all.has('on_file_house_number_conflict')) return 'address';
  if (flags.all.has('ambiguous_pest_or_service')) return 'service';
  const start = extraction && extraction.scheduling && extraction.scheduling.confirmed_start_at;
  if (flags.all.has('off_hour_start') || flags.all.has('ambiguous_scheduling') || !start || !confirmedStartOnTheHour(start)) return 'time';
  return 'review';
}

function classifyConfirmedCall({ extraction, routingResult, addressValidation, flags, commercial, smsSuppressed }) {
  if (commercial) {
    return result(TIERS.RESCUE_STAFF, 'commercial_confirm_required', NEXT_ACTIONS.STAFF_RESCUE_PUSH, {
      missingFact: 'commercial_approval', rescueMinutes: 3,
    });
  }
  if (routingResult && routingResult.allowed === true) {
    return result(TIERS.BOOK_NOW, 'confirmed_auto_routable', NEXT_ACTIONS.AUTO_BOOK);
  }
  const startAt = extraction.scheduling && extraction.scheduling.confirmed_start_at;
  const onHour = Boolean(startAt) && confirmedStartOnTheHour(startAt);
  if (onHour && !smsSuppressed && onlyAddressBlockersRemain(flags.blockers, addressValidation, flags)) {
    return result(TIERS.HOLD_AND_CLARIFY, 'missing_address_with_locked_time', NEXT_ACTIONS.CLARIFY_ADDRESS, {
      missingFact: 'address', rescueMinutes: 3,
    });
  }
  return result(TIERS.RESCUE_STAFF, 'confirmed_blocked_needs_staff', NEXT_ACTIONS.STAFF_RESCUE_PUSH, {
    missingFact: firstStaffMissingFact(flags, extraction), rescueMinutes: 3,
  });
}

function callerDeclinedEstimateOrPrice(extraction) {
  const req = (extraction && extraction.service_request) || {};
  const estResp = lowerStr(extraction?.estimate_response || req.estimate_response);
  return estResp === 'declined' || callerDeclinedThePrice(req);
}

function wantsPriceOffer(extraction, hasOpenEstimate) {
  if (callerDeclinedEstimateOrPrice(extraction)) return false;
  const req = (extraction && extraction.service_request) || {};
  return req.quote_requested === true
    || req.quote_promised === true
    || (req.price_discussed === true && hasOpenEstimate === true);
}

function isHardNoAction(extraction, flags, addressValidation) {
  const ex = extraction || {};
  const av = addressValidation || {};
  return Boolean(
    (ex.meta && ex.meta.is_spam === true)
    || (ex.consent && ex.consent.do_not_contact_request === true)
    || av.inServiceArea === false
    || [...HARD_NO_ACTION_FLAGS].some((f) => flags.all.has(f)),
  );
}

function classifyCommercialUnconfirmed(schedStatus, req, extraction, call) {
  if (REQUESTED_STATUSES.has(schedStatus) || req.quote_promised === true || isLeadVoicemail(extraction, call)) {
    return result(TIERS.RESCUE_STAFF, 'commercial_confirm_required', NEXT_ACTIONS.STAFF_RESCUE_PUSH, { missingFact: 'commercial_approval', rescueMinutes: 3 });
  }
  return result(TIERS.NO_ACTION, 'non_booking_call', NEXT_ACTIONS.NONE);
}

function classifyUnconfirmedOpportunity({ call, extraction, flags, commercial, hasOpenEstimate, hasOpenDraftEstimate, smsSuppressed }) {
  if (flags.all.has('caller_not_authorized') && hasOpenDraftEstimate === true) {
    return result(TIERS.RESCUE_STAFF, 'third_party_draft_quote', NEXT_ACTIONS.STAFF_RESCUE_PUSH, {
      missingFact: 'authorization', rescueMinutes: 3,
    });
  }
  const schedStatus = lowerStr(extraction.scheduling?.status);
  const req = extraction.service_request || {};
  if (commercial) return classifyCommercialUnconfirmed(schedStatus, req, extraction, call);
  if (NON_OFFER_NATURES.has(lowerStr(extraction.call_nature)) || NON_OFFER_INTENTS.has(lowerStr(req.service_intent))) {
    return result(TIERS.NO_ACTION, 'non_booking_call', NEXT_ACTIONS.NONE);
  }
  if (smsSuppressed) return result(TIERS.NO_ACTION, 'sms_suppressed', NEXT_ACTIONS.NONE);
  if (extraction.meta?.is_voicemail === true) {
    return isLeadVoicemail(extraction, call)
      ? result(TIERS.WIDE_NET_OFFER, 'missed_call_or_lead_voicemail', NEXT_ACTIONS.INSTANT_MISSED_CALL_REPLY, { missingFact: 'time' })
      : result(TIERS.NO_ACTION, 'non_lead_or_outbound_voicemail', NEXT_ACTIONS.NONE);
  }
  if (REQUESTED_STATUSES.has(schedStatus)) {
    return result(TIERS.WIDE_NET_OFFER, 'unbooked_requested_slots', NEXT_ACTIONS.OFFER_TWO_SLOTS, { missingFact: 'time' });
  }
  if (wantsPriceOffer(extraction, hasOpenEstimate)) {
    return result(TIERS.WIDE_NET_OFFER, 'quote_asked_price_link', NEXT_ACTIONS.SEND_PRICE_LINK, { missingFact: 'price_acceptance' });
  }
  return result(TIERS.NO_ACTION, 'non_booking_call', NEXT_ACTIONS.NONE);
}

function classifyCallBookingPolicy(input) {
  const ctx = input || {};
  const { call, extraction, routingResult, addressValidation, hasOpenEstimate, hasOpenDraftEstimate, isCommercial, hasScheduledVisit, now } = ctx;
  const flags = collectFlags(extraction, routingResult, addressValidation);
  if (isHardNoAction(extraction, flags, addressValidation)) {
    return result(TIERS.NO_ACTION, 'spam_or_dnc_or_out_of_area', NEXT_ACTIONS.NONE);
  }
  if (hasScheduledVisit === true) {
    return result(TIERS.NO_ACTION, 'already_booked', NEXT_ACTIONS.NONE);
  }
  const smsSuppressed = isSmsSuppressed(extraction, flags);
  if (!extraction || typeof extraction !== 'object') {
    return !smsSuppressed && isTerminalMissedInbound(call, now)
      ? result(TIERS.WIDE_NET_OFFER, 'missed_call_or_lead_voicemail', NEXT_ACTIONS.INSTANT_MISSED_CALL_REPLY, { missingFact: 'time' })
      : result(TIERS.NO_ACTION, 'no_extraction', NEXT_ACTIONS.NONE);
  }
  const commercial = isCommercialCall(extraction, flags, isCommercial);
  const schedStatus = String((extraction.scheduling && extraction.scheduling.status) || '').trim().toLowerCase();
  if (schedStatus === 'confirmed') {
    return classifyConfirmedCall({ extraction, routingResult, addressValidation, flags, commercial, smsSuppressed });
  }
  return classifyUnconfirmedOpportunity({ call, extraction, flags, commercial, hasOpenEstimate, hasOpenDraftEstimate, smsSuppressed });
}

module.exports = {
  POLICY_VERSION,
  TIERS,
  NEXT_ACTIONS,
  ADDRESS_ONLY_BLOCKERS,
  classifyCallBookingPolicy,
};
