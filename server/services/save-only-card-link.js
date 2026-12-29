/**
 * The save-only card link (owner 2026-12-29): a customer on annual prepay, monthly dues or a one-time job saves a card
 * and nothing else happens. It is a customer link of autopay-setup-link.js (same table, same /secure/:token page, same
 * claim, same webhook purpose) whose row says `save_only`. It never enrolls Auto Pay and never writes a payment method
 * consent row, which is what every automatic charge reads: portal-save-only-card.js keeps what the customer saw.
 * Card only, never a bank account.
 */
const db = require('../models/db');
const logger = require('./logger');
const { SAVE_ONLY_CONSENT_VERSION, CONSENT_VERSION_METADATA_KEY, saveOnlyConsentVersionIsCurrent } = require('./payment-method-consent-text');
const { SAVE_ONLY_METADATA_KEY, saveOnlyStampIsCurrent, finishSaveOnlyAdd } = require('./portal-save-only-card');
const { isRetiredSetupIntent } = require('./setup-intent-replacement');

const VIA = 'save_card_link';
const MAX_INTENTS = 5;
const REPLAYABLE = ['requires_payment_method', 'requires_confirmation', 'requires_action', 'processing', 'succeeded'];

const isOpen = (request) => !request.expires_at || new Date(request.expires_at) > new Date();
const usable = (intent) => Boolean(intent) && REPLAYABLE.includes(intent.status) && !isRetiredSetupIntent(intent) && saveOnlyStampIsCurrent(intent);

// 'open' | 'gone' (no such customer or visit) | 'payer' (someone else pays for the visit the link was opened from: a
// booking the customer pays on an account someone else pays stays open). An unreadable payer throws.
async function accountState(request, { database = db } = {}) {
  const customer = await database('customers').where({ id: request.customer_id }).whereNull('deleted_at').first('id', 'first_name');
  if (!customer || !request.opened_visit_id) return { state: 'gone' };
  const { payerId, billingHold } = await require('./appointment-card-request')
    .resolveVisitPayerOrHold({ database, customerId: request.customer_id, scheduledServiceId: request.opened_visit_id });
  return { state: payerId || billingHold ? 'payer' : 'open', firstName: customer.first_name || null };
}

// One SetupIntent per link: the row's own while it can still be used, else the next one for this row. The key is the
// row and a number, so two page loads at once get the same one.
async function linkIntent(request) {
  const Stripe = require('./stripe');
  if (request.stripe_setup_intent_id) {
    const current = await Stripe.retrieveSetupIntent(request.stripe_setup_intent_id);
    if (usable(current)) return current;
  }
  for (let n = 0; n < MAX_INTENTS; n += 1) {
    const minted = await Stripe.createSetupIntent(request.customer_id, 'card', {
      metadata: {
        purpose: require('./autopay-setup-link').PURPOSE, request_id: String(request.id),
        [SAVE_ONLY_METADATA_KEY]: 'false', [CONSENT_VERSION_METADATA_KEY]: SAVE_ONLY_CONSENT_VERSION,
      },
      idempotencyKey: `${VIA}_${request.id}_${SAVE_ONLY_CONSENT_VERSION}_${n}`,
    });
    const live = await Stripe.retrieveSetupIntent(minted.setupIntentId);
    if (!usable(live)) continue;
    await db('appointment_card_requests').where({ id: request.id, status: 'pending' }).update({ stripe_setup_intent_id: live.id });
    return live;
  }
  return null;
}

async function pageState(request, account) {
  if (!isOpen(request) || account.state !== 'open') return 'closed';
  if (request.status === 'completing') return 'saving';
  if (request.status === 'pending') return 'ready';
  if (request.status !== 'completed') return 'closed';
  const saved = await db('payment_methods').where({ id: request.payment_method_id, customer_id: request.customer_id }).first('id');
  return saved ? 'secured' : 'closed';
}

