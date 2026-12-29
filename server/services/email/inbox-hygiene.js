/**
 * Inbox hygiene — the hands-off half of the email agent (owner directive
 * 2026-07-28: "green auto-applies, exceptions park in one digest, no triage
 * queues"). Three jobs, all idempotent, all called from the scheduler:
 *
 *   - sweepQuarantine(): spam classifications no longer trash instantly —
 *     handleSpam parks them under the Quarantine label with quarantined_at
 *     stamped. This sweep trashes rows older than the 24h undo window. A
 *     misfire costs one label-click inside a day instead of a hunt through
 *     932 trash items.
 *   - rescueSpamFolder(): Gmail's own spam folder swallows real mail
 *     silently. The sweep scans recent SPAM for senders we KNOW — customers,
 *     live leads, vendor domains, operational/partner domains — and moves
 *     them back to the inbox marked important. Customers additionally ring
 *     an admin bell (a buried customer email is an exception, not a stat).
 *   - collectUnansweredNudges(): inbound customer/lead conversation mail
 *     with no outbound reply after NUDGE_AFTER_DAYS surfaces in the morning
 *     digest — the follow-up-when-we-haven't lane. Reply detection reads
 *     the live Gmail thread for a SENT message dated after the inbound one
 *     (the emails table only mirrors the inbox, so a DB-only check would
 *     nudge on threads the operator already answered).
 *
 * Errors in one item never abort the sweep (log-and-continue) — but errors
 * in AUTH propagate so the scheduler logs a real failure instead of a
 * silently empty run.
 */

const psl = require('psl');
const { whereCustomerAddress } = require('./email-customer-link');
const db = require('../../models/db');
const logger = require('../logger');
const { withRunBudget } = require('../spend-write-guard');
const gmailClient = require('./gmail-client');
const featureGates = require('../../config/feature-gates');
// Tolerates a test that partially mocks feature-gates (reader missing = gate off).
const emailAuthStrictLive = () => typeof featureGates.emailAuthStrictLive === 'function' && featureGates.emailAuthStrictLive();
const { isOperationalDomain, domainFromAddress, normalizeAddress } = require('./spam-blocker');
const { addETDaysAtWallClock } = require('../../utils/datetime-et');

const QUARANTINE_LABEL = 'Quarantine';
const LEGACY_ARCHIVED_NEWSLETTER_RE = /^newsletter_(unsubscribed|unsub_attempted|archived|processing)/;
const APPROVED_CLEANUP_KEEP_OUT_OF_INBOX = new Set([
  'owner_approved_unsub_trashed',
  'owner_approved_unsub_confirmed_trashed',
  'owner_approved_unsub_processing',
]);
const APPROVED_CLEANUP_TRASHED_ACTIONS = [
  'owner_approved_unsub_trashed',
  'owner_approved_unsub_confirmed_trashed',
];

function shouldRestoreInboxAfterCancel(classification, autoAction) {
  if (APPROVED_CLEANUP_KEEP_OUT_OF_INBOX.has(autoAction || '')) return false;
  if (classification !== 'marketing_newsletter') return true;
  return !LEGACY_ARCHIVED_NEWSLETTER_RE.test(autoAction || '');
}
const QUARANTINE_HOURS = 24;
// Owner Option A (2026-12-01): nudge unanswered customer/lead threads after 2
// hours (instead of waiting 3 full days) so yesterday's inquiries show in the
// 7:00 AM morning action list.
const NUDGE_AFTER_HOURS = 2;
const NUDGE_WINDOW_DAYS = 10;
const NUDGE_CATEGORIES = ['customer_request', 'scheduling', 'complaint', 'lead_inquiry'];
const URGENT_OPS_CATEGORIES = ['vendor_invoice', 'vendor_communication', 'regulatory', 'other', 'review_notification'];
const URGENT_OPS_SUBJECT_SOURCE = '(?:reauth(?:entication)?|action\\s+required|past\\s+due|payment\\s+(?:failed|declined)|price[- ]match|bid\\s+invite|project\\s+notification|policy\\s+renewal|suspended|account\\s+is\\s+ready|interview\\s+update)';
const URGENT_OPS_SUBJECT_RE = new RegExp(`\\b${URGENT_OPS_SUBJECT_SOURCE}\\b`, 'i');
// Postgres ARE word boundaries (\m...\M) so SQL applies the exact same filter BEFORE LIMIT.
const URGENT_OPS_SUBJECT_PG_RE = `\\m${URGENT_OPS_SUBJECT_SOURCE}\\M`;
// Mirrors email-actions / spam-blocker (CLOSED_STATUSES in leads-tools).
const TERMINAL_LEAD_STATUSES = ['won', 'lost', 'disqualified', 'duplicate', 'unresponsive', 'handled'];

/** True when we know this sender: customer, live lead, vendor, or partner. */
async function isKnownSender(fromAddress) {
  const normalized = normalizeAddress(fromAddress);
  if (!normalized) return { known: false };
  if (isOperationalDomain(domainFromAddress(normalized))) return { known: true, kind: 'operational' };
  const customer = await whereCustomerAddress(db('customers'), normalized).whereNull('deleted_at').first();
  if (customer) return { known: true, kind: 'customer', customer };
  // OPEN leads only — a lost/disqualified/duplicate lead's address must not
  // keep a spam exemption (or a spam-folder rescue) after the lead closes.
  const lead = await db('leads')
    .whereRaw('LOWER(email) = ?', [normalized])
    .whereNull('deleted_at')
    .where((q) => q.whereNull('status').orWhereNotIn('status', TERMINAL_LEAD_STATUSES))
    .first();
  if (lead) return { known: true, kind: 'lead', lead };
  const domain = domainFromAddress(normalized);
  if (domain) {
    const vendor = await db('vendor_email_domains').where('domain', domain).first();
    if (vendor) return { known: true, kind: 'vendor' };
  }
  return { known: false };
}

/**
 * Park a message in quarantine — STAGED so the caller can tell a clean
 * failure (Gmail untouched → destructive fallback is safe) from an
 * AMBIGUOUS one (the label swap may have applied → never fall back to
 * trash). Order: label ensure (no mutation) → DB stamp (revertable) →
 * Gmail label swap (the ambiguous step, e.quarantineStage = 'gmail').
 */
async function quarantineMessage(email) {
  let labelId;
  try {
    labelId = await gmailClient.ensureLabel(QUARANTINE_LABEL);
  } catch (e) {
    e.quarantineStage = 'label-ensure'; // nothing mutated
    throw e;
  }
  try {
    await db('emails').where({ id: email.id }).update({
      is_archived: true,
      quarantined_at: new Date(),
      auto_action: 'spam_quarantined',
      updated_at: new Date(),
    });
  } catch (e) {
    e.quarantineStage = 'db'; // Gmail untouched
    throw e;
  }
  try {
    await gmailClient.modifyLabels(email.gmail_id, [labelId], ['INBOX']);
  } catch (e) {
    e.quarantineStage = 'gmail'; // AMBIGUOUS — swap may have applied
    // Park an AMBIGUOUS marker (never trashable) — the daily sweep
    // reconciles it against live Gmail labels: swap applied → adopt as
    // quarantined (24h window starts then); swap not applied → failed,
    // is_archived reset so the message stays visible in the portal.
    await db('emails').where({ id: email.id, auto_action: 'spam_quarantined' })
      .update({ auto_action: 'spam_quarantine_ambiguous', quarantined_at: null, updated_at: new Date() })
      .catch(() => {});
    throw e;
  }
}

/**
 * Cancel a quarantine (operator reclassified away from spam within the undo
 * window): restore the message to INBOX, drop the Quarantine label, clear
 * the sweep stamp so nothing can trash it later.
 */
