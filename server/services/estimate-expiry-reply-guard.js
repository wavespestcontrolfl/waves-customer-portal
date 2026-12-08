'use strict';

// Pause estimate auto-expiry when the customer already replied by inbound SMS
// or strict-authenticated inbound email after the estimate was sent/delivered
// (owner ruling 2026-12-07 "ok do your picks").
//
// Safety invariants:
//   - Never pauses or extends binding-deadline offers (fixed-validity bids or
//     grouped fixed-bid siblings, self-serve plan_restart / plan_start /
//     service_report_cta quotes, $0-setup plan offers, one_tap_purchase drafts)
//     or estimates with a received acceptance deposit.
//   - One-time bounded explicit-expiry hold (+REPLY_GRACE_DAYS measured from
//     the original expires_at) stamped in estimate_data.replyExpiryHoldAt so
//     expires_at stays consistent with the public customer link.
//   - Never trusts emails.customer_id or bare CC lists: identity requires an
//     exact lowercased mailbox match on known customer/contact emails or an
//     authenticated reply on a gmail_thread_id carrying a Waves outbound email
//     addressed to an exact known customer mailbox.
//   - Paginates email candidates in 50-row pages so rejected rows never hide an
//     older valid reply.

const logger = require('./logger');
const { firstDeliveryEvidenceMs, SELF_SERVE_ESTIMATE_SOURCES } = require('./self-serve-estimates');
const { planOfferOf } = require('./plan-offer-estimate');
const { hasFixedBidValidity, FIXED_BID_VALIDITY_ABSENT_SQL } = require('./proposal-bid');
const { isInternalEmailRecipient } = require('../utils/internal-email-recipients');
const { personSentFilter, extractEmailAddresses } = require('./email/email-customer-link');

const EMAIL_PAGE_SIZE = 50;
const THREAD_SCAN_LIMIT = 50;
const REPLY_GRACE_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
const SLUG_RE = /^EST-\d{4}-\d+$/i;
const CONTACT_EMAIL_COLS = ['email', 'service_contact_email', 'service_contact2_email', 'service_contact3_email'];
const FIXED_SIBLING_STATUSES = ['draft', 'scheduled', 'sending', 'send_failed', 'sent', 'viewed', 'expired'];

function validMs(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const ms = new Date(raw).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function parseEstimateData(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(String(raw)) || {}; } catch { return {}; }
}

function replyAnchorDate(est) {
  const delivered = firstDeliveryEvidenceMs(est);
  const sent = validMs(est?.sent_at);
  const created = validMs(est?.created_at);
  const ms = delivered ?? sent ?? created;
  return ms !== null ? new Date(ms) : null;
}

function phoneForms(phone) {
  const stored = String(phone || '').trim();
  if (!stored) return [];
  const [full] = require('../utils/phone').phoneMatchDigits(stored);
  return [...new Set([stored, full ? `+${full}` : null].filter(Boolean))];
}

