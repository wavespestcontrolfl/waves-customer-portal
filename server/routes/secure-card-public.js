/**
 * Public "secure your appointment" endpoints (mounted at
 * /api/public/secure-card) — the card-on-file capture page the
 * appointment-card-request funnel texts a link to.
 *
 *   GET  /api/public/secure-card/:token           → page payload by state (+ `terms` / `consumerNotice` for an in-person request)
 *   POST /api/public/secure-card/:token/replace-intent → "use a different payment method"
 *   POST /api/public/secure-card/:token/complete  → live-verify + save card
 *   POST /api/public/secure-card/:token/accept-terms → estimate terms ticked at the table
 *
 * Token-scoped public routes, same trust contract as the other /:token
 * customer surfaces (reschedule/estimate/card): the 64-hex token IS the
 * credential; unknown tokens 404 with no existence oracle. No money moves
 * here — a SetupIntent saves the card; charges happen at service
 * completion through the existing per-application path.
 */

const express = require('express');
const rateLimit = require('express-rate-limit');
const router = express.Router();
const db = require('../models/db');
const logger = require('../services/logger');
const { TERMS_REQUIRED_MESSAGE } = require('../services/in-person-handoff');
const { recordPageView, logViewFailure } = require('../services/customer-page-views');
const {
  loadSecureCardPageData,
  completeSecureCardCapture,
  replaceSecureCardIntent,
} = require('../services/appointment-card-request');

// Two minted shapes: 22-char base64url (randomBytes(16), current — sized so
// the SMS link fits 2 GSM segments) and 64-hex (randomBytes(32), legacy rows
// whose links are already in customers' hands). Both are unguessable bearer
// credentials; anything else 404s with no existence oracle.
const TOKEN_RE = /^(?:[A-Za-z0-9_-]{22}|[a-f0-9]{64})$/;
// Never log raw err.message on token routes: Knex/driver error messages can
// echo SQL + bound bearer tokens or customer PII.
const safeErrorCode = (err) => String(err?.code || err?.name || 'error').slice(0, 64);

// Privacy headers on EVERY outcome — including 404s, errors, AND the rate
// limiter's own 429s, which is why this mounts BEFORE the limiter (Codex
// #2771 r6): the token is a bearer credential on a payment-adjacent
// surface, so responses must never be cached, the token must never leak
// via Referer from any rendered content, and the URLs must never be
// indexed.
router.use((req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  res.set('Referrer-Policy', 'no-referrer');
  res.set('X-Robots-Tag', 'noindex');
  next();
});

// Per-route limit on top of the global /api limiter — same bar as the
// sibling public token routes (card, prep, lawn-diagnostic).
router.use(rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  // A dark POST /:token/select-plan (GATE_SECURE_PLAN_CHOICE off) is answered by server/index.js before the global limiter;
  // skip it here too, so a probe never sees a revealing 429 or spends the quota of the live routes.
  skip: (req) => req.method === 'POST' && /^\/[^/]+\/select-plan\/?$/i.test(req.path)
    && !require('../config/feature-gates').isEnabled('securePlanChoice'),
  message: { error: 'Too many requests. Please try again in a minute.' },
}));

// The page payload carries no ids, so the view's subject is resolved with a
// small follow-up read, off the response path, never throwing. A standalone
// Auto Pay setup row (kind='customer') has no visit; its subject is the
// request itself.
async function recordSecureCardView(req, token) {
  try {
    const request = await db('appointment_card_requests').where({ token })
      .first('id', 'customer_id', 'scheduled_service_id', 'kind');
    if (!request) return;
    const visitScoped = request.kind !== 'customer' && request.scheduled_service_id;
    await recordPageView({
      req,
      page: 'secure-card',
      customerId: request.customer_id,
      subjectType: visitScoped ? 'scheduled_service' : 'appointment_card_request',
      subjectId: visitScoped ? request.scheduled_service_id : request.id,
    });
  } catch (err) {
    // Knex error messages carry the SQL + bound values, i.e. the bearer
    // token: log the page, subject type and error code only.
    logViewFailure('lookup', 'secure-card', 'appointment_card_request', err);
  }
}

