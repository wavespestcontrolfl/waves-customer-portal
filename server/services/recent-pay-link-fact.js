'use strict';
// Canonical, fail-closed recent pay-link detector for SMS drafts (owner ruling
// 2026-12-15, Fable 5.2 advised). Prevents false "a teammate will text your pay
// link" replies and unnecessary send_payment_link hold cards ONLY when EVERY
// customer-owed open invoice already had a live, non-expired invoice short link
// delivered via SMS on the exact same Waves SMS thread (matching both customer
// phone and Waves line via phoneIdentityKey) within 7 days.

const { invoiceAmountDue, hasCollectibleAmountDue } = require('./invoice-helpers');
const { isLegacyShortCode } = require('./short-url');
const { shortlinkLegacyExpireLive } = require('../config/feature-gates');
const { phoneIdentityKey } = require('../utils/phone');

const RECENT_PAY_LINK_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const DELIVERED_SMS_STATUSES = Object.freeze(new Set(['delivered', 'read']));
const IN_FLIGHT_PI_STATUSES = Object.freeze(new Set(['processing', 'succeeded', 'requires_capture']));
const SHORT_LINK_CODE_RE = /(?:https?:\/\/)?portal\.wavespestcontrol\.com\/l\/([a-z0-9-]{3,80})\b/gi;
const MAX_SHORT_CODES_LOOKUP = 20;

