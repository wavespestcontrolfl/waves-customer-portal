'use strict';

// Unified claim-once bell helper for the 4 missed customer email-alert lanes
// (owner approved "build bells" 2026-12-15, alerts-only $0/mo, 0 auto-drafts):
//   1. Spam-rescued customer email (atomic claim from rescueSpamFolder, 48h window)
//   2. Saved household/service-contact email (strict #9422 isolation: never writes emails.customer_id)
//   3. Unlinked customer complaint (capped 3/sender & 5 total per 24h)
//   4. Open-lead reply (lead.created_at < email.received_at) & in-thread reply to Waves SENT
const crypto = require('crypto');
const db = require('../../models/db');
const logger = require('../logger');
const { isInternalEmailRecipient } = require('../../utils/internal-email-recipients');
const { domainFromAddress, normalizeAddress } = require('./spam-blocker');
const { personSentFilter } = require('./email-customer-link');

const BELL_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const RESCUE_BELL_MAX_AGE_MS = 48 * 60 * 60 * 1000;
const COMPLAINT_CAP_WINDOW_MS = 24 * 60 * 60 * 1000;
const COMPLAINT_MAX_PER_SENDER_24H = 3;
const COMPLAINT_MAX_TOTAL_24H = 5;

const NEVER_RING_CLASSES = new Set(['spam', 'marketing_newsletter', 'vendor', 'vendor_invoice', 'vendor_communication']);
const IN_THREAD_RING_CLASSES = new Set(['lead_inquiry', 'customer_request', 'scheduling', 'complaint']);
const SKIP_AUTO_ACTIONS = new Set(['backfill_skipped', 'stale_email_skipped', 'lead_created', 'lead_skipped_automated_sender']);

const AUTO_SENDER_PREFIX_RE = /^(mailer-daemon|postmaster|noreply|no-reply|donotreply|do-not-reply|bounce|bounces|autoresponder)@/i;
const OOO_OR_BOUNCE_RE = /\b(out of office|automatic reply|auto[- ]?reply|autoreply|away from (?:the )?office|on vacation|mailer[- ]?daemon|delivery status notification|undeliverable|mail delivery failed|returned mail|vacation reply)\b/i;

// Non-PII opaque id ending in `Id` so notification-triggers passes it verbatim
// without tripping email/address/digit redactors.
function hashSenderAddress(address) {
  const normalized = normalizeAddress(address);
  return normalized ? crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16) : null;
}

function isAutoReplyOrBounce(email) {
  const from = normalizeAddress(email?.from_address);
  if (AUTO_SENDER_PREFIX_RE.test(from)) return true;
  const subject = String(email?.subject || '');
  const snippet = String(email?.snippet || email?.body_text || '').slice(0, 200);
  return OOO_OR_BOUNCE_RE.test(subject) || OOO_OR_BOUNCE_RE.test(snippet);
}

function parseLabelIds(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try { const parsed = JSON.parse(raw); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
  }
  return [];
}

function parseMetadata(raw) {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try { return JSON.parse(raw) || {}; } catch { return {}; }
  }
  return raw;
}

function hasFreshTimestamp(receivedAt, maxAgeMs, nowMs) {
  const ts = receivedAt ? new Date(receivedAt).getTime() : NaN;
  return Number.isFinite(ts) && nowMs - ts <= maxAgeMs;
}

function passesBasicEmailFlags(email, requireInbox) {
  if (!email || email.is_archived === true || email.list_unsubscribe) return false;
  if (SKIP_AUTO_ACTIONS.has(email.auto_action)) return false;
  return !requireInbox || parseLabelIds(email.label_ids).includes('INBOX');
}

function isBellBaseEligible(email, { maxAgeMs = BELL_MAX_AGE_MS, nowMs = Date.now(), requireInbox = true } = {}) {
  if (!passesBasicEmailFlags(email, requireInbox)) return false;
  const from = normalizeAddress(email.from_address);
  if (!from || isInternalEmailRecipient(from) || isAutoReplyOrBounce(email)) return false;
  if (!hasFreshTimestamp(email.received_at, maxAgeMs, nowMs)) return false;
  const { hasAlignedAuth } = require('./inbox-hygiene');
  return hasAlignedAuth(email.authentication_results, domainFromAddress(from));
}

