const express = require('express');
const Sentry = require('@sentry/node');
const { safeErrorToken } = require('../utils/sentry-scrub');
const { REPLAY_HOLD_CODES, billingDeliveryCategory: resolveBillingDeliveryCategory } = require('../services/messaging/billing-channel-routing');
const router = express.Router();
const Stripe = require('stripe');
const db = require('../models/db');
const logger = require('../services/logger');
const { insertHealthAlert, lockAlertCustomers } = require('../services/health-alert-insert');
const { isBankMethodType } = require('../services/autopay-eligibility');
const stripeConfig = require('../config/stripe-config');
const {
  classifyExistingWebhookEvent,
  invoicePaymentIntentBlocksFallback,
  lateSavedCardPaymentNeedsOrphan,
  savedCardAttemptMatchesPaymentIntent,
  savedCardCreditAdjustment,
  STALE_CLAIM_WINDOW_MS,
} = require('./stripe-webhook-helpers');
const { triggerNotification } = require('../services/notification-triggers');
// Admin bell rows go through NotificationService (not raw inserts) so the
// GATE_ADMIN_BELL_POLICY chokepoint covers them.
const NotificationService = require('../services/notification-service');
const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
const { renderRequiredSmsTemplate } = require('../services/sms-template-renderer');
const { etDateString, addETBusinessDays } = require('../utils/datetime-et');
const {
  assertInvoicePaymentIntentTenderMatches,
  isAchPaymentIntent,
  isTerminalInvoicePaymentIntent,
  nextInvoiceStatusAfterFailedPayment,
} = require('../services/stripe-invoice-state');
const { computeChargeAmount } = require('../services/stripe-pricing');
const { isEnabled } = require('../config/feature-gates');
const { INVOICE_UNCOLLECTIBLE_STATUSES, invoiceAmountDue, invoiceWithdrawnFromCustomer, invoicePrincipalCents } = require('../services/invoice-helpers');
const { publicPortalUrl } = require('../utils/portal-url');
const PaymentLifecycleEmail = require('../services/payment-lifecycle-email');
const ReceiptDeliveryQueue = require('../services/receipt-delivery-queue');
const { ledgerInvoiceId } = require('../services/payment-failed-allocation');
const INVOICE_TERMINAL_PAYMENT_STATUSES = INVOICE_UNCOLLECTIBLE_STATUSES.filter(s => s !== 'processing');
const OBSERVABLE_SETUP_INTENT_BRANCHES = new Set([
  'estimate_card_hold',
  'appointment_card_request',
  'admin_tap_to_pay',
  'autopay_setup_link',
  'estimate_recurring_card',
  'covered_capture',
  'portal_add_method',
  'unknown',
]);
const OBSERVABLE_SETUP_INTENT_RETRY_CLASSES = new Set(['expected_retry', 'unexpected_failure']);
const OBSERVABLE_PAYMENT_INTENT_RETRY_CODES = new Set(['saved_card_attempt_active']);
// An own-charge saved-card claim finishes in seconds (stale promotion is 5 min).
// Events older than 10 min still hitting saved_card_attempt_active escalate back
// to Sentry error severity under a dedicated stuck bucket.
const EXPECTED_RETRY_SENTRY_ESCALATE_MS = 10 * 60 * 1000;
const EXPECTED_RETRY_FUTURE_SKEW_MS = 5 * 60 * 1000;

function safeSetupIntentBranchToken(value) {
  const token = safeErrorToken(value);
  return token && OBSERVABLE_SETUP_INTENT_BRANCHES.has(token) ? token : null;
}

function safeSetupIntentRetryClass(value) {
  const token = safeErrorToken(value);
  return token && OBSERVABLE_SETUP_INTENT_RETRY_CLASSES.has(token) ? token : null;
}

function isYoungExpectedRetryEvent(event, nowMs = Date.now()) {
  const createdSec = Number(event?.created);
  if (!Number.isFinite(createdSec) || createdSec <= 0) return false;
  const ageMs = nowMs - createdSec * 1000;
  return ageMs >= -EXPECTED_RETRY_FUTURE_SKEW_MS && ageMs <= EXPECTED_RETRY_SENTRY_ESCALATE_MS;
}

function activeSavedCardAttemptRetryError(attemptId) {
  const err = new Error(`Saved-card charge attempt ${attemptId} is still active; retry succeeded webhook`);
  err.retryClass = 'expected_retry';
  err.code = 'saved_card_attempt_active';
  return err;
}

function annotateSetupIntentWebhookError(err, { handlerBranch = null, retryClass = null, reasonCode = null } = {}) {
  if (!err || typeof err !== 'object') return err;
  const branchToken = safeSetupIntentBranchToken(handlerBranch);
  if (branchToken) err.handlerBranch = branchToken;
  const retryToken = safeSetupIntentRetryClass(retryClass);
  if (retryToken) err.retryClass = retryToken;
  const reasonToken = safeErrorToken(reasonCode);
  if (reasonToken) err.code = reasonToken;
  return err;
}

function applyPaymentIntentSentryContext(context, event, err, nowMs) {
  const retryClass = safeSetupIntentRetryClass(err.retryClass);
  const reasonCode = safeErrorToken(err.code);
  if (retryClass !== 'expected_retry' || !OBSERVABLE_PAYMENT_INTENT_RETRY_CODES.has(reasonCode)) {
    return context;
  }
  const young = isYoungExpectedRetryEvent(event, nowMs);
  const finalRetryClass = young ? 'expected_retry' : 'stuck_retry';
  const finalReasonCode = young ? reasonCode : 'saved_card_attempt_stuck';
  context.level = young ? 'info' : 'error';
  context.tags.retryClass = finalRetryClass;
  context.extra.retryClass = finalRetryClass;
  context.extra.reasonCode = finalReasonCode;
  context.fingerprint.push(finalRetryClass, finalReasonCode);
  return context;
}

function applySetupIntentSentryContext(context, event, err) {
  const setupIntentPurpose = safeSetupIntentBranchToken(event.data?.object?.metadata?.purpose) || 'unknown';
  const handlerBranch = safeSetupIntentBranchToken(err.handlerBranch) || setupIntentPurpose;
  const retryClass = safeSetupIntentRetryClass(err.retryClass) || 'unexpected_failure';
  const reasonCode = safeErrorToken(err.code) ?? undefined;

  context.tags.setupIntentPurpose = setupIntentPurpose;
  context.tags.handlerBranch = handlerBranch;
  context.tags.retryClass = retryClass;
  context.extra.setupIntentPurpose = setupIntentPurpose;
  context.extra.handlerBranch = handlerBranch;
  context.extra.retryClass = retryClass;
  context.fingerprint.push(setupIntentPurpose, retryClass);
  if (reasonCode) {
    context.extra.reasonCode = reasonCode;
    context.fingerprint.push(reasonCode);
  }
  // Only the benign pre-accept setup race downgrades to info; failed lookups,
  // payer checks, and enrollment failures keep error severity.
  if (retryClass === 'expected_retry' && reasonCode === 'awaiting_accept') {
    context.level = 'info';
  }
  return context;
}

function stripeWebhookSentryContext(event, err, safeName, nowMs = Date.now()) {
  const context = {
    tags: { area: 'stripe-webhook' },
    extra: {
      eventType: event.type,
      eventId: event.id,
      errorName: safeName,
      errorCode: safeErrorToken(err.code) ?? undefined,
    },
    fingerprint: ['stripe-webhook-handler', event.type, safeName],
  };
  if (event.type === 'payment_intent.succeeded') {
    return applyPaymentIntentSentryContext(context, event, err, nowMs);
  }
  if (event.type === 'setup_intent.succeeded') {
    return applySetupIntentSentryContext(context, event, err);
  }
  return context;
}

// Build a "First Last" string from a customer row, falling back to phone
// then a generic 'customer'. Used to fill the body of the bell + push
// notifications fired from the Stripe webhook handlers below — without
// this they'd just say "$X.XX from customer" with no identifier.
function customerLabel(customer) {
  if (!customer) return 'customer';
  const name = [customer.first_name, customer.last_name].filter(Boolean).join(' ').trim();
  return name || customer.phone || 'customer';
}

// Machine-initiated off-session PaymentIntents (Codex P1s on PR #3598):
// the charge fired with no customer at the keyboard — an autopay debit, a
// card/bank-on-file collection (completion + balance sweeps, admin
// card-on-file rails via chargeInvoiceWithSavedCard's 'admin_card_on_file'
// stamp), or a no-show fee — so its payment-lifecycle SMS and receipt stay
// behind the 8AM-8PM send window like every other schedule-driven send,
// riding the requeue/receipt-queue rails. Everything else reaching these
// handlers is the customer's own payment (Pay page, portal,
// estimate/deposit flows), whose notices carry customerInitiated and send
// at any hour (owner ruling 2026-08-29). Failure direction: an unlisted
// future machine flow would text at night, so any new off-session charge
// mint MUST stamp metadata this recognizes (type, source, or purpose).
//
// Explicit `metadata.initiated_by` ('customer' | 'machine') outranks the
// heuristics (Codex round-3 P1s): the shared mints serve both sides —
// chargeInvoiceWithSavedCard's 'admin_card_on_file' stamp also carries a
// customer's accept-time annual-prepay charge (estimate-public), and the
// billing-cron retry ladder re-mints a customer-looking 'one_time' PI for
// a machine-scheduled collection. The mint site knows the provenance and
// stamps it; only unstamped legacy PIs fall through to the heuristics.
const MACHINE_PI_SOURCES = new Set(['admin_card_on_file']);
const MACHINE_PI_PURPOSES = new Set(['appointment_card_no_show_fee', 'card_hold_no_show_fee']);
function isMachineInitiatedPaymentIntent(pi) {
  const initiatedBy = String(pi?.metadata?.initiated_by || '');
  if (initiatedBy === 'customer') return false;
  if (initiatedBy === 'machine') return true;
  if (pi?.metadata?.type === 'monthly_autopay') return true;
  if (MACHINE_PI_SOURCES.has(String(pi?.metadata?.source || ''))) return true;
  return MACHINE_PI_PURPOSES.has(String(pi?.metadata?.purpose || ''));
}

// Async provenance resolver the notice sites use (Codex round-4 P1):
// a retry-ladder PI minted BEFORE the initiated_by stamp deployed carries
// only `type: 'one_time'` and looks customer-initiated to the sync
// heuristics, yet its processing/failure webhook can land after 8 PM.
// The ladder leaves its own fingerprint in the ledger the moment
// charge() returns — the ORIGINAL failed row is superseded by the retry
// row with metadata.superseded_by_retry / retry_payment_id (or the
// fallback-path failure_reason) — so an unstamped, customer-looking PI
// is checked against that linkage before it earns the any-hour send.
// superseded_by_payment_id ALONE is not the signal: ALREADY_COLLECTED
// points a failed row at the customer's own pay-page payment.
// Failure direction: a ledger read error holds the notice for the
// 8AM-8PM window (fail closed) rather than texting at night.
async function isCustomerInitiatedPaymentIntent(pi) {
  if (isMachineInitiatedPaymentIntent(pi)) return false;
  if (String(pi?.metadata?.initiated_by || '') === 'customer') return true;
  if (!pi?.id) return true;
  try {
    const retryRow = await db('payments')
      .where({ stripe_payment_intent_id: pi.id })
      .first('id', 'superseded_by_payment_id');
    if (!retryRow?.id) return true;
    // Reverse linkage (Codex round-5 P1): a DECLINED retry attempt's own
    // row is superseded by the ORIGINAL obligation (billing-cron keeps the
    // original canonical — it carries the ladder), so a delayed
    // payment_failed event finds no superseded original below. A failed
    // row pointing at a different failed row only happens on that path;
    // the customer's own failed pay-page attempts are never superseded
    // by another failed row.
    if (retryRow.superseded_by_payment_id && String(retryRow.superseded_by_payment_id) !== String(retryRow.id)) {
      const original = await db('payments')
        .where({ id: retryRow.superseded_by_payment_id, status: 'failed' })
        .first('id');
      return !original;
    }
    // Forward linkage: the original failed row superseded by this retry
    // row, stamped by the ladder's success path (superseded_by_retry),
    // its metadata-write fallback (failure_reason), or its 3DS branch.
    const supersededOriginal = await db('payments')
      .where({ superseded_by_payment_id: retryRow.id })
      .whereNot({ id: retryRow.id })
      .whereRaw("(metadata->>'superseded_by_retry' = 'true' OR failure_reason LIKE 'Collected by retry payment%' OR failure_reason LIKE 'Customer authentication required (3DS)%')")
      .first('id');
    return !supersededOriginal;
  } catch (err) {
    logger.warn(`[stripe-webhook] PI provenance ledger check failed for ${pi.id} — holding notice behind the send window: ${err.message}`);
    return false;
  }
}

async function sendBillingSms(customer, body, metadata = {}, { customerInitiated = false } = {}) {
  // ach_payment_processing is legacy-only (never routed by channel choice),
  // so it still needs a phone; every other notice may route phone-less.
  if (!customer?.id
    || (!customer.phone && metadata.original_message_type === 'ach_payment_processing')) {
    return { sent: false, blocked: true, code: 'MISSING_CUSTOMER_CONTACT' };
  }
  const eventId = metadata.stripe_event_id || metadata.stripe_setup_intent_id
    || metadata.stripe_payment_intent_id;
  if (eventId && metadata.original_message_type !== 'ach_payment_processing') metadata = { ...metadata, notificationEventKey:
    `payment-problem:stripe:${eventId}:${metadata.original_message_type}:${metadata.recent_failures || 0}` };
  // A phone-less customer can still have explicitly selected Email/App
  // billing delivery (PR #4843's router) — the central router resolves
  // those legs off customerId alone. billingDeliveryCategory rides along so
  // a held phone-less notice's queued row (below) carries the category the
  // scheduler's phone-required gate checks (canReplayBillingWithoutPhone).
  if (!customer.phone) {
    metadata = { ...metadata, billingDeliveryCategory: resolveBillingDeliveryCategory({ metadata }) };
  }
  const result = await sendCustomerMessage({
    to: customer.phone || null,
    body,
    channel: 'sms',
    audience: 'customer',
    purpose: 'payment_failure',
    customerId: customer.id,
    // Only asserted when a phone actually backs it — omitted (rather than
    // stamped false) for a phone-less send so the identity validator falls
    // back to its own customerId-based resolution (resolveTrustLevel,
    // validators/identity.js) instead of this call vouching for a phone
    // match that never happened.
    ...(customer.phone ? { identityTrustLevel: 'phone_matches_customer' } : {}),
    entryPoint: 'stripe_webhook',
    // Explicit customer-provenance marker (see validators/send-window.js):
    // the caller verified this notice follows a payment the customer
    // initiated, so the send window does not hold it.
    ...(customerInitiated ? { customerInitiated: true } : {}),
    metadata,
  });
  // Send-window hold: a Stripe event (ACH failure, requires-action,
  // setup-failure) fires ONCE and is deduped — no morning retry exists, so
  // a held notice must persist its own on the scheduled-SMS rail or the
  // customer permanently misses an actionable billing message.
  // replay_purpose pins the 8 AM dispatch to the same payment_failure
  // policy this immediate send ran under. Reported as { scheduled: true }
  // so callers log deferred, not lost; a failed enqueue falls through and
  // returns the block unchanged (loudly logged).
  if (!result.sent
    && REPLAY_HOLD_CODES.includes(result.code)
    && result.deferred
    && result.nextAllowedAt) {
    try {
      const TWILIO_NUMBERS = require('../config/twilio-numbers');
      // Stable invoice identity for the replay recheck (codex r21): the
      // PaymentIntent is NOT durable linkage — a customer who switches
      // tender overnight repoints the invoice to a NEW card PI, so a
      // PI-keyed lookup at 8 AM finds nothing and the notice would read as
      // "invoice-less" and replay a frozen bank-failure text over a
      // successfully paid invoice. Resolve the invoice ONCE here, while
      // the association is still current, and persist its id.
      let resolvedInvoiceId = metadata.invoice_id || null;
      if (!resolvedInvoiceId && metadata.stripe_payment_intent_id) {
        try {
          const inv = await db('invoices')
            .where({ stripe_payment_intent_id: metadata.stripe_payment_intent_id })
            .first('id');
          resolvedInvoiceId = inv?.id || null;
        } catch (lookupErr) {
          logger.warn(`[stripe-webhook] invoice lookup for held billing SMS failed: ${lookupErr.message} — queueing without stable invoice id`);
        }
      }
      await db('sms_log').insert({
        customer_id: customer.id,
        direction: 'outbound',
        from_phone: TWILIO_NUMBERS.getOutboundNumber(),
        // sms_log.to_phone is NOT NULL; a phone-less hold uses the blank-phone
        // convention (billing-retry-email.js) and replays via replayWithoutPhone.
        to_phone: customer.phone || '',
        message_body: body,
        status: 'scheduled',
        scheduled_for: new Date(result.nextAllowedAt),
        message_type: metadata.original_message_type || 'billing_reminder',
        metadata: JSON.stringify({
          ...metadata,
          customer_initiated: customerInitiated,
          ...(resolvedInvoiceId ? { invoice_id: resolvedInvoiceId } : {}),
          entry_point: 'stripe_webhook_billing_deferred',
          original_block_code: result.code,
          replay_purpose: 'payment_failure',
          refresh_customer_phone: true,
          resolve_from_by_customer: true,
          // Phone-less rows only: the scheduler refuses a row with no
          // resolved phone (canReplayBillingWithoutPhone,
          // server/services/scheduler.js) unless this is stamped AND the
          // registry entry opts in (replayWithoutPhone) — a phone-bearing
          // row never carries this and keeps refreshing/retrying its phone
          // exactly as before.
          ...(!customer.phone ? { requires_registered_dispatch: true } : {}),
        }),
      });
      logger.info(`[stripe-webhook] Billing SMS for customer ${customer.id} held outside the 8AM-8PM ET send window — queued for ${result.nextAllowedAt} (${metadata.original_message_type || 'billing'})`);
      return { ...result, scheduled: true };
    } catch (queueErr) {
      // The queued row is the ONLY durable form of this notice (the Stripe
      // event dedupes once the handler succeeds) — a lost enqueue must
      // fail the handler so Stripe redelivers; the ACH replay path's
      // notice probe then allows the SMS re-attempt without re-counting
      // the failure.
      logger.error(`[stripe-webhook] Held billing SMS requeue FAILED for customer ${customer.id}: ${queueErr.message} — failing the handler so the event redelivers`);
      const err = new Error(`Held billing SMS could not be queued: ${queueErr.message}`);
      err.code = 'BILLING_NOTICE_ENQUEUE_FAILED';
      throw err;
    }
  }
  return result;
}

/**
 * Stripe Webhook Handler
 *
 * CRITICAL: This router must be mounted BEFORE the global express.json() parser.
 * Stripe signature verification requires the raw request body.
 *
 * Example in index.js:
 *   app.use('/api/stripe/webhook', require('./routes/stripe-webhook'));
 *   app.use(express.json()); // <-- after webhook route
 */

// Cached Stripe SDK. Two prior callers (signature verify + card_present
// charge enrichment) constructed `new Stripe(secret)` per request, which
// instantiates a new HTTP agent each time and skipped the apiVersion
// pin — so the webhook's reads were on whatever default version Stripe's
// account was last set to (drift hazard). Match services/stripe.js's
// pinned version exactly so behavior across the two SDK sites is
// identical.
let _stripe;
function getStripe() {
  if (_stripe) return _stripe;
  if (!stripeConfig.secretKey) return null;
  _stripe = new Stripe(stripeConfig.secretKey, { apiVersion: '2024-12-18.acacia' });
  return _stripe;
}

async function paymentDetailsFromIntent(paymentIntent) {
  const details = {
    paymentMethod: paymentIntent.payment_method_types?.[0] || null,
    cardBrand: null,
    cardLastFour: null,
    cardFunding: null,
    isWallet: false,
    receiptUrl: null,
    // `resolved` = the method/funding came from ACTUAL Stripe data (charge or PM),
    // NOT the payment_method_types[0] default. Callers that must distinguish a
    // real card from an ACH (e.g. statement surcharge validation) check this so a
    // transient lookup failure isn't treated as a card.
    resolved: false,
  };
  let resolvedFromStripeDetails = false;

  if (paymentIntent.latest_charge) {
    try {
      const stripe = getStripe();
      if (stripe) {
        const charge = await stripe.charges.retrieve(paymentIntent.latest_charge);
        details.receiptUrl = charge?.receipt_url || null;
        const pmd = charge?.payment_method_details;
        if (pmd?.card) {
          details.paymentMethod = 'card';
          details.cardBrand = pmd.card.brand?.toUpperCase() || null;
          details.cardLastFour = pmd.card.last4 || null;
          details.cardFunding = pmd.card.funding || null;
          details.isWallet = !!pmd.card.wallet;
          resolvedFromStripeDetails = true;
        } else if (pmd?.card_present) {
          // card_present funding is needed so the surcharge-bypass guard can tell
          // a credit Tap-to-Pay charge from debit. Brand/last4 are enriched
          // separately for the payment row; we only need funding here.
          details.paymentMethod = 'card_present';
          details.cardFunding = pmd.card_present.funding || null;
          resolvedFromStripeDetails = true;
        } else if (pmd?.us_bank_account) {
          details.paymentMethod = 'us_bank_account';
          details.cardLastFour = pmd.us_bank_account.last4 || null;
          resolvedFromStripeDetails = true;
        } else if (pmd?.type) {
          details.paymentMethod = pmd.type;
          resolvedFromStripeDetails = true;
        }
      }
    } catch (err) {
      logger.warn(`[stripe-webhook] charge detail lookup failed for PI ${paymentIntent.id}: ${err.message}`);
    }
  }

  details.resolved = resolvedFromStripeDetails;
  if (resolvedFromStripeDetails || !paymentIntent.payment_method) return details;

  try {
    const stripe = getStripe();
    if (!stripe) return details;
    const pm = typeof paymentIntent.payment_method === 'string'
      ? await stripe.paymentMethods.retrieve(paymentIntent.payment_method)
      : paymentIntent.payment_method;
    if (pm?.card) {
      details.paymentMethod = 'card';
      details.cardBrand = pm.card.brand?.toUpperCase() || details.cardBrand;
      details.cardLastFour = pm.card.last4 || details.cardLastFour;
      details.cardFunding = pm.card.funding || details.cardFunding;
      details.isWallet = !!pm.card.wallet || details.isWallet;
      details.resolved = true;
    } else if (pm?.us_bank_account) {
      details.paymentMethod = 'us_bank_account';
      details.cardLastFour = pm.us_bank_account.last4 || details.cardLastFour;
      details.resolved = true;
    } else if (pm?.type) {
      details.paymentMethod = pm.type;
      details.resolved = true;
    }
  } catch (err) {
    logger.warn(`[stripe-webhook] payment method lookup failed for PI ${paymentIntent.id}: ${err.message}`);
  }

  return details;
}

async function findMatchingSavedCardAttempt(
  database,
  invoice,
  paymentIntent,
  { lock = false, allowResolvedSucceeded = false } = {},
) {
  if (!invoice || paymentIntent.metadata?.source !== 'admin_card_on_file') return null;
  let query = database('stripe_invoice_charge_attempts')
    .where({ invoice_id: invoice.id });
  if (paymentIntent.metadata?.saved_card_attempt_id) {
    query = query.where({ id: paymentIntent.metadata.saved_card_attempt_id });
  } else if (paymentIntent.id) {
    query = query.where({ stripe_payment_intent_id: paymentIntent.id });
  } else {
    return null;
  }
  query = query.whereIn(
    'status',
    allowResolvedSucceeded ? ['claimed', 'ambiguous', 'succeeded'] : ['claimed', 'ambiguous'],
  );
  if (!allowResolvedSucceeded) query = query.whereNull('resolved_at');
  if (lock) query = query.forUpdate();
  const candidate = await query.first(
    'id',
    'invoice_id',
    'status',
    'resolved_at',
    'created_at',
    'stripe_payment_method_id',
    'stripe_payment_intent_id',
    'idempotency_key',
    'credit_applied_delta',
    'credit_applied_total',
  );
  return savedCardAttemptMatchesPaymentIntent({
    attempt: candidate,
    invoice,
    paymentIntent,
    allowResolvedSucceeded,
  }) ? candidate : null;
}

async function findInvoiceForPaymentIntent(paymentIntent) {
  const byPaymentIntent = await db('invoices')
    .where({ stripe_payment_intent_id: paymentIntent.id })
    .first();
  const invoiceId = paymentIntent.metadata?.waves_invoice_id || null;
  if (byPaymentIntent) {
    if (invoiceId && String(byPaymentIntent.id) !== String(invoiceId)) {
      logger.warn(
        `[stripe-webhook] PI ${paymentIntent.id} metadata invoice ${invoiceId} conflicts with local invoice ${byPaymentIntent.id}; using local binding`,
      );
    }
    return byPaymentIntent;
  }

  if (invoiceId) {
    const byMetadata = await db('invoices').where({ id: invoiceId }).first();
    if (byMetadata?.stripe_payment_intent_id
      && String(byMetadata.stripe_payment_intent_id) !== String(paymentIntent.id)) {
      const savedCardAttempt = await findMatchingSavedCardAttempt(db, byMetadata, paymentIntent);
      if (savedCardAttempt) return byMetadata;
      logger.warn(
        `[stripe-webhook] PI ${paymentIntent.id} metadata invoice ${invoiceId} is already bound to ${byMetadata.stripe_payment_intent_id}; ignoring metadata fallback`,
      );
      return null;
    }
    if (byMetadata) return byMetadata;
  }
  return null;
}

function centsToDollars(cents) {
  const n = Number(cents || 0);
  return Math.round((n / 100) * 100) / 100;
}

// Ledger row for a one-time card-hold no-show / late-cancel fee. These PIs have
// no invoice (the inline charge only touches estimate_card_holds), so without
// this they'd be charged in Stripe but absent from payments history + revenue/
// tax reports. Idempotent on the PI id; the waves_customer_id is stamped by
// chargeSavedPaymentMethodOffSession.
async function recordCardHoldNoShowFeePayment(paymentIntent) {
  const piId = paymentIntent.id;
  const amount = (paymentIntent.amount_received || paymentIntent.amount || 0) / 100;
  const customerId = paymentIntent.metadata?.waves_customer_id || null;
  if (!customerId) {
    logger.warn(`[stripe-webhook] card-hold no-show fee PI ${piId} missing waves_customer_id — recording orphan`);
    await recordOrphanSucceededPaymentIntent(paymentIntent, amount, 'card_hold_no_show_fee_no_customer');
    return;
  }
  // Settle as a paid fee invoice (refundable + customer receipt + office
  // notify), idempotent on the PI. Throw on failure so Stripe retries — a
  // charged fee must not silently miss the ledger.
  try {
    const CardHolds = require('../services/estimate-card-holds');
    await CardHolds.settleNoShowFee(paymentIntent);
  } catch (err) {
    logger.error(`[stripe-webhook] failed to settle card-hold no-show fee ${piId}: ${err.message}`);
    throw err;
  }
}

// Sibling of recordCardHoldNoShowFeePayment for fees charged by the
// appointment-card-request rail (visits secured via /secure with no
// estimate card hold). Same contract: settle as a paid refundable fee
// invoice, orphan-record when the customer pointer is missing, throw so
// Stripe retries on settlement failure.
async function recordAppointmentCardNoShowFeePayment(paymentIntent) {
  const piId = paymentIntent.id;
  const amount = (paymentIntent.amount_received || paymentIntent.amount || 0) / 100;
  const customerId = paymentIntent.metadata?.waves_customer_id || null;
  if (!customerId) {
    logger.warn(`[stripe-webhook] appointment-card no-show fee PI ${piId} missing waves_customer_id — recording orphan`);
    await recordOrphanSucceededPaymentIntent(paymentIntent, amount, 'appointment_card_no_show_fee_no_customer');
    return;
  }
  try {
    const ApptCardRequests = require('../services/appointment-card-request');
    await ApptCardRequests.settleAppointmentNoShowFee(paymentIntent);
  } catch (err) {
    logger.error(`[stripe-webhook] failed to settle appointment-card no-show fee ${piId}: ${err.message}`);
    throw err;
  }
}

// Resolve the customer whose own money just settled and clear their billing
// pause if one is waiting on exactly that (billing-pause.js owns the rules).
// Skips the non-arrears purposes: a statement is the PAYER's money, an
// estimate deposit and a no-show fee (either rail's) are not balance
// payments. A matched invoice is the customer authority (merges repoint
// invoices while stale PI metadata keeps the merged-away id) — and a
// PAYER-billed invoice yields no candidate at all, without metadata
// fallthrough: the payer's tender proves nothing about the homeowner's dead
// card, which is why they are paused.
async function maybeAutoClearBillingPauseForIntent(paymentIntent, eventCreated) {
  if (paymentIntent?.metadata?.waves_statement_id) return;
  if (paymentIntent?.metadata?.purpose === 'estimate_deposit') return;
  if (paymentIntent?.metadata?.purpose === 'card_hold_no_show_fee') return;
  // Merge-semantic exclusion (PR #3153 × #3157): the appointment-card
  // rail's no-show fee is the same kind of non-arrears money as the
  // card-hold rail's — a punitive fee settling must never re-enable
  // billing for a customer paused on a dead card.
  if (paymentIntent?.metadata?.purpose === 'appointment_card_no_show_fee') return;
  const invoice = await findInvoiceForPaymentIntent(paymentIntent);
  // Require a QUALIFYING LEDGER ROW before clearing — "Stripe says the PI
  // succeeded" is not the same as "we accepted it as settled customer
  // money". Quarantined tender mismatches and orphaned late duplicates
  // never write a customer payments row (they land in their own review
  // tables), and a disputed payment's row has left status='paid' — none of
  // them should re-enable billing. The exclusions mirror billing-cron's
  // pause veto exactly, so both sides of the race read one source of
  // truth. If a quarantine later resolves into a real settlement, THAT
  // write's own processing re-runs this dispatch and clears then.
  const ledgerRow = await db('payments')
    .where({ stripe_payment_intent_id: paymentIntent.id, status: 'paid' })
    .whereNull('statement_id')
    .whereRaw("(payments.metadata->>'purpose') IS DISTINCT FROM 'card_hold_no_show_fee'")
    .whereRaw("(payments.metadata->>'purpose') IS DISTINCT FROM 'appointment_card_no_show_fee'")
    .whereRaw("(payments.metadata->>'payer_id') IS NULL")
    .first('id', 'customer_id');
  if (!ledgerRow) return;
  // OWNERSHIP, in authority order: the matched invoice (payer-billed yields
  // NOTHING — the payer's tender proves nothing about the homeowner's dead
  // card, and no fallthrough: the invoice answers the question); else the
  // LEDGER row's customer_id — customer merges repoint payments rows while
  // PI metadata stays frozen on the merged-away id; immutable metadata only
  // as the last resort.
  const pausedCustomerId = invoice
    ? (invoice.payer_id ? null : invoice.customer_id)
    : (ledgerRow.customer_id || paymentIntent?.metadata?.waves_customer_id || null);
  if (!pausedCustomerId) return;
  const { maybeResumeBillingPauseOnPayment } = require('../services/billing-pause');
  const result = await maybeResumeBillingPauseOnPayment(pausedCustomerId, {
    paymentIntentId: paymentIntent.id,
    source: 'stripe_webhook',
    settledAt: eventCreated ? new Date(eventCreated * 1000) : null,
  });
  // Business no-ops (not paused, manual pause, ordering refusal) end here.
  // An INFRASTRUCTURE failure must not be swallowed: the handler's durable
  // writes are already committed and idempotent, so throwing lets the event
  // 500 and Stripe redeliver — the retry re-runs the clear instead of the
  // pause silently surviving a transient DB error forever.
  if (result?.reason === 'error') {
    throw new Error(`billing-pause auto-clear failed for customer ${pausedCustomerId} (PI ${paymentIntent.id}): ${result.error?.message || 'unknown'}`);
  }
}

// Sentinel: the succeeded-PI fallback transaction quarantined this charge, so
// the rest of the handler (invoice-paid update, settlement effects) is skipped.
const QUARANTINED = Symbol('quarantined');

async function recordOrphanSucceededPaymentIntent(paymentIntent, amount, reason, { database = db } = {}) {
  const latestCharge = paymentIntent.latest_charge;
  const stripeChargeId = typeof latestCharge === 'string'
    ? latestCharge
    : latestCharge?.id || null;

  try {
    // Written through the CALLER'S transaction when it holds one (local audit
    // P1): stripe_orphan_charges.invoice_id is a foreign key, so inserting on
    // the root connection while that same invoice row is held FOR UPDATE here
    // waits on this transaction's own lock and the quarantine can never
    // commit.
    await database('stripe_orphan_charges')
      .insert({
        stripe_payment_intent_id: paymentIntent.id,
        stripe_charge_id: stripeChargeId,
        // Fall back to the terminal PI's metadata keys (invoice_id/customer_id)
        // so a quarantined card-present charge keeps the linkage operators need
        // to reconcile it; online PIs use the waves_-prefixed keys.
        customer_id: paymentIntent.metadata?.waves_customer_id || paymentIntent.metadata?.customer_id || null,
        invoice_id: paymentIntent.metadata?.waves_invoice_id || paymentIntent.metadata?.invoice_id || null,
        amount,
        source: 'invoice_payment_webhook',
        original_db_error: reason.slice(0, 1000),
      })
      .onConflict('stripe_payment_intent_id')
      .ignore();
  } catch (err) {
    logger.error(`[stripe-webhook] Failed to record orphan succeeded PI ${paymentIntent.id}: ${err.message}`);
    throw err;
  }
}

async function resolveOrphanSucceededPaymentIntentIfSettled(paymentIntentId) {
  if (!paymentIntentId) return false;
  const invoice = await db('invoices')
    .where({ stripe_payment_intent_id: paymentIntentId, status: 'paid' })
    .first('id');
  if (!invoice) return false;
  const payment = await db('payments')
    .where({ stripe_payment_intent_id: paymentIntentId, status: 'paid' })
    .first('id');
  if (!payment) return false;
  const resolved = await db('stripe_orphan_charges')
    .where({ stripe_payment_intent_id: paymentIntentId, resolved: false })
    .update({
      resolved: true,
      resolved_at: new Date(),
      resolution_notes: 'Automatically reconciled after the retried succeeded webhook settled this exact PaymentIntent',
    });
  return resolved > 0;
}

// Durable record for a statement PI that collected money but was NOT settled
// (surcharge bypass or stale/orphan PI). customer_health_alerts.customer_id is
// NOT NULL so a statement (no homeowner) alert there silently fails; the orphan-
// charges queue tolerates a null customer and is the operator's manual
// refund/reconcile list. Throws on failure so the webhook retries until durable;
// onConflict-ignore keeps it idempotent on redelivery.
async function recordStatementPaymentIssue(paymentIntent, statementId, reason) {
  const latestCharge = paymentIntent.latest_charge;
  const stripeChargeId = typeof latestCharge === 'string' ? latestCharge : latestCharge?.id || null;
  const amount = (paymentIntent.amount_received || paymentIntent.amount || 0) / 100;
  await db('stripe_orphan_charges')
    .insert({
      stripe_payment_intent_id: paymentIntent.id,
      stripe_charge_id: stripeChargeId,
      customer_id: null,
      invoice_id: null,
      amount,
      source: 'statement_pay_webhook',
      original_db_error: `statement S-${statementId}: ${String(reason).slice(0, 960)}`,
    })
    .onConflict('stripe_payment_intent_id')
    .ignore();
}

// NOTE: customer_health_alerts.alert_type is varchar(30) — keep alertType
// values at 30 chars or fewer. The old '*_webhook'-suffixed names (34 and 40
// chars) overflowed the column and every insert silently failed.
async function alertSurchargeBypass(paymentIntent, invoice, alertType, severity, title, description, metadata = {}) {
  try {
    await insertHealthAlert({
      customer_id: invoice?.customer_id || paymentIntent.metadata?.waves_customer_id || null,
      alert_type: alertType,
      severity,
      title,
      description,
      // customer_health_alerts has trigger_data, not metadata — the old
      // column name made every one of these alerts silently fail.
      trigger_data: JSON.stringify({
        stripe_payment_intent_id: paymentIntent.id,
        invoice_number: invoice?.invoice_number,
        ...metadata,
      }),
    });
  } catch (alertErr) {
    logger.error(`[stripe-webhook] Surcharge alert failed for PI ${paymentIntent.id}: ${alertErr.message}`);
  }
}

async function shouldQuarantineUnfinalizedCardPayment(paymentIntent, details, invoice) {
  const piMeta = paymentIntent.metadata || {};
  if (piMeta.surcharge_policy_version || !paymentIntent.payment_method) return null;

  const recordedSurchargeCents = Math.max(
    Math.round(Number(piMeta.card_surcharge || 0) * 100),
    Number(paymentIntent.amount_details?.surcharge?.amount || 0),
  );
  if (recordedSurchargeCents > 0) return null;

  const methodTypes = paymentIntent.payment_method_types || [];
  const isCard = details.paymentMethod === 'card' || methodTypes.includes('card');
  // Card-present surcharge enforcement is armed only when the feature is live;
  // until then card_present base-only is the intended behavior and must NOT be
  // quarantined. When armed, an un-finalized card_present PI (no
  // surcharge_policy_version) means an old/bypassing client confirmed base-only.
  const isCardPresent =
    (details.paymentMethod === 'card_present' || methodTypes.includes('card_present'))
    && isEnabled('terminalSurcharge');
  if (!isCard && !isCardPresent) return null;
  // The caller skips terminal PIs in its generic quarantine block; this flag
  // lets it quarantine specifically a card_present surcharge bypass.
  const terminalSurchargeBypass = isCardPresent;

  if (details.cardFunding) {
    if (details.cardFunding === 'credit' && !details.isWallet) {
      return {
        reason: `Credit card PI ${paymentIntent.id} succeeded without surcharge finalization`,
        alertType: 'wh_surcharge_under_collection',
        severity: 'high',
        title: `Surcharge under-collection (webhook) — invoice ${invoice?.invoice_number || 'unknown'}`,
        description: `Credit card payment confirmed via webhook without surcharge finalization. PI: ${paymentIntent.id}. Charged base-only and was not settled locally.`,
        metadata: { card_funding: details.cardFunding },
        terminalSurchargeBypass,
      };
    }
    return null;
  }

  const stripe = getStripe();
  if (!stripe) {
    return {
      reason: `Could not verify card funding for unfinalized PI ${paymentIntent.id}: Stripe is not configured`,
      alertType: 'wh_surcharge_unknown_funding',
      severity: 'high',
      title: `Unknown funding on unfinalized card - invoice ${invoice?.invoice_number || 'unknown'}`,
      description: `Card payment succeeded without surcharge finalization and webhook funding verification could not run. PI: ${paymentIntent.id}. Not settled locally until manual review verifies whether surcharge was required.`,
      metadata: { funding_lookup_error: 'stripe_not_configured' },
      terminalSurchargeBypass,
    };
  }

  try {
    const pmId = typeof paymentIntent.payment_method === 'string'
      ? paymentIntent.payment_method
      : paymentIntent.payment_method?.id;
    if (!pmId) return null;

    const pmObj = await stripe.paymentMethods.retrieve(pmId);
    const funding = pmObj.card?.funding || pmObj.card_present?.funding || null;
    const isWallet = !!pmObj.card?.wallet;
    if (funding === 'credit' && !isWallet) {
      return {
        reason: `Credit card PI ${paymentIntent.id} succeeded without surcharge finalization`,
        alertType: 'wh_surcharge_under_collection',
        severity: 'high',
        title: `Surcharge under-collection (webhook) — invoice ${invoice?.invoice_number || 'unknown'}`,
        description: `Credit card payment confirmed via webhook without surcharge finalization. PI: ${paymentIntent.id}. Charged base-only and was not settled locally.`,
        metadata: { card_funding: funding },
        terminalSurchargeBypass,
      };
    }
  } catch (pmErr) {
    logger.error(`[stripe-webhook] Could not verify funding for unfinalized card PI ${paymentIntent.id}: ${pmErr.message}`);
    return {
      reason: `Could not verify card funding for unfinalized PI ${paymentIntent.id}: ${pmErr.message}`,
      alertType: 'wh_surcharge_unknown_funding',
      severity: 'high',
      title: `Unknown funding on unfinalized card - invoice ${invoice?.invoice_number || 'unknown'}`,
      description: `Card payment succeeded without surcharge finalization and funding lookup failed. PI: ${paymentIntent.id}. Not settled locally until manual review verifies whether surcharge was required.`,
      metadata: { funding_lookup_error: pmErr.message },
      terminalSurchargeBypass,
    };
  }

  return null;
}

async function lockPaymentIntentPaymentRow(trx, piId) {
  await trx.raw(
    'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
    ['stripe.pi.payment', String(piId)],
  );
}

// Use express.raw() for Stripe signature verification
router.post(
  '/',
  express.raw({ type: 'application/json' }),
  async (req, res) => {
    const sig = req.headers['stripe-signature'];

    if (!stripeConfig.webhookSecret) {
      logger.error('[stripe-webhook] STRIPE_WEBHOOK_SECRET not set — rejecting webhook');
      return res.status(500).send('Webhook secret not configured');
    }

    if (!sig) {
      logger.warn('[stripe-webhook] Missing stripe-signature header — rejecting');
      return res.status(400).send('Missing stripe-signature header');
    }

    // ── Verify signature ──────────────────────────────────────
    let event;
    try {
      const stripe = getStripe();
      if (!stripe) {
        logger.error('[stripe-webhook] STRIPE_SECRET_KEY not set — cannot verify signature');
        return res.status(500).send('Stripe not configured');
      }
      event = stripe.webhooks.constructEvent(req.body, sig, stripeConfig.webhookSecret);
    } catch (err) {
      logger.error(`[stripe-webhook] Signature verification failed: ${err.message}`);
      return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    // ── Idempotency claim (atomic) ────────────────────────────
    //
    // Two concurrent retries from Stripe (or a manual replay racing a live
    // delivery) used to both pass a SELECT-then-INSERT check and run the
    // event handler twice — duplicating dispute / payout admin
    // notifications, double-attempting save-card persistence, etc. The
    // per-row `processed` flag below filters the trivial case where a
    // retry arrives after we finished, but the SELECT-then-INSERT window
    // before the row exists is what we couldn't cover.
    //
    // Replace with a single atomic claim: INSERT … ON CONFLICT(id) DO
    // NOTHING. If we get a row back, we own this event and proceed.
    // Otherwise another worker has it; check the existing row's processed
    // flag and return 200 (already done) or 503 (still in flight — let
    // Stripe retry once the other worker finishes / fails).
    let claimed = false;
    try {
      const inserted = await db('stripe_webhook_events')
        .insert({
          id: event.id,
          event_type: event.type,
          processed: false,
          payload: JSON.stringify(event.data),
          received_at: new Date().toISOString(),
        })
        .onConflict('id')
        .ignore()
        .returning('id');
      claimed = inserted.length > 0;
    } catch (dbErr) {
      logger.error(`[stripe-webhook] Idempotency claim insert failed: ${dbErr.message}`);
      // Fall through — without a successful claim we can't safely run
      // side effects, but we also can't tell whether a duplicate exists.
      // Return 503 so Stripe retries.
      return res.status(503).json({ error: 'Idempotency claim failed' });
    }

    if (!claimed) {
      const existing = await db('stripe_webhook_events').where({ id: event.id }).first().catch(() => null);
      const classification = classifyExistingWebhookEvent(existing);

      if (classification === 'duplicate') {
        logger.info(`[stripe-webhook] Duplicate event ${event.id} — already processed, skipping`);
        return res.status(200).json({ received: true, duplicate: true });
      }

      if (classification === 'reclaim') {
        // Two re-claim sub-cases handled by one atomic UPDATE:
        //   (a) failed-attempt reclaim — catch block below recorded
        //       `error` and returned 500 so Stripe retries. Without
        //       a way out of the in-flight 503 path, events stay
        //       permanently unapplied after a transient DB blip.
        //   (b) stale-claim reclaim — a worker claimed the row, then
        //       crashed before writing either processed=true or an
        //       error. We use `received_at` as the lease timestamp;
        //       anything older than STALE_CLAIM_WINDOW_MS is assumed
        //       abandoned. Without this, a crash mid-handler stranded
        //       the event forever (Codex P1 #490).
        //
        // The UPDATE's WHERE matches the union of both cases; we also
        // bump received_at to refresh the lease for the new attempt.
        // Two concurrent retries arriving here race for rowcount=1 —
        // only one wins and re-runs the handler.
        const staleCutoff = new Date(Date.now() - STALE_CLAIM_WINDOW_MS).toISOString();
        const reclaimed = await db('stripe_webhook_events')
          .where({ id: event.id, processed: false })
          .where(function () {
            this.whereNotNull('error').orWhere('received_at', '<', staleCutoff);
          })
          .update({ error: null, received_at: new Date().toISOString() });
        if (reclaimed > 0) {
          const reason = existing.error ? `prior error: ${existing.error}` : 'stale claim (worker likely crashed)';
          logger.warn(`[stripe-webhook] Re-claiming event ${event.id} — ${reason}`);
          // Fall through to the handler dispatch — we now own the row.
        } else {
          // Lost the re-claim race to another worker.
          logger.warn(`[stripe-webhook] Event ${event.id} re-claim lost — asking Stripe to retry`);
          return res.status(503).json({ error: 'Event re-claim race lost, retry' });
        }
      } else {
        // True in-flight — another worker holds the row, no failed
        // marker, claim is fresh. Tell Stripe to retry. By the time
        // the retry lands, the other worker will have either committed
        // processed=true (we 200), written `error` (we re-claim), or
        // gone past the stale window (we re-claim).
        logger.warn(`[stripe-webhook] Event ${event.id} in-flight on another worker — asking Stripe to retry`);
        return res.status(503).json({ error: 'Event in-flight, retry' });
      }
    }

    // ── Handle event ──────────────────────────────────────────
    try {
      switch (event.type) {
        case 'payment_intent.succeeded':
          await handlePaymentIntentSucceeded(event.data.object, event.created);
          await require('../services/payment-failed-alert-close').closePaymentFailedAlertsForMonthlyDues({ paymentIntent: event.data.object });
          // Auto-clear a billing pause on the customer's OWN settled money
          // (owner ruling 2026-08-01: billing goes back to normal once they
          // pay). AFTER the handler so every durable ledger write of
          // whichever branch it took (invoice paid, orphan, quarantine) has
          // landed first — clearing before the paid row exists loses the
          // race where billing-cron pauses in between and this event never
          // fires again. The helper never throws, only clears
          // 'autopay_final_failure' pauses, compare-and-swaps so a newer
          // pause is never wiped, and requires the settlement moment.
          await maybeAutoClearBillingPauseForIntent(event.data.object, event.created);
          break;

        case 'payment_intent.processing':
          await handlePaymentIntentProcessing(event.data.object, event.created, event.id);
          break;

        case 'payment_intent.requires_action':
          await handlePaymentIntentRequiresAction(event.data.object, event.id);
          break;

        case 'payment_intent.canceled':
          await handlePaymentIntentCanceled(event.data.object);
          break;

        case 'payment_intent.payment_failed':
          // Pass event.id so the failure-notification dedupe key can use
          // it as the per-attempt identifier when paymentIntent.latest_charge
          // is absent (rare authorize-only fail). Each Stripe event has a
          // distinct id, so this preserves per-attempt dedupe granularity
          // even in the no-charge case.
          await handlePaymentIntentFailed(event.data.object, event.id, event.created);
          break;

        case 'charge.refunded':
          await handleChargeRefunded(event.data.object);
          break;

        case 'refund.failed':
          await handleRefundFailed(event.data.object);
          break;

        case 'refund.updated':
        case 'charge.refund.updated': {
          // Both names fire on refund status/metadata changes (refund.updated
          // is the modern event, charge.refund.updated the legacy alias); the
          // money-relevant transition is a post-creation bounce. Everything
          // else is noise — charge.refunded already recorded the creation.
          const refundObj = event.data.object;
          if (['failed', 'canceled'].includes(refundObj?.status)) {
            await handleRefundFailed(refundObj);
          } else {
            logger.info(`[stripe-webhook] refund ${refundObj?.id || '(unknown)'} updated → ${refundObj?.status} (no action)`);
          }
          break;
        }

        case 'charge.dispute.created':
          await withDisputeRenewalGate(event.data.object, () => handleDisputeCreated(event.data.object));
          break;

        case 'charge.dispute.closed':
          await withDisputeRenewalGate(event.data.object, () => handleDisputeClosed(event.data.object));
          break;

        case 'charge.dispute.funds_withdrawn':
        case 'charge.dispute.funds_reinstated':
          await handleDisputeFunds(event.data.object, event.type);
          break;

        case 'mandate.updated':
          await handleMandateUpdated(event.data.object);
          break;

        case 'payment_method.detached':
          await handlePaymentMethodDetached(event.data.object);
          break;

        case 'payment_method.automatically_updated':
          await handlePaymentMethodAutomaticallyUpdated(event.data.object);
          break;

        case 'setup_intent.succeeded':
          // The event's timestamp is the closest thing to the confirmation
          // moment the backstop can know (SetupIntent.created is the mint).
          await handleSetupIntentSucceeded(event.data.object, {
            eventCreatedAt: Number.isFinite(Number(event.created)) && Number(event.created) > 0 ? new Date(Number(event.created) * 1000) : null,
          });
          break;

        case 'setup_intent.setup_failed':
          await handleSetupIntentFailed(event.data.object, event.id);
          break;

        case 'payout.paid':
        case 'payout.failed':
        case 'payout.created':
          await handlePayoutEvent(event.data.object, event.type);
          break;

        default:
          logger.info(`[stripe-webhook] Unhandled event type: ${event.type}`);
      }

      // Mark as processed
      await db('stripe_webhook_events')
        .where({ id: event.id })
        .update({ processed: true, processed_at: new Date().toISOString() });

    } catch (err) {
      logger.error(`[stripe-webhook] Handler error for ${event.type}: ${err.message}`, { stack: err.stack });

      // Winston is console-only (Railway's rotating logs) and the ledger's
      // error column is purged at 90 days — Sentry is the only durable,
      // operator-visible record of a handler failure. No part of the
      // original message or stack goes to Sentry: Knex prefixes the failing
      // SQL onto err.message and provider errors echo request payloads, and
      // no scrub regex can recognize every PII form (an unquoted customer
      // name or street address passes any allowlist of patterns — AGENTS.md
      // PII rule). Capture FIXED generic text plus safe identifiers only
      // (event id/type and error name/code are not PII; the payload is
      // never attached); an explicit fingerprint keeps grouping stable
      // without a stack. err.name/err.code are only forwarded when they
      // pass the strict single-token allowlist (safeErrorToken) — length
      // alone is not PII-safety, arbitrary prose in either field is
      // DROPPED. The full message/stack stay in the ledger error column
      // (90d) and the Railway console log above. Signature failures above
      // are deliberately NOT captured (public endpoint — attack-surface
      // noise, not app failure).
      const safeName = safeErrorToken(err.name) || 'Error';
      const syntheticErr = new Error(`stripe-webhook handler failure (${event.type})`);
      syntheticErr.name = safeName;
      // A synthetic stack would point at THIS catch block for every
      // failure — misleading noise, so send none.
      syntheticErr.stack = `${safeName}: ${syntheticErr.message}`;
      Sentry.captureException(syntheticErr, stripeWebhookSentryContext(event, err, safeName));

      // Record error and return 500 so Stripe retries (handlers are idempotent)
      await db('stripe_webhook_events')
        .where({ id: event.id })
        .update({ error: err.message })
        .catch(dbErr => logger.error(`[stripe-webhook] Failed to record error: ${dbErr.message}`));

      return res.status(500).json({ error: 'Handler failed, Stripe will retry' });
    }

    return res.status(200).json({ received: true });
  }
);

// ═══════════════════════════════════════════════════════════════
// EVENT HANDLERS
// ═══════════════════════════════════════════════════════════════

/**
 * payment_intent.succeeded — Update payment/invoice to paid
 */
async function runStatementSettleTransaction({ Settle, paymentIntent, statementId, piId, settleOpts }) {
  let settledPacketInvoiceIds = [];
  try {
    const settledNow = await db.transaction(async (trx) => {
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', ['payer.statement.money', String(statementId)]);
      const stmt = await trx('payer_statements').where({ id: statementId }).forUpdate().first();
      if (!stmt) { logger.warn(`[stripe-webhook] statement ${statementId} not found for PI ${piId}`); return false; }

      if (String(stmt.stripe_payment_intent_id || '') !== String(piId)) {
        await recordStatementPaymentIssue(paymentIntent, statementId, `orphan/stale success: PI ${piId}, active ${stmt.stripe_payment_intent_id || 'none'} (status ${stmt.status}) — manual refund/review`);
        logger.warn(`[stripe-webhook] statement S-${statementId} non-active-PI success ${piId} (active ${stmt.stripe_payment_intent_id || 'none'})`);
        return false;
      }
      if (stmt.status === 'paid') {
        settledPacketInvoiceIds = await trx('invoices')
          .where({ payer_statement_id: statementId })
          .whereNotNull('visit_completion_packet_id')
          .whereNot({ status: 'void' })
          .pluck('id');
        return true;
      }
      if (settleOpts.methodType !== 'us_bank_account' && !settleOpts.funding) {
        await recordStatementPaymentIssue(paymentIntent, statementId, `unverified card funding (lookup failed) for PI ${piId} — surcharge can't be validated, manual review`);
        logger.warn(`[stripe-webhook] statement S-${statementId} PI ${piId} unverified card funding — not settling`);
        return false;
      }
      const base = parseFloat(stmt.total);
      const { baseCents, surchargeCents, totalCents: expectedTotalCents, rateBps, policyVersion } =
        settleOpts.computeChargeAmount(base, settleOpts.methodType, { funding: settleOpts.funding });
      if (Math.abs(settleOpts.actualTotalCents - expectedTotalCents) > 1) {
        await recordStatementPaymentIssue(paymentIntent, statementId, `surcharge mismatch: charged ${settleOpts.actualTotalCents}c, expected ${expectedTotalCents}c for ${settleOpts.methodType}/${settleOpts.funding || 'n/a'} — manual review`);
        logger.warn(`[stripe-webhook] statement S-${statementId} PI ${piId} surcharge mismatch (charged ${settleOpts.actualTotalCents}c, expected ${expectedTotalCents}c) — not settling`);
        return false;
      }
      const settleResult = await Settle.settleStatementPaid(statementId, {
        ...settleOpts.baseSettlement,
        stripeChargeId: paymentIntent.latest_charge || null,
        settledAt: settleOpts.eventCreated ? new Date(settleOpts.eventCreated * 1000) : null,
        amountCents: settleOpts.actualTotalCents,
        baseAmountCents: baseCents,
        surchargeAmountCents: surchargeCents,
        surchargeRateBps: rateBps,
        surchargePolicyVersion: policyVersion,
      }, { database: trx });
      settledPacketInvoiceIds = settleResult?.packetInvoiceIds || [];
      return true;
    });
    return { settledNow, settledPacketInvoiceIds };
  } catch (err) {
    if (!err?.statementChildBlocked) throw err;
    await recordStatementPaymentIssue(paymentIntent, statementId, err.message);
    logger.warn(`[stripe-webhook] statement S-${statementId} PI ${piId} blocked child prevented settlement — rolled back and quarantined: ${err.message}`);
    return { settledNow: false, settledPacketInvoiceIds: [] };
  }
}

// P3 — payer statement PaymentIntents (metadata.waves_statement_id) settle the
// CONSOLIDATED statement, never an individual invoice. Isolated from the invoice
// PI lifecycle so legacy invoice_id intents are unchanged. Idempotent: succeeded
// on an already-paid statement is a no-op; processing/revert are conditional on
// the statement's ACTIVE PI, so a stale/replaced PI's events match nothing. NOT
// feature-gated — a confirmed money event must settle regardless of the flag.
async function handleStatementPaymentIntentSucceeded(Settle, paymentIntent, statementId, piId, eventCreated) {
  const { computeChargeAmount } = require('../services/stripe-pricing');
  const details = await paymentDetailsFromIntent(paymentIntent);
  if (!details.resolved) {
    throw new Error(`statement S-${statementId} PI ${piId}: payment method/funding unresolved (transient lookup) — retrying`);
  }
  const methodType = details.paymentMethod || 'card';
  const funding = details.cardFunding || null;
  const paymentMethod = methodType === 'us_bank_account' ? 'ach' : 'card';
  const actualTotalCents = paymentIntent.amount_received || paymentIntent.amount || 0;

  const { settledNow, settledPacketInvoiceIds } = await runStatementSettleTransaction({
    Settle,
    paymentIntent,
    statementId,
    piId,
    settleOpts: {
      computeChargeAmount,
      methodType,
      funding,
      actualTotalCents,
      eventCreated,
      baseSettlement: {
        paymentMethod,
        processor: 'stripe',
        stripePaymentIntentId: piId,
        cardFunding: funding,
        source: 'stripe_webhook',
      },
    },
  });
  if (settledNow) {
    logger.info(`[stripe-webhook] statement S-${statementId} settled paid via PI ${piId}`);
    await require('../services/invoice-issued-closeout').closeOutVisitsForStatement(statementId, { trigger: 'paid' });
    const unrecorded = await Settle.enrollSettledPacketReviews(settledPacketInvoiceIds, { source: 'payer_statement_webhook' });
    await require('../services/payer-statement-followups').stopOnStatementSettled(statementId)
      .catch((e) => logger.warn(`[payer-statement-followups] stopOnStatementSettled failed: ${e.message}`));
    if (unrecorded.length) {
      throw new Error(`statement S-${statementId} settled but ${unrecorded.length} packet review enrollment(s) are unrecorded — retrying on redelivery`);
    }
  }
}

async function handleStatementPaymentIntentProcessing(Settle, statementId, piId) {
  const stripeClient = getStripe();
  let current = null;
  if (stripeClient) {
    try { current = await stripeClient.paymentIntents.retrieve(piId); }
    catch (e) { logger.warn(`[stripe-webhook] could not re-read statement PI ${piId} on processing: ${e.message}`); }
  }
  if (current && current.status !== 'processing') {
    logger.warn(`[stripe-webhook] stale processing event for statement S-${statementId} PI ${piId} (now ${current.status}) — skipping`);
    return;
  }
  const moved = await Settle.markStatementProcessing(statementId, piId);
  if (moved) logger.info(`[stripe-webhook] statement S-${statementId} → processing (ACH in flight) via PI ${piId}`);
}

async function handleStatementPaymentIntentFailedOrCanceled(Settle, paymentIntent, eventType, statementId, piId) {
  const reverted = await db.transaction((trx) => Settle.revertStatementProcessing(statementId, piId, { database: trx }));
  if (eventType !== 'failed' || !reverted) return;
  const reasonMsg = paymentIntent.last_payment_error?.message || 'bank/card declined';
  try {
    await NotificationService.notifyAdmin(
      'payment',
      `Statement payment failed: S-${statementId}`,
      `PI ${piId} failed after confirmation — ${reasonMsg}. Statement reopened for collection.`,
      { icon: '⚠️', link: '/admin/payers', bell: true },
    );
  } catch (e) { logger.error(`[stripe-webhook] statement S-${statementId} failure notification insert failed: ${e.message}`); }
  logger.warn(`[stripe-webhook] statement S-${statementId} payment FAILED after confirmation via PI ${piId} (${reasonMsg}) — reverted to payable`);
}

async function handleStatementPaymentIntentEvent(paymentIntent, eventType, eventCreated = null) {
  const statementId = Number(paymentIntent.metadata?.waves_statement_id);
  if (!Number.isInteger(statementId) || statementId <= 0) return;
  const piId = paymentIntent.id;
  const Settle = require('../services/payer-statement-settle');

  if (eventType === 'succeeded') {
    await handleStatementPaymentIntentSucceeded(Settle, paymentIntent, statementId, piId, eventCreated);
  } else if (eventType === 'processing') {
    await handleStatementPaymentIntentProcessing(Settle, statementId, piId);
  } else if (eventType === 'failed' || eventType === 'canceled') {
    await handleStatementPaymentIntentFailedOrCanceled(Settle, paymentIntent, eventType, statementId, piId);
  }
}

// `eventCreated` is the Stripe event's unix-seconds timestamp — when Stripe
// emitted payment_intent.succeeded, i.e. the settlement moment. Threaded
// through so the ACH settlement-date restamp below can't drift onto the
// webhook DELIVERY day when a retry crosses a month/year boundary (mirrors
// handlePaymentIntentProcessing's initiatedAt).
/**
 * Combined full-balance PI (payIncludeBalance) — settle every allocated
 * invoice through the shared idempotent settle. Guards mirror the
 * single-invoice path where they still apply at the combined shape:
 * surcharge-bypass quarantine, per-invoice saved-card fences, tender match
 * against the ALLOCATION total (the PI's own pricing snapshot), and an
 * allocation-vs-captured cents check inside the settle itself. Any refusal
 * records the orphan so captured money is never silently unaccounted.
 */
/**
 * Best-effort post-commit setup-fee alert reconciliation for one or more
 * invoices whose settlement, refund, or dispute state just changed (B-43).
 * Accepts invoice rows or invoice IDs; never throws into webhook settlement.
 */
async function reconcileSetupFeeAlertsForInvoices(invoicesOrIds) {
  const seen = new Set();
  const { reconcileSetupFeeAlertForInvoice } = require('../services/setup-fee-alert-reconcile');
  for (const item of invoicesOrIds || []) {
    const isObj = Boolean(item && typeof item === 'object');
    const id = isObj ? item.id : item;
    if (!id || seen.has(String(id))) continue;
    seen.add(String(id));
    try {
      const row = isObj && 'notes' in item
        ? item
        : await db('invoices')
          .where({ id })
          .first('id', 'customer_id', 'notes', 'scheduled_service_id', 'service_record_id');
      if (row) await reconcileSetupFeeAlertForInvoice(row);
    } catch (err) {
      logger.warn(`[stripe-webhook] setup-fee alert reconcile failed for invoice ${id}: ${err.message}`);
    }
  }
}

/**
 * Resolve the invoice, invoice id, and payer-ownership status backing an ACH
 * PaymentIntent, even after saved-card failure resolution cleared
 * invoices.stripe_payment_intent_id (B-07). Shared by handleAchFailure and
 * resetAchFailureStateForSucceededIntent.
 *
 * Fail closed on payer verification: honors payment.payer_id /
 * metadata.payer_id directly, and returns `skipHomeownerAchReason` whenever a
 * payer owns the debit, an invoice lookup fails, or a known invoice id cannot
 * be loaded — so callers never mutate homeowner ACH state or message a
 * homeowner for a debit whose payer cannot be verified.
 */
async function loadAchInvoiceRow(paymentIntent, ledgerId) {
  const byPi = await db('invoices').where({ stripe_payment_intent_id: paymentIntent.id }).first()
    || await findInvoiceForPaymentIntent(paymentIntent);
  if (byPi || !ledgerId) return byPi || null;
  return db('invoices').where({ id: ledgerId }).first();
}

async function resolveAchInvoice(paymentIntent, payment, preResolvedInvoice, opts) {
  const ledgerId = ledgerInvoiceId(payment);
  const directPayerId = payment.payer_id || parsePaymentMeta(payment).payer_id;
  let invoice = preResolvedInvoice || null;
  let lookupFailed = false;
  if (!invoice && !directPayerId) {
    try {
      invoice = await loadAchInvoiceRow(paymentIntent, ledgerId);
    } catch (err) {
      if (opts && opts.propagateLookupErrors) {
        logger.error(`[stripe-webhook] ACH invoice lookup failed for PI ${paymentIntent.id} — retrying event: ${err.message}`);
        throw err;
      }
      lookupFailed = true;
      logger.warn(`[stripe-webhook] ACH invoice lookup failed for PI ${paymentIntent.id}: ${err.message}`);
    }
  }
  const knownInvoiceId = ledgerId || (paymentIntent.metadata && paymentIntent.metadata.waves_invoice_id);
  const invoiceId = (invoice ? invoice.id : knownInvoiceId) || null;
  const payerId = directPayerId || (invoice && invoice.payer_id);
  const skipHomeownerAchReason = payerId
    ? `payer-billed (${payerId})`
    : ((lookupFailed || (knownInvoiceId && !invoice)) ? `invoice ${invoiceId} unverifiable` : null);
  return { invoice, invoiceId, payerId: payerId || null, skipHomeownerAchReason };
}

function settledMetaFromCharge(charge) {
  const settledSec = Number(charge?.balance_transaction?.created || charge?.created || 0);
  if (!(settledSec > 0)) return { settledEventAtIso: null, settledPaymentDate: null };
  const settledDate = new Date(settledSec * 1000);
  return { settledEventAtIso: settledDate.toISOString(), settledPaymentDate: etDateString(settledDate) };
}

/**
 * Shared live-PI unwind classifier for bounced refunds on ACH rows that were
 * still `processing` (unsettled) when refunded. Used by both combined and
 * single-invoice refund.failed unwind paths so a bounced refund never marks
 * an unsettled or failed ACH debit as `paid`.
 */
async function resolveBouncedAchProcessingState(row, nextMeta, fallbackPiId) {
  const empty = { wasStillProcessing: false, debitAlreadyTerminal: false, settledNow: false, settledEventAtIso: null, settledPaymentDate: null };
  if (nextMeta.payment_state !== 'processing' || nextMeta.settled_event_at || row.status !== 'refunded') return empty;
  const livePiId = row.stripe_payment_intent_id || fallbackPiId || null;
  const bounceStripeCheck = getStripe();
  if (!bounceStripeCheck) {
    throw new Error(`Refund bounce for PI ${livePiId || row.id} cannot verify the live debit (Stripe client unavailable); retry`);
  }
  if (!livePiId) return { ...empty, wasStillProcessing: true };
  const liveBouncePi = await bounceStripeCheck.paymentIntents.retrieve(livePiId, {
    expand: ['latest_charge.balance_transaction'],
  });
  const latestCharge = liveBouncePi.latest_charge;
  const latestChargeId = typeof latestCharge === 'string' ? latestCharge : (latestCharge?.id || null);
  if (row.stripe_charge_id && latestChargeId && latestChargeId !== row.stripe_charge_id) {
    const origCharge = await bounceStripeCheck.charges.retrieve(row.stripe_charge_id, { expand: ['balance_transaction'] });
    if (origCharge.status === 'succeeded') return { ...empty, settledNow: true, ...settledMetaFromCharge(origCharge) };
    return origCharge.status === 'pending' ? { ...empty, wasStillProcessing: true } : { ...empty, debitAlreadyTerminal: true };
  }
  if (liveBouncePi.status === 'succeeded') return { ...empty, settledNow: true, ...settledMetaFromCharge(latestCharge) };
  return ['processing', 'requires_capture'].includes(liveBouncePi.status)
    ? { ...empty, wasStillProcessing: true }
    : { ...empty, debitAlreadyTerminal: true };
}

async function matchUnchargedProcessingRowForCharge(trx, charge, chargeId) {
  if (!charge?.payment_intent) return { rows: [], chargeMismatch: false };
  const candidates = (await trx('payments').where({ stripe_payment_intent_id: charge.payment_intent }).forUpdate())
    .filter((row) => !row.stripe_charge_id);
  if (candidates.length !== 1) return { rows: [], chargeMismatch: false };
  const stripeClient = getStripe();
  if (!stripeClient) return { rows: [], chargeMismatch: false };
  const livePi = await stripeClient.paymentIntents.retrieve(charge.payment_intent);
  const activeChargeId = typeof livePi?.latest_charge === 'string'
    ? livePi.latest_charge
    : (livePi?.latest_charge?.id || null);
  // Require a positive match with the PaymentIntent's active charge before
  // adopting an uncharged processing row; an older charge mismatch stops all
  // payment/invoice mutations on the replacement debit.
  if (activeChargeId && activeChargeId !== chargeId) {
    return { rows: [], chargeMismatch: true };
  }
  if (!activeChargeId) return { rows: [], chargeMismatch: false };
  return { rows: candidates, chargeMismatch: false };
}

async function restoreSingleInvoiceOnRefundBounce(trx, { linkedInvoice, paymentRow, rowId, nextMeta, achBounceState }) {
  const lockedInvoice = await trx('invoices').where({ id: linkedInvoice.id }).forUpdate().first();
  if (!lockedInvoice || lockedInvoice.status !== 'refunded') {
    return { duesRestore: null, invoiceRestored: null, restoredPaidInvoiceId: null, restoredFeeInvoiceId: null };
  }
  const { refundedPaymentOwnsInvoice } = require('../services/invoice-helpers');
  if (!refundedPaymentOwnsInvoice(lockedInvoice, {
    paymentIntentId: paymentRow?.stripe_payment_intent_id,
    chargeId: paymentRow?.stripe_charge_id,
  })) {
    return { duesRestore: null, invoiceRestored: null, restoredPaidInvoiceId: null, restoredFeeInvoiceId: null };
  }
  const duesRestore = await require('../services/invoice').prepareMembershipDuesRestore(trx, linkedInvoice.id, { exceptPaymentId: rowId });
  let originalStatus = null;
  let restoredPaidInvoiceId = null;
  if (achBounceState.debitAlreadyTerminal) {
    originalStatus = nextInvoiceStatusAfterFailedPayment(lockedInvoice);
    const reopened = await trx('invoices').where({ id: linkedInvoice.id, status: 'refunded' }).update({
      status: originalStatus,
      paid_at: null,
      stripe_payment_intent_id: null,
      stripe_charge_id: null,
      ach_processing_notified_at: null,
      updated_at: new Date(),
    });
    if (!(reopened > 0)) return { duesRestore: null, invoiceRestored: null, restoredPaidInvoiceId: null, restoredFeeInvoiceId: null };
  } else {
    const updateFields = achBounceState.wasStillProcessing
      ? { status: 'processing', paid_at: null, updated_at: new Date() }
      : { status: 'paid', paid_at: nextMeta.settled_event_at || new Date().toISOString(), updated_at: new Date() };
    const flipped = await trx('invoices').where({ id: linkedInvoice.id, status: 'refunded' }).update(updateFields);
    if (!(flipped > 0)) return { duesRestore: null, invoiceRestored: null, restoredPaidInvoiceId: null, restoredFeeInvoiceId: null };
    originalStatus = achBounceState.wasStillProcessing ? 'processing' : 'paid';
    restoredPaidInvoiceId = achBounceState.wasStillProcessing ? null : linkedInvoice.id;
  }
  if (duesRestore) duesRestore.originalStatus = originalStatus;
  await require('../services/invoice').retireRodentSetupObligationForReinstatedInvoice(trx, linkedInvoice.id);
  return {
    duesRestore,
    invoiceRestored: linkedInvoice.invoice_number || linkedInvoice.id,
    restoredPaidInvoiceId,
    restoredFeeInvoiceId: linkedInvoice.id,
  };
}

/**
 * In-lock bounce-fence check shared by fee, combined, and single-invoice
 * charge.refunded lanes (B-01, B-06): returns true if refund.failed already
 * fenced `refundId` on any locked payment row's metadata.failed_refund_ids or
 * in the pre-settlement stripe_failed_refunds table. Uses `trx.schema` so the
 * check stays on the transaction's own connection and cannot exhaust the pool.
 */
async function isRefundFencedInTx(trx, refundId, lockedRows = []) {
  if (!refundId) return false;
  const rows = Array.isArray(lockedRows) ? lockedRows : (lockedRows ? [lockedRows] : []);
  const rowFenced = rows.some((row) => {
    const meta = parsePaymentMeta(row);
    return Array.isArray(meta.failed_refund_ids) && meta.failed_refund_ids.includes(refundId);
  });
  if (rowFenced) return true;
  if (await trx.schema.hasTable('stripe_failed_refunds')) {
    const tableRow = await trx('stripe_failed_refunds')
      .where({ stripe_refund_id: refundId })
      .first('stripe_refund_id');
    if (tableRow) return true;
  }
  return false;
}

async function handleCombinedPaymentIntentSucceeded(paymentIntent, eventCreated = null) {
  const PayCombined = require('../services/pay-combined');
  const piId = paymentIntent.id;
  const chargedCents = Number(paymentIntent.amount_received || paymentIntent.amount || 0);
  const chargedTotal = chargedCents > 0 ? centsToDollars(chargedCents) : centsToDollars(paymentIntent.amount);
  const details = await paymentDetailsFromIntent(paymentIntent);

  let allocation;
  try {
    allocation = PayCombined.parseCombinedAllocation(paymentIntent.metadata);
  } catch (err) {
    logger.error(`[stripe-webhook] Combined PI ${piId} has a malformed allocation: ${err.message} — quarantining`);
    await recordOrphanSucceededPaymentIntent(paymentIntent, chargedTotal, `Malformed combined allocation: ${err.message}`);
    return;
  }

  // Surcharge-bypass quarantine (same detector as the single path; the
  // invoice arg is only used for alert labeling — pass the anchor).
  const anchorId = paymentIntent.metadata?.waves_invoice_id || allocation[0].invoiceId;
  const anchorInvoice = await db('invoices').where({ id: anchorId }).first().catch(() => null);
  const surchargeQuarantine = await shouldQuarantineUnfinalizedCardPayment(paymentIntent, details, anchorInvoice);
  if (surchargeQuarantine && !isTerminalInvoicePaymentIntent(paymentIntent, details.paymentMethod)) {
    logger.error(`[stripe-webhook] Quarantining succeeded combined PI ${piId}: ${surchargeQuarantine.reason}`);
    await alertSurchargeBypass(
      paymentIntent,
      anchorInvoice,
      surchargeQuarantine.alertType,
      surchargeQuarantine.severity,
      surchargeQuarantine.title,
      surchargeQuarantine.description,
      surchargeQuarantine.metadata,
    );
    await recordOrphanSucceededPaymentIntent(paymentIntent, chargedTotal, surchargeQuarantine.reason);
    return;
  }

  // Saved-card fences, per allocated invoice: an unresolved off-session
  // claim on ANY of them means that invoice's money state is ambiguous —
  // quarantine the whole combined settle for the operator (an active claim
  // asks Stripe to retry, mirroring the single path). The one exception
  // (codex r2 P1, mirroring the single path's retryingQuarantinedIntent):
  // a fence raised by the durable quarantine THIS exact PI wrote on an
  // earlier delivery must not refuse its own retry forever — once the
  // competing attempt resolves, the retry settles and the post-settle
  // orphan resolution below clears the quarantine row.
  const {
    assertNoInvoiceChargeReconciliationPending,
    parkInvoiceForSavedCardReconciliation,
  } = require('../services/stripe');
  for (const entry of allocation) {
    try {
      await assertNoInvoiceChargeReconciliationPending(entry.invoiceId);
    } catch (fenceErr) {
      // Composite residual keys (`<pi>:<invoiceId>`) belong to THIS PI too
      // (codex r28 P1): a provisional residual parked by the processing-
      // stage settle must not make the successful event quarantine itself —
      // the allocation-aware settle below reconciles/upgrades that share.
      const fencePiId = String(fenceErr.stripePaymentIntentId || '');
      const retryingQuarantinedIntent = fenceErr.code === 'STRIPE_CHARGED_DB_FAILED'
        && (fencePiId === String(piId) || fencePiId.startsWith(`${piId}:`));
      if (retryingQuarantinedIntent) {
        logger.info(`[stripe-webhook] Retrying quarantined combined PI ${piId} on invoice ${entry.invoiceId} after saved-card claim resolved`);
        continue;
      }
      if (fenceErr.code === 'STRIPE_CHARGE_IN_PROGRESS') {
        await recordOrphanSucceededPaymentIntent(
          paymentIntent,
          chargedTotal,
          `Succeeded combined PI ${piId} raced active saved-card attempt on invoice ${entry.invoiceId}`,
        );
        throw new Error(`Saved-card charge attempt on invoice ${entry.invoiceId} is still active; retry combined succeeded webhook`);
      }
      const reason = `Succeeded combined PI ${piId} conflicts with unresolved saved-card attempt on invoice ${entry.invoiceId}`;
      logger.error(`[stripe-webhook] Quarantining ${reason}`);
      await recordOrphanSucceededPaymentIntent(paymentIntent, chargedTotal, reason);
      // Park the conflicted invoice like the single path: status-only
      // collection surfaces must stop offering payment until the operator
      // resolves the conflict — and the parked quarantine is exactly what
      // the retry exception above recognizes and settles through.
      const quarantineError = new Error(reason);
      quarantineError.code = 'STRIPE_CHARGED_DB_FAILED';
      quarantineError.stripePaymentIntentId = piId;
      quarantineError.reconciliationRequired = true;
      await parkInvoiceForSavedCardReconciliation({
        invoiceId: entry.invoiceId,
        error: quarantineError,
      });
      return;
    }
  }

  // Tender match against the allocation total — the base the PI was priced
  // from at mint/finalize.
  try {
    assertInvoicePaymentIntentTenderMatches(
      paymentIntent,
      details.paymentMethod,
      PayCombined.allocationTotalCents(allocation) / 100,
    );
  } catch (err) {
    logger.error(`[stripe-webhook] Refusing succeeded combined PI ${piId}: ${err.message}`);
    await recordOrphanSucceededPaymentIntent(paymentIntent, chargedTotal, `Rejected combined payment tender mismatch: ${err.message}`);
    return;
  }

  let combinedSettleOutcome = null;
  try {
    combinedSettleOutcome = await PayCombined.settleCombinedPaymentIntent(paymentIntent, {
      paymentMethod: details.paymentMethod,
      cardBrand: details.cardBrand,
      cardLastFour: details.cardLastFour,
      receiptUrl: details.receiptUrl,
    }, { eventCreated });
    logger.info(`[stripe-webhook] Combined PI ${piId} settled ${combinedSettleOutcome.settled}/${allocation.length} invoices (${combinedSettleOutcome.paymentStatus})`);
  } catch (err) {
    if (err.code === 'COMBINED_ALLOCATION_MISMATCH') {
      logger.error(`[stripe-webhook] ${err.message} — quarantining`);
      await recordOrphanSucceededPaymentIntent(paymentIntent, chargedTotal, err.message);
      return;
    }
    if (err.code === 'COMBINED_PI_ALREADY_REFUNDED') {
      // The refund handler already unwound every share and reopened the
      // invoices as refunded (codex r17 P1) — the delayed success has
      // nothing left to do; no orphan (the cash is fully accounted).
      logger.warn(`[stripe-webhook] ${err.message}`);
      return;
    }
    if (err.code === 'COMBINED_PI_DISPUTED') {
      // A dispute (possibly pre-settlement — codex r5 P1) already clawed
      // this money back: settling would mark invoices paid on funds that
      // are gone. Terminal for this event — record the orphan for the
      // operator instead of retrying forever. EXCEPT when the fence is a
      // FINALIZED-LOST marker (codex r32 P2, the closed-before-succeeded
      // ordering): the chargeback already returned the cash and the lost
      // closure already ran its cleanup — a fresh quarantine here would be
      // unresolvable and would fence the anchor forever.
      const fenceMarkerRows = await db('payments').where({ stripe_payment_intent_id: piId, status: 'disputed' });
      const finalizedLost = fenceMarkerRows.some((r) => {
        try {
          const m = r.metadata ? (typeof r.metadata === 'string' ? JSON.parse(r.metadata) : r.metadata) : {};
          return m.dispute_final === 'lost';
        } catch { return false; }
      });
      if (finalizedLost) {
        // Release the allocation too (codex r33 P1): the invoices are
        // still stamped with a now-succeeded PI — pay setup and every
        // off-page rail would retrieve it and refuse collection forever,
        // even though the chargeback already returned the cash. Reopen
        // any 'processing' rows (mirroring the canceled-PI revert) and
        // unbind the rest, all under the settlement lock.
        await db.transaction(async (lostTrx) => {
          await lostTrx.raw(
            'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
            ['stripe.pi.payment', String(piId)],
          );
          const lostStamped = await lostTrx('invoices').where({ stripe_payment_intent_id: piId, status: 'processing' });
          for (const stampedRow of lostStamped) {
            await lostTrx('invoices').where({ id: stampedRow.id, status: 'processing' }).update({
              status: nextInvoiceStatusAfterFailedPayment(stampedRow),
              paid_at: null,
              stripe_payment_intent_id: null,
              stripe_charge_id: null,
              ach_processing_notified_at: null,
              updated_at: lostTrx.fn.now(),
            });
          }
          await require('../services/pay-combined').clearPaymentIntentStamps(lostTrx, piId);
        });
        logger.warn(`[stripe-webhook] Combined PI ${piId} succeeded after a FINALIZED-LOST dispute — the chargeback already returned the cash; allocation released, no quarantine recorded`);
        return;
      }
      logger.error(`[stripe-webhook] Refusing to settle disputed combined PI ${piId}: ${err.message}`);
      await recordOrphanSucceededPaymentIntent(paymentIntent, chargedTotal, err.message);
      return;
    }
    throw err; // infrastructure failure → 500 → Stripe redelivers
  }

  // A settle that came back through the quarantine-retry exception above
  // leaves its own fence row in stripe_orphan_charges — resolve it now
  // that the anchor invoice + a paid ledger row exist (single-path
  // parity).
  await resolveOrphanSucceededPaymentIntentIfSettled(piId);

  // Review outreach per settled invoice (codex r4 P2): the shared
  // enrollment is idempotent and honors the completion's requestReview
  // intent — the combined early-return must not cost customers their
  // review invitation.
  if (combinedSettleOutcome?.paymentStatus === 'paid') {
    // Every settled invoice gets its attempt before an unrecorded review
    // hands the event back to Stripe for redelivery.
    let reviewNotRecorded = null;
    for (const settledId of combinedSettleOutcome.invoiceIds || []) {
      try {
        await closeOutVisitAfterPaidInvoice(piId, { invoiceId: settledId });
        await scheduleReviewAfterPaidInvoice(piId, { invoiceId: settledId });
      } catch (err) {
        if (!err.reviewNotRecorded) throw err;
        reviewNotRecorded = reviewNotRecorded || err;
      }
    }
    if (reviewNotRecorded) throw reviewNotRecorded;
    await reconcileSetupFeeAlertsForInvoices(combinedSettleOutcome.invoiceIds);
  }

  // ACH failure-state reset BEFORE the mirror (codex r3 P1, same ordering
  // contract as the single path): a combined ACH debit clearing from a
  // previously blocked account must reset ach_status first, or the
  // enrollment below refuses the bank method the debit just proved
  // collectible.
  await resetAchFailureStateForSucceededIntent(paymentIntent);

  // Same post-settlement save/consent/enroll mirror as the single path
  // (codex r2 P1): a combined ACH signup's /consent deferred enrollment
  // to THIS event — skipping it would leave the consented method
  // unenrolled forever. Throws → Stripe retries (idempotent end to end).
  await mirrorSavedMethodForSucceededIntent(paymentIntent);

  await maybeAutoClearBillingPauseForIntent(paymentIntent, eventCreated);

  // Admin bell + push (codex r5 P2): the same one-shot PI-deduped notifier
  // the single-invoice path fires — a combined card charge or cleared ACH
  // debit is real revenue and must ring the same bell. Fire-and-forget for
  // the same reason as the single path (never gate the webhook 2xx on
  // notification fan-out).
  notifyPaymentSuccess(paymentIntent).catch((err) => {
    logger.warn(`[stripe-webhook] combined payment_succeeded notify failed: ${err.message}`);
  });
}

// Stripe's settlement moment a payments row already carries, if any.
function paymentSettledAt(payment) {
  let meta = payment?.metadata || {};
  if (typeof meta === 'string') {
    try { meta = JSON.parse(meta); } catch { meta = {}; }
  }
  return meta?.settled_event_at || null;
}

async function handlePaymentIntentSucceeded(paymentIntent, eventCreated = null) {
  const piId = paymentIntent.id;
  logger.info(`[stripe-webhook] PaymentIntent succeeded: ${piId}`);

  // P3: a payer-statement PI settles the consolidated statement (cascade), not an
  // invoice — route it before any invoice/tender logic and return.
  if (paymentIntent.metadata?.waves_statement_id) {
    await handleStatementPaymentIntentEvent(paymentIntent, 'succeeded', eventCreated);
    return;
  }

  // Estimate-acceptance deposits are not invoice payments — route them to
  // the deposit ledger BEFORE any invoice/tender logic runs against them.
  if (paymentIntent.metadata?.purpose === 'estimate_deposit') {
    const { handleDepositIntentSucceeded } = require('../services/estimate-deposits');
    await handleDepositIntentSucceeded(paymentIntent, eventCreated);
    return;
  }

  // One-time card-hold no-show / late-cancel fees have no invoice, but they
  // ARE real revenue — record a payments-ledger row (idempotent) so customer
  // history + admin/tax revenue reports include them, then return before the
  // invoice/tender logic (and the orphan-charge fallback).
  if (paymentIntent.metadata?.purpose === 'card_hold_no_show_fee') {
    await recordCardHoldNoShowFeePayment(paymentIntent);
    return;
  }

  // Appointment-card-lane no-show / late-cancel fees — the sibling rail for
  // visits secured via /secure (appointment_card_requests). Same settlement
  // contract, own purpose string so ledger metadata names the actual lane.
  if (paymentIntent.metadata?.purpose === 'appointment_card_no_show_fee') {
    await recordAppointmentCardNoShowFeePayment(paymentIntent);
    return;
  }

  // Combined full-balance PI (payIncludeBalance): one charge settling
  // SEVERAL invoices per its metadata allocation. Route before the
  // single-invoice guards — they resolve an arbitrary stamped row via
  // findInvoiceForPaymentIntent and would tender-mismatch the combined
  // amount against one invoice's remainder, quarantining valid money.
  {
    const PayCombined = require('../services/pay-combined');
    if (PayCombined.isCombinedPiMetadata(paymentIntent.metadata)) {
      await handleCombinedPaymentIntentSucceeded(paymentIntent, eventCreated);
      return;
    }
  }

  const chargedCents = Number(paymentIntent.amount_received || paymentIntent.amount || 0);
  const chargedTotal = chargedCents > 0 ? Math.round((chargedCents / 100) * 100) / 100 : null;
  const details = await paymentDetailsFromIntent(paymentIntent);
  const invoiceForTenderGuard = await findInvoiceForPaymentIntent(paymentIntent);
  const savedCardAttemptForTenderGuard = invoiceForTenderGuard
    ? await findMatchingSavedCardAttempt(db, invoiceForTenderGuard, paymentIntent, {
      allowResolvedSucceeded: true,
    })
    : null;
  const invoiceForTenderGuardStatus = String(invoiceForTenderGuard?.status || '').toLowerCase();
  if (lateSavedCardPaymentNeedsOrphan({
    invoiceStatus: invoiceForTenderGuardStatus,
    activePaymentIntentId: invoiceForTenderGuard?.stripe_payment_intent_id,
    incomingPaymentIntentId: piId,
    terminalStatuses: INVOICE_TERMINAL_PAYMENT_STATUSES,
    hasMatchingSavedCardAttempt: !!savedCardAttemptForTenderGuard,
  })) {
    const reason = `Late saved-card PI ${piId} succeeded after invoice ${invoiceForTenderGuard.id} was already ${invoiceForTenderGuardStatus}`;
    logger.error(`[stripe-webhook] Quarantining ${reason}`);
    await recordOrphanSucceededPaymentIntent(
      paymentIntent,
      chargedTotal ?? centsToDollars(paymentIntent.amount),
      reason,
    );
    return;
  }
  // A PaymentIntent the customer minted BEFORE Bill-To moved is confirmed
  // client-side at Stripe and never re-enters our routes, so no server-side
  // route guard can refuse it — this webhook is the first place we see the
  // money (pre-push P0). Settling it would mark an invoice now owned by
  // third-party AP as paid with the homeowner's funds, so the charge is
  // quarantined for manual refund/review the same way every other
  // must-not-settle success is. Only a CUSTOMER-initiated intent: an
  // office-initiated saved-card charge that was already in flight when the
  // withdrawal committed is the office's own collection and settles normally.
  // …unless a payments row for this PI is already sitting in `processing`
  // (audit P0): that ACH was accepted server-side while the invoice was still
  // self-pay, the funds are captured, and quarantining here would return
  // before the settle path below and leave the row stuck in `processing`
  // forever. Those settle with the durable alert instead.
  const processingPaymentForIntent = invoiceForTenderGuard && !savedCardAttemptForTenderGuard
    && invoiceWithdrawnFromCustomer(invoiceForTenderGuard)
    // No catch: a failed read cannot tell "nothing in flight" from "cannot
    // see it", and both wrong answers move or strand money. Let it throw so
    // Stripe redelivers, the way the statement rail handles an unresolved
    // lookup.
    // `paid` counts too (local audit P0): the settle path flips the payments
    // row before the invoice, so a replay after a failed invoice write finds
    // this PI already `paid`. Reading only `processing` there would quarantine
    // a charge WE already own and leave the invoice stuck `processing`
    // forever. Either status means this settlement is ours to finish.
    ? await db('payments').where({ stripe_payment_intent_id: piId }).whereIn('status', ['processing', 'paid']).first('id')
    : null;
  if (invoiceForTenderGuard && !savedCardAttemptForTenderGuard && !processingPaymentForIntent
    && invoiceWithdrawnFromCustomer(invoiceForTenderGuard)) {
    const reason = `PI ${piId} succeeded on invoice ${invoiceForTenderGuard.id} after its Bill-To moved to a third-party payer — customer funds must not settle payer-owned debt`;
    logger.error(`[stripe-webhook] Quarantining ${reason}`);
    await recordOrphanSucceededPaymentIntent(
      paymentIntent,
      chargedTotal ?? centsToDollars(paymentIntent.amount),
      reason,
    );
    return;
  }
  if (invoiceForTenderGuard && !savedCardAttemptForTenderGuard) {
    const {
      assertNoInvoiceChargeReconciliationPending,
      parkInvoiceForSavedCardReconciliation,
    } = require('../services/stripe');
    let savedCardFence = null;
    try {
      await assertNoInvoiceChargeReconciliationPending(invoiceForTenderGuard.id);
    } catch (fenceErr) {
      savedCardFence = fenceErr;
    }
    const retryingQuarantinedIntent = savedCardFence?.code === 'STRIPE_CHARGED_DB_FAILED'
      && String(savedCardFence.stripePaymentIntentId || '') === String(piId);
    if (retryingQuarantinedIntent) {
      // This is the durable quarantine written when this exact public PI first
      // raced the saved-card owner. Once the owner has resolved, let the retry
      // settle the same PI; the quarantine is cleared only after both its paid
      // invoice and payment rows exist below.
      logger.info(`[stripe-webhook] Retrying quarantined public PI ${piId} after saved-card claim resolved`);
    } else if (savedCardFence) {
      if (savedCardFence.code === 'STRIPE_CHARGE_IN_PROGRESS') {
        // The owning request may still prove a deterministic failure and
        // release its claim. Persist this already-succeeded competing PI before
        // asking Stripe to retry: if the saved-card owner wins meanwhile, the
        // retry sees a paid invoice and must not make this second charge vanish.
        await recordOrphanSucceededPaymentIntent(
          paymentIntent,
          chargedTotal ?? centsToDollars(paymentIntent.amount),
          `Succeeded public PI ${piId} raced active saved-card attempt ${savedCardFence.chargeAttemptId || 'unknown'}`,
        );
        throw new Error(`Saved-card charge attempt ${savedCardFence.chargeAttemptId || 'unknown'} is still active; retry succeeded webhook`);
      }
      const reason = `Succeeded PI ${piId} conflicts with unresolved saved-card attempt ${savedCardFence.chargeAttemptId || 'unknown'}`;
      logger.error(`[stripe-webhook] Quarantining ${reason}`);
      await recordOrphanSucceededPaymentIntent(
        paymentIntent,
        chargedTotal ?? centsToDollars(paymentIntent.amount),
        reason,
      );
      const quarantineError = new Error(reason);
      quarantineError.code = 'STRIPE_CHARGED_DB_FAILED';
      quarantineError.stripePaymentIntentId = piId;
      quarantineError.reconciliationRequired = true;
      await parkInvoiceForSavedCardReconciliation({
        invoiceId: invoiceForTenderGuard.id,
        error: quarantineError,
      });
      return;
    }
  }
  if (savedCardAttemptForTenderGuard?.status === 'claimed') {
    const {
      savedCardClaimIsStale,
      promoteStaleSavedCardClaim,
      resolveSettledInvoiceSavedCardChargeAttempt,
    } = require('../services/stripe');
    // The owner commits invoice + payment before closing its durable claim.
    // If it crashed in that narrow gap, repair the claim immediately instead
    // of treating a fully-settled charge as active until the stale window.
    const alreadySettled = await resolveSettledInvoiceSavedCardChargeAttempt({
      attemptId: savedCardAttemptForTenderGuard.id,
      invoiceId: invoiceForTenderGuard.id,
      customerId: invoiceForTenderGuard.customer_id,
      stripePaymentIntentId: piId,
      amount: chargedTotal,
    });
    if (alreadySettled) {
      savedCardAttemptForTenderGuard.status = 'succeeded';
      logger.info(`[stripe-webhook] Repaired committed saved-card attempt ${savedCardAttemptForTenderGuard.id} for PI ${piId}`);
    } else if (!savedCardClaimIsStale(savedCardAttemptForTenderGuard)) {
      // The saved-card owner has not committed success/failure/ambiguity yet.
      // Ask Stripe to retry instead of settling against transaction state that
      // may still roll back (especially account-credit application).
      throw activeSavedCardAttemptRetryError(savedCardAttemptForTenderGuard.id);
    } else {
      const promoted = await promoteStaleSavedCardClaim(savedCardAttemptForTenderGuard, db);
      if (!promoted) {
        // Another request changed the fence after our read. Retry from a fresh
        // snapshot instead of guessing whether it resolved or changed owners.
        throw new Error(`Saved-card charge attempt ${savedCardAttemptForTenderGuard.id} changed during webhook recovery; retry`);
      }
      savedCardAttemptForTenderGuard.status = 'ambiguous';
    }
  }
  const surchargeQuarantine = await shouldQuarantineUnfinalizedCardPayment(
    paymentIntent,
    details,
    invoiceForTenderGuard,
  );
  // Card-present surcharge bypass: a terminal credit PI never finalized through
  // /apply-surcharge. The generic block below skips terminal PIs, so enforce it
  // here — don't mark the invoice paid; record the orphan + alert so the
  // under-collection is loud, not silent. Only set when the surcharge gate is on.
  if (surchargeQuarantine?.terminalSurchargeBypass
    && invoiceForTenderGuard
    && !INVOICE_TERMINAL_PAYMENT_STATUSES.includes(invoiceForTenderGuardStatus)) {
    logger.error(`[stripe-webhook] Quarantining terminal surcharge-bypass PI ${piId}: ${surchargeQuarantine.reason}`);
    await alertSurchargeBypass(
      paymentIntent,
      invoiceForTenderGuard,
      surchargeQuarantine.alertType,
      surchargeQuarantine.severity,
      surchargeQuarantine.title,
      surchargeQuarantine.description,
      surchargeQuarantine.metadata,
    );
    await recordOrphanSucceededPaymentIntent(
      paymentIntent,
      chargedTotal ?? centsToDollars(paymentIntent.amount),
      surchargeQuarantine.reason,
    );
    return;
  }
  if (surchargeQuarantine
    && invoiceForTenderGuard
    && !INVOICE_TERMINAL_PAYMENT_STATUSES.includes(invoiceForTenderGuardStatus)
    && !isTerminalInvoicePaymentIntent(paymentIntent, details.paymentMethod)) {
    logger.error(`[stripe-webhook] Quarantining succeeded invoice PI ${piId}: ${surchargeQuarantine.reason}`);
    await alertSurchargeBypass(
      paymentIntent,
      invoiceForTenderGuard,
      surchargeQuarantine.alertType,
      surchargeQuarantine.severity,
      surchargeQuarantine.title,
      surchargeQuarantine.description,
      surchargeQuarantine.metadata,
    );
    await recordOrphanSucceededPaymentIntent(
      paymentIntent,
      chargedTotal ?? centsToDollars(paymentIntent.amount),
      surchargeQuarantine.reason,
    );
    return;
  }
  if (invoiceForTenderGuard
    && !INVOICE_TERMINAL_PAYMENT_STATUSES.includes(invoiceForTenderGuardStatus)
    && !isTerminalInvoicePaymentIntent(paymentIntent, details.paymentMethod)) {
    // Tender match prices from amount due (total − applied account credit).
    const metadataBaseAmount = Number(paymentIntent.metadata?.base_amount);
    const invoiceBaseAmount = savedCardAttemptForTenderGuard?.status === 'ambiguous'
      && Number.isFinite(metadataBaseAmount)
      ? metadataBaseAmount
      : invoiceAmountDue(invoiceForTenderGuard);
    try {
      assertInvoicePaymentIntentTenderMatches(paymentIntent, details.paymentMethod, invoiceBaseAmount);
    } catch (err) {
      logger.error(
        `[stripe-webhook] Refusing succeeded invoice PI ${piId}: ${err.message} ` +
        `(invoice=${invoiceForTenderGuard.id}, method=${details.paymentMethod || 'unknown'}, amount=${chargedCents}c)`,
      );
      await recordOrphanSucceededPaymentIntent(
        paymentIntent,
        chargedTotal ?? centsToDollars(paymentIntent.amount),
        `Rejected invoice payment tender mismatch for invoice ${invoiceForTenderGuard.id}: ${err.message}`,
      );
      return;
    }
  }

  // Update payments table
  const paymentUpdates = {
    status: 'paid',
    // knex gives updated_at a default but never auto-touches it, and the
    // billing-cron pause-veto guard reads it to see an in-place ACH
    // settlement — without this stamp that guard is blind to the flip.
    updated_at: new Date(),
    stripe_charge_id: paymentIntent.latest_charge || null,
    // An async-settling row (ACH) was inserted with a "(bank payment
    // pending)" description and metadata.payment_state='processing'; the
    // status flip alone left both stale, so the ledger read "pending"
    // forever on settled bank payments. REPLACE is a no-op for rows without
    // the marker. Constant strings only — no request-derived input.
    description: db.raw("REPLACE(description, ' (bank payment pending)', '')"),
    // payment_state flip + the Stripe settlement moment in one expression —
    // the billing-cron pause veto reads settled_event_at, so a delayed
    // redelivery (updated_at = now, settlement = days ago) cannot pose as
    // fresh money. Parameterized: the timestamp is bound, never interpolated.
    metadata: invoiceForTenderGuard?.payer_id
      // Payer-funded ACH rows already 'processing' at deploy time predate
      // the payer_id stamp on the processing insert — backfill it at the
      // flip so the pause veto and the auto-clear can exclude them.
      ? db.raw(
        `jsonb_set(jsonb_set(jsonb_set(COALESCE(metadata, '{}'::jsonb), '{payment_state}', '"paid"'), '{settled_event_at}', to_jsonb(?::text)), '{payer_id}', to_jsonb(?::text))`,
        [eventCreated ? new Date(eventCreated * 1000).toISOString() : new Date().toISOString(), String(invoiceForTenderGuard.payer_id)],
      )
      : db.raw(
        `jsonb_set(jsonb_set(COALESCE(metadata, '{}'::jsonb), '{payment_state}', '"paid"'), '{settled_event_at}', to_jsonb(?::text))`,
        [eventCreated ? new Date(eventCreated * 1000).toISOString() : new Date().toISOString()],
      ),
    // Cash basis: the row was stamped with the INITIATION day when
    // payment_intent.processing arrived; restamp to the SETTLEMENT day so
    // revenue lands in the period the money actually cleared (an ACH
    // initiated before a month/year end and settled after was reported in
    // the wrong period). The settlement moment is the EVENT's timestamp,
    // not this handler's run time — a delayed/retried webhook must not
    // shift the date. Safe: this update is scoped to status='processing'
    // rows below, so card payments (settled same-day) are never touched,
    // and a replay matches 0 rows.
    payment_date: etDateString(eventCreated ? new Date(eventCreated * 1000) : undefined),
  };
  if (chargedTotal !== null) paymentUpdates.amount = chargedTotal;
  if (details.receiptUrl) paymentUpdates.receipt_url = details.receiptUrl;
  if (details.cardBrand) paymentUpdates.card_brand = details.cardBrand;
  if (details.cardLastFour) paymentUpdates.card_last_four = details.cardLastFour;
  let fallbackLinkedInvoiceId = null;
  // The processing → paid flip and its withdrawal check commit together: a
  // payment already sitting in `processing` was accepted server-side while
  // the invoice was still self-pay — our own guards would have refused it
  // otherwise — so a withdrawal that committed during the ACH wait cannot be
  // quarantined: the money is captured and the payments row exists. Settling
  // is right, but the office has to act (refund the homeowner or re-bill AP),
  // so the anomaly gets a durable alert instead of a silent paid invoice
  // (audit P0). The re-read happens at settle time — the pre-lock check
  // earlier in this handler ran before the withdrawal could commit — and it
  // is deliberately uncaught, as is the alert insert: a failure rolls the
  // flip back so Stripe's redelivery repeats the whole check, instead of a
  // swallowed read leaving the invoice paid with no alert (audit P1).
  const updated = await db.transaction(async (trx) => {
    // Merge fence first: the payer-billed alert below may insert under this
    // transaction, and its customer lock must come before the payment and
    // invoice locks, in the order executeMerge takes them.
    if (invoiceForTenderGuard?.id) {
      await lockAlertCustomers(trx, [invoiceForTenderGuard.customer_id, paymentIntent.metadata?.waves_customer_id]);
    }
    const flipped = await trx('payments')
      .where({ stripe_payment_intent_id: piId, status: 'processing' })
      .update(paymentUpdates);
    if (flipped > 0 && invoiceForTenderGuard?.id) {
      // FOR UPDATE, not a plain read (fallback audit P1): an unlocked SELECT
      // under READ COMMITTED sees a racing withdrawal only once it has
      // committed, so a withdrawal still in flight here would read as absent
      // and the anomaly alert would be skipped on a payment that settles
      // against payer-owned debt. The lock waits for that transaction to
      // finish and then reads its outcome.
      const settledInvoice = await trx('invoices').where({ id: invoiceForTenderGuard.id })
        .forUpdate().first('id', 'invoice_number', 'customer_id', 'scheduled_send_error');
      if (invoiceWithdrawnFromCustomer(settledInvoice)) {
        logger.error(`[stripe-webhook] PI ${piId} settled on invoice ${settledInvoice.id} whose Bill-To moved to a third-party payer mid-payment`);
        await insertHealthAlert({
          customer_id: settledInvoice.customer_id || paymentIntent.metadata?.waves_customer_id || null,
          alert_type: 'wh_payer_billed_settled',
          severity: 'high',
          title: 'Customer payment settled on payer-billed debt',
          description: "This invoice's Bill-To moved to a third-party payer while the payment was in flight. The funds are captured and the invoice is paid — refund the customer or re-bill AP.",
          trigger_data: JSON.stringify({ stripe_payment_intent_id: paymentIntent.id, invoice_number: settledInvoice.invoice_number }),
        }, { trx });
      }
    }
    return flipped;
  });

  if (updated > 0) {
    logger.info(`[stripe-webhook] Updated ${updated} payment(s) to paid for PI: ${piId}`);
  } else {
    const fallbackOutcome = await db.transaction(async (trx) => {
      await lockPaymentIntentPaymentRow(trx, piId);
      const existingPayment = await trx('payments')
        .where({ stripe_payment_intent_id: piId })
        .forUpdate()
        .first();
      if (existingPayment) {
        // 'disputed' is terminal here: a delayed/reclaimed succeeded
        // event arriving after charge.dispute.created must not flip a
        // chargeback back to paid (dispute resolution owns that row now).
        if (!['paid', 'refunded', 'disputed'].includes(existingPayment.status)) {
          await trx('payments').where({ id: existingPayment.id }).update(paymentUpdates);
        } else if (existingPayment.status === 'paid' && eventCreated && !paymentSettledAt(existingPayment)) {
          // A row already paid can lack Stripe's settlement moment: a bank
          // (ACH) row /confirm promoted before this event landed, a card row
          // whose charge /confirm could not read, a synchronous autopay
          // charge. Stamp this event's moment and its cash-basis day, as the
          // processing flip above does, and touch updated_at so the readers
          // that watch the row (the billing-cron pause veto, the SMS
          // commitment event page) see the settlement. A row already stamped
          // (or a replay) is left alone.
          const settledAt = new Date(eventCreated * 1000);
          await trx('payments').where({ id: existingPayment.id })
            .whereRaw("COALESCE(metadata ->> 'settled_event_at', '') = ''")
            .update({
              updated_at: new Date(),
              payment_date: etDateString(settledAt),
              metadata: trx.raw(`jsonb_set(COALESCE(metadata, '{}'::jsonb), '{settled_event_at}', to_jsonb(?::text))`,
                [settledAt.toISOString()]),
            });
        }
        return;
      }

      const invoice = await findInvoiceForPaymentIntent(paymentIntent);
      if (!invoice?.customer_id) {
        await recordOrphanSucceededPaymentIntent(
          paymentIntent,
          chargedTotal ?? centsToDollars(paymentIntent.amount),
          `No locally collectible invoice matched succeeded PI ${piId}`,
          { database: trx },
        );
        return QUARANTINED;
      }

      // Codex pre-push P2 (round 2 of the owner's audit): lock the
      // customer row before the invoice row — postCreditMovement further
      // down (only reached on a matching ambiguous saved-card attempt)
      // also locks the customer, and this handler's old invoice-then-
      // customer order could deadlock against settleZeroBalance's now
      // customer-first order (server/services/invoice.js). invoice.customer_id
      // is already known from the unlocked findInvoiceForPaymentIntent read
      // above.
      await trx('customers').where({ id: invoice.customer_id }).forUpdate().first('id');
      const lockedInvoice = await trx('invoices')
        .where({ id: invoice.id })
        .forUpdate()
        .first();
      if (!lockedInvoice) return;
      // Local pre-push audit P1 (round 2, Claude fallback) raised the same
      // concern here as the other reorders in this sweep: the customer lock
      // above is sourced from the unlocked findInvoiceForPaymentIntent read,
      // so it can name the WRONG (retired) customer if a merge repoints this
      // invoice's owner before the lock lands. NOT guarded with a throw here
      // — unlike the other five callers in this sweep, this handler already
      // has its own deliberate, tested, documented answer to a stale
      // pre-lock owner: every actual write below (the payments insert, and
      // postCreditMovement's customerId on a matching ambiguous attempt)
      // sources customer_id from `lockedInvoice` — the post-wait re-read —
      // never from `invoice`. See the "OWNERSHIP COMES FROM THE LOCKED ROW"
      // comment on the payments insert below, and
      // tests/stripe-webhook-settlement-ownership.test.js, which pins that a
      // concurrent ownership change must be FOLLOWED to its new owner, not
      // refused. A mismatch here only means the upfront lock above landed on
      // the previous owner's row rather than the current one — a narrow
      // lock-order edge case (this handler racing a merge racing
      // settleZeroBalance on the very same invoice), not a correctness gap,
      // and Stripe's own webhook retry already recovers from a 40P01 if that
      // ever collides.
      const activePi = lockedInvoice.stripe_payment_intent_id
        ? String(lockedInvoice.stripe_payment_intent_id)
        : '';
      const matchingAmbiguousAttempt = await findMatchingSavedCardAttempt(
        trx,
        lockedInvoice,
        paymentIntent,
        { lock: true },
      );
      // The withdrawal read UNDER THE ROW LOCK (audit P0): the pre-lock check
      // earlier in this handler can be overtaken by a Bill-To transaction that
      // commits while this webhook waits here, and this branch is the one that
      // CREATES the payment row. An office-initiated saved-card charge still
      // settles — that is the office's own collection, not the customer's.
      if (!matchingAmbiguousAttempt && invoiceWithdrawnFromCustomer(lockedInvoice)) {
        const reason = `PI ${piId} succeeded on invoice ${lockedInvoice.id} after its Bill-To moved to a third-party payer — customer funds must not settle payer-owned debt`;
        logger.error(`[stripe-webhook] Quarantining ${reason}`);
        await recordOrphanSucceededPaymentIntent(
          paymentIntent,
          chargedTotal ?? centsToDollars(paymentIntent.amount),
          reason,
          { database: trx },
        );
        // The OUTER handler must stop too (local audit P0): this `return` only
        // leaves the transaction callback, and everything after it marks the
        // invoice paid and runs the settlement effects — on a quarantined
        // charge with no payments row.
        return QUARANTINED;
      }
      if (invoicePaymentIntentBlocksFallback({
        invoiceStatus: lockedInvoice.status,
        activePaymentIntentId: activePi,
        incomingPaymentIntentId: piId,
        terminalStatuses: INVOICE_TERMINAL_PAYMENT_STATUSES,
        hasMatchingSavedCardAttempt: !!matchingAmbiguousAttempt,
      })) {
        logger.warn(
          `[stripe-webhook] Skipping paid fallback row for PI ${piId}; ` +
          `invoice ${invoice.id} status=${lockedInvoice.status || 'unknown'} active_pi=${activePi || 'none'}`,
        );
        return;
      }

      if (matchingAmbiguousAttempt) {
        const creditAdjustment = savedCardCreditAdjustment({
          attempt: matchingAmbiguousAttempt,
          invoice: lockedInvoice,
        });
        if (creditAdjustment) {
          // An ambiguity can be promoted from a stale `claimed` fence even if
          // the request process crashed before re-persisting its rolled-back
          // credit draw-down. Reapply the exact pre-Stripe target inside this
          // settlement transaction so cash + credit still equal the invoice.
          const { postCreditMovement } = require('../services/customer-credit');
          await postCreditMovement({
            customerId: lockedInvoice.customer_id,
            delta: -creditAdjustment.delta,
            source: 'adjustment',
            invoiceId: lockedInvoice.id,
            note: `Account credit consumed by reconciled saved-card attempt ${matchingAmbiguousAttempt.id}`,
            createdBy: 'system:saved_card_reconciliation',
          }, trx);
          await trx('invoices').where({ id: lockedInvoice.id }).update({
            credit_applied: creditAdjustment.target,
            updated_at: trx.fn.now(),
          });
          lockedInvoice.credit_applied = creditAdjustment.target;
        }
      }

      const fallbackInvoiceUpdates = {
        status: 'paid',
        // A part payment recorded earlier on this invoice is part of the bill this settlement completes: total below carries it, and the
        // column (money received on a still-open invoice) resets, so the paid invoice reads as the whole bill.
        amount_paid: 0,
        paid_at: new Date().toISOString(),
        processor: 'stripe',
        stripe_payment_intent_id: piId,
        stripe_charge_id: paymentIntent.latest_charge || null,
      };
      // chargedTotal is CASH taken (amount due + surcharge); add back applied
      // account credit so the invoice keeps its real total instead of collapsing
      // to the reduced cash amount while credit_applied remains.
      if (chargedTotal !== null) {
        fallbackInvoiceUpdates.total = Math.round((chargedTotal + (Number(lockedInvoice.credit_applied) || 0) + (Number(lockedInvoice.amount_paid) || 0)) * 100) / 100;
      }
      if (details.paymentMethod) fallbackInvoiceUpdates.payment_method = details.paymentMethod;
      if (details.cardBrand) fallbackInvoiceUpdates.card_brand = details.cardBrand;
      if (details.cardLastFour) fallbackInvoiceUpdates.card_last_four = details.cardLastFour;
      if (details.receiptUrl) fallbackInvoiceUpdates.receipt_url = details.receiptUrl;

      const invoiceLinkQuery = trx('invoices')
        .where({ id: lockedInvoice.id })
        .whereNotIn('status', INVOICE_TERMINAL_PAYMENT_STATUSES);
      if (!matchingAmbiguousAttempt) {
        invoiceLinkQuery.where(function activePaidIntentGuard() {
          this.whereNull('stripe_payment_intent_id')
            .orWhere({ stripe_payment_intent_id: piId });
        });
      }
      const invoiceLinked = await invoiceLinkQuery.update(fallbackInvoiceUpdates);
      if (!invoiceLinked) {
        throw new Error(`Invoice ${invoice.id} no longer matches PI ${piId}`);
      }
      fallbackLinkedInvoiceId = lockedInvoice.id;

      const metadataBaseAmount = Number(paymentIntent.metadata?.base_amount ?? invoiceAmountDue(invoice));
      const metadataCardSurcharge = Number(paymentIntent.metadata?.card_surcharge ?? 0);
      await trx('payments').insert({
        // OWNERSHIP COMES FROM THE LOCKED ROW, never the pre-lock read.
        // `invoice` was fetched BEFORE this transaction took FOR UPDATE on
        // it, so any writer that repoints invoices.customer_id — a customer
        // merge is the live one — can commit while we wait on that lock and
        // move the invoice to a different customer. Inserting
        // `invoice.customer_id` then attaches this payment to the PREVIOUS
        // owner: the invoice sits on one account and the money that settled
        // it on another, which reconciliation reads as both a missing
        // payment and an unexplained one. `lockedInvoice` is the post-wait
        // re-read, so it always names the invoice's CURRENT owner. No extra
        // lock is needed — settlement must never be blocked into failure by
        // one, and this ordering does not add any.
        customer_id: lockedInvoice.customer_id,
        processor: 'stripe',
        stripe_payment_intent_id: piId,
        stripe_charge_id: paymentIntent.latest_charge || null,
        payment_date: etDateString(),
        amount: chargedTotal ?? centsToDollars(paymentIntent.amount),
        base_amount_cents: Math.round(Number(paymentIntent.metadata?.base_amount || invoiceAmountDue(invoice)) * 100),
        surcharge_amount_cents: Math.round(Number(paymentIntent.metadata?.card_surcharge || 0) * 100),
        surcharge_rate_bps: Number(paymentIntent.metadata?.surcharge_rate_bps || 0),
        surcharge_policy_version: paymentIntent.metadata?.surcharge_policy_version || null,
        card_funding: paymentIntent.metadata?.card_funding || null,
        card_brand: details.cardBrand || null,
        status: 'paid',
        description: metadataCardSurcharge > 0
          ? `Invoice ${invoice.invoice_number} (includes $${metadataCardSurcharge.toFixed(2)} card processing fee)`
          : `Invoice ${invoice.invoice_number}`,
        receipt_url: details.receiptUrl || null,
        card_last_four: details.cardLastFour || null,
        metadata: JSON.stringify({
          invoice_id: invoice.id,
          stripe_receipt_url: details.receiptUrl || null,
          base_amount: metadataBaseAmount,
          card_surcharge: metadataCardSurcharge,
          charged_amount: chargedTotal ?? centsToDollars(paymentIntent.amount),
          payment_method: details.paymentMethod || paymentIntent.payment_method_types?.[0] || null,
          payment_state: 'paid',
          // Stripe's settlement moment, NOT this handler's run time — the
          // billing-cron pause veto compares this, so a delayed redelivery
          // of an old success (row created now) cannot pose as fresh money.
          settled_event_at: eventCreated ? new Date(eventCreated * 1000).toISOString() : null,
          // Payer ownership rides the ledger row: the pause veto and the
          // auto-clear both exclude payer-funded money by this marker — a
          // payer-billed invoice settling during a homeowner's failed retry
          // must not read as the homeowner's own tender.
          ...(lockedInvoice.payer_id ? { payer_id: lockedInvoice.payer_id } : {}),
        }),
      });
      if (matchingAmbiguousAttempt) {
        const attemptResolved = await trx('stripe_invoice_charge_attempts')
          .where({ id: matchingAmbiguousAttempt.id })
          .whereIn('status', ['claimed', 'ambiguous'])
          .whereNull('resolved_at')
          .update({
            status: 'succeeded',
            stripe_payment_intent_id: piId,
            amount: chargedTotal ?? centsToDollars(paymentIntent.amount),
            error_message: null,
            resolved_at: new Date(),
            updated_at: new Date(),
          });
        if (!attemptResolved) {
          throw new Error(`Ambiguous saved-card attempt ${matchingAmbiguousAttempt.id} no longer owns invoice ${invoice.id}`);
        }
        logger.info(`[stripe-webhook] Bound ambiguous saved-card attempt ${matchingAmbiguousAttempt.id} to succeeded PI ${piId}`);
      }
      logger.info(`[stripe-webhook] Inserted missing paid payment row for PI: ${piId}`);
      return null;
    });
    // Quarantined: no payments row exists for this PI on purpose, so the
    // invoice-paid update and the settlement effects below must not run.
    if (fallbackOutcome === QUARANTINED) return;
  }

  // A disputed chargeback owns this PI now — a late or reclaimed
  // succeeded event must not flip the dispute-reverted invoice back to
  // paid. (Dispute-won restores it via handleDisputeClosed.)
  const disputedPayment = await db('payments')
    .where({ stripe_payment_intent_id: piId, status: 'disputed' })
    .first();
  if (disputedPayment) {
    logger.warn(`[stripe-webhook] PI ${piId} has a disputed payment (${disputedPayment.id}) — skipping invoice-paid update from succeeded event`);
    return;
  }

  // Update invoices table
  const invoiceUpdates = {
    status: 'paid',
    // Money received by hand earlier (a part payment) is part of the bill this payment completes: total below carries it, and the column
    // resets because it holds money received on a still-open invoice. Both read the old row inside the one UPDATE.
    amount_paid: 0,
    paid_at: new Date().toISOString(),
    stripe_charge_id: paymentIntent.latest_charge || null,
  };
  // chargedTotal is CASH taken (amount due + surcharge); add back the row's own
  // applied account credit and part payments IN SQL (the matched invoice isn't in this outer scope)
  // so the invoice keeps its real total (credit + earlier parts + cash), not just the cash.
  if (chargedTotal !== null) {
    invoiceUpdates.total = db.raw('ROUND((? + COALESCE(credit_applied, 0) + COALESCE(amount_paid, 0))::numeric, 2)', [chargedTotal]);
  }
  if (details.paymentMethod) invoiceUpdates.payment_method = details.paymentMethod;
  if (details.cardBrand) invoiceUpdates.card_brand = details.cardBrand;
  if (details.cardLastFour) invoiceUpdates.card_last_four = details.cardLastFour;
  if (details.receiptUrl) invoiceUpdates.receipt_url = details.receiptUrl;
  let invoiceUpdated = await db('invoices')
    .where({ stripe_payment_intent_id: piId })
    .whereNotIn('status', INVOICE_TERMINAL_PAYMENT_STATUSES)
    .update(invoiceUpdates);
  if (fallbackLinkedInvoiceId && invoiceUpdated === 0) {
    invoiceUpdated = 1;
  }

  if (['claimed', 'ambiguous', 'succeeded'].includes(savedCardAttemptForTenderGuard?.status)
    && invoiceForTenderGuard) {
    const { resolveSettledInvoiceSavedCardChargeAttempt } = require('../services/stripe');
    const attemptResolved = await resolveSettledInvoiceSavedCardChargeAttempt({
      attemptId: savedCardAttemptForTenderGuard.id,
      invoiceId: invoiceForTenderGuard.id,
      customerId: invoiceForTenderGuard.customer_id,
      stripePaymentIntentId: piId,
      amount: chargedTotal,
    });
    if (attemptResolved) {
      logger.info(`[stripe-webhook] Repaired settled saved-card attempt ${savedCardAttemptForTenderGuard.id} for PI ${piId}`);
    }
  }

  if (await resolveOrphanSucceededPaymentIntentIfSettled(piId)) {
    logger.info(`[stripe-webhook] Cleared reconciled orphan fence for settled PI ${piId}`);
  }

  if (invoiceUpdated > 0) {
    logger.info(`[stripe-webhook] Updated ${invoiceUpdated} invoice(s) to paid for PI: ${piId}`);
    try {
      const paidInvoice = await db('invoices').where({ stripe_payment_intent_id: piId }).first();
      if (paidInvoice) {
        await require('../services/invoice-followups').stopOnPayment(paidInvoice.id)
          .catch((e) => logger.error(`[invoice-followups] stopOnPayment failed: ${e.message}`));
        await require('../services/annual-prepay-renewals').syncTermForInvoicePayment(paidInvoice);
      }
    } catch (e) {
      logger.error(`[stripe-webhook] annual prepay activation failed: ${e.message}`);
    }
  }
  // Complete any active payment plan on the settled invoice. OUTSIDE the
  // invoiceUpdated>0 gate (codex r1 P1): on a webhook retry the invoice is
  // already paid (invoiceUpdated=0), and the retry must still be able to
  // recover a plan flip that failed transiently on the first delivery.
  // THROWING variant (codex r2 P1): a swallowed DB error here would let the
  // outer handler stamp the event processed=true, and central idempotency
  // would then block every retry — the paid invoice keeps its active plan
  // forever. Propagating fails the event (500), so Stripe redelivers and the
  // idempotent helper (WHERE status='active') recovers.
  {
    const settledInvoice = await db('invoices')
      .where({ stripe_payment_intent_id: piId })
      .whereIn('status', ['paid', 'prepaid'])
      .first('id');
    if (settledInvoice) {
      await require('../services/payment-plans').completeActivePlansForInvoice(settledInvoice.id);
    }
  }
  // Awaited inline so the side effect runs inside the same processing
  // path as the webhook event row (processed=true is written by the
  // outer handler only after this returns). Run even when the invoice was
  // already paid so webhook retry after a mid-flight crash can recover.
  // ReviewService.create is idempotent by service_record_id.
  await closeOutVisitAfterPaidInvoice(piId);
  await scheduleReviewAfterPaidInvoice(piId);

  // ── Auto-send payment receipt (SMS + email) ───────────────
  //
  // Single source of truth for "payment succeeded → notify the customer."
  // Runs for every Stripe payment path (Payment Element on /pay/:token,
  // Tap to Pay, autopay charges, Payment Links, etc.).
  //
  // SMS: InvoiceService.sendReceipt() is idempotent against
  //   invoices.receipt_sent_at, so duplicate webhooks (Stripe retries on
  //   5xx) and the legacy /pay/:token/confirm fire-and-forget call won't
  //   double-send.
  // Email: sendReceiptEmail() with an idempotency key (`receipt_email_auto:
  //   {invoiceId}`) — the email_messages.idempotency_key unique index gives
  //   the same dedupe guarantee on the email side, without depending on
  //   receipt_sent_at (which only stamps after SMS).
  //
  // Channels run independently — a missing phone / missing email skips
  // that channel but the other still fires. The durable queue keeps a
  // retryable record instead of losing the send when Twilio/SendGrid or
  // this process hiccups after Stripe has already been acknowledged.
  // ── Card-present enrichment (Tap to Pay on iPhone) ─────────
  //
  // For card_present PIs the brand/last4/wallet live on the Charge's
  // payment_method_details, not on the PaymentIntent itself, and Stripe
  // doesn't include charges in the webhook event payload by default. We
  // fetch the charge and backfill payment_method / card_brand /
  // card_last_four on the invoice so the admin portal shows what the
  // customer actually tapped with (physical card vs Apple Pay wallet).
  //
  // Fire-and-forget — the invoice is already marked paid above, enrichment
  // is display metadata only. A missing charge fetch or a schema change in
  // Stripe's response should never leave an unpaid invoice.
  //
  // Guard on payment_method_types to skip the ACH / online-card paths that
  // the existing handler below already covers. The tap_to_pay metadata tag
  // is belt-and-suspenders in case Stripe ever ships a PI with multiple
  // method types that includes card_present but isn't actually our flow.
  const isCardPresent =
    paymentIntent.payment_method_types?.includes('card_present') ||
    paymentIntent.metadata?.source === 'tap_to_pay';
  if (isCardPresent && paymentIntent.latest_charge) {
    try {
      const stripe = getStripe();
      if (!stripe) throw new Error('Stripe SDK not configured');
      const charge = await stripe.charges.retrieve(paymentIntent.latest_charge);
      const cp = charge?.payment_method_details?.card_present;
      if (cp) {
        // wallet.type: 'apple_pay' | 'google_pay' | null (null = physical
        // card tapped). We record apple_pay / google_pay verbatim so the
        // admin portal can show "Apple Pay — Visa •4242" vs plain
        // "Visa •4242". Default to 'card_present' so we never overwrite
        // with an empty string.
        const walletType = cp.wallet?.type || null;
        const paymentMethod = walletType || 'card_present';
        const cardBrand = cp.brand || null;           // visa / mastercard / amex / discover / etc
        const cardLastFour = cp.last4 || null;        // 4 chars; last4 of DPAN for wallets

        await db('invoices')
          .where({ stripe_payment_intent_id: piId })
          .update({
            payment_method: paymentMethod,
            card_brand: cardBrand,
            card_last_four: cardLastFour,
          });
        logger.info(
          `[stripe-webhook] card_present enriched PI ${piId}: ${paymentMethod} ${cardBrand || '?'} •${cardLastFour || '????'}`,
        );
      } else {
        logger.warn(`[stripe-webhook] card_present PI ${piId} had no card_present details on charge`);
      }
    } catch (err) {
      logger.error(`[stripe-webhook] card_present enrichment failed for ${piId}: ${err.message}`);
    }
  }

  // ACH-success failure-state reset — extracted to
  // resetAchFailureStateForSucceededIntent so the combined succeeded
  // handler runs it too (codex #3427 r3 P1): the reset must precede the
  // save-card mirror or enrollConsentedMethod refuses a bank method the
  // clearing debit just proved collectible.
  await resetAchFailureStateForSucceededIntent(paymentIntent);

  // ── Save payment method on the customer if they opted in ─────
  // Extracted to mirrorSavedMethodForSucceededIntent so the combined
  // full-balance succeeded handler runs the SAME post-settlement
  // save/consent/enroll behavior (codex #3427 r2 P1) — an ACH combined
  // payment whose /consent deferred enrollment would otherwise clear
  // with the consented method unenrolled forever.
  await mirrorSavedMethodForSucceededIntent(paymentIntent);

  const paidInvoice = await db('invoices')
    .where({ stripe_payment_intent_id: piId })
    .where({ status: 'paid' })
    .first();
  if (paidInvoice) {
    await ReceiptDeliveryQueue.enqueueReceiptDelivery({
      invoiceId: paidInvoice.id,
      stripePaymentIntentId: piId,
      source: 'stripe_webhook',
      // Receipt provenance from the PI's machine markers: customer
      // payments' receipts send at any hour; autopay/sweep/no-show
      // receipts hold for the window (owner ruling 2026-08-29 + Codex P1).
      customerInitiated: await isCustomerInitiatedPaymentIntent(paymentIntent),
    });
    ReceiptDeliveryQueue.scheduleReceiptDeliveryDrain({ delayMs: 3000, limit: 5 });
    await reconcileSetupFeeAlertsForInvoices([paidInvoice]);
  }

  // ── Bell + push for the admin team ──
  //
  // Fire-and-forget via Promise.catch (NOT awaited) so the webhook 2xx
  // is not gated on notification fan-out. triggerNotification does a
  // DB read for active admins + per-user prefs + sequential
  // webpush.sendNotification calls per push subscription — awaiting it
  // inline could push the webhook past Stripe's timeout and trigger
  // retry storms even though the core payment writes already committed
  // (codex P1 on PR #534). Emit only when the PI is bound to one of
  // our invoices — otherwise there's nothing to deep-link into.
  //
  // Dedupe: Stripe's at-least-once delivery + multi-event flows (a
  // single real payment can produce `payment_intent.succeeded` AND
  // `charge.succeeded` with distinct event.id values) mean the
  // existing event.id-keyed dedupe in stripe_webhook_events doesn't
  // catch duplicates at the PAYMENT INTENT level. The
  // stripe_payment_notification_log table claims (PI, outcome) atomically
  // via INSERT ... ON CONFLICT DO NOTHING — only the first claimer fires.
  notifyPaymentSuccess(paymentIntent).catch((err) => {
    logger.warn(`[stripe-webhook] payment_succeeded notify failed: ${err.message}`);
  });
}

/**
 * ACH-success failure-state reset for a succeeded PaymentIntent —
 * shared by the single-invoice and combined succeeded handlers. Body
 * moved verbatim from handlePaymentIntentSucceeded; must run BEFORE
 * the save-card mirror (see the inline ordering comment).
 */
async function resetAchFailureStateForSucceededIntent(paymentIntent) {
  const piId = paymentIntent.id;
  // If ACH payment succeeded, resolve any pending ACH failures for this
  // customer. ORDER MATTERS: this reset must run BEFORE the save-card
  // mirror below — a required-save customer paying by bank from a
  // previously blocked account (ach_status needs_verification/suspended)
  // has just proven the account collects, and enrollConsentedMethod
  // refuses bank targets while ach_status is unhealthy. Resetting first
  // means the enrollment attempt sees the healthy state; the old
  // reset-after ordering left the debit cleared but the method
  // saved-only with no second enrollment attempt (Codex #2507 round-6).
  const pmType = paymentIntent.payment_method_types?.[0] || paymentIntent.last_payment_error?.payment_method?.type;
  if (pmType === 'us_bank_account') {
    try {
      const payment = await db('payments').where({ stripe_payment_intent_id: piId }).first();
      if (payment?.customer_id) {
        // Third-party Bill-To: a payer/AP bank transfer clearing must not
        // reactivate the homeowner's suspended/needs-verification ACH state —
        // the payer's payment row sits under the service customer's id but is
        // not the homeowner's bank account. (Symmetric to the handleAchFailure
        // guard.)
        const { skipHomeownerAchReason } = await resolveAchInvoice(paymentIntent, payment);
        if (skipHomeownerAchReason) {
          logger.info(`[stripe-webhook] ACH success (PI ${piId}, ${skipHomeownerAchReason}) — not resetting homeowner ACH state`);
        } else {
          await db('ach_failure_log')
            .where({ customer_id: payment.customer_id, resolved: false })
            .update({ resolved: true, resolution: 'retry_success' })
            .catch(() => {});
          await db('customers').where({ id: payment.customer_id })
            .update({ ach_status: 'active', ach_failure_count: 0 })
            .catch(() => {});
          logger.info(`[stripe-webhook] ACH success — reset failure state for customer ${payment.customer_id}`);
        }
      }
    } catch { /* non-critical */ }
  }
}

/**
 * Save-card mirror + consent-gated autopay enrollment for a succeeded
 * PaymentIntent — shared by the single-invoice and combined succeeded
 * handlers. Body moved verbatim from handlePaymentIntentSucceeded;
 * see the inline comments for the full contract. Throws so the caller
 * 500s and Stripe retries (idempotent end to end).
 */
async function mirrorSavedMethodForSucceededIntent(paymentIntent) {
  const piId = paymentIntent.id;
  // ── Save payment method on the customer if they opted in ─────
  //
  // When the /pay/:token page sets `setup_future_usage: 'off_session'`
  // on the PI (customer ticked "Save this card on file"), Stripe attaches
  // the pm to the Stripe customer automatically on success. We still need
  // to mirror it into our payment_methods table so the rest of the
  // system (admin Card on File, portal card list, and later explicit
  // autopay selection) can see it.
  //
  // Also back-fills the payment_method_id FK on any consent rows that
  // were recorded before this webhook landed.
  if (
    paymentIntent.metadata?.save_card_opt_in === 'true' &&
    paymentIntent.setup_future_usage &&
    paymentIntent.payment_method &&
    paymentIntent.metadata?.waves_customer_id
  ) {
    const wavesCustomerId = paymentIntent.metadata.waves_customer_id;
    const stripePmId = paymentIntent.payment_method;
    try {
      const StripeService = require('../services/stripe');
      const ConsentService = require('../services/payment-method-consents');
      // Check if we already saved this pm (e.g. from a duplicate webhook)
      const existing = await db('payment_methods').where({ stripe_payment_method_id: stripePmId }).first();
      let currentAutopayMethod = await db('payment_methods')
        .where({
          customer_id: wavesCustomerId,
          processor: 'stripe',
          is_default: true,
          autopay_enabled: true,
        })
        .whereNotNull('stripe_payment_method_id')
        .first('id', 'method_type');
      // A default ACH method only counts as "in charge" while the customer's
      // bank state is healthy: customerOnAutopay rejects ach_status
      // needs_verification/suspended (card-only fallback), so deferring to an
      // unhealthy ACH default would save the newly consented signup tender as
      // non-default and point the customer at a method collection refuses —
      // the visit would never auto-charge (Codex round-5 P1). Same predicate
      // as customerOnAutopay: a non-empty, non-'active' ach_status blocks
      // bank methods only. Bank rows carry either alias ('ach' from manual
      // entry, 'us_bank_account' from Stripe's pm.type) — match both, like
      // chargeInvoiceWithSavedCard.
      if (['ach', 'us_bank_account'].includes(currentAutopayMethod?.method_type)) {
        const achRow = await db('customers').where({ id: wavesCustomerId }).first('ach_status');
        if (achRow?.ach_status && achRow.ach_status !== 'active') {
          currentAutopayMethod = null;
        }
      }
      // Autopay enrollment is CONSENT-gated, not billing-mode-gated (owner
      // ruling 2026-07-09: Auto Pay is enabled for every customer who saves
      // a method, regardless of per-app / prepay / monthly) — and the gate
      // is the immutable payment_method_consents ROW, never PI metadata
      // alone (Codex #2507 P1 round-2): if the browser's consent POST never
      // lands (closed tab, network failure), enabling off-session charges
      // from metadata would leave us charging with no authorization
      // snapshot on file. The race runs BOTH directions and both are
      // covered: consent row first → this webhook enrolls below; webhook
      // first → the method is saved card-on-file only and the /consent
      // endpoint completes enrollment when it records the row
      // (enrollConsentedMethod is shared + idempotent). billing_mode only
      // decides WHAT charges the method (per-visit completion, annual
      // renewal, or the monthly cron).
      let signupBillingMode = null;
      try {
        const custRow = await db('customers')
          .where({ id: wavesCustomerId })
          .first('billing_mode');
        signupBillingMode = custRow?.billing_mode || null;
      } catch (modeErr) { /* billing_mode column absent — log detail only */ }
      let saved = existing;
      if (!saved) {
        // ANY tender saves (owner ruling 2026-07-09: capture a payment
        // method at signup — card or bank): chargeInvoiceWithSavedCard
        // locks the PI to the saved method's family, and the ach_status
        // guard in customerOnAutopay handles unhealthy bank accounts.
        // Saved autopay-OFF; the consent-row check below enrolls. Default
        // claim keeps the round-5 semantics: only when no healthy
        // incumbent is in charge.
        saved = await StripeService.savePaymentMethod(wavesCustomerId, stripePmId, {
          enableAutopay: false,
          makeDefault: !currentAutopayMethod,
        });
      }
      await ConsentService.linkPaymentMethodId(stripePmId, saved.id);
      // Ownership guard: `existing` was looked up by pm id alone — never
      // enroll a method that belongs to another customer (Codex round-2
      // short-circuit note).
      if (!existing || existing.customer_id === wavesCustomerId) {
        // Opt-out anchor for enrollConsentedMethod, resolved BEFORE any
        // backfill below: a PRE-EXISTING consent row captures the customer's
        // actual save-card election (which can postdate PI mint —
        // /update-amount flips an already-minted PI to save-card). A row
        // THIS webhook is about to backfill would carry TODAY's timestamp,
        // days after the customer authorized, and would erase an opt-out
        // made in between (Codex r2 P1). Anchor on the NEWEST of
        // PI-creation and any prior consent: covers the late-flip case
        // (prior consent newer than mint), the ACH micro-deposit backfill
        // (no prior row → PI time), and a stale pre-v8 row beside a fresh
        // election (PI time newer). Lookup failure falls back to PI time —
        // toward the guard, never past it.
        let authorizedAt = paymentIntent.created ? new Date(paymentIntent.created * 1000) : null;
        try {
          const priorConsent = await db('payment_method_consents')
            .where({ customer_id: wavesCustomerId, stripe_payment_method_id: stripePmId })
            .orderBy('created_at', 'desc')
            .first('created_at');
          if (priorConsent?.created_at) {
            const consentAt = new Date(priorConsent.created_at);
            if (!authorizedAt || consentAt > authorizedAt) authorizedAt = consentAt;
          }
        } catch (lookupErr) {
          logger.warn(`[stripe-webhook] consent-time lookup failed for pm ${stripePmId}: ${lookupErr.message}`);
        }
        const mirrorNeedsConsentRow = !(await ConsentService.hasConsentFor(wavesCustomerId, stripePmId));
        // A consent row is created here only under the opt-in's OWN stamp of
        // the consent text version the minting tab rendered (/setup and
        // /update-amount write it beside save_card_opt_in — codex #5434 r1
        // P1). A stale or absent stamp means the customer read older copy:
        // the method stays mirrored but unconsented and unenrolled, and the
        // office is asked to re-collect the authorization.
        if (mirrorNeedsConsentRow
          && !(await ConsentService.deferredCaptureConsentVersionCurrent(paymentIntent, { context: 'pay-page save mirror', customerId: wavesCustomerId }))) {
          return;
        }
        if (mirrorNeedsConsentRow) {
          // Record the consent snapshot SERVER-SIDE — same recipe as the
          // covered_capture webhook (Codex #2507 round-7 P1): for an ACH
          // micro-deposit signup, confirmPayment returned requires_action
          // so the browser never posted /consent (that endpoint refuses
          // non-processing/succeeded PIs), and by the time this succeeded
          // event arrives days later there is no browser left to post it —
          // deferring would leave a required-save signup paid with the
          // method saved-but-unenrolled forever. The round-2 gate stands:
          // enrollment still requires the immutable consent ROW — it is
          // CREATED here from the Stripe-signed artifact (save_card_opt_in
          // + setup_future_usage written together by the controlled /setup
          // and /update-amount paths, and the customer confirmed that PI),
          // never inferred at charge time.
          // (written inside the ownership transaction below)
        }
        const { enrollConsentedMethod } = require('../services/autopay-enrollment');
        // Invoice visit scope for the in-lock payer check (#3395 r14 P1):
        // the PI belongs to an invoice — a self_pay_override visit on a
        // payer-billed account must still enroll. Best-effort: a lookup
        // miss falls to the account scope (toward refusing — fail closed).
        let mirrorScopeSsId = null;
        let mirrorInvoiceId = null;
        let mirrorInvoiceIds = [];
        try {
          const scope = await resolveMirrorInvoiceScope(paymentIntent, piId);
          mirrorScopeSsId = scope.mirrorScopeSsId;
          mirrorInvoiceId = scope.mirrorInvoiceId;
          mirrorInvoiceIds = scope.mirrorInvoiceIds;
        } catch (scopeErr) {
          // FAIL CLOSED (Codex #4311 r47 P1): without the invoice id the
          // transaction below skips invoicePayerOwnedNow and the enrollment
          // has no invoice to judge, so a withdrawal caused by a payer on a
          // SIBLING packet member would be invisible and the homeowner could
          // be enrolled for AP-owned debt. Throwing leaves the event
          // unacknowledged; Stripe redelivers and the lookup is retried.
          logger.error(`[stripe-webhook] invoice scope lookup failed for PI ${piId} — not enrolling without the ownership fence: ${scopeErr.message}`);
          throw scopeErr;
        }
        // ONE TRANSACTION for the authorization and the enrollment (local
        // audit on r46, the rule every other save-a-method path now follows):
        // committing consent first left it recorded when a Bill-To withdrawal
        // landed before the enrollment refused. This rail has no request to
        // answer, so a refusal simply leaves nothing behind.
        const MIRROR_PAYER_BILLED_ROLLBACK = Symbol('mirror_payer_billed_rollback');
        let mirrorEnrollment = null;
        try {
          await db.transaction(async (trx) => {
            // Lock all invoices on this PI (anchor + combined allocation, sorted)
            // BEFORE customer (billing lock order), then check chemical-review
            // hold and payer ownership before recording consent or enrolling Auto Pay.
            if (await webhookInvoiceRefusesEnrollment(trx, mirrorInvoiceId, wavesCustomerId, { extraInvoiceIds: mirrorInvoiceIds })) {
              throw MIRROR_PAYER_BILLED_ROLLBACK;
            }
            if (mirrorNeedsConsentRow) {
              await ConsentService.recordConsent({
                customerId: wavesCustomerId,
                paymentMethodId: saved.id,
                stripePaymentMethodId: stripePmId,
                source: 'pay_page',
                methodType: saved.method_type || 'card',
                database: trx,
              });
            }
            mirrorEnrollment = await enrollConsentedMethod({
              customerId: wavesCustomerId,
              paymentMethodId: saved.id,
              source: 'save_card_consent',
              details: { billing_mode: signupBillingMode },
              authorizedAt,
              scheduledServiceId: mirrorScopeSsId,
              invoiceId: mirrorInvoiceId,
              dbh: trx,
            });
            if (mirrorEnrollment?.reason === 'payer_billed') throw MIRROR_PAYER_BILLED_ROLLBACK;
          });
          // Savepoint mode hands the confirmation email back for after commit.
          if (typeof mirrorEnrollment?.sendEnrollmentConfirmation === 'function') {
            await mirrorEnrollment.sendEnrollmentConfirmation();
          }
        } catch (mirrorErr) {
          if (mirrorErr !== MIRROR_PAYER_BILLED_ROLLBACK) throw mirrorErr;
          logger.warn(`[stripe-webhook] save-card mirror for PI ${piId} — invoice ${mirrorInvoiceId} is billed to a third-party payer; no consent recorded, no enrollment`);
        }
      }
      if (!existing) {
        PaymentLifecycleEmail.sendPaymentMethodUpdated({
          customerId: wavesCustomerId,
          newPaymentMethodId: saved.id,
          updatedAt: saved.created_at || new Date(),
          idempotencyKey: `payment.method_updated:${wavesCustomerId}:${saved.id}:save_card_opt_in`,
        }).catch((emailErr) => {
          logger.warn(`[stripe-webhook] Save-card email failed for PI ${piId}: ${emailErr.message}`);
        });
      }
      logger.info(`[stripe-webhook] Save-card opt-in persisted: pm ${stripePmId} → payment_methods ${saved.id}`);
    } catch (err) {
      // Re-throw so the dispatcher 500s and Stripe retries (Codex #2507
      // round-7 P1): for micro-deposit ACH signups THIS event is the only
      // completion path (no browser returns days later), so a swallowed
      // transient error would leave the signup paid with nothing
      // enrolled, permanently. Every step above is idempotent
      // (lookup-first save, hasConsentFor-gated consent, idempotent
      // enrollment) and the payment settle earlier in this handler is
      // status-guarded, so the retry re-runs safely.
      logger.error(`[stripe-webhook] Save-card persist failed for PI ${piId} (pm ${stripePmId}) — rethrowing for Stripe retry: ${err.message}`);
      throw err;
    }
  }
}

// Invoice issued ⇒ visit completed (owner ruling 2026-09-07, behind
// GATE_INVOICE_ISSUED_CLOSES_VISIT): a card or bank payment is money received
// for the visit the invoice bills, the same proof the cash, check and
// reconcile rails already close on. Before 2026-10-04 this rail never asked,
// so an office card-on-file charge or a pay-link payment left its visit open.
// Every Stripe invoice payment lands here (the office charge, the pay page,
// Auto Pay, a cleared bank debit), so this is the one call for all of them.
// The closeout decides whether the visit may close (an unstarted visit today
// is a prepayment and stays open); a visit already completed refuses quietly.
// A refusal, or a failure the closeout AUDITED, ends here: the visit stays
// open and the daily paid-invoice sweep retries what is retryable. An outcome
// with NO audit row (the invoice read here, an early read inside the
// closeout, or the audit write itself) leaves nothing durable behind, and
// that sweep only acts on an audit row — so it goes back to Stripe for
// redelivery, like an unrecorded review enrollment below. The settle above is
// status-guarded and the closeout is idempotent, so the retry re-runs safely.
// Runs BEFORE the review step, like the reconcile route — the review
// enrollment reads the record this closeout links.
async function closeOutVisitAfterPaidInvoice(piId, { invoiceId = null } = {}) {
  let out;
  try {
    const paid = await db('invoices')
      .where(invoiceId ? { id: invoiceId } : { stripe_payment_intent_id: piId })
      .whereIn('status', ['paid', 'prepaid'])
      .first('id');
    if (!paid) return;
    const { closeOutVisitForIssuedInvoice } = require('../services/invoice-issued-closeout');
    out = await closeOutVisitForIssuedInvoice({ invoiceId: paid.id, trigger: 'paid' });
  } catch (err) {
    logger.error(`[stripe-webhook] Paid-invoice visit closeout failed for PI ${piId} — rethrowing for Stripe retry: ${err.message}`);
    throw err;
  }
  // ANY outcome that left the visit open without its audit row — a failure
  // or a refusal alike: the sweep cannot tell a refusal of the moment
  // (timer running, day not passed) from a final one without the row.
  if (out && !out.closed && out.audited === false) {
    logger.error(`[stripe-webhook] Paid-invoice visit closeout for PI ${piId} left its visit open (${out.reason}) with no audit row — rethrowing for Stripe retry`);
    throw new Error(`paid-invoice visit closeout (${out.reason}) was not recorded for retry`);
  }
}

async function scheduleReviewAfterPaidInvoice(piId, { invoiceId = null } = {}) {
  try {
    // A combined PI settles several invoices at once — callers pass each
    // settled invoiceId explicitly; the PI-keyed .first() remains for the
    // single-invoice path.
    const paidInvoice = await db('invoices')
      .where(invoiceId ? { id: invoiceId } : { stripe_payment_intent_id: piId })
      .select('id', 'customer_id', 'service_record_id', 'invoice_number')
      .first();
    if (!paidInvoice?.customer_id || !paidInvoice?.service_record_id) return;

    // Shared guards + enrollment (also used by the admin record-payment path
    // for off-Stripe settlements): honors the completion's requestReview
    // intent + visit outcome, dedupes/idempotent under webhook retries.
    const ReviewService = require('../services/review-request');
    const outcome = await ReviewService.enrollForPaidInvoice(paidInvoice, { source: 'stripe_webhook' });
    if (outcome.enrolled) {
      logger.info(`[stripe-webhook] Queued review outreach after invoice ${paidInvoice.invoice_number || paidInvoice.id} payment`);
    } else if (outcome.retryable && outcome.recorded === false) {
      // Nothing durable holds the packet's review for recovery (the reopen
      // itself failed): this paid event is the only signal, so it goes back
      // to Stripe for redelivery. The settle above is status-guarded and the
      // enrollment idempotent, so the retry re-runs safely.
      const lost = new Error(`review enrollment for invoice ${paidInvoice.id} was not recorded for recovery: ${outcome.error}`);
      lost.reviewNotRecorded = true;
      throw lost;
    }
  } catch (err) {
    if (err.reviewNotRecorded) {
      logger.error(`[stripe-webhook] ${err.message} — rethrowing for Stripe retry (PI ${piId})`);
      throw err;
    }
    logger.error(`[stripe-webhook] Paid-invoice review request schedule failed for PI ${piId}: ${err.message}`);
  }
}

async function notifyPaymentSuccess(paymentIntent) {
  const piId = paymentIntent.id;
  // Successes are one-shot per PI — attempt_id is a constant so the
  // dedupe semantics here are identical to the original (PI, outcome)
  // key. The attempt_id column exists for the failure path's per-charge
  // granularity (codex P1 follow-up to #546).
  const claim = await db.raw(
    `INSERT INTO stripe_payment_notification_log (payment_intent_id, outcome, attempt_id)
     VALUES (?, ?, ?)
     ON CONFLICT (payment_intent_id, outcome, attempt_id) DO NOTHING
     RETURNING payment_intent_id`,
    [piId, 'succeeded', 'one_shot']
  );
  if (claim.rowCount === 0) {
    logger.info(`[stripe-webhook] payment_succeeded notification already dispatched for PI ${piId}, skipping`);
    return;
  }
  const paidInvoice = await db('invoices').where({ stripe_payment_intent_id: piId }).first();
  if (!paidInvoice?.customer_id) return;
  await require('../services/tech-billing').alertTappedPrepay(paymentIntent, paidInvoice);
  const customer = await db('customers').where({ id: paidInvoice.customer_id }).first();
  await triggerNotification('payment_succeeded', {
    amount: (paymentIntent.amount_received || paymentIntent.amount || 0) / 100,
    customerName: customerLabel(customer),
    invoiceId: paidInvoice.id,
  });
}

/**
 * Arm the billing-cron retry ladder for an async monthly-autopay bounce.
 *
 * ACH autopay charges record status 'processing' at initiation
 * (services/stripe.js maps every non-succeeded PI to 'processing'), so
 * processMonthlyBilling sees success and its synchronous catch — the only
 * place that arms payments.retry_count / next_retry_at — never runs. When
 * the bank return lands days later as payment_intent.payment_failed, this
 * handler is the only place that knows the month is still uncollected.
 * Arm the SAME ladder the cron's catch arms (first rung at
 * RETRY_DELAYS_DAYS[0] days) so processPaymentRetries() picks the row up
 * and applies its full suppression-guard set (already-collected, annual
 * prepay coverage, billing-mode, autopay disabled/paused, pending prepay,
 * ambiguous-outcome).
 *
 * Guards:
 * - monthly_autopay PIs only (metadata stamped by chargeMonthly). Never
 *   invoice-linked PIs: that lane reopens the invoice and dunning
 *   collects, so arming here too would double-collect the same balance.
 * - only rows still 'processing' when the bounce arrived (the async
 *   success-at-initiation lane). Synchronously-failed rows were armed by
 *   the cron's catch; touching them would reset a live ladder.
 * - 3-attempt bound: each sweep rung mints a FRESH payments row and
 *   supersedes the bounced original, so the ladder position is
 *   reconstructed from the obligation month's prior failed attempts using
 *   the sweep's own matcher shape (metadata billed_month first,
 *   payment_date window + description marker as the legacy fallback). At
 *   3+ prior attempts the ladder is exhausted — mirrors the sweep's
 *   retry_count < 3 window; by then handleAchFailure's escalation has
 *   suspended ACH and, with a card on file, repointed autopay at it.
 */
async function armMonthlyAutopayRetryForAsyncFailure(paymentIntent, processingRow) {
  const piId = paymentIntent.id;
  if (paymentIntent.metadata?.type !== 'monthly_autopay') return;
  if (!processingRow || processingRow.superseded_by_payment_id || processingRow.next_retry_at) return;

  // Explicit invoice guard (belt over the metadata check): an
  // invoice-linked PI re-collects through invoice reopen + dunning,
  // never through this ladder. The lookup FAILS CLOSED (Codex #2822 P1):
  // a transient DB error must never read as "invoice-less" — that would
  // arm this ladder for a PI whose invoice lane also re-collects,
  // double-collecting the same balance. Let it propagate: this runs
  // before the failed flip, so the webhook 500s, Stripe redelivers, and
  // the row is still 'processing' when the retry re-runs the arming.
  const linkedInvoice = await db('invoices')
    .where({ stripe_payment_intent_id: piId })
    .first();
  if (linkedInvoice) {
    logger.info(`[stripe-webhook] PI ${piId} is invoice-linked — invoice lane re-collects, not arming autopay retry`);
    return;
  }

  let rowMeta = {};
  try {
    rowMeta = processingRow.metadata
      ? (typeof processingRow.metadata === 'string' ? JSON.parse(processingRow.metadata) : processingRow.metadata)
      : {};
  } catch (e) { /* unparseable legacy metadata — fall through to payment_date */ }
  // Month-of-obligation key (same driver-shape handling as billing-cron's
  // monthKeyOf: DATE columns arrive as Date or 'YYYY-MM-DD' string).
  const pd = processingRow.payment_date;
  const pdIso = pd instanceof Date
    ? (Number.isNaN(pd.getTime()) ? '' : pd.toISOString())
    : String(pd || '');
  const obligationMonth = rowMeta.billed_month
    || (/^\d{4}-\d{2}/.test(pdIso) ? pdIso.slice(0, 7) : null);

  // Ladder position = prior failed attempts for the same obligation month.
  let priorAttempts = 0;
  if (obligationMonth) {
    const [obYear, obMonth] = obligationMonth.split('-').map(Number);
    const obStart = `${obligationMonth}-01`;
    const obLastDay = new Date(Date.UTC(obYear, obMonth, 0)).getUTCDate();
    const obEnd = `${obligationMonth}-${String(obLastDay).padStart(2, '0')}`;
    priorAttempts = Number((await db('payments')
      .where({ customer_id: processingRow.customer_id, status: 'failed' })
      .whereNot({ id: processingRow.id })
      // A collections-hold placeholder never reached Stripe: not an attempt.
      .modify((q) => require('../services/collections/collection-hold').excludeNeverAttemptedHoldDeferrals(q))
      .where(function () {
        this.whereRaw("metadata->>'billed_month' = ?", [obligationMonth])
          .orWhere(function () {
            this.whereRaw("(metadata IS NULL OR metadata->>'billed_month' IS NULL)")
              .andWhere('payment_date', '>=', obStart)
              .andWhere('payment_date', '<=', obEnd)
              .andWhere('description', 'like', '%WaveGuard Monthly%');
          });
      })
      .count('* as cnt')
      .first())?.cnt || 0);
  }

  const { allowAsyncBounceRetry } = require('../services/ach-async-bounce-policy');
  const retryDecision = await allowAsyncBounceRetry({ paymentIntent, processingRow, obligationMonth, priorAttempts, db });
  if (!retryDecision.allow) return;

  // Lazy require: pulls only the cadence constant, keeping the cron
  // machinery out of this module's load path.
  const { RETRY_DELAYS_DAYS } = require('../services/billing-cron');
  const retryAt = new Date();
  retryAt.setDate(retryAt.getDate() + (RETRY_DELAYS_DAYS?.[0] ?? 2));

  // whereNull guards make this idempotent under webhook redelivery and
  // keep it from clobbering a ladder some other path armed first.
  const armPatch = {
    retry_count: priorAttempts,
    next_retry_at: retryAt.toISOString(),
    ...(retryDecision.achRetryCount != null
      ? { metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ ach_retry_count: retryDecision.achRetryCount })]) }
      : {}),
  };
  const armed = await db('payments')
    .where({ id: processingRow.id })
    .whereNull('superseded_by_payment_id')
    .whereNull('next_retry_at')
    .update(armPatch);
  if (armed > 0) {
    const { logAutopay } = require('../services/autopay-log');
    await logAutopay(processingRow.customer_id, 'charge_failed', {
      amountCents: Math.round(parseFloat(processingRow.amount) * 100) || null,
      paymentId: processingRow.id,
      details: {
        source: 'autopay_async_bounce',
        stripe_payment_intent_id: piId,
        billed_month: obligationMonth,
        retry_count: priorAttempts,
        next_retry_at: retryAt.toISOString(),
      },
    }).catch(() => {});
    logger.info(`[stripe-webhook] Armed autopay retry for payment ${processingRow.id} (PI ${piId}) — rung ${priorAttempts}, next retry ${retryAt.toISOString()}`);
  }
}

/**
 * payment_intent.payment_failed — Update to failed, log failure reason
 */
async function handlePaymentIntentFailed(paymentIntent, eventId, eventCreated = null) {
  const piId = paymentIntent.id;
  if (paymentIntent.metadata?.waves_statement_id) {
    await handleStatementPaymentIntentEvent(paymentIntent, 'failed');
    return;
  }
  const failureMessage = paymentIntent.last_payment_error?.message || 'Unknown failure';
  const failureCode = paymentIntent.last_payment_error?.code || null;
  // Friendly version for human-facing surfaces (bell + push). Raw Stripe
  // strings like "The provided PaymentMethod has failed authentication.
  // You can provide payment_method_data or a new PaymentMethod to attempt
  // to fulfill this PaymentIntent again." are developer messages and
  // unreadable in a notification banner. We keep the raw text in
  // payments.failure_reason / ach_failure_log.failure_reason for
  // diagnostics; only the bell body uses the friendly version.
  const { adminStripeFailureReason } = require('../utils/stripe-admin-reason');
  const adminFailureReason = paymentIntent.last_payment_error
    ? adminStripeFailureReason(paymentIntent.last_payment_error, paymentIntent)
    : 'Payment could not be completed.';

  logger.warn(`[stripe-webhook] PaymentIntent failed: ${piId} — ${failureMessage}`);

  // Captured BEFORE the failed flip below: the async-bounce arming path
  // must distinguish a success-at-initiation row (ACH records
  // 'processing' at initiation, so the monthly cron saw success) from a
  // synchronously-failed charge whose ladder the cron's catch already
  // armed — after the flip the two are indistinguishable.
  const processingRowBeforeFailure = await db('payments')
    .where({ stripe_payment_intent_id: piId, status: 'processing' })
    .first();

  // Arm re-collection for invoice-less monthly-autopay async bounces.
  // Runs before the status flip so a throw later in this handler (which
  // 500s the webhook for redelivery) can't strand the obligation: on
  // redelivery the row is still 'processing' and this re-runs; once
  // armed, the whereNull guards make it a no-op.
  await armMonthlyAutopayRetryForAsyncFailure(paymentIntent, processingRowBeforeFailure);

  // Stale-failure guard for COMBINED PIs (codex r20 P1): the reusable PI
  // is retried after an ACH bounce, and a newer processing delivery can
  // have already moved every row/invoice back to 'processing' before an
  // OLDER failure delivery lands — the row-status terminal guard below
  // can't see that ('processing' isn't terminal). Verify against the LIVE
  // intent, exactly like the processing handler's freshness check; a
  // still-moving replacement debit makes this failure event a no-op.
  // Fail CLOSED: an unreadable PI throws so Stripe redelivers.
  if (require('../services/pay-combined').isCombinedPiMetadata(paymentIntent.metadata)) {
    const freshFailStripe = getStripe();
    // Fail CLOSED on a missing Stripe client (codex r35 P1): skipping the
    // freshness check would apply an UNVERIFIED stale failure — marking
    // rows failed and reopening invoices while a newer attempt on the
    // reusable PI may be live. Throw so Stripe retries the event.
    if (!freshFailStripe) {
      throw new Error(`Combined payment_failed for PI ${piId} cannot be freshness-checked (Stripe client unavailable); retry`);
    }
    {
      const currentFailIntent = await freshFailStripe.paymentIntents.retrieve(piId);
      if (['processing', 'succeeded', 'requires_capture'].includes(currentFailIntent.status)
        // A NEWER attempt awaiting microdeposit verification is also live
        // (codex r31 P2): the customer switched to ACH after the old
        // failure — running the stale failure would ledger-fail rows and
        // notify the customer while their bank verification stands.
        || (currentFailIntent.status === 'requires_action'
          && currentFailIntent.next_action?.type === 'verify_with_microdeposits')) {
        logger.warn(`[stripe-webhook] stale combined payment_failed for PI ${piId} — current status is ${currentFailIntent.status}${currentFailIntent.next_action?.type ? ` (${currentFailIntent.next_action.type})` : ''}; skipping ledger revert`);
        return;
      }
    }
  }

  // Terminal-status guard: Stripe doesn't guarantee event ordering, and
  // pay-page PIs are reused across attempts — a late-delivered
  // payment_failed from attempt 1 must not demote a row that attempt 2's
  // succeeded event (or a refund/dispute) already settled.
  await db('payments')
    .where({ stripe_payment_intent_id: piId })
    .whereNotIn('status', ['paid', 'refunded', 'disputed'])
    .update(require('../services/stripe-decline-metadata').buildPaymentFailedUpdate(db, paymentIntent, failureMessage, failureCode));

  // A combined full-balance PI (payIncludeBalance) is stamped on EVERY
  // allocated invoice, so the processing revert walks all rows carrying
  // this PI — a single-row revert would strand the siblings in
  // 'processing' forever after a combined ACH bounce. Single-invoice PIs
  // keep the original single-row lookup exactly.
  const failedInvoice = await db('invoices').where({ stripe_payment_intent_id: piId }).first();
  const failedInvoices = failedInvoice ? [failedInvoice] : [];
  if (require('../services/pay-combined').isCombinedPiMetadata(paymentIntent.metadata)) {
    const allStamped = await db('invoices').where({ stripe_payment_intent_id: piId });
    for (const r of (Array.isArray(allStamped) ? allStamped : [])) {
      if (!failedInvoice || String(r.id) !== String(failedInvoice.id)) failedInvoices.push(r);
    }
  }
  // Kill-switch enforcement on failure (codex r26 P1): with the gate OFF,
  // a failed combined debit returns the reusable PI to an unconfirmed
  // state — a browser retaining its client secret could retry the old
  // combined allocation despite the flip. Revoke the session as part of
  // the failure handling: cancel fail-closed (a throw retries the event)
  // and clear every stamp before the invoices reopen below.
  let gateOffRevokedPi = false;
  if (require('../services/pay-combined').isCombinedPiMetadata(paymentIntent.metadata)
    && !require('../config/feature-gates').isEnabled('payIncludeBalance')) {
    const gateOffStripe = getStripe();
    // Same fail-closed posture as the freshness check (codex r35 P1):
    // a null client must not silently skip the kill-switch revoke.
    if (!gateOffStripe) {
      throw new Error(`Gate-off revoke of failed combined PI ${piId} cannot run (Stripe client unavailable); retry`);
    }
    {
      try {
        await gateOffStripe.paymentIntents.cancel(piId);
        gateOffRevokedPi = true;
      } catch (cancelErr) {
        // Re-read instead of trusting the error text (codex r31 P1): a
        // customer retry can race the PI to succeeded/processing between
        // the freshness guard and this cancel — treating that as
        // "revoked" would reopen and unstamp invoices whose cash was
        // captured, exposing them to double collection until the
        // succeeded webhook repairs them.
        const recheck = await gateOffStripe.paymentIntents.retrieve(piId);
        if (recheck.status === 'canceled') {
          gateOffRevokedPi = true;
        } else if (['succeeded', 'processing', 'requires_capture'].includes(recheck.status)) {
          logger.warn(`[stripe-webhook] gate-off revoke skipped — combined PI ${piId} raced to ${recheck.status}; its own events own the ledger`);
          return;
        } else {
          throw new Error(`Gate-off revoke of failed combined PI ${piId} could not cancel (${cancelErr.message}); retry`);
        }
      }
      if (gateOffRevokedPi) logger.warn(`[stripe-webhook] gate OFF — revoked failed combined PI ${piId}; stamps clear after the reopen below`);
    }
  }

  for (const failedRow of failedInvoices) {
    if (failedRow.status !== 'processing') continue;
    const nextStatus = nextInvoiceStatusAfterFailedPayment(failedRow);
    // Clearing ach_processing_notified_at means a re-attempted ACH on
    // the same invoice (different bank account, customer retries, etc.)
    // will trigger a fresh "we got it" acknowledgment when its
    // payment_intent.processing fires. Without this, the per-invoice
    // dedupe lock from the first attempt would permanently suppress
    // notifications for every subsequent attempt on the same invoice.
    await db('invoices')
      .where({ id: failedRow.id })
      .update({
        status: nextStatus,
        paid_at: null,
        ach_processing_notified_at: null,
      });
  }

  // Gate-off stamp cleanup AFTER the reopen (codex r27 P2): the clear
  // helper excludes 'processing' rows, so clearing before the loop was a
  // no-op — now the rows are reopened (sent/overdue) and unbind cleanly,
  // so no invoice stays bound to the revoked PI.
  if (gateOffRevokedPi) {
    await require('../services/pay-combined').clearPaymentIntentStamps(db, piId);
  }
  // Provisional residuals from the PROCESSING-stage settle resolve when
  // the combined intent terminates without settling (codex r27 P2): the
  // parked cash never arrived, so the reconciliation queue must not keep
  // reporting it (and the sibling fence must not keep blocking the
  // invoice).
  if (require('../services/pay-combined').isCombinedPiMetadata(paymentIntent.metadata)) {
    const resolvedProvisional = await db('stripe_orphan_charges')
      .where({ resolved: false, source: 'combined_pay_processing' })
      .where('stripe_payment_intent_id', 'like', `${piId}:%`)
      .update({
        resolved: true,
        resolved_at: new Date(),
        resolution_notes: 'Automatically resolved: the combined ACH debit failed before settling — the provisional residual cash never arrived',
      });
    if (resolvedProvisional > 0) logger.info(`[stripe-webhook] combined PI ${piId} failed — resolved ${resolvedProvisional} provisional residual(s)`);
  }

  // A create timeout may have left no PI on the parked invoice. Stripe's
  // definitive failure event still carries our signed metadata + immutable
  // saved PM, so use the same exact matcher as succeeded reconciliation to
  // release the attempt, reopen the invoice, and return reserved credit.
  const failedAttemptInvoice = failedInvoice || await findInvoiceForPaymentIntent(paymentIntent);
  const failedSavedCardAttempt = failedAttemptInvoice
    ? await findMatchingSavedCardAttempt(db, failedAttemptInvoice, paymentIntent)
    : null;
  if (failedSavedCardAttempt) {
    const { resolveFailedInvoiceSavedCardChargeAttempt } = require('../services/stripe');
    const attemptResolved = await resolveFailedInvoiceSavedCardChargeAttempt({
      attemptId: failedSavedCardAttempt.id,
      invoiceId: failedAttemptInvoice.id,
      customerId: failedAttemptInvoice.customer_id,
      stripePaymentIntentId: piId,
      failureMessage: `${failureMessage}${failureCode ? ` (${failureCode})` : ''}`,
      // Codex #4971 r24 P1: payment_intent.payment_failed is a CUSTOMER-side
      // outcome by definition (bank return, async decline) — its code is
      // the attempt's decline_code, so the renewal's recovery treats it as
      // a decline (failure notice + pay link).
      declineCode: paymentIntent.last_payment_error?.decline_code || failureCode || 'payment_failed',
    });
    if (attemptResolved) {
      logger.info(`[stripe-webhook] Released failed saved-card attempt ${failedSavedCardAttempt.id} for PI ${piId}`);
    }
  }

  // Fire-and-forget health rescore after payment failure
  try {
    const payment = await db('payments').where({ stripe_payment_intent_id: piId }).first();
    if (payment?.customer_id) {
      const customerHealth = require('../services/customer-health');
      customerHealth.scoreCustomer(payment.customer_id).catch(err => {
        logger.debug(`[stripe-webhook] Health rescore after payment failure: ${err.message}`);
      });
    }
  } catch (err) {
    logger.debug(`[stripe-webhook] Health rescore lookup failed: ${err.message}`);
  }

  // ── ACH failure handling ──
  const pmType = paymentIntent.last_payment_error?.payment_method?.type;
  if (pmType === 'us_bank_account') {
    await handleAchFailure(paymentIntent, failureMessage, eventId, { invoice: failedAttemptInvoice });
  }

  // ── Customer email for interactive (non-autopay, non-ACH) failures ──
  //
  // Autopay failures are already covered by billing-cron, which sends the
  // `payment.retry_notice` template once a retry has been scheduled —
  // emailing here would duplicate. ACH failures have their own dedicated
  // SMS + retry path in handleAchFailure. The remaining case — a card
  // payment that fails interactively (Pay page, customer-initiated) —
  // had no customer follow-up. We now send the `payment.failed` Waves
  // template so the customer gets a branded "we couldn't process that"
  // notice with a link back to retry or update their card. Idempotency
  // is per (PI, attempt) so a re-emitted webhook doesn't double-send.
  const isAutopay = paymentIntent.metadata?.type === 'monthly_autopay';
  // Codex #4971 r27 P1: an off-session termite RENEWAL charge (source
  // admin_card_on_file, initiated_by machine — not monthly_autopay) has its
  // own failure follow-through (leg 7d: one renewal failure notice + pay
  // link); this generic payment.failed email/SMS would be a second notice
  // for the same failure. Same rule as the ACH branch: only while the
  // renewal reconciler is live.
  const renewalOwnsFailureNotice = Boolean(failedAttemptInvoice?.id)
    && termiteRenewalReconcilerLive()
    && (await isTermiteRenewalPrepayInvoice(failedAttemptInvoice.id));
  if (pmType !== 'us_bank_account' && !isAutopay && !renewalOwnsFailureNotice) {
    const attemptId = paymentIntent.latest_charge || eventId || 'no_charge';
    // Combined full-balance PI (codex r7 P2): resolve the ANCHOR invoice and
    // pass the allocation total, so the failure email names the combined
    // amount the customer attempted — the PI-keyed .first() below the email
    // helper would otherwise pick an arbitrary stamped share.
    let failedCombinedAlloc = null;
    try {
      failedCombinedAlloc = require('../services/pay-combined').parseCombinedAllocation(paymentIntent.metadata);
    } catch { failedCombinedAlloc = null; }
    try {
      await PaymentLifecycleEmail.sendPaymentFailed({
        paymentIntentId: piId,
        attemptId,
        // GATE_BILLING_EMAIL_DETAILS: the card and the moment of the failure
        // (Stripe's event time, so a late redelivery names the real day).
        paymentIntent,
        failedAt: eventCreated ? new Date(eventCreated * 1000) : null,
        customerInitiated: await isCustomerInitiatedPaymentIntent(paymentIntent),
        ...(failedCombinedAlloc ? {
          invoiceId: paymentIntent.metadata?.waves_invoice_id || failedCombinedAlloc[0].invoiceId,
          amountDueOverride: require('../services/pay-combined').allocationTotalCents(failedCombinedAlloc) / 100,
        } : {}),
      });
    } catch (err) {
      logger.warn(`[stripe-webhook] payment_failed customer email failed: ${err.message}`);
      throw err;
    }
  }

  // Persist the notification before acknowledging Stripe. The background
  // worker owns bell/push delivery and retries; slow providers never hold
  // up the webhook or the independent customer-email path above.
  await require('../services/payment-failure-notifications')
    .enqueuePaymentFailureNotification(paymentIntent, adminFailureReason, eventId);
}

/**
 * Resolve the invoice a refunded charge belongs to, trying every link the
 * different payment paths leave behind, so a full refund can restore applied
 * account credit. A charge-only reconciled payment carries NO payment_intent —
 * only payments.metadata.invoice_id (and the invoice's own stripe_charge_id) —
 * so a PI-only lookup would skip the restore and strand the credit. Runs on the
 * caller's trx. Returns the invoice id or null.
 */
async function resolveRefundedInvoiceId(trx, { pmt, charge, chargeId }) {
  // 1. payments.metadata.invoice_id — set by the admin reconcile route and by
  //    credit-applied manual / card-on-file payments.
  let metaInvoiceId = null;
  if (pmt?.metadata) {
    try {
      const m = typeof pmt.metadata === 'string' ? JSON.parse(pmt.metadata) : pmt.metadata;
      metaInvoiceId = m && m.invoice_id ? m.invoice_id : null;
    } catch { /* non-JSON metadata — fall through */ }
  }
  if (metaInvoiceId) {
    const inv = await trx('invoices').where({ id: metaInvoiceId }).first('id');
    if (inv) return inv.id;
  }
  // 2. payment intent — saved-card / pay-page charges link the invoice by PI.
  const pi = pmt?.stripe_payment_intent_id || charge?.payment_intent || null;
  if (pi) {
    const inv = await trx('invoices').where({ stripe_payment_intent_id: pi }).first('id');
    if (inv) return inv.id;
  }
  // 3. charge id — the reconcile route also stamps invoices.stripe_charge_id.
  if (chargeId) {
    const inv = await trx('invoices').where({ stripe_charge_id: chargeId }).first('id');
    if (inv) return inv.id;
  }
  return null;
}

// Durable record of WHICH refunds were counted into a payments row's
// refund_amount — stripe_refund_id alone only remembers the newest stamp, so
// a bounce of an OLDER stamped partial would otherwise be unattributable
// (handleRefundFailed can only rewind refunds it can attribute).
function metadataWithStampedRefund(rawMeta, refundId) {
  let meta = {};
  try {
    meta = rawMeta ? (typeof rawMeta === 'string' ? JSON.parse(rawMeta) : rawMeta) : {};
  } catch { meta = {}; }
  if (!refundId) return meta;
  const stamped = Array.isArray(meta.stamped_refund_ids) ? meta.stamped_refund_ids : [];
  if (stamped.includes(refundId)) return meta;
  return { ...meta, stamped_refund_ids: [...stamped, refundId] };
}

/**
 * charge.refunded — Update refund status on payments table
 */
// charge.refunded does not reliably carry the refund that triggered it: on the
// pinned API version `charge.refunds` is a NON-expanded list (data absent or
// empty) and `charge.latest_refund` can be absent too, so both id sources come
// back null. Everything downstream is keyed on that id — the failed-refund
// fence, the stamped-refund record, `payments.stripe_refund_id`, and the
// refund-email idempotency key — so a null degrades all four at once. Fetch it
// from Stripe when the event doesn't supply it. Best-effort: a lookup failure
// leaves refundId null (the same state as before this call existed), never
// throws into the webhook.
// Upper bound on how much refund history we will page through for one charge.
// Far above anything real (a charge carries one or two refunds); it exists so
// a pathological charge cannot spin the webhook through unbounded pagination.
const REFUND_HISTORY_CAP = 1000;

// Walk an oldest-first refund list and return the refund whose cumulative
// total reaches exactly `snapshotCents` — i.e. the refund that brought the
// charge to the amount_refunded the event snapshot reports. Returns null when
// nothing lands on the target, which the caller treats as unattributable.
function matchRefundToSnapshot(oldestFirst, snapshotCents) {
  let running = 0;
  for (const refund of oldestFirst) {
    running += Number(refund.amount) || 0;
    if (running === snapshotCents) return refund;
  }
  return null;
}

async function resolveRefundIdForCharge(charge) {
  const fromEvent = (Array.isArray(charge.refunds?.data) ? charge.refunds.data[0]?.id : null)
    || charge.latest_refund
    || null;
  if (fromEvent) return { refundId: fromEvent, refund: charge.refunds?.data?.[0] || null };

  const stripe = getStripe();
  if (!stripe) {
    // FAIL CLOSED: without a client we cannot attribute this refund, and
    // proceeding would stamp a null id and re-send the duplicate email.
    throw new Error(`Stripe client unavailable — cannot resolve the refund id for charge ${charge.id}`);
  }

  let refunds;
  try {
    // Paginate: a single page is not the charge's full refund history, and
    // treating it as one makes the cumulative walk fail permanently once a
    // charge carries more refunds than the page size (codex P1).
    refunds = await stripe.refunds
      .list({ charge: charge.id, limit: 100 })
      .autoPagingToArray({ limit: REFUND_HISTORY_CAP });
  } catch (err) {
    // THROW, don't degrade (codex P0): the dispatcher turns this into a 500
    // "Stripe will retry" without marking the event processed. Continuing
    // with a null would stamp `stripe_refund_id = null` over an id
    // StripeService.refund() already recorded, strand the id the bounce
    // handler needs to unwind a later failure, AND still send the duplicate
    // email — all for a transient API blip that a retry fixes.
    logger.error(`[stripe-webhook] refund lookup failed for charge ${charge.id} — retrying event: ${err.message}`);
    throw err;
  }

  // Identify the refund THIS event's snapshot describes, not merely the
  // newest one (codex P0). charge.amount_refunded is cumulative at snapshot
  // time, so walking the refunds oldest-first and taking the one whose
  // running total equals the snapshot pins the exact refund — which keeps
  // two out-of-order charge.refunded events for two partial refunds mapped
  // to their own ids instead of both collapsing onto the newest.
  //
  // Ordering comes from REVERSING Stripe's documented newest-first list, not
  // from sorting on `created` (codex P0): `created` has second precision and
  // refund ids are opaque, so a comparator tie-break would reorder two
  // same-second refunds arbitrarily and attribute the event to the wrong one.
  // The list order is authoritative; filtering preserves it.
  const snapshotCents = Number(charge.amount_refunded) || 0;
  const history = Array.isArray(refunds) ? refunds : [];

  // We are comparing an OLD event snapshot against the CURRENT refund
  // history, so two readings are possible and they must agree before either
  // is trusted (codex P0):
  //
  //  - live-only, because Stripe drops failed/canceled refunds from
  //    amount_refunded — the normal reading;
  //  - all-inclusive, because a delayed id-less event can arrive after its
  //    own refund bounced, and then only the history as it stood at emission
  //    matches (codex P1). Resolving that hands the event to the existing
  //    failed-refund fences instead of retrying until Stripe gives up.
  //
  // When both readings match but name DIFFERENT refunds, the snapshot is
  // genuinely ambiguous and neither may be trusted: e.g. A=$100 and B=$50
  // give B's event a $150 snapshot; if A later fails and C=$100 is created,
  // the live walk lands on C while the true subject is B. Accepting either
  // would stamp the wrong stripe_refund_id, corrupt bounce attribution, and
  // pick the wrong email dedupe key — so fail closed and let the retry (or a
  // visible failed event) sort it out.
  const live = history.filter((r) => r && r.status !== 'failed' && r.status !== 'canceled').reverse();
  const liveMatch = matchRefundToSnapshot(live, snapshotCents);
  const allMatch = matchRefundToSnapshot([...history].reverse(), snapshotCents);

  if (liveMatch && allMatch && liveMatch.id !== allMatch.id) {
    throw new Error(
      `charge.refunded for ${charge.id}: snapshot of ${snapshotCents} cents is ambiguous — `
      + `live history points at ${liveMatch.id} but full history points at ${allMatch.id}; `
      + 'refusing to guess which refund this event describes',
    );
  }

  const match = liveMatch || allMatch;
  if (match) {
    if (!liveMatch) {
      logger.warn(`[stripe-webhook] charge.refunded for ${charge.id} only matches once failed/canceled refunds are counted — resolved ${match.id} (status=${match.status}); the failed-refund fences own it from here`);
    } else {
      logger.info(`[stripe-webhook] charge.refunded for ${charge.id} carried no refund id — matched ${match.id} to the event snapshot (${snapshotCents} cents cumulative)`);
    }
    return { refundId: match.id, refund: match };
  }
  // FAIL CLOSED (codex P0): an empty, stale, truncated, or otherwise
  // unmatchable response must not be processed. Continuing would stamp
  // `stripe_refund_id = null` over an id StripeService.refund() already
  // recorded, leave the failed-refund fence without the id it needs to unwind
  // a later bounce, and email on a payment-scoped key that cannot match the
  // admin path's refund-id key — i.e. the duplicate this fix exists to stop.
  // Throwing returns 500 "Stripe will retry" without marking the event
  // processed; a genuinely permanent mismatch surfaces as a failed event in
  // the Stripe dashboard rather than as silently wrong books.
  throw new Error(
    `charge.refunded for ${charge.id}: no refund matches the snapshot's cumulative ${snapshotCents} cents `
    + `across ${history.length} refund(s) — refusing to process an unattributable refund`,
  );
}

async function handleChargeRefunded(charge) {
  const chargeId = charge.id;
  logger.info(`[stripe-webhook] Charge refunded: ${chargeId}`);

  const resolved = await resolveRefundIdForCharge(charge);
  const latestRefund = (Array.isArray(charge.refunds?.data) ? charge.refunds.data[0] : null)
    || resolved.refund;
  const refundId = resolved.refundId;
  const refundDate = latestRefund?.created ? new Date(latestRefund.created * 1000) : new Date();
  const refundReason = latestRefund?.reason || 'Account adjustment';
  const refundAmountCents = latestRefund?.amount || charge.amount_refunded || 0;
  const refundAmountDollars = refundAmountCents / 100;
  const cumulativeRefundAmountDollars = (charge.amount_refunded || refundAmountCents) / 100;
  const isFullRefund = charge.refunded === true;

  // Estimate deposits have no payments row — a dashboard refund (or the
  // webhook echo of our own refunds: stale deposit, exempt-path sweep,
  // unapplied remainder) must flip the deposit ledger so reversed money can
  // never satisfy acceptance or be credited, then skip the payments path
  // entirely. The cumulative refunded amount lets the handler recognize the
  // echo of a refund it already stamped (a partial remainder refund must not
  // flip a legitimately credited row); refundId lets it refuse a refund
  // whose failure was already recorded (bounce-before-creation).
  const { handleDepositChargeReversed } = require('../services/estimate-deposits');
  const depositReversal = await handleDepositChargeReversed(charge.payment_intent, 'charge.refunded', {
    amountRefundedCents: Number(charge.amount_refunded) > 0 ? Number(charge.amount_refunded) : null,
    refundId,
  });
  if (depositReversal.handled) return;

  // Out-of-order bounce guard: Stripe can deliver refund.failed BEFORE this
  // creation event. handleRefundFailed records the bounced id in the
  // payments row's metadata — stamping that refund as successful here (and
  // running the credit/deposit side effects) would resurrect money Stripe
  // kept. Events for OTHER refunds on the same charge carry different ids
  // and proceed normally.
  if (refundId) {
    // Pre-settlement fence: the bounce arrived before ANY payments row
    // existed (invoice/statement cases — deposits fence on their own
    // ledger). Table-probed for pre-migration tolerance.
    try {
      if (await db.schema.hasTable('stripe_failed_refunds')) {
        const fenced = await db('stripe_failed_refunds').where({ stripe_refund_id: refundId }).first('stripe_refund_id');
        if (fenced) {
          logger.warn(`[stripe-webhook] charge.refunded for ${refundId} arrived after its pre-settlement failure was fenced — skipping stamp + side effects`);
          return;
        }
      }
    } catch (err) {
      logger.warn(`[stripe-webhook] pre-settlement fence probe failed for ${refundId}: ${err.message}`);
    }
    // Same lookup ladder as handleRefundFailed — a processing-stage ACH row
    // may be keyed by PI only, and the fence must cover every row that
    // handler can mark.
    let bounceCheck = await db('payments').where({ stripe_charge_id: chargeId }).first('metadata');
    if (!bounceCheck && charge.payment_intent) {
      bounceCheck = await db('payments').where({ stripe_payment_intent_id: charge.payment_intent }).first('metadata');
    }
    if (bounceCheck) {
      let bounceMeta = {};
      try {
        bounceMeta = bounceCheck.metadata ? (typeof bounceCheck.metadata === 'string' ? JSON.parse(bounceCheck.metadata) : bounceCheck.metadata) : {};
      } catch { bounceMeta = {}; }
      if (Array.isArray(bounceMeta.failed_refund_ids) && bounceMeta.failed_refund_ids.includes(refundId)) {
        logger.warn(`[stripe-webhook] charge.refunded for ${refundId} arrived after its failure was already recorded — skipping stamp + side effects`);
        return;
      }
    }
  }

  // Appointment-card fee PI refunded BEFORE settlement (Codex #3153 r16
  // P0): the fee's paid rows are written by settleAppointmentNoShowFee
  // under the appointment_card_no_show_fee:<pi> advisory lock. A refund
  // landing first would find nothing to mark and be acknowledged, and the
  // later settlement would book fully-paid revenue for refunded money.
  // Under the SAME lock: re-check for the settlement row (it may have
  // landed in the window — the generic path below then stamps it) and
  // otherwise persist a durable refunded payments row that settlement's
  // in-lock replay check consumes.
  if (charge.payment_intent && charge.metadata?.purpose === 'appointment_card_no_show_fee') {
    const feePreRow = await db('payments').where({ stripe_payment_intent_id: charge.payment_intent }).first('id');
    if (!feePreRow) {
      const markerWritten = await db.transaction(async (trx) => {
        await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`appointment_card_no_show_fee:${charge.payment_intent}`]);
        const rowInLock = await trx('payments').where({ stripe_payment_intent_id: charge.payment_intent }).first('id');
        if (rowInLock) return null;
        // Failed-refund fence RE-CHECKED under the lock (Codex #3153 r23
        // P1): refund.failed can commit its fence between the handler's
        // early probe and this lock — a bounced refund must never gain a
        // terminal refunded marker that replay-skips settlement.
        if (refundId) {
          try {
            if (await trx.schema.hasTable('stripe_failed_refunds')) {
              const fencedInLock = await trx('stripe_failed_refunds').where({ stripe_refund_id: refundId }).first('stripe_refund_id');
              if (fencedInLock) {
                logger.warn(`[stripe-webhook] fee refund ${refundId} already fenced as failed — no pre-settlement marker written`);
                return null;
              }
            }
          } catch (fenceErr) {
            // FAIL CLOSED (Codex #3153 r24 P0): writing the terminal marker
            // without a verified fence could replay-skip settlement of
            // money Stripe kept — throw so the event retries.
            logger.error(`[stripe-webhook] fee fence re-check failed for ${refundId} — retrying event: ${fenceErr.message}`);
            throw fenceErr;
          }
        }
        // Canonical refund attribution (Codex #3153 r17 P1):
        // stripe_refund_id + metadata.stamped_refund_ids are what
        // handleRefundFailed uses to unwind a bounced refund; refund_status
        // 'full' matches the statement pre-settlement marker vocabulary.
        const [markerRow] = await trx('payments').insert({
          customer_id: charge.metadata?.waves_customer_id || null,
          processor: 'stripe',
          payment_date: etDateString(),
          amount: (Number(charge.amount) || 0) / 100,
          refund_amount: cumulativeRefundAmountDollars,
          refund_status: isFullRefund ? 'full' : 'partial',
          status: isFullRefund ? 'refunded' : 'paid',
          stripe_payment_intent_id: charge.payment_intent,
          stripe_charge_id: chargeId,
          stripe_refund_id: refundId || null,
          metadata: JSON.stringify({
            purpose: 'appointment_card_no_show_fee',
            pre_settlement_refund: true,
            ...(refundId ? { stamped_refund_ids: [refundId] } : {}),
          }),
        }).returning(['id', 'customer_id']);
        return markerRow || { id: null, customer_id: charge.metadata?.waves_customer_id || null };
      });
      if (markerWritten) {
        logger.warn(`[stripe-webhook] appointment fee PI ${charge.payment_intent} refunded before settlement — durable refund marker written`);
        // Standard refund communications still fire (Codex #3153 r20 P1):
        // the early return must not swallow the customer email + admin
        // notification the shared tail sends. sendRefundIssued is
        // idempotent by refund id.
        if (markerWritten.customer_id) {
          PaymentLifecycleEmail.sendRefundIssued({
            customerId: markerWritten.customer_id,
            paymentId: markerWritten.id,
            // Same rule as the main refund tail below: a charge id here would
            // mint an idempotency key that can never match the refund-id key
            // StripeService.refund() uses, so the customer gets two emails.
            refundId: refundId || null,
            refundAmount: refundAmountDollars,
            refundDate,
            refundReason,
          }).catch((emailErr) => {
            logger.warn(`[stripe-webhook] fee pre-settlement refund email failed for charge ${chargeId}: ${emailErr.message}`);
          });
        }
        try {
          await triggerNotification('payment_refunded', {
            amount: refundAmountDollars,
            isFullRefund,
            invoiceId: null,
          });
        } catch (e) {
          logger.warn(`[stripe-webhook] fee pre-settlement refund triggerNotification failed: ${e.message}`);
        }
        return;
      }
    }
  }

  // Statement refund REORDERED ahead of settlement: if a FULL refund arrives
  // before payment_intent.succeeded wrote the statement payments row, resolve the
  // statement by PI and clear/reset its active PI (so the later succeeded fails
  // the active-PI binding and never settles refunded money) + persist a durable
  // refunded marker. Mirrors the dispute pre-settlement guard.
  if (charge.payment_intent) {
    const stmtByPi = await db('payer_statements').where({ stripe_payment_intent_id: charge.payment_intent }).first();
    const preRow = await db('payments').where({ stripe_charge_id: chargeId }).first('id');
    if (stmtByPi && !preRow) {
      const { withStatementMoneyLock } = require('../services/payer-statement-settle');
      // ANY statement refund (full OR partial) before the settlement row exists.
      // Under the money lock, RE-CHECK the row (settle may have inserted it in the
      // window). A partial refund left only to the generic 0-row update would be
      // LOST, and the later succeeded would settle the full gross — overstating cash.
      await withStatementMoneyLock(stmtByPi.id, async (trx) => {
        const rowInLock = await trx('payments').where({ stripe_charge_id: chargeId }).first();
        if (rowInLock) {
          // Settled in the window — apply the refund to the existing row.
          await trx('payments').where({ id: rowInLock.id }).update({
            status: isFullRefund ? 'refunded' : 'paid',
            refund_amount: cumulativeRefundAmountDollars,
            refund_status: isFullRefund ? 'full' : 'partial',
            stripe_refund_id: refundId,
            metadata: JSON.stringify(metadataWithStampedRefund(rowInLock.metadata, refundId)),
          });
          if (isFullRefund) await reverseStatementCascadeForDispute(stmtByPi.id, charge.payment_intent, 'charge.refunded (full)', { database: trx });
        } else if (isFullRefund) {
          // Full refund pre-settlement: reverse the cascade + durable refunded marker.
          await reverseStatementCascadeForDispute(stmtByPi.id, charge.payment_intent, 'charge.refunded (full)', { database: trx });
          await trx('payments').insert({
            customer_id: null, payer_id: stmtByPi.payer_id, statement_id: stmtByPi.id,
            processor: 'stripe', stripe_payment_intent_id: charge.payment_intent, stripe_charge_id: chargeId,
            payment_date: etDateString(), amount: (charge.amount || refundAmountCents) / 100,
            status: 'refunded', refund_amount: cumulativeRefundAmountDollars, refund_status: 'full', stripe_refund_id: refundId,
            description: `Payer statement S-${stmtByPi.id} fully refunded`,
            metadata: JSON.stringify({ statement_id: stmtByPi.id, payer_id: stmtByPi.payer_id, source: 'statement_refund', ...(refundId ? { stamped_refund_ids: [refundId] } : {}) }),
          });
        } else {
          // Partial refund pre-settlement: the eventual succeeded will settle the
          // statement, but it can't know about this refund. Persist a durable
          // manual-review item so the partial refund isn't lost from the ledger.
          await trx('stripe_orphan_charges').insert({
            stripe_payment_intent_id: charge.payment_intent, stripe_charge_id: chargeId,
            customer_id: null, invoice_id: null, amount: refundAmountDollars,
            source: 'statement_pay_webhook',
            original_db_error: `statement S-${stmtByPi.id}: partial refund $${refundAmountDollars.toFixed(2)} before settlement — reconcile refund_amount after settle`,
            // Each partial refund's identity is kept on the one row (production share: a second refund must change what the payroll sees).
            parked_refunds: JSON.stringify([{ refundId: refundId || null, cents: refundAmountCents }]),
          }).onConflict('stripe_payment_intent_id').merge({
            // Same row, same key, same resolution: only the identity list grows, and a replayed event for a refund already listed adds nothing.
            parked_refunds: trx.raw(`CASE WHEN ?::text IS NOT NULL AND COALESCE(stripe_orphan_charges.parked_refunds, '[]'::jsonb) @> ?::jsonb
              THEN stripe_orphan_charges.parked_refunds
              ELSE COALESCE(stripe_orphan_charges.parked_refunds, '[]'::jsonb) || ?::jsonb END`,
            [refundId || null, JSON.stringify([{ refundId: refundId || null }]), JSON.stringify([{ refundId: refundId || null, cents: refundAmountCents }])]),
          });
        }
      });
      logger.warn(`[stripe-webhook] statement S-${stmtByPi.id} ${isFullRefund ? 'full' : 'partial'} refund handled in-lock (pre-settlement)`);
      return;
    }
  }

  // Statement payment refund: do the row update AND (full) cascade reversal
  // together UNDER the per-statement money lock — otherwise a racing
  // payment_intent.succeeded could flip the same row back to `paid` between the
  // generic update below and the reversal, leaving refunded money counted as paid.
  const preRefundRow = await db('payments').where({ stripe_charge_id: chargeId }).first();
  if (preRefundRow?.statement_id) {
    const { withStatementMoneyLock } = require('../services/payer-statement-settle');
    await withStatementMoneyLock(preRefundRow.statement_id, async (trx) => {
      await trx('payments').where({ id: preRefundRow.id }).update({
        status: isFullRefund ? 'refunded' : 'paid',
        refund_amount: cumulativeRefundAmountDollars,
        refund_status: isFullRefund ? 'full' : 'partial',
        stripe_refund_id: refundId,
        metadata: JSON.stringify(metadataWithStampedRefund(preRefundRow.metadata, refundId)),
      });
      if (isFullRefund) {
        await reverseStatementCascadeForDispute(preRefundRow.statement_id, preRefundRow.stripe_payment_intent_id, `charge.refunded (full $${cumulativeRefundAmountDollars.toFixed(2)})`, { database: trx });
      }
    });
    logger.warn(`[stripe-webhook] statement S-${preRefundRow.statement_id} ${isFullRefund ? 'fully' : 'partially'} refunded${isFullRefund ? ' — cascade reversed to owed' : ''} (in-lock)`);
    return; // statement refund fully handled; no homeowner refund-email path
  }

  // Generic (homeowner invoice) refund. Atomic + durable: the payment refund stamp
  // and the account-credit restore commit together or not at all; a failure BUBBLES
  // to the route handler (→ HTTP 500) so Stripe RETRIES the event rather than acking
  // it with the customer's returned credit stranded. Safe to retry: keyed on
  // stripe_charge_id, and returnAppliedCreditOnRefund re-reads credit_applied under a
  // row lock, so a replayed event is a no-op once the credit is back on the balance.
  let refundFencedInLock = false;
  let combinedParkedInTx = false;
  // Owned invoices transitioned to 'refunded' inside the tx (single or combined): setup-fee alerts reconcile post-commit (B-43).
  const refundedInvoiceIds = [];
  // Full refunds that terminalized an invoice paid partly by hand (single or combined): the office is told after commit (alertMixedRefund).
  const mixedRefunds = [];
  // Combined-charge refund alerts (partial, cumulative-full, pre-settlement): emitted after commit so raiseAdminAlert never opens a second DB transaction while refund locks are held.
  const combinedRefundAlerts = [];
  const refundedPayment = await db.transaction(async (trx) => {
    // Chokepoint B (Codex #4971 r4 P1): the renewal parent-decision gate is
    // this transaction's FIRST lock — the refund stamp below (and the credit
    // it returns) is exactly what flips a termite parent's paid evidence, so
    // it either commits before the renewal charge's last parent re-check or
    // waits until that charge's submission is done. No-op without a termite
    // term on the charge's invoices / customers. A refund issued from the
    // Stripe dashboard has already returned the money by the time this event
    // arrives — only this stamp can be gated; the renewal charge's own
    // in-gate parent re-check is the limit there. (A refund WE issue —
    // StripeService.refund — holds the gate across the provider call too:
    // annual-prepay-renewals withTermiteGateForCharge.)
    await require('../services/annual-prepay-renewals').acquireTermiteGateForCharge(trx, {
      chargeId,
      paymentIntentId: charge.payment_intent,
    });
    // Fee-lane refunds serialize with settlement's marker adoption (Codex
    // #3153 r24 P1): an existing fee row (pre-settlement marker or settled
    // row) updated here unlocked could commit between settlement's plain
    // read and its adopting write — the newer cumulative refund amount and
    // id would be overwritten by the stale snapshot and lost. Lane from
    // trusted charge metadata (mirrors the PI's).
    if (charge.payment_intent && charge.metadata?.purpose === 'appointment_card_no_show_fee') {
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`appointment_card_no_show_fee:${charge.payment_intent}`]);
      // BOTH durable bounce fences RE-READ under the lock (Codex #3153
      // r26 P1): serialization alone doesn't preserve the fence —
      // refund.failed can acquire this lock first and commit its fence
      // (stripe_failed_refunds or the row's failed_refund_ids) between
      // this handler's unlocked probes and our lock acquisition; stamping
      // afterwards would mark the bounced refund successful while the
      // failed event's replay sees its fence and skips the unwind. A
      // fence-read failure throws (fail closed → Stripe retries).
      const feeFenceRow = refundId ? await trx('payments').where({ stripe_charge_id: chargeId }).first('metadata') : null;
      if (await isRefundFencedInTx(trx, refundId, feeFenceRow)) {
        logger.warn(`[stripe-webhook] fee refund ${refundId} was fenced as failed while waiting for the lock — skipping stamp + side effects`);
        refundFencedInLock = true;
        return null;
      }
    }
    // Combined full-balance charge: N per-invoice ledger rows share this
    // one charge, so the generic cumulative stamp below would smear the
    // charge-level refund total onto every row (codex r2 P1). A FULL
    // refund settles cleanly (each row refunded at its own share, each
    // invoice reopened, applied credit returned); a PARTIAL refund cannot
    // be attributed to a share from the charge alone — record it for the
    // operator and touch nothing.
    {
      let combinedRows = await trx('payments').where({ stripe_charge_id: chargeId });
      const rowMeta = (row) => parsePaymentMeta(row);
      if (combinedRows.some((r) => rowMeta(r).combined_payment)) {
        // Serialize with refund.failed's combined unwind (codex r12 P1):
        // both combined-row paths take this per-charge lock, rows are
        // RE-READ under it, and the bounce fences are re-checked — a
        // refund.failed that committed its fence while this event was in
        // flight means Stripe KEPT the money, so nothing may be stamped
        // refunded or reopened.
        await trx.raw(
          'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
          ['combined.refund.fence', String(chargeId)],
        );
        combinedRows = await trx('payments').where({ stripe_charge_id: chargeId });
        if (await isRefundFencedInTx(trx, refundId, combinedRows)) {
          logger.warn(`[stripe-webhook] combined refund ${refundId} on charge ${chargeId} was already fenced as FAILED — skipping the refund stamp (Stripe kept the money)`);
          refundFencedInLock = true;
          return null;
        }
        if (isFullRefund && combinedRows.every((r) => rowMeta(r).pre_settlement && r.status === 'refunded')) {
          combinedRefundAlerts.push(buildPreSettlementFullRefundAlert({
            chargeId,
            paymentIntentId: charge.payment_intent || combinedRows[0]?.stripe_payment_intent_id || null,
            anchorInvoiceId: rowMeta(combinedRows[0] || {}).combined_anchor_invoice_id || null,
            customerId: preSettlementRowCustomerId(combinedRows[0]),
            refundId,
            refundAmountDollars,
          }));
          return combinedRows[0] || null;
        }
        if (!isFullRefund) {
          combinedParkedInTx = true;
          logger.error(`[stripe-webhook] PARTIAL refund on combined charge ${chargeId} — cannot attribute to a share; parked for operator`);
          await trx('stripe_orphan_charges')
            .insert({
              // Keyed per REFUND (codex r7 P1): two distinct partial refunds
              // on the same charge must each keep their own reconciliation
              // case — a constant key would onConflict-ignore the second.
              stripe_payment_intent_id: `${charge.payment_intent || chargeId}:partial-refund:${refundId || 'unknown'}`,
              stripe_charge_id: chargeId,
              customer_id: combinedRows[0]?.customer_id || null,
              invoice_id: null,
              amount: refundAmountDollars,
              source: 'combined_pay_webhook',
              original_db_error: `Partial refund ${refundId || 'unknown'} of $${refundAmountDollars} on a combined balance charge — attribute and reconcile manually`,
            })
            .onConflict('stripe_payment_intent_id')
            .ignore();
          const customerId = combinedRows[0]?.customer_id || null;
          const firstInvId = rowMeta(combinedRows[0] || {}).invoice_id || null;
          combinedRefundAlerts.push({
            spec: {
              area: 'Billing',
              action: 'reconcile a partial refund on a combined charge',
              why: `A $${Number(refundAmountDollars).toFixed(2)} partial refund hit a multi-invoice charge and could not be split automatically.`,
              severity: 'needs-you',
              link: combinedRefundAlertLink({ customerId, anchorInvoiceId: firstInvId }),
              subject: customerId ? { type: 'customer', id: String(customerId) } : { type: 'check', id: `combined-refund:${chargeId}` },
              doneWhen: 'refund_reconciled',
              who: 'person',
            },
            opts: {
              bell: true,
              refreshOnDedupe: true,
              dedupeKey: `combined-refund:${chargeId}:${refundId || 'unknown'}`,
              detail: `Partial refund ${refundId || 'unknown'} of $${refundAmountDollars} on combined charge ${chargeId} settled multiple invoices and cannot be auto-attributed. Open the customer's billing view or Invoices to reconcile.`,
              metadata: {
                stripe_charge_id: chargeId,
                stripe_refund_id: refundId || null,
                amount: refundAmountDollars,
                ...(customerId ? { customer_id: customerId } : {}),
              },
            },
          });
          return combinedRows.find((r) => r.customer_id && !(r.status === 'canceled' && rowMeta(r).superseded_reason)) || combinedRows[0] || null;
        }
        // CUMULATIVE-full (codex r8 P1): charge.refunded went true through
        // MULTIPLE partial refunds — the earlier partials are already
        // parked, and stamping only THIS refund's id across every row
        // would make any later bounce unwind all-or-nothing (a bounce of
        // this refund would restore everything as fully paid; a bounce of
        // an earlier parked one would restore nothing). Park this
        // contribution alongside the others for allocation-aware operator
        // reconciliation; only a SINGLE refund covering the whole charge
        // takes the clean full unwind below.
        const combinedChargeCents = Number(charge.amount) || 0;
        if (combinedChargeCents && Math.round(refundAmountDollars * 100) < combinedChargeCents) {
          combinedParkedInTx = true;
          logger.error(`[stripe-webhook] Combined charge ${chargeId} reached FULLY refunded via multiple partials — final contribution parked; operator reconciles all constituents`);
          await trx('stripe_orphan_charges')
            .insert({
              stripe_payment_intent_id: `${charge.payment_intent || chargeId}:partial-refund:${refundId || 'unknown'}`,
              stripe_charge_id: chargeId,
              customer_id: combinedRows[0]?.customer_id || null,
              invoice_id: null,
              amount: refundAmountDollars,
              source: 'combined_pay_webhook',
              original_db_error: `Refund ${refundId || 'unknown'} of $${refundAmountDollars} completed a CUMULATIVE full refund of combined charge ${chargeId} — reconcile every constituent refund manually (rows deliberately untouched)`,
            })
            .onConflict('stripe_payment_intent_id')
            .ignore();
          const customerId = combinedRows[0]?.customer_id || null;
          const firstInvId = rowMeta(combinedRows[0] || {}).invoice_id || null;
          combinedRefundAlerts.push({
            spec: {
              area: 'Billing',
              action: 'reconcile a combined charge refunded in parts',
              why: `$${Number(cumulativeRefundAmountDollars).toFixed(2)} was refunded across multiple partials, so no invoices were unwound automatically.`,
              severity: 'needs-you',
              link: combinedRefundAlertLink({ customerId, anchorInvoiceId: firstInvId }),
              subject: customerId ? { type: 'customer', id: String(customerId) } : { type: 'check', id: `combined-refund:${chargeId}` },
              doneWhen: 'refund_reconciled',
              who: 'person',
            },
            opts: {
              bell: true,
              refreshOnDedupe: true,
              dedupeKey: `combined-refund:${chargeId}:${refundId || 'unknown'}`,
              detail: `Combined charge ${chargeId} is now fully refunded ($${cumulativeRefundAmountDollars} total; final partial ${refundId || 'unknown'} of $${refundAmountDollars}). No rows were auto-unwound — open the customer's billing view or Invoices to reconcile the constituents.`,
              metadata: {
                stripe_charge_id: chargeId,
                stripe_refund_id: refundId || null,
                amount: cumulativeRefundAmountDollars,
                ...(customerId ? { customer_id: customerId } : {}),
              },
            },
          });
          return combinedRows.find((r) => r.customer_id && !(r.status === 'canceled' && rowMeta(r).superseded_reason)) || combinedRows[0] || null;
        }
        const { returnAppliedCreditOnRefund } = require('../services/customer-credit');
        for (const row of combinedRows) {
          const meta = rowMeta(row);
          // Superseded pre-settlement markers stay canceled (codex r21 P2)
          // — flipping the zeroed, customer-less marker back to 'refunded'
          // would let it surface as the branch's primary row and pollute
          // same-charge consumers; the real per-invoice rows carry the
          // refund.
          if (row.status === 'canceled' && meta.superseded_reason) continue;
          await trx('payments').where({ id: row.id }).update({
            status: 'refunded',
            refund_amount: row.amount,
            refund_status: 'full',
            stripe_refund_id: refundId,
            metadata: JSON.stringify(metadataWithStampedRefund(row.metadata, refundId)),
            updated_at: trx.fn.now(), // the ledger's refund time (Codex #4971 r6 P1)
          });
          const invId = meta.invoice_id || null;
          if (invId) {
            // Ownership check before reopening (codex r36 P1): after a
            // dispute-created reopen, a REPLACEMENT payment may have paid
            // this invoice — refunding the ORIGINAL charge must not flip a
            // replacement-paid invoice to refunded or return credit the
            // replacement still consumes. The invoice reopens only when
            // the refunded PI still owns it; otherwise only the ledger row
            // was stamped (above) and the parked dispute-won reinstatement
            // case resolves — the refund just returned that reinstated
            // cash.
            const refInvoice = await trx('invoices').where({ id: invId }).first('id', 'status', 'stripe_payment_intent_id');
            const refInvPi = refInvoice?.stripe_payment_intent_id ? String(refInvoice.stripe_payment_intent_id) : null;
            const rowPi = row.stripe_payment_intent_id ? String(row.stripe_payment_intent_id) : null;
            if (refInvoice && refInvPi && rowPi && refInvPi === rowPi) {
              // The rodent setup-obligation restore rides INSIDE
              // returnAppliedCreditOnRefund's terminal transition (codex
              // #3591 r45 P1) — by the time this legacy flip runs the
              // status is already 'refunded', so it matches nothing.
              await returnAppliedCreditOnRefund({ invoiceId: invId, createdBy: 'system:refund_webhook' }, trx);
              await trx('invoices')
                .where({ id: invId })
                .whereIn('status', ['paid', 'processing'])
                .update({ status: 'refunded', paid_at: null, updated_at: trx.fn.now() });
              refundedInvoiceIds.push(invId);
              const combinedHandCents = await handPartsPaidCents(trx, invId);
              if (combinedHandCents > 0) mixedRefunds.push({ invoiceId: invId, handCents: combinedHandCents });
            } else {
              const resolvedReinstated = await trx('stripe_orphan_charges')
                .where({ resolved: false, source: 'combined_pay_webhook' })
                .where('stripe_payment_intent_id', 'like', `%:dispute-won:%:${invId}`)
                .update({
                  resolved: true,
                  resolved_at: new Date(),
                  resolution_notes: `Automatically resolved: the original combined charge was fully refunded (${refundId || 'refund id unknown'}) — the reinstated share was returned to the customer`,
                });
              logger.warn(`[stripe-webhook] combined full refund: invoice ${invId} is owned by ${refInvPi || 'no PI / another rail'} — left untouched${resolvedReinstated ? `; ${resolvedReinstated} parked reinstatement case(s) resolved` : ''}`);
            }
          }
        }
        // Residual reconciliation cases for this charge resolve WITH the
        // money (codex r18 P2): unsettleable shares were parked as
        // `<pi>:<invoiceId>` orphan rows — a full charge refund returns
        // that cash too, so the case must not keep reporting unmatched
        // money or keep fencing the invoice through
        // assertNoInvoiceChargeReconciliationPending. Partial-refund/
        // partial-dispute parks are their OWN cases and stay open.
        const residualPiId = charge.payment_intent || combinedRows[0]?.stripe_payment_intent_id || null;
        const resolvedResiduals = await trx('stripe_orphan_charges')
          .where({ resolved: false, source: 'combined_pay_webhook' })
          .where(function residualKeys() {
            this.where('stripe_charge_id', chargeId);
            if (residualPiId) this.orWhere('stripe_payment_intent_id', 'like', `${residualPiId}:%`);
          })
          .whereNot('stripe_payment_intent_id', 'like', '%:partial-%')
          .update({
            resolved: true,
            resolved_at: new Date(),
            resolution_notes: `Automatically resolved: the combined charge was fully refunded (${refundId || 'refund id unknown'}) — the unmatched cash was returned to the customer`,
          });
        if (resolvedResiduals > 0) {
          logger.info(`[stripe-webhook] Combined charge ${chargeId} full refund resolved ${resolvedResiduals} residual reconciliation case(s)`);
        }
        logger.info(`[stripe-webhook] Combined charge ${chargeId} fully refunded — ${combinedRows.length} rows refunded at their shares, invoices reopened as refunded`);
        return combinedRows.find((r) => r.customer_id && !(r.status === 'canceled' && rowMeta(r).superseded_reason)) || combinedRows[0] || null;
      }
      // PRE-SETTLEMENT combined refund (codex r6 P0): charge.refunded can
      // arrive before payment_intent.succeeded wrote any allocation rows —
      // the generic missing-row branch below would refund only the anchor
      // and the later combined settle would mark every sibling paid on
      // money Stripe already returned. Detect the combined allocation from
      // the charge/PI metadata (charge.metadata mirrors the PI's; confirm
      // against the PI itself when it's absent, failing CLOSED on an
      // unreadable read). A FULL refund persists a refunded fence marker
      // the combined settle honors (it records the orphan instead of
      // settling); a PARTIAL refund parks for the operator exactly like
      // the post-settlement partial (the eventual settle is real money —
      // only the partial needs manual attribution).
      if (!combinedRows.length && charge.payment_intent) {
        const PayCombined = require('../services/pay-combined');
        let combinedPiMeta = PayCombined.isCombinedPiMetadata(charge.metadata) ? charge.metadata : null;
        if (!combinedPiMeta) {
          const preStripe = getStripe();
          // Fail CLOSED (codex r37 P0): with no client we cannot rule out
          // a combined PI — falling through to the single-invoice path
          // would refund only the anchor and let a reordered succeeded
          // settle the siblings on fully-returned money.
          if (!preStripe) {
            throw new Error(`charge.refunded for ${chargeId}: PI ${charge.payment_intent} cannot be verified as combined or single (Stripe client unavailable); retry`);
          }
          const refundedPi = await preStripe.paymentIntents.retrieve(charge.payment_intent);
          if (PayCombined.isCombinedPiMetadata(refundedPi?.metadata)) combinedPiMeta = refundedPi.metadata;
        }
        if (combinedPiMeta) {
          // Serialize with handleRefundFailed's no-row fence write (codex
          // r9 P1): both paths take this per-charge advisory lock, and the
          // fence is RE-CHECKED under it — a bounce that committed its
          // stripe_failed_refunds row while this event was in flight means
          // Stripe KEPT the money, so no refunded marker may be written
          // (it would permanently fence a legitimate later settle).
          await trx.raw(
            'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
            ['combined.refund.fence', String(chargeId)],
          );
          if (await isRefundFencedInTx(trx, refundId)) {
            logger.warn(`[stripe-webhook] pre-settlement combined refund ${refundId} was already fenced as FAILED — skipping the refunded marker (Stripe kept the money)`);
            refundFencedInLock = true;
            return null;
          }
          // Serialize with COMBINED SETTLEMENT too (codex r10 P1): the
          // succeeded handler settles under stripe.pi.payment, not the
          // refund-fence lock — without this, both can read "no opposing
          // row" and commit (every invoice paid + a refunded marker, with
          // no later event to reopen them). Re-check for allocation rows
          // in-lock and retry against them when settlement won the race.
          await trx.raw(
            'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
            ['stripe.pi.payment', String(charge.payment_intent)],
          );
          const settledRowInLock = await trx('payments').where({ stripe_charge_id: chargeId }).first('id');
          if (settledRowInLock) {
            throw new Error(`payments rows appeared for charge ${chargeId} while fencing its pre-settlement refund — retry the event against the rows`);
          }
          // CUMULATIVE-full gating (codex r16 P1, mirroring the
          // post-settlement branch): charge.refunded reached via multiple
          // partials must NOT write a fence stamped with only the final
          // refund id — a bounce of that constituent would lift the whole
          // fence and resettle despite the earlier refunds standing, and a
          // bounce of an earlier one couldn't lift it at all. Park the
          // final contribution with the other parked constituents instead;
          // only a SINGLE whole-charge refund writes the clean fence.
          const preChargeCents = Number(charge.amount) || 0;
          const cumulativeFullPreSettle = isFullRefund
            && preChargeCents > 0
            && Math.round(refundAmountDollars * 100) < preChargeCents;
          if (!isFullRefund || cumulativeFullPreSettle) {
            combinedParkedInTx = true;
            logger.error(`[stripe-webhook] ${cumulativeFullPreSettle ? 'CUMULATIVE-full' : 'PARTIAL'} refund on unsettled combined charge ${chargeId} — parked for operator`);
            await trx('stripe_orphan_charges')
              .insert({
                // Same per-refund key as the post-settlement partial park.
                stripe_payment_intent_id: `${charge.payment_intent}:partial-refund:${refundId || 'unknown'}`,
                stripe_charge_id: chargeId,
                customer_id: null,
                invoice_id: null,
                amount: refundAmountDollars,
                source: 'combined_pay_webhook',
                original_db_error: `${cumulativeFullPreSettle ? 'Final constituent of a CUMULATIVE full refund' : 'Partial refund'} ${refundId || 'unknown'} of $${refundAmountDollars} on a combined balance charge BEFORE settlement — attribute and reconcile manually${cumulativeFullPreSettle ? ' (the charge is now fully refunded across multiple partials; if settlement proceeds, reopen the invoices from the parked cases)' : ''}`,
              })
              .onConflict('stripe_payment_intent_id')
              .ignore();
            const anchorInvoiceId = combinedPiMeta.waves_invoice_id || null;
            combinedRefundAlerts.push(buildPreSettlementPartialRefundAlert({
              chargeId,
              paymentIntentId: charge.payment_intent || null,
              anchorInvoiceId,
              customerId: piMetaCustomerId(combinedPiMeta),
              refundId,
              refundAmountDollars,
              cumulativeFullPreSettle,
            }));
            return null;
          }
          const [refundFence] = await trx('payments').insert({
            customer_id: null,
            processor: 'stripe',
            stripe_payment_intent_id: charge.payment_intent,
            stripe_charge_id: chargeId,
            payment_date: etDateString(),
            amount: (charge.amount || refundAmountCents) / 100,
            status: 'refunded',
            refund_amount: cumulativeRefundAmountDollars,
            refund_status: 'full',
            stripe_refund_id: refundId,
            description: 'Combined balance charge fully refunded before settlement (marker)',
            metadata: JSON.stringify({
              combined_payment: true,
              pre_settlement: true,
              source: 'combined_pay_webhook',
              combined_anchor_invoice_id: combinedPiMeta.waves_invoice_id || null,
              combined_customer_id: piMetaCustomerId(combinedPiMeta),
              ...(refundId ? { stamped_refund_ids: [refundId] } : {}),
            }),
          }).returning('*');
          // Queue alert for post-commit dispatch so a bell write failure can
          // NEVER roll back refundFence (and release the settlement lock).
          // On retry after a crash or failed alert, the committed pre_settlement
          // marker re-queues this exact deduped alert.
          combinedRefundAlerts.push(buildPreSettlementFullRefundAlert({
            chargeId,
            paymentIntentId: charge.payment_intent || null,
            anchorInvoiceId: combinedPiMeta.waves_invoice_id || null,
            customerId: piMetaCustomerId(combinedPiMeta),
            refundId,
            refundAmountDollars,
          }));
          return refundFence;
        }
      }
    }
    // Serialize with handleRefundFailed's pre-settlement fence write (and lock
    // any existing payments rows FOR UPDATE against handleRefundFailed's
    // row-based unwind) before stamping or inserting a pre-settlement marker
    // (B-06). If refund.failed committed its fence while this event was in
    // flight, Stripe kept the money — skip the stamp, marker, and side effects.
    await trx.raw(
      'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
      ['combined.refund.fence', String(chargeId)],
    );
    let singleLockedRows = await trx('payments').where({ stripe_charge_id: chargeId }).forUpdate();
    if (!singleLockedRows.length && charge.payment_intent) {
      // Processing-stage ACH rows carry stripe_payment_intent_id with
      // stripe_charge_id NULL — adopt only after verifying via Stripe that
      // this charge is the active attempt on the PI (never claiming a
      // replacement debit on a reused PI).
      const matched = await matchUnchargedProcessingRowForCharge(trx, charge, chargeId);
      if (matched.chargeMismatch) {
        logger.warn(`[stripe-webhook] refund ${refundId} for older charge ${chargeId} does not match active charge on reused PI ${charge.payment_intent} — skipping payment/invoice mutations`);
        refundFencedInLock = true;
        return null;
      }
      singleLockedRows = matched.rows;
    }
    if (await isRefundFencedInTx(trx, refundId, singleLockedRows)) {
      logger.warn(`[stripe-webhook] single-invoice refund ${refundId} on charge ${chargeId} was fenced as FAILED while waiting for the lock — skipping stamp + side effects`);
      refundFencedInLock = true;
      return null;
    }
    // When we locked a processing-stage PI-only ACH row, stamp THAT row by id
    // and attach stripe_charge_id (otherwise a full refund inserts a duplicate
    // marker leaving the original 'processing', and a partial refund goes
    // unrecorded). Partial refunds on an unsettled 'processing' ACH row keep
    // status 'processing' until payment_intent.succeeded settles it.
    const targetPiRow = singleLockedRows.find((r) => r.id && !r.stripe_charge_id);
    const targetFilter = targetPiRow ? { id: targetPiRow.id } : { stripe_charge_id: chargeId };
    const targetStatusRow = targetPiRow || singleLockedRows[0] || null;
    const partialStatus = targetStatusRow?.status === 'processing' ? 'processing' : 'paid';
    await trx('payments')
      .where(targetFilter)
      .update({
        status: isFullRefund ? 'refunded' : partialStatus,
        refund_amount: cumulativeRefundAmountDollars,
        refund_status: isFullRefund ? 'full' : 'partial',
        stripe_refund_id: refundId,
        ...(targetPiRow ? { stripe_charge_id: chargeId } : {}),
        // The ledger's refund time (Codex #4971 r6 P1: the termite renewal's
        // late-paid alert dates a parent's revocation by it).
        updated_at: trx.fn.now(),
      });
    const pmt = await trx('payments').where(targetFilter).first();
    let result = pmt;
    // Record this refund id as STAMPED (see metadataWithStampedRefund) so a
    // later bounce of it stays attributable even after newer stamps
    // overwrite stripe_refund_id. Preserve payment_state='processing' when an
    // unsettled ACH row was full-refunded so a bounce unwinds via the live PI
    // instead of blindly marking the payment/invoice paid.
    if (pmt && refundId) {
      const nextPmtMeta = metadataWithStampedRefund(pmt.metadata, refundId);
      if (targetStatusRow?.status === 'processing' && !nextPmtMeta.settled_event_at) {
        nextPmtMeta.payment_state = 'processing';
      }
      await trx('payments').where({ id: pmt.id }).update({
        metadata: JSON.stringify(nextPmtMeta),
      });
    }
    // Keep the surcharge-returned tracker in step with refunds this app did
    // NOT issue (Stripe-dashboard partials): treat the cumulative refunded
    // gross as proportionally split (rs = R·S/(B+S)), monotone max() so the
    // exact tracking written by StripeService.refund is never lowered by its
    // own webhook echo. Pre-gross-up legacy refunds get counted as containing
    // their share too — conservative: the next in-app partial can only send
    // LESS surcharge, never over-refund.
    if (pmt) {
      const trkSurcharge = Math.max(0, Number(pmt.surcharge_amount_cents) || 0);
      const trkPaidCents = Math.round((parseFloat(pmt.amount) || 0) * 100);
      if (trkSurcharge > 0 && trkPaidCents > 0) {
        const proportional = Math.min(
          trkSurcharge,
          Math.round((Math.round(cumulativeRefundAmountDollars * 100) * trkSurcharge) / trkPaidCents),
        );
        if (proportional > (Number(pmt.refunded_surcharge_cents) || 0)) {
          await trx('payments').where({ id: pmt.id }).update({ refunded_surcharge_cents: proportional });
        }
      }
    }
    if (isFullRefund) {
      // Resolve the invoice from every available link (PI, metadata.invoice_id,
      // charge.payment_intent, invoices.stripe_charge_id) — a reconciled
      // charge-only payment has no PI, so a PI-only lookup would skip the restore
      // and strand the customer's applied credit.
      const invId = await resolveRefundedInvoiceId(trx, { pmt, charge, chargeId });
      // Ownership check before terminalizing (B03, the single-invoice twin of
      // the combined path's codex r36 P1): resolveRefundedInvoiceId reads
      // payments.metadata.invoice_id FIRST, which a dispute-created reopen
      // never clears — so after a replacement payment paid the reopened
      // invoice, refunding the ORIGINAL charge would flip that replacement-paid
      // invoice to refunded and return credit the replacement still consumes.
      // The invoice row decides: it is terminalized only when it still points
      // at the refunded PI (pay-page / saved-card) or the refunded charge (a
      // charge-only reconciled payment has no PI). A pre-settlement refund
      // (no pmt) resolved the invoice BY that PI/charge, so it always passes.
      // Not owned → only the ledger row (stamped above) carries the refund.
      // Locked FOR UPDATE — the same row lock returnAppliedCreditOnRefund takes
      // next — so a replacement settling in between cannot change the answer.
      let invoiceOwned = false;
      if (invId) {
        const refInvoice = await trx('invoices').where({ id: invId }).forUpdate().first('id', 'stripe_payment_intent_id', 'stripe_charge_id');
        invoiceOwned = require('../services/invoice-helpers').refundedPaymentOwnsInvoice(refInvoice, {
          paymentIntentId: pmt?.stripe_payment_intent_id || charge.payment_intent,
          chargeId,
        });
        if (!invoiceOwned) {
          logger.warn(`[stripe-webhook] full refund of charge ${chargeId}: invoice ${invId} is no longer owned by it (invoice PI ${refInvoice?.stripe_payment_intent_id || 'none'}, charge ${refInvoice?.stripe_charge_id || 'none'}) — left untouched, ledger row stamped only`);
        }
      }
      if (invId && invoiceOwned) {
        const { returnAppliedCreditOnRefund } = require('../services/customer-credit');
        await returnAppliedCreditOnRefund({ invoiceId: invId, createdBy: 'system:refund_webhook' }, trx);
        refundedInvoiceIds.push(invId);
        // Part of this bill was paid by hand (a part payment): the card refund cannot return it, so the office decides.
        const handCents = await handPartsPaidCents(trx, invId);
        if (handCents > 0) mixedRefunds.push({ invoiceId: invId, handCents });
        // Pre-settlement refund: charge.refunded arrived before payment_intent.succeeded
        // wrote the payments row (the update above hit 0 rows → pmt is null), but the
        // invoice still resolved + was marked 'refunded'. The later succeeded handler
        // skips refunded invoices, so without a row here the refunded receipt PDF + the
        // refund email have nothing to read. Insert a durable refunded marker (mirrors
        // the statement pre-settlement branch). Idempotent: a replay updates this row
        // above and finds it via pmt, so it won't double-insert.
        if (!pmt) {
          const inv = await trx('invoices').where({ id: invId }).first('customer_id', 'invoice_number');
          const [marker] = await trx('payments').insert({
            customer_id: inv?.customer_id || null,
            processor: 'stripe',
            stripe_payment_intent_id: charge.payment_intent || null,
            stripe_charge_id: chargeId,
            payment_date: etDateString(),
            amount: (charge.amount || refundAmountCents) / 100,
            status: 'refunded',
            refund_amount: cumulativeRefundAmountDollars,
            refund_status: 'full',
            stripe_refund_id: refundId,
            description: `Invoice ${inv?.invoice_number || invId} fully refunded`,
            metadata: JSON.stringify({ invoice_id: invId, source: 'invoice_refund', ...(refundId ? { stamped_refund_ids: [refundId] } : {}) }),
          }).returning('*');
          result = marker;
        }
      }
    }
    return result;
  });
  // A fence discovered under the lock means the refund BOUNCED — nothing
  // was stamped, and no refund email/clawback/alerts/bell may fire for money
  // Stripe kept (the refund.failed handler already notified the office).
  if (refundFencedInLock) return;
  for (const mixed of mixedRefunds) await alertMixedRefund(mixed, { chargeId, refundId });
  if (refundedPayment?.customer_id) {
    PaymentLifecycleEmail.sendRefundIssued({
      customerId: refundedPayment.customer_id,
      paymentId: refundedPayment.id,
      // NEVER fall back to the charge id. sendRefundIssued builds its
      // idempotency key from this value, and StripeService.refund() (the
      // admin-initiated path, which emails first) keys on the REFUND id — a
      // charge id here mints a different key, the dedupe misses, and the
      // customer gets the same refund email twice. resolveRefundIdForCharge
      // now throws rather than yield an unresolved id, so this is a standing
      // invariant guard rather than a live path: keep it, so reintroducing a
      // charge-id fallback takes a deliberate edit.
      refundId: refundId || null,
      refundAmount: refundAmountDollars,
      refundDate,
      refundReason,
    }).catch((emailErr) => {
      logger.warn(`[stripe-webhook] Refund issued email failed for charge ${chargeId}: ${emailErr.message}`);
    });
  }

  // Annual-prepay claw-back after a full refund — CRITICAL lifecycle
  // write, no .catch (codex r15 P1): a swallowed failure acknowledges the
  // webhook with active coverage still riding on refunded money, and no
  // cron reconciles active terms whose invoices are refunded. Propagate so
  // Stripe redelivers; the refund stamps above are idempotent on replay.
  // Never fall back to a non-refunded row and skip completely when the
  // combined charge was parked (B-01): parked cumulative-full partials and
  // fenced refunds deliberately leave rows 'paid' and must never cancel terms.
  if (isFullRefund && !combinedParkedInTx) {
    // A combined charge refunds N per-invoice rows — the annual-prepay
    // sync must see EVERY refunded share, not the arbitrary first row
    // (codex r4 P1: a prepay invoice elsewhere in the allocation would
    // keep active coverage on refunded money). Never fall back to a
    // non-refunded row (B-01), and lock/recheck each row FOR UPDATE so a
    // racing refund.failed bounce cannot be superseded by a stale clawback.
    const refundSyncRows = await db('payments')
      .where({ stripe_charge_id: chargeId, status: 'refunded' });
    for (const refundedRow of refundSyncRows) {
      await db.transaction(async (syncTrx) => {
        const annualPrepay = require('../services/annual-prepay-renewals');
        await annualPrepay.acquireTermiteGateForCharge(syncTrx, { paymentIds: [refundedRow.id] });
        const lockedRow = await syncTrx('payments').where({ id: refundedRow.id }).forUpdate().first();
        if (!lockedRow || String(lockedRow.status || '').toLowerCase() !== 'refunded'
          || (await isRefundFencedInTx(syncTrx, refundId, lockedRow))) {
          return;
        }
        await annualPrepay.syncTermForRefundedPayment(lockedRow, syncTrx);
      });
    }
  }

  // Best-effort setup-fee alert reconcile after refund + prepay claw-back (B-43).
  await reconcileSetupFeeAlertsForInvoices(refundedInvoiceIds);

  // Fire-and-forget health rescore after refund
  try {
    const payment = await db('payments').where({ stripe_charge_id: chargeId }).first();
    if (payment?.customer_id) {
      const customerHealth = require('../services/customer-health');
      customerHealth.scoreCustomer(payment.customer_id).catch(err => {
        logger.debug(`[stripe-webhook] Health rescore after refund: ${err.message}`);
      });
    }
  } catch (err) {
    logger.debug(`[stripe-webhook] Health rescore lookup failed: ${err.message}`);
  }

  // Dispatch combined-refund reconciliation alerts AFTER all critical refund
  // lifecycle work (refund email, annual-prepay claw-back, health rescore) so
  // a transient bell failure never skips coverage revocation while still
  // propagating HTTP 500 to Stripe to retry the deduped alert.
  await emitCombinedRefundAlerts(combinedRefundAlerts);

  // Notify admin bell + push of refund (after retryable combined-refund alert
  // dispatch, and keyed per refund so a webhook retry cannot repeat it).
  try {
    await triggerNotification('payment_refunded', {
      amount: refundAmountDollars,
      isFullRefund,
      invoiceId: ledgerInvoiceId(refundedPayment) || null,
    }, { dedupeKey: refundNotificationDedupeKey(chargeId, refundId) });
  } catch (e) {
    logger.warn(`[stripe-webhook] refund triggerNotification failed: ${e.message}`);
  }
}

function refundNotificationDedupeKey(chargeId, refundId) {
  return `payment-refunded:${chargeId}:${refundId || 'unknown'}`;
}

/**
 * refund.failed / charge.refund.updated(status=failed|canceled) — a refund we
 * already recorded bounced after creation. charge.refunded fires when the
 * refund is CREATED, before ACH refunds actually clear, so the books
 * optimistically show the money returned (payments row stamped, credit
 * restored, refund email sent). When the bank later rejects it, Stripe keeps
 * the money and nothing corrected the ledger — this handler reverts the
 * payments stamps and raises an operator signal for the parts that need a
 * human (restored account credit, the already-sent refund email, deposit
 * ledger flips).
 */
async function handleRefundFailed(refund) {
  const refundId = refund?.id || null;
  const chargeId = refund?.charge || null;
  const piId = refund?.payment_intent || null;
  const failedCents = Number(refund?.amount) || 0;
  const failedDollars = failedCents / 100;
  logger.warn(`[stripe-webhook] Refund ${refundId} FAILED (charge ${chargeId}): ${refund?.failure_reason || refund?.status || 'no reason given'}`);

  let payment = null;
  if (refundId) payment = await db('payments').where({ stripe_refund_id: refundId }).first();
  if (!payment && chargeId) payment = await db('payments').where({ stripe_charge_id: chargeId }).first();
  // ACH rows created by payment_intent.processing may not carry a charge id
  // yet — without the PI fallback an early bounce would take the notify-only
  // path, never record failed_refund_ids, and the late charge.refunded would
  // stamp the failed refund as successful.
  if (!payment && piId) payment = await db('payments').where({ stripe_payment_intent_id: piId }).first();

  // The admin notification is the ONLY durable operator signal for the side
  // effects this handler deliberately leaves to a human (restored credit,
  // statement cascade, deposit ledger) — Stripe will not retry an acked
  // event, so its insert must never be swallowed. For payments-backed
  // bounces it commits ATOMICALLY with the revert (a failure rolls both
  // back and the 500 makes Stripe retry the whole event); for the
  // no-payments case it throws for the same reason — nothing else was
  // written, so the retry is a clean re-run.
  const insertBounceNotification = async (conn, body) => {
    // Through NotificationService (connection: conn keeps it inside the
    // caller's transaction) so the admin bell policy chokepoint covers it.
    // bell: true — a failed refund is a money failure and must keep ringing
    // under GATE_ADMIN_BELL_POLICY. create() swallows insert errors into
    // null; rethrow so the transactional/throw-on-failure contract above
    // holds and Stripe retries the event.
    const notif = await NotificationService.create({
      recipientType: 'admin',
      category: 'billing',
      title: `Refund FAILED at the bank: $${failedDollars.toFixed(2)}`,
      body: `Stripe refund ${refundId || '(unknown id)'} on charge ${chargeId || piId || '(unknown)'} did not clear (${refund?.failure_reason || 'no reason given'}). ${body}`,
      icon: '⚠️',
      link: payment?.customer_id ? `/admin/invoices?customer=${payment.customer_id}` : '/admin/invoices',
      bell: true,
      connection: conn,
    });
    if (!notif) throw new Error('refund-failure notification insert failed');
  };

  // Combined full-balance charge (payIncludeBalance): the full-refund
  // handler stamped this refund onto EVERY allocation row, so its bounce
  // must unwind every row and restore every invoice — the single-row path
  // below would restore only .first() and leave the siblings 'refunded'
  // with their credit returned while Stripe kept the whole charge (codex
  // r3 P1). Partial refunds never stamp combined rows (they park for the
  // operator), so a stamped refund here is by construction the full one:
  // the unwind is a clean full reversal per row.
  {
    let combinedRefundMeta = {};
    try {
      combinedRefundMeta = payment?.metadata
        ? (typeof payment.metadata === 'string' ? JSON.parse(payment.metadata) : payment.metadata)
        : {};
    } catch { combinedRefundMeta = {}; }
    if (payment && combinedRefundMeta.combined_payment) {
      const rowChargeId = chargeId || payment.stripe_charge_id || null;
      const rowPiId = piId || payment.stripe_payment_intent_id || null;
      let resettleFencedPiId = null;
      const restored = [];
      const restoredForFeeReconcile = [];
      const duesRestores = [];
      await db.transaction(async (trx) => {
        // Same per-charge lock as charge.refunded's combined branch (codex
        // r12 P1) — the two unwinds are strictly ordered, so the refunded
        // stamp and the bounce fence can never interleave.
        if (rowChargeId) {
          await trx.raw(
            'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
            ['combined.refund.fence', String(rowChargeId)],
          );
        }
        const rows = rowChargeId
          ? await trx('payments').where({ stripe_charge_id: rowChargeId }).forUpdate()
          : await trx('payments').where({ stripe_payment_intent_id: rowPiId }).forUpdate();
        let alreadyRecorded = false;
        let neutralizedMarker = false;
        let anyUnwound = false;
        for (const row of rows) {
          let meta = {};
          try {
            meta = row.metadata ? (typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata) : {};
          } catch { meta = {}; }
          const failedIds = Array.isArray(meta.failed_refund_ids) ? meta.failed_refund_ids : [];
          const isPreSettlementMarker = meta.pre_settlement === true && !meta.invoice_id;
          if (refundId && failedIds.includes(refundId)) {
            // Replay after a crash between the marker neutralization and
            // the resettle (codex r8 P1): the fence must not suppress the
            // recovery it exists to retry — re-arm the (idempotent)
            // succeeded re-run for an already-neutralized marker.
            if (isPreSettlementMarker) {
              resettleFencedPiId = row.stripe_payment_intent_id || rowPiId;
            }
            alreadyRecorded = true;
            continue;
          }
          const stampedIds = Array.isArray(meta.stamped_refund_ids) ? meta.stamped_refund_ids : [];
          const wasStamped = !!refundId && (row.stripe_refund_id === refundId || stampedIds.includes(refundId));
          const nextMeta = {
            ...meta,
            failed_refund_ids: refundId ? [...failedIds, refundId] : failedIds,
            ...(refundId && stampedIds.includes(refundId)
              ? { stamped_refund_ids: stampedIds.filter((id) => id !== refundId) }
              : {}),
          };
          if (!wasStamped) {
            await trx('payments').where({ id: row.id }).update({ metadata: JSON.stringify(nextMeta) });
            continue;
          }
          // PRE-SETTLEMENT refund fence marker (codex r7 P0): this row is a
          // full-amount fence, not a settled share — flipping it to 'paid'
          // would either strand the invoices unsettled (the fenced
          // succeeded already recorded its orphan and will not retry) or
          // double-count the charge once a later succeeded settles the
          // per-invoice rows. Neutralize it and re-run the full succeeded
          // lifecycle after commit.
          if (isPreSettlementMarker) {
            await trx('payments').where({ id: row.id }).update({
              refund_amount: 0,
              refund_status: null,
              stripe_refund_id: null,
              status: 'canceled',
              // Amount zeroed too (codex r8 P1): same-charge consumers (the
              // dispute handlers' full-vs-partial sums, payout recon) must
              // not count a superseded full-amount marker beside the real
              // per-invoice rows; the original amount survives in metadata.
              amount: 0,
              metadata: JSON.stringify({ ...nextMeta, superseded_reason: 'pre_settlement_refund_bounced', superseded_marker_amount: Number(row.amount) || 0 }),
            });
            neutralizedMarker = true;
            resettleFencedPiId = row.stripe_payment_intent_id || rowPiId;
            continue;
          }
          anyUnwound = true;
          const {
            wasStillProcessing, debitAlreadyTerminal, settledNow, settledEventAtIso, settledPaymentDate,
          } = await resolveBouncedAchProcessingState(row, nextMeta, rowPiId);
          if (settledNow) {
            nextMeta.payment_state = 'paid';
            if (settledEventAtIso && !nextMeta.settled_event_at) nextMeta.settled_event_at = settledEventAtIso;
          }
          await trx('payments').where({ id: row.id }).update({
            refund_amount: 0,
            refund_status: null,
            stripe_refund_id: null,
            ...(row.status === 'refunded'
              ? {
                status: debitAlreadyTerminal ? 'failed' : (wasStillProcessing ? 'processing' : 'paid'),
                ...(settledPaymentDate ? { payment_date: settledPaymentDate } : {}),
                ...(debitAlreadyTerminal ? { failure_reason: 'ACH debit terminated before settling (refund bounced afterwards)' } : {}),
              }
              : {}),
            metadata: JSON.stringify(nextMeta),
          });
          const invId = meta.invoice_id || null;
          // Same hole as the single-payment restore: a stamped dues invoice
          // coming back (reopened or paid) beside a replacement dues invoice.
          // Found under the dues-month lock (TRY) before the flip, reconciled
          // after the commit.
          const duesRestore = invId
            ? await require('../services/invoice').prepareMembershipDuesRestore(trx, invId, { exceptPaymentId: row.id })
            : null;
          if (invId && debitAlreadyTerminal) {
            // Reopen like the failure path — the money never arrived.
            const termInvoice = await trx('invoices').where({ id: invId, status: 'refunded' }).first();
            if (termInvoice) {
              const reopenedStatus = nextInvoiceStatusAfterFailedPayment(termInvoice);
              const reopened = await trx('invoices').where({ id: invId, status: 'refunded' }).update({
                status: reopenedStatus,
                paid_at: null,
                stripe_payment_intent_id: null,
                stripe_charge_id: null,
                ach_processing_notified_at: null,
                updated_at: new Date(),
              });
              // Leaving 'refunded': retire the refunded-transition setup
              // side effects (codex #3591 r47 local P0) — the reopened
              // invoice's own line is collectible again.
              if (reopened > 0) {
                // The original comes back UNPAID (its debit never settled).
                if (duesRestore) duesRestore.originalStatus = reopenedStatus;
                duesRestores.push(duesRestore);
                restoredForFeeReconcile.push(invId);
                await require('../services/invoice').retireRodentSetupObligationForReinstatedInvoice(trx, invId);
              }
            }
          } else if (invId) {
            const flipped = await trx('invoices')
              .where({ id: invId, status: 'refunded' })
              .update(wasStillProcessing
                ? {
                  // Back to the in-flight state — the debit's own
                  // succeeded/failed event decides the final outcome.
                  status: 'processing',
                  paid_at: null,
                  updated_at: new Date(),
                }
                : {
                  status: 'paid',
                  // The refund cleared paid_at, and AR/overdue queries treat
                  // paid_at IS NULL as an outstanding balance (codex r11 P1)
                  // — restore the settlement timestamp with the status, from
                  // the ledger row's recorded settle time when available.
                  paid_at: nextMeta.settled_event_at || new Date().toISOString(),
                  updated_at: new Date(),
                });
            if (flipped > 0) {
              if (duesRestore) duesRestore.originalStatus = wasStillProcessing ? 'processing' : 'paid';
              duesRestores.push(duesRestore);
              restoredForFeeReconcile.push(invId);
            }
            if (flipped > 0) {
              // Leaving 'refunded' (codex #3591 r47 local P0): the money
              // stood, so the restored setup stamp / draft re-bill would
              // collect the fee twice — retire them with the flip.
              await require('../services/invoice').retireRodentSetupObligationForReinstatedInvoice(trx, invId);
            }
            if (flipped > 0 && !wasStillProcessing) restored.push(invId);
          }
        }
        if (alreadyRecorded && !restored.length && !neutralizedMarker) return; // replay
        // A PARKED partial refund's bounce never stamped any row (codex r15
        // P2): the loop only recorded failed_refund_ids — reporting "the
        // full refund bounced ... credit may need claw-back" would describe
        // an unwind and a credit return that never happened. Name the real
        // event: the parked reconciliation case's refund attempt failed.
        if (!anyUnwound && !neutralizedMarker) {
          // The parked case itself resolves with the bounce (codex r20
          // P2): Stripe kept the money, so there is no movement left to
          // attribute — leaving the per-refund orphan open would keep the
          // revenue queue reporting a refund that never cleared.
          if (refundId) {
            const resolvedParked = await trx('stripe_orphan_charges')
              .where({ resolved: false, source: 'combined_pay_webhook' })
              .where('stripe_payment_intent_id', 'like', `%:partial-refund:${refundId}`)
              .update({
                resolved: true,
                resolved_at: new Date(),
                resolution_notes: `Automatically resolved: refund ${refundId} FAILED at the bank — Stripe kept the money, no movement to reconcile`,
              });
            if (resolvedParked > 0) logger.info(`[stripe-webhook] bounce of parked partial refund ${refundId} resolved its reconciliation case`);
          }
          await insertBounceNotification(trx, `Combined balance charge ${rowChargeId || rowPiId}: a PARKED partial-refund attempt (${refundId || 'unknown id'}) failed at the bank — no rows were ever stamped and no credit was returned; its reconciliation case was auto-resolved (the money never moved).`);
          return;
        }
        await insertBounceNotification(trx, `Combined balance charge ${rowChargeId || rowPiId}: the full refund bounced — ${neutralizedMarker ? 'the pre-settlement refund fence was lifted and settlement re-runs from the PI' : `${rows.length} allocation rows unwound to paid and ${restored.length} invoices restored`}. Account credit that returnAppliedCreditOnRefund restored per invoice may need manual claw-back (it is deliberately not auto-reversed).${restored.length ? ' Any annual-prepay coverage the refund CANCELLED is not auto-revived (revival is dispute-marker-gated) — the paid-sync re-runs post-commit, but if coverage stays cancelled on a restored invoice, reactivate it manually.' : ''}`);
      });
      // Post-commit paid sync per restored invoice (codex r19 P1, single-
      // payment-branch parity): the refund already ran
      // syncTermForRefundedPayment and cancelled any prepay coverage; no
      // payment_intent.succeeded will ever fire for a bounce, so this is
      // the only re-sync. payment_pending terms reactivate through the
      // sanctioned state machine; refund-cancelled terms stay cancelled by
      // design (the notification above names the manual remediation).
      for (const duesRestoreCtx of duesRestores) {
        await require('../services/invoice').reconcileMembershipDuesRestore(duesRestoreCtx);
      }
      for (const restoredId of restored) {
        try {
          await require('../services/annual-prepay-renewals').syncTermForInvoicePayment(restoredId);
        } catch (syncErr) {
          logger.error(`[stripe-webhook] annual-prepay resync after combined refund bounce failed for invoice ${restoredId}: ${syncErr.message}`);
        }
      }
      await reconcileSetupFeeAlertsForInvoices(restoredForFeeReconcile);
      // Bounced pre-settlement refund → the money never left after all. If
      // the PI actually succeeded (its settle was fenced into an orphan),
      // run the FULL succeeded lifecycle now — guard chain, allocation
      // settle, orphan resolution, review/ACH/enroll/pause mirrors (codex
      // r7 P0+P1). Fail closed: an unreadable PI throws so Stripe
      // redelivers this bounce event and the (idempotent) path re-runs.
      if (resettleFencedPiId) {
        const bounceStripe = getStripe();
        if (!bounceStripe) throw new Error(`Combined refund bounce on unsettled PI ${resettleFencedPiId} but Stripe is unavailable to resettle; retry`);
        const fencedPi = await bounceStripe.paymentIntents.retrieve(resettleFencedPiId);
        if (fencedPi.status === 'succeeded') {
          await handleCombinedPaymentIntentSucceeded(fencedPi, null);
          logger.warn(`[stripe-webhook] combined refund bounce lifted the pre-settlement fence — PI ${resettleFencedPiId} re-ran the succeeded lifecycle`);
        } else {
          logger.warn(`[stripe-webhook] combined refund bounce lifted the pre-settlement fence — PI ${resettleFencedPiId} is ${fencedPi.status}, awaiting its own settle event`);
        }
      }
      return;
    }
  }

  if (!payment) {
    // Estimate-deposit refunds have no payments row — record the failed id
    // ON THE DEPOSIT so a late charge.refunded can't run the reversal for
    // money Stripe kept (handleDepositChargeReversed consults this fence).
    // Column-probed for pre-migration tolerance; the deposit-row lookup
    // doubles as the replay fence (both bounce events must notify once).
    let dep = null;
    if (piId && refundId) {
      try {
        const depCols = await db('estimate_deposits').columnInfo();
        if (depCols.failed_refund_ids) {
          dep = await db('estimate_deposits')
            .where({ stripe_payment_intent_id: piId })
            .first('id', 'failed_refund_ids', 'status');
        }
      } catch (err) {
        logger.warn(`[stripe-webhook] deposit bounce-fence probe failed for PI ${piId}: ${err.message}`);
      }
    }
    if (dep) {
      const parseFence = (v) => {
        if (Array.isArray(v)) return v;
        if (typeof v === 'string') { try { return JSON.parse(v || '[]'); } catch { return []; } }
        return [];
      };
      if (parseFence(dep.failed_refund_ids).includes(refundId)) return; // replay — already recorded + notified
      // Fence + notification commit ATOMICALLY (same invariant as the
      // payments-backed revert below): a notify failure must roll the fence
      // back and throw so Stripe retries — a committed fence with a lost
      // notification would send the retry into the replay check above and
      // ack silently, erasing the only operator signal. The fence list is
      // RE-READ under the row lock: two overlapping bounces for different
      // partial refunds would otherwise both write from the pre-transaction
      // snapshot, and the loser's id would vanish — un-fencing its late
      // charge.refunded.
      await db.transaction(async (trx) => {
        const locked = await trx('estimate_deposits')
          .where({ id: dep.id })
          .forUpdate()
          .first('failed_refund_ids', 'status');
        if (!locked) return;
        const failed = parseFence(locked.failed_refund_ids);
        if (failed.includes(refundId)) return; // recorded while we waited on the lock
        await trx('estimate_deposits')
          .where({ id: dep.id })
          .update({ failed_refund_ids: JSON.stringify([...failed, refundId]), updated_at: new Date() });
        await insertBounceNotification(trx, `Deposit ${dep.id} (status ${locked.status || dep.status}): the failed refund id was recorded — the deposit reversal will refuse this refund's late creation event. If the deposit was already flipped to refunded, restore its ledger manually.`);
      });
      return;
    }
    // No payments row and not a deposit — an invoice/statement refund whose
    // bounce outran settlement. Fence the refund id in stripe_failed_refunds
    // (PK = refund id) so the late charge.refunded can't stamp a refunded
    // marker, terminalize the invoice, or restore credit for money Stripe
    // kept. Same atomic fence+notification contract as the deposit branch;
    // table-probed for pre-migration tolerance.
    let fenceTableReady = false;
    if (refundId) {
      try {
        fenceTableReady = await db.schema.hasTable('stripe_failed_refunds');
        if (fenceTableReady) {
          const fenced = await db('stripe_failed_refunds').where({ stripe_refund_id: refundId }).first('stripe_refund_id');
          if (fenced) return; // replay — already recorded + notified
        }
      } catch (err) {
        logger.warn(`[stripe-webhook] refund-failed fence probe failed for ${refundId}: ${err.message}`);
        fenceTableReady = false;
      }
    }
    if (refundId && fenceTableReady) {
      // Fee-purpose PIs take the fee advisory lock around the fence write
      // (Codex #3153 r23 P1): the charge.refunded marker path re-checks
      // this fence under the same lock, so exactly one of {fence, marker}
      // wins — a bounced refund can never coexist with a terminal
      // refunded marker that replay-skips settlement. Lane identified from
      // trusted PI metadata; retrieve failure throws → event retries.
      let feePiLockKey = null;
      if (piId) {
        try {
          // Local pointer first (no Stripe round-trip for the common
          // non-fee case); fall back to trusted PI metadata for the rare
          // crashed-before-pointer charge. A detection failure throws so
          // the event retries — never an unlocked fence on uncertainty.
          const feePtr = await db('appointment_card_requests')
            .where({ no_show_payment_intent_id: piId })
            .first('id');
          if (feePtr) {
            feePiLockKey = `appointment_card_no_show_fee:${piId}`;
          } else {
            const fencePi = await require('../services/stripe').retrievePaymentIntent(piId);
            if (fencePi?.metadata?.purpose === 'appointment_card_no_show_fee') {
              feePiLockKey = `appointment_card_no_show_fee:${piId}`;
            }
          }
        } catch (detectErr) {
          // FAIL CLOSED (Codex #3153 r24 P0): fencing without the fee lock
          // could lose the fence/marker race — throw so Stripe retries.
          logger.error(`[stripe-webhook] fee-lane detection for failed refund ${refundId} errored — retrying event: ${detectErr.message}`);
          throw detectErr;
        }
      }
      await db.transaction(async (trx) => {
        if (feePiLockKey) {
          await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [feePiLockKey]);
          // A marker may have landed while we waited — if so, fall out and
          // let the normal row path (next retry) unwind it instead of
          // double-recording the fence.
          const rowInLock = await trx('payments').where({ stripe_payment_intent_id: piId }).first('id');
          if (rowInLock) {
            const e = new Error('fee payments row appeared before the fence — retry the event against the row');
            e.retryRefundFailed = true;
            throw e;
          }
        }
        // Combined pre-settlement marker race (codex r9 P1): serialize with
        // charge.refunded's marker insert on the same per-charge lock, and
        // re-check for rows that landed while waiting — if the refunded
        // marker (or settlement rows) committed first, retry this event so
        // the row-based unwind handles it instead of fencing alongside it.
        if (chargeId) {
          await trx.raw(
            'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
            ['combined.refund.fence', String(chargeId)],
          );
          const chargeRowInLock = await trx('payments').where({ stripe_charge_id: chargeId }).first('id');
          if (chargeRowInLock) {
            const e = new Error('payments row appeared for the charge before the fence — retry the event against the row');
            e.retryRefundFailed = true;
            throw e;
          }
        }
        await trx('stripe_failed_refunds').insert({
          stripe_refund_id: refundId,
          stripe_charge_id: chargeId,
          stripe_payment_intent_id: piId,
          context: 'refund.failed before settlement row',
        });
        await insertBounceNotification(trx, 'No payments row matched — the failed refund id was fenced, so its late charge.refunded creation event will be skipped. If an invoice or statement was already marked refunded, restore it manually.');
      });
      return;
    }
    await insertBounceNotification(db, 'No payments row matched — if this was an estimate-deposit refund, the deposit ledger may need a manual flip.');
    return;
  }

  // Pre-resolve the linked invoice (+ any prepay term the optimistic refund
  // cancelled) READ-ONLY before the transaction: a failed lookup (e.g. a
  // pre-migration table) inside the trx would poison it and wedge the event
  // in a retry loop; out here it just degrades the notification detail.
  let linkedInvoice = null;
  let cancelledPrepayTermId = null;
  try {
    let pMeta = {};
    try {
      pMeta = payment.metadata ? (typeof payment.metadata === 'string' ? JSON.parse(payment.metadata) : payment.metadata) : {};
    } catch { pMeta = {}; }
    // Same resolution ladder as resolveRefundedInvoiceId — a legacy
    // reconciled charge-only payment links its invoice via
    // invoices.stripe_charge_id, and charge.refunded terminalizes through
    // that fallback, so the bounce restore must reach it too.
    if (pMeta.invoice_id) {
      linkedInvoice = await db('invoices').where({ id: pMeta.invoice_id }).first('id', 'invoice_number');
    }
    if (!linkedInvoice && piId) {
      linkedInvoice = await db('invoices').where({ stripe_payment_intent_id: piId }).first('id', 'invoice_number');
    }
    const linkChargeId = chargeId || payment.stripe_charge_id || null;
    if (!linkedInvoice && linkChargeId) {
      linkedInvoice = await db('invoices').where({ stripe_charge_id: linkChargeId }).first('id', 'invoice_number');
    }
    if (linkedInvoice) {
      cancelledPrepayTermId = (await db('annual_prepay_terms')
        .where({ prepay_invoice_id: linkedInvoice.id, status: 'cancelled' })
        .first('id'))?.id || null;
    }
  } catch (err) {
    logger.warn(`[stripe-webhook] refund-failed invoice/term lookup failed: ${err.message}`);
  }

  // Fee-lane rows unwind UNDER the fee PI advisory lock (Codex #3153 r24
  // P1): settlement holds that lock while adopting marker values from a
  // plain (non-FOR UPDATE) read — without the same lock here, the unwind
  // can commit between settlement's read and write, and the stale adopted
  // values would resurrect the bounced refund amount and stamped id while
  // dropping failed_refund_ids. Lane from the row's own purpose metadata
  // first; pointer fallback fails CLOSED (throw → Stripe retries).
  let feeUnwindLockKey = null;
  const feeLockPiId = piId || payment.stripe_payment_intent_id || null;
  if (feeLockPiId) {
    let rowPurpose = null;
    try {
      const pm = payment.metadata ? (typeof payment.metadata === 'string' ? JSON.parse(payment.metadata) : payment.metadata) : {};
      rowPurpose = pm?.purpose || null;
    } catch { rowPurpose = null; }
    if (rowPurpose === 'appointment_card_no_show_fee') {
      feeUnwindLockKey = `appointment_card_no_show_fee:${feeLockPiId}`;
    } else {
      try {
        const feePtr = await db('appointment_card_requests')
          .where({ no_show_payment_intent_id: feeLockPiId })
          .first('id');
        if (feePtr) feeUnwindLockKey = `appointment_card_no_show_fee:${feeLockPiId}`;
      } catch (detectErr) {
        logger.error(`[stripe-webhook] fee-lane detection for refund unwind ${refundId} errored — retrying event: ${detectErr.message}`);
        throw detectErr;
      }
    }
  }

  let restoredInvoiceId = null;
  let restoredFeeInvoiceId = null;
  let duesRestoreContext = null;
  await db.transaction(async (trx) => {
    if (feeUnwindLockKey) {
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [feeUnwindLockKey]);
    }
    const row = await trx('payments').where({ id: payment.id }).forUpdate().first();
    if (!row) return;
    let meta = {};
    try {
      meta = row.metadata ? (typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata) : {};
    } catch { meta = {}; }
    // Replay fence: refund.failed and charge.refund.updated both fire for
    // one bounce (plus Stripe retries) — a bounce already recorded changed
    // nothing, so it must neither re-subtract nor re-notify (the first run
    // committed the notification atomically with this fence).
    const failedIds = Array.isArray(meta.failed_refund_ids) ? meta.failed_refund_ids : [];
    if (refundId && failedIds.includes(refundId)) return;
    const stampedIds = Array.isArray(meta.stamped_refund_ids) ? meta.stamped_refund_ids : [];
    const nextMeta = {
      ...meta,
      failed_refund_ids: refundId ? [...failedIds, refundId] : failedIds,
      // A bounced refund is no longer counted in refund_amount — drop it
      // from the stamped record too.
      ...(refundId && stampedIds.includes(refundId)
        ? { stamped_refund_ids: stampedIds.filter((id) => id !== refundId) }
        : {}),
    };

    // Only a refund that was actually STAMPED into this row may rewind the
    // cumulative amounts. stamped_refund_ids records EVERY refund whose
    // amount entered refund_amount (stripe_refund_id alone only remembers
    // the newest — a $40 partial overwritten by a later $20 stamp must still
    // be rewindable when the $40 bounces); the stripe_refund_id check keeps
    // legacy rows stamped before that record existed working. A bounce we
    // can't attribute is only RECORDED — subtracting it would erase EARLIER
    // cleared refunds. The recorded id makes handleChargeRefunded skip the
    // late creation stamp, and the notification flags the manual case.
    const wasStamped = !!refundId
      && (row.stripe_refund_id === refundId || stampedIds.includes(refundId));
    if (!wasStamped) {
      await trx('payments').where({ id: row.id }).update({ metadata: JSON.stringify(nextMeta) });
      await insertBounceNotification(trx, `Payment row ${row.id}: the bounce arrived before (or without) its creation stamp — amounts were left untouched and the late charge.refunded event will be skipped. If this refund was already recorded under an earlier stamp, reconcile refund_amount manually.`);
      return;
    }

    const priorRefundCents = Math.round((parseFloat(row.refund_amount) || 0) * 100);
    const nextRefundCents = Math.max(0, priorRefundCents - failedCents);
    const rowPaidCents = Math.round((parseFloat(row.amount) || 0) * 100);
    // Rewind the cumulative surcharge-returned tracker to match the new
    // refunded total (rs = R·S/(B+S), the inverse of the gross-up split) —
    // leaving it stale would make StripeService.refund treat the bounced
    // share as already returned and under-refund the retry. min() with the
    // current value: a bounce only ever REMOVES returned surcharge, and a
    // legacy row whose refunds were never grossed keeps its 0.
    const surchargeCents = Math.max(0, Number(row.surcharge_amount_cents) || 0);
    const currentReturnedSurcharge = Math.max(0, Number(row.refunded_surcharge_cents) || 0);
    const surchargeRewind = surchargeCents > 0 && rowPaidCents > 0 && currentReturnedSurcharge > 0
      ? {
          refunded_surcharge_cents: Math.min(
            currentReturnedSurcharge,
            Math.round((nextRefundCents * surchargeCents) / rowPaidCents),
          ),
        }
      : {};
    const achBounceState = nextRefundCents < rowPaidCents
      ? await resolveBouncedAchProcessingState(row, nextMeta, piId)
      : { wasStillProcessing: false, debitAlreadyTerminal: false, settledNow: false, settledEventAtIso: null, settledPaymentDate: null };
    if (achBounceState.settledNow) {
      nextMeta.payment_state = 'paid';
      if (achBounceState.settledEventAtIso && !nextMeta.settled_event_at) {
        nextMeta.settled_event_at = achBounceState.settledEventAtIso;
      }
    }
    const restoredPaymentStatus = achBounceState.debitAlreadyTerminal
      ? 'failed'
      : (achBounceState.wasStillProcessing ? 'processing' : 'paid');
    await trx('payments').where({ id: row.id }).update({
      ...surchargeRewind,
      refund_amount: nextRefundCents / 100,
      // A surviving remainder means an EARLIER partial did clear; when the
      // bounce erased the whole refund, CLEAR the status — consumers treat
      // any non-null refund_status as refund activity (Customer360 hides the
      // Refund button on !!refund_status; prepay reconciliation skips rows
      // with one), and a fully-bounced refund must leave the row refundable.
      // failed_refund_ids in metadata stays as the durable record.
      refund_status: nextRefundCents > 0 ? 'partial' : null,
      // The row's "current refund" pointer must never name money Stripe
      // kept: cleared outright when the bounce erased the whole refund, and
      // when an earlier partial survives, repointed at the newest surviving
      // stamped id (or cleared for legacy rows with no stamped record).
      ...(nextRefundCents === 0
        ? { stripe_refund_id: null }
        : (row.stripe_refund_id === refundId
          ? { stripe_refund_id: stampedIds.filter((id) => id !== refundId).pop() || null }
          : {})),
      // Restore actual debit state when a full refund bounces: an unsettled
      // processing ACH row verifies the live PaymentIntent and restores to
      // 'processing', 'failed', or 'paid' (with actual settlement date/time
      // when the debit succeeded while refunded).
      ...(row.status === 'refunded' && nextRefundCents < rowPaidCents
        ? {
            status: restoredPaymentStatus,
            ...(achBounceState.settledPaymentDate ? { payment_date: achBounceState.settledPaymentDate } : {}),
            ...(achBounceState.debitAlreadyTerminal
              ? { failure_reason: 'ACH debit terminated before settling (refund bounced afterwards)' }
              : {}),
          }
        : {}),
      metadata: JSON.stringify(nextMeta),
    });

    let invoiceRestored = null;
    if (linkedInvoice && nextRefundCents < rowPaidCents) {
      const restoredOutcome = await restoreSingleInvoiceOnRefundBounce(trx, {
        linkedInvoice,
        paymentRow: row,
        rowId: row.id,
        nextMeta,
        achBounceState,
      });
      if (restoredOutcome.duesRestore) duesRestoreContext = restoredOutcome.duesRestore;
      if (restoredOutcome.invoiceRestored) invoiceRestored = restoredOutcome.invoiceRestored;
      if (restoredOutcome.restoredPaidInvoiceId) restoredInvoiceId = restoredOutcome.restoredPaidInvoiceId;
      if (restoredOutcome.restoredFeeInvoiceId) restoredFeeInvoiceId = restoredOutcome.restoredFeeInvoiceId;
    }

    // Operator signal: the reverts above are mechanical, but the remaining
    // side effects of the optimistic refund are DELIBERATELY not
    // auto-reversed — account credit restored by returnAppliedCreditOnRefund
    // may already be spent (a mechanical claw-back could drive a balance
    // negative), a payer statement reopened by the cascade reversal may have
    // re-collection in flight, and the customer already got a "refund
    // issued" email. Name the exact records so the human reconciles
    // specifics.
    let sideEffectHint = '';
    if (invoiceRestored) sideEffectHint += ` Invoice ${invoiceRestored} was restored to paid; verify its restored account credit (may need to be re-applied/clawed back).`;
    else if (linkedInvoice) sideEffectHint += ` Check invoice ${linkedInvoice.invoice_number || linkedInvoice.id}: restored account credit may need to be re-applied/clawed back.`;
    if (cancelledPrepayTermId) sideEffectHint += ` Annual-prepay term ${cancelledPrepayTermId} was CANCELLED by the refund — the paid-sync is re-run, but refund-cancelled terms are not auto-revived (revival is dispute-marker-gated); if coverage stays cancelled, reactivate it manually.`;
    if (row.statement_id) sideEffectHint += ` Statement S-${row.statement_id} was reversed to owed at refund time — reconcile before it re-collects.`;
    await insertBounceNotification(trx, `Payment row ${row.id} was reverted to collected — a refund-issued email already went out to the customer.${sideEffectHint}`);
  });

  // Post-commit: re-run the annual-prepay paid sync for a restored invoice —
  // no payment_intent.succeeded will ever fire for a bounce, so nothing else
  // re-syncs coverage. For a payment_pending term this reactivates it through
  // the sanctioned state machine; a refund-cancelled term stays cancelled
  // (revival is deliberately dispute-marker-gated — see the notification).
  if (restoredInvoiceId) {
    try {
      await require('../services/annual-prepay-renewals').syncTermForInvoicePayment(restoredInvoiceId);
    } catch (err) {
      logger.error(`[stripe-webhook] annual-prepay resync after refund bounce failed for invoice ${restoredInvoiceId}: ${err.message}`);
    }
  }
  await reconcileSetupFeeAlertsForInvoices([restoredFeeInvoiceId]);
  // A replacement dues invoice (or a collected month) that now sits beside the
  // restored original: voided if unpaid, otherwise an office alert (best effort).
  await require('../services/invoice').reconcileMembershipDuesRestore(duesRestoreContext);

  // Appointment-fee pre-settlement refund marker whose refund BOUNCED
  // (Codex #3153 r18 P1): Stripe kept the fee, but the acknowledged
  // succeeded event will never retry — re-run idempotent settlement so the
  // retained fee gets its paid invoice + receipt (the settle transaction
  // adopts the unwound marker row).
  if (piId) {
    // NO catch around the re-settlement (Codex #3153 r19 P1): a failure
    // must propagate so Stripe retries — acknowledging would permanently
    // strand the retained fee without its paid invoice.
    const feeRow = await db('payments').where({ stripe_payment_intent_id: piId }).first('metadata');
    let feeMeta = {};
    try {
      feeMeta = feeRow && feeRow.metadata ? (typeof feeRow.metadata === 'string' ? JSON.parse(feeRow.metadata) : feeRow.metadata) : {};
    } catch { feeMeta = {}; }
    if (feeMeta.purpose === 'appointment_card_no_show_fee' && feeMeta.pre_settlement_refund === true && !feeMeta.invoice_id) {
      const { resettleAppointmentFeeFromPi } = require('../services/appointment-card-request');
      await resettleAppointmentFeeFromPi(piId);
    }
  }
}

/**
 * payment_method.automatically_updated — Stripe's card account updater renewed
 * a saved card (new expiry, sometimes a new last four). Refresh the card by id
 * through card-details-sync refreshCardFromStripe: it re-reads the card from
 * Stripe (never the event payload) and writes a row only while it still holds
 * what was read before that read, so neither an older event delivered late nor
 * an overlapping daily refresh can overwrite newer details. Errors propagate:
 * the dispatcher records them and Stripe retries; stripe_webhook_events already
 * dedupes replays. Gated by GATE_CARD_DETAILS_SYNC.
 */
async function handlePaymentMethodAutomaticallyUpdated(paymentMethod) {
  const featureGates = require('../config/feature-gates');
  const syncLive = typeof featureGates.cardDetailsSyncLive === 'function'
    ? featureGates.cardDetailsSyncLive()
    : featureGates.gates?.cardDetailsSync === true;
  if (!syncLive) {
    logger.info(`[stripe-webhook] Card auto-update ignored (GATE_CARD_DETAILS_SYNC off): ${paymentMethod.id}`);
    return;
  }
  const hasLocal = await db('payment_methods')
    .where({ stripe_payment_method_id: paymentMethod.id })
    .first('id');
  if (!hasLocal) {
    logger.info(`[stripe-webhook] Card auto-update skipped (unknown local PM): ${paymentMethod.id}`);
    return;
  }
  const result = await require('../services/card-details-sync')
    .refreshCardFromStripe(paymentMethod.id, { source: 'webhook' });
  if (result.stripeMissing) throw new Error('Stripe not configured: cannot re-read payment method for card auto-update');
  if (result.conflict) throw new Error('Card auto-update kept meeting a concurrent refresh; Stripe will deliver it again');
  if (result.detached) {
    logger.info(`[stripe-webhook] Card auto-update skipped (no Stripe customer): ${paymentMethod.id}`);
    return;
  }
  logger.info(`[stripe-webhook] Card auto-update applied to ${result.updated} saved card row(s): ${paymentMethod.id}`);
}

/**
 * payment_method.detached — Remove from our DB
 */
async function handlePaymentMethodDetached(paymentMethod) {
  const { getAutopaySelectedMethodIds } = require('../services/autopay-eligibility');
  const pmId = paymentMethod.id;
  logger.info(`[stripe-webhook] Payment method detached: ${pmId}`);

  // Read the rows BEFORE deleting: an out-of-band detach (Stripe dashboard,
  // support tooling) previously left customers.autopay_enabled pointing at a
  // method row that no longer exists — the admin UI showed Auto Pay Active
  // while collection threw "No Stripe autopay payment method on file".
  //
  // The delete and the customer Auto Pay cleanup commit TOGETHER, and a
  // failure ESCAPES to the dispatcher (Codex #2853 r2 P1): the old shape
  // deleted first and swallowed cleanup errors, so a transient
  // customers-update failure acked the webhook with the row already gone —
  // the Stripe retry then found no payment_methods row, could never learn
  // which customer pointer to clear, and Auto Pay stayed falsely Active.
  // A rollback keeps the row, so the retry re-enters with intact state.
  const disabledCustomers = [];
  const removedRows = [];
  await db.transaction(async (trx) => {
    // Lock order = CUSTOMER first, then the method rows — the same order
    // enrollConsentedMethod, DELETE /cards/:id, PUT /billing/autopay and
    // PUT /cards/:id/default take (pre-push r2 P0/P1). Resolving "which
    // rows Auto Pay is using" from an unlocked snapshot let a concurrent
    // replacement select the detached row after the read (Auto Pay left
    // pointing at a deleted row) or move away from it (this cleanup then
    // disabled the NEW method). The customer ids come from an unlocked
    // pre-read; the locked re-read below is what the reconciliation uses.
    const ownerIds = (await trx('payment_methods')
      .where({ stripe_payment_method_id: pmId })
      .select('customer_id')).map((r) => r.customer_id);
    for (const customerId of [...new Set(ownerIds)].sort()) {
      await trx('customers').where({ id: customerId }).forUpdate().first('id');
    }
    const rows = await trx('payment_methods')
      .where({ stripe_payment_method_id: pmId })
      .forUpdate()
      .select('id', 'customer_id', 'is_default', 'autopay_enabled',
        'method_type', 'card_brand', 'last_four', 'bank_name', 'bank_last_four');
    removedRows.push(...rows);

    // Which of these rows Auto Pay is USING — the same canonical identity
    // the portal removal guard and row hierarchy use (pre-push r1 P1:
    // the old pointer-only check missed the chargeable fallback the walk
    // would bill when the pointer is ineligible). Computed under the locks
    // and BEFORE the delete so the fallback walk can still see the row; a
    // failed read throws and rolls back (fail loud, retry).
    const inChargeRowIds = new Set();
    for (const customerId of new Set(rows.map((r) => r.customer_id))) {
      const ids = await getAutopaySelectedMethodIds({ id: customerId }, trx, { rethrow: true });
      for (const id of ids) inChargeRowIds.add(String(id));
    }

    const deleted = await trx('payment_methods')
      .where({ stripe_payment_method_id: pmId })
      .del();

    if (deleted > 0) {
      logger.info(`[stripe-webhook] Removed ${deleted} payment method(s) from DB: ${pmId}`);
    }

    // Card removal is REVOCATION for one-time card holds too (PR
    // card-hold-park pre-push r11 P0): a still-'held' hold on the detached
    // method — parked for a rebooked visit or awaiting completion — must
    // die WITH the card, atomically, or a later charge could self-heal the
    // detached method back on and collect after revocation. parked_at is
    // cleared so the released row reads as fully resolved.
    const revokedHolds = await trx('estimate_card_holds')
      .where({ stripe_payment_method_id: pmId, status: 'held' })
      .update({ status: 'released', parked_at: null, park_reason: null, updated_at: trx.fn.now() });
    if (revokedHolds > 0) {
      logger.info(`[stripe-webhook] Released ${revokedHolds} card hold(s) on detached method ${pmId} — card removal is revocation`);
    }

    for (const row of rows) {
      if (!inChargeRowIds.has(String(row.id))) continue;
      // Mirror removeCard's cleanup (_disableAutopayIfMethodRemoved):
      // disable honestly rather than silently promoting another method —
      // enrollment is consent-gated and never auto-picks a replacement.
      await trx('customers')
        .where({ id: row.customer_id })
        .update({ autopay_enabled: false, autopay_payment_method_id: null });
      // The opt-out EVENT commits with the opt-out STATE: autopay_log is
      // guard input for enrollConsentedMethod's opted_out_after_authorization
      // check, and a failed insert rolls the whole cleanup back — the
      // dispatcher 500s and Stripe retries into intact state.
      await require('../services/autopay-log').logAutopay(row.customer_id, 'autopay_disabled', {
        details: { source: 'payment_method_detached', payment_method_id: row.id, stripe_payment_method_id: pmId },
        db: trx,
        required: true,
      });
      disabledCustomers.push(row);
    }
  });

  for (const row of disabledCustomers) {
    logger.info(`[stripe-webhook] Auto Pay disabled for customer ${row.customer_id} — in-charge method ${row.id} detached out-of-band`);
  }

  // Record a canonical payment_method_removed audit event so card-on-file
  // reminders catch out-of-band detachments even if email or email gate is off (B-50).
  for (const row of removedRows) {
    await require('../services/autopay-log').logAutopay(row.customer_id, 'payment_method_removed', {
      paymentMethodId: row.id,
      details: { source: 'stripe_webhook_detached', stripe_payment_method_id: pmId, method_type: row.method_type || null },
    }).catch((logErr) => {
      logger.warn(`[stripe-webhook] payment_method_removed log failed for customer ${row.customer_id}: ${logErr.message}`);
    });
  }

  // The customer cares about the resulting account state, not which surface
  // detached the method (owner ruling 2026-08-27) — a Stripe-dashboard
  // removal gets the same lifecycle notice as a portal removal. After
  // commit, fire-and-forget, gated inside the sender.
  for (const row of removedRows) {
    const autopayDisabled = disabledCustomers.some((d) => d.id === row.id);
    void require('../services/payment-lifecycle-email').sendPaymentMethodRemoved({
      customerId: row.customer_id,
      method: row,
      autopayDisabled,
      removedAt: new Date(),
    }).catch((emailErr) => {
      logger.warn(`[stripe-webhook] payment method removed email failed for customer ${row.customer_id}: ${emailErr.message}`);
    });
  }
}

function isStaleSaveOnlyPortalWebhook(setupIntent, wavesCustomerId) {
  const SaveOnlyStamp = require('../services/portal-save-only-card');
  if (!SaveOnlyStamp.setupIntentSavesOnly(setupIntent) || SaveOnlyStamp.saveOnlyStampIsCurrent(setupIntent)) return false;
  logger.warn(`[stripe-webhook] portal-add-method save-only SI ${setupIntent?.id}: stamped text version ${setupIntent?.metadata?.consent_text_version || 'absent'} is not the current save-only one, nothing saved or recorded (customer ${wavesCustomerId})`);
  return true;
}

async function completePortalSaveOnlyWebhook(setupIntent, wavesCustomerId, saved, contactIntentAuth) {
  const SaveOnlyCard = require('../services/portal-save-only-card');
  const ContactGrants = require('../services/contact-access-grants');
  if (!SaveOnlyCard.setupIntentSavesOnly(setupIntent)) return false;
  const settled = await SaveOnlyCard.finishSaveOnlyAdd({
    customerId: wavesCustomerId,
    method: saved,
    ...SaveOnlyCard.saveOnlyEvidence(setupIntent),
    via: 'portal_add_method_webhook',
    ...(ContactGrants.isContactSetupIntent(setupIntent) ? { contactSetupIntent: setupIntent } : {}),
  });
  if (settled?.contactRevoked) {
    logger.warn(`[stripe-webhook] portal-add-method save-only SI ${setupIntent?.id} skipped (contact_access_revoked) for ${wavesCustomerId}`);
    return true;
  }
  ContactGrants.notifyWebhookContactCardSave(contactIntentAuth, setupIntent);
  return true;
}

async function completeContactPortalAddMethodWebhook({ setupIntent, wavesCustomerId, saved, stripePmId, needsEnrollmentScopedConsent, contactIntentAuth }) {
  const ContactGrants = require('../services/contact-access-grants');
  if (!ContactGrants.isContactSetupIntent(setupIntent)) return false;
  const ConsentService = require('../services/payment-method-consents');
  const source = isBankMethodType(saved.method_type) ? 'portal_add_bank' : 'portal_add_card';
  try {
    const enrollment = await ContactGrants.completeContactConsentAndEnrollInTx({
      customerId: wavesCustomerId,
      setupIntent,
      isBank: isBankMethodType(saved.method_type),
      needsConsent: needsEnrollmentScopedConsent,
      consentArgs: {
        customerId: wavesCustomerId,
        paymentMethodId: saved.id,
        stripePaymentMethodId: stripePmId,
        source,
        methodType: saved.method_type || 'card',
      },
      enrollArgs: {
        customerId: wavesCustomerId,
        paymentMethodId: saved.id,
        source,
        details: { via: 'portal_add_method_webhook', setup_intent_id: setupIntent.id },
        authorizedAt: setupIntent.created ? new Date(setupIntent.created * 1000) : null,
      },
    });
    await ConsentService.linkPaymentMethodId(stripePmId, saved.id);
    if (enrollment.enrolled || enrollment.reason === 'already_enrolled') {
      ContactGrants.notifyWebhookContactCardSave(contactIntentAuth, setupIntent);
    } else {
      logger.warn(`[stripe-webhook] portal-add-method enrollment refused (${enrollment.reason}) for customer ${wavesCustomerId} pm ${stripePmId}`);
    }
  } catch (err) {
    if (err?.contactAccessError) {
      logger.warn(`[stripe-webhook] portal-add-method SI ${setupIntent?.id} skipped under lock (${err.code}) for ${wavesCustomerId}`);
      return true;
    }
    throw err;
  }
  return true;
}

/**
 * setup_intent.succeeded — Log for auditing
 */
async function handleSetupIntentSucceeded(setupIntent, { eventCreatedAt = null } = {}) {
  // One-time card-on-file hold capture (dark until ONE_TIME_CARD_HOLD): record
  // the saved payment method onto the pending hold row so accept can be
  // satisfied even if the client never echoes the setupIntentId back.
  // Replay-safe; no-op when the intent isn't a card hold.
  if (setupIntent.metadata?.purpose === 'estimate_card_hold') {
    try {
      const CardHolds = require('../services/estimate-card-holds');
      await CardHolds.handleCardHoldSetupIntentSucceeded(setupIntent);
    } catch (err) {
      logger.error(`[stripe-webhook] card-hold SetupIntent handling failed: ${err.message}`);
    }
    return;
  }
  // "Secure your appointment" capture (appointment-card-request funnel,
  // dark until APPOINTMENT_CARD_REQUEST): durability backstop when the
  // customer finishes 3DS but the browser never posts /complete — Stripe
  // is the only durable signal, and without this the request stays pending
  // and the card is never saved/enrolled (Codex #2771). Idempotent with
  // the page path (only a pending row completes). Transient failures THROW
  // so Stripe's retry schedule re-runs it; permanent states (mismatch,
  // no-longer-needed visit, already completed) ack and drop.
  // Tap to Pay card save (GATE_TAP_SAVE_CARD): a card_present SetupIntent with
  // no `purpose`, marked by source + request id. Recovery for an app that
  // disconnected after Stripe succeeded or whose terminal token expired; the
  // same verify + completion tail as /complete-setup, so whichever finishes
  // first wins. Transient states throw so Stripe redelivers; permanent states
  // (empty generated_card, request closed) ack and drop.
  if (setupIntent.metadata?.source === 'admin_tap_to_pay' && setupIntent.metadata?.appointment_card_request_id) {
    const result = await require('../services/terminal-save-card').completeTerminalSetupFromWebhook(setupIntent);
    if (!result.ok && result.retry) {
      throw annotateSetupIntentWebhookError(
        new Error(`tap card save ${setupIntent.id} ${result.code} — retry`),
        { handlerBranch: 'admin_tap_to_pay', retryClass: 'expected_retry', reasonCode: result.code },
      );
    }
    return;
  }
  if (setupIntent.metadata?.purpose === 'appointment_card_request') {
    const AppointmentCardRequests = require('../services/appointment-card-request');
    const result = await AppointmentCardRequests.completeSecureCardCaptureFromWebhook(setupIntent);
    if (result?.code === 'completion_failed' || result?.code === 'completion_in_progress') {
      throw annotateSetupIntentWebhookError(
        new Error(`appointment card capture ${setupIntent.id} ${result.code} — retry`),
        { handlerBranch: 'appointment_card_request', retryClass: 'expected_retry', reasonCode: result.code },
      );
    }
    return;
  }
  // Standalone Auto Pay setup link (kind='customer' rows, GATE_AUTOPAY_SETUP_LINK):
  // same backstop contract as the visit lane — transient states rethrow so
  // Stripe retries; permanent states ack and drop.
  if (setupIntent.metadata?.purpose === 'autopay_setup_link') {
    const AutopaySetupLink = require('../services/autopay-setup-link');
    const result = await AutopaySetupLink.completeAutopaySetupCaptureFromWebhook(setupIntent, { eventCreatedAt });
    // verification_failed is a TRANSIENT lookup failure (Stripe pm read or
    // the ACH-state read) — this backstop may be the only durable path
    // when the browser never completes, so it must retry, not ack
    // (pre-push Codex P1). bank_not_allowed / intent_mismatch /
    // no_longer_needed are permanent and ack.
    if (['completion_failed', 'completion_in_progress', 'verification_failed'].includes(result?.code)) {
      throw annotateSetupIntentWebhookError(
        new Error(`autopay setup capture ${setupIntent.id} ${result.code} — retry`),
        { handlerBranch: 'autopay_setup_link', retryClass: 'expected_retry', reasonCode: result.code },
      );
    }
    return;
  }
  // Recurring card-on-file capture (dark until RECURRING_CARD_ON_FILE):
  // durability backstop for the accept path's awaited enrollment. The accept
  // handler normally enrolls inline; this re-runs the same idempotent
  // save → consent → enroll when the event lands AFTER the accept committed
  // (3DS redirect the browser never finished, or a crash between the accept
  // commit and the inline enrollment). A pre-accept delivery no-ops silently —
  // an abandoned capture must not enroll anything, and the accept path owns
  // the normal case. The exemption guards below are the ones that stay
  // authoritative POST-accept — payer-billed, invoice-mode, commercial
  // manual-billing, and a prepay conversion. (The accept-time resolver's
  // plan-member check is deliberately NOT reused: the accept itself converts
  // the customer into a plan member, so re-running it here would no-op the
  // backstop for exactly the signups it exists to heal.) Enrollment itself is
  // idempotent — an already-enrolled inline run skips as already_enrolled.
  if (setupIntent.metadata?.purpose === 'estimate_recurring_card' && setupIntent.payment_method) {
    const RecurringCards = require('../services/recurring-card-on-file');
    const estimate = await db('estimates').where({ id: setupIntent.metadata.estimate_id }).first();
    if (!estimate) return;
    // A customer's own plan quote that staff changed is never accepted: the accept refuses it, and no writer turns
    // its options back off (the customer's next tap replaces it). The page drops a card it captured there by several
    // paths, so retire the capture here, on this event's next delivery, instead of waiting for an accept that cannot
    // come: one place for every path the tab took. Stripe unable to confirm = retry. It runs before the kill switch
    // below (codex pre-push P1): the switch stops new captures, and must not strand the cleanup of one already made.
    if (estimate.status !== 'accepted'
      && require('../services/cancellation-resolution/restart').staffChangedQuoteRefusal(estimate)) {
      const retired = await RecurringCards.retireOrphanedCaptureIntent({ estimate, setupIntentId: setupIntent.id });
      if (!retired.ok) {
        throw annotateSetupIntentWebhookError(
          new Error(`recurring card capture ${setupIntent.id} on a refused plan quote ${estimate.id} could not be retired — retry later`),
          { handlerBranch: 'estimate_recurring_card', retryClass: 'expected_retry', reasonCode: 'refused_quote_retire_failed' },
        );
      }
      return;
    }
    // Kill switch stops NEW captures — it must not strand committed ones
    // (r4 P2): an accepted estimate already suppressed its pay link
    // expecting Auto Pay, so this durable recovery still enrolls even when
    // the flag is off. Flag-off + not-yet-accepted acks and drops (no
    // retry loop for a killed feature).
    if (!RecurringCards.isRecurringCardOnFileEnabled() && estimate.status !== 'accepted') return;
    // This event normally arrives BEFORE the accept commits (the customer
    // confirms the card, then clicks through the deposit + accept). Acking it
    // then would burn the only durable retry this capture has — a deploy/crash
    // between the accept commit and the awaited inline enrollment would leave
    // the plan accepted with no Auto Pay card and no alert (Codex #2668
    // round-4 P2). THROW instead: the dispatcher records the error and 500s,
    // Stripe retries on backoff, and the reclaim path re-runs this handler —
    // by then the estimate is accepted (enroll) or terminal (ack + drop).
    // Bounded noise: retries stop as soon as the estimate leaves the
    // still-acceptable state or Stripe's retry window ends; a normal signup
    // sees at most a couple of benign "awaiting accept" retries, and the
    // inline accept-path enrollment makes them no-op as already_enrolled.
    if (estimate.status !== 'accepted') {
      const { isEstimateAcceptActive } = require('./estimate-public');
      if (isEstimateAcceptActive(estimate)) {
        throw annotateSetupIntentWebhookError(
          new Error(`recurring card capture for estimate ${estimate.id} is awaiting accept — retry later`),
          { handlerBranch: 'estimate_recurring_card', retryClass: 'expected_retry', reasonCode: 'awaiting_accept' },
        );
      }
      return; // terminal estimate — abandoned capture, nothing to enroll
    }
    // The FINAL accepted lane wins (Codex #2668 round-2): one-time accepts,
    // invoice-mode, commercial manual billing, and the prepay lane never
    // enroll. A payment-pending prepay term deliberately keeps billing_mode
    // 'per_application' until the invoice is paid, so any prepay term sourced
    // from THIS estimate marks the lane, not just billing_mode. These are
    // PERMANENT skips (ack the event); UNCERTAIN lookups throw instead —
    // Stripe's retry is the durable path, and a soft skip here would silently
    // drop the backstop (round-4: resolveForInvoice is fail-soft by default,
    // and the payer must be checked against the ACCEPTED job's per-job scope,
    // not just the customer default).
    const { findLinkedUpcomingAppointment } = require('./estimate-public');
    const { isCommercialAutoAcceptEstimate } = require('../services/estimate-commercial-identity');
    if (!estimate.customer_id
      || estimate.accepted_service_mode === 'one_time'
      || estimate.bill_by_invoice === true
      || isCommercialAutoAcceptEstimate(estimate)) {
      return;
    }
    const customer = await db('customers').where({ id: estimate.customer_id }).first('billing_mode');
    let prepayLane = customer?.billing_mode === 'annual_prepay';
    if (!prepayLane) {
      prepayLane = (await db.schema.hasTable('annual_prepay_terms'))
        && !!(await db('annual_prepay_terms').where({ source_estimate_id: estimate.id }).first('id'));
    }
    if (prepayLane) return;
    // Bound to the ACCEPTED intent (Codex #3723 r2 P1): the accept stamps
    // the SetupIntent it verified; any other recurring intent for this
    // estimate is a superseded capture (e.g. a bank intent the kill switch
    // refused, replaced by a card-only one) and must not enroll. Legacy
    // accepts without the stamp keep the pre-stamp behavior.
    let estimateData = estimate.estimate_data;
    if (typeof estimateData === 'string') {
      try { estimateData = JSON.parse(estimateData); } catch { estimateData = null; }
    }
    const acceptedIntentId = estimateData?.acceptedRecurringCardSetupIntentId || null;
    if (acceptedIntentId && acceptedIntentId !== setupIntent.id) {
      logger.info(acceptedIntentId === RecurringCards.ACCEPTED_NO_CAPTURE_MARKER
        ? `[stripe-webhook] recurring card intent ${setupIntent.id} was never bound — estimate ${estimate.id} accepted without a verified capture — not enrolling`
        : `[stripe-webhook] recurring card intent ${setupIntent.id} superseded by accepted ${acceptedIntentId} (estimate ${estimate.id}) — not enrolling`);
      return;
    }
    // The intent the accept COMMITTED with was judged under the customer
    // lock at accept time — recovery honors that decision (a gate flip after
    // a committed bank accept must not strand the plan without Auto Pay;
    // pre-push Codex P0). Only a LEGACY accept with no stamp re-applies the
    // bank policy here, and a refusal bells the office instead of dropping
    // silently. A lookup failure on a bank-capable intent rethrows (retry).
    const boundToAccept = !!acceptedIntentId && acceptedIntentId === setupIntent.id;
    // An UNSTAMPED accept (legacy, or RECURRING_CARD_ON_FILE off at accept)
    // is the one path where the event payload is the only evidence — and
    // that payload is the intent as it succeeded. A "use a different
    // payment method" replacement since then lives only in Stripe metadata
    // (`retired` / `replaced_by`), so re-read the intent live before
    // enrolling (GitHub Codex #4144 r3 P1). A retired capture is a
    // permanent skip (ack); an unreadable one rethrows for Stripe's retry.
    // A stamped accept was judged under the row lock, where a retirement
    // cannot have landed, and no replacement is minted after acceptance.
    if (!boundToAccept) {
      const { retrieveSetupIntent } = require('../services/stripe');
      let live = null;
      try {
        live = await retrieveSetupIntent(setupIntent.id);
      } catch (err) {
        throw annotateSetupIntentWebhookError(
          new Error(`recurring card intent ${setupIntent.id} live read failed (${err.message}) — retry`),
          { handlerBranch: 'estimate_recurring_card', retryClass: 'expected_retry', reasonCode: 'setup_intent_lookup_failed' },
        );
      }
      if (!live) {
        throw annotateSetupIntentWebhookError(
          new Error(`recurring card intent ${setupIntent.id} could not be re-read — retry`),
          { handlerBranch: 'estimate_recurring_card', retryClass: 'expected_retry', reasonCode: 'setup_intent_lookup_failed' },
        );
      }
      if (live.metadata?.retired === 'true') {
        logger.info(`[stripe-webhook] recurring card intent ${setupIntent.id} was retired by the customer (replaced by ${live.metadata.replaced_by || 'n/a'}) — not enrolling (estimate ${estimate.id})`);
        return;
      }
      // PR-B (r3 pre-push P0): an intent minted for the after-visit existing-
      // customer flow only ever enrolls through the accept that bound it. An
      // UNBOUND one (abandoned tab, refused accept, the sub-gate since turned
      // off) is never a legacy capture — recovering it would enroll with base
      // consent and could undo an Auto Pay opt-out. Genuine legacy captures
      // (minted without the stamp) keep today's recovery.
      if (live.metadata?.paf_after_visit === 'true') {
        logger.info(`[stripe-webhook] recurring card intent ${setupIntent.id} was minted for the after-visit flow but never bound by an accept — not enrolling (estimate ${estimate.id})`);
        return;
      }
    }
    if (!boundToAccept && Array.isArray(setupIntent.payment_method_types) && setupIntent.payment_method_types.includes('us_bank_account')) {
      const pmRef = setupIntent.payment_method;
      let pmType = typeof pmRef === 'object' && pmRef?.type ? pmRef.type : null;
      if (!pmType) {
        try {
          pmType = (await require('../services/stripe').retrievePaymentMethod(typeof pmRef === 'string' ? pmRef : pmRef.id))?.type || null;
        } catch (err) {
          throw annotateSetupIntentWebhookError(
            new Error(`recurring-cof backstop: captured method lookup failed (${err.message}) — retry`),
            { handlerBranch: 'estimate_recurring_card', retryClass: 'expected_retry', reasonCode: 'payment_method_lookup_failed' },
          );
        }
      }
      if (pmType !== 'card' && (await RecurringCards.resolveRecurringCaptureTender(estimate)) !== 'card_or_bank') {
        logger.warn(`[stripe-webhook] recurring bank intent ${setupIntent.id} refused at recovery — tender no longer offered (estimate ${estimate.id}); office alerted`);
        try {
          await require('../services/notification-service').notifyAdmin(
            'billing',
            'Auto Pay bank enrollment refused at recovery',
            'An accepted recurring plan captured a bank account, but bank capture is no longer offered for this customer — Auto Pay was NOT enrolled. Add a card or re-enable bank capture, then re-enroll from the customer page.',
            { link: `/admin/customers?customerId=${estimate.customer_id}`, metadata: { estimateId: estimate.id, setupIntentId: setupIntent.id } },
          );
        } catch (alertErr) {
          logger.warn(`[stripe-webhook] recovery refusal alert failed: ${alertErr.message}`);
        }
        return;
      }
    }
    const PayerService = require('../services/payer');
    let appt = await findLinkedUpcomingAppointment(estimate).catch((err) => {
      throw annotateSetupIntentWebhookError(
        new Error(`recurring-cof backstop: linked-appointment lookup failed (${err.message}) — retry`),
        { handlerBranch: 'estimate_recurring_card', retryClass: 'expected_retry', reasonCode: 'linked_appointment_lookup_failed' },
      );
    });
    if (!appt?.id) {
      // This durable backstop can fire AFTER the accepted visit left the
      // upcoming pending/confirmed set (completed, rescheduled) — its row
      // can still carry the per-job payer_id that must scope the payer
      // check, or the homeowner's captured card could enroll on a
      // payer-billed job (Codex #2681 r5, parent-code finding). Newest
      // COMMITTED row for this estimate, any status; a lookup failure
      // rethrows so Stripe retries (fail closed, same as above).
      try {
        appt = await db('scheduled_services')
          .where({ source_estimate_id: estimate.id })
          .whereNotNull('customer_id')
          .whereNull('reservation_expires_at')
          .orderBy('scheduled_date', 'desc')
          .first('id');
      } catch (err) {
        throw annotateSetupIntentWebhookError(
          new Error(`recurring-cof backstop: accepted-service lookup failed (${err.message}) — retry`),
          { handlerBranch: 'estimate_recurring_card', retryClass: 'expected_retry', reasonCode: 'accepted_service_lookup_failed' },
        );
      }
    }
    const payer = await PayerService.resolveForInvoice({
      customerId: estimate.customer_id,
      scheduledServiceId: appt?.id ? String(appt.id) : null,
      throwOnError: true,
    }).catch((err) => {
      throw annotateSetupIntentWebhookError(err, {
        handlerBranch: 'estimate_recurring_card', retryClass: 'expected_retry', reasonCode: 'payer_lookup_failed',
      });
    });
    if (payer?.payerId) return; // payer-billed — permanent skip
    const stripePmId = typeof setupIntent.payment_method === 'string'
      ? setupIntent.payment_method
      : setupIntent.payment_method.id;
    // The authorization the customer actually gave (codex #5434 r1 P1): the
    // accept stamped the consent text version it attested beside the bound
    // intent. While that is still the current text the enrollment routine
    // may record the consent from the current copy (the accept's own
    // idempotent path). Otherwise — a deploy landed between the accept and
    // this recovery, or a legacy accept carries no stamp — recovery never
    // records current-version consent the customer never read: it proceeds
    // only on the customer's own authorization row (recorded by the accept
    // under that version; any enrollment-scoped row for a legacy accept),
    // and otherwise skips with one Billing bell for the office to
    // re-collect — the plan stays accepted, Auto Pay simply is not enrolled.
    {
      const ConsentService = require('../services/payment-method-consents');
      const { renderedConsentVersionIsCurrent } = require('../services/payment-method-consent-text');
      const acceptedConsentVersion = typeof estimateData?.acceptedRecurringCardConsentVersion === 'string' && estimateData.acceptedRecurringCardConsentVersion
        ? estimateData.acceptedRecurringCardConsentVersion : null;
      // The accept may have persisted the EXACT authorized text + version
      // bound to this intent (#5481 acceptedRecurringCardConsent, passed to
      // the enrollment routine below and recorded verbatim). That snapshot
      // is the customer's authorization itself — recovery needs neither the
      // current copy nor a prior ledger row for it (pre-push Codex on the
      // merge: an accept from before the version stamp, or across any later
      // bump, must keep its enrollment backstop).
      const persistedSnapshot = boundToAccept
        && typeof estimateData?.acceptedRecurringCardConsent?.text === 'string' && estimateData.acceptedRecurringCardConsent.text
        && /^v\d+(?:[_-]|$)/.test(String(estimateData.acceptedRecurringCardConsent.version || ''));
      if (!persistedSnapshot && !renderedConsentVersionIsCurrent(acceptedConsentVersion)) {
        const onRecord = acceptedConsentVersion
          ? await ConsentService.hasConsentSnapshotForVariant(estimate.customer_id, stripePmId, { version: acceptedConsentVersion, source: 'estimate_accept' })
          : await ConsentService.hasEnrollmentScopedConsent(estimate.customer_id, stripePmId);
        if (!onRecord) {
          await ConsentService.refuseDeferredConsentRecording({
            intentId: setupIntent.id, stampedVersion: acceptedConsentVersion, context: 'recurring card accept backstop', customerId: estimate.customer_id,
          });
          return;
        }
      }
    }
    const enrollment = await RecurringCards.completeRecurringCardEnrollment({
      customerId: estimate.customer_id,
      stripePaymentMethodId: stripePmId,
      setupIntentId: setupIntent.id,
      estimateId: estimate.id,
      // The consent variant the accept rendered and recorded (estimate_data
      // acceptedRecurringCardConsentVariant: the one collection promise's
      // after_visit_card, PR-B's cohort or PR-C's deferred setup fee):
      // recovery records that same text rather than the base card consent.
      // Only the accepted intent carries it, and only that variant is honored.
      ...(boundToAccept && estimateData?.acceptedRecurringCardConsentVariant === 'after_visit_card'
        ? { consentVariant: 'after_visit_card' }
        : {}),
      // PR-B: the accept stamped an explicit Auto Pay opt-out — recovery keeps
      // the card (saved + consent) but must not enroll it either.
      // GitHub Codex #5481 r5 P1: the exact text + version the accept recorded
      // as shown — recorded verbatim, so a recovery that runs after a consent
      // copy change never records wording the customer did not see.
      ...(boundToAccept && typeof estimateData?.acceptedRecurringCardConsent?.text === 'string'
        && estimateData.acceptedRecurringCardConsent.text
        && typeof estimateData.acceptedRecurringCardConsent.version === 'string'
        ? { renderedConsent: { text: estimateData.acceptedRecurringCardConsent.text, version: estimateData.acceptedRecurringCardConsent.version } }
        : {}),
      // The committed acceptance time (GitHub Codex #5481 r7): an opt-out the
      // customer made AFTER accepting must stop this recovery from enrolling the
      // capture (enrollConsentedMethod's opted_out_after_authorization guard),
      // exactly as the accept's own inline enrollment passes acceptAuthorizedAt.
      ...(boundToAccept && estimate.accepted_at ? { authorizedAt: new Date(estimate.accepted_at) } : {}),
      ...(boundToAccept && estimateData?.acceptedRecurringCardSkipEnrollment === true
        ? { skipEnrollment: true }
        : {}),
    });
    // This handler can be the ONLY durable recovery path (crash after the
    // accept commit, browser never returned) — a TRANSIENT failure must
    // rethrow so the dispatcher 500s and Stripe retries the idempotent
    // enrollment (Codex #2680). Policy refusals (ownership mismatch,
    // ach_blocked) stay acked: retries can't change them and the office
    // alert already fired inside the enrollment routine.
    if (!enrollment.enrolled && enrollment.transient) {
      throw annotateSetupIntentWebhookError(
        new Error(`recurring-cof webhook enrollment transient failure (${enrollment.reason}) — retry`),
        // enrollment.reason may contain a raw exception message, even one
        // word that passes safeErrorToken. Never promote it to Sentry.
        { handlerBranch: 'estimate_recurring_card', retryClass: 'expected_retry', reasonCode: 'enrollment_transient' },
      );
    }
    return;
  }
  // Covered-by-credit capture (Codex #2507 P1 round-3): the SetupIntent the
  // pay page minted for a required-save, credit-covered invoice can finish
  // AFTER the browser is gone — a 3DS/bank-auth redirect that never returns,
  // or ACH micro-deposits verified days later. Complete the same save →
  // consent → enrollment the /setup-complete endpoint runs (all steps
  // idempotent; the endpoint and this handler may both fire). The capture
  // page rendered the LOCKED v8 consent before confirmSetup — this SI only
  // exists because the server required a method on file — so recording the
  // snapshot here (no IP/UA, like other server-side completions) is the
  // faithful record of what the customer agreed to.
  if (setupIntent.metadata?.purpose === 'covered_capture'
    && setupIntent.metadata?.waves_customer_id
    && setupIntent.payment_method) {
    const wavesCustomerId = setupIntent.metadata.waves_customer_id;
    const stripePmId = typeof setupIntent.payment_method === 'string'
      ? setupIntent.payment_method
      : setupIntent.payment_method.id;
    try {
      const StripeService = require('../services/stripe');
      const ConsentService = require('../services/payment-method-consents');
      // THE WITHDRAWAL, RE-READ HERE (Codex #4311 r36 P1): this completion can
      // land days after /capture-setup returned (a dead browser, ACH
      // micro-deposits), so the route's request-time guard cannot speak for
      // it. A Bill-To move since then leaves the invoice collectible with a
      // NULL payer_id — the stamp is the only record — and enrolling now
      // would put the homeowner's method on Auto Pay for debt owed by AP.
      // The settle refuses the invoice afterwards either way; the enrollment
      // is what has to be stopped.
      const coveredInvoiceId = setupIntent.metadata?.invoice_id || null;
      if (coveredInvoiceId) {
        const coveredInvoice = await db('invoices').where({ id: coveredInvoiceId })
          .first('id', 'payer_id', 'scheduled_send_error');
        if (!coveredInvoice
          || coveredInvoice.payer_id
          || require('../services/invoice-helpers').invoiceWithdrawnFromCustomer(coveredInvoice)) {
          logger.warn(`[stripe-webhook] covered-capture SI ${setupIntent.id} skipped — invoice ${coveredInvoiceId} is billed to a third-party payer`);
          return;
        }
      }
      const ContactGrants = require('../services/contact-access-grants');
      const contactIntentAuth = await ContactGrants.authorizePortalAddMethodWebhook(wavesCustomerId, setupIntent);
      if (!contactIntentAuth) return;
      let saved = await db('payment_methods').where({ stripe_payment_method_id: stripePmId }).first();
      if (saved && saved.customer_id !== wavesCustomerId) {
        logger.warn(`[stripe-webhook] covered-capture pm ${stripePmId} belongs to ${saved.customer_id}, SI customer ${wavesCustomerId} — skipping`);
        return;
      }
      if (!saved) {
        saved = await StripeService.savePaymentMethod(wavesCustomerId, stripePmId, {
          enableAutopay: false,
          makeDefault: false,
        });
      }
      // The authorization row, the ownership judgement and the enrollment all
      // commit together below (local audit on r39 and r46): the checks above
      // ran before a Stripe round-trip, and a Bill-To change during it would
      // otherwise leave consent recorded for a withdrawn invoice.
      const coveredNeedsConsentRow = !(await ConsentService.hasConsentFor(wavesCustomerId, stripePmId));
      // Same rule as /setup-complete: the stamp /capture-setup made from the
      // rendering tab's attestation must be this server's current consent
      // text version, or nothing is recorded or enrolled (codex #5434 r1 P1).
      if (coveredNeedsConsentRow
        && !(await ConsentService.deferredCaptureConsentVersionCurrent(setupIntent, { context: 'covered-capture webhook', customerId: wavesCustomerId }))) {
        return;
      }
      await ConsentService.linkPaymentMethodId(stripePmId, saved.id);
      const { enrollConsentedMethod } = require('../services/autopay-enrollment');
      // authorizedAt: this webhook can complete DAYS after the customer
      // authorized (browser died / micro-deposits) — an Auto Pay disable
      // recorded since then must win over the stale authorization.
      // Invoice visit scope for the in-lock payer check (#3395 r14 P1) —
      // invoice_id was stamped server-side at /capture-setup mint.
      let coveredScopeSsId = null;
      try {
        const scopeInvoiceId = setupIntent.metadata?.invoice_id || null;
        if (scopeInvoiceId) {
          const scopeInvoice = await db('invoices')
            .where({ id: scopeInvoiceId })
            .first('scheduled_service_id', 'customer_id');
          if (scopeInvoice && String(scopeInvoice.customer_id) === String(wavesCustomerId)) {
            coveredScopeSsId = scopeInvoice.scheduled_service_id || null;
          }
        }
      } catch (scopeErr) {
        logger.warn(`[stripe-webhook] covered-capture invoice scope lookup failed for SI ${setupIntent.id}: ${scopeErr.message}`);
      }
      // CONSENT *AND* ENROLLMENT UNDER ONE OWNERSHIP JUDGEMENT (local audit
      // on r46, matching /consent and /setup-complete): committing the
      // authorization first left it recorded when a Bill-To assignment landed
      // before the enrollment refused.
      const COVERED_PAYER_BILLED_ROLLBACK = Symbol('covered_payer_billed_rollback');
      let coveredRefusedForPayer = false;
      let enrollment = null;
      try {
        await db.transaction(async (trx) => {
          // Lock invoice BEFORE customer (billing lock order), then check
          // chemical-review hold and payer ownership before recording consent
          // or enrolling Auto Pay.
          if (await webhookInvoiceRefusesEnrollment(trx, coveredInvoiceId, wavesCustomerId)) {
            throw COVERED_PAYER_BILLED_ROLLBACK;
          }
          if (coveredNeedsConsentRow) {
            await ConsentService.recordConsent({
              customerId: wavesCustomerId,
              paymentMethodId: saved.id,
              stripePaymentMethodId: stripePmId,
              source: 'pay_page',
              methodType: saved.method_type || 'card',
              database: trx,
            });
          }
          enrollment = await enrollConsentedMethodInTrx(trx);
          if (enrollment?.reason === 'payer_billed') throw COVERED_PAYER_BILLED_ROLLBACK;
        });
      } catch (txErr) {
        if (txErr !== COVERED_PAYER_BILLED_ROLLBACK) throw txErr;
        coveredRefusedForPayer = true;
      }
      if (coveredRefusedForPayer) {
        logger.warn(`[stripe-webhook] covered-capture SI ${setupIntent.id} — invoice ${coveredInvoiceId} moved to a third-party payer during the save; no consent recorded, no enrollment`);
        return;
      }
      // Savepoint mode hands the confirmation email back for after the commit.
      if (typeof enrollment?.sendEnrollmentConfirmation === 'function') {
        await enrollment.sendEnrollmentConfirmation();
      }
      function enrollConsentedMethodInTrx(trx) {
        return enrollConsentedMethod({
          customerId: wavesCustomerId,
          paymentMethodId: saved.id,
          source: 'save_card_consent',
          details: { via: 'covered_capture_webhook', setup_intent_id: setupIntent.id },
          authorizedAt: setupIntent.created ? new Date(setupIntent.created * 1000) : null,
          scheduledServiceId: coveredScopeSsId,
          // The withdrawal and the packet's live owner, re-judged inside the
          // enrollment (Codex #4311 r38 P1) — this completion can land days
          // after the pre-check above.
          invoiceId: coveredInvoiceId,
          ...(ContactGrants.isContactSetupIntent(setupIntent) ? { contactSetupIntent: setupIntent } : {}),
          dbh: trx,
        });
      }
      // Capture done → apply the HELD credit coverage (Codex #2507
      // round-7 P1): under the hold flow the invoice stayed collectible
      // until this point, and when the browser never returns this webhook
      // is the only place the settle can happen. Idempotent — a
      // setup-complete race or a pre-hold prepaid invoice skips inside.
      // invoice_id was stamped server-side at /capture-setup mint;
      // ownership double-checked against the SI's customer. A REFUSED
      // enrollment (ach_blocked — e.g. micro-deposits verified but a
      // separate ACH failure suspended the customer meanwhile) must NOT
      // settle (round-8 P2): the invoice stays collectible, the capture
      // state re-derives on the customer's next visit, and the next
      // /capture-setup mint is card-only. No rethrow — a webhook retry
      // can't change the bank state.
      const enrollmentOk = enrollment.enrolled || enrollment.reason === 'already_enrolled';
      if (!enrollmentOk) {
        logger.warn(`[stripe-webhook] covered-capture enrollment refused (${enrollment.reason}) for customer ${wavesCustomerId} pm ${stripePmId} — held coverage NOT settled`);
      }
      const capturedInvoiceId = setupIntent.metadata?.invoice_id || null;
      if (enrollmentOk && capturedInvoiceId) {
        const capturedInvoice = await db('invoices').where({ id: capturedInvoiceId }).first('id', 'customer_id');
        if (capturedInvoice && String(capturedInvoice.customer_id) === String(wavesCustomerId)) {
          const settle = await StripeService.settleHeldCoverage(capturedInvoice.id);
          if (!settle.settled && !settle.alreadySettled) {
            // Not an error — credit shrank mid-capture; the invoice simply
            // stays payable through the normal pay flow (reminders never
            // stopped). Retrying the webhook can't change that.
            logger.warn(`[stripe-webhook] covered-capture settle skipped for invoice ${capturedInvoice.id}: ${settle.reason}`);
          }
        }
      }
      logger.info(`[stripe-webhook] covered-capture completed for customer ${wavesCustomerId}: pm ${stripePmId}`);
    } catch (err) {
      // Re-throw so the dispatcher returns 500 and Stripe retries (Codex
      // #2507 round-5 P1): this webhook can be the ONLY completion path
      // (browser never returned after 3DS/bank auth, or micro-deposits
      // verified days later), and every step above is idempotent — a
      // swallowed transient error would leave a required-save signup
      // prepaid with nothing chargeable, permanently.
      logger.error(`[stripe-webhook] covered-capture completion failed for SI ${setupIntent.id} (Stripe will retry): ${err.message}`);
      annotateSetupIntentWebhookError(err, { handlerBranch: 'covered_capture', retryClass: 'unexpected_failure' });
      throw err;
    }
    return;
  }
  // Portal add-method completion (portal ACH lane): for the micro-deposit
  // deferred save this webhook is the ONLY place enrollment can finish —
  // the customer's session ended days before verification cleared. For a
  // synchronously-completed save (card, or bank via Financial Connections)
  // it's a no-op re-run: every step is idempotent (lookup-first save,
  // hasConsentFor-guarded consent, already_enrolled enrollment).
  if (setupIntent.metadata?.purpose === 'portal_add_method'
    && setupIntent.metadata?.waves_customer_id
    && setupIntent.payment_method) {
    const wavesCustomerId = setupIntent.metadata.waves_customer_id;
    const stripePmId = typeof setupIntent.payment_method === 'string'
      ? setupIntent.payment_method
      : setupIntent.payment_method.id;
    try {
      const StripeService = require('../services/stripe');
      const ConsentService = require('../services/payment-method-consents');
      const gateOn = require('../config/feature-gates').isEnabled('portalAchAutopay');
      // The same stale-copy rule as the browser save, and BEFORE any local save: a save-only intent minted under older
      // save-only text persists nothing here (POST /cards refuses it too and asks the customer to add the card again).
      // No consent row is ever written for a save-only add, so there is nothing for the office to re-collect (the
      // authorization bell would never close).
      if (isStaleSaveOnlyPortalWebhook(setupIntent, wavesCustomerId)) return;
      const ContactGrants = require('../services/contact-access-grants');
      const contactIntentAuth = await ContactGrants.authorizePortalAddMethodWebhook(wavesCustomerId, setupIntent);
      if (!contactIntentAuth) return;
      let saved = await db('payment_methods').where({ stripe_payment_method_id: stripePmId }).first();
      if (saved && saved.customer_id !== wavesCustomerId) {
        logger.warn(`[stripe-webhook] portal-add-method pm ${stripePmId} belongs to ${saved.customer_id}, SI customer ${wavesCustomerId} — skipping`);
        return;
      }
      // Kill-switch integrity BEFORE any persistence (Codex r4): with the
      // gate off, the browser-died path must not save a bank row at all —
      // a persisted verified row would be selectable by the billing routes
      // even though the lane is closed. No local row means probing the PM
      // type from Stripe first; a local row carries its own method_type.
      if (!gateOn) {
        const bankAlready = isBankMethodType(saved?.method_type);
        const bankIncoming = !saved
          && (await StripeService.retrievePaymentMethod(stripePmId))?.type === 'us_bank_account';
        if (bankAlready || bankIncoming) {
          logger.info(`[stripe-webhook] portal-add-method bank pm ${stripePmId} skipped — GATE_PORTAL_ACH_AUTOPAY off`);
          return;
        }
      }
      if (!saved) {
        // Browser died between confirmSetup and POST /cards. The portal
        // add modal always renders the locked consent copy before confirm,
        // so a confirmed SI means the customer saw it — same rationale as
        // the covered_capture backstop above. requireAttached (Codex
        // #2706 r1): a customer who REMOVED the method before verification
        // detached it at Stripe (removeCard detaches + deletes the row) —
        // the backstop must never resurrect and enroll it.
        try {
          saved = await StripeService.savePaymentMethod(wavesCustomerId, stripePmId, {
            enableAutopay: false,
            makeDefault: false,
            requireAttached: true,
          });
        } catch (saveErr) {
          if (saveErr.code === 'PM_NOT_ATTACHED') {
            logger.info(`[stripe-webhook] portal-add-method pm ${stripePmId} no longer attached (customer removed it) — skipping backstop for ${wavesCustomerId}`);
            return;
          }
          throw saveErr;
        }
      }
      // Save-only form (the "add a card" reminder email link, services/portal-save-only-card.js): card saved, Auto Pay off.
      if (await completePortalSaveOnlyWebhook(setupIntent, wavesCustomerId, saved, contactIntentAuth)) return;
      // The consent-version rule runs BEFORE any state moves (codex #5434 r2
      // P1): a stale or absent stamp — an intent minted under older copy,
      // verified after a copy change — must not clear the customer-level
      // needs_verification block below, or the next collection would retry
      // the previously failed bank once the pointer is honored again. The
      // pending row stays pending and unconsented; the office is asked to
      // re-collect. Same rule as POST /cards (which refuses before any save).
      const needsEnrollmentScopedConsent = !(await ConsentService.hasEnrollmentScopedConsent(wavesCustomerId, stripePmId));
      if (needsEnrollmentScopedConsent
        && !(await ConsentService.deferredCaptureConsentVersionCurrent(setupIntent, { context: 'portal add-method webhook', customerId: wavesCustomerId }))) {
        return;
      }
      // Verification cleared — a pending bank row becomes chargeable.
      if (isBankMethodType(saved.method_type) && saved.ach_status !== 'verified') {
        await db('payment_methods').where({ id: saved.id }).update({ ach_status: 'verified' });
      }
      if (await completeContactPortalAddMethodWebhook({
        setupIntent, wavesCustomerId, saved, stripePmId, needsEnrollmentScopedConsent, contactIntentAuth,
      })) {
        return;
      }
      // A freshly VERIFIED bank clears a customer-level needs_verification
      // block (Codex r2): that state asks for exactly this proof, and
      // without clearing it the replacement bank stays unusable
      // (enrollConsentedMethod refuses ACH targets while the customer flag
      // is non-active). 'suspended' is deliberately NOT cleared here — it
      // was earned by repeated failed debits and keeps its organic exit (a
      // successful ACH payment clears it in the payment_intent.succeeded
      // handler). The failure LOG stays authoritative for escalation.
      if (isBankMethodType(saved.method_type)) {
        await db('customers')
          .where({ id: wavesCustomerId, ach_status: 'needs_verification' })
          .update({ ach_status: 'active' });
      }
      // Ensure an ENROLLMENT-SCOPED consent exists (Codex r2): the old
      // hasConsentFor guard suppressed the portal consent whenever ANY row
      // existed — a hold-scoped-only history (estimate_card_hold) passed
      // it, so the consent the customer just granted in the locked portal
      // modal was never written and enrollment silently skipped. Recording
      // is still suppressed when an enrollment-scoped consent already
      // exists (backstop re-runs stay deduped), and enrollment stays
      // consent-gated: the row below is the authority, never SI metadata
      // (Codex #2507 P1).
      if (needsEnrollmentScopedConsent) {
        // The stamp was judged current above, before any state moved.
        await ConsentService.recordConsent({
          customerId: wavesCustomerId,
          paymentMethodId: saved.id,
          stripePaymentMethodId: stripePmId,
          source: isBankMethodType(saved.method_type) ? 'portal_add_bank' : 'portal_add_card',
          methodType: saved.method_type || 'card',
        });
      }
      await ConsentService.linkPaymentMethodId(stripePmId, saved.id);
      // Payer routing BEFORE enrollment (Codex #3395 r9 P1) — same fence as
      // POST /billing-v2/cards: this webhook fires independently of the
      // browser POST (before or after it), so without its own check a payer
      // assigned mid-flow still got the homeowner's card enrolled through
      // this path. Payer-billed OR an unknowable payer picture (fail
      // closed) keeps the method saved with consent recorded, skips
      // enrollment, and parks a billing office exception — no rethrow,
      // matching this branch's existing webhook-retry doctrine.
      // A TRANSIENT lookup failure must RETHROW, not skip: returning here
      // marks the event processed, Stripe never retries, and — for hosted
      // redirects / micro-deposit verification, where this webhook is the
      // ONLY completion path — a self-pay customer's method stays
      // permanently unenrolled. Every step above is idempotent, so the
      // retry re-enters safely. Only a CONFIRMED payer-billed result
      // returns successfully (that skip is correct and permanent).
      const resolvedPayer = await require('../services/payer')
        .resolveForInvoice({ customerId: wavesCustomerId, throwOnError: true })
        .catch((err) => {
          throw annotateSetupIntentWebhookError(err, {
            handlerBranch: 'portal_add_method', retryClass: 'expected_retry', reasonCode: 'payer_lookup_failed',
          });
        });
      if (resolvedPayer?.payerId) {
        await require('../services/notification-service').notifyAdmin(
          'billing',
          'Card saved without Auto Pay (payer-billed)',
          'A portal card save (webhook completion) skipped Auto Pay enrollment because this account’s invoices route to a third-party payer — enrolling the saved card would charge the wrong party on self-pay invoices.',
          { link: `/admin/customers?customerId=${wavesCustomerId}`, metadata: { customerId: wavesCustomerId, paymentMethodId: saved.id } },
        ).catch(() => {});
        return;
      }
      const { enrollConsentedMethod } = require('../services/autopay-enrollment');
      // authorizedAt: for the micro-deposit deferred save this webhook fires
      // days after the portal add — a customer who disabled Auto Pay in the
      // meantime must not be re-enrolled by the old authorization.
      const enrollment = await enrollConsentedMethod({
        customerId: wavesCustomerId,
        paymentMethodId: saved.id,
        source: isBankMethodType(saved.method_type) ? 'portal_add_bank' : 'portal_add_card',
        details: { via: 'portal_add_method_webhook', setup_intent_id: setupIntent.id },
        authorizedAt: setupIntent.created ? new Date(setupIntent.created * 1000) : null,
      });
      if (!enrollment.enrolled && enrollment.reason !== 'already_enrolled') {
        // No rethrow: a webhook retry can't change a refused bank state
        // (ach_blocked); the method stays saved and the customer can
        // enable Auto Pay from the portal once the state clears.
        logger.warn(`[stripe-webhook] portal-add-method enrollment refused (${enrollment.reason}) for customer ${wavesCustomerId} pm ${stripePmId}`);
      }
      logger.info(`[stripe-webhook] portal-add-method completed for customer ${wavesCustomerId}: pm ${stripePmId}`);
    } catch (err) {
      // Re-throw so Stripe retries: for the micro-deposit flow this event
      // is the only completion path, and every step above is idempotent.
      logger.error(`[stripe-webhook] portal-add-method completion failed for SI ${setupIntent.id} (Stripe will retry): ${err.message}`);
      // Preserve anticipated retry annotations; unclassified errors default
      // to unexpected_failure in stripeWebhookSentryContext.
      annotateSetupIntentWebhookError(err, { handlerBranch: 'portal_add_method' });
      throw err;
    }
    return;
  }
  const customerId = setupIntent.metadata?.waves_customer_id || 'unknown';
  logger.info(`[stripe-webhook] SetupIntent succeeded for customer ${customerId}: ${setupIntent.id}`);
}

/**
 * payout.paid / payout.failed / payout.created — Sync payout and create notification
 */
async function handlePayoutEvent(payout, eventType) {
  logger.info(`[stripe-webhook] Payout event: ${eventType} ${payout.id} $${payout.amount / 100}`);

  try {
    const StripeBanking = require('../services/stripe-banking');
    // Upsert the specific payout from this event — don't rely on a generic sync
    // that might not include this payout in its first page of results.
    await StripeBanking.upsertPayoutFromEvent(payout);
  } catch (err) {
    logger.error(`[stripe-webhook] Payout upsert failed: ${err.message}`);
  }

  try {
    if (eventType === 'payout.paid') {
      await NotificationService.notifyAdmin(
        'payout',
        `Payout deposited: $${(payout.amount / 100).toFixed(2)}`,
        `Stripe payout of $${(payout.amount / 100).toFixed(2)} has been deposited to your Capital One account.`,
        { icon: '\uD83C\uDFE6', link: '/admin/banking' },
      );
    }

    if (eventType === 'payout.failed') {
      await NotificationService.notifyAdmin(
        'payout',
        `Payout FAILED: $${(payout.amount / 100).toFixed(2)}`,
        `Payout failed: ${payout.failure_message || 'Unknown reason'}. Check your bank details.`,
        // bell: a failed payout is a money failure, not a payout FYI \u2014 it
        // must ring even though the payout category is silenced by default.
        { icon: '\u26A0\uFE0F', link: '/admin/banking', bell: true },
      );
    }
  } catch (err) {
    logger.error(`[stripe-webhook] Payout notification failed: ${err.message}`);
  }
}

/**
 * ACH failure handling — escalating response:
 * 1st fail: notify customer, Stripe auto-retries
 * 2nd fail (same invoice): switch to card, flag ACH needs_verification
 * 3rd fail (90 days): suspend ACH, switch default to card
 */
// Is this invoice a termite annual-plan RENEWAL successor's prepay invoice?
// (annual_prepay_terms.prepay_invoice_id, renewed_from_term_id set, termite-
// marked.) Fail-open to "no": a lookup error must never suppress the
// ordinary ACH handling for a non-renewal debit.
async function isTermiteRenewalPrepayInvoice(invoiceId) {
  try {
    const successor = await db('annual_prepay_terms')
      .where({ prepay_invoice_id: invoiceId })
      .whereNotNull('renewed_from_term_id')
      .whereNotNull('annual_plan_version')
      .first('id');
    return Boolean(successor);
  } catch (err) {
    logger.debug(`[stripe-webhook] termite renewal invoice lookup failed for ${invoiceId}: ${err.message}`);
    return false;
  }
}

// The renewal charge's own gate, read fresh (the same env read
// termite-annual-renewal-charge.js termiteAnnualRenewalChargeLive uses).
function termiteRenewalReconcilerLive() {
  const gates = require('../config/feature-gates');
  return typeof gates.gateEnvValue === 'function' && Boolean(gates.gateEnvValue('GATE_TERMITE_ANNUAL_PLAN'));
}

async function handleAchFailure(paymentIntent, failureReason, eventId = null, opts) {
  const piId = paymentIntent.id;

  try {
    // Find the customer
    const payment = await db('payments').where({ stripe_payment_intent_id: piId }).first();
    if (!payment?.customer_id) return;
    // Third-party Bill-To: an AP bank failure on a payer-billed invoice must not
    // mutate the homeowner's ACH status (suspension, card-default flip) or text
    // them the retry/suspension notices — that bank account is the payer's.
    // Resolves pre-passed invoice, PI-linked invoice, metadata fallback, or
    // payments.metadata.invoice_id so clearing stripe_payment_intent_id during
    // saved-card failure resolution never blinds these guards (B-07).
    const { invoiceId: achInvoiceId, skipHomeownerAchReason } = await resolveAchInvoice(
      paymentIntent,
      payment,
      opts?.invoice,
      { propagateLookupErrors: true },
    );
    if (skipHomeownerAchReason) {
      logger.info(`[stripe-webhook] ACH failure (PI ${piId}, ${skipHomeownerAchReason}) — skipping homeowner ACH handling`);
      return;
    }
    // Codex #4971 r22 P1: a termite annual RENEWAL debit owns its own
    // failure follow-through (termite-annual-renewal-charge.js leg 7d: the
    // failed attempt resolves to 'declined' → one renewal failure notice +
    // pay link, and the renewal is NEVER retried). This generic ladder would
    // send a second, contradictory message on top (ach_retry_notice promises
    // an automatic retry) and count the failure toward the customer's ACH
    // escalation — so it steps aside for a renewal successor's prepay
    // invoice. Detected on the durable term link, never on PI metadata.
    // Codex #4971 r25 P1: ONLY while that follow-through can actually run.
    // runTermiteAnnualRenewalSweep (leg 7d with it) is a no-op while
    // GATE_TERMITE_ANNUAL_PLAN is off, so a renewal debit that fails after
    // the gate was turned off would have NO owner at all — with the gate
    // off this generic ladder keeps handling it like any other ACH failure.
    if (achInvoiceId && termiteRenewalReconcilerLive() && (await isTermiteRenewalPrepayInvoice(achInvoiceId))) {
      logger.info(`[stripe-webhook] ACH failure on termite renewal invoice ${achInvoiceId} (PI ${piId}) — left to the renewal charge's own follow-through, generic ACH ladder skipped`);
      return;
    }
    const customer = await db('customers').where({ id: payment.customer_id }).first();
    if (!customer) return;

    // Consent-scoped fallback candidate for the >=3-failure escalation
    // below (Codex #2822 P1): repointing Auto Pay may only select a card
    // the customer authorized for recurring billing.
    // findConsentedChargeableCard is the repo's single authority for
    // that (v8+ consent copy; hold-only sources like estimate_card_hold
    // excluded; a prior Auto Pay opt-out honored) — selecting by
    // method_type alone promoted limited-purpose cards (estimate card
    // holds) into Auto Pay without enrollment consent. Resolved BEFORE
    // the escalation transaction: consent rows are immutable and
    // autopay_log is append-only, so the pre-trx read cannot go stale in
    // a way that matters, and the helper's own db reads never acquire a
    // second pool connection while the advisory-lock trx holds one.
    // Lookup errors bubble (the helper's contract) into the outer catch
    // → webhook 500 → redelivery: a transient DB error fails closed,
    // never reads as "no consent".
    const { findConsentedChargeableCard } = require('../services/payment-method-consents');
    const fallbackCard = await findConsentedChargeableCard(customer.id);

    // Insert + count + state-update wrapped in one transaction with a
    // per-customer advisory lock. Two concurrent ACH failures (e.g.,
    // an autopay charge and a one-off invoice failing within seconds
    // of each other) used to both insert into ach_failure_log, both
    // run a separate count, and could both see the same recentFailures
    // value — escalating twice or skipping a step. Same advisory-lock
    // pattern as the terminal handoff mint serialization.
    let recentFailures = 0;
    let achReplay = false;
    // Stage 3 moved Auto Pay to a consented card (the flip below landed): picks which stage-3 email goes.
    let achCardPromoted = false;
    await db.transaction(async (trx) => {
      await trx.raw(
        'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
        ['ach.escalation', String(customer.id)],
      );

      try {
        // Idempotent under webhook re-runs (the file's handler contract): a
        // RETRY of the same failure event must not log a second row —
        // duplicates double-count one real failure and can escalate straight
        // to needs_verification/suspended. Dedupe on the EVENT identity, not
        // the PI alone: the same invoice/PI is legitimately re-attempted
        // (see handlePaymentIntentProcessing's same-PI reattempt note) and
        // each real bank failure carries a distinct event id that MUST
        // count. Check-then-insert is race-safe under the advisory lock.
        // Legacy fallback (no eventId / pre-migration column): PI-level
        // dedupe, the pre-existing conservative behavior.
        // Column probe (NOT try/insert-catch: a failed statement aborts the
        // whole Postgres transaction, poisoning the count/status queries
        // below). columnInfo is the repo's pre-migration-tolerance pattern.
        const achCols = await trx('ach_failure_log').columnInfo();
        const hasEventCol = !!achCols.stripe_event_id;
        const dedupe = { customer_id: customer.id, stripe_payment_intent_id: piId };
        const alreadyLogged = await trx('ach_failure_log')
          .where(eventId && hasEventCol ? { ...dedupe, stripe_event_id: eventId } : dedupe)
          .first('id');
        if (alreadyLogged) achReplay = true;
        if (!alreadyLogged) {
          const insertRow = {
            customer_id: customer.id,
            stripe_payment_intent_id: piId,
            failure_reason: failureReason,
          };
          await trx('ach_failure_log').insert(
            eventId && hasEventCol ? { ...insertRow, stripe_event_id: eventId } : insertRow,
          );
        }
      } catch { /* table may not exist yet */ }

      // Count is now guaranteed to include the just-inserted row because
      // the advisory lock serialized this whole block per customer.
      try {
        recentFailures = Number((await trx('ach_failure_log')
          .where({ customer_id: customer.id, resolved: false })
          .where('failure_date', '>=', new Date(Date.now() - 90 * 24 * 60 * 60 * 1000))
          .count('* as cnt')
          .first())?.cnt || 0);
      } catch { /* table may not exist */ }

      // ACH status update lives inside the transaction so the customer
      // row's ach_status / ach_failure_count match the count we just
      // computed. A concurrent failure handler waiting on the lock
      // will see this state when it acquires next.
      try {
        if (recentFailures >= 3) {
          await trx('customers').where({ id: customer.id }).update({
            ach_status: 'suspended',
            ach_failure_count: recentFailures,
          });
          if (fallbackCard) {
            // Complete flag flip, mirroring the portal's autopay-method
            // mirror (customer-autopay PUT): the chargeable-method
            // predicate requires BOTH is_default AND autopay_enabled on
            // one row, so flipping is_default alone left the customer
            // with NO chargeable method — every later collection threw
            // 'No Stripe autopay payment method on file'. Clear both
            // flags on the non-selected rows, set both on the card, and
            // repoint the customer-level autopay method at the card so
            // portal/admin surfaces agree with what will be charged.
            await trx('payment_methods')
              .where({ customer_id: customer.id })
              .update({ is_default: false, autopay_enabled: false });
            // The card was resolved OUTSIDE this transaction — if it was
            // removed in between, this customer-scoped flip hits 0 rows,
            // and repointing the customer at the dead id would leave
            // autopay armed with no chargeable row: the retry sweep then
            // final-fails 'No Stripe autopay payment method on file'
            // instead of parking. 0 rows → the same disarm as no-fallback
            // (all method flags are already cleared above).
            const flipped = await trx('payment_methods')
              .where({ id: fallbackCard.id, customer_id: customer.id })
              .update({ is_default: true, autopay_enabled: true });
            if (flipped > 0) {
              await trx('customers')
                .where({ id: customer.id })
                .update({ autopay_payment_method_id: fallbackCard.id });
              achCardPromoted = true;
            } else {
              await trx('customers')
                .where({ id: customer.id })
                .update({ autopay_enabled: false });
              logger.warn(`[stripe-webhook] fallback card ${fallbackCard.id} vanished before promotion for customer ${customer.id} — autopay disarmed, balance parked for manual follow-up`);
            }
          } else {
            // No enrollment-consented card → DISARM, not just log: the
            // failed payment row is already armed for the retry sweep, and
            // processPaymentRetries() only stops on
            // customers.autopay_enabled === false before stripe.charge()
            // selects any default+enabled method — leaving the suspended
            // bank's flags set meant the next sweep debited the same dead
            // account. Clearing the method-level autopay flags breaks the
            // chargeable predicate; clearing the customer-level switch
            // stops the sweep before it charges. is_default is left alone
            // (display state), and no autopay_log toggle is written — this
            // is a system suspension, not a customer opt-out, so a later
            // re-enroll with a fresh method stays legal.
            await trx('payment_methods')
              .where({ customer_id: customer.id })
              .update({ autopay_enabled: false });
            await trx('customers')
              .where({ id: customer.id })
              .update({ autopay_enabled: false });
            logger.warn(`[stripe-webhook] ACH suspended for customer ${customer.id} with no enrollment-consented fallback card — autopay disarmed, balance parked for manual follow-up`);
          }
          logger.warn(`[stripe-webhook] ACH suspended for customer ${customer.id} — 3+ failures in 90 days`);
        } else if (recentFailures >= 2) {
          await trx('customers').where({ id: customer.id }).update({
            ach_status: 'needs_verification',
            ach_failure_count: recentFailures,
          });
          logger.warn(`[stripe-webhook] ACH needs verification for customer ${customer.id}`);
        } else {
          await trx('customers').where({ id: customer.id }).update({
            ach_failure_count: recentFailures,
          });
        }
      } catch (dbErr) {
        logger.error(`[stripe-webhook] ACH status update failed: ${dbErr.message}`);
        throw dbErr;
      }
    });

    // Replay (this failure was already counted): the status recompute above
    // is idempotent, but the customer SMS and the dunning-hold counter below
    // are NOT — a duplicate webhook delivery must not resend notices or
    // advance/release held follow-up sequences for a failure that already
    // did both. EXCEPTION: if the prior delivery's notice never became
    // durable (the send threw AND its quiet-hours enqueue failed, so the
    // handler 500'd and Stripe redelivered), no sms_log row exists for this
    // PI — a full skip would permanently lose the actionable notice, so
    // fall through to the SMS block only (the follow-up counters below
    // stay replay-skipped either way).
    let replaySkipFollowups = false;
    // The escalation stage this failure reached (also the SMS template key), and
    // GATE_ACH_FAILURE_EMAIL: the customer EMAIL for that stage (the three texts
    // stay off, owner 2026-09-28). Gate off, none of the email code below runs.
    const achMessageType = recentFailures >= 3 ? 'ach_suspended'
      : recentFailures >= 2 ? 'ach_card_fallback' : 'ach_retry_notice';
    // The email for that stage. Stage 3 says "your Auto Pay now uses your card" only when the flip above moved a
    // customer who is on Auto Pay to the card; every other stage-3 case (no consented card, or not on Auto Pay) gets
    // the "pay by card" email.
    const achEmailStage = achMessageType === 'ach_suspended' && !(achCardPromoted && customer.autopay_enabled !== false)
      ? 'ach_suspended_no_card' : achMessageType;
    const achEmailOn = require('../config/feature-gates').achFailureEmailLive();
    let smsNoticeOwned = false;
    if (achReplay) {
      let noticeExists = true;
      try {
        // Two durable notice shapes: an immediate send leaves a
        // provider-accepted messaging_audit_log row (the canonical sender
        // persists the PI in its metadata); a quiet-hours hold leaves a
        // queued sms_log row. Either one means the customer's notice is
        // owned — only their joint absence proves the prior delivery lost
        // it. Fail closed to skip on a probe error (never double-text).
        // Scoped to THIS Stripe event when its id is known (codex r27): a
        // reusable PI fails repeatedly, and a PI-only probe would match an
        // EARLIER failure event's delivered notice — returning "owned" and
        // permanently losing the current escalation stage. Rows queued
        // before the event-id stamp existed match on PI alone (legacy).
        const probeAudit = db('messaging_audit_log')
          .where({ entry_point: 'stripe_webhook' })
          .whereNotNull('provider_message_id')
          .whereRaw("metadata->>'stripe_payment_intent_id' = ?", [String(piId)]);
        if (eventId) probeAudit.whereRaw("metadata->>'stripe_event_id' = ?", [String(eventId)]);
        const auditNotice = await probeAudit.first('id');
        let queuedNotice = null;
        if (!auditNotice) {
          const probeQueued = db('sms_log')
            .where({ direction: 'outbound' })
            .whereIn('status', ['queued', 'sent', 'delivered', 'scheduled', 'sending'])
            .whereRaw("metadata->>'stripe_payment_intent_id' = ?", [String(piId)]);
          if (eventId) probeQueued.whereRaw("metadata->>'stripe_event_id' = ?", [String(eventId)]);
          queuedNotice = await probeQueued.first('id');
        }
        noticeExists = !!(auditNotice || queuedNotice);
      } catch (probeErr) {
        logger.warn(`[stripe-webhook] ACH replay notice probe failed (skipping resend, fail closed): ${probeErr.message}`);
      }
      // Gate on, the email is a durable notice of this event too: owned
      // (already recorded) means nothing is re-sent, SMS included. Only a
      // missing email is re-attempted, never a second one.
      const emailOwned = achEmailOn && await PaymentLifecycleEmail.achFailureEmailRecorded({ paymentIntentId: piId, eventId, messageType: achEmailStage });
      if (noticeExists || emailOwned) {
        if (!achEmailOn || emailOwned) {
          logger.info(`[stripe-webhook] ACH failure replay for PI ${piId} — skipping SMS + follow-up side effects`);
          return;
        }
        smsNoticeOwned = true;
      }
      replaySkipFollowups = true;
      logger.warn(`[stripe-webhook] ACH failure replay for PI ${piId} with NO durable notice — re-attempting the customer SMS only`);
    }

    // Send SMS outside the transaction so a slow provider call doesn't
    // hold the per-customer advisory lock against concurrent failures.
    try {
      // Phone-less customers with an explicit Email/App billing selection
      // still reach sendBillingSms — it now requires only customer.id and
      // routes through the central router with to: customer.phone || null.
      if (!smsNoticeOwned) {
        let body;
        let messageType;
        // Deep link into the portal's Billing tab (Codex #2822 P2). The
        // customer app has no /billing route — tab selection is
        // query-param driven (readPortalLocation reads ?tab=billing; a
        // bare path lands on Dashboard) — so this must use the
        // established /?tab=billing form, same as the billing email CTAs.
        const billingUrl = `${publicPortalUrl()}/?tab=billing`;
        messageType = achMessageType;
        body = await renderRequiredSmsTemplate(messageType, {
          first_name: customer.first_name || 'there',
          billing_url: billingUrl,
        }, {
          workflow: messageType,
          entity_type: 'payment_intent',
          entity_id: paymentIntent.id,
        });
        const smsResult = await sendBillingSms(customer, body, {
          original_message_type: messageType,
          stripe_payment_intent_id: paymentIntent.id,
          recent_failures: recentFailures,
          // Event scoping for the replay notice-probe (codex r27) — a
          // reused PI's next failure event must not mistake THIS notice
          // for its own.
          ...(eventId ? { stripe_event_id: String(eventId) } : {}),
        }, { customerInitiated: await isCustomerInitiatedPaymentIntent(paymentIntent) });
        if (!smsResult.sent) {
          logger.warn(`[stripe-webhook] ACH failure SMS blocked/failed for customer ${customer.id}: ${smsResult.code || smsResult.reason || 'unknown'}`);
        }
      }
    } catch (smsErr) {
      // A failed durable enqueue must fail the handler (Stripe redelivers;
      // the replay notice-probe re-attempts the SMS without re-counting).
      if (smsErr.code === 'BILLING_NOTICE_ENQUEUE_FAILED') throw smsErr;
      logger.error(`[stripe-webhook] ACH failure SMS failed: ${smsErr.message}`);
    }

    // GATE_ACH_FAILURE_EMAIL: the one customer email for this failure (no email
    // on file = no send, never a text). Same delivery rules as the card-failure
    // email (explicit billing channel choice, suppressions, dispute hold).
    let achEmailRetry = null;
    if (achEmailOn) {
      const emailResult = await PaymentLifecycleEmail.sendAchFailureNotice({
        customerId: customer.id,
        invoiceId: achInvoiceId,
        paymentId: payment.id,
        paymentIntentId: piId,
        eventId,
        messageType: achEmailStage,
        customerInitiated: await isCustomerInitiatedPaymentIntent(paymentIntent),
      }).catch((err) => ({ ok: false, error: err.message }));
      if (!emailResult?.ok) {
        const reason = emailResult?.reason || emailResult?.error || 'unknown';
        logger.warn(`[stripe-webhook] ACH failure email not sent for customer ${customer.id}: ${reason}`);
        // A transient miss (preferences unreadable, provider handoff) fails the handler after the follow-ups
        // below, so Stripe redelivers and the replay re-attempts the email only. A hold is a wait, not a miss.
        if (emailResult?.retryable && !require('../services/collections/collection-hold').isHoldSuppression(emailResult)) {
          achEmailRetry = Object.assign(new Error(`ACH failure email not delivered: ${reason}`), { code: 'ACH_FAILURE_EMAIL_RETRY' });
        }
      }
    }

    // Notify the per-invoice follow-up engine — increments autopay-hold counters
    // and releases sequences once the threshold is crossed. Skipped on the
    // notice-only replay path: the original delivery already counted this
    // failure, only its SMS was lost.
    if (!replaySkipFollowups) {
      try {
        await require('../services/invoice-followups').handleAutopayFailure(customer.id);
      } catch (e) {
        logger.error(`[invoice-followups] handleAutopayFailure failed: ${e.message}`);
      }
    }
    if (achEmailRetry) throw achEmailRetry;
  } catch (err) {
    // Rethrow so the router records the error and returns 500 — the event
    // stays unprocessed and Stripe redelivers. Swallowing here acked
    // events whose escalation transaction failed (including its
    // deliberate status-update rethrow), permanently dropping the
    // failure-count bump. Redelivery is safe: the router's event-id claim
    // dedupes, and the ach_failure_log event-id dedupe above makes the
    // recount and SMS side effects replay-proof. Genuinely non-critical
    // paths (SMS send, follow-up engine) keep their own inner catches and
    // never reach here.
    logger.error(`[stripe-webhook] ACH failure handler error: ${err.message}`);
    throw err;
  }
}

/**
 * payment_intent.processing — ACH money in flight (3–5 business days to clear).
 * Mark payment/invoice as processing so admin sees "pending bank transfer"
 * instead of "unpaid". Do NOT mark invoice paid until succeeded fires.
 *
 * `eventCreated` is the Stripe event's unix-seconds timestamp — i.e. the
 * moment Stripe recorded the processing transition, which is the closest
 * proxy we have for "customer authorized the ACH transfer". Don't use
 * paymentIntent.created: the PI is minted at /pay/:token/setup and reused
 * via /update-amount, so it can predate authorization by hours or days.
 *
 * `eventId` is the Stripe event id and is unique per processing-transition
 * delivery. It's used in the email idempotency key so that a re-attempted
 * ACH against the same PI (services/stripe.js updates the existing PI in
 * requires_payment_method instead of minting a new one) still gets a
 * fresh acknowledgment email, while genuine duplicate webhook deliveries
 * of the same event remain deduped at the email_messages level.
 */
/**
 * Combined full-balance ACH in flight: mark EVERY allocated invoice (and a
 * per-invoice ledger row) 'processing' via the shared settle, after the
 * same freshness + expected-amount guards as the single path — the
 * expected ACH amount is the ALLOCATION total (ACH is never surcharged).
 * The customer-facing "we got it" acknowledgment fires once, on the
 * anchor invoice, with the combined amount.
 */
async function handleCombinedPaymentIntentProcessing(paymentIntent, eventCreated = null, eventId = null) {
  const PayCombined = require('../services/pay-combined');
  const piId = paymentIntent.id;
  const isAch = isAchPaymentIntent(paymentIntent, paymentIntent.metadata?.selected_method_category);
  if (!isAch) {
    logger.info(`[stripe-webhook] Ignoring non-ACH combined processing event: ${piId}`);
    return;
  }
  const stripe = getStripe();
  // Fail CLOSED on a missing client (codex r35 P1 class): the freshness
  // and attempt-identity checks below are load-bearing — an unverified
  // processing event must not move money state.
  if (!stripe) {
    throw new Error(`Combined processing event for PI ${piId} cannot be freshness-checked (Stripe client unavailable); retry`);
  }
  {
    const currentIntent = await stripe.paymentIntents.retrieve(piId);
    if (currentIntent.status !== 'processing') {
      logger.info(`[stripe-webhook] Ignoring stale combined processing event for PI ${piId}; current status is ${currentIntent.status}`);
      return;
    }
    // Attempt-identity check (codex r22 P2): a retried reusable PI can be
    // 'processing' AGAIN when a delayed processing event from the PRIOR
    // attempt arrives — status alone accepts it, and the handler would run
    // the OLD event's immutable amount/allocation (acknowledging the old
    // total, settling the old sibling set). The live intent is the
    // authority: a mismatched allocation or amount marks this event stale;
    // the current attempt's own delivery carries the right snapshot.
    if (String(currentIntent.metadata?.combined_allocation || '') !== String(paymentIntent.metadata?.combined_allocation || '')
      || Number(currentIntent.amount) !== Number(paymentIntent.amount)) {
      logger.warn(`[stripe-webhook] Ignoring stale combined processing event for PI ${piId}: event allocation/amount differs from the live intent (retry superseded it)`);
      return;
    }
    // Same-balance retries keep allocation AND amount identical (codex r25
    // P2) — the ATTEMPT identity is the charge. A delayed prior-attempt
    // event would restore failed rows to 'processing' under the OLD charge
    // id, which the current attempt's event can then never repair. Fail
    // CLOSED when sameness can't be established — the live attempt's own
    // delivery carries a matching charge.
    const eventCharge = typeof paymentIntent.latest_charge === 'string'
      ? paymentIntent.latest_charge : paymentIntent.latest_charge?.id || null;
    const liveCharge = typeof currentIntent.latest_charge === 'string'
      ? currentIntent.latest_charge : currentIntent.latest_charge?.id || null;
    if (!eventCharge || !liveCharge || eventCharge !== liveCharge) {
      logger.warn(`[stripe-webhook] Ignoring combined processing event for PI ${piId}: event charge ${eventCharge || 'unknown'} does not match the live intent's ${liveCharge || 'unknown'} (prior-attempt delivery or unestablishable identity)`);
      return;
    }
  }

  let allocation;
  try {
    allocation = PayCombined.parseCombinedAllocation(paymentIntent.metadata);
  } catch (err) {
    logger.error(`[stripe-webhook] Combined processing PI ${piId} has a malformed allocation: ${err.message}`);
    if (stripe) {
      try { await stripe.paymentIntents.cancel(piId); } catch (e) { logger.warn(`[stripe-webhook] could not cancel malformed combined PI ${piId}: ${e.message}`); }
    }
    throw new Error(`Combined processing PI ${piId} allocation malformed; retry after cancellation`);
  }

  const expectedCents = PayCombined.allocationTotalCents(allocation);
  const actualCents = Number(paymentIntent.amount || 0);
  if (actualCents !== expectedCents) {
    logger.error(`[stripe-webhook] Combined ACH processing amount mismatch on PI ${piId}. Expected ${expectedCents}c from allocation; got ${actualCents}c.`);
    if (stripe) {
      try { await stripe.paymentIntents.cancel(piId); } catch (cancelErr) { logger.warn(`[stripe-webhook] Could not cancel mismatched combined processing PI ${piId}: ${cancelErr.message}`); }
    }
    throw new Error(`Combined ACH processing PI ${piId} amount mismatch; retry after cancellation`);
  }

  try {
    await PayCombined.settleCombinedPaymentIntent(paymentIntent, {
      paymentMethod: 'us_bank_account',
      cardBrand: null,
      cardLastFour: null,
      receiptUrl: null,
    }, { eventCreated });
  } catch (err) {
    // Same terminal-fence handling as the succeeded handler (codex r17
    // P1): a refunded/disputed charge must not retry-loop the processing
    // event — the refund/dispute paths own the ledger from here.
    if (err.code === 'COMBINED_PI_ALREADY_REFUNDED' || err.code === 'COMBINED_PI_DISPUTED') {
      logger.warn(`[stripe-webhook] combined processing event for PI ${piId} skipped: ${err.message}`);
      return;
    }
    throw err;
  }

  const anchorInvoiceId = paymentIntent.metadata?.waves_invoice_id || allocation[0].invoiceId;

  // Stamp the SIBLING acknowledgment claims (codex r5 P1): every allocated
  // invoice just moved to 'processing' with this PI, but only the anchor's
  // claim is consumed by the combined-total notice below — a null sibling
  // claim would make sweepUnacknowledgedAchProcessingAcks send additional
  // per-invoice ACH acks after the customer already got the combined one.
  // If the anchor's notice fails, the sweep rescue runs through the ANCHOR
  // row (its claim is released/never taken), so stamping siblings first
  // loses nothing.
  const combinedSiblingIds = allocation
    .map((a) => a.invoiceId)
    .filter((id) => String(id) !== String(anchorInvoiceId));
  if (combinedSiblingIds.length) {
    await db('invoices')
      .whereIn('id', combinedSiblingIds)
      .where({ stripe_payment_intent_id: piId, status: 'processing' })
      .whereNull('ach_processing_notified_at')
      .update({ ach_processing_notified_at: new Date() });
  }

  // Resolve provenance on the handler's own turn (the ledger read is
  // async) so the deferred acknowledgment carries a settled boolean.
  const combinedCustomerInitiated = await isCustomerInitiatedPaymentIntent(paymentIntent);
  setImmediate(() => {
    dispatchAchProcessingAcknowledgment({
      invoiceId: anchorInvoiceId,
      piId,
      amount: centsToDollars(actualCents),
      eventCreated,
      eventId,
      customerInitiated: combinedCustomerInitiated,
    }).catch((err) => {
      logger.error(`[stripe-webhook] Combined ACH processing acknowledgment failed for PI ${piId}: ${err.message}`);
    });
  });
}

async function handlePaymentIntentProcessing(paymentIntent, eventCreated = null, eventId = null) {
  const piId = paymentIntent.id;
  logger.info(`[stripe-webhook] PaymentIntent processing (ACH in flight): ${piId}`);
  if (paymentIntent.metadata?.waves_statement_id) {
    await handleStatementPaymentIntentEvent(paymentIntent, 'processing');
    return;
  }
  // Combined full-balance PI: the single-invoice expected-amount check
  // below prices from ONE invoice's remainder and would cancel a valid
  // combined ACH debit — route to the allocation-aware path.
  {
    const PayCombined = require('../services/pay-combined');
    if (PayCombined.isCombinedPiMetadata(paymentIntent.metadata)) {
      await handleCombinedPaymentIntentProcessing(paymentIntent, eventCreated, eventId);
      return;
    }
  }
  const invoice = await findInvoiceForPaymentIntent(paymentIntent);
  const isAch = isAchPaymentIntent(paymentIntent, paymentIntent.metadata?.selected_method_category);
  if (!isAch) {
    logger.info(`[stripe-webhook] Ignoring non-ACH PaymentIntent processing event: ${piId}`);
    return;
  }
  const stripe = getStripe();
  if (stripe) {
    const currentIntent = await stripe.paymentIntents.retrieve(piId);
    if (currentIntent.status !== 'processing') {
      logger.info(`[stripe-webhook] Ignoring stale processing event for PI ${piId}; current status is ${currentIntent.status}`);
      return;
    }
  }

  const amount = centsToDollars(paymentIntent.amount);
  const metadataBaseAmount = Number(paymentIntent.metadata?.base_amount ?? invoice?.total ?? amount);
  const metadataCardSurcharge = Number(paymentIntent.metadata?.card_surcharge ?? 0);

  const paymentMetadata = JSON.stringify({
    invoice_id: invoice?.id || paymentIntent.metadata?.waves_invoice_id || null,
    base_amount: metadataBaseAmount,
    card_surcharge: metadataCardSurcharge,
    charged_amount: amount,
    payment_method: isAch ? 'us_bank_account' : paymentIntent.payment_method_types?.[0] || null,
    payment_state: 'processing',
    // Payer ownership survives the processing->paid flip (the flip only
    // jsonb_sets payment_state and settled_event_at), so the pause veto and
    // the auto-clear can exclude payer-funded ACH money too.
    ...(invoice?.payer_id ? { payer_id: invoice.payer_id } : {}),
  });

  if (!invoice?.id) {
    logger.warn(`[stripe-webhook] No invoice found for ACH processing PI: ${piId}`);
    return;
  }

  await db.transaction(async (trx) => {
    await lockPaymentIntentPaymentRow(trx, piId);

    // Codex pre-push P2 (round 2 of the owner's audit): lock the customer
    // row before the invoice row — postCreditMovement further down (only
    // reached on a matching ambiguous saved-card attempt) also locks the
    // customer, and this handler's old invoice-then-customer order could
    // deadlock against settleZeroBalance's now customer-first order
    // (server/services/invoice.js). invoice.customer_id is already known
    // from the unlocked read above.
    if (invoice.customer_id) await trx('customers').where({ id: invoice.customer_id }).forUpdate().first('id');
    const lockedInvoice = await trx('invoices')
      .where({ id: invoice.id })
      .forUpdate()
      .first();

    if (!lockedInvoice) return;
    // Local pre-push audit P1 (round 2, Claude fallback): same concern as
    // the succeeded-PI fallback handler above, and NOT guarded with a throw
    // for the same reason — the customer lock above is sourced from the
    // unlocked findInvoiceForPaymentIntent read and can name a stale
    // customer if a merge repoints this invoice's owner first, but every
    // actual write below (postCreditMovement's customerId, on a matching
    // ambiguous attempt) sources customer_id from `lockedInvoice` — the
    // post-wait re-read — never from the stale `invoice`. A mismatch here
    // only means the upfront lock landed on the previous owner's row, a
    // narrow lock-order edge case, not a correctness gap.
    if (INVOICE_TERMINAL_PAYMENT_STATUSES.includes(String(lockedInvoice.status || '').toLowerCase())) {
      logger.info(`[stripe-webhook] Skipping processing event for terminal invoice ${invoice.id} status=${lockedInvoice.status} on PI: ${piId}`);
      return;
    }

    const activePi = lockedInvoice.stripe_payment_intent_id
      ? String(lockedInvoice.stripe_payment_intent_id)
      : '';
    const matchingSavedCardAttempt = await findMatchingSavedCardAttempt(
      trx,
      lockedInvoice,
      paymentIntent,
      { lock: true },
    );
    if (activePi && activePi !== String(piId) && !matchingSavedCardAttempt) {
      logger.warn(
        `[stripe-webhook] Ignoring stale ACH processing PI ${piId} for invoice ${invoice.id}; ` +
        `active PI is ${activePi}`,
      );
      return;
    }

    if (matchingSavedCardAttempt?.status === 'claimed') {
      const {
        savedCardClaimIsStale,
        promoteStaleSavedCardClaim,
      } = require('../services/stripe');
      if (!savedCardClaimIsStale(matchingSavedCardAttempt)) {
        // The owner may still commit its invoice/payment transaction or its
        // rolled-back credit reservation. Retry instead of amount-checking an
        // intentionally incomplete local snapshot and canceling valid ACH.
        throw new Error(`Saved-card charge attempt ${matchingSavedCardAttempt.id} is still active; retry processing webhook`);
      }
      const promoted = await promoteStaleSavedCardClaim(matchingSavedCardAttempt, trx);
      if (!promoted) {
        throw new Error(`Saved-card charge attempt ${matchingSavedCardAttempt.id} changed during processing recovery; retry`);
      }
      matchingSavedCardAttempt.status = 'ambiguous';
    }

    let creditAdjustment = null;
    if (matchingSavedCardAttempt) {
      creditAdjustment = savedCardCreditAdjustment({
        attempt: matchingSavedCardAttempt,
        invoice: lockedInvoice,
      });
    }

    // Expected ACH amount prices from amount due (total − applied account credit).
    const expectedInvoice = creditAdjustment
      ? { ...lockedInvoice, credit_applied: creditAdjustment.target }
      : lockedInvoice;
    const expected = computeChargeAmount(invoiceAmountDue(expectedInvoice), 'us_bank_account');
    const expectedCents = Math.round(expected.total * 100);
    const actualCents = Number(paymentIntent.amount || 0);
    if (actualCents !== expectedCents) {
      logger.error(
        `[stripe-webhook] ACH processing amount mismatch on PI ${piId}. ` +
        `Expected ${expectedCents}c from invoice ${lockedInvoice.id}; got ${actualCents}c.`,
      );
      if (stripe) {
        try {
          await stripe.paymentIntents.cancel(piId);
        } catch (cancelErr) {
          logger.warn(`[stripe-webhook] Could not cancel mismatched processing PI ${piId}: ${cancelErr.message}`);
        }
      }
      // Throw so the transaction rolls back any state already touched by this
      // event. A canceled PI is ignored on retry; a cancel failure remains
      // retryable instead of committing a mismatched credit reservation.
      throw new Error(`ACH processing PI ${piId} amount mismatch; retry after cancellation`);
    }

    if (creditAdjustment) {
      const { postCreditMovement } = require('../services/customer-credit');
      await postCreditMovement({
        customerId: lockedInvoice.customer_id,
        delta: -creditAdjustment.delta,
        source: 'adjustment',
        invoiceId: lockedInvoice.id,
        note: `Account credit consumed by processing saved-card attempt ${matchingSavedCardAttempt.id}`,
        createdBy: 'system:saved_card_reconciliation',
      }, trx);
      await trx('invoices').where({ id: lockedInvoice.id }).update({
        credit_applied: creditAdjustment.target,
        updated_at: trx.fn.now(),
      });
      lockedInvoice.credit_applied = creditAdjustment.target;
    }

    const existingPayment = await trx('payments')
      .where({ stripe_payment_intent_id: piId })
      .forUpdate()
      .first();
    // 'disputed' is terminal too: a delayed/reclaimed processing event
    // must not pull a chargeback back to processing (which would also
    // flip the reopened invoice below, hiding it from dunning).
    if (['paid', 'refunded', 'canceled', 'cancelled', 'disputed'].includes(existingPayment?.status)) {
      logger.info(`[stripe-webhook] Skipping processing downgrade for terminal payment row on PI: ${piId}`);
      return;
    }

    if (existingPayment) {
      await trx('payments')
        .where({ id: existingPayment.id })
        .update({
          status: 'processing',
          failure_reason: null,
          amount,
          metadata: paymentMetadata,
        });
    } else {
      if (!lockedInvoice?.customer_id) return;

      await trx('payments').insert({
        // Post-lock owner, never the pre-lock read — see the succeeded-PI
        // path above: a merge can repoint this invoice while we wait on its
        // FOR UPDATE, and `invoice` still names the old owner.
        customer_id: lockedInvoice.customer_id,
        processor: 'stripe',
        stripe_payment_intent_id: piId,
        payment_date: etDateString(),
        amount,
        base_amount_cents: Math.round(Number(paymentIntent.metadata?.base_amount || invoiceAmountDue(invoice)) * 100),
        surcharge_amount_cents: Math.round(Number(paymentIntent.metadata?.card_surcharge || 0) * 100),
        surcharge_rate_bps: Number(paymentIntent.metadata?.surcharge_rate_bps || 0),
        surcharge_policy_version: paymentIntent.metadata?.surcharge_policy_version || null,
        card_funding: paymentIntent.metadata?.card_funding || null,
        card_brand: null,
        status: 'processing',
        description: `Invoice ${invoice.invoice_number} (bank payment pending)`,
        metadata: paymentMetadata,
      });
    }

    const processingInvoiceUpdate = trx('invoices')
      .where({ id: lockedInvoice.id })
      .whereNotIn('status', INVOICE_TERMINAL_PAYMENT_STATUSES);
    if (!matchingSavedCardAttempt) {
      processingInvoiceUpdate.where(function activeProcessingIntentGuard() {
        this.whereNull('stripe_payment_intent_id')
          .orWhere({ stripe_payment_intent_id: piId });
      });
    }
    const invoiceRowsUpdated = await processingInvoiceUpdate.update({
        status: 'processing',
        processor: 'stripe',
        stripe_payment_intent_id: piId,
        payment_method: isAch ? 'us_bank_account' : paymentIntent.payment_method_types?.[0] || null,
        // `amount` is the ACH cash (already reduced by applied credit and by any part payment); add the
        // row's credit_applied and amount_paid back IN SQL so total stays the real value — else the
        // succeeded handler recomputes amount due off the collapsed total. amount_paid itself stays (the invoice is
        // not paid yet; a failed ACH reopens it with the part payment still on it).
        total: db.raw('ROUND((? + COALESCE(credit_applied, 0) + COALESCE(amount_paid, 0))::numeric, 2)', [amount]),
        // The unacknowledged-ack sweep ages candidates on updated_at; an
        // old invoice whose ACH began today must date from THIS
        // transition, or the 3-day ceiling silently excludes it and a
        // crash-lost acknowledgment never recovers.
        updated_at: new Date(),
      });
    if (!invoiceRowsUpdated) {
      throw new Error(`ACH processing PI ${piId} could not bind invoice ${lockedInvoice.id}; retry webhook`);
    }
  });

  // ── Customer-facing ACH "we got it, processing" acknowledgment ──
  //
  // The customer initiated a bank transfer; ACH takes 3–5 business days
  // to clear. Without an acknowledgment the invoice silently flips from
  // Sent → Processing in the portal and the customer hears nothing
  // until the receipt fires days later (or worse, a failure SMS).
  //
  // At-most-once dispatch via a claim-style UPDATE on
  // invoices.ach_processing_notified_at: the worker whose update flips
  // the column from NULL to a timestamp wins the one-shot lock and
  // proceeds to send. Concurrent duplicates and Stripe replays lose
  // the race (affected rows == 0) and bail. A failure to DELIVER after
  // the claim is deliberately not retried here — see the prior threads
  // on this PR for the trade-off rationale; the per-attempt clear in
  // handlePaymentIntentFailed handles the realistic re-attempt case.
  // One exception: a failed durable ENQUEUE of a window-held SMS
  // releases the claim (the rail row is the only durable form of the
  // notice once this handler acks) — see the worker's catch.
  // Channels run independently: missing phone skips SMS but email
  // still fires, and vice versa.
  //
  // Fire-and-forget via setImmediate so a Twilio/SendGrid hiccup
  // doesn't make Stripe retry the entire webhook (which would re-run
  // the amount-mismatch + status guards above).
  // Resolve provenance on the handler's own turn (the ledger read is
  // async) so the deferred acknowledgment carries a settled boolean.
  const achCustomerInitiated = await isCustomerInitiatedPaymentIntent(paymentIntent);
  setImmediate(() => {
    dispatchAchProcessingAcknowledgment({
      invoiceId: invoice.id,
      piId,
      amount,
      eventCreated,
      eventId,
      customerInitiated: achCustomerInitiated,
    })
      .catch((err) => {
        logger.error(`[stripe-webhook] ACH processing acknowledgment failed for PI ${piId}: ${err.message}`, { stack: err.stack });
      });
  });
}

// Detached worker behind the payment_intent.processing acknowledgment.
// Extracted (and exported for unit tests) so the claim/release semantics
// are testable without driving the full webhook handler; the setImmediate
// caller logs any rejection. `amount` is the ACH cash amount the handler
// validated above. `smsOnly` is the unacknowledged-ack sweep's mode: the
// inline run already attempted the email leg (it follows the SMS catch
// unconditionally, keyed on the Stripe event id), so a swept re-run must
// not repeat it under a different idempotency key.
async function dispatchAchProcessingAcknowledgment({ invoiceId, piId, amount, eventCreated, eventId, smsOnly = false, customerInitiated = false }) {
  const freshInvoice = await db('invoices').where({ id: invoiceId }).first();
  if (!freshInvoice) return;
  if (freshInvoice.ach_processing_notified_at) return;
  if (freshInvoice.status !== 'processing') return;

  // Third-party Bill-To: an AP ACH payment processing on a payer-billed
  // invoice must not text/email the homeowner the bank-transfer notice (the
  // sendAchProcessing email also self-guards, but the direct SMS below
  // wouldn't). The payer AP contact authorized this transfer, not the
  // service recipient.
  if (freshInvoice.payer_id) return;

  const customer = freshInvoice.customer_id
    ? await db('customers').where({ id: freshInvoice.customer_id }).first()
    : null;
  if (!customer) return;

  // Atomic claim: the UPDATE doubles as the dedupe lock. Two concurrent
  // workers (Stripe duplicate delivery, processing-after-downgrade
  // replay) both reach the pre-read with notified_at NULL; only the one
  // whose UPDATE flips rows from 0 to 1 proceeds to dispatch. The
  // status filter also closes a race with payment_intent.succeeded —
  // if .succeeded flipped the invoice to 'paid' between the pre-read
  // and this UPDATE, affectedRows is 0 and we bail rather than send a
  // contradictory "processing" message after the receipt fired.
  // Stripe doesn't guarantee webhook ordering. A stale processing
  // event for a prior, abandoned PI on the same invoice could
  // otherwise win this claim and send an acknowledgment for the
  // wrong attempt. The transaction above already bound
  // invoices.stripe_payment_intent_id to piId, so requiring it
  // here matches "this event is for the currently active PI."
  const claimed = await db('invoices')
    .where({ id: freshInvoice.id })
    .where({ status: 'processing' })
    .where({ stripe_payment_intent_id: piId })
    .whereNull('ach_processing_notified_at')
    .update({ ach_processing_notified_at: new Date() });
  if (!claimed) return;

  if (customer.phone) {
    try {
      const smsBody = await renderRequiredSmsTemplate('ach_payment_processing', {
        first_name: customer.first_name || 'there',
        invoice_number: freshInvoice.invoice_number || '',
      }, {
        workflow: 'ach_payment_processing',
        entity_type: 'invoice',
        entity_id: freshInvoice.id,
      });
      const smsResult = await sendBillingSms(customer, smsBody, {
        original_message_type: 'ach_payment_processing',
        stripe_payment_intent_id: piId,
        invoice_id: freshInvoice.id,
      }, { customerInitiated });
      if (!smsResult.sent) {
        logger.warn(`[stripe-webhook] ACH processing SMS blocked/failed for invoice ${freshInvoice.invoice_number}: ${smsResult.code || smsResult.reason || 'unknown'}`);
      }
    } catch (smsErr) {
      if (smsErr.code === 'BILLING_NOTICE_ENQUEUE_FAILED') {
        // Unlike the sibling handlers, this runs inside a detached
        // setImmediate — the webhook is already acked, so a rethrow
        // lands in the outer catch below and the failure is swallowed
        // with the one-shot claim consumed and the email leg skipped.
        // Release the claim instead (guarded by PI + status so a
        // meanwhile-succeeded payment is untouched) and fall through to
        // the email leg now. The release alone creates no retry
        // obligation (the acked event's redelivery is discarded by the
        // processed-event dedupe) — the released NULL is durable state
        // that the 15-minute unacknowledged-ack sweep picks up and
        // re-runs SMS-only, so the acknowledgment survives even a
        // process restart. The failed-payment per-attempt clear remains
        // a second rescue when the payment later fails.
        try {
          await db('invoices')
            .where({ id: freshInvoice.id, stripe_payment_intent_id: piId, status: 'processing' })
            .whereNotNull('ach_processing_notified_at')
            .update({ ach_processing_notified_at: null });
          logger.error(`[stripe-webhook] ACH processing SMS enqueue failed for invoice ${freshInvoice.invoice_number} — claim released for re-attempt: ${smsErr.message}`);
        } catch (releaseErr) {
          logger.error(`[stripe-webhook] ACH processing SMS enqueue failed AND claim release failed for invoice ${freshInvoice.invoice_number} — needs manual follow-up (enqueue: ${smsErr.message}; release: ${releaseErr.message})`);
        }
      } else {
        logger.error(`[stripe-webhook] ACH processing SMS failed for invoice ${freshInvoice.invoice_number}: ${smsErr.message}`);
      }
    }
  }

  // Sweep mode stops here: the email leg already ran on the inline pass
  // (see the smsOnly note on the signature).
  if (smsOnly) return;

  // Anchor on the Stripe event's recorded transition time — that's
  // the closest proxy for "customer authorized the transfer." Never
  // use paymentIntent.created: the PI is minted upstream at
  // /pay/:token/setup and reused via /update-amount, so its created
  // timestamp can predate authorization by hours or days. Fall back
  // to now() only when the event timestamp wasn't threaded through.
  const initiatedAt = eventCreated
    ? new Date(eventCreated * 1000)
    : new Date();
  // "expected to clear" date for the ACH-processing acknowledgment copy
  // ("3–5 business days") — never a weekend date when initiated late in
  // the week. Shared with routes/booking.js's re-service latency guard
  // (server/utils/datetime-et.js's addETBusinessDays), which is why it
  // lives there rather than as a local helper here.
  const expectedClearDate = addETBusinessDays(initiatedAt, 5);
  const emailResult = await PaymentLifecycleEmail.sendAchProcessing({
    customerId: freshInvoice.customer_id,
    invoiceId: freshInvoice.id,
    amountPaid: amount,
    initiatedAt,
    expectedClearDate,
    // Scope by event id, not just (invoice, PI). services/stripe.js
    // updates an existing PI in requires_payment_method on retry
    // instead of minting a new one, so piId is stable across attempts
    // and a key of `{invoiceId}:{piId}` would dedupe forever after the
    // first send. Every payment_intent.processing delivery has a
    // unique event id; duplicate webhook deliveries of the *same*
    // event share an id (so email_messages.idempotency_key still
    // dedupes those), but a genuine new attempt fires a new event id
    // and gets a fresh email. Falls back to (invoice, PI) if the
    // event id wasn't threaded — preserves the prior behavior.
    idempotencyKey: eventId
      ? `payment.ach_processing:${freshInvoice.id}:${eventId}`
      : `payment.ach_processing:${freshInvoice.id}:${piId}`,
  }).catch((err) => ({ ok: false, error: err.message }));
  if (!emailResult?.ok) {
    const reason = emailResult?.reason || emailResult?.error || 'unknown';
    if (reason !== 'missing_email' && reason !== 'customer_not_found') {
      logger.warn(`[stripe-webhook] ACH processing email not sent for invoice ${freshInvoice.invoice_number}: ${reason}`);
    }
  }
}

// Durable backstop for the detached ACH acknowledgment. The enqueue-
// failure release above cannot rely on Stripe for a retry (the event was
// acked, so redelivery is discarded by the processed-event dedupe before
// the worker runs again), and any in-process timer dies with a restart —
// but the released claim itself is durable state: status='processing' +
// ach_processing_notified_at NULL. This sweep (scheduler, every 15 min)
// re-runs the worker from that state. The age floor lets the inline
// setImmediate worker finish first; the 3-day ceiling matches the ACH
// decision window and keeps the sweep off legacy/stuck processing
// invoices that predate the acknowledgment claim (texting "we got your
// bank transfer" about a weeks-old anomaly would be wrong, not late).
// Re-claiming goes through the worker's own atomic UPDATE, so a webhook
// racing the sweep still yields at-most-once.
//
// Email leg: a NULL claim covers two histories — the enqueue-failure
// release (inline pass already attempted the email under the event-id
// idempotency key) and a worker that never ran at all (crash after the
// webhook ack; email-only customers got NOTHING). The durable
// email_messages ledger distinguishes them: any prior
// payment.ach_processing attempt for this invoice → SMS-only (a swept
// email under the (invoice, PI) fallback key would bypass the event-id
// dedupe and double-send); no prior attempt → run the email leg too.
// The probe fails CLOSED to SMS-only — never risk a duplicate email on
// an unreadable ledger.
async function sweepUnacknowledgedAchProcessingAcks({ limit = 25 } = {}) {
  const youngerThan = new Date(Date.now() - 3 * 24 * 3600 * 1000);
  const olderThan = new Date(Date.now() - 10 * 60 * 1000);
  const rows = await db('invoices')
    .where({ status: 'processing' })
    .whereNull('ach_processing_notified_at')
    .whereNull('payer_id')
    // The worker returns BEFORE claiming for these two guards — without
    // the mirrors here the sweep would re-find such rows every tick.
    .whereNotNull('customer_id')
    .whereNotNull('stripe_payment_intent_id')
    .where('updated_at', '>', youngerThan)
    .where('updated_at', '<', olderThan)
    .orderBy('updated_at', 'asc')
    .limit(limit)
    .select('id', 'stripe_payment_intent_id', 'invoice_number', 'total', 'credit_applied', 'amount_paid');
  const stripeClient = rows.length ? getStripe() : null;
  for (const row of rows) {
    // ACH-evidence gate: status='processing' + a PI is NOT proof of a bank
    // transfer — the saved-card ambiguity paths (admin-dispatch parked
    // charge, stripe-terminal) also park CARD invoices in 'processing'
    // with a PI and fresh updated_at, and after the 10-minute floor this
    // sweep would claim them and falsely tell the customer we received
    // their bank transfer. The PI record is the durable evidence: require
    // a bank-debit payment_method_type AND a still-processing PI. Fails
    // CLOSED (skip, retry next tick) when Stripe can't be read — never
    // acknowledge unverified.
    if (!stripeClient) {
      logger.warn('[stripe-webhook] ACH ack sweep: Stripe client unavailable — skipping this tick');
      break;
    }
    let pi = null;
    try {
      pi = await stripeClient.paymentIntents.retrieve(row.stripe_payment_intent_id);
    } catch (piErr) {
      logger.warn(`[stripe-webhook] ACH ack sweep could not read PI ${row.stripe_payment_intent_id} for invoice ${row.id}: ${piErr.message} — skipping (retry next tick)`);
      continue;
    }
    const methodTypes = pi?.payment_method_types || [];
    const isBankDebit = methodTypes.includes('us_bank_account') || methodTypes.includes('ach_debit');
    if (!isBankDebit || pi.status !== 'processing') {
      logger.info(`[stripe-webhook] ACH ack sweep skipping invoice ${row.invoice_number || row.id}: PI ${pi.id} is ${isBankDebit ? `status=${pi.status}` : `non-ACH (${methodTypes.join(',') || 'unknown'})`} — not an in-flight bank transfer`);
      continue;
    }
    // Combined full-balance PI (codex r5 P1): the notice is COMBINED-total,
    // dispatched once through the anchor. A swept SIBLING (missed the
    // handler's claim stamp — e.g. a pre-stamping deploy) is covered by the
    // anchor's notice: consume its claim without sending. A swept ANCHOR
    // re-acknowledges with the ALLOCATION total, not its own row's amount.
    let combinedAllocationForAck = null;
    try {
      combinedAllocationForAck = require('../services/pay-combined').parseCombinedAllocation(pi.metadata);
    } catch { combinedAllocationForAck = null; }
    if (combinedAllocationForAck) {
      const ackAnchorId = pi.metadata?.waves_invoice_id || combinedAllocationForAck[0].invoiceId;
      if (String(ackAnchorId) !== String(row.id)) {
        await db('invoices')
          .where({ id: row.id, stripe_payment_intent_id: row.stripe_payment_intent_id, status: 'processing' })
          .whereNull('ach_processing_notified_at')
          .update({ ach_processing_notified_at: new Date() });
        logger.info(`[stripe-webhook] ACH ack sweep: invoice ${row.invoice_number || row.id} is a combined sibling of PI ${pi.id} — claim stamped, anchor notice covers it`);
        continue;
      }
    }
    const priorEmailAttempt = await db('email_messages')
      .whereRaw('idempotency_key LIKE ?', [`payment.ach_processing:${row.id}:%`])
      .first('id')
      .catch(() => ({ id: 'probe-failed' }));
    // The processing transition restored `total` to the GROSS amount
    // (cash + applied credit) — subtract the credit back out so the
    // email states the actual bank transfer, never an overstated total
    // (sendAchProcessing's own fallback is the gross total).
    const cashAmount = combinedAllocationForAck
      ? require('../services/pay-combined').allocationTotalCents(combinedAllocationForAck) / 100
      : invoiceAmountDue(row);
    logger.warn(`[stripe-webhook] ACH ack sweep re-running acknowledgment for invoice ${row.invoice_number || row.id} (claim was released or never taken; email ${priorEmailAttempt ? 'already attempted — SMS-only' : 'never attempted — both legs'})`);
    await dispatchAchProcessingAcknowledgment({
      invoiceId: row.id,
      piId: row.stripe_payment_intent_id,
      amount: cashAmount > 0 ? cashAmount : null,
      eventCreated: null,
      eventId: null,
      smsOnly: !!priorEmailAttempt,
      customerInitiated: await isCustomerInitiatedPaymentIntent(pi),
    }).catch((err) => {
      logger.error(`[stripe-webhook] ACH ack sweep failed for invoice ${row.id}: ${err.message}`);
    });
  }
  return { candidates: rows.length };
}

/**
 * payment_intent.requires_action — Customer must complete a step. Only the ACH
 * micro-deposit case has a customer notice (bank verification incomplete). Any
 * other next_action (card 3DS: use_stripe_sdk, redirect_to_url, ...) gets none:
 * that copy is wrong for a card, an on-session payer completes 3DS in their own
 * browser, and an off-session autopay charge parked on 3DS is reported to the
 * office by billing-cron (autopay-sca-parked.js), not here.
 */
async function handlePaymentIntentRequiresAction(paymentIntent, eventId) {
  const piId = paymentIntent.id;
  const nextAction = paymentIntent.next_action?.type || 'unknown';
  logger.warn(`[stripe-webhook] PaymentIntent requires action: ${piId} (${nextAction})`);

  if (nextAction !== 'verify_with_microdeposits') {
    logger.info(`[stripe-webhook] requires_action ${piId} (${nextAction}) is not an ACH micro-deposit step — no customer notice`);
    return;
  }

  try {
    const payment = await db('payments').where({ stripe_payment_intent_id: piId }).first();
    if (payment?.customer_id) {
      const customer = await db('customers').where({ id: payment.customer_id }).first();
      // Phone-less customers with an explicit Email/App billing selection
      // still reach sendBillingSms — see the ACH-failure notice above.
      if (customer?.id) {
        const body = await renderRequiredSmsTemplate('bank_verification_incomplete', {
          first_name: customer.first_name || 'there',
          billing_url: `${publicPortalUrl()}/?tab=billing`,
        }, {
          workflow: 'bank_verification_incomplete',
          entity_type: 'payment_intent',
          entity_id: piId,
        });
        const smsResult = await sendBillingSms(
          customer,
          body,
          { original_message_type: 'bank_verification_incomplete', stripe_payment_intent_id: piId,
            ...(eventId ? { stripe_event_id: eventId } : {}) },
          { customerInitiated: await isCustomerInitiatedPaymentIntent(paymentIntent) }
        );
        if (!smsResult.sent) {
          logger.warn(`[stripe-webhook] Requires-action SMS blocked/failed for customer ${customer.id}: ${smsResult.code || smsResult.reason || 'unknown'}`);
        }
      }
    }
  } catch (err) {
    if (err.code === 'BILLING_NOTICE_ENQUEUE_FAILED') throw err;
    logger.error(`[stripe-webhook] requires_action handler failed: ${err.message}`);
  }
}

/**
 * Office alert for a monthly-autopay charge whose PaymentIntent is canceled
 * before the month is collected (billing audit 2026-10-30, finding 2).
 *
 * Monthly dues have no invoice by design. The canceled flip in the handler
 * below takes the row out of every reader that could recover the month: the
 * retry sweep and the failed-payment balances read 'failed' only, and the
 * month's already-collected check reads 'paid'/'processing'. Later months
 * carry their own billed_month, so nothing ever collects this one. Two rows
 * reach that flip: a bank payment still 'processing', and a 'failed' row
 * still on its retry ladder (a declined card PI stays open in Stripe until
 * someone cancels it there; each retry rung mints a fresh PI). None of our
 * code cancels either (prepaid-pi-guard refuses a PI with money in flight;
 * the retry sweep never cancels at Stripe; billing-cron's card-authentication
 * cancel leaves its row 'failed' and is skipped here), so a person in Stripe
 * or Stripe itself did it: charging again could undo a deliberate cancel, so
 * this does NOT arm a retry. It rings the office once per PaymentIntent to
 * collect the month (or decide not to). No message goes to the customer, and nothing is
 * charged.
 *
 * Guards: monthly_autopay PIs only; never invoice-linked PIs (they reopen
 * through the invoice lane); a row no other row superseded; a 'failed' row
 * only while armed (next_retry_at set) and never one parked on card
 * authentication (the flip leaves it 'failed'); no ring when another row
 * already collected the month. Runs BEFORE the flip: a throw 500s the
 * webhook, and the redelivery still finds the row as it was; the dedupe key
 * keeps a redelivery from ringing twice.
 */
// What the alert says for each row the canceled flip ends. A row in any other state is not this alert's.
const CANCELED_DUES_COPY = {
  processing: {
    why: 'was canceled at Stripe before it cleared',
    what: 'was canceled at Stripe while the bank payment was still processing',
  },
  failed: {
    why: 'was canceled at Stripe, so its retries stopped',
    what: 'had failed and was waiting for its next automatic retry; canceling it at Stripe stopped the retries',
  },
};

async function alertCanceledMonthlyAutopay(paymentIntent, row) {
  const copy = row && CANCELED_DUES_COPY[row.status];
  if (!copy || row.superseded_by_payment_id || paymentIntent.metadata?.type !== 'monthly_autopay') return;
  const rowMeta = parsePaymentMeta(row);
  // A failed row only while armed, never one parked on card authentication (the flip keeps it 'failed').
  if (row.status === 'failed' && (!row.next_retry_at || String(rowMeta.requires_action) === 'true')) return;
  const piId = paymentIntent.id;
  if (await db('invoices').where({ stripe_payment_intent_id: piId }).first()) return;

  const { findCollectedMonthlyPayment, monthKeyOf } = require('../services/retry-collectibility');
  const month = rowMeta.billed_month || monthKeyOf(row.payment_date);
  const customerId = row.customer_id;
  if (month) {
    const [year, mon] = month.split('-').map(Number);
    const lastDay = String(new Date(Date.UTC(year, mon, 0)).getUTCDate()).padStart(2, '0');
    const window = { monthKey: month, monthStart: `${month}-01`, monthEnd: `${month}-${lastDay}` };
    if (await findCollectedMonthlyPayment(customerId, window, { excludePaymentId: row.id })) {
      logger.info(`[stripe-webhook] Monthly autopay PI ${piId} canceled, but ${month} is already collected — no office alert`);
      return;
    }
  }

  // The dues themselves, not the attempt's total: a card attempt's amount includes its card fee, and
  // any new charge adds its own. Legacy rows without base_amount_cents subtract the stored fee.
  const amount = (Number(row.base_amount_cents)
    || Math.round(parseFloat(row.amount) * 100) - (Number(row.surcharge_amount_cents) || 0)) / 100;
  const monthLabel = month
    ? new Date(`${month}-15T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })
    : '';
  const monthWords = monthLabel || 'that month';
  const dollars = Number.isFinite(amount)
    ? `$${amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    : '';
  const duesPayment = [monthLabel, dollars, 'dues payment'].filter(Boolean).join(' ');
  const customer = await db('customers').where({ id: customerId }).first('first_name', 'last_name');
  const { raiseAdminAlert } = require('../services/admin-alert-compose');
  const { fullName, fitAction } = require('../services/admin-alert-names');
  const name = fullName(customer) || 'this customer';
  const alert = await raiseAdminAlert('billing', {
    area: 'Billing',
    action: fitAction('Billing', name, [
      (who) => `collect ${who}'s canceled dues`,
      (who) => `review ${who}'s canceled dues`,
    ]),
    why: `The ${duesPayment} ${copy.why}; the month is unpaid.`,
    severity: 'needs-you',
    // Customer 360 holds Charge now, the one office action that records the month as paid.
    link: `/admin/customers?customerId=${encodeURIComponent(customerId)}`,
    subject: { type: 'customer', id: customerId },
    // Nothing closes this alert automatically: a person marks it done once it is handled.
    doneWhen: 'collected_and_marked_done',
    who: 'person',
  }, {
    // A needs-you money item must ring: with GATE_ADMIN_BELL_POLICY on, billing is not
    // allowlisted, and bell: true is the sanctioned site-level opt-in (as autopay-sca-parked.js).
    bell: true,
    // Customer 360's Charge now bills monthly_rate for the month picked in its month list (this month
    // or the 2 before it), stamped billed_month, the stamp every dues-coverage reader (the cron,
    // monthlyDuesCollected at plan-visit completion) trusts. An invoice made by hand carries no
    // dues-month stamp (create() strips it), so a plan visit of that month completed later could mint
    // the month's dues again.
    detail: `${name}'s ${duesPayment} ${copy.what}, so it was not collected. Nothing else has paid ${monthWords}, and nothing will retry it on its own. To collect it, pick ${monthWords} in the month list beside Charge now on the customer's page: that charge records ${monthWords} as paid. An invoice made by hand does not mark ${monthWords} as paid (a plan visit in ${monthWords} completed later could bill it again), so check the customer's invoices before billing it another way. Marking this done only closes this alert: it records nothing on the account. No message was sent to the customer. Stripe PaymentIntent ${piId}, payment record ${row.id}.`,
    dedupeKey: `autopay-canceled:${customerId}:${piId}`,
    metadata: {
      customer_id: customerId,
      stripe_payment_intent_id: piId,
      payment_id: row.id,
      payment_status: row.status,
      billed_month: month,
      source: 'payment_intent.canceled',
    },
  });
  if (!alert) {
    // notifyAdmin swallows a failed insert and returns null. Throw so the webhook 500s and Stripe
    // redelivers BEFORE the canceled flip; returning would let the flip take the month out of every
    // recovery reader with no alert anywhere.
    throw new Error(`office alert for canceled monthly autopay PI ${piId} was not filed (customer ${customerId}, payment ${row.id})`);
  }
  const { logAutopay } = require('../services/autopay-log');
  await logAutopay(customerId, 'charge_canceled', {
    amountCents: Math.round(amount * 100),
    paymentId: row.id,
    details: { source: 'autopay_canceled', stripe_payment_intent_id: piId, billed_month: month, payment_status: row.status },
  }).catch(() => {});
  logger.warn(`[stripe-webhook] Monthly autopay PI ${piId} canceled (${row.status}) — ${monthWords} unpaid; office alerted, no retry armed`);
}

/**
 * payment_intent.canceled — Stale or admin-cancelled PI. Mark payment cancelled.
 */
async function handlePaymentIntentCanceled(paymentIntent) {
  const piId = paymentIntent.id;
  logger.info(`[stripe-webhook] PaymentIntent canceled: ${piId}`);
  if (paymentIntent.metadata?.waves_statement_id) {
    await handleStatementPaymentIntentEvent(paymentIntent, 'canceled');
    return;
  }

  // Deposit PIs have no payments row — mark the pending ledger row terminal
  // instead (which advances the retry generation so the next deposit
  // attempt mints a fresh PI rather than reusing this canceled secret).
  if (paymentIntent.metadata?.purpose === 'estimate_deposit') {
    const { handleDepositIntentCanceled } = require('../services/estimate-deposits');
    await handleDepositIntentCanceled(paymentIntent);
    return;
  }

  // Read BEFORE the flip (as the payment_failed path does): after it, a dues
  // charge canceled mid-processing or mid-retry looks like any other canceled row.
  const rowBeforeCancel = await db('payments')
    .where({ stripe_payment_intent_id: piId })
    .whereIn('status', ['processing', 'failed'])
    .first();
  await alertCanceledMonthlyAutopay(paymentIntent, rowBeforeCancel);

  // No .catch — a failed write must propagate so the event is retried.
  await db('payments')
    .where({ stripe_payment_intent_id: piId })
    .whereNotIn('status', ['paid', 'refunded', 'disputed'])
    // A failed row parked on card authentication (stripe.js stamps metadata.requires_action) is a
    // debt still OWED; billing-cron cancels its live intent on purpose, and flipping the row to
    // 'canceled' would drop it from the overdue balance (failed-payments.js counts only 'failed').
    .whereRaw("NOT (status = 'failed' AND COALESCE(metadata->>'requires_action', '') = 'true')")
    .update({ status: 'canceled' });

  // PI canceled AFTER entering processing (codex r20 P2, a rare but
  // supported Stripe transition): the processing handler already moved
  // the stamped invoice(s) to 'processing' — without a revert they stay
  // non-collectible forever (excluded from dunning, blocked from a
  // replacement payment). Applies to the single-invoice ACH lane as much
  // as the combined lane (both stamp invoices.stripe_payment_intent_id).
  // Mirror the failure path's revert: reopen each stamped 'processing'
  // invoice, clear the dead PI binding and the ACH-ack claim so a retry
  // re-acknowledges. No customer notification — nothing was collected.
  const canceledStamped = await db('invoices')
    .where({ stripe_payment_intent_id: piId, status: 'processing' });
  for (const stampedRow of canceledStamped) {
    // A saved-card (admin_card_on_file) PI holds an unresolved
    // stripe_invoice_charge_attempts claim and may have reserved account
    // credit — the generic reopen below would leave that claim fencing
    // every later collection (assertNoInvoiceChargeReconciliationPending)
    // and strand the credit. Same release as the failure path: the
    // resolver reopens + unbinds the invoice itself.
    const canceledSavedCardAttempt = await findMatchingSavedCardAttempt(db, stampedRow, paymentIntent);
    if (canceledSavedCardAttempt) {
      const { resolveFailedInvoiceSavedCardChargeAttempt } = require('../services/stripe');
      const attemptResolved = await resolveFailedInvoiceSavedCardChargeAttempt({
        attemptId: canceledSavedCardAttempt.id,
        invoiceId: stampedRow.id,
        customerId: stampedRow.customer_id,
        stripePaymentIntentId: piId,
        failureMessage: 'PaymentIntent canceled before settling',
      });
      if (attemptResolved) {
        logger.info(`[stripe-webhook] Released saved-card attempt ${canceledSavedCardAttempt.id} for canceled PI ${piId}`);
        continue;
      }
    }
    // PI ownership in the predicate: a replacement PI rebinding this invoice
    // between the read and this write must not have its binding cleared.
    await db('invoices')
      .where({ id: stampedRow.id, status: 'processing', stripe_payment_intent_id: piId })
      .update({
        status: nextInvoiceStatusAfterFailedPayment(stampedRow),
        paid_at: null,
        stripe_payment_intent_id: null,
        stripe_charge_id: null,
        ach_processing_notified_at: null,
        updated_at: db.fn.now(),
      });
  }
  if (canceledStamped.length) {
    logger.warn(`[stripe-webhook] canceled PI ${piId} — reopened ${canceledStamped.length} invoice(s) from 'processing'`);
  }

  if (require('../services/pay-combined').isCombinedPiMetadata(paymentIntent.metadata)) {
    // Any remaining collectible stamps (not yet 'processing') unbind too.
    await require('../services/pay-combined').clearPaymentIntentStamps(db, piId);
    // Provisional processing-stage residuals resolve with the cancellation
    // (codex r27 P2) — the parked cash never arrived.
    const resolvedProvisional = await db('stripe_orphan_charges')
      .where({ resolved: false, source: 'combined_pay_processing' })
      .where('stripe_payment_intent_id', 'like', `${piId}:%`)
      .update({
        resolved: true,
        resolved_at: new Date(),
        resolution_notes: 'Automatically resolved: the combined intent was canceled before settling — the provisional residual cash never arrived',
      });
    if (resolvedProvisional > 0) logger.info(`[stripe-webhook] canceled combined PI ${piId} — resolved ${resolvedProvisional} provisional residual(s)`);
  }
}

/**
 * Resolve the invoice a payments row collected against. payments has no
 * invoice_id column — the linkage lives in metadata JSON (invoice_id /
 * waves_invoice_id) and on invoices.stripe_payment_intent_id.
 */
async function findInvoiceForPayment(payment) {
  let meta = {};
  try {
    meta = payment.metadata
      ? (typeof payment.metadata === 'string' ? JSON.parse(payment.metadata) : payment.metadata)
      : {};
  } catch (e) { /* unparseable metadata — fall through to PI lookup */ }
  const metaInvoiceId = require('../services/payment-refund-facts').metadataInvoiceId(meta);
  if (metaInvoiceId) {
    const invoice = await db('invoices').where({ id: metaInvoiceId }).first();
    if (invoice) return invoice;
  }
  if (payment.stripe_payment_intent_id) {
    return db('invoices')
      .where({ stripe_payment_intent_id: payment.stripe_payment_intent_id })
      .first();
  }
  return null;
}

// B05: a pay-page / saved-card CARD settle rewrites invoices.total to the cash
// charged plus applied credit (confirmInvoicePayment, chargeInvoiceWithSavedCard,
// and the payment_intent.succeeded webhook), so a credit-card payment's
// processing surcharge sits in `total` as if it were principal. A chargeback
// returns the whole charge, surcharge included, and reopens the invoice — which
// then asks for the surcharge as principal and surcharges it again on the next
// card payment. The reopen takes the surcharge back out of `total`; a WON
// dispute puts it back with the paid invoice.
//   - REMOVE (created / lost reopen): with C = payments.amount + credit_applied
//     and S = payments.surcharge_amount_cents, the settle leaves total == C.
//     Subtract S only from total == C, never below what the invoice itself bills
//     (invoice-helpers' invoicePrincipalCents, the expression create() stores as
//     `total`: subtotal - discount + tax - deposit credit), nor below the credit
//     applied, nor to zero. At that moment the invoice is paid, so credit_applied
//     is still the settle-time credit.
//   - The figure is the payment row's recorded surcharge_amount_cents, never a
//     recomputed percentage. Rows with no surcharge (ACH, cash, legacy NULL)
//     and combined-balance rows (their invoices are never re-totalled) are
//     untouched.
//   - PUT BACK (won): account credit can be applied to the reopened invoice
//     (customer-credit.js raises credit_applied without touching total), so the
//     reopened total cannot be re-derived from the current invoice. The remove
//     therefore records the exact pair it moved — {from_cents, to_cents} — on
//     the payment row, and the won restore sets total back to from_cents only
//     while total is still exactly to_cents. Another total (an edit while
//     reopened) is left alone with a warning; a total already at from_cents
//     (replay) does nothing.
//   - Why this pair is race-free: it is written in the reopen transaction and
//     read in the won transaction, both holding the invoice lock and then the
//     payment-row lock, and every dispute writer of that row merges onto a
//     fresh read under that lock (markPaymentDisputed / the won and lost
//     final writes) — no handler writes payment metadata from a pre-lock
//     snapshot any more, which is what lost the earlier stamp. A disputed
//     payment row is terminal for the other writers of its metadata.
// Money lock discipline: every caller takes the invoice row FOR UPDATE, re-reads
// it and re-checks that the disputed payment still owns it BEFORE any write to
// it, and hands that locked row in. Nothing after the invoice lock at the three
// sites touches `customers`, so none waits on a customer lock while holding it.
const SURCHARGE_REMOVAL_META_KEY = 'surcharge_removal';

function parsePaymentMeta(row) {
  try {
    return row?.metadata ? (typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata) : {};
  } catch { return {}; }
}

// The dispute's final outcome (won / lost / warning_closed) already stamped on
// the payment row for THIS dispute — a created event arriving after it is a late
// replay and must not flip the row or reopen the invoice.
function disputeFinalFor(meta, dispute) {
  return !!meta.dispute_final && meta.dispute_id === dispute.id;
}

// Flip the disputed payment's row under its own lock, re-reading the CURRENT
// metadata (never a stale snapshot) so another handler's stamps survive, and
// refusing when a closure already finalized this dispute. Callers that also
// touch the invoice hold the invoice lock first (invoice -> payment).
async function markPaymentDisputed(trx, { payment, dispute, reason, extraMeta = null }) {
  const fresh = await trx('payments').where({ id: payment.id }).forUpdate().first();
  const meta = parsePaymentMeta(fresh);
  if (disputeFinalFor(meta, dispute)) return false;
  await trx('payments').where({ id: payment.id }).update({
    status: 'disputed',
    updated_at: new Date(), // dates the revocation (parentChangedAtSql — Codex #4971 r11)
    failure_reason: `Dispute: ${reason}`,
    ...(extraMeta ? { metadata: JSON.stringify({ ...meta, ...extraMeta }) } : {}),
  });
  return true;
}

// The invoice a dispute CLOSURE acts on, found so a concurrent dispute.created
// cannot hide it: created clears the invoice's PI and writes dispute_invoice_id
// in ONE transaction, so looking up by PI first and the (freshly re-read)
// payment metadata second always hits one of the two.
async function findInvoiceForDisputeClosure(payment) {
  if (payment.stripe_payment_intent_id) {
    const byPi = await db('invoices').where({ stripe_payment_intent_id: payment.stripe_payment_intent_id }).first();
    if (byPi) return byPi;
  }
  const fresh = await db('payments').where({ id: payment.id }).first();
  return findInvoiceForPayment(fresh || payment);
}

// A locked invoice row the disputed payment (still) settles: status paid /
// processing under exactly the disputed PI. Anything else — a replacement
// payment now owns it, or it left the settled shape — means do not reopen.
function lockedInvoiceStillBacksDispute(invoice, disputedPi) {
  return !!invoice && !!disputedPi && ['paid', 'processing'].includes(invoice.status)
    && !!invoice.stripe_payment_intent_id && String(invoice.stripe_payment_intent_id) === disputedPi;
}

// A locked invoice row a WON dispute may restore: reopened (never terminal) and
// either unbound (the reopen cleared the PI) or still bound to the disputed PI.
function lockedInvoiceOwedToWonDispute(invoice, disputedPi) {
  if (!invoice || invoice.status === 'paid' || INVOICE_TERMINAL_PAYMENT_STATUSES.includes(invoice.status)) return false;
  const pi = invoice.stripe_payment_intent_id ? String(invoice.stripe_payment_intent_id) : null;
  return !pi || (!!disputedPi && pi === disputedPi);
}

// Money the office received by hand on an invoice: part payments still standing in the ledger (not undone). A card settlement folds it
// into the paid flip and zeroes amount_paid; a reversal of that settlement (a dispute reopen) gives it back, or the customer would be
// asked again for money already received (partial payments, owner 2026-10-29).
const HAND_PARTS_PAID_WHERE = "metadata->>'invoice_id' = CAST(? AS text) AND metadata->>'partial_payment' = 'true' AND status = 'paid'";
function handPartsPaidSql(trx, invoiceId) {
  return trx.raw(`(SELECT COALESCE(SUM(amount), 0) FROM payments WHERE ${HAND_PARTS_PAID_WHERE})`, [invoiceId]);
}
async function handPartsPaidCents(trx, invoiceId) {
  const result = await trx.raw(`SELECT COALESCE(SUM(ROUND(amount * 100)), 0) AS cents FROM payments WHERE ${HAND_PARTS_PAID_WHERE}`, [invoiceId]);
  return Number(result?.rows?.[0]?.cents) || 0;
}

// A full card refund (from the Stripe dashboard; the portal refuses one) on an invoice paid partly by hand: the invoice reads refunded,
// but the hand part stays recorded as received. The office decides whether to return it too or bill again. Nothing goes to the customer.
async function alertMixedRefund({ invoiceId, handCents }, { chargeId, refundId }) {
  try {
    const inv = await db('invoices').where({ id: invoiceId }).first('invoice_number');
    const label = inv?.invoice_number ? `Invoice ${inv.invoice_number}` : 'An invoice';
    const dollars = `$${(handCents / 100).toFixed(2)}`;
    const { raiseAdminAlert } = require('../services/admin-alert-compose');
    await raiseAdminAlert('billing', {
      area: 'Billing',
      action: 'Check a refund on an invoice paid partly by hand',
      why: `${label} was refunded by card in Stripe, but ${dollars} paid by hand is still on record.`,
      severity: 'needs-you',
      link: `/admin/invoices?invoice=${encodeURIComponent(invoiceId)}`,
      subject: { type: 'invoice', id: invoiceId },
      // Nothing closes this automatically: a person returns the money or bills again, then marks it done.
      doneWhen: 'refund_checked_and_marked_done',
      who: 'person',
    }, {
      bell: true,
      detail: `The card payment on ${label.toLowerCase().startsWith('an ') ? 'this invoice' : label} was fully refunded in Stripe, so the invoice now reads refunded. ${dollars} was paid by hand on it earlier and is still recorded as received. Return that money too, or bill the customer again, then mark this done. Nothing was sent to the customer. Stripe charge ${chargeId}${refundId ? `, refund ${refundId}` : ''}.`,
      dedupeKey: `mixed-refund:${invoiceId}:${refundId || chargeId}`,
    });
  } catch (err) {
    logger.error(`[stripe-webhook] mixed refund alert failed for invoice ${invoiceId}: ${err.message}`);
  }
}

// Post-commit dispatch for combined-charge refund alerts. Runs AFTER the
// payment/orphan-charge transaction commits so a bell failure never rolls back
// money locks or refund fences. Does NOT swallow failures: returning null or
// throwing bubbles HTTP 500 to Stripe so the idempotent webhook retries the
// deduped alert from the durable record.
async function emitCombinedRefundAlerts(alerts) {
  if (!alerts.length) return;
  const { raiseAdminAlert } = require('../services/admin-alert-compose');
  for (const { spec, opts } of alerts) {
    const res = await raiseAdminAlert('billing', spec, opts);
    if (!res) {
      throw new Error(`[stripe-webhook] combined refund alert failed to persist (${opts.dedupeKey})`);
    }
  }
}

function combinedRefundAlertLink({ customerId = null, anchorInvoiceId = null } = {}) {
  if (anchorInvoiceId) return `/admin/invoices?invoice=${encodeURIComponent(anchorInvoiceId)}`;
  if (customerId) return `/admin/customers?customerId=${encodeURIComponent(customerId)}`;
  return '/admin/invoices';
}

function piMetaCustomerId(meta) {
  return meta?.waves_customer_id || null;
}

function preSettlementRowCustomerId(row) {
  if (!row) return null;
  if (row.customer_id) return row.customer_id;
  const meta = typeof row.metadata === 'string'
    ? (() => { try { return JSON.parse(row.metadata); } catch { return {}; } })()
    : (row.metadata || {});
  return meta.combined_customer_id || null;
}

function buildPreSettlementPartialRefundAlert({
  chargeId, paymentIntentId, anchorInvoiceId = null, customerId = null, refundId, refundAmountDollars, cumulativeFullPreSettle,
}) {
  return {
    spec: {
      area: 'Billing',
      action: cumulativeFullPreSettle
        ? 'reconcile an unsettled combined charge refund'
        : 'reconcile a pre-settlement partial refund',
      why: cumulativeFullPreSettle
        ? `$${Number(refundAmountDollars).toFixed(2)} completed a multi-partial refund on an unsettled combined charge and was parked.`
        : `A $${Number(refundAmountDollars).toFixed(2)} partial refund hit an unsettled multi-invoice charge and was parked for review.`,
      severity: 'needs-you',
      link: combinedRefundAlertLink({ anchorInvoiceId, customerId }),
      subject: anchorInvoiceId ? { type: 'invoice', id: String(anchorInvoiceId) } : { type: 'check', id: `combined-refund:${chargeId}` },
      doneWhen: 'refund_reconciled',
      who: 'person',
    },
    opts: {
      bell: true,
      refreshOnDedupe: true,
      dedupeKey: `combined-refund:${chargeId}:${refundId || 'unknown'}`,
      detail: `Charge ${chargeId} backs multiple invoices (not yet settled); ${cumulativeFullPreSettle ? `it is now fully refunded across multiple partial refunds (final partial ${refundId || 'unknown'} of $${refundAmountDollars}) — every constituent is parked` : `partial refund ${refundId || 'unknown'} of $${refundAmountDollars} cannot be auto-attributed`}. Open Invoices to reconcile.`,
      metadata: {
        stripe_charge_id: chargeId,
        stripe_payment_intent_id: paymentIntentId,
        stripe_refund_id: refundId || null,
        amount: refundAmountDollars,
        ...(anchorInvoiceId ? { invoice_id: anchorInvoiceId } : {}),
        ...(customerId ? { customer_id: customerId } : {}),
      },
    },
  };
}

function buildPreSettlementFullRefundAlert({
  chargeId, paymentIntentId, anchorInvoiceId = null, customerId = null, refundId, refundAmountDollars,
}) {
  return {
    spec: {
      area: 'Billing',
      action: 'review a pre-settlement combined refund',
      why: `A $${Number(refundAmountDollars).toFixed(2)} combined payment was refunded before settlement, so settlement was fenced.`,
      severity: 'needs-you',
      link: combinedRefundAlertLink({ anchorInvoiceId, customerId }),
      subject: anchorInvoiceId ? { type: 'invoice', id: String(anchorInvoiceId) } : { type: 'check', id: `combined-refund:${chargeId}` },
      doneWhen: 'refund_reviewed',
      who: 'person',
    },
    opts: {
      bell: true,
      refreshOnDedupe: true,
      dedupeKey: `combined-refund:${chargeId}:${refundId || 'unknown'}`,
      detail: `Charge ${chargeId} (combined PI ${paymentIntentId}) was fully refunded for $${refundAmountDollars} before settlement — settlement is fenced; no invoice was marked paid. Open Invoices to review.`,
      metadata: {
        stripe_charge_id: chargeId,
        stripe_payment_intent_id: paymentIntentId,
        stripe_refund_id: refundId || null,
        amount: refundAmountDollars,
        ...(anchorInvoiceId ? { invoice_id: anchorInvoiceId } : {}),
        ...(customerId ? { customer_id: customerId } : {}),
      },
    },
  };
}

// The facts the remove compares the locked invoice against, or null when this
// payment carries no card surcharge in an invoice total.
async function cardSurchargeShape(trx, invoice, payment) {
  if (!invoice?.id || !payment?.id) return null;
  const paymentRow = await trx('payments').where({ id: payment.id }).forUpdate().first();
  const surchargeCents = Math.max(0, Math.round(Number(paymentRow?.surcharge_amount_cents) || 0));
  if (!paymentRow || surchargeCents <= 0 || parsePaymentMeta(paymentRow).combined_payment) return null;
  return {
    paymentRow,
    surchargeCents,
    totalCents: Math.round((Number(invoice.total) || 0) * 100),
    creditCents: Math.round((Number(invoice.credit_applied) || 0) * 100),
    settledTotalCents: Math.round((Number(paymentRow.amount) || 0) * 100)
      + Math.round((Number(invoice.credit_applied) || 0) * 100)
      + await handPartsPaidCents(trx, invoice.id),
  };
}

async function setInvoiceTotalCents(trx, invoiceId, cents) {
  await trx('invoices').where({ id: invoiceId }).update({ total: cents / 100, updated_at: trx.fn.now() });
}

// `invoice` = the row the caller locked FOR UPDATE and re-checked before its
// reopen write (its total is still the settled one: the reopen never touches
// it). The caller already holds the payment-row lock.
async function removeCardSurchargeFromReopenedInvoice(trx, { invoice, payment }) {
  const shape = await cardSurchargeShape(trx, invoice, payment);
  // Not the settle's own rewrite (never inflated, or already removed).
  if (!shape || shape.totalCents !== shape.settledTotalCents) return false;
  const restoredCents = shape.totalCents - shape.surchargeCents;
  // Never below what the invoice itself bills (invoicePrincipalCents mirrors
  // create(), deposit credit included), nor below the credit already applied
  // (amount due would go negative).
  if (restoredCents <= 0 || restoredCents < shape.creditCents
    || (invoice.subtotal != null && restoredCents < invoicePrincipalCents(invoice))) {
    logger.warn(`[stripe-webhook] invoice ${invoice.id}: surcharge ${shape.surchargeCents}c not removed on reopen — restored total ${restoredCents}c would fall below its line items / applied credit`);
    return false;
  }
  await setInvoiceTotalCents(trx, invoice.id, restoredCents);
  await trx('payments').where({ id: payment.id }).update({
    metadata: JSON.stringify({
      ...parsePaymentMeta(shape.paymentRow),
      [SURCHARGE_REMOVAL_META_KEY]: { from_cents: shape.totalCents, to_cents: restoredCents },
    }),
  });
  logger.info(`[stripe-webhook] invoice ${invoice.id}: removed ${shape.surchargeCents}c card surcharge from total on reopen (${shape.totalCents}c -> ${restoredCents}c)`);
  return true;
}

// Dispute WON: the original card payment stands again, so the invoice goes
// back to the paid state that payment left it in — the exact total the remove
// started from — and only while the total is still exactly what the remove
// left. `invoice` = the locked row that passed lockedInvoiceOwedToWonDispute,
// in the transaction that flips it to paid; the payment-row lock is held (the
// caller just wrote the final outcome under it). No floor: it only restores
// what the settle wrote. Credit applied during the reopen does not matter: it
// never touches total, and the pair carries no credit.
async function reinstateCardSurchargeOnWonInvoice(trx, { invoice, payment }) {
  if (!invoice?.id || !payment?.id) return false;
  const paymentRow = await trx('payments').where({ id: payment.id }).forUpdate().first();
  const meta = parsePaymentMeta(paymentRow);
  const removal = meta[SURCHARGE_REMOVAL_META_KEY];
  const fromCents = Math.round(Number(removal?.from_cents));
  const toCents = Math.round(Number(removal?.to_cents));
  if (!removal || !Number.isFinite(fromCents) || !Number.isFinite(toCents)) return false; // never removed
  const totalCents = Math.round((Number(invoice.total) || 0) * 100);
  const { [SURCHARGE_REMOVAL_META_KEY]: _done, ...rest } = meta;
  if (totalCents === toCents) {
    await setInvoiceTotalCents(trx, invoice.id, fromCents);
    await trx('payments').where({ id: payment.id }).update({ metadata: JSON.stringify(rest) });
    logger.info(`[stripe-webhook] invoice ${invoice.id}: dispute won — card surcharge back in total (${totalCents}c -> ${fromCents}c)`);
    return true;
  }
  if (totalCents === fromCents) {
    await trx('payments').where({ id: payment.id }).update({ metadata: JSON.stringify(rest) }); // already put back
    return false;
  }
  logger.warn(`[stripe-webhook] invoice ${invoice.id}: dispute won but total ${totalCents}c is neither the reopened ${toCents}c nor the settled ${fromCents}c (edited while reopened) — card surcharge left as is`);
  return false;
}

/**
 * charge.dispute.created — ACH return or chargeback. ~60 days to respond.
 * Flip invoice back to overdue, log dispute, alert admin.
 */
// Statement chargeback (P3): a statement settlement's `payments` row is keyed by
// statement_id (no invoice_id), so the invoice-keyed dispute path no-ops and would
// leave payer_statements + every child invoice silently `paid` after a clawback.
// Reverse the cascade so AR/dunning see it owed again; restore on a won dispute.
// Both idempotent + run under the statement row lock.
async function reverseStatementCascadeForDispute(statementId, disputedPi, reason, { database = db } = {}) {
  const run = async (trx) => {
    // Chokepoint B (Codex #4971 r4 P1): the gate before the statement money
    // lock — reopening the children revokes a termite parent's paid
    // evidence when one of them is its prepay invoice. Every caller runs
    // this as its transaction's first step (or inside withStatementMoneyLock,
    // which already holds the same keys — a re-grant).
    await require('../services/annual-prepay-renewals').acquireTermiteGateForStatement(trx, statementId);
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', ['payer.statement.money', String(statementId)]);
    const stmt = await trx('payer_statements').where({ id: statementId }).forUpdate().first();
    if (!stmt) return;
    const piMatches = String(stmt.stripe_payment_intent_id || '') === String(disputedPi || '');
    const now = new Date();

    if (stmt.status === 'paid') {
      // Only reverse if the statement is STILL settled by the DISPUTED PI. Normal
      // flow: dispute.created on PI A reopens it, AP re-pays with PI B (or
      // offline), then a late closed(lost) for PI A lands — that replacement
      // settlement must NOT be undone (mirrors the invoice dispute guard).
      if (disputedPi && !piMatches) {
        logger.warn(`[stripe-webhook] statement S-${statementId} no longer settled by disputed PI ${disputedPi} (active ${stmt.stripe_payment_intent_id || 'none'}) — not reversing`);
        return;
      }
      const { priorPayableStatus } = require('../services/payer-statement-settle');
      await trx('payer_statements').where({ id: statementId })
        .update({
          status: priorPayableStatus(stmt),
          paid_at: null,
          // Clear the settled PI/charge: /setup + reconcile treat a lingering
          // succeeded PI as the active payment and 409, so the reopened AR could
          // never be re-collected. The disputed `payments` row keeps the PI/charge
          // for the audit trail.
          stripe_payment_intent_id: null,
          stripe_charge_id: null,
          updated_at: now,
        });
      // Reopen the children the cascade settled (paid → draft = accrued again).
      await trx('invoices').where({ payer_statement_id: statementId }).where('status', 'paid')
        .update({ status: 'draft', paid_at: null, updated_at: now });
      logger.warn(`[stripe-webhook] statement S-${statementId} chargeback (${reason}) — reverted to owed; child invoices reopened`);
    } else if (disputedPi && piMatches) {
      // NOT yet settled, but the disputed PI is the statement's active PI — the
      // dispute raced ahead of payment_intent.succeeded. Clear the active PI so
      // the racing/late succeeded fails the active-PI binding and never settles
      // the clawed-back charge. ALSO reset a `processing` ACH statement back to
      // its prior payable status — a disputed in-flight payment is no longer
      // collecting, and leaving it `processing` with no PI would strand it (setup
      // / reconcile / the later failed|canceled revert would all refuse).
      const patch = { stripe_payment_intent_id: null, stripe_charge_id: null, updated_at: now };
      if (stmt.status === 'processing') {
        const { priorPayableStatus } = require('../services/payer-statement-settle');
        patch.status = priorPayableStatus(stmt);
      }
      await trx('payer_statements').where({ id: statementId }).update(patch);
      logger.warn(`[stripe-webhook] statement S-${statementId} dispute (${reason}) BEFORE settlement — ${patch.status ? `reset ${stmt.status}→${patch.status}, ` : ''}cleared active PI ${disputedPi} to block settle`);
    }
  };
  // Run in the caller's txn when given (so reversal + the durable disputed
  // payments-row upsert commit atomically); else open our own.
  return database === db ? db.transaction(run) : run(database);
}

async function restoreStatementCascadeForDispute(statementId, disputedPi) {
  await db.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', ['payer.statement.money', String(statementId)]);
    const stmt = await trx('payer_statements').where({ id: statementId }).forUpdate().first();
    // Skip if already paid (re-collected after the reversal) or void.
    if (!stmt || stmt.status === 'paid' || stmt.status === 'void') return;
    // Skip if AP started a REPLACEMENT after dispute.created reopened it: an
    // in-flight payment (`processing`) or a different active PI must not be
    // overwritten by restoring the won-dispute PI — that would double-collect or
    // strand the replacement. Leave it for manual review.
    if (stmt.status === 'processing'
      || (stmt.stripe_payment_intent_id && String(stmt.stripe_payment_intent_id) !== String(disputedPi))) {
      logger.warn(`[stripe-webhook] statement S-${statementId} dispute won, but a replacement payment exists (status ${stmt.status}, PI ${stmt.stripe_payment_intent_id || 'none'}) — not auto-restoring`);
      return;
    }
    const now = new Date();
    await trx('payer_statements').where({ id: statementId })
      .update({ status: 'paid', paid_at: now, stripe_payment_intent_id: disputedPi || stmt.stripe_payment_intent_id || null, updated_at: now });
    const restoredIds = await trx('invoices').where({ payer_statement_id: statementId }).whereNotIn('status', ['void', 'paid'])
      .update({ status: 'paid', paid_at: now, updated_at: now })
      .returning('id');
    // Dispute-won restore is a settlement too — complete any active payment
    // plan on the restored invoices in the SAME trx (codex r8 P1; payer
    // invoices refuse plan creation, so this is a defensive no-op today).
    for (const restored of restoredIds || []) {
      await require('../services/payment-plans').completeActivePlansForInvoice(restored.id || restored, trx);
    }
  });
  logger.info(`[stripe-webhook] statement S-${statementId} dispute won — cascade restored to paid`);
}

// Codex #4971 r11 P1 (chokepoint B): a dispute's ledger flip and its
// invoice / term updates run in SEPARATE transactions (phase one stamps
// payments 'disputed' under the per-PI lock; the reopen and the term
// suspension commit later). A termite renewal charge that took the renewal
// gate between them read a parent invoice still marked paid. The whole
// created / closed handling holds the renewal gates for every termite term
// the disputed money touches — a SESSION lock (withTermiteGateForCharge, as
// StripeService.refund holds it across its provider call) taken before the
// first ledger write, re-entered (skipped) by the reopen transactions' own
// acquireTermiteGateAtEntry. No termite term involved = no lock at all.
function withDisputeRenewalGate(dispute, fn) {
  return require('../services/annual-prepay-renewals').withTermiteGateForCharge(
    { chargeId: dispute?.charge || null, paymentIntentId: dispute?.payment_intent || null },
    fn,
  );
}

async function handleDisputeCreated(dispute) {
  const chargeId = dispute.charge;
  const reason = dispute.reason || 'unknown';
  const amount = (dispute.amount / 100).toFixed(2);
  logger.warn(`[stripe-webhook] Dispute created: ${dispute.id} on charge ${chargeId} — $${amount} (${reason})`);

  // Deposit PIs have no payments row — flip the deposit ledger (disputed
  // money can never satisfy acceptance) and skip the payments path.
  const { handleDepositChargeReversed } = require('../services/estimate-deposits');
  const depositReversal = await handleDepositChargeReversed(dispute.payment_intent, 'dispute.created');
  if (depositReversal.handled) return;

  // Appointment-card fee PI disputed BEFORE settlement (Codex #3153 r18
  // P1): the succeeded event may still be in flight — with no payments row
  // this handler would acknowledge into thin air while settlement later
  // books paid revenue for clawed-back money. Under the SAME advisory lock
  // settlement uses: re-check for the row (it may have landed in the
  // window — the normal path below then stamps it) and otherwise persist a
  // durable 'disputed' marker settlement's in-lock check respects. The fee
  // lane is identified LOCALLY by no_show_payment_intent_id.
  if (dispute.payment_intent) {
    // Lane identified from TRUSTED Stripe PI metadata (Codex #3153 r19
    // P1): the local no_show_payment_intent_id pointer is stamped
    // post-charge and can lag a fast dispute; a lookup failure here must
    // RETRY the event (throw), never read as "not the fee lane".
    const StripeService = require('../services/stripe');
    const disputedPi = await StripeService.retrievePaymentIntent(dispute.payment_intent);
    if (disputedPi?.metadata?.purpose === 'appointment_card_no_show_fee') {
      const feeReq = { customer_id: disputedPi.metadata?.waves_customer_id || null };
      // ONE locked transaction that branches on the row's presence UNDER
      // the lock (Codex #3153 r24 P1): settlement can insert the fee row
      // while we wait for the lock, and a pre-lock presence check would
      // send that row down the generic dispute path outside the fee lock —
      // where a racing won closure's dispute_final stamp could be erased
      // and its restored invoice re-opened. Existing-row handling keeps the
      // final-state re-read (r22 P1) and the invoice reopen semantics
      // (r23 P1); the missing-row branch writes the durable pre-settlement
      // marker. Fee PIs are fully handled here (return).
      const feeOutcome = await db.transaction(async (trx) => {
        await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`appointment_card_no_show_fee:${dispute.payment_intent}`]);
        const rowInLock = await trx('payments').where({ stripe_payment_intent_id: dispute.payment_intent }).first();
        if (!rowInLock) {
          await trx('payments').insert({
            customer_id: feeReq.customer_id || null,
            processor: 'stripe',
            payment_date: etDateString(),
            amount: (Number(dispute.amount) || 0) / 100,
            status: 'disputed',
            stripe_payment_intent_id: dispute.payment_intent,
            stripe_charge_id: chargeId,
            metadata: JSON.stringify({
              purpose: 'appointment_card_no_show_fee',
              pre_settlement_dispute: true,
              dispute_id: dispute.id,
            }),
          });
          return 'pre_settlement';
        }
        let meta = {};
        try {
          meta = rowInLock.metadata ? (typeof rowInLock.metadata === 'string' ? JSON.parse(rowInLock.metadata) : rowInLock.metadata) : {};
        } catch { meta = {}; }
        if (meta.dispute_final && meta.dispute_id === dispute.id) {
          logger.warn(`[stripe-webhook] fee dispute ${dispute.id} already closed (${meta.dispute_final}) — created event is a late replay, skipping`);
          return 'settled';
        }
        // Invoice binding captured BEFORE the reopen clears the PI (Codex
        // #3153 r23 P1) — dispute-closed(won) must still find it.
        const feeInvoice = await trx('invoices').where({ stripe_payment_intent_id: dispute.payment_intent }).first('id', 'status');
        await trx('payments').where({ id: rowInLock.id }).update({
          status: 'disputed',
          updated_at: new Date(), // dates the revocation (parentChangedAtSql — Codex #4971 r11)
          failure_reason: `Dispute: ${reason}`,
          metadata: JSON.stringify({
            ...meta,
            dispute_id: dispute.id,
            ...(feeInvoice?.id ? { dispute_invoice_id: feeInvoice.id } : {}),
          }),
        });
        // Reopen the fee invoice like the generic dispute path (r23 P1):
        // clear paid_at (reminders/alerts must not read it as paid) and
        // the PI/charge binding (a replacement payment must be mintable).
        if (feeInvoice && ['paid', 'processing'].includes(String(feeInvoice.status || '').toLowerCase())) {
          await trx('invoices').where({ id: feeInvoice.id }).update({
            status: 'overdue',
            paid_at: null,
            amount_paid: handPartsPaidSql(trx, feeInvoice.id),
            stripe_payment_intent_id: null,
            stripe_charge_id: null,
            updated_at: trx.fn.now(),
          });
        }
        return 'settled';
      });
      if (feeOutcome === 'pre_settlement') {
        logger.warn(`[stripe-webhook] appointment fee PI ${dispute.payment_intent} disputed before settlement — durable dispute marker written`);
      }
      // The standard dispute notification still fires (Codex #3153 r19
      // P1): the early return must not reduce a live dispute to a log
      // line — the office needs to submit evidence in time.
      try {
        await NotificationService.notifyAdmin(
          'dispute',
          `Dispute created: $${amount}`,
          `Dispute ${dispute.id} on charge ${chargeId} (${reason}) — a ${feeOutcome === 'pre_settlement' ? 'no-show fee was disputed before settlement' : 'settled no-show fee was disputed'}. Respond with evidence in the Stripe dashboard.`,
          { icon: '⚠️', link: '/admin/invoices', bannerKind: 'dispute_opened' },
        );
      } catch { /* non-critical */ }
      return;
    }
  }

  // Statement disputes key on the PI, NOT the payments row: that row isn't created
  // until payment_intent.succeeded settles, and Stripe does not guarantee webhook
  // ordering. Resolve by PI so a dispute that races/precedes settlement still
  // reverses a settled cascade OR clears the active PI to block the later settle
  // of clawed-back money.
  if (dispute.payment_intent) {
    const disputedStmt = await db('payer_statements').where({ stripe_payment_intent_id: dispute.payment_intent }).first();
    if (disputedStmt) {
      // Late/retried created replay: if this dispute already CLOSED won (the
      // payments row carries dispute_final for it), the won-close restored the
      // active PI — reversing now would clear the PI + reopen children + undo
      // reinstated funds. Honor the recorded final outcome and skip. (Statement-
      // scoped; invoice disputes keep their own guard below.)
      const priorRow = await db('payments').where({ stripe_charge_id: chargeId }).first();
      let priorMeta = {};
      try { priorMeta = priorRow?.metadata ? (typeof priorRow.metadata === 'string' ? JSON.parse(priorRow.metadata) : priorRow.metadata) : {}; } catch (e) { /* legacy */ }
      if (priorMeta.dispute_final && priorMeta.dispute_id === dispute.id) {
        logger.warn(`[stripe-webhook] statement S-${disputedStmt.id} dispute ${dispute.id} already closed (${priorMeta.dispute_final}) — late created replay, skipping reversal`);
        return;
      }
      // ATOMIC: reverse/clear the statement AND upsert the durable disputed
      // payments row in ONE transaction. If the row write fails, the PI-clear
      // rolls back too, so the Stripe retry's PI lookup still finds the statement
      // (otherwise the event could be marked processed with the PI link gone and
      // no durable row for dispute.closed(won) to restore from).
      await db.transaction(async (trx) => {
        await reverseStatementCascadeForDispute(disputedStmt.id, dispute.payment_intent, `dispute.created (${reason})`, { database: trx });
        const existingRow = await trx('payments').where({ stripe_charge_id: chargeId }).first('id');
        if (existingRow) {
          await trx('payments').where({ id: existingRow.id }).update({ status: 'disputed', failure_reason: `Dispute: ${reason}`, updated_at: new Date() });
        } else {
          await trx('payments').insert({
            customer_id: null,
            payer_id: disputedStmt.payer_id,
            statement_id: disputedStmt.id,
            processor: 'stripe',
            stripe_payment_intent_id: dispute.payment_intent,
            stripe_charge_id: chargeId,
            payment_date: etDateString(),
            amount: Number(amount),
            status: 'disputed',
            failure_reason: `Dispute: ${reason}`,
            description: `Payer statement S-${disputedStmt.id} disputed charge (pre-settlement)`,
            metadata: JSON.stringify({ statement_id: disputedStmt.id, payer_id: disputedStmt.payer_id, source: 'statement_dispute' }),
          });
        }
      });
      try {
        await NotificationService.notifyAdmin(
          'dispute',
          `Statement dispute opened: $${amount}`,
          `Statement S-${disputedStmt.id} chargeback (${reason}). PI ${dispute.payment_intent}. Charge ${chargeId}.`,
          { icon: '⚠️', link: '/admin/payers', bannerKind: 'dispute_opened' },
        );
      } catch (err) { logger.error(`[stripe-webhook] Statement dispute notification failed: ${err.message}`); }
      return;
    }
  }

  // Combined full-balance charge (payIncludeBalance): ONE charge backs a
  // payments row PER allocated invoice — a chargeback claws back the whole
  // charge, so EVERY row flips disputed and EVERY invoice it settled
  // reopens. The generic single-row path below would revert only .first().
  {
    const combinedRows = await db('payments').where({ stripe_charge_id: chargeId });
    const parseMeta = (row) => {
      try { return row.metadata ? (typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata) : {}; } catch { return {}; }
    };
    if (combinedRows.length && combinedRows.some((r) => parseMeta(r).combined_payment)) {
      // PARTIAL dispute (codex r5 P1): Stripe can dispute part of a charge.
      // A charge-level partial cannot be attributed to a specific share
      // (same reasoning as the partial-refund branch) — reopening EVERY
      // invoice would make dunning chase the whole combined balance when
      // only dispute.amount was withdrawn. Park it for the operator and
      // touch nothing.
      // Canceled rows (neutralized pre-settlement markers) are excluded —
      // their amounts are zeroed, but the filter keeps the sum honest even
      // against legacy rows (codex r8 P1).
      let combinedFullCents = combinedRows
        .filter((r) => r.status !== 'canceled')
        .reduce((s, r) => s + Math.round(Number(r.amount || 0) * 100), 0);
      // The row sum UNDERCOUNTS when a share settled as a residual (no
      // payments row) — a partial dispute >= that reduced sum would then
      // misclassify as full-charge and wrongly reopen every recorded
      // invoice (codex r19 P1). The Stripe charge is the authority; fail
      // CLOSED on an unreadable charge (retry) rather than guess.
      {
        const disputeStripe = getStripe();
        // Fail CLOSED (codex r36 P2): the residual-reduced row sum must
        // never classify the dispute on its own.
        if (!disputeStripe) {
          throw new Error(`Dispute ${dispute.id}: charge ${chargeId} cannot be classified full-vs-partial (Stripe client unavailable); retry`);
        }
        {
          let liveCharge;
          try {
            liveCharge = await disputeStripe.charges.retrieve(chargeId);
          } catch (chargeErr) {
            throw new Error(`Dispute ${dispute.id}: charge ${chargeId} unreadable for full-vs-partial classification (${chargeErr.message}); retry`);
          }
          if (Number(liveCharge?.amount) > 0) combinedFullCents = Number(liveCharge.amount);
        }
      }
      if (Number(dispute.amount) < combinedFullCents) {
        logger.error(`[stripe-webhook] PARTIAL dispute ${dispute.id} ($${amount} of $${(combinedFullCents / 100).toFixed(2)}) on combined charge ${chargeId} — cannot attribute to a share; parked for operator`);
        await db('stripe_orphan_charges')
          .insert({
            // Keyed per DISPUTE (same reasoning as the per-refund partial
            // key): each partial dispute keeps its own reconciliation case.
            stripe_payment_intent_id: `${dispute.payment_intent || chargeId}:partial-dispute:${dispute.id}`,
            stripe_charge_id: chargeId,
            customer_id: combinedRows[0]?.customer_id || null,
            invoice_id: null,
            amount: Number(amount),
            source: 'combined_pay_webhook',
            original_db_error: `Partial dispute ${dispute.id} of $${amount} on a combined balance charge (${reason}) — attribute and reconcile manually`,
          })
          .onConflict('stripe_payment_intent_id')
          .ignore();
        try {
          await NotificationService.notifyAdmin(
            'dispute',
            `PARTIAL dispute on combined payment: $${amount}`,
            `Dispute ${dispute.id} withdrew $${amount} of a $${(combinedFullCents / 100).toFixed(2)} combined charge ${chargeId} (${reason}). Shares can't be auto-attributed — reconcile manually AND respond with evidence in the Stripe dashboard.`,
            { icon: '⚠️', link: '/admin/revenue', bannerKind: 'dispute_opened' },
          );
        } catch (err) { logger.error(`[stripe-webhook] Combined partial-dispute notification failed: ${err.message}`); }
        return;
      }
      // Row stamps run under the shared per-PI serialization lock with a
      // FRESH in-lock re-read (codex r12 P1): a concurrent closed(won) can
      // otherwise stamp dispute_final + restore a row while this loop holds
      // a stale metadata snapshot — overwriting the final stamp and
      // reopening an invoice the won charge backs. Which invoices to reopen
      // is decided in-lock too; the reopen transactions themselves run
      // after commit (they only fire for rows this handler stamped).
      const disputeLockKey = String(dispute.payment_intent
        || combinedRows.find((r) => r.stripe_payment_intent_id)?.stripe_payment_intent_id
        || chargeId);
      const reopenPlan = [];
      let disputeAlreadyFinalized = false;
      await db.transaction(async (lockTrx) => {
        await lockTrx.raw(
          'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
          ['stripe.pi.payment', disputeLockKey],
        );
        const freshRows = await lockTrx('payments').where({ stripe_charge_id: chargeId });
        // GLOBAL late-created suppression (codex r31 P1): if ANY row for
        // this charge — including a canceled/superseded closure marker —
        // records this dispute as FINAL, the closure already owns the
        // outcome. The per-row guard below misses the shape where a
        // won-before-created marker was neutralized and settlement then
        // added fresh rows carrying no dispute stamps; disputing those
        // would reopen invoices Stripe already restored, with no later
        // closure event to repair them.
        disputeAlreadyFinalized = freshRows.some((r) => {
          const m = parseMeta(r);
          return m.dispute_final && m.dispute_id === dispute.id;
        });
        if (disputeAlreadyFinalized) {
          logger.warn(`[stripe-webhook] dispute ${dispute.id} already finalized on charge ${chargeId} — late created event suppressed globally`);
          return;
        }
        for (const row of freshRows) {
          const meta = parseMeta(row);
          // A neutralized pre-settlement marker is superseded — never
          // resurrect it (codex r8 P1); the live per-invoice rows carry the
          // dispute state.
          if (row.status === 'canceled' && meta.superseded_reason) continue;
          // Same late-replay guard as the single path: a dispute already
          // CLOSED owns its row — never flip a won charge back to disputed.
          // The in-lock re-read makes this authoritative against a racing
          // closure.
          if (meta.dispute_final && meta.dispute_id === dispute.id) continue;
          await lockTrx('payments').where({ id: row.id }).update({
            status: 'disputed',
            updated_at: new Date(), // dates the revocation (parentChangedAtSql — Codex #4971 r11)
            failure_reason: `Dispute: ${reason}`,
            metadata: JSON.stringify({ ...meta, dispute_id: dispute.id, ...(meta.invoice_id ? { dispute_invoice_id: meta.invoice_id } : {}) }),
          });
          const rowInvoice = await findInvoiceForPayment(row);
          const invoicePi = rowInvoice?.stripe_payment_intent_id ? String(rowInvoice.stripe_payment_intent_id) : null;
          const disputedPiId = row.stripe_payment_intent_id ? String(row.stripe_payment_intent_id) : null;
          if (rowInvoice && ['paid', 'processing'].includes(rowInvoice.status)
            && invoicePi && disputedPiId && invoicePi === disputedPiId) {
            reopenPlan.push({ invoiceId: rowInvoice.id, rowId: row.id });
          }
        }
      });
      if (disputeAlreadyFinalized) return; // closure owns the outcome — no reopens, no notification
      const reopenedCombinedInvoiceIds = [];
      for (const { invoiceId: reopenInvoiceId, rowId: reopenRowId } of reopenPlan) {
        // Same lifecycle hook as the single-invoice reopen (codex r4 P1):
        // prepaid coverage must not ride on provisionally clawed-back
        // money — SUSPEND any live term this invoice paid for; the
        // closure branches re-activate (won) or cancel (lost) it.
        // ATOMIC with the reopen and UNCAUGHT (codex r5 P1): a rollback
        // fails the event and Stripe retries it, and the world only ever
        // sees suspended-term + reopened-invoice together. The row's
        // CURRENT dispute state is re-read in this transaction: a closure
        // that finalized between the lock release and this reopen owns the
        // outcome — a won restore must not be reopened behind its back.
        await db.transaction(async (trx) => {
          // Chokepoint B (Codex #4971 pre-push lock order): the renewal
          // parent-decision gate is this transaction's FIRST lock (no-op
          // without a termite term on the invoice).
          await require('../services/annual-prepay-renewals').acquireTermiteGateAtEntry(trx, { invoiceIds: [reopenInvoiceId] });
          const rowNow = await trx('payments').where({ id: reopenRowId }).first('status', 'metadata');
          let rowNowMeta = {};
          try { rowNowMeta = rowNow?.metadata ? (typeof rowNow.metadata === 'string' ? JSON.parse(rowNow.metadata) : rowNow.metadata) : {}; } catch { rowNowMeta = {}; }
          if (!rowNow || rowNow.status !== 'disputed'
            || (rowNowMeta.dispute_final && rowNowMeta.dispute_id === dispute.id)) {
            logger.warn(`[stripe-webhook] combined dispute ${dispute.id}: row ${reopenRowId} was finalized while the reopen was queued — closure owns invoice ${reopenInvoiceId}`);
            return;
          }
          await require('../services/annual-prepay-renewals')
            .suspendActiveTermsForDisputedInvoice(reopenInvoiceId, trx);
          await trx('invoices').where({ id: reopenInvoiceId }).update({
            status: 'overdue',
            paid_at: null,
            amount_paid: handPartsPaidSql(trx, reopenInvoiceId),
            stripe_payment_intent_id: null,
            stripe_charge_id: null,
            updated_at: trx.fn.now(),
          });
          reopenedCombinedInvoiceIds.push(reopenInvoiceId);
        });
      }
      await reconcileSetupFeeAlertsForInvoices(reopenedCombinedInvoiceIds);
      try {
        await NotificationService.notifyAdmin(
          'dispute',
          `Combined payment dispute: $${amount}`,
          `Dispute ${dispute.id} on a combined balance charge (${reason}) — ${combinedRows.length} invoices reopened. Respond with evidence in the Stripe dashboard.`,
          { icon: '⚠️', link: '/admin/invoices', bannerKind: 'dispute_opened' },
        );
      } catch (err) { logger.error(`[stripe-webhook] Combined dispute notification failed: ${err.message}`); }
      return;
    }
  }

  // Revert payment + invoice
  // These are critical ledger writes: no .catch — a failure must
  // propagate so the event is NOT marked processed and Stripe retries.
  const payment = await db('payments').where({ stripe_charge_id: chargeId }).first();

  // Combined PI disputed BEFORE settlement (codex r5 P1): no payments rows
  // exist yet, so the combined block above fell through — but the later
  // combined succeeded/processing settle would mark every allocated invoice
  // paid on money already clawed back. Persist a durable disputed marker on
  // the PI; settleCombinedPaymentIntent's disputed-row fence refuses to
  // settle while it stands (the succeeded handler records the orphan for
  // the operator), and dispute.closed(won) flips the marker to 'paid',
  // lifting the fence so a legitimate settle can proceed. Mirrors the
  // statement and appointment-fee pre-settlement mechanisms.
  if (!payment && dispute.payment_intent) {
    const preStripe = getStripe();
    // Fail CLOSED (codex r36 P1): a null client must not acknowledge a
    // pre-settlement dispute without fencing — the delayed succeeded
    // would settle a disputed charge.
    if (!preStripe) {
      throw new Error(`Dispute ${dispute.id} pre-settlement check cannot run (Stripe client unavailable); retry`);
    }
    {
      let disputedPi = null;
      try {
        disputedPi = await preStripe.paymentIntents.retrieve(dispute.payment_intent);
      } catch (piErr) {
        // Fail CLOSED: an unreadable PI could be a combined one — retry.
        throw new Error(`Dispute ${dispute.id} pre-settlement PI ${dispute.payment_intent} unreadable (${piErr.message}); retry`);
      }
      if (require('../services/pay-combined').isCombinedPiMetadata(disputedPi?.metadata)) {
        // PARTIAL pre-settlement dispute (codex r10 P1): a full-PI fence
        // would make settlement refuse EVERY share when Stripe withdrew
        // only dispute.amount — park it for reconciliation exactly like
        // the row-based partial branch.
        if (Number(dispute.amount) < Number(disputedPi.amount || 0)) {
          logger.error(`[stripe-webhook] PARTIAL dispute ${dispute.id} ($${amount}) on unsettled combined PI ${dispute.payment_intent} — parked for operator, no settlement fence`);
          await db('stripe_orphan_charges')
            .insert({
              stripe_payment_intent_id: `${dispute.payment_intent}:partial-dispute:${dispute.id}`,
              stripe_charge_id: chargeId,
              customer_id: null,
              invoice_id: null,
              amount: Number(amount),
              source: 'combined_pay_webhook',
              original_db_error: `Partial dispute ${dispute.id} of $${amount} on a combined balance charge BEFORE settlement (${reason}) — attribute and reconcile manually`,
            })
            .onConflict('stripe_payment_intent_id')
            .ignore();
          try {
            await NotificationService.notifyAdmin(
              'dispute',
              `PARTIAL dispute on unsettled combined payment: $${amount}`,
              `Dispute ${dispute.id} withdrew $${amount} of unsettled combined PI ${dispute.payment_intent} (${reason}). Reconcile manually AND respond with evidence in the Stripe dashboard.`,
              { icon: '⚠️', link: '/admin/revenue', bannerKind: 'dispute_opened' },
            );
          } catch (err) { logger.error(`[stripe-webhook] pre-settlement partial-dispute notification failed: ${err.message}`); }
          return;
        }
        // Marker insert serialized on the SETTLEMENT lock (codex r10 P1):
        // a concurrent combined settle (or the closed handler's marker)
        // must be strictly ordered with this fence — re-check for rows
        // under the lock and retry the event against them if any landed.
        await db.transaction(async (trx) => {
          await trx.raw(
            'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
            ['stripe.pi.payment', String(dispute.payment_intent)],
          );
          const rowInLock = await trx('payments').where({ stripe_charge_id: chargeId }).first('id');
          if (rowInLock) {
            throw new Error(`payments rows appeared for charge ${chargeId} while fencing dispute ${dispute.id} — retry the event against the rows`);
          }
          await trx('payments').insert({
            customer_id: null,
            processor: 'stripe',
            stripe_payment_intent_id: dispute.payment_intent,
            stripe_charge_id: chargeId,
            payment_date: etDateString(),
            amount: Number(amount),
            status: 'disputed',
            failure_reason: `Dispute: ${reason}`,
            description: 'Combined balance charge disputed before settlement (marker)',
            metadata: JSON.stringify({
              combined_payment: true,
              pre_settlement: true,
              dispute_id: dispute.id,
              combined_anchor_invoice_id: disputedPi.metadata?.waves_invoice_id || null,
              waves_customer_id: disputedPi.metadata?.waves_customer_id || null,
            }),
          });
        });
        try {
          await NotificationService.notifyAdmin(
            'dispute',
            `Combined payment disputed pre-settlement: $${amount}`,
            `Dispute ${dispute.id} on combined PI ${dispute.payment_intent} arrived before settlement (${reason}) — settlement is fenced. Respond with evidence in the Stripe dashboard.`,
            { icon: '⚠️', link: '/admin/invoices', bannerKind: 'dispute_opened' },
          );
        } catch (err) { logger.error(`[stripe-webhook] Combined pre-settlement dispute notification failed: ${err.message}`); }
        return;
      }
    }
  }

  let createdPaymentMeta = {};
  let disputedInvoiceId = null; // for the bell link below
  if (payment) {
    try {
      createdPaymentMeta = payment.metadata
        ? (typeof payment.metadata === 'string' ? JSON.parse(payment.metadata) : payment.metadata)
        : {};
    } catch (e) { /* unparseable legacy metadata */ }
    // Ordering guard: if dispute.closed for THIS dispute was already
    // processed (Stripe doesn't guarantee order — a retried created can
    // land after won/lost), the final state owns the row. Flipping a
    // won charge back to disputed/overdue would reopen collection for
    // money already reinstated.
    if (createdPaymentMeta.dispute_final && createdPaymentMeta.dispute_id === dispute.id) {
      logger.warn(`[stripe-webhook] Dispute ${dispute.id} already closed (${createdPaymentMeta.dispute_final}) — created event is a late replay, skipping ledger writes`);
    } else {
    // (Statement payments are handled by the PI-keyed block above and return early.)
    // payments has no invoice_id column — the linkage lives in the
    // metadata JSON and on invoices.stripe_payment_intent_id. 'overdue'
    // (not 'unpaid', which no open-invoice query matches) puts the
    // clawed-back invoice back into dunning and balance sums.
    // Reopen 'processing' as well as 'paid': an ACH return can arrive
    // while the invoice is still processing (or before the succeeded
    // event lands), and the disputed-PI guard in the succeeded handler
    // would otherwise leave it stuck there.
    const invoice = await findInvoiceForPayment(payment);
    disputedInvoiceId = invoice?.id || null;
    const invoicePi = invoice?.stripe_payment_intent_id ? String(invoice.stripe_payment_intent_id) : null;
    const disputedPi = payment.stripe_payment_intent_id ? String(payment.stripe_payment_intent_id) : null;
    let reopenedInvoice = false;
    // Only reopen when THIS disputed payment still settles the invoice —
    // if a different PI (or a cash/check reconcile with no PI) owns it,
    // the money in question isn't what's backing the invoice.
    if (invoice && ['paid', 'processing'].includes(invoice.status)
      && invoicePi && disputedPi && invoicePi === disputedPi) {
      // Annual-prepay coverage must not ride on provisionally clawed-back
      // money: SUSPEND (active → payment_pending, never cancel) any live
      // term this invoice paid for. A won dispute restores the invoice to
      // paid and the ordinary payment sync re-activates the term; a lost
      // dispute cancels it via the refund-shaped sync in dispute-closed.
      // ATOMIC with the invoice reopen (Codex #2533 round-5 P2): a crash
      // between a committed suspension and the reopen would leave a
      // payment_pending + dispute-marked term joined to a still-'paid'
      // invoice — exactly the shape activatePaidPendingTerms (billing cron)
      // and the sweep's marker legs read as "dispute resolved", so they
      // would flip coverage back on and clear the marker mid-dispute before
      // Stripe's retry lands. One transaction means the world only ever
      // sees suspended-term + reopened-invoice together. No .catch —
      // critical-write discipline, a rollback fails the event and Stripe
      // retries it.
      try {
      await db.transaction(async (trx) => {
        // Chokepoint B (Codex #4971 pre-push lock order): the gate first.
        await require('../services/annual-prepay-renewals').acquireTermiteGateAtEntry(trx, { invoiceIds: [invoice.id] });
        await require('../services/annual-prepay-renewals')
          .suspendActiveTermsForDisputedInvoice(invoice.id, trx);

        // Lock + re-read BEFORE any write to the invoice and re-check that
        // this payment still settles it (B05): the pre-transaction read above
        // is stale by now. Taken after the term suspension on purpose — that
        // step's billing-mode reset locks the customer, and the lock order
        // must stay term -> customer -> invoice, never invoice -> customer.
        const lockedInvoice = await trx('invoices').where({ id: invoice.id }).forUpdate().first();
        // Then the payment row (invoice -> payment, the order every dispute
        // writer shares) and its CURRENT dispute outcome: a closure that
        // committed first has already written dispute_final here, and a
        // reopen after the final outcome would strand a won invoice overdue.
        // Both refusals come before any write; the sentinel rolls the term
        // suspension above back with them.
        const lockedPayment = await trx('payments').where({ id: payment.id }).forUpdate().first();
        const lockedPaymentMeta = parsePaymentMeta(lockedPayment);
        if (disputeFinalFor(lockedPaymentMeta, dispute)
          || !lockedInvoiceStillBacksDispute(lockedInvoice, disputedPi)) {
          // A suspended term beside an invoice that was never reopened is the
          // half-state this transaction exists to prevent. Caught right outside.
          throw Object.assign(new Error('dispute already final or invoice no longer settled by the disputed payment'), { disputeReopenSuperseded: true });
        }
        // Persist the binding on the payment row in the SAME transaction that
        // clears the invoice's PI: card-on-file payment rows don't carry
        // invoice_id in metadata, and dispute-closed (won/lost) must still
        // find this invoice to restore or claw back.
        await markPaymentDisputed(trx, { payment, dispute, reason, extraMeta: { dispute_invoice_id: invoice.id } });
        await trx('invoices').where({ id: invoice.id }).update({
          status: 'overdue',
          paid_at: null,
          // Hand part payments the settlement folded in are still received: they come off what is owed again.
          amount_paid: handPartsPaidSql(trx, invoice.id),
          // Clear the PI linkage: the pay page and card-on-file paths
          // treat a lingering non-canceled intent as "payment already in
          // progress" and would refuse re-collection on the reopened
          // invoice. The disputed payments row keeps the original PI for
          // the audit trail.
          stripe_payment_intent_id: null,
          stripe_charge_id: null,
        });
        // B05: the chargeback returned the surcharge too — it must not stay
        // in the reopened invoice's total as principal.
        await removeCardSurchargeFromReopenedInvoice(trx, { invoice: lockedInvoice, payment });
      });
        reopenedInvoice = true;
        await reconcileSetupFeeAlertsForInvoices([invoice]);
      } catch (reopenErr) {
        if (!reopenErr?.disputeReopenSuperseded) throw reopenErr;
        logger.warn(`[stripe-webhook] dispute ${dispute.id}: invoice ${invoice.id} not reopened — the dispute is already final or the invoice is no longer settled by disputed PI ${disputedPi}`);
      }
    }
    // No reopen (not owned by this payment, or superseded above): the payment
    // itself is still disputed money — unless a closure already finalized it.
    if (!reopenedInvoice) {
      await db.transaction((trx) => markPaymentDisputed(trx, { payment, dispute, reason }));
    }
    }
  }

  // Admin notification
  try {
    await NotificationService.notifyAdmin(
      'dispute',
      `Dispute opened: $${amount}`,
      `Reason: ${reason}. Respond by ${dispute.evidence_details?.due_by ? new Date(dispute.evidence_details.due_by * 1000).toLocaleDateString('en-US', { timeZone: 'America/New_York' }) : 'soon'}. Charge: ${chargeId}`,
      {
        icon: '\u26A0\uFE0F', bannerKind: 'dispute_opened',
        link: disputedInvoiceId
          ? `/admin/invoices?invoice=${disputedInvoiceId}`
          : payment?.customer_id ? `/admin/invoices?customer=${payment.customer_id}` : '/admin/invoices',
      },
    );
  } catch (err) {
    logger.error(`[stripe-webhook] Dispute notification failed: ${err.message}`);
  }
}

// How a dispute ended, with nothing left to do: kept in the Feed, never rings (owner 2026-12-24).
const DISPUTE_OUTCOME_META = Object.freeze({ feed: 'activity', quiet: true });
// A partial dispute whose money came back is settled too; a lost one still needs a person, so it rings.
const PARTIAL_DISPUTE_META = Object.freeze({ won: DISPUTE_OUTCOME_META, warning_closed: DISPUTE_OUTCOME_META });

/**
 * charge.dispute.closed — Dispute resolved (won, lost, or warning closed).
 */
async function handleDisputeClosed(dispute) {
  const chargeId = dispute.charge;
  const status = dispute.status;
  const amount = (dispute.amount / 100).toFixed(2);
  logger.info(`[stripe-webhook] Dispute closed: ${dispute.id} status=${status}`);

  // Deposit PIs settle on the deposit ledger, not the payments table.
  // Lost = row already refunded (dispute.created flipped it). Won = funds
  // reinstated but the row stays refunded; flagged for manual restore.
  const { handleDepositDisputeClosed } = require('../services/estimate-deposits');
  const depositDispute = await handleDepositDisputeClosed(dispute.payment_intent, status);
  if (depositDispute.handled) return;

  // Statement disputes: if `dispute.closed` is REORDERED ahead of dispute.created
  // / payment_intent.succeeded, no `payments` row exists yet, so the charge-id
  // lookup below would no-op and a `lost` clawback would leave the active PI free
  // to settle later. Resolve by PI (mirrors dispute.created) and handle when no
  // payments row exists.
  if (dispute.payment_intent) {
    const stmtByPi = await db('payer_statements').where({ stripe_payment_intent_id: dispute.payment_intent }).first();
    const preRow = await db('payments').where({ stripe_charge_id: chargeId }).first('id');
    if (stmtByPi && !preRow) {
      const { withStatementMoneyLock } = require('../services/payer-statement-settle');
      let handled = false;
      await withStatementMoneyLock(stmtByPi.id, async (trx) => {
        // RE-CHECK under the lock — settle may have inserted the paid row between
        // the pre-check and the lock. If so, fall through to the normal
        // payments-row path (handled stays false).
        const rowInLock = await trx('payments').where({ stripe_charge_id: chargeId }).first('id');
        if (rowInLock) return;
        if (status === 'lost') {
          // Funds returned — reverse/block the statement + persist a durable
          // disputed-lost marker (atomic under the lock).
          await reverseStatementCascadeForDispute(stmtByPi.id, dispute.payment_intent, 'dispute.lost (pre-settlement)', { database: trx });
          await trx('payments').insert({
            customer_id: null, payer_id: stmtByPi.payer_id, statement_id: stmtByPi.id,
            processor: 'stripe', stripe_payment_intent_id: dispute.payment_intent, stripe_charge_id: chargeId,
            payment_date: etDateString(), amount: (dispute.amount / 100), status: 'disputed',
            failure_reason: `Dispute lost — $${amount} returned to customer`,
            description: `Payer statement S-${stmtByPi.id} disputed charge (pre-settlement)`,
            metadata: JSON.stringify({ statement_id: stmtByPi.id, payer_id: stmtByPi.payer_id, dispute_id: dispute.id, dispute_final: status, source: 'statement_dispute' }),
          });
        } else {
          // `won`/`warning_closed` before settlement: funds STOOD but nothing
          // settled. Persist a dispute-final marker so a late created skips
          // reversal; the eventual succeeded UPSERTS this row and settles with
          // validation. (Leave the active PI in place. If no succeeded ever
          // arrives — created→succeeded→won — the marker stays for operator
          // reconcile; we do NOT mark the ledger paid without validation.)
          await trx('payments').insert({
            customer_id: null, payer_id: stmtByPi.payer_id, statement_id: stmtByPi.id,
            processor: 'stripe', stripe_payment_intent_id: dispute.payment_intent, stripe_charge_id: chargeId,
            payment_date: etDateString(), amount: (dispute.amount / 100), status: 'disputed',
            description: `Payer statement S-${stmtByPi.id} dispute ${status} before settlement (marker)`,
            metadata: JSON.stringify({ statement_id: stmtByPi.id, payer_id: stmtByPi.payer_id, dispute_id: dispute.id, dispute_final: status, source: 'statement_dispute' }),
          });
        }
        handled = true;
      });
      if (handled) {
        logger.warn(`[stripe-webhook] statement S-${stmtByPi.id} dispute.closed (${status}) before settlement via PI ${dispute.payment_intent}`);
        return;
      }
    }
  }

  // Combined full-balance charge (payIncludeBalance): dispute.created
  // flipped EVERY allocation row disputed and reopened every invoice — the
  // closure must apply the final outcome across the same set (codex r3
  // P1); the single-row path below would restore only .first() and leave
  // the sibling invoices overdue after Stripe reinstated the whole charge.
  {
    const combinedClosedRows = await db('payments').where({ stripe_charge_id: chargeId });
    const rowMetaOf = (row) => {
      try { return row.metadata ? (typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata) : {}; } catch { return {}; }
    };
    if (combinedClosedRows.length && combinedClosedRows.some((r) => rowMetaOf(r).combined_payment)) {
      // PARTIAL dispute closing (codex r5 P1): the created handler parked it
      // (no statuses touched) because a charge-level partial can't be
      // attributed to a share — the closure must not apply the full-charge
      // transition either. Stamp nothing, notify, leave for the operator.
      // Same canceled-marker exclusion as the created handler (codex r8 P1).
      let combinedClosedFullCents = combinedClosedRows
        .filter((r) => r.status !== 'canceled')
        .reduce((s, r) => s + Math.round(Number(r.amount || 0) * 100), 0);
      // Stripe charge = the classification authority (codex r19 P1, same
      // residual-undercount reasoning as the created handler); fail CLOSED
      // on an unreadable charge.
      {
        const closedDisputeStripe = getStripe();
        // Fail CLOSED (codex r36 P2), same reasoning as the created path.
        if (!closedDisputeStripe) {
          throw new Error(`Dispute ${dispute.id} closure: charge ${chargeId} cannot be classified full-vs-partial (Stripe client unavailable); retry`);
        }
        {
          let liveClosedCharge;
          try {
            liveClosedCharge = await closedDisputeStripe.charges.retrieve(chargeId);
          } catch (chargeErr) {
            throw new Error(`Dispute ${dispute.id} closure: charge ${chargeId} unreadable for full-vs-partial classification (${chargeErr.message}); retry`);
          }
          if (Number(liveClosedCharge?.amount) > 0) combinedClosedFullCents = Number(liveClosedCharge.amount);
        }
      }
      if (Number(dispute.amount) < combinedClosedFullCents) {
        logger.error(`[stripe-webhook] PARTIAL dispute ${dispute.id} on combined charge ${chargeId} closed as ${status} — ${status === 'lost' ? 'parked case stands, still needs manual reconcile' : 'funds restored, case auto-resolved'}`);
        // A restored partial (won/warning_closed) resolves its per-dispute
        // reconciliation case (codex r21 P2) — Stripe put the money back, so
        // no unmatched cash remains. The UPSERT also handles the
        // closed-before-created ordering: a pre-created RESOLVED row makes
        // the late created's onConflict-ignore insert a no-op instead of a
        // fresh false-positive case. LOST keeps its case open (money gone,
        // attribution still owed).
        if (status === 'won' || status === 'warning_closed') {
          await db('stripe_orphan_charges')
            .insert({
              stripe_payment_intent_id: `${dispute.payment_intent || chargeId}:partial-dispute:${dispute.id}`,
              stripe_charge_id: chargeId,
              customer_id: null,
              invoice_id: null,
              amount: Number(amount),
              source: 'combined_pay_webhook',
              original_db_error: `Partial dispute ${dispute.id} on a combined balance charge closed as ${status}`,
              resolved: true,
              resolved_at: new Date(),
              resolution_notes: `Automatically resolved: partial dispute ${dispute.id} closed as ${status} — Stripe restored the disputed amount`,
            })
            .onConflict('stripe_payment_intent_id')
            .merge(['resolved', 'resolved_at', 'resolution_notes']);
        }
        try {
          await NotificationService.notifyAdmin(
            'dispute',
            `PARTIAL combined dispute ${status}: $${amount}`,
            `Partial dispute ${dispute.id} on combined charge ${chargeId} closed as ${status}. ${status === 'lost' ? 'Shares were never auto-attributed — reconcile manually in /admin/revenue.' : 'The disputed amount was restored; its reconciliation case was auto-resolved.'}`,
            { icon: status === 'won' ? '✅' : '❌', link: '/admin/revenue', metadata: PARTIAL_DISPUTE_META[status] },
          );
        } catch { /* non-critical */ }
        return;
      }
      let restoredCount = 0;
      // Phase 1 — row stamps under the shared per-PI serialization lock
      // with a FRESH in-lock re-read (codex r12 P1): a concurrent
      // dispute.created holding a stale snapshot can otherwise overwrite
      // the final stamp this closure writes and reopen a won invoice.
      // Invoice restores/reopens, term syncs, and marker resettles run
      // AFTER the lock releases (phase 2): the resettle re-enters
      // handleCombinedPaymentIntentSucceeded, whose settle takes this same
      // advisory lock in its own transaction — running it in-lock would
      // self-deadlock — and each phase-2 action re-checks its own guards.
      const closedLockKey = String(dispute.payment_intent
        || combinedClosedRows.find((r) => r.stripe_payment_intent_id)?.stripe_payment_intent_id
        || chargeId);
      const closurePlan = [];
      await db.transaction(async (lockTrx) => {
        await lockTrx.raw(
          'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
          ['stripe.pi.payment', closedLockKey],
        );
        const freshClosedRows = await lockTrx('payments').where({ stripe_charge_id: chargeId });
        for (const row of freshClosedRows) {
          const meta = rowMetaOf(row);
          // Skip already-superseded markers (codex r8 P1) — but a
          // RESOLVED-marker replay must still re-arm the resettle (a prior
          // delivery may have crashed between neutralization and the
          // succeeded lifecycle; the re-run is idempotent).
          if (row.status === 'canceled' && meta.superseded_reason) {
            if ((status === 'won' || status === 'warning_closed')
              && meta.superseded_reason === 'pre_settlement_marker_resolved'
              && row.stripe_payment_intent_id) {
              closurePlan.push({ type: 'resettle', piId: String(row.stripe_payment_intent_id) });
            }
            continue;
          }
          const finalRowMeta = JSON.stringify({ ...meta, dispute_id: dispute.id, dispute_final: status });
          const invId = meta.invoice_id || meta.dispute_invoice_id || null;
          if (status === 'won' || status === 'warning_closed') {
            // PRE-SETTLEMENT marker won (codex r6 P0): the marker fenced the
            // settle (which recorded an orphan), so flipping it to 'paid'
            // would strand every allocated invoice unsettled — and if won
            // arrived BEFORE succeeded, a full-amount 'paid' marker would
            // double-count once settlement adds the per-invoice rows.
            // Neutralize the marker (canceled, final outcome recorded) and
            // queue the succeeded-lifecycle re-run for phase 2.
            if (meta.pre_settlement === true && !invId) {
              await lockTrx('payments').where({ id: row.id }).update({
                status: 'canceled',
                // Amount zeroed (codex r8 P1): same-charge sums and payout
                // recon must not count the superseded full-amount marker
                // beside the real per-invoice rows settlement adds.
                amount: 0,
                metadata: JSON.stringify({ ...meta, dispute_id: dispute.id, dispute_final: status, superseded_reason: 'pre_settlement_marker_resolved', superseded_marker_amount: Number(row.amount) || 0 }),
              });
              if (row.stripe_payment_intent_id) {
                closurePlan.push({ type: 'resettle', piId: String(row.stripe_payment_intent_id) });
              }
              continue;
            }
            await lockTrx('payments').where({ id: row.id }).update({ status: 'paid', metadata: finalRowMeta });
            if (invId) closurePlan.push({ type: 'won', invId, row });
          } else if (status === 'lost') {
            await lockTrx('payments').where({ id: row.id }).update({
              status: 'disputed',
              updated_at: new Date(), // dates the revocation (parentChangedAtSql — Codex #4971 r11)
              failure_reason: `Dispute lost — $${amount} returned to customer`,
              metadata: finalRowMeta,
            });
            if (invId) closurePlan.push({ type: 'lost', invId, row });
          } else {
            await lockTrx('payments').where({ id: row.id }).update({ metadata: finalRowMeta });
          }
        }
      });
      // Phase 2 — invoice-side outcomes and marker resettles, each behind
      // its own fresh-read guards.
      for (const step of closurePlan) {
        const row = step.row;
        if (step.type === 'resettle') {
          const markerStripe = getStripe();
          if (!markerStripe) throw new Error(`Combined pre-settlement dispute ${dispute.id} won but Stripe is unavailable to resettle PI ${step.piId}; retry`);
          const markerPi = await markerStripe.paymentIntents.retrieve(step.piId);
          if (markerPi.status === 'succeeded') {
            // FULL succeeded lifecycle, not a bare settle (codex r7 P1):
            // the recovered PI also owes review enrollment, the ACH
            // failure-state reset, the saved-method consent mirror, the
            // billing-pause clear, and the success notification — a
            // consented combined ACH signup must not clear with its bank
            // method unenrolled. The handler resolves the fenced orphan
            // itself; throws propagate for Stripe redelivery.
            await handleCombinedPaymentIntentSucceeded(markerPi, null);
            logger.warn(`[stripe-webhook] combined pre-settlement dispute ${dispute.id} won — PI ${step.piId} re-ran the full succeeded lifecycle`);
          } else {
            logger.warn(`[stripe-webhook] combined pre-settlement dispute ${dispute.id} won before settlement — fence lifted, PI ${step.piId} is ${markerPi.status}`);
          }
          continue;
        }
        if (step.type === 'won') {
          const invId = step.invId;
          {
            const invoice = await db('invoices').where({ id: invId }).first('id', 'status', 'stripe_payment_intent_id');
            const invoicePi = invoice?.stripe_payment_intent_id ? String(invoice.stripe_payment_intent_id) : null;
            const disputedPiId = row.stripe_payment_intent_id ? String(row.stripe_payment_intent_id) : null;
            // Same replacement guard as the single path: the reopen cleared
            // the PI, so a non-null different PI means a replacement payment
            // owns this invoice — never double-settle it.
            // A DIFFERENT live PI = a replacement session started after the
            // created-reopen (codex r27 P1). The payment row above was
            // already flipped back to 'paid' — leaving both alive would let
            // the customer pay the same share AGAIN with the reinstated
            // funds unaccounted. Cancel an UNCONFIRMED replacement and take
            // the invoice back; money in flight (or a cash/other-rail
            // payment) instead PARKS the reinstated amount for the
            // operator. Fail closed on an unreadable replacement.
            let replacementNeutralized = false;
            if (invoice && invoicePi && disputedPiId && invoicePi !== disputedPiId) {
              // The replacement may ALREADY have paid the invoice (codex
              // r28 P1) — the reconciliation runs regardless of invoice
              // status: only a still-collectible invoice with an
              // UNCONFIRMED replacement gets the cancel-and-take-back;
              // paid/processing (money moved) parks the reinstated share.
              const replacementAlreadySettled = ['paid', 'processing'].includes(String(invoice.status || '').toLowerCase());
              if (!replacementAlreadySettled) {
                const wonStripe = getStripe();
                if (!wonStripe) throw new Error(`Dispute ${dispute.id} won but replacement PI ${invoicePi} on invoice ${invId} is unverifiable (Stripe unavailable); retry`);
                let replPi;
                try {
                  replPi = await wonStripe.paymentIntents.retrieve(invoicePi);
                } catch (replErr) {
                  throw new Error(`Dispute ${dispute.id} won but replacement PI ${invoicePi} on invoice ${invId} is unreadable (${replErr.message}); retry`);
                }
                if (replPi.status === 'canceled') {
                  // A prior delivery canceled the replacement but crashed
                  // before the stamp cleanup (codex r36 P2) — finish the
                  // neutralization instead of parking money that never
                  // moved. Neutralized ONLY when the binding is proven
                  // ours-or-clear (codex r37 P1): a fresh /setup
                  // replacement bound in the gap keeps its live secret and
                  // takes the park path.
                  await require('../services/pay-combined').clearPaymentIntentStamps(db, replPi.id, { keepInvoiceIds: [String(invId)] });
                  const unboundCanceled = await db('invoices').where({ id: invId, stripe_payment_intent_id: replPi.id }).update({ stripe_payment_intent_id: null, updated_at: db.fn.now() });
                  if (unboundCanceled > 0) {
                    invoice.stripe_payment_intent_id = null;
                    replacementNeutralized = true;
                  } else {
                    const nowBound = await db('invoices').where({ id: invId }).first('stripe_payment_intent_id');
                    const nowPi = nowBound?.stripe_payment_intent_id ? String(nowBound.stripe_payment_intent_id) : null;
                    if (!nowPi) {
                      invoice.stripe_payment_intent_id = null;
                      replacementNeutralized = true; // already cleared by a prior retry
                    } else {
                      logger.warn(`[stripe-webhook] dispute ${dispute.id} won — a fresh replacement (${nowPi}) bound invoice ${invId} while cleaning canceled ${replPi.id}; parking the reinstated amount`);
                    }
                  }
                  if (replacementNeutralized) logger.warn(`[stripe-webhook] dispute ${dispute.id} won — replacement PI ${replPi.id} was already canceled; stamps cleaned, the reinstated charge settles invoice ${invId}`);
                } else if (['requires_payment_method', 'requires_confirmation', 'requires_action'].includes(replPi.status)) {
                  // ONLY the cancel itself may take the park-on-error path
                  // (codex r37 P2): a post-cancel DB failure must PROPAGATE
                  // so redelivery finishes through the already-canceled
                  // branch above — swallowing it would park a phantom
                  // replacement and strand the invoice behind a dead PI.
                  let cancelSucceeded = false;
                  try {
                    await wonStripe.paymentIntents.cancel(replPi.id);
                    cancelSucceeded = true;
                  } catch (cancelErr) {
                    logger.warn(`[stripe-webhook] dispute ${dispute.id} won — replacement PI ${replPi.id} raced into flight (${cancelErr.message}); parking the reinstated amount`);
                  }
                  if (cancelSucceeded) {
                    await require('../services/pay-combined').clearPaymentIntentStamps(db, replPi.id, { keepInvoiceIds: [String(invId)] });
                    // CONDITIONAL unbind (codex r36 P1): only clear the
                    // binding if it is still the replacement we canceled —
                    // a /setup racing this window can commit a FRESH
                    // replacement whose client secret the customer holds.
                    const unbound = await db('invoices').where({ id: invId, stripe_payment_intent_id: replPi.id }).update({ stripe_payment_intent_id: null, updated_at: db.fn.now() });
                    if (unbound > 0) {
                      invoice.stripe_payment_intent_id = null;
                      replacementNeutralized = true;
                      logger.warn(`[stripe-webhook] dispute ${dispute.id} won — canceled unconfirmed replacement PI ${replPi.id} on invoice ${invId}; the reinstated charge settles it`);
                    } else {
                      logger.warn(`[stripe-webhook] dispute ${dispute.id} won — a fresh replacement bound invoice ${invId} while neutralizing ${replPi.id}; parking the reinstated amount`);
                    }
                  }
                }
              }
              if (!replacementNeutralized) {
                // Replacement money is real — park the reinstated share so
                // the reconciliation queue owns it (never silently absent).
                await db('stripe_orphan_charges')
                  .insert({
                    stripe_payment_intent_id: `${disputedPiId}:dispute-won:${dispute.id}:${invId}`,
                    stripe_charge_id: row.stripe_charge_id || chargeId,
                    customer_id: row.customer_id || null,
                    invoice_id: invId,
                    amount: Number(row.amount) || 0,
                    source: 'combined_pay_webhook',
                    original_db_error: `Dispute ${dispute.id} won reinstated $${Number(row.amount || 0).toFixed(2)} for invoice ${invId}, but a replacement payment owns the invoice — credit or refund the reinstated share manually`,
                  })
                  .onConflict('stripe_payment_intent_id')
                  .ignore();
                try {
                  await NotificationService.notifyAdmin(
                    'dispute',
                    `Won dispute needs reconciliation: $${Number(row.amount || 0).toFixed(2)}`,
                    `Dispute ${dispute.id} reinstated funds for invoice ${invId}, but a replacement payment already owns it — credit or refund the reinstated share in /admin/revenue.`,
                    { icon: '⚠️', link: '/admin/revenue' },
                  );
                } catch { /* non-critical */ }
              }
            }
            // TERMINAL states stay terminal (codex r29 P2): an admin who
            // voided the invoice after the created-reopen made a deliberate
            // decision — the won closure must not overwrite it with 'paid'
            // and re-run coverage sync. Park the reinstated share instead.
            const invStatusNow = String(invoice?.status || '').toLowerCase();
            const terminalNow = ['void', 'refunded', 'canceled', 'cancelled'].includes(invStatusNow);
            if (invoice && terminalNow) {
              await db('stripe_orphan_charges')
                .insert({
                  stripe_payment_intent_id: `${disputedPiId || chargeId}:dispute-won:${dispute.id}:${invId}`,
                  stripe_charge_id: row.stripe_charge_id || chargeId,
                  customer_id: row.customer_id || null,
                  invoice_id: invId,
                  amount: Number(row.amount) || 0,
                  source: 'combined_pay_webhook',
                  original_db_error: `Dispute ${dispute.id} won reinstated $${Number(row.amount || 0).toFixed(2)} for invoice ${invId}, but the invoice is ${invStatusNow} (deliberate terminal state) — credit or refund the reinstated share manually`,
                })
                .onConflict('stripe_payment_intent_id')
                .ignore();
              try {
                await NotificationService.notifyAdmin(
                  'dispute',
                  `Won dispute needs reconciliation: $${Number(row.amount || 0).toFixed(2)}`,
                  `Dispute ${dispute.id} reinstated funds for invoice ${invId}, but the invoice is ${invStatusNow} — credit or refund the reinstated share in /admin/revenue.`,
                  { icon: '⚠️', link: '/admin/revenue' },
                );
              } catch { /* non-critical */ }
              continue;
            }
            const invoicePiNow = invoice?.stripe_payment_intent_id ? String(invoice.stripe_payment_intent_id) : null;
            const restoreNow = invoice && invoice.status !== 'paid'
              && (!invoicePiNow || (disputedPiId && invoicePiNow === disputedPiId));
            // Replay shape (codex r8 P1): a prior delivery committed the
            // restore but crashed in the term sync below — the invoice is
            // already 'paid' UNDER THIS DISPUTED PI, and skipping would
            // strand the term suspended forever. Re-run the idempotent
            // sync for that shape too.
            const alreadyRestoredByThisPi = invoice && invoice.status === 'paid'
              && invoicePi && disputedPiId && invoicePi === disputedPiId;
            let restoredThisPass = false;
            if (restoreNow) {
              // CONDITIONAL restore (codex r34 P1): the snapshot above was
              // read unlocked — a /setup can mint a replacement PI in the
              // gap, and an unconditional overwrite would stamp the
              // disputed PI over a binding whose client secret the
              // customer still holds. The WHERE re-verifies the binding at
              // write time; zero rows = a replacement raced in → park the
              // reinstated share instead.
              const restoredRows = await db('invoices')
                .where({ id: invoice.id })
                .whereNot('status', 'paid')
                .where(function bindingUnchanged() {
                  this.whereNull('stripe_payment_intent_id');
                  if (disputedPiId) this.orWhere('stripe_payment_intent_id', disputedPiId);
                })
                .update({
                  status: 'paid',
                  paid_at: new Date().toISOString(),
                  amount_paid: 0,
                  stripe_payment_intent_id: row.stripe_payment_intent_id || null,
                  stripe_charge_id: row.stripe_charge_id || null,
                });
              if (restoredRows > 0) {
                restoredCount += 1;
                restoredThisPass = true;
              } else {
                logger.warn(`[stripe-webhook] dispute ${dispute.id} won — invoice ${invId} binding changed before the restore committed; parking the reinstated share`);
                await db('stripe_orphan_charges')
                  .insert({
                    stripe_payment_intent_id: `${disputedPiId || chargeId}:dispute-won:${dispute.id}:${invId}`,
                    stripe_charge_id: row.stripe_charge_id || chargeId,
                    customer_id: row.customer_id || null,
                    invoice_id: invId,
                    amount: Number(row.amount) || 0,
                    source: 'combined_pay_webhook',
                    original_db_error: `Dispute ${dispute.id} won reinstated $${Number(row.amount || 0).toFixed(2)} for invoice ${invId}, but a replacement payment bound the invoice before the restore — credit or refund the reinstated share manually`,
                  })
                  .onConflict('stripe_payment_intent_id')
                  .ignore();
                try {
                  await NotificationService.notifyAdmin(
                    'dispute',
                    `Won dispute needs reconciliation: $${Number(row.amount || 0).toFixed(2)}`,
                    `Dispute ${dispute.id} reinstated funds for invoice ${invId}, but a replacement payment raced the restore — credit or refund the reinstated share in /admin/revenue.`,
                    { icon: '⚠️', link: '/admin/revenue' },
                  );
                } catch { /* non-critical */ }
              }
            }
            if (restoredThisPass || alreadyRestoredByThisPi) {
              // The reinstated share settled the invoice again — complete any
              // plan created while the dispute had it reopened (codex r8 P1).
              // In the REPLAY branch, not only after this pass's restore
              // (codex r13 P1): a prior delivery may have committed the
              // restore and failed the completion — redelivery arrives with
              // alreadyRestoredByThisPi=true and must still repair it.
              // Throwing + idempotent: a failure fails the event and Stripe
              // redelivers; a landed flip makes replays no-ops.
              await require('../services/payment-plans').completeActivePlansForInvoice(invoice.id);
              // Recovery sync on the restored money (codex r4 P1): a paid
              // prepay invoice re-activates its dispute-suspended term.
              // UNCAUGHT (codex r5 P1): a swallowed failure marks the event
              // processed with the term stranded in payment_pending even
              // though the invoice is back to paid — propagate so Stripe
              // redelivers and the idempotent loop (including the
              // already-restored replay shape) re-runs the sync.
              const freshWon = await db('invoices').where({ id: invoice.id }).first();
              if (freshWon) {
                await require('../services/annual-prepay-renewals').syncTermForInvoicePayment(freshWon);
                await reconcileSetupFeeAlertsForInvoices([freshWon]);
              }
            }
          }
          continue;
        }
        if (step.type === 'lost') {
          const invId = step.invId;
          {
            // Replacement-payment guard (codex r5 P1, exactly the single
            // path's): if dispute.created reopened this invoice and the
            // customer already re-paid it (a DIFFERENT live PI now backs
            // it), the lost closure must not clear that valid payment and
            // reopen collection a third time — and must not claw back the
            // coverage the replacement money funds.
            const lostInvoice = await db('invoices').where({ id: invId }).first('id', 'status', 'stripe_payment_intent_id');
            const lostInvoicePi = lostInvoice?.stripe_payment_intent_id ? String(lostInvoice.stripe_payment_intent_id) : null;
            const lostDisputedPi = row.stripe_payment_intent_id ? String(row.stripe_payment_intent_id) : null;
            const lostStatus = String(lostInvoice?.status || '').toLowerCase();
            if (lostInvoice && ['paid', 'processing'].includes(lostStatus)
              && lostInvoicePi && lostDisputedPi && lostInvoicePi === lostDisputedPi) {
              // Gate first (Codex #4971 r4 P1): the reopen revokes a termite
              // parent's paid evidence when this is its prepay invoice.
              await db.transaction(async (trx) => {
                await require('../services/annual-prepay-renewals').acquireTermiteGateAtEntry(trx, { invoiceIds: [invId] });
                await trx('invoices')
                  .where({ id: invId })
                  .update({ status: 'overdue', paid_at: null, amount_paid: handPartsPaidSql(trx, invId), stripe_payment_intent_id: null, stripe_charge_id: null, updated_at: trx.fn.now() });
              });
            }
            // Refund-shaped term sync (codex r4 P1): lost money cancels the
            // prepaid coverage this invoice funded — but only when the
            // DISPUTED payment still owns the invoice: PI match above, or
            // the created-reopen shape (PI cleared, invoice sitting
            // 'overdue' under this dispute's recorded binding). UNCAUGHT
            // (codex r5 P1): critical lifecycle write, propagate for
            // Stripe redelivery.
            const lostDisputeOwnsInvoice = !!lostInvoice && (
              (lostInvoicePi && lostDisputedPi && lostInvoicePi === lostDisputedPi)
              || (!lostInvoicePi && lostStatus === 'overdue')
            );
            if (lostDisputeOwnsInvoice) {
              await require('../services/annual-prepay-renewals')
                .syncTermForInvoicePayment({ id: invId, status: 'refunded', paid_at: null });
              await reconcileSetupFeeAlertsForInvoices([invId]);
            }
          }
        }
      }
      // A LOST full-charge dispute returns the residual shares' cash too
      // (codex r24 P2): resolve this charge's parked residual cases (same
      // matcher as the full-refund cleanup — partial-dispute/refund parks
      // stay open, and a WON dispute preserves everything).
      if (status === 'lost') {
        const lostResiduals = await db('stripe_orphan_charges')
          .where({ resolved: false, source: 'combined_pay_webhook' })
          .where(function lostResidualKeys() {
            this.where('stripe_charge_id', chargeId);
            this.orWhere('stripe_payment_intent_id', 'like', `${closedLockKey}:%`);
          })
          .whereNot('stripe_payment_intent_id', 'like', '%:partial-%')
          .update({
            resolved: true,
            resolved_at: new Date(),
            resolution_notes: `Automatically resolved: dispute ${dispute.id} was LOST — the unmatched cash was returned to the customer via chargeback`,
          });
        if (lostResiduals > 0) {
          logger.info(`[stripe-webhook] combined dispute ${dispute.id} lost — resolved ${lostResiduals} residual reconciliation case(s) for charge ${chargeId}`);
        }
        // Whole-charge quarantines resolve too (codex r29 P2): a combined
        // succeeded event quarantined before settlement wrote an
        // invoice_payment_webhook orphan keyed by the PLAIN PI id — the
        // lost chargeback returned that cash as well, and leaving the row
        // open keeps assertNoInvoiceChargeReconciliationPending fencing
        // the anchor from collection.
        const lostQuarantines = await db('stripe_orphan_charges')
          .where({ resolved: false, source: 'invoice_payment_webhook', stripe_payment_intent_id: closedLockKey })
          .update({
            resolved: true,
            resolved_at: new Date(),
            resolution_notes: `Automatically resolved: dispute ${dispute.id} was LOST — the quarantined charge's cash was returned to the customer via chargeback`,
          });
        if (lostQuarantines > 0) {
          logger.info(`[stripe-webhook] combined dispute ${dispute.id} lost — resolved ${lostQuarantines} whole-charge quarantine(s) for PI ${closedLockKey}`);
        }
      }
      try {
        await NotificationService.notifyAdmin(
          'dispute',
          `Combined-payment dispute ${status}: $${amount}`,
          `Dispute on combined balance charge ${chargeId} closed as ${status} — ${combinedClosedRows.length} rows finalized${status === 'won' || status === 'warning_closed' ? `, ${restoredCount} invoices restored to paid` : ''}.`,
          { icon: status === 'won' ? '✅' : '❌', link: '/admin/invoices', metadata: DISPUTE_OUTCOME_META },
        );
      } catch { /* non-critical */ }
      return;
    }
  }

  // Critical ledger writes: no .catch — failures must propagate so the
  // event is NOT marked processed and Stripe retries.
  const payment = await db('payments').where({ stripe_charge_id: chargeId }).first();

  // Combined PI closed BEFORE dispute.created AND settlement (codex r9 P1):
  // no rows exist, so the combined block above fell through — persist the
  // final outcome so a late created can't reverse the win (its late-replay
  // guard reads dispute_final) and settlement behaves correctly: a WON
  // closure leaves a zeroed superseded marker (no fence — funds stood, the
  // eventual succeeded settles normally); a LOST closure leaves a disputed
  // fence marker (the clawed-back charge must never settle).
  if (!payment && dispute.payment_intent) {
    const preStripe = getStripe();
    // Fail CLOSED (codex r36 P1): losing an early LOST outcome to a null
    // client would let the delayed settle mark clawed-back money paid.
    if (!preStripe) {
      throw new Error(`Dispute ${dispute.id} closure pre-settlement check cannot run (Stripe client unavailable); retry`);
    }
    {
      let closedPi = null;
      try {
        closedPi = await preStripe.paymentIntents.retrieve(dispute.payment_intent);
      } catch (piErr) {
        throw new Error(`Dispute ${dispute.id} closed (${status}) pre-settlement but PI ${dispute.payment_intent} is unreadable (${piErr.message}); retry`);
      }
      if (require('../services/pay-combined').isCombinedPiMetadata(closedPi?.metadata)) {
        // Partial pre-settlement closure: created parked it (or will) — no
        // full-PI outcome marker either (codex r10 P1, same reasoning as
        // the created fallback).
        if (Number(dispute.amount) < Number(closedPi.amount || 0)) {
          logger.error(`[stripe-webhook] PARTIAL dispute ${dispute.id} on unsettled combined PI ${dispute.payment_intent} closed as ${status} — ${status === 'lost' ? 'parked case stands' : 'funds restored, case auto-resolved'}`);
          // Same restored-outcome case resolution + late-created suppression
          // as the post-settlement partial closure (codex r21 P2).
          if (status === 'won' || status === 'warning_closed') {
            await db('stripe_orphan_charges')
              .insert({
                stripe_payment_intent_id: `${dispute.payment_intent || chargeId}:partial-dispute:${dispute.id}`,
                stripe_charge_id: chargeId,
                customer_id: null,
                invoice_id: null,
                amount: Number(amount),
                source: 'combined_pay_webhook',
                original_db_error: `Partial dispute ${dispute.id} on an unsettled combined balance charge closed as ${status}`,
                resolved: true,
                resolved_at: new Date(),
                resolution_notes: `Automatically resolved: partial dispute ${dispute.id} closed as ${status} — Stripe restored the disputed amount`,
              })
              .onConflict('stripe_payment_intent_id')
              .merge(['resolved', 'resolved_at', 'resolution_notes']);
          }
          try {
            await NotificationService.notifyAdmin(
              'dispute',
              `PARTIAL combined dispute ${status} (pre-settlement): $${amount}`,
              `Partial dispute ${dispute.id} on unsettled combined PI ${dispute.payment_intent} closed as ${status}. ${status === 'lost' ? 'Reconcile manually in /admin/revenue.' : 'The disputed amount was restored; its reconciliation case was auto-resolved.'}`,
              { icon: status === 'won' ? '✅' : '❌', link: '/admin/revenue', metadata: PARTIAL_DISPUTE_META[status] },
            );
          } catch { /* non-critical */ }
          return;
        }
        const lostOutcome = status === 'lost';
        // Serialized on the settlement lock, marker re-checked in-lock
        // (codex r10 P1): a concurrent created-fence or settlement must be
        // strictly ordered with this outcome marker.
        await db.transaction(async (trx) => {
          await trx.raw(
            'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
            ['stripe.pi.payment', String(dispute.payment_intent)],
          );
          const rowInLock = await trx('payments').where({ stripe_charge_id: chargeId }).first('id');
          if (rowInLock) {
            throw new Error(`payments rows appeared for charge ${chargeId} while recording dispute ${dispute.id} closure — retry the event against the rows`);
          }
          await trx('payments').insert({
            customer_id: null,
            processor: 'stripe',
            stripe_payment_intent_id: dispute.payment_intent,
            stripe_charge_id: chargeId,
            payment_date: etDateString(),
            amount: lostOutcome ? Number(amount) : 0,
            status: lostOutcome ? 'disputed' : 'canceled',
            ...(lostOutcome ? { failure_reason: `Dispute lost — $${amount} returned to customer` } : {}),
            description: `Combined balance charge dispute ${status} before settlement (marker)`,
            metadata: JSON.stringify({
              combined_payment: true,
              pre_settlement: true,
              dispute_id: dispute.id,
              dispute_final: status,
              ...(lostOutcome ? {} : { superseded_reason: 'closed_before_created', superseded_marker_amount: Number(amount) || 0 }),
              combined_anchor_invoice_id: closedPi.metadata?.waves_invoice_id || null,
            }),
          });
        });
        try {
          await NotificationService.notifyAdmin(
            'dispute',
            `Combined dispute ${status} pre-settlement: $${amount}`,
            `Dispute ${dispute.id} on combined PI ${dispute.payment_intent} closed as ${status} before settlement — final outcome recorded${lostOutcome ? '; settlement is fenced' : '; the eventual settle proceeds normally'}.`,
            { icon: status === 'won' ? '✅' : '❌', link: '/admin/invoices', metadata: DISPUTE_OUTCOME_META },
          );
        } catch { /* non-critical */ }
        logger.warn(`[stripe-webhook] combined dispute ${dispute.id} closed (${status}) before created/settlement — durable outcome marker written for PI ${dispute.payment_intent}`);
        return;
      }
    }
  }

  if (payment) {
    // Record the final dispute state on the payment row so a late or
    // retried dispute.created for the same dispute is a no-op instead
    // of flipping a settled outcome back to disputed/overdue.
    let closedPaymentMeta = {};
    try {
      closedPaymentMeta = payment.metadata
        ? (typeof payment.metadata === 'string' ? JSON.parse(payment.metadata) : payment.metadata)
        : {};
    } catch (e) { /* unparseable legacy metadata */ }
    const finalMeta = JSON.stringify({
      ...closedPaymentMeta,
      dispute_id: dispute.id,
      dispute_final: status,
    });

    // Appointment-fee closures run entirely UNDER the fee PI lock (Codex
    // #3153 r23 P1): the created handler's locked path re-reads
    // dispute_final under the same lock, so the final stamp and invoice
    // restore/reopen must commit there too — otherwise a racing created
    // can overwrite the final state and strand a reinstated invoice
    // overdue. Fee invoices carry no statement/annual-prepay ties, so the
    // row is fully handled here (return). Pre-settlement markers re-run
    // idempotent settlement after the locked flip.
    if (closedPaymentMeta.purpose === 'appointment_card_no_show_fee' && payment.stripe_payment_intent_id) {
      const feePi = String(payment.stripe_payment_intent_id);
      await db.transaction(async (trx) => {
        await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`appointment_card_no_show_fee:${feePi}`]);
        const rowInLock = await trx('payments').where({ id: payment.id }).first();
        if (!rowInLock) return;
        let meta = {};
        try {
          meta = rowInLock.metadata ? (typeof rowInLock.metadata === 'string' ? JSON.parse(rowInLock.metadata) : rowInLock.metadata) : {};
        } catch { meta = {}; }
        const lockedFinalMeta = JSON.stringify({ ...meta, dispute_id: dispute.id, dispute_final: status });
        if (status === 'won' || status === 'warning_closed') {
          await trx('payments').where({ id: payment.id }).update({ status: 'paid', metadata: lockedFinalMeta });
          const invId = meta.invoice_id || meta.dispute_invoice_id || null;
          const wonInvoice = invId
            ? await trx('invoices').where({ id: invId }).first('id', 'status', 'stripe_payment_intent_id')
            : await trx('invoices').where({ stripe_payment_intent_id: feePi }).first('id', 'status', 'stripe_payment_intent_id');
          const wonInvoicePi = wonInvoice?.stripe_payment_intent_id ? String(wonInvoice.stripe_payment_intent_id) : null;
          // Restore only when no replacement payment owns the invoice —
          // the reopen cleared the PI, so null means the dispute owns it.
          if (wonInvoice && wonInvoice.status !== 'paid' && (!wonInvoicePi || wonInvoicePi === feePi)) {
            await trx('invoices').where({ id: wonInvoice.id }).update({
              status: 'paid',
              paid_at: new Date().toISOString(),
              amount_paid: 0,
              stripe_payment_intent_id: feePi,
              stripe_charge_id: payment.stripe_charge_id || null,
            });
            // Restored settlement completes any plan created while the
            // dispute had the invoice reopened (codex r8 P1). Same trx.
            await require('../services/payment-plans').completeActivePlansForInvoice(wonInvoice.id, trx);
          }
        } else if (status === 'lost') {
          await trx('payments').where({ id: payment.id }).update({
            status: 'disputed',
            updated_at: new Date(), // dates the revocation (parentChangedAtSql — Codex #4971 r11)
            failure_reason: `Dispute lost — $${amount} returned to customer`,
            metadata: lockedFinalMeta,
          });
          // Reopen idempotently — created/closed can arrive reversed.
          const lostInvoice = await trx('invoices').where({ stripe_payment_intent_id: feePi }).first('id', 'status');
          if (lostInvoice && ['paid', 'processing'].includes(String(lostInvoice.status || '').toLowerCase())) {
            await trx('invoices').where({ id: lostInvoice.id }).update({
              status: 'overdue',
              paid_at: null,
              amount_paid: handPartsPaidSql(trx, lostInvoice.id),
              stripe_payment_intent_id: null,
              stripe_charge_id: null,
              updated_at: trx.fn.now(),
            });
          }
        } else {
          await trx('payments').where({ id: payment.id }).update({ metadata: lockedFinalMeta });
        }
      });
      // Pre-settlement dispute marker won → the retained fee still needs
      // its paid invoice/receipt: re-run idempotent settlement (throws on
      // failure so the event retries).
      if (['won', 'warning_closed'].includes(status)
        && closedPaymentMeta.pre_settlement_dispute === true && !closedPaymentMeta.invoice_id) {
        const { resettleAppointmentFeeFromPi } = require('../services/appointment-card-request');
        await resettleAppointmentFeeFromPi(feePi);
      }
      try {
        await NotificationService.notifyAdmin(
          'dispute',
          `Dispute ${status}: $${amount}`,
          `Dispute on charge ${chargeId} closed as ${status}.`,
          { icon: status === 'won' ? '✅' : '❌', link: '/admin/invoices', metadata: DISPUTE_OUTCOME_META },
        );
      } catch { /* non-critical */ }
      return;
    }

    if (status === 'won' || status === 'warning_closed') {
      // Statement PRE-settlement dispute MARKER (base_amount_cents null ⇒ never
      // validated through settleStatementPaid). A won here may have NO future
      // succeeded to settle (created→succeeded→won leaves the succeeded event
      // orphaned), so do NOT mark the ledger paid or settle without validation —
      // record the final outcome and leave it for operator reconcile.
      if (payment.statement_id && payment.base_amount_cents == null) {
        await db('payments').where({ id: payment.id }).update({ metadata: finalMeta });
        logger.warn(`[stripe-webhook] statement S-${payment.statement_id} dispute won on a pre-settlement marker (no validated settlement) — left for manual reconcile`);
        return;
      }
      // Funds reinstated — restore paid status (a VALIDATED statement settlement,
      // or an invoice payment).
      const invoice = await findInvoiceForDisputeClosure(payment);
      const wonDisputedPi = payment.stripe_payment_intent_id ? String(payment.stripe_payment_intent_id) : null;
      // The final outcome is written on the payment row INSIDE the transaction
      // that holds the invoice lock (invoice -> payment, like dispute.created),
      // so created and this closure are ordered by that one lock: created first
      // = this transaction finds the invoice reopened and restores it; this
      // first = created finds dispute_final under its own payment lock and
      // never reopens (see dispute.created). The statement cascade and the
      // payment-only shape (no invoice) write the same stamp without one.
      // `wonOwnsInvoice` is decided on the LOCKED row only — never on the
      // pre-lock read — and gates everything below that acts on the invoice.
      let wonOwnsInvoice = false;
      const writeWonFinal = async (trx) => {
        const fresh = await trx('payments').where({ id: payment.id }).forUpdate().first();
        await trx('payments').where({ id: payment.id }).update({
          status: 'paid',
          metadata: JSON.stringify({ ...parsePaymentMeta(fresh), dispute_id: dispute.id, dispute_final: status }),
        });
      };
      if (invoice) {
        await db.transaction(async (trx) => {
          // Lock + re-read FIRST and run the replacement-owner guard on the
          // locked row: a replacement card payment can settle between the
          // read above and here, and flipping it back to the disputed PI (or
          // adding the old surcharge to ITS total) would be a money error.
          const lockedWonInvoice = await trx('invoices').where({ id: invoice.id }).forUpdate().first();
          await writeWonFinal(trx);
          const lockedPi = lockedWonInvoice?.stripe_payment_intent_id ? String(lockedWonInvoice.stripe_payment_intent_id) : null;
          wonOwnsInvoice = !!lockedWonInvoice && (!lockedPi || (!!wonDisputedPi && lockedPi === wonDisputedPi));
          // Only restore when no REPLACEMENT payment owns the invoice: after
          // dispute.created reopened it, the customer may have re-paid with
          // a new PI (now paid or processing). Marking that invoice paid
          // here would double-settle it while the replacement still
          // collects. The reopen path cleared the PI, so a null PI means
          // the dispute still owns it.
          if (!lockedInvoiceOwedToWonDispute(lockedWonInvoice, wonDisputedPi)) {
            logger.warn(`[stripe-webhook] dispute ${dispute.id} won: invoice ${invoice.id} not restored (status ${lockedWonInvoice?.status}, PI ${lockedWonInvoice?.stripe_payment_intent_id || 'none'})`);
            return;
          }
          // One transaction with the surcharge put-back (B05): the invoice is
          // never paid-again with the surcharge still out of its total.
          await trx('invoices').where({ id: invoice.id }).update({
            status: 'paid',
            paid_at: new Date().toISOString(),
            // The paid state again: the hand parts the reopen gave back are folded into the settled total once more.
            amount_paid: 0,
            // Restore the linkage the reopen cleared — the disputed PI's
            // funds are what settle this invoice again.
            stripe_payment_intent_id: payment.stripe_payment_intent_id || null,
            stripe_charge_id: payment.stripe_charge_id || null,
          });
          await reinstateCardSurchargeOnWonInvoice(trx, { invoice: lockedWonInvoice, payment });
        });
      } else {
        await db.transaction(writeWonFinal);
      }
      if (payment.statement_id) {
        await restoreStatementCascadeForDispute(payment.statement_id, payment.stripe_payment_intent_id);
      }
      // Restored settlement completes any plan created while the dispute had
      // the invoice reopened (codex r8 P1). Runs for the ALREADY-restored
      // disputed-PI shape too, not only after this pass's own restore (codex
      // r13 P1): the restore and the plan flip are separate autocommit
      // writes, so a prior delivery may have committed the restore and
      // failed the flip — redelivery then sees status='paid' under the
      // disputed PI and must still repair it. Throwing + idempotent. Keyed on
      // the LOCKED ownership above, so an invoice a replacement payment now
      // owns is left to that payment's own settlement.
      if (invoice && wonOwnsInvoice) {
        await require('../services/payment-plans').completeActivePlansForInvoice(invoice.id);
      }
      // Annual-prepay sync on the restored money: a paid PREPAY invoice
      // re-activates its dispute-suspended term (payment_pending → active)
      // and re-runs the pending-window reconcile, so visits that billed
      // per-application during the dispute settle/credit against the
      // annual; a paid VISIT invoice re-enters the pending-window hook to
      // resolve a slice the activation left in-flight. Fresh read — the
      // restore above (or a replacement payment) decides the status this
      // sync sees. Idempotent; no .catch (critical-write discipline).
      if (invoice) {
        const freshWonInvoice = await db('invoices').where({ id: invoice.id }).first();
        if (freshWonInvoice) {
          await require('../services/annual-prepay-renewals')
            .syncTermForInvoicePayment(freshWonInvoice);
          await reconcileSetupFeeAlertsForInvoices([freshWonInvoice]);
        }
      }
    } else if (status === 'lost') {
      // Money is gone for good. Set status explicitly — Stripe does not
      // guarantee dispute.created arrived first, so don't assume the
      // row is already 'disputed'. It stays/becomes 'disputed' (terminal
      // in every succeeded/failed/canceled handler guard — 'failed'
      // would let a late payment_intent.succeeded resurrect the
      // chargeback to paid), and the invoice is reopened idempotently
      // so dunning chases it even when created/closed arrive reversed.
      // updated_at dates the revocation (parentChangedAtSql — Codex #4971
      // r11). Codex #4971 r23 P1: when dispute.created already flipped this
      // row to 'disputed' (and dated it), closing lost must NOT move that
      // date forward — a renewal that settled between the two events would
      // then read as paid BEFORE the change and lose its refund-or-honor
      // alert. Only a lost-closure with no prior created event dates the
      // revocation itself.
      // The final outcome is written on the payment row INSIDE the transaction
      // that holds the invoice lock (invoice -> payment, like dispute.created
      // and the won closure), from a fresh read of the row under its lock — so
      // the three handlers are ordered by that one invoice lock. The statement
      // cascade and the payment-only shape (no invoice) write it alone.
      const lostInvoice = await findInvoiceForDisputeClosure(payment);
      const lostDisputedPi = payment.stripe_payment_intent_id ? String(payment.stripe_payment_intent_id) : null;
      const writeLostFinal = async (trx, extraMeta = null) => {
        const fresh = await trx('payments').where({ id: payment.id }).forUpdate().first();
        const freshMeta = parsePaymentMeta(fresh);
        const priorStatus = String(fresh?.status || '').toLowerCase();
        await trx('payments').where({ id: payment.id }).update({
          status: 'disputed',
          ...(priorStatus === 'disputed' ? {} : { updated_at: new Date() }),
          failure_reason: `Dispute lost — $${amount} returned to customer`,
          metadata: JSON.stringify({ ...freshMeta, dispute_id: dispute.id, dispute_final: status, ...(extraMeta || {}) }),
        });
        return freshMeta;
      };
      // Decided on the LOCKED invoice row inside the transaction, never on the
      // pre-lock read: it gates the term clawback below.
      let lostDisputeOwnedInvoice = false;
      if (lostInvoice) {
        // Gate first (Codex #4971 r4 P1): a closed(lost) that arrives
        // without its created event reopens a PAID invoice here, revoking a
        // termite parent's paid evidence when this is its prepay invoice.
        await db.transaction(async (trx) => {
          await require('../services/annual-prepay-renewals').acquireTermiteGateAtEntry(trx, { invoiceIds: [lostInvoice.id] });
          // Lock + re-read before any write, re-checking ownership (B05): a
          // replacement payment may have settled since the read above. Only
          // reopen when the disputed PI still settles the invoice. Normal
          // flow: dispute.created already reopened it, the customer re-paid
          // with a NEW PI, then closed(lost) lands days later — that newly
          // paid invoice must not be flipped back to overdue.
          const lockedLostInvoice = await trx('invoices').where({ id: lostInvoice.id }).forUpdate().first();
          const stillBacks = lockedInvoiceStillBacksDispute(lockedLostInvoice, lostDisputedPi);
          // Persist the invoice binding (mirrors dispute-created) in the same
          // write as the final outcome: the reopen below clears the invoice's
          // PI, so a Stripe retry of THIS event can only re-find the invoice
          // — and re-run the prepay claw-back sync — through the metadata.
          const freshMeta = await writeLostFinal(trx, stillBacks ? { dispute_invoice_id: lostInvoice.id } : null);
          if (stillBacks) {
            await trx('invoices').where({ id: lostInvoice.id }).update({
              status: 'overdue',
              paid_at: null,
              // Hand part payments still received come off what is owed again (closed(lost) can arrive before created).
              amount_paid: handPartsPaidSql(trx, lostInvoice.id),
              // Same PI-linkage clear as dispute-created: a lingering
              // non-canceled intent blocks the pay page / card-on-file
              // re-collection paths with "payment already in progress".
              stripe_payment_intent_id: null,
              stripe_charge_id: null,
            });
            // B05: same surcharge take-back as dispute-created (idempotent —
            // created normally did it already).
            await removeCardSurchargeFromReopenedInvoice(trx, { invoice: lockedLostInvoice, payment });
          } else {
            logger.warn(`[stripe-webhook] dispute ${dispute.id} lost: invoice ${lostInvoice.id} not reopened (status ${lockedLostInvoice?.status}, PI ${lockedLostInvoice?.stripe_payment_intent_id || 'none'}, disputed PI ${lostDisputedPi})`);
          }
          lostDisputeOwnedInvoice = stillBacks || (!!lockedLostInvoice
            && !lockedLostInvoice.stripe_payment_intent_id
            && String(lockedLostInvoice.status || '').toLowerCase() === 'overdue'
            && freshMeta.dispute_invoice_id === lostInvoice.id);
        });
      } else {
        await db.transaction((trx) => writeLostFinal(trx));
      }
      // Statement: ensure the cascade is reversed (idempotent — created already
      // did it, but closed(lost) can arrive without a created event).
      if (payment.statement_id) await reverseStatementCascadeForDispute(payment.statement_id, payment.stripe_payment_intent_id, 'dispute.lost');
      // Annual-prepay claw-back: lost = the money is gone for good — the
      // same semantics as a full refund. Run the refund-shaped sync
      // whenever the DISPUTED payment (not a replacement) backed the
      // invoice: on first delivery the PI still matches or the invoice sits
      // reopened ('overdue') under this dispute's recorded binding; on a
      // Stripe retry after the PI-clear above, the metadata binding decides.
      // A replacement-paid invoice never matches either arm — its coverage
      // is backed by real money and must survive. For a PREPAY invoice this
      // cancels the term (stamps cleared, coverage-settled invoices
      // reopened, pending-window credits reversed, billing mode restored);
      // for a VISIT invoice the pending-window hook reverses that visit's
      // slice credit. Idempotent; no .catch (critical-write discipline).
      if (lostDisputeOwnedInvoice) {
        await require('../services/annual-prepay-renewals')
          .syncTermForInvoicePayment({ id: lostInvoice.id, status: 'refunded', paid_at: null });
        await reconcileSetupFeeAlertsForInvoices([lostInvoice]);
      }
    }
  }

  // Appointment-fee pre-settlement dispute marker closed WON (Codex #3153
  // r18 P1): the funds are reinstated but the acknowledged succeeded event
  // will never retry \u2014 flip the marker settleable and re-run idempotent
  // settlement so the retained fee gets its paid invoice + receipt.
  if (['won', 'warning_closed'].includes(status) && dispute.payment_intent) {
    // NO catch around the re-settlement itself (Codex #3153 r19 P1): a
    // failure must propagate so the event is retried — acknowledging it
    // would permanently strand the reinstated fee without its invoice.
    let feeRow = await db('payments').where({ stripe_payment_intent_id: dispute.payment_intent }).first('id', 'status', 'metadata');
    if (!feeRow) {
      // WON delivered before BOTH created and succeeded (Codex #3153 r21
      // P1): identify the lane from trusted PI metadata and persist the
      // final state under the fee lock — otherwise a late created event
      // writes a permanently 'disputed' marker, or a late created after
      // settlement reopens the paid invoice (no dispute_final on record).
      const wonPi = await require('../services/stripe').retrievePaymentIntent(dispute.payment_intent);
      if (wonPi?.metadata?.purpose === 'appointment_card_no_show_fee') {
        await db.transaction(async (trx) => {
          await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`appointment_card_no_show_fee:${dispute.payment_intent}`]);
          const rowInLock = await trx('payments').where({ stripe_payment_intent_id: dispute.payment_intent }).first('id', 'metadata');
          if (rowInLock) {
            // Settlement (or a created-event marker) won the lock race
            // (Codex #3153 r24 P1): the closure must still leave its
            // final-state fence — returning unstamped would let a delayed
            // created event mark the reinstated payment disputed and
            // reopen its invoice. Stamp under the same lock; the post-txn
            // re-read below picks up marker rows for the settle flip.
            let appearedMeta = {};
            try {
              appearedMeta = rowInLock.metadata ? (typeof rowInLock.metadata === 'string' ? JSON.parse(rowInLock.metadata) : rowInLock.metadata) : {};
            } catch { appearedMeta = {}; }
            await trx('payments').where({ id: rowInLock.id }).update({
              metadata: JSON.stringify({
                ...appearedMeta,
                dispute_id: dispute.id,
                dispute_final: status,
              }),
            });
            return;
          }
          await trx('payments').insert({
            customer_id: wonPi.metadata?.waves_customer_id || null,
            processor: 'stripe',
            payment_date: etDateString(),
            amount: (Number(dispute.amount) || 0) / 100,
            status: 'paid',
            stripe_payment_intent_id: dispute.payment_intent,
            stripe_charge_id: chargeId,
            metadata: JSON.stringify({
              purpose: 'appointment_card_no_show_fee',
              pre_settlement_dispute: true,
              dispute_id: dispute.id,
              dispute_final: status,
            }),
          });
        });
        feeRow = await db('payments').where({ stripe_payment_intent_id: dispute.payment_intent }).first('id', 'status', 'metadata');
      }
    }
    let feeMeta = {};
    try {
      feeMeta = feeRow && feeRow.metadata ? (typeof feeRow.metadata === 'string' ? JSON.parse(feeRow.metadata) : feeRow.metadata) : {};
    } catch { feeMeta = {}; }
    if (feeMeta.purpose === 'appointment_card_no_show_fee' && feeMeta.pre_settlement_dispute === true && !feeMeta.invoice_id) {
      // Flip the marker settleable UNDER the fee lock, stamping the final
      // state (Codex #3153 r22 P1) — a racing created event re-reads
      // dispute_final under the same lock and skips instead of reopening.
      await db.transaction(async (trx) => {
        await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`appointment_card_no_show_fee:${dispute.payment_intent}`]);
        const rowInLock = await trx('payments').where({ id: feeRow.id }).first('id', 'status', 'metadata');
        if (!rowInLock) return;
        let lockedMeta = {};
        try {
          lockedMeta = rowInLock.metadata ? (typeof rowInLock.metadata === 'string' ? JSON.parse(rowInLock.metadata) : rowInLock.metadata) : {};
        } catch { lockedMeta = {}; }
        await trx('payments').where({ id: rowInLock.id }).update({
          ...(String(rowInLock.status || '').toLowerCase() === 'disputed' ? { status: 'paid' } : {}),
          metadata: JSON.stringify({ ...lockedMeta, dispute_id: dispute.id, dispute_final: status }),
        });
      });
      const { resettleAppointmentFeeFromPi } = require('../services/appointment-card-request');
      await resettleAppointmentFeeFromPi(dispute.payment_intent);
    }
  }

  try {
    await NotificationService.notifyAdmin(
      'dispute',
      `Dispute ${status}: $${amount}`,
      `Dispute on charge ${chargeId} closed as ${status}.`,
      { icon: status === 'won' ? '\u2705' : '\u274C', link: '/admin/invoices', metadata: DISPUTE_OUTCOME_META },
    );
  } catch { /* non-critical */ }
}

/**
 * charge.dispute.funds_withdrawn / funds_reinstated — Cash flow visibility only.
 */
async function handleDisputeFunds(dispute, eventType) {
  const direction = eventType.endsWith('withdrawn') ? 'withdrawn' : 'reinstated';
  const amount = (dispute.amount / 100).toFixed(2);
  logger.info(`[stripe-webhook] Dispute funds ${direction}: $${amount} on ${dispute.id}`);
}

/**
 * mandate.updated — a bank authorization was revoked or rejected ('inactive').
 *
 * It ends ONE bank account's authorization, so it turns Auto Pay off only for a
 * customer whose Auto Pay is using that bank. A customer who pays by card, or by
 * another bank, keeps Auto Pay: turning it off here skipped their next charge.
 * The revoked bank row itself is always blocked for charging and re-selection.
 *
 * Nothing is caught: a failed write escapes to the dispatcher, which answers 500
 * so Stripe delivers the event again. Every write is safe to repeat.
 */
async function handleMandateUpdated(mandate) {
  const pmId = typeof mandate.payment_method === 'string' ? mandate.payment_method : mandate.payment_method?.id;
  logger.info(`[stripe-webhook] Mandate updated: ${mandate.id} status=${mandate.status} pm=${pmId}`);
  // Stripe also reports a one-payment mandate 'inactive' once it has been used.
  // That is not a revocation.
  if (mandate.status !== 'inactive' || mandate.type === 'single_use' || !pmId) return;

  const disabled = [];
  await db.transaction(async (trx) => {
    // CUSTOMER rows first, then the method rows: the order every Auto Pay
    // mutation takes (see handlePaymentMethodDetached).
    const owners = await trx('payment_methods').where({ stripe_payment_method_id: pmId }).select('customer_id');
    const customerIds = [...new Set(owners.map((r) => r.customer_id))].sort();
    for (const customerId of customerIds) {
      await trx('customers').where({ id: customerId }).forUpdate().first('id');
    }
    const rows = await trx('payment_methods')
      .where({ stripe_payment_method_id: pmId })
      .forUpdate()
      .select('id', 'customer_id');
    for (const row of rows) {
      if (await revokeBankRow(trx, row, { mandateId: mandate.id, pmId })) disabled.push(row.customer_id);
    }
  });
  for (const customerId of disabled) {
    logger.warn(`[stripe-webhook] ACH mandate revoked for customer ${customerId} — autopay disabled`);
  }
}

// Returns true when the revoked bank was the one Auto Pay was using.
async function revokeBankRow(trx, row, { mandateId, pmId }) {
  // Read before the row below is blocked: a blocked row is no longer selectable.
  const inCharge = (await require('../services/autopay-eligibility')
    .getAutopaySelectedMethodIds({ id: row.customer_id }, trx, { rethrow: true })).includes(String(row.id));
  await trx('payment_methods').where({ id: row.id }).update({ ach_status: 'verification_failed', autopay_enabled: false });
  if (!inCharge) return false;
  await trx('customers').where({ id: row.customer_id }).update({ ach_status: 'revoked', autopay_enabled: false });
  // The event commits with the state, as in handlePaymentMethodDetached.
  await require('../services/autopay-log').logAutopay(row.customer_id, 'autopay_disabled', {
    paymentMethodId: row.id,
    details: { source: 'ach_mandate_revoked', stripe_payment_method_id: pmId, stripe_mandate_id: mandateId },
    db: trx,
    required: true,
  });
  return true;
}

/**
 * setup_intent.setup_failed — Bank verification failed (wrong micro-deposits, etc.)
 */
async function handleSetupIntentFailed(setupIntent, eventId) {
  const reason = setupIntent.last_setup_error?.message || 'Unknown';
  logger.warn(`[stripe-webhook] SetupIntent failed: ${setupIntent.id} — ${reason}`);

  // Portal ACH lane (Codex #2706 r3): a failed micro-deposit verification
  // must move the durable pending row OUT of pending — otherwise the
  // portal shows "Verification pending — watch for two small deposits"
  // forever with no failure state or retry path. Matched on the persisted
  // SetupIntent id; only pending rows flip (a verified row is never
  // demoted by a stale/duplicate failure event).
  // The write is NOT caught (Codex r5): swallowing it acks the event and
  // Stripe never retries, stranding the row in pending — let it bubble so
  // the dispatcher 500s and the retry re-runs this idempotent update. It
  // runs BEFORE the SMS so a retry can't double-text.
  const failedPmId = typeof setupIntent.payment_method === 'string'
    ? setupIntent.payment_method
    : setupIntent.payment_method?.id;
  const rowFilter = failedPmId
    ? { stripe_payment_method_id: failedPmId }
    : { stripe_setup_intent_id: setupIntent.id };
  await db('payment_methods')
    .where(rowFilter)
    .whereIn('method_type', ['ach', 'us_bank_account'])
    .where({ ach_status: 'pending_verification' })
    .update({ ach_status: 'verification_failed' });

  try {
    const customerId = setupIntent.metadata?.waves_customer_id;
    if (customerId) {
      const customer = await db('customers').where({ id: customerId }).first();
      // Phone-less customers with an explicit Email/App billing selection
      // still reach sendBillingSms — see the ACH-failure notice above.
      if (customer?.id) {
        const body = await renderRequiredSmsTemplate('bank_verification_failed', {
          first_name: customer.first_name || 'there',
          billing_url: `${publicPortalUrl()}/?tab=billing`,
        }, {
          workflow: 'bank_verification_failed',
          entity_type: 'setup_intent',
          entity_id: setupIntent.id,
        });
        const smsResult = await sendBillingSms(
          customer,
          body,
          {
            original_message_type: 'bank_verification_failed',
            stripe_setup_intent_id: setupIntent.id,
            ...(eventId ? { stripe_event_id: eventId } : {}),
            // Customer linkage for the deferred-replay recheck: a night-
            // held copy of this notice must suppress at 8 AM if the
            // customer added/verified a replacement bank method overnight
            // — "verification failed" after the portal shows a verified
            // method reads broken. (sms_log.customer_id exists on the
            // queued row, but the executor hands rechecks METADATA only.)
            waves_customer_id: customer.id,
          },
          // SetupIntents are minted only by the customer's own add/verify
          // bank flow — no machine mints them — so the notice is always
          // customer-initiated.
          { customerInitiated: true }
        );
        if (!smsResult.sent) {
          logger.warn(`[stripe-webhook] Setup-failed SMS blocked/failed for customer ${customer.id}: ${smsResult.code || smsResult.reason || 'unknown'}`);
        }
      }
    }
  } catch (err) {
    if (err?.code === 'BILLING_NOTICE_ENQUEUE_FAILED') throw err;
    /* non-critical otherwise */
  }
}

async function resolveMirrorInvoiceScope(paymentIntent, piId) {
  const metadata = paymentIntent?.metadata || {};
  const anchorMetaId = metadata.waves_invoice_id || null;
  const { parseCombinedAllocation, isCombinedPiMetadata } = require('../services/pay-combined');
  let allocation = null;
  if (isCombinedPiMetadata(metadata)) {
    try {
      allocation = parseCombinedAllocation(metadata);
    } catch (allocErr) {
      throw Object.assign(new Error(`Unreadable combined allocation on PI ${piId}: ${allocErr.message}`), {
        code: 'COMBINED_ALLOCATION_UNREADABLE',
      });
    }
  }
  const piRows = await db('invoices')
    .where({ stripe_payment_intent_id: piId })
    .select('id', 'scheduled_service_id');
  const rows = Array.isArray(piRows) ? piRows : [];
  const rawIds = [anchorMetaId, ...(allocation || []).map((a) => a.invoiceId), ...rows.map((r) => r.id)];
  const mirrorInvoiceIds = [...new Set(rawIds.filter(Boolean).map(String))];
  let anchorRow = anchorMetaId
    ? rows.find((r) => String(r.id) === String(anchorMetaId)) || null
    : rows[0] || null;
  if (!anchorRow && anchorMetaId) {
    anchorRow = await db('invoices').where({ id: anchorMetaId }).first('id', 'scheduled_service_id');
  }
  return {
    mirrorInvoiceId: anchorRow?.id || anchorMetaId || null,
    mirrorScopeSsId: anchorRow?.scheduled_service_id || null,
    mirrorInvoiceIds,
  };
}

// Shared locked enrollment fence for payment_intent.succeeded save-card mirror
// and setup_intent.succeeded covered_capture (billing lock order: invoice(s)
// sorted by id → customer → packet/visit SHARE). Refuses consent + Auto Pay
// enrollment when any covered invoice moved to a chemical-review hold or
// third-party payer between intent mint and webhook delivery.
async function webhookInvoiceRefusesEnrollment(trx, invoiceId, customerId, { extraInvoiceIds = [] } = {}) {
  const ids = [...new Set([
    ...(invoiceId ? [String(invoiceId)] : []),
    ...(Array.isArray(extraInvoiceIds) ? extraInvoiceIds.map((id) => String(id)) : []),
  ].filter(Boolean))].sort();
  const liveInvs = ids.length
    ? await trx('invoices').whereIn('id', ids).orderBy('id', 'asc').forUpdate().select('id', 'scheduled_send_error')
    : [];
  if (customerId) {
    const cq = trx('customers').where({ id: customerId }).forUpdate();
    if (typeof cq.noWait === 'function') {
      await cq.noWait().first('id');
    } else {
      await cq.first('id');
    }
  }
  const { invoiceHeldForChemicalReview } = require('../services/invoice-helpers');
  if (liveInvs.some((inv) => invoiceHeldForChemicalReview(inv))) {
    return true;
  }
  const { invoicePayerOwnedNow } = require('../services/visit-completion-packets');
  for (const id of ids) {
    if (await invoicePayerOwnedNow(id, trx)) return true;
  }
  return false;
}

module.exports = router;
// Exposed for unit tests.
module.exports._resolveMirrorInvoiceScope = resolveMirrorInvoiceScope;
module.exports._webhookInvoiceRefusesEnrollment = webhookInvoiceRefusesEnrollment;
module.exports._handleRefundFailed = handleRefundFailed;
module.exports._handleMandateUpdated = handleMandateUpdated;
module.exports._handlePaymentMethodAutomaticallyUpdated = handlePaymentMethodAutomaticallyUpdated;
module.exports._withDisputeRenewalGate = withDisputeRenewalGate;
module.exports._handleDisputeCreated = handleDisputeCreated;
module.exports._handleDisputeClosed = handleDisputeClosed;
module.exports._handleChargeRefunded = handleChargeRefunded;
module.exports._resolveRefundIdForCharge = resolveRefundIdForCharge;
module.exports._handleSetupIntentSucceeded = handleSetupIntentSucceeded;
module.exports._handleSetupIntentFailed = handleSetupIntentFailed;
module.exports._resolveOrphanSucceededPaymentIntentIfSettled = resolveOrphanSucceededPaymentIntentIfSettled;
module.exports._handlePaymentIntentFailed = handlePaymentIntentFailed;
module.exports._handlePaymentIntentCanceled = handlePaymentIntentCanceled;
module.exports._dispatchAchProcessingAcknowledgment = dispatchAchProcessingAcknowledgment;
module.exports._isMachineInitiatedPaymentIntent = isMachineInitiatedPaymentIntent;
module.exports._isCustomerInitiatedPaymentIntent = isCustomerInitiatedPaymentIntent;
module.exports.sweepUnacknowledgedAchProcessingAcks = sweepUnacknowledgedAchProcessingAcks;
module.exports._handleAchFailure = handleAchFailure;
module.exports._resetAchFailureStateForSucceededIntent = resetAchFailureStateForSucceededIntent;
module.exports._armMonthlyAutopayRetryForAsyncFailure = armMonthlyAutopayRetryForAsyncFailure;
module.exports._handlePaymentIntentSucceeded = handlePaymentIntentSucceeded;
module.exports._handleSetupIntentSucceeded = handleSetupIntentSucceeded;
module.exports._sendBillingSms = sendBillingSms;
module.exports._handlePaymentIntentRequiresAction = handlePaymentIntentRequiresAction;
