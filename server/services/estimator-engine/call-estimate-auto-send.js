'use strict';

/**
 * Call-promised quote auto-send — Step 2 of call-auto-send-shadow.js (owner
 * 2026-11-28 "ok go", Wave 1B).
 *
 * Ships 100% DARK behind GATE_CALL_ESTIMATE_AUTO_SEND (strict 'true') and
 * requires a strict ISO-with-zone CALL_ESTIMATE_AUTO_SEND_CREATED_AFTER cutoff.
 *
 * Reuses the battle-tested atomic claim, metadata merge, stale-claim recovery,
 * and sendEstimateNow delivery path from lead-estimate-auto-send.js. Only
 * estimator_engine drafts stamped with autoSendShadow.verdict === 'would_send'
 * (zero hold reasons, zero unresolved fixes, SERVER pricing authority, no
 * authored commercial proposal, no termite/WDO or commercial text, not expired,
 * no conflicting quote already sent after the call) may send — and only after
 * the 4-hour staff edit/stop grace window (measured from the later of created_at
 * and updated_at so a staff edit resets the timer).
 *
 * Defaults to email-only ($0). Never sends SMS unless CALL_ESTIMATE_AUTO_SEND_METHOD
 * explicitly includes sms AND the call carries no ani_cannot_text / sms_declined /
 * do_not_contact_request signal.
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
const DEFAULT_SEND_METHOD = 'email'; // $0 email-first by default

const TERMITE_OR_COMMERCIAL_RE = /\b(termite|termites|wdo|wood[\s-]?destroying|subterranean|drywood|tenting|fumigation|bora[\s-]?care|sentricon|trelona|commercial|restaurant|warehouse|office\s+building|property\s+management|hoa|condo\s+association|apartment\s+complex|multi[\s-]?family|bid|rfp|proposal)\b/i;
const SIMPLE_EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;
const CUTOFF_SKIP_REASONS = new Set(['created_before_cutoff', 'created_after_cutoff_unset', 'delay_not_elapsed', 'already_attempted', 'already_blocked', 'already_claimed']);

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
    sendMethod: ['email', 'sms', 'both'].includes(env.CALL_ESTIMATE_AUTO_SEND_METHOD)
      ? env.CALL_ESTIMATE_AUTO_SEND_METHOD
      : DEFAULT_SEND_METHOD,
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

function hasUsableContactForMethod(estimate, sendMethod) {
  const email = String(estimate.customer_email || estimate.customerEmail || '').trim();
  const phone = String(estimate.customer_phone || estimate.customerPhone || '').replace(/\D/g, '');
  const hasEmail = SIMPLE_EMAIL_RE.test(email);
  const hasPhone = phone.length >= 10;
  if (sendMethod === 'email') return hasEmail;
  if (sendMethod === 'sms') return hasPhone;
  return hasEmail || hasPhone;
}

function estimateCarriesHeldScope(estimate, data) {
  const serviceKeys = Object.keys(parseJsonObject(data.services));
  const combined = [
    estimate.service_interest,
    estimate.serviceInterest,
    ...serviceKeys,
  ].filter(Boolean).join(' ');
  return data.isCommercial === true || data.is_commercial === true || TERMITE_OR_COMMERCIAL_RE.test(combined);
}

function checkRowStateForAutoSend(estimate, summary, now, staleClaimMinutes) {
  if (estimate.source !== 'estimator_engine') return 'not_estimator_engine_source';
  if (estimate.status !== 'draft') return 'not_draft';
  if (estimate.archived_at || estimate.archivedAt) return 'archived';
  if (estimate.sent_at || estimate.sentAt) return 'already_sent';
  if (estimate.scheduled_at || estimate.scheduledAt) return 'already_scheduled';
  const expiresAt = estimate.expires_at || estimate.expiresAt;
  if (expiresAt && Number.isFinite(new Date(expiresAt).getTime()) && new Date(expiresAt).getTime() <= now.getTime()) {
    return 'expired';
  }
  if (summary.autoSend.attemptedAt || summary.autoSend.attempted_at) return 'already_attempted';
  if (summary.autoSend.blockedAt || summary.autoSend.blocked_at) return 'already_blocked';
  const claimedAt = summary.autoSend.claimedAt || summary.autoSend.claimed_at;
  if (claimedAt && !isStaleAutoSendClaim(summary.autoSend, now, staleClaimMinutes)) return 'already_claimed';
  return null;
}

function checkShadowAndPricing(estimate, summary) {
  const { data, engine, shadow } = summary;
  if (data.proposal && typeof data.proposal === 'object') return 'authored_proposal';
  if (String(estimate.pricing_authority || estimate.pricingAuthority || '').toUpperCase() !== 'SERVER') {
    return 'pricing_authority_not_server';
  }
  if (!engine.callLogId) return 'missing_call_log_id';
  if (engine.linkage_invalidated_at || engine.invalidation_pending_at || engine.reprice_pending_at) {
    return 'estimator_linkage_or_reprice_pending';
  }
  if (shadow.verdict !== 'would_send') return 'shadow_verdict_not_would_send';
  if (Array.isArray(shadow.reasons) && shadow.reasons.length > 0) return 'shadow_has_hold_reasons';
  if (Array.isArray(shadow.fixes) && shadow.fixes.length > 0) return 'shadow_has_unresolved_fixes';
  if (estimateCarriesHeldScope(estimate, data)) return 'termite_or_commercial_hold';
  return null;
}

function checkTimingAndContact(estimate, config, now) {
  const sendMethod = config.sendMethod || DEFAULT_SEND_METHOD;
  if (!hasUsableContactForMethod(estimate, sendMethod)) return 'missing_delivery_contact';
  const createdAt = estimate.created_at || estimate.createdAt;
  const createdTime = createdAt ? new Date(createdAt).getTime() : NaN;
  if (!Number.isFinite(createdTime)) return 'missing_created_at';
  if (config.createdAfter !== undefined) {
    if (!(config.createdAfter instanceof Date) || !Number.isFinite(config.createdAfter.getTime())) {
      return 'created_after_cutoff_unset';
    }
    if (createdTime <= config.createdAfter.getTime()) return 'created_before_cutoff';
  }
  // 4-hour staff edit/stop grace window: measured from the later of created_at
  // and updated_at so a staff edit resets the timer instead of sending while
  // someone is actively working the draft.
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

function callExtractionBlocksSend(callRow, sendMethod) {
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
  if (sendMethod === 'sms' && extractions.some((x) => x.caller?.ani_cannot_text === true || x.consent?.sms_declined === true || x.sms_declined === true)) {
    return 'sms_declined_or_cannot_text';
  }
  return null;
}

async function checkCallAndCompetingQuotes(database, estimate, sendMethod) {
  const { engine } = estimateShadowSummary(estimate.estimate_data || estimate.estimateData);
  const callLogId = engine.callLogId;
  const callRow = await database('call_log')
    .where({ id: callLogId })
    .first('id', 'created_at', 'bridged_at', 'duration_seconds', 'direction', 'customer_id', 'disposition', 'ai_extraction', 'ai_extraction_enriched', 'v2_extraction_status');
  const callBlock = callExtractionBlocksSend(callRow, sendMethod);
  if (callBlock) return { ok: false, reason: callBlock };

  // Never send if another estimate for this call or customer was ALREADY sent
  // after the call started (for example staff hand-sent a quote during the 4h window).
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
    .where('created_at', '<=', graceCutoff)
    .where('created_at', '>', createdAfter)
    .whereNull('archived_at')
    .whereNull('sent_at')
    .whereNull('scheduled_at')
    .whereRaw("UPPER(pricing_authority) = 'SERVER'")
    .whereRaw("estimate_data->'proposal' IS NULL")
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
    .select('*');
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

async function claimCallEstimateAutoSend(database, estimate, { now = new Date(), sendMethod = DEFAULT_SEND_METHOD } = {}) {
  const nextData = mergeAutoSendMetadata(estimate.estimate_data || estimate.estimateData, {
    claimedAt: now.toISOString(),
    sendMethod,
    lane: 'call_estimate_auto_send',
  });
  let query = database('estimates')
    .where({ id: estimate.id, source: 'estimator_engine', status: 'draft' })
    .whereNull('archived_at')
    .whereNull('sent_at')
    .whereNull('scheduled_at')
    .whereRaw("UPPER(pricing_authority) = 'SERVER'")
    .whereRaw("estimate_data->'proposal' IS NULL")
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
  // Pin updated_at from the read so a concurrent staff edit wins the race
  // and resets the 4-hour grace window instead of being overwritten.
  if (estimate.updated_at) query = query.where('updated_at', estimate.updated_at);
  const [updated] = await query
    .update({
      status: 'sending',
      send_method: sendMethod,
      estimate_data: JSON.stringify(nextData),
      updated_at: database.fn.now(),
    })
    .returning('*');
  return updated || null;
}

async function deliverClaimedCallEstimate({ database, claimed, now, sendMethod, sendEstimateNow }) {
  try {
    const sender = sendEstimateNow || require('../../routes/admin-estimates').sendEstimateNow;
    const sendResult = await sender(claimed, sendMethod, {
      idempotencyKey: `call-estimate-auto-send:${claimed.id}`,
      now: () => now,
      callerPreClaimed: true,
      autoSend: true,
    });
    if (sendResult.sent) {
      const sentEstimate = await database('estimates').where({ id: claimed.id }).first();
      if (sentEstimate) {
        await updateAutoSendMetadata(database, sentEstimate, {
          attemptedAt: now.toISOString(),
          result: 'sent',
          sentChannels: sendResult.sentChannels || [],
          failedChannels: sendResult.failedChannels || [],
        });
      }
      logger.info(`[call-estimate-auto-send] sent call-promised estimate ${claimed.id}`);
      return 'sent';
    }
    await updateAutoSendMetadata(database, claimed, {
      attemptedAt: now.toISOString(),
      result: 'not_sent',
      channels: sendResult.channels || {},
      failedChannels: sendResult.failedChannels || [],
    }, 'draft', { send_method: null });
    return 'failed';
  } catch (error) {
    await updateAutoSendMetadata(database, claimed, {
      attemptedAt: now.toISOString(),
      result: 'failed',
      error: String(error.message || error).slice(0, 1000),
    }, 'draft', { send_method: null });
    logger.error(`[call-estimate-auto-send] estimate ${claimed.id} failed: ${error.message}`);
    return 'failed';
  }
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

  const claimedGroups = new Set();
  for (const estimate of candidates) {
    const elig = callEstimateAutoSendEligibility(estimate, { ...config, now });
    if (!elig.eligible) {
      if (CUTOFF_SKIP_REASONS.has(elig.reason)) { results.skipped += 1; continue; }
      const blocked = await blockIneligibleCallEstimate(database, estimate, elig.reason, now);
      results[blocked ? 'blocked' : 'skipped'] += 1;
      continue;
    }
    const callCheck = await checkCallAndCompetingQuotes(database, estimate, config.sendMethod);
    if (!callCheck.ok) {
      const blocked = await blockIneligibleCallEstimate(database, estimate, callCheck.reason, now);
      results[blocked ? 'blocked' : 'skipped'] += 1;
      continue;
    }
    if (estimate.estimate_group_id && claimedGroups.has(String(estimate.estimate_group_id))) {
      results.skipped += 1;
      continue;
    }
    const claimed = await claimCallEstimateAutoSend(database, estimate, { now, sendMethod: config.sendMethod });
    if (!claimed) { results.skipped += 1; continue; }
    if (estimate.estimate_group_id) claimedGroups.add(String(estimate.estimate_group_id));
    const outcome = await deliverClaimedCallEstimate({
      database, claimed, now, sendMethod: config.sendMethod, sendEstimateNow,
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
  candidateCallEstimateAutoSends,
  recoverStaleCallEstimateAutoSendClaims,
  claimCallEstimateAutoSend,
  processCallEstimateAutoSendBatch,
};