// Strict #9422 isolation: checks saved secondary contact columns for bell display
// only — NEVER writes emails.customer_id or grants account-holder permissions.
async function findSavedServiceContactMatch(fromAddress) {
  const normalized = normalizeAddress(fromAddress);
  if (!normalized) return null;
  const rows = await db('customers')
    .whereNull('deleted_at')
    .where((q) => q
      .whereRaw('LOWER(service_contact_email) = ?', [normalized])
      .orWhereRaw('LOWER(service_contact2_email) = ?', [normalized])
      .orWhereRaw('LOWER(service_contact3_email) = ?', [normalized]))
    .select('id', 'first_name', 'last_name')
    .limit(2);
  if (!Array.isArray(rows) || !rows.length) return null;
  const name = rows.length === 1
    ? [rows[0].first_name, rows[0].last_name].filter(Boolean).join(' ').trim() || null
    : null;
  return { matched: true, accountLabel: name, ambiguous: rows.length > 1 };
}

async function hasPriorWavesSentInThread(gmailThreadId, receivedAt) {
  if (!gmailThreadId || !receivedAt) return false;
  const prior = await db('emails as er')
    .where('er.gmail_thread_id', gmailThreadId)
    .whereRaw(personSentFilter('er'))
    .where('er.received_at', '<', new Date(receivedAt))
    .first('er.id');
  return Boolean(prior);
}

async function leadExistedBeforeEmail(leadId, receivedAt) {
  if (!leadId || !receivedAt) return false;
  const lead = await db('leads')
    .where({ id: leadId })
    .whereNull('deleted_at')
    .where('created_at', '<', new Date(receivedAt))
    .first('id');
  return Boolean(lead);
}

async function underStrangerComplaintCap(fromAddress, nowMs) {
  const since = new Date(nowMs - COMPLAINT_CAP_WINDOW_MS);
  const targetHash = hashSenderAddress(fromAddress);
  const rows = await db('notifications')
    .where({ recipient_type: 'admin', category: 'inbound_email' })
    .where('created_at', '>=', since)
    .whereRaw("metadata->'payload'->>'bellReason' = 'unlinked_complaint'")
    .select('metadata');
  const list = Array.isArray(rows) ? rows : [];
  if (list.length >= COMPLAINT_MAX_TOTAL_24H) return false;
  const perSender = list.filter((r) => parseMetadata(r.metadata)?.payload?.senderHashId === targetHash).length;
  return perSender < COMPLAINT_MAX_PER_SENDER_24H;
}

function applyEmailBellMatch(q, emailId, gmailId) {
  if (emailId && gmailId) {
    q.whereRaw("metadata->'payload'->>'emailId' = ?", [String(emailId)])
      .orWhereRaw("metadata->>'emailId' = ?", [String(emailId)])
      .orWhereRaw("metadata->'payload'->>'gmailId' = ?", [String(gmailId)]);
  } else if (emailId) {
    q.whereRaw("metadata->'payload'->>'emailId' = ?", [String(emailId)])
      .orWhereRaw("metadata->>'emailId' = ?", [String(emailId)]);
  } else {
    q.whereRaw("metadata->'payload'->>'gmailId' = ?", [String(gmailId)]);
  }
}

async function hasPriorBellForEmail({ emailId, gmailId }) {
  if (!emailId && !gmailId) return false;
  const row = await db('notifications')
    .where({ recipient_type: 'admin' })
    .whereIn('category', ['inbound_email', 'new_lead'])
    .where((q) => applyEmailBellMatch(q, emailId, gmailId))
    .first('id');
  return Boolean(row);
}

async function settleOrReleaseClaim(emailId, lease, patch) {
  if (!emailId || !lease) return;
  try {
    await db('emails').where({ id: emailId, customer_bell_claimed_at: lease }).update(patch);
  } catch (err) {
    logger.warn(`[unlinked-email-bell] claim update failed email=${emailId}: ${err.message}`);
  }
}

