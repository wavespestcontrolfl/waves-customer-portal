'use strict';

/**
 * Call-promised quote auto-send — Step 2 of call-auto-send-shadow.js (owner
 * 2026-11-28 "ok go", Wave 1B).
 *
 * Ships 100% DARK behind GATE_CALL_ESTIMATE_AUTO_SEND (strict 'true') and
 * requires a strict ISO-with-zone CALL_ESTIMATE_AUTO_SEND_CREATED_AFTER cutoff.
 *
 * Strictly email-only ($0 spend; zero TCPA / SMS-consent / quiet-hours risk).
 * Reuses the atomic claim, metadata merge, stale-claim recovery, and
 * sendEstimateNow delivery path from lead-estimate-auto-send.js.
 *
 * Eligibility invariants (every miss stays a draft for a person):
 *   - source === 'estimator_engine', status === 'draft', ungrouped
 *     (estimate_group_id IS NULL so multi-estimate groups never leak siblings),
 *     call-origin only, SERVER pricing authority, not archived/sent/scheduled/expired.
 *   - estimatorEngine.lane === 'green', zero laneReasons, no fallback home/lot
 *     measurements, autoSendShadow.verdict === 'would_send' with zero hold
 *     reasons and zero unresolved fixes, no authored proposal, no termite/WDO
 *     or commercial scope.
 *   - Proven active Waves quote promise on the originating call: either an
 *     open waves:send_estimate row in call_commitments, OR valid V2 extraction
 *     service_request.quote_promised === true with NO closed/dismissed
 *     waves:send_estimate commitment row for that call.
 *   - 4-hour staff edit/stop grace window measured from BOTH created_at and
 *     updated_at (enforced in SQL before LIMIT and re-checked in JS), pinned
 *     with exact Postgres updated_at::text CAS so a concurrent staff edit wins.
 */

const db = require('../../models/db');
const logger = require('../logger');
const {
  parseCreatedAfter,
  isStaleAutoSendClaim,
  staleAutoSendRecoveryDecision,
  mergeAutoSendMetadata,
  updateAutoSendMetadata,
  AUTO_SEND_BLOCK_STILL_NOT_SERVER_SQL,
} = require('../lead-estimate-auto-send');

const DEFAULT_DELAY_MINUTES = 240; // 4-hour staff edit/stop window
const DEFAULT_LIMIT = 10;
const DEFAULT_STALE_CLAIM_MINUTES = 30;
const DEFAULT_SEND_METHOD = 'email'; // $0 email-only in Wave 1B

const TERMITE_OR_COMMERCIAL_RE = /\b(termite|termites|wdo|wood[\s-]?destroying|subterranean|drywood|tenting|fumigation|bora[\s-]?care|sentricon|trelona|commercial|restaurant|warehouse|office\s+building|property\s+management|hoa|condo\s+association|apartment\s+complex|multi[\s-]?family|bid|rfp|proposal)\b/i;
const SIMPLE_EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;
const CUTOFF_SKIP_REASONS = new Set([
  'created_before_cutoff',
  'created_after_cutoff_unset',
  'delay_not_elapsed',
  'already_attempted',
  'already_blocked',
  'already_claimed',
]);

