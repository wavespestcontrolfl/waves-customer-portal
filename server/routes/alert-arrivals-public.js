/**
 * POST /api/alert-arrivals { token }: a customer's phone says that an alert showed up (docs/mobile/alert-receipts.md).
 *
 * It runs outside the app, so it carries no session: the token is the one that came inside the alert, signed for that
 * alert and that phone. Every answer is the same empty 204, whether the token was good or not.
 */
const router = require('express').Router();
const rateLimit = require('express-rate-limit');
const { unauthenticatedAuthLimitKey } = require('../middleware/rate-limit-key');
const { appBackupTextsLive } = require('../config/feature-gates');
const { recordArrival } = require('../services/messaging/app-backup-text');

// Switched off, it answers the same empty 204 however often it is asked.
const limiter = rateLimit({ windowMs: 60 * 1000, max: 60, skip: () => !appBackupTextsLive(), keyGenerator: unauthenticatedAuthLimitKey, standardHeaders: true, legacyHeaders: false });

router.post('/', limiter, async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    await recordArrival(typeof req.body?.token === 'string' ? req.body.token : '');
    return res.status(204).end();
  } catch (err) { return next(err); }
});

module.exports = router;
