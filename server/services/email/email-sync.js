const db = require('../../models/db');
const gmailClient = require('./gmail-client');
const logger = require('../logger');
const { isBlocked } = require('./spam-blocker');
const { isInternalEmailRecipient } = require('../../utils/internal-email-recipients');
const { STALE_EMAIL_MAX_AGE_MS, STALE_EMAIL_SKIPPED, isStaleInboundEmail } = require('./email-staleness');

const RECOVERY_LOOKBACK_BUFFER_MS = 2 * 24 * 60 * 60 * 1000;
const isHistoryExpiredError = (err) => Boolean(err)
  && (Number(err.code) === 404 || Number(err.status) === 404 || Number(err.response?.status) === 404 || err.code === 'HISTORY_BACKLOG_EXCEEDED');
const HISTORY_EXPIRED_ERROR = 'History expired, will full sync next run';
function buildRecoveryPlan(state, now = new Date()) {
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const maxLookbackMs = nowMs - STALE_EMAIL_MAX_AGE_MS;
  const rawLastSyncMs = state?.last_sync_at ? new Date(state.last_sync_at).getTime() : NaN;
  const trustedLastSyncMs = (!state?.errors || state.errors === HISTORY_EXPIRED_ERROR) ? rawLastSyncMs : NaN;
  const rawStartMs = Number.isFinite(trustedLastSyncMs) ? Math.max(trustedLastSyncMs - RECOVERY_LOOKBACK_BUFFER_MS, maxLookbackMs) : maxLookbackMs;
  const safeStartMs = Math.min(rawStartMs, nowMs - RECOVERY_LOOKBACK_BUFFER_MS);
  const gapTruncated = Number.isFinite(rawLastSyncMs) && rawLastSyncMs < maxLookbackMs;
  return { query: `after:${Math.floor(safeStartMs / 1000)}`, gapTruncated, gapStartAt: gapTruncated ? new Date(rawLastSyncMs) : null, windowStartAt: new Date(safeStartMs) };
}
const buildRecoveryListQuery = (state, now = new Date()) => buildRecoveryPlan(state, now).query;
function fullSyncListPlan(state, initialConnect) {
  if (initialConnect) return { query: '', label: 'initial', gapTruncated: false, gapStartAt: null, windowStartAt: null };
  const plan = buildRecoveryPlan(state);
  return { ...plan, label: `recovery ${plan.query}` };
}
async function reportRecoveryGapIfTruncated(plan) {
  if (!plan?.gapTruncated || !plan.gapStartAt) return;
  const gapDay = plan.gapStartAt.toISOString().slice(0, 10);
  logger.warn(`[email-sync] Recovery window capped at 14d — skipped gap ${plan.gapStartAt.toISOString()}..${plan.windowStartAt.toISOString()}`);
  try {
    await require('../admin-alert-compose').raiseAdminAlert('system', {
      area: 'System', action: 'review skipped Gmail archive gap', why: 'Gmail sync was offline over two weeks, so older mail was not backfilled.',
      severity: 'needs-you', link: '/admin/communications#tab=email', subject: { type: 'check', id: `email-sync-gap:${gapDay}` }, doneWhen: 'office_checked', who: 'person',
    }, {
      bell: true, dedupeKey: `email-sync-gap:${gapDay}`,
      detail: `Recovery scanned from ${plan.windowStartAt.toISOString()}; messages between ${plan.gapStartAt.toISOString()} and ${plan.windowStartAt.toISOString()} were not backfilled.`,
      metadata: { source: 'email-sync-recovery-gap', gapStartAt: plan.gapStartAt.toISOString(), windowStartAt: plan.windowStartAt.toISOString() },
    });
  } catch (err) { logger.error(`[email-sync] recovery-gap alert failed: ${err.message}`); }
}
const isFullSyncBackfillMessage = (parsed, initialConnect, scanBoundary) => {
  const receivedTs = parsed.received_at ? new Date(parsed.received_at).getTime() : 0;
  return (initialConnect && Boolean(scanBoundary) && receivedTs < scanBoundary.getTime()) || isStaleInboundEmail(parsed);
};
async function applySkipLiveAutomationFields(emailData, parsed, backfill) {
  const labelIds = parsed.label_ids || [];
  emailData.is_archived = !labelIds.includes('INBOX') || labelIds.includes('TRASH');
  emailData.auto_action = backfill ? 'backfill_skipped' : STALE_EMAIL_SKIPPED;
  if (await bellClaimColumnExists()) emailData.customer_bell_settled_at = new Date();
}
async function maybeTrashBlockedInbound(parsed, emailData, skipLiveAutomation, approvalControlEarly) {
  if (skipLiveAutomation || approvalControlEarly) return null;
  if (!(await isBlocked(parsed.from_address, { gmailId: parsed.gmail_id, gmailThreadId: parsed.gmail_thread_id, authResults: parsed.authentication_results, receivedAt: parsed.received_at }))) return null;
  try { await gmailClient.trashMessage(parsed.gmail_id); } catch { /* non-critical */ }
  Object.assign(emailData, { is_archived: true, classification: 'spam', auto_action: 'blocked_sender_trashed' });
  const blockedInsert = await db('emails').insert(emailData).onConflict('gmail_id').ignore().returning('id');
  return blockedInsert.length > 0;
}
async function persistEmailWithAttachments(emailData, attachments) {
  return db.transaction(async (trx) => {
    const rows = await trx('emails').insert(emailData).onConflict('gmail_id').ignore().returning('*');
    if (rows.length && attachments?.length > 0) await trx('email_attachments').insert(attachments.map((att) => attachmentRow(rows[0].id, att)));
    return rows;
  });
}

// Prevent concurrent syncs from racing on email_sync_state counters.
let SYNC_IN_FLIGHT = null;

