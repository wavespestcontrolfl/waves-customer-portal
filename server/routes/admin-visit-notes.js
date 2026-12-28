'use strict';

/**
 * "Before you go" on one stop (services/visit-call-notes.js), mounted at /api/admin/schedule/:visitId/visit-notes.
 * GET = the box. POST { callId, key, action } = one tap. Staff only; a technician reaches only a visit assigned to them, gets
 * no price, code or offer, a contact's phone only when they hold a Waves line, and may only mark a line done, wrong or not done. Sends nothing.
 */
const express = require('express');
const { adminAuthenticate, requireTechOrAdmin } = require('../middleware/admin-auth');
const { readBox, tapBox } = require('../services/visit-call-notes');
const logger = require('../services/logger');

const router = express.Router({ mergeParams: true });
router.use(adminAuthenticate, requireTechOrAdmin);

const send = (res, box) => {
  res.set('Cache-Control', 'no-store');
  return box ? res.json(box) : res.status(404).json({ error: 'Visit not found', code: 'not_found' });
};
// Only the error's code is logged: its text can hold a name or a number.
const failed = (err, req, res, next) => {
  if (err.isOperational || err.status) return res.status(err.status || 400).json({ error: err.message, code: err.code });
  logger.error(`[visit-notes] ${req.method} failed (${err.code || err.name || 'error'})`);
  return next(Object.assign(new Error('Visit notes failed'), { status: 500 }));
};

router.get('/', async (req, res, next) => {
  try { send(res, await readBox(req, req.params.visitId)); } catch (err) { failed(err, req, res, next); }
});

router.post('/', async (req, res, next) => {
  try {
    const { callId = null, key = '', action = '' } = req.body || {};
    send(res, await tapBox(req, req.params.visitId, { callId, key: String(key), action: String(action) }));
  } catch (err) { failed(err, req, res, next); }
});

module.exports = router;
