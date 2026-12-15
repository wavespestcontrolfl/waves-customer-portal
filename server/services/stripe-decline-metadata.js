'use strict';

/**
 * Structured Stripe payment-decline metadata extractor.
 *
 * Captures the processor fields that explain WHY a saved-card or off-session
 * payment failed (decline_code, network_decline_code, network_advice_code,
 * wallet_type, physical card brand/last4/funding, payment method creation time,
 * and PI/charge references) inside `payments.metadata.stripe_decline` JSONB
 * without touching `payments.stripe_payment_intent_id` on unlinked failed
 * attempt rows (preserving the webhook PI-matching invariant in stripe.js).
 *
 * Security / privacy boundary:
 * - Returns ONLY whitelisted primitive diagnostic fields.
 * - NEVER stores wallet `dynamic_last4` (device token), raw PAN, billing
 *   email/name/address, or raw Stripe charge/payment_method objects.
 */

function asObj(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function cleanStr(value, maxLen = 120) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : null;
}

function firstStr(values, maxLen = 120) {
  for (const value of values) {
    const cleaned = cleanStr(value, maxLen);
    if (cleaned) return cleaned;
  }
  return null;
}

function cleanLast4(value) {
  const s = cleanStr(value, 16);
  if (!s) return null;
  const digits = s.replace(/\D/g, '');
  return digits.length === 4 ? digits : null;
}

