const crypto = require('crypto');
const db = require('../models/db');
const logger = require('./logger');
const EmailTemplateLibrary = require('./email-template-library');
const { isTrackTokenLive } = require('./track-token-expiry');
const { getPrimaryContact } = require('./customer-contact');
const { dispatchUnderBillingEmailAuthority } = require('./billing-channel-email-authority');
const { billingEmailRecipient, billingEmailSendOutcome, billingEmailSendFailure } = require('./billing-email-sender');
const { portalUrl: buildPortalUrl } = require('../utils/portal-url');
const { qualifyNotificationLink } = require('./notification-links');
const { formatDisplayDate } = require('../utils/date-only');
const { propertyDisplayLabel } = require('../utils/property-display');
const { currency } = require('./email-template');
const { WAVES_SUPPORT_PHONE_DISPLAY } = require('../constants/business');

const CONTACT_EMAIL = 'contact@wavespestcontrol.com';
const TRANSACTIONAL_GROUP = 'transactional_required';

function clean(value) {
  return String(value || '').trim();
}

// The cancel flow stores a staff actor suffix on service_requests.subject
// (admin-cancellation.js builds " (Intelligence Bar (user <id>))" / " (Admin
// (user <id>))"). That text is internal: strip ONLY that trailing suffix
// before a subject reaches a customer. The stored subject is unchanged (it is
// also the cancel-retry dedupe key).
const STAFF_ACTOR_SUFFIX = /\s*\((?:Intelligence Bar|Admin)(?:\s*\(user [^()]*\))?\)\s*$/;

function customerRequestSubject(subject, fallback) {
  return clean(subject).replace(STAFF_ACTOR_SUFFIX, '').trim() || fallback;
}

function cleanEmail(value) {
  return clean(value).toLowerCase();
}

function firstToken(value) {
  return clean(value).split(/\s+/)[0] || '';
}

function isEmailLike(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail(value));
}

function displayDate(value) {
  if (!value) return '';
  return formatDisplayDate(value, { fallback: '' });
}

function money(value) {
  if (value == null || value === '') return '';
  return currency(value);
}

function portalTabUrl(tab = 'dashboard') {
  return buildPortalUrl(`/?tab=${encodeURIComponent(tab || 'dashboard')}`);
}

function stableEventKey(value) {
  if (!value) return new Date().toISOString();
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  const parsed = new Date(value);
  if (!Number.isNaN(parsed.getTime()) && String(value).includes('T')) return parsed.toISOString();
  return String(value).replace(/[^a-zA-Z0-9_.:-]/g, '_');
}

function hashValue(value) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(value || {}))
    .digest('hex')
    .slice(0, 16);
}

function fullName(customer = {}) {
  return [customer.first_name, customer.last_name].filter(Boolean).join(' ').trim()
    || clean(customer.company_name)
    || clean(customer.first_name)
    || 'Waves customer';
}

async function loadCustomer(customerId) {
  if (!customerId) return null;
  return db('customers')
    .where({ id: customerId })
    .select(
      'id',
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
      'waveguard_tier',
      'monthly_rate',
      // resolveBillingLane inputs (sendMembershipUpdated gates its
      // "Monthly rate" line on the resolved lane): without billing_mode the
      // resolver falls to NULL-mode inference, and a per-application customer
      // with a lingering tier+rate would be told their monthly rate changed —
      // the exact audience the gate exists for.
      'billing_mode',
      // sendMembershipStarted's per-application fallback fee — the
      // acceptance-stamped per-visit charge, never monthly_rate.
      'per_application_fee',
      'pipeline_stage',
      'member_since',
      'active',
      'service_paused_at',
      'service_pause_reason'
    )
    .first();
}

// Street address first; profile_label is only a nickname ("Primary").
function propertyLabel(customer = {}) {
  return propertyDisplayLabel(customer);
}

async function logLifecycleEmailAttempt({
  customerId,
  templateKey,
  eventType,
  status,
  providerMessageId = null,
  sentAt = null,
  failureReason = null,
  metadata = {},
}) {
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
        status,
        sent_at: sentAt,
        failure_reason: failureReason,
        ...metadata,
      }),
    });
  } catch (err) {
    logger.warn(`[account-membership-email] audit log failed for ${eventType}/${customerId}: ${err.message}`);
  }
}

// The portal-wide "Email Messages" switch for one customer. A lookup FAILURE
// is not the same fact as a genuine opt-out, and the two must not collapse
// to the same {skipped:true} shape: several callers treat `skipped` as a
// DEFINITIVE recipient state that closes the run without retrying
// (cancellation-confirmations.js's emailBlocked check,
// deferred-replay-registry.js's `skipped !== true` retry gate). A transient
// DB blip reported as skipped/email_opted_out would settle those callers as
// "nothing more to do" instead of retrying, so the failure is reported as
// unavailable (fail closed, retryable).
async function readEmailOptOut(customerId) {
  try {
    const prefs = await db('notification_prefs').where({ customer_id: customerId }).first();
    return { emailOptedOut: prefs ? prefs.email_enabled === false : false };
  } catch (err) {
    logger.warn(`[account-membership-email] notification_prefs lookup failed for ${customerId}: ${err.message}`);
    return { unavailable: true, emailOptedOut: false };
  }
}

// The attempt log and the caller's outcome for a provider result.
async function settleTemplateResult(result, { customerId, templateKey, eventType, metadata }) {
  const providerMessageId = result.message?.provider_message_id || null;
  const sentAt = result.message?.sent_at || null;
  const status = result.sent ? 'sent' : (result.blocked ? 'blocked' : 'failed');
  await logLifecycleEmailAttempt({
    customerId,
    templateKey,
    eventType,
    status,
    providerMessageId,
    sentAt,
    failureReason: result.sent ? null : result.reason || result.message?.error_message || 'email_not_sent',
    metadata,
  });
  return result.sent
    ? { ok: true, messageId: providerMessageId, sentAt }
    : { ok: false, blocked: !!result.blocked, reason: result.reason || 'email_not_sent' };
}

// Why a template is not sent to this contact: the address is not the one an
// operator approved (checked against the contact of the CURRENT read), or
// there is no usable address. null when it can be sent.
function templateRecipientSkip(contact, expectedRecipientKey) {
  if (expectedRecipientKey && require('./estimate-accept-effects').recipientKey(contact.email) !== expectedRecipientKey) return 'recipient_changed';
  if (!isEmailLike(contact.email)) return 'missing_email';
  return null;
}

async function sendTemplate({
  customerId,
  recipientCustomerId = customerId,
  templateKey,
  eventType,
  payload = {},
  idempotencyKey,
  categories = [],
  triggerEventId,
  metadata = {},
  contactOverride = null,
  billingAuthorityInput = null,
  // The recipient an operator approved (estimate-accept-effects.recipientKey).
  // Compared against the contact THIS read loads, never against a contact
  // handed in from an earlier read: an address that changed in between is no
  // email, so the plan and rate never go to a former address.
  expectedRecipientKey = null,
  // A PII-sensitive caller (the app's profile edit): the provider's error body is not logged, and a failure is logged
  // and stored by its code only. An error message can carry the recipient address (a provider body, or a failed
  // insert's bound values). Default false = unchanged for every other caller.
  suppressProviderErrorLog = false,
  // Takeover security notices (account.updated from customer profile edits): bypass
  // notification_prefs.email_enabled = false so an opted-out holder still gets alerted,
  // while still honoring SendGrid global bounce/spam suppressions inside sendOne.
  bypassEmailOptOut = false,
}) {
  const recipientCustomer = await loadCustomer(recipientCustomerId);
  if (!recipientCustomer) return { ok: false, skipped: true, reason: 'customer_not_found' };
  const contact = contactOverride || getPrimaryContact(recipientCustomer);
  const log = { customerId: recipientCustomer.id, templateKey, eventType, metadata };
  const blocked = await templateRecipientPreflight({ contact, expectedRecipientKey, billingAuthorityInput, bypassEmailOptOut, log });
  if (blocked) return blocked;
  const finalPayload = await templatePayload({ customerId, recipientCustomer, contact, payload });

  // A billing email's refusals and thrown sends map and log like every other
  // billing sender's (billing-email-sender.js).
  const state = { boundaryBlock: null, handoffStarted: false, providerAccepted: false };
  const billingLog = (fields) => logLifecycleEmailAttempt({ ...log, ...fields });
  try {
    const result = await EmailTemplateLibrary.sendTemplate({
      templateKey,
      to: contact.email,
      payload: finalPayload,
      recipientType: 'customer',
      recipientId: recipientCustomer.id,
      triggerEventId: triggerEventId || `${eventType}:${recipientCustomer.id}`,
      idempotencyKey,
      categories: [
        eventType.split('.')[0],
        eventType.replace(/[^a-zA-Z0-9_-]/g, '_'),
        ...categories,
      ],
      suppressionGroupKey: TRANSACTIONAL_GROUP,
      suppressProviderErrorLog,
      ...billingHandoffOption({ billingAuthorityInput, recipientEmail: contact.email, templateKey, state }),
    });
    if (state.boundaryBlock) return await billingEmailSendOutcome(result, state, billingLog);
    if (result.deduped) return dedupedTemplateResult(result);
    return settleTemplateResult(result, log);
  } catch (err) {
    return templateSendFailure(err, { billingAuthorityInput, state, billingLog, log, suppressProviderErrorLog });
  }
}

