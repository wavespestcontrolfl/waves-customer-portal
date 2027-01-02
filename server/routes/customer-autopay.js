const express = require('express');
const router = express.Router();
const rateLimit = require('express-rate-limit');
const Stripe = require('stripe');
const { authenticate, isCancelledCustomerRow } = require('../middleware/auth');
const db = require('../models/db');
const logger = require('../services/logger');
const stripeConfig = require('../config/stripe-config');
const { logAutopay, getRecent } = require('../services/autopay-log');
const {
  isChargeableAutopayMethod,
  getChargeableAutopayMethod,
  getAutopaySelectedMethodIds,
  isBankMethodType,
  isExpiredCardMethod,
  isPaused,
} = require('../services/autopay-eligibility');
const { isEnabled } = require('../config/feature-gates');
const { etDateString, addETDays } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');
const { computeChargeAmount, isCardMethodType } = require('../services/stripe-pricing');
const PaymentLifecycleEmail = require('../services/payment-lifecycle-email');
const { AUTOPAY_OFF_UPDATES, disableAutopayInTransaction, sendAutopayDisabledNotice } = require('../services/autopay-disable');
const { isContactIdentity } = require('../services/contact-capabilities');
const {
  guardContactAutopayRead,
  requireContactWalletUnlocked,
  assertContactAutopayAuthorizedInTx,
  sendContactAccessError,
  notifyHolderIfContact,
  notifyAutopayChangeIfContact,
} = require('../services/contact-access-grants');

async function checkAutopayConsentRequirement(req, selectedPaymentMethod) {
  const ConsentService = require('../services/payment-method-consents');
  const hasConsent = await ConsentService.hasEnrollmentScopedConsent(
    req.customerId,
    selectedPaymentMethod.stripe_payment_method_id,
  );
  if (hasConsent) return { needsRecord: false };
  if (req.body?.consent_accepted !== true) {
    return {
      status: 409,
      body: {
        error: 'This payment method has not been authorized for Auto Pay yet. Review and accept the authorization to continue.',
        code: 'consent_required',
        method_type: selectedPaymentMethod.method_type || 'card',
      },
    };
  }
  const { consentVersionStaleResponse, renderedConsentVersionIsCurrent } = require('../services/payment-method-consent-text');
  if (!renderedConsentVersionIsCurrent(req.body?.consentTextVersion)) {
    return { status: 409, body: consentVersionStaleResponse() };
  }
  return { needsRecord: true };
}

async function recordAutopayConsentInTx(trx, req, selectedPaymentMethod, needsRecord) {
  if (!needsRecord) return;
  const ConsentService = require('../services/payment-method-consents');
  await ConsentService.recordConsent({
    customerId: req.customerId,
    paymentMethodId: selectedPaymentMethod.id,
    stripePaymentMethodId: selectedPaymentMethod.stripe_payment_method_id,
    source: 'portal_autopay_enable',
    methodType: selectedPaymentMethod.method_type || 'card',
    ip: req.ip,
    userAgent: req.get('user-agent') || null,
    database: trx,
  });
}

async function updateAutopayPauseUnderLock(req, patch) {
  if (!isContactIdentity(req)) {
    await db('customers').where({ id: req.customerId }).update(patch);
    return;
  }
  await db.transaction(async (trx) => {
    await assertContactAutopayAuthorizedInTx(trx, req);
    await trx('customers').where({ id: req.customerId }).update(patch);
  });
}

router.use(authenticate);

let _stripe;
function getStripe() {
  if (_stripe) return _stripe;
  if (!stripeConfig.secretKey) return null;
  _stripe = new Stripe(stripeConfig.secretKey, { apiVersion: '2024-12-18.acacia' });
  return _stripe;
}