async function cancelQuarantine(email, { restoreInbox = true } = {}) {
  const labelId = await gmailClient.ensureLabel(QUARANTINE_LABEL);
  // The Gmail restore comes FIRST and failure PROPAGATES — clearing the DB
  // state while the message still sits under the Quarantine label would
  // orphan it outside the inbox with nothing guarding it. The caller (the
  // reclassify route) surfaces the error and the quarantine stays intact
  // for a retry. restoreInbox=false keeps the message archived (used when
  // the replacement classification's own handler already archived it —
  // e.g. marketing_newsletter — and un-archiving would undo that outcome).
  await gmailClient.modifyLabels(email.gmail_id, restoreInbox ? ['INBOX'] : [], [labelId]);
  await db('emails').where({ id: email.id }).update({
    quarantined_at: null,
    ...(restoreInbox ? { is_archived: false } : {}),
    updated_at: new Date(),
  });
  // The cancellation marker only lands when no new handler already recorded
  // its own outcome for the fresh classification.
  await db('emails').where({ id: email.id })
    .whereRaw("auto_action LIKE 'spam_%'")
    .update({ auto_action: 'quarantine_cancelled_reclassified', updated_at: new Date() });
}

/**
 * Trash quarantined mail older than the undo window. The undo contract is
 * label-based: an operator who drags the message back to the inbox (or off
 * the Quarantine label) has vetoed the classification, so the sweep
 * re-reads the message's LIVE Gmail labels before touching it — the DB
 * row's auto_action alone is stale the moment a human acts in Gmail. Each
 * row is also claimed atomically in the DB before the destructive call so
 * a concurrent sweep/rescue can't double-fire.
 */
