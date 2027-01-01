/**
 * Appointment notice emails (direct channel delivery and SMS-failure fallback).
 *
 * Most appointment notifications are SMS-first (see services/appointment-reminders.js
 * and services/twilio.js sendTechEnRoute), where email sends when the customer picked
 * Email / Both, on promoted channels (e.g. new-client booking confirmations, one-time
 * 72h reminders under GATE_REMINDER_72H_EMAIL_FIRST, and 24h reminders under
 * GATE_REMINDER_24H_ALWAYS_EMAIL), or as an automatic fallback when SMS cannot be
 * delivered (landline / carrier-undeliverable / no mobile on file / blocked).
 *
 * Templates (seeded by 20260616000002_seed_appointment_email_templates.js):
 *   appointment.confirmation
 *   appointment.reminder_72h
 *   appointment.reminder_24h
 *   appointment.en_route
 *   appointment.rescheduled, appointment.cancelled (seeded by
 *   20261025030000_seed_move_notice_email_templates.js; GATE_MOVE_NOTICE_EMAIL)
 *
 * All four are required transactional notices (suppression group
 * transactional_required) so appointment info reaches the customer even if they
 * have unsubscribed from marketing email. Mirrors account-membership-email.js.
 */

const crypto = require('crypto');
const db = require('../models/db');
const logger = require('./logger');
const EmailTemplateLibrary = require('./email-template-library');
const { servicesForVisitSentence } = require('./service-phrase');
const {
  getPrimaryContact,
  getAppointmentContacts,
  getServiceContactSlots,
  slotExcludedFromAppointments,
  excludedAppointmentIdentities,
  emailWithheldFromReports,
  SERVICE_CONTACT_COLUMNS,
  PREFS_UNAVAILABLE,
  withAccountPrimaryContact,
} = require('./customer-contact');
const { portalUrl: buildPortalUrl } = require('../utils/portal-url');
const { WAVES_SUPPORT_PHONE_DISPLAY } = require('../constants/business');
const { propertyDisplayLabel } = require('../utils/property-display');
const { formatETDay, formatETDate, formatETTime, etDateString } = require('../utils/datetime-et');
const { MOVE_NOTICE_CATEGORY } = require('../constants/email-replay-exclusions');

const CONTACT_EMAIL = 'contact@wavespestcontrol.com';
const TRANSACTIONAL_GROUP = 'transactional_required';

function clean(value) {
  return String(value || '').trim();
}

function firstToken(value) {
  return clean(value).split(/\s+/)[0] || '';
}

function isEmailLike(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean(value).toLowerCase());
}

function fullName(customer = {}) {
  return [customer.first_name, customer.last_name].filter(Boolean).join(' ').trim()
    || clean(customer.company_name)
    || clean(customer.first_name)
    || 'Waves customer';
}

// The Property row is the booked street address; profile_label is only a
// nickname ("Primary") and shows only when no address exists.
function propertyLabel(customer = {}) {
  return propertyDisplayLabel(customer);
}

function portalTabUrl(tab = 'visits') {
  return buildPortalUrl(`/?tab=${encodeURIComponent(tab || 'visits')}`);
}

// The visit-specific stamped address (call bookings for a secondary/rental
// property) — the email's Property row must name the BOOKED property, not
// the customer's primary mirror (codex round-8 P2). Null when the visit is
// unstamped (callers keep the customer-based label).
async function stampedPropertyLabel(scheduledServiceId) {
  if (!scheduledServiceId) return null;
  try {
    const row = await db('scheduled_services')
      .where({ id: scheduledServiceId })
      .first('service_address_line1', 'service_address_line2', 'service_address_city', 'service_address_state', 'service_address_zip');
    if (!clean(row?.service_address_line1)) return null;
    const cityStateZip = [row.service_address_city, [row.service_address_state, row.service_address_zip].filter(Boolean).join(' ')].filter(Boolean).join(', ');
    return [[row.service_address_line1, row.service_address_line2].filter(Boolean).join(' '), cityStateZip].filter(Boolean).join(', ');
  } catch {
    return null;
  }
}

async function loadCustomer(customerId) {
  if (!customerId) return null;
  const row = await db('customers')
    .where({ id: customerId })
    .select(
      'id',
      'account_id',
      'is_primary_profile',
      'first_name',
      'last_name',
      'company_name',
      'email',
      'phone',
      'address_line1',
      'address_line2',
      'city',
      'state',
      'zip',
      'profile_label',
      'contact_role',
      // Service-contact slots so the email fallback can reach the same recipients
      // the appointment SMS targets (getAppointmentContacts reads these).
      ...SERVICE_CONTACT_COLUMNS,
      // Consent stamp — getAppointmentContacts treats a row without it as
      // unconsented, so a projection that omits it would mis-resolve the
      // SMS recipient set this email mirrors (#2955 codex P2).
      'service_contacts_consent_at',
      // Per-phone consent boundary (unconsented_slot_phone_keys, #5467) lives
      // here; without it a held on-site phone would read as consented.
      'service_preferences',
    )
    .first();
  // Secondary-property row with no email of its own: the account owner's
  // address (#1995 A/D) — the row IS the owner, minted from their estimate.
  // Only blank fields fill; a row-level email always wins.
  return row ? withAccountPrimaryContact(row) : row;
}

// Resolve the email recipients for an appointment notice. Mirrors the SMS
// recipients: the appointment contacts (service contacts and/or primary, per
// getAppointmentContacts + notification_prefs.appointment_notify_primary), using
// each contact's own email (service_contact_email, falling back to the primary
// email inside getAppointmentContacts). De-duplicated by address. When there are
// no appointment phone contacts at all (e.g. email-only customer), falls back to
// the primary customer email so they still get the notice.
// `scheduledServiceId` (app property scope, PR 3): "send these to me too"
// (appointment_notify_primary) follows the visit's NON-primary saved property
// when enforced under GATE_APP_PROPERTY_TEXTS, shadow-logged otherwise. A
// failed property read under enforcement reads as prefs-unavailable.
const PROPERTY_PREFS_UNAVAILABLE = 'PROPERTY_PREFS_UNAVAILABLE';

