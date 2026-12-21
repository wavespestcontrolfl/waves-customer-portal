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
const { calculateProductMix } = require('../services/product-use-rates');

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

const PURE_CALCULATORS = {
  top_off: mixPlan.calculatePartialTopOff,
  spreader: mixPlan.calculateLawnSpreader,
  palm_canopy: mixPlan.calculatePalmCanopy,
  bed_granular: mixPlan.calculateBedGranular,
  soil_drench: mixPlan.calculateSoilDrench,
  sprayer_check: (p) => mixPlan.checkSprayerCompatibility(p.rigId, p.products),
};

async function resolveCatalogProduct(params, req) {
  if (!params.productId && !params.productName) return null;
  const q = db('products_catalog').where({ active: true });
  const row = await (params.productId
    ? q.where({ id: params.productId }).first()
    : q.whereRaw('LOWER(name) = LOWER(?)', [String(params.productName).trim()]).first());
  const isAdmin = String(req?.techRole || '').toLowerCase() === 'admin';
  if (row?.tech_selectable === false && !isAdmin) return null;
  return row;
}

// POST /api/tech/mix-plan/calculate
router.post('/calculate', async (req, res, next) => {
  try {
    const { kind, ...params } = req.body || {};
    const key = typeof kind === 'string' ? kind.trim() : '';
    if (key === 'product_mix') {
      if (!params.productId && !params.productName) {
        return res.status(400).json({ error: 'Provide productId or productName' });
      }
      const product = await resolveCatalogProduct(params, req);
      if (!product) {
        return res.status(404).json({ error: 'Product not found in active catalog' });
      }
      const { product: _ignored, ...calcParams } = params;
      const result = calculateProductMix({ ...calcParams, product });
      return result.error ? res.status(400).json(result) : res.json({ kind: key, result });
    }
    const fn = Object.hasOwn(PURE_CALCULATORS, key) ? PURE_CALCULATORS[key] : null;
    if (!fn) return res.status(400).json({ error: 'Unknown calculator kind' });
    const result = fn(params);
    return result.error ? res.status(400).json(result) : res.json({ kind: key, result });
  } catch (err) {
    return sendSanitizedError(res, next, err, 'calculate');
  }
});

module.exports = router;