// The recipient and opt-out checks that stop a send before the payload is
// built: the approved-recipient veto, then the portal-wide "Email Messages"
// kill switch (notification_prefs.email_enabled = false), which must
// fail-closed across the whole membership.*/account.* family the way
// receipt-delivery-queue.js:262, estimate-deposits.js:386,
// cancellation-confirmations.js:185 and autopay-setup-link.js:272 already
// do (the suppressionGroupKey is TRANSACTIONAL_GROUP, which bypasses
// SendGrid-side suppression groups by design). A lookup failure is treated
// the same as opted-out: it must not read as "no opt-out" on a DB blip. A
// billing email (billingAuthorityInput set) leaves the switch, the billing
// choice and the recipient to the shared billing email authority (owner
// ruling 2026-09-27): read by the caller, and again at the provider handoff.
// Returns the result to hand back, or null to go on.
async function templateRecipientPreflight({ contact, expectedRecipientKey, billingAuthorityInput, bypassEmailOptOut = false, log }) {
  const recipientSkip = templateRecipientSkip(contact, expectedRecipientKey);
  if (recipientSkip) {
    if (recipientSkip === 'recipient_changed') logger.warn(`[account-membership-email] ${log.templateKey} not sent for customer ${log.customerId}: the address changed since it was approved`);
    await logLifecycleEmailAttempt({ ...log, status: 'skipped', failureReason: recipientSkip });
    return { ok: false, skipped: true, reason: recipientSkip };
  }
  const optOut = (billingAuthorityInput || bypassEmailOptOut) ? { emailOptedOut: false } : await readEmailOptOut(log.customerId);
  if (optOut.unavailable) {
    await logLifecycleEmailAttempt({ ...log, status: 'failed', failureReason: 'prefs_unavailable' });
    return { ok: false, sent: false, transient: true, reason: 'prefs_unavailable' };
  }
  if (optOut.emailOptedOut) {
    await logLifecycleEmailAttempt({ ...log, status: 'skipped', failureReason: 'email_opted_out' });
    return { ok: false, skipped: true, reason: 'email_opted_out' };
  }
  return null;
}

async function templatePayload({ customerId, recipientCustomer, contact, payload }) {
  const targetCustomer = String(customerId || '') === String(recipientCustomer.id)
    ? recipientCustomer
    : await loadCustomer(customerId);
  const firstName = firstToken(contact.name) || firstToken(recipientCustomer.first_name) || 'there';
  return {
    first_name: firstName,
    customer_name: fullName(recipientCustomer),
    customer_portal_url: portalTabUrl('dashboard'),
    company_phone: WAVES_SUPPORT_PHONE_DISPLAY,
    company_email: CONTACT_EMAIL,
    property_label: targetCustomer ? propertyLabel(targetCustomer) : '',
    ...payload,
  };
}

function billingHandoffOption({ billingAuthorityInput, recipientEmail, templateKey, state }) {
  if (!billingAuthorityInput) return {};
  return {
    withProviderHandoff: (dispatch) => dispatchUnderBillingEmailAuthority({
      input: billingAuthorityInput, recipientEmail, templateKey, dispatch, state,
    }),
  };
}

function dedupedTemplateResult(result) {
  return {
    ok: !!result.sent,
    deduped: true,
    blocked: !!result.blocked,
    messageId: result.message?.provider_message_id || null,
    // The ORIGINAL acceptance time from the existing email_messages row
    // (Codex #4921 r4 P1): a caller that records a dated witness for the
    // send — the termite renewal notice's on-time/late classification —
    // must use when the provider first accepted it, not this retry's time.
    sentAt: result.message?.sent_at || null,
  };
}

async function templateSendFailure(err, { billingAuthorityInput, state, billingLog, log, suppressProviderErrorLog = false }) {
  if (billingAuthorityInput) {
    return billingEmailSendFailure(err, state.handoffStarted, billingLog, {
      logTag: 'account-membership-email', label: `${log.eventType} for ${log.customerId}`,
    });
  }
  // A PII-sensitive caller gets the error's code, never its message (see sendTemplate's suppressProviderErrorLog).
  const reason = suppressProviderErrorLog ? String(err.status || err.code || err.name || 'send_failed') : err.message;
  await logLifecycleEmailAttempt({ ...log, status: 'failed', failureReason: reason });
  logger.error(`[account-membership-email] ${log.eventType} failed for ${log.customerId}: ${reason}`);
  return { ok: false, error: reason };
}

function itemSummary(items = []) {
  return items
    .map((item) => {
      const label = clean(item.label || item.key || 'Setting');
      const next = clean(item.newValue ?? item.new_value);
      const previous = clean(item.oldValue ?? item.old_value);
      if (previous && next) return `${label}: ${previous} to ${next}`;
      if (next) return `${label}: ${next}`;
      return label;
    })
    .filter(Boolean)
    .join('; ');
}

async function sendAccountUpdated({
  customerId,
  recipientCustomerId = customerId,
  actorCustomerId,
  changedItems = [],
  changeSummary,
  accountSection = 'Account settings',
  propertyLabel: explicitPropertyLabel = '',
  changedAt = new Date(),
  idempotencyKey,
  // Send to this contact ({ email, name }) instead of the customer's current
  // primary one: the profile edit notifies the address a customer just left.
  contactOverride = null,
  // Send even when the actor is the recipient. Set only for an identity change
  // (name or email edited in the portal), where the notice is the takeover alarm.
  alwaysNotify = false,
  // A neutral greeting name for a notice that goes to an address the customer just left: the template would
  // otherwise greet it with the customer's CURRENT first name (the new one, after a rename).
  greetingName = null,
  // Passed to sendTemplate: a failure is logged and stored by its code only (the app's profile edit).
  suppressProviderErrorLog = false,
  // Takeover security notice: bypass notification_prefs.email_enabled = false when true.
  bypassEmailOptOut,
} = {}) {
  // The account.updated template is a security-style "was this you?" notice.
  // Skip it when the recipient is the same person who made the change — a
  // routine self-service portal edit. Without this, one settings session fans
  // out a separate "your settings were updated" email per saved field. The
  // notice is still sent when a different actor (e.g. staff) changed the
  // recipient's settings, or when the actor is unknown (fail toward notifying).
  if (
    !alwaysNotify &&
    actorCustomerId != null &&
    recipientCustomerId != null &&
    String(actorCustomerId) === String(recipientCustomerId)
  ) {
    return { ok: false, skipped: true, reason: 'self_initiated' };
  }
  const summary = clean(changeSummary) || itemSummary(changedItems);
  if (!summary) return { ok: false, skipped: true, reason: 'no_changes' };
  const idHash = hashValue({
    customerId,
    recipientCustomerId,
    accountSection,
    changedItems,
    summary,
    changedAt: stableEventKey(changedAt),
  });
  return sendTemplate({
    customerId,
    recipientCustomerId,
    templateKey: 'account.updated',
    eventType: 'account.updated',
    contactOverride,
    suppressProviderErrorLog,
    bypassEmailOptOut,
    payload: {
      ...(greetingName ? { first_name: greetingName } : {}),
      account_section: accountSection,
      change_summary: summary,
      changed_items_summary: itemSummary(changedItems) || summary,
      changed_at: displayDate(changedAt),
      property_label: explicitPropertyLabel,
      manage_preferences_url: portalTabUrl('visits'),
      customer_portal_url: portalTabUrl('property'),
    },
    idempotencyKey: idempotencyKey || `account.updated:${recipientCustomerId}:${idHash}`,
    categories: ['account_updated'],
    metadata: {
      target_customer_id: customerId,
      changed_items: changedItems,
      account_section: accountSection,
    },
  });
}

