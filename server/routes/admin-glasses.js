'use strict';

/**
 * /api/admin/glasses — the signed-in Waves Admin page and the glasses pass of its iPhone (services/glasses-pass.js).
 *   POST   /pass        renew this iPhone's pass (each time the page opens); { on: true } makes one. { on, pass, expiresAt }
 *   DELETE /pass        turn commands off on this iPhone
 *   GET    /passes      the iPhones that have one
 *   DELETE /passes/:id  shut one of them out
 *   GET    /last        the newest command of the glasses: what the page needs to open it in Ask Waves
 * The owner's login only: the pass acts for that login.
 */
const express = require('express');
const db = require('../models/db');
const { glassesCommandsLive } = require('../config/feature-gates');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const { noStore } = require('../middleware/no-store');
const { requireFullAccess } = require('../services/intelligence-bar/ib-access');
const { UUID_RE } = require('../services/intelligence-bar/task-context');
const GlassesPass = require('../services/glasses-pass');

const router = express.Router();
router.use(noStore, adminAuthenticate, requireAdmin, requireFullAccess);

const whenLive = (req, res, next) => (glassesCommandsLive() ? next() : res.status(404).json({ error: 'Not found' }));

router.post('/pass', whenLive, async (req, res, next) => {
  try {
    const issued = await GlassesPass.issue(req.technician, req.staffToken, { turnOn: req.body?.on === true });
    return res.json({ on: Boolean(issued), ...issued });
  } catch (err) { return next(err); }
});

// Turning off works with the switch off as well.
router.delete('/pass', async (req, res, next) => {
  try {
    await GlassesPass.end(req.technicianId, { staffToken: req.staffToken });
    return res.json({ on: false });
  } catch (err) { return next(err); }
});

router.get('/passes', whenLive, async (req, res, next) => {
  try { return res.json({ phones: await GlassesPass.list(req.technicianId, req.staffToken) }); } catch (err) { return next(err); }
});

// A command runs in a session of its own (the pass), so the page gets that session with the task to open or finish it.
router.get('/last', whenLive, async (req, res, next) => {
  try {
    const last = await db('glasses_commands as c').join('glasses_passes as p', 'p.id', 'c.pass_id').join('ib_tasks as t', 't.id', 'c.task_id')
      .where({ 'p.technician_id': req.technicianId }).where('t.expires_at', '>', db.fn.now()).orderBy('c.seq', 'desc')
      .first('c.task_id as taskId', 'c.pass_id as sessionId', 'c.outcome', 'c.card_id as cardId', db.raw("t.response->>'threadId' as \"threadId\""));
    return res.json({ last: last || null });
  } catch (err) { return next(err); }
});

router.delete('/passes/:id', async (req, res, next) => {
  try {
    if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: 'Not found' });
    const ended = await GlassesPass.end(req.technicianId, { passId: req.params.id });
    return ended ? res.json({ ok: true }) : res.status(404).json({ error: 'Not found' });
  } catch (err) { return next(err); }
});

module.exports = router;
