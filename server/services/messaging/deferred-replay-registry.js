/**
 * Deferred-replay registry — the single home for what happens around a
 * quiet-hours-deferred SMS when the scheduled-SMS executor replays it.
 *
 * Every send path that requeues a held text (QUIET_HOURS_HOLD →
 * sms_log status 'scheduled') registers its entry_point here with up to
 * five hooks, and the executor consults the registry generically:
 *
 *   recheck(claimMeta)   — BEFORE dispatch: is this message still valid?
 *                          The world moves overnight — estimates get
 *                          accepted, invoices paid, visits cancelled, leads
 *                          advance — and replaying a stale message texts a
 *                          customer about a state that no longer exists.
 *                          Returns { eligible:false, reason } to suppress,
 *                          { eligible:false, retryable:true } to hold for a
 *                          bounded re-check (used when the state READ
 *                          failed — fail closed, never send unverified),
 *                          or { eligible:true }.
 *   smsHandoff(claimMeta, dispatch) — the canonical sender's locked handoff:
 *                          the entry re-authorizes and claims its dispatch,
 *                          then runs `dispatch(trx)` while those rows are
 *                          still held, so nothing can change under the
 *                          provider request.
 *   providerPreSendCheck(claimMeta) — returns the replay's predicate at the
 *                          TRUE provider boundary: twilio.js runs it after
 *                          every other await (the executor's own work, the
 *                          pipeline's fresh checks), immediately before its
 *                          request, on the connection it holds.
 *   providerHandoff(claimMeta, dispatch) / billingEmailPreSendCheck(claimMeta, ctx)
 *                          — the invoice-delivery pair the canonical sender
 *                          already takes from an immediate invoice send
 *                          (withProviderHandoff for the Text/App provider,
 *                          billingEmailPreSendCheck under the Email
 *                          authority's lock), for a replay that must hold the
 *                          same invoice lock through its provider request.
 *   dispatch(claimMeta) — replace the frozen-body replay with a fresh,
 *                          guarded canonical send. It must return the same
 *                          canonical send outcome as the default dispatcher;
 *                          its outcome or error is final, with no fallback to
 *                          the frozen queued body.
 *   finalize(claimMeta, ctx) — AFTER the provider accepts: the state
 *                          transitions the immediate path would have run
 *                          inline (invoice draft→sent, review delivered
 *                          mark, lead contacted stamp, claim settlement).
 *                          Idempotent by contract — entries listed in
 *                          DURABLE_FINALIZE_ENTRY_POINTS get the
 *                          finalize_pending stamp + finalize_only bounded
 *                          retry rail, so a crash between settlement and
 *                          finalization is always recovered.
 *   onTerminal(claimMeta) — when the replay is terminally blocked: undo or
 *                          hand off the obligation (release a once-ever
 *                          claim, arm a fallback sender, flip a status back
 *                          into an admin retry lane).
 *
 * Adding a new deferral site = one registry entry; the executor needs no
 * new branches. Every hook is best-effort from the executor's perspective
 * (a throwing recheck is treated as retryable-ineligible; finalize
 * failures ride the durable retry rail; onTerminal failures only log).
 *
 * DRAIN-ONLY entries (owner rulings 2026-08-29): customer-action entry
 * points (see CUSTOMER_ACTION_ENTRY_POINTS in validators/send-window.js)
 * are now exempt from the send window, and their enqueue sites were
 * removed — estimate_extension_deferred, lead_webhook_auto_reply_deferred,
 * customer_service_request_deferred, estimate_accept_onetime_booking_deferred,
 * public_quote_booking_sms_deferred, lead_response_auto_reply_deferred,
 * referrals_v2_invite_deferred, referrals_legacy_invite_deferred and
 * referral_engine_invite_deferred no longer gain new rows. Their entries
 * stay to replay rows queued before the ruling deployed; they can be
 * deleted once prod's scheduled backlog has drained.
 * (stripe_webhook_billing_deferred is NOT drain-only: machine-initiated
 * payment notices — autopay ACH failures, no-show fees — stay behind the
 * window and still enqueue there; only customer-initiated ones send at
 * night via the customerInitiated marker.)
 */

const db = require('../../models/db');
const logger = require('../logger');
const { dateOnlyString } = require('../../utils/date-only');
const { SCHEDULED_SMS_MAX_ATTEMPTS } = require('./scheduled-sms-limits');
const { isNonCustomerContract } = require('../../config/contract-third-party');

// Sequence-ending states a customer REPLY produces — 'completed' is the
// final step's own natural advance (it marks completed right after queueing
// its held SMS) and must NOT suppress that queued final message.
const CANCELLATION_REPLY_END_STATES = new Set(['converted', 'escalated', 'cancelled', 'stopped']);

const CONTRACT_TERMINAL_STATUSES = new Set(['signed', 'cancelled', 'voided', 'expired']);

// New enqueues stamp customer_id in the metadata; legacy scheduled rows
// predate the stamp, so fall back to the invoice's own customer.
async function resolveFollowupCustomerId(meta) {
  if (meta.customer_id) return meta.customer_id;
  if (!meta.invoice_id) return null;
  const inv = await db('invoices').where({ id: meta.invoice_id }).first('customer_id');
  return inv?.customer_id || null;
}

const failClosed = (label, id, err) => {
  logger.warn(`[deferred-replay] ${label} recheck failed for ${id} (holding for retry): ${err.message}`);
  return { eligible: false, reason: 'recheck-failed', retryable: true };
};

// recruiting_comms_deferred#recheck's three phases (each returns a
// { eligible: false, reason } refusal, or null to continue). Split out so
// the eligibility read (with its optional row lock), the ledger-history
// supersession check, and the booking-version check each carry a single
// named responsibility instead of one function doing all three.

// Application eligibility: loads the application (FOR UPDATE when `lock` is
// set — smsHandoff's locked re-check holds the row from here through the
// provider request) and confirms it is missing or in a status this stage
// can still act on.
async function checkRecruitingApplicationEligibility(meta, conn, lock) {
  if (!meta.job_application_id) return { refusal: { eligible: false, reason: 'application-missing' } };
  let appQuery = conn('job_applications').where({ id: meta.job_application_id });
  if (lock) appQuery = appQuery.forUpdate();
  const app = await appQuery
    .first('id', 'status', 'interview_token', 'interview_at', 'interview_mode', 'interview_booked_at', 'comms_history');
  if (!app) return { refusal: { eligible: false, reason: 'application-missing' } };
  const status = String(app.status || '');
  if (!['new', 'reviewed', 'interview', 'offer'].includes(status)) {
    return { refusal: { eligible: false, reason: `application-${status || 'unknown'}` } };
  }
  return { app };
}

// A deferred invoice-followup SMS that was a bank-verification re-nudge
// (invoice-followups mdPending), not an overdue reminder.
function followupReplayIsVerification(meta) {
  return meta?.original_message_type === 'bank_verification_incomplete' || meta?.billingDeliveryCategory === 'payment_issue';
}

async function followupReplayCollectibleAndUnblocked(meta) {
  const collectible = await invoiceStillCollectible(meta);
  if (collectible?.eligible === false) return collectible;
  if (!meta?.invoice_id || followupReplayIsVerification(meta)) return null;
  const pay = await require('../autopay-invoice-hold').activeSendBlockerAtDispatch(meta.invoice_id, db);
  if (pay.ok) return null;
  return {
    eligible: false,
    reason: pay.code === 'INVOICE_NOT_COLLECTIBLE' ? 'invoice-not-collectible' : 'invoice-payment-blocked',
    ...(pay.retryable ? { retryable: true } : {}),
  };
}

// Stage supersession: for the interview stages only, the application must
// still be at 'interview', and this queued attempt must not have been
// superseded by a newer attempt of the same stage in the ledger (Codex r7
// P2) or by a token that changed since this row was queued.
function checkRecruitingStageSupersession(meta, app, stage) {
  if (stage === 'application_received') return checkReceiptSupersession(meta, app);
  if (stage === 'offer_sent') return checkOfferSupersession(meta, app);
  if (stage !== 'interview_invite' && stage !== 'interview_confirmation') return null;
  const status = String(app.status || '');
  if (status !== 'interview') return { eligible: false, reason: `application-${status}` };
  const history = Array.isArray(app.comms_history) ? app.comms_history : [];
  const mineIdx = history.findIndex((e) => e && e.id === meta.ledger_entry_id);
  // Append position is the total order (Codex r23 P2): appendCommsHistory is
  // one atomic jsonb append per attempt, so a resend appended in the same
  // millisecond as this claim still sits AFTER it — a timestamp compare
  // would miss it. 'pending' counts too (Codex r14 P2): an immediate resend
  // sits at 'pending' while it runs the validators, and its own boundary
  // check only looks for attempts newer than ITSELF — so this claimed row
  // must yield to it, or both would reach Twilio.
  const newer = mineIdx >= 0 && history.slice(mineIdx + 1).some((e) => e && e.channel === 'sms' && e.stage === stage
    && ['pending', 'handoff', 'sent', 'uncertain', 'deferred'].includes(e.outcome));
  if (newer) return { eligible: false, reason: 'superseded-by-newer-attempt' };
  // A queued "pick a time" invite is moot once the applicant has booked
  // (Codex r24 P2) — e.g. the email leg let them book overnight before the
  // SMS window opened — or once a confirmation for that booking is already
  // live after it in the ledger.
  if (stage === 'interview_invite') {
    if (app.interview_booked_at) return { eligible: false, reason: 'interview-already-booked' };
    const confirmed = mineIdx >= 0 && history.slice(mineIdx + 1).some((e) => e && e.channel === 'sms' && e.stage === 'interview_confirmation'
      && ['pending', 'handoff', 'sent', 'uncertain', 'deferred'].includes(e.outcome));
    if (confirmed) return { eligible: false, reason: 'superseded-by-confirmation' };
  }
  if (!meta.interview_token || app.interview_token !== meta.interview_token) {
    return { eligible: false, reason: 'interview-token-changed' };
  }
  return null;
}

// A queued job-offer text (GATE_JOB_OFFERS): the application must still sit at 'offer', and no newer attempt of
// this stage may be live in the ledger. The offer row itself is checked by checkRecruitingOfferOpen.
function checkOfferSupersession(meta, app) {
  const status = String(app.status || '');
  if (status !== 'offer') return { eligible: false, reason: `application-${status}` };
  const history = Array.isArray(app.comms_history) ? app.comms_history : [];
  const mineIdx = history.findIndex((e) => e && e.id === meta.ledger_entry_id);
  const newer = mineIdx >= 0 && history.slice(mineIdx + 1).some((e) => e && e.channel === 'sms' && e.stage === 'offer_sent'
    && ['pending', 'handoff', 'sent', 'uncertain', 'deferred'].includes(e.outcome));
  return newer ? { eligible: false, reason: 'superseded-by-newer-attempt' } : null;
}

// The real links of offer links pasted into another held text (an owner reply), in order, read from their offer rows
// now (recruiting-comms pinPastedOfferLinks pinned them at queue time). The owner's words go out as written, so the
// offer's status does not matter here; a row that is gone or whose link changed refuses the text.
async function pastedOfferLinkTokens(refs, conn) {
  const ids = [...new Set(refs.map((r) => r && r.job_offer_id).filter(Boolean))];
  const rows = ids.length ? await conn('job_offers').whereIn('id', ids).select('id', 'token') : [];
  const tokenOf = new Map(rows.map((r) => [r.id, r.token]));
  const tokens = refs.map((r) => tokenOf.get(r && r.job_offer_id) || null);
  const intact = tokens.every((t, i) => t && require('crypto').createHash('sha256').update(String(t)).digest('hex') === refs[i].token_hash);
  return intact ? tokens : null;
}

// The offer a held text pins must still be the sent, unexpired one with the same link. Returns a refusal, or
// { ok: true, token } for an offer that is still open.
async function checkRecruitingOfferOpen(meta, conn, lock) {
  if (!meta.job_offer_id || !meta.offer_token_hash) return { eligible: false, reason: 'offer-missing' };
  let query = conn('job_offers').where({ id: meta.job_offer_id });
  if (lock) query = query.forUpdate();
  const offer = await query.first('status', 'token', 'expires_at');
  if (!offer) return { eligible: false, reason: 'offer-missing' };
  if (offer.status !== 'sent') return { eligible: false, reason: `offer-${offer.status}` };
  if (require('crypto').createHash('sha256').update(String(offer.token || '')).digest('hex') !== meta.offer_token_hash) return { eligible: false, reason: 'offer-token-changed' };
  if (offer.expires_at && Date.now() > new Date(offer.expires_at).getTime()) return { eligible: false, reason: 'offer-expired' };
  return { ok: true, token: offer.token };
}

// A queued application receipt ("we received your application")
// is stale once the owner has moved on: the application advanced past the
// review stages, or a LATER stage/owner text is already live in the ledger
// (Codex #4623 r17). Either way the applicant must not get the older
// acknowledgment after the newer message.
const LIVE_SMS_OUTCOMES = ['pending', 'handoff', 'sent', 'uncertain', 'deferred'];
function checkReceiptSupersession(meta, app) {
  const status = String(app.status || '');
  if (status !== 'new' && status !== 'reviewed') return { eligible: false, reason: `application-advanced-${status}` };
  const history = Array.isArray(app.comms_history) ? app.comms_history : [];
  const mine = history.find((e) => e && e.id === meta.ledger_entry_id);
  const mineAt = mine ? Date.parse(mine.at || '') : NaN;
  const later = history.some((e) => e && e.id !== meta.ledger_entry_id && e.channel === 'sms' && e.stage !== 'application_received'
    && LIVE_SMS_OUTCOMES.includes(e.outcome) && Number.isFinite(mineAt) && Date.parse(e.at || '') > mineAt);
  return later ? { eligible: false, reason: 'superseded-by-later-stage' } : null;
}

// Booking version: interview_confirmation only — the queued copy names a
// specific pinned time and mode, so a rebook to a different time, or the
// same time under a different mode (phone ↔ in person), makes it stale.
function checkRecruitingBookingVersion(meta, app, stage) {
  if (stage !== 'interview_confirmation') return null;
  const pinned = meta.interview_at ? new Date(meta.interview_at).toISOString() : null;
  const current = app.interview_at ? new Date(app.interview_at).toISOString() : null;
  if (!pinned || pinned !== current) return { eligible: false, reason: 'interview-rebooked' };
  if ((meta.interview_mode || null) !== (app.interview_mode || null)) return { eligible: false, reason: 'interview-mode-changed' };
  return null;
}

// A dispute-hold withhold that could not queue its invoice onto the
// scheduled-invoice sender: a durable office alert (best-effort itself - a
// failed alert is logged, and the caller still retries the queue write).
async function raiseHeldInvoiceQueueAlert({ invoiceId, customerId, error }) {
  try {
    await require('../dispatch-alerts').createAlert({
      type: 'collection_hold_invoice_queue_failed',
      severity: 'warn',
      payload: {
        invoiceId: String(invoiceId),
        customerId: customerId ? String(customerId) : null,
        error: String(error?.message || error).slice(0, 300),
        action: 'A dispute hold withheld this invoice\'s pay link but the invoice could not be queued to send once the hold ends. Send it from the invoice page after the hold is released.',
      },
    });
  } catch (alertErr) {
    logger.error(`[deferred-replay] office alert for the un-queued held invoice ${invoiceId} also failed: ${alertErr.message}`);
  }
}

// A completion replay that died terminally (attempt cap, terminal block) while
// the customer's dispute hold stands and its invoice is still an unqueued
// draft: the replay's own strip-and-queue never landed (a persistent queue
// write failure walks the row to the cap), so nothing will ever send that
// invoice after the hold is released. Raise the same durable office alert the
// other queue-failure exits raise, once per invoice (the terminal hook can
// re-run from the sweep). Never throws - the hook's own restore must not fail
// because an alert could not be written.
async function alertHeldInvoiceNeverQueued(meta) {
  try {
    if (!meta.invoice_id || !meta.pay_url) return;
    const inv = await db('invoices').where({ id: meta.invoice_id }).first('id', 'status', 'customer_id', 'payer_id');
    if (!inv || inv.status !== 'draft' || inv.payer_id) return;
    const customerId = meta.customer_id || inv.customer_id;
    if (!await require('../collections/collection-hold').shouldWithholdPayLink(customerId)) return;
    const open = await db('dispatch_alerts').where({ type: 'collection_hold_invoice_queue_failed' })
      .whereNull('resolved_at').whereRaw("payload->>'invoiceId' = ?", [String(inv.id)]).first('id');
    if (open) return;
    await raiseHeldInvoiceQueueAlert({
      invoiceId: inv.id, customerId,
      error: new Error('the deferred completion text ran out of attempts before its invoice could be queued behind the dispute hold'),
    });
  } catch (err) {
    logger.error(`[deferred-replay] could not check/alert the never-queued held invoice ${meta.invoice_id || 'unknown'}: ${err.message}`);
  }
}