function toIsoTimestamp(value) {
  if (value == null) return null;
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value > 1e12 ? value : value * 1000;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const d = value instanceof Date ? value : new Date(String(value).trim());
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function resolvePaymentIntent(source) {
  if (typeof source.id === 'string' && source.id.startsWith('pi_')) return source;
  return asObj(source.payment_intent) || asObj(asObj(source.raw)?.payment_intent);
}

function resolvePaymentMethod(source, lastErr, pi) {
  const raw = asObj(source.raw);
  const candidates = [lastErr.payment_method, source.payment_method, raw && raw.payment_method, pi && pi.payment_method];
  for (const pm of candidates) {
    const obj = asObj(pm);
    if (obj) return obj;
  }
  return null;
}

function extractIdentifiers(source, lastErr, pi) {
  const raw = asObj(source.raw) || {};
  const chargeObj = asObj(pi && pi.latest_charge) || asObj(source.charge);
  const paymentIntentId = firstStr([pi && pi.id, source.payment_intent, raw.payment_intent], 80);
  const chargeId = firstStr([
    chargeObj && chargeObj.id,
    pi && pi.latest_charge,
    lastErr.charge,
    source.charge,
    raw.charge,
  ], 80);
  const outcome = asObj(chargeObj && chargeObj.outcome) || {};
  return { paymentIntentId, chargeId, outcome };
}

function extractCodes(source, lastErr, outcome) {
  const raw = asObj(source.raw) || {};
  return {
    code: firstStr([lastErr.code, source.code, raw.code], 80),
    decline_code: firstStr([lastErr.decline_code, source.decline_code, raw.decline_code, outcome.reason], 80),
    network_decline_code: firstStr([
      lastErr.network_decline_code,
      source.network_decline_code,
      raw.network_decline_code,
      outcome.network_decline_code,
    ], 40),
    advice_code: firstStr([
      lastErr.advice_code,
      source.advice_code,
      raw.advice_code,
      outcome.advice_code,
    ], 40),
    network_advice_code: firstStr([
      lastErr.network_advice_code,
      source.network_advice_code,
      raw.network_advice_code,
      outcome.network_advice_code,
    ], 40),
  };
}

function isCardMethod(pmType) {
  return typeof pmType === 'string' && pmType.trim().toLowerCase() === 'card';
}

function extractCardSummary(pm, cardRow) {
  const row = asObj(cardRow) || {};
  const pmType = firstStr([pm && pm.type, row.method_type], 40);
  const pmCreatedAt = toIsoTimestamp(pm && pm.created) || toIsoTimestamp(row.created_at);
  if (!isCardMethod(pmType)) {
    return {
      payment_method_type: pmType,
      card_brand: null,
      card_last4: null,
      card_funding: null,
      wallet_type: null,
      pm_created_at: pmCreatedAt,
    };
  }
  const card = asObj(pm && pm.card) || {};
  const wallet = asObj(card.wallet) || {};
  const walletType = cleanStr(wallet.type, 40);
  // Physical funding card last4 ONLY — never wallet.dynamic_last4 (device token).
  return {
    payment_method_type: pmType,
    card_brand: firstStr([card.brand, row.card_brand], 40),
    card_last4: cleanLast4(card.last4) || cleanLast4(row.last_four),
    card_funding: firstStr([card.funding, row.card_funding], 20),
    wallet_type: walletType ? walletType.toLowerCase() : null,
    pm_created_at: pmCreatedAt,
  };
}

function extractStripeDeclineDetails(source, cardRow = null, { now = new Date() } = {}) {
  const src = asObj(source);
  if (!src) return null;
  const pi = resolvePaymentIntent(src);
  const lastErr = asObj(pi && pi.last_payment_error) || asObj(src.last_payment_error) || asObj(src.raw) || src;
  const { paymentIntentId, chargeId, outcome } = extractIdentifiers(src, lastErr, pi);
  const codes = extractCodes(src, lastErr, outcome);

  const hasSignal = Boolean(codes.code || codes.decline_code || codes.network_decline_code || paymentIntentId || chargeId);
  if (!hasSignal) return null;

  const pm = resolvePaymentMethod(src, lastErr, pi);
  return {
    payment_intent_id: paymentIntentId,
    charge_id: chargeId,
    ...codes,
    ...extractCardSummary(pm, cardRow),
    captured_at: toIsoTimestamp(now) || new Date().toISOString(),
  };
}

function parsePaymentMetadata(raw) {
  const obj = asObj(raw);
  if (obj) return { ...obj };
  if (typeof raw === 'string') {
    try {
      const parsed = asObj(JSON.parse(raw));
      return parsed ? { ...parsed } : {};
    } catch {
      return {};
    }
  }
  return {};
}

function withStripeDeclineMetadata(existingMeta, stripeDecline) {
  const base = parsePaymentMetadata(existingMeta);
  if (!asObj(stripeDecline)) return base;
  return { ...base, stripe_decline: stripeDecline };
}

function attachStripeDeclineMetadata(baseMeta, source, cardRow = null) {
  return withStripeDeclineMetadata(baseMeta, extractStripeDeclineDetails(source, cardRow));
}

function buildPaymentFailedUpdate(db, paymentIntent, failureMessage, failureCode) {
  const patch = {
    status: 'failed',
    failure_reason: `${failureMessage}${failureCode ? ` (${failureCode})` : ''}`,
  };
  const stripeDecline = extractStripeDeclineDetails(paymentIntent);
  if (stripeDecline) {
    // Non-destructive merge ONLY for the same charge (or matching PI when neither
    // attempt has a charge_id yet). When a reusable PaymentIntent retries on a new
    // charge, replace stripe_decline wholesale so prior wallet/network codes never bleed.
    const serialized = JSON.stringify(stripeDecline);
    const sameChargeSql = [
      "jsonb_typeof(metadata->'stripe_decline') = 'object'",
      "AND ((?::text IS NOT NULL AND metadata->'stripe_decline'->>'charge_id' = ?::text)",
      "  OR (?::text IS NULL AND metadata->'stripe_decline'->>'charge_id' IS NULL",
      "    AND ?::text IS NOT NULL AND metadata->'stripe_decline'->>'payment_intent_id' = ?::text",
      "    AND (metadata->'stripe_decline'->>'card_last4' IS NULL OR ?::text IS NULL OR metadata->'stripe_decline'->>'card_last4' = ?::text)))",
    ].join(' ');
    patch.metadata = db.raw(
      `jsonb_set(COALESCE(metadata, '{}'::jsonb), '{stripe_decline}', CASE WHEN ${sameChargeSql} THEN (metadata->'stripe_decline') || jsonb_strip_nulls(?::jsonb) ELSE ?::jsonb END, true)`,
      [
        stripeDecline.charge_id,
        stripeDecline.charge_id,
        stripeDecline.charge_id,
        stripeDecline.payment_intent_id,
        stripeDecline.payment_intent_id,
        stripeDecline.card_last4,
        stripeDecline.card_last4,
        serialized,
        serialized,
      ],
    );
  }
  return patch;
}

module.exports = {
  extractStripeDeclineDetails,
  parsePaymentMetadata,
  withStripeDeclineMetadata,
  attachStripeDeclineMetadata,
  buildPaymentFailedUpdate,
};
