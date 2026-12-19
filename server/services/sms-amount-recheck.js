'use strict';
// Send-time amount revalidation, shared by the scheduler's fire-time path
// (where it was written) and the immediate Agent Review send (follow-up #2
// on PR #5119): an outgoing body carrying numeric amounts must still match
// the CURRENT authoritative billing values, re-read fresh from the context
// aggregator, because a card can wait through a payment or an invoice
// change that inbound-thread staleness never sees. Fail CLOSED on any
// error — an unknowable account state must not send figures.
//
// PR #5331, real-answers (v12) decisions - the MONEY-SENTENCE CONTRACT (owner 2026-10-01; widened ~23:58Z to all money content):
//   an UNEDITED AI body may state a payment / invoice / refund / balance status, ANY dollar figure, or anything about Zelle only by
//   copying, verbatim, a sentence the decision's snapshot recorded (payment-status-contract.js) - and every copied sentence must STILL
//   be one the customer's records render right now (a copied Zelle sentence: same recipient, same live eligibility of its invoice).
//   Anything else money-shaped is held. There is no clause grammar here any more (no offer / denial classifier, no owed-amount pool).
//   A STAFF-EDITED body is the staff member's own wording (owner 2026-10-01 ~05:50Z): main's amount rule, and any Zelle contact in it
//   must be the current recipient for an invoice that still takes Zelle.
const db = require('../models/db');
const logger = require('./logger');
const drafter = require('./sms-shadow-drafter');
const paymentStatus = require('./payment-status-contract');
const photoFact = require('./sms-photo-fact');

// The amount forms and the payment-acknowledgement grammar are the
// draft-time guard's own (one definition for both amount guards): every
// amount syntax hasPriceQuote recognizes, and payment-history amounts only
// on a body that reads as an ack, so a stale "your balance is $X" can never
// re-authorize via the payment row.
const { AMOUNT_MASK_RE: AMOUNT_FORMS_RE, PAYMENT_ACK_RE } = drafter;

const cents = (v) => Math.round(Number(v) * 100);

function bodyAmountCents(body) {
  return (String(body || '').match(AMOUNT_FORMS_RE) || []).map((a) => cents(a.replace(/[^\d.]/g, '')));
}