// The reply time a portal request's confirmation text and email give (owner 2026-11-02, "match"): the same one
// business hour between 8 AM and 8 PM the portal chat gives, urgent or routine. The text reads "We'll review it
// within {response_time}, then follow up."; the email shows it as "Expected response".
const REQUEST_RESPONSE_TIME = 'one business hour (8 AM to 8 PM)';

async function sendRequestReceived({
  customerId,
  request,
  responseTime,
  idempotencyKey,
} = {}) {
  if (!request?.id) return { ok: false, skipped: true, reason: 'missing_request' };
  void require('./request-app-notifications').send({ customerId, request, received: true })
    .catch((err) => logger.warn(`[request-app] received notification failed: ${err.message}`));
  const category = clean(request.category).replace(/_/g, ' ') || 'request';
  const submittedAt = request.created_at || request.createdAt || new Date();
  return sendTemplate({
    customerId,
    templateKey: 'account.request_received',
    eventType: 'account.request_received',
    payload: {
      request_id: request.id,
      request_type: category.replace(/\b\w/g, (ch) => ch.toUpperCase()),
      request_subject: customerRequestSubject(request.subject, 'New request'),
      request_summary: clean(request.description),
      request_status: clean(request.status) || 'new',
      submitted_at: displayDate(submittedAt),
      response_time: responseTime || REQUEST_RESPONSE_TIME,
      customer_portal_url: portalTabUrl('dashboard'),
      portal_requests_url: portalTabUrl('request'),
    },
    idempotencyKey: idempotencyKey || `account.request_received:${request.id}`,
    categories: ['request_received'],
    metadata: {
      service_request_id: request.id,
      request_category: request.category,
      urgency: request.urgency,
    },
  });
}

// Cancellation-request confirmation — the fallback when the dedicated
// cancellation SMS could not be delivered. By the time this sends the
// auto-processor has churned the account (active=false blocks portal auth),
// so the template deliberately carries NO portal CTAs (seeded by migration
// 20260701000003, outcome line added by 20260830000030).
async function sendCancellationReceived({
  customerId,
  request,
  idempotencyKey,
  // Processor outcome (H0, migration 20260830000030): fills {{outcome_line}}
  // so the one template is true whether the cancel completed or the office
  // is finishing it by hand. Defaults to the neutral line — never claim
  // billing stopped unless the caller proved it.
  processed = false,
  // Scoped (per-service) cancel: { cancelled: [labels], remaining: [labels],
  // tierAfter } — the account stays, so the line names what stopped and
  // what continues; never "your plan is cancelled" (ruling C-3).
  scope = null,
  // When the cancel takes effect on a date other than the request (C3
  // end-of-coverage), the caller names it; the request date is the fallback.
  effectiveAt = null,
  // End-of-coverage cancel: paid visits STAY through effectiveAt — never
  // claim upcoming visits are off the calendar.
  keptThrough = false,
  // End-of-coverage cancel: the prepaid term the kept coverage belongs to
  // and the churn episode it was decided in (customers.churn_episode_id,
  // carried on the request). The end-of-term email is sent once per (term,
  // episode), not per request — a repeat commit on the same decided term
  // after the admin latch's 24h echo window opens a NEW request; a won-back
  // customer churning again is a new episode.
  prepayTermId = null,
  termEpisodeKey = null,
  // Office-waived scheduled-visit fee (C3 waiveLateFee, verified by the
  // processor): the in-window fee clause would contradict the waiver.
  feeWaived = false,
} = {}) {
  if (!request?.id) return { ok: false, skipped: true, reason: 'missing_request' };
  const submittedAt = request.created_at || request.createdAt || new Date();
  const effectiveDateLabel = displayDate(effectiveAt || submittedAt);
  const scopedLabels = scope && Array.isArray(scope.cancelled) && scope.cancelled.length ? scope.cancelled : null;
  const remainingLabels = scope && Array.isArray(scope.remaining) ? scope.remaining.filter(Boolean) : [];
  const outcomeLine = processed === true
    ? (scopedLabels
      ? `${scopedLabels.join(' and ')} ${scopedLabels.length > 1 ? 'are' : 'is'} cancelled as of ${effectiveDateLabel}: those upcoming visits are off the calendar.`
        + (remainingLabels.length
          ? ` ${remainingLabels.join(' and ')} continue${remainingLabels.length > 1 ? '' : 's'}${scope.tierAfter ? ` under WaveGuard ${scope.tierAfter}` : ''}, and AutoPay stays as it was for ${remainingLabels.length > 1 ? 'them' : 'it'}.`
          : '')
        + ' Charges for visits already completed remain payable.'
      : (keptThrough
        ? `Your plan is cancelled and will not renew. Visits already paid for stay on the calendar through ${effectiveDateLabel}; after that, nothing further is scheduled or charged, and autopay is off. Charges for visits already completed remain payable.`
        : `Your plan is cancelled as of ${effectiveDateLabel}: upcoming visits are off the calendar and autopay is off. Nothing further is charged for future service; charges for visits already completed remain payable${feeWaived
          ? ', and our office waived the scheduled-visit fee'
          : ', and a visit already inside its late-cancellation window keeps its scheduled-visit fee'}.`))
    : 'Our office is closing out your plan by hand and will confirm exactly what has stopped within 1 business day.';
  // Legacy-key compat: sends recorded before the class-suffixed key deployed
  // live under the unsuffixed key, and the old behavior deduped EVERY retry
  // for the request. Honor that for existing rows — the received→completed
  // upgrade applies to new requests only. Best-effort: an unreadable table
  // falls through to the class-keyed send.
  const outcomeClass = processed === true ? 'completed' : 'received';
  // Only the COMPLETED end-of-term class is once-per-(term, episode) — same
  // rule as the SMS leg. A partial run's "closing out by hand" note stays
  // request-keyed: a later request on the same term that also needs manual
  // follow-up must still acknowledge the customer.
  const termKeyed = !!(keptThrough && prepayTermId && termEpisodeKey && outcomeClass === 'completed');
  // Only a provider-ACCEPTED send counts — the library also persists
  // blocked/failed rows under a key, and honoring one of those would mark
  // the channel successful while no email reached the customer.
  const acceptedUnderKeys = (keys) => db('email_messages')
    .whereIn('idempotency_key', keys)
    .where(function accepted() {
      this.whereNotNull('sent_at').orWhereIn('status', ['sent', 'delivered']);
    })
    .first('id');
  if (!idempotencyKey) {
    try {
      const legacy = await acceptedUnderKeys([`account.cancellation_received:${request.id}`]);
      if (legacy) return { ok: true, deduped: true, legacyKey: true };
    } catch (probeErr) {
      logger.warn(`[account-membership-email] legacy cancellation-key probe failed for ${request.id}: ${probeErr.message}`);
    }
  }
  return sendTemplate({
    customerId,
    templateKey: 'account.cancellation_received',
    eventType: 'account.cancellation_received',
    payload: {
      request_id: request.id,
      request_subject: customerRequestSubject(request.subject, 'Cancellation request'),
      submitted_at: displayDate(submittedAt),
      outcome_line: outcomeLine,
    },
    // The outcome class is part of the identity: a repaired retry reuses the
    // SAME request, and its completed confirmation must not dedupe against
    // the earlier partial "closing out by hand" send — each class sends at
    // most once per request. An end-of-coverage cancel keys on the (TERM,
    // churn episode) instead (a repeat commit on the same decided term
    // opens a new request; a won-back customer churning again is a new
    // episode) for its COMPLETED class only — the class suffix is kept so a
    // partial send never blocks the completed end-of-term copy.
    idempotencyKey: idempotencyKey || (termKeyed
      ? `account.cancellation_received:term:${prepayTermId}:${termEpisodeKey}:${outcomeClass}`
      : `account.cancellation_received:${request.id}:${outcomeClass}`),
    categories: ['cancellation_received'],
    metadata: {
      service_request_id: request.id,
      request_category: request.category,
      ...(prepayTermId ? { prepay_term_id: prepayTermId } : {}),
      ...(termEpisodeKey ? { churn_episode: termEpisodeKey } : {}),
    },
  });
}

