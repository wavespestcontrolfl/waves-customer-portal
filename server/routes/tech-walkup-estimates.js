/**
 * Scoped tech walk-up intake + full estimator router (`/api/tech/walkup-estimates`).
 * Leaves `routes/admin-estimates.js` (`requireAdmin`) untouched while reusing the
 * exact office preview, persistence, edit-source, and send handlers.
 */
const express = require('express');
const router = express.Router();
const db = require('../models/db');
const { adminAuthenticate, requireTechOrAdmin } = require('../middleware/admin-auth');
const featureGates = require('../config/feature-gates');
const { assertNoOperatorPriceAdjustments } = require('../services/pricing-engine/operator-price-adjustments');
const walkup = require('../services/tech-walkup-estimates');
const techDiscounts = require('../services/pricing-engine/tech-catalog-discount');
const clientEstimates = require('../services/tech-client-estimates');
const priceTerms = require('../services/tech-price-terms');

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function invokeEstimatorHandler(routePath, req, res, next) {
  const estimatorRouter = require('./property-lookup-v2');
  const layer = estimatorRouter.stack.find((l) => l.route?.path === routePath && l.route.methods.post);
  if (!layer) return next(new Error(`Missing estimator handler for ${routePath}`));
  return layer.route.stack[layer.route.stack.length - 1].handle(req, res, next);
}

const OFF = { enabled: false };
const off = (req, res) => (req.method === 'GET' && req.path === '/setup' ? res.json(OFF) : res.status(404).json(OFF));

router.use(adminAuthenticate, requireTechOrAdmin);

// Gate check + per-request active & can_create_estimates recheck from DB.
router.use(async (req, res, next) => {
  try {
    if (!featureGates.walkupTechEstimateLive()) return off(req, res);
    const tech = await db('technicians')
      .where({ id: req.technicianId })
      .first('id', 'name', 'role', 'active', 'can_create_estimates');
    if (!tech || tech.active !== true) return res.status(403).json({ error: 'Technician account is inactive.' });
    if (req.techRole !== 'admin' && tech.can_create_estimates !== true) return off(req, res);
    req.walkupTech = tech;
    return next();
  } catch (err) {
    return next(err);
  }
});

function safeError(err, req, label) {
  const safe = new Error(`[tech-walkup] ${label} failed for ${req.technicianId} (${String(err?.code || err?.name || 'error').slice(0, 40)})`);
  const frames = String(err?.stack || '').split('\n').filter((line) => /^\s+at /.test(line));
  safe.stack = [safe.message, ...frames].join('\n');
  return safe;
}

async function answer(req, res, next, label, work) {
  try {
    res.json(await work());
  } catch (err) {
    if (err instanceof walkup.WalkupError) {
      return res.status(err.status).json({ error: err.message, ...(err.code ? { code: err.code } : {}), ...err.extra });
    }
    if (err?.statusCode >= 400 && err?.statusCode < 500) {
      return res.status(err.statusCode).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
    }
    return next(safeError(err, req, label));
  }
}

router.get('/setup', (req, res) => {
  res.json({
    enabled: true,
    consentVersion: walkup.WALKUP_CONSENT_VERSION,
    consentText: walkup.WALKUP_CONSENT_TEXT,
    dailyLookupCap: walkup.dailyLookupCap(),
    maxSendsPerIntake: walkup.WALKUP_MAX_SENDS,
  });
});

// The technician's own estimates, for their Estimates page.
router.get('/mine', (req, res, next) => answer(req, res, next, 'mine', () => (
  require('../services/tech-own-estimates').listOwnEstimates(req.walkupTech.id, { handlesBilling: require('../services/tech-billing').techHandlesBilling(req) })
)));

router.get('/pricing-config/:key', (req, res, next) => answer(req, res, next, 'pricing-config', async () => {
  const key = String(req.params.key || '');
  if (!walkup.ALLOWLISTED_PRICING_CONFIG_KEYS.has(key)) {
    throw new walkup.WalkupError(404, 'Pricing config key not available.', 'CONFIG_KEY_NOT_ALLOWED');
  }
  const payload = await require('./admin-pricing-config').readPricingConfigPayload(key);
  if (!payload) throw new walkup.WalkupError(404, 'Config not found', 'CONFIG_NOT_FOUND');
  return payload;
}));

