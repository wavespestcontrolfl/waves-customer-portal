'use strict';

// Unified claim-once bell helper for the 4 missed customer email-alert lanes
// (owner approved "build bells" 2026-12-15, alerts-only $0/mo, 0 auto-drafts):
//   1. Spam-rescued customer email (unique customer lookup, durable 48h registry + upsert/claim, dedupeKey)
//   2. Saved household/service-contact email (#9422 isolation: never writes emails.customer_id)
//   3. Unlinked customer complaint (serialized 3/sender & 5/total 24h cap in system_settings)
//   4. Open-lead reply, lead-bell failure recovery, & in-thread reply to Waves SENT
const crypto = require('crypto');
const db = require('../../models/db');
const logger = require('../logger');
const { isInternalEmailRecipient } = require('../../utils/internal-email-recipients');
const { domainFromAddress, normalizeAddress, isBlocked } = require('./spam-blocker');
const { personSentFilter, extractEmailAddresses } = require('./email-customer-link');
const { applyOpenLeadPredicate } = require('../lead-statuses');

const BELL_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const RESCUE_BELL_MAX_AGE_MS = 48 * 60 * 60 * 1000;
const UNLINKED_BELL_LEASE_MS = 10 * 60 * 1000;
const LEAD_RECOVERY_GRACE_MS = 2 * 60 * 1000;
const THREAD_SETTLE_GRACE_MS = 5 * 60 * 1000;
const COMPLAINT_CAP_WINDOW_MS = 24 * 60 * 60 * 1000;
const COMPLAINT_MAX_PER_SENDER_24H = 3;
const COMPLAINT_MAX_TOTAL_24H = 5;
const COMPLAINT_CAP_SETTING_KEY = 'unlinked_complaint_bell_cap_v1';
const SPAM_RESCUE_REGISTRY_KEY = 'spam_rescued_bell_registry_v1';

const NEVER_RING_CLASSES = new Set(['spam', 'marketing_newsletter', 'vendor', 'vendor_invoice', 'vendor_communication']);
const IN_THREAD_RING_CLASSES = new Set(['lead_inquiry', 'customer_request', 'scheduling', 'complaint']);
const SKIP_AUTO_ACTIONS = new Set(['backfill_skipped', 'stale_email_skipped', 'lead_skipped_automated_sender']);

const BOUNCE_SENDER_PREFIX_RE = /^(mailer-daemon|postmaster|bounce|bounces|autoresponder)@/i;
const NOREPLY_SENDER_PREFIX_RE = /^(noreply|no-reply|donotreply|do-not-reply)@/i;
const SUBJECT_AUTO_REPLY_RE = /^(automatic reply|auto[- ]?reply|autoreply|out of office|ooo:|vacation reply|undeliverable|delivery status notification|mail delivery failed|returned mail)\b|\b(automatic reply|auto[- ]?reply|autoreply|out of office|delivery status notification|mail delivery failed|undeliverable:)\b/i;
const SNIPPET_AUTO_REPLY_RE = /^\s*(this is an automatic|i am currently out of (?:the )?office|thank you for your email\.?\s+i am (?:currently )?(?:out of|away from) (?:the )?office|delivery has failed|your message wasn['’]t delivered|address not found)\b/i;

const SERVICE_CONTACT_EXISTS_SQL = `EXISTS (
  SELECT 1 FROM customers c
  WHERE c.deleted_at IS NULL AND (
    LOWER(c.service_contact_email) = LOWER(emails.from_address)
    OR LOWER(c.service_contact2_email) = LOWER(emails.from_address)
    OR LOWER(c.service_contact3_email) = LOWER(emails.from_address)
  )
)`;

function hashSenderAddress(address) {
  const normalized = normalizeAddress(address);
  return normalized ? crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16) : null;
}

function isAutoReplyOrBounce(email) {
  const from = normalizeAddress(email?.from_address);
  if (BOUNCE_SENDER_PREFIX_RE.test(from)) return true;
  if (NOREPLY_SENDER_PREFIX_RE.test(from) && email?.auto_action !== 'lead_created') return true;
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

async function leadExistedBeforeEmail(leadId, receivedAt) {
  if (!leadId || !receivedAt) return false;
  const lead = await applyOpenLeadPredicate(db('leads').where({ id: leadId }).whereNull('deleted_at'))
    .where('created_at', '<', new Date(receivedAt)).first('id');
  return Boolean(lead);
}

async function hasPriorOpenLeadByEmail(fromAddress, receivedAt) {
  const normalized = normalizeAddress(fromAddress);
  if (!normalized || !receivedAt) return false;
  const lead = await applyOpenLeadPredicate(db('leads').whereRaw('LOWER(email) = ?', [normalized]).whereNull('deleted_at'))
    .where('created_at', '<', new Date(receivedAt)).first('id');
  return Boolean(lead);
}

async function upsertEmailSetting(trx, key, value) {
  await trx('system_settings').insert({ key, value, category: 'email' })
    .onConflict('key').merge({ value, updated_at: trx.fn?.now ? trx.fn.now() : new Date() });
}

function parseCapEntries(raw, nowMs) {
  try {
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed)
      ? parsed.filter((e) => e && typeof e.h === 'string' && Number.isFinite(e.at) && nowMs - e.at < COMPLAINT_CAP_WINDOW_MS)
      : [];
  } catch { return []; }
}

function parseSpamRescueRegistry(raw, nowMs) {
  try {
    const parsed = raw ? JSON.parse(raw) : {};
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const fresh = {};
    for (const [id, at] of Object.entries(parsed)) {
      if (typeof id === 'string' && id && Number.isFinite(at) && nowMs - at < RESCUE_BELL_MAX_AGE_MS) fresh[id] = at;
    }
    return fresh;
  } catch { return {}; }
}

async function recordSpamRescuedGmailId(gmailId, nowMs) {
  if (!gmailId) return;
  await db.transaction(async (trx) => {
    if (typeof trx.raw === 'function') await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [SPAM_RESCUE_REGISTRY_KEY]);
    const row = await trx('system_settings').where({ key: SPAM_RESCUE_REGISTRY_KEY }).first('value');
    const reg = parseSpamRescueRegistry(row?.value, nowMs);
    reg[String(gmailId)] = nowMs;
    await upsertEmailSetting(trx, SPAM_RESCUE_REGISTRY_KEY, JSON.stringify(reg));
  });
}

