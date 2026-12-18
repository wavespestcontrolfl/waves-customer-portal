const express = require('express');
const router = express.Router();
const Joi = require('joi');
const db = require('../models/db');
const { listPortalPayments } = require('../services/portal-payment-history');
const StripeService = require('../services/stripe');
const stripeConfig = require('../config/stripe-config');
const { authenticate } = require('../middleware/auth');
const logger = require('../services/logger');
const PaymentLifecycleEmail = require('../services/payment-lifecycle-email');
const { logAutopay } = require('../services/autopay-log');
const { isBankMethodType, isExpiredCardMethod } = require('../services/autopay-eligibility');
const { saveOnlyMetadata, saveOnlyEvidence, setupIntentSavesOnly, saveOnlyStampIsCurrent, finishSaveOnlyAdd } = require('../services/portal-save-only-card');
const { isContactIdentity } = require('../services/contact-capabilities');
const { contactRecordScope } = require('../services/contact-session-projection');
const {
  isPayerWalletLocked,
  requireContactWalletUnlocked,
  assertContactAutopayAuthorizedInTx,
  sendContactAccessError,
  contactStripeMetadata,
  assertContactSetupIntentAuthorized,
  notifyHolderIfContact,
  notifyHolderOfContactCardSave,
} = require('../services/contact-access-grants');
const { loadFailedPaymentFacts, standaloneFailedTotal, isNeverAttemptedDeferral } = require('../services/failed-payments');
const { isEnabled } = require('../config/feature-gates');
const { removePaymentMethod } = require('../services/payment-method-removal');
const {
  CONSENT_VERSION_METADATA_KEY, consentVersionStaleResponse, renderedConsentVersionIsCurrent, saveOnlyConsentVersionIsCurrent,
} = require('../services/payment-method-consent-text');

router.use(authenticate);

function stripContactPaymentBearers(body, req) {
  if (!isContactIdentity(req) || !body) return body;
  const strip = (rows) => (Array.isArray(rows) ? rows.map((row) => (row && 'payUrl' in row ? { ...row, payUrl: null } : row)) : rows);
  return {
    ...body,
    ...(Array.isArray(body.payments) ? { payments: strip(body.payments) } : {}),
    ...(Array.isArray(body.openInvoices) ? { openInvoices: strip(body.openInvoices) } : {}),
  };
}

function formatBalanceOpenInvoices(rows, req) {
  const hidePayUrl = isContactIdentity(req);
  return rows.map(({ payUrl, amountDue, invoiceNumber, dueDate }) => ({
    payUrl: hidePayUrl ? null : payUrl,
    amountDue,
    invoiceNumber,
    dueDate,
  }));
}

// =========================================================================
// GET /api/billing — Payment history
// =========================================================================
router.get('/', async (req, res, next) => {
  try {
    const querySchema = Joi.object({
      limit: Joi.number().integer().min(1).max(100).default(50),
      cursor: Joi.number().integer().min(0).default(0),
    });
    const { value: page, error: queryError } = querySchema.validate(req.query);
    if (queryError) {
      return res.status(400).json({ error: 'limit must be 1-100 and cursor must be a non-negative integer' });
    }
    const { payerLookupFailed, ...body } = await listPortalPayments(req.customerId, { limit: page.limit, cursor: page.cursor });
    if (payerLookupFailed && isContactIdentity(req)) {
      return res.status(503).json({ error: 'Unable to verify billing settings right now. Please try again.', code: 'PAYER_CHECK_UNAVAILABLE' });
    }
    res.json(stripContactPaymentBearers(body, req));
  } catch (err) {
    next(err);
  }
});

// GATE_PORTAL_CARD_REMOVAL_HOLD_NOTICE (owner ruling 2026-09-03): a card
// holding a FUTURE secured visit carries the soonest one on GET /cards, so
// the portal's Remove opens the call-us disclaimer instead of the plain
// confirm. Gate off → empty map → field absent → payload byte-identical to
// today. ONE batched lookup for the whole wallet (Codex #3828 r1 P1), and
// best-effort: a failed lookup logs and omits the field for every card
// (the customer sees the legacy confirm; the charge paths keep their own
// revocation handling) rather than breaking the wallet. Lazy requires,
// same as GET /schedule's reschedule-public read: the wallet route must not
// pull the card-fee rails into every boot path. Returns Map<cardRowId, notice>.
function holdMatchesContactScope(hold, contactScope) {
  if (!contactScope || !contactScope.scoped) return true;
  if (contactScope.closed || !contactScope.property?.id) return false;
  if (!hold?.visit || !Object.prototype.hasOwnProperty.call(hold.visit, 'property_id')) return false;
  const visitPropId = hold.visit.property_id;
  if (visitPropId === null) return contactScope.property.is_primary === true;
  return Boolean(visitPropId && String(visitPropId) === String(contactScope.property.id));
}

async function cardHoldNotices(customerId, cards, { contactScope = null, stripBearers = false } = {}) {
  const notices = new Map();
  if (!isEnabled('portalCardRemovalHoldNotice')) return notices;
  const { liveHoldsForPaymentMethods } = require('../services/estimate-card-holds');
  const { normalizeServiceType } = require('../utils/service-normalizer');
  let byMethod;
  try {
    byMethod = await liveHoldsForPaymentMethods({ customerId, stripePaymentMethodIds: cards.map((c) => c.stripe_payment_method_id) });
  } catch (err) {
    logger.warn(`[billing-v2] card-hold notice lookup failed for customer ${customerId}: ${err.message}`);
    return notices;
  }
  for (const c of cards) {
    const holds = (byMethod.get(c.stripe_payment_method_id) || []).filter((h) => holdMatchesContactScope(h, contactScope));
    const [soonest] = holds;
    if (!soonest) continue;
    notices.set(c.id, {
      serviceId: soonest.scheduledServiceId,
      start: soonest.start.toISOString(),
      serviceType: normalizeServiceType(soonest.serviceType),
      feeAmount: soonest.feeAmount,
      rescheduleUrl: stripBearers ? null : await holdRescheduleUrl(soonest),
    });
  }
  return notices;
}

// The link is advertised only when the tokenized reschedule page would honor
// it (Codex #3828 r1 P1): the SAME eligibilityAsync verdict that page runs —
// status, dispatch-owned pending, missed/past, grouped or unknown-membership
// stop. Any failure fails closed to no link.
async function holdRescheduleUrl(hold) {
  if (!hold.rescheduleToken) return null;
  try {
    const { eligibilityAsync } = require('./reschedule-public');
    const verdict = await eligibilityAsync(hold.visit);
    return verdict?.ok ? `/reschedule/${hold.rescheduleToken}` : null;
  } catch (err) {
    logger.warn(`[billing-v2] reschedule eligibility failed for visit ${hold.scheduledServiceId} — no link: ${err.message}`);
    return null;
  }
}

