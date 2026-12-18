const db = require('../models/db');
const logger = require('./logger');
const { insertHealthAlert: insertFencedHealthAlert } = require('./health-alert-insert');
const { REPLAY_HOLD_CODES, isReplayHold } = require('./messaging/billing-channel-routing');
const { sendCustomerMessage } = require('./messaging/send-customer-message');
const { logAutopay } = require('./autopay-log');
const { etParts, etDateString, addETDays } = require('../utils/datetime-et');
const smsTemplatesRouter = require('../routes/admin-sms-templates');
const BillingRetryEmail = require('./billing-retry-email-obligation');
const AccountMembershipEmail = require('./account-membership-email');
const AnnualPrepayRenewals = require('./annual-prepay-renewals');
const { resolveBillingLane } = require('./billing-lane');
const {
  REASONS: RETRY_REASONS,
  DISPOSITIONS: RETRY_DISPOSITIONS,
  loadRetryContext,
  armedRetryQuery,
  classifyFailedPaymentRetry,
  hasUnresolvedSiblingStripeOutcome,
  deriveMonthlyChargeIdempotencyKey,
  findCollectedMonthlyPayment,
  monthlyAttemptHasRecovery,
} = require('./retry-collectibility');
const { isEnabled } = require('../config/feature-gates');
const { isCollectionHoldRefusal } = require('./collections/collection-hold');
const { withRunBudget } = require('./spend-write-guard');
const {
  RETRY_POLICY_LOOKUP_FAILED,
  RETRY_POLICY_RESCHEDULED,
  guardPreChargeRetryPolicy,
  graceAnchorForPayment,
  planRetrySchedule,
  evaluateRetryFailure,
  buildFinalFailureCopy,
} = require('./autopay-retry-guards');

/**
 * Billing Cron Service
 *
 * processMonthlyBilling() — Run on the 1st of each month at 8 AM
 * processPaymentRetries() — Run daily at 10 AM
 *
 * Hook these into server/services/scheduler.js:
 *   cron.schedule('0 8 1 * *', () => BillingCron.processMonthlyBilling());
 *   cron.schedule('0 10 * * *', () => BillingCron.processPaymentRetries());
 */

// Retry schedule: Day 1 → retry Day 3, Day 3 → retry Day 5
const RETRY_DELAYS_DAYS = [2, 2]; // cumulative: +2, +2 more

const { isBillingDayMatch } = require('./billing-helpers');
const DuesEligibility = require('./monthly-dues-eligibility');
const { withCustomerBillingLock } = require('../utils/customer-billing-lock');
const { billingChannelAllowed } = require('./billing-delivery-channels');

async function paymentIssueEmailChoice(customerId) {
  try {
    const prefs = await db('notification_prefs').where({ customer_id: customerId }).first();
    return billingChannelAllowed(prefs || {}, 'payment_issue', 'email');
  } catch {
    return undefined;
  }
}

async function sendCustomerBillingSms({ customer, body, purpose = 'billing', messageType, entryPoint, paymentId, attemptPaymentId, retryCount = 0, hasEmailLeg = false }) {
  const metadata = { original_message_type: messageType, billing_mode_at_send: resolveBillingLane(customer).mode,
    billingDeliveryCategory: purpose === 'payment_failure' ? 'payment_issue'
      : purpose === 'payment_receipt' ? 'payment_receipt' : 'billing',
    ...(hasEmailLeg ? { hasEmailLeg: true } : {}),
    ...(attemptPaymentId
      ? { notificationEventKey: `payment-problem:attempt:${attemptPaymentId}:${messageType}` }
      : paymentId
        ? { notificationEventKey: `payment:${paymentId}:${messageType}` }
        : {}),
  };
  const sendResult = await sendCustomerMessage({
    to: customer.phone,
    body,
    channel: 'sms',
    audience: 'customer',
    purpose,
    customerId: customer.id,
    entryPoint,
    // RESOLVED lane AT SEND TIME (codex #3607 r2 + r5) — see autopay-sms-digest.js.
    metadata,
    ...(hasEmailLeg ? { hasEmailLeg: true } : {}),
  });
  if (purpose === 'payment_failure' && paymentId && attemptPaymentId && !sendResult.sent
    && REPLAY_HOLD_CODES.includes(sendResult.code)
    && sendResult.deferred && sendResult.nextAllowedAt) {
    await db('sms_log').insert({
      customer_id: customer.id, direction: 'outbound',
      from_phone: require('../config/twilio-numbers').getOutboundNumber(), to_phone: customer.phone,
      message_body: body, message_type: messageType, status: 'scheduled',
      scheduled_for: new Date(sendResult.nextAllowedAt),
      metadata: JSON.stringify({ ...metadata, entry_point: 'billing_failure_deferred',
        payment_id: paymentId, attempt_payment_id: attemptPaymentId, retry_count: retryCount,
        customer_id: customer.id, replay_purpose: 'payment_failure', original_block_code: sendResult.code,
        refresh_customer_phone: true, resolve_from_by_customer: true,
      }),
    });
    return { ...sendResult, scheduled: true };
  }
  // A receipt (payment_receipt) send hits the same explicit-router holds a
  // failure notice does — a quiet-hours window, an unresolved App/Email
  // suppression lookup, a mid-dispatch preference change — but by the time
  // the caller catches the throw the payment already settled, so losing the
  // receipt here loses it for good (#4843 r7). Schedule a replay the same
  // way payment_failure does instead of throwing. No attemptPaymentId for a
  // receipt (there is no failed-attempt row to correlate), so the event key
  // stays payment:${paymentId}:${messageType} — the same key an already-
  // accepted Email/App leg registered, so the replay dedupes onto it rather
  // than re-fanning a leg that already delivered.
  if (purpose === 'payment_receipt' && paymentId && isReplayHold(sendResult) && sendResult.nextAllowedAt) {
    await db('sms_log').insert({
      customer_id: customer.id, direction: 'outbound',
      from_phone: require('../config/twilio-numbers').getOutboundNumber(), to_phone: customer.phone || '', // NOT NULL; a phone-less receipt replays via replayWithoutPhone
      message_body: body, message_type: messageType, status: 'scheduled',
      scheduled_for: new Date(sendResult.nextAllowedAt),
      metadata: JSON.stringify({ ...metadata,
        notificationEventKey: sendResult.notificationEventKey || metadata.notificationEventKey,
        entry_point: 'billing_receipt_deferred',
        // No customer_id here: a customer merge repoints sms_log.customer_id
        // and payments.customer_id but can't rewrite this JSON, and the
        // scheduler prefers a metadata customer_id over the row's.
        payment_id: paymentId, replay_purpose: 'payment_receipt',
        original_block_code: sendResult.code,
        refresh_customer_phone: true, resolve_from_by_customer: true,
        // Always stamped: a receipt may be Email/App only, and a phone that
        // is gone at replay time must not park it. The registry entry opts
        // in (replayWithoutPhone) and its dispatch is a pass-through.
        requires_registered_dispatch: true,
      }),
    });
    return { ...sendResult, scheduled: true };
  }
  if (sendResult.blocked || sendResult.sent === false) {
    throw new Error(`billing SMS blocked: ${sendResult.code || sendResult.reason || 'unknown'}`);
  }
  return sendResult;
}

// An owner alert for one of this run's money exceptions (services/owner-alerts.js). Each was a text to the
// owner's phone that reached nobody since about 2026-09-01: twilio.js turns an owner-phone internal_alert into
// a bell trigger the bell policy denylists. `key` is the record the alert is about (one row per key). Never
// throws: a failed alert must not stop the billing run.
async function alertOwner(kind, customer, { actions, why, text, key }) {
  try {
    const { fullName, fitAction } = require('./admin-alert-names');
    const customerId = String(customer?.id || '');
    const name = fullName(customer) || 'a customer';
    await require('./owner-alerts').recordOwnerAlert(kind, {
      action: fitAction('Billing', name, actions),
      why,
      link: `/admin/customers?customerId=${encodeURIComponent(customerId)}`,
      subject: { type: 'customer', id: customerId },
      text: text(name),
      dedupeKey: `owner-alert:${kind}:${key}`,
      itemKeys: [String(key)],
      metadata: { customerId: customer?.id },
    });
  } catch (err) {
    logger.error(`[billing-cron] ${kind} owner alert failed: ${err.message}`);
  }
}

// Dollars for an owner alert ("$55.30"); the amount fields here arrive as numbers or numeric strings.
const alertDollars = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? `$${n.toFixed(2)}` : 'an unknown amount';
};

// A charge Stripe took that our ledger missed (the monthly run and the retry ladder).
function alertUnrecordedCharge(customer, err, source) {
  return alertOwner('charge-unrecorded', customer, {
    actions: [(who) => `reconcile ${who}'s unrecorded charge`, (who) => `reconcile ${who}'s charge`],
    why: `Stripe took ${alertDollars(err.amount)} but our records do not show it, so do not charge again.`,
    text: (name) => `Stripe orphan charge (${source}): ${name} — ${alertDollars(err.amount)} charged via PI ${err.stripePaymentIntentId} but not in our DB. Reconcile via stripe_orphan_charges. Do not retry.`,
    key: err.stripePaymentIntentId || `${customer?.id}:${etDateString()}`,
  });
}

const BILLING_PORTAL_URL = 'https://portal.wavespestcontrol.com/?tab=billing';

/**
 * Resolve the dollar figure for an autopay SMS.
 *
 * All five autopay templates render a literal '$' immediately before
 * {amount} ("your payment of ${amount}"), so this must return a BARE
 * "NN.NN" — never a pre-formatted "$12.34", which would send "$$12.34".
 *
 * Every call site passed the literal string 'your payment' into that slot,
 * which sent "your payment of $your payment" to 14 real customers on
 * 2026-06-01 (13 autopay_charge_failed, 1 autopay_charge_success). The
 * amount was already in scope at every one of them.
 *
 * ONE operand, deliberately — no fallback chain. The only acceptable value
 * is the authoritative payments-row amount for the EXACT attempt the message
 * describes: paymentResult.amount for a successful charge,
 * err.paymentRecord.amount for a declined one, newPayment.amount for a
 * successful retry. Every plausible fallback misstates it. customer
 * .monthly_rate and baseAmount are pre-surcharge, so a card customer would
 * be quoted less than Stripe took; the original payment.amount carries the
 * OLD tender's gross, so a card-to-ACH switch between retries quotes a
 * figure Stripe never saw. AGENTS.md requires the displayed amount, the
 * PaymentIntent and the payments row to agree to the cent, and that rule
 * does not stop at the screen.
 *
 * Returns null when the value is unusable, which callers MUST treat as "do
 * not send". A text reading "$NaN" is worse than silence, and so is a
 * confidently wrong dollar figure — a payments row with no amount is a data
 * problem that deserves the error log the callers' catch already writes.
 */
function resolveSmsAmount(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = typeof value === 'number' ? value : parseFloat(value);
  if (!Number.isFinite(num) || num < 0) return null;
  return num.toFixed(2);
}

// Render customer billing SMS from the editable template table.
// Returns null (without throwing) when the template row is intentionally
// disabled (is_active === false, e.g. autopay_* texts kept off per owner
// ruling 2026-09-26). Missing rows, unresolved placeholders, and render
// exceptions still throw so genuine defects are logged as errors.
async function renderTemplate(templateKey, vars, context = {}) {
  let inactive = false;
  try {
    if (typeof smsTemplatesRouter.getTemplate === 'function') {
      const body = await smsTemplatesRouter.getTemplate(
        templateKey,
        vars,
        context,
        { onInactive: () => { inactive = true; } },
      );
      if (body && !body.includes('{first_name}')) return body;
    }
  } catch (err) {
    throw new Error(`SMS template ${templateKey} could not be rendered: ${err.message}`);
  }
  if (inactive) return null;
  throw new Error(`SMS template ${templateKey} is missing or inactive`);
}

// Shared guard for the five autopay SMS sites: skip quietly when renderTemplate
// returned null for an intentionally inactive template (owner ruling 2026-09-26).
async function sendBillingSmsIfRendered(params) {
  if (params.body === null) {
    logger.info(`[billing-cron] Skipping ${params.messageType} SMS (template inactive) for customer id=${params.customer.id}`);
    return { sent: false, skipped: true, reason: 'template_inactive' };
  }
  return sendCustomerBillingSms(params);
}

// ---------------------------------------------------------------------------
// processMonthlyBilling collection step (ADMIN-BUG-R11) — the decisions that
// used to sit inline in the customer loop, each one a single question.
// ---------------------------------------------------------------------------

const MONTHLY_LOCK_RETRY_ATTEMPTS = 3;
const MONTHLY_LOCK_RETRY_DELAY_MS = 3000;