async function getActiveSpamRescuedGmailIds(nowMs = Date.now()) {
  try {
    const row = await db('system_settings').where({ key: SPAM_RESCUE_REGISTRY_KEY }).first('value');
    return new Set(Object.keys(parseSpamRescueRegistry(row?.value, nowMs)));
  } catch { return new Set(); }
}

async function isSpamRescuedGmailId(gmailId, nowMs = Date.now()) {
  if (!gmailId) return false;
  return (await getActiveSpamRescuedGmailIds(nowMs)).has(String(gmailId));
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
    await upsertEmailSetting(trx, COMPLAINT_CAP_SETTING_KEY, JSON.stringify(entries));
    return true;
  });
}

// Releases both the email lease AND complaint quota atomically under the same
// lease ownership check so a stale worker can never erase a replacement worker's quota.
async function releaseComplaintClaimAndSlot(emailId, lease, nowMs) {
  if (!emailId || !lease) return;
  try {
    await db.transaction(async (trx) => {
      const released = await trx('emails').where({ id: emailId, customer_bell_claimed_at: lease }).update({ customer_bell_claimed_at: null });
      if (!released) return;
      if (typeof trx.raw === 'function') await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [COMPLAINT_CAP_SETTING_KEY]);
      const row = await trx('system_settings').where({ key: COMPLAINT_CAP_SETTING_KEY }).first('value');
      const kept = parseCapEntries(row?.value, nowMs).filter((e) => e.id !== String(emailId));
      await upsertEmailSetting(trx, COMPLAINT_CAP_SETTING_KEY, JSON.stringify(kept));
    });
  } catch (err) { logger.warn(`[unlinked-email-bell] atomic complaint release failed email=${emailId}: ${err.message}`); }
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
    .whereIn('category', ['inbound_email', 'new_lead', 'estimate_email_accepted']).where((q) => applyEmailBellMatch(q, emailId, gmailId)).first('id');
  return Boolean(row);
}

async function settleOrReleaseClaim(emailId, lease, patch) {
  if (!emailId || !lease) return false;
  try { return Boolean(await db('emails').where({ id: emailId, customer_bell_claimed_at: lease }).update(patch)); }
  catch (err) { logger.warn(`[unlinked-email-bell] claim update failed email=${emailId}: ${err.message}`); return false; }
}

// Durable bell writes and sent pushes count even if another push channel errored.
const wasBellSent = (stats) => Boolean(stats && (stats.bellWritten || Number(stats.push?.sent || 0) > 0));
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
  if (!delivered && reason === 'unlinked_complaint') {
    await releaseComplaintClaimAndSlot(emailId, lease, nowMs);
    return;
  }
  await settleOrReleaseClaim(emailId, lease, delivered ? { customer_bell_settled_at: new Date() } : { customer_bell_claimed_at: null });
}