// Consecutive failed incremental runs (2 minutes apart) per Gmail message id,
// and the failing messages already passed (their alert stands). This process
// only: a restart starts the count again, which only adds retries. Both are
// kept until the message succeeds, answers 404, or the cursor moves past it:
// a passed message stays passed while another one holds the cursor, so two
// failing messages can never take turns holding it.
const MESSAGE_RETRY_RUNS = 15;
const messageFailures = new Map();
const passedMessages = new Set();
// Per-email background classification guard: prevents overlapping sync runs
// from firing duplicate paid classifier calls for the same row and bounds
// retry attempts after repeated failures.
const MAX_CLASSIFY_RETRIES = 3;
const classifyingEmailIds = new Set();
const classifyAttempts = new Map();
function scheduleBackgroundClassify(email) {
  if (!email?.id) return;
  const key = String(email.id);
  const attempts = classifyAttempts.get(key) || 0;
  if (classifyingEmailIds.has(key) || attempts >= MAX_CLASSIFY_RETRIES) return;
  classifyingEmailIds.add(key);
  classifyAttempts.set(key, attempts + 1);
  const { classifyEmail } = require('./email-classifier');
  setImmediate(() => {
    classifyEmail(email)
      .then((res) => { if (res) classifyAttempts.delete(key); })
      .catch((err) => {
        logger.error(`[email-sync] Classification failed for ${email.id}: ${err?.message || err}`);
      })
      .finally(() => { classifyingEmailIds.delete(key); });
  });
}
function forgetMessage(gmailId) {
  messageFailures.delete(gmailId);
  passedMessages.delete(gmailId);
}

// A failed message (not a 404): true while it holds the
// cursor for a retry next run. After MESSAGE_RETRY_RUNS runs it is passed,
// once the office has an alert to read it in Gmail, and only in a run that
// stored other new mail: then the fault is this message's own. When every
// message fails (a Gmail outage, a deploy that breaks the insert), nothing
// is passed, and the held window replays once the fault is fixed.
async function holdForRetry(gmailId, othersStored) {
  const runs = (messageFailures.get(gmailId) || 0) + 1;
  messageFailures.set(gmailId, runs);
  if (!passedMessages.has(gmailId) && othersStored && runs >= MESSAGE_RETRY_RUNS && await alertSkippedMessage(gmailId)) {
    passedMessages.add(gmailId);
  }
  return !passedMessages.has(gmailId);
}

// The record of a message the incremental sync passes after
// MESSAGE_RETRY_RUNS failed runs: one needs-you alert per message, so the
// office reads it in Gmail. True when the alert row stands (written now, or
// already open under the same key; `bell: true` is never muted by the bell
// policy); otherwise the cursor stays held and the next run asks again.
async function alertSkippedMessage(gmailId) {
  try {
    const { raiseAdminAlert } = require('../admin-alert-compose');
    const alert = await raiseAdminAlert('alert', {
      area: 'Comms',
      action: 'read a skipped email in Gmail',
      why: 'An incoming email kept failing to save, so the portal inbox skipped it.',
      severity: 'needs-you',
      link: '/admin/communications#tab=email',
      subject: { type: 'check', id: String(gmailId) },
      doneWhen: 'office_checked',
      who: 'person',
    }, {
      bell: true, dedupeKey: `email-sync-skip:${gmailId}`, metadata: { gmailId }, detail: `Gmail message id: ${gmailId}`,
    });
    return Boolean(alert?.id);
  } catch (err) {
    logger.error(`[email-sync] skipped-message alert failed for ${gmailId}: ${err.message}`);
    return false;
  }
}

const { withRunBudget } = require('../spend-write-guard');

async function syncEmails() {
  if (SYNC_IN_FLIGHT) return SYNC_IN_FLIGHT;
  SYNC_IN_FLIGHT = withRunBudget('writer:email_expense', async () => {
    const connected = await gmailClient.isConnected();
    if (!connected) return { newEmails: 0, error: 'Gmail not connected' };

    const state = await db('email_sync_state').first();

    // Durable retry for the customer-email bell: Gmail never re-emits a
    // message, so a claim released by a transient delivery failure would be
    // lost forever without this — every run re-offers unclaimed eligible
    // rows (idempotent via the atomic claim) (hook P1).
    await sweepUnclaimedCustomerEmailBells().catch((err) => logger.warn(`[email-sync] bell sweep failed: ${err.message}`));
    // Zelle notice claims a crashed sync never finished are parked for the
    // operator on the same cadence (every run), not only when the next
    // bank-feed notice happens to arrive.
    await require('../zelle-notice-reconciler').sweepStaleClaims().catch((err) => logger.warn(`[email-sync] Zelle stale-claim sweep failed: ${err.message}`));
    // Durable retry for regulatory owner alerts whose initial trigger
    // transiently failed (or whose pod crashed before executeAutoAction ran).
    const emailActions = require('./email-actions');
    if (typeof emailActions.sweepPendingRegulatoryAlerts === 'function') {
      await emailActions.sweepPendingRegulatoryAlerts()
        .catch((err) => logger.warn(`[email-sync] regulatory alert sweep failed: ${err.message}`));
    }
    const result = state?.last_history_id ? await incrementalSync(state) : await fullSync(state);
    if (!result?.error) {
      await require('./unlinked-email-bell').sweepUnclaimedUnlinkedEmailBells()
        .catch((err) => logger.warn(`[email-sync] unlinked bell sweep failed: ${err.message}`));
    }
    const { sweepDeferredClassifications } = require('./email-classifier');
    setImmediate(() => sweepDeferredClassifications({ batchSize: 10 }).catch((err) => logger.warn(`[email-sync] deferred classify sweep failed: ${err.message}`)));
    return result;
  }).finally(() => { SYNC_IN_FLIGHT = null; });
  return SYNC_IN_FLIGHT;
}

