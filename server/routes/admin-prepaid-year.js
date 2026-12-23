'use strict';

/**
 * "Prepay next year?" on one stop (services/prepaid-year-ask.js), mounted at /api/admin/schedule/:visitId/prepaid-year.
 * GET = the question, or { ask: null }. POST { answer: 'yes' | 'no' | 'unsure' } = one tap. Staff only; a technician
 * reaches only a visit assigned to them. Texts and charges nobody: the answer goes to the office's bell.
 */
const express = require('express');
const { adminAuthenticate, requireTechOrAdmin } = require('../middleware/admin-auth');
const { readAsk, answerAsk } = require('../services/prepaid-year-ask');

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
  try { send(res, await readAsk(req, req.params.visitId)); } catch (err) { failed(err, res, next); }
});

router.post('/', async (req, res, next) => {
  try { send(res, await answerAsk(req, req.params.visitId, String(req.body?.answer || ''))); } catch (err) { failed(err, res, next); }
});

module.exports = router;
