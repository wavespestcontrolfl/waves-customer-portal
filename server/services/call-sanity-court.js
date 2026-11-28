'use strict';

/**
 * Deterministic Pre-Commit Call Sanity Court (PR B3, $0.00 spend, no gate).
 *
 * Pure, zero-DB, zero-PII pre-finalization consistency checker for call
 * extractions and booking results. Emits structured advisory codes recorded
 * non-destructively on `call_log.metadata.sanity_court` — never blocks a live
 * call, never mutates prices/bookings, and never logs or persists caller PII
 * (no raw names, phones, emails, or street addresses).
 */

const { isPackageFollowUpServiceKey } = require('./package-followup-booking');

const SANITY_COURT_VERSION = 1;
const MIN_SANE_PAID_PRICE_USD = 25;
const MAX_SANE_PRICE_USD = 10000;
const CATALOG_PRICE_RATIO_LIMIT = 3;

const FOLLOWUP_ELIGIBLE_LABEL_RE = /\b(?:cockroach|german\s*roach|roach|flea|bed\s*bug|termite|re[- ]?service)\b/i;
const FOLLOWUP_DISALLOWED_LABEL_RE = /\b(?:rodents?|rats?|mice|mouse|trap(?:ping)?|exclusion)\b/i;
const FREE_INSPECTION_RE = /\b(?:inspection|assessment|estimate|consultation|walk[- ]?through|free)\b/i;

const normToken = (v) => String(v || '').toLowerCase().replace(/[^a-z]/g, '').trim();