// Pre-visit late-balance reminder (owner directive 2026-07-17) — the email
// half of the previsit-balance-reminder sweep. Eligibility (recurring visit
// + recurring-lane late balance only) lives entirely in that service; this
// just renders and sends.
// A BILLING email follows the billing recipient and the billing prefs, not
// the primary contact (Codex r10 P1): notification_prefs.billing_email
// routes AR mail to the payer's bookkeeper. (billing_reminder is RETIRED —
// owner ruling 2026-08-01: billing notices carry no per-purpose opt-out; and
// owner ruling 2026-09-26: the portal-wide email switch does not stop them
// either.) The SMS leg's prefs are enforced inside send-customer-message —
// this is the email leg's equivalent, shared with the sweep so hasEmailLeg
// is only declared when the email can actually send.
/**
 * Accepted-resolution receipt (cancel-flow C1): the customer kept the plan
 * and accepted the one card — the durable record of exactly what was set
 * up. Effects are the executor's customer-facing sentences, joined into
 * the body; nothing here is phrased at runtime beyond that join.
 */
async function sendResolutionAccepted({ customerId, caseId, reference, summary, effects = [], idempotencyKey } = {}) {
  if (!caseId) return { ok: false, skipped: true, reason: 'missing_case' };
  return sendTemplate({
    customerId,
    templateKey: 'account.resolution_accepted',
    eventType: 'account.resolution_accepted',
    payload: {
      reference: String(reference || '').slice(0, 12),
      summary_line: String(summary || '').slice(0, 300),
      effects_text: (effects || []).map((line) => String(line)).join(' ').slice(0, 900),
    },
    idempotencyKey: idempotencyKey || `account.resolution_accepted:${caseId}`,
    categories: ['resolution_accepted'],
    metadata: { cancellation_case_id: caseId },
  });
}

function previsitAuthorityInput(customerId) {
  return { customerId, channel: 'email', metadata: { billingDeliveryCategory: 'billing' } };
}

async function resolvePrevisitBalanceEmailRecipient(customerId) {
  const { recipient, to, refusal } = await billingEmailRecipient(
    previsitAuthorityInput(customerId), 'account-membership-email');
  if (refusal) return { recipient: null, reason: refusal.reason, refusal };
  return { recipient: { ...recipient, email: to }, reason: null };
}

async function sendPrevisitBalanceReminder({
  customerId,
  amount,
  serviceType,
  visitDate,
  billingUrl,
  idempotencyKey,
} = {}) {
  const { recipient, refusal } = await resolvePrevisitBalanceEmailRecipient(customerId);
  if (!recipient) return refusal;
  return sendTemplate({
    contactOverride: recipient,
    customerId,
    templateKey: 'billing.previsit_balance',
    eventType: 'billing.previsit_balance',
    payload: {
      amount: clean(amount),
      service_type: clean(serviceType) || 'service',
      visit_date: clean(visitDate),
      billing_url: clean(billingUrl),
    },
    idempotencyKey,
    categories: ['previsit_balance_reminder'],
    metadata: { amount: clean(amount), visit_date: clean(visitDate) },
    billingAuthorityInput: previsitAuthorityInput(customerId),
  });
}

async function sendRequestUpdated({
  customerId,
  request,
  statusLabel,
  idempotencyKey,
} = {}) {
  if (!request?.id) return { ok: false, skipped: true, reason: 'missing_request' };
  // CTA-sourced requests (report cross-sell card, portal home
  // recommendations) are OWNER-FOLLOW-UP ONLY (codex #3367 PR r19; extended
  // to every shared CTA source on the portal-recommendations lane). The
  // card tells the customer their request was recorded and that no message
  // has been sent; the offer then belongs to the owner to price and pitch
  // by hand. A lifecycle email fired by a staff triage click would
  // contradict that copy and put an automated message in front of the
  // customer that nobody chose to send. Guarded in the SENDER, not the one
  // route that calls it, so a future caller cannot reintroduce it — and
  // keyed to the shared writer's source list so a new CTA surface inherits
  // the suppression automatically.
  const { CTA_REQUEST_SOURCES } = require('./cta-service-request');
  if (CTA_REQUEST_SOURCES.includes(clean(request.source))) {
    return { ok: false, skipped: true, reason: 'cta_owner_follow_up' };
  }
  void require('./request-app-notifications').send({ customerId, request })
    .catch((err) => logger.warn(`[request-app] status notification failed: ${err.message}`));
  const status = statusLabel || clean(request.status) || 'updated';
  return sendTemplate({
    customerId,
    templateKey: 'account.request_updated',
    eventType: 'account.request_updated',
    payload: {
      request_id: request.id,
      request_type: clean(request.category).replace(/_/g, ' ') || 'request',
      request_subject: customerRequestSubject(request.subject, 'Your request'),
      request_summary: clean(request.description),
      request_status: status,
      updated_at: displayDate(request.updated_at || new Date()),
      customer_portal_url: portalTabUrl('dashboard'),
      portal_requests_url: portalTabUrl('request'),
    },
    idempotencyKey: idempotencyKey || `account.request_updated:${request.id}:${stableEventKey(request.updated_at || status)}`,
    categories: ['request_updated'],
    metadata: { service_request_id: request.id, request_status: status },
  });
}

function membershipPayload(customer = {}, extra = {}) {
  return {
    membership_name: extra.membershipName || `WaveGuard ${clean(extra.membershipTier || customer.waveguard_tier || 'Membership')}`,
    membership_tier: clean(extra.membershipTier || customer.waveguard_tier),
    membership_status: clean(extra.membershipStatus),
    effective_date: displayDate(extra.effectiveDate || new Date()),
    renewal_date: displayDate(extra.renewalDate),
    monthly_rate: money(extra.monthlyRate ?? customer.monthly_rate),
    billing_cadence: clean(extra.billingCadence || 'monthly'),
    included_services: clean(extra.includedServices),
    paused_until: displayDate(extra.pausedUntil),
    pause_reason: clean(extra.pauseReason),
    cancellation_effective_date: displayDate(extra.cancellationEffectiveDate),
    reactivated_at: displayDate(extra.reactivatedAt || extra.effectiveDate),
    customer_portal_url: portalTabUrl('plan'),
  };
}

