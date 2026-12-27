/**
 * /api/tech/snap-id — Waves Vision "Snap-to-ID" Button (Pest / Weed / Label / Gate Code).
 *
 * Behind GATE_TECH_SNAP_ID (strict opt-in, ships dark).
 * Stateless: validates JPEG/PNG/WebP photo bytes, calls server/services/tech-snap-id.js,
 * and returns deterministic Waves protocol data from protocols.json. Never stores photos,
 * never reads/writes customer records, and never sends customer messages.
 */
const express = require('express');
const rateLimit = require('express-rate-limit');
const { MemoryStore } = rateLimit;
const router = express.Router();
const { adminAuthenticate, requireTechOrAdmin } = require('../middleware/admin-auth');
const { rateLimitKey } = require('../middleware/rate-limit-key');
const featureGates = require('../config/feature-gates');
const logger = require('../services/logger');
const { ibFullAccess } = require('../services/intelligence-bar/ib-access');
const { SNAP_ID_MODE_LIST, analyzeSnapId } = require('../services/tech-snap-id');
const { diagnosePhotos } = require('../services/tech-diagnose');
const { lawnSeenProducts } = require('../services/lawn-seen-products');

// Shared express-rate-limit + rateLimitKey identity bucket (matches
// server/services/dictation-upload.js) so a stuck client cannot bill unbounded
// vision calls. 20 photos/hour per staff identity.
const RATE_LIMIT_MAX = 20;
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;
const snapIdStore = new MemoryStore();
const snapIdLimiter = rateLimit({
  windowMs: RATE_LIMIT_WINDOW_MS,
  max: RATE_LIMIT_MAX,
  store: snapIdStore,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: rateLimitKey,
  message: {
    error: 'Hourly Snap-to-ID limit reached (20/hour). Check the protocol card or try again later.',
  },
});

function requireSnapIdGate(_req, res, next) {
  if (!featureGates.techSnapIdLive()) {
    return res.status(404).json({ error: 'Not found' });
  }
  return next();
}

function safeErrorCode(err) {
  const raw = (err && (err.code || err.name)) || 'error';
  return String(raw).replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 48) || 'error';
}

router.use(adminAuthenticate, requireTechOrAdmin);

// GET /api/tech/snap-id
router.get('/', (req, res) => {
  const enabled = Boolean(featureGates.techSnapIdLive());
  return res.json({
    enabled,
    modes: SNAP_ID_MODE_LIST,
    canSaveExample: ibFullAccess(req),
    // Diagnose in place of Identify: the owner's login only until its reads are proven on real photos (owner 2026-12-26).
    diagnose: ibFullAccess(req),
  });
});

// POST /api/tech/snap-id/analyze
router.post('/analyze', requireSnapIdGate, snapIdLimiter, async (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const outcome = await analyzeSnapId({
      image: body.image,
      mode: body.mode,
      note: body.note,
      serviceType: typeof body.serviceType === 'string' ? body.serviceType.slice(0, 60) : '',
      grassType: typeof body.grassType === 'string' ? body.grassType.slice(0, 60) : '',
    });
    if (!outcome.ok) {
      return res.status(outcome.status || 503).json({ error: outcome.error });
    }
    return res.json({
      ok: true,
      result: outcome.result,
      meta: outcome.meta,
    });
  } catch (err) {
    logger.error(`[tech-snap-id] analyze failed (${safeErrorCode(err)})`);
    return res.status(500).json({
      error: 'Could not analyze that photo right now. Try again or text Adam.',
    });
  }
});

// POST /api/tech/snap-id/diagnose: one to five photos of one problem, read together. It counts as one read.
router.post('/diagnose', requireSnapIdGate, snapIdLimiter, async (req, res) => {
  try {
    const { images, line, grassType } = req.body || {};
    const outcome = await diagnosePhotos({ images, line: typeof line === 'string' ? line : '', grassType: typeof grassType === 'string' ? grassType.slice(0, 60) : '' });
    if (!outcome.ok) return res.status(outcome.status).json({ error: outcome.error });
    return res.json({ ok: true, result: outcome.result, meta: outcome.meta });
  } catch (err) {
    logger.error(`[tech-snap-id] diagnose failed (${safeErrorCode(err)})`);
    return res.status(500).json({ error: 'Could not read the photos. Try again.' });
  }
});

// GET /api/tech/snap-id/lawn-products?grass=: what this month's lawn program uses for what is seen, for Diagnose with no visit.
router.get('/lawn-products', requireSnapIdGate, async (req, res) => {
  try {
    const answer = await lawnSeenProducts(typeof req.query.grass === 'string' ? req.query.grass : undefined);
    return answer ? res.json(answer) : res.status(404).json({ error: 'No lawn program for that grass.' });
  } catch (err) {
    logger.error(`[tech-snap-id] lawn products failed (${safeErrorCode(err)})`);
    return res.status(500).json({ error: 'Could not load the products. Try again.' });
  }
});

router._resetRateLimiter = () => snapIdStore.resetAll();

module.exports = router;
