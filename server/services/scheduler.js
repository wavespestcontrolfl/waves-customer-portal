const cron = require('../utils/scheduled-cron');
const db = require('../models/db');
// Boundary-rotation generation guard (codex #3233 r37/r38): captured at
// process startup, NOT at query-build time — a marker stamped after this
// instant belongs to a newer gate-on pod and must never be deleted.
const PROCESS_BOOT_AT = new Date();
const logger = require('./logger');

// Reviewer-facing note for a scheduled reply retired by the fire-time amount /
// payment recheck (Codex round-11 P1): name the SPECIFIC reason instead of a
// generic price block. Zelle and credit reasons say what actually changed.
const AMOUNT_BLOCK_NOTES = {
  zelle_recipient_stale: 'The Zelle recipient in this scheduled reply is no longer the current one (or Zelle is disabled)',
  zelle_invoice_unresolved: 'The invoice this scheduled reply\u2019s Zelle instructions were written for no longer resolves (paid off, reassigned, or none open)',
  zelle_invoice_ineligible: 'This scheduled reply offers Zelle for an invoice that can no longer be paid that way',
  zelle_recheck_failed: 'The Zelle eligibility recheck could not be completed for this scheduled reply',
  zelle_target_ambiguous: 'This scheduled reply says Zelle is not available, but the customer has several open invoices and the reply does not say which one it is about',
  zelle_now_available: 'This scheduled reply says Zelle is not available, but Zelle can now be used for this account',
  credit_unverifiable: 'The account-credit state for this scheduled reply\u2019s Zelle instructions could not be verified',
  payer_owned: 'The invoice in this scheduled reply\u2019s Zelle instructions is now billed to a third-party payer',
  payer_unverifiable: 'Who owns the invoice in this scheduled reply\u2019s Zelle instructions could not be verified',
  amount_no_customer: 'This scheduled reply states an amount or payment status but the customer could not be loaded',
  amount_recheck_no_customer: 'This scheduled reply states an amount or payment status but the customer could not be loaded',
  amount_recheck_failed: 'The payment/amount recheck for this scheduled reply could not be completed',
  amount_unverifiable: 'This scheduled reply states an amount that cannot be verified',
  amount_no_longer_authorized: 'This scheduled reply states an amount or payment status that no longer matches the account',
  payment_status_unauthorized: 'This scheduled reply states a payment, invoice, refund or balance status that is not a word-for-word copy of the account sentence the draft was written from',
  payment_status_changed: 'The payment status this scheduled reply states no longer matches the account',
  payment_status_recheck_no_customer: 'This scheduled reply states a payment status but the customer could not be loaded',
  payment_status_recheck_failed: 'The payment-status recheck for this scheduled reply could not be completed',
  report_delivery_changed: 'The service report delivery this scheduled reply states no longer matches the records',
  report_delivery_recheck_failed: 'The service report delivery recheck for this scheduled reply could not be completed',
  photo_check_changed: 'The photo reading this scheduled reply states no longer matches the records',
  photo_check_unverified: 'This scheduled reply describes a photo in words the photo check did not give',
  photo_check_recheck_failed: 'The photo reading recheck for this scheduled reply could not be completed',
  photo_check_no_inbound: 'This scheduled reply states a photo reading but the text it answers is not known',
};
// The fire-time amount / Zelle / payment-status recheck for one claimed
// scheduled reply (extracted from the send loop so the pre-screen and the
// reason surfacing are unit-testable). { stale, reason }; reason is the
// SPECIFIC outgoingAmountsStale reason. Fails closed on any read error.
async function recheckScheduledSmsAmounts({ msg, claimMeta }) {
  const recheck = require('./sms-amount-recheck');
  const { parseInputSnapshot, bodyIsStaffEdited } = require('./agent-decision-send-checks');
  const loadDecision = () => db('agent_decisions').where({ id: claimMeta.agent_decision_id }).first('prompt_version', 'input_snapshot', 'customer_id', 'suggested_message', 'sms_log_id');
  const pre = await prescreenScheduledSmsRecheck({ msg, claimMeta, recheck, bodyIsStaffEdited, loadDecision });
  if (pre.failed) return { stale: true, reason: 'amount_recheck_failed' };
  if (!pre.needs) return { stale: false, reason: null };
  try {
    const decision = pre.decisionLoaded ? pre.decision : await loadDecision();
    const staffEdited = pre.staffEdited || isStaffEditedScheduledBody(claimMeta, decision, msg, bodyIsStaffEdited);
    const args = scheduledSmsStaleArgs({ msg, claimMeta, decision, snapshot: parseInputSnapshot(decision?.input_snapshot), staffEdited });
    // Codex round-50 P1: the billing fingerprint BEFORE the recheck, so the provider-boundary check refuses if anything changes after it.
    // Only for a body the boundary judges - a staff edit's own status wording is exempt (owner ruling), and with no customer there is
    // nothing to fingerprint (the recheck itself fails closed for anything it must verify) - local review pass 2.
    const boundaryJudged = !!args.customerId && recheck.bodyNeedsBillingBoundaryCheck(args.body, {
      inboundMessage: args.inboundMessage, promptVersion: args.promptVersion, statusVocabulary: !staffEdited,
    });
    const fingerprint = boundaryJudged ? await require('./billing-fingerprint').billingFingerprint(args.customerId) : null;
    const verdict = await recheck.outgoingAmountsStale(args);
    if (verdict.stale) return { stale: true, reason: verdict.reason || 'amount_recheck_failed' };
    if (!boundaryJudged) return { stale: false, reason: null };
    return { stale: false, reason: null, boundary: { customerId: args.customerId, fingerprint, zelle: verdict.zelle || null } };
  } catch (err) {
    logger.warn(`[scheduler] amount recheck failed for scheduled sms ${msg.id}: ${err.message}; blocking send`);
    return { stale: true, reason: 'amount_recheck_failed' };
  }
}
// Owner ruling 2026-10-01: a staff-edited body (human_authored AND different from the decision's stored AI draft) is the staff member's own
// wording: the payment-status contract does not judge it. Amounts and Zelle are rechecked as before. Unknown => strict.
function isStaffEditedScheduledBody(claimMeta, decision, msg, bodyIsStaffEdited) {
  return claimMeta.human_authored === true && bodyIsStaffEdited(decision?.suggested_message, msg.message_body);
}
// Main's read-free pre-screen: amounts, Zelle claims, price grammar - plus status vocabulary while real answers is live. The
// conditional decision load (and its fail-closed read) happens only for a decision-linked row whose body reads as a payment status.
// { failed: true } when that read fails; else { needs, staffEdited, decision, decisionLoaded }.
async function prescreenScheduledSmsRecheck({ msg, claimMeta, recheck, bodyIsStaffEdited, loadDecision }) {
  let decision;
  let decisionLoaded = false;
  let staffEdited = false;
  let needs = recheck.bodyNeedsPaymentRecheck(msg.message_body);
  if (!needs && claimMeta.agent_decision_id && recheck.bodyHasPaymentStatusVocabulary(msg.message_body)) {
    // A DECISION-LINKED row whose body reads as a payment status: the decision's own prompt version decides (one indexed read), whatever
    // the live gate says - a v12 reply queued before GATE_SMS_REAL_ANSWERS was rolled back is still rechecked as one. An unreadable
    // decision fails closed. (Gate off, this is the only divergence from main: decision-linked rows with status vocabulary.)
    try {
      decision = await loadDecision();
      decisionLoaded = true;
    } catch (err) {
      logger.warn(`[scheduler] decision read failed for scheduled sms ${msg.id}: ${err.message}; blocking send`);
      return { failed: true };
    }
    staffEdited = isStaffEditedScheduledBody(claimMeta, decision, msg, bodyIsStaffEdited);
    needs = !staffEdited && recheck.bodyNeedsPaymentRecheck(msg.message_body, { promptVersion: decision?.prompt_version ?? null });
  }
  return { needs, staffEdited, decision, decisionLoaded };
}
// The outgoingAmountsStale argument object (key order and values unchanged from the inline call).
function scheduledSmsStaleArgs({ msg, claimMeta, decision, snapshot, staffEdited }) {
  // Codex round-11 P1: a scheduled row with no customer_id (shared phone) must
  // not skip the recheck — fall back to the linked decision's customer. With none
  // at all, outgoingAmountsStale fails closed for a Zelle offer, a figure or a
  // payment-status claim (amount_recheck_no_customer / zelle_invoice_unresolved).
  return {
    customerId: msg.customer_id || decision?.customer_id || null,
    body: msg.message_body,
    promptVersion: decision?.prompt_version ?? null,
    // The invoice the drafter's Zelle fact was built for (null for a human-
    // authored reply with no snapshot — the recheck resolves the CURRENT
    // open invoice itself).
    zelleInvoiceId: snapshot?.zelle_invoice_id || null,
    // The customer's own inbound (draft-time snapshot): scopes the payment-status detector and names the Zelle invoice.
    inboundMessage: snapshot?.sms?.body || null,
    // The payment-status sentences the draft copied: the only status wording this body may carry, each re-rendered from live data.
    paymentStatusSnapshot: snapshot?.payment_status_snapshot || null,
    // The customer's inbound text the decision answers: a copied PHOTO CHECK sentence is rechecked against THAT text's photo reading.
    inboundSmsLogId: decision?.sms_log_id || null,
    // A human edit trusts only the OWED-amount half, never a Zelle offer or a payment status (round-4 finding 3).
    trustOwedAmounts: claimMeta.human_authored === true,
    humanEditedBody: staffEdited,
  };
}
function amountsStaleNote(reason) {
  const what = AMOUNT_BLOCK_NOTES[reason] || 'This scheduled reply states an amount, payment status or payment instruction that is no longer accurate';
  return `${what} (${reason || 'amount_recheck'}) — review the thread.`;
}
const { etDateString, addETDays, etParts, parseETDateTime } = require('../utils/datetime-et');
const { sendCustomerMessage } = require('./messaging/send-customer-message');
const { acceptedScheduledSms, markScheduledSmsSent, dispatchScheduledSms } = require('./scheduled-sms-delivery');
const { isEnabled, gateEnvValue, aioGapSweepMonthlyLive } = require('../config/feature-gates');
const { runExclusive, recordMissedTick, recordLeaseFreeJobEnd } = require('../utils/cron-lock');
const { registerDeployKillRetry, retryDeployKilledJobs } = require('../utils/deploy-kill-retry');
const { REPRICE_PENDING_ABSENT_SQL } = require('../utils/estimate-claim-sql');
// Required HERE, at scheduler init (= process boot), not lazily inside the
// cron tick below (codex r3 P1): the module's own MODULE_LOAD_AT — the
// anchor its first-ever activation boundary falls back to — must be this
// process's actual boot time. A lazy require deferred that capture to
// whenever the first tick happened to fire, 5 minutes later, defeating the
// whole point of the fix (a call landing in that gap still read as
// pre_activation). Mirrors this file's own PROCESS_BOOT_AT convention above.
const callBookingLinkText = require('./call-booking-link-text');

const SCHEDULED_SMS_CLAIM_LIMIT = 20;
const SCHEDULED_SMS_STALE_CLAIM_MS = 30 * 60 * 1000;
// job_health row for the 5-minute tick's recovery + claim. Recorded the
// lease-free way: every replica claims (FOR UPDATE SKIP LOCKED is the fence),
// so cron-lock does not wrap the tick. A claim that keeps failing reads as a
// failing job in the Agents queue, the Intelligence Bar and the Hermes
// watchdog's page.
const SCHEDULED_SMS_CLAIM_JOB = 'scheduled-sms-claim';
const { SCHEDULED_SMS_MAX_ATTEMPTS } = require('./messaging/scheduled-sms-limits');
// Timed waits a replay's own check names when no provider send was tried. The
// executor refunds the claimed attempt and waits until nextAllowedAt; the check
// that names the wait also bounds it.
//  - BILLING_TEXT_LEG_IN_FLIGHT: another attempt holds this notice's billing Text
//    claim (messaging/billing-text-leg-dedupe.js). Spent on the bounded ladder, a
//    claim live across three ticks would terminally block this replay, and the
//    notice would be lost if that other attempt then ended not_sent. Past
//    CLAIM_STALE_MS the claim answers with the non-retryable
//    BILLING_TEXT_LEG_CLAIM_STALE instead of this hold.
//  - CUSTOMER_MID_CHECKOUT: a queued estimate follow-up whose customer started
//    checkout after the replay's recheck (estimate-follow-up.js
//    followupTextProviderCheck). The wait lasts while the card step or a
//    visit-time hold is live; then the check ends the text or lets it go.
const TIMED_WAIT_HOLDS = {
  BILLING_TEXT_LEG_IN_FLIGHT: { at: 'billing_text_in_flight_hold_at', why: 'waiting on an in-flight billing text for the same notice' },
  CUSTOMER_MID_CHECKOUT: { at: 'customer_checkout_hold_at', why: 'waiting while the customer is mid-checkout' },
};
const SCHEDULED_ESTIMATE_CLAIM_LIMIT = 20;
const SCHEDULED_ESTIMATE_STALE_CLAIM_MS = 30 * 60 * 1000;
const SCHEDULED_ESTIMATE_MAX_ATTEMPTS = 3;
const SCHEDULED_ESTIMATE_RETRY_DELAY_MS = 5 * 60 * 1000;
const CONTENT_REGISTRY_LIVE_STATUSES = ['matched', 'astro_only', 'astro_changed_since_sync', 'db_changed_since_sync', 'conflict', 'db_published_missing_astro'];
const CONTENT_REGISTRY_LIVE_LIMIT = 300;

const EXACT_SCHEDULED_PURPOSES = { job_owner_reply: 'applicant_reply', visit_summary: 'service_completion', post_visit_followup: 'post_visit_followup' };

function purposeForScheduledMessageType(messageType, { hasCustomer = true } = {}) {
  const type = String(messageType || '').toLowerCase();
  if (EXACT_SCHEDULED_PURPOSES[type]) return EXACT_SCHEDULED_PURPOSES[type];
  if (type.startsWith('job_')) return type.slice('job_'.length);
  if (type === 'deposit_receipt') return hasCustomer ? 'payment_receipt' : 'conversational';
  // Deferred completion texts (service_complete*, service_report_v1*) replay
  // under the appointment purpose the immediate dispatch send enforced.
  // Checked BEFORE the billing branch: service_complete_with_invoice would
  // otherwise match includes('invoice') and replay under the wrong policy.
  if (type.includes('service_complete') || type.includes('service_report')) return 'appointment';
  if (type.includes('billing') || type.includes('payment') || type.includes('invoice')) return 'billing';
  if (type.includes('review')) return 'review_request';
  if (type.includes('referral')) return 'referral';
  if (type.includes('retention') || type.includes('renewal') || type.includes('save')) return 'retention';
  if (type.includes('seasonal')) return 'marketing_seasonal';
  if (type.includes('marketing') || type.includes('promo')) return 'marketing';
  // 'prep' covers prep_info — the deferred booking-time prep text requeued
  // from a quiet-hours hold replays under the same appointment policy the
  // immediate send enforced.
  if (type.includes('appointment') || type.includes('reminder') || type.includes('confirmation') || type.includes('en_route') || type.includes('prep')) return 'appointment';
  // Deferred voicemail text-back (voicemail_quote_link) must re-send under its
  // own purpose, not fall through to conversational, so the policy re-check at
  // dispatch keeps a re-queued row honest.
  if (type.includes('voicemail') || type.includes('missed_call')) return 'missed_call_followup';
  // Quiet-hours-held estimate follow-up legs replay under the same purpose
  // the immediate dual-channel send enforced.
  if (type.includes('estimate')) return 'estimate_followup';
  return 'conversational';
}

// Rows queued with refresh_customer_phone (deposit-receipt retries) re-read
// the customer's CURRENT phone at send time — the queued number was frozen at
// hold time, and the phone_matches_customer trust the cron asserts for
// customer rows must ride a number that still comes from the customer row,
// not a snapshot the customer may have since changed. Returns null when the
// refresh is required but the current phone can't be verified (lookup error
// or the customer no longer has one) — falling back to the snapshot would
// reintroduce exactly the staleness the flag exists to prevent, so the cron
// retries the row instead of sending.
async function resolveScheduledRecipient(msg, claimMeta) {
  // Rows whose refresh-vs-freeze decision could not be made at enqueue
  // (transient identity-lookup failure, codex #3259 r24) re-run it here:
  // send only when the live account phone still matches the snapshot
  // (refresh semantics); ambiguity or another lookup failure returns null
  // onto the bounded-retry-then-terminal rail — never a guess that could
  // hand a bearer link to the wrong person.
  if (claimMeta?.recipient_identity_unverified === true && msg.customer_id) {
    const { resolveUnverifiedRecipient } = require('./messaging/deferred-recipient-identity');
    const resolved = await resolveUnverifiedRecipient({
      customerId: msg.customer_id,
      snapshotPhone: msg.to_phone,
      label: 'scheduled-sms',
    });
    return resolved.phone;
  }
  if (claimMeta?.refresh_customer_phone !== true || !msg.customer_id) return msg.to_phone;
  try {
    const freshCustomer = await db('customers').where({ id: msg.customer_id }).first('phone');
    return String(freshCustomer?.phone || '').trim() || null;
  } catch {
    return null;
  }
}

// Only a registered Email-only replay proceeds without a phone: its row was
// queued blank on purpose. Every other billing row that reaches the executor
// without a resolved phone is a failed or empty lookup and stays on the
// bounded recipient-refresh rail above (codex #4803 r5).
function canReplayBillingWithoutPhone(msg, claimMeta) {
  return Boolean(msg.customer_id
    && claimMeta?.requires_registered_dispatch === true
    && require('./messaging/deferred-replay-registry').replaysWithoutPhone(claimMeta.entry_point)
    && claimMeta.recipient_identity_unverified !== true && claimMeta.explicit_recipient !== true
    && ['invoice', 'payment_issue', 'billing', 'payment_receipt']
      .includes(claimMeta.billingDeliveryCategory));
}

// Deposit-receipt replays re-check payment_receipt_channel at send time —
// the immediate send honors the channel choice, and a customer who switches
// to email-only between the hold and scheduled_for must not be texted by the
// retry. Fail-open to 'sms' on a lookup error, matching the immediate path's
// default. Non-receipt rows and lead rows pass through untouched.
async function scheduledDepositReceiptAllowed(msg) {
  if (!msg.customer_id || String(msg.message_type || '').toLowerCase() !== 'deposit_receipt') return true;
  try {
    const prefs = await db('notification_prefs')
      .where({ customer_id: msg.customer_id })
      .first('payment_receipt_channel', 'payment_receipt_channels');
    if (require('./billing-delivery-channels').explicitBillingChannels(prefs, 'payment_receipt') !== null) {
      // The central router will fan out the current explicit combination.
      // The legacy scalar must not intercept a queued App/Email selection.
      return true;
    }
    const channel = prefs?.payment_receipt_channel || 'sms';
    return channel === 'sms' || channel === 'both' || channel === 'push';
  } catch {
    return true;
  }
}

// Outcome classification for the deposit-receipt replay email handoff:
//   'handled'      — the email carried the receipt (or the customer opted out
//                    of receipts entirely): block the queued text.
//   'sms_fallback' — the email leg is DETERMINISTICALLY undeliverable: the
//                    queued text proceeds, mirroring the immediate path's
//                    undeliverable-email SMS fallback (the send pipeline
//                    re-checks every current opt-out itself).
//   'retry'        — transient (prefs lookup blip / provider error): keep the
//                    row on the bounded retry rail so the handoff reruns.
function classifyDepositReplayFallback(fb = {}) {
  if (fb.sent === true || fb.reason === 'receipt_opted_out') return 'handled';
  if (['no_recipient_email', 'sendgrid_not_configured', 'no_received_deposit', 'estimate_not_found', 'no_estimate_ref'].includes(fb.reason)) {
    return 'sms_fallback';
  }
  return 'retry';
}

// Whether the inventory agent's own summary line is worth logging: any
// outcome for a person to see, INCLUDING a run where every line is still
// retrying (2026-09-27 review — a run that only bumped attempt counts, e.g.
// every line hit a transient LLM failure, used to log nothing at all). A
// truly silent tick is one where nothing happened in any of these buckets.
function shouldLogInventoryAgentSummary(agentResult) {
  return Boolean(agentResult.logged || agentResult.held || agentResult.ignored || agentResult.stillPending || agentResult.errors);
}

function scheduledSmsAttemptSql() {
  return `
    CASE
      WHEN COALESCE(metadata->>'scheduled_sms_attempts', '') ~ '^[0-9]+$'
        THEN (metadata->>'scheduled_sms_attempts')::int
      ELSE 0
    END
  `;
}

async function holdFinalReviewUncertainty(msgId, meta, failedAt) {
  const safetyUntil = meta.review_delivery_safety_until
    ? new Date(meta.review_delivery_safety_until)
    : null;
  if (meta.review_delivery_uncertain_exhausted !== true
      || !safetyUntil || Number.isNaN(safetyUntil.getTime())
      || safetyUntil <= failedAt) return false;
  const held = await db('sms_log').where({ id: msgId, status: 'sending' }).update({
    status: 'scheduled',
    scheduled_for: safetyUntil,
    updated_at: failedAt,
  });
  if (!held) throw new Error(`Scheduled review claim lost while restoring uncertainty hold (${msgId})`);
  logger.warn(`[scheduled-sms] Ambiguous final review handoff on ${msgId} — holding terminal recovery until ${safetyUntil.toISOString()}`);
  return true;
}

async function recoverStaleScheduledSmsClaims(now) {
  const staleBefore = new Date(now.getTime() - SCHEDULED_SMS_STALE_CLAIM_MS);
  const attemptsSql = scheduledSmsAttemptSql();
  const reviewSafetyUntilSql = "NULLIF(metadata->>'review_delivery_safety_until', '')::timestamptz";
  const { DURABLE_FINALIZE_ENTRY_POINTS, TERMINAL_HOOK_ENTRY_POINTS } = require('./messaging/deferred-replay-registry');
  const DURABLE_FINALIZE_PLACEHOLDERS = DURABLE_FINALIZE_ENTRY_POINTS.map(() => '?').join(', ') || "''";
  const TERMINAL_HOOK_PLACEHOLDERS = TERMINAL_HOOK_ENTRY_POINTS.map(() => '?').join(', ') || "''";

  // Settle stale claims whose send PROVABLY happened first: the provider
  // path writes a sibling sms_log row tagged with scheduled_sms_log_id when
  // Twilio accepts. Blindly re-scheduling those would double-text the
  // customer, and failing them would reopen Agent Review decisions on an
  // answered thread. Mirrors the normal sent path (created_at re-stamped to
  // send time, queued_at preserved).
  const settled = await db.raw(`
    UPDATE sms_log AS s
    SET status = 'sent',
        created_at = ?,
        updated_at = ?,
        metadata = COALESCE(s.metadata, '{}'::jsonb) || jsonb_build_object(
          -- Keep an enqueue time an earlier pass already saved: the dispatch
          -- path re-stamps created_at to send time and parks the real one in
          -- metadata.queued_at, so reading created_at unconditionally here
          -- would overwrite it with the dispatch time and lose the queue
          -- audit trail (codex #4334). Same idiom as scheduled-sms-delivery.
          'queued_at', COALESCE(s.metadata->'queued_at', to_jsonb(s.created_at)),
          'scheduled_sms_recovered_sent_at', ?::timestamptz
        )
        -- Deferred replays settled here crashed BETWEEN Twilio's accept and
        -- the normal settlement, so their delivery-time finalization
        -- (invoice flip, review mark, lead stamps, claim settlement) never
        -- ran and the normal path's finalize_pending stamp was never
        -- written. Stamp it now so the stranded-finalization sweep converts
        -- them to finalize_only retries. The entry-point list comes from
        -- the deferred-replay registry (durableFinalize entries). The
        -- provider row's accepted SID rides along: finalizers that settle
        -- once-ever claims key on it, and a SID-less retry would release
        -- a claim for a message Twilio already accepted.
        || CASE
          WHEN s.metadata->>'entry_point' IN (${DURABLE_FINALIZE_PLACEHOLDERS})
            THEN jsonb_build_object('finalize_pending', true, 'provider_message_id', (
              SELECT p.twilio_sid FROM sms_log p
              WHERE p.metadata->>'scheduled_sms_log_id' = s.id::text
                AND p.direction = 'outbound'
                AND p.status IN ('queued', 'sent', 'delivered')
              ORDER BY p.created_at DESC
              LIMIT 1
            ))
          ELSE '{}'::jsonb
        END
    WHERE s.status = 'sending'
      AND s.scheduled_for IS NOT NULL
      AND s.scheduled_for <= ?
      AND s.updated_at <= ?
      AND EXISTS (
        SELECT 1 FROM sms_log p
        WHERE p.metadata->>'scheduled_sms_log_id' = s.id::text
          AND p.direction = 'outbound'
          AND p.status IN ('queued', 'sent', 'delivered')
      )
    RETURNING s.id, s.metadata, s.message_body, s.admin_user_id
  `, [now, now, now, ...DURABLE_FINALIZE_ENTRY_POINTS, now, staleBefore]);

  const settledRows = settled.rows || [];
  if (settledRows.length > 0) {
    logger.warn(`[scheduled-sms] Settled ${settledRows.length} stale claim(s) whose provider send already happened`);
    const { resolveSuggestionAfterSend, ignoreParkedSuggestions } = require('./sms-suggest-mode');
    for (const row of settledRows) {
      let meta = row.metadata;
      if (typeof meta === 'string') {
        try { meta = JSON.parse(meta); } catch { meta = {}; }
      }
      meta = meta || {};
      if (meta.agent_decision_id) {
        await resolveSuggestionAfterSend({
          decisionId: meta.agent_decision_id,
          sentBody: row.message_body,
          reviewedBy: row.admin_user_id || 'Admin',
        });
      }
      if (Array.isArray(meta.parked_decision_ids) && meta.parked_decision_ids.length) {
        await ignoreParkedSuggestions({
          decisionIds: meta.parked_decision_ids,
          reviewedBy: row.admin_user_id || 'Admin',
        });
      }
    }
  }

  const result = await db.raw(`
    UPDATE sms_log
    SET status = CASE
          WHEN ${reviewSafetyUntilSql} > ? THEN 'scheduled'
          WHEN ${attemptsSql} >= ? THEN 'failed'
          ELSE 'scheduled'
        END,
        scheduled_for = CASE
          WHEN ${reviewSafetyUntilSql} > ? THEN ${reviewSafetyUntilSql}
          ELSE scheduled_for
        END,
        updated_at = ?,
        metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
          'scheduled_sms_recovered_at', ?::timestamptz
        )
        -- terminal_pending rides the failed flip ATOMICALLY (same contract
        -- as finalize_pending above): the terminal hook runs right after
        -- this recovery, and a crash/throwing hook must leave a durable
        -- obligation the terminal-hook sweep can find. Entry-point list =
        -- registry entries with an onTerminal hook.
        || CASE
          WHEN COALESCE(${reviewSafetyUntilSql} <= ?, true)
            AND ${attemptsSql} >= ? AND COALESCE(metadata->>'entry_point', '') IN (${TERMINAL_HOOK_PLACEHOLDERS})
            THEN jsonb_build_object('terminal_pending', true)
          ELSE '{}'::jsonb
        END
    WHERE status = 'sending'
      AND scheduled_for IS NOT NULL
      AND scheduled_for <= ?
      AND updated_at <= ?
    RETURNING id, status, metadata
  `, [now, SCHEDULED_SMS_MAX_ATTEMPTS, now, now, now, now, SCHEDULED_SMS_MAX_ATTEMPTS, ...TERMINAL_HOOK_ENTRY_POINTS, now, staleBefore]);

  const recovered = result.rows || [];
  if (recovered.length > 0) {
    const retryCount = recovered.filter(row => row.status === 'scheduled').length;
    const failedCount = recovered.filter(row => row.status === 'failed').length;
    logger.warn(`[scheduled-sms] Recovered ${recovered.length} stale claim(s): ${retryCount} retried, ${failedCount} failed`);

    // Rows that exhausted their attempts will never send — any Agent Review
    // decisions parked behind them must return to the composer now, not
    // after the 48h expiry sweep, and any deferred-replay obligation must
    // hand off per its registry terminal hook (release once-ever claims,
    // arm review fallbacks, flip referral/report state into the admin
    // lane — otherwise those stay falsely successful forever). Retried
    // rows keep their decisions parked and their obligations queued.
    const decisionIds = [];
    for (const row of recovered) {
      if (row.status !== 'failed') continue;
      let meta = row.metadata;
      if (typeof meta === 'string') {
        try { meta = JSON.parse(meta); } catch { meta = {}; }
      }
      meta = meta || {};
      if (meta.agent_decision_id) decisionIds.push(meta.agent_decision_id);
      if (Array.isArray(meta.parked_decision_ids)) decisionIds.push(...meta.parked_decision_ids);
      if (meta.entry_point) {
        const { runTerminalHookDurably } = require('./messaging/deferred-replay-registry');
        await runTerminalHookDurably(row.id, meta.entry_point, meta);
      }
    }
    if (decisionIds.length) {
      await require('./sms-suggest-mode').reopenScheduledSuggestions({
        decisionIds,
        reason: 'Scheduled send failed after repeated claim timeouts — suggestion reopened.',
      });
    }
  }
}

async function claimDueScheduledSms(now) {
  const result = await db.raw(`
    WITH due AS (
      SELECT id
      FROM sms_log
      WHERE status = 'scheduled'
        AND (
          (scheduled_for IS NOT NULL AND scheduled_for <= ?)
          -- Owner ruling 2026-09-28: the 8am-8pm window no longer fences the
          -- voicemail text-back at all (missed_call_text_back /
          -- voicemail_lead_sms are CUSTOMER_ACTION_ENTRY_POINTS), so a row
          -- queued only because that window was closed
          -- (original_block_code QUIET_HOURS_HOLD) is due NOW — whether it
          -- was queued before this code shipped, or by an old instance
          -- still running mid-deploy. Every OTHER voicemail_lead_sms_deferred
          -- retry reason (suppression retry, an in-flight dedupe wait, …)
          -- keeps its own scheduled_for. Only a row never claimed yet
          -- (no scheduled_sms_attempts) is pulled forward: original_block_code
          -- survives retries, so once the first accelerated attempt has run,
          -- a failure's backoff (scheduled_for) must be honored rather than
          -- re-claimed every tick until its attempts are exhausted.
          OR (metadata->>'entry_point' = 'voicemail_lead_sms_deferred'
              AND metadata->>'original_block_code' = 'QUIET_HOURS_HOLD'
              AND COALESCE(NULLIF(metadata->>'scheduled_sms_attempts', ''), '0') = '0')
        )
      ORDER BY scheduled_for ASC, created_at ASC
      FOR UPDATE SKIP LOCKED
      LIMIT ?
    )
    UPDATE sms_log AS s
    SET status = 'sending',
        updated_at = ?,
        -- A quiet-hours voicemail row claimed ahead of its old 8 AM
        -- scheduled_for (above) is pulled to the claim time, so
        -- recoverStaleScheduledSmsClaims (scheduled_for <= now) can recover
        -- it if this worker dies mid-send. A plainly due row is unchanged.
        scheduled_for = LEAST(s.scheduled_for, ?::timestamptz),
        metadata = COALESCE(s.metadata, '{}'::jsonb) || jsonb_build_object(
          'scheduled_sms_claimed_at', ?::timestamptz,
          'scheduled_sms_attempts',
          CASE
            -- An exhausted ambiguous review handoff is claimed only so the
            -- terminal hook can run after its 72-hour safety hold. It must not
            -- consume a fourth send attempt.
            WHEN s.metadata->>'review_delivery_uncertain_exhausted' = 'true'
              THEN CASE
                WHEN COALESCE(s.metadata->>'scheduled_sms_attempts', '') ~ '^[0-9]+$'
                  THEN (s.metadata->>'scheduled_sms_attempts')::int
                ELSE 0
              END
            WHEN COALESCE(s.metadata->>'scheduled_sms_attempts', '') ~ '^[0-9]+$'
              THEN (s.metadata->>'scheduled_sms_attempts')::int + 1
            ELSE 1
          END
        )
    FROM due
    WHERE s.id = due.id
    RETURNING s.*
  `, [now, SCHEDULED_SMS_CLAIM_LIMIT, now, now, now]);

  return result.rows || [];
}

async function recoverStaleScheduledEstimateClaims(now) {
  const staleBefore = new Date(now.getTime() - SCHEDULED_ESTIMATE_STALE_CLAIM_MS);
  const result = await db.raw(`
    UPDATE estimates
    SET status = CASE
          WHEN COALESCE(scheduled_send_attempts, 0) >= ? THEN 'send_failed'
          ELSE 'scheduled'
        END,
        last_send_error = COALESCE(last_send_error, 'Scheduled estimate send claim timed out'),
        updated_at = ?
    WHERE status = 'sending'
      AND scheduled_at IS NOT NULL
      AND updated_at <= ?
    RETURNING status
  `, [SCHEDULED_ESTIMATE_MAX_ATTEMPTS, now, staleBefore]);

  const recovered = result.rows || [];
  if (recovered.length > 0) {
    const retryCount = recovered.filter(row => row.status === 'scheduled').length;
    const failedCount = recovered.filter(row => row.status === 'send_failed').length;
    logger.warn(`[scheduled-estimates] Recovered ${recovered.length} stale claim(s): ${retryCount} retried, ${failedCount} failed`);
  }

  // Immediate sends (POST /:id/send) claim the row as `sending` for the
  // duration of the send and release it in the route, but a hard crash between
  // the claim and the release would strand the estimate as `sending` — with no
  // scheduled_at, the sweep above never touches it. An immediate send completes
  // in seconds, so any `sending` row with no scheduled_at older than the stale
  // window is a crashed send; surface it as `send_failed` so it stays editable
  // and re-sendable rather than permanently locked.
  //
  // EXCLUDE automated quote-send claims (lead_webhook and estimator_engine):
  // they reuse the same row shape (status='sending', no scheduled_at) but have
  // their OWN recovery that preserves their auto-send / uncertain-delivery state.
  // Leave rows with an unattempted autoSend claim to that recovery so a crashed
  // auto-send isn't downgraded to a manual `send_failed`.
  const immediate = await db.raw(`
    UPDATE estimates
    SET status = 'send_failed',
        last_send_error = COALESCE(last_send_error, 'Immediate estimate send was interrupted'),
        updated_at = ?
    WHERE status = 'sending'
      AND scheduled_at IS NULL
      AND updated_at <= ?
      AND NOT (
        source IN ('lead_webhook', 'estimator_engine')
        AND COALESCE(
          estimate_data->'automation'->'autoSend'->>'claimedAt',
          estimate_data->'automation'->'autoSend'->>'claimed_at'
        ) IS NOT NULL
        AND estimate_data->'automation'->'autoSend'->>'attemptedAt' IS NULL
        AND estimate_data->'automation'->'autoSend'->>'attempted_at' IS NULL
        AND estimate_data->'automation'->'autoSend'->>'blockedAt' IS NULL
        AND estimate_data->'automation'->'autoSend'->>'blocked_at' IS NULL
      )
    RETURNING id
  `, [now, staleBefore]);
  const immediateRows = immediate.rows || [];
  if (immediateRows.length > 0) {
    logger.warn(`[scheduled-estimates] Recovered ${immediateRows.length} stale immediate send claim(s) to send_failed`);
  }

  // Wedged DEFERRED invalidations (codex P1, PR #3304): when a linkage
  // correction lands during a live delivery claim, the reconciler records
  // `invalidation_pending_*` and the send's claim release completes it. A
  // crash between the two leaves the estimate permanently stuck — every
  // send aborts on the pending marker with a non-matching claim token, the
  // former lead stays linked, and no corrected rebuild exists. The status
  // recoveries above don't touch estimate_data, so finish the transition
  // here once the claim is past its TTL. Best-effort: a failure logs and
  // the next sweep retries.
  try {
    const { sweepWedgedPendingInvalidations } = require('./admin-estimate-persistence');
    await sweepWedgedPendingInvalidations(now.getTime());
  } catch (err) {
    logger.warn(`[scheduled-estimates] wedged pending-invalidation sweep failed: ${err.message}`);
  }

  // Queued draft QUARANTINES (codex P0, PR #3304): when an identity
  // conflict or a rejected-call verdict could not persist its invalidation
  // — a transient DB outage during a fire-and-forget estimator pass — the
  // processor stamps the call and this drains the queue until the marker
  // lands. Without it the unmarked draft keeps a live public token.
  try {
    const { sweepPendingQuarantines, sweepPendingReconciles } = require('./estimator-engine');
    await sweepPendingQuarantines();
    // Reconcile-retry queue (local audit P0, PR #3304): reconcile-only
    // failures on settled calls have no other retry path.
    await sweepPendingReconciles();
  } catch (err) {
    logger.warn(`[scheduled-estimates] pending-quarantine sweep failed: ${err.message}`);
  }
}

async function claimDueScheduledEstimates(now) {
  // One claim per estimate GROUP per batch (codex #3244 r2): sending any
  // group member publishes its siblings with ONE customer message, so
  // claiming two due siblings in the same batch would deliver two messages —
  // and pre-claiming both to 'sending' would also hide each from the other's
  // group pre-flight. DISTINCT ON keeps only the earliest-due member of each
  // group in the claim; its send flips the still-'scheduled' siblings to
  // published, so they never come due on their own.
  const result = await db.raw(`
    WITH ranked AS (
      SELECT id,
             row_number() OVER (
               PARTITION BY COALESCE(estimate_group_id::text, id::text)
               ORDER BY scheduled_at ASC, created_at ASC
             ) AS rn
      FROM estimates AS c
      WHERE status = 'scheduled'
        AND scheduled_at IS NOT NULL
        -- Archived rows never send (codex P0, PR #3304): linkage
        -- invalidation archives stale wrong-lead drafts, and the cron
        -- must not claim one scheduled before that commit.
        AND archived_at IS NULL
        AND scheduled_at <= ?
        -- A clarify re-price hold pulls the row off the cron. The reply's own
        -- unschedule reaches 'scheduled' rows; a hold that landed on a claimed
        -- row (or past a failed unschedule) is refused at send time, and
        -- claiming it again would only burn an attempt (codex r18 P2 on
        -- #3804). Repeated at every stage like the archive guard.
        AND ${REPRICE_PENDING_ABSENT_SQL}
        -- Cross-process guard (codex #3244 r3): once any member of a group is
        -- mid-send (another pod's batch), the whole group is spoken for — its
        -- send publishes the rest. Claiming a second member here would only
        -- burn attempts against the pre-flight 409.
        AND NOT EXISTS (
          SELECT 1 FROM estimates s
          WHERE c.estimate_group_id IS NOT NULL
            AND s.estimate_group_id = c.estimate_group_id
            AND s.status = 'sending'
        )
    ), due AS (
      SELECT e.id
      FROM estimates e
      JOIN ranked r ON r.id = e.id AND r.rn = 1
      WHERE e.status = 'scheduled'
        AND e.scheduled_at IS NOT NULL
        -- Repeated at every stage (codex P1, PR #3304): ranked's snapshot
        -- can predate a concurrent archive, and EvalPlanQual re-evaluates
        -- the locked row against THIS stage's predicate — without the
        -- guard here (and on the final UPDATE) an archiving that landed
        -- mid-claim would still deliver the invalidated content.
        AND e.archived_at IS NULL
        AND e.scheduled_at <= ?
        AND ${REPRICE_PENDING_ABSENT_SQL}
      ORDER BY e.scheduled_at ASC, e.created_at ASC
      FOR UPDATE OF e SKIP LOCKED
      LIMIT ?
    )
    UPDATE estimates AS e
    SET status = 'sending',
        scheduled_send_attempts = COALESCE(e.scheduled_send_attempts, 0) + 1,
        last_send_error = NULL,
        updated_at = ?
    FROM due
    WHERE e.id = due.id
      AND e.archived_at IS NULL
      AND ${REPRICE_PENDING_ABSENT_SQL}
    RETURNING e.*
  `, [now, now, SCHEDULED_ESTIMATE_CLAIM_LIMIT, now]);

  return result.rows || [];
}

async function markScheduledEstimateSendFailure(est, errorMessage, { retry = false, now = new Date() } = {}) {
  const attempts = Number(est.scheduled_send_attempts || 0);
  const shouldRetry = retry && attempts < SCHEDULED_ESTIMATE_MAX_ATTEMPTS;
  await db('estimates')
    .where({ id: est.id, status: 'sending' })
    .update({
      status: shouldRetry ? 'scheduled' : 'send_failed',
      scheduled_at: shouldRetry ? new Date(now.getTime() + SCHEDULED_ESTIMATE_RETRY_DELAY_MS) : null,
      last_send_error: String(errorMessage || 'Scheduled estimate send failed').slice(0, 1000),
      updated_at: db.fn.now(),
    });
}

function parseListEnv(value, fallback) {
  const items = String(value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return items.length ? items : fallback;
}

function parsePositiveEnvInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

async function runContentRegistryMaintenance({
  registry = require('./content/content-registry'),
  liveStatus = require('./content/content-registry-live-status'),
  ownedUrlHealth = require('./seo/owned-url-health'),
} = {}) {
  const contentType = String(process.env.CONTENT_REGISTRY_MAINTENANCE_CONTENT_TYPE || '').trim() || null;
  const syncResult = await registry.runContentRegistrySync({
    astroSource: 'github',
    githubRef: process.env.CONTENT_REGISTRY_GITHUB_REF || process.env.GITHUB_ASTRO_DEFAULT_BRANCH || null,
    contentType,
    commit: true,
  });
  if (!syncResult.ok) {
    throw new Error(`sync failed: ${syncResult.error || 'unknown error'}`);
  }

  const statuses = parseListEnv(process.env.CONTENT_REGISTRY_LIVE_STATUS_STATUSES, CONTENT_REGISTRY_LIVE_STATUSES);
  const limit = parsePositiveEnvInt(process.env.CONTENT_REGISTRY_LIVE_STATUS_LIMIT, CONTENT_REGISTRY_LIVE_LIMIT);
  const liveResult = await liveStatus.runContentRegistryLiveStatusCheck({
    statuses,
    limit,
    commit: true,
  });
  if (!liveResult.ok) {
    throw new Error(`live status failed: ${liveResult.error || 'unknown error'}`);
  }

  // Owned cited-URL health rides the same maintenance run (AGENTS.md: one
  // fetcher/sweep, not a parallel cron) — it reuses this run's live-status
  // checker but reads a DIFFERENT candidate list (mention data, not registry
  // rows), so it is additionally gated on GATE_SEO_INTELLIGENCE, the gate
  // that owns the mention data it depends on. Fails soft: a health-check
  // hiccup must never fail the registry sync/live-status refresh that owns
  // this run (that failure is the one this function fails closed for).
  let ownedUrlHealthResult = null;
  if (isEnabled('seoIntelligence')) {
    try {
      const result = await ownedUrlHealth.runOwnedUrlHealthCheck();
      ownedUrlHealthResult = { checked: result.checked, bad: result.bad };
      logger.info(`[content-registry] owned cited-URL health: checked=${result.checked} bad=${result.bad}`);
    } catch (err) {
      logger.error(`[content-registry] owned cited-URL health check failed: ${err.message}`);
      ownedUrlHealthResult = { error: err.message };
    }
  }

  return {
    sync: syncResult.summary,
    live: liveResult.summary,
    ownedUrlHealth: ownedUrlHealthResult,
    sync_run_id: syncResult.sync_run_id,
    statuses,
    limit,
  };
}

async function runAutonomousOpportunityMining({
  miner = require('./seo/gsc-opportunity-miner'),
} = {}) {
  const periodDays = parsePositiveEnvInt(process.env.AUTONOMOUS_OPPORTUNITY_MINE_PERIOD_DAYS, 28);
  const result = await miner.mineAll({ periodDays, persist: true });
  logger.info(`[autonomous-opportunity-miner] mined period=${periodDays}d persisted=${result.persisted || 0}`);
  return result;
}

// The 4:20 route re-order and 4:40 day re-plan crons only BORROW the 4:10 writer lock
// ('auto-dispatch-recurring'; recordHealth:false so no health row is stamped under that
// name). They wait for it, bounded, instead of skipping while the 4:10 run (road check
// up to 20 min) still holds it.
const NIGHT_PASS_LOCK_WAIT_MS = 25 * 60 * 1000;
function nightPassLockOptions() {
  return { recordHealth: false, waitForLockMs: NIGHT_PASS_LOCK_WAIT_MS };
}

const AUDIT_LOCK_WAIT_MS = 10 * 60 * 1000;
let activePrimaryAudit = null;

async function triggerNightlyAuditEmail(isCatchUpTick) {
  const { isEnabled } = require('../config/feature-gates');
  if (!isEnabled('cronJobs') || !isEnabled('autoDispatch')) return;
  // If a late 4:40 primary audit is still in flight on this process at 5:15 AM,
  // wait for it first so runScheduled's same-process coalescing never drops the
  // night's only catch-up tick; cross-replica overlap waits via waitForLockMs.
  if (isCatchUpTick && activePrimaryAudit) await activePrimaryAudit.catch(() => {});
  const waitOpts = { recordHealth: false, waitForLockMs: AUDIT_LOCK_WAIT_MS };
  const outerOpts = isCatchUpTick ? { waitForLockMs: AUDIT_LOCK_WAIT_MS } : undefined;
  const run = (async () => {
    try {
      await runExclusive('auto-dispatch-audit-email', async () => {
        const { runAutoDispatchAuditEmail } = require('./auto-dispatch/nightly-audit-email');
        // Canonical lock order matches 4:40 AM day-replan (day-replan-nightly -> auto-dispatch-recurring)
        // so neither 4:40 nor 5:15 catch-up can race a late day-replan or night writer (zero deadlock cycle).
        const afterReplan = await runExclusive('day-replan-nightly', async () => {
          const afterDispatch = await runExclusive('auto-dispatch-recurring', async () => {
            const res = await runAutoDispatchAuditEmail({ nowDate: new Date(), isCatchUpTick });
            if (res && (res.skipped === 'query_failed' || res.error === true)) {
              throw new Error(`auto-dispatch audit email failed (${res.skipped || 'send_error'})`);
            }
          }, waitOpts);
          if (afterDispatch && afterDispatch.skipped === true) {
            throw new Error(`audit deferred (${afterDispatch.reason}) - night writer still holds lock`);
          }
        }, waitOpts);
        if (afterReplan && afterReplan.skipped === true) {
          throw new Error(`audit deferred (${afterReplan.reason}) - day-replan still holds lock`);
        }
      }, outerOpts);
    } catch (err) {
      logger.error(`[auto-dispatch-audit] cron failed: ${err.message}`);
    }
  })();
  if (!isCatchUpTick) {
    activePrimaryAudit = run;
    try { await run; } finally { if (activePrimaryAudit === run) activePrimaryAudit = null; }
  } else {
    await run;
  }
}

async function runDayReplanNightlyWithAudit(runReplan) {
  // Call-time read so a Railway var flip takes effect on the next tick.
  if (require('../config/feature-gates').dayReplanMode() === 'off') {
    await triggerNightlyAuditEmail(false);
    return;
  }
  logger.info('Running: Day re-plan');
  let replanErr = null;
  let outerOutcome = null;
  try {
    outerOutcome = await runReplan();
  } catch (err) {
    replanErr = err;
  }
  // If another worker owns the day-replan lock, let THAT worker send the audit
  // once its moves commit (never send an incomplete audit from the losing worker).
  const losingWorker = outerOutcome && outerOutcome.skipped === true && outerOutcome.reason === 'lease_held';
  if (!losingWorker) {
    try {
      await triggerNightlyAuditEmail(false);
    } catch (emailErr) {
      logger.error(`[auto-dispatch-audit] cron failed: ${emailErr.message}`);
    }
  }
  if (replanErr) throw replanErr;
}

async function runMorningEstimateSweeps() {
  logger.info('Running: converted-customer estimate archive sweep');
  try {
    const { archiveConvertedOpenEstimates } = require('./estimate-conversion-guard');
    await archiveConvertedOpenEstimates();
  } catch (err) {
    logger.error(`Converted-estimate archive sweep failed — skipping estimate expiration status flips this run: ${err.message}`);
    // Skipping expiration must NOT skip the terminal-deposit refund sweep
    // that runs inside it — that sweep is the only daily self-healing path
    // for stranded deposit refunds, and an archive-sweep bug must never
    // block customer money. Run it directly instead.
    try {
      const { sweepTerminalEstimateDeposits } = require('./estimate-deposits');
      await sweepTerminalEstimateDeposits();
    } catch (e) {
      logger.error(`Terminal-estimate deposit sweep failed: ${e.message}`);
    }
    return;
  }
  // Expired estimates whose customer booked later count as won. Own
  // try/catch: a failure here must not stop expiration.
  try {
    const { reclaimExpiredConvertedEstimates } = require('./estimate-conversion-guard');
    await reclaimExpiredConvertedEstimates();
  } catch (err) {
    logger.error(`Expired-estimate booked-won reclaim failed: ${err.message}`);
  }
  // Narrow email decline auto-close (shadow by default behind
  // GATE_ESTIMATE_REPLY_AUTO_CLOSE; owner ruling 2026-12-14). Runs before
  // expiration so explicit declines close (or log shadow hits) cleanly.
  try {
    const { sweepEstimateReplyDeclines } = require('./estimate-reply-decline-sweep');
    await sweepEstimateReplyDeclines();
  } catch (err) {
    logger.error(`Estimate reply-decline sweep failed: ${err.message}`);
  }
  logger.info('Running: Estimate expiration sweep');
  try {
    const { runEstimateExpiration } = require('./estimate-expiration');
    await runEstimateExpiration();
  } catch (err) {
    logger.error(`Estimate expiration sweep failed: ${err.message}`);
  }
}

function initScheduledJobs() {
  const { isEnabled, logGateStatus } = require('../config/feature-gates');
  logGateStatus();

  // A process that died mid-job (deploy kill) left its job_health row at
  // 'running'; settle every such row whose advisory lock nobody holds
  // (cron-lock.settleDeadRunningJobs). Once at boot, then every 15 min: on
  // a rolling deploy the OUTGOING instance still holds its locks while this
  // one boots and is killed afterwards, so the boot pass alone would skip
  // exactly the rows it exists for (pre-push codex P1). Registered ABOVE
  // the cronJobs early return — it is maintenance of the health ledger,
  // not a job — and unguarded by runExclusive: the pinned conditional
  // update makes concurrent passes harmless. The sweep reads pg_locks and
  // never takes a work lease, and runs at :03/:18/:33/:48 — off every
  // quarter-hour and top-of-hour job boundary (codex P1 on #4103).
  // Fire-and-forget, fail-soft. After each settle pass, a job that registered
  // itself with registerDeployKillRetry (below, next to its cron) and whose
  // row reads "killed mid-run" is re-run — see utils/deploy-kill-retry.js.
  // The retry reads job_health, not this pass's result, so a pass that dies
  // before the retry starts leaves the work for the next pass or instance.
  // An instance with cron jobs off registers nothing, so it never retries.
  const settleDeadRunning = () => require('../utils/cron-lock').settleDeadRunningJobs()
    .then(() => retryDeployKilledJobs())
    .catch((err) => logger.warn(`[scheduler] dead-running job_health settle failed: ${err.message}`));
  settleDeadRunning();
  cron.schedule('3,18,33,48 * * * *', settleDeadRunning, { timezone: 'America/New_York' });

  // Cancel-notice late-claim rollout boundary (codex #3233 r35): stamped
  // at BOOT when the hook gate is on, so the boundary necessarily
  // predates every gated cancellation this deploy processes — a cancel
  // whose in-trx claim failed before the first 15-minute sweep tick is
  // still inside the late-claim window. Idempotent (first stamp wins);
  // the sweep keeps its own stamp as a backstop. Fail-soft: a miss here
  // only narrows recovery to the sweep's stamp.
  if (isEnabled('cancelNoticeHook')) {
    db('ops_email_send_state')
      // Stamped with this pod's BOOT time, same as the sweep-side stamp
      // (codex #3233 r39/r41): a late fire-and-forget insert must not
      // look newer than a gate-off pod's boot and survive its guards.
      .insert({ email_key: 'cancel-notice-hook-enabled-at', last_sent_at: PROCESS_BOOT_AT, updated_at: db.fn.now() })
      .onConflict('email_key')
      .ignore()
      .catch((err) => logger.warn(`[scheduler] cancel-notice boundary stamp failed: ${err.message}`));
    // Replace a boundary from a PREVIOUS enable interval (older than the
    // newest observed disable) instead of ignoring it (codex r42).
    db.raw(
      "UPDATE ops_email_send_state SET last_sent_at = ?, updated_at = now() WHERE email_key = 'cancel-notice-hook-enabled-at' AND last_sent_at < COALESCE((SELECT ds.last_sent_at FROM ops_email_send_state ds WHERE ds.email_key = 'cancel-notice-hook-disabled-at'), '-infinity'::timestamptz)",
      [PROCESS_BOOT_AT],
    ).catch((err) => logger.warn(`[scheduler] cancel-notice boundary refresh failed: ${err.message}`));
  } else {
    // Gate OFF: clear the boundary so a later re-enable stamps a FRESH
    // one (codex #3233 r36) — cancellations made while the gate was off
    // must never backfill claims on re-enable. Env gates only change
    // across a restart, so this boot-time clear segments every enable
    // interval; the sweep repeats it as a backstop.
    db('ops_email_send_state')
      .where({ email_key: 'cancel-notice-hook-enabled-at' })
      // Generation guard (codex #3233 r37/r38): never delete a marker
      // stamped after this process booted — it belongs to a newer
      // gate-on pod.
      .where('last_sent_at', '<', PROCESS_BOOT_AT)
      .del()
      .catch((err) => logger.warn(`[scheduler] cancel-notice boundary clear failed: ${err.message}`));
    // Durable disable record (codex r42) — survives a draining gate-on
    // pod recreating the boundary after this one-shot clear.
    db.raw(
      "INSERT INTO ops_email_send_state (email_key, last_sent_at, updated_at) VALUES ('cancel-notice-hook-disabled-at', ?, now()) ON CONFLICT (email_key) DO UPDATE SET last_sent_at = GREATEST(ops_email_send_state.last_sent_at, EXCLUDED.last_sent_at), updated_at = now()",
      [PROCESS_BOOT_AT],
    ).catch((err) => logger.warn(`[scheduler] cancel-notice disable stamp failed: ${err.message}`));
  }

  // =========================================================================
  // DAILY 4:10AM — Auto-Dispatch: optimize FUTURE recurring visits more than
  // 14 days out (route proximity + customer scheduling preferences). Double-
  // gated (cronJobs AND autoDispatch). Existing handoff alert maintenance is
  // recovery work: it remains registered when either gate is off and cannot
  // move appointments. Placement runs in the configured mode — dry_run by
  // default; it only applies moves when AUTO_DISPATCH_MODE=apply.
  // =========================================================================
  cron.schedule('10 4 * * *', async () => {
    logger.info('Running: Auto-Dispatch scheduling maintenance');
    try {
      // runExclusive: read-then-act job — a Railway deploy overlap or a slow
      // prior tick must not double-run and bypass the per-run change cap.
      await runExclusive('auto-dispatch-recurring', async () => {
        if (!isEnabled('cronJobs') || !isEnabled('autoDispatch')) {
          const { flagUnplacedVisits, maintainMissingGeoNotices } = require('./auto-dispatch/audit');
          const { getAutoDispatchConfig } = require('./auto-dispatch/config');
          // No placement run tonight: close pin notices that no longer apply.
          // Each upkeep runs even when the other fails; the first failure is
          // thrown after both ran.
          const failures = [];
          await flagUnplacedVisits(getAutoDispatchConfig()).catch((err) => failures.push(err));
          await maintainMissingGeoNotices().catch((err) => failures.push(err));
          // Move-check notices get their upkeep on this path too. A manual
          // apply run can still raise them with the cron off, so they close
          // by the same rule as in a run: all of them only when the
          // proofreader's own gate is off.
          const moveCheck = require('./auto-dispatch/proofreader/nightly');
          const proofreaderOn = getAutoDispatchConfig().proofreaderEnabled === true;
          const moveCheckClosed = await moveCheck.closeNotices(new Date(), { enabled: proofreaderOn });
          if (!moveCheckClosed) failures.push(new Error('move-check notice close failed'));
          const stuckRes = await moveCheck.escalateRepeatedHolds(null, { enabled: proofreaderOn, nowDate: new Date() });
          if (stuckRes && stuckRes.failed) failures.push(new Error('repeated move-hold notice upkeep failed'));
          // The move-check-down notice by the same rule: it closes when the
          // check is off; with no run, nothing else changes it.
          const checkDown = await require('./auto-dispatch/check-down-notice').noteRun(null, { enabled: getAutoDispatchConfig().proofreaderEnabled === true, nowDate: new Date() });
          if (checkDown.action === 'error') failures.push(new Error('move-check-down notice upkeep failed'));
          if (failures.length) throw failures[0];
          return;
        }
        const { runAutoDispatch } = require('./auto-dispatch');
        const result = await runAutoDispatch({ triggeredBy: 'cron' });
        logger.info(`[auto-dispatch] cron run ${result.runId} ${result.status}: evaluated=${result.evaluated} recommended=${result.recommended} changed=${result.changed} skipped=${result.skipped} failed=${result.failed}`);
        // completed_with_errors (guard-read outage or failed applies) and
        // failed must FAIL job health — the run row already records the
        // detail; a degraded night must not read as a green
        // auto-dispatch-recurring (same guard as the 4:20 reorder cron).
        if (result.status !== 'completed') {
          throw new Error(`auto-dispatch run ${result.runId} unhealthy: status=${result.status} failed=${result.failed}`);
        }
      });
    } catch (err) {
      logger.error(`Auto-Dispatch run failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // HOURLY :27 — Consultation-outcome reconciliation sweep. THE COMPLETENESS
  // GUARANTEE behind the direct hooks at admin-leads.js/admin-schedule.js
  // (see the RECONCILIATION MODEL note atop consultation-outcomes.js): those
  // two hooks are the fast path at the two main manual-booking routes, but
  // wiring markWonForCustomer into every scheduled_services insert site
  // one-by-one does not converge (estimate-accept, proposal-win, the
  // funnel, voice-relay confirm, re-service, and whatever ships next all
  // create real bookings too). This sweep scans every open (warm/cold)
  // consultation outcome within its 90-day attribution window and re-runs
  // the SAME evidence check (findSaleEvidenceForConsultation) the hooks
  // use, so any OTHER insert path is reconciled within the hour regardless.
  // Idempotent (the guarded UPDATE only ever touches a still-open row) and
  // best-effort per row (one row's failure is logged and skipped, never
  // aborts the rest of the sweep). Ungated — ordinarily-dark by construction
  // rather than behind a GATE_*: a no-op beyond a handful of row-lock
  // queries whenever there are no open outcomes to reconcile. See
  // server/services/consultation-outcomes.js.
  //
  // Round 12 fix (codex P1 scheduler.js:6918, post-push): this registration
  // MUST sit above the GATE_CRON_JOBS early return below — the comment
  // above already said "ungated," but the registration itself was placed
  // BELOW that return, so with cron jobs off (GATE_CRON_JOBS=false) this
  // cron.schedule call was never reached at all: nothing reconciled
  // bookings from any no-hook path (e.g. booking.js's public booking flow)
  // while crons were off. Registered here, alongside settleDeadRunning and
  // the cancel-notice boundary maintenance above — the established pattern
  // in this function for "runs regardless of GATE_CRON_JOBS."
  // =========================================================================
  cron.schedule('27 * * * *', async () => {
    try {
      await runExclusive('consultation-outcome-reconcile', async () => {
        const { reconcileOpenConsultationOutcomes } = require('./consultation-outcomes');
        const result = await reconcileOpenConsultationOutcomes();
        if (result.won > 0 || result.no_show_repaired > 0 || result.reopened > 0 || result.errors > 0) {
          logger.info(`[consultation-outcome-reconcile] scanned=${result.scanned} won=${result.won} no_show_repaired=${result.no_show_repaired || 0} reopened=${result.reopened || 0} errors=${result.errors}`);
        }
        // Codex #4710 r15 P2 :733: errors > 0 must FAIL job health, same
        // guard the auto-dispatch cron above uses — reconcileOpenConsultationOutcomes
        // is best-effort per row (one row's failure never aborts the sweep),
        // but a sweep that logged errors and still resolved read as a green
        // consultation-outcome-reconcile in job_health, hiding a degraded
        // pass (e.g. a systemic evidence-lookup failure) behind a "success".
        if (result.errors > 0) {
          throw new Error(`consultation-outcome reconcile sweep unhealthy: errors=${result.errors} scanned=${result.scanned}`);
        }
      });
    } catch (err) {
      logger.error(`Consultation-outcome reconcile tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY MIN — star-key hold recovery (call-hold.js). A recording resume that failed after a press 1, and a voicemail
  // callback bell that was not written, finish here: it reads recent calls with either still pending and drains them
  // through the per-call sender lease, so overlapping deploy instances send one resume and raise one bell. Registered
  // before the GATE_CRON_JOBS return and run whatever GATE_CALL_HOLD says: it only finishes work already started
  // (a silent recording and a missed callback are the damage). No runExclusive on purpose, like the sweep below.
  // =========================================================================
  cron.schedule('* * * * *', async () => {
    try {
      await require('./call-hold').recoverPendingHolds();
    } catch (err) {
      logger.error(`[call-hold] recovery tick failed: ${err.message}`);
    }
    // The same tick, also whatever the gates say: a conference call whose winning staff leg is over while its room is
    // still open (a staff-end event a restart lost) gets its room ended (call-conference-path.js recoverStaffEnds).
    try {
      await require('./call-conference-path').recoverStaffEnds();
    } catch (err) {
      logger.error(`[conference] staff-end recovery tick failed: ${err.message}`);
    }
    // And a caller nobody answered whose no-answer backstop (an in-memory timer) a restart lost: to voicemail
    // (call-conference-path.js recoverUnansweredRings).
    try {
      await require('./call-conference-path').recoverUnansweredRings();
    } catch (err) {
      logger.error(`[conference] ring recovery tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY MIN — Bundled tech pushes. A burst of
  // visit changes (an office script, many single moves in a row) sends each
  // tech ONE push once their changes go quiet, not one per visit. Registered
  // before the GATE_CRON_JOBS return below, like the reconcile above:
  // deliver() holds pushes whether or not cron jobs run,
  // and only this sweep sends them (Codex #6459 r2). No runExclusive on
  // purpose: each tech's cards are claimed in one UPDATE under the sweep's own
  // token, so overlapping deploy instances never push the same cards, and no
  // lock is held across a push (owner ruling 2026-09-30, #5421).
  // =========================================================================
  // =========================================================================
  // EVERY MIN — Stripe email sync (stripe-email-sync.js, owner 2026-11-27 "build"). Drains the durable jobs a customer
  // email change wrote, so Stripe's copy of the email follows. Before the GATE_CRON_JOBS return: it finishes work a
  // confirmed change already started. No runExclusive: each job is claimed FOR UPDATE SKIP LOCKED.
  // =========================================================================
  cron.schedule('* * * * *', async () => {
    try {
      await require('./stripe-email-sync').drainDue();
    } catch (err) {
      logger.error(`[stripe-email-sync] drain failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  cron.schedule('* * * * *', async () => {
    try {
      await require('./tech-visit-notifications').flushBundledPushes();
    } catch (err) {
      logger.error(`[tech-push-bundle] sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // EVERY MINUTE — a card pause that began before a restart (or whose live text has stopped) still ends:
  // re-arms the resume timer of an open pause and sends a due resume. Registered before the GATE_CRON_JOBS
  // return and run whatever GATE_CALL_RECORDING_CARD_PAUSE says: a pause started while it was on must
  // end, and a silent recording is the damage. No runExclusive on purpose: the per-call sender lease keeps
  // overlapping deploy instances from sending twice, and no lock is held across a Twilio request.
  cron.schedule('* * * * *', async () => {
    try {
      await require('./live-call-card-pause').recoverOpenPauses();
    } catch (err) {
      logger.error(`[live-card-pause] recovery tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // SMS prompt patches (GATE_SMS_PROMPT_AUTOPROMOTE): the drafter's snapshot of the active patch
  // loads here, BEFORE the cronJobs early return below, so a process with crons disabled still
  // drafts with the live patch (and its version tag). The watcher starts in every mode: it reads
  // the environment only (no database read) until the mode is 'true', so a runtime flip from off
  // or observe to 'true' reaches this process too.
  require('./sms-prompt-patch').startPatchRefresh();

  // Company facts bank (owner 2026-11-25): the approved-lines snapshot loads here too, before the cronJobs return below, so a process with
  // crons disabled never serves a retired line past the 5-minute stale rule. Voice calls and email drafts read it (a process without the scheduler starts it on its first read); an empty bank changes nothing.
  require('./company-facts-bank').startBankRefresh();

  // Boundary maintenance runs BEFORE this early return (codex r40):
  // disabling scheduled tasks must not preserve a stale feature interval.
  if (!isEnabled('cronJobs')) {
    logger.info('[feature-gates] Cron jobs DISABLED — retaining handoff alert recovery only');
    return;
  }

  cron.schedule('* * * * *', async () => {
    try {
      await require('./schedule-block-reminders').processDueScheduleBlockReminders();
    } catch (err) {
      logger.error(`[schedule-block-reminders] sweep failed: ${err.code || err.name}`);
    }
  }, { timezone: 'America/New_York' });

  // Public forecast history: first successful snapshot per city / ET day.
  // Afternoon retry fills weather gaps, never rewrites morning predictions.
  cron.schedule('15 8,14 * * *', async () => {
    if (!gateEnvValue('GATE_PEST_FORECAST_HISTORY')) return;
    try {
      await runExclusive('pest-forecast-history', () => require('./pest-forecast/history').collectDailyForecasts());
    } catch (err) {
      logger.error(`[pest-forecast-history] ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // EVERY 15 MIN — archive draft estimates a later SENT estimate replaced
  // (owner 2026-10-06).
  cron.schedule('7,22,37,52 * * * *', async () => {
    try {
      await runExclusive('estimate-draft-retire', async () => {
        const { retireDraftsReplacedBySentEstimate } = require('./estimate-draft-retire');
        const result = await retireDraftsReplacedBySentEstimate();
        if (result.retired > 0) logger.info(`[estimate-draft-retire] archived ${result.retired} replaced draft(s)`);
      });
    } catch (err) {
      logger.error(`[estimate-draft-retire] tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // EVERY 15 MIN at :05 — the Multi-Home Discount on every home of a family (owner ruling 2026-08-06; family PR 2,
  // 2026-11-04). When a home's recurring plan starts with the Multi-Home Discount, the family's OTHER homes' upcoming
  // visits get the same discount through the Edit appointment "This and following" helpers (services/
  // multi-home-discount-apply.js). Dark behind GATE_MULTI_HOME_ALL_HOMES — read per tick BEFORE the cron lock, so off
  // is silent and a flip needs no restart. It changes prices (the owner flips the gate); it sends a customer nothing.
  cron.schedule('5,20,35,50 * * * *', async () => {
    const gates = require('../config/feature-gates');
    if (!(typeof gates.multiHomeAllHomesLive === 'function' && gates.multiHomeAllHomesLive())) return;
    try {
      await runExclusive('multi-home-all-homes', async () => {
        const result = await require('./multi-home-discount-apply').runMultiHomeAllHomes();
        if (result.applied || result.held || result.already || result.dropped) {
          logger.info(`[multi-home-all-homes] tick: ${result.applied} applied, ${result.already} already discounted, ${result.held} held, ${result.dropped} no longer a target`);
        }
      });
    } catch (err) {
      logger.error(`[multi-home-all-homes] tick failed: ${err.message}`);
    }
    // Family PR 3: right after the discount job, the "Your Multi-Home Discount is on" email (services/
    // multi-home-discount-email.js). Dark behind GATE_MULTI_HOME_DISCOUNT_EMAIL, read per tick BEFORE the cron lock;
    // off = no query, no send. Its own lock so a slow email run never holds up the next discount tick's lock.
    if (!(typeof gates.multiHomeDiscountEmailLive === 'function' && gates.multiHomeDiscountEmailLive())) return;
    try {
      await runExclusive('multi-home-discount-email', async () => {
        const result = await require('./multi-home-discount-email').runMultiHomeDiscountEmail();
        if (result.sent || result.failed || result.blocked) {
          logger.info(`[multi-home-discount-email] tick: ${result.sent} sent, ${result.deduped} already sent, ${result.blocked} blocked, ${result.failed} failed`);
        }
      });
    } catch (err) {
      logger.error(`[multi-home-discount-email] tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // HOURLY 8 AM-8 PM ET at :41 — the office check after a "report only, no
  // pay link" completion (owner 2026-10-30): a bill still open the next ET day
  // raises one needs-you Billing alert; a settled bill closes it. Office-side
  // only: no customer message.
  cron.schedule('41 8-20 * * *', async () => {
    try {
      await runExclusive('report-only-payment-alert', async () => {
        const result = await require('./report-only-payment-alert').runReportOnlyPaymentCheck();
        if (result.checked || result.closed) logger.info(`[report-only-payment-alert] ${result.checked} open bill(s), ${result.closed} alert(s) closed`);
      });
    } catch (err) {
      logger.error(`[report-only-payment-alert] tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // EVERY 15 MIN at :11 — the Mercury paycheck status poller (owner plan A, 2026-10-30). READ-ONLY toward Mercury:
  // it moves each open payroll payment on from Mercury's answers and rings the payroll bells; it never makes or
  // repeats a payment request. Gates (GATE_PAYROLL and GATE_PAYROLL_MERCURY_STATUS) read per tick, so a flip
  // needs no restart; off = no Mercury call at all. Sends nothing to a customer or staff member.
  cron.schedule('11,26,41,56 * * * *', async () => {
    const gates = require('../config/feature-gates');
    if (!(typeof gates.payrollLive === 'function' && gates.payrollLive())) return;
    if (!(typeof gates.payrollMercuryStatusLive === 'function' && gates.payrollMercuryStatusLive())) return;
    try {
      await runExclusive('payroll-mercury-poll', () => require('./payroll-mercury-poller').pollPayments());
    } catch (err) {
      logger.error(`[payroll-mercury-poller] tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // DAILY 12:07 AM ET — pay rate steps (owner 2026-11-05: $23.00, then $25 in the first full pay week after day 90).
  // Applies every step whose Monday has come, so the staff record shows the new rate that day. It catches up: any
  // due step, not only today's. A pay run applies due steps too. No gate, no message to anyone.
  cron.schedule('7 0 * * *', async () => {
    try {
      await runExclusive('payroll-rate-steps', async () => {
        const applied = await require('./payroll-rate-steps').applyDueStepsDaily();
        if (applied.length) logger.info(`[payroll-rate-steps] ${applied.length} pay rate step(s) applied`);
      });
    } catch (err) {
      logger.error(`[payroll-rate-steps] tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // BOOT (+60s, then EVERY 6H at :23) — SMS draft-route canary: probes the
  // routed reply-drafting providers (gpt mini default / Sonnet save-the-sale)
  // and alerts Adam the moment one stops answering (bad model ID, revoked key,
  // access/rate-limit denial). Without this, a dead route only shows up as
  // fall-back-to-FLAGSHIP warnings buried under live traffic. runExclusive so
  // a deploy overlap doesn't double-probe/double-alert.
  const smsDraftCanaryTick = async () => {
    try {
      await runExclusive('sms-draft-canary', () => require('./sms-draft-canary').runSmsDraftCanary());
    } catch (err) {
      logger.error(`[sms-draft-canary] tick failed: ${err.message}`);
    }
  };
  cron.scheduleTimeout(smsDraftCanaryTick, 60 * 1000);
  cron.schedule('23 */6 * * *', smsDraftCanaryTick, { timezone: 'America/New_York' });

  // EVERY 15 MIN — SMS offer ledger backfill (GATE_SMS_OFFER_LEDGER, dark):
  // re-records an offer whose post-send write failed after the carrier took
  // the text. Gate off, the sweep returns before touching the database.
  cron.schedule('7,22,37,52 * * * *', async () => {
    try {
      await runExclusive('sms-offer-ledger-backfill', async () => {
        const result = await require('./sms-offers').backfillMissedOffers();
        if (result.recorded > 0) logger.info(`[sms-offer-ledger-backfill] recorded=${result.recorded} scanned=${result.scanned}`);
        // Replies that arrived before their offer was recorded get their
        // shadow decision now (GATE_SMS_SCHEDULING_DECIDE; gate off, no read).
        const replies = await require('./sms-scheduling-decide').sweepUndecidedReplies();
        if (replies.recorded > 0) logger.info(`[sms-offer-ledger-backfill] decided ${replies.recorded} waiting replies`);
        // A text move whose customer notice never started (the process exited
        // right after the move committed) is finished here.
        const effects = await require('./sms-scheduling-act').finishMoveEffects();
        if (effects.finished > 0) logger.info(`[sms-offer-ledger-backfill] finished ${effects.finished} move notices`);
        if (effects.error) throw new Error('sms move effects sweep unhealthy');
        if (replies.errors > 0) throw new Error(`sms reply decide sweep unhealthy: errors=${replies.errors} scanned=${replies.scanned}`);
        // A failed scan or write must fail job health, not read as a green tick.
        if (result.errors > 0) throw new Error(`sms offer backfill unhealthy: errors=${result.errors} scanned=${result.scanned}`);
      });
    } catch (err) {
      logger.error(`[sms-offer-ledger-backfill] tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // BOOT (+90s, then EVERY 6H at :37) — booking-funnel conversion canary:
  // alerts Adam when real /book visitors keep entering the funnel but ZERO
  // bookings confirm across a whole window (the July slot_sig outage ran 8
  // days unnoticed exactly because this signal had no alarm). Read-only on
  // booking_intents.
  const bookingFunnelCanaryTick = async () => {
    try {
      await runExclusive('booking-funnel-canary', () => require('./booking-funnel-canary').runBookingFunnelCanary());
    } catch (err) {
      logger.error(`[booking-funnel-canary] tick failed: ${err.message}`);
    }
  };
  cron.scheduleTimeout(bookingFunnelCanaryTick, 90 * 1000);
  cron.schedule('37 */6 * * *', bookingFunnelCanaryTick, { timezone: 'America/New_York' });

  // BOOT (+120s, then EVERY 6H at :49) — payment-method guard "firsts" watch
  // (#3556 rollout, owner ask 2026-08-28): one ops email the first time the
  // removal guard refuses a detach and the first time each negative Auto Pay
  // lifecycle email goes out. Markers in system_settings make each notice
  // one-time across restarts; the tick retires itself once all three are
  // recorded. Kill switch PM_GUARD_FIRSTS_WATCH=off. runExclusive so a deploy
  // overlap can't double-email the same first.
  const pmGuardFirstsTick = async () => {
    try {
      await runExclusive('pm-guard-firsts-watch', () => require('./payment-method-firsts-watch').runPaymentMethodFirstsWatch());
    } catch (err) {
      logger.error(`[pm-guard-firsts] tick failed: ${err.message}`);
    }
  };
  cron.scheduleTimeout(pmGuardFirstsTick, 120 * 1000);
  cron.schedule('49 */6 * * *', pmGuardFirstsTick, { timezone: 'America/New_York' });

  // EVERY MINUTE — Gmail-style scheduled emails. A minute keeps "9:00 AM" at
  // 9:00-9:01. No cron lease: the row claim (FOR UPDATE SKIP LOCKED) makes
  // each email go out at most once across the fleet, and a lease could wait
  // or skip and send late. runScheduledSweep records job_health so that a
  // concurrent empty sweep never hides a failed one.
  cron.schedule('* * * * *', async () => {
    try {
      await require('./email/scheduled-email-sender').runScheduledSweep();
    } catch (err) {
      logger.error(`[scheduled-email] sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // EVERY 15 MIN, 9:00-11:45 AM ET — the referrer's one thank-you email for a
  // referral credit, at the next 9:00 AM after it posts (owner 2026-10-29: email
  // only, no reward text). Later ticks catch a missed 9:00 tick; a missed
  // morning sends the next morning. The email's idempotency key makes each one
  // go once across ticks and replicas.
  cron.schedule('*/15 9-11 * * *', async () => {
    try {
      await runExclusive('referral-reward-email', () => require('./referral-engine').sendDueReferralRewardEmails());
    } catch (err) {
      logger.error(`[referral-reward-email] failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // EVERY 5 MIN — mark deploy-killed SEO pipeline/site-audit runs as failed.
  cron.schedule('*/5 * * * *', async () => {
    try {
      const { reapStaleSeoRuns } = require('./seo/seo-pipeline-runs');
      const result = await reapStaleSeoRuns();
      if (result.reaped > 0) {
        logger.warn(`[seo-pipeline] reaped ${result.reaped} stale running run(s) older than ${result.staleMinutes} minutes`);
      }
    } catch (err) {
      logger.error(`[seo-pipeline] stale-run reaper failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // EVERY 5 MIN — text-thread lead reader: a quiet thread from an unknown
  // number becomes a lead. The durable per-thread claim fences overlapping
  // ticks and instances.
  cron.schedule('*/5 * * * *', async () => {
    try {
      await runExclusive('sms-lead-extraction', async () => {
        await require('./sms-lead-extraction').sweepSmsLeadCandidates();
      });
    } catch (err) {
      logger.error(`[sms-lead-extraction] sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // EVERY 30 MIN — reply outcome signals: records what each customer did
  // after a Waves text reply. Measurement only; the unique reply key makes a repeated tick harmless.
  cron.schedule('13,43 * * * *', async () => {
    try {
      await runExclusive('sms-reply-outcomes', async () => {
        await require('./sms-reply-outcomes').sweepReplyOutcomes();
      });
    } catch (err) {
      logger.error(`[sms-reply-outcomes] sweep failed (code ${err?.code || err?.name || 'unknown'})`);
    }
  }, { timezone: 'America/New_York' });

  // EVERY 3 MIN — Facebook Messenger intake: the page has no webhook, so new
  // messages are read from the Graph API into the unified messages store, one
  // bell per thread with a new customer message. Exclusive, so two instances
  // never poll at once.
  cron.schedule('*/3 * * * *', async () => {
    try {
      await runExclusive('messenger-inbox', async () => {
        await require('./messenger-inbox').pollMessenger();
      });
    } catch (err) {
      logger.error(`[messenger-inbox] poll failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // EVERY 2 MIN — Lock Screen visit cards (GATE_VISIT_LIVE_ACTIVITY, read in the sweep): the repair pass
  // behind the tracker's own pokes. Each live card is checked against its visit (a missed step is sent, a
  // step past its time limit ends the card), a visit that just went live with no card gets one, and the
  // Apple channels of long-ended cards are removed. Gate off = live cards are ended and nothing starts;
  // with no card and the gate off it is two empty reads.
  cron.schedule('*/2 * * * *', async () => {
    try {
      await runExclusive('visit-live-activity', async () => {
        const result = await require('./visit-live-activity').sweep();
        if (result.started || result.updated || result.ended || result.failed || result.channelsRemoved) {
          logger.info(`[visit-live-activity] sweep: cards=${result.cards} started=${result.started} updated=${result.updated} ended=${result.ended} failed=${result.failed} channels_removed=${result.channelsRemoved}`);
        }
      });
    } catch (err) {
      logger.error(`[visit-live-activity] sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // EVERY 5 MIN — reconcile missed Realtime V2 staff callback cards/commitments (call-commitments-watchdog owns the 30-biz-min overdue bell).
  cron.schedule('*/5 * * * *', async () => {
    try {
      if (!require('../config/feature-gates').voiceRealtimeV2Live()) return;
      await runExclusive('voice-v2-callback-overdue', async () => {
        await require('./voice-agent/realtime-v2-callbacks').sweepOverdueVoiceV2Callbacks();
      });
    } catch (err) {
      logger.error(`[voice-v2-callbacks] reconcile sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // EVERY 10 MIN — portal answers whose customer notice never finished (GATE_PORTAL_MESSAGES, read in the
  // sweep): an answer a staff member sent is saved with its notice pending; a process that stopped before the
  // push or email leaves it pending, and this finishes it (5 minutes to 1 day old). Exclusive; gate off = nothing.
  cron.schedule('*/10 * * * *', async () => {
    try {
      await runExclusive('portal-reply-notices', async () => {
        await require('./portal-messages').resumePendingNotices();
      });
    } catch (err) {
      logger.error(`[portal-messages] pending notice sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // EVERY 2 MIN — spoken staff notes and reminders on live-transcribed calls (GATE_CALL_SPOKEN_NOTES, owner
  // 2026-11-16): reads a finished call's staff lines once for "make a note" / "remind me" and rings the admin
  // bell for each reminder that has come due. Bell and call record only; it never contacts a customer.
  // Gate off = the job does nothing at all (no lease, no read). Exclusive, so two instances never run it at once.
  cron.schedule('*/2 * * * *', async () => {
    try {
      if (!require('../config/feature-gates').isEnabled('callSpokenNotes')) return;
      await runExclusive('live-call-spoken-notes', async () => {
        const result = await require('./live-call-spoken-notes').run();
        if (result.checked || result.raised) {
          logger.info(`[live-call-spoken-notes] checked=${result.checked} asked=${result.asked} saved=${result.saved} raised=${result.raised}`);
        }
      });
    } catch (err) {
      logger.error(`[live-call-spoken-notes] run failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // EVERY 5 MIN — retry committed route-quality refreshes, including dates
  // outside the nightly optimizer's six-day band. The durable row claim
  // fences overlapping ticks/deploys; no second cron lease is needed.
  cron.schedule('*/5 * * * *', async () => {
    try {
      const result = await require('./scheduling/quality-after-change').retryScheduleQualityRefreshes();
      if (result.processed > 0) {
        logger.info(`[schedule-quality] retry sweep: processed=${result.processed} succeeded=${result.succeeded} failed=${result.failed}`);
      }
      if (result.status === 'failed' || result.failed > 0) {
        logger.error('[schedule-quality] retry sweep has pending failures');
      }
    } catch (err) {
      logger.error(`[schedule-quality] retry sweep failed (${err.code || 'retry_sweep_error'})`);
    }
  }, { timezone: 'America/New_York' });

  // HOURLY :20 — geocode backstop. Several customer-create paths never call
  // ensureCustomerGeocoded (and the ones that do swallow transient Google
  // failures), leaving latitude/longitude NULL — which silently drops those
  // stops from route optimization. Sweep fills any gap within the hour.
  cron.schedule('20 * * * *', async () => {
    try {
      const { runExclusive } = require('../utils/cron-lock');
      const { sweepUngeocodedCustomers } = require('./geocoder');
      await runExclusive('geocoder-backstop', async () => {
        // Appointment pins are independent of the customer's primary address.
        // Keep recovery in this job, ahead of the unrelated customer backlog.
        // A service-query failure must not suppress the existing customer
        // safety net; both sweeps still share this one exclusive lease.
        try {
          await require('./geocoder-service-locations').sweepUngeocodedServices({ dryRun: false });
        } catch (err) {
          logger.error(`[geocoder] service-location backstop failed (${err.code || 'service_sweep_error'}): ${err.message}`);
        }
        // County-roll pins: runs after the existing sweeps, and a
        // customer sweep failure must not suppress it. It never throws; while GATE_GEOCODE_REVIEW is off it does nothing.
        let customerSweepError = null;
        try {
          await sweepUngeocodedCustomers();
        } catch (err) {
          customerSweepError = err;
        }
        await require('./geocoder-county-fallback').sweepCountyFallback();
        if (customerSweepError) throw customerSweepError;
      });
    } catch (err) {
      logger.error(`[geocoder] backstop sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // DAILY 3:20 AM ET — primary-property backstop. The same customer-create
  // paths never create the lazily-backfilled primary customer_properties
  // row, so a booking for a fresh lead anchored to NULL (prod 2026-09-07:
  // 144 rows missing). Daily is enough (owner 2026-09-07) once #4115
  // lands: from then on the booking anchor backfills a missing primary at
  // booking time and this only has to catch customers nothing read in
  // between. Until #4115 merges this sweep is the only backstop, so #4115
  // merges first. Own job_health name so the watchdog reports it apart
  // from the geocode sweep.
  cron.schedule('20 3 * * *', async () => {
    try {
      const { runExclusive } = require('../utils/cron-lock');
      const { sweepMissingPrimaryProperties } = require('./customer-properties');
      await runExclusive('primary-property-backstop', () => sweepMissingPrimaryProperties());
    } catch (err) {
      logger.error(`[customer-properties] primary backstop sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 2:40AM — Knowledge-index sync (hybrid knowledge search, lane A2):
  // re-reads every corpus connector, upserts changed chunks, embeds pending
  // ones (paid OpenAI embedding calls — pennies; gate-controlled). Gate off
  // → no-op. Missing OPENAI_API_KEY → chunks sync for full-text and stay
  // pending for embedding. runExclusive records job_health.
  // =========================================================================
  // Inspection-credit redemption recovery. The at-booking call is a fast
  // path, not the guarantee: scheduled_services is written from many
  // surfaces and a transient claim/ledger failure there must not lose a
  // promise permanently (Codex #3175 P0). This re-derives redemption from
  // persisted state — any open offer whose customer has since made a live
  // booking — and is idempotent, so a promise already redeemed is a no-op.
  // Hourly, not nightly: the credit should be on the account before the
  // invoice for that booking goes out.
  cron.schedule('12 * * * *', async () => {
    // NOT gated here (Codex #3178 r5 P0): the sweep's reversal half must
    // keep running through a kill-switch period so a credit whose booking
    // was cancelled while dark can't stay spendable. The service gates its
    // own crediting half internally.
    try {
      await runExclusive('inspection-credit-sweep', async () => {
        await require('./inspection-credit').sweepInspectionCreditRedemptions();
      });
    } catch (err) {
      logger.error(`[inspection-credit] hourly sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // Estimate promo-code credit recovery (GATE_ESTIMATE_PROMO_CODE; the
  // service returns at once with the gate off). The credit step that runs
  // right after an accept is a fast path: this hourly pass redeems any code
  // still waiting on an accepted estimate, through the same idempotent step.
  cron.schedule('42 * * * *', async () => {
    try {
      await runExclusive('estimate-promo-code-sweep', async () => {
        await require('./estimate-promo-code').sweepAcceptedPromoCodes();
        // The same recovery for a typed referral code
        // (GATE_ESTIMATE_REFERRAL_CODE): the customer may not have been on a
        // plan yet when the accept ran its step.
        await require('./estimate-referral-code').sweepTypedReferralCodes();
      });
    } catch (err) {
      logger.error(`[estimate-promo-code] hourly sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // Legacy outbound-review activation backstop (PR #3361, Codex r5/r7 P1):
  // drains the whole pre-hold-removal review population — worked rows whose
  // post-commit activation was lost to a process exit, moved rows still
  // carrying 'pending', and untouched pending holds alike (the hold was
  // removed collectively; new bookings land live, so legacy ones activate
  // to parity). Not gated: it is a correctness backstop for a removed lane,
  // the query is tiny, and the legacy population only shrinks (runs become
  // free no-ops once it drains).
  cron.schedule('18 * * * *', async () => {
    try {
      await runExclusive('legacy-outbound-activation-sweep', async () => {
        await require('./outbound-review-confirm').sweepStrandedLegacyOutboundActivations();
      });
    } catch (err) {
      logger.error(`[legacy-activation-sweep] hourly sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // Annual-prepay re-stamp backstop: a paid, active term whose activation
  // stamp pass threw (the Stripe webhook only logs) keeps canonical visits
  // unstamped, and a visit that completes in that state bills normally on
  // top of the prepay. The daily renewal-reminder run also does this before
  // its pending-window reconcile; hourly keeps the window to under an hour.
  // Idempotent: a fully stamped (or price-held) term is never refreshed.
  cron.schedule('42 * * * *', async () => {
    try {
      await runExclusive('annual-prepay-restamp-sweep', async () => {
        const summary = await require('./annual-prepay-renewals').restampUnstampedActiveTerms();
        // A failed candidate query is logged and returned in the summary;
        // throwing inside the lock makes this job's job_health row record it.
        require('./workflows/renewal-reminder').throwIfRestampFailed(summary);
      });
    } catch (err) {
      logger.error(`[annual-prepay-restamp] hourly sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // Voice-filed re-service tickets whose owner page never went out (process
  // exit between the ticket commit and the alert). The page is the owner-ruled
  // escape hatch from the ticket queue's documented black hole, so a missing
  // receipt is swept rather than waiting on a second call that may never come.
  // Bounded and self-terminating: rows stamp owner_alerted_at on success.
  cron.schedule('24 * * * *', async () => {
    try {
      await runExclusive('voice-reservice-alert-sweep', async () => {
        await require('./voice-agent/relay-reservice').sweepUnalertedVoiceReservices();
        // Same cadence, same rationale: a hot-lead page whose process died
        // between the claim and the send has no live-call retry left.
        await require('./voice-agent/relay-alert').sweepAbandonedHotAlerts();
        // And a lifecycle customer's stated contact instruction whose ONLY
        // artifact (the admin feed row) failed to persist on the live call.
        await require('./lead-from-extraction').sweepUnsurfacedContactInstructions();
      });
    } catch (err) {
      logger.error(`[voice-reservice-alert-sweep] hourly sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // Bounced call emails: a later call looks again (GATE_CALL_BOUNCE_SELF_FIX,
  // dark; owner 2026-11-17). A customer whose email bounced with no fix found
  // gets one more rescue look after each later processed call that talks
  // about email (services/email-bounce-rescue.js relookAfterNewCalls; the
  // sweep re-reads the gate strictly). Twice an hour, so a correction said on
  // a call is read within the hour even when one tick drops. Off = no lock,
  // no query.
  cron.schedule('17,47 * * * *', async () => {
    if (!gateEnvValue('GATE_CALL_BOUNCE_SELF_FIX')) return;
    try {
      await runExclusive('bounce-fix-relook', async () => {
        const summary = await require('./email-bounce-rescue').relookAfterNewCalls();
        if (summary.examined) logger.info(`[bounce-fix-relook] ${JSON.stringify(summary)}`);
      });
    } catch (err) {
      logger.error(`[bounce-fix-relook] sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // Plaid bank feed → Bank Import staging (GATE_PLAID_SYNC + GATE_BANK_IMPORT,
  // read at call time). Staging only — nothing reaches the P&L until an
  // exact match or the operator links it. Items waiting on a re-login skip.
  cron.schedule('33 * * * *', async () => {
    if (!gateEnvValue('GATE_BANK_IMPORT') || !gateEnvValue('GATE_PLAID_SYNC')) return;
    try {
      await runExclusive('plaid-bank-sync', async () => {
        const out = await require('./plaid-sync').syncAllItems();
        const failed = (out.results || []).filter(r => r.error);
        if (failed.length) logger.warn(`[plaid-sync] hourly sync: ${failed.length}/${out.items} connection(s) failed`);
        // Zelle credits the sync just staged → their invoices
        // (GATE_ZELLE_BANK_RECONCILE, read inside). Its own failure never
        // fails the sync job.
        await require('./zelle-notice-reconciler').reconcileZelleBankFeed()
          .catch((err) => logger.error(`[zelle-notice] hourly bank-feed pass failed: ${err.message}`));
        // Owner-only large (>=$250) and 24h duplicate business card spend alerts
        // (owner ruling 2026-12-01, "build all"). Isolated: never fails Plaid sync.
        await require('./card-spend-alerts').runCardSpendSpikeAlerts()
          .catch((err) => logger.error(`[card-spend-alerts] hourly spike pass failed: ${err.message}`));
      });
    } catch (err) {
      logger.error(`[plaid-sync] hourly sync failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // DAILY 2:40AM — Knowledge index refresh.
  // Corpus text/FTS sync + retired-source purge ALWAYS run ($0 Postgres work)
  // so direct corpora (products, protocols, pricing, COGS, company facts) stay
  // fresh even when GATE_HYBRID_KNOWLEDGE is off; paid resolution distillation
  // and OpenAI vector embeddings stay strictly behind GATE_HYBRID_KNOWLEDGE.
  cron.schedule('40 2 * * *', async () => {
    const hybridOn = isEnabled('hybridKnowledge');
    try {
      await runExclusive('knowledge-index-sync', async () => {
        if (hybridOn) {
          // Map fresh call/visit resolutions first so the same night's corpus
          // sync chunks + embeds them. Isolated: a resolution-sweep failure
          // must not cost the curated corpora their nightly sync/embeds.
          try {
            await require('./knowledge-index/resolution-sync').syncResolutionArtifacts();
          } catch (err) {
            logger.error(`[knowledge-index] resolution sweep failed (corpus sync continues): ${err.message}`);
          }
        }
        await require('./knowledge-index/ingest').syncKnowledgeIndex({ skipEmbeds: !hybridOn });
      });
    } catch (err) {
      logger.error(`[knowledge-index] nightly sync failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 2:50AM — Link Library sitemap sync: keep the SMS composer's
  // website links in step with www.wavespestcontrol.com (new pages appear,
  // removed pages drop). Manual rows are untouched; Settings ▸ Link Library
  // "Sync now" runs the same sync on demand.
  // =========================================================================
  cron.schedule('50 2 * * *', async () => {
    if (!isEnabled('linkLibrarySync')) return;
    try {
      await runExclusive('link-library-sitemap-sync', () =>
        require('./link-library').syncSitemapLinks());
    } catch (err) {
      logger.error(`[link-library] nightly sitemap sync failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 3:05AM — Customer home line stamp (GATE_HOME_LINE, read inside)
  // =========================================================================
  cron.schedule('5 3 * * *', async () => {
    try {
      await runExclusive('home-line-sweep', () => require('./home-line').stampHomeLines());
    } catch (err) {
      logger.error(`[home-line] daily sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 3:25AM — Technician days off (owner 2026-11-24): writes the technician_absences
  // rows for each active, field-dispatchable technician's day off in the next 120 days
  // (services/tech-birthday-absences.js). Direct writes, nothing parked or sent, never re-creates a
  // cleared row (it starts a new episode only after its own system clears), and clears its own future rows (source tech_days_off) a corrected dob or a leaver no longer gives. Each new or cleared row is announced like a tech-out mark (slot cache, board roster). Pay is
  // recorded by the office (an ops bell outside the portal prompts it): nothing here writes pay.
  // =========================================================================
  cron.schedule('25 3 * * *', async () => {
    try {
      await runExclusive('tech-days-off', async () => {
        const result = await require('./tech-birthday-absences').syncTechDaysOff();
        // A pass that failed for any day must not be recorded as a success: throw after the whole pass ran.
        if (result && result.failed > 0) throw new Error(`${result.failed} day(s) could not be written`);
        return result;
      });
    } catch (err) {
      logger.error(`[tech-days-off] daily sync failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 3:15AM — Data Hygiene deterministic normalization scan
  // =========================================================================
  cron.schedule('15 3 * * *', async () => {
    if (!isEnabled('dataHygieneScanner')) return;
    logger.info('Running: Data Hygiene normalization scan');
    try {
      const result = await require('./data-hygiene').runScan({
        mode: 'cron',
        phases: ['normalization'],
      });
      logger.info(`[data-hygiene] scheduled normalization scan finished with status=${result.status}, run_id=${result.run_id}`);
    } catch (err) {
      logger.error(`Data Hygiene normalization scan failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 3:28AM — Account Integrity Phase 3 scan (GATE_INTEGRITY_PROPOSAL_BUTTONS,
  // dark by default, $0/mo, zero immediate customer messages)
  // =========================================================================
  cron.schedule('28 3 * * *', async () => {
    if (!isEnabled('dataHygieneScanner')) return;
    const integrity = require('./data-hygiene/integrity-phase3');
    if (!integrity.live()) return;
    try {
      const result = await runExclusive('integrity-phase3-scan', () => require('./data-hygiene').runScan({
        mode: 'cron',
        phases: ['integrity_phase3'],
      }));
      if (result && !result.lock_busy) {
        logger.info(`[integrity-phase3] scheduled scan finished with status=${result.status}, run_id=${result.run_id}`);
      }
    } catch (err) {
      logger.error(`Integrity Phase 3 scan failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 3:35AM — Data Hygiene auto-apply (green normalization proposals
  // only; exceptions stay pending for review). Runs after the 3:15 scan so
  // fresh proposals apply same-night. Gate is opt-in in EVERY environment
  // (auto-writer pattern); kill = unset GATE_DATA_HYGIENE_AUTO_APPLY.
  // =========================================================================
  cron.schedule('35 3 * * *', async () => {
    if (!isEnabled('dataHygieneAutoApply')) return;
    logger.info('Running: Data Hygiene auto-apply sweep');
    try {
      await runExclusive('data-hygiene-auto-apply', () =>
        require('./data-hygiene/auto-apply').runAutoApplySweep());
    } catch (err) {
      logger.error(`Data Hygiene auto-apply sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 3:40AM — Vision delta scoring sweep (before/after photo pairs on
  // treatment_outcomes → VISION-tier visual-change verdict). Bounded (25/run),
  // idempotent (vision_scored_at is terminal), and entirely inert unless
  // GATE_VISION_DELTA is set (canonical gateEnvValue parse; registered as
  // visionDelta in config/feature-gates.js) — the gate check lives inside the service
  // (single source of truth), so this leg is a no-op beyond the gated early
  // return. runExclusive: read-then-act — a deploy overlap must not
  // double-score (and double-bill) the same photo pairs.
  // =========================================================================
  cron.schedule('40 3 * * *', async () => {
    try {
      const res = await runExclusive('vision-delta-sweep', () =>
        require('./vision-delta').sweepUnscoredOutcomes());
      if (res && !res.skipped) {
        logger.info(`Vision delta sweep: ${res.scored}/${res.candidates} scored`);
      }
    } catch (err) {
      logger.error(`Vision delta sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // NIGHTLY 3:55AM ET — Property-enrichment backfill: up to
  // PROPERTY_BACKFILL_BATCH (default 20) existing NULL customer_properties
  // rows of real customers get the full property lookup + COALESCE
  // fill-only patch (lat/lng/property_type), upcoming-visit rows first.
  // Inert unless GATE_PROPERTY_ENRICH_BACKFILL is set (checked inside the
  // sweep — single source of truth; independent of the per-call
  // GATE_CALL_PROPERTY_LOOKUP lane). Real nightly LLM spend — the batch
  // cap is the budget. runExclusive: a deploy overlap must not double-buy
  // the same batch. Re-run when a deploy kills it mid-run: the retry gets
  // only the part of the batch the killed run left, and the attempt cooldown
  // shields rows the killed run already tried.
  // =========================================================================
  const runPropertyEnrichBackfill = async ({ afterKill = false } = {}) => {
    try {
      const res = await runExclusive('property-enrich-backfill', () => {
        const lookup = require('./call-property-lookup');
        return afterKill ? lookup.sweepUnenrichedPropertiesAfterKill() : lookup.sweepUnenrichedProperties();
      });
      if (res && !res.skipped) {
        logger.info(`Property-enrich ${res.mode === 'call_time_recovery' ? 'call-time recovery' : 'backfill'}: ${res.enriched}/${res.processed} enriched (${res.cooledDown} cooled, ${res.parked} parked, ${res.failed} failed)`);
      }
    } catch (err) {
      logger.error(`Property-enrich backfill failed: ${err.message}`);
    }
  };
  cron.schedule('55 3 * * *', () => runPropertyEnrichBackfill(), { timezone: 'America/New_York' });
  registerDeployKillRetry('property-enrich-backfill', () => runPropertyEnrichBackfill({ afterKill: true }));

  // =========================================================================
  // WEEKLY MON 7:41AM ET — Manatee permit sync (public ACA CSV reports →
  // pool_permit_records + construction_permit_records). Pool report =
  // closed-permit backstop for the pool-facts lookup (the live GIS layer
  // drops permits when they close and the assessment roll lags a finished
  // pool by up to a year); construction reports = under-construction /
  // new-build evidence (stale-imagery signal). Inert unless
  // GATE_PERMIT_SYNC is set (checked inside syncPermits — single source of
  // truth); first enabled run on empty tables backfills, then
  // trailing-window refreshes. runExclusive: a deploy overlap must not run
  // two ACA report sessions at once. Re-run when a deploy kills it mid-run
  // (2026-10-05: killed at 4:14 AM, so the week had no permit data): both
  // steps upsert by permit number and the detail step skips permits it
  // already read, so a second run on the same morning is harmless.
  // 7:41 AM, not the first slot of 4:05 AM: the county report server does
  // not answer in that hour (form requests hung on every 4:05 run from
  // 2026-08-17; on 2026-10-12 both reports came back as a web page). The
  // same requests from this service at 7:16 AM (2026-09-28) took 172 s
  // with no retry. The detail step is one request every 2 s or more.
  // Minute 41 (codex #6286 r1+r2): no job starts on it, and it is clear of
  // the :25 urgent combined-booking check and of the :30 / :33 / :37 / :40
  // groups. The report step is the only heavy database work (one upsert
  // transaction, about 3 minutes after the start) and it ends before the
  // :48 and :52 groups. The detail step then holds only the lease's one
  // connection, under the cron-lock holder cap, as it did from 4:08 AM.
  // =========================================================================
  const runPermitSyncTick = async ({ afterKill = false } = {}) => {
    // ONE lease for the whole sequence (codex #5673 P1): with separate
    // leases a deploy overlap could run the detail step on one replica while
    // another still runs the report sync (stale candidates, concurrent ACA
    // scraping) and then skip it there. The steps live in permit-sync-run.js:
    // each keeps its own try so a failure in one never skips the other, and
    // a retry after a deploy kill skips a report step already done and runs
    // a short detail slice (2026-10-26: deploys killed all 4 full retries).
    await runExclusive('permit-sync', () => require('./property-lookup/permit-sync-run').runPermitSyncSteps({ afterKill }))
      .catch((err) => logger.error(`Permit sync lease failed: ${err.message}`));
  };
  cron.schedule('41 7 * * 1', () => runPermitSyncTick(), { timezone: 'America/New_York' });
  registerDeployKillRetry('permit-sync', () => runPermitSyncTick({ afterKill: true }));
  // Catch-up: when this week's report step has not committed (2026-11-09:
  // the county refused both downloads with HTTP 403 and the tables stayed a
  // week old), run the report step again. Freshness is read before the
  // lease, so a normal week takes no lock and writes no job_health row.
  // Report step only (about 3 minutes); a deploy kill goes through the retry
  // registered above.
  // Four slots a day, not one (2026-11-10: the first catch-up started at
  // 7:41:00 and a deploy stopped the server at 7:41:30; the retry at 7:48:03
  // was stopped at 7:48:11; the third request, at 7:59, got HTTP 403, and
  // nothing asked again that day). The slots are hours apart, so one bad
  // slot costs hours, not a day, and no slot asks the county again within
  // minutes of another:
  //   - 7:41 AM on the six days that are not Monday (Monday 7:41 is the full
  //     run above);
  //   - 9:11 AM, 1:41 PM and 5:41 PM every day, Monday included, so a failed
  //     Monday run is repaired the same day. On a Monday the 9:11 slot comes
  //     after the detail step's 60-minute budget; a run that still holds the
  //     lease makes the slot a no-op.
  // 9:11, not 9:41: merges into this repo are held from 8:40 to 9:40 AM ET
  // for the 9 AM content batch, so a deploy rarely lands between 9:00 and
  // 9:45. The database work stays one upsert transaction about 3 minutes
  // after the start, and it ends before the :18 and :48 groups.
  const runPermitReportCatchUpTick = async () => {
    try {
      const permitRun = require('./property-lookup/permit-sync-run');
      if (!(await permitRun.reportCatchUpDue())) return;
      await runExclusive('permit-sync', () => permitRun.runPermitReportCatchUp());
    } catch (err) {
      logger.error(`Permit sync catch-up lease failed: ${err.message}`);
    }
  };
  for (const slot of ['41 7 * * 0,2-6', '11 9 * * *', '41 13,17 * * *']) {
    cron.schedule(slot, () => runPermitReportCatchUpTick(), { timezone: 'America/New_York' });
  }

  // =========================================================================
  // 9:31 PM ET daily + 12:31 PM ET weekdays — New-home mail list, shadow only
  // (services/mail/new-home-list.js): reads the Manatee Clerk's public deed
  // list, keeps builder-to-person home sales, matches each to a parcel and a
  // new-home permit and stores one mail_prospects row per home. Nothing is
  // sent and nothing reads the table yet. The Clerk fills in names and legal
  // descriptions over about two days, so the night run re-reads six days and
  // the noon run (a short two-day read) picks up the same morning's fills.
  // ONE lease for both ticks and the deploy-kill retry: two runs must never
  // ask the Clerk site or the parcel map at once. A second run is harmless
  // (settled deeds are never asked again). A retry after a deploy kill runs
  // the full night read: the killed run can be the last one that reads its
  // oldest day, and a short read would leave that day's deeds unjudged.
  // A run that throws (a day or the parcel map did not answer, a deed
  // failed, a deed left its last read unjudged) is logged here and recorded
  // as a failed run by the lease.
  // Minute 31 at hours 12 and 21: no other job names it (checked against
  // every cron.schedule in this repo; the nearest are the :30 and :33 / :37
  // groups, and the hourly :20 jobs stay clear). Only the every-minute and
  // every-N-minute pollers share it. The run takes 1 to 3 minutes: one page
  // per day 4 s apart and a map query every 0.6 s, capped at 120.
  // =========================================================================
  const runMailNewHomeListTick = async (mode) => {
    await runExclusive('mail-new-home-list', () => require('./mail/new-home-list').runNewHomeList({ mode }))
      .catch((err) => logger.error(`Mail new-home list failed: ${err.message}`));
  };
  cron.schedule('31 21 * * *', () => runMailNewHomeListTick('night'), { timezone: 'America/New_York' });
  cron.schedule('31 12 * * 1-5', () => runMailNewHomeListTick('noon'), { timezone: 'America/New_York' });
  // Mode retry: the wider noon window, so a cut-short noon or night run is read in full.
  registerDeployKillRetry('mail-new-home-list', () => runMailNewHomeListTick('retry'));

  // =========================================================================
  // 9:51 PM ET daily + 12:51 PM ET weekdays — New-home mail list: each card
  // home's facts and the price of its quarterly pest plan, shadow only
  // (services/mail/home-price.js). For each home of the list that gets a
  // card: the county parcel map, the county permit page when the map lacks
  // the size or the stories, then a dry run of the estimate save. It fills
  // the price columns of mail_prospects. Nothing is sent, nothing reads the
  // price yet, and no paid or AI service is called.
  // Twenty minutes after each list tick above (a list run takes 1 to 3
  // minutes), so a day's new homes are priced the same day.
  // ONE lease for both ticks and the deploy-kill retry: two runs must never
  // ask the parcel map or the county permit site at once. A second run is
  // harmless: a settled home is never read again, and the store refuses a
  // write from a run that read an older version of the row.
  // Around it, the permit sync's lease (no health row of its own): the
  // weekly permit sync is the other reader of the county permit site and
  // the other writer of a permit's page result. With both leases the two
  // never run at once, so neither can store a page result over the other's
  // newer one. The permit sync's lease is the OUTER one, so when the permit
  // sync holds it, the mail-home-price lease is never taken: its health row
  // and a deploy-kill retry mark stay as they were (an inner skip would read
  // as a good run). The tick logs one line and the next tick prices the
  // homes. A permit sync tick that comes while this run holds the lease
  // skips, as it would for its own run. By schedule they
  // do not meet: the permit sync's detail step runs Mondays from 7:41 AM for
  // at most 60 minutes and its catch-up slots (7:41 AM, 9:11 AM, 1:41 PM,
  // 5:41 PM) take about 3 minutes; this run has a 20 minute budget.
  // A run that throws (the parcel map, the permit page or the price engine
  // was away or turned off, a row could not be read or saved) is logged here
  // and recorded as a failed run by the lease.
  // Minute 51 at hours 12 and 21: no other job names it (checked against
  // every cron.schedule in this repo; the only named :51 jobs run at 11 PM).
  // Only the every-minute and every-N-minute pollers share it.
  // =========================================================================
  // A tick whose price body never started, for any reason but a held lease
  // (no pool connection, no lock slot in time, a lost session, a lock query
  // that threw), is a missed tick: the outer lease keeps no health row, so
  // the tick records it on mail-home-price itself. Once the body starts, the
  // inner lease records the run. Not on a deploy-kill retry: that row's
  // dead-run mark must stay so the retry can run again.
  const runMailHomePriceTick = async ({ retry = false } = {}) => {
    const tickStartedAt = Date.now();
    let bodyStarted = false;
    const priceRun = () => {
      bodyStarted = true;
      return require('./mail/home-price').runHomePrices();
    };
    let missed = null;
    try {
      const out = await runExclusive('permit-sync', () => runExclusive('mail-home-price', priceRun), { recordHealth: false });
      if (out && out.skipped === true && out.reason === 'lease_held') {
        logger.info('Mail home prices: not run, the permit sync or another instance holds a lease');
      } else if (out && out.skipped === true) {
        missed = `tick skipped: ${out.reason || 'no_connection'}`;
      }
    } catch (err) {
      if (!bodyStarted) missed = `tick skipped: ${err.message}`;
      else logger.error(`Mail home prices failed: ${err.message}`);
    }
    if (missed && !bodyStarted) {
      logger.error(`Mail home prices failed: ${missed}`);
      if (!retry) await recordMissedTick('mail-home-price', tickStartedAt, missed).catch(() => {});
    }
  };
  cron.schedule('51 21 * * *', () => runMailHomePriceTick(), { timezone: 'America/New_York' });
  cron.schedule('51 12 * * 1-5', () => runMailHomePriceTick(), { timezone: 'America/New_York' });
  registerDeployKillRetry('mail-home-price', () => runMailHomePriceTick({ retry: true }));

  // =========================================================================
  // MONDAY 10:36 AM ET — Weekly restaurant prospect list (owner 2026-11-19):
  // new food licenses, ownership changes and violation-35 inspections in
  // Manatee / Sarasota / Charlotte, less Punta Gorda (not served), from
  // Florida's public restaurant files. Fills restaurant_prospects only:
  // sends nothing, calls no AI, no gate. Kill = env
  // DBPR_PROSPECT_SYNC_DISABLED. Minute 36, not :25: the hourly :25 check
  // runs then. It is clear of the Monday 6:40-7:15 and the 8:40-9:40 deploy
  // windows. Every write upserts by (kind, source_key), so a re-run after a
  // deploy kill is harmless.
  // =========================================================================
  const runRestaurantProspectSyncTick = async () => {
    const prospects = require('./prospects/dbpr-restaurants');
    // The kill switch returns before the lease: a run that did nothing must not read as a success in job_health.
    if (prospects.syncDisabled()) return;
    await runExclusive('restaurant-prospect-sync', async () => {
      const result = await prospects.syncRestaurantProspects();
      // A failed file or a database failure must read as a FAILED run in job_health: rethrow (a count only) so
      // runExclusive records it.
      if (result.failures > 0) throw new Error(`restaurant prospect sync: ${result.failures} failure(s)`);
    }).catch((err) => logger.error(`Restaurant prospect sync failed: ${err.message}`));
  };
  cron.schedule('36 10 * * 1', () => runRestaurantProspectSyncTick(), { timezone: 'America/New_York' });
  // The files hold one fiscal year and start over on July 1 (no CSV of the year before), so the last week of June
  // runs daily: at most the last day of June goes unread. A Monday in that week runs once (one lease).
  cron.schedule('36 10 24-30 6 *', () => runRestaurantProspectSyncTick(), { timezone: 'America/New_York' });
  registerDeployKillRetry('restaurant-prospect-sync', () => runRestaurantProspectSyncTick());

  // =========================================================================
  // DAILY 3:45AM — Inventory unit alias auto-fix (pure spelling/plural
  // renames from the unit-review queue only: "Gallons" -> gal at factor 1;
  // missing-unit and ambiguous-oz rows stay parked for review). Gate is
  // opt-in in EVERY environment (auto-writer pattern); kill = unset
  // GATE_INVENTORY_UNIT_AUTOFIX. Every fix leaves a movement audit row.
  // =========================================================================
  cron.schedule('45 3 * * *', async () => {
    if (!isEnabled('inventoryUnitAutofix')) return;
    logger.info('Running: Inventory unit alias auto-fix sweep');
    try {
      await runExclusive('inventory-unit-autofix', () =>
        require('./inventory-unit-review').runInventoryUnitAutofixSweep());
    } catch (err) {
      logger.error(`Inventory unit autofix sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 6:10AM ET — Supplies auto-reorder sweep. Low-stock auto-reorder
  // products → one open restock request each + one deduped bell, then the
  // order dispatcher places the ones whose vendor has an adapter. Gate GATE_AUTO_REORDER is checked
  // INSIDE the sweep at call time; kill = unset. runExclusive: a deploy
  // overlap must not raise the same request twice.
  // =========================================================================
  cron.schedule('10 6 * * *', async () => {
    // Order dispatch (PR 2): places the requests the sweep just raised, for
    // vendors with an adapter, under the env spend caps. Invoked on EVERY
    // tick, gates or not: GATE_AUTO_ORDER + per-vendor gates are re-read
    // inside and govern NEW orders only (kill = unset), while the run always
    // reconciles first — a 'placing' claim the dispatcher died on, or a park
    // whose bell never landed, is a possibly-submitted order that a flipped
    // switch must not hide. Own job_health row (nested runExclusive): a
    // failed order goes red on ITS row, not the sweep's.
    // Sweep → dispatch as ONE cross-replica sequence under the sweep's lease
    // (Codex r3 P2 / r4 P2): the dispatcher's lease is only ever taken NESTED
    // here — gate on or off — so no replica can hold it outside the sequence
    // and a request raised by one pod is never left for another pod's
    // already-running dispatcher to miss. A sweep failure is retained, the
    // dispatcher still runs (reconciliation), then the failure is rethrown so
    // the sweep's job_health goes red (Codex r4 P1). The dispatcher's own
    // failures go red on ITS row, inside runVendorOrderDispatch.
    try {
      await runExclusive('supplies-auto-reorder', async () => {
        let sweepError = null;
        if (gateEnvValue('GATE_AUTO_REORDER')) {
          logger.info('Running: Supplies auto-reorder sweep');
          try {
            const { runSuppliesAutoReorderSweep, sweepFailureError } = require('./procurement/auto-reorder');
            // A contained per-product failure still fails the RUN (job_health
            // red) — the sweep returns normally so the other products get
            // their requests, then the failure is surfaced here (pre-push P1).
            const failure = sweepFailureError(await runSuppliesAutoReorderSweep());
            if (failure) throw failure;
          } catch (err) {
            sweepError = err;
            logger.error(`Supplies auto-reorder sweep failed: ${err.message}`);
          }
        }
        try {
          const dispatched = await runExclusive('vendor-order-dispatch', () =>
            require('./procurement/order-dispatch').runVendorOrderDispatch());
          // Nested under the sequence lease this cannot be held elsewhere; a
          // skip is an error to surface, not a silent day's delay.
          if (dispatched?.skipped === true) throw new Error(`vendor order dispatch skipped (${dispatched.reason || 'lease held'})`);
        } catch (err) {
          logger.error(`Vendor order dispatch failed: ${err.message}`);
          if (!sweepError) sweepError = err;
        }
        if (sweepError) throw sweepError;
      });
    } catch (err) {
      logger.error(`Supplies auto-reorder sequence failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // MONDAY-SATURDAY 7:00AM ET — Weekly buy list (owner 2026-11-27: "once a week
  // look at upcoming appts, and buy for the entire week, based on current
  // inventory"). Monday: one admin alert per technician with what to buy for the
  // Monday-Saturday week from that technician's supply store, and an end to last
  // week's alerts. Tuesday-Saturday: the same run counted from today; it rings
  // again only when a list grows, and closes an alert with nothing left to buy.
  // Admin notifications only (no gate, no order, no customer message). A failure
  // throws so job_health goes red. A deploy kill retries: a second run the same
  // day dedupes onto the standing alerts.
  // =========================================================================
  const runWeeklyBuyListTick = () => runExclusive('weekly-buy-list', async () => {
    const result = await require('./procurement/weekly-buy-alert').runWeeklyBuyList();
    logger.info(`[weekly-buy-list] ${JSON.stringify(result)}`);
  }).catch((err) => logger.error(`Weekly buy list failed: ${err.message}`));
  cron.schedule('0 7 * * 1-6', runWeeklyBuyListTick, { timezone: 'America/New_York' });
  registerDeployKillRetry('weekly-buy-list', runWeeklyBuyListTick);

  // =========================================================================
  // MONTHLY, 1st at 9:00AM ET — SiteOne savings-programs check (owner
  // 2026-10-26). Signs in with the order bot's stored SiteOne login (read-only),
  // reads the Early Order Programs, promotions and Partners points, compares
  // them with last month's snapshot and rings ONE admin notification when
  // something is new or ending. Gate GATE_SITEONE_PROGRAMS_CHECK is checked
  // INSIDE the check at call time; kill = unset. A failure throws so the
  // job_health row goes red (and the check rings its own failure bell).
  // =========================================================================
  cron.schedule('0 9 1 * *', async () => {
    try {
      await runExclusive('siteone-programs-check', async () => {
        const { runSiteOneProgramsCheck } = require('./procurement/siteone-programs-check');
        const result = await runSiteOneProgramsCheck();
        if (result?.skipped) return;
        logger.info(`Running: SiteOne programs check (${result?.programs ?? 0} programs, ${result?.added ?? 0} new)`);
      });
    } catch (err) {
      logger.error(`SiteOne programs check failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // Point-in-time MRR snapshot — keeps the MRR Trend honest: past months read
  // their real recorded MRR instead of being recomputed at today's prices.
  //  - DAILY 6:05AM ET: refresh the CURRENT month's row (in-progress month stays
  //    live; it freezes once the month rolls over and is no longer the current).
  //  - 11:50PM ET on the month's LAST day: capture the month at (near) its end so
  //    it freezes at a true month-end value rather than the 6:05am-on-the-final-
  //    day value. recordMrrSnapshot() always records the CURRENT month, so a
  //    closed month is never overwritten with next-month customer state.
  // =========================================================================
  cron.schedule('5 6 * * *', async () => {
    try {
      // runExclusive: a deploy overlap must not double-write the same month.
      await runExclusive('mrr-monthly-snapshot', async () => {
        const { recordMrrSnapshot } = require('./mrr-snapshot');
        await recordMrrSnapshot();
      });
    } catch (err) {
      logger.error(`[mrr-snapshot] cron failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // DAILY 6:25AM ET — LLM dispatch exception digest: aggregates yesterday's
  // llm_dispatch_log rows and emails the company inbox ONLY when a policy
  // degraded (all-providers-failed, fallback-rate spike, or gone silent);
  // green days send nothing. Dark until GATE_LLM_DISPATCH_METRICS=true
  // (stats + email no-op while off; the retention prune still runs so
  // accumulated rows age out after a gate-off). runExclusive so a deploy
  // overlap doesn't double-email the same day.
  // Shared by the 6:25 tick and the 12:28 catch-up tick below. Both call the same entry
  // point, which digests every ET day since its bookmark (up to 7), so a lost 6:25 tick
  // is made up by 12:28 the same day (or by the next 6:25 at the latest) and a tick
  // after a finished one finds nothing to do. The catch-up tick takes the lock only when
  // the bookmark shows a day still owed.
  const runLlmDispatchDigestTick = async ({ catchUp = false } = {}) => {
    try {
      const metrics = require('./llm-dispatch-metrics');
      if (catchUp && !(await metrics.digestCatchUpNeeded())) return;
      const res = await runExclusive('llm-dispatch-digest', () => metrics.runLlmDispatchDigestWithCatchUp());
      // runExclusive returns { skipped, reason } WITHOUT calling the job when
      // it cannot acquire a DB connection — so on a full database outage the
      // digest never runs and its own DB-failure alert never fires. Alert from
      // here instead, over SMTP, touching no database. 'lease_held' is a
      // normal overlap and is not an outage.
      if (res && res.skipped && res.reason === 'no_connection') {
        await metrics.alertRecorderUnreachable(res.reason);
      }
    } catch (err) {
      logger.error(`[llm-dispatch-metrics] cron failed: ${err.message}`);
      // runExclusive can also THROW before invoking the job — e.g. the pool
      // hands out a connection but the pg_try_advisory_lock query dies as the
      // DB goes down (codex #3123 r8, accepted residual then, fixed here).
      // Alert unless the digest already emailed for this failure
      // (err.alerted); alertRecorderUnreachable's independent-connection
      // probe stands down on transient blips, so this cannot false-alarm a
      // healthy database.
      if (!err.alerted) {
        try {
          const { alertRecorderUnreachable } = require('./llm-dispatch-metrics');
          await alertRecorderUnreachable(`digest tick threw: ${err.message}`);
        } catch (alertErr) {
          logger.error(`[llm-dispatch-metrics] unreachable-alert itself failed: ${alertErr.message}`);
        }
      }
    }
  };
  cron.schedule('25 6 * * *', () => runLlmDispatchDigestTick(), { timezone: 'America/New_York' });
  // DAILY 12:28PM ET — catch-up for the 6:25 digest above.
  cron.schedule('28 12 * * *', () => runLlmDispatchDigestTick({ catchUp: true }), { timezone: 'America/New_York' });

  // HOURLY at :50 — LLM dispatch recorder heartbeat. Writes one row through
  // the same insert path real recording uses, so the digest can tell a
  // genuinely quiet day (heartbeats present, no dispatches) from a day the
  // recorder was dead (no heartbeats at all). A probe at digest time cannot:
  // a write path broken all day but recovered overnight would pass it while
  // the whole lost day reported clean. No runExclusive — a duplicate
  // heartbeat on deploy overlap is harmless, and skipping one is not; the
  // digest counts DISTINCT HOURS, so replica duplicates cannot inflate
  // coverage. No-ops while GATE_LLM_DISPATCH_METRICS is unset.
  cron.schedule('50 * * * *', async () => {
    try {
      await require('./llm-dispatch-metrics').recordHeartbeat();
    } catch (err) {
      logger.error(`[llm-dispatch-metrics] heartbeat failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // Month-end capture: fire on days 28–31 at 11:50pm ET, but only on the ACTUAL
  // final day (tomorrow ET is the 1st). Records the current (ending) month so it
  // freezes near its true end, capturing same-final-day conversions/churn/rate
  // changes the 6:05am run missed.
  cron.schedule('50 23 28-31 * *', async () => {
    const { etDateString, addETDays } = require('./../utils/datetime-et');
    if (!etDateString(addETDays(new Date(), 1)).endsWith('-01')) return;
    try {
      await runExclusive('mrr-monthly-snapshot', async () => {
        const { recordMrrSnapshot } = require('./mrr-snapshot');
        await recordMrrSnapshot();
      });
    } catch (err) {
      logger.error(`[mrr-snapshot] month-end cron failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 11:45PM ET — Core KPI snapshot. Records the day's live month-to-date
  // value of every dashboard Core KPI (one row per metric) into kpi_snapshots so
  // a later PR can draw trend sparklines. Runs near end-of-day ET (offset a few
  // minutes from the 11:50pm mrr month-end run so they don't collide). Reads the
  // same computeCoreKpis() the live tiles use, so the trend and tiles agree.
  // =========================================================================
  cron.schedule('45 23 * * *', async () => {
    try {
      // runExclusive: a deploy overlap must not double-write the same day.
      await runExclusive('kpi-daily-snapshot', async () => {
        const { recordKpiSnapshot } = require('./kpi-snapshot');
        await recordKpiSnapshot();
      });
    } catch (err) {
      logger.error(`[kpi-snapshot] cron failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // DAILY 11:55PM ET — catch-up for the 11:45 snapshot above. A lost 11:45 tick left a
  // gap in the trend chart. This tick writes today's rows only when they are missing
  // (the date is fixed when the tick starts, so a late lock wait never writes
  // tomorrow's date); a day already recorded is left alone, before and under the lock.
  cron.schedule('55 23 * * *', async () => {
    try {
      const { snapshotMissing, recordKpiSnapshotIfMissing } = require('./kpi-snapshot');
      const today = etDateString();
      if (!(await snapshotMissing(today))) return;
      const res = await runExclusive('kpi-daily-snapshot', () => recordKpiSnapshotIfMissing(today));
      if (res && res.metrics) logger.warn(`[kpi-snapshot] catch-up wrote ${today}: the 23:45 tick did not complete`);
    } catch (err) {
      logger.error(`[kpi-snapshot] catch-up failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // MONTHLY, 2ND 5:35 AM ET — monthly financial snapshot (office cost per stop). Writes last month's row and
  // re-writes the month before it (late ledger entries). Days 3-7 at 5:35 are the catch-up for a lost tick on
  // the 2nd: they write only while last month's row is missing, so a finished month is never written twice.
  // Writes one table (monthly_financial_snapshots), sends nothing. runExclusive: a deploy overlap must not
  // double-write.
  // =========================================================================
  cron.schedule('35 5 2-7 * *', async () => {
    try {
      const { etDateString: etToday } = require('./../utils/datetime-et');
      const catchUp = Number(etToday().slice(8, 10)) > 2;
      await runExclusive('monthly-financial-snapshot', async () => {
        const { runMonthlyFinancialSnapshots } = require('./monthly-financial-snapshot');
        await runMonthlyFinancialSnapshots({ catchUp });
      });
    } catch (err) {
      logger.error(`[monthly-financial-snapshot] cron failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 7:10 AM ET — Morning CEO Brief + Graduation Scoreboard. Internal
  // admin bell only (never texts/emails customers; $0 DB read).
  // =========================================================================
  cron.schedule('10 7 * * *', async () => {
    try {
      await runExclusive('ceo-brief-morning', async () => {
        const { postMorningCeoBrief } = require('./ceo-brief');
        await postMorningCeoBrief();
      });
    } catch (err) {
      logger.error(`[ceo-brief] morning cron failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 4:20AM — Schedule quality alert reconciliation.
  // The legacy nightly Route-Tiers intra-day reorder pass (days 1-6) was
  // retired: the 4:40 AM Day Re-Plan owns intra-day ordering across days 1-14
  // with arrival-window flexibility and zero lock contention on
  // 'auto-dispatch-recurring'. Quality alert reconciliation still runs here
  // under its own gates with zero route_order writes.
  // =========================================================================
  cron.schedule('20 4 * * *', async () => {
    try {
      const { runScheduleQualityAlertsOnly } = require('./route-reorder');
      const result = await runScheduleQualityAlertsOnly();
      if (result.status === 'failed') {
        logger.error('[route-reorder] quality-alerts-only cron run failed');
      } else if (result.status === 'reconciled') {
        logger.info(`[route-reorder] quality-alerts-only cron run: created=${result.created} resolved=${result.resolved}`);
      }
    } catch (err) {
      logger.error(`[route-reorder] quality-alerts-only cron run failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // EVERY 15 MIN — make-room move repair (GATE_BOOKING_MAKE_ROOM = true, owner 2026-11-09). The accept's moves commit
  // first; the moved customers' reminders and records follow right after (services/scheduling/booking-make-room-accept.js).
  // This pass finishes any that a restart cut off. Reads the committed rows, writes only what differs, sends nothing, no
  // paid call. Mode not on: returns at once.
  cron.schedule('*/15 * * * *', async () => {
    try {
      if (require('./scheduling/booking-make-room').bookingMakeRoomMode() !== 'on') return;
      await runExclusive('booking-make-room-repair', async () => {
        await require('./scheduling/booking-make-room-accept').reconcileMakeRoomMoves(db, { today: etDateString(new Date()) });
      });
    } catch (err) {
      logger.error(`[booking-make-room] repair tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 4:40AM — Day RE-PLAN (GATE_DAY_REPLAN, dark; owner ruling
  // 2026-11-03). After the 4:20 reorder pass it plans each
  // technician-day from tomorrow out with the free straight-line drive model
  // and LOGS what it would do to day_replan_plans. In shadow it never writes a
  // visit or a reminder and sends/notifies nobody; in apply (GATE_DAY_REPLAN=true,
  // the owner's flip) it also writes each accepted day, silently
  // (services/day-replan/apply.js). Nested inside the 4:10 writer lock
  // so it never overlaps a night writer. Gate off: returns before any read.
  // =========================================================================
  cron.schedule('40 4 * * *', async () => {
    try {
      await runDayReplanNightlyWithAudit(() => runExclusive('day-replan-nightly', async () => {
        const { runDayReplanIfEnabled } = require('./day-replan');
        // recordHealth:false - this only BORROWS the 4:10 writer lock; the outer
        // 'day-replan-nightly' job records the health.
        const inner = await runExclusive('auto-dispatch-recurring', async () => runDayReplanIfEnabled({ now: new Date() }), nightPassLockOptions());
        if (inner && inner.skipped === true) {
          logger.warn(`[day-replan] tick skipped (${inner.reason}) - another night writer holds the lock`);
          throw new Error(`day-replan tick skipped (${inner.reason}) - the run lock was held`);
        }
        const result = inner || {};
        // Anything short of a clean run fails job health, so a night with no plans is never read as healthy.
        if (result.status !== 'off' && result.status !== 'completed') {
          throw new Error(`day-replan run unhealthy: status=${result.status ?? 'unknown'} failed=${(result.failed || []).length}`);
        }
      }));
    } catch (err) {
      logger.error(`Day re-plan run failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // DAILY 07:05 — open blocks to sell (owner 2026-11-18, "shadow, but i want admin notifications"). One admin
  // notification from the 04:40 re-plan's close-gaps numbers: the open hours in the next 7 days a new job could
  // fill, the biggest block, and what re-timing booked jobs would free under the rules being measured. Admin bell
  // only; it sends nothing to a customer and changes no visit. runExclusive records the job health.
  cron.schedule('5 7 * * *', async () => {
    try {
      await runExclusive('open-blocks-alert', async () => {
        const result = await require('./day-replan/open-blocks-alert').runOpenBlocksAlert();
        logger.info(`[open-blocks] ${result.status}${result.openMin != null ? ` openMin=${result.openMin}` : ''}`);
      });
    } catch (err) {
      logger.error(`[open-blocks] tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // DAILY 8:15 AM ET — Internal termite/WDO quote rescue alerts ($0 spend, zero customer comms).
  cron.schedule('15 8 * * *', async () => {
    try {
      await runExclusive('termite-quote-rescue-alerts', async () => {
        const res = await require('./termite-quote-rescue-alerts').runTermiteQuoteRescueSweep();
        logger.info(`[termite-quote-rescue] drafts=${res.staleDrafts} hot=${res.unfollowedHot} raised=${res.raised}`);
      });
    } catch (err) {
      logger.error(`[termite-quote-rescue] tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // HOURLY 7:30 AM-7:30 PM — route check, shadow (owner 2026-11-19, "do whatever you reccomend"). Recalculates the
  // next staffed days from the live schedule and records the room in each route, in route_check_runs. It changes no
  // visit, budget or message. Every hour, so a booking or a cancellation made during the day shows at the next hour.
  cron.schedule('30 7-19 * * *', async () => {
    try {
      await runExclusive('route-check', async () => {
        const result = await require('./day-replan/route-check').runRouteCheck();
        logger.info(`[route-check] ${result.status} slots=${result.totals?.next?.slots ?? 'n/a'}`);
        // A failed run or a failed read is recorded first; it still counts as a failed run in job health. A second
        // instance's run of an hour already recorded writes nothing and reports that hour's recorded status.
        if (result.status !== 'completed') throw new Error(`route check ${result.status} (recorded)`);
      });
    } catch (err) {
      logger.error(`[route-check] tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 5:15AM catch-up — Auto-Dispatch Nightly Audit Email safety net
  // (primary send now chains right after the 4:40 AM day-replan finishes;
  // 5:15 AM waits on both day-replan-nightly and auto-dispatch-recurring locks
  // so it sends after the 5:00 AM catch-up or a late day-replan without ever
  // producing a stale final email for the day).
  // =========================================================================
  cron.schedule('15 5 * * *', async () => {
    await triggerNightlyAuditEmail(true);
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 5:20AM ET — Expire Stale AI Message Drafts (owner 2026-12-04).
  // Marks pending drafts >48h old or superseded by an outbound reply as
  // rejected so stale drafts stop piling up. Zero customer SMS, $0 spend.
  // =========================================================================
  cron.schedule('20 5 * * *', async () => {
    if (!isEnabled('cronJobs')) return;
    try {
      await runExclusive('stale-message-draft-expiry', async () => {
        const { expireStaleMessageDrafts } = require('./messaging/draft-expiry');
        await expireStaleMessageDrafts({ now: new Date() });
      });
    } catch (err) {
      logger.error(`[draft-expiry] cron failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 5:00AM — Auto-Dispatch CATCH-UP (owner 2026-10-26). A deploy that restarts the server during the 4:10 run
  // cuts it off: it moves nothing and nothing re-runs it (2026-09-03,
  // 2026-10-26). If today has no finished night run, this job settles the
  // dead cron run row and runs the night tool once more (triggered_by
  // 'catch_up', at most one a day). It holds the same writer lock as 4:10.
  // =========================================================================
  cron.schedule('0 5 * * *', async () => {
    if (!isEnabled('cronJobs') || !isEnabled('autoDispatch')) return;
    try {
      await runExclusive('auto-dispatch-catch-up', async () => {
        const { runCatchUp } = require('./auto-dispatch/catch-up');
        // recordHealth:false — this only BORROWS the 4:10 writer lock; the
        // outer 'auto-dispatch-catch-up' job records the health. Wait boundedly
        // so a late 4:40 audit email holding the lock at 5:00 AM never aborts
        // the night's only catch-up recovery attempt.
        const inner = await runExclusive('auto-dispatch-recurring', () => runCatchUp({ nowDate: new Date() }), { recordHealth: false, waitForLockMs: AUDIT_LOCK_WAIT_MS });
        if (inner && inner.skipped === true) {
          logger.warn(`[auto-dispatch] catch-up skipped (${inner.reason}) - another auto-dispatch run holds the writer lock`);
          throw new Error(`auto-dispatch catch-up skipped (${inner.reason}) - the run lock was held`);
        }
        if (!inner.ran) {
          logger.info(`[auto-dispatch] catch-up not needed: ${inner.reason}`);
          return;
        }
        const result = inner.result;
        logger.info(`[auto-dispatch] catch-up running now (${inner.reason}); settled=${inner.settled}`);
        logger.info(`[auto-dispatch] catch-up run ${result.runId} ${result.status}: evaluated=${result.evaluated} recommended=${result.recommended} changed=${result.changed} skipped=${result.skipped} failed=${result.failed}`);
        // Same health rule as the 4:10 run: anything but 'completed' fails job health.
        if (result.status !== 'completed') {
          throw new Error(`auto-dispatch catch-up run ${result.runId} unhealthy: status=${result.status} failed=${result.failed}`);
        }
      });
    } catch (err) {
      logger.error(`Auto-Dispatch catch-up failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // Customer duplicate auto-merge — 4:40 AM daily. Green-tier only (shell
  // rows: same phone, compatible identity, zero billing/portal artifacts);
  // everything ambiguous stays in the /admin/customers/duplicates review
  // queue. Double-gated (cronJobs AND customerDedupeAutoMerge, the latter
  // opt-in in every environment). Every merge is journaled + admin-notified.
  // Same tick, own gate (customerDedupeAutoDismissRed): after the merge
  // pass, red-tier pairs — the detector's own "two different people sharing
  // a phone" verdict, which can never be merged — get the same "not a
  // duplicate" dismissal an operator would click ('auto:red-tier').
  // =========================================================================
  cron.schedule('40 4 * * *', async () => {
    const mergeOn = isEnabled('customerDedupeAutoMerge');
    const dismissRedOn = isEnabled('customerDedupeAutoDismissRed');
    if (!mergeOn && !dismissRedOn) return;
    logger.info('Running: Customer duplicate auto-merge sweep');
    try {
      // runExclusive: read-then-act — an overlapping tick could pick the same
      // loser row before the first merge soft-deletes it.
      await runExclusive('customer-dedupe-auto-merge', async () => {
        const { runAutoMergeSweep, runRedPairAutoDismissSweep, summarizeSweepSkips } = require('./customer-dedupe');
        if (mergeOn) {
          const result = await runAutoMergeSweep();
          const reasons = summarizeSweepSkips(result.skipped);
          logger.info(`[customer-dedupe] sweep merged=${result.merged.length} skipped=${result.skipped.length}${reasons ? ` reasons=${reasons}` : ''}`);
        }
        if (dismissRedOn) {
          const result = await runRedPairAutoDismissSweep();
          logger.info(`[customer-dedupe] red-pair auto-dismiss dismissed=${result.dismissed.length}${result.aborted ? ` aborted=${result.aborted}` : ''}`);
        }
      });
    } catch (err) {
      logger.error(`Customer dedupe sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 4:52AM ET — Lead repeat sweep (owner 2026-11-01, Action inbox
  // agents A). Files an unanswered lead that repeats the same person's open
  // lead (same phone and name, within 30 days) as its duplicate, so the
  // inbox counts each person once and the real lead can settle. Lead status
  // and history only; sends nothing. runExclusive: an overlapping tick must
  // not file from a stale read.
  // =========================================================================
  cron.schedule('52 4 * * *', async () => {
    logger.info('Running: Lead repeat sweep');
    try {
      await runExclusive('lead-repeat-sweep', () =>
        require('./lead-repeat-sweep').runLeadRepeatSweep());
    } catch (err) {
      logger.error(`Lead repeat sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 10 MIN — Lead contact sync (owner 2026-11-04, "WHY ARENT THESE
  // UPDATED ... FOR ALL COMUNNICATION LINES"). Moves a 'new' lead to
  // 'contacted' once a person reached it after its first contact: a delivered
  // staff text, a connected call, a staff email or a visit booked for its
  // customer. Lead status and history only; sends nothing.
  // runExclusive: an overlapping tick must not judge a stale read.
  // =========================================================================
  cron.schedule('*/10 * * * *', async () => {
    try {
      await runExclusive('lead-contact-sync', () =>
        require('./lead-contact-sync').runLeadContactSync());
    } catch (err) {
      logger.error(`Lead contact sync failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // WEEKLY VENDOR PRICE SCAN (gated: cronJobs AND priceScanWeekly)
  // Scans top-spend products for a cheaper competitor per-unit price and stages a
  // price-match draft for the SiteOne rep in /admin/price-match. Never auto-sends.
  // Monday 6:00am ET.
  // =========================================================================
  // The lock body, shared by the weekly tick and the catch-up rerun below. A scan a
  // deploy interrupted, or that mostly hit fetch failures, throws here so job_health
  // records 'failed' (it used to record 'success' with nothing scanned, 2026-10-26).
  const runPriceScanBody = async () => {
    const { runWeeklyScan, throwIfScanFailed } = require('./price-scan/weekly-scan');
    const result = await runWeeklyScan();
    logger.info(`[price-scan] cron run: ${JSON.stringify(result)}`);
    throwIfScanFailed(result);
  };
  cron.schedule('0 6 * * 1', async () => {
    if (!isEnabled('priceScanWeekly')) return;
    logger.info('Running: Weekly vendor price scan');
    try {
      // runExclusive: live scrapes + a single draft insert — a deploy overlap must
      // not double-scan or stage duplicate drafts.
      await runExclusive('price-scan-weekly', runPriceScanBody);
    } catch (err) {
      logger.error(`Weekly price scan failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // WEEKLY SITEONE DEALS BELL (gated: cronJobs)
  // Reads the last 7 days of contact@ mail (the emails table), keeps SiteOne and
  // product-maker deal mail, rings ONE admin bell. Plain rules; the one paid step is
  // dark behind GATE_SITEONE_DEAL_AI_END_DATE (a Claude Haiku read of each deal's end
  // date, at most 20 a week): this Monday run alone asks for it (aiEndDates), and the
  // catch-up below keeps the date patterns. Monday 8:00am ET.
  // =========================================================================
  cron.schedule('0 8 * * 1', async () => {
    logger.info('Running: Weekly SiteOne deals digest');
    try {
      // runExclusive: a deploy overlap must not run the scan twice (the bell
      // dedupes on the ET week either way).
      await runExclusive('siteone-deals-digest', async () => {
        const { runSiteOneDealsDigest } = require('./procurement/siteone-deals-digest');
        const result = await runSiteOneDealsDigest({ aiEndDates: true });
        logger.info(`[siteone-deals] cron run: ${JSON.stringify(result)}`);
      });
    } catch (err) {
      logger.error(`Weekly SiteOne deals digest failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // Catch-up for the Monday 8:00 deals digest above: Monday and Tuesday at 10:52. A lost
  // Monday tick (deploy restart, dropped tick) rang no bell that week.
  // job_health.last_success_at shows whether this ET week's run finished; the rerun reads
  // the window the Monday tick would have read (pinned to Monday 8:00) and the bell's
  // weekly dedupeKey still allows only one bell. Checked before the lock and again under it.
  cron.schedule('52 10 * * 1,2', async () => {
    try {
      const digest = require('./procurement/siteone-deals-digest');
      if (!(await digest.weekIsMissing())) return;
      logger.warn('[siteone-deals] catch-up: this week\'s digest has not finished, running it now');
      await runExclusive('siteone-deals-digest', async () => {
        const result = await digest.runSiteOneDealsCatchUp();
        logger.info(`[siteone-deals] catch-up run: ${JSON.stringify(result)}`);
      });
    } catch (err) {
      logger.error(`Weekly SiteOne deals digest catch-up failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // Catch-up: hourly at :20, same gates as the weekly tick. Reruns the scan when the
  // job_health row shows a failed run in the last 24 h, or a run that started 3+ h ago
  // and never finished — at most three failed attempts in a row. The per-match draft
  // dedup keeps a rerun from re-staging an ask already sitting in the queue.
  // The first read is a cheap filter. The decision is made AGAIN under a separate
  // retry lock (the deploy-kill-retry pattern): the scan lock only stops overlap, so a
  // tick that waited for a slot while another instance finished the rerun would
  // otherwise start a second scan from a stale row.
  cron.schedule('20 * * * *', async () => {
    if (!isEnabled('priceScanWeekly')) return;
    try {
      const { decidePriceScanCatchUp, JOB_NAME } = require('./price-scan/catch-up');
      const readRow = () => db('job_health').where({ job_name: JOB_NAME }).first();
      if (!decidePriceScanCatchUp(await readRow()).run) return;
      await runExclusive(`${JOB_NAME}-catch-up`, async () => {
        const row = await readRow();
        const decision = decidePriceScanCatchUp(row);
        if (!decision.run) return;
        logger.warn(`[price-scan] catch-up rerun (${decision.reason}; last status ${row.last_status}, ${row.consecutive_failures} failures in a row)`);
        await runExclusive(JOB_NAME, runPriceScanBody);
      }, { recordHealth: false });
    } catch (err) {
      logger.error(`Price scan catch-up failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // WEEKLY LAWN PRICING INVARIANT SWEEP (gated: cronJobs AND lawnPricingInvariantSweep)
  // Re-runs the pricing engine across the full track×size×tier grid against
  // LIVE DB config and raises/resolves one dashboard alert on ladder
  // violations or material-budget drift vs live inventory COGS. Read-only.
  // Monday 6:30am ET (after the 6:00am vendor price scan refreshes catalog prices).
  // =========================================================================
  cron.schedule('30 6 * * 1', async () => {
    if (!isEnabled('lawnPricingInvariantSweep')) return;
    logger.info('Running: Weekly lawn pricing invariant sweep');
    try {
      // runExclusive: the alert upsert is dedupe-keyed, but a deploy overlap
      // must not double-run the full engine grid.
      await runExclusive('lawn-pricing-invariant-sweep', async () => {
        const { runLawnPricingInvariantSweep } = require('./lawn-pricing-invariant-sweep');
        const result = await runLawnPricingInvariantSweep();
        logger.info(`[lawn-pricing-sweep] cron run: cells=${result.cellsChecked} violations=${result.violations} budget=${result.budgetCheck}`);
      });
    } catch (err) {
      logger.error(`Weekly lawn pricing invariant sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY INVENTORY COST-SPIKE & MARGIN WATCHDOG (gated: cronJobs AND GATE_INVENTORY_MARGIN_WATCHDOG)
  // Read-only one-way alert for >10% approved vendor cost spikes, <35% modeled
  // service gross margins, and missing/broken material COGS mappings. Never
  // mutates retail prices. Daily 6:35am ET (after the 6:00am price scan).
  // =========================================================================
  cron.schedule('35 6 * * *', async () => {
    if (!require('../config/feature-gates').inventoryMarginWatchdogLive?.()) return;
    logger.info('Running: Daily inventory cost-spike & margin watchdog');
    try {
      await runExclusive('inventory-margin-watchdog', async () => {
        const { runInventoryMarginWatchdog } = require('./inventory-margin-watchdog');
        const result = await runInventoryMarginWatchdog();
        logger.info(`[inventory-margin-watchdog] cron run: alerted=${!!result.alerted} spikes=${result.spikes?.length || 0} lowMargins=${result.lowMargins?.length || 0} missingCogs=${result.missingCogs?.length || 0}`);
      });
    } catch (err) {
      logger.error(`Daily inventory margin watchdog failed: ${err.code || err.name || 'ERROR'}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // WEEKLY IRRIGATION RECOMMENDATION EMAIL (gated: cronJobs AND irrigationWeeklyEmail)
  // Monday 7:00am ET — emails lawn-care customers who entered weekly irrigation
  // inches in the portal a "cut back" / "add water" / "you're on track"
  // check-in based on last week's rainfall + ET₀ at their coordinates vs. the
  // seasonal target for their grass, plus the upcoming week's rain forecast.
  // Only rain-unknown weeks send nothing. The gate check lives INSIDE the
  // sweep so the off state still shadow-logs candidate counts (booking-abandon
  // pattern).
  // =========================================================================
  cron.schedule('0 7 * * 1', async () => {
    try {
      // runExclusive: customer-facing email sends — a deploy overlap must not
      // double-sweep (idempotency keys are the second line of defense).
      await runExclusive('irrigation-weekly-email', async () => {
        const { runWeeklyIrrigationEmailSweep } = require('./irrigation-weekly-email');
        const result = await runWeeklyIrrigationEmailSweep();
        logger.info(`[irrigation-weekly-email] cron run: ${JSON.stringify(result)}`);
      });
    } catch (err) {
      logger.error(`Weekly irrigation email sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // Catch-up for the Monday 7:00 sweep above (GATE_WATERING_CATCHUP, owner 2026-11-06
  // "jobs 1-6": "Monday catch-up runs from 8:00 to 11:00. The send key blocks repeats."):
  // Monday 8:01, 9:01, 10:01 and 11:01. A lost 7:00 tick, or a deploy that killed the
  // sweep, left every customer it had not reached without that week's email. Runs only
  // when job_health shows no finished run this ET week; checked before the lock and again
  // under it. Same lock name, so a 7:00 sweep still running makes this tick skip. The
  // per customer-week send checks block repeats; the noon plan cutoff is unchanged.
  // Minute :01 on Monday 8-11 is shared only with jobs that run every 5 minutes or more often.
  // Not registered with deploy-kill-retry: that retry can fire up to 2 h after a killed run
  // started, outside the approved window; the next hourly tick here covers a killed run.
  cron.schedule('1 8-11 * * 1', async () => {
    if (!require('../config/feature-gates').wateringCatchupLive()) return;
    try {
      const catchUp = require('./irrigation-weekly-catchup');
      if (!(await catchUp.sweepWeekIsMissing())) return;
      logger.warn('[irrigation-weekly-email] catch-up: this week\'s sweep has not finished, running it now');
      await runExclusive('irrigation-weekly-email', async () => {
        const result = await catchUp.runWeeklyIrrigationEmailCatchUp();
        logger.info(`[irrigation-weekly-email] catch-up run: ${JSON.stringify(result)}`);
      });
    } catch (err) {
      logger.error(`Weekly irrigation email catch-up failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // WEEKLY TURF VARIANCE DIGEST (kill: TURF_VARIANCE_DIGEST_DISABLED=1)
  // Monday 7:05am ET — owner ACT email ONLY when the last 30 days of
  // estimate-actuals turf deltas drift past the alert threshold; a green
  // window sends nothing (exception-based). Reads the ledger the nightly
  // estimate-actuals reconcile maintains; sends to the internal ops inbox.
  // =========================================================================
  cron.schedule('5 7 * * 1', async () => {
    try {
      // runExclusive: a deploy-overlap tick must not double-send the email.
      await runExclusive('turf-variance-digest', async () => {
        const { runTurfVarianceDigest } = require('./turf-variance-digest');
        const result = await runTurfVarianceDigest();
        logger.info(`[turf-variance] cron run: ${JSON.stringify({ sent: result.sent || false, skipped: result.skipped || null, avg: result.avgDeltaPct ?? null, samples: result.samples ?? null })}`);
        // A swallowed failure must still read as a FAILED run in job_health
        // (codex #3230 P2, both rounds) — rethrow so runExclusive records it
        // and the outer handler logs it. Delivery-BLOCKING skips count as
        // failures (unconfigured mailer, non-internal recipient: drift was
        // found but the ACT email cannot leave); expected skips
        // (within_threshold / disabled / recent_send) stay healthy.
        if (result?.skipped === 'query_failed' || result?.error
            || result?.skipped === 'unconfigured' || result?.skipped === 'recipient') {
          throw new Error(`turf variance digest did not complete (${result.skipped || 'send_failed'})`);
        }
      });
    } catch (err) {
      logger.error(`Weekly turf variance digest failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // WEEKLY KNOWLEDGE-GAPS ALERT — Monday 8:43am ET (owner 2026-10-01: "send
  // me a weekly email" of the questions the knowledge base could not fully
  // answer; an admin notification since 2026-11-26), then hourly at :43 until
  // Tuesday 8:43pm as catch-up ticks: the week-named dedupe key makes them
  // no-ops after a successful raise, so a failed write or a deploy over 8:43
  // still reports that week. Minute 43 on
  // Mon/Tue 8am-8pm is shared only with the every-minute jobs — no other
  // scheduled digest or sweep lands on it (#5490 r1: :41 met the autopay
  // SMS digest at 9:41:30). Kill: KNOWLEDGE_GAPS_WEEKLY=off.
  // =========================================================================
  cron.schedule('43 8-20 * * 1,2', async () => {
    const tickStartedAt = Date.now();
    try {
      const lockRes = await runExclusive('knowledge-gaps-weekly', async () => {
        const { runKnowledgeGapsWeekly } = require('./knowledge/knowledge-gaps-weekly');
        const result = await runKnowledgeGapsWeekly();
        logger.info(`[knowledge-gaps-weekly] cron run: ${JSON.stringify({ raised: result.raised || false, skipped: result.skipped || null, gaps: result.gaps ?? null })}`);
        if (result?.error || result?.skipped === 'query_failed') {
          throw new Error(`knowledge-gaps weekly alert did not complete (${result.skipped || 'raise_failed'})`);
        }
      });
      if (lockRes?.skipped && lockRes.reason !== 'lease_held') {
        await recordMissedTick('knowledge-gaps-weekly', tickStartedAt, `tick skipped: ${lockRes.reason || 'no_connection'}`).catch(() => {});
        throw new Error(`knowledge-gaps weekly tick skipped: ${lockRes.reason || 'no_connection'}`);
      }
    } catch (err) {
      logger.error(`Weekly knowledge-gaps alert failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // WEEKLY BOOKING-LINK TEXT CHECK — Monday 8:13am ET (owner 2026-09-29: a
  // concise admin notification every 7 days while GATE_CALL_BOOKING_LINK_TEXT
  // is on — sent count, top skips, or what needs a look). Minute 13 is free
  // in every schedule here, step patterns included; :19/:49 belong to the
  // DB/LLM-heavy previsit sweep (codex #5358 r2 P1).
  // =========================================================================
  // The tick body is shared with the 10:44 catch-up registered below it.
  const runCallBookingLinkWeeklyTick = async () => {
    const tickStartedAt = Date.now();
    try {
      const lockRes = await runExclusive('call-booking-link-weekly', async () => {
        const { runCallBookingLinkWeeklyCheck } = require('./call-booking-link-weekly-check');
        const result = await runCallBookingLinkWeeklyCheck();
        logger.info(`[call-booking-link-weekly] cron run: ${JSON.stringify({ sent: result.sent || false, skipped: result.skipped || null, problem: result.problem ?? null })}`);
        if (result?.skipped === 'query_failed' || result?.error
            || result?.skipped === 'unconfigured' || result?.skipped === 'recipient') {
          throw new Error(`booking-link weekly check did not complete (${result.skipped || 'send_failed'})`);
        }
      });
      if (lockRes?.skipped && lockRes.reason !== 'lease_held') {
        await recordMissedTick('call-booking-link-weekly', tickStartedAt, `tick skipped: ${lockRes.reason || 'no_connection'}`).catch(() => {});
        throw new Error(`booking-link weekly check tick skipped: ${lockRes.reason || 'no_connection'}`);
      }
    } catch (err) {
      logger.error(`Weekly booking-link check failed: ${err.message}`);
    }
  };
  cron.schedule('13 8 * * 1', () => runCallBookingLinkWeeklyTick(), { timezone: 'America/New_York' });

  // Catch-up for the Monday 8:13 check: Monday and Tuesday at 10:44. A lost Monday tick
  // skipped the owner's weekly report. This runs the same tick only when the lane is on
  // and this week's send marker is missing; the report window is anchored to Monday
  // 8:13, so it covers the same week, and the check re-reads the marker under the lock.
  cron.schedule('44 10 * * 1,2', async () => {
    try {
      if (!(await require('./call-booking-link-weekly-check').weekIsMissing())) return;
      logger.warn('[call-booking-link-weekly] catch-up: this week\'s check has not gone out, running it now');
      await runCallBookingLinkWeeklyTick();
    } catch (err) {
      logger.error(`Weekly booking-link check catch-up failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // WEEKLY NEAR-STOPS CHECK — Monday 6:17am ET (owner 2026-11-19, "check" on the
  // Next-Door and Nearby Stops page): one read-only owner notification with the
  // next-door stops booked apart and the truck GPS minutes for short drives
  // (parts 1 and 3 of the page). It runs after the 4:10 night run
  // and the 4:40 day re-plan, so it reads their newest log. Minute 17 of hours 6
  // and 11 is free in every schedule here.
  // =========================================================================
  // The tick body is shared with the 11:17 catch-up registered below it.
  const runNearStopsWeeklyTick = async () => {
    const tickStartedAt = Date.now();
    try {
      const lockRes = await runExclusive('near-stops-weekly', async () => {
        const { runNearStopsWeeklyCheck } = require('./near-stops-weekly-check');
        const result = await runNearStopsWeeklyCheck();
        logger.info(`[near-stops-weekly] cron run: ${JSON.stringify({ outcome: result.outcome || null, skipped: result.skipped || null, pairs: result.pairs ?? null })}`);
        if (result?.skipped === 'query_failed' || result?.error) {
          throw new Error(`near-stops weekly check did not complete (${result.skipped || 'write_failed'})`);
        }
      });
      if (lockRes?.skipped && lockRes.reason !== 'lease_held') {
        await recordMissedTick('near-stops-weekly', tickStartedAt, `tick skipped: ${lockRes.reason || 'no_connection'}`).catch(() => {});
        throw new Error(`near-stops weekly check tick skipped: ${lockRes.reason || 'no_connection'}`);
      }
    } catch (err) {
      logger.error(`Weekly near-stops check failed: ${err.message}`);
    }
  };
  cron.schedule('17 6 * * 1', () => runNearStopsWeeklyTick(), { timezone: 'America/New_York' });

  // Catch-up for the Monday 6:17 check: Monday and Tuesday at 11:17, only while this
  // week's marker is missing. The check re-reads the marker under the lock.
  cron.schedule('17 11 * * 1,2', async () => {
    try {
      if (!(await require('./near-stops-weekly-check').weekIsMissing())) return;
      logger.warn('[near-stops-weekly] catch-up: this week\'s check has not run, running it now');
      await runNearStopsWeeklyTick();
    } catch (err) {
      logger.error(`Weekly near-stops check catch-up failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // RECLAIMED WATER METERS — daily 3:47am ET (owner 2026-10-23). Downloads Manatee County's public
  // reclaimed-meter layer about weekly (the tick does it only when the stored copy is older than six days) and marks the properties
  // at a meter, locally: no property data is sent to the county. Minute 47 is free in the 3am hour.
  // =========================================================================
  cron.schedule('47 3 * * *', async () => {
    const tickStartedAt = Date.now();
    try {
      const lockRes = await runExclusive('reclaimed-water-meters', async () => {
        const result = await require('./reclaimed-water-meters').runDailyTick();
        logger.info(`[reclaimed-water] cron run: ${JSON.stringify(result)}`);
      });
      if (lockRes?.skipped && lockRes.reason !== 'lease_held') {
        await recordMissedTick('reclaimed-water-meters', tickStartedAt, `tick skipped: ${lockRes.reason || 'no_connection'}`).catch(() => {});
        throw new Error(`reclaimed water tick skipped: ${lockRes.reason || 'no_connection'}`);
      }
    } catch (err) {
      logger.error(`Reclaimed water meters failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // COMMS GUARDS — daily exception emails (2026-08-05 weekly sweep).
  // Each is exception-based (a quiet day sends nothing), carries its own
  // env kill switch, and dedupes via ops_email_send_state. Cron minutes are
  // deliberately unused elsewhere in this file (#3208 pool-timeout outage:
  // never share a minute with other jobs).
  // =========================================================================

  // Quotes promised on calls with no estimate sent since (kill:
  // PROMISED_ESTIMATE_WATCHER_DISABLED=1) — daily 7:11am ET.
  cron.schedule('30 11 7 * * *', async () => {
    try {
      const lockRes = await runExclusive('promised-estimate-watcher', async () => {
        const { runPromisedEstimateWatcher } = require('./promised-estimate-watcher');
        const result = await runPromisedEstimateWatcher();
        logger.info(`[promised-estimate-watcher] cron run: ${JSON.stringify({ sent: result.sent || false, skipped: result.skipped || null, count: result.count || 0 })}`);
        if (result?.skipped === 'query_failed' || result?.error
            || result?.skipped === 'unconfigured' || result?.skipped === 'recipient') {
          throw new Error(`promised-estimate watcher did not complete (${result.skipped || 'send_failed'})`);
        }
      });
      // A pool-exhausted tick returns {skipped} instead of throwing —
      // surface it so job_health records the missed daily run (codex r16).
      if (lockRes && lockRes.skipped && lockRes.reason !== 'lease_held') {
        // lease_held = another instance is running this watcher (deploy
        // overlap) — that IS the daily run, not a miss (codex r18).
        // job_health must record the missed daily run (codex r17) — the
        // skip path returns before runExclusive's own bookkeeping.
        const { recordJobStart, recordJobEnd } = require('../utils/cron-lock');
        const t0 = Date.now();
        await recordJobStart('promised-estimate-watcher').catch(() => {});
        await recordJobEnd('promised-estimate-watcher', t0, new Error(`tick skipped: ${lockRes.reason || 'no_connection'}`)).catch(() => {});
        throw new Error(`promised-estimate watcher tick skipped: ${lockRes.reason || 'no_connection'}`);
      }
    } catch (err) {
      logger.error(`Promised-estimate watcher failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // Model-judged closing of Waves "other" call promises (PROMISE_CONTACT_CHECK,
  // call-commitment-contact-check.js): every 15 minutes, best effort. Inert
  // unless the kill switch, PROMISE_EVIDENCE_CLOSE and GATE_CALL_COMMITMENTS
  // are all live; a tick that fails or is skipped never throws out of here.
  cron.schedule('0 */15 * * * *', async () => {
    const { isEnabled, promiseEvidenceCloseLive, promiseContactCheckLive } = require('../config/feature-gates');
    if (!isEnabled('callCommitments') || !promiseEvidenceCloseLive() || !promiseContactCheckLive()) return;
    try {
      const lockRes = await runExclusive('call-commitment-contact-check', () => require('./call-commitment-contact-check').runPromiseContactCheck());
      if (lockRes?.skipped === true && !['lease_held', 'gated_off'].includes(lockRes.reason)) {
        const { recordJobStart, recordJobEnd } = require('../utils/cron-lock');
        const startedAt = Date.now();
        const error = new Error(`Call contact check tick skipped: ${lockRes.reason || 'no_connection'}`);
        await recordJobStart('call-commitment-contact-check').catch(() => {});
        await recordJobEnd('call-commitment-contact-check', startedAt, error).catch(() => {});
        throw error;
      }
    } catch (err) {
      logger.error(`[call-contact-check] tick failed (${err.code || err.name || 'error'})`);
    }
  }, { timezone: 'America/New_York' });

  // Customers blocked on the staff address-review queue (geocode-review-alert.js,
  // kill: GEOCODE_REVIEW_ALERT_DISABLED=1): every 15 minutes. One rolling bell
  // that rings only when a new customer joins; inert while GATE_GEOCODE_REVIEW
  // is off. Best effort: a failed or skipped tick never throws out of here.
  cron.schedule('0 7,22,37,52 * * * *', async () => {
    if (!gateEnvValue('GATE_GEOCODE_REVIEW')) return;
    try {
      const lockRes = await runExclusive('geocode-review-alert', async () => {
        const { runGeocodeReviewAlert } = require('./geocode-review-alert');
        const result = await runGeocodeReviewAlert();
        if (result?.skipped === 'query_failed' || result?.error
            || result?.skipped === 'unconfigured' || result?.skipped === 'recipient') {
          throw new Error(`geocode review alert did not complete (${result.skipped || 'send_failed'})`);
        }
      });
      if (lockRes?.skipped === true && lockRes.reason !== 'lease_held') {
        const { recordJobStart, recordJobEnd } = require('../utils/cron-lock');
        const startedAt = Date.now();
        const error = new Error(`geocode review alert tick skipped: ${lockRes.reason || 'no_connection'}`);
        await recordJobStart('geocode-review-alert').catch(() => {});
        await recordJobEnd('geocode-review-alert', startedAt, error).catch(() => {});
        throw error;
      }
    } catch (err) {
      logger.error(`[geocode-review-alert] tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // Job offers, the 7-day close (job-offers.js closeExpiredOffers; GATE_JOB_OFFERS): every 15 minutes a sent
  // offer past its expiry is stored as expired and rings one bell for the owner. A catch-up pass: each tick
  // closes all that is due, so a dropped tick loses nothing. It sends the applicant nothing. The gate is read
  // before the lock, so off means no query and no job_health write.
  cron.schedule('0 9,24,39,54 * * * *', async () => {
    if (!isEnabled('jobOffers')) return;
    try {
      await runExclusive('job-offer-close', async () => {
        const { closed, failed } = await require('./job-offers').closeExpiredOffers();
        if (closed > 0) logger.info(`[job-offers] close sweep: closed=${closed}`);
        if (failed > 0) throw new Error(`${failed} offer(s) did not close`);
      });
    } catch (err) {
      logger.error(`[job-offers] close sweep failed: ${err.message}`);
    }
    // The staff record of a signed offer (job-offers.js makeDueStaffRecords): a signature makes it at once, and this
    // pass makes one that is still missing (its own try failed, or a restart came between the two commits). Its own
    // job, so a failed close does not stop it. It writes a prospective staff row and sends no one anything.
    try {
      await runExclusive('job-offer-staff-records', async () => {
        const { made, refused, failed } = await require('./job-offers').makeDueStaffRecords();
        if (made + refused > 0) logger.info(`[job-offers] staff record pass: made=${made} refused=${refused}`);
        if (failed > 0) throw new Error(`${failed} staff record(s) not made`);
      });
    } catch (err) {
      logger.error(`[job-offers] staff record pass failed: ${err.message}`);
    }
    // The bell of the first-days checklist (job-offers.js ringDueChecklists): each run keeps the one bell row of a
    // hire true to the checklist. It rings from 7:00 AM Eastern only. Its own job. It sends no one anything.
    try {
      await runExclusive('job-offer-checklist', async () => {
        const { rung, closed, failed } = await require('./job-offers').ringDueChecklists();
        if (rung + closed > 0) logger.info(`[job-offers] checklist pass: rung=${rung} closed=${closed}`);
        if (failed > 0) throw new Error(`${failed} checklist bell(s) failed`);
      });
    } catch (err) {
      logger.error(`[job-offers] checklist pass failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // Job offers, the 2-day reminder (job-offers.js sendDueReminders; GATE_JOB_OFFER_REMINDER, and GATE_JOB_OFFERS): every
  // 15 minutes from 9 AM to 6 PM Eastern, each open offer sent two days ago or more gets its one reminder (an email,
  // and a text when the applicant agreed to texts). It is the only message of the offer flow that no person presses. A
  // catch-up pass: each tick takes all that is due, so a dropped tick loses nothing. Both gates are read before the
  // lock, so off means no query and no job_health write.
  cron.schedule('0 4,19,34,49 9-17 * * *', async () => {
    if (!isEnabled('jobOffers') || !isEnabled('jobOfferReminder')) return;
    try {
      await runExclusive('job-offer-reminder', async () => {
        const { reminded, notSent, failed } = await require('./job-offers').sendDueReminders();
        if (reminded > 0 || notSent > 0) logger.info(`[job-offers] reminder pass: reminded=${reminded} not_sent=${notSent}`);
        if (failed > 0) throw new Error(`${failed} reminder(s) failed`);
      });
    } catch (err) {
      logger.error(`[job-offers] reminder pass failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // DAILY 06:35 — pin check after a visit (GATE_PIN_PARKED_CHECK, dark): compares the map pin of each
  // customer whose visit was completed in the last 2 ET days with where the technician's truck parked,
  // and SUGGESTS the parked point to staff. It never changes a pin and never contacts a customer.
  // Gate read per run, so a flip needs no restart. With the gate off the run only retires any suggestions
  // still open (a clean rollback), so the tick is not skipped here. runExclusive records the job health.
  cron.schedule('35 6 * * *', async () => {
    try {
      const lockRes = await runExclusive('pin-parked-check', async () => {
        const result = await require('./pin-parked-check').runPinParkedCheck();
        if (result.created > 0) logger.info(`[pin-parked-check] ${result.created} new pin suggestion(s)`);
      });
      // A tick that never ran (no lock connection) is recorded as a failed run, like the geocode-review alert.
      if (lockRes?.skipped === true && lockRes.reason !== 'lease_held') {
        const { recordJobStart, recordJobEnd } = require('../utils/cron-lock');
        const startedAt = Date.now();
        const error = new Error(`pin-parked-check tick skipped: ${lockRes.reason || 'no_connection'}`);
        await recordJobStart('pin-parked-check').catch(() => {});
        await recordJobEnd('pin-parked-check', startedAt, error).catch(() => {});
        throw error;
      }
    } catch (err) {
      logger.error(`[pin-parked-check] tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // DAILY 01:40 — trip link: links yesterday's Bouncie trips and truck stops, and the day
  // before's again (trip events can arrive late), to the completed visits they served and stores the GPS minutes on
  // site, drive minutes and drive miles per visit (visit_gps_legs) and a business / personal suggestion per trip
  // (trip_links). Shadow data: it writes only those two tables, never mileage_log, scheduled_services, job_costs,
  // pins or alerts, and sends nothing. runExclusive records
  // the job health. Right after it, inside the same lease, the tick re-costs the visits just linked
  // (GATE_TECH_OPEN_TIME, dark; job job-cost-recost) so their drive minutes and miles reach job costs.
  //
  // The re-cost (GATE_TECH_OPEN_TIME + GATE_TECH_COST_RATES): legs first, then costs, under the trip-link lease
  // (Codex #6901 r1): only the replica that linked re-costs, after its legs are written; a replica that lost the
  // lease re-costs nothing, so it cannot read old legs while the winner is still linking. It runs whatever the
  // link's outcome was (an earlier night's legs are still in the table). The nested runExclusive keeps its own job
  // health on the same lock session, and it never throws out of here, so a link error stays the link's.
  const runNightlyRecost = async () => {
    try {
      const lockRes = await runExclusive('job-cost-recost', async () => {
        const result = await require('./job-cost-recost').recostNightly();
        if (result.recosted) logger.info(`[job-cost-recost] ${result.recosted} visit(s) re-costed`);
      });
      if (lockRes?.skipped === true && lockRes.reason !== 'lease_held') {
        const { recordJobStart, recordJobEnd } = require('../utils/cron-lock');
        const startedAt = Date.now();
        const error = new Error(`job-cost-recost tick skipped: ${lockRes.reason || 'no_connection'}`);
        await recordJobStart('job-cost-recost').catch(() => {});
        await recordJobEnd('job-cost-recost', startedAt, error).catch(() => {});
        throw error;
      }
    } catch (err) {
      logger.error(`[job-cost-recost] tick failed: ${err.message}`);
    }
  };
  cron.schedule('40 1 * * *', async () => {
    try {
      const lockRes = await runExclusive('trip-link', async () => {
        try {
          const result = await require('./trip-link').runTripLinkNightly();
          if (result.legs) logger.info(`[trip-link] ${result.day}: ${result.legs.matched}/${result.legs.total} visit(s) matched`);
        } finally {
          await runNightlyRecost();
        }
      });
      if (lockRes?.skipped === true && lockRes.reason !== 'lease_held') {
        const { recordJobStart, recordJobEnd } = require('../utils/cron-lock');
        const startedAt = Date.now();
        const error = new Error(`trip-link tick skipped: ${lockRes.reason || 'no_connection'}`);
        await recordJobStart('trip-link').catch(() => {});
        await recordJobEnd('trip-link', startedAt, error).catch(() => {});
        throw error;
      }
    } catch (err) {
      logger.error(`[trip-link] tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // DAILY 07:20 — agreement renewal reminder: one admin notification 45 days before each signed new
  // construction warranty renews (and each signed Commercial Pest
  // Service Agreement's 12-month term ends), closed when staff mark the notice sent. It sends nothing to a
  // customer. runExclusive records the job health.
  cron.schedule('20 7 * * *', async () => {
    try {
      await runExclusive('warranty-renewal-reminder', async () => {
        const result = await require('./warranty-renewal-reminder').runWarrantyRenewalReminder();
        if (result.raised > 0) logger.info(`[warranty-renewal-reminder] ${result.raised} new renewal reminder(s)`);
      });
    } catch (err) {
      logger.error(`[warranty-renewal-reminder] tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // DAILY 06:52 — technician ID-card and training reminders (F.S. 482.091): one admin bell per technician and
  // deadline (ID card application, 4 classroom hours, renewal training), closed when the date is entered. Admin bell
  // only; it sends nothing to a technician or a customer. runExclusive records the job health and keeps a deploy overlap from running two sweeps.
  cron.schedule('52 6 * * *', async () => {
    try {
      await runExclusive('technician-training-dates', async () => {
        await require('./technician-training-reminders').runTechnicianTrainingReminders();
      });
    } catch (err) {
      logger.error(`[technician-training-reminders] tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // EVERY 15 MIN — Bid Desk intake: files bid invites found in new `emails` rows as
  // bid opportunities and sends the 7-day and 2-day reminders for due dates the operator confirmed. No AI call; it
  // posts admin notifications only and sends nothing to a buyer, contractor or customer. runExclusive records the job health.
  cron.schedule('0 3,18,33,48 * * * *', async () => {
    try {
      const lockRes = await runExclusive('bid-desk-intake', async () => {
        const result = await require('./bid-desk').runBidDeskTick();
        if (result.created > 0) logger.info(`[bid-desk] ${result.created} new bid(s)`);
      });
      if (lockRes?.skipped === true && lockRes.reason !== 'lease_held') {
        const { recordJobStart, recordJobEnd } = require('../utils/cron-lock');
        const startedAt = Date.now();
        const error = new Error(`bid-desk-intake tick skipped: ${lockRes.reason || 'no_connection'}`);
        await recordJobStart('bid-desk-intake').catch(() => {});
        await recordJobEnd('bid-desk-intake', startedAt, error).catch(() => {});
        throw error;
      }
    } catch (err) {
      logger.error(`[bid-desk] tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // DAILY 7:25 AM ET — Bid Desk SAM.gov reader (needs SAM_GOV_API_KEY):
  // files federal pest control and grounds notices from the official SAM.gov Opportunities API as bid opportunities
  // and rings one admin notification per new bid. Two API calls a day. No AI call; it sends nothing to an agency,
  // contractor or customer.
  cron.schedule('0 25 7 * * *', async () => {
    try {
      const lockRes = await runExclusive('bid-desk-sam', async () => {
        const result = await require('./bid-desk/sam-gov').runSamGovPoll();
        // No key imports nothing: a failed run in job health, not a quiet success.
        if (result.skipped === 'no_api_key') throw new Error('SAM_GOV_API_KEY is not set');
        if (result.filed > 0) logger.info(`[bid-desk-sam] ${result.filed} new federal bid(s)`);
        // Discovery was filed; a re-read that stopped on a SAM.gov error is still a failed run (HTTP status only).
        if (result.refreshFailed) throw new (require('./bid-desk/sam-gov').SamApiError)(result.refreshFailed);
      });
      if (lockRes?.skipped === true && lockRes.reason !== 'lease_held') {
        const { recordJobStart, recordJobEnd } = require('../utils/cron-lock');
        const startedAt = Date.now();
        const error = new Error(`bid-desk-sam run skipped: ${lockRes.reason || 'no_connection'}`);
        await recordJobStart('bid-desk-sam').catch(() => {});
        await recordJobEnd('bid-desk-sam', startedAt, error).catch(() => {});
        throw error;
      }
    } catch (err) {
      logger.error(`[bid-desk-sam] run failed: ${require('./bid-desk/sam-gov').safeError(err)}`);
    }
  }, { timezone: 'America/New_York' });

  // HOURLY 7:40 AM-6:40 PM ET — Bid Desk Charlotte County due dates:
  // Charlotte County's emailed notices carry no date, so an open Charlotte County bid with a bid number and no due date
  // reads it from the county's public bid list (one GET). The run first checks the database and calls the county only
  // while such a bid is waiting. A failed read is a failed run in job health and writes nothing. No AI call; it sends
  // nothing to anyone and rings no bell.
  cron.schedule('0 40 7-18 * * *', async () => {
    try {
      const lockRes = await runExclusive('bid-desk-charlotte', async () => {
        const result = await require('./bid-desk/charlotte-county').runCharlotteDates();
        if (result.filled > 0) logger.info(`[bid-desk-charlotte] ${result.filled} due date(s) filled`);
      });
      if (lockRes?.skipped === true && lockRes.reason !== 'lease_held') {
        const { recordJobStart, recordJobEnd } = require('../utils/cron-lock');
        const startedAt = Date.now();
        const error = new Error(`bid-desk-charlotte run skipped: ${lockRes.reason || 'no_connection'}`);
        await recordJobStart('bid-desk-charlotte').catch(() => {});
        await recordJobEnd('bid-desk-charlotte', startedAt, error).catch(() => {});
        throw error;
      }
    } catch (err) {
      logger.error(`[bid-desk-charlotte] run failed: ${require('./bid-desk/charlotte-county').safeError(err)}`);
    }
  }, { timezone: 'America/New_York' });

  // SMS intake and its shared-ledger follow-up run every five minutes.
  cron.schedule('0 */5 * * * *', async () => {
    if (!gateEnvValue('GATE_SMS_OPERATIONAL_ACTIONS')) return;
    try {
      await runSmsRecoveryTick();
    } catch {
      logger.error('[sms-operations] intake did not complete');
    }
    try {
      const { refreshSmsCommitments } = require('./sms-operational-actions');
      const lockRes = await runExclusive('sms-commitment-fulfillment', () => refreshSmsCommitments());
      if (lockRes?.skipped === true && lockRes.reason !== 'lease_held') {
        const { recordJobStart, recordJobEnd } = require('../utils/cron-lock');
        const startedAt = Date.now();
        const error = new Error(`SMS fulfillment tick skipped: ${lockRes.reason || 'no_connection'}`);
        await recordJobStart('sms-commitment-fulfillment').catch(() => {});
        await recordJobEnd('sms-commitment-fulfillment', startedAt, error).catch(() => {});
        throw error;
      }
    } catch {
      logger.error('[sms-operations] commitment watcher did not complete');
    }
  }, { timezone: 'America/New_York' });

  // Email intake and its own (simpler, non-watermarked) follow-up loop, same
  // five-minute cadence as the SMS lane above (comms-promises-plan-20260928.md
  // PR 1; coordinator correction #5, 2026-09-29).
  cron.schedule('0 */5 * * * *', async () => {
    if (!gateEnvValue('GATE_EMAIL_OPERATIONAL_ACTIONS')) return;
    try {
      const { runEmailOperationalActions } = require('./email-operational-actions');
      await runEmailOperationalActions();
    } catch {
      logger.error('[email-operations] intake did not complete');
    }
    try {
      const { refreshEmailCommitments } = require('./email-operational-actions');
      const lockRes = await runExclusive('email-commitment-fulfillment', () => refreshEmailCommitments());
      if (lockRes?.skipped === true && lockRes.reason !== 'lease_held') {
        const { recordJobStart, recordJobEnd } = require('../utils/cron-lock');
        const startedAt = Date.now();
        const error = new Error(`Email fulfillment tick skipped: ${lockRes.reason || 'no_connection'}`);
        await recordJobStart('email-commitment-fulfillment').catch(() => {});
        await recordJobEnd('email-commitment-fulfillment', startedAt, error).catch(() => {});
        throw error;
      }
    } catch {
      logger.error('[email-operations] commitment watcher did not complete');
    }
  }, { timezone: 'America/New_York' });

  // Promises kept by a booking for their promised slot whose proof lapsed
  // (visit cancelled/skipped/moved, call relinked) go back to Owed within
  // fifteen minutes on the commitments gate alone — the watchdog's own
  // cadence depends on other gates (slot-proof-reconciler.js).
  cron.schedule('0 */15 * * * *', async () => {
    try {
      const result = await require('./slot-proof-reconciler').runSlotProofReconciler();
      if (result?.skipped === true && result.reason !== 'gated_off' && result.reason !== 'lease_held') {
        const { recordJobStart, recordJobEnd } = require('../utils/cron-lock');
        const t0 = Date.now();
        await recordJobStart('slot-proof-reconciler').catch(() => {});
        await recordJobEnd('slot-proof-reconciler', t0, new Error(`tick skipped: ${result.reason || 'no_connection'}`)).catch(() => {});
        throw new Error(`Slot proof reconciler tick skipped: ${result.reason || 'no_connection'}`);
      }
      if (result?.reopened > 0) logger.info(`[slot-proof-reconciler] reopened=${result.reopened} of ${result.checked} call(s)`);
    } catch (err) {
      logger.error(`[slot-proof-reconciler] tick failed (${err.code || err.name || 'error'})`);
    }
  }, { timezone: 'America/New_York' });

  // Visit prep pest read recovery sweep (GATE_VISIT_PREP_READ_SWEEP, dark):
  // every 15 minutes retries a never-attempted 'none' read or a stop
  // reclassified to pest since an 'unsupported' verdict (never pending or
  // failed rows). The gate is checked BEFORE the cron lock, so off means no
  // query and no job_health write; runExclusive so a deploy overlap can't
  // double-spend the daily read cap on the same backlog.
  cron.schedule('0 */15 * * * *', async () => {
    try {
      if (!require('../config/feature-gates').visitPrepReadSweepLive()) return;
      const tickStartedAt = Date.now();
      const result = await runExclusive('visit-prep-read-sweep', () => require('./visit-prep-pest-read-sweep').sweepVisitPrepPestReads());
      // A tick that got no DB connection: record the miss through
      // recordMissedTick (writes only if this tick's window has no start or
      // success yet, so another replica's run and runExclusive's own record
      // are never overwritten or double-counted). lease_held is not a miss.
      if (result?.skipped && result.reason !== 'lease_held') {
        await recordMissedTick('visit-prep-read-sweep', tickStartedAt, `tick skipped: ${result.reason || 'no_connection'}`).catch(() => {});
        throw new Error(`Visit-prep read sweep tick skipped: ${result.reason || 'no_connection'}`);
      }
    } catch (err) {
      logger.error(`[visit-prep-read-sweep] tick failed (${err.code || err.name || 'error'})`);
    }
  }, { timezone: 'America/New_York' });

  // The same watchdog and persisted identities own reminders before and
  // after rollback. Cards add a five-minute cadence to the daily sweep.
  cron.schedule('0 */5 * * * *', async () => {
    if (!require('./callback-cards').enabled()) {
      // Cards off: the callback-spam reconcile keeps its five-minute cadence
      // on its own, gate or no gate (the reconciler itself gates only the
      // forward settlements; its correction half runs through a rollback), so
      // a lost settlement or correction never waits for the daily sweep.
      const { runExclusive, recordJobStart, recordJobEnd } = require('../utils/cron-lock');
      const t0 = Date.now();
      const lockRes = await runExclusive('callback-verdict-reconcile', () => require('./call-recording-processor').reconcileCorrectedCallbackVerdicts())
        .catch((err) => { logger.warn(`[callback-verdict-reconcile] tick failed: ${err.message}`); return null; });
      // runExclusive resolves { skipped, reason } instead of throwing: a
      // no_connection skip is a missed run and is recorded as a failed job,
      // like the adjacent ticks; a held lease is another pod's run.
      if (lockRes?.skipped === true && lockRes.reason !== 'lease_held') {
        await recordJobStart('callback-verdict-reconcile').catch(() => {});
        await recordJobEnd('callback-verdict-reconcile', t0, new Error(`tick skipped: ${lockRes.reason || 'no_connection'}`)).catch(() => {});
      }
      return;
    }
    try {
      const { runCallCommitmentsWatchdog } = require('./call-commitments-watchdog');
      const result = await runCallCommitmentsWatchdog();
      if (result?.skipped === true && result.reason !== 'gated_off' && result.reason !== 'lease_held') {
        const { recordJobStart, recordJobEnd } = require('../utils/cron-lock');
        const t0 = Date.now();
        await recordJobStart('call-commitments-watchdog').catch(() => {});
        await recordJobEnd('call-commitments-watchdog', t0, new Error(`tick skipped: ${result.reason || 'no_connection'}`)).catch(() => {});
        throw new Error(`Callback reminder tick skipped: ${result.reason || 'no_connection'}`);
      }
    } catch (err) {
      logger.error(`[callback-cards] tick failed (${err.code || err.name || 'error'})`);
    }
  }, { timezone: 'America/New_York' });

  // Neighborhood gate-code directory (PR 2): file every saved neighborhood
  // gate code under its property's neighborhood. Logs counts and error codes
  // only — never a code.
  cron.schedule('0 7,22,37,52 * * * *', async () => {
    const tickStartedAt = Date.now();
    try {
      // A pass in which any customer's filing or a conflict step (the count,
      // retiring an old bell) failed is reported to job health as failed.
      const lockRes = await runExclusive('neighborhood-gate-codes', async () => {
        const result = await require('./neighborhood-access').sweepSavedGateCodes();
        if (result?.customers) logger.info(`[neighborhood-access] sweep: ${JSON.stringify({ customers: result.customers, tally: result.tally, failed: result.failed, bellsFailed: result.bellsFailed, conflicts: result.conflicts })}`);
        if (result?.failed > 0) throw Object.assign(new Error(`${result.failed} gate-code filing(s) failed`), { code: 'GATE_CODE_FILINGS_FAILED' });
        if (result?.bellsFailed > 0) throw Object.assign(new Error(`${result.bellsFailed} gate-code conflict step(s) failed`), { code: 'GATE_CODE_BELLS_FAILED' });
        return result;
      });
      // No connection / lost lock session = no filing ran: a missed tick in
      // job health. 'lease_held' means a concurrent run is doing the work.
      if (lockRes?.skipped === true && lockRes.reason !== 'lease_held') {
        await recordMissedTick('neighborhood-gate-codes', tickStartedAt, `tick skipped: ${lockRes.reason || 'no_connection'}`).catch(() => {});
        throw Object.assign(new Error(`tick skipped: ${lockRes.reason || 'no_connection'}`), { code: 'TICK_SKIPPED' });
      }
    } catch (err) {
      logger.error(`[neighborhood-access] sweep tick failed (${err.code || err.name || 'error'})`);
    }
  }, { timezone: 'America/New_York' });

  // Access codes section (PR 2a): read inbound texts for gate, door, lockbox,
  // garage, call-box and pass codes and file each as a `found` row for the
  // office; needs GATE_ACCESS_CODES_SECTION_SINCE. runAccessCodeNet takes its own cron lock. Logs counts and error
  // codes only: never a code, a quote or a message body.
  cron.schedule('0 3,8,13,18,23,28,33,38,43,48,53,58 * * * *', async () => {
    const capture = require('./access-code-capture');
    const tickStartedAt = Date.now();
    try {
      const result = await capture.runAccessCodeNet();
      if (result?.read) logger.info(`[access-codes] sweep: ${JSON.stringify(result)}`);
      // No connection / lost lock session = nothing was read: a missed tick in
      // job health. 'lease_held' means a concurrent run is doing the work.
      if (result?.skipped === true && result.reason !== 'lease_held') {
        await recordMissedTick('access-code-net', tickStartedAt, `tick skipped: ${result.reason || 'no_connection'}`).catch(() => {});
        throw Object.assign(new Error(`tick skipped: ${result.reason || 'no_connection'}`), { code: 'TICK_SKIPPED' });
      }
    } catch (err) {
      logger.error(`[access-codes] sweep tick failed (${err.code || err.name || 'error'})${err.tally ? ` ${JSON.stringify(err.tally)}` : ''}`);
    }
  }, { timezone: 'America/New_York' });

  // The found-codes bell (owner ruling 2026-10-24): one standing admin row for
  // the codes waiting on Customers → Gate codes, 90 seconds after each sweep
  // tick so a code the sweep just filed is listed. It rings when a code joins,
  // refreshes quietly when one leaves and closes itself when none wait. No cron lease: the
  // sync holds the row's own advisory lock in one transaction (one pooled
  // connection). Logs the outcome and count only, never a code.
  cron.schedule('30 4,9,14,19,24,29,34,39,44,49,54,59 * * * *', async () => {
    try {
      const result = await require('./access-code-found-bell').syncFoundCodesBell();
      if (!['unchanged', 'clear'].includes(result?.outcome)) logger.info(`[access-codes] found bell: ${result?.outcome} (${result?.count ?? 0})`);
    } catch (err) {
      logger.error(`[access-codes] found bell failed (${err.code || err.name || 'error'})`);
    }
  }, { timezone: 'America/New_York' });

  // EVERY 15 MIN — the new-referral bell (owner 2026-10-29 "ok go"): one admin row per card waiting in
  // Referrals → Queue, with Confirm / Not a referral buttons; a row whose card was answered or left the list
  // closes. The lease keeps one sweep at a time;
  // each card's row is written under its own advisory lock. Logs counts only, never a name.
  cron.schedule('12,27,42,57 * * * *', async () => {
    try {
      const result = await runExclusive('referral-inbound-bell', () => require('./referral-inbound-bell').syncReferralInboundBells());
      if (result && (result.raised || result.closed || result.failed)) logger.info(`[referral-inbound-bell] ${JSON.stringify(result)}`);
    } catch (err) {
      logger.error(`[referral-inbound-bell] sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // Keep the existing daily call watchdog independent of timer latency.
  cron.schedule('0 */5 * * * *', async () => {
    if (require('./reschedule-link-promises').mode() === 'off') return;
    try {
      const { runExclusive } = require('../utils/cron-lock');
      const result = await runExclusive('reschedule-link-promises', () => require('./reschedule-link-promises').sweep());
      if (result?.skipped && result.reason !== 'lease_held') {
        const { recordJobStart, recordJobEnd } = require('../utils/cron-lock');
        const startedAt = Date.now();
        const error = new Error(`Promised-link tick skipped: ${result.reason || 'no_connection'}`);
        await recordJobStart('reschedule-link-promises').catch(() => {});
        await recordJobEnd('reschedule-link-promises', startedAt, error).catch(() => {});
        throw error;
      }
    } catch (err) {
      logger.error(`[reschedule-link-promises] tick failed (${err.code || err.name || 'error'})`);
    }
  }, { timezone: 'America/New_York' });

  // Automatic booking-link text after a call (GATE_CALL_BOOKING_LINK_TEXT) —
  // same 5-minute cadence as reschedule-link-promises: stages newly-extracted
  // calls and dispatches whatever 2-hour/8am-ET delay has elapsed.
  cron.schedule('0 */5 * * * *', async () => {
    // codex round-3 P2: no top-level gate return here — sweep() itself
    // still runs (and still gates staging/dispatch internally) with the
    // gate off, because it also owns the manual-send consultation-link
    // attempt row housekeeping, which must not depend on this gate.
    try {
      const { runExclusive } = require('../utils/cron-lock');
      const result = await runExclusive('call-booking-link-text', () => callBookingLinkText.sweep());
      if (result?.skipped && result.reason !== 'lease_held') {
        const { recordJobStart, recordJobEnd } = require('../utils/cron-lock');
        const startedAt = Date.now();
        const error = new Error(`Booking-link text tick skipped: ${result.reason || 'no_connection'}`);
        await recordJobStart('call-booking-link-text').catch(() => {});
        await recordJobEnd('call-booking-link-text', startedAt, error).catch(() => {});
        throw error;
      }
    } catch (err) {
      logger.error(`[call-booking-link-text] tick failed (${err.code || err.name || 'error'})`);
    }
  }, { timezone: 'America/New_York' });

  // Record-only check for the after-call estimate text: for each call whose caller said yes to an
  // estimate Waves had sent, writes whether that text WOULD go (call_log.metadata.call_estimate_link_shadow).
  // Sends nothing, no gate. Same 5-minute cadence as the booking-link text above. Loaded inside the tick:
  // unlike call-booking-link-text it keeps no boot-time anchor, so nothing needs it at process start.
  cron.schedule('0 */5 * * * *', async () => {
    try {
      const { runExclusive } = require('../utils/cron-lock');
      const result = await runExclusive('call-estimate-link-shadow', () => require('./call-estimate-link-shadow').sweep());
      if (result?.skipped && result.reason !== 'lease_held') {
        const { recordJobStart, recordJobEnd } = require('../utils/cron-lock');
        const startedAt = Date.now();
        const error = new Error(`Estimate-link check tick skipped: ${result.reason || 'no_connection'}`);
        await recordJobStart('call-estimate-link-shadow').catch(() => {});
        await recordJobEnd('call-estimate-link-shadow', startedAt, error).catch(() => {});
        throw error;
      }
    } catch (err) {
      logger.error(`[call-estimate-link-shadow] tick failed (${err.code || err.name || 'error'})`);
    }
  }, { timezone: 'America/New_York' });

  // Call sound check (GATE_CALL_SOUND_CHECK, dark): a model listens to each newly
  // processed call recording and saves notes on the call. Every listen is a
  // paid Gemini call; services/call-sound-check.js holds the daily cap. Its own
  // tick and lock, apart from the 5-minute recordings tick, so a slow model
  // call never delays transcription. Gate off = the tick returns before any
  // lock or query.
  cron.schedule('30 3,8,13,18,23,28,33,38,43,48,53,58 * * * *', async () => {
    if (!require('../config/feature-gates').callSoundCheckLive()) return;
    try {
      const { runExclusive } = require('../utils/cron-lock');
      await runExclusive('call-sound-check', () => require('./call-sound-check').runCallSoundCheck());
    } catch (err) {
      logger.error(`[call-sound-check] tick failed: ${String(err.message).slice(0, 200)}`);
    }
  }, { timezone: 'America/New_York' });

  // While the follow-up pager is live, the overdue watchdog takes each
  // promise over once it ages off the pager's 24-hour list. With callback
  // cards on it already runs every 5 minutes; with cards off its cadence is
  // daily, so it also runs — unmodified — once an hour, keeping that handoff
  // gap under an hour (its bells dedupe per promise per ET day).
  cron.schedule('0 25 * * * *', async () => {
    const { isEnabled } = require('../config/feature-gates');
    if (!isEnabled('followupSlaAlerts') || require('./callback-cards').enabled()) return;
    try {
      const { runCallCommitmentsWatchdog } = require('./call-commitments-watchdog');
      const result = await runCallCommitmentsWatchdog();
      if (result?.skipped && result.reason !== 'gated_off' && result.reason !== 'lease_held') {
        const { recordJobStart, recordJobEnd } = require('../utils/cron-lock');
        const t0 = Date.now();
        await recordJobStart('call-commitments-watchdog').catch(() => {});
        await recordJobEnd('call-commitments-watchdog', t0, new Error(`tick skipped: ${result.reason || 'no_connection'}`)).catch(() => {});
        throw new Error(`Hourly overdue-promise tick skipped: ${result.reason || 'no_connection'}`);
      }
    } catch (err) {
      logger.error(`[followup-sla] hourly watchdog tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // One-hour follow-up pager: every 15 minutes through the 8 AM–8 PM ET
  // window (the 8:00–8:45 PM ticks catch deadlines that land at the close).
  cron.schedule('0 */15 8-20 * * *', async () => {
    try {
      const { runFollowUpSlaWatcher } = require('./followup-sla-watcher');
      const result = await runFollowUpSlaWatcher();
      // A skip before runExclusive's own bookkeeping (no_connection: pool
      // exhausted) is a MISSED tick and job_health must say so, as the
      // adjacent commitment watchers record it.
      if (result?.skipped && result.reason !== 'gated_off' && result.reason !== 'lease_held') {
        const { recordJobStart, recordJobEnd } = require('../utils/cron-lock');
        const t0 = Date.now();
        await recordJobStart('followup-sla-watcher').catch(() => {});
        await recordJobEnd('followup-sla-watcher', t0, new Error(`tick skipped: ${result.reason || 'no_connection'}`)).catch(() => {});
        throw new Error(`Follow-up pager tick skipped: ${result.reason || 'no_connection'}`);
      }
    } catch (err) {
      logger.error(`[followup-sla] tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // 15-min Speed-to-Lead bell + unsent-draft settle + Mon-Sat 8:35 AM untouched-leads bell ($0, no comms).
  cron.schedule('0 */5 8-20 * * *', async () => {
    try {
      await runExclusive('lead-speed-sla-alarm', async () => {
        const { runLeadSpeedSlaAlarm, settleUnsentDraftQuotesAlarm } = require('./lead-quote-sla-alarms');
        await runLeadSpeedSlaAlarm();
        await settleUnsentDraftQuotesAlarm();
        await require('./untouched-leads-morning-bell').runUntouchedLeadsMorningBellIfDue();
      });
    } catch (err) { logger.error(`[lead-speed-sla] tick failed (${err?.code || err?.name || 'error'})`); }
  }, { timezone: 'America/New_York' });

  // 5:30 PM ET daily end-of-shift internal bell for recent unsent draft quotes.
  // Zero external APIs, zero customer comms.
  cron.schedule('0 30 17 * * *', async () => {
    try {
      await runExclusive('unsent-draft-quotes-alarm', async () => {
        const { runUnsentDraftQuotesAlarm } = require('./lead-quote-sla-alarms');
        await runUnsentDraftQuotesAlarm();
      });
    } catch (err) {
      logger.error(`[unsent-draft-quotes] tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  cron.schedule('0 20 7 * * *', async () => {
    try {
      const { runCallCommitmentsWatchdog } = require('./call-commitments-watchdog');
      const result = await runCallCommitmentsWatchdog();
      // gated_off is the expected no-op and lease_held is a peer running
      // the day's tick; anything else (no_connection: pool exhausted) is a
      // MISSED daily run and job_health must say so — the skip path returns
      // before runExclusive's own bookkeeping (same rule as the
      // promised-estimate watcher above).
      if (result?.skipped && result.reason !== 'gated_off' && result.reason !== 'lease_held') {
        const { recordJobStart, recordJobEnd } = require('../utils/cron-lock');
        const t0 = Date.now();
        await recordJobStart('call-commitments-watchdog').catch(() => {});
        await recordJobEnd('call-commitments-watchdog', t0, new Error(`tick skipped: ${result.reason || 'no_connection'}`)).catch(() => {});
        throw new Error(`call-commitments watchdog tick skipped: ${result.reason || 'no_connection'}`);
      }
      if (!result.skipped && (result.overdue > 0 || result.alerted > 0)) {
        logger.warn(`[call-commitments-watchdog] scanned=${result.scanned} overdue=${result.overdue} alerted=${result.alerted}${result.aggregate ? ' (aggregate)' : ''}${result.unannounced ? ` unannounced=${result.unannounced}` : ''}`);
      }
    } catch (err) {
      logger.error(`Call-commitments watchdog tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // Autopay texts that actually went out (kill: AUTOPAY_SMS_DIGEST_DISABLED=1)
  // — 9:41am + 10:41am ET, after the 8:00 charge, 9:00 pre-charge, 9:17
  // card-expiry and 10:07 retry jobs. Marker-based window, so the second
  // tick is a no-op unless new texts landed. FIX: when any recipient is not
  // a monthly member (the 2026-08-29 incident shape), FYI: otherwise.
  for (const expr of ['30 41 9 * * *', '30 41 10 * * *']) {
    cron.schedule(expr, async () => {
      try {
        const lockRes = await runExclusive('autopay-sms-digest', async () => {
          const { runAutopaySmsDigest } = require('./autopay-sms-digest');
          const result = await runAutopaySmsDigest();
          logger.info(`[autopay-sms-digest] cron run: ${JSON.stringify({ sent: result.sent || false, skipped: result.skipped || null, count: result.count || 0, mismatches: result.mismatches || 0 })}`);
          if (result?.skipped === 'query_failed' || result?.error
              || result?.skipped === 'unconfigured' || result?.skipped === 'recipient') {
            throw new Error(`autopay SMS digest did not complete (${result.skipped || 'send_failed'})`);
          }
        });
        if (lockRes && lockRes.skipped && lockRes.reason !== 'lease_held') {
          const { recordJobStart, recordJobEnd } = require('../utils/cron-lock');
          const t0 = Date.now();
          await recordJobStart('autopay-sms-digest').catch(() => {});
          await recordJobEnd('autopay-sms-digest', t0, new Error(`tick skipped: ${lockRes.reason || 'no_connection'}`)).catch(() => {});
          throw new Error(`autopay SMS digest tick skipped: ${lockRes.reason || 'no_connection'}`);
        }
      } catch (err) {
        logger.error(`Autopay SMS digest failed: ${err.message}`);
      }
    }, { timezone: 'America/New_York' });
  }

  // Stripe webhook events the app failed to apply (ledger rows with error /
  // abandoned claims in the last 48h — the lookback deliberately exceeds
  // the daily interval + in-flight grace windows) plus Stripe-side delivery
  // failures reconciled against the local ledger
  // (kill: STRIPE_WEBHOOK_HEALTH_DISABLED=1) — daily 7:04am ET. Without
  // this, dead events sit silently until the 3:30am 90-day purge erases
  // them (2026-08-07 infra audit). A check that cannot complete must land
  // in job_health as failed, never swallowed — hence the throws below.
  cron.schedule('30 4 7 * * *', async () => {
    try {
      const lockRes = await runExclusive('stripe-webhook-health', async () => {
        const { runStripeWebhookHealthCheck } = require('./stripe-webhook-health');
        const result = await runStripeWebhookHealthCheck();
        logger.info(`[stripe-webhook-health] cron run: ${JSON.stringify({ raised: result.raised || false, skipped: result.skipped || null, count: result.count || 0, stripeSide: result.stripeFailureCount || 0 })}`);
        // Delivery-BLOCKING skips count as failures; expected skips
        // (nothing_found / disabled) stay healthy. A failed
        // Stripe-side probe or ledger query fails the run even when the
        // alert was raised — the check did not fully complete.
        if (result?.skipped === 'query_failed' || result?.error
            || result?.skipped === 'stripe_check_failed'
            || result?.stripeCheckError || result?.ledgerCheckError) {
          const reason = result.skipped
            || (result.ledgerCheckError ? 'ledger_check_failed' : null)
            || (result.stripeCheckError ? 'stripe_check_failed' : null)
            || 'send_failed';
          throw new Error(`stripe-webhook-health check did not complete (${reason})`);
        }
      });
      // A pool-exhausted tick returns {skipped} instead of throwing —
      // surface it so job_health records the missed daily run (same
      // contract as the sibling watchers above).
      if (lockRes && lockRes.skipped && lockRes.reason !== 'lease_held') {
        // lease_held = another instance is running this check (deploy
        // overlap) — that IS the daily run, not a miss.
        const { recordJobStart, recordJobEnd } = require('../utils/cron-lock');
        const t0 = Date.now();
        await recordJobStart('stripe-webhook-health').catch(() => {});
        await recordJobEnd('stripe-webhook-health', t0, new Error(`tick skipped: ${lockRes.reason || 'no_connection'}`)).catch(() => {});
        throw new Error(`stripe-webhook-health tick skipped: ${lockRes.reason || 'no_connection'}`);
      }
    } catch (err) {
      logger.error(`Stripe webhook health check failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // Today's unworked callbacks / follow-ups / unanswered texts (kill:
  // UNWORKED_COMMS_WATCHER_DISABLED=1) — daily 6:17pm ET, after the 6:00pm
  // missed-appointment check and before the 6:40pm stale-visit sweep.
  cron.schedule('30 17 18 * * *', async () => {
    try {
      const lockRes = await runExclusive('unworked-comms-eod', async () => {
        const { runUnworkedCommsWatcher } = require('./unworked-comms-watcher');
        const result = await runUnworkedCommsWatcher();
        logger.info(`[unworked-comms] cron run: ${JSON.stringify({ sent: result.sent || false, skipped: result.skipped || null, total: result.total || 0 })}`);
        if (result?.skipped === 'query_failed' || result?.error
            || result?.skipped === 'unconfigured' || result?.skipped === 'recipient') {
          throw new Error(`unworked-comms watcher did not complete (${result.skipped || 'send_failed'})`);
        }
      });
      // A pool-exhausted tick returns {skipped} instead of throwing —
      // surface it so job_health records the missed daily run (codex r16).
      if (lockRes && lockRes.skipped && lockRes.reason !== 'lease_held') {
        // lease_held = another instance is running this watcher (deploy
        // overlap) — that IS the daily run, not a miss (codex r18).
        // job_health must record the missed daily run (codex r17) — the
        // skip path returns before runExclusive's own bookkeeping.
        const { recordJobStart, recordJobEnd } = require('../utils/cron-lock');
        const t0 = Date.now();
        await recordJobStart('unworked-comms-eod').catch(() => {});
        await recordJobEnd('unworked-comms-eod', t0, new Error(`tick skipped: ${lockRes.reason || 'no_connection'}`)).catch(() => {});
        throw new Error(`unworked-comms watcher tick skipped: ${lockRes.reason || 'no_connection'}`);
      }
    } catch (err) {
      logger.error(`Unworked-comms watcher failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // WEEKLY NEWSLETTER INACTIVITY SUNSET (gated: GATE_NEWSLETTER_SUNSET)
  // Monday 7:30am ET — flags subscribers with 90+ days of zero opens/clicks
  // across 6+ delivered campaigns, parks ONE win-back draft for the owner to
  // send, and suppresses (status='inactive') non-responders 30 days after the
  // win-back delivers. Never sends email itself. The gate check lives INSIDE
  // runNewsletterSunset, so the off state is a cheap no-op.
  // =========================================================================
  cron.schedule('30 7 * * 1', async () => {
    try {
      // runExclusive: read-then-act (flag writes + a single draft insert) —
      // a deploy overlap must not double-flag or park two drafts.
      await runExclusive('newsletter-sunset', async () => {
        const { runNewsletterSunset } = require('./newsletter-sunset');
        const result = await runNewsletterSunset();
        if (!result?.skipped) logger.info(`[newsletter-sunset] cron run: ${JSON.stringify(result)}`);
      });
    } catch (err) {
      logger.error(`Weekly newsletter sunset failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // NEWSLETTER GMAIL CHECK (owner 2026-11-22; no gate: reads only, emails no one)
  // Every hour at :23. For each issue that went out 50 to 72 hours ago, it
  // compares how many delivered copies Gmail readers opened with all other
  // readers, and raises one admin alert per issue when Gmail is far behind
  // (Gmail sends no spam reports, so no other check sees a Gmail spam
  // placement). The rule lives in newsletter-gmail-check.js.
  // =========================================================================
  cron.schedule('23 * * * *', async () => {
    try {
      // runExclusive: a deploy overlap must not judge the same issue twice at once.
      await runExclusive('newsletter-gmail-check', () => require('./newsletter-gmail-check').runNewsletterGmailCheck());
    } catch (err) {
      logger.error(`[newsletter-gmail-check] tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // WEEKLY BACKLINK PROFILE → ASTRO sameAs SYNC (gated: cronJobs AND backlinkProfileSync)
  // Opens a PR adding verifier-confirmed (status='live') directory/citation/social
  // profile URLs from seo_link_prospects to the marketing site's
  // entity-profiles.auto.json (Organization sameAs). Never auto-merges. Mon 9:00am ET.
  // =========================================================================
  cron.schedule('0 9 * * 1', async () => {
    if (!isEnabled('backlinkProfileSync')) return;
    logger.info('Running: Backlink profile → astro sameAs sync');
    try {
      // runExclusive: a single PR per run — a deploy overlap must not open duplicates.
      await runExclusive('backlink-profile-astro-sync', async () => {
        const { syncProfilesToAstro } = require('./backlink-profile-astro-sync');
        const result = await syncProfilesToAstro({ dryRun: process.env.BACKLINK_SYNC_DRY_RUN === 'true' });
        logger.info(`[backlink-sync] cron run: ${JSON.stringify(result)}`);
      });
    } catch (err) {
      logger.error(`Backlink profile sync failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // WEEKLY GEO-GRID MAP-PACK SCAN (gated: cronJobs AND geoGridTracking)
  // Sweeps an N×N grid of pins per office for the map-pack rank of core keywords.
  // PAY-PER-CALL DataForSEO — opt-in via GATE_GEO_GRID. Sunday 4:00am ET.
  // =========================================================================
  cron.schedule('0 4 * * 0', async () => {
    if (!isEnabled('geoGridTracking')) return;
    logger.info('Running: Weekly geo-grid map-pack scan');
    try {
      // runScan() self-serializes via runExclusive('geo-grid-scan') — covers the
      // cron, the manual /run trigger, and deploy overlaps in one place.
      const { runScan } = require('./seo/geo-grid-tracker');
      const result = await runScan();
      logger.info(`[geo-grid] cron run: ${JSON.stringify(result)}`);
    } catch (err) {
      logger.error(`Geo-grid scan failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // SEO COMMAND CENTER CRONS (gated behind GATE_SEO_INTELLIGENCE)
  // =========================================================================

  // DAILY 2AM — Rank tracking (priority 1 daily, all on Sunday)
  cron.schedule('0 2 * * *', async () => {
    if (!isEnabled('seoIntelligence')) return;
    logger.info('Running: SEO rank tracking');
    try {
      const RankTracker = require('./seo/rank-tracker');
      await RankTracker.trackRanks();
    } catch (err) { logger.error(`Rank tracking failed: ${err.message}`); }
  }, { timezone: 'America/New_York' });

  // DAILY 2:30AM — AI Overview check (top 20 keywords)
  cron.schedule('30 2 * * *', async () => {
    if (!isEnabled('seoIntelligence')) return;
    logger.info('Running: AI Overview tracking');
    try {
      const AIOverviewTracker = require('./seo/ai-overview-tracker');
      await AIOverviewTracker.trackDaily();
    } catch (err) { logger.error(`AI Overview tracking failed: ${err.message}`); }
  }, { timezone: 'America/New_York' });

  // DAILY 3:00AM — LLM mention probe (ChatGPT/Gemini/Claude/AI Overview)
  cron.schedule('0 3 * * *', async () => {
    if (!isEnabled('seoIntelligence')) return;
    logger.info('Running: LLM mention probe');
    try {
      const prober = require('./seo/llm-mention-prober');
      await prober.runDaily();
    } catch (err) { logger.error(`LLM mention probe failed: ${err.message}`); }
  }, { timezone: 'America/New_York' });

  // DAILY 3:40AM + 3:00PM — AI Overview pinned-query captures (desktop +
  // mobile, full overview text). No pinned query = no DataForSEO call. Paid
  // job, so runExclusive keeps a deploy overlap from double-capturing.
  for (const [cronExpr, pass] of [['40 3 * * *', 'am'], ['0 15 * * *', 'pm']]) {
    cron.schedule(cronExpr, async () => {
      if (!isEnabled('seoIntelligence')) return;
      logger.info(`Running: AI Overview pinned captures (${pass})`);
      try {
        await runExclusive(`aio-pinned-capture-${pass}`, async () => {
          const { runPinnedCaptures } = require('./seo/aio-pinned-capture');
          await runPinnedCaptures({ pass });
        });
      } catch (err) { logger.error(`AI Overview pinned captures (${pass}) failed: ${err.message}`); }
    }, { timezone: 'America/New_York' });
  }

  // EVERY 10 MIN — AI Overview gap sweep: when a sweep run is open, make the
  // next chunk of mobile SERP checks. The open-run check is one cheap read, so
  // an idle tick takes no lock and makes no DataForSEO call. The run's own
  // max_cost_usd stops it. A run is started by an admin (POST
  // /api/admin/seo/aio-sweep) or by the monthly job below.
  cron.schedule('*/10 * * * *', async () => {
    if (!isEnabled('seoIntelligence')) return;
    try {
      const open = await db('seo_aio_sweep_runs').where({ status: 'open' }).first('id');
      if (!open) return;
      await runExclusive('aio-gap-sweep', async () => {
        const { processSweepChunk } = require('./seo/aio-gap-sweep');
        await processSweepChunk();
      });
    } catch (err) { logger.error(`AI Overview gap sweep chunk failed: ${err.message}`); }
  }, { timezone: 'America/New_York' });

  // MONTHLY, 2ND 4:10 AM ET — start the AI Overview gap sweep. Dark: only when
  // GATE_AIO_GAP_SWEEP_MONTHLY is exactly 'true'. startSweep refuses while a
  // run is still open.
  cron.schedule('10 4 2 * *', async () => {
    if (!isEnabled('seoIntelligence') || !aioGapSweepMonthlyLive()) return;
    logger.info('Running: AI Overview gap sweep (monthly start)');
    try {
      await runExclusive('aio-gap-sweep-start', async () => {
        const { startSweep } = require('./seo/aio-gap-sweep');
        await startSweep({ trigger: 'monthly' });
      });
    } catch (err) { logger.error(`AI Overview gap sweep monthly start failed: ${err.message}`); }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // MONTHLY, 1ST–7TH 6:20 AM ET — Annual rate review ranking batch (plan
  // annual-rate-review-2026-09-30 step 2). On the 1st it ranks every active
  // plan line whose anniversary falls 35–65 days out into
  // rate_review_snapshots and emails ONE ACT:/OK: summary to contact@
  // (services/rate-review.js); days 2–7 are the idempotent RETRY of that
  // digest — an emailed batch is skipped before any query, an unsent one is
  // rebuilt inside its stored window and sent (a delivery failure is thrown
  // so job_health records it). Dark behind GATE_RATE_REVIEW — rateReviewLive()
  // is read BEFORE the cron lock, so off = no query, no write, no email.
  // Writes rankings only: never a rate, never a customer message. After the
  // 6:05 MRR snapshot and before the 8 AM dues run. runExclusive: a deploy-
  // overlap tick must not build and email the same batch twice (the batch
  // row's email_sent_at is the second guard).
  // =========================================================================
  cron.schedule('20 6 1-7 * *', async () => {
    const { rateReviewLive } = require('../config/feature-gates');
    if (!rateReviewLive()) return;
    logger.info('Running: rate review monthly batch');
    try {
      await runExclusive('rate-review-monthly', async () => {
        const { runMonthlyRateReview } = require('./rate-review');
        const result = await runMonthlyRateReview();
        logger.info(`[rate-review] monthly tick: ${result.skipped ? `skipped (${result.skipped})` : `${result.rows} rows, emailed=${result.emailed}`}`);
      });
    } catch (err) { logger.error(`Rate review monthly batch failed: ${err.message}`); }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 3:10 AM ET — Annual rate review APPLY (plan annual-rate-review-
  // 2026-09-30 step 3, services/rate-review-apply.js). Writes the noticed
  // rate on its effective date for every rate-review notice the comms lane
  // has SENT: per-application visits + fee + ledger slice, monthly dues +
  // slice, or the prepaid term's successor amount — one transaction per
  // notice, holds recorded and belled, never a customer message. Dark behind
  // GATE_RATE_REVIEW — rateReviewLive() is read BEFORE the cron lock, so off
  // = no query, no write (customers keep the lower rate: the safe direction
  // of the kill switch). Before the 6:05 MRR snapshot and the 8 AM dues run,
  // so a dues day on the effective date bills the new rate. runExclusive: a
  // deploy-overlap tick must not apply the same night twice (applied_at
  // under the notice row lock is the second guard).
  // =========================================================================
  cron.schedule('10 3 * * *', async () => {
    const { rateReviewLive } = require('../config/feature-gates');
    if (!rateReviewLive()) return;
    logger.info('Running: rate review nightly apply');
    try {
      await runExclusive('rate-review-apply', async () => {
        const { applyDueRateChanges } = require('./rate-review-apply');
        const result = await applyDueRateChanges();
        logger.info(`[rate-review-apply] nightly tick: ${result.reason ? `skipped (${result.reason})` : `${result.due} due, ${result.applied} applied, ${result.held} held`}`);
      });
    } catch (err) { logger.error(`Rate review nightly apply failed: ${err.message}`); }
  }, { timezone: 'America/New_York' });

  // MONTHLY (1st, 4AM) — Competitor keyword gap mining. Pulls tracked
  // competitors' ranked keywords from DataForSEO Labs, diffs against our
  // rankings + live sitemap, enqueues blog gaps the GSC/AEO miners
  // structurally can't see (zero-footprint topics). ~$1.30/run.
  // Monthly matches the queue's 30-day row expiry — on the original
  // quarterly cadence, 96 of 157 mined rows expired unclaimed during the
  // 60-day dead window between shelf life and the next revival re-mine.
  // runExclusive: the Labs pulls cost real money — never double-run.
  cron.schedule('0 4 1 * *', async () => {
    if (!isEnabled('seoIntelligence')) return;
    logger.info('Running: Competitor keyword gap mining (monthly)');
    try {
      await runExclusive('competitor-gap-miner', async () => {
        const miner = require('./seo/competitor-gap-miner');
        await miner.mineAll();
      });
    } catch (err) { logger.error(`Competitor gap mining failed: ${err.message}`); }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // WEEKLY SUNDAY 4:30AM — Terminate stale outreach rows for soft-deleted
  // customers. The cron-side deleted_at filters only SKIP these rows, and
  // the terminal pre-passes only catch rows as they come due — anything
  // armed before a customer was archived (or before those guards shipped)
  // sits pending forever and would fire stale if the customer is restored.
  // =========================================================================
  cron.schedule('30 4 * * 0', async () => {
    logger.info('Running: deleted-customer outreach row cleanup');
    try {
      await runExclusive('deleted-customer-row-cleanup', async () => {
        const deletedCustomers = db('customers').select('id').whereNotNull('deleted_at');

        const reminders = await db('appointment_reminders')
          .where({ cancelled: false })
          .whereIn('customer_id', deletedCustomers.clone())
          .update({ cancelled: true, updated_at: new Date() });

        const reviews = await db('review_requests')
          .where({ status: 'pending' })
          .whereIn('customer_id', deletedCustomers.clone())
          .update({ status: 'suppressed' });

        const followups = await db('invoice_followup_sequences')
          .whereIn('status', ['active', 'autopay_hold'])
          .whereIn('customer_id', deletedCustomers.clone())
          .update({ status: 'paused', next_touch_at: null, updated_at: new Date() });

        if (reminders || reviews || followups) {
          logger.info(`[deleted-cleanup] Terminated stale rows for archived customers: ${reminders} reminder(s), ${reviews} review request(s), ${followups} invoice follow-up sequence(s)`);
        }
      });
    } catch (err) {
      logger.error(`Deleted-customer row cleanup failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // WEEKLY SUNDAY 3:30AM — Backlink scan
  cron.schedule('30 3 * * 0', async () => {
    if (!isEnabled('seoIntelligence')) return;
    logger.info('Running: Backlink scan');
    try {
      const BacklinkMonitor = require('./seo/backlink-monitor');
      // snapshot:true — the trend/velocity cards read seo_backlink_snapshots;
      // before this the snapshot only advanced on the manual Scan button or a
      // GSC import. Taken inside the scan's exclusive section, complete scans only.
      const r = await BacklinkMonitor.scan({ snapshot: true });
      if (r && r.snapshotOk === false) logger.error(`Backlink scan: snapshot NOT taken — ${r.snapshotError}`);
    } catch (err) { logger.error(`Backlink scan failed: ${err.message}`); }
  }, { timezone: 'America/New_York' });

  // HOURLY :40 — Link intake resolver sweep (§3.4d): pending references
  // (shortener links, post URLs) → hosts via the SSRF-pinned resolver. Claims
  // FOR UPDATE SKIP LOCKED, so overlapping ticks/instances are safe without a
  // cron lock. No credits spent, no communications.
  cron.schedule('40 * * * *', async () => {
    try {
      const r = await require('./seo/link-registry-intake').resolveIntakeItems(db, { limit: 50 });
      if (r.claimed) logger.info(`[link-intake] resolver sweep: claimed ${r.claimed} resolved ${r.resolved} unresolved ${r.unresolved} dropped ${r.dropped} parked ${r.parked} errors ${r.errors.length}`);
    } catch (err) { logger.error(`Link intake resolver sweep failed: ${err.message}`); }
  }, { timezone: 'America/New_York' });

  // HOURLY :20 — Link path investigator sweep (Manager v2 step 3, plan §5):
  // ≤8 SSRF-pinned fetches + ONE WORKHORSE call per domain, batch-capped
  // (LINK_INVESTIGATOR_BATCH, default 50). Gated by GATE_LINK_INVESTIGATOR
  // inside the service (a dark gate makes this tick a selection-only no-op);
  // its own session lock ('link-path-investigator') skips overlapping runs.
  // Investigation only — never sends, pays, or leases work.
  cron.schedule('20 * * * *', async () => {
    try {
      const r = await require('./seo/link-path-investigator').investigatePaths(db);
      if (!r.gated && r.selected) logger.info(`[link-investigator] sweep: ${r.skipped ? `SKIPPED (${r.skipped}) ` : ''}selected ${r.selected} investigated ${r.investigated} (qualified ${r.qualified} watching ${r.watching} not_reproducible ${r.notReproducible} refreshes ${r.pathRefreshes}) paths ${r.pathsWritten} failed ${r.failed.length} fetches ${r.fetches} llm ${r.llmCalls}`);
    } catch (err) { logger.error(`Link path investigator sweep failed: ${err.message}`); }
  }, { timezone: 'America/New_York' });

  // NIGHTLY 3:35AM — Link authority bridge (Manager v2 step 4, plan §6.3):
  // every qualified domain with a best path + every stale authority row →
  // placements, §6.3 decisions, awaiting_owner parks, one bell per run.
  // Gated by GATE_LINK_AUTHORITY inside the service (dark ⇒ selection-only
  // no-op); its own session lock ('link-authority-bridge') skips overlaps.
  // Decides only — never leases, sends, or spends.
  cron.schedule('35 3 * * *', async () => {
    try {
      // the nightly is the ONE caller that auto-sends what it authorized (plan §6.4) — admin jobs and owner clicks never do
      const r = await require('./seo/link-authority-bridge').runAuthorityBridge(db, { autoSend: true });
      if (!r.gated && r.selected) logger.info(`[link-authority] bridge: ${r.skipped ? `SKIPPED (${r.skipped}) ` : ''}selected ${r.selected} decided ${r.decided} placements ${r.placementsCreated} rows ${r.rowsWritten} redecided ${r.redecided} ended ${r.ended} parked ${r.parked} released ${r.released} approvals_invalidated ${r.invalidatedApprovals} aggregate ${r.aggregateChanges} errors ${r.errors.length}${r.autoSend ? ` auto_sent ${r.autoSend.sent}/${r.autoSend.attempted}` : ''}`);
    } catch (err) { logger.error(`Link authority bridge failed: ${err.message}`); }
  }, { timezone: 'America/New_York' });

  // DAILY 3:50AM — Silent-conversation closure (plan §13 / §3.3): a contacted
  // send-first placement whose pitch + follow-up are terminal and whose Gmail
  // thread has stayed silent 45 ET days past the last send is stamped
  // conversation_closed_at, releasing its inbox for a later placement. Reads
  // the thread first — a reply keeps the conversation open (the owner's).
  // Under the outreach gate: only the outreach lane needs the inbox back.
  // runExclusive: the sweep's batch (oldest-checked first) and its Gmail-read
  // bound are per RUN — two pods or a deploy overlap would each read the same
  // threads (the per-domain lock serializes a row, it does not dedupe the read).
  cron.schedule('50 3 * * *', async () => {
    if (!isEnabled('linkProspectOutreach')) return;
    try {
      await runExclusive('link-conversation-closure', () => require('./seo/link-prospect-outreach').closeSilentConversations());
    } catch (err) { logger.error(`Link conversation closure failed: ${err.message}`); }
  }, { timezone: 'America/New_York' });

  // WEEKLY SUNDAY 4:10AM — Registry feeders, after the 3:30 backlink scan (§4):
  // existing-profile baseline (idempotent) → competitor-gap ingestion →
  // ai_citation discovery (AEO answer-engine citations, gated by
  // GATE_SEO_INTELLIGENCE inside the service — DISCOVERY NEVER GRANTS
  // AUTHORITY: see link-authority-policy.js) → enrich (DataForSEO, gated by
  // GATE_SEO_INTELLIGENCE inside the service). Services are called directly —
  // never the admin HTTP route. The feeders consume seo_backlinks, so they
  // run INSIDE the scan's own lock ('backlink-scan'): a scan still paging at
  // 4:10 keeps the lease and the feeders wait (10-min retries, up to an hour)
  // rather than reading rows the scan is still transitioning; while they run,
  // no scan can start.
  cron.schedule('10 4 * * 0', async () => {
    try {
      await runExclusive('link-registry-sunday-feeders', async () => {
        const feeders = async () => {
          const b = await require('./seo/link-registry-baseline').importExistingBacklinks(db);
          logger.info(`[link-intake] baseline: scanned ${b.scanned} domains +${b.domainsCreated} placements +${b.placementsCreated} reconciled ${b.placementsReconciled} mappings +${b.mappingsCreated} paths +${b.pathsCreated} skipped ${b.skipped.length}`);
          const g = await require('./seo/link-registry-gap-ingest').ingestCompetitorGap(db);
          logger.info(`[link-intake] competitor gap: scanned ${g.scanned} candidates ${g.candidates} inserted ${g.inserted} touched ${g.touched} existing ${g.existing}`);
          const ai = await require('./seo/link-registry-ai-citation-ingest').runAiCitationFeeder(db);
          logger.info(`[link-intake] ai_citation: ${ai.gated ? 'GATED (GATE_SEO_INTELLIGENCE off)' : ''}scanned ${ai.scanned} domains ${ai.domains} byCategory ${JSON.stringify(ai.byCategory)} enqueued ${ai.enqueued} inserted ${ai.inserted} touched ${ai.touched} existing ${ai.existing}`);
          const e = await require('./seo/link-registry-enrich').enrichDomains(db, { limit: 1000 });
          logger.info(`[link-intake] enrich: ${e.gated ? 'GATED (GATE_SEO_INTELLIGENCE off)' : ''}${e.skipped ? `SKIPPED (${e.skipped}) ` : ''} selected ${e.selected} enriched ${e.enriched} failed ${e.failed.length} calls ${e.calls}`);
          return { ran: true };
        };
        for (let attempt = 1; attempt <= 6; attempt++) {
          const r = await runExclusive('backlink-scan', feeders, { recordHealth: false });
          if (!(r && r.skipped)) return;
          logger.info(`[link-intake] Sunday feeders: backlink scan still holds its lock (${r.reason}) — retry ${attempt}/6 in 10 min`);
          await new Promise((resolve) => setTimeout(resolve, 10 * 60e3));
        }
        logger.warn('[link-intake] Sunday feeders: backlink scan held its lock for an hour — skipped this week');
      });
    } catch (err) { logger.error(`Link registry Sunday feeders failed: ${err.message}`); }
  }, { timezone: 'America/New_York' });

  // DAILY 4:30AM — Link prospect verifier (live/follow reconcile + crawl fallback)
  cron.schedule('30 4 * * *', async () => {
    logger.info('Running: Link prospect verifier');
    try {
      const Verifier = require('./seo/link-prospect-verifier');
      await Verifier.run();
    } catch (err) { logger.error(`Link prospect verifier failed: ${err.message}`); }
  }, { timezone: 'America/New_York' });

  // DAILY 5:00AM — Link prospect indexer (linking-page index via DataForSEO + target-page via GSC)
  cron.schedule('0 5 * * *', async () => {
    if (!isEnabled('seoIntelligence')) return;
    logger.info('Running: Link prospect indexer');
    try {
      const Indexer = require('./seo/link-prospect-indexer');
      await Indexer.run();
    } catch (err) { logger.error(`Link prospect indexer failed: ${err.message}`); }
  }, { timezone: 'America/New_York' });

  // HOURLY :15 — release stale Hermes worker claims back to the prospect pool
  cron.schedule('15 * * * *', async () => {
    try {
      const Worker = require('./seo/link-prospect-worker');
      await Worker.sweepExpiredClaims();
    } catch (err) { logger.error(`Link prospect claim sweep failed: ${err.message}`); }
  }, { timezone: 'America/New_York' });

  // WEEKLY SUN 3:00AM — Signup-lane classifier: triage directory/citation prospects
  // (free / paid / account-gated / off-target) → automation_policy, so the runner
  // only ever auto-submits the free, automation-safe ones. Read-mostly.
  cron.schedule('0 3 * * 0', async () => {
    if (!isEnabled('signupRunner')) return;
    logger.info('Running: signup-lane classifier');
    try {
      const classifier = require('./seo/signup-classifier');
      const r = await classifier.run({ limit: 200 });
      logger.info(`[signup-classifier] classified=${r.classified} ${JSON.stringify(r.byPolicy)}`);
    } catch (err) { logger.error(`Signup classifier failed: ${err.message}`); }
  }, { timezone: 'America/New_York' });

  // WEEKLY MON 4:47AM — Directory-listing (citation) audit: read-only GET of each
  // seo_citations.listing_url, classified against config/locations.js NAP
  // (services/seo/citation-auditor.js). Kill = GATE_CITATION_AUDIT=false.
  // :47 is unused in the 4am hour (4:20 already runs three daily jobs).
  cron.schedule('47 4 * * 1', async () => {
    if (!isEnabled('citationAudit')) return;
    logger.info('Running: citation audit');
    try {
      await runExclusive('citation-audit', () => require('./seo/citation-auditor').audit());
    } catch (err) { logger.error(`Citation audit failed: ${err.message}`); }
  }, { timezone: 'America/New_York' });

  // DAILY 3:30AM — Citation submission runner: auto-submit allowlisted submit_free
  // listings (fail-closed on account/CAPTCHA/payment). No-op without an allowlist
  // (SIGNUP_RUNNER_ALLOWLIST) — supervised-first. Never pays (Phase 2).
  cron.schedule('30 3 * * *', async () => {
    if (!isEnabled('signupRunner')) return;
    logger.info('Running: citation submission runner');
    try {
      // runExclusive: this makes LIVE third-party submissions — a deploy overlap or a
      // second app instance firing the same cron would turn one supervised batchSize:5
      // run into 10+ real listings (worker.claim dedupes rows, not whole batches).
      await runExclusive('signup-runner', async () => {
        const r = require('./seo/signup-runner');
        const res = await r.run({ batchSize: 5 });
        logger.info(`[signup-runner] cron: ${JSON.stringify(res)}`);
      });
    } catch (err) { logger.error(`Citation runner failed: ${err.message}`); }
  }, { timezone: 'America/New_York' });

  // DAILY 2:00AM — Backlink outreach drafter: claim outreach prospects, draft 1:1
  // pitches via Claude, park as 'drafted' for the morning approval queue. NEVER
  // sends. Gated by outreachDrafter (default OFF in prod) — independent of the
  // send gate, so drafts can be reviewed before sends are armed.
  cron.schedule('0 2 * * *', async () => {
    if (!isEnabled('outreachDrafter')) return;
    logger.info('Running: Backlink outreach drafter');
    try {
      const drafter = require('./seo/backlink-outreach-drafter');
      const r = await drafter.run({ batchSize: 10 });
      logger.info(`[outreach-drafter] cron: claimed=${r.claimed} drafted=${r.drafted} skipped=${r.skipped} failed=${r.failed}`);
    } catch (err) { logger.error(`Backlink outreach drafter failed: ${err.message}`); }
  }, { timezone: 'America/New_York' });

  // WEEKLY MONDAY 1:30AM — Full site technical audit
  cron.schedule('30 1 * * 1', async () => {
    if (!isEnabled('seoIntelligence')) return;
    logger.info('Running: Site-wide technical audit');
    try {
      const SiteAuditor = require('./seo/site-auditor');
      await SiteAuditor.runSiteAudit();
    } catch (err) { logger.error(`Site audit failed: ${err.message}`); }
  }, { timezone: 'America/New_York' });

  // WEEKLY MONDAY 5:00AM — BI Briefing Agent (Monday morning SMS to Adam)
  // runExclusive: a Railway deploy overlap fires this tick on both
  // instances; the second skips (lease_held) instead of starting a second
  // paid session and saving a second report. The owner text is also claimed
  // once per ET week inside the tool (bi-briefing-sms.js).
  cron.schedule('0 5 * * 1', async () => {
    logger.info('Running: Weekly BI Briefing Agent');
    try {
      await runExclusive('bi-weekly-briefing', async () => {
        const BIAgent = require('./bi-agent');
        await BIAgent.run();
      });
    } catch (err) {
      logger.error(`BI Briefing Agent failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // WEEKLY MONDAY 5:30AM — Content decay check
  cron.schedule('30 5 * * 1', async () => {
    if (!isEnabled('seoIntelligence')) return;
    logger.info('Running: Content decay detection');
    try {
      const ContentDecay = require('./seo/content-decay');
      await ContentDecay.detect();
      const Cannibalization = require('./seo/cannibalization');
      await Cannibalization.detect();
    } catch (err) { logger.error(`Content decay/cannibalization failed: ${err.message}`); }
  }, { timezone: 'America/New_York' });

  // DAILY 7:15AM ET — Refresh customer-insight clusters before the opportunity
  // miner + runner so customer-question pages draw on current first-party data.
  // Reader against call_log / messages / google_reviews (consent + suppression
  // gated, PII-redacted); writes ONLY customer_insight_clusters aggregates —
  // never raw transcripts. Without this the clusters table goes stale (it was
  // empty in prod until the first manual run). Same gate as the engine.
  cron.schedule('15 7 * * *', async () => {
    if (!isEnabled('autonomousContentEngine')) return;
    logger.info('Running: Customer Insights Miner');
    try {
      const insightsMiner = require('./content/customer-insights-miner');
      const result = await insightsMiner.mineAll({ days: 120, persist: true });
      const persistedCount = Array.isArray(result?.persisted) ? result.persisted.length : (result?.persisted ?? '?');
      logger.info(`Customer insights mine: ${result?.cluster_count ?? '?'} clusters (${result?.qualifying_count ?? '?'} qualifying), ${persistedCount} persisted`);
    } catch (err) { logger.error(`Customer insights miner failed: ${err.message}`); }
  }, { timezone: 'America/New_York' });

  // DAILY 7:30AM ET — Mine fresh GSC opportunities before the 9AM runner.
  // Writes only opportunity_queue rows. The runner still chooses by score and
  // per-lane shadow/canary guards decide whether anything can publish.
  cron.schedule('30 7 * * *', async () => {
    if (!isEnabled('autonomousContentEngine')) return;
    logger.info('Running: Autonomous Content Opportunity Miner');
    // Queue janitors run BEFORE the mine (each fail-soft so a janitor error
    // never blocks mining):
    //   - expireStale: age out unclaimed pendings past expires_at. Ordering
    //     matters — the mine that follows immediately re-pends any signal
    //     that is still live (with a fresh expires_at), so 'expired' only
    //     sticks for signals that stopped being mined.
    //   - sweepExhaustedAttempts: pending rows over the lifetime claim
    //     budget become visible skipped/attempts_exhausted rows (claimNext
    //     already refuses them; without the sweep they'd sit as invisible
    //     zombies). skipped is sticky in the mine's upsert, so they stay
    //     swept until an operator requeues (which resets the counter).
    try {
      const queue = require('./content/opportunity-queue');
      await queue.expireStale();
      await queue.sweepExhaustedAttempts();
    } catch (err) { logger.warn(`Opportunity-queue janitor failed (mining continues): ${err.message}`); }
    try {
      await runAutonomousOpportunityMining();
    } catch (err) { logger.error(`Autonomous opportunity miner failed: ${err.message}`); }
  }, { timezone: 'America/New_York' });

  // DAILY 9AM ET — Autonomous Content Engine daily run (7 days/week).
  // Per v3.1 plan: ET-pinned, shadow mode by default until
  // SHADOW_MODE_<ACTION_TYPE>=false is set per action type. Action types
  // with AUTO_PUBLISH_<ACTION_TYPE>=true skip the human trust-build ramp.
  // Gated behind GATE_AUTONOMOUS_CONTENT so it stays inert in prod
  // until Adam explicitly enables it.
  cron.schedule('0 9 * * *', async () => {
    if (!isEnabled('autonomousContentEngine')) return;
    logger.info('Running: Autonomous Content Engine daily');
    try {
      const AutonomousRunner = require('./content/autonomous-runner');
      await AutonomousRunner.runDaily();
    } catch (err) { logger.error(`Autonomous content engine failed: ${err.message}`); }
  }, { timezone: 'America/New_York' });

  // DAILY 1PM ET — Autonomous Content Engine catch-up. A deploy restarting
  // the container mid-batch killed the 9am run in place on 2026-06-12 —
  // zero posts AND zero alerts, with claimable work still queued. The
  // catch-up re-runs the batch only when no blog post has started today
  // and claimable rows remain (runCatchUp checks both); the engine
  // advisory lock + per-day/week publish caps make a second pass safe.
  // Kill switch: AUTONOMOUS_CONTENT_CATCHUP=false.
  cron.schedule('0 13 * * *', async () => {
    if (!isEnabled('autonomousContentEngine')) return;
    logger.info('Running: Autonomous Content Engine catch-up');
    try {
      const AutonomousRunner = require('./content/autonomous-runner');
      await AutonomousRunner.runCatchUp();
    } catch (err) { logger.error(`Autonomous content engine catch-up failed: ${err.message}`); }
  }, { timezone: 'America/New_York' });

  // DAILY 8AM ET — Content-optimization impact tracker. Snapshots a baseline
  // for newly-live optimizations, then fills the 14d/21d diff-in-diff windows
  // and records control-adjusted verdicts. Read-only against gsc_pages; writes
  // only content_optimization_impact. Same gate as the engine.
  // EVERY 10 MIN — Owner email-approval poller (2026-07-28). Reads the
  // contact@ inbox (IMAP, read-only) for "approved"/"not approved" replies
  // to parked-run approval emails and executes the decision through the
  // same entrypoints as the operator script. Skips the connection entirely
  // when nothing is awaiting. Kill switch: unset GATE_CONTENT_EMAIL_APPROVALS.
  cron.schedule('*/10 * * * *', async () => {
    if (!isEnabled('contentEmailApprovals')) return;
    try {
      // runExclusive: a deploy-overlap second instance must not double-send
      // approval emails or double-process replies.
      await runExclusive('email-approval-poll', async () => {
        const emailApprovals = require('./content/email-approvals');
        const result = await emailApprovals.pollReplies();
        if (result?.decided) logger.info(`Email approvals: ${result.decided} decision(s) executed`);
      });
    } catch (err) { logger.error(`Email-approval poll failed: ${err.message}`); }
  }, { timezone: 'America/New_York' });

  cron.schedule('0 8 * * *', async () => {
    if (!isEnabled('autonomousContentEngine')) return;
    logger.info('Running: content-optimization impact tracker');
    try {
      // The MEASUREMENT pass and the REPORTING leg share one cross-instance
      // lease. Locking only the digest is not enough: checkPending stamps
      // checked_14d_at / checked_21d_at with the `now` it captured at entry,
      // so during a Railway deploy overlap the other instance can begin before
      // the digest's cutoff and commit after it, writing a timestamp BELOW
      // that cutoff. The rollup's query would miss the row (not yet committed)
      // and the next window's exclusive boundary would skip it forever. No
      // cutoff can fix that — a wall-clock stamp cannot express commit order —
      // so the two phases must not interleave across instances at all.
      // Overlapping ticks return { skipped: 'lease_held' } and self-heal
      // tomorrow; nesting is safe because runExclusive takes its own pooled
      // connection per lock key.
      await runExclusive('impact-tracker-daily', async () => {
        const ImpactTracker = require('./seo/impact-tracker');
        const live = await ImpactTracker.sweepNewlyLive({});
        const checked = await ImpactTracker.checkPending({});
        await ImpactTracker.checkAeoVisibility({});
        // Before-and-after AI citation check (GATE_AI_CHANGE_CHECK, dark). Like
        // checkAeoVisibility it is NOT gated on: it writes only ai_change_*
        // columns, which the rollup and paused-lane legs do not read, and a failure here
        // (it catches its own) must never decide whether the digest runs. It
        // sits before the digest so a lost-citations alert goes out that morning.
        try { await ImpactTracker.checkAiChange({}); } catch (err) { logger.warn(`[impact-tracker] checkAiChange failed: ${err.message}`); }
        // Leg 4 — surface what the sweep just found (halted lanes, weekly
        // verdicts). Chained here rather than given its own cron so it always
        // describes POST-sweep state.
        //
        // Chaining alone is still not enough: sweepNewlyLive/checkPending
        // CATCH a failed query and resolve with { error } rather than
        // throwing, so a failed sweep looks identical to a quiet one from
        // here. Running the digest anyway would email and stamp a weekly
        // rollup built on PRE-sweep verdicts and then suppress the corrected
        // one for six days. (checkAeoVisibility is not gated on: it writes
        // only aeo_* columns, which no digest leg reads.)
        if (live?.error || checked?.error) {
          logger.warn(`[impact-digest] sweep incomplete — skipping digests this tick (${live?.error || checked?.error})`);
          return;
        }
        // The digest keeps its own lease (it is also reachable from the CLI
        // preview and any future ad-hoc run). runExclusive RETURNS
        // { skipped: true, reason } instead of throwing, so an unignored pool
        // exhaustion would let reporting never run while this outer job still
        // recorded success — the precise blindness this leg exists to remove.
        const digested = await require('./seo/impact-verdict-digest').sendImpactDigestsIfDue({});
        if (digested?.skipped === true) {
          throw new Error(`impact digest did not run (${digested.reason || 'lease'})`);
        }
      });
    } catch (err) { logger.error(`Impact tracker failed: ${err.message}`); }

    // Reversal leg — hand pages we confirmed we made WORSE back to the
    // existing refresh lane. Chained after the sweep so it reads the verdicts
    // checkPending just wrote, but in its OWN try: checkPending has no per-row
    // catch around measurement and persistence, so a single permanently
    // failing impact row rejects the block above every single day. Sharing one
    // try would let that one row starve the entire confirmed-regression
    // backlog indefinitely. Already-written verdicts stay actionable even when
    // the sweep that would have added more to them died.
    //
    // Outside the impact-tracker-daily lease on purpose, and safe there: this
    // leg has its own runExclusive, and unlike the rollup it scans on
    // `requeued_at IS NULL` rather than a time window — so a verdict written
    // by an overlapping instance after this scan is simply picked up tomorrow,
    // never skipped. Moving it inside the lease would restore the starvation
    // above without buying anything.
    try {
      const requeued = await require('./seo/regression-requeue').requeueRegressedPages({});
      // runExclusive RETURNS { skipped: true, reason } rather than throwing.
      // 'lease_held' is benign — another instance is doing the work. Anything
      // else (notably 'no_connection' under pool exhaustion) means the sweep
      // never ran, and must not read as a healthy night.
      if (requeued?.skipped === true && requeued.reason !== 'lease_held') {
        throw new Error(`regression re-queue did not run (${requeued.reason || 'unknown'})`);
      }
    } catch (err) { logger.error(`Regression re-queue failed: ${err.message}`); }
  }, { timezone: 'America/New_York' });

  // DAILY 8:10AM ET — Parked-content digest (owner-authorized lane
  // 2026-08-07). Emails contact@ an ACT: rollup of autonomous runs parked as
  // completed_pending_review — the non-approvable kinds the email-approval
  // poller never emails, which otherwise sit invisibly on the review queue.
  // Exception-based: sends only when NEW runs parked since the last SENT
  // digest; Sundays send a full digest whenever the parked set is non-empty;
  // an empty set never sends. Read-only over runs/opportunities — the only
  // write is its own ops_email_send_state watermark, advanced ONLY after a
  // confirmed send (fail-closed). runExclusive so a deploy-overlap tick
  // can't double-send. Kill switch: unset GATE_PARKED_RUN_DIGEST.
  cron.schedule('10 8 * * *', async () => {
    if (!isEnabled('parkedRunDigest')) return;
    try {
      await runExclusive('parked-run-digest', async () => {
        const parkedRunDigest = require('./content/parked-run-digest');
        const result = await parkedRunDigest.runParkedRunDigest();
        if (result?.sent) {
          logger.info(`Parked-run digest sent: ${result.total} parked (${result.newCount} new)`);
        }
        // Delivery-blocking failures must surface in job_health as FAILED —
        // a visibility lane that fails quietly is the bug this lane exists
        // to fix. Quiet skips (gate off / nothing new) stay successful.
        if (result?.sent === false) throw new Error(`parked-run digest send failed: ${result.error || 'unknown'}`);
        if (result?.skipped === 'query_failed' || result?.skipped === 'recipient') {
          throw new Error(`parked-run digest blocked: ${result.skipped}`);
        }
      });
    } catch (err) { logger.error(`Parked-run digest failed: ${err.message}`); }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 4AM — Newsletter event ingestion (P3a). Pulls every enabled
  // RSS source from event_sources, upserts into events_raw. Daily cadence
  // (vs weekly with the newsletter draft) so events added shortly before
  // a Thursday issue still make it into the dashboard tiles.
  // =========================================================================
  cron.schedule('0 4 * * *', async () => {
    logger.info('Running: Newsletter event ingestion');
    try {
      const EventIngestion = require('./event-ingestion');
      await EventIngestion.ingestAllEnabledSources();
    } catch (err) {
      logger.error(`Event ingestion failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 3:45AM ET — Sweep payment_method_consents whose FK to
  // payment_methods never got backfilled. The webhook does the link in
  // real time, but a missed webhook past Stripe's 72h retry window
  // leaves the row orphaned. Nightly sweep tries to match by
  // stripe_payment_method_id and links any payment_methods row that
  // landed without firing the webhook hook.
  // =========================================================================
  cron.schedule('45 3 * * *', async () => {
    try {
      const { sweepOrphanConsents } = require('./payment-method-consents');
      const result = await sweepOrphanConsents({ olderThanHours: 24, staleAfterDays: 30 });
      if (result.linked > 0 || result.stale > 0) {
        logger.info(`[consents-sweep] ${result.total} orphan(s); linked ${result.linked}; ${result.stale} stale beyond 30d`);
      }
    } catch (err) {
      logger.error(`Consents sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 15 MIN — Terminal-stamp property-lookup attempts orphaned by a
  // process exit. A deploy landing mid-lookup kills the pipeline after the
  // 'pending' attempt stamp but before any terminal stamp (the in-process
  // throw-wrapper can't fire across a process boundary), leaving the row
  // 'pending' forever — indistinguishable from a running lookup. The sweep
  // converts anything pending past the in-flight ceiling to 'interrupted';
  // the next lookup for that address re-stamps the row like any failure.
  // =========================================================================
  cron.schedule('*/15 * * * *', async () => {
    try {
      const { sweepStalePendingAttempts } = require('./property-lookup/lookup-cache');
      const stamped = await sweepStalePendingAttempts();
      if (stamped > 0) {
        logger.info(`[lookup-pending-sweep] stamped ${stamped} orphaned pending attempt(s) as interrupted`);
      }
    } catch (err) {
      logger.error(`Lookup pending sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 15 MIN — purchase receipts → stock (Amazon Delivered emails and
  // SiteOne invoices). For Amazon the
  // post-email-sync hook (email-sync.js) handles the common case right when
  // the email lands; this sweep scans `emails` directly (from_address +
  // subject, never LLM classification) for anything it missed — a process
  // restart mid-sync, a swallowed hook error, a backfill. Gate
  // GATE_PURCHASE_RECEIPT_RESTOCK is read INSIDE the sweep at call time
  // (also requires PURCHASE_RECEIPT_SINCE); kill = unset either one.
  // runExclusive: an overlapping tick must not double-claim the same line
  // (purchase_receipt_lines' own UNIQUE constraint is the hard backstop).
  // =========================================================================
  cron.schedule('*/15 * * * *', async () => {
    if (!gateEnvValue('GATE_PURCHASE_RECEIPT_RESTOCK')) return;
    try {
      await runExclusive('purchase-receipt-restock', async () => {
        const { runPurchaseReceiptRestockSweep, summarize } = require('./purchase-receipts/sweep');
        const result = await runPurchaseReceiptRestockSweep();
        // A skipped sweep (no valid PURCHASE_RECEIPT_SINCE) stops the agent
        // too: clearing the cutoff is a kill switch for every receipt write.
        if (result.skipped) return;
        const { logged, held, errors, unappliedFailedLines } = summarize(result);
        if (logged || held || errors || unappliedFailedLines) {
          // job_health records this run as a success even when single lines failed; the failed-lines alert carries them.
          logger.info(`[purchase-receipt-restock] ${logged} logged, ${held} held for a person, ${errors} error(s), ${unappliedFailedLines} failed line(s) still not applied`);
        }
        // Inventory agent (GATE_INVENTORY_AGENT): resolves lines the sweep
        // above just handed off as agent_pending (unmatched/needs_size/
        // size_mismatch, see receipt-processor.js). Same runExclusive lock,
        // right after the sweep, so it never races another tick over the
        // same lines. Self-gated (also cheap to check twice).
        if (gateEnvValue('GATE_INVENTORY_AGENT')) {
          const { runInventoryAgent } = require('./purchase-receipts/inventory-agent');
          const agentResult = await runInventoryAgent();
          if (!agentResult.skipped && shouldLogInventoryAgentSummary(agentResult)) {
            logger.info(`[inventory-agent] ${agentResult.logged} logged, ${agentResult.held} held for a person, `
              + `${agentResult.ignored} ignored, ${agentResult.stillPending} still pending, ${agentResult.errors} error(s)`);
          }
        } else {
          // The gate is off: drain anything already sitting agent_pending
          // from before it flipped, so a queued line is never stranded
          // (nothing else ever looks at that status while the gate is off).
          const { drainAgentQueue } = require('./purchase-receipts/inventory-agent');
          const drainResult = await drainAgentQueue({});
          if (drainResult.drained || drainResult.errors) {
            logger.info(`[inventory-agent] gate off: drained ${drainResult.drained} queued line(s), ${drainResult.errors} error(s)`);
          }
        }
      });
    } catch (err) {
      logger.error(`Purchase receipt restock sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 4:20AM ET — Prune the inbound-webhook idempotency ledger. Twilio
  // never redelivers a webhook days later, so a 7-day horizon is ample; this
  // keeps inbound_webhook_events from growing unbounded.
  // =========================================================================
  cron.schedule('20 4 * * *', async () => {
    try {
      const { pruneInboundWebhookEvents } = require('./messaging/inbound-dedupe');
      const deleted = await pruneInboundWebhookEvents({ olderThanDays: 7 });
      if (deleted > 0) logger.info(`[inbound-dedupe] Pruned ${deleted} stale webhook dedupe row(s)`);
    } catch (err) {
      logger.error(`[inbound-dedupe] Prune cron failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 2:45AM ET — Voice-corpus miner (SMS brand-voice loop, Phase A).
  // Mines human-authored SMS replies (on a 7-day-delayed band so each
  // pair's outcome window has closed before the row freezes) + recent
  // consent-gated labeled call transcripts into voice_corpus_examples
  // (redacted). Overlapping 3-day bands + insert-ignore = idempotent, so
  // a missed night self-heals on the next run.
  // =========================================================================
  cron.schedule('45 2 * * *', async () => {
    if (!isEnabled('voiceCorpusMiner')) return;
    logger.info('Running: Voice-corpus miner');
    try {
      const { runExclusive } = require('../utils/cron-lock');
      const { mineVoiceCorpus } = require('./sms-voice-corpus-miner');
      await runExclusive('voice-corpus-miner', () => mineVoiceCorpus({ sinceDays: 3 }));
    } catch (err) {
      logger.error(`Voice-corpus miner failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 3:05AM ET — Call-research miner (voice-of-customer corpus).
  // Extracts verbatim (double-redacted) quote chunks from call transcripts
  // into call_research_chunks, tagged with the fixed research taxonomy.
  // Runs after the 2:40 knowledge sync + 2:45 voice-corpus miner; chunks
  // embed via the NEXT night's knowledge-index sync. Claims via
  // call_log.research_mined_at — a prompt-version bump re-mines the whole
  // corpus over successive nights; failed extractions retry nightly.
  // =========================================================================
  cron.schedule('5 3 * * *', async () => {
    if (!isEnabled('callResearchMiner')) return;
    logger.info('Running: Call-research miner');
    try {
      const { runExclusive } = require('../utils/cron-lock');
      const { mineCallResearch } = require('./call-research-miner');
      await runExclusive('call-research-miner', () => mineCallResearch({ limit: 150 }));
    } catch (err) {
      logger.error(`Call-research miner failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 4:05AM ET — Lead "why" filler (no LLM). Fills leads.previous_company /
  // switch_reason / not_booked_reason from call_research_chunks with fixed
  // keyword rules; the job owns the fields and recomputes them (it replaces or
  // clears a stale value). Runs an hour
  // after the 3:05 call-research miner. Kill switch: LEAD_WHY_FILL=off (not a gate).
  // =========================================================================
  cron.schedule('5 4 * * *', async () => {
    if (process.env.LEAD_WHY_FILL === 'off') return;
    logger.info('Running: Lead why filler');
    try {
      const { runExclusive } = require('../utils/cron-lock');
      const { fillLeadWhy } = require('./lead-why-fill');
      await runExclusive('lead-why-fill', () => fillLeadWhy());
    } catch (err) {
      logger.error(`Lead why filler failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // MONDAYS 8:15AM ET — "Why we win and lose" weekly bell (owner ruling 2026-11-25). ONE needs-you
  // row for the Monday-to-Sunday week that ended: wins vs not booked, top switch reasons, top rivals,
  // top not-booked reasons, and leads with a promised quote or callback still owed. Key = the ET
  // Monday reported, so a rerun writes nothing; a week with no leads raises nothing. Sends nothing to
  // a customer, no paid API. Kill switch: LEAD_WHY_WEEKLY=off (not a gate).
  // =========================================================================
  cron.schedule('15 8 * * 1', async () => {
    if (process.env.LEAD_WHY_WEEKLY === 'off') return;
    try {
      const { runExclusive } = require('../utils/cron-lock');
      await runExclusive('lead-why-weekly', async () => {
        const result = await require('./lead-why-weekly').runLeadWhyWeekly();
        logger.info(`Lead why weekly: ${result.leads} lead(s) (${result.outcome})`);
      });
    } catch (err) {
      logger.error(`Lead why weekly failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // HOURLY :40 — Call re-transcription backfill (voice-corpus training).
  // Upgrades consented legacy recordings to diarized transcripts (batch-
  // capped); the nightly miner then folds them into the voice corpus. One
  // attempt per call ever; no-ops once the backlog drains.
  // =========================================================================
  cron.schedule('40 * * * *', async () => {
    // Both gates: this job exists ONLY to feed the corpus miner — paying to
    // re-transcribe while the miner is dark would upgrade transcripts nobody
    // consumes.
    if (!isEnabled('callRetranscribeBackfill') || !isEnabled('voiceCorpusMiner')) return;
    try {
      const { runExclusive } = require('../utils/cron-lock');
      const { runRetranscriptionBackfill } = require('./call-retranscription-backfill');
      await runExclusive('call-retranscribe-backfill', () => runRetranscriptionBackfill());
    } catch (err) {
      logger.error(`Call re-transcription backfill failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 3:30AM ET — Voice-profile distiller (brand-voice loop, Loop 2).
  // Runs after the 2:45am corpus miner so each day's calls/texts feed the
  // voice profile the next morning (owner directive 2026-07-11: train on the
  // data as it happens, hands-off). Exception-based review: a GREEN profile
  // auto-applies (audit-logged); anything flagged parks + bells. At most one
  // DEEP call per day; idle days skip on no-new-corpus.
  // =========================================================================
  cron.schedule('30 3 * * *', async () => {
    if (!isEnabled('voiceProfileDistiller')) return;
    logger.info('Running: Voice-profile distiller');
    try {
      const { runExclusive } = require('../utils/cron-lock');
      const { distillVoiceProfile } = require('./voice-profile-distiller');
      const result = await runExclusive('voice-profile-distiller', () => distillVoiceProfile());
      if (result?.skipped) logger.info(`[voice-profile] run skipped: ${result.skipped}`);
      else if (result?.version) logger.info(`[voice-profile] run complete: v${result.version} pending review`);
    } catch (err) {
      logger.error(`Voice-profile distiller failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 3:55AM ET — Shadow judge (SMS brand-voice loop, Phase C). Pairs
  // each 24h-matured shadow draft with the human reply that actually went
  // out and scores it per intent class. LLM only when the human replied;
  // batch-capped; unjudged drafts retry next night (anti-join).
  // =========================================================================
  cron.schedule('55 3 * * *', async () => {
    if (!isEnabled('shadowJudge')) return;
    logger.info('Running: Shadow judge');
    try {
      const { runExclusive } = require('../utils/cron-lock');
      const { judgeShadowDrafts } = require('./sms-shadow-judge');
      await runExclusive('shadow-judge', () => judgeShadowDrafts());
    } catch (err) {
      logger.error(`Shadow judge failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 4:10AM ET — Recover claimed Agent Review decisions + expire stale
  // composer suggestions (brand-voice loop, Phase D). Recovery is NOT gated:
  // the /sms claim path parks ANY verified Agent Review draft (lead
  // workflows included) in status='scheduled' regardless of the suggest-mode
  // gate, and a post-claim crash must never strand those rows invisible.
  // Only the house-voice expiry (pending >48h → expired) is gated.
  // =========================================================================
  cron.schedule('10 4 * * *', async () => {
    logger.info('Running: SMS suggestion recovery + expiry sweep');
    try {
      const { runExclusive } = require('../utils/cron-lock');
      const { recoverSuggestionHoldingStates, expireStaleSuggestions, expireLegacyShadowDecisions } = require('./sms-suggest-mode');
      const { reconcileAutoSendClaims } = require('./sms-auto-send');
      const { enforceAutoSendDemotions } = require('./sms-graduation');
      await runExclusive('sms-suggest-expiry', async () => {
        await recoverSuggestionHoldingStates();
        if (isEnabled('smsSuggestMode')) await expireStaleSuggestions();
        await expireLegacyShadowDecisions();
        // UNGATED like the suggestion recovery: an auto-send claim left in
        // 'sending' by a crash must be reconciled even if the gate was since
        // turned off (a turned-off gate just stops NEW claims).
        await reconcileAutoSendClaims();
        await enforceAutoSendDemotions();
      });
    } catch (err) {
      logger.error(`SMS suggestion recovery/expiry sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });


  // =========================================================================
  // WEEKLY SUN 3:05AM ET — Sealed-eval freezer top-up (brand-voice loop
  // measurement). Pure selection, no LLM spend: freezes judged live drafts
  // (inbound + day-of facts_block + human reply) into sms_sealed_eval_items
  // until the pool reaches SEALED_EVAL_TARGET, so the locked exam keeps
  // coverage as intents shift. Idempotent (anti-join + unique source draft);
  // no-ops once full. Exam RUNS: manual endpoint and the Mac weekly loop.
  // =========================================================================
  cron.schedule('5 3 * * 0', async () => {
    if (!isEnabled('smsSealedEval')) return;
    logger.info('Running: Sealed-eval freezer top-up');
    try {
      const { runExclusive } = require('../utils/cron-lock');
      const { sealEvalItems } = require('./sms-sealed-eval');
      await runExclusive('sms-sealed-eval-seal', () => sealEvalItems());
    } catch (err) {
      logger.error(`Sealed-eval freezer failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 4:20AM ET — Pathology classifier (brand-voice loop diagnostics).
  // Runs after the 3:55am judge: every new draft_unsafe judgment is
  // classified into a fixed (harness surface × failure mode) cell so the
  // top failure cause is standing data, not a hand-run readout. Batch-capped
  // FAST calls; idempotent anti-join. GATE_SMS_LEDGER_STALL_FEED adds the
  // judge-v2 stall / knew-more feed to the same job.
  // =========================================================================
  cron.schedule('20 4 * * *', async () => {
    if (!isEnabled('smsPathologyLedger')) return;
    logger.info('Running: SMS pathology classifier');
    try {
      const { runExclusive } = require('../utils/cron-lock');
      const { classifyPathologies, classifyStallFeed } = require('./sms-pathology-ledger');
      await runExclusive('sms-pathology-classify', async () => {
        await classifyPathologies();
        // GATE_SMS_LEDGER_STALL_FEED: judge-v2 stalls and knew-mores (does nothing while the gate is off).
        await classifyStallFeed();
      });
    } catch (err) {
      logger.error(`SMS pathology classifier failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 4:30AM ET — Incident adjudicator (correction loop, owner 10-02).
  // The judge's human_better verdict is a lead, not a failure: this turns
  // each one into a confirmed mistake ONLY when two models on different
  // providers both name the same failure and each quotes text the draft
  // really contains; everything else is stored as a lead. Writes
  // ai_incidents only — shadow data, nothing reads it at runtime. Same
  // gate as the ledger it widens; PATHOLOGY_ADJUDICATE_BATCH=0 stops it.
  // =========================================================================
  cron.schedule('30 4 * * *', async () => {
    if (!isEnabled('smsPathologyLedger')) return;
    logger.info('Running: SMS incident adjudicator');
    try {
      const { runExclusive } = require('../utils/cron-lock');
      const { adjudicateHumanBetter } = require('./sms-pathology-ledger');
      await runExclusive('sms-incident-adjudicate', () => adjudicateHumanBetter());
    } catch (err) {
      logger.error(`SMS incident adjudicator failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // WEEKLY SUN 4:40AM ET — Pathology patch proposer. Cells with enough fresh
  // evidence get ONE parked harness-patch proposal card + bell (Agents →
  // Shadow Drafts). Recommendation only — a human ships any actual prompt
  // change as a PROMPT_VERSION bump. ≤PATHOLOGY_PROPOSAL_MAX_CELLS DEEP
  // calls per week.
  // =========================================================================
  cron.schedule('40 4 * * 0', async () => {
    if (!isEnabled('smsPathologyLedger')) return;
    logger.info('Running: SMS pathology patch proposer');
    try {
      const { runExclusive } = require('../utils/cron-lock');
      const { proposePatches } = require('./sms-pathology-ledger');
      await runExclusive('sms-pathology-propose', () => proposePatches());
    } catch (err) {
      logger.error(`SMS pathology proposer failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // SMS prompt auto-promote (GATE_SMS_PROMPT_AUTOPROMOTE, owner 2026-09-27 and
  // 2026-10-24: the texting AI improves with no human approval step). The gate has
  // modes: unset = off, 'observe' = candidates, exams and decisions only,
  // 'true' = activation and rollback. Off returns before any lock is taken.
  //   - DAILY 6:12AM ET: make a candidate rule from the newest eligible pathology
  //     proposal, then examine it. Exam runs spend real LLM calls, so a candidate
  //     exam starts at most once a week (the interval is in the service).
  //   - DAILY 6:42AM ET: rollback monitor (database reads only).
  // =========================================================================

  cron.schedule('12 6 * * *', async () => {
    if (!isEnabled('smsPromptAutopromote')) return;
    logger.info('Running: SMS prompt auto-promote tick');
    try {
      await runExclusive('sms-prompt-autopromote', () => require('./sms-prompt-autopromote').runAutopromoteTick());
    } catch (err) {
      logger.error(`SMS prompt auto-promote tick failed (code ${err?.code || err?.name || 'unknown'})`);
    }
  }, { timezone: 'America/New_York' });

  cron.schedule('42 6 * * *', async () => {
    if (!isEnabled('smsPromptAutopromote')) return;
    logger.info('Running: SMS prompt rollback monitor');
    try {
      await runExclusive('sms-prompt-rollback', () => require('./sms-prompt-autopromote').runRollbackMonitor());
    } catch (err) {
      logger.error(`SMS prompt rollback monitor failed (code ${err?.code || err?.name || 'unknown'})`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 4:10AM ET — Call incident adjudicator (correction loop for calls,
  // Part B wave 1). After the 03:40 self-audit: each new field disagreement
  // becomes an ai_incidents row, confirmed only when a second model on the
  // other provider from the auditor's reaches the auditor's answer blind. Shadow data; dark behind
  // GATE_CALL_INCIDENTS (needs GATE_CALL_SELF_AUDIT); CALL_INCIDENT_BATCH=0
  // stops it. The gate is read inside the job.
  // =========================================================================
  cron.schedule('10 4 * * *', async () => {
    try {
      const { runExclusive } = require('../utils/cron-lock');
      const { adjudicateCallFindings } = require('./call-incidents');
      await runExclusive('call-incidents-adjudicate', () => adjudicateCallFindings());
    } catch (err) {
      logger.error(`Call incident adjudicator failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // WEEKLY SUN 4:50AM ET — Correction-loop fix proposals for calls, same
  // rules as SMS, on the latest extraction prompt version. No model call.
  // Gate read inside the job (GATE_CALL_INCIDENTS).
  // =========================================================================
  cron.schedule('50 4 * * 0', async () => {
    try {
      const { runExclusive } = require('../utils/cron-lock');
      const { proposeCallFixes } = require('./call-incidents');
      await runExclusive('call-fix-proposals', () => proposeCallFixes());
    } catch (err) {
      logger.error(`Call fix proposals failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // WEEKLY SUN 4:55AM ET — Correction-loop fix proposals for email labels
  // (owner 2026-11-04, email learning loop), same rules as calls. No model
  // call.
  // =========================================================================
  cron.schedule('55 4 * * 0', async () => {
    try {
      const { runExclusive } = require('../utils/cron-lock');
      const { proposeEmailFixes } = require('./email/email-reclassify-incident');
      await runExclusive('email-fix-proposals', () => proposeEmailFixes());
    } catch (err) {
      logger.error(`Email fix proposals failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // WEEKLY SUN 4:45AM ET — Correction-loop fix proposals (owner 10-02). A
  // cell with enough DISTINCT confirmed ai_incidents on the live prompt
  // version gets one pending ai_fix_proposals row with its dev/holdout
  // split. No model call, no bell: the Monday correction-loop lane reads the
  // rows. Same gate as the ledger; PATHOLOGY_FIX_PROPOSAL_MAX_CELLS=0 stops it.
  // =========================================================================
  cron.schedule('45 4 * * 0', async () => {
    if (!isEnabled('smsPathologyLedger')) return;
    logger.info('Running: SMS correction-loop fix proposals');
    try {
      const { runExclusive } = require('../utils/cron-lock');
      const { proposeSmsFixes } = require('./sms-pathology-ledger');
      await runExclusive('sms-fix-proposals', () => proposeSmsFixes());
    } catch (err) {
      logger.error(`SMS correction-loop fix proposals failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 3:30AM ET — Purge stripe_webhook_events older than 90 days.
  // Stripe's retry window is 72h max, so anything past 90d is just historical
  // noise; the table grows ~50–500 rows/day and never shrinks otherwise.
  // Keeps idempotency lookups fast and PG vacuum manageable. The retention
  // window is generous on purpose — operators can still grep for an event
  // ID weeks later without hitting a hole.
  // =========================================================================
  cron.schedule('30 3 * * *', async () => {
    try {
      const cutoff = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
      const db = require('../models/db');
      const purged = await db('stripe_webhook_events')
        .where('received_at', '<', cutoff)
        .del();
      if (purged > 0) {
        logger.info(`[stripe-webhook-purge] Removed ${purged} stripe_webhook_events row(s) older than 90 days`);
      }
    } catch (err) {
      logger.error(`Stripe webhook events purge failed: ${err.message}`);
    }
    // Same 90-day sweep for property_text_decisions (the ruling-R5 shadow
    // log for appointment texts by saved property): the review window is a
    // week; 90 days keeps the flip's evidence around.
    try {
      const cutoff = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
      const db = require('../models/db');
      if (await db.schema.hasTable('property_text_decisions')) {
        const purged = await db('property_text_decisions').where('created_at', '<', cutoff).del();
        if (purged > 0) logger.info(`[property-texts-purge] Removed ${purged} property_text_decisions row(s) older than 90 days`);
      }
    } catch (err) {
      logger.error(`property_text_decisions purge failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 5AM — Newsletter event normalization (P3b leg 3). One hour
  // after ingestion so newly-pulled rows get Claude venue extraction +
  // Google geocoding in the same day. Capped at 50 rows per run so the
  // Claude API spend is bounded (~$1/day).
  // =========================================================================
  cron.schedule('0 5 * * *', async () => {
    logger.info('Running: Newsletter event normalization');
    try {
      // runExclusive: a deploy-overlap instance would normalize the same
      // batch again and double the Claude spend.
      const EventNormalizer = require('./event-normalizer');
      await runExclusive('event-normalizer', () => EventNormalizer.normalizeBatch());
    } catch (err) {
      logger.error(`Event normalization failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 5:30AM — Newsletter event og:image backfill. Half an hour after
  // normalization so today's newly-normalized rows get probed same-day.
  // 25 rows/run, weekly retry backoff, SSRF-hardened transport shared with
  // event-reverify. Kill switch: NEWSLETTER_IMAGE_BACKFILL=false.
  // =========================================================================
  cron.schedule('30 5 * * *', async () => {
    logger.info('Running: Newsletter event image backfill');
    try {
      // runExclusive: deploy-overlap instances would each select the same
      // unstamped batch and double the outbound fetches.
      const EventImageBackfill = require('./event-image-backfill');
      await runExclusive('event-image-backfill', () => EventImageBackfill.backfillBatch());
    } catch (err) {
      logger.error(`Event image backfill failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY MIN — Newsletter scheduled sends (dispatches any whose scheduled_for
  // has passed). Intentionally high-frequency so "send at 8:00am" fires close
  // to the minute. Per-tick work is a single indexed query on newsletter_sends.
  // =========================================================================
  cron.schedule('* * * * *', async () => {
    try {
      const NewsletterSender = require('./newsletter-sender');
      await NewsletterSender.processScheduledSends();
    } catch (err) {
      logger.error(`Newsletter scheduler tick failed: ${err.message}`);
    }
    // Then a planned Waves Pest Insider issue that did not go out as its FYI copy said gets its
    // one admin alert (settlePlannedIssues), retried each minute until it reaches the owner. One
    // settler at a time: an issue's failure alert and a later tick's recovery of it never overlap.
    try {
      await runExclusive('pest-insider-settle', () => require('./newsletter-sender').settlePlannedIssues());
    } catch (err) {
      logger.error(`Pest Insider settle tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 2:15AM ET — Email division fact register sync. Brings the code
  // register (services/email-division/fact-register-data.js) into
  // knowledge_base: inserts missing facts, updates rows still carrying what
  // the register last wrote, retires expired/withdrawn ones, and HOLDS any
  // row a person edited (never overwritten; audited once). Runs BEFORE the
  // 2:40 AM knowledge-index sync so an expired fact is out of knowledge_base
  // (and its index chunks dropped) by the time the index rebuilds (codex
  // round 9). The Pest Insider draft also syncs on demand.
  // =========================================================================
  cron.schedule('15 2 * * *', async () => {
    try {
      await runExclusive('email-division-fact-sync', async () => {
        const { ensureFactRegister } = require('./email-division/fact-register');
        const r = await ensureFactRegister({ force: true });
        logger.info(`[fact-register] sync: ${r.inserted.length} inserted, ${r.updated.length} updated, ${r.retired.length} retired, ${r.held.length} held, ${r.errors.length} errors`);
        if (r.held.length) {
          logger.warn(`[fact-register] held (edited by a person, not overwritten): ${r.held.map((h) => h.slug).join(', ')}`);
        }
        if (r.errors.length) {
          // Surface as a job failure (not a warning) so runExclusive's health
          // record and the ops digest see a partial sync as a failed tick.
          throw new Error(`fact-register sync: ${r.errors.length} row error(s): ${r.errors.map((e) => `${e.slug}: ${e.error}`).join('; ')}`);
        }
      });
    } catch (err) {
      logger.error(`[fact-register] sync failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY WEDNESDAY 7:15AM ET — Newsletter autopilot
  // Auto-drafts the weekly flagship digest from approved events and proofs
  // it. Under GATE_NEWSLETTER_AUTO_SEND a draft that passes every check
  // queues itself for Thursday 6:00 AM ET (owner 2026-10-30, option A; the day
  // moved from Tuesday 2026-11-26); off, it waits for an APPROVED reply. The
  // 7:15 start keeps it off the Waves Pest Insider planner's 7:00 AM Wednesday
  // run. Skips if fewer than 3 eligible events and notifies admin to approve more.
  // =========================================================================
  cron.schedule('15 7 * * 3', async () => {
    try {
      const { autoDraftFlagship } = require('./newsletter-autopilot');
      const result = await autoDraftFlagship();
      logger.info(`[newsletter-autopilot] ${result.skipped ? 'skipped' : 'drafted'}: ${result.reason || result.sendId}`);
    } catch (err) {
      logger.error(`[newsletter-autopilot] failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // WEDNESDAY 2PM + THURSDAY 4:30AM ET — Missed-tick catch-up for the Wednesday
  // 7:15AM autopilot. The early-Thursday recovery still leaves 90 minutes for proof
  // approval before the exact 6:00AM delivery target; it approves nothing
  // itself (under GATE_NEWSLETTER_AUTO_SEND the proof step queues the issue).
  // Re-run autoDraftFlagship ONLY for a week that was NEVER ATTEMPTED (no
  // calendar row, or status 'planned'). A deliberately-deleted draft (status
  // 'drafted' with a null send_id) is left alone so it can't silently reappear,
  // and drafted/scheduled/sent/skipped weeks are already handled. The autopilot's
  // own advisory lock + dedupe make a catch-up invocation safe if it races the
  // 7AM run.
  // A catch-up that hard-fails preflight persists a 'skipped' row, so the
  // following day's tick retires the week instead of re-running + re-notifying.
  // =========================================================================
  const runNewsletterAutopilotCatchup = async () => {
    try {
      const { getActiveNewsletterIssueDay } = require('./event-freshness');
      const weekOf = getActiveNewsletterIssueDay();
      const cal = await db('newsletter_calendar').where('week_of', weekOf).first();
      // Only catch up weeks that were never attempted — but a drafted week
      // may still be missing its owner proof (a transient SendGrid failure
      // releases the proof claim), and autoDraftFlagship is never reached
      // for those rows, so retry the idempotent proof send here.
      if (cal && cal.status !== 'planned') {
        if (cal.status === 'drafted' && cal.send_id) {
          try {
            const { sendNewsletterProof } = require('./newsletter-proof');
            await sendNewsletterProof(cal.send_id);
          } catch (e) {
            logger.warn(`[newsletter-autopilot-catchup] proof retry failed: ${e.message}`);
          }
        }
        return;
      }
      const { autoDraftFlagship } = require('./newsletter-autopilot');
      const result = await autoDraftFlagship();
      logger.info(`[newsletter-autopilot-catchup] ${result.skipped ? 'skipped' : 'drafted'}: ${result.reason || result.sendId}`);
    } catch (err) {
      logger.error(`[newsletter-autopilot-catchup] failed: ${err.message}`);
    }
  };
  cron.schedule('0 14 * * 3', runNewsletterAutopilotCatchup, { timezone: 'America/New_York' });
  cron.schedule('30 4 * * 4', runNewsletterAutopilotCatchup, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 6AM ET — Newsletter indexability decay: noindex stale event digests
  // Event digest archive pages older than 30 days add nothing to search —
  // stale "This Weekend in SWFL" content just dilutes the index. Flips
  // indexability from 'index' → 'noindex' so the Astro archive pages
  // set robots noindex and Google drops them from the SERPs.
  // =========================================================================
  cron.schedule('0 6 * * *', async () => {
    try {
      const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      const count = await db('newsletter_sends')
        .where('newsletter_type', 'local-weekly-fresh-events')
        .where('status', 'sent')
        .where('sent_at', '<', cutoff)
        .where('indexability', 'index')
        .update({ indexability: 'noindex', updated_at: new Date() });
      if (count > 0) logger.info(`[newsletter-decay] Set ${count} stale digest(s) to noindex`);
    } catch (err) {
      logger.error(`[newsletter-decay] failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 6:15AM ET — Event auto-curation. Classifies never-examined pending
  // events with Claude and approves real consumer events for the digest, so
  // Wednesday's 7:15AM autopilot has an approved pool without a human working
  // the Event Inbox every week (the lane starved at 0 eligible for two weeks
  // when approval was manual-only). Runs after the 4AM ingest → 5AM
  // normalize → 5:30 expiry → 5:45 dedup chain so it judges clean, classified
  // rows. Rejections stay pending for human review — nothing is auto-rejected.
  // runExclusive: examined-marker writes are idempotent but the Claude calls
  // are not free; don't double-classify on deploy-overlap ticks.
  // Kill switch: EVENT_AUTO_CURATION=false.
  // =========================================================================
  cron.schedule('15 6 * * *', async () => {
    try {
      await runExclusive('event-auto-curation', async () => {
        const { runAutoCuration } = require('./event-curation');
        const result = await runAutoCuration();
        if (result.examined > 0 || result.approved > 0) {
          logger.info(`[event-curation] examined ${result.examined}, approved ${result.approved}`);
        }
      });
    } catch (err) {
      logger.error(`[event-curation] failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // WEEKLY MONDAY 3:20AM ET — Incident regression eval. Replays the incident
  // corpus (server/fixtures/incident-eval/) through the LIVE fact-check gate
  // and inbox classifier and notifies admin on regression. The jest tests for
  // these components mock the model, so prompt edits, MODEL_* env swaps, and
  // provider-side drift are invisible to CI — and both components degrade
  // silently (the gate fails open; a classifier drift just fires a different
  // auto-action). Each case is a real past incident; see the corpus README.
  // Read-only against business data: classification runs through the pure
  // classifyEmailContent path (no emails-row writes, no auto-actions).
  // runExclusive: ~10 LLM calls; don't double-spend on deploy-overlap ticks.
  // Kill switch: GATE_INCIDENT_EVAL=false.
  // =========================================================================
  cron.schedule('20 3 * * 1', async () => {
    if (!isEnabled('incidentRegressionEval')) return;
    logger.info('Running: incident regression eval');
    try {
      await runExclusive('incident-regression-eval', async () => {
        const { runIncidentEval } = require('./eval/incident-regression');
        const result = await runIncidentEval();
        logger.info(`Incident eval done: ${result.passed}/${result.total} passed, ${result.failed} failed, ${result.inconclusive} inconclusive`);
      });
    } catch (err) {
      logger.error(`Incident regression eval failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // WEEKLY MONDAY 3:40AM ET — Call extraction replay eval. Replays the
  // reviewed-call fixture (server/fixtures/call-extraction-eval/) through the
  // LIVE v2 extractor and notifies admin on repeated fixture/replay failure.
  // The fixture stores only call ids and expected routing/scheduling shape; the
  // replay reads production call_log rows but does not write business records.
  // runExclusive: live model calls; don't double-spend on deploy-overlap ticks.
  // Kill switch: GATE_CALL_REPLAY_EVAL=false.
  // =========================================================================
  const runCallReplayEvalTick = async () => {
    if (!isEnabled('callReplayEval')) return;
    logger.info('Running: call extraction replay eval');
    try {
      await runExclusive('call-extraction-replay-eval', async () => {
        const { runCallExtractionReplayEval, goldAccuracyLine } = require('./eval/call-extraction-replay');
        const result = await runCallExtractionReplayEval();
        // goldAccuracyLine carries per-field misses + case ids: medium/low
        // answer-key misses keep the run green, so this log line is where a
        // quiet field regression stays visible week to week.
        logger.info(`Call extraction replay eval done: status=${result.status}${result.flaky ? ' flaky=true' : ''} checked=${result.checked} replayErrors=${result.replayErrors} failedExpectations=${result.fixtureExpectations.failed || 0} | ${goldAccuracyLine(result.goldAccuracy)}`);
      });
    } catch (err) {
      logger.error(`Call extraction replay eval failed: ${err.message}`);
    }
  };
  cron.schedule('40 3 * * 1', runCallReplayEvalTick, { timezone: 'America/New_York' });
  // A deploy that kills the replay mid-run leaves the week with no verdict
  // (2026-10-05: started 3:40, the server restarted at 3:48). The replay
  // reads call rows and writes no business record, so it re-runs after a
  // kill, unless the killed run had already raised its notification: that
  // insert is not deduplicated, and the verdict is already with the owner.
  registerDeployKillRetry('call-extraction-replay-eval', runCallReplayEvalTick, {
    shouldRetry: async (row) => !(await require('./eval/call-extraction-replay').verdictNotifiedSince(row.last_started_at)),
  });

  // =========================================================================
  // WEEKLY MONDAY 3:50AM ET — Voice relay conversation eval. Replays the
  // synthetic-caller scenario fixture (server/fixtures/voice-relay-eval/)
  // through the LIVE Sandy conversation loop and the pinned judge, in a CHILD
  // PROCESS: each scenario sets the relay's gate env vars (context, booking,
  // transfer, recovery) for its own run, and those must never touch the
  // process that is answering real calls. The harness never closes a session
  // (no call_log write, no capture floor) and refuses DB access while a
  // scenario runs; the child emits one regression bell plus the existing
  // ops digest/email on repeated failure. Judge telemetry uses its normal
  // replay-labelled ledger lane. runExclusive: live model calls; don't double-spend on
  // deploy-overlap ticks. Kill switch: GATE_VOICE_RELAY_EVAL=false.
  // =========================================================================
  cron.schedule('50 3 * * 1', async () => {
    if (!isEnabled('voiceRelayEval')) return;
    logger.info('Running: voice relay conversation eval');
    try {
      await runExclusive('voice-relay-eval', async () => {
        const { runVoiceRelayEvalProcess, summaryLine } = require('./eval/voice-relay-replay');
        const result = await runVoiceRelayEvalProcess();
        logger.info(`Voice relay eval done: status=${result.status}${result.flaky ? ' flaky=true' : ''} | ${summaryLine(result.summary || {})}`);
      });
    } catch (err) {
      // The child could not send its own alert (crash / timeout / no JSON):
      // page through the same inconclusive path, never a log line alone.
      logger.error(`Voice relay eval failed: ${err.message}`);
      try {
        await require('./eval/voice-relay-replay').notifyEvalCrash(err);
      } catch (notifyErr) {
        logger.error(`Voice relay eval crash notification failed: ${notifyErr.message}`);
      }
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 5:30AM ET — Expire past events. classifyFreshness never emits an
  // 'expired' status and nothing else transitions an event out of its fresh
  // state once its date passes, so a one_time/annual event would keep its high
  // freshness_score forever. Mark anything whose effective date (end_at for
  // multi-day, else start_at) is before ET-today as expired so the terminal
  // rejects in isEligibleForFreshDigest + the editorial fetch filters reflect
  // reality and admin/ranking views aren't polluted by past events. Expire-only:
  // an event re-dated back into the future is revived by the ingestion merge
  // (clears freshness) + the normalizer recompute, NOT here — a date-based
  // reviver couldn't tell a system-expired row from an admin's manual 'expired'
  // curation, but ingestion seeing the date move past→future is unambiguous.
  // =========================================================================
  cron.schedule('30 5 * * *', async () => {
    try {
      const { parseETDateTime, etDateString } = require('../utils/datetime-et');
      const etMidnightToday = parseETDateTime(`${etDateString()}T00:00:00`);
      const count = await db('events_raw')
        .whereNot('freshness_status', 'expired')
        .whereRaw('COALESCE(end_at, start_at) < ?', [etMidnightToday])
        .update({ freshness_status: 'expired', freshness_score: 0, updated_at: new Date() });
      if (count > 0) logger.info(`[event-expiry] Marked ${count} past event(s) expired`);
    } catch (err) {
      logger.error(`[event-expiry] failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 5:45AM ET — Cross-source duplicate auto-merge. Ingest dedupes only on
  // (source_id, external_id), so the same real-world event pulled from two feeds
  // becomes two rows and could both reach a digest. Cluster upcoming events
  // (normalized title + ET day + city — conservative, near-zero false positives)
  // and collapse each cluster into one survivor (highest-priority source, then
  // most complete). Runs after the 5AM normalize + 5:30AM expire, before the
  // Monday-7AM autopilot, so the lineup it sees is already de-duplicated.
  // =========================================================================
  cron.schedule('45 5 * * *', async () => {
    try {
      const { autoMergeDuplicates } = require('./event-dedup');
      await autoMergeDuplicates();
    } catch (err) {
      logger.error(`[event-dedup] auto-merge run failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 3AM ET — Purge stale double-opt-in pending subscribers. A 'pending'
  // row whose confirmation link aged past the purge window (30d) never
  // confirmed; delete it so the table doesn't accrue dead rows and the email is
  // free for a fresh signup. (The link already stops confirming after 7d via
  // the lookupByToken TTL.)
  // =========================================================================
  cron.schedule('0 3 * * *', async () => {
    try {
      const { purgeStalePendingSubscribers } = require('./newsletter-subscribers');
      const removed = await purgeStalePendingSubscribers();
      if (removed > 0) logger.info(`[newsletter] Purged ${removed} stale pending subscriber(s)`);
    } catch (err) {
      logger.error(`[newsletter-pending-purge] failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY MIN — Automation runner. Fires the next step of any enrollment
  // whose next_send_at has passed. Indexed query on automation_enrollments.
  // =========================================================================
  cron.schedule('* * * * *', async () => {
    try {
      // Every-minute cadence + multi-second SendGrid sends = the next
      // tick (or an overlapping deploy instance) re-selects enrollments
      // whose cursor hasn't advanced yet — duplicate customer emails.
      await runExclusive('automation-runner', async () => {
        const AutomationRunner = require('./automation-runner');
        await AutomationRunner.processDueSteps();
      });
    } catch (err) {
      logger.error(`Automation runner tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // EVERY 15 MIN — Click-driven hot-lead watcher for new_lead drip emails (owner 2026-11-29).
  // Replaces the retired 0-of-93 automated phone-only SMS drip cron.
  // Ships 100% DARK behind GATE_NEW_LEAD_DRIP_EXTENDED; exits BEFORE acquiring DB lock while off.
  cron.schedule('*/15 * * * *', async () => {
    if (require('../config/feature-gates').newLeadDripExtendedLive?.() !== true) return;
    try {
      await runExclusive('new-lead-drip-hot-clicks', async () => {
        const { processNewLeadDripHotClicks } = require('./new-lead-drip-hot-clicks');
        await processNewLeadDripHotClicks();
      });
    } catch (err) {
      logger.error(`[new-lead-drip-hot-clicks] tick failed: ${err.code || err.name || 'error'}`);
    }
  }, { timezone: 'America/New_York' });

  // EVERY MIN — booked lead calls: the
  // 15-minute reminder, the press-1 ring at the booked time, and the 8 AM
  // bell for a time question never answered (lead-callback-scheduler.js).
  cron.schedule('* * * * *', async () => {
    try {
      await runExclusive('lead-callback-scheduler', async () => {
        await require('./lead-callback-scheduler').runLeadCallbackTick();
      });
    } catch (err) {
      logger.error(`[lead-callback-scheduler] tick failed: ${err.code || err.name || 'error'}`);
    }
  }, { timezone: 'America/New_York' });

  // EVERY MIN — retry transactional emails that SendGrid accepted but the
  // receiving server rejected for provider reputation/content/IP reasons.
  // The retry service owns bounded backoff, suppression rechecks, exact-body
  // replay, and exhaustion alerts. Hard bounces never enter this queue.
  cron.schedule('* * * * *', async () => {
    try {
      await runExclusive('transactional-email-provider-retry', async () => {
        await require('./transactional-email-provider-retry').runDueRetries();
      });
    } catch (err) {
      logger.error(`[email-provider-retry] tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // EVERY 5 MIN — resume bounce recoveries parked behind a collections dispute hold: the corrected
  // address stays staged, and the re-send goes out on the first tick after the hold is released.
  cron.schedule('*/5 * * * *', async () => {
    try {
      await runExclusive('email-bounce-recovery-held', async () => {
        await require('./email-bounce-recovery').retryHeldRecoveries();
      });
    } catch (err) {
      logger.error(`[bounce-recovery] held-recovery tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 15 MIN — Close payment-failed admin bells whose invoices are now
  // paid. The paid-invoice hook (payment-failed-alert-close.js) runs inside the
  // payment transaction; this repair pass re-judges from committed state, so a
  // bell that raced the payment still closes within one tick. Read + admin
  // bell state only: no charge, receipt or customer message.
  // =========================================================================
  cron.schedule('*/15 * * * *', async () => {
    try {
      await runExclusive('payment-failed-alert-sweep', async () => {
        const closed = await require('./payment-failed-alert-close').sweepSettledPaymentFailedAlerts();
        if (closed) logger.info(`[payment-failed-alert-close] repair sweep closed ${closed} bell(s)`);
      });
    } catch (err) {
      logger.error(`Payment-failed alert sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 15 MIN — Appointment reminders (72h, 24h) from appointment_reminders table
  // =========================================================================
  cron.schedule('*/15 * * * *', async () => {
    try {
      await runExclusive('appointment-reminders', async () => {
        const reminders = require('./appointment-reminders');
        const scan = await reminders.checkAndSendReminders();
        // Settle stale cancellation-notice leases (GATE_CANCEL_NOTICE_HOOK;
        // no-op while the gate is off) — the durable half of the
        // shared-writer cancellation-notice hook in job-status.js.
        await reminders.sweepStaleCancellationClaims();
        // After the later step ran: a failed main scan (not one customer's
        // send) must reach job_health, which records only a throwing body.
        if (scan?.scanFailed) throw new Error('appointment-reminders: reminder scan failed');
      });
    } catch (err) {
      logger.error(`Reminder check failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 5 MIN — Intelligence Bar cancel recovery (GATE_IB_CANCEL_WITH_EFFECTS follow-up). The bar's approved cancel
  // saves what the card approved (pinned invoice void and credit reversal, approved customer text, approved linked
  // visits) in the cancel transaction; if the request died after the commit, a row is still pending 10 minutes later and
  // this sweep finishes ONLY that, through the same pinned code paths, then tells the office. A row past 24 hours is only
  // reported. Queries by age, not by tick, so a dropped tick only delays it. No gate of its own: rows exist only after
  // the gated card path ran, so with the gate never on the sweep reads an empty table. runExclusive: overlapping deploy
  // instances; each row is also leased (FOR UPDATE SKIP LOCKED).
  // =========================================================================
  cron.schedule('*/5 * * * *', async () => {
    try {
      await runExclusive('ib-cancel-effect-recovery', async () => {
        const result = await require('./ib-cancel-effect-bundles').sweepIbCancelBundles();
        if (result.recovered || result.abandoned || result.reported || result.receipts || result.failed) {
          logger.info(`[ib-cancel-bundle] sweep: ${JSON.stringify(result)}`);
        }
        // A row that failed stays pending for the next tick; job health shows the failed run.
        if (result.failed > 0) throw Object.assign(new Error(`ib cancel recovery: ${result.failed} bundle(s) failed`), { code: 'SWEEP_INCOMPLETE' });
      });
    } catch (err) {
      logger.error(`IB cancel recovery sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 10 MIN — Deliver queued new-recurring welcome texts. Booking paths
  // enqueue the welcome (sms_sequences, ~1h delay) so it never lands
  // back-to-back with the appointment confirmation; this tick sends the ones
  // whose delay has elapsed. runExclusive: overlapping deploy instances
  // would double-text the same queued row.
  // =========================================================================
  cron.schedule('*/10 * * * *', async () => {
    try {
      await runExclusive('new-recurring-welcome-queue', async () => {
        const { processDueWelcomes } = require('./new-recurring-welcome-sms');
        const result = await processDueWelcomes();
        if (result.sent > 0 || result.errors > 0) {
          logger.info(`New-recurring welcome queue: ${result.sent} sent, ${result.skipped} skipped, ${result.errors} errors`);
        }
      });
    } catch (err) {
      logger.error(`New-recurring welcome queue failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 30 MIN, 6AM-6PM — Auto-dispatch rain pass. Runs at :00 and :30 so
  // each tech's consolidated rain bell lands 1 hour before their first wet
  // stop (e.g. 7:00 AM for an 8:00 AM first stop), and keeps alerts live
  // through active storms using NWS + live airport ASOS SPECI observations.
  // Notify-only: never moves a visit, never texts a customer. Dark behind
  // GATE_AUTO_DISPATCH_RAIN_PASS, read inside the pass.
  // =========================================================================
  cron.schedule('0,30 6-18 * * *', async () => {
    try {
      await runExclusive('auto-dispatch-rain-pass', async () => {
        const { runRainPass } = require('./auto-dispatch/rain-pass');
        const result = await runRainPass();
        // The pass never rejects; a run that could not finish must still
        // fail job health instead of reading as a green run with no notices.
        if (result.reason === 'error') throw new Error(result.error || 'run did not finish');
      });
    } catch (err) {
      logger.error(`Auto-dispatch rain pass failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 15 MIN — Storm watch. Probes the NWS hourly forecast at the
  // CUSTOMER coordinates of each tech's upcoming stops and nudges the
  // tech (tech_notifications, same channel as geofence prompts) when
  // heavy rain crosses the threshold inside the look-ahead. Notify-only:
  // never reschedules, never texts customers. Internally gated to ET
  // service hours + one alert per job per day. runExclusive because
  // overlapping deploy instances would double-ping techs.
  // =========================================================================
  cron.schedule('*/15 * * * *', async () => {
    try {
      await runExclusive('storm-watch', async () => {
        const StormWatch = require('./storm-watch');
        await StormWatch.sweep();
      });
    } catch (err) {
      logger.error(`Storm watch sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 15 MIN — Same-trip first-application billing-alert sweep. A
  // reserved-accept slot that sells 2+ recurring programs mints ONE
  // combined first-application invoice, linked to the reserved (priced)
  // visit; the same-trip sibling is left unpriced on purpose (covered by
  // that invoice while both share a date). If a later reschedule pulls the
  // sibling onto a different day, the invoice still charges for both. This
  // sweep re-derives every OPEN (non-settled) first-application invoice's
  // estimate group fresh and opens/refreshes or clears ONE durable admin
  // billing alert per estimate, telling the office to split it by hand —
  // it never touches the invoice or any visit row, and never holds
  // collection (owner ruling, 2026-09-27 redesign of #5021 — see
  // first-application-sibling-split.js; supersedes the per-writer
  // in-transaction alert that design used through round 9). No dedicated
  // gate: same always-on shape as tech-late-detector/unassigned-overdue-
  // detector above (an internal, idempotent, dedupe-keyed alert, no
  // customer-facing side effect). runExclusive lives INSIDE
  // runFirstApplicationSiblingSplitSweep itself, and this tick runs as a
  // SCHEDULED tick (registered through utils/scheduled-cron, not node-cron
  // directly), so runExclusive always takes runScheduled's waitForSlot
  // path here — never the fire-and-forget request path. On a genuine
  // 'no_connection' skip, runScheduled's own "no lock slot within
  // SLOT_WAIT_MAX_MS" branch has ALREADY called recordMissedTick before
  // returning (cron-lock.js) — a second recordJobStart/recordJobEnd pair
  // here recorded the SAME missed tick twice (Codex P2: the adjacent
  // followup-sla-watcher.js and call-commitments-watchdog.js cron entries
  // carry this identical extra write and are not a correct model to copy;
  // left as-is here since fixing shared cron-lock plumbing or those other
  // jobs' entries is outside this module). This tick only throws, so the
  // skip is still logged and the tick still counts as failed to whatever
  // is watching this promise — job_health itself is left to the
  // cron-lock wrapper alone.
  // =========================================================================
  cron.schedule('*/15 * * * *', async () => {
    try {
      const { runFirstApplicationSiblingSplitSweep } = require('./first-application-sibling-split');
      const result = await runFirstApplicationSiblingSplitSweep();
      if (result?.skipped && result.reason !== 'lease_held') {
        throw new Error(`First-application sibling-split sweep tick skipped: ${result.reason || 'no_connection'}`);
      }
    } catch (err) {
      logger.error(`[first-application-sibling-split] sweep tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 10 MIN — Admin alert relevance sweep (owner ruling 2026-09-28,
  // "we don't want garbage"). Marks read, with a metadata.retired audit
  // stamp, every unread admin bell whose customer / visit / invoice /
  // estimate / lead has since moved on (admin-alert-relevance.js class
  // table — never customer-contact or money-owed bells). Live by default;
  // kill switch ADMIN_ALERT_RELEVANCE=off (read at call time inside the
  // sweep). Read-only apart from notification rows. runExclusive: a deploy
  // overlap must not run two sweeps over the same page of rows.
  // =========================================================================
  cron.schedule('*/10 * * * *', async () => {
    try {
      await runExclusive('admin-alert-relevance-sweep', () => require('./admin-alert-relevance').runAdminAlertRelevanceSweep());
    } catch (err) {
      logger.error(`[alert-relevance] sweep tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 10 MIN (offset 6) — Admin alert quiet fall-off (owner 2026-11-04: "IF THE ALERT IS OVER 3 DAYS
  // OLD,, IT SHOULD FALL OFF"). Marks done, never deletes, an open admin bell row with no new activity for
  // 72 hours (the quiet policy of admin-alert-retention.js). runExclusive: a deploy overlap must not run two passes over the same page.
  // =========================================================================
  cron.schedule('6,16,26,36,46,56 * * * *', async () => {
    try {
      await runExclusive('admin-alert-quiet-fall-off', () => require('./admin-alert-retention').runAdminAlertQuietPolicy());
    } catch (err) {
      logger.error(`[alert-quiet-fall-off] tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // EVERY 10 MIN (offset 8) — GATE_TECH_STAFF_GUARDS: close the "review this booking" notices whose
  // visit no longer waits for office review (confirmed, cancelled, skipped, completed or gone), by
  // whatever path. The emitter's own retire; gate off = no query. runExclusive: one sweep at a time.
  cron.schedule('8,18,28,38,48,58 * * * *', async () => {
    if (!require('../config/feature-gates').techStaffGuardsLive()) return;
    try {
      await runExclusive('tech-unreviewed-booking-close', () => require('./tech-unreviewed-booking-alert').closeResolved());
    } catch (err) {
      logger.error(`[tech-unreviewed-booking] close tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // EVERY 10 MIN (offset 1) — Alert clear-up agent, SHADOW ONLY (owner 2026-11-26, PR 1 of 2; GATE_ALERT_CLEAR_AGENT=shadow):
  // decides for each open admin alert about a customer text, email, voicemail or missed call whether the work is done and writes
  // the verdict to alert_clear_verdicts. Closes, edits and rings no notification; texts no one. Paid model reads are capped per
  // day. Gate off = no lock, no query. runExclusive: overlapping deploy instances would pay for the same read twice.
  cron.schedule('5,15,25,35,45,55 * * * *', async () => {
    // Read at tick time (a flip needs no restart); off = no lock and no job-health row.
    if (require('../config/feature-gates').alertClearAgentMode() !== 'shadow') return;
    try {
      await runExclusive('alert-clear-agent', async () => {
        const result = await require('./alert-clear-agent').runAlertClearAgent();
        if (result && !result.skipped && result.alerts) logger.info(`[alert-clear-agent] sweep: ${JSON.stringify(result)}`);
      });
    } catch (err) {
      logger.error(`[alert-clear-agent] tick failed (${err.code || err.name || 'error'})`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 2 MIN — Cloudflare Pages build status for open blog-publish PRs.
  // Updates astro_preview_url once the preview deploy succeeds, or flips
  // the post to build_failed if it blows up. runExclusive: this tick
  // contains the scheduler-claim auto-merge (pollPost → mergeAstro for posts
  // still at publish_status='publishing' — after the scheduler's review
  // handoff that means a crash-stranded claim), and a merge plus its post-merge
  // chain must not double-run across overlapping deploy instances — the same
  // rule the autonomous-pr-poll tick below already follows. It also keeps
  // the per-poll merge cap meaningful (two concurrent ticks each merging
  // "one" PR is two merges).
  // =========================================================================
  cron.schedule('*/2 * * * *', async () => {
    try {
      await runExclusive('pages-poll', async () => {
        const PagesPoll = require('./content-astro/pages-poll');
        await PagesPoll.pollPending();
      });
    } catch (err) {
      logger.error(`Pages poll failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 2 MIN — Autonomous blog PR lifecycle. Autonomous publishes have no
  // blog_posts row, so pages-poll never tracks their PRs; this reconciles
  // autonomous_runs parked at astro_pr_pending_merge with live GitHub state:
  // human merge → completes the run (IndexNow + internal-link planning),
  // close-unmerged → fails it, and — ONLY when AUTONOMOUS_BLOG_AUTO_MERGE is
  // set (default off) — merges green + Codex-clear PRs itself, capped per
  // tick. The internal-link lane rides the same tick and cap (open link PR →
  // InternalLinkPrExecutor.runAutoMerge). runExclusive: a merge and its
  // post-merge chain must not double-run across overlapping deploy instances.
  // =========================================================================
  cron.schedule('*/2 * * * *', async () => {
    try {
      await runExclusive('autonomous-pr-poll', async () => {
        const AutonomousPrPoller = require('./content/autonomous-pr-poller');
        // Janitor first: a crash mid named-competitor approval strands the
        // run at 'publishing_named_competitor' with no other reader — park
        // it (and its claimed opportunity) for human reconciliation before
        // polling. Fail-soft so a janitor error never blocks the poll.
        try {
          const AutonomousRunner = require('./content/autonomous-runner');
          await AutonomousRunner.recoverStuckNamedCompetitorPublishes();
        } catch (janitorErr) {
          logger.warn(`Named-competitor publish janitor failed (poll continues): ${janitorErr.message}`);
        }
        await AutonomousPrPoller.pollPending();
      });
    } catch (err) {
      logger.error(`Autonomous PR poll failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 5:40AM ET — Post-publish visibility sweep. Re-runs the visibility
  // worker (live/canonical/noindex/sitemap/IndexNow/AI-readiness) for
  // content published in the last few days: blog_posts that recently went
  // live AND autonomous_runs publishes (which have no blog_posts row). The
  // one-shot check at live-flip can miss slow-propagating issues; this is
  // the bounded daily backstop. Off-peak, small batch; failures log inside
  // the sweep and never throw out of the cron.
  // =========================================================================
  cron.schedule('40 5 * * *', async () => {
    logger.info('Running: post-publish visibility sweep');
    try {
      await runExclusive('post-publish-visibility-sweep', async () => {
        const VisibilityWorker = require('./content/post-publish-visibility-worker');
        await VisibilityWorker.sweepRecentlyPublished();
        // Same daily cadence doubles as the alert dedupe: one summary text
        // for autonomous PRs parked unmerged past the threshold (Codex
        // block / red build / missing deploy — the 2-min poller retries
        // those forever and silently).
        await VisibilityWorker.alertStuckAutonomousPrs();
      });
    } catch (err) {
      logger.error(`Post-publish visibility sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 10:16AM (Tue–Fri) — Per-invoice follow-up sequences
  // Fires the next due touch for each unpaid invoice's automated chain.
  //
  // The 10am-ET jobs are STAGGERED (:03 review-followups,
  // :07 billing-retries, :12 renewal-reminders, :16 this, :20 seasonal,
  // :31 payer-statement dunning) —
  // until 2026-08-04 six of them fired at exactly 10:00, each runExclusive
  // holds a pool connection for its advisory lock for the whole run, and the
  // pileup exhausted the pool (this job failed 4 straight days; touches are
  // anchored to 10:00 so a staggered tick is still same-day). Keep any new
  // 10am job off :00.
  // =========================================================================
  cron.schedule('16 10 * * 2-5', async () => {
    logger.info('Running: invoice follow-up sequences');
    try {
      await runExclusive('invoice-followups', async () => {
        const InvoiceFollowUps = require('./invoice-followups');
        // GATE_AUTOPAY_HOLD_TIMEOUT: release Auto Pay holds that Auto Pay never acted on, before due
        // touches are read. A sweep failure is logged and never stops the touch run.
        try {
          await InvoiceFollowUps.releaseStaleAutopayHolds();
        } catch (sweepErr) {
          logger.error(`Invoice follow-ups: autopay hold timeout sweep failed: ${sweepErr.message}`);
        }
        // A customer the Day 60/90 step marked at_risk goes back to active_customer once that debt is
        // paid; nothing else clears the stage. Before the due touches, so a customer who still owes
        // another long-overdue invoice is stamped again in this run. A failure never stops the touch run.
        try {
          const cleared = await InvoiceFollowUps.clearAtRiskForSettledLongOverdue();
          if (cleared.length) logger.info(`Invoice follow-ups: ${cleared.length} customer(s) back from at_risk, long-overdue debt paid: ${cleared.join(', ')}`);
        } catch (sweepErr) {
          logger.error(`Invoice follow-ups: at-risk clear sweep failed: ${sweepErr.message}`);
        }
        const result = await InvoiceFollowUps.runPending();
        logger.info(`Invoice follow-ups done: ${result.sent} sent, ${result.skipped} skipped`);
      });
    } catch (err) {
      logger.error(`Invoice follow-ups failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // DAILY 1:16PM (Tue–Fri) — same-day catch-up for the 10:16 follow-ups above
  // (GATE_MONEY_NOTICE_CATCHUP, owner 2026-11-06). A deploy restart at 10:16 lost
  // every touch due that day: the next tick finds them past the 20-hour grace and
  // skips them for good (owner ruling 2026-08-04: first eligible day or not at
  // all). This second run is still that day, 3h16m after the 10:00 anchor, so
  // the same grace lets it send what is still due. A touch the 10:16 run sent has
  // moved to its next step's day, a held touch to the next day, so it is not due
  // again; a row left claimed by an interrupted send is not taken
  // (runPending's catchUp option). Same lock as 10:16, so the runs never overlap.
  // The Auto Pay hold sweep stays on the 10:16 run only.
  cron.schedule('16 13 * * 2-5', async () => {
    try {
      if (!require('../config/feature-gates').moneyNoticeCatchupLive()) return;
      await runExclusive('invoice-followups', async () => {
        const result = await require('./invoice-followups').runPending({ catchUp: true });
        logger.info(`Invoice follow-ups catch-up done: ${result.sent} sent, ${result.skipped} skipped`);
      });
    } catch (err) {
      logger.error(`Invoice follow-ups catch-up failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 10:42AM (Mon–Fri) — Collections SHADOW sweep (observation only).
  // Evaluates the voice contact policy for every open-balance customer,
  // upserts shadow collection_cases, and files admin proposal cards. It
  // NEVER dials, texts, or emails anyone — the sweep module imports no
  // messaging surface at all (pinned by tests). DARK unless
  // GATE_COLLECTIONS_SHADOW=true. 10:42 is an unoccupied fixed minute
  // (10am-hour stagger rule above: never :00) and sits inside the policy's
  // 9:00–18:00 ET Mon–Fri call window, so the quiet-window check reflects a
  // genuinely dialable moment instead of denying every case at dawn.
  // =========================================================================
  cron.schedule('42 10 * * 1-5', async () => {
    logger.info('Running: collections shadow sweep');
    try {
      await runExclusive('collections-shadow-sweep', async () => {
        const ShadowSweep = require('./collections/shadow-sweep');
        const result = await ShadowSweep.runShadowSweep();
        if (result.skipped) {
          logger.info(`Collections shadow sweep inert: ${result.reason}`);
        } else {
          logger.info(`Collections shadow sweep done: ${result.considered} considered, ${result.casesCreated} created, ${result.casesUpdated} updated, ${result.cardsFiled} cards`);
        }
      });
    } catch (err) {
      logger.error(`Collections shadow sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 11:23AM (Mon–Fri) — Collections AUTO-DIAL sweep (PR C, the ruled
  // fully-automatic trigger). Promotes eligible shadow/proposed cases and
  // hands them to origination, which re-runs the full contact policy at
  // dial time. DARK unless GATE_VOICE_LATE_PAYMENT_AUTODIAL=true (which
  // itself requires the master + policy gates) — gate off means ZERO reads
  // (pinned). 11:23 is an unoccupied fixed minute inside the 9:00–18:00 ET
  // call window, ~40min after the 10:42 shadow sweep so freshly proposed
  // cases are dialable the same day. Bounded: at most
  // COLLECTIONS_AUTODIAL_MAX_PER_RUN (default 2) dial attempts per run —
  // pilot pace, never a volume dialer.
  // =========================================================================
  cron.schedule('23 11 * * 1-5', async () => {
    try {
      // Gate BEFORE the lock (codex gh-r1): runExclusive itself takes a DB
      // connection, an advisory lock, and a job_health write — a fully dark
      // tick must touch NOTHING. Master on + autodial off (the supervised
      // shakedown mode) runs ONLY the orphan-approval reclamation (codex
      // gh-r7: that mode is exactly the one that creates admin orphans, and
      // nothing else ever revisits 'approved' rows).
      const { isAutoDialEnabled, isVoiceLatePaymentEnabled } = require('./collections/outbound-voice/gates');
      if (!isVoiceLatePaymentEnabled()) return; // fully dark — zero touches
      await runExclusive('collections-dial-sweep', async () => {
        const DialSweep = require('./collections/outbound-voice/dial-sweep');
        // Master RE-CHECK inside the lock (codex gh-r13): the tick can wait
        // on runExclusive — an incident flip during that wait must mean
        // fully-dark zero-touches, not "autodial-dark maintenance".
        if (!isVoiceLatePaymentEnabled()) return;
        if (!isAutoDialEnabled()) {
          const reclaimed = await DialSweep.reclaimExpiredApprovals();
          if (reclaimed) logger.info(`Collections maintenance: reclaimed ${reclaimed} expired approval(s) (autodial dark)`);
          return;
        }
        const result = await DialSweep.runCollectionsDialSweep();
        if (result.skipped) return; // gate flipped mid-tick — stay silent
        logger.info(`Collections auto-dial sweep: ${result.candidates} candidates, ${result.promoted} promoted, ${result.dialed} dial attempts, ${result.refused} refusals, ${result.reclaimed} reclaimed`);
      });
    } catch (err) {
      logger.error(`Collections auto-dial sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 3:37AM — Collections call retention sweep (PR B). Purges the
  // conversational CONTENT (transcripts, recordings) of collections_voice
  // calls older than COLLECTIONS_RETENTION_DAYS (default 90) — its own
  // shorter policy, never the inbound pipeline's. Deliberately UNGATED:
  // deletion is the conservative direction, and while the lane is dark there
  // are zero collections_voice rows so this is a provable no-op (pinned).
  // =========================================================================
  cron.schedule('37 3 * * *', async () => {
    try {
      await runExclusive('collections-retention-sweep', async () => {
        const Retention = require('./collections/outbound-voice/retention');
        const result = await Retention.runCollectionsRetentionSweep();
        if (result.considered) {
          logger.info(`Collections retention sweep: ${result.purged} purged, ${result.failed} deferred`);
        }
      });
    } catch (err) {
      logger.error(`Collections retention sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 10:05AM — Pre-visit late-balance reminders (owner directive
  // 2026-07-17). One text+email per RECURRING visit landing in 3 days when
  // the customer has a late RECURRING balance (unpaid dues / overdue
  // recurring invoices) — never ahead of one-time visits, never for
  // one-time invoice debt. Runs every day (visits land on weekends too).
  // DARK unless PREVISIT_BALANCE_REMINDER=true AND the seeded-inactive
  // previsit_balance_reminder SMS template is activated by the owner.
  // =========================================================================
  // ==========================================================================
  // Pre-visit card/Auto Pay invitation BACKSTOP (owner directive 2026-08-06):
  // catches visits the booking-time card triggers missed (held call comms,
  // post-booking plan conversions). DARK unless GATE_PREVISIT_CARD_SWEEP=true
  // AND the secure-card lane's own two levers are lit; all send policy lives
  // in requestCardForAppointment.
  // ==========================================================================
  // 10:26 — an unoccupied minute (codex #3234 r1: 10:20 collides with the
  // Monday seasonal-reactivation job; both hold runExclusive pool
  // connections, recreating the 10am pileup the stagger exists to prevent).
  cron.schedule('26 10 * * *', async () => {
    const fg = require('../config/feature-gates');
    if (fg.unifiedCardAddTriggerLive() && fg.unifiedCardAddSinceDate()) {
      logger.info('Pre-visit card invitations skipped: superseded by live GATE_UNIFIED_CARD_ADD_TRIGGER');
      return;
    }
    logger.info('Running: pre-visit card/Auto Pay invitation backstop');
    try {
      await runExclusive('previsit-card-request-sweep', async () => {
        const PrevisitCardSweep = require('./previsit-card-request-sweep');
        const result = await PrevisitCardSweep.runSweep();
        if (result.skipped === true) {
          logger.info(`Pre-visit card invitations inert: ${result.reason}`);
        } else {
          logger.info(`Pre-visit card invitations done: ${result.sent} sent, ${result.autoSecured} auto-secured, ${result.skipped} skipped of ${result.considered} (attempts ${result.attempts})`);
        }
      });
    } catch (err) {
      logger.error(`Pre-visit card invitation sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // Unified card-add sweep (owner 2026-12-04 "build 10 min"): 8 AM–7:50 PM ET every 10m + 8:17 AM monitor.
  cron.schedule('*/10 8-19 * * *', async () => {
    const mode = require('../config/feature-gates').unifiedCardAddTriggerMode();
    if (mode === 'off') return;
    try {
      await runExclusive('unified-card-add-sweep', async () => {
        const r = await require('./unified-card-add-sweep').runUnifiedCardAddSweep();
        if (r.skipped !== true) logger.info(`[unified-card-add-sweep] ${r.mode}: sent=${r.sent} shadow_send=${r.wouldSend} shadow_auto=${r.wouldAutoSecure} pre8am=${r.alertedPre8am} skipped=${r.skipped}/${r.considered}`);
      }, mode === 'shadow' ? { recordHealth: false } : undefined);
    } catch (err) { logger.error(`[unified-card-add-sweep] failed: ${err.message}`); }
  }, { timezone: 'America/New_York' });

  cron.schedule('17 8 * * *', async () => {
    const mode = require('../config/feature-gates').unifiedCardAddTriggerMode();
    if (mode === 'off') return;
    try {
      await runExclusive('unified-card-add-monitor', () => require('./unified-card-add-sweep').runCardAddMissMonitor(), mode === 'shadow' ? { recordHealth: false } : undefined);
    } catch (err) { logger.error(`[unified-card-add-monitor] failed: ${err.message}`); }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // HALF-HOURLY :19/:49, 5AM–7:49PM ET — Pre-visit pocket-reference briefs (owner GO
  // 2026-08-06): generate the visit brief for every one of TODAY's
  // scheduled visits. The 5:19 pass runs after overnight reschedules
  // settle and before route start. DARK unless GATE_PREVISIT_BRIEF=true —
  // the service guards the gate itself (single source of truth); checked
  // here too so the dark path never takes the runExclusive advisory lock.
  // :19/:49 are unoccupied minutes file-wide: the quarter-hours carry six
  // */15 runExclusive jobs (reminders, storm watch, content publishing,
  // review requests), every 5-multiple carries the */5 pack, and no
  // hourly or 5–19-hour job uses :19/:49 — the DB- and LLM-heavy
  // four-worker sweep must not queue time-sensitive sends behind its own
  // pooled connections.
  // =========================================================================
  // The 5:19 pass is the primary sweep; the later passes are the
  // idempotent backstop for visits BOOKED (or a gate FLIPPED) after it
  // ran — without them a same-day booking would never receive a brief.
  // The window runs through 19:49 because the dispatch grids book
  // half-hour slots through 19:30 (TimeGridDay). Near-free on stable
  // routes: an unchanged grounding hash skips both the LLM call and the
  // write, and the runExclusive lock is shared so overlapping ticks
  // can't double-run.
  cron.schedule('19,49 5-19 * * *', async () => {
    const PrevisitBrief = require('./previsit-brief');
    if (!PrevisitBrief.briefGateEnabled()) return;
    logger.info('Running: pre-visit brief sweep');
    try {
      await runExclusive('previsit-brief-sweep', async () => {
        const result = await PrevisitBrief.runSweep();
        if (result.skipped === true) {
          logger.info(`Pre-visit brief sweep inert: ${result.reason}`);
        } else {
          logger.info(`Pre-visit brief sweep done: ${result.generated} generated, ${result.unchanged} unchanged, ${result.skipped} skipped, ${result.failed} failed of ${result.considered}`);
        }
      });
    } catch (err) {
      logger.error(`Pre-visit brief sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // Visit access and safety flags, shadow leg (GATE_VISIT_ACCESS_FLAGS=shadow
  // on top of GATE_TYPED_DECISIONS): today's and tomorrow's open visits, each
  // asked once per state, so a repeat pass over an unchanged route is database
  // reads only. Hourly across the booking day so a same-day add or a new
  // customer text is picked up; :34 is clear of the :19/:49 brief sweep.
  cron.schedule('34 5-19 * * *', async () => {
    try {
      await runExclusive('visit-access-shadow', async () => {
        const VisitAccess = require('./typed-decisions/visit-access-shadow');
        // Retention runs whatever the gate says: stored states are dropped on
        // schedule even after the shadow is switched off.
        await VisitAccess.pruneVisitAccessStates();
        if (!require('../config/feature-gates').visitAccessSweepLive()) return;
        const result = await VisitAccess.runVisitAccessSweep();
        logger.info(`Visit access shadow done: ${result.recorded} recorded, ${result.unchanged} unchanged, ${result.skipped} skipped, ${result.failed} failed of ${result.considered}`);
      });
    } catch (err) {
      logger.error(`Visit access shadow failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  cron.schedule('5 10 * * *', async () => {
    logger.info('Running: pre-visit balance reminders');
    try {
      await runExclusive('previsit-balance-reminder', async () => {
        const PrevisitBalanceReminder = require('./previsit-balance-reminder');
        const result = await PrevisitBalanceReminder.runSweep();
        if (result.skipped === true) {
          logger.info(`Pre-visit balance reminders inert: ${result.reason}`);
        } else {
          logger.info(`Pre-visit balance reminders done: ${result.sent} sent, ${result.skipped} skipped of ${result.considered}`);
        }
      });
    } catch (err) {
      logger.error(`Pre-visit balance reminders failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 10:31AM (Tue–Fri) — Payer statement dunning (Phase 2 — P4)
  // Fires the next due AP reminder for each unpaid NET-terms statement past its
  // due date. Gated behind GATE_PAYER_STATEMENTS (runPending no-ops when off).
  // Staggered 15m after the per-invoice sequences (now at :16 in the 10am
  // stagger plan) so the two dunning sweeps never contend for the pool.
  // Never contacts the homeowner — AP inbox only.
  // =========================================================================
  cron.schedule('31 10 * * 2-5', async () => {
    logger.info('Running: payer statement dunning');
    try {
      await runExclusive('payer-statement-followups', async () => {
        const StatementFollowups = require('./payer-statement-followups');
        const result = await StatementFollowups.runPending();
        logger.info(`Payer statement dunning done: ${result.sent} sent, ${result.skipped} skipped`);
      });
    } catch (err) {
      logger.error(`Payer statement dunning failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 10 MIN (:04, :14, …) — Estimate sent ⇒ Waves Assessment closed
  // (GATE_ESTIMATE_SENT_CLOSES_ASSESSMENT; returns before any read when off).
  // Owner ruling 2026-10-04. A sweep over durable state — an open assessment
  // visit and a sent estimate for the same customer — instead of a hook on
  // every estimate send path. Reads a handful of rows; off the :00 / :05
  // minutes the heavier jobs use.
  // =========================================================================
  // An explicit list: node-cron 3 reads `4-59/10` as minutes divisible by 10.
  cron.schedule('4,14,24,34,44,54 * * * *', async () => {
    try {
      await runExclusive('assessment-estimate-closeout', async () => {
        const sweep = await require('./assessment-estimate-closeout').closeAssessmentsWithSentEstimates();
        if (sweep.closed) logger.info(`Assessment closeout on estimate sent: ${sweep.closed} closed of ${sweep.candidates}`);
      });
    } catch (err) {
      logger.error(`Assessment closeout on estimate sent failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 11:37AM — Invoice-issued visit closeout retry
  // (GATE_INVOICE_ISSUED_CLOSES_VISIT; a no-op when off). Every send and
  // payment rail runs the closeout once, best-effort; this is the only retry
  // for a run that failed, never happened or was refused for the moment
  // (GitHub r1 P1, r3 P1 ×2 + P2 #5886). Every day, on its own minute — not
  // the Tue–Fri dunning tick — so a visit never waits out a weekend. Outside
  // the 10am hour and its stagger plan; reads a handful of rows.
  // =========================================================================
  cron.schedule('37 11 * * *', async () => {
    try {
      await runExclusive('invoice-issued-closeout-retry', async () => {
        const sweep = await require('./invoice-issued-closeout').retryIssuedInvoiceCloseouts();
        if (sweep.retried) logger.info(`Invoice-issued closeout retry: ${sweep.retried} retried, ${sweep.closed} closed`);
        // Settled-statement child closeouts that failed or never ran have no
        // other retry (GitHub r10 P2 #4127). Here, not on the Tue–Fri dunning
        // tick it used to ride: a child must not wait out a weekend either
        // (GitHub r4 P2 #5886). Gated on the same flag inside.
        const statements = await require('./invoice-issued-closeout').retrySettledStatementCloseouts();
        if (statements.retried) logger.info(`Settled-statement closeout retry: ${statements.retried} retried, ${statements.closed} closed`);
      });
    } catch (err) {
      logger.error(`Invoice-issued closeout retry failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // WEEKDAYS 11:47AM — Quiet overdue invoices. Owner 2026-10-24: one standing Billing bell
  // lists the open self-pay invoices no reminder reaches (paused with no end,
  // stopped, finished, Auto Pay hold 7+ days, never set up); it rings only
  // when an invoice joins and closes itself when the list is empty. After the
  // 10:16 dunning run, so an invoice that run adopts or re-arms is never
  // listed as quiet; outside the 10am stagger plan. Sends nothing to a customer.
  // =========================================================================
  cron.schedule('47 11 * * 1-5', async () => {
    try {
      await runExclusive('quiet-overdue-invoices', async () => {
        const result = await require('./quiet-overdue-invoices').runQuietOverdueList();
        logger.info(`Quiet overdue invoices: ${result.count ?? 0} listed (${result.outcome})`);
      });
    } catch (err) {
      logger.error(`Quiet overdue invoices failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 8:20AM — Follow-up due alerts. Owner 2026-11-02 (B1): a flagged follow-up that is due
  // and has no later visit gets one Schedule bell on its due date (link to the
  // customer page, where the owner books); the ones already more than 3 days
  // past due share one catch-up bell. Each run closes the bells whose
  // follow-up got booked. Admin notifications only: books nothing, sends
  // nothing to a customer.
  // =========================================================================
  cron.schedule('20 8 * * *', async () => {
    try {
      await runExclusive('followup-due-alerts', async () => {
        const result = await require('./followup-due-alerts').runFollowupDueAlerts();
        logger.info(`Follow-up due alerts: ${result.raised ?? 0} raised, ${result.closed ?? 0} closed, ${result.listed ?? 0} on the catch-up list (${result.outcome || result.skipped})`);
      });
    } catch (err) {
      logger.error(`Follow-up due alerts failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 15 MIN, 8AM-8PM — Caller callback late bell. Owner 2026-11-04 (option A): a new-lead
  // caller who said they would call us back gets ONE Leads bell when that
  // callback is late: at the time they named, else 2 business hours after the
  // call. Each run closes the bells whose caller called or texted, whom a
  // person reached, who got a visit, or whose lead closed. It also closes the
  // caller's own promise when they called, texted or a person followed up.
  // Nothing goes to the caller.
  // Minutes 5, 20, 35 and 50 as a LIST: node-cron 3 reads a stepped range such
  // as '5-59/15' as the range values divisible by the step (15, 30, 45), which
  // dropped one run an hour and moved the rest onto the pager's minutes.
  // =========================================================================
  cron.schedule('0 5,20,35,50 8-20 * * *', async () => {
    try {
      await runExclusive('caller-callback-bell', async () => {
        const result = await require('./caller-callback-bell').runCallerCallbackBell();
        // The promises part prints only when a promise was closed.
        const promises = result.promisesClosed ? `, ${result.promisesClosed} promises closed` : '';
        logger.info(`Caller callback bell: ${result.raised ?? 0} raised, ${result.closed ?? 0} closed${promises} (${result.outcome || result.skipped})`);
      });
    } catch (err) {
      logger.error(`Caller callback bell failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 15 MIN, 7AM-8PM — Call booking check (owner 2026-11-22, "fix"). One
  // Schedule bell for each open visit the call agent booked whose service is a
  // plan while the call named a one-time service. The bell closes itself when
  // the visit is corrected, done or cancelled. Read-only; nothing goes to a
  // customer. Minutes 13, 28, 43 and 58 as a list: node-cron 3 reads a stepped
  // range as the range values divisible by the step.
  // =========================================================================
  cron.schedule('0 13,28,43,58 7-20 * * *', async () => {
    try {
      await runExclusive('call-booking-check', async () => {
        const result = await require('./call-booking-check').runCallBookingCheck();
        logger.info(`Call booking check: ${result.raised ?? 0} raised, ${result.closed ?? 0} closed (${result.outcome || result.skipped})`);
      });
    } catch (err) {
      logger.error(`Call booking check failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 7:35AM — Estimate no-time-soon check (owner 2026-11-09, option C). One
  // Estimates bell per open estimate whose booking page shows no time within 7
  // days; it closes itself when the problem is gone. Read-only: no paid call
  // (paidCalls: false), nothing sent to a customer, writes only admin
  // notification rows. No GATE_* (owner rule 2026-11-05).
  // =========================================================================
  cron.schedule('35 7 * * *', async () => {
    try {
      await runExclusive('estimate-no-time-soon-check', async () => {
        const result = await require('./estimate-no-time-soon-check').runEstimateNoTimeSoonCheck();
        logger.info(`Estimate no-time-soon check: ${result.candidates} open, ${result.raised} raised, ${result.closed} closed`);
      });
    } catch (err) {
      logger.error(`Estimate no-time-soon check failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // HOURLY :50, 9 AM to 7 PM ET — Paid-at-the-visit receipt check (owner 2026-11-18). One
  // Billing bell per invoice paid at its visit that still has no receipt after 2
  // hours (a tender sheet recorded the payment and no receipt went out); it closes
  // itself once the receipt goes out. Read-only: sends nothing to a customer,
  // writes only admin notification rows. No GATE_* (owner rule 2026-11-05).
  // The plain hour range is deliberate: node-cron 3 reads a stepped range oddly.
  // =========================================================================
  cron.schedule('0 50 9-19 * * *', async () => {
    try {
      await runExclusive('paid-visit-receipt-check', async () => {
        const result = await require('./paid-visit-receipt-check').runPaidVisitReceiptCheck();
        logger.info(`Paid-visit receipt check: ${result.raised} raised, ${result.closed} closed`);
      });
    } catch (err) {
      logger.error(`Paid-visit receipt check failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // MONDAYS 9:20AM — Monday review bell. Owner 2026-11-02 ("build all", B2): one needs-you bell a
  // week for the work that sits: needs-you alerts unread 14+ days, overdue
  // promises, completed visits with only a draft invoice, open past visits. The
  // key is the ET Monday date, so a rerun the same day writes nothing; last
  // week's row closes first. Sends nothing to a customer.
  // =========================================================================
  cron.schedule('20 9 * * 1', async () => {
    try {
      await runExclusive('monday-review-bell', async () => {
        const result = await require('./monday-review-bell').runMondayReview();
        logger.info(`Monday review bell: ${result.count ?? 0} list(s) (${result.outcome || result.skipped})`);
      });
    } catch (err) {
      logger.error(`Monday review bell failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // TUESDAYS 9:40AM — Stale-rule check (owner request 2026-11-24). Reads the last 60 days of admin
  // bells that say the system held an action for a person, and rings ONE bell a week (key = ISO week)
  // when a held action was handled by hand in at least half of 3+ bells: the rule behind it may be out of date. No bell
  // when nothing is flagged. Read-only: sends nothing to a customer, writes one admin notification
  // row. No GATE_* (owner rule 2026-11-05).
  // =========================================================================
  cron.schedule('40 9 * * 2', async () => {
    try {
      await runExclusive('stale-rule-check', async () => {
        const result = await require('./stale-rule-check').runStaleRuleCheck();
        logger.info(`Stale-rule check: ${result.flagged} group(s) flagged (${result.outcome})`);
      });
    } catch (err) {
      logger.error(`Stale-rule check failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // MONDAYS 7:58AM + 1:58PM — Bad inbound calls per lead source (owner 2026-11-26, "ok build"). One
  // admin notification for the last Monday-to-Sunday week: per source, inbound calls, answered by a
  // person, voicemail, each bad-call reason and the median answer time. The week-named dedupe key
  // makes the 1:58PM run a no-op after a successful raise, so a failed run or a deploy over 7:58
  // still reports that week. Read-only: sends nothing to a customer. No GATE_* (owner rule 2026-11-05).
  // =========================================================================
  cron.schedule('58 7,13 * * 1', async () => {
    try {
      await runExclusive('bad-call-count-weekly', async () => {
        const result = await require('./call-bad-call-count').runWeeklyBadCallAlert();
        logger.info(`Bad-call count: ${result.calls} call(s), ${result.invalid} bad (${result.outcome || result.skipped})`);
      });
    } catch (err) {
      logger.error(`Bad-call count failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // WEDNESDAYS 7:00AM + 1:00PM — Waves Pest Insider planner. Issues go out on the 1st and 3rd
  // Thursday of the month; the day before, this plans and builds the issue with the real builder
  // and records it in pest_insider_issues. Any other Wednesday it does nothing.
  // GATE_PEST_INSIDER_AUTO_SEND off (default): the row only (shadow, or skipped with the reason);
  // nothing is sent. On: the issue becomes a draft for its readers, and the proof step emails the
  // owner an FYI copy and queues it for Thursday 7:00 AM ET. The 1:00 PM run is the catch-up for a
  // missed, failed or refused 7:00 AM tick, and the last one (finalTick): an issue that still
  // cannot go out then raises one admin notification, unless the proof step already raised one.
  // =========================================================================
  for (const [expression, finalTick] of [['0 7 * * 3', false], ['0 13 * * 3', true]]) {
    cron.schedule(expression, async () => {
      try {
        await runExclusive('pest-insider-issue-planner', () => require('./pest-insider/schedule').runIssuePlanner({ finalTick }));
      } catch (err) {
        logger.error(`Pest Insider planner failed: ${err.message}`);
      }
    }, { timezone: 'America/New_York' });
  }

  // =========================================================================
  // DAILY 8AM — Morning banner. Owner
  // 2026-11-03 ("ok add", choice C): ONE phone banner says how many items wait for the owner and
  // opens his alert list. Push only, admin phones only, nothing when zero wait. runExclusive stops
  // two instances running together; the send itself takes a per-ET-day sms_send_claims row, so a
  // deploy overlap or a restart after the run cannot send a second banner the same day. Sends
  // nothing to a customer.
  // =========================================================================
  cron.schedule('0 8 * * *', async () => {
    try {
      // runMorningBanner logs its own one line with the count and never throws;
      // surface its fixed `error` code inside runExclusive so job health records
      // delivery/claim failures instead of a false success.
      await runExclusive('morning-banner', async () => {
        const result = await require('./morning-banner').runMorningBanner();
        if (result?.error || result?.uncertain) {
          throw new Error(`morning banner: ${result.error || 'delivery_uncertain'}`);
        }
        return result;
      });
    } catch (err) {
      logger.error(`Morning banner failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 9AM — "Call today" estimate banner. Owner 2026-11-19 (plan page "Lead to Customer
  // Plan", phase 1): ONE phone banner says how many estimates are on the Estimates page's own Call
  // today list, and opens it. Push only, admin phones only, nothing when the list
  // is empty. runExclusive stops two instances running together; the send takes a per-ET-day
  // sms_send_claims row, so a deploy overlap or a restart cannot send a second banner. Sends
  // nothing to a customer.
  // =========================================================================
  cron.schedule('0 9 * * *', async () => {
    try {
      // runEstimateCallTodayPush logs its own one line with the count and never throws; it reports a failed count, claim
      // or delivery in an `error` field (a fixed code). Throw that inside the callback so job health records the run
      // as failed. A skip (nothing on the list, already sent, no device) stays a success.
      await runExclusive('estimate-call-today-push', async () => {
        const result = await require('./estimate-call-today-push').runEstimateCallTodayPush();
        if (result?.error) throw new Error(`estimate call-today push: ${result.error}`);
        return result;
      });
    } catch (err) {
      logger.error(`Estimate call-today push failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 7:23AM — Unbilled visits. Owner 2026-10-25 (Air Jobs Plan step 3): one standing
  // Billing bell lists the visits done in the last 30 days with no invoice,
  // read from the Billing recovery page's own list, so the bell and the page
  // never disagree. It replaces the c02 check that ran on the owner's MacBook
  // Air. Rings only when a visit joins and closes itself when the list is
  // empty. Bills nothing and sends nothing to a customer.
  // =========================================================================
  cron.schedule('23 7 * * *', async () => {
    try {
      await runExclusive('unbilled-visits-list', async () => {
        const result = await require('./unbilled-visits-list').runUnbilledVisitsList();
        logger.info(`Unbilled visits: ${result.count ?? 0} listed (${result.outcome})`);
      });
    } catch (err) {
      logger.error(`Unbilled visits failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 7:37AM — Emailed invoices not linked to Spark. Owner 2026-11-05: one standing Tax bell
  // lists, by vendor, the emailed vendor invoices dated 3 to 14 days ago whose
  // paying bank or card line is on an account outside INVOICE_OK_ACCOUNT_LABELS,
  // or was not found. Rings only when a vendor joins and closes itself when the
  // list is empty. Reads expenses and bank lines; sends nothing to a customer.
  // =========================================================================
  cron.schedule('37 7 * * *', async () => {
    try {
      await runExclusive('invoice-not-on-spark', async () => {
        const result = await require('./invoice-not-on-spark').runInvoiceNotOnSpark();
        logger.info(`Invoice not on Spark: ${result.count ?? 0} vendors listed (${result.outcome || result.skipped})`);
      });
    } catch (err) {
      logger.error(`Invoice not on Spark failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 6:00PM ET — Owner-only business card daily spend digest (owner ruling
  // 2026-12-01, "build all"). Summarizes approved-account Plaid debits staged in
  // the last 24h; silent when zero new charges posted. Zero customer comms.
  // =========================================================================
  cron.schedule('0 18 * * *', async () => {
    try {
      await runExclusive('card-spend-daily-digest', async () => {
        const result = await require('./card-spend-alerts').runCardSpendDailyDigest();
        logger.info(`Card spend daily digest: ${result.count ?? 0} charge(s) (${result.skipped || (result.sent ? 'sent' : 'deduped')})`);
      });
    } catch (err) {
      logger.error(`Card spend daily digest failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 7:43AM — Cash forecast low week. Owner 2026-11-04 D4 A: one standing owner-only bell when a week
  // of the next 13 ends below the owner's floor on the expected line. Rings only when
  // a low week first appears and closes itself when no week is below the floor.
  // Reads the forecast (Plaid's free /accounts/get, Stripe's balance, the portal's
  // own data); sends nothing to a customer.
  // =========================================================================
  cron.schedule('43 7 * * *', async () => {
    try {
      await runExclusive('cash-forecast-low-week', async () => {
        const result = await require('./cash-forecast/low-week-bell').runCashForecastLowWeek();
        logger.info(`Cash forecast low week: ${result.count ?? 0} weeks below the floor (${result.outcome || result.skipped}${result.reason ? `: ${result.reason}` : ''})`);
      });
    } catch (err) {
      logger.error(`Cash forecast low week failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 5 MIN (offset one minute) — Delayed gratitude replies
  // Independent of the scheduled-SMS sweep: queued operational sends never
  // wait behind courtesy replies, and a stalled scheduled-SMS recovery never
  // runs a gratitude reply past its ten-minute deadline. The five-minute
  // cadence fits the eight-minute eligibility window.
  // No cron lease: runExclusive would pin a pool connection for the whole
  // sweep, and each send already holds a second one through the provider call
  // while Twilio's own sms_log insert needs a third (DB_POOL_MAX=2 is
  // supported). Overlap is safe without it — every claim is send-once per
  // inbound under the thread lock — so an in-process guard only skips a tick
  // that would overlap this instance's still-running sweep.
  // =========================================================================
  let gratitudeSweepRunning = false;
  // An explicit list: node-cron 3 reads `1-59/5` as minutes divisible by 5.
  cron.schedule('1,6,11,16,21,26,31,36,41,46,51,56 * * * *', async () => {
    if (!isEnabled('smsGratitudeReplies') || gratitudeSweepRunning) return;
    gratitudeSweepRunning = true;
    try {
      const result = await require('./sms-auto-send').processGratitudeAutoSendCandidates();
      if (result?.attempted) logger.info(`[sms-gratitude] delayed send sweep: ${result.sent} sent of ${result.attempted} attempted`);
    } catch (err) {
      logger.warn(`[sms-gratitude] delayed send sweep failed: ${err.message}`);
    } finally {
      gratitudeSweepRunning = false;
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 5 MIN (offset three minutes) — Unanswered-text replies
  // A suggested reply still waiting after two open hours goes out on its own
  // (sms-unanswered-reply.js, GATE_SMS_UNANSWERED_REPLY read at call time).
  // Same shape as the gratitude sweep above: no cron lease (each send holds
  // pool connections through the provider call), claims are send-once per
  // inbound under the thread lock, and the in-process guard only skips a tick
  // that would overlap this instance's still-running sweep.
  // =========================================================================
  let unansweredSweepRunning = false;
  // An explicit list: node-cron 3 reads `3-59/5` as minutes divisible by 5.
  cron.schedule('3,8,13,18,23,28,33,38,43,48,53,58 * * * *', async () => {
    const unanswered = require('./sms-unanswered-reply');
    // Runs while the variable is present at all: after a rollback to false it
    // still repairs answered-card labels, and sends nothing.
    if (!unanswered.unansweredClaimsPossible() || unansweredSweepRunning) return;
    unansweredSweepRunning = true;
    try {
      const result = await unanswered.processUnansweredReplyCandidates();
      // Every run that read anything, refusals included: the rollout is judged
      // on what was held back and why (docs/sms-unanswered-reply.md).
      if (result?.scanned || result?.attempted) {
        const refused = Object.entries(result.refused || {}).map(([why, n]) => `${why}=${n}`).join(' ') || 'none';
        logger.info(`[sms-unanswered] sweep: scanned=${result.scanned} attempted=${result.attempted} sent=${result.sent} shadow=${result.shadowWouldSend || 0} refused: ${refused}`);
      }
    } catch (err) {
      // name/code only: knex errors can carry bound customer text (PII)
      logger.warn(`[sms-unanswered] sweep failed: ${[err?.name || 'Error', err?.code].filter(Boolean).join(' ')}`);
    } finally {
      unansweredSweepRunning = false;
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 5 MIN (offset four minutes) — Portal Messages: Waves AI step-in
  // A portal message that waited 120 open minutes with no answer from a person gets the night step's turn
  // (portal-messages-day-ai.js, GATE_PORTAL_MESSAGES_DAY_AI read at call time). Gate off: nothing is loaded
  // or read. No cron lease: the claim on each message is one conditional UPDATE, so a second process does
  // nothing with a message the first took; the in-process guard only skips an overlapping tick.
  // =========================================================================
  let portalDayAiRunning = false;
  // An explicit list: node-cron 3 reads `4-59/5` as minutes divisible by 5.
  cron.schedule('4,9,14,19,24,29,34,39,44,49,54,59 * * * *', async () => {
    if (!require('../config/feature-gates').portalMessagesDayAiLive?.() || portalDayAiRunning) return;
    portalDayAiRunning = true;
    try {
      const counts = await require('./portal-messages-day-ai').answerWaitingMessages();
      if (counts?.scanned > 0) {
        logger.info(`[portal-day-ai] sweep: scanned=${counts.scanned} answered=${counts.answered} silent=${counts.silent} leftForTeam=${counts.leftForTeam} capped=${counts.capped} superseded=${counts.superseded} failed=${counts.failed}`);
      }
    } catch (err) {
      // name/code only: knex errors can carry bound customer text (PII)
      logger.warn(`[portal-day-ai] sweep failed: ${[err?.name || 'Error', err?.code].filter(Boolean).join(' ')}`);
    } finally {
      portalDayAiRunning = false;
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 5 MIN — Process scheduled SMS sends
  // =========================================================================
  cron.schedule('*/5 * * * *', async () => {
    try {
      const now = new Date();
      let scheduled = [];
      try {
        await recoverStaleScheduledSmsClaims(now);
        // Stranded-finalization recovery: a crash after a deferred
        // completion/invoice row settled 'sent' but before its
        // finalization hook ran leaves finalize_pending stamped (written
        // atomically with the settlement). Convert those to bounded
        // finalize_only rows — the executor re-runs ONLY the idempotent
        // state steps, never resending the SMS. The 5-minute age floor
        // keeps this from racing an in-flight first pass.
        try {
          const strandedFinalize = await db('sms_log')
            .where({ status: 'sent' })
            .whereRaw("metadata->>'finalize_pending' = 'true'")
            .where('updated_at', '<', new Date(now.getTime() - 5 * 60 * 1000))
            .update({
              status: 'scheduled',
              scheduled_for: now,
              updated_at: new Date(),
              metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('finalize_only', true, 'finalize_attempts', COALESCE((metadata->>'finalize_attempts')::int, 0) + 1)"),
            });
          if (strandedFinalize) {
            logger.warn(`[scheduled-sms] recovered ${strandedFinalize} stranded deferred-send finalization(s)`);
          }
        } catch (recErr) {
          logger.warn(`[scheduled-sms] stranded-finalization recovery failed: ${recErr.message}`);
        }
        // Terminal-hook twin of the recovery above: a blocked/failed row
        // whose onTerminal hook threw (or died mid-run) keeps its
        // terminal_pending stamp — re-run the idempotent handoff bounded
        // instead of losing the obligation with the terminal row.
        try {
          const { sweepPendingTerminalHooks } = require('./messaging/deferred-replay-registry');
          const term = await sweepPendingTerminalHooks({ now });
          if (term.candidates) {
            logger.warn(`[scheduled-sms] re-ran ${term.reran}/${term.candidates} pending terminal hook(s)`);
          }
        } catch (termErr) {
          logger.warn(`[scheduled-sms] pending terminal-hook sweep failed: ${termErr.message}`);
        }
        scheduled = await claimDueScheduledSms(now);
      } catch (err) {
        // Nothing is sent this tick, and a claim that keeps throwing stops
        // every scheduled text. name/code only: knex errors can carry bound
        // customer text (PII); job_health keeps the digit-masked message.
        logger.error(`[scheduled-sms] claim failed, no scheduled texts sent this tick: ${[err?.name || 'Error', err?.code].filter(Boolean).join(' ')}`);
        await recordLeaseFreeJobEnd(SCHEDULED_SMS_CLAIM_JOB, now.getTime(), err);
        return;
      }
      await recordLeaseFreeJobEnd(SCHEDULED_SMS_CLAIM_JOB, now.getTime(), null);

      for (const msg of scheduled) {
        // Decision linkage is read FRESH after each terminal update, not
        // from the claim snapshot: the cancel route can transfer parked
        // decision ids onto this row while the provider send is in flight,
        // and those must still be resolved/reopened here.
        const readFreshMeta = async () => {
          const fresh = await db('sms_log').where({ id: msg.id }).first('metadata');
          const raw = fresh?.metadata;
          if (typeof raw === 'string') {
            try { return JSON.parse(raw); } catch { return {}; }
          }
          return raw || {};
        };
        try {
          const claimMeta = typeof msg.metadata === 'string'
            ? (() => { try { return JSON.parse(msg.metadata); } catch { return {}; } })()
            : (msg.metadata || {});
          // finalize_only: a deferred-completion row whose SMS already
          // DELIVERED but whose post-delivery finalization (invoice flip,
          // review mark, receipt claim — all idempotent) failed on a
          // transient error. Re-run ONLY the finalization; never resend.
          // Bounded, then closed loudly — the SMS itself is long gone.
          if (claimMeta.finalize_only === true) {
            const completedAt = new Date();
            const finalizeAttempts = Number(claimMeta.finalize_attempts) || 1;
            const { finalizeDeferredReplay } = require('./messaging/deferred-replay-registry');
            // provider_message_id was stamped with the settlement (or
            // recovered from the provider log by the crash/stale paths):
            // finalizers that settle once-ever claims key on the accepted
            // SID, and retrying without it would release a claim for a
            // message Twilio already delivered.
            const fin = (await finalizeDeferredReplay(claimMeta.entry_point, claimMeta, { retry: true, customerId: msg.customer_id, providerMessageId: claimMeta.provider_message_id || null, deliveredAt: msg.created_at || null })) || { ok: true };
            if (fin.ok || finalizeAttempts >= SCHEDULED_SMS_MAX_ATTEMPTS) {
              // finalize_pending clears on BOTH outcomes or the stranded-
              // finalization sweep would convert this row forever.
              await db('sms_log').where({ id: msg.id, status: 'sending' }).update({
                status: 'sent',
                updated_at: completedAt,
                metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('finalize_pending', false)"),
              });
              if (!fin.ok) {
                logger.error(`[scheduled-sms] deferred-completion finalization EXHAUSTED for ${msg.id} (record ${claimMeta.service_record_id || 'unknown'}) — invoice/review state may need manual sync`);
              }
            } else {
              await db('sms_log').where({ id: msg.id, status: 'sending' }).update({
                status: 'scheduled',
                scheduled_for: new Date(Date.now() + 15 * 60 * 1000),
                updated_at: completedAt,
                metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('finalize_attempts', ?::int)", [finalizeAttempts + 1]),
              });
            }
            continue;
          }
          // Deferred estimate follow-up replay: overnight the recipient may
          // have accepted/declined the estimate, booked or paid through the
          // email leg, or replied — states the immediate sender suppresses
          // via safetyGate. Re-run that same gate before dispatching the
          // stale touch (the helper fails open on read errors).
          // Deferred-replay staleness recheck (messaging/deferred-replay-
          // registry.js): the world moves between a night enqueue and the
          // 8 AM dispatch — estimates get accepted, invoices paid, visits
          // cancelled, leads advance, contracts signed, sequences ended by
          // a reply. Each deferral entry point registers its own recheck;
          // a read failure is retryable-ineligible (fail closed on both
          // sides of the attempt cap — never send unverified state).
          // The deferred recheck's answer, kept for the real text this replay sends (replayBodyFor).
          let deferredRecheck = null;
          {
            const { recheckDeferredReplay, runTerminalHookDurably, requiresTerminalHook } = require('./messaging/deferred-replay-registry');
            // Same enrichment the finalize call gets below: several
            // enqueue sites store the customer only on sms_log.customer_id
            // (not in metadata), and a recheck that keys on customer state
            // — the lead-menu intake status, quiet-hours prefs — would
            // silently pass as eligible without it.
            // to_phone rides along too: recipient-frozen rows (contact
            // fan-out) revalidate that the queued number still belongs to
            // an authorized recipient, and the row column is the only
            // durable home of that number.
            const recheckMeta = {
              ...claimMeta,
              customer_id: claimMeta.customer_id || msg.customer_id || null,
              to_phone: claimMeta.to_phone || msg.to_phone || null,
            };
            const recheck = await recheckDeferredReplay(claimMeta.entry_point, recheckMeta);
            deferredRecheck = recheck;
            if (recheck && recheck.eligible === false) {
              // A recheck that names its own retry time (a customer quiet
              // window with a known end) reschedules straight to it and
              // REFUNDS the claimed attempt — this is a scheduled wait,
              // not a failed try, and the bounded 15-minute ladder is
              // reserved for genuinely unverifiable state.
              const namedRetryAt = recheck.retryAt && !Number.isNaN(new Date(recheck.retryAt).getTime())
                ? new Date(recheck.retryAt)
                : null;
              if (recheck.retryable && namedRetryAt) {
                await db('sms_log').where({ id: msg.id, status: 'sending' }).update({
                  status: 'scheduled',
                  scheduled_for: namedRetryAt,
                  updated_at: new Date(),
                  metadata: db.raw(`
                    COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
                      'scheduled_sms_attempts',
                      GREATEST(
                        CASE
                          WHEN COALESCE(metadata->>'scheduled_sms_attempts', '') ~ '^[0-9]+$'
                            THEN (metadata->>'scheduled_sms_attempts')::int - 1
                          ELSE 0
                        END,
                        0
                      )
                    )
                  `),
                });
                logger.info(`[scheduled-sms] deferred replay ${msg.id} (${claimMeta.entry_point}) waiting on ${recheck.reason} — rescheduled for ${namedRetryAt.toISOString()} (attempt refunded)`);
              } else if (recheck.retryable && (Number(claimMeta.scheduled_sms_attempts) || 1) < SCHEDULED_SMS_MAX_ATTEMPTS) {
                await db('sms_log').where({ id: msg.id, status: 'sending' }).update({
                  status: 'scheduled',
                  scheduled_for: new Date(Date.now() + 15 * 60 * 1000),
                  updated_at: new Date(),
                });
                logger.warn(`[scheduled-sms] deferred replay ${msg.id} (${claimMeta.entry_point}) state unverifiable — held for retry`);
              } else {
                // terminal_pending stamped ATOMICALLY with the flip (same
                // contract as finalize_pending): a crash or throwing hook
                // after this write must leave a durable obligation the
                // terminal-hook sweep can find.
                await db('sms_log').where({ id: msg.id, status: 'sending' }).update({
                  status: 'blocked',
                  updated_at: new Date(),
                  metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('blocked_reason', ?, 'terminal_pending', ?::boolean)", [`stale_replay:${recheck.reason || 'unknown'}`, requiresTerminalHook(claimMeta.entry_point)]),
                });
                logger.info(`[scheduled-sms] deferred replay ${msg.id} (${claimMeta.entry_point}) suppressed: ${recheck.reason || 'recheck-exhausted'}`);
                // A suppressed replay will never deliver — same obligation
                // handoff as a terminal provider block (claim releases,
                // fallback arms, status flips into the admin lane).
                // Durable: a throwing hook leaves terminal_pending stamped
                // for the bounded re-run sweep.
                await runTerminalHookDurably(msg.id, claimMeta.entry_point, recheckMeta);
              }
              continue;
            }
            // dispatch_completion_deferred's recheck (#4634 round 9): the
            // completion/report still sends, but the invoice went
            // uncollectible overnight (settled zero-due, moved to a payer,
            // voided) — strip the now-stale pay-link line from the FROZEN
            // body before it reaches the provider, and drop
            // mark_invoice_delivery so finalize below never marks a pay
            // link "delivered" that was never actually sent. Persisted
            // under the same claimed-row guard the review-ask strip above
            // uses (this row is 'sending' from claimDueScheduledSms), and
            // idempotent: a body with no pay_url left (an earlier partial
            // attempt already stripped it) is returned unchanged, and
            // removing an already-absent 'mark_invoice_delivery' key is a
            // no-op.
            if (recheck && recheck.stripPayLink === true && claimMeta.pay_url) {
              const { stripPayLinkLineFromBody } = require('./dispatch-completion-deferred');
              const strippedBody = stripPayLinkLineFromBody(msg.message_body, claimMeta.pay_url);
              if (strippedBody === null) {
                // An operator-edited template that was ONLY the invoice
                // line has no safe body left to send — never restore the
                // original (link-bearing) text and never send an empty
                // one (#4634 round-10 P2). Suppress through the exact same
                // terminal path an ordinary eligible:false recheck refusal
                // takes above: blocked status, claim release, review
                // fallback armed via onTerminal.
                // A dispute-hold suppression is this invoice's only pay-link
                // delivery: queue it onto the scheduled-invoice sender FIRST
                // (owner ruling 2026-09-30). A queue failure throws into this
                // row's bounded retry ladder instead of blocking it unqueued.
                // The hand-over, the ownership marker and the terminal sms_log write are ONE
                // transaction (blockPayLinkOnlyReplay): a crash between them can never leave the
                // sender owning the link while this original text is replayed.
                await require('./dispatch-completion-deferred').blockPayLinkOnlyReplay({
                  msgId: msg.id,
                  blockedReason: `stale_replay:${recheck.reason || 'pay-link-only-body'}`,
                  terminalPending: requiresTerminalHook(claimMeta.entry_point),
                  invoiceId: claimMeta.invoice_id || null,
                  serviceRecordId: claimMeta.service_record_id || null,
                  handOver: recheck.reason === 'collections-dispute-hold' && Boolean(claimMeta.invoice_id),
                });
                logger.info(`[scheduled-sms] deferred completion ${msg.id} suppressed: template body was pay-link-only, nothing safe to strip (${recheck.reason || 'invoice-not-collectible'})`);
                await runTerminalHookDurably(msg.id, claimMeta.entry_point, recheckMeta);
                continue;
              }
              const stampedAt = new Date();
              // A dispute-hold strip also queues the invoice onto the
              // scheduled-invoice sender, atomically with the strip (see
              // persistStrippedPayLink).
              const changed = await require('./dispatch-completion-deferred').persistStrippedPayLink({
                msgId: msg.id, strippedBody, reason: recheck.reason || null, invoiceId: claimMeta.invoice_id || null, serviceRecordId: claimMeta.service_record_id || null, stampedAt,
              });
              if (!changed) throw new Error('Scheduled completion claim lost before stripping the stale pay link');
              msg.message_body = strippedBody;
              delete claimMeta.mark_invoice_delivery;
              claimMeta.pay_link_stripped_at = stampedAt.toISOString();
              claimMeta.pay_link_stripped_reason = recheck.reason || null;
              logger.info(`[scheduled-sms] deferred completion ${msg.id} pay link stripped at delivery (${recheck.reason || 'invoice-not-collectible'})`);
            }
            // A recheck that names a replacement body (the queued visit summary whose invoice
            // link is no longer right to send: the plain summary goes instead) and the metadata
            // keys that go with the old body. Persisted under the same claimed-row guard.
            if (recheck && typeof recheck.replaceBody === 'string' && recheck.replaceBody) {
              const dropKeys = Array.isArray(recheck.dropMeta) ? recheck.dropMeta : [];
              const swapped = await db('sms_log').where({ id: msg.id, status: 'sending' }).update({
                message_body: recheck.replaceBody,
                metadata: dropKeys.reduce((expr, key) => db.raw('(?) - ?::text', [expr, key]), db.raw("COALESCE(metadata, '{}'::jsonb)")),
                updated_at: new Date(),
              });
              if (!swapped) throw new Error('Scheduled message claim lost before replacing its body');
              msg.message_body = recheck.replaceBody;
              for (const key of dropKeys) delete claimMeta[key];
            }
          }
          // replay_purpose: an enqueue whose message_type has no useful
          // purpose mapping (the Stripe billing-notice templates —
          // ach_retry_notice, bank_verification_failed, …) persists the
          // exact purpose its immediate send ran under, so the policy
          // re-check at dispatch matches the original consent/trust shape
          // instead of falling through to 'conversational'. Bounded to the
          // known purpose enum; every validator still re-runs at dispatch.
          const { MESSAGE_PURPOSES } = require('./messaging/policy');
          let purpose = (typeof claimMeta.replay_purpose === 'string'
            && MESSAGE_PURPOSES.includes(claimMeta.replay_purpose))
            ? claimMeta.replay_purpose
            : purposeForScheduledMessageType(msg.message_type, { hasCustomer: !!msg.customer_id });
          // Legacy-row normalization (consent split, owner ruling 08-25):
          // rows enqueued before the marketing/marketing_seasonal split
          // stored replay_purpose 'marketing' for SEASONAL-lane content.
          // Left as-is they would validate against marketing_offers —
          // sending seasonal content on a promotions-only opt-in and
          // blocking seasonal-only recipients. The content's truth is the
          // message type (seasonal_* / reactivation) or, for deferred
          // customer-guide document sends (message_type document_request*),
          // the guide entry point. Promotions rows ('upsell') match none of
          // these and stay on marketing_offers.
          if (purpose === 'marketing') {
            const legacyType = String(msg.message_type || '');
            const legacyEntry = String(claimMeta.entry_point || '');
            // document_request* rows only ever stored replay_purpose
            // 'marketing' when the content was a marketing customer guide
            // (plain document requests store 'document_request'), and the
            // deferred reminder lane discards the guide entry point — the
            // stored marketing purpose is itself the guide marker.
            if (legacyType.includes('seasonal')
              || legacyType.includes('reactivation')
              || legacyType.startsWith('document_request')
              || legacyEntry.includes('guide')) {
              purpose = 'marketing_seasonal';
            }
          }
          // Marketing-grade replays (retention/marketing) lose their
          // enqueue-time consentBasis — reconstruct it from the STORED
          // opt-in only, at fire time: the policy's prefsColumn must be
          // exactly true on the CURRENT notification_prefs row (the consent
          // validator independently re-requires both the stored flag and
          // the basis). No stored opt-in → no basis → the validator blocks
          // the replay, same as an immediate send. Never forward an
          // enqueue-time basis snapshot — consent can be revoked overnight.
          let replayConsentBasis;
          if (msg.customer_id) {
            const { resolvePolicy } = require('./messaging/policy');
            const replayPolicy = resolvePolicy('customer', purpose);
            const consentCols = [].concat(replayPolicy?.consentColumns || replayPolicy?.prefsColumn || []);
            if (replayPolicy?.requireConsent === 'marketing' && consentCols.length) {
              try {
                const prefsRow = await db('notification_prefs').where({ customer_id: msg.customer_id }).first();
                const matched = prefsRow && consentCols.find((c) => prefsRow[c] === true);
                if (matched) {
                  replayConsentBasis = {
                    status: 'opted_in',
                    source: `notification_prefs.${matched}`,
                    capturedAt: new Date(prefsRow.updated_at || prefsRow.created_at || Date.now()).toISOString(),
                  };
                }
              } catch { /* leave undefined — the consent validator fails closed */ }
            }
          }
          // the billing state the decision-linked amount recheck judged (fingerprint + Zelle invoice), re-checked at the provider boundary
          // (Codex round-50 P1); null = nothing billing-bearing was rechecked
          let billingBoundary = null;
          // A decision-linked scheduled reply must clear a fire-time
          // re-check: its anchoring inbound is still the newest on the
          // thread. (The former price-quote fire-time block is RETIRED —
          // owner ruling 2026-07-30, house_voice_v10: real account amounts
          // may be texted; the operator reviewed this exact body at
          // schedule time, the drafter's deterministic amount-source guard
          // ran at draft time, and Codex r7 flagged that keeping the old
          // blocker silently retired every reviewed amount-bearing send.)
          // Failure → block this queued row, retire the claimed decision,
          // reopen parked siblings — in ONE thread-locked transaction over
          // FRESHLY read metadata: the cancel route can transfer parked ids
          // onto this row after our claim, and those must reopen here, not
          // sit invisible until orphan recovery.
          if (claimMeta.agent_decision_id) {
            const suggest = require('./sms-suggest-mode');
            const anchorStale = await suggest.suggestionAnchorIsStale({ decisionId: claimMeta.agent_decision_id, excludeSmsLogId: msg.id });
            // GATE_SMS_SCHEDULING_SUGGEST rollback (Codex #5617 r2): a scheduling
            // card queued while the gate was on must not fire after it is unset.
            // Gate on, this reads nothing. Same block+retire path as the checks below.
            const schedulingGated = !anchorStale
              && await suggest.decisionIsGatedSchedulingSuggestion({ decisionId: claimMeta.agent_decision_id });
            // Amount revalidation (Codex r9): the account can change between
            // review and fire (a portal payment sends no inbound SMS, so the
            // anchor check can't see it). Agent text carrying numeric amounts
            // must still match the CURRENT authoritative billing values;
            // unverifiable or mismatched → block + retire, same path as a
            // stale anchor. Fail CLOSED on any error — an unknowable account
            // state must not send figures.
            //
            // Independent-review P1 (round 4, PR #5331, finding 3): this used
            // to run ONLY for `human_authored !== true`, so an operator who
            // edited so much as a word of the drafted reply skipped it
            // entirely at fire time — including the Zelle recipient/
            // eligibility recheck bundled inside it, which has nothing to do
            // with the wording the operator reviewed (ZELLE_RECIPIENT is a
            // live env var, and the invoice it was eligible against can
            // settle or start a saved-card charge between review and fire).
            // It now runs for EVERY agent-decision-linked scheduled reply,
            // human-edited or not; only the OWED-amount half of the shared
            // binder (a price/balance figure) is excused for a human edit,
            // via trustOwedAmounts — the owner's 2026-07-30 ruling was about
            // trusting a REVIEWED PRICE, never a Zelle offer or a payment-
            // receipt claim, both of which assert a fact that can go stale
            // regardless of who wrote the words.
            let amountsStale = false;
            // The SPECIFIC reason (zelle_invoice_unresolved, zelle_recipient_stale,
            // credit_unverifiable, amount_no_longer_authorized, …) — recorded on the
            // blocked row and shown to the reviewer on the retired card (round-11).
            let amountsReason = null;
            // Codex round-11 P1: only read anything when the body actually carries a
            // figure, a Zelle offer or a payment-status claim (pre-screen inside
            // recheckScheduledSmsAmounts) — a human reply about scheduling costs no
            // agent_decisions/customer/billing reads.
            if (!anchorStale) {
              const amountsVerdict = await recheckScheduledSmsAmounts({ msg, claimMeta });
              amountsStale = amountsVerdict.stale;
              amountsReason = amountsVerdict.reason;
              billingBoundary = amountsVerdict.boundary || null;
              // Codex round-65 P2: a billing READ failure says nothing about the message - for a decision-linked reply, do NOT retire it.
              // The provider-boundary billing check is armed with no fingerprint, so it refuses RETRYABLY onto the bounded retry rail
              // (each retry reruns this full recheck) - never sent unverified, never permanently stale. Other rows keep the block.
              if (amountsStale && claimMeta.agent_decision_id
                && require('./agent-decision-send-checks').blockReasonIsBillingInfrastructure(`amount no longer authorized (${amountsReason})`)) {
                logger.warn(`[scheduled-sms] ${msg.id} billing recheck unreadable (${amountsReason}); deferring to the provider-boundary check`);
                amountsStale = false;
                billingBoundary = { customerId: msg.customer_id || null, fingerprint: null, zelle: null };
              }
            }
            // OPEN TIMES revalidation (Codex P2): the same "can't see it
            // from an inbound-anchored check" gap as the amount check above
            // — a scheduled send can sit hours past drafting, and the
            // calendar it quoted is never re-read before firing. Only when
            // the anchor and amount checks already passed, and only for
            // pairs the OUTGOING body still carries (planOpenTimesRecheck:
            // a human-edited reply that dropped every quoted window needs
            // no recheck; an unverifiable edit refuses).
            // Fail closed on a gone slot, a fetch error, or a timeout — same
            // block+retire path as the checks above, no new mechanism.
            let openTimesStale = false;
            let openTimesReason = null;
            if (!anchorStale && !amountsStale) {
              try {
                const decisionRow = await db('agent_decisions')
                  .where({ id: claimMeta.agent_decision_id })
                  .first('input_snapshot', 'suggested_message');
                let snapshot = decisionRow?.input_snapshot;
                if (typeof snapshot === 'string') {
                  try { snapshot = JSON.parse(snapshot); } catch { snapshot = null; }
                }
                const openTimesSnapshot = snapshot?.open_times_snapshot;
                if (openTimesSnapshot?.quotedWindows?.length) {
                  // Same planner as the queue-time seam (Codex r2): a
                  // reviewer-edited body is matched to its snapshot pair by
                  // pair against the drafted text, so a dropped day that
                  // shares its window with a kept day is not rechecked, and
                  // an unverifiable edit refuses here too.
                  const { openTimesStillOffered, planOpenTimesRecheck } = require('./sms-shadow-drafter');
                  const plan = planOpenTimesRecheck({
                    snapshot: openTimesSnapshot,
                    outgoingBody: msg.message_body,
                    originalBody: decisionRow?.suggested_message ?? null,
                  });
                  if (plan.action === 'refuse') {
                    openTimesStale = true;
                    openTimesReason = plan.reason;
                  } else if (plan.action === 'recheck') {
                    const recheck = await openTimesStillOffered({
                      city: openTimesSnapshot.lookup?.city || null,
                      customerId: openTimesSnapshot.lookup?.customerId || null,
                      estimateId: openTimesSnapshot.lookup?.estimateId || null,
                      ...(openTimesSnapshot.lookup?.serviceType ? { serviceType: openTimesSnapshot.lookup.serviceType } : {}),
                      ...(openTimesSnapshot.lookup?.scheduledServiceId ? { scheduledServiceId: openTimesSnapshot.lookup.scheduledServiceId } : {}),
                      // Which picker minted the offer, and what it needs to be asked again
                      // (GATE_SMS_OFFERS_SCHEDULER): absent on a legacy snapshot.
                      ...(openTimesSnapshot.lookup?.source ? { source: openTimesSnapshot.lookup.source } : {}),
                      ...(openTimesSnapshot.lookup?.serviceKey ? { serviceKey: openTimesSnapshot.lookup.serviceKey } : {}),
                      quotedWindows: plan.quotedWindows,
                    });
                    if (!recheck.ok) {
                      openTimesStale = true;
                      openTimesReason = recheck.reason;
                    }
                  }
                }
              } catch (err) {
                logger.warn(`[scheduler] open-times revalidation failed for scheduled sms ${msg.id}: ${err.message}; blocking send`);
                openTimesStale = true;
                openTimesReason = 'open_times_recheck_failed';
              }
            }
            // Follow-up SLA phrase revalidation (Codex r3 P2): the relative
            // wording ("within the hour" / "by 9 AM this morning"/"tomorrow
            // morning") is frozen at draft time, but this scheduled reply can
            // fire hours later, past the 8am/8pm ET boundary the phrase was
            // computed against — the exact "quoted a window that's gone"
            // staleness the open-times check above covers, for the SLA
            // phrase. Same fail-closed block+retire path, no new mechanism.
            let slaStale = false;
            if (!anchorStale && !amountsStale && !openTimesStale) {
              try {
                // Scoped to drafts that recorded an escalation (Codex r5):
                // wording alone never blocks a scheduled reply.
                const { followupPromiseBlockReason, slaDraftedAt, replyPromisesFollowup, loadFollowupClosedDates } = require('./sms-followup-sla');
                // the phrase can name the next open day when Waves is closed: read the closed days only for a body that carries one
                const slaClosedDates = replyPromisesFollowup(msg.message_body) ? await loadFollowupClosedDates(new Date()) : null;
                const slaDecision = await db('agent_decisions')
                  .where({ id: claimMeta.agent_decision_id })
                  .first('input_snapshot', 'prompt_version', 'suggested_message', 'created_at');
                const slaReason = followupPromiseBlockReason({
                  closedDates: slaClosedDates,
                  inputSnapshot: slaDecision?.input_snapshot, promptVersion: slaDecision?.prompt_version,
                  originalBody: slaDecision?.suggested_message ?? null, body: msg.message_body,
                  // Codex #5194 P2: the drafter's own facts-generated instant
                  // when the decision carries one, else created_at.
                  draftedAt: slaDraftedAt(slaDecision),
                });
                // The closed days could not be read just now: says nothing about the message (same as the open-loop and ETA legs):
                // do not retire it. The provider-boundary follow-up check re-reads and, if still unreadable, refuses retryably.
                if (slaReason === 'closed_days_unreadable') {
                  logger.warn(`[scheduled-sms] ${msg.id} closed days unreadable for the follow-up promise; deferring to the provider-boundary check`);
                } else if (slaReason) {
                  slaStale = true;
                }
              } catch (err) {
                logger.warn(`[scheduler] SLA phrase revalidation failed for scheduled sms ${msg.id}: ${err.message}; blocking send`);
                slaStale = true;
              }
            }
            // LABEL FACTS revalidation: a scheduled reply that copies a label
            // sentence (rainfast / re-entry) must still be backed by the
            // customer's CURRENT latest performed visit - a newer visit, a
            // visit today, or a changed label blocks it. Same fail-closed
            // block+retire path, no new mechanism.
            let labelStale = false;
            // the same check also refuses an unedited draft written before the 2026-10-22 company facts (#6447): its own reason and note
            let companyFactRetired = false;
            if (!anchorStale && !amountsStale && !openTimesStale && !slaStale) {
              try {
                const labelDecision = await db('agent_decisions')
                  .where({ id: claimMeta.agent_decision_id })
                  .first('input_snapshot', 'prompt_version', 'suggested_message');
                // The reply guard runs on the final body of every real-answers
                // decision (an edit may not add label timing); the visit recheck
                // only for a body that still copies a snapshotted sentence.
                // (a decision row that cannot be read blocks the send: never "no snapshot, so send")
                const labelReason = await require('./agent-decision-send-checks').scheduledLabelFactsBlock({ decision: labelDecision, outgoingBody: msg.message_body });
                // An unreadable latest visit (Codex #5416 r31 P2) says nothing about the message: do NOT retire the decision
                // here. The send proceeds to the provider-boundary label check, which re-reads and, if still unreadable,
                // refuses RETRYABLY onto the bounded retry rail - never sent unverified, never permanently stale.
                if (require('./agent-decision-send-checks').blockReasonIsLabelInfrastructure(labelReason)) {
                  logger.warn(`[scheduled-sms] ${msg.id} label-facts recheck unreadable; deferring to the provider-boundary check`);
                } else {
                  labelStale = Boolean(labelReason);
                  companyFactRetired = require('./agent-decision-send-checks').blockReasonIsRetiredCompanyFact(labelReason);
                }
              } catch (err) {
                logger.warn(`[scheduler] label-facts revalidation failed for scheduled sms ${msg.id}: ${err.message}; deferring to the provider-boundary check`);
              }
            }
            // Re-service promise revalidation (Codex round-3 P2): the same
            // "reviewed wording can go stale before it fires" gap as the
            // checks above, for a free re-service promise — the customer's
            // eligibility (their plan, an already-used re-service) can
            // change between review/scheduling and this fire. Reuses the
            // SAME live lane check + promised-lane snapshot the immediate
            // send path's agentDecisionSendBlockReason runs
            // (reservicePromiseStillEligible, sms-shadow-drafter.js) — no
            // separate mechanism. Fail-closed on any lookup error.
            let reserviceStale = false;
            let reserviceReason = null;
            if (!anchorStale && !amountsStale && !openTimesStale && !slaStale) {
              // Shared with the immediate send path (agent-decision-send-checks): a plain
              // non-promise message is never blocked by this recheck's own plumbing.
              const { scheduledReserviceBlockReason } = require('./agent-decision-send-checks');
              const reason = await scheduledReserviceBlockReason({
                agentDecisionId: claimMeta.agent_decision_id, outgoingBody: msg.message_body, fallbackCustomerId: msg.customer_id || null, dbh: db,
              });
              if (reason) {
                reserviceStale = true;
                reserviceReason = reason;
              }
            }
            // LIVE ETA revalidation (independent review + Codex round-1
            // finding, PR #5334): a minutes-away/ETA claim is a draft-time
            // GPS snapshot — this scheduled reply can fire long after the
            // visit stopped being en_route, or after the 15-minute freshness
            // window on its own facts. Same shared check the immediate
            // /sms send and the auto-send executor run (sms-eta-freshness),
            // same fail-closed block+retire path, no new mechanism.
            // Open-loop revalidation (PR #5499 r1): a promise the reply was grounded on
            // can be fulfilled or dismissed before this fires. Fail-closed.
            let openLoopsStale = false;
            let openLoopsReason = null;
            if (!anchorStale && !amountsStale && !openTimesStale && !slaStale && !labelStale && !reserviceStale) {
              const { scheduledOpenLoopsBlockReason } = require('./agent-decision-send-checks');
              const rawOpenLoopsReason = await scheduledOpenLoopsBlockReason({ agentDecisionId: claimMeta.agent_decision_id, dbh: db });
              // An unreadable recheck says nothing about the message (same as the LIVE ETA
              // leg below): never retire on it — the provider-boundary open-loop check re-reads
              // and, if still unreadable, refuses retryably onto the bounded retry rail.
              if (rawOpenLoopsReason === 'open_loops_recheck_failed') {
                logger.warn(`[scheduled-sms] ${msg.id} open-loop recheck unreadable; deferring to the provider-boundary check`);
              } else if (rawOpenLoopsReason != null) {
                openLoopsReason = rawOpenLoopsReason;
                openLoopsStale = true;
              }
            }
            const { scheduledEtaBlockReason } = require('./agent-decision-send-checks');
            const priorStale = anchorStale || schedulingGated || amountsStale || openTimesStale || slaStale || labelStale || reserviceStale || openLoopsStale;
            const rawEtaReason = await scheduledEtaBlockReason({ decisionId: claimMeta.agent_decision_id, outgoingBody: msg.message_body, skip: priorStale });
            // An unreadable recheck (Codex round-42 P2) says nothing about the message: do NOT
            // retire the decision as stale here. The send proceeds to the provider-boundary
            // check, which re-reads and, if still unreadable, refuses RETRYABLY onto the
            // bounded retry rail — never sent unverified, never permanently stale.
            const etaReason = require('./agent-decision-send-checks').isEtaInfrastructureFailure(rawEtaReason) ? null : rawEtaReason;
            if (etaReason == null && rawEtaReason != null) {
              logger.warn(`[scheduled-sms] ${msg.id} live ETA recheck unreadable (${rawEtaReason}); deferring to the provider-boundary check`);
            }
            if (priorStale || etaReason != null) {
              const blockedReason = anchorStale
                ? 'stale_agent_decision'
                : schedulingGated
                  ? 'scheduling_suggest_gate_off'
                  : amountsStale
                  ? 'stale_amount_agent_decision'
                  : openTimesStale
                    ? 'stale_open_times_agent_decision'
                    : slaStale
                      ? 'stale_sla_agent_decision'
                      : labelStale
                        ? (companyFactRetired ? 'stale_company_facts_agent_decision' : 'stale_label_facts_agent_decision')
                        : reserviceStale
                          ? 'stale_reservice_agent_decision'
                          : openLoopsStale
                            ? 'stale_open_loops_agent_decision'
                            : 'stale_eta_agent_decision';
              const threadKey = String(msg.to_phone || '').replace(/\D/g, '').slice(-10) || msg.customer_id || msg.id;
              // Everything under the lock, metadata read THROUGH the trx
              // AFTER acquiring it — the cancel route can transfer parked
              // ids onto this row right up until we hold the lock. strict
              // retirement: a failure rolls the whole cleanup back (row
              // stays 'sending' for the recovery rail) instead of
              // committing a blocked SMS whose decision is still claimed.
              await db.transaction(async (trx) => {
                await suggest.lockSuggestThread(trx, threadKey);
                const freshRow = await trx('sms_log').where({ id: msg.id }).first('metadata');
                let freshMeta = freshRow?.metadata;
                if (typeof freshMeta === 'string') {
                  try { freshMeta = JSON.parse(freshMeta); } catch { freshMeta = {}; }
                }
                freshMeta = freshMeta || {};
                await trx('sms_log').where({ id: msg.id, status: 'sending' }).update({
                  status: 'blocked',
                  updated_at: new Date(),
                  // blocked_detail carries the SPECIFIC recheck reason (round-11).
                  metadata: amountsStale && amountsReason && !anchorStale
                    ? trx.raw("COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('blocked_reason', ?::text, 'blocked_detail', ?::text)", [blockedReason, amountsReason])
                    : trx.raw("COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('blocked_reason', ?::text)", [blockedReason]),
                });
                await suggest.supersedeStaleDecision({
                  decisionId: freshMeta.agent_decision_id || claimMeta.agent_decision_id,
                  fromStatus: 'scheduled',
                  note: anchorStale
                    ? 'A newer customer message arrived before this scheduled reply fired — review the thread.'
                    : schedulingGated
                      ? 'AI scheduling suggestions were switched off before this scheduled reply fired — review the thread.'
                      : amountsStale
                      ? amountsStaleNote(amountsReason)
                      : openTimesStale
                        ? `This scheduled reply quoted an appointment time that is no longer open (${openTimesReason}) — review the thread.`
                        : slaStale
                          ? 'This scheduled reply’s follow-up timing no longer matches the current window — review the thread.'
                          : labelStale
                            ? (companyFactRetired
                              ? 'This scheduled reply was drafted before the current company facts (payment and inside-spray policy) — rewrite it, then send.'
                              : 'This scheduled reply quoted product label timing that is no longer current for the customer’s latest visit — review the thread.')
                            : reserviceStale
                              ? `This scheduled reply promises a free re-service that could not be revalidated (${reserviceReason}) — review the thread.`
                              : openLoopsStale
                                ? `A promise this scheduled reply was written around is no longer open (${openLoopsReason}) — review the thread.`
                                : `This scheduled reply quotes a live ETA that is no longer current (${etaReason}) — review the thread.`,
                  dbi: trx,
                  strict: true,
                });
                // Reopen only siblings whose OWN anchor is still current —
                // a card parked before the newer inbound is just as stale
                // as the one we retired, and reopening it would resurface a
                // stale actionable card beside the fresh one.
                const parked = Array.isArray(freshMeta.parked_decision_ids) ? freshMeta.parked_decision_ids : [];
                for (const parkedId of parked) {
                  const parkedStale = await suggest.suggestionAnchorIsStale({ decisionId: parkedId, dbi: trx, excludeSmsLogId: msg.id });
                  if (parkedStale) {
                    await suggest.supersedeStaleDecision({
                      decisionId: parkedId,
                      fromStatus: 'scheduled',
                      note: 'A newer customer message arrived while this suggestion was parked — review the thread.',
                      dbi: trx,
                      strict: true,
                    });
                  } else {
                    await suggest.reopenScheduledSuggestions({
                      decisionIds: [parkedId],
                      reason: 'The scheduled reply ahead of this suggestion did not go out — review the thread.',
                      dbi: trx,
                    });
                  }
                }
              });
              logger.warn(`[scheduled-sms] ${msg.id} blocked (${blockedReason}): linked agent decision retired, parked suggestions rechecked`);
              continue;
            }
          }

          const toPhone = await resolveScheduledRecipient(msg, claimMeta);
          if (!toPhone && !canReplayBillingWithoutPhone(msg, claimMeta)) {
            // Refresh-required row whose current customer phone can't be
            // verified right now — retry on the bounded attempt rail rather
            // than sending to the frozen snapshot under customer trust.
            const completedAt = new Date();
            if ((Number(claimMeta.scheduled_sms_attempts) || 1) < SCHEDULED_SMS_MAX_ATTEMPTS) {
              await db('sms_log').where({ id: msg.id, status: 'sending' }).update({
                status: 'scheduled',
                scheduled_for: new Date(Date.now() + 15 * 60 * 1000),
                updated_at: completedAt,
                metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('recipient_refresh_failed_at', ?::timestamptz)", [completedAt]),
              });
              logger.warn(`[scheduled-sms] Could not verify current customer phone for ${msg.id}; retrying (attempt ${Number(claimMeta.scheduled_sms_attempts) || 1}/${SCHEDULED_SMS_MAX_ATTEMPTS})`);
            } else {
              // terminal_pending rides the flip atomically (finalize_pending
              // contract) so a crash/throwing hook can't lose the handoff.
              const { runTerminalHookDurably, requiresTerminalHook } = require('./messaging/deferred-replay-registry');
              await db('sms_log').where({ id: msg.id, status: 'sending' }).update({
                status: 'blocked',
                updated_at: completedAt,
                metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('terminal_pending', ?::boolean)", [requiresTerminalHook(claimMeta.entry_point)]),
              });
              logger.warn(`[scheduled-sms] Blocked scheduled SMS ${msg.id}: customer phone unverifiable after ${SCHEDULED_SMS_MAX_ATTEMPTS} attempts`);
              // Terminal for this row's obligation too — same registry
              // handoff as a terminal provider block (release once-ever
              // claims, arm fallbacks, flip state into the admin lane).
              await runTerminalHookDurably(msg.id, claimMeta.entry_point, claimMeta);
            }
            continue;
          }
          if (!(await scheduledDepositReceiptAllowed(msg))) {
            // The customer flipped to email while the text sat on this rail —
            // hand off to the email leg FIRST and only discard the queued
            // text once the receipt is actually carried (or the customer
            // opted out of receipts entirely). A deterministically
            // undeliverable email (opt-out / no address) means the queued
            // TEXT is the only receipt left — it proceeds, mirroring the
            // immediate path's undeliverable-email SMS fallback (codex P2 on
            // 6b73a479); the send pipeline re-checks every current opt-out.
            const fb = claimMeta.estimate_id
              ? await require('./estimate-deposits').sendDepositReceiptEmailFallback(claimMeta.estimate_id, { paymentIntentId: claimMeta.payment_intent_id || null })
              : { sent: false, reason: 'no_estimate_ref' };
            const fbOutcome = classifyDepositReplayFallback(fb);
            logger.info(`[scheduled-sms] Deposit receipt ${msg.id} channel-flip email handoff: ${fb.sent ? 'sent' : fb.reason} (${fbOutcome})`);
            if (fbOutcome === 'handled') {
              await db('sms_log').where({ id: msg.id, status: 'sending' }).update({
                status: 'blocked',
                updated_at: new Date(),
                metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('blocked_reason', 'receipt_channel_not_sms')"),
              });
              continue;
            }
            if (fbOutcome === 'retry') {
              const completedAt = new Date();
              if ((Number(claimMeta.scheduled_sms_attempts) || 1) < SCHEDULED_SMS_MAX_ATTEMPTS) {
                await db('sms_log').where({ id: msg.id, status: 'sending' }).update({
                  status: 'scheduled',
                  scheduled_for: new Date(Date.now() + 15 * 60 * 1000),
                  updated_at: completedAt,
                  metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('deposit_email_handoff_retry_at', ?::timestamptz)", [completedAt]),
                });
              } else {
                await db('sms_log').where({ id: msg.id, status: 'sending' }).update({ status: 'blocked', updated_at: completedAt });
                logger.warn(`[scheduled-sms] Deposit receipt ${msg.id} email handoff exhausted retries — blocked`);
              }
              continue;
            }
            // 'sms_fallback' — fall through to the normal replay send below.
          }
          // The review spacing guard may durably strip a bundled ask before
          // invoking this callback. Build both replay arguments at that point
          // so the provider receives the rewritten completion body/linkage.
          // A held job-offer text is stored without its link token: the text it really sends is rebuilt with the token the
          // recheck above just read from the offer row (in memory only, never written back). Every other entry point
          // sends its stored body unchanged. A text that should carry a link and has none is never sent.
          {
            const replayBody = require('./messaging/deferred-replay-registry').replayBodyFor(claimMeta.entry_point, deferredRecheck, msg.message_body);
            if (replayBody === null) throw new Error('held job-offer text has no live offer link to send');
            if (replayBody !== msg.message_body) msg.replay_body = replayBody;
          }
          const sendReplay = () => {
          const replayDispatchMeta = {
            ...claimMeta,
            scheduled_sms_log_id: msg.id,
            customer_id: msg.customer_id,
            resolved_to_phone: toPhone,
          };
          const replayRegistry = require('./messaging/deferred-replay-registry');
          const replayHandoffMeta = { ...claimMeta,
            customer_id: msg.customer_id || claimMeta.customer_id || null,
            to_phone: msg.to_phone || null };
          const replayInput = {
            to: toPhone,
            // msg.replay_body: set above for a held job-offer text (its real link); every other row sends its stored body.
            body: msg.replay_body ?? msg.message_body,
            channel: 'sms',
            audience: claimMeta.audience === 'applicant' ? 'applicant' : (msg.customer_id ? 'customer' : 'lead'),
            purpose,
            customerId: msg.customer_id || undefined,
            identityTrustLevel: msg.customer_id ? 'phone_matches_customer' : 'phone_provided_unverified',
            entryPoint: 'scheduled_sms_cron',
            withSmsHandoff: replayRegistry.deferredSmsHandoff(claimMeta.entry_point, replayHandoffMeta),
            // A queued invoice notice holds the same invoice lock as the
            // immediate send: the Text/App provider handoff and the Email
            // leg's check under the Email authority's lock (registry
            // invoice_send_deferred). Undefined for every other entry point.
            withProviderHandoff: replayRegistry.deferredProviderHandoff(claimMeta.entry_point, replayHandoffMeta),
            billingEmailPreSendCheck: replayRegistry.deferredBillingEmailPreSendCheck(claimMeta.entry_point, replayHandoffMeta),
            // An entry's own predicate at the true provider boundary
            // (twilio.js runs it immediately before its request); undefined
            // for entries that register none.
            providerPreSendCheck: replayRegistry.deferredProviderPreSendCheck(claimMeta.entry_point, replayHandoffMeta),
            // Send-window operator provenance: only rows an operator
            // actually composed/scheduled keep the operator exemption — the
            // composer dispatches at the exact minute the operator picked,
            // and that intent is persisted at enqueue as admin attribution
            // or the human-authored flag. Automated requeues (deferred
            // voicemail text-back, quiet-hours-held prep texts, deposit
            // receipts) carry neither and stay behind the window, so a
            // queue that recovers late at night re-defers to 8:00 AM via
            // the retryable QUIET_HOURS_HOLD branch below instead of
            // texting after the cutoff.
            ...((msg.admin_user_id || claimMeta.human_authored === true) ? { operatorInitiated: true } : {}),
            // Entity linkage for policies with requireIds beyond customerId
            // (payment_link needs invoiceId): requeued rows persist the ids
            // in metadata and the replay forwards them, or the
            // require_input_ids validator would block a send the immediate
            // path already validated.
            invoiceId: msg.message_type === 'service_complete_paid_receipt'
              ? claimMeta.stamp_receipt_invoice_id
              : claimMeta.invoice_id,
            ...(claimMeta.estimate_id ? { estimateId: claimMeta.estimate_id } : {}),
            // The visit a deferred appointment notice is about: the consent
            // validator resolves the per-property toggles from it (app
            // property scope, PR 3) exactly like the immediate send did.
            ...(claimMeta.scheduled_service_id ? { appointmentId: claimMeta.scheduled_service_id } : {}),
            // Inbound-reply provenance survives the retry rail: a transient
            // provider failure on an immediate AI reply (Twilio 429/5xx)
            // re-queues here minutes later — still an answer to the
            // customer's own text, not ordinary automation, so the send
            // window must not reclassify it. Persisted at enqueue by the
            // inbound webhook's retry insert; automated rows never carry it.
            ...(claimMeta.conversational_context === true ? { conversationalContext: true } : {}),
            // Customer-action provenance survives the retry rail the same
            // way (Codex #3598 r5): a deposit receipt that hit a transient
            // provider failure is still the answer to the customer's own
            // payment. Persisted at enqueue by the customer-action
            // requeue; automated rows never carry it.
            ...(claimMeta.customer_initiated === true ? { customerInitiated: true } : {}),
            // A voicemail quote-link text queued before this lane's own
            // window check was removed (owner ruling 2026-09-28) is still
            // sitting on the rail waiting for 8 AM — this entry point is
            // used for nothing else, so any row wearing it is by
            // construction the answer to a prospect's own voicemail. Send
            // it on the very next replay instead of making it wait out the
            // window it no longer needs to.
            ...(claimMeta.entry_point === 'voicemail_lead_sms_deferred' ? { customerInitiated: true } : {}),
            ...(claimMeta.hasEmailLeg === true ? { hasEmailLeg: true } : {}),
            // Forward the consent basis the ORIGINAL enqueue ran under (e.g. a
            // deferred voicemail text-back persists transactional_allowed)
            // — without it an anonymous-lead transactional replay blocks as
            // NO_CONSENT_RECORD. Safe to forward blindly: the consent validator
            // only honors a consentBasis on transactional-grade policies for the
            // lead audience; marketing/retention purposes still require a real
            // stored consent record regardless of what a row's metadata claims.
            // Marketing-grade replays take the basis reconstructed above from
            // the CURRENT stored opt-in (never a metadata snapshot — consent
            // can be revoked overnight, and one consolidated property means
            // the persisted basis can't overwrite the reconstruction).
            consentBasis: replayConsentBasis
              || ((claimMeta.consent_basis && typeof claimMeta.consent_basis.status === 'string')
                ? claimMeta.consent_basis
                : undefined),
            // A deferred billing notice re-enters the same channel routing
            // its immediate attempt used: the persisted delivery category
            // and the branded-Email sidecar marker ride along (codex #4833
            // r3), so an explicit Email / App choice is neither texted nor
            // double-emailed on the morning replay.
            ...(claimMeta.hasEmailLeg === true ? { hasEmailLeg: true } : {}),
            metadata: {
              original_message_type: msg.message_type || 'scheduled',
              scheduled_sms_log_id: msg.id,
              notificationEventKey: claimMeta.notificationEventKey,
              ...(claimMeta.billingDeliveryCategory
                ? { billingDeliveryCategory: claimMeta.billingDeliveryCategory }
                : {}),
              ...(claimMeta.entry_point === 'request_app_deferred' ? { appOnly: true,
                service_request_id: claimMeta.service_request_id, request_status: claimMeta.request_status,
                request_status_version: claimMeta.request_status_version,
                request_updated_at: claimMeta.request_updated_at } : {}),
              useCustomerChannel: claimMeta.useCustomerChannel === true,
              bundled_review_request_id: claimMeta.bundled_review_request_id,
              // A deferred template send keeps the key of the row that rendered
              // its frozen body (complete-scheduled-service enqueue).
              ...(claimMeta.template_key ? { templateKey: String(claimMeta.template_key) } : {}),
              // A deferred DAY-ONLY appointment body (appointment-reminders.js queueHeldNoticeContacts) keeps its promise
              // fields, so the replay records a day promise rather than an unknown window.
              ...require('./time-promise').promiseMetaOf(claimMeta),
              // Enqueue provenance survives the replay (codex #3607 r4): the
              // audit row is written under this worker's own entry point, so
              // the ORIGINAL one (e.g. autopay_completion_decline_deferred)
              // and the lane stamped at enqueue ride along in metadata for
              // the owner autopay digest to classify the send.
              ...(claimMeta.entry_point ? { original_entry_point: String(claimMeta.entry_point) } : {}),
              // A held visit-only text (call-visit-recipient.js) keeps the visit and the role it was written for, so a bounce of the
              // replay is recognised as that person's and never recovered by emailing the account holder.
              ...(claimMeta.entry_point === 'visit_text_recipient_deferred'
                ? { appointment_contact_role: String(claimMeta.appointment_contact_role || ''), scheduled_service_id: claimMeta.scheduled_service_id }
                : {}),
              // The queued invoice notice's trusted dispute-hold exemption (an operator's send, the
              // customer's own accept) rides into the replay's stored Email context.
              ...(claimMeta.entry_point === 'invoice_send_deferred' && ['operator', 'customer'].includes(claimMeta.hold_exempt)
                ? { hold_exempt: claimMeta.hold_exempt } : {}),
              ...(Object.prototype.hasOwnProperty.call(claimMeta, 'billing_mode_at_send')
                ? { billing_mode_at_send: claimMeta.billing_mode_at_send ?? null }
                : {}),
              // resolve_from_by_customer: customer-linked requeues (deferred
              // completion/prep/follow-up texts) stamped a placeholder
              // from_phone at enqueue only because the column is NOT NULL —
              // suppress the override so twilio.js resolves the customer's
              // LOCATION number at send time, keeping the morning text on
              // the same line/thread the immediate path would have used.
              fromNumber: claimMeta.resolve_from_by_customer === true
                ? undefined
                : (msg.from_phone || undefined),
              adminUserId: msg.admin_user_id || undefined,
              // Forward the operator-authored provenance persisted by
              // /schedule-sms so a hand-composed scheduled message with an
              // intentional past-month reference clears the stale-month guard
              // at dispatch, same as the immediate manual send. Only the
              // explicit persisted flag exempts — automated scheduled rows
              // never carry it. See services/sms-guard.js.
              humanAuthored: claimMeta.human_authored === true,
              // Decision linkage rides into the provider-created sms_log row
              // so the nightly sweep can recover the claims if the process
              // dies between Twilio's accept and the resolution below.
              agentDecisionId: claimMeta.agent_decision_id || undefined,
              parkedDecisionIds: Array.isArray(claimMeta.parked_decision_ids) && claimMeta.parked_decision_ids.length
                ? claimMeta.parked_decision_ids
                : undefined,
              // The composer draft's linked visits (persisted by /schedule-sms): the shared send step holds the
              // text at delivery while any of them is a live street-level address hold.
              ...(Array.isArray(claimMeta.linked_scheduled_service_ids) && claimMeta.linked_scheduled_service_ids.length
                ? { linked_scheduled_service_ids: claimMeta.linked_scheduled_service_ids }
                : {}),
            },
          };
          // LIVE ETA at the TRUE provider boundary (Codex round-40 P2): the recheck above ran
          // before the recipient lookup and messaging-policy awaits, so a visit that changes
          // state during them could still get "9 minutes away" delivered. The same shared
          // check also runs as the replay's providerPreSendCheck (twilio.js, immediately before
          // its request), composed AFTER any predicate the entry point registered.
          if (claimMeta.agent_decision_id) {
            const { etaProviderPreSendCheck, labelFactsProviderPreSendCheck, openLoopsDecisionProviderPreSendCheck, followupProviderPreSendCheck, composeProviderPreSendChecks } = require('./agent-decision-send-checks');
            replayInput.providerPreSendCheck = composeProviderPreSendChecks(
              replayInput.providerPreSendCheck,
              etaProviderPreSendCheck({ decisionId: claimMeta.agent_decision_id, getBody: () => replayInput.body }),
              // LABEL FACTS (Codex #5416 P1): same window, same boundary re-read of the latest visit.
              labelFactsProviderPreSendCheck({ decisionId: claimMeta.agent_decision_id, getBody: () => replayInput.body }),
              // open-loop facts (PR #5499) at the same boundary
              openLoopsDecisionProviderPreSendCheck({ decisionId: claimMeta.agent_decision_id }),
              // the follow-up promise against the closed days as they are now: an unreadable read refuses retryably
              followupProviderPreSendCheck({ decisionId: claimMeta.agent_decision_id, getBody: () => replayInput.body }),
              // BILLING at the same boundary (Codex round-50 P1): the rows the amount recheck judged are unchanged, and a Zelle offer's
              // invoice has no card / bank payment in flight
              billingBoundary
                ? require('./billing-fingerprint').billingUnchangedProviderPreSendCheck(billingBoundary)
                : undefined,
            );
          }
          return require('./messaging/deferred-replay-registry')
            .dispatchDeferredReplay(claimMeta.entry_point, replayDispatchMeta, (overrides) => sendCustomerMessage({ ...replayInput, ...overrides }));
          };
          const smsResult = await dispatchScheduledSms(msg, claimMeta, sendReplay,
          purpose, SCHEDULED_SMS_MAX_ATTEMPTS, toPhone);
          if (smsResult.scheduledHold) continue;
          const completedAt = new Date();
          const lawnPipelineRetryAt = claimMeta.entry_point === 'lawn_assessment_notification_deferred'
            && smsResult.sent === false
            && smsResult.deliveryOutcome === 'not_sent'
            && smsResult.code === 'LAWN_NOTIFICATION_BUSY'
            && smsResult.retryable === true
            && smsResult.nextAllowedAt
            && !Number.isNaN(new Date(smsResult.nextAllowedAt).getTime())
            ? new Date(smsResult.nextAllowedAt)
            : null;
          if (smsResult.sent) {
            const { requiresDurableFinalize, finalizeDeferredReplay: finalizeReplay } = require('./messaging/deferred-replay-registry');
            const owesFinalization = requiresDurableFinalize(claimMeta.entry_point);
            logger.info(`[scheduled-sms] Sent scheduled SMS ${msg.id}`);

            // Deferred-replay finalization (registry): the state
            // transitions the immediate path would have run inline —
            // invoice draft→sent, review delivered mark, lead lifecycle
            // stamps, once-ever claim settlement — deliberately AFTER the
            // provider accepted. Non-durable entries run best-effort;
            // durable entries (finalize_pending stamped with the
            // settlement above) convert failures into bounded
            // finalize_only retries that never resend.
            {
              const fin = await finalizeReplay(claimMeta.entry_point, { ...claimMeta, ...await readFreshMeta(), customer_id: msg.customer_id || claimMeta.customer_id || null }, { providerMessageId: smsResult.providerMessageId, customerId: msg.customer_id || null, channel: smsResult.channel || null });
              if (fin && owesFinalization) {
                if (fin.ok) {
                  await db('sms_log').where({ id: msg.id }).update({
                    metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('finalize_pending', false)"),
                  }).catch((clearErr) => logger.warn(`[scheduled-sms] finalize_pending clear failed for ${msg.id}: ${clearErr.message}`));
                } else {
                  try {
                    await db('sms_log').where({ id: msg.id, status: 'sent' }).update({
                      status: 'scheduled',
                      scheduled_for: new Date(Date.now() + 15 * 60 * 1000),
                      updated_at: new Date(),
                      metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('finalize_only', true, 'finalize_attempts', 1, 'customer_id', ?::text)", [msg.customer_id || null]),
                    });
                    logger.warn(`[scheduled-sms] deferred-replay finalization incomplete for ${msg.id} — converted to finalize-only retry`);
                  } catch (convErr) {
                    logger.error(`[scheduled-sms] deferred-replay finalization failed AND retry conversion failed for ${msg.id}: ${convErr.message} — state may need manual sync`);
                  }
                }
              }
            }

            // A scheduled send composed from an Agent Review draft resolves
            // its decision now that the message actually left — schedule-sms
            // stashed the verified id on the row. Suggestions parked behind
            // the queued reply resolve as ignored (their drafts return to
            // the judge). Internal catches: a resolution failure must not
            // flip a SENT row to failed.
            const sentMeta = await readFreshMeta();
            if (sentMeta.agent_decision_id) {
              const { resolveSuggestionAfterSend } = require('./sms-suggest-mode');
              await resolveSuggestionAfterSend({
                decisionId: sentMeta.agent_decision_id,
                sentBody: msg.message_body,
                reviewedBy: msg.admin_user_id || 'Admin',
              });
            }
            if (Array.isArray(sentMeta.parked_decision_ids) && sentMeta.parked_decision_ids.length) {
              const { ignoreParkedSuggestions } = require('./sms-suggest-mode');
              await ignoreParkedSuggestions({
                decisionIds: sentMeta.parked_decision_ids,
                reviewedBy: msg.admin_user_id || 'Admin',
              });
            }
          } else if (lawnPipelineRetryAt) {
            // A concurrent lawn pipeline prevented this replay from owning the
            // delivery and may be deduping its quiet-hours obligation against
            // this sending row. Wait through its reported lease/backoff without
            // spending one of the provider retries: no handoff occurred.
            await db('sms_log').where({ id: msg.id, status: 'sending' }).update({
              status: 'scheduled',
              scheduled_for: lawnPipelineRetryAt,
              updated_at: completedAt,
              metadata: db.raw(`
                COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
                  'lawn_pipeline_hold_at', ?::timestamptz,
                  'scheduled_sms_attempts',
                  GREATEST(
                    CASE
                      WHEN COALESCE(metadata->>'scheduled_sms_attempts', '') ~ '^[0-9]+$'
                        THEN (metadata->>'scheduled_sms_attempts')::int - 1
                      ELSE 0
                    END,
                    0
                  )
                )
              `, [completedAt]),
            });
            logger.info(`[scheduled-sms] lawn notification ${msg.id} waiting after a concurrent pipeline claim — rescheduled for ${lawnPipelineRetryAt.toISOString()} (attempt refunded)`);
          } else if (['QUIET_HOURS_HOLD', 'COLLECTION_HOLD_DEFER'].includes(smsResult.code) && smsResult.nextAllowedAt) {
            // COLLECTION_HOLD_DEFER shares this branch: an active collections
            // dispute hold on a delayed pay-link leg waits and sends after
            // the release, never spending an attempt.
            // Send-window hold: a validator deferral, not a delivery
            // attempt — no provider send was tried. Handled BEFORE the
            // bounded-attempt branch and with the claimed attempt REFUNDED
            // (mirroring the receipt queue's markJobRetry), otherwise a
            // hold landing on the final allowed attempt would fall through
            // to the terminal 'blocked' branch and a run of overnight
            // cron passes could burn the whole ladder without ever
            // reaching Twilio. Reschedules at the window open.
            const holdRetryAt = new Date(smsResult.nextAllowedAt);
            await db('sms_log').where({ id: msg.id, status: 'sending' }).update({
              status: 'scheduled',
              scheduled_for: holdRetryAt,
              updated_at: completedAt,
              metadata: db.raw(`
                COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
                  ?::text, ?::timestamptz,
                  'scheduled_sms_attempts',
                  GREATEST(
                    CASE
                      WHEN COALESCE(metadata->>'scheduled_sms_attempts', '') ~ '^[0-9]+$'
                        THEN (metadata->>'scheduled_sms_attempts')::int - 1
                      ELSE 0
                    END,
                    0
                  )
                )
              `, [smsResult.code === 'COLLECTION_HOLD_DEFER' ? 'collection_hold_deferred_at' : 'quiet_hours_hold_at', completedAt]),
            });
            logger.info(`[scheduled-sms] ${msg.id} held outside the 8AM-8PM ET send window — rescheduled for ${holdRetryAt.toISOString()} (attempt refunded)`);
          } else if (smsResult.code === 'STREET_LEVEL_HOLD' || smsResult.code === 'VISIT_ON_HOLD') {
            // GATE_VISIT_HOLD: a visit the customer asked us to hold waits the same way (VISIT_ON_HOLD): refunded, re-polled, sent after the release.
            // A visit the text is about is a street-level address hold awaiting the office confirm
            // (street-level-hold.js): a validator deferral that can last as long as the office takes, so it
            // must not spend the bounded 3-attempt rail and end terminally blocked. Like the send-window
            // hold above: no provider send was tried, the attempt is REFUNDED and the row waits (re-polled
            // every 15 minutes, the generic retry spacing) until the office confirms and the text sends, or
            // the visit leaves the hold. No expiry of its own, same as the other wait branches.
            const holdRetryAt = smsResult.nextAllowedAt ? new Date(smsResult.nextAllowedAt) : new Date(completedAt.getTime() + 15 * 60 * 1000);
            await db('sms_log').where({ id: msg.id, status: 'sending' }).update({
              status: 'scheduled',
              scheduled_for: holdRetryAt,
              updated_at: completedAt,
              metadata: db.raw(`
                COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
                  'street_level_hold_at', ?::timestamptz,
                  'scheduled_sms_attempts',
                  GREATEST(
                    CASE
                      WHEN COALESCE(metadata->>'scheduled_sms_attempts', '') ~ '^[0-9]+$'
                        THEN (metadata->>'scheduled_sms_attempts')::int - 1
                      ELSE 0
                    END,
                    0
                  )
                )
              `, [completedAt]),
            });
            logger.info(`[scheduled-sms] ${msg.id} waiting on a street-level address hold — rescheduled for ${holdRetryAt.toISOString()} (attempt refunded)`);
          } else if (TIMED_WAIT_HOLDS[smsResult.code] && smsResult.nextAllowedAt) {
            // A timed wait the replay's own check named (TIMED_WAIT_HOLDS):
            // no provider send was tried, so refund the attempt like
            // QUIET_HOURS_HOLD above and wait until nextAllowedAt.
            const { at: holdKey, why } = TIMED_WAIT_HOLDS[smsResult.code];
            const waitRetryAt = new Date(smsResult.nextAllowedAt);
            await db('sms_log').where({ id: msg.id, status: 'sending' }).update({
              status: 'scheduled',
              scheduled_for: waitRetryAt,
              updated_at: completedAt,
              metadata: db.raw(`
                COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
                  ?::text, ?::timestamptz,
                  'scheduled_sms_attempts',
                  GREATEST(
                    CASE
                      WHEN COALESCE(metadata->>'scheduled_sms_attempts', '') ~ '^[0-9]+$'
                        THEN (metadata->>'scheduled_sms_attempts')::int - 1
                      ELSE 0
                    END,
                    0
                  )
                )
              `, [holdKey, completedAt]),
            });
            logger.info(`[scheduled-sms] ${msg.id} ${why} — rescheduled for ${waitRetryAt.toISOString()} (attempt refunded)`);
          } else if ((smsResult.retryable || smsResult.code === 'CONSENT_LOOKUP_FAILED' || smsResult.code === 'MOVE_HOLD')
                     && (Number(claimMeta.scheduled_sms_attempts) || 1) < SCHEDULED_SMS_MAX_ATTEMPTS) {
            // MOVE_HOLD: the replay now names its visit (appointmentId, app
            // property scope PR 3), so a grouped-move hold stamped on that
            // visit — or its fail-closed read — answers the send exactly like
            // the immediate path: a deferral, never a terminal block.
            // Transient provider failure (Twilio 429/5xx/timeout) or a DB
            // blip during the consent lookup (CONSENT_LOOKUP_FAILED carries
            // no retry metadata but is retry-advised by contract): re-queue
            // so the next cron tick retries it,
            // instead of marking it permanently blocked and dropping it
            // (RED audit R3). Bounded by SCHEDULED_SMS_MAX_ATTEMPTS via the
            // claim-time attempt counter. The message will still send, so
            // parked decisions stay parked — we do NOT reopen them here.
            // Native-provider retries share this three-attempt rail. Grow
            // the provider's minimum delay after each failed replay and add
            // jitter; held lookups and other channels retain their timing.
            const nativeRetryMs = smsResult.code === 'APP_PROVIDER_RETRY'
              ? Math.max(60000, Number(smsResult.retryAfterMs) || 60000)
                * (2 ** (Number(claimMeta.scheduled_sms_attempts) || 1)) * (1 + Math.random() * 0.2)
              : null;
            const retryAt = nativeRetryMs ? new Date(completedAt.getTime() + nativeRetryMs) : smsResult.nextAllowedAt
              ? new Date(smsResult.nextAllowedAt)
              : new Date(Date.now() + 15 * 60 * 1000);
            await db('sms_log').where({ id: msg.id, status: 'sending' }).update({
              status: 'scheduled',
              scheduled_for: retryAt,
              updated_at: completedAt,
              metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('provider_retry_at', ?::timestamptz, 'provider_retry_code', ?::text)", [completedAt, smsResult.code || null]),
            });
            logger.warn(`[scheduled-sms] Retryable failure on ${msg.id} (${smsResult.code}); retry at ${retryAt.toISOString()} (attempt ${Number(claimMeta.scheduled_sms_attempts) || 1}/${SCHEDULED_SMS_MAX_ATTEMPTS})`);
          } else {
            // A deposit-receipt replay the customer's OWN choice suppressed
            // (texts toggle / STOP / email-only flipped while queued) hands
            // off to the deposit email leg BEFORE the row goes terminal — the
            // immediate path treats the same opt-outs as "the email carries
            // the receipt". PURPOSE_OPTED_OUT can also mean the
            // payment_receipt kill switch; the fallback re-checks it
            // itself. A TRANSIENT fallback failure (prefs
            // blip / provider error) reschedules the row on the bounded
            // attempt rail so the handoff reruns, instead of discarding the
            // only remaining receipt path (codex P2 on a3de55b9); a
            // deterministic email miss means nothing can deliver — the SMS
            // was the customer's own block — so the row goes terminal.
            let fbOutcome = null;
            if (String(msg.message_type || '').toLowerCase() === 'deposit_receipt'
                && claimMeta.estimate_id
                && ['PURPOSE_OPTED_OUT', 'CHANNEL_EMAIL_ONLY', 'SMS_OPTED_OUT', 'SUPPRESSED_OPT_OUT'].includes(smsResult.code)) {
              const fb = await require('./estimate-deposits').sendDepositReceiptEmailFallback(claimMeta.estimate_id, { paymentIntentId: claimMeta.payment_intent_id || null });
              fbOutcome = classifyDepositReplayFallback(fb);
              logger.info(`[scheduled-sms] Deposit receipt ${msg.id} email fallback: ${fb.sent ? 'sent' : fb.reason} (${fbOutcome})`);
            }
            if (fbOutcome === 'retry' && (Number(claimMeta.scheduled_sms_attempts) || 1) < SCHEDULED_SMS_MAX_ATTEMPTS) {
              await db('sms_log').where({ id: msg.id, status: 'sending' }).update({
                status: 'scheduled',
                scheduled_for: new Date(Date.now() + 15 * 60 * 1000),
                updated_at: completedAt,
                metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('deposit_email_handoff_retry_at', ?::timestamptz)", [completedAt]),
              });
              logger.warn(`[scheduled-sms] Deposit receipt ${msg.id} email handoff transient failure — rescheduled (attempt ${Number(claimMeta.scheduled_sms_attempts) || 1}/${SCHEDULED_SMS_MAX_ATTEMPTS})`);
            } else {
              // terminal_pending rides the flip atomically (finalize_pending
              // contract) so a crash/throwing hook can't lose the handoff.
              {
                const { runTerminalHookDurably, requiresTerminalHook } = require('./messaging/deferred-replay-registry');
                await db('sms_log').where({ id: msg.id, status: 'sending' }).update({
                  status: 'blocked',
                  updated_at: completedAt,
                  metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('terminal_pending', ?::boolean)", [requiresTerminalHook(claimMeta.entry_point)]),
                });
                // A stale linked visit (the shared send step's LINKED_VISIT_ENDED) ends the row with its reason on it.
                // So do the pre-send customer-link check and the website-line check (scheduled-sms-delivery.js
                // scheduledLinkRefusal, scheduledWebsiteLineRefusal): the reason is the check's own refusal code, and
                // that function has already raised the office alert.
                if (['LINKED_VISIT_ENDED', 'CUSTOMER_LINK_REFUSED', 'WEBSITE_LINE_REFUSED'].includes(smsResult.code)) {
                  await db('sms_log').where({ id: msg.id, status: 'blocked' }).update({
                    metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('blocked_code', ?::text, 'blocked_reason', ?::text)", [smsResult.code, String(smsResult.reason || '')]),
                  });
                }
                logger.warn(`[scheduled-sms] Blocked/failed scheduled SMS ${msg.id}: ${smsResult.code || smsResult.reason || 'unknown'}`);
                // Terminal block on a deferred replay: delivery was refused,
                // or an exhausted ambiguous review passed its safety hold.
                // Hand the obligation off per the entry
                // point's registry hook (release once-ever claims, arm the
                // standalone review fallback, flip referral/report state into
                // the admin retry lane). Armed ONLY here, never on timers,
                // so fallbacks can't race a still-retryable replay.
                // provider_terminal_rejection carries the adapter's proof of
                // a synchronous, definitive provider rejection (a terminal
                // Twilio code) into the hook — visit_summary_deferred's
                // onTerminal uses it to settle an unknown_delivery effect as
                // suppressed instead of leaving it parked as unknown; other
                // entry points ignore the field.
                await runTerminalHookDurably(msg.id, claimMeta.entry_point,
                  { ...claimMeta, provider_terminal_rejection: smsResult.terminal === true });
              }
              // The customer was never answered — used + parked cards return.
              const blockedMeta = await readFreshMeta();
              await require('./sms-suggest-mode').reopenScheduledSuggestions({
                decisionIds: [blockedMeta.agent_decision_id, ...(Array.isArray(blockedMeta.parked_decision_ids) ? blockedMeta.parked_decision_ids : [])],
                reason: 'Scheduled send was blocked — suggestion reopened.',
              });
            }
          }
        } catch (err) {
          logger.error(`[scheduled-sms] Failed: ${err.message}`);
          try {
            // Ambiguous failure: Twilio may have ACCEPTED before the
            // exception (e.g. the queued-row update threw). A provider row
            // tagged with this row's id proves the send — settle as sent
            // and resolve the decisions; reopening here would resurface a
            // card on an answered thread and invite a duplicate reply.
            const accepted = await acceptedScheduledSms(msg.id, err);
            const failedAt = new Date();
            if (accepted) {
              const crashMeta = typeof msg.metadata === 'string'
                ? (() => { try { return JSON.parse(msg.metadata); } catch { return {}; } })()
                : (msg.metadata || {});
              await markScheduledSmsSent(msg, crashMeta, accepted, err.scheduledReviewAsk);
              const recoveredMeta = await readFreshMeta();
              const suggest = require('./sms-suggest-mode');
              if (recoveredMeta.agent_decision_id) {
                await suggest.resolveSuggestionAfterSend({
                  decisionId: recoveredMeta.agent_decision_id,
                  sentBody: msg.message_body,
                  reviewedBy: msg.admin_user_id || 'Admin',
                });
              }
              if (Array.isArray(recoveredMeta.parked_decision_ids) && recoveredMeta.parked_decision_ids.length) {
                await suggest.ignoreParkedSuggestions({
                  decisionIds: recoveredMeta.parked_decision_ids,
                  reviewedBy: msg.admin_user_id || 'Admin',
                });
              }
              logger.warn(`[scheduled-sms] Settled ${msg.id} as sent after post-accept error`);
            } else {
              // Without a provider row, ordinary failures retry on the bounded
              // rail. A final review handoff can still be ambiguous, so its
              // pre-provider safety deadline wins before terminal hooks run.
              const failedMeta = await readFreshMeta().catch(() => ({}));
              if (await holdFinalReviewUncertainty(msg.id, failedMeta, failedAt)) {
                // Durable hold owns the row until the safety deadline.
              } else if ((Number(failedMeta.scheduled_sms_attempts) || 1) < SCHEDULED_SMS_MAX_ATTEMPTS) {
                await db('sms_log').where({ id: msg.id, status: 'sending' }).update({
                  status: 'scheduled',
                  scheduled_for: new Date(Date.now() + 15 * 60 * 1000),
                  updated_at: failedAt,
                });
                logger.warn(`[scheduled-sms] Pre-accept exception on ${msg.id} — rescheduled for retry`);
              } else {
                // terminal_pending rides the flip atomically (finalize_pending
                // contract) so a crash/throwing hook can't lose the handoff.
                const { runTerminalHookDurably, requiresTerminalHook } = require('./messaging/deferred-replay-registry');
                await db('sms_log').where({ id: msg.id, status: 'sending' }).update({
                  status: 'failed',
                  updated_at: failedAt,
                  metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('terminal_pending', ?::boolean)", [requiresTerminalHook(failedMeta.entry_point)]),
                });
                if (failedMeta.entry_point) {
                  await runTerminalHookDurably(msg.id, failedMeta.entry_point, failedMeta);
                }
                await require('./sms-suggest-mode').reopenScheduledSuggestions({
                  decisionIds: [failedMeta.agent_decision_id, ...(Array.isArray(failedMeta.parked_decision_ids) ? failedMeta.parked_decision_ids : [])],
                  reason: 'Scheduled send failed — suggestion reopened.',
                });
              }
            }
          } catch (recoverErr) {
            // Leave the row in 'sending' — recoverStaleScheduledSmsClaims
            // settles or retries it with the same provider-row proof.
            logger.error(`[scheduled-sms] Post-failure recovery errored for ${msg.id}: ${recoverErr.message}`);
          }
        }
      }

      // Fast holding-state recovery (30-min orphan window): an
      // immediate-send claim has no backing sms_log row, so a crash
      // mid-send would otherwise hide the composer card until the nightly
      // sweep. Guarded updates — racing the nightly run is harmless.
      await require('./sms-suggest-mode').recoverSuggestionHoldingStates().catch((recErr) => {
        logger.warn(`[sms-suggest] fast recovery failed: ${recErr.message}`);
      });
      // Same cadence for auto-send: a stranded 'sending' claim or manual-send
      // reservation would otherwise block auto-sends on the thread until the
      // daily sweep. Both are guarded + 30-min-windowed, so running every 5 min
      // is harmless.
      await require('./sms-auto-send').reconcileAutoSendClaims().catch((recErr) => {
        logger.warn(`[sms-auto-send] fast reconcile failed: ${recErr.message}`);
      });
    } catch (err) {
      logger.error(`Scheduled SMS processing failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 5 MIN — Retry queued service report v1 email deliveries
  // =========================================================================
  // Saved visit packets outlive their creation gate. Resume through the
  // canonical member and effect claims after a process restart.
  // An explicit list: node-cron 3 reads `2-57/5` as minutes divisible by 5.
  cron.schedule('2,7,12,17,22,27,32,37,42,47,52,57 * * * *', async () => {
    try {
      await runExclusive('visit-closeout-resume', () => require('./visit-completion-packets').resumePendingVisitCompletions());
    } catch (err) {
      logger.error(`[visit-closeout] resume sweep failed (${err.name || 'Error'})`);
    }
  }, { timezone: 'America/New_York' });

  cron.schedule('*/5 * * * *', async () => {
    try {
      const { processDueServiceReportDeliveries } = require('./service-report/delivery-queue');
      const result = await processDueServiceReportDeliveries();
      if (result.claimed || result.sent || result.skipped || result.failed || result.requeued || result.recovered) {
        logger.info(`Service report deliveries: ${result.sent} sent, ${result.requeued} queued for retry, ${result.skipped} skipped, ${result.failed} failed, ${result.recovered} recovered`);
      }
    } catch (err) {
      logger.error(`Service report delivery cron failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 15 MIN — Re-run ACH processing acknowledgments whose one-shot
  // claim was released (held-SMS enqueue failure in the detached webhook
  // worker) or never taken (crash before the worker ran). The released
  // claim is the durable retry state — Stripe won't redeliver an acked
  // event, and in-process timers die with a restart. SMS-only by design;
  // the sweep function documents the bounds.
  // =========================================================================
  cron.schedule('*/15 * * * *', async () => {
    try {
      // Behind the send-window gate (codex r27): this recovery path exists
      // only because the gate's hold rails can release/lose the detached
      // worker's one-shot claim. With the gate dark it must stay inert —
      // otherwise deploying dark could text/email customers for any recent
      // processing invoice whose acknowledgment claim is null for an
      // unrelated pre-gate reason (e.g. the worker died after the webhook
      // acked). Not behavior-preserving = not a dark ship.
      if (!require('../config/feature-gates').isEnabled('smsSendWindow')) return;
      const { sweepUnacknowledgedAchProcessingAcks } = require('../routes/stripe-webhook');
      const result = await sweepUnacknowledgedAchProcessingAcks();
      if (result.candidates) {
        logger.info(`ACH acknowledgment sweep: ${result.candidates} unacknowledged processing invoice(s) re-attempted`);
      }
    } catch (err) {
      logger.error(`ACH acknowledgment sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 4:40AM ET — Sync area rainfall (Open-Meteo) for Lawn Report V2 water
  // areas. Idempotent 7-day backfill upsert so the report's water bar /
  // 7-day chart have complete, current rainfall.
  // =========================================================================
  cron.schedule('40 4 * * *', async () => {
    try {
      const { runLawnAreaWeatherSync } = require('../scripts/sync-lawn-area-weather');
      const result = await runLawnAreaWeatherSync({ pastDays: 7 });
      logger.info(`Lawn area weather sync: ${JSON.stringify(result || {})}`);
    } catch (err) {
      logger.error(`Lawn area weather sync cron failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // PROPERTY ALERTS SWEEP (GATE_PROPERTY_ALERTS; off = shadow-log only)
  // Daily 10:06 AM ET — bell + native push advisories (rain/skip-irrigation,
  // clean-inspection reassurance). MUST stay mid-morning ET: notifyCustomer's
  // push path has no send-window fence of its own, so this schedule IS the
  // quiet-hours guarantee. Runs after the 4:40 weather sync so the rain
  // window reads today's refreshed observed data. 10:06, not 10:05: the
  // pre-visit balance reminder owns 10:05.
  // =========================================================================
  cron.schedule('6 10 * * *', async () => {
    try {
      // runExclusive: customer-facing bell/push sends — a deploy overlap
      // must not double-sweep (the ledger's unique dedupe key is the second
      // line of defense).
      await runExclusive('property-alerts-sweep', async () => {
        const { runPropertyAlertsSweep } = require('./property-alerts');
        const result = await runPropertyAlertsSweep();
        logger.info(`[property-alerts] cron run: ${JSON.stringify(result)}`);
      });
    } catch (err) {
      logger.error(`Property alerts sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 5 MIN — Retry queued service report PDF renders
  // =========================================================================
  cron.schedule('*/5 * * * *', async () => {
    try {
      const { processDuePdfRenderJobs } = require('./service-report/pdf-queue');
      const result = await processDuePdfRenderJobs();
      if (result.claimed || result.succeeded || result.failed || result.requeued || result.deferred || result.recovered) {
        logger.info(`Service report PDF renders: ${result.succeeded} succeeded, ${result.requeued} queued for retry, ${result.deferred} deferred, ${result.failed} failed, ${result.recovered} recovered`);
      }
    } catch (err) {
      logger.error(`Service report PDF render cron failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 5 MIN — Render queued "Your Visit, in Motion" recap videos (PEST_RECAP)
  // =========================================================================
  cron.schedule('*/5 * * * *', async () => {
    if (process.env.PEST_RECAP !== 'true') return;
    try {
      const { processDueRecaps } = require('./service-report/recap-pipeline');
      const result = await processDueRecaps();
      if (result.claimed || result.ready || result.failed || result.requeued) {
        logger.info(`Visit recap renders: ${result.ready} ready, ${result.requeued} retry, ${result.failed} failed, ${result.skipped} skipped`);
      }
    } catch (err) {
      logger.error(`Visit recap render cron failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 2:45AM — Build anonymized service report neighborhood pressure rolls
  // =========================================================================
  cron.schedule('45 2 * * *', async () => {
    try {
      const { buildNeighborhoodPressureAggregates } = require('./service-report/neighborhood-pressure-aggregates');
      const result = await buildNeighborhoodPressureAggregates();
      if (result.inserted > 0) {
        logger.info(`[service-report-pressure] Built ${result.inserted} neighborhood aggregate row(s) for ${result.periodStart} to ${result.periodEnd}`);
      }
    } catch (err) {
      logger.error(`Service report neighborhood pressure aggregate failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 5 MINUTES — Send scheduled estimates whose time has arrived
  // =========================================================================
  cron.schedule('*/5 * * * *', async () => {
    try {
      const now = new Date();
      await recoverStaleScheduledEstimateClaims(now);
      const scheduled = await claimDueScheduledEstimates(now);

      if (scheduled.length === 0) return;

      const { sendEstimateNow } = require('../routes/admin-estimates');
      for (const est of scheduled) {
        try {
          const result = await sendEstimateNow(est, est.send_method || 'both', { callerPreClaimed: true });
          if (result.sent) {
            const suffix = result.partialFailure ? ` with channel issues (${result.failedChannels.join(', ')})` : '';
            logger.info(`Scheduled estimate ${est.id} sent${suffix}`);
          } else {
            logger.warn(`Scheduled estimate ${est.id} was not sent on any channel`);
            await markScheduledEstimateSendFailure(est, 'Estimate was not sent on any requested channel', { retry: false, now });
          }
        } catch (e) {
          logger.error(`Scheduled estimate ${est.id} failed: ${e.message}`);
          // A pricing-authority refusal or a clarify re-price hold is
          // deterministic (the row needs a re-save / re-draft through the
          // engine): fail it once with the gate's own message instead of
          // burning scheduled_send_attempts on retries — a retried hold went
          // back to 'scheduled' with a fresh due time and was reclaimed until
          // the attempts ran out; parked as send_failed with no due time it
          // is inert, as the sibling release leaves a held row (pre-push
          // codex P1 on #3750; codex r18 P2 on #3804).
          const deterministicRefusal = !!(e && ['CLIENT_FALLBACK_PRICING', 'PRICING_AUTHORITY_NOT_SERVER', 'REPRICE_PENDING', 'ESTIMATE_REVIEW_STALE', 'SEND_OUTCOME_UNCERTAIN', 'BID_VALIDITY_EXPIRED', 'LEGACY_AUTOFILL_PRICE', 'PALM_COUNT_REQUIRED', 'PALM_COUNT_MISMATCH'].includes(e.code));
          // A reviewed attempt cannot be retimed: its receipt and pinned
          // offer belong to the original schedule. Even a bookkeeping throw
          // can follow provider acceptance, so stop for explicit staff review.
          let sendData = est.estimate_data;
          try { if (typeof sendData === 'string') sendData = JSON.parse(sendData); } catch { sendData = null; }
          const scheduledAt = est.scheduled_at ? new Date(est.scheduled_at).toISOString() : null;
          const reviewedSchedule = scheduledAt && (sendData?.manualSendAttempts || []).some((entry) => entry.scheduleReview?.scheduledAt === scheduledAt);
          await markScheduledEstimateSendFailure(est, e.message, { retry: !deterministicRefusal && !reviewedSchedule, now });
        }
      }
      logger.info(`Scheduled estimates processed: ${scheduled.length}`);
    } catch (err) {
      logger.error(`Scheduled estimate cron failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 5 MINUTES — Auto-send generated lead-webhook estimates.
  // Explicit gates default OFF. When enabled, this rechecks eligibility after
  // the configured delay and then uses the same sendEstimateNow path as manual
  // and scheduled sends.
  // =========================================================================
  cron.schedule('*/5 * * * *', async () => {
    if (!isEnabled('leadEstimateAutomation') || !isEnabled('leadEstimateAutoSend')) return;
    try {
      const {
        leadEstimateAutoSendConfigFromEnv,
        processLeadEstimateAutoSendBatch,
      } = require('./lead-estimate-auto-send');
      const result = await processLeadEstimateAutoSendBatch({
        config: leadEstimateAutoSendConfigFromEnv(),
      });
      if (result.scanned || result.sent || result.blocked || result.failed || result.recovered || result.staleBlocked) {
        logger.info(`[lead-estimate-auto-send] scanned=${result.scanned} sent=${result.sent} blocked=${result.blocked} failed=${result.failed} skipped=${result.skipped} recovered=${result.recovered} staleBlocked=${result.staleBlocked}`);
      }
    } catch (err) {
      logger.error(`Lead estimate auto-send cron failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // HOURLY AT :18 — Email-only ($0) fulfillment of safe non-quote caller
  // promises (owner 2026-11-28 "ok go", Wave 1C: appointment confirmation &
  // non-WDO service report). Dark behind GATE_CALL_PROMISE_AUTO_FULFILL;
  // off = zero DB queries, zero sends.
  // =========================================================================
  cron.schedule('18 * * * *', async () => {
    if (!require('../config/feature-gates').callPromiseAutoFulfillLive()) return;
    await runExclusive('call_promise_auto_fulfill', async () => {
      const {
        callPromiseAutoFulfillConfigFromEnv,
        processCallPromiseAutoFulfillBatch,
      } = require('./call-promise-auto-fulfill');
      const result = await processCallPromiseAutoFulfillBatch({
        config: callPromiseAutoFulfillConfigFromEnv(),
      });
      if (result.scanned || result.fulfilled || result.alreadyFulfilled || result.failed) {
        logger.info(`[call-promise-auto-fulfill] scanned=${result.scanned} fulfilled=${result.fulfilled} alreadyFulfilled=${result.alreadyFulfilled} skipped=${result.skipped} failed=${result.failed}`);
      }
    });
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 15 MINUTES — Auto-send call-promised estimator_engine quote drafts
  // (owner 2026-11-28 "ok go", Wave 1B). Dark by default behind
  // GATE_CALL_ESTIMATE_AUTO_SEND; off = zero DB queries, zero sends.
  // =========================================================================
  cron.schedule('*/15 * * * *', async () => {
    if (!require('../config/feature-gates').callEstimateAutoSendLive()) return;
    await runExclusive('call_estimate_auto_send', async () => {
      const {
        callEstimateAutoSendConfigFromEnv,
        processCallEstimateAutoSendBatch,
      } = require('./estimator-engine/call-estimate-auto-send');
      const result = await processCallEstimateAutoSendBatch({
        config: callEstimateAutoSendConfigFromEnv(),
      });
      if (result.scanned || result.sent || result.blocked || result.failed || result.recovered || result.staleBlocked) {
        logger.info(`[call-estimate-auto-send] scanned=${result.scanned} sent=${result.sent} blocked=${result.blocked} failed=${result.failed} skipped=${result.skipped} recovered=${result.recovered} staleBlocked=${result.staleBlocked}`);
      }
    });
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY AT 10:15 AM ET — Auto-send exact-match completed-visit draft
  // invoices (owner 2026-11-28 "ok go", Wave 2A). Dark by default behind
  // GATE_DRAFT_INVOICE_AUTO_SEND; off = zero DB queries, zero sends.
  // =========================================================================
  cron.schedule('15 10 * * *', async () => {
    if (!require('../config/feature-gates').draftInvoiceAutoSendLive()) return;
    await runExclusive('draft_invoice_auto_send', async () => {
      const {
        draftInvoiceAutoSendConfigFromEnv,
        processDraftInvoiceAutoSendBatch,
      } = require('./draft-invoice-auto-send');
      const result = await processDraftInvoiceAutoSendBatch({
        config: draftInvoiceAutoSendConfigFromEnv(),
      });
      if (result.scanned || result.sent || result.failed || result.pausedByDailyCap) {
        logger.info(`[draft-invoice-auto-send] scanned=${result.scanned} sent=${result.sent} skipped=${result.skipped} failed=${result.failed} pausedByDailyCap=${result.pausedByDailyCap}`);
      }
    });
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 5 MINUTES — Send scheduled invoices whose time has arrived
  // =========================================================================
  cron.schedule('*/5 * * * *', async () => {
    try {
      const InvoiceService = require('./invoice');
      const result = await InvoiceService.processScheduledSends();
      if (result.sent || result.failed) {
        logger.info(`Scheduled invoices: ${result.sent} sent, ${result.failed} failed`);
      }
    } catch (err) {
      logger.error(`Scheduled invoice cron failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 2 MINUTES — Email sync (Gmail → PostgreSQL)
  // =========================================================================
  cron.schedule('*/2 * * * *', async () => {
    try {
      const { syncEmails } = require('./email/email-sync');
      const result = await syncEmails();
      if (result.newEmails > 0) {
        logger.info(`[email-sync] Synced ${result.newEmails} new emails`);
      }
    } catch (err) {
      logger.error(`[email-sync] Cron failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 2 MINUTES — Call-alert durable retry (owner ruling
  // 2026-08-28). Its own callback, NOT chained after the Gmail sync: the
  // post-call timer is in-memory and the sweep window is 24h, so a Gmail
  // hang must never be able to starve it (hook P1).
  // =========================================================================
  cron.schedule('*/2 * * * *', async () => {
    const results = await Promise.allSettled([
      Promise.resolve().then(() => require('./missed-call-bell').sweepMissedCalls()),
      Promise.resolve().then(() => require('./missed-call-bell').retireCalledBackMissedCalls()),
      Promise.resolve().then(() => require('./missed-call-text-back').sweepMissedCallTextBacks()),
      // The promise-chaser bell's ONE path: a stateless, idempotent sweep
      // (see that file's docstring — eligibility is now a per-call stamp,
      // not a boot-time boundary, so this require is lazy like the other
      // three sweeps here). Wrapped in the cross-instance cron lock ON ITS
      // OWN — a Railway deploy overlap or a slow prior tick could otherwise
      // have two instances paging the same window at once (Codex #5019 r16
      // P2); the other three sweeps here are already fleet-safe through
      // their own atomic claims and stay unwrapped and uncoupled from this
      // one — a held lease elsewhere is a quiet skip (runExclusive resolves,
      // never rejects, on a skip), so it needs no special handling in the
      // results.forEach below.
      // Gate-checked BEFORE the lock (codex r9 P2): dark means no lock, no
      // connection, no job_health row, the same conjunction the sweep checks.
      (isEnabled('promiseChaserBell') && isEnabled('callCommitments'))
        ? runExclusive('promise-chaser-bell', () => require('./promise-chaser-bell').sweepPromiseChasers())
        : Promise.resolve(0),
      // One more admin push for a missed-call bell still unread 30 minutes on,
      // in office hours. The sweep stamps repushed_at atomically, so
      // overlapping instances cannot send twice.
      Promise.resolve().then(() => require('./missed-call-repush').sweepMissedCallRepush()),
    ]);
    results.forEach((result, index) => {
      if (result.status === 'rejected') logger.warn(`[scheduler] ${['missed-call', 'missed-call-retire', 'missed-call-text-back', 'promise-chaser', 'missed-call-repush'][index]} sweep failed: ${result.reason.message}`);
    });
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 8:00 PM — Inbox hygiene: quarantine sweep + spam-folder rescue.
  // Runs AFTER the 7:00 AM morning action list (owner Option A 2026-12-01) so
  // staff have the full business day to rescue any false positive before trash.
  // =========================================================================
  cron.schedule('0 20 * * *', async () => {
    try {
      // runExclusive: overlapping Railway instances scanning the same Spam
      // ids would double-insert rescue/review notifications.
      await runExclusive('inbox-hygiene', async () => {
        // Independent jobs run isolated — a transient quarantine failure
        // must not cost the once-daily spam rescue or draft reconciliation.
        const hygiene = require('./email/inbox-hygiene');
        let swept = { trashed: 0, restored: 0 };
        let rescued = { rescued: 0, scanned: 0, customers: 0, unauthenticated: 0 };
        let drafts = { settled: 0, released: 0, redrafted: 0 };
        let staleBlocks = { reconciled: 0, failed: 0 };
        const failures = [];
        try { swept = await hygiene.sweepQuarantine(); }
        catch (e) { failures.push(`sweep: ${e.message}`); logger.error(`[inbox-hygiene] quarantine sweep failed: ${e.message}`); }
        try { rescued = await hygiene.rescueSpamFolder(); }
        catch (e) { failures.push(`rescue: ${e.message}`); logger.error(`[inbox-hygiene] spam rescue failed: ${e.message}`); }
        try { drafts = await hygiene.reconcilePendingDrafts(); }
        catch (e) { failures.push(`reconcile: ${e.message}`); logger.error(`[inbox-hygiene] draft reconcile failed: ${e.message}`); }
        // Auto-blocked senders who have since become customers/open leads:
        // unwind the block (and recover buried mail) without waiting for
        // their next inbound message to trip the isBlocked retry path.
        try { staleBlocks = await require('./email/spam-blocker').reconcileStaleAutoBlocks(); }
        catch (e) { failures.push(`stale-blocks: ${e.message}`); logger.error(`[inbox-hygiene] stale-block reconcile failed: ${e.message}`); }
        if (staleBlocks.failed) failures.push(`stale-blocks: ${staleBlocks.failed} row(s) still pending recovery`);
        logger.info(`[inbox-hygiene] daily sweep: ${swept.trashed} quarantined trashed (${swept.restored} restored), ${rescued.rescued}/${rescued.scanned} rescued from spam (${rescued.customers} customer, ${rescued.unauthenticated} unverified), draft claims: ${drafts.settled} settled/${drafts.released} released/${drafts.redrafted} redrafted, stale blocks: ${staleBlocks.reconciled} unwound/${staleBlocks.failed} pending`);
        // Isolation must not mask failure from job_health — all jobs ran,
        // but a failed step still marks this tick failed for ops visibility.
        if (failures.length) throw new Error(`inbox-hygiene partial failure: ${failures.join('; ')}`);
      });
    } catch (err) {
      logger.error(`[inbox-hygiene] Cron failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 7:00 AM — Morning email action list & digest notification
  // =========================================================================
  cron.schedule('0 7 * * *', async () => {
    try {
      // runExclusive: a deploy overlap at 7:30 must not post the digest twice
      // (and job_health now records this job). The dedupeKey below is the second line of defense.
      await runExclusive('email-digest-daily', async () => {
        // Window opens at ET midnight yesterday. The previous computation
        // used setHours(0,0,0,0) in server-local time — Railway runs UTC, so
        // the "overnight" window opened at UTC midnight (= 7–8 PM ET two days
        // prior) and the 7:30 AM digest counted ~35 hours of email.
        const windowStart = parseETDateTime(`${etDateString(addETDays(new Date(), -1))}T00:00:00`);

        const emails = await db('emails').where('received_at', '>=', windowStart);
        const unread = await db('emails')
          .where({ is_read: false, is_archived: false })
          .count('* as c').first();

        const leads = emails.filter(e => e.auto_action && e.auto_action.includes('lead_created')).length;
        const invoices = emails.filter(e => e.classification === 'vendor_invoice').length;
        // Actual quarantine-lane outcomes only — a known-sender skip or a
        // failed quarantine left the message available and must not be
        // digested as handled.
        const spam = emails.filter(e => /^spam_(quarantined|trashing|trashed|blocked)/.test(e.auto_action || '')).length;
        const invoiceAmounts = emails
          .filter(e => e.classification === 'vendor_invoice' && e.extracted_data)
          .reduce((sum, e) => {
            const data = typeof e.extracted_data === 'string' ? JSON.parse(e.extracted_data) : e.extracted_data;
            return sum + (parseFloat(data.invoice_amount) || 0);
          }, 0);

        const unreadCount = parseInt(unread?.c || 0);
        const parts = [`${unreadCount} unread`];
        if (leads > 0) parts.push(`${leads} leads created`);
        // Only claim a dollar figure when extraction actually produced one —
        // "4 invoices ($0.00 logged)" was a fabricated total, not a real zero.
        if (invoices > 0) {
          const invoiceLabel = `${invoices} invoice${invoices > 1 ? 's' : ''}`;
          parts.push(invoiceAmounts > 0
            ? `${invoiceLabel} ($${invoiceAmounts.toFixed(2)} logged)`
            : `${invoiceLabel} (amounts not extracted)`);
        }
        if (spam > 0) parts.push(`${spam} spam quarantined`);
        // Exception surface: quarantine attempts that FAILED left classified
        // spam sitting in the inbox — that's exactly what the digest exists
        // to flag.
        const quarantineIssues = emails.filter(e => ['spam_quarantine_failed', 'spam_quarantine_ambiguous'].includes(e.auto_action)).length;
        if (quarantineIssues > 0) parts.push(`${quarantineIssues} quarantine failure${quarantineIssues > 1 ? 's' : ''} (spam still in inbox)`);
        const unsubscribed = emails.filter(e => e.auto_action && e.auto_action.startsWith('newsletter_unsubscribed')).length;
        if (unsubscribed > 0) parts.push(`${unsubscribed} unsubscribed`);
        // Real Gmail draft ids only — 'pending' claims, reconciliation
        // sentinels (reconciled_replied / reconciled_existing_draft) and drafts
        // refused for a blank or safety verifier (refused_blank / refused_verifier)
        // are not drafts this agent created.
        const drafted = emails.filter(e => e.draft_gmail_id
          && !['pending', 'pending_auto_send', 'reconciled_existing_draft', 'reconciled_replied', 'refused_blank', 'refused_verifier'].includes(e.draft_gmail_id)
          && !String(e.draft_gmail_id).startsWith('auto_sent:')).length;
        if (drafted > 0) parts.push(`${drafted} repl${drafted > 1 ? 'ies' : 'y'} drafted`);

        // Action sections: unanswered leads/customers (2h+), urgent vendor/account
        // items, and Spam Hold preview (before 8:00 PM sweep). Isolated so one
        // query failure degrades its section without blocking the digest.
        let actionSections = { hasActionItems: false, text: '' };
        try {
          const { collectMorningDigestActionSections } = require('./email/inbox-hygiene');
          actionSections = await collectMorningDigestActionSections();
        } catch (e) {
          logger.warn(`[email-digest] action section collection failed: ${e.message}`);
        }

        // Through NotificationService (not a raw insert) so the admin bell
        // policy chokepoint covers the digest; notifyAdmin never throws.
        await require('./notification-service').notifyAdmin(
          'email_digest',
          'Morning Email Digest',
          `${emails.length} emails overnight. ${parts.join(', ')}.${actionSections.text} Check /admin/email for details.`,
          {
            icon: '\uD83D\uDCE7',
            link: '/admin/email',
            // One digest per ET morning, even if the tick runs twice.
            dedupeKey: `email-digest:${etDateString()}`,
            metadata: { severity: (unreadCount > 10 || actionSections.hasActionItems || quarantineIssues > 0) ? 'high' : 'low' },
          },
        );

        logger.info(`[email-digest] Morning digest: ${emails.length} emails, ${leads} leads, ${spam} spam`);
      });
    } catch (err) {
      logger.error(`[email-digest] Cron failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 2 HOURS — Estimate follow-up SMS (unviewed, viewed-not-accepted, expiring)
  // =========================================================================
  cron.schedule('0 */2 * * *', async () => {
    try {
      // The 5-min engine tick shares this lock (codex 2736 r6), fires on
      // the same :00 boundary, and its dark-mode backlog drain can hold it
      // for minutes — a plain non-blocking skip would cost this job a whole
      // 2h tick and age estimates out of the legacy stages' bounded windows
      // (codex 2736 r11: sent_at 24–48h etc.). Retry the lease a few times;
      // sweep-style queries make a slightly-late run equivalent to an
      // on-time one, and the atomic claims keep a duplicate-adjacent run
      // safe. The ENGINE stays the only lane allowed to skip outright.
      const LEASE_RETRIES = 5;
      const LEASE_RETRY_MS = 60000;
      for (let attempt = 0; attempt <= LEASE_RETRIES; attempt++) {
        const result = await runExclusive('estimate-follow-up', async () => {
          const EstimateFollowUp = require('./estimate-follow-up');
          const res = await EstimateFollowUp.checkAll();
          if (res.sent > 0) logger.info(`Estimate follow-ups: ${res.sent} sent`);
          return res;
        });
        if (!result?.skipped) break;
        if (attempt < LEASE_RETRIES) {
          logger.info(`[est-followup] lease held (attempt ${attempt + 1}/${LEASE_RETRIES + 1}) — retrying in ${LEASE_RETRY_MS / 1000}s`);
          await new Promise((resolve) => setTimeout(resolve, LEASE_RETRY_MS));
        } else {
          logger.warn('[est-followup] lease still held after retries — skipping this 2h tick');
        }
      }
    } catch (err) {
      logger.error(`Estimate follow-up job failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 5 MIN — Estimate engagement engine (behavior-triggered follow-ups)
  //
  // Sweeps the time-based rules into the job queue, then processes due jobs
  // (view-event rules enqueue from the estimate view hook). 5-min cadence is
  // what makes the 15-minute return-visit trigger real. Dark behind
  // GATE_ESTIMATE_ENGAGEMENT_FOLLOWUP: off = jobs are consumed as 'shadow'
  // and would-sends logged, nothing customer-facing.
  // =========================================================================
  cron.schedule('*/5 * * * *', async () => {
    try {
      // SAME advisory lock as the legacy follow-up cron (codex 2736 r6):
      // both lanes read/bump the shared follow_up_count / last_follow_up_at
      // counters, so a same-minute overlap could let each pass a stale
      // spacing/cap check and double-touch the customer. One lock
      // serializes them; the engine just skips a 5-min tick when the 2h
      // job holds it.
      await runExclusive('estimate-follow-up', async () => {
        const EngagementEngine = require('./estimate-engagement-engine');
        await EngagementEngine.sweepTimeRules();
        await EngagementEngine.processDueJobs();
      });
      // Best-effort, AFTER the engine's own work and outside its lock: close
      // hot-estimate bells whose estimate settled (ALERT_EPISODES). Never
      // fails or delays the tick's result.
      try {
        await require('./estimate-hot-view-alert').closeSettledHotViewAlerts();
      } catch (err) {
        logger.warn(`[est-engage] hot-view settle pass failed: ${err.message}`);
      }
      // The same for the stuck-booking alerts of estimates that settled (estimate-stuck-alert.js; never throws).
      await require('./estimate-stuck-alert').closeSettledStuckAlerts();
      // And the no-time-soon bells (estimate-no-time-soon-check.js; no picker run, never throws).
      await require('./estimate-no-time-soon-check').closeSettledNoTimeSoonAlerts();
      // And the first-visit request bells (GATE_ESTIMATE_APPROVE_PREFERRED_TIME) once their estimate is accepted, declined, expired or archived (never throws).
      await require('./estimate-first-visit-request').closeSettledRequestBells();
    } catch (err) {
      logger.error(`[est-engage] cron failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 30 MIN (:04/:34 — own minutes, off the :00/:30 pool pile-up) — Abandoned-booking recovery (1h SMS + 24h email)
  //
  // Chases /book drop-offs captured as booking_intents. 30-min cadence keeps the
  // ~1h first-touch SMS responsive. Suppression is enforced in
  // the service + the messaging validator. Ships LIVE; kill switch is
  // GATE_BOOKING_ABANDON_RECOVERY=false (then it only shadow-logs counts).
  // =========================================================================
  cron.schedule('4,34 * * * *', async () => {
    try {
      await runExclusive('booking-abandon-recovery', async () => {
        const BookingAbandonRecovery = require('./booking-abandon-recovery');
        const result = await BookingAbandonRecovery.checkAbandoned();
        if (result.sent > 0) logger.info(`Booking recovery: ${result.sms} SMS + ${result.email} email sent`);
      });
    } catch (err) {
      logger.error(`Booking abandon recovery job failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // Estimate extensions are manual-only. Do not auto-renew expired estimates
  // from cron; staff can extend deliberately through the admin estimate route.

  // =========================================================================
  // EVERY 15 MIN — Release expired slot reservations
  //
  // Reserve→accept holds set scheduled_services.reservation_expires_at to
  // NOW() + 15min. When a customer abandons before accepting (closes tab,
  // network drops, sits past the countdown) the row sticks around marked
  // as occupied for that (tech, date, window) tuple, blocking other
  // customers from picking the slot. Cadence matches the 15-min TTL so
  // worst-case stale-hold lifetime is ~30 min (TTL + cleanup interval).
  //
  // releaseExpiredReservations() is a narrow DELETE on rows where
  // reservation_expires_at < NOW() — see slot-reservation.js for the
  // index that keeps the scan cheap.
  // =========================================================================
  cron.schedule('*/15 * * * *', async () => {
    try {
      const { releaseExpiredReservations } = require('./slot-reservation');
      const result = await releaseExpiredReservations();
      if (result.released > 0) logger.info(`[slot-reservation] released ${result.released} expired reservation(s)`);
    } catch (err) {
      logger.error(`Slot reservation cleanup failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // HOURLY — Archive expired one-tap purchase drafts
  //
  // A one-tap init synthesizes a 24h draft estimate. The overlay's close
  // handler voids + archives it, but a crashed tab or closed laptop never
  // fires that — and the admin estimate pipeline lists every unarchived
  // draft. This sweep voids open purchases whose draft has expired and
  // archives the drafts so abandons age out within ~25h. Inert while
  // GATE_ONE_TAP_PURCHASE has never been on (no rows).
  // =========================================================================
  cron.schedule('40 * * * *', async () => {
    try {
      const { sweepStaleOneTapDrafts } = require('./one-tap-purchase');
      await sweepStaleOneTapDrafts();
    } catch (err) {
      logger.error(`One-tap stale-draft sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // Estimate actuals reconcile — nightly, joins completed services back to
  // the accepted estimate that created them and writes the priced-vs-observed
  // ledger (estimate_actuals). Systematic-bias aggregates are read via
  // GET /api/admin/estimates/actuals-variance.
  // =========================================================================
  cron.schedule('37 2 * * *', async () => {
    try {
      const { runEstimateActualsReconcile } = require('./estimate-actuals');
      const result = await runEstimateActualsReconcile();
      if (result.written > 0) {
        logger.info(`[estimate-actuals] nightly reconcile wrote ${result.written} row(s)`);
      }
    } catch (err) {
      logger.error(`Estimate actuals reconcile cron failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // Dashboard alerts — every 5 minutes, detect transitions in operational
  // alerts and fan out Waves admin notifications.
  // See server/services/dashboard-alerts-cron.js for the diff logic.
  // =========================================================================
  cron.schedule('*/5 * * * *', async () => {
    try {
      // runExclusive records a failure only when the body throws: an alert
      // whose read failed (result.failedIds) fails the tick AFTER the state
      // write, so job_health shows it. Its state row was kept, so nothing
      // re-fires. The job name differs from the service's own advisory-lock
      // key ('cron:' prefix), so the two locks never collide.
      await runExclusive('dashboard-alerts-cron', async () => {
        const { runDashboardAlertsCheck } = require('./dashboard-alerts-cron');
        const result = await runDashboardAlertsCheck();
        if (result.fired > 0 || result.cleared > 0) {
          logger.info(`[dashboard-alerts] fired=${result.fired} cleared=${result.cleared} active=${result.current}`);
        }
        if (result.error) throw new Error('dashboard-alerts-cron: the alert check or its state write failed');
        if (result.failedIds?.length) {
          throw new Error(`dashboard-alerts-cron: ${result.failedIds.length} alert read(s) failed (${result.failedIds.join(', ')})`);
        }
      });
    } catch (err) {
      logger.error(`Dashboard alerts cron failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 11:21PM — Dashboard check health (read-only). Posts one engineering
  // FIX row to the ops digest when a dashboard alert check fails two reads a
  // minute apart, and retires it on the first clean night. Late evening: the
  // closeout check reads statuses only for visits completed that day, so an
  // early-morning run would skip that path. No other fixed or hourly job runs
  // at this minute (#3208 rule). See server/services/dashboard-check-health.js.
  // =========================================================================
  cron.schedule('21 23 * * *', async () => {
    try {
      await runExclusive('dashboard-check-health', async () => {
        const { runDashboardCheckHealth } = require('./dashboard-check-health');
        const result = await runDashboardCheckHealth();
        logger.info(`[dashboard-check-health] cron run: ${JSON.stringify({ failed: result.failed, cleared: result.cleared || [] })}`);
        // A finding that could not be delivered must read as a FAILED run in
        // job_health: rethrow so runExclusive records it.
        if (result.delivery && result.delivery.ok === false) {
          throw new Error(`dashboard-check-health: the finding was not delivered (${result.delivery.error || 'send failed'})`);
        }
      });
    } catch (err) {
      logger.error(`Dashboard check health failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 11:31PM — Failing jobs check (read-only). Posts one engineering FIX
  // row to the ops digest that lists each scheduled job whose last run failed
  // or has not ended and that has had no good run for 2 hours, and retires it
  // on the first clean night. Late evening, after most daily jobs have run.
  // No other fixed or hourly job runs at this minute (#3208 rule). See
  // server/services/failing-jobs-check.js.
  // =========================================================================
  cron.schedule('31 23 * * *', async () => {
    try {
      await runExclusive('failing-jobs-check', async () => {
        const { runFailingJobsCheck } = require('./failing-jobs-check');
        const result = await runFailingJobsCheck();
        logger.info(`[failing-jobs-check] cron run: ${JSON.stringify({ failing: result.failing })}`);
        // A finding that could not be delivered must read as a FAILED run in
        // job_health: rethrow so runExclusive records it.
        if (result.delivery && result.delivery.ok === false) {
          throw new Error(`failing-jobs-check: the finding was not delivered (${result.delivery.error || 'send failed'})`);
        }
      });
    } catch (err) {
      logger.error(`Failing jobs check failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 11:32PM — Text name spelling check (read-only). Posts one
  // engineering FIX row to the ops digest when a staff text of the last 24
  // hours spelled its customer's name differently from the record (the rules
  // the mic re-spells with), and retires it on the first clean night. Late
  // evening, after the day's texts. No other fixed or hourly job runs at this
  // minute (#3208 rule). See server/services/text-name-spelling-check.js.
  // =========================================================================
  cron.schedule('32 23 * * *', async () => {
    try {
      await runExclusive('text-name-spelling-check', async () => {
        const { runTextNameSpellingCheck } = require('./text-name-spelling-check');
        const result = await runTextNameSpellingCheck();
        logger.info(`[text-name-spelling] cron run: ${JSON.stringify({ checked: result.checked, found: result.findings.length })}`);
        // A finding that could not be delivered must read as a FAILED run in
        // job_health: rethrow so runExclusive records it.
        if (result.delivery && result.delivery.ok === false) {
          throw new Error(`text-name-spelling-check: the finding was not delivered (${result.delivery.error || 'send failed'})`);
        }
      });
    } catch (err) {
      logger.error(`Text name spelling check failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 11:51PM — Tab reload check (read-only). Posts one engineering FIX
  // row to the ops digest when a staff page view it has not read yet ran an
  // out-of-date portal build that should have reloaded (the usage beacon logs
  // the tab's build and what kept it there), and retires it on the first
  // clean night. Late evening, after the day's staff use. No other fixed or
  // hourly job runs at this minute (#3208 rule). See
  // server/services/tab-reload-check.js.
  // =========================================================================
  cron.schedule('51 23 * * *', async () => {
    try {
      await runExclusive('tab-reload-check', async () => {
        const { runTabReloadCheck } = require('./tab-reload-check');
        const result = await runTabReloadCheck();
        logger.info(`[tab-reload-check] cron run: ${JSON.stringify({ views: result.views })}`);
        // A finding that could not be delivered must read as a FAILED run in
        // job_health: rethrow so runExclusive records it.
        if (result.delivery && result.delivery.ok === false) {
          throw new Error(`tab-reload-check: the finding was not delivered (${result.delivery.error || 'send failed'})`);
        }
      });
    } catch (err) {
      logger.error(`Tab reload check failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 11:30PM — Late-sent bill check (read-only). Posts one engineering
  // FIX row to the ops digest when an open self-pay bill first sent in the
  // last 7 days had a due date before the day it went out (a delivery path
  // that skipped invoice-helpers.js firstDeliveryDueDate), and retires it on
  // the first clean night. Late evening, after the day's sends. No other fixed
  // or hourly job runs at this minute (#3208 rule). See
  // server/services/late-sent-bill-check.js.
  // =========================================================================
  cron.schedule('30 23 * * *', async () => {
    try {
      await runExclusive('late-sent-bill-check', async () => {
        const { runLateSentBillCheck } = require('./late-sent-bill-check');
        const result = await runLateSentBillCheck();
        logger.info(`[late-sent-bill] cron run: ${JSON.stringify({ found: result.found })}`);
        // A finding that could not be delivered must read as a FAILED run in
        // job_health: rethrow so runExclusive records it.
        if (result.delivery && result.delivery.ok === false) {
          throw new Error(`late-sent-bill-check: the finding was not delivered (${result.delivery.error || 'send failed'})`);
        }
      });
    } catch (err) {
      logger.error(`Late-sent bill check failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // Property-lookup parser canary — daily at 10:17 AM ET, one golden parcel
  // per county through the real by-parcel pipeline; alerts when a county PAO
  // layout change silently breaks the scrape-based parsers. Day, not night:
  // the Sarasota host stopped answering at 4:17 AM (Nov 4-6, 2026) while
  // estimate lookups in the day still resolved, so a night run paged for an
  // outage no estimate sees. See server/services/property-lookup-canary.js.
  // Re-run when a deploy kills it mid-run, so a busy merge day still gets
  // its health check.
  // =========================================================================
  const runPropertyLookupCanaryTick = async () => {
    try {
      const { runPropertyLookupCanary } = require('./property-lookup-canary');
      const result = await runPropertyLookupCanary();
      if (result.failures?.length) {
        logger.warn(`[property-lookup-canary] ${result.failures.length} failing check(s)`);
      }
    } catch (err) {
      logger.error(`Property-lookup canary cron failed: ${err.message}`);
    }
  };
  cron.schedule('17 10 * * *', runPropertyLookupCanaryTick, { timezone: 'America/New_York' });
  // No retry once the killed run wrote its check state: the alert and the
  // streak counters for the day are already recorded, and a second run
  // would ring a second bell and count one day twice.
  registerDeployKillRetry('property-lookup-canary', runPropertyLookupCanaryTick, {
    shouldRetry: async (row) => !(await require('./property-lookup-canary').canaryStateWrittenSince(row.last_started_at)),
  });

  // =========================================================================
  // WaveGuard inventory forecast — proactive product shortage warning before
  // the scheduled treatments need the products.
  // =========================================================================
  cron.schedule('45 5 * * *', async () => {
    try {
      const { runWaveGuardInventoryForecastCheck, DEFAULT_FORECAST_DAYS } = require('./waveguard-inventory-forecast');
      const result = await runWaveGuardInventoryForecastCheck({ days: DEFAULT_FORECAST_DAYS, limit: 150, source: 'scheduled_daily' });
      if (!result.skipped) {
        logger.info(`[waveguard-inventory-forecast] ok=${result.ok || 0} warning=${result.warning || 0} short=${result.short || 0} unit_mismatch=${result.unit_mismatch || 0} not_tracked=${result.not_tracked || 0} products=${result.productCount || 0}`);
      }
    } catch (err) {
      logger.error(`WaveGuard inventory forecast check failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 8:23AM — Tax Deadline Alerting (admin bell reminders for upcoming filings)
  // 8:23 not 8:00: it shared the 8:00:00 minute with the monthly-billing
  // sweep and pool exhaustion failed it 4 runs straight (job_health:
  // "Timeout acquiring a connection"). One minute per job — #3208 rule.
  // =========================================================================
  cron.schedule('23 8 * * *', async () => {
    logger.info('Running: tax deadline alert check');
    try {
      await runExclusive('tax-deadline-alerts', async () => {
      const now = new Date();

      // Payroll tax rows (GATE_PAYROLL_TAX_CALENDAR; returns at once when off)
      // so quarters with no pay run and new hires are on the calendar and
      // get this run's reminder. Never throws.
      await require('./payroll-tax-calendar').syncPayrollFilingsSafe();

      // Owner 2026-10-30: the reminders ring the admin bell, one per row and stage.
      await require('./tax-deadline-reminders').runTaxDeadlineReminders({ now });
      });
    } catch (err) {
      logger.error(`Tax deadline alert failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // SUNDAY 7AM — Weekly Tax Advisor report (owner spend approved 2026-12-02:
  // ~$0.75-$1.25/mo for weekly MODELS.FLAGSHIP + Anthropic web_search run)
  // =========================================================================
  cron.schedule('0 7 * * 0', async () => {
    try {
      // runExclusive: a deploy overlap must not run the paid analysis twice.
      await runExclusive('tax-advisor-weekly', async () => {
        const TaxAdvisor = require('./tax-advisor');
        await TaxAdvisor.generateWeeklyReport();
        logger.info('Tax Advisor weekly report generated');
      });
    } catch (err) {
      logger.error(`Tax Advisor failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // Customer health scoring is consolidated into the single nightly Customer
  // Intelligence Pipeline (3AM ET): detect signals → score (customer-health.js,
  // the sole canonical engine) → enrich (upsell/next-action/LTV).
  // The former 2AM (customer-health-v2 → unread customers.health_score) and
  // 2:15AM (standalone v3) jobs were removed to end the three-writer collision.

  // (Removed 2026-07-06) The 28th-of-month WaveGuard billing-reminder text is
  // retired — autopay customers already get the pre-charge notice, and the
  // extra monthly text was noise (owner call).

  // =========================================================================
  // EVERY 15 MIN — Process scheduled content (blog + social auto-publish).
  // runExclusive: the tick drives external side effects (publishToAll to
  // every social platform, Astro publish PRs), and while the row claims are
  // now compare-and-set, the stale-'publishing' sweeps at the top of
  // processScheduledPosts are only provably safe when no sibling tick can
  // have a publish in flight — the advisory lock guarantees that (deploy
  // overlap and slow prior ticks alike).
  // =========================================================================
  cron.schedule('*/15 * * * *', async () => {
    try {
      await runExclusive('content-scheduler-tick', async () => {
        const ContentScheduler = require('./content-scheduler');
        const result = await ContentScheduler.processScheduledPosts();
        if (result.blogCount > 0 || result.socialCount > 0) {
          logger.info(`Content scheduler: ${result.blogCount} blog(s), ${result.socialCount} social post(s) published`);
        }
        if (result.socialSkipped) {
          // social portion was skipped by feature flag — don't log noise
        }
        // Re-drive newsletter social shares stranded by a crash between
        // send-completion and the fire-and-forget share in sendCampaign.
        await ContentScheduler.retryStrandedNewsletterShares();
      });
    } catch (err) {
      logger.error(`Content scheduler failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 1:20AM ET — Content registry maintenance.
  // Syncs the registry from the pinned GitHub Astro source, refreshes live
  // HTTP/sitemap status for published/reconciled rows, then (gated on
  // GATE_SEO_INTELLIGENCE) checks every owned URL an AI answer engine cited
  // in the last 30 days for a silent break the registry sweep alone
  // wouldn't see (server/services/seo/owned-url-health.js).
  // =========================================================================
  cron.schedule('20 1 * * *', async () => {
    try {
      // runExclusive: a Railway deploy overlap must not run the sweep twice —
      // the owned-URL health step sends a FIX digest, and a second instance
      // would double-send it or race a clean retirement against a failure.
      await runExclusive('content-registry-maintenance', async () => {
        const result = await runContentRegistryMaintenance();
        logger.info(`[content-registry] maintenance complete: sync=${JSON.stringify(result.sync)} live=${JSON.stringify(result.live)} ownedUrlHealth=${JSON.stringify(result.ownedUrlHealth)}`);
      });
    } catch (err) {
      logger.error(`[content-registry] maintenance failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 4 HOURS — Check RSS feed for new blog posts → auto-post to social
  // =========================================================================
  cron.schedule('0 */4 * * *', async () => {
    const { SOCIAL_FLAGS } = require('./social-media');
    if (!SOCIAL_FLAGS.automationEnabled || !SOCIAL_FLAGS.rssAutopublish) {
      return; // silently skip — flags not enabled
    }
    logger.info('Running: RSS social media check');
    try {
      const SocialMediaService = require('./social-media');
      const result = await SocialMediaService.checkAndPublish();
      logger.info(`RSS social media check done: ${result.published || 0} published, ${result.failed || 0} failed, ${result.processed} checked`);
    } catch (err) {
      logger.error(`RSS social media check failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 5:15 AM ET — Social engagement ingest (likes/comments/shares for
  // our own published posts → social_post_engagement). Read-only against the
  // platform APIs; sweep-style so runExclusive's skip-on-contention is safe.
  // Dark until SOCIAL_ENGAGEMENT_SYNC_ENABLED=true.
  // =========================================================================
  cron.schedule('15 5 * * *', async () => {
    const { SOCIAL_FLAGS } = require('./social-media');
    if (!SOCIAL_FLAGS.engagementSync) return; // silently skip — dark
    try {
      await runExclusive('social-engagement-ingest', async () => {
        const { syncRecentEngagement } = require('./social-engagement');
        await syncRecentEngagement();
      });
    } catch (err) {
      logger.error(`[social-engagement] ingest failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 6:30 AM ET — Autonomous Social Content Studio
  // One post per day at a fixed, good-engagement time (avoids the off-hours
  // drift an hourly check + 24h interval produced). runAutonomous still enforces
  // the kill switch (SOCIAL_AUTONOMOUS_STUDIO_ENABLED), the distinct cron opt-in,
  // the DB-backed cadence guard, and a Postgres advisory lock — so duplicate
  // fires (restart/pod overlap, a recent manual force) are still deduped. The
  // cadence interval is < 24h (see SOCIAL_AUTONOMOUS_INTERVAL_HOURS default) so
  // this fixed daily tick always clears the guard instead of being skipped by
  // sub-minute drift.
  // =========================================================================
  cron.schedule('30 6 * * *', async () => {
    const SocialContentStudio = require('./social-content-studio');
    const flags = SocialContentStudio.AUTONOMOUS_FLAGS;
    // Requires BOTH the studio kill switch AND the distinct cron opt-in, so
    // enabling the Studio for manual admin use does not by itself start hourly
    // automatic publishing.
    if (!flags.enabled || !flags.cronEnabled) {
      return; // silently skip — studio off, or autonomous cron not opted in
    }
    try {
      const result = await SocialContentStudio.runAutonomous({ force: false });
      if (result?.skipped) {
        // result.reason can embed validateContent output, which may include a
        // full phone number or email — never log raw PII (AGENTS.md P1). Redact
        // phone/email-like substrings before logging the skip reason.
        const safeReason = String(result.reason || '')
          .replace(/\(?\d{3}\)?[\s.\-]?\d{3}[\s.\-]?\d{4}/g, '[redacted-phone]')
          .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[redacted-email]');
        logger.info(`[social-studio] autonomous run skipped: ${safeReason}`);
      } else {
        logger.info(`[social-studio] autonomous run complete: status=${result?.run?.status || result?.status || 'done'}`);
      }
    } catch (err) {
      logger.error(`[social-studio] autonomous run failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 2 HOURS — Adjust ad budgets based on capacity
  // =========================================================================
  cron.schedule('0 */2 * * *', async () => {
    logger.info('Running: ad budget adjustment');
    try {
      const BudgetManager = require('./ads/budget-manager');
      // runExclusive records job_health ('ads-budget-adjust') and keeps an
      // overlapping deploy instance from pushing the same budgets twice. It
      // never changes which budget is pushed: a run where any campaign's push
      // or save failed throws so the failed tick shows in job_health.
      await runExclusive('ads-budget-adjust', async () => {
        const result = await BudgetManager.adjustBudgets();
        if (result && result.failed > 0) {
          throw new Error(`ad budget adjustment: ${result.failed} of ${result.evaluated} campaign(s) failed`);
        }
        // Budgets are already settled; only the gap-rule record was lost.
        if (result && result.recordFailed) {
          throw new Error('ad budget adjustment: the gap-rule record was not saved');
        }
        return result;
      });
    } catch (err) {
      logger.error(`Ad budget adjustment failed: ${err.message}`);
    }
    // Ads follow the route, step 1 (record only, $0): writes down each technician's areas, room and ZIP list.
    // Its own try, so a failed budget run still records and a failed record never touches the budget run. It
    // changes no budget, campaign, visit or message and makes no Google Ads call. See ads/route-areas.js.
    try {
      await runExclusive('ads-route-areas', () => require('./ads/route-areas').recordRouteAreas());
    } catch (err) {
      logger.error(`Ad route-areas record failed: ${err.message}`);
    }
    // Ads follow the route, step 2 (record only, $0): for each campaign marked with a route line, what the route rule
    // would do (base or stop, and the change to its location list). Its own try and its own job_health row, after
    // the budget run, so it can never delay or fail a budget change. It reads Google Ads and changes nothing. With
    // no marked campaign it is one read of ad_campaigns. See ads/route-fill.js.
    try {
      await runExclusive('ads-route-fill', () => require('./ads/route-fill').recordRouteFill());
    } catch (err) {
      logger.error(`Ad route-fill record failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 2 HOURS at :20 — Ads health alerts (owner 2026-11-05, "ALERT"). One
  // standing Leads bell for a person while an enabled Google Ads campaign cannot
  // serve or an enabled ad is disapproved, and one engineering row in Claude's
  // queue while ad conversion uploads fail. Each clears itself. Dark behind
  // GATE_ADS_HEALTH_ALERTS (off = no query; shadow = audit_log only). runExclusive
  // records job_health and keeps a deploy overlap from running two; a source that
  // cannot be read fails the tick. See server/services/ads/ads-health-alerts.js.
  // =========================================================================
  cron.schedule('20 */2 * * *', async () => {
    try {
      await runExclusive('ads-health-alerts', () => require('./ads/ads-health-alerts').runAdsHealthAlerts());
    } catch (err) {
      logger.error(`Ads health alerts failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 6:30 AM ET — Paid-page health check (landing pages, redirects, tags).
  // Re-checks failures once after 15s; active failures ring the Leads bell,
  // paused-only failures route to Claude's engineering queue. Zero alerts when
  // clean. See server/services/ads/paid-page-health.js.
  // =========================================================================
  cron.schedule('30 6 * * *', async () => {
    try {
      await runExclusive('paid-page-health', () => require('./ads/paid-page-health').runPaidPageHealth());
    } catch (err) {
      logger.error(`Paid-page health check failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 7:25 AM ET — Sent-vs-received ad match & unknown-source lead check.
  // Compares Google Data Manager + Meta CAPI uploads vs. platform counts and
  // tracks 14d unknown-source lead share. Issues route to Claude's queue;
  // clean runs retire any open digest. See server/services/ads/ad-match-health.js.
  // =========================================================================
  cron.schedule('25 7 * * *', async () => {
    try {
      await runExclusive('ad-match-health', () => require('./ads/ad-match-health').runAdMatchHealth());
    } catch (err) {
      logger.error(`Ad-match health check failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // 6:06, 14:06 and 15:06 ET — Schedule rain record (record only, $0; owner 2026-11-23, plan v2). What the rain rule
  // would do to the next work day's schedule: a same-day re-time, or a one-off move to another day when the whole day
  // is wet, at most 10 a day. The 14:06 run is the 2 PM cutoff (frozen); 15:06 only retries a cutoff that failed; 6:06 on
  // the day itself rechecks beside it and scores past days against measured radar rain. Writes only its own
  // system_settings rows: no visit change, text, email or admin notification, no paid call (NWS + MRMS), so no gate.
  // Off the :00 beat the ad crons use. runExclusive records job_health ('schedule-rain-record') and keeps a deploy
  // overlap from writing twice. See scheduling/rain-schedule-record.js.
  // =========================================================================
  cron.schedule('6 6,14,15 * * *', async () => {
    try {
      await runExclusive('schedule-rain-record', () => require('./scheduling/rain-schedule-record').runScheduleRainRecord());
    } catch (err) {
      logger.error(`Schedule rain record failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // NIGHTLY 3AM — Customer Intelligence Pipeline
  // =========================================================================
  cron.schedule('0 3 * * *', async () => {
    logger.info('Running: customer intelligence pipeline');
    let step = 'step 1 (signal detection)';
    try {
      const SignalDetector = require('./customer-intelligence/signal-detector');
      const HealthScorer = require('./customer-intelligence/health-scorer');

      // Step 1: Detect signals. Isolated so a detection failure doesn't skip
      // tonight's scoring — this is now the only nightly health-score refresh,
      // and scoring folds whatever signals already exist.
      try {
        const signalResult = await SignalDetector.detectAllSignals();
        logger.info(`Signals: ${signalResult.newSignals} new from ${signalResult.customersScanned} customers`);
      } catch (err) {
        logger.error(`Signal detection failed (continuing to scoring): ${err.message}`);
      }

      // Step 2: Score health — single canonical engine (customer-health.js).
      // Runs after signal detection so tonight's fresh signals fold into the
      // score. Sole writer of overall_score / churn_risk / sub-scores.
      step = 'step 2 (health scoring)';
      const { scoreAllCustomers } = require('./customer-health');
      const healthResult = await scoreAllCustomers();
      logger.info(`Health: ${healthResult.scored} scored, ${healthResult.failed} failed`);

      // Step 2b: Enrich scored rows with upsell / next-action / LTV (no score
      // recompute — adds intelligence columns only).
      step = 'step 2b (intelligence enrichment)';
      const enrichResult = await HealthScorer.enrichAllCustomers();
      logger.info(`Enrichment: ${enrichResult.enriched} enriched, ${enrichResult.upsells} upsells`);

      logger.info('Customer intelligence complete');
    } catch (err) {
      logger.error(`Customer intelligence pipeline failed at ${step}: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // HOURLY (:33 — own minute, also clear of the daily 10:26 pre-visit card
  // sweep; was :30, which shared the pool with ~25 other ticks and starved
  // the Twilio voice webhooks on 2026-08-29) — Verify CSR follow-up tasks
  // =========================================================================
  cron.schedule('33 * * * *', async () => {
    logger.info('Running: follow-up task verification');
    try {
      // runExclusive: verifyFollowUps expires past-deadline tasks — a
      // deploy-overlap tick racing itself can double-process the same rows.
      const verifyLock = await runExclusive('csr-follow-up-verify', async () => {
        const CSRCoach = require('./csr/csr-coach');
        await CSRCoach.verifyFollowUps();
      });
      if (verifyLock && verifyLock.skipped && verifyLock.reason !== 'lease_held') {
        const { recordJobStart, recordJobEnd } = require('../utils/cron-lock');
        const t0 = Date.now();
        await recordJobStart('csr-follow-up-verify').catch(() => {});
        await recordJobEnd('csr-follow-up-verify', t0, new Error(`tick skipped: ${verifyLock.reason || 'no_connection'}`)).catch(() => {});
        throw new Error(`follow-up verification tick skipped: ${verifyLock.reason || 'no_connection'}`);
      }
    } catch (err) {
      logger.error(`Follow-up verification failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // FRIDAY 8AM — Weekly CSR team recommendation
  // =========================================================================
  cron.schedule('0 8 * * 5', async () => {
    logger.info('Running: weekly CSR recommendation');
    try {
      const CSRCoach = require('./csr/csr-coach');
      // One period for the whole tip: the seven completed ET days before today (completedWeekDates), so one Friday's
      // tip starts where the last one ended. The scored-call recommendation and the call-outcomes line both read it.
      const { loadWeeklyCallOutcomes, formatWeeklyCallOutcomes, completedWeekDates } = require('./csr/weekly-call-outcomes');
      const now = new Date();
      const rec = await CSRCoach.generateWeeklyTeamRecommendation({ between: completedWeekDates(now) });
      // Was an internal text to the owner's phone, silenced since 2026-09
      // (services/owner-alerts.js). One row per week.
      if (rec.recommendation) {
        const { recordOwnerAlert, whyFromFreeText } = require('./owner-alerts');
        // The week's new-customer call outcomes lead the tip; a failed read drops the line, never the tip.
        const outcomesLine = await loadWeeklyCallOutcomes({ now, completedDays: true }).then(formatWeeklyCallOutcomes).catch(() => '');
        await recordOwnerAlert('csr-weekly-tip', {
          action: 'read the weekly call coaching tip',
          why: whyFromFreeText(rec.recommendation),
          subject: { type: 'check', id: 'csr-weekly-tip' },
          text: `Weekly CSR Tip:\n\n${outcomesLine ? `${outcomesLine}\n\n` : ''}${rec.recommendation}\n\n${rec.dataPoint || ''}\n${rec.estimatedImpact || ''}`,
          link: '/admin/communications',
          dedupeKey: `owner-alert:csr-weekly-tip:${etDateString()}`,
        });
      }
    } catch (err) {
      logger.error(`Weekly CSR rec failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

// =========================================================================
  // WEEKLY SUNDAY 6AM — Full blog content audit
  // =========================================================================
  cron.schedule('0 6 * * 0', async () => {
    logger.info('Running: blog content audit');
    try {
      const BlogAuditor = require('./content/blog-auditor');
      const audit = await BlogAuditor.runFullAudit();
      await db('ai_audits').insert({
        audit_type: 'blog_content',
        audit_date: new Date(),
        report_data: JSON.stringify(audit),
        recommendation_count: audit.recommendations?.length || 0,
        critical_issues: audit.duplicates?.length || 0,
        status: 'completed',
      });
    } catch (err) {
      logger.error(`Blog audit failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 6AM — Google Ads sync (campaigns, performance, search terms)
  // =========================================================================
  // runExclusive records job_health ('google-ads-sync'). The steps (campaigns,
  // performance, search terms, the owner's negative word list) live in
  // ads/google-ads-daily-sync.js, shared with the admin POST /sync route under
  // the same lock: every step runs with throwOnError, all run even if one
  // fails, and the run then throws the first failure's message. job_health
  // failures surface through ops-queue laneScheduledJobs.
  cron.schedule('0 6 * * *', async () => {
    try {
      const googleAds = require('./ads/google-ads');
      if (!googleAds.isConfigured()) return;
      await runExclusive('google-ads-sync', async () => {
        logger.info('Running: Google Ads daily sync');
        await require('./ads/google-ads-daily-sync').runGoogleAdsDailySync();
        logger.info('Google Ads daily sync complete');
      });
    } catch (err) {
      logger.error(`Google Ads sync failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 6:10AM — Google Local Services Ads sync (account row, cost, leads)
  // Local Services runs in its own Google Ads account. The sync mirrors it into
  // one ad_campaigns row and its ad_performance_daily days (platform='google_lsa'), so the Ads page
  // shows its cost and its charged leads. Read-only; it runs before the 6:25
  // cost allocation. runExclusive records job_health ('google-lsa-sync'). A
  // failed step throws with Google's reason, so the job reads failed.
  // =========================================================================
  cron.schedule('10 6 * * *', async () => {
    try {
      const googleLsa = require('./ads/google-lsa');
      if (!googleLsa.isConfigured()) return;
      await runExclusive('google-lsa-sync', async () => {
        logger.info('Running: Google Local Services daily sync');
        await googleLsa.runDailySync();
        logger.info('Google Local Services daily sync complete');
      });
    } catch (err) {
      logger.error(`Google Local Services sync failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // HOURLY :12 — Google Local Services lead match, step A (owner 2026-11-23)
  // Google forbids a tracking number on the Local Services profile, so those
  // calls ring the Bradenton office line and the portal files them as website
  // calls. This job stores each Google lead of the last 30 days in lsa_leads and
  // matches it to the call_log row, lead and customer. It only reads Google and
  // writes lsa_leads: no existing attribution changes, no message goes out.
  // runExclusive records job_health ('google-lsa-leads'); a failed read throws
  // with Google's reason, so the job reads failed.
  // =========================================================================
  cron.schedule('12 * * * *', async () => {
    const googleLsa = require('./ads/google-lsa');
    if (!googleLsa.isConfigured()) return;
    let syncCompleted = false;
    try {
      await runExclusive('google-lsa-leads', async () => {
        await require('./ads/google-lsa-leads').runLeadSync();
        syncCompleted = true;
      });
    } catch (err) {
      // err.message is safe here: runLeadSync throws only Google's reason or a
      // database step, code and constraint (never a row's phone or name).
      logger.error(`Google Local Services lead match failed: ${err.message}`);
    }
    if (!syncCompleted) return;
    try {
      const { lsaLeadFeedbackEnabled } = require('../config/feature-gates');
      if (typeof lsaLeadFeedbackEnabled === 'function' && lsaLeadFeedbackEnabled()) {
        const customer = googleLsa.getCustomer();
        if (customer) {
          await runExclusive('google-lsa-feedback', async () => {
            const fb = await require('./ads/google-lsa-feedback').runLeadFeedback({
              account: googleLsa._private.customerId(),
              customer,
            });
            if (fb && fb.mode !== 'off') {
              logger.info(`[google-lsa-feedback] (${fb.mode}): evaluated ${fb.evaluated}, decided ${fb.decided}, sent ${fb.sent}, skipped ${fb.skipped}, failed ${fb.failed}`);
            }
            if (fb?.failed) throw new Error(`feedback failed (${fb.failed})`);
          });
        }
      }
    } catch (err) {
      logger.error(`Google Local Services lead feedback failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 6:15AM — Meta (Facebook/Instagram) Ads sync (campaigns + insights)
  // Pulls Meta ad spend/performance into the same ad_campaigns /
  // ad_performance_daily tables (platform='facebook'); the PPC dashboard then
  // shows Meta alongside Google. No-ops unless META_ADS_* creds are set.
  // =========================================================================
  cron.schedule('15 6 * * *', async () => {
    try {
      const metaAds = require('./ads/meta-ads');
      if (!metaAds.isConfigured()) return;
      logger.info('Running: Meta Ads daily sync');
      // throwOnError: each step runs under its own runExclusive row
      // (meta-ads-campaigns / meta-ads-performance), so a failure records
      // job_health 'failed'. Both steps run even if the first fails.
      const opts = { throwOnError: true };
      let firstErr = null;
      try { await metaAds.syncCampaigns(opts); } catch (err) { firstErr = err; }
      try { await metaAds.syncDailyPerformance(7, opts); } catch (err) { firstErr = firstErr || err; }
      if (firstErr) throw firstErr;
      logger.info('Meta Ads daily sync complete');
    } catch (err) {
      logger.error(`Meta Ads sync failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 6:20AM — Google Ads call→campaign attribution bridge, THEN the
  // unclaimed→organic fallback, strictly in that order in one job.
  //
  // Step 1 (bridge): matches Google Ads call-reporting rows to CRM call_log
  // entries (≥70 confidence auto-match) and writes the campaign back onto
  // call_log + ad_service_attribution, so phone-call leads stop being
  // invisible to PPC ROI. No external upload (reads Google call reporting,
  // writes only our own DB); no-ops unless the Google Ads API is configured,
  // and idempotent (already-bridged calls are skipped).
  //
  // Step 2 (organic fallback): calls to the bridge-target number are held out
  // of organic attribution at call time so the bridge gets first claim; leads
  // the bridge never claims within BRIDGE_UNCLAIMED_ORGANIC_DAYS (default 7)
  // are declared organic via the normal recordCallPpcAttribution path
  // (idempotent, dedup by lead_id). Opt-out BRIDGE_UNCLAIMED_ORGANIC_DISABLED.
  //
  // Sequenced in ONE cron body under ONE runExclusive lease so the fallback
  // can never run while a bridge scan is mid-claim (separate crons 5 minutes
  // apart left a race: a slow bridge run past the gap would lose a
  // boundary-age paid call to an organic row it can't flip). The lock also
  // means a deploy-overlap instance skips the PAIR atomically — never the
  // fallback without the bridge. Runs before the 6:25 ad-cost allocation so
  // fresh attribution rows get ad_cost the same morning.
  // =========================================================================
  cron.schedule('20 6 * * *', async () => {
    try {
      await runExclusive('google-call-bridge-organic', async () => {
        // The bridge/organic pair gets its OWN catch (codex P2 r13): an
        // exception from applyBridge or the organic candidate query used to
        // jump straight to the cron's outer catch and skip the transfer
        // sweep below — a persistent bridge-specific failure must not
        // starve the retry lane for calls the bridge never scans. The
        // error is CAPTURED, not swallowed (codex P2 r15): rethrown after
        // the sweep so runExclusive's job-health record still counts the
        // failed tick — a swallowed throw cleared last_error/
        // consecutive_failures and made a persistent outage look healthy.
        let bridgePairError = null;
        // The organic pass degrades internally too (source-scan catch →
        // zeroed summary, per-lead catches → summary.failed) so it never
        // throws on its own — same shape as the transfer sweep's P2 (codex
        // P2 r29). Inspect the summary and surface degradation in the
        // job-health record; captured separately so it can never mask a
        // bridge error.
        let organicError = null;
        try {
          const googleAds = require('./ads/google-ads');
          // The fallback below may only run after a COMPLETE, HEALTHY bridge
          // pass — an organic row can never be flipped to paid later, so any
          // doubt about the day's claim means the fallback waits a day.
          let bridgeBlockedReason = null;
          // Leads tied to AMBIGUOUS bridge matches are excluded from the
          // organic fallback (scoped, see below). The day's fresh candidate
          // ids are tracked separately: only THEY may take the broad phone
          // exclusion arm — persisted indefinite holds ride the durable
          // sid/stamp arms alone (codex P1, ambiguity-record r2).
          let organicExclusions = { excludeCallSids: [], excludeCallIds: [] };
          let dayAmbiguousCallIds = [];
          if (googleAds.isConfigured()) {
            logger.info('Running: Google Ads call→campaign bridge');
            const callBridge = require('./ads/google-call-bridge');
            // limit 500 = the existing CRM-side cap in fetchCrmCalls(); keep the
            // Google scan symmetric (was 200) so the cron isn't the narrower side.
            // Both sides are bounded by design — warn if either hits the cap (older
            // calls would go unbridged and need pagination, a wider refactor that's
            // unwarranted today at ~0 Google-Ads-driven calls).
            const bridgeScanDays = 30;
            const r = await callBridge.applyBridge({ days: bridgeScanDays, limit: 500 });
            const capHit = (r.summary?.googleCalls || 0) >= 500 || (r.summary?.crmMainLineCalls || 0) >= 500;
            if (capHit) {
              logger.warn('[google-call-bridge cron] 30-day scan hit the 500-row cap — older calls may be unbridged; add pagination if call volume grows');
            }
            // Any write failure means a claim the bridge ATTEMPTED may not have
            // repointed the lead yet — the sweep must not take it organic today.
            const writeFailed = (r.skipped || []).some((m) => m?.skipReason === 'write_failed' || m?.skipReason === 'lead_retry_failed');
            // Ambiguity is uncertainty, not absence (codex P1 r14) — but
            // SCOPED, not global (pre-push P1 r18): an 'ambiguous' match
            // means the scan found strong but non-unique paid-call
            // evidence and deliberately left the CRM call unclaimed, and
            // sweeping ITS lead organic would irreversibly mislabel a
            // probably-paid lead — while blocking the WHOLE fallback on one
            // persistent ambiguity starved every unrelated organic lead.
            // PERSISTED ambiguity (owner ruling 2026-08-11, GH-r24 P1):
            // applyBridge itself records every scan's candidates AND
            // resolves open records on POSITIVE evidence, on every apply
            // path — manual admin applies included, since their 31–90-day
            // windows reach calls this 30-day cron never re-sees for
            // either purpose (codex P1s, ambiguity-record r2+r3 GH
            // rounds). The cron only feeds the sweep from ALL open
            // records; a failure throws to bridgePairError, which also
            // skips the organic sweep — never sweep with a partial
            // exclusion set.
            dayAmbiguousCallIds = r.ambiguousCandidateCallIds || [];
            if (r.scanFailed) bridgeBlockedReason = 'scan_failed';
            else if (capHit) bridgeBlockedReason = 'row_cap_hit';
            else if (writeFailed) bridgeBlockedReason = 'bridge_write_failed';
            logger.info(`[google-call-bridge cron] ${JSON.stringify({
              configured: r.configured,
              scanFailed: !!r.scanFailed,
              applied: r.appliedCount,
              skipped: r.skippedCount,
              googleCalls: r.summary?.googleCalls,
              crmMainLineCalls: r.summary?.crmMainLineCalls,
              ambiguous: r.summary?.ambiguous || 0,
            })}`);
          } else if (process.env.BRIDGE_UNCLAIMED_ALLOW_UNCONFIGURED !== 'true') {
            // Fail closed on an UNCONFIGURED Google Ads API: a missing/rotated
            // GOOGLE_ADS_* secret is indistinguishable from a genuine
            // organic-only install, and the organic write is irreversible. An
            // install that truly runs no Google Ads API (so no call could ever
            // be claimed) opts in with BRIDGE_UNCLAIMED_ALLOW_UNCONFIGURED=true.
            bridgeBlockedReason = 'google_ads_unconfigured';
          }

          // ALL OPEN persisted ambiguity holds, on EVERY sweep path — the
          // unconfigured-with-opt-in branch runs no scan, but records from
          // before a teardown must still hold their leads. A read failure
          // throws to bridgePairError, which also skips the sweep: never
          // sweep with a partial exclusion set. The phone arm gets the
          // DAY'S ids only (empty on scan-less paths).
          organicExclusions = {
            ...(await require('./ads/google-call-bridge').openAmbiguousCallExclusions()),
            excludePhoneCallIds: dayAmbiguousCallIds,
          };

          // AFTER the bridge has had the day's claim: unclaimed bridge-target
          // leads older than the window become organic. Any doubt about the
          // day's claim — outage, row cap, write failure, unconfigured API
          // without the explicit opt-in — blocks it; those leads simply age
          // one more day.
          if (bridgeBlockedReason) {
            logger.warn(`[bridge-unclaimed] skipped — bridge pass incomplete (${bridgeBlockedReason}); unclaimed leads age another day`);
          } else if (process.env.BRIDGE_UNCLAIMED_ORGANIC_DISABLED !== 'true') {
            const { attributeUnclaimedBridgeLeads } = require('./ads/call-attribution');
            const days = parseInt(process.env.BRIDGE_UNCLAIMED_ORGANIC_DAYS, 10) || 7;
            const s = await attributeUnclaimedBridgeLeads({ olderThanDays: days, ...organicExclusions });
            logger.info(`[bridge-unclaimed] candidates ${s.candidates}, recorded ${s.recorded}, skipped ${s.skipped}, failed ${s.failed || 0}`);
            if (s.scanFailed) organicError = new Error('[bridge-unclaimed] source scan failed');
            else if (s.failed > 0) organicError = new Error(`[bridge-unclaimed] ${s.failed} lead(s) failed`);
          }
        } catch (err) {
          bridgePairError = err;
        }

        // Retry lane for processor repoints blocked by a legacy
        // (NULL-provenance) row (codex P1, PR #3303 r12): dedicated/organic
        // calls have no rescan of their own, so a durable
        // metadata.attribution_transfer_pending marker defers the funnel
        // write until the operator resolves the blocking row; this drain
        // completes it against the live stamped lead. Self-guarded and
        // independent of the day's bridge health — it repairs calls the
        // bridge never scans, so a blocked bridge pass must not starve it.
        let sweepError = null;
        try {
          const { sweepPendingAttributionTransfers } = require('./ads/call-attribution');
          const s = await sweepPendingAttributionTransfers({ limit: 100 });
          // The sweep degrades internally (scan catch → zeroed summary,
          // per-row catches → summary.failed), so a stalled retry lane
          // never throws on its own (codex P2 r16) — inspect the summary
          // and surface degradation in the job-health record.
          if (s.scanFailed) sweepError = new Error('[attribution-transfer-sweep] scan failed');
          else if (s.failed > 0) sweepError = new Error(`[attribution-transfer-sweep] ${s.failed} transfer(s) failed`);
        } catch (err) {
          sweepError = err;
          logger.warn(`[attribution-transfer-sweep] failed: ${err.message}`);
        }

        // Both halves ran — now surface any failure so the outer catch
        // logs it and the lease records a failed tick (bridge error takes
        // precedence; a swallowed throw cleared last_error on outages).
        if (bridgePairError) throw bridgePairError;
        if (organicError) throw organicError;
        if (sweepError) throw sweepError;
      });
    } catch (err) {
      logger.error(`Google Ads call bridge / unclaimed-organic sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 6:25AM — Ad cost allocation. Runs AFTER the Google (6am) + Meta
  // (6:15am) syncs land fresh spend, spreading each paid channel-month's spend
  // across that channel's leads into ad_service_attribution.ad_cost — the
  // denominator the /admin/ads CAC / ROAS / LTV:CAC views read. Recomputes the
  // trailing ~90 days (idempotent); free channels keep ad_cost null.
  // =========================================================================
  cron.schedule('25 6 * * *', async () => {
    try {
      const { allocateAdCosts } = require('./ad-cost-allocation');
      const sinceDate = etDateString(addETDays(new Date(), -90));
      const res = await allocateAdCosts(undefined, { sinceDate });
      logger.info(`Ad cost allocation complete — rows ${res.updatedRows}, channel-months ${res.monthsTouched}`);
    } catch (err) {
      logger.error(`Ad cost allocation failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 6:15AM ET — Ad-attribution completion sweep. Backstop for the
  // completion-time syncCustomerAdAttribution (its only live trigger is
  // job-costing at visit completion): a funnel row created AFTER the
  // customer's visits completed — late attribution insert or backfill — would
  // otherwise never advance to 'completed' and the customer stays invisible
  // to revenue attribution. Runs before the 6:40/6:45 Google/Meta conversion
  // uploads so freshly-advanced revenue ships the same morning. Idempotent
  // and default-ON (it repairs data the dashboards already read); opt-out via
  // AD_ATTRIBUTION_SWEEP_DISABLED=true.
  // =========================================================================
  cron.schedule('15 6 * * *', async () => {
    if (process.env.AD_ATTRIBUTION_SWEEP_DISABLED === 'true') return;
    logger.info('Running: ad-attribution completion sweep');
    try {
      await runExclusive('ad-attribution-sweep', async () => {
        const { sweepPendingAdAttribution } = require('./ad-attribution-sync');
        const r = await sweepPendingAdAttribution();
        logger.info(`[ad-attribution sweep] candidates ${r.candidates}, advanced ${r.advanced}, skipped ${r.skipped}`);
      });
    } catch (err) {
      logger.error(`Ad-attribution sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 6:40AM — Google Ads offline conversion upload (Data Manager API)
  // Automates the EXISTING DataManager.uploadConversions (qualified leads +
  // completed-job revenue) — previously admin-trigger only. Opt-in via
  // GOOGLE_DATA_MANAGER_CRON_ENABLED so it never auto-fires on deploy; even
  // when on, the module still honours GOOGLE_DATA_MANAGER_ALLOW_UPLOADS /
  // _VALIDATE_ONLY (validate-only unless the account is explicitly live) and
  // de-dupes per transaction id, so a 7-day re-scan never double-reports.
  // =========================================================================
  cron.schedule('40 6 * * *', async () => {
    if (process.env.GOOGLE_DATA_MANAGER_CRON_ENABLED !== 'true') return;
    logger.info('Running: Google Ads offline conversion upload (Data Manager)');
    try {
      const DataManager = require('./ads/data-manager');
      // Reconcile prior runs' still-pending requests first, so failures/partials
      // get marked (and become retryable) instead of stuck pending forever.
      const reconciled = await DataManager.reconcilePendingRequests({ limit: 100 });
      if (reconciled.length) {
        logger.info(`[data-manager cron] reconciled ${reconciled.length} pending request(s)`);
      }
      // No cron-lock wrapper here — uploadConversions self-serializes with a
      // per-type advisory lock, so it's safe against overlapping cron ticks AND a
      // concurrent admin-triggered upload (the manual endpoint calls the same fn).
      // Per-type window: a lead can be marked qualified (is_qualified) well after
      // first contact WITHOUT setting converted_at, and qualified-lead candidates
      // are dated by COALESCE(converted_at, first_contact_at, created_at). Scan the
      // full ~90-day Google import window so a lead first contacted up to 90 days
      // ago but qualified only now is still uploaded (anything older is outside
      // Google's window anyway). Per-transaction dedupe makes the overlap a no-op.
      const PERIOD_DAYS = { qualified_lead: 90, completed_job_revenue: 30 };
      for (const conversionType of ['qualified_lead', 'completed_job_revenue']) {
        const r = await DataManager.uploadConversions({
          conversionType, periodDays: PERIOD_DAYS[conversionType], limit: 500, validateOnly: false,
        });
        logger.info(`[data-manager cron] ${conversionType}: ${JSON.stringify({
          skipped: r.skipped || false, configured: r.configured, validateOnly: r.validateOnly,
          candidates: r.candidates, sent: r.sent, accepted: r.accepted, pending: r.pending,
          requestId: r.requestId || null, error: r.error || null,
        })}`);
      }
    } catch (err) {
      logger.error(`Data Manager offline conversion upload failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 6:45AM — Meta Conversions API upload (Lead + Purchase)
  // Opt-in via META_CAPI_CRON_ENABLED. uploadConversions self-serializes (per
  // type) and honours META_CAPI_ALLOW_UPLOADS / _TEST_EVENT_CODE, so it sends
  // real events only when explicitly allowed; otherwise it dry-runs to Test
  // Events (or no-ops). De-duped per event_id.
  // =========================================================================
  cron.schedule('45 6 * * *', async () => {
    if (process.env.META_CAPI_CRON_ENABLED !== 'true') return;
    logger.info('Running: Meta Conversions API upload');
    try {
      const MetaCapi = require('./ads/meta-data-manager');
      for (const conversionType of ['qualified_lead', 'completed_job_revenue']) {
        const r = await MetaCapi.uploadConversions({
          conversionType, periodDays: 7, limit: 500, validateOnly: false,
        });
        logger.info(`[meta-capi cron] ${conversionType}: ${JSON.stringify({
          configured: r.configured, skipped: r.skipped || false, testMode: r.testMode,
          sent: r.sent, validated: r.validated, eventsReceived: r.eventsReceived,
          candidates: r.candidates, error: r.error || null,
        })}`);
      }
    } catch (err) {
      logger.error(`Meta Conversions API upload failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 7:10AM ET — Meta Custom Audiences sync (suppression + retargeting).
  // Opt-in via META_AUDIENCES_CRON_ENABLED; no-ops unless configured + uploads
  // allowed. Reuses the conversion path's PII hashing; ships dark.
  // =========================================================================
  cron.schedule('10 7 * * *', async () => {
    if (process.env.META_AUDIENCES_CRON_ENABLED !== 'true') return;
    logger.info('Running: Meta Custom Audiences sync');
    try {
      const MetaAudiences = require('./ads/meta-audiences');
      const r = await MetaAudiences.syncAll({ validateOnly: false });
      // syncAll catches per-audience errors and returns them in the result, so surface
      // any at error level — otherwise an expired token / rejected upload fails silently.
      for (const [audience, res] of Object.entries(r)) {
        if (res && res.error) logger.error(`[meta-audiences cron] ${audience} failed: ${res.error}`);
      }
      logger.info(`[meta-audiences cron] ${JSON.stringify(r)}`);
    } catch (err) {
      logger.error(`Meta Custom Audiences sync failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 7:20AM ET — Google Customer Match sync (suppression + retargeting).
  // Opt-in via GOOGLE_CUSTOMER_MATCH_CRON_ENABLED; no-ops unless configured +
  // uploads allowed. Reuses the Data Manager service account + audience defs.
  // =========================================================================
  cron.schedule('20 7 * * *', async () => {
    if (process.env.GOOGLE_CUSTOMER_MATCH_CRON_ENABLED !== 'true') return;
    logger.info('Running: Google Customer Match sync');
    try {
      const GoogleCustomerMatch = require('./ads/google-customer-match');
      const r = await GoogleCustomerMatch.syncAll({ validateOnly: false });
      for (const [audience, res] of Object.entries(r)) {
        if (res && res.error) logger.error(`[google-customer-match cron] ${audience} failed: ${res.error}`);
      }
      logger.info(`[google-customer-match cron] ${JSON.stringify(r)}`);
    } catch (err) {
      logger.error(`Google Customer Match sync failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 6AM — Sync Google Search Console data (hub + all spoke domains)
  //
  // syncAllDomains walks NETWORK_DOMAINS in order (hub first) and catches
  // per-domain errors, so one bad spoke property never blocks the rest.
  // A hub failure is critical (wavespestcontrol.com is the primary site) and
  // triggers the seo_sync_failed notification; spoke failures are logged.
  // =========================================================================
  cron.schedule('0 6 * * *', async () => {
    logger.info('Running: GSC data sync (all domains)');
    try {
      const SearchConsole = require('./seo/search-console-v2');
      const results = await SearchConsole.syncAllDomains(3);
      const failed = results.filter(r => !r.synced);
      logger.info(`GSC sync: ${results.length - failed.length}/${results.length} domains synced`);
      const hubFailure = failed.find(r => r.domain === 'wavespestcontrol.com');
      if (failed.length) {
        logger.error(`GSC sync failures: ${failed.map(r => `${r.domain} (${r.error || 'unknown'})`).join('; ')}`);
      }
      if (hubFailure) {
        const { triggerNotification } = require('./notification-triggers');
        await triggerNotification('seo_sync_failed', { source: 'GSC', reason: `hub sync failed: ${hubFailure.error || 'unknown'}` });
      }
    } catch (err) {
      logger.error(`GSC sync failed: ${err.message}`);
      try {
        const { triggerNotification } = require('./notification-triggers');
        await triggerNotification('seo_sync_failed', { source: 'GSC', reason: err.message });
      } catch { /* notify best-effort */ }
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 2 HOURS at :53 ET — Tell Google about hub changes (owner 2026-11-23,
  // "build"; services/seo/google-index-ping.js). Resubmits the hub sitemap when
  // the live sitemap changed, and pings the Indexing API for /careers/ job pages
  // only (JobPosting JSON-LD; Google allows nothing else). Free write to our own
  // Search Console: no gate, no customer message. Idempotent: state moves only
  // after Google accepts a call, so a dropped tick or a deploy kill is caught up
  // by the next run. Minute 53 at even hours has no other job.
  // =========================================================================
  const runGoogleIndexPingTick = async () => {
    const tickStartedAt = Date.now();
    try {
      const lockRes = await runExclusive('google-index-ping', async () => {
        const out = await require('./seo/google-index-ping').runGoogleIndexPing();
        // Throw so job_health records the failed run; the catch below still logs and never crashes.
        if (out?.errors > 0) throw new Error(`google index ping finished with ${out.errors} error(s)`);
      });
      if (lockRes?.skipped && lockRes.reason !== 'lease_held') {
        await recordMissedTick('google-index-ping', tickStartedAt, `tick skipped: ${lockRes.reason || 'no_connection'}`).catch(() => {});
        throw new Error(`tick skipped: ${lockRes.reason || 'no_connection'}`);
      }
    } catch (err) {
      logger.error(`[google-index-ping] tick failed: ${err.message}`);
    }
  };
  cron.schedule('53 */2 * * *', runGoogleIndexPingTick, { timezone: 'America/New_York' });
  registerDeployKillRetry('google-index-ping', runGoogleIndexPingTick);

  // =========================================================================
  // DAILY 6AM ET — Converted-estimate archive sweep, THEN estimate expiration
  // (Estimates v2 spec §5). One job, hard-ordered: the sweep must stamp
  // archived_at on converted customers' open estimates BEFORE expiration
  // scans, or an overnight age-out flips them to expired first and the sweep
  // (sent/viewed-only) can never reclaim them. If the sweep fails, expiration
  // is skipped this run — a one-day expiration delay is harmless (7-day
  // threshold), misclassifying a converted customer's estimate is permanent.
  // See estimate-conversion-guard.js for why the sweep never auto-flips
  // status to accepted.
  // =========================================================================
  cron.schedule('0 6 * * *', runMorningEstimateSweeps, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 6:35AM ET — Lead staleness sweep
  // Flips `new` leads to unresponsive after LEAD_STALENESS_DAYS (default 21)
  // with no activity, no future follow-up, and no booked service, so funnel
  // metrics stop counting dead leads as open pipeline. Env 0/empty disables.
  // =========================================================================
  cron.schedule('35 6 * * *', async () => {
    logger.info('Running: Lead staleness sweep');
    try {
      const { runLeadStalenessSweep } = require('./lead-staleness');
      await runLeadStalenessSweep();
    } catch (err) {
      logger.error(`Lead staleness sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 6:10AM ET — Document request lifecycle
  // Marks expired e-sign document requests and sends due reminders for
  // requests that were already delivered through email/SMS.
  // =========================================================================
  cron.schedule('10 6 * * *', async () => {
    logger.info('Running: document request lifecycle');
    // ORDER IS LOAD-BEARING: expiration FIRST (the termite sweeps key off
    // 'expired' stamps), then the termite superseded reconciliation (which
    // cancels stale-version and misissued requests), and REMINDERS LAST —
    // a reminder processed before the superseded pass would email/text the
    // customer a signing nudge for the very request that pass is about to
    // cancel, pointing them at obsolete or residential-only wording.
    const { expireDocumentRequests, processDueDocumentReminders } = require('./document-contract-delivery');
    let expiredCount = 0;
    try {
      const expired = await expireDocumentRequests();
      expiredCount = expired?.expired || 0;
    } catch (err) {
      logger.error(`Document request expiration failed: ${err.message}`);
    }
    // Termite program agreement reconciliation: re-prep any recently accepted
    // termite estimate whose agreement draft failed transiently at accept
    // time (idempotent per-property dedupe; no repeat bells for unresolved
    // figures). Acceptance already committed — prep must be retryable.
    try {
      // Advisory-locked: overlapping instances (deploy overlap, multiple
      // dynos) would double-run the unlocked read-before-act sweeps and
      // duplicate bells/drafts.
      const { runExclusive } = require('../utils/cron-lock');
      await runExclusive('termite-agreement-reconcile', async () => {
        // Reconciliation failures must not take the unrelated document
        // reminders down with them — the ORDERING is required (reminders
        // after reconciliation), the coupling isn't. A reminder skipped by
        // a transient reconcile error could hit its schedule's end and
        // become permanently unsendable.
        try {
          const { reconcileSupersededProgramAgreements, reconcileTermiteProgramAgreements } = require('./termite-program-agreement');
          // Version-upgrade retirements first (any estimate age, bells on for
          // parked re-preps), then the standard recent-accepts sweep.
          const superseded = await reconcileSupersededProgramAgreements();
          if (superseded.checked) {
            logger.info(`Termite agreement superseded-reprep: ${superseded.checked} checked, ${superseded.created} created, ${superseded.failed} failed`);
          }
          const recon = await reconcileTermiteProgramAgreements();
          if (recon.created || recon.failed) {
            logger.info(`Termite agreement reconciliation: ${recon.checked} checked, ${recon.created} created, ${recon.failed} failed`);
          }
        } catch (err) {
          logger.error(`Termite agreement reconciliation failed: ${err.message}`);
        }
        // Termite ANNUAL PLAN activation reconciliation (slice 3a, codex
        // P1-B): the sign-before-pay activation runs once, right after
        // signature — signing burns the share token, so a failed
        // activation (bell + estimate left 'awaiting_signature') has no
        // "sign again" retry path without this sweep. Same slot, right
        // after the (unrelated) termite program agreement reconciliation
        // above. Deliberately NOT gated on GATE_TERMITE_ANNUAL_PLAN: the
        // gate controls whether NEW annual accepts defer, but a customer
        // who already signed must still be activated and billed if the
        // gate is later turned off (pre-push P1). Cheap when nothing is
        // awaiting: both scans are indexed lookups on stamped rows.
        try {
          const { reconcileTermiteAnnualActivations } = require('./termite-annual-activation');
          const annualRecon = await reconcileTermiteAnnualActivations();
          if (annualRecon.activated || annualRecon.failed || annualRecon.delivered || annualRecon.deliveryFailed || annualRecon.charged || annualRecon.collectionHeld
            || annualRecon.anchored || annualRecon.anchorFailed || annualRecon.handedOff || annualRecon.handoffFailed) {
            logger.info(`Termite annual plan activation reconciliation: ${annualRecon.scanned} scanned, ${annualRecon.activated} activated, ${annualRecon.failed} failed, ${annualRecon.delivered || 0} delivered, ${annualRecon.deliveryFailed || 0} delivery failed, ${annualRecon.charged || 0} charged, ${annualRecon.collectionHeld || 0} held, ${annualRecon.anchored || 0} anchored to installation, ${annualRecon.anchorFailed || 0} anchor failed, ${annualRecon.handedOff || 0} install handoffs, ${annualRecon.handoffFailed || 0} handoff failed`);
          }
        } catch (err) {
          logger.error(`Termite annual plan activation reconciliation failed: ${err.message}`);
        }
        // Reminders run INSIDE the same exclusive section, strictly after
        // reconciliation: on a skipped tick (another dyno holds the lock)
        // a non-holder must not nudge customers to sign requests the
        // holder is mid-cancelling. Reminder sends are sweep-style, so a
        // skipped tick's reminders go out with the holder's run or the
        // next tick.
        try {
          const reminders = await processDueDocumentReminders();
          logger.info(`Document workflow done: ${expiredCount} expired, ${reminders?.sent || 0} reminder(s) sent, ${reminders?.failed || 0} failed`);
        } catch (err) {
          logger.error(`Document request reminders failed: ${err.message}`);
        }
        // Mark accepted consumer notice catch-up (GATE_MANUAL_ACCEPT_CONSUMER_NOTICE_RECONCILE): re-sends an FDACS-13692
        // a restart lost after the accept. After the reminders: a reminder that already reached the customer since the
        // accept counts as delivered, so the same notice never goes out twice in one run.
        try {
          await require('./estimate-consumer-notice').reconcileManualAcceptConsumerNotices();
        } catch (err) {
          logger.error(`Mark accepted consumer notice catch-up failed: ${err.message}`);
        }
      });
    } catch (err) {
      logger.error(`Document lifecycle exclusive section failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 6AM ET — Credential expiry check (credentials v1 §7)
  // Scans business_credentials for anything expiring within 60 days; fires a
  // `credential_expiring_soon` notification per credential (deduped 7d). The Bid kit
  // expiry check rides the same slot.
  // =========================================================================
  cron.schedule('5 6 * * *', async () => {
    logger.info('Running: Credential expiry check');
    try {
      const { runCredentialExpiryCheck } = require('./credential-expiry-checker');
      await runCredentialExpiryCheck();
    } catch (err) {
      logger.error(`Credential expiry check failed: ${err.message}`);
    }
    // Bid kit: one admin bell per kit paper that expired or expires within 30 days, once a week each.
    // Admin bell only. runExclusive: the sweep reads open bells, then rings at most
    // three; a deploy overlap must not run two sweeps that each ring three.
    try {
      await runExclusive('bid-kit-expiry', async () => {
        await require('./bid-kit-expiry').runBidKitExpiryCheck();
      });
    } catch (err) {
      logger.error(`Bid kit expiry check failed: ${err.message}`);
    }
    // Bid kit Product List: rebuilds the kit's product list PDF from the last 12 months of
    // applied products. A SiteOne-only change signs itself off; anything else leaves it unsigned with one admin bell.
    // runExclusive: a deploy overlap must not build and store two files.
    try {
      await runExclusive('bid-kit-product-list', async () => {
        const result = await require('./bid-kit-product-list').runBidKitProductListSync();
        // The job logs and returns { failed } instead of throwing; cron-lock records a failed run only when the body throws,
        // so a swallowed failure is rethrown here to reach job health.
        if (result && result.failed) throw new Error('the run failed (see the [bid-kit] warning above)');
      });
    } catch (err) {
      logger.error(`Bid kit product list sync failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 6:15AM ET — Sunbiz annual-report reminder + late-fee sweep.
  // Florida LLC annual reports open Jan 1 and are due May 1; filing late adds
  // a non-waivable $400 statutory fee. January ticks ring the admin bell once
  // per year (notifications-metadata dedupe; daily rather than Jan-1-only so
  // a New Year's deploy gap can't swallow the reminder) and self-heal the
  // Tax → Filing Calendar row. Ticks after May 1 bump the still-unfiled
  // row's amount_due by the $400 fee so /admin/tax shows the real payable.
  // runExclusive: read-then-act against notifications — a deploy overlap
  // must not double-ring.
  // =========================================================================
  cron.schedule('15 6 * * *', async () => {
    logger.info('Running: Sunbiz annual-report reminder');
    try {
      await runExclusive('sunbiz-annual-report-reminder', async () => {
        const { runSunbizAnnualReportReminder } = require('./sunbiz-annual-report-reminder');
        await runSunbizAnnualReportReminder();
      });
    } catch (err) {
      logger.error(`Sunbiz annual-report reminder failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 6:30AM — Sync Google Business Profile performance metrics
  // =========================================================================
  cron.schedule('30 6 * * *', async () => {
    logger.info('Running: GBP performance sync');
    try {
      const GoogleBusiness = require('./google-business');
      await GoogleBusiness.syncPerformanceDaily(3);
    } catch (err) {
      logger.error(`GBP performance sync failed: ${err.message}`);
      try {
        const { triggerNotification } = require('./notification-triggers');
        await triggerNotification('seo_sync_failed', { source: 'GBP', reason: err.message });
      } catch { /* notify best-effort */ }
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // HOURLY (:56 — own minute, off the :00 pile-up) — Sync Google review content from Places API
  // GBP performance sync (above) handles impressions / views, NOT review
  // text. Without this hourly sync, the google_reviews table only ever
  // contained the aggregate `_stats` rows seeded by syncAllReviews on
  // first run, so the Reviews tab kept saying "0 reviews" while the GBP
  // total counter climbed each time someone left feedback. The route
  // handler at POST /api/admin/reviews/sync still exists for manual
  // re-pulls — this just makes "Sync Reviews" no longer the only way
  // for reviews to appear in the portal.
  // =========================================================================
  cron.schedule('56 * * * *', async () => {
    logger.info('Running: Google review content sync');
    try {
      const GoogleBusiness = require('./google-business');
      const result = await GoogleBusiness.syncAllReviews();
      logger.info(`Review sync done: ${result.synced || 0} synced, ${result.new || 0} new`);
    } catch (err) {
      logger.error(`Review sync failed: ${err.message}`);
    }
    // The review matcher scores the freshly synced reviews (services/review-name-match.js).
    // Its own try: a failed sync still re-scores what is already stored, and a failed pass never
    // touches the sync.
    try {
      const { runReviewNameMatch } = require('./review-name-match');
      await runReviewNameMatch();
    } catch (err) {
      logger.error(`Review name match failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // WEEKLY MONDAY 8AM — AI Campaign Advisor (includes paid + organic; moved
  // from daily to weekly 2026-11-27 while one $5/day campaign runs)
  // =========================================================================
  cron.schedule('0 8 * * 1', async () => {
    logger.info('Running: AI campaign advisor');
    try {
      await runExclusive('ads-daily-advisor', async () => {
        const CampaignAdvisor = require('./ads/campaign-advisor');
        // The office Mac's Max-plan runner writes today's report at 7:30 AM (owner 2026-10-29).
        if (await CampaignAdvisor.hasModelReportToday()) {
          logger.info('AI campaign advisor: today already has a model-written report, skipping');
          return;
        }
        await CampaignAdvisor.generateDailyAdvice();
      });
    } catch (err) {
      logger.error(`AI campaign advisor failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // DAILY 8:05AM — drain pending negative-keyword bells (up to 3/day, $0 DB-only)
  // so overflow suggestions queued by Monday's weekly advisor don't wait 7 days.
  cron.schedule('5 8 * * *', async () => {
    try {
      await runExclusive('ads-negative-bells', async () => {
        const { ringNegativeBells } = require('./ads/negative-keyword-actions');
        await ringNegativeBells();
      });
    } catch (err) {
      logger.error(`Ads negative-keyword bells failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // WEEKLY MONDAY 7AM — SEO Advisor (deep GSC + GBP analysis)
  // =========================================================================
  cron.schedule('0 7 * * 1', async () => {
    logger.info('Running: Weekly SEO Advisor');
    try {
      // runExclusive: a deploy overlap must not run the paid analysis twice.
      await runExclusive('seo-advisor-weekly', async () => {
        const SEOAdvisor = require('./seo/seo-advisor');
        await SEOAdvisor.generateWeeklyReport();
      });
    } catch (err) {
      logger.error(`SEO Advisor failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 7AM — Token / Credential Health Check + SMS alert on failures
  // =========================================================================
  cron.schedule('0 7 * * *', async () => {
    logger.info('Running: token credential health check');
    try {
      // The checks and the owner's alert row (was an internal text to the owner's phone, silenced since
      // 2026-09: services/owner-alerts.js) are in token-health.js runDailyCheck.
      const { failures, total } = await require('./token-health').runDailyCheck();
      logger.info(`Token health check done: ${failures} failure(s) out of ${total}`);
    } catch (err) {
      logger.error(`Token health check failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // Daily 3:30 AM Knowledge Base auto-sync mirror cron retired 2026-11-29
  // (owner unification: zero live-data mirrors; search reads live inventory,
  // protocols, pricing, COGS, and company facts via direct connectors).

  // =========================================================================
  // EVERY 15 MIN — GATE_LAWN_V13 knowledge reconcile: when the gate changes, the
  // direct protocol knowledge-index corpus follows within one tick instead of
  // waiting for the 2:40 AM sync. One indexed read when nothing changed.
  // =========================================================================
  cron.schedule('*/15 * * * *', async () => {
    try {
      // Under the nightly's 'knowledge-index-sync' lock (see runLawnKnowledgeReconcile).
      await require('./knowledge-base').runLawnKnowledgeReconcile();
    } catch (err) {
      logger.error(`[kb-sync] lawn knowledge reconcile failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // Weekly Friday 7 AM paid Railway AI knowledge audit cron retired 2026-11-29
  // (owner "ok go"): replaced by $0/mo Monday Mac stale-facts-weekly Check H.

  // =========================================================================
  // EVERY 5 MIN — Process any pending call recordings
  // =========================================================================
  cron.schedule('*/5 * * * *', async () => {
    try {
      const processor = require('./call-recording-processor');
      if (processor.recoverMissingRecentRecordings) await processor.recoverMissingRecentRecordings();
      // A card quarantine whose live-text purge failed is purged again (never throws).
      await require('./live-call-transcription').purgeQuarantinedLiveText();
      if (processor.processAllPending) await processor.processAllPending();
    } catch (e) { logger.error(`Recording batch process failed: ${e.message}`); }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // NIGHTLY 3:40 AM ET — Call-pipeline self-audit (zero-triage drift loop).
  // Samples ~25 recent calls, DEEP-tier re-read, drift metrics to
  // call_audit_findings; admin alert ONLY on threshold breach. Gated
  // GATE_CALL_SELF_AUDIT (checked inside the service). Silence = healthy.
  // =========================================================================
  cron.schedule('40 3 * * *', async () => {
    // The body throws on failure so job_health records it; the catch is outside runExclusive.
    try {
      await runExclusive('call-self-audit', async () => {
        const { runSelfAudit } = require('./call-self-audit');
        const result = await runSelfAudit();
        if (!result.skipped) logger.info(`[self-audit] nightly run: ${JSON.stringify({ audited: result.audited, breaches: result.breaches })}`);
      });
    } catch (e) { logger.error(`Call self-audit failed: ${e.message}`); }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 7:40 AM ET — Estimated AI spend check (dark, GATE_LLM_COST_TRACKING,
  // checked inside the service). Refreshes the OpenRouter list prices when
  // the stored ones are a week old, then raises ONE admin item when a lane's
  // estimated spend yesterday jumped well above its own recent average, and
  // closes it once spend is back to normal. Throws on failure so job_health
  // records it.
  // =========================================================================
  cron.schedule('40 7 * * *', async () => {
    try {
      await runExclusive('llm-cost-check', async () => {
        const { runLlmCostCheck } = require('./llm-cost');
        const result = await runLlmCostCheck();
        if (result.raised) logger.info(`[llm-cost] spend spike item raised: ${result.spikes} lane(s)`);
        if (result.reason === 'alert_not_persisted') throw new Error('spend spike item was not persisted');
      });
    } catch (e) { logger.error(`[llm-cost] daily spend check failed: ${e.message}`); }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // HOURLY (:15 ET) — Intraday runaway-loop AI spend check (same
  // GATE_LLM_COST_TRACKING + GATE_LLM_CALL_LEDGER gates). Alerts within an hour
  // when a lane spikes in calls and dollars today vs its 7-day average.
  // =========================================================================
  cron.schedule('15 * * * *', async () => {
    try {
      await runExclusive('llm-cost-intraday-check', async () => {
        const { runIntradayLlmCostCheck } = require('./llm-cost');
        const result = await runIntradayLlmCostCheck();
        if (result.raised) logger.info(`[llm-cost] intraday runaway alert raised: ${result.spikes} lane(s)`);
        if (result.reason === 'alert_not_persisted') throw new Error('intraday spend spike item was not persisted');
      });
    } catch (e) { logger.error(`[llm-cost] intraday spend check failed: ${e.message}`); }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 8:05 AM ET — Typed-decisions review list (shadow lane, dark).
  // Raises ONE FYI row in Claude's queue, never the owner's bell (owner
  // 2026-11-02), listing the AI-test cases still ungraded (up to 8 where
  // the answers differ + 2 random checks). Gated GATE_TYPED_DECISIONS
  // (checked inside the service); nothing acts on a test AI's answer.
  // =========================================================================
  cron.schedule('5 8 * * *', async () => {
    // The body throws on failure so job_health records it; the catch is outside runExclusive.
    try {
      await runExclusive('typed-decisions-daily-review', async () => {
        const { runDailyReviewItem } = require('./typed-decisions/daily-review-item');
        const result = await runDailyReviewItem();
        if (result.raised) logger.info(`[typed-decisions] daily review item raised: ${result.disagreements} disagreements, ${result.spotChecks} spot checks`);
      });
    } catch (e) { logger.error(`Typed-decisions daily review failed: ${e.message}`); }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 15 MIN — Send scheduled review request SMS
  // Picks up review requests whose scheduled_for has passed.
  // =========================================================================
  cron.schedule('*/15 * * * *', async () => {
    try {
      await runExclusive('review-requests-scheduled', async () => {
        const ReviewService = require('./review-request');
        const result = await ReviewService.processScheduled();
        if (result.sent > 0) logger.info(`Review requests processed: ${result.sent} sent`);
      });
    } catch (err) {
      logger.error(`Review request processing failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 10:03AM — Review follow-up reminders (Day 3 after initial request)
  // Lands the followup on the 3rd ET-calendar-day after the original review
  // SMS was sent. Eligibility logic is in processFollowups().
  // =========================================================================
  cron.schedule('3 10 * * *', async () => {
    logger.info('Running: review follow-up reminders');
    try {
      await runExclusive('review-followups', async () => {
        const ReviewService = require('./review-request');
        const result = await ReviewService.processFollowups();
        logger.info(`Review follow-ups done: ${result.sent} sent`);
      });
    } catch (err) {
      logger.error(`Review follow-up failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 5 MIN (:04 ... :59 — own minutes) — Multi-touch review cadence driver (Day 0/3/4 SMS+email).
  // The cron fires on the minutes reviewCadenceTickMinutes() names (also
  // handling a callback pushed past its minute), matching the Reviews page
  // ticks and the completion panel preview.
  // Advances operator-started review_sequences whose next_run_at has passed,
  // auto-stopping on review/opt-out. Dark behind GATE_REVIEW_SEQUENCES so a
  // preview/dev env with live creds can't text/email real customers.
  // Suppression and per-customer prefs still apply at the send site.
  // =========================================================================
  // An explicit list: node-cron 3 reads `4-59/5` as minutes divisible by 5.
  cron.schedule('4,9,14,19,24,29,34,39,44,49,54,59 * * * *', async () => {
    if (!isEnabled('reviewSequences')) return;
    const minute = new Date().getUTCMinutes();
    const ticks = require('./review-request').__private.reviewCadenceTickMinutes();
    if (!ticks.includes(minute) && !ticks.includes((minute + 59) % 60)) return;
    try {
      await runExclusive('review-sequences', async () => {
        const ReviewService = require('./review-request');
        const result = await ReviewService.processReviewSequences();
        if (result.sent > 0 || result.completed > 0) {
          logger.info(`Review sequences: ${result.sent} sent, ${result.completed} completed, ${result.stopped} stopped`);
        }
      });
    } catch (err) {
      logger.error(`Review sequence processing failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 5 MIN — Automatic Google review replies. Rows the GBP sync queued
  // (jittered due time) are claimed atomically and drafted; 4-5★ post to
  // Google in `auto` mode, everything else parks for a human. Mode gate
  // GATE_REVIEW_AUTO_REPLY (off|shadow|auto) is read inside the runner so
  // an unset gate is a no-op tick.
  // =========================================================================
  cron.schedule('*/5 * * * *', async () => {
    if (!isEnabled('reviewAutoReply')) {
      // Gate off: only the mode-independent sweeps run — the failed-bell
      // retry (codex r54) and the legacy under-4★ park release (codex #3587
      // r3); no row is claimed, drafted or posted.
      try {
        await runExclusive('review-auto-reply', async () => {
          const { runModeIndependentSweeps } = require('./review-reply/runner');
          const { bellsRetried, lowRatingReleased } = await runModeIndependentSweeps();
          if (bellsRetried > 0) logger.info(`Review auto-reply (off): re-rang ${bellsRetried} failed bell(s)`);
          if (lowRatingReleased > 0) logger.info(`Review auto-reply (off): released ${lowRatingReleased} legacy under-4★ park(s)`);
        });
      } catch (err) { logger.warn(`Review auto-reply sweeps (gate off) failed: ${err.message}`); }
      return;
    }
    try {
      await runExclusive('review-auto-reply', async () => {
        const { processDueAutoReplies } = require('./review-reply/runner');
        const stats = await processDueAutoReplies();
        if (stats.bellsRetried > 0) logger.info(`Review auto-reply: re-rang ${stats.bellsRetried} failed bell(s)`);
        if (stats.claimed > 0) {
          logger.info(`Review auto-reply (${stats.mode}): ${stats.claimed} claimed, ${stats.posted} posted, ${stats.drafted} drafted, ${stats.parked} parked, ${stats.skipped} skipped, ${stats.retry} retry, ${stats.errors} errors`);
        }
      });
    } catch (err) {
      logger.error(`Review auto-reply processing failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // Daily 6:10 AM Agronomic Wiki AI refresh, wiki->KB sync, and yellow digest
  // chain retired 2026-11-29 (owner unification: useful lawn notes archived in
  // knowledge_base; GATE_LAWN_WIKI_PAUSE and GATE_WIKI_YELLOW_DIGEST removed).
  // Hourly :40 treatment-outcome weather enrichment below remains active.

  // =========================================================================
  // HOURLY :40 — Treatment-outcome weather enrichment retry sweep. The
  // confirm-time enrichment (linkTreatmentOutcome → backfillOutcomeWeather)
  // is fire-and-forget and each service record links exactly once, so a
  // transient FAWN/update failure on the first attempt would otherwise leave
  // the outcome's weather columns null forever. The sweep re-runs the
  // backfill for same-day all-null rows; its same-day/≤6h freshness gates
  // fail closed, so late rows age out rather than getting wrong-day
  // conditions stamped. Hourly because the window is the treatment day
  // itself — a daily fire would miss most of it.
  // =========================================================================
  cron.schedule('40 * * * *', async () => {
    try {
      const wiki = require('./agronomic-wiki');
      // runExclusive: overlapping deploy instances must not double-fetch
      // FAWN; a sweep that itself errored must reach job_health, not log a
      // healthy run — rethrow inside the lock (same idiom as the wiki legs).
      const result = await runExclusive('wiki-weather-backfill-sweep', async () => {
        const r = await wiki.sweepMissingOutcomeWeather();
        if (r?.error) {
          throw Object.assign(new Error(`weather backfill sweep failed: ${r.error}`), { result: r });
        }
        return r;
      });
      if (result?.reason === 'lease_held' || result?.reason === 'no_connection') return;
      if (result?.enriched > 0) {
        logger.info(`Treatment-outcome weather sweep: ${result.enriched}/${result.checked} enriched`);
      }
    } catch (err) {
      logger.error(`Treatment-outcome weather sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // Health scoring runs inside the 3AM Customer Intelligence Pipeline (above)
  // as its sole nightly invocation — the former standalone 2:15AM job was
  // removed so signals are detected before the score is computed.

  // =========================================================================
  // WEEKLY SUNDAY 4AM — Cleanup health history older than 365 days
  // =========================================================================
  cron.schedule('0 4 * * 0', async () => {
    logger.info('Running: health history cleanup');
    try {
      const cutoff = etDateString(addETDays(new Date(), -365));
      const deleted = await db('customer_health_history').where('scored_at', '<', cutoff).del();
      logger.info(`Health history cleanup: ${deleted} old records deleted`);
    } catch (err) {
      logger.error(`Health history cleanup failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // TIME TRACKING CRONS (daily summaries, weekly summaries, auto clock-out)
  // =========================================================================
  try {
    const { initTimeTrackingCrons } = require('./time-tracking-crons');
    initTimeTrackingCrons();
    logger.info('Time tracking crons initialized');
  } catch (err) {
    logger.error(`Time tracking crons failed to init: ${err.message}`);
  }

  // =========================================================================
  // EQUIPMENT MAINTENANCE CRONS (nightly checks, warranty alerts)
  // =========================================================================
  try {
    const { initEquipmentCrons } = require('./equipment-crons');
    initEquipmentCrons();
    logger.info('Equipment maintenance crons initialized');
  } catch (err) {
    logger.error(`Equipment crons failed to init: ${err.message}`);
  }

  // =========================================================================
  // STRIPE BILLING — Monthly autopay + payment retries
  //
  // Runs DAILY at 8 AM ET. processMonthlyBilling() walks every active
  // autopay customer and skips those whose billing_day !== today, so the
  // per-customer `billing_day` (1–28) the AutopayCard exposes actually
  // fires on the day the customer picked. Previously this cron ran only
  // on the 1st, which meant any customer with billing_day !== 1 was
  // never charged at all — silent revenue loss. The idempotency guard
  // (existingCharge query in billing-cron.js) keeps the daily cadence
  // safe against re-running on the same calendar day.
  // =========================================================================
  cron.schedule('0 8 * * *', async () => {
    logger.info('Running: monthly billing (Stripe)');
    try {
      // Belt over the idempotency keys: serializes the whole sweep so
      // overlapping deploy instances don't even race the per-customer
      // existingCharge check.
      await runExclusive('billing-monthly', async () => {
        // Today's run, unchanged, then the catch-up bookmark (billing-monthly-catchup.js).
        const result = await require('./billing-monthly-catchup').runMonthlyBillingTick();
        logger.info(`Monthly billing done: ${result.charged} charged, ${result.processing} processing, ${result.failed} failed, ${result.skipped} skipped`);
      });
    } catch (err) {
      logger.error(`Monthly billing failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // DAILY 10:29 + 14:29 ET — catch-up for the 8:00 run above (GATE_BILLING_MONTHLY_CATCHUP,
  // owner 2026-11-06 O1). A lost or killed 8:00 run left that day's billing_day cohort
  // uncharged until next month. These ticks bill each ET date of this month after the
  // bookmark of the last finished run, under the SAME 'billing-monthly' lock, so they never
  // overlap the 8:00 run. Customers already charged, or already tried on or after the date
  // being made up, are skipped (no second charge, no second decline notice). Gate off: no
  // read, no lock, no charge. Quiet minute: besides the every-minute jobs, only the gated
  // review-sequence tick (4,9,…,59) also fires at :29 in these hours.
  cron.schedule('29 10,14 * * *', async () => {
    try {
      const catchUp = require('./billing-monthly-catchup');
      if (!(await catchUp.catchUpNeeded())) return;
      logger.warn('[billing-monthly-catchup] a billing date this month has not finished — billing it now');
      await runExclusive('billing-monthly', async () => {
        const result = await catchUp.runMonthlyBillingCatchUp();
        logger.info(`[billing-monthly-catchup] run: ${JSON.stringify(result)}`);
      });
    } catch (err) {
      logger.error(`Monthly billing catch-up failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  cron.schedule('7 10 * * *', async () => {
    try {
      await runExclusive('billing-retries', async () => {
        const BillingCron = require('./billing-cron');
        const result = await BillingCron.processPaymentRetries();
        if (result.retried > 0) logger.info(`Payment retries: ${result.retried} retried, ${result.succeeded} succeeded, ${result.processing} processing`);
      });
    } catch (err) {
      logger.error(`Payment retry failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY AT 10:25 AM ET — Smart retry for soft-declined invoice saved-card
  // failures + single free email pay-link fallback (owner 2026-11-28 "ok go",
  // Wave 2B). Dark by default behind GATE_FAILED_CARD_SMART_RETRY; off = zero
  // DB queries, zero charges, zero sends.
  // =========================================================================
  cron.schedule('25 10 * * *', async () => {
    if (!require('../config/feature-gates').failedCardSmartRetryLive()) return;
    try {
      await runExclusive('invoice_card_smart_retry', async () => {
        const {
          failedCardSmartRetryConfigFromEnv,
          processFailedCardSmartRetryBatch,
        } = require('./invoice-card-smart-retry');
        const result = await processFailedCardSmartRetryBatch({
          config: failedCardSmartRetryConfigFromEnv(),
        });
        if (result.reconciled || result.scanned || result.retried || result.payLinksSent || result.failed) {
          logger.info(`[invoice-card-smart-retry] reconciled=${result.reconciled} scanned=${result.scanned} retried=${result.retried} succeeded=${result.succeeded} declined=${result.declined} payLinksSent=${result.payLinksSent} skipped=${result.skipped} failed=${result.failed}`);
        }
      });
    } catch (err) {
      logger.error(`Invoice card smart retry cron failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // Payment retry timing stays on the billing cron. This bounded sweep only
  // materializes Email decisions that were committed with that retry state
  // but could not be queued during the originating process.
  cron.schedule('*/5 * * * *', async () => {
    try {
      await runExclusive('billing-retry-email-reconcile', async () => {
        await require('./billing-retry-email-obligation').reconcilePendingNotices({ limit: 50 });
      });
    } catch (err) {
      logger.error(`Billing retry Email reconciliation failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // Stranded prepay auto-charge recovery every 15 min (Codex #3492 r12):
  // an accept can crash between commit and its in-flow charge, and
  // same-day slots book with a two-hour lead — a job stranded just after
  // the daily 10:07 retry cron must not wait a full day for its charge or
  // pay link (a serviced-unpaid visit is the exact incident this lane
  // exists to prevent). Idempotent + advisory-locked inside the service;
  // no-op while the gate is off beyond draining committed jobs.
  cron.schedule('*/15 * * * *', async () => {
    try {
      await runExclusive('prepay-charge-recovery', async () => {
        await require('./recurring-card-on-file').sweepStrandedPrepayAutoCharges();
      });
    } catch (err) {
      logger.error(`Stranded prepay auto-charge sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // Autopay pre-charge reminders — daily 9 AM, 3 days before scheduled charge
  cron.schedule('0 9 * * *', async () => {
    try {
      await runExclusive('autopay-pre-charge-reminders', async () => {
        const { sendPreChargeReminders } = require('./autopay-notifications');
        const r = await sendPreChargeReminders();
        if (r.sent > 0) logger.info(`Autopay reminders: ${r.sent} sent`);
      });
    } catch (err) {
      logger.error(`Autopay pre-charge reminder failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // Card-expiry warnings — Monday 9:17 AM, cards expiring within 60 days.
  // 9:17 not 9:00: three jobs shared the 9:00:00 minute (autopay pre-charge,
  // payment-expiry, this) and pool exhaustion failed this one silently every
  // Monday since 2026-08-03 (job_health: "Timeout acquiring a connection").
  // Same one-minute-per-job rule as the #3208 watcher outage.
  cron.schedule('17 9 * * 1', async () => {
    try {
      await runExclusive('card-expiry-warnings', async () => {
        const { sendCardExpiryWarnings } = require('./autopay-notifications');
        const r = await sendCardExpiryWarnings();
        if (r.sent > 0) logger.info(`Card-expiry warnings: ${r.sent} sent`);
      });
    } catch (err) {
      logger.error(`Card-expiry warnings failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // BOUNCIE MILEAGE CRONS (daily sync, monthly summary, trip re-matching)
  // =========================================================================
  try {
    const { initBouncieMileageCrons } = require('./bouncie-mileage-crons');
    initBouncieMileageCrons();
    logger.info('Bouncie mileage crons initialized');
  } catch (err) {
    logger.error(`Bouncie mileage crons failed to init: ${err.message}`);
  }

  // =========================================================================
  // DAILY 7:30 AM — Card details sync (GATE_CARD_DETAILS_SYNC)
  // Runs BEFORE the 8:00 AM Auto Pay billing cron (and outside 8:40-9:40 AM
  // deploy blackout) so renewed expiries are updated before Auto Pay runs (B-52).
  // =========================================================================
  cron.schedule('30 7 * * *', async () => {
    logger.info('Running: card details sync');
    try {
      await runExclusive('card-details-sync', async () => {
        const result = await require('./card-details-sync').syncNearExpiryCards();
        if (result.updated > 0) {
          logger.info(`Card details sync: ${result.updated} refreshed of ${result.checked} checked (${result.detached} detached, ${result.errors} errors)`);
        }
        if (result.checked > 0 && result.errors >= result.checked && result.updated === 0) {
          throw new Error(`Card details sync failed for all ${result.checked} checked card(s)`);
        }
      });
    } catch (err) {
      logger.error(`Card details sync failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 9AM — Payment expiry check (cards expiring this/next month)
  // =========================================================================
  cron.schedule('0 9 * * *', async () => {
    logger.info('Running: payment expiry check');
    try {
      await runExclusive('payment-expiry-check', async () => {
        const paymentExpiry = require('./workflows/payment-expiry');
        if (paymentExpiry.checkExpiringCards) {
          const result = await paymentExpiry.checkExpiringCards();
          logger.info(`Payment expiry check done: ${result.notified} notified, ${result.totalExpiring} expiring`);
        }
      });
    } catch (err) {
      logger.error(`Payment expiry check failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 6:05 PM — Closeout & Cash-Leak Sweeper (internal only, $0)
  // =========================================================================
  cron.schedule('5 18 * * *', async () => {
    try {
      const { runCloseoutSweep } = require('./closeout-sweeper');
      await runExclusive('closeout-sweeper', () => runCloseoutSweep());
    } catch (err) {
      logger.error(`[closeout-sweeper] tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 6PM — Missed appointment check
  // =========================================================================
  cron.schedule('0 18 * * *', async () => {
    logger.info('Running: missed appointment check');
    try {
      // The reschedule_log dedupe below is check-then-insert — overlapping
      // deploy instances would both pass it and double-count a no-show.
      await runExclusive('missed-appointment-check', async () => {
      const missedAppointment = require('./workflows/missed-appointment');
      if (missedAppointment.onSkip) {
        // Find recent services that were scheduled but not completed.
        // Today's en_route / on_site visits are excluded (tech actively working);
        // YESTERDAY's en_route / on_site visits are stuck past visits and MUST
        // surface in the Action Queue as visit_not_closed_out (P1-16).
        const today = etDateString();
        const yesterday = etDateString(addETDays(new Date(), -1));
        const { isInternalTestCustomerId } = require('./internal-test-customers');
        // Include yesterday's stuck en_route/on_site visits ONLY when the
        // notClosedOutQueue decision queue is enabled (P1-16 + Codex P2): when
        // the queue is off, onSkip() counts every row as a customer no-show.
        const yesterdayStatuses = require('../config/feature-gates').isEnabled('notClosedOutQueue')
          ? ['pending', 'confirmed', 'en_route', 'on_site']
          : ['pending', 'confirmed'];
        const rawCandidates = await require('./visit-hold').excludeHeld(db('scheduled_services')
          .where((q) => {
            q.where((todayQ) => todayQ.where('scheduled_date', today).whereIn('status', ['pending', 'confirmed']))
              .orWhere((prevQ) => prevQ.where('scheduled_date', yesterday).whereIn('status', yesterdayStatuses));
          })
          .where((q) => q.whereNotNull('customer_id').orWhereNull('reservation_expires_at'))
          .where((q) => q.whereNull('track_state').orWhereNotIn('track_state', ['complete', 'cancelled']))
          // A street-level address hold the office has not cleared was never dispatched, so it cannot be
          // a customer no-show (no customer_noshow row, no repeated-miss outreach).
          .whereNotExists(function unclearedAddressHold() {
            require('./street-level-hold').heldVisitSubquery(this, 'scheduled_services');
          }), 'scheduled_services')
          // GATE_VISIT_HOLD (above): a visit the customer asked us to hold was never due, so it cannot be a no-show.
          .select('id', 'customer_id', 'status', 'scheduled_date', 'window_start', 'window_end');
        const candidates = rawCandidates.filter((row) => !isInternalTestCustomerId(row.customer_id));

        // Only flag services whose arrival window has already elapsed at
        // sweep time. Evening jobs (e.g. a 6–8 PM window that completes at
        // 6:30 PM) are still legitimately pending at the 6 PM sweep and
        // must not accrue customer_noshow rows in reschedule_log — two of
        // those in 90 days trigger a false "we've missed you" outreach
        // task (see workflows/missed-appointment.js onSkip).
        const { hour, minute } = etParts();
        const nowET = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
        const windowHasPassed = (svc) => {
          // Yesterday's windows have all elapsed by today's sweep.
          const svcDate = svc.scheduled_date instanceof Date
            ? svc.scheduled_date.toISOString().split('T')[0]
            : String(svc.scheduled_date).split('T')[0];
          if (svcDate < today) return true;
          // window_start/window_end are TIME columns ('HH:MM:SS' strings).
          const cutoff = svc.window_end || svc.window_start;
          if (!cutoff) return true; // no window recorded — legacy behavior
          return String(cutoff).slice(0, 5) <= nowET;
        };

        let flagged = 0;
        for (const svc of candidates) {
          if (!windowHasPassed(svc)) continue;
          // onSkip inserts a reschedule_log row unconditionally — with the
          // sweep spanning two days, a service yesterday's pass already
          // flagged must not be re-flagged toward the
          // 2-noshows-in-90-days outreach trigger. Occurrence-aware: a soft
          // Quick Move no-show recorded an EARLIER slot of this same row
          // (original_date + original_window = that missed slot) and must
          // not suppress flagging a genuine later miss — including a rebook
          // later the SAME day, which only the window distinguishes (codex
          // r2). NULL slot fields match legacy rows to keep their old
          // per-row dedup.
          const missedDateStr = svc.scheduled_date
            ? String(svc.scheduled_date instanceof Date ? svc.scheduled_date.toISOString() : svc.scheduled_date).slice(0, 10)
            : null;
          const missedWindowStr = svc.window_start ? `${svc.window_start}-${svc.window_end}` : null;
          const alreadyFlagged = await db('reschedule_log')
            .where({ scheduled_service_id: svc.id, reason_code: 'customer_noshow' })
            .where(function occurrenceMatch() {
              if (!missedDateStr) return; // no slot info — legacy per-row dedup
              this.whereNull('original_date').orWhere(function currentSlot() {
                this.where('original_date', missedDateStr);
                if (missedWindowStr) {
                  this.andWhere(function sameWindow() {
                    this.where('original_window', missedWindowStr).orWhereNull('original_window');
                  });
                }
              });
            })
            .first('id');
          if (alreadyFlagged) continue;
          try {
            // A promotion to a street-level hold can land after the candidate scan above: re-read the hold
            // under the visit row lock (the promoter's own lock) right before recording, and skip if held.
            // The same lock re-checks the candidate itself (`scanned`): a visit closed or moved since
            // the scan is not flagged.
            const guarded = await require('./street-level-hold').runUnlessLiveHold(svc.id, (trx) => missedAppointment.onSkip(svc.id, 'no_show', trx, { scanned: svc }));
            if (guarded.held || (guarded.result && guarded.result.action === 'stale_candidate')) continue;
            flagged++;
          } catch (skipErr) {
            logger.error(`Missed appointment onSkip failed for ${svc.id}: ${skipErr.message}`);
          }
        }
        // An open flagged row whose card insert failed once has no other way back onto the office queue.
        // Likewise a flagged row whose visit closed or moved while its settlement failed.
        const repaired = await require('./not-closed-out').reconcileOpenRows();
        if (repaired.raised || repaired.settled) logger.info(`Missed appointment check: ${repaired.raised} missing queue card(s) raised, ${repaired.settled} flagged row(s) settled from the visit`);
        // And the repeated-miss outreach task: a failed raise or withdrawal is repaired here.
        const outreach = await missedAppointment.reconcileOutreach();
        if (outreach.raised || outreach.withdrawn) logger.info(`Missed appointment check: outreach task(s) ${outreach.raised} raised, ${outreach.withdrawn} withdrawn on repair`);
        logger.info(`Missed appointment check done: ${candidates.length} candidate(s), ${flagged} flagged as no-show`);
      }
      });
    } catch (err) {
      logger.error(`Missed appointment check failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 6:47AM — Plan-rate ledger invariant reconcile
  // (services/plan-rate-ledger-reconcile.js). For every live customer whose
  // customer_plan_rates lines no longer add up to customers.monthly_rate:
  // a shortfall is parked in the 'unattributed' line and an overshoot is left
  // alone, each with one Billing alert per distinct gap. Never changes the
  // billed rate, never charges, never messages a customer. Before the 8:00
  // dues run, so a gap is in front of the owner before that day bills.
  // Minute 47 of the 6am hour has no other fixed or hourly job (#3208 rule:
  // only the every-minute jobs and the every-5-minute visit-closeout resume
  // share it). Dark: planRateLedgerReconcileLive() is read BEFORE the cron
  // lock, so off (or GATE_PLAN_RATE_LEDGER off) = no lock, no query, no
  // job_health row. runExclusive: a deploy-overlap tick must not run twice.
  // A deploy that kills the run re-runs it (a second run the same day is
  // harmless: every gap is judged again under the locks and alerts dedupe).
  // =========================================================================
  const runPlanRateLedgerReconcileTick = async () => {
    if (!require('../config/feature-gates').planRateLedgerReconcileLive()) return;
    const tickStartedAt = Date.now();
    try {
      // The body returns nothing: a run result that said `skipped` must not
      // read as a lock skip below.
      const lockRes = await runExclusive('plan-rate-ledger-reconcile', async () => {
        const result = await require('./plan-rate-ledger-reconcile').runPlanRateLedgerReconcile();
        logger.info(`[plan-rate-reconcile] cron run: ${JSON.stringify(result)}`);
      });
      if (lockRes?.skipped && lockRes.reason !== 'lease_held') {
        await recordMissedTick('plan-rate-ledger-reconcile', tickStartedAt, `tick skipped: ${lockRes.reason || 'no_connection'}`).catch(() => {});
        throw new Error(`plan-rate ledger reconcile tick skipped: ${lockRes.reason || 'no_connection'}`);
      }
    } catch (err) {
      logger.error(`Plan-rate ledger reconcile failed: ${err.message}`);
    }
  };
  cron.schedule('47 6 * * *', runPlanRateLedgerReconcileTick, { timezone: 'America/New_York' });
  registerDeployKillRetry('plan-rate-ledger-reconcile', runPlanRateLedgerReconcileTick);

  // =========================================================================
  // DAILY 1:32AM — Admin alert retention (owner 2026-10-26, "ok go"). Marks done,
  // never deletes, an admin bell row idle 30 days and an FYI row idle 7 days
  // (admin-alert-retention.js), with one audit_log summary row per run. Minute 32
  // of the 1am hour has no other job (#3208 rule). runExclusive: a deploy overlap
  // must not run two sweeps over the same page of rows. A deploy that kills the
  // run re-runs it: a second run finds nothing left to expire.
  // =========================================================================
  const runAdminAlertRetentionTick = async () => {
    const tickStartedAt = Date.now();
    try {
      const lockRes = await runExclusive('admin-alert-retention', async () => {
        await require('./admin-alert-retention').runAdminAlertRetention();
      });
      if (lockRes?.skipped && lockRes.reason !== 'lease_held') {
        await recordMissedTick('admin-alert-retention', tickStartedAt, `tick skipped: ${lockRes.reason || 'no_connection'}`).catch(() => {});
        throw new Error(`admin alert retention tick skipped: ${lockRes.reason || 'no_connection'}`);
      }
    } catch (err) {
      logger.error(`[alert-retention] sweep tick failed: ${err.message}`);
    }
  };
  cron.schedule('32 1 * * *', runAdminAlertRetentionTick, { timezone: 'America/New_York' });
  registerDeployKillRetry('admin-alert-retention', runAdminAlertRetentionTick);

  // =========================================================================
  // DAILY 1:44AM — Promise age-out (owner 2026-11-16, "do these"). Dismisses,
  // never deletes, an open promise nobody touched whose last date is 30 days
  // old (promise-age-out.js), with one audit_log summary row per run that
  // closed something. Minute 44 of the 1am hour has no other job (#3208 rule).
  // runExclusive: a deploy overlap must not run two passes over the same
  // promises. A deploy that kills the run re-runs it: a second run finds
  // nothing left to dismiss.
  // =========================================================================
  const runPromiseAgeOutTick = async () => {
    const tickStartedAt = Date.now();
    try {
      const lockRes = await runExclusive('promise-age-out', async () => {
        await require('./promise-age-out').runPromiseAgeOut();
      });
      if (lockRes?.skipped && lockRes.reason !== 'lease_held') {
        await recordMissedTick('promise-age-out', tickStartedAt, `tick skipped: ${lockRes.reason || 'no_connection'}`).catch(() => {});
        throw new Error(`promise age-out tick skipped: ${lockRes.reason || 'no_connection'}`);
      }
    } catch (err) {
      logger.error(`[promise-age-out] tick failed: ${err.message}`);
    }
  };
  cron.schedule('44 1 * * *', runPromiseAgeOutTick, { timezone: 'America/New_York' });
  registerDeployKillRetry('promise-age-out', runPromiseAgeOutTick);

  // =========================================================================
  // DAILY 6:55AM — Lead-to-cash invariants sweep (read-only registry over
  // existing detectors; emails contact@ only on a violation or an unrunnable
  // check). 6:55 is deliberately AFTER the 6:00 estimate conversion guard and
  // the 6:40 schedule-integrity watchdog: one of its checks asserts the guard
  // converged. Minute unused elsewhere in this file (#3208 rule). Self-gated
  // on GATE_LEAD_TO_CASH_SWEEP; cross-replica serialized here.
  // =========================================================================
  cron.schedule('55 6 * * *', async () => {
    try {
      await runExclusive('lead-to-cash-invariants', async () => {
        const { runLeadToCashInvariantSweep } = require('./lead-to-cash-invariants');
        const result = await runLeadToCashInvariantSweep();
        logger.info(`[l2c-invariants] cron run: ${JSON.stringify({ sent: result?.sent || false, skipped: result?.skipped || null, violations: result?.violations ?? null, unavailable: result?.unavailable ?? null })}`);
        // A sweep that found exceptions but could not deliver them must read
        // as a FAILED run in job_health — rethrow so runExclusive records it.
        if (result?.error || result?.skipped === 'unconfigured' || result?.skipped === 'recipient') {
          throw new Error(`lead-to-cash invariants sweep did not complete (${result.error || result.skipped})`);
        }
      });
    } catch (err) {
      logger.error(`Lead-to-cash invariants sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 6:10PM — Unassigned timed visits (census M13, owner 2026-10-25). A
  // visit with a time and no technician is on no field app; the only earlier
  // alert fires 30 minutes AFTER its window. One standing Schedule row for
  // timed visits tomorrow through 3 days out with no technician: rings when a
  // visit joins, clears itself at zero. Dark behind GATE_UNASSIGNED_VISIT_GUARD
  // (gate off = no query). runExclusive: a deploy overlap must not run two.
  // See server/services/unassigned-timed-visits-check.js.
  // =========================================================================
  cron.schedule('10 18 * * *', async () => {
    try {
      await runExclusive('unassigned-timed-visits', async () => {
        const result = await require('./unassigned-timed-visits-check').runUnassignedTimedVisitsCheck();
        if (!result.skipped && result.count > 0) logger.info(`Unassigned timed visits: ${JSON.stringify(result)}`);
      });
    } catch (err) {
      logger.error(`Unassigned timed visits check failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 9:20AM — Visit-hold sweep (GATE_VISIT_HOLD, owner 2026-11-27). A visit the customer asked us to hold ("I will call
  // you when ready"): when the next visit of the same plan series arrives first, the held visit closes as skipped (no make-up
  // visit, no customer text); at day 14 one admin bell says to call and rebook; a bell whose hold ended closes itself.
  // Gate off = no query. runExclusive: a deploy overlap must not run two. See server/services/visit-hold.js.
  // =========================================================================
  cron.schedule('20 9 * * *', async () => {
    try {
      await runExclusive('visit-hold-sweep', async () => {
        const result = await require('./visit-hold').runVisitHoldSweep();
        if (!result.skipped && (result.closed || result.rang || result.bellsClosed)) logger.info(`Visit-hold sweep: ${JSON.stringify(result)}`);
      });
    } catch (err) {
      logger.error(`Visit-hold sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 6:40PM — Stale-visit sweep (past-dated open appointments)
  // =========================================================================
  // Runs after the 6PM missed-appointment check on purpose: that check only
  // covers a yesterday→today window of pending/confirmed rows, so anything
  // older accumulates silently (250 open past-dated rows in the July 2026
  // audit). Detection only — one deduped admin bell, never a row mutation.
  // Gated (GATE_STALE_VISIT_SWEEP) and cross-replica serialized inside the
  // sweep itself, like the WDO attention sweep.
  cron.schedule('40 18 * * *', async () => {
    logger.info('Running: stale-visit sweep');
    try {
      const { runStaleVisitSweep } = require('./stale-visit-sweep');
      const result = await runStaleVisitSweep();
      if (result?.rang) {
        logger.info(`Stale-visit sweep rang: ${result.items} open past-dated visit(s)`);
      }
    } catch (err) {
      logger.error(`Stale-visit sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 7PM — Tech open-visit nudge (owner ask 2026-09-28: "just do an
  // afternoon nudge, at 7 pm"). Arrival/on_site is set automatically by the
  // geofence and en_route is the tech's only tap — nothing today reminds
  // them to tap Complete, so ~1/3 of visits a week were left open past their
  // day. ONE text to each technician who still has open visits from today;
  // no morning repeat. Gated GATE_TECH_OPEN_VISIT_NUDGE. runExclusive: a
  // deploy overlap must not double-text a tech (the service also claims a
  // durable per-tech/per-day tech_notifications row before sending, so a
  // re-run the same ET day is idempotent even without the lock).
  // =========================================================================
  cron.schedule('0 19 * * *', async () => {
    logger.info('Running: tech open-visit nudge');
    try {
      await runExclusive('tech-open-visit-nudge', async () => {
        const { runTechOpenVisitNudge } = require('./tech-open-visit-nudge');
        const result = await runTechOpenVisitNudge();
        logger.info(`Tech open-visit nudge done: ${JSON.stringify(result)}`);
      });
    } catch (err) {
      logger.error(`Tech open-visit nudge failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 4:23AM — IB retention. Threads use IB_THREAD_RETENTION_DAYS
  // (default 365); tasks use their stored 30-day expiry. The sweep runs with
  // either write gate off so pre-existing conversation data still ages out.
  // =========================================================================
  cron.schedule('23 4 * * *', async () => {
    try {
      await runExclusive('ib-thread-retention', async () => {
        const { purgeExpiredThreads } = require('./intelligence-bar/threads');
        await purgeExpiredThreads();
        const deletedTasks = await require('./intelligence-bar/tasks').purgeExpiredTasks();
        if (deletedTasks) logger.info(`IB retention removed ${deletedTasks} expired task(s)`);
      });
    } catch (err) {
      logger.error(`IB thread retention purge failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 10:12AM — Renewal reminders (termite bond ONLY — owner ruling
  // 2026-07-13: no-term services never get "renewal" language) + the
  // annual-prepay covered-term sweep that rides the same run.
  // =========================================================================
  cron.schedule('12 10 * * *', async () => {
    logger.info('Running: renewal reminders');
    try {
      await runExclusive('renewal-reminders', async () => {
        const renewalReminder = require('./workflows/renewal-reminder');
        if (renewalReminder.checkAndSend) {
          const result = await renewalReminder.checkAndSend();
          logger.info(`Renewal reminders done: ${result.sent} sent`);
        }
      });
    } catch (err) {
      logger.error(`Renewal reminders failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // Plan-hold lifecycle (cancel-flow C2, ruling C-4): 7-day restart texts,
  // then auto-resume — visits were already moved to the resume date when the
  // hold started, so resume only restores the billing component and tier
  // protection. No-op while the cancel-flow gate is off.
  // =========================================================================
  cron.schedule('18 10 * * *', async () => {
    try {
      const { cancelFlowV2Enabled } = require('./cancellation-resolution');
      if (!cancelFlowV2Enabled()) return;
      await runExclusive('plan-hold-lifecycle', async () => {
        const { runPlanHoldLifecycle } = require('./cancellation-resolution/holds');
        const result = await runPlanHoldLifecycle();
        if (result.reminded || result.resumed || result.errors.length) {
          logger.info(`Plan-hold lifecycle: ${result.reminded} reminded, ${result.resumed} resumed${result.errors.length ? ` (errors: ${result.errors.join(', ')})` : ''}`);
        }
      });
    } catch (err) {
      logger.error(`Plan-hold lifecycle failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 10:20 AM — Move pause (moving PR 2b, owner Q4): the one reminder
  // text a week before move-out for a customer with no new address, then the
  // pause of the plans at the house left, then the close of a pause past 60
  // days. With GATE_MOVING_STOP_AT_MOVE_OUT the pause step also stops the
  // old-house plans of a move with a new address not applied by move-out.
  // Gates read per tick (GATE_MOVING_PAUSE), so a flip needs no restart.
  // =========================================================================
  cron.schedule('20 10 * * *', async () => {
    if (!require('../config/feature-gates').movingPauseLive()) return;
    try {
      await runExclusive('moving-pause', async () => {
        const result = await require('./customer-moves').runMovePauseJob();
        logger.info(`[moving-pause] ${JSON.stringify(result)}`);
      });
    } catch (err) {
      logger.error(`[moving-pause] run failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 15 MIN — The app-made new-home estimate (owner 2026-11-04 option A):
  // a submitted in-area move with no estimate gets the office's own estimate,
  // priced by the server, once, as a draft; a move the app cannot price rings
  // the office. Gate read per tick (GATE_MOVING_AUTO_ESTIMATE).
  // =========================================================================
  cron.schedule('3,18,33,48 * * * *', async () => {
    if (!require('../config/feature-gates').movingAutoEstimateLive()) return;
    try {
      await runExclusive('moving-auto-estimate', async () => {
        const result = await require('./moving-auto-estimate').runMoveAutoEstimateJob();
        if (result.drafted || result.office || result.failed) logger.info(`[moving-auto-estimate] ${JSON.stringify(result)}`);
      });
    } catch (err) {
      logger.error(`[moving-auto-estimate] run failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 15 MIN — Apply on accept (owner 2026-11-04 option A): a move whose
  // new-home estimate the customer accepted is applied through Apply move's
  // own preview and confirm, with no office click; a refusal rings the office
  // once. Gate read per tick (GATE_MOVING_AUTO_APPLY), so a flip needs no restart.
  // =========================================================================
  // Off the quarter hours the other 15-minute jobs share.
  cron.schedule('7,22,37,52 * * * *', async () => {
    if (!require('../config/feature-gates').movingAutoApplyLive()) return;
    try {
      await runExclusive('moving-auto-apply', async () => {
        const result = await require('./customer-moves').autoApplyAcceptedMoves();
        if (result.applied || result.office || result.failed) logger.info(`[moving-auto-apply] ${JSON.stringify(result)}`);
      });
    } catch (err) {
      logger.error(`[moving-auto-apply] run failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // EVERY 15 MIN — The app-sent new-home estimate (owner 2026-11-04 option A):
  // the estimate the app made goes out once through the office's send: email
  // and the moving text from 8 AM to 8 PM ET; at night the email, with the text
  // from 8 AM. A draft it must not send rings the office. Gate read per tick
  // (GATE_MOVING_AUTO_SEND), five minutes after the estimate job.
  // =========================================================================
  cron.schedule('8,23,38,53 * * * *', async () => {
    if (!require('../config/feature-gates').movingAutoSendLive()) return;
    try {
      await runExclusive('moving-auto-send', async () => {
        const result = await require('./moving-auto-send').runMoveAutoSendJob();
        if (result.sent || result.texted || result.office || result.restored || result.failed) logger.info(`[moving-auto-send] ${JSON.stringify(result)}`);
      });
    } catch (err) {
      logger.error(`[moving-auto-send] run failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 10:13AM — One-time job to plan offer, shadow step (owner 2026-11-19
  // "build"): prices the Quarterly Pest Control Service plan for each
  // one-time pest or cockroach job whose service was done 3 to 14 days ago,
  // for a customer the offer is for, and emails one sample of the offer and of its
  // reminder to the office inbox. No customer message and no estimate. A
  // missed morning costs nothing: the next one reads the same jobs. Gate read
  // per tick (GATE_ONETIME_PLAN_OFFER=shadow; =live makes the customer's
  // estimate and sends the customer the offer, owner 2026-11-20).
  // =========================================================================
  // 10:13: off the busy five-minute marks of the hour.
  cron.schedule('13 10 * * *', async () => {
    if (!['shadow', 'live'].includes(require('../config/feature-gates').onetimePlanOfferMode?.())) return;
    try {
      await runExclusive('onetime-plan-offer', async () => {
        const result = await require('./onetime-plan-offer').runOnetimePlanOfferJob();
        logger.info(`[onetime-plan-offer] ${JSON.stringify(result)}`);
      });
    } catch (err) {
      logger.error(`[onetime-plan-offer] run failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 11AM — Owner heads-up for an imminent visit with a balance 30+ days
  // overdue. The customer-facing reminders (pre-visit tiers, account late
  // check) are retired: the 10:05 pre-visit balance reminder and the invoice
  // follow-up ladder own them.
  // =========================================================================
  cron.schedule('0 11 * * *', async () => {
    logger.info('Running: balance reminders');
    try {
      await runExclusive('balance-reminders', async () => {
        await require('./workflows/balance-reminder').imminentOverdueOwnerAlertSweep();
      });
    } catch (err) {
      logger.error(`Balance reminders failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // GA4 ANALYTICS CRONS (daily sync)
  // =========================================================================
  try {
    const { initGA4Crons } = require('./analytics/ga4-crons');
    initGA4Crons();
    logger.info('GA4 analytics crons initialized');
  } catch (err) {
    logger.error(`GA4 crons failed to init: ${err.message}`);
  }

  // DAILY 1AM — Terminal handoff tokens cleanup
  //
  // Rows expire after 60s of mint. The 1-hour post-expiry buffer is
  // intentional: if a tech reports "the charge didn't go through" within the
  // next hour, support can still inspect whether the token was minted /
  // validated / never used. Anything beyond 1h is forensics we'd read from
  // audit_log anyway.
  //
  // Multi-instance safety: DELETE is idempotent — concurrent runs on
  // Railway replicas just race and one wins. If we ever add a non-idempotent
  // daily job, introduce a cron_leases table with SELECT ... FOR UPDATE
  // SKIP LOCKED first. Don't copy this pattern blindly.
  cron.schedule('0 1 * * *', async () => {
    const started = Date.now();
    try {
      const deleted = await db('terminal_handoff_tokens')
        .where('expires_at', '<', db.raw("NOW() - INTERVAL '1 hour'"))
        .del();
      logger.info(`[terminal-cleanup] ok — deleted ${deleted} expired handoff token(s) in ${Date.now() - started}ms`);
    } catch (err) {
      logger.error(`[terminal-cleanup] failed after ${Date.now() - started}ms: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 1:50AM — Recurring-series top-up sweep.
  //
  // The completion-time auto-extend (runRecurringSeriesMaintenance) only
  // fires when a visit is COMPLETED and only ever adds ONE visit — a tech
  // who leaves a visit on_site/unclosed stalls it, so an ongoing plan can run
  // dry with nothing booked ahead (prod audit 2026-09-24: 4 ongoing plans
  // with nothing booked, 17 with one visit left). This sweep tops every
  // eligible ongoing plan up to RECURRING_TOPUP_HORIZON_DAYS (default 365)
  // by looping the SAME extend step the completion path uses — see
  // services/recurring-series-topup.js and routes/admin-schedule.js's
  // topUpRecurringSeries / extendSeriesOnceLocked. No customer
  // communication beyond the ordinary 72h/24h reminder registration every
  // spawned visit already gets.
  //
  // GATE_RECURRING_SERIES_TOPUP ships DARK (off unless exactly 'true'): off,
  // this still runs a SHADOW pass (dryRun — the real eligibility + extend
  // loop inside a transaction it rolls back) and logs only the count it
  // would have inserted. runExclusive: a deploy overlap must not double-
  // insert the same top-up pass.
  // =========================================================================
  cron.schedule('50 1 * * *', async () => {
    try {
      await runExclusive('recurring-series-topup', async () => {
        const { recurringSeriesTopUpLive } = require('../config/feature-gates');
        const { runRecurringSeriesTopUpSweep } = require('./recurring-series-topup');
        const summary = await runRecurringSeriesTopUpSweep({ dryRun: !recurringSeriesTopUpLive() });
        // Per-series isolation stays intact (each failure was already
        // caught and tallied inside the sweep, so one bad series never
        // stopped another) — but a summary with errors must not read as a
        // clean run to job_health: throw an aggregate here so runExclusive
        // records this tick as failed (Codex GitHub r2 P2) and the existing
        // job-health/regression surfaces pick it up like any other failed
        // cron.
        if (summary.errors.length) {
          throw new Error(`recurring-series-topup: ${summary.errors.length}/${summary.scanned} series failed — first: ${summary.errors[0].parentId}: ${summary.errors[0].error}`);
        }
      });
    } catch (err) {
      logger.error(`Recurring-series top-up sweep failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // EVERY 5 MIN — Orphaned-validated handoff sweeper
  //
  // Targets rows where /validate-handoff burned the jti but /payment-intent
  // was never called (tech's iOS app crashed post-validate, user backed out
  // of the charge screen, network dropped between apps, etc.). 15-minute
  // threshold is deliberately longer than a realistic Tap to Pay flow
  // (20-60s of tech-customer interaction + charge) but short enough that
  // these rows don't accumulate and silently chew the per-tech rate-limit
  // budget.
  //
  // The partial index terminal_handoff_tokens_orphaned_validated_idx covers
  // exactly this WHERE clause — it's a direct index scan, not a table scan.
  // Cheap enough to run every 5 minutes on Railway's shared Postgres.
  //
  // Note: the daily 1AM cleanup above catches these rows eventually (via
  // expires_at), but only after 1h of post-expiry buffer. The 5-min sweeper
  // is specifically for the rate-limit-budget case.
  cron.schedule('*/5 * * * *', async () => {
    const started = Date.now();
    try {
      const deleted = await db('terminal_handoff_tokens')
        // Payment handoffs only: a save_card row never gets a PaymentIntent,
        // so it would read as orphaned 15 minutes after validate. The daily
        // cleanup above removes it once it has expired.
        .where({ kind: 'collect' })
        .whereNotNull('used_at')
        .whereNull('stripe_payment_intent_id')
        .where('used_at', '<', db.raw("NOW() - INTERVAL '15 minutes'"))
        .del();
      if (deleted > 0) {
        logger.info(`[terminal-sweeper] ok — deleted ${deleted} orphaned-validated handoff(s) in ${Date.now() - started}ms`);
      }
    } catch (err) {
      logger.error(`[terminal-sweeper] failed after ${Date.now() - started}ms: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // EVERY 5 MIN — Tech-late detector (first dispatch alert generator)
  //
  // Reads scheduled_services for jobs whose ET promised arrival due
  // time (at least window_start + 2 hours, or later window_end) has
  // passed by ≥ 30 min while the tech hasn't moved to on_site /
  // completed / cancelled / skipped, and inserts a tech_late
  // dispatch_alert via
  // createAlert (which fans out the dispatch:alert socket broadcast
  // post-commit so the Action Queue right pane updates in real time).
  //
  // Idempotent: skips jobs that already have an unresolved tech_late
  // alert. After the dispatcher resolves a warn, the next tick fires
  // a fresh critical if the job is still late — natural escalation
  // without in-place row mutation.
  cron.schedule('*/5 * * * *', async () => {
    try {
      const { runTechLateCheck } = require('./tech-late-detector');
      // When no-show-detector is live, runTechLateCheck acquires its own
      // runExclusive('no-show-detector') lease; otherwise wrap here so legacy
      // ticks also serialize across deploys and record job_health (P1-18).
      if (require('./no-show-detector').enabled()) {
        await runTechLateCheck();
      } else {
        await runExclusive('tech-late-detector', async () => {
          const result = await runTechLateCheck();
          if (result?.error) throw new Error(result.error);
        });
      }
    } catch (err) {
      logger.error(`[tech-late-detector] tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // EVERY 5 MIN — Tech-out absent-day sweep (GATE_TECH_OUT_REDISTRIBUTE)
  //
  // The safety net behind every writer that can land a stop on a marked-out
  // technician's day besides markTechOut itself and the date-aware recurring
  // -child seed (server/services/tech-out.js#sweepAbsentTechDays). For every
  // still-open technician_absences row today or later, parks whatever open
  // stops that tech-day carries and aren't already covered by an existing
  // tech_out_overflow alert. Gate-read at call time inside the function
  // (unset = a fast no-op {skipped:'gate_off'}), so this registration is
  // unconditional and safe to leave on cronJobs alone.
  cron.schedule('*/5 * * * *', async () => {
    try {
      await runExclusive('tech-out-absent-day-sweep', async () => {
        const { sweepAbsentTechDays } = require('./tech-out');
        const res = await sweepAbsentTechDays();
        if (res?.failed > 0) throw new Error(`absent-day sweep had ${res.failed} failure(s)`);
      });
    } catch (err) {
      logger.error(`[tech-out] sweep tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // EVERY 5 MIN — Unassigned-overdue detector (second alert generator)
  //
  // Same shape as tech-late-detector but scopes to jobs with
  // technician_id IS NULL. Fires unassigned_overdue alerts when an
  // unassigned job's promised arrival due time (at least window_start
  // + 2 hours, or later window_end) has passed by ≥ 30 min and the
  // job is still pre-terminal. Severity bands: 30–59 → warn, ≥ 60 →
  // critical. Partial unique index closes the cross-process race
  // (migration 20260427000003).
  cron.schedule('*/5 * * * *', async () => {
    try {
      await runExclusive('unassigned-overdue-detector', async () => {
        const { runUnassignedOverdueCheck } = require('./unassigned-overdue-detector');
        const result = await runUnassignedOverdueCheck();
        if (result?.error) throw new Error(result.error);
      });
    } catch (err) {
      logger.error(`[unassigned-overdue-detector] tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // Call-ingest completeness watchdog — every 30 min, diff Twilio's own call
  // ledger against call_log and ring an admin bell for any answered inbound
  // call the pipeline never received (webhook outage / misrouted number).
  // Born from the 2026-07 reconciliation that found 391 Feb–Mar calls (and
  // 11 later stragglers, incl. real booked jobs) silently never ingested.
  // Always on (GATE_CALL_INGEST_WATCHDOG retired); read-only against Twilio.
  // See server/services/call-ingest-watchdog.js.
  // =========================================================================
  cron.schedule('7,37 * * * *', async () => {
    try {
      const { runCallIngestWatchdog } = require('./call-ingest-watchdog');
      const result = await runCallIngestWatchdog();
      if (!result.skipped && (result.missed > 0 || result.alerted > 0)) {
        logger.warn(`[call-ingest-watchdog] scanned=${result.scanned} missed=${result.missed} alerted=${result.alerted}${result.aggregate ? ' (aggregate)' : ''}`);
      }
    } catch (err) {
      logger.error(`Call-ingest watchdog tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // Call-processing stall watchdog — every 7 min, ring an admin bell for any
  // recorded call still without a terminal processing state past the grace
  // window: a
  // wedged claim, a dead processor, or a provider outage otherwise costs
  // leads silently (2026-08-31: an 18-minute wedge on a hot lead; one row
  // stuck in 'processing' since 07-10 with no alarm anywhere).
  // Always on (GATE_CALL_PROCESSING_STALL_WATCHDOG retired).
  // See server/services/call-processing-stall-watchdog.js.
  // =========================================================================
  // Every 7 minutes, and 7 for a reason: a crash-reclaim loop only LOOKS
  // stalled during the tail of each reclaim cycle, and the processor sweep
  // that refreshes the claim runs '*/5'. Any 5-minute cadence here would
  // phase-lock to it and observe the claim at the same age forever — a
  // looping call could evade the watchdog indefinitely (codex r11 P1). A
  // period coprime with 5 walks the phase through every offset, so the
  // sampling lands inside a stale window within a few cycles. Each tick is
  // one bounded, dedupe-filtered scan.
  cron.schedule('*/7 * * * *', async () => {
    try {
      const { runCallProcessingStallWatchdog } = require('./call-processing-stall-watchdog');
      const result = await runCallProcessingStallWatchdog();
      if (!result.skipped && (result.stalled > 0 || result.alerted > 0)) {
        logger.warn(`[call-stall-watchdog] scanned=${result.scanned} stalled=${result.stalled} alerted=${result.alerted}${result.aggregate ? ' (aggregate)' : ''}`);
      }
    } catch (err) {
      logger.error(`Call-processing stall watchdog tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // Outside watchdog liveness — every 23 min. The outside watchdog on the
  // MacBook Air (ops/outside-watchdog/; the Hostinger Hermes box until
  // 2026-09-05) polls /api/integrations/watchdog-worker/status every 10 min;
  // this asks when it LAST polled and writes one engineering fault row per
  // silence episode when the answer is never / past the limit. 23 is coprime
  // with 10 so the sample walks through every phase offset (the '*/7'
  // reasoning above). Dark behind GATE_HERMES_WATCHDOG (the service reads the
  // gate itself). Like every registration below the cronJobs early return,
  // this never runs while GATE_CRON_JOBS is off — the snapshot then reports
  // scheduler:disabled, so the outside watchdog reports it instead of waiting
  // on a row that cannot be written. This job's job_health row is also the
  // scheduler heartbeat the snapshot reads. See
  // server/services/agent-watchdog-liveness.js.
  // =========================================================================
  cron.schedule('*/23 * * * *', async () => {
    try {
      await runExclusive('hermes-watchdog-liveness', async () => {
        const { runWatchdogLivenessCheck } = require('./agent-watchdog-liveness');
        const result = await runWatchdogLivenessCheck();
        if (!result.skipped && result.silent) {
          logger.warn(`[hermes-watchdog-liveness] watchdog silent — age=${result.ageMinutes}min limit=${result.limit}min`);
        }
      });
    } catch (err) {
      logger.error(`Hermes watchdog liveness tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // External job heartbeat watch — hourly at :05, 07:05-22:05 ET. A job that
  // runs outside the portal (first entry: the plan gap sweep on the office
  // Mac) upserts its job_health row at the end of each run; this rings ONE
  // standing admin bell when no complete run has landed today by the job's
  // due time (07:00 ET for the sweep), and closes it by itself when one does.
  // Writes only admin notifications. See
  // server/services/external-job-heartbeat-watch.js.
  // =========================================================================
  cron.schedule('5 7-22 * * *', async () => {
    try {
      await runExclusive('external-heartbeat-watch', async () => {
        const { runExternalHeartbeatWatch } = require('./external-job-heartbeat-watch');
        const result = await runExternalHeartbeatWatch();
        if (result.alerted > 0 || result.closed > 0) {
          logger.warn(`[external-heartbeat-watch] alerted=${result.alerted} closed=${result.closed}`);
        }
      });
    } catch (err) {
      logger.error(`External heartbeat watch tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // EVERY 10 MIN — the timed bells for a visit the office booked by address
  // that still has no customer (GATE_NEW_CALLER_BOOKING, checked each tick): no
  // call picked, a recording not processed 90 minutes after the call, a
  // finished pass that left it unlinked, and the day before the visit. See
  // server/services/booking/new-caller-visit-bells.js.
  cron.schedule('4,14,24,34,44,54 * * * *', async () => {
    if (!require('../config/feature-gates').isEnabled('newCallerBooking')) return;
    try {
      await runExclusive('new-caller-visit-bells', async () => {
        const result = await require('./booking/new-caller-visit-bells').runNewCallerVisitBells();
        if (result.rung > 0) logger.info(`[new-caller-bells] waiting=${result.waiting} due=${result.due} rung=${result.rung}`);
      });
    } catch (err) {
      logger.error(`[new-caller-bells] tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // EVERY 10 MIN — a call the pipeline BOOKED where the caller chose annual prepay (GATE_CALL_PREPAY_CHOICE, checked
  // each tick): files ONE admin-only Needs Review card per call whose tap accepts the customer's open estimate as
  // annual prepay, and closes a card that stopped being true. Never accepts, invoices or texts. See
  // server/services/call-prepay-choice.js.
  cron.schedule('7,17,27,37,47,57 * * * *', async () => {
    if (!require('../config/feature-gates').callPrepayChoiceLive()) return;
    try {
      await runExclusive('call-prepay-choice', async () => {
        const result = await require('./call-prepay-choice').runCallPrepayChoiceSweep();
        if (result.filed > 0 || result.closed > 0) logger.info(`[call-prepay-choice] scanned=${result.scanned} filed=${result.filed} closed=${result.closed}`);
      });
    } catch (err) {
      logger.error(`[call-prepay-choice] tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // EVERY 10 MIN — a call that BOOKED a pest visit while the customer had an open estimate (GATE_CALL_PHONE_YES_ACCEPT,
  // checked each tick): files ONE admin card so the office accepts the estimate, closes the cards that stopped being
  // true, and rings the office's bell and phones for the open ones (call-phone-yes-bell.js). It accepts nothing and sends
  // a customer nothing. See server/services/call-phone-yes-accept.js.
  cron.schedule('9,19,29,39,49,59 * * * *', async () => {
    if (!require('../config/feature-gates').callPhoneYesAcceptLive()) return;
    try {
      await runExclusive('call-phone-yes', async () => {
        const result = await require('./call-phone-yes-accept').runCallPhoneYesSweep();
        if (result.filed > 0 || result.closed > 0) {
          logger.info(`[call-phone-yes] scanned=${result.scanned} filed=${result.filed} closed=${result.closed}`);
        }
      });
    } catch (err) {
      logger.error(`[call-phone-yes] tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // Call booking-miss watchdog — every 10 min (owner 2026-11-18: a visit the
  // call agent held rings about 15 minutes after the call, not 1.5-2 hours
  // later). Its minutes stay 4 min off the ingest watchdog's :07/:37 and off
  // the nightly checks' own minutes (23:20-23:32, the #3208 rule in
  // failing-jobs-check.test.js). It rings an admin bell for any call whose V2
  // extraction confirmed a concrete appointment slot that never became a
  // scheduled_services row
  // (outbound skip / v2 routing block / missing fields all park silently in
  // triage otherwise).
  // See server/services/call-booking-miss-watchdog.js.
  // =========================================================================
  cron.schedule('3,13,23,33,43,53 * * * *', async () => {
    try {
      const { runCallBookingMissWatchdog } = require('./call-booking-miss-watchdog');
      const result = await runCallBookingMissWatchdog();
      if (!result.skipped && (result.misses > 0 || result.alerted > 0)) {
        logger.warn(`[call-booking-miss] scanned=${result.scanned} misses=${result.misses} alerted=${result.alerted}`);
      }
    } catch (err) {
      logger.error(`Call booking-miss watchdog tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 6:40 AM ET — Schedule-integrity watchdog. Pages silent-loss
  // classes: upcoming recurring series with no price on any row,
  // recurring-lawn customers invisible to the Monday irrigation email,
  // prepay coverage gaps, and accepted-plan schedule gaps. (The past-dated
  // stuck-in-progress class was removed 2026-09-28 — superseded by the 7 PM
  // ET tech text about today's open visits.) 6:40, NOT later (Codex #3209
  // post-merge P2): the Monday irrigation send fires at 7:00 ET, so a
  // lawn-email gap alert after that is unactionable for the very send it
  // warns about — this tick must precede it. Still before the day's route
  // starts, so a price gap rings first. See
  // server/services/schedule-integrity-watchdog.js.
  // =========================================================================
  cron.schedule('40 6 * * *', async () => {
    try {
      const { runScheduleIntegrityWatchdog } = require('./schedule-integrity-watchdog');
      const result = await runScheduleIntegrityWatchdog();
      if (!result.skipped && (result.unpricedSeries > 0 || result.lawnEmailGaps > 0 || result.lawnGapCheckFailed || result.acceptedScheduleGaps > 0 || result.acceptedScheduleCheckFailed || result.combinedBookingCheckFailed || result.prepayCoverageGaps > 0)) {
        logger.warn(`[schedule-integrity] unpricedSeries=${result.unpricedSeries} lawnEmailGaps=${result.lawnEmailGaps}${result.lawnGapCheckFailed ? ' LAWN-GAP-CHECK-FAILED' : ''} acceptedScheduleGaps=${result.acceptedScheduleGaps}${result.acceptedScheduleCheckFailed ? ' ACCEPTED-SCHEDULE-CHECK-FAILED' : ''}${result.combinedBookingCheckFailed ? ' COMBINED-BOOKING-CHECK-FAILED' : ''} prepayCoverageGaps=${result.prepayCoverageGaps} alerted=${result.alerted}`);
      }
    } catch (err) {
      logger.error(`Schedule-integrity watchdog tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // HOURLY :25, 7 AM-8 PM ET — the combined-booking check's urgent pass: a
  // booking with a visit TODAY or TOMORROW that has no time or technician
  // rings now, not at the next 6:40 run (by then a today visit is history).
  // Catches bookings made, and technicians removed, after the daily tick, and
  // retries a failed write.
  cron.schedule('25 7-20 * * *', async () => {
    try {
      const result = await runExclusive('combined-booking-check-urgent', () =>
        require('./combined-booking-check').runCombinedBookingCheck({ urgentOnly: true }));
      if (result?.failed) logger.warn(`[combined-booking-check] urgent pass: ${result.failed} failed`);
    } catch (err) {
      logger.error(`[combined-booking-check] urgent pass failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // HOURLY :46 — Retroactive call_log→customer linking. Heals calls that
  // arrived before their customer record existed (unambiguous primary-phone
  // match only, same rule as webhook intake; idempotent). Always on
  // (GATE_CALL_LOG_RELINK retired). See server/services/call-log-relink.js.
  // =========================================================================
  cron.schedule('46 * * * *', async () => {
    try {
      const { runCallLogRelink } = require('./call-log-relink');
      const result = await runCallLogRelink();
      if (!result.skipped && result.linked > 0) {
        logger.info(`[call-relink] scanned=${result.scanned} linked=${result.linked} ambiguousOrUnmatched=${result.ambiguousOrUnmatched}`);
      }
    } catch (err) {
      logger.error(`Call-log relink tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // NIGHTLY 3:20 AM — Triage dead-letter drain. Auto-resolves provably-moot
  // open triage cards and auto-dismisses aged informational flags so the
  // triage inbox stays an exception queue instead of a landfill (~1,800
  // open vs 32 resolved when built). Owed-work cards never touched. Dark
  // behind GATE_TRIAGE_AUTO_RESOLVE. See server/services/triage-auto-resolve.js.
  // =========================================================================
  cron.schedule('20 3 * * *', async () => {
    try {
      const { runTriageAutoResolve } = require('./triage-auto-resolve');
      const result = await runTriageAutoResolve();
      if (!result.skipped && result.applied > 0) {
        logger.info(`[triage-sweep] applied=${result.applied} deferred=${result.deferred} rules=${JSON.stringify(result.counts)}`);
      }
    } catch (err) {
      logger.error(`Triage auto-resolve tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // DAILY 5:10 AM ET — Email division area-intel recompute: the current
  // month every tick, and the previous month (a) on EVERY tick through
  // ET day EMAIL_AREA_INTEL_LATE_ARRIVAL_LAST_DAY (10) of the new month,
  // and (b) after that, on every tick until one run for it has succeeded
  // (persisted marker below). (a) is the late-arrival window: the
  // completion flow backfills service_records with an EARLIER
  // service_date (complete-scheduled-service.js isBackfillCompletion), so
  // a prior-month closeout recorded after the 1st must still reach that
  // month's aggregate — the first successful run is not final until the
  // window closes. Records backfilled after day 10 into a closed month are
  // a known, bounded miss. (b) keeps the catch-up for a missed window: a
  // gate enabled on day 11+ or a string of failed ticks still recomputes
  // the previous month once. computeAreaIntel replaces the whole month
  // atomically, so repeating a month is idempotent, not a double-count.
  // Dark behind GATE_EMAIL_AREA_INTEL (emailAreaIntelLive) — unset returns
  // immediately. No caller sends anything. See
  // server/services/email-division/area-intel.js.
  const EMAIL_AREA_INTEL_PREV_MONTH_KEY = 'email_area_intel_previous_month_computed';
  const EMAIL_AREA_INTEL_LATE_ARRIVAL_LAST_DAY = 10;
  cron.schedule('10 5 * * *', async () => {
    const { emailAreaIntelLive } = require('../config/feature-gates');
    if (!emailAreaIntelLive()) return;
    try {
      const { computeAreaIntel } = require('./email-division/area-intel');
      const { etMonthStart, etParts } = require('../utils/datetime-et');
      await runExclusive('email-area-intel-recompute', async () => {
        const now = new Date();
        const result = await computeAreaIntel({ month: now });
        logger.info(`[email-area-intel] recomputed ${result.month}: ${result.citiesProcessed} cities`);
        // etMonthStart's offset resolves the TRUE previous calendar month on
        // any day of the current month (a plain "now minus 1 day" only
        // works on day 1 itself). The marker records the last previous-
        // month value actually recomputed; a mismatch (unset, or still
        // naming an earlier month) means that catch-up has not succeeded
        // yet, so this tick retries it — and only writes the marker AFTER
        // computeAreaIntel resolves, so a failed run leaves it unset and
        // the very next tick tries again. Inside the late-arrival window
        // the previous month is recomputed regardless of the marker.
        const prevMonthStr = etMonthStart(now, -1);
        const day = etParts(now).day;
        const inLateArrivalWindow = day <= EMAIL_AREA_INTEL_LATE_ARRIVAL_LAST_DAY;
        const marker = await db('system_settings').where({ key: EMAIL_AREA_INTEL_PREV_MONTH_KEY }).first('value');
        const markerCurrent = marker?.value === prevMonthStr;
        if (inLateArrivalWindow || !markerCurrent) {
          const prevResult = await computeAreaIntel({ month: new Date(`${prevMonthStr}T12:00:00Z`) });
          logger.info(`[email-area-intel] recomputed ${prevResult.month} (previous month): ${prevResult.citiesProcessed} cities`);
        }
        // The marker means "the FINAL late-arrival recompute succeeded": it is
        // written only on or after the window's last day, so a recompute that
        // fails on day 10 is retried on day 11 instead of being taken as
        // final by an earlier in-window success (codex round 7 P2).
        if (!markerCurrent && day >= EMAIL_AREA_INTEL_LATE_ARRIVAL_LAST_DAY) {
          await db('system_settings').insert({
            key: EMAIL_AREA_INTEL_PREV_MONTH_KEY, value: prevMonthStr, category: 'email_area_intel',
            description: 'Previous month whose final (day 10 or later) email_area_intel_monthly recompute succeeded; the daily tick retries until this matches.',
            updated_at: new Date(),
          }).onConflict('key').merge();
        }
      });
    } catch (err) {
      logger.error(`Email area-intel recompute tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // DAILY 7:33 AM ET — Gmail Postmaster Tools v2 deliverability & spam-rate
  // monitor (read-only, $0 Google API). Gracefully no-ops until the
  // postmaster.traffic.readonly OAuth scope is granted. See
  // server/services/email/postmaster-tools.js.
  cron.schedule('33 7 * * *', async () => {
    try {
      const result = await runExclusive('postmaster-tools-daily', () =>
        require('./email/postmaster-tools').runDailyPostmasterCheck());
      if (result && !result.skipped && (result.alerted > 0 || result.closed > 0)) {
        logger.info(`[postmaster-tools] daily check: checked=${result.checked} alerted=${result.alerted} closed=${result.closed}`);
      }
    } catch (err) {
      logger.error(`[postmaster-tools] daily check tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // WEEKLY Tuesday 7:42 AM ET — Google Business Profile "Book Online" link & UTM
  // audit (strictly read-only GET, $0 Google Place Actions API). Raises a
  // needs-you bell per location on missing/drift and auto-closes on recovery.
  // See server/services/gbp-place-actions-audit.js.
  cron.schedule('42 7 * * 2', async () => {
    try {
      const result = await runExclusive('gbp-place-actions-weekly', () =>
        require('./gbp-place-actions-audit').runWeeklyGbpPlaceActionsAudit());
      if (result && !result.skipped && (result.alerted > 0 || result.closed > 0)) {
        logger.info(`[gbp-place-actions-audit] weekly check: total=${result.summary?.total || 0} alerted=${result.alerted} closed=${result.closed}`);
      }
    } catch (err) {
      logger.error(`[gbp-place-actions-audit] weekly check tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 6:20 AM ET — Google Ads offline conversion adjustments (retractions
  // for void/refunded invoices or disqualified leads; restatements for
  // invoice value changes >= $0.50). Gated behind
  // GATE_GOOGLE_ADS_CONVERSION_ADJUSTMENTS (dark by default).
  // =========================================================================
  cron.schedule('20 6 * * *', async () => {
    const { isGoogleAdsConversionAdjustmentsLive } = require('../config/feature-gates');
    if (typeof isGoogleAdsConversionAdjustmentsLive !== 'function' || !isGoogleAdsConversionAdjustmentsLive()) {
      return;
    }
    try {
      const result = await runExclusive(
        'google-ads-conversion-adjustments-daily',
        () => require('./ads/conversion-adjustments-sync').runDailyConversionAdjustmentsSync(),
      );
      if (result && !result.skipped && result.count > 0) {
        logger.info(`[google-conversion-adjustments] daily sync: count=${result.count} applied=${result.appliedCount} failed=${result.failedCount} stamped=${result.stampedCount}`);
      }
    } catch (err) {
      logger.error(`[google-conversion-adjustments] daily sync tick failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });

  // =========================================================================
  // DAILY 2:35 AM ET — Nightly GL subledger sync (45-day rolling window).
  // Self-gated on accountingGlLive(). Never modifies unreviewed bank rows.
  // =========================================================================
  const runAccountingNightlyGlSyncTick = () => runExclusive('accounting-nightly-gl-sync', async () => {
    const res = await require('./accounting/nightly-sync-and-packet').runNightlyGlSync();
    if (!res?.skipped) logger.info(`[accounting-nightly-gl-sync] ${JSON.stringify({ fromDate: res.fromDate, toDate: res.toDate })}`);
  }).catch((err) => logger.error(`[accounting-nightly-gl-sync] failed: ${err.message}`));
  cron.schedule('35 2 * * *', runAccountingNightlyGlSyncTick, { timezone: 'America/New_York' });
  registerDeployKillRetry('accounting-nightly-gl-sync', runAccountingNightlyGlSyncTick);

  // =========================================================================
  // MONTHLY, 1st at 7:22 AM ET — Prior-month close packet bell (P&L accrual &
  // cash, FL DR-15 sales tax, Stripe clearing 1050 check, unreviewed bank count).
  // Self-gated on accountingGlLive(); minute 22 unused elsewhere at 7 AM.
  // =========================================================================
  const runMonthlyClosePacketTick = () => runExclusive('accounting-monthly-close-packet', async () => {
    const res = await require('./accounting/nightly-sync-and-packet').runMonthlyClosePacket();
    if (!res?.skipped) logger.info(`[accounting-monthly-close-packet] ${res.packet.month} exceptions=${res.packet.exceptions.length}`);
  }).catch((err) => logger.error(`[accounting-monthly-close-packet] failed: ${err.message}`));
  cron.schedule('22 7 1 * *', runMonthlyClosePacketTick, { timezone: 'America/New_York' });
  registerDeployKillRetry('accounting-monthly-close-packet', runMonthlyClosePacketTick);

  // =========================================================================
  // MONTHLY, 1st at 7:27 AM ET — Read-only truck GPS vs planned-minutes drift
  // check ($0, zero customer comms). Minute 27 unused elsewhere at 7 AM.
  // =========================================================================
  const runMonthlyServiceTimeGpsTick = () => runExclusive('service-time-gps-monthly', async () => {
    const res = await require('./scheduling/service-time-gps-check').runMonthlyServiceTimeGpsCheck();
    logger.info(`[service-time-gps-monthly] ${JSON.stringify(res)}`);
  }).catch((err) => logger.error(`[service-time-gps-monthly] failed: ${err.message}`));
  cron.schedule('27 7 1 * *', runMonthlyServiceTimeGpsTick, { timezone: 'America/New_York' });
  registerDeployKillRetry('service-time-gps-monthly', runMonthlyServiceTimeGpsTick);

  // EVERY DAY at 6:05 PM ET — alert office if any completed free Waves Assessment
  // finished today with no sent quote ($0, zero customer comms).
  const runAssessmentUnquotedTick = () => runExclusive('assessment-unquoted-alarm', () => (
    require('./assessment-unquoted-alarm').runAssessmentUnquotedAlarm()
  )).catch((err) => logger.error(`[assessment-unquoted-alarm] failed: ${err.message}`));
  cron.schedule('5 18 * * *', runAssessmentUnquotedTick, { timezone: 'America/New_York' });
  registerDeployKillRetry('assessment-unquoted-alarm', runAssessmentUnquotedTick);

  // EVERY DAY at 6:15 PM ET — queue internal office follow-up check-in after
  // a recurring customer's first visit with a new technician ($0, zero customer comms).
  const runTechHandoffCheckinTick = () => runExclusive('tech-handoff-checkin', () => (
    require('./tech-handoff-checkin').runTechHandoffCheckin()
  )).catch((err) => logger.error(`[tech-handoff-checkin] failed: ${err.message}`));
  cron.schedule('15 18 * * *', runTechHandoffCheckinTick, { timezone: 'America/New_York' });
  registerDeployKillRetry('tech-handoff-checkin', runTechHandoffCheckinTick);

  // FRIDAYS 6:15 AM ET — Zero-tech-work full-auto inventory estimator (runs
  // 15 min before the 6:30 AM ET Mac SiteOne runner; shadow-only when
  // GATE_FULL_AUTO_INVENTORY is off, live Taurus SC + Crosscheck Plus when on).
  const runAutoInventoryShadowTick = () => runExclusive('auto-inventory-shadow', () => (
    require('./procurement/auto-inventory-shadow').runAutoInventoryShadowSweep()
  )).catch((err) => logger.error(`[auto-inventory-shadow] failed: ${err.message}`));
  cron.schedule('15 6 * * 5', runAutoInventoryShadowTick, { timezone: 'America/New_York' });
  registerDeployKillRetry('auto-inventory-shadow', runAutoInventoryShadowTick);

  logger.info('Scheduled jobs initialized');
}

// Banking sync is a passive Stripe→DB mirror with no customer-facing side
// effects (webhooks already handle real-time updates; this is the catch-up
// safety net). It runs UNGATED so missed payout.* events still get backfilled
// even when GATE_CRON_JOBS is off — matching the behavior of the legacy
// 15-min setInterval that previously lived in server/index.js.
function initBankingSync() {
  cron.schedule('0 8,20 * * *', async () => {
    try {
      const StripeBanking = require('./stripe-banking');
      const result = await StripeBanking.syncPayouts(50);
      logger.info(`[stripe-banking] Scheduled sync: ${result.synced} payouts`);
    } catch (err) {
      logger.error(`[stripe-banking] Scheduled sync failed: ${err.message}`);
    }
  }, { timezone: 'America/New_York' });
}

// One SMS profile-capture recovery tick. runExclusive returns
// { skipped: true, reason } WITHOUT running the sweep when it cannot acquire
// a DB connection; lease_held is a normal overlap. A lost tick is ledgered
// through the missed-tick path so job health never reads as quiet.
async function runSmsRecoveryTick({ now = Date.now() } = {}) {
  const { runSmsOperationalActions } = require('./sms-operational-actions');
  const res = await runSmsOperationalActions();
  if (res && res.skipped === true && res.reason !== 'lease_held') {
    logger.error(`[sms-operations] profile capture tick skipped (${res.reason})`);
    await recordMissedTick('sms-operational-actions', now, `tick skipped: ${res.reason}`);
  }
  return res;
}

module.exports = {
  recheckScheduledSmsAmounts,
  amountsStaleNote,
  initScheduledJobs,
  runSmsRecoveryTick,
  initBankingSync,
  purposeForScheduledMessageType,
  resolveScheduledRecipient,
  canReplayBillingWithoutPhone,
  scheduledDepositReceiptAllowed,
  classifyDepositReplayFallback,
  holdFinalReviewUncertainty,
  shouldLogInventoryAgentSummary,
  recoverStaleScheduledSmsClaims,
  claimDueScheduledSms,
  runContentRegistryMaintenance,
  runAutonomousOpportunityMining,
  parseListEnv,
  parsePositiveEnvInt,
  claimDueScheduledEstimates,
  recoverStaleScheduledEstimateClaims,
  markScheduledEstimateSendFailure,
};
