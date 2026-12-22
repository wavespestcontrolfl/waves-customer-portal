'use strict';

// Pause estimate auto-expiry (1x +7d) when the customer already replied by SMS
// or strict-authenticated email after delivery (owner ruling 2026-12-07).
// Excludes binding-deadline offers (fixed bids/siblings, self-serve, plan offers,
// one_tap_purchase) and estimates with received acceptance deposits.

const logger = require('./logger');
const { endOfETDayAfterDays } = require('../utils/datetime-et');
const { firstDeliveryEvidenceMs, SELF_SERVE_ESTIMATE_SOURCES } = require('./self-serve-estimates');
const { planOfferOf } = require('./plan-offer-estimate');
const { hasFixedBidValidity, FIXED_BID_VALIDITY_ABSENT_SQL } = require('./proposal-bid');
const { isInternalEmailRecipient } = require('../utils/internal-email-recipients');
const { personSentFilter, extractEmailAddresses } = require('./email/email-customer-link');
const { isDeclineOrNoHoldReply } = require('./estimate-reply-decline');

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

function phoneMatchInfo(phone) {
  const stored = String(phone || '').trim();
  if (!stored) return { forms: [], nanpTen: null, intlDigits: null };
  const { phoneMatchDigits, nanpNationalDigits } = require('../utils/phone');
  const [full] = phoneMatchDigits(stored);
  const nanpTen = nanpNationalDigits(stored);
  const forms = [...new Set([stored, full ? `+${full}` : null].filter(Boolean))];
  return { forms, nanpTen, intlDigits: !nanpTen && full ? full : null };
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

function replyExtensionDeadline(est, now = new Date()) {
  const expMs = validMs(est?.expires_at);
  const base = expMs !== null ? new Date(expMs) : now;
  return endOfETDayAfterDays(base, REPLY_GRACE_DAYS);
}

function canExtendExplicitExpiry(est, now) {
  const data = parseEstimateData(est?.estimate_data);
  if (data.replyExpiryHoldAt) return false;
  const extended = replyExtensionDeadline(est, now);
  return extended !== null && extended.getTime() > now.getTime();
}

function applyCustomerSmsMatch(qb, customerId, phones) {
  const list = Array.isArray(phones) ? phones : [phones];
  const infos = list.map((p) => phoneMatchInfo(p));
  const forms = [...new Set(infos.flatMap((i) => i.forms))];
  const nanpTens = [...new Set(infos.map((i) => i.nanpTen).filter(Boolean))];
  const intlList = [...new Set(infos.map((i) => i.intlDigits).filter(Boolean))];
  if (!customerId && !forms.length) return false;
  qb.andWhere(function () {
    if (customerId) this.where('conversations.customer_id', customerId);
    for (const phone of forms) this.orWhere('conversations.contact_phone', phone);
    for (const nanpTen of nanpTens) {
      this.orWhereRaw(
        "(COALESCE(conversations.contact_phone, '') NOT LIKE '+%' OR conversations.contact_phone LIKE '+1%') "
          + "AND regexp_replace(COALESCE(conversations.contact_phone, ''), '[^0-9]', '', 'g') IN (?, ?)",
        [nanpTen, `1${nanpTen}`],
      );
    }
    for (const intlDigits of intlList) {
      this.orWhereRaw("regexp_replace(COALESCE(conversations.contact_phone, ''), '[^0-9]', '', 'g') = ?", [intlDigits]);
    }
  });
  return true;
}

const ESTIMATE_SUBJECT_RE = /\b(?:estimate|quote)\b/i;
const ANY_SLUG_RE = /\bEST-\d{4}-\d+\b/i;

async function customerHasOtherOpenEstimate(conn, est, emailAddresses = []) {
  if (!est?.id) return true;
  const { forms, nanpTen, intlDigits } = phoneMatchInfo(est.customer_phone);
  const addrs = [...new Set([est.customer_email, ...emailAddresses].map((a) => String(a || '').trim().toLowerCase()).filter(Boolean))];
  if (!est.customer_id && !forms.length && !addrs.length) return true;
  const q = conn('estimates');
  if (!q || typeof q.whereNot !== 'function' || typeof q.first !== 'function') return false;
  const other = await q.whereNot({ id: est.id }).whereNull('archived_at').whereIn('status', ['sent', 'viewed'])
    .andWhere(function () {
      if (est.customer_id) this.orWhere('customer_id', est.customer_id);
      if (addrs.length) this.orWhereRaw('LOWER(customer_email) = ANY(?)', [addrs]);
      for (const p of forms) this.orWhere('customer_phone', p);
      if (nanpTen) this.orWhereRaw("(COALESCE(customer_phone, '') NOT LIKE '+%' OR customer_phone LIKE '+1%') AND regexp_replace(COALESCE(customer_phone, ''), '[^0-9]', '', 'g') IN (?, ?)", [nanpTen, `1${nanpTen}`]);
      else if (intlDigits) this.orWhereRaw("regexp_replace(COALESCE(customer_phone, ''), '[^0-9]', '', 'g') = ?", [intlDigits]);
    }).first('id');
  return Boolean(other);
}

function smsCandidatePage(conn, est, cutoff, cursor) {
  const q = conn('messages').join('conversations', 'messages.conversation_id', 'conversations.id')
    .where('messages.direction', 'inbound').where('messages.channel', 'sms')
    .where((sub) => { sub.whereNull('messages.message_type').orWhere('messages.message_type', 'not like', 'job\\_%'); })
    .where('messages.created_at', '>=', cutoff);
  if (!applyCustomerSmsMatch(q, est.customer_id, est.customer_phone)) return null;
  if (cursor) q.whereRaw('(messages.created_at, messages.id) < (?, ?)', [cursor.createdAt, cursor.id]);
  return q.orderBy('messages.created_at', 'desc').orderBy('messages.id', 'desc');
}

async function fetchSmsPageRows(ordered) {
  if (typeof ordered.select === 'function') return ordered.limit(20).select('messages.id', 'messages.body', 'messages.created_at');
  const first = await ordered.first('messages.id', 'messages.body', 'messages.created_at');
  return first ? [first] : [];
}

function nextSmsCursor(ordered, rows) {
  if (typeof ordered.select !== 'function' || rows.length < 20) return null;
  const last = rows[rows.length - 1];
  return last?.id && last?.created_at ? { createdAt: last.created_at, id: last.id } : null;
}

async function latestInboundSmsReply(conn, est, cutoff) {
  let cursor = null;
  let otherOpen = null;
  for (;;) {
    const ordered = smsCandidatePage(conn, est, cutoff, cursor);
    if (!ordered) return null;
    const rows = await fetchSmsPageRows(ordered);
    if (!rows.length) return null;
    for (const row of rows) {
      if (!(row?.body && isDeclineOrNoHoldReply({ channel: 'sms', bodyText: row.body }))) return { at: validMs(row.created_at) ?? 0, active: true };
      if (otherOpen === null) otherOpen = await customerHasOtherOpenEstimate(conn, est);
      if (!otherOpen) return { at: validMs(row.created_at) ?? 0, active: false };
    }
    cursor = nextSmsCursor(ordered, rows);
    if (!cursor) return null;
  }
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
    'emails.body_text', 'emails.body_html', 'emails.snippet', 'emails.classification',
  );
}

