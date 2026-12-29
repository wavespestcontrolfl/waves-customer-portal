/**
 * Standalone "set up Auto Pay" link (owner ruling 2026-09-01) — the
 * customer-scoped sibling MODE of the appointment-card request lane, not a
 * sibling lane: rows live in appointment_card_requests with
 * kind='customer' and no visit, the page is the same /secure/:token, the
 * public router and the setup_intent.succeeded webhook route here by
 * `kind` / metadata.purpose, and the completion tail is the same
 * save → consent → enroll sequence every save surface runs.
 *
 * What differs from the visit-bound lane, deliberately:
 *   - no visit: no priced/live/past checks, no fee disclosure, no plan
 *     choice, no one-text-ever stamp (that column is per-visit). Liveness
 *     is `expires_at` (30 days) plus the row status.
 *   - operator-initiated ONLY (admin button): 'inline' hands the link back
 *     for copy/paste (no comm); 'sms' texts it through the canonical
 *     card_request purpose with operatorInitiated; 'email' sends the
 *     autopay.setup_invitation email template through the email template
 *     library (audited email_messages row, suppressions, unsubscribe
 *     headers) — never a cron, never an automation trigger.
 *   - tender is card_or_bank with INSTANT bank verification only (same
 *     precheck + policy as the estimate accept capture,
 *     GATE_ACCEPT_ACH_CAPTURE): a micro-deposit bank would leave the
 *     SetupIntent in requires_action for days and this page has no
 *     pending-verification state.
 *
 * DARK BY DEFAULT: inert unless GATE_AUTOPAY_SETUP_LINK=true AND (for the
 * SMS delivery) the autopay_setup_link template is active (seeded
 * inactive) AND (for the email delivery) the autopay.setup_invitation
 * email template is active. Already-minted links keep working when the gate is later
 * turned off — the gate governs new links, never strands a customer
 * mid-flow (same rule as the visit lane).
 */

const crypto = require('crypto');
const db = require('../models/db');
const { isRetiredSetupIntent, isStripeResourceMissing, followReplacementChain } = require('./setup-intent-replacement');
const logger = require('./logger');
const { portalUrl } = require('../utils/portal-url');
const { sendCustomerMessage, classifyDeliveryCertainty } = require('./messaging/send-customer-message');
const { stripSmsUrlScheme } = require('./messaging/sms-link-policy');

const KIND = 'customer';
const PURPOSE = 'autopay_setup_link';
const TEMPLATE_KEY = 'autopay_setup_link';
const EMAIL_TEMPLATE_KEY = 'autopay.setup_invitation';
const LINK_TTL_MS = 30 * 24 * 60 * 60 * 1000;
// Same completion-claim lease as the visit lane.
const STALE_CLAIM_MS = 10 * 60 * 1000;

function isAutopaySetupLinkEnabled() {
  try {
    return require('../config/feature-gates').gates.autopaySetupLink === true;
  } catch {
    return false;
  }
}

function skip(reason, extra = {}) {
  return { requested: false, action: 'skipped', reason, ...extra };
}

function isExpired(request, now = new Date()) {
  return !!request?.expires_at && new Date(request.expires_at).getTime() <= now.getTime();
}

// Lanes whose billing IS "each completed visit is charged to the saved
// method" — the only cadence the setup copy promises. per_application
// always auto-collects at completion; per_visit does so ONLY while
// GATE_COMPLETION_AUTOPAY_CHARGE is on (GH Codex #3726 r5 P1: with that
// gate off, a per-visit customer's invoice takes the pay-link flow and the
// promise would be false).
function billingLaneSupported(customer) {
  try {
    const { mode } = require('./billing-lane').resolveBillingLane(customer);
    if (mode === 'per_application') return true;
    if (mode === 'per_visit') return require('../config/feature-gates').gates.completionAutopayCharge === true;
    return false;
  } catch {
    return false;
  }
}

// Consent vocabulary from the Stripe-verified type (GH Codex #3726 r3 P1):
// a legacy local row may carry a null or alias method_type, and the consent
// snapshot must follow what Stripe says the method IS.
function consentMethodTypeFor(stripeType) {
  return stripeType === 'us_bank_account' ? 'ach' : 'card';
}

// The ONE enrollment path for this lane (capture completion AND the office
// auto-enroll from a saved consented card — GH Codex #3726 P2): FOR UPDATE
// on the customer row, then the eligibility this lane promises (not
// archived, per-visit/per-application lane, not paused) judged under that
// lock, then enrollConsentedMethod in savepoint mode on the same handle
// (its own FOR UPDATE re-locks the row we hold — same transaction, no
// self-deadlock). Its confirmation email comes back as a closure and fires
// only after COMMIT (visit-lane pattern). Returns enrollConsentedMethod's
// result, or { enrolled:false, reason } with one of customer_deleted /
// lane_changed / autopay_paused.
async function enrollUnderCustomerLock({ customerId, paymentMethodId, details, authorizedAt = null, visitId = null }) {
  const { enrollConsentedMethod } = require('./autopay-enrollment');
  let deferredEnrollmentEmail = null;
  const enrollment = await db.transaction(async (trx) => {
    const locked = await trx('customers')
      .where({ id: customerId })
      .forUpdate()
      .first('id', 'deleted_at', 'billing_mode', 'waveguard_tier', 'monthly_rate', 'autopay_enabled', 'autopay_paused_until');
    if (!locked || locked.deleted_at) return { enrolled: false, reason: 'customer_deleted' };
    if (!billingLaneSupported(locked)) return { enrolled: false, reason: 'lane_changed' };
    // A PAUSE stands: enrollment would report already_enrolled and the
    // caller would say "set up" while nothing collects. Resuming is the
    // customer's or the office's explicit action — never a side effect.
    if (locked.autopay_enabled && require('./autopay-eligibility').isPaused(locked)) {
      return { enrolled: false, reason: 'autopay_paused' };
    }
    // Activated elsewhere between the GET and this POST (GH Codex P0):
    // enrollment would keep the healthy incumbent and report
    // already_enrolled, and the link would then tell the customer THEIR
    // submitted method is in charge. Judge it under the lock and close.
    {
      const full = await trx('customers').where({ id: customerId }).first();
      if (full && await require('./autopay-eligibility').customerOnAutopay(full, { db: trx })) {
        return { enrolled: false, reason: 'autopay_already_active' };
      }
    }
    const result = await enrollConsentedMethod({
      customerId,
      paymentMethodId,
      source: 'save_card_consent',
      details,
      scheduledServiceId: visitId,
      ...(authorizedAt instanceof Date && !Number.isNaN(authorizedAt.getTime()) ? { authorizedAt } : {}),
      dbh: trx,
    });
    deferredEnrollmentEmail = result?.sendEnrollmentConfirmation || null;
    return result;
  });
  if (enrollment?.enrolled && deferredEnrollmentEmail) {
    try { deferredEnrollmentEmail(); } catch { /* best-effort */ }
  }
  return enrollment;
}

// Tender for the capture — identical policy to the accept capture: bank is
// offered only while the customer's ACH state is healthy, because
// enrollConsentedMethod refuses a bank target under needs_verification /
// suspended and a captured-then-refused bank would strand the link. A
// lookup failure fails toward card.
// At MINT a lookup failure fails toward card (offer the tender that is
// always accepted); at COMPLETION the caller passes throwOnError so a
// transient DB blip reads as retryable rather than a permanent policy
// refusal (pre-push Codex P1).
async function resolveTender(customerId, { throwOnError = false, database = db } = {}) {
  // ONE ACH-capture kill switch for every tokenized capture surface (pre-push
  // Codex P1): GATE_ACCEPT_ACH_CAPTURE off = card-only here too, at mint AND
  // at completion, so turning bank capture off cannot be bypassed by a
  // standalone link minted earlier.
  let achCaptureOn = false;
  try {
    achCaptureOn = require('../config/feature-gates').gates.acceptAchCapture === true;
  } catch { achCaptureOn = false; }
  if (!achCaptureOn) return 'card';
  try {
    const row = await database('customers').where({ id: customerId }).first('ach_status');
    if (row?.ach_status && row.ach_status !== 'active') return 'card';
    return 'card_or_bank';
  } catch (err) {
    if (throwOnError) throw err;
    logger.warn(`[autopay-setup-link] ach_status precheck failed for customer ${customerId} — card-only: ${err.message}`);
    return 'card';
  }
}

// Someone else pays: the reason, or null. An unreadable payer throws.
async function payerReason(customerId, { database = db, visitId = null } = {}) {
  const resolved = visitId
    ? await require('./appointment-card-request').resolveVisitPayerOrHold({ database, customerId, scheduledServiceId: visitId })
    : await require('./payer').resolveForInvoice({ database, customerId: String(customerId), throwOnError: true });
  return resolved?.payerId ? 'payer_billed' : resolved?.billingHold || null;
}

// Payer-billed accounts never set up homeowner Auto Pay (the invoices go
// to the payer's AP inbox). Fail toward EXEMPT on a lookup error — same
// direction as the visit lane's resolveExemption.
// `database`: the caller's transaction handle when this runs under a row
// lock — a read through the global pool from inside a held transaction is
// a second connection per request (GH Codex #4163 r3 P1).
// `visitId`: the visit a card-screen link was opened from, asked about instead of the account.
async function payerExemption(customerId, { database = db, visitId = null } = {}) {
  try {
    return await payerReason(customerId, { database, visitId });
  } catch (err) {
    logger.warn(`[autopay-setup-link] payer check failed — exempting: ${err.message}`);
    return 'payer_check_uncertain';
  }
}

/**
 * Side-effect-free eligibility — the front half of requestAutopaySetupLink,
 * shared with the composer's delivery seam so a draft that sat open while
 * the customer was archived / moved to a payer / enrolled / paused / changed
 * lane cannot text a stale setup credential (pre-push Codex P1). `inPerson`:
 * the card screen (visit-card-link.js), which has its own gate. Resolves
 * { reason: null, customer } when a link may go out, else { reason }.
 */
async function setupLinkIneligibility(customerId, { inPerson = false, visitId = null } = {}) {
  if (!inPerson && !isAutopaySetupLinkEnabled()) return { reason: 'gate_off' };
  if (!customerId) return { reason: 'no_customer' };
  const customer = await db('customers').where({ id: customerId }).first();
  // Deletion is SOFT (deleted_at) — an archived customer never gets a
  // link (GH Codex P0).
  if (!customer || customer.deleted_at) return { reason: 'customer_not_found' };

  const exempt = await payerExemption(customerId, { visitId });
  if (exempt) return { reason: exempt };

  const { customerOnAutopay, isPaused } = require('./autopay-eligibility');
  // failClosed: an unreadable payment_methods state must not read as "not
  // enrolled" — the throw becomes the mint's skip / the seam's 503
  // (GH Codex #3812 r7 P2).
  if (await customerOnAutopay(customer, { failClosed: true })) return { reason: 'autopay_already_active' };
  // A PAUSED enrollment is still configured (method + pointer intact) —
  // customerOnAutopay says false, but "set up" here would neither resume
  // the pause nor add anything (GH Codex #3726 r3 P2). Resuming is the
  // customer's/office's explicit action, never a side effect of this link.
  if (customer.autopay_enabled && isPaused(customer)) return { reason: 'autopay_paused' };
  // Per-visit and per-application lanes are the ones where "each completed
  // visit is charged" is TRUE. Monthly dues and annual prepay cover their
  // visits (no completion charge), one-time has no recurring relationship
  // — the page/SMS copy would misstate the cadence (GH Codex #3726 r3 P1).
  if (!billingLaneSupported(customer)) return { reason: 'unsupported_billing_lane' };
  return { reason: null, customer };
}