// =========================================================================
// GET /api/billing/cards — All payment methods (both processors)
// =========================================================================
router.get('/cards', async (req, res, next) => {
  try {
    if (isContactIdentity(req)) {
      let locked = true;
      try {
        locked = await isPayerWalletLocked(req.customerId);
      } catch (err) {
        logger.warn(`[billing-v2] payer wallet check failed on GET /cards for ${req.customerId} (fail closed): ${err.message}`);
        return res.status(503).json({ error: 'Unable to verify billing settings right now. Please try again.', code: 'PAYER_CHECK_UNAVAILABLE' });
      }
      if (locked) return res.json({ cards: [], payerWalletLocked: true });
    }
    const cards = await db('payment_methods')
      .where({ customer_id: req.customerId })
      .orderBy('is_default', 'desc')
      .orderBy('created_at', 'desc');

    const contactScope = isContactIdentity(req) ? await contactRecordScope(req) : null;
    const holdsByCard = await cardHoldNotices(req.customerId, cards, { contactScope, stripBearers: isContactIdentity(req) });

    res.json({
      cards: cards.map(c => ({
        id: c.id,
        processor: 'stripe',
        methodType: c.method_type || 'card',
        brand: c.card_brand,
        lastFour: c.last_four,
        expMonth: c.exp_month,
        expYear: c.exp_year,
        isDefault: c.is_default,
        autopayEnabled: c.autopay_enabled,
        bankName: c.bank_name || null,
        bankLastFour: c.bank_last_four || null,
        achStatus: c.ach_status || null,
        ...(holdsByCard.has(c.id) ? { holdsAppointment: holdsByCard.get(c.id) } : {}),
      })),
    });
  } catch (err) {
    next(err);
  }
});

// =========================================================================
// GET /api/billing/cards/:id/bank-verification-link — resume micro-deposit
// verification (portal ACH lane, Codex #2706 r3): the hosted URL only
// lives in browser state at save time; this rebuilds it from the persisted
// SetupIntent id so a reload can't strand a pending bank row. Also heals
// stale rows: a succeeded SI marks the row verified, a dead SI marks it
// failed.
// =========================================================================
router.get('/cards/:id/bank-verification-link', requireContactWalletUnlocked, async (req, res, next) => {
  try {
    const featureGates = require('../config/feature-gates');
    if (!featureGates.isEnabled('portalAchAutopay')) {
      return res.status(404).json({ error: 'Not available' });
    }
    const row = await db('payment_methods')
      .where({ id: req.params.id, customer_id: req.customerId })
      .first();
    if (!row || !isBankMethodType(row.method_type) || !row.stripe_setup_intent_id) {
      return res.status(404).json({ error: 'No verification in progress for this payment method' });
    }
    const si = await StripeService.retrieveSetupIntent(row.stripe_setup_intent_id);
    if (!si) return res.status(404).json({ error: 'No verification in progress for this payment method' });
    await assertContactSetupIntentAuthorized(req, si);
    if (si.status === 'succeeded') {
      // Stale pending row (missed webhook) — heal the visible state AND
      // finish what the webhook would have done (Codex r4): the deferred
      // save recorded the Auto Pay consent but deliberately never
      // enrolled, so without this the customer ends up with a verified
      // bank that ignores the authorization they accepted. Same
      // consent-gated enrollment as the webhook; a refusal (ach_blocked)
      // leaves the method saved and the response still reports verified.
      if (row.ach_status !== 'verified') {
        await db('payment_methods').where({ id: row.id }).update({ ach_status: 'verified' });
        await db('customers')
          .where({ id: req.customerId, ach_status: 'needs_verification' })
          .update({ ach_status: 'active' });
      }
      const ConsentService = require('../services/payment-method-consents');
      let enrolled = false;
      if (await ConsentService.hasEnrollmentScopedConsent(req.customerId, row.stripe_payment_method_id)) {
        const { enrollConsentedMethod } = require('../services/autopay-enrollment');
        const enrollment = await enrollConsentedMethod({
          customerId: req.customerId,
          paymentMethodId: row.id,
          source: 'portal_add_bank',
          details: { via: 'bank_verification_link_heal', setup_intent_id: row.stripe_setup_intent_id },
          // Delayed-completion path like the webhooks: this heal recovers a
          // missed setup_intent.succeeded, possibly days after the customer
          // authorized at signup — an Auto Pay disable recorded since must
          // win over that stale authorization. Clicking the verify link is
          // a status check, not a fresh enrollment consent.
          authorizedAt: si.created ? new Date(si.created * 1000) : null,
        });
        enrolled = enrollment.enrolled || enrollment.reason === 'already_enrolled';
        if (!enrolled) {
          logger.warn(`[billing-v2] verification-link heal enrollment refused (${enrollment.reason}) for customer ${req.customerId} pm ${row.id}`);
        }
      }
      return res.json({ verified: true, enrolled });
    }
    if (si.status === 'requires_action' && si.next_action?.type === 'verify_with_microdeposits') {
      return res.json({ url: si.next_action.verify_with_microdeposits?.hosted_verification_url || null });
    }
    // Canceled/failed SI — stop the row reading as pending forever.
    if (row.ach_status === 'pending_verification') {
      await db('payment_methods').where({ id: row.id }).update({ ach_status: 'verification_failed' });
    }
    return res.json({ failed: true });
  } catch (err) { return handleBillingCardError(err, res, next); }
});

// =========================================================================
// GET /api/billing/processor — Stripe publishable key + availability
// =========================================================================
router.get('/processor', async (req, res, next) => {
  try {
    res.json({
      processor: 'stripe',
      stripe: {
        available: StripeService.isAvailable(),
        publishableKey: stripeConfig.publishableKey || null,
      },
    });
  } catch (err) {
    next(err);
  }
});

