'use strict';

/**
 * The "Same-day jobs" box on one stop (services/linked-day-jobs.js), mounted at /api/admin/schedule/:visitId/same-day-jobs.
 * GET = the customer's jobs that day and which share one invoice, or { box: null }. A technician reads it for a visit
 * assigned to them. POST { jobId, linked, stamp } = the office's Link or Unlink, with
 * the linked ids its box showed (409 when they changed since): admins only. Texts and charges nobody.
 * POST /send { stamp } = the office's Send: the finished jobs go out now, with their invoice, charge, text and email
 * (linked-day-release.js, seconds later); admins only.
 * POST /bring { jobId, day, start, fromDay, from } = "Bring here" on a linked job left behind on another day (services/linked-left-behind.js):
 * that one visit moves next to this one and the customer gets the usual moved text; admins only. 409 with nothing moved.
 */
const express = require('express');
const { adminAuthenticate, requireAdmin, requireTechOrAdmin } = require('../middleware/admin-auth');
const logger = require('../services/logger');
const { readBox, setLink, requestSend } = require('../services/linked-day-jobs');

const router = express.Router({ mergeParams: true });
router.use(adminAuthenticate, requireTechOrAdmin);

const send = (res, box) => {
  res.set('Cache-Control', 'no-store');
  return box ? res.json(box) : res.status(404).json({ error: 'Visit not found', code: 'not_found' });
};
const failed = (err, res, next) => (err.isOperational
  ? res.status(err.status || 400).json({ error: err.message, code: err.code })
  : next(err));

router.get('/', async (req, res, next) => {
  try { send(res, await readBox(req, req.params.visitId)); } catch (err) { failed(err, res, next); }
});

router.post('/', requireAdmin, async (req, res, next) => {
  try { send(res, await setLink(req, req.params.visitId, { jobId: req.body?.jobId, linked: req.body?.linked, stamp: req.body?.stamp })); } catch (err) { failed(err, res, next); }
});

router.post('/send', requireAdmin, async (req, res, next) => {
  try { send(res, await requestSend(req, req.params.visitId, { stamp: req.body?.stamp })); } catch (err) { failed(err, res, next); }
});

router.post('/bring', requireAdmin, async (req, res, next) => {
  try {
    const before = await readBox(req, req.params.visitId);
    if (!before) return send(res, null);
    const { jobId, day, start, fromDay, from } = req.body || {};
    const notes = await require('../services/linked-left-behind').bringHere(req, req.params.visitId, { jobId, day, start, fromDay, from });
    // It moved: a box that cannot be read now is no failure to report.
    const after = await readBox(req, req.params.visitId).catch((err) => { logger.error(`[same-day-jobs] box not read after a move: ${err.message}`); return null; });
    return send(res, after ? { ...after, notes } : { box: null, notes: [...notes, 'The job moved. Open the visit again to see it.'] });
  } catch (err) { return failed(err.statusCode && !err.isOperational ? Object.assign(err, { isOperational: true, status: err.statusCode }) : err, res, next); }
});

module.exports = router;