// The link went out on `channel` — stamp sent_at (pending rows only; a
// failed stamp must not read as a failed send, since an operator retry
// would send twice — GH Codex #3726 r1 P2).
async function markSent(request, customerId, channel, trigger) {
  try {
    // sent_at only — updated_at is the completion lease token and a
    // pending row's stamp must not disturb a claim taken meanwhile.
    await db('appointment_card_requests')
      .where({ id: request.id, status: 'pending' })
      .update({ sent_at: new Date() });
  } catch (stampErr) {
    logger.warn(`[autopay-setup-link] sent_at stamp failed for request ${request.id} (${channel} already sent): ${stampErr.message}`);
  }
  logger.info(`[autopay-setup-link] link sent by ${channel} to customer ${customerId} (request ${request.id}, trigger ${trigger})`);
  return { requested: true, action: 'sent', reason: 'sent', channel };
}

// The template library throws for a missing / inactive template or version
// (never a provider problem) — the office reads that as a dark lever.
function isTemplateLeverError(err) {
  if (err?.code === 'EMAIL_TEMPLATE_DISABLED') return true;
  return /template (not found|version not found)|active template not found/i.test(String(err?.message || ''));
}

function isEmailLike(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || '').trim());
}

// Pre-send checks the delivery paths run before anything is built, shared
// with autopayDeliveryPreflight so the two can never disagree. Each returns
// the skip reason, or null when the channel passes.
//
// Email: the account holder's own address (the link saves a payment method on
// THEIR account, so the billing-contact override does not apply), honoring the
// customer-level email opt-out. Fail closed: an unreadable preference is not
// an enabled one (GH Codex #3867 P2) — an opted-out customer must never get
// this optional email because the prefs read blipped. Retryable skip instead.
async function emailPrecheckReason(customer, customerId) {
  if (!isEmailLike(String(customer.email || '').trim())) return 'no_customer_email';
  let prefs;
  try {
    prefs = await db('notification_prefs').where({ customer_id: customerId }).first();
  } catch (err) {
    logger.warn(`[autopay-setup-link] notification_prefs lookup failed for customer ${customerId}: ${err.message}`);
    return 'email_prefs_check_uncertain';
  }
  return prefs?.email_enabled === false ? 'email_opted_out' : null;
}

// SMS: a phone on file, then the third lever, surfaced instead of silently
// blocked in the pipeline (GH Codex #3726 r1 P1): original_message_type
// 'autopay_setup_link' classifies as an Auto Pay customer SMS, which
// sendCustomerMessage refuses unless GATE_AUTOPAY_CUSTOMER_SMS is on.
function smsPrecheckReason(customer) {
  if (!customer.phone) return 'no_customer_phone';
  if (!require('../config/feature-gates').isEnabled('autopayCustomerSms')) return 'autopay_sms_gate_off';
  return null;
}

function setupLinkEmailPayload(customer, secureUrl, expiresAt) {
  return {
    first_name: customer.first_name || 'there',
    secure_link: secureUrl,
    // True for every lane that gets here: billingLaneSupported.
    charge_timing_line: "After each completed service, your payment method is charged that service's amount automatically, and you get a receipt every time.",
    expires_on: expiresAt
      ? new Date(expiresAt).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'America/New_York' })
      : '',
  };
}

// `expectedRecipient` (opt-in; { phoneLast10 } for sms, { email } for email):
// the contact the caller's confirm card showed. The service compares it with
// the customer row IT reads — before anything is minted, and again on a fresh
// read immediately before the provider call — and a difference is
// skip('recipient_changed') with nothing sent. An absent pin changes nothing.
const pinPhone = (value) => String(value || '').replace(/\D/g, '').slice(-10);
const pinEmail = (value) => String(value || '').trim().toLowerCase();
function recipientMatchesPin(expected, delivery, row) {
  if (!expected) return true;
  if (delivery === 'email') return !!row && pinEmail(row.email) === pinEmail(expected.email) && pinEmail(row.email) !== '';
  return !!row && pinPhone(row.phone) === String(expected.phoneLast10 || '') && pinPhone(row.phone).length === 10;
}
// The row to send to, read fresh: null when the pin no longer holds (or the
// read fails, which is not a match). Without a pin it is the row already held.
async function recipientAtSend({ expectedRecipient, delivery, customerId, customer }) {
  if (!expectedRecipient) return customer;
  let fresh = null;
  try {
    fresh = await db('customers').where({ id: customerId }).whereNull('deleted_at').first();
  } catch (err) {
    logger.warn(`[autopay-setup-link] recipient re-read failed for customer ${customerId}: ${err.message}`);
  }
  return recipientMatchesPin(expectedRecipient, delivery, fresh) ? fresh : null;
}

// The pin through the provider request. Both senders' own LOCKED handoffs (the
// ones the annual rate letter's text and email use) hold the customer-comms lock
// (+ the phone lock for a text) and the sender runs its remaining guards (annual
// offer, disclaimed number, window) inside that transaction before the request.
// The customer ROW is read FOR SHARE in the same transaction and held to commit:
// a plain write of customers.phone / email needs the row's FOR NO KEY UPDATE
// lock, so it cannot commit between this re-read and the provider call — it
// waits for the request, or commits first and the re-read vetoes. The re-read
// uses the handoff's own transaction (never a second pool connection). Lock
// order: comms -> phone -> customers row (rows last). Absent pin = no handoff.
// SMS: the sender allows this handoff only for this entry point (narrow clause in
// send-customer-message.js smsHandoffAllowed).
const SMS_PIN_ENTRY_POINT = 'autopay_setup_link_send';
const lockedRow = (trx, customerId) => trx('customers').where({ id: customerId }).whereNull('deleted_at').forShare().first();
function smsLockedPin({ expectedRecipient, customerId, phone }) {
  if (!expectedRecipient) return {};
  const { withSmsConsentLock } = require('../utils/customer-comms-lock');
  return {
    entryPoint: SMS_PIN_ENTRY_POINT,
    withSmsHandoff: (dispatch) => withSmsConsentLock(db, { phone, customerId }, async (trx) => (
      recipientMatchesPin(expectedRecipient, 'sms', await lockedRow(trx, customerId))
        ? dispatch(trx)
        : { ok: false, code: 'RECIPIENT_CHANGED', reason: 'recipient_changed', retryable: false }
    )),
  };
}
// Email: the library's withProviderHandoff (dispatch(trx)). `state.vetoed` tells a
// changed recipient from any other abort before the request.
function emailLockedPin({ expectedRecipient, customerId, to }) {
  const state = { vetoed: false };
  if (!expectedRecipient) return { hook: {}, state };
  const { lockCustomerComms, lockCustomerEmail } = require('../utils/customer-comms-lock');
  return {
    state,
    hook: {
      withProviderHandoff: (dispatch) => db.transaction(async (trx) => {
        await lockCustomerComms(trx, customerId);
        if (!recipientMatchesPin(expectedRecipient, 'email', await lockedRow(trx, customerId))) {
          state.vetoed = true;
          return { ok: false, reason: 'recipient_changed' };
        }
        await lockCustomerEmail(trx, to);
        await dispatch(trx);
        return { ok: true };
      }),
    },
  };
}

// Email delivery: the template library owns the audit row, suppressions, and
// provider retry; an inactive/missing template throws there and is surfaced
// as a dark lever (same shape as the SMS template lever). Never throws.
async function emailSetupLink({ customer, customerId, request, secureUrl, trigger, expectedRecipient }) {
  const precheck = await emailPrecheckReason(customer, customerId);
  if (precheck) return skip(precheck);
  // The provider-boundary pin: the address mailed is the one just re-read.
  const target = await recipientAtSend({ expectedRecipient, delivery: 'email', customerId, customer });
  if (!target) return skip('recipient_changed');
  const to = String(target.email || '').trim();
  const pin = emailLockedPin({ expectedRecipient, customerId, to });

  const EmailTemplateLibrary = require('./email-template-library');
  let result;
  try {
    result = await EmailTemplateLibrary.sendTemplate({
      templateKey: EMAIL_TEMPLATE_KEY,
      to,
      payload: setupLinkEmailPayload(customer, secureUrl, request.expires_at),
      recipientType: 'customer',
      recipientId: customerId,
      // Every office click is a deliberate (re)send — a customer who lost the
      // email gets it again — so the key is per click (UUID, never a clock
      // value two clicks can share), not per row.
      triggerEventId: `autopay_setup_link_email:${request.id}:${trigger}`,
      idempotencyKey: `autopay_setup_link_email:${request.id}:${crypto.randomUUID()}`,
      // Stream / suppression group come from the template row
      // (service_operational — an invitation is operational outreach and
      // must honor that unsubscribe).
      categories: ['autopay_setup_link', 'payment_setup'],
      // Provider rejections echo the recipient address — never log them raw.
      suppressProviderErrorLog: true,
      ...pin.hook,
    });
  } catch (sendErr) {
    if (isTemplateLeverError(sendErr)) return skip('email_template_inactive');
    // Provider errors can echo the recipient address and the body (which
    // carries the bearer URL) — log only the error class/code.
    logger.error(`[autopay-setup-link] email send outcome UNCERTAIN for customer ${customerId}: ${String(sendErr?.code || sendErr?.name || 'error')}`);
    return skip('send_outcome_uncertain');
  }
  // The locked handoff's veto is a definite not-sent, reported as the changed contact.
  if (pin.state.vetoed) return skip('recipient_changed');
  if (!result?.sent) return skip(result?.reason || 'send_blocked');
  return markSent(request, customerId, 'email', trigger);
}

// A stand-in for the bearer URL in the delivery preflight: it renders the
// same template as a real send without minting a row (never a real token).
const PREFLIGHT_LINK_PATH = '/secure/preflight-check';

