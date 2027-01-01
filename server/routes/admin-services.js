/**
 * Admin Service Routes — two concerns share this file today:
 *
 *   1. Service Library (catalog)     — :id is a service-catalog row
 *      GET  /               — list with filters
 *      GET  /charts          — the Dashboard tab
 *      GET  /dropdown        — lightweight for dropdowns
 *      GET  /packages        — WaveGuard packages
 *      GET  /:id             — single service detail
 *      POST /                — create
 *      PUT  /:id             — update
 *      DELETE /:id           — soft delete
 *      PUT  /packages/:id    — update package
 *
 *   2. Scheduled-service lifecycle   — :id is a scheduled_services.id
 *      POST /:id/cancel      — cancel a scheduled appointment
 *
 *   Sub-paths on :id/* don't collide with the bare :id library routes
 *   above (they use GET/PUT/DELETE), so the two concerns coexist. If
 *   the lifecycle section grows (Phase 2: reassign, reschedule, edit
 *   notes) consider splitting into admin-service-library.js + keeping
 *   lifecycle here.
 */
const express = require('express');
const router = express.Router();
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const db = require('../models/db');
const serviceLibrary = require('../services/service-library');
const { homeServiceMinutes } = require('../services/scheduling/home-minutes');
const { closeoutRulesInForce, shouldInferRequirements } = require('../services/service-closeout-requirements');
const trackTransitions = require('../services/track-transitions');
const { sendCharts } = require('../services/chart-window');
const { ipFromReq, uaFromReq } = require('../services/audit-log');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.use(adminAuthenticate, requireAdmin);

// The Service Library shows the close-out rules a visit is held to now: a guessed row's
// stored boxes can lag the guess (owner 2026-12-21).
function withCloseoutInForce(service) {
  return service && { ...service, closeout_in_force: { ...closeoutRulesInForce(service), guessed: shouldInferRequirements(service) } };
}

function auditFromReq(req) {
  return {
    actorId: req.technicianId || req.technician?.id || null,
    ipAddress: ipFromReq(req),
    userAgent: uaFromReq(req),
  };
}

// GET /charts — the Dashboard tab
router.get('/charts', sendCharts('6m', (period) => require('../services/service-charts').serviceCharts(period)));

// GET / — paginated list with filters
router.get('/', async (req, res, next) => {
  try {
    const { category, billing_type, is_active, is_archived, include_archived, sellable, sellable_customer_id: sellableCustomerId, search, picker, limit, offset } = req.query;
    const result = await serviceLibrary.getServices({
      category,
      billingType: billing_type,
      isActive: is_active,
      isArchived: is_archived,
      includeArchived: include_archived,
      sellable,
      sellableCustomerId,
      search,
      picker,
      limit: limit ? parseInt(limit) : undefined,
      offset: offset ? parseInt(offset) : undefined,
    });
    res.json({ ...result, services: result.services.map(withCloseoutInForce) });
  } catch (err) { next(err); }
});

// GET /dropdown — lightweight for selects / dropdowns
router.get('/dropdown', async (req, res, next) => {
  try {
    const { sellable, sellable_customer_id: sellableCustomerId } = req.query;
    const rows = await serviceLibrary.getDropdown({ sellable, sellableCustomerId });
    res.json(rows);
  } catch (err) { next(err); }
});

// GET /packages — WaveGuard packages with items
router.get('/packages', async (req, res, next) => {
  try {
    const packages = await serviceLibrary.getPackages();
    res.json(packages);
  } catch (err) { next(err); }
});

// GET /minutes?ids=&customerId=&propertyId= — how long each runs at that home, by id
router.get('/minutes', async (req, res, next) => {
  try {
    const { customerId, propertyId } = req.query;
    const ids = [...new Set(String(req.query.ids || '').split(','))];
    if (ids.length > 50 || [...ids, customerId, propertyId].some((id) => id !== undefined && !UUID_RE.test(String(id)))) return res.status(400).json({ error: 'ids, customerId and propertyId must be valid UUIDs' });
    const services = await db('services').whereIn('id', ids);
    const minutes = await homeServiceMinutes(db, services, { customerId, propertyId });
    res.json({ minutes: Object.fromEntries(services.map(({ id }, i) => [id, minutes[i]])) });
  } catch (err) { next(err); }
});

