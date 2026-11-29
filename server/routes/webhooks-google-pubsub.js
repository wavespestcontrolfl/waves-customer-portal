/**
 * Google Cloud Pub/Sub Push Webhook
 *
 * Mounted at POST /api/webhooks/google-pubsub (after express.json() in index.js).
 * Always verifies the push verification token FIRST (fail-closed) before checking
 * GATE_GOOGLE_PUBSUB_ALERTS so unauthenticated callers always receive 401/403/503.
 * When the gate is off, returns 200 { ok: true, skipped: 'gate_off' } to avoid
 * Pub/Sub retry storms if a subscription already points here while dark.
 */

const express = require('express');
const router = express.Router();
const logger = require('../services/logger');
const { isGooglePubsubAlertsLive } = require('../config/feature-gates');
const {
  verifyPubSubPushRequest,
  handlePubSubPush,
} = require('../services/google-pubsub-alerts');

router.post('/', (req, res) => {
  const auth = verifyPubSubPushRequest(req);
  if (!auth.ok) {
    logger.warn(`[google-pubsub] Push auth rejected (${auth.reason})`);
    return res.status(auth.status).json({ ok: false, error: auth.reason });
  }

  if (!isGooglePubsubAlertsLive()) {
    return res.status(200).json({ ok: true, skipped: 'gate_off' });
  }

  const result = handlePubSubPush(req.body);
  if (!result.ok) {
    return res.status(result.status || 400).json({ ok: false, error: result.error });
  }

  return res.status(200).json(result);
});

module.exports = router;
