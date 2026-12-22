/**
 * /api/tech/office-chat — a technician's own thread with the owner (GATE_OFFICE_CHAT, dark by default).
 *
 *   GET  /             -> { enabled, messages }   ({ enabled: false } while dark)
 *   POST /             multipart { clientId, body, stopKey?, photos[] } -> 201 { message }
 *   POST /:id/got-it   -> { ok }
 *
 * Every read and write is pinned to req.technicianId. Nothing here contacts a customer.
 */
const express = require('express');
const router = express.Router();
const { adminAuthenticate, requireTechOrAdmin } = require('../middleware/admin-auth');
const { officeChatLive } = require('../config/feature-gates');
const staffChatUpload = require('../middleware/staff-chat-upload');
const staffChat = require('../services/staff-chat');

router.use(adminAuthenticate, requireTechOrAdmin);
router.use((req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  // The owner answers in Messages: only a technician login asks.
  if (officeChatLive() && req.techRole === 'technician') return next();
  return req.method === 'GET' ? res.json({ enabled: false }) : res.status(404).json({ enabled: false });
});

const handle = (fn) => async (req, res, next) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (err.statusCode) res.status(err.statusCode).json({ error: err.message });
    else next(err);
  }
};

router.get('/', handle(async (req, res) => {
  res.json({ enabled: true, messages: await staffChat.technicianThread(req.technicianId) });
}));

router.post('/', staffChatUpload, handle(async (req, res) => {
  const { clientId, body, stopKey } = req.body || {};
  const message = await staffChat.askOwner({
    technicianId: req.technicianId, technicianName: req.technician?.name, stopKey, clientId, body, files: req.files,
  });
  res.status(201).json({ message });
}));

router.post('/:id/got-it', handle(async (req, res) => {
  await staffChat.gotIt(req.technicianId, req.params.id);
  res.json({ ok: true });
}));

module.exports = router;