// =========================================================================
// POST /api/billing/cards/setup-intent — Create Stripe SetupIntent
// =========================================================================
router.post('/cards/setup-intent', requireContactWalletUnlocked, async (req, res, next) => {
  try {
    const schema = Joi.object({
      paymentMethodType: Joi.string().valid('card', 'us_bank_account', 'card_or_bank').default('card'),
      // The saved-payment-method consent version the modal renders beside
      // its (locked) checkbox — see the stale check below.
      consentTextVersion: Joi.string().max(40).optional(),
      // false = the save-only form (the link in the "add a card" reminder email): a card, never a bank account, and
      // the saved method is NOT enrolled in Auto Pay (see services/portal-save-only-card.js).
      enrollAutopay: Joi.boolean().default(true),
    });

    const { paymentMethodType, consentTextVersion, enrollAutopay } = await schema.validateAsync(req.body);
    // Rendered-version attestation (codex #5434 r1 P1): the portal bundles
    // its own copy of the consent text, so the mint refuses a tab whose
    // text is not this server's current version (or that attests none — a
    // bundle from before the attestation existed, left open across a copy
    // change) with a 409 the modal surfaces as "refresh the page". The
    // version is stamped into the SetupIntent so POST /cards and the
    // portal_add_method webhook record the consent only under a current
    // stamp — never the posting bundle's constant, which a redirect return
    // re-sends from a freshly loaded, possibly newer bundle.
    // The save-only form shows its own short statement, so it attests its own version; the usual form attests the Auto
    // Pay authorization's.
    const attestedVersionIsCurrent = enrollAutopay ? renderedConsentVersionIsCurrent(consentTextVersion) : saveOnlyConsentVersionIsCurrent(consentTextVersion);
    if (!attestedVersionIsCurrent) {
      return res.status(409).json(consentVersionStaleResponse());
    }
    // Portal bank saves are gated (GATE_PORTAL_ACH_AUTOPAY): with the gate
    // off, a bank-inclusive request downgrades to card-only rather than
    // erroring — the Payment Element simply doesn't offer the bank tab.
    // Server-authoritative: this also closes the pre-existing leak where
    // the AutopayCard minted card_or_bank unconditionally while the
    // customer saw the CARD consent copy. The response echoes the
    // effective types so the client renders bank affordances (ACH consent
    // variant, no-surcharge line) only when the bank tab can actually
    // appear.
    const featureGates = require('../config/feature-gates');
    const achAllowed = featureGates.isEnabled('portalAchAutopay');
    const effectiveType = (!achAllowed || !enrollAutopay) && paymentMethodType !== 'card' ? 'card' : paymentMethodType;
    const result = await StripeService.createSetupIntent(req.customerId, effectiveType, {
      // Routes setup_intent.succeeded completion for the micro-deposit
      // deferred save (see POST /cards + the stripe-webhook
      // portal_add_method branch). Card intents carry it too — the webhook
      // branch is idempotent alongside the synchronous save below.
      metadata: {
        purpose: 'portal_add_method',
        [CONSENT_VERSION_METADATA_KEY]: consentTextVersion,
        ...(enrollAutopay ? {} : saveOnlyMetadata({ ip: req.ip, userAgent: req.get?.('user-agent') })),
        ...contactStripeMetadata(req),
      },
    });

    const walletCardSave = featureGates.walletCardSaveLive();
    res.json({
      clientSecret: result.clientSecret,
      setupIntentId: result.setupIntentId,
      publishableKey: stripeConfig.publishableKey,
      paymentMethodTypes: result.paymentMethodTypes,
      ...(walletCardSave ? { walletCardSave: true } : {}),
    });
  } catch (err) {
    next(err);
  }
});

// The saved method as POST /cards answers it.
function savedCardPayload(card) {
  return {
    id: card.id,
    processor: 'stripe',
    methodType: card.method_type || 'card',
    brand: card.card_brand,
    lastFour: card.last_four,
    expMonth: card.exp_month,
    expYear: card.exp_year,
    isDefault: card.is_default,
    bankName: card.bank_name || null,
    bankLastFour: card.bank_last_four || null,
  };
}

function handleBillingCardError(err, res, next) {
  if (err?.contactAccessError) {
    return res.status(err.statusCode || 403).json({ error: err.message, code: err.code });
  }
  return next(err);
}

