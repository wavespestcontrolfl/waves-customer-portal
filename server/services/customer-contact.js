/**
 * Customer contact routing.
 *
 * Small helper so every service that targets a "beneficiary" (the person
 * who experiences the service and should review it) picks the right phone
 * / email without each caller reimplementing the fallback logic.
 *
 *   getServiceContact(customer)  -> { phone, email, name }
 *     → returns service_contact_* when set, else falls back to the primary
 *       phone / email / first_name. Empty strings are treated as absent.
 *
 *   getBillingContact(customer, prefs)  -> { phone, email, name }
 *     → returns the billing recipient when notification_prefs.billing_email is
 *       set, else falls back to the primary (payer) contact.
 *
 *   getRecipientsForPurpose(customer, prefs, purpose, channel)
 *     → central resolver for operational vs billing recipient choices.
 *
 * Rules:
 *   - Fields are independent: a customer can have only a service phone but
 *     no service email, or vice-versa. Each field falls back to primary
 *     individually.
 *   - A whitespace-only value is treated as absent.
 */

function clean(v) {
  if (v == null) return '';
  const s = String(v).trim();
  return s;
}

function cleanEmail(v) {
  return clean(v).toLowerCase();
}

// Sentinel for "we could not READ the preferences", as distinct from "there is
// no preference row". Callers wrap their notification_prefs lookup in
// `.catch(() => PREFS_UNAVAILABLE)`; the notify-primary resolvers then fail
// CLOSED rather than treating an unreadable row as the default.
//
// Why this matters (codex #2992 P1): under the old opt-IN default a failed
// lookup produced `{}` and excluded the account holder, so an error could only
// drop a message. Under opt-OUT semantics the same `{}` would ADD the holder —
// silently overriding a stored `false` and texting someone who opted out. For
// every other field the sentinel behaves exactly like the `{}` these callers
// already passed (all reads undefined), so nothing else changes behavior.
const PREFS_UNAVAILABLE = Object.freeze({ __prefsUnavailable: true });

function prefsUnavailable(prefs) {
  return prefs === PREFS_UNAVAILABLE || prefs?.__prefsUnavailable === true;
}

function sameEmail(a, b) {
  const ea = cleanEmail(a);
  const eb = cleanEmail(b);
  return !!ea && !!eb && ea === eb;
}

function firstNameFrom(value) {
  return clean(value).split(/\s+/)[0] || '';
}

function getPrimaryContact(customer) {
  if (!customer) return { phone: '', email: '', name: '', role: 'primary' };
  return {
    phone: clean(customer.phone),
    email: clean(customer.email),
    name: clean(customer.first_name) || firstNameFrom(customer.company_name) || '',
    role: 'primary',
  };
}

// Up to three on-location contacts per customer. Slot 1 keeps the original
// column names so single-beneficiary consumers (getServiceContact) are
// untouched; slots 2/3 only participate in the multi-recipient fan-outs.
// `role` is the SLOT's label (drives sender semantics); `roleCol` is the
// column holding the PERSON's relationship to the service (home_buyer,
// tenant, ...) as extracted from the call — recorded for role-aware
// recipient selection later, no current sender reads it.
const SERVICE_CONTACT_SLOTS = [
  { name: 'service_contact_name', phone: 'service_contact_phone', email: 'service_contact_email', role: 'service_contact', roleCol: 'service_contact_role' },
  { name: 'service_contact2_name', phone: 'service_contact2_phone', email: 'service_contact2_email', role: 'service_contact_2', roleCol: 'service_contact2_role' },
  { name: 'service_contact3_name', phone: 'service_contact3_phone', email: 'service_contact3_email', role: 'service_contact_3', roleCol: 'service_contact3_role' },
];

const SERVICE_CONTACT_COLUMNS = SERVICE_CONTACT_SLOTS.flatMap((slot) => [slot.name, slot.phone, slot.email, slot.roleCol]);

// Raw cleaned slot values (no primary fallback) for the fan-out helpers.
function getServiceContactSlots(customer) {
  if (!customer) return [];
  return SERVICE_CONTACT_SLOTS.map((slot) => ({
    name: clean(customer[slot.name]),
    phone: clean(customer[slot.phone]),
    email: clean(customer[slot.email]),
    role: slot.role,
    contactRole: clean(customer[slot.roleCol]) || null,
  }));
}

const { phoneIdentityKey } = require('../utils/phone');

// Unconfirmed auto-linked slots/contacts (GATE_SMS_HOUSEHOLD_AUTO_LINK /
// GATE_CALL_CRM_ADDRESS_LINK): withheld from customer-facing name projections
// and contact login until staff confirm them.
const arrayOf = (v) => (Array.isArray(v) ? v : []);
const entryPhoneKey = (e) => (e && (e.phone_key || e.phone) ? phoneIdentityKey(String(e.phone_key || e.phone)) : null);