function parseValidDate(value) {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

function hasTerminalRefusalSignal(extracted, v2Extraction) {
  const flags = [
    extracted?.is_spam,
    extracted?.is_voicemail,
    extracted?.do_not_contact_request,
    v2Extraction?.consent?.do_not_contact_request,
    v2Extraction?.meta?.is_spam,
    v2Extraction?.meta?.is_voicemail,
  ];
  return flags.some((flag) => flag === true);
}

function checkServiceRefusalContradiction({ extracted, v2Extraction, appointmentResult }) {
  const booked = Boolean(appointmentResult?.scheduledServiceId || appointmentResult?.created)
    || extracted?.appointment_confirmed === true;
  if (!booked || !hasTerminalRefusalSignal(extracted, v2Extraction)) return null;
  return {
    code: 'service_refusal_contradiction',
    severity: 'high',
    reason: 'Booking signal conflicts with spam, voicemail, or do-not-contact flag',
  };
}

function catalogRatioDeviationFinding(amount, catalogService) {
  const base = Number(catalogService?.base_price ?? catalogService?.price ?? NaN);
  if (!Number.isFinite(base) || base <= 0 || amount <= 0) return null;
  const ratio = Math.max(amount / base, base / amount);
  if (ratio <= CATALOG_PRICE_RATIO_LIMIT) return null;
  return {
    code: 'price_catalog_anomaly',
    severity: 'medium',
    reason: 'Extracted quoted_price deviates by more than 3x from catalog base price',
  };
}

function checkPriceCatalogAnomaly({ extracted, catalogService }) {
  const quoted = extracted?.quoted_price;
  if (quoted == null) return null;
  const amount = Number(quoted);
  if (!Number.isFinite(amount) || amount < 0) {
    return { code: 'price_catalog_anomaly', severity: 'high', reason: 'Extracted quoted_price is non-finite or negative' };
  }
  const label = [catalogService?.name, extracted?.specific_service_name, extracted?.matched_service].filter(Boolean).join(' ');
  if (amount > 0 && amount < MIN_SANE_PAID_PRICE_USD && !FREE_INSPECTION_RE.test(label)) {
    return { code: 'price_catalog_anomaly', severity: 'medium', reason: 'Extracted quoted_price is below the $25 paid-service floor' };
  }
  if (amount > MAX_SANE_PRICE_USD) {
    return { code: 'price_catalog_anomaly', severity: 'medium', reason: 'Extracted quoted_price exceeds residential ceiling ($10,000)' };
  }
  return catalogRatioDeviationFinding(amount, catalogService);
}

function isCatalogFollowUpEligible(catalogService, serviceLabel) {
  if (catalogService && typeof catalogService === 'object') {
    const key = String(catalogService.service_key || '').trim().toLowerCase();
    if (catalogService.billing_type === 'recurring' || /^rodent_/.test(key) || key === 'waves_assessment') {
      return false;
    }
    if (catalogService.requires_follow_up === true || isPackageFollowUpServiceKey(key)) {
      return true;
    }
    return false;
  }
  const label = String(serviceLabel || '').trim();
  if (!label) return true;
  if (FOLLOWUP_DISALLOWED_LABEL_RE.test(label)) return false;
  return FOLLOWUP_ELIGIBLE_LABEL_RE.test(label);
}

function checkVisit2Eligibility({ extracted, catalogService }) {
  if (extracted?.follow_up_visit_mentioned !== true && !extracted?.follow_up_date_time) return null;
  const serviceLabel = `${catalogService?.name || ''} ${extracted?.specific_service_name || ''} ${extracted?.matched_service || ''} ${extracted?.requested_service || ''}`;
  const primaryAt = parseValidDate(extracted?.preferred_date_time);
  const followUpAt = parseValidDate(extracted?.follow_up_date_time);
  if (primaryAt && followUpAt && followUpAt.getTime() <= primaryAt.getTime()) {
    return {
      code: 'visit2_followup_mismatch',
      severity: 'high',
      reason: 'Follow-up visit timestamp is not after the primary appointment timestamp',
    };
  }
  if (!isCatalogFollowUpEligible(catalogService, serviceLabel)) {
    return {
      code: 'visit2_followup_mismatch',
      severity: 'advisory',
      reason: 'Follow-up visit flagged on a service line without a standard included Visit 2',
    };
  }
  return null;
}

function checkCustomerIdentityMatch({ extracted, linkedCustomer, isOutbound = false, thirdPartyCallNature = false }) {
  if (isOutbound || thirdPartyCallNature || !linkedCustomer) return null;
  const storedLast = normToken(linkedCustomer.last_name);
  const statedLast = normToken(extracted?.last_name);
  if (storedLast && statedLast && storedLast !== statedLast) {
    return {
      code: 'customer_identity_mismatch',
      severity: 'medium',
      reason: 'Extracted caller surname differs from linked customer record surname',
    };
  }
  return null;
}

function checkBookingSlotConsistency({ extracted, appointmentResult }) {
  const confirmed = extracted?.appointment_confirmed === true || Boolean(appointmentResult?.scheduledServiceId);
  if (!confirmed) return null;
  const hasTime = Boolean(String(extracted?.preferred_date_time || '').trim() || appointmentResult?.scheduledDate);
  const hasStreet = Boolean(String(extracted?.address_line1 || '').trim() || appointmentResult?.serviceAddressVerified);
  if (!hasTime) {
    return {
      code: 'booking_slot_inconsistent',
      severity: 'medium',
      reason: 'Confirmed appointment is missing a concrete scheduled date/time',
    };
  }
  if (!hasStreet && !appointmentResult?.usedOnFileAddress) {
    return {
      code: 'booking_slot_inconsistent',
      severity: 'advisory',
      reason: 'Confirmed appointment has no extracted service street line',
    };
  }
  return null;
}

function evaluateCallSanityCourt({
  extracted = null,
  v2Extraction = null,
  appointmentResult = null,
  catalogService = null,
  linkedCustomer = null,
  isOutbound = false,
  thirdPartyCallNature = false,
  now = new Date(),
} = {}) {
  const checkedAt = (now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date()).toISOString();
  if (!extracted || typeof extracted !== 'object') {
    return { version: SANITY_COURT_VERSION, verdict: 'pass', checked_at: checkedAt, findings: [] };
  }
  const findings = [
    checkServiceRefusalContradiction({ extracted, v2Extraction, appointmentResult }),
    checkPriceCatalogAnomaly({ extracted, catalogService }),
    checkVisit2Eligibility({ extracted, catalogService }),
    checkCustomerIdentityMatch({ extracted, linkedCustomer, isOutbound, thirdPartyCallNature }),
    checkBookingSlotConsistency({ extracted, appointmentResult }),
  ].filter(Boolean);

  return {
    version: SANITY_COURT_VERSION,
    verdict: findings.length ? 'advisory' : 'pass',
    checked_at: checkedAt,
    findings,
  };
}

module.exports = {
  SANITY_COURT_VERSION,
  evaluateCallSanityCourt,
};