// Rendered-version attestation on the page load and on "use a different
// payment method" (codex #5434 r1 P1): both MINT the SetupIntent the page
// will confirm, and the page bundles its own copy of the saved-payment-method
// consent text, so each carries the CONSENT_VERSION the bundle renders (the
// GET as `?consentTextVersion=`, the POST in its body). A stale or absent
// attestation — an older bundle refetching after a copy change — is refused
// with the same 409 before any mint, so no intent is ever stamped with a
// version the requesting tab did not render; the attested value is what the
// mint stamps.
function attestedConsentVersion(req, res, raw) {
  const { consentVersionStaleResponse, renderedConsentVersionIsCurrent } = require('../services/payment-method-consent-text');
  if (renderedConsentVersionIsCurrent(raw)) return String(raw).trim();
  res.status(409).json(consentVersionStaleResponse());
  return null;
}

function walletCardSaveFlag() {
  return require('../config/feature-gates').walletCardSaveLive() ? { walletCardSave: true } : {};
}

router.get('/:token', async (req, res) => {
  const token = String(req.params.token || '');
  if (!TOKEN_RE.test(token)) return res.status(404).json({ error: 'Not found' });
  const consentTextVersion = attestedConsentVersion(req, res, req.query?.consentTextVersion);
  if (!consentTextVersion) return undefined;
  try {
    const data = await loadSecureCardPageData(token, { consentTextVersion, saveOnlyConsentTextVersion: req.query?.saveOnlyConsentTextVersion });
    if (!data) return res.status(404).json({ error: 'Not found' });
    if (data.state === 'consent_version_stale') return res.status(409).json(require('../services/payment-method-consent-text').consentVersionStaleResponse());
    void recordSecureCardView(req, token);
    if (data.state === 'ready' || data.state === 'prepay_selected') {
      // The public page has no other authenticated key source — same
      // bootstrap shape as the estimate card-capture endpoints.
      // prepay_selected also carries a live SetupIntent (the "save a card
      // instead" fallback), so it needs the key too.
      data.publishableKey = require('../config/stripe-config').publishableKey;
      Object.assign(data, walletCardSaveFlag());
    }
    // Book at the Table (GATE_IN_PERSON_CARD): a request marked for the estimate terms
    // adds `terms` (and `consumerNotice` for a termite estimate) on every device, until
    // the terms are recorded. An unmarked request, a dark gate or nothing to show leaves
    // the payload untouched.
    const inPerson = await require('../services/in-person-handoff').buildTermsPayload({ token, data });
    if (inPerson) Object.assign(data, inPerson);
    return res.json(data);
  } catch (err) {
    logger.error(`[secure-card-public] page load failed: ${safeErrorCode(err)}`);
    return res.status(500).json({ error: 'Something went wrong' });
  }
});

// Plan selection (GATE_SECURE_PLAN_CHOICE lane). The client sends ONLY the
// plan name — every amount is re-derived server-side. 404 while the gate is
// off (unobservable while dark) and for unknown tokens; state conflicts map
// to 409s the page renders as its existing closed/secured states.
router.post('/:token/select-plan', async (req, res) => {
  const token = String(req.params.token || '');
  if (!TOKEN_RE.test(token)) return res.status(404).json({ error: 'Not found' });
  try {
    const { selectSecurePlan } = require('../services/secure-appointment-plans');
    const result = await selectSecurePlan({
      token,
      plan: typeof req.body?.plan === 'string' ? req.body.plan : null,
    });
    return res.json(result);
  } catch (err) {
    const code = err.code || null;
    if (code === 'gate_off' || code === 'not_found') return res.status(404).json({ error: 'Not found' });
    if (code === 'invalid_plan') return res.status(400).json({ error: 'Unknown plan.' });
    if (code === 'terms_required') return res.status(409).json({ error: TERMS_REQUIRED_MESSAGE, code });
    if (code === 'already_secured') return res.status(409).json({ error: 'This appointment is already secured.', code });
    if (code === 'no_longer_needed') return res.status(409).json({ error: 'This appointment no longer needs a card on file.', code });
    if (code === 'prepay_overlap' || code === 'plan_unavailable' || code === 'selection_conflict') {
      // Not sellable right now (existing term, price changed, concurrent
      // update) — the page refetches and renders whatever state is true.
      return res.status(409).json({ error: 'That option is no longer available. Refresh to see current options.', code: 'plan_unavailable' });
    }
    logger.error(`[secure-card-public] select-plan failed: ${safeErrorCode(err)}`);
    return res.status(500).json({ error: 'Something went wrong' });
  }
});

