// server/services/staged-service-completion.js
//
// Phase 1B Part 2: 60-second server-held Undo Send + Auto-Billing Hold
// (GATE_FAST_COMPLETE_UNDO_SEND) and 30-day Tech #2 preview guard.
//
// While a staged row sits in `pending`:
// - Zero SMS, emails, invoices, or Stripe auto-charges fire.
// - Technician may tap Undo / Edit (atomic pending/failed -> cancelled, bound by stageId)
//   or Send now (pending -> committing, bound by stageId).
// - Once 60s elapses, the 5s sweep claims due rows with FOR UPDATE SKIP LOCKED and calls
//   completeScheduledService passing top-level capturedCompletedAt so exact closeout timestamps hold.
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const db = require('../models/db');
const logger = require('./logger');
const { raiseAdminAlert, breaksAlertRules, cutAtWord } = require('./admin-alert-compose');
const { completionStatusForService } = require('./completion-attempts');
const { detectServiceLine } = require('./service-report/service-line-configs');
const { dateOnlyString, diffDateOnlyDays, validDateOnly } = require('../utils/date-only');
const { etDateString } = require('../utils/datetime-et');

const TABLE = 'staged_service_completions';
const UNDO_HOLD_SECONDS = 60;
const PREVIEW_GUARD_DAYS = 30;
const STALE_COMMITTING_MS = 120 * 1000;
const COMPLETED_OR_CANCELLED = new Set(['completed', 'cancelled']);

function isUndoSendGateLive() {
  const gates = require('../config/feature-gates');
  return gates.fastCompleteUndoSendLive();
}

function isOneTapSendGateLive() {
  const gates = require('../config/feature-gates');
  return gates.fastCompleteOneTapSendLive();
}