function unconfirmedAutoLinkedSmsKeys(customer = {}) {
  let prefs = customer?.service_preferences;
  if (typeof prefs === 'string') {
    try { prefs = JSON.parse(prefs); } catch { prefs = null; }
  }
  if (!prefs || typeof prefs !== 'object') return new Set();
  const confirmed = new Set(
    arrayOf(prefs.office_confirmed_slot_phones)
      .filter((e) => e && e.by && e.at)
      .map(entryPhoneKey)
      .filter(Boolean),
  );
  const entries = [...arrayOf(prefs.auto_linked_sms_slot_phones), ...arrayOf(prefs.auto_linked_sms_contacts)];
  return new Set(entries.map(entryPhoneKey).filter((k) => k && !confirmed.has(k)));
}

// Public customer-facing contact names (track/prep cards): omits unconfirmed SMS
// auto-linked slots so unverified sender names never leak onto customer pages.
function publicServiceContactNamesOf(customer) {
  const blocked = unconfirmedAutoLinkedSmsKeys(customer);
  return [...new Set(
    getServiceContactSlots(customer)
      .filter((slot) => slot.phone || slot.email)
      .filter((slot) => !slot.phone || !blocked.has(phoneIdentityKey(slot.phone)))
      .map((slot) => slot.name)
      .filter(Boolean),
  )];
}

// SMS to a service contact requires the row-level consent artifact
// (#2948). Shared by every phone-resolving path in this module. Kill
// switch: DISABLE_CONTACT_CONSENT_GATE=1.
function serviceContactsConsented(customer = {}) {
  return !!customer.service_contacts_consent_at
    || process.env.DISABLE_CONTACT_CONSENT_GATE === '1';
}

// Slot phones the account's consent stamp does NOT cover (#5467): an on-site
// contact the call pipeline filed while keeping the account's existing stamp
// for the other contacts. Held out of every TEXT resolver here until that
// person's own YES clears them — independent of the double opt-in gate.
function unconsentedSlotPhoneKeys(customer = {}) {
  let prefs = customer.service_preferences;
  if (typeof prefs === 'string') {
    try { prefs = JSON.parse(prefs); } catch { prefs = null; }
  }
  const keys = prefs && Array.isArray(prefs.unconsented_slot_phone_keys) ? prefs.unconsented_slot_phone_keys : [];
  return new Set(keys.map((k) => String(k || '').replace(/\D/g, '').slice(-10)).filter(Boolean));
}

function getServiceContact(customer) {
  if (!customer) return { phone: '', email: '', name: '', role: 'service_contact' };
  const svcPhone = clean(customer.service_contact_phone);
  const svcEmail = clean(customer.service_contact_email);
  const svcName = clean(customer.service_contact_name);
  const primary = getPrimaryContact(customer);
  return {
    phone: svcPhone || primary.phone,
    email: svcEmail || primary.email,
    name: svcName || primary.name,
    role: 'service_contact',
  };
}

// SMS-channel resolver for the single review/ask recipient: the slot-1
// service contact WHEN the row carries the consent artifact, else the
// primary account holder as a coherent identity (phone AND name together —
// never the primary's phone addressed with the contact's name). Email
// callers keep getServiceContact, which stays ungated.
// `heldPhoneKeys` (optional Set of last-10 keys): slot phones whose own
// opt-in ask is not confirmed yet. A send path never calls this directly:
// it goes through recipient-optin.js resolveServiceContactSmsRecipient,
// which reads those keys and passes them here.
function getServiceContactSmsRecipient(customer, { heldPhoneKeys = null } = {}) {
  if (!customer) return { phone: '', email: '', name: '', role: 'service_contact' };
  const svcPhone = clean(customer.service_contact_phone);
  const svcKey = svcPhone.replace(/\D/g, '').slice(-10);
  if (svcPhone && (!serviceContactsConsented(customer)
    || unconsentedSlotPhoneKeys(customer).has(svcKey)
    || (heldPhoneKeys && heldPhoneKeys.has(svcKey) && !samePhone(svcPhone, customer.phone)))) {
    return { ...getPrimaryContact(customer), role: 'primary' };
  }
  return getServiceContact(customer);
}

function getBillingContact(customer, prefs = {}) {
  if (!customer) return { phone: '', email: '', name: '', role: 'billing_contact' };
  const primary = getPrimaryContact(customer);
  const billingEmail = clean(prefs.billing_email);
  const billingName = billingEmail ? clean(prefs.billing_contact_name) : '';
  const hasDistinctBillingEmail = !!billingEmail && !sameEmail(billingEmail, primary.email);
  return {
    phone: primary.phone,
    email: billingEmail || primary.email,
    name: billingName || primary.name,
    role: hasDistinctBillingEmail ? 'billing_contact' : 'primary',
  };
}