// An unreadable per-contact choices table holds the email exactly like an
// unreadable prefs row (sendTemplate re-resolves on the next scan).
function heldContactPrefsError(customer, err) {
  const held = new Error(`contact notification choices unreadable for customer ${customer.id}: ${err.message}`);
  held.code = PROPERTY_PREFS_UNAVAILABLE;
  return held;
}

// The notification_prefs row an appointment EMAIL resolves against: the
// customer row, the on-site texts-only demotion undone, the visit's saved
// property overlaid. Throws PROPERTY_PREFS_UNAVAILABLE when either read is
// unreadable — ONE posture: the recipient list cannot be built (the
// service-contact fan-out and the primary fallback would send a notice
// whose notify-primary is unknown), so sendTemplate HOLDS, never sends —
// the same fail-closed rule safeSendAppointment applies to the SMS twin
// (in-session review on f9945dc89).
async function resolveEmailPrefs(customer, scheduledServiceId) {
  let prefs = await db('notification_prefs').where({ customer_id: customer.id }).first().catch(() => PREFS_UNAVAILABLE);
  const unreadable = (p) => p === PREFS_UNAVAILABLE || p?.__prefsUnavailable === true;
  // The on-site flow's caller demotion (GATE_ONSITE_CALLER_DEMOTE) switches
  // the holder's appointment TEXTS off; their emails are untouched. A false
  // it wrote on the ACCOUNT row (and the holder has not since made their own)
  // reads as true here, BEFORE the property overlay below: a saved property's
  // own chosen false still wins, and an inheriting property inherits true.
  // The holder's own opt-out stays an opt-out.
  if (!unreadable(prefs) && prefs?.appointment_notify_primary === false
    && await require('./recipient-optin').callerDemotedForTextsOnly(customer.id)) {
    prefs = { ...prefs, appointment_notify_primary: true };
  }
  if (!unreadable(prefs) && scheduledServiceId) {
    try {
      prefs = await require('./property-notification-prefs').prefsForVisit(prefs, customer.id, scheduledServiceId, 'email_recipients');
    } catch (err) {
      logger.warn(`[appointment-email] property notification settings unreadable for visit ${scheduledServiceId}: ${err.message}`);
      prefs = PREFS_UNAVAILABLE;
    }
  }
  if (unreadable(prefs)) {
    const held = new Error(`notification preferences unreadable for customer ${customer.id}`);
    held.code = PROPERTY_PREFS_UNAVAILABLE;
    throw held;
  }
  return prefs;
}

async function resolveRecipients(customer, { scheduledServiceId, eventType, skipOptedOutHolderFallback } = {}) {
  const prefs = await resolveEmailPrefs(customer, scheduledServiceId);
  const recipients = [];
  // Each recipient carries WHOSE mailbox it is: `holder` for the account
  // holder's own address (as themselves, or as a slot's fallback), false
  // for a contact's own. The dispatch-boundary re-read of the contact
  // declines (sendTemplate onQueued) applies to a contact's mailbox only —
  // a contact whose address happens to equal the holder's must not silence
  // the holder's notice (codex #6363 r23 security P2); an address both
  // added is the holder's.
  const { emails: excludedEmails } = excludedAppointmentIdentities(customer);
  const add = (email, name, { holder = false } = {}) => {
    const value = clean(email);
    if (!isEmailLike(value)) return;
    if (!holder && excludedEmails.has(value.toLowerCase())) return;
    const existing = recipients.find((r) => r.email.toLowerCase() === value.toLowerCase());
    if (existing) {
      if (holder) existing.holder = true;
      return;
    }
    recipients.push({ email: value, name, holder });
  };
  // The SMS appointment recipients first (service contacts and/or primary).
  // A service contact's email inside getAppointmentContacts falls back to the
  // PRIMARY email when their slot has none — keep that delivery fallback (the
  // primary mailbox still gets the notice) but under the PRIMARY's name: a
  // greeting with the service contact's name on the primary's address
  // mislabels the email (phone-only buyer/tenant slots made this common).
  const safePrefs = prefs || {};
  const primary = getPrimaryContact(customer);
  const slots = getServiceContactSlots(customer);
  const slotEmailByRole = new Map(slots.map((s) => [s.role, s.email]));
  // The contact's OWN choices (contact login, GATE_CONTACT_LOGIN): a slot
  // whose phone declined this purpose by email is left out of BOTH loops
  // below. Same fail-closed posture as an unreadable prefs row: hold.
  const declinedSlotRoles = await require('./contact-notification-prefs')
    .declinedEmailSlotRoles(customer, eventType)
    .catch((err) => { throw heldContactPrefsError(customer, err); });
  // skipConsentGate: the consent artifact attests to receiving TEXTS; email
  // routing follows notification prefs alone (see the recipient spec in
  // tests/appointment-email-recipients.test.js).
  let declinedByContact = false;
  const allowHolderFallback = !skipOptedOutHolderFallback || safePrefs.appointment_notify_primary !== false;
  for (const c of getAppointmentContacts(customer, safePrefs, { skipConsentGate: true })) {
    if (declinedSlotRoles.has(c.role)) { declinedByContact = true; continue; }
    const ownEmail = slotEmailByRole.has(c.role) ? slotEmailByRole.get(c.role) : c.email;
    if (ownEmail) add(ownEmail, c.name, { holder: c.role === 'primary' });
    else if (allowHolderFallback) add(primary.email, primary.name, { holder: true });
  }
  // A service-contact slot can carry an email WITHOUT a phone, so it never appears
  // in the SMS contact list above — include those addresses too so an email-only
  // service contact can still receive the notice.
  for (const slot of slots.filter((s) => !isSlotExcludedFromEmail(s, customer))) {
    if (declinedSlotRoles.has(slot.role)) { declinedByContact = true; continue; }
    add(slot.email, slot.name);
  }
  // Last resort: the primary customer email (e.g. email-only customer with no
  // appointment phone contacts at all). Never when a contact's OWN decline
  // emptied the list (codex #6363 r2 P2), nor when the holder explicitly opted
  // out (appointment_notify_primary === false).
  if (!recipients.length && !declinedByContact && safePrefs.appointment_notify_primary !== false) {
    add(primary.email, primary.name, { holder: true });
  }
  return recipients;
}

