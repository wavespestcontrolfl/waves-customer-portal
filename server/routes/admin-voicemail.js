/**
 * Communications -> Voicemail tab (owner 2026-12-21). For the office, and for a
 * technician who may use office messages (services/tech-messages.js), like Calls.
 *
 * GET    /api/admin/voicemail/summary   -> { count }  open voicemails (services/voicemail-inbox.js)
 * GET    /api/admin/voicemail/returned?ids=…  -> which ones a call back, text back or answered call returned
 * POST   /api/admin/voicemail/:id/done  -> { id, voicemail_done_at, voicemail_done_by }
 * DELETE /api/admin/voicemail/:id/done  -> the same, with both cleared (Undo / Reopen)
 * Sends nothing to a customer.
 */

const express = require('express');
const router = express.Router();
const { adminAuthenticate } = require('../middleware/admin-auth');
const { officeMessagesAccess, hideApplicantCalls } = require('../services/tech-messages');
const voicemailInbox = require('../services/voicemail-inbox');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.use(adminAuthenticate, officeMessagesAccess);

// A technician's voicemail is the one their call list shows.
const shownTo = (req) => (query) => { hideApplicantCalls(query, req, 'call_log'); };

router.get('/summary', async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    res.json(await voicemailInbox.summary(shownTo(req)));
  } catch (err) { next(err); }
});

// GET /api/admin/voicemail/returned?ids=a,b -> { returned: [{ id, via: 'call'|'text'|'email'|'portal'|'answered'|'ai_answered', at }] }
// Which of these open voicemails a call back, text back or answered call already returned (they count as done).
router.get('/returned', async (req, res, next) => {
  const ids = String(req.query.ids || '').split(',').filter(Boolean);
  if (ids.length > voicemailInbox.RETURNED_IDS_MAX || ids.some((id) => !UUID_RE.test(id))) {
    return res.status(400).json({ error: `ids must be up to ${voicemailInbox.RETURNED_IDS_MAX} UUIDs` });
  }
  try {
    res.set('Cache-Control', 'private, no-store');
    res.json({ returned: await voicemailInbox.returned(ids, shownTo(req)) });
  } catch (err) { next(err); }
});

const setDone = (done) => async (req, res, next) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'id must be a UUID' });
  try {
    const row = await voicemailInbox.setDone(req.params.id, done, { technicianId: req.technicianId, only: shownTo(req) });
    if (!row) return res.status(404).json({ error: 'This voicemail is gone.' });
    res.json(row);
  } catch (err) { next(err); }
};

router.post('/:id/done', setDone(true));
router.delete('/:id/done', setDone(false));

module.exports = router;