// =========================================================================
// POST /api/billing/cards — Save a payment method (Stripe)
// =========================================================================
router.post('/cards', requireContactWalletUnlocked, async (req, res, next) => {
  try {
    const schema = Joi.object({
      // Stripe: paymentMethodId from confirmed SetupIntent
      paymentMethodId: Joi.string().allow(null, '').optional(),
      setupIntentId: Joi.string().required(),
      // Accepted for symmetry with the mint; the SetupIntent's own stamp
      // (made by the tab that rendered the text) is the version of record.
      consentTextVersion: Joi.string().max(40).allow(null, '').optional(),
    });

    const { paymentMethodId, setupIntentId } = await schema.validateAsync(req.body);
    const setupIntent = await StripeService.retrieveSetupIntent(setupIntentId, { expand: ['payment_method'] });
    await assertContactSetupIntentAuthorized(req, setupIntent);
    const setupPaymentMethodId = typeof setupIntent?.payment_method === 'string'
      ? setupIntent.payment_method
      : setupIntent?.payment_method?.id;
    const resolvedPaymentMethodId = paymentMethodId || setupPaymentMethodId;
    const setupPaymentMethodType = typeof setupIntent?.payment_method === 'object'
      ? setupIntent?.payment_method?.type || null
      : null;

    // Kill-switch integrity (Codex #2706 r3): the mint route downgrades
    // NEW requests while GATE_PORTAL_ACH_AUTOPAY is off, but an in-flight
    // bank SetupIntent minted before the flip could still complete here —
    // refuse it BEFORE any mirror/consent/enrollment so the gate actually
    // closes the whole portal bank lane. (Banks saved and enrolled through
    // the live pay-page flow are untouched — this route is the portal add
    // lane.)
    const featureGates = require('../config/feature-gates');
    const achAllowed = featureGates.isEnabled('portalAchAutopay');
    if (setupPaymentMethodType === 'us_bank_account' && !achAllowed) {
      return res.status(409).json({
        error: 'Bank accounts aren’t available right now. Add a card instead.',
      });
    }
    // The consent text the customer read is the version the tab that MINTED
    // this SetupIntent attested (stamped by /cards/setup-intent). A stale or
    // absent stamp is refused BEFORE any mirror/consent/enrollment — the
    // customer refreshes and re-adds under the current text (codex #5434
    // r1 P1). The portal_add_method webhook applies the same rule.
    const stampIsCurrent = setupIntentSavesOnly(setupIntent)
      ? saveOnlyStampIsCurrent(setupIntent)
      : renderedConsentVersionIsCurrent(setupIntent?.metadata?.[CONSENT_VERSION_METADATA_KEY]);
    if (!stampIsCurrent) {
      logger.warn(`[billing-v2] add-method refused — SI ${setupIntentId} stamped consent text version ${setupIntent?.metadata?.[CONSENT_VERSION_METADATA_KEY] || 'absent'}, not the current one (customer ${req.customerId})`);
      // save_only tells the client which form to reopen after the refresh it asks for (a Stripe redirect return has no
      // other way to know the intent came from the save-only form).
      return res.status(409).json({ ...consentVersionStaleResponse(), ...(setupIntentSavesOnly(setupIntent) ? { save_only: true } : {}) });
    }

    // Micro-deposit deferred save (portal ACH lane): a bank SetupIntent
    // that fell back from Financial Connections stays requires_action for
    // 1–2 business days while Stripe sends the deposits. The method is
    // saved PENDING — never default, never enrolled — and the ACH consent
    // is recorded NOW (the customer authorized at signup; the first debit
    // only ever happens post-verification). Enrollment completes in the
    // setup_intent.succeeded webhook (portal_add_method branch). Gated:
    // with the gate off the mint above was card-only, so this state is
    // unreachable through our own client.
    const awaitingMicrodeposits = setupIntent?.status === 'requires_action'
      && setupIntent?.next_action?.type === 'verify_with_microdeposits'
      && !!resolvedPaymentMethodId
      && setupPaymentMethodId === resolvedPaymentMethodId;
    if (awaitingMicrodeposits && achAllowed) {
      let pendingRow = await db('payment_methods')
        .where({ stripe_payment_method_id: resolvedPaymentMethodId })
        .first();
      if (pendingRow && pendingRow.customer_id !== req.customerId) {
        logger.warn(`[billing-v2] add-bank pm ownership mismatch: pm ${resolvedPaymentMethodId} belongs to ${pendingRow.customer_id}, caller ${req.customerId}`);
        return res.status(409).json({ error: 'Payment method belongs to another account' });
      }
      if (!pendingRow) {
        pendingRow = await StripeService.savePaymentMethod(req.customerId, resolvedPaymentMethodId, {
          enableAutopay: false,
          makeDefault: false,
          achStatus: 'pending_verification',
          // Atomic with the insert (Codex r5) — a post-insert update left
          // a crash window with a pending row removeCard couldn't
          // tombstone.
          setupIntentId,
        });
      }
      // Backfill for rows saved before the id rode the insert (a retry of
      // a partially-failed earlier attempt) — the resume endpoint and the
      // removal tombstone both need it.
      if (!pendingRow.stripe_setup_intent_id) {
        await db('payment_methods').where({ id: pendingRow.id }).update({ stripe_setup_intent_id: setupIntentId });
      }
      const ConsentService = require('../services/payment-method-consents');
      if (!(await ConsentService.hasConsentFor(req.customerId, resolvedPaymentMethodId))) {
        await ConsentService.recordConsent({
          customerId: req.customerId,
          paymentMethodId: pendingRow.id,
          stripePaymentMethodId: resolvedPaymentMethodId,
          source: 'portal_add_bank',
          methodType: pendingRow.method_type || 'ach',
          ip: req.ip,
          userAgent: req.get('user-agent') || null,
        });
      }
      notifyHolderOfContactCardSave({ customer: req.customer, contact: req.contactSession, setupIntentId });
      return res.json({
        success: true, pendingVerification: true,
        card: {
          id: pendingRow.id, processor: 'stripe', methodType: pendingRow.method_type || 'ach',
          brand: null, lastFour: pendingRow.last_four, isDefault: pendingRow.is_default,
          bankName: pendingRow.bank_name || null, bankLastFour: pendingRow.bank_last_four || null,
          achStatus: pendingRow.ach_status || 'pending_verification',
        },
      });
    }

    if (!setupIntent || setupIntent.status !== 'succeeded' || !resolvedPaymentMethodId || setupPaymentMethodId !== resolvedPaymentMethodId) {
      return res.status(409).json({
        error: 'Payment method setup is not complete. Finish verification before enabling Auto Pay.',
        setupIntentStatus: setupIntent?.status || 'unknown',
      });
    }

    let currentAutopayMethod = await db('payment_methods')
      .where({
        customer_id: req.customerId,
        processor: 'stripe',
        is_default: true,
        autopay_enabled: true,
      })
      .whereNotNull('stripe_payment_method_id')
      .first('id', 'method_type', 'exp_month', 'exp_year');
    // An expired card is not an incumbent: collection already refuses it
    // (getChargeableAutopayMethod), so the replacement must take the
    // default slot instead of saving non-default behind a dead pointer.
    if (isExpiredCardMethod(currentAutopayMethod)) currentAutopayMethod = null;

    // Idempotent save (lookup-first like /setup-complete): a retry after a
    // partial first attempt (saved, but consent/enrollment failed below)
    // must continue with the existing row — savePaymentMethod is a plain
    // insert and stripe_payment_method_id is unique. Ownership fails
    // closed.
    let card = await db('payment_methods')
      .where({ stripe_payment_method_id: resolvedPaymentMethodId })
      .first();
    if (card && card.customer_id !== req.customerId) {
      logger.warn(`[billing-v2] add-card pm ownership mismatch: pm ${resolvedPaymentMethodId} belongs to ${card.customer_id}, caller ${req.customerId}`);
      return res.status(409).json({ error: 'Payment method belongs to another account' });
    }
    if (!card) {
      card = await StripeService.savePaymentMethod(req.customerId, resolvedPaymentMethodId, {
        enableAutopay: false,
        // The save-only form (the "add a card" email link) inserts non-default on both paths; finishSaveOnlyAdd settles
        // the default role under the customer lock, so a usable default is never displaced by the insert.
        makeDefault: !currentAutopayMethod && !setupIntentSavesOnly(setupIntent),
      });
    }

    // Returned-from-hosted-verification (Codex #2706 r2): the SetupIntent
    // is succeeded, so a micro-deposit row still marked pending is now
    // VERIFIED — the customer beat the setup_intent.succeeded webhook back
    // to the portal. Without this mirror of the webhook's update, the
    // enrollment below runs against a row the autopay routes still refuse.
    if (isBankMethodType(card.method_type)) {
      if (card.ach_status !== 'verified') {
        await db('payment_methods').where({ id: card.id }).update({ ach_status: 'verified' });
        card.ach_status = 'verified';
      }
      // ANY successful bank SetupIntent is verification proof, so the
      // customer-level needs_verification block clears for every bank save
      // (Codex r6) — an FC-instant save arrives already 'verified' and the
      // old pending-only conditional left the block set, 409ing the
      // enrollment below. 'suspended' deliberately stays (see the webhook
      // branch).
      await db('customers')
        .where({ id: req.customerId, ach_status: 'needs_verification' })
        .update({ ach_status: 'active' });
    }

    // Record consent — the portal add-card modal shows SaveCardConsent
    // as locked + checked because saving is the whole point of the
    // modal. Arriving here means the customer saw the copy. Enrollment is
    // consent-gated and UNIVERSAL across save surfaces (Codex #2507): the
    // same locked copy that enrolls a pay-page save enrolls a portal save,
    // so a customer who adds a method here is on Auto Pay too — a healthy
    // method already powering autopay keeps the default role
    // (enrollConsentedMethod's incumbent semantics), matching the old
    // "don't displace the current autopay card" behavior. If the consent
    // insert fails, NO enrollment happens (the gate is the row).
    //
    // Consent/enrollment failures FAIL the request (Codex #2507 round-7
    // P2): this route has no webhook or later /consent retry behind it,
    // and the client refreshes the Auto Pay card off this response — a
    // swallowed failure would show Auto Pay off with no retry path while
    // the method sits saved-only. The save above is idempotent, so the
    // customer's retry re-enters here and completes consent + enrollment.
    // Save-only form (the "add a card" reminder email link, services/portal-save-only-card.js): the card is saved and
    // Auto Pay is NOT turned on. No consent row is written (a row is what the enrollment gates read), so turning Auto
    // Pay on later asks for the Auto Pay checkbox; the audit event keeps what the customer saw. The stamp is on the
    // SetupIntent itself, so a redirect return and the portal_add_method webhook answer the same way.
    if (setupIntentSavesOnly(setupIntent)) {
      const settled = await finishSaveOnlyAdd({
        customerId: req.customerId,
        method: card,
        ...saveOnlyEvidence(setupIntent),
        via: 'portal_add_card',
      });
      if (!settled) return res.status(409).json({ code: 'payment_method_removed', error: 'That payment method was just removed. Add it again.' });
      notifyHolderOfContactCardSave({ customer: req.customer, contact: req.contactSession, setupIntentId });
      return res.json({ success: true, enrolled: false, enrollReason: 'save_only', card: savedCardPayload(settled) });
    }
    const ConsentService = require('../services/payment-method-consents');
    await ConsentService.recordConsent({
      customerId: req.customerId,
      paymentMethodId: card.id,
      stripePaymentMethodId: resolvedPaymentMethodId,
      // Distinct audit source for bank saves (portal ACH lane) — the
      // snapshot itself is already method-correct via methodType.
      source: isBankMethodType(card.method_type) ? 'portal_add_bank' : 'portal_add_card',
      methodType: card.method_type || 'card',
      ip: req.ip,
      userAgent: req.get('user-agent') || null,
    });
    // Payer routing BEFORE enrollment (Codex #3395 r7 P1): a customer whose
    // invoices route to a third-party payer must never have their saved
    // card flipped into Auto Pay — self-pay charging would point at the
    // wrong party, and no later guard can undo an enrollment that already
    // happened here (the one-tap flow's confirm-time payer fence can only
    // void the purchase). Same resolveForInvoice authority the estimate
    // accept path consults; throwOnError because the resolver's fail-soft
    // default returns self-pay on a lookup outage, silently defeating the
    // guard. Payer-billed (or an unknowable picture — fail closed) keeps
    // the method SAVED with consent recorded, skips enrollment, and parks
    // an office exception so the skip is never silent.
    let payerBlocked = false;
    let payerCheckFailed = false;
    try {
      const resolvedPayer = await require('../services/payer')
        .resolveForInvoice({ customerId: req.customerId, throwOnError: true });
      payerBlocked = !!resolvedPayer?.payerId;
    } catch (payerErr) {
      payerBlocked = true;
      payerCheckFailed = true;
      logger.warn(`[billing-v2] payer check failed before enrollment — skipping (fail closed): ${payerErr.message}`);
    }
    if (payerCheckFailed) {
      // Transient outage on an ORDINARY self-pay account must be
      // RETRYABLE (Codex #3395 r8 P1): a 200 here reads as a completed
      // save — the Billing tab closes the form and the customer gets no
      // retry path while future visits sit unprotected. The save above is
      // idempotent, so the retry re-enters and finishes enrollment once
      // the resolver recovers. Enrollment stays skipped (fail closed).
      await require('../services/notification-service').notifyAdmin(
        'billing',
        'Card saved without Auto Pay (payer check failed)',
        'A portal card save skipped Auto Pay enrollment because the payer-routing check failed (fail closed) — the customer was asked to retry; enroll manually if this recurs.',
        { link: `/admin/customers?customerId=${req.customerId}`, metadata: { customerId: req.customerId, paymentMethodId: card.id } },
      ).catch(() => {});
      return res.status(409).json({
        error: 'Payment method saved, but Auto Pay could not be enabled — please try again.',
        enrollReason: 'payer_check_failed',
      });
    }
    if (payerBlocked) {
      await require('../services/notification-service').notifyAdmin(
        'billing',
        'Card saved without Auto Pay (payer-billed)',
        'A portal card save skipped Auto Pay enrollment because this account’s invoices route to a third-party payer — enrolling the saved card would charge the wrong party on self-pay invoices.',
        { link: `/admin/customers?customerId=${req.customerId}`, metadata: { customerId: req.customerId, paymentMethodId: card.id } },
      ).catch(() => {});
      return res.json({
        success: true,
        enrolled: false,
        enrollReason: 'payer_billed',
        card: savedCardPayload(card),
      });
    }
    const { enrollConsentedMethod } = require('../services/autopay-enrollment');
    const enrollment = await enrollConsentedMethod({
      customerId: req.customerId,
      paymentMethodId: card.id,
      source: 'portal_add_card',
    });
    // A REFUSED enrollment (ach_blocked bank save while the customer's ACH
    // state is unhealthy, or a vanished row) must not 200 (Codex #2507
    // round-8 P2): the client refreshes Auto Pay off this response, so a
    // success-looking reply turns the universal-save promise into a silent
    // saved-only method with no retry or error path. already_enrolled is
    // the benign incumbent case. The method row itself stays saved either
    // way — a retry re-enters through the lookup-first save above.
    if (!enrollment.enrolled && enrollment.reason === 'payer_billed') {
      // The in-transaction authority caught a payer assignment that landed
      // after the pre-check above (r10 race) — same permanent-skip contract
      // as the pre-check: saved, consented, not enrolled, office exception.
      await require('../services/notification-service').notifyAdmin(
        'billing',
        'Card saved without Auto Pay (payer-billed)',
        'A portal card save skipped Auto Pay enrollment because this account’s invoices route to a third-party payer — enrolling the saved card would charge the wrong party on self-pay invoices.',
        { link: `/admin/customers?customerId=${req.customerId}`, metadata: { customerId: req.customerId, paymentMethodId: card.id } },
      ).catch(() => {});
      return res.json({
        success: true,
        enrolled: false,
        enrollReason: 'payer_billed',
        card: savedCardPayload(card),
      });
    }
    if (!enrollment.enrolled && enrollment.reason !== 'already_enrolled') {
      logger.warn(`[billing-v2] add-card enrollment refused (${enrollment.reason}) for customer ${req.customerId} pm ${card.id}`);
      return res.status(409).json({
        error: enrollment.reason === 'ach_blocked'
          ? 'Payment method saved, but Auto Pay can’t use this bank account until its verification clears — add a card to enable Auto Pay, or try again once the bank account is verified.'
          : 'Payment method saved, but Auto Pay could not be enabled — please try again.',
        enrollReason: enrollment.reason,
      });
    }

    notifyHolderOfContactCardSave({ customer: req.customer, contact: req.contactSession, setupIntentId });
    res.json({ success: true, card: savedCardPayload(card) });
  } catch (err) {
    return handleBillingCardError(err, res, next);
  }
});

