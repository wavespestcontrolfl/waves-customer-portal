'use strict';

/**
 * Forward-only cutoff check for GATE_ESTIMATE_FOLLOWUP_GUARDS_SINCE (owner 2026-12-04).
 *
 * Leaf module (no DB dependency, no conversion-guard import) so unit suites that
 * mock estimate-conversion-guard or feature-gates with a bare object never break.
 *
 * Strictly uses the immutable deliveryState.firstDeliveredAt stamp (and earliest
 * websiteLinkText.at if earlier) — NEVER mutable estimates.sent_at and NEVER
 * post-send viewed_at/accepted_at — so resends and delayed opens can never slide
 * the reply-pause anchor past a real customer reply.
 *
 * Fail-closed: unset/invalid env or missing/unreadable firstDeliveredAt returns
 * false so pre-flip and unverified rows stay on legacy behavior.
 */

const { firstDeliveredAtMs } = require('./self-serve-estimates');

function parseEstimateDataObject(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }
  return typeof raw === 'object' ? raw : null;
}

function estimateFollowupGuardsCutoffMs(env = process.env) {
  const gates = require('../config/feature-gates');
  const since = typeof gates.estimateFollowupGuardsSinceDate === 'function'
    ? gates.estimateFollowupGuardsSinceDate(env)
    : null;
  if (!(since instanceof Date)) return null;
  const ms = since.getTime();
  return Number.isFinite(ms) ? ms : null;
}

function immutableFirstDeliveryMs(est) {
  if (!est || est.archived_at) return null;
  const data = parseEstimateDataObject(est.estimate_data);
  if (!data) return null;
  return firstDeliveredAtMs(data);
}

function estimateFollowupGuardsActiveFor(est, env = process.env) {
  const cutoffMs = estimateFollowupGuardsCutoffMs(env);
  if (cutoffMs === null) return false;
  const deliveredMs = immutableFirstDeliveryMs(est);
  if (deliveredMs === null) return false;
  return deliveredMs >= cutoffMs;
}

module.exports = {
  estimateFollowupGuardsCutoffMs,
  estimateFollowupGuardsActiveFor,
  immutableFirstDeliveryMs,
};