// rendered_slot_ms is the communicated window at send time — persisted so
// no-show-detector.js's loadPromiseEvents can prove what was promised without
// re-deriving it from the (mutable) current schedule. Gated on
// scheduledServiceId (the visit this email is actually about), not
// moveHoldServiceId — that param controls the unrelated move-hold re-check
// and is not always the same id a future caller might pass; messaging/audit.js
// gates the identical field the same way, off appointmentId (codex P1). Its
// own function so the already-oversized sender gains no decisions from it
// (codex P2 round 13). window_unknown (a windowless reschedule email) records
// no slot: the copy promises none, though the slot still guards the send, as
// on the text side (appointment-reminders.js safeSend).
function withPromisedSlot(metadata, { renderedSlotMs, scheduledServiceId }) {
  return Number.isFinite(renderedSlotMs) && scheduledServiceId && metadata.window_unknown !== true
    ? { ...metadata, rendered_slot_ms: renderedSlotMs } : metadata;
}

// What the attempt log records about ONE provider result: its outcome, both
// message identifiers, and the failure text. Lifted out of the sender, which
// is far over the complexity budget already and must not grow with it (codex
// P2 round 13). emailMessageId is the email_messages PRIMARY KEY, stamped
// alongside the provider id because the provider id is MUTABLE — the
// transactional retry worker reuses the same row and clears/replaces it on
// every claim, so a reader joining on it loses the row's live delivery state
// after the first retry (codex P1, PR #4403).
function attemptOutcome(result) {
  return {
    status: result.sent ? 'sent' : result.blocked ? 'blocked' : 'failed',
    providerMessageId: result.message?.provider_message_id || null,
    emailMessageId: result.message?.id || null,
    sentAt: result.message?.sent_at || null,
    failureReason: result.sent ? null : result.reason || result.message?.error_message || 'email_not_sent',
  };
}

async function logEmailAttempt({ customerId, templateKey, eventType, status, providerMessageId = null, emailMessageId = null, sentAt = null, failureReason = null, metadata = {} }) {
  try {
    await db('customer_interactions').insert({
      customer_id: customerId,
      interaction_type: 'email_outbound',
      subject: `${eventType} email ${status}`,
      body: failureReason
        ? `${eventType} email ${status}: ${failureReason}`
        : `${eventType} email ${status}.`,
      metadata: JSON.stringify({
        customer_id: customerId,
        template_key: templateKey,
        channel: 'email',
        event_type: eventType,
        provider_message_id: providerMessageId,
        // The stable link between this attempt log and the message's current
        // delivery state — see attemptOutcome.
        email_message_id: emailMessageId,
        status,
        sent_at: sentAt,
        failure_reason: failureReason,
        ...metadata,
      }),
    });
  } catch (err) {
    logger.warn(`[appointment-email] audit log failed for ${eventType}/${customerId}: ${err.message}`);
  }
}

/**
 * Send a templated appointment email to the appointment contacts (the same
 * recipients the appointment SMS targets — service contacts and/or primary, each
 * using their own email). Fans out to every distinct address.
 * Returns:
 *   { ok: true, messageId }                        — sent to at least one recipient
 *   { ok: false, skipped: true, reason }           — no customer / no email on file
 *   { ok: false, blocked: true, reason }           — all recipients suppressed
 *   { ok: false, error }                           — threw
 */
// Grouped unit-move hold (codex #3609 uncapped audit P1): a visit mid-move
// stamps move_hold_until on its members' reminder rows, and an email
// rendered for the OLD slot must not dispatch. The caller-level checks
// (sendAppointmentNoticeEmail) run BEFORE this module's own awaits
// (customer/recipients/property/template), so the hold is re-read here at
// the actual provider handoff, per recipient. Fail closed — a held notice
// defers (the callers leave their rows unmarked and retry), never lost.
async function moveHoldLive(scheduledServiceId, renderedSlotMs = null) {
  // Delegates to THE shared guard (visit-groups.appointmentSendHeld) —
  // one implementation with the SMS canonical path (codex r47).
  return require('./visit-groups').appointmentSendHeld(scheduledServiceId, renderedSlotMs);
}

function isSlotExcludedFromEmail(slot, customer) {
  return slotExcludedFromAppointments(slot, customer);
}

function sanitizeRecipientPayload(customer, recipient, eventType, payload) {
  if (eventType !== 'appointment.en_route' || recipient?.holder) return payload;
  return emailWithheldFromReports(customer, recipient?.email) ? { ...payload, track_url: '' } : payload;
}

