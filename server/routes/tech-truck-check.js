/**
 * Tech API for the truck check (docs/tool-inventory-tracker-scope.md).
 *
 *   GET  /api/tech/truck-check   the signed-in technician's truck, its kit with each item's stock picture, the last check, due, and the service the truck is due for
 *   POST /api/tech/truck-check   body { results: [{ equipmentId, state, note? }], truck: [{ part, state, note? }] } — one check.
 *        With pictures it is multipart: the same body as JSON in `check`, and files named `photos:<equipmentId or part>`
 *   POST /api/tech/truck-check/photos   the twice-a-month set (services/truck-photos.js), multipart: { vehicleId, clientKey } as
 *        JSON in `check`, and one file for each of the seven slots, named `photos:<slot>`
 *
 * The truck is resolved from the login (services/truck-kit.js), never from the
 * body: a technician can only ever check their own truck. `vehicleId`, the truck
 * the page showed, only refuses a check whose truck has changed since (kit_changed).
 */
const express = require('express');
const router = express.Router();
const { adminAuthenticate, requireTechOrAdmin } = require('../middleware/admin-auth');
const truckKit = require('../services/truck-kit');
const truckCheckUpload = require('../middleware/truck-check-upload');
const { saveTruckPhotos, truckPhotosDue } = require('../services/truck-photos');
const { servicesDueOn } = require('../services/equipment-maintenance');
const { productThumb } = require('../services/product-thumbs');

router.use(adminAuthenticate, requireTechOrAdmin);

const ERROR_STATUS = { no_truck: 404, invalid_results: 400, kit_changed: 409, ambiguous_truck: 409 };

router.get('/', async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const status = await truckKit.truckKitStatus(req.technicianId);
    // The picture Equipment shows, whether the truck's photos are due, and its service. Only here: the service also answers Ask Waves and the
    // clock-in check, which have no use for them.
    const [photosDue, services] = status.truck ? await Promise.all([truckPhotosDue(status.truck.id), servicesDueOn(status.truck.id)]) : [false, []];
    res.json({ ...status, photosDue, services, kit: status.kit.map((item) => ({ ...item, photoUrl: productThumb(item.name) })) });
  } catch (err) {
    const status = ERROR_STATUS[err.code];
    if (!status) return next(err);
    res.status(status).json({ error: err.message, code: err.code });
  }
});

router.post('/', truckCheckUpload, async (req, res, next) => {
  try {
    const result = await truckKit.recordTruckCheck({ technicianId: req.technicianId, vehicleId: req.body?.vehicleId ?? null, results: req.body?.results, truck: req.body?.truck, clientKey: req.body?.clientKey ?? null, photos: req.checkPhotos });
    res.status(201).json(result);
  } catch (err) {
    const status = ERROR_STATUS[err.code] || err.statusCode; // a statusCode is a refused picture (services/staff-chat.js)
    if (!status) return next(err);
    res.status(status).json({ error: err.message, code: err.code, ...(err.code === 'kit_changed' ? { kit: err.kit } : {}) });
  }
});

router.post('/photos', truckCheckUpload, async (req, res, next) => {
  try {
    const set = await saveTruckPhotos({ technicianId: req.technicianId, vehicleId: req.body?.vehicleId, clientKey: req.body?.clientKey, files: req.checkPhotos });
    res.status(201).json({ set });
  } catch (err) {
    const status = ERROR_STATUS[err.code] || err.statusCode;
    if (!status) return next(err);
    res.status(status).json({ error: err.message, code: err.code });
  }
});

module.exports = router;