// Annual rate review (dark, GATE_RATE_REVIEW): a delivered, not-yet-applied
// rate change shows on the billing card as the upcoming rate and the next
// charge at it. The charge comes from the one surcharge authority for the
// method Auto Pay will charge, over the account's whole debit — never
// base-rate arithmetic; only the monthly dues have an exact next charge
// (amount + date); no Auto Pay method, a pause covering that date, or any
// other lane = nothing to announce (nextCharge null). Gate off or
// nothing pending = no field (byte-identical payload); a read failure omits
// the field, never the card.
async function rateChangesField(customerId, { autopayEnabled, method, funding, customer, monthlyBilling }) {
  try {
    const changes = await require('../services/rate-review-comms').upcomingRateChanges(customerId);
    if (!changes.length) return {};
    // An annual-prepay invoice still awaiting payment: the dues cron skips the account
    // (getPaymentPendingCustomerIds), so no monthly charge is announced. Unreadable = none.
    const prepayPending = await require('../services/annual-prepay-renewals')
      .getPaymentPendingCustomerIds(undefined, undefined, { throwOnError: true })
      .then((ids) => [...ids].map(String).includes(String(customerId)), () => true);
    const out = { rate_changes: changes.map(({ chargeCents, chargeDate, ...change }) => {
      const at = chargeDate ? new Date(`${chargeDate}T16:00:00Z`) : null;
      // Announced only when that debit will really run on this method: the
      // account still bills monthly dues (the lane the cron charges), Auto
      // Pay is on, no prepay invoice is pending, no pause covers the date (the cron's isPaused), service is
      // not paused after failed payments (the cron skips service_paused_at) and
      // the method is not a card expired by then (charge() refuses it).
      const runs = monthlyBilling && autopayEnabled && method && chargeCents > 0 && at
        && !prepayPending && !customer.service_paused_at && !isPaused(customer, at) && !(isCardMethodType(method.method_type) && isExpiredCardMethod(method, at));
      const charge = runs ? computeChargeAmount(chargeCents / 100, method.method_type, { funding }) : null;
      return { ...change, nextCharge: charge ? { total: charge.total, base: charge.base, surcharge: charge.surcharge, date: chargeDate } : null };
    }) };
    // The card's own "Next charge" is the same debit when the dates meet:
    // it must state the new amount too, never two totals for one charge.
    const nextDay = dateOnlyString(customer.next_charge_date);
    const sameDebit = out.rate_changes.map((c) => c.nextCharge).filter((c) => c && nextDay && c.date === nextDay).pop();
    if (sameDebit) Object.assign(out, { next_charge_amount: sameDebit.total, next_charge_base_amount: sameDebit.base, next_charge_surcharge_amount: sameDebit.surcharge });
    return out;
  } catch (err) {
    logger.warn(`[customer-autopay] upcoming rate changes read failed: ${err.message}`);
    return {};
  }
}

async function resolveAutopayCardFunding(paymentMethod) {
  if (!paymentMethod
    || paymentMethod.card_funding
    || !paymentMethod.stripe_payment_method_id
    || !isCardMethodType(paymentMethod.method_type)) {
    return paymentMethod?.card_funding || null;
  }

  const stripe = getStripe();
  if (!stripe) return null;

  try {
    const stripePaymentMethod = await stripe.paymentMethods.retrieve(paymentMethod.stripe_payment_method_id);
    const funding = stripePaymentMethod?.card?.funding || null;
    if (funding) {
      paymentMethod.card_funding = funding;
      await db('payment_methods')
        .where({ id: paymentMethod.id })
        .update({
          card_funding: funding,
          card_funding_checked_at: new Date().toISOString(),
        });
    }
    return funding;
  } catch (err) {
    logger.warn(`[autopay] Funding lookup failed for payment method ${paymentMethod.id}: ${err.message}`);
    return null;
  }
}

// Throttle autopay mutations per authenticated customer to prevent rapid toggling
// or accidental DoS of the billing pipeline.
const autopayWriteLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 6,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.customerId || req.ip,
  message: { error: 'Too many autopay updates. Please wait a moment and try again.' },
});

/**
 * GET /api/billing/autopay — current autopay state for the authenticated customer.
 */
