// customers.service_preferences is a jsonb blob that two customer-facing
// writers rebuild wholesale (PUT /api/service-preferences, estimate accept).
// These keys are written only by the server (call pipeline / recipient opt-in,
// #5467) and must survive those rebuilds: the per-phone consent boundary.
const SERVER_OWNED_PREF_KEYS = [
  'consent_covered_phone_keys',
  'unconsented_slot_phone_keys',
  // The office's confirmation of an Attach-filed contact: never client-writable.
  'office_confirmed_slot_phones',
  // The phones the signed-in holder's own portal contacts save listed for contact login
  // (GATE_CONTACT_LOGIN_HOLDER_ONLY): written only by that save, never client-writable.
  'login_attested_phone_keys',
  // Explicit per-phone full-access grants written only by the holder's portal save
  // or verified owner/admin 360 action (GATE_CONTACT_FULL_ACCESS): never client-writable
  // from service preferences or estimate acceptance.
  'contact_access_grants',
  // Admin-verified app login keys (GATE_CONTACT_FULL_ACCESS): authorizes portal
  // sign-in separately from TCPA SMS consent (service_contacts_consent_at /
  // unconsented_slot_phone_keys), pruned by trigger 20261218100000 on slot edits.
  'admin_verified_login_phone_keys',
  // Third-party slot phones (e.g. realtor/lender arranger on a buyer-created account)
  // that may receive appointment texts but may never use contact login unless the
  // account holder explicitly attests them in the portal.
  'no_login_slot_phone_keys',
  // Promoted calling buyer-agent slot phones authorized to receive appointment
  // notices (without contact login, reports, or holder tracker links); separates
  // buyer-arranger callers from seller/non-caller real_estate_agent slots.
  'promoted_caller_slot_phone_keys',
  // SMS auto-linked household slots (GATE_SMS_HOUSEHOLD_AUTO_LINK): stays voice-isolated
  // across portal preference saves and estimate acceptance until office-confirmed.
  'auto_linked_sms_slot_phones',
  // Unconfirmed SMS auto-linked household contacts (GATE_SMS_HOUSEHOLD_AUTO_LINK):
  // stored only in server-owned prefs (never written to service_contact*_phone until
  // staff confirm), preserved across portal preference saves and estimate acceptance.
  'auto_linked_sms_contacts',
  // Who in the office saved the second phone, and when (services/call-second-phone.js): what lets it name the customer.
  'staff_saved_second_phone',
  // Tenants the customer said may have the service reports, who recorded it and when (customer-contact.js).
  'tenant_report_oks',
];

// `next` with every server-owned key carried over from `raw` (the stored blob).
function withServerOwnedPrefs(raw, next) {
  const out = { ...next };
  if (!raw || typeof raw !== 'object') return out;
  for (const key of SERVER_OWNED_PREF_KEYS) {
    if (raw[key] !== undefined) out[key] = raw[key];
  }
  return out;
}

module.exports = { SERVER_OWNED_PREF_KEYS, withServerOwnedPrefs };
