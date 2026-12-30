'use strict';

/**
 * /api/admin/claude-access — the Claude row of Settings > Access (services/claude-access.js). The owner's login only.
 *   GET    /                 { on, changes, asksFirst, keys: [{ id, name, endsAt, lastUsedAt }], areas: [{ id, label, on }] }
 *   POST   /keys             { name } -> { key, access }: one more key. The key is never sent again. 409 when the name is taken.
 *   POST   /keys/:id/renew   { key, access }: a new key under that name; only the one it replaces stops
 *   DELETE /keys/:id         that key stops for good -> the same as GET
 *   PUT    /                 { on?, changes?, asksFirst?, areasOff? } -> the same as GET
 */
const express = require('express');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const { noStore } = require('../middleware/no-store');
const { requireFullAccess } = require('../services/intelligence-bar/ib-access');
const { recordAuditEvent } = require('../services/audit-log');
const ClaudeAccess = require('../services/claude-access');
const { AREAS } = require('../services/claude-access-areas');

const router = express.Router();
router.use(noStore, adminAuthenticate, requireAdmin, requireFullAccess);

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const isAreaList = (value) => Array.isArray(value) && value.length <= AREAS.length && value.every((id) => AREAS.some((area) => area.id === id));

const audit = (req, action, metadata = {}) => recordAuditEvent({
  actor_type: 'technician', actor_id: req.technicianId, action, resource_type: 'claude_access', resource_id: req.technicianId, metadata,
});

router.get('/', async (req, res, next) => {
  try { return res.json(await ClaudeAccess.read(req.technicianId)); } catch (err) { return next(err); }
});

router.post('/keys', async (req, res, next) => {
  try {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!name || name.length > 40 || /\p{Cc}/u.test(name)) return res.status(400).json({ error: 'name must be 1 to 40 plain characters' });
    const made = await ClaudeAccess.makeKey(req.technician, req.staffToken, name);
    if (!made) return res.status(409).json({ error: 'a key with that name exists' });
    await audit(req, 'claude_access.key_made', { name });
    return res.json(made);
  } catch (err) { return next(err); }
});

router.param('id', (req, res, next, id) => (UUID.test(id) ? next() : res.status(404).json({ error: 'no such key' })));

router.post('/keys/:id/renew', async (req, res, next) => {
  try {
    const made = await ClaudeAccess.renewKey(req.technician, req.staffToken, req.params.id);
    if (!made) return res.status(404).json({ error: 'no such key' });
    await audit(req, 'claude_access.key_renewed', { key: req.params.id });
    return res.json(made);
  } catch (err) { return next(err); }
});

router.put('/', async (req, res, next) => {
  try {
    const { on, changes, asksFirst, areasOff } = req.body || {};
    if ([on, changes, asksFirst].some((value) => value !== undefined && typeof value !== 'boolean') || (areasOff !== undefined && !isAreaList(areasOff))) {
      return res.status(400).json({ error: 'on, changes and asksFirst must be true or false, and areasOff a list of areas' });
    }
    const saved = await ClaudeAccess.save(req.technicianId, { on, changes, asksFirst, areasOff });
    await audit(req, 'claude_access.changed', { on, changes, asks_first: asksFirst, areas_off: areasOff });
    return res.json(saved);
  } catch (err) { return next(err); }
});

router.delete('/keys/:id', async (req, res, next) => {
  try {
    const left = await ClaudeAccess.deleteKey(req.technicianId, req.params.id);
    await audit(req, 'claude_access.key_deleted', { key: req.params.id });
    return res.json(left);
  } catch (err) { return next(err); }
});

module.exports = router;
