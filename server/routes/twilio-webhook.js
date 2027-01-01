const express = require('express');
const router = express.Router();
const db = require('../models/db');
const TWILIO_NUMBERS = require('../config/twilio-numbers');
const TwilioService = require('../services/twilio');
const logger = require('../services/logger');
const { recordSuppression, clearSuppression } = require('../services/messaging/validators/suppression');
const { decideOptCommand, loggedOptCommand, raiseWrongNumberCheck } = require('../services/messaging/unclear-wrong-number');
const { tryClaimInboundWebhook, releaseInboundWebhook } = require('../services/messaging/inbound-dedupe');
const { updateByTwilioSid } = require('../services/conversations');
const { onlyIfNotBehind } = require('../services/sms-delivery-status-order');
const { uploadTwilioMedia } = require('../services/sms-media');
const { alertTwilioFailure, isFailureStatus } = require('../services/twilio-failure-alerts');
const {
  hasSchedulingIntent,
  isSmsReaction,
  isQuietSmsReaction,
  isAffirmativeSmsReaction,
  reactionQuotedTarget,
  isCourtesyOnly,
  hasRescheduleOrAwayIntent,
  outboundAsksForReply,
} = require('../services/sms-intent');
const { phoneMatchDigits } = require('../utils/phone');

function notifyTwilioFailure(payload) {
  void alertTwilioFailure(payload).catch((err) => {
    logger.error(`[twilio-alerts] async notification failed: ${err.message}`);
  });
}

function normalizeE164(phone) {
  if (!phone) return null;
  const trimmed = String(phone).trim();
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return trimmed.startsWith('+') ? trimmed : trimmed || null;
}

function phoneDigits(phone) {
  return String(phone || '').replace(/\D/g, '');
}