// "Use a different payment method" after a capture already SUCCEEDED on
// this link (same design as the estimate accept's replaceRecurringCardIntent,
// PR #4144): the deterministic mint replays the succeeded SetupIntent on
// every reopen and Stripe will not cancel it, so without this the first
// method saved is the only one the visit can ever charge. The service mints
// the replacement first, then retires the old intent in Stripe; the
// completion tail refuses a retired intent from here on. Both row kinds
// (visit + standalone Auto Pay) route through the service. The response is
// the same capture slice the page payload carries — the client remounts
// the capture (keyed) on it.
router.post('/:token/replace-intent', async (req, res) => {
  const token = String(req.params.token || '');
  if (!TOKEN_RE.test(token)) return res.status(404).json({ error: 'Not found' });
  const consentTextVersion = attestedConsentVersion(req, res, req.body?.consentTextVersion);
  if (!consentTextVersion) return undefined;
  try {
    const result = await replaceSecureCardIntent({
      token,
      setupIntentId: typeof req.body?.setupIntentId === 'string' ? req.body.setupIntentId.trim() : null,
      consentTextVersion,
    });
    if (!result.ok) {
      if (result.code === 'not_found') return res.status(404).json({ error: 'Not found' });
      if (result.code === 'plan_required') {
        // Plan-choice lane: the selection moved (or became required) since
        // page load — nothing retired; the client refetches and re-renders
        // the plan choice.
        return res.status(409).json({ error: 'Please choose how you’d like to pay first.', code: 'plan_required' });
      }
      if (result.code === 'request_closed' || result.code === 'no_longer_needed') {
        // Completed by another tab / the webhook, closed by the office,
        // expired, or the visit/customer no longer needs a card (cancelled,
        // past, payer-billed, Auto Pay already on) since page load — the
        // client refetches and renders the row's true state. Nothing was
        // retired.
        return res.status(409).json({ error: 'This link is no longer open for changes. Refresh to see its current status.', code: result.code });
      }
      // intent_mismatch (an id that is not this link's own capture, or one
      // Stripe has never heard of) is the client's error; mint_failed /
      // retire_failed / verification_failed are Stripe-side and retryable —
      // the saved method is untouched in every failure.
      return res.status(result.code === 'intent_mismatch' ? 400 : 503).json({
        error: 'We could not switch your payment method. Please refresh this page and try again.',
      });
    }
    return res.json({
      success: true,
      replaced: !!result.retired,
      ...result.intent,
      ...walletCardSaveFlag(),
      paymentMethodTypes: result.intent.paymentMethodTypes || ['card'],
      capturedMethodType: result.intent.capturedMethodType || null,
      publishableKey: require('../config/stripe-config').publishableKey,
    });
  } catch (err) {
    logger.error(`[secure-card-public] replace-intent failed: ${safeErrorCode(err)}`);
    return res.status(500).json({ error: 'Something went wrong' });
  }
});

// Book at the Table (GATE_IN_PERSON_CARD, owner 2026-11-02): the customer ticks
// "I accept estimate {ref} and its terms" on the secure page, on their own phone or on
// the owner's in hand-off mode. Only for a request marked in_person_terms_required;
// anything else (unknown token, unmarked row, dark gate) is the uniform 404. A stale
// terms version or scope is a reloadable 409. The dark gate is also answered before the
// limiter and body parsers (server/index.js).
router.post('/:token/accept-terms', async (req, res) => {
  const token = String(req.params.token || '');
  if (!TOKEN_RE.test(token)) return res.status(404).json({ error: 'Not found' });
  try {
    const request = await db('appointment_card_requests').where({ token }).first();
    const result = await require('../services/in-person-handoff').recordCardPageTerms({
      request,
      termsVersion: typeof req.body?.terms_version === 'string' ? req.body.terms_version.trim() : '',
      termsScope: typeof req.body?.terms_scope === 'string' ? req.body.terms_scope.trim() : '',
      consumerNoticeShown: req.body?.consumer_notice_shown === true,
      ip: req.ip || null,
      userAgent: req.headers['user-agent'] || null,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error, code: result.code });
    return res.json({ success: true, recorded: result.recorded });
  } catch (err) {
    // Code only: a Knex error message carries the SQL and its bound values (the token,
    // the customer's ip and agent).
    const code = err && (typeof err.code === 'string' || typeof err.code === 'number') ? String(err.code).slice(0, 32) : 'unknown';
    logger.error(`[secure-card-public] accept-terms failed (code=${code})`);
    return res.status(500).json({ error: 'Something went wrong' });
  }
});