// GET /secure/:token. `saveOnlyConsentTextVersion` is the text the page renders beside the box: a page that renders
// another one gets no form.
async function loadPageData(request, { saveOnlyConsentTextVersion = null } = {}) {
  const base = { kind: request.kind, saveOnly: true };
  let account;
  try {
    account = await accountState(request);
  } catch (err) {
    logger.warn(`[save-only-card] payer check failed for request ${request.id}: ${err.message}`);
    return { ...base, state: 'unavailable' };
  }
  const page = { ...base, firstName: account.firstName || null, state: await pageState(request, account) };
  if (page.state !== 'ready') return page;
  if (!saveOnlyConsentVersionIsCurrent(saveOnlyConsentTextVersion)) return { ...page, state: 'consent_version_stale' };
  try {
    const intent = await linkIntent(request);
    if (!intent) return { ...page, state: 'unavailable' };
    return { ...page, clientSecret: intent.client_secret, setupIntentId: intent.id, paymentMethodTypes: ['card'], capturedMethodType: intent.status === 'succeeded' ? 'card' : null };
  } catch (err) {
    logger.error(`[save-only-card] SetupIntent failed for request ${request.id}: ${err.message}`);
    return { ...page, state: 'unavailable' };
  }
}

// The payment_methods row of the card just entered: { method } or { code } with nothing saved.
async function saveMethod(request, stripePaymentMethodId) {
  const known = await db('payment_methods').where({ stripe_payment_method_id: stripePaymentMethodId }).first();
  if (known) return String(known.customer_id) === String(request.customer_id) ? { method: known } : { code: 'pm_ownership_mismatch' };
  try {
    return { method: await require('./stripe').savePaymentMethod(request.customer_id, stripePaymentMethodId, { enableAutopay: false, makeDefault: false, requireAttached: true }) };
  } catch (err) {
    if (err.code === 'PM_NOT_ATTACHED') return { code: 'method_removed' };
    throw err;
  }
}

// Under the claim: the intent read again, the card saved, what the customer saw kept. { method } | { code, retire }.
async function saveUnderClaim({ request, stripePaymentMethodId, setupIntentId, ip, userAgent }) {
  const live = await require('./stripe').retrieveSetupIntent(setupIntentId);
  if (!live || isRetiredSetupIntent(live)) return { code: 'intent_mismatch' };
  if (!saveOnlyStampIsCurrent(live)) return { code: 'consent_version_stale' };
  const saved = await saveMethod(request, stripePaymentMethodId);
  if (saved.code) return { code: saved.code, retire: true };
  const method = await finishSaveOnlyAdd({
    customerId: request.customer_id, method: saved.method, consentTextVersion: SAVE_ONLY_CONSENT_VERSION, ip, userAgent, via: VIA,
  });
  return method ? { method } : { code: 'method_removed', retire: true };
}

async function refusalBefore(request, { database = db } = {}) {
  if (!isOpen(request)) return 'no_longer_needed';
  try {
    const { state } = await accountState(request, { database });
    if (state === 'gone') return 'not_found';
    return state === 'payer' ? 'no_longer_needed' : null;
  } catch (err) {
    logger.warn(`[save-only-card] payer check failed at completion for request ${request.id}: ${err.message}`);
    return 'verification_failed';
  }
}

// The completion tail, for the page's POST and the Stripe webhook alike (autopay-setup-link.js finishCapture).
async function finishSaveOnlyCapture({ request, stripePaymentMethod, setupIntentId, ip = null, userAgent = null }) {
  const refused = await refusalBefore(request);
  if (refused) return { ok: false, code: refused };
  const claim = await require('./autopay-setup-link').claimCompletion(request, setupIntentId);
  if (claim.final) return claim.final;
  try {
    const stripePaymentMethodId = typeof stripePaymentMethod === 'string' ? stripePaymentMethod : stripePaymentMethod.id;
    const outcome = await saveUnderClaim({ request, stripePaymentMethodId, setupIntentId, ip, userAgent });
    if (outcome.code) {
      await claim.release(outcome.retire ? { status: 'expired' } : { status: 'pending' });
      return { ok: false, code: outcome.code };
    }
    const finished = await claim.release({
      status: 'completed', completed_at: new Date(), stripe_setup_intent_id: setupIntentId,
      stripe_payment_method_id: stripePaymentMethodId, payment_method_id: outcome.method.id,
    });
    return finished === 1 ? { ok: true } : { ok: false, code: 'completion_in_progress' };
  } catch (err) {
    logger.error(`[save-only-card] completion failed for request ${request.id}: ${err.message}`);
    await claim.release({ status: 'pending' }).catch(() => {});
    return { ok: false, code: 'completion_failed' };
  }
}

module.exports = { VIA, refusalBefore, loadPageData, finishSaveOnlyCapture };