async function ringClaimedEmailBell(email, { fromName, customerId = null, reason, lease = null, senderAddress = null, nowMs = Date.now() }) {
  const emailId = email ? email.id : null;
  if (await hasPriorBellForEmail({ emailId, gmailId: email ? email.gmail_id : null })) {
    await settleOrReleaseClaim(emailId, lease, { customer_bell_settled_at: new Date() });
    return { rang: false, reason: 'already_rung' };
  }
  const { triggerNotification } = require('../notification-triggers');
  const payload = buildEmailBellPayload(email, { fromName, customerId, reason, senderAddress });
  const dedupeKey = emailBellDedupeKey(email);
  let acceptedMatch = null;
  try {
    const { detectEstimateEmailAcceptance } = require('../estimate-email-acceptance');
    acceptedMatch = await detectEstimateEmailAcceptance(db, email, { customerId });
  } catch (_) { acceptedMatch = null; }
  let stats = null;
  try {
    stats = acceptedMatch
      ? await triggerNotification('estimate_email_accepted', {
        ...payload,
        snippet: acceptedMatch.snippet,
        estimateId: acceptedMatch.estimate.id,
        estimateSlug: acceptedMatch.estimate.estimate_slug || null,
        customerId: customerId || acceptedMatch.estimate.customer_id || null,
        receivedAt: acceptedMatch.receivedAt,
      }, dedupeKey ? { dedupeKey } : undefined)
      : await triggerNotification('customer_email_received', payload, dedupeKey ? { dedupeKey } : undefined);
  } finally {
    await finalizeBellClaim(emailId, { lease, reason, delivered: isBellDelivered(stats), nowMs });
  }
  return { rang: wasBellSent(stats), stats };
}