function samePhone(a, b) {
  const da = clean(a).replace(/\D/g, '').slice(-10);
  const db = clean(b).replace(/\D/g, '').slice(-10);
  return !!da && !!db && da === db;
}

const APPOINTMENT_EXCLUDED_SLOT_ROLES = new Set(['home_seller', 'listing_agent', 'real_estate_agent', 'realtor']);
const CALLER_AUTHORIZED_AGENT_ROLES = new Set(['real_estate_agent', 'realtor']);

function slotExcludedFromAppointments(slot, customer = null) {
  const role = String(slot?.contactRole || '').trim().toLowerCase();
  if (!APPOINTMENT_EXCLUDED_SLOT_ROLES.has(role)) return false;
  if (!CALLER_AUTHORIZED_AGENT_ROLES.has(role)) return true;
  const phoneKey = phoneKeyOf(slot?.phone);
  return !(phoneKey && promotedCallerSlotPhoneKeys(customer || {}).has(phoneKey));
}

function excludedAppointmentIdentities(customer) {
  const phones = new Set();
  const emails = new Set();
  for (const slot of getServiceContactSlots(customer)) {
    if (!slotExcludedFromAppointments(slot, customer)) continue;
    const pk = phoneKeyOf(slot.phone);
    if (pk) phones.add(pk);
    const em = cleanEmail(slot.email);
    if (em) emails.add(em);
  }
  return { phones, emails };
}

function isAppointmentSlotEligible(slot, primaryPhone, contacts, held, excludedPhones) {
  const pk = phoneKeyOf(slot.phone);
  if (!pk || excludedPhones.has(pk)) return false;
  if (samePhone(slot.phone, primaryPhone) || contacts.some((c) => samePhone(c.phone, slot.phone))) return false;
  return !held.has(pk);
}

function getAppointmentContacts(customer, prefs = {}, { skipConsentGate = false } = {}) {
  if (!customer) return [];
  const primary = getPrimaryContact(customer);
  const contacts = [];

  // Consent gate (#2948 follow-up, owner-authorized 2026-07-23): service
  // contacts are texting targets, so they only fan out when the customer
  // row carries a consent artifact (portal attestation or the grandfather
  // backfill — every row with contacts has one as of 20260723000003).
  // Rows without a stamp fall back to texting the primary account holder
  // only. Kill switch: DISABLE_CONTACT_CONSENT_GATE=1 restores the old
  // ungated fanout. The artifact attests to TEXTS specifically, so the
  // email resolver passes skipConsentGate — without it, an unstamped row
  // rerouted email to the primary against appointment_notify_primary=false
  // AND double-delivered via the slot sweep (main regression 2026-07-23).
  if (skipConsentGate || serviceContactsConsented(customer)) {
    const held = skipConsentGate ? new Set() : unconsentedSlotPhoneKeys(customer);
    const { phones: excludedPhones } = excludedAppointmentIdentities(customer);
    for (const slot of getServiceContactSlots(customer)) {
      if (!isAppointmentSlotEligible(slot, primary.phone, contacts, held, excludedPhones)) continue;
      contacts.push({
        phone: slot.phone,
        email: slot.email || primary.email,
        name: slot.name || primary.name,
        role: slot.role,
      });
    }
  }

  // Opt-OUT, not opt-in: the account holder is always a legitimate recipient of
  // their own appointment info (own number, own consent validated at send time),
  // so only an EXPLICIT false removes them. Default-on because the opt-in
  // default failed silently — naming a spouse switched off the old
  // `!contacts.length` safety net and the holder stopped getting texts with no
  // signal to them or the owner (5 accounts hit this by 2026-07-24).
  //
  // That safety net is deliberately GONE rather than OR'd in (codex #2992 P1):
  // `!contacts.length || …` overrode an explicit `false`, so unchecking the
  // toggle did nothing for an account with no distinct consented contact — the
  // UI promised an opt-out the send path ignored. Under opt-out semantics the
  // net is redundant anyway: an absent preference already resolves to true.
  //
  // Safe for the legacy `false` rows only because 20260725000002 backfills them
  // BEFORE this code serves traffic — Railway runs migrations pre-deploy and a
  // failed migration blocks the deploy, so this cannot go live without it.
  const notifyPrimary = !prefsUnavailable(prefs) && prefs.appointment_notify_primary !== false;
  if (notifyPrimary && primary.phone && !contacts.some(c => samePhone(c.phone, primary.phone))) {
    contacts.push({ ...primary, role: 'primary' });
  }

  return contacts;
}

function uniqueByEmail(contacts = []) {
  const seen = new Set();
  return contacts.filter((contact) => {
    const email = cleanEmail(contact.email);
    if (!email || seen.has(email)) return false;
    seen.add(email);
    return true;
  });
}

function getInvoiceEmailRecipients(customer, prefs = {}) {
  const billing = getBillingContact(customer, prefs);
  return uniqueByEmail([billing]);
}