// The membership.started lane gate + payload, shared by sendMembershipStarted and
// the one-signup-email lane (estimate-accepted-email.js embeds the same
// "Your plan" values — GATE_SIGNUP_SINGLE_EMAIL) so the two can never drift.
// Returns { suppressed:'one_time_lane', lane } or { lane, payload }.
function membershipStartedPayloadFor(customer, {
  membershipTier,
  monthlyRate,
  billingCadence,
  includedServices,
  effectiveDate = new Date(),
  billingLane = null,
  perApplicationAmount,
} = {}) {
  const { BILLING_MODES, resolveBillingLane } = require('./billing-lane');
  const lane = (billingLane && BILLING_MODES.includes(billingLane))
    ? billingLane
    : resolveBillingLane(customer).mode;
  // A one_time lane means NO recurring billing relationship — "your Waves
  // membership is active" is false no matter what tier value rides the row
  // (codex #3271 r2: an admin create with billingMode 'one_time' plus a real
  // tier passed the tier-only hasMembership check and welcomed the customer
  // to a membership that doesn't exist). Suppress HERE, in the lane gate all
  // callers already flow through, so the create route, the profile editor,
  // and any future caller inherit one decision. per_visit deliberately still
  // sends: a real tier + invoice-on-complete billing IS an ongoing plan.
  if (lane === 'one_time') return { suppressed: 'one_time_lane', lane };
  const payload = membershipPayload(customer, {
    membershipTier,
    monthlyRate,
    billingCadence,
    includedServices,
    effectiveDate,
    membershipStatus: 'Active',
  });
  // Non-monthly lanes override the rate/cadence rows. Blank values ride the
  // details renderer's empty-row dropping — the same mechanism the
  // sendMembershipUpdated gate uses (codex #3128 r2); the migration
  // 20260807220000 contract change makes a blank rate legal for this
  // template.
  if (lane === 'per_application') {
    // The acceptance-stamped per-visit charge. A multi-service accept
    // intentionally carries NO customer-level fee (whole-plan fee on every
    // row's completion = overbill) — the converter passes an EXPLICIT null,
    // which must stay blank: this fire-and-forget send can race the accept
    // transaction, so falling back to customer.per_application_fee could
    // resurrect a stale pre-accept fee the conversion is clearing. Only a
    // genuinely OMITTED argument (undefined — the admin-route callers)
    // rides the row fallback.
    const fee = perApplicationAmount === undefined
      ? customer.per_application_fee
      : perApplicationAmount;
    payload.monthly_rate = money(fee);
    // HARD RULE: "per application", never "per visit".
    payload.billing_cadence = 'per application';
  } else if (lane === 'annual_prepay') {
    payload.monthly_rate = '';
    payload.billing_cadence = '12 months prepaid';
  } else if (lane === 'per_visit') {
    // Invoice-on-complete lane: the stored monthly_rate is not a charge.
    // (one_time never reaches here — suppressed at the lane gate above.)
    payload.monthly_rate = '';
    payload.billing_cadence = 'billed after each service';
  }
  return { lane, payload };
}

async function sendMembershipStarted({
  customerId,
  effectiveDate = new Date(),
  sourceId = null,
  membershipTier,
  monthlyRate,
  billingCadence,
  includedServices,
  // Lane gate (#3140 resolution): only a monthly_membership lane is billed
  // the stored monthly_rate — per-application/prepaid customers were being
  // welcomed with a monthly figure they are never charged ("$30.33 /
  // quarter" for a real $91-per-application plan). The estimate converter
  // passes the lane EXPLICITLY because this send is fire-and-forget and can
  // race the still-uncommitted accept transaction — loadCustomer reads
  // through the global pool and may see the PRE-accept row, so resolving
  // from the row alone would gate on stale state. Callers that fire after
  // commit may omit both and ride the resolveBillingLane fallback.
  billingLane = null,
  perApplicationAmount,
  idempotencyKey,
  // The recipient an operator approved (estimate-accept-effects.recipientKey of
  // the address on the card). When set, the email goes only if the address on
  // file NOW is that address; a changed address is no email, logged. Callers
  // that approved nothing leave it unset.
  recipientKey = null,
} = {}) {
  const customer = await loadCustomer(customerId);
  if (!customer) return { ok: false, skipped: true, reason: 'customer_not_found' };
  // An early check on this read; sendTemplate reads the customer again and
  // checks the same key against THAT contact, so an address that changes in
  // between is no email (never an override of the fresh read).
  if (recipientKey) {
    if (require('./estimate-accept-effects').recipientKey(getPrimaryContact(customer).email) !== recipientKey) {
      logger.warn(`[account-membership-email] membership.started not sent for customer ${customer.id}: the address changed since it was approved`);
      await logLifecycleEmailAttempt({
        customerId: customer.id,
        templateKey: 'membership.started',
        eventType: 'membership.started',
        status: 'skipped',
        failureReason: 'recipient_changed',
        metadata: { source_id: sourceId },
      });
      return { ok: false, skipped: true, reason: 'recipient_changed' };
    }
  }
  const built = membershipStartedPayloadFor(customer, {
    membershipTier, monthlyRate, billingCadence, includedServices, effectiveDate, billingLane, perApplicationAmount,
  });
  const { lane, payload } = built;
  if (built.suppressed) {
    await logLifecycleEmailAttempt({
      customerId: customer.id,
      templateKey: 'membership.started',
      eventType: 'membership.started',
      status: 'skipped',
      failureReason: 'one_time_lane',
      metadata: { source_id: sourceId, billing_lane: lane },
    });
    return { ok: false, skipped: true, reason: 'one_time_lane' };
  }
  return sendTemplate({
    customerId,
    templateKey: 'membership.started',
    eventType: 'membership.started',
    payload,
    idempotencyKey: idempotencyKey || `membership.started:${customerId}:${sourceId || stableEventKey(effectiveDate)}`,
    categories: ['membership_started'],
    metadata: { source_id: sourceId, billing_lane: lane },
    ...(recipientKey ? { expectedRecipientKey: recipientKey } : {}),
  });
}

// The "Your plan" section of the one-signup-email (GATE_SIGNUP_SINGLE_EMAIL):
// the values sendMembershipStarted would have put in its own email, built by
// the SAME lane gate + payload (membershipStartedPayloadFor), shaped as the
// combined template's variables. null whenever sendMembershipStarted would
// not have sent — customer missing, a one_time lane, or the portal-wide
// "Email Messages" kill switch (a lookup failure reads as opted out, the same
// fail-closed posture as sendTemplate) — so the caller keeps sending the
// separate email under its own rules and nothing is folded into an email the
// customer opted out of.
async function buildMembershipStartedSection({ customerId, recipientEmail, ...args } = {}) {
  const customer = await loadCustomer(customerId);
  if (!customer) return null;
  // Plan details go only where membership.started itself would send them: the
  // customer's own primary email. The onboarding email can fall back to the
  // estimate's contact (a tenant, or someone else the estimate was addressed
  // to), and that person must not receive the account holder's plan and rate
  // (GH Codex r6 P1). No match → no section; membership.started then goes out
  // separately under its own rules (and skips when the customer has no email).
  const own = String(getPrimaryContact(customer).email || '').trim().toLowerCase();
  if (!own || own !== String(recipientEmail || '').trim().toLowerCase()) return null;
  try {
    const prefs = await db('notification_prefs').where({ customer_id: customer.id }).first();
    if (prefs && prefs.email_enabled === false) return null;
  } catch (err) {
    logger.warn(`[account-membership-email] plan section skipped for ${customer.id}: notification_prefs lookup failed: ${err.message}`);
    return null;
  }
  const built = membershipStartedPayloadFor(customer, args);
  if (built.suppressed) return null;
  const p = built.payload;
  return {
    planName: p.membership_name,
    variables: {
      plan_heading: 'Your plan',
      plan_name: p.membership_name,
      plan_effective_date: p.effective_date,
      plan_rate: p.monthly_rate,
      plan_billing: p.billing_cadence,
      plan_services: p.included_services,
    },
  };
}

// One-time "introducing the Waves app" onboarding email. The idempotency key is
// scoped to the customer alone, so it sends at most once per customer no matter
// how many times the trigger fires. Store links are passed in payload so the
// app_intro template body stays link-agnostic.
const APP_STORE_URL = 'https://apps.apple.com/us/app/waves-pest-control/id6782775654';
const PLAY_STORE_URL = 'https://play.google.com/store/apps/details?id=com.wavespestcontrol.portal';

