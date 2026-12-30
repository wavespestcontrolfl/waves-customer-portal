'use strict';

/**
 * Cancellation confirmation sends — ONE copy of the truth gate the portal
 * cancel path (routes/requests.js) and the admin Cancel plan path (C3,
 * services/admin-cancellation.js) both use. The processor runs
 * synchronously before this, so the customer's text and email say what
 * actually happened:
 *   - fully processed whole-account → service_cancellation_confirmation
 *   - fully processed scoped         → service_cancellation_scoped_confirmation
 *   - partial (in-progress visit, processor error) → service_cancellation_received
 *     ("closing out by hand") so nobody is told their plan is gone while an
 *     office follow-up is still owed.
 * The email (AccountMembershipEmail.sendCancellationReceived) is the durable
 * artifact and gets the same processed/scope facts. Both are awaited so the
 * caller can report which channels actually accepted.
 *
 * Never throws: a send failure is logged and reported as not-sent.
 */

const logger = require('./logger');
const { sendCustomerMessage } = require('./messaging/send-customer-message');
const { gsmSafeName } = require('./messaging/gsm-normalize');
const { renderSmsTemplate, renderRequiredSmsTemplate } = require('./sms-template-renderer');
const AccountMembershipEmail = require('./account-membership-email');
const { continuingService } = require('./continuing-service-line');

// Open-balance copy (owner 2026-10-30): when the customer still owes money
// for completed visits, a whole-plan or end-of-coverage confirmation names
// the amount and links the pay page instead of the generic "Completed visits
// are still payable." Each base template has its own balance twin.
// A one-service cancel has a price twin instead (owner 2026-12-30): it names
// what the kept service costs now (continuing-service-line.js). A twin renders
// only when its line applies; a missing, inactive or edited-away twin falls
// back to the base copy.
const TWIN_TEMPLATES = Object.freeze({
  service_cancellation_scoped_confirmation: {
    key: 'service_cancellation_scoped_confirmation_price', vars: async (_, line) => line && { continuing_line: line },
  },
  service_cancellation_confirmation: { key: 'service_cancellation_confirmation_balance', vars: (id) => openBalanceSmsVars(id) },
  service_cancellation_end_of_term_confirmation: {
    key: 'service_cancellation_end_of_term_confirmation_balance', vars: (id) => openBalanceSmsVars(id),
  },
});

/**
 * { balance, pay_url } for the balance twin, or null for the generic copy.
 * The figure and the linked invoice come from the pay page's own authority
 * (customer-dunning/balance-set resolveDunnableSet), so the text never names
 * an amount the link would not charge. Null on: no open balance, any hold
 * that set reports (incomplete read, account credit, payer-owned, gate off),
 * an active collection hold (no pay link while billing is on hold), or a
 * failed short link (a long bearer URL would also break the two-segment
 * budget). Never throws.
 */
