/**
 * /api/tech/mix-plan — Stateless morning route mix plan, pure field calculators
 * (partial top-off, lawn spreader, palm canopy, bed granular, soil drench), and
 * offline-cacheable active chemical SDS & First Aid index.
 *
 * Read-only / stateless: zero database writes, zero paid API calls.
 * Route scope: always pinned to req.technicianId (even for admin logins).
 */
const express = require('express');
const router = express.Router();
const db = require('../models/db');
const logger = require('../services/logger');
const { adminAuthenticate, requireTechOrAdmin } = require('../middleware/admin-auth');
const mixPlan = require('../services/tech-mix-plan');

router.use(adminAuthenticate, requireTechOrAdmin);

function sendSanitizedError(res, next, err, label) {
  if (err && err.statusCode === 400) {
    return res.status(400).json({ error: err.message });
  }
  const code = String((err && (err.code || err.name)) || 'error');
  logger.error(`[tech-mix-plan] ${label} failed (${code})`);
  const safe = new Error(`Tech mix plan ${label} failed`);
  safe.isOperational = true;
  safe.statusCode = 500;
  safe.code = code;
  return next(safe);
}

// GET /api/tech/mix-plan?date=YYYY-MM-DD&productIds=a,b
router.get('/', async (req, res, next) => {
  try {
    const rawIds = Array.isArray(req.query.productIds)
      ? req.query.productIds.join(',')
      : String(req.query.productIds || '');
    const productIds = rawIds.split(',').map((v) => v.trim()).filter(Boolean);
    const rigId = typeof req.query.rigId === 'string' ? req.query.rigId.trim() || null : null;
    const data = await mixPlan.buildRouteMixPlan(db, {
      technicianId: req.technicianId,
      date: req.query.date || null,
      productIds,
      rigId,
    });
    return res.json(data);
  } catch (err) {
    return sendSanitizedError(res, next, err, 'route-plan');
  }
});

// GET /api/tech/mix-plan/sds-index
router.get('/sds-index', async (_req, res, next) => {
  try {
    return res.json(await mixPlan.buildSdsIndex(db));
  } catch (err) {
    return sendSanitizedError(res, next, err, 'sds-index');
  }
});

// POST /api/tech/mix-plan/calculate
router.post('/calculate', (req, res) => {
  const { kind, ...params } = req.body || {};
  const handlers = {
    top_off: mixPlan.calculatePartialTopOff,
    spreader: mixPlan.calculateLawnSpreader,
    palm_canopy: mixPlan.calculatePalmCanopy,
    bed_granular: mixPlan.calculateBedGranular,
    soil_drench: mixPlan.calculateSoilDrench,
    sprayer_check: (p) => mixPlan.checkSprayerCompatibility(p.rigId, p.products),
  };
  const key = typeof kind === 'string' ? kind.trim() : '';
  const fn = Object.hasOwn(handlers, key) ? handlers[key] : null;
  if (!fn) {
    return res.status(400).json({ error: 'Unknown calculator kind' });
  }
  const result = fn(params);
  if (result.error) return res.status(400).json(result);
  return res.json({ kind: key, result });
});

module.exports = router;