function phoneLookupKey(phone) {
  const normalized = normalizeE164(phone);
  const digits = phoneDigits(normalized || phone);
  if (!digits) return '';
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

function maskPhone(phone) {
  const digits = phoneDigits(phone);
  return digits.length >= 4 ? `***${digits.slice(-4)}` : '***';
}

async function resolveOptOutSenderName(customer, from) {
  const { nameOnFileForPhone } = require('../services/admin-alert-names');
  const { breaksAlertRules } = require('../services/admin-alert-compose');
  const boundedDb = (table) => db(table).timeout(2000, { cancel: true });
  const resolved = await nameOnFileForPhone(boundedDb, from).catch(() => null);
  const customerName = customer ? [customer.first_name, customer.last_name].filter(Boolean).join(' ').trim() : '';
  const candidate = resolved || customerName || maskPhone(from);
  return {
    safeWho: candidate && !breaksAlertRules(candidate) ? candidate : maskPhone(from),
    displayName: resolved || customerName || '',
  };
}

function buildOptOutWhy({ optCommand, body }) {
  const { firstSentence, breaksAlertRules } = require('../services/admin-alert-compose');
  const { redactedWords, whyWithQuote } = require('../services/admin-alert-names');
  const isWrongNumber = optCommand?.reason === 'wrong_number';
  const lead = isWrongNumber ? 'Texts turned off (wrong number): ' : 'Texts turned off: ';
  const said = redactedWords(firstSentence(body || '')).replace(/[.\s]+$/u, '');
  if (said && !breaksAlertRules(said)) {
    const quoted = whyWithQuote({ lead, quote: said, tail: '.' });
    if (!breaksAlertRules(quoted)) return quoted;
  }
  return isWrongNumber ? 'Texts turned off as a wrong number.' : 'Texts turned off after an inbound reply.';
}

function buildOptOutDetail({ from, displayName, optCommand, body }) {
  const { redactedWords } = require('../services/admin-alert-names');
  const safeBody = redactedWords(body || '');
  const whoSuffix = displayName ? ` (${displayName})` : '';
  const reason = optCommand?.reason || 'opt_out';
  const method = optCommand?.detectionMethod || 'unknown';
  return [
    `Number: ${maskPhone(from)}${whoSuffix}.`,
    `Reason: ${reason} (${method}).`,
    safeBody ? `Message: "${safeBody.slice(0, 500)}"` : null,
  ].filter(Boolean).join('\n');
}

function buildOptOutAlertPayload({ customer, from, body, optCommand, messageSid, safeWho, displayName }) {
  const { breaksAlertRules } = require('../services/admin-alert-compose');
  const { fitAction } = require('../services/admin-alert-names');
  const rawAction = fitAction('Comms', safeWho, [(n) => `check ${n} SMS opt-out`, (n) => `review ${n} opt-out`]);
  const action = breaksAlertRules(rawAction) ? 'review SMS opt-out' : rawAction;
  const sidParam = messageSid ? `message=${encodeURIComponent(messageSid)}` : '';
  const link = customer?.id
    ? `/admin/communications?thread=${customer.id}${sidParam ? `&${sidParam}` : ''}`
    : (sidParam ? `/admin/communications?${sidParam}` : '/admin/communications');
  const subject = customer?.id
    ? { type: 'customer', id: String(customer.id) }
    : { type: 'lead', id: String(messageSid || maskPhone(from)) };
  const reason = optCommand?.reason || 'opt_out';
  return {
    spec: {
      area: 'Comms',
      action,
      why: buildOptOutWhy({ optCommand, body }),
      severity: 'needs-you',
      link,
      subject,
      doneWhen: 'opt_out_reviewed',
      who: 'person',
      contact: true,
    },
    opts: {
      bell: true,
      dedupeKey: `sms-opt-out:${messageSid || `${maskPhone(from)}:${reason}`}`,
      detail: buildOptOutDetail({ from, displayName, optCommand, body }),
      metadata: {
        ...(customer?.id ? { customerId: customer.id } : {}),
        optOutReason: reason,
        detectionMethod: optCommand?.detectionMethod || null,
        messageSid: messageSid || null,
      },
    },
  };
}

/**
 * Ring an admin bell when an inbound STOP/opt-out is newly applied so staff can
 * catch accidental unsubscribes and follow up. Best-effort: never throws.
 */
async function notifyInboundOptOut({ customer, from, body, optCommand, messageSid }) {
  try {
    const { raiseAdminAlert } = require('../services/admin-alert-compose');
    const { safeWho, displayName } = await resolveOptOutSenderName(customer, from);
    const { spec, opts } = buildOptOutAlertPayload({ customer, from, body, optCommand, messageSid, safeWho, displayName });
    await raiseAdminAlert('inbound_sms', spec, opts);
  } catch (err) {
    logger.warn(`[twilio-webhook] opt-out admin bell failed: ${err?.message || 'error'}`);
  }
}

// Has any Waves line ever texted this number? Evidence, any of:
//   - a customer-facing sms_log outbound row the provider ACCEPTED
//     (queued/sent/delivered — a 'scheduled' or 'blocked' row never reached
//     them, codex #4211 P2); internal alerts, operator-phone sends, and the
//     AI assistant's own auto-replies are not customer-facing evidence
//     (codex #4211 P1/P2 — see the exclusions inside);
//   - a unified outbound messages row on a conversation with this contact
//     (a Twilio-accepted send whose legacy log write was lost, codex P1);
//   - an ACTIVE suppression row: a recipient the provider bounced with
//     21610 or a pre-portal opt-out has nothing in sms_log, yet their START
//     must clear that row (codex P0).
// Domestic formatting variants share an identity; international numbers keep
// their full country code. Query errors preserve real consent handling.
// Split from the fail-open wrapper below (codex P0 follow-up, 2026-09-11):
// the wrapper's "true" on a query error is the right default for compliance
// ELIGIBILITY (never silently refuse a real STOP). The webhook route awaits
// this directly (not the wrapper) so it can log a genuine MATCH separately
// from a fail-open default and, since round-3's design fix (2026-09-11),
// decide whether the query needs to run at all — the AI line or an already-
// resolved known caller record answers eligibility without it (see
// `complianceEligible` in twilio-webhook.js).
async function queryOutboundHistory(phone) {
  const variants = phoneMatchDigits(phone);
  if (!variants.length) return false;
  const fullDigits = (col) => db.raw(`regexp_replace(coalesce(${col}, ''), '[^0-9]', '', 'g')`);
  // Reuse the outbound service's operator identity so an untyped/manual
  // office alert cannot establish customer-facing SMS history. An existing
  // suppression still counts below, allowing an operator's START to clear it.
  // This CURRENT-phone check is a fast path only — it correctly excludes a
  // number that is STILL the operator's, but it re-derives from live env
  // vars, so it stops recognizing a number that WAS the operator's before
  // ADAM_PHONE changed and the number was reassigned. The
  // `to_owner_phone_at_send` metadata flag (stamped durably in
  // TwilioService.sendSMS at the moment of send, codex #4211 P2) covers
  // that case regardless of what the operator's phone is today.
  const operator = TwilioService.isKnownOwnerPhone(phone)
    || phoneMatchDigits(process.env.ADMIN_ALERT_PHONE).some((value) => variants.includes(value));
  // Excludes internal/admin alerts (never customer-facing) AND the AI
  // assistant's own auto-replies ('ai_assistant' on the direct send,
  // 'ai_assistant_reply' on its provider-retry queue row). The toll-free
  // AI number answers first-contact strangers by design (isAiNumber makes
  // them compliance-eligible unconditionally above) — including ones whose
  // "message" is actually an unrelated vendor robotext. Without this
  // exclusion, that auto-reply becomes a real outbound sms_log/messages
  // row, which then makes the robotexter's number look like a genuine
  // Waves relationship to every OTHER line's compliance check too,
  // legitimizing its next footer-bearing text there (codex #4211 P1).
  const notInternal = (col) => function notInternalAlert() {
    this.whereNotIn(col, ['internal_alert', 'admin_alert', 'ai_assistant', 'ai_assistant_reply']).orWhereNull(col);
  };
  const notStampedOwnerPhone = (metaCol) => `COALESCE(${metaCol}->>'to_owner_phone_at_send', 'false') <> 'true'`;
  if (!operator) {
    const sent = await db('sms_log')
      .where({ direction: 'outbound' })
      .whereIn('status', ['queued', 'sent', 'delivered'])
      .whereIn(fullDigits('to_phone'), variants)
      .whereRaw("COALESCE(from_phone, '') <> 'push' AND COALESCE(metadata->>'channel', '') <> 'push'")
      .where(notInternal('message_type'))
      .whereRaw(notStampedOwnerPhone('metadata'))
      .first('id');
    if (sent) return true;
    // A push-only unified touchpoint is deliberately threaded as SMS but
    // has no Twilio SID. Require actual provider evidence for this fallback.
    const unified = await db('messages')
      .join('conversations', 'conversations.id', 'messages.conversation_id')
      .where({ 'messages.channel': 'sms', 'messages.direction': 'outbound' })
      .whereIn(fullDigits('conversations.contact_phone'), variants)
      .whereRaw("messages.twilio_sid ~ '^(SM|MM)[0-9a-fA-F]{32}$'")
      .where(function accepted() { this.whereNotIn('messages.delivery_status', ['failed', 'undelivered', 'blocked', 'canceled']).orWhereNull('messages.delivery_status'); })
      .where(notInternal('messages.message_type'))
      .whereRaw(notStampedOwnerPhone('messages.metadata'))
      .first('messages.id');
    if (unified) return true;
  }
  // messaging_suppression is keyed by phone and has no id column: selecting
  // id failed every lookup that reached here, and the fail-open caller then
  // treated every first-contact sender as eligible.
  const suppressed = await db('messaging_suppression')
    .where({ active: true })
    .whereIn(fullDigits('phone'), variants)
    .first('phone');
  return Boolean(suppressed);
}

// Fail-open wrapper: never silently refuses a real STOP over a query error.
// See the comment above `queryOutboundHistory` for why a caller that needs
// to distinguish a genuine match from this fail-open default should await
// the raw query instead.
async function hasOutboundHistory(phone) {
  try {
    return await queryOutboundHistory(phone);
  } catch (err) {
    logger.warn('[sms-compliance] outbound-history check failed; treating sender as eligible', { code: err.code || 'unknown' });
    return true;
  }
}

async function findSingleCustomerByPhone(phone) {
  const key = phoneLookupKey(phone);
  if (!key) return null;

  const matches = await db('customers')
    .whereNull('deleted_at')
    .whereRaw("RIGHT(regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g'), 10) = ?", [key])
    .orderBy('updated_at', 'desc')
    .limit(2);

  if (matches.length === 1) return matches[0];
  if (matches.length > 1) return pickSharedPhoneCustomer(key, phone);
  return null;
}

// Shared-phone link (owner 2026-10-10): the rule lives in services/shared-phone-link.js
// (one matcher for this route and the contact-correction queue). Here only
// the logging; a failed lookup returns null, the same outcome as no mark.
async function pickSharedPhoneCustomer(key, phone) {
  let picked;
  try {
    picked = await require('../services/shared-phone-link').pickMarkedCustomerForPhone(db, key);
  } catch (err) {
    logger.warn(`[sms] shared-phone lookup failed for ${maskPhone(phone)}; not auto-linking inbound SMS`, { code: err.code || 'unknown' });
    return null;
  }
  if (picked.reason === 'none') {
    logger.warn(`[sms] shared-phone: no primary mark for sender phone ${maskPhone(phone)}; not auto-linking inbound SMS`);
    return null;
  }
  if (picked.reason === 'ambiguous') {
    logger.warn(`[sms] shared-phone: more than one customer marked primary for sender phone ${maskPhone(phone)}; ambiguous, not auto-linking inbound SMS`);
    return null;
  }
  logger.info(`[sms] shared-phone: primary mark; sender phone ${maskPhone(phone)} linked to ${picked.customer.id}`);
  // Non-enumerable: never spread into a write or a JSON body. The inbox
  // persist reads it to leave the number's earlier unknown thread alone
  // (codex #6268 r14).
  Object.defineProperty(picked.customer, 'sharedPhoneLinked', { value: true, enumerable: false });
  return picked.customer;
}

async function handleInboundRecruitingReply({
  recruitingReply, requireInboxMessage, from, to, body, messageSid, inboundMedia, inboundTouchpoint,
  claimOwned, persisted, releaseInboundWebhook,
}) {
  requireInboxMessage();
  try {
    await require('../services/recruiting-inbound').recordApplicantReply({
      applicationId: recruitingReply.applicationId, from, to, body, messageSid,
      mediaCount: inboundMedia.length, media: inboundMedia, unifiedMessageId: inboundTouchpoint?.message?.id || null,
    });
    return { status: 200, persisted: true };
  } catch (e) {
    logger.error(`[recruiting-inbound] persistence failed (${e.name || 'Error'}${e.code ? ` ${e.code}` : ''}) — deferring inbound for retry`);
    if (claimOwned && !persisted) await releaseInboundWebhook(messageSid);
    return { status: 503, persisted: false };
  }
}

function runPostPersistCustomerHooks(res, { Body, customer, isAiNumber, smsReaction, courtesyOnly, staffSender, complianceCommand, numberConfig, smsLogEntry }) {
  if (!Body || !customer || isAiNumber) return;
  res.once('finish', () => {
    void require('../services/sms-operational-actions').runSmsOperationalActions()
      .catch(() => logger.warn('[sms-operations] inbound kick deferred to recovery sweep'));
    void require('../services/visit-hold-suggestions').suggestVisitHoldFromText({
      customerId: customer.id, smsLogId: smsLogEntry?.id || null, body: Body,
    }).catch((err) => logger.warn(`[visit-hold-suggest] sms suggestion failed: ${err.code || err.name || 'error'}`));
    if (!smsReaction && !courtesyOnly && !staffSender && !complianceCommand && numberConfig.type !== 'tech_line' && smsLogEntry?.id) {
      void require('../services/review-praise-card').handleInboundSmsForPraise({
        customer, smsLogId: smsLogEntry.id, body: Body, receivedAt: smsLogEntry.created_at,
      }).catch((err) => logger.warn(`[review-praise-card] async check failed: ${err.message}`));
    }
  });
}

// POST /api/webhooks/twilio/sms — inbound SMS webhook
// How the inbound handler must treat a lead-intake result. Extracted and
// exported so the rule is pinnable — it decides whether an inbound text
// reaches the bell/push/owner-forward block at the bottom of the handler.
//   'consumed'                — the machine ANSWERED the customer; it owns
//                               the reply end to end and the handler returns.
//   'continue_without_quote'  — the machine REFUSED TO QUOTE (scope veto)
//                               and said nothing. Quote paths are skipped;
//                               everything else (logging, bell, push,
//                               owner-forward) runs exactly as for any
//                               other inbound message. Suppressing the
//                               draft is a quoting decision, not a reason
//                               to swallow a customer's message.
//   'continue'                — not an intake reply at all.
function intakeOutcome(intakeResult) {
  if (!intakeResult?.handled) return 'continue';
  return intakeResult.terminal ? 'continue_without_quote' : 'consumed';
}


// GATE_ONE_TEXT_PER_CUSTOMER_DAY: no-op with the gate off; never throws into the webhook (the record itself never
// rejects, and loading the module is guarded here).
function recordTrackBounceSafely(sid) {
  try {
    void require('../services/one-text-per-day').recordBouncedTrackText({ sid });
  } catch (e) {
    logger.error(`[twilio-status] tracker bounce record dispatch failed: ${e.message}`);
  }
}

router.post('/sms', async (req, res) => {
  // Whether THIS delivery actually took the dedupe ledger row. Only an owner
  // may release the claim on error (a fail-open delivery must not delete a
  // sibling delivery's good claim). Declared out here so the catch can read it.
  let claimOwned = false;
  // Flipped true once a non-idempotent write keyed to this SID has committed
  // (the inbound sms_log row). After that we must NOT release the claim on a
  // later error — sms_log.twilio_sid is not unique, so a Twilio retry would
  // duplicate the row. Better to keep the (already-logged) message claimed.
  let persisted = false;
  let sourcePersistenceFailed = false;
  let optOutPersistenceFailed = false;
  // Contact-correction queue slot + whether a branch actually ran it.
  // Declared out here so the route-level finally can release an un-run
  // reservation on EVERY exit path (round-15) — early returns, throws, and
  // branches that never reach a fire site all unwind the sender's queue
  // position instead of leaning on the wall-clock backstop.
  let correctionJobId = null;
  let correctionFired = false;
  try {
    const { isEnabled } = require('../config/feature-gates');
    if (!isEnabled('webhooks')) {
      logger.info(`[GATE BLOCKED] Inbound SMS webhook from ${maskPhone(req.body.From)} (gate: webhooks)`);
      return res.type('text/xml').send('<Response></Response>');
    }

    const { From, To, MessageSid } = req.body;
    // An applicant can reply with a quoted job-offer text: the signing link in it is never stored, by any of the
    // inbound writers below (sms_log, the unified message, the recruiting history). utils/offer-link-redaction.js.
    const Body = require('../utils/offer-link-redaction').redactOfferLinks(req.body.Body);
    const smsReaction = isSmsReaction(Body);
    const contactCorrection = require('../services/contact-correction');
    const correctionQueue = require('../services/contact-correction-queue');
    // Ordering token at TRUE entry (codex #3413 r29): the reservation's
    // bigserial id IS source order, so it must be taken before the
    // variable-latency idempotency/spam awaits — two rapid messages could
    // otherwise reserve in the wrong order and the worker would rebase the
    // older write over the newer one. The BODY is withheld until the
    // eligibility gates pass (r27 storage boundary): blocked traffic
    // leaves only a body-less row for the finally to cancel.
    correctionJobId = shouldReserveCorrectionJob(Body, smsReaction)
      ? await correctionQueue.reserveContactCorrectionJob({ senderPhone: From, messageSid: MessageSid })
      : null;
    const schedulingIntent = hasSchedulingIntent(Body);
    // NOT a subset of schedulingIntent (codex #3232 r10): away phrases
    // ("I won't be home") carry no scheduling keyword — the AI auto-reply
    // gates must stand down for these too.
    const rescheduleAsk = Body ? hasRescheduleOrAwayIntent(Body) : false;

    // ── Idempotency claim (must run before spam-block + all side-effects) ──
    // Twilio can redeliver the same MessageSid (edge retry, a slow handler
    // that blew the ~15s timeout, or a FallbackUrl re-hitting us). Claim the
    // SID atomically BEFORE spam-block, so a confirmed redelivery short-circuits
    // before it can re-write blocked_call_attempts / re-log / double-alert /
    // send a second AI auto-reply (RED audit R1). Genuine first deliveries fall
    // through to spam-block as before. Fails open (processable but not owned) so
    // a dedupe outage never drops a message; we release on error only when we
    // actually own the claim.
    const smsClaim = await tryClaimInboundWebhook(MessageSid, 'sms');
    claimOwned = smsClaim.owned;
    if (!smsClaim.processable) {
      logger.info(`[twilio-webhook] Duplicate inbound SMS ${MessageSid} ignored (already processed)`);
      // With concurrent duplicate deliveries, the reservation may be
      // ADOPTED by the claim-winning sibling request (codex #3413 r31) —
      // the loser must not let its finally cancel the row out from under
      // the winner. A true orphan (winner also died) is a body-less
      // reserved row the stale sweep cancels.
      correctionJobId = null;
      return res.type('text/xml').send('<Response></Response>');
    }

    // ── Spam block (must run before any other routing) ──
    const { checkInboundBlock } = require('../middleware/spam-block');
    const blockResult = await checkInboundBlock({ from: From, to: To, channel: 'sms', twilioSid: MessageSid });
    if (blockResult.blocked) return res.type('text/xml').send(blockResult.twiml);

    const numberConfig = TWILIO_NUMBERS.findByNumber(To);

    if (!numberConfig) {
      logger.info(`Inbound SMS to unmanaged number ${To} — ignoring`);
      return res.type('text/xml').send('<Response></Response>');
    }

    // GATE_TECH_STAFF_GUARDS (census M12): a text from an ACTIVE technician's own cell to an office
    // line is a STAFF SENDER. The office still sees it: the inbox row, the legacy log row, the activity
    // row and the owner's unknown-sender text forward all run as today. Only the customer and lead side
    // is skipped (`staffSender` below): the spam screen, the estimator draft and shadow agent, the
    // scheduling shadow, the tracking-line new-lead bell. A number that is also on a customer record
    // is not in the set, a compliance keyword (STOP/START/HELP) keeps its normal handling, and a
    // technician line keeps its own conversation. The keyword half waits for
    // the GATE_SMS_BARE_YES_REPLY decision below (`staffSender`): a bare YES
    // called a reply is no compliance keyword.
    const staffSenderPhone = await require('../services/staff-sender-phones').isStaffTechSender(From)
      && !TWILIO_NUMBERS.isTechLine(To);

    // Eligibility gates passed — attach the body to the entry reservation
    // (codex #3413 r27/r29). A DURABLE row (round-17): a crash from here
    // on is replayed by the queue worker — the recovery for a message
    // whose MessageSid claim is durable but whose detached run died
    // (Twilio's retry is ignored). Whether the sender maps to a linked
    // customer is decided at fire time; unlinked/unused reservations are
    // cancelled (body scrubbed).
    if (correctionJobId) await correctionQueue.attachReservationBody(correctionJobId, Body);
    // Context attaches BEFORE the media await (codex #3413 r35): an MMS
    // fetch/upload can stall, and a crash in that window used to leave a
    // body-only reservation the sweep cancels as context-free while the
    // durable SID claim suppresses Twilio's redelivery — permanently
    // losing the correction. The attach performs its OWN single-customer
    // match, snapshot, and floor capture under one customer lock (r33);
    // the route's later read is for routing only.
    if (correctionJobId) {
      await correctionQueue.attachContactCorrectionContext(correctionJobId, { senderPhone: From });
    }

    const inboundMedia = await uploadTwilioMedia(req.body);
    // Pure courtesy closer ("Thanks!", "Ok great", "👍"): lands in the thread
    // already read, no bell/push/owner forward, no AI auto-reply. The shadow
    // drafter still sees it (knowing when NOT to reply is a judged class).
    // isCourtesyOnly is fail-safe: any question/scheduling/mixed content → false.
    // An attachment is content — a photo captioned "Thanks" stays loud.
    // (Computed after the media upload: needs inboundMedia — hook P0.)
    // Bare affirmatives / 👍 are closers only when OUR last text did not ask
    // a question; that context comes from sms_log, fail-closed (unknown →
    // treated as awaiting an answer → stays loud). The DB read only runs for
    // grammar candidates, never on every inbound.
    let courtesyOnly = false;
    if (!smsReaction && inboundMedia.length === 0 && isCourtesyOnly(Body, { awaitingAnswer: false })) {
      courtesyOnly = isCourtesyOnly(Body, { awaitingAnswer: await lastOutboundAskedQuestion(From, To) });
    }
    // Quiet tapback = explicitly affirmative (Liked/Loved/👍/undo) AND its
    // quoted target asked nothing. "Reacted 👍 to \"Does 9am work?\"" is the
    // ANSWER; "Disliked …" / "Questioned …" / ❓ express concern — all loud
    // (hook P1 ×2). Loud reactions take a dedicated path below: persisted
    // unread + the same guarded bell a text gets, never the business
    // automations (reschedule, lead intake, estimator).
    const quietReaction = smsReaction && (isQuietSmsReaction(Body)
      || await isAffirmativeReactionToAutomatedText(Body, From, To));
    const isAiNumber = ['18559260203', '8559260203'].includes((To || '').replace(/\D/g, ''));
    const onSiteComms = require('../services/onsite-contact-comms');
    const { customer, standaloneReply } = await onSiteComms.resolveInboundCustomerOrStandalone(db, { fromPhone: From, toPhone: To, body: Body, findCustomer: findSingleCustomerByPhone })
      .catch((err) => { sourcePersistenceFailed = true; throw err; });

    // Event-driven health rescore on a hot inbound signal (competitor mention,
    // cancellation, price complaint). Fire-and-forget so it never delays the
    // webhook ack. Defined
    // here so it can fire on BOTH the early-return branches (opt-out/cancel —
    // the strongest churn signal) and the general inbound path.
    const fireEventRescore = (src) => {
      if (!customer?.id || unclearWrongNumber) return;
      void require('../services/customer-intelligence/event-rescore')
        .rescoreOnInboundMessage(customer.id, { source: src })
        .catch(err => logger.debug(`[twilio-webhook] event rescore failed: ${err.message}`));
    };

    // An intent-bearing message from a number with NO linked customer will
    // never fire a correction — release its reserved queue position now.
    if (correctionJobId && !customer?.id) {
      void correctionQueue.cancelContactCorrectionJob(correctionJobId, 'unlinked');
      correctionJobId = null;
    }
    // Stamp the reservation with its SOURCE-TIME context the moment the
    // sender matches (codex #3413 r19): linkage + the match-time CAS
    // baseline. If this process dies before a branch fires, the stale
    // sweep replays exactly what was matched here — it never re-derives
    // linkage from current phone ownership, and a reservation that died
    // before this stamp (or on a pre-match exit path like spam-block) is
    // cancelled instead of promoted. Awaited: an unstamped crash window
    // fails closed, a stamped one replays faithfully.
    const fireContactCorrection = async (smsLogId) => {
      if (!correctionJobId || !customer?.id || unclearWrongNumber) return;
      // Marked synchronously so the route-level finally never cancels a
      // reservation a branch decided to run.
      correctionFired = true;
      // expectedValues: the CAS baseline from the customer row AS MATCHED
      // at webhook entry (round-15) — persisted on the job so an admin
      // edit made while this message waits in the queue reads as a
      // concurrent change even after a deploy. The enqueue is AWAITED
      // before the TwiML ack (round-17): once it commits, the correction
      // survives the process. Fail-soft — an enqueue error leaves the row
      // 'reserved' for the worker's stale sweep to replay, and never
      // affects inbound SMS handling.
      const enqueued = await correctionQueue.enqueueContactCorrectionJob(correctionJobId, {
        customerId: customer.id,
        smsLogId: smsLogId || null,
        // Body rides the queued transition too (r32) — a transiently
        // failed earlier attach must not queue a body-less job. The CAS
        // baseline lives on the row from the r33 single-lock attach.
        body: Body,
      });
      if (enqueued) correctionQueue.kickContactCorrectionQueue();
      else logger.warn(`[contact-correction] enqueue deferred to stale sweep for customer ${customer.id}, sms_log ${smsLogId || 'n/a'}`);
    };

    // Recruiting classification BEFORE the inbox persist (Codex #4623 P0):
    // the unified row must be born typed `job_applicant_reply` so no shared
    // reader ever sees an applicant's reply untyped — not even when they
    // texted a different Waves number whose thread holds no outbound job_*
    // row. A lookup failure fails CLOSED while nothing is persisted yet:
    // release the claim and 503 so Twilio redelivers. Handling of the reply
    // itself still happens further down, AFTER STOP/HELP/START.
    // NOT gated on GATE_RECRUITING_COMMS (Codex r6 P1): the gate is the
    // send / public-link kill switch — applicants texted BEFORE it was turned
    // off can still reply for the evidence window, and those replies must
    // keep classifying from stored evidence. A database with no recruiting
    // tables at all answers "not a recruiting reply" (see the matcher).
    // A standalone compliance command (STOP / START / HELP) must never WAIT
    // on this lookup: a recruiting-store outage can never delay a
    // suppression write (Codex r10 P1). It is still classified best-effort
    // (Codex r22 P2) so the persisted row carries the recruiting type and
    // stays out of technician-visible readers — a lookup failure simply
    // leaves it without the recruiting type; the command branch types it.
    // GATE_SMS_BARE_YES_REPLY: YES is a Twilio opt-in keyword, but a bare YES
    // from a number with nothing to restore is an answer ("Reply YES to
    // book"), not START. Decided once, here, so every carrier-command check
    // below (this recruiting lookup, the STOP/HELP/START branches, the
    // visit-tech relay) treats it as an ordinary text. START and the other
    // opt-in keywords are unchanged.
    // unclearWrongNumber: "sorry wrong number" from a customer on file. Not an opt-out: their texts stay on, the text
    // gets ordinary handling and one office alert asks a person to check the number (owner 2026-12-24).
    const { command: rawOptCommand, unclearWrongNumber, logMetadata: optLogMetadata } = await decideOptCommand({ body: Body, from: From, customer, isReaction: smsReaction, standaloneReply });
    const bareYesReply = rawOptCommand.action === 'opt_in' && rawOptCommand.sourceKeyword === 'YES'
      && require('../config/feature-gates').smsBareYesReplyLive?.() === true
      && await require('../services/messaging/bare-yes-reply').bareYesIsReply({ phone: normalizeE164(From) || From, customerId: customer?.id || null });
    if (bareYesReply) logger.info(`[sms-optin] bare YES from ${maskPhone(From)} handled as a reply (nothing to re-subscribe)`);
    const complianceCommand = Boolean(rawOptCommand.action) && !bareYesReply;
    const staffSender = staffSenderPhone && !complianceCommand;
    if (staffSender) logger.info(`[sms] inbound from an active technician's phone ${maskPhone(From)} — staff sender, kept in the inbox, no customer or lead handling`);
    let recruitingReply = null;
    if (complianceCommand) {
      recruitingReply = await require('../services/recruiting-inbound').matchApplicantReply(From, To).catch((e) => {
        logger.warn(`[recruiting-inbound] match failed on a compliance command (${e.name || 'Error'}${e.code ? ` ${e.code}` : ''}) — proceeding without recruiting type`);
        return null;
      });
    }
    try {
      if (!complianceCommand) {
        recruitingReply = await require('../services/recruiting-inbound').matchApplicantReply(From, To);
      }
    } catch (e) {
      // Fail CLOSED only where it matters (local audit P1): a phone that is
      // plausibly an applicant (open-application snapshot, or no snapshot
      // available at all) defers for a Twilio retry — release the claim and
      // 503 with nothing persisted. Every other phone continues on the
      // ordinary path so a recruiting-store hiccup never stalls the whole
      // inbound pipeline.
      const plausible = await require('../services/recruiting-inbound').isPlausibleRecruitingPhone(From).catch(() => null);
      if (plausible !== false) {
        logger.error(`[recruiting-inbound] match failed (${e.name || 'Error'}${e.code ? ` ${e.code}` : ''}) — deferring inbound for retry`);
        if (claimOwned && !persisted) await releaseInboundWebhook(MessageSid);
        return res.status(503).type('text/xml').send('<Response></Response>');
      }
      logger.warn(`[recruiting-inbound] match failed (${e.name || 'Error'}${e.code ? ` ${e.code}` : ''}) — not a known applicant phone, continuing on the ordinary path`);
      recruitingReply = null;
    }

    // The unified inbox is required before acknowledging an accepted SMS.
    // STOP suppression still runs below if this write fails; all other effects
    // wait for a durable message so redelivery can safely resume processing.
    const inboundTouchpoint = await require('../services/conversations').recordTouchpoint({
      customerId: customer?.id,
      // A mark-linked shared-phone sender joins the customer's thread with
      // THIS message only; the number's earlier unknown thread is kept
      // (codex #6268 r14).
      preserveUnknownThread: customer?.sharedPhoneLinked === true,
      channel: 'sms', ...onSiteComms.standaloneTouchpointPatch(standaloneReply),
      ourEndpointId: To,
      contactPhone: From,
      direction: 'inbound',
      body: Body,
      authorType: 'customer',
      twilioSid: MessageSid,
      media: inboundMedia,
      // Reactions and pure courtesy closers never needed a human to "open"
      // them — write the row already read so the Messages unread dot and
      // the Unread chip only count messages that want an answer.
      isRead: quietReaction || courtesyOnly,
      // Loud reactions are typed as ordinary inbound so the unanswered digest
      // and completion guard count them (codex r3).
      messageType: recruitingReply ? 'job_applicant_reply' : (quietReaction ? 'sms_reaction' : undefined),
      metadata: { location: numberConfig?.label, numberType: numberConfig?.type, ...onSiteComms.standaloneMetadataPatch(standaloneReply), ...(courtesyOnly ? { courtesyOnly: true } : {}), ...(recruitingReply ? { job_application_id: recruitingReply.applicationId } : {}) },
    }).catch(() => {});

    sourcePersistenceFailed = !inboundTouchpoint?.message?.id;
    const requireInboxMessage = () => {
      if (sourcePersistenceFailed) throw new Error('Inbound SMS inbox persistence failed');
    };
    const requireInboxMessageType = async (messageType, sourceCreatedAt = null) => {
      requireInboxMessage();
      const recruitingType = String(inboundTouchpoint.message.message_type || '').startsWith('job_');
      // Recruiting commands stay admin-only; command readers already exclude job_*.
      if (recruitingType && !sourceCreatedAt) return;
      const patch = { updated_at: new Date() };
      if (!recruitingType) patch.message_type = messageType;
      // A delayed STOP retry must keep the original receipt chronology, while
      // an on-time canonical write retains its earlier source timestamp.
      if (sourceCreatedAt) {
        patch.created_at = db.raw('LEAST(created_at, ?::timestamptz)', [sourceCreatedAt]);
      }
      const typed = await updateByTwilioSid(MessageSid, patch).catch(() => null);
      if (!typed?.id) {
        sourcePersistenceFailed = true;
        throw new Error('Inbound SMS inbox command persistence failed');
      }
    };

    // ── Resolve the sender relationship FIRST, before any screening or
    // opt-out handling (codex round 3 design fix, 2026-09-11 — see the PR's
    // "Consent-before-classification" section). One lookup answers both
    // "is this sender compliance-eligible" (STOP/HELP/START handling below)
    // and, further down, "is this sender a classifier candidate at all":
    // a known caller record covers the primary phone AND the three
    // service-contact slots AND secondary_phone (known-caller-phone.js),
    // a strict superset of `customer` (customers.phone-only). Fails OPEN to
    // eligible on a query error so a real STOP is always honored.
    let knownCallerRecord = null;
    let knownCallerLookupFailed = false;
    try {
      knownCallerRecord = await require('../utils/known-caller-phone').findKnownCallerCustomer(db, From);
    } catch { knownCallerLookupFailed = true; }
    // The outbound-history query only runs while the relationship is STILL
    // unresolved — the AI line or a known caller record already answers
    // eligibility on their own, so an unlinked-prospect scan of sms_log
    // (no index on to_phone; see the PR report) never runs for them
    // (codex P1, restoring the pre-round-2 `||` short-circuit). Queried
    // directly (not through the `hasOutboundHistory` fail-open wrapper) so a
    // genuine positive MATCH can be told apart from the wrapper's fail-open
    // default.
    let outboundHistoryMatch = false;
    let outboundHistoryLookupFailed = false;
    if (!isAiNumber && !staffSender && !knownCallerLookupFailed && !knownCallerRecord) {
      try {
        outboundHistoryMatch = await queryOutboundHistory(From);
      } catch (err) {
        outboundHistoryLookupFailed = true;
        logger.warn('[sms-compliance] outbound-history check failed; treating sender as eligible', { code: err.code || 'unknown' });
      }
    }
    // Compliance-eligible: a sender Waves has actually messaged (the AI
    // line, a known caller record, or genuine outbound history), OR a
    // lookup that failed and fails OPEN so a real STOP is never silently
    // refused.
    // The recruiting ledger is durable proof Waves texted this phone even
    // when the best-effort sms_log / unified writes both failed (Codex r11
    // P1): an applicant's STOP must be honored. Consulted for eligibility
    // ONLY — never routes the command through the recruiting reply flow.
    // Fails OPEN (eligible) on a lookup error, like the other evidence.
    let recruitingLedgerEvidence = false;
    let recruitingLedgerLookupFailed = false;
    try {
      recruitingLedgerEvidence = await require('../utils/recruiting-thread-scope').isRecruitingPhone(From);
    } catch (e) {
      recruitingLedgerLookupFailed = true;
    }
    const partnerState = await require('../services/referral-partners').resolveInboundPartnerState({ from: From, customer, standaloneReply, knownCallerRecord, staffSender, recruitingReply });
    const complianceEligible = isAiNumber || staffSender || Boolean(knownCallerLookupFailed || knownCallerRecord)
      || outboundHistoryMatch || outboundHistoryLookupFailed || recruitingLedgerEvidence || recruitingLedgerLookupFailed || partnerState.complianceEligible;

    // ── STOP / UNSUBSCRIBE / HELP / START keyword handling ──
    // Consent runs BEFORE the classifier, and ONLY for eligible senders, on
    // the FULL untouched text: a real customer's or known prospect's STOP is
    // honored immediately — no model call, no model wait, no footer
    // stripping. A NON-eligible sender's opt-out-shaped phrasing is never
    // checked here at all: their full text (footer included) goes to the
    // classifier below, and the model alone decides solicitation vs. a
    // genuine message. Bypass out of enforcement exists ONLY for eligible
    // senders, so a vendor's own "Reply STOP to stop messages." footer can
    // no longer earn a false opt-out this way (fixes codex round 3 P0
    // 3987949450 / P1 3987949459 — the 2026-07-23 incident class). A first-
    // contact stranger's body was already never scanned before this
    // redesign (audit 2026-09-09); this just removes the regex machinery
    // that used to try to protect that same boundary from inside the
    // detector.
    // A bare YES the GATE_SMS_BARE_YES_REPLY rule called a reply (above)
    // carries no command.
    const optCommand = complianceEligible && !bareYesReply
      ? rawOptCommand
      : { action: null };

    // Save the inbox message before any classifier await: the durable SID
    // claim suppresses retries even if the process dies during a model call.
    // On failure only STOP suppression may precede the retryable response.
    if (optCommand.action !== 'opt_out') requireInboxMessage();
    // Raised before any branch can consume the text. Its row carries the text, so no second row is written for it.
    const { alreadyAlerted, bellCustomer } = await raiseWrongNumberCheck({ unclearWrongNumber, customer, body: Body, messageSid: MessageSid });
    let solicitation = null;
    let verdictMessage = null;
    try {
      const screen = require('../services/sms-solicitation-classifier');
      const solicitationMode = screen.classifierMode();
      // A sender the office tagged as spam: the same
      // silencing path as an enforced screen verdict, with a manual verdict and
      // no model call. Staff, the AI line, reactions, photos, an empty body, a
      // carrier keyword or command, an applicant, and any sender with a customer
      // record keep ordinary handling; an open lead is checked inside the call.
      // A lookup error reads as not tagged (fails open).
      const taggedVerdict = inboundTouchpoint?.message?.id && MessageSid
        ? await require('../services/sms-spam-tag').verdictForNewText({
          phone: From, body: Body, rawOptCommand, optCommand, isAiNumber, staffSender, smsReaction,
          hasMedia: inboundMedia.length > 0, recruitingReply: Boolean(recruitingReply),
          hasCustomerRecord: Boolean(customer || knownCallerRecord || knownCallerLookupFailed),
        })
        : null;
      if (taggedVerdict) {
        verdictMessage = await updateByTwilioSid(MessageSid, {
          metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ spam_verdict: taggedVerdict })]),
          updated_at: new Date(),
        });
        solicitation = taggedVerdict;
      }
      // `!complianceEligible` — an eligible sender (known relationship or
      // outbound history) never reaches the classifier at all, consent or
      // not (contract: known primary/secondary/service-contact numbers and
      // the AI line bypass the classifier). `!inboundMedia.length` — codex
      // P1 pre-push, 2026-09-11: the screen only ever reads `Body`, the
      // caption text. An MMS attachment's own content (a photo, a flyer) is
      // never classified, so a caption that merely LOOKS like a pitch
      // ("Check out our new service!" alongside a photo of an actual
      // completed pest-control job at a referred property) could get the
      // whole message — attachment included — silenced on caption text
      // alone. Skipping the screen entirely for any inbound carrying media
      // is the safe default: no verdict, no enforcement, ordinary handling
      // (alerts/lead intake) proceeds.
      if (!solicitation && inboundTouchpoint?.message?.id && MessageSid && solicitationMode !== 'off' && !complianceEligible && !smsReaction && !inboundMedia.length && Body) {
        solicitation = await screen.screenInboundSms({ body: Body, isReaction: smsReaction, isAiLine: isAiNumber });
        if (solicitation) {
          // NOT marked read here even when enforced — see the deferred
          // read-mark right after the legacy sms_log row persists, below.
          verdictMessage = await updateByTwilioSid(MessageSid, {
            metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ spam_verdict: solicitation })]),
            updated_at: new Date(),
          });
        }
      }
    } catch { logger.warn('[sms-solicitation] screen failed; continuing normal handling'); }
    const solicitationEnforced = Boolean(solicitation?.enforced && verdictMessage?.id);
    const solicitationMeta = solicitation ? { spam_verdict: { ...solicitation, enforced: solicitationEnforced } } : {};

    if (optCommand.action === 'opt_out') {
      const normalizedFrom = normalizeE164(From);
      optOutPersistenceFailed = true;
      const optOut = await require('../services/messaging/inbound-optout').applyInboundOptout({
        messageSid: MessageSid,
        phone: normalizedFrom || From,
        customerId: customer?.id || null,
        reason: optCommand.reason,
        source: `twilio_webhook_${optCommand.detectionMethod}`,
        capturedBody: Body,
      });
      optOutPersistenceFailed = false;
      // Receipt + suppression + recipient decline + prefs commit atomically.
      // A replay after START must not apply those consent effects again.
      // Stop before logs, alerts, corrections, or a successful TwiML response.
      await requireInboxMessageType('opt_out', optOut.appliedAt);

      let optOutSmsLogId = null;
      try {
        const inserted = await db('sms_log').insert({
          customer_id: customer?.id || null, direction: 'inbound', from_phone: From, to_phone: To,
          message_body: Body, twilio_sid: MessageSid, status: 'received', message_type: 'opt_out',
          created_at: optOut.appliedAt,
          metadata: JSON.stringify({
            ...solicitationMeta,
            opt_out_reason: optCommand.reason,
            detection_method: optCommand.detectionMethod,
            source_keyword: optCommand.sourceKeyword,
          }),
        }).returning('id');
        optOutSmsLogId = inserted?.[0]?.id ?? inserted?.[0] ?? null;
      } catch { /* logging is best-effort, as before */ }
      // A natural-language opt-out can still CONTAIN an explicit contact
      // correction ("Please stop texting me; my email is wrong, use …") —
      // this return is unreachable by the correction block below, so it
      // enqueues here too (codex #3413 r23). The opt-out governs comms;
      // it does not void a stated data fix. Linked customers only, as
      // everywhere (fireContactCorrection no-ops for unmatched senders).

      if (customer) {
        await db('activity_log').insert({
          customer_id: customer.id, action: 'sms_opt_out',
          description: `${customer.first_name} ${customer.last_name} unsubscribed from SMS (${optCommand.detectionMethod})`,
          metadata: JSON.stringify({
            opt_out_reason: optCommand.reason,
            detection_method: optCommand.detectionMethod,
            source_keyword: optCommand.sourceKeyword,
          }),
        }).catch(() => {});
      }

      // An opt-out / "CANCEL" is the strongest churn signal there is — rescore
      // and alert the owner now rather than waiting for the nightly pipeline.
      // (The alert is internal to the owner, unaffected by the SMS opt-out.)
      fireEventRescore('sms_opt_out');

      // NEVER on a wrong-number declaration (codex #3413 r25): "Wrong
      // number. The email is wrong; change it to …" invalidates the
      // sender-identity anchor — the matched customer is the number's
      // FORMER owner, and a correction from the new holder must not touch
      // their record. The un-fired reservation is released by the
      // route-level finally.
      if (optCommand.reason !== 'wrong_number') {
        await fireContactCorrection(optOutSmsLogId);
      }

      await mirrorApplicantSmsCompliance({
        from: From,
        body: Body,
        messageSid: MessageSid,
        stage: 'applicant_opt_out',
        code: optCommand.reason,
        revokeOfferConsent: true,
      });

      if (optOut.applied) {
        await notifyInboundOptOut({ customer, from: From, body: Body, optCommand, messageSid: MessageSid });
      }

      return res.type('text/xml').send(
        optOut.applied
          ? `<Response><Message>You've been unsubscribed from Waves SMS. Reply START to re-subscribe.</Message></Response>`
          : '<Response></Response>'
      );
    }

    // HELP/INFO: the opt-in ask copy advertises "HELP for help" — answer it
    // (carrier compliance) instead of letting it fall into normal routing.
    const { detectHelp, HELP_RESPONSE_TEMPLATE } = require('../services/messaging/opt-out-detector');
    if (complianceEligible && detectHelp(Body).help) {
      await requireInboxMessageType('help_request');
      await db('sms_log').insert({
        customer_id: customer?.id || null, direction: 'inbound', from_phone: From, to_phone: To,
        message_body: Body, twilio_sid: MessageSid, status: 'received', message_type: 'help_request',
      }).catch(() => {});
      const xmlEscape = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      // A HELP command can still CONTAIN a correction ("HELP. My email is
      // wrong; use …") — enqueue like the other consumed branches (r35).
      await fireContactCorrection(null);
      return res.type('text/xml').send(`<Response><Message>${xmlEscape(HELP_RESPONSE_TEMPLATE)}</Message></Response>`);
    }

    if (optCommand.action === 'opt_in') {
      await requireInboxMessageType('opt_in');
      const normalizedFrom = normalizeE164(From);
      // The inbound log lands BEFORE the clear (codex #3495 P1): a late
      // 21610 callback's post-write recheck discovers a concurrent START by
      // this row. With clear-first, a START against a not-yet-existing
      // suppression row no-opped AND left no marker, so a redelivered 21610
      // interleaving there could re-suppress an opted-in recipient with
      // nothing to find. Log-then-clear closes the ordering: either the
      // 21610 wrote first (this clear removes it) or the 21610 runs later
      // (its recheck sees this logged START and undoes itself).
      // Marker + clear are ATOMIC under the same per-phone advisory lock
      // the 21610 recorders take (hook P1): with the lock, a concurrent
      // callback either commits first (this clear removes its row and the
      // tombstone timestamps the opt-in) or blocks until this commits and
      // then finds the START row/tombstone in its recheck. A failed log
      // insert no longer strands the ordering — the clearance TOMBSTONE
      // clearSuppression upserts is itself the durable marker, written in
      // the same transaction. The opt-in itself must never fail: any
      // transaction error falls back to the plain (unlocked) clear.
      const optInPhone = normalizedFrom || From;
      // Derived consent state (recipient confirm + prefs restore) applies
      // INSIDE the same advisory-locked transaction as the clear (hook P1):
      // written afterwards unlocked, a newer 21610 could take the lock,
      // suppress, decline the recipient, and flip prefs off — and these
      // stale START writes would then overwrite that newer verdict. In-trx
      // fail-loud: markRecipientOptin returns FALSE on a swallowed SQL
      // error that has already aborted the transaction (hook r12 trap).
      const applyStartDerivedState = async (dbh, { failLoud }) => {
        const confirmed = await require('../services/recipient-optin')
          .markRecipientOptin(optInPhone, 'confirmed', { dbh });
        if (failLoud && confirmed === false) {
          throw Object.assign(new Error('recipient confirm write reported failure'), { code: 'recipient_confirm_failed' });
        }
        if (customer) {
          await dbh('notification_prefs')
            .insert({ customer_id: customer.id, sms_enabled: true })
            .onConflict('customer_id')
            .merge({ sms_enabled: true });
        }
      };
      let optInLanded = true;
      try {
        await db.transaction(async (trx) => {
          await trx.raw("SELECT pg_advisory_xact_lock(hashtext('twilio_21610'), hashtext(?::text))", [optInPhone]);
          await trx('sms_log').insert({
            customer_id: customer?.id || null, direction: 'inbound', from_phone: From, to_phone: To,
            message_body: Body, twilio_sid: MessageSid, status: 'received', message_type: 'opt_in',
            metadata: JSON.stringify({
              detection_method: optCommand.detectionMethod,
              source_keyword: optCommand.sourceKeyword,
            }),
          });
          // NO swallowed catch inside the transaction — a failed insert has
          // already ABORTED it (the trap this PR hit twice); let it throw
          // into the fallback below, where the plain clear still lands the
          // opt-in and the tombstone still timestamps it.
          const cleared = await clearSuppression({
            phone: optInPhone,
            source: `twilio_webhook_${optCommand.detectionMethod}`,
            dbh: trx,
          });
          if (cleared?.ok === false) {
            throw Object.assign(new Error('clearSuppression reported failure'), { code: 'suppression_clear_failed' });
          }
          await applyStartDerivedState(trx, { failLoud: true });
        });
      } catch (optInErr) {
        // Retry UNDER THE SAME LOCK without the marker insert (hook P1: an
        // unlocked fallback clear can interleave with a 21610 transaction
        // that read before this tombstone lands, re-suppressing an
        // explicitly opted-in recipient). The common abort cause is the
        // sms_log insert; the clearance tombstone alone is the durable
        // marker, so the retry drops the insert but keeps the serialization.
        logger.error(`[sms-optin] locked clear failed (${optInErr.code || optInErr.message}) — retrying under the lock without the marker insert`);
        try {
          await db.transaction(async (trx) => {
            await trx.raw("SELECT pg_advisory_xact_lock(hashtext('twilio_21610'), hashtext(?::text))", [optInPhone]);
            const cleared = await clearSuppression({
              phone: optInPhone,
              source: `twilio_webhook_${optCommand.detectionMethod}`,
              dbh: trx,
            });
            if (cleared?.ok === false) {
              throw Object.assign(new Error('clearSuppression reported failure'), { code: 'suppression_clear_failed' });
            }
            await applyStartDerivedState(trx, { failLoud: true });
          });
        } catch (retryErr) {
          // Both locked attempts failed — the DB itself is misbehaving (a
          // concurrent 21610 writer is in the same storm). The opt-in must
          // never be dropped: land the plain clear as the last resort,
          // with the derived state best-effort behind it.
          logger.error(`[sms-optin] locked retry also failed (${retryErr.code || retryErr.message}) — last-resort plain clear`);
          const lastResort = await clearSuppression({
            phone: optInPhone,
            source: `twilio_webhook_${optCommand.detectionMethod}`,
          });
          // clearSuppression swallows DB errors to { ok: false } — the
          // last resort must not report success on top of a failed clear
          // (hook #3495 r17): suppression would stay ACTIVE while the
          // customer is told START worked and nothing alerts anyone.
          // Fail LOUD to the admin bell (the compliance backstop rings
          // even when the bell policy would mute 'system'), skip the
          // derived consent restore (it must not outrank a standing
          // suppression), and leave the failure in the log.
          if (lastResort?.ok === false) {
            optInLanded = false;
            logger.error(`[sms-optin] LAST-RESORT clear also failed for ${maskPhone(From)} — suppression may still be active after an explicit START`);
            try {
              await require('../services/notification-service').notifyAdmin(
                'system',
                'START opt-in could not be recorded',
                `An explicit START from ${maskPhone(From)} could not clear the SMS suppression after three attempts (DB errors). The number may still be blocked — clear the suppression by hand from the do-not-text list.`,
                { bell: true, metadata: { source: `twilio_webhook_${optCommand.detectionMethod}` } },
              );
            } catch (notifyErr) {
              logger.error(`[sms-optin] opt-in failure notify also failed: ${notifyErr.message}`);
            }
          } else {
            try {
              await db.transaction(async trx => {
                await trx.raw("SELECT pg_advisory_xact_lock(hashtext('twilio_21610'), hashtext(?::text))", [optInPhone]);
                const standing = await trx('messaging_suppression').where({ phone: optInPhone }).first('active');
                if (standing?.active === false) await applyStartDerivedState(trx, { failLoud: true });
              });
            } catch (e) { logger.error(`[sms-optin] derived-state fallback failed: ${e.message}`); }
          }
        }
      }
      // Success reporting is gated on the clear actually landing (hook
      // #3495 r17): after a failed last-resort clear the suppression may
      // still be ACTIVE — logging, timeline-stamping, and replying
      // "re-subscribed" would all misreport it, and nothing else would
      // surface the miss (the admin bell above owns that). The reply then
      // stays factual: the request was received, not honored yet.
      if (optInLanded) {
        logger.info(`[sms-optin] ${customer ? `Customer ${customer.id}` : `Unknown sender ${maskPhone(From)}`} re-subscribed to SMS`);
        // (inbound sms_log row inserted above, BEFORE the clear — see the
        // ordering comment at the top of this branch.)
        if (customer) {
          await db('activity_log').insert({
            customer_id: customer.id, action: 'sms_opt_in',
            description: `${customer.first_name} ${customer.last_name} re-subscribed to SMS`,
          }).catch(() => {});
        }
        await mirrorApplicantSmsCompliance({
          from: From,
          body: Body,
          messageSid: MessageSid,
          stage: 'applicant_opt_in',
        });
      }

      // A START/opt-in can still CONTAIN a correction ("START. My email
      // changed to …") — enqueue like the other consumed branches (r35).
      await fireContactCorrection(null);

      return res.type('text/xml').send(optInLanded
        ? `<Response><Message>You've been re-subscribed to Waves SMS.</Message></Response>`
        : `<Response><Message>We received your request to receive texts from Waves. Our office will confirm your subscription shortly.</Message></Response>`);
    }

    // ── Recruiting & referral partner replies (placed AFTER STOP/HELP/START):
    if (recruitingReply) {
      const recOut = await handleInboundRecruitingReply({
        recruitingReply, requireInboxMessage, from: From, to: To, body: Body,
        messageSid: MessageSid, inboundMedia, inboundTouchpoint, claimOwned, persisted, releaseInboundWebhook,
      });
      if (recOut.persisted) persisted = true;
      return res.status(recOut.status).type('text/xml').send('<Response></Response>');
    }
    const partnerOut = await require('../services/referral-partners').handleInboundPartnerOutcome({
      partnerState, from: From, to: To, body: Body, messageSid: MessageSid, numberConfig, inboundMedia,
      requireInboxMessageType, isRead: Boolean(quietReaction || courtesyOnly), claimOwned, persisted, releaseInboundWebhook,
    });
    if (partnerOut.handled) {
      if (partnerOut.persisted) persisted = true;
      return res.status(partnerOut.status).type('text/xml').send('<Response></Response>');
    }

    if (smsReaction) {
      await db('sms_log').insert({
        customer_id: customer?.id || null,
        direction: 'inbound', from_phone: From, to_phone: To,
        message_body: Body, twilio_sid: MessageSid, status: 'received',
        message_type: quietReaction ? 'sms_reaction' : 'inbound', // loud = ordinary inbound for the watchers
        is_read: quietReaction, // closers read on arrival — mirrors the unified messages row
        metadata: JSON.stringify({
          locationId: numberConfig.locationId,
          source: numberConfig.type,
          domain: numberConfig.domain,
          media: inboundMedia, ...onSiteComms.standaloneMetadataPatch(standaloneReply),
        }),
      }).catch(() => {});
      if (!quietReaction) {
        // Same SELECT→INSERT window as the general path: if the thread was
        // read while this legacy row was being written, mirror it now.
        const readNow = await db('messages').where({ channel: 'sms', twilio_sid: MessageSid }).first('is_read')
          .then((r) => r?.is_read === true).catch(() => false);
        if (readNow) await db('sms_log').where({ twilio_sid: MessageSid, direction: 'inbound' }).update({ is_read: true }).catch(() => {});
      }

      logger.info('[sms-intent] SMS reaction detected; skipping automated inbound handling');
      if (!quietReaction && !isAiNumber) {
        // Loud reaction (answer to a question, or a dislike/question mark):
        // same alert lifecycle as a text — guarded thread bell for known
        // customers on any customer-facing number, legacy owner forward when
        // the bell didn't land — then stop: no reschedule/lead/estimator
        // automation ever sees a tapback (codex r2/r3).
        let landed = false;
        if (customer && TWILIO_NUMBERS.isCustomerFacingSmsLine(numberConfig, To)) {
          try {
            const stats = await ringSmsReplyBell({ customer, From, MessageSid, message: Body, isReaction: true, techLine: techLineOf(numberConfig, To) });
            landed = Boolean(stats && !stats.error && (stats.suppressed || stats.bellWritten || Number(stats.push?.sent || 0) > 0));
          } catch (e) {
            if (e.alreadyRead) landed = true;
            else logger.error(`[notifications] sms_reply (reaction) trigger failed: ${e.message}`);
          }
        }
        if (!landed && !(From === process.env.ADAM_PHONE && To === process.env.ADAM_PHONE)) {
          await recordInboundTextAlert({ customer, From, MessageSid, Body });
        }
        // A loud tapback on a tech line reaches the holder too (same card as a
        // text — codex #4053 r2 P2); quiet ones stay silent everywhere.
        if (numberConfig.type === 'tech_line') {
          await require('../services/tech-line').notifyTechLineText({
            lineNumber: To, from: From, body: Body, customer, mediaCount: inboundMedia.length, standaloneReply, messageSid: MessageSid,
          }).catch((e) => logger.warn(`[tech-line] reaction notify failed: ${e.message}`));
        }
      }
      return res.type('text/xml').send('<Response></Response>');
    }

    // Persist the shared source BEFORE either reply consumer performs work.
    // Every ordinary inbound path, including a consumed reply, keeps this row.
    const messageType = numberConfig.type === 'domain_tracking' ? 'domain_lead'
      : numberConfig.type === 'van_tracking' ? 'van_lead' : 'inbound';

    // The unified row was written above; if the thread was opened in the
    // meantime that row is already read and this legacy row must agree, or
    // it would sit unread forever (no later mirror can find it — hook P1).
    const unifiedAlreadyRead = await db('messages').where({ channel: 'sms', twilio_sid: MessageSid }).first('is_read')
      .then((r) => r?.is_read === true).catch(() => false);
    const [smsLogEntry] = await db('sms_log').insert({
      customer_id: customer?.id || null,
      direction: 'inbound', from_phone: From, to_phone: To,
      message_body: Body, twilio_sid: MessageSid, status: 'received',
      message_type: messageType,
      // Courtesy closers are read on arrival in the legacy log too, so the
      // sms_log-backed unread counts agree with the unified messages row.
      ...((courtesyOnly || unifiedAlreadyRead || solicitationEnforced) ? { is_read: true } : {}),
      metadata: JSON.stringify({
        ...solicitationMeta, locationId: numberConfig.locationId, source: numberConfig.type, domain: numberConfig.domain,
        media: inboundMedia, ...onSiteComms.standaloneMetadataPatch(standaloneReply), ...(courtesyOnly ? { courtesyOnly: true } : {}), ...optLogMetadata,
      }),
    }).returning(['id', 'created_at']).catch(() => {
      sourcePersistenceFailed = true;
      throw new Error('inbound_sms_source_unavailable');
    });
    // Close the SELECT→INSERT window (hook P1): if the thread was read between
    // the check above and this insert, the read mirror found no legacy row —
    // re-check now that the row exists and mirror the state ourselves.
    if (!courtesyOnly && !unifiedAlreadyRead && !solicitationEnforced && smsLogEntry?.id) {
      const readNow = await db('messages').where({ channel: 'sms', twilio_sid: MessageSid }).first('is_read')
        .then((r) => r?.is_read === true).catch(() => false);
      if (readNow) await db('sms_log').where({ id: smsLogEntry.id }).update({ is_read: true }).catch(() => {});
    }
    // The inbound message is now durably recorded — releasing the claim on a
    // later error would let a retry duplicate this row (twilio_sid not unique).
    persisted = true;

    // Mark the UNIFIED copy read only now that the legacy sms_log row (just
    // above, in the same insert) is durably persisted — codex P1, 2026-09-11:
    // marking it read at classification time, well before this insert, meant
    // a worker crash in between left only a read unified copy behind: the
    // durable webhook claim stayed owned, so Twilio's retry was rejected as a
    // duplicate and the legacy row, alert, and downstream handling never
    // existed. Best-effort — the legacy row is already correct either way.
    if (solicitationEnforced) {
      await updateByTwilioSid(MessageSid, { is_read: true, read_at: new Date() }).catch(() => {});
    }

    // Unknown-sender typed shadow (sms_solicitation.v1, GATE_TYPED_DECISIONS,
    // dark): evidence for GATE_SMS_SPAM_CLASSIFIER before it is flipped. The
    // same texts its screen above would see (not complianceEligible: no known
    // relationship or outbound history and not the AI line; no reaction; no
    // media), whatever that gate's mode, recorded beside the screen's regex
    // marker and, when it ran, its own verdict. Registered BEFORE the
    // enforcement stop below so a text the screen silences (true mode) is
    // shadowed too: its false positives are what this evidence must show
    // (pre-push audit P1). After the response; changes nothing.
    if (Body && !smsReaction && inboundMedia.length === 0 && !complianceEligible && smsLogEntry?.id) {
      res.once('finish', () => {
        void Promise.resolve().then(() => require('../services/typed-decisions/sms-shadow').shadowUnknownSenderSms({
          smsLogId: smsLogEntry.id,
          body: Body,
          verdict: solicitation,
          fromPhone: From,
          toPhone: To,
          receivedAt: smsLogEntry.created_at,
        })).catch((err) => logger.warn(`[typed-decisions] unknown-sender sms shadow failed: ${err.message}`));
      });
    }

    // A manual tag can be undone while this text is in
    // flight. Re-read it now that both rows exist: either this read sees the
    // undo and the text gets ordinary handling, or the undo's own scan, which
    // runs after its delete, sees these rows and clears them.
    const tagReleased = solicitationEnforced && solicitation?.method === 'manual'
      && await require('../services/sms-spam-tag').releaseIfUntagged({ phone: From, messageSid: MessageSid, smsLogId: smsLogEntry?.id });

    // Keep both source rows, then stop before lead creation, quoting,
    // notifications or any auto-reply. This also covers tracking/tech lines.
    if (solicitationEnforced && !tagReleased) return res.type('text/xml').send('<Response></Response>');
    if (standaloneReply) { res.type('text/xml').send('<Response></Response>'); void ringInboundNotifications({ customer, staffSender, smsReaction, courtesyOnly, isAiNumber, numberConfig, To, From, MessageSid, Body, mediaCount: inboundMedia.length, smsLogEntry, standaloneReply, skipLeadDraft: true, skipHouseholdLink: true, allowTrackingLines: true }); return; }

    // Test answer in the customer's language (GATE_SMS_ANY_LANGUAGE_TRIAL, read inside; its own
    // gate): registered here, right after the source row is kept and before any consuming branch
    // (reschedule reply, lead intake) returns, so those texts are sampled too; started on response
    // finish (like the typed-decisions shadow) so it reads the customer's state after that branch
    // committed. Stored for the owner to read, never sent; nothing waits on it.
    if (Body && customer && !smsReaction && !isAiNumber && numberConfig.type === 'location') {
      const trialInput = { inboundMessage: Body, fromPhone: From, customer, smsLogId: smsLogEntry?.id || null, hasMedia: inboundMedia.length > 0 };
      res.once('finish', () => {
        void require('../services/sms-translation').runTranslationTrial(trialInput)
          .catch((err) => logger.warn(`[sms-translation] async trial failed: ${err.code || err.name || 'error'}`));
      });
    }

    // Visit tech relay (GATE_CUSTOMER_TEXT_TO_VISIT_TECH, census M3): a known
    // customer's text to an office line during their visit today also reaches
    // that visit's technician as a tech-home card + push
    // (services/visit-tech-relay.js). Registered here, before any consuming
    // branch (reschedule reply, lead intake) returns, so "please call first,
    // the dog is out" reaches the technician even when a reschedule offer
    // consumes it (Codex #6760 r1); started on response finish. A known caller
    // record covers the service-contact and second phones too; the relay
    // itself resolves the number to its ONE customer across every phone slot
    // (a shared number relays nothing). The AI customer-chat line stays AI-only
    // (Codex #6760 security review). The office path is unchanged; nothing is
    // sent to the customer.
    if (numberConfig.type !== 'tech_line' && !isAiNumber && (customer || knownCallerRecord) && (Body || inboundMedia.length)
      && !smsReaction && !courtesyOnly && !staffSender && !complianceCommand
      && require('../config/feature-gates').customerTextToVisitTechLive?.()) {
      const relayInput = { from: From, body: Body, mediaCount: inboundMedia.length, messageSid: MessageSid };
      res.once('finish', () => {
        const relay = require('../services/visit-tech-relay');
        void relay.relayCustomerTextToVisitTech(relayInput)
          .catch((err) => logger.warn(`[visit-tech-relay] relay failed (${relay.errorTag(err)})`));
      });
    }

    // The same post-ack kick covers both consumed replies and the ordinary path.
    runPostPersistCustomerHooks(res, { Body, customer, isAiNumber, smsReaction, courtesyOnly, staffSender, complianceCommand, numberConfig, smsLogEntry });

    // Typed-decisions shadow (GATE_TYPED_DECISIONS, dark): put the same text
    // to TypeSafe Jev and record its answers beside the rule flags. Registered
    // HERE, before the reschedule-reply and lead-intake returns, so consumed
    // replies are sampled too; it runs after the response finishes, is never
    // awaited, and its result changes nothing. Reactions and every
    // non-customer/opt path are excluded inside the service (eligibleMessage),
    // and the previous Waves text is read there.
    // A message with an attachment is skipped: Jev and the reviewer see only
    // the caption, while the attachment is what production's rules weighed.
    if (Body && !smsReaction && inboundMedia.length === 0 && customer?.id && smsLogEntry?.id) {
      res.once('finish', () => {
        void Promise.resolve().then(() => require('../services/typed-decisions/sms-shadow').shadowInboundSms({
          smsLogId: smsLogEntry.id,
          customerId: customer.id,
          body: Body,
          rules: { courtesyOnly, rescheduleAsk },
          fromPhone: From,
          toPhone: To,
          messageType,
          receivedAt: smsLogEntry.created_at,
        })).catch((err) => logger.warn(`[typed-decisions] inbound sms shadow failed: ${err.message}`));
      });
    }

    // Check for pending cancellation-autofill MOVE reply or reschedule reply FIRST
    if (await handlePendingScheduleSmsReply({ customer, numberConfig, isAiNumber, staffSender, inboundMedia, Body, From, To, MessageSid, smsLogEntry, fireContactCorrection, res })) {
      return;
    }

    // LEAD INTAKE STATE MACHINE — catches replies to the "What are you
    // interested in — Pest Control, Lawn Care, or One-Time Service?"
    // auto-reply that lead-webhook.js sends after a form submission.
    // Runs the intent classifier → asks for address → auto-creates a
    // draft estimate → SMS-notifies Adam at 941-599-3489. Only active
    // while lead_intake_status is set (seeded by lead-webhook).
    // intakeScopeVetoed: the intake machine REFUSED to quote (out-of-scope
    // trade, existing-job coordination, address veto) — no draft, and
    // nothing was said to the customer. That is a decision about QUOTING
    // only. The message itself is an ordinary inbound text and must still
    // reach the normal bell/push/owner-forward below, or a time-sensitive
    // service instruction ("this is for Friday's visit, please treat the
    // backyard") would exist only in the comms log for someone to find by
    // hand. Only the quote-generating branch is skipped.
    let intakeScopeVetoed = false;
    // 'call' | 'text' when a lead in intake sent a bare CALL / TEXT and
    // recordCallTextReply noted it; only names the choice on the bell.
    let intakeLeadPreference;
    // A reschedule/away ask about an EXISTING visit must never be consumed
    // by the intake flow (codex #3232 r29) — consumption returns before
    // the durable reschedule flag below, silently dropping the guard.
    // A lead answering our "what time
    // tomorrow" question is answering that, not the intake machine ("10 AM
    // works" reads as an address there); the follow-up below takes it.
    const pendingTimeAnswer = !!(customer && Body) && !isAiNumber && !TWILIO_NUMBERS.isTechLine(To)
      && await require('../services/lead-call-text-followup').hasOpenTimeAsk({ customer, fromPhone: From });
    if (customer && Body && customer.lead_intake_status &&
        customer.lead_intake_status !== 'estimate_drafted' && !rescheduleAsk && !pendingTimeAnswer) {
      try {
        const LeadIntake = require('../services/lead-intake');
        const intakeResult = await LeadIntake.handleIntakeReply(customer, Body, { triggerSmsLogId: smsLogEntry.id });
        const outcome = intakeOutcome(intakeResult);
        if (outcome === 'continue_without_quote') {
          logger.info(`[lead-intake] Scope-vetoed (no draft) for ${customer.first_name}: ${customer.lead_intake_status} — continuing to normal inbound handling`);
          intakeScopeVetoed = true;
        } else if (outcome === 'consumed') {
          // The machine consumed this reply for quoting (drafted, hit an existing open
          // estimate, or parked an address ask) — keep lead_intake retyping so AI auto-reply
          // and scheduling sweeps stand aside, ack Twilio first, then ring the normal inbound
          // thread bell/push post-ack so the customer's words never disappear silently.
          logger.info(`[lead-intake] Handled for customer ${customer.id}: ${customer.lead_intake_status} → ${intakeResult.next}`);
          await retypeConsumedInbound(smsLogEntry.id, 'lead_intake', 'lead-intake');
          // A consumed intake reply can still CONTAIN an explicit contact
          // correction (an awaiting_address customer correcting their email,
          // say) — the correction block further down is unreachable past
          // this return, so it fires here too (round-10), through the
          // entry reservation. The gate and the LLM extraction decide
          // whether anything applies.
          await fireContactCorrection(smsLogEntry.id);
          res.type('text/xml').send('<Response></Response>');
          void ringInboundNotifications({
            customer: bellCustomer, staffSender, smsReaction, courtesyOnly, isAiNumber, numberConfig,
            To, From, MessageSid, Body, mediaCount: inboundMedia.length, smsLogEntry, alreadyAlerted, skipAiLine: true,
          });
          return;
        }
        intakeLeadPreference = await LeadIntake.recordCallTextReply(customer, Body, { triggerSmsLogId: smsLogEntry.id });
      } catch (e) { logger.error(`[lead-intake] Failed: ${e.message}`); }
    }

    // New-home postcard (GATE_MAIL_HOME_TEXT_BOOK + GATE_MAIL_HOME_PAGE, owner 2026-11-23, mailer step 2d-3): "Text
    // 101 EXAMPLE to (941) 297-2817". A text to an office location line whose body is a live new home's address
    // gets one reply with the home's page link (services/mail/home-text-to-book.js). Runs after STOP/HELP/START and
    // the lead-intake machine, never for the AI line, a tech line or a tracking line (the service checks the line is
    // an office location line), a staff sender, a reaction, a media text or a reschedule ask. A reply that went out
    // consumes the text (no AI auto-reply on top; the office thread bell still rings, after the ack); every other outcome falls through untouched.
    if (Body && inboundMedia.length === 0 && !smsReaction && !staffSender && !complianceCommand && !rescheduleAsk
      && !pendingTimeAnswer && numberConfig.type === 'location' && !isAiNumber && !TWILIO_NUMBERS.isTechLine(To)) {
      const homeText = await require('../services/mail/home-text-to-book').handleHomeTextToBook({
        from: From, to: To, body: Body, customer,
        // A number a customer record has as a secondary or service-contact phone: its consent is read, or no reply.
        knownContact: Boolean(knownCallerRecord || knownCallerLookupFailed),
        // An estimate address question waiting on this sender's answer comes first (handleClarifyReply records it below).
        standAside: () => require('../services/estimate-clarify-asks').hasAwaitingClarifyAsk({ phone: From }),
      });
      if (homeText.handled) {
        // Only a confirmed handoff leaves the needs-reply queue; an uncertain one consumes the text (no AI reply, no retry) but
        // the row stays actionable so the office still sees a possibly unanswered request.
        if (!homeText.uncertain) await retypeConsumedInbound(smsLogEntry.id, 'mail_home_text_to_book', 'mail-home-text-to-book');
        // Ack Twilio first, then ring the office thread bell the post-ack block below rings for any text to an office line
        // (a slow push must not hold the webhook open: Twilio retries a late ack). The bell never throws.
        res.type('text/xml').send('<Response></Response>');
        void ringInboundNotifications({
          customer: bellCustomer, staffSender, smsReaction, courtesyOnly, isAiNumber, numberConfig,
          To, From, MessageSid, Body, mediaCount: inboundMedia.length, smsLogEntry, alreadyAlerted,
        });
        return;
      }
    }

    // Lead call-reply ring (owner 2026-10-24): a lead's bare CALL in
    // answer to our lead text rings Adam's cell with the press-1 bridge,
    // 8 AM-8 PM ET. Keyed on our sent text, not lead_intake_status, so a lead
    // whose intake state never seeded still counts. Post-ack, never awaited;
    // the service holds every other rule.
    // Never the AI line (its own auto-reply answers there) or a technician's
    // line (no automated replies on those conversations).
    const leadFollowupLine = !isAiNumber && !TWILIO_NUMBERS.isTechLine(To);
    if (Body && customer?.id && !smsReaction && !rescheduleAsk && leadFollowupLine) {
      const ringInput = { customer, body: Body, fromPhone: From, smsLogId: smsLogEntry?.id || null };
      res.once('finish', () => {
        void require('../services/lead-call-reply-ring').ringForCallReply(ringInput)
          .catch((err) => logger.warn(`[lead-call-reply-ring] post-ack ring failed: ${err.code || err.name || 'error'}`));
        // Lead call/text follow-up: the TEXT answer, the night CALL time
        // ask and the time reply (services/lead-call-text-followup.js).
        void require('../services/lead-call-text-followup').handleLeadReply(ringInput)
          .catch((err) => logger.warn(`[lead-call-text-followup] post-ack follow-up failed: ${err.code || err.name || 'error'}`));
      });
    }

    // DOMAIN / VAN TRACKING — first text from an unknown number to a
    // domain-specific or van-wrap line. Owner ruling 2026-09-08: a text is
    // not an identified person, so nothing is created here — no customer
    // row, no name guessed from the body. The thread sits in the inbox
    // under the sender's phone number (the "Unknown" chip) until staff link
    // or create the record, like every other unknown-sender thread. The
    // admin bell still fires — it replaces the owner SMS forward for
    // tracking lines (isTrackingLeadInbound below) — and links to the inbox
    // instead of a lead record. One row per sender, which each new text
    // rewrites (sms-reply-alert-delivery.js ringTrackingLineTextBell).
    if ((numberConfig.type === 'domain_tracking' || numberConfig.type === 'van_tracking') && !customer && !staffSender && !smsReaction && !courtesyOnly && (Body || inboundMedia.length)) {
      try {
        await require('../services/sms-reply-alert-delivery').ringTrackingLineTextBell({
          From, To,
          MessageSid,
          source: numberConfig.domain || 'van wrap',
          message: Body,
        });
      } catch (e) { logger.error(`Domain lead notification failed: ${e.message}`); }
    }

    // ESTIMATOR SMS DRAFTS (GATE_ESTIMATOR_SMS_DRAFTS, default OFF): a
    // quote-flavored inbound text runs the estimator engine against the
    // thread — priced DRAFT + one phone-scoped bell, never a send. A
    // first-contact text from an unknown number drafts unlinked (no
    // customer row is minted for it; see the tracking branch above) and
    // the context builder grounds it by address. The AWAITED part is cheap and
    // bounded (regex prefilter → FAST classifier with a webhook-safe
    // timeout → one durable owed-quote bell); the DEEP composer detaches
    // inside startSmsThreadDraft AFTER that bell exists, so a restart
    // mid-compose leaves the manual task instead of a silent loss.
    // Intake-machine replies return above and draft through lead-intake's
    // own handoff.
    // A scope-vetoed intake reply already refused to quote — re-entering the
    // estimator here would re-litigate that decision on the same text.
    // Everything AFTER this block (logging, bell, push, owner-forward) still
    // runs for it; only quoting is skipped.
    try {
      // Clarify-reply routing first: a text answering a recently sent
      // clarifying question records the supplied fields onto the linked
      // lead/customer and resumes drafting itself (intent gate + cooldown
      // bypassed — the reply IS the new information). Only unanswered
      // texts fall through to the general quote-intent trigger. The
      // message continues into normal inbox handling either way.
      const { handleClarifyReply } = require('../services/estimate-clarify-asks');
      // A callback-time answer ("2" = 2 PM) is never quote data: no clarify, no draft.
      const clarifyReply = (!staffSender && !intakeScopeVetoed && !pendingTimeAnswer && Body && String(Body).trim())
        ? await handleClarifyReply({ phone: From, body: Body, triggerSmsLogId: smsLogEntry.id })
        : { handled: false };
      const { smsThreadDraftsEnabled, startSmsThreadDraft } = require('../services/estimator-engine/sms-thread');
      if (!staffSender && !intakeScopeVetoed && !pendingTimeAnswer && !clarifyReply.handled && smsThreadDraftsEnabled() && Body && String(Body).trim()) {
        await startSmsThreadDraft({
          phone: From,
          triggerBody: Body,
          triggerSmsLogId: smsLogEntry.id,
          inboundMedia,
        });
      }
    } catch (e) { logger.warn(`[estimator-sms] trigger failed: ${e.message}`); }


    // Customer-stated contact correction ("you spelled my name wrong, it's
    // …") — auto-applied behind GATE_CONTACT_CORRECTION, LINKED customers
    // only (a shared/unknown number could correct the wrong record). Cheap
    // regex prefilter here; only the durable enqueue happens before the
    // ack — the LLM extraction and the writes run in the queue worker,
    // fail-soft, so an error here can never affect inbound SMS handling.
    await fireContactCorrection(smsLogEntry?.id || null);

    // Event-driven health rescore for any matched customer (the opt-out branch
    // above already fired for cancellations). Not gated on messageType: an
    // existing customer texting a churn message to a domain/van tracking number
    // is logged as a *_lead but is still a real customer — fireEventRescore
    // no-ops when there's no matched customer.
    fireEventRescore('inbound_sms');

    await db('activity_log').insert({
      customer_id: customer?.id || null,
      action: messageType === 'inbound' ? 'sms_received' : 'lead_received',
      description: numberConfig.type === 'domain_tracking'
        ? `🌐 Lead from ${numberConfig.domain}: ${From} — "${(Body || '').slice(0, 80)}"`
        : numberConfig.type === 'van_tracking'
          ? `🚛 Lead from van wrap: ${From} — "${(Body || '').slice(0, 80)}"`
          : `📱 SMS from ${customer ? ([customer.first_name, customer.last_name].filter(Boolean).join(' ') || From) : From}: "${(Body || '').slice(0, 80)}"`,
      metadata: JSON.stringify({ from: From, to: To, domain: numberConfig.domain }),
    });

    if (Body && !smsReaction && !staffSender) {
      void require('../services/estimate-conversion-agent').processInboundSms({
        customer,
        from: From,
        to: To,
        body: Body,
        smsLogId: smsLogEntry?.id || null,
        sourceMessageId: MessageSid || null,
      }).catch((err) => logger.warn(`[estimate-conversion-agent] async shadow failed: ${err.message}`));
    }

    // Acknowledge Twilio now. Everything below — owner/admin alerts, in-app
    // notifications, the AI auto-reply, and legacy/shadow drafts — is a
    // side-effect that does NOT influence the (always-empty) TwiML reply.
    // Two sequential Claude calls used to run inline here and could exceed
    // Twilio's ~15s webhook timeout, making Twilio retry the webhook (RED
    // audit R2). The inbound message is durably persisted above, so we
    // respond first and finish the rest off the response path. This block
    // carries its own try/catch — its errors can't affect the response.
    res.type('text/xml').send('<Response></Response>');
    setImmediate(() => { void (async () => {
     try {
    await ringInboundNotifications({ customer: bellCustomer, staffSender, smsReaction, courtesyOnly, isAiNumber, numberConfig, To, From, MessageSid, Body, mediaCount: inboundMedia.length, smsLogEntry, leadPreference: intakeLeadPreference, alreadyAlerted });
    void require('../services/cold-text-auto-reply').maybeSendColdTextAutoReply({ from: From, to: To, body: Body, customer, complianceEligible, knownCallerRecord, knownCallerLookupFailed, staffSender, smsReaction, courtesyOnly, complianceCommand, solicitation, solicitationEnforced, recruitingReply, recruitingLedgerEvidence, recruitingLedgerLookupFailed, mediaCount: inboundMedia.length, smsLogEntry });

    // Van wrap tracking — new lead flow
    if (numberConfig.type === 'tracking' && !staffSender) {
      try {
        const { triggerNotification } = require('../services/notification-triggers');
        await triggerNotification('new_lead', {
          title: 'New lead from van wrap number',
          name: 'Unknown prospect',
          phone: From,
          message: Body || '(no text)',
          source: 'van wrap',
        });
      } catch (e) { logger.error(`Van wrap admin notification failed: ${e.message}`); }
    }

    // PHOTO-TEXT AUTO-TRIAGE (GATE_PHOTO_TRIAGE, default OFF), step 1: is
    // this photo text a lawn/plant/pest "what is this"? Decided ONCE here —
    // the service owns every guard (gate, image media, line type, internal
    // sender, opt-out, pending draft, daily budgets) and runs the paid
    // classifier at most once.
    const photoTriage = await require('../services/photo-text-triage').assessPhotoTriageCandidacy({
      inboundTouchpoint, smsLogEntry, body: Body, from: From,
      numberType: numberConfig.type, isAiNumber, customer, media: inboundMedia,
    }).catch((err) => {
      logger.error(`[photo-triage] candidacy check failed: ${err.message}`);
      return { candidate: false, reason: 'error' };
    });

    // PHOTO-TEXT AUTO-TRIAGE, step 2: a candidate (step 1 above) runs the
    // admin photo assessment and parks ONE pending draft reply for owner
    // approval — never a send. A non-candidate is a no-op. Detached so the
    // vision call never holds this block.
    void require('../services/photo-text-triage').runPhotoTriage(photoTriage).catch((err) => logger.error(`[photo-triage] inbound triage failed: ${err.message}`));

    // SMS SHADOW DRAFTER (brand-voice loop, Phase B) — silently record what
    // the house-voice AI would have replied. status='shadow' rows never send
    // and never enter the approval queue; a later judge pass scores them
    // against the reply Virginia actually sent. The AI number is excluded
    // (findByNumber reports it as type 'location', but its traffic is
    // already AI-handled — there is no human reply to judge against).
    // Scheduling-intent messages ARE shadowed: a shadow row can't send, and
    // the high-stakes class is exactly where the judge needs data.
    if (Body && customer && !smsReaction && !isAiNumber && numberConfig.type === 'location' && isEnabled('smsShadowDrafts')) {
      try {
        const { classifyCustomerSmsTriageIntent } = require('../services/estimate-conversion-agent');
        // no_reply_needed messages are shadowed too (intent label kept):
        // short confirmations like "yes" / "sounds good" classify that way
        // from the body alone, but they're exactly where a human follows up
        // — and knowing when NOT to reply is itself a judged class. The
        // draft contract allows an empty reply for true courtesy acks.
        const triage = classifyCustomerSmsTriageIntent(Body, { customer });
        void require('../services/sms-shadow-drafter').draftShadowReply({
          inboundMessage: Body,
          fromPhone: From,
          customer,
          smsLogId: smsLogEntry?.id || null,
          intent: triage,
          schedulingIntent,
          source: 'live_webhook',
          hasMedia: inboundMedia.length > 0,
        }).catch((err) => logger.warn(`[sms-shadow] async draft failed: ${err.message}`));
      } catch (e) { logger.error(`[sms-shadow] wiring failed: ${e.message}`); }
    }

    // SMS SCHEDULING DECIDE, SHADOW (GATE_SMS_SCHEDULING_DECIDE, dark): when
    // this phone holds an open offer of picker times (sms_offers), record what
    // the decide step concludes about this reply and what it WOULD have done.
    // Moves, books and sends nothing unless GATE_SMS_SCHEDULING_ACT_MOVE (dark)
    // is on, when a would-move is carried out by sms-scheduling-act.js.
    // Runs after the reminder reply-1/2 handler
    // and the lead-intake veto (both return above when they consume the text),
    // and regardless of the scheduling regex: "Tuesday works" may not match it.
    // `customer` may be null: a reply from another number on the customer's
    // file resolves through the offer's own customer, then the on-file check.
    // Any customer-facing Waves line (an offer can go out from the main line
    // or a tracking line too; a text with no open offer on its line is a no-op).
    if (Body && !smsReaction && !isAiNumber && !staffSender
      && require('../config/feature-gates').gateEnvValue('GATE_SMS_SCHEDULING_DECIDE')) {
      void require('../services/sms-scheduling-decide').runShadowDecision({
        customer: customer || null,
        inboundBody: Body,
        inboundSmsLogId: smsLogEntry?.id || null,
        fromPhone: From,
        liveWebhook: true,
      }).catch((err) => logger.warn(`[sms-scheduling-decide] async decide failed: ${err.message}`));
    }


     } catch (sideErr) {
       logger.error(`[twilio-webhook] async inbound side-effects failed: ${sideErr.message}`);
     }
    })(); });
    // Response already sent above (empty TwiML — Adam approves drafts before sending).
  } catch (err) {
    logger.error(`Webhook error: ${err.message}`);
    // Release the idempotency claim ONLY if this delivery owns it AND nothing
    // non-idempotent has committed yet (!persisted): handling failed before the
    // inbound row landed, so a Twilio retry SHOULD reprocess rather than be
    // short-circuited as a duplicate. A fail-open delivery (claimOwned=false)
    // must NOT release — it never took the row, and deleting it would free a
    // sibling delivery's good claim. Once persisted, we keep the claim so a
    // retry can't duplicate sms_log. (The deferred side-effects run after the
    // response with their own catch — they
    // never reach here, so a post-ack failure correctly keeps the claim.)
    if (claimOwned && !persisted) await releaseInboundWebhook(req.body?.MessageSid);
    notifyTwilioFailure({
      channel: 'sms',
      direction: 'inbound',
      phase: 'webhook',
      status: 'failed',
      sid: req.body?.MessageSid,
      errorMessage: err.message,
      from: req.body?.From,
      to: req.body?.To,
      link: '/admin/communications',
    });
    // An unrecorded source is a webhook failure, never a successful
    // acknowledgment. Provider retry/fallback policy is configured in Twilio.
    res.status(sourcePersistenceFailed || optOutPersistenceFailed ? 503 : 200).type('text/xml').send('<Response></Response>');
  } finally {
    // Release an un-run correction reservation on every exit path — a
    // branch that fired keeps its row (correctionFired is set
    // synchronously before its first await); everything else must not
    // leave the sender's queue position held until the worker's stale
    // sweep. cancel() only touches rows still 'reserved', so already
    // enqueued or already cancelled jobs are unaffected.
    if (correctionJobId && !correctionFired) {
      void require('../services/contact-correction-queue')
        .cancelContactCorrectionJob(correctionJobId, 'route_exit');
    }
  }
});

