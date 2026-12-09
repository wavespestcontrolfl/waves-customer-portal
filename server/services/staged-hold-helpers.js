// server/services/staged-hold-helpers.js
//
// Helpers extracted from staged-service-completion.js for PR 2A
// (GATE_FAST_COMPLETE_ONE_TAP_SEND): schedule hold hydration, server-side
// one-tap validation (gate + 30-day preview guard + mode allowlist), and
// commit-time auto-report preparation dispatch.
const db = require('../models/db');
const logger = require('./logger');

const TABLE = 'staged_service_completions';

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

async function validateOneTapAutoReportRequest({
  trx, actor, body, now, resolveTechForPreviewGuard, isTechnicianInPreviewGuard,
}) {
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

module.exports = {
  isOneTapSendGateLive,
  oneTapContextProps,
  serializeStagedHoldSummary,
  loadActiveStagedHoldsByServiceId,
  validateOneTapAutoReportRequest,
  resolveCommitBody,
};