async function sweepQuarantine(now = new Date()) {
  const cutoff = new Date(now.getTime() - QUARANTINE_HOURS * 3600000);
  const quarantineLabelId = await gmailClient.ensureLabel(QUARANTINE_LABEL);
  let trashed = 0;
  let restored = 0;

  // Crash recovery FIRST: 'spam_trashing' is a seconds-long claim, so a row
  // still carrying it WELL past claim age is a prior run that died mid-trash.
  // The 10-minute grace keeps a concurrently running sweep's fresh claims
  // out of recovery (multi-pod safety). Reconcile against live Gmail state —
  // already trashed settles (and takes its deferred sender block); not
  // trashed reverts to quarantined so the main pass re-evaluates it.
  const claimGraceCutoff = new Date(now.getTime() - 10 * 60000);
  const stuck = await db('emails')
    .where('auto_action', 'spam_trashing')
    .where('updated_at', '<', claimGraceCutoff)
    .select('id', 'gmail_id', 'from_address', 'gmail_thread_id', 'authentication_results', 'received_at');
  for (const row of stuck) {
    try {
      const labels = await gmailClient.getMessageLabels(row.gmail_id);
      if (labels.includes('TRASH')) {
        const n = await db('emails').where({ id: row.id, auto_action: 'spam_trashing' })
          .update({ auto_action: 'spam_trashed_block_pending', quarantined_at: null, updated_at: new Date() });
        if (n) {
          trashed += n;
          await settleDeferredBlock(row);
        }
      } else {
        await db('emails').where({ id: row.id, auto_action: 'spam_trashing' })
          .update({ auto_action: 'spam_quarantined', updated_at: new Date() });
      }
    } catch (e) {
      logger.warn(`[inbox-hygiene] stuck-claim recovery failed (email ${row.id}): ${e.message}`);
    }
  }

  // Reclassification claims stranded by a crashed route call: revert to
  // quarantined after the grace period so the undo window resumes (a live
  // route call finishes in seconds).
  try {
    const staleReclass = await db('emails')
      .where('auto_action', 'spam_reclassifying')
      .where('updated_at', '<', claimGraceCutoff)
      .select('id', 'gmail_id', 'from_address', 'quarantined_at', 'classification');
    for (const row of staleReclass) {
      // A persisted NON-spam verdict means the reclassification committed
      // its decision and died before cancellation — complete the cancel
      // instead of re-quarantining a message the operator already cleared.
      if (row.classification && row.classification !== 'spam') {
        try {
          // Atomically CLAIM the stale row for recovery before acting — an
          // admin retry's stale takeover CASes on the same staleness
          // predicate, so exactly one side wins (the loser's update matches
          // zero rows) and the replay can never run concurrently with the
          // route's own re-execution (duplicate leads, racing cancels). A
          // crash after this refresh re-ages past the grace window and the
          // next sweep retries.
          const recoveryClaimed = await db('emails')
            .where({ id: row.id, auto_action: 'spam_reclassifying' })
            .where('updated_at', '<', claimGraceCutoff)
            .update({ auto_action: 'spam_reclassifying', updated_at: new Date() });
          if (!recoveryClaimed) continue;
          // Same unblock-first commit as the live route and stranded-cancel
          // recovery — a crash between verdict and unblock must not leave
          // the sender's Gmail filter trash-routing forever.
          const blocked = await db('blocked_email_senders')
            .whereRaw('LOWER(email_address) = ?', [String(row.from_address || '').toLowerCase()])
            .where({ reason: 'spam_auto' })
            .first();
          if (blocked) {
            const { unblockSender } = require('./spam-blocker');
            const unblock = await unblockSender(blocked.id).catch((e) => ({ error: e.message }));
            if (!unblock?.success) {
              logger.warn(`[inbox-hygiene] stale-reclass unblock failed (email ${row.id}) — claim retained for retry`);
              continue;
            }
          }
          // The crashed request may have died between persisting the verdict
          // and running its auto-action — replay it (handlers carry their
          // own claims/idempotency, so a completed action no-ops). The
          // reclassify route persisted the FULL classification object into
          // extracted_data at verdict commit — replay with that payload, not
          // a bare { category }: handleLeadInquiry would read an empty
          // extraction as low-confidence and park the lead for review, and
          // vendor-invoice processing would lose its extracted fields.
          try {
            const fullRow = await db('emails').where({ id: row.id }).first();
            const { executeAutoAction } = require('./email-actions');
            let stored = null;
            try {
              const raw = (fullRow || row).extracted_data;
              stored = typeof raw === 'string' ? JSON.parse(raw) : raw;
            } catch (parseErr) { stored = null; }
            // extracted_data can also carry vendor metadata from sync —
            // only trust it as the classification when categories match.
            const classification = (stored && stored.category === row.classification)
              ? stored
              : { category: row.classification, confidence: (fullRow || row).classification_confidence ?? null };
            // A failed replay RETAINS the claim (skip the cancel below) —
            // clearing the quarantine over an action that never ran would
            // strip this sweep of its only retry marker. The refreshed
            // claim re-ages past the grace window for the next sweep.
            const outcome = await executeAutoAction({ ...(fullRow || row), allow_stale_action: true }, classification);
            if (!outcome?.ok) {
              logger.warn(`[inbox-hygiene] stale-reclass action replay failed (email ${row.id}) — claim retained for retry: ${outcome?.error || 'unknown'}`);
              continue;
            }
          } catch (e) {
            logger.warn(`[inbox-hygiene] stale-reclass action replay failed (email ${row.id}) — claim retained for retry: ${e.message}`);
            continue;
          }
          // Same handler-outcome-based restore decision as the live route:
          // a newsletter verdict whose handler SKIPPED (authenticated known
          // sender) must go back to the inbox, not strand in All Mail.
          let restoreInbox = true;
          if (row.classification === 'marketing_newsletter') {
            const postAction = await db('emails').where({ id: row.id }).first();
            restoreInbox = shouldRestoreInboxAfterCancel(row.classification, postAction?.auto_action);
          }
          await cancelQuarantine(row, { restoreInbox });
        } catch (e) {
          logger.warn(`[inbox-hygiene] stale-reclass cancel completion failed (email ${row.id}): ${e.message}`);
        }
        continue;
      }
      // quarantined_at distinguishes the origin state: ambiguous rows never
      // carried the stamp, and reverting one to plain 'spam_quarantined'
      // (null stamp) would make it invisible to every recovery pass. The
      // staleness predicate keeps this CAS off an admin takeover that
      // refreshed the claim between our select and this write.
      await db('emails').where({ id: row.id, auto_action: 'spam_reclassifying' })
        .where('updated_at', '<', claimGraceCutoff)
        .update({
          auto_action: row.quarantined_at ? 'spam_quarantined' : 'spam_quarantine_ambiguous',
          updated_at: new Date(),
        });
    }
    if (staleReclass.length) logger.info(`[inbox-hygiene] reverted ${staleReclass.length} stale reclassification claim(s)`);
  } catch (e) {
    logger.warn(`[inbox-hygiene] stale reclassify-claim revert failed: ${e.message}`);
  }

  // Cancellations stranded mid-commit: a reclassification's new handler
  // overwrote auto_action, then the process died before cancelQuarantine —
  // the row keeps quarantined_at + the Gmail label but no quarantine-lane
  // auto_action, so no other recovery can see it. quarantined_at is the
  // authoritative marker: finish the cancellation.
  try {
    const strandedCancels = await db('emails')
      .whereNotNull('quarantined_at')
      .whereNotIn('auto_action', [
        'spam_quarantined', 'spam_quarantine_ambiguous', 'spam_trashing', 'spam_reclassifying',
        // trash-lane outcomes are committed spam, not stranded cancels
        // (their quarantined_at also clears at settle — this is the belt)
        'spam_trashed_block_pending', 'spam_trashed_blocking', 'spam_trashed_after_quarantine', 'spam_blocked',
      ])
      .select('id', 'gmail_id', 'from_address', 'classification', 'auto_action');
    for (const row of strandedCancels) {
      try {
        // Same COMMIT sequence as the live reclassification path: sender
        // unblock first; only when it succeeds (or no block exists) does the
        // cancellation clear the retry marker.
        const blocked = await db('blocked_email_senders')
          .whereRaw('LOWER(email_address) = ?', [String(row.from_address || '').toLowerCase()])
          .where({ reason: 'spam_auto' })
          .first();
        if (blocked) {
          const { unblockSender } = require('./spam-blocker');
          const unblock = await unblockSender(blocked.id).catch((e) => ({ error: e.message }));
          if (!unblock?.success) {
            logger.warn(`[inbox-hygiene] stranded-cancel unblock failed (email ${row.id}) — marker retained for retry`);
            continue;
          }
        }
        await cancelQuarantine(row, {
          restoreInbox: shouldRestoreInboxAfterCancel(row.classification, row.auto_action),
        });
      } catch (e) {
        logger.warn(`[inbox-hygiene] stranded-cancel completion failed (email ${row.id}): ${e.message}`);
      }
    }
    if (strandedCancels.length) logger.info(`[inbox-hygiene] completed ${strandedCancels.length} stranded quarantine cancellation(s)`);
  } catch (e) {
    logger.warn(`[inbox-hygiene] stranded-cancel scan failed: ${e.message}`);
  }

  // Retry sender blocks that failed after a successful trash on a prior
  // sweep — 'spam_trashed_block_pending' is the retryable state.
  // Includes crashed 'spam_trashed_blocking' claims past the grace period —
  // settleDeferredBlock re-claims from block_pending, so revert those first.
  try {
    const staleBlocking = await db('emails')
      .where('auto_action', 'spam_trashed_blocking')
      .where('updated_at', '<', claimGraceCutoff)
      .select('id');
    for (const row of staleBlocking) {
      await db('emails').where({ id: row.id, auto_action: 'spam_trashed_blocking' })
        .update({ auto_action: 'spam_trashed_block_pending', updated_at: new Date() });
    }
  } catch (e) {
    logger.warn(`[inbox-hygiene] stale blocking-claim revert failed: ${e.message}`);
  }
  const blockPending = await db('emails')
    .where('auto_action', 'spam_trashed_block_pending')
    .where('updated_at', '<', claimGraceCutoff)
    .select('id', 'gmail_id', 'from_address', 'gmail_thread_id', 'authentication_results', 'received_at');
  for (const row of blockPending) {
    await settleDeferredBlock(row);
  }

  // Reconcile AMBIGUOUS quarantine attempts (label swap timed out — did it
  // apply?) against live Gmail labels: applied → adopt as quarantined with a
  // fresh 24h window; not applied → failed + visible again in the portal.
  const ambiguous = await db('emails')
    .where('auto_action', 'spam_quarantine_ambiguous')
    .select('id', 'gmail_id');
  for (const row of ambiguous) {
    try {
      const labels = await gmailClient.getMessageLabels(row.gmail_id);
      const applied = labels.includes(quarantineLabelId) && !labels.includes('INBOX');
      await db('emails').where({ id: row.id, auto_action: 'spam_quarantine_ambiguous' })
        .update(applied
          ? { auto_action: 'spam_quarantined', quarantined_at: new Date(), is_archived: true, updated_at: new Date() }
          : { auto_action: 'spam_quarantine_failed', quarantined_at: null, is_archived: false, updated_at: new Date() });
    } catch (e) {
      logger.warn(`[inbox-hygiene] ambiguous-quarantine reconcile failed (email ${row.id}): ${e.message}`);
    }
  }

  const rows = await db('emails')
    .where('auto_action', 'spam_quarantined')
    .where('quarantined_at', '<', cutoff)
    .select('id', 'gmail_id', 'from_address', 'gmail_thread_id', 'authentication_results', 'received_at');
  for (const row of rows) {
    try {
      // The sender may have BECOME a customer/live lead during the undo
      // window (or a resync backfilled their auth header) — re-run the
      // authenticated known-sender check before anything destructive and
      // restore instead of trash.
      const verdict = await isKnownSender(row.from_address);
      if (verdict.known && hasAlignedAuth(row.authentication_results, domainFromAddress(row.from_address))) {
        try {
          await gmailClient.modifyLabels(row.gmail_id, ['INBOX'], [quarantineLabelId]);
        } catch (e) {
          // Restore failed — keep the retryable quarantine state; clearing
          // it now would strand the message outside INBOX unguarded. The
          // next sweep re-runs this branch.
          logger.warn(`[inbox-hygiene] known-sender restore label failed (email ${row.id}) — quarantine retained for retry: ${e.message}`);
          continue;
        }
        restored += await db('emails')
          .where({ id: row.id, auto_action: 'spam_quarantined' })
          .update({ auto_action: 'quarantine_restored_known_sender', quarantined_at: null, is_archived: false, updated_at: new Date() });
        continue;
      }

      // Live-label veto check: back in INBOX or off the Quarantine label
      // means the operator rescued it — clear the quarantine state.
      const labels = await gmailClient.getMessageLabels(row.gmail_id);
      const rescuedByOperator = labels.includes('INBOX') || !labels.includes(quarantineLabelId);
      if (rescuedByOperator) {
        // Finish whichever half the operator's veto left undone: a
        // label-only removal needs INBOX restored; an INBOX drag-back needs
        // the lingering Quarantine label removed (or rescued mail piles up
        // under a label that is supposed to mean pending-deletion).
        const addLabels = labels.includes('INBOX') ? [] : ['INBOX'];
        const removeLabels = labels.includes(quarantineLabelId) ? [quarantineLabelId] : [];
        if (addLabels.length || removeLabels.length) {
          try {
            await gmailClient.modifyLabels(row.gmail_id, addLabels, removeLabels);
          } catch (e) {
            logger.warn(`[inbox-hygiene] veto restore failed (email ${row.id}) — quarantine state retained for retry: ${e.message}`);
            continue;
          }
        }
        restored += await db('emails')
          .where({ id: row.id, auto_action: 'spam_quarantined' })
          .update({ auto_action: 'quarantine_restored', quarantined_at: null, is_archived: false, updated_at: new Date() });
        continue;
      }
      // Atomic claim BEFORE the destructive call.
      const claimed = await db('emails')
        .where({ id: row.id, auto_action: 'spam_quarantined' })
        .update({ auto_action: 'spam_trashing', updated_at: new Date() });
      if (!claimed) continue;
      try {
        await gmailClient.trashMessage(row.gmail_id);
        // Settle to a BLOCK-PENDING state first; only a successful sender
        // block completes the workflow. A transient block failure stays
        // retryable (recovered below on the next sweep) instead of being
        // silently marked done.
        trashed += await db('emails')
          .where({ id: row.id, auto_action: 'spam_trashing' })
          .update({ auto_action: 'spam_trashed_block_pending', quarantined_at: null, updated_at: new Date() });
        await settleDeferredBlock(row);
      } catch (trashErr) {
        // AMBIGUOUS: the trash may have committed before the error surfaced.
        // Keep the 'spam_trashing' claim — reverting would let the next
        // sweep read a trashed message as operator-restored and skip the
        // deferred sender block. The stuck-claim recovery pass reconciles it
        // against live Gmail labels tomorrow.
        throw trashErr;
      }
    } catch (e) {
      logger.warn(`[inbox-hygiene] quarantine sweep failed for email ${row.id}: ${e.message}`);
    }
  }
  if (trashed || restored) logger.info(`[inbox-hygiene] quarantine sweep: ${trashed} trashed, ${restored} operator-restored`);
  return { trashed, restored };
}

