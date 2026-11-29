'use strict';

/**
 * Estimate Follow-Up 2.0 — Decision 4: Weekly Approve-First "Second-Look"
 * Expired Quote Queue (owner 2026-11-29 "do these 4").
 *
 * 100% DARK behind GATE_ESTIMATE_SECOND_LOOK (strict `=== 'true'`).
 * - listSecondLookCandidates(): read-only ranked preview queue (safe while dark).
 * - approveAndSendSecondLook(): hard-blocked (409) while gate is off. When on,
 *   re-verifies every eligibility/conversion/suppression/cooldown check
 *   fail-closed, atomically claims each estimate in estimate_second_look_sends,
 *   silently extends the quote 14 days via extendEstimate({ silent: true })
 *   (ZERO SMS), and sends estimate.second_look via EmailTemplateLibrary.
 */

const crypto = require('crypto');
const db = require('../models/db');
const logger = require('./logger');
const { estimateSecondLookLive } = require('../config/feature-gates');
const { customerConvertedSince } = require('./estimate-conversion-guard');
const {
  extendEstimate,
  fixedBidBlocksExtension,
  extensionDeliverableUnderGate,
} = require('./estimate-extension');
const { estimateOptedOutOfEngagement } = require('./estimate-comms-eligibility');
const {
  inferEstimateServiceLines,
  parseEstimateData,
  SERVICE_LINE_LABELS,
} = require('./estimate-service-lines');
const { followupEmailVars } = require('./estimate-followup-copy');
const EmailTemplateLibrary = require('./email-template-library');
const {
  isValidEmail,
  isInternalEmailRecipient,
  normalizeEmail,
} = require('../utils/internal-email-recipients');
const { estimateGreetingFirstName } = require('../utils/greeting-first-name');
const { estimateOffCustomerSurface } = require('../utils/estimate-claim-sql');
const { shortenOrPassthrough } = require('./short-url');
const { leadIdForEstimate } = require('./estimate-lead-linkage');
const { ESTIMATE_FOLLOWUP_CATEGORY } = require('../constants/email-replay-exclusions');
const { WAVES_SUPPORT_PHONE_DISPLAY } = require('../constants/business');
const { etDateString } = require('../utils/datetime-et');
const { LAWN_PRICING_V2 } = require('./pricing-engine/constants');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TECH2_PEST_KEYS = new Set(['pest', 'mosquito', 'rodent']);
const CURRENT_NON_LAWN_VERSIONS = new Set(['v4.2', 'RODENT_EXCLUSION_V2_MESH_BIRD_BOX']);
const PRICE_REVIEW_AGE_DAYS = 60;
const EXTENSION_DAYS = 14;
const MAX_BATCH_SIZE = 25;
const DEFAULT_LIMIT = 20;
const DEFAULT_LOOKBACK_DAYS = 180;
const DEFAULT_COOLDOWN_DAYS = 90;
const SECOND_LOOK_TEMPLATE_KEY = 'estimate.second_look';
const SUPPRESSION_TEMPLATE_STUB = Object.freeze({
  template_key: SECOND_LOOK_TEMPLATE_KEY,
  send_stream: 'service_operational',
  suppression_group_key: 'service_operational',
});

const ESTIMATE_COLUMNS = [
  'id',
  'customer_id',
  'status',
  'category',
  'estimate_data',
  'address',
  'customer_name',
  'customer_email',
  'customer_phone',
  'service_interest',
  'notes',
  'monthly_total',
  'annual_total',
  'onetime_total',
  'waveguard_tier',
  'token',
  'sent_at',
  'viewed_at',
  'last_viewed_at',
  'view_count',
  'expires_at',
  'created_at',
  'updated_at',
  'archived_at',
  'disposition',
  'pricing_drift',
  'pricing_version',
  'pricing_authority',
  'estimate_group_id',
];

