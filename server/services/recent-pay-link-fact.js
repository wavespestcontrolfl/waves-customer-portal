'use strict';
// Canonical, fail-closed recent pay-link detector for SMS drafts (owner ruling
// 2026-12-15, Fable 5.2 advised). Prevents false "a teammate will text your pay
// link" replies and unnecessary send_payment_link hold cards ONLY when EVERY
// customer-owed open invoice already had a live, non-expired invoice short link
// delivered via SMS to the exact phone number texting now within 7 days.

const { invoiceAmountDue, OWN_COLLECTIBLE_INVOICE_STATUSES } = require('./invoice-helpers');
const { isLegacyShortCode } = require('./short-url');
const { shortlinkLegacyExpireLive } = require('../config/feature-gates');

const RECENT_PAY_LINK_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const DELIVERED_SMS_STATUSES = Object.freeze(new Set(['delivered', 'read']));
const OWN_COLLECTIBLE_STATUS_SET = Object.freeze(new Set(OWN_COLLECTIBLE_INVOICE_STATUSES));
const SHORT_LINK_CODE_RE = /(?:https?:\/\/)?portal\.wavespestcontrol\.com\/l\/([a-z0-9-]{3,80})\b/gi;
const MAX_SHORT_CODES_LOOKUP = 20;

function normalizePhoneLast10(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length < 10) return null;
  return digits.slice(-10);
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function targetUrlMatchesInvoiceToken(targetUrl, token) {
  if (!targetUrl || !token) return false;
  const re = new RegExp(`(?:^|/)pay/${escapeRegExp(token)}(?:[?#]|$)`);
  return re.test(String(targetUrl));
}

function billingEligibleForRecentPayLink(context) {
  const billing = context?.billing;
  if (!context?.customer?.id || !billing || billing.unavailable) return null;
  if (billing.hasProcessingPayment || billing.hasUncountedPartialDue || billing.hasUnmodeledInvoice || billing.openInvoicesTruncated) {
    return null;
  }
  const openInvoices = Array.isArray(billing.openInvoices)
    ? billing.openInvoices.filter((inv) => inv && inv.id && Number(inv.amountDue) > 0)
    : [];
  if (!openInvoices.length) return null;
  const openSum = openInvoices.reduce((sum, inv) => sum + Number(inv.amountDue || 0), 0);
  const outstanding = Number(billing.outstandingBalance);
  if (!Number.isFinite(outstanding) || Math.abs(openSum - outstanding) > 0.01) return null;
  return openInvoices;
}

function extractDeliveredRecentShortCodes({ smsHistory, targetLast10, nowMs }) {
  const seen = new Set();
  for (const m of Array.isArray(smsHistory) ? smsHistory : []) {
    if (!m || m.direction !== 'outbound') continue;
    if (!DELIVERED_SMS_STATUSES.has(String(m.status || '').toLowerCase())) continue;
    if (normalizePhoneLast10(m.toPhone) !== targetLast10) continue;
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
    if (!live || !shortRows?.length) return false;
    if (live.payer_id != null || live.payer_statement_id != null || !live.token) return false;
    if (!OWN_COLLECTIBLE_STATUS_SET.has(String(live.status || '').toLowerCase())) return false;
    if (Math.abs(invoiceAmountDue(live) - Number(inv.amountDue)) > 0.005) return false;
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

async function verifyDeliveredShortCodesInDb({ database, customerId, codes, openInvoices, nowMs }) {
  const shortRows = await database('short_codes')
    .whereIn('code', codes)
    .where({ kind: 'invoice', entity_type: 'invoices', customer_id: customerId })
    .where((qb) => qb.whereNull('expires_at').orWhere('expires_at', '>', new Date(nowMs)))
    .select('code', 'entity_id', 'target_url', 'expires_at');
  if (!shortRows?.length) return false;

  const codesByInvoiceId = groupShortCodesByInvoice(shortRows);
  if (!openInvoices.every((inv) => codesByInvoiceId.has(String(inv.id)))) return false;

  const liveRows = await database('invoices')
    .whereIn('id', openInvoices.map((inv) => inv.id))
    .where({ customer_id: customerId })
    .select('id', 'status', 'total', 'credit_applied', 'amount_paid', 'payer_id', 'payer_statement_id', 'token');
  return liveInvoicesCoverAllOpen(openInvoices, liveRows, codesByInvoiceId);
}

/**
 * Verify against Postgres (`short_codes` + `invoices`) that live, non-expired
 * invoice pay link(s) covering EVERY open invoice for this customer were
 * already delivered via SMS to the exact phone number texting now within 7 days.
 * Fails closed (`{ covered: false }`) on any ambiguity, mismatch, pending payment,
 * third-party payer, household-contact phone mismatch, or read fault.
 */
async function resolveRecentPayLinkFact({ context, inboundPhone, now = null, db = null } = {}) {
  const openInvoices = billingEligibleForRecentPayLink(context);
  const senderLast10 = normalizePhoneLast10(inboundPhone);
  const customerLast10 = normalizePhoneLast10(context?.customer?.phone);
  if (!openInvoices || !senderLast10 || senderLast10 !== customerLast10) return { covered: false };

  const nowMs = now instanceof Date && !Number.isNaN(now.getTime()) ? now.getTime() : Date.now();
  const expireLegacy = shortlinkLegacyExpireLive();
  const codes = extractDeliveredRecentShortCodes({
    smsHistory: context.smsHistory,
    targetLast10: senderLast10,
    nowMs,
  }).filter((code) => !(expireLegacy && isLegacyShortCode(code)));
  if (!codes.length) return { covered: false };

  try {
    const covered = await verifyDeliveredShortCodesInDb({
      database: db || require('../models/db'),
      customerId: context.customer.id,
      codes,
      openInvoices,
      nowMs,
    });
    return covered ? { covered: true, invoiceCount: openInvoices.length } : { covered: false };
  } catch {
    return { covered: false };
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
    normalizePhoneLast10,
    targetUrlMatchesInvoiceToken,
    extractDeliveredRecentShortCodes,
    billingEligibleForRecentPayLink,
  },
};
