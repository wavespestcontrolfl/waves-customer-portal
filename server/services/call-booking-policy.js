'use strict';

/**
 * Pure 4-path call booking policy classifier (Phase 1, owner 2026-12-18 "go all").
 *
 * Classifies every call into one of four actionable outcomes (plus `no_action`)
 * without creating a second booking writer or issuing any customer comms:
 *   - `book_now`         : confirmed slot + routingResult.allowed -> canonical auto-booker owns it.
 *   - `hold_and_clarify` : confirmed on-the-hour slot blocked ONLY on a missing/unverified residential
 *                          address -> eligible for 1-fact address clarify (Phase 2 gate) + 3-min staff rescue.
 *   - `wide_net_offer`   : missed call/lead voicemail, unbooked scheduling request, or price/quote ask
 *                          -> eligible for Phase 2 gated wide-net SMS offer (OFF until replay-approved).
 *   - `rescue_staff`     : commercial voice commitment (1-tap confirm, never auto-book), third-party
 *                          quote draft, or any confirmed slot blocked by staff-only guards -> 3m/10m rescue.
 *   - `no_action`        : spam, DNC, out-of-area, already booked, or non-booking call.
 */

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

const COMMERCIAL_FLAGS = new Set([
  'commercial_requires_quote',
  'hoa_common_area_requires_approval',
]);

const REQUESTED_STATUSES = new Set(['requested', 'offered', 'ambiguous']);
const NON_OFFER_INTENTS = new Set(['', 'none', 'billing_or_account', 'complaint_or_callback', 'cancellation_request', 'spam']);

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

function collectFlags(extraction, routingResult) {
  const fromEx = Array.isArray(extraction?.triage_flags) ? extraction.triage_flags : [];
  const fromRoute = Array.isArray(routingResult?.appointmentBlockingFlags) ? routingResult.appointmentBlockingFlags : [];
  const fromBlocked = Array.isArray(routingResult?.blockedReasons) ? routingResult.blockedReasons : [];
  return {
    all: new Set([...fromEx, ...fromRoute, ...fromBlocked].filter(Boolean)),
    blockers: [...new Set([...fromRoute, ...fromBlocked].filter(Boolean))],
  };
}

function isCommercialCall(extraction, flags, isCommercial) {
  if (isCommercial === true) return true;
  const propType = String(extraction?.property?.property_type || '').trim().toLowerCase();
  if (propType === 'commercial' || propType === 'hoa_common_area' || propType === 'hoa') return true;
  if (extraction?.property?.hoa_common_area_service === true) return true;
  return [...COMMERCIAL_FLAGS].some((f) => flags.all.has(f));
}

const OUTBOUND_DIRECTIONS = new Set(['outbound', 'outbound-api', 'outbound-dial']);
const MISSED_STATUSES = new Set(['no-answer', 'busy', 'failed']);

function isLeadVoicemail(extraction) {
  if (!extraction || !extraction.meta || extraction.meta.is_voicemail !== true) return false;
  const sr = extraction.service_request || {};
  const sched = extraction.scheduling || {};
  const intent = String(sr.service_intent || '').trim().toLowerCase();
  return !NON_OFFER_INTENTS.has(intent) || sched.status === 'requested' || sr.quote_requested === true;
}

function isMissedOrLeadVoicemail(call, extraction) {
  const c = call || {};
  const direction = String(c.direction || '').trim().toLowerCase();
  if (OUTBOUND_DIRECTIONS.has(direction)) return false;
  const status = String(c.status || '').toLowerCase();
  const unansweredZero = c.answered_by == null && Number(c.duration_seconds || 0) === 0;
  if (direction === 'inbound' && (MISSED_STATUSES.has(status) || unansweredZero)) return true;
  return isLeadVoicemail(extraction);
}

function onlyAddressBlockersRemain(blockers, addressValidation) {
  if (!blockers.length) return false;
  if (addressValidation?.inServiceArea === false) return false;
  return blockers.every((b) => ADDRESS_ONLY_BLOCKERS.has(b));
}

function firstStaffMissingFact(flags, extraction) {
  if (flags.all.has('caller_not_authorized')) return 'authorization';
  if (flags.all.has('multi_property_call') || flags.all.has('on_file_house_number_conflict')) return 'address';
  if (flags.all.has('ambiguous_pest_or_service')) return 'service';
  if (flags.all.has('off_hour_start') || flags.all.has('ambiguous_scheduling') || !extraction?.scheduling?.confirmed_start_at) return 'time';
  return 'review';
}

