'use strict';

/**
 * Monthly AutoPay dead-card stop (6-day grace) and NACHA ACH retry policy (#13).
 * Pure helpers: zero DB writes, zero Stripe calls.
 */

const { extractStripeDeclineDetails, parsePaymentMetadata } = require('./stripe-decline-metadata');

// Mirrors invoice-card-smart-retry.js HARD_DECLINE_CODES (deliberately excludes
// `authentication_required`) without pulling in heavy invoice/SMS/route modules.
const HARD_DECLINE_CODES = Object.freeze(new Set([
  'card_not_supported', 'card_velocity_exceeded', 'currency_not_supported',
  'do_not_try_again', 'expired_card', 'fraudulent', 'incorrect_cvc', 'incorrect_number',
  'incorrect_zip', 'invalid_account', 'invalid_cvc', 'invalid_number', 'lost_card',
  'new_account_information_available', 'pickup_card', 'restricted_card',
  'revocation_of_all_authorizations', 'revocation_of_authorization', 'security_violation',
  'service_not_allowed', 'stolen_card', 'stop_payment_order', 'transaction_not_allowed',
  'withdrawal_count_limit_exceeded',
]));
const BANK_METHOD_TYPES = Object.freeze(new Set(['ach', 'us_bank_account', 'bank', 'bank_account']));
const isBankMethodType = (methodType) => BANK_METHOD_TYPES.has(String(methodType || '').trim().toLowerCase());

const MAX_CARD_RETRY_RUNGS = 3;
const MAX_ACH_RETRY_RUNGS = 2;
const HARD_DECLINE_GRACE_DAYS = 6;
const HARD_DECLINE_ADVICE_CODES = Object.freeze(new Set(['do_not_try_again']));
const HARD_DECLINE_NETWORK_ADVICE_CODES = Object.freeze(new Set(['03', '21']));
const ACH_RETRYABLE_CODES = Object.freeze(new Set(['insufficient_funds']));

const normCode = (v) => (typeof v === 'string' && v.trim() ? v.trim().toLowerCase() : null);
const firstNormCode = (vals) => vals.map(normCode).find(Boolean) || null;
const isParkedNoRetryMetadata = (raw) => { const m = parsePaymentMetadata(raw); return Boolean(m.hard_decline_no_retry || m.ach_no_retry); };

function normalizeExpiryKey(pm) {
  if (!pm) return null;
  const monthNum = parseInt(pm.exp_month, 10);
  const rawYear = parseInt(pm.exp_year, 10);
  if (!Number.isFinite(monthNum) || monthNum < 1 || monthNum > 12 || !Number.isFinite(rawYear) || rawYear <= 0) return null;
  const year = rawYear < 100 ? rawYear + 2000 : rawYear;
  return `${String(monthNum).padStart(2, '0')}/${year}`;
}

function collectDeclineSignals(err, paymentRecord = null) {
  const fromErr = extractStripeDeclineDetails(err) || {};
  const meta = parsePaymentMetadata(paymentRecord?.metadata);
  const fromMeta = meta.stripe_decline && typeof meta.stripe_decline === 'object' ? meta.stripe_decline : {};
  return {
    declineCode: firstNormCode([fromErr.decline_code, fromMeta.decline_code, err?.decline_code]),
    topCode: firstNormCode([fromErr.code, fromMeta.code, err?.code]),
    adviceCode: firstNormCode([fromErr.advice_code, fromMeta.advice_code, err?.advice_code, err?.raw?.advice_code]),
    networkAdviceCode: firstNormCode([
      fromErr.network_advice_code, fromMeta.network_advice_code, err?.network_advice_code, err?.raw?.network_advice_code,
    ]),
  };
}

function classifyMonthlyAutopayCardDecline(err, paymentRecord = null) {
  const { declineCode, topCode, adviceCode, networkAdviceCode } = collectDeclineSignals(err, paymentRecord);
  if (declineCode === 'authentication_required' || topCode === 'authentication_required') return { hardDecline: false, code: null };
  if (declineCode && HARD_DECLINE_CODES.has(declineCode)) return { hardDecline: true, code: declineCode };
  if (topCode && HARD_DECLINE_CODES.has(topCode)) return { hardDecline: true, code: topCode };
  if (adviceCode && HARD_DECLINE_ADVICE_CODES.has(adviceCode)) return { hardDecline: true, code: `advice:${adviceCode}` };
  if (networkAdviceCode && HARD_DECLINE_NETWORK_ADVICE_CODES.has(networkAdviceCode)) {
    return { hardDecline: true, code: `network_advice:${networkAdviceCode}` };
  }
  return { hardDecline: false, code: null };
}

