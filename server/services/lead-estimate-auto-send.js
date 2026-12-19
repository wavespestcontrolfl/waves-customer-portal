const db = require('../models/db');
const logger = require('./logger');
const { hasHeldPartnerReferralForEstimate, NOT_HELD_PARTNER_LEAD_ESTIMATE_SQL } = require('./partner-referral-comms-hold');

const DEFAULT_DELAY_MINUTES = 5;
const DEFAULT_LIMIT = 10;
const DEFAULT_STALE_CLAIM_MINUTES = 30;
// EMPTY by default: no review reason is auto-send safe out of the box.
// 'property_measurements_defaulted' used to be allow-listed, which let
// quotes priced off SYNTHETIC 2,000/8,000 sqft defaults go out unreviewed —
// a lead with no measurements can auto-send a badly wrong number. Drafts
// with any review reason now park for a human pass; re-allow specific
// reasons deliberately via LEAD_ESTIMATE_AUTO_SEND_ALLOWED_REVIEW_REASONS.
const DEFAULT_ALLOWED_REVIEW_REASONS = [];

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

function parseAllowedReviewReasons(value) {
  const items = String(value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return items.length ? items : DEFAULT_ALLOWED_REVIEW_REASONS;
}

// The created-after cutoff (LEAD_ESTIMATE_AUTO_SEND_CREATED_AFTER) is the moment
// the auto-send gate became effective: only drafts created strictly after it
// may be texted or emailed, so turning the gate on can never send a quote to
// an old website lead. Strict ISO 8601 WITH an explicit zone (Z or +/-hh:mm);
// unset or unparseable fails closed, the scan sends nothing and says why.
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

function parseCreatedAfter(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return { createdAfter: null, createdAfterProblem: 'unset' };
  if (!ISO_WITH_ZONE.test(raw)) return { createdAfter: null, createdAfterProblem: 'unparseable' };
  const parsed = new Date(raw);
  if (!Number.isFinite(parsed.getTime())) return { createdAfter: null, createdAfterProblem: 'unparseable' };
  return { createdAfter: parsed, createdAfterProblem: null };
}

function createdAfterProblemMessage(problem) {
  return problem === 'unparseable'
    ? 'LEAD_ESTIMATE_AUTO_SEND_CREATED_AFTER is not an ISO 8601 timestamp with a zone (for example 2026-10-28T12:00:00Z)'
    : 'LEAD_ESTIMATE_AUTO_SEND_CREATED_AFTER is not set';
}

function leadEstimateAutoSendConfigFromEnv(env = process.env) {
  return {
    ...parseCreatedAfter(env.LEAD_ESTIMATE_AUTO_SEND_CREATED_AFTER),
    delayMinutes: parsePositiveInt(env.LEAD_ESTIMATE_AUTO_SEND_DELAY_MINUTES, DEFAULT_DELAY_MINUTES),
    limit: parsePositiveInt(env.LEAD_ESTIMATE_AUTO_SEND_LIMIT, DEFAULT_LIMIT),
    staleClaimMinutes: parsePositiveInt(
      env.LEAD_ESTIMATE_AUTO_SEND_STALE_CLAIM_MINUTES,
      DEFAULT_STALE_CLAIM_MINUTES
    ),
    allowedReviewReasons: parseAllowedReviewReasons(env.LEAD_ESTIMATE_AUTO_SEND_ALLOWED_REVIEW_REASONS),
    sendMethod: ['sms', 'email', 'both'].includes(env.LEAD_ESTIMATE_AUTO_SEND_METHOD)
      ? env.LEAD_ESTIMATE_AUTO_SEND_METHOD
      : 'both',
  };
}

function isStaleAutoSendClaim(autoSend = {}, now = new Date(), staleClaimMinutes = DEFAULT_STALE_CLAIM_MINUTES) {
  const claimedAt = autoSend.claimedAt || autoSend.claimed_at;
  if (!claimedAt) return false;
  const claimedTime = new Date(claimedAt).getTime();
  if (!Number.isFinite(claimedTime)) return false;
  return now.getTime() - claimedTime >= Number(staleClaimMinutes || DEFAULT_STALE_CLAIM_MINUTES) * 60 * 1000;
}

function staleAutoSendRecoveryDecision(autoSend = {}, estimate = {}, now = new Date()) {
  const staleSendMethod = autoSend.sendMethod || autoSend.send_method || estimate.send_method || 'both';
  const includedSms = staleSendMethod === 'sms' || staleSendMethod === 'both';
  return {
    includedSms,
    patch: {
      claimedAt: null,
      claimed_at: null,
      recoveredAt: now.toISOString(),
      recoveredReason: 'stale_claim',
      ...(includedSms
        ? {
            blockedAt: now.toISOString(),
            blockedReason: 'stale_claim_sms_idempotency_unknown',
            result: 'blocked',
          }
        : {}),
    },
  };
}

function minutesSince(value, now = new Date()) {
  const time = value ? new Date(value).getTime() : NaN;
  if (!Number.isFinite(time)) return null;
  return Math.max(0, Math.floor((now.getTime() - time) / 60000));
}

function mergeAutoSendMetadata(estimateData, patch) {
  const data = parseJsonObject(estimateData);
  const automation = parseJsonObject(data.automation);
  return {
    ...data,
    automation: {
      ...automation,
      autoSend: {
        ...parseJsonObject(automation.autoSend),
        ...patch,
      },
    },
  };
}

function leadAutomationSummary(estimateData) {
  const data = parseJsonObject(estimateData);
  const automation = parseJsonObject(data.automation);
  const gate = parseJsonObject(automation.leadEstimateAutomation);
  const draft = parseJsonObject(automation.draftEstimateAutomation);
  const review = [
    ...(Array.isArray(gate.review) ? gate.review : []),
    ...(Array.isArray(draft.review) ? draft.review : []),
  ].filter(Boolean);
  return {
    gate,
    draft,
    autoSend: parseJsonObject(automation.autoSend),
    status: draft.status || gate.status || null,
    generated: draft.generated === true,
    quoteRequired: draft.quoteRequired === true || data.quoteRequired === true,
    review: [...new Set(review)],
  };
}

// Never stamped blocked: a cutoff miss is a skip, not a verdict on the draft.
const CUTOFF_SKIP_REASONS = ['created_before_cutoff', 'created_after_cutoff_unset'];

function leadEstimateAutoSendEligibility(estimate = {}, options = {}) {
  const config = {
    delayMinutes: DEFAULT_DELAY_MINUTES,
    staleClaimMinutes: DEFAULT_STALE_CLAIM_MINUTES,
    allowedReviewReasons: DEFAULT_ALLOWED_REVIEW_REASONS,
    ...options,
  };
  const summary = leadAutomationSummary(estimate.estimate_data || estimate.estimateData);
  const allowedReview = new Set(config.allowedReviewReasons || []);
  const disallowedReview = summary.review.filter((reason) => !allowedReview.has(reason));
  const createdAt = estimate.created_at || estimate.createdAt;
  const createdTime = createdAt ? new Date(createdAt).getTime() : NaN;
  const now = options.now instanceof Date ? options.now : new Date();
  const delayMs = Number(config.delayMinutes || DEFAULT_DELAY_MINUTES) * 60 * 1000;

  if (estimate.source !== 'lead_webhook') return { eligible: false, reason: 'not_lead_webhook_source' };
  if (estimate.status !== 'draft') return { eligible: false, reason: 'not_draft' };
  if (estimate.archived_at || estimate.archivedAt) return { eligible: false, reason: 'archived' };
  if (summary.autoSend.attemptedAt || summary.autoSend.attempted_at) return { eligible: false, reason: 'already_attempted' };
  if (summary.autoSend.blockedAt || summary.autoSend.blocked_at) return { eligible: false, reason: 'already_blocked' };
  if (
    (summary.autoSend.claimedAt || summary.autoSend.claimed_at)
    && !isStaleAutoSendClaim(summary.autoSend, now, config.staleClaimMinutes)
  ) {
    return { eligible: false, reason: 'already_claimed' };
  }
  if (summary.status !== 'generated' || !summary.generated) return { eligible: false, reason: 'not_generated' };
  if (summary.quoteRequired) return { eligible: false, reason: 'quote_required' };
  // Automation delivers ONLY a price the engine verified: the row must carry
  // the explicit SERVER authority stamp (validation audit SEC-002,
  // 2026-09-02; pre-push codex P0 — a negative CLIENT_FALLBACK check failed
  // open for null / unknown stamps). Gate or no gate; the operator re-saves
  // an unstamped or fallback row through the engine or sends it by hand.
  // An authored commercial proposal is never automation's to send (GH codex
  // P1 r30): its totals are the operator's, not generateEstimate's, even
  // when the generated draft underneath still carries the SERVER stamp.
  const proposalData = parseJsonObject(estimate.estimate_data || estimate.estimateData)?.proposal;
  if (proposalData && typeof proposalData === 'object') {
    return { eligible: false, reason: 'authored_proposal' };
  }
  if (String(estimate.pricing_authority || estimate.pricingAuthority || '').toUpperCase() !== 'SERVER') {
    return { eligible: false, reason: 'pricing_authority_not_server' };
  }
  if (disallowedReview.length > 0) {
    return { eligible: false, reason: 'disallowed_review_reasons', review: disallowedReview };
  }
  if (!estimate.customer_phone && !estimate.customerPhone && !estimate.customer_email && !estimate.customerEmail) {
    return { eligible: false, reason: 'missing_delivery_contact' };
  }
  if (!Number.isFinite(createdTime)) return { eligible: false, reason: 'missing_created_at' };
  // Created-after cutoff. Config built by leadEstimateAutoSendConfigFromEnv
  // always carries `createdAfter` (a Date, or null = unset/unparseable = fail
  // closed). A caller that passes no `createdAfter` key at all is a pure
  // policy check and is not cut off.
  if (config.createdAfter !== undefined) {
    if (!(config.createdAfter instanceof Date) || !Number.isFinite(config.createdAfter.getTime())) {
      return { eligible: false, reason: 'created_after_cutoff_unset' };
    }
    if (createdTime <= config.createdAfter.getTime()) {
      return { eligible: false, reason: 'created_before_cutoff' };
    }
  }
  if ((now.getTime() - createdTime) < delayMs) return { eligible: false, reason: 'delay_not_elapsed' };

  return { eligible: true, reason: null };
}

function leadEstimateAutoSendAuditRow(estimate = {}, options = {}) {
  const config = {
    delayMinutes: DEFAULT_DELAY_MINUTES,
    staleClaimMinutes: DEFAULT_STALE_CLAIM_MINUTES,
    allowedReviewReasons: DEFAULT_ALLOWED_REVIEW_REASONS,
    sendMethod: 'both',
    ...options,
  };
  const now = options.now instanceof Date ? options.now : new Date();
  const summary = leadAutomationSummary(estimate.estimate_data || estimate.estimateData);
  const base = {
    id: estimate.id,
    status: estimate.status || null,
    createdAt: estimate.created_at || estimate.createdAt || null,
    ageMinutes: minutesSince(estimate.created_at || estimate.createdAt, now),
    leadSource: estimate.lead_source || estimate.leadSource || null,
    leadSourceDetail: estimate.lead_source_detail || estimate.leadSourceDetail || null,
    serviceInterest: estimate.service_interest || estimate.serviceInterest || null,
    monthlyTotal: estimate.monthly_total ?? estimate.monthlyTotal ?? null,
    oneTimeTotal: estimate.onetime_total ?? estimate.oneTimeTotal ?? estimate.onetimeTotal ?? null,
    contact: {
      hasPhone: !!(estimate.customer_phone || estimate.customerPhone),
      hasEmail: !!(estimate.customer_email || estimate.customerEmail),
    },
    automation: {
      status: summary.status,
      generated: summary.generated,
      quoteRequired: summary.quoteRequired,
      review: summary.review,
      autoSend: {
        claimedAt: summary.autoSend.claimedAt || summary.autoSend.claimed_at || null,
        attemptedAt: summary.autoSend.attemptedAt || summary.autoSend.attempted_at || null,
        blockedAt: summary.autoSend.blockedAt || summary.autoSend.blocked_at || null,
        blockedReason: summary.autoSend.blockedReason || summary.autoSend.blocked_reason || null,
        sendMethod: summary.autoSend.sendMethod || summary.autoSend.send_method || estimate.send_method || null,
      },
    },
    scheduledAt: estimate.scheduled_at || estimate.scheduledAt || null,
    sentAt: estimate.sent_at || estimate.sentAt || null,
  };

  const claimedAt = summary.autoSend.claimedAt || summary.autoSend.claimed_at;
  const attemptedAt = summary.autoSend.attemptedAt || summary.autoSend.attempted_at;
  const blockedAt = summary.autoSend.blockedAt || summary.autoSend.blocked_at;
  const staleClaim = isStaleAutoSendClaim(summary.autoSend, now, config.staleClaimMinutes);
  const matchesStaleRecoveryPredicates = estimate.status === 'sending'
    && claimedAt
    && staleClaim
    && !attemptedAt
    && !blockedAt
    && !base.sentAt
    && !base.scheduledAt
    && summary.status === 'generated';
  if (matchesStaleRecoveryPredicates) {
    const recovery = staleAutoSendRecoveryDecision(summary.autoSend, estimate, now);
    const recoveredEstimate = {
      ...estimate,
      status: 'draft',
      estimate_data: mergeAutoSendMetadata(estimate.estimate_data || estimate.estimateData, recovery.patch),
    };
    const recoveredEligibility = recovery.includedSms
      ? { eligible: false, reason: 'stale_claim_sms_idempotency_unknown' }
      : leadEstimateAutoSendEligibility(recoveredEstimate, { ...config, now });
    return {
      ...base,
      phase: options.phase || null,
      action: recovery.includedSms
        ? 'stale_block_sms_replay'
        : recoveredEligibility.eligible
        ? 'stale_recover_then_send'
        : 'stale_recover_then_block',
      wouldSend: !recovery.includedSms && recoveredEligibility.eligible,
      eligibility: recoveredEligibility,
      staleClaim: true,
      staleRecovery: {
        includedSms: recovery.includedSms,
        wouldRecover: !recovery.includedSms,
        wouldBlock: recovery.includedSms,
      },
    };
  }

  const eligibility = leadEstimateAutoSendEligibility(estimate, { ...config, now });
  let action = 'blocked';
  if (eligibility.eligible) action = 'would_send';
  else if (eligibility.reason === 'delay_not_elapsed') action = 'waiting';
  else if (CUTOFF_SKIP_REASONS.includes(eligibility.reason)
    || ['already_attempted', 'already_blocked', 'already_claimed'].includes(eligibility.reason)) action = 'skipped';

  return {
    ...base,
    phase: options.phase || null,
    action,
    wouldSend: eligibility.eligible,
    eligibility,
    staleClaim: !!(claimedAt && staleClaim),
    staleRecovery: null,
  };
}

async function candidateLeadEstimateAutoSends({
  database = db,
  now = new Date(),
  delayMinutes = DEFAULT_DELAY_MINUTES,
  limit = DEFAULT_LIMIT,
  createdAfter = null,
} = {}) {
  // Fail closed: no valid created-after cutoff, no candidates.
  if (!(createdAfter instanceof Date) || !Number.isFinite(createdAfter.getTime())) return [];
  const cutoff = new Date(now.getTime() - delayMinutes * 60 * 1000);
  return database('estimates')
    .where({ source: 'lead_webhook', status: 'draft' })
    .where('created_at', '<=', cutoff)
    .where('created_at', '>', createdAfter)
    // A draft staff superseded with the lead's real estimate is archived;
    // mailing it would send the customer a second quote.
    .whereNull('archived_at')
    .whereNull('sent_at')
    .whereNull('scheduled_at')
    .whereRaw("estimate_data->'automation'->'draftEstimateAutomation'->>'status' = 'generated'")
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
    .whereRaw(NOT_HELD_PARTNER_LEAD_ESTIMATE_SQL)
    .orderBy('created_at', 'asc')
    .limit(limit)
    .select('*');
}

async function staleLeadEstimateAutoSendClaimCandidates({
  database = db,
  limit = DEFAULT_LIMIT,
} = {}) {
  return database('estimates')
    .where({ source: 'lead_webhook', status: 'sending' })
    .whereNull('sent_at')
    .whereNull('scheduled_at')
    .whereRaw("estimate_data->'automation'->'draftEstimateAutomation'->>'status' = 'generated'")
    .whereRaw(`(
      estimate_data->'automation'->'autoSend'->>'claimedAt' IS NOT NULL
      OR estimate_data->'automation'->'autoSend'->>'claimed_at' IS NOT NULL
    )`)
    .whereRaw("estimate_data->'automation'->'autoSend'->>'attemptedAt' IS NULL")
    .whereRaw("estimate_data->'automation'->'autoSend'->>'attempted_at' IS NULL")
    .whereRaw("estimate_data->'automation'->'autoSend'->>'blockedAt' IS NULL")
    .whereRaw("estimate_data->'automation'->'autoSend'->>'blocked_at' IS NULL")
    .orderBy('updated_at', 'asc')
    .limit(limit)
    .select('*');
}

async function previewLeadEstimateAutoSendAudit({
  database = db,
  now = new Date(),
  config = leadEstimateAutoSendConfigFromEnv(),
  limit = config.limit || DEFAULT_LIMIT,
} = {}) {
  const [staleRows, candidateRows] = await Promise.all([
    staleLeadEstimateAutoSendClaimCandidates({ database, limit }),
    candidateLeadEstimateAutoSends({
      database,
      now,
      delayMinutes: config.delayMinutes,
      limit,
      createdAfter: config.createdAfter,
    }),
  ]);

  const staleEstimates = staleRows.map((estimate) => leadEstimateAutoSendAuditRow(estimate, {
    ...config,
    now,
    phase: 'stale_claim_recovery',
  }));
  const candidateEstimates = candidateRows.map((estimate) => leadEstimateAutoSendAuditRow(estimate, {
    ...config,
    now,
    phase: 'candidate_send',
  }));
  const estimates = [...staleEstimates, ...candidateEstimates];
  const counts = estimates.reduce((acc, row) => {
    acc.total += 1;
    acc.actions[row.action] = (acc.actions[row.action] || 0) + 1;
    const reason = row.eligibility?.reason || 'eligible';
    acc.reasons[reason] = (acc.reasons[reason] || 0) + 1;
    if (row.wouldSend) acc.wouldSend += 1;
    if (row.action === 'stale_recover_then_send') acc.staleRecoverThenSend += 1;
    if (row.action === 'stale_block_sms_replay') acc.staleBlockedSmsReplay += 1;
    return acc;
  }, {
    total: 0,
    wouldSend: 0,
    staleRecoverThenSend: 0,
    staleBlockedSmsReplay: 0,
    actions: {},
    reasons: {},
  });

  return {
    generatedAt: now.toISOString(),
    config: {
      delayMinutes: config.delayMinutes,
      staleClaimMinutes: config.staleClaimMinutes,
      allowedReviewReasons: config.allowedReviewReasons,
      sendMethod: config.sendMethod,
      limit,
      createdAfter: config.createdAfter instanceof Date ? config.createdAfter.toISOString() : null,
      createdAfterProblem: config.createdAfter instanceof Date ? null : (config.createdAfterProblem || 'unset'),
    },
    counts,
    phases: {
      staleClaimRecovery: staleEstimates.length,
      candidateSend: candidateEstimates.length,
    },
    estimates,
  };
}

async function recoverStaleLeadEstimateAutoSendClaims({
  database = db,
  now = new Date(),
  staleClaimMinutes = DEFAULT_STALE_CLAIM_MINUTES,
  limit = DEFAULT_LIMIT,
} = {}) {
  const possibleStaleClaims = await staleLeadEstimateAutoSendClaimCandidates({ database, limit });

  const result = { recovered: 0, blocked: 0 };
  for (const estimate of possibleStaleClaims) {
    const summary = leadAutomationSummary(estimate.estimate_data || estimate.estimateData);
    const claimedAt = summary.autoSend.claimedAt || summary.autoSend.claimed_at;
    if (!isStaleAutoSendClaim(summary.autoSend, now, staleClaimMinutes)) continue;

    const recovery = staleAutoSendRecoveryDecision(summary.autoSend, estimate, now);
    const nextData = mergeAutoSendMetadata(estimate.estimate_data || estimate.estimateData, recovery.patch);
    const updated = await database('estimates')
      .where({ id: estimate.id, source: 'lead_webhook', status: 'sending' })
      .whereRaw(`(
        estimate_data->'automation'->'autoSend'->>'claimedAt' = ?
        OR estimate_data->'automation'->'autoSend'->>'claimed_at' = ?
      )`, [claimedAt, claimedAt])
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

async function claimLeadEstimateAutoSend(database, estimate, { now = new Date(), sendMethod = 'both' } = {}) {
  const nextData = mergeAutoSendMetadata(estimate.estimate_data || estimate.estimateData, {
    claimedAt: now.toISOString(),
    sendMethod,
  });

  const [updated] = await database('estimates')
    .where({ id: estimate.id, source: 'lead_webhook', status: 'draft' })
    .whereNull('archived_at')
    .whereNull('sent_at')
    .whereNull('scheduled_at')
    .whereRaw("estimate_data->'automation'->'draftEstimateAutomation'->>'status' = 'generated'")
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
    // Engine-authoritative pricing re-asserted ON the claim, gate or no gate
    // (pre-push codex P0s): eligibility required the SERVER stamp on a
    // pre-read, and a revision replacing it between that read and this
    // UPDATE must lose the race — only an engine-verified price is ever
    // auto-sent (fail closed on null / unknown stamps).
    .whereRaw("UPPER(pricing_authority) = 'SERVER'")
    // No authored proposal object on the row (GH codex P1 r30).
    .whereRaw("estimate_data->'proposal' IS NULL")
    .update({
      status: 'sending',
      send_method: sendMethod,
      estimate_data: JSON.stringify(nextData),
      updated_at: database.fn.now(),
    })
    .returning('*');
  return updated || null;
}

// The pricing-authority block is written only while the row is still NOT
// SERVER (GH codex P2 r6): an operator's engine re-save landing between the
// eligibility read and the block write must not be stamped already_blocked
// for good — the guarded UPDATE zero-rows and the next scan re-evaluates.
const AUTO_SEND_BLOCK_STILL_NOT_SERVER_SQL = "COALESCE(UPPER(pricing_authority), '') <> 'SERVER'";

// `guard`: optional (query) => query refinement applied to the UPDATE's
// WHERE — a caller-supplied predicate the write must still satisfy.
async function updateAutoSendMetadata(database, estimate, patch, status = estimate.status, extraUpdate = {}, guard = null) {
  // ATOMIC merge of automation.autoSend into the row's CURRENT JSONB — never
  // a wholesale serialization of the caller's pre-send object. A send can
  // rewrite estimate_data mid-flight (the lead-service park, its
  // revert-pending marker, the handoff witness, the delivery claim), and
  // writing a stale snapshot would erase those while the parked totals stay
  // in the columns (GH codex r5 P1 + pre-push P1 on #3711). Same key shape
  // mergeAutoSendMetadata produces, applied server-side.
  const patchJson = JSON.stringify(parseJsonObject(patch));
  let query = database('estimates').where({ id: estimate.id });
  if (typeof guard === 'function') query = guard(query) || query;
  const [updated] = await query
    .update({
      // A null status writes NO status: a block must never move a row that a
      // concurrent send has already carried past the candidate's stale
      // status (pre-push codex P1).
      ...(status != null ? { status } : {}),
      estimate_data: database.raw(
        "jsonb_set(jsonb_set(COALESCE(estimate_data, '{}'::jsonb), '{automation}', COALESCE(estimate_data->'automation', '{}'::jsonb)), '{automation,autoSend}', COALESCE(estimate_data->'automation'->'autoSend', '{}'::jsonb) || ?::jsonb)",
        [patchJson],
      ),
      updated_at: database.fn.now(),
      ...extraUpdate,
    })
    .returning('*');
  return updated;
}

const cleanStr = (v) => String(v || '').trim();
const normText = (v) => cleanStr(v).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const zip5 = (v) => (cleanStr(v).match(/\d{5}/) || [''])[0];

function formatAddressParts(line1, line2, city, state, zip) {
  const { normalizeUnitLine, splitStreetLineUnit, unitLineValueKey } = require('../utils/address-normalizer');
  let street1 = cleanStr(line1);
  let unit = normalizeUnitLine(line2);
  if (street1 && unit) {
    const inline = splitStreetLineUnit(street1);
    if (inline.unit && unitLineValueKey(normalizeUnitLine(inline.unit)) === unitLineValueKey(unit)) {
      street1 = inline.street;
    } else if (street1.toLowerCase().includes(unit.toLowerCase())) {
      unit = '';
    }
  }
  const street = [street1, unit].filter(Boolean).join(' ');
  const stateZip = [state, zip].map(cleanStr).filter(Boolean).join(' ');
  return [street, cleanStr(city), stateZip].filter(Boolean).join(', ');
}

function fieldAgreesWithProperty(kind, visitVal, propVal) {
  if (!cleanStr(visitVal)) return true;
  if (!cleanStr(propVal)) return false;
  if (kind === 'zip') return zip5(visitVal) === zip5(propVal);
  if (kind === 'line1') {
    const { parseDisplayAddress } = require('./lead-address-unverified');
    const { splitStreetLineUnit } = require('../utils/address-normalizer');
    const a = parseDisplayAddress(splitStreetLineUnit(visitVal).street || visitVal).street || normText(visitVal);
    const b = parseDisplayAddress(splitStreetLineUnit(propVal).street || propVal).street || normText(propVal);
    return Boolean(a && b && a === b);
  }
  return normText(visitVal) === normText(propVal);
}

function partialServiceAgreesWithProperty(visit, prop) {
  const { premiseUnitKey } = require('../utils/address-normalizer');
  const visitUnit = premiseUnitKey(visit.service_address_line1, visit.service_address_line2);
  const propUnit = premiseUnitKey(prop.address_line1, prop.address_line2);
  if (visitUnit && (!propUnit || visitUnit !== propUnit)) return false;
  return fieldAgreesWithProperty('line1', visit.service_address_line1, prop.address_line1)
    && fieldAgreesWithProperty('city', visit.service_address_city, prop.city)
    && fieldAgreesWithProperty('state', visit.service_address_state, prop.state)
    && fieldAgreesWithProperty('zip', visit.service_address_zip, prop.zip);
}

function joinPropertyUnits(cpLine1, cpLine2) {
  const { normalizeUnitLine, splitStreetLineUnit, unitLineValueKey } = require('../utils/address-normalizer');
  const u1 = normalizeUnitLine(splitStreetLineUnit(cleanStr(cpLine1)).unit);
  const u2 = normalizeUnitLine(cpLine2);
  if (u1 && u2 && unitLineValueKey(u1) === unitLineValueKey(u2)) return u2;
  return [u1, u2].filter(Boolean).join(' ');
}

function visitDisplayAddress(visit) {
  if (!visit) return '';
  const { premiseUnitKey, splitStreetLineUnit } = require('../utils/address-normalizer');
  const hasVisitUnit = Boolean(premiseUnitKey(visit.service_address_line1, visit.service_address_line2));
  const visitLine1 = cleanStr(visit.service_address_line1);
  const baseLine1 = visitLine1 || (splitStreetLineUnit(cleanStr(visit.cp_address_line1)).street || visit.cp_address_line1);
  const hydratedUnit = hasVisitUnit
    ? cleanStr(visit.service_address_line2)
    : joinPropertyUnits(visit.cp_address_line1, visit.cp_address_line2);
  const merged = formatAddressParts(
    baseLine1,
    hydratedUnit,
    cleanStr(visit.service_address_city) || visit.cp_city,
    cleanStr(visit.service_address_state) || visit.cp_state,
    cleanStr(visit.service_address_zip) || visit.cp_zip,
  );
  if (merged) return merged;
  return cleanStr(visit.address);
}

async function attachVisitPropertyAddresses(database, visits) {
  const list = Array.isArray(visits) ? visits : [];
  const propIds = [...new Set(list.filter((v) => v?.property_id).map((v) => String(v.property_id)))];
  if (!propIds.length) return list;
  const propQuery = typeof database === 'function' ? database('customer_properties') : null;
  if (!propQuery || typeof propQuery.whereIn !== 'function' || typeof propQuery.select !== 'function') return list;
  const propRows = await propQuery
    .whereIn('id', propIds)
    .select('id', 'address_line1', 'address_line2', 'city', 'state', 'zip');
  const byId = new Map((Array.isArray(propRows) ? propRows : []).map((p) => [String(p.id), p]));
  if (!byId.size) return list;
  return list.map((v) => {
    const prop = v?.property_id ? byId.get(String(v.property_id)) : null;
    if (!prop || !partialServiceAgreesWithProperty(v, prop)) return v;
    return {
      ...v,
      cp_address_line1: prop.address_line1,
      cp_address_line2: prop.address_line2,
      cp_city: prop.city,
      cp_state: prop.state,
      cp_zip: prop.zip,
    };
  });
}

function bookingMatchesSameAddress(visit, estimate, estAddr) {
  const visitAddr = visitDisplayAddress(visit);
  if (!estAddr || !visitAddr) return false;
  const { sameProperty } = require('./estimate-draft-retire');
  return sameProperty({
    draft_property_id: estimate.property_id || null,
    draft_address: estAddr,
    sent_property_id: visit?.property_id || null,
    sent_address: visitAddr,
  });
}

function bookingMatchesDraft(visit, estimate) {
  const srcEstId = visit?.source_estimate_id ?? visit?.estimate_id;
  if (srcEstId && String(srcEstId) === String(estimate.id)) return true;
  if (estimate.property_id && visit?.property_id) return String(visit.property_id) === String(estimate.property_id);
  const estAddr = String(estimate.address || '').trim();
  if (estAddr) return bookingMatchesSameAddress(visit, estimate, estAddr);
  return !estimate.property_id;
}

// Guard against auto-sending a stale ghost draft when the customer already booked a live visit
// or already received a real delivered/accepted estimate for the same property after the draft was created.
async function findAutoSendCustomerConflict(database, estimate) {
  if (!estimate?.customer_id || !estimate?.created_at) return null;
  const createdAt = new Date(estimate.created_at);
  if (Number.isNaN(createdAt.getTime())) return null;
  const { whereLiveBooking } = require('./admin-alert-relevance');
  const rawLaterVisits = await whereLiveBooking(database('scheduled_services').where({ customer_id: estimate.customer_id }).where('created_at', '>', createdAt))
    .select(
      'id', 'property_id', 'source_estimate_id', 'created_at',
      'service_address_line1', 'service_address_line2', 'service_address_city', 'service_address_state', 'service_address_zip',
    );
  const laterVisits = await attachVisitPropertyAddresses(database, rawLaterVisits);
  if (laterVisits.some((v) => bookingMatchesDraft(v, estimate))) return 'customer_already_booked';
  const { handedOffWithin, whereEstimateCustomerOwnership } = require('./call-commitments');
  const { sameProperty } = require('./estimate-draft-retire');
  const laterSent = await whereEstimateCustomerOwnership(
    handedOffWithin(
      database('estimates')
        .whereNull('estimates.archived_at')
        .whereNot('estimates.id', estimate.id)
        .where('estimates.created_at', '>', createdAt),
      createdAt,
    ),
    estimate.customer_id,
  ).select('estimates.id', 'estimates.property_id', 'estimates.address');
  const supersedes = (laterSent || []).some((sent) => sameProperty({
    draft_property_id: estimate.property_id || null,
    draft_address: estimate.address || '',
    sent_property_id: sent.property_id || null,
    sent_address: sent.address || '',
  }));
  return supersedes ? 'superseded_by_sent_estimate' : null;
}

async function blockAutoSendCandidate(database, estimate, now, { reason, review }) {
  const blockedRow = await updateAutoSendMetadata(database, estimate, {
    blockedAt: now.toISOString(),
    blockedReason: reason,
    blockedReviewReasons: review || [],
  }, null, {}, (q) => {
    q.where({ status: estimate.status });
    if (reason === 'pricing_authority_not_server') q.whereRaw(AUTO_SEND_BLOCK_STILL_NOT_SERVER_SQL);
    return q;
  });
  return blockedRow ? 'blocked' : 'skipped';
}

async function revertClaimedConflict(database, claimed, now, reason) {
  const claimedAt = now.toISOString();
  return updateAutoSendMetadata(database, claimed, {
    blockedAt: claimedAt,
    blockedReason: reason,
    blockedReviewReasons: [],
  }, 'draft', { send_method: null }, (q) => q.where({ status: 'sending' })
    .whereRaw("estimate_data->'automation'->'autoSend'->>'claimedAt' = ?", [claimedAt]));
}

async function releaseClaimedPartnerHold(database, claimed, now) {
  const claimedAt = now.toISOString();
  return updateAutoSendMetadata(database, claimed, {
    claimedAt: null,
    claimed_at: null,
    sendMethod: null,
  }, 'draft', { send_method: null }, (q) => q.where({ status: 'sending' })
    .whereRaw("estimate_data->'automation'->'autoSend'->>'claimedAt' = ?", [claimedAt]));
}

async function claimOrBlockConflict(database, estimate, { now, sendMethod }) {
  const preConflict = await findAutoSendCustomerConflict(database, estimate);
  if (preConflict) {
    return { outcome: await blockAutoSendCandidate(database, estimate, now, { reason: preConflict }), claimed: null };
  }
  const claimed = await claimLeadEstimateAutoSend(database, estimate, { now, sendMethod });
  if (!claimed) return { outcome: 'skipped', claimed: null };
  // Recheck partner consent hold after claiming so a partner attribution committed
  // in the check-to-claim window releases the claim cleanly without permanently blocking.
  if (await hasHeldPartnerReferralForEstimate(database, claimed)) {
    await releaseClaimedPartnerHold(database, claimed, now);
    return { outcome: 'skipped', claimed: null };
  }
  // Recheck after claiming so a booking or competing quote committed in the
  // check-to-claim race window reverts the claim instead of sending stale work.
  const postConflict = await findAutoSendCustomerConflict(database, claimed);
  if (postConflict) {
    const reverted = await revertClaimedConflict(database, claimed, now, postConflict);
    return { outcome: reverted ? 'blocked' : 'skipped', claimed: null };
  }
  return { outcome: null, claimed };
}
// Log the missing/bad cutoff once per change, not every 5-minute tick.
let lastLoggedCutoffProblem = null;

async function resolveAutoSendEligibility(database, estimate, config, now) {
  const base = leadEstimateAutoSendEligibility(estimate, { ...config, now });
  if (!base.eligible) return base;
  if (await hasHeldPartnerReferralForEstimate(database, estimate)) {
    return { eligible: false, reason: 'partner_referral_comms_hold' };
  }
  return base;
}

async function processLeadEstimateAutoSendBatch({
  database = db,
  now = new Date(),
  config = leadEstimateAutoSendConfigFromEnv(),
  sendEstimateNow,
} = {}) {
  const staleClaims = await recoverStaleLeadEstimateAutoSendClaims({
    database,
    now,
    staleClaimMinutes: config.staleClaimMinutes,
    limit: config.limit,
  });

  const hasCutoff = config.createdAfter instanceof Date && Number.isFinite(config.createdAfter.getTime());
  if (!hasCutoff) {
    const problem = config.createdAfterProblem || 'unset';
    if (lastLoggedCutoffProblem !== problem) {
      lastLoggedCutoffProblem = problem;
      logger.warn(`[lead-estimate-auto-send] sending nothing: ${createdAfterProblemMessage(problem)}`);
    }
  } else {
    lastLoggedCutoffProblem = null;
  }
  const candidates = await candidateLeadEstimateAutoSends({
    database,
    now,
    delayMinutes: config.delayMinutes,
    limit: config.limit,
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

  const claimedGroupIdsThisScan = new Set();
  for (const estimate of candidates) {
    const eligibility = await resolveAutoSendEligibility(database, estimate, config, now);
    if (!eligibility.eligible) {
      if (CUTOFF_SKIP_REASONS.includes(eligibility.reason)
        || ['delay_not_elapsed', 'already_attempted', 'already_blocked', 'already_claimed', 'partner_referral_comms_hold'].includes(eligibility.reason)) {
        results.skipped += 1;
        continue;
      }
      // The block is metadata only — it never writes status — and it lands
      // only on the row as the candidate read saw it: same status (a
      // concurrent gate-off manual send may have moved a fallback row to
      // 'sending'/'sent'; resetting it to draft would re-deliver — pre-push
      // codex P1) and, for an authority block, still not SERVER (an engine
      // re-save since the read must not be stamped already_blocked). A
      // zero-row result is skipped; the next scan judges the row afresh.
      const outcome = await blockAutoSendCandidate(database, estimate, now, eligibility);
      results[outcome] += 1;
      continue;
    }

    // One auto-send per estimate GROUP per scan (codex #3248 r8): sending
    // any member publishes its siblings, and two workers pre-claiming
    // different members would deadlock into mutual aborts that stamp
    // attemptedAt on both — permanently disqualifying the group. Skip a
    // member whose group was already claimed this scan or has a mid-send
    // member; the group send covers it, or the next scan retries.
    if (estimate.estimate_group_id) {
      if (claimedGroupIdsThisScan.has(String(estimate.estimate_group_id))) {
        results.skipped += 1;
        continue;
      }
      const midSend = await database('estimates')
        .where({ estimate_group_id: estimate.estimate_group_id, status: 'sending' })
        .whereNot({ id: estimate.id })
        .first('id');
      if (midSend) {
        results.skipped += 1;
        continue;
      }
    }

    const { outcome: claimOutcome, claimed } = await claimOrBlockConflict(database, estimate, {
      now,
      sendMethod: config.sendMethod,
    });
    if (!claimed) {
      results[claimOutcome] += 1;
      continue;
    }
    if (estimate.estimate_group_id) {
      claimedGroupIdsThisScan.add(String(estimate.estimate_group_id));
    }

    try {
      const sender = sendEstimateNow || require('../routes/admin-estimates').sendEstimateNow;
      const sendResult = await sender(claimed, config.sendMethod, {
        idempotencyKey: `lead-estimate-auto-send:${claimed.id}`,
        now: () => now,
        // This path claims the row before calling (codex #3248 r6 contract).
        callerPreClaimed: true,
        // Automation policy for the group preflight: every published
        // sibling must carry engine-authoritative pricing regardless of
        // GATE_SEND_REQUIRES_SERVER_PRICING (pre-push codex P0).
        autoSend: true,
      });
      if (sendResult.sent) {
        const sentEstimate = await database('estimates').where({ id: claimed.id }).first();
        if (sentEstimate) {
          // Preserve the status sendEstimateNow settled on — a customer who
          // opens the link mid-send finalizes the row as `viewed`, so don't
          // force it back to `sent` (which would drop it from viewed/follow-up
          // metrics). updateAutoSendMetadata defaults status to sentEstimate.status.
          await updateAutoSendMetadata(database, sentEstimate, {
            attemptedAt: now.toISOString(),
            result: 'sent',
            sentChannels: sendResult.sentChannels || [],
            failedChannels: sendResult.failedChannels || [],
          });
        }
        results.sent += 1;
        logger.info(`[lead-estimate-auto-send] sent estimate ${claimed.id}`);
      } else {
        await updateAutoSendMetadata(database, claimed, {
          attemptedAt: now.toISOString(),
          result: 'not_sent',
          channels: sendResult.channels || {},
          failedChannels: sendResult.failedChannels || [],
        }, 'draft', { send_method: null });
        results.failed += 1;
      }
    } catch (error) {
      if (error?.code === 'PARTNER_REFERRAL_COMMS_HOLD' && error.definiteNotSent === true) {
        await releaseClaimedPartnerHold(database, claimed, now);
        results.skipped += 1;
        continue;
      }
      await updateAutoSendMetadata(database, claimed, {
        attemptedAt: now.toISOString(),
        result: 'failed',
        error: String(error.message || error).slice(0, 1000),
      }, 'draft', { send_method: null });
      results.failed += 1;
      logger.error(`[lead-estimate-auto-send] estimate ${claimed.id} failed: ${error.message}`);
    }
  }

  return results;
}

module.exports = {
  DEFAULT_ALLOWED_REVIEW_REASONS,
  DEFAULT_DELAY_MINUTES,
  DEFAULT_STALE_CLAIM_MINUTES,
  bookingMatchesDraft,
  visitDisplayAddress,
  attachVisitPropertyAddresses,
  claimLeadEstimateAutoSend,
  isStaleAutoSendClaim,
  staleAutoSendRecoveryDecision,
  leadEstimateAutoSendConfigFromEnv,
  parseCreatedAfter,
  candidateLeadEstimateAutoSends,
  leadEstimateAutoSendAuditRow,
  leadEstimateAutoSendEligibility,
  leadAutomationSummary,
  mergeAutoSendMetadata,
  previewLeadEstimateAutoSendAudit,
  processLeadEstimateAutoSendBatch,
  updateAutoSendMetadata,
  AUTO_SEND_BLOCK_STILL_NOT_SERVER_SQL,
};