async function fullSync(state) {
  logger.info('[email-sync] Starting full sync (first run)');
  let newEmails = 0;

  try {
    // Anchor the incremental cursor at the CURRENT mailbox historyId,
    // captured BEFORE the scan. The message loop below ends on the OLDEST
    // message (Gmail lists newest-first), and storing that stale position
    // hands the next incremental run a backlog deep enough to re-trigger
    // the full-resync fallback — an endless full-download loop. Changes
    // landing DURING the scan replay through the first incremental run
    // (upserts are idempotent).
    const anchorHistoryId = await gmailClient.getProfileHistoryId().catch(() => null);
    const fullSyncLimit = process.env.GMAIL_FULL_SYNC_LIMIT
      ? Number.parseInt(process.env.GMAIL_FULL_SYNC_LIMIT, 10)
      : null;
    // First connect: persist the scan boundary ONCE, before the remote
    // listing begins, and reuse it on every retry — mail received after it
    // (during the listing, or between a failed pass and its retry) is new
    // and takes the normal path (codex P1).
    const initialConnect = !state?.initial_sync_completed_at;
    let scanBoundary = state?.initial_scan_started_at ? new Date(state.initial_scan_started_at) : null;
    if (initialConnect && !scanBoundary && state?.id) {
      scanBoundary = new Date();
      await db('email_sync_state').where('id', state.id).whereNull('initial_scan_started_at').update({ initial_scan_started_at: scanBoundary });
      const fresh = await db('email_sync_state').where('id', state.id).first('initial_scan_started_at');
      if (fresh?.initial_scan_started_at) scanBoundary = new Date(fresh.initial_scan_started_at); // another pod may have won
    }
    const syncPlan = fullSyncListPlan(state, initialConnect);
    const messages = await gmailClient.listMessages(syncPlan.query, Number.isFinite(fullSyncLimit) ? fullSyncLimit : null);
    logger.info(`[email-sync] Full sync (${syncPlan.label}): fetching ${messages.length} messages`);
    await reportRecoveryGapIfTruncated(syncPlan);
    // fullSync serves two cases: first connect (mailbox HISTORY, never
    // notify) and expired-history-cursor recovery (bounded to recent mail).
    // initial_sync_completed_at is written once when a full sync COMPLETES.
    let succeededMessages = 0;
    const failed = [];
    for (const msg of messages) {
      try {
        const parsed = await gmailClient.getMessage(msg.id);
        const backfill = isFullSyncBackfillMessage(parsed, initialConnect, scanBoundary);
        const inserted = await upsertEmail(parsed, { backfill });
        forgetMessage(msg.id);
        succeededMessages += 1;
        if (inserted) newEmails++;
      } catch (err) {
        // 404 = deleted mid-scan (benign). Anything else means this message
        // is NOT stored, and it predates the pre-scan anchor — no future
        // incremental run would ever see it again.
        const gone = err.code === 404 || err.response?.status === 404;
        if (gone) forgetMessage(msg.id);
        else failed.push(msg.id);
        logger.warn(`[email-sync] Failed to fetch message ${msg.id}: ${err.message}`);
      }
    }

    let held = 0;
    for (const msgId of failed) {
      if (await holdForRetry(msgId, succeededMessages > 0)) held += 1;
    }

    if (held > 0 || !anchorHistoryId) {
      // Withhold the cursor so the next 2-minute run re-runs the full sync
      // (upserts are idempotent). Anchoring past a missed message would
      // drop it from the portal permanently — and there is NO safe fallback
      // anchor when getProfile failed: the last iterated message is the
      // OLDEST one, and a cursor that old re-triggers the expired-history
      // full resync in a loop.
      const why = held > 0
        ? `${held} message(s) failed`
        : 'no current history anchor (getProfile failed)';
      await db('email_sync_state').where('id', state.id).update({
        errors: `full sync incomplete: ${why} — retrying next run`,
      });
      if (newEmails > 0) {
        await db('email_sync_state').where('id', state.id).increment('emails_synced', newEmails);
      }
      logger.warn(`[email-sync] Full sync incomplete (${why}) — cursor withheld for retry`);
      return { newEmails, fullSync: true, retry: true };
    }

    // Cursor is advancing past any passed poison messages: forget their counts.
    failed.forEach(forgetMessage);

    await db('email_sync_state').where('id', state.id).update({
      last_history_id: anchorHistoryId,
      last_sync_at: new Date(),
      // First COMPLETED full sync — set once, never cleared (see migration
      // 20260828000041); later full syncs are recoveries, not first connects.
      ...(state?.initial_sync_completed_at ? {} : { initial_sync_completed_at: new Date() }),
      errors: null,
    });
    if (newEmails > 0) {
      await db('email_sync_state').where('id', state.id).increment('emails_synced', newEmails);
    }

    logger.info(`[email-sync] Full sync complete: ${newEmails} emails stored`);
    return { newEmails, fullSync: true };
  } catch (err) {
    logger.error(`[email-sync] Full sync failed: ${err.message}`);
    await db('email_sync_state').where('id', state.id).update({
      errors: err.message,
    });
    return { newEmails: 0, error: err.message };
  }
}

async function incrementalSync(state) {
  let newEmails = 0;
  let latestHistoryId = state.last_history_id;

  try {
    const history = await gmailClient.getHistory(state.last_history_id);

    if (!history.history) {
      // No new changes
      await db('email_sync_state').where('id', state.id).update({
        last_sync_at: new Date(),
        errors: null,
      });
      return { newEmails: 0 };
    }

    const messageIds = new Set();
    for (const entry of history.history) {
      if (entry.messagesAdded) {
        for (const m of entry.messagesAdded) {
          messageIds.add(m.message.id);
        }
      }
      if (entry.messagesDeleted) {
        for (const m of entry.messagesDeleted) {
          if (m.message?.id) messageIds.add(m.message.id);
        }
      }
      // Also handle label changes (read/unread/starred)
      if (entry.labelsAdded || entry.labelsRemoved) {
        const msgs = [...(entry.labelsAdded || []), ...(entry.labelsRemoved || [])];
        for (const m of msgs) {
          if (m.message?.id) messageIds.add(m.message.id);
        }
      }
    }

    if (history.historyId) latestHistoryId = history.historyId;

    // A message that failed (fetch or store, anything but 404) keeps the
    // previous cursor, so the next run re-lists it; Gmail never offers it
    // again once the cursor passes it (upserts are idempotent). A message
    // is held for MESSAGE_RETRY_RUNS runs, then passed (see holdForRetry): one message that always fails must not hold
    // the cursor until the backlog forces a whole-mailbox full sync.
    let held = 0;
    let succeededMessages = 0;
    const failed = [];
    for (const msgId of messageIds) {
      try {
        // The cursor advances only to the listing's own historyId. A message
        // changed after the listing carries a later historyId; moving the
        // cursor there would pass changes made in between, such as an email
        // that arrived during this loop.
        const parsed = await gmailClient.getMessage(msgId);
        const inserted = await upsertEmail(parsed);
        forgetMessage(msgId);
        succeededMessages += 1;
        if (inserted) newEmails++;
      } catch (err) {
        if (err.code === 404 || err.response?.status === 404) {
          forgetMessage(msgId);
          await db('emails').where('gmail_id', msgId).update({
            is_archived: true,
            updated_at: new Date(),
          });
        } else {
          logger.warn(`[email-sync] Failed to fetch message ${msgId}: ${err.message}`);
          failed.push(msgId);
        }
      }
    }
    for (const msgId of failed) {
      if (await holdForRetry(msgId, succeededMessages > 0)) held += 1;
    }

    await db('email_sync_state').where('id', state.id).update({
      last_history_id: held ? state.last_history_id : latestHistoryId,
      ...(held ? {} : { last_sync_at: new Date() }),
      errors: held ? `incremental sync incomplete: ${held} message(s) failed — cursor withheld, retrying next run` : null,
    });
    // The cursor moved past every failed message: none is listed again.
    if (!held) failed.forEach(forgetMessage);
    if (newEmails > 0) {
      await db('email_sync_state').where('id', state.id).increment('emails_synced', newEmails);
      logger.info(`[email-sync] Incremental sync: ${newEmails} new, ${messageIds.size} checked`);
    }
    return { newEmails };
  } catch (err) {
    // If historyId is expired (404) or history backlog overflowed 50 pages, reset for bounded recovery
    if (isHistoryExpiredError(err)) {
      logger.warn('[email-sync] History ID expired, resetting for bounded recovery sync');
      await db('email_sync_state').where('id', state.id).update({
        last_history_id: null,
        errors: 'History expired, will full sync next run',
      });
      return { newEmails: 0, error: 'History expired, will resync' };
    }
    logger.error(`[email-sync] Incremental sync failed: ${err.message}`);
    await db('email_sync_state').where('id', state.id).update({
      errors: err.message,
    });
    return { newEmails: 0, error: err.message };
  }
}