function getReceiptEmailRecipients(customer, prefs = {}) {
  return getInvoiceEmailRecipients(customer, prefs);
}

// The portal-wide "Email Messages" kill switch and the "Service Complete
// Report" toggle both apply to the service-report email, the way the
// grouped-visit twin (visit-completion-summary.js summaryEmailRecipients)
// and the SMS leg (messaging/policy.js purpose 'service_completion' ->
// prefsColumn 'service_completed') already enforce them. Exported
// separately from getServiceReportEmailRecipients (below) so a caller whose
// skip-reason text drives closeout classification (service-report/
// email-delivery.js) can tell "the customer explicitly opted out" apart
// from "there's no recipient on file" / "the prefs lookup failed" — all
// three collapse to the same empty recipients array otherwise, but they are
// very different things for a closeout alert (one is a policy choice that
// needs no staff action; the others are real gaps).
function serviceReportEmailOptedOut(prefs) {
  return prefs?.email_enabled === false || prefs?.service_completed === false;
}

// Service contacts who do not get the visit's findings (reports, report
// links): a contact recorded as a tenant (service reports open to them once
// the customer says yes, serviceReportWithheldFromSlot below), a real estate agent / listing agent,
// or a home seller (owner 2026-12-15 "fix" — keeps seller/transaction agents
// out of a buyer's paid inspection and service reports), and every on-site
// contact on a property-manager account unless that contact is recorded as a
// manager or landlord. A manager reports findings to the owner, not the
// occupant (property-manager vendor agreements require it). Slots added by
// hand carry no role, so on a manager account they count as occupants; a
// manager-side copy goes through the billing recipient instead. Appointment
// texts are unchanged: an occupant still needs to know when the tech arrives.
// A profile's own account holder always gets their own reports (owner
// 2026-10-05): to keep a tenant out, list them as an on-site contact under
// the manager's or owner's profile, never as a profile's holder.
const REPORT_ALLOWED_ROLES_ON_MANAGED_ACCOUNT = new Set(['property_manager', 'landlord']);
const REPORT_WITHHELD_SLOT_ROLES = new Set(['tenant', 'real_estate_agent', 'realtor', 'listing_agent', 'home_seller']);

// The account-level role. A primary (or unlinked) profile's own contact_role
// is the account's. A property profile's contact_role describes that
// property's contact (a tenant on a rental, say), so its account role is
// account_contact_role, which withAccountPrimaryFallback /
// withAccountPrimaryContactStrict copy from the account primary ('' when the primary
// has none). A property profile without that field has an unknown account
// role (its primary is missing or unread) and counts as managed: withhold
// rather than guess.
function managedAccount(customer) {
  if (isSecondaryProfile(customer)) {
    if (!Object.prototype.hasOwnProperty.call(customer, 'account_contact_role')) return true;
    return clean(customer.account_contact_role).toLowerCase() === 'property_manager';
  }
  return clean(customer?.contact_role).toLowerCase() === 'property_manager';
}

function slotWithheldFromReports(customer, slot) {
  const role = String(slot?.contactRole || '').trim().toLowerCase();
  if (REPORT_WITHHELD_SLOT_ROLES.has(role)) return true;
  return managedAccount(customer) && !REPORT_ALLOWED_ROLES_ON_MANAGED_ACCOUNT.has(role);
}

// The person in a contact slot: their phone, or their email when the slot has no phone.
function slotPersonKey(slot) {
  return phoneKeyOf(slot?.phone) || cleanEmail(slot?.email);
}

function tenantReportOks(customer) {
  const oks = parsedServicePrefs(customer || {}).tenant_report_oks;
  return (Array.isArray(oks) ? oks : []).filter((entry) => entry && entry.person_key && entry.by && entry.at);
}

// Whether a visit's SERVICE REPORT is withheld from this slot. The rule above, except that a tenant may have the
// reports once the customer has said yes (owner 2026-12-28) and the office recorded it on Customer 360. The yes
// belongs to the person (slotPersonKey), so a new tenant in the same slot starts at no, and a row read without
// service_preferences counts as no. It opens service reports only: project reports, the account's live tracker link
// (it carries the invoice) and full app access still follow slotWithheldFromReports.
function serviceReportWithheldFromSlot(customer, slot) {
  if (!slotWithheldFromReports(customer, slot)) return false;
  if (String(slot?.contactRole || '').trim().toLowerCase() !== 'tenant') return true;
  const person = slotPersonKey(slot);
  return !person || !tenantReportOks(customer).some((entry) => entry.person_key === person);
}

// The service_preferences value with the customer's yes for this tenant recorded, or taken back.
function withTenantReportOk(customer, slot, { ok, by }) {
  const person = slotPersonKey(slot);
  const others = tenantReportOks(customer).filter((entry) => entry.person_key !== person);
  return {
    ...parsedServicePrefs(customer),
    tenant_report_oks: ok ? [...others, { person_key: person, by, at: new Date().toISOString() }] : others,
  };
}