function toCents(amount) {
  const num = Number(amount);
  return Number.isFinite(num) ? Math.round(num * 100) : null;
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function targetUrlMatchesInvoiceToken(targetUrl, token) {
  if (!targetUrl || !token) return false;
  const re = new RegExp(`(?:^|/)pay/${escapeRegExp(token)}(?:[?#]|$)`);
  return re.test(String(targetUrl));
}

function sumInvoiceCents(openInvoices) {
  let total = 0;
  for (const inv of openInvoices) {
    const cents = toCents(inv.amountDue);
    if (cents == null) return null;
    total += cents;
  }
  return total;
}

function billingFlagsDisqualify(billing) {
  return billing.unavailable
    || billing.hasActivePaymentPlan !== false
    || billing.hasProcessingPayment
    || billing.hasUncountedPartialDue
    || billing.hasUnmodeledInvoice
    || billing.openInvoicesTruncated;
}

function billingEligibleForRecentPayLink(context) {
  const billing = context?.billing;
  if (!context?.customer?.id || !billing || billingFlagsDisqualify(billing)) return null;
  const openInvoices = (Array.isArray(billing.openInvoices) ? billing.openInvoices : [])
    .filter((inv) => inv && inv.id && Number(inv.amountDue) > 0);
  if (!openInvoices.length) return null;
  const openSumCents = sumInvoiceCents(openInvoices);
  const outstandingCents = toCents(billing.outstandingBalance);
  if (openSumCents == null || outstandingCents == null || openSumCents !== outstandingCents) return null;
  return openInvoices;
}

function resolveLineFromHistory(smsHistory, senderKey, nowMs) {
  const lines = new Set();
  for (const m of Array.isArray(smsHistory) ? smsHistory : []) {
    if (!m || m.direction !== 'inbound') continue;
    if (phoneIdentityKey(m.fromPhone) !== senderKey) continue;
    const msgMs = new Date(m.date).getTime();
    if (!Number.isFinite(msgMs) || msgMs > nowMs || (nowMs - msgMs) > RECENT_PAY_LINK_WINDOW_MS) continue;
    const toKey = phoneIdentityKey(m.toPhone);
    if (!toKey) return null;
    lines.add(toKey);
  }
  return lines.size === 1 ? [...lines][0] : null;
}

async function resolveInboundWavesLine({ inboundToPhone, smsLogId, smsHistory, senderKey, nowMs, database }) {
  const explicitKey = phoneIdentityKey(inboundToPhone);
  if (explicitKey) return explicitKey;
  if (smsLogId != null) {
    const row = await database('sms_log').where({ id: smsLogId }).first('from_phone', 'to_phone');
    if (!row || phoneIdentityKey(row.from_phone) !== senderKey) return null;
    return phoneIdentityKey(row.to_phone);
  }
  return resolveLineFromHistory(smsHistory, senderKey, nowMs);
}

function extractDeliveredRecentShortCodes({ smsHistory, senderKey, wavesLineKey, nowMs }) {
  const seen = new Set();
  for (const m of Array.isArray(smsHistory) ? smsHistory : []) {
    if (!m || m.direction !== 'outbound') continue;
    if (!DELIVERED_SMS_STATUSES.has(String(m.status || '').toLowerCase())) continue;
    if (phoneIdentityKey(m.toPhone) !== senderKey) continue;
    if (phoneIdentityKey(m.fromPhone) !== wavesLineKey) continue;
    const sentMs = new Date(m.date).getTime();
    if (!Number.isFinite(sentMs) || sentMs > nowMs || (nowMs - sentMs) > RECENT_PAY_LINK_WINDOW_MS) continue;
    const body = String(m.body || '');
    SHORT_LINK_CODE_RE.lastIndex = 0;
    let match;
    while ((match = SHORT_LINK_CODE_RE.exec(body)) !== null) {
      seen.add(match[1].toLowerCase());
      if (seen.size >= MAX_SHORT_CODES_LOOKUP) return [...seen];
    }
  }
  return [...seen];
}

function liveInvoicesCoverAllOpen(openInvoices, liveRows, codesByInvoiceId) {
  const liveById = new Map((liveRows || []).map((row) => [String(row.id), row]));
  for (const inv of openInvoices) {
    const idKey = String(inv.id);
    const live = liveById.get(idKey);
    const shortRows = codesByInvoiceId.get(idKey);
    if (!live || !shortRows?.length || !live.token) return false;
    if (!hasCollectibleAmountDue(live)) return false;
    if (toCents(invoiceAmountDue(live)) !== toCents(inv.amountDue)) return false;
    if (!shortRows.some((sc) => targetUrlMatchesInvoiceToken(sc.target_url, live.token))) return false;
  }
  return true;
}

function groupShortCodesByInvoice(shortRows) {
  const map = new Map();
  for (const row of shortRows || []) {
    if (!row?.entity_id) continue;
    const key = String(row.entity_id);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(row);
  }
  return map;
}

function paymentIntentIsInFlight(pi) {
  if (!pi) return true;
  if (IN_FLIGHT_PI_STATUSES.has(pi.status)) return true;
  return pi.status === 'requires_action' && pi.next_action?.type === 'verify_with_microdeposits';
}

async function checkOpenInvoicePaymentIntents(liveRows, stripeService) {
  const withPi = (liveRows || []).filter((row) => row?.stripe_payment_intent_id);
  if (!withPi.length) return { inFlight: false, unavailable: false };
  const stripe = stripeService || require('./stripe');
  for (const inv of withPi) {
    const pi = await stripe.retrievePaymentIntent(inv.stripe_payment_intent_id);
    if (!pi) return { inFlight: true, unavailable: true };
    if (paymentIntentIsInFlight(pi)) return { inFlight: true, unavailable: false };
  }
  return { inFlight: false, unavailable: false };
}

async function verifyDeliveredShortCodesInDb({ database, stripeService, customerId, codes, openInvoices, nowMs }) {
  const shortRows = await database('short_codes')
    .whereIn('code', codes)
    .where({ kind: 'invoice', entity_type: 'invoices', customer_id: customerId })
    .where((qb) => qb.whereNull('expires_at').orWhere('expires_at', '>', new Date(nowMs)))
    .select('code', 'entity_id', 'target_url', 'expires_at');
  if (!shortRows?.length) return { covered: false };

  const codesByInvoiceId = groupShortCodesByInvoice(shortRows);
  if (!openInvoices.every((inv) => codesByInvoiceId.has(String(inv.id)))) return { covered: false };

  const liveRows = await database('invoices')
    .whereIn('id', openInvoices.map((inv) => inv.id))
    .where({ customer_id: customerId })
    .select('id', 'status', 'total', 'credit_applied', 'amount_paid', 'payer_id', 'payer_statement_id', 'scheduled_send_error', 'token', 'stripe_payment_intent_id');
  if (!liveInvoicesCoverAllOpen(openInvoices, liveRows, codesByInvoiceId)) return { covered: false };
  const piState = await checkOpenInvoicePaymentIntents(liveRows, stripeService);
  if (piState.unavailable) return { covered: false, unavailable: true };
  return piState.inFlight ? { covered: false } : { covered: true, invoiceCount: openInvoices.length };
}

/**
 * Verify against Postgres (`short_codes` + `invoices`) and Stripe (when an open
 * invoice holds a PaymentIntent) that live, non-expired invoice pay link(s)
 * covering EVERY open invoice for this customer were already delivered via SMS
 * on this exact SMS thread (matching both customer phone and Waves line via
 * phoneIdentityKey) within 7 days. Fails closed (`{ covered: false }`) on any
 * ambiguity, active payment plan, pending payment / ACH micro-deposit check,
 * third-party payer, phone/line mismatch, exact-cent balance mismatch, or fault.
 */
function resolveNowMs(now) {
  return now instanceof Date && !Number.isNaN(now.getTime()) ? now.getTime() : Date.now();
}

async function resolveRecentPayLinkFact(opts = {}) {
  const { context, inboundPhone, inboundToPhone, smsLogId, now, db, stripeService } = opts;
  const openInvoices = billingEligibleForRecentPayLink(context);
  const senderKey = phoneIdentityKey(inboundPhone);
  if (!openInvoices || !senderKey || senderKey !== phoneIdentityKey(context?.customer?.phone)) return { covered: false };

  const nowMs = resolveNowMs(now);
  const database = db || require('../models/db');
  try {
    const wavesLineKey = await resolveInboundWavesLine({
      inboundToPhone, smsLogId, smsHistory: context.smsHistory, senderKey, nowMs, database,
    });
    if (!wavesLineKey) return { covered: false };

    const expireLegacy = shortlinkLegacyExpireLive();
    const codes = extractDeliveredRecentShortCodes({
      smsHistory: context.smsHistory, senderKey, wavesLineKey, nowMs,
    }).filter((code) => !(expireLegacy && isLegacyShortCode(code)));
    if (!codes.length) return { covered: false };

    return await verifyDeliveredShortCodesInDb({
      database, stripeService, customerId: context.customer.id, codes, openInvoices, nowMs,
    });
  } catch {
    return { covered: false, unavailable: true };
  }
}

/**
 * Render the URL-free BILLING fact line when every open invoice already has a
 * verified delivered pay link in the recent thread. Pure.
 */
function recentPayLinkFactLine(recentPayLink) {
  if (!recentPayLink || recentPayLink.covered !== true) return null;
  const count = Number(recentPayLink.invoiceCount) || 1;
  const phrase = count > 1
    ? 'live pay links covering every open invoice were already delivered to this number in this SMS thread within the last 7 days'
    : 'a live pay link for their open invoice was already delivered to this number in this SMS thread within the last 7 days';
  return `- Recent pay link: ${phrase} — point them to the pay link already in this text thread (or portal.wavespestcontrol.com); do NOT say a teammate will text their pay link and do NOT add {"type":"send_payment_link"} unless the customer asks to send or resend the link, says they cannot find it, or says the link itself will not open`;
}

module.exports = {
  RECENT_PAY_LINK_WINDOW_MS,
  DELIVERED_SMS_STATUSES,
  resolveRecentPayLinkFact,
  recentPayLinkFactLine,
  _test: {
    toCents,
    targetUrlMatchesInvoiceToken,
    extractDeliveredRecentShortCodes,
    billingEligibleForRecentPayLink,
  },
};