// POST /api/webhooks/twilio/status — delivery status callback
function buildSmsStatusPatch(status, errorCode) {
  const patch = { status };
  if (errorCode != null && String(errorCode).trim() !== '') {
    patch.metadata = db.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [
      JSON.stringify({ twilio_error_code: String(errorCode).trim() }),
    ]);
  }
  return patch;
}

function dispatchDeliveryBounceSuppressions({ sid, status, errorCode, to }) {
  try {
    const { suppressNonMobileOnBounce, suppressDeadNumberOnBounce } = require('../services/messaging/landline-suppression');
    void suppressNonMobileOnBounce({ sid, status, errorCode, to })
      .catch((e) => logger.error(`[twilio-status] landline suppression failed: ${e.message}`));
    if (typeof suppressDeadNumberOnBounce === 'function') {
      void suppressDeadNumberOnBounce({ sid, status, errorCode, to })
        .catch((e) => logger.error(`[twilio-status] dead-number suppression failed: ${e.message}`));
    }
  } catch (e) {
    logger.error(`[twilio-status] landline suppression dispatch failed: ${e.message}`);
  }
}

router.post('/status', async (req, res) => {
  let rateReviewReconcileFailed = false;
  try {
    const { MessageSid, MessageStatus, ErrorCode, ErrorMessage, From, To } = req.body;
    if (MessageSid && MessageStatus) {
      // Bookkeeping is isolated: a transient DB error here must not jump to
      // the outer catch and skip the bounce-remediation handlers below —
      // the webhook answers 200 regardless, so Twilio would never redeliver
      // and a bounce would be lost (codex P2).
      try {
        // Callbacks can arrive out of order: a late `sent` must not undo `delivered`, so each UPDATE
        // carries the guard itself (services/sms-delivery-status-order.js).
        await onlyIfNotBehind(db('sms_log').where({ twilio_sid: MessageSid }), 'status', MessageStatus)
          .update(buildSmsStatusPatch(MessageStatus, ErrorCode));
        await updateByTwilioSid(MessageSid, { delivery_status: MessageStatus, updated_at: new Date() },
          (query) => onlyIfNotBehind(query, 'delivery_status', MessageStatus));
      } catch (bookkeepingErr) {
        logger.error(`[twilio-status] status bookkeeping failed (continuing to handlers): ${bookkeepingErr.message}`);
      }
      // Dead-number alert: a 2nd failed text (30003 / 30005) to a customer's number
      // raises one bell naming the customer; a delivered text closes it. Isolated: neither a sync throw nor a
      // rejection can reach the handlers below or the response.
      await Promise.resolve()
        .then(() => require('../services/dead-number-alert').handleDeadNumberCallback({
          sid: MessageSid, status: MessageStatus, errorCode: ErrorCode, to: To,
        }))
        .catch((e) => logger.error(`[twilio-status] dead number alert failed: ${e.message}`));
      await Promise.resolve()
        .then(() => require('../services/twilio-failure-alerts').closeCarrierFilterAlertOnSmsDelivery({
          sid: MessageSid, status: MessageStatus, to: To,
        }))
        .catch((e) => logger.error(`[twilio-status] 30007 auto-close failed: ${e.message}`));
      if (isFailureStatus(MessageStatus)) {
        notifyTwilioFailure({
          channel: 'sms',
          direction: 'outbound',
          phase: 'delivery',
          status: MessageStatus,
          sid: MessageSid,
          errorCode: ErrorCode,
          errorMessage: ErrorMessage,
          from: From,
          to: To,
          link: '/admin/communications',
        });

        // Carrier-filtered (30007) en-route SMS fallback (owner 2026-12-04,
        // dark behind GATE_SMS_30007_LINK_FALLBACK): no-ops unless ErrorCode is
        // 30007; isolated so an error never affects bookkeeping or handlers below.
        await Promise.resolve()
          .then(() => require('../services/messaging/sms-30007-link-fallback').handleSms30007Fallback({
            sid: MessageSid, status: MessageStatus, errorCode: ErrorCode, to: To,
          }))
          .catch((e) => logger.error(`[twilio-status] 30007 link fallback failed: ${e.message}`));

        // A rate review letter's text pointer that failed: reconcile its notice
        // (the same undelivered handling as a bounced email). No-op for any
        // other message; best-effort, off the response path.
        // Awaited and answered non-2xx on failure: a lost reconciliation would leave
        // an undelivered notice looking delivered (the apply also re-reads sms_log).
        try {
          await require('../services/rate-review-comms').handleSmsDeliveryFailure({ sid: MessageSid, status: MessageStatus, errorCode: ErrorCode }, { strict: true });
        } catch (e) {
          rateReviewReconcileFailed = true;
          logger.error(`[twilio-status] rate review reconciliation failed: ${e.message}`);
        }

        // Error 21610 — the RECIPIENT's carrier-level opt-out verdict for a
        // STOP we never saw inbound (sent to a different number on the
        // Messaging Service, a pre-portal opt-out, a carrier block). Without
        // this branch the number stays textable on every surface and every
        // lane keeps burning sends against it forever. Feed the canonical
        // suppression store + flip prefs, mirroring the inbound STOP handler
        // above; fail LOUD — a swallowed write means other workflows keep
        // texting an opted-out number.
        //
        // CONCURRENCY (codex #3495 rounds 1-10): the whole flow runs in ONE
        // transaction under a per-phone advisory lock, so competing 21610
        // callbacks (older send A vs newer send B) fully serialize — every
        // callback runs THIS code, so the lock closes A-vs-B. The START
        // handler orders via log-then-clear: its inbound sms_log row lands
        // before its clearSuppression, so either our upsert precedes the
        // clear (START removes it) or our post-write recheck sees the
        // logged START and undoes inside the same transaction. Ordering
        // between callbacks uses the source token twilio_status_21610:<sid>
        // — an older callback defers when the standing row's author has the
        // newer send. All bells/logs fire post-commit.
        if (String(ErrorCode) === '21610') {
          const optOutPhone = normalizeE164(To) || To;
          const suppressionSource = `twilio_status_21610:${MessageSid}`;
          const outcome = {};
          try {
            await db.transaction(async (trx) => {
              await trx.raw("SELECT pg_advisory_xact_lock(hashtext('twilio_21610'), hashtext(?::text))", [optOutPhone]);
              let logRow = await trx('sms_log').where({ twilio_sid: MessageSid }).first('customer_id', 'created_at', 'metadata');
              // Retry the SID association briefly (codex #3495 r16): a fast
              // callback can race a LEGACY writer's post-handoff log insert
              // (the primary path logs pre-handoff, so its row is always
              // visible). A few short waits usually see the racing insert
              // commit and give this callback its real send time.
              for (let attempt = 0; !logRow && attempt < 3; attempt++) {
                await new Promise((resolve) => setTimeout(resolve, 300));
                logRow = await trx('sms_log').where({ twilio_sid: MessageSid }).first('customer_id', 'created_at', 'metadata');
              }
              const sentAt = logRow?.created_at || null;
              // The primary send path stamps created_at PRE-handoff and
              // marks the row (metadata.pre_handoff_stamp) — those rows
              // need NO grace, and backdating them misorders a START at T
              // against a genuinely-later send at T+3s (hook P1). Legacy
              // writers still log after messages.create() returns, so
              // UNSTAMPED rows keep the seconds-scale shave: a clearance
              // inside that window keeps winning, and the recheck below
              // scans the same widened window so a raced START is seen.
              // Self-healing either way: the next send bounces with a
              // clearly-newer sentAt, and the d18 reconciler backstops.
              const SEND_RACE_GRACE_MS = 5 * 1000;
              const { hasPreHandoffStamp } = require('../services/messaging/suppression-ownership');
              const sentAtFloor = sentAt
                ? new Date(new Date(sentAt).getTime() - (hasPreHandoffStamp(logRow) ? 0 : SEND_RACE_GRACE_MS))
                : null;
              const optOutCustomerId = logRow?.customer_id || null;
              const supRow = await trx('messaging_suppression')
                .where({ phone: optOutPhone }).forUpdate().first('active', 'cleared_at', 'source');
              // A clearance newer than this send wins (late/redelivered
              // callback after a START). A callback STILL undated after the
              // retries (racing writer never committed) defers only to a
              // RECENT clearance — one inside the same 10-minute window the
              // recheck below assumes for a raced send, which could
              // genuinely postdate it. An OLDER tombstone provably predates
              // this near-real-time callback's send: deferring to it would
              // discard the carrier's CURRENT opt-out and leave the phone
              // textable on every lane (codex #3495 r16). A late-redelivered
              // callback for a genuinely old send has a long-committed log
              // row and never reaches this fallback. With no clearance at
              // all, an undated callback still applies the opt-out (fail
              // toward not texting).
              const undatedSendFloor = new Date(Date.now() - 10 * 60 * 1000);
              if (supRow && supRow.active === false && supRow.cleared_at
                  && new Date(supRow.cleared_at) > (sentAtFloor || undatedSendFloor)) {
                outcome.deferred = 'cleared-after-send'; return;
              }
              // A standing row authored by a NEWER attempt owns the verdict
              // — an older callback must not overwrite it. The shared
              // reader also orders against SYNC-authored rows (codex #3495
              // r14: 'twilio_send_21610:<iso>' embeds the attempt time).
              const ownerAt = await require('../services/messaging/suppression-ownership')
                .standingVerdictTime(supRow, { dbh: trx, excludeSid: MessageSid });
              // An UNDATED callback (no sms_log row) cannot supersede a
              // TIMESTAMPED standing owner either (hook P1) — same rule as
              // the clearance check above: without its own send time this
              // callback cannot prove it is newer, and proceeding would let
              // its recheck clear the newer verdict via an intervening
              // START. Defer keeps the phone suppressed — the safe side.
              // Ordered against the ADJUSTED send time (hook #3495 r16):
              // an unstamped legacy row logged AFTER a newer send's verdict
              // must not read as newer than that owner — comparing raw
              // sentAt would let the older attempt overwrite the newest
              // carrier verdict and its recheck clear it via a raced START.
              if (ownerAt && (!sentAtFloor || ownerAt > sentAtFloor)) {
                outcome.deferred = 'newer-callback-owns-row'; return;
              }
              // recordSuppression resolves { ok: false } on a swallowed DB
              // error — check the result; a throw here rolls everything back.
              const result = await recordSuppression({
                phone: optOutPhone, reason: 'opt_out', source: suppressionSource, dbh: trx,
              });
              if (result?.ok === false) {
                throw Object.assign(new Error('suppression write reported failure'), { code: 'suppression_write_failed' });
              }
              // Post-write recheck: the NEWEST post-send opt command wins.
              // No SQL vocabulary mirror (codex #3495: a hand-built regex
              // superset drifts from detectSmsOptCommand's patterns — it
              // already missed phrase forms like "please take me off").
              // The detector is the SOLE authority: scan the newest 200
              // post-send inbound rows and classify in JS. If no command
              // appears among them, the suppression STANDS — an opt-in
              // older than 200 newer messages cannot be trusted to be the
              // newest verdict, and failing toward not texting is the safe
              // side of that uncertainty.
              let laterOptIn = false;
              {
                // Runs even when the callback raced the outbound log insert
                // (no sms_log row yet ⇒ sentAt null): the send happened
                // seconds ago, so scan the last few minutes — a concurrent
                // START that logged-and-cleared before this upsert is seen
                // and undone in this same transaction instead of being
                // overwritten (codex r7 P1). An older START outside that
                // window still cannot resurrect over the carrier's verdict.
                const scanFloor = sentAtFloor || new Date(Date.now() - 10 * 60 * 1000);
                const inbound = await trx('sms_log')
                  .where({ from_phone: optOutPhone })
                  .where('created_at', '>', scanFloor)
                  .orderBy('created_at', 'desc')
                  .limit(200)
                  .select('message_body', 'metadata');
                const newestCommand = inbound
                  .map((r) => loggedOptCommand(r).action)
                  .find((a) => a === 'opt_in' || a === 'opt_out');
                laterOptIn = newestCommand === 'opt_in';
              }
              if (laterOptIn) {
                // Undo our own write in the same transaction; a failed clear
                // throws so the upsert rolls back too — never commit a
                // suppression the recipient has already opted back out of.
                const cleared = await clearSuppression({
                  phone: optOutPhone, source: 'twilio_status_21610_late_callback_undo', dbh: trx,
                });
                if (cleared?.ok === false) {
                  throw Object.assign(new Error('clearSuppression reported failure'), { code: 'suppression_clear_failed' });
                }
                outcome.undone = true; return;
              }
              // Verdicts. A 21610 on the opt-in ask records the recipient as
              // DECLINED (same as inbound STOP) — the generic ask_failed
              // state is one markRecipientOptin('confirmed') ignores, which
              // would leave fanout blocked after a later START cleared the
              // suppression. Returns a row count on success (0 = no
              // recipient asks, the common case) and FALSE on a swallowed
              // DB error.
              // markRecipientOptin swallows SQL errors and returns FALSE —
              // but a swallowed SQL error has already ABORTED this Postgres
              // transaction, and Knex can resolve the eventual COMMIT that
              // Postgres converts to ROLLBACK, reporting success while the
              // suppression vanished (hook r12 P1). The phone is valid here
              // (normalized above), so FALSE ≡ SQL error: throw, roll back
              // cleanly, and let the generic failure bell fire. The normal
              // no-recipient-rows case returns the number 0 and proceeds.
              const declined = await require('../services/recipient-optin').markRecipientOptin(optOutPhone, 'declined', { dbh: trx });
              if (declined === false) {
                throw Object.assign(new Error('recipient decline write reported failure'), { code: 'recipient_decline_failed' });
              }
              // Prefs flip — the suppression row is the enforcement;
              // sms_enabled keeps the admin UI honest (same split as STOP).
              // Guarded to the ACCOUNT HOLDER's own phone (codex #3495): an
              // appointment SMS to a spouse/tenant/service contact carries
              // the property's customer_id in sms_log, and that contact's
              // carrier opt-out must not flip the account holder's prefs —
              // the phone-keyed suppression row already blocks the contact.
              if (optOutCustomerId) {
                const owner = await trx('customers').where({ id: optOutCustomerId }).first('phone');
                const ownerPhone = normalizeE164(owner?.phone || '');
                if (ownerPhone && ownerPhone === optOutPhone) {
                  await trx('notification_prefs')
                    .insert({ customer_id: optOutCustomerId, sms_enabled: false })
                    .onConflict('customer_id')
                    .merge({ sms_enabled: false });
                }
              } else {
                // Early callback raced the sms_log insert (Twilio can reject
                // at send time, before our row commits) — the SID lookup
                // found nothing, so resolve the holder by primary-phone
                // OWNERSHIP instead (codex r5 P2). Same guard semantics: a
                // customer whose OWN phone carrier-opted-out gets an honest
                // sms_enabled=false; a contact's number that isn't anyone's
                // primary phone flips nothing (the phone-keyed suppression
                // row above already blocks it either way).
                const ownDigits = String(optOutPhone).replace(/\D/g, '').slice(-10);
                if (ownDigits.length === 10) {
                  const holders = await trx('customers')
                    .whereRaw("regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g') LIKE ?", [`%${ownDigits}`])
                    .whereNull('deleted_at')
                    .select('id');
                  // UNIQUE ownership only (codex r8 P2): a later START's
                  // prefs restore goes through findSingleCustomerByPhone,
                  // which refuses ambiguous numbers — flipping every
                  // sharer here would be irreversible for all of them.
                  // Ambiguous ⇒ skip the flip; the phone-keyed suppression
                  // row still blocks sends, and the d18 daily reconciler
                  // surfaces the prefs-vs-suppression drift.
                  if (holders.length === 1) {
                    await trx('notification_prefs')
                      .insert({ customer_id: holders[0].id, sms_enabled: false })
                      .onConflict('customer_id')
                      .merge({ sms_enabled: false });
                  }
                }
              }
              outcome.applied = true;
            });
          } catch (suppressErr) {
            outcome.failed = suppressErr.code || suppressErr.name || 'db_error';
          }
          // ── Post-commit reporting (never inside the transaction) ──
          // failed wins over any flag set inside the callback: a COMMIT
          // rejection lands in the catch AFTER applied/undone were set, and
          // nothing persisted (hook r11 P1).
          if (outcome.failed) {
            logger.warn(`[twilio-status] 21610 opt-out handling FAILED for ${maskPhone(optOutPhone)}: ${outcome.failed}`);
            try {
              await require('../services/notification-service').notifyAdmin(
                'system',
                'Opt-out suppression write failed',
                `A Twilio 21610 opt-out for ${maskPhone(optOutPhone)} could not be recorded (delivery status callback; ${outcome.failed}). Add this number to the do-not-text list manually — other SMS workflows cannot see the opt-out until it is recorded.`,
                { bell: true, metadata: { source: 'twilio_status_21610', error: outcome.failed } },
              );
            } catch (notifyErr) {
              logger.error(`[twilio-status] 21610 failure notify also failed: ${notifyErr.message}`);
            }
          } else if (outcome.applied) {
            logger.info(`[twilio-status] 21610 provider opt-out recorded for ${maskPhone(optOutPhone)}`);
          } else if (outcome.undone) {
            // Best-effort line-type cache drop mirrors clearSuppression's
            // follow-up (it ran with dbh=trx; the cache del is idempotent).
            logger.info(`[twilio-status] 21610 for ${maskPhone(optOutPhone)} superseded by a later inbound opt-in — suppression not kept`);
          } else if (outcome.deferred) {
            logger.info(`[twilio-status] 21610 for ${maskPhone(optOutPhone)} deferred (${outcome.deferred})`);
          }
        }

        // Appointment-text fallback: if this undelivered message was an appointment
        // notification (confirmation / 72h / 24h / en-route), learn the landline on
        // a 30006 bounce and send the email version so the customer still gets it.
        // Best-effort, off the webhook response path — never block the 200.
        try {
          const AppointmentReminders = require('../services/appointment-reminders');
          void AppointmentReminders.handleUndeliveredSms({
            sid: MessageSid,
            status: MessageStatus,
            errorCode: ErrorCode,
            to: To,
          }).catch((e) => logger.error(`[twilio-status] appointment email fallback failed: ${e.message}`));
        } catch (e) {
          logger.error(`[twilio-status] appointment email fallback dispatch failed: ${e.message}`);
        }

        // GATE_ONE_TEXT_PER_CUSTOMER_DAY: a tracker text the provider reports undelivered is recorded by id and stops covering other visits.
        recordTrackBounceSafely(MessageSid);

        // Recipient double opt-in: a failed/undelivered confirmation ask
        // flips its pending row to ask_failed so the next consented save
        // retries — otherwise the recipient sits pending forever without
        // ever having received the YES request. Best-effort, keyed on the
        // undelivered number (rows are per customer+phone; all pending
        // rows for the number failed the same delivery).
        try {
          const { recipientPhoneKey } = require('../services/recipient-optin');
          const failedKey = recipientPhoneKey(To);
          if (failedKey) {
            // Only when THIS undelivered message was the opt-in ask itself —
            // an unrelated failed text to the same number must not flip a
            // possibly-delivered ask to ask_failed.
            void db('sms_log').where({ twilio_sid: MessageSid }).first()
              .then((logRow) => {
                const meta = typeof logRow?.metadata === 'string'
                  ? logRow.metadata
                  : JSON.stringify(logRow?.metadata || {});
                const isOptinAsk = logRow
                  && (logRow.message_type === 'recipient_optin_request'
                    || meta.includes('recipient_optin_request'));
                // Strict SID match in BOTH paths: only the row whose CURRENT
                // dispatch is this MessageSid flips — a delayed/duplicated
                // callback for an old SID can't hit a reclaimed in-flight
                // ask. A row whose marker/SID write failed entirely stays
                // pending and is reconciled by the recovery sweep (its
                // sms_log status is failed → the sweep re-dispatches).
                if (isOptinAsk && logRow.customer_id) {
                  // Strict SID match, with one carve-out for the race where
                  // the callback lands before provider_sid is stamped: a
                  // null-SID pending row flips only when this log row's ask
                  // was created AFTER the row's claim (it IS this claim's
                  // ask — an old SID's ask predates a reclaimed row's
                  // requested_at and cannot match).
                  return db('recipient_optin')
                    .where({ phone_key: failedKey, customer_id: logRow.customer_id, status: 'pending' })
                    .where(function sidOrRace() {
                      this.where({ provider_sid: MessageSid })
                        .orWhere(function raced() {
                          this.whereNull('provider_sid');
                          if (logRow.created_at) this.where('requested_at', '<=', logRow.created_at);
                        });
                    })
                    .update({ status: 'ask_failed', updated_at: new Date() });
                }
                return db('recipient_optin')
                  .where({ provider_sid: MessageSid, status: 'pending' })
                  .update({ status: 'ask_failed', updated_at: new Date() })
                  .then((flipped) => {
                    // Callback raced BOTH the sms_log insert and the SID
                    // stamp: nothing matched now, but both writes land within
                    // seconds — retry once after 60s (best-effort; the
                    // sweep's failed-ask pass is the durable backstop).
                    if (!flipped && !logRow) {
                      setTimeout(() => {
                        void db('sms_log').where({ twilio_sid: MessageSid }).first()
                          .then((lateRow) => {
                            if (!lateRow) return null;
                            const lateMeta = typeof lateRow.metadata === 'string' ? lateRow.metadata : JSON.stringify(lateRow.metadata || {});
                            const lateOptin = lateRow.message_type === 'recipient_optin_request' || lateMeta.includes('recipient_optin_request');
                            if (!lateOptin || !lateRow.customer_id) return null;
                            return db('recipient_optin')
                              .where({ phone_key: failedKey, customer_id: lateRow.customer_id, status: 'pending' })
                              .update({ status: 'ask_failed', updated_at: new Date() });
                          })
                          .catch(() => {});
                      }, 60 * 1000);
                    }
                    return flipped;
                  });
              })
              .catch(() => {});
          }
        } catch { /* best-effort */ }

        // Channel-agnostic landline learning: a carrier 30006 ("landline or
        // unreachable carrier") means this number can't receive ANY SMS. Suppress
        // it so every automated path (invoice dunning, review requests, …) stops
        // texting it — not just the appointment path's line_type cache. Best-effort,
        // off the 200 response path; never throws.
        dispatchDeliveryBounceSuppressions({
          sid: MessageSid,
          status: MessageStatus,
          errorCode: ErrorCode,
          to: To,
        });

        // Voicemail text-back bounce: the quote link never arrived (30006
        // landline is the common case), so the lead has had NO first contact
        // and nothing else surfaces that. Pull its follow-up to now and leave
        // a call-instead breadcrumb on the lead timeline. Best-effort, off
        // the 200 response path.
        try {
          const VoicemailLeadSms = require('../services/voicemail-lead-sms');
          void VoicemailLeadSms.handleUndeliveredQuoteLink({
            sid: MessageSid,
            status: MessageStatus,
            errorCode: ErrorCode,
            to: To,
          }).catch((e) => logger.error(`[twilio-status] voicemail quote-link bounce handling failed: ${e.message}`));
        } catch (e) {
          logger.error(`[twilio-status] voicemail quote-link bounce dispatch failed: ${e.message}`);
        }
      }
    }
  } catch (err) {
    logger.error(`Status webhook error: ${err.message}`);
    notifyTwilioFailure({
      channel: 'sms',
      direction: 'outbound',
      phase: 'status_webhook',
      status: 'failed',
      sid: req.body?.MessageSid,
      errorMessage: err.message,
      from: req.body?.From,
      to: req.body?.To,
      link: '/admin/communications',
    });
  }
  res.sendStatus(rateReviewReconcileFailed ? 500 : 200);
});

