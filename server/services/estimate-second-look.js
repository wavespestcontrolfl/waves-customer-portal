'use strict';

/**
 * Estimate Follow-Up 2.0 — Decision 4: Weekly Approve-First "Second-Look"
 * Expired Quote Queue (owner 2026-11-29 "do these 4").
 *
 * 100% DARK behind GATE_ESTIMATE_SECOND_LOOK (strict `=== 'true'`).
 * - listSecondLookCandidates(): read-only ranked preview queue (safe while dark),
 *   admitting expired residential non-termite estimates plus recent
 *   `failed_retryable` delivery recoveries (`retryDelivery: true`).
 * - approveAndSendSecondLook(): hard-blocked (409) while gate is off. When on,
 *   acquires an email advisory lock + row locks inside a transaction, re-verifies
 *   every eligibility, live customer email, staff DNC, staff-loss, grouped, dual-group
 *   suppression, mailbox opt-out, conversion, and 90-day cooldown rule fail-closed,
 *   atomically claims in estimate_second_look_sends, silently extends 14 days via
 *   extendEstimate({ silent: true, preserveExpiringSent: true, refusePriceIncrease: true, refuseStaffLoss: true })
 *   (refreshing any retryable row with < 13.5d remaining back to a full 14-day window), and
 *   sends estimate.second_look under marketing_nurture via EmailTemplateLibrary.
 */

const crypto = require('crypto');
const db = require('../models/db');
const logger = require('./logger');
const { estimateSecondLookLive, followupEmailsAutoLive } = require('../config/feature-gates');
const {
  positiveNumber, checkAutoSecondLookGates, verifySecondLookCurrentPricing,
  sameEstimatePricingSnapshot, lockWeeklySecondLookCap, checkSecondLookCrossQueue, checkAutoSecondLookClaimGuards,
} = require('./followup-emails-auto');
const { customerConvertedSince } = require('./estimate-conversion-guard');
const { leadConvertedSince, phoneConvertedSince } = require('./estimate-conversion-since');
const {
  extendEstimate,
  fixedBidBlocksExtension,
  extensionDeliverableUnderGate,
} = require('./estimate-extension');
const { estimateOptedOutOfEngagement } = require('./estimate-comms-eligibility');
const {
  isStaffLossRow,
  isStaffDispositionCode,
  STAFF_LOSS_ROW_SQL,
} = require('./estimate-disposition');
const {
  inferEstimateServiceLines,
  oneTimeServicesFromData,
  parseEstimateData,
  serviceKeysFromText,
  SERVICE_LINE_LABELS,
} = require('./estimate-service-lines');
const { checkStaffDnc, REASONS: EMAIL_ELIGIBILITY_REASONS } = require('./email-division/eligibility');
const { hasHeldPartnerReferralForEstimate } = require('./partner-referral-comms-hold');
const { toE164 } = require('../utils/phone');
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
const REUSE_EXTENSION_MIN_DAYS = 13.5;
const MAX_BATCH_SIZE = 25;
const DEFAULT_LIMIT = 20;
const DEFAULT_LOOKBACK_DAYS = 180;
const DEFAULT_COOLDOWN_DAYS = 90;
const SECOND_LOOK_TEMPLATE_KEY = 'estimate.second_look';
const RETRYABLE_LIVE_STATUSES = new Set(['sent', 'viewed']);
const TERMINAL_ESTIMATE_STATUSES = new Set(['accepted', 'declined', 'void', 'superseded']);

const INPUT_TERMITE_KEYS = [
  'svcTermiteBait', 'svcTrenching', 'svcBoracare', 'svcPreslab',
  'svcFoam', 'svcFoamRecurring', 'svcWdo', 'svcWdoInspection',
];
const ENGINE_TERMITE_KEYS = [
  'termite', 'termite_bait', 'termiteBait', 'termite_foam', 'termiteFoam',
  'trenching', 'boracare', 'bora_care', 'boraCare',
  'preslab', 'pre_slab', 'preSlabTermiticide', 'pre_slab_termiticide',
  'foam_drill', 'foam_recurring', 'wdo', 'wdo_inspection', 'wdoInspection',
];
const TERMITE_TOKEN_RE = /termite|trench(?:ing)?|bora[\s_-]*care|pre[\s_-]*slab|foam|sentricon|termidor|trelona|\bwdo\b/i;
const COMMERCIAL_TOKEN_RE = /(?:^|[\s_-])commercial(?:$|[\s_-])/i;

