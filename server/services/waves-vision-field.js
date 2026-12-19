/**
 * Waves Vision Phase 1 Field Shield & Training Helpers ($0/mo, read-only queries).
 */
const { redactAccessCodes } = require('./context-aggregator');
const { resolveVisitPropertyScope, sameResolvedProperty } = require('./service-report/visit-property-scope');
const { addETDays, etDateString } = require('../utils/datetime-et');

const CALLBACK_NOTE_RE = /\b(re-?service|callback|return visit|complaint|still seeing|issue)\b/i;
const RESERVICE_KEY_RE = /re_?service|callback/i;
const PHONE_RE = /\b(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b/g;

const cleanText = (raw, maxLen = 180) => String(raw || '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
const redactForVoice = (raw, maxLen = 140) => redactAccessCodes(String(raw || '').replace(/\s+/g, ' ').trim()).replace(PHONE_RE, '[redacted]').slice(0, maxLen);

function dateLabel(val) {
  if (typeof val === 'string') return val.slice(0, 10);
  if (val instanceof Date && !Number.isNaN(val.getTime())) return val.toISOString().slice(0, 10);
  return null;
}

function parseJsonObj(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return {};
  try { return JSON.parse(raw) || {}; } catch { return {}; }
}

function isCallbackVisit(visit, issuePhotos) {
  const svcData = parseJsonObj(visit.service_data);
  const completedKey = String(svcData.completedServiceKey || '');
  return Boolean(
    visit.visit_is_callback
    || visit.record_is_callback
    || RESERVICE_KEY_RE.test(completedKey)
    || CALLBACK_NOTE_RE.test(`${visit.notes || ''} ${visit.technician_notes || ''}`)
    || issuePhotos.some((p) => p.service_record_id === visit.service_record_id && p.photo_type === 'issue'),
  );
}

async function fetchPriorIssuePhotos(conn, priorVisits) {
  const recordIds = priorVisits.map((v) => v.service_record_id).filter(Boolean);
  if (!recordIds.length) return [];
  const rows = await conn('service_photos')
    .whereIn('service_record_id', recordIds)
    .whereIn('photo_type', ['issue', 'before'])
    .orderBy('captured_at', 'desc')
    .select('id', 'service_record_id', 'photo_type', 'caption', 'captured_at');
  return rows || [];
}

async function filterVisitsToStopProperty(conn, stop, visits) {
  const caches = { propertyById: new Map(), estimateById: new Map() };
  const stopScope = await resolveVisitPropertyScope(stop, conn, caches);
  if (stopScope.hasEvidence && !stopScope.key) return [];
  const scopes = await Promise.all(visits.map((v) => resolveVisitPropertyScope(v, conn, caches)));
  return visits.filter((_, i) => (stopScope.key ? (scopes[i].key && sameResolvedProperty(stopScope.key, scopes[i].key)) : !scopes[i].hasEvidence));
}

function formatCallbackAnchorResponse(callbackVisit, anchorPhotos, hasAfterProof) {
  const anchorDate = dateLabel(callbackVisit && callbackVisit.scheduled_date);
  const rawSummary = (callbackVisit && (callbackVisit.notes || callbackVisit.technician_notes))
    || (anchorPhotos[0] && anchorPhotos[0].caption)
    || 'Prior issue noted';
  const summary = redactForVoice(rawSummary, 140);
  const priorPhotos = anchorPhotos.slice(0, 4).map((p) => ({
    id: p.id, photoType: p.photo_type, caption: redactForVoice(p.caption, 140), capturedAt: p.captured_at || null,
  }));
  const photoLines = priorPhotos.length
    ? priorPhotos.map((p) => `Photo anchor (${p.photoType}): ${p.caption || 'Review photo on visit card'}.`)
    : ['No prior photo attached; take a clear after-photo of the treated spot.'];
  const afterLine = hasAfterProof
    ? 'Callback after-proof photo is staged for this stop.'
    : 'Reminder: capture a matching after-proof photo before leaving.';
  return {
    hasPriorCallback: true,
    historyUnavailable: false,
    priorVisitDate: anchorDate,
    priorPhotos,
    requiresAfterPhotoWarning: !hasAfterProof,
    lines: [`Prior callback/issue${anchorDate ? ` (${anchorDate})` : ''}: ${summary}.`, ...photoLines, afterLine],
  };
}

async function buildCallbackPhotoAnchor(conn, stop) {
  if (!conn || !stop || !stop.customer_id) {
    return { hasPriorCallback: false, historyUnavailable: false, priorPhotos: [], requiresAfterPhotoWarning: false, lines: ['No prior callback photos on file for this stop.'] };
  }
  try {
    const priorVisits = (await conn('scheduled_services')
      .leftJoin('service_records', 'service_records.scheduled_service_id', 'scheduled_services.id')
      .where('scheduled_services.customer_id', stop.customer_id)
      .whereNot('scheduled_services.id', stop.id)
      .where('scheduled_services.status', 'completed')
      .orderBy('scheduled_services.scheduled_date', 'desc')
      .limit(6)
      .select(
        'scheduled_services.id as visit_id',
        'scheduled_services.scheduled_date',
        'scheduled_services.service_type',
        'scheduled_services.notes',
        'scheduled_services.is_callback as visit_is_callback',
        'scheduled_services.property_id', 'scheduled_services.source_estimate_id', 'scheduled_services.service_address_line1', 'scheduled_services.service_address_line2', 'scheduled_services.service_address_city', 'scheduled_services.service_address_zip',
        'service_records.id as service_record_id',
        'service_records.is_callback as record_is_callback',
        'service_records.service_data',
        'service_records.technician_notes',
      )) || [];

    const scopedVisits = await filterVisitsToStopProperty(conn, stop, priorVisits);
    const allPhotos = await fetchPriorIssuePhotos(conn, scopedVisits);
    const callbackVisit = scopedVisits.find((v) => isCallbackVisit(v, allPhotos));
    const issueOnlyPhotos = allPhotos.filter((p) => p.photo_type === 'issue');
    if (!callbackVisit && !issueOnlyPhotos.length) {
      return { hasPriorCallback: false, historyUnavailable: false, priorPhotos: [], requiresAfterPhotoWarning: false, lines: ['No prior callback or issue photos on file for this property.'] };
    }
    const anchorPhotos = callbackVisit
      ? allPhotos.filter((p) => p.service_record_id === callbackVisit.service_record_id)
      : issueOnlyPhotos;
    const afterStaged = await conn('scheduled_service_photo_staging')
      .where({ scheduled_service_id: stop.id, photo_type: 'after' })
      .count('* as count')
      .first();
    return formatCallbackAnchorResponse(callbackVisit, anchorPhotos, Number(afterStaged && afterStaged.count) > 0);
  } catch {
    return {
      hasPriorCallback: false,
      historyUnavailable: true,
      priorPhotos: [],
      requiresAfterPhotoWarning: false,
      lines: ['Callback history could not be read. Check the visit brief before leaving.'],
    };
  }
}

async function listPovTrainingStandards(conn, { serviceType = null, limit = 20 } = {}) {
  const safeLimit = Math.min(50, Math.max(1, Number(limit) || 20));
  const filterType = serviceType ? String(serviceType).trim().toLowerCase() : null;
  const rows = (await conn('audit_log')
    .where('action', 'tech_field_tip_flagged')
    .orderBy('created_at', 'desc')
    .limit(120)
    .select('id', 'resource_id', 'metadata', 'created_at')) || [];

  return rows
    .map((r) => ({ row: r, meta: parseJsonObj(r.metadata) }))
    .filter(({ meta }) => meta.kind === 'pov_training')
    .map(({ row, meta }) => ({
      id: row.resource_id || row.id,
      serviceType: cleanText(meta.serviceType || 'general', 40).toLowerCase(),
      photoMediaId: meta.photoMediaId || null,
      title: cleanText(meta.label || 'POV Training Standard', 80),
      note: cleanText(meta.note || '', 180),
      createdAt: row.created_at || null,
    }))
    .filter((item) => !filterType || item.serviceType === filterType)
    .slice(0, safeLimit);
}

function deterministicScore(id, seed) {
  const str = `${seed}:${id}`;
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

async function pickRandomAuditStops(conn, { technicianId, count = 3, days = 7, seed = null } = {}) {
  if (!technicianId) return [];
  const safeCount = Math.min(10, Math.max(1, Number(count) || 3));
  const since = etDateString(addETDays(new Date(), -Math.max(1, Number(days) || 7)));
  const rows = (await conn('scheduled_services')
    .leftJoin('service_records', 'service_records.scheduled_service_id', 'scheduled_services.id')
    .where('scheduled_services.technician_id', technicianId)
    .where('scheduled_services.status', 'completed')
    .where('scheduled_services.scheduled_date', '>=', since)
    .orderBy('scheduled_services.scheduled_date', 'desc')
    .limit(40)
    .select('scheduled_services.id', 'scheduled_services.scheduled_date', 'scheduled_services.service_type', 'service_records.id as service_record_id', 'service_records.technician_notes')) || [];

  const salt = seed != null ? String(seed) : etDateString(new Date());
  const picked = [...rows].sort((a, b) => deterministicScore(a.id, salt) - deterministicScore(b.id, salt)).slice(0, safeCount);
  const recIds = picked.map((p) => p.service_record_id).filter(Boolean);
  const photoRows = recIds.length
    ? ((await conn('service_photos').whereIn('service_record_id', recIds).select('id', 'service_record_id', 'photo_type', 'caption')) || [])
    : [];

  return picked.map((stop) => {
    const photos = photoRows.filter((p) => p.service_record_id === stop.service_record_id);
    return {
      visitId: stop.id,
      scheduledDate: dateLabel(stop.scheduled_date),
      serviceType: stop.service_type || 'pest',
      noteExcerpt: cleanText(stop.technician_notes, 160),
      photoCount: photos.length,
      hasDamageShield: photos.some((p) => /damage shield/i.test(String(p.caption || ''))),
    };
  });
}

module.exports = { buildCallbackPhotoAnchor, listPovTrainingStandards, pickRandomAuditStops };