const attachmentRow = (emailId, att) => ({
  email_id: emailId,
  gmail_attachment_id: att.gmail_attachment_id,
  filename: att.filename,
  mime_type: att.mime_type,
  size_bytes: att.size_bytes,
});

// Rows stored without attachment rows by design (see the outbound and
// blocked-sender branches of upsertEmail).
const SKIPPED_STORE_ACTIONS = new Set(['outbound_skipped', 'blocked_sender_trashed']);

// A row whose attachment rows were cut short before they committed with it
// gets the missing ones back when Gmail lists the message again. Insert
// only: the invoice processor keeps its results on the stored rows. Gmail
// attachment ids change between fetches, so a file is matched on name, type
// and size, counted (two identical files stay two rows). The email row lock
// keeps two syncs from adding the same file twice.
async function addMissingAttachmentRows(emailId, attachments) {
  if (!attachments?.length) return;
  // Every re-list of a complete row stops here, without a lock.
  const [{ count }] = await db('email_attachments').where('email_id', emailId).count('* as count');
  if (Number(count) >= attachments.length) return;
  const fileKey = (a) => JSON.stringify([a.filename || '', a.mime_type || '', Number(a.size_bytes) || 0]);
  await db.transaction(async (trx) => {
    await trx('emails').where('id', emailId).forUpdate().first('id');
    const stored = new Map();
    for (const row of await trx('email_attachments').where('email_id', emailId).select('filename', 'mime_type', 'size_bytes')) {
      stored.set(fileKey(row), (stored.get(fileKey(row)) || 0) + 1);
    }
    const missing = attachments.filter((att) => {
      const left = stored.get(fileKey(att)) || 0;
      stored.set(fileKey(att), left - 1);
      return left <= 0;
    });
    if (missing.length) await trx('email_attachments').insert(missing.map((att) => attachmentRow(emailId, att)));
  });
}

function replyToInvalidOnInsert(parsed) {
  return parsed.reply_to_invalid != null ? Boolean(parsed.reply_to_invalid) : null;
}

function resolveReplyToFields(existing, parsed) {
  if (parsed.reply_to_invalid === true) {
    return { reply_to: null, reply_to_invalid: true };
  }
  if (parsed.reply_to_invalid === false) {
    return { reply_to: parsed.reply_to || null, reply_to_invalid: false };
  }
  return {
    reply_to: parsed.reply_to || existing.reply_to || null,
    reply_to_invalid: existing.reply_to_invalid ?? null,
  };
}

function buildInitialExtractedData(vendorMatch, parsed) {
  const hasReplyHeader = Boolean(parsed.in_reply_to || parsed.has_references);
  if (!vendorMatch && !parsed.list_unsubscribe && !hasReplyHeader) return null;
  return JSON.stringify({
    ...(vendorMatch ? {
      vendor_name: vendorMatch.vendor_name,
      vendor_domain: vendorMatch.domain,
      expense_category: vendorMatch.expense_category,
      primary_contact: vendorMatch.primary_contact,
    } : {}),
    ...(parsed.list_unsubscribe ? { list_unsubscribe: parsed.list_unsubscribe } : {}),
    ...(hasReplyHeader ? { has_reply_header: true } : {}),
  });
}

function withReplyHeaderMeta(parsed) {
  if (!parsed?.in_reply_to && !parsed?.has_references) return {};
  return {
    extracted_data: db.raw(
      "COALESCE(CASE WHEN extracted_data IS NOT NULL AND jsonb_typeof(extracted_data::jsonb) = 'object' THEN extracted_data::jsonb ELSE '{}'::jsonb END, '{}'::jsonb) || '{\"has_reply_header\":true}'::jsonb",
    ),
  };
}