// The messaging policy's read-only verdict for the setup text: the validators
// sendCustomerMessage runs before it touches a provider (send window,
// suppression / STOP, consent for the card_request purpose, contact
// compliance), on the same input shape, same order, nothing sent or written.
// Returns the skip reason the send result would carry, or null.
async function smsPolicyReason({ customer, customerId, trigger }) {
  const { normalizeRecipient, billingHoldBlock, callbackNumberHoldBlocksSend, CALLBACK_NUMBER_HOLD_BLOCK } = require('./messaging/send-customer-message');
  const { loadContactState, checkConsentForPurpose } = require('./messaging/validators/consent');
  const { loadSuppressionState, checkSuppression } = require('./messaging/validators/suppression');
  const { checkSendWindow } = require('./messaging/validators/send-window');
  const { checkContactCompliance } = require('./messaging/compliance-contact-checks');
  const input = {
    to: normalizeRecipient(customer.phone),
    channel: 'sms',
    audience: 'customer',
    purpose: 'card_request',
    customerId,
    identityTrustLevel: 'phone_matches_customer',
    ...(trigger === 'admin' ? { operatorInitiated: true } : {}),
    metadata: { trigger, original_message_type: TEMPLATE_KEY },
  };
  const policy = require('./messaging/policy').resolvePolicy(input.audience, input.purpose);
  let state = await loadContactState(input);
  state = await loadSuppressionState(input, state);
  // The send fails open on an unreadable suppression read (the sms_enabled
  // gate still stands); a preflight that offers a send must not.
  if (state.lookupFailed || state.suppressionLookupFailed) return 'sms_policy_check_uncertain';
  for (const check of [checkSendWindow, checkSuppression, checkConsentForPurpose, checkContactCompliance]) {
    const verdict = await check(input, policy, state);
    if (verdict.ok) continue;
    const lookupFailed = verdict.code === 'CONSENT_LOOKUP_FAILED' || verdict.code === 'SUPPRESSION_LOOKUP_FAILED';
    return lookupFailed ? 'sms_policy_check_uncertain' : (verdict.reason || 'send_blocked');
  }
  // The send's own holds, by its own predicates (codex P2 #6318 r2): a
  // collections hold on a hold-gated notice, and a callback_number_needed hold
  // on the destination, each stop the text after the link would be minted.
  const held = await billingHoldBlock(input);
  if (held) return held.reason || held.code || 'send_blocked';
  if (await callbackNumberHoldBlocksSend(input)) return CALLBACK_NUMBER_HOLD_BLOCK.reason;
  return null;
}

// The CACHED line type only (phone_line_types) — never the paid Twilio Lookup
// the send's check_line_type makes on a miss. Same gate and same blocked
// reason as that validator; a miss passes (the send would look it up), an
// unreadable cache fails closed here where the send fails open.
async function smsLineTypeReason(phone) {
  if (!require('../config/feature-gates').isEnabled('proactiveLineTypeLookup')) return null;
  const { readCachedLineType, NON_SMS_LINE_TYPES, blockResult } = require('./messaging/validators/line-type');
  const cached = await readCachedLineType(require('./messaging/send-customer-message').normalizeRecipient(phone));
  if (cached.state === 'error') return 'sms_line_type_check_uncertain';
  return cached.state === 'hit' && NON_SMS_LINE_TYPES.has(cached.lineType) ? blockResult(cached.lineType).reason : null;
}

// The rendered text must carry the link (a body saved before the editor's
// required-placeholder rule, or a variant, might not). The SMS renderer sends
// links WITHOUT their https:// (sms-link-policy stripSmsUrlScheme), so the
// link is looked for in that form: it is a substring of the full form too.
const carriesLink = (body, url) => !!body && body.includes(stripSmsUrlScheme(url));

// The skip for a text the pipeline did not report as sent. A send the provider
// may have accepted (deliveryOutcome 'uncertain', or no outcome stated) is
// unknown, not "not sent": the shared reader (classifyDeliveryCertainty, the
// one the IB send tools and the receipt resend use) decides.
const smsNotSentSkip = (result, linkMeta) => skip(
  classifyDeliveryCertainty(result) === 'unknown' ? 'send_outcome_uncertain' : (result?.reason || 'send_blocked'),
  linkMeta,
);

// The editor's required-placeholder list for this text, from its one source.
const requiredTemplateVars = () => require('../routes/admin-sms-templates').REQUIRED_TEMPLATE_PLACEHOLDERS[TEMPLATE_KEY];

// Every body the send could select renders and carries the link: the base row
// and each active variant with weight (read-only: the same getTemplate the
// send calls, template-issue audit off, the variant body handed in as a
// snapshot). A missing, inactive or link-less body is not sendable.
async function smsTemplatesCarryLink(customer) {
  const { getTemplate } = require('../routes/admin-sms-templates');
  const vars = { first_name: customer.first_name || 'there', secure_link: portalUrl(PREFLIGHT_LINK_PATH) };
  const opts = { audit: false, requiredVars: requiredTemplateVars() };
  if (!(await getTemplate(TEMPLATE_KEY, vars, {}, { ...opts, noVariants: true }))) return false;
  const variants = (await require('./sms-template-variants').activeVariants(TEMPLATE_KEY)).filter((v) => Number(v.weight || 0) > 0);
  for (const variant of variants) {
    if (!(await getTemplate(TEMPLATE_KEY, vars, {}, { ...opts, templateBody: variant.body }))) return false;
  }
  return true;
}

async function smsDeliveryPreflight({ customer, customerId, trigger }) {
  const precheck = smsPrecheckReason(customer);
  if (precheck) return { ok: false, reason: precheck };
  if (!(await smsTemplatesCarryLink(customer))) return { ok: false, reason: 'template_inactive' };
  const reason = await smsPolicyReason({ customer, customerId, trigger }) || await smsLineTypeReason(customer.phone);
  return reason ? { ok: false, reason } : { ok: true };
}

async function emailDeliveryPreflight({ customer, customerId }) {
  const precheck = await emailPrecheckReason(customer, customerId);
  if (precheck) return { ok: false, reason: precheck };
  // The template library's own no-send guard chain: template + version active,
  // required variables, and the recipient's email_suppressions on the
  // template's stream. A thrown error is an unreadable check, not a verdict.
  let verdict;
  try {
    verdict = await require('./email-template-library').preflightTemplateSend({
      templateKey: EMAIL_TEMPLATE_KEY,
      to: String(customer.email || '').trim(),
      payload: setupLinkEmailPayload(customer, portalUrl(PREFLIGHT_LINK_PATH), new Date(Date.now() + LINK_TTL_MS)),
    });
  } catch (err) {
    logger.warn(`[autopay-setup-link] email template preflight failed for customer ${customerId}: ${String(err?.code || err?.name || 'error')}`);
    return { ok: false, reason: 'email_template_check_uncertain' };
  }
  if (verdict.ok) return { ok: true };
  return { ok: false, reason: isTemplateLeverError({ code: verdict.code, message: verdict.reason }) ? 'email_template_inactive' : (verdict.reason || 'send_blocked') };
}

/**
 * Read-only: could `delivery` ('sms' | 'email') deliver the setup link right
 * now? Returns { ok: true } or { ok: false, reason }, where `reason` is the
 * skip reason requestAutopaySetupLink returns today for that condition:
 *   sms   no_customer_phone, autopay_sms_gate_off, template_inactive, the
 *         messaging pipeline's own reason (STOP / suppression / consent /
 *         send window / cached landline), sms_policy_check_uncertain,
 *         sms_line_type_check_uncertain
 *   email no_customer_email, email_prefs_check_uncertain, email_opted_out,
 *         email_template_inactive, "Suppressed: ..." (email_suppressions),
 *         email_template_check_uncertain
 * 'inline' (and anything else) always passes — it sends nothing. Never mints
 * a link, sends, writes, or pays for a Twilio Lookup (only the CACHED line
 * type is read), and never throws: an unreadable check fails closed.
 * `customer` is optional (loaded by id when omitted); `trigger` mirrors the
 * request ('admin' = an office click, which the send window exempts).
 */
async function autopayDeliveryPreflight({ customerId, customer = null, delivery = 'inline', trigger = 'admin' } = {}) {
  if (delivery !== 'sms' && delivery !== 'email') return { ok: true };
  try {
    const holder = customer || await db('customers').where({ id: customerId }).first();
    if (!holder || holder.deleted_at) return { ok: false, reason: 'customer_not_found' };
    return delivery === 'sms'
      ? await smsDeliveryPreflight({ customer: holder, customerId, trigger })
      : await emailDeliveryPreflight({ customer: holder, customerId });
  } catch (err) {
    logger.warn(`[autopay-setup-link] ${delivery} delivery preflight failed for customer ${customerId}: ${String(err?.code || err?.name || 'error')}`);
    return { ok: false, reason: `${delivery}_delivery_check_uncertain` };
  }
}

// requestAutopaySetupLink's `requireDeliverable` guard: the skip to return
// before any row is written, or null to carry on (guard off, or inline).
// Also the expectedRecipient pin against the row this call read.
async function undeliverableSkip({ requireDeliverable, expectedRecipient, customerId, customer, delivery, trigger }) {
  if (delivery === 'inline') return null;
  if (requireDeliverable === true) {
    const preflight = await autopayDeliveryPreflight({ customerId, customer, delivery, trigger });
    if (!preflight.ok) return skip(preflight.reason);
  }
  return recipientMatchesPin(expectedRecipient, delivery, customer) ? null : skip('recipient_changed');
}

// The LIVE standalone row — pending OR mid-completion (partial unique index:
// one live standalone row per customer). The mint's dedup and the read-only
// setupLinkReuse below both go through this one query.
const findLiveSetupRequest = (customerId) => db('appointment_card_requests')
  .where({ customer_id: customerId, kind: KIND })
  .whereIn('status', ['pending', 'completing'])
  .first();

// Read-only: what a send would do with the link row, by the mint's own rule.
// The mint REUSES an unexpired live row as it is (its expiry is NOT extended),
// retires an expired one and mints a fresh 30-day row, and never touches a row
// mid-completion. Returns { state: 'new' | 'reuse' | 'completing', expiresAt }
// (expiresAt only for 'reuse').
async function setupLinkReuse(customerId) {
  const existing = await findLiveSetupRequest(customerId);
  if (!existing || (existing.save_only && existing.status === 'pending')) return { state: 'new', expiresAt: null };
  if (existing.status === 'completing') {
    // A live claim holds the row even past its expiry; only a stale one retires.
    const claimAge = existing.updated_at ? Date.now() - new Date(existing.updated_at).getTime() : Infinity;
    return !isExpired(existing) || claimAge <= STALE_CLAIM_MS ? { state: 'completing', expiresAt: null } : { state: 'new', expiresAt: null };
  }
  if (isExpired(existing)) return { state: 'new', expiresAt: null };
  return { state: 'reuse', expiresAt: existing.expires_at ? new Date(existing.expires_at) : null };
}

// Read-only: the consented, chargeable saved card the auto-secure step would
// enroll, or null. An OPT-OUT is sacred: a customer whose latest Auto Pay
// toggle is a disable is never re-enrolled from an old consent by an office
// click — they get a fresh link and a fresh checkbox instead
// (findConsentedChargeableCard already returns null after an opt-out; the
// explicit check here makes the contract visible — pre-push Codex P0). Shared
// by requestAutopaySetupLink and the Intelligence Bar's preview so both read
// the card the same way.
async function findSavedMethodForAutoSecure(customerId) {
  const ConsentService = require('./payment-method-consents');
  const lastToggle = await db('autopay_log')
    .where({ customer_id: customerId })
    .whereIn('event_type', ['autopay_enabled', 'autopay_disabled'])
    .orderBy('created_at', 'desc')
    .first('event_type');
  return lastToggle?.event_type === 'autopay_disabled' ? null : ConsentService.findConsentedChargeableCard(customerId);
}

/**
 * The one entry point (operator surfaces only). Returns
 *   { requested, action: 'link_created' | 'sent' | 'auto_secured' | 'skipped', reason, channel?, secureUrl?, expiresAt? }
 * ('sent' carries channel: 'sms' | 'email'.) Never throws.
 *
 * `requireDeliverable` (default false; only `true` opts in): when true and delivery is 'sms' or
 * 'email', autopayDeliveryPreflight runs after eligibility and the saved-card
 * auto-secure step and BEFORE any link row is inserted, reused or retired; a
 * channel that could not deliver returns skip(reason) with NO secureUrl /
 * expiresAt and nothing written or touched. The default keeps the mint-first
 * order on purpose: the Customers button shows the returned secureUrl on a
 * skipped send so the office can copy the link by hand. A caller that never
 * wants a link without a deliverable channel (an Intelligence Bar confirm
 * card) opts in.
 */