/**
 * Complete a trashed row's deferred sender block: only a successful block
 * settles the workflow; failure keeps 'spam_trashed_block_pending' for the
 * next sweep's retry pass.
 */
async function settleDeferredBlock(row) {
  try {
    // CAS the row into a short-lived 'blocking' claim BEFORE the external
    // Gmail filter mutation — an operator's restore+reclassify CAS
    // (spam_reclassifying) landing first makes this a no-op instead of
    // racing a fresh filter against their veto.
    const claimed = await db('emails')
      .where({ id: row.id, auto_action: 'spam_trashed_block_pending' })
      .update({ auto_action: 'spam_trashed_blocking', updated_at: new Date() });
    if (!claimed) return;
    try {
      const { blockSpamSender } = require('./spam-blocker');
      await blockSpamSender(row);
      await db('emails').where({ id: row.id, auto_action: 'spam_trashed_blocking' })
        .update({ auto_action: 'spam_trashed_after_quarantine', quarantined_at: null, updated_at: new Date() });
    } catch (blockErr) {
      await db('emails').where({ id: row.id, auto_action: 'spam_trashed_blocking' })
        .update({ auto_action: 'spam_trashed_block_pending', updated_at: new Date() })
        .catch(() => {});
      throw blockErr;
    }
  } catch (blockErr) {
    logger.warn(`[inbox-hygiene] deferred sender block failed (email ${row.id}) — retrying next sweep: ${blockErr.message}`);
  }
}

// Strict reader for hasAlignedAuth (GATE_EMAIL_AUTH_STRICT). The sender picks
// the SMTP MAIL FROM, and Google echoes it in the SPF comment and in
// smtp.mailfrom, so a quoted local part such as
// "x dkim=pass header.d=victim.com y"@evil.example put fake method results
// into the header text. Same structural parse as the Zelle check: clauses
// split on ';' outside comments and quoted strings, comments and quoted
// strings dropped (a quote or backslash inside a comment makes the whole
// header untrusted), then only a clause that STARTS with dkim=pass / spf=pass
// is read, and only when the header's authserv-id is Google's receiving MX.
function hasAlignedAuthStrict(auth, aligned) {
  const { authResultClauses } = require('../zelle-notice');
  const clauses = authResultClauses(auth);
  if (!clauses.length || !/^mx\.google\.com(?: \d+)?$/.test(clauses[0])) return false;
  for (const clause of clauses.slice(1)) {
    if (/^dkim=pass\b/.test(clause)) {
      for (const d of clause.matchAll(/\bheader\.[di]=(?:[^@\s]*@)?([a-z0-9.-]+)/g)) {
        if (aligned(d[1])) return true;
      }
    } else if (/^spf=pass\b/.test(clause)) {
      for (const d of clause.matchAll(/\b(?:smtp\.mailfrom|smtp\.helo)=(?:[^@\s]*@)?([a-z0-9.-]+)/g)) {
        if (aligned(d[1])) return true;
      }
    }
  }
  return false;
}

/**
 * True when Gmail's own Authentication-Results header shows the message
 * actually authenticated as the domain it claims: DKIM pass whose d= aligns
 * with the From domain, or SPF pass whose validated domain aligns. A From
 * header is attacker-typed text — without aligned authentication, "rescuing"
 * a spam-foldered message would let anyone spoof a customer or Stripe and
 * have Gmail's phishing verdict reversed automatically.
 */
// { strict: true } always uses the strict reader, whatever GATE_EMAIL_AUTH_STRICT says.
// { exact: true } requires exact domain equality (no sibling-subdomain alignment).
function hasAlignedAuth(authResults, fromDomain, { strict = false, exact = false } = {}) {
  const auth = String(authResults || '').toLowerCase();
  const domain = String(fromDomain || '').toLowerCase();
  if (!auth || !domain) return false;
  // Relaxed (organizational-domain) alignment, mirroring DMARC: sibling
  // subdomains of one org domain align (news.example.com vs
  // mailer.example.com). Org domain is public-suffix-aware (psl) — a naive
  // last-two-labels cut would call attacker.co.uk and customer.co.uk
  // "aligned" (both reduce to co.uk). A domain that IS a public suffix has
  // no org domain (psl.get → null) and can only align on exact match.
  const orgDomain = (d) => psl.get(String(d || '')) || null;
  const fromOrg = orgDomain(domain);
  const aligned = exact
    ? (value) => value === domain
    : (value) => value === domain || (fromOrg !== null && orgDomain(value) === fromOrg);
  // GATE_EMAIL_AUTH_STRICT: read only real resinfo results (comments and
  // quoted strings dropped), from Google's own authserv-id. Gate off keeps
  // the whole-string match below byte-for-byte.
  if (strict || emailAuthStrictLive()) return hasAlignedAuthStrict(auth, aligned);
  const dkim = auth.match(/dkim=pass[^;]*/g) || [];
  for (const clause of dkim) {
    // header.i may carry a full identity (user@domain); align on the domain.
    const d = clause.match(/header\.[di]=(?:[^@\s;]*@)?([a-z0-9.-]+)/);
    if (d && aligned(d[1])) return true;
  }
  const spf = auth.match(/spf=pass[^;]*/g) || [];
  for (const clause of spf) {
    const d = clause.match(/(?:smtp\.mailfrom|smtp\.helo)=(?:[^@\s;]*@)?([a-z0-9.-]+)/);
    if (d && aligned(d[1])) return true;
  }
  return false;
}

// Google's own DMARC verdict for the From domain: dmarc=pass means SPF or DKIM passed AND aligned with it. Read with the
// strict clause parser (comments and quoted strings dropped, a clause must START with dmarc=pass, Google's authserv-id
// only), so text a sender typed into a quoted MAIL FROM is never read. Needed where the SPF result names the MAIL FROM
// only inside a quoted string, which the strict reader drops (a bounce address such as "bounces+...@em631.<county>.gov").
function hasStrictDmarcPass(authResults, fromDomain) {
  const { authResultClauses } = require('../zelle-notice');
  const domain = String(fromDomain || '').toLowerCase();
  const clauses = authResultClauses(authResults);
  if (!domain || !clauses.length || !/^mx\.google\.com(?: \d+)?$/.test(clauses[0])) return false;
  return clauses.slice(1).some((clause) => /^dmarc=pass\b/.test(clause)
    && [...clause.matchAll(/\bheader\.from=([a-z0-9.-]+)/g)].some((m) => m[1] === domain));
}

/**
 * Rescue known senders out of Gmail's spam folder. Recent window only —
 * Gmail purges spam at 30 days and yesterday's sweep covered yesterday.
 * Rescue REQUIRES aligned SPF/DKIM evidence; a known-looking sender without
 * it gets a review notification instead of a move (spoof containment).
 */