// =========================================================================
// DELETE /api/billing/cards/:id — Remove a payment method
//
// Under GATE_PORTAL_METHOD_REMOVAL_GUARD (owner ruling 2026-08-27) the
// method Auto Pay is USING → 409 autopay_method_in_use; anything else →
// detach, with NO Auto Pay mutation. The legacy path (gate off) removed
// unconditionally and then disabled Auto Pay. The client hides Remove on
// the in-use row; the server check is the real guard. Locking, guard and
// notice live in services/payment-method-removal (shared with admin).
// =========================================================================
router.delete('/cards/:id', requireContactWalletUnlocked, async (req, res, next) => {
  try {
    const { status, body } = await removePaymentMethod({
      customerId: req.customerId,
      methodId: req.params.id,
      guard: isEnabled('portalMethodRemovalGuard'),
      source: 'portal_delete',
      ...(isContactIdentity(req) ? { contactPhoneKey: req.contactSession?.phoneKey || null } : {}),
    });
    if (status < 400) notifyHolderIfContact(req, 'removed a saved payment method');
    res.status(status).json(body);
  } catch (err) {
    sendContactAccessError(err, res, next);
  }
});

// =========================================================================
// GET /api/billing/balance — Outstanding balance
// =========================================================================
router.get('/balance', async (req, res, next) => {
  try {
    const customer = req.customer;

    // Third-party Bill-To: a payment against a payer-billed invoice is the
    // payer's, even though the row sits under the homeowner's customer_id. Pull
    // this customer's payer-billed invoice ids once so the failed-balance sum and
    // the "last payment failed" banner can exclude those rows (otherwise an AP
    // payment failure would show as the homeowner's own balance / failure).
    const payerInvRows = await db('invoices')
      .where({ customer_id: req.customerId })
      // …including a WITHDRAWN invoice, whose payer_id stays NULL: without it
      // a failed Auto Pay attempt on a still-draft packet invoice kept
      // counting toward the homeowner's balance after the debt moved to AP
      // (Codex #4311 r36 P1) — drafts are deliberately excluded from
      // balanceCarryingInvoiceIds, so nothing else filtered it.
      .where(function payerOwned() {
        this.whereNotNull('payer_id')
          .orWhere('scheduled_send_error', 'like', 'payer_billed:%')
          .orWhere('scheduled_send_error', 'like', 'chemical_addon_review:%');
      })
      .select('id', 'payer_id', 'scheduled_send_error');
    const payerInvoiceIds = new Set();
    const heldInvoiceIds = new Set();
    for (const r of payerInvRows) {
      const id = String(r.id);
      if (r.payer_id || String(r.scheduled_send_error || '').startsWith('payer_billed:')) {
        payerInvoiceIds.add(id);
      } else {
        heldInvoiceIds.add(id);
      }
    }
    const metadataInvoiceId = (p) => {
      try {
        const m = typeof p.metadata === 'string' ? JSON.parse(p.metadata) : p.metadata;
        return m && m.invoice_id != null ? String(m.invoice_id) : null;
      } catch {
        return null;
      }
    };
    const isPayerPayment = (p) => {
      const invId = metadataInvoiceId(p);
      return !!(invId && payerInvoiceIds.has(invId));
    };
    const isExcludedBalancePayment = (p) => {
      const invId = metadataInvoiceId(p);
      return !!(invId && (payerInvoiceIds.has(invId) || heldInvoiceIds.has(invId)));
    };

    // Failed attempts whose retry later collected are superseded — the
    // money arrived on the retry's own paid row, so they must not count
    // as balance still owed (the customer would be shown — and could
    // pay — an amount already taken). Payer-linked failures are excluded too.
    // INVOICE-LINKED failures (metadata.invoice_id) are also excluded: the
    // obligation they were collecting lives on the invoice row itself — while
    // the invoice is open it's already counted in unpaidInvoices below, and
    // once it settles nothing is owed — so summing the attempt row would count
    // the same debt twice, forever (nothing supersedes these rows: no
    // next_retry_at for the sweep, and a fresh pay-page attempt mints a new
    // PI). EXCEPTION: a failure linked to a DRAFT invoice keeps counting —
    // unpaidInvoices only sums sent/viewed/overdue, so dropping the row too
    // would show $0 owed after a failed completion autopay whose draft
    // invoice/pay-link is still collectible (Codex P2 on this PR).
    // NEVER-ATTEMPTED deferred rows are excluded too (Codex #4682 r3 P1):
    // the monthly cron writes a 'failed' row with next_retry_at armed when
    // another collector held the customer's billing lock for the whole
    // retry window (metadata.deferred_reason = 'lock_contention', no PI,
    // retry_count 0). Nothing failed and no money moved — the competing
    // collector may be landing this very month's charge — so showing it
    // as a payable balance invites paying dues the winner already took.
    // The 10 AM sweep either supersedes it against the winner or actually
    // attempts it; a real decline bumps retry_count and it counts again.
    // Only while ARMED (Codex #4682 r4 P2): once the sweep disarms it
    // without superseding (Auto Pay off, customer off the monthly lane —
    // next_retry_at cleared, retry_count still 0) no collector is coming
    // for it any more, and it is visible debt like any other disarmed row.
    // (isNeverAttemptedDeferral and the canonical unsuperseded-failed query live in services/failed-payments.js — the SMS
    // grounding balance reads the same code; Codex round-35 P1.)
    const failedFacts = await loadFailedPaymentFacts(req.customerId);
    const failedTotal = standaloneFailedTotal(failedFacts, isExcludedBalancePayment);

    // Upcoming (scheduled autopay) rows: exclude payer-linked and chemical-review-held
    // ones so the homeowner's upcomingCharges / nextCharge never show held or AP debt.
    const upcomingRows = await db('payments')
      .where({ customer_id: req.customerId, status: 'upcoming' })
      .orderBy('payment_date', 'asc')
      .select('amount', 'payment_date', 'description', 'metadata');
    const visibleUpcoming = upcomingRows.filter((p) => !isExcludedBalancePayment(p));
    const upcomingTotal = visibleUpcoming.reduce((sum, p) => sum + parseFloat(p.amount || 0), 0);
    const nextPayment = visibleUpcoming[0] || null;

    // Check for unpaid invoices. Third-party Bill-To: a payer-billed invoice is
    // owed by the payer, not the homeowner — exclude it so the logged-in
    // customer never sees the payer's unpaid amount as their own balance.
    const unpaidInvoices = await db('invoices')
      .where({ customer_id: req.customerId })
      .whereIn('status', ['sent', 'viewed', 'overdue'])
      .whereNull('payer_id')
      // A combined-visit invoice WITHDRAWN to a payer keeps payer_id NULL and
      // a collectible status — the move lives only in its stamp (Codex #4311
      // r33 P1) — so a payer_id-only filter showed the homeowner AP-owned
      // debt as their own balance.
      .where(function withdrawnExcluded() {
        this.whereNull('scheduled_send_error').orWhereNot('scheduled_send_error', 'like', 'payer_billed:%');
      })
      .where(function chemicalHoldExcluded() {
        this.whereNull('scheduled_send_error').orWhereNot('scheduled_send_error', 'like', 'chemical_addon_review:%');
      })
      // Outstanding balance = amount DUE (total − applied account credit − part payments), not the
      // raw total, so the portal balance matches what Stripe/Terminal actually charge.
      .select(db.raw('COALESCE(SUM(GREATEST(total - COALESCE(credit_applied, 0) - COALESCE(amount_paid, 0), 0)), 0) AS total'))
      .first();

    // The portal's billing banner flips to "failed" when the most recent
    // completed attempt failed — not when there's any failed row in history.
    // Skip payer-linked attempts so an AP failure doesn't flip the homeowner's
    // banner.
    // Bounded scan: page in small batches (capped) past payer rows and
    // never-attempted deferrals so this billing-page load never scales with
    // the customer's full ledger — the common case still resolves on the
    // first page.
    // A never-attempted deferral (see isNeverAttemptedDeferral) is not an
    // attempt either — it must not raise the "last payment failed" banner.
    const isRealAttempt = (p) => !isPayerPayment(p) && !isNeverAttemptedDeferral(p);
    const recentAttemptsQuery = () => db('payments')
      .where({ customer_id: req.customerId })
      .whereIn('status', ['paid', 'failed', 'refunded'])
      .whereNull('superseded_by_payment_id')
      .orderBy('payment_date', 'desc')
      .select('status', 'metadata', 'stripe_payment_intent_id', 'retry_count', 'next_retry_at');
    let mostRecentAttempt = null;
    {
      const PAGE = 50;
      for (let offset = 0; offset < 500; offset += PAGE) {
        const batch = await recentAttemptsQuery().limit(PAGE).offset(offset);
        if (!batch.length) break;
        mostRecentAttempt = batch.find(isRealAttempt) || null;
        if (mostRecentAttempt || batch.length < PAGE) break;
      }
    }

    // Portal "Pay now" (GATE_PORTAL_PAY_NOW, audit S2-1): shares the canonical
    // open-balance.js listPayablePortalInvoices authority with payment history
    // (same open + unsuperseded failed-draft rules, live payer re-resolution,
    // positive remainder). Gate off → field absent → byte-identical to today.
    let openInvoices;
    if (isEnabled('portalPayNow')) {
      const { listPayablePortalInvoices } = require('../services/open-balance');
      const rows = await listPayablePortalInvoices(req.customerId, {
        failedFacts,
        limit: 5,
      });
      openInvoices = formatBalanceOpenInvoices(rows, req);
    }

    res.json({
      currentBalance: failedTotal + parseFloat(unpaidInvoices?.total || 0),
      upcomingCharges: upcomingTotal,
      monthlyRate: parseFloat(customer.monthly_rate || 0),
      tier: customer.waveguard_tier,
      processor: 'stripe',
      nextCharge: nextPayment ? {
        amount: parseFloat(nextPayment.amount),
        date: nextPayment.payment_date,
        description: nextPayment.description,
      } : null,
      lastPaymentFailed: mostRecentAttempt?.status === 'failed',
      ...(openInvoices ? { openInvoices } : {}),
    });
  } catch (err) {
    next(err);
  }
});