async function sendTemplate({ customerId, templateKey, eventType, payload = {}, idempotencyKey, categories = [], triggerEventId, metadata = {}, recipientFilter = null, moveHoldServiceId = null, renderedSlotMs = null, scheduledServiceId = null, stillCurrent, skipOptedOutHolderFallback }) {
  // Street-level address hold (owner ruling 2026-10-01): no email about a visit that is a live
  // unconfirmed hold until the office confirms. Same predicate as the SMS send step; fails closed.
  const holdVisitId = scheduledServiceId || moveHoldServiceId;
  if (holdVisitId && await require('./street-level-hold').isStreetLevelHoldVisit(holdVisitId)) {
    logger.info(`[appointment-email] ${eventType} for ${holdVisitId} held: street-level address hold awaiting the office confirm`);
    return { ok: false, held: true, reason: 'street_level_hold' };
  }
  // Visit on hold (GATE_VISIT_HOLD, owner 2026-11-27): no automated email about a held visit; a cancellation still goes.
  if (holdVisitId && !/cancel/i.test(String(eventType || '')) && await require('./visit-hold').isVisitHeld(holdVisitId)) {
    logger.info(`[appointment-email] ${eventType} for ${holdVisitId} held: the visit is on hold`);
    return { ok: false, held: true, reason: 'visit_on_hold' };
  }
  metadata = withPromisedSlot(metadata, { renderedSlotMs, scheduledServiceId });
  const customer = await loadCustomer(customerId);
  if (!customer) return { ok: false, skipped: true, reason: 'customer_not_found' };

  let recipients;
  try {
    recipients = await resolveRecipients(customer, { scheduledServiceId, eventType, skipOptedOutHolderFallback });
  } catch (err) {
    if (err?.code !== PROPERTY_PREFS_UNAVAILABLE) throw err;
    // Held, not skipped: the next scan re-resolves — and like the reminders'
    // preferences_unavailable hold, NO attempt row: a lingering read failure
    // would otherwise write a "skipped" interaction every 15-minute scan.
    logger.warn(`[appointment-email] ${templateKey} for ${customer.id} held: ${err.message}`);
    return { ok: false, held: true, reason: 'preferences_unavailable' };
  }
  // Optional allowlist of addresses: the call-booking confirmation fan-out
  // targets ONLY email-only service-contact slots (a phone-channel customer's
  // primary must not receive an email their channel choice didn't ask for) —
  // still resolved through resolveRecipients so names/dedup/suppression
  // semantics stay identical to a full send.
  if (Array.isArray(recipientFilter)) {
    const allow = new Set(recipientFilter.map((e) => String(e || '').trim().toLowerCase()).filter(Boolean));
    recipients = recipients.filter((r) => allow.has(r.email.toLowerCase()));
  }
  if (!recipients.length) {
    await logEmailAttempt({ customerId: customer.id, templateKey, eventType, status: 'skipped', failureReason: 'missing_email', metadata });
    return { ok: false, skipped: true, reason: 'missing_email' };
  }

  const builtCategories = [
    eventType.split('.')[0],
    eventType.replace(/[^a-zA-Z0-9_-]/g, '_'),
    ...categories,
  ];

  const outcomes = [];
  for (const recipient of recipients) {
    const firstName = firstToken(recipient.name) || firstToken(customer.first_name) || 'there';
    const finalPayload = {
      first_name: firstName,
      customer_name: fullName(customer),
      customer_portal_url: portalTabUrl('visits'),
      company_phone: WAVES_SUPPORT_PHONE_DISPLAY,
      company_email: CONTACT_EMAIL,
      property_label: propertyLabel(customer),
      ...sanitizeRecipientPayload(customer, recipient, eventType, payload),
    };
    // Per-recipient idempotency so a second recipient is not deduped against the
    // first. Hash the address to a bounded token — appending a full email could
    // exceed email_messages.idempotency_key (varchar 260) for long addresses.
    const recipientToken = crypto.createHash('sha256').update(recipient.email.toLowerCase()).digest('hex').slice(0, 16);
    const recipientKey = idempotencyKey ? `${idempotencyKey}:${recipientToken}` : undefined;
    // Move-hold boundary re-check immediately before the provider call —
    // the payload above was rendered from a slot a unit move may have just
    // vacated. Held ⇒ stop the whole fan-out (the hold covers the visit,
    // not one recipient) and defer.
    if (moveHoldServiceId && await moveHoldLive(moveHoldServiceId, renderedSlotMs)) {
      logger.info(`[appointment-email] ${eventType} for ${moveHoldServiceId} held at the provider handoff — grouped move in progress`);
      await logEmailAttempt({ customerId: customer.id, templateKey, eventType, status: 'skipped', failureReason: 'move_hold', metadata });
      return { ok: false, held: true, reason: 'move_hold' };
    }
    let abortedBy = null;
    try {
      const result = await EmailTemplateLibrary.sendTemplate({
        templateKey,
        to: recipient.email,
        payload: finalPayload,
        recipientType: 'customer',
        recipientId: customer.id,
        triggerEventId: triggerEventId || `${eventType}:${customer.id}`,
        idempotencyKey: recipientKey,
        categories: builtCategories,
        suppressionGroupKey: TRANSACTIONAL_GROUP,
        // Move-hold recheck at the library's own dispatch boundary (codex
        // r41 uncapped): sendTemplate performs template/idempotency/
        // suppression awaits before the provider call — a hold stamped in
        // that gap must still abort. onQueued resolving false aborts
        // PRE-dispatch; moveHoldLive fails closed internally, so a read
        // error holds rather than sends.
        // Street-level address hold boundary re-check (owner ruling 2026-10-01): a promotion that commits
        // during the library's own awaits still holds the send; the predicate fails closed.
        // The contact's OWN choices as of the handoff too (codex #6363 r21
        // P2): a decline that lands during those awaits aborts THIS
        // recipient, as the review email's dispatch claim does; an
        // unreadable table holds the notice (fail closed, like the
        // recipient resolution above). The holder's own mailbox is never
        // subject to a contact's decline (codex r23 security P2).
        onQueued: async () => {
          if (holdVisitId && await require('./street-level-hold').isStreetLevelHoldVisit(holdVisitId)) { abortedBy = 'street_level_hold'; return false; }
          if (holdVisitId && !/cancel/i.test(String(eventType || '')) && await require('./visit-hold').isVisitHeld(holdVisitId)) { abortedBy = 'visit_on_hold'; return false; }
          if (moveHoldServiceId && await moveHoldLive(moveHoldServiceId, renderedSlotMs)) { abortedBy = 'move_hold'; return false; }
          // A move notice's own freshness (GATE_MOVE_NOTICE_EMAIL), as of the
          // handoff: a visit cancelled after its reschedule notice, or restored
          // after its cancellation notice, makes the email stale. Fails closed.
          if (stillCurrent && !(await stillCurrent().catch(() => false))) { abortedBy = 'stale_notice'; return false; }
          if (recipient.holder) return true;
          // The slots are re-read as of NOW (codex r27 P2): a contact the
          // holder removed since the recipients resolved is held too.
          let allowedNow;
          try {
            allowedNow = await require('./contact-notification-prefs').contactAddressStillAllowed(customer, recipient.email, eventType);
          } catch {
            abortedBy = 'preferences_unavailable'; return false;
          }
          if (!allowedNow) { abortedBy = 'contact_declined'; return false; }
          return true;
        },
      });
      // One recipient's own decline leaves the others' notices alone: skip
      // it (no delivery, an attempt row saying why) and carry on.
      if (result?.aborted && abortedBy === 'contact_declined') {
        logger.info(`[appointment-email] ${eventType} for ${customer.id}: a contact declined at the dispatch boundary — recipient skipped`);
        await logEmailAttempt({ customerId: customer.id, templateKey, eventType, status: 'skipped', failureReason: abortedBy, metadata });
        outcomes.push({ reason: abortedBy });
        continue;
      }
      // An onQueued abort is a HELD outcome, not a delivery failure: stop
      // the fan-out (the hold covers the visit) and let the caller defer.
      if (result?.aborted && abortedBy) {
        logger.info(`[appointment-email] ${eventType} for ${holdVisitId} held at the dispatch boundary — ${abortedBy}`);
        await logEmailAttempt({ customerId: customer.id, templateKey, eventType, status: 'skipped', failureReason: abortedBy, metadata });
        return { ok: false, held: true, reason: abortedBy };
      }
      outcomes.push(result);
      if (!result.deduped) {
        await logEmailAttempt({ customerId: customer.id, templateKey, eventType, metadata, ...attemptOutcome(result) });
      }
    } catch (err) {
      // Keep the library's error code (e.g. EMAIL_TEMPLATE_DISABLED) so a
      // caller can tell a deterministic refusal from a transient failure.
      outcomes.push({ error: err.message, code: err.code || null, ...refusalFlag(err) });
      await logEmailAttempt({ customerId: customer.id, templateKey, eventType, status: 'failed', failureReason: err.message, metadata });
      logger.error(`[appointment-email] ${eventType} failed for ${customer.id}: ${err.message}`);
    }
  }

  const sent = outcomes.find((o) => o?.sent);
  if (sent) return { ok: true, messageId: sent.message?.provider_message_id || null };
  // A mixed fan-out (one recipient suppressed, another hit a transient
  // provider error) keeps BOTH facts: `blocked` for the suppression, `error`
  // for the failure — a caller deciding whether to retry must see the error.
  const errored = outcomes.find((o) => o?.error);
  if (outcomes.some((o) => o?.blocked)) {
    return { ok: false, blocked: true, reason: 'suppressed', ...(errored ? { error: errored.error, ...(errored.code ? { code: errored.code } : {}) } : {}) };
  }
  if (errored) return { ok: false, error: errored.error, ...(errored.code ? { code: errored.code } : {}), ...refusalFlag(errored) };
  return { ok: false, reason: outcomes.find((o) => o?.reason)?.reason || 'email_not_sent' };
}