router.get('/', guardContactAutopayRead, async (req, res, next) => {
  try {
    const customer = await db('customers')
      .where({ id: req.customerId })
      .select(
        'id', 'monthly_rate', 'waveguard_tier',
        'autopay_enabled', 'autopay_paused_until', 'autopay_pause_reason',
        'autopay_payment_method_id', 'billing_day', 'next_charge_date',
        'ach_status', 'service_paused_at',
      )
      .first();

    if (!customer) return res.status(404).json({ error: 'Customer not found' });

    // C4: a cancelled session reaches this read only for the Billing tab's
    // Auto Pay status banner — it never renders saved methods, so the
    // saved-method details (brand, last four, expiry, bank) that the
    // /billing/cards exclusion keeps unreadable must not ride out through
    // this payload either (codex GH r5 P2). Status scalars only; every
    // method-shaped field is empty/null below.
    const cancelledRead = isCancelledCustomerRow(req.customer);

    const paymentMethods = cancelledRead ? [] : await db('payment_methods')
      .where({ customer_id: req.customerId })
      .select(
        'id',
        db.raw('card_brand as brand'),
        db.raw('last_four as last4'),
        'exp_month', 'exp_year', 'is_default', 'autopay_enabled', 'method_type',
        'bank_name', 'ach_status',
      )
      .orderBy('is_default', 'desc')
      .orderBy('created_at', 'desc');

    const autopayPaused = isPaused(customer);

    // The method this page calls "Charging … ending in" must be the one
    // charge() would actually bill (owner ruling 2026-08-27, P1): the old
    // unordered .first() on default+enabled ignored the enrollment pointer,
    // so with legacy duplicate defaults the portal could show 1234 while
    // collection charged 5678. Same resolver as stripe.js charge() and the
    // expiry warnings; re-read the full row for the funding/brand fields.
    const resolvedAutopayMethod = cancelledRead ? null : await getChargeableAutopayMethod(customer, db);
    // The resolver returns the pointer row NORMALIZED (is_default:true —
    // charge() honors the pointer regardless of the stored flag); the
    // re-read only adds the display fields, it must not overwrite that
    // (GH codex r4 P1: a raw is_default:false would fail the recheck
    // below and show "off" while collection still charges the pointer).
    const chargeableAutopayMethod = resolvedAutopayMethod
      ? {
        ...(await db('payment_methods')
          .where({ id: resolvedAutopayMethod.id, customer_id: req.customerId })
          .first('card_funding', 'card_brand', 'stripe_payment_method_id', 'method_type', 'exp_month', 'exp_year', 'ach_status') || {}),
        ...resolvedAutopayMethod,
      }
      : null;
    // Row-hierarchy identity for the Payment Methods list: every row Auto
    // Pay is USING (resolver pick + pointer, expired included) — the same
    // set DELETE /cards/:id refuses under the removal guard.
    const selectedMethodIds = cancelledRead ? [] : await getAutopaySelectedMethodIds(customer, db);
    // Mirror customerOnAutopay's ACH-health rule (Codex round-12): when
    // customers.ach_status is non-empty and not 'active'
    // (needs_verification / suspended), collection refuses everything but a
    // card — reporting 'active' for an unhealthy bank default would promise
    // auto-charges that will actually fall back to manual payment.
    const achHealthBlocked = !!customer.ach_status && customer.ach_status !== 'active'
      && chargeableAutopayMethod?.method_type !== 'card';
    const hasAutopayMethod = isChargeableAutopayMethod(chargeableAutopayMethod) && !achHealthBlocked;
    // Per-application customers pay per completed visit — their autopay card
    // is HOW each visit charge collects, not a monthly subscription, and the
    // monthly cron skips them (GUARD 3b). Never project a monthly next-charge
    // from monthly_rate for them (Codex round-2): it advertises a charge that
    // will never run. Column-guarded read — pre-migration keeps legacy shape.
    let billingMode = null;
    let nonMonthlyBilling = false;
    try {
      const modeRow = await db('customers').where({ id: req.customerId }).first('billing_mode', 'waveguard_tier', 'monthly_rate');
      billingMode = modeRow?.billing_mode || null;
      // The projection must mirror the CRON's eligibility, which now runs
      // every NULL row through the lane resolver (GUARD 3c): a tier-less or
      // sentinel-tier NULL row resolves per_visit and is never dues-charged,
      // so projecting a monthly next-charge for it advertises a charge that
      // will not run (Codex r8; extends the round-2/5 explicit-mode rule).
      const { resolveBillingLane } = require('../services/billing-lane');
      nonMonthlyBilling = resolveBillingLane(modeRow || {}).mode !== 'monthly_membership';
    } catch { /* billing_mode column absent pre-migration — legacy monthly projection */ }
    const perApplicationBilling = billingMode === 'per_application';
    // Per-application collection takes ANY saved tender (owner ruling
    // 2026-07-09): chargeInvoiceWithSavedCard locks the PI to the saved
    // method's family (card settles inline, ACH rides processing→paid), so
    // an ACH default is a genuinely active Auto Pay state here too.
    const customerAutopayEnabled = !!customer.autopay_enabled && hasAutopayMethod;
    const autopayFunding = customerAutopayEnabled
      ? await resolveAutopayCardFunding(chargeableAutopayMethod)
      : null;
    // NULL monthly_rate = unpriced (manual quote pending), never $0: the
    // monthly cron filters monthly_rate > 0 and will not charge, so
    // projecting "Next charge: $0.00 on <date>" is false. Serialize null and
    // let the portal render an unpriced state (NULL-not-$0 rule).
    const hasMonthlyRate = Number(customer.monthly_rate) > 0;
    const nextCharge = customerAutopayEnabled && !nonMonthlyBilling && hasMonthlyRate
      ? computeChargeAmount(customer.monthly_rate, chargeableAutopayMethod.method_type, { funding: autopayFunding })
      : null;

    let state = 'disabled';
    if (customerAutopayEnabled && !autopayPaused) state = 'active';
    else if (customerAutopayEnabled && autopayPaused) state = 'paused';

    const recentEvents = cancelledRead ? [] : await getRecent(req.customerId, 10);

    res.json({
      state,
      autopay_enabled: customerAutopayEnabled,
      paused_until: customer.autopay_paused_until,
      pause_reason: customer.autopay_pause_reason,
      autopay_payment_method_id: hasAutopayMethod ? chargeableAutopayMethod.id : null,
      billing_day: customer.billing_day || 1,
      billing_mode: billingMode,
      // Resolver verdict for NULL modes (GUARD 3c parity) — the client
      // cannot resolve (no tier in this payload), so it needs the server's
      // answer to avoid falling back to a monthly_rate "next charge" the
      // cron will never run (Codex r9).
      non_monthly_billing: nonMonthlyBilling,
      next_charge_date: nonMonthlyBilling || !hasMonthlyRate ? null : customer.next_charge_date,
      next_charge_amount: nextCharge?.total ?? null,
      next_charge_base_amount: nextCharge?.base ?? null,
      next_charge_surcharge_amount: nextCharge?.surcharge ?? null,
      monthly_rate: customer.monthly_rate,
      waveguard_tier: customer.waveguard_tier,
      payment_methods: paymentMethods,
      autopay_selected_method_ids: selectedMethodIds,
      removal_guard: isEnabled('portalMethodRemovalGuard'),
      recent_events: recentEvents,
      // A cancelled account's read-only session: no upcoming rate (its service has ended).
      ...(cancelledRead ? {} : await rateChangesField(req.customerId, { autopayEnabled: customerAutopayEnabled, method: chargeableAutopayMethod, funding: autopayFunding, customer, monthlyBilling: !nonMonthlyBilling })),
    });
  } catch (err) { next(err); }
});