async function upsertEmail(parsed, { backfill = false } = {}) {
  const skipLiveAutomation = backfill || isStaleInboundEmail(parsed);
  const existing = await db('emails').where('gmail_id', parsed.gmail_id).first();

  // Match sender to customer — never when the sender is one of OUR OWN
  // addresses. One customer record carries contact@ on file, so every alert
  // this mailbox sends to itself (backup-drill failures, digests, control
  // messages) and every outbound copy Gmail lists was stored as that
  // customer's email (prod 2026-09-03: 2,319 rows since 2025-06) and rang
  // the "email from a customer" bell. isInternalEmailRecipient is the same
  // owned-address definition the internal digests trust — the email mirror
  // of the SMS owned-number guard in sendSMS (#3829). Migration
  // 20260903000070 unlinks the rows stored before this guard.
  let customerId = null;
  if (parsed.from_address && !isInternalEmailRecipient(parsed.from_address)) {
    // Case-insensitive, live-only, unambiguous single-row match (C2-22):
    // deleted accounts never match, and duplicate accounts sharing an email
    // stay unattributed rather than guessing.
    const customerRows = await db('customers')
      .whereRaw('LOWER(email) = ?', [String(parsed.from_address).trim().toLowerCase()])
      .whereNull('deleted_at')
      .limit(2);
    const customer = Array.isArray(customerRows)
      ? (customerRows.length === 1 ? customerRows[0] : null)
      : customerRows;
    if (customer) customerId = customer.id;
  }

  // Check vendor domain
  const domain = parsed.from_address?.split('@')[1]?.toLowerCase();
  let vendorMatch = null;
  if (domain) {
    vendorMatch = await db('vendor_email_domains')
      .where('domain', domain)
      .first();
  }

  const emailData = {
    gmail_id: parsed.gmail_id,
    gmail_thread_id: parsed.gmail_thread_id,
    from_address: parsed.from_address,
    from_name: parsed.from_name,
    to_address: parsed.to_address,
    // '' when the message had no Cc/Bcc header; NULL only on rows synced
    // before capture existed.
    cc_address: parsed.cc_address ?? '',
    bcc_address: parsed.bcc_address ?? '',
    subject: parsed.subject,
    body_text: parsed.body_text,
    body_html: parsed.body_html,
    snippet: parsed.snippet,
    has_attachments: parsed.has_attachments,
    label_ids: JSON.stringify(parsed.label_ids),
    // parseMessage has always extracted List-Unsubscribe; persisting it is
    // what lets autoUnsubscribe's RFC 8058 one-click method actually fire.
    list_unsubscribe: parsed.list_unsubscribe || null,
    list_unsubscribe_post: parsed.list_unsubscribe_post || null,
    // Message-ID threads reply drafts into the source conversation.
    message_id: parsed.message_id || null,
    // An emoji reaction, and the email it is about (services/email/email-like.js).
    ...(parsed.reaction_emoji && parsed.in_reply_to ? { reaction_emoji: parsed.reaction_emoji, reaction_to: parsed.in_reply_to.trim() } : {}),
    // Validated single-mailbox Reply-To — reply drafts prefer it over a
    // relay's no-reply From address.
    reply_to: parsed.reply_to || null,
    reply_to_invalid: replyToInvalidOnInsert(parsed),
    // Gmail's SPF/DKIM verdict — gates the spam-path unsubscribe and the
    // spam-folder rescue (spoof containment).
    authentication_results: parsed.authentication_results || null,
    received_at: parsed.received_at,
    is_read: parsed.is_read,
    is_starred: parsed.is_starred,
    customer_id: customerId,
    classification: vendorMatch ? 'vendor' : null,
    extracted_data: buildInitialExtractedData(vendorMatch, parsed),
    updated_at: new Date(),
  };

  if (existing) {
    // Crash-recovery: a row inserted by a sync that died before its bell
    // fired is re-seen here. Ring at most once (idempotent on emailId).
    const bellRecovery = await recoverLostCustomerEmailBell(existing, { customerId, parsed, backfill }).catch(() => null);
    const labelIds = parsed.label_ids || [];
    const isArchived = !labelIds.includes('INBOX') || labelIds.includes('TRASH');
    const refreshedFields = {
      // The owned-sender invariant holds on resync too: a row an older pod
      // linked during a rolling deploy (after migration 20260903000070
      // scanned) is unlinked the next time Gmail lists it (GH codex r1 P2).
      ...(existing.customer_id && isInternalEmailRecipient(parsed.from_address) ? { customer_id: null } : {}),
      is_read: parsed.is_read,
      is_starred: parsed.is_starred,
      is_archived: isArchived,
      label_ids: JSON.stringify(labelIds),
      // Backfill the header captures on resync — pre-migration rows would
      // otherwise fail the authentication gates closed forever and never
      // regain unsubscribe/threading capability.
      list_unsubscribe: parsed.list_unsubscribe || existing.list_unsubscribe || null,
      list_unsubscribe_post: parsed.list_unsubscribe_post || existing.list_unsubscribe_post || null,
      message_id: parsed.message_id || existing.message_id || null,
      // Backfill the recipient capture on resync, only where it never
      // happened (NULL): a captured value is never overwritten.
      cc_address: existing.cc_address ?? parsed.cc_address ?? null,
      bcc_address: existing.bcc_address ?? parsed.bcc_address ?? null,
      ...resolveReplyToFields(existing, parsed),
      authentication_results: parsed.authentication_results || existing.authentication_results || null,
      updated_at: new Date(),
    };
    // Update read/starred/archive label status (merge has_reply_header atomically via JSONB || without leaking db.raw onto refreshedExisting)
    await db('emails').where('id', existing.id).update({ ...refreshedFields, ...withReplyHeaderMeta(parsed) });
    // Outbound copies and blocked senders never get attachment rows.
    if (!SKIPPED_STORE_ACTIONS.has(existing.auto_action)) await addMissingAttachmentRows(existing.id, parsed.attachments);
    // Decouple classification from first-insert flag (C2-28): if a prior sync
    // crashed after committing the row but before classifyEmail ran, retry
    // classification here using the refreshed row (including updated auth
    // headers) and guarded by scheduleBackgroundClassify.
    const refreshedExisting = {
      ...existing,
      ...refreshedFields,
      ...(parsed.in_reply_to ? { in_reply_to: parsed.in_reply_to } : {}),
      ...(parsed.has_references ? { has_references: true } : {}),
    };
    if (!skipLiveAutomation && !isArchived && !existing.auto_action
      && (!existing.classification || existing.classification === 'vendor')
      && bellRecovery === 'ineligible'
      && !(await isControlMessage(refreshedExisting))) {
      scheduleBackgroundClassify(refreshedExisting);
    }
    return false; // not new
  }

  // Our own outbound — auto-drafts (GATE_EMAIL_AUTO_DRAFTS) and sent
  // replies — lands in Gmail history like any other message. Store it
  // archived so the thread record is complete, but NEVER classify it or
  // run inbound automation: a generated draft must not appear in the admin
  // inbox, burn a classifier call, or trigger handlers.
  {
    const outboundLabels = parsed.label_ids || [];
    // SENT+INBOX = self-addressed (e.g. an owner control message sent from
    // this mailbox to itself) — that IS inbound mail and stays classified.
    if (outboundLabels.includes('DRAFT')
      || (outboundLabels.includes('SENT') && !outboundLabels.includes('INBOX'))) {
      emailData.is_archived = true;
      emailData.auto_action = 'outbound_skipped';
      const outboundInsert = await db('emails').insert(emailData).onConflict('gmail_id').ignore().returning('id');
      return outboundInsert.length > 0;
    }
  }

  // Approval-control replies ([EA-…] subjects) are exempt from blocklist
  // trashing — a blocklisted-but-allowlisted approver's decision must
  // never be removed from INBOX before the approval poller reads it
  // (Codex #3024 r7). The poller's own sender allowlist + DMARC check
  // remain the authorization gate.
  let approvalControlEarly = false;
  try {
    const { isApprovalControlMessage } = require('../content/email-approvals');
    approvalControlEarly = await isApprovalControlMessage({ subject: parsed.subject, from_address: parsed.from_address });
  } catch { /* module unavailable — fall through to normal handling */ }

  // Check blocklist before inserting — skip blocked senders on live mail only
  // (backfill / >14d historical mail is stored quietly without trashing Gmail).
  const blockedResult = await maybeTrashBlockedInbound(parsed, emailData, skipLiveAutomation, approvalControlEarly);
  if (blockedResult !== null) return blockedResult;

  // Historical / backfill mail is pre-settled at insert so it never burns AI
  // classifier spend, auto-restocks old Amazon receipts, or rings bells.
  if (skipLiveAutomation) await applySkipLiveAutomationFields(emailData, parsed, backfill);
  // The row and its attachment rows commit together: a failed attachment
  // insert rolls the email back as well, so the message fails and the sync
  // retries it whole. A row committed alone would take the existing-row path
  // on the retry, which never stored the rest.
  const inserted = await persistEmailWithAttachments(emailData, parsed.attachments);
  if (!inserted.length) return false;
  if (skipLiveAutomation) return true;
  // A new inbound email from someone on the customer list rings the admin
  // bell like a text does (owner ruling 2026-08-28) — but only AFTER the
  // async classifier has had its say (spam / marketing_newsletter arrive
  // later than the insert), so the bell fires from inside that path below.
  const bellCandidate = customerEmailBellEligible({
    customerId,
    classification: emailData.classification,
    listUnsubscribe: parsed.list_unsubscribe,
    labelIds: parsed.label_ids,
    authenticationResults: parsed.authentication_results,
    fromAddress: parsed.from_address,
    receivedAt: parsed.received_at,
    backfill,
  });
  const [email] = inserted;

  // Amazon "Delivered" email → auto-restock (GATE_PURCHASE_RECEIPT_RESTOCK):
  // deterministic on from_address + subject, entirely independent of the AI
  // classifier below — fire-and-forget so a slow/failed inventory write can
  // never hold up the sync loop or cost a retry of this email. The ~15-min
  // scheduler sweep (purchase-receipts/sweep.js) is the safety net for
  // anything missed here (a process exit before setImmediate runs, etc.).
  try {
    const { gateEnvValue } = require('../../config/feature-gates');
    if (gateEnvValue('GATE_PURCHASE_RECEIPT_RESTOCK')) {
      const sweep = require('../purchase-receipts/sweep');
      if (sweep.isReceiptTriggerEmail(email)) {
        setImmediate(() => {
          sweep.processReceiptEmail(email).catch((err) => {
            logger.error(`[email-sync] purchase receipt restock failed for ${email.id}: ${err?.message || err}`);
          });
        });
      }
    }
  } catch (err) {
    logger.error(`[email-sync] Amazon delivery restock hook failed for ${email.id}: ${err?.message || err}`);
  }

  // list_unsubscribe is already persisted on emailData.extracted_data at insert.
  if (parsed.list_unsubscribe) {
    email.list_unsubscribe = parsed.list_unsubscribe;
  }

  // Deterministic control messages (proof approvals, content approvals) and
  // owner-approved exact-sender cleanup run before AI classification so they
  // never burn a classifier call or reach the customer-bell recovery sweep.
  const preClassifyHandled = await handlePreClassifyEmailHooks(email, { backfill, approvalControlEarly });
  if (preClassifyHandled && await bellClaimColumnExists()) {
    await settleCustomerEmailBell(email.id).catch(() => {});
  }

  // Classify in background (don't block sync). During backfill, propagate
  // skip_approved_cleanup so historical/archived mail is never trashed or
  // unsubscribed by background newsletter classification.
  if (!preClassifyHandled && (!email.classification || email.classification === 'vendor')) {
    const classifyTarget = backfill ? { ...email, skip_approved_cleanup: true } : email;
    const { classifyEmail } = require('./email-classifier');
    if (bellCandidate) {
      // Bell candidates only: classification + bell are AWAITED so the sync
      // cursor never advances past a message whose bell has not happened
      // (a process exit there would otherwise lose it). Everything else
      // keeps the bounded background path — a full mailbox sync must not
      // serialize an LLM call per message (hook P1 ×2).
      // The per-email claim is taken BEFORE classification so a recovery
      // sweep on another pod can't classify (and auto-act on) the same row
      // concurrently — whoever owns the claim classifies + rings (hook P1).
      // Column guard: before migration 20260828000042 runs the lease
      // columns don't exist — fall back to the plain background classify.
      const lease = (await bellClaimColumnExists()) ? await claimCustomerEmailBell(email.id) : null;
      if (lease) {
        const classified = await classifyOwned(classifyTarget);
        await ringCustomerEmailBell(email, { customerId, parsed, classified, lease });
      }
    } else {
      scheduleBackgroundClassify(classifyTarget);
    }
  }

  return true; // new email
}

