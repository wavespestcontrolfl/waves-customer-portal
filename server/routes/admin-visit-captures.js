'use strict';
/**
 * Video and photos read by AI for Complete service (GATE_VISIT_CAPTURE; off, every route answers 404 { enabled: false }).
 *
 * GET  /visits/:visitId?work=             { enabled: true, video, pictures }: whether a lap can be filmed, and the picture of each station on record, by its id
 * POST /visits/:visitId/video?work=       the video itself as the body -> { capture: { id, status } }
 * POST /visits/:visitId/photos            { work, photos: [data URL] } -> { capture }, read
 * GET  /visits/:visitId/captures/:id      { capture }: waiting, reading, failed with its problem, or ready with what was found
 *
 * A technician reaches only a visit assigned to them; the office reaches any visit.
 */
const express = require('express');
const db = require('../models/db');
const { adminAuthenticate, requireTechOrAdmin } = require('../middleware/admin-auth');
const { visitCaptureLive } = require('../config/feature-gates');
const { technicianVisitRowInScope } = require('../services/technician-visit-scope');
const captures = require('../services/visit-capture');

const router = express.Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.use(adminAuthenticate, requireTechOrAdmin);
router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  return visitCaptureLive() ? next() : res.status(404).json({ enabled: false });
});
router.param('visitId', async (req, res, next, visitId) => {
  try {
    const visit = UUID.test(visitId)
      && await db('scheduled_services').where({ id: visitId }).first('id', 'customer_id', 'technician_id', 'status', 'scheduled_date');
    if (!visit?.customer_id) return res.status(404).json({ error: 'That visit was not found.' });
    if (!technicianVisitRowInScope(req, visit)) return res.status(403).json({ error: 'This visit is not assigned to you.' });
    req.visit = visit;
    return next();
  } catch (err) {
    return next(err);
  }
});

const answer = (work) => async (req, res, next) => {
  try {
    return res.json(await work(req));
  } catch (err) {
    return err instanceof captures.CaptureError ? res.status(err.status).json({ error: err.message }) : next(err);
  }
};
const from = (req, workName) => ({ visitId: req.visit.id, technicianId: req.visit.technician_id, workName: String(workName || '') });

router.get('/visits/:visitId', answer(async (req) => ({ enabled: true, ...await captures.offerFor({ visit: req.visit, workName: String(req.query.work || '') }) })));
router.post('/visits/:visitId/video', answer(async (req) => ({ capture: await captures.addVideo({
  ...from(req, req.query.work),
  contentType: String(req.headers['content-type'] || '').toLowerCase().split(';')[0],
  bytes: Number(req.headers['content-length']),
  body: req,
}) })));
router.post('/visits/:visitId/photos', answer(async (req) => ({ capture: await captures.readPhotos({ ...from(req, req.body?.work), photos: req.body?.photos }) })));
router.get('/visits/:visitId/captures/:id', answer(async (req) => {
  const capture = UUID.test(req.params.id) && await captures.captureOf({ visitId: req.visit.id, id: req.params.id });
  if (!capture) throw new captures.CaptureError(404, 'That video was not found.');
  return { capture };
}));

module.exports = router;