// The discounts this person may give, by name and amount. Empty while GATE_TECH_ESTIMATE_DISCOUNTS is off.
router.get('/discounts', (req, res, next) => answer(req, res, next, 'discounts', async () => (
  req.techRole === 'admin' || featureGates.techEstimateDiscountsLive() ? techDiscounts.listTechDiscounts(db) : []
)));

router.post('/intakes', (req, res, next) => answer(req, res, next, 'create-intake', () => (
  walkup.createWalkupIntake({ technician: req.walkupTech, body: req.body || {} })
)));

router.get('/intakes/:intakeId', (req, res, next) => answer(req, res, next, 'read-intake', async () => {
  const intake = await walkup.loadScopedIntake({
    intakeId: req.params.intakeId,
    technicianId: req.walkupTech.id,
    isAdmin: req.techRole === 'admin',
  });
  return {
    ...walkup.presentScopedIntake(intake),
    ...(intake.client_scope ? await clientEstimates.presentClientScope(intake, { technicianId: req.walkupTech.id, isAdmin: req.techRole === 'admin' }) : {}),
  };
}));

router.post('/intakes/:intakeId/property-lookup', async (req, res, next) => {
  try {
    const intake = await walkup.loadScopedIntake({
      intakeId: req.params.intakeId,
      technicianId: req.walkupTech.id,
      isAdmin: req.techRole === 'admin',
    });
    const address = intake.submitted_address;
    if (req.techRole !== 'admin') {
      req._onBeforeLiveLookup = () => walkup.consumeDailyPropertyLookupSlot({ technicianId: req.walkupTech.id });
    }
    req.body = { ...req.body, address };
    // Never a customer the request names: only the one this visit was tied to.
    if (req.body.savedSizes === true && featureGates.estimateSavedSizesLive()) req._savedSizesCustomerId = (await walkup.resolveIntakeCustomerBinding(intake)).effectiveCustomerId;
    return invokeEstimatorHandler('/property-lookup', req, res, next);
  } catch (err) {
    if (err instanceof walkup.WalkupError) {
      return res.status(err.status).json({ error: err.message, ...(err.code ? { code: err.code } : {}), ...err.extra });
    }
    return next(safeError(err, req, 'property-lookup'));
  }
});

router.post('/intakes/:intakeId/turf-preview', async (req, res, next) => {
  try {
    await walkup.loadScopedIntake({
      intakeId: req.params.intakeId,
      technicianId: req.walkupTech.id,
      isAdmin: req.techRole === 'admin',
    });
    return invokeEstimatorHandler('/turf-preview', req, res, next);
  } catch (err) {
    if (err instanceof walkup.WalkupError) {
      return res.status(err.status).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
    }
    return next(safeError(err, req, 'turf-preview'));
  }
});

// A client's saved estimate previews as its save will price it: on its own row, in its group, and on the move it was made for.
function savedEstimateLinks(estimate) {
  if (!estimate) return {};
  return { reviseEstimateId: estimate.id, estimateGroupId: estimate.estimate_group_id || undefined, ...(clientEstimates.dataOf(estimate).move ? { moveEstimateId: estimate.id } : {}) };
}

// The technician's own route decides what they may change here, so the office's handler only prices it.
function answerAsTechnician(req, res, intake, terms) {
  req._operatorAdjustmentsAllowed = terms;
  req._technicianPriceTerms = terms;
  const origJson = res.json.bind(res);
  res.json = (payload) => {
    if (terms) return origJson(clientEstimates.resultForTechnician(payload, { savedReasons: priceTerms.savedReasons(intake.estimate) }));
    const { stripInternalMarginFieldsDeep } = require('./estimate-public');
    return origJson(clientEstimates.forTechnician(stripInternalMarginFieldsDeep(payload)));
  };
}

