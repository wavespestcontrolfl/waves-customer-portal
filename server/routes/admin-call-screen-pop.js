'use strict';

/**
 * Admin-only Inbound Call Screen-Pop routes (GATE_CALL_SCREEN_POP, dark by default).
 *
 * Strictly requireAdmin — technicians (Tech #2) receive 403 and never see call
 * popups while driving.
 *   GET /api/admin/call-screen-pop/active
 *   GET /api/admin/call-screen-pop/times?lat=&lng= (or ?leadId=), and &serviceId= for a job's length (&customerId=&propertyId= for that home's)
 *   GET /api/admin/call-screen-pop/:callId?propertyId=...
 */

const express = require('express');
const router = express.Router();
const db = require('../models/db');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const { callScreenPopLive } = require('../config/feature-gates');
const { listActiveScreenPopCalls, buildScreenPopForCall, findFreeBestSlots, findLeadTimes, serviceMinutes, onScreenCalls } = require('../services/call-screen-pop');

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

// The best times at a customer's home, at an address picked on the card, or at an open lead's own.
router.get('/times', async (req, res, next) => {
  try {
    if (!callScreenPopLive()) return res.status(404).json({ ok: false, enabled: false });
    const { leadId, serviceId, customerId, propertyId } = req.query;
    const wrong = Object.entries({ serviceId, leadId, customerId, propertyId }).find(([, id]) => id !== undefined && !UUID_RE.test(String(id)));
    if (wrong) return res.status(400).json({ error: `${wrong[0]} must be a valid UUID` });
    if (leadId !== undefined) {
      return res.json({ ok: true, ...await findLeadTimes(String(leadId), { durationMinutes: await serviceMinutes(serviceId) }) });
    }
    const lat = Number.parseFloat(req.query.lat);
    const lng = Number.parseFloat(req.query.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return res.status(400).json({ error: 'lat and lng are required' });
    return res.json({ ok: true, best_slots: await findFreeBestSlots({ lat, lng }, { now: new Date(), durationMinutes: await serviceMinutes(serviceId, db, { customerId, propertyId }) }) });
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
    const callRow = await onScreenCalls(db)
      .where({ id: callId })
      .first('id', 'twilio_call_sid', 'customer_id', 'from_phone', 'to_phone', 'direction', 'status', 'duration_seconds', 'metadata', 'created_at', 'updated_at', 'google_ads_call_resource_name',
        // Google's own confirmations, as the Calls list reads them (a card can be opened long after the call).
        db.raw('EXISTS (SELECT 1 FROM lsa_leads WHERE lsa_leads.call_log_id = call_log.id) AS _lsa_matched'));
    if (!callRow) return res.status(404).json({ error: 'Call not found' });
    const detail = await buildScreenPopForCall(callRow, { propertyId });
    return res.json({ ok: true, enabled: true, call: detail });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
