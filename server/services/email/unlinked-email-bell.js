'use strict';

// Unified claim-once bell helper for the 4 missed customer email-alert lanes
// (owner approved "build bells" 2026-12-15, alerts-only $0/mo, 0 auto-drafts):
//   1. Spam-rescued customer email (durable DB upsert/claim + 48h window + dedupeKey)
//   2. Saved household/service-contact email (#9422 isolation: never writes emails.customer_id)
//   3. Unlinked customer complaint (serialized 3/sender & 5/total 24h cap in system_settings)
//   4. Open-lead reply, lead-bell failure recovery, & in-thread reply to Waves SENT
const crypto = require('crypto');
const db = require('../../models/db');
const logger = require('../logger');
const { isInternalEmailRecipient } = require('../../utils/internal-email-recipients');
const { domainFromAddress, normalizeAddress } = require('./spam-blocker');
const { personSentFilter } = require('./email-customer-link');

const BELL_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const RESCUE_BELL_MAX_AGE_MS = 48 * 60 * 60 * 1000;
const UNLINKED_BELL_LEASE_MS = 10 * 60 * 1000;
const COMPLAINT_CAP_WINDOW_MS = 24 * 60 * 60 * 1000;
const COMPLAINT_MAX_PER_SENDER_24H = 3;
const COMPLAINT_MAX_TOTAL_24H = 5;
const COMPLAINT_CAP_SETTING_KEY = 'unlinked_complaint_bell_cap_v1';

const NEVER_RING_CLASSES = new Set(['spam', 'marketing_newsletter', 'vendor', 'vendor_invoice', 'vendor_communication']);
const IN_THREAD_RING_CLASSES = new Set(['lead_inquiry', 'customer_request', 'scheduling', 'complaint']);
const SKIP_AUTO_ACTIONS = new Set(['backfill_skipped', 'stale_email_skipped', 'lead_skipped_automated_sender']);

const AUTO_SENDER_PREFIX_RE = /^(mailer-daemon|postmaster|noreply|no-reply|donotreply|do-not-reply|bounce|bounces|autoresponder)@/i;
const SUBJECT_AUTO_REPLY_RE = /^(automatic reply|auto[- ]?reply|autoreply|out of office|ooo:|vacation reply|undeliverable|delivery status notification|mail delivery failed|returned mail)\b|\b(automatic reply|auto[- ]?reply|autoreply|out of office|delivery status notification|mail delivery failed|undeliverable:)\b/i;
const SNIPPET_AUTO_REPLY_RE = /^\s*(this is an automatic|i am currently out of (?:the )?office|thank you for your email\.?\s+i am (?:currently )?(?:out of|away from) (?:the )?office|delivery has failed|your message wasn['’]t delivered|address not found)\b/i;

// Non-PII opaque id ending in `Id` so notification-triggers passes it verbatim.
function hashSenderAddress(address) {
  const normalized = normalizeAddress(address);
  return normalized ? crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16) : null;
}

function isAutoReplyOrBounce(email) {
  const from = normalizeAddress(email?.from_address);
  if (AUTO_SENDER_PREFIX_RE.test(from)) return true;
  const subject = String(email?.subject || '');
  const snippet = String(email?.snippet || email?.body_text || '').slice(0, 200);
  return SUBJECT_AUTO_REPLY_RE.test(subject) || SNIPPET_AUTO_REPLY_RE.test(snippet);
}

function parseLabelIds(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try { const parsed = JSON.parse(raw); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
  }
  return [];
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
  const rows = await db('customers').whereNull('deleted_at')
    .where((q) => q.whereRaw('LOWER(service_contact_email) = ?', [normalized])
      .orWhereRaw('LOWER(service_contact2_email) = ?', [normalized])
      .orWhereRaw('LOWER(service_contact3_email) = ?', [normalized]))
    .select('id', 'first_name', 'last_name').limit(2);
  if (!Array.isArray(rows) || !rows.length) return null;
  const name = rows.length === 1 ? [rows[0].first_name, rows[0].last_name].filter(Boolean).join(' ').trim() || null : null;
  return { matched: true, accountLabel: name, ambiguous: rows.length > 1 };
}

async function hasPriorWavesSentInThread(gmailThreadId, receivedAt) {
  if (!gmailThreadId || !receivedAt) return false;
  const prior = await db('emails as er').where('er.gmail_thread_id', gmailThreadId)
    .whereRaw(personSentFilter('er')).where('er.received_at', '<', new Date(receivedAt)).first('er.id');
  return Boolean(prior);
}

async function leadExistedBeforeEmail(leadId, receivedAt) {
  if (!leadId || !receivedAt) return false;
  const lead = await db('leads').where({ id: leadId }).whereNull('deleted_at')
    .where('created_at', '<', new Date(receivedAt)).first('id');
  return Boolean(lead);
}

function parseCapEntries(raw, nowMs) {
  try {
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed)
      ? parsed.filter((e) => e && typeof e.h === 'string' && Number.isFinite(e.at) && nowMs - e.at < COMPLAINT_CAP_WINDOW_MS)
      : [];
  } catch { return []; }
}

