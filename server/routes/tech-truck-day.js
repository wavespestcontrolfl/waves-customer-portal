/**
 * GET /api/tech/truck-day: what each truck is short of for today (services/truck-day.js).
 *
 * The office reads every truck. A technician reads only their own: the truck
 * and visits come from the login, never from the request.
 */
const express = require('express');
const router = express.Router();
const { adminAuthenticate, requireTechOrAdmin } = require('../middleware/admin-auth');
const { truckDay } = require('../services/truck-day');

router.use(adminAuthenticate, requireTechOrAdmin);

router.get('/', async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    if (req.techRole !== 'admin' && !req.technicianId) return res.status(403).json({ error: 'No technician on this login' });
    return res.json(await truckDay({ technicianId: req.techRole === 'admin' ? null : req.technicianId }));
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