// ── requestAutopaySetupLink, as named steps (the order of effects, top to bottom) ──

// What the locked enrollment's refusal reasons mean as skips — the same skips the
// unlocked eligibility checks would have produced.
const ENROLLMENT_SKIPS = new Map([
  ['customer_deleted', 'customer_not_found'],
  ['autopay_already_active', 'autopay_already_active'],
  ['lane_changed', 'unsupported_billing_lane'],
  ['autopay_paused', 'autopay_paused'],
]);
// An opt-out that won the race, or no readable consent moment: fall through to a
// fresh link (fresh checkbox) rather than refusing.
const ENROLLMENT_FALLS_THROUGH = new Set(['opted_out_after_authorization', 'no_consent_moment']);

// The ORIGINAL consent's moment rides into enrollment (pre-push Codex P0): the
// unlocked opt-out read can race a disable that commits right after it —
// enrollConsentedMethod's in-lock guard then refuses opted_out_after_authorization
// instead of overwriting the opt-out. A valid Date, or null (no readable moment →
// do not auto-enroll blind; mint a link for a fresh checkbox instead).
async function consentMoment(customerId, saved) {
  let authorizedAt = null;
  try {
    const consentRow = await db('payment_method_consents')
      .where({ customer_id: customerId, stripe_payment_method_id: saved.stripe_payment_method_id })
      .orderBy('created_at', 'desc')
      .first('created_at');
    authorizedAt = consentRow?.created_at ? new Date(consentRow.created_at) : null;
  } catch (err) {
    logger.warn(`[autopay-setup-link] consent moment lookup failed for customer ${customerId}: ${err.message}`);
  }
  if (!(authorizedAt instanceof Date) || Number.isNaN(authorizedAt.getTime())) {
    logger.info(`[autopay-setup-link] no consent moment for saved pm ${saved.id} — minting a fresh link instead of auto-enrolling`);
    return null;
  }
  return authorizedAt;
}

// The final result an enrollment outcome stands for, or null to carry on to a link.
function enrollmentResult(enrollment) {
  const reason = enrollment?.reason;
  if (enrollment?.enrolled || reason === 'already_enrolled') return { requested: false, action: 'auto_secured', reason: 'saved_method_satisfied' };
  if (ENROLLMENT_SKIPS.has(reason)) return skip(ENROLLMENT_SKIPS.get(reason));
  if (ENROLLMENT_FALLS_THROUGH.has(reason)) return null;
  return skip(`enrollment_refused:${reason || 'unknown'}`);
}

// Step 2 — the saved card. A consented, chargeable saved card covers the ask:
// enroll it and send nothing (mirrors the visit lane's auto-secure, minus the row:
// there is no visit to mark satisfied). An OPT-OUT is sacred (see
// findSavedMethodForAutoSecure): that customer gets a fresh link and a fresh
// checkbox instead. allowAutoSecure === false: enrolling turns Auto Pay on for the
// account (a billing change) — a caller that must never make it gets a skip, before
// anything is enrolled, minted or sent. Returns a final result, or null (no card, or
// carry on to a link).
async function savedCardStep({ customerId, trigger, allowAutoSecure, visitId }) {
  const saved = await findSavedMethodForAutoSecure(customerId);
  if (!saved) return null;
  if (allowAutoSecure === false) return skip('saved_method_available');
  const authorizedAt = await consentMoment(customerId, saved);
  // Same locked eligibility as capture completion (GH Codex P2): an archive / lane
  // move / pause that commits after the unlocked checks is judged under the
  // customer lock before anything enrolls.
  const enrollment = authorizedAt
    ? await enrollUnderCustomerLock({ customerId, paymentMethodId: saved.id, details: { via: PURPOSE, trigger }, authorizedAt, visitId })
    : { enrolled: false, reason: 'no_consent_moment' };
  return enrollmentResult(enrollment);
}

// An expired live row retires so a fresh link can mint (expiry takes precedence over
// status, GH Codex #3726 r3 P2): a pending one at once; a COMPLETING one only once
// its claim is stale (a live claim's worker may still finish or revert). Returns a
// skip while a live claim holds the row, else null.
async function retireExpiredRow(existing) {
  if (existing.status !== 'completing') {
    await db('appointment_card_requests').where({ id: existing.id, status: 'pending' }).update({ status: 'expired', updated_at: new Date() });
    return null;
  }
  const claimAge = existing.updated_at ? Date.now() - new Date(existing.updated_at).getTime() : Infinity;
  if (claimAge <= STALE_CLAIM_MS) return skip('completion_in_progress');
  await db('appointment_card_requests')
    .where({ id: existing.id, status: 'completing' })
    .where('updated_at', '<', new Date(Date.now() - STALE_CLAIM_MS))
    .update({ status: 'expired', updated_at: new Date() });
  return null;
}

async function insertSetupRequest(customerId, trigger, saveOnly) {
  const token = crypto.randomBytes(16).toString('base64url');
  try {
    const rows = await db('appointment_card_requests')
      .insert({ kind: KIND, customer_id: customerId, status: 'pending', trigger, token, save_only: saveOnly, expires_at: new Date(Date.now() + LINK_TTL_MS) })
      .returning(['id', 'token', 'expires_at', 'save_only']);
    return rows && rows[0];
  } catch (insertErr) {
    // Lost a race to the partial unique — adopt the winner's row.
    const winner = await findLiveSetupRequest(customerId);
    if (!winner) throw insertErr;
    return winner;
  }
}

// Step 4 — mint or reuse the row. Dedup on the LIVE row — pending OR mid-completion
// (partial unique index: one live standalone row per customer; a completing row is a
// claim that can revert to pending, so it is live too). A completing row is never
// retired here unless its claim is stale (the completion tail owns it).
// A live link of the other kind (`save_only`, save-only-card-link.js) is retired like an expired one: the customer's
// billing moved, and that page would say the wrong thing.
// Returns { request, existing } or { final } (a skip to return).
async function mintOrReuseRequest({ customerId, trigger, saveOnly = false, visitId = null }) {
  const existing = await findLiveSetupRequest(customerId);
  let request = existing && !isExpired(existing) && Boolean(existing.save_only) === saveOnly ? existing : null;
  if (existing && !request) {
    const held = await retireExpiredRow(existing);
    if (held) return { final: held };
  }
  if (!request) request = await insertSetupRequest(customerId, trigger, saveOnly);
  // The link asks who pays for the visit it was last opened from, or for the account when it was opened from none. One
  // that holds for a visit's estimate terms keeps that visit.
  if ((request.opened_visit_id || null) !== visitId) {
    await db('appointment_card_requests')
      .where({ id: request.id, status: 'pending', in_person_terms_required: false })
      .update({ opened_visit_id: visitId });
  }
  return { request, existing };
}

// Step 5 — deliver. 'inline' hands the link back; 'email' and 'sms' send it.
function deliverInline({ request, existing, linkMeta }) {
  return { requested: true, action: 'link_created', reason: existing && request.id === existing.id ? 'request_exists' : 'created', ...linkMeta };
}

async function deliverEmail({ customer, customerId, request, secureUrl, trigger, expectedRecipient, linkMeta }) {
  const emailed = await emailSetupLink({ customer, customerId, request, secureUrl, trigger, expectedRecipient });
  return { ...emailed, ...linkMeta };
}

async function deliverSms({ customer, customerId, request, secureUrl, trigger, expectedRecipient, linkMeta }) {
  const smsPrecheck = smsPrecheckReason(customer);
  if (smsPrecheck) return skip(smsPrecheck, linkMeta);
  const { renderTemplate } = require('./appointment-card-request');
  // requiredVars: the template editor's own rule (REQUIRED_TEMPLATE_PLACEHOLDERS) applied to the
  // body the send selects (base or variant), so a row saved before that rule never sends a text
  // without the link; the rendered body must also carry the URL.
  const body = await renderTemplate({ first_name: customer.first_name || 'there', secure_link: secureUrl }, TEMPLATE_KEY, { requiredVars: requiredTemplateVars() });
  if (!carriesLink(body, secureUrl)) return skip('template_inactive', linkMeta);
  // The provider-boundary pin: the number texted is the one just re-read.
  const target = await recipientAtSend({ expectedRecipient, delivery: 'sms', customerId, customer });
  if (!target) return skip('recipient_changed', linkMeta);

  let result;
  try {
    result = await sendCustomerMessage({
      to: target.phone,
      body,
      channel: 'sms',
      audience: 'customer',
      purpose: 'card_request',
      customerId,
      identityTrustLevel: 'phone_matches_customer',
      // Only ever an explicit office click — never automation.
      ...(trigger === 'admin' ? { operatorInitiated: true } : {}),
      metadata: { autopay_setup_request_id: request.id, trigger, original_message_type: TEMPLATE_KEY },
      ...smsLockedPin({ expectedRecipient, customerId, phone: target.phone }),
    });
  } catch (sendErr) {
    // Provider errors can echo the destination number AND the message
    // body (which carries the bearer URL) — log only the error class/code,
    // never the message (pre-push Codex P1).
    logger.error(`[autopay-setup-link] send outcome UNCERTAIN for customer ${customerId}: ${String(sendErr?.code || sendErr?.name || 'error')}`);
    return skip('send_outcome_uncertain', linkMeta);
  }
  if (!result?.sent) return smsNotSentSkip(result, linkMeta);
  const sent = await markSent(request, customerId, 'sms', trigger);
  return { ...sent, ...linkMeta };
}

const DELIVER = { inline: deliverInline, email: deliverEmail, sms: deliverSms };

async function requestAutopaySetupLink({ customerId, delivery = 'inline', trigger = 'admin', requireDeliverable, allowAutoSecure = true, expectedRecipient = null, inPerson = false, visitId = null }) {
  try {
    if (!Object.hasOwn(DELIVER, delivery)) delivery = 'inline';
    // 1. Eligibility.
    const eligibility = await setupLinkIneligibility(customerId, { inPerson, visitId });
    if (eligibility.reason) return skip(eligibility.reason);
    const { customer } = eligibility;
    // 2. The saved card (auto-secure, or the allowAutoSecure:false skip).
    const savedCard = await savedCardStep({ customerId, trigger, allowAutoSecure, visitId });
    if (savedCard) return savedCard;
    // 3. Deliverability gate (requireDeliverable, and expectedRecipient before the mint).
    const undeliverable = await undeliverableSkip({ requireDeliverable, expectedRecipient, customerId, customer, delivery, trigger });
    if (undeliverable) return undeliverable;
    // 4. Mint or reuse the row.
    const minted = await mintOrReuseRequest({ customerId, trigger, visitId });
    if (minted.final) return minted.final;
    const { request, existing } = minted;
    // The bearer link goes out UNSHORTENED (same ruling as the visit lane:
    // the generic shortener is too weak a credential for a payment page).
    const secureUrl = portalUrl(`/secure/${request.token}`);
    const linkMeta = { secureUrl, expiresAt: request.expires_at || null };
    // A row mid-completion is never handed out, texted or stamped (GH Codex
    // #3726 P2, #3812 r4 P2): the customer is finishing right now, its
    // updated_at is the completion lease token — a stamp here would break
    // the worker's guarded final write — and a copied/inserted link would
    // only be refused at send.
    if (request.status === 'completing') return skip('completion_in_progress', linkMeta);
    // 5. Deliver.
    return await DELIVER[delivery]({ customer, customerId, request, existing, secureUrl, trigger, expectedRecipient, linkMeta });
  } catch (err) {
    logger.error(`[autopay-setup-link] request failed for customer ${customerId}: ${err.message}`);
    return skip('request_failed');
  }
}