async function saveCapEntries(trx, entries) {
  const value = JSON.stringify(entries);
  await trx('system_settings').insert({ key: COMPLAINT_CAP_SETTING_KEY, value, category: 'email' })
    .onConflict('key').merge({ value, updated_at: trx.fn?.now ? trx.fn.now() : new Date() });
}

// Serialized 24h stranger complaint cap (3/sender, 5 total) — counts push-only
// deliveries too and cannot race across concurrent complaint classifications.
async function reserveStrangerComplaintSlot(emailId, fromAddress, nowMs) {
  const senderHash = hashSenderAddress(fromAddress);
  const key = String(emailId || '');
  if (!senderHash || !key) return false;
  return db.transaction(async (trx) => {
    if (typeof trx.raw === 'function') await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [COMPLAINT_CAP_SETTING_KEY]);
    const row = await trx('system_settings').where({ key: COMPLAINT_CAP_SETTING_KEY }).first('value');
    const entries = parseCapEntries(row?.value, nowMs);
    if (entries.some((e) => e.id === key)) return true;
    const perSender = entries.filter((e) => e.h === senderHash).length;
    if (entries.length >= COMPLAINT_MAX_TOTAL_24H || perSender >= COMPLAINT_MAX_PER_SENDER_24H) return false;
    entries.push({ id: key, h: senderHash, at: nowMs });
    await saveCapEntries(trx, entries);
    return true;
  });
}

async function releaseStrangerComplaintSlot(emailId, nowMs = Date.now()) {
  const key = String(emailId || '');
  if (!key) return;
  try {
    await db.transaction(async (trx) => {
      if (typeof trx.raw === 'function') await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [COMPLAINT_CAP_SETTING_KEY]);
      const row = await trx('system_settings').where({ key: COMPLAINT_CAP_SETTING_KEY }).first('value');
      await saveCapEntries(trx, parseCapEntries(row?.value, nowMs).filter((e) => e.id !== key));
    });
  } catch (err) { logger.warn(`[unlinked-email-bell] complaint cap release failed email=${key}: ${err.message}`); }
}

function applyEmailBellMatch(q, emailId, gmailId) {
  if (emailId) {
    q.whereRaw("metadata->'payload'->>'emailId' = ?", [String(emailId)])
      .orWhereRaw("metadata->>'emailId' = ?", [String(emailId)]);
    if (gmailId) q.orWhereRaw("metadata->'payload'->>'gmailId' = ?", [String(gmailId)]);
  } else {
    q.whereRaw("metadata->'payload'->>'gmailId' = ?", [String(gmailId)]);
  }
}

async function hasPriorBellForEmail({ emailId, gmailId }) {
  if (!emailId && !gmailId) return false;
  const row = await db('notifications').where({ recipient_type: 'admin' })
    .whereIn('category', ['inbound_email', 'new_lead']).where((q) => applyEmailBellMatch(q, emailId, gmailId)).first('id');
  return Boolean(row);
}

async function settleOrReleaseClaim(emailId, lease, patch) {
  if (!emailId || !lease) return;
  try { await db('emails').where({ id: emailId, customer_bell_claimed_at: lease }).update(patch); }
  catch (err) { logger.warn(`[unlinked-email-bell] claim update failed email=${emailId}: ${err.message}`); }
}

const wasBellSent = (stats) => Boolean(stats && !stats.error && (stats.bellWritten || Number(stats.push?.sent || 0) > 0));
const isBellDelivered = (stats) => wasBellSent(stats) || Boolean(stats && !stats.error && (stats.suppressed || stats.policySilenced || stats.deduped));
const emailBellDedupeKey = (email) => ((email?.gmail_id || email?.id) ? `customer-email-bell:${email.gmail_id || email.id}` : null);