// A deferred decline notice that died terminally (attempt cap after failed hold
// lookups, or any terminal block): when the completion text was disabled or
// already handled it was the invoice's ONLY pay-link delivery, and
// terminalDeferredDeclineNotice only resets the record's notice status, so the
// invoice would stay an unqueued draft forever. Hand it to the scheduled-invoice
// sender (queueHeldInvoiceForSender is guarded to an unpaid, unsent, self-pay
// draft; the sender then applies its own live dispute-hold check, consent and
// suppression rules, so this is safe with a hold standing). A queue failure
// raises the collection_hold_invoice_queue_failed office alert (once per
// invoice) and rethrows so the terminal sweep retries the hook.
async function queueInvoiceOfDeadDeclineNotice(meta) {
  if (!meta.invoice_id) return;
  try {
    // The queue write AND the completion's `invoiceSenderOwnsPayLinkFor` ownership marker land in ONE
    // transaction (handOverHeldInvoiceToSender, the same pairing every completion hand-over uses): a
    // retried closeout then sees the sender owns the pay link and goes report-only instead of
    // texting a second one (Codex #5424 r15 P1).
    await require('../dispatch-completion-deferred').handOverHeldInvoiceToSender({
      invoiceId: meta.invoice_id, serviceRecordId: meta.service_record_id || null,
      // the deferred sms_log row carries the one-time re-arm grant for a recordless hand-over (Codex #5459 r6 P2)
      smsLogId: meta.deferred_sms_log_id || null,
    });
  } catch (err) {
    try {
      const open = await db('dispatch_alerts').where({ type: 'collection_hold_invoice_queue_failed' })
        .whereNull('resolved_at').whereRaw("payload->>'invoiceId' = ?", [String(meta.invoice_id)]).first('id');
      if (!open) await raiseHeldInvoiceQueueAlert({ invoiceId: meta.invoice_id, customerId: meta.customer_id, error: err });
    } catch (alertErr) {
      logger.error(`[deferred-replay] could not check/raise the queue-failure alert for invoice ${meta.invoice_id}: ${alertErr.message}`);
    }
    throw err;
  }
}

// A delayed pay-link text/email queued BEFORE a customer's collections dispute
// hold was placed must wait, not send, while it stands (owner ruling
// 2026-09-30). A recheck answer with a named retry time: the scheduler
// reschedules to it and REFUNDS the claimed attempt, so a hold that outlasts the
// bounded ladder never terminates the row - it sends after the release. Fail
// closed: an unanswerable lookup waits the same way. Null = no hold.
//
// A row queued for a notice the customer's OWN action produced (meta.customer_initiated === true,
// the marker the scheduler forwards to sendCustomerMessage as customerInitiated) is exempt from the
// DISPUTE part, the same way the live send boundary exempts it: the recheck must not delay it for the
// whole dispute. A fallback hold still waits.
async function disputeHoldRecheck(customerId, meta = null) {
  // The customer-initiated marker skips a plain dispute hold only; a wrong-number / wrong-party
  // fallback hold (an all-channel outreach block) still waits (Codex #5424 r13).
  const held = await require('../collections/collection-hold').messagingHeldByCollectionHold(customerId, undefined,
    { ignoreDisputeHold: Boolean(meta && meta.customer_initiated === true) });
  if (!held.held) return null;
  return {
    eligible: false,
    reason: held.reason === 'lookup_failed' ? 'collection-hold-lookup-failed' : 'collection-hold',
    retryable: true,
    retryAt: new Date(Date.now() + require('../collections/collection-hold').HOLD_DEFER_MS),
  };
}

// True when the completion's service record carries the `invoiceSenderOwnsPayLinkFor` marker for
// this text's invoice (see dispatch-completion-deferred markInvoiceSenderOwnsPayLink).
async function completionInvoiceOwnedBySender(meta, database = db) {
  const row = await database('service_records').where({ id: meta.service_record_id })
    .whereRaw("COALESCE(structured_notes::jsonb, '{}'::jsonb) ->> 'invoiceSenderOwnsPayLinkFor' = ?", [String(meta.invoice_id)])
    .first('id');
  return Boolean(row);
}

async function hasDeferredCardCrossCallHold(svc, meta) {
  if (!svc?.customer_id || !require('../../config/feature-gates').unifiedCardAddTriggerLive()) return false;
  let actualPhone = meta.to_phone || null;
  if (meta.refresh_customer_phone === true) {
    const liveCust = await db('customers').where({ id: svc.customer_id }).first('phone');
    if (liveCust?.phone) actualPhone = liveCust.phone;
  }
  return require('../unified-card-add-sweep').hasOpenCrossCallConsentHold(db, {
    customerId: svc.customer_id,
    phone: actualPhone,
    throwOnError: true,
  });
}

async function deferredCardClaimOrRowBlockReason(svc, meta) {
  if (meta.card_claim_stamp) {
    const stampMs = new Date(meta.card_claim_stamp).getTime();
    const currentMs = svc.card_link_sent_at ? new Date(svc.card_link_sent_at).getTime() : null;
    if (currentMs !== stampMs) return 'claim-superseded';
  }
  if (!meta.card_row_token) return null;
  const row = await db('appointment_card_requests').where({ scheduled_service_id: meta.scheduled_service_id, token: meta.card_row_token }).first('status', 'stripe_setup_intent_id');
  if (!row) return 'card-row-missing';
  return (String(row.status) !== 'pending' || row.stripe_setup_intent_id) ? 'card-captured' : null;
}

async function deferredCardCustomerBlockReason(svc, meta) {
  if (!svc.customer_id) return null;
  if (meta.customer_id && String(meta.customer_id) !== String(svc.customer_id)) return 'customer-changed';
  const exemption = await require('../appointment-card-request').resolveExemption({ customerId: svc.customer_id, scheduledServiceId: meta.scheduled_service_id });
  if (exemption?.exempt) return `exempt:${exemption.reason || 'policy'}`;
  if (meta.returning_onetime_card_ask === true) {
    const blocked = await require('../returning-onetime-card-ask').recheckReturningOneTimeLive(db, { ...svc, id: meta.scheduled_service_id });
    if (blocked) return `returning:${blocked}`;
  }
  return (await hasDeferredCardCrossCallHold(svc, meta)) ? 'cross-call-consent-hold' : null;
}

