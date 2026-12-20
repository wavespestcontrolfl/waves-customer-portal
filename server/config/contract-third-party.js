'use strict';

/**
 * Single source of truth for third-party contract sending (Email-first PR 2,
 * owner 2026-12-19, Fable 5.2 + Astra 6.3 advised).
 *
 * Fail-closed allowlist: unfamiliar templates, FDACS-13692, commercial Net-30
 * agreements, termite annual/bond/builder/warranty documents, and marketing
 * guides stay customer-only.
 */
// Strict single bare-mailbox addr-spec (rejects display-name wrappers like
// "Example<user@example.test>", quotes, commas, angle brackets, whitespace).
const STRICT_BARE_EMAIL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const { toE164 } = require('../utils/phone');

function isValidBareEmail(value) {
  const email = String(value == null ? '' : value).trim().toLowerCase();
  if (!email || email.length > 254 || !STRICT_BARE_EMAIL_RE.test(email)) return false;
  const at = email.indexOf('@');
  const local = email.slice(0, at);
  if (!local || local.length > 64) return false;
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  return true;
}

const THIRD_PARTY_ROLE_LABELS = Object.freeze({
  property_manager: 'Property manager',
  landlord: 'Landlord',
  spouse: 'Spouse',
  authorized_agent: 'Authorized agent',
  other: 'Other recipient',
});

const THIRD_PARTY_ROLES = Object.freeze(Object.keys(THIRD_PARTY_ROLE_LABELS));

const THIRD_PARTY_ALLOWED_TEMPLATE_KEYS = new Set([
  // Prep instructions & non-FDACS notices
  'prep.bed_bug',
  'notice.wdo_inspection',
  // View-only treatment outlines
  'treatment_outline.bed_bug',
  'treatment_outline.bora_care',
  'treatment_outline.drywood_termite_foam',
  'treatment_outline.pre_slab_termite',
  'treatment_outline.rodent_exclusion',
  'treatment_outline.termite_bait',
  'treatment_outline.termite_trenching',
  // Standard residential & specialty agreements (require signing-authority attestation)
  'service_agreement.bora_care',
  'service_agreement.residential_pest',
  'service_agreement.lawn_ornamental',
  'service_agreement.rodent_exclusion_guarantee',
]);

function clean(value) {
  return String(value == null ? '' : value).trim();
}

function isThirdPartyTemplateAllowed(templateKey) {
  return THIRD_PARTY_ALLOWED_TEMPLATE_KEYS.has(clean(templateKey));
}

function isThirdPartyContract(contract) {
  return clean(contract?.recipient_type || contract?.recipientType).toLowerCase() === 'third_party';
}

function isLegacyUnverifiedContract(contract) {
  return clean(contract?.recipient_type || contract?.recipientType).toLowerCase() === 'legacy_unverified';
}

function isNonCustomerContract(contract) {
  return isThirdPartyContract(contract) || isLegacyUnverifiedContract(contract);
}

function thirdPartyRoleLabel(role) {
  const key = clean(role).toLowerCase();
  return THIRD_PARTY_ROLE_LABELS[key] || 'Authorized representative';
}

function firstNameFromFull(fullName, fallback = 'there') {
  const text = clean(fullName);
  if (!text) return fallback;
  return text.split(/\s+/)[0] || fallback;
}