function extractAchFailureCodes(paymentIntent) {
  const lastErr = paymentIntent?.last_payment_error || {};
  const latestCharge = paymentIntent?.latest_charge && typeof paymentIntent.latest_charge === 'object'
    ? paymentIntent.latest_charge : paymentIntent?.charges?.data?.[0];
  return { failureCode: firstNormCode([lastErr.code, latestCharge?.failure_code]), declineCode: normCode(lastErr.decline_code) };
}

function extractAchFailureCodesFromError(err, paymentRecord = null) {
  const fromErr = extractStripeDeclineDetails(err) || {};
  const meta = parsePaymentMetadata(paymentRecord?.metadata);
  const fromMeta = meta.stripe_decline && typeof meta.stripe_decline === 'object' ? meta.stripe_decline : {};
  const fromPi = err?.payment_intent ? extractAchFailureCodes(err.payment_intent) : {};
  return {
    failureCode: firstNormCode([fromPi.failureCode, fromErr.code, fromMeta.code, err?.code, err?.raw?.code]),
    declineCode: firstNormCode([fromPi.declineCode, fromErr.decline_code, fromMeta.decline_code, err?.decline_code, err?.raw?.decline_code]),
  };
}

function classifyAchRetryPolicy({ failureCode = null, declineCode = null, priorAttempts = 0 } = {}) {
  const attempts = Number(priorAttempts) || 0;
  const code = normCode(failureCode) || normCode(declineCode);
  if (attempts >= MAX_ACH_RETRY_RUNGS) return { allowRetry: false, reason: 'ach_retry_cap_reached', code: code || 'unknown' };
  if (!code || !ACH_RETRYABLE_CODES.has(code)) return { allowRetry: false, reason: 'ach_permanent_return', code: code || 'unknown' };
  return { allowRetry: true, reason: 'ach_insufficient_funds', code, maxRetries: MAX_ACH_RETRY_RUNGS };
}

function computeHardDeclineGraceDate(anchorDate = new Date(), graceDays = HARD_DECLINE_GRACE_DAYS) {
  const base = anchorDate instanceof Date ? anchorDate : new Date(anchorDate);
  const anchorMs = Number.isFinite(base.getTime()) ? base.getTime() : Date.now();
  return new Date(anchorMs + (graceDays * 24 * 60 * 60 * 1000) - (60 * 60 * 1000));
}

function buildBlockedEntry({ kind, code, pmId, stripePmId = null, pmExp = null, capExhausted = false }) {
  return {
    kind, code: code || 'unknown', pm_id: pmId ? String(pmId) : null,
    stripe_pm_id: stripePmId ? String(stripePmId) : null, pm_exp: pmExp || null,
    ...(capExhausted ? { cap_exhausted: true } : {}),
  };
}

function mergeBlockedMethods(existingMeta, entry) {
  const prev = Array.isArray(existingMeta?.blocked_methods) ? existingMeta.blocked_methods : [];
  const exists = prev.some((b) => b.kind === entry.kind && b.pm_id === entry.pm_id
    && b.stripe_pm_id === entry.stripe_pm_id && b.pm_exp === entry.pm_exp);
  return exists ? prev : [...prev, entry];
}

function buildNoRetryMetadataPatch({ kind, code, pmId, stripePmId = null, pmExp = null, graceUntil, capExhausted = false, existingMeta = null }) {
  const isoGrace = graceUntil instanceof Date ? graceUntil.toISOString() : String(graceUntil);
  const entry = buildBlockedEntry({ kind, code, pmId, stripePmId, pmExp, capExhausted });
  return {
    hard_decline_no_retry: kind !== 'ach',
    ach_no_retry: kind === 'ach',
    ...(capExhausted ? { ach_cap_exhausted: true } : {}),
    hard_decline_code: entry.code,
    hard_decline_pm_id: entry.pm_id,
    hard_decline_stripe_pm_id: entry.stripe_pm_id,
    hard_decline_pm_exp: entry.pm_exp,
    hard_decline_grace_until: isoGrace,
    blocked_methods: mergeBlockedMethods(existingMeta, entry),
  };
}

const storedIdChanged = (a, b) => Boolean(a && b != null && String(b) !== String(a));

function storedFields(meta) {
  if (!meta) return { id: null, stripeId: null, exp: null, isAch: false };
  return {
    id: meta.hard_decline_pm_id || meta.pm_id || null,
    stripeId: meta.hard_decline_stripe_pm_id || meta.stripe_pm_id || null,
    exp: meta.hard_decline_pm_exp || meta.pm_exp || null,
    isAch: Boolean(meta.ach_no_retry || meta.kind === 'ach'),
  };
}