// Report-withheld service contacts (tenants, real estate / listing agents,
// home sellers, managed-account occupants) must NEVER receive the account
// holder's /track/:token link, which exposes serviceReportToken and
// invoiceToken once the visit completes (owner 2026-12-15 "fix").
function contactWithheldFromReports(customer, contact) {
  if (!customer || !contact || !isServiceContactRole(contact.role)) return false;
  return getServiceContactSlots(customer).some((slot) => (
    (slot.role === contact.role || (contact.phone && slot.phone && samePhone(slot.phone, contact.phone)))
    && slotWithheldFromReports(customer, slot)
  ));
}

function enRouteTrackerVarsForContact(customer, contact, { trackClause = '', trackUrl = '' } = {}) {
  if (contactWithheldFromReports(customer, contact)) return { track_clause: '', track_url: '' };
  return { track_clause: trackClause, track_url: trackUrl || '' };
}

function allowedReportBillingRecipient(customer, prefs, primary, withheldEmails) {
  if (prefs.service_report_notify_billing !== true || !clean(prefs.billing_email)) return null;
  const billing = getBillingContact(customer, prefs);
  if (!sameEmail(billing.email, primary.email) && withheldEmails.has(cleanEmail(billing.email))) return null;
  return billing;
}

function getServiceReportEmailRecipients(customer, prefs = {}) {
  if (!customer) return [];
  // This resolver previously only consulted
  // service_report_notify_primary/_billing, so an opted-out customer still
  // got the report email + PDF after every completed visit. A failed prefs
  // lookup (PREFS_UNAVAILABLE) must fail CLOSED here too: it matches
  // neither boolean check in serviceReportEmailOptedOut, and without this
  // the service-contact loop right after would still add secondary
  // recipients (the per-recipient notifyPrimary/notifyBilling checks only
  // suppress the primary/billing contact, not the service contacts already
  // pushed).
  if (prefsUnavailable(prefs) || serviceReportEmailOptedOut(prefs)) return [];
  const primary = getPrimaryContact(customer);
  const recipients = [];

  // Deny wins: an address recorded on any withheld slot is withheld, even when
  // another slot carries it too.
  const slots = getServiceContactSlots(customer);
  const withheldEmails = new Set(slots.filter((slot) => slot.email && serviceReportWithheldFromSlot(customer, slot))
    .map((slot) => cleanEmail(slot.email)));
  for (const slot of slots) {
    const distinct = !!slot.email && !sameEmail(slot.email, primary.email);
    if (!distinct || withheldEmails.has(cleanEmail(slot.email))) continue;
    recipients.push({
      phone: slot.phone || primary.phone,
      email: slot.email,
      name: slot.name || primary.name,
      role: slot.role,
    });
  }

  // Opt-OUT, same as getAppointmentContacts — including dropping the old
  // `!recipients.length` net so an explicit false is actually honored, and
  // failing closed when the preferences could not be read. The opt-in default
  // failed the same silent way here: adding a contact EMAIL switched the net
  // off. This path is MORE exposed than the appointment one because it is not
  // behind the consent artifact, so an unstamped row dropped the holder too
  // (3 accounts were live in that state on 2026-07-24).
  const notifyPrimary = !prefsUnavailable(prefs) && prefs.service_report_notify_primary !== false;
  // Billing-recipient copy is only meaningful when a billing_email is set —
  // without one the billing contact IS the primary, which the notify-primary
  // toggle already covers. A billing email that also sits on a withheld slot
  // (unless it is the primary holder's own address) stays withheld.
  const billing = allowedReportBillingRecipient(customer, prefs, primary, withheldEmails);
  return uniqueByEmail([
    ...recipients,
    notifyPrimary ? primary : null,
    billing,
  ].filter(Boolean));
}

function getRecipientsForPurpose(customer, prefs = {}, purpose, channel = 'sms') {
  const normalizedPurpose = String(purpose || '').trim();
  const normalizedChannel = String(channel || '').trim();
  if (normalizedChannel === 'email') {
    if (normalizedPurpose === 'invoice') return getInvoiceEmailRecipients(customer, prefs);
    if (normalizedPurpose === 'receipt') return getReceiptEmailRecipients(customer, prefs);
    if (normalizedPurpose === 'service_report') return getServiceReportEmailRecipients(customer, prefs);
  }
  if (['appointment', 'appointment_reminder', 'tech_en_route'].includes(normalizedPurpose)) {
    return getAppointmentContacts(customer, prefs);
  }
  if (normalizedPurpose === 'billing' || normalizedPurpose === 'payment_link') {
    return [getBillingContact(customer, prefs)].filter((contact) => clean(contact.phone));
  }
  return [getPrimaryContact(customer)].filter((contact) => clean(contact.phone) || clean(contact.email));
}