const REGISTRY = {
  billing_retry_email_deferred: {
    // Email-only replay: the row is queued without a phone on purpose, so
    // the executor's recipient gate must not read its blank phone as a
    // failed lookup (codex #4803 r5).
    replayWithoutPhone: true,
    async dispatch(meta) {
      return require('../billing-retry-email-obligation').replayPaymentRetryNotice(meta);
    },
  },
  lawn_assessment_notification_deferred: {
    async recheck(meta) {
      // The durable descriptor carries the customer identity. Reuse
      // the dispatcher's live service-complete preferences so a quiet window
      // that extends past 08:00 waits on the scheduler's named retry rail,
      // while a later opt-out remains a terminal suppression.
      const { deferredNotificationStillWanted } = require('../notification-dispatcher');
      return deferredNotificationStillWanted('service_complete', meta.customer_id || null);
    },
    async dispatch(meta) {
      return require('../lawn-visit-delivery').replayDeferredNotification(meta);
    },
  },
  request_app_deferred: {
    async recheck(meta) {
      try {
        const request = await require('../request-app-notifications')
          .loadEligibleRequest(meta.customer_id, meta.service_request_id, meta.request_status, meta.request_status_version);
        return request ? { eligible: true } : { eligible: false, reason: 'request-unavailable-or-updated' };
      } catch (err) { return failClosed('request-app', meta.service_request_id, err); }
    },
  },
  estimate_follow_up_deferred: {
    // The follow-up always queues its estimate id (estimate-follow-up.js). A row
    // without one has nothing to check acceptance, expiry or checkout against,
    // so it never sends: a final no in both hooks.
    async recheck(meta) {
      if (!meta.estimate_id) return { eligible: false, reason: 'estimate-missing' };
      const { deferredFollowupStillEligible } = require('../estimate-follow-up');
      return deferredFollowupStillEligible(meta.estimate_id, { stage: meta.followup_stage, quotedExpiresAt: meta.quoted_expires_at });
    },
    // The final check again at the true provider boundary: the customer can
    // accept or reach the card step after the recheck passed, while the
    // executor and the pipeline do their own work. Checkout in progress is a
    // timed wait (nextAllowedAt): the executor refunds the attempt and waits
    // (scheduler.js TIMED_WAIT_HOLDS). An accepted, closed or
    // opened-unopened-reminder estimate is a terminal refusal.
    providerPreSendCheck(meta) {
      return async () => {
        if (!meta.estimate_id) return { ok: false, code: 'ESTIMATE_NOT_SENDABLE', reason: 'estimate-missing' };
        const { followupTextProviderCheck } = require('../estimate-follow-up');
        return followupTextProviderCheck(meta.estimate_id, { stage: meta.followup_stage, quotedExpiresAt: meta.quoted_expires_at });
      };
    },
  },

  estimate_extension_deferred: {
    async recheck(meta) {
      // The refreshed-link text is moot once the estimate goes terminal
      // overnight (accepted/declined/expired/converted) — the same
      // safetyGate the follow-up engine uses.
      if (!meta.estimate_id) return { eligible: true };
      const { deferredFollowupStillEligible } = require('../estimate-follow-up');
      const eligible = await deferredFollowupStillEligible(meta.estimate_id);
      if (eligible?.eligible === false) return eligible;
      // Expiry pin (codex r26): the frozen body names the FIRST grant's
      // "{new_expiry}"/"{days_added}". An admin re-extension before 08:00
      // moves expires_at again (and sends its own immediate confirmation),
      // so a mismatch means this copy is obsolete — suppress rather than
      // contradict the newer grant. Legacy rows without the stamp keep the
      // safetyGate-only behavior; a read failure holds the row (fail
      // closed), never "can't verify → send".
      if (meta.granted_expires_at) {
        try {
          const est = await db('estimates').where({ id: meta.estimate_id }).first('expires_at');
          if (!est) return { eligible: false, reason: 'estimate-missing' };
          const live = est.expires_at ? new Date(est.expires_at).getTime() : null;
          const granted = new Date(meta.granted_expires_at).getTime();
          if (live === null || Number.isNaN(granted) || live !== granted) {
            return { eligible: false, reason: 'extension-superseded' };
          }
        } catch (err) {
          return failClosed('estimate-extension', meta.estimate_id, err);
        }
      }
      return { eligible: true };
    },
  },

  invoice_send_deferred: {
    // The row's own recipient is only ever the SMS/App sub-leg's — the
    // replay re-enters the canonical billing router (billingDeliveryCategory
    // 'invoice'), which already falls back to the customer's explicit
    // Email/App selection with no phone, exactly like an immediate send.
    // A queued row for a phone-less customer's pending App leg (invoice.js
    // sendViaSMS, Codex round-3 P1 #4963) is queued blank on purpose
    // (requires_registered_dispatch marks that intent) — the executor's
    // recipient gate must not read the blank phone as a failed lookup and
    // park the row on the bounded retry-then-blocked ladder forever.
    replayWithoutPhone: true,
    // Pass-through: a phone-less row is marked requires_registered_dispatch,
    // which dispatchDeferredReplay refuses without a registered hook. Every
    // row still replays through the executor's default dispatch.
    //
    // Pre-push audit P1 #A: billingDispatchOutcome (billing-channel-
    // routing.js) deliberately lets an unfinished TEXT leg outrank an
    // earlier acceptance (Email accepted, Text still retrying reports
    // Text's own pending state as the representative outcome) but has no
    // equivalent for the reverse — Email retryable, TEXT accepted — so it
    // reports the WHOLE fan-out sent:true/accepted. Passed straight
    // through, dispatchScheduledSms would mark the sole replay row 'sent'
    // and the scheduler would finalize it, permanently dropping the Email
    // obligation. partialFanoutReplayOutcome inspects the fan-out's own
    // channelResults and overrides only that exact overshadow shape.
    async dispatch(meta, defaultDispatch) {
      return partialFanoutReplayOutcome(meta, await defaultDispatch());
    },
    async recheck(meta) {
      return invoiceStillCollectible(meta);
    },
    // The recheck above reads the invoice before recipient resolution and
    // provider preparation, so a void, payment or Bill-To change can commit
    // after it (Codex r5 P1 on #4963). Each leg re-runs the invoice checks at
    // its own provider boundary, under the invoice lock the immediate send
    // holds: Text/App (and a plain queued text) inside the invoice handoff,
    // Email under the Email authority's lock on the same row.
    providerHandoff: (meta, dispatch) => require('../invoice').withDeferredInvoiceProviderHandoff(meta, dispatch),
    billingEmailPreSendCheck: (meta, ctx) => require('../invoice').checkDeferredInvoiceEmailDelivery(meta, ctx),
    async finalize(meta) {
      const { finalizeDeferredCompletionSend } = require('../dispatch-completion-deferred');
      const result = await finalizeDeferredCompletionSend(meta);
      // A partial_fanout_retry row (invoice.js's queuePendingChannelReplay)
      // carries neither mark_invoice_delivery nor bundled_review_request_id/
      // etc, so the call above is a no-op for it — finalizeDeferredCompletionSend
      // only stamps SMS-only invoice delivery for the WRAPPER's own
      // pre-existing completion-send rows (mark_invoice_delivery===true,
      // always sms:true). Stamp from DURABLE evidence instead (Codex r4-C,
      // r5 P1 #1+#2 pre-push audit) — never the scheduler's own transient
      // dispatch result: a finalize_only retry re-invokes this hook with no
      // dispatch result at all (only providerMessageId), so a ctx-based
      // stamp would silently no-op on that retry path. Both durable checks
      // below key off this row's own persisted identity (invoice_id,
      // notificationEventKey), so recomputing them on any retry is
      // idempotent by construction — no successor chain, no attempt count,
      // nothing to lose between attempts.
      if (meta.partial_fanout_retry !== true || !meta.invoice_id) return result;
      return stampPartialFanoutDeliveryDurably(meta);
    },
    durableFinalize: true,
  },

  invoice_followup_deferred: {
    async recheck(meta) {
      const blocked = await followupReplayCollectibleAndUnblocked(meta);
      if (blocked) return blocked;
      // A dispute hold placed after this reminder queued: wait, send after
      // release (the customer is resolved once and reused below).
      let followupCustomerId;
      try {
        followupCustomerId = await resolveFollowupCustomerId(meta);
        const holdWait = followupCustomerId ? await disputeHoldRecheck(followupCustomerId, meta) : null;
        if (holdWait) return holdWait;
      } catch (err) {
        return failClosed('invoice-followup-hold', meta.invoice_id, err);
      }
      // Collections policy re-consult at ACTUAL delivery time (codex
      // 2026-08-14 P1): a do_not_text/collection_hold flag or a live
      // conversation landing during the quiet-hours hold must suppress the
      // replay — the enqueue-time verdict is stale by morning. Gate off ⇒
      // the guard permits without consulting (byte-identical). A denial is
      // a terminal suppress, not a retry hold: the sequence's next touch
      // re-evaluates fresh (same shape as the rendered_amount suppress).
      const gateOn = process.env.GATE_COLLECTIONS_POLICY === 'true';
      // Legacy scheduled rows predate both the policy wiring and the
      // reservation key; gate off + keyless = zero extra reads,
      // byte-identical replay.
      if (!gateOn && !meta.ledger_reservation_key) return { eligible: true };
      try {
        const customerId = followupCustomerId;
        if (!customerId) return { eligible: false, reason: 'customer-unresolved' };
        if (gateOn) {
          const { collectionsChannelPermitted } = require('../collections/rail-guard');
          const permitted = await collectionsChannelPermitted({
            customerId,
            invoiceId: meta.invoice_id,
            channel: 'sms',
            purpose: 'late_payment',
            logTag: 'invoice-followup-replay',
          });
          if (!permitted) return { eligible: false, reason: 'collections-policy-denied' };
        }
        // RESERVE-THEN-SEND (codex 2026-08-14 P1 ×2): the delivery-time
        // ledger row is written BEFORE dispatch — a ledger outage holds the
        // replay exactly like every other record-then-send rail — and it is
        // KEYED to the enqueue-minted reservation key, so a recheck retry
        // reuses the standing row instead of double-counting the frequency
        // window. Reservation runs gate-independent: the ledger is
        // always-on by design. The row's occurred_at is reservation time
        // (immediately before dispatch), which is what the 24h window must
        // key off — the original blocked-attempt row keeps its send_failed
        // stamp and blocked timestamp.
        if (meta.ledger_reservation_key) {
          const ContactLedger = require('../collections/contact-ledger');
          await ContactLedger.recordContact({
            customerId,
            channel: 'sms',
            purpose: 'late_payment',
            invoiceIds: meta.invoice_id ? [meta.invoice_id] : [],
            source: 'invoice_followup_replay',
            idempotencyKey: `followup-replay:${meta.ledger_reservation_key}`,
            metadata: {
              followup_sequence_id: meta.followup_sequence_id || null,
              original_block_code: meta.original_block_code || null,
              replay: true,
              // The touch this leg belongs to, so spacing groups it with its
              // delivered email sibling (Codex #5189 r6).
              ...(meta.notificationEventKey ? { notificationEventKey: meta.notificationEventKey } : {}),
              // Spacing evidence skips a verification re-nudge (Codex #5189 r7).
              ...(followupReplayIsVerification(meta) ? { verification_renudge: true } : {}),
            },
          });
        }
      } catch (err) {
        return failClosed('invoice-followup-policy', meta.invoice_id, err);
      }
      return { eligible: true };
    },
    async finalize(meta) {
      const ContactLedger = require('../collections/contact-ledger');
      if (meta.ledger_reservation_key) {
        // The reservation already stands from recheck — stamp it delivered
        // (best-effort; an unstamped reserved row only over-suppresses).
        await ContactLedger.markDelivered(`followup-replay:${meta.ledger_reservation_key}`);
        return;
      }
      // Legacy keyless rows never reserved — record at delivery so the 24h
      // window keys off the real send, not the enqueue-time blocked
      // attempt. durableFinalize retries a failed insert until it lands.
      const customerId = await resolveFollowupCustomerId(meta);
      if (!customerId) {
        logger.warn(`[deferred-replay] invoice-followup replay delivered but customer unresolved for invoice ${meta.invoice_id} — ledger row skipped`);
        return;
      }
      await ContactLedger.recordContact({
        customerId,
        channel: 'sms',
        purpose: 'late_payment',
        invoiceIds: meta.invoice_id ? [meta.invoice_id] : [],
        source: 'invoice_followup_replay',
        metadata: {
          followup_sequence_id: meta.followup_sequence_id || null,
          original_block_code: meta.original_block_code || null,
          replay: true,
          ...(meta.notificationEventKey ? { notificationEventKey: meta.notificationEventKey } : {}),
          ...(followupReplayIsVerification(meta) ? { verification_renudge: true } : {}),
        },
      });
    },
    providerPreSendCheck(meta) {
      if (!meta?.invoice_id || followupReplayIsVerification(meta)) return undefined;
      return ({ dbi, database } = {}) => require('../autopay-invoice-hold').activeSendBlockerAtDispatch(
        meta.invoice_id,
        (dbi?.isTransaction ? dbi : null) || database || db,
      );
    },
    durableFinalize: true,
  },

  visit_summary_deferred: {
    recheck: (meta) => require('../visit-completion-summary').recheckDeferredSummarySms(meta),
    smsHandoff: (meta, dispatch) => require('../visit-completion-summary').beginDeferredSummarySms(meta, dispatch),
    finalize: (meta) => require('../visit-completion-summary').finalizeDeferredSummarySms(meta),
    onTerminal: (meta) => require('../visit-completion-summary').terminalDeferredSummarySms(meta),
    durableFinalize: true,
  },

  post_visit_followup: {
    recheck: (meta) => require('../post-visit-followup').recheckPostVisitFollowup(meta),
    async dispatch(meta, defaultDispatch) {
      const overrides = meta?.recipient_role === 'service_contact' ? { identityTrustLevel: 'service_contact_authorized' } : undefined;
      const res = await defaultDispatch(overrides);
      return res && res.deliveryOutcome === 'uncertain' ? { ...res, retryable: false } : res;
    },
    providerPreSendCheck: (meta) => async () => {
      const verdict = await require('../post-visit-followup').recheckPostVisitFollowup(meta);
      if (!verdict || verdict.eligible !== false) return { ok: true };
      return { ok: false, retryable: verdict.retryable === true, code: 'POST_VISIT_FOLLOWUP_STALE', reason: verdict.reason || 'stale', ...(verdict.retryAt ? { nextAllowedAt: verdict.retryAt } : {}) };
    },
  },

  dispatch_completion_deferred: {
    async recheck(meta) {
      // Most completion replays carry no pay link at all (report-only,
      // already-paid completions) — cheap no-op before any DB read.
      if (!meta.invoice_id || !meta.pay_url) return { eligible: true };
      // A dispute hold that landed after this text was frozen (owner ruling
      // 2026-09-30): the report still goes, the pay link does not. Fail
      // closed - shouldWithholdPayLink answers true when its lookup fails.
      // Checked BEFORE invoice collectibility.
      // A hold-LOOKUP (or customer-resolution) failure is not a confirmed hold: strip is one-way, so a
      // DB hiccup on the first attempt must not permanently drop a pay link
      // the customer is entitled to. Hold the row for the rail's bounded
      // 15-minute retry (fresh read each time) and fail closed to a strip
      // only on the last attempt - never a pay link sent unverified.
      const holdReader = require('../collections/collection-hold');
      try {
        // The scheduler enriches meta.customer_id from sms_log.customer_id; a
        // row with neither must not read as "no hold" - resolve the customer
        // from the invoice the pay link belongs to.
        // The scheduled-invoice SENDER already owns this invoice's pay link once a completion
        // attempt handed it over (the service-record marker handOverInvoiceToSender /
        // persistStrippedPayLink write in the SAME transaction as the queue write). A frozen
        // link-bearing text that survived a crash between the hand-over and its own terminal
        // update (or a retried closeout) must go report-only whether or not the hold has since
        // been released: the sender sends the one pay link (Codex #5424 r13). No hand-over here -
        // the sender already owns it.
        if (meta.service_record_id && await completionInvoiceOwnedBySender(meta)) {
          return { eligible: true, stripPayLink: true, reason: 'invoice-sender-owns-pay-link' };
        }
        const holdCustomerId = meta.customer_id || await resolveFollowupCustomerId(meta);
        // ANY active hold (dispute or wrong-number / wrong-party fallback) withholds the link.
        if (await holdReader.customerHasActiveMessagingHoldChecked(holdCustomerId)) {
          return { eligible: true, stripPayLink: true, reason: 'collections-dispute-hold' };
        }
      } catch (err) {
        const attempts = Number(meta.scheduled_sms_attempts) || 1;
        if (attempts < SCHEDULED_SMS_MAX_ATTEMPTS) {
          logger.warn(`[deferred-replay] completion hold recheck failed for customer ${meta.customer_id || 'unknown'} (attempt ${attempts}/${SCHEDULED_SMS_MAX_ATTEMPTS}, holding for retry): ${err.message}`);
          return { eligible: false, reason: 'hold-recheck-failed', retryable: true };
        }
        logger.warn(`[deferred-replay] completion hold recheck still failing for customer ${meta.customer_id || 'unknown'} at the attempt cap - sending report-only: ${err.message}`);
        return { eligible: true, stripPayLink: true, reason: 'collections-dispute-hold' };
      }
      const collectible = await invoiceStillCollectible(meta);
      if (collectible?.eligible === false) {
        // A transient read failure (DB outage mid-recheck) is NOT a
        // confirmed fact about the invoice — invoiceStillCollectible's own
        // failClosed reports it as { eligible: false, reason:
        // 'recheck-failed', retryable: true } specifically so the
        // scheduler's bounded 15-minute retry ladder holds the row and
        // tries again with a fresh read. Promoting it to stripPayLink here
        // (round-9's original bug, #4634 round-10 P1) would strip a pay
        // link that is still perfectly valid on nothing more than a
        // hiccup, and do so permanently — the strip is one-way, there is
        // no re-check on a later successful attempt. Return it unchanged.
        if (collectible.retryable === true) return collectible;
        const reason = collectible.reason || '';
        // Owner ruling on Codex round 8 #4634: settlement must never
        // cancel this entry point outright — cancelling drops the WHOLE
        // completion/report text (not just the stale pay link), strands
        // service_records.structured_notes.completionSmsStatus at
        // 'deferred' forever (the completion dedupe treats that as an
        // owned send — see complete-scheduled-service.js), and never
        // re-arms a bundled review ask (onTerminal is what does that, and
        // a direct sms_log cancel outside the executor's own terminal flip
        // never stamps terminal_pending, so onTerminal never runs). The
        // customer's report still has every reason to go out; only the
        // pay-link sentence is now asking for money the invoice no longer
        // owes. That is true for a CONFIRMED terminal/payer-owned/
        // withdrawn invoice — never for every ineligible reason
        // invoiceStillCollectible can return, so each is decided by name
        // rather than treated as one bucket:
        //   - invoice-terminal:* / payer-billed / payer-billed-withdrawn:
        //     the invoice itself is confirmed dead or reassigned — the pay
        //     link is definitely stale. Strip it.
        //   - invoice-missing: the row is gone outright — the pay link
        //     cannot possibly resolve. Same as terminal: strip it.
        //   - sequence-stopped / amount-changed (and any future reason):
        //     neither is "this exact pay link is stale" — sequence-stopped
        //     is a live stop signal (reply/opt-out) on the invoice's
        //     follow-up sequence, and amount-changed means the frozen body
        //     may be quoting the WRONG balance, not just a dead link.
        //     Stripping the link and sending the rest would still hand the
        //     customer a report with a wrong-amount narrative. Suppress
        //     the whole replay through the normal eligible:false path
        //     instead — same terminal handling (blocked status + the
        //     review-ask fallback) confirmed-dead invoices used to get
        //     before the round-8 ruling carved those out above.
        if (
          reason.startsWith('invoice-terminal:')
          || reason === 'payer-billed'
          || reason === 'payer-billed-withdrawn'
          || reason === 'invoice-missing'
        ) {
          // Strip just that line at actual delivery time instead — the
          // scheduler applies `stripPayLink` to the frozen body before
          // dispatch and clears `mark_invoice_delivery` so finalize below
          // does not mark a pay link delivered that never sent.
          return { eligible: true, stripPayLink: true, reason };
        }
        return { eligible: false, reason };
      }
      return { eligible: true };
    },
    async finalize(meta, ctx = {}) {
      const { finalizeDeferredCompletionSend } = require('../dispatch-completion-deferred');
      const ReviewService = require('../review-request');
      // The replay's channel: the first pass knows it; a finalize-only retry
      // reads it from the accepted provider id (a Twilio SID = a text).
      const channel = ReviewService.heldReportReplayChannel({ channel: ctx.channel, providerMessageId: ctx.providerMessageId || meta.provider_message_id });
      // A finalize-only retry carries the delivery time markScheduledSmsSent
      // stored (sms_log.created_at); the first pass runs at delivery.
      const deliveredAt = ctx.deliveredAt || undefined;
      const result = await finalizeDeferredCompletionSend(meta, { retry: ctx.retry === true, channel, deliveredAt });
      // When the held report went out as a TEXT, its review ask is re-planned
      // to 10 minutes after it. Idempotent; never throws, never changes this
      // finalize's outcome.
      await ReviewService.pullAskAfterHeldReport(meta.service_record_id, { channel, deliveredAt });
      return result;
    },
    async onTerminal(meta) {
      // Reset the record's 'deferred' status to 'failed' FIRST — the
      // completion dedupe treats 'deferred' as an owned obligation, so a
      // dead replay must hand the send back to the next completion attempt
      // (same restore the decline-notice entry runs). A transient restore
      // failure is captured (not swallowed) and rethrown AFTER the review
      // fallback arms: a hook that reported success on a failed restore
      // would clear terminal_pending and strand the record at 'deferred'
      // forever — the bounded terminal sweep must retry the restore.
      const { terminalDeferredCompletionSend } = require('../dispatch-completion-deferred');
      let restoreErr = null;
      try {
        await terminalDeferredCompletionSend(meta);
      } catch (err) {
        restoreErr = err;
        logger.warn(`[deferred-replay] completion terminal status restore failed for record ${meta.service_record_id || 'unknown'} — will retry via terminal sweep: ${err.message}`);
      }
      await alertHeldInvoiceNeverQueued(meta);
      // The completion text (and the bundled review link inside it) will
      // never deliver — arm the standalone review sender. Armed ONLY here,
      // never on a timer, so it can't race a still-retryable replay.
      // Idempotent, so a restore-retry re-run re-arms harmlessly.
      if (meta.bundled_review_request_id) {
        const ReviewService = require('../review-request');
        await ReviewService.markInlineRetryable(
          meta.bundled_review_request_id,
          new Date(Date.now() + 5 * 60 * 1000),
        );
        logger.info(`[deferred-replay] completion terminally blocked — standalone review fallback armed for ${meta.bundled_review_request_id}`);
      }
      if (restoreErr) throw restoreErr;
    },
    durableFinalize: true,
  },

  autopay_completion_decline_deferred: {
    async recheck(meta) {
      // The decline notice carries an amount + pay link for a SPECIFIC
      // failed charge — suppress once the invoice went terminal overnight
      // (customer paid through another rail, admin voided) or moved onto a
      // third-party payer (the AP contact owns collection, and billing
      // texts must never reach the homeowner on payer-billed invoices).
      // This IS the sole collectibility guard for this entry point (round
      // 9 #4634): settlement no longer cancels a scheduled row of this type
      // directly — a direct cancel bypasses this file's own onTerminal
      // (below), which is what restores paymentFailedNoticeStatus off
      // 'deferred' and is required for the completion resume dedupe to ever
      // retry the notice. isTerminalInvoice already covers 'prepaid', so a
      // zero-due settlement lands here (this recheck runs BEFORE dispatch,
      // suppresses, and the executor's own terminal-block path runs
      // onTerminal correctly) instead of via a settlement-side cancel.
      try {
        if (!meta.invoice_id) return { eligible: true };
        const { isTerminalInvoice } = require('../invoice-followups');
        const inv = await db('invoices').where({ id: meta.invoice_id }).first();
        if (!inv) return { eligible: false, reason: 'invoice-missing' };
        if (isTerminalInvoice(inv)) return { eligible: false, reason: `invoice-terminal:${inv.status}` };
        if (inv.payer_id) return { eligible: false, reason: 'payer-billed' };
        // A combined-visit invoice WITHDRAWN to a payer keeps a collectible
        // status and a NULL payer_id — the move lives only in its stamp
        // (local audit) — so a notice queued before the Bill-To change would
        // still reach the homeowner about debt the payer now owes.
        if (require('../invoice-helpers').invoiceWithdrawnFromCustomer(inv)) {
          return { eligible: false, reason: 'payer-billed-withdrawn' };
        }
        // A dispute hold that landed after this notice was queued (owner
        // ruling 2026-09-30): the customer was told all billing follow-up is
        // on hold, and the notice IS a pay-link billing text - suppress it
        // whole (terminalDeferredDeclineNotice restores the record's status;
        // the completion route re-arms nothing while the hold stands). A
        // lookup failure throws the coded refusal into failClosed below:
        // retryable, then suppressed at the attempt cap.
        if (await require('../collections/collection-hold').customerHasActiveMessagingHoldChecked(meta.customer_id || inv.customer_id)) {
          // The suppressed notice was the invoice's only pay-link delivery:
          // queue the invoice onto the scheduled-invoice sender (owner ruling
          // 2026-09-30). The sender defers it while the hold stands and sends
          // it on the first tick after the release. The suppression is
          // terminal, so a queue write that fails must not be swallowed:
          // raise a durable office alert and rethrow into failClosed (retried
          // on the bounded ladder before the notice is suppressed for good).
          try {
            await require('../collections/collection-hold').queueHeldInvoiceForSender(inv.id);
          } catch (queueErr) {
            await raiseHeldInvoiceQueueAlert({ invoiceId: inv.id, customerId: meta.customer_id || inv.customer_id, error: queueErr });
            throw queueErr;
          }
          return { eligible: false, reason: 'collections-dispute-hold' };
        }
        return { eligible: true };
      } catch (err) {
        return failClosed('decline-notice', meta.invoice_id, err);
      }
    },
    async finalize(meta) {
      const { finalizeDeferredDeclineNotice } = require('../dispatch-completion-deferred');
      return finalizeDeferredDeclineNotice(meta);
    },
    async onTerminal(meta) {
      const { terminalDeferredDeclineNotice } = require('../dispatch-completion-deferred');
      // Restore the record's status FIRST, then hand the invoice to the sender;
      // whichever fails is rethrown after the other ran so the terminal sweep
      // retries the hook without losing either half.
      let restoreErr = null;
      try {
        await terminalDeferredDeclineNotice(meta);
      } catch (err) {
        restoreErr = err;
      }
      await queueInvoiceOfDeadDeclineNotice(meta);
      if (restoreErr) throw restoreErr;
    },
    durableFinalize: true,
  },

  lead_webhook_auto_reply_deferred: {
    async recheck(meta) {
      // The intake menu opens the state machine; if the lead independently
      // texted in overnight, the inbound handler already advanced
      // lead_intake_status past 'awaiting_service' — replaying the opening
      // question would restart a live conversation with stale instructions.
      try {
        const customerId = meta.customer_id;
        if (!customerId) return { eligible: true };
        const customer = await db('customers').where({ id: customerId }).first('lead_intake_status');
        if (!customer) return { eligible: false, reason: 'customer-missing' };
        if (customer.lead_intake_status && customer.lead_intake_status !== 'awaiting_service') {
          return { eligible: false, reason: `intake-advanced:${customer.lead_intake_status}` };
        }
        return { eligible: true };
      } catch (err) {
        return failClosed('lead-menu', meta.customer_id, err);
      }
    },
    async finalize(meta, ctx = {}) {
      // Settle the once-ever claim: a real provider sid stamps it (this
      // phone got its one menu); anything else releases the null-sid claim
      // so a later form submission re-arms.
      if (!meta.lead_auto_reply_phone_digits) return { ok: true };
      const sid = String(ctx.providerMessageId || '');
      if (/^(SM|MM)/.test(sid)) {
        await db('lead_auto_reply_sends')
          .where({ phone_digits: meta.lead_auto_reply_phone_digits })
          .whereNull('twilio_sid')
          .update({ twilio_sid: sid });
      } else {
        await db('lead_auto_reply_sends')
          .where({ phone_digits: meta.lead_auto_reply_phone_digits })
          .whereNull('twilio_sid')
          .del();
      }
      return { ok: true };
    },
    async onTerminal(meta) {
      // Release the once-ever claim so this phone's NEXT form submission
      // can re-arm — a null-sid claim would suppress the menu forever.
      if (!meta.lead_auto_reply_phone_digits) return;
      await db('lead_auto_reply_sends')
        .where({ phone_digits: meta.lead_auto_reply_phone_digits })
        .whereNull('twilio_sid')
        .del();
      // A suppressed skip (recheck) also lands here via the executor's
      // blocked write — same release semantics.
    },
    // The claim stamp/release is idempotent (whereNull twilio_sid guards) —
    // durable so a DB blip after Twilio's accept can't strand a null-SID
    // claim that suppresses every future menu for this phone.
    durableFinalize: true,
  },

  lead_response_auto_reply_deferred: {
    async recheck(meta) {
      // Mirror the immediate path's liveness gate — and suppress once the
      // lead ADVANCED overnight: an operator contact or a pipeline move
      // past the pre-contact states makes the queued opening auto-reply
      // redundant (and its finalizer's response-time stamp would record a
      // phantom first-contact).
      try {
        if (!meta.lead_id) return { eligible: true };
        const lead = await db('leads').where({ id: meta.lead_id }).whereNull('deleted_at').first('id', 'status');
        if (!lead) return { eligible: false, reason: 'lead-deleted' };
        const status = String(lead.status || '').toLowerCase();
        if (status && !['new', 'pending', 'started'].includes(status)) {
          return { eligible: false, reason: `lead-${status}` };
        }
        return { eligible: true };
      } catch (err) {
        return failClosed('lead-response', meta.lead_id, err);
      }
    },
    async finalize(meta, ctx = {}) {
      const { recordLeadAutoReplyDelivered } = require('../lead-response-tools');
      await recordLeadAutoReplyDelivered({
        leadId: meta.lead_id || null,
        customerId: ctx.customerId || null,
      });
      return { ok: true };
    },
    durableFinalize: true,
  },

  recipient_optin_deferred: {
    async recheck(meta) {
      // The ask is only valid while (a) the recipient row is still pending
      // — another save may have re-asked, or the recipient confirmed/
      // declined overnight — AND (b) the phone still occupies one of the
      // customer's live contact slots: the enqueue stamped dispatched_at,
      // which removes the row from the undispatched recovery sweep, so a
      // removed/replaced contact would otherwise still be texted the ask.
      try {
        if (!meta.optin_phone_key) return { eligible: true };
        const row = await db('recipient_optin')
          .where({ phone_key: meta.optin_phone_key, customer_id: meta.optin_customer_id || null })
          .first('status');
        if (!row) return { eligible: false, reason: 'optin-row-missing' };
        if (String(row.status) !== 'pending') return { eligible: false, reason: `optin-${row.status}` };
        if (meta.optin_customer_id) {
          const customer = await db('customers').where({ id: meta.optin_customer_id }).first();
          if (!customer) return { eligible: false, reason: 'customer-missing' };
          const { getAppointmentContacts } = require('../customer-contact');
          const digits = (v) => String(v || '').replace(/\D/g, '').slice(-10);
          const stillPresent = getAppointmentContacts(customer, {}, { skipConsentGate: true })
            .some((c) => digits(c.phone) === String(meta.optin_phone_key));
          if (!stillPresent) return { eligible: false, reason: 'contact-removed' };
        }
        // An on-site ask (#5467) is about one booked visit: it goes out only
        // while that visit is still confirmed and ahead — a visit cancelled or
        // moved off overnight leaves nobody to ask about.
        if (meta.optin_visit_id) {
          const visit = await db('scheduled_services')
            .where({ id: meta.optin_visit_id, customer_id: meta.optin_customer_id || null, status: 'confirmed' })
            .first('id');
          const { scheduledServiceApptTime } = require('../appointment-reminders');
          const at = visit ? await scheduledServiceApptTime(meta.optin_visit_id, { throwOnError: true }) : null;
          if (!(at?.getTime() > Date.now())) return { eligible: false, reason: 'optin-visit-not-live' };
        }
        return { eligible: true };
      } catch (err) {
        return failClosed('recipient-optin', meta.optin_phone_key, err);
      }
    },
    async onTerminal(meta) {
      // A suppressed/terminally-blocked ask means this recipient was never
      // asked — release the pending row to ask_failed so a future contact
      // save re-claims it instead of it blocking texts forever.
      if (!meta.optin_phone_key) return;
      await db('recipient_optin')
        .where({ phone_key: meta.optin_phone_key, customer_id: meta.optin_customer_id || null, status: 'pending' })
        .update({ status: 'ask_failed', updated_at: new Date() });
    },
  },

  billing_failure_deferred: {
    async recheck(meta) {
      try {
        const payment = await db('payments').where({ id: meta.payment_id, customer_id: meta.customer_id })
          .first();
        if (!payment || payment.status !== 'failed') return { eligible: false, reason: 'payment-no-longer-failed' };
        if (Number(payment.retry_count || 0) !== Number(meta.retry_count)) return { eligible: false, reason: 'retry-superseded' };
        const customer = await db('customers').where({ id: meta.customer_id }).first();
        if (!customer || customer.deleted_at) return { eligible: false, reason: 'customer-unavailable' };
        const { loadRetryContext, classifyFailedPaymentRetry, DISPOSITIONS, REASONS } = require('../retry-collectibility');
        const ctx = loadRetryContext();
        const resolution = await classifyFailedPaymentRetry({ payment, customer, ctx });
        if (ctx.lookupWarnings.length) throw new Error('Payment resolution lookup unavailable');
        // A failed row can remain after another payment or prepay settled its
        // obligation. Reuse the billing sweep's resolution rules. Disabled or
        // paused Auto Pay still needs this notice; those are not settlements.
        if ([DISPOSITIONS.SUPERSEDE_BY_COLLECTOR, DISPOSITIONS.SELF_SUPERSEDE].includes(resolution.disposition)) {
          return { eligible: false, reason: resolution.reason };
        }
        // An OPEN stamped dues invoice bills the obligation month (the retry
        // sweep leaves the row armed but does not charge it): a failed-payment
        // notice would ask for the same month twice.
        if (resolution.reason === REASONS.DUES_INVOICE_OPEN) {
          return { eligible: false, reason: resolution.reason };
        }
        // The failure notice carries the pay link: wait out a dispute hold.
        const holdWait = await disputeHoldRecheck(meta.customer_id, meta);
        if (holdWait) return holdWait;
        return { eligible: true };
      } catch (err) {
        return failClosed('billing-failure', meta.payment_id, err);
      }
    },
  },

  // A receipt replay (billing-cron.js's payment_receipt hold branch) —
  // eligible only while the underlying charge is still the settled payment
  // the frozen "you were charged $X" copy describes. 'paid' is the only
  // settled value the payments status enum carries (initial_schema.js +
  // 20260610000002_payments_status_disputed_canceled.js); a refund,
  // chargeback, void, or any other non-'paid' status overnight means the
  // receipt would misstate money the customer no longer owes or was given
  // back — suppress rather than replay it.
  billing_receipt_deferred: {
    // Every receipt row carries requires_registered_dispatch so a receipt
    // with no phone (Email/App only, or a phone removed while held) still
    // replays through the router instead of parking on the phone refresh.
    replayWithoutPhone: true,
    async dispatch(meta, defaultDispatch) {
      return defaultDispatch();
    },
    async recheck(meta) {
      try {
        const payment = await db('payments').where({ id: meta.payment_id, customer_id: meta.customer_id })
          .first();
        if (!payment) return { eligible: false, reason: 'payment-missing' };
        if (payment.status !== 'paid') return { eligible: false, reason: `payment-${payment.status}` };
        // StripeService.refund persists metadata.pending_refund_key before
        // calling Stripe and keeps it if the ledger update fails after the
        // money moved. Until it's reconciled the refund outcome is unknown:
        // hold the receipt and retry rather than send or drop it.
        let paymentMeta = payment.metadata || {};
        if (typeof paymentMeta === 'string') {
          // Unreadable metadata can't prove there's no refund in flight.
          try { paymentMeta = JSON.parse(paymentMeta); } catch {
            return { eligible: false, reason: 'refund-state-unreadable', retryable: true };
          }
        }
        if (paymentMeta.pending_refund_key) {
          return { eligible: false, reason: 'refund-unresolved', retryable: true };
        }
        // A partial refund keeps status 'paid' and records itself in
        // refund_amount / refund_status (stripe.js refund paths). Any refund
        // activity makes the frozen full-charge receipt wrong (Codex r1 on
        // #4951), so suppress it.
        // refund_status has no default (NULL until a refund exists) and holds
        // Stripe's refund status; a failed or canceled refund returned nothing.
        if (Number(payment.refund_amount || 0) > 0
          || ['pending', 'requires_action', 'succeeded'].includes(payment.refund_status)) {
          return { eligible: false, reason: 'payment-refunded' };
        }
        const customer = await db('customers').where({ id: meta.customer_id }).first();
        if (!customer || customer.deleted_at) return { eligible: false, reason: 'customer-unavailable' };
        return { eligible: true };
      } catch (err) {
        return failClosed('billing-receipt', meta.payment_id, err);
      }
    },
  },

  stripe_webhook_billing_deferred: {
    // A phone-less customer with an explicit Email/App billing selection
    // still gets a held ACH-failure / bank-verification notice queued here
    // (stripe-webhook.js sendBillingSms) — it stamps
    // requires_registered_dispatch so the scheduler's phone-required retry
    // rail (canReplayBillingWithoutPhone, services/scheduler.js) lets the
    // row through instead of retrying toward a phone that will never
    // resolve. A phone-bearing row never carries that stamp and keeps
    // refreshing/retrying its phone exactly as before.
    replayWithoutPhone: true,
    async recheck(meta) {
      // An ACH failure / action-required notice queued at night can resolve
      // before 8:00 AM (the customer retried and the success webhook
      // updated the invoice) — a frozen failure message must not follow a
      // successful payment. Suppress when the linked invoice went terminal
      // (paid/prepaid/void). Setup-verification failure notices carry no
      // invoice, so their staleness signal is the customer's CURRENT bank
      // state: setup_intent.succeeded flips the saved method's ach_status
      // to 'verified' (and removed methods are hard-deleted), so any
      // verified bank row means the customer fixed it overnight and
      // "bank verification failed" would contradict the portal. Other
      // no-invoice notices stay eligible — their copy directs to the
      // billing page, which always shows current state.
      try {
        // Escalation-stage pin (codex r27): a reusable PI failing again
        // after this row queued bumps customers.ach_failure_count and
        // queues the NEXT stage's notice — replaying every queued stage at
        // 8:00 AM would text the customer the whole obsolete ladder at
        // once. Rows stamp the count they were rendered against
        // (recent_failures); a live count that moved on supersedes them,
        // and only the newest stage's row still matches. Legacy rows
        // without the stamp keep the collectibility-only behavior.
        const ACH_FAILURE_LADDER = ['ach_retry_notice', 'ach_card_fallback', 'ach_suspended'];
        if (ACH_FAILURE_LADDER.includes(meta.original_message_type)
          && meta.recent_failures != null && meta.customer_id) {
          const cust = await db('customers')
            .where({ id: meta.customer_id })
            .first('ach_failure_count');
          if (cust && Number(cust.ach_failure_count) > Number(meta.recent_failures)) {
            return { eligible: false, reason: 'ach-stage-superseded' };
          }
        }
        let invoiceId = meta.invoice_id || null;
        if (!invoiceId && meta.stripe_payment_intent_id) {
          const inv = await db('invoices')
            .where({ stripe_payment_intent_id: meta.stripe_payment_intent_id })
            .first('id');
          invoiceId = inv?.id || null;
        }
        // ACH processing acknowledgment: 'processing' is this notice's LIVE
        // state, but it sits in the shared terminal list — the generic
        // collectibility check below would suppress EVERY replay while the
        // consumed one-shot claim blocks any other attempt. Eligible
        // exactly while the invoice still processes THIS payment intent;
        // any other state (cleared, failed-and-reset, superseded PI) has
        // its own notice and makes this one stale.
        if (invoiceId && meta.original_message_type === 'ach_payment_processing') {
          const inv = await db('invoices')
            .where({ id: invoiceId })
            .first('status', 'stripe_payment_intent_id');
          if (!inv) return { eligible: false, reason: 'invoice-missing' };
          if (String(inv.status) !== 'processing') return { eligible: false, reason: `invoice-${inv.status}` };
          if (meta.stripe_payment_intent_id && inv.stripe_payment_intent_id !== meta.stripe_payment_intent_id) {
            return { eligible: false, reason: 'pi-superseded' };
          }
          return { eligible: true };
        }
        if (!invoiceId) {
          // A notice that CARRIED a PaymentIntent but resolves to no
          // invoice is a superseded association, not an invoice-less
          // notice (codex r21): the replacement-tender flow repoints the
          // invoice onto a new PI and may have PAID it overnight, and
          // this row's whole premise is that invoice's state. Enqueue now
          // persists invoice_id, so this is the legacy/lookup-race path —
          // fail CLOSED rather than text a frozen failure notice over a
          // settled invoice. ('ach_payment_processing' returned above;
          // customer-level notices that never carried a PI are unaffected.)
          if (meta.stripe_payment_intent_id) {
            return { eligible: false, reason: 'pi-association-superseded' };
          }
          if (meta.original_message_type === 'bank_verification_failed' && meta.waves_customer_id) {
            const verified = await db('payment_methods')
              .where({ customer_id: meta.waves_customer_id })
              .whereIn('method_type', ['ach', 'us_bank_account'])
              .where({ ach_status: 'verified' })
              .first('id');
            if (verified) return { eligible: false, reason: 'bank-method-verified' };
          }
          return { eligible: true };
        }
        const collectibleVerdict = await invoiceStillCollectible({ invoice_id: invoiceId });
        if (collectibleVerdict?.eligible === false) return collectibleVerdict;
        // An ACH failure / action-required notice for this invoice points the
        // customer at paying it: wait out a collections dispute hold.
        const holdWait = await disputeHoldRecheck(meta.customer_id, meta);
        return holdWait || collectibleVerdict;
      } catch (err) {
        return failClosed('stripe-billing', meta.stripe_payment_intent_id || meta.invoice_id, err);
      }
    },
    // A pure pass-through for every row under this entry point — the vast
    // majority (phone-bearing holds) must behave exactly as if no dispatch
    // hook existed at all. This hook exists only because
    // dispatchDeferredReplay refuses a requires_registered_dispatch row
    // with no registered dispatch fn (DEFERRED_DISPATCH_UNAVAILABLE); the
    // registration itself is the auditable opt-in for phone-less replay
    // (replayWithoutPhone above). defaultDispatch already resolves `to`
    // from the row's CURRENT customer phone (resolveScheduledRecipient) —
    // null for a still-phone-less customer, which sendCustomerMessage
    // routes through the same central billing router the live send used.
    async dispatch(meta, defaultDispatch) {
      return defaultDispatch();
    },
  },

  // Applicant texts held by the send window (services/recruiting-comms.js).
  // Fail closed on every recheck: the lane's kill switch, and the
  // application version the queue row pinned — an applicant who withdrew,
  // was moved, or re-picked overnight never receives an obsolete invite or
  // confirmation. The ledger entry written before the original handoff is
  // reconciled on send / terminal block so reply classification and the
  // owner's Messages list stay truthful.
  recruiting_comms_deferred: {
    async recheck(meta, { conn = db, lock = false } = {}) {
      try {
        const stage = String(meta.stage || '');
        // The job-offer stage answers to GATE_JOB_OFFERS alone; every other recruiting stage to recruitingComms.
        if (stage === 'offer_sent') {
          if (!require('../../config/feature-gates').isEnabled('jobOffers')) return { eligible: false, reason: 'job-offers-gate-off' };
        } else if (!require('../../config/feature-gates').isEnabled('recruitingComms')) {
          return { eligible: false, reason: 'recruiting-gate-off' };
        }
        const { app, refusal } = await checkRecruitingApplicationEligibility(meta, conn, lock);
        if (refusal) return refusal;

        const supersessionRefusal = checkRecruitingStageSupersession(meta, app, stage);
        if (supersessionRefusal) return supersessionRefusal;

        const bookingRefusal = checkRecruitingBookingVersion(meta, app, stage);
        if (bookingRefusal) return bookingRefusal;

        if (stage === 'offer_sent') {
          const open = await checkRecruitingOfferOpen(meta, conn, lock);
          if (open.eligible === false) return open;
          // The queued row stores the text with the link token hidden; the replay sends the real link, read from the offer
          // row now (replayBodyFor), never from the stored body.
          return { eligible: true, offerToken: open.token };
        }
        if (Array.isArray(meta.offer_links) && meta.offer_links.length) {
          const offerTokens = await pastedOfferLinkTokens(meta.offer_links, conn);
          if (!offerTokens) return { eligible: false, reason: 'offer-link-missing' };
          return { eligible: true, offerTokens };
        }

        return { eligible: true };
      } catch (err) {
        return failClosed('recruiting-comms', meta.job_application_id, err);
      }
    },
    // The canonical sender's locked handoff (Codex r8 P1): the queued entry
    // moves to 'handoff' IMMEDIATELY before the provider request — after
    // every fresh suppression/consent check has passed — so a text blocked
    // at those checks never leaves 'handoff' evidence, while an ambiguous
    // or timed-out provider result still does.
    async smsHandoff(meta, dispatch) {
      // The LOCKED handoff (Codex r12 P1): the application row is held FOR
      // UPDATE from the eligibility read through the provider request, so an
      // admin stage change or an applicant rebook cannot commit between the
      // recheck and Twilio — it waits for this dispatch to finish and then
      // re-derives from the committed row. Same posture as the visit-summary
      // handoff (claimDispatchThroughHandoff).
      return db.transaction(async (trx) => {
        // Shared SMS phone lock BEFORE the application row (Codex r30 P1):
        // the STOP writer (applyInboundOptout) commits under the same phone
        // lock, so a late STOP serializes against this handoff instead of
        // slipping between the pipeline's suppression read and Twilio.
        if (meta.job_application_id) {
          const contact = await trx('job_applications').where({ id: meta.job_application_id }).first('contact_snapshot');
          const phone = contact && contact.contact_snapshot && contact.contact_snapshot.phone;
          if (phone) await require('../../utils/customer-comms-lock').lockSmsPhone(trx, phone);
        }
        const again = await REGISTRY.recruiting_comms_deferred.recheck(meta, { conn: trx, lock: true });
        if (!again || again.eligible === false) {
          return { sent: false, blocked: true, deliveryOutcome: 'not_sent', code: 'RECRUITING_STALE_AT_HANDOFF', reason: (again && again.reason) || 'ineligible' };
        }
        if (meta.job_application_id && meta.ledger_entry_id) {
          const { reconcileCommsHistoryEntryByOutcome } = require('../recruiting-comms');
          await reconcileCommsHistoryEntryByOutcome(meta.job_application_id, meta.ledger_entry_id, {
            deferred: { outcome: 'handoff', replay_attempted_at: new Date().toISOString() },
          }, trx);
        }
        return dispatch(trx);
      });
    },
    async finalize(meta) {
      if (!meta.job_application_id || !meta.ledger_entry_id) return { ok: true };
      const { finalizeCommsHistoryEntry } = require('../recruiting-comms');
      await finalizeCommsHistoryEntry(meta.job_application_id, meta.ledger_entry_id, {
        outcome: 'sent', code: null, finalized_at: new Date().toISOString(), sent_by: 'scheduled_sms_cron',
      });
      return { ok: true };
    },
    durableFinalize: true,
    async onTerminal(meta) {
      if (!meta.job_application_id || !meta.ledger_entry_id) return;
      // Never downgrade evidence (local audit P0): a row that was never
      // attempted ('deferred') is proven undelivered → 'blocked'; a row
      // whose attempt ended ambiguous ('handoff' left by recheck) may have
      // reached the applicant → 'uncertain', which the reply classifier
      // keeps treating as owner-only context. 'sent'/'uncertain' are left
      // as they are.
      const { reconcileCommsHistoryEntryByOutcome } = require('../recruiting-comms');
      const at = new Date().toISOString();
      await reconcileCommsHistoryEntryByOutcome(meta.job_application_id, meta.ledger_entry_id, {
        deferred: { outcome: 'blocked', code: 'deferred_terminal', finalized_at: at },
        handoff: { outcome: 'uncertain', code: 'deferred_terminal_after_attempt', finalized_at: at },
      });
      logger.info(`[deferred-replay] recruiting text for application ${meta.job_application_id} terminal — ledger reconciled without downgrading delivery evidence`);
    },
  },
  voicemail_lead_sms_deferred: {
    async recheck(meta, { conn = db } = {}) {
      // The quote link is a speed play for a fresh voicemail — a lead
      // deleted, converted, or already contacted overnight makes the 8 AM
      // bearer link stale (and possibly wrong-audience).
      try {
        // GATE_VOICEMAIL_TEXT_CALLER_ONLY: a row queued while the gate was off
        // may hold a spoken callback number and the model's own words in its
        // body. Only a row the gated sender queued (recipient = the caller ID,
        // words from our own list) may go out once the gate is on.
        if (require('../../config/feature-gates').voicemailTextCallerOnlyLive() && meta.caller_only !== true) {
          return { eligible: false, reason: 'queued-before-caller-only' };
        }
        if (meta.lead_id) {
          const lead = await conn('leads').where({ id: meta.lead_id }).whereNull('deleted_at').first('id', 'status');
          if (!lead) return { eligible: false, reason: 'lead-deleted' };
          const status = String(lead.status || '').toLowerCase();
          if (status && !['new', 'pending', 'started'].includes(status)) {
            return { eligible: false, reason: `lead-${status}` };
          }
        }
        // The same holds the immediate send ran (messaging/auto-text-holds.js):
        // a quote sent, a lead assigned, a do-not-contact or not-a-prospect
        // call, or a conversation since the voicemail stops the queued text.
        if (meta.voicemail_phone) {
          // A row queued before the originating call's id and time rode
          // along carries only its sid: resolve it, so the voicemail's own
          // call is still read by id (its text may go to a spoken callback
          // number that call's row does not carry) and still opens the
          // window.
          let originCallId = meta.call_log_id || null;
          let callAt = meta.call_created_at ? new Date(meta.call_created_at) : null;
          if ((!originCallId || !callAt) && meta.call_sid) {
            const origin = await conn('call_log').where({ twilio_call_sid: meta.call_sid }).first('id', 'created_at');
            originCallId = originCallId || origin?.id || null;
            callAt = callAt || (origin?.created_at ? new Date(origin.created_at) : null);
          }
          const { autoTextHoldReason } = require('./auto-text-holds');
          const hold = await autoTextHoldReason(meta.voicemail_phone, {
            callAt: callAt || undefined,
            originCallId,
            excludeMessageTypes: ['voicemail_quote_link'],
            dbi: conn,
          });
          if (hold) return { eligible: false, reason: hold };
        }
        return { eligible: true };
      } catch (err) {
        return failClosed('voicemail-text-back', meta.lead_id, err);
      }
    },
    // The same recheck at the true provider boundary: the executor runs
    // recheck early, then its own recipient and policy work, and the
    // pipeline its fresh contact / suppression / consent checks — a hold
    // that lands during any of those awaits (a text, a lead assigned, an
    // estimate sent, a do-not-contact correction) still stops the queued
    // text here, run by twilio.js immediately before its request. A
    // confirmed hold or stale lead is a terminal refusal (onTerminal
    // releases both claims); a read that failed (recheck fails closed as
    // retryable) stays retryable, so the executor puts the row back on its
    // bounded retry rail instead.
    providerPreSendCheck(meta) {
      return async ({ dbi } = {}) => {
        const again = await REGISTRY.voicemail_lead_sms_deferred.recheck(meta, { conn: dbi || db });
        if (again && again.eligible !== false) return { ok: true };
        const retryable = again?.retryable === true;
        return {
          ok: false,
          code: retryable ? 'VOICEMAIL_TEXT_CHECK_FAILED_AT_BOUNDARY' : 'VOICEMAIL_TEXT_STALE_AT_BOUNDARY',
          reason: (again && again.reason) || 'ineligible',
          ...(retryable ? { retryable: true } : {}),
        };
      };
    },
    async finalize(meta) {
      // Claim settlement (lead stamp 'sent' + phone-claim outcome 'sent') —
      // the helpers swallow their own DB errors by design for the inline
      // path, so check their returned success and report ok:false to ride
      // the durable finalize_only rail: a crash or transient DB failure
      // here must not strand the claims as 'scheduled' after delivery
      // (a stale 'scheduled' lead stamp also blocks the atomic re-claim
      // and misroutes the bounce handler's claimed-lead correlation).
      const { _deferredClaims } = require('../voicemail-lead-sms');
      let ok = true;
      if (meta.lead_id) {
        ok = (await _deferredClaims.stampStatus(meta.lead_id, 'sent')) && ok;
      }
      if (meta.voicemail_phone) {
        ok = (await _deferredClaims.stampPhoneClaim(meta.voicemail_phone, 'sent')) && ok;
      }
      return { ok };
    },
    durableFinalize: true,
    async onTerminal(meta) {
      // The text-back provably never delivered — release BOTH one-shot
      // claims so a repeat caller (or the suppressed-replay path) can
      // re-arm instead of the phone staying consumed with no text sent.
      // The helpers swallow their own DB errors and return false — a
      // failed release reported as success would clear terminal_pending
      // with the lead/phone permanently marked consumed, so either false
      // fails the hook onto the bounded terminal sweep (releases are
      // idempotent deletes/clears; re-running is harmless).
      const { _deferredClaims } = require('../voicemail-lead-sms');
      let ok = true;
      if (meta.lead_id) ok = (await _deferredClaims.clearLeadClaim(meta.lead_id)) && ok;
      if (meta.voicemail_phone) ok = (await _deferredClaims.releasePhoneClaim(meta.voicemail_phone)) && ok;
      if (!ok) throw new Error(`voicemail claim release incomplete for lead ${meta.lead_id || 'unknown'} — retrying via terminal sweep`);
      logger.info(`[deferred-replay] voicemail text-back for lead ${meta.lead_id || 'unknown'} terminally blocked — claims released`);
    },
  },

  customer_service_request_deferred: {
    async onTerminal(meta) {
      // Only the CANCELLATION confirmation needs a terminal fallback: the
      // route deactivated the account before queueing this text, so the
      // customer can neither receive the replay (it terminally died) nor
      // open the portal to see the request — without this hook they get no
      // confirmation at all. Ordinary request confirmations already sent
      // the "request received" email inline, and an active customer can
      // see the request in the portal.
      if (meta.is_cancellation !== true || !meta.service_request_id) return;
      const request = await db('service_requests').where({ id: meta.service_request_id }).first();
      if (!request) {
        logger.warn(`[deferred-replay] cancellation confirmation fallback skipped — service request ${meta.service_request_id} missing`);
        return;
      }
      const AccountMembershipEmail = require('../account-membership-email');
      // Idempotent by its own key (account.cancellation_received:<request id>),
      // so a double-fired terminal hook can't double-email. The sender
      // reports transient provider/template failures as {ok:false} rather
      // than throwing — treat those as hook failure so the bounded terminal
      // sweep retries (else the deactivated customer gets neither channel
      // and no retry obligation). Deterministic skips ({skipped:true}: no
      // email on file, customer missing) settle — retrying cannot fix them.
      const emailRes = await AccountMembershipEmail.sendCancellationReceived({
        customerId: meta.waves_customer_id || request.customer_id,
        request,
        // Processor outcome stamped on the scheduled row by the request
        // route; absent (pre-H0 rows) → the neutral "closing out by hand"
        // line, never a completed-cancel claim we cannot prove.
        processed: meta.cancellation_processed === true,
      });
      if (emailRes?.ok === false && emailRes?.skipped !== true) {
        throw new Error(`cancellation confirmation fallback email failed for request ${request.id}: ${emailRes?.error || 'unknown'}`);
      }
      if (emailRes?.skipped === true) {
        logger.warn(`[deferred-replay] cancellation confirmation for request ${request.id} terminally blocked — email fallback skipped (${emailRes.reason || 'unknown'}); no reachable channel`);
      } else {
        logger.info(`[deferred-replay] cancellation confirmation for request ${request.id} terminally blocked — cancellation-safe email fallback sent`);
      }
    },
  },

  appointment_card_request_deferred: {
    async recheck(meta) {
      // A bearer card link must not replay if the card was captured, a
      // newer claim took over texting, or the visit died overnight.
      try {
        if (!meta.scheduled_service_id) return { eligible: true };
        const svc = await db('scheduled_services')
          .where({ id: meta.scheduled_service_id })
          .first('id', 'status', 'card_link_sent_at', 'customer_id', 'scheduled_date', 'created_at', 'is_recurring', 'recurring_parent_id', 'recurring_pattern', 'is_callback', 'followup_included', 'estimated_price', 'service_type');
        if (!svc) return { eligible: false, reason: 'visit-missing' };
        const status = String(svc.status || '').toLowerCase();
        // The canonical request path's OWN live-status test: anything
        // outside LIVE_VISIT_STATUSES (notably 'rescheduled', the
        // pending-rebook placeholder that keeps the obsolete date/window)
        // must not replay — a send against it would carry the stale date
        // AND consume the one-text claim the re-slotted visit needs.
        // Suppression runs onTerminal, which releases the stamp-guarded
        // claim + owned pending row for a fresh later trigger.
        const { LIVE_VISIT_STATUSES } = require('../appointment-card-request');
        if (!LIVE_VISIT_STATUSES.includes(status)) {
          return { eligible: false, reason: `visit-${status}` };
        }
        // A card-capture link is a PRE-visit ask — once the appointment's
        // ET instant has passed, texting the 64-hex bearer link is wrong
        // even if the row is still 'pending' (an early visit's status often
        // lags the tech's arrival; codex r24). scheduledServiceApptTime is
        // the canonical DATE+TIME→ET composition; throwOnError so a lookup
        // blip holds the row (outer catch → retryable) instead of reading
        // as "no time → eligible". A row with no window_start falls back to
        // the calendar-day test: same-day is still a useful pre-visit ask,
        // an earlier day is not. Suppression runs onTerminal, releasing the
        // claim + owned row so the previsit backstop re-evaluates fresh.
        const { scheduledServiceApptTime } = require('../appointment-reminders');
        const apptTime = await scheduledServiceApptTime(meta.scheduled_service_id, { throwOnError: true });
        if (apptTime && Date.now() >= apptTime.getTime()) {
          return { eligible: false, reason: 'visit-started' };
        }
        if (!apptTime) {
          const ymd = svc.scheduled_date instanceof Date
            ? svc.scheduled_date.toISOString().slice(0, 10)
            : String(svc.scheduled_date || '').slice(0, 10);
          const { etDateString } = require('../../utils/datetime-et');
          if (ymd && ymd < etDateString()) return { eligible: false, reason: 'visit-past' };
        }
        const claimBlock = await deferredCardClaimOrRowBlockReason(svc, meta);
        if (claimBlock) return { eligible: false, reason: claimBlock };
        const customerBlock = await deferredCardCustomerBlockReason(svc, meta);
        if (customerBlock) return { eligible: false, reason: customerBlock };
        return { eligible: true };
      } catch (err) {
        return failClosed('card-request', meta.scheduled_service_id, err);
      }
    },
    needsSmsHandoff(meta) {
      return meta?.returning_onetime_card_ask === true;
    },
    smsHandoff(meta, dispatch) {
      const { withSmsConsentLock } = require('../../utils/customer-comms-lock');
      const targetPhone = meta.resolved_to_phone || meta.to_phone || null;
      return withSmsConsentLock(db, { phone: targetPhone, customerId: meta.customer_id }, async (trx) => {
        const svc = await trx('scheduled_services').where({ id: meta.scheduled_service_id })
          .first('id', 'status', 'card_link_sent_at', 'customer_id', 'scheduled_date', 'created_at', 'is_recurring', 'recurring_parent_id', 'recurring_pattern', 'is_callback', 'followup_included', 'estimated_price', 'service_type');
        if (!svc || !svc.customer_id || String(svc.customer_id) !== String(meta.customer_id)) {
          return { ok: false, code: 'RETURNING_CARD_ASK_INELIGIBLE', reason: 'visit-missing-or-customer-changed' };
        }
        if (meta.explicit_recipient !== true) {
          const acct = await trx('customers').where({ id: meta.customer_id }).first('phone');
          const d10 = (v) => String(v || '').replace(/\D/g, '').slice(-10);
          if (!acct || !d10(targetPhone) || d10(acct.phone) !== d10(targetPhone)) {
            return { ok: false, code: 'RETURNING_CARD_ASK_INELIGIBLE', reason: 'recipient-phone-changed', retryable: true };
          }
        }
        const blocked = await require('../returning-onetime-card-ask').recheckReturningOneTimeLive(trx, svc);
        if (blocked) return { ok: false, code: 'RETURNING_CARD_ASK_INELIGIBLE', reason: blocked };
        return dispatch(trx);
      });
    },
    async finalize(meta) {
      // The owner's both-channels rule: the replayed SMS just delivered,
      // so send the email twin now (the immediate path fires it right
      // after a confirmed SMS dispatch; the held path skipped it). Best-
      // effort by the same contract as the inline fire-and-forget — not
      // durable, and never ok:false, because an email miss must not fake
      // an undelivered SMS back onto a retry rail.
      const { sendDeferredInvitationEmailLeg } = require('../appointment-card-request');
      return sendDeferredInvitationEmailLeg(meta);
    },
    async onTerminal(meta) {
      // The link provably never delivered — release the stamp-guarded
      // one-text claim and the owned pending row so a later trigger (or
      // the previsit backstop) can retry with a fresh link.
      if (!meta.scheduled_service_id) return;
      if (meta.card_claim_stamp) {
        await db('scheduled_services')
          .where({ id: meta.scheduled_service_id, card_link_sent_at: new Date(meta.card_claim_stamp) })
          .update({ card_link_sent_at: null, updated_at: new Date() });
      }
      if (meta.card_row_token) {
        await db('appointment_card_requests')
          .where({ scheduled_service_id: meta.scheduled_service_id, status: 'pending', token: meta.card_row_token })
          .whereNull('stripe_setup_intent_id')
          .del();
      }
      logger.info(`[deferred-replay] card request for visit ${meta.scheduled_service_id} terminally blocked — claim released for retry`);
    },
  },

  estimate_accept_onetime_booking_deferred: {
    async recheck(meta) {
      // The acceptance email carried the same booking link, so the
      // customer may have booked overnight — "book your service" the next
      // morning after a live appointment exists reads broken. Suppress
      // when any non-cancelled visit already traces to this estimate.
      try {
        if (!meta.estimate_id) return { eligible: true };
        const booked = await db('scheduled_services')
          .where({ source_estimate_id: meta.estimate_id })
          .whereNotIn('status', ['cancelled', 'skipped'])
          .first('id');
        if (booked) return { eligible: false, reason: 'already-booked' };
        const est = await db('estimates').where({ id: meta.estimate_id }).first('id');
        if (!est) return { eligible: false, reason: 'estimate-missing' };
        return { eligible: true };
      } catch (err) {
        return failClosed('accept-booking', meta.estimate_id, err);
      }
    },
  },

  notification_dispatcher_deferred: {
    async recheck(meta) {
      // The dispatcher's per-type toggle, channel choice, and CUSTOMER
      // quiet hours can all change between enqueue and 8:00 AM — re-run
      // them so the replay honors exactly what the immediate dispatcher
      // would (which drops on all three without retrying).
      const { deferredNotificationStillWanted } = require('../notification-dispatcher');
      return deferredNotificationStillWanted(meta.notification_type, meta.notify_customer_id || null);
    },
  },

  public_quote_booking_sms_deferred: {
    async recheck(meta) {
      // The immediate EMAIL carried the same booking link, so the lead may
      // have booked (or been deleted) overnight — "book online" the next
      // morning after they already booked reads broken.
      try {
        if (!meta.lead_id) return { eligible: true };
        const lead = await db('leads').where({ id: meta.lead_id }).whereNull('deleted_at').first('status');
        if (!lead) return { eligible: false, reason: 'lead-missing' };
        if (['converted', 'won', 'booked'].includes(String(lead.status || '').toLowerCase())) {
          return { eligible: false, reason: `lead-${lead.status}` };
        }
        return { eligible: true };
      } catch (err) {
        return failClosed('quote-booking', meta.lead_id, err);
      }
    },
  },

  document_request_reminder_deferred: {
    async recheck(meta) {
      // A contract signed/voided/expired overnight must not be reminded.
      try {
        // The Mark accepted consumer notice (GATE_MANUAL_ACCEPT_CONSUMER_NOTICE_SEND): a text held overnight is not
        // sent once the kill switch is thrown.
        if (meta.origin_entry_point === 'manual_accept_consumer_notice'
          && !require('../../config/feature-gates').manualAcceptConsumerNoticeSendLive()) {
          return { eligible: false, reason: 'gate-off' };
        }
        if (!meta.contract_id) return { eligible: true };
        const contract = await db('customer_contracts')
          .where({ id: meta.contract_id })
          .first('status', 'signed_at', 'share_token_hash', 'recipient_type');
        if (!contract) return { eligible: false, reason: 'contract-missing' };
        if (isNonCustomerContract(contract)) {
          return { eligible: false, reason: `contract-${contract.recipient_type}` };
        }
        if (contract.signed_at || CONTRACT_TERMINAL_STATUSES.has(String(contract.status || '').toLowerCase())) {
          return { eligible: false, reason: `contract-${contract.status || 'signed'}` };
        }
        // Bearer-link rotation (codex r22): an admin re-send overnight mints
        // a new share token, so the URL frozen in this row is dead — the
        // newer delivery carries the live link, and texting the stale one
        // sends the customer to a "link not found" page. Compared only when
        // the row recorded its hash (legacy rows keep the old behavior).
        if (meta.share_token_hash && contract.share_token_hash
          && contract.share_token_hash !== meta.share_token_hash) {
          return { eligible: false, reason: 'share-token-rotated' };
        }
        return { eligible: true };
      } catch (err) {
        return failClosed('document-reminder', meta.contract_id, err);
      }
    },
  },

  cancellation_save_deferred: {
    async recheck(meta) {
      // A customer reply overnight (1 = converted, 2 = escalated,
      // CANCEL = cancelled) ends the sequence — a queued step must not
      // reopen it. 'completed' is exempt: the final step marks completed
      // right after queueing its own held SMS.
      try {
        if (!meta.sequence_id) return { eligible: true };
        const seq = await db('sms_sequences').where({ id: meta.sequence_id }).first('status');
        if (!seq) return { eligible: false, reason: 'sequence-missing' };
        if (CANCELLATION_REPLY_END_STATES.has(String(seq.status || ''))) {
          return { eligible: false, reason: `sequence-${seq.status}` };
        }
        return { eligible: true };
      } catch (err) {
        return failClosed('cancellation-save', meta.sequence_id, err);
      }
    },
  },

  // Booking-confirmation fan-out to a SECONDARY service contact whose send
  // crossed the 20:00 cutoff after the primary already delivered. The
  // queued row carries the contact's own rendered body/phone (frozen at
  // enqueue — no send-time refresh, the row belongs to the CONTACT's
  // number), so the morning replay re-runs the SAME contact resolution the
  // fan-out used: the queued phone must still occupy an authorized,
  // opted-in contact slot. A contact removed or replaced overnight would
  // otherwise receive a personalized confirmation + appointment link for a
  // household they no longer represent. The executor merges the row's
  // to_phone/customer_id into the recheck meta, so pre-fix queued rows
  // revalidate too.
  call_booking_contact_confirmation_deferred: {
    async recheck(meta) {
      const visit = await visitStillUpcoming(meta.scheduled_service_id, 'call-contact-confirmation', meta);
      if (visit.eligible === false) return visit;
      return contactSlotStillAuthorized(meta, 'call-contact-confirmation');
    },
  },

  // A reminder/confirmation/notice fan-out that PARTIALLY delivered: an
  // earlier contact was provider-accepted before the 20:00 cutoff, a later
  // contact crossed it, and the caller finalized the notice as sent — so
  // ONLY the held recipient rides the rail (safeSendAppointment queues it).
  // Same frozen-recipient + slot-revalidation contract as the call-booking
  // secondary above; 24h reminders never reach this entry (skipped at
  // enqueue per the owner's same-day ruling).
  appointment_notice_contact_deferred: {
    async recheck(meta) {
      // Which predicate applies depends on what the notice DESCRIBES
      // (codex r22). Cancellation / no-show rows name the terminal status
      // they were written for: the liveness predicate would suppress every
      // one of them (their visit is cancelled/past by definition), and a
      // visit RESTORED overnight must suppress rather than deliver a
      // frozen cancellation against a now-live appointment. Everything
      // else (confirmation, prep, reschedule) is about an upcoming visit.
      const visit = Array.isArray(meta.required_visit_statuses) && meta.required_visit_statuses.length
        ? await visitStillInStatus(meta.scheduled_service_id, meta.required_visit_statuses, 'notice-contact')
        : await visitStillUpcoming(meta.scheduled_service_id, 'notice-contact', slotPinFor(meta));
      if (visit.eligible === false) return visit;
      for (const slot of meta.linked_slots || []) {
        const linked = await linkedSlotStillTrue({ ...meta, ...slot });
        if (linked.eligible === false) return linked;
      }
      const contact = await contactSlotStillAuthorized(meta, 'notice-contact');
      if (contact.eligible === false || meta.promise_level !== 'day') return contact;
      return dayPromiseStillValid(meta);
    },
  },

  // A visit-only text (services/call-visit-recipient.js, GATE_CALL_GIVEN_VISIT_TEXTS) that the send window held: the
  // confirmation or 72 h reminder for the one visit the caller named this person on. The row belongs to that person's
  // own number and carries informational copy frozen to the visit slot, so the replay re-asks the SAME module with a
  // fresh read: the gate is still on, the visit is live and ahead in the same slot, the person is still on it and has
  // not declined since. An unreadable answer holds the row for a retry. A replay that ends without a send gives the
  // delivery claim back. The marker keeps a worker that predates this entry from sending the frozen body unchecked.
  // Early-morning / evening batch rain-out texts (services/rain-out-batch.js,
  // GATE_RAINOUT_BATCH_MOVER): held until 07:30 ET so a 6:05 AM office commit
  // never wakes customers. Rechecks that the visit is still upcoming at the
  // exact moved slot, dispatches via sendCustomerMessage once inside 07:30-20:00
  // ET with operator approval provenance, and marks the reschedule notice sent.
  rain_out_batch_deferred: {
    async recheck(meta) {
      if (!meta.scheduled_service_id) return { eligible: false, reason: 'service-missing' };
      const visit = await visitStillUpcoming(meta.scheduled_service_id, 'rain-out-batch', slotPinFor(meta));
      if (visit.eligible === false) return visit;
      if (meta.is_pick_link === true) return pickHandoffStillPending(meta.scheduled_service_id);
      const told = await require('../rain-out-together').toldByFirst(meta, db);
      if (told) return told;
      return meta.promise_level === 'day' ? dayPromiseStillValid(meta) : { eligible: true };
    },
    async dispatch(meta) {
      return require('../rain-out-batch').replayDeferredBatchSms(meta);
    },
    async finalize(meta) {
      if (!meta.scheduled_service_id || meta.is_pick_link === true) return;
      const expectSchedule = batchDeferredExpectSchedule(meta);
      if (!expectSchedule) return;
      try {
        await require('../appointment-reminders').markRescheduleNoticeSent(
          [meta.scheduled_service_id],
          { expectSchedule },
        );
        // The linked jobs the same text named, each only while it is still where the text put it.
        for (const { id, date, start } of meta.alone_body ? meta.told_members : []) {
          if (id !== meta.scheduled_service_id) await require('../appointment-reminders').markRescheduleNoticeSent([id], { expectSchedule: { date, windowStart: start } });
        }
      } catch (err) {
        logger.warn(`[deferred-replay] rain-out-batch reminder mark failed for ${meta.scheduled_service_id}: ${err.message}`);
      }
    },
  },

  visit_text_recipient_deferred: {
    // The WHOLE recheck runs inside the module's exhausted-replay guard: a read that fails at ANY step (the visit, the
    // person, the day promise) on the last attempt raises the staff bell once; earlier attempts just hold for a retry.
    recheck(meta) {
      return require('../call-visit-recipient').deferredReplayRecheck(meta, async () => {
        const visit = await visitStillUpcoming(meta.scheduled_service_id, 'visit-recipient', slotPinFor(meta));
        if (visit.eligible === false) return visit;
        try {
          const owed = await require('../call-visit-recipient').recipientStillOwedDeferred(meta);
          if (!owed) return { eligible: false, reason: 'recipient-not-owed' };
        } catch (err) {
          return failClosed('visit-recipient', meta.scheduled_service_id, err);
        }
        // A queued day-only body is only true while the day promise still stands (the same recheck as the holder's).
        return meta.promise_level === 'day' ? dayPromiseStillValid(meta) : { eligible: true };
      });
    },
    dispatch(meta, defaultDispatch) {
      return defaultDispatch();
    },
    // The same fresh read at the true provider boundary (the permission, the callback-number hold, the slot and the quoted arrival).
    providerPreSendCheck(meta) {
      return () => require('../call-visit-recipient').providerCheck({ ...meta, replay: true });
    },
    async onTerminal(meta) {
      await require('../call-visit-recipient').releaseDeferredClaim(meta);
    },
  },

  // The report text to an on-location contact (services/contact-report-text.js).
  // Same frozen-recipient contract as the
  // held contact notice above: the row belongs to the contact's phone, and
  // the recheck proves that phone is still a confirmed contact, the report is recent and a combined-stop summary is not revoked. The
  // send itself runs inside smsHandoff: the same check under the customer row
  // lock a contact save takes, held through the provider request, so a
  // contact removed or replaced either commits first (refused) or waits
  // until the provider has the request. A failed read holds the row for a
  // bounded retry (ids and an error code in the log: a query error can carry
  // the phone and the link). Rows carry requires_registered_dispatch, so a
  // worker that predates this entry refuses them instead of sending the
  // frozen body with none of these checks.
  contact_report_ready_deferred: {
    async recheck(meta, { conn } = {}) {
      try {
        return await require('../contact-report-text').recheckContactReportText(meta, { conn: conn || db });
      } catch (err) {
        logger.warn(`[deferred-replay] contact-report recheck failed for customer ${meta.customer_id || 'unknown'} (holding for retry): ${err.code || err.name || 'error'}`);
        return { eligible: false, reason: 'recheck-failed', retryable: true };
      }
    },
    // Comms lock, phone lock, then the customer row: the established order
    // (utils/customer-comms-lock.js withSmsConsentLock; lead-auto-reply.js).
    smsHandoff(meta, dispatch) {
      const { withSmsConsentLock } = require('../../utils/customer-comms-lock');
      return withSmsConsentLock(db, { phone: meta.to_phone, customerId: meta.customer_id }, async (trx) => {
        await trx('customers').where({ id: meta.customer_id }).forUpdate().first('id');
        const again = await REGISTRY.contact_report_ready_deferred.recheck(meta, { conn: trx });
        if (again && again.eligible !== false) return dispatch(trx);
        const retryable = again?.retryable === true;
        return {
          ok: false,
          code: retryable ? 'CONTACT_REPORT_CHECK_FAILED_AT_HANDOFF' : 'CONTACT_REPORT_STALE_AT_HANDOFF',
          reason: (again && again.reason) || 'ineligible',
          ...(retryable ? { retryable: true } : {}),
        };
      });
    },
    // The frozen body is the send; registering a dispatch is what lets the
    // rows demand a worker that knows this entry.
    dispatch: (_meta, defaultDispatch) => defaultDispatch(),
  },

  // The refund text (GATE_REFUND_TEXT, services/refund-text.js). Every one is sent from this rail: the recheck drops it
  // when the gate is off or the bank returned the refund. A failed read holds the row for a bounded retry.
  refund_issued_deferred: {
    async recheck(meta) {
      try {
        return await require('../refund-text').recheckRefundText(meta);
      } catch (err) {
        logger.warn(`[deferred-replay] refund-text recheck failed for payment ${meta.payment_id || 'unknown'} (holding for retry): ${err.code || err.name || 'error'}`);
        return { eligible: false, reason: 'recheck-failed', retryable: true };
      }
    },
    dispatch: (_meta, defaultDispatch) => defaultDispatch(),
  },

  // The pay link texted to a payer's AP phone (GATE_PAYER_INVOICE_SMS, services/payer-invoice-sms.js), held by the
  // send window on an automatic send (Codex #7357 P2). The row is the payer's phone, frozen; the recheck drops it when the
  // gate is off, the invoice is no longer open with a balance (paid, void, withdrawn, on a statement), the payer is
  // inactive or changed, or the AP phone changed. The dispatch never sends the frozen body: it re-runs the same checks
  // and makes the live send again (fresh link, same purpose and episode key), so the pipeline's payer identity rule, the
  // verified STOP read, the template switch and the billing text claim (one text per episode) all apply. Rows carry
  // requires_registered_dispatch, so a worker that predates this entry refuses them. A failed read holds the row for a
  // bounded retry (ids and an error code only in the log).
  payer_invoice_sms_deferred: {
    async recheck(meta) {
      try {
        return await require('../payer-invoice-sms').recheckHeldPayerText(meta);
      } catch (err) {
        logger.warn(`[deferred-replay] payer-text recheck failed for invoice ${meta.invoice_id || 'unknown'} (holding for retry): ${err.code || err.name || 'error'}`);
        return { eligible: false, reason: 'recheck-failed', retryable: true };
      }
    },
    dispatch: (meta) => require('../payer-invoice-sms').replayHeldPayerText(meta),
  },

  // "Email and text payer" for a visit booked at night (payer-visit-notice.js): read, checked and written again, never the
  // stored words. A visit or payer that changed overnight drops it.
  payer_visit_notice_deferred: { dispatch: (meta) => require('../payer-visit-notice').replayHeldText(meta) },

  appointment_tagger_prep_deferred: {
    async recheck(meta) {
      // Prep instructions are for an upcoming visit — a cancellation or
      // completion overnight makes them noise.
      return visitStillUpcoming(meta.scheduled_service_id, 'prep');
    },
    async onTerminal(meta) {
      // The queued prep text never delivered (stale-suppressed or
      // terminally failed) — remove the booking-time dedupe marker, or
      // hasSentPrepSms (a PERMANENT per-customer+pest guard, not
      // per-visit) suppresses prep for every later valid booking of the
      // same pest. Scoped to the held-variant body written at enqueue so
      // a marker from an actually-delivered send (inline or the manual
      // Communications sender) is never removed.
      if (!meta.waves_customer_id || !meta.pest_type) return;
      const removed = await db('customer_interactions')
        .where({
          customer_id: meta.waves_customer_id,
          interaction_type: 'sms_outbound',
          subject: `${meta.pest_type} prep info sent`,
        })
        .where('body', 'like', 'Prep SMS held outside the 8AM-8PM ET send window%')
        .del();
      if (removed) {
        logger.info(`[deferred-replay] queued ${meta.pest_type} prep for customer ${meta.waves_customer_id} terminally blocked — dedupe marker released`);
      }
    },
  },

  referral_engine_invite_deferred: {
    async onTerminal(meta) {
      // The invite provably never delivered — flip the referral into the
      // admin retry lane. GUARDED to pre-conversion statuses: the
      // recipient can sign up through a separately shared link while the
      // replay is pending, and a converted/rewarded row must never be
      // downgraded to sms_failed.
      if (!meta.referral_id) return;
      await db('referrals')
        .where({ id: meta.referral_id })
        .whereIn('status', ['pending', 'contacted'])
        .update({ status: 'sms_failed', updated_at: new Date() });
      logger.info(`[deferred-replay] referral invite ${meta.referral_id} terminally blocked — pre-conversion status flipped to sms_failed for admin retry`);
    },
  },

  referrals_legacy_invite_deferred: {
    async onTerminal(meta) {
      if (!meta.referral_id) return;
      await db('referrals')
        .where({ id: meta.referral_id })
        .whereIn('status', ['pending', 'contacted'])
        .update({ status: 'sms_failed', updated_at: new Date() });
      logger.info(`[deferred-replay] legacy referral invite ${meta.referral_id} terminally blocked — pre-conversion status flipped to sms_failed for admin retry`);
    },
  },

  referrals_v2_invite_deferred: {
    async onTerminal(meta) {
      // The invite never delivered — remove the cooldown reservation the
      // route wrote at enqueue, or a retry to the same phone reads as
      // deduped for 24 hours while the recipient was never contacted.
      // (last_share_at is left alone: other shares may own it, and it is
      // cosmetic history rather than a send gate.)
      if (!meta.promoter_id || !meta.invite_phone) return;
      try {
        await db('referral_invites')
          .where({ promoter_id: meta.promoter_id, phone: meta.invite_phone })
          .del();
      } catch (err) {
        // Only the missing-table state is ignorable (mirrors the route's
        // read fallback). A transient DB failure must THROW: the durable
        // wrapper keeps terminal_pending stamped and the sweep retries the
        // release — swallowing it would clear the hook as "done" while the
        // /invite cooldown keeps treating the undelivered invite as sent
        // for 24 hours.
        if (err.code !== '42P01') throw err;
      }
      logger.info(`[deferred-replay] v2 invite for promoter ${meta.promoter_id} terminally blocked — cooldown reservation released`);
    },
  },
};