// Gate check FIRST (codex #3413 r55): with GATE_CONTACT_CORRECTION off —
// the kill-switch state — the lane must not add awaited DB work or persist
// duplicate SMS/PII on the webhook path at all; the worker-side gate_off
// outcome is the backstop, not the boundary.
/**
 * Did the most recent customer-facing outbound from OUR receiving number to
 * this phone (last 24h) end on a question? Internal alerts are excluded. Fail CLOSED: any error or no
 * recent outbound → true, so a bare "👍" stays loud when in doubt.
 */
/**
 * The ONE way an inbound rings the admin thread bell/push, with the
 * thread-read race guards: skip if the unified message is already read
 * (throws { alreadyRead }), re-check right before the push leaves, and
 * retire the SID-scoped bell if the thread was read while it was written.
 */
// A consumer that took an inbound text retypes its sms_log row: that type is
// what later readers (the scheduling decide sweep, the response policy) use
// to leave the text alone. Three tries, since for lead intake it is the only
// record that this text was consumed; never throws.
async function markAutofillInboundRead(smsLogId, messageSid) {
  await retypeConsumedInbound(smsLogId, 'reschedule_reply', 'cancel-autofill');
  await db('sms_log').where({ id: smsLogId }).update({ is_read: true }).catch(() => {});
  await updateByTwilioSid(messageSid, { is_read: true, read_at: new Date() }).catch(() => {});
}