function isSameDeadPaymentMethod(meta, currentPm, customerFallbackPmId = null) {
  const s = storedFields(meta);
  if (!currentPm) return !storedIdChanged(s.id, customerFallbackPmId);
  if (s.isAch && !isBankMethodType(currentPm.method_type)) return false;
  return ![[s.id, currentPm.id], [s.stripeId, currentPm.stripe_payment_method_id], [s.exp, normalizeExpiryKey(currentPm)]]
    .some(([stored, current]) => storedIdChanged(stored, current));
}

function deriveLegacyBankBlock(sd, meta, pmId) {
  if (!sd) {
    if (meta?.ach_retry_count != null || meta?.deferred_reason === 'collection_hold') return null;
    return buildBlockedEntry({ kind: 'ach', code: 'unknown', pmId });
  }
  const ach = classifyAchRetryPolicy({ failureCode: sd.code, declineCode: sd.decline_code, priorAttempts: 0 });
  return ach.allowRetry ? null : buildBlockedEntry({ kind: 'ach', code: ach.code, pmId });
}

function deriveLegacyBlockedEntry(payment, meta, resolvedOriginMethodType = null) {
  const sd = meta?.stripe_decline && typeof meta.stripe_decline === 'object' ? meta.stripe_decline : null;
  const pmId = payment?.payment_method_id || null;
  const pmType = [sd?.payment_method_type, payment?.payment_method_type, resolvedOriginMethodType].find(Boolean) || null;
  if (isBankMethodType(pmType)) return deriveLegacyBankBlock(sd, meta, pmId);
  if (!sd) return null;
  const card = classifyMonthlyAutopayCardDecline({}, { metadata: meta });
  return card.hardDecline ? buildBlockedEntry({ kind: 'card', code: card.code, pmId }) : null;
}

function collectBlockedEntries(payment, meta, resolvedOriginMethodType = null) {
  const entries = [];
  if (Array.isArray(meta?.blocked_methods)) entries.push(...meta.blocked_methods);
  if (entries.length === 0 && (meta?.hard_decline_no_retry || meta?.ach_no_retry)) {
    entries.push(buildBlockedEntry({
      kind: meta.ach_no_retry ? 'ach' : 'card', code: meta.hard_decline_code,
      pmId: meta.hard_decline_pm_id, stripePmId: meta.hard_decline_stripe_pm_id,
      pmExp: meta.hard_decline_pm_exp, capExhausted: Boolean(meta.ach_cap_exhausted),
    }));
  }
  if (entries.length === 0) {
    const legacy = deriveLegacyBlockedEntry(payment, meta, resolvedOriginMethodType);
    if (legacy) entries.push({ ...legacy, from_legacy: true });
  }
  return entries;
}

function findMatchingBlockedMethod(payment, meta, currentPm, customerFallbackPmId = null, resolvedOriginMethodType = null) {
  return collectBlockedEntries(payment, meta, resolvedOriginMethodType)
    .find((entry) => isSameDeadPaymentMethod(entry, currentPm, customerFallbackPmId)) || null;
}

function countPriorAchRetries(payment, meta, resolvedOriginMethodType = null) {
  if (meta?.ach_retry_count != null && Number.isFinite(Number(meta.ach_retry_count))) return Number(meta.ach_retry_count);
  const pmType = payment?.payment_method_type || meta?.stripe_decline?.payment_method_type || resolvedOriginMethodType || null;
  return isBankMethodType(pmType) ? Number(payment?.retry_count || 0) : 0;
}

const maxRetryRungsForMethod = (methodType) => (isBankMethodType(methodType) ? MAX_ACH_RETRY_RUNGS : MAX_CARD_RETRY_RUNGS);

module.exports = {
  HARD_DECLINE_CODES, MAX_CARD_RETRY_RUNGS, MAX_ACH_RETRY_RUNGS, HARD_DECLINE_GRACE_DAYS, ACH_RETRYABLE_CODES,
  isParkedNoRetryMetadata, normalizeExpiryKey, classifyMonthlyAutopayCardDecline, extractAchFailureCodes,
  extractAchFailureCodesFromError, classifyAchRetryPolicy, computeHardDeclineGraceDate, buildNoRetryMetadataPatch,
  isSameDeadPaymentMethod, collectBlockedEntries, findMatchingBlockedMethod, countPriorAchRetries, maxRetryRungsForMethod,
};