function parseJsonObject(value) {
  if (!value) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function parseJsonOrNull(value) {
  if (value == null) return null;
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function canonicalJsonValue(value) {
  if (Array.isArray(value)) return value.map(canonicalJsonValue);
  if (value && typeof value === 'object') {
    return Object.keys(value)
      .sort()
      .reduce((acc, key) => {
        acc[key] = canonicalJsonValue(value[key]);
        return acc;
      }, {});
  }
  return value;
}

function canonicalJsonString(value) {
  const normalized = value === undefined ? {} : JSON.parse(JSON.stringify(value));
  return JSON.stringify(canonicalJsonValue(normalized));
}

function payloadDigest(body) {
  return createHash('sha256').update(canonicalJsonString(body || {})).digest('hex');
}

function extractPayloadDigest(payloadJson) {
  const parsed = parseJsonOrNull(payloadJson);
  if (typeof parsed?.bodyDigest === 'string' && parsed.bodyDigest) return parsed.bodyDigest;
  return payloadDigest(parsed?.body || {});
}

function normalizeStageIdempotencyKey(idempotencyKey, body) {
  const fromArg = idempotencyKey != null ? String(idempotencyKey).trim() : '';
  const fromBody = body?.idempotencyKey != null ? String(body.idempotencyKey).trim() : '';
  const raw = fromArg || fromBody;
  const generated = `staged_${Date.now()}_${randomBytes(8).toString('hex')}`;
  return {
    explicit: Boolean(raw),
    key: String(raw || generated).trim().slice(0, 120),
  };
}

function serializeStagedRow(row) {
  if (!row) return null;
  const result = parseJsonOrNull(row.result_json);
  const submittedBody = row.status !== 'committed' ? (parseJsonOrNull(row.payload_json)?.body || null) : null;
  return {
    id: row.id,
    scheduledServiceId: row.scheduled_service_id,
    serviceLine: row.service_line,
    status: row.status,
    idempotencyKey: row.idempotency_key || null,
    capturedCompletedAt: row.captured_completed_at ? new Date(row.captured_completed_at).toISOString() : null,
    sendAfter: row.send_after ? new Date(row.send_after).toISOString() : null,
    committedAt: row.committed_at ? new Date(row.committed_at).toISOString() : null,
    cancelledAt: row.cancelled_at ? new Date(row.cancelled_at).toISOString() : null,
    failedAt: row.failed_at ? new Date(row.failed_at).toISOString() : null,
    lastError: row.last_error || null,
    serviceRecordId: row.service_record_id || null,
    resultStatus: row.result_status ?? null,
    ...(result ? { result } : {}),
    ...(submittedBody ? { submittedBody } : {}),
  };
}

function toEtDateYmd(value) {
  if (!value) return null;
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : etDateString(parsed);
}

/**
 * Returns true when a technician is still in their first 30 days and must
 * retain the full preview/review check instead of direct-send skip.
 * Admins bypass immediately; missing or unparseable tenure fails closed (true).
 */
function isTechnicianInPreviewGuard(tech, now = new Date()) {
  const role = String(tech?.role || tech?.techRole || '').trim().toLowerCase();
  if (role === 'admin') return false;

  const startYmd = dateOnlyString(tech?.hire_date) || toEtDateYmd(tech?.created_at);
  const todayYmd = toEtDateYmd(now);
  if (!validDateOnly(startYmd) || !validDateOnly(todayYmd)) return true;

  const days = diffDateOnlyDays(startYmd, todayYmd);
  return days == null || days < PREVIEW_GUARD_DAYS;
}

async function resolveTechForPreviewGuard({ knex, technicianId, techRole, technician }) {
  if (String(techRole || '').trim().toLowerCase() === 'admin') return { role: 'admin' };
  if (technician && (technician.hire_date !== undefined || technician.role === 'admin')) return technician;
  if (!technicianId) return { role: techRole || 'technician' };
  const row = await knex('technicians')
    .where({ id: technicianId })
    .first('id', 'role', 'hire_date', 'created_at')
    .catch(() => null);
  return row || { role: techRole || 'technician' };
}

async function loadActiveOrRecentStagedRow({ knex = db, scheduledServiceId }) {
  const active = await knex(TABLE)
    .where({ scheduled_service_id: scheduledServiceId })
    .whereIn('status', ['pending', 'committing'])
    .orderBy('created_at', 'desc')
    .first();
  if (active) return active;

  return knex(TABLE)
    .where({ scheduled_service_id: scheduledServiceId })
    .whereIn('status', ['failed', 'committed'])
    .orderBy('created_at', 'desc')
    .first();
}

async function hasAnyStagedRow({ knex = db, scheduledServiceId }) {
  try {
    const row = await knex(TABLE).where({ scheduled_service_id: scheduledServiceId }).first('id');
    return Boolean(row?.id);
  } catch (err) {
    if (err?.code === '42P01') return false;
    throw err;
  }
}

async function loadPendingStageForContext(knex, scheduledServiceId) {
  try {
    return await knex(TABLE)
      .where({ scheduled_service_id: scheduledServiceId })
      .whereIn('status', ['pending', 'committing', 'failed'])
      .orderBy('created_at', 'desc')
      .first();
  } catch {
    return null;
  }
}

function serializeStagedHoldSummary(row) {
  if (!row) return null;
  return {
    id: row.id,
    scheduledServiceId: row.scheduled_service_id,
    serviceLine: row.service_line || null,
    status: row.status,
    idempotencyKey: row.idempotency_key || null,
    sendAfter: row.send_after ? new Date(row.send_after).toISOString() : null,
    lastError: row.last_error || null,
  };
}

async function loadActiveStagedHoldsByServiceId(knex = db, serviceIds = []) {
  const ids = [...new Set((Array.isArray(serviceIds) ? serviceIds : []).filter(Boolean).map(String))];
  const map = new Map();
  if (!ids.length) return map;
  try {
    const rows = await knex(TABLE)
      .whereIn('scheduled_service_id', ids)
      .whereIn('status', ['pending', 'committing', 'failed'])
      .orderBy('created_at', 'desc')
      .select('id', 'scheduled_service_id', 'service_line', 'status', 'idempotency_key', 'send_after', 'last_error');
    for (const row of Array.isArray(rows) ? rows : []) {
      const key = String(row.scheduled_service_id);
      if (!map.has(key)) map.set(key, serializeStagedHoldSummary(row));
    }
  } catch (err) {
    if (err?.code !== '42P01') {
      logger.warn(`[staged-complete] batch active hold lookup failed: ${err?.message || err}`);
    }
  }
  return map;
}

function oneTapContextProps(gateLive, directAllowed) {
  return gateLive && isOneTapSendGateLive() && directAllowed ? { oneTapSend: true } : {};
}

async function undoSendContextField(knex, contextOrService, req, explicitServiceLine = null, now = new Date()) {
  const gateLive = isUndoSendGateLive();
  const hasEligibleFlag = contextOrService && Object.prototype.hasOwnProperty.call(contextOrService, 'eligible');
  const service = hasEligibleFlag ? contextOrService.service : contextOrService;
  if (!service?.id) return {};

  const pendingRow = await loadPendingStageForContext(knex, service.id);
  const visitEligible = !hasEligibleFlag || contextOrService.eligible === true;
  if (!pendingRow && (!gateLive || !visitEligible)) return {};

  const tech = await resolveTechForPreviewGuard({
    knex,
    technicianId: req?.technicianId || null,
    techRole: req?.techRole || null,
    technician: req?.technician || null,
  });
  const directAllowed = !isTechnicianInPreviewGuard(tech, now);

  return {
    undoSend: {
      enabled: gateLive || Boolean(pendingRow),
      acceptNew: gateLive,
      holdSeconds: UNDO_HOLD_SECONDS,
      directAllowed,
      ...oneTapContextProps(gateLive, directAllowed),
      serviceLine: explicitServiceLine || detectServiceLine(service.serviceType || ''),
      pending: serializeStagedRow(pendingRow),
    },
  };
}

function isUniqueViolation(err) {
  return err?.code === '23505' || String(err?.message || '').includes('staged_service_completions_active_uniq');
}

async function handleStageConflict({ knex, scheduledServiceId, idempotencyKey, explicitKey = false, body = {} }) {
  const existing = await knex(TABLE)
    .where({ scheduled_service_id: scheduledServiceId })
    .whereIn('status', ['pending', 'committing'])
    .first();
  if (!existing) {
    return { status: 409, body: { error: 'Another completion attempt just finished. Reload this job.', code: 'completion_already_staged' } };
  }
  if (explicitKey && idempotencyKey && existing.idempotency_key === idempotencyKey) {
    if (extractPayloadDigest(existing.payload_json) !== payloadDigest(body || {})) {
      return {
        status: 409,
        body: {
          error: 'This completion key was already submitted with different report details.',
          code: 'idempotency_payload_mismatch',
          staged: serializeStagedRow(existing),
        },
      };
    }
    return { status: 200, body: { ok: true, staged: serializeStagedRow(existing), replayed: true } };
  }
  return {
    status: 409,
    body: {
      error: 'This closeout is already queued to send.',
      code: 'completion_already_staged',
      staged: serializeStagedRow(existing),
    },
  };
}

function buildStagedInsertRow({ scheduledServiceId, svc, actor, serviceLine, body, effectiveIdemKey, now }) {
  const line = serviceLine || detectServiceLine(svc.service_type || '') || 'pest';
  const capturedAt = now instanceof Date ? now : new Date(now);
  const sendAfter = new Date(capturedAt.getTime() + UNDO_HOLD_SECONDS * 1000);
  const cleanBody = body && typeof body === 'object' ? body : {};
  const storedPayload = {
    body: cleanBody,
    bodyDigest: payloadDigest(cleanBody),
    actor: {
      techRole: actor?.techRole || 'technician',
      technicianId: actor?.technicianId || null,
    },
    idempotencyKey: effectiveIdemKey,
  };
  return {
    scheduled_service_id: scheduledServiceId,
    technician_id: svc.technician_id || actor?.technicianId || null,
    created_by_technician_id: actor?.technicianId || null,
    service_line: line,
    status: 'pending',
    idempotency_key: effectiveIdemKey,
    payload_json: JSON.stringify(storedPayload),
    captured_completed_at: capturedAt,
    send_after: sendAfter,
  };
}

async function insertStagedSafe({ knex, insertRow }) {
  const query = knex(TABLE).insert(insertRow);
  if (typeof query.onConflict === 'function') {
    const rows = await query.onConflict().ignore().returning('*');
    return Array.isArray(rows) ? rows[0] || null : null;
  }
  const rows = await query.returning('*');
  return Array.isArray(rows) ? rows[0] || null : null;
}

async function replayExistingByKey({ knex, scheduledServiceId, idempotencyKey, body }) {
  if (!idempotencyKey) return null;
  const existing = await knex(TABLE)
    .where({ scheduled_service_id: scheduledServiceId, idempotency_key: idempotencyKey })
    .whereIn('status', ['pending', 'committing', 'committed', 'cancelled'])
    .orderBy('created_at', 'desc')
    .first()
    .catch(() => null);
  if (!existing) return null;
  if (extractPayloadDigest(existing.payload_json) !== payloadDigest(body || {})) {
    return {
      status: 409,
      body: {
        error: 'This completion key was already submitted with different report details.',
        code: 'idempotency_payload_mismatch',
        staged: serializeStagedRow(existing),
      },
    };
  }
  if (existing.status === 'cancelled') {
    return {
      status: 409,
      body: {
        error: 'This held closeout was already cancelled.',
        code: 'stage_cancelled',
        staged: serializeStagedRow(existing),
      },
    };
  }
  return { status: 200, body: { ok: true, staged: serializeStagedRow(existing), replayed: true } };
}

function actorAssignedToService(actor, svc) {
  const role = String(actor?.techRole || '').trim().toLowerCase();
  if (role === 'admin') return true;
  if (role !== 'technician') return false;
  const actorTechId = actor?.technicianId ? String(actor.technicianId) : '';
  const assignedId = svc?.technician_id ? String(svc.technician_id) : '';
  return Boolean(actorTechId && assignedId && actorTechId === assignedId);
}

async function insertOrHandleStageConflict({ trx, scheduledServiceId, insertRow, keyInfo, body }) {
  try {
    const inserted = await insertStagedSafe({ knex: trx, insertRow });
    if (!inserted) {
      return handleStageConflict({
        knex: trx,
        scheduledServiceId,
        idempotencyKey: keyInfo.key,
        explicitKey: keyInfo.explicit,
        body,
      });
    }
    return { status: 201, body: { ok: true, staged: serializeStagedRow(inserted) } };
  } catch (err) {
    if (isUniqueViolation(err)) {
      return handleStageConflict({
        knex: trx,
        scheduledServiceId,
        idempotencyKey: keyInfo.key,
        explicitKey: keyInfo.explicit,
        body,
      });
    }
    throw err;
  }
}

async function resolveLiveAttemptConflict({ trx, scheduledServiceId, svc, keyInfo, serviceLine }) {
  if (String(svc.status || '').toLowerCase() === 'cancelled') return null;
  const liveAttempt = await trx('service_completion_attempts')
    .where({ service_id: scheduledServiceId })
    .whereIn('status', ['pending', 'side_effects_pending', 'side_effects_running', 'succeeded'])
    .first('id', 'status', 'idempotency_key');
  if (!liveAttempt) return null;
  if (keyInfo.explicit && liveAttempt.idempotency_key && liveAttempt.idempotency_key === keyInfo.key) {
    return {
      resumeDirectAttempt: true,
      effectiveIdemKey: keyInfo.key,
      serviceLine: serviceLine || detectServiceLine(svc?.service_type || ''),
    };
  }
  const code = liveAttempt.status === 'succeeded' ? 'service_already_completed' : 'service_completion_pending';
  const error = liveAttempt.status === 'succeeded'
    ? 'This service is already completed.'
    : 'Completion already pending for this service.';
  return { result: { status: 409, body: { error, code } } };
}

async function runResumeDirectAttempt({ commitFn, scheduledServiceId, body, actor, txRes }) {
  const direct = await commitFn({
    serviceId: scheduledServiceId,
    body,
    actor,
    idempotencyKey: txRes.effectiveIdemKey,
  });
  if (direct && direct.status >= 200 && direct.status < 300) {
    const directBody = direct.body || { success: true };
    return {
      status: 200,
      body: {
        ok: true,
        replayed: true,
        staged: {
          id: null,
          scheduledServiceId,
          serviceLine: txRes.serviceLine || null,
          status: 'committed',
          idempotencyKey: txRes.effectiveIdemKey,
          serviceRecordId: directBody.serviceRecordId || null,
          resultStatus: direct.status,
          result: directBody,
        },
      },
    };
  }
  return { status: direct?.status || 500, body: direct?.body || { error: 'Completion recovery failed.' } };
}

async function validateOneTapAutoReportRequest({ trx, actor, body, now }) {
  if (!body || body.autoGenerateReport !== true) return null;
  if (!isOneTapSendGateLive()) {
    return { status: 404, body: { enabled: false, error: 'One-tap closeout send is not enabled.', code: 'one_tap_send_disabled' } };
  }
  const tech = await resolveTechForPreviewGuard({
    knex: trx,
    technicianId: actor?.technicianId || null,
    techRole: actor?.techRole || null,
    technician: actor?.technician || null,
  });
  if (isTechnicianInPreviewGuard(tech, now)) {
    return { status: 403, body: { error: 'Preview the report before sending during your first 30 days.', code: 'preview_guard_required' } };
  }
  const autoCtx = body.autoReportContext && typeof body.autoReportContext === 'object' ? body.autoReportContext : {};
  if (!require('./staged-auto-report').isAutoReportModeAllowed(autoCtx.mode, autoCtx.lane)) {
    return { status: 400, body: { error: 'This visit requires previewing the report before sending.', code: 'one_tap_unsupported_mode' } };
  }
  return null;
}

async function runStageInsideTransaction({ trx, scheduledServiceId, actor, serviceLine, body, idempotencyKey, now }) {
  if (typeof trx.raw === 'function') {
    await require('./visit-groups').lockStopForRow(trx, scheduledServiceId);
  }
  const svc = await trx('scheduled_services')
    .where({ id: scheduledServiceId })
    .first('id', 'status', 'technician_id', 'service_type');
  if (!svc) {
    return { status: 404, body: { error: 'Service not found', code: 'not_found' } };
  }
  if (!actorAssignedToService(actor, svc)) {
    return { status: 403, body: { error: 'Not assigned to this service', code: 'service_not_assigned' } };
  }
  const oneTapRefusal = await validateOneTapAutoReportRequest({ trx, actor, body, now });
  if (oneTapRefusal) return oneTapRefusal;
  const keyInfo = normalizeStageIdempotencyKey(idempotencyKey, body);
  const replay = keyInfo.explicit
    ? await replayExistingByKey({
      knex: trx,
      scheduledServiceId,
      idempotencyKey: keyInfo.key,
      body,
    })
    : null;
  if (replay) return replay;

  const liveAttemptRes = await resolveLiveAttemptConflict({ trx, scheduledServiceId, svc, keyInfo, serviceLine });
  if (liveAttemptRes?.resumeDirectAttempt) return liveAttemptRes;

  if (COMPLETED_OR_CANCELLED.has(String(svc.status || '').toLowerCase())) {
    const code = svc.status === 'cancelled' ? 'service_cancelled' : 'service_already_completed';
    return { status: 409, body: { error: `This service is already ${svc.status}.`, code } };
  }
  if (liveAttemptRes?.result) return liveAttemptRes.result;

  const insertRow = buildStagedInsertRow({
    scheduledServiceId, svc, actor, serviceLine, body, effectiveIdemKey: keyInfo.key, now,
  });
  return insertOrHandleStageConflict({ trx, scheduledServiceId, insertRow, keyInfo, body });
}

async function runStageWithRetry(knex, work) {
  if (typeof knex.transaction !== 'function') return work(knex);
  for (let lockAttempt = 0; lockAttempt < 3; lockAttempt += 1) {
    try {
      return await knex.transaction(work);
    } catch (err) {
      if (err?.code === 'VISIT_STOP_MOVED' && lockAttempt < 2) continue;
      throw err;
    }
  }
  return knex.transaction(work);
}

async function stageServiceCompletion({
  knex = db,
  scheduledServiceId,
  actor = {},
  serviceLine = null,
  body = {},
  idempotencyKey = null,
  commitFn = defaultCommitFn,
  now = new Date(),
} = {}) {
  const work = (trx) => runStageInsideTransaction({
    trx, scheduledServiceId, actor, serviceLine, body, idempotencyKey, now,
  });
  const txRes = await runStageWithRetry(knex, work);
  if (txRes?.resumeDirectAttempt) {
    return runResumeDirectAttempt({ commitFn, scheduledServiceId, body, actor, txRes });
  }
  return txRes;
}

async function describeUncancelledStage({ knex, scheduledServiceId, stageId }) {
  const target = await knex(TABLE).where({ id: stageId, scheduled_service_id: scheduledServiceId }).first();
  if (!target) {
    return { status: 404, body: { ok: false, cancelled: false, code: 'staged_not_found', error: 'No matching staged closeout found.' } };
  }
  if (target.status === 'cancelled') {
    return { status: 200, body: { ok: true, cancelled: true, staged: serializeStagedRow(target) } };
  }
  const code = target.status === 'committed' ? 'already_committed' : 'already_committing';
  const error = target.status === 'committed'
    ? 'This report already finished sending.'
    : 'This report is already sending right now.';
  return { status: 409, body: { ok: false, cancelled: false, code, error, staged: serializeStagedRow(target) } };
}

async function cancelStagedCompletion({ knex = db, scheduledServiceId, stageId = null, now = new Date() } = {}) {
  if (!stageId) {
    return { status: 400, body: { ok: false, cancelled: false, code: 'stage_id_required', error: 'Reload the job before undoing.' } };
  }
  const existing = await knex(TABLE).where({ id: stageId, scheduled_service_id: scheduledServiceId }).first();
  if (!existing) {
    return { status: 404, body: { ok: false, cancelled: false, code: 'staged_not_found', error: 'No matching staged closeout found.' } };
  }
  const submittedBody = parseJsonOrNull(existing.payload_json)?.body || null;
  const bodyDigest = extractPayloadDigest(existing.payload_json);
  const nowDate = now instanceof Date ? now : new Date(now);
  const updated = await knex(TABLE)
    .where({ id: stageId, scheduled_service_id: scheduledServiceId })
    .whereIn('status', ['pending', 'failed'])
    .update({
      status: 'cancelled',
      lease_token: null,
      cancelled_at: nowDate,
      updated_at: nowDate,
      payload_json: JSON.stringify({ bodyDigest, settled: true }),
    })
    .returning('*');

  if (Array.isArray(updated) && updated.length > 0) {
    const serialized = serializeStagedRow(updated[0]);
    if (submittedBody) serialized.submittedBody = submittedBody;
    return { status: 200, body: { ok: true, cancelled: true, staged: serialized } };
  }
  return describeUncancelledStage({ knex, scheduledServiceId, stageId });
}

function buildFailureAlertWhy(rawError) {
  const snippet = cutAtWord(String(rawError || 'Closeout commit failed.').replace(/[[\]!]/g, '').replace(/\s+/g, ' ').trim(), 70);
  const candidate = cutAtWord(`Held closeout failed to commit: ${snippet}.`, 110);
  return breaksAlertRules(candidate)
    ? 'A held closeout could not be completed automatically and needs review.'
    : candidate;
}

async function raiseStagedFailureAlert({ row, errorMessage, raiseAlert = raiseAdminAlert }) {
  try {
    await raiseAlert(
      'schedule',
      {
        area: 'Schedule',
        action: 'Held closeout failed to send',
        why: buildFailureAlertWhy(errorMessage),
        severity: 'needs-you',
        who: 'person',
        link: '/admin/dispatch',
        subject: { type: 'visit', id: String(row.scheduled_service_id) },
        doneWhen: 'staged_completion_resolved',
      },
      {
        dedupeKey: `staged-complete-failed:${row.id}`,
        metadata: {
          stagedCompletionId: String(row.id),
          scheduledServiceId: String(row.scheduled_service_id),
        },
      },
    );
  } catch (alertErr) {
    logger.warn(`[staged-complete] alert write failed for ${row.id}: ${alertErr?.message || alertErr}`);
  }
}

async function buildActorForCommit(knex, rawActor) {
  const actor = {
    techRole: rawActor?.techRole || 'technician',
    technicianId: rawActor?.technicianId || null,
    technician: rawActor?.technician || null,
  };
  if (!actor.technician && actor.technicianId) {
    actor.technician = await knex('technicians').where({ id: actor.technicianId }).first().catch(() => null);
  }
  return actor;
}

function defaultCommitFn(input) {
  return require('./complete-scheduled-service').completeScheduledService(input);
}

function withLeaseWhere(query, expectedLeaseToken) {
  if (expectedLeaseToken) return query.where({ lease_token: expectedLeaseToken });
  return typeof query.whereNull === 'function' ? query.whereNull('lease_token') : query;
}

async function markRowCommitted({
  knex,
  rowId,
  expectedLeaseToken,
  bodyDigest = null,
  serviceRecordId,
  resultStatus = 200,
  resultBody = null,
  nowDate,
}) {
  let query = knex(TABLE).where({ id: rowId, status: 'committing' });
  query = withLeaseWhere(query, expectedLeaseToken);
  const patch = {
    status: 'committed',
    lease_token: null,
    committed_at: nowDate,
    service_record_id: serviceRecordId || null,
    result_status: resultStatus,
    result_json: resultBody ? JSON.stringify(resultBody) : null,
    last_error: null,
    updated_at: nowDate,
  };
  if (bodyDigest) {
    patch.payload_json = JSON.stringify({ bodyDigest, settled: true });
  }
  const savedRows = await query.update(patch).returning('*');
  return Array.isArray(savedRows) ? savedRows[0] || null : null;
}

async function markRowFailed({
  knex,
  row,
  expectedLeaseToken,
  errorMessage,
  resultStatus = 500,
  resultBody = null,
  nowDate,
  raiseAlert,
}) {
  const msg = String(errorMessage || 'Failed to complete staged visit').slice(0, 1000);
  let query = knex(TABLE).where({ id: row.id, status: 'committing' });
  query = withLeaseWhere(query, expectedLeaseToken);
  const failedRows = await query
    .update({
      status: 'failed',
      lease_token: null,
      failed_at: nowDate,
      result_status: resultStatus,
      result_json: resultBody ? JSON.stringify(resultBody) : null,
      last_error: msg,
      updated_at: nowDate,
    })
    .returning('*');
  const failed = Array.isArray(failedRows) ? failedRows[0] || null : null;
  if (failed) {
    await raiseStagedFailureAlert({ row: failed, errorMessage: msg, raiseAlert });
  }
  return failed;
}

function extractCommitFailure(result) {
  const status = result?.status || 500;
  const errMsg = result?.body?.error || result?.body?.message || `Completion rejected (${status})`;
  const body = result?.body || { error: errMsg };
  return { status, errMsg, body };
}

function lostLeaseOutcome() {
  return {
    committed: false,
    lostLease: true,
    status: 409,
    body: { error: 'This held closeout is already being handled by recovery.', code: 'lease_lost' },
    staged: null,
  };
}

async function findAttemptKeyMismatch({ knex, row, attemptStatus }) {
  if (!row?.idempotency_key) return false;
  if (attemptStatus?.idempotencyKey) {
    return attemptStatus.idempotencyKey !== row.idempotency_key;
  }
  try {
    const latest = await knex('service_completion_attempts')
      .where({ service_id: row.scheduled_service_id })
      .orderBy('updated_at', 'desc')
      .first('idempotency_key');
    return Boolean(latest?.idempotency_key && latest.idempotency_key !== row.idempotency_key);
  } catch {
    return false;
  }
}

async function hasStagedTable(knex) {
  if (knex?.schema && typeof knex.schema.hasTable === 'function') {
    return Boolean(await knex.schema.hasTable(TABLE));
  }
  return true;
}

async function findActiveHoldForService({ knex = db, scheduledServiceId }) {
  if (!scheduledServiceId) return null;
  if (!(await hasStagedTable(knex))) return null;
  try {
    const row = await knex(TABLE)
      .where({ scheduled_service_id: scheduledServiceId })
      .whereIn('status', ['pending', 'committing'])
      .orderBy('created_at', 'desc')
      .first();
    if (!row || (row.status !== 'pending' && row.status !== 'committing')) return null;
    if (row.scheduled_service_id && row.scheduled_service_id !== scheduledServiceId) return null;
    return row;
  } catch (err) {
    if (err?.code === '42P01') return null;
    throw err;
  }
}

async function findCancelledStageByKey({ knex = db, scheduledServiceId, idempotencyKey }) {
  if (!scheduledServiceId || !idempotencyKey) return null;
  if (!(await hasStagedTable(knex))) return null;
  try {
    return await knex(TABLE)
      .where({
        scheduled_service_id: scheduledServiceId,
        idempotency_key: idempotencyKey,
        status: 'cancelled',
      })
      .orderBy('created_at', 'desc')
      .first();
  } catch (err) {
    if (err?.code === '42P01') return null;
    throw err;
  }
}

async function verifyCommittingStageLease({ knex = db, scheduledServiceId, stageId, leaseToken = null }) {
  if (!scheduledServiceId || !stageId) return false;
  if (!(await hasStagedTable(knex))) return false;
  try {
    let q = knex(TABLE).where({
      id: stageId,
      scheduled_service_id: scheduledServiceId,
      status: 'committing',
    });
    q = withLeaseWhere(q, leaseToken || null);
    const row = await q.first('id');
    return Boolean(row?.id);
  } catch (err) {
    if (err?.code === '42P01') return false;
    throw err;
  }
}

async function settleSucceededReconcile({ knex, row, attemptStatus, nowDate }) {
  const resultBody = attemptStatus.response || { success: true, serviceRecordId: attemptStatus.serviceRecordId || null };
  const saved = await markRowCommitted({
    knex,
    rowId: row.id,
    expectedLeaseToken: row.lease_token || null,
    bodyDigest: extractPayloadDigest(row.payload_json),
    serviceRecordId: attemptStatus.serviceRecordId || null,
    resultStatus: 200,
    resultBody,
    nowDate,
  });
  if (!saved) return lostLeaseOutcome();
  return { committed: true, status: 200, body: resultBody, staged: serializeStagedRow(saved) };
}

async function reconcileNonSuccessCommit({
  knex,
  row,
  fallbackStatus,
  fallbackBody,
  fallbackError,
  statusChecker,
  nowDate,
  raiseAlert,
}) {
  let attemptStatus = null;
  try {
    attemptStatus = await statusChecker(
      { serviceId: row.scheduled_service_id, idempotencyKey: row.idempotency_key || null },
      knex,
    );
  } catch (statusErr) {
    logger.warn(`[staged-complete] status reconcile deferred for ${row.id}: ${statusErr?.message || statusErr}`);
    return {
      committed: false,
      pendingResume: true,
      status: fallbackStatus || 503,
      body: fallbackBody || { error: 'Completion saved or still running; finishing checks.', code: 'completion_side_effects_running' },
      staged: serializeStagedRow(row),
    };
  }
  const state = attemptStatus?.state;
  if (state === 'succeeded') {
    return settleSucceededReconcile({ knex, row, attemptStatus, nowDate });
  }
  if (state === 'succeeded_other_key' || state === 'completed_no_attempt') {
    const failed = await settleOtherSubmissionConflict({ knex, row, nowDate, raiseAlert });
    if (!failed) return lostLeaseOutcome();
    return {
      committed: false,
      status: 409,
      body: { error: 'Another completion was already saved for this visit.', code: 'already_completed_other_submission' },
      staged: serializeStagedRow(failed),
    };
  }
  if (state === 'resumable' || state === 'running') {
    if (await findAttemptKeyMismatch({ knex, row, attemptStatus })) {
      const failed = await settleOtherSubmissionConflict({ knex, row, nowDate, raiseAlert });
      if (!failed) return lostLeaseOutcome();
      return {
        committed: false,
        status: 409,
        body: { error: 'Another completion was already saved for this visit.', code: 'already_completed_other_submission' },
        staged: serializeStagedRow(failed),
      };
    }
    return {
      committed: false,
      pendingResume: true,
      status: fallbackStatus || 503,
      body: fallbackBody || { error: 'Visit completion saved; finishing delivery and billing.', code: 'completion_side_effects_running' },
      staged: serializeStagedRow(row),
    };
  }
  const failed = await markRowFailed({
    knex,
    row,
    expectedLeaseToken: row.lease_token || null,
    errorMessage: fallbackError,
    resultStatus: fallbackStatus,
    resultBody: fallbackBody,
    nowDate,
    raiseAlert,
  });
  return failed ? { committed: false, status: fallbackStatus, body: fallbackBody, staged: serializeStagedRow(failed) } : lostLeaseOutcome();
}

async function settleCommitOutcome({ knex, row, result, statusChecker, nowDate, raiseAlert }) {
  const expectedLeaseToken = row.lease_token || null;
  if (result && result.status >= 200 && result.status < 300) {
    const body = result.body || { success: true };
    const saved = await markRowCommitted({
      knex,
      rowId: row.id,
      expectedLeaseToken,
      bodyDigest: extractPayloadDigest(row.payload_json),
      serviceRecordId: body.serviceRecordId || null,
      resultStatus: result.status,
      resultBody: body,
      nowDate,
    });
    if (!saved) return lostLeaseOutcome();
    return { committed: true, status: result.status, body, staged: serializeStagedRow(saved) };
  }
  if (result?.status === 409 && result?.body?.code === 'lease_lost') {
    return lostLeaseOutcome();
  }
  const { status, errMsg, body } = extractCommitFailure(result);
  return reconcileNonSuccessCommit({
    knex,
    row,
    fallbackStatus: status,
    fallbackBody: body,
    fallbackError: errMsg,
    statusChecker,
    nowDate,
    raiseAlert,
  });
}

function defaultPrepareAutoReportFn(input) {
  return require('./staged-auto-report').prepareStagedAutoReport(input);
}

async function resolveCommitBody({ knex, row, actor, rawBody, prepareAutoReportFn }) {
  if (!rawBody || rawBody.autoGenerateReport !== true) return { ok: true, body: rawBody || {} };
  const fn = prepareAutoReportFn || defaultPrepareAutoReportFn;
  const prepared = await fn({
    knex,
    scheduledServiceId: row.scheduled_service_id,
    actor,
    body: rawBody,
  });
  if (prepared && prepared.ok) return { ok: true, body: prepared.body };
  return {
    ok: false,
    result: {
      status: (prepared && prepared.status) || 500,
      body: {
        error: (prepared && prepared.error) || 'Could not prepare report for staged closeout.',
        code: (prepared && prepared.code) || 'auto_report_failed',
      },
    },
  };
}

async function commitClaimedRow({
  knex = db,
  row,
  commitFn = defaultCommitFn,
  prepareAutoReportFn,
  statusChecker = completionStatusForService,
  raiseAlert = raiseAdminAlert,
  now = new Date(),
}) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const payload = parseJsonObject(row.payload_json);
  try {
    const actor = await buildActorForCommit(knex, payload.actor || {});
    const resolved = await resolveCommitBody({ knex, row, actor, rawBody: payload.body, prepareAutoReportFn });
    const result = resolved.ok
      ? await commitFn({
        serviceId: row.scheduled_service_id,
        body: resolved.body,
        actor,
        idempotencyKey: payload.idempotencyKey || row.idempotency_key || null,
        capturedCompletedAt: row.captured_completed_at,
        stagedCommit: { stageId: row.id, leaseToken: row.lease_token || null },
      })
      : resolved.result;
    return await settleCommitOutcome({ knex, row, result, statusChecker, nowDate, raiseAlert });
  } catch (err) {
    const errMsg = err?.message || 'Completion threw unexpectedly';
    return reconcileNonSuccessCommit({
      knex,
      row,
      fallbackStatus: 500,
      fallbackBody: { error: errMsg },
      fallbackError: errMsg,
      statusChecker,
      nowDate,
      raiseAlert,
    });
  }
}

async function describeUnflushedStage({ knex, scheduledServiceId, stageId }) {
  const existing = await knex(TABLE).where({ id: stageId, scheduled_service_id: scheduledServiceId }).first();
  if (!existing) {
    return { status: 404, body: { error: 'No matching staged closeout found.', code: 'staged_not_found' } };
  }
  if (existing.status === 'committed') {
    const result = parseJsonOrNull(existing.result_json) || { success: true, serviceRecordId: existing.service_record_id || null };
    return { status: existing.result_status || 200, body: { ...result, staged: serializeStagedRow(existing) } };
  }
  if (existing.status === 'cancelled') {
    return { status: 409, body: { error: 'This staged closeout was cancelled.', code: 'stage_cancelled', staged: serializeStagedRow(existing) } };
  }
  if (existing.status === 'failed') {
    const failedBody = parseJsonOrNull(existing.result_json) || { error: existing.last_error || 'This closeout failed earlier.', code: 'staged_failed' };
    return { status: existing.result_status || 409, body: { ...failedBody, staged: serializeStagedRow(existing) } };
  }
  return {
    status: 409,
    body: { error: 'This closeout is already being sent.', code: 'already_committing', staged: serializeStagedRow(existing) },
  };
}

async function flushStagedCompletion({
  knex = db,
  scheduledServiceId,
  stageId = null,
  commitFn = defaultCommitFn,
  prepareAutoReportFn,
  statusChecker = completionStatusForService,
  raiseAlert = raiseAdminAlert,
  now = new Date(),
} = {}) {
  if (!stageId) {
    return { status: 400, body: { error: 'Reload the job before sending.', code: 'stage_id_required' } };
  }
  const nowDate = now instanceof Date ? now : new Date(now);
  const leaseToken = randomUUID();
  const claimed = await knex(TABLE)
    .where({ id: stageId, scheduled_service_id: scheduledServiceId, status: 'pending' })
    .update({ status: 'committing', lease_token: leaseToken, committing_started_at: nowDate, updated_at: nowDate })
    .returning('*');

  if (Array.isArray(claimed) && claimed.length > 0) {
    const outcome = await commitClaimedRow({
      knex,
      row: claimed[0],
      commitFn,
      prepareAutoReportFn,
      statusChecker,
      raiseAlert,
      now: nowDate,
    });
    return { status: outcome.status, body: { ...outcome.body, ...(outcome.staged ? { staged: outcome.staged } : {}) } };
  }
  return describeUnflushedStage({ knex, scheduledServiceId, stageId });
}

async function getStagedCompletionStatus({ knex = db, scheduledServiceId, stageId = null } = {}) {
  if (stageId) {
    const row = await knex(TABLE)
      .where({ id: stageId, scheduled_service_id: scheduledServiceId })
      .first();
    return serializeStagedRow(row);
  }
  const row = await loadActiveOrRecentStagedRow({ knex, scheduledServiceId });
  return serializeStagedRow(row);
}

async function rotateStaleLease({ knex, row, nowDate }) {
  let query = knex(TABLE).where({ id: row.id, status: 'committing' });
  query = withLeaseWhere(query, row.lease_token || null);
  const claimed = await query
    .update({ lease_token: randomUUID(), committing_started_at: nowDate, updated_at: nowDate })
    .returning('*');
  return Array.isArray(claimed) ? claimed[0] || null : null;
}

async function settleOtherSubmissionConflict({ knex, row, nowDate, raiseAlert }) {
  const errMsg = 'Another completion was already saved for this visit.';
  return markRowFailed({
    knex,
    row,
    expectedLeaseToken: row.lease_token || null,
    errorMessage: errMsg,
    resultStatus: 409,
    resultBody: { error: errMsg, code: 'already_completed_other_submission' },
    nowDate,
    raiseAlert,
  });
}

async function recoverOneStaleRow({ knex, row, commitFn, statusChecker, nowDate, raiseAlert }) {
  const attemptStatus = await statusChecker(
    { serviceId: row.scheduled_service_id, idempotencyKey: row.idempotency_key || null },
    knex,
  );
  const state = attemptStatus?.state;

  if (state === 'succeeded') {
    await markRowCommitted({
      knex,
      rowId: row.id,
      expectedLeaseToken: row.lease_token || null,
      bodyDigest: extractPayloadDigest(row.payload_json),
      serviceRecordId: attemptStatus.serviceRecordId || null,
      resultStatus: 200,
      resultBody: attemptStatus.response || { success: true, serviceRecordId: attemptStatus.serviceRecordId || null },
      nowDate,
    });
    return;
  }
  if (state === 'succeeded_other_key' || state === 'completed_no_attempt') {
    await settleOtherSubmissionConflict({ knex, row, nowDate, raiseAlert });
    return;
  }
  if (state === 'running' || state === 'resumable') {
    if (await findAttemptKeyMismatch({ knex, row, attemptStatus })) {
      await settleOtherSubmissionConflict({ knex, row, nowDate, raiseAlert });
      return;
    }
    if (state === 'running') return;
    const leasedRow = await rotateStaleLease({ knex, row, nowDate });
    if (leasedRow) await commitClaimedRow({ knex, row: leasedRow, commitFn, statusChecker, raiseAlert, now: nowDate });
    return;
  }
  await markRowFailed({
    knex,
    row,
    expectedLeaseToken: row.lease_token || null,
    errorMessage: attemptStatus?.error || 'Held closeout timed out while committing and needs review.',
    resultStatus: 500,
    resultBody: { error: attemptStatus?.error || 'Held closeout timed out while committing.' },
    nowDate,
    raiseAlert,
  });
}

async function recoverStaleCommittingRows({ knex, nowDate, commitFn, statusChecker, raiseAlert }) {
  const cutoff = new Date(nowDate.getTime() - STALE_COMMITTING_MS);
  const staleRows = await knex(TABLE)
    .where({ status: 'committing' })
    .where('committing_started_at', '<', cutoff)
    .select('*');

  let recovered = 0;
  for (const row of Array.isArray(staleRows) ? staleRows : []) {
    try {
      await recoverOneStaleRow({ knex, row, commitFn, statusChecker, nowDate, raiseAlert });
      recovered += 1;
    } catch (err) {
      logger.warn(`[staged-complete] stale recovery deferred for ${row.id}: ${err?.message || err}`);
    }
  }
  return recovered;
}

async function listDuePendingIds({ knex, nowDate, limit }) {
  const ids = await knex(TABLE)
    .where({ status: 'pending' })
    .where('send_after', '<=', nowDate)
    .orderBy('send_after', 'asc')
    .limit(limit)
    .pluck('id');
  return Array.isArray(ids) ? ids : [];
}

async function claimSinglePendingRow({ knex, rowId, nowDate }) {
  const claimed = await knex(TABLE)
    .where({ id: rowId, status: 'pending' })
    .where('send_after', '<=', nowDate)
    .update({
      status: 'committing',
      lease_token: randomUUID(),
      committing_started_at: nowDate,
      updated_at: nowDate,
    })
    .returning('*');
  return Array.isArray(claimed) ? claimed[0] || null : null;
}

async function sweepDueStagedCompletions({
  knex = db,
  commitFn = defaultCommitFn,
  prepareAutoReportFn,
  statusChecker = completionStatusForService,
  raiseAlert = raiseAdminAlert,
  now,
  limit = 10,
} = {}) {
  const explicitNow = now !== undefined;
  const nowDate = now instanceof Date ? now : new Date(now || Date.now());
  try {
    const recovered = await recoverStaleCommittingRows({ knex, nowDate, commitFn, statusChecker, raiseAlert });
    const candidateIds = await listDuePendingIds({ knex, nowDate, limit });

    let claimedCount = 0;
    let committed = 0;
    let failed = 0;
    for (const rowId of candidateIds) {
      const claimTime = explicitNow ? nowDate : new Date();
      const row = await claimSinglePendingRow({ knex, rowId, nowDate: claimTime });
      if (!row) continue;
      claimedCount += 1;
      const res = await commitClaimedRow({ knex, row, commitFn, prepareAutoReportFn, statusChecker, raiseAlert, now: claimTime });
      if (res.committed) committed += 1;
      else if (!res.pendingResume) failed += 1;
    }
    return { recovered, claimed: claimedCount, committed, failed };
  } catch (err) {
    if (err?.code === '42P01') return { recovered: 0, claimed: 0, committed: 0, failed: 0 };
    throw err;
  }
}

module.exports = {
  TABLE,
  UNDO_HOLD_SECONDS,
  PREVIEW_GUARD_DAYS,
  STALE_COMMITTING_MS,
  isUndoSendGateLive,
  isOneTapSendGateLive,
  isTechnicianInPreviewGuard,
  hasAnyStagedRow,
  findActiveHoldForService,
  findCancelledStageByKey,
  verifyCommittingStageLease,
  serializeStagedRow,
  serializeStagedHoldSummary,
  loadActiveStagedHoldsByServiceId,
  undoSendContextField,
  stageServiceCompletion,
  cancelStagedCompletion,
  flushStagedCompletion,
  getStagedCompletionStatus,
  sweepDueStagedCompletions,
};