const SERVICE_SUPPRESSION_STUB = Object.freeze({
  template_key: SECOND_LOOK_TEMPLATE_KEY,
  send_stream: 'service_operational',
  suppression_group_key: 'service_operational',
});
const MARKETING_SUPPRESSION_STUB = Object.freeze({
  template_key: SECOND_LOOK_TEMPLATE_KEY,
  send_stream: 'marketing_nurture',
  suppression_group_key: 'marketing_nurture',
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
  'disposition_source',
  'decline_reason',
  'competitor_name',
  'competitor_price',
  'followup_expiring_sent',
  'pricing_drift',
  'pricing_version',
  'pricing_authority',
  'estimate_group_id',
  'source',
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
  const candidate = parts.length >= 3
    ? parts[parts.length - 2]
    : parts[1].replace(/\s+[A-Z]{2}(?:\s+\d{5}(?:-\d{4})?)?$/i, '').trim();
  if (!candidate || /^\d+$/.test(candidate) || /^[A-Z]{2}$/i.test(candidate)) return null;
  return candidate;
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

function isTruthyServiceFlag(value) {
  if (value === true) return true;
  if (typeof value === 'number') return Number.isFinite(value) && value > 0;
  if (typeof value === 'string') {
    const norm = value.trim().toLowerCase();
    return Boolean(norm) && !['0', 'false', 'no', 'none', 'off'].includes(norm);
  }
  return Boolean(value && typeof value === 'object');
}

function arrayOrEmpty(value) {
  return Array.isArray(value) ? value : [];
}

function collectContainerLineItems(container) {
  if (!container || typeof container !== 'object') return [];
  return [
    ...arrayOrEmpty(container.oneTime?.items),
    ...arrayOrEmpty(container.oneTime?.specItems),
    ...arrayOrEmpty(container.specItems),
    ...arrayOrEmpty(container.lineItems),
    ...arrayOrEmpty(container.recurring?.services),
  ];
}

function collectPayloadLineItems(data) {
  if (!data || typeof data !== 'object') return [];
  return [
    ...collectContainerLineItems(data.result),
    ...collectContainerLineItems(data.result?.results),
    ...collectContainerLineItems(data.engineResult),
    ...collectContainerLineItems(data.engineResult?.results),
    ...collectContainerLineItems(data),
    ...arrayOrEmpty(data.manualQuoteLines),
    ...arrayOrEmpty(data.commercialManualQuoteLines),
    ...arrayOrEmpty(data.proposal?.items),
    ...arrayOrEmpty(data.proposal?.lineItems),
  ];
}

function collectQuoteRequiredLists(data) {
  if (!data || typeof data !== 'object') return [];
  return [
    ...arrayOrEmpty(data.quote_required_services),
    ...arrayOrEmpty(data.quoteRequiredServices),
    ...arrayOrEmpty(data.result?.quote_required_services),
    ...arrayOrEmpty(data.result?.quoteRequiredServices),
    ...arrayOrEmpty(data.engineResult?.quote_required_services),
    ...arrayOrEmpty(data.engineResult?.quoteRequiredServices),
  ];
}

function collectServiceTokens(data) {
  if (!data || typeof data !== 'object') return [];
  return [
    ...arrayOrEmpty(data.selectedServices),
    ...arrayOrEmpty(data.inputs?.selectedServices),
    ...arrayOrEmpty(data.engineRequest?.selectedServices),
    ...arrayOrEmpty(data.engineInputs?.selectedServices),
    ...collectQuoteRequiredLists(data),
  ];
}

function entryDescriptorText(entry) {
  if (typeof entry === 'string') return entry;
  if (!entry || typeof entry !== 'object') return '';
  return [
    entry.service, entry.serviceKey, entry.service_key, entry.key,
    entry.name, entry.label, entry.title, entry.detail, entry.det, entry.description,
  ].filter(Boolean).join(' ');
}

function estimateDescriptorTexts(est, data) {
  return [
    est?.service_interest,
    est?.service_type,
    est?.title,
    data?.service_type,
    data?.serviceType,
    data?.title,
    data?.inputs?.leadServiceInterest,
    data?.engineInputs?.serviceInterest,
  ].filter(Boolean);
}

function hasCommercialPropertyFlags(est, data) {
  if (String(est?.category || '').trim().toLowerCase() === 'commercial') return true;
  if (data?.proposal?.enabled === true || data?.isCommercial === true) return true;
  if (isTruthyServiceFlag(data?.inputs?.isCommercial) || isTruthyServiceFlag(data?.engineInputs?.isCommercial)) {
    return true;
  }
  const propTypes = [data?.engineInputs?.propertyType, data?.engineRequest?.profile?.propertyType];
  return propTypes.some((p) => String(p || '').trim().toLowerCase() === 'commercial');
}

function hasCommercialEntry(entries) {
  return entries.some((entry) => {
    if (entry && typeof entry === 'object' && entry.isCommercial === true) return true;
    const text = entryDescriptorText(entry);
    if (!text) return false;
    return COMMERCIAL_TOKEN_RE.test(text)
      || serviceKeysFromText(text).some((key) => key.startsWith('commercial'));
  });
}

function hasCommercialSignals(est, lines, parsedData, oneTimeLines, payloadItems, serviceTokens) {
  if (hasCommercialPropertyFlags(est, parsedData)) return true;
  const allLines = [...(lines || []), ...(oneTimeLines || [])];
  if (allLines.some((line) => String(line?.key || '').startsWith('commercial'))) return true;
  if (hasCommercialEntry(payloadItems) || hasCommercialEntry(serviceTokens)) return true;
  const texts = estimateDescriptorTexts(est, parsedData);
  return texts.some((t) => COMMERCIAL_TOKEN_RE.test(String(t))
    || serviceKeysFromText(t).some((key) => key.startsWith('commercial')));
}

function hasTermiteFlagInObject(obj, keys) {
  if (!obj || typeof obj !== 'object') return false;
  return keys.some((key) => isTruthyServiceFlag(obj[key]));
}

function hasActiveTermiteBlock(data) {
  const blocks = [
    data?.result?.termite,
    data?.result?.results?.termite,
    data?.engineResult?.termite,
    data?.engineResult?.results?.termite,
    data?.result?.wdo,
    data?.result?.results?.wdo,
  ];
  return blocks.some((block) => {
    if (!block || typeof block !== 'object') return false;
    if (block.enabled === true) return true;
    return [block.price, block.total, block.mo, block.monthly, block.annual, block.amount]
      .some((v) => Number.isFinite(Number(v)) && Number(v) > 0);
  });
}

function hasTermiteEntry(entries) {
  return entries.some((entry) => {
    const text = entryDescriptorText(entry);
    if (!text) return false;
    if (TERMITE_TOKEN_RE.test(text)) return true;
    return serviceKeysFromText(text).some((key) => key === 'termite' || key === 'commercial_termite_bait');
  });
}

function hasTermiteSignals(est, lines, parsedData, oneTimeLines, payloadItems, serviceTokens) {
  const allLines = [...(lines || []), ...(oneTimeLines || [])];
  if (allLines.some((line) => line?.key === 'termite' || line?.key === 'commercial_termite_bait')) return true;
  if (hasTermiteFlagInObject(parsedData?.inputs, INPUT_TERMITE_KEYS)
    || hasTermiteFlagInObject(parsedData?.engineInputs, INPUT_TERMITE_KEYS)
    || hasTermiteFlagInObject(parsedData?.inputs, ENGINE_TERMITE_KEYS)
    || hasTermiteFlagInObject(parsedData?.engineInputs?.services, ENGINE_TERMITE_KEYS)
    || hasTermiteFlagInObject(parsedData?.services, ENGINE_TERMITE_KEYS)) {
    return true;
  }
  if (hasActiveTermiteBlock(parsedData)) return true;
  if (hasTermiteEntry(payloadItems) || hasTermiteEntry(serviceTokens)) return true;
  return estimateDescriptorTexts(est, parsedData)
    .some((t) => serviceKeysFromText(t).some((key) => key === 'termite' || key === 'commercial_termite_bait'));
}

function hasManualReviewSignals(lines, parsedData, payloadItems) {
  const hasFlag = (item) => item?.requiresManualReview === true || item?.quoteRequired === true;
  if ((lines || []).some(hasFlag) || (payloadItems || []).some(hasFlag)) return true;
  if (parsedData?.requiresManualReview === true || parsedData?.quoteRequired === true) return true;
  return collectQuoteRequiredLists(parsedData).length > 0;
}

function checkEmailEligibility(est) {
  const email = normalizeEmail(est?.customer_email);
  if (!isValidEmail(email)) return { ok: false, reason: 'invalid_email' };
  if (email.endsWith('@wavespestcontrol.com') || isInternalEmailRecipient(email)) {
    return { ok: false, reason: 'internal_email' };
  }
  return { ok: true, email };
}

function checkDispositionEligibility(est) {
  const disposition = String(est?.disposition || '').trim().toLowerCase();
  if (disposition === 'converted_other_path') return { ok: false, reason: 'converted_other_path' };
  if (disposition === 'expired_unsent') return { ok: false, reason: 'never_sent' };
  if (disposition === 'declined_by_customer') return { ok: false, reason: 'customer_declined' };
  const source = String(est?.disposition_source || '').trim().toLowerCase();
  if (source === 'staff'
    || isStaffLossRow(est)
    || isStaffDispositionCode(est?.disposition)
    || String(est?.decline_reason || '').trim()
    || String(est?.competitor_name || '').trim()
    || est?.competitor_price != null) {
    return { ok: false, reason: 'staff_loss_disposition' };
  }
  return { ok: true };
}

function checkStatusEligibility(est, allowRetryLive) {
  if (!est) return { ok: false, reason: 'not_expired' };
  if (require('./field-finding-publication').isYardFindingEstimate(est)) return { ok: false, reason: 'field_spot_flag_excluded' };
  if (est.status === 'expired') return { ok: true };
  if (allowRetryLive && RETRYABLE_LIVE_STATUSES.has(est.status)) return { ok: true };
  return { ok: false, reason: 'not_expired' };
}

function checkRowMetadataEligibility(est, lookbackCutoff, { allowRetryLive = false } = {}) {
  const statusCheck = checkStatusEligibility(est, allowRetryLive);
  if (!statusCheck.ok) return statusCheck;
  if (est.archived_at) return { ok: false, reason: 'archived' };
  if (est.estimate_group_id) return { ok: false, reason: 'grouped_estimate' };
  if (!String(est.token || '').trim()) return { ok: false, reason: 'missing_token' };
  const dispCheck = checkDispositionEligibility(est);
  if (!dispCheck.ok) return dispCheck;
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
  const parsedData = parseEstimateData(est.estimate_data);
  const oneTimeLines = oneTimeServicesFromData(parsedData);
  const payloadItems = collectPayloadLineItems(parsedData);
  const serviceTokens = collectServiceTokens(parsedData);
  if (hasCommercialSignals(est, lines, parsedData, oneTimeLines, payloadItems, serviceTokens)) {
    return { ok: false, reason: 'commercial_excluded' };
  }
  if (hasTermiteSignals(est, lines, parsedData, oneTimeLines, payloadItems, serviceTokens)) {
    return { ok: false, reason: 'termite_held' };
  }
  if (lines.some((line) => !line?.key || line.key === 'unknown')) return { ok: false, reason: 'unknown_service_line' };
  if (hasManualReviewSignals(lines, parsedData, payloadItems)) {
    return { ok: false, reason: 'manual_review_required' };
  }
  return { ok: true, lines };
}

function checkSyncEligibility(est, lookbackCutoff, opts = {}) {
  const meta = checkRowMetadataEligibility(est, lookbackCutoff, opts);
  if (!meta.ok) return meta;
  const svc = checkServiceLinesEligibility(est);
  if (!svc.ok) return svc;
  return { ok: true, email: meta.email, lines: svc.lines };
}

function matchCustomerRowEmail(customer, email) {
  if (!customer || customer.deleted_at) {
    return { ok: false, liveEmail: '', reason: 'recipient_email_mismatch' };
  }
  const liveEmail = normalizeEmail(customer.email);
  if (!liveEmail || liveEmail !== email) {
    return { ok: false, liveEmail, reason: 'recipient_email_mismatch' };
  }
  return { ok: true, liveEmail };
}

function readCachedRecipientVerdict(customerCache, cacheKey, email) {
  if (!customerCache?.has(cacheKey)) return null;
  const cached = customerCache.get(cacheKey);
  if (cached.ok && cached.email === email) return { ok: true, customerPhone: cached.phone || null };
  return { ok: false, reason: cached.reason || 'recipient_email_mismatch' };
}

function cacheRecipientVerdict(customerCache, cacheKey, customer, verdict) {
  if (!customerCache) return;
  customerCache.set(cacheKey, {
    ok: Boolean(verdict.liveEmail) && !customer?.deleted_at,
    email: verdict.liveEmail,
    phone: customer?.phone || null,
    reason: verdict.reason,
  });
}

async function verifyRecipientCustomer(
  est,
  email,
  { conn = db, forUpdate = false, customerCache = null, throwOnError = false } = {},
) {
  if (!est?.customer_id) return { ok: true, customerPhone: null };
  const cacheKey = String(est.customer_id);
  if (!forUpdate) {
    const cachedVerdict = readCachedRecipientVerdict(customerCache, cacheKey, email);
    if (cachedVerdict) return cachedVerdict;
  }
  try {
    let query = conn('customers').where({ id: est.customer_id });
    if (forUpdate && typeof query.forUpdate === 'function') query = query.forUpdate();
    const customer = await query.first('id', 'email', 'phone', 'deleted_at');
    const verdict = matchCustomerRowEmail(customer, email);
    cacheRecipientVerdict(customerCache, cacheKey, customer, verdict);
    return verdict.ok
      ? { ok: true, customerPhone: customer.phone || null }
      : { ok: false, reason: verdict.reason };
  } catch (err) {
    if (throwOnError) throw err;
    logger.warn(`[estimate-second-look] customer email verify failed (fail-closed): ${err?.code || err?.name || 'error'}`);
    return { ok: false, reason: 'recipient_check_failed' };
  }
}

function uniqueNormalizedPhones(rawPhones) {
  const seen = new Set();
  const result = [];
  for (const raw of rawPhones || []) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) continue;
    const normalized = toE164(trimmed) || trimmed;
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

async function phonesForEmailCustomers(email, conn) {
  if (!email) return [];
  const rows = await conn('customers')
    .whereRaw("LOWER(BTRIM(COALESCE(email, ''))) = ?", [email])
    .whereNotNull('phone')
    .select('phone');
  return (Array.isArray(rows) ? rows : []).map((row) => row?.phone).filter(Boolean);
}

async function anyPhoneOnStaffDnc(phones, conn) {
  for (const phone of phones) {
    const verdict = await checkStaffDnc({ customer: { phone }, database: conn });
    if (verdict === EMAIL_ELIGIBILITY_REASONS.STAFF_DNC) return true;
  }
  return false;
}

async function isStaffDncBlocked(est, email, customerPhone, dncCache, conn = db, { throwOnError = false } = {}) {
  const directPhones = uniqueNormalizedPhones([customerPhone, est?.customer_phone]);
  const cacheKey = `${directPhones.join(',')}|${email}`;
  if (dncCache?.has(cacheKey)) return dncCache.get(cacheKey);
  try {
    if (await anyPhoneOnStaffDnc(directPhones, conn)) {
      if (dncCache) dncCache.set(cacheKey, true);
      return true;
    }
    const extraPhones = uniqueNormalizedPhones(await phonesForEmailCustomers(email, conn))
      .filter((phone) => !directPhones.includes(phone));
    const blocked = await anyPhoneOnStaffDnc(extraPhones, conn);
    if (dncCache) dncCache.set(cacheKey, blocked);
    return blocked;
  } catch (err) {
    if (throwOnError) throw err;
    logger.warn(`[estimate-second-look] staff DNC lookup failed (fail-closed): ${err?.code || err?.name || 'error'}`);
    return true;
  }
}

async function isEmailSuppressed(email, suppressionCache, conn = db, { throwOnError = false } = {}) {
  if (suppressionCache?.has(email)) return suppressionCache.get(email);
  try {
    const [svcSup, mktSup] = await Promise.all([
      EmailTemplateLibrary.activeSuppressionFor(SERVICE_SUPPRESSION_STUB, email, 'service_operational', conn),
      EmailTemplateLibrary.activeSuppressionFor(MARKETING_SUPPRESSION_STUB, email, 'marketing_nurture', conn),
    ]);
    const blocked = Boolean(svcSup || mktSup);
    if (suppressionCache) suppressionCache.set(email, blocked);
    return blocked;
  } catch (err) {
    if (throwOnError) throw err;
    logger.warn(`[estimate-second-look] suppression lookup failed (fail-closed): ${err?.code || err?.name || 'error'}`);
    return true;
  }
}

async function isMailboxOptedOut(est, email, prefCache, conn = db, { throwOnError = false } = {}) {
  const cacheKey = `${est?.customer_id || ''}|${email}`;
  if (prefCache?.has(cacheKey)) return prefCache.get(cacheKey);
  try {
    const optedOut = await conn('notification_prefs as np')
      .leftJoin('customers as c', 'c.id', 'np.customer_id')
      .where((q) => {
        if (est?.customer_id) q.where('np.customer_id', est.customer_id);
        q.orWhereRaw("LOWER(BTRIM(COALESCE(c.email, ''))) = ?", [email]);
      })
      .where((q) => {
        q.where('np.email_enabled', false)
          .orWhere('np.marketing_offers', false)
          .orWhereRaw("LOWER(BTRIM(COALESCE(np.marketing_channel, ''))) = 'sms'");
      })
      .first('np.customer_id');
    const blocked = Boolean(optedOut);
    if (prefCache) prefCache.set(cacheKey, blocked);
    return blocked;
  } catch (err) {
    if (throwOnError) throw err;
    logger.warn(`[estimate-second-look] notification_prefs lookup failed (fail-closed): ${err?.code || err?.name || 'error'}`);
    return true;
  }
}

async function loadSecondLookHistory(cooldownCutoff, lookbackCutoff) {
  const rows = await db('estimate_second_look_sends')
    .whereIn('status', ['claimed', 'sent', 'failed_retryable'])
    .where((q) => {
      q.where('status', 'claimed')
        .orWhere('created_at', '>=', cooldownCutoff)
        .orWhere('sent_at', '>=', cooldownCutoff)
        .orWhere((r) => r.where('status', 'failed_retryable').where('created_at', '>=', lookbackCutoff));
    })
    .orderBy('created_at', 'desc')
    .select('estimate_id', 'customer_email', 'status', 'extended_at', 'created_at', 'sent_at');

  const blockedEstimateIds = new Set();
  const blockedEmails = new Set();
  const retryableByEstimateId = new Map();

  for (const row of rows || []) {
    const estId = row.estimate_id ? String(row.estimate_id) : null;
    const email = row.customer_email ? normalizeEmail(row.customer_email) : null;
    if (row.status === 'claimed' || row.status === 'sent') {
      if (estId) blockedEstimateIds.add(estId);
      if (email) blockedEmails.add(email);
    } else if (row.status === 'failed_retryable' && estId && !retryableByEstimateId.has(estId)) {
      retryableByEstimateId.set(estId, row);
    }
  }
  return { blockedEstimateIds, blockedEmails, retryableByEstimateId };
}

async function hasRecentCooldownInTx(trx, estimateId, email, cooldownCutoff) {
  const hit = await trx('estimate_second_look_sends')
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
}

async function latestRetryableRowInTx(trx, estimateId, lookbackCutoff) {
  return trx('estimate_second_look_sends')
    .where({ estimate_id: estimateId, status: 'failed_retryable' })
    .where('created_at', '>=', lookbackCutoff)
    .orderBy('created_at', 'desc')
    .first('id', 'extended_at', 'created_at');
}

async function checkConversionFailClosed(est) {
  try {
    let conv = await customerConvertedSince(est);
    if (!conv?.converted && !est?.customer_id) {
      const leadId = await leadIdForEstimate(est);
      if (leadId) conv = await leadConvertedSince(leadId, est);
      if (!conv?.converted && est?.customer_phone) {
        conv = await phoneConvertedSince(est.customer_phone, est.created_at, est);
      }
    }
    return conv;
  } catch (err) {
    logger.warn(`[estimate-second-look] conversion guard threw (fail-closed) for ${est?.id}: ${err?.code || err?.name || 'error'}`);
    return { converted: true, reason: 'guard-error' };
  }
}

async function checkExtensionGuards(est, conn = db) {
  try {
    if (await fixedBidBlocksExtension(conn, est)) return { ok: false, reason: 'fixed_bid_validity' };
    if (!(await extensionDeliverableUnderGate(conn, est))) return { ok: false, reason: 'pricing_authority_blocked' };
    return { ok: true };
  } catch (err) {
    logger.warn(`[estimate-second-look] extension guard failed (fail-closed) for ${est?.id}: ${err?.code || err?.name || 'error'}`);
    return { ok: false, reason: 'extension_guard_error' };
  }
}

async function checkRecipientOptOutAndPartnerHolds(est, email, customerPhone, ctx, conn, forUpdate) {
  if (await isStaffDncBlocked(est, email, customerPhone, forUpdate ? null : ctx.dncCache, conn)) {
    return { ok: false, reason: 'staff_dnc' };
  }
  if (await isEmailSuppressed(email, forUpdate ? null : ctx.suppressionCache, conn)) {
    return { ok: false, reason: 'email_suppressed' };
  }
  if (await isMailboxOptedOut(est, email, forUpdate ? null : ctx.prefCache, conn)) {
    return { ok: false, reason: 'email_opted_out' };
  }
  if (await hasHeldPartnerReferralForEstimate(conn, est, { extraPhone: customerPhone, email })) {
    return { ok: false, reason: 'partner_referral_comms_hold' };
  }
  return null;
}

async function evaluateAsyncEligibility(est, syncResult, ctx, { conn = db, forUpdate = false } = {}) {
  const { email } = syncResult;
  const recipientCheck = await verifyRecipientCustomer(est, email, {
    conn,
    forUpdate,
    customerCache: forUpdate ? null : ctx.customerCache,
  });
  if (!recipientCheck.ok) return recipientCheck;

  if (ctx.cooldownSets) {
    if (ctx.cooldownSets.blockedEstimateIds.has(String(est.id)) || ctx.cooldownSets.blockedEmails.has(email)) {
      return { ok: false, reason: 'cooldown_active' };
    }
  } else if (await hasRecentCooldownInTx(conn, est.id, email, ctx.cooldownCutoff)) {
    return { ok: false, reason: 'cooldown_active' };
  }

  const holdBlock = await checkRecipientOptOutAndPartnerHolds(est, email, recipientCheck.customerPhone, ctx, conn, forUpdate);
  if (holdBlock) return holdBlock;

  const extGuard = await checkExtensionGuards(est, conn);
  if (!extGuard.ok) return extGuard;

  const conv = await checkConversionFailClosed(est);
  if (conv?.converted) return { ok: false, reason: `customer_converted:${conv.reason || 'converted'}` };

  return checkSecondLookCrossQueue(conn, email, ctx, forUpdate);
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
    retryDelivery: Boolean(opts.retryDelivery),
  };
}

function applySharedCandidateFilters(query, lookbackCutoff) {
  return query
    .whereNull('archived_at')
    .whereNull('estimate_group_id')
    .whereNotNull('sent_at')
    .where('sent_at', '>=', lookbackCutoff)
    .whereNotNull('customer_email')
    .whereRaw("BTRIM(customer_email) <> ''")
    .whereRaw("LOWER(BTRIM(customer_email)) NOT LIKE '%@wavespestcontrol.com'")
    .whereRaw("COALESCE(disposition, '') NOT IN ('converted_other_path', 'expired_unsent', 'declined_by_customer')")
    .whereRaw(`NOT COALESCE((${STAFF_LOSS_ROW_SQL}), false)`)
    .whereRaw("BTRIM(COALESCE(decline_reason, '')) = ''");
}

async function fetchCandidatePoolRows(lookbackCutoff, retryableIds) {
  const expiredRows = await applySharedCandidateFilters(
    db('estimates').where('status', 'expired'),
    lookbackCutoff,
  ).select(ESTIMATE_COLUMNS);

  const byId = new Map();
  for (const row of expiredRows || []) {
    byId.set(String(row.id), { est: row, retryDelivery: false });
  }

  const missingRetryIds = retryableIds.filter((id) => !byId.has(id));
  if (missingRetryIds.length > 0) {
    const retryRows = await applySharedCandidateFilters(
      db('estimates').whereIn('id', missingRetryIds).whereIn('status', ['sent', 'viewed']),
      lookbackCutoff,
    ).select(ESTIMATE_COLUMNS);
    for (const row of retryRows || []) {
      byId.set(String(row.id), { est: row, retryDelivery: true });
    }
  }
  return Array.from(byId.values());
}

async function listSecondLookCandidates({
  limit,
  lookbackDays,
  cooldownDays,
  now,
  currentPricingVersion = null,
  onlyCurrentPrice,
  crossQueueCooldownDays,
} = {}) {
  const clampedLimit = clampInt(limit, DEFAULT_LIMIT, 1, MAX_BATCH_SIZE);
  const clampedLookback = clampInt(lookbackDays, DEFAULT_LOOKBACK_DAYS, 30, 365);
  const clampedCooldown = clampInt(cooldownDays, DEFAULT_COOLDOWN_DAYS, 1, 365);
  const clock = resolveNow(now);
  const lookbackCutoff = new Date(clock.getTime() - clampedLookback * 86400000);
  const cooldownCutoff = new Date(clock.getTime() - clampedCooldown * 86400000);

  let history;
  try {
    history = await loadSecondLookHistory(cooldownCutoff, lookbackCutoff);
  } catch (err) {
    logger.error(`[estimate-second-look] history query failed (fail-closed): ${err?.code || err?.name || 'error'}`);
    return {
      gateLive: estimateSecondLookLive(),
      totalEligiblePool: 0,
      returnedCount: 0,
      limit: clampedLimit,
      lookbackDays: clampedLookback,
      candidates: [],
    };
  }

  const retryableIds = [...history.retryableByEstimateId.keys()]
    .filter((id) => !history.blockedEstimateIds.has(id));
  const pool = await fetchCandidatePoolRows(lookbackCutoff, retryableIds);

  const ctx = {
    clock,
    cooldownSets: history,
    cooldownCutoff,
    crossQueueCooldownDays: positiveNumber(crossQueueCooldownDays),
    suppressionCache: new Map(),
    prefCache: new Map(),
    customerCache: new Map(),
    dncCache: new Map(),
  };

  const eligible = [];
  for (const { est, retryDelivery } of pool) {
    const syncRes = checkSyncEligibility(est, lookbackCutoff, { allowRetryLive: retryDelivery });
    if (!syncRes.ok) continue;
    const candidate = toCandidateRow(est, syncRes.email, syncRes.lines, clock, {
      currentPricingVersion,
      retryDelivery,
    });
    if (onlyCurrentPrice && candidate.priceStatus !== 'current') continue;
    const asyncRes = await evaluateAsyncEligibility(est, syncRes, ctx);
    if (!asyncRes.ok) continue;
    if (onlyCurrentPrice && !(await verifySecondLookCurrentPricing(est, { throwOnOutage: true })).ok) continue;
    eligible.push(candidate);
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
  const constraint = String(err?.constraint || '');
  return err?.code === '23505'
    || constraint.includes('estimate_second_look_active_claim_uidx')
    || constraint.includes('estimate_second_look_active_email_uidx');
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
    quoted_date: formatQuotedDate(est),
    estimate_url: estimateUrl,
    company_phone: WAVES_SUPPORT_PHONE_DISPLAY,
  };
}

function hasUsableExistingExtension(est, now) {
  if (!est?.expires_at) return false;
  const expiryMs = new Date(est.expires_at).getTime();
  return Number.isFinite(expiryMs) && (expiryMs - now.getTime()) >= REUSE_EXTENSION_MIN_DAYS * 86400000;
}

async function lockEmailAdvisory(trx, email) {
  if (typeof trx.raw === 'function' && email) {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', ['estimate-second-look-email', email]);
  }
}

async function acquireLockedClaim(estimateId, initialEmail, ctx, precheckedEst = null) {
  const runTx = typeof db.transaction === 'function'
    ? (fn) => db.transaction(fn)
    : (fn) => fn(db);

  try {
    return await runTx(async (trx) => {
      await lockWeeklySecondLookCap(trx, ctx.weeklyCap);
      await lockEmailAdvisory(trx, initialEmail);

      let estQuery = trx('estimates').where({ id: estimateId });
      if (typeof estQuery.forUpdate === 'function') estQuery = estQuery.forUpdate();
      const est = await estQuery.first();
      if (!est) return { claimed: false, reason: 'not_found' };

      const emailCheck = checkEmailEligibility(est);
      if (!emailCheck.ok) return { claimed: false, reason: emailCheck.reason };
      if (emailCheck.email !== initialEmail) {
        await lockEmailAdvisory(trx, emailCheck.email);
      }

      if (ctx.sentEmailsThisBatch.has(emailCheck.email)) {
        return { claimed: false, reason: 'duplicate_email_in_batch' };
      }

      const retryRow = RETRYABLE_LIVE_STATUSES.has(est.status)
        ? await latestRetryableRowInTx(trx, est.id, ctx.lookbackCutoff)
        : null;
      const allowRetryLive = Boolean(retryRow);

      const syncRes = checkSyncEligibility(est, ctx.lookbackCutoff, { allowRetryLive });
      if (!syncRes.ok) return { claimed: false, reason: syncRes.reason };

      const autoGuard = await checkAutoSecondLookClaimGuards(
        trx, est, ctx, () => evaluatePriceReview(est, syncRes.lines, ctx.clock).priceStatus === 'current', precheckedEst,
      );
      if (!autoGuard.ok) return { claimed: false, reason: autoGuard.reason };

      const asyncRes = await evaluateAsyncEligibility(est, syncRes, ctx, { conn: trx, forUpdate: true });
      if (!asyncRes.ok) return { claimed: false, reason: asyncRes.reason };

      const reuseExtension = allowRetryLive && hasUsableExistingExtension(est, ctx.clock);
      const priorExtendedAt = reuseExtension ? (retryRow.extended_at || retryRow.created_at || new Date()) : null;

      const [claim] = await trx('estimate_second_look_sends')
        .insert({
          estimate_id: est.id,
          customer_email: syncRes.email,
          batch_key: ctx.batchKey,
          status: 'claimed',
          price_action: 'honor_original',
          approved_by: ctx.performedBy ? String(ctx.performedBy) : null,
          extended_at: priorExtendedAt,
        })
        .returning('*');

      return {
        claimed: true,
        claim,
        est,
        email: syncRes.email,
        allowRetryLive,
        reuseExtension,
        extendedAt: priorExtendedAt,
      };
    });
  } catch (err) {
    if (isUniqueViolation(err)) return { claimed: false, reason: 'already_claimed' };
    throw err;
  }
}

async function extendForSecondLook(est, claim, { anchorFromNow = false, now = null } = {}) {
  try {
    await extendEstimate({
      estimate: est,
      days: EXTENSION_DAYS,
      silent: true,
      entryPoint: 'estimate_second_look',
      workflow: 'estimate_second_look',
      preserveExpiringSent: true,
      refusePriceIncrease: true,
      refuseStaffLoss: true,
      anchorFromNow,
      now,
    });
  } catch (err) {
    if (err?.code === 'PRICE_INCREASED_ON_EXTEND') {
      await updateClaimSafely(claim.id, { status: 'released', error_message: 'price_increased_on_extend' });
      return { ok: false, status: 'skipped', reason: 'price_increased_on_extend' };
    }
    if (err?.code === 'ESTIMATE_STAFF_LOSS') {
      await updateClaimSafely(claim.id, { status: 'released', error_message: 'staff_loss_disposition' });
      return { ok: false, status: 'skipped', reason: 'staff_loss_disposition', statusCode: 409 };
    }
    const errMsg = sanitizeErrorMessage(err);
    await updateClaimSafely(claim.id, { status: 'released', error_message: errMsg });
    return { ok: false, status: 'failed', reason: 'extend_failed', error: errMsg };
  }

  const extendedAt = new Date();
  await updateClaimSafely(claim.id, { extended_at: extendedAt });
  return { ok: true, extendedAt };
}

async function handleDispatchError(est, claim, err, extendedAt) {
  const errMsg = sanitizeErrorMessage(err);
  const outcome = typeof EmailTemplateLibrary.thrownSendDeliveryOutcome === 'function'
    ? EmailTemplateLibrary.thrownSendDeliveryOutcome(err)
    : 'not_sent';
  if (outcome === 'uncertain') {
    // Provider handoff may have succeeded — keep claim active ('claimed') pending manual reconciliation.
    await updateClaimSafely(claim.id, {
      extended_at: extendedAt,
      error_message: `uncertain_provider_handoff: ${errMsg}`.slice(0, 500),
    });
    return { estimateId: est.id, status: 'failed', reason: 'uncertain_provider_handoff', error: errMsg };
  }
  await updateClaimSafely(claim.id, {
    status: 'failed_retryable',
    extended_at: extendedAt,
    error_message: errMsg,
  });
  return { estimateId: est.id, status: 'failed', reason: 'email_send_failed', retryable: true, error: errMsg };
}

async function runReadOnlySnapshot(fn) {
  if (typeof db.transaction !== 'function') return fn(db);
  const { FINAL_CHECK_SNAPSHOT } = require('./estimate-consultation-offer');
  return db.transaction(fn, FINAL_CHECK_SNAPSHOT);
}

function checkBoundaryPriceStatus(liveEst, lines, clockMs, requireCurrentPrice) {
  if (!requireCurrentPrice) return { ok: true };
  return evaluatePriceReview(liveEst, lines, new Date(clockMs)).priceStatus === 'current'
    ? { ok: true } : { ok: false, reason: 'price_review_required' };
}

function checkLiveOpenEstimateSync(liveEst, expectedEmail, lookbackCutoff, clockMs, requireCurrentPrice) {
  if (!liveEst) return { ok: false, reason: 'not_found' };
  if (liveEst.archived_at) return { ok: false, reason: 'archived' };
  if (liveEst.estimate_group_id) return { ok: false, reason: 'grouped_estimate' };
  if (TERMINAL_ESTIMATE_STATUSES.has(liveEst.status)) {
    return { ok: false, reason: `terminal_status:${liveEst.status}` };
  }
  if (!RETRYABLE_LIVE_STATUSES.has(liveEst.status)) {
    return { ok: false, reason: `not_open:${liveEst.status}` };
  }
  const expiryMs = liveEst.expires_at ? new Date(liveEst.expires_at).getTime() : null;
  if (expiryMs !== null && !Number.isNaN(expiryMs) && expiryMs <= clockMs) {
    return { ok: false, reason: 'estimate_expired' };
  }
  const syncRes = checkSyncEligibility(liveEst, lookbackCutoff, { allowRetryLive: true });
  if (!syncRes.ok) return { ok: false, reason: syncRes.reason };
  if (syncRes.email !== expectedEmail) return { ok: false, reason: 'recipient_email_mismatch' };
  return checkBoundaryPriceStatus(liveEst, syncRes.lines, clockMs, requireCurrentPrice);
}

async function checkBoundaryContactsInSnapshot(trx, liveEst, expectedEmail) {
  const recipientCheck = await verifyRecipientCustomer(liveEst, expectedEmail, {
    conn: trx,
    forUpdate: false,
    customerCache: null,
    throwOnError: true,
  });
  if (!recipientCheck.ok) return { ok: false, reason: recipientCheck.reason };

  if (await isStaffDncBlocked(liveEst, expectedEmail, recipientCheck.customerPhone, null, trx, { throwOnError: true })) {
    return { ok: false, reason: 'staff_dnc' };
  }
  if (await isEmailSuppressed(expectedEmail, null, trx, { throwOnError: true })) {
    return { ok: false, reason: 'email_suppressed' };
  }
  if (await isMailboxOptedOut(liveEst, expectedEmail, null, trx, { throwOnError: true })) {
    return { ok: false, reason: 'email_opted_out' };
  }
  if (await hasHeldPartnerReferralForEstimate(trx, liveEst, {
    extraPhone: recipientCheck.customerPhone,
    email: expectedEmail,
  })) {
    return { ok: false, reason: 'partner_referral_comms_hold' };
  }
  return { ok: true };
}

async function checkBoundaryConversion(liveEst) {
  const conv = await checkConversionFailClosed(liveEst);
  if (!conv?.converted) return { ok: true };
  if (conv.reason === 'guard-error') {
    throw new Error('conversion guard unavailable at provider boundary');
  }
  return { ok: false, reason: `customer_converted:${conv.reason || 'converted'}` };
}

// Re-reads the reopened estimate, active checkout holds, live customer contact,
// DNC, suppression, mailbox opt-outs, and conversion state right before SendGrid
// dispatch inside one read-only REPEATABLE READ snapshot (modeled on
// estimate-follow-up.js::followupMayStillSend).
async function secondLookMayStillSend(estimateId, expectedEmail, { lookbackCutoff, pinnedNowMs = null, requireCurrentPrice = false, crossQueueCooldownDays = 0, requireAutoGate = false } = {}) {
  const entryGate = checkAutoSecondLookGates(requireAutoGate);
  if (!entryGate.ok) return entryGate;
  const clockMs = () => (pinnedNowMs != null ? pinnedNowMs : Date.now());
  const snap = await runReadOnlySnapshot(async (trx) => {
    const liveEst = await trx('estimates').where({ id: estimateId }).first();
    const syncVerdict = checkLiveOpenEstimateSync(liveEst, expectedEmail, lookbackCutoff, clockMs(), requireCurrentPrice);
    if (!syncVerdict.ok) return syncVerdict;

    const { estimateMidCheckout } = require('./estimate-follow-up')._private;
    if (await estimateMidCheckout(liveEst.id, { conn: trx, groupId: liveEst.estimate_group_id, throwOnError: true })) {
      return { ok: false, reason: 'customer_mid_checkout' };
    }

    const contactVerdict = await checkBoundaryContactsInSnapshot(trx, liveEst, expectedEmail);
    if (!contactVerdict.ok) return contactVerdict;

    const crossVerdict = await checkSecondLookCrossQueue(trx, expectedEmail, { clock: new Date(clockMs()), crossQueueCooldownDays }, true);
    if (!crossVerdict.ok) return crossVerdict;

    return { ok: true, liveEst };
  });
  if (!snap?.ok) return snap;

  // Run conversion lookup outside the snapshot trx so db-pooled helpers
  // (customerConvertedSince / leadConvertedSince / phoneConvertedSince) never
  // stack connections on top of an open snapshot transaction.
  const conversionVerdict = await checkBoundaryConversion(snap.liveEst);
  if (!conversionVerdict.ok) return conversionVerdict;

  if (requireCurrentPrice) {
    const livePriceVerdict = await verifySecondLookCurrentPricing(snap.liveEst, { throwOnOutage: true });
    if (!livePriceVerdict.ok) return livePriceVerdict;
  }

  const finalSync = await runReadOnlySnapshot(async (trx) => {
    const freshEst = await trx('estimates').where({ id: estimateId }).first();
    const verdict = checkLiveOpenEstimateSync(freshEst, expectedEmail, lookbackCutoff, clockMs(), requireCurrentPrice);
    if (!verdict.ok) return verdict;
    if (requireCurrentPrice && !sameEstimatePricingSnapshot(snap.liveEst, freshEst)) {
      return { ok: false, reason: 'estimate_modified_during_send' };
    }
    if (requireCurrentPrice || crossQueueCooldownDays > 0) {
      const contactVerdict = await checkBoundaryContactsInSnapshot(trx, freshEst, expectedEmail);
      if (!contactVerdict.ok) return contactVerdict;
      const crossVerdict = await checkSecondLookCrossQueue(trx, expectedEmail, { clock: new Date(clockMs()), crossQueueCooldownDays }, true);
      if (!crossVerdict.ok) return crossVerdict;
    }
    return verdict;
  });
  if (!finalSync?.ok) return finalSync;
  return checkAutoSecondLookGates(requireAutoGate);
}

function createSecondLookBoundaryCheck(est, email, outcome, ctx) {
  return async () => {
    let verdict;
    try {
      verdict = await secondLookMayStillSend(est.id, email, {
        lookbackCutoff: ctx.lookbackCutoff,
        pinnedNowMs: ctx.pinnedNowMs,
        requireCurrentPrice: Boolean(ctx.requireCurrentPrice),
        crossQueueCooldownDays: ctx.crossQueueCooldownDays || 0,
        requireAutoGate: Boolean(ctx.requireAutoGate),
      });
    } catch (err) {
      const unavailable = new Error(`estimate ${est.id} send check unavailable: ${err?.message || 'db_error'}`);
      unavailable.providerBoundaryCheckFailed = true;
      unavailable.cause = err;
      throw unavailable;
    }
    if (!verdict.ok) {
      if (outcome) outcome.blockedReason = verdict.reason;
      const veto = new Error(`estimate ${est.id} not sent: ${verdict.reason}`);
      veto.providerBoundaryBlocked = true;
      veto.reason = verdict.reason;
      throw veto;
    }
    return { ok: true };
  };
}

function secondLookProviderHandoff(est, email, outcome, ctx) {
  const boundaryCheck = createSecondLookBoundaryCheck(est, email, outcome, ctx);
  return async (dispatch) => {
    await dispatch(undefined, boundaryCheck);
    return { ok: true };
  };
}

// Shared follow-up accounting (codex 2736 r3 / #8895 r3): every delivered
// Second-Look email is also written to the estimate_followup_sends ledger AND
// counted on estimates.follow_up_count / last_follow_up_at, so the engagement
// engine's 12-hour spacing guard and per-estimate cap see it. ONE atomic,
// idempotent statement (unique estimate_id + rule_key), keyed per claim so a
// later 90-day-cooldown Second-Look still counts.
const SECOND_LOOK_LEDGER_PREFIX = 'second_look:';

async function recordSecondLookInSharedCounters(estimateId, claimId, sentAt) {
  try {
    await db.raw(
      `WITH ins AS (
         INSERT INTO estimate_followup_sends
           (estimate_id, rule_key, template_key, trigger, sent_at, counted_at)
         VALUES (?, ?, ?, ?::jsonb, ?, now())
         ON CONFLICT (estimate_id, rule_key) DO NOTHING
         RETURNING sent_at
       )
       UPDATE estimates SET
         follow_up_count = COALESCE(follow_up_count, 0) + 1,
         last_follow_up_at = GREATEST(COALESCE(last_follow_up_at, '-infinity'::timestamptz), (SELECT max(sent_at) FROM ins))
       WHERE id = ? AND EXISTS (SELECT 1 FROM ins)`,
      [
        estimateId,
        `${SECOND_LOOK_LEDGER_PREFIX}${claimId}`,
        SECOND_LOOK_TEMPLATE_KEY,
        JSON.stringify({ source: 'second_look', claim_id: claimId }),
        sentAt,
        estimateId,
      ],
    );
    return true;
  } catch (err) {
    logger.warn(`[estimate-second-look] shared counter record failed for ${claimId}: ${err?.code || err?.name || 'error'}`);
    return false;
  }
}

// Idempotent repair: any claim recorded 'sent' with no shared-ledger row (the
// atomic record above failed) is ledgered + counted now. Exact — counts rows,
// and the NOT EXISTS + ON CONFLICT make a re-run a no-op.
async function repairSecondLookSharedCounters() {
  try {
    await db.raw(
      `WITH missing AS (
         SELECT s.id, s.estimate_id, s.sent_at
         FROM estimate_second_look_sends s
         WHERE s.status = 'sent' AND s.sent_at IS NOT NULL
           AND s.sent_at >= now() - interval '120 days'
           AND NOT EXISTS (
             SELECT 1 FROM estimate_followup_sends f
             WHERE f.estimate_id = s.estimate_id
               AND f.rule_key = ? || s.id::text
           )
       ), ins AS (
         INSERT INTO estimate_followup_sends
           (estimate_id, rule_key, template_key, trigger, sent_at, counted_at)
         SELECT m.estimate_id, ? || m.id::text, ?,
                jsonb_build_object('source', 'second_look_repair', 'claim_id', m.id), m.sent_at, now()
         FROM missing m
         ON CONFLICT (estimate_id, rule_key) DO NOTHING
         RETURNING estimate_id, sent_at
       ), agg AS (
         SELECT estimate_id, count(*) AS cnt, max(sent_at) AS max_sent FROM ins GROUP BY estimate_id
       )
       UPDATE estimates e SET
         follow_up_count = COALESCE(e.follow_up_count, 0) + agg.cnt,
         last_follow_up_at = GREATEST(COALESCE(e.last_follow_up_at, '-infinity'::timestamptz), agg.max_sent)
       FROM agg WHERE e.id = agg.estimate_id`,
      [SECOND_LOOK_LEDGER_PREFIX, SECOND_LOOK_LEDGER_PREFIX, SECOND_LOOK_TEMPLATE_KEY],
    );
    return true;
  } catch (err) {
    logger.warn(`[estimate-second-look] shared counter repair failed: ${err?.code || err?.name || 'error'}`);
    return false;
  }
}

async function settleSentDispatch(est, claim, sendRes, extendedAt) {
  const rawId = sendRes.message?.id || sendRes.messageId || null;
  const emailMessageId = rawId ? String(rawId) : null;
  const sentAt = new Date();
  // Shared counters FIRST (retry once), so the engine's spacing guard sees the
  // email even if the claim bookkeeping below fails.
  let counted = await recordSecondLookInSharedCounters(est.id, claim.id, sentAt);
  if (!counted) counted = await recordSecondLookInSharedCounters(est.id, claim.id, sentAt);
  const recorded = await updateClaimSafely(claim.id, {
    status: 'sent',
    sent_at: sentAt,
    extended_at: extendedAt,
    email_message_id: emailMessageId,
    error_message: null,
  });
  return {
    estimateId: est.id,
    status: 'sent',
    emailMessageId,
    ...(recorded && counted ? {} : { bookkeepingFailed: true }),
  };
}

function resolveBoundarySkipReason(sendRes, boundaryOutcome) {
  if (boundaryOutcome?.blockedReason) return boundaryOutcome.blockedReason;
  if (sendRes?.reason) return sendRes.reason;
  return sendRes?.blocked ? 'email_blocked' : 'accepted_or_ineligible_at_send';
}

const TEMPORARY_BOUNDARY_RETRY_REASONS = new Set(['customer_mid_checkout']);

async function settleDispatchResponse(est, claim, sendRes, extendedAt, boundaryOutcome = null) {
  if (sendRes?.sent) return settleSentDispatch(est, claim, sendRes, extendedAt);

  if (sendRes?.boundaryBlocked || boundaryOutcome?.blockedReason || sendRes?.blocked) {
    const reason = resolveBoundarySkipReason(sendRes, boundaryOutcome);
    if (TEMPORARY_BOUNDARY_RETRY_REASONS.has(reason)) {
      await updateClaimSafely(claim.id, {
        status: 'failed_retryable',
        extended_at: extendedAt,
        error_message: String(reason).slice(0, 500),
      });
      return {
        estimateId: est.id,
        status: 'failed',
        reason,
        retryable: true,
        statusCode: 409,
      };
    }
    await updateClaimSafely(claim.id, {
      status: 'released',
      extended_at: extendedAt,
      error_message: String(reason).slice(0, 500),
    });
    return {
      estimateId: est.id,
      status: 'skipped',
      reason,
      statusCode: 409,
    };
  }

  const fallback = sendRes?.aborted ? 'email_aborted' : 'email_not_sent';
  const reason = sendRes?.reason || fallback;
  await updateClaimSafely(claim.id, {
    status: 'failed_retryable',
    extended_at: extendedAt,
    error_message: String(reason).slice(0, 500),
  });
  return {
    estimateId: est.id,
    status: 'failed',
    reason,
    retryable: true,
  };
}

async function dispatchSecondLookEmail(est, email, claim, ctx, extendedAt) {
  const payload = await buildSecondLookEmailPayload(est);
  const idempotencyKey = `estimate_second_look:${ctx.batchKey}:${est.id}`;
  const boundaryOutcome = {};
  let sendRes;
  try {
    sendRes = await EmailTemplateLibrary.sendTemplate({
      templateKey: SECOND_LOOK_TEMPLATE_KEY,
      to: email,
      payload,
      suppressionGroupKey: 'marketing_nurture',
      recipientType: est.customer_id ? 'customer' : 'lead',
      recipientId: est.customer_id || null,
      triggerEventId: idempotencyKey,
      idempotencyKey,
      estimateId: est.id,
      categories: [ESTIMATE_FOLLOWUP_CATEGORY, 'estimate_second_look'],
      suppressProviderErrorLog: true,
      withProviderHandoff: secondLookProviderHandoff(est, email, boundaryOutcome, ctx),
    });
  } catch (err) {
    return handleDispatchError(est, claim, err, extendedAt);
  }
  return settleDispatchResponse(est, claim, sendRes, extendedAt, boundaryOutcome);
}

async function processSingleApprove(estimateId, ctx) {
  const previewEst = ctx.requireCurrentPrice
    ? await db('estimates').where({ id: estimateId }).first()
    : await db('estimates').where({ id: estimateId }).first('id', 'customer_email');
  if (!previewEst) return { estimateId, status: 'skipped', reason: 'not_found' };

  const initialEmailCheck = checkEmailEligibility(previewEst);
  if (!initialEmailCheck.ok) return { estimateId, status: 'skipped', reason: initialEmailCheck.reason };

  if (ctx.requireCurrentPrice) {
    const livePrice = await verifySecondLookCurrentPricing(previewEst);
    if (livePrice.infrastructureError) return { estimateId, status: 'failed', reason: livePrice.reason };
    if (!livePrice.ok) return { estimateId, status: 'skipped', reason: livePrice.reason };
  }

  const claimRes = await acquireLockedClaim(estimateId, initialEmailCheck.email, ctx, previewEst);
  if (!claimRes.claimed) return { estimateId, status: 'skipped', reason: claimRes.reason };

  let extendedAt = claimRes.extendedAt;
  if (!claimRes.reuseExtension) {
    const extRes = await extendForSecondLook(claimRes.est, claimRes.claim, {
      anchorFromNow: claimRes.allowRetryLive,
      now: ctx.clock,
    });
    if (!extRes.ok) {
      return {
        estimateId,
        status: extRes.status,
        reason: extRes.reason,
        ...(extRes.statusCode ? { statusCode: extRes.statusCode } : {}),
        ...(extRes.error ? { error: extRes.error } : {}),
      };
    }
    extendedAt = extRes.extendedAt;
  }

  const outcome = await dispatchSecondLookEmail(
    claimRes.est,
    claimRes.email,
    claimRes.claim,
    ctx,
    extendedAt,
  );
  if (outcome.status === 'sent') ctx.sentEmailsThisBatch.add(claimRes.email);
  return { ...outcome, ...(claimRes.reuseExtension && outcome.status === 'sent' ? { reusedExtension: true } : {}) };
}

async function approveAndSendSecondLook({
  estimateIds,
  performedBy,
  batchKey,
  now,
  lookbackDays,
  cooldownDays,
  requireCurrentPrice,
  weeklyCap,
  crossQueueCooldownDays,
  requireAutoGate,
} = {}) {
  if (!estimateSecondLookLive()) {
    return {
      ok: false,
      gateOff: true,
      statusCode: 409,
      error: 'GATE_ESTIMATE_SECOND_LOOK is off (preview only — zero emails sent).',
    };
  }
  if (requireAutoGate && followupEmailsAutoLive() !== true) {
    return { ok: false, gateOff: true, statusCode: 409, error: 'GATE_FOLLOWUP_EMAILS_AUTO is off (zero emails sent).' };
  }

  const parsed = parseApproveEstimateIds(estimateIds);
  if (!parsed.ok) return { ok: false, statusCode: 400, error: parsed.error };

  const hasExplicitNow = now != null;
  const clock = resolveNow(now);
  const clampedLookback = clampInt(lookbackDays, DEFAULT_LOOKBACK_DAYS, 30, 365);
  const clampedCooldown = clampInt(cooldownDays, DEFAULT_COOLDOWN_DAYS, 1, 365);
  const resolvedBatchKey = String(batchKey || '').trim()
    || `second-look:${etDateString(clock)}:${crypto.randomUUID().slice(0, 8)}`;

  const ctx = {
    clock,
    pinnedNowMs: hasExplicitNow ? clock.getTime() : null,
    batchKey: resolvedBatchKey,
    performedBy: performedBy || null,
    lookbackCutoff: new Date(clock.getTime() - clampedLookback * 86400000),
    cooldownCutoff: new Date(clock.getTime() - clampedCooldown * 86400000),
    requireCurrentPrice: Boolean(requireCurrentPrice),
    weeklyCap: positiveNumber(weeklyCap),
    crossQueueCooldownDays: positiveNumber(crossQueueCooldownDays),
    requireAutoGate: Boolean(requireAutoGate),
    sentEmailsThisBatch: new Set(),
    suppressionCache: new Map(),
    prefCache: new Map(),
    customerCache: new Map(),
    dncCache: new Map(),
  };

  const results = [];
  let sent = 0;
  let skipped = 0;
  let failed = 0;

  // Heal any earlier Second-Look send whose shared-counter record was lost,
  // before judging this batch (idempotent; best-effort).
  await repairSecondLookSharedCounters();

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
  repairSecondLookSharedCounters,
  _private: {
    recordSecondLookInSharedCounters,
    SECOND_LOOK_LEDGER_PREFIX,
    clampInt,
    extractCityFromAddress,
    formatQuotedDate,
    quotedAnnualizedValue,
    hasPricingDrift,
    isOutdatedPricingVersion,
    evaluatePriceReview,
    isTech2PestLines,
    compareCandidates,
    checkSyncEligibility,
    parseApproveEstimateIds,
    hasUsableExistingExtension,
    secondLookMayStillSend,
    secondLookProviderHandoff,
    checkBoundaryContactsInSnapshot,
    SECOND_LOOK_TEMPLATE_KEY,
    EXTENSION_DAYS,
    REUSE_EXTENSION_MIN_DAYS,
  },
};