function entryFor(entryPoint) {
  return REGISTRY[String(entryPoint || '')] || null;
}

// Shared: a visit-anchored replay (prep instructions, booking-confirmation
// fan-out) is noise once the visit dies or passes overnight.
async function visitStillUpcoming(scheduledServiceId, label, slotSnapshot = null) {
  try {
    if (!scheduledServiceId) return { eligible: true };
    const svc = await db('scheduled_services')
      .where({ id: scheduledServiceId })
      .first('status', 'scheduled_date', 'window_start');
    if (!svc) return { eligible: false, reason: 'visit-missing' };
    const status = String(svc.status || '').toLowerCase();
    // 'rescheduled' is the pending-rebook placeholder — the row keeps the
    // OBSOLETE date/window until re-slotted, so frozen confirmation/prep
    // copy for it is wrong the same way a cancelled visit's is.
    if (['cancelled', 'completed', 'skipped', 'rescheduled'].includes(status)) {
      return { eligible: false, reason: `visit-${status}` };
    }
    const ymd = svc.scheduled_date instanceof Date
      ? svc.scheduled_date.toISOString().slice(0, 10)
      : String(svc.scheduled_date || '').slice(0, 10);
    const { etDateString, parseETDateTime } = require('../../utils/datetime-et');
    if (ymd && ymd < etDateString()) return { eligible: false, reason: 'visit-past' };
    // Same-day instant check (codex r26): the calendar-date test alone lets
    // an 08:00 replay deliver a frozen confirmation/prep text for a visit
    // whose window already opened — a next-day-07:00 hold replays at 08:00
    // with the tech mid-service. Compose the ET appointment instant from
    // the fields already loaded (the card-request recheck's contract);
    // rows on visits with no window_start keep the date-only behavior.
    if (ymd && svc.window_start) {
      const startInstant = parseETDateTime(`${ymd}T${String(svc.window_start).slice(0, 8)}`);
      if (startInstant && !Number.isNaN(startInstant.getTime()) && Date.now() >= startInstant.getTime()) {
        return { eligible: false, reason: 'visit-started' };
      }
    }
    // Slot pin (codex r25): rows whose frozen body announces a date/window
    // carry a snapshot of the slot they were rendered against. A second
    // move before the window opens — SmartRebooker forces status straight
    // back to 'confirmed', so the status checks above pass — must not
    // deliver the first move's copy. Rows without a snapshot (legacy, or
    // the enqueue-time read failed) keep the status-only behavior.
    if (slotSnapshot?.slot_scheduled_date && ymd && ymd !== String(slotSnapshot.slot_scheduled_date).slice(0, 10)) {
      return { eligible: false, reason: 'slot-moved' };
    }
    if (slotSnapshot?.slot_window_start && svc.window_start
      && String(svc.window_start).slice(0, 5) !== String(slotSnapshot.slot_window_start).slice(0, 5)) {
      return { eligible: false, reason: 'slot-moved' };
    }
    return { eligible: true };
  } catch (err) {
    return failClosed(label, scheduledServiceId, err);
  }
}