function parseDocumentSnapshot(contract) {
  const raw = contract?.document_variables_snapshot;
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function frozenCustomerName(contract, customer = null, fallback = 'Customer') {
  const fromSnap = clean(parseDocumentSnapshot(contract)?.customer?.name);
  if (fromSnap) return fromSnap;
  const joined = [clean(customer?.first_name), clean(customer?.last_name)].filter(Boolean).join(' ');
  return joined || clean(customer?.company_name) || fallback;
}

function frozenPropertyAddress(contract, customer = null, fallback = 'the serviced property') {
  const snap = parseDocumentSnapshot(contract);
  const fromSnap = clean(snap?.customer?.address || snap?.estimate?.address);
  if (fromSnap) return fromSnap;
  return clean(customer?.address_line1) || clean(customer?.city) || fallback;
}

function normalizeTextKey(value) {
  return clean(value).replace(/\s+/g, ' ').toLowerCase();
}

function normalizePhoneKey(value) {
  const raw = clean(value);
  if (!raw) return '';
  const e164 = toE164(raw);
  if (e164) return e164;
  return raw.replace(/\D/g, '');
}

function validateCustomerModeOverrides({
  recipientName,
  recipientEmail,
  recipientPhone,
  customer,
  customerSignerName,
}) {
  const email = clean(recipientEmail).toLowerCase();
  const customerEmail = clean(customer?.email).toLowerCase();
  if (email && (!customerEmail || email !== customerEmail)) {
    throw thirdPartyValidationError(
      'Use third-party mode to send a document to a different email address.',
      'THIRD_PARTY_MODE_REQUIRED',
      422,
    );
  }
  const phone = normalizePhoneKey(recipientPhone);
  const customerPhone = normalizePhoneKey(customer?.phone);
  if (phone && (!customerPhone || phone !== customerPhone)) {
    throw thirdPartyValidationError(
      'Recipient phone must match the customer phone on file.',
      'THIRD_PARTY_MODE_REQUIRED',
      422,
    );
  }
  const nameKey = normalizeTextKey(recipientName);
  if (nameKey) {
    const allowedNames = new Set([
      normalizeTextKey(customerSignerName),
      normalizeTextKey(customer?.company_name),
      normalizeTextKey(`${clean(customer?.first_name)} ${clean(customer?.last_name)}`),
    ].filter(Boolean));
    if (!allowedNames.has(nameKey)) {
      throw thirdPartyValidationError(
        'Use third-party mode to send a document to a different recipient.',
        'THIRD_PARTY_MODE_REQUIRED',
        422,
      );
    }
  }
}

function thirdPartyValidationError(message, code, status = 400) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  return err;
}

function validateThirdPartyInput({
  recipientName,
  recipientEmail,
  recipientPhone,
  recipientRole,
  authorityConfirmed,
  requiresSignature = true,
} = {}) {
  const name = clean(recipientName);
  const email = clean(recipientEmail).toLowerCase();
  const phone = clean(recipientPhone);
  const role = clean(recipientRole).toLowerCase();

  if (phone) {
    throw thirdPartyValidationError(
      'Third-party contract sending is email-only for now. Remove the phone number and send by email.',
      'THIRD_PARTY_SMS_UNAVAILABLE',
      400,
    );
  }
  if (name.length < 2 || name.length > 180) {
    throw thirdPartyValidationError(
      'Enter the third-party recipient’s full name (2 to 180 characters).',
      'THIRD_PARTY_NAME_REQUIRED',
      400,
    );
  }
  if (!isValidBareEmail(email)) {
    throw thirdPartyValidationError(
      'Enter a valid bare email address (e.g. name@example.com) for the third-party recipient.',
      'THIRD_PARTY_EMAIL_REQUIRED',
      400,
    );
  }
  if (!THIRD_PARTY_ROLES.includes(role)) {
    throw thirdPartyValidationError(
      'Select a valid role for the third-party recipient.',
      'THIRD_PARTY_ROLE_REQUIRED',
      400,
    );
  }
  if (requiresSignature && authorityConfirmed !== true) {
    throw thirdPartyValidationError(
      'Confirm that this recipient is authorized to sign for the customer before sending.',
      'THIRD_PARTY_AUTHORITY_REQUIRED',
      400,
    );
  }

  return {
    recipientType: 'third_party',
    recipientName: name,
    recipientEmail: email,
    recipientPhone: null,
    recipientRole: role,
  };
}

module.exports = {
  THIRD_PARTY_ROLES,
  THIRD_PARTY_ROLE_LABELS,
  THIRD_PARTY_ALLOWED_TEMPLATE_KEYS,
  isValidBareEmail,
  isThirdPartyTemplateAllowed,
  isThirdPartyContract,
  isLegacyUnverifiedContract,
  isNonCustomerContract,
  thirdPartyRoleLabel,
  firstNameFromFull,
  parseDocumentSnapshot,
  frozenCustomerName,
  frozenPropertyAddress,
  validateCustomerModeOverrides,
  validateThirdPartyInput,
};