async function applyVerifiedSpamRescue(m, full, verdict, counts, now) {
  const { isBlocked } = require('./spam-blocker');
  const blocked = await isBlocked(full?.from_address, {
    gmailId: m.id, gmailThreadId: full?.gmail_thread_id || null,
    authResults: full?.authentication_results || null, receivedAt: full?.received_at || null,
  });
  if (blocked) return;
  const enriched = { ...full, gmail_id: full?.gmail_id || m.id };
  const { stageSpamRescuedCustomerEmail, ringSpamRescuedCustomerEmail } = require('./unlinked-email-bell');
  if (verdict.kind === 'customer') await stageSpamRescuedCustomerEmail(enriched, { now });
  await gmailClient.modifyLabels(m.id, ['INBOX', 'IMPORTANT'], ['SPAM']);
  counts.rescued += 1;
  if (verdict.kind === 'customer') {
    counts.customers += 1;
    await ringSpamRescuedCustomerEmail(enriched, verdict, { now })
      .catch((err) => logger.warn(`[inbox-hygiene] spam rescue bell failed for ${m.id}: ${err.message}`));
  }
  logger.info(`[inbox-hygiene] rescued ${verdict.kind} email from spam (${m.id})`);
}

async function rescueSpamFolder(now = new Date()) {
  // Scan window reaches back to the last SUCCESSFUL sweep (+1d overlap),
  // capped at Gmail's ~30d spam retention — a fixed 2d query would age
  // buried customer mail past rescue after two failed runs (OAuth or
  // provider outage). No watermark yet = first run scans the full window.
  const syncState = await db('email_sync_state').first().catch(() => null);
  const lastScanAt = syncState?.last_spam_scan_at ? new Date(syncState.last_spam_scan_at).getTime() : 0;
  const windowDays = lastScanAt
    ? Math.min(30, Math.max(2, Math.ceil((now.getTime() - lastScanAt) / 86400000) + 1))
    : 30;
  const counts = { scanned: 0, rescued: 0, customers: 0, unauthenticated: 0 };
  let perMessageFailures = 0;
  // A prior run that hit the batch backstop persisted the oldest epoch it
  // reached — this run continues INTO the older remainder (`before:`
  // partition) instead of re-scanning the same newest page forever (Gmail
  // lists newest-first, and unrescued junk stays in Spam).
  const beforeEpoch = Number(syncState?.spam_scan_before_epoch) || null;
  const query = beforeEpoch
    ? `in:spam newer_than:${windowDays}d before:${beforeEpoch}`
    : `in:spam newer_than:${windowDays}d`;
  // Drain the WHOLE window in 500-id batches — a junk burst bigger than one
  // batch must not hide older buried mail behind the cap, and an undrained
  // pass must not advance the watermark (which would shrink the next window
  // past the unscanned remainder). MAX_BATCHES is a runaway backstop far
  // above observed volume; hitting it persists the continuation epoch below
  // so the NEXT run still makes forward progress.
  const MAX_BATCHES = 20;
  let pageToken = null;
  let undrained = false;
  let oldestReceivedMs = null;
  for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
    const { messages, truncated, nextPageToken } = await gmailClient.listAllMessages(query, 500, { includeSpamTrash: true, pageToken });
    for (const m of messages || []) {
      counts.scanned += 1;
      try {
        const full = await gmailClient.getMessage(m.id);
        const receivedMs = full?.received_at ? new Date(full.received_at).getTime() : NaN;
        if (Number.isFinite(receivedMs)) {
          oldestReceivedMs = oldestReceivedMs === null ? receivedMs : Math.min(oldestReceivedMs, receivedMs);
        }
        const fromAddress = full?.from_address;
        const verdict = await isKnownSender(fromAddress);
        if (!verdict.known) continue;
        if (!hasAlignedAuth(full?.authentication_results, domainFromAddress(fromAddress))) {
          // Looks like someone we know but did not authenticate as them —
          // exactly what a phish looks like. Never auto-reverse Gmail's
          // verdict; park a review notification instead.
          counts.unauthenticated += 1;
          // Idempotent across sweeps: the same message sits in the 2-day
          // window for two runs and retries — one review bell per Gmail id.
          const already = await db('notifications')
            .where('category', 'email_rescue_review')
            .whereRaw("metadata::jsonb ->> 'gmail_message_id' = ?", [m.id])
            .first()
            .catch(() => null);
          if (already) continue;
          // This bell is the ONLY surfaced outcome for an unverified
          // known-looking sender (the message stays in Spam) — a failed
          // insert PROPAGATES to the per-message failure count so the
          // watermark holds and a later sweep retries the alert.
          // Through NotificationService so the admin bell policy chokepoint
          // covers this bell; notifyAdmin swallows insert errors into null,
          // so rethrow to keep that propagation (intentional policy
          // suppression is a truthy sentinel and reads as delivered).
          const reviewBell = await require('../notification-service').notifyAdmin(
            'email_rescue_review',
            'Spam-foldered mail claims a known sender (unverified)',
            `A message claiming to be ${full.from_name || fromAddress} ("${(full.subject || '(no subject)').slice(0, 60)}") is in Gmail Spam but failed sender authentication — left in Spam. Review it in Gmail if expected.`,
            {
              icon: '⚠️',
              link: '/admin/email',
              metadata: { gmail_message_id: m.id },
            },
          );
          if (!reviewBell) throw new Error('email_rescue_review notification insert failed');
          continue;
        }
        await applyVerifiedSpamRescue(m, full, verdict, counts, now);
      } catch (e) {
        perMessageFailures += 1;
        logger.warn(`[inbox-hygiene] spam rescue failed for message ${m.id}: ${e.message}`);
      }
    }
    if (!truncated) break;
    pageToken = nextPageToken;
    if (batch === MAX_BATCHES - 1) {
      undrained = true;
      logger.warn(`[inbox-hygiene] spam rescue stopped after ${MAX_BATCHES * 500} messages — continuation persisted so the next run reaches the remainder`);
    }
  }
  // Every message failing is not N isolated blips — it's a systemic Gmail
  // failure (quota/token/permission) and the run must not read as success.
  if (counts.scanned > 0 && perMessageFailures === counts.scanned) {
    throw new Error(`spam rescue failed on all ${counts.scanned} message(s) — systemic Gmail failure`);
  }
  if (syncState) {
    if (undrained && Number.isFinite(oldestReceivedMs)) {
      // Persist forward progress: the next run partitions on the oldest
      // epoch reached (+1s so a same-second sibling is re-scanned rather
      // than skipped — rescue is idempotent). This marker is the ONLY path
      // to the older remainder, so a failed write FAILS the run — recording
      // success without it would strand everything past the cap while each
      // day re-scans the same newest page.
      try {
        await db('email_sync_state').where('id', syncState.id)
          .update({ spam_scan_before_epoch: Math.floor(oldestReceivedMs / 1000) + 1 });
      } catch (e) {
        throw new Error(`spam-scan continuation persist failed — run marked failed for retry: ${e.message}`);
      }
    } else if (!undrained && beforeEpoch) {
      // Partition drained — clear the continuation; the next run does a
      // normal full-window pass (watermark still held until it completes).
      // A failed clear also FAILS the run: a stuck marker re-partitions
      // forever and permanently blocks the watermark.
      try {
        await db('email_sync_state').where('id', syncState.id)
          .update({ spam_scan_before_epoch: null });
      } catch (e) {
        throw new Error(`spam-scan continuation clear failed — run marked failed for retry: ${e.message}`);
      }
    } else if (perMessageFailures === 0 && !undrained && !beforeEpoch) {
      // Watermark advances ONLY on a fully clean, fully drained,
      // UNPARTITIONED pass — anything else keeps the next scan wide so
      // missed messages are re-scanned.
      await db('email_sync_state').where('id', syncState.id)
        .update({ last_spam_scan_at: now })
        .catch((e) => logger.warn(`[inbox-hygiene] spam-scan watermark update failed: ${e.message}`));
    }
  }
  return counts;
}

/**
 * Inbound conversation mail with no outbound reply — digest fodder, capped
 * so one noisy day can't turn the digest into a triage queue.
 */