// The slot snapshot a queued notice is checked against. A day-only body names no hour, so an overnight re-plan that moves
// the visit to another hour of the SAME day does not make it wrong: the date pin and every status check stay, the old-hour
// comparison is left out (the held contact would otherwise lose a still-true notice whose reminder was already closed by the
// partial delivery). A moved DATE still rejects. Window bodies keep the hour pin exactly.
function slotPinFor(meta) {
  return meta.promise_level === 'day' ? { ...meta, slot_window_start: undefined } : meta;
}

function batchDeferredExpectSchedule(meta) {
  const date = dateOnlyString(meta?.slot_scheduled_date);
  if (!date) return null;
  if (meta?.promise_level === 'day') return { date };
  const start = meta?.slot_window_start ? String(meta.slot_window_start).slice(0, 5) : null;
  return start ? { date, windowStart: start } : { date };
}

// A queued DAY-ONLY body (GATE_DAY_ONLY_PROMISE, queueHeldNoticeContacts stores promise_level 'day' with it) is
// revalidated at replay time through the same chokepoint a bounce recovery uses (appointment-reminders.js
// revalidateDelayedDaySend): a promise newer than the original send (the 24-hour text delivered the window) supersedes it,
// and a 24-hour reminder switched off or a visit inside the cutoff means the day-only body is no longer
// true to say. This replay holds only the FROZEN body of one contact, with no template variables to re-render window copy
// from, so both cases SUPPRESS it (logged by the scheduler as stale_replay). That is safe: the 24-hour reminder still gives
// the window to every customer who will get it, and a customer who switched it off chose that. A read failure holds the row
// for a bounded retry (failClosed).
// A queued MOVE notice carries its own stamp (move_notice_at, saved by time-promise.js promiseMetaOf) and the slot it quoted
// (guard_slot_ms / promised_date): the chokepoint then judges the promises against that notice, so the old date's window
// confirmation does not supersede it. {} for any other queued day-only body (a confirmation or 72-hour reminder).
function queuedMoveNotice(meta) {
  if (!meta.move_notice_at) return {};
  const slot = Number(meta.guard_slot_ms);
  return {
    noticeAt: meta.move_notice_at,
    ...(Number.isFinite(slot) && meta.guard_slot_ms != null ? { apptTime: new Date(slot) } : {}),
    ...(meta.promised_date ? { noticeDate: meta.promised_date } : {}),
  };
}