// ---------------------------------------------------------------------------
// Multi-property (frozen sibling-row model, customer_accounts /
// customers.is_primary_profile): a secondary "Additional property" row is the
// SAME person as the account's primary profile — the accept flow mints it
// from the owner's own estimate (phone copied, email copied when present).
// Senders that resolve recipients from that property row alone (appointment
// email, accept onboarding email, accept SMS) reach nobody when the row
// carries no address, even though the account primary does (#1995 A/D).
//
// withAccountPrimaryFallback fills ONLY the blank contact fields
// (phone / email / first_name) from the primary row — a value the property
// row carries always wins, so a genuinely different tenant/buyer contact on
// the row is never overridden. Pure; the loader below does the one DB read.
// Fails open to the row as-is: a lookup failure restores today's behavior,
// never an extra address.
function isSecondaryProfile(row) {
  return !!row && row.is_primary_profile !== true && !!row.account_id;
}

function withAccountPrimaryFallback(row, primaryRow) {
  if (!row || !primaryRow || !isSecondaryProfile(row)) return row;
  if (String(primaryRow.id || '') && String(primaryRow.id) === String(row.id)) return row;
  const out = { ...row };
  const filled = [];
  for (const col of ['phone', 'email', 'first_name']) {
    if (!clean(row[col]) && clean(primaryRow[col])) {
      out[col] = clean(primaryRow[col]);
      filled.push(col);
    }
  }
  if (filled.length) {
    out.account_primary_fallback = { customer_id: primaryRow.id, fields: filled };
  }
  // The account's role (property manager, ...) is an account fact, kept apart
  // from the property row's own contact_role: the report rule
  // (slotWithheldFromReports) sees a manager account on every property.
  // Always set ('' = no role): an absent field means the role is unknown.
  out.account_contact_role = clean(primaryRow.contact_role);
  return out;
}

// Loads the account's primary profile (id / first_name / phone / email) for a
// secondary-profile row; null when the row is primary, unlinked, or the read
// fails by default. Delivery authorization opts into rethrow and holds the
// source profile FOR SHARE through its dispatch claim; other callers keep
// the existing best-effort fallback. forShare requires a transaction handle.
async function loadAccountPrimaryRow(row, { db = null, forShare = false, rethrow = false } = {}) {
  if (!isSecondaryProfile(row)) return null;
  try {
    const knex = db || require('../models/db');
    let query = knex('customers').where({ account_id: row.account_id, is_primary_profile: true });
    if (forShare) query = query.forShare();
    const primary = await query
      .whereNull('deleted_at')
      .first('id', 'first_name', 'phone', 'email', 'contact_role');
    return primary && String(primary.id) !== String(row.id) ? primary : null;
  } catch (err) {
    if (rethrow) throw err;
    return null;
  }
}

// The strict form of withAccountPrimaryContact, for senders that apply the
// report rule: the row with the primary's blank contact fields filled in and
// account_contact_role set. Requires account_id and is_primary_profile on the
// row. A failed read throws, and so does a linked property whose primary is
// gone (archived): the caller retries rather than send findings to an
// occupant of a managed rental.
async function withAccountPrimaryContactStrict(row, { db = null, forShare = false } = {}) {
  if (!isSecondaryProfile(row)) return row;
  const primary = await loadAccountPrimaryRow(row, { db, rethrow: true, forShare });
  if (!primary) throw new Error('account primary profile not found');
  return withAccountPrimaryFallback(row, primary);
}

// One-call form: the row with the primary's contact fields filled in where
// the row's own are blank. Requires the row to carry account_id and
// is_primary_profile (callers add them to their select).
async function withAccountPrimaryContact(row, opts = {}) {
  const primary = await loadAccountPrimaryRow(row, opts);
  return withAccountPrimaryFallback(row, primary);
}

// Last-10-digit key of a phone ('' when none) — the identity recipient_optin
// and the contact-login session claim both use.
function phoneKeyOf(value) {
  return clean(value).replace(/\D/g, '').slice(-10);
}

// The on-location contact slot a phone key occupies on this customer row
// (contact login, GATE_CONTACT_LOGIN): the FIRST slot whose phone matches,
// never a slot whose phone is the account holder's own number (that person
// signs in as the holder). Null when the key is not a contact here.
// `slot` is 1-based (the column family), `role` the slot's sender label.
function findServiceContactSlotByPhoneKey(customer, phoneKey) {
  const key = phoneKeyOf(phoneKey);
  if (!customer || !key || key.length < 10) return null;
  if (phoneKeyOf(customer.phone) === key) return null;
  const slots = getServiceContactSlots(customer);
  for (let i = 0; i < slots.length; i += 1) {
    const slot = slots[i];
    if (slot.phone && phoneKeyOf(slot.phone) === key) {
      return { slot: i + 1, name: slot.name, phone: slot.phone, email: slot.email, role: slot.role, contactRole: slot.contactRole, phoneKey: key };
    }
  }
  return null;
}

