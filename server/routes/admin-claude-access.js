'use strict';

/**
 * /api/admin/claude-access — the Claude row of Settings > Access (services/claude-access.js). The owner's login only.
 *   GET    /      { on, changes, asksFirst, key: { endsAt, lastUsedAt } | null, areas: [{ id, label, on }] }
 *   POST   /key   a new key, the old one stops: { key, access }. The key is never sent again.
 *   PUT    /      { on?, changes?, asksFirst?, areasOff? } -> the same as GET
 *   DELETE /key   the key stops for good -> the same as GET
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

const isAreaList = (value) => Array.isArray(value) && value.length <= AREAS.length && value.every((id) => AREAS.some((area) => area.id === id));

const audit = (req, action, metadata = {}) => recordAuditEvent({
  actor_type: 'technician', actor_id: req.technicianId, action, resource_type: 'claude_access', resource_id: req.technicianId, metadata,
});

router.get('/', async (req, res, next) => {
  try { return res.json(await ClaudeAccess.read(req.technicianId)); } catch (err) { return next(err); }
});

router.post('/key', async (req, res, next) => {
  try {
    const made = await ClaudeAccess.makeKey(req.technician, req.staffToken);
    await audit(req, 'claude_access.key_made', { ends_at: made.access.key.endsAt });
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

router.delete('/key', async (req, res, next) => {
  try {
    const left = await ClaudeAccess.deleteKey(req.technicianId);
    await audit(req, 'claude_access.key_deleted');
    return res.json(left);
  } catch (err) { return next(err); }
});

module.exports = router;