async function finishAsyncAutofillReply({ reserved, smsLogEntry, MessageSid, From }) {
  try {
    const out = await require('../services/cancel-autofill-reply').processReservedAutofillReply({ ...reserved.context, fromPhone: From });
    if (out?.handled && out?.markRead !== false) {
      logger.info(`[cancel-autofill] reply handled (${out.outcome})`);
      await markAutofillInboundRead(smsLogEntry.id, MessageSid);
    }
  } catch (e) { logger.error(`Cancel autofill async reply failed (${e?.code || e?.name || 'error'})`); }
}

async function tryReserveAutofillReply({ isAiNumber, staffSender, inboundMedia, Body, From, To, MessageSid, smsLogEntry, res }) {
  if (isAiNumber || staffSender || inboundMedia.length > 0) return false;
  try {
    const reserved = await require('../services/cancel-autofill-reply').reserveCancelAutofillReply({
      fromPhone: From, toPhone: To, body: Body, messageSid: MessageSid, smsLogId: smsLogEntry.id, repliedAt: smsLogEntry.created_at,
    });
    if (!reserved?.matched) return false;
    if (reserved.duplicate) await markAutofillInboundRead(smsLogEntry.id, MessageSid);
    res.type('text/xml').send('<Response></Response>');
    if (!reserved.duplicate) setImmediate(() => { void finishAsyncAutofillReply({ reserved, smsLogEntry, MessageSid, From }); });
    return true;
  } catch (e) {
    logger.error(`Cancel autofill reply check failed (${e?.code || e?.name || 'error'})`);
    return false;
  }
}

