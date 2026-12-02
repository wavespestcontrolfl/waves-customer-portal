'use strict';

/**
 * Fail-open post-action recorder onto the durable `agent_runs` control plane
 * (`server/services/agent-control/runs.js`).
 *
 * Uses the supported workflow-only form (`workflowId` + `sourceSystem`, passing
 * `laneId` only when known in `agent-control/context`) so non-LLM automated
 * jobs record into `agent_runs` without inventing fake switchboard lanes.
 *
 * Strictly observational and fail-open: ledger write errors are logged once
 * and NEVER throw, retry, or block a money/comms side effect.
 */

const context = require('./context');
const { RESULT, DISPOSITION } = require('./taxonomy');
const { startRun } = require('./runs');
const logger = require('../logger');

const DISPOSITION_MAP = Object.freeze({
  sent: 'applied',
  moved: 'applied',
  auto_applied: 'applied',
  retried: 'applied',
  pay_link_sent: 'applied',
  failed: 'rejected',
  blocked: 'rejected',
  held: 'no_action',
  skipped: 'no_action',
});

const TERMINAL_FAIL_RESULTS = new Set(['errored', 'timed_out', 'canceled']);

function clip(value, max) {
  if (value == null) return null;
  const s = String(value).trim();
  if (!s) return null;
  return s.length > max ? s.slice(0, max) : s;
}

function buildSummaryObject(summary, detail = null) {
  if (summary && typeof summary === 'object') {
    const title = clip(summary.title || summary.text, 240);
    const desc = clip(detail || summary.detail, 500);
    return {
      ...summary,
      ...(title ? { title } : {}),
      ...(desc ? { detail: desc } : {}),
    };
  }
  const title = clip(summary, 240);
  const desc = clip(detail || summary, 500);
  return {
    ...(title ? { title } : {}),
    ...(desc ? { detail: desc } : {}),
  };
}

function resolveResult(result) {
  if (result === 'failed') return 'errored';
  return RESULT.includes(result) ? result : 'succeeded';
}

function resolveDisposition(disposition) {
  if (!disposition) return 'applied';
  if (DISPOSITION.includes(disposition)) return disposition;
  return DISPOSITION_MAP[disposition] || 'applied';
}

function hasLiveDb() {
  const db = require('../../models/db');
  return Boolean(db && typeof db.transaction === 'function' && db.client);
}

function resolveStartArgs({ workflowId, laneId, sourceSystem, sourceRunId, idempotencyKey, summaryObj, link }) {
  const knownLane = laneId && context.isKnownLane(laneId) ? laneId : null;
  return {
    workflowId,
    ...(knownLane ? { laneId: knownLane } : {}),
    sourceSystem: sourceSystem ? String(sourceSystem) : 'portal-auto-mode',
    sourceRunId: String(sourceRunId),
    idempotencyKey: idempotencyKey ? String(idempotencyKey) : null,
    summary: summaryObj,
    link: clip(link, 500),
  };
}

async function settleRecordedHandle(handle, opts) {
  if (TERMINAL_FAIL_RESULTS.has(opts.normalizedResult)) {
    await handle.fail({
      error: opts.error || opts.summaryObj.detail,
      errorCode: opts.errorCode || 'execution_failed',
      retryable: false,
    });
    return;
  }
  await handle.finish({
    result: opts.normalizedResult,
    disposition: opts.normalizedDisposition,
    summary: opts.summaryObj,
  });
}

async function recordAutonomousRun(opts = {}) {
  const { workflowId, sourceRunId } = opts;
  if (!workflowId || !sourceRunId) return { recorded: false, reason: 'missing_identity' };
  if (!hasLiveDb()) return { recorded: false, reason: 'no_db' };

  const normalizedResult = resolveResult(opts.result || 'succeeded');
  const normalizedDisposition = resolveDisposition(opts.disposition || 'applied');
  const summaryObj = buildSummaryObject(opts.summary || null, opts.detail || null);

  try {
    const handle = await startRun(resolveStartArgs({ ...opts, summaryObj }));
    if (!handle || handle.inert || handle.held) {
      return { recorded: false, reason: handle?.held?.reason || 'inert' };
    }
    await settleRecordedHandle(handle, {
      ...opts,
      normalizedResult,
      normalizedDisposition,
      summaryObj,
    });
    return { recorded: true, runId: handle.id || null };
  } catch (err) {
    logger.warn(`[auto-run-recorder] ledger write skipped for ${workflowId}: ${err?.code || err?.message}`);
    return { recorded: false, reason: 'ledger_error' };
  }
}

module.exports = {
  recordAutonomousRun,
  buildSummaryObject,
  resolveResult,
  resolveDisposition,
};