// One more job a moved text names (linked-visits-move.js): still where it says, and this person may still hear about it.
async function linkedSlotStillTrue(meta) {
  const visit = await visitStillUpcoming(meta.scheduled_service_id, 'notice-contact', slotPinFor(meta));
  if (visit.eligible === false) return visit;
  const contact = await contactSlotStillAuthorized(meta, 'notice-contact');
  if (contact.eligible === false) return contact;
  const key = await require('../appointment-reminders').cancellationRecipientKey(meta.scheduled_service_id, 'appointment_rescheduled', meta.replay_purpose);
  if (key.startsWith('off:')) return { eligible: false, reason: 'texts-off' };
  return meta.promise_level === 'day' ? dayPromiseStillValid(meta) : contact;
}

async function dayPromiseStillValid(meta) {
  try {
    const verdict = await require('../appointment-reminders').revalidateDelayedDaySend({
      customerId: meta.customer_id, scheduledServiceId: meta.scheduled_service_id, ...queuedMoveNotice(meta),
    });
    if (verdict === 'day') return { eligible: true };
    return { eligible: false, reason: verdict === 'suppress' ? 'day-promise-superseded' : 'day-promise-no-longer-valid' };
  } catch (err) {
    return failClosed('notice-contact-day-promise', meta.scheduled_service_id, err);
  }
}