// Mint (or replay) the capture SetupIntent for a pending standalone row.
// createSetupIntent carries no idempotency key, so an existing confirmable
// intent on the row is replayed instead of minting a new one per page load.
// `database`: the caller's transaction handle when the mint runs under the
// request row lock (replaceAutopaySetupIntent) — every read and the CAS
// must ride that connection (a deadlock behind the held lock otherwise, and
// a second pool connection per request either way).
async function mintOrReplaySetupIntent(request, { database = db, consentTextVersion = null } = {}) {
  // Current policy FIRST (pre-push Codex P1): a replayed intent that still
  // allows bank must not expose the bank tab once the kill switch is off or
  // the customer's ACH state turned unhealthy — the tender-salted
  // idempotency key then mints a card-only generation instead.
  const tender = await resolveTender(request.customer_id, { database });
  const replayed = request.stripe_setup_intent_id ? await replayRowIntent(request, tender) : null;
  return replayed || mintGenerationIntent(request, tender, { database, consentTextVersion });
}

const REPLAYABLE_STATUSES = ['requires_payment_method', 'requires_confirmation', 'requires_action', 'processing', 'succeeded'];

// May the row's existing intent be replayed under the CURRENT tender?
// A bank-capable intent is never replayed once bank is no longer offered
// (a SUCCEEDED bank intent would otherwise be immutable and every refresh
// would loop on bank_not_allowed — GH Codex #3726 r1 P0); the reverse too
// (GH Codex P0): a still-unconfirmed card-only intent minted while bank
// was off must not pin the link to card once bank is eligible. A SUCCEEDED
// card intent is kept — a card is already captured, nothing to widen.
function replayableUnderTender(existing, requestId, tender) {
  if (!intentBelongsToRequest(existing, requestId) || !REPLAYABLE_STATUSES.includes(existing.status)) return false;
  // An intent stamped with an older consent text version (or none — minted
  // before stamps existed) is never replayed (codex #5434 r1 P1, pre-push
  // hook): completion refuses it, so replaying it on every reload would
  // trap a link opened before a copy change. The version-salted generation
  // mint below produces (and repoints the row to) a current-text intent.
  if (!require('./payment-method-consent-text').intentConsentStampIsCurrent(existing)) return false;
  const bankCapable = (existing.payment_method_types || ['card']).includes('us_bank_account');
  if (tender === 'card' && bankCapable) return false;
  if (tender === 'card_or_bank' && !bankCapable && existing.status !== 'succeeded') return false;
  return true;
}

// The tender a SUCCEEDED intent captured (null while unconfirmed or when
// the lookup fails): the capture UI refuses a bank-capable succeeded replay
// without it (GH Codex #3726 P1), so it is resolved here, where the secret
// key can — same contract as the recurring accept mint.
async function capturedMethodTypeOf(setupIntent) {
  if (setupIntent.status !== 'succeeded' || !setupIntent.payment_method) return null;
  const pm = setupIntent.payment_method;
  if (typeof pm === 'object' && pm?.type) return pm.type;
  try {
    return (await require('./stripe').retrievePaymentMethod(typeof pm === 'string' ? pm : pm.id))?.type || null;
  } catch (err) {
    logger.warn(`[autopay-setup-link] captured method type lookup failed for replayed intent ${setupIntent.id}: ${err.message}`);
    return null;
  }
}

// Replay the intent the row points at. A RETIRED capture ("use a different
// payment method") points at its live replacement — replay THAT. Null when
// the row's intent is unusable under the current tender (or unreadable, or
// a broken chain): the caller mints a generation instead.
async function replayRowIntent(request, tender) {
  const StripeService = require('./stripe');
  const readLive = (id) => StripeService.retrieveSetupIntent(id);
  try {
    let existing = await readLive(request.stripe_setup_intent_id);
    if (isRetiredSetupIntent(existing)) {
      existing = await followReplacementChain(existing, readLive, (si) => intentBelongsToRequest(si, request.id));
    }
    if (!existing || !replayableUnderTender(existing, request.id, tender)) return null;
    return {
      clientSecret: existing.client_secret,
      setupIntentId: existing.id,
      paymentMethodTypes: existing.payment_method_types || ['card'],
      capturedMethodType: await capturedMethodTypeOf(existing),
    };
  } catch (err) {
    logger.warn(`[autopay-setup-link] existing SetupIntent replay failed for request ${request.id} — minting fresh: ${err.message}`);
    return null;
  }
}

// A generation mint lost the pointer CAS: re-read the row and, when a
// replacement moved it to a different pending intent that is replayable
// under the current tender, offer THAT; otherwise stale (the loader
// re-reads the row and renders its true state).
async function adoptRepointedIntent(request, tender, { database }) {
  const fresh = await database('appointment_card_requests').where({ id: request.id }).first('status', 'stripe_setup_intent_id');
  if (!fresh || fresh.status !== 'pending' || !fresh.stripe_setup_intent_id || fresh.stripe_setup_intent_id === request.stripe_setup_intent_id) {
    return { stale: true };
  }
  const replayed = await replayRowIntent({ ...request, stripe_setup_intent_id: fresh.stripe_setup_intent_id }, tender);
  return replayed || { stale: true };
}

// Deterministic idempotency per (request, tender, generation) — same
// self-heal as the visit lane: concurrent page loads replay ONE intent
// (pre-push Codex P1), and a canceled or retired replay walks the salt
// forward. Returns the intent, { stale: true } when the row left pending
// under us, or null (Stripe unreadable / every generation terminal).
async function mintGenerationIntent(request, tender, { database, consentTextVersion = null }) {
  const StripeService = require('./stripe');
  // Stamped with the consent text version the requesting tab attested — the
  // public route validated it equals this server's CONSENT_VERSION before
  // the mint (the constant is only the fallback for direct callers); the
  // version salts the key so a page load after a copy change mints fresh
  // under the new text, and the completion tail records a consent only
  // under a current stamp (codex #5434 r1 P1).
  const { CONSENT_VERSION, CONSENT_VERSION_METADATA_KEY } = require('./payment-method-consent-text');
  const stampedVersion = String(consentTextVersion || CONSENT_VERSION);
  for (let generation = 0; generation < MAX_SETUP_INTENT_GENERATIONS; generation += 1) {
    const minted = await StripeService.createSetupIntent(request.customer_id, tender, {
      metadata: { purpose: PURPOSE, request_id: String(request.id), [CONSENT_VERSION_METADATA_KEY]: stampedVersion },
      verificationMethod: 'instant',
      idempotencyKey: `${PURPOSE}_${request.id}_${tender}_${stampedVersion}${generation > 0 ? `_g${generation}` : ''}`,
      database,
    });
    if (minted.status === 'canceled') continue;
    // The deterministic key replays the ORIGINAL create body — a capture
    // retired since then still reads as usable there. Judge it live.
    let live = null;
    try {
      live = await StripeService.retrieveSetupIntent(minted.setupIntentId);
    } catch (err) {
      logger.warn(`[autopay-setup-link] live SetupIntent read failed after mint ${minted.setupIntentId}: ${err.message}`);
      return null;
    }
    if (!live || live.status === 'canceled' || isRetiredSetupIntent(live)) continue;
    if (minted.setupIntentId !== request.stripe_setup_intent_id) {
      // Persist ONLY on a still-pending row whose pointer is the one THIS
      // load observed (GH Codex #3726 P2; #4163 r6 P2): a concurrent
      // tab/webhook may have completed the request against the earlier
      // intent, or a "use a different payment method" replacement may have
      // committed a new pointer while this load waited — overwriting either
      // would tie the row to an intent the customer is not on. A CAS miss
      // means the row moved on: follow the fresh pointer when it is a
      // usable intent of ours, else report stale so the loader re-reads.
      const n = await database('appointment_card_requests')
        .where({ id: request.id, status: 'pending', stripe_setup_intent_id: request.stripe_setup_intent_id || null })
        .update({ stripe_setup_intent_id: minted.setupIntentId, updated_at: new Date() });
      if (n !== 1) return adoptRepointedIntent(request, tender, { database });
    }
    return { ...minted, capturedMethodType: null };
  }
  // Every deterministic generation is terminal at Stripe: this row can never
  // mint a usable intent again, and the partial unique would keep blocking a
  // replacement until expiry (GH Codex P2) — retire it so the office can
  // mint a fresh link.
  logger.error(`[autopay-setup-link] exhausted SetupIntent generations for request ${request.id} — retiring the link`);
  await database('appointment_card_requests')
    .where({ id: request.id, status: 'pending' })
    .update({ status: 'expired', updated_at: new Date() });
  return null;
}
const MAX_SETUP_INTENT_GENERATIONS = 5;

// "Use a different payment method" on the standalone link (same design as
// replaceRecurringCardIntent / replaceSecureCardIntent): the replacement is
// minted FIRST under the CURRENT tender policy (keyed on the retired id),
// then the succeeded intent is stamped retired + `replaced_by` in Stripe,
// all under the request row lock so the completion claim serializes with
// it (the tail re-reads the intent live under its claim). A non-pending row
// — or a link the GET would render closed — retires nothing; an unfinished
// or already-retired intent hands back the ordinary mint.
// Returns { ok, intent, retired } or { ok: false, code }.
// Is this standalone link still OPEN for a capture? The GET's closure
// checks (expiry, archived customer, payer-billed, unsupported billing
// lane, Auto Pay already active elsewhere — which RETIRES the row, as the
// GET does), re-run under the row lock before the replacement changes any
// Stripe state (GH Codex #4163 r1 P0): a stale page must not retire a
// saved intent and be invited to enter a method completion will refuse.
// Returns { ok: true } or { ok: false, code }.
async function standaloneLinkStillOpen(request, { database = db } = {}) {
  if (isExpired(request)) return { ok: false, code: 'request_closed' };
  const customer = await database('customers').where({ id: request.customer_id }).first();
  if (!customer || customer.deleted_at) return { ok: false, code: 'not_found' };
  if (await payerExemption(request.customer_id, { database, visitId: request.opened_visit_id })) return { ok: false, code: 'no_longer_needed' };
  if (!billingLaneSupported(customer)) return { ok: false, code: 'no_longer_needed' };
  const { customerOnAutopay, isPaused } = require('./autopay-eligibility');
  // A PAUSED enrollment is still configured — customerOnAutopay says false,
  // but completion refuses autopay_paused (permanent) — so a paused customer
  // must not have a saved intent retired for a method that cannot enroll
  // (GH Codex #4163 r3 P1). Same guard as setupLinkIneligibility.
  if (customer.autopay_enabled && isPaused(customer)) return { ok: false, code: 'no_longer_needed' };
  // failClosed (GH Codex #4163 r2 P0): by default an unreadable
  // payment_methods state reads as "not on Auto Pay", which here would mint
  // and retire for a customer who may already be enrolled. Let the read
  // failure propagate — the caller answers retryable and retires nothing.
  if (await customerOnAutopay(customer, { failClosed: true, db: database })) {
    await database('appointment_card_requests')
      .where({ id: request.id, status: 'pending' })
      .update({ status: 'expired', completed_at: new Date(), updated_at: new Date() });
    return { ok: false, code: 'no_longer_needed' };
  }
  return { ok: true };
}