function classifyConfirmedCall({ extraction, routingResult, addressValidation, flags, commercial }) {
  if (commercial) {
    return result(TIERS.RESCUE_STAFF, 'commercial_confirm_required', NEXT_ACTIONS.STAFF_RESCUE_PUSH, {
      missingFact: 'commercial_approval',
      rescueMinutes: 3,
    });
  }
  if (routingResult?.allowed === true) {
    return result(TIERS.BOOK_NOW, 'confirmed_auto_routable', NEXT_ACTIONS.AUTO_BOOK);
  }
  const hasStart = Boolean(extraction?.scheduling?.confirmed_start_at);
  if (hasStart && onlyAddressBlockersRemain(flags.blockers, addressValidation)) {
    return result(TIERS.HOLD_AND_CLARIFY, 'missing_address_with_locked_time', NEXT_ACTIONS.CLARIFY_ADDRESS, {
      missingFact: 'address',
      rescueMinutes: 3,
    });
  }
  return result(TIERS.RESCUE_STAFF, 'confirmed_blocked_needs_staff', NEXT_ACTIONS.STAFF_RESCUE_PUSH, {
    missingFact: firstStaffMissingFact(flags, extraction),
    rescueMinutes: 3,
  });
}

function wantsPriceOffer(req, hasOpenEstimate) {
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

function classifyUnconfirmedOpportunity({ extraction, flags, commercial, hasOpenEstimate, hasOpenDraftEstimate }) {
  if (flags.all.has('caller_not_authorized') && hasOpenDraftEstimate === true) {
    return result(TIERS.RESCUE_STAFF, 'third_party_draft_quote', NEXT_ACTIONS.STAFF_RESCUE_PUSH, {
      missingFact: 'authorization',
      rescueMinutes: 3,
    });
  }
  const sched = extraction.scheduling || {};
  const schedStatus = String(sched.status || '').trim().toLowerCase();
  const req = extraction.service_request || {};
  const intent = String(req.service_intent || '').trim().toLowerCase();
  if (commercial) {
    return REQUESTED_STATUSES.has(schedStatus) || req.quote_promised === true
      ? result(TIERS.RESCUE_STAFF, 'commercial_confirm_required', NEXT_ACTIONS.STAFF_RESCUE_PUSH, { missingFact: 'commercial_approval', rescueMinutes: 3 })
      : result(TIERS.NO_ACTION, 'non_booking_call', NEXT_ACTIONS.NONE);
  }
  if (NON_OFFER_INTENTS.has(intent)) return result(TIERS.NO_ACTION, 'non_booking_call', NEXT_ACTIONS.NONE);
  if (REQUESTED_STATUSES.has(schedStatus)) {
    return result(TIERS.WIDE_NET_OFFER, 'unbooked_requested_slots', NEXT_ACTIONS.OFFER_TWO_SLOTS, { missingFact: 'time' });
  }
  if (wantsPriceOffer(req, hasOpenEstimate)) {
    return result(TIERS.WIDE_NET_OFFER, 'quote_asked_price_link', NEXT_ACTIONS.SEND_PRICE_LINK, { missingFact: 'price_acceptance' });
  }
  return result(TIERS.NO_ACTION, 'non_booking_call', NEXT_ACTIONS.NONE);
}

function classifyCallBookingPolicy(input) {
  const ctx = input || {};
  const { call, extraction, routingResult, addressValidation, hasOpenEstimate, hasOpenDraftEstimate, isCommercial, hasScheduledVisit } = ctx;
  const flags = collectFlags(extraction, routingResult);
  if (isHardNoAction(extraction, flags, addressValidation)) {
    return result(TIERS.NO_ACTION, 'spam_or_dnc_or_out_of_area', NEXT_ACTIONS.NONE);
  }
  if (hasScheduledVisit === true) {
    return result(TIERS.NO_ACTION, 'already_booked', NEXT_ACTIONS.NONE);
  }
  if (isMissedOrLeadVoicemail(call, extraction)) {
    return result(TIERS.WIDE_NET_OFFER, 'missed_call_or_lead_voicemail', NEXT_ACTIONS.INSTANT_MISSED_CALL_REPLY, { missingFact: 'time' });
  }
  if (!extraction || typeof extraction !== 'object') {
    return result(TIERS.NO_ACTION, 'no_extraction', NEXT_ACTIONS.NONE);
  }
  const commercial = isCommercialCall(extraction, flags, isCommercial);
  const schedStatus = String((extraction.scheduling && extraction.scheduling.status) || '').trim().toLowerCase();
  if (schedStatus === 'confirmed') {
    return classifyConfirmedCall({ extraction, routingResult, addressValidation, flags, commercial });
  }
  return classifyUnconfirmedOpportunity({ extraction, flags, commercial, hasOpenEstimate, hasOpenDraftEstimate });
}

module.exports = {
  POLICY_VERSION,
  TIERS,
  NEXT_ACTIONS,
  ADDRESS_ONLY_BLOCKERS,
  classifyCallBookingPolicy,
};