// =========================================================================
// PUT /api/billing/cards/:id/default — Set a card as default
// =========================================================================
function validateDefaultCardCandidate(card, customer) {
  if (isBankMethodType(card.method_type)) {
    if (['pending_verification', 'verification_failed'].includes(card.ach_status)) {
      return {
        status: 400,
        body: {
          error: card.ach_status === 'verification_failed'
            ? 'This bank account could not be verified. Remove it and add it again.'
            : 'This bank account is still being verified. You can make it your default as soon as verification clears.',
        },
      };
    }
    if (customer?.ach_status && customer.ach_status !== 'active') {
      return {
        status: 400,
        body: { error: 'Bank payments are unavailable on your account right now — keep a card as your default until that clears.' },
      };
    }
    return null;
  }
  const rawYear = parseInt(card.exp_year, 10);
  const normalizedCard = {
    ...card,
    exp_year: Number.isFinite(rawYear) && rawYear < 100 ? rawYear + 2000 : card.exp_year,
  };
  if (isExpiredCardMethod(normalizedCard)) {
    return {
      status: 400,
      body: { error: 'That card has expired — update it or choose a current card before making it your default.' },
    };
  }
  return null;
}

async function ensureDefaultAutopayConsent(trx, req, card) {
  const ConsentService = require('../services/payment-method-consents');
  const hasConsent = await ConsentService.hasEnrollmentScopedConsent(
    req.customerId,
    card.stripe_payment_method_id,
    { dbh: trx },
  );
  if (hasConsent) return null;
  if (req.body?.consent_accepted !== true) {
    return {
      status: 409,
      body: {
        error: 'Your default method is on Auto Pay, and this payment method has not been authorized for Auto Pay yet. Review and accept the authorization to continue.',
        code: 'consent_required',
        method_type: card.method_type || 'card',
      },
    };
  }
  if (!renderedConsentVersionIsCurrent(req.body?.consentTextVersion)) {
    return { status: 409, body: consentVersionStaleResponse() };
  }
  await ConsentService.recordConsent({
    customerId: req.customerId,
    paymentMethodId: card.id,
    stripePaymentMethodId: card.stripe_payment_method_id,
    source: 'portal_set_default',
    methodType: card.method_type || 'card',
    ip: req.ip,
    userAgent: req.get('user-agent') || null,
    database: trx,
  });
  return null;
}