// Contact login (GATE_CONTACT_LOGIN): may the person at this slot phone sign
// in as a contact? Only a number the account holder put there and attested
// to (service_contacts_consent_at) — the same boundary every text resolver
// applies. A phone the call pipeline inferred and filed as unconsented
// (unconsented_slot_phone_keys, #5467) waits for that person's own YES,
// exactly as their texts do: a plausible-but-wrong inferred number must not
// become a login to the customer's address, schedule and reports (codex
// #6363 r4 security P2). The ACTUAL stamp, never serviceContactsConsented:
// that helper honors DISABLE_CONTACT_CONSENT_GATE=1, the SMS fan-out rollback
// switch, which must not open the login to unstamped numbers (codex r6 P1).
//
// GATE_CONTACT_LOGIN_HOLDER_ONLY (security audit run 3, dark): the stamp alone
// stops being enough. The call pipeline stamps a number from an unauthenticated
// caller's words ('call_pipeline_request'), and a recipient's own YES can lift
// the unconsented hold while an older holder stamp stays, so neither the stamp
// nor its source says the HOLDER approved THIS phone. With the gate on, a slot
// may sign in only when the holder's own portal save listed that phone
// (service_preferences.login_attested_phone_keys, written only by
// loginAttestedPrefs below). Texts are untouched.
function parsedServicePrefs(customer = {}) {
  let prefs = customer.service_preferences;
  if (typeof prefs === 'string') {
    try { prefs = JSON.parse(prefs); } catch { prefs = null; }
  }
  return prefs && typeof prefs === 'object' && !Array.isArray(prefs) ? prefs : {};
}

function loginAttestedPhoneKeys(customer = {}) {
  const keys = parsedServicePrefs(customer).login_attested_phone_keys;
  return new Set((Array.isArray(keys) ? keys : []).map((k) => phoneKeyOf(k)).filter(Boolean));
}

function adminVerifiedLoginPhoneKeys(customer = {}) {
  const keys = parsedServicePrefs(customer).admin_verified_login_phone_keys;
  return new Set((Array.isArray(keys) ? keys : []).map((k) => phoneKeyOf(k)).filter(Boolean));
}

function noLoginSlotPhoneKeys(customer = {}) {
  const keys = parsedServicePrefs(customer).no_login_slot_phone_keys;
  return new Set((Array.isArray(keys) ? keys : []).map((k) => phoneKeyOf(k)).filter(Boolean));
}

function promotedCallerSlotPhoneKeys(customer = {}) {
  const keys = parsedServicePrefs(customer).promoted_caller_slot_phone_keys;
  return new Set((Array.isArray(keys) ? keys : []).map((k) => phoneKeyOf(k)).filter(Boolean));
}

function emailWithheldFromReports(customer, email) {
  const target = cleanEmail(email);
  if (!customer || !target) return false;
  return getServiceContactSlots(customer).some((slot) => (
    slot.email && cleanEmail(slot.email) === target && slotWithheldFromReports(customer, slot)
  ));
}

// The service_preferences value a holder's portal contacts save writes, from
// the LOCKED row and the phones that save leaves stored. `attested` is true
// only when the signed-in holder confirmed the consent statement on this save
// (the same condition that stamps portal_account_holder); any other save drops
// the list. Returns undefined when nothing needs writing.
function loginAttestedPrefs(lockedRow, phones, attested) {
  const prefs = { ...parsedServicePrefs(lockedRow) };
  if (attested === true) {
    const attestedKeys = [...new Set((phones || []).map((p) => phoneKeyOf(p)).filter((k) => k.length >= 10))];
    prefs.login_attested_phone_keys = attestedKeys;
  } else if (Object.prototype.hasOwnProperty.call(prefs, 'login_attested_phone_keys')) {
    delete prefs.login_attested_phone_keys;
  } else {
    return undefined;
  }
  return prefs;
}

// Prune any phone keys from unconsented_slot_phone_keys that are no longer
// stored in any surviving contact slot, so removing an unconsented contact
// clears stale unconsented entries instead of poisoning future re-adds (P1-E2).
function pruneRemovedUnconsentedSlotKeys(lockedRow, survivingPhones, existingPrefs = null) {
  const base = existingPrefs !== null && existingPrefs !== undefined
    ? { ...existingPrefs }
    : { ...parsedServicePrefs(lockedRow) };
  if (!Array.isArray(base.unconsented_slot_phone_keys) || !base.unconsented_slot_phone_keys.length) {
    return existingPrefs;
  }
  const keptSet = new Set((survivingPhones || []).map((p) => phoneKeyOf(p)).filter((k) => k.length >= 10));
  const nextKeys = base.unconsented_slot_phone_keys.filter((k) => keptSet.has(phoneKeyOf(k)));
  if (nextKeys.length === base.unconsented_slot_phone_keys.length) return existingPrefs;
  if (nextKeys.length) base.unconsented_slot_phone_keys = nextKeys;
  else delete base.unconsented_slot_phone_keys;
  return base;
}