// Delivered/capped rows have BOTH claimed_at and settled_at; sweep-skipped
// unmatched rows have claimed_at IS NULL + settled_at set, so direct callers
// (e.g. staff reclassify -> lead_inquiry) can still claim and ring them once.
async function claimEmailBellLease(rowId, token, allowReclaim, nowMs) {
  let q = db('emails').where({ id: rowId });
  q = allowReclaim
    ? q.whereNull('customer_bell_settled_at').whereRaw('(customer_bell_claimed_at IS NULL OR customer_bell_claimed_at < ?)', [new Date(nowMs - UNLINKED_BELL_LEASE_MS)])
    : q.whereNull('customer_bell_claimed_at');
  return q.update({ customer_bell_claimed_at: token, customer_bell_settled_at: null });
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

async function hasPriorPersonSentToSender(gmailThreadId, fromAddress, receivedAt) {
  const target = normalizeAddress(fromAddress);
  if (!gmailThreadId || !target || !receivedAt || isInternalEmailRecipient(target)) return false;
  const rows = await db('emails as er')
    .where('er.gmail_thread_id', gmailThreadId)
    .whereRaw(personSentFilter('er'))
    .where('er.received_at', '<', new Date(receivedAt))
    .select('er.to_address', 'er.cc_address', 'er.bcc_address');
  return (rows || []).some((row) => [
    ...extractEmailAddresses(row.to_address || ''),
    ...extractEmailAddresses(row.cc_address || ''),
    ...extractEmailAddresses(row.bcc_address || ''),
  ].some((addr) => addr === target));
}

async function matchActionableLeadOrThreadRule(row, category, senderLabel) {
  if (row.auto_action === 'lead_created') return { reason: 'lead_bell_recovery', fromName: senderLabel };
  if (row.auto_action === 'linked_to_existing_lead' && await leadExistedBeforeEmail(row.lead_id, row.received_at)) {
    return { reason: 'open_lead_reply', fromName: senderLabel };
  }
  if (!IN_THREAD_RING_CLASSES.has(category)) return null;
  if (await hasPriorOpenLeadByEmail(row.from_address, row.received_at)) {
    return { reason: 'open_lead_reply', fromName: senderLabel };
  }
  if (await hasPriorPersonSentToSender(row.gmail_thread_id, row.from_address, row.received_at)) {
    return { reason: 'in_thread_reply', fromName: senderLabel };
  }
  return category === 'complaint' ? { reason: 'unlinked_complaint', fromName: `Complaint — ${senderLabel}` } : null;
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
  return matchActionableLeadOrThreadRule(row, category, senderLabel);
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
  if (!row || Boolean(row.customer_id)) return true;
  if (allowReclaim && Boolean(row.customer_bell_settled_at)) return true;
  return isLeaseBlocked(row, allowReclaim, nowMs);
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

function applyCommonSweepFilters(q, nowMs) {
  return q.whereNull('customer_bell_settled_at')
    .whereRaw('(customer_bell_claimed_at IS NULL OR customer_bell_claimed_at < ?)', [new Date(nowMs - UNLINKED_BELL_LEASE_MS)])
    .where({ is_archived: false })
    .whereRaw("NOT COALESCE(jsonb_exists(label_ids::jsonb, 'SPAM'), false)")
    .whereNull('list_unsubscribe');
}

async function settleTerminalRow(row, nowMs) {
  try {
    let q = db('emails').where({ id: row.id }).whereNull('customer_bell_claimed_at').whereNull('customer_bell_settled_at');
    q = row.auto_action == null ? q.whereNull('auto_action') : q.where({ auto_action: row.auto_action });
    await q.update({ customer_bell_settled_at: new Date(nowMs) });
  } catch { /* non-critical */ }
}

function isWithinLeadProcessingGrace(row, nowMs) {
  const isLeadFlow = row.classification === 'lead_inquiry' || row.auto_action === 'lead_created' || row.auto_action === 'linked_to_existing_lead';
  return isLeadFlow && Boolean(row.updated_at) && (nowMs - new Date(row.updated_at).getTime() < LEAD_RECOVERY_GRACE_MS);
}

function isAwaitingInboxLabelRefresh(row, reason, nowMs) {
  if (reason !== 'base_ineligible' || row.is_archived !== false) return false;
  if (parseLabelIds(row.label_ids).includes('INBOX')) return false;
  return hasFreshTimestamp(row.updated_at, THREAD_SETTLE_GRACE_MS, nowMs);
}

function shouldDeferUnmatchedSettlement(row, reason, nowMs) {
  if (isAwaitingInboxLabelRefresh(row, reason, nowMs)) return true;
  if (reason !== 'no_rule_match' || !IN_THREAD_RING_CLASSES.has(row.classification)) return false;
  return hasFreshTimestamp(row.created_at || row.received_at, THREAD_SETTLE_GRACE_MS, nowMs);
}

async function sweepActionableRow(row, rescuedSet, now, nowMs) {
  if (rescuedSet.has(String(row.gmail_id || ''))) {
    const out = await ringSpamRescuedCustomerEmail(row, null, { now, allowReclaim: true }).catch(() => ({ rang: false, reason: 'error' }));
    if (out.reason === 'rescue_ineligible') await settleTerminalRow(row, nowMs);
    return out.rang ? 1 : 0;
  }
  if (isWithinLeadProcessingGrace(row, nowMs)) return 0;
  const out = await maybeRingUnlinkedCustomerBell(row, row.classification ? { category: row.classification } : null, { now, allowReclaim: true })
    .catch(() => ({ rang: false, reason: 'error' }));
  if (!out.rang && (out.reason === 'no_rule_match' || out.reason === 'base_ineligible')) {
    if ((row.classification || out.reason === 'base_ineligible') && !shouldDeferUnmatchedSettlement(row, out.reason, nowMs)) {
      await settleTerminalRow(row, nowMs);
    }
  }
  return out.rang ? 1 : 0;
}

// Durable recovery sweep across three non-starving pages:
//   1. Spam-rescued emails from the durable 48h system_settings registry
//   2. Classified unlinked rows (24h)
//   3. Unclassified saved service-contact rows (24h, covers ordinary classifier failures & cap deferrals)
async function sweepUnclaimedUnlinkedEmailBells(now = new Date()) {
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const rescuedSet = await getActiveSpamRescuedGmailIds(nowMs);
  const rescuedList = [...rescuedSet];
  const rescuedRows = rescuedList.length
    ? await applyCommonSweepFilters(db('emails'), nowMs).whereIn('gmail_id', rescuedList)
      .where('received_at', '>', new Date(nowMs - RESCUE_BELL_MAX_AGE_MS)).orderBy('received_at', 'asc').limit(25)
    : [];
  const classifiedRows = await applyCommonSweepFilters(db('emails'), nowMs)
    .whereNull('customer_id').whereNotNull('classification').whereNotIn('classification', [...NEVER_RING_CLASSES])
    .where('received_at', '>', new Date(nowMs - BELL_MAX_AGE_MS)).orderBy('received_at', 'asc').limit(25);
  const unclassifiedServiceContacts = await applyCommonSweepFilters(db('emails'), nowMs)
    .whereNull('customer_id').whereNull('classification').where('received_at', '>', new Date(nowMs - BELL_MAX_AGE_MS))
    .where((w) => w.where('auto_action', 'like', 'classify_cap_%').orWhere('updated_at', '<', new Date(nowMs - LEAD_RECOVERY_GRACE_MS)))
    .whereRaw(SERVICE_CONTACT_EXISTS_SQL).orderBy('received_at', 'asc').limit(25);
  let rung = 0;
  const seen = new Set();
  for (const row of [...(rescuedRows || []), ...(classifiedRows || []), ...(unclassifiedServiceContacts || [])]) {
    if (!row?.id || seen.has(row.id)) continue;
    seen.add(row.id);
    rung += await sweepActionableRow(row, rescuedSet, now, nowMs);
  }
  return rung;
}

const rescuedLabelIds = (raw) => [...new Set([...parseLabelIds(raw).filter((l) => l !== 'SPAM'), 'INBOX', 'IMPORTANT'])];

function spamRescuedEnvelopeFields(src) {
  return {
    gmail_id: src.gmail_id, gmail_thread_id: src.gmail_thread_id || src.gmail_id,
    from_address: src.from_address, from_name: src.from_name || null, to_address: src.to_address || null,
    cc_address: src.cc_address ?? '', bcc_address: src.bcc_address ?? '',
    subject: src.subject || null, body_text: src.body_text || null, body_html: src.body_html || null,
    snippet: src.snippet || '', has_attachments: Boolean(src.has_attachments),
  };
}

function buildSpamRescuedInsertRow(src, uniqueCustomerId, labelIds, lease, { stagedOnly = false } = {}) {
  return {
    ...spamRescuedEnvelopeFields(src),
    label_ids: JSON.stringify(labelIds), list_unsubscribe: src.list_unsubscribe || null,
    message_id: src.message_id || null, reply_to: src.reply_to || null,
    authentication_results: src.authentication_results || null, received_at: new Date(src.received_at),
    is_read: Boolean(src.is_read), is_starred: Boolean(src.is_starred), is_archived: stagedOnly,
    customer_id: uniqueCustomerId || null, auto_action: null,
    customer_bell_claimed_at: stagedOnly ? null : lease, customer_bell_settled_at: null, updated_at: lease,
  };
}

async function isSpamSenderBlocked(src) {
  return Boolean(await isBlocked(src.from_address, {
    gmailId: src.gmail_id || null, gmailThreadId: src.gmail_thread_id || null,
    authResults: src.authentication_results || null, receivedAt: src.received_at || null,
  }));
}

async function resolveUniqueSpamCustomerId(src) {
  if (src.customer_id) return src.customer_id;
  const unique = await require('./email-actions').findUniqueLiveCustomerByEmail(src.from_address).catch(() => null);
  return unique ? unique.id : null;
}

// Persists durable 48h rescue registry in system_settings BEFORE Gmail removes
// SPAM — immune to concurrent classifier/reclassify extracted_data writes.
async function stageSpamRescuedCustomerEmail(full, { now = new Date() } = {}) {
  const src = full || {};
  if (!src.gmail_id || (await isSpamSenderBlocked(src))) return { staged: false };
  const nowDate = now instanceof Date ? now : new Date(now);
  await recordSpamRescuedGmailId(src.gmail_id, nowDate.getTime());
  const existing = await db('emails').where({ gmail_id: src.gmail_id }).first('id');
  if (!existing) {
    const uniqueCustomerId = await resolveUniqueSpamCustomerId(src);
    const stagedLabels = parseLabelIds(src.label_ids);
    const insertLabels = stagedLabels.length ? stagedLabels : ['SPAM'];
    await db('emails').insert(buildSpamRescuedInsertRow(src, uniqueCustomerId, insertLabels, nowDate, { stagedOnly: true }))
      .onConflict('gmail_id').ignore();
  }
  return { staged: true };
}

async function claimExistingSpamRow(gmailId, labelIds, lease, allowReclaim, nowMs) {
  let q = db('emails').where({ gmail_id: gmailId });
  if (allowReclaim) {
    // Retries never undo newer staff archive or Gmail label changes.
    const rows = await q.where({ is_archived: false })
      .whereRaw("NOT COALESCE(jsonb_exists(label_ids::jsonb, 'SPAM'), false)")
      .whereNull('customer_bell_settled_at')
      .whereRaw('(customer_bell_claimed_at IS NULL OR customer_bell_claimed_at < ?)', [new Date(nowMs - UNLINKED_BELL_LEASE_MS)])
      .update({ customer_bell_claimed_at: lease, updated_at: lease })
      .returning('*');
    return Array.isArray(rows) && rows.length ? rows[0] : null;
  }
  const rows = await q.whereNull('customer_bell_claimed_at').update({
    is_archived: false, label_ids: JSON.stringify(labelIds), customer_bell_claimed_at: lease,
    customer_bell_settled_at: null, updated_at: lease,
  }).returning('*');
  return Array.isArray(rows) && rows.length ? rows[0] : null;
}

async function claimSpamRescuedRow(src, uniqueCustomerId, labelIds, lease, allowReclaim, nowMs) {
  const gmailId = src.gmail_id;
  if (!gmailId) return { claimed: null, alreadyClaimed: true };
  const updated = await claimExistingSpamRow(gmailId, labelIds, lease, allowReclaim, nowMs);
  if (updated) return { claimed: updated, alreadyClaimed: false };
  if (allowReclaim) return { claimed: null, alreadyClaimed: true };
  const existing = await db('emails').where({ gmail_id: gmailId }).first('id', 'customer_bell_claimed_at');
  if (existing?.customer_bell_claimed_at) return { claimed: null, alreadyClaimed: true };
  const inserted = await db('emails').insert(buildSpamRescuedInsertRow(src, uniqueCustomerId, labelIds, lease))
    .onConflict('gmail_id').ignore().returning('*');
  if (Array.isArray(inserted) && inserted.length) return { claimed: inserted[0], alreadyClaimed: false };
  const retried = await claimExistingSpamRow(gmailId, labelIds, lease, false, nowMs);
  return retried ? { claimed: retried, alreadyClaimed: false } : { claimed: null, alreadyClaimed: true };
}

// Atomic DB upsert/refresh + claim + bell for a customer email rescued out of Gmail Spam.
async function ringSpamRescuedCustomerEmail(full, _verdict, { now = new Date(), allowReclaim = false } = {}) {
  const src = full || {};
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const labelIds = rescuedLabelIds(src.label_ids);
  const candidate = { ...src, label_ids: labelIds, is_archived: false };
  if (!isBellBaseEligible(candidate, { maxAgeMs: RESCUE_BELL_MAX_AGE_MS, nowMs })) return { rang: false, reason: 'rescue_ineligible' };
  if (await isSpamSenderBlocked(src)) return { rang: false, reason: 'blocked_sender' };
  await recordSpamRescuedGmailId(src.gmail_id, nowMs);
  const uniqueCustomerId = await resolveUniqueSpamCustomerId(src);
  const lease = new Date(nowMs);
  const { claimed, alreadyClaimed } = await claimSpamRescuedRow(src, uniqueCustomerId, labelIds, lease, allowReclaim, nowMs);
  if (alreadyClaimed || !claimed) return { rang: false, reason: 'already_claimed' };
  if (claimed.classification && NEVER_RING_CLASSES.has(claimed.classification)) {
    await settleOrReleaseClaim(claimed.id, lease, { customer_bell_settled_at: new Date() });
    return { rang: false, reason: 'excluded_class' };
  }
  return ringClaimedEmailBell(claimed, {
    fromName: `${src.from_name || src.from_address} (was in Spam)`,
    customerId: claimed.customer_id || uniqueCustomerId || null, reason: 'spam_rescued', lease, nowMs,
  });
}

module.exports = {
  hashSenderAddress, isAutoReplyOrBounce, isBellBaseEligible, isBellDelivered, emailBellDedupeKey,
  getActiveSpamRescuedGmailIds, isSpamRescuedGmailId, claimEmailBellLease, settleOrReleaseClaim,
  stageSpamRescuedCustomerEmail,
  findSavedServiceContactMatch, maybeRingUnlinkedCustomerBell, sweepUnclaimedUnlinkedEmailBells,
  ringSpamRescuedCustomerEmail, hasPriorBellForEmail,
  BELL_MAX_AGE_MS, RESCUE_BELL_MAX_AGE_MS, UNLINKED_BELL_LEASE_MS, LEAD_RECOVERY_GRACE_MS,
  COMPLAINT_MAX_PER_SENDER_24H, COMPLAINT_MAX_TOTAL_24H, COMPLAINT_CAP_SETTING_KEY, SPAM_RESCUE_REGISTRY_KEY,
};