async function handlePreClassifyEmailHooks(email, { backfill, approvalControlEarly }) {
  let handled = Boolean(approvalControlEarly);
  if (!handled) {
    try {
      const { maybeHandleProofApproval } = require('../newsletter-proof');
      handled = Boolean(await maybeHandleProofApproval(email));
    } catch (err) {
      logger.error(`[email-sync] Proof-approval check failed for ${email.id}: ${err?.message || err}`);
    }
  }
  if (!handled && !backfill) {
    try {
      const { maybeHandleOwnerApprovedCleanup } = require('./email-actions');
      const cleanupOutcome = await maybeHandleOwnerApprovedCleanup(email);
      handled = Boolean(cleanupOutcome?.matched);
    } catch (err) {
      logger.error(`[email-sync] Approved-sender cleanup failed for ${email.id} (code=${err?.code || err?.name || 'unknown_error'})`);
    }
  }
  return handled;
}

const CUSTOMER_EMAIL_BELL_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Re-offer unclaimed, still-eligible customer emails from the last 24h.
 * Cheap (indexed on customer_id / received_at), bounded, idempotent.
 */
// Only a confirmed `true` is cached: a transient schema-check failure must
// not disable the sweep for the process lifetime (hook P1).
let bellClaimColumnKnown = false;
async function bellClaimColumnExists() {
  if (!bellClaimColumnKnown) {
    bellClaimColumnKnown = (await db.schema.hasColumn('emails', 'customer_bell_settled_at').catch(() => false)) === true;
  }
  return bellClaimColumnKnown;
}

