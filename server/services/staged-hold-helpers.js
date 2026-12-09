// server/services/staged-hold-helpers.js
//
// Helpers extracted from staged-service-completion.js for PR 2A
// (GATE_FAST_COMPLETE_ONE_TAP_SEND): schedule hold hydration, server-derived
// one-tap eligibility validation (gate + 30-day preview guard + service profile),
// and lease-fenced freezing of the prepared auto-report body before first commit.
const db = require('../models/db');
const logger = require('./logger');
const { detectServiceLine } = require('./service-report/service-line-configs');

const TABLE = 'staged_service_completions';
const NON_PEST_LINES = new Set(['lawn', 'tree_shrub', 'palm']);

function isOneTapSendGateLive() {
  const gates = require('../config/feature-gates');
  return gates.fastCompleteOneTapSendLive();
}

function oneTapContextProps(gateLive, directAllowed) {
  return gateLive && isOneTapSendGateLive() && directAllowed ? { oneTapSend: true } : {};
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

function isProfileEligibleForOneTap(profile) {
  if (!profile || profile.projectBacked || profile.requiresProject) return false;
  if (profile.findingsType || require('./visit-typed-facts').sheetTypeFor(profile)) return false;
  return !Array.isArray(profile.companions) || profile.companions.length === 0;
}

async function resolveServerAutoReportMode(trx, svc) {
  const serviceType = svc ? String(svc.service_type || '') : '';
  if (!svc || NON_PEST_LINES.has(detectServiceLine(serviceType))) return { allowed: false };
  try {
    const profile = await require('./service-completion-profiles').resolveCompletionProfileForScheduledService(svc, trx, { strict: true });
    if (!isProfileEligibleForOneTap(profile)) return { allowed: false };
    if (await require('./pest-recap').serviceHasLinkedProject(svc.id, trx)) return { allowed: false };
    const lane = require('./visit-lane-facts').voiceLaneFor({ profile, serviceType }) || null;
    const mode = lane ? 'lane' : null;
    if (!require('./staged-auto-report').isAutoReportModeAllowed(mode, lane)) return { allowed: false };
    return { allowed: true, mode, lane };
  } catch (err) {
    logger.warn(`[staged-complete] one-tap mode resolution failed closed: ${err?.message || err}`);
    return { allowed: false };
  }
}

function unsupportedModeRefusal() {
  return { status: 400, body: { error: 'This visit requires previewing the report before sending.', code: 'one_tap_unsupported_mode' } };
}

async function validateOneTapAutoReportRequest({
  trx, svc, actor, body, now, resolveTechForPreviewGuard, isTechnicianInPreviewGuard,
}) {
  if (!body || body.autoGenerateReport !== true) return { refusal: null, body };
  if (!isOneTapSendGateLive()) {
    return { refusal: { status: 404, body: { enabled: false, error: 'One-tap closeout send is not enabled.', code: 'one_tap_send_disabled' } }, body };
  }
  const tech = await resolveTechForPreviewGuard({
    knex: trx,
    technicianId: actor?.technicianId || null,
    techRole: actor?.techRole || null,
    technician: actor?.technician || null,
  });
  if (isTechnicianInPreviewGuard(tech, now)) {
    return { refusal: { status: 403, body: { error: 'Preview the report before sending during your first 30 days.', code: 'preview_guard_required' } }, body };
  }
  const autoCtx = body.autoReportContext && typeof body.autoReportContext === 'object' ? body.autoReportContext : {};
  if (!require('./staged-auto-report').isAutoReportModeAllowed(autoCtx.mode, autoCtx.lane)) {
    return { refusal: unsupportedModeRefusal(), body };
  }
  const derived = await resolveServerAutoReportMode(trx, svc);
  if (!derived.allowed) return { refusal: unsupportedModeRefusal(), body };
  const normalizedBody = {
    ...body,
    autoReportContext: { ...autoCtx, mode: derived.mode, lane: derived.lane },
  };
  return { refusal: null, body: normalizedBody };
}

function defaultPrepareAutoReportFn(input) {
  return require('./staged-auto-report').prepareStagedAutoReport(input);
}

const LEASE_HEARTBEAT_MS = 30 * 1000;

async function touchCommitLease(knex, row) {
  if (typeof knex !== 'function' || !row?.id || !row?.lease_token) return;
  try {
    const now = new Date();
    await knex(TABLE)
      .where({ id: row.id, status: 'committing', lease_token: row.lease_token })
      .update({ committing_started_at: now, updated_at: now });
  } catch {
    // Best-effort heartbeat; persistFrozenCommitBody still enforces lease_token atomically.
  }
}

async function withLeaseHeartbeat(knex, row, leaseHeartbeatMs, taskFn) {
  const intervalMs = Number(leaseHeartbeatMs) > 0 ? Number(leaseHeartbeatMs) : LEASE_HEARTBEAT_MS;
  const canRenew = typeof knex === 'function' && Boolean(row?.id && row?.lease_token);
  const timer = canRenew ? setInterval(() => { void touchCommitLease(knex, row); }, intervalMs) : null;
  if (timer && typeof timer.unref === 'function') timer.unref();
  try {
    return await taskFn();
  } finally {
    if (timer) clearInterval(timer);
  }
}

async function persistFrozenCommitBody({ knex, row, payload, preparedBody, nowDate }) {
  // Store the frozen commit body separately from payload.body so status / Undo
  // always retains the technician's original raw note and products until settlement.
  const nextPayload = { ...(payload || {}), preparedBody };
  const serialized = JSON.stringify(nextPayload);
  const stamp = new Date(Math.max(Date.now(), nowDate ? nowDate.getTime() : 0));
  const updated = await knex(TABLE)
    .where({ id: row.id, status: 'committing', lease_token: row.lease_token })
    .update({ payload_json: serialized, committing_started_at: stamp, updated_at: stamp })
    .returning('id');
  if (!Array.isArray(updated) || updated.length === 0) {
    return { ok: false, result: { status: 409, body: { error: 'Stage lease lost before commit.', code: 'lease_lost' } } };
  }
  return { ok: true, body: preparedBody };
}

function formatPrepFailure(prepared) {
  const src = prepared || {};
  const rawStatus = Number(src.status);
  const status = rawStatus >= 400 && rawStatus <= 599 ? rawStatus : 503;
  return {
    ok: false,
    result: {
      status,
      body: {
        error: src.error || 'Could not prepare report for staged closeout.',
        code: src.code || 'auto_report_failed',
      },
    },
  };
}

async function resolveCommitBody({ knex, row, payload, actor, nowDate, prepareAutoReportFn, leaseHeartbeatMs = LEASE_HEARTBEAT_MS }) {
  const src = payload || {};
  if (src.preparedBody && typeof src.preparedBody === 'object') {
    return { ok: true, body: src.preparedBody };
  }
  const rawBody = src.body || {};
  if (rawBody.autoGenerateReport !== true) return { ok: true, body: rawBody };
  const fn = prepareAutoReportFn || defaultPrepareAutoReportFn;
  const prepared = await withLeaseHeartbeat(knex, row, leaseHeartbeatMs, () => fn({
    knex, scheduledServiceId: row.scheduled_service_id, actor, body: rawBody,
  }));
  if (!prepared || !prepared.ok) return formatPrepFailure(prepared);
  return persistFrozenCommitBody({ knex, row, payload: src, preparedBody: prepared.body, nowDate });
}

module.exports = {
  isOneTapSendGateLive,
  oneTapContextProps,
  serializeStagedHoldSummary,
  loadActiveStagedHoldsByServiceId,
  resolveServerAutoReportMode,
  validateOneTapAutoReportRequest,
  resolveCommitBody,
};
