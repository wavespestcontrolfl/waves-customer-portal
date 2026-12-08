/**
 * Wave 1 Field AI routes (/api/admin/field-ai):
 * - GET  /unconfirmed-grass-lawns       (admin only)
 * - POST /confirm-grass/:customerId     (admin only)
 * - GET  /scoreboard                    (admin only)
 * - GET  /flag-photo/:flagId            (admin only; returns signed S3 photo JSON)
 * - POST /saw-something                 (tech scoped to own visit, or admin)
 */
const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const db = require('../models/db');
const { adminAuthenticate, requireAdmin, requireTechOrAdmin } = require('../middleware/admin-auth');
const { recordOwnerAlert } = require('../services/owner-alerts');
const { recordAuditEvent } = require('../services/audit-log');
const {
  SAW_SOMETHING_TAGS, parseAndUploadFlagPhoto, resolveFlagPhotoViewUrl, listUnconfirmedGrassLawns, confirmLawnGrassType, getWeeklyScoreboard,
} = require('../services/field-ai-wave1');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const cleanText = (v, max) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, max);
const safeAlertPart = (v, max) => cleanText(String(v || '').replace(/[!_]/g, ' '), max);

router.use(adminAuthenticate);

router.get('/unconfirmed-grass-lawns', requireAdmin, async (_req, res, next) => {
  try { return res.json(await listUnconfirmedGrassLawns()); } catch (err) { return next(err); }
});

router.post('/confirm-grass/:customerId', requireAdmin, async (req, res, next) => {
  try {
    const customerId = String(req.params.customerId || '').trim();
    if (!UUID_RE.test(customerId)) return res.status(400).json({ error: 'Invalid customerId' });
    const body = req.body || {};
    const grassType = String(body.grassType || '').trim().toLowerCase();
    const hasConfirmedAsOf = Object.hasOwn(body, 'confirmedAsOf') || Object.hasOwn(body, 'confirmed_as_of');
    const confirmedAsOf = body.confirmedAsOf ?? body.confirmed_as_of ?? null;
    const saved = await confirmLawnGrassType({
      customerId, grassType, actorId: req.adminUser?.id || req.technicianId, confirmedAsOf, hasConfirmedAsOf,
    });
    return res.json({ ok: true, ...saved });
  } catch (err) {
    return err.statusCode ? res.status(err.statusCode).json({ error: err.message }) : next(err);
  }
});

router.get('/scoreboard', requireAdmin, async (req, res, next) => {
  try {
    const technicianId = UUID_RE.test(String(req.query.technicianId || '')) ? String(req.query.technicianId) : null;
    return res.json(await getWeeklyScoreboard({ asOfDate: req.query.date, technicianId }));
  } catch (err) { return next(err); }
});

router.get('/flag-photo/:flagId', requireAdmin, async (req, res, next) => {
  try {
    const flagId = String(req.params.flagId || '').trim();
    if (!UUID_RE.test(flagId)) return res.status(400).json({ error: 'Invalid flagId' });
    const photo = await resolveFlagPhotoViewUrl(flagId);
    if (!photo) return res.status(404).json({ error: 'Flag photo not found' });
    return res.json({ ok: true, ...photo });
  } catch (err) { return next(err); }
});

async function loadAuthorizedVisit(req, serviceId) {
  if (!serviceId) return req.techRole === 'technician' ? { error: 'serviceId is required for technician flags', status: 400 } : { visit: null };
  if (!UUID_RE.test(serviceId)) return { error: 'Invalid serviceId', status: 400 };
  const visit = await db('scheduled_services as ss')
    .leftJoin('customers as c', 'c.id', 'ss.customer_id')
    .where('ss.id', serviceId)
    .first('ss.id', 'ss.customer_id', 'ss.technician_id', 'ss.service_type', 'ss.scheduled_date', 'c.first_name', 'c.last_name');
  if (!visit) return { error: 'Visit not found', status: 404 };
  if (req.techRole === 'technician' && String(visit.technician_id || '') !== String(req.technicianId || '')) {
    return { error: 'You can only flag issues on your own assigned visits', status: 403 };
  }
  return { visit };
}

function actorInfo(req) {
  return {
    isTech: req.techRole === 'technician',
    name: cleanText(req.technician?.name || req.adminUser?.name || 'Technician', 60),
    id: req.technicianId || req.adminUser?.id || null,
  };
}