function parseJsonObject(value) {
  if (!value) return {};
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function callEstimateAutoSendConfigFromEnv(env = process.env) {
  return {
    ...parseCreatedAfter(env.CALL_ESTIMATE_AUTO_SEND_CREATED_AFTER),
    delayMinutes: parsePositiveInt(env.CALL_ESTIMATE_AUTO_SEND_DELAY_MINUTES, DEFAULT_DELAY_MINUTES),
    limit: parsePositiveInt(env.CALL_ESTIMATE_AUTO_SEND_LIMIT, DEFAULT_LIMIT),
    staleClaimMinutes: parsePositiveInt(env.CALL_ESTIMATE_AUTO_SEND_STALE_CLAIM_MINUTES, DEFAULT_STALE_CLAIM_MINUTES),
    // Locked to email-only ($0) in Wave 1B: zero paid SMS spend or TCPA risk.
    sendMethod: DEFAULT_SEND_METHOD,
  };
}

function estimateShadowSummary(estimateData) {
  const data = parseJsonObject(estimateData);
  const automation = parseJsonObject(data.automation);
  const engine = parseJsonObject(data.estimatorEngine);
  const shadow = parseJsonObject(engine.autoSendShadow);
  return {
    data,
    engine,
    shadow,
    autoSend: parseJsonObject(automation.autoSend),
  };
}

function hasUsableEmail(estimate) {
  const email = String(estimate.customer_email || estimate.customerEmail || '').trim();
  return SIMPLE_EMAIL_RE.test(email);
}

function estimateCarriesHeldScope(estimate, data) {
  const serviceKeys = Object.keys(parseJsonObject(data.services));
  const combined = [
    estimate.service_interest,
    estimate.serviceInterest,
    estimate.category,
    ...serviceKeys,
  ].filter(Boolean).join(' ');
  return data.isCommercial === true || data.is_commercial === true || TERMITE_OR_COMMERCIAL_RE.test(combined);
}

function propertyFactsCarryFallback(engine) {
  const facts = parseJsonObject(engine.propertyFacts);
  const home = parseJsonObject(facts.home);
  const lot = parseJsonObject(facts.lot);
  return home.wasDefaulted === true
    || lot.wasDefaulted === true
    || /fallback/i.test(String(home.source || ''))
    || /fallback/i.test(String(lot.source || ''));
}

function isExpiredAt(estimate, now) {
  const expiresAt = estimate.expires_at || estimate.expiresAt;
  const ms = expiresAt ? new Date(expiresAt).getTime() : NaN;
  return Number.isFinite(ms) && ms <= now.getTime();
}

function checkRowStateForAutoSend(estimate, summary, now, staleClaimMinutes) {
  const claimedAt = summary.autoSend.claimedAt || summary.autoSend.claimed_at;
  const checks = [
    [estimate.source !== 'estimator_engine', 'not_estimator_engine_source'],
    [estimate.status !== 'draft', 'not_draft'],
    [estimate.estimate_group_id != null, 'grouped_estimate_requires_review'],
    [Boolean(estimate.archived_at || estimate.archivedAt), 'archived'],
    [Boolean(estimate.sent_at || estimate.sentAt), 'already_sent'],
    [Boolean(estimate.scheduled_at || estimate.scheduledAt), 'already_scheduled'],
    [isExpiredAt(estimate, now), 'expired'],
    [Boolean(summary.autoSend.attemptedAt || summary.autoSend.attempted_at), 'already_attempted'],
    [Boolean(summary.autoSend.blockedAt || summary.autoSend.blocked_at), 'already_blocked'],
    [Boolean(claimedAt && !isStaleAutoSendClaim(summary.autoSend, now, staleClaimMinutes)), 'already_claimed'],
  ];
  const hit = checks.find(([failed]) => failed);
  return hit ? hit[1] : null;
}

function checkShadowAndPricing(estimate, summary) {
  const { data, engine, shadow } = summary;
  const authority = String(estimate.pricing_authority || estimate.pricingAuthority || '').toUpperCase();
  const pending = Boolean(engine.linkage_invalidated_at || engine.invalidation_pending_at || engine.reprice_pending_at || engine.superseded_at);
  const checks = [
    [Boolean(data.proposal && typeof data.proposal === 'object'), 'authored_proposal'],
    [authority !== 'SERVER', 'pricing_authority_not_server'],
    [!engine.callLogId, 'missing_call_log_id'],
    [Boolean(engine.origin && engine.origin !== 'call'), 'non_call_origin'],
    [pending, 'estimator_linkage_or_reprice_pending'],
    [engine.lane !== 'green', 'pricing_lane_not_green'],
    [Array.isArray(engine.laneReasons) && engine.laneReasons.length > 0, 'pricing_lane_has_review_reasons'],
    [propertyFactsCarryFallback(engine), 'fallback_property_measurement_requires_review'],
    [shadow.verdict !== 'would_send', 'shadow_verdict_not_would_send'],
    [Array.isArray(shadow.reasons) && shadow.reasons.length > 0, 'shadow_has_hold_reasons'],
    [Array.isArray(shadow.fixes) && shadow.fixes.length > 0, 'shadow_has_unresolved_fixes'],
    [estimateCarriesHeldScope(estimate, data), 'termite_or_commercial_hold'],
  ];
  const hit = checks.find(([failed]) => failed);
  return hit ? hit[1] : null;
}

function checkTimingAndContact(estimate, config, now) {
  if ((config.sendMethod || DEFAULT_SEND_METHOD) !== 'email') return 'unsupported_send_method';
  if (!hasUsableEmail(estimate)) return 'missing_delivery_contact';
  const createdAt = estimate.created_at || estimate.createdAt;
  const createdTime = createdAt ? new Date(createdAt).getTime() : NaN;
  if (!Number.isFinite(createdTime)) return 'missing_created_at';
  if (config.createdAfter !== undefined) {
    if (!(config.createdAfter instanceof Date) || !Number.isFinite(config.createdAfter.getTime())) {
      return 'created_after_cutoff_unset';
    }
    if (createdTime <= config.createdAfter.getTime()) return 'created_before_cutoff';
  }
  const updatedAt = estimate.updated_at || estimate.updatedAt;
  const updatedTime = updatedAt ? new Date(updatedAt).getTime() : NaN;
  const lastTouchedMs = Number.isFinite(updatedTime) ? Math.max(createdTime, updatedTime) : createdTime;
  const delayMs = Number(config.delayMinutes || DEFAULT_DELAY_MINUTES) * 60 * 1000;
  if (now.getTime() - lastTouchedMs < delayMs) return 'delay_not_elapsed';
  return null;
}

function callEstimateAutoSendEligibility(estimate = {}, options = {}) {
  const config = {
    delayMinutes: DEFAULT_DELAY_MINUTES,
    staleClaimMinutes: DEFAULT_STALE_CLAIM_MINUTES,
    sendMethod: DEFAULT_SEND_METHOD,
    ...options,
  };
  const now = options.now instanceof Date ? options.now : new Date();
  const summary = estimateShadowSummary(estimate.estimate_data || estimate.estimateData);
  const reason = checkRowStateForAutoSend(estimate, summary, now, config.staleClaimMinutes)
    || checkShadowAndPricing(estimate, summary)
    || checkTimingAndContact(estimate, config, now);
  return reason ? { eligible: false, reason } : { eligible: true, reason: null };
}

function callExtractionBlocksSend(callRow) {
  if (!callRow) return 'call_missing';
  if (['spam_discarded', 'wrong_number_closed'].includes(String(callRow.disposition || ''))) {
    return 'call_closed_spam_or_wrong_number';
  }
  const v1 = parseJsonObject(callRow.ai_extraction);
  const v2 = callRow.v2_extraction_status === 'valid' ? parseJsonObject(callRow.ai_extraction_enriched) : {};
  const extractions = [v1, v2];
  if (extractions.some((x) => x.consent?.do_not_contact_request === true || x.do_not_contact_request === true)) {
    return 'do_not_contact_requested';
  }
  return null;
}

function evaluateCallQuotePromise(callRow, commitmentRows) {
  const rows = Array.isArray(commitmentRows) ? commitmentRows : [];
  if (rows.some((r) => r.status === 'open')) return { ok: true };
  if (rows.length > 0) return { ok: false, reason: 'quote_promise_already_closed' };
  const v2 = callRow.v2_extraction_status === 'valid' ? parseJsonObject(callRow.ai_extraction_enriched) : {};
  if (v2.service_request?.quote_promised === true) return { ok: true };
  return { ok: false, reason: 'no_active_quote_promise' };
}

async function checkCallAndCompetingQuotes(database, estimate) {
  const { engine } = estimateShadowSummary(estimate.estimate_data || estimate.estimateData);
  const callLogId = engine.callLogId;
  const callRow = await database('call_log')
    .where({ id: callLogId })
    .first('id', 'created_at', 'bridged_at', 'duration_seconds', 'direction', 'customer_id', 'disposition', 'ai_extraction', 'ai_extraction_enriched', 'v2_extraction_status');
  const callBlock = callExtractionBlocksSend(callRow);
  if (callBlock) return { ok: false, reason: callBlock };

  const commitmentRows = await database('call_commitments')
    .where({ call_log_id: callLogId, party: 'waves', kind: 'send_estimate' })
    .select('id', 'status');
  const promiseCheck = evaluateCallQuotePromise(callRow, commitmentRows);
  if (!promiseCheck.ok) return { ok: false, reason: promiseCheck.reason };

  const callStart = new Date(callRow.created_at || 0);
  const existingSent = await database('estimates')
    .whereNot({ id: estimate.id })
    .whereNotNull('sent_at')
    .where('sent_at', '>', callStart)
    .where((qb) => {
      qb.whereRaw("estimate_data #>> '{estimatorEngine,callLogId}' = ?", [String(callLogId)]);
      if (callRow.customer_id) qb.orWhere('customer_id', callRow.customer_id);
    })
    .first('id');
  if (existingSent) return { ok: false, reason: 'competing_estimate_already_sent' };
  return { ok: true, callRow };
}

async function candidateCallEstimateAutoSends({
  database = db,
  now = new Date(),
  delayMinutes = DEFAULT_DELAY_MINUTES,
  limit = DEFAULT_LIMIT,
  createdAfter = null,
} = {}) {
  if (!(createdAfter instanceof Date) || !Number.isFinite(createdAfter.getTime())) return [];
  const graceCutoff = new Date(now.getTime() - delayMinutes * 60 * 1000);
  return database('estimates')
    .where({ source: 'estimator_engine', status: 'draft' })
    .whereNull('estimate_group_id')
    .where('created_at', '<=', graceCutoff)
    .where('created_at', '>', createdAfter)
    .where((qb) => qb.whereNull('updated_at').orWhere('updated_at', '<=', graceCutoff))
    .whereNull('archived_at')
    .whereNull('sent_at')
    .whereNull('scheduled_at')
    .whereRaw("UPPER(pricing_authority) = 'SERVER'")
    .whereRaw("estimate_data->'proposal' IS NULL")
    .whereRaw("estimate_data->'estimatorEngine'->>'lane' = 'green'")
    .whereRaw("estimate_data->'estimatorEngine'->'autoSendShadow'->>'verdict' = 'would_send'")
    .whereRaw(`(
      estimate_data->'automation'->'autoSend' IS NULL
      OR (
        estimate_data->'automation'->'autoSend'->>'claimedAt' IS NULL
        AND estimate_data->'automation'->'autoSend'->>'claimed_at' IS NULL
        AND estimate_data->'automation'->'autoSend'->>'attemptedAt' IS NULL
        AND estimate_data->'automation'->'autoSend'->>'attempted_at' IS NULL
        AND estimate_data->'automation'->'autoSend'->>'blockedAt' IS NULL
        AND estimate_data->'automation'->'autoSend'->>'blocked_at' IS NULL
      )
    )`)
    .orderBy('created_at', 'asc')
    .limit(limit)
    .select(database.raw('*, updated_at::text AS updated_at_exact'));
}

async function recoverStaleCallEstimateAutoSendClaims({
  database = db,
  now = new Date(),
  staleClaimMinutes = DEFAULT_STALE_CLAIM_MINUTES,
  limit = DEFAULT_LIMIT,
} = {}) {
  const staleRows = await database('estimates')
    .where({ source: 'estimator_engine', status: 'sending' })
    .whereNull('sent_at')
    .whereNull('scheduled_at')
    .whereRaw("estimate_data->'estimatorEngine'->'autoSendShadow'->>'verdict' = 'would_send'")
    .whereRaw("(estimate_data->'automation'->'autoSend'->>'claimedAt' IS NOT NULL OR estimate_data->'automation'->'autoSend'->>'claimed_at' IS NOT NULL)")
    .whereRaw("estimate_data->'automation'->'autoSend'->>'attemptedAt' IS NULL")
    .whereRaw("estimate_data->'automation'->'autoSend'->>'attempted_at' IS NULL")
    .whereRaw("estimate_data->'automation'->'autoSend'->>'blockedAt' IS NULL")
    .whereRaw("estimate_data->'automation'->'autoSend'->>'blocked_at' IS NULL")
    .orderBy('updated_at', 'asc')
    .limit(limit)
    .select('*');

  const result = { recovered: 0, blocked: 0 };
  for (const estimate of staleRows) {
    const summary = estimateShadowSummary(estimate.estimate_data || estimate.estimateData);
    const claimedAt = summary.autoSend.claimedAt || summary.autoSend.claimed_at;
    if (!isStaleAutoSendClaim(summary.autoSend, now, staleClaimMinutes)) continue;
    const recovery = staleAutoSendRecoveryDecision(summary.autoSend, estimate, now);
    const nextData = mergeAutoSendMetadata(estimate.estimate_data || estimate.estimateData, recovery.patch);
    const updated = await database('estimates')
      .where({ id: estimate.id, source: 'estimator_engine', status: 'sending' })
      .whereRaw("(estimate_data->'automation'->'autoSend'->>'claimedAt' = ? OR estimate_data->'automation'->'autoSend'->>'claimed_at' = ?)", [claimedAt, claimedAt])
      .whereRaw("estimate_data->'automation'->'autoSend'->>'attemptedAt' IS NULL")
      .whereRaw("estimate_data->'automation'->'autoSend'->>'attempted_at' IS NULL")
      .whereRaw("estimate_data->'automation'->'autoSend'->>'blockedAt' IS NULL")
      .whereRaw("estimate_data->'automation'->'autoSend'->>'blocked_at' IS NULL")
      .update({
        status: 'draft',
        send_method: null,
        estimate_data: JSON.stringify(nextData),
        updated_at: database.fn.now(),
      });
    if (recovery.includedSms) result.blocked += Number(updated || 0);
    else result.recovered += Number(updated || 0);
  }
  return result;
}

async function claimCallEstimateAutoSend(database, estimate, { now = new Date() } = {}) {
  const claimedAtIso = now.toISOString();
  const nextData = mergeAutoSendMetadata(estimate.estimate_data || estimate.estimateData, {
    claimedAt: claimedAtIso,
    sendMethod: DEFAULT_SEND_METHOD,
    lane: 'call_estimate_auto_send',
  });
  let query = database('estimates')
    .where({ id: estimate.id, source: 'estimator_engine', status: 'draft' })
    .whereNull('estimate_group_id')
    .whereNull('archived_at')
    .whereNull('sent_at')
    .whereNull('scheduled_at')
    .whereRaw("UPPER(pricing_authority) = 'SERVER'")
    .whereRaw("estimate_data->'proposal' IS NULL")
    .whereRaw("estimate_data->'estimatorEngine'->>'lane' = 'green'")
    .whereRaw("estimate_data->'estimatorEngine'->'autoSendShadow'->>'verdict' = 'would_send'")
    .whereRaw(`(
      estimate_data->'automation'->'autoSend' IS NULL
      OR (
        estimate_data->'automation'->'autoSend'->>'claimedAt' IS NULL
        AND estimate_data->'automation'->'autoSend'->>'claimed_at' IS NULL
        AND estimate_data->'automation'->'autoSend'->>'attemptedAt' IS NULL
        AND estimate_data->'automation'->'autoSend'->>'attempted_at' IS NULL
        AND estimate_data->'automation'->'autoSend'->>'blockedAt' IS NULL
        AND estimate_data->'automation'->'autoSend'->>'blocked_at' IS NULL
      )
    )`);
  // Pin exact Postgres updated_at::text from the read (JS Date truncates
  // microseconds) so a concurrent staff edit wins the race and resets the 4h timer.
  if (estimate.updated_at_exact) {
    query = query.whereRaw('updated_at::text = ?', [estimate.updated_at_exact]);
  } else if (estimate.updated_at) {
    query = query.where('updated_at', estimate.updated_at);
  }
  const [updated] = await query
    .update({
      status: 'sending',
      send_method: DEFAULT_SEND_METHOD,
      estimate_data: JSON.stringify(nextData),
      updated_at: database.fn.now(),
    })
    .returning('*');
  return updated ? { claimed: updated, claimedAtIso } : null;
}

function ownedSendingClaimGuard(claimedAtIso) {
  return (q) => q
    .where({ status: 'sending' })
    .whereRaw("estimate_data->'automation'->'autoSend'->>'claimedAt' = ?", [claimedAtIso]);
}

async function deliverClaimedCallEstimate({ database, claimed, claimedAtIso, now, sendEstimateNow }) {
  let sendResult;
  try {
    const sender = sendEstimateNow || require('../../routes/admin-estimates').sendEstimateNow;
    sendResult = await sender(claimed, DEFAULT_SEND_METHOD, {
      idempotencyKey: `call-estimate-auto-send:${claimed.id}`,
      now: () => now,
      callerPreClaimed: true,
      autoSend: true,
    });
  } catch (error) {
    await updateAutoSendMetadata(database, claimed, {
      attemptedAt: now.toISOString(),
      result: 'failed',
      error: String(error.message || error).slice(0, 1000),
    }, 'draft', { send_method: null }, ownedSendingClaimGuard(claimedAtIso));
    logger.error(`[call-estimate-auto-send] estimate ${claimed.id} failed: ${error.message}`);
    return 'failed';
  }

  if (sendResult?.sent) {
    // Delivery already succeeded — NEVER touch status or roll back to 'draft'
    // if post-send metadata bookkeeping fails.
    try {
      await updateAutoSendMetadata(database, claimed, {
        attemptedAt: now.toISOString(),
        result: 'sent',
        sentChannels: sendResult.sentChannels || [],
        failedChannels: sendResult.failedChannels || [],
      }, null);
    } catch (metaErr) {
      logger.warn(`[call-estimate-auto-send] post-send metadata update failed for ${claimed.id}: ${metaErr.message}`);
    }
    logger.info(`[call-estimate-auto-send] sent call-promised estimate ${claimed.id}`);
    return 'sent';
  }

  await updateAutoSendMetadata(database, claimed, {
    attemptedAt: now.toISOString(),
    result: 'not_sent',
    channels: sendResult?.channels || {},
    failedChannels: sendResult?.failedChannels || [],
  }, 'draft', { send_method: null }, ownedSendingClaimGuard(claimedAtIso));
  return 'failed';
}

async function blockIneligibleCallEstimate(database, estimate, reason, now) {
  const authorityBlock = reason === 'pricing_authority_not_server';
  return updateAutoSendMetadata(database, estimate, {
    blockedAt: now.toISOString(),
    blockedReason: reason,
  }, null, {}, (q) => {
    q.where({ status: estimate.status });
    if (authorityBlock) q.whereRaw(AUTO_SEND_BLOCK_STILL_NOT_SERVER_SQL);
    return q;
  });
}

async function processCallEstimateAutoSendBatch({
  database = db,
  now = new Date(),
  config = callEstimateAutoSendConfigFromEnv(),
  sendEstimateNow,
} = {}) {
  const staleClaims = await recoverStaleCallEstimateAutoSendClaims({
    database, now, staleClaimMinutes: config.staleClaimMinutes, limit: config.limit,
  });
  const hasCutoff = config.createdAfter instanceof Date && Number.isFinite(config.createdAfter.getTime());
  const candidates = await candidateCallEstimateAutoSends({
    database, now, delayMinutes: config.delayMinutes, limit: config.limit,
    createdAfter: hasCutoff ? config.createdAfter : null,
  });
  const results = {
    cutoffProblem: hasCutoff ? null : (config.createdAfterProblem || 'unset'),
    scanned: candidates.length,
    sent: 0,
    blocked: 0,
    failed: 0,
    skipped: 0,
    recovered: staleClaims.recovered,
    staleBlocked: staleClaims.blocked,
  };

  for (const estimate of candidates) {
    const elig = callEstimateAutoSendEligibility(estimate, { ...config, now });
    if (!elig.eligible) {
      if (CUTOFF_SKIP_REASONS.has(elig.reason)) { results.skipped += 1; continue; }
      const blocked = await blockIneligibleCallEstimate(database, estimate, elig.reason, now);
      results[blocked ? 'blocked' : 'skipped'] += 1;
      continue;
    }
    const callCheck = await checkCallAndCompetingQuotes(database, estimate);
    if (!callCheck.ok) {
      const blocked = await blockIneligibleCallEstimate(database, estimate, callCheck.reason, now);
      results[blocked ? 'blocked' : 'skipped'] += 1;
      continue;
    }
    const claim = await claimCallEstimateAutoSend(database, estimate, { now });
    if (!claim) { results.skipped += 1; continue; }
    const outcome = await deliverClaimedCallEstimate({
      database,
      claimed: claim.claimed,
      claimedAtIso: claim.claimedAtIso,
      now,
      sendEstimateNow,
    });
    results[outcome] += 1;
  }
  return results;
}

module.exports = {
  DEFAULT_DELAY_MINUTES,
  DEFAULT_LIMIT,
  DEFAULT_STALE_CLAIM_MINUTES,
  DEFAULT_SEND_METHOD,
  callEstimateAutoSendConfigFromEnv,
  callEstimateAutoSendEligibility,
  evaluateCallQuotePromise,
  candidateCallEstimateAutoSends,
  recoverStaleCallEstimateAutoSendClaims,
  claimCallEstimateAutoSend,
  processCallEstimateAutoSendBatch,
};
