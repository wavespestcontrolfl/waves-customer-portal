/**
 * Wave 1 Field AI routes (/api/admin/field-ai):
 * - GET  /unconfirmed-grass-lawns       (admin only)
 * - POST /confirm-grass/:customerId     (admin only)
 * - GET  /scoreboard                    (admin only)
 * - GET  /flag-photo/:flagId            (admin only; read-only signed S3 photo for historical flags)
 */
const express = require('express');
const router = express.Router();
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const {
  resolveFlagPhotoViewUrl, listUnconfirmedGrassLawns, confirmLawnGrassType, getWeeklyScoreboard,
} = require('../services/field-ai-wave1');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.use(adminAuthenticate);

router.get('/unconfirmed-grass-lawns', requireAdmin, async (_req, res, next) => {
  try { return res.json(await listUnconfirmedGrassLawns()); } catch (err) { return next(err); }
});

router.post('/confirm-grass/:customerId', requireAdmin, async (req, res, next) => {
  try {
    const customerId = String(req.params.customerId || '').trim();
    if (!UUID_RE.test(customerId)) return res.status(400).json({ error: 'Invalid customerId' });
    const body = req.body || {};
    const grassType = String(body.grassType || '').trim().toLowerCase();
    const hasConfirmedAsOf = Object.hasOwn(body, 'confirmedAsOf') || Object.hasOwn(body, 'confirmed_as_of');
    const confirmedAsOf = body.confirmedAsOf ?? body.confirmed_as_of ?? null;
    const saved = await confirmLawnGrassType({
      customerId, grassType, actorId: req.adminUser?.id || req.technicianId, confirmedAsOf, hasConfirmedAsOf,
    });
    return res.json({ ok: true, ...saved });
  } catch (err) {
    return err.statusCode ? res.status(err.statusCode).json({ error: err.message }) : next(err);
  }
});

router.get('/scoreboard', requireAdmin, async (req, res, next) => {
  try {
    const technicianId = UUID_RE.test(String(req.query.technicianId || '')) ? String(req.query.technicianId) : null;
    return res.json(await getWeeklyScoreboard({ asOfDate: req.query.date, technicianId }));
  } catch (err) { return next(err); }
});

router.get('/flag-photo/:flagId', requireAdmin, async (req, res, next) => {
  try {
    const flagId = String(req.params.flagId || '').trim();
    if (!UUID_RE.test(flagId)) return res.status(400).json({ error: 'Invalid flagId' });
    const photo = await resolveFlagPhotoViewUrl(flagId);
    if (!photo) return res.status(404).json({ error: 'Flag photo not found' });
    return res.json({ ok: true, ...photo });
  } catch (err) { return next(err); }
});

module.exports = router;
