/**
 * /api/tech/snap-id — Waves Vision "Snap-to-ID" Button (Pest / Weed / Label / Gate Code).
 *
 * Behind GATE_TECH_SNAP_ID (strict opt-in, ships dark).
 * Stateless: validates JPEG/PNG/WebP photo bytes, calls server/services/tech-snap-id.js,
 * and returns deterministic Waves protocol data from protocols.json. Never stores photos,
 * never reads/writes customer records, and never sends customer messages.
 */
const express = require('express');
const router = express.Router();
const { adminAuthenticate, requireTechOrAdmin } = require('../middleware/admin-auth');
const featureGates = require('../config/feature-gates');
const logger = require('../services/logger');
const { SNAP_ID_MODE_LIST, analyzeSnapId } = require('../services/tech-snap-id');

const RATE_LIMIT_MAX = 20;
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;
const MAX_TRACKED_USERS = 500;

const userRequestWindows = new Map();

function pruneUserWindows(now) {
  const cutoff = now - RATE_LIMIT_WINDOW_MS;
  for (const [key, stamps] of userRequestWindows.entries()) {
    const active = stamps.filter((ts) => ts > cutoff);
    if (active.length === 0) userRequestWindows.delete(key);
    else userRequestWindows.set(key, active);
  }
  while (userRequestWindows.size >= MAX_TRACKED_USERS) {
    const oldestKey = userRequestWindows.keys().next().value;
    if (oldestKey === undefined) break;
    userRequestWindows.delete(oldestKey);
  }
}

function consumeRateLimitSlot(userId, now = Date.now()) {
  const key = String(userId || 'unknown');
  const cutoff = now - RATE_LIMIT_WINDOW_MS;
  const existing = userRequestWindows.get(key) || [];
  const active = existing.filter((ts) => ts > cutoff);

  if (active.length >= RATE_LIMIT_MAX) {
    const retryAfterSec = Math.max(1, Math.ceil((active[0] + RATE_LIMIT_WINDOW_MS - now) / 1000));
    userRequestWindows.set(key, active);
    return { allowed: false, retryAfterSec };
  }

  if (!userRequestWindows.has(key) && userRequestWindows.size >= MAX_TRACKED_USERS) {
    pruneUserWindows(now);
  }
  active.push(now);
  userRequestWindows.set(key, active);
  return { allowed: true, remaining: RATE_LIMIT_MAX - active.length };
}

function resetRateLimiter() {
  userRequestWindows.clear();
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
  });
});

// POST /api/tech/snap-id/analyze
router.post('/analyze', async (req, res) => {
  if (!featureGates.techSnapIdLive()) {
    return res.status(404).json({ error: 'Not found' });
  }

  const userId = req.technicianId || req.technician?.id || 'unknown';
  const limit = consumeRateLimitSlot(userId);
  if (!limit.allowed) {
    res.set('Retry-After', String(limit.retryAfterSec));
    return res.status(429).json({
      error: 'Hourly Snap-to-ID limit reached (20/hour). Check the protocol card or try again later.',
    });
  }

  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const outcome = await analyzeSnapId({
      image: body.image,
      mode: body.mode,
      note: body.note,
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

router._resetRateLimiter = resetRateLimiter;

module.exports = router;
