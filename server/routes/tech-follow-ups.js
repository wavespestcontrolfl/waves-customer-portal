/**
 * GET /api/tech/follow-ups: what the signed-in technician still has to settle on their own visits
 * (services/technician-follow-ups.js). The technician comes from the login, never from the request.
 */
const express = require('express');
const router = express.Router();
const { adminAuthenticate, requireTechOrAdmin } = require('../middleware/admin-auth');
const { technicianFollowUps } = require('../services/technician-follow-ups');

router.use(adminAuthenticate, requireTechOrAdmin);

router.get('/', async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    if (!req.technicianId) return res.status(403).json({ error: 'No technician on this login' });
    return res.json(await technicianFollowUps(req.technicianId));
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