async function sweepUnclaimedCustomerEmailBells() {
  if (!(await bellClaimColumnExists())) return 0;
  const { getActiveSpamRescuedGmailIds } = require('./unlinked-email-bell');
  const spamRescuedIds = [...(await getActiveSpamRescuedGmailIds())];
  let q = db('emails')
    .whereNull('customer_bell_settled_at')
    // Unclaimed, or a lease that went stale (process died mid-delivery) —
    // reclaimable, never permanently lost (hook P1).
    .whereRaw('(customer_bell_claimed_at IS NULL OR customer_bell_claimed_at < ?)', [new Date(Date.now() - BELL_LEASE_MS)])
    .whereNotNull('customer_id')
    .where('received_at', '>', new Date(Date.now() - CUSTOMER_EMAIL_BELL_MAX_AGE_MS))
    .where({ is_archived: false })
    // Never prematurely settle SPAM-foldered rows before rescueSpamFolder runs
    // (COALESCE keeps NULL label_ids rows intact), and leave spam-rescued rows
    // to unlinked-email-bell's 48h rescue recovery sweep.
    .whereRaw("NOT COALESCE(jsonb_exists(label_ids::jsonb, 'SPAM'), false)")
    // Terminal exclusions the DB can see (bulk class, List-Unsubscribe)
    // never occupy the page (hook P1 — starvation).
    .whereNull('list_unsubscribe')
    .where((b) => b.whereNull('classification').orWhereNotIn('classification', [...NEVER_RING_CLASSES]));
  if (spamRescuedIds.length) q = q.whereNotIn('gmail_id', spamRescuedIds);
  const rows = await q.orderBy('received_at', 'asc').limit(50);
  let rung = 0;
  for (const row of rows) {
    const parsed = { from_name: row.from_name, from_address: row.from_address, subject: row.subject, label_ids: row.label_ids || [] };
    const outcome = await recoverLostCustomerEmailBell(row, { customerId: row.customer_id, parsed, backfill: false }).catch(() => null);
    if (outcome === 'ineligible' || outcome === 'control') {
      // ('claimed' = another pod owns it; nothing to do here.)
      // Terminally ineligible (unauthenticated sender, not in INBOX, control
      // message): mark handled so it stops occupying the oldest-50 page and
      // can't starve newer eligible rows (hook P1). Only the sweep stamps —
      // the history-replay caller leaves the row for a later replay.
      await settleCustomerEmailBell(row.id).catch(() => {});
    } else if (outcome === 'offered') {
      rung += 1;
    }
  }
  return rung;
}

// Bulk/spam classes the classifier may assign after insert — never ring.
const NEVER_RING_CLASSES = new Set(['spam', 'marketing_newsletter', 'vendor', 'vendor_invoice', 'vendor_communication']);

/**
 * Is this row a control message (newsletter proof reply / [EA-…] content
 * approval reply)? Same two gated checks the insert path makes before
 * classification — the sweep must never classify these (hook P1).
 */
async function isControlMessage(row) {
  try {
    const proof = require('../newsletter-proof');
    if (proof.isProofApprovalEnabled() && proof.parseProofToken(row.subject)) return true;
  } catch { /* module unavailable = not proof traffic */ }
  try {
    const { isApprovalControlMessage } = require('../content/email-approvals');
    return await isApprovalControlMessage({ subject: row.subject, from_address: row.from_address });
  } catch { return false; }
}

/**
 * A row that exists but was never notified (sync died between insert and
 * bell): if it is still an eligible candidate and no bell carries its id,
 * ring now. Idempotent — the bell payload stores emailId.
 * Returns 'ineligible' | 'control' | 'offered' (the sweep stamps the first
 * two as handled; 'offered' means the claim was attempted).
 */
async function recoverLostCustomerEmailBell(existing, { customerId, parsed, backfill }) {
  // Spam-rescued rows own their own 48h bell recovery sweep; returning
  // 'ineligible' lets upsertEmail still run normal safeguarded classification
  // for unclassified rows while sweepUnclaimedCustomerEmailBells excludes them.
  const { isSpamRescuedGmailId } = require('./unlinked-email-bell');
  if (await isSpamRescuedGmailId(existing.gmail_id)) return 'ineligible';
  // A persisted NON-bulk classification (the crash window is after the
  // classifier wrote, before the bell) must not disqualify the row.
  const bulk = existing.classification && NEVER_RING_CLASSES.has(existing.classification);
  if (!customerEmailBellEligible({
    customerId: existing.customer_id || customerId,
    classification: bulk ? existing.classification : null,
    listUnsubscribe: existing.list_unsubscribe,
    labelIds: parsed.label_ids,
    authenticationResults: existing.authentication_results,
    fromAddress: existing.from_address,
    receivedAt: existing.received_at,
    backfill,
  })) return 'ineligible';
  if (existing.is_archived) return 'ineligible';
  if (await isControlMessage(existing)) return 'control';
  // Own the row BEFORE any classifier auto-action can run (hook P1): the
  // claim is the cross-pod lock — a concurrent sweep or the insert path on
  // another pod loses it and does nothing.
  const lease = await claimCustomerEmailBell(existing.id);
  if (!lease) return 'claimed';
  // A row the crash left UNCLASSIFIED (insert landed, classifier never
  // wrote) gets the same awaited classification the insert path gives a
  // bell candidate — otherwise spam without a List-Unsubscribe header could
  // ring through the recovery lane (codex r4). Classifier failure keeps the
  // insert path's fallback: ring (classified:false).
  const classified = (existing.classification || String(existing.auto_action || '').startsWith('classify_cap_processing'))
    ? true : await classifyOwned(existing);
  await ringCustomerEmailBell(existing, {
    customerId: existing.customer_id || customerId, parsed, classified, lease,
    // A stale lease we took over may have died AFTER its bell was written.
    reclaimed: Boolean(existing.customer_bell_claimed_at),
  });
  return 'offered';
}

// Lease length for the per-email claim: long enough to cover the awaited
// classifier + delivery, short enough that a crash is recovered by the next
// few sweeps (2-minute cadence).
const BELL_LEASE_MS = 10 * 60 * 1000;

