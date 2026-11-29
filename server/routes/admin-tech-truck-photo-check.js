/**
 * Admin API for reviewing flagged payday truck photo checks (Monthly Scorecard v2, PR 4 of 8).
 *
 * Admin-only (requireAdmin), NOT gated so the owner can always review reused photos
 * or technician "I disagree" appeals. Routine passes never appear in this queue.
 *
 *   GET  /api/admin/tech-truck-photo-checks/queue
 *   POST /api/admin/tech-truck-photo-checks/:checkId/resolve
 */
const express = require('express');
const router = express.Router();
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const truckPhotoCheck = require('../services/tech-truck-photo-check');

router.use(adminAuthenticate, requireAdmin);
router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

function handleError(res, err, next) {
  if (err && err.statusCode) {
    return res.status(err.statusCode).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
  }
  return next(err);
}

router.get('/queue', async (_req, res, next) => {
  try {
    const items = await truckPhotoCheck.listTruckPhotoReviewQueue();
    return res.json({ items });
  } catch (err) {
    return handleError(res, err, next);
  }
});

router.post('/:checkId/resolve', async (req, res, next) => {
  try {
    const result = await truckPhotoCheck.resolveTruckPhotoReview(
      req.params.checkId,
      req.body || {},
      { actorId: req.technicianId || null },
    );
    return res.json(result);
  } catch (err) {
    return handleError(res, err, next);
  }
});

module.exports = router;