function subjectMentionsSlug(subject, slug) {
  if (!subject || !slug) return false;
  const escaped = String(slug).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^A-Za-z0-9-])${escaped}([^A-Za-z0-9-]|$)`, 'i').test(String(subject));
}

function isAuthenticatedInboundEmail(row) {
  if (!row || !row.from_address) return false;
  if (isInternalEmailRecipient(row.from_address)) return false;
  const { hasAlignedAuth } = require('./email/inbox-hygiene');
  const { domainFromAddress } = require('./email/spam-blocker');
  return hasAlignedAuth(row.authentication_results, domainFromAddress(row.from_address), { strict: true });
}

async function hasBindingOfferDeadline(conn, est) {
  const source = String(est?.source || '');
  if (SELF_SERVE_ESTIMATE_SOURCES.includes(source) || source === 'one_tap_purchase') return true;
  if (planOfferOf(est?.estimate_data)) return true;
  if (hasFixedBidValidity(est)) return true;
  if (!est?.estimate_group_id) return false;
  const sibling = await conn('estimates')
    .where({ estimate_group_id: est.estimate_group_id })
    .whereNot({ id: est.id })
    .whereNull('archived_at')
    .whereIn('status', FIXED_SIBLING_STATUSES)
    .whereRaw(`NOT (${FIXED_BID_VALIDITY_ABSENT_SQL})`)
    .first('id');
  return Boolean(sibling);
}

async function hasReceivedEstimateDeposit(conn, estimateId) {
  if (!estimateId) return false;
  const row = await conn('estimate_deposits')
    .where({ estimate_id: estimateId, status: 'received' })
    .first('id');
  return Boolean(row);
}

function replyExtensionDeadline(est) {
  const expMs = validMs(est?.expires_at);
  if (expMs === null) return null;
  return new Date(expMs + REPLY_GRACE_DAYS * DAY_MS);
}

function canExtendExplicitExpiry(est, now) {
  const data = parseEstimateData(est?.estimate_data);
  if (data.replyExpiryHoldAt) return false;
  const extended = replyExtensionDeadline(est);
  return extended !== null && extended.getTime() > now.getTime();
}

async function hasInboundSmsReply(conn, est, cutoff) {
  const phones = phoneForms(est.customer_phone);
  if (!est.customer_id && !phones.length) return false;
  const row = await conn('messages')
    .join('conversations', 'messages.conversation_id', 'conversations.id')
    .where('messages.direction', 'inbound')
    .where('messages.channel', 'sms')
    .where((q) => { q.whereNull('messages.message_type').orWhere('messages.message_type', 'not like', 'job\\_%'); })
    .where('messages.created_at', '>=', cutoff)
    .andWhere(function () {
      if (est.customer_id) this.where('conversations.customer_id', est.customer_id);
      for (const phone of phones) this.orWhere('conversations.contact_phone', phone);
    })
    .first('messages.id');
  return Boolean(row);
}

async function expectedEmails(conn, est) {
  const list = [est.customer_email];
  if (est.customer_id) {
    const cust = await conn('customers').where({ id: est.customer_id }).first(...CONTACT_EMAIL_COLS);
    for (const col of CONTACT_EMAIL_COLS) {
      if (cust?.[col]) list.push(cust[col]);
    }
  }
  return [...new Set(list.map((a) => String(a || '').trim().toLowerCase()).filter((a) => a && !isInternalEmailRecipient(a)))];
}

function rowRecipientsIncludeCustomer(row, addresses) {
  if (!addresses.length) return false;
  const recips = [...extractEmailAddresses(row.to_address), ...extractEmailAddresses(row.cc_address)]
    .map((a) => String(a || '').trim().toLowerCase());
  return recips.some((a) => addresses.includes(a));
}

async function threadHasVerifiedOutboundToCustomer(conn, threadId, addresses) {
  if (!threadId || !addresses.length) return false;
  const outboundRows = await conn('emails')
    .where('emails.gmail_thread_id', threadId)
    .whereRaw(`COALESCE((${personSentFilter('emails')}), false)`)
    .orderBy('emails.received_at', 'desc')
    .limit(THREAD_SCAN_LIMIT)
    .select('emails.to_address', 'emails.cc_address');
  return (outboundRows || []).some((out) => rowRecipientsIncludeCustomer(out, addresses));
}

async function qualifiesEmailReply(conn, row, addresses, slug) {
  if (!isAuthenticatedInboundEmail(row)) return false;
  const fromLower = String(row.from_address || '').trim().toLowerCase();
  if (addresses.includes(fromLower)) return true;
  if (!slug || !subjectMentionsSlug(row.subject, slug)) return false;
  return threadHasVerifiedOutboundToCustomer(conn, row.gmail_thread_id, addresses);
}

function buildEmailCandidatePage(conn, { cutoff, addresses, slug, cursor }) {
  const q = conn('emails')
    .where('emails.received_at', '>=', cutoff)
    .whereRaw(`NOT COALESCE((${personSentFilter('emails')}), false)`)
    .whereRaw("NOT COALESCE(jsonb_exists(emails.label_ids::jsonb, 'DRAFT'), false)")
    .andWhere(function () {
      if (addresses.length) this.whereRaw('LOWER(emails.from_address) = ANY(?)', [addresses]);
      if (slug) this.orWhere('emails.subject', 'ilike', `%${slug}%`);
    })
    .orderBy('emails.received_at', 'desc')
    .orderBy('emails.id', 'desc')
    .limit(EMAIL_PAGE_SIZE);
  if (cursor) {
    q.whereRaw('(emails.received_at, emails.id) < (?, ?)', [cursor.receivedAt, cursor.id]);
  }
  return q.select(
    'emails.id', 'emails.gmail_thread_id', 'emails.received_at',
    'emails.from_address', 'emails.subject', 'emails.authentication_results',
  );
}

async function hasInboundEmailReply(conn, est, cutoff) {
  const addresses = await expectedEmails(conn, est);
  const rawSlug = String(est.estimate_slug || '').trim();
  const slug = SLUG_RE.test(rawSlug) ? rawSlug : '';
  if (!addresses.length) return false;

  let cursor = null;
  for (;;) {
    const rows = (await buildEmailCandidatePage(conn, { cutoff, addresses, slug, cursor })) || [];
    for (const row of rows) {
      if (await qualifiesEmailReply(conn, row, addresses, slug)) return true;
    }
    if (rows.length < EMAIL_PAGE_SIZE) return false;
    const last = rows[rows.length - 1];
    if (!last?.id || !last?.received_at) return false;
    cursor = { receivedAt: last.received_at, id: last.id };
  }
}

async function estimateHasInboundReply(conn, est, { explicitExpiry = false, now = new Date() } = {}) {
  if (!['sent', 'viewed'].includes(String(est?.status || '').toLowerCase())) return false;
  if (await hasBindingOfferDeadline(conn, est)) return false;
  if (explicitExpiry && !canExtendExplicitExpiry(est, now)) return false;
  if (await hasReceivedEstimateDeposit(conn, est.id)) return false;
  const cutoff = replyAnchorDate(est);
  if (!cutoff) return false;
  if (await hasInboundSmsReply(conn, est, cutoff)) return true;
  return hasInboundEmailReply(conn, est, cutoff);
}

async function runIsolatedCheck(conn, fn) {
  if (typeof conn?.transaction === 'function') {
    return conn.transaction(async (sp) => fn(sp));
  }
  return fn(conn);
}

async function shouldPauseEstimateExpiry(conn, est, opts = {}) {
  if (!est?.id) return false;
  try {
    return await runIsolatedCheck(conn, (reader) => estimateHasInboundReply(reader, est, opts));
  } catch (err) {
    const code = (err && (err.code || err.name)) || 'error';
    logger.warn(`[estimate-expiration] reply check failed for ${est.id} (${code})`);
    return !opts.explicitExpiry;
  }
}

module.exports = {
  REPLY_GRACE_DAYS,
  DAY_MS,
  replyAnchorDate,
  replyExtensionDeadline,
  subjectMentionsSlug,
  canExtendExplicitExpiry,
  hasBindingOfferDeadline,
  estimateHasInboundReply,
  shouldPauseEstimateExpiry,
};