function contactSlotMayLogIn(customer, phoneKey) {
  const key = phoneKeyOf(phoneKey);
  if (!customer || !key) return false;
  if (unconfirmedAutoLinkedSmsKeys(customer).has(phoneIdentityKey(phoneKey))) return false;
  const gates = require('../config/feature-gates');
  // Admin-verified app access (GATE_CONTACT_FULL_ACCESS) authorizes portal
  // sign-in independently of TCPA SMS consent so office grants never lift SMS
  // unconsented holds or stamp account-wide text consent.
  if (gates.contactFullAccessLive?.() && adminVerifiedLoginPhoneKeys(customer).has(key) && !noLoginSlotPhoneKeys(customer).has(key)) {
    return true;
  }
  if (!customer.service_contacts_consent_at || unconsentedSlotPhoneKeys(customer).has(key)) return false;
  if (noLoginSlotPhoneKeys(customer).has(key) && !loginAttestedPhoneKeys(customer).has(key)) return false;
  if (!gates.contactLoginHolderOnlyLive()) return true;
  return loginAttestedPhoneKeys(customer).has(key);
}

// True if this customer has a distinct service contact configured (any slot).
// Used by audit tools + the admin UI to surface a "Service contact: …" chip.
function hasDistinctServiceContact(customer) {
  if (!customer) return false;
  return getServiceContactSlots(customer).some((slot) => slot.phone || slot.email);
}

// True for any service-contact role variant (service_contact,
// service_contact_2, service_contact_3) — senders use this to pick the
// `service_contact_authorized` identity trust level.
function isServiceContactRole(role) {
  return String(role || '').startsWith('service_contact');
}

// Mark role='tenant' on every existing contact slot holding one of `phoneKeys`, under the caller's
// `customers FOR UPDATE` row lock (never creates/clears/widens slots or consent stamps).
async function markServiceContactSlotsAsTenant(trx, customerOrId, phoneKeys = []) {
  const keys = new Set((Array.isArray(phoneKeys) ? phoneKeys : [phoneKeys]).map(phoneKeyOf).filter(Boolean));
  if (!keys.size) return 0;
  const cust = typeof customerOrId === 'object' && customerOrId !== null
    ? customerOrId
    : await trx('customers').where({ id: customerOrId }).forUpdate().first();
  if (!cust) return 0;
  const patch = {};
  for (const slot of SERVICE_CONTACT_SLOTS) {
    const key = phoneKeyOf(cust[slot.phone]);
    if (key && keys.has(key) && String(cust[slot.roleCol] || '').trim().toLowerCase() !== 'tenant') {
      patch[slot.roleCol] = 'tenant';
    }
  }
  const changed = Object.keys(patch).length;
  if (!changed) return 0;
  patch.updated_at = trx.fn.now();
  await trx('customers').where({ id: cust.id }).update(patch);
  return changed;
}

module.exports = {
  PREFS_UNAVAILABLE,
  prefsUnavailable,
  SERVICE_CONTACT_SLOTS,
  SERVICE_CONTACT_COLUMNS,
  firstNameFrom,
  getPrimaryContact,
  samePhone,
  getServiceContact,
  getServiceContactSmsRecipient,
  getServiceContactSlots,
  publicServiceContactNamesOf,
  contactSlotMayLogIn,
  loginAttestedPrefs,
  loginAttestedPhoneKeys,
  adminVerifiedLoginPhoneKeys,
  noLoginSlotPhoneKeys,
  promotedCallerSlotPhoneKeys,
  unconsentedSlotPhoneKeys,
  pruneRemovedUnconsentedSlotKeys,
  findServiceContactSlotByPhoneKey,
  phoneKeyOf,
  isServiceContactRole,
  markServiceContactSlotsAsTenant,
  slotWithheldFromReports,
  serviceReportWithheldFromSlot,
  withTenantReportOk,
  slotPersonKey,
  slotExcludedFromAppointments,
  excludedAppointmentIdentities,
  contactWithheldFromReports,
  enRouteTrackerVarsForContact,
  emailWithheldFromReports,
  REPORT_WITHHELD_SLOT_ROLES,
  APPOINTMENT_EXCLUDED_SLOT_ROLES,
  serviceContactsConsented,
  withAccountPrimaryContactStrict,
  getBillingContact,
  getAppointmentContacts,
  getInvoiceEmailRecipients,
  getReceiptEmailRecipients,
  getServiceReportEmailRecipients,
  serviceReportEmailOptedOut,
  getRecipientsForPurpose,
  hasDistinctServiceContact,
  isSecondaryProfile,
  withAccountPrimaryFallback,
  loadAccountPrimaryRow,
  withAccountPrimaryContact,
};
