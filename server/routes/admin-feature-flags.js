const express = require('express');
const router = express.Router();
const db = require('../models/db');
const { adminAuthenticate, requireTechOrAdmin, requireAdmin } = require('../middleware/admin-auth');
const { isValidFeatureFlagKey } = require('../services/feature-flags');
const { soldByLive: commissionSoldByLive } = require('../services/estimate-sold-by');
const {
  VISUAL_SERVICE_NOTES_FLAG,
  getVisualServiceNotesSettings,
  isVisualServiceNotesEnabled,
  setVisualServiceNotesSettings,
} = require('../services/visual-service-notes');

router.use(adminAuthenticate, requireTechOrAdmin);

// GET /api/admin/feature-flags
// Returns every flag_key → enabled mapping for the logged-in user.
// Only flags with a row in user_feature_flags are returned; absence = false.
router.get('/', async (req, res, next) => {
  try {
    const rows = await db('user_feature_flags')
      .where({ user_id: req.technicianId })
      .select('flag_key', 'enabled');
    const flags = {};
    for (const row of rows) flags[row.flag_key] = !!row.enabled;
    flags[VISUAL_SERVICE_NOTES_FLAG] = await isVisualServiceNotesEnabled(req.technicianId);
    // Bid Desk: always on. No current client reads this key; it stays true so a browser still running an older client
    // build (which hides the Open bids tab without it) keeps the tab. Remove it once old builds are gone.
    flags.bid_desk = true;
    // Bid kit nav entry: always on.
    flags.bid_kit = true;
    // Neighbor flag in the tech app (GATE_COMMISSION_SOLD_BY), the same way.
    if (commissionSoldByLive()) flags.commission_sold_by = true;
    else delete flags.commission_sold_by;
    // Product warnings on the visit screens (client ProductWarnings.jsx): always off, whoever's row or switch says otherwise. They go to
    // admins as notifications (owner 2026-12-28, "Product warnings would be only admin"). The key keeps its first name for open tabs.
    flags.tech_alerts = false;
    // "Customer asked for this time" box and the Told badge: always on. No current client reads this key; it stays true so a
    // browser tab still running an older client build (which hides the box and badge without it) keeps them. Remove it once
    // old builds are gone.
    flags.day_only_promise = true;
    res.json({ flags });
  } catch (err) {
    next(err);
  }
});

// GET /api/admin/feature-flags/visual-service-notes
// Admin-only global rollout controls for the optional Visual Service Notes MVP.
router.get('/visual-service-notes', requireAdmin, async (req, res, next) => {
  try {
    const settings = await getVisualServiceNotesSettings();
    res.json({ settings });
  } catch (err) {
    next(err);
  }
});

// PATCH /api/admin/feature-flags/visual-service-notes
// Admin-only. Body: { enabled?: boolean, required?: boolean }
// `required` is persisted for future use only; no completion enforcement reads it.
router.patch('/visual-service-notes', requireAdmin, async (req, res, next) => {
  try {
    const { enabled, required } = req.body || {};
    if (enabled !== undefined && typeof enabled !== 'boolean') {
      return res.status(400).json({ error: 'enabled must be a boolean' });
    }
    if (required !== undefined && typeof required !== 'boolean') {
      return res.status(400).json({ error: 'required must be a boolean' });
    }
    const settings = await setVisualServiceNotesSettings({ enabled, required });
    res.json({ ok: true, settings });
  } catch (err) {
    next(err);
  }
});

// GET /api/admin/feature-flags/all
// Admin-only matrix for the toggle UI: every user × every flag_key ever seen.
router.get('/all', requireAdmin, async (req, res, next) => {
  try {
    const users = await db('technicians')
      .where({ active: true })
      .whereIn('role', ['admin', 'technician'])
      .orderBy('name')
      .select('id', 'name', 'role');
    const rows = await db('user_feature_flags').select('user_id', 'flag_key', 'enabled');
    const states = {};
    for (const row of rows) {
      if (!states[row.user_id]) states[row.user_id] = {};
      states[row.user_id][row.flag_key] = !!row.enabled;
    }
    const flagKeys = [...new Set(rows.map((r) => r.flag_key))].sort();
    res.json({ users, flag_keys: flagKeys, states });
  } catch (err) {
    next(err);
  }
});

// POST /api/admin/feature-flags/toggle
// Admin-only. Body: { user_id, flag_key, enabled }
// Upserts a row; absence of a row = disabled, so "disable" = enabled:false row.
router.post('/toggle', requireAdmin, async (req, res, next) => {
  try {
    const { user_id, flag_key, enabled } = req.body || {};
    if (!user_id || !flag_key || typeof enabled !== 'boolean') {
      return res.status(400).json({ error: 'user_id, flag_key, enabled required' });
    }
    if (!isValidFeatureFlagKey(flag_key)) {
      return res.status(400).json({ error: 'flag_key must use lowercase letters, numbers, hyphens, or underscores, 1-64 chars' });
    }
    const user = await db('technicians').where({ id: user_id }).first();
    if (!user) return res.status(404).json({ error: 'User not found' });

    const existing = await db('user_feature_flags')
      .where({ user_id, flag_key })
      .first();

    if (existing) {
      await db('user_feature_flags')
        .where({ id: existing.id })
        .update({ enabled, updated_at: db.fn.now() });
    } else {
      await db('user_feature_flags').insert({
        user_id,
        flag_key,
        enabled,
      });
    }
    res.json({ ok: true, user_id, flag_key, enabled });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