/**
 * Take the per-email lease (emails.customer_bell_claimed_at): succeeds when
 * the row is unsettled and either unclaimed or its lease went stale. The
 * returned Date is the fence token — settle/release only apply while the
 * row still carries it, so a later reclaimer can't be undone by a stale
 * owner. Null = someone else holds it.
 */
async function claimCustomerEmailBell(emailId) {
  const token = new Date();
  const claimed = await db('emails').where({ id: emailId })
    .whereNull('customer_bell_settled_at')
    .whereRaw('(customer_bell_claimed_at IS NULL OR customer_bell_claimed_at < ?)', [new Date(token.getTime() - BELL_LEASE_MS)])
    .update({ customer_bell_claimed_at: token });
  return claimed ? token : null;
}

/** Terminal: delivered or never-to-ring. Fenced when a token is given. */
async function settleCustomerEmailBell(emailId, token = null) {
  let q = db('emails').where({ id: emailId }).whereNull('customer_bell_settled_at');
  if (token) q = q.where('customer_bell_claimed_at', token);
  return q.update({ customer_bell_settled_at: new Date() });
}

/** Classify a row this process owns. Returns whether classification wrote. */
async function classifyOwned(email) {
  const { classifyEmail } = require('./email-classifier');
  try {
    await classifyEmail(email);
    return true;
  } catch (err) {
    logger.error(`[email-sync] Classification failed for ${email.id}: ${err?.message || err}`);
    return false;
  }
}

/**
 * Fire the bell for an already-eligible candidate once classification is
 * known. Reads the row back (the classifier writes there). Fallback policy
 * when the classifier FAILED: ring — the sender already passed DMARC
 * alignment and matches a customer, and a missed customer email costs more
 * than a rare unwanted bell. An archived row (auto-trashed / bulk) never
 * rings. Fail-soft: the bell can never fail the sync.
 */
async function dispatchCustomerEmailBell(email, parsed, customerId, dedupeKey) {
  const { triggerNotification } = require('../notification-triggers');
  const { detectEstimateEmailAcceptance, buildEstimateEmailAcceptedPayload } = require('../estimate-email-acceptance');
  const acceptedMatch = await detectEstimateEmailAcceptance(db, { ...email, ...parsed }, { customerId }).catch(() => null);
  const opts = dedupeKey ? { dedupeKey } : undefined;
  if (acceptedMatch) {
    const payload = buildEstimateEmailAcceptedPayload({
      email, fromName: parsed.from_name || parsed.from_address, subject: parsed.subject, customerId, match: acceptedMatch,
    });
    return triggerNotification('estimate_email_accepted', payload, opts);
  }
  return triggerNotification('customer_email_received', {
    fromName: parsed.from_name || parsed.from_address,
    subject: parsed.subject,
    emailId: email.id,
    ...(email.gmail_id ? { gmailId: email.gmail_id } : {}),
    customerId,
  }, opts);
}

async function ringCustomerEmailBell(email, { customerId, parsed, classified, lease, reclaimed = false }) {
  try {
    if (!lease) return; // callers always ring under their own lease
    const row = await db('emails').where('id', email.id).first('classification', 'is_archived');
    // Archived / bulk after classification: terminal — settle under the
    // lease (nothing to deliver, nothing to retry).
    if (!row || row.is_archived || (classified && row.classification && NEVER_RING_CLASSES.has(row.classification))) {
      await settleCustomerEmailBell(email.id, lease);
      return;
    }
    const { hasPriorBellForEmail, isBellDelivered, emailBellDedupeKey } = require('./unlinked-email-bell');
    if (await hasPriorBellForEmail({ emailId: email.id, gmailId: email.gmail_id })) {
      await settleCustomerEmailBell(email.id, lease);
      return;
    }
    let stats = null;
    try {
      stats = await dispatchCustomerEmailBell(email, parsed, customerId, emailBellDedupeKey(email));
    } finally {
      if (isBellDelivered(stats)) {
        await settleCustomerEmailBell(email.id, lease).catch(() => {});
      } else {
        await db('emails').where({ id: email.id, customer_bell_claimed_at: lease })
          .update({ customer_bell_claimed_at: null }).catch(() => {});
      }
    }
  } catch (e) { logger.warn(`[email-sync] customer_email_received bell failed: ${e.message}`); }
}

/**
 * Should a new inbound email ring the "email from a customer" bell?
 * Pure. From is attacker-controlled, so an exact address match is not proof
 * the customer sent it: the sender must pass DMARC-style alignment
 * (inbox-hygiene.hasAlignedAuth — the same gate auto-unsubscribe trusts).
 * Vendor/spam/bulk mail (classification set, or a List-Unsubscribe header)
 * and anything not in INBOX never ring.
 */
function customerEmailBellEligible({ customerId, classification, listUnsubscribe, labelIds, authenticationResults, fromAddress, receivedAt, backfill = false, now = Date.now() } = {}) {
  // A fullSync (first Gmail connect / empty table) is history, whatever its
  // timestamps say — it never notifies (hook P1). The 24h guard below is the
  // second line for incremental syncs that replay old messages.
  if (backfill) return false;
  if (!customerId || classification || listUnsubscribe) return false;
  // One of our OWN addresses never rings, whatever customer_id the row
  // carries — a row linked before the guard (or by an older pod during a
  // rolling deploy) is re-offered by the existing-row recovery and the
  // sweep BEFORE the resync unlinks it (pre-push codex P1).
  if (isInternalEmailRecipient(fromAddress)) return false;
  if (!(labelIds || []).includes('INBOX')) return false;
  // Only NEW arrivals ring: a full mailbox backfill (first connect, empty
  // table) inserts history and must never bell/push for it (hook P1).
  const ts = receivedAt ? new Date(receivedAt).getTime() : NaN;
  if (!Number.isFinite(ts) || now - ts > CUSTOMER_EMAIL_BELL_MAX_AGE_MS) return false;
  const { hasAlignedAuth } = require('./inbox-hygiene');
  const { domainFromAddress } = require('./spam-blocker');
  return hasAlignedAuth(authenticationResults, domainFromAddress(fromAddress));
}

module.exports = {
  syncEmails, upsertEmail, replyToInvalidOnInsert, resolveReplyToFields, withReplyHeaderMeta, customerEmailBellEligible,
  sweepUnclaimedCustomerEmailBells, NEVER_RING_CLASSES, isHistoryExpiredError, buildRecoveryPlan, buildRecoveryListQuery,
};
