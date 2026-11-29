/**
 * /api/tech/sos — Field Tech Hub Emergency SOS office alerts and 1-tap
 * "Flag missing rate / field tip" submissions (owner 2026-11-28).
 *
 * - POST /api/tech/sos/alert      -> urgent ringing owner alert + audit_log (never contacts customers)
 * - POST /api/tech/sos/field-flag -> quiet FYI owner alert + audit_log for Adam
 */
const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const { adminAuthenticate, requireTechOrAdmin } = require('../middleware/admin-auth');
const { recordOwnerAlert } = require('../services/owner-alerts');
const { recordAuditEvent } = require('../services/audit-log');
const logger = require('../services/logger');

router.use(adminAuthenticate, requireTechOrAdmin);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SOS_CATEGORIES = Object.freeze({
  chemical_exposure: 'Chemical exposure / eye splash',
  chemical_spill: 'Chemical / tank spill',
  dog_bite_heat: 'Dog bite / severe sting / heat',
  property_damage: 'Property damage / plant burn',
  hostile_customer: 'Hostile or upset customer',
  vehicle_crash: 'Vehicle crash / rig breakdown',
});

const FIELD_FLAG_KINDS = Object.freeze({
  missing_rate: 'Missing label rate',
  wrong_match: 'Wrong product match',
  gate_tip: 'Gate / access tip',
  low_stock: 'Low truck stock',
});

function cleanText(raw, maxLen) {
  return String(raw || '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function parseClientUuid(raw) {
  if (raw === undefined || raw === null || raw === '') return crypto.randomUUID();
  const text = String(raw).trim();
  return UUID_RE.test(text) ? text.toLowerCase() : null;
}

function parseOccurredAt(raw) {
  if (!raw) return new Date().toISOString();
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
}

function cleanAppointmentId(raw) {
  const cleaned = cleanText(raw, 80).replace(/^(?:row|visit):/i, '').trim();
  return cleaned || null;
}

function parseSosRequest(req) {
  const category = typeof req.body?.category === 'string' ? req.body.category.trim() : '';
  const label = Object.hasOwn(SOS_CATEGORIES, category) ? SOS_CATEGORIES[category] : null;
  if (!label) return { error: 'Unknown SOS category' };
  const incidentId = parseClientUuid(req.body?.incidentId);
  if (!incidentId) return { error: 'incidentId must be a valid UUID' };
  return {
    category,
    label,
    incidentId,
    note: cleanText(req.body?.note, 400),
    serviceId: cleanAppointmentId(req.body?.serviceId),
    techName: cleanText(req.technician?.name || req.adminUser?.name || 'Technician', 60),
    occurredAt: parseOccurredAt(req.body?.occurredAt),
  };
}

// POST /api/tech/sos/alert
router.post('/alert', async (req, res, next) => {
  try {
    const parsed = parseSosRequest(req);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const { category, label, incidentId, note, serviceId, techName, occurredAt } = parsed;
    const recordedAt = new Date().toISOString();

    const alertRes = await recordOwnerAlert('tech-sos', {
      action: `Schedule: ${techName} triggered SOS (${label})`,
      why: note || `${techName} tapped Emergency SOS for ${label.toLowerCase()} on the route.`,
      link: serviceId ? `/admin/schedule?appointment=${encodeURIComponent(serviceId)}` : '/admin/schedule',
      subject: { type: 'tech_sos', id: incidentId },
      text: `SOS (${label}) from ${techName}${note ? `: ${note}` : ''}`,
      dedupeKey: `owner-alert:tech-sos:${req.technicianId}:${incidentId}`,
      itemKeys: [incidentId],
      metadata: { category, technicianId: req.technicianId, serviceId, occurredAt },
    });

    if (!alertRes || !alertRes.ok) {
      return res.status(503).json({ error: 'Office alert could not be recorded. Call 911 or Adam directly right now.' });
    }

    try {
      await recordAuditEvent({
        action: 'tech_sos_alert',
        actor_type: 'technician',
        actor_id: req.technicianId,
        resource_type: 'tech_sos',
        resource_id: incidentId,
        metadata: { category, label, serviceId, occurredAt, hasNote: Boolean(note) },
      });
    } catch (err) {
      logger.warn(`[tech-sos] audit log failed: ${err.message}`);
    }

    return res.status(201).json({ ok: true, incidentId, category, label, occurredAt, recordedAt });
  } catch (err) {
    return next(err);
  }
});

// POST /api/tech/sos/field-flag
router.post('/field-flag', async (req, res, next) => {
  try {
    const kind = typeof req.body?.kind === 'string' ? req.body.kind.trim() : '';
    const label = Object.hasOwn(FIELD_FLAG_KINDS, kind) ? FIELD_FLAG_KINDS[kind] : null;
    if (!label) {
      return res.status(400).json({ error: 'Unknown field flag kind' });
    }
    const note = cleanText(req.body?.note, 400);
    if (!note) {
      return res.status(400).json({ error: 'Enter a short note so Adam knows what to fix.' });
    }
    const serviceId = cleanAppointmentId(req.body?.serviceId);
    const techName = cleanText(req.technician?.name || req.adminUser?.name || 'Technician', 60);
    const flagId = crypto.randomUUID();
    const recordedAt = new Date().toISOString();

    const alertRes = await recordOwnerAlert('tech-field-tip', {
      action: `Schedule: ${techName} flagged ${label.toLowerCase()}`,
      why: note,
      link: serviceId ? `/admin/schedule?appointment=${encodeURIComponent(serviceId)}` : '/admin/services',
      subject: { type: 'tech_field_tip', id: flagId },
      text: `${label} from ${techName}: ${note}`,
      dedupeKey: `owner-alert:tech-field-tip:${flagId}`,
      itemKeys: [flagId],
      metadata: { kind, technicianId: req.technicianId, serviceId },
    });

    if (!alertRes || !alertRes.ok) {
      return res.status(503).json({ error: 'Could not save field tip right now. Try again shortly.' });
    }

    try {
      await recordAuditEvent({
        action: 'tech_field_tip_flagged',
        actor_type: 'technician',
        actor_id: req.technicianId,
        resource_type: 'tech_field_tip',
        resource_id: flagId,
        metadata: { kind, label, serviceId },
      });
    } catch (err) {
      logger.warn(`[tech-sos] field-flag audit log failed: ${err.message}`);
    }

    return res.status(201).json({ ok: true, flagId, kind, label, recordedAt });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
module.exports.SOS_CATEGORIES = SOS_CATEGORIES;
module.exports.FIELD_FLAG_KINDS = FIELD_FLAG_KINDS;