function buildEmailBellPayload(email, { fromName, customerId, reason, senderAddress }) {
  const senderHashId = hashSenderAddress(senderAddress);
  return {
    fromName: fromName || email.from_name || email.from_address,
    subject: email.subject, emailId: email.id || null, gmailId: email.gmail_id || null,
    customerId: customerId || null, bellReason: reason,
    ...(senderHashId ? { senderHashId } : {}),
  };
}

async function finalizeBellClaim(emailId, { lease, reason, delivered, nowMs }) {
  await settleOrReleaseClaim(emailId, lease, delivered ? { customer_bell_settled_at: new Date() } : { customer_bell_claimed_at: null });
  if (!delivered && reason === 'unlinked_complaint') await releaseStrangerComplaintSlot(emailId, nowMs);
}

async function ringClaimedEmailBell(email, { fromName, customerId = null, reason, lease = null, senderAddress = null, nowMs = Date.now() }) {
  const emailId = email ? email.id : null;
  if (await hasPriorBellForEmail({ emailId, gmailId: email ? email.gmail_id : null })) {
    await settleOrReleaseClaim(emailId, lease, { customer_bell_settled_at: new Date() });
    if (reason === 'unlinked_complaint') await releaseStrangerComplaintSlot(emailId, nowMs);
    return { rang: false, reason: 'already_rung' };
  }
  const { triggerNotification } = require('../notification-triggers');
  const payload = buildEmailBellPayload(email, { fromName, customerId, reason, senderAddress });
  const dedupeKey = emailBellDedupeKey(email);
  let stats = null;
  try {
    stats = await triggerNotification('customer_email_received', payload, dedupeKey ? { dedupeKey } : undefined);
  } finally {
    await finalizeBellClaim(emailId, { lease, reason, delivered: isBellDelivered(stats), nowMs });
  }
  return { rang: wasBellSent(stats), stats };
}

async function claimEmailBellLease(rowId, token, allowReclaim, nowMs) {
  let q = db('emails').where({ id: rowId }).whereNull('customer_bell_settled_at');
  q = allowReclaim
    ? q.whereRaw('(customer_bell_claimed_at IS NULL OR customer_bell_claimed_at < ?)', [new Date(nowMs - UNLINKED_BELL_LEASE_MS)])
    : q.whereNull('customer_bell_claimed_at');
  return q.update({ customer_bell_claimed_at: token });
}

async function claimAndRingUnlinkedBell(row, { fromName, reason, nowMs = Date.now(), allowReclaim = false }) {
  const token = new Date(nowMs);
  if (!(await claimEmailBellLease(row.id, token, allowReclaim, nowMs))) return { rang: false, reason: 'already_claimed' };
  if (reason === 'unlinked_complaint' && !(await reserveStrangerComplaintSlot(row.id, row.from_address, nowMs))) {
    logger.warn(`[unlinked-email-bell] skipped stranger complaint cap for email ${row.id}`);
    await settleOrReleaseClaim(row.id, token, { customer_bell_settled_at: new Date() });
    return { rang: false, reason: 'complaint_cap_reached' };
  }
  return ringClaimedEmailBell(row, { fromName, customerId: null, reason, lease: token, senderAddress: row.from_address, nowMs });
}

async function resolveUnlinkedBellReason(row, category) {
  const senderLabel = row.from_name || row.from_address;
  if (!category || !NEVER_RING_CLASSES.has(category)) {
    const svcMatch = await findSavedServiceContactMatch(row.from_address);
    if (svcMatch?.matched) {
      return { reason: 'service_contact', fromName: svcMatch.accountLabel ? `${senderLabel} (${svcMatch.accountLabel})` : senderLabel };
    }
  }
  if (!category || NEVER_RING_CLASSES.has(category)) return null;
  if (row.auto_action === 'lead_created') return { reason: 'lead_bell_recovery', fromName: senderLabel };
  if (row.auto_action === 'linked_to_existing_lead' && await leadExistedBeforeEmail(row.lead_id, row.received_at)) {
    return { reason: 'open_lead_reply', fromName: senderLabel };
  }
  if (IN_THREAD_RING_CLASSES.has(category) && await hasPriorWavesSentInThread(row.gmail_thread_id, row.received_at)) {
    return { reason: 'in_thread_reply', fromName: senderLabel };
  }
  if (category === 'complaint') return { reason: 'unlinked_complaint', fromName: `Complaint — ${senderLabel}` };
  return null;
}

