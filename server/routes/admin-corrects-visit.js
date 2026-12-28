'use strict';

/**
 * The "Re-service for" box on one visit (services/corrects-visit.js), mounted at /api/admin/schedule/:visitId/corrects-visit.
 * GET = the earlier visits this re-service may put right and which one it is linked to, or { box: null }. POST { pick, stamp } =
 * the office's pick (a visit id, or null for none of them), with the stamp its box carried (409 when it changed since; 400 with no pick).
 * Admins only. It texts nobody and changes no bill, time or status.
 */
const express = require('express');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const { readBox, setLink } = require('../services/corrects-visit');

const router = express.Router({ mergeParams: true });
router.use(adminAuthenticate, requireAdmin);

const send = (res, found) => {
  res.set('Cache-Control', 'no-store');
  return found ? res.json(found) : res.status(404).json({ error: 'Visit not found', code: 'not_found' });
};
const failed = (err, res, next) => (err.isOperational
  ? res.status(err.status || 400).json({ error: err.message, code: err.code })
  : next(err));

router.get('/', async (req, res, next) => {
  try { send(res, await readBox(req.params.visitId)); } catch (err) { failed(err, res, next); }
});

router.post('/', async (req, res, next) => {
  try { send(res, await setLink(req.params.visitId, { pick: req.body?.pick, stamp: req.body?.stamp })); } catch (err) { failed(err, res, next); }
});

module.exports = router;