function clampInt(value, fallback, min, max) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function resolveNow(now) {
  if (now instanceof Date && !Number.isNaN(now.getTime())) return now;
  const parsed = now ? new Date(now) : new Date();
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

function extractCityFromAddress(address) {
  const raw = String(address || '').trim();
  if (!raw) return null;
  const parts = raw.split(',').map((part) => part.trim()).filter(Boolean);
  if (parts.length < 2) return null;
  const candidate = parts.length >= 3 ? parts[parts.length - 2] : parts[1].replace(/\s+[A-Z]{2}(?:\s+\d{5}(?:-\d{4})?)?$/i, '').trim();
  if (!candidate || /^\d+$/.test(candidate) || /^[A-Z]{2}$/i.test(candidate)) return null;
  return candidate;
}

function extractAreaLabel(est) {
  const city = extractCityFromAddress(est?.address);
  return city || 'your area';
}

function formatQuotedDate(est) {
  const raw = est?.sent_at || est?.created_at;
  const d = raw ? new Date(raw) : null;
  if (!d || Number.isNaN(d.getTime())) return 'earlier this season';
  return d.toLocaleDateString('en-US', {
    month: 'long',
    day: 'numeric',
    timeZone: 'America/New_York',
  });
}

function quotedAnnualizedValue(est) {
  const annual = Number(est?.annual_total || 0);
  if (Number.isFinite(annual) && annual > 0) return Math.round(annual * 100) / 100;
  const monthly = Number(est?.monthly_total || 0);
  if (Number.isFinite(monthly) && monthly > 0) return Math.round(monthly * 12 * 100) / 100;
  const onetime = Number(est?.onetime_total || 0);
  if (Number.isFinite(onetime) && onetime > 0) return Math.round(onetime * 100) / 100;
  return 0;
}

function hasPricingDrift(rawDrift) {
  if (rawDrift === null || rawDrift === undefined || rawDrift === false || rawDrift === 0 || rawDrift === '') {
    return false;
  }
  if (typeof rawDrift === 'number') return Number.isFinite(rawDrift) && rawDrift !== 0;
  if (typeof rawDrift === 'boolean') return rawDrift;
  let obj = rawDrift;
  if (typeof obj === 'string') {
    const trimmed = obj.trim();
    if (!trimmed || trimmed === '0' || trimmed.toLowerCase() === 'false') return false;
    try { obj = JSON.parse(trimmed); } catch { return true; }
  }
  if (!obj || typeof obj !== 'object') return Boolean(obj);
  if (obj.hasDrift === true) return true;
  return [obj.annualDelta, obj.monthlyDelta, obj.onetimeDelta]
    .some((n) => Number.isFinite(Number(n)) && Number(n) !== 0);
}

function isOutdatedPricingVersion(est, lines, currentPricingVersion = null) {
  const version = String(est?.pricing_version || '').trim();
  if (!version) return false;
  if (currentPricingVersion) return version !== String(currentPricingVersion).trim();
  const hasLawn = (lines || []).some((line) => line?.key === 'lawn');
  if (hasLawn) {
    const latestLawn = String(LAWN_PRICING_V2?.pricingVersion || '').trim();
    return Boolean(latestLawn) && version !== latestLawn;
  }
  return !CURRENT_NON_LAWN_VERSIONS.has(version);
}

function evaluatePriceReview(est, lines, now, { currentPricingVersion = null } = {}) {
  const reasons = [];
  const sentAtMs = est?.sent_at ? new Date(est.sent_at).getTime() : NaN;
  if (Number.isFinite(sentAtMs) && (now.getTime() - sentAtMs) > PRICE_REVIEW_AGE_DAYS * 86400000) {
    reasons.push('Quoted over 60 days ago');
  }
  if (hasPricingDrift(est?.pricing_drift)) {
    reasons.push('Price drift recorded on estimate');
  }
  if (isOutdatedPricingVersion(est, lines, currentPricingVersion)) {
    reasons.push(`Older pricing version (${est.pricing_version})`);
  }
  if (!reasons.length) return { priceStatus: 'current', priceNote: null };
  return { priceStatus: 'review_price', priceNote: reasons.join(' · ') };
}

function isTech2PestLines(lines) {
  return (lines || []).some((line) => TECH2_PEST_KEYS.has(line?.key));
}

function uiServiceLabel(lines) {
  const labels = [...new Set(
    (lines || [])
      .map((line) => line?.summaryLabel || SERVICE_LINE_LABELS[line?.key])
      .filter(Boolean),
  )];
  return labels.length ? labels.join(' + ') : 'Service';
}

function hasCommercialSignals(est, lines) {
  if (String(est?.category || '').trim().toLowerCase() === 'commercial') return true;
  return (lines || []).some((line) => String(line?.key || '').startsWith('commercial'));
}

function checkEmailEligibility(est) {
  const email = normalizeEmail(est?.customer_email);
  if (!isValidEmail(email)) return { ok: false, reason: 'invalid_email' };
  if (email.endsWith('@wavespestcontrol.com') || isInternalEmailRecipient(email)) {
    return { ok: false, reason: 'internal_email' };
  }
  return { ok: true, email };
}

function checkRowMetadataEligibility(est, lookbackCutoff) {
  if (!est || est.status !== 'expired') return { ok: false, reason: 'not_expired' };
  if (est.archived_at) return { ok: false, reason: 'archived' };
  if (!String(est.token || '').trim()) return { ok: false, reason: 'missing_token' };
  const disposition = String(est.disposition || '').trim().toLowerCase();
  if (disposition === 'converted_other_path') return { ok: false, reason: 'converted_other_path' };
  if (disposition === 'expired_unsent') return { ok: false, reason: 'never_sent' };
  const sentMs = est.sent_at ? new Date(est.sent_at).getTime() : NaN;
  if (!Number.isFinite(sentMs) || sentMs < lookbackCutoff.getTime()) {
    return { ok: false, reason: 'outside_lookback' };
  }
  const emailCheck = checkEmailEligibility(est);
  if (!emailCheck.ok) return emailCheck;
  if (estimateOptedOutOfEngagement(est)) return { ok: false, reason: 'engagement_opted_out' };
  if (estimateOffCustomerSurface(est)) return { ok: false, reason: 'off_customer_surface' };
  return { ok: true, email: emailCheck.email };
}

function checkServiceLinesEligibility(est) {
  const lines = inferEstimateServiceLines(est);
  if (!Array.isArray(lines) || lines.length === 0) return { ok: false, reason: 'empty_service_lines' };
  if (hasCommercialSignals(est, lines)) return { ok: false, reason: 'commercial_excluded' };
  if (lines.some((line) => line?.key === 'termite')) return { ok: false, reason: 'termite_held' };
  if (lines.some((line) => !line?.key || line.key === 'unknown')) return { ok: false, reason: 'unknown_service_line' };
  const parsedData = parseEstimateData(est.estimate_data);
  const manualLine = lines.some((line) => line?.requiresManualReview === true || line?.quoteRequired === true);
  if (manualLine || parsedData?.requiresManualReview === true || parsedData?.quoteRequired === true) {
    return { ok: false, reason: 'manual_review_required' };
  }
  return { ok: true, lines };
}

function checkSyncEligibility(est, lookbackCutoff) {
  const meta = checkRowMetadataEligibility(est, lookbackCutoff);
  if (!meta.ok) return meta;
  const svc = checkServiceLinesEligibility(est);
  if (!svc.ok) return svc;
  return { ok: true, email: meta.email, lines: svc.lines };
}

async function isEmailSuppressed(email, suppressionCache) {
  if (suppressionCache?.has(email)) return suppressionCache.get(email);
  try {
    const suppression = await EmailTemplateLibrary.activeSuppressionFor(
      SUPPRESSION_TEMPLATE_STUB,
      email,
      'service_operational',
    );
    const blocked = Boolean(suppression);
    if (suppressionCache) suppressionCache.set(email, blocked);
    return blocked;
  } catch (err) {
    logger.warn(`[estimate-second-look] suppression lookup failed (fail-closed): ${err?.code || err?.name || 'error'}`);
    return true;
  }
}

async function isCustomerEmailOptedOut(customerId, prefCache) {
  if (!customerId) return false;
  const key = String(customerId);
  if (prefCache?.has(key)) return prefCache.get(key);
  try {
    const pref = await db('notification_prefs')
      .where({ customer_id: customerId })
      .first('email_enabled');
    const optedOut = pref?.email_enabled === false;
    if (prefCache) prefCache.set(key, optedOut);
    return optedOut;
  } catch (err) {
    logger.warn(`[estimate-second-look] notification_prefs lookup failed (fail-closed): ${err?.code || err?.name || 'error'}`);
    return true;
  }
}

async function loadCooldownHistory(cooldownCutoff) {
  const rows = await db('estimate_second_look_sends')
    .whereIn('status', ['claimed', 'sent'])
    .where((q) => {
      q.where('status', 'claimed')
        .orWhere('created_at', '>=', cooldownCutoff)
        .orWhere('sent_at', '>=', cooldownCutoff);
    })
    .select('estimate_id', 'customer_email');
  const blockedEstimateIds = new Set();
  const blockedEmails = new Set();
  for (const row of rows || []) {
    if (row.estimate_id) blockedEstimateIds.add(String(row.estimate_id));
    if (row.customer_email) blockedEmails.add(normalizeEmail(row.customer_email));
  }
  return { blockedEstimateIds, blockedEmails };
}

async function hasRecentSecondLookForEstimate(estimateId, email, cooldownCutoff) {
  try {
    const hit = await db('estimate_second_look_sends')
      .whereIn('status', ['claimed', 'sent'])
      .where((q) => {
        q.where('estimate_id', estimateId)
          .orWhereRaw('LOWER(customer_email) = ?', [email]);
      })
      .where((q) => {
        q.where('status', 'claimed')
          .orWhere('created_at', '>=', cooldownCutoff)
          .orWhere('sent_at', '>=', cooldownCutoff);
      })
      .first('id');
    return Boolean(hit);
  } catch (err) {
    logger.warn(`[estimate-second-look] cooldown lookup failed (fail-closed): ${err?.code || err?.name || 'error'}`);
    return true;
  }
}

async function checkConversionFailClosed(est) {
  try {
    return await customerConvertedSince(est);
  } catch (err) {
    logger.warn(`[estimate-second-look] conversion guard threw (fail-closed) for ${est?.id}: ${err?.code || err?.name || 'error'}`);
    return { converted: true, reason: 'guard-error' };
  }
}

async function checkExtensionGuards(est) {
  try {
    if (await fixedBidBlocksExtension(db, est)) return { ok: false, reason: 'fixed_bid_validity' };
    if (!(await extensionDeliverableUnderGate(db, est))) return { ok: false, reason: 'pricing_authority_blocked' };
    return { ok: true };
  } catch (err) {
    logger.warn(`[estimate-second-look] extension guard failed (fail-closed) for ${est?.id}: ${err?.code || err?.name || 'error'}`);
    return { ok: false, reason: 'extension_guard_error' };
  }
}

async function evaluateAsyncEligibility(est, syncResult, ctx) {
  const { email } = syncResult;
  if (ctx.cooldownSets) {
    if (ctx.cooldownSets.blockedEstimateIds.has(String(est.id)) || ctx.cooldownSets.blockedEmails.has(email)) {
      return { ok: false, reason: 'cooldown_active' };
    }
  } else if (await hasRecentSecondLookForEstimate(est.id, email, ctx.cooldownCutoff)) {
    return { ok: false, reason: 'cooldown_active' };
  }

  if (await isEmailSuppressed(email, ctx.suppressionCache)) {
    return { ok: false, reason: 'email_suppressed' };
  }
  if (await isCustomerEmailOptedOut(est.customer_id, ctx.prefCache)) {
    return { ok: false, reason: 'email_opted_out' };
  }

  const extGuard = await checkExtensionGuards(est);
  if (!extGuard.ok) return extGuard;

  const conv = await checkConversionFailClosed(est);
  if (conv?.converted) return { ok: false, reason: `customer_converted:${conv.reason || 'converted'}` };

  return { ok: true };
}

function compareCandidates(a, b) {
  if (a.isTech2Pest !== b.isTech2Pest) return a.isTech2Pest ? -1 : 1;
  if (a.viewed !== b.viewed) return a.viewed ? -1 : 1;
  if (a.viewCount !== b.viewCount) return b.viewCount - a.viewCount;
  if (a.quotedValue !== b.quotedValue) return b.quotedValue - a.quotedValue;
  const aSent = new Date(a.sentAt || 0).getTime();
  const bSent = new Date(b.sentAt || 0).getTime();
  if (aSent !== bSent) return bSent - aSent;
  return String(a.estimateId).localeCompare(String(b.estimateId));
}

function toCandidateRow(est, email, lines, now, opts) {
  const { priceStatus, priceNote } = evaluatePriceReview(est, lines, now, opts);
  const city = extractCityFromAddress(est.address);
  return {
    estimateId: est.id,
    customerId: est.customer_id || null,
    customerName: est.customer_name || 'Homeowner',
    customerEmail: email,
    city,
    areaLabel: city || 'your area',
    serviceLines: lines.map((line) => line.key),
    serviceLabel: uiServiceLabel(lines),
    isTech2Pest: isTech2PestLines(lines),
    viewed: Boolean(est.viewed_at),
    viewedAt: est.viewed_at || null,
    viewCount: Number(est.view_count || 0),
    sentAt: est.sent_at,
    expiresAt: est.expires_at || null,
    quotedValue: quotedAnnualizedValue(est),
    monthlyTotal: Number(est.monthly_total || 0) || null,
    annualTotal: Number(est.annual_total || 0) || null,
    onetimeTotal: Number(est.onetime_total || 0) || null,
    priceStatus,
    priceNote,
    pricingVersion: est.pricing_version || null,
    token: est.token || null,
  };
}

async function listSecondLookCandidates({
  limit = DEFAULT_LIMIT,
  lookbackDays = DEFAULT_LOOKBACK_DAYS,
  cooldownDays = DEFAULT_COOLDOWN_DAYS,
  now = new Date(),
  currentPricingVersion = null,
} = {}) {
  const clampedLimit = clampInt(limit, DEFAULT_LIMIT, 1, MAX_BATCH_SIZE);
  const clampedLookback = clampInt(lookbackDays, DEFAULT_LOOKBACK_DAYS, 30, 365);
  const clampedCooldown = clampInt(cooldownDays, DEFAULT_COOLDOWN_DAYS, 1, 365);
  const clock = resolveNow(now);
  const lookbackCutoff = new Date(clock.getTime() - clampedLookback * 86400000);
  const cooldownCutoff = new Date(clock.getTime() - clampedCooldown * 86400000);

  const rows = await db('estimates')
    .where('status', 'expired')
    .whereNull('archived_at')
    .whereNotNull('sent_at')
    .where('sent_at', '>=', lookbackCutoff)
    .whereNotNull('customer_email')
    .whereRaw("BTRIM(customer_email) <> ''")
    .whereRaw("LOWER(BTRIM(customer_email)) NOT LIKE '%@wavespestcontrol.com'")
    .whereRaw("COALESCE(disposition, '') <> 'converted_other_path'")
    .whereRaw("COALESCE(disposition, '') <> 'expired_unsent'")
    .select(ESTIMATE_COLUMNS);

  let cooldownSets;
  try {
    cooldownSets = await loadCooldownHistory(cooldownCutoff);
  } catch (err) {
    logger.error(`[estimate-second-look] cooldown history query failed (fail-closed): ${err?.code || err?.name || 'error'}`);
    return {
      gateLive: estimateSecondLookLive(),
      totalEligiblePool: 0,
      returnedCount: 0,
      limit: clampedLimit,
      lookbackDays: clampedLookback,
      candidates: [],
    };
  }

  const ctx = {
    cooldownSets,
    cooldownCutoff,
    suppressionCache: new Map(),
    prefCache: new Map(),
  };

  const eligible = [];
  for (const est of rows || []) {
    const syncRes = checkSyncEligibility(est, lookbackCutoff);
    if (!syncRes.ok) continue;
    const asyncRes = await evaluateAsyncEligibility(est, syncRes, ctx);
    if (!asyncRes.ok) continue;
    eligible.push(toCandidateRow(est, syncRes.email, syncRes.lines, clock, { currentPricingVersion }));
  }

  eligible.sort(compareCandidates);

  const seenEmails = new Set();
  const deduped = [];
  for (const candidate of eligible) {
    if (seenEmails.has(candidate.customerEmail)) continue;
    seenEmails.add(candidate.customerEmail);
    deduped.push(candidate);
  }

  const candidates = deduped.slice(0, clampedLimit);
  return {
    gateLive: estimateSecondLookLive(),
    totalEligiblePool: deduped.length,
    returnedCount: candidates.length,
    limit: clampedLimit,
    lookbackDays: clampedLookback,
    candidates,
  };
}

function parseApproveEstimateIds(estimateIds) {
  if (!Array.isArray(estimateIds) || estimateIds.length === 0) {
    return { ok: false, error: 'estimateIds must be a non-empty array of estimate UUIDs.' };
  }
  const unique = [];
  const seen = new Set();
  for (const raw of estimateIds) {
    const id = String(raw || '').trim();
    if (!UUID_RE.test(id)) {
      return { ok: false, error: 'estimateIds contains an invalid UUID.' };
    }
    const lower = id.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    unique.push(id);
  }
  if (unique.length === 0 || unique.length > MAX_BATCH_SIZE) {
    return { ok: false, error: `estimateIds must contain between 1 and ${MAX_BATCH_SIZE} unique UUIDs.` };
  }
  return { ok: true, ids: unique };
}

function isUniqueViolation(err) {
  return err?.code === '23505'
    || String(err?.constraint || '').includes('estimate_second_look_active_claim_uidx');
}

function sanitizeErrorMessage(err) {
  const raw = String(err?.message || err?.code || 'unknown_error');
  const redacted = typeof EmailTemplateLibrary.redactEmailAddresses === 'function'
    ? EmailTemplateLibrary.redactEmailAddresses(raw)
    : raw;
  return redacted.slice(0, 500);
}

async function updateClaimSafely(claimId, patch) {
  try {
    await db('estimate_second_look_sends')
      .where({ id: claimId })
      .update({ ...patch, updated_at: new Date() });
    return true;
  } catch (err) {
    logger.warn(`[estimate-second-look] claim update failed for ${claimId}: ${err?.code || err?.name || 'error'}`);
    return false;
  }
}

async function buildSecondLookEmailPayload(est) {
  const firstName = await estimateGreetingFirstName(db, est);
  const vars = followupEmailVars(est);
  const longUrl = `https://portal.wavespestcontrol.com/estimate/${est.token}`;
  let estimateUrl = longUrl;
  try {
    estimateUrl = await shortenOrPassthrough(longUrl, {
      kind: 'estimate',
      entityType: 'estimates',
      entityId: est.id,
      customerId: est.customer_id,
      leadId: await leadIdForEstimate(est),
      channel: 'email',
      purpose: 'estimate_second_look',
    });
  } catch (err) {
    logger.warn(`[estimate-second-look] short-url failed for ${est.id}, using long URL: ${err?.code || err?.name || 'error'}`);
  }
  return {
    first_name: firstName,
    service_label: vars.service_label || 'pest control',
    area_label: extractAreaLabel(est),
    quoted_date: formatQuotedDate(est),
    estimate_url: estimateUrl,
    company_phone: WAVES_SUPPORT_PHONE_DISPLAY,
  };
}

async function insertActiveClaim({ est, email, batchKey, performedBy }) {
  try {
    const [claim] = await db('estimate_second_look_sends')
      .insert({
        estimate_id: est.id,
        customer_email: email,
        batch_key: batchKey,
        status: 'claimed',
        price_action: 'honor_original',
        approved_by: performedBy ? String(performedBy) : null,
      })
      .returning('*');
    return { claimed: true, claim };
  } catch (err) {
    if (isUniqueViolation(err)) return { claimed: false, reason: 'already_claimed' };
    throw err;
  }
}

async function handleDispatchError(est, claim, err) {
  const errMsg = sanitizeErrorMessage(err);
  const outcome = typeof EmailTemplateLibrary.thrownSendDeliveryOutcome === 'function'
    ? EmailTemplateLibrary.thrownSendDeliveryOutcome(err)
    : 'not_sent';
  if (outcome === 'uncertain') {
    // Provider handoff may have succeeded — keep the claim active (never release) so retries cannot double-send.
    await updateClaimSafely(claim.id, { error_message: `uncertain_provider_handoff: ${errMsg}`.slice(0, 500) });
    return { estimateId: est.id, status: 'failed', reason: 'uncertain_provider_handoff', error: errMsg };
  }
  await updateClaimSafely(claim.id, { status: 'failed', error_message: errMsg });
  return { estimateId: est.id, status: 'failed', reason: 'email_send_failed', error: errMsg };
}

async function settleDispatchResponse(est, claim, sendRes) {
  if (sendRes?.sent) {
    const rawId = sendRes.message?.id || sendRes.messageId || null;
    const emailMessageId = rawId ? String(rawId) : null;
    const recorded = await updateClaimSafely(claim.id, {
      status: 'sent',
      sent_at: new Date(),
      email_message_id: emailMessageId,
      error_message: null,
    });
    return {
      estimateId: est.id,
      status: 'sent',
      emailMessageId,
      ...(recorded ? {} : { bookkeepingFailed: true }),
    };
  }
  if (sendRes?.blocked || sendRes?.aborted) {
    const reason = sendRes.reason || (sendRes.blocked ? 'email_blocked' : 'email_aborted');
    await updateClaimSafely(claim.id, { status: 'released', error_message: String(reason).slice(0, 500) });
    return { estimateId: est.id, status: 'skipped', reason };
  }
  const reason = sendRes?.reason || 'email_not_sent';
  await updateClaimSafely(claim.id, { status: 'failed', error_message: String(reason).slice(0, 500) });
  return { estimateId: est.id, status: 'failed', reason };
}

async function dispatchSecondLookEmail(est, email, claim, batchKey) {
  const payload = await buildSecondLookEmailPayload(est);
  const idempotencyKey = `estimate_second_look:${batchKey}:${est.id}`;
  let sendRes;
  try {
    sendRes = await EmailTemplateLibrary.sendTemplate({
      templateKey: SECOND_LOOK_TEMPLATE_KEY,
      to: email,
      payload,
      recipientType: est.customer_id ? 'customer' : 'lead',
      recipientId: est.customer_id || null,
      triggerEventId: idempotencyKey,
      idempotencyKey,
      estimateId: est.id,
      categories: [ESTIMATE_FOLLOWUP_CATEGORY, 'estimate_second_look'],
      suppressProviderErrorLog: true,
    });
  } catch (err) {
    return handleDispatchError(est, claim, err);
  }
  return settleDispatchResponse(est, claim, sendRes);
}

async function processSingleApprove(estimateId, ctx) {
  const est = await db('estimates').where({ id: estimateId }).first();
  if (!est) return { estimateId, status: 'skipped', reason: 'not_found' };

  const syncRes = checkSyncEligibility(est, ctx.lookbackCutoff);
  if (!syncRes.ok) return { estimateId, status: 'skipped', reason: syncRes.reason };

  if (ctx.sentEmailsThisBatch.has(syncRes.email)) {
    return { estimateId, status: 'skipped', reason: 'duplicate_email_in_batch' };
  }

  const asyncRes = await evaluateAsyncEligibility(est, syncRes, ctx);
  if (!asyncRes.ok) return { estimateId, status: 'skipped', reason: asyncRes.reason };

  const claimRes = await insertActiveClaim({
    est,
    email: syncRes.email,
    batchKey: ctx.batchKey,
    performedBy: ctx.performedBy,
  });
  if (!claimRes.claimed) return { estimateId, status: 'skipped', reason: claimRes.reason };

  try {
    await extendEstimate({
      estimate: est,
      days: EXTENSION_DAYS,
      silent: true,
      entryPoint: 'estimate_second_look',
      workflow: 'estimate_second_look',
    });
  } catch (err) {
    const errMsg = sanitizeErrorMessage(err);
    await updateClaimSafely(claimRes.claim.id, { status: 'released', error_message: errMsg });
    return { estimateId, status: 'failed', reason: 'extend_failed', error: errMsg };
  }

  const outcome = await dispatchSecondLookEmail(est, syncRes.email, claimRes.claim, ctx.batchKey);
  if (outcome.status === 'sent') ctx.sentEmailsThisBatch.add(syncRes.email);
  return outcome;
}

async function approveAndSendSecondLook({
  estimateIds,
  performedBy = null,
  batchKey = null,
  now = new Date(),
  lookbackDays = DEFAULT_LOOKBACK_DAYS,
  cooldownDays = DEFAULT_COOLDOWN_DAYS,
} = {}) {
  if (!estimateSecondLookLive()) {
    return {
      ok: false,
      gateOff: true,
      statusCode: 409,
      error: 'GATE_ESTIMATE_SECOND_LOOK is off (preview only — zero emails sent).',
    };
  }

  const parsed = parseApproveEstimateIds(estimateIds);
  if (!parsed.ok) return { ok: false, statusCode: 400, error: parsed.error };

  const clock = resolveNow(now);
  const clampedLookback = clampInt(lookbackDays, DEFAULT_LOOKBACK_DAYS, 30, 365);
  const clampedCooldown = clampInt(cooldownDays, DEFAULT_COOLDOWN_DAYS, 1, 365);
  const resolvedBatchKey = String(batchKey || '').trim()
    || `second-look:${etDateString(clock)}:${crypto.randomUUID().slice(0, 8)}`;

  const ctx = {
    batchKey: resolvedBatchKey,
    performedBy,
    lookbackCutoff: new Date(clock.getTime() - clampedLookback * 86400000),
    cooldownCutoff: new Date(clock.getTime() - clampedCooldown * 86400000),
    sentEmailsThisBatch: new Set(),
    suppressionCache: new Map(),
    prefCache: new Map(),
  };

  const results = [];
  let sent = 0;
  let skipped = 0;
  let failed = 0;

  for (const estimateId of parsed.ids) {
    const outcome = await processSingleApprove(estimateId, ctx);
    results.push(outcome);
    if (outcome.status === 'sent') sent += 1;
    else if (outcome.status === 'skipped') skipped += 1;
    else failed += 1;
  }

  return { ok: true, batchKey: resolvedBatchKey, sent, skipped, failed, results };
}

module.exports = {
  listSecondLookCandidates,
  approveAndSendSecondLook,
  _private: {
    clampInt,
    extractCityFromAddress,
    extractAreaLabel,
    formatQuotedDate,
    quotedAnnualizedValue,
    hasPricingDrift,
    isOutdatedPricingVersion,
    evaluatePriceReview,
    isTech2PestLines,
    compareCandidates,
    checkSyncEligibility,
    parseApproveEstimateIds,
    SECOND_LOOK_TEMPLATE_KEY,
    EXTENSION_DAYS,
  },
};