async function replaceAutopaySetupIntent({ request, setupIntentId, consentTextVersion = null }) {
  const stampedVersion = String(consentTextVersion || require('./payment-method-consent-text').CONSENT_VERSION);
  if (!request || request.kind !== KIND) return { ok: false, code: 'not_found' };
  if (request.save_only) return { ok: false, code: 'request_closed' };
  if (!setupIntentId) return { ok: false, code: 'intent_mismatch' };
  const StripeService = require('./stripe');
  const readLive = (id) => StripeService.retrieveSetupIntent(id, { expand: ['payment_method'] });
  let current = null;
  try {
    current = await readLive(setupIntentId);
  } catch (err) {
    if (isStripeResourceMissing(err)) return { ok: false, code: 'intent_mismatch' };
    logger.warn(`[autopay-setup-link] replace: live SetupIntent lookup failed: ${err.message}`);
    return { ok: false, code: 'verification_failed' };
  }
  if (!intentBelongsToRequest(current, request.id)) return { ok: false, code: 'intent_mismatch' };
  return db.transaction(async (trx) => {
    const row = await trx('appointment_card_requests').where({ id: request.id }).forUpdate().first('id', 'status', 'stripe_setup_intent_id', 'expires_at');
    if (!row) return { ok: false, code: 'not_found' };
    if (row.status !== 'pending') return { ok: false, code: 'request_closed' };
    let open;
    try {
      open = await standaloneLinkStillOpen({ ...request, ...row }, { database: trx });
    } catch (err) {
      // A lookup failure is retryable — never retire on an unknown answer.
      logger.warn(`[autopay-setup-link] replace: eligibility re-check failed for request ${request.id}: ${err.message}`);
      return { ok: false, code: 'verification_failed' };
    }
    if (!open.ok) return open;
    if (current.status !== 'succeeded' || isRetiredSetupIntent(current)) {
      const intent = await mintOrReplaySetupIntent({ ...request, ...row }, { database: trx, consentTextVersion });
      return intent && !intent.stale ? { ok: true, intent, retired: false } : { ok: false, code: 'mint_failed' };
    }
    let tender = 'card';
    try {
      tender = await resolveTender(request.customer_id, { throwOnError: true, database: trx });
    } catch (err) {
      logger.warn(`[autopay-setup-link] replace: tender resolution failed for request ${request.id}: ${err.message}`);
      return { ok: false, code: 'mint_failed' };
    }
    let replacement = null;
    try {
      const { CONSENT_VERSION_METADATA_KEY } = require('./payment-method-consent-text');
      const minted = await StripeService.createSetupIntent(request.customer_id, tender, {
        metadata: { purpose: PURPOSE, request_id: String(request.id), replaces: String(current.id), [CONSENT_VERSION_METADATA_KEY]: stampedVersion },
        verificationMethod: 'instant',
        idempotencyKey: `${PURPOSE}_${request.id}_${tender}_after_${current.id}_${stampedVersion}`,
        // The Stripe-customer link-up inside rides the held transaction
        // (GH Codex #4163 r5 P1) — no second pool connection under the lock.
        database: trx,
      });
      replacement = minted?.setupIntentId ? await readLive(minted.setupIntentId) : null;
    } catch (err) {
      logger.warn(`[autopay-setup-link] replace: replacement mint failed for ${current.id}: ${err.message}`);
      return { ok: false, code: 'mint_failed' };
    }
    if (!replacement || replacement.status === 'canceled' || isRetiredSetupIntent(replacement)) {
      return { ok: false, code: 'mint_failed' };
    }
    try {
      await StripeService.retireSetupIntent(current.id, { replacedBy: replacement.id });
    } catch (err) {
      logger.warn(`[autopay-setup-link] replace: retire stamp failed for ${current.id}: ${err.message}`);
      return { ok: false, code: 'retire_failed' };
    }
    await trx('appointment_card_requests')
      .where({ id: request.id, status: 'pending' })
      .update({ stripe_setup_intent_id: replacement.id, updated_at: new Date() });
    logger.info(`[autopay-setup-link] retired succeeded SetupIntent ${current.id} for request ${request.id} → replaced by ${replacement.id} (customer chose a different payment method)`);
    return {
      ok: true,
      retired: true,
      intent: {
        clientSecret: replacement.client_secret,
        setupIntentId: replacement.id,
        paymentMethodTypes: replacement.payment_method_types || ['card'],
        // The replacement key is deterministic per retired id: a second
        // concurrent replacement can replay a replacement another tab has
        // already CONFIRMED — carry its captured tender so the UI renders
        // the saved-method panel, not an element on a finished intent
        // (GH Codex #4163 r7 P1).
        capturedMethodType: await capturedMethodTypeOf(replacement),
      },
    };
  });
}

// GET /secure/:token payload for a kind='customer' row. Shares the visit
// lane's state vocabulary (ready / secured / closed) so the page renders
// with the same state machine; `kind` tells it which copy to use.
async function loadAutopaySetupPageData(request, { reloaded = false, consentTextVersion = null } = {}) {
  const customer = request.customer_id
    ? await db('customers').where({ id: request.customer_id }).first()
    : null;
  const base = {
    kind: KIND,
    firstName: customer?.first_name || null,
    serviceType: null,
    dateDisplay: null,
    windowDisplay: null,
    cancelFeeNote: null,
  };
  // Closure checks BEFORE any terminal success (GH Codex #3726 r5 P0): a
  // bearer link closes once its 30 days pass or its customer is gone —
  // deletion is SOFT (deleted_at), so an archived customer counts as gone —
  // even when the capture completed; the contract says the GET becomes closed.
  if (isExpired(request) || !customer || customer.deleted_at) return { state: 'closed', ...base };
  // Payer-billed accounts close too — before terminal success (GH Codex P0):
  // a customer moved to third-party billing after completing must not keep
  // seeing "Auto Pay is set up" for invoices that now route to the payer.
  if (await payerExemption(request.customer_id, { visitId: request.opened_visit_id })) return { state: 'closed', ...base };
  // Only a capture COMPLETED through this link earns the secured copy — and
  // only while the enrollment is still LIVE and chargeable (GH Codex P1: a
  // customer who later disabled/paused Auto Pay or removed the method must
  // not keep reading "paid automatically"); otherwise the stale link is
  // closed. A standalone row never becomes 'satisfied' (external activation
  // retires it), so anything else terminal is closed too.
  if (request.status === 'completed') {
    try {
      const { customerOnAutopay } = require('./autopay-eligibility');
      return { state: (await customerOnAutopay(customer)) ? 'secured' : 'closed', ...base };
    } catch (err) {
      logger.warn(`[autopay-setup-link] live enrollment probe failed for request ${request.id} — closing: ${err.message}`);
      return { state: 'closed', ...base };
    }
  }
  // Mid-completion (page POST or webhook holds the claim): the intent
  // succeeded, but the tail can still revert the row — say "finishing up",
  // never "set up" (pre-push Codex P1). The card form is not re-shown
  // either (a second entry mid-save is the worse failure).
  if (request.status === 'completing') return { state: 'saving', ...base };
  if (request.status !== 'pending') return { state: 'closed', ...base };
  // Lane can change after the link went out (office moved the customer to
  // monthly dues) — the promised cadence would then be false.
  if (!billingLaneSupported(customer)) return { state: 'closed', ...base };
  // Auto Pay turned on elsewhere since the link went out (portal, another
  // link) — heal the row and render secured rather than ask again.
  try {
    const { customerOnAutopay } = require('./autopay-eligibility');
    if (await customerOnAutopay(customer)) {
      // Activated elsewhere → this link is no longer active: RETIRE it
      // (expired) so every later GET stays closed (GH Codex P0: a
      // 'satisfied' heal would revive to secured on refresh), never a
      // setup-success confirmation the link did not earn.
      await db('appointment_card_requests')
        .where({ id: request.id, status: 'pending' })
        .update({ status: 'expired', completed_at: new Date(), updated_at: new Date() });
      return { state: 'closed', ...base };
    }
  } catch (err) {
    logger.warn(`[autopay-setup-link] autopay-active probe failed for request ${request.id} — rendering the form: ${err.message}`);
  }
  let intent = null;
  try {
    intent = await mintOrReplaySetupIntent(request, { consentTextVersion });
  } catch (err) {
    logger.error(`[autopay-setup-link] SetupIntent mint failed for request ${request.id}: ${err.message}`);
  }
  if (!intent) return { state: 'unavailable', ...base };
  if (intent.stale) {
    // The row left 'pending' under us (another tab / the webhook completed
    // it) — render the row's true state, once.
    if (reloaded) return { state: 'unavailable', ...base };
    const fresh = await db('appointment_card_requests').where({ id: request.id }).first();
    return fresh ? loadAutopaySetupPageData(fresh, { reloaded: true, consentTextVersion }) : { state: 'closed', ...base };
  }
  return {
    state: 'ready',
    ...base,
    clientSecret: intent.clientSecret,
    setupIntentId: intent.setupIntentId,
    paymentMethodTypes: intent.paymentMethodTypes,
    capturedMethodType: intent.capturedMethodType || null,
  };
}

function intentBelongsToRequest(setupIntent, requestId) {
  return !!setupIntent
    && setupIntent.metadata?.purpose === PURPOSE
    && String(setupIntent.metadata?.request_id) === String(requestId);
}

function intentMatchesRequest(setupIntent, requestId) {
  return intentBelongsToRequest(setupIntent, requestId)
    && setupIntent.status === 'succeeded'
    && !isRetiredSetupIntent(setupIntent)
    && !!setupIntent.payment_method;
}

async function alertNeedsReview({ customerId, requestId, reason }) {
  try {
    await require('./notification-service').notifyAdmin(
      'billing',
      'Auto Pay setup link — method not enrolled',
      `A customer saved a payment method from their Auto Pay setup link but it could not be enrolled (${reason}) — review their saved methods.`,
      { link: customerId ? `/admin/customers?customerId=${customerId}` : '/admin/dashboard', metadata: { customerId, appointmentCardRequestId: requestId, reason } },
    );
  } catch (e) { logger.warn(`[autopay-setup-link] review alert failed: ${e.message}`); }
}

