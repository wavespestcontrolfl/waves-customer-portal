'use strict';
/**
 * Social clips from visits (GATE_SOCIAL_VIDEOS; off, every route answers 404 { enabled: false }).
 *
 * GET    /visits/:visitId/clip       the visit's clip, or null
 * POST   /visits/:visitId/clip       the video itself as the body -> { clip }
 * DELETE /visits/:visitId/clip/:id   take the clip off the visit
 *
 * GET    /                 { videos, platforms }: videos waiting for the office, and the sites open for posting
 * POST   /:id/post         { platforms, caption }; also posts again to a site that failed
 * POST   /:id/blur         smear what the check saw and check again
 * POST   /:id/retry        make a failed video again
 * POST   /:id/reject       off the list
 *
 * The office only for the last five. A technician reaches only a visit assigned to them; the office reaches any visit.
 */
const express = require('express');
const db = require('../models/db');
const { adminAuthenticate, requireAdmin, requireTechOrAdmin } = require('../middleware/admin-auth');
const { socialVideosLive } = require('../config/feature-gates');
const { technicianVisitRowInScope } = require('../services/technician-visit-scope');
const clips = require('../services/social-videos/clips');
const { blurProblems } = require('../services/social-videos/edit');
const review = require('../services/social-videos/review');

const router = express.Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.use(adminAuthenticate, requireTechOrAdmin);
router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  return socialVideosLive() ? next() : res.status(404).json({ enabled: false });
});
router.param('id', (req, res, next, id) => (UUID.test(id) ? next() : res.status(404).json({ error: 'That clip was not found.' })));
router.param('visitId', async (req, res, next, visitId) => {
  try {
    const visit = UUID.test(visitId)
      && await db('scheduled_services').where({ id: visitId }).first('id', 'technician_id', 'status', 'scheduled_date');
    if (!visit) return res.status(404).json({ error: 'That visit was not found.' });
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
    return err instanceof clips.ClipError ? res.status(err.status).json({ error: err.message }) : next(err);
  }
};

router.get('/visits/:visitId/clip', answer(async (req) => ({ clip: await clips.clipForVisit(req.visit.id) })));
router.post('/visits/:visitId/clip', answer(async (req) => ({ clip: await clips.addClip({
  visitId: req.visit.id,
  technicianId: req.visit.technician_id,
  contentType: String(req.headers['content-type'] || '').toLowerCase(),
  bytes: Number(req.headers['content-length']),
  body: req,
}) })));
router.delete('/visits/:visitId/clip/:id', answer(async (req) => {
  await clips.removeClip({ visitId: req.visit.id, id: req.params.id });
  return { ok: true };
}));

router.get('/', requireAdmin, answer(() => review.waiting()));
const act = (work) => answer(async (req) => {
  await work(req.params.id, req.body);
  return { ok: true };
});
router.post('/:id/post', requireAdmin, act((id, body) => review.post(id, { platforms: body?.platforms, caption: body?.caption })));
router.post('/:id/retry', requireAdmin, act((id) => review.retry(id)));
router.post('/:id/reject', requireAdmin, act((id) => review.reject(id)));
router.post('/:id/blur', requireAdmin, act(async (id) => {
  if (!(await blurProblems(id))) throw new clips.ClipError(409, 'There is nothing to blur.');
}));

module.exports = router;