function scopeCalculateEstimateBody(intake, rawBody = {}, { isAdmin = false, effectiveCustomerId = undefined, serverOptions = {} } = {}) {
  const raw = isPlainObject(rawBody) ? rawBody : {};
  if (!isAdmin) assertNoOperatorPriceAdjustments(raw);

  const rawOptions = isPlainObject(raw.options) ? raw.options : {};
  const customerIdForEngine = effectiveCustomerId !== undefined ? effectiveCustomerId : (intake.customer_id || undefined);
  return {
    ...raw,
    options: {
      ...rawOptions,
      address: intake.submitted_address,
      existingCustomerId: customerIdForEngine || undefined,
      propertyId: intake.property_id || null,
      moveId: undefined,
      moveEstimateId: undefined,
      groupWithEstimateId: undefined,
      estimateGroupId: undefined,
      reviseEstimateId: undefined,
      catalogDiscountKey: undefined,
      ...serverOptions,
    },
    lead: undefined,
    ...(isAdmin ? {} : { operatorSetupFeeWaiver: undefined, operatorFirstVisitDiscount: undefined, operatorTermiteTerms: undefined }),
  };
}

// What the office's handler prices: the technician's own terms on a client's estimate, else a discount from the list.
async function previewBody(req, intake, terms) {
  const { effectiveCustomerId } = await walkup.resolveIntakeCustomerBinding(intake);
  if (terms) {
    const body = await priceTerms.previewRequest({ database: db, body: req.body, saved: clientEstimates.dataOf(intake.estimate) });
    // Its prices are settled above, so nothing more is taken off it.
    return scopeCalculateEstimateBody(intake, body, { isAdmin: true, effectiveCustomerId, serverOptions: savedEstimateLinks(intake.estimate) });
  }
  const isAdmin = req.techRole === 'admin';
  const catalogDiscount = await techDiscounts.resolveCatalogDiscount(db, req.body?.options?.catalogDiscountKey, { byTechnician: !isAdmin });
  // The server's own object from the Discounts list. The engine refuses any other for a technician.
  return scopeCalculateEstimateBody(intake, req.body, { isAdmin, effectiveCustomerId, serverOptions: catalogDiscount ? { manualDiscount: catalogDiscount } : {} });
}

router.post('/intakes/:intakeId/calculate-estimate', async (req, res, next) => {
  try {
    const intake = await walkup.loadScopedIntake({
      intakeId: req.params.intakeId,
      technicianId: req.walkupTech.id,
      isAdmin: req.techRole === 'admin',
    });
    req._intakeEstimateId = intake.estimate_id; // the server's own link: a revision previews on the saved bait length
    const terms = Boolean(intake.client_scope) && req.techRole !== 'admin';
    req.body = await previewBody(req, intake, terms);
    if (req.techRole !== 'admin') answerAsTechnician(req, res, intake, terms);
    return invokeEstimatorHandler('/calculate-estimate', req, res, next);
  } catch (err) {
    if (err instanceof walkup.WalkupError || (err?.statusCode >= 400 && err?.statusCode < 500)) {
      const status = err.status || err.statusCode;
      return res.status(status).json({ error: err.message, ...(err.code ? { code: err.code } : {}), ...(err.extra || {}) });
    }
    return next(safeError(err, req, 'calculate-estimate'));
  }
});

router.post('/intakes/:intakeId/estimates', (req, res, next) => answer(req, res, next, 'create-estimate', () => (
  walkup.saveWalkupEstimate({
    intakeId: req.params.intakeId,
    technician: req.walkupTech,
    isAdmin: req.techRole === 'admin',
    body: req.body || {},
  })
)));

router.put('/intakes/:intakeId/estimates/:estimateId', (req, res, next) => answer(req, res, next, 'revise-estimate', () => (
  walkup.saveWalkupEstimate({
    intakeId: req.params.intakeId,
    estimateId: req.params.estimateId,
    technician: req.walkupTech,
    isAdmin: req.techRole === 'admin',
    body: req.body || {},
  })
)));

router.get('/intakes/:intakeId/estimates/:estimateId/edit-source', (req, res, next) => answer(req, res, next, 'edit-source', () => (
  walkup.loadScopedEditSource({
    intakeId: req.params.intakeId,
    estimateId: req.params.estimateId,
    technician: req.walkupTech,
    isAdmin: req.techRole === 'admin',
  })
)));

router.post('/intakes/:intakeId/send', (req, res, next) => answer(req, res, next, 'send-estimate', () => (
  walkup.sendWalkupEstimate({
    intakeId: req.params.intakeId,
    technician: req.walkupTech,
    isAdmin: req.techRole === 'admin',
    channel: String(req.body?.channel || req.body?.sendMethod || 'sms').toLowerCase(),
    body: req.body || {},
  })
)));

router.scopeCalculateEstimateBody = scopeCalculateEstimateBody;
module.exports = router;