// GET /:id — single service with addons
router.get('/:id', async (req, res, next) => {
  try {
    const service = await serviceLibrary.getServiceById(req.params.id);
    if (!service) return res.status(404).json({ error: 'Service not found' });
    res.json(withCloseoutInForce(service));
  } catch (err) { next(err); }
});

// POST / — create service
router.post('/', async (req, res, next) => {
  try {
    const service = await serviceLibrary.createService(req.body, { audit: auditFromReq(req) });
    res.status(201).json(withCloseoutInForce(service));
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Service key already exists' });
    if (err.status === 400) return res.status(400).json({ error: err.message });
    if (err.status === 409) return res.status(409).json({ error: err.message, references: err.references });
    res.status(500).json({ error: err.message || 'Failed to create service' });
  }
});

// PUT /packages/:id — update package (must be before /:id to avoid being shadowed)
router.put('/packages/:id', async (req, res, next) => {
  try {
    const pkg = await serviceLibrary.updatePackage(req.params.id, req.body, {
      audit: auditFromReq(req),
    });
    if (!pkg) return res.status(404).json({ error: 'Package not found' });
    res.json(pkg);
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ error: err.message });
    next(err);
  }
});

// PUT /:id — update service
router.put('/:id', async (req, res, next) => {
  try {
    const service = await serviceLibrary.updateService(req.params.id, req.body, { audit: auditFromReq(req) });
    if (!service) return res.status(404).json({ error: 'Service not found' });
    res.json(withCloseoutInForce(service));
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ error: err.message });
    if (err.status === 409) return res.status(409).json({ error: err.message, references: err.references, code: err.code });
    if (err.code === '23505') return res.status(409).json({ error: 'Service key already exists' });
    res.status(500).json({ error: err.message || 'Failed to update service' });
  }
});

// DELETE /:id — soft delete (deactivate + archive)
router.delete('/:id', async (req, res, next) => {
  try {
    const service = await serviceLibrary.deactivateService(req.params.id, { opened: req.body?.expected_updated_at, audit: auditFromReq(req) });
    if (!service) return res.status(404).json({ error: 'Service not found' });
    res.json({ success: true, service: withCloseoutInForce(service) });
  } catch (err) {
    if (err.status === 400 || err.status === 409) return res.status(err.status).json({ error: err.message, references: err.references, code: err.code });
    next(err);
  }
});

// =============================================================================
// Scheduled-service lifecycle
// =============================================================================

// POST /:id/cancel — cancel a scheduled appointment
// Body: { reason?: string }
// Flips track_state='cancelled', bumps token expiry 24h so customer can still
// see the cancelled state on /track/:token for a day. No customer SMS on v1.
router.post('/:id/cancel', async (req, res, next) => {
  try {
    const { reason } = req.body || {};

    const result = await trackTransitions.cancel(req.params.id, {
      reason: reason ? String(reason).slice(0, 500) : null,
      actorId: req.technicianId,
    });

    if (!result.ok) {
      const status = result.reason === 'not_found' ? 404 : 409;
      return res.status(status).json({ error: result.reason });
    }

    // Shared cancellation money seam (PR #3178 r17 P1): voids still-open
    // invoices for the cancelled visit and — in its finally — reverses or
    // defers any inspection credit, same as every other cancel surface.
    // This v1 route previously skipped both, leaving dunning chasing a
    // cancelled job and unearned credit spendable until the hourly sweep.
    // GATED on the cancel actually committing (Codex #3178 r29 P2): a
    // cancel that races a completion reconciles to ok:true with
    // state:'complete' — no cancellation happened, and running the seam
    // then would void the COMPLETED visit's open invoice and disturb its
    // credit. Best-effort: never fail the committed cancel.
    if (result.state === 'cancelled') {
      try {
        await require('../services/invoice').voidOpenInvoicesForCancelledService(req.params.id);
      } catch (seamErr) {
        require('../services/logger').error(`[admin-services] cancel void/reversal seam failed for ${req.params.id}: ${seamErr.message}`);
      }
      // Counted-plan reseed (owner ruling 2026-09-24): a single-visit cancel
      // inside a 9-application plan adds one back at the end of the series.
      // Gated, failure-isolated, post-commit.
      await require('../services/recurring-series-cancel-reseed').runPostCancelSeriesReseed({
        db: require('../models/db'), serviceId: req.params.id, source: 'admin-services-v1-cancel',
      });
    }

    res.json({
      state: result.state,
      cancelledAt: result.cancelledAt,
      expiresAt: result.expiresAt || null,
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
