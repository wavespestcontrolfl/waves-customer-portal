'use strict';

/**
 * /api/admin/glasses — the signed-in Waves Admin page and the glasses pass of its iPhone (services/glasses-pass.js).
 *   POST   /pass        renew this iPhone's pass (each time the page opens); { on: true } makes one. { on, pass, expiresAt }
 *   DELETE /pass        turn commands off on this iPhone
 *   GET    /passes      the iPhones that have one
 *   DELETE /passes/:id  shut one of them out
 *   GET    /last        the newest command of the glasses, to open it in Ask Waves: { last } or { last: null, running }
 * The owner's login or a technician's (owner 2026-12-30): the pass acts for that login, and each sees only its own.
 */
const express = require('express');
const db = require('../models/db');
const { glassesCommandsLive } = require('../config/feature-gates');
const { adminAuthenticate, requireTechOrAdmin } = require('../middleware/admin-auth');
const { noStore } = require('../middleware/no-store');
const { UUID_RE } = require('../services/intelligence-bar/task-context');
const GlassesPass = require('../services/glasses-pass');

const router = express.Router();

// The account as it is in the database: the Field view an admin can put on changes nothing here.
async function requireHolder(req, res, next) {
  try {
    req.holder = await db('technicians').where({ id: req.technicianId }).first();
    return GlassesPass.mayHold(req.holder, Number(req.holder?.auth_token_version)) ? next() : res.status(403).json({ error: 'The glasses are for the owner and technicians.' });
  } catch (err) { return next(err); }
}
router.use(noStore, adminAuthenticate, requireTechOrAdmin, requireHolder);

const whenLive = (req, res, next) => (glassesCommandsLive() ? next() : res.status(404).json({ error: 'Not found' }));

router.post('/pass', whenLive, async (req, res, next) => {
  try {
    const issued = await GlassesPass.issue(req.holder, req.staffToken, { turnOn: req.body?.on === true });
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
    const { command } = req.query; // the one a notification is about; without it the newest
    if (command !== undefined && !(typeof command === 'string' && UUID_RE.test(command))) return res.status(400).json({ error: 'command must be a UUID' });
    // Whatever became of it: never another command's card in its place.
    const newest = await db('glasses_commands as c').join('glasses_passes as p', 'p.id', 'c.pass_id')
      .leftJoin('ib_tasks as t', (on) => on.on('t.id', 'c.task_id').andOn('t.expires_at', '>', db.fn.now()))
      .where({ 'p.technician_id': req.technicianId, ...(command ? { 'c.request_id': command.toLowerCase() } : {}) }).orderBy('c.seq', 'desc')
      .first('t.id as taskId', 'c.pass_id as sessionId', 'c.outcome', 'c.card_id as cardId', db.raw("t.response->>'threadId' as \"threadId\""),
        db.raw("c.outcome IS NULL AND c.created_at > now() - interval '10 minutes' AS running"));
    const { running = false, ...last } = newest || {};
    return res.json(last.taskId ? { last } : { last: null, running });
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
