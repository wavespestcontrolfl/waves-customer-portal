/**
 * GET /api/tech/truck-day?date=: what each truck is short of for that day, else for the next route (services/truck-day.js).
 *
 * POST /api/tech/truck-day/gas: gas stations near a technician's route (one paid lookup, GATE_GAS_STATIONS).
 * POST /api/tech/truck-day/count: how much of a product is on a truck now (services/truck-stock.js).
 * POST /api/tech/truck-day/stops: adds gas or a SiteOne branch to a technician's day (services/truck-stops.js).
 *
 * The office reads every truck. A technician reads only their own: the truck
 * and visits come from the login, never from the request.
 */
const express = require('express');
const router = express.Router();
const { adminAuthenticate, requireTechOrAdmin } = require('../middleware/admin-auth');
const { truckDay } = require('../services/truck-day');
const { gasFor, addStop, canPlan } = require('../services/truck-stops');
const { recordTruckCount } = require('../services/truck-stock');
const { validDateOnly } = require('../utils/date-only');

router.use(adminAuthenticate, requireTechOrAdmin);

router.get('/', async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    if (req.techRole !== 'admin' && !req.technicianId) return res.status(403).json({ error: 'No technician on this login' });
    const { date } = req.query;
    if (date !== undefined && !validDateOnly(date)) return res.status(400).json({ error: 'Invalid date' });
    return res.json(await truckDay({ technicianId: req.techRole === 'admin' ? null : req.technicianId, day: date || null }));
  } catch (err) {
    return next(err);
  }
});

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// A technician acts on their own truck and day, whatever the request names; the office names one.
const forTechnician = (work) => async (req, res, next) => {
  try {
    const technicianId = req.techRole === 'admin' ? req.body?.technicianId : req.technicianId;
    if (!UUID.test(technicianId || '')) return res.status(req.techRole === 'admin' ? 400 : 403).json({ error: 'No technician' });
    return res.json(await work(technicianId, req));
  } catch (err) {
    if (err.isOperational) return res.status(err.status || 400).json({ error: err.message });
    return next(err);
  }
};

const planning = (work) => forTechnician(async (technicianId, req) => {
  const { date } = req.body;
  if (!validDateOnly(date) || !canPlan(date)) throw Object.assign(new Error('Invalid date'), { isOperational: true });
  return work({ technicianId, date }, req);
});

router.post('/count', forTechnician((technicianId, req) => {
  const { truckId, productId, quantity, unit } = req.body;
  if (!UUID.test(truckId || '')) throw Object.assign(new Error('No truck'), { isOperational: true });
  if (!UUID.test(productId || '')) throw Object.assign(new Error('No product'), { isOperational: true });
  return recordTruckCount({ technicianId, truckId, productId, quantity, unit, actor: { id: req.technicianId, role: req.techRole } });
}));
router.post('/gas', planning(async (day) => ({ stations: await gasFor(day) })));
router.post('/stops', planning((day, req) => addStop({
  ...day, stopKey: req.body.stopKey, station: req.body.station, actor: { id: req.technicianId, role: req.techRole, name: req.technician?.name || '' },
})));

module.exports = router;