async function sendAppIntro({ customerId, sourceId = null, trackToken = null, trackTokenExpiresAt = null } = {}) {
  const customer = await loadCustomer(customerId);
  if (!customer) return { ok: false, skipped: true, reason: 'customer_not_found' };
  const trackUrl = /^[a-f0-9]{64}$/.test(String(trackToken || '')) && isTrackTokenLive(trackTokenExpiresAt)
    ? buildPortalUrl(`/track/${encodeURIComponent(trackToken)}`)
    : '';
  return sendTemplate({
    customerId,
    templateKey: 'app_intro',
    eventType: 'app_intro.first_visit',
    payload: {
      app_store_url: APP_STORE_URL,
      play_store_url: PLAY_STORE_URL,
      track_url: trackUrl,
      // The template renders exactly one button. Old senders still supply
      // customer_portal_url, so a pre-deploy template update retains a CTA.
      customer_portal_url: trackUrl ? '' : buildPortalUrl('/login'),
    },
    idempotencyKey: `app_intro:${customerId}`,
    categories: ['app_intro', 'onboarding'],
    metadata: { source_id: sourceId },
  });
}

// The moving link, sent by hand from the Customer 360 Moving card (owner
// 2026-11-02). Never sent by a trigger: a staff
// click is the only caller. The key repeats within a minute (a double click is
// one email) but a deliberate resend a minute later goes out. The same
// recipient and "Email Messages" opt-out checks as every other sender here run
// inside sendTemplate.
async function sendMovingLink({ customerId, moveId, movingUrl, actorId = null, now = new Date() } = {}) {
  if (!moveId || !movingUrl) return { ok: false, skipped: true, reason: 'missing_link' };
  return sendTemplate({
    customerId,
    templateKey: 'moving_link',
    eventType: 'moving.link_sent',
    payload: { moving_url: movingUrl },
    idempotencyKey: `moving_link:${moveId}:${Math.floor(now.getTime() / 60000)}`,
    categories: ['moving'],
    metadata: { move_id: moveId, sent_by: actorId },
  });
}

// GATE_PORTAL_MESSAGES: the office's answer from the Portal tab, by email, for a customer whose Waves app
// did not take the push (services/portal-messages.js). A staff member pressed Send on this exact text; the
// email carries the whole answer and a link to the portal's Messages page. One email per answer.
async function sendPortalReply({ customerId, messageId, body } = {}) {
  if (!messageId || !clean(body)) return { ok: false, skipped: true, reason: 'missing_message' };
  return sendTemplate({
    customerId,
    templateKey: 'portal_reply',
    eventType: 'portal.reply',
    // The link names the customer row the thread belongs to, so an account with several profiles opens this one
    // (App.jsx resolveNotificationTarget reads the same hint a push link carries).
    payload: { reply_body: clean(body), messages_url: buildPortalUrl(qualifyNotificationLink('/?tab=messages', customerId)) },
    idempotencyKey: `portal_reply:${messageId}`,
    categories: ['portal_reply'],
    metadata: { portal_message_id: messageId },
  });
}

// The rate-change sentence for every case EXCEPT "billed monthly before and
// after": it never states a previous monthly figure, and off the monthly lane
// it states no monthly figure at all. Shared by membership.updated and
// membership.tier_upgraded so the two emails cannot describe a lane differently.
function rateChangeSentenceWithoutPriorMonthlyRate(billingLane, newMonthlyRate) {
  if (billingLane === 'monthly_membership') {
    // Moved INTO the monthly lane: state the new charge without inventing a
    // previous monthly rate the customer never paid.
    return `Your plan is now billed monthly at ${money(newMonthlyRate)}.`;
  }
  if (billingLane === 'annual_prepay') {
    return 'Your plan pricing was updated. Your plan is prepaid for the year, so nothing changes about how you pay.';
  }
  if (billingLane === 'per_application') {
    return 'Your plan pricing was updated — you are billed per application, and each visit is charged after it is completed.';
  }
  // per_visit / one_time: invoice-on-complete lanes.
  return 'Your plan pricing was updated — each service is billed after it is completed.';
}

async function sendMembershipUpdated({
  customerId,
  before = {},
  after = {},
  effectiveDate = new Date(),
  idempotencyKey,
} = {}) {
  const customer = await loadCustomer(customerId);
  if (!customer) return { ok: false, skipped: true, reason: 'customer_not_found' };
  // BOTH sides of the change, resolved separately (codex #3128 r8). An admin
  // can move a customer between lanes and change the rate in one save; using
  // only the post-update lane then presented `before.monthly_rate` as "your
  // previous monthly rate" for someone who was never billed monthly.
  const { resolveBillingLane } = require('./billing-lane');
  const billingLane = resolveBillingLane({ ...customer, ...after }).mode;
  const billingLaneBefore = resolveBillingLane({ ...customer, ...before }).mode;
  // A monthly figure from the OLD state is only a real past charge when the
  // old lane billed monthly too.
  const monthlyBothSides = billingLane === 'monthly_membership' && billingLaneBefore === 'monthly_membership';
  const changes = [];
  if (before.waveguard_tier !== undefined && after.waveguard_tier !== undefined && before.waveguard_tier !== after.waveguard_tier) {
    changes.push(`Tier: ${before.waveguard_tier || 'None'} to ${after.waveguard_tier || 'None'}`);
  }
  if (before.monthly_rate !== undefined && after.monthly_rate !== undefined && Number(before.monthly_rate || 0) !== Number(after.monthly_rate || 0)) {
    // monthly_rate is stored for almost every recurring customer, but only a
    // monthly-membership lane is actually BILLED monthly — 157 of 159
    // per-application customers carry a rate they are never charged (audit
    // 2026-08-01). Gate the customer-facing line on the resolved lane, the
    // same way card-enrollment-email.js does, and describe each non-monthly
    // lane in its own billing terms (codex #3128 r1: "billed per
    // application" is wrong for prepaid and per-visit customers too).
    if (monthlyBothSides) {
      changes.push(`Monthly rate: ${money(before.monthly_rate)} to ${money(after.monthly_rate)}`);
    } else {
      changes.push(rateChangeSentenceWithoutPriorMonthlyRate(billingLane, after.monthly_rate));
    }
  }
  const summary = changes.join('; ') || 'Your membership details were updated.';
  return sendTemplate({
    customerId,
    templateKey: 'membership.updated',
    eventType: 'membership.updated',
    payload: {
      ...membershipPayload({ ...customer, ...after }, {
        effectiveDate,
        membershipTier: after.waveguard_tier,
        monthlyRate: after.monthly_rate,
        membershipStatus: after.active === false ? 'Inactive' : 'Active',
      }),
      membership_change_summary: summary,
      old_membership_tier: clean(before.waveguard_tier),
      new_membership_tier: clean(after.waveguard_tier),
      // The template's "Previous rate"/"New rate" detail rows render from
      // these; the details renderer drops empty-valued rows, so blanking them
      // outside the monthly lane suppresses the rows entirely — a
      // per-application/prepaid/per-visit customer must not see
      // monthly-derived figures the summary above just avoided (codex #3128
      // r2).
      // "Previous rate" needs BOTH lanes monthly (codex #3128 r8) — on a
      // transition into the monthly lane the old stored figure was never a
      // monthly charge, so the row stays blank and the renderer drops it.
      old_monthly_rate: monthlyBothSides ? money(before.monthly_rate) : '',
      new_monthly_rate: billingLane === 'monthly_membership' ? money(after.monthly_rate) : '',
    },
    idempotencyKey: idempotencyKey || `membership.updated:${customerId}:${stableEventKey(effectiveDate)}:${hashValue({ before, after })}`,
    categories: ['membership_updated'],
    metadata: { before, after },
  });
}

// WaveGuard tiers, lowest first: the pricing engine's own fixed rank
// (pricing-engine/discount-engine.js tierRank). Never derived from the
// configurable minServices thresholds, which are not validated as ascending.
// -1 for a blank, sentinel ("None", "Commercial") or unknown tier.
const WAVEGUARD_TIER_ORDER = ['bronze', 'silver', 'gold', 'platinum'];
function waveguardTierRank(value) {
  return WAVEGUARD_TIER_ORDER.indexOf(require('./membership-state').membershipTierKey(value));
}

