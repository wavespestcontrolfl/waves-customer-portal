'use strict';

/**
 * Admin-only Inbound Call Screen-Pop routes (GATE_CALL_SCREEN_POP, dark by default).
 *
 * Strictly requireAdmin — technicians (Tech #2) receive 403 and never see call
 * popups while driving.
 *   GET /api/admin/call-screen-pop/active
 *   GET /api/admin/call-screen-pop/:callId?propertyId=...
 */

const express = require('express');
const router = express.Router();
const db = require('../models/db');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const { callScreenPopLive } = require('../config/feature-gates');
const { listActiveScreenPopCalls, buildScreenPopForCall } = require('../services/call-screen-pop');
const { QUARANTINE_WHERE_SQL } = require('../services/live-call-transcription');
const { whereNotSandboxCall } = require('../services/voice-agent/relay-protocol');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.use(adminAuthenticate, requireAdmin);

router.get('/active', async (_req, res, next) => {
  try {
    if (!callScreenPopLive()) {
      return res.json({ ok: true, enabled: false, calls: [] });
    }
    const result = await listActiveScreenPopCalls();
    return res.json({ ok: true, ...result });
  } catch (err) {
    return next(err);
  }
});

router.get('/:callId', async (req, res, next) => {
  try {
    if (!callScreenPopLive()) {
      return res.status(404).json({ ok: false, enabled: false });
    }
    const { callId } = req.params;
    if (!UUID_RE.test(String(callId || ''))) {
      return res.status(400).json({ error: 'callId must be a valid UUID' });
    }
    const propertyId = req.query?.propertyId ? String(req.query.propertyId).trim() : null;
    if (propertyId && !UUID_RE.test(propertyId)) {
      return res.status(400).json({ error: 'propertyId must be a valid UUID' });
    }
    const callRow = await whereNotSandboxCall(db('call_log'))
      .where({ id: callId, direction: 'inbound' })
      .whereRaw(`NOT ${QUARANTINE_WHERE_SQL}`)
      .first('id', 'twilio_call_sid', 'customer_id', 'from_phone', 'to_phone', 'direction', 'status', 'duration_seconds', 'metadata', 'created_at', 'updated_at');
    if (!callRow) return res.status(404).json({ error: 'Call not found' });
    const detail = await buildScreenPopForCall(callRow, { propertyId });
    return res.json({ ok: true, enabled: true, call: detail });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