function wasBellSent(stats) {
  return Boolean(stats && !stats.error && (stats.bellWritten || Number(stats.push?.sent || 0) > 0));
}

function isBellDelivered(stats) {
  return wasBellSent(stats) || Boolean(stats && !stats.error && (stats.suppressed || stats.policySilenced));
}

function buildEmailBellPayload(email, { fromName, customerId, reason, senderAddress }) {
  const senderHashId = hashSenderAddress(senderAddress);
  return {
    fromName: fromName || email.from_name || email.from_address,
    subject: email.subject,
    emailId: email.id || null,
    gmailId: email.gmail_id || null,
    customerId: customerId || null,
    bellReason: reason,
    ...(senderHashId ? { senderHashId } : {}),
  };
}

async function ringClaimedEmailBell(email, { fromName, customerId = null, reason, lease = null, senderAddress = null }) {
  if (await hasPriorBellForEmail({ emailId: email?.id, gmailId: email?.gmail_id })) {
    await settleOrReleaseClaim(email?.id, lease, { customer_bell_settled_at: new Date() });
    return { rang: false, reason: 'already_rung' };
  }
  const { triggerNotification } = require('../notification-triggers');
  const payload = buildEmailBellPayload(email, { fromName, customerId, reason, senderAddress });
  let stats = null;
  try {
    stats = await triggerNotification('customer_email_received', payload);
  } finally {
    const patch = isBellDelivered(stats) ? { customer_bell_settled_at: new Date() } : { customer_bell_claimed_at: null };
    await settleOrReleaseClaim(email?.id, lease, patch);
  }
  return { rang: wasBellSent(stats), stats };
}

async function claimAndRingUnlinkedBell(row, { fromName, reason, nowMs = Date.now() }) {
  const token = new Date(nowMs);
  // Claims strictly on customer_bell_claimed_at IS NULL (ignores customer_bell_settled_at).
  const claimed = await db('emails').where({ id: row.id }).whereNull('customer_bell_claimed_at').update({ customer_bell_claimed_at: token });
  if (!claimed) return { rang: false, reason: 'already_claimed' };
  return ringClaimedEmailBell(row, { fromName, customerId: null, reason, lease: token, senderAddress: row.from_address });
}

async function resolveUnlinkedBellReason(row, category, nowMs) {
  const senderLabel = row.from_name || row.from_address;
  if (!category || !NEVER_RING_CLASSES.has(category)) {
    const svcMatch = await findSavedServiceContactMatch(row.from_address);
    if (svcMatch?.matched) {
      const label = svcMatch.accountLabel ? `${senderLabel} (${svcMatch.accountLabel})` : senderLabel;
      return { reason: 'service_contact', fromName: label };
    }
  }
  if (!category || NEVER_RING_CLASSES.has(category)) return null;
  if (row.auto_action === 'linked_to_existing_lead' && await leadExistedBeforeEmail(row.lead_id, row.received_at)) {
    return { reason: 'open_lead_reply', fromName: senderLabel };
  }
  if (IN_THREAD_RING_CLASSES.has(category) && await hasPriorWavesSentInThread(row.gmail_thread_id, row.received_at)) {
    return { reason: 'in_thread_reply', fromName: senderLabel };
  }
  if (category === 'complaint') {
    if (!(await underStrangerComplaintCap(row.from_address, nowMs))) {
      logger.warn(`[unlinked-email-bell] skipped stranger complaint cap for email ${row.id}`);
      return null;
    }
    return { reason: 'unlinked_complaint', fromName: `Complaint — ${senderLabel}` };
  }
  return null;
}

function logStaleCapSkip(email, row, nowMs) {
  if (!String(email.auto_action || '').startsWith('classify_cap_')) return;
  if (!hasFreshTimestamp(row.received_at, BELL_MAX_AGE_MS, nowMs)) {
    logger.warn(`[unlinked-email-bell] skipped_stale_after_cap email=${row.id}`);
  }
}