/**
 * PUT /api/billing/autopay — update autopay settings.
 * Body: { autopay_enabled?, autopay_payment_method_id?, billing_day? }
 */
router.put('/', autopayWriteLimiter, requireContactWalletUnlocked, async (req, res, next) => {
  try {
    const { autopay_enabled, billing_day } = req.body || {};
    // '' means "clear" (same as null) — but it must never reach the uuid
    // column: writing '' into customers.autopay_payment_method_id is a
    // Postgres cast error (500), so a disable that sent '' never landed.
    const autopay_payment_method_id = req.body?.autopay_payment_method_id === ''
      ? null
      : req.body?.autopay_payment_method_id;
    const updates = {};
    const events = [];

    const current = await db('customers')
      .where({ id: req.customerId })
      .select('autopay_enabled', 'autopay_payment_method_id', 'billing_day', 'ach_status')
      .first();

    if (!current) return res.status(404).json({ error: 'Customer not found' });

    const willBeEnabled = typeof autopay_enabled === 'boolean' ? autopay_enabled : current.autopay_enabled;

    let selectedPaymentMethod = null;
    if (autopay_payment_method_id) {
      selectedPaymentMethod = await db('payment_methods')
        .where({ id: autopay_payment_method_id, customer_id: req.customerId })
        .first('id', 'processor', 'stripe_payment_method_id', 'method_type', 'ach_status', 'exp_month', 'exp_year');
      if (!selectedPaymentMethod) return res.status(400).json({ error: 'Payment method not found' });
    } else if (autopay_payment_method_id === null) {
      selectedPaymentMethod = null;
    } else if (current.autopay_payment_method_id) {
      selectedPaymentMethod = await db('payment_methods')
        .where({ id: current.autopay_payment_method_id, customer_id: req.customerId })
        .first('id', 'processor', 'stripe_payment_method_id', 'method_type', 'ach_status', 'exp_month', 'exp_year');
    } else if (willBeEnabled) {
      selectedPaymentMethod = await db('payment_methods')
        .where({ customer_id: req.customerId, is_default: true, processor: 'stripe' })
        .whereNotNull('stripe_payment_method_id')
        .orderBy('created_at', 'desc')
        .first('id', 'processor', 'stripe_payment_method_id', 'method_type', 'ach_status', 'exp_month', 'exp_year');
    }

    if (
      willBeEnabled
      && autopay_payment_method_id === undefined
      && (!selectedPaymentMethod?.stripe_payment_method_id || selectedPaymentMethod?.processor !== 'stripe')
    ) {
      selectedPaymentMethod = await db('payment_methods')
        .where({ customer_id: req.customerId, is_default: true, processor: 'stripe' })
        .whereNotNull('stripe_payment_method_id')
        .orderBy('created_at', 'desc')
        .first('id', 'processor', 'stripe_payment_method_id', 'method_type', 'ach_status', 'exp_month', 'exp_year');
    }

    const methodCanChargeAutopay = selectedPaymentMethod?.processor === 'stripe'
      && !!selectedPaymentMethod?.stripe_payment_method_id;

    if (willBeEnabled && !methodCanChargeAutopay) {
      return res.status(400).json({ error: 'Add a payment method before enabling Auto Pay.' });
    }

    if (willBeEnabled && isExpiredCardMethod(selectedPaymentMethod)) {
      return res.status(400).json({
        error: 'This card is expired. Add a current payment method before enabling Auto Pay.',
      });
    }

    // A micro-deposit bank account that hasn't verified (or failed
    // verification) must not be put in charge of Auto Pay (portal ACH
    // lane): collection would debit an account that can't be debited and
    // Stripe's rejection would escalate through handleAchFailure. The
    // setup_intent.succeeded webhook flips the row to 'verified' and
    // enrolls it; until then the portal shows it as pending.
    if (willBeEnabled
      && isBankMethodType(selectedPaymentMethod?.method_type)
      && ['pending_verification', 'verification_failed'].includes(selectedPaymentMethod?.ach_status)) {
      return res.status(400).json({
        error: selectedPaymentMethod.ach_status === 'verification_failed'
          ? 'This bank account could not be verified. Remove it and add it again.'
          : 'This bank account is still being verified. You can use it for Auto Pay as soon as verification clears.',
      });
    }

    // Customer-level ACH block (Codex #2706 r3): while customers.ach_status
    // is non-active, customerOnAutopay/cron refuse every non-card method —
    // persisting Auto Pay flags onto a bank here would silently stop
    // collection while the UI shows Active. Reject honestly instead;
    // 'suspended' clears through a successful ACH payment (or
    // needs_verification through a bank verification).
    if (willBeEnabled
      && isBankMethodType(selectedPaymentMethod?.method_type)
      && current.ach_status && current.ach_status !== 'active') {
      return res.status(400).json({ error: 'Bank payments are unavailable on your account right now — Auto Pay needs a card until that clears.' });
    }

    if (typeof autopay_enabled === 'boolean' && autopay_enabled !== current.autopay_enabled) {
      updates.autopay_enabled = autopay_enabled;
      events.push({ type: autopay_enabled ? 'autopay_enabled' : 'autopay_disabled', details: {} });
      // Clear pause when disabling/enabling
      if (!autopay_enabled) Object.assign(updates, AUTOPAY_OFF_UPDATES);
    }

    if (autopay_payment_method_id !== undefined && autopay_payment_method_id !== current.autopay_payment_method_id) {
      updates.autopay_payment_method_id = autopay_payment_method_id;
      events.push({
        type: 'payment_method_changed',
        paymentMethodId: autopay_payment_method_id,
        details: { previous_payment_method_id: current.autopay_payment_method_id },
      });
    }

    if (
      willBeEnabled
      && selectedPaymentMethod
      && autopay_payment_method_id === undefined
      && !current.autopay_payment_method_id
    ) {
      updates.autopay_payment_method_id = selectedPaymentMethod.id;
      events.push({
        type: 'payment_method_changed',
        paymentMethodId: selectedPaymentMethod.id,
        details: { previous_payment_method_id: current.autopay_payment_method_id },
      });
    }

    if (typeof billing_day === 'number' && billing_day >= 1 && billing_day <= 28 && billing_day !== current.billing_day) {
      updates.billing_day = billing_day;
      events.push({
        type: 'billing_day_changed',
        details: { previous: current.billing_day, next: billing_day },
      });
    }

    const shouldMirrorAutopayMethod = willBeEnabled
      && selectedPaymentMethod
      && (autopay_enabled === true || !!autopay_payment_method_id || !!updates.autopay_payment_method_id);

    if (Object.keys(updates).length === 0 && !shouldMirrorAutopayMethod) {
      return res.json({ success: true, updated: false });
    }

    // Validate consent preconditions before opening the write transaction;
    // the actual consent row inserts inside the transaction under the customer
    // lock so concurrent payer assignment or contact revocation cannot slip in
    // between consent recording and the Auto Pay update.
    let needsConsentRecord = false;
    if (shouldMirrorAutopayMethod) {
      const consentCheck = await checkAutopayConsentRequirement(req, selectedPaymentMethod);
      if (consentCheck.status) return res.status(consentCheck.status).json(consentCheck.body);
      needsConsentRecord = consentCheck.needsRecord;
    }

    let selectedGone = false;
    // True only for the request that performs the enabled→disabled
    // transition under the lock (see disableAutopayInTransaction).
    let disabledTransition = false;
    let disabledMethodId = null;
    // Committed with the change: the dues run reads billing_day_changed to keep the old day for
    // this month. autopay_disabled is written by disableAutopayInTransaction, so not here.
    const logChanges = async (trx) => {
      for (const { type, paymentMethodId, details } of events.filter((evt) => evt.type !== 'autopay_disabled')) {
        await logAutopay(req.customerId, type, { paymentMethodId, details, db: trx, required: true });
      }
    };
    await db.transaction(async (trx) => {
      await assertContactAutopayAuthorizedInTx(trx, req);
      if (updates.autopay_enabled === false) {
        // The shared disable path (services/autopay-disable.js) — the same
        // one staff turn Auto Pay off through. It locks the customer row
        // first, writes the flags, and commits the opt-out event with them.
        ({ transition: disabledTransition, methodId: disabledMethodId } = await disableAutopayInTransaction(
          trx, req.customerId, { updates, details: {} },
        ));
        await logChanges(trx);
        return;
      }
      // Lock order = CUSTOMER first, then the method row (pre-push r2 P1:
      // every Auto Pay mutation — enrollment, removal, set-default, the
      // detached webhook — takes the same order, so removal vs replacement
      // can never deadlock).
      await trx('customers').where({ id: req.customerId }).forUpdate().first('id');
      // Re-verify the method under lock (pre-push r1 P0 — shared protocol
      // with DELETE /cards/:id, which holds the row FOR UPDATE across its
      // detach): pointing Auto Pay at a row a concurrent removal just
      // deleted would strand collection with a dangling pointer.
      if (willBeEnabled && selectedPaymentMethod?.id) {
        const locked = await trx('payment_methods')
          .where({ id: selectedPaymentMethod.id, customer_id: req.customerId })
          .forUpdate()
          .first('id');
        if (!locked) { selectedGone = true; return; }
      }

      await recordAutopayConsentInTx(trx, req, selectedPaymentMethod, needsConsentRecord);

      if (Object.keys(updates).length > 0) {
        await trx('customers').where({ id: req.customerId }).update(updates);
      }
      await logChanges(trx);

      if (shouldMirrorAutopayMethod) {
        await trx('payment_methods')
          .where({ customer_id: req.customerId })
          .update({ autopay_enabled: false, is_default: false });
        await trx('payment_methods')
          .where({ id: selectedPaymentMethod.id, customer_id: req.customerId })
          .update({ autopay_enabled: true, is_default: true });
      }
    });

    if (selectedGone) {
      return res.status(409).json({ code: 'payment_method_removed', error: 'That payment method was just removed. Refresh and choose another one.' });
    }

    const enabledEvent = events.find((evt) => evt.type === 'autopay_enabled');
    const methodChangedEvent = events.find((evt) => evt.type === 'payment_method_changed');
    const activePaymentMethodId = updates.autopay_payment_method_id !== undefined
      ? updates.autopay_payment_method_id
      : (selectedPaymentMethod?.id || current.autopay_payment_method_id || null);

    if (updates.autopay_enabled === false) {
      // Only the request that actually flipped the flag under the lock sends.
      if (disabledTransition) void sendAutopayDisabledNotice({ customerId: req.customerId, paymentMethodId: disabledMethodId });
    } else if (enabledEvent && activePaymentMethodId) {
      PaymentLifecycleEmail.sendAutopayEnabled({
        customerId: req.customerId,
        paymentMethodId: activePaymentMethodId,
        enabledDate: new Date(),
      }).catch((emailErr) => {
        logger.warn(`[customer-autopay] autopay enabled email failed for customer ${req.customerId}: ${emailErr.message}`);
      });
    } else if (methodChangedEvent?.paymentMethodId && willBeEnabled) {
      PaymentLifecycleEmail.sendPaymentMethodUpdated({
        customerId: req.customerId,
        oldPaymentMethodId: methodChangedEvent.details?.previous_payment_method_id || null,
        newPaymentMethodId: methodChangedEvent.paymentMethodId,
        updatedAt: new Date(),
      }).catch((emailErr) => {
        logger.warn(`[customer-autopay] payment method update email failed for customer ${req.customerId}: ${emailErr.message}`);
      });
    }

    // Authorization-copy backstop (Codex #2698 r3): a card ENTERING the
    // in-charge role via use-this-card (turning Auto Pay on sends it from
    // sendAutopayEnabled) may never have received its enrollment copy (it was enrolled behind
    // a healthy incumbent under the in-charge-only rule, or before the gate
    // flipped). Consent-version-keyed idempotency makes this at-most-once
    // per agreement; the sender itself skips non-card methods and customers
    // with no enrollment-scoped consent row. Fire-and-forget; gate off =
    // total no-op.
    if (willBeEnabled && activePaymentMethodId && !enabledEvent && methodChangedEvent) {
      try {
        const { sendAutopayEnrollmentConfirmation } = require('../services/card-enrollment-email');
        void sendAutopayEnrollmentConfirmation({
          customerId: req.customerId,
          paymentMethodRowId: activePaymentMethodId,
        });
      } catch { /* best-effort */ }
    }

    notifyAutopayChangeIfContact(req, updates); res.json({ success: true, updated: true, changes: Object.keys(updates) });
  } catch (err) { sendContactAccessError(err, res, next); }
});