function resolveActiveAutopayIncumbent(customer, methods, currentDefault) {
  const isActive = (m) => Boolean(m && m.autopay_enabled && m.processor === 'stripe' && m.stripe_payment_method_id);
  const pointerMethod = customer?.autopay_payment_method_id
    ? methods.find((m) => String(m.id) === String(customer.autopay_payment_method_id)) || null
    : null;
  // Resolve incumbent Auto Pay from the locked customer enrollment pointer
  // and eligible default only (matching collection rules in autopay-eligibility):
  // a stray autopay_enabled flag on an unreferenced non-default method must
  // never be promoted into an active Auto Pay enrollment.
  if (isActive(pointerMethod)) return pointerMethod;
  return isActive(currentDefault) ? currentDefault : null;
}

router.put('/cards/:id/default', requireContactWalletUnlocked, async (req, res, next) => {
  try {
    const outcome = await db.transaction(async (trx) => {
      await assertContactAutopayAuthorizedInTx(trx, req);
      // Lock order = CUSTOMER first, then all of that customer's method rows
      // in deterministic id order — same order as DELETE /cards/:id,
      // PUT /billing/autopay, enrollment, and the detached webhook. Every
      // eligibility, incumbent-autopay, and consent decision reads from these
      // locked rows so a concurrent disable/enable/swap cannot race past checks
      // or leave two autopay_enabled cards / split pointers.
      const customer = await trx('customers')
        .where({ id: req.customerId })
        .forUpdate()
        .first('id', 'ach_status', 'autopay_enabled', 'autopay_payment_method_id');

      const methods = await trx('payment_methods')
        .where({ customer_id: req.customerId })
        .orderBy('id', 'asc')
        .forUpdate()
        .select('*');

      const card = methods.find((m) => String(m.id) === String(req.params.id));
      if (!card) return { refusal: { status: 404, body: { error: 'Payment method not found' } } };

      const candidateRefusal = validateDefaultCardCandidate(card, customer);
      if (candidateRefusal) return { refusal: candidateRefusal };

      const currentDefault = methods.find((m) => m.is_default) || null;
      const priorAutopay = resolveActiveAutopayIncumbent(customer, methods, currentDefault);
      const carriesAutopay = Boolean(priorAutopay && String(priorAutopay.id) !== String(card.id));
      const newCardChargeable = card.processor === 'stripe' && Boolean(card.stripe_payment_method_id);

      if (carriesAutopay && newCardChargeable) {
        const consentRefusal = await ensureDefaultAutopayConsent(trx, req, card);
        if (consentRefusal) return { refusal: consentRefusal };
      }

      if (carriesAutopay) {
        await trx('payment_methods')
          .where({ customer_id: req.customerId })
          .update({ is_default: false, autopay_enabled: false });
        await trx('payment_methods')
          .where({ id: card.id })
          .update({ is_default: true, ...(newCardChargeable ? { autopay_enabled: true } : {}) });
        if (newCardChargeable) {
          await trx('customers').where({ id: req.customerId }).update({ autopay_payment_method_id: card.id });
        } else {
          await trx('customers').where({ id: req.customerId }).update({ autopay_enabled: false, autopay_payment_method_id: null });
          await logAutopay(req.customerId, 'autopay_disabled', {
            details: {
              source: 'set_default_card',
              old_payment_method_id: priorAutopay.id,
              new_payment_method_id: null,
            },
            db: trx,
            required: true,
          });
        }
      } else {
        await trx('payment_methods')
          .where({ customer_id: req.customerId })
          .update({ is_default: false });
        const preserveSelfAutopay = Boolean(priorAutopay && String(priorAutopay.id) === String(card.id));
        await trx('payment_methods')
          .where({ id: card.id })
          .update({ is_default: true, ...(preserveSelfAutopay ? {} : { autopay_enabled: false }) });
      }

      return {
        carriesAutopay,
        newCardChargeable,
        oldDefaultId: currentDefault?.id || null,
        oldAutopayId: priorAutopay?.id || null,
        cardId: card.id,
      };
    });

    if (outcome.refusal) {
      return res.status(outcome.refusal.status).json(outcome.refusal.body);
    }

    if (outcome.carriesAutopay && outcome.newCardChargeable) {
      logAutopay(req.customerId, 'autopay_method_changed', {
        details: {
          source: 'set_default_card',
          old_payment_method_id: outcome.oldAutopayId,
          new_payment_method_id: outcome.cardId,
        },
      }).catch((logErr) => {
        logger.warn(`[billing-v2] autopay log failed for customer ${req.customerId}: ${logErr.message}`);
      });
    }

    if (outcome.oldDefaultId !== outcome.cardId) {
      PaymentLifecycleEmail.sendPaymentMethodUpdated({
        customerId: req.customerId, oldPaymentMethodId: outcome.oldDefaultId, newPaymentMethodId: outcome.cardId, updatedAt: new Date(),
      }).catch((emailErr) => {
        logger.warn(`[billing-v2] default payment method email failed for customer ${req.customerId}: ${emailErr.message}`);
      });
      notifyHolderIfContact(req, 'updated the default payment method');
    }
    res.json({ success: true });
  } catch (err) {
    sendContactAccessError(err, res, next);
  }
});

module.exports = router;