// Take the row for one completion. { final } = someone else has it or it is done: return that. Otherwise { claimStamp,
// release(fields) }: release writes only while this worker still holds the row and answers how many rows it wrote.
async function claimCompletion(request, setupIntentId) {
  // The claim carries the terms hold: staff marking the link after this request was read lose no terms, the claim does.
  // The claim stamp is this worker's LEASE TOKEN (pre-push Codex P1): every
  // later write by this worker (revert, completed) is guarded on
  // updated_at = claimStamp, so a stale-lease adopter (which stamps its own
  // token) and the original worker can never both own the row — the
  // loser's writes affect 0 rows and report completion_in_progress.
  const claimStamp = new Date();
  let claimed = await db('appointment_card_requests')
    .where({ id: request.id, status: 'pending', in_person_terms_required: !!request.in_person_terms_required })
    .update({ status: 'completing', updated_at: claimStamp });
  if (claimed !== 1) {
    const fresh = await db('appointment_card_requests').where({ id: request.id }).first('id', 'status', 'updated_at', 'stripe_setup_intent_id');
    // The claim was lost to a completion — ack ONLY if it completed with
    // THIS intent (a losing tab's generation is intent_mismatch; GH Codex P1).
    const terminal = fresh ? terminalOutcome(fresh, setupIntentId) : null;
    if (terminal) return { final: terminal };
    if (fresh?.status === 'completing' && fresh.updated_at
      && (Date.now() - new Date(fresh.updated_at).getTime()) > STALE_CLAIM_MS) {
      claimed = await db('appointment_card_requests')
        .where({ id: request.id, status: 'completing' })
        .where('updated_at', '<', new Date(Date.now() - STALE_CLAIM_MS))
        .update({ updated_at: claimStamp });
      if (claimed !== 1) return { final: { ok: false, code: 'completion_in_progress' } };
      logger.warn(`[autopay-setup-link] reclaimed stale completion claim for request ${request.id}`);
    } else {
      return { final: { ok: false, code: 'completion_in_progress' } };
    }
  }
  const release = (fields) => db('appointment_card_requests')
    .where({ id: request.id, status: 'completing', updated_at: claimStamp })
    .update({ ...fields, updated_at: new Date() });
  return { claimStamp, release };
}

// Shared completion tail: claim → save → consent → enroll → completed.
// Same claim mechanics as the visit lane (pending → completing mutex with a
// stale-claim lease; any failure reverts and stays retryable).
async function finishVerifiedCapture({ request, stripePaymentMethod, setupIntentId, latestAttempt = null, authorizedAt = null, ip = null, userAgent = null }) {
  const stripePaymentMethodId = typeof stripePaymentMethod === 'string' ? stripePaymentMethod : stripePaymentMethod?.id;
  // expires_at is the standalone row's liveness contract (pre-push Codex
  // P0): the page stops rendering at expiry, but a direct POST or a late
  // webhook must not enable Auto Pay from a link the customer was told is
  // no longer active. The SetupIntent stays succeeded at Stripe; the office
  // mints a fresh link if the customer still wants Auto Pay.
  if (isExpired(request)) return { ok: false, code: 'no_longer_needed' };
  // Payer re-check at completion distinguishes a CONFIRMED payer (permanent,
  // no_longer_needed) from a transient lookup failure (verification_failed
  // → the webhook retries) — the request-time helper's fail-toward-exempt
  // would otherwise consume the only durable retry (pre-push Codex P1).
  try {
    if (await payerReason(request.customer_id, { visitId: request.opened_visit_id })) return { ok: false, code: 'no_longer_needed' };
  } catch (err) {
    logger.warn(`[autopay-setup-link] payer re-check failed at completion for request ${request.id}: ${err.message}`);
    return { ok: false, code: 'verification_failed' };
  }
  // Billing lane re-check at completion (pre-push Codex P0): the office can
  // move the customer to monthly dues / annual prepay between page load and
  // confirm — enabling per-visit Auto Pay then would authorize a cadence the
  // page no longer describes. Permanent refusal; a lookup failure is
  // retryable.
  try {
    const laneRow = await db('customers').where({ id: request.customer_id }).first('deleted_at', 'billing_mode', 'waveguard_tier', 'monthly_rate');
    // Archived (soft-deleted) BEFORE any save/consent work (GH Codex P0):
    // an ineligible token answers like an unknown one (generic 404).
    if (!laneRow || laneRow.deleted_at) return { ok: false, code: 'not_found' };
    if (!billingLaneSupported(laneRow)) return { ok: false, code: 'no_longer_needed' };
  } catch (err) {
    logger.warn(`[autopay-setup-link] billing-lane re-check failed at completion for request ${request.id}: ${err.message}`);
    return { ok: false, code: 'verification_failed' };
  }
  // Live tender policy at completion (pre-push Codex P0): an intent minted
  // card_or_bank stays confirmable after the customer's ACH state turns
  // unhealthy, and enrollment would then refuse ach_blocked — a PERMANENT
  // policy refusal the webhook must ack, not retry. Judge the captured
  // method's type against the policy now; an unreadable type on a bank
  // capture fails closed.
  let methodType = typeof stripePaymentMethod === 'object' && stripePaymentMethod?.type ? stripePaymentMethod.type : null;
  if (!methodType) {
    try {
      methodType = (await require('./stripe').retrievePaymentMethod(stripePaymentMethodId))?.type || null;
    } catch (err) {
      logger.warn(`[autopay-setup-link] captured method lookup failed for request ${request.id}: ${err.message}`);
      return { ok: false, code: 'verification_failed' };
    }
  }
  // The AUTHORIZATION moment is the CONFIRM: Stripe records it as the
  // SetupIntent's latest SetupAttempt (created at confirmSetup). That is
  // replay-safe (a POST replaying an old succeeded intent keeps the
  // original attempt time) and correct for a re-used PaymentMethod (whose
  // own `created` may be years old — pre-push Codex P1). The caller's
  // timestamp (webhook event time) is only the fallback when the attempt
  // cannot be read; a page POST supplies none (a replay must not mint a
  // fresh authorization time).
  const attemptRef = typeof latestAttempt === 'object' && latestAttempt ? latestAttempt : null;
  let attemptCreated = Number(attemptRef?.created);
  if (!Number.isFinite(attemptCreated) && typeof latestAttempt === 'string' && latestAttempt) {
    // The SDK has no SetupAttempt retrieve — expand it on the intent.
    try {
      const expanded = await require('./stripe').retrieveSetupIntent(setupIntentId, { expand: ['latest_attempt'] });
      attemptCreated = Number(expanded?.latest_attempt?.created);
    } catch (err) {
      logger.warn(`[autopay-setup-link] setup attempt lookup failed for request ${request.id}: ${err.message}`);
    }
  }
  if (Number.isFinite(attemptCreated) && attemptCreated > 0) authorizedAt = new Date(attemptCreated * 1000);
  if (methodType !== 'card') {
    let tender;
    try {
      tender = await resolveTender(request.customer_id, { throwOnError: true });
    } catch (err) {
      // Transient: the webhook rethrows verification_failed so Stripe
      // retries; a permanent refusal below is acked.
      logger.warn(`[autopay-setup-link] ACH-state lookup failed at completion for request ${request.id}: ${err.message}`);
      return { ok: false, code: 'verification_failed' };
    }
    if (tender !== 'card_or_bank') {
      logger.warn(`[autopay-setup-link] bank method refused at completion for request ${request.id} — tender no longer offered`);
      return { ok: false, code: 'bank_not_allowed' };
    }
  }

  const claim = await claimCompletion(request, setupIntentId);
  if (claim.final) return claim.final;
  const { claimStamp } = claim;
  const revertClaim = () => claim.release({ status: 'pending' }).catch((revertErr) => {
    logger.warn(`[autopay-setup-link] claim revert failed for request ${request.id}: ${revertErr.message}`);
  });

  // Re-read the intent LIVE under the claim: replaceAutopaySetupIntent runs
  // under this row's lock and stamps the old intent retired in Stripe; the
  // verify that admitted this call ran BEFORE the claim (the webhook path
  // trusts its event payload), so a retirement that landed in between must
  // not save/enroll the replaced method. Read failure stays retryable.
  {
    let live = null;
    try {
      live = await require('./stripe').retrieveSetupIntent(setupIntentId);
    } catch (err) {
      logger.warn(`[autopay-setup-link] in-claim SetupIntent re-read failed for request ${request.id}: ${err.message}`);
      await revertClaim();
      return { ok: false, code: 'verification_failed' };
    }
    if (!live || isRetiredSetupIntent(live)) {
      logger.info(`[autopay-setup-link] SetupIntent ${setupIntentId} was retired by the customer — not completing request ${request.id} with it`);
      await revertClaim();
      return { ok: false, code: 'intent_mismatch' };
    }
    // The consent text the customer read is the version this intent's mint
    // stamped (codex #5434 r1 P1). A stale or absent stamp — an intent
    // minted for a page that rendered older copy, completed by the browser
    // or by the webhook after a copy change — never saves, records or
    // enrolls: the claim reverts (the row stays pending; a fresh page load
    // mints under the current text) and the office gets one bell per intent.
    if (!(await require('./payment-method-consents').deferredCaptureConsentVersionCurrent(live, { context: 'autopay setup link completion', customerId: request.customer_id }))) {
      await revertClaim();
      return { ok: false, code: 'consent_version_stale' };
    }
  }

  try {
    let saved = await db('payment_methods').where({ stripe_payment_method_id: stripePaymentMethodId }).first();
    if (saved && String(saved.customer_id) !== String(request.customer_id)) {
      logger.warn(`[autopay-setup-link] pm ownership mismatch: pm ${stripePaymentMethodId} belongs to ${saved.customer_id}, request customer ${request.customer_id}`);
      await alertNeedsReview({ customerId: request.customer_id, requestId: request.id, reason: 'pm_ownership_mismatch' });
      // Permanent: the succeeded intent is bound to that method, so a
      // pending row would replay the same mismatch until expiry (GH Codex
      // P2). Retire the link; the office mints a fresh one after review.
      await db('appointment_card_requests')
        .where({ id: request.id, status: 'completing', updated_at: claimStamp })
        .update({ status: 'expired', updated_at: new Date() });
      return { ok: false, code: 'pm_ownership_mismatch' };
    }
    if (!saved) {
      const StripeService = require('./stripe');
      try {
        saved = await StripeService.savePaymentMethod(request.customer_id, stripePaymentMethodId, {
          enableAutopay: false,
          makeDefault: false,
          // A retry after the customer REMOVED the method (row deleted,
          // Stripe detached) must not resurrect it (GH Codex #3726 r3 P1) —
          // the succeeded SetupIntent attached it, so "not attached now"
          // means the customer took it off.
          requireAttached: true,
        });
      } catch (saveErr) {
        if (saveErr.code === 'PM_NOT_ATTACHED') {
          logger.info(`[autopay-setup-link] pm ${stripePaymentMethodId} no longer attached (customer removed it) — retiring request ${request.id}`);
          // The link's intent is spent; a fresh link is the office's call.
          await db('appointment_card_requests')
            .where({ id: request.id, status: 'completing', updated_at: claimStamp })
            .update({ status: 'expired', updated_at: new Date() });
          return { ok: false, code: 'method_removed' };
        }
        throw saveErr;
      }
    }
    const consentMethodType = consentMethodTypeFor(methodType);
    // A pre-existing local row for a Stripe-verified BANK method may carry a
    // null/alias method_type (legacy portal rows) — normalize it to the
    // vocabulary enrollment and charge routing recognize, or the row could
    // bypass the ACH-health guard and later be charged as a card (GH Codex
    // P1). Card rows are left alone.
    if (saved && consentMethodType === 'ach' && !['ach', 'us_bank_account'].includes(saved.method_type)) {
      await db('payment_methods').where({ id: saved.id }).update({ method_type: 'ach', updated_at: new Date() });
      saved = { ...saved, method_type: 'ach' };
    }
    const ConsentService = require('./payment-method-consents');
    // One ledger row per AUTHORIZATION EVENT (GH Codex #3726 r1 P1): a
    // consent recorded for this method before this link was minted (an
    // earlier enrollment the customer may since have opted out of) must not
    // suppress the fresh checkbox authorization; only retries of THIS
    // request (rows at/after the link's mint) dedupe.
    // Keyed on the AUTHORIZATION moment (the SetupIntent's creation) when
    // known — a re-authorization on the same link after an opt-out is a new
    // event with a new intent; the link's mint is only the fallback.
    const since = authorizedAt instanceof Date && !Number.isNaN(authorizedAt.getTime())
      ? authorizedAt
      : (request.created_at ? new Date(request.created_at) : null);
    // Scoped to THIS source (GH Codex #3726 P2): an identical consent the
    // customer gave through the portal meanwhile is its own ledger row and
    // must not stand in for this link's authorization record.
    const alreadyRecorded = await ConsentService.hasConsentSnapshotForVariant(request.customer_id, stripePaymentMethodId, {
      methodType: consentMethodType,
      source: PURPOSE,
      ...(since && !Number.isNaN(since.getTime()) ? { since } : {}),
    });
    if (!alreadyRecorded) {
      // The page rendered the locked consent for the tender the customer
      // picked (card or ACH variant) before confirmSetup — snapshot the
      // variant for the tender Stripe verified, never a legacy row alias.
      await ConsentService.recordConsent({
        customerId: request.customer_id,
        paymentMethodId: saved?.id || null,
        stripePaymentMethodId,
        source: PURPOSE,
        methodType: consentMethodType,
        ip,
        userAgent,
      });
    }
    if (saved?.id) {
      await ConsentService.linkPaymentMethodId(stripePaymentMethodId, saved.id);
    }
    const { enrollConsentedMethod } = require('./autopay-enrollment');
    // Lane re-judged UNDER THE CUSTOMER LOCK the enrollment itself takes
    // (GH Codex #3726 r5 P2): the unlocked pre-check above can go stale
    // between read and enrollment. One transaction: FOR UPDATE on the
    // customer row, lane verdict, then enrollConsentedMethod in savepoint
    // mode on the same handle (its own FOR UPDATE re-locks the row we hold —
    // same transaction, no self-deadlock). Its confirmation email comes back
    // as a closure and fires only after COMMIT (visit-lane pattern).
    const enrollment = await enrollUnderCustomerLock({
      customerId: request.customer_id,
      paymentMethodId: saved?.id,
      details: { via: PURPOSE, setup_intent_id: setupIntentId },
      visitId: request.opened_visit_id,
      // The authorization moment (GH Codex #3726 r3 P1): a retry (stale
      // lease / webhook) after the customer turned Auto Pay OFF must not
      // re-enable it — enrollConsentedMethod refuses
      // opted_out_after_authorization.
      authorizedAt,
    });
    // Policy refusals under the enrollment lock are PERMANENT (GH Codex
    // P2): a payer assignment / lane move / pause / ACH suspension that
    // committed between the unlocked prechecks and the lock cannot be
    // retried into success — retire the link and report the matching
    // permanent code instead of a retry loop with repeated alerts.
    const permanentUnderLock = {
      customer_deleted: 'not_found',
      autopay_already_active: 'no_longer_needed',
      lane_changed: 'no_longer_needed',
      autopay_paused: 'no_longer_needed',
      payer_billed: 'no_longer_needed',
      ach_blocked: 'bank_not_allowed',
    };
    if (!enrollment.enrolled && permanentUnderLock[enrollment.reason]) {
      logger.info(`[autopay-setup-link] ${enrollment.reason} under the lock for customer ${request.customer_id} — retiring request ${request.id}`);
      await db('appointment_card_requests')
        .where({ id: request.id, status: 'completing', updated_at: claimStamp })
        .update({ status: 'expired', updated_at: new Date() });
      return { ok: false, code: permanentUnderLock[enrollment.reason] };
    }
    if (!enrollment.enrolled && enrollment.reason === 'opted_out_after_authorization') {
      // PERMANENT (pre-push Codex P1): the customer turned Auto Pay off
      // after authorizing — no retry can change that, and a retryable
      // outcome would loop the link (page replay / webhook) forever. Retire
      // the link; the office mints a fresh one if the customer changes
      // their mind. The method stays saved (removable in the portal).
      logger.info(`[autopay-setup-link] opt-out after authorization for customer ${request.customer_id} — retiring request ${request.id}`);
      await db('appointment_card_requests')
        .where({ id: request.id, status: 'completing', updated_at: claimStamp })
        .update({ status: 'expired', updated_at: new Date() });
      return { ok: false, code: 'opted_out' };
    }
    if (!enrollment.enrolled && enrollment.reason !== 'already_enrolled') {
      logger.warn(`[autopay-setup-link] enrollment refused (${enrollment.reason}) for customer ${request.customer_id} — completion stays retryable`);
      await alertNeedsReview({ customerId: request.customer_id, requestId: request.id, reason: enrollment.reason });
      await revertClaim();
      return { ok: false, code: 'completion_failed' };
    }
    const finished = await db('appointment_card_requests')
      .where({ id: request.id, status: 'completing', updated_at: claimStamp })
      .update({
        status: 'completed',
        stripe_setup_intent_id: setupIntentId,
        stripe_payment_method_id: stripePaymentMethodId,
        payment_method_id: saved?.id || null,
        completed_at: new Date(),
        updated_at: new Date(),
      });
    if (finished !== 1) {
      // Lost the lease mid-tail (another worker adopted or reverted it).
      // The save/consent/enrollment above are idempotent — the lease owner
      // re-runs them and completes; report retryable, never success.
      logger.warn(`[autopay-setup-link] completion lease lost for request ${request.id} — not marking completed`);
      return { ok: false, code: 'completion_in_progress' };
    }
    logger.info(`[autopay-setup-link] Auto Pay set up for customer ${request.customer_id} (request ${request.id})`);
    return { ok: true };
  } catch (err) {
    logger.error(`[autopay-setup-link] completion failed for request ${request.id}: ${err.message}`);
    await alertNeedsReview({ customerId: request.customer_id, requestId: request.id, reason: err.message });
    await revertClaim();
    return { ok: false, code: 'completion_failed' };
  }
}