// Run fn() under the per-customer collection lock; the lock closes the
// check-then-charge race against charge-now and the retry sweep. Resolves
// to exactly one of { alreadyCollected } | { alreadyAttempted, attemptRecovered }
// | { unresolvedOutcome } | { paymentResult }; a held-elsewhere claim rejects with
// BILLING_CLAIM_HELD_ELSEWHERE for retryOnContention.
// `attemptedSince` is set only by a catch-up run (the billing date it makes
// up). Then a failed or refunded attempt for this month dated that day or
// later resolves to { alreadyAttempted }: the run being made up (or a later
// collector) already tried this card. A catch-up never tries that card again and
// never sends a second decline text or email. attemptRecovered says whether that
// attempt has somewhere to go (monthlyAttemptHasRecovery: armed for the retry
// sweep, or ended on purpose: superseded, refunded, ambiguous or SCA park,
// ladder exhausted or stopped). A bare failed row (a run killed between charge()
// inserting it and the arming write) has none, so the customer is reported
// unresolved and the bookmark holds.
function collectMonthlyDuesUnderLock(customer, period, attemptedSince = null) {
  return withCustomerBillingLock(customer.id, async () => {
    const existingCharge = await findCollectedMonthlyPayment(customer.id, period);
    if (existingCharge) return { alreadyCollected: existingCharge };

    if (attemptedSince) {
      const attempt = await findCollectedMonthlyPayment(customer.id, period, {
        statuses: ['failed', 'refunded'], withDuesInvoice: false, onOrAfter: attemptedSince,
      });
      if (attempt) {
        const attemptRecovered = await monthlyAttemptHasRecovery(customer.id, period, { onOrAfter: attemptedSince });
        return { alreadyAttempted: attempt, attemptRecovered };
      }
    }

    // Codex round-2 P0: a SIBLING attempt for this SAME obligation
    // (charge-now, or an earlier cron/retry attempt) left an unresolved
    // Stripe outcome — do not charge again until it reconciles.
    const unresolvedOutcome = await hasUnresolvedSiblingStripeOutcome(customer.id, period.monthKey, db);
    if (unresolvedOutcome.blocked) return { unresolvedOutcome };

    // The cohort and lane guards ran on the run-start row, before this lock.
    // A billing-type edit (customer page, Intelligence Bar) or an Auto Pay /
    // service-pause change committed since would otherwise charge dues on a
    // stale lane: re-read the customer under the claim and re-run the shared
    // guards (monthly-dues-eligibility.js) on the fresh row.
    const freshCustomer = await DuesEligibility.applyDuesCohort(db('customers').where('id', customer.id))
      .first(...DuesEligibility.DUES_COHORT_COLUMNS);
    const guardSkip = freshCustomer
      ? (DuesEligibility.autopayGuard(freshCustomer, new Date()) || DuesEligibility.laneGuard(freshCustomer))
      : { event: 'skipped_not_in_dues_cohort' };
    if (guardSkip) return { guardSkip };

    const service = await require('./stripe');
    // Codex round-1 P1: shared attempt-scoped key derivation
    // (retry-collectibility.js) — the SAME source charge-now uses, so
    // whichever of the two collectors attempts a customer's obligation
    // SECOND today always advances past a FIRST attempt's key.
    const idempotencyKey = await deriveMonthlyChargeIdempotencyKey(customer.id, period.monthKey, db);
    let paymentResult;
    try {
      paymentResult = await service.chargeMonthly(customer.id, idempotencyKey);
    } catch (err) {
      // A collections DISPUTE hold (or a failed hold lookup) refused the
      // charge before Stripe: not a failure of the obligation. Surface it as
      // a skip so the caller defers instead of running the failure ladder.
      if (isCollectionHoldRefusal(err)) return { holdSkipped: err };
      throw err;
    }
    return { paymentResult };
  }, {
    // This loop IS the 'billing-monthly' job (scheduler.js wraps
    // processMonthlyBilling in runExclusive('billing-monthly', ...)) —
    // checking that job's own lock here would report it "held" by this
    // very call. 'billing-retries' (a different job) is still checked.
    excludeJobLocks: ['billing-monthly'],
  });
}

// Bounded retry on BILLING_CLAIM_HELD_ELSEWHERE only (the colliding
// operation is a seconds-long deploy-overlap window). Any other error
// propagates untouched. Resolves { ok: true, value } or { ok: false } once
// every attempt was refused.
async function retryOnContention(fn, { attempts, delayMs, label }) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return { ok: true, value: await fn() };
    } catch (err) {
      if (err.code !== 'BILLING_CLAIM_HELD_ELSEWHERE') throw err;
      if (attempt === attempts) break;
      logger.warn(`[billing-cron] ${label} deferred (attempt ${attempt}/${attempts}) — collection lock held elsewhere; retrying shortly`);
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  return { ok: false };
}

// Codex round-1 P1: a bare skip on exhausted lock contention has NO natural
// recovery — isBillingDayMatch only matches once a month. Write a synthetic
// 'failed' row in EXACTLY the shape a real declined charge leaves behind
// (no PI, no amount moved, 'WaveGuard Monthly' marker, billed_month
// stamped) so the 10 AM retry sweep's armedRetryQuery picks it up on its
// very next run and collects through the SAME lock-protected path, plus an
// operator alert. Codex round-3 P1: the row's never-attempted shape
// (metadata.deferred_reason, no PI, retry_count 0, still armed) is what
// GET /api/billing/balance leaves out of the payable balance until the
// sweep actually attempts it.
async function deferMonthlyCollection(customer, monthKey, now) {
  logger.error(`[billing-cron] Monthly charge for customer ${customer.id} could not confirm exclusive collection after ${MONTHLY_LOCK_RETRY_ATTEMPTS} attempts — deferring to the retry sweep; billing_day only recurs next month, so this must not rely on tomorrow's tick alone`);
  let persisted = false;
  try {
    await db('payments').insert({
      customer_id: customer.id,
      status: 'failed',
      payment_date: etDateString(now),
      amount: customer.monthly_rate,
      description: `${customer.waveguard_tier || 'WaveGuard'} WaveGuard Monthly — ${customer.first_name} ${customer.last_name} — DEFERRED (collection lock held elsewhere)`,
      failure_reason: `Could not confirm exclusive collection after ${MONTHLY_LOCK_RETRY_ATTEMPTS} short retries (another process held the same customer's billing lock — expected only during a deploy overlap) — deferred to the retry sweep`,
      retry_count: 0,
      next_retry_at: new Date(),
      metadata: JSON.stringify({ type: 'monthly_autopay', billed_month: monthKey, tier: customer.waveguard_tier || '', deferred_reason: 'lock_contention' }),
    });
    persisted = true;
    // Durably deferred: the retry sweep owns the month now, so no catch-up marker is needed.
    pendingHoldDeferrals.delete(String(customer.id));
  } catch (insertErr) {
    // NOT durably deferred: billing_day recurs only once a month, so the month's dues would
    // be lost. Keep (set) the catch-up marker so tomorrow's daily run treats this customer as
    // due again for the same month, and say so loudly (same handling as a hold deferral).
    logger.error(`[billing-cron] Could not persist deferred-collection retry row for customer ${customer.id} (${monthKey}): ${insertErr.message} — dues NOT durably deferred; marking for catch-up on the next daily run`);
    pendingHoldDeferrals.set(String(customer.id), monthKey);
  }
  await insertHealthAlert(customer.id, persisted ? {
    alert_type: 'billing_collection_deferred',
    severity: 'high',
    title: 'Monthly dues collection deferred — collection lock held elsewhere',
    description: `The daily dues cron could not confirm exclusive collection for this customer after ${MONTHLY_LOCK_RETRY_ATTEMPTS} short retries (another process held the same customer's billing lock the whole time — expected only during a deploy overlap). A retry row was armed for the 10 AM retry sweep to pick up; if it also fails, a "final retry failed" SMS/alert will follow that ladder. Customer 360 "Charge now" can also collect ${monthKey} manually at any time.`,
    trigger_data: JSON.stringify({ billed_month: monthKey, source: 'billing_monthly_cron_lock_contention' }),
  } : {
    alert_type: 'billing_collection_deferred',
    severity: 'high',
    title: 'Monthly dues NOT collected and NOT durably deferred — collection lock held elsewhere',
    description: `The daily dues cron could not confirm exclusive collection for ${monthKey} (another process held the customer's billing lock) and could not write the retry row. The next daily run retries this customer automatically while the app stays up; if it restarts first, collect ${monthKey} from Customer 360 "Charge now".`,
    trigger_data: JSON.stringify({ billed_month: monthKey, source: 'billing_monthly_cron_lock_contention_unpersisted' }),
  }, persisted ? 'Deferred-collection' : 'Lock-defer-unpersisted');
  await logAutopay(customer.id, 'skipped_lock_contention', {
    details: { source: 'autopay', billed_month: monthKey, persisted },
  });
  return persisted;
}

const HOLD_DEFER_PERSIST_ATTEMPTS = 3;
const HOLD_DEFER_PERSIST_DELAY_MS = 250;
// customerId -> billed month whose hold deferral could NOT be written. The
// monthly job only bills on billing_day, so the daily run treats a marked
// customer as due again (same month only) until the deferral persists or the
// month is collected. In-memory: covers a DB blip; a process restart drops it
// (the office bell above names the manual recovery).
const pendingHoldDeferrals = new Map();

// Collections DISPUTE hold (collection-hold.js, B10): the customer disputed a
// bill on a collections call and was told all billing follow-up is on hold,
// so monthly dues are NOT charged — and NOT failed: no payment-failed SMS, no
// autopay_charge_failed, no retry-count burn. Like a lock-contention defer,
// an armed never-attempted row is written so the retry sweep collects the
// month once the office releases the hold (the sweep leaves the row armed
// while the hold is active — see processPaymentRetries). A hold-lookup
// failure defers the same way (fail closed). Idempotent per month: an armed
// row for this obligation is not duplicated on a re-run.
async function deferMonthlyForCollectionHold(customer, monthKey, now, err) {
  logger.warn(`[billing-cron] Monthly charge for customer ${customer.id} deferred — collections hold (${err.code}); collecting after release`);
  // The deferral is "complete" ONLY when the durable retry row exists (already
  // present, or written now). A hold-lookup failure is often a DB outage, in
  // which case this read/insert fails too; billing_day recurs only once a
  // month, so a swallowed failure here would lose the month's dues. Bounded
  // in-tick retry, then surface + leave a marker the next daily run picks up.
  let persisted = false;
  let lastError = null;
  for (let attempt = 1; attempt <= HOLD_DEFER_PERSIST_ATTEMPTS && !persisted; attempt++) {
    try {
      const existing = await db('payments')
        .where({ customer_id: customer.id, status: 'failed' })
        .whereNull('superseded_by_payment_id')
        .whereRaw("metadata->>'billed_month' = ?", [monthKey])
        .whereRaw("metadata->>'deferred_reason' = 'collection_hold'")
        .first('id');
      if (!existing) {
        await db('payments').insert({
          customer_id: customer.id,
          status: 'failed',
          payment_date: etDateString(now),
          amount: customer.monthly_rate,
          // The ordinary monthly description, no hold marker: the retry sweep
          // reuses it verbatim as the Stripe charge's description and the
          // customer portal lists it, so a collected month must read like any
          // other. The hold shows in metadata.deferred_reason + failure_reason.
          description: `${customer.waveguard_tier || 'WaveGuard'} WaveGuard Monthly — ${customer.first_name} ${customer.last_name}`,
          failure_reason: 'Not charged: the customer has an active collections dispute hold. Collected automatically after the office releases the hold.',
          retry_count: 0,
          next_retry_at: new Date(),
          metadata: JSON.stringify({ type: 'monthly_autopay', billed_month: monthKey, tier: customer.waveguard_tier || '', deferred_reason: 'collection_hold' }),
        });
      }
      persisted = true;
    } catch (persistErr) {
      lastError = persistErr;
      if (attempt < HOLD_DEFER_PERSIST_ATTEMPTS) await new Promise((r) => setTimeout(r, HOLD_DEFER_PERSIST_DELAY_MS));
    }
  }
  if (!persisted) {
    logger.error(`[billing-cron] Could not persist collection-hold retry row for customer ${customer.id} (${monthKey}): ${lastError?.message} — dues NOT durably deferred; marking for catch-up on the next daily run`);
    pendingHoldDeferrals.set(String(customer.id), monthKey);
    await insertHealthAlert(customer.id, {
      alert_type: 'billing_collection_deferred',
      severity: 'high',
      title: 'Monthly dues NOT collected and NOT durably deferred — collections hold check failed',
      description: `The daily dues cron could not charge ${monthKey} (a collections hold is active or could not be verified) and could not write the retry row (${lastError?.message}). The next daily run retries this customer automatically while the app stays up; if it restarts first, collect ${monthKey} from Customer 360 "Charge now" once the hold is cleared.`,
      trigger_data: JSON.stringify({ billed_month: monthKey, source: 'billing_monthly_cron_hold_defer_unpersisted', code: err.code }),
    }, 'Hold-defer-unpersisted');
  } else {
    pendingHoldDeferrals.delete(String(customer.id));
  }
  try {
    await logAutopay(customer.id, 'skipped_collection_hold', {
      details: { source: 'autopay', billed_month: monthKey, code: err.code, persisted },
    });
  } catch (logErr) {
    logger.warn(`[billing-cron] skipped_collection_hold log failed for customer ${customer.id}: ${logErr.message}`);
  }
  return persisted;
}

// Codex round-2 P0 + pre-push fallback audit P1: a sibling attempt for this
// obligation left an unresolved Stripe outcome (an orphan charge, or an
// ambiguous no-PI failure) — charging again risks a genuine double
// collection while it is still unverified. Deliberately NO armed retry row:
// a ladder charging again after an operator marks the orphan resolved (no
// ledger row behind it) is the exact double collection the fence prevents.
// An operator alert instead, naming what to reconcile and that "Charge
// now" collects the month afterwards.
async function alertUnresolvedMonthlyOutcome(customer, monthKey, unresolvedOutcome) {
  logger.error(`[billing-cron] Monthly charge for customer ${customer.id} skipped — unresolved Stripe outcome from a sibling attempt (${unresolvedOutcome.reason}); reconcile before any further collection this month`);
  const detail = unresolvedOutcome.detail || {};
  const detailText = [
    detail.stripe_payment_intent_id ? `, PI ${detail.stripe_payment_intent_id}` : '',
    detail.id ? `, record ${detail.id}` : '',
  ].join('');
  await insertHealthAlert(customer.id, {
    alert_type: 'billing_collection_deferred',
    severity: 'high',
    title: 'Monthly dues NOT collected — unresolved Stripe outcome on a prior attempt',
    description: `The daily dues cron skipped ${monthKey} for this customer because a prior charge attempt has an unresolved Stripe outcome (${unresolvedOutcome.reason}${detailText}). Nothing was charged and NO retry is armed. Reconcile that attempt against the Stripe dashboard first — if it did collect this month, record it; if not, Customer 360 "Charge now" collects ${monthKey} manually.`,
    trigger_data: JSON.stringify({
      billed_month: monthKey,
      source: 'billing_monthly_cron_unresolved_outcome',
      reason: unresolvedOutcome.reason,
      stripe_payment_intent_id: detail.stripe_payment_intent_id || null,
      record_id: detail.id || null,
    }),
  }, 'Unresolved-outcome');
  await logAutopay(customer.id, 'skipped_unresolved_outcome', {
    details: { source: 'autopay', billed_month: monthKey, reason: unresolvedOutcome.reason },
  });
}

