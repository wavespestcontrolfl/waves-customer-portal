'use strict';

/**
 * Forward-only cutoff check for GATE_ESTIMATE_FOLLOWUP_GUARDS_SINCE (owner 2026-12-04).
 *
 * Leaf module (no DB dependency, no conversion-guard import) so unit suites that
 * mock estimate-conversion-guard or feature-gates with a bare object never break.
 *
 * Strictly uses the earliest immutable verified delivery timestamp across
 * `deliveryState.firstDeliveredAt` (staff/auto send) and `websiteLinkText.at`
 * (website quote wizard text) — NEVER mutable `estimates.sent_at` and NEVER
 * post-send `viewed_at` / `accepted_at` — so a later staff resend can neither
 * activate the cutoff retroactively nor slide the reply-pause anchor past a
 * real customer reply.
 *
 * Fail-closed: unset/invalid env, unreadable present `firstDeliveredAt`, or no
 * verified delivery stamp returns false / null so pre-flip and unverified rows
 * stay on legacy behavior.
 */

const { firstDeliveredAtMs, firstDeliveryEvidenceMs } = require('./self-serve-estimates');

// Estimates created before deliveryState.firstDeliveredAt tracking began (#3391)
// could be unviewed and later resent with a post-cutoff firstDeliveredAt; exclude
// pre-tracking rows conservatively so resends never activate this gate retroactively.
const FIRST_DELIVERY_TRACKING_SINCE_MS = Date.parse('2026-08-15T00:00:00-04:00');

const STRICT_ISO_INSTANT_RE = /^(19|20)\d{2}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d{1,6})?(Z|[+-](0\d|1[0-4]):[0-5]\d)$/;

function parseStrictIsoMs(stamp) {
  if (typeof stamp !== 'string' || !STRICT_ISO_INSTANT_RE.test(stamp)) return null;
  const [year, month, day] = stamp.slice(0, 10).split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day)).getUTCDate() === day ? Date.parse(stamp) : null;
}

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
  const rawStaff = data.deliveryState && data.deliveryState.firstDeliveredAt;
  const staffPresent = rawStaff !== undefined && rawStaff !== null && rawStaff !== '';
  const staffMs = firstDeliveredAtMs(data);
  if (staffPresent && staffMs === null) return null;

  const rawWeb = data.websiteLinkText && data.websiteLinkText.at;
  const webPresent = rawWeb !== undefined && rawWeb !== null && rawWeb !== '';
  const webMs = parseStrictIsoMs(rawWeb);
  if (webPresent && webMs === null) return null;

  if (staffMs !== null && webMs !== null) return Math.min(staffMs, webMs);
  return staffMs !== null ? staffMs : webMs;
}

function estimateFollowupGuardsActiveFor(est, env = process.env) {
  const cutoffMs = estimateFollowupGuardsCutoffMs(env);
  if (cutoffMs === null) return false;
  const createdMs = est && est.created_at ? new Date(est.created_at).getTime() : NaN;
  if (!Number.isFinite(createdMs) || createdMs < FIRST_DELIVERY_TRACKING_SINCE_MS) return false;
  const deliveredMs = immutableFirstDeliveryMs(est);
  if (deliveredMs === null || deliveredMs < cutoffMs) return false;
  // A legacy estimate that already had delivery evidence (view/accept/legacy sent_at)
  // before the cutoff must stay outside the gate even if a later resend writes
  // firstDeliveredAt after the cutoff.
  const earliestEvidence = firstDeliveryEvidenceMs(est);
  if (earliestEvidence !== null && earliestEvidence < cutoffMs) return false;
  return true;
}

module.exports = {
  estimateFollowupGuardsCutoffMs,
  estimateFollowupGuardsActiveFor,
  immutableFirstDeliveryMs,
};