function toDate(value) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  // Guard falsy values explicitly: new Date(null)/new Date(0) are valid 1970
  // dates, which would render a bogus "January 1, 1970" when an appointment row
  // can't be reconstructed. Treat missing as missing so the fields stay blank.
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

// A token for the specific appointment instance (time), so a reschedule that
// re-arms the same scheduled_service_id produces a new idempotency key and the
// updated email is not deduped against the prior send.
function apptStamp(apptTime) {
  return apptTime ? String(apptTime.getTime()) : 'na';
}

// GATE_DAY_ONLY_PROMISE: a day-only email quotes no hour, so its key carries the ET day in the slot segment instead of
// the slot epoch ('day-2026-11-12'). The no-show detector then recovers no slot from the key (it reads only a numeric
// segment 3), and a move to another day is still a new send, while a time change inside the same day is not.
function dayStamp(apptTime) {
  return apptTime ? `day-${etDateString(apptTime)}` : 'day';
}

// The key a send is made under. A window email keeps today's key (the caller's, or `<event>:<visit>:<slot epoch>`). A
// day-only email puts the day in the slot position even for a key the caller supplies (a coalesced notice's numeric
// slot becomes `day-<date>`; a grouped reminder's `<event>:visit:<stop>:<effect>:<date>` gains a trailing `:day`), so the
// no-show detector's key recovery reads a day promise and never invents an hour from a day-only email.
function emailKey(prefix, supplied, apptTime, dayOnly) {
  if (!dayOnly) return supplied || `${prefix}:${apptStamp(apptTime)}`;
  const parts = String(supplied || `${prefix}:${apptStamp(apptTime)}`).split(':');
  if (parts[1] === 'visit') return `${parts.join(':')}:day`;
  if (/^[0-9]+$/.test(parts[2])) parts[2] = dayStamp(apptTime);
  return parts.join(':');
}

// The day-only template of an event (`<event>_day`) when this send is day-only and the event has one, else the event's own.
function dayTemplateKey(eventKey, hasDayTemplate, dayOnly) {
  return hasDayTemplate && dayOnly ? `${eventKey}_day` : eventKey;
}

// The day-only metadata a day-only email records on its interaction row: window_unknown (no slot is recorded) and
// promise_level 'day' (the marker the no-show detector reads). Lazy require: time-promise pulls the auto-dispatch readers.
function dayOnlyMetadata(dayOnly) {
  return dayOnly === true ? require('./time-promise').DAY_PROMISE_META : {};
}

// The appointment_time payload entry of a window email; a day-only email has none (no hour anywhere).
function hourPayload(apptTime, dayOnly) {
  return dayOnly ? {} : { appointment_time: apptTime ? formatETTime(apptTime) : '' };
}

// A day template that cannot be sent as asked: the library's deterministic PRE-DISPATCH refusals (isSendRefusal: the
// template is missing or disabled, or the payload/render step refused, e.g. an administrator made appointment_time a required
// variable of the day template, which the day payload deliberately omits). The provider was never called, so the caller sends
// today's window email instead: a customer always gets the notice, and the window copy is the safe side. A provider or
// dispatch failure carries no refusal tag and is NOT a fallback case (the retry rails own it; never two emails).
function dayTemplateRefused(result) {
  return !result?.ok && result?.refusal === true;
}

// `{ refusal: true }` for a deterministic pre-dispatch refusal: an error the library tagged (isSendRefusal), or an outcome
// already carrying the flag. Classified on the library's tag, never on message text.
function refusalFlag(errOrOutcome) {
  const tagged = typeof EmailTemplateLibrary.isSendRefusal === 'function' && EmailTemplateLibrary.isSendRefusal(errOrOutcome);
  return tagged || errOrOutcome?.refusal === true ? { refusal: true } : {};
}

// Fall back to the window email? Not when the day TEXT of this same send was already delivered (dayOnlyStrict): that
// customer was told the day, and an email quoting an hour now would contradict it and freeze the visit as told-an-hour.
function windowFallbackAllowed(result, args) {
  return dayTemplateRefused(result) && args.dayOnlyStrict !== true;
}