function emailReplyResult(row) {
  const hasFullBody = Boolean(String(row.body_text || '').trim() || String(row.body_html || '').trim());
  if (!hasFullBody) return { at: validMs(row.received_at) ?? 0, active: true };
  const isNoHold = isDeclineOrNoHoldReply({
    channel: 'email', bodyText: row.body_text || '', bodyHtml: row.body_html || '',
    subject: row.subject || '', classifierCategory: row.classification || null,
  });
  return { at: validMs(row.received_at) ?? 0, active: !isNoHold };
}

function nextEmailCursor(rows) {
  if (rows.length < EMAIL_PAGE_SIZE) return null;
  const last = rows[rows.length - 1];
  return last?.id && last?.received_at ? { receivedAt: last.received_at, id: last.id } : null;
}

function isEstimateSubjectWithoutOtherSlug(subject) {
  const s = String(subject || '');
  return !ANY_SLUG_RE.test(s) && ESTIMATE_SUBJECT_RE.test(s);
}

async function latestInboundEmailReply(conn, est, cutoff) {
  const addresses = await expectedEmails(conn, est);
  const rawSlug = String(est.estimate_slug || '').trim();
  const slug = SLUG_RE.test(rawSlug) ? rawSlug : '';
  if (!addresses.length) return null;

  let cursor = null;
  let otherOpen = null;
  for (;;) {
    const rows = (await buildEmailCandidatePage(conn, { cutoff, addresses, slug, cursor })) || [];
    for (const row of rows) {
      if (!(await qualifiesEmailReply(conn, row, addresses, slug))) continue;
      const res = emailReplyResult(row);
      if (res.active || subjectMentionsSlug(row.subject, slug)) return res;
      if (!isEstimateSubjectWithoutOtherSlug(row.subject)) continue;
      if (otherOpen === null) otherOpen = await customerHasOtherOpenEstimate(conn, est, addresses);
      if (!otherOpen) return res;
    }
    cursor = nextEmailCursor(rows);
    if (!cursor) return null;
  }
}

function newestReplyActive(sms, email) {
  if (!sms && !email) return false;
  if (!email) return sms.active;
  if (!sms) return email.active;
  return email.at >= sms.at ? email.active : sms.active;
}

async function estimateHasInboundReply(conn, est, { now = new Date() } = {}) {
  if (!['sent', 'viewed'].includes(String(est?.status || '').toLowerCase())) return false;
  if (await hasBindingOfferDeadline(conn, est)) return false;
  if (!canExtendExplicitExpiry(est, now)) return false;
  if (await hasReceivedEstimateDeposit(conn, est.id)) return false;
  const cutoff = replyAnchorDate(est);
  if (!cutoff) return false;
  const [sms, email] = await Promise.all([
    latestInboundSmsReply(conn, est, cutoff),
    latestInboundEmailReply(conn, est, cutoff),
  ]);
  return newestReplyActive(sms, email);
}

async function runIsolatedCheck(conn, fn) {
  if (typeof conn?.transaction === 'function') {
    return conn.transaction(async (sp) => fn(sp));
  }
  return fn(conn);
}

async function evaluateReplyExpiryPause(conn, est, opts = {}) {
  if (!est?.id) return { pause: false, replied: false };
  try {
    const replied = await runIsolatedCheck(conn, (reader) => estimateHasInboundReply(reader, est, opts));
    return { pause: replied, replied };
  } catch (err) {
    const code = (err && (err.code || err.name)) || 'error';
    logger.warn(`[estimate-expiration] reply check failed for ${est.id} (${code})`);
    return { pause: !opts.explicitExpiry, replied: false };
  }
}

async function shouldPauseEstimateExpiry(conn, est, opts = {}) {
  return (await evaluateReplyExpiryPause(conn, est, opts)).pause;
}

module.exports = {
  REPLY_GRACE_DAYS,
  DAY_MS,
  replyAnchorDate,
  replyExtensionDeadline,
  subjectMentionsSlug,
  canExtendExplicitExpiry,
  hasBindingOfferDeadline,
  applyCustomerSmsMatch,
  estimateHasInboundReply,
  evaluateReplyExpiryPause,
  shouldPauseEstimateExpiry,
};