function alertCopy({ spec, actorName, custName, note, hasPhoto }) {
  const suffix = custName ? ` for ${custName}` : '';
  const lower = spec.label.toLowerCase();
  const action = cleanText(spec.needsOwnerApproval ? `approve unpaid recheck${suffix}` : `review ${lower} flag${suffix}`, 46);
  const why = spec.needsOwnerApproval
    ? 'Unpaid recheck flagged on site and needs owner approval before booking.'
    : `${actorName} flagged ${lower} on site for a quote follow-up.`;
  const atPart = custName ? ` at ${custName}` : '';
  const notePart = note ? `: ${note}` : '';
  const photoPart = hasPhoto ? ' (Photo attached)' : '';
  return { action, why, text: `${spec.label} flagged by ${actorName}${atPart}${notePart}${photoPart}` };
}

function visitScheduleLink(visitId, serviceDate) {
  if (!visitId) return '/admin/schedule';
  const params = new URLSearchParams();
  if (serviceDate) params.set('date', serviceDate);
  params.set('appointment', visitId);
  return `/admin/schedule?${params.toString()}`;
}

function formatServiceDate(raw) {
  if (!raw) return null;
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) return raw.toISOString().slice(0, 10);
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(raw));
  return m ? m[1] : null;
}

function buildAlertPayload({ tag, spec, visit, techName, techId, note, flagId, photoS3Key }) {
  const custName = visit ? safeAlertPart([visit.first_name, visit.last_name].filter(Boolean).join(' '), 30) : '';
  const actorName = safeAlertPart(techName, 30) || 'Technician';
  const visitId = visit ? visit.id : null;
  const serviceDate = visit ? formatServiceDate(visit.scheduled_date) : null;
  const photoViewPath = photoS3Key ? `/admin/compliance?tab=field-ai&flagPhoto=${encodeURIComponent(flagId)}` : null;
  const copy = alertCopy({ spec, actorName, custName, note, hasPhoto: Boolean(photoViewPath) });
  return {
    ...copy,
    link: photoViewPath || visitScheduleLink(visitId, serviceDate),
    subject: visitId ? { type: 'visit', id: visitId } : { type: 'check', id: flagId },
    dedupeKey: `owner-alert:tech-saw-something:${flagId}`, itemKeys: [flagId],
    metadata: {
      flagId, tag, label: spec.label, needsOwnerApproval: spec.needsOwnerApproval,
      serviceId: visitId, serviceDate, customerId: visit ? visit.customer_id : null,
      technicianId: techId, photoS3Key, photoViewPath, note: note || null,
    },
  };
}

function deriveFlagId({ clientFlagId, actorId, visitId }) {
  if (!UUID_RE.test(String(clientFlagId || ''))) return crypto.randomUUID();
  const hash = crypto.createHash('sha256').update(`${actorId || ''}:${visitId || ''}:${clientFlagId.toLowerCase()}`).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

async function handleSawSomething(req, res, next) {
  try {
    const body = req.body || {};
    const tag = String(body.tag || '').trim().toLowerCase();
    const spec = Object.hasOwn(SAW_SOMETHING_TAGS, tag) ? SAW_SOMETHING_TAGS[tag] : null;
    if (!spec) return res.status(400).json({ error: 'Unknown tag' });
    const { visit, error, status } = await loadAuthorizedVisit(req, cleanText(body.serviceId, 60));
    if (error) return res.status(status).json({ error });

    const note = cleanText(body.note, 400);
    const actor = actorInfo(req);
    const visitId = visit ? visit.id : null;
    const flagId = deriveFlagId({ clientFlagId: body.clientFlagId, actorId: actor.id, visitId });
    const photoS3Key = await parseAndUploadFlagPhoto(flagId, body.photoDataUrl);
    const payload = buildAlertPayload({ tag, spec, visit, techName: actor.name, techId: actor.id, note, flagId, photoS3Key });
    const alertRes = await recordOwnerAlert('tech-saw-something', payload);
    if (!alertRes?.ok) return res.status(503).json({ error: 'Could not save office card right now.' });
    await recordAuditEvent({
      action: 'tech_saw_something_flagged', actor_type: actor.isTech ? 'technician' : 'admin',
      actor_id: actor.id, resource_type: visitId ? 'scheduled_service' : 'field_flag',
      resource_id: visitId || flagId,
      metadata: {
        flagId, tag, needsOwnerApproval: spec.needsOwnerApproval,
        serviceId: visitId, serviceDate: payload.metadata.serviceDate, note: note || null, photoS3Key, hasPhoto: Boolean(photoS3Key),
      },
    }).catch(() => {});

    return res.status(201).json({ ok: true, flagId, tag, label: spec.label, needsOwnerApproval: spec.needsOwnerApproval, hasPhoto: Boolean(photoS3Key), photoViewPath: payload.metadata.photoViewPath });
  } catch (err) {
    return err.statusCode ? res.status(err.statusCode).json({ error: err.message }) : next(err);
  }
}

router.post('/saw-something', requireTechOrAdmin, handleSawSomething);

module.exports = router;