async function sendConfirmationVariant({ customerId, scheduledServiceId, appointmentTime, serviceLabel, rescheduleUrl, idempotencyKey, recipientFilter = null, dayOnly = false, stillCurrent = null } = {}) {
  const apptTime = toDate(appointmentTime);
  const stampedLabel = await stampedPropertyLabel(scheduledServiceId);
  return sendTemplate({
    customerId,
    scheduledServiceId,
    recipientFilter,
    templateKey: dayTemplateKey('appointment.confirmation', true, dayOnly),
    // The event type stays appointment.confirmation for the day-only email: the no-show detector reads that name.
    eventType: 'appointment.confirmation',
    payload: {
      // Stamped visit address overrides the customer-derived property label
      // (finalPayload spreads payload last).
      ...(stampedLabel ? { property_label: stampedLabel } : {}),
      service_type: servicesForVisitSentence(clean(serviceLabel)) || 'service',
      appointment_day: apptTime ? formatETDay(apptTime) : '',
      appointment_date: apptTime ? formatETDate(apptTime) : '',
      // A day-only email carries no hour at all.
      ...hourPayload(apptTime, dayOnly),
      // Empty string hides the template's "Reschedule appointment" CTA block
      // (renderBlocks skips a cta with no href) — never a broken button.
      reschedule_url: clean(rescheduleUrl),
    },
    idempotencyKey: emailKey(`appointment.confirmation:${scheduledServiceId || customerId}`, idempotencyKey, apptTime, dayOnly),
    categories: ['appointment_confirmation'],
    triggerEventId: `appointment.confirmation:${scheduledServiceId || customerId}`,
    metadata: { scheduled_service_id: scheduledServiceId || null, ...dayOnlyMetadata(dayOnly) },
    moveHoldServiceId: scheduledServiceId || null,
    renderedSlotMs: apptTime ? apptTime.getTime() : null,
    ...(typeof stillCurrent === 'function' ? { stillCurrent } : {}),
  });
}

// dayOnly (GATE_DAY_ONLY_PROMISE): the day-only email; a missing or disabled day template sends today's window email.
async function sendAppointmentConfirmationEmail(args = {}) {
  if (args.dayOnly === true) {
    const result = await sendConfirmationVariant(args);
    if (!windowFallbackAllowed(result, args)) return result;
    logger.warn('[appointment-email] appointment.confirmation_day could not be sent (template missing, disabled or refused) - sending the window email');
  }
  return sendConfirmationVariant({ ...args, dayOnly: false });
}

// Assigned tech's first name for the reminder details card — self-contained
// lookup so callers don't need to thread it; '' (suppressed row) when the
// visit is unassigned or the lookup fails.
async function technicianFirstName(scheduledServiceId) {
  if (!scheduledServiceId) return '';
  try {
    const row = await db('scheduled_services')
      .where({ 'scheduled_services.id': scheduledServiceId })
      .leftJoin('technicians', 'scheduled_services.technician_id', 'technicians.id')
      .first('technicians.name as tech_name');
    return firstToken(row?.tech_name);
  } catch {
    return '';
  }
}

// GATE_LAWN_PREVISIT_LINE: the 24-hour reminder's lawn pre-visit line (the same line the 24-hour text carries, with the full https pets
// link). '' when the gate is off (no read happens), the visit is not a lawn treatment, or anything fails: the email is then today's.
async function lawnPrepLineForEmail({ customerId, scheduledServiceId, apptTime }) {
  try {
    const line = await require('./lawn-previsit-line').lawnPrevisitLineForVisit({ scheduledServiceId, customerId, apptTime, emailLinks: true });
    return typeof line === 'string' ? line : '';
  } catch {
    return '';
  }
}

// kind: '72h' | '24h'. dayOnly (GATE_DAY_ONLY_PROMISE, 72h only): the day-only email, no hour anywhere.
async function sendReminderVariant({ customerId, scheduledServiceId, appointmentTime, serviceLabel, kind, rescheduleUrl, idempotencyKey, cardHoldPolicyNote: cardHoldNoteOverride = null, dayOnly, skipOptedOutHolderFallback } = {}) {
  const apptTime = toDate(appointmentTime);
  const techName = await technicianFirstName(scheduledServiceId);
  const stampedLabel = await stampedPropertyLabel(scheduledServiceId);
  const is72 = String(kind) === '72h';
  // The event type (and the idempotency key's name) stays appointment.reminder_72h for the day-only email: the no-show
  // detector reads that name. Only the template differs.
  const eventKey = is72 ? 'appointment.reminder_72h' : 'appointment.reminder_24h';
  const templateKey = dayTemplateKey(eventKey, is72, dayOnly);
  // Card-hold fee-policy disclosure (spec Phase 1) — resolved HERE, not
  // threaded from callers, so every email path carries it: the email/both
  // channel sends AND the undelivered-SMS fallback (Codex #2677 round-1).
  // '' for non-card-hold bookings; the template's callout block renders
  // nothing for an empty variable. Lazy require avoids a load cycle.
  let cardHoldPolicyNote = '';
  // A grouped reminder passes the AGGREGATED note across every visit
  // member (GH codex r2 P1) — a non-held claim owner must not drop a held
  // sibling's disclosure. Null (the default) keeps the per-row resolve.
  if (cardHoldNoteOverride != null) {
    cardHoldPolicyNote = cardHoldNoteOverride;
  } else {
    try {
      cardHoldPolicyNote = await require('./estimate-card-holds').cardHoldReminderNote(scheduledServiceId);
    } catch { /* best-effort — the reminder must never fail on the disclosure */ }
  }
  // Empty reschedule_url hides the template's "Reschedule appointment" CTA
  // block (renderBlocks skips a cta with no href) — never a broken button.
  const payload = is72
    ? {
      ...(stampedLabel ? { property_label: stampedLabel } : {}),
      service_type: servicesForVisitSentence(clean(serviceLabel)) || 'service',
      appointment_day: apptTime ? formatETDay(apptTime) : '',
      appointment_date: apptTime ? formatETDate(apptTime) : '',
      ...hourPayload(apptTime, templateKey !== eventKey),
      technician_name: techName,
      reschedule_url: clean(rescheduleUrl),
      card_hold_policy_note: cardHoldPolicyNote,
    }
    : {
      ...(stampedLabel ? { property_label: stampedLabel } : {}),
      service_type: servicesForVisitSentence(clean(serviceLabel)) || 'service',
      appointment_time: apptTime ? formatETTime(apptTime) : '',
      // The details card lists Date above Scheduled start (owner call
      // 2026-07-06 — if we show the start time, show the date too).
      appointment_date: apptTime ? formatETDate(apptTime) : '',
      // Composed clause for the 24h opening sentence (migration
      // 20260705010020): "…scheduled for tomorrow{{appointment_when}}."
      // Composed HERE so fallback sends with no reconstructable
      // appointment time degrade to the clean "…tomorrow." sentence
      // instead of stranding empty per-field variables in prose.
      appointment_when: apptTime
        ? `, ${formatETDay(apptTime)}, ${formatETDate(apptTime)}, starting at ${formatETTime(apptTime)}`
        : '',
      technician_name: techName,
      reschedule_url: clean(rescheduleUrl),
      card_hold_policy_note: cardHoldPolicyNote,
      // The template's callout block renders nothing for ''.
      lawn_prep_line: await lawnPrepLineForEmail({ customerId, scheduledServiceId, apptTime }),
    };
  return sendTemplate({
    customerId,
    scheduledServiceId,
    templateKey,
    eventType: eventKey,
    payload,
    idempotencyKey: emailKey(`${eventKey}:${scheduledServiceId || customerId}`, idempotencyKey, apptTime, templateKey !== eventKey),
    categories: [is72 ? 'appointment_reminder_72h' : 'appointment_reminder_24h'],
    triggerEventId: `${eventKey}:${scheduledServiceId || customerId}`,
    metadata: { scheduled_service_id: scheduledServiceId || null, ...dayOnlyMetadata(templateKey !== eventKey) },
    moveHoldServiceId: scheduledServiceId || null,
    renderedSlotMs: apptTime ? apptTime.getTime() : null,
    skipOptedOutHolderFallback,
  });
}

