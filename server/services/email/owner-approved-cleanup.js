'use strict';

const db = require('../../models/db');
const gmailClient = require('./gmail-client');
const logger = require('../logger');
const {
  OWNER_APPROVED_UNSUB_REASON,
  isProtectedFromAutoBlock,
  domainFromAddress,
  domainMatches,
  normalizeAddress,
} = require('./spam-blocker');
const {
  REGULATORY_ALLOWLIST_DOMAINS,
  GOV_BROADCAST_BULLETIN_DOMAINS,
} = require('./regulatory-email-rules');
const { isInternalEmailRecipient } = require('../../utils/internal-email-recipients');
const { senderMailbox, isVendorWeUse } = require('./vendor-sender');

const OWNER_APPROVED_UNSUB_PROCESSING = 'owner_approved_unsub_processing';
const OWNER_APPROVED_UNSUB_TRASHED = 'owner_approved_unsub_trashed';
const OWNER_APPROVED_UNSUB_CONFIRMED_TRASHED = 'owner_approved_unsub_confirmed_trashed';
const OWNER_APPROVED_UNSUB_TRASH_FAILED = 'owner_approved_unsub_trash_failed';
const APPROVED_CLEANUP_STALE_CLAIM_MS = 60 * 60 * 1000;
const APPROVED_CLEANUP_TERMINAL_ACTIONS = new Set([
  OWNER_APPROVED_UNSUB_TRASHED,
  OWNER_APPROVED_UNSUB_CONFIRMED_TRASHED,
]);
const APPROVED_CLEANUP_RETRY_ACTIONS = new Set([
  OWNER_APPROVED_UNSUB_PROCESSING,
  OWNER_APPROVED_UNSUB_TRASH_FAILED,
]);
const CLAIMABLE_PRIOR_ACTIONS = [
  '',
  'newsletter_kept',
  'spam_reclassifying',
  OWNER_APPROVED_UNSUB_TRASH_FAILED,
];

function safeErrCode(err) {
  return err?.code || err?.name || 'unknown_error';
}