async function openBalanceSmsVars(customerId) {
  try {
    const { shouldWithholdPayLink } = require('./collections/collection-hold');
    if (await shouldWithholdPayLink(customerId)) return null;
    const { resolveDunnableSet } = require('./customer-dunning/balance-set');
    const set = await resolveDunnableSet(customerId);
    if (!['single', 'multi'].includes(set.kind) || !set.anchor?.token || !(set.totalCents > 0)) return null;
    const { createShortCode } = require('./short-url');
    const { publicPortalUrl } = require('../utils/portal-url');
    // No code prefix: the invoice-number prefix would push the worst-case
    // body past two segments.
    const { shortUrl } = await createShortCode(`${publicPortalUrl()}/pay/${set.anchor.token}`, {
      kind: 'invoice',
      entityType: 'invoices',
      entityId: set.anchor.id,
      customerId,
      channel: 'sms',
      purpose: 'cancellation_confirmation',
    });
    const balance = (set.totalCents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
    return { balance, pay_url: shortUrl };
  } catch (err) {
    logger.warn(`Cancellation confirmation: open-balance line skipped for customer ${customerId}: ${err.message}`);
    return null;
  }
}

function etDisplayDate(value) {
  const at = value ? new Date(value) : new Date();
  const safe = Number.isNaN(at.getTime()) ? new Date() : at;
  return safe.toLocaleDateString('en-US', { timeZone: 'America/New_York', month: 'long', day: 'numeric', year: 'numeric' });
}

function familyLabelOf(key) {
  const { familyLabel } = require('./cancellation-resolution/templates');
  return (typeof familyLabel === 'function' && familyLabel(key)) || String(key || '').replace(/_/g, ' ');
}

/**
 * @param {object} args
 * @param {object} args.customer   { id, first_name, phone }
 * @param {object} args.request    service_requests row ({ id, created_at })
 * @param {object} args.result     processor result (scope / remaining / tierAfter)
 * @param {boolean} args.processed truthful "done" verdict (route-computed)
 * @param {string}  [args.effectiveAt] date the confirmation names (defaults to
 *                  request.created_at — a quiet-hours hold delivers the text
 *                  the next morning, so the body never says "today")
 * @param {string}  [args.entryPoint] send-window entry point; the portal's
 *                  customer-action entry point bypasses quiet hours, an
 *                  admin-initiated send declares its own.
 * @param {boolean} [args.keptThrough] end-of-coverage cancel: paid visits
 *                  stay on the calendar through effectiveAt, so the copy must
 *                  not claim upcoming visits are off the calendar.
 * @param {string}  [args.prepayTermId] end-of-coverage cancel: the prepaid
 *                  term the kept coverage belongs to. The end-of-term
 *                  confirmation is sent once per (TERM, churn episode), not
 *                  per request — a repeat commit on the same decided term
 *                  after the admin latch's 24h echo window opens a NEW
 *                  request; a won-back customer churning again is a new
 *                  episode (customers.churn_episode_id, carried on the
 *                  request — admin-cancellation termEpisodeOf).
 * @param {string}  [args.termEpisodeKey] the churn episode — without it the
 *                  send stays request-keyed.
 * @param {string}  [args.identityTrustLevel]
 * @param {string}  [args.urgency]
 * @returns {Promise<{ smsSent: boolean, emailSent: boolean, smsTemplateKey: string, channels: string[] }>}
 */
async function sendCancellationConfirmations({
  customer, request, result, processed,
  effectiveAt = null,
  keptThrough = false,
  prepayTermId = null,
  termEpisodeKey = null,
  entryPoint = 'customer_service_request',
  identityTrustLevel = 'authenticated_portal',
  urgency = 'routine',
} = {}) {
  const scopedProcessed = !!processed && Array.isArray(result?.scope) && result.scope.length > 0;
  const smsTemplateKey = processed
    ? (scopedProcessed
      ? 'service_cancellation_scoped_confirmation'
      : (keptThrough ? 'service_cancellation_end_of_term_confirmation' : 'service_cancellation_confirmation'))
    : 'service_cancellation_received';
  // Term-keyed send-once applies ONLY to the end-of-term class: scoped,
  // immediate and received sends stay request-keyed.
  const termKeyed = !!(keptThrough && prepayTermId && termEpisodeKey && smsTemplateKey === 'service_cancellation_end_of_term_confirmation');
  const kept = await continuingService(customer.id, result);
  let smsSent = false;
  let emailSent = false;
  // Definitive POLICY refusals (opt-out, landline, suppression, hard
  // bounce, contract violation) — the channel is UNAVAILABLE, not failed:
  // callers must not park the run and retry a permanently blocked channel
  // forever. Transient provider failures stay non-blocked (retryable).
  let smsBlocked = false;
  let emailBlocked = false;

  // Send-once per request + template (mirrors the email leg's class-keyed
  // idempotency): a retry that reuses the acceptance because the OTHER
  // channel failed must not text the same copy twice. The durable proof is
  // the messaging audit log's provider-accepted send for this request and
  // template; a template-class change (received → completed) still sends.
  // An unreadable log sends — at-most-twice beats never telling the
  // customer.
  let smsAlreadySent = false;
  try {
    const db = require('../models/db');
    const prior = await db('messaging_audit_log')
      .where({ customer_id: customer.id, channel: 'sms' })
      .whereNotNull('sent_at')
      .where(function requestOrTerm() {
        this.whereRaw("metadata::jsonb ->> 'service_request_id' = ?", [String(request.id)]);
        // Same term + same churn episode under an earlier request = the same
        // instruction already delivered.
        if (termKeyed) {
          this.orWhereRaw("(metadata::jsonb ->> 'prepay_term_id' = ? AND metadata::jsonb ->> 'churn_episode' = ?)", [String(prepayTermId), String(termEpisodeKey)]);
        }
      })
      .whereRaw("metadata::jsonb ->> 'original_message_type' = ?", [smsTemplateKey])
      .first('id');
    smsAlreadySent = !!prior;
  } catch (probeErr) {
    logger.warn(`Cancellation confirmation send-once probe failed for request ${request.id}: ${probeErr.message}`);
  }
  if (smsAlreadySent) {
    smsSent = true;
  } else try {
    const smsVars = {
      first_name: gsmSafeName(customer.first_name),
      effective_date: etDisplayDate(effectiveAt || request.created_at),
      ...(scopedProcessed ? {
        service: result.scope.map(familyLabelOf).join(' and '),
        remaining: kept.remaining.map(familyLabelOf).join(' and ') || 'your other services',
      } : {}),
    };
    const renderContext = {
      workflow: smsTemplateKey,
      entity_type: 'service_request',
      entity_id: request.id,
    };
    const twin = TWIN_TEMPLATES[smsTemplateKey];
    const twinVars = twin && customer.phone ? await twin.vars(customer.id, kept.line) : null;
    const body = (twinVars && await renderSmsTemplate(twin.key, { ...smsVars, ...twinVars }, renderContext, {
      requiredVars: require('../routes/admin-sms-templates').REQUIRED_TEMPLATE_PLACEHOLDERS[twin.key],
    })) || await renderRequiredSmsTemplate(smsTemplateKey, smsVars, renderContext);
    const smsResult = await sendCustomerMessage({
      to: customer.phone,
      body,
      channel: 'sms',
      audience: 'customer',
      purpose: 'support_resolution',
      customerId: customer.id,
      identityTrustLevel,
      entryPoint,
      metadata: {
        original_message_type: smsTemplateKey,
        service_request_id: request.id, entry_point: entryPoint, staff_action_confirmation: entryPoint !== 'customer_service_request',
        ...(prepayTermId ? { prepay_term_id: prepayTermId } : {}),
        ...(termEpisodeKey ? { churn_episode: termEpisodeKey } : {}),
        urgency,
      },
    });
    smsSent = !!smsResult.sent;
    // BLOCKED means a DEFINITIVE policy verdict (opt-out, suppression,
    // non-mobile line): the run closes clean on the other channel instead
    // of retrying an unfixable contact forever. A TRANSIENT block —
    // CONSENT_LOOKUP_FAILED (a DB blip inside the consent validator, the
    // code review-request already re-queues on), or anything the policy
    // chain marks retryable/deferred — is NOT definitive: it stays a
    // not-sent failure so the repair retry re-sends (codex GH r33 P2).
    if (!smsResult.sent && smsResult.blocked === true
      && smsResult.code !== 'CONSENT_LOOKUP_FAILED'
      && smsResult.retryable !== true && !smsResult.deferred) {
      smsBlocked = true;
    }
    if (!smsResult.sent) {
      logger.warn(`Cancellation confirmation SMS blocked/failed for customer ${customer.id}: ${smsResult.code || smsResult.reason || 'unknown'}`);
    }
  } catch (smsErr) {
    logger.error(`Failed to send cancellation confirmation SMS for request ${request.id}: ${smsErr.message}`);
  }

  // The portal-wide email opt-out (notification_prefs.email_enabled=false)
  // is a DEFINITIVE recipient state the shared sender does not read: gate
  // the send on it here, the same signal confirmationChannelAvailability
  // shows the operator (codex GH r29 P1). Unreadable prefs fail open — the
  // send's own skip/blocked handling stays the authority.
  let emailOptedOut = false;
  if (customer.email) {
    try {
      const db = require('../models/db');
      const prefs = await db('notification_prefs').where({ customer_id: customer.id }).first('email_enabled');
      emailOptedOut = !!(prefs && prefs.email_enabled === false);
    } catch (prefsErr) {
      logger.warn(`Cancellation confirmation: notification prefs read failed for ${customer.id}: ${prefsErr.message}`);
    }
  }
  if (emailOptedOut) {
    emailBlocked = true;
    logger.info(`Cancellation confirmation email skipped for customer ${customer.id}: email disabled in notification prefs`);
  } else try {
    const emailResult = await AccountMembershipEmail.sendCancellationReceived({
      customerId: customer.id,
      request,
      processed: !!processed,
      effectiveAt,
      keptThrough: !!keptThrough,
      prepayTermId,
      termEpisodeKey,
      // Verified waiver outcome from the processor — the email must not
      // warn about an in-window scheduled-visit fee the office waived.
      feeWaived: result?.lateFeeWaived === true,
      ...(Array.isArray(result?.scope) && result.scope.length ? {
        scope: {
          cancelled: result.scope.map(familyLabelOf),
          remaining: kept.remaining.map(familyLabelOf),
          tierAfter: result.tierAfter || null,
          continuingLine: kept.line && `${kept.line} It`,
        },
      } : {}),
    });
    emailSent = !!(emailResult && emailResult.ok);
    // Skips are DEFINITIVE recipient states, not transient failures:
    // prefs off, no/malformed stored address, or no customer row — none
    // repair by retrying the send. Only provider-side misses stay failed.
    if (!emailSent && emailResult
      && (emailResult.blocked === true || emailResult.skipped === true)) {
      emailBlocked = true;
    }
  } catch (emailErr) {
    logger.warn(`Failed to send cancellation confirmation email for request ${request.id}: ${emailErr.message}`);
  }

  return {
    smsSent,
    emailSent,
    smsBlocked,
    emailBlocked,
    smsTemplateKey,
    channels: [smsSent ? 'sms' : null, emailSent ? 'email' : null].filter(Boolean),
  };
}

// Channel availability for the operator-facing preview: presence alone lies
// when the server already KNOWS a channel cannot send — landline (cached or
// latest compliance lookup), an active STOP suppression, email prefs off,
// or a malformed address. These are the same definitive signals the send
// legs enforce; unknown/unreadable states stay AVAILABLE (fail-open for
// display — the send-time blocked-flag handling is the authority).
async function confirmationChannelAvailability(customer) {
  const channels = { sms: !!(customer && customer.phone), email: !!(customer && customer.email) };
  const db = require('../models/db');
  if (channels.sms) {
    try {
      const row = await db('customers').where({ id: customer.id }).first('line_type');
      if (row && String(row.line_type || '') === 'landline') channels.sms = false;
    } catch (err) { logger.warn(`channel availability: line_type cache read failed for ${customer.id}: ${err.message}`); }
  }
  if (channels.sms) {
    try {
      const { latestContactCheck, isSmsMobileLineType } = require('./messaging/compliance-contact-checks');
      const latest = await latestContactCheck(customer.phone);
      if (latest && latest.line_type != null && !isSmsMobileLineType(latest.line_type)) channels.sms = false;
    } catch (err) { logger.warn(`channel availability: contact check read failed for ${customer.id}: ${err.message}`); }
  }
  if (channels.sms) {
    try {
      // Same candidate lookup as the sender's suppression validator: STOP
      // rows carry the canonical E.164 value, a legacy customer phone can
      // be stored formatted — an exact-only match would promise a text the
      // send then blocks (deferred P2 from #3666 r34).
      const { toE164 } = require('../utils/phone');
      const candidates = [...new Set([customer.phone, toE164(customer.phone)].filter(Boolean))];
      const suppressed = await db('messaging_suppression')
        .whereIn('phone', candidates).where({ active: true }).first('phone');
      if (suppressed) channels.sms = false;
    } catch (err) { logger.warn(`channel availability: suppression read failed for ${customer.id}: ${err.message}`); }
  }
  if (channels.email) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(customer.email).trim())) {
      channels.email = false;
    } else {
      try {
        const prefs = await db('notification_prefs').where({ customer_id: customer.id }).first('email_enabled');
        if (prefs && prefs.email_enabled === false) channels.email = false;
      } catch (err) { logger.warn(`channel availability: notification prefs read failed for ${customer.id}: ${err.message}`); }
    }
  }
  if (channels.email) {
    // The SAME suppression authority the send consults (email-template-
    // library blocks a bounced / spam-complaint / do-not-email address
    // before SendGrid): the card must not promise an email the commit
    // deterministically blocks (codex GH r28 P2). Resolved against the
    // cancellation template so group-scoped suppressions match the send;
    // an unseeded template still catches the global types.
    try {
      const EmailTemplateLibrary = require('./email-template-library');
      // loadTemplateByKey returns { template, activeVersion }; the
      // suppression check wants the INNER template (its
      // transactional_required classification decides which suppressions
      // apply) — passing the wrapper hid it and over-blocked (deferred P2
      // from #3666 r34).
      const loaded = await EmailTemplateLibrary.loadTemplateByKey('account.cancellation_received');
      const suppression = await EmailTemplateLibrary.activeSuppressionFor((loaded && loaded.template) || {}, customer.email, null);
      if (suppression) channels.email = false;
    } catch (err) { logger.warn(`channel availability: email suppression read failed for ${customer.id}: ${err.message}`); }
  }
  return channels;
}

module.exports = {
  confirmationChannelAvailability, sendCancellationConfirmations, familyLabelOf, etDisplayDate };