// A missing or disabled day template sends today's window email.
async function sendAppointmentReminderEmail(args = {}) {
  if (args.dayOnly === true && String(args.kind) === '72h') {
    const result = await sendReminderVariant(args);
    if (!windowFallbackAllowed(result, args)) return result;
    logger.warn('[appointment-email] appointment.reminder_72h_day could not be sent (template missing, disabled or refused) - sending the window email');
  }
  return sendReminderVariant({ ...args, dayOnly: false });
}

async function sendTechEnRouteEmail({ customerId, scheduledServiceId, techName, etaMinutes, trackUrl, idempotencyKey, skipOptedOutHolderFallback } = {}) {
  const eta = Number.parseInt(etaMinutes, 10);
  return sendTemplate({
    customerId,
    scheduledServiceId,
    templateKey: 'appointment.en_route',
    eventType: 'appointment.en_route',
    payload: {
      tech_name: clean(techName) || 'Your technician',
      eta_minutes: Number.isFinite(eta) && eta > 0 ? String(eta) : 'a few',
      track_url: clean(trackUrl) || portalTabUrl('visits'),
    },
    idempotencyKey: idempotencyKey || `appointment.en_route:${scheduledServiceId || customerId}`,
    categories: ['appointment_en_route'],
    triggerEventId: `appointment.en_route:${scheduledServiceId || customerId}`,
    skipOptedOutHolderFallback,
    metadata: { scheduled_service_id: scheduledServiceId || null },
  });
}

// Email twin of the tech_arrived SMS — sent when the customer's Tech Arrived
// delivery channel is email/both (template seeded by 20260707000050, version
// re-activated by 20260906000020). Retired 2026-08-06 (#3247), restored on
// the owner's 2026-09-06 go so the Text / Email / Both picker means what it
// says for arrivals.
// `occurrence` scopes the idempotency key to the appointment OCCURRENCE
// (`<scheduled_service_id>:<date>`): live rescheduling reuses the row, so a
// key on the id alone would dedupe the next genuine arrival against the
// previous one's email.
async function sendTechArrivedEmail({ customerId, scheduledServiceId, techName, occurrence, idempotencyKey, skipOptedOutHolderFallback } = {}) {
  // Same stamped-label override as the confirmation/reminder emails — the
  // template's Property row must name where the tech actually arrived.
  const stampedLabel = await stampedPropertyLabel(scheduledServiceId);
  const eventId = `appointment.tech_arrived:${occurrence || scheduledServiceId || customerId}`;
  return sendTemplate({
    customerId,
    scheduledServiceId,
    templateKey: 'appointment.tech_arrived',
    eventType: 'appointment.tech_arrived',
    payload: {
      tech_name: clean(techName) || 'Your technician',
      ...(stampedLabel ? { property_label: stampedLabel } : {}),
    },
    idempotencyKey: idempotencyKey || eventId,
    categories: ['appointment_tech_arrived'],
    triggerEventId: eventId,
    skipOptedOutHolderFallback,
    metadata: { scheduled_service_id: scheduledServiceId || null },
  });
}

/**
 * Missed-visit (no-show) email — the email twin of the appointment_no_show
 * SMS, fired from AppointmentReminders.handleNoShow. missedWhen arrives
 * pre-composed by the caller (same-day "today" vs "on Tuesday, July 8" for
 * back-dated marks — the SMS path already computes it). The charge line is
 * composed HERE from the fee outcome the dispatch route passes through, so
 * the email never claims "no charge" to a customer whose card hold was
 * charged the no-show fee.
 */