function parseLabelIds(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function hasActiveCleanupLabels(rawLabels) {
  const labels = parseLabelIds(rawLabels);
  if (!labels) return false;
  const hasActiveDeliveryLabel = labels.includes('INBOX') || labels.includes('SPAM');
  const hasExcludedLabel = labels.includes('TRASH') || labels.includes('SENT') || labels.includes('DRAFT');
  return hasActiveDeliveryLabel && !hasExcludedLabel;
}

async function resolveCleanupDeliveryState(email) {
  if (email.skip_approved_cleanup === true) return 'ineligible';
  const action = String(email.auto_action || '');
  if (action === 'spam_reclassifying') return 'eligible';
  if (APPROVED_CLEANUP_RETRY_ACTIONS.has(action)) {
    try {
      const liveLabels = parseLabelIds(await gmailClient.getMessageLabels(email.gmail_id));
      if (liveLabels && liveLabels.includes('TRASH')) return 'already_trashed';
      return hasActiveCleanupLabels(liveLabels) ? 'eligible' : 'abandoned';
    } catch (err) {
      logger.warn(`[email-actions] Approved-sender retry label check failed (email ${email.id}, code=${safeErrCode(err)})`);
      return 'defer';
    }
  }
  return !email.is_archived && hasActiveCleanupLabels(email.label_ids) ? 'eligible' : 'ineligible';
}

async function abandonCleanupRetry(email, database, now) {
  await database('emails')
    .where({ id: email.id, auto_action: email.auto_action })
    .update({ auto_action: 'newsletter_kept', is_archived: true, updated_at: now })
    .catch(() => {});
  return { matched: true, settled: true };
}

async function readPriorUnsubscribeOutcome(emailId, database) {
  const prior = await database('email_unsubscribe_log').where({ email_id: emailId }).first().catch(() => null);
  if (!prior || prior.status === 'claimed') return { method: 'none', confirmed: false };
  return { method: prior.unsubscribe_method || 'none', confirmed: prior.status === 'confirmed' };
}

function isProtectedRegulatoryDomain(domain) {
  return domainMatches(domain, REGULATORY_ALLOWLIST_DOMAINS)
    || domainMatches(domain, GOV_BROADCAST_BULLETIN_DOMAINS);
}

async function findEligibleApprovedCleanupRow(email, database) {
  const fromAddress = senderMailbox(email.from_address) || normalizeAddress(email.from_address);
  const domain = domainFromAddress(fromAddress);
  if (!domain) return null;

  const approvedRow = await database('blocked_email_senders')
    .whereRaw('LOWER(email_address) = ?', [fromAddress])
    .where({ reason: OWNER_APPROVED_UNSUB_REASON })
    .first();
  if (!approvedRow || approvedRow.domain) return null;

  const { hasAlignedAuth } = require('./inbox-hygiene');
  if (!hasAlignedAuth(email.authentication_results, domain, { strict: true })) {
    logger.warn(`[email-actions] Approved-sender cleanup refused: strict auth failed (email ${email.id})`);
    return null;
  }

  if (isInternalEmailRecipient(fromAddress)
    || isProtectedRegulatoryDomain(domain)
    || await isVendorWeUse(email)
    || await isProtectedFromAutoBlock(email, fromAddress, domain, { failClosed: true })) {
    logger.warn(`[email-actions] Approved-sender cleanup refused for protected sender (email ${email.id})`);
    return null;
  }
  return approvedRow;
}

async function claimApprovedCleanupRow(email, database, now) {
  const staleCutoff = new Date(now.getTime() - APPROVED_CLEANUP_STALE_CLAIM_MS);
  const claimed = await database('emails')
    .where({ id: email.id })
    .whereRaw(
      "(COALESCE(auto_action, '') IN (?, ?, ?, ?) OR (auto_action = ? AND updated_at < ?))",
      [...CLAIMABLE_PRIOR_ACTIONS, OWNER_APPROVED_UNSUB_PROCESSING, staleCutoff],
    )
    .update({
      auto_action: OWNER_APPROVED_UNSUB_PROCESSING,
      updated_at: now,
    });
  return Number(claimed) > 0;
}

async function runApprovedUnsubscribeBestEffort(email) {
  try {
    const { autoUnsubscribe } = require('./auto-unsubscribe');
    return (await autoUnsubscribe(email)) || { method: 'none', confirmed: false };
  } catch (err) {
    logger.warn(`[email-actions] Approved-sender unsubscribe failed (email ${email.id}, code=${safeErrCode(err)})`);
    return { method: 'none', confirmed: false };
  }
}

async function trashAndSettleApprovedCleanup(email, approvedRow, unsubResult, database, now, { skipTrash = false } = {}) {
  try {
    if (!skipTrash) await gmailClient.trashMessage(email.gmail_id);
  } catch (err) {
    await database('emails')
      .where({ id: email.id, auto_action: OWNER_APPROVED_UNSUB_PROCESSING })
      .update({ auto_action: OWNER_APPROVED_UNSUB_TRASH_FAILED, is_archived: false, updated_at: new Date() })
      .catch(() => {});
    logger.warn(`[email-actions] Approved-sender Gmail trash failed (email ${email.id}, gmail_id=${email.gmail_id}, code=${safeErrCode(err)})`);
    return { matched: true, settled: false };
  }

  const finalAction = unsubResult.confirmed === true
    ? OWNER_APPROVED_UNSUB_CONFIRMED_TRASHED
    : OWNER_APPROVED_UNSUB_TRASHED;
  const settledAt = now instanceof Date ? now : new Date(now);
  const mergedExtracted = database.raw(
    "COALESCE(extracted_data::jsonb, '{}'::jsonb) || jsonb_build_object('approved_cleanup_at', ?::text, 'approved_cleanup_unsub', ?::text, 'approved_cleanup_confirmed', ?::boolean)",
    [settledAt.toISOString(), String(unsubResult.method || 'none'), Boolean(unsubResult.confirmed)],
  );
  const preservedClassification = database.raw(
    "COALESCE(NULLIF(classification, ''), 'marketing_newsletter')",
  );
  try {
    const settledCount = await database('emails')
      .where({ id: email.id, auto_action: OWNER_APPROVED_UNSUB_PROCESSING })
      .update({
        is_archived: true,
        classification: preservedClassification,
        auto_action: finalAction,
        extracted_data: mergedExtracted,
        updated_at: settledAt,
      });
    if (Number(settledCount) === 0) {
      logger.warn(`[email-actions] Approved-sender settlement skipped: claim ownership lost (email ${email.id})`);
      return { matched: true, settled: false };
    }
    await database('blocked_email_senders')
      .where({ id: approvedRow.id })
      .increment('blocked_count', 1)
      .catch(() => {});
  } catch (err) {
    logger.error(`[email-actions] Approved-sender settlement DB update failed after Trash (email ${email.id}, code=${safeErrCode(err)})`);
    return { matched: true, settled: false };
  }

  logger.info(
    `[email-actions] Approved-sender cleanup settled ${finalAction} for email ${email.id} (gmail_id=${email.gmail_id}, unsub=${unsubResult.method || 'none'})`,
  );
  return { matched: true, settled: true };
}

/**
 * Owner-approved exact-sender cleanup (owner ruling 2026-12-15):
 * ONLY exact senders in blocked_email_senders with reason='owner_approved_unsub'
 * (domain IS NULL) and strict Gmail authentication get claimed atomically,
 * unsubscribed (best-effort), and moved to Gmail Trash (30-day undo, never
 * permanent delete). Returns `{ matched, settled }` so callers never overwrite
 * active claims, completed trashes, or retryable trash failures with
 * `newsletter_kept`.
 */
const DELIVERY_EARLY_RETURN = {
  defer: { matched: true, settled: false },
  ineligible: { matched: false, settled: false },
};

async function maybeHandleOwnerApprovedCleanup(email, { database = db, now = new Date() } = {}) {
  if (!email || !email.id || !email.gmail_id || !email.from_address) return { matched: false, settled: false };
  if (APPROVED_CLEANUP_TERMINAL_ACTIONS.has(email.auto_action)) return { matched: true, settled: true };
  const deliveryState = await resolveCleanupDeliveryState(email);
  if (deliveryState === 'abandoned') return abandonCleanupRetry(email, database, now);
  if (DELIVERY_EARLY_RETURN[deliveryState]) return DELIVERY_EARLY_RETURN[deliveryState];

  const approvedRow = await findEligibleApprovedCleanupRow(email, database);
  if (!approvedRow) return { matched: false, settled: false };
  if (!(await claimApprovedCleanupRow(email, database, now))) return { matched: true, settled: false };

  const alreadyTrashed = deliveryState === 'already_trashed';
  const unsubResult = alreadyTrashed
    ? await readPriorUnsubscribeOutcome(email.id, database)
    : await runApprovedUnsubscribeBestEffort(email);
  return trashAndSettleApprovedCleanup(email, approvedRow, unsubResult, database, now, { skipTrash: alreadyTrashed });
}

module.exports = {
  OWNER_APPROVED_UNSUB_PROCESSING,
  OWNER_APPROVED_UNSUB_TRASHED,
  OWNER_APPROVED_UNSUB_CONFIRMED_TRASHED,
  OWNER_APPROVED_UNSUB_TRASH_FAILED,
  maybeHandleOwnerApprovedCleanup,
};
