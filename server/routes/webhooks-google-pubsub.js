/**
 * Google Cloud Pub/Sub Push Webhook
 *
 * Mounted at POST /api/webhooks/google-pubsub (after express.json() in index.js;
 * pre-limiter/pre-parser privacy headers mounted via middleware/no-store in index.js
 * and re-stamped here).
 * Always verifies push authentication FIRST (fail-closed static token or OIDC
 * Bearer ID token with audience + service-account email) before checking
 * GATE_GOOGLE_PUBSUB_ALERTS so unauthenticated callers always receive 401/403/503.
 *
 * When the gate is off (after auth succeeds), returns 200 { ok: true, skipped: 'gate_off' }
 * to prevent Pub/Sub exponential retry storms if a subscription already points here.
 * When live, awaits bounded sync completion before acknowledging 200; returns
 * retryable 429 (with Retry-After) during burst cooldown and 500 on sync
 * failure/incomplete/timeout so Pub/Sub durably retries delivery.
 */

const express = require('express');
const router = express.Router();
const logger = require('../services/logger');
const { isGooglePubsubAlertsLive } = require('../config/feature-gates');
const {
  verifyPubSubPushRequest,
  handlePubSubPush,
} = require('../services/google-pubsub-alerts');

router.post('/', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex');
  res.setHeader('Referrer-Policy', 'no-referrer');

  const auth = await verifyPubSubPushRequest(req);
  if (!auth.ok) {
    logger.warn(`[google-pubsub] Push auth rejected (${auth.reason})`);
    return res.status(auth.status).json({ ok: false, error: auth.reason });
  }

  if (!isGooglePubsubAlertsLive()) {
    return res.status(200).json({ ok: true, skipped: 'gate_off' });
  }

  const result = await handlePubSubPush(req.body);
  if (!result.ok) {
    if (result.retryAfterSec) {
      res.setHeader('Retry-After', String(result.retryAfterSec));
    }
    return res.status(result.status || 400).json({ ok: false, error: result.error });
  }

  return res.status(200).json(result);
});

function pubsubJsonErrorHandler(err, req, res, next) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex');
  res.setHeader('Referrer-Policy', 'no-referrer');

  if (err?.type === 'entity.too.large' || err?.status === 413) {
    return res.status(413).json({ ok: false, error: 'Payload too large' });
  }
  if (err?.type === 'entity.parse.failed' || (err instanceof SyntaxError && err?.status === 400)) {
    return res.status(400).json({ ok: false, error: 'Malformed JSON body' });
  }
  return next(err);
}

router.pubsubJsonErrorHandler = pubsubJsonErrorHandler;

module.exports = router;