function tierDisplayName(value) {
  const key = require('./membership-state').membershipTierKey(value);
  return key ? key.charAt(0).toUpperCase() + key.slice(1) : '';
}

// 0.1 -> "10", 0.125 -> "12.5"; '' for anything that is not a positive share.
function percentText(fraction) {
  const n = Number(fraction);
  if (!Number.isFinite(n) || n <= 0) return '';
  return String(Number((n * 100).toFixed(1)));
}

// The benefit figures of a WaveGuard tier, read from the pricing constants at
// send time (the pricing-config bridge can change them): the tier's recurring
// discount, the recurring-customer one-time perk, and the per-palm credit from
// the tier that earns it up. '' = this tier does not have that benefit.
function tierBenefitFigures(tierValue) {
  const { WAVEGUARD, PALM } = require('./pricing-engine/constants');
  const palmV2 = require('../config/feature-gates').palmPricingV2Live?.() === true;
  const key = require('./membership-state').membershipTierKey(tierValue);
  const palmCredit = Number(PALM.flatCreditPerPalm);
  const earnsPalmCredit = !palmV2
    && waveguardTierRank(key) >= 0
    && waveguardTierRank(PALM.flatCreditMinTier) >= 0
    && waveguardTierRank(key) >= waveguardTierRank(PALM.flatCreditMinTier)
    && Number.isFinite(palmCredit) && palmCredit > 0;
  return {
    recurringDiscountPct: percentText(WAVEGUARD.tiers[key]?.discount),
    oneTimeDiscountPct: percentText(WAVEGUARD.recurringCustomerOneTimePerk),
    palmCredit: earnsPalmCredit ? (Number.isInteger(palmCredit) ? `$${palmCredit}` : money(palmCredit)) : '',
    // The per-visit palm minimum the credit never goes below (owner 2026-11-26), from the same config the pricer reads.
    palmMinimum: Number.isInteger(Number(PALM.minPerVisit)) ? `$${Number(PALM.minPerVisit)}` : money(Number(PALM.minPerVisit)),
  };
}

// membership.tier_upgraded — "your WaveGuard plan moved up" (owner-approved
// copy 2026-10-08). The caller decides WHEN this may send (today only the
// Intelligence Bar update_customer card, services/intelligence-bar/
// tier-upgrade-email.js); this sender decides what the email may truthfully
// say, and refuses when it has nothing true to say:
//   - not a move to a HIGHER WaveGuard tier (a first tier is a membership
//     start, not an upgrade) -> skipped;
//   - the new tier has no recurring discount, or the one-time perk is off ->
//     skipped (the template's "% off" lines would be untrue);
//   - the per-palm credit line renders only from the tier that earns it;
//   - a monthly figure appears only for a customer billed monthly, and a
//     previous monthly figure only when both sides were billed monthly — the
//     same lane rule and sentences as sendMembershipUpdated.
// `before` / `after` are the committed customer rows of the change.
async function sendMembershipTierUpgraded({
  customerId,
  before = {},
  after = {},
  idempotencyKey,
  sourceId = null,
} = {}) {
  const fromRank = waveguardTierRank(before.waveguard_tier);
  const toRank = waveguardTierRank(after.waveguard_tier);
  if (fromRank < 0 || toRank < 0 || toRank <= fromRank) {
    return { ok: false, skipped: true, reason: 'not_a_tier_upgrade' };
  }
  const figures = tierBenefitFigures(after.waveguard_tier);
  if (!figures.recurringDiscountPct || !figures.oneTimeDiscountPct) {
    return { ok: false, skipped: true, reason: 'tier_benefit_unavailable' };
  }
  const customer = await loadCustomer(customerId);
  if (!customer) return { ok: false, skipped: true, reason: 'customer_not_found' };

  const { resolveBillingLane } = require('./billing-lane');
  const billingLane = resolveBillingLane({ ...customer, ...after }).mode;
  const billingLaneBefore = resolveBillingLane({ ...customer, ...before }).mode;
  const monthlyBothSides = billingLane === 'monthly_membership' && billingLaneBefore === 'monthly_membership';
  const rateChanged = Math.round(Number(before.monthly_rate || 0) * 100) !== Math.round(Number(after.monthly_rate || 0) * 100);
  let rateSentence = '';
  if (rateChanged) {
    rateSentence = monthlyBothSides
      ? `Your monthly rate: ${money(after.monthly_rate)} (was ${money(before.monthly_rate)})`
      : rateChangeSentenceWithoutPriorMonthlyRate(billingLane, after.monthly_rate);
  }

  const fromTier = tierDisplayName(before.waveguard_tier);
  const toTier = tierDisplayName(after.waveguard_tier);
  const facts = {
    from_tier: fromTier,
    to_tier: toTier,
    monthly_rate_before: before.monthly_rate ?? null,
    monthly_rate_after: after.monthly_rate ?? null,
    billing_lane: billingLane,
  };
  return sendTemplate({
    customerId,
    templateKey: 'membership.tier_upgraded',
    eventType: 'membership.tier_upgraded',
    payload: {
      old_membership_tier: fromTier,
      new_membership_tier: toTier,
      recurring_discount_pct: figures.recurringDiscountPct,
      one_time_discount_pct: figures.oneTimeDiscountPct,
      // A whole line, blank below the tier that earns the credit: the list
      // block drops an item that resolves blank.
      palm_credit_line: figures.palmCredit
        ? `A ${figures.palmCredit} per palm credit each year on palm injections (the ${figures.palmMinimum} minimum per application still applies)`
        : '',
      // A whole sentence, blank when the stored rate did not move: the
      // paragraph block drops when it resolves blank.
      rate_sentence: rateSentence,
    },
    idempotencyKey: idempotencyKey || `membership.tier_upgraded:${customerId}:${hashValue(facts)}`,
    categories: ['membership_tier_upgraded'],
    metadata: { source_id: sourceId, ...facts },
  });
}

async function sendMembershipRenewalReminder({
  customerId,
  renewalDate,
  daysOut,
  termId = null,
  lastServiceDate = null,
  idempotencyKey,
  termitePlan = false,
  // A catch-up notice (GATE_MONEY_NOTICE_CATCHUP) can go out after its rung's
  // day. The email then states the days actually left; daysOut (the rung)
  // still keys the idempotency key and the metadata.
  noticeDaysLeft = null,
} = {}) {
  const customer = await loadCustomer(customerId);
  if (!customer) return { ok: false, skipped: true, reason: 'customer_not_found' };
  const shownDays = noticeDaysLeft ?? daysOut;
  // An annual prepay term notice (owner 2026-10-29): the customer pays 12
  // months up front, so the email must not read "Billing cadence: monthly"
  // or print the monthly rate. An empty monthlyRate drops the rate row (the
  // renderer drops empty detail rows). The termite annual plan (15/7-day
  // rungs share this sender) keeps its existing payload.
  const prepaidYear = termitePlan ? {} : { billingCadence: '12 months prepaid', monthlyRate: '' };
  return sendTemplate({
    customerId,
    templateKey: 'membership.renewal_reminder',
    eventType: 'membership.renewal_reminder',
    payload: {
      ...membershipPayload(customer, {
        renewalDate,
        membershipTier: customer.waveguard_tier,
        monthlyRate: customer.monthly_rate,
        membershipStatus: 'Active',
        ...prepaidYear,
      }),
      renewal_days_out: clean(shownDays),
      renewal_notice_window: shownDays ? `${shownDays} days` : '',
      last_service_date: displayDate(lastServiceDate),
    },
    idempotencyKey: idempotencyKey || `membership.renewal_reminder:${termId || customerId}:${daysOut || 'notice'}:${stableEventKey(renewalDate)}`,
    categories: ['membership_renewal_reminder'],
    metadata: { annual_prepay_term_id: termId, days_out: daysOut },
  });
}