async function tryHandleWideNetSlotReply({ isAiNumber, staffSender, inboundMedia, Body, From, To, MessageSid, smsLogEntry, res }) {
  if (isAiNumber || staffSender || inboundMedia.length > 0 || !/^[12]$/.test(String(Body || '').trim())) return 'none';
  try {
    const handled = await require('../services/call-wide-net-slot-reply').handleWideNetSlotReply({
      fromPhone: From, toPhone: To, body: Body, messageSid: MessageSid, smsLogId: smsLogEntry.id, repliedAt: smsLogEntry.created_at,
    });
    if (!handled?.matched) return handled?.ambiguousWithReschedule ? 'ambiguous' : 'none';
    if (!handled.booked && !handled.noticeSent) return 'ambiguous';
    await retypeConsumedInbound(smsLogEntry.id, 'call_wide_net_slot_reply', 'call-wide-net-slot');
    res.type('text/xml').send('<Response></Response>');
    return 'handled';
  } catch (e) {
    logger.error(`Wide-net slot reply check failed (${e?.code || 'error'})`);
    return 'none';
  }
}

async function handlePendingScheduleSmsReply({ customer, numberConfig, isAiNumber, staffSender, inboundMedia, Body, From, To, MessageSid, smsLogEntry, fireContactCorrection, res }) {
  if (numberConfig.type === 'location') {
    if (await tryReserveAutofillReply({ isAiNumber, staffSender, inboundMedia, Body, From, To, MessageSid, smsLogEntry, res })) return true;
  }
  if (TWILIO_NUMBERS.isCustomerFacingSmsLine(numberConfig, To) && !TWILIO_NUMBERS.isTechLine(To)) {
    const wideNetOutcome = await tryHandleWideNetSlotReply({ isAiNumber, staffSender, inboundMedia, Body, From, To, MessageSid, smsLogEntry, res });
    if (wideNetOutcome === 'handled') return true;
    // Competing open wide-net offer AND pending reschedule offer: route ambiguous 1/2 straight to Messages inbox.
    if (wideNetOutcome === 'ambiguous') return false;
  }
  if (numberConfig.type !== 'location') return false;
  if (!customer) return false;
  try {
    const RescheduleSMS = require('../services/reschedule-sms');
    const rescheduleResult = await RescheduleSMS.handleRescheduleReply(customer.id, Body);
    if (rescheduleResult?.handled) {
      logger.info(`Reschedule reply handled for customer ${customer.id}: ${rescheduleResult.action}`);
      await retypeConsumedInbound(smsLogEntry.id, 'reschedule_reply', 'reschedule');
      await fireContactCorrection(smsLogEntry.id);
      res.type('text/xml').send('<Response></Response>');
      return true;
    }
  } catch (e) { logger.error(`Reschedule reply check failed: ${e.message}`); }
  return false;
}

