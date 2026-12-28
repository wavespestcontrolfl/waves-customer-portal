/**
 * /api/tech/snap-id — Waves Vision "Snap-to-ID" Button (Pest / Weed / Label / Gate Code).
 *
 * Behind GATE_TECH_SNAP_ID (strict opt-in, ships dark).
 * /analyze is stateless: it validates JPEG/PNG/WebP photo bytes, returns deterministic Waves
 * protocol data from protocols.json, never stores photos and never reads or writes customer records.
 * /read (Diagnose from the approved library) reads the stop's grass and product history and keeps its photos
 * for staff, a year or as long as its visit (services/diagnose-reads.js). Neither sends a customer message.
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
const { usesFor } = require('../services/diagnose-answers');
const { checkLabel, readDiagnosis } = require('../services/diagnose-read');
const { noteRead, saveRead, visitPhoto } = require('../services/diagnose-reads');
const { diagnoseVisit } = require('../services/diagnose-visit');
const { technicianServicesCustomer } = require('../services/technician-visit-scope');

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

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const short = (value) => (typeof value === 'string' ? value.slice(0, 60) : '');
// The owner's login only until its reads are proven on real photos (owner 2026-12-27: his phone first).
const ownerFirst = (req, res, next) => (ibFullAccess(req) ? next() : res.status(404).json({ error: 'Not found' }));
const answer = (what, run) => async (req, res) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const { status, ...body } = await run(req);
    return res.status(status).json(body);
  } catch (err) {
    logger.error(`[tech-snap-id] ${what} failed (${safeErrorCode(err)})`);
    return res.status(500).json({ error: 'That did not work. Try again.' });
  }
};

// POST /api/tech/snap-id/read: what the photos could be, each with the approved answer for this stop. It counts as one read.
// `label`: the words of a label already read, to check for another job with no photo read.
router.post('/read', requireSnapIdGate, ownerFirst, snapIdLimiter, answer('read', async (req) => {
  const { images, line, grassType, visitId, labelJob, label } = req.body || {};
  if (visitId && !UUID_RE.test(visitId)) return { status: 400, error: 'Invalid visit' };
  const readAt = new Date().toISOString(); // an order changed after this shows as changed
  const visit = visitId ? await diagnoseVisit(req, visitId) : null;
  if (visitId && !visit) return { status: 404, error: 'That visit was not found.' };
  const viewer = { isAdmin: req.techRole === 'admin', actorId: req.technicianId };
  const ask = { line: short(line), grassType: short(grassType), labelJob: labelJob && { line: short(labelJob.line), grassType: short(labelJob.grassType) }, visit };
  const outcome = label ? checkLabel({ ...ask, label }) : await readDiagnosis({ ...ask, images, viewer });
  if (!outcome.ok) return { status: outcome.status, error: outcome.error };
  const { photos, result, line: readAs } = outcome;
  // A label or a gate code is only read, never kept.
  const id = result.text ? null : await saveRead({ technicianId: req.technicianId, visitId: visit?.id || null, line: readAs, photos, result });
  return { status: 200, id, readAt, result };
}));

// GET /api/tech/snap-id/visit/:id/uses?slugs=: what Use would put down on the stop as it is now, so a finish screen drops a pick its answer
// no longer gives. No photo is read.
router.get('/visit/:id/uses', requireSnapIdGate, ownerFirst, answer('uses', async (req) => {
  if (!UUID_RE.test(req.params.id)) return { status: 400, error: 'Invalid visit' };
  const visit = await diagnoseVisit(req, req.params.id);
  if (!visit) return { status: 404, error: 'That visit was not found.' };
  const slugs = String(req.query.slugs || '').split(',').filter(Boolean).slice(0, 20);
  return { status: 200, uses: await usesFor(slugs, { ...visit, viewer: { isAdmin: req.techRole === 'admin', actorId: req.technicianId } }) };
}));

// PATCH /api/tech/snap-id/read/:id: what the person tapped on their own read, and the answers they put on the visit.
router.patch('/read/:id', requireSnapIdGate, ownerFirst, answer('note', async (req) => {
  const { tapped, seconds, used, ownerSlug } = req.body || {};
  if (!UUID_RE.test(req.params.id)) return { status: 400, error: 'Invalid id' };
  const saved = await noteRead({ id: req.params.id, technicianId: req.technicianId, tapped, seconds, used, ownerSlug: req.techRole === 'admin' && ownerSlug });
  return saved ? { status: 200, ok: true } : { status: 404, error: 'Not found' };
}));

// GET /api/tech/snap-id/read/:id/photo/:index: one photo kept with a visit, for staff who may open that customer. It shows on past visits,
// so it stays there with GATE_TECH_SNAP_ID off. Nothing here is paid for.
router.get('/read/:id/photo/:index', async (req, res) => {
  const { id, index } = req.params;
  const none = () => res.status(404).json({ error: 'Photo not found' });
  try {
    const photo = UUID_RE.test(id) && /^\d$/.test(index) ? await visitPhoto(id, Number(index)) : null;
    if (!photo || !(await technicianServicesCustomer(req, photo.customerId))) return none();
    const { buffer, contentType } = await photo.load();
    res.set({ 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff' });
    return res.type(contentType || 'image/jpeg').send(buffer);
  } catch (err) {
    logger.error(`[tech-snap-id] photo failed (${safeErrorCode(err)})`);
    return res.status(500).json({ error: 'That did not work. Try again.' });
  }
});

router._resetRateLimiter = () => snapIdStore.resetAll();

module.exports = router;