async function pickHandoffStillPending(serviceId) {
  try {
    const row = await db('scheduled_services')
      .where({ id: serviceId })
      .first('window_start', 'customer_pick_by');
    if (!row) return { eligible: false, reason: 'service-missing' };
    if (row.window_start != null || !row.customer_pick_by) {
      return { eligible: false, reason: 'pick-handoff-settled' };
    }
    const pickByMs = Date.parse(row.customer_pick_by);
    if (Number.isFinite(pickByMs) && pickByMs <= Date.now()) {
      return { eligible: false, reason: 'pick-handoff-expired' };
    }
    return { eligible: true };
  } catch (err) {
    return failClosed('rain-out-batch', serviceId, err);
  }
}

// Shared: a notice ABOUT a terminal visit (cancellation, no-show) replays
// only while the visit still holds the status it was written for. A
// restoration or re-slot overnight makes the frozen copy wrong — "your
// appointment was cancelled" against a live visit is worse than silence,
// and the office lane owns the exception.
async function visitStillInStatus(scheduledServiceId, expectedStatuses, label) {
  try {
    if (!scheduledServiceId) return { eligible: true };
    const svc = await db('scheduled_services').where({ id: scheduledServiceId }).first('status');
    if (!svc) return { eligible: false, reason: 'visit-missing' };
    const status = String(svc.status || '').toLowerCase();
    if (!expectedStatuses.map((s) => String(s).toLowerCase()).includes(status)) {
      return { eligible: false, reason: `visit-${status || 'unknown'}` };
    }
    return { eligible: true };
  } catch (err) {
    return failClosed(label, scheduledServiceId, err);
  }
}

// Shared: a queued fan-out row belongs to a CONTACT's phone frozen at
// enqueue — the morning replay re-runs the same contact resolution the
// fan-out used: the queued phone must still occupy an authorized, opted-in
// contact slot. A contact removed or replaced overnight would otherwise
// receive a personalized notice + appointment link for a household they no
// longer represent. The executor merges the row's to_phone/customer_id
// into the recheck meta, so pre-fix queued rows revalidate too.
async function contactSlotStillAuthorized(meta, label) {
  try {
    if (!meta.customer_id || !meta.to_phone) return { eligible: true };
    const customer = await db('customers').where({ id: meta.customer_id }).first();
    if (!customer) return { eligible: false, reason: 'customer-missing' };
    // Visit-aware (app property scope, PR 3): a NON-primary saved property
    // owns notify-primary, so the recipient recheck follows it; an
    // unreadable property under enforcement fails closed like any other
    // recheck error (failClosed) — never texts on the profile row's answer.
    const { visitPrefsRow, getReminderPrefs } = require('../appointment-reminders');
    const prefsRow = await visitPrefsRow(meta.customer_id, meta.scheduled_service_id || null) || {};
    if (prefsRow.__prefsUnavailable === true) throw new Error('notification preferences unavailable for the replay recheck');
    const { getAppointmentContacts } = require('../customer-contact');
    const { filterRecipientsByOptin } = require('../recipient-optin');
    const digits = (v) => String(v || '').replace(/\D/g, '').slice(-10);
    // The contact's own choices (contact login, GATE_CONTACT_LOGIN) are
    // re-read at replay too, for the purpose this row carries.
    const replayColumn = require('./policy').PURPOSE_POLICY[String(meta.replay_purpose || '')]?.prefsColumn || null;
    const stillAuthorized = (await require('../contact-notification-prefs').filterContactsByOwnPrefs(
      await filterRecipientsByOptin(getAppointmentContacts(customer, prefsRow), meta.customer_id),
      meta.customer_id, replayColumn, { channel: 'sms' },
    )).some((c) => digits(c.phone) === digits(meta.to_phone));
    if (!stillAuthorized) return { eligible: false, reason: 'contact-removed' };
    // Channel pin (codex r27): a customer who flips the relevant
    // appointment channel to email-only overnight must not be texted by
    // the replay — the immediate sender routes these through the channel
    // prefs, and the generic scheduled executor does not. Re-run the SAME
    // resolution (getReminderPrefs, account-owner aware). Only a pure
    // 'email' preference suppresses; 'both' keeps the SMS leg. Purposes
    // without a channel pref (cancellation/no-show/reschedule notices)
    // are untouched, and the prefs helper's own lookup-degraded default
    // ('sms') is inherited deliberately — same error policy as the
    // immediate path.
    const purpose = String(meta.replay_purpose || '');
    const channelField = purpose === 'appointment_reminder_72h'
      ? 'reminder72hChannel'
      : (purpose === 'appointment_confirmation' ? 'confirmationChannel' : null);
    if (channelField) {
      const prefs = await getReminderPrefs(meta.customer_id, { scheduledServiceId: meta.scheduled_service_id || null });
      if (prefs?.[channelField] === 'email') {
        return { eligible: false, reason: 'channel-email' };
      }
    }
    return { eligible: true };
  } catch (err) {
    return failClosed(label, meta.scheduled_service_id, err);
  }
}

// Pre-push audit P1 #A (#4963 split PR 2): the fan-out's own channelResults
// is the only trustworthy per-leg truth — billingDispatchOutcome's single
// "representative" outcome can report sent:true/accepted while another
// SELECTED leg is still pending (see the dispatch() hook above for the
// exact overshadow shape). Never trust that representative directly for a
// partial fan-out: inspect channelResults ourselves and decide whether the
// scheduler may finish this row.
async function partialFanoutReplayOutcome(meta, result) {
  const channelResults = result?.channelResults;
  const { billingLegDeliveryState } = require('./billing-channel-routing');
  const entries = channelResults && typeof channelResults === 'object' ? Object.entries(channelResults) : [];
  const legs = entries.map(([, leg]) => leg);
  if (!legs.length) return result;
  const accepted = (leg) => leg?.sent === true && leg?.deliveryOutcome === 'accepted';
  // A leg accepted on THIS attempt needs its durable stamp NOW: the
  // override below can report the row still retryable while another
  // selected leg is pending, and finalize() (the other stamping path,
  // Codex r4-C/r5 P1 #1+#2) only runs once the scheduler marks the WHOLE
  // row sent. Idempotent (COALESCE-guarded) — stamping again at eventual
  // finalize is harmless. Never let a stamp-read failure surface as a
  // dispatch error — the send itself already succeeded.
  if (meta.partial_fanout_retry === true && meta.invoice_id && entries.some(([channel, leg]) => billingLegDeliveryState(channel, leg || {}))) {
    try {
      await stampPartialFanoutDeliveryDurably(meta);
    } catch (err) {
      logger.warn(`[deferred-replay] partial-fanout in-flight stamp failed for invoice ${meta.invoice_id}: ${err.message}`);
    }
  }
  const { isReplayHold } = require('./billing-channel-routing');
  const pending = entries.filter(([channel, leg]) => !billingLegDeliveryState(channel, leg || {})).map(([, leg]) => leg);
  // An uncertain leg means we don't know whether it already went out — the
  // SAME rule invoice.js's own enqueue-time check follows (a whole-notice
  // replay would retry it too, risking a double-send): ANY uncertain leg
  // blocks auto-retry, whatever the representative outcome says. Checked
  // BEFORE the representative early return below: an uncertain Email next
  // to a retryable Text failure is represented by the retryable Text, and
  // passing that through would retry the whole notice, uncertain leg
  // included. A replay hold (PUSH_IN_FLIGHT, APP_PROVIDER_RETRY,
  // APP_DELIVERY_HOLD) is labelled uncertain but is a deliberate retry the
  // push dedupe protects, so it does not count.
  const uncertain = pending.filter((leg) => leg?.deliveryOutcome === 'uncertain' && !isReplayHold(leg));
  if (uncertain.length) {
    logger.warn(`[deferred-replay] invoice ${meta.invoice_id} partial-fanout replay leg outcome uncertain (${uncertain.map((leg) => leg.code || leg.channel).join(', ')}) — not auto-retried (a replay would retry it too, risking a double-send)`);
    // An accepted representative finishes the row (its accepted legs were
    // stamped above). Anything else must never reach the scheduler as
    // retryable; this non-retryable outcome lands on its blocked/terminal
    // path for staff review.
    if (accepted(result)) return result;
    return {
      channelResults,
      notificationEventKey: result.notificationEventKey,
      sent: false,
      blocked: true,
      deliveryOutcome: 'uncertain',
      retryable: false,
      code: 'PARTIAL_FANOUT_LEG_UNCERTAIN',
      reason: `Billing leg delivery is uncertain, so the notice is not auto-retried: ${uncertain.map((leg) => leg.code || leg.channel).join(', ')}`,
    };
  }
  // Otherwise only intervene in the exact overshadow shape described above:
  // every other outcome (a genuinely fully-accepted fan-out, a replay hold,
  // an unfinished Text's own retryable state) already passes through
  // billingDispatchOutcome correctly and must keep its own code/reason/retry
  // timing (e.g. APP_PROVIDER_RETRY's retryAfterMs).
  if (!accepted(result)) return result;
  if (!pending.length) return result;
  const retryable = pending.filter((leg) => leg?.retryable === true || leg?.deferred === true);
  if (!retryable.length) return result;
  return {
    channelResults,
    notificationEventKey: result.notificationEventKey,
    sent: false,
    blocked: false,
    deliveryOutcome: 'not_sent',
    retryable: true,
    code: 'PARTIAL_FANOUT_LEG_RETRY',
    reason: `Selected billing leg(s) still need a retry: ${retryable.map((leg) => leg.code || leg.channel).join(', ')}`,
  };
}

// Codex r4-C, r5 P1 #1+#2 pre-push audit (#4963): stamp durably, never from
// the scheduler's own transient dispatch result — a finalize_only retry
// re-invokes finalize() with no dispatch result at all, so a value threaded
// through ctx would silently vanish on that path. Every check below keys
// off this row's own persisted identity, so re-running them on any retry
// (finalize_only or otherwise) recomputes the SAME answer — idempotent by
// construction, no state to carry between attempts.
async function stampPartialFanoutDeliveryDurably(meta) {
  const notificationEventKey = meta.notificationEventKey || (meta.invoice_id ? `invoice:${meta.invoice_id}:sent` : null);
  const [emailAccepted, textAccepted, appAccepted] = await Promise.all([
    billingEmailDurablyAccepted(notificationEventKey),
    billingTextDurablyAccepted(notificationEventKey),
    billingAppDurablyAccepted(notificationEventKey),
  ]);
  const smsOrAppAccepted = textAccepted || appAccepted;
  if (!emailAccepted && !smsOrAppAccepted) return { ok: true };
  try {
    // A voided invoice is never re-stamped, even if a delayed replay
    // landed. COALESCE makes each stamp idempotent — a retry that lands
    // twice (this hook re-running after a transient DB error) never
    // clobbers an earlier stamp with a later timestamp.
    await db('invoices').where({ id: meta.invoice_id }).whereNot({ status: 'void' }).update({
      ...(emailAccepted ? { email_sent_at: db.raw('COALESCE(email_sent_at, now())') } : {}),
      ...(smsOrAppAccepted ? { sms_sent_at: db.raw('COALESCE(sms_sent_at, ?::timestamptz, now())', [textAccepted ? null : appAccepted?.created_at || null]) } : {}),
      updated_at: new Date(),
    });
    return { ok: true };
  } catch (err) {
    logger.warn(`[deferred-replay] partial-fanout replay stamp failed for invoice ${meta.invoice_id}: ${err.message}`);
    return { ok: false };
  }
}

// Durable evidence for the Email leg: an ACCEPTED row in email_messages
// keyed by the SAME idempotency key billing-channel-email.js stamps
// (billing_channel_email:${notificationEventKey}:email) — the exact
// mechanism that already makes replaying the whole notice safe for Email.
// 'sent'/'delivered'/'opened'/'clicked' match email-template-library.js's
// own dedupedResultForExistingMessage sent computation; every other status
// (blocked/dropped/bounced/queued/failed/…) is never accepted.
async function billingEmailDurablyAccepted(notificationEventKey) {
  if (!notificationEventKey) return false;
  const row = await db('email_messages')
    .where({ idempotency_key: `billing_channel_email:${notificationEventKey}:email` })
    .first('status');
  return !!row && ['sent', 'delivered', 'opened', 'clicked'].includes(String(row.status || '').toLowerCase());
}

// Pre-push audit P1 #B (#4963 split PR 2): the OLD check read this
// replay's own queue row (the marker sms_log row invoice.js's
// queuePendingChannelReplay inserts, matched by metadata.entry_point +
// invoice_id) for a twilio_sid/to_phone it never receives — that row is
// only ever written by this file's own INSERT, never touched by Twilio or
// the push router. The REAL provider evidence lives on a SEPARATE sms_log
// row: twilio.js stamps metadata.notificationEventKey (and
// scheduled_sms_log_id, back to the queue row) on the row it inserts
// alongside every real Twilio handoff, with the actual twilio_sid; a hard
// carrier/API rejection never gets one. notificationEventKey is stable
// across every replay attempt (forwarded from this row's own metadata into
// every dispatch, and re-derived identically here), so this is a pure,
// idempotent read keyed off durable identity, exactly like the Email check
// above — never the queue row, never scheduler ctx.
async function billingTextDurablyAccepted(notificationEventKey) {
  if (!notificationEventKey) return false;
  // Status-scoped to queued/sent/delivered (matches acceptedScheduledSms's
  // own shape), AND the Twilio SID is required in SQL rather than read off
  // whichever row .first() returns: once markScheduledSmsSent marks this
  // replay's own queue row 'sent', it carries the same notificationEventKey
  // with a NULL twilio_sid, as does an App push proof, and an unordered
  // .first() could return either of those instead of the provider row.
  const row = await db('sms_log')
    .where({ direction: 'outbound' })
    .whereIn('status', ['queued', 'sent', 'delivered'])
    .whereNotNull('twilio_sid')
    .whereRaw("metadata->>'notificationEventKey' = ?", [notificationEventKey])
    .first('id');
  return Boolean(row);
}