function logStaleCapSkip(email, row, nowMs) {
  if (String(email.auto_action || '').startsWith('classify_cap_') && !hasFreshTimestamp(row.received_at, BELL_MAX_AGE_MS, nowMs)) {
    logger.warn(`[unlinked-email-bell] skipped_stale_after_cap email=${row.id}`);
  }
}

function isLeaseBlocked(row, allowReclaim, nowMs) {
  if (!row.customer_bell_claimed_at) return false;
  return !allowReclaim || (nowMs - new Date(row.customer_bell_claimed_at).getTime() < UNLINKED_BELL_LEASE_MS);
}

function isUnlinkedRowBlocked(row, allowReclaim, nowMs) {
  return !row || Boolean(row.customer_id) || Boolean(row.customer_bell_settled_at) || isLeaseBlocked(row, allowReclaim, nowMs);
}

async function maybeRingUnlinkedCustomerBell(email, classification, { now = new Date(), allowReclaim = false } = {}) {
  if (!email?.id) return { rang: false, reason: 'no_id' };
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const row = await db('emails').where({ id: email.id }).first(
    'id', 'gmail_id', 'gmail_thread_id', 'from_address', 'from_name', 'subject', 'snippet', 'label_ids',
    'received_at', 'is_archived', 'customer_id', 'lead_id', 'classification', 'auto_action',
    'list_unsubscribe', 'authentication_results', 'customer_bell_claimed_at', 'customer_bell_settled_at',
  );
  if (isUnlinkedRowBlocked(row, allowReclaim, nowMs)) return { rang: false, reason: 'ineligible_owner' };
  if (!isBellBaseEligible(row, { maxAgeMs: BELL_MAX_AGE_MS, nowMs })) {
    logStaleCapSkip(email, row, nowMs);
    return { rang: false, reason: 'base_ineligible' };
  }
  const category = (classification && classification.category) || row.classification || null;
  const match = await resolveUnlinkedBellReason(row, category);
  if (!match) return { rang: false, reason: 'no_rule_match' };
  return claimAndRingUnlinkedBell(row, { ...match, nowMs, allowReclaim });
}

// Durable recovery sweep for failed or crashed unlinked email bells (runs on
// email-sync cadence; settles terminally non-qualifying classified rows so
// they never starve the oldest-25 page).
async function sweepUnclaimedUnlinkedEmailBells(now = new Date()) {
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const rows = await db('emails').whereNull('customer_id').whereNull('customer_bell_settled_at')
    .whereRaw('(customer_bell_claimed_at IS NULL OR customer_bell_claimed_at < ?)', [new Date(nowMs - UNLINKED_BELL_LEASE_MS)])
    .where('received_at', '>', new Date(nowMs - BELL_MAX_AGE_MS)).where({ is_archived: false })
    .whereRaw("NOT COALESCE(jsonb_exists(label_ids::jsonb, 'SPAM'), false)").whereNull('list_unsubscribe')
    .where((b) => b.whereNull('classification').orWhereNotIn('classification', [...NEVER_RING_CLASSES]))
    .where((b) => b.whereNotNull('classification').orWhere('auto_action', 'like', 'classify_cap_%'))
    .orderBy('received_at', 'asc').limit(25);
  let rung = 0;
  for (const row of rows || []) {
    const out = await maybeRingUnlinkedCustomerBell(row, row.classification ? { category: row.classification } : null, { now, allowReclaim: true })
      .catch(() => ({ rang: false, reason: 'error' }));
    if (out.rang) rung += 1;
    else if (row.classification && (out.reason === 'no_rule_match' || out.reason === 'base_ineligible')) {
      await db('emails').where({ id: row.id }).whereNull('customer_bell_settled_at')
        .update({ customer_bell_settled_at: new Date(nowMs) }).catch(() => {});
    }
  }
  return rung;
}

const rescuedLabelIds = (raw) => [...new Set([...parseLabelIds(raw).filter((l) => l !== 'SPAM'), 'INBOX', 'IMPORTANT'])];
const resolveRescuedCustomerId = (claimed, verdict) => (claimed && claimed.customer_id) || (verdict && verdict.customer && verdict.customer.id) || null;