async function retypeConsumedInbound(smsLogId, messageType, label) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      await db('sms_log').where({ id: smsLogId }).update({ message_type: messageType });
      return true;
    } catch {
      if (attempt < 3) await new Promise((resolve) => { setTimeout(resolve, 150 * attempt); });
    }
  }
  logger.warn(`[sms-ingestion] ${label} source classification deferred`);
  return false;
}

async function ringSmsReplyBell(args) {
  return require('../services/sms-reply-alert-delivery').ringSmsReplyBell(args);
}

// Per-sender limit for UNKNOWN senders' quiet Activity alert: true when this sender already texted within 4 hours, so the
// alert for a repeat is skipped (spam robotext threads raised one alert per message, 2026-07). Shared by the post-ack block of
// POST /sms and ringConsumedOfficeText so a consumed text cannot bypass it. Only rows STRICTLY OLDER than this message's own
// sms_log row count: two near-simultaneous first texts must not each see the other and both suppress (a new thread with no
// alert at all); an exact timestamp tie fails open to two alerts, the safe direction. Fails open on a query error.
async function isRepeatUnknownSender({ customer, hasContent, smsLogEntry, From, MessageSid }) {
  if (customer || !hasContent || !smsLogEntry?.created_at) return false;
  try {
    const prior = await db('sms_log')
      .where({ direction: 'inbound', from_phone: From })
      .where('created_at', '>', new Date(Date.now() - 4 * 60 * 60 * 1000))
      .where('created_at', '<', smsLogEntry.created_at)
      .whereNot('twilio_sid', MessageSid)
      // An enforced solicitation verdict on the prior row means that text was silently screened out, not a real prior
      // inbound the sender had a conversation about: it must not itself consume the next genuine message's alert quota
      // (codex P1, 2026-09-11).
      .whereRaw("COALESCE(metadata->'spam_verdict'->>'enforced', 'false') != 'true'")
      .first('id');
    return Boolean(prior);
  } catch (e) {
    logger.warn(`[twilio-webhook] repeat-sender check failed (${e.code || e.name || 'error'})`);
    return false;
  }
}