const MAX_AUTOPAY_PAUSE_DAYS = 60;
const MAX_AUTOPAY_PAUSE_REASON_LEN = 300;

function summarizePauseAlertErr(err) {
  return require('../services/notification-service').safeErrorSummary(err);
}

function buildAutopayPauseAlertCopy(customer, untilStr, reason) {
  const { firstSentence, breaksAlertRules } = require('../services/admin-alert-compose');
  const { fullName, tidyName, fitAction, shortDateET, redactedWords, whyWithQuote } = require('../services/admin-alert-names');
  const rawName = tidyName(fullName(customer));
  const safeName = rawName && !breaksAlertRules(rawName) ? rawName : '';
  const action = safeName
    ? fitAction('Billing', safeName, [(who) => `review ${who}'s Auto Pay pause`, (who) => `review ${who}'s pause`])
    : 'review customer Auto Pay pause';
  const untilLabel = shortDateET(new Date(`${untilStr}T12:00:00Z`)) || 'requested date';
  const redactedReason = reason ? redactedWords(reason) : '';
  const shortReason = redactedReason ? firstSentence(redactedReason).replace(/[.!?]+$/, '').trim() : '';
  const why = shortReason && !breaksAlertRules(shortReason)
    ? whyWithQuote({ lead: `Auto Pay paused through ${untilLabel} — `, quote: shortReason, tail: '.' })
    : `Auto Pay paused through ${untilLabel}.`;
  const detail = `Auto Pay paused through ${untilStr}${redactedReason ? `. Reason: ${redactedReason}` : ''}.`;
  return { action, why, detail };
}