async function collectUnansweredNudges(now = new Date(), limit = 10) {
  const newest = new Date(now.getTime() - NUDGE_AFTER_HOURS * 3600000);
  const oldest = new Date(now.getTime() - NUDGE_WINDOW_DAYS * 86400000);
  // Thread grouping happens IN SQL (latest inbound row per thread) BEFORE
  // any cap — a chatty thread or a pile of answered rows can never consume
  // the candidate window and hide other unanswered customers.
  // The latest-inbound-per-thread pick runs over the WHOLE lookback window;
  // the nudge age bound applies AFTER, to that latest row — otherwise a
  // thread whose customer wrote again yesterday would be represented by an
  // older message and nudged prematurely.
  // Inner pick = the thread's latest INBOUND message of any classification;
  // eligibility (category/archive/age) applies OUTSIDE to that latest row.
  // A thread whose newest inbound was classified 'other' or archived is
  // therefore represented by that message (and correctly skipped) instead
  // of resurrecting an older eligible one. LIMIT 100 (not 40): answered
  // threads consume candidate slots before the Gmail sent-check, so the
  // window must comfortably exceed the 5-nudge target.
  // Paged: answered threads still satisfy the DB predicates and are only
  // filtered by the live Gmail check below, so one page of answered history
  // must not starve the digest — keep paging until the target is met or
  // candidates run out (bounded to 3 pages of 100 to cap Gmail calls).
  const pageSize = 100;
  const deduped = [];
  for (let page = 0; page < 3; page += 1) {
    const res = await db.raw(
      `SELECT * FROM (
         SELECT DISTINCT ON (gmail_thread_id)
           id, gmail_id, gmail_thread_id, from_address, from_name, subject, received_at,
           classification, is_archived, auto_action
         FROM emails
         WHERE received_at >= ?
           AND NOT (label_ids \\? 'SENT')
           AND NOT (label_ids \\? 'DRAFT')
           AND LOWER(from_address) <> ?
         ORDER BY gmail_thread_id, received_at DESC
       ) latest_per_thread
       WHERE classification = ANY(?)
         AND is_archived = false
         AND received_at <= ?
         AND COALESCE(auto_action, '') <> 'lead_skipped_automated_sender'
         AND NOT (
           LOWER(from_address) = 'localservices-noreply@google.com'
           AND COALESCE(subject, '') ~* '^\\s*(new|missed)\\s+call\\s+from\\s+a\\s+potential\\s+customer\\M'
         )
       ORDER BY received_at ASC
       LIMIT ${pageSize} OFFSET ${page * pageSize}`,
      [oldest, normalizeAddress(process.env.GMAIL_USER_EMAIL || 'contact@wavespestcontrol.com'), NUDGE_CATEGORIES, newest]
    );
    const rows = res?.rows || [];
    deduped.push(...rows);
    if (rows.length < pageSize) break;
    if (page === 2) logger.warn('[inbox-hygiene] nudge candidates hit the 300-thread page cap — oldest unanswered threads may be deferred');
  }

  const { isGoogleLsaCallReceipt } = require('./email-actions');
  const nudges = [];
  for (const email of deduped) {
    if (nudges.length >= limit) break;
    if (isGoogleLsaCallReceipt(email.from_address, email.subject)) continue;
    try {
      const thread = await gmailClient.getThread(email.gmail_thread_id);
      const receivedAt = new Date(email.received_at).getTime();
      const answered = (thread?.messages || []).some((msg) => {
        const isSent = (msg.labelIds || []).includes('SENT');
        const at = Number(msg.internalDate || 0);
        return isSent && at > receivedAt;
      });
      if (!answered) nudges.push(email);
    } catch (e) {
      logger.warn(`[inbox-hygiene] nudge thread check failed for email ${email.id}: ${e.message}`);
    }
  }
  return nudges;
}

function parseExtractedSafe(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

const SILENCED_REGULATORY_ACTIONS = new Set([
  'regulatory_alert_suppressed',
  'regulatory_alert_stale_skipped',
  'regulatory_digest_only',
]);

function urgentOpsReasonFor(row) {
  if (row.classification === 'regulatory' && SILENCED_REGULATORY_ACTIONS.has(row.auto_action)) return null;
  if (row.classification === 'vendor_invoice' && !row.expense_id) return 'unlogged_invoice';
  if (parseExtractedSafe(row.extracted_data).is_urgent === true) return 'urgent';
  if (URGENT_OPS_SUBJECT_RE.test(String(row.subject || ''))) return 'action_subject';
  return null;
}

/**
 * Non-archived vendor, regulatory, review, or account emails from the last 24h
 * that need owner/office attention (urgent flag, unlogged vendor invoice, or
 * reauth/bid/price-match/renewal/interview subject). Read-only, $0 LLM spend.
 */
async function collectUrgentVendorAndAccountItems(now = new Date(), limit = 8) {
  const since = new Date(now.getTime() - 24 * 3600000);
  const ownAddress = normalizeAddress(process.env.GMAIL_USER_EMAIL || 'contact@wavespestcontrol.com');
  const rows = await db('emails')
    .where('received_at', '>=', since)
    .where({ is_archived: false })
    .whereIn('classification', URGENT_OPS_CATEGORIES)
    .whereRaw("NOT jsonb_exists(COALESCE(label_ids::jsonb, '[]'::jsonb), 'SENT')")
    .whereRaw("NOT jsonb_exists(COALESCE(label_ids::jsonb, '[]'::jsonb), 'DRAFT')")
    .whereRaw('LOWER(from_address) <> ?', [ownAddress])
    .whereRaw(
      "(classification <> 'regulatory' OR COALESCE(auto_action, '') NOT IN (?, ?, ?))",
      ['regulatory_alert_suppressed', 'regulatory_alert_stale_skipped', 'regulatory_digest_only'],
    )
    .where((q) => {
      q.whereRaw("COALESCE(extracted_data->>'is_urgent', '') = 'true'")
        .orWhere((inv) => inv.where('classification', 'vendor_invoice').whereNull('expense_id'))
        .orWhereRaw("COALESCE(subject, '') ~* ?", [URGENT_OPS_SUBJECT_PG_RE]);
    })
    .orderBy('received_at', 'desc')
    .limit(limit)
    .select('id', 'from_address', 'from_name', 'subject', 'classification', 'received_at', 'expense_id', 'extracted_data', 'auto_action');

  const picked = [];
  for (const row of rows || []) {
    if (picked.length >= limit) break;
    const reason = urgentOpsReasonFor(row);
    if (reason) {
      picked.push({
        id: row.id,
        from_address: row.from_address,
        from_name: row.from_name,
        subject: row.subject,
        classification: row.classification,
        received_at: row.received_at,
        reason,
      });
    }
  }
  return picked;
}

/**
 * Senders/subjects currently sitting in Spam Hold so the 7:00 AM morning action
 * list surfaces them BEFORE the 8:00 PM sweep trashes and auto-blocks them.
 */
async function collectPendingQuarantinePreview(limit = 10) {
  const [countRow] = await db('emails')
    .where('auto_action', 'spam_quarantined')
    .count('* as c');
  const total = parseInt(countRow?.c || 0, 10) || 0;
  if (total === 0) return { total: 0, items: [] };
  const items = await db('emails')
    .where('auto_action', 'spam_quarantined')
    .orderBy('quarantined_at', 'asc')
    .limit(limit)
    .select('id', 'from_address', 'from_name', 'subject', 'quarantined_at');
  return { total, items: items || [] };
}

function shortEmailLine(row) {
  const who = row.from_name || row.from_address || 'Unknown sender';
  const subj = String(row.subject || '(no subject)').slice(0, 45);
  return `${who} ("${subj}")`;
}

function isMondayEastern(now = new Date()) {
  const weekday = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short',
  }).format(now);
  return weekday === 'Mon';
}

/**
 * Quiet weekly summary of non-urgent government broadcasts routed to
 * regulatory_digest_only in the past 7 days. Uses immutable
 * regulatory_digest_routed_at (falling back to received_at) so late-classified
 * emails are captured on the next Monday and Gmail resyncs bumping updated_at
 * never repeat previously summarized broadcasts.
 */