// Did the sms_reply bell/push land? suppressed counts as HANDLED (an internal-test/demo customer's inbound must not fall
// through to the legacy owner-SMS forward). One rule for the main post-ack block and ringConsumedOfficeText.
function bellLanded(stats) {
  return Boolean(stats && !stats.error && (stats.suppressed || stats.bellWritten || Number(stats.push?.sent || 0) > 0));
}

function shouldSendFallbackInboundAlert({
  customer, hasContent, smsReaction, courtesyOnly, isTrackingLeadInbound, staffSender, knownInboundNotified, alreadyAlerted, repeatUnknownSender, From, To,
}) {
  return hasContent && !smsReaction && !courtesyOnly
    && (!isTrackingLeadInbound || staffSender || Boolean(customer))
    && !knownInboundNotified && !alreadyAlerted && !repeatUnknownSender
    && !(From === process.env.ADAM_PHONE && To === process.env.ADAM_PHONE);
}

// The technician line a text came to, or null for an office line.
const techLineOf = (numberConfig, To) => (numberConfig?.type === 'tech_line' ? To : null);

async function ringKnownCustomerBell({ customer, From, MessageSid, Body, mediaCount, leadPreference, techLine, pushOnly }) {
  try {
    const message = Body || `${mediaCount} photo${mediaCount === 1 ? '' : 's'}`;
    const stats = await ringSmsReplyBell({
      customer, From, MessageSid, message, techLine, pushOnly,
      ...(leadPreference !== undefined ? { leadPreference } : {}),
    });
    return bellLanded(stats);
  } catch (e) {
    if (e.alreadyRead) {
      logger.info('[notifications] sms_reply skipped — thread read before the bell');
      return true;
    }
    logger.error(`[notifications] sms_reply trigger failed: ${e.code || e.name || 'error'}`);
    return false;
  }
}

function scheduleRichLeadDraftIfEnabled(ctx) {
  if (!ctx.skipLeadDraft && process.env.GATE_SMS_RICH_LEAD_DRAFTS === 'true') require('../services/sms-rich-lead-drafter').maybeScheduleRichLeadDraft(ctx);
}

// Single shared post-ack inbound notification path used by the main POST /sms
// flow, lead_intake consumed exits, and mail_home_text_to_book consumed exits:
// unknown-sender office bell, known-customer sms_reply thread bell/push,
// tech-line card/push, and quiet Activity fallback when no bell landed.
// Always runs after the TwiML ack and catches its own errors. Never throws.
async function ringInboundNotifications(ctx) {
  const {
    customer, staffSender, smsReaction, courtesyOnly, isAiNumber, numberConfig,
    To, From, MessageSid, Body, mediaCount = 0, smsLogEntry, leadPreference, skipAiLine = false, standaloneReply, alreadyAlerted,
  } = ctx;
  if (skipAiLine && isAiNumber) return;
  const hasContent = Boolean(Body || mediaCount);
  const lineType = numberConfig?.type;
  const isTrackingLeadInbound = lineType === 'domain_tracking' || lineType === 'van_tracking';
  const ringable = hasContent && !smsReaction && !courtesyOnly;
  try {
    let knownInboundNotified = await require('../services/sms-reply-alert-delivery').ringUnknownOfficeText({
      customer, staffSender, smsReaction, courtesyOnly, isAiNumber, numberConfig,
      To, From, MessageSid, message: Body, mediaCount, skipHouseholdLink: ctx.skipHouseholdLink, allowTrackingLines: ctx.allowTrackingLines,
    });
    if (customer && ringable && TWILIO_NUMBERS.isCustomerFacingSmsLine(numberConfig, To)) {
      knownInboundNotified = await ringKnownCustomerBell({
        customer, From, MessageSid, Body, mediaCount, leadPreference, pushOnly: alreadyAlerted,
        techLine: techLineOf(numberConfig, To), // its holder gets a card and a banner from tech-line.js below
      });
    }
    if (lineType === 'tech_line' && ringable) {
      await require('../services/tech-line').notifyTechLineText({
        lineNumber: To, from: From, body: Body, customer, mediaCount, standaloneReply, messageSid: MessageSid,
      }).catch((e) => logger.warn(`[tech-line] text notify failed: ${e.code || e.name || 'error'}`));
    }
    const repeatUnknownSender = await isRepeatUnknownSender({ customer, hasContent, smsLogEntry, From, MessageSid });
    if (shouldSendFallbackInboundAlert({
      customer, hasContent, smsReaction, courtesyOnly, isTrackingLeadInbound, staffSender,
      knownInboundNotified, alreadyAlerted, repeatUnknownSender, From, To,
    })) {
      await recordInboundTextAlert({ customer, From, MessageSid, Body, mediaCount });
    }
    scheduleRichLeadDraftIfEnabled(ctx);
  } catch (e) {
    logger.error(`[twilio-webhook] inbound notifications failed: ${e.code || e.name || 'error'}`);
  }
  noteTextForSpeech(MessageSid);
}

// What Waves says in the glasses about this text (services/spoken-alerts.js): its own push, never part of this one. After
// the text's own alert was handed off, never waited for, and a failure never reaches the alert. Every alerted text
// comes through ringInboundNotifications except a loud tapback, which is never spoken.
function noteTextForSpeech(messageSid) {
  void Promise.resolve()
    .then(() => require('../services/spoken-alerts').noteText({ messageSid }))
    .catch((e) => logger.warn(`[twilio-webhook] spoken alert note failed (${e.code || e.name || 'error'})`));
}

// The "New SMS" alert for a text no thread bell covered (an unknown sender, a staff text, a bell that did
// not land). Was an internal text to the owner's phone, silenced since 2026-09 (services/owner-alerts.js).
// One row per inbound message. Never throws.
async function recordInboundTextAlert({ customer, From, MessageSid, Body, mediaCount = 0 }) {
  try {
    const senderName = customer ? ([customer.first_name, customer.last_name].filter(Boolean).join(' ') || From) : From;
    const words = String(Body || '').slice(0, 120);
    const mediaText = mediaCount ? `\nMedia: ${mediaCount} photo${mediaCount === 1 ? '' : 's'}` : '';
    const { nameOnFileForPhone, fitAction } = require('../services/admin-alert-names');
    const onFile = (customer && senderName !== From) ? senderName : await nameOnFileForPhone(db, From).catch(() => null);
    await require('../services/owner-alerts').recordOwnerAlert('inbound-text', {
      action: fitAction('Comms', onFile || `***${phoneDigits(From).slice(-4)}`, [(who) => `read a new text from ${who}`]),
      why: customer ? `${senderName} sent a text no thread bell covered.` : 'A number with no customer record texted Waves.',
      subject: customer?.id ? { type: 'customer', id: String(customer.id) } : { type: 'check', id: 'inbound-text' },
      text: `New SMS\nFrom: ${senderName}\n"${words}"${mediaText}`,
      link: '/admin/communications',
      dedupeKey: `owner-alert:inbound-text:${MessageSid || `${phoneDigits(From)}:${Date.now()}`}`,
      itemKeys: [MessageSid || phoneDigits(From)],
      metadata: customer?.id ? { customerId: customer.id } : {},
    });
  } catch (e) {
    logger.error(`[twilio-webhook] new-text owner alert failed for ${maskPhone(From)}: ${e.code || e.name || 'error'}`);
  }
}

// sms_log.message_type of the automated visit notices the system sends on its
// own. Names come from the code that writes them: mapPurposeToMessageType and
// appointment-reminders.js (confirmation, reminders, en route, arrival),
// reschedule-sms.js, and the completion texts persisted by
// complete-scheduled-service.js (sentSmsType) + service-report/delivery.js.
// A test scans those sources, so a new completion type must be classified here.
const AUTOMATED_VISIT_TEXT_TYPES = new Set([
  'confirmation', 'appointment_confirmation',
  'appointment_reminder', 'appointment_reminder_72h', 'appointment_reminder_24h',
  'reminder_72h', 'reminder_24h',
  'tech_en_route', 'tech_arrived',
  'service_complete', 'service_complete_with_invoice', 'service_complete_paid_receipt',
  'service_complete_prepaid', 'service_complete_annual_prepay', 'service_complete_annual_prepay_after_first_visit',
  'service_report_v1', 'service_report_v1_with_invoice',
]);

// The last text Waves sent on this thread (scoped to the Waves number the
// customer replied on: a question asked from a different line is a different
// thread — hook P1). Throws on a failed read; callers fail closed.
async function lastOutboundOnThread(toPhone, ourNumber) {
  const last = await db('sms_log')
    .where({ direction: 'outbound', to_phone: toPhone, from_phone: ourNumber })
    .whereIn('status', ['queued', 'sent', 'delivered']) // a failed/blocked send never reached them (hook P1)
    .where(function notInternal() { this.whereNot('message_type', 'internal_alert').orWhereNull('message_type'); })
    .where('created_at', '>', new Date(Date.now() - 24 * 60 * 60 * 1000))
    .orderBy('created_at', 'desc')
    .first('message_body', 'message_type', 'status');
  return last;
}

// Courtesy reply after an automated visit text (owner 2026-10-14): an automated visit text
// asks nothing a person is waiting to hear back on, even when its template
// carries a "reply"/"confirm" line. Only the explicit allowlist counts; a
// person's text ('manual', AI-approved drafts) and every unlisted type keep
// the question check. Only a text with delivery evidence counts: a 'queued'
// row has not reached the phone, so the customer is still answering whatever
// came before it (Codex #6331).
const DELIVERED_STATUSES = new Set(['sent', 'delivered']);
function isAutomatedVisitText(row) {
  return DELIVERED_STATUSES.has(String(row?.status || '').toLowerCase())
    && AUTOMATED_VISIT_TEXT_TYPES.has(String(row?.message_type || '').toLowerCase());
}

async function lastOutboundAskedQuestion(toPhone, ourNumber) {
  try {
    const last = await lastOutboundOnThread(toPhone, ourNumber);
    if (!last) return true;
    if (isAutomatedVisitText(last)) return false;
    // A question mark OR an explicit reply directive ("Reply YES to confirm",
    // "let us know", "text back") — templates ask without "?" (hook P1).
    return outboundAsksForReply(last.message_body);
  } catch (e) {
    logger.warn(`[twilio-webhook] awaiting-answer lookup failed: ${e.message}; treating as awaiting`);
    return true;
  }
}

// An affirmative tapback (Liked/Loved/👍-type emoji, the same ACK
// list as isQuietSmsReaction) on a thread whose last Waves text was automated
// is quiet even though that template quoted a "reply"/"confirm" line, but
// only when the tapback quotes that last text. ❓/👎
// and every other reaction keep their loud path. Fails closed (loud).
async function isAffirmativeReactionToAutomatedText(body, toPhone, ourNumber) {
  try {
    if (!isAffirmativeSmsReaction(body)) return false;
    const last = await lastOutboundOnThread(toPhone, ourNumber);
    if (!isAutomatedVisitText(last)) return false;
    // The tapback must quote THAT text, whole: a thumbs-up on an earlier staff
    // text must not go quiet because a reminder went out after it, and prefix
    // or substring matches let a staff text that is a prefix of (or sits inside)
    // the reminder through. Anything but an exact match (after whitespace and
    // case are collapsed) stays loud.
    const collapse = (t) => String(t || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const quoted = collapse(reactionQuotedTarget(body));
    return quoted !== '' && quoted === collapse(last.message_body);
  } catch (e) {
    logger.warn(`[twilio-webhook] reaction thread lookup failed: ${e.message}; leaving the reaction loud`);
    return false;
  }
}

function shouldReserveCorrectionJob(body, smsReaction) {
  return Boolean(body && !smsReaction
    && require('../config/feature-gates').isEnabled('contactCorrection')
    && require('../services/contact-correction').detectContactCorrectionIntent(body));
}

router._internals = {
  findSingleCustomerByPhone,
  hasOutboundHistory,
  intakeOutcome,
  shouldReserveCorrectionJob,
  lastOutboundAskedQuestion,
  isAffirmativeReactionToAutomatedText,
  AUTOMATED_VISIT_TEXT_TYPES,
  mirrorApplicantSmsCompliance,
};

async function mirrorApplicantSmsCompliance({ from, body, messageSid, stage, code = null, revokeOfferConsent = false }) {
  try {
    const { phoneMatchDigits } = require('../utils/phone');
    const variants = phoneMatchDigits(from);
    if (!variants.length) return;
    const openApps = await db('job_applications')
      .whereRaw("regexp_replace(COALESCE(contact_snapshot->>'phone', ''), '[^0-9]', '', 'g') = ANY (?::text[])", [variants])
      .whereIn('status', ['new', 'reviewed', 'interview', 'offer'])
      .select('id', 'comms_history');
    if (!openApps.length) return;
    const { appendCommsHistory, maskPhone: maskRecruitPhone } = require('../services/recruiting-comms');
    const { redactOfferLinks } = require('../utils/offer-link-redaction');
    const crypto = require('crypto');
    for (const app of openApps) {
      const hist = Array.isArray(app.comms_history) ? app.comms_history : [];
      if (messageSid && hist.some((e) => e && e.twilio_sid === messageSid)) continue;
      await appendCommsHistory(app.id, [{
        id: crypto.randomUUID(),
        at: new Date().toISOString(),
        stage,
        channel: 'sms',
        to: maskRecruitPhone(from),
        outcome: 'received',
        code,
        body: redactOfferLinks(body || ''),
        by: 'applicant',
        twilio_sid: messageSid || null,
      }]);
    }
    if (revokeOfferConsent) {
      await db('job_offers')
        .whereIn('application_id', openApps.map((a) => a.id))
        .whereIn('status', ['sent', 'date_requested'])
        .whereNotNull('text_consent_at')
        .update({ text_consent_at: null, updated_at: new Date() })
        .catch(() => {});
    }
  } catch (recErr) {
    if (!recErr || recErr.code !== '42P01') {
      logger.warn(`[twilio-webhook] recruiting compliance mirror failed (${stage}): ${recErr && recErr.message}`);
    }
  }
}

module.exports = router;
