/**
 * /api/admin/staff-chat — the owner's side of Message office (GATE_OFFICE_CHAT, dark by default).
 *
 *   GET  /threads                 -> { enabled, threads, technicians }   ({ enabled: false } while dark or for any other admin)
 *   GET  /threads/:technicianId   ?limit= -> { technician, messages }
 *   POST /threads/:technicianId/read   { messageIds } -> { ok }
 *   POST /threads/:technicianId/reply  multipart { clientId, body, replyToId, photos[] } -> 201 { message }
 *   POST /threads/:technicianId/message  multipart { clientId, body, technicianName, photos[] } -> 201 { message }   (answers no question)
 *
 * Owner login only (requireFullAccess): the questions go to the owner and nobody else (owner 2026-12-22).
 */
const express = require('express');
const router = express.Router();
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const { ibFullAccess, requireFullAccess } = require('../services/intelligence-bar/ib-access');
const { officeChatLive } = require('../config/feature-gates');
const staffChatUpload = require('../middleware/staff-chat-upload');
const staffChat = require('../services/staff-chat');

router.use(adminAuthenticate, requireAdmin);
router.use((_req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); });

const handle = (fn) => async (req, res, next) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (err.statusCode) res.status(err.statusCode).json({ error: err.message });
    else next(err);
  }
};

// The SMS list asks this for every admin login, so a login without access gets a plain "off", not an error.
router.get('/threads', handle(async (req, res) => {
  if (!officeChatLive() || !ibFullAccess(req)) return res.json({ enabled: false, threads: [] });
  const [threads, technicians] = await Promise.all([staffChat.listThreads(), staffChat.listTechnicians()]);
  return res.json({ enabled: true, threads, technicians });
}));

router.use((_req, res, next) => (officeChatLive() ? next() : res.status(404).json({ enabled: false })));

router.get('/threads/:technicianId', requireFullAccess, handle(async (req, res) => {
  res.json(await staffChat.getThread(req.params.technicianId, req.query.limit));
}));

router.post('/threads/:technicianId/read', requireFullAccess, handle(async (req, res) => {
  await staffChat.markRead(req.params.technicianId, req.body?.messageIds);
  res.json({ ok: true });
}));

router.post('/threads/:technicianId/reply', requireFullAccess, staffChatUpload, handle(async (req, res) => {
  const { clientId, body, replyToId } = req.body || {};
  const message = await staffChat.answerTechnician({
    technicianId: req.params.technicianId, ownerId: req.technicianId,
    clientId, body, replyToId, files: req.files,
  });
  res.status(201).json({ message });
}));

// Kept apart from /reply, which still refuses an answer that has lost its question.
router.post('/threads/:technicianId/message', requireFullAccess, staffChatUpload, handle(async (req, res) => {
  const { clientId, body, technicianName } = req.body || {};
  const message = await staffChat.messageTechnician({
    technicianId: req.params.technicianId, technicianName, ownerId: req.technicianId, clientId, body, files: req.files,
  });
  res.status(201).json({ message });
}));

module.exports = router;