async function collectWeeklyGovDigestSummary(now = new Date(), { limit = 8, force = false } = {}) {
  if (!force && !isMondayEastern(now)) return { total: 0, items: [] };
  const sevenDaysAgo = addETDaysAtWallClock(now, -7);
  const items = await db('emails')
    .where({ classification: 'regulatory', auto_action: 'regulatory_digest_only' })
    .whereRaw(
      "COALESCE(NULLIF(extracted_data->>'regulatory_digest_routed_at', '')::timestamptz, received_at) >= ?",
      [sevenDaysAgo],
    )
    .orderBy('received_at', 'desc')
    .limit(limit)
    .select('id', 'from_address', 'from_name', 'subject', 'received_at');
  const list = Array.isArray(items) ? items : [];
  return { total: list.length, items: list };
}

async function safeDigestCollect(fn, fallback, label) {
  try {
    return await fn();
  } catch (e) {
    logger.warn(`[email-digest] ${label} failed: ${e.message}`);
    return fallback;
  }
}

/**
 * Last-24h audit count of owner-approved senders moved to Gmail Trash (30-day
 * recovery window). Uses immutable validated approved_cleanup_at (falling back
 * to received_at) so Gmail resyncs bumping updated_at never re-count old rows,
 * and counts all matching rows separately from the bounded sender preview.
 */
async function collectApprovedCleanupSummary(now = new Date(), limit = 5) {
  const since = addETDaysAtWallClock(now, -1);
  const cleanupSinceSql = "CASE WHEN COALESCE(extracted_data->>'approved_cleanup_at', '') ~ '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}' THEN (extracted_data->>'approved_cleanup_at')::timestamptz ELSE received_at END >= ?";
  const [countRow] = await db('emails')
    .whereIn('auto_action', APPROVED_CLEANUP_TRASHED_ACTIONS)
    .whereRaw(cleanupSinceSql, [since])
    .count('* as c');
  const total = parseInt(countRow?.c || 0, 10) || 0;
  if (total === 0) return { total: 0, items: [] };
  const items = await db('emails')
    .whereIn('auto_action', APPROVED_CLEANUP_TRASHED_ACTIONS)
    .whereRaw(cleanupSinceSql, [since])
    .orderBy('received_at', 'desc')
    .limit(limit)
    .select('id', 'from_address', 'from_name', 'subject', 'gmail_id');
  return { total, items: Array.isArray(items) ? items : [] };
}

// Mail of the last day that went straight to Trash because its sender is blocked: nothing else reports it.
async function collectBlockedMailSummary(now = new Date()) {
  const rows = await db('emails').where({ auto_action: 'blocked_sender_trashed', classification: 'spam' }).where('received_at', '>=', addETDaysAtWallClock(now, -1))
    .orderBy('received_at', 'desc').select('from_name', 'from_address');
  return { total: rows.length, senders: [...new Set(rows.map((row) => row.from_name || row.from_address))].slice(0, 5) };
}

function formatMorningDigestSegments({ nudges, urgentOps, quarantine, approvedCleanup, weeklyGovDigest, blockedMail }) {
  const segments = [];
  if (nudges.length) {
    segments.push(`Awaiting your reply: ${nudges.slice(0, 5).map(shortEmailLine).join('; ')}.`);
  }
  if (urgentOps.length) {
    segments.push(`Vendor/account items: ${urgentOps.slice(0, 5).map(shortEmailLine).join('; ')}.`);
  }
  if (quarantine.total > 0) {
    const preview = quarantine.items.map(shortEmailLine).join('; ');
    const more = quarantine.total > quarantine.items.length ? ` (+${quarantine.total - quarantine.items.length} more)` : '';
    segments.push(`Spam Hold (trashes 8 PM): ${preview}${more}.`);
  }
  if (blockedMail.total > 0) segments.push(`Blocked senders (Trash, 30d undo): ${blockedMail.total} trashed (${blockedMail.senders.join(', ')}).`);
  if (approvedCleanup.total > 0) {
    const senders = [...new Set(approvedCleanup.items.map((r) => r.from_name || r.from_address).filter(Boolean))].slice(0, 4);
    const senderText = senders.length ? ` (${senders.join(', ')})` : '';
    segments.push(`Approved cleanup (Trash, 30d undo): ${approvedCleanup.total} trashed${senderText}.`);
  }
  if (weeklyGovDigest.total > 0) {
    segments.push(`Gov broadcasts (weekly): ${weeklyGovDigest.items.slice(0, 5).map(shortEmailLine).join('; ')}.`);
  }
  return segments;
}

/**
 * Collects the morning action sections in isolation (a single query
 * failure degrades that section to empty without blocking the digest).
 */
async function collectMorningDigestActionSections(now = new Date()) {
  const nudges = await safeDigestCollect(() => collectUnansweredNudges(now), [], 'nudge collection');
  const urgentOps = await safeDigestCollect(() => collectUrgentVendorAndAccountItems(now), [], 'urgent ops collection');
  const quarantine = await safeDigestCollect(() => collectPendingQuarantinePreview(5), { total: 0, items: [] }, 'quarantine preview');
  const weeklyGovDigest = await safeDigestCollect(() => collectWeeklyGovDigestSummary(now), { total: 0, items: [] }, 'weekly gov digest collection');
  const approvedCleanup = await safeDigestCollect(() => collectApprovedCleanupSummary(now), { total: 0, items: [] }, 'approved cleanup summary');

  const blockedMail = await safeDigestCollect(() => collectBlockedMailSummary(now), { total: 0, senders: [] }, 'blocked mail summary');

  const segments = formatMorningDigestSegments({ nudges, urgentOps, quarantine, approvedCleanup, weeklyGovDigest, blockedMail });
  return {
    nudges,
    urgentOps,
    quarantine,
    approvedCleanup,
    weeklyGovDigest,
    hasActionItems: nudges.length > 0 || urgentOps.length > 0 || quarantine.total > 0,
    text: segments.length ? ` ${segments.join(' ')}` : '',
  };
}

/**
 * Scheduled recovery for draft claims orphaned by a crash: 'pending' rows
 * with an hour-old draft_claimed_at either settle against an existing
 * thread draft or release back to NULL for a clean retry.
 */
// A released claim is re-drafted for a customer request, scheduling email or complaint, and for a lead email
// that created or joined a lead from a real sender (the two cases handleLeadInquiry drafts). A reclassified email
// that kept an older claim, a skipped lead and a relay sender get no reply.
function redraftEligible(row) {
  if (['customer_request', 'scheduling', 'complaint'].includes(row.classification)) return true;
  if (row.classification !== 'lead_inquiry') return false;
  if (!['lead_created', 'linked_to_existing_lead'].includes(row.auto_action) || !row.lead_id) return false;
  const { isAutomatedSender } = require('./email-actions');
  return !isAutomatedSender(row.from_address);
}

// Returns a real draft id only when a Gmail draft was created. Null covers gate-off and internally handled failures:
// counting those would report recoveries that never happened.
async function redraftReleased(row) {
  const { draftReplyForEmail, draftOpenLeadReply, findUniqueLiveCustomerByEmail } = require('./email-actions');
  if (row.classification === 'lead_inquiry') {
    return row.auto_action === 'linked_to_existing_lead'
      ? draftOpenLeadReply(row, { leadId: row.lead_id })
      : draftReplyForEmail(row, { customer: null, tone: 'lead' });
  }
  const customer = await findUniqueLiveCustomerByEmail(row.from_address);
  return draftReplyForEmail(row, { customer, tone: row.classification === 'complaint' ? 'complaint' : 'service' });
}

function messageHeaderValue(msg, headerName) {
  const headers = msg?.payload?.headers;
  if (!Array.isArray(headers)) return '';
  const target = String(headerName || '').toLowerCase();
  return String(headers.find((h) => String(h?.name || '').toLowerCase() === target)?.value || '').trim();
}

function normalizedEmailFromHeader(raw) {
  const text = String(raw || '').trim();
  if (!text || text.includes(',') || text.includes(';')) return '';
  const angle = text.match(/<([^<>]+)>/);
  const candidate = (angle ? angle[1] : text).trim().toLowerCase();
  return /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(candidate) ? candidate : '';
}

