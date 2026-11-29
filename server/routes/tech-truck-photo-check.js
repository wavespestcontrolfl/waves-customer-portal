/**
 * Tech API for the automated payday 7-photo truck check (Monthly Scorecard v2, PR 4 of 8).
 *
 * Dark behind GATE_TECH_TRUCK_PHOTO_CHECK (strict 'true'; off = 404 { enabled: false }, zero vision calls).
 * Truck is resolved strictly from req.technicianId (never from request body).
 *
 *   GET  /api/tech/truck-photo-check/status
 *   POST /api/tech/truck-photo-check
 *   POST /api/tech/truck-photo-check/:checkId/retake
 *   POST /api/tech/truck-photo-check/:checkId/disagree
 */
const express = require('express');
const router = express.Router();
const { adminAuthenticate, requireTechOrAdmin } = require('../middleware/admin-auth');
const { techTruckPhotoCheckLive } = require('../config/feature-gates');
const truckPhotoCheck = require('../services/tech-truck-photo-check');

router.use(adminAuthenticate, requireTechOrAdmin);
router.use((_req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  if (!techTruckPhotoCheckLive()) {
    return res.status(404).json({ enabled: false, error: 'Automated truck photo check is not enabled.' });
  }
  return next();
});

function handleError(res, err, next) {
  if (err && err.statusCode) {
    return res.status(err.statusCode).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
  }
  return next(err);
}

router.get('/status', async (req, res, next) => {
  try {
    const status = await truckPhotoCheck.getTruckPhotoCheckStatus(req.technicianId);
    return res.json(status);
  } catch (err) {
    return handleError(res, err, next);
  }
});

router.post('/', async (req, res, next) => {
  try {
    const result = await truckPhotoCheck.submitPaydayTruckPhotos(req.technicianId, req.body || {});
    return res.status(201).json(result);
  } catch (err) {
    return handleError(res, err, next);
  }
});

router.post('/:checkId/retake', async (req, res, next) => {
  try {
    const result = await truckPhotoCheck.submitTruckPhotoRetake(req.technicianId, req.params.checkId, req.body || {});
    return res.json(result);
  } catch (err) {
    return handleError(res, err, next);
  }
});

router.post('/:checkId/disagree', async (req, res, next) => {
  try {
    const result = await truckPhotoCheck.disagreeWithTruckPhotoCheck(req.technicianId, req.params.checkId, req.body || {});
    return res.json(result);
  } catch (err) {
    return handleError(res, err, next);
  }
});

module.exports = router;