// Completion holds the client answers by re-rendering (409 with the code).
const COMPLETE_HOLDS = {
  plan_required: 'Please choose how you’d like to pay first.',
  terms_required: TERMS_REQUIRED_MESSAGE,
};

router.post('/:token/complete', async (req, res) => {
  const token = String(req.params.token || '');
  if (!TOKEN_RE.test(token)) return res.status(404).json({ error: 'Not found' });
  // Rendered-version attestation (codex #5434 r1 P1): the page bundles its
  // own copy of the saved-payment-method consent text, so the completing
  // tab sends the CONSENT_VERSION it rendered beside the checkbox and the
  // capture is refused — before any save, consent row or enrollment — when
  // that is not this server's current version (or absent: a bundle from
  // before the attestation existed). The client surfaces the 409 as
  // "refresh the page"; a fresh load re-mints under the current text.
  if (!attestedConsentVersion(req, res, req.body?.consentTextVersion)) return undefined;
  try {
    const result = await completeSecureCardCapture({
      token,
      setupIntentId: typeof req.body?.setupIntentId === 'string' ? req.body.setupIntentId : null,
      ip: req.ip || null,
      userAgent: req.headers['user-agent'] || null,
      // The completing tab's echo of the disclosure version its render
      // carried — sole writer of the sticky-window policy marker.
      disclosureVersion: typeof req.body?.stickyDisclosureVersion === 'string' ? req.body.stickyDisclosureVersion : null,
    });
    if (!result.ok) {
      if (result.code === 'not_found') return res.status(404).json({ error: 'Not found' });
      if (result.code === 'no_longer_needed') {
        // Visit cancelled/past or now payer-billed since page load — the
        // client maps this to its "nothing needed" state.
        return res.status(409).json({ error: 'This appointment no longer needs a card on file.', code: 'no_longer_needed' });
      }
      if (COMPLETE_HOLDS[result.code]) {
        // Plan-choice lane: a recurring plan-bearing request must record a
        // per_application selection before the capture may complete — the
        // client re-renders the plan choice. Book at the Table: the estimate
        // terms ticked at the table are not recorded yet — the client shows the
        // terms box again.
        return res.status(409).json({ error: COMPLETE_HOLDS[result.code], code: result.code });
      }
      if (result.code === 'bank_not_allowed') {
        // Standalone Auto Pay link: bank capture is no longer offered for
        // this customer (gate off / ACH state changed) — the client re-pulls
        // the payload so a card-only intent is minted.
        return res.status(409).json({ error: 'Bank accounts aren’t available right now — please use a card.', code: 'bank_not_allowed' });
      }
      if (result.code === 'consent_version_stale') {
        // The intent this tab confirmed was minted for a page that rendered
        // older consent text (the bundle attestation above passed, so the
        // tab reloaded a newer bundle onto an old intent, e.g. a 3DS return
        // across a copy change): nothing saved or enrolled — a fresh load
        // re-mints under the current text.
        const { consentVersionStaleResponse } = require('../services/payment-method-consent-text');
        return res.status(409).json(consentVersionStaleResponse());
      }
      if (result.code === 'consent_echo_failed') {
        // The card IS saved (row completed via webhook) but the browser's
        // sticky-consent echo could not be recorded — a retryable failure.
        // The client keeps its 3DS params on this NACK so a reload re-POSTs
        // the idempotent /complete and the upgrade gets another attempt.
        return res.status(409).json({ error: 'Your card is saved — finishing up. Please refresh this page.', code: 'consent_echo_failed' });
      }
      if (result.code === 'completion_in_progress') {
        // The webhook (or another tab) holds the completion claim and is
        // actively saving this card — not a failure. The client shows the
        // secured state; the durable webhook path finishes the save.
        return res.status(409).json({ error: 'Your card is being saved.', code: 'completion_in_progress' });
      }
      // intent_mismatch / verification_failed / pm_ownership_mismatch /
      // completion_failed — the customer retries from the page; details
      // stay in the logs, not the response.
      return res.status(409).json({ error: 'That card could not be verified. Please try again.' });
    }
    return res.json({ success: true, alreadyCompleted: !!result.alreadyCompleted });
  } catch (err) {
    logger.error(`[secure-card-public] complete failed: ${safeErrorCode(err)}`);
    return res.status(500).json({ error: 'Something went wrong' });
  }
});

module.exports = router;