async function sendAppointmentNoShowEmail({
  customerId,
  scheduledServiceId,
  serviceLabel,
  missedWhen,
  noShowReason,
  feeOutcome,
  idempotencyKey,
} = {}) {
  // 'review' = the charge attempt hit an ambiguous Stripe error and was
  // parked for reconciliation — the fee may still have been accepted, so
  // neither "was charged" nor "no charge" is safe to claim.
  // 'held' = a collections dispute hold refused the fee before Stripe was
  // contacted, but the fee stays collectible later (the office decides after
  // the dispute). The owner has not ruled it waived, so the copy makes NO
  // claim about a charge either way: the line is omitted entirely (charge_line
  // is an optional template field) — never "no charge", never a fee/receipt.
  const chargeLine = feeOutcome === 'charged'
    ? 'Per your booking terms, the missed-visit fee was charged to your card on file — it will show on your emailed receipt.'
    : feeOutcome === 'review'
      ? 'If a missed-visit fee applies under your booking terms, it will appear on an emailed receipt.'
      : feeOutcome === 'held'
        ? ''
        : 'There’s no charge for the attempted visit.';
  return sendTemplate({
    customerId,
    scheduledServiceId,
    templateKey: 'appointment.no_show',
    eventType: 'appointment.no_show',
    payload: {
      service_type: clean(serviceLabel) || 'service',
      missed_when: clean(missedWhen) || 'recently',
      no_show_reason: clean(noShowReason),
      charge_line: chargeLine,
      rebook_url: portalTabUrl('visits'),
    },
    idempotencyKey: idempotencyKey || `appointment.no_show:${scheduledServiceId || customerId}`,
    categories: ['appointment_no_show'],
    triggerEventId: `appointment.no_show:${scheduledServiceId || customerId}`,
    metadata: { scheduled_service_id: scheduledServiceId || null },
  });
}

// The email version of a reschedule or cancellation text that reached nobody
// (GATE_MOVE_NOTICE_EMAIL; the caller is appointment-reminders.js
// deliverMoveNoticeEmail). Same words as the texts. `stillCurrent` is the
// caller's freshness check, re-run at the dispatch boundary. Both carry
// MOVE_NOTICE_CATEGORY, so no stored-copy rail re-sends them. The reschedule
// email records the slot it promises (the no-show detector's evidence),
// except for a windowless visit (`windowUnknown`), whose notice promises none.
// `notificationEventKey`: the text's stop-wide key when one notice spoke for a
// grouped stop (admin-schedule.js stopWideMeta); recorded as the text records
// it, so the detector reads this email as speaking for every member too.
async function sendRescheduledVariant({ customerId, scheduledServiceId, appointmentTime, serviceLabel, arrivalWindow, windowUnknown, notificationEventKey, idempotencyKey, stillCurrent, dayOnly = false } = {}) {
  const apptTime = toDate(appointmentTime);
  if (!apptTime) return { ok: false, reason: 'no_appointment_time' };
  const stampedLabel = await stampedPropertyLabel(scheduledServiceId);
  return sendTemplate({
    customerId,
    scheduledServiceId,
    // GATE_DAY_ONLY_PROMISE part B2: the day-only reschedule email (`appointment.rescheduled_day`); the event type stays
    // appointment.rescheduled, which the no-show detector reads.
    templateKey: dayTemplateKey('appointment.rescheduled', true, dayOnly),
    eventType: 'appointment.rescheduled',
    payload: {
      ...(stampedLabel ? { property_label: stampedLabel } : {}),
      service_type: clean(serviceLabel) || 'service',
      appointment_day: formatETDay(apptTime),
      appointment_date: formatETDate(apptTime),
      // A day-only email carries no hour at all.
      ...(dayOnly ? {} : { arrival_window: clean(arrivalWindow) }),
    },
    // A day-only key carries the ET day in the slot segment (`day-<date>`): the no-show detector then recovers a day
    // promise from it and never an invented hour.
    idempotencyKey: dayOnly ? emailKey(`appointment.rescheduled:${scheduledServiceId}`, idempotencyKey, apptTime, true) : idempotencyKey,
    categories: ['appointment_rescheduled', MOVE_NOTICE_CATEGORY],
    triggerEventId: `appointment.rescheduled:${scheduledServiceId}`,
    metadata: {
      scheduled_service_id: scheduledServiceId,
      ...(windowUnknown ? { window_unknown: true } : {}),
      ...(notificationEventKey ? { notificationEventKey } : {}),
      ...dayOnlyMetadata(dayOnly),
    },
    moveHoldServiceId: scheduledServiceId,
    renderedSlotMs: apptTime.getTime(),
    stillCurrent,
  });
}

// dayOnly (GATE_DAY_ONLY_PROMISE part B2): the day-only email; a day template that is missing, disabled or refuses to render sends
// today's window email (B1's windowFallbackAllowed rule; the move email leg runs only when the text reached nobody, so it is never strict).
async function sendAppointmentRescheduledEmail(args = {}) {
  if (args.dayOnly === true) {
    const result = await sendRescheduledVariant(args);
    if (!windowFallbackAllowed(result, args)) return result;
    logger.warn('[appointment-email] appointment.rescheduled_day could not be sent (template missing, disabled or refused) - sending the window email');
  }
  return sendRescheduledVariant({ ...args, dayOnly: false });
}

async function sendAppointmentCancelledEmail({ customerId, scheduledServiceId, appointmentTime, serviceLabel, idempotencyKey, stillCurrent } = {}) {
  const apptTime = toDate(appointmentTime);
  if (!apptTime) return { ok: false, reason: 'no_appointment_time' };
  const stampedLabel = await stampedPropertyLabel(scheduledServiceId);
  return sendTemplate({
    customerId,
    scheduledServiceId,
    templateKey: 'appointment.cancelled',
    eventType: 'appointment.cancelled',
    payload: {
      ...(stampedLabel ? { property_label: stampedLabel } : {}),
      service_type: clean(serviceLabel) || 'service',
      appointment_day: formatETDay(apptTime),
      appointment_date: formatETDate(apptTime),
    },
    idempotencyKey,
    categories: ['appointment_cancelled', MOVE_NOTICE_CATEGORY],
    triggerEventId: `appointment.cancelled:${scheduledServiceId}`,
    metadata: { scheduled_service_id: scheduledServiceId },
    stillCurrent,
  });
}

module.exports = {
  sendAppointmentConfirmationEmail,
  sendAppointmentRescheduledEmail,
  sendAppointmentCancelledEmail,
  sendAppointmentReminderEmail,
  sendAppointmentNoShowEmail,
  sendTechEnRouteEmail,
  sendTechArrivedEmail,
  _private: { sendTemplate, loadCustomer, resolveRecipients, isEmailLike, propertyLabel },
};