// POST /secure/:token/complete for a kind='customer' row — live-verify
// against Stripe (never the client's word), then the tail.
// A terminal row acks ONLY the intent it completed with (GH Codex P1): two
// tabs can hold different intent generations; the loser's method is
// attached at Stripe but never saved/consented/enrolled, so reporting it as
// completed would show a secured page for a method nothing will charge. A
// satisfied row (auto-secured, no intent of its own) acks any POST — the
// link is covered either way.
function terminalOutcome(request, setupIntentId) {
  if (request.status === 'satisfied') return { ok: true, alreadyCompleted: true };
  if (request.status === 'completed') {
    if (setupIntentId && request.stripe_setup_intent_id === setupIntentId) return { ok: true, alreadyCompleted: true };
    return { ok: false, code: 'intent_mismatch' };
  }
  return null;
}

// A link that holds for estimate terms saves nothing until they are recorded. A save-only link saves the card and stops.
async function finishCapture(args) {
  const held = await require('./in-person-handoff').assertTermsRecorded(args.request);
  if (held) return { ok: false, code: held.code };
  return args.request.save_only
    ? require('./save-only-card-link').finishSaveOnlyCapture(args)
    : finishVerifiedCapture(args);
}

// Can the customer still use this link? { ok } or { ok: false, code }.
async function customerLinkStillOpen(request, options) {
  if (!request.save_only) return standaloneLinkStillOpen(request, options);
  const code = await require('./save-only-card-link').refusalBefore(request, options);
  return { ok: !code, code };
}

async function completeAutopaySetupCapture({ request, setupIntentId, ip = null, userAgent = null }) {
  const terminal = terminalOutcome(request, setupIntentId);
  if (terminal) return terminal;
  if (!setupIntentId) return { ok: false, code: 'no_setup_intent' };
  let setupIntent = null;
  try {
    // latest_attempt expanded: its `created` is the confirm moment.
    setupIntent = await require('./stripe').retrieveSetupIntent(setupIntentId, { expand: ['latest_attempt'] });
  } catch (err) {
    logger.warn(`[autopay-setup-link] live SetupIntent verification failed: ${err.message}`);
    return { ok: false, code: 'verification_failed' };
  }
  if (!intentMatchesRequest(setupIntent, request.id)) return { ok: false, code: 'intent_mismatch' };
  return finishCapture({
    request,
    stripePaymentMethod: setupIntent.payment_method,
    setupIntentId: setupIntent.id,
    // The confirm moment comes from the SetupAttempt; no POST-time fallback
    // (a replayed succeeded intent must keep its ORIGINAL authorization).
    latestAttempt: setupIntent.latest_attempt || null,
    ip,
    userAgent,
  });
}

// setup_intent.succeeded backstop (purpose autopay_setup_link): the browser
// never posted /complete. Same claim semantics as the visit lane's webhook
// entry — a fresh completing claim reports retryable, a stale one is adopted.
// eventCreatedAt: the webhook event's timestamp — the closest confirmation
// moment the backstop can know (never SetupIntent.created, the mint).
async function completeAutopaySetupCaptureFromWebhook(setupIntent, { eventCreatedAt = null } = {}) {
  const requestId = setupIntent?.metadata?.request_id;
  if (!requestId) return { ok: false, code: 'no_request_id' };
  const request = await db('appointment_card_requests').where({ id: requestId }).first();
  if (!request || request.kind !== KIND) return { ok: false, code: 'not_found' };
  if (request.status === 'completing'
    && request.updated_at
    && (Date.now() - new Date(request.updated_at).getTime()) <= STALE_CLAIM_MS) {
    return { ok: false, code: 'completion_in_progress' };
  }
  if (request.status !== 'pending' && request.status !== 'completing') {
    // Terminal: ack only the intent the row completed with (a stale
    // generation acks as intent_mismatch — permanent, never enrolled).
    return terminalOutcome(request, setupIntent?.id) || { ok: false, code: 'intent_mismatch' };
  }
  if (!intentMatchesRequest(setupIntent, request.id)) return { ok: false, code: 'intent_mismatch' };
  return finishCapture({
    request,
    stripePaymentMethod: setupIntent.payment_method,
    setupIntentId: setupIntent.id,
    latestAttempt: setupIntent.latest_attempt || null,
    authorizedAt: eventCreatedAt instanceof Date && !Number.isNaN(eventCreatedAt.getTime()) ? eventCreatedAt : null,
  });
}

module.exports = {
  KIND,
  PURPOSE,
  TEMPLATE_KEY,
  EMAIL_TEMPLATE_KEY,
  isAutopaySetupLinkEnabled,
  billingLaneSupported,
  setupLinkIneligibility,
  requestAutopaySetupLink,
  autopayDeliveryPreflight,
  findSavedMethodForAutoSecure,
  setupLinkReuse,
  mintOrReuseRequest,
  claimCompletion,
  customerLinkStillOpen,
  loadAutopaySetupPageData: (request, options = {}) => (request.save_only
    ? require('./save-only-card-link').loadPageData(request, options)
    : loadAutopaySetupPageData(request, options)),
  completeAutopaySetupCapture,
  completeAutopaySetupCaptureFromWebhook,
  replaceAutopaySetupIntent,
  _test: { isExpired, intentMatchesRequest, resolveTender },
};