// Independent-review P1 (finding 4, PR #5331): ZELLE_RECIPIENT is a live env
// var (no redeploy to flip), so it can change — or disappear — between a
// card's draft time and the moment it actually sends. "Zelle to <contact>"
// is the ONLY wording the drafter's own PAYMENT OPTIONS fact ever produces
// (buildFactsBlock / the paymentMoneyExtra prompt bullet in
// sms-shadow-drafter.js), so this same shape catches both an unedited draft
// and a human-edited body that still carries one.
// Any email, and any 10/11-digit US phone in whatever format ("(941) 555-1234",
// "941.555.1234", "+1 941 555 1234"), anywhere in a body that mentions Zelle.
// Phrase-anchored matching ("Zelle to X") missed "Zelle us at X" and "our
// Zelle is X", so every contact-shaped token in a Zelle body must be the
// current recipient.
const ZELLE_WORD_RE = /\bzelle\b/i;
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const PHONE_RE = /(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g;
const phoneDigits = (v) => String(v || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');

function zelleBodyContacts(body) {
  const text = String(body || '');
  if (!ZELLE_WORD_RE.test(text)) return [];
  return [
    ...(text.match(EMAIL_RE) || []).map((e) => ({ kind: 'email', value: e.toLowerCase() })),
    ...(text.match(PHONE_RE) || []).map((ph) => ({ kind: 'phone', value: phoneDigits(ph) })),
  ];
}

// A staff-written Zelle CONTACT (an email / phone in a body that mentions Zelle) must be the CURRENT recipient - a rotated or removed
// ZELLE_RECIPIENT blocks the send. (The AI's own Zelle sentences are copies, rechecked by re-rendering; this is the staff-edit path.)
function outgoingZelleStale(body) {
  const contacts = zelleBodyContacts(body);
  if (!contacts.length) return { stale: false };
  const { manualPayOptionsFromEnv } = require('../routes/pay-v2-helpers');
  const current = manualPayOptionsFromEnv()?.zelle?.recipient || null;
  if (!current) return { stale: true, reason: 'zelle_recipient_stale' };
  const currentEmail = String(current).toLowerCase();
  const currentPhone = phoneDigits(current);
  const ok = contacts.every((c) => (c.kind === 'email'
    ? c.value === currentEmail
    : currentPhone.length >= 10 && c.value === currentPhone));
  return ok ? { stale: false } : { stale: true, reason: 'zelle_recipient_stale' };
}

// Codex round-14 P2: keep the SPECIFIC reason the shared visibility check gave, so the
// scheduler's reviewer-facing note (AMOUNT_BLOCK_NOTES) says what actually changed
// (a third-party payer took the invoice / the payer or credit state could not be
// verified) instead of one generic "no longer eligible". Reasons with no reviewer
// mapping of their own stay the generic ineligible; a probe that could not complete
// is the recheck-failed reason.
const PASSTHROUGH_ZELLE_REASONS = new Set(['payer_owned', 'payer_unverifiable', 'credit_unverifiable']);
function zelleRecheckReason(visibilityReason) {
  if (PASSTHROUGH_ZELLE_REASONS.has(visibilityReason)) return visibilityReason;
  if (visibilityReason === 'eligibility_unverifiable') return 'zelle_recheck_failed';
  return 'zelle_invoice_ineligible';
}

/**
 * Pre-push audit P1 (finding 2): a Zelle contact that still matches the
 * CURRENT recipient (outgoingZelleStale above) is not enough on its own —
 * the invoice the drafter checked isZelleTransferEligible against when it
 * built the fact may have since been paid off, or a saved-card charge or
 * PaymentIntent may have started, either of which the pay page would now
 * withhold Zelle for. Re-runs the SAME predicate (server/routes/pay-v2.js
 * payPageZelleVisibility - live payer, pending credit, deposit settlement)
 * against that invoice's CURRENT state, exactly as fetchZelleEligibility
 * (sms-shadow-drafter.js) does at draft time. Fail CLOSED: no customerId,
 * no zelleInvoiceId (a body a human typed Zelle into by hand carries no
 * snapshot), an invoice that no longer resolves to this customer, or any
 * lookup error are all treated as ineligible.
 */
async function zelleInvoiceStillEligible({ customerId, zelleInvoiceId, dbh = db } = {}) {
  if (!customerId || !zelleInvoiceId) return { eligible: false, reason: 'zelle_invoice_unresolved' };
  try {
    const invoiceRow = await dbh('invoices').where({ id: zelleInvoiceId, customer_id: customerId }).first();
    if (!invoiceRow) return { eligible: false, reason: 'zelle_invoice_unresolved' };
    try {
      await require('./estimate-deposits').assertInvoiceDepositSettlementReady(dbh, invoiceRow, { lock: false });
    } catch (err) {
      if (err.code !== 'DEPOSIT_RECONCILIATION_REQUIRED') throw err;
      return { eligible: false, reason: 'zelle_invoice_ineligible' };
    }
    const { payPageZelleVisibility } = require('../routes/pay-v2');
    // READ-ONLY (Codex round-26 P1): send-time / draft-time rechecks never write to the charge-claim state.
    const visibility = await payPageZelleVisibility({ invoice: invoiceRow, dbh, readOnly: true });
    return visibility.visible ? { eligible: true } : { eligible: false, reason: zelleRecheckReason(visibility.reason) };
  } catch (err) {
    logger.warn(`[sms-amount-recheck] Zelle eligibility recheck failed for customer ${customerId}: ${err.message}; blocking send`);
    return { eligible: false, reason: 'zelle_recheck_failed' };
  }
}

/**
 * Are the amounts in `body` still backed by the customer's CURRENT billing
 * facts? Returns { stale: false } when the body carries no amounts or every
 * amount is authorized; { stale: true, reason } otherwise (including any
 * lookup failure). CURRENT OBLIGATIONS ONLY: a paid balance moves the same
 * figure into recent payments, so only what the customer still owes (balance,
 * open invoice, monthly dues) may validate an amount; payment-history amounts
 * validate only an acknowledgement.
 */
// `promptVersion` (the decision's own) selects the strict rule: a real-
// answers draft is rechecked as one even after the gate is rolled back
// while its card is still pending (Codex #5194 r2 P1). Without a version
// the live gate decides.
function strictForVersion(promptVersion) {
  if (typeof promptVersion === 'string' && promptVersion) return promptVersion.startsWith('house_voice_v12');
  return require('./sms-followup-sla').realAnswersGateOn();
}

// The LIVE Zelle facts for one invoice - what the renderer turns into a Zelle sentence (payment-status-contract.zelleSentences): offer
// (recipient configured + the invoice takes Zelle now), invoice_unavailable (CONFIRMED not eligible), not_offered (no recipient), or
// null (no invoice / an unverifiable state: renders nothing). The SAME function builds the draft's facts and re-renders at send.
const ZELLE_UNVERIFIABLE = new Set(['zelle_recheck_failed', 'payer_unverifiable', 'credit_unverifiable', 'zelle_invoice_unresolved']);
async function liveZelleFacts({ customerId, invoiceId, dbh = db } = {}) {
  const { manualPayOptionsFromEnv } = require('../routes/pay-v2-helpers');
  const recipient = manualPayOptionsFromEnv()?.zelle?.recipient || null;
  if (!recipient) return { state: 'not_offered', invoiceId: invoiceId || null, invoiceNumber: null, recipient: null };
  if (!customerId || !invoiceId) return { state: null, invoiceId: invoiceId || null, invoiceNumber: null, recipient };
  let invoiceNumber = null;
  try {
    const row = await dbh('invoices').where({ id: invoiceId, customer_id: customerId }).first('invoice_number');
    // the target invoice is GONE (deleted / moved to another customer): a change, not an outage
    if (!row) return { state: null, invoiceId, invoiceNumber: null, recipient };
    invoiceNumber = row.invoice_number || null;
  } catch {
    return { state: null, invoiceId, invoiceNumber: null, recipient, unverifiable: true };
  }
  const eligibility = await zelleInvoiceStillEligible({ customerId, zelleInvoiceId: invoiceId, dbh });
  // Codex round-62 P1: the recipient is read AGAIN after the eligibility awaits - one rotated or removed meanwhile is the one returned
  const recipientNow = manualPayOptionsFromEnv()?.zelle?.recipient || null;
  if (!recipientNow) return { state: 'not_offered', invoiceId, invoiceNumber: null, recipient: null };
  if (!eligibility.eligible && ZELLE_UNVERIFIABLE.has(eligibility.reason)) return { state: null, invoiceId, invoiceNumber, recipient: recipientNow, unverifiable: true };
  return { state: eligibility.eligible ? 'offer' : 'invoice_unavailable', invoiceId, invoiceNumber, recipient: recipientNow };
}

// Cheap, read-free pre-screen for the send seams (Codex round-11 P1): does this body carry anything the recheck judges - a dollar figure /
// price grammar, any mention of Zelle, or (real-answers drafts only) payment-status vocabulary (customer's message unknown => scoped)?
// A body with none (a reply about scheduling, thanks, ...) needs no decision / customer / billing reads at all. Gate off (and no v12
// decision) the status trigger is off.
function bodyHasPaymentStatusVocabulary(body) {
  const text = String(body || '');
  return paymentStatus.assertsPaymentStatus(text, { inboundText: null })
    || paymentStatus.hasPriorPayLinkClaim(text)
    || require('./sms-grounded-facts-guard').solicitsSensitivePaymentDetails(text);
}
function bodyHasMoneyOrCredentialTrigger(text, inboundMessage) {
  return bodyAmountCents(text).length > 0
    || ZELLE_WORD_RE.test(text)
    || paymentStatus.hasPercentFigure(text)
    || paymentStatus.claimsCardFee(text, inboundMessage)
    || paymentStatus.claimsPrepaidCount(text, inboundMessage)
    || paymentStatus.claimsEstimateTerms(text, inboundMessage)
    || paymentStatus.hasPriorPayLinkClaim(text)
    || require('./sms-grounded-facts-guard').solicitsSensitivePaymentDetails(text);
}
function bodyNeedsMoneyRecheck(body, { inboundMessage = null, promptVersion = null, statusVocabulary = true } = {}) {
  const text = String(body || '');
  if (!text) return false;
  // a prepaid visit count (the rendered sentence or the model's own words) is judged and fingerprinted like an amount, whatever the customer asked;
  // so is a term of the estimate (a waiver, a saving), any answer to a question about the setup fee or paying for the year,
  // any prior-delivery pay-link claim, and any request soliciting sensitive payment credentials
  if (bodyHasMoneyOrCredentialTrigger(text, inboundMessage)) return true;
  if (statusVocabulary && strictForVersion(promptVersion)
      && paymentStatus.assertsPaymentStatus(text, { inboundText: inboundMessage == null ? null : String(inboundMessage) })) return true;
  try { return !!require('./sms-suggest-mode').hasPriceQuote(text); } catch { return true; }
}
// A body with money in it also gets the billing-fingerprint check at the provider boundary (Codex round-49 P1). A report delivery sentence
// alone is about no money: it is rechecked (reportDeliveryStale), not fingerprinted.
const bodyNeedsBillingBoundaryCheck = bodyNeedsMoneyRecheck;

// ---- REPORT DELIVERY (texting AI gap 2) ----------------------------------------------------------------------------------------------
// A body that states whether a visit's service report was emailed (the drafter's REPORT DELIVERY sentences) is rechecked at send: each such
// sentence must still be one today's delivery rows render (sms-shadow-drafter.reportDeliverySentences over a fresh read). A delivery that
// moved on (queued to sent, a bounce, the account's email changed) refuses as report_delivery_changed; a read that failed as
// report_delivery_recheck_failed (retryable).
const REPORT_SENTENCE_START = 'The service report for your ';
const DAY_TEXT = '[A-Z][a-z]+, [A-Z][a-z]{2} \\d{1,2}';
// The rendered forms. A staff edit keeps its own wording: only a sentence of one of these forms is held to the live rows then.
const REPORT_SENTENCE_RE = new RegExp(`The service report for your [^\\n]{1,80}? visit on ${DAY_TEXT} (?:has not been emailed(?: yet)?\\.|was emailed on ${DAY_TEXT}(?: to your email address on file| to an email address that is no longer yours on file|, but that email did not reach you)?\\.)`, 'g');
const flatText = (text) => String(text || '').replace(/\s+/g, ' ').replace(/[\u2018\u2019]/g, "'");
const claimsReportDelivery = (text) => flatText(text).includes(REPORT_SENTENCE_START);
function bodyNeedsPaymentRecheck(body, options = {}) {
  // (a photo identification in the AI's own words too, read-free with the stricter photo-text rule: the full recheck reads the inbound's media)
  return claimsReportDelivery(body) || photoFact.claimsPhotoCheck(body) || photoFact.photoClaimInOwnWords(body, { inboundHasPhoto: true })
    || bodyNeedsMoneyRecheck(body, options);
}
async function reportDeliveryStale({ customerId, text, humanEditedBody = false, dbh = db }) {
  const flat = flatText(text);
  if (!flat.includes(REPORT_SENTENCE_START)) return { stale: false, rest: String(text || '') };
  if (!customerId) return { stale: true, reason: 'amount_recheck_no_customer' };
  try {
    const context = await loadCustomerContext(customerId, dbh, { reports: true });
    const live = context ? drafter.reportDeliverySentences(context.reportDeliveries) : null;
    if (!live) return { stale: true, reason: 'report_delivery_recheck_failed' };
    // an AI body: every report sentence it starts must be a live one, whole; a staff edit: only the sentences of the rendered forms
    const starts = [...flat.matchAll(new RegExp(REPORT_SENTENCE_START, 'g'))].map((m) => m.index);
    const claims = humanEditedBody === true ? [...flat.matchAll(REPORT_SENTENCE_RE)].map((m) => m.index) : starts;
    if (!claims.every((at) => live.some((sentence) => flat.startsWith(sentence, at)))) return { stale: true, reason: 'report_delivery_changed' };
    // the verified sentences are removed before the money rules judge the rest: a delivery sentence is not a payment status
    return { stale: false, rest: live.reduce((rest, sentence) => rest.split(sentence).join(' '), flat) };
  } catch (err) {
    logger.warn(`[sms-amount-recheck] report delivery recheck failed for customer ${customerId}: ${err.message}; blocking send`);
    return { stale: true, reason: 'report_delivery_recheck_failed' };
  }
}

// ---- PHOTO CHECK (texting AI gap 6) --------------------------------------------------------------------------------------------------
// A body that copies a PHOTO CHECK sentence (sms-photo-fact.js: the photo checker's stored reading of a customer's photo text) is rechecked
// at send against the reading of the ONE inbound text the decision answers (its sms_log_id): the sentence must still be the one a fresh read
// of that reading renders (the assessment not archived or relinked, its photo_triage draft not rejected, a visit still booked). Changed ->
// photo_check_changed; no inbound text to bind to -> photo_check_no_inbound; a read that failed -> photo_check_recheck_failed (retryable). An AI body may say what a photo shows only through a live sentence: after the live sentences are
// removed, a photo identification in its own words -> photo_check_unverified. A staff edit keeps its own wording: only a sentence of the
// rendered forms is held to the live readings then.
// The PHOTO CHECK sentences a fresh read renders for this inbound text (the drafter's own renderer over a fresh context); null = a read failed.
async function livePhotoSentences(customerId, inboundSmsLogId, dbh) {
  const [checks, context] = await Promise.all([photoFact.loadPhotoChecks(customerId, { db: dbh, smsLogId: inboundSmsLogId }), loadCustomerContext(customerId, dbh)]);
  return checks && context ? [...new Set(checks.map((check) => photoFact.sentenceForContext(context, check)).filter(Boolean))] : null;
}
// Whether the inbound text the decision answers carried a photo (sms_log.metadata.media, as the webhook stores it). No inbound text to read,
// or no media list on it: assumed it did (the stricter own-words rule). A read that fails throws: the caller refuses as photo_check_recheck_failed.
async function inboundCarriedPhoto(inboundSmsLogId, dbh) {
  if (!inboundSmsLogId) return true;
  const row = await dbh('sms_log').where({ id: inboundSmsLogId }).first('metadata');
  if (!row) throw new Error(`inbound sms_log ${inboundSmsLogId} not found`);
  // (an unknown media list - null metadata, no media key - counts as a photo: the stricter rule)
  return require('./sms-gratitude-context').mediaCountFromMetadata(row.metadata) !== 0;
}
// An AI body's own photo wording, judged with the linked inbound text's media flag. null = none (or not an AI body).
async function ownPhotoWordsReason({ rest, judge, inboundSmsLogId, dbh }) {
  if (!judge || !photoFact.photoClaimInOwnWords(rest, { inboundHasPhoto: true })) return null;
  const inboundHasPhoto = await inboundCarriedPhoto(inboundSmsLogId, dbh);
  return photoFact.photoClaimInOwnWords(rest, { inboundHasPhoto }) ? 'photo_check_unverified' : null;
}
// The copied PHOTO CHECK sentences against the live reading of the decision's inbound text: { reason } or { rest } (live sentences removed).
async function copiedPhotoSentences({ flat, customerId, inboundSmsLogId, humanEditedBody, dbh }) {
  if (!customerId) return { reason: 'amount_recheck_no_customer' };
  if (!inboundSmsLogId) return { reason: 'photo_check_no_inbound' };
  const live = await livePhotoSentences(customerId, inboundSmsLogId, dbh);
  if (!live) return { reason: 'photo_check_recheck_failed' };
  // an AI body: every photo sentence it starts must be a live one, whole; a staff edit: only the rendered forms it carries
  const forms = humanEditedBody === true ? photoFact.allRenderableSentences().filter((sentence) => flat.includes(sentence)) : null;
  const rest = live.reduce((acc, sentence) => acc.split(sentence).join(' '), flat);
  const unverified = forms ? forms.some((sentence) => !live.includes(sentence)) : photoFact.claimsPhotoCheck(rest);
  return unverified ? { reason: 'photo_check_changed' } : { rest };
}
async function photoCheckStale({ customerId, inboundSmsLogId = null, text, humanEditedBody = false, aiBody = false, dbh = db }) {
  const flat = flatText(text);
  const claimed = photoFact.claimsPhotoCheck(flat);
  const judge = aiBody && humanEditedBody !== true;
  if (!claimed && !(judge && photoFact.photoClaimInOwnWords(flat, { inboundHasPhoto: true }))) return { stale: false, rest: String(text || '') };
  try {
    const copied = claimed ? await copiedPhotoSentences({ flat, customerId, inboundSmsLogId, humanEditedBody, dbh }) : { rest: flat };
    const reason = copied.reason || await ownPhotoWordsReason({ rest: copied.rest, judge, inboundSmsLogId, dbh });
    return reason ? { stale: true, reason } : { stale: false, rest: copied.rest };
  } catch (err) {
    logger.warn(`[sms-amount-recheck] photo check recheck failed for customer ${customerId}: ${err.message}; blocking send`);
    return { stale: true, reason: 'photo_check_recheck_failed' };
  }
}

// The copied fact sentences that are about no money (REPORT DELIVERY, PHOTO CHECK): each is rechecked against a fresh read and removed
// before the money rules judge the rest. (an AI body = a prompt version on the decision, as for the Zelle rule)
async function factSentencesStale({ customerId, inboundSmsLogId, body, promptVersion, humanEditedBody, dbh }) {
  if (require('./sms-grounded-facts-guard').solicitsSensitivePaymentDetails(body)) {
    return { stale: true, reason: 'sensitive_payment_solicitation' };
  }
  const report = await reportDeliveryStale({ customerId, text: body, humanEditedBody, dbh });
  if (report.stale) return report;
  return photoCheckStale({ customerId, inboundSmsLogId, text: report.rest, humanEditedBody, aiBody: Boolean(promptVersion), dbh });
}

// The customer's current context, fresh, or null (no customer row / nothing loadable): never substituted by {} - a missing
// context is a failed read, not an empty account.
// `staffFacts` ({ prepaid: true }, { estimate: true }): also the facts a copied texting-AI sentence is rendered from, so it is re-rendered from live rows.
async function loadCustomerContext(customerId, dbh = db, staffFacts = null) {
  const customerRow = await dbh('customers').where({ id: customerId }).first();
  return customerRow ? require('./context-aggregator').getContextForCustomer(customerRow, staffFacts ? { includeSmsStaffFacts: staffFacts } : {}) : null;
}
// The staff facts (sms-staff-facts) a copied sentence is rendered from: the option that reads them, where they sit in the context and the
// sentence shape. Only the facts a copy needs are read at send, and a read that FAILED (null) is an outage. The estimate's setup fee and
// pay-for-the-year total are their own read (estimateFacts.terms): it can fail while the price lines beside it were read.
const estimateTermsOf = (context) => (context.estimateFacts == null ? null : context.estimateFacts.terms);
const STAFF_FACT_SENTENCES = [
  { option: 'prepaid', read: (context) => context.prepaidPlans, shape: 'prepaid_visits_left' },
  { option: 'estimate', read: (context) => context.estimateFacts, shape: 'estimate_application_price' },
  ...['estimate_setup_fee', 'estimate_setup_fee_prepay_waived', 'estimate_setup_fee_waived', 'estimate_no_setup_fee', 'estimate_prepay_total']
    .map((shape) => ({ option: 'estimate', read: estimateTermsOf, shape })),
];
const staffFactsFor = (copied) => STAFF_FACT_SENTENCES.filter(({ shape }) => copied.some((t) => paymentStatus.SHAPES[shape].test(t)));

/**
 * THE CONTRACT at send time. The snapshot (input_snapshot.payment_status_snapshot) names the sentences the draft copied; they are the
 * only authorized money wording. { reason, zelle }: reason null when the body may go out, else
 *   payment_status_unauthorized        - after the copies are removed the body still asserts a status, carries a dollar figure / price
 *                                        grammar / Zelle, or a copy answers a different record than the customer named
 *   payment_status_not_auto_sendable   - (auto-send only) a payment-scoped reply with anything beyond copies and inert text
 *   payment_status_ambiguous           - (auto-send only) a copied receipt / invoice line had 2+ rendered candidates: a person picks
 *   payment_status_changed             - a copied sentence is no longer one the records render right now
 *   payment_status_recheck_no_customer / payment_status_recheck_failed - unverifiable, fail closed
 * `zelle` = the live Zelle facts a copied Zelle sentence was re-rendered from (the provider boundary re-reads them).
 */
async function verifyRecentPayLinkLive({ snapLink, customerId, ctx, dbh, stripeService }) {
  try {
    const liveCtx = ctx || await loadCustomerContext(customerId, dbh);
    if (!liveCtx || liveCtx.billing?.unavailable === true) return { ok: false, reason: 'payment_status_recheck_failed', liveCtx: null };
    const verified = await require('./recent-pay-link-fact').resolveRecentPayLinkFact({
      context: liveCtx,
      inboundPhone: snapLink.inbound_phone || liveCtx.customer?.phone,
      inboundToPhone: snapLink.inbound_to_phone || null,
      smsLogId: snapLink.sms_log_id ?? null,
      db: dbh,
      stripeService,
    });
    if (verified.unavailable === true) return { ok: false, reason: 'payment_status_recheck_failed', liveCtx };
    return verified.covered === true
      ? { ok: true, allowPriorPayLinkReminder: true, liveCtx }
      : { ok: false, reason: 'payment_status_changed', liveCtx };
  } catch {
    return { ok: false, reason: 'payment_status_recheck_failed', liveCtx: null };
  }
}

async function precheckPaymentVerdict({ text, afterCopies, snapshot, customerId, ctx, dbh, stripeService }) {
  if (require('./sms-grounded-facts-guard').solicitsSensitivePaymentDetails(text)) {
    return { ok: false, reason: 'sensitive_payment_solicitation', liveCtx: ctx };
  }
  if (!paymentStatus.hasPriorPayLinkClaim(afterCopies)) return { ok: true, allowPriorPayLinkReminder: false, liveCtx: ctx };
  const snapLink = snapshot?.recent_pay_link;
  if (snapLink?.verified !== true) return { ok: false, reason: 'payment_status_unauthorized', liveCtx: ctx };
  if (!customerId) return { ok: false, reason: 'payment_status_recheck_no_customer', liveCtx: ctx };
  return verifyRecentPayLinkLive({ snapLink, customerId, ctx, dbh, stripeService });
}

function verdictRemainderInvalid(remainder, copied, inboundText, scoped, { allowPriorPayLinkReminder = false } = {}) {
  return paymentStatus.remainderHasMoney(remainder, inboundText, { allowPriorPayLinkReminder })
    || paymentStatus.assertsPaymentStatus(remainder, { inboundText, scoped })
    || paymentStatus.estimateTermsCopyNotAlone(copied, remainder)
    || paymentStatus.copiesOffTarget(copied, inboundText);
}

async function paymentStatusVerdict({ customerId, body, snapshot = null, inboundMessage = null, dbh = db, ctx = null, autoSend = false, stripeService } = {}) {
  const text = String(body || '');
  const authorized = Array.isArray(snapshot?.sentences) ? snapshot.sentences.filter((s) => typeof s === 'string') : [];
  const copied = paymentStatus.copiedSentences(text, authorized);
  // (a verbatim COMPANY FACTS money-policy sentence is fixed policy, not a status: removed like a copy - Codex #6447 r1/r11)
  const afterCopies = text.length > paymentStatus.MAX_REPLY_CHARS ? text : paymentStatus.withoutCopies(text, copied);
  const precheck = await precheckPaymentVerdict({ text, afterCopies, snapshot, customerId, ctx, dbh, stripeService });
  if (!precheck.ok) return { reason: precheck.reason, zelle: null };
  // a verbatim policy copy is removed for a person's send only; the autonomous send keeps it, so autoSendScopeBlock holds it
  const remainder = autoSend || text.length > paymentStatus.MAX_REPLY_CHARS
    ? afterCopies
    : paymentStatus.withoutCompanyPolicyCopies(afterCopies, inboundMessage, { allowPriorPayLinkReminder: precheck.allowPriorPayLinkReminder });
  const inboundText = inboundMessage == null ? null : String(inboundMessage);
  const scoped = snapshot?.scoped === true || authorized.length > 0;
  if (verdictRemainderInvalid(remainder, copied, inboundText, scoped, { allowPriorPayLinkReminder: precheck.allowPriorPayLinkReminder })) return { reason: 'payment_status_unauthorized', zelle: null };
  // The AUTONOMOUS rung does not trust the detector alone: a payment-scoped reply auto-sends only as verbatim copies plus inert text.
  if (autoSend) {
    const scopeBlock = paymentStatus.autoSendScopeBlock({ reply: text, inboundText, snapshot });
    if (scopeBlock) return { reason: scopeBlock, zelle: null };
  }
  const recheckCtx = staffFactsFor(copied).length ? ctx : precheck.liveCtx;
  return copied.length ? copiedSentencesStillRendered({ customerId, copied, snapshot, ctx: recheckCtx, dbh, autoSend }) : { reason: null, zelle: null };
}
// A staff-EDITED body keeps the staff member's own wording, but a staff-fact sentence the AI copied and the edit left in place (a greeting was
// added around it) is still a claim about live rows: re-render it. { stale: true, reason } when it no longer holds, else { stale: false, rest }:
// the body with the revalidated copies removed (the owed-amount rule then judges only what staff typed: a copy's own figure is not an amount owed).
async function retainedStaffFactStale({ customerId, text, snapshot, dbh }) {
  const authorized = Array.isArray(snapshot?.sentences) ? snapshot.sentences.filter((s) => typeof s === 'string') : [];
  const flat = text.replace(/\s+/g, ' ').replace(/[\u2018\u2019]/g, "'");
  const retained = authorized.filter((t) => staffFactsFor([t]).length && flat.includes(t)); // plain text: the AI-wording rules of copiedSentences are stricter than a staff edit
  if (!retained.length) return { stale: false, rest: text };
  const live = await copiedSentencesStillRendered({ customerId, copied: retained, snapshot: snapshot || {}, ctx: null, dbh });
  return live.reason ? { stale: true, reason: live.reason } : { stale: false, rest: retained.reduce((rest, t) => rest.split(t).join(' '), flat) };
}
async function paymentStatusSendBlockReason(args = {}) {
  return (await paymentStatusVerdict(args)).reason;
}
// Every copied sentence must still be one the records render right now (a fresh read; unreadable => fail closed). A copied Zelle
// sentence is re-rendered from the LIVE Zelle facts of the invoice it named (snapshot.zelle.invoice_id).
async function copiedSentencesStillRendered({ customerId, copied, snapshot, ctx, dbh, autoSend }) {
  if (!customerId) return { reason: 'payment_status_recheck_no_customer', zelle: null };
  if (snapshot.customer_id && String(snapshot.customer_id) !== String(customerId)) return { reason: 'payment_status_changed', zelle: null };
  try {
    const needs = staffFactsFor(copied);
    const context = ctx || await loadCustomerContext(customerId, dbh, needs.length ? Object.fromEntries(needs.map(({ option }) => [option, true])) : null);
    // Codex round-75 P2: the aggregator reports an inner read failure as billing.unavailable (not a throw) - an outage, retryable,
    // never "the sentence is no longer true"; so is a staff-fact lookup that failed (null), where a successful read that no longer
    // renders the sentence is "changed"
    if (!context || context.billing?.unavailable === true || needs.some(({ read }) => read(context) == null)) return { reason: 'payment_status_recheck_failed', zelle: null };
    const copiesZelle = copied.some((t) => ZELLE_WORD_RE.test(t));
    const zelle = copiesZelle ? await liveZelleFacts({ customerId, invoiceId: snapshot?.zelle?.invoice_id || null, dbh }) : null;
    // Codex round-71 P2: an UNREADABLE Zelle state (a target invoice whose eligibility could not be verified) is an outage, not a change -
    // it stays retryable instead of retiring the reviewed decision
    if (zelleUnverifiable(zelle)) return { reason: 'zelle_recheck_failed', zelle: null };
    const live = paymentStatus.renderPaymentStatusSentences(zelle ? { ...context, billing: { ...(context.billing || {}), zelleFacts: zelle } } : context)
      .map((s) => s.text);
    if (!copied.every((t) => live.includes(t))) return { reason: 'payment_status_changed', zelle: null };
    // Codex round-70 P2 (hold when ambiguous, owner 2026-10-02): the AUTO-send recheck recounts each copied line's family from the LIVE
    // render - a second receipt that arrived after drafting makes the copy a guess again
    if (autoSend) {
      // (Codex round-74 P2: records too - a disputed / unknown row renders nothing but is still a candidate)
      const counts = paymentStatus.candidateFamilyCounts(live, context.billing);
      if (copied.some((t) => { const f = paymentStatus.sentenceFamily(t); return f != null && counts[f] !== 1; })) return { reason: 'payment_status_ambiguous', zelle: null };
    }
    return { reason: null, zelle };
  } catch (err) {
    logger.warn(`[sms-amount-recheck] payment-status recheck failed for customer ${customerId}: ${err.message}; blocking send`);
    return { reason: 'payment_status_recheck_failed', zelle: null };
  }
}

// STAFF-EDITED (or pre-v12) bodies: a Zelle contact is real payment instructions - it must be the current recipient, and the invoice the
// decision targeted (zelleInvoiceId) must still take Zelle. A Zelle mention with no contact is the staff member's own words.
// The invoice is the one the BODY names when it names one (a reviewer edit can re-target the instructions - Codex rounds 29/30), else the
// decision's target, else the invoice the customer's message names / their one open invoice (resolveZelleTargetInvoice); unresolvable
// => no invoice => not eligible (fail closed).
// liveZelleFacts could not READ the target invoice's Zelle state (a lookup failure, an unverifiable eligibility reason): an outage, never
// 'changed' (Codex round-71 P2). A gone invoice or no target is a change, not this.
const zelleUnverifiable = (facts) => facts?.unverifiable === true;
async function staffZelleStale({ customerId, text, zelleInvoiceId, inboundMessage = null, dbh }) {
  if (!zelleBodyContacts(text).length) return { stale: false, zelle: null };
  const recipient = outgoingZelleStale(text);
  if (recipient.stale) return { ...recipient, zelle: null };
  const { resolveZelleTargetInvoice, explicitInvoiceReference } = require('./zelle-target-invoice');
  let invoiceId = zelleInvoiceId || null;
  const bodyNamesInvoice = explicitInvoiceReference(text);
  if (customerId && (bodyNamesInvoice || !invoiceId)) {
    try {
      const ctx = await loadCustomerContext(customerId, dbh);
      // (a staff-typed figure in the edited body is deliberate: it may select among several open invoices - the customer's may not)
      const resolved = (bodyNamesInvoice ? resolveZelleTargetInvoice(ctx?.billing, text, { figuresIdentify: true }) : resolveZelleTargetInvoice(ctx?.billing, inboundMessage)).invoiceId || null;
      // the body's own reference decides when it has one (Codex rounds 71/73: "use Zelle to send $210" checks the $210 invoice); a number
      // or figure that points at no single invoice is UNRESOLVED => blocked (Codex round-79 P1, hold when ambiguous: "Zelle $305" may be
      // the aggregate of two invoices - never silently the draft's old target). No reference in the body: the decision's target.
      invoiceId = bodyNamesInvoice ? resolved : (resolved || invoiceId || null);
    } catch (err) {
      logger.warn(`[sms-amount-recheck] Zelle target lookup failed for customer ${customerId}: ${err.message}; blocking send`);
      return { stale: true, reason: 'zelle_recheck_failed', zelle: null };
    }
  }
  const facts = await liveZelleFacts({ customerId, invoiceId, dbh });
  if (zelleUnverifiable(facts)) return { stale: true, reason: 'zelle_recheck_failed', zelle: null };
  return facts.state === 'offer' ? { stale: false, zelle: facts } : { stale: true, reason: 'zelle_invoice_ineligible', zelle: null };
}

// OWED AMOUNTS (main's rule, staff-edited and pre-v12 bodies): every figure is what is still owed, or a payment-history figure in a body
// that reads as an acknowledgement (masked first, audit P1 - the ack grammar stops at a period, and "$95.50" must not end the clause).
async function ownedAmountsStale({ customerId, text, dbh }) {
  const amounts = bodyAmountCents(text);
  if (!amounts.length) return { stale: false };
  if (!customerId) return { stale: true, reason: 'amount_recheck_no_customer' };
  try {
    // (getContextForCustomer's default skips the LIVE ETA lookup - Codex round-2 P2, PR #5334 - so this send-time read makes no GPS call)
    const ctx = await loadCustomerContext(customerId, dbh);
    // A missing customer/context is a failed read, not an empty account — fail closed instead of {}.
    if (!ctx) return { stale: true, reason: 'amount_recheck_no_customer' };
    const { owed, paid } = drafter.billingAmountCents(ctx);
    const ack = PAYMENT_ACK_RE.test(text.replace(AMOUNT_FORMS_RE, ' AMT '));
    return amounts.some((a) => !owed.has(a) && !(ack && paid.has(a))) ? { stale: true, reason: 'amount_no_longer_authorized' } : { stale: false };
  } catch (err) {
    logger.warn(`[sms-amount-recheck] amount revalidation failed for customer ${customerId}: ${err.message}; blocking send`);
    return { stale: true, reason: 'amount_recheck_failed' };
  }
}

function stripPolicyForNonStrict(text, inboundMessage, humanEditedBody, autoSend = false) {
  return (humanEditedBody === true || autoSend === true)
    ? text
    : require('./payment-status-contract').withoutCompanyPolicyCopies(text, inboundMessage);
}

function unverifiableNonStrictPolicyReason(text, { promptVersion, humanEditedBody, inboundMessage }) {
  if (!promptVersion || humanEditedBody === true) return null;
  if (ZELLE_WORD_RE.test(text) && !zelleBodyContacts(text).length) return 'zelle_claim_unverifiable';
  if (paymentStatus.claimsCardFee(text, inboundMessage)) return 'card_fee_claim_unverifiable';
  return null;
}

/**
 * Is an outgoing body still authorized by the customer's CURRENT billing? { stale: false, zelle } or { stale: true, reason }.
 *   - unedited real-answers (v12) body: the money-sentence contract (paymentStatusVerdict) - nothing else;
 *   - staff-edited v12 body, or a pre-v12 body: a Zelle contact rechecked (staffZelleStale), then main's owed-amount rule unless the
 *     caller trusts the owed figures (`trustOwedAmounts`, the scheduler's reviewed-figure trust, owner ruling 2026-07-30).
 * `zelle` = the live Zelle facts the verdict stood on, re-read at the provider boundary (billing-fingerprint).
 */
async function outgoingAmountsStale({
  customerId, body, promptVersion = null, zelleInvoiceId = null, dbh = db, trustOwedAmounts = false,
  // the customer's own inbound wording (decision.inbound_message / the sms_log row's body): scopes the payment-status detector
  inboundMessage = null,
  // input_snapshot.payment_status_snapshot of the decision (null = the draft copied no sentence)
  paymentStatusSnapshot = null,
  // Owner ruling 2026-10-01: the body is a STAFF EDIT of the AI draft (callers compare it with the stored draft; auto-send never sets this).
  humanEditedBody = false,
  // Autonomous sends never inherit the human-reviewed general-policy stripping exemption.
  autoSend = false,
  // The inbound sms_log row the decision answers (agent_decisions.sms_log_id): a copied PHOTO CHECK sentence is bound to its reading.
  inboundSmsLogId,
} = {}) {
  const verified = await factSentencesStale({ customerId, inboundSmsLogId, body, promptVersion, humanEditedBody, dbh });
  if (verified.stale) return verified;
  const text = verified.rest;
  if (strictForVersion(promptVersion) && humanEditedBody !== true) {
    const verdict = await paymentStatusVerdict({ customerId, body: text, snapshot: paymentStatusSnapshot, inboundMessage, dbh, autoSend });
    return verdict.reason ? { stale: true, reason: verdict.reason } : { stale: false, ...(verdict.zelle ? { zelle: verdict.zelle } : {}) };
  }
  // Codex round-77 P1: an UNEDITED pre-v12 AI draft that says anything about Zelle without a contact ("Yes, Zelle is available", "We don't
  // take Zelle") cannot be re-checked against today's configuration or invoice (v11 never had Zelle facts) - held, never sent. Only a
  // staff member's own wording carries the staff exemption — or a verbatim general live payment policy copy (Card #3, human-reviewed only).
  // (an AI draft = a prompt version on the decision; a hand-typed body with none is the staff member's own wording)
  const textForNonStrict = stripPolicyForNonStrict(text, inboundMessage, humanEditedBody, autoSend);
  const policyUnverifiable = unverifiableNonStrictPolicyReason(textForNonStrict, { promptVersion, humanEditedBody, inboundMessage });
  if (policyUnverifiable) return { stale: true, reason: policyUnverifiable };
  const retained = await retainedStaffFactStale({ customerId, text: textForNonStrict, snapshot: paymentStatusSnapshot, dbh });
  if (retained.stale) return retained;
  const zelle = await staffZelleStale({ customerId, text: textForNonStrict, zelleInvoiceId, inboundMessage, dbh });
  if (zelle.stale) return { stale: true, reason: zelle.reason };
  const amounts = trustOwedAmounts ? { stale: false } : await ownedAmountsStale({ customerId, text: retained.rest, dbh });
  return amounts.stale ? amounts : { stale: false, ...(zelle.zelle ? { zelle: zelle.zelle } : {}) };
}

module.exports = {
  outgoingAmountsStale, bodyAmountCents, outgoingZelleStale, zelleBodyContacts, zelleInvoiceStillEligible, liveZelleFacts,
  paymentStatusVerdict, paymentStatusSendBlockReason, bodyNeedsPaymentRecheck, bodyHasPaymentStatusVocabulary, bodyNeedsBillingBoundaryCheck,
  reportDeliveryStale,
  photoCheckStale,
};