// Termite annual plan (GATE_TERMITE_ANNUAL_PLAN) renewal-notice email —
// the 45/30-day termite copy variant of sendMembershipRenewalReminder above
// (build brief slice 5). 15/7 days out still use the generic
// sendMembershipRenewalReminder for a termite term too; only the 45/30-day
// rungs carry the auto-renew/cancel disclosure this sends.
// The ONE idempotency key a termite renewal reminder is sent under — shared
// by the sender below and findAcceptedTermiteRenewalReminder so the two can
// never drift apart.
function termiteRenewalReminderKey({ customerId, termId, daysOut, renewalDate }) {
  return `membership.termite_renewal_reminder:${termId || customerId}:${daysOut || 'notice'}:${stableEventKey(renewalDate)}`;
}

// Statuses that prove the provider ACCEPTED the email (mirrors
// email-template-library's dedupedResultForExistingMessage "sent" set).
const ACCEPTED_EMAIL_STATUSES = ['sent', 'delivered', 'opened', 'clicked'];

// Codex #4921 pre-push P1: read-only lookup of an ALREADY-ACCEPTED termite
// renewal reminder for this term+rung, so the renewal sweep can recover the
// original acceptance time before deciding whether to send anything at all.
// Returns { sentAt } or null. A query error is NOT swallowed — the caller
// must treat "could not check" differently from "never sent".
//
// coversRungs: the rungs this ONE send discharged, read back from the
// email's own persisted payload_snapshot (`covers_rungs`, stamped by the
// sender for a combined 30+45 notice) — so a recovery after a failed witness
// write knows the combined obligation from the evidence itself, never from
// the retry's call-site options. [] when the payload carries no marker.
async function findAcceptedTermiteRenewalReminder({ customerId, termId, daysOut, renewalDate } = {}) {
  const row = await db('email_messages')
    .where({ idempotency_key: termiteRenewalReminderKey({ customerId, termId, daysOut, renewalDate }) })
    .first('status', 'sent_at', 'payload_snapshot');
  if (!row || !row.sent_at || !ACCEPTED_EMAIL_STATUSES.includes(String(row.status || '').toLowerCase())) return null;
  let payload = row.payload_snapshot;
  if (typeof payload === 'string') {
    try { payload = JSON.parse(payload); } catch { payload = null; }
  }
  const coversRungs = Array.isArray(payload?.covers_rungs)
    ? payload.covers_rungs.map(Number).filter(Number.isFinite)
    : [];
  return { sentAt: row.sent_at, coversRungs };
}

async function sendTermiteRenewalReminder({
  customerId,
  termId = null,
  daysOut,
  renewalDate,
  renewalFee,
  newStart,
  newEnd,
  cancelLink,
  // No annual-inspection tracking exists yet anywhere in the schema (the
  // signed annual report is a later slice) — always null today. When present
  // the sentence renders; when null it is dropped entirely (never a blank
  // "Your last annual inspection: ." — see the last_inspection_sentence
  // paragraph block in the seeded template, which drops on empty content).
  lastInspectionDate = null,
  // The plan's own property (annual-prepay-renewals planPropertyForTerm);
  // falls back to the customer's address.
  address: planAddress = null,
  // Combined 30+45 notice: the rungs this one send discharges, persisted in
  // the email's payload_snapshot as evidence (see
  // findAcceptedTermiteRenewalReminder). Unreferenced by the template.
  coversRungs = null,
  idempotencyKey,
} = {}) {
  const customer = await loadCustomer(customerId);
  if (!customer) return { ok: false, skipped: true, reason: 'customer_not_found' };
  const address = planAddress || [customer.address_line1, customer.address_line2, customer.city, customer.state, customer.zip]
    .filter(Boolean)
    .join(', ');
  return sendTemplate({
    customerId,
    templateKey: 'membership.termite_renewal_reminder',
    eventType: 'membership.termite_renewal_reminder',
    payload: {
      address,
      new_start: displayDate(newStart),
      new_end: displayDate(newEnd),
      renewal_fee: money(renewalFee),
      renewal_date: displayDate(renewalDate),
      cancel_link: cancelLink,
      last_inspection_sentence: lastInspectionDate
        ? `Your last annual inspection: ${displayDate(lastInspectionDate)}.`
        : '',
      ...(Array.isArray(coversRungs) && coversRungs.length ? { covers_rungs: coversRungs } : {}),
    },
    idempotencyKey: idempotencyKey
      || termiteRenewalReminderKey({ customerId, termId, daysOut, renewalDate }),
    categories: ['membership_renewal_reminder', 'termite_annual_plan'],
    metadata: { annual_prepay_term_id: termId, days_out: daysOut },
  });
}

async function sendMembershipCanceled({
  customerId,
  effectiveDate = new Date(),
  reason = '',
  membershipTier,
  monthlyRate,
  billingCadence,
  includedServices,
  idempotencyKey,
} = {}) {
  const customer = await loadCustomer(customerId);
  if (!customer) return { ok: false, skipped: true, reason: 'customer_not_found' };
  return sendTemplate({
    customerId,
    templateKey: 'membership.canceled',
    eventType: 'membership.canceled',
    payload: membershipPayload(customer, {
      cancellationEffectiveDate: effectiveDate,
      pauseReason: reason,
      membershipTier,
      monthlyRate,
      billingCadence,
      includedServices,
      membershipStatus: 'Canceled',
    }),
    idempotencyKey: idempotencyKey || `membership.canceled:${customerId}:${stableEventKey(effectiveDate)}`,
    categories: ['membership_canceled'],
    metadata: { reason, membership_tier: membershipTier || null },
  });
}

async function sendMembershipPaused({
  customerId,
  pausedUntil = null,
  reason = '',
  effectiveDate = new Date(),
  idempotencyKey,
} = {}) {
  const customer = await loadCustomer(customerId);
  if (!customer) return { ok: false, skipped: true, reason: 'customer_not_found' };
  return sendTemplate({
    customerId,
    templateKey: 'membership.paused',
    eventType: 'membership.paused',
    payload: membershipPayload(customer, {
      effectiveDate,
      pausedUntil,
      pauseReason: reason,
      membershipStatus: 'Paused',
    }),
    idempotencyKey: idempotencyKey || `membership.paused:${customerId}:${stableEventKey(effectiveDate)}:${hashValue({ reason, pausedUntil })}`,
    categories: ['membership_paused'],
    metadata: { reason, paused_until: pausedUntil },
  });
}

async function sendMembershipReactivated({
  customerId,
  effectiveDate = new Date(),
  idempotencyKey,
} = {}) {
  const customer = await loadCustomer(customerId);
  if (!customer) return { ok: false, skipped: true, reason: 'customer_not_found' };
  return sendTemplate({
    customerId,
    templateKey: 'membership.reactivated',
    eventType: 'membership.reactivated',
    payload: membershipPayload(customer, {
      effectiveDate,
      reactivatedAt: effectiveDate,
      membershipStatus: 'Active',
    }),
    idempotencyKey: idempotencyKey || `membership.reactivated:${customerId}:${stableEventKey(effectiveDate)}`,
    categories: ['membership_reactivated'],
  });
}

module.exports = {
  sendAccountUpdated,
  sendRequestReceived,
  REQUEST_RESPONSE_TIME,
  sendCancellationReceived,
  sendResolutionAccepted,
  sendRequestUpdated,
  sendMembershipStarted,
  buildMembershipStartedSection,
  sendAppIntro,
  sendMovingLink,
  sendPortalReply,
  sendMembershipUpdated,
  sendMembershipTierUpgraded,
  sendMembershipRenewalReminder,
  sendTermiteRenewalReminder,
  findAcceptedTermiteRenewalReminder,
  sendMembershipCanceled,
  sendMembershipPaused,
  sendMembershipReactivated,
  sendPrevisitBalanceReminder,
  resolvePrevisitBalanceEmailRecipient,
  // The sender's own address check (sendTemplate skips any other address).
  isEmailLike,
  _private: {
    customerRequestSubject,
    hashValue,
    itemSummary,
    membershipPayload,
    propertyLabel,
    sendTemplate,
    stableEventKey,
    tierBenefitFigures,
    tierDisplayName,
    waveguardTierRank,
  },
};