async function maybeRingUnlinkedCustomerBell(email, classification, { now = new Date() } = {}) {
  if (!email?.id) return { rang: false, reason: 'no_id' };
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const row = await db('emails').where({ id: email.id }).first(
    'id', 'gmail_id', 'gmail_thread_id', 'from_address', 'from_name', 'subject', 'snippet', 'label_ids',
    'received_at', 'is_archived', 'customer_id', 'lead_id', 'classification', 'auto_action',
    'list_unsubscribe', 'authentication_results', 'customer_bell_claimed_at',
  );
  if (!row || row.customer_id || row.customer_bell_claimed_at) return { rang: false, reason: 'ineligible_owner' };
  if (!isBellBaseEligible(row, { maxAgeMs: BELL_MAX_AGE_MS, nowMs })) {
    logStaleCapSkip(email, row, nowMs);
    return { rang: false, reason: 'base_ineligible' };
  }
  const category = classification?.category || row.classification || null;
  const match = await resolveUnlinkedBellReason(row, category, nowMs);
  if (!match) return { rang: false, reason: 'no_rule_match' };
  return claimAndRingUnlinkedBell(row, { ...match, nowMs });
}

async function claimSpamRescuedRow(gmailId, labelIds, lease) {
  if (!gmailId) return { claimed: null, alreadyClaimed: false };
  const claimedRows = await db('emails').where({ gmail_id: gmailId }).whereNull('customer_bell_claimed_at')
    .update({ is_archived: false, label_ids: JSON.stringify(labelIds), customer_bell_claimed_at: lease, updated_at: lease })
    .returning('*');
  const claimed = Array.isArray(claimedRows) && claimedRows.length ? claimedRows[0] : null;
  if (claimed) return { claimed, alreadyClaimed: false };
  const existing = await db('emails').where({ gmail_id: gmailId }).first('id', 'customer_bell_claimed_at');
  return { claimed: null, alreadyClaimed: Boolean(existing?.customer_bell_claimed_at) };
}

function rescuedLabelIds(raw) {
  return [...new Set([...parseLabelIds(raw).filter((l) => l !== 'SPAM'), 'INBOX', 'IMPORTANT'])];
}

function resolveRescuedCustomerId(claimed, verdict) {
  return (claimed && claimed.customer_id) || (verdict && verdict.customer && verdict.customer.id) || null;
}

// Atomic DB refresh + claim + bell for a customer email rescued out of Gmail Spam.
async function ringSpamRescuedCustomerEmail(full, verdict, { now = new Date() } = {}) {
  const src = full || {};
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const labelIds = rescuedLabelIds(src.label_ids);
  const candidate = { ...src, label_ids: labelIds, is_archived: false };
  if (!isBellBaseEligible(candidate, { maxAgeMs: RESCUE_BELL_MAX_AGE_MS, nowMs })) {
    return { rang: false, reason: 'rescue_ineligible' };
  }
  const lease = new Date(nowMs);
  const { claimed, alreadyClaimed } = await claimSpamRescuedRow(src.gmail_id, labelIds, lease);
  if (alreadyClaimed) return { rang: false, reason: 'already_claimed' };
  return ringClaimedEmailBell(claimed || candidate, {
    fromName: `${src.from_name || src.from_address} (was in Spam)`,
    customerId: resolveRescuedCustomerId(claimed, verdict),
    reason: 'spam_rescued',
    lease: claimed ? lease : null,
  });
}

module.exports = {
  hashSenderAddress,
  isAutoReplyOrBounce,
  isBellBaseEligible,
  findSavedServiceContactMatch,
  maybeRingUnlinkedCustomerBell,
  ringSpamRescuedCustomerEmail,
  hasPriorBellForEmail,
  BELL_MAX_AGE_MS,
  RESCUE_BELL_MAX_AGE_MS,
  COMPLAINT_MAX_PER_SENDER_24H,
  COMPLAINT_MAX_TOTAL_24H,
};