// Best-effort operator alert: a ledger blip must never abort the collection
// loop, only lose (and log) the bell.
async function insertHealthAlert(customerId, row, label) {
  try {
    await insertFencedHealthAlert({ customer_id: customerId, ...row });
  } catch (alertErr) {
    logger.error(`[billing-cron] ${label} alert creation failed for customer ${customerId}: ${alertErr.message}`);
  }
}

// The day of month a catch-up run bills for ('YYYY-MM-DD', billing-monthly-catchup.js). Only a
// day of the current ET month, up to today, is accepted: a catch-up never bills an earlier
// month's cohort (its billed_month stamp and charge keys are this month's).
function catchUpBillingDay(billingDate, now) {
  const today = etDateString(now);
  const valid = /^\d{4}-\d{2}-\d{2}$/.test(billingDate)
    && billingDate.slice(0, 7) === today.slice(0, 7) && billingDate <= today;
  if (!valid) throw new Error(`[billing-cron] catch-up billing date ${billingDate} is not a day of this ET month up to today (${today}) — nothing billed`);
  return Number(billingDate.slice(8, 10));
}

const BillingCron = {
  // =========================================================================
  // MONTHLY BILLING — 1st at 8 AM
  // =========================================================================

  /**
   * Charge all active customers with monthly_rate > 0.
   * Skips customers already charged this month.
   *
   * `billingDate` ('YYYY-MM-DD') is passed only by the catch-up
   * (billing-monthly-catchup.js): the run bills that day's billing_day cohort
   * instead of today's, with the same guards and charge path, and skips a
   * customer this month's attempt already tried on or after that day.
   * Omitted (the 8:00 tick), the run is unchanged.
   */
  async processMonthlyBilling({ billingDate = null } = {}) {
    const now = new Date();
    // Validated before any read: an out-of-month date throws with nothing touched.
    const billingDay = billingDate ? catchUpBillingDay(billingDate, now) : null;
    const { year, month } = etParts(now);
    const monthStart = `${year}-${String(month).padStart(2, '0')}-01`;
    // Last day of ET month — new Date(y, m, 0) uses UTC constructor which is
    // fine for day-count math, but we format via UTC getters below so it's ET-safe.
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const monthEnd = `${year}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;

    logger.info(`[billing-cron] Starting monthly billing for ${monthStart}`);

    // Get active customers with a monthly rate — include autopay + pause state.
    // service_paused_at is set when the 3-retry ladder exhausts; skip those so
    // we don't keep burning charges against a dead card until billing is fixed.
    // billing_mode (migration 20260709000010) is selected UNCONDITIONALLY.
    // FAIL CLOSED (2026-08-29 incident): the column used to sit behind a
    // `db.schema.hasColumn` probe wrapped in try/catch; a probe failure
    // (deploy swap / pool timeout at the 08:00 tick) silently dropped the
    // column from the select, GUARD 3b went inert, and GUARD 3c would have
    // INFERRED per_application / prepay customers with a real tier into the
    // monthly lane and charged them. If the column were ever missing the
    // select throws and the whole run aborts — no charge is safer than a
    // wrong one.
    // The cohort and guards below are monthly-dues-eligibility.js — shared with
    // the Intelligence Bar's billing type card so it never promises a charge
    // this run skips.
    const customers = await DuesEligibility.applyDuesCohort(db('customers'))
      .select(...DuesEligibility.DUES_COHORT_COLUMNS);

    // Annual-prepay customers paid for the whole period up front. The paid
    // coverage term is the source of truth for billing suppression — they keep
    // their monthly_rate (renewal/reporting) but must never be monthly-charged
    // while covered. First reconcile any paid-but-pending terms (webhook lag),
    // then resolve the covered set once per run and enforce it per-customer.
    try {
      await AnnualPrepayRenewals.activatePaidPendingTerms();
    } catch (err) {
      logger.warn(`[billing-cron] annual-prepay paid-pending sync skipped: ${err.message}`);
    }
    const annualPrepayCoveredIds =
      await AnnualPrepayRenewals.getActivelyCoveredCustomerIds(etDateString());
    const annualPrepayPendingIds =
      await AnnualPrepayRenewals.getPaymentPendingCustomerIds();

    const todayDay = billingDay || etParts(now).day;
    let charged = 0; let processing = 0; let skipped = 0; let failed = 0;
    // Customers this run could not charge AND left no recovery path for: the failure came
    // before any charge attempt was recorded (a read or lock error, an unpersisted deferral),
    // so no retry row is armed. A catch-up also adds a customer whose earlier attempt is a bare
    // failed row nothing armed or parked. A recorded decline is not here: its armed row is the
    // recovery. The catch-up keeps its bookmark before a date with any (billing-monthly-catchup.js).
    const unresolvedCustomerIds = [];
    for (const customer of customers) {
      try {
        // GUARD 1-2: autopay disabled or paused — skip, log
        const autopaySkip = DuesEligibility.autopayGuard(customer, now);
        if (autopaySkip) {
          await logAutopay(customer.id, autopaySkip.event, autopaySkip.details ? { details: autopaySkip.details } : undefined);
          skipped++;
          continue;
        }

        // GUARD 3: wrong billing day — skip silently (no log; not an anomaly).
        // The cron now runs daily (scheduler.js), so this guard is what
        // shapes "charge today vs. skip" for every customer regardless
        // of their billing_day. See isBillingDayMatch for the NULL-default
        // contract.
        const catchUpMonth = pendingHoldDeferrals.get(String(customer.id));
        const holdCatchUp = catchUpMonth === `${year}-${String(month).padStart(2, '0')}`;
        if (catchUpMonth && !holdCatchUp) pendingHoldDeferrals.delete(String(customer.id));
        if (!holdCatchUp && !isBillingDayMatch(customer.billing_day, todayDay, lastDay)) {
          continue;
        }

        // GUARD 3b: billing mode — this cron is the MONTHLY MEMBERSHIP
        // subscription biller only. Estimate-flow customers bill per visit
        // (billing_mode 'per_application' — completion collects the
        // application fee; owner ruling 2026-07-09): charging them here
        // would bill a monthly subscription ON TOP of their per-visit
        // invoices. 'annual_prepay' is ALSO never this cron's customer
        // (Codex round-5 P1): with autopay enrolled at signup, a naturally
        // EXPIRED term would sail past the coverage-dated guards below and
        // hit chargeMonthly — but the renewal flow is notice + annual
        // invoice (roll-to-per-app is the follow-up build), never silent
        // monthly dues. The unbilled-forever risk that once justified
        // coverage-dating this skip is now closed at the term choke point:
        // a true void/refund resets billing_mode
        // (resetBillingModeAfterTermCancel), returning the customer to
        // per-visit (estimate-flow terms) or legacy monthly (manual
        // prepays). NULL/'monthly_membership' = legacy behavior unchanged.
        // 'per_visit' and 'one_time' are explicit owner-set lanes (billing
        // lane build, 2026-07-17): a customer classified into either must
        // never be monthly-charged no matter what tier/rate fields linger.
        const laneSkip = DuesEligibility.laneGuard(customer);
        if (laneSkip && laneSkip.event === 'skipped_billing_mode') {
          await logAutopay(customer.id, laneSkip.event, { details: laneSkip.details });
          skipped++;
          continue;
        }

        // GUARD 3c: unclassified rows follow the ONE lane classifier (Codex
        // r7 P1). The legacy select (rate > 0) predates the resolver: a
        // tier-less or sentinel-tier NULL row resolves per_visit, and
        // booking/completion treat its visits as per-visit — dues-charging
        // it here would recreate the exact two-lanes double-bill this build
        // kills. Prod-verified 2026-07-17: every currently cron-billable
        // customer resolves monthly (the 4 tier-less rate>0 rows all have
        // autopay off), so this guard changes no live charge; it closes the
        // divergence by construction. The skip is logged loudly so an
        // unclassified customer who enables autopay surfaces for the owner
        // to classify instead of silently double-billing.
        if (laneSkip) {
          await logAutopay(customer.id, laneSkip.event, { details: laneSkip.details });
          skipped++;
          continue;
        }

        // GUARD 4: active annual-prepay coverage — the customer paid for this
        // period up front. Skip even when active + monthly_rate > 0 + autopay
        // on; charging here would double-bill on top of the prepayment.
        const prepaySkip = DuesEligibility.prepayGuard(customer, annualPrepayCoveredIds, annualPrepayPendingIds);
        if (prepaySkip && prepaySkip.event === 'skipped_annual_prepay') {
          await logAutopay(customer.id, prepaySkip.event);
          skipped++;
          continue;
        }

        // GUARD 5: pending annual-prepay commitment — office/customer still
        // needs to complete or cancel the annual invoice. Do not monthly-charge
        // in the meantime, even though active coverage has not started.
        if (prepaySkip) {
          await logAutopay(customer.id, prepaySkip.event);
          skipped++;
          continue;
        }

        // Check if already charged this month (paid or processing).
        // Month-of-obligation attribution: rows stamped with
        // metadata.billed_month match on the month they COLLECT FOR, not
        // the date the money landed — a July obligation whose retry rung
        // succeeds Aug 1 must not satisfy August (it silently skipped the
        // whole next month before the stamp existed). Stamped manual
        // collections (admin charge-now at the monthly rate) count too.
        // Legacy rows without the stamp keep the old payment_date-window
        // + description-marker match.
        const monthKey = `${year}-${String(month).padStart(2, '0')}`;
        // ADMIN-BUG-R11: the already-collected read + chargeMonthly call run
        // under the SAME per-customer lock the admin "Charge now" route and
        // the retry sweep hold (utils/customer-billing-lock.js), with a few
        // short in-tick retries on a held-elsewhere claim — this is the ONE
        // collector with no natural next-day retry (isBillingDayMatch only
        // matches once a month). See collectMonthlyDuesUnderLock and
        // retryOnContention.
        const attempt = await retryOnContention(
          () => collectMonthlyDuesUnderLock(customer, { monthKey, monthStart, monthEnd }, billingDate),
          { attempts: MONTHLY_LOCK_RETRY_ATTEMPTS, delayMs: MONTHLY_LOCK_RETRY_DELAY_MS, label: `Monthly charge for customer ${customer.id}` },
        );
        const lockOutcome = attempt.ok ? attempt.value : { claimHeldElsewhere: true };

        // The catch-up marker is cleared only once the month is resolved. A held-elsewhere
        // claim keeps it until a confirmed collection or a durable deferral row (below); a
        // hold skip manages it inside deferMonthlyForCollectionHold.
        if (!lockOutcome.holdSkipped && !lockOutcome.claimHeldElsewhere) pendingHoldDeferrals.delete(String(customer.id));

        if (lockOutcome.guardSkip) {
          await logAutopay(customer.id, lockOutcome.guardSkip.event, lockOutcome.guardSkip.details ? { details: lockOutcome.guardSkip.details } : undefined);
          skipped++;
          continue;
        }

        if (lockOutcome.unresolvedOutcome) {
          await alertUnresolvedMonthlyOutcome(customer, monthKey, lockOutcome.unresolvedOutcome);
          skipped++;
          continue;
        }

        if (lockOutcome.holdSkipped) {
          const deferred = await deferMonthlyForCollectionHold(customer, monthKey, now, lockOutcome.holdSkipped);
          if (deferred) skipped++; else { failed++; unresolvedCustomerIds.push(customer.id); }
          continue;
        }

        if (lockOutcome.claimHeldElsewhere) {
          // Codex round-3 P1: the collector holding the lock past the retry
          // window is very likely mid-charge for THIS month — if its row has
          // landed by now, nothing is owed and no deferred row belongs in
          // the ledger. Same predicate the locked path uses; a false
          // negative only costs a deferred row the 10 AM sweep supersedes.
          const collectedMeanwhile = await findCollectedMonthlyPayment(customer.id, { monthKey, monthStart, monthEnd })
            .catch((readErr) => {
              logger.warn(`[billing-cron] Post-contention already-collected recheck failed for customer ${customer.id}: ${readErr.message} — deferring as if uncollected`);
              return null;
            });
          if (collectedMeanwhile) {
            logger.info(`[billing-cron] Monthly charge for customer ${customer.id} was collected by the competing collector (payment ${collectedMeanwhile.id}) while this tick waited — nothing to defer`);
            await logAutopay(customer.id, 'skipped_already_paid', { paymentId: collectedMeanwhile.id });
            pendingHoldDeferrals.delete(String(customer.id));
          } else {
            // Not collected and possibly not durably deferred: an unpersisted deferral keeps
            // the catch-up marker (set inside deferMonthlyCollection) and counts as failed.
            const deferred = await deferMonthlyCollection(customer, monthKey, now);
            if (!deferred) { failed++; unresolvedCustomerIds.push(customer.id); continue; }
          }
          skipped++;
          continue;
        }

        if (lockOutcome.alreadyCollected) {
          await logAutopay(customer.id, 'skipped_already_paid', { paymentId: lockOutcome.alreadyCollected.id });
          skipped++;
          continue;
        }

        // Catch-up only (see collectMonthlyDuesUnderLock): no charge, no text, no email.
        // An attempt with no recovery path is unresolved: the bookmark holds and the
        // office is told (billing-monthly-catchup.js), never a re-charge.
        if (lockOutcome.alreadyAttempted) {
          const { attemptRecovered } = lockOutcome;
          await logAutopay(customer.id, 'skipped_already_attempted', {
            paymentId: lockOutcome.alreadyAttempted.id,
            details: { source: 'autopay_catch_up', billed_month: monthKey, billing_date: billingDate, recovery_path: attemptRecovered },
          });
          if (!attemptRecovered) unresolvedCustomerIds.push(customer.id);
          skipped++;
          continue;
        }

        const paymentResult = lockOutcome.paymentResult;
        const settled = paymentResult?.status === 'paid';
        if (settled) {
          charged++;
          await require('./payment-failed-alert-close').closePaymentFailedAlertsForMonthlyDues({
            customerId: customer.id,
            billedMonth: `${year}-${String(month).padStart(2, '0')}`,
          });
        } else {
          processing++;
        }

        // Log settlement state + update next_charge_date (next month, same billing_day)
        await logAutopay(customer.id, settled ? 'charge_success' : 'charge_processing', {
          // Below monthly_rate when a retention offer slot applied this month — log the charged amount.
          amountCents: Math.round(parseFloat(paymentResult?.amount ?? customer.monthly_rate) * 100),
          paymentMethodId: customer.autopay_payment_method_id || null,
          paymentId: paymentResult?.id || null,
          details: { source: 'autopay', tier: customer.waveguard_tier },
        });

        // Next charge = same billing_day in the next ET calendar month.
        const et = etParts(now);
        const nextMonth = et.month === 12 ? 1 : et.month + 1;
        const nextYear = et.month === 12 ? et.year + 1 : et.year;
        const billingDay = customer.billing_day || 1;
        const daysInNextMonth = new Date(Date.UTC(nextYear, nextMonth, 0)).getUTCDate();
        const day = Math.min(billingDay, daysInNextMonth);
        const nextChargeDate = `${nextYear}-${String(nextMonth).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        await db('customers').where({ id: customer.id })
          .update({ next_charge_date: nextChargeDate });

        // The webhook settles async payments; do not send a paid SMS now.
        if (!settled) continue;

        // Extract receipt URL and include in confirmation SMS
        let receiptUrl = null;
        try {
          const raw = paymentResult.metadata;
          const meta = raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : {};
          receiptUrl = meta.stripe_receipt_url || null;
        } catch (e) { logger.warn(`[billing-cron] metadata parse error: ${e.message}`); }

        try {
          const receiptLine = receiptUrl ? ` View your receipt: ${receiptUrl}` : '';
          // What was actually COLLECTED. Not monthly_rate: that is the
          // pre-surcharge base, so a card customer would get a receipt for
          // less than we took.
          const amountText = resolveSmsAmount(paymentResult?.amount);
          if (!amountText) throw new Error(`no collected amount for customer ${customer.id} (payment ${paymentResult?.id || 'none'})`);
          const body = await renderTemplate('autopay_charge_success',
            { first_name: customer.first_name, amount: amountText, receipt_line: receiptLine },
            { workflow: 'monthly_billing_success', entity_type: 'customer', entity_id: customer.id },
          );
          await sendBillingSmsIfRendered({
            customer,
            body,
            purpose: 'payment_receipt',
            messageType: 'autopay_charge_success',
            entryPoint: 'monthly_billing_success',
            paymentId: paymentResult.id,
          });
        } catch (smsErr) {
          logger.error(`[billing-cron] Payment confirmation SMS failed: ${smsErr.message}`);
        }

        logger.info(`[billing-cron] Charged $${paymentResult.amount} for customer id=${customer.id}`);
      } catch (err) {
        failed++;
        logger.error(`[billing-cron] Failed to charge customer id=${customer.id}: ${err.message}`);

        // STRIPE_CHARGED_DB_FAILED — Stripe accepted the charge but the
        // payments-table write failed; the orphan was already recorded
        // in stripe_orphan_charges by the service. The customer was
        // billed, so DO NOT schedule a retry (would double-charge),
        // DO NOT send the "your card failed, update it" SMS, DO surface
        // the orphan for manual reconciliation.
        if (err.code === 'STRIPE_CHARGED_DB_FAILED') {
          await logAutopay(customer.id, 'orphan_charge', {
            amountCents: Math.round(parseFloat(customer.monthly_rate) * 100),
            paymentMethodId: customer.autopay_payment_method_id || null,
            details: { source: 'autopay', stripe_payment_intent_id: err.stripePaymentIntentId, reason: err.message },
          }).catch(() => {});

          try {
            await insertFencedHealthAlert({
              customer_id: customer.id,
              alert_type: 'stripe_orphan_charge',
              severity: 'high',
              title: `Charge succeeded but unrecorded — $${err.amount} (PI ${err.stripePaymentIntentId})`,
              description: `Stripe accepted the autopay charge but our DB ledger insert failed. The customer WAS billed; reconcile via stripe_orphan_charges before next month's run. DO NOT manually retry — that would double-charge.`,
              trigger_data: JSON.stringify({
                stripe_payment_intent_id: err.stripePaymentIntentId,
                amount: err.amount,
                source: 'autopay_orphan',
              }),
            });
          } catch (alertErr) {
            logger.error(`[billing-cron] Orphan alert creation failed: ${alertErr.message}`);
          }

          await alertUnrecordedCharge(customer, err, 'autopay');

          // Skip the retry-scheduling + customer-facing failure SMS.
          // From the customer's perspective the charge succeeded.
          continue;
        }

        // STRIPE_REQUIRES_ACTION — cardholder bank requires 3DS / step-up
        // auth. The PI lands in requires_action state. The requires_action
        // webhook sends the customer NOTHING for a card (its only notice is
        // the ACH micro-deposit one), so this branch is where the office
        // hears of it: the stuck PI is cancelled and one office alert is
        // raised (autopay-sca-parked.js). Do NOT schedule a retry — the next
        // cron tick would hit the exact same SCA wall. The failed row stays
        // 'failed' with no retry armed, so it is already parked.
        if (err.code === 'STRIPE_REQUIRES_ACTION') {
          await logAutopay(customer.id, 'sca_required', {
            amountCents: Math.round(parseFloat(customer.monthly_rate) * 100),
            paymentMethodId: customer.autopay_payment_method_id || null,
            paymentId: err.paymentRecord?.id || null,
            details: { source: 'autopay', stripe_payment_intent_id: err.stripePaymentIntentId },
          }).catch(() => {});
          await require('./autopay-sca-parked').parkScaChargeForOffice(customer, err, { amount: customer.monthly_rate, source: 'autopay' });
          logger.warn(`[billing-cron] SCA required for customer id=${customer.id} — parked, no retry`);
          continue;
        }

        // STRIPE_AMBIGUOUS_OUTCOME — the create() call died on a
        // connection/API error with no PI returned. Stripe may have
        // processed the charge, so arming the retry ladder (fresh
        // idempotency key in 2 days) is a double-charge vector, and the
        // "payment failed" SMS may be false. Park non-collectible for
        // manual reconciliation against the Stripe dashboard.
        if (err.code === 'STRIPE_AMBIGUOUS_OUTCOME') {
          if (err.paymentRecord?.id) {
            await db('payments').where({ id: err.paymentRecord.id }).update({
              next_retry_at: null,
              superseded_by_payment_id: err.paymentRecord.id,
              failure_reason: 'Ambiguous Stripe outcome — reconcile against the Stripe dashboard before re-charging',
            }).catch((parkErr) => logger.error(`[billing-cron] Could not park ambiguous payment ${err.paymentRecord.id}: ${parkErr.message}`));
          }
          await logAutopay(customer.id, 'charge_failed', {
            amountCents: Math.round(parseFloat(customer.monthly_rate) * 100),
            paymentId: err.paymentRecord?.id || null,
            details: { source: 'autopay', reason: 'ambiguous_stripe_outcome', parked: true },
          }).catch(() => {});
          try {
            await insertFencedHealthAlert({
              customer_id: customer.id,
              alert_type: 'payment_failure',
              severity: 'high',
              title: `Autopay outcome AMBIGUOUS — $${customer.monthly_rate} (${customer.first_name} ${customer.last_name})`,
              description: `The Stripe request failed without returning a PaymentIntent — the charge may or may not have gone through. Verify in the Stripe dashboard, then re-charge or mark reconciled. No retry was scheduled and no failure SMS was sent.`,
              trigger_data: JSON.stringify({ payment_id: err.paymentRecord?.id || null, amount: customer.monthly_rate, source: 'autopay_ambiguous_parked' }),
            });
          } catch (alertErr) {
            logger.error(`[billing-cron] Ambiguous-outcome alert creation failed: ${alertErr.message}`);
          }
          await alertOwner('autopay-outcome-unknown', customer, {
            actions: [(who) => `check whether ${who}'s autopay went through`, (who) => `check ${who}'s autopay`],
            why: `Stripe stopped answering during a ${alertDollars(customer.monthly_rate)} charge, so it may or may not have gone through.`,
            text: (name) => `Ambiguous autopay outcome: ${name} — ${alertDollars(customer.monthly_rate)}. The Stripe request died without a PaymentIntent; verify in the Stripe dashboard before re-charging. Parked, no retry scheduled.`,
            key: err.paymentRecord?.id || `${customer.id}:${etDateString()}`,
          });
          logger.warn(`[billing-cron] AMBIGUOUS outcome for customer id=${customer.id} — parked, no retry`);
          continue;
        }

        // Schedule first retry (Day 3) — or Day-6 grace check with no retry for permanent card declines.
        const fromCharge = Object.prototype.hasOwnProperty.call(err, 'paymentRecord');
        let failedPayment = null;
        if (err.paymentRecord?.id && err.paymentRecord.status === 'failed') {
          failedPayment = err.paymentRecord;
        } else if (fromCharge && !err.paymentRecord) {
          failedPayment = await db('payments')
            .where({ customer_id: customer.id, status: 'failed' })
            .where('payment_date', '>=', monthStart)
            .where('description', 'like', '%WaveGuard Monthly%')
            .whereRaw("metadata->>'billed_month' = ?", [`${year}-${String(month).padStart(2, '0')}`])
            .whereNull('superseded_by_payment_id')
            .orderBy('created_at', 'desc')
            .first();
        } else if (!fromCharge) {
          logger.warn(`[billing-cron] Monthly charge for customer id=${customer.id} failed outside the charge itself (${err.message}) — no failed attempt to arm for retry`);
        }

        // No failed row to arm: nothing will retry this customer this month.
        if (!failedPayment) unresolvedCustomerIds.push(customer.id);

        const defaultRetryAt = new Date();
        defaultRetryAt.setDate(defaultRetryAt.getDate() + RETRY_DELAYS_DAYS[0]);

        const emailChoice = failedPayment ? await paymentIssueEmailChoice(customer.id) : false;
        const { retryAt, emailDescriptor, parkedNoRetry, attemptPaymentId, metadataUpdate, logExtra } = await planRetrySchedule({
          customer, paymentId: failedPayment?.id, paymentRecord: failedPayment, err, defaultRetryAt, emailChoice,
          priorAchRetries: 0, isInitialAttempt: true,
        });

        if (failedPayment) {
          await db('payments')
            .where({ id: failedPayment.id })
            .update({
              retry_count: 0,
              next_retry_at: retryAt.toISOString(),
              ...metadataUpdate,
            });
        }

        await logAutopay(customer.id, 'charge_failed', {
          amountCents: Math.round(parseFloat(customer.monthly_rate) * 100),
          paymentMethodId: customer.autopay_payment_method_id || null,
          paymentId: failedPayment?.id || null,
          details: { source: 'autopay', reason: err.message, next_retry_at: retryAt.toISOString(), ...logExtra },
        });

        const hasPaymentIssueEmailLeg = Boolean(failedPayment) && emailChoice !== false;
        // Send failure SMS with actionable card-update link (skip retry-promising SMS on parked hard declines)
        if (!parkedNoRetry) {
          try {
            // The row charge() just inserted for THIS attempt. Not
            // failedPayment — that query can select an older monthly failure
            // — and not monthly_rate, which omits the surcharge. Either would
            // quote a figure the PaymentIntent never carried.
            const amountText = resolveSmsAmount(err.paymentRecord?.amount);
            if (!amountText) throw new Error(`no attempt amount for customer ${customer.id} (paymentRecord ${err.paymentRecord?.id || 'missing'})`);
            const body = await renderTemplate('autopay_charge_failed',
              { first_name: customer.first_name, amount: amountText, update_card_url: BILLING_PORTAL_URL },
              { workflow: 'monthly_billing_failure', entity_type: 'customer', entity_id: customer.id },
            );
            await sendBillingSmsIfRendered({
              customer,
              body,
              purpose: 'payment_failure',
              messageType: 'autopay_charge_failed',
              entryPoint: 'monthly_billing_failure',
              paymentId: err.paymentRecord?.id, attemptPaymentId: err.paymentRecord?.id,
              hasEmailLeg: hasPaymentIssueEmailLeg,
            });
          } catch (smsErr) {
            logger.error(`[billing-cron] SMS notification failed: ${smsErr.message}`);
          }
        }

        if (failedPayment && hasPaymentIssueEmailLeg && !emailDescriptor && parkedNoRetry) {
          await BillingRetryEmail.sendPaymentFailedNotice({
            customerId: customer.id, paymentId: attemptPaymentId || failedPayment.id, legacy: true,
          }).catch((emailErr) => logger.warn(`[billing-cron] Parked payment-failed email failed for payment ${failedPayment.id}: ${emailErr.message}`));
        } else if (failedPayment && hasPaymentIssueEmailLeg && !emailDescriptor) {
          // One email per failure (owner rule 2026-07-11): with the gate on,
          // the Automations-tab payment_failed sequence (editable; its copy
          // matches the Day-3 retry + portal card-update CTA) REPLACES the
          // transactional retry-notice email. The failure SMS above, with the
          // card-update link, is unchanged either way. 14-day dedupe = one
          // enrollment per failure episode across the retry ladder; a repeat
          // failure months later re-enrolls via reactivation.
          //
          // DUNNING NEVER GOES EMAIL-SILENT: the sequence only counts as
          // covering the failure when it enrolled, this episode already
          // enrolled (deduped), or no email exists anywhere (the transactional
          // notice couldn't send either). A paused/empty sequence
          // (not_sendable), an unsubscribe suppression the runner would
          // cancel on (suppressed), or an error all fall back to the
          // transactional retry notice, which has its own delivery rules.
          let emailed = false;
          if (isEnabled('paymentFailedEnroll')) {
            const { enrollSequenceFromEvent } = require('./automation-enroll');
            const enrollResult = await enrollSequenceFromEvent({
              templateKey: 'payment_failed',
              customerId: customer.id,
              dedupe: 14,
              recipient: 'billing',
              checkSuppression: true,
              retryFailedUnsent: false,
              source: 'autopay_failure',
            });
            emailed = ['enrolled', 'deduped', 'no_email', 'no_customer'].includes(enrollResult.reason);
          }
          if (!emailed) {
            await BillingRetryEmail.sendPaymentRetryNotice({
              customerId: customer.id,
              paymentId: failedPayment.id,
              retryDate: retryAt,
              legacy: true,
            }).catch((emailErr) => {
              logger.warn(`[billing-cron] Retry notice email failed for payment ${failedPayment.id}: ${emailErr.message}`);
            });
          }
        }
        if (emailDescriptor) {
          await BillingRetryEmail.reconcilePendingNotices({ paymentId: failedPayment.id })
            .catch((emailErr) => logger.warn(`[billing-cron] Retry notice queue deferred for payment ${failedPayment.id}: ${emailErr.message}`));
        }
      }
    }

    logger.info(`[billing-cron] Monthly billing complete: ${charged} charged, ${processing} processing, ${skipped} skipped, ${failed} failed out of ${customers.length} customers`);

    // billingDate: the day whose cohort this run billed (the bookmark the catch-up keeps).
    return {
      charged, processing, skipped, failed, total: customers.length,
      billingDate: billingDate || etDateString(now), unresolvedCustomerIds,
    };
  },

  // =========================================================================
  // PAYMENT RETRIES — Daily at 10 AM
  // =========================================================================

  /**
   * Retry failed payments that have a next_retry_at <= now and retry_count < 3.
   */
  async processPaymentRetries() {
    const now = new Date().toISOString();

    logger.info(`[billing-cron] Starting payment retries`);

    // Durable repair leg for the on-site prepay switch (Codex P0 r13): a
    // superseded per-application invoice whose restore failed transiently
    // during a prepay void/refund is found again through its persistent
    // marker and re-minted here. Idempotent + lock-guarded inside the
    // service; best-effort so a sweep blip never blocks the retries.
    try {
      await require('./invoice').sweepOrphanedPrepaySwitchRestores();
    } catch (err) {
      logger.warn(`[billing-cron] prepay-switch restore sweep failed: ${err.message} — next run retries`);
    }

    // Setup-fee alert daily reconcile (PR #3476): webhook refund paths flip
    // invoices at many sites — this sweep guarantees a coverage regression
    // reopens its parked alert within a day even where no tap fired.
    try {
      await require('./setup-fee-alert-reconcile').sweepSetupFeeAlerts();
    } catch (err) {
      logger.warn(`[billing-cron] setup-fee alert sweep failed: ${err.message} — next run retries`);
    }

    // Stranded prepay auto-charge recovery (GATE_PREPAY_CARD_AND_CHARGE):
    // an accept that crashed between commit and its in-flow charge left a
    // 'pending' prepayAutoChargeJob stamp — resume it under the frozen
    // authorization, or deliver the pay link + alert. No-op while the gate
    // is off; idempotent + best-effort inside the service.
    try {
      await require('./recurring-card-on-file').sweepStrandedPrepayAutoCharges();
    } catch (err) {
      logger.warn(`[billing-cron] stranded prepay auto-charge sweep failed: ${err.message} — next run retries`);
    }

    // Collectibility is decided by the shared verdict (retry-collectibility.js)
    // — the same classifier the card-expiry exemption consults — so the two
    // can never drift. Everything below that MOVES MONEY or WRITES stays here,
    // keyed off the verdict's disposition.
    const ctx = loadRetryContext();
    const failedPayments = await armedRetryQuery(db, { dueBy: now }).select('*');

    let retried = 0; let succeeded = 0; let processing = 0; let failedAgain = 0;
    for (const payment of failedPayments) {
      retried++;
      // Anchor for the concurrent-settlement guard at the final-failure
      // pause write below: a payment that settles while this attempt is in
      // flight must veto the pause (owner ruling 2026-08-01 — paying
      // resumes billing; racing webhook order must not strand a customer
      // who just paid behind a pause their payment would have cleared).
      const attemptStartedAt = new Date();
      const customer = await db('customers')
        .where({ id: payment.customer_id })
        .first();

      const verdict = await classifyFailedPaymentRetry({ payment, customer, ctx });
      const { obligationMonth } = verdict;

      if (verdict.reason === RETRY_REASONS.CUSTOMER_MISSING) {
        logger.warn(`[billing-cron] Customer ${payment.customer_id} not found for retry — skipping`);
        continue;
      }
      if (verdict.reason === RETRY_REASONS.CUSTOMER_DELETED) {
        logger.warn(`[billing-cron] Customer ${payment.customer_id} is soft-deleted — skipping retry for payment ${payment.id}`);
        continue;
      }

      // DEFERRED, not resolved: an OPEN stamped dues invoice bills this month but
      // is not money yet. The row stays armed and untouched (no retry_count, no
      // ladder step, no notice, no ledger row) and is re-read every sweep: paid
      // resolves it below, voided/refunded makes it collectible again.
      if (verdict.reason === RETRY_REASONS.DUES_INVOICE_OPEN) {
        logger.info(`[billing-cron] Retry for payment ${payment.id} deferred — ${obligationMonth} is billed on open dues invoice ${verdict.collectedByInvoiceId}; left armed`);
        continue;
      }

      // RESOLUTION: obligation month already collected through another door
      // — resolve the row against the collecting payment.
      if (verdict.reason === RETRY_REASONS.ALREADY_COLLECTED) {
        // A month billed on a live membership-dues invoice with no payment
        // row of its own (still open) resolves the failed row against ITSELF —
        // the self-supersede convention — so it stops counting as a balance
        // beside the invoice that bills the month.
        const collectedId = verdict.collectedByPaymentId || payment.id;
        await db('payments')
          .where({ id: payment.id })
          .update({
            next_retry_at: null,
            superseded_by_payment_id: collectedId,
            failure_reason: db.raw(
              'COALESCE(failure_reason, \'\') || ? ',
              [` — resolved: ${obligationMonth} already collected by payment ${collectedId}`],
            ),
          }).catch((updErr) => logger.error(`[billing-cron] retry disarm (already collected) failed for payment ${payment.id}: ${updErr.message}`));
        await logAutopay(payment.customer_id, 'skipped_already_paid', {
          paymentId: payment.id,
          details: { source: 'autopay_retry', collected_by_payment_id: collectedId, billed_month: obligationMonth, ladder_stopped: true },
        }).catch(() => {});
        logger.info(`[billing-cron] Retry for payment ${payment.id} skipped — ${obligationMonth} already collected by payment ${collectedId}`);
        continue;
      }

      // RESOLUTION: an annual prepay covering the OBLIGATION absorbs it —
      // self-superseding convention, same as the parked states.
      if (verdict.reason === RETRY_REASONS.ABSORBED_ANNUAL_PREPAY) {
        await db('payments')
          .where({ id: payment.id })
          .update({
            next_retry_at: null,
            superseded_by_payment_id: payment.id,
            failure_reason: db.raw(
              "COALESCE(failure_reason, '') || ' — resolved: absorbed by active annual prepay coverage'",
            ),
            // Marks the resolution so a collections-hold placeholder resolved
            // this way stays out of history and failure counts
            // (collection-hold.js isNeverAttemptedHoldDeferral).
            metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ deferred_resolution: 'absorbed_annual_prepay' })]),
          }).catch((updErr) => logger.error(`[billing-cron] retry absorb (annual prepay) failed for payment ${payment.id}: ${updErr.message}`));
        await logAutopay(payment.customer_id, 'skipped_annual_prepay', {
          paymentId: payment.id,
          details: { source: 'autopay_retry', ladder_stopped: true },
        }).catch(() => {});
        logger.info(`[billing-cron] Retry for payment ${payment.id} absorbed by annual prepay coverage`);
        continue;
      }

      // STATE: lane not monthly — ladder STOPS (disarm) but the row is
      // deliberately NOT superseded (Codex round-6 P2): "never paid monthly"
      // cannot prove misclassification; the row stays visible for triage.
      if (verdict.reason === RETRY_REASONS.LANE_NOT_MONTHLY) {
        await db('payments')
          .where({ id: payment.id })
          .update({
            next_retry_at: null,
            failure_reason: db.raw(
              "COALESCE(failure_reason, '') || ' — retry ladder stopped: customer's billing lane is not monthly (review manually — likely mis-created monthly obligation)'",
            ),
          }).catch((updErr) => logger.error(`[billing-cron] retry disarm (billing mode) failed for payment ${payment.id}: ${updErr.message}`));
        await logAutopay(payment.customer_id, 'skipped_billing_mode', {
          paymentId: payment.id,
          details: {
            source: 'autopay_retry',
            billing_mode: customer.billing_mode || null,
            resolved_mode: verdict.resolvedLaneMode,
            ladder_stopped: true,
            superseded: false,
          },
        }).catch(() => {});
        logger.info(`[billing-cron] Retry ladder stopped for payment ${payment.id} — lane not monthly (mode ${customer.billing_mode || 'NULL/inferred'}); row left visible for manual review`);
        continue;
      }

      // STATE: autopay disabled — disarm, no supersede (visible debt for
      // manual follow-up; never touch a card the customer said not to).
      if (verdict.reason === RETRY_REASONS.AUTOPAY_DISABLED) {
        await db('payments')
          .where({ id: payment.id })
          .update({
            next_retry_at: null,
            failure_reason: db.raw(
              "COALESCE(failure_reason, '') || ' — retry ladder stopped: autopay disabled (collect manually)'",
            ),
          }).catch((updErr) => logger.error(`[billing-cron] retry disarm (autopay disabled) failed for payment ${payment.id}: ${updErr.message}`));
        await logAutopay(payment.customer_id, 'skipped_disabled', {
          paymentId: payment.id,
          details: { source: 'autopay_retry', ladder_stopped: true },
        }).catch(() => {});
        logger.info(`[billing-cron] Retry skipped for payment ${payment.id} — autopay disabled, ladder disarmed`);
        continue;
      }

      // STATE: paused — skip WITHOUT disarming; collection resumes when the
      // pause lapses.
      if (verdict.reason === RETRY_REASONS.AUTOPAY_PAUSED) {
        await logAutopay(payment.customer_id, 'skipped_paused', {
          paymentId: payment.id,
          details: { source: 'autopay_retry', paused_until: customer.autopay_paused_until },
        }).catch(() => {});
        continue;
      }

      // STATE: a pending prepay commitment holds the ladder (skip, stay
      // armed) until it activates or cancels.
      if (verdict.reason === RETRY_REASONS.PENDING_PREPAY_HOLD) {
        await logAutopay(payment.customer_id, 'skipped_annual_prepay_pending', {
          paymentId: payment.id,
          details: { source: 'autopay_retry' },
        }).catch(() => {});
        continue;
      }

      // Ambiguous no-PI failure: Stripe may have accepted the charge even
      // though we never saw the PI — park the ladder for manual
      // reconciliation against the Stripe dashboard.
      if (verdict.reason === RETRY_REASONS.AMBIGUOUS_OUTCOME_PARKED) {
        await db('payments')
          .where({ id: payment.id })
          .update({
            next_retry_at: null,
            // Self-referencing superseded marker (same convention as the
            // orphan path): the outcome is AMBIGUOUS — Stripe may have
            // taken the money — so the row must not be presented as
            // collectible until an admin reconciles it against the
            // Stripe dashboard (re-arm or re-charge manually from there).
            superseded_by_payment_id: payment.id,
            failure_reason: `${payment.failure_reason || 'Charge failed without a PaymentIntent'} — parked: ambiguous Stripe outcome, reconcile manually before re-charging`,
          }).catch(() => {});
        try {
          await insertFencedHealthAlert({
            customer_id: payment.customer_id,
            alert_type: 'payment_failure',
            severity: 'high',
            title: `Autopay retry parked — ambiguous Stripe outcome ($${parseFloat(payment.amount).toFixed(2)})`,
            description: `Failed payment ${payment.id} has no PaymentIntent id, so Stripe may or may not have accepted the original charge. Verify in the Stripe dashboard before charging ${customer.first_name} ${customer.last_name} again.`,
            trigger_data: JSON.stringify({ payment_id: payment.id, amount: payment.amount, source: 'autopay_retry_parked' }),
          });
        } catch (alertErr) {
          logger.error(`[billing-cron] Parked-retry alert creation failed: ${alertErr.message}`);
        }
        logger.warn(`[billing-cron] Parked retry for payment ${payment.id} (no PI — ambiguous outcome)`);
        continue;
      }

      // Codex round-3 P1: an unresolved orphan charge for this CUSTOMER
      // (customer-scoped — the orphan row cannot be tied to one obligation
      // month) fences collection but must NOT park this row: parking is a
      // self-supersede, and an orphan from an unrelated charge would write
      // this month's dues off for good. Stay armed, no write; the next
      // tick reclassifies from scratch once the orphan reconciles.
      if (verdict.reason === RETRY_REASONS.SIBLING_ORPHAN_UNRESOLVED) {
        await logAutopay(payment.customer_id, 'skipped_unresolved_outcome', {
          paymentId: payment.id,
          details: {
            source: 'autopay_retry',
            reason: verdict.unresolvedSibling?.reason || 'unresolved_orphan_charge',
            orphan_id: verdict.unresolvedSibling?.detail?.id || null,
            billed_month: obligationMonth,
          },
        }).catch(() => {});
        logger.warn(`[billing-cron] Retry for payment ${payment.id} left armed — customer ${payment.customer_id} has an unresolved Stripe orphan charge; reconcile it before this month collects`);
        continue;
      }

      if (verdict.disposition !== RETRY_DISPOSITIONS.CHARGE) {
        // A reason this sweep does not know how to act on must never fall
        // through into a charge. Fail closed: leave the row armed, log.
        logger.error(`[billing-cron] Unhandled retry verdict ${verdict.reason}/${verdict.disposition} for payment ${payment.id} — left armed`);
        continue;
      }

      // Declared outside the try so the post-success section below can
      // use them: once the charge has gone through, control must NEVER
      // re-enter the failure ladder (a post-charge DB error would arm
      // another retry against money already taken).
      let newPayment = null;
      let originalMeta = {};
      let baseAmount = parseFloat(payment.amount);
      let attemptedMethodType = null;
      let originMethodType = null;
      // ADMIN-BUG-R11: set inside the monthly charge's collection lock below
      // when a concurrent collector (Charge now, or this same sweep for a
      // different rung) already took this obligation between the
      // classification above and here — resolved exactly like the
      // ALREADY_COLLECTED branch, never re-entering the failure ladder.
      let raceAlreadyCollectedId = null;
      // Set when the cross-process claim (utils/customer-billing-lock.js)
      // is held elsewhere for this customer — a deploy overlap racing
      // charge-now or the monthly cron. No charge was attempted, so this
      // row must stay exactly as it was: no retry_count bump, no disarm.
      let deferredClaimHeldElsewhere = false;

      try {
        const service = await require('./stripe');

        // Re-attempt the charge. payment.amount is the GROSS the failed
        // attempt asked for — it includes the 2.9% credit-card surcharge
        // when that attempt ran on a credit card. chargeOneTime treats
        // its amount as a fresh base and surcharges again, so replaying
        // the gross compounds the surcharge (2.9% on 102.9% — past the
        // network cap). Re-derive the base from the recorded breakdown;
        // fall back to the gross only for legacy rows that predate base
        // tracking.
        originalMeta = {};
        try {
          originalMeta = payment.metadata
            ? (typeof payment.metadata === 'string' ? JSON.parse(payment.metadata) : payment.metadata)
            : {};
        } catch (e) { /* unparseable legacy metadata — fall through */ }
        baseAmount = payment.base_amount_cents != null
          ? payment.base_amount_cents / 100
          : (originalMeta.base_amount != null ? parseFloat(originalMeta.base_amount) : parseFloat(payment.amount));
        const description = payment.description
          .replace(' — FAILED', '')
          // A deferral row's "— DEFERRED (…)" marker (lock contention, or a
          // legacy hold row) is bookkeeping, never part of the charge label.
          .replace(/ — DEFERRED \([^)]*\)/, '')
          .replace(/ \(includes \$[\d.]+ credit card surcharge\)/, '');

        // Key on the failed payment + ladder rung: overlapping sweep
        // instances replay the same PI, while the next scheduled rung
        // (retry_count incremented) mints a fresh charge. The monthly
        // branch must NOT use chargeMonthly's default date key — two
        // distinct failed monthly rows retried the same day would
        // replay one PaymentIntent while both originals get marked
        // superseded.
        const retryIdempotencyKey = `autopay_retry_${payment.id}_${payment.retry_count}`;

        if (description.includes('WaveGuard Monthly')) {
          // Charge the failed row's own base — chargeMonthly re-reads the
          // customer's CURRENT monthly_rate, so a rate change between the
          // attempt and the retry would collect a different amount than
          // the obligation being retried (and then supersede the original
          // as if it had been collected in full).
          const monthlyCustomer = await db('customers').where({ id: payment.customer_id }).first();
          const monthlyDescription = description
            || `${monthlyCustomer?.waveguard_tier || 'WaveGuard'} WaveGuard Monthly — ${monthlyCustomer?.first_name} ${monthlyCustomer?.last_name}`;
          // ADMIN-BUG-R11: this retry and a concurrent admin "Charge now"
          // click (or the daily monthly cron) collect the SAME obligation.
          // Serialize on the SAME per-customer in-process lock those paths
          // hold, and re-run the pure classifier one more time inside it —
          // a collection that landed between this sweep's classification
          // above and here (the whole point of the lock) is caught instead
          // of charged again.
          const lockOutcome = await withCustomerBillingLock(payment.customer_id, async () => {
            let lockedCustomer = monthlyCustomer || customer;
            if (obligationMonth) {
              // The customer row is re-read under the lock: a lane edit since
              // the sweep's first read must change this verdict (the
              // classifier's LANE_NOT_MONTHLY / paused / disabled guards).
              lockedCustomer = (await db('customers').where({ id: payment.customer_id }).first()) || lockedCustomer;
              const recheck = await classifyFailedPaymentRetry({ payment, customer: lockedCustomer, ctx });
              if (recheck.reason === RETRY_REASONS.ALREADY_COLLECTED) {
                return { alreadyCollected: recheck.collectedByPaymentId || payment.id };
              }
              if (recheck.disposition !== RETRY_DISPOSITIONS.CHARGE) {
                // Codex round-2 P0: the recheck's verdict changed to
                // something other than collectible/already-collected since
                // this sweep's initial classification — most notably a
                // SIBLING attempt's unresolved Stripe outcome
                // (AMBIGUOUS_OUTCOME_PARKED), which the ALREADY_COLLECTED
                // check above never catches (an orphan/ambiguous row is
                // never 'paid'/'processing'). Defer exactly like a
                // held-elsewhere lock: leave this row untouched; the next
                // tick reclassifies it from scratch and reaches the SAME
                // verdict through the top-level switch below, which owns
                // the full park/alert handling for every reason.
                return { deferred: true, deferredReason: recheck.reason };
              }
            }
            const preCharge = await guardPreChargeRetryPolicy({ payment, customer: lockedCustomer, originalMeta });
            attemptedMethodType = preCharge.attemptedMethodType;
            originMethodType = preCharge.originMethodType;
            // Month-of-obligation stamp: this retry collects the ORIGINAL
            // failed attempt's month (obligationMonth, resolved above), not
            // the month the rung happens to land in — a July decline
            // recovered Aug 1 must not satisfy August's month-window dedupe
            // and skip a whole billing cycle.
            const chargeArgs = [payment.customer_id, baseAmount, monthlyDescription, {
              type: 'monthly_autopay',
              tier: monthlyCustomer?.waveguard_tier || '',
              billed_month: obligationMonth || undefined,
            }, retryIdempotencyKey];
            if (preCharge.assertSelectedMethod || preCharge.initialPaymentMetadata) {
              chargeArgs.push({
                ...(preCharge.assertSelectedMethod ? { assertSelectedMethod: preCharge.assertSelectedMethod } : {}),
                ...(preCharge.initialPaymentMetadata ? { initialPaymentMetadata: preCharge.initialPaymentMetadata } : {}),
              });
            }
            const charged = await service.charge(...chargeArgs);
            return { charged };
          }, {
            // This sweep IS the 'billing-retries' job (scheduler.js wraps
            // processPaymentRetries in runExclusive('billing-retries', ...))
            // — checking that job's own lock here would report it "held" by
            // this very call and refuse every retry. Still checks
            // 'billing-monthly' (a different job, a real other-process
            // concern).
            excludeJobLocks: ['billing-retries'],
          }).catch((lockErr) => {
            if (lockErr.code === 'BILLING_CLAIM_HELD_ELSEWHERE') return { claimHeldElsewhere: true };
            throw lockErr;
          });
          if (lockOutcome.claimHeldElsewhere || lockOutcome.deferred) {
            // Same "leave armed, reclassify next tick" handling either way
            // — see deferredClaimHeldElsewhere's resolution below.
            deferredClaimHeldElsewhere = true;
          } else if (lockOutcome.alreadyCollected) {
            raceAlreadyCollectedId = lockOutcome.alreadyCollected;
          } else {
            newPayment = lockOutcome.charged;
          }
        } else {
          const preCharge = await guardPreChargeRetryPolicy({ payment, customer, originalMeta });
          attemptedMethodType = preCharge.attemptedMethodType;
          originMethodType = preCharge.originMethodType;
          const oneTimeArgs = [
            payment.customer_id,
            baseAmount,
            description,
            retryIdempotencyKey,
            // Machine provenance (Codex #3598 r3 P1): the retry ladder is a
            // scheduled collection, not the customer's own action — its ACH
            // lifecycle notices must stay behind the 8AM-8PM send window.
            { initiated_by: 'machine' },
          ];
          if (preCharge.assertSelectedMethod || preCharge.initialPaymentMetadata) {
            oneTimeArgs.push({
              ...(preCharge.assertSelectedMethod ? { assertSelectedMethod: preCharge.assertSelectedMethod } : {}),
              ...(preCharge.initialPaymentMetadata ? { initialPaymentMetadata: preCharge.initialPaymentMetadata } : {}),
            });
          }
          newPayment = await service.chargeOneTime(...oneTimeArgs);
        }

      } catch (err) {
        // Collections DISPUTE hold (B10): the charge was refused before
        // Stripe. Nothing failed — leave the row armed exactly as it is (no
        // retry_count bump, no failure SMS, no supersede); every later tick
        // re-checks and collects once the office releases the hold.
        if (isCollectionHoldRefusal(err)) {
          logger.warn(`[billing-cron] Retry for payment ${payment.id} skipped for customer ${payment.customer_id} — collections hold (${err.code}); left armed`);
          // Log once per payment, not once per sweep tick.
          let alreadyLogged = false;
          try {
            alreadyLogged = !!(await db('autopay_log')
              .where({ customer_id: payment.customer_id, event_type: 'skipped_collection_hold', payment_id: payment.id })
              .first('id'));
          } catch (dedupeErr) { /* log-only: worst case one extra row */ }
          if (!alreadyLogged) {
            await logAutopay(payment.customer_id, 'skipped_collection_hold', {
              paymentId: payment.id,
              details: { source: 'autopay_retry', code: err.code },
            });
          }
          continue;
        }
        if (err.code === RETRY_POLICY_LOOKUP_FAILED || err.code === RETRY_POLICY_RESCHEDULED) {
          logger.warn(`[billing-cron] Retry for payment ${payment.id} deferred (${err.code}: ${err.message}); left armed`);
          continue;
        }
        // STRIPE_CHARGED_DB_FAILED — Stripe accepted the retry charge but
        // the ledger write failed. The customer WAS billed (orphan row
        // already recorded by the service), so the ladder must STOP: the
        // generic failure path below would schedule another retry and
        // take the money again, plus text the customer that their
        // payment failed when it succeeded. Mirror of the same guard in
        // processMonthlyBilling.
        if (err.code === 'STRIPE_CHARGED_DB_FAILED') {
          // Self-referencing superseded marker: the customer WAS
          // charged (the collected row is missing — that's the orphan),
          // so this failed row must drop out of every outstanding-
          // balance sum immediately or the portal shows the already-
          // taken amount as owed and lets the customer pay it again.
          // superseded_by = own id is the queryable "resolved, not
          // collectible — see stripe_orphan_charges" state. This write
          // is what keeps the row out of the retry queue, so it must
          // NOT be swallowed: retry a minimal disarm and escalate hard
          // if both fail.
          let orphanDisarmed = false;
          try {
            await db('payments')
              .where({ id: payment.id })
              .update({
                retry_count: payment.retry_count + 1,
                next_retry_at: null,
                superseded_by_payment_id: payment.id,
                failure_reason: `Retry charged but unrecorded (PI ${err.stripePaymentIntentId}) — reconcile via stripe_orphan_charges`,
              });
            orphanDisarmed = true;
          } catch (disarmErr) {
            logger.error(`[billing-cron] Orphan disarm failed for payment ${payment.id}: ${disarmErr.message} — retrying minimal disarm`);
            await db('payments')
              .where({ id: payment.id })
              .update({ next_retry_at: null, superseded_by_payment_id: payment.id })
              .then(() => { orphanDisarmed = true; })
              .catch(() => {});
          }
          if (!orphanDisarmed) {
            logger.error(`[billing-cron] CRITICAL: payment ${payment.id} was charged at Stripe (PI ${err.stripePaymentIntentId}) but could NOT be disarmed — it remains in the retry queue and balance sums`);
            await alertOwner('charge-will-repeat', customer, {
              actions: [(who) => `stop a second charge to ${who}`],
              why: 'Stripe took the retry, but the payment is still queued, so the next run charges it again.',
              text: (name) => `URGENT: payment ${payment.id} (${name}) was charged at Stripe but could not be removed from the retry queue. It will be re-charged and shows as owed. Fix the payments row now (PI ${err.stripePaymentIntentId}).`,
              key: payment.id,
            });
          }
          await logAutopay(payment.customer_id, 'orphan_charge', {
            amountCents: Math.round(parseFloat(payment.amount) * 100),
            paymentId: payment.id,
            details: { source: 'autopay_retry', stripe_payment_intent_id: err.stripePaymentIntentId, reason: err.message },
          }).catch(() => {});
          try {
            await insertFencedHealthAlert({
              customer_id: payment.customer_id,
              alert_type: 'stripe_orphan_charge',
              severity: 'high',
              title: `Retry charge succeeded but unrecorded — $${err.amount} (PI ${err.stripePaymentIntentId})`,
              description: `Stripe accepted the retry charge but our DB ledger insert failed. The customer WAS billed; reconcile via stripe_orphan_charges. DO NOT manually retry — that would double-charge.`,
              trigger_data: JSON.stringify({
                stripe_payment_intent_id: err.stripePaymentIntentId,
                amount: err.amount,
                source: 'autopay_retry_orphan',
                original_payment_id: payment.id,
              }),
            });
          } catch (alertErr) {
            logger.error(`[billing-cron] Retry orphan alert creation failed: ${alertErr.message}`);
          }
          await alertUnrecordedCharge(customer, err, 'retry');
          logger.error(`[billing-cron] ORPHAN on retry: customer id=${customer.id}, PI ${err.stripePaymentIntentId} — ladder stopped`);
          continue;
        }

        // STRIPE_REQUIRES_ACTION — the bank demands 3DS step-up. The
        // requires_action webhook sends the customer nothing for a card, and
        // burning the remaining retry slots against the same SCA wall only
        // generates repeat "payment failed" SMS. Park the ladder, then cancel
        // the stuck PI and tell the office (autopay-sca-parked.js) — but ONLY
        // once the park is confirmed: if the update failed or matched no row
        // the row is still armed, so the next sweep runs this branch again
        // and no cancel or alert goes out now.
        if (err.code === 'STRIPE_REQUIRES_ACTION') {
          let parkedRows = 0;
          try {
            parkedRows = await db('payments')
              .where({ id: payment.id })
              .update({
                retry_count: payment.retry_count + 1,
                next_retry_at: null,
                // charge() already inserted a fresh REQUIRES AUTH row for the
                // retry PI; that row is the one collectible representation of
                // this obligation. Supersede the original so the same amount
                // isn't shown as owed twice. Guard against the replay-dedupe
                // case where the failure record IS this row: self-superseding
                // would hide real debt.
                superseded_by_payment_id: (err.paymentRecord?.id && err.paymentRecord.id !== payment.id)
                  ? err.paymentRecord.id
                  : null,
                // isCustomerInitiatedPaymentIntent (stripe-webhook.js) matches
                // on this prefix — keep it exactly.
                failure_reason: 'Customer authentication required (3DS) — parked, no retry scheduled',
              });
          } catch (parkErr) {
            logger.error(`[billing-cron] Could not park payment ${payment.id} after 3DS demand: ${parkErr.message}`);
          }
          if (!parkedRows) {
            logger.error(`[billing-cron] SCA park update for payment ${payment.id} did not apply — row left armed, no sca_required event, PI not cancelled, no office alert; the next sweep retries this branch`);
            continue;
          }
          await logAutopay(payment.customer_id, 'sca_required', {
            amountCents: Math.round(parseFloat(payment.amount) * 100),
            paymentId: payment.id,
            details: { source: 'autopay_retry', stripe_payment_intent_id: err.stripePaymentIntentId },
          }).catch(() => {});
          await require('./autopay-sca-parked').parkScaChargeForOffice(customer, err, { amount: payment.amount, source: 'autopay_retry' });
          logger.warn(`[billing-cron] SCA required on retry for customer id=${customer.id} — ladder parked`);
          continue;
        }

        // STRIPE_AMBIGUOUS_OUTCOME — the retry attempt died without a
        // PI; Stripe may have processed it. A further rung with a fresh
        // key is a double-charge vector. Park BOTH rows non-collectible
        // for manual reconciliation.
        if (err.code === 'STRIPE_AMBIGUOUS_OUTCOME') {
          if (err.paymentRecord?.id && err.paymentRecord.id !== payment.id) {
            await db('payments').where({ id: err.paymentRecord.id }).update({
              next_retry_at: null,
              superseded_by_payment_id: err.paymentRecord.id,
              failure_reason: 'Ambiguous Stripe outcome on retry — reconcile before re-charging',
            }).catch((parkErr) => logger.error(`[billing-cron] Could not park ambiguous attempt row ${err.paymentRecord.id}: ${parkErr.message}`));
          }
          await db('payments').where({ id: payment.id }).update({
            retry_count: payment.retry_count + 1,
            next_retry_at: null,
            superseded_by_payment_id: payment.id,
            failure_reason: 'Retry outcome ambiguous at Stripe — parked for manual reconciliation',
          }).catch((parkErr) => logger.error(`[billing-cron] Could not park original row ${payment.id} after ambiguous retry: ${parkErr.message}`));
          await logAutopay(payment.customer_id, 'retry_failed', {
            amountCents: Math.round(parseFloat(payment.amount) * 100),
            paymentId: payment.id,
            details: { source: 'autopay_retry', reason: 'ambiguous_stripe_outcome', parked: true },
          }).catch(() => {});
          try {
            await insertFencedHealthAlert({
              customer_id: payment.customer_id,
              alert_type: 'payment_failure',
              severity: 'high',
              title: `Autopay retry outcome AMBIGUOUS — $${parseFloat(payment.amount).toFixed(2)}`,
              description: `The retry of payment ${payment.id} failed without Stripe returning a PaymentIntent — the charge may or may not have gone through. Verify in the Stripe dashboard, then re-charge or mark reconciled. The ladder is parked.`,
              trigger_data: JSON.stringify({ payment_id: payment.id, attempt_payment_id: err.paymentRecord?.id || null, source: 'autopay_retry_ambiguous_parked' }),
            });
          } catch (alertErr) {
            logger.error(`[billing-cron] Ambiguous-retry alert creation failed: ${alertErr.message}`);
          }
          logger.warn(`[billing-cron] AMBIGUOUS retry outcome for payment ${payment.id} — both rows parked`);
          continue;
        }

        failedAgain++;
        const newRetryCount = payment.retry_count + 1;

        logger.error(`[billing-cron] Retry #${newRetryCount} failed for customer id=${customer.id}: ${err.message}`);

        // charge() inserted a fresh failed row for this declined retry
        // attempt. The ORIGINAL row stays canonical — it carries the
        // retry ladder — so supersede the new attempt row, otherwise
        // one obligation is summed twice by /balance and the AI
        // billing tools (and could be paid twice).
        if (err.paymentRecord?.id && err.paymentRecord.id !== payment.id) {
          await db('payments')
            .where({ id: err.paymentRecord.id })
            .update({ superseded_by_payment_id: payment.id })
            .catch((updateErr) => logger.error(`[billing-cron] Could not supersede retry-attempt row ${err.paymentRecord.id}: ${updateErr.message}`));
        }

        const retryEval = await evaluateRetryFailure({ payment, originalMeta, customer, err, newRetryCount, attemptedMethodType, originMethodType });
        if (retryEval.isFinalFailure) {
          // Final failure — escalate
          const { finalRetryCount, failureReason, hardDeclineGraceExpired, isBank, achCapHit, finalLogExtra } = retryEval;
          await db('payments').where({ id: payment.id }).update({
            retry_count: finalRetryCount, next_retry_at: null, failure_reason: failureReason,
          });

          const amount = parseFloat(payment.amount).toFixed(2);

          // Send final failure SMS — carries the actionable update-card link
          // and the correct Waves callback number. (Previous copy had the
          // wrong area code — 239 instead of 941.)
          try {
            // THIS attempt's gross, not the original obligation's.
            // charge() recomputes the total for the customer's CURRENT
            // tender and attaches the row it inserted as err.paymentRecord,
            // so a customer who moved from card to ACH between attempts is
            // quoted what we actually just tried to take. payment.amount
            // would still carry the old surcharged gross and disagree with
            // Stripe to the cent. No fallback: every other value in scope
            // can misstate the current attempt, and the amount-agreement
            // rule makes a wrong figure worse than no text (the catch below
            // logs it).
            const amountText = resolveSmsAmount(err.paymentRecord?.amount);
            if (!amountText) throw new Error(`no attempt amount for retry of payment ${payment.id} (paymentRecord ${err.paymentRecord?.id || 'missing'})`);
            const body = await renderTemplate('autopay_retry_final_failed',
              { first_name: customer.first_name, amount: amountText, update_card_url: BILLING_PORTAL_URL },
              { workflow: 'autopay_retry_final_failed', entity_type: 'payment', entity_id: payment.id },
            );
            await sendBillingSmsIfRendered({
              customer,
              body,
              purpose: 'payment_failure',
              messageType: 'autopay_retry_final_failed',
              entryPoint: 'autopay_retry_final_failed',
              paymentId: payment.id, attemptPaymentId: err.paymentRecord?.id, retryCount: finalRetryCount,
            });
          } catch (smsErr) {
            logger.error(`[billing-cron] Final SMS failed: ${smsErr.message}`);
          }

          // Pause service so we stop burning charges (next month's cron skips
          // customers with service_paused_at set) and so dispatch can see the
          // billing issue before dispatching the next visit. pauseOutcome
          // drives every downstream message — three DISTINCT states,
          // because "a payment settled" (veto) and "the write blew up"
          // (error) demand opposite operator reactions: the first needs
          // nothing, the second needs someone to look at the pause that
          // never landed.
          let pauseOutcome = 'error';
          try {
            // Concurrent-settlement guard, IN the UPDATE's predicate: if
            // any payment of this customer's settled since this attempt
            // began (a portal payment racing the exhaustion), pausing would
            // strand them — the auto-clear in billing-pause.js only fires on
            // settlements whose webhook ARRIVES after a pause exists.
            // status='paid' ONLY (an ACH 'processing' row is accepted, not
            // settled, and can still bounce; when it does settle, its
            // succeeded webhook finds the pause and auto-clears it).
            //
            // WHEN it settled: webhook-recorded rows carry Stripe's own
            // settlement moment in metadata.settled_event_at — local write
            // times lie for those (a delayed redelivery of a days-old
            // success creates/touches its row NOW and must not pose as
            // fresh money). Rows WITHOUT the stamp are synchronous local
            // recordings (stripe.js charge()), where created_at IS the
            // settlement moment. One atomic statement, so no
            // settled-and-committed payment slips between a check and the
            // write; a webhook transaction still uncommitted at the
            // UPDATE's snapshot is caught by its own post-commit clear.
            // The pause is stamped with the ATTEMPT ANCHOR, not "now":
            // service_paused_at then MEANS "the failure cycle this pause
            // answers to began here", and the auto-clear's ordering guard
            // becomes exact causality — a payment settling at-or-after this
            // moment raced the pause and clears it; anything earlier is
            // evidence the exhaustion already superseded. No heuristic
            // window, no extra column. (Cosmetics unaffected: the Customer
            // 360 banner renders the ET calendar date, and the attempt runs
            // for seconds, not days.)
            const pausedAt = attemptStartedAt;
            // Stripe's event.created is INTEGER SECONDS; a settlement later
            // in the same second as attemptStartedAt would stamp a floored
            // settled_event_at that compares as earlier and slip the veto.
            // Floor the anchor to the second — widening the veto by <1s is
            // the safe direction (an extra veto self-heals via the clear;
            // a missed one strands the customer).
            const attemptAnchor = new Date(Math.floor(attemptStartedAt.getTime() / 1000) * 1000);
            const pausedRows = await db('customers')
              .where({ id: payment.customer_id })
              // Never OVERWRITE an existing pause: a manual pause set while
              // this retry was in flight would be silently converted into an
              // auto-clearable autopay_final_failure one — and a later
              // payment would clear a pause the UI promises only clears
              // manually.
              .whereNull('service_paused_at')
              .whereNotExists(
                db('payments')
                  .select(db.raw('1'))
                  .whereRaw('payments.customer_id = customers.id')
                  .where('payments.status', 'paid')
                  // MIRRORS the auto-clear's eligibility (stripe-webhook
                  // maybeAutoClearBillingPauseForIntent): money the clear
                  // would never fire on must not veto the pause either, or
                  // the two sides disagree about the same dollar. A no-show
                  // fee is not a balance payment, and statement/payer rows
                  // are the PAYER's tender — neither says anything about
                  // the homeowner's dead card.
                  .whereRaw("(payments.metadata->>'purpose') IS DISTINCT FROM 'card_hold_no_show_fee'")
                  .whereNull('payments.statement_id')
                  .whereRaw("(payments.metadata->>'payer_id') IS NULL")
                  .where(function settledSinceAttempt() {
                    this.whereRaw("(payments.metadata->>'settled_event_at')::timestamptz >= ?", [attemptAnchor])
                      .orWhere(function unstampedLocalRecording() {
                        this.whereRaw("(payments.metadata->>'settled_event_at') IS NULL")
                          .andWhere('payments.created_at', '>=', attemptAnchor);
                      });
                  }),
              )
              .update({
                service_paused_at: pausedAt,
                service_pause_reason: 'autopay_final_failure',
              });
            if (!pausedRows) {
              // Two distinct reasons the UPDATE matched nothing, and they
              // demand different messages: an existing pause (preserved) vs
              // a settlement veto (customer just paid).
              const existing = await db('customers')
                .where({ id: payment.customer_id })
                .first('service_paused_at', 'service_pause_reason');
              if (existing?.service_paused_at) {
                pauseOutcome = 'already_paused';
                logger.warn(`[billing-cron] NOT pausing customer ${payment.customer_id} — an existing pause (${existing.service_pause_reason || 'no reason'}) is preserved`);
              } else {
                pauseOutcome = 'settlement_veto';
                logger.warn(`[billing-cron] NOT pausing customer ${payment.customer_id} — a payment settled during the final retry attempt`);
              }
            } else {
              pauseOutcome = 'applied';
              void AccountMembershipEmail.sendMembershipPaused({
                customerId: payment.customer_id,
                effectiveDate: pausedAt,
                reason: 'Payment retry attempts were exhausted',
              }).catch((emailErr) => logger.warn(`[billing-cron] service pause email failed for customer ${payment.customer_id}: ${emailErr.message}`));
            }
          } catch (pauseErr) {
            logger.error(`[billing-cron] Service pause failed: ${pauseErr.message}`);
          }

          // Tell the office so Virginia can reach out (the health alert alone sits on a dashboard). Quiet:
          // Activity and the needs-me list; each failed attempt already rang its own payment-failed bell.
          const pauseLine = {
            applied: 'service is paused until the card is updated',
            settlement_veto: 'a payment settled during the attempt, so service is not paused',
            already_paused: 'an earlier pause stays in place',
          }[pauseOutcome] || 'the pause did not save, so service is not paused';
          const pauseSummary = {
            applied: 'Service auto-paused.',
            settlement_veto: 'Not paused — a payment settled during the attempt.',
            already_paused: 'Existing pause preserved.',
          }[pauseOutcome] || 'PAUSE WRITE FAILED — customer is not paused; investigate.';
          const finalCopy = buildFinalFailureCopy({ err, hardDeclineGraceExpired, isBank, achCapHit, amount, pauseLine, pauseSummary, customer });
          await alertOwner('autopay-exhausted', customer, {
            actions: [(who) => `get an updated card from ${who}`, (who) => `get ${who}'s card updated`],
            why: finalCopy.why, text: finalCopy.ownerText, key: payment.id,
          });

          // Create health alert for admin review
          try {
            await insertFencedHealthAlert({
              customer_id: payment.customer_id, alert_type: 'payment_failure', severity: 'high',
              title: finalCopy.alertTitle, description: finalCopy.alertDescription,
              trigger_data: JSON.stringify({
                payment_id: payment.id, amount: payment.amount, retry_count: finalRetryCount,
                service_paused: pauseOutcome === 'applied', pause_outcome: pauseOutcome, ...finalLogExtra,
              }),
            });
          } catch (alertErr) {
            logger.error(`[billing-cron] Health alert creation failed: ${alertErr.message}`);
          }

          await logAutopay(payment.customer_id, 'retry_failed', {
            amountCents: Math.round(parseFloat(payment.amount) * 100), paymentId: payment.id,
            details: { source: 'autopay', retry_count: finalRetryCount, reason: err.message, final: true, service_paused: pauseOutcome === 'applied', pause_outcome: pauseOutcome, ...finalLogExtra },
          });

          logger.warn(`[billing-cron] ESCALATED: customer id=${customer.id} — ladder ended (retries=${finalRetryCount}), pause outcome: ${pauseOutcome}`);
        } else {
          // Schedule next retry — or park until Day-6 grace expiry on hard card decline
          const defaultNextRetry = new Date();
          const delayIndex = Math.min(newRetryCount, RETRY_DELAYS_DAYS.length - 1);
          defaultNextRetry.setDate(defaultNextRetry.getDate() + RETRY_DELAYS_DAYS[delayIndex]);

          const emailChoice = await paymentIssueEmailChoice(customer.id);
          const { retryAt: nextRetry, emailDescriptor, parkedNoRetry, attemptPaymentId, metadataUpdate, logExtra } = await planRetrySchedule({
            customer, paymentId: payment.id, paymentRecord: err.paymentRecord || payment, originalMeta, err,
            defaultRetryAt: defaultNextRetry, graceAnchor: graceAnchorForPayment(payment, err), emailChoice,
            priorAchRetries: retryEval.priorAchRetries,
          });

          await db('payments').where({ id: payment.id }).update({
            retry_count: newRetryCount, next_retry_at: nextRetry.toISOString(), failure_reason: err.message, ...metadataUpdate,
          });

          await logAutopay(payment.customer_id, 'retry_failed', {
            amountCents: Math.round(parseFloat(payment.amount) * 100), paymentId: payment.id,
            details: { source: 'autopay', retry_count: newRetryCount, reason: err.message, next_retry_at: nextRetry.toISOString(), ...logExtra },
          });

          const hasPaymentIssueEmailLeg = emailChoice !== false;
          // Send retry SMS with update-card link (skip retry-promising SMS on parked hard declines)
          if (!parkedNoRetry) {
            try {
              // Same rule as the final-failure site above: this attempt's
              // recomputed gross, never the original obligation's.
              const amountText = resolveSmsAmount(err.paymentRecord?.amount);
              if (!amountText) throw new Error(`no attempt amount for retry of payment ${payment.id} (paymentRecord ${err.paymentRecord?.id || 'missing'})`);
              const body = await renderTemplate('autopay_retry_failed',
                { first_name: customer.first_name, amount: amountText, update_card_url: BILLING_PORTAL_URL },
                { workflow: 'autopay_retry_failed', entity_type: 'payment', entity_id: payment.id },
              );
              await sendBillingSmsIfRendered({
                customer,
                body,
                purpose: 'payment_failure',
                messageType: 'autopay_retry_failed',
                entryPoint: 'autopay_retry_failed',
                paymentId: payment.id, attemptPaymentId: err.paymentRecord?.id, retryCount: newRetryCount,
                hasEmailLeg: hasPaymentIssueEmailLeg,
              });
            } catch (smsErr) {
              logger.error(`[billing-cron] Retry SMS failed: ${smsErr.message}`);
            }
          }

          // Same gate swap as the initial-failure path: with the sequence
          // covering this failure episode (14-day dedupe means this call is
          // usually a no-op re-enroll, which is the point — one email per
          // episode), the per-retry transactional notice stays quiet. The
          // retry SMS above is unchanged. Same covered-reasons contract as
          // the initial-failure site: paused sequence, suppression, or error
          // fall back to the transactional notice — dunning never goes
          // email-silent.
          let retryEmailed = false;
          if (hasPaymentIssueEmailLeg && !emailDescriptor && parkedNoRetry) {
            await BillingRetryEmail.sendPaymentFailedNotice({
              customerId: customer.id, paymentId: attemptPaymentId || payment.id, legacy: true,
            }).catch((emailErr) => logger.warn(`[billing-cron] Parked payment-failed email failed for payment ${payment.id}: ${emailErr.message}`));
            retryEmailed = true;
          }
          if (hasPaymentIssueEmailLeg && !emailDescriptor && !retryEmailed && isEnabled('paymentFailedEnroll')) {
            const { enrollSequenceFromEvent } = require('./automation-enroll');
            const enrollResult = await enrollSequenceFromEvent({
              templateKey: 'payment_failed',
              customerId: customer.id,
              dedupe: 14,
              recipient: 'billing',
              checkSuppression: true,
              retryFailedUnsent: false,
              source: 'autopay_retry_failure',
            });
            retryEmailed = ['enrolled', 'deduped', 'no_email', 'no_customer'].includes(enrollResult.reason);
          }
          if (hasPaymentIssueEmailLeg && !emailDescriptor && !retryEmailed) {
            await BillingRetryEmail.sendPaymentRetryNotice({
              customerId: customer.id,
              paymentId: payment.id,
              retryDate: nextRetry,
              legacy: true,
            }).catch((emailErr) => {
              logger.warn(`[billing-cron] Retry notice email failed for payment ${payment.id}: ${emailErr.message}`);
            });
          }
          if (emailDescriptor) {
            await BillingRetryEmail.reconcilePendingNotices({ paymentId: payment.id })
              .catch((emailErr) => logger.warn(`[billing-cron] Retry notice queue deferred for payment ${payment.id}: ${emailErr.message}`));
          }
        }
        continue;
      }

      // ADMIN-BUG-R11 / Codex round-2 P0: either the cross-process
      // collection claim is held elsewhere for this customer (a deploy
      // overlap racing charge-now or the monthly cron), or the in-lock
      // recheck's verdict changed to something other than collectible
      // (most notably a sibling attempt's unresolved Stripe outcome) — no
      // charge was attempted either way, so leave this row exactly as
      // armed; the next sweep tick reclassifies it from scratch.
      if (deferredClaimHeldElsewhere) {
        logger.warn(`[billing-cron] Retry for payment ${payment.id} deferred for customer ${payment.customer_id}; left armed for next tick`);
        continue;
      }

      // ADMIN-BUG-R11: the collection lock's re-check found this obligation
      // already collected through another door — resolve exactly like the
      // pre-charge ALREADY_COLLECTED branch above (no charge was made; no
      // new payment row exists to supersede this one with is wrong here, so
      // point at the collector that actually won the race).
      if (raceAlreadyCollectedId) {
        await db('payments')
          .where({ id: payment.id })
          .update({
            next_retry_at: null,
            superseded_by_payment_id: raceAlreadyCollectedId,
            failure_reason: db.raw(
              'COALESCE(failure_reason, \'\') || ? ',
              [` — resolved: ${obligationMonth} already collected by payment ${raceAlreadyCollectedId} (caught under the collection lock)`],
            ),
          }).catch((updErr) => logger.error(`[billing-cron] retry disarm (already collected, late race) failed for payment ${payment.id}: ${updErr.message}`));
        await logAutopay(payment.customer_id, 'skipped_already_paid', {
          paymentId: payment.id,
          details: { source: 'autopay_retry', collected_by_payment_id: raceAlreadyCollectedId, billed_month: obligationMonth, ladder_stopped: true },
        }).catch(() => {});
        logger.info(`[billing-cron] Retry for payment ${payment.id} skipped — ${obligationMonth} already collected by payment ${raceAlreadyCollectedId} (caught under the collection lock)`);
        continue;
      }

      // ── Charge succeeded — from here on, NEVER re-enter the failure
      // ladder. A post-charge DB error must not arm another retry
      // against money already taken.

      // Resolve the original attempt WITHOUT flipping it to 'paid' —
      // the retry charge inserted its own paid row, and one Stripe
      // charge must produce exactly one paid ledger row (the old
      // status flip double-counted revenue and showed a duplicate
      // charge in the customer's payment history, with the FAILED
      // attempt's PI id wearing status='paid'). The attempt stays
      // 'failed' (it did fail); superseded_by_payment_id is what
      // takes it out of every outstanding-balance sum (billing-v2
      // /balance, AI tools), and next_retry_at=null drops it out of
      // the sweep.
      try {
        await db('payments')
          .where({ id: payment.id })
          .update({
            retry_count: payment.retry_count + 1,
            next_retry_at: null,
            superseded_by_payment_id: newPayment?.id || null,
            metadata: JSON.stringify({
              ...originalMeta,
              retried_at: now,
              retry_payment_id: newPayment?.id || null,
              superseded_by_retry: true,
            }),
          });
      } catch (supersedeErr) {
        logger.error(`[billing-cron] CRITICAL: retry charged (payment ${newPayment?.id}) but supersede update on original ${payment.id} failed: ${supersedeErr.message}`);
        // Minimal fallback: disarm the sweep AND mark the row
        // superseded so it can't be shown as owed (the full update may
        // have failed on the metadata write). If even this fails, the
        // durable rung key makes the next run replay the same PI and
        // land back here.
        await db('payments').where({ id: payment.id }).update({
          next_retry_at: null,
          superseded_by_payment_id: newPayment?.id || payment.id,
          failure_reason: `Collected by retry payment ${newPayment?.id || '(id unknown)'} — full supersede update failed, reconcile metadata manually`,
        }).catch(() => {});
        try {
          await insertFencedHealthAlert({
            customer_id: payment.customer_id,
            alert_type: 'payment_failure',
            severity: 'high',
            title: `Retry collected but original payment ${payment.id} not superseded`,
            description: `The retry charge succeeded (payment ${newPayment?.id || 'unknown'}) but the original failed row could not be marked superseded — it may still show as owed. Reconcile manually.`,
            trigger_data: JSON.stringify({ payment_id: payment.id, retry_payment_id: newPayment?.id || null, source: 'autopay_retry_supersede_failed' }),
          });
        } catch (alertErr) {
          logger.error(`[billing-cron] Supersede-failure alert creation failed: ${alertErr.message}`);
        }
      }

      const settled = newPayment?.status === 'paid';
      if (settled) {
        succeeded++;
        await require('./payment-failed-alert-close').closePaymentFailedAlertsForMonthlyDues({
          customerId: payment.customer_id,
          billedMonth: obligationMonth,
        });
      } else {
        processing++;
      }

      // Log what was ACTUALLY collected — the retry recomputes the
      // total for the customer's current tender (a credit-card failure
      // retried on ACH/debit collects less than the old surcharged
      // gross), and autopay_log is the billing-dispute audit trail.
      await logAutopay(payment.customer_id, settled ? 'retry_success' : 'retry_processing', {
        amountCents: Math.round(parseFloat(newPayment?.amount ?? baseAmount) * 100),
        paymentId: newPayment?.id || null,
        details: { source: 'autopay', retry_count: payment.retry_count + 1, original_payment_id: payment.id, original_amount: payment.amount },
      }).catch((logErr) => logger.error(`[billing-cron] retry_success log failed: ${logErr.message}`));

      // Async retries remain disarmed above; the webhook handles settlement or bounce.
      if (!settled) continue;

      // Send success SMS with receipt
      let retryReceiptUrl = null;
      try {
        const rawMeta = newPayment?.metadata;
        const meta = rawMeta ? (typeof rawMeta === 'string' ? JSON.parse(rawMeta) : rawMeta) : {};
        retryReceiptUrl = meta.stripe_receipt_url || null;
      } catch (e) { /* ignore */ }
      try {
        const receiptLine = retryReceiptUrl ? ` View your receipt: ${retryReceiptUrl}` : '';
        // The row the successful retry wrote. Not baseAmount: that is the
        // pre-surcharge base this attempt was computed FROM, not what the
        // customer was charged.
        const amountText = resolveSmsAmount(newPayment?.amount);
        if (!amountText) throw new Error(`no collected amount for retry of payment ${payment.id} (newPayment ${newPayment?.id || 'missing'})`);
        const body = await renderTemplate('autopay_retry_success',
          { first_name: customer.first_name, amount: amountText, receipt_line: receiptLine },
          { workflow: 'autopay_retry_success', entity_type: 'payment', entity_id: payment.id },
        );
        await sendBillingSmsIfRendered({
          customer,
          body,
          purpose: 'payment_receipt',
          messageType: 'autopay_retry_success',
          entryPoint: 'autopay_retry_success',
          paymentId: newPayment.id,
        });
      } catch (smsErr) {
        logger.error(`[billing-cron] Success SMS failed: ${smsErr.message}`);
      }

      logger.info(`[billing-cron] Retry succeeded for customer id=${customer.id}: $${newPayment?.amount ?? baseAmount}`);
    }

    logger.info(`[billing-cron] Retries complete: ${retried} attempted, ${succeeded} succeeded, ${processing} processing, ${failedAgain} failed again`);

    return { retried, succeeded, processing, failed: failedAgain };
  },
};

const rawProcessMonthlyBilling = BillingCron.processMonthlyBilling;
BillingCron.processMonthlyBilling = function processMonthlyBilling(...args) {
  return withRunBudget('writer:monthly_billing', () => rawProcessMonthlyBilling.apply(this, args));
};
const rawProcessPaymentRetries = BillingCron.processPaymentRetries;
BillingCron.processPaymentRetries = function processPaymentRetries(...args) {
  return withRunBudget('writer:payment_retry', () => rawProcessPaymentRetries.apply(this, args));
};

module.exports = BillingCron;
// Exposed for the stripe-webhook async-bounce arming path, which mirrors the
// synchronous catch's first-rung cadence (RETRY_DELAYS_DAYS[0]) exactly.
module.exports.RETRY_DELAYS_DAYS = RETRY_DELAYS_DAYS;
module.exports.resolveSmsAmount = resolveSmsAmount;