/**
 * POST /api/billing/autopay/pause — pause autopay until a date.
 * Body: { until: 'YYYY-MM-DD', reason?: string }
 */
router.post('/pause', autopayWriteLimiter, requireContactWalletUnlocked, async (req, res, next) => {
  try {
    const { until, reason } = req.body || {};
    if (!until) return res.status(400).json({ error: 'until date required (YYYY-MM-DD)' });
    if (reason != null && typeof reason !== 'string') {
      return res.status(400).json({ error: 'invalid pause reason' });
    }
    const cleanReason = typeof reason === 'string' ? reason.trim() : '';
    if (cleanReason.length > MAX_AUTOPAY_PAUSE_REASON_LEN) {
      return res.status(400).json({ error: `Pause reason must be ${MAX_AUTOPAY_PAUSE_REASON_LEN} characters or fewer.` });
    }

    // Validate against the ET calendar, not Date-object comparison: for a
    // 'YYYY-MM-DD' body, new Date() is UTC midnight, which is already past
    // between 8 PM and midnight ET — rejecting the exact minimum date the
    // pause UI offers. The eligibility cron compares etDateString the same way.
    const untilStr = String(until);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(untilStr) || isNaN(new Date(`${untilStr}T12:00:00Z`).getTime())) {
      return res.status(400).json({ error: 'invalid date' });
    }
    const now = new Date();
    if (untilStr <= etDateString(now)) return res.status(400).json({ error: 'date must be in the future' });
    if (untilStr > etDateString(addETDays(now, MAX_AUTOPAY_PAUSE_DAYS))) {
      return res.status(400).json({ error: `Auto Pay can be paused for up to ${MAX_AUTOPAY_PAUSE_DAYS} days.` });
    }

    await updateAutopayPauseUnderLock(req, {
      autopay_paused_until: untilStr,
      autopay_pause_reason: cleanReason || null,
    });

    await logAutopay(req.customerId, 'autopay_paused', {
      details: { paused_until: untilStr, reason: cleanReason || null },
    });

    // Durable office bell (best-effort async — never block or delay the pause response).
    try {
      const { raiseAdminAlert } = require('../services/admin-alert-compose');
      const copy = buildAutopayPauseAlertCopy(req.customer, untilStr, cleanReason);
      void raiseAdminAlert('billing', {
        area: 'Billing',
        action: copy.action,
        why: copy.why,
        severity: 'needs-you',
        link: `/admin/customers?customerId=${encodeURIComponent(String(req.customerId))}`,
        subject: { type: 'customer', id: String(req.customerId) },
        doneWhen: 'autopay_pause_reviewed',
        who: 'person',
      }, {
        bell: true,
        dedupeKey: `autopay-paused:${req.customerId}:${untilStr}`,
        dedupeOpenOnly: true,
        refreshOnDedupe: true,
        bumpOnRefresh: true,
        detail: copy.detail,
        metadata: { customer_id: req.customerId, paused_until: untilStr },
      }).then((written) => {
        if (!written) {
          logger.warn(`[customer-autopay] pause admin alert not persisted for customer ${req.customerId}`);
        }
      }).catch((alertErr) => {
        logger.warn(`[customer-autopay] pause admin alert failed for customer ${req.customerId}: ${summarizePauseAlertErr(alertErr)}`);
      });
    } catch (alertErr) {
      logger.warn(`[customer-autopay] pause admin alert failed for customer ${req.customerId}: ${summarizePauseAlertErr(alertErr)}`);
    }

    notifyHolderIfContact(req, `paused Auto Pay through ${untilStr}`);
    res.json({ success: true, paused_until: untilStr });
  } catch (err) { sendContactAccessError(err, res, next); }
});

/**
 * POST /api/billing/autopay/resume — clear pause immediately.
 */
router.post('/resume', autopayWriteLimiter, requireContactWalletUnlocked, async (req, res, next) => {
  try {
    await updateAutopayPauseUnderLock(req, {
      autopay_paused_until: null,
      autopay_pause_reason: null,
    });

    await logAutopay(req.customerId, 'autopay_resumed', { details: {} });

    notifyHolderIfContact(req, 'resumed Auto Pay');
    res.json({ success: true });
  } catch (err) { sendContactAccessError(err, res, next); }
});

router.MAX_AUTOPAY_PAUSE_DAYS = MAX_AUTOPAY_PAUSE_DAYS;

module.exports = router;