// Durable evidence for the App leg: the push proof row push-channel-
// routing.js's persistPushProof writes on an accepted push —
// from_phone:'push', twilio_sid:null always (App never has a Twilio SID),
// metadata.notificationEventKey stamped the same way the Text row above
// is. Never the queue row's own blank to_phone, which only ever proves
// this replay runs phone-less, not that App delivered.
async function billingAppDurablyAccepted(notificationEventKey) {
  if (!notificationEventKey) return false;
  const row = await db('sms_log')
    .where({ from_phone: 'push' })
    .whereIn('status', ['queued', 'sent', 'delivered'])
    .whereRaw("metadata->>'notificationEventKey' = ?", [notificationEventKey])
    .first('twilio_sid');
  if (row && !row.twilio_sid) return true;
  // A visible billing bell settles its event even without native acceptance.
  return await db('notifications').where({ recipient_type: 'customer' })
    .whereIn('category', ['invoice', 'payment_issue', 'billing', 'payment_receipt'])
    .whereRaw("metadata->>'dedupeKey' = ?", [notificationEventKey]).first('created_at') || false;
}

// Shared: deferred invoice pay-link/dunning replays must confirm the
// invoice is still collectible and (for dunning) the sequence not stopped.
async function invoiceStillCollectible(meta, database = db) {
  try {
    if (!meta.invoice_id) return { eligible: true };
    const { isTerminalInvoice } = require('../invoice-followups');
    const inv = await database('invoices').where({ id: meta.invoice_id }).first();
    if (!inv) return { eligible: false, reason: 'invoice-missing' };
    if (isTerminalInvoice(inv)) return { eligible: false, reason: `invoice-terminal:${inv.status}` };
    // Third-party Bill-To adopted overnight: payer-billed invoices route
    // AR to the payer's AP inbox (email) and billing texts must never
    // reach the homeowner — same rule the decline-notice recheck and the
    // receipt paths enforce.
    if (inv.payer_id) return { eligible: false, reason: 'payer-billed' };
    // …and the withdrawal stamp, which records the same ownership move on a
    // row whose payer_id stays NULL (local audit): a reminder queued before
    // the Bill-To change would still ask the homeowner to pay payer-owned
    // debt.
    if (require('../invoice-helpers').invoiceWithdrawnFromCustomer(inv)) {
      return { eligible: false, reason: 'payer-billed-withdrawn' };
    }
    if (meta.followup_sequence_id) {
      const seq = await database('invoice_followup_sequences')
        .where({ id: meta.followup_sequence_id })
        .first('status');
      if (seq && String(seq.status || '') === 'stopped') {
        return { eligible: false, reason: 'sequence-stopped' };
      }
    }
    // Amount pin (codex r27): partial credit applied or reversed overnight
    // leaves the invoice collectible while the frozen body names the OLD
    // balance next to a live pay link. Rows that stamped the rendered
    // amount suppress on mismatch — the sequence's next touch (or the
    // caller's own re-fire) re-renders from the current balance. Legacy
    // rows keep the status-only behavior.
    if (meta.rendered_amount != null) {
      const { invoiceAmountDue } = require('../invoice-helpers');
      const liveAmount = invoiceAmountDue(inv).toFixed(2);
      if (liveAmount !== String(meta.rendered_amount)) {
        return { eligible: false, reason: 'amount-changed' };
      }
    }
    return { eligible: true };
  } catch (err) {
    return failClosed('invoice', meta.invoice_id, err);
  }
}

// null = no recheck registered for this entry point (dispatch proceeds).
async function recheckDeferredReplay(entryPoint, claimMeta = {}) {
  const entry = entryFor(entryPoint);
  if (!entry || typeof entry.recheck !== 'function') return null;
  try {
    return await entry.recheck(claimMeta);
  } catch (err) {
    return failClosed(entryPoint, claimMeta.invoice_id || claimMeta.estimate_id || 'unknown', err);
  }
}

// Registered dispatchers own the complete replay, including preparation of
// fresh copy and its final send guard. Their outcome/error propagates as-is:
// falling back after either one could send the frozen queued body. The marker
// protects rows produced during a rolling deploy until their entry is loaded.
async function dispatchDeferredReplay(entryPoint, claimMeta = {}, defaultDispatch) {
  const entry = entryFor(entryPoint);
  // defaultDispatch rides along as a second argument so an entry that only
  // needs to opt into requires_registered_dispatch (see replaysWithoutPhone)
  // can hand its ordinary rows straight back to the same replay the
  // executor would have run with no dispatch hook at all, instead of
  // reconstructing it — existing hooks that don't take it are unaffected.
  if (entry && typeof entry.dispatch === 'function') return entry.dispatch(claimMeta, defaultDispatch);
  if (claimMeta.requires_registered_dispatch === true) {
    return {
      sent: false,
      blocked: true,
      code: 'DEFERRED_DISPATCH_UNAVAILABLE',
      retryable: true,
      deliveryOutcome: 'not_sent',
    };
  }
  return defaultDispatch();
}

// True only for a registered dispatch that never needs a recipient phone.
function replaysWithoutPhone(entryPoint) {
  return entryFor(entryPoint)?.replayWithoutPhone === true;
}

// undefined = no locked handoff registered: the sender dispatches normally.
// Errors propagate: the provider wrapper distinguishes a failed read before
// the handoff (retryable, nothing left) from a failure after acceptance.
function deferredSmsHandoff(entryPoint, claimMeta = {}) {
  const entry = entryFor(entryPoint);
  if (!entry?.smsHandoff) return undefined;
  if (typeof entry.needsSmsHandoff === 'function' && !entry.needsSmsHandoff(claimMeta)) return undefined;
  return (dispatch) => entry.smsHandoff(claimMeta, dispatch);
}

// undefined = no provider-boundary predicate registered for this entry.
function deferredProviderPreSendCheck(entryPoint, claimMeta = {}) {
  const entry = entryFor(entryPoint);
  return typeof entry?.providerPreSendCheck === 'function' ? entry.providerPreSendCheck(claimMeta) : undefined;
}

// undefined = no invoice-delivery handoff registered (see the providerHandoff
// hook above): the sender dispatches normally.
function deferredProviderHandoff(entryPoint, claimMeta = {}) {
  const entry = entryFor(entryPoint);
  if (!entry?.providerHandoff) return undefined;
  return (dispatch) => entry.providerHandoff(claimMeta, dispatch);
}

function deferredBillingEmailPreSendCheck(entryPoint, claimMeta = {}) {
  const entry = entryFor(entryPoint);
  if (!entry?.billingEmailPreSendCheck) return undefined;
  return (ctx) => entry.billingEmailPreSendCheck(claimMeta, ctx);
}

// null = no finalize registered. { ok:false } rides the durable
// finalize_only retry rail for durableFinalize entry points.
async function finalizeDeferredReplay(entryPoint, claimMeta = {}, ctx = {}) {
  const entry = entryFor(entryPoint);
  if (!entry || typeof entry.finalize !== 'function') return null;
  try {
    const res = await entry.finalize(claimMeta, ctx);
    return res && typeof res.ok === 'boolean' ? res : { ok: true };
  } catch (err) {
    logger.warn(`[deferred-replay] finalize failed for ${entryPoint}: ${err.message}`);
    return { ok: false };
  }
}

async function onTerminalDeferredReplay(entryPoint, claimMeta = {}) {
  const entry = entryFor(entryPoint);
  if (!entry || typeof entry.onTerminal !== 'function') return { ok: true };
  try {
    await entry.onTerminal(claimMeta);
    return { ok: true };
  } catch (err) {
    logger.warn(`[deferred-replay] onTerminal failed for ${entryPoint}: ${err.message}`);
    return { ok: false };
  }
}

// Durable wrapper for the executor's terminal-status sites. A terminal row
// (blocked/failed) is never revisited by any sweep, so a hook that throws
// on a transient DB error — releasing a voicemail claim, restoring
// completion state, arming the cancellation email — would lose the
// obligation forever. Stamp `terminal_pending` on the row FIRST (durable
// obligation, attempts counted), run the hook, clear the stamp only on
// success; sweepPendingTerminalHooks re-runs stamped rows bounded. Hooks
// are idempotent by the registry contract (guarded deletes/updates,
// idempotency-keyed emails), so a crash between hook success and the
// clear re-runs harmlessly.
const TERMINAL_HOOK_MAX_ATTEMPTS = 5;

async function runTerminalHookDurably(msgId, entryPoint, claimMeta = {}, { alreadyClaimed = false } = {}) {
  const entry = entryFor(entryPoint);
  if (!entry || typeof entry.onTerminal !== 'function') return { ok: true };
  if (msgId && !alreadyClaimed) {
    await db('sms_log').where({ id: msgId }).update({
      metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('terminal_pending', true, 'terminal_attempts', COALESCE((metadata->>'terminal_attempts')::int, 0) + 1)"),
      updated_at: new Date(),
    }).catch((err) => {
      // Best-effort attempt counting only: the DURABLE obligation was
      // already stamped atomically with the terminal status flip at the
      // executor's call site (requiresTerminalHook), so a failure here
      // costs nothing but this run's attempt increment — the sweep still
      // finds the row.
      logger.warn(`[deferred-replay] terminal_pending stamp failed for ${msgId}: ${err.message}`);
    });
  }
  // The hook learns which sms_log row it is finishing, so it can persist one-time grants on that row.
  const res = await onTerminalDeferredReplay(entryPoint, msgId ? { ...claimMeta, deferred_sms_log_id: msgId } : claimMeta);
  if (res.ok && msgId) {
    await db('sms_log').where({ id: msgId }).update({
      metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('terminal_pending', false)"),
    }).catch((err) => {
      logger.warn(`[deferred-replay] terminal_pending clear failed for ${msgId}: ${err.message}`);
    });
  }
  return res;
}

// Executor-tick sweep: re-run terminal hooks whose stamp never cleared
// (hook threw, or the process died mid-hook). Bounded per row; exhaustion
// CLEARS the stamp loudly — else the sweep loops on the row forever (same
// lesson as the stranded-finalization sweep). Age floor keeps it off
// rows whose first inline pass is still in flight.
async function sweepPendingTerminalHooks({ limit = 25, now = new Date() } = {}) {
  let rows = [];
  try {
    // 'cancelled' rows carry the stamp too: an invoice unvoid cancels
    // still-scheduled completion/decline replays and stamps
    // terminal_pending atomically with the cancel — a crash before its
    // post-commit hook pass lands here (Codex #3493 r15).
    rows = await db('sms_log')
      .whereIn('status', ['blocked', 'failed', 'cancelled'])
      .whereRaw("metadata->>'terminal_pending' = 'true'")
      .where('updated_at', '<', new Date(now.getTime() - 5 * 60 * 1000))
      .orderBy('updated_at', 'asc')
      .limit(limit)
      .select('id', 'metadata');
  } catch (err) {
    logger.warn(`[deferred-replay] terminal-hook sweep query failed: ${err.message}`);
    return { candidates: 0, reran: 0 };
  }
  let reran = 0;
  for (const row of rows) {
    let meta = row.metadata;
    if (typeof meta === 'string') {
      try { meta = JSON.parse(meta); } catch { meta = {}; }
    }
    meta = meta || {};
    const attempts = Number(meta.terminal_attempts) || 1;
    if (!meta.entry_point || attempts >= TERMINAL_HOOK_MAX_ATTEMPTS) {
      await db('sms_log').where({ id: row.id }).update({
        metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('terminal_pending', false)"),
        updated_at: new Date(),
      }).catch(() => {});
      logger.error(`[deferred-replay] terminal hook ${meta.entry_point ? 'EXHAUSTED' : 'has no entry_point'} for ${row.id} (${meta.entry_point || 'unknown'}) — obligation handoff may need manual sync`);
      continue;
    }
    // Single-winner claim (codex r24): on a multi-pod deployment every
    // scheduler tick runs this sweep, and an unclaimed row would have its
    // hook run — and its five-attempt budget burned — once PER POD. The
    // guarded UPDATE is the lease: it must still see terminal_pending,
    // the exact attempt count this pod read, and an updated_at older than
    // the age floor; the winner's attempt increment + updated_at bump
    // makes every concurrent (and every next-5-minutes) claim miss.
    // Missing terminal_attempts reads as 0 — rows stamped atomically at
    // the executor's terminal flip carry only terminal_pending.
    const attemptsRaw = Number.isFinite(Number(meta.terminal_attempts)) && meta.terminal_attempts != null
      ? Number(meta.terminal_attempts) : 0;
    let claimedRows = 0;
    try {
      claimedRows = await db('sms_log')
        .where({ id: row.id })
        .whereRaw("metadata->>'terminal_pending' = 'true'")
        .whereRaw("COALESCE((metadata->>'terminal_attempts')::int, 0) = ?", [attemptsRaw])
        .where('updated_at', '<', new Date(now.getTime() - 5 * 60 * 1000))
        .update({
          metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('terminal_attempts', ?::int)", [attemptsRaw + 1]),
          updated_at: new Date(),
        });
    } catch (err) {
      logger.warn(`[deferred-replay] terminal-hook sweep claim failed for ${row.id}: ${err.message}`);
      continue;
    }
    if (!claimedRows) continue;
    const res = await runTerminalHookDurably(row.id, meta.entry_point, meta, { alreadyClaimed: true });
    if (res.ok) reran += 1;
  }
  return { candidates: rows.length, reran };
}

function requiresDurableFinalize(entryPoint) {
  const entry = entryFor(entryPoint);
  return !!(entry && entry.durableFinalize === true && typeof entry.finalize === 'function');
}

// True when the entry point registers an onTerminal hook — the executor's
// terminal-status writes stamp `terminal_pending` ATOMICALLY with the flip
// for these (same contract as finalize_pending: the obligation must be
// durable BEFORE the hook runs, or a crash/throw between the flip and the
// hook loses it where no sweep can see it).
// True for any entry point this registry owns — the deferred-replay executor
// drives the row, whether or not it registers an onTerminal hook (an
// invoice_send_deferred row, for one, holds its invoice's send claim). The
// Intelligence Bar never cancels such a row itself.
function isDeferredReplayEntryPoint(entryPoint) {
  return !!entryFor(entryPoint);
}

function requiresTerminalHook(entryPoint) {
  const entry = entryFor(entryPoint);
  return !!(entry && typeof entry.onTerminal === 'function');
}

// Concrete list for the stale-claim recovery SQL's WHERE IN (same pattern
// as DURABLE_FINALIZE_ENTRY_POINTS below).
const TERMINAL_HOOK_ENTRY_POINTS = Object.entries(REGISTRY)
  .filter(([, entry]) => typeof entry.onTerminal === 'function')
  .map(([key]) => key);

// Entry points whose finalize rides the finalize_pending durability rail —
// consumed by the executor's settlement sites and the stranded-finalization
// recovery query (which needs the concrete list for its WHERE IN).
const DURABLE_FINALIZE_ENTRY_POINTS = Object.entries(REGISTRY)
  .filter(([, entry]) => entry.durableFinalize === true && typeof entry.finalize === 'function')
  .map(([key]) => key);

// The text a held message really sends. Almost every entry replays its stored body as it is. A held recruiting text
// that carries offer links is stored with each token hidden (utils/offer-link-redaction.js), so its replay puts back
// the tokens read from the job_offers rows by the recheck that just passed, never ones kept in a stored body: the offer
// text's one offer (`offerToken`, every hidden link), or an owner reply's pasted links in order (`offerTokens`, one per
// hidden link). Returns null when a hidden link has no token: the caller must not send that text.
const { OFFER_LINK_HIDDEN } = require('../../utils/offer-link-redaction');
const HIDDEN_OFFER_PATH = `/careers/offer/${OFFER_LINK_HIDDEN}`;
const isOfferToken = (t) => /^[0-9a-f]{64}$/.test(String(t || ''));
function replayBodyFor(entryPoint, recheck, storedBody) {
  if (entryPoint !== 'recruiting_comms_deferred' || typeof storedBody !== 'string' || !storedBody.includes(HIDDEN_OFFER_PATH)) return storedBody;
  const parts = storedBody.split(HIDDEN_OFFER_PATH);
  const tokens = Array.isArray(recheck && recheck.offerTokens)
    ? recheck.offerTokens
    : parts.slice(1).map(() => recheck && recheck.offerToken);
  if (tokens.length !== parts.length - 1 || !tokens.every(isOfferToken)) return null;
  return parts.reduce((text, part, i) => `${text}/careers/offer/${tokens[i - 1]}${part}`);
}

module.exports = {
  invoiceStillCollectible,
  replayBodyFor,
  recheckDeferredReplay,
  dispatchDeferredReplay,
  replaysWithoutPhone,
  deferredSmsHandoff,
  deferredProviderPreSendCheck,
  deferredProviderHandoff,
  deferredBillingEmailPreSendCheck,
  finalizeDeferredReplay,
  onTerminalDeferredReplay,
  runTerminalHookDurably,
  sweepPendingTerminalHooks,
  requiresDurableFinalize,
  requiresTerminalHook,
  isDeferredReplayEntryPoint,
  DURABLE_FINALIZE_ENTRY_POINTS,
  TERMINAL_HOOK_ENTRY_POINTS,
  _registry: REGISTRY,
};