function buildSpamRescuedInsertRow(src, verdict, labelIds, lease) {
  return {
    gmail_id: src.gmail_id, gmail_thread_id: src.gmail_thread_id || src.gmail_id,
    from_address: src.from_address, from_name: src.from_name || null, to_address: src.to_address || null,
    cc_address: src.cc_address ?? '', bcc_address: src.bcc_address ?? '',
    subject: src.subject || null, body_text: src.body_text || null, body_html: src.body_html || null,
    snippet: src.snippet || '', has_attachments: Boolean(src.has_attachments),
    label_ids: JSON.stringify(labelIds), list_unsubscribe: src.list_unsubscribe || null,
    message_id: src.message_id || null, reply_to: src.reply_to || null,
    authentication_results: src.authentication_results || null, received_at: new Date(src.received_at),
    is_read: Boolean(src.is_read), is_starred: Boolean(src.is_starred), is_archived: false,
    customer_id: resolveRescuedCustomerId(null, verdict), customer_bell_claimed_at: lease, updated_at: lease,
  };
}

async function claimExistingSpamRow(gmailId, labelIds, lease) {
  const rows = await db('emails').where({ gmail_id: gmailId }).whereNull('customer_bell_claimed_at')
    .update({ is_archived: false, label_ids: JSON.stringify(labelIds), customer_bell_claimed_at: lease, updated_at: lease })
    .returning('*');
  return Array.isArray(rows) && rows.length ? rows[0] : null;
}

async function claimSpamRescuedRow(src, verdict, labelIds, lease) {
  const gmailId = src.gmail_id;
  if (!gmailId) return { claimed: null, alreadyClaimed: true };
  const updated = await claimExistingSpamRow(gmailId, labelIds, lease);
  if (updated) return { claimed: updated, alreadyClaimed: false };
  const existing = await db('emails').where({ gmail_id: gmailId }).first('id', 'customer_bell_claimed_at');
  if (existing?.customer_bell_claimed_at) return { claimed: null, alreadyClaimed: true };
  const inserted = await db('emails').insert(buildSpamRescuedInsertRow(src, verdict, labelIds, lease))
    .onConflict('gmail_id').ignore().returning('*');
  if (Array.isArray(inserted) && inserted.length) return { claimed: inserted[0], alreadyClaimed: false };
  const retried = await claimExistingSpamRow(gmailId, labelIds, lease);
  return retried ? { claimed: retried, alreadyClaimed: false } : { claimed: null, alreadyClaimed: true };
}

// Atomic DB upsert/refresh + claim + bell for a customer email rescued out of Gmail Spam.
async function ringSpamRescuedCustomerEmail(full, verdict, { now = new Date() } = {}) {
  const src = full || {};
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const labelIds = rescuedLabelIds(src.label_ids);
  const candidate = { ...src, label_ids: labelIds, is_archived: false };
  if (!isBellBaseEligible(candidate, { maxAgeMs: RESCUE_BELL_MAX_AGE_MS, nowMs })) return { rang: false, reason: 'rescue_ineligible' };
  const lease = new Date(nowMs);
  const { claimed, alreadyClaimed } = await claimSpamRescuedRow(src, verdict, labelIds, lease);
  if (alreadyClaimed || !claimed) return { rang: false, reason: 'already_claimed' };
  return ringClaimedEmailBell(claimed, {
    fromName: `${src.from_name || src.from_address} (was in Spam)`,
    customerId: resolveRescuedCustomerId(claimed, verdict), reason: 'spam_rescued', lease, nowMs,
  });
}

module.exports = {
  hashSenderAddress, isAutoReplyOrBounce, isBellBaseEligible, isBellDelivered, emailBellDedupeKey,
  findSavedServiceContactMatch, maybeRingUnlinkedCustomerBell, sweepUnclaimedUnlinkedEmailBells,
  ringSpamRescuedCustomerEmail, hasPriorBellForEmail,
  BELL_MAX_AGE_MS, RESCUE_BELL_MAX_AGE_MS, UNLINKED_BELL_LEASE_MS,
  COMPLAINT_MAX_PER_SENDER_24H, COMPLAINT_MAX_TOTAL_24H, COMPLAINT_CAP_SETTING_KEY,
};