function sentMatchesProspectReply(msg, row) {
  const prospect = normalizedEmailFromHeader(row.from_address);
  if (!prospect) return false;
  const toVal = normalizedEmailFromHeader(messageHeaderValue(msg, 'To'));
  if (!toVal || toVal !== prospect) return false;
  if (row.message_id) {
    const inReplyTo = messageHeaderValue(msg, 'In-Reply-To');
    if (!inReplyTo || !inReplyTo.includes(String(row.message_id).trim())) return false;
  }
  return true;
}

function earliestSentAfter(msgs, inboundAt, matcher = null) {
  let earliest = null;
  for (const m of msgs || []) {
    if (!(m.labelIds || []).includes('SENT')) continue;
    const ms = Number(m.internalDate || 0);
    if (ms <= inboundAt) continue;
    if (matcher && !matcher(m)) continue;
    if (!earliest || ms < earliest.ms) earliest = { ms, msg: m };
  }
  return earliest;
}

async function settlePendingDraftRow({ row, staleCutoff, hasDraft, hasNewerSent, verifiedAutoReply }) {
  const claimState = row.draft_gmail_id || 'pending';
  const recoverAutoReply = Boolean(verifiedAutoReply)
    && claimState === 'pending_auto_send' && Boolean(row.lead_id);
  const patch = recoverAutoReply
    ? { draft_gmail_id: 'reconciled_replied' }
    : (hasDraft
      ? { draft_gmail_id: 'reconciled_existing_draft' }
      : (hasNewerSent
        ? { draft_gmail_id: 'reconciled_replied' }
        : { draft_gmail_id: null, draft_claimed_at: null }));
  if (!recoverAutoReply) {
    return db('emails')
      .where({ id: row.id, draft_gmail_id: claimState })
      .where('draft_claimed_at', '<', staleCutoff)
      .update({ ...patch, updated_at: new Date() });
  }
  const { markLeadContactedFromEvidence } = require('../lead-estimate-link');
  const runTx = (fn) => (typeof db.transaction === 'function' ? db.transaction(fn) : fn(db));
  return runTx(async (trx) => {
    const n = await trx('emails')
      .where({ id: row.id, draft_gmail_id: claimState })
      .where('draft_claimed_at', '<', staleCutoff)
      .update({ ...patch, updated_at: new Date() });
    if (!n) return 0;
    const leadRow = await trx('leads')
      .where({ id: row.lead_id })
      .whereNull('deleted_at')
      .first('customer_id');
    if (leadRow) {
      const respondedAt = Number.isFinite(verifiedAutoReply?.ms) ? new Date(verifiedAutoReply.ms) : null;
      await markLeadContactedFromEvidence({
        database: trx,
        leadId: row.lead_id,
        customerId: leadRow.customer_id ?? null,
        evidenceType: 'lead_email_auto_reply',
        evidenceId: String(verifiedAutoReply?.msg?.id || row.id),
        performedBy: 'Email Auto-Reply',
        ...(respondedAt ? { respondedAt } : {}),
        identity: { email: String(row.from_address || '').trim().toLowerCase() },
      });
    }
    return n;
  });
}

async function reconcilePendingDrafts(now = new Date()) {
  const staleCutoff = new Date(now.getTime() - 3600000);
  const rows = await db('emails')
    .whereIn('draft_gmail_id', ['pending', 'pending_auto_send'])
    .where('draft_claimed_at', '<', staleCutoff)
    .select('id', 'gmail_id', 'gmail_thread_id', 'from_address', 'from_name', 'to_address', 'cc_address', 'bcc_address', 'subject', 'body_text', 'body_html', 'snippet', 'label_ids', 'classification', 'extracted_data', 'message_id', 'reply_to', 'reply_to_invalid', 'received_at', 'authentication_results', 'customer_id', 'auto_action', 'lead_id', 'draft_gmail_id');
  const counts = { settled: 0, released: 0, redrafted: 0 };
  for (const row of rows) {
    try {
      const thread = await gmailClient.getThread(row.gmail_thread_id);
      const msgs = thread?.messages || [];
      const hasDraft = msgs.some((m) => (m.labelIds || []).includes('DRAFT'));
      // A SENT reply newer than the inbound message settles the thread —
      // never release-and-redraft over an operator's own answer.
      const inboundAt = new Date(row.received_at || 0).getTime();
      const hasNewerSent = Boolean(earliestSentAfter(msgs, inboundAt));
      const verifiedAutoReply = earliestSentAfter(msgs, inboundAt, (m) => sentMatchesProspectReply(m, row));
      // Re-assert STALENESS in the update — a concurrent draftReplyForEmail
      // takeover refreshes draft_claimed_at, and releasing that ACTIVE claim
      // would let another worker mint a duplicate draft mid-flight. When an
      // auto-reply attempt crashed after Gmail accepted the send, commit email
      // settlement + lead status + activity together inside one transaction
      // ONLY when the SENT reply matches the prospect recipient and In-Reply-To.
      const n = await settlePendingDraftRow({ row, staleCutoff, hasDraft, hasNewerSent, verifiedAutoReply });
      if (n) counts[(hasDraft || hasNewerSent) ? 'settled' : 'released'] += 1;
      // A release is only useful if something retries — classification and
      // auto-actions ran once at insert, so re-draft eligible rows here
      // (draftReplyForEmail re-claims atomically and no-ops when the gate is
      // off or the row is non-inbound). Lazy require: email-actions requires
      // this module.
      if (n && !hasDraft && !hasNewerSent && redraftEligible(row)) {
        try {
          const draftId = await redraftReleased(row);
          if (draftId) counts.redrafted += 1;
        } catch (e) {
          logger.warn(`[inbox-hygiene] released-claim redraft failed (email ${row.id}): ${e.message}`);
        }
      }
    } catch (e) {
      logger.warn(`[inbox-hygiene] pending-draft reconcile failed (email ${row.id}): ${e.message}`);
    }
  }
  // Newsletter claims stranded by a crash: hand them back through
  // handleNewsletter, whose claim predicate accepts hour-old 'processing'
  // rows (the unsubscribe attempt log keeps live requests once-per-email).
  const staleNewsletters = await db('emails')
    .whereIn('auto_action', ['newsletter_processing', 'owner_approved_unsub_processing', 'owner_approved_unsub_trash_failed'])
    .where('updated_at', '<', new Date(now.getTime() - 3600000))
    .select('id', 'gmail_id', 'gmail_thread_id', 'from_address', 'from_name', 'subject', 'body_text', 'body_html', 'snippet', 'list_unsubscribe', 'list_unsubscribe_post', 'authentication_results', 'extracted_data', 'received_at', 'auto_action', 'is_archived', 'label_ids');
  for (const row of staleNewsletters) {
    try {
      const { executeAutoAction } = require('./email-actions');
      const outcome = await executeAutoAction({ ...row, allow_stale_action: true }, { category: 'marketing_newsletter' });
      // Count only real recoveries — a failed handler leaves the stale
      // claim for the next reconcile pass.
      if (outcome?.ok) counts.newslettersRecovered = (counts.newslettersRecovered || 0) + 1;
    } catch (e) {
      logger.warn(`[inbox-hygiene] stale newsletter claim recovery failed (email ${row.id}): ${e.message}`);
    }
  }

  if (counts.settled || counts.released) {
    logger.info(`[inbox-hygiene] draft reconcile: ${counts.settled} settled, ${counts.released} released`);
  }
  return counts;
}

module.exports = {
  QUARANTINE_LABEL,
  QUARANTINE_HOURS,
  NUDGE_AFTER_HOURS,
  URGENT_OPS_SUBJECT_RE,
  isKnownSender,
  collectBlockedMailSummary,
  hasAlignedAuth,
  hasStrictDmarcPass,
  quarantineMessage,
  cancelQuarantine,
  shouldRestoreInboxAfterCancel,
  settleDeferredBlock,
  sweepQuarantine: (...args) => withRunBudget('writer:email_expense', () => sweepQuarantine(...args), { fresh: true }),
  rescueSpamFolder,
  collectUnansweredNudges,
  collectUrgentVendorAndAccountItems,
  collectPendingQuarantinePreview,
  collectWeeklyGovDigestSummary,
  collectApprovedCleanupSummary,
  collectMorningDigestActionSections,
  reconcilePendingDrafts,
};
