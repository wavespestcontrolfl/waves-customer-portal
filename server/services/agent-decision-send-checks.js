'use strict';
// The revalidations an Agent Review decision must pass at the moment it is
// actually sent (PR #5119 follow-up #6): one place, one verdict, shared by
// the immediate /sms send and the queue-time /schedule-sms verification.
// The route (verifyAgentDecisionForSend) keeps ownership and thread
// staleness and orchestrates; everything below is a pure "may this body go
// out?" question over the decision row and the outgoing text.
//
// Each check refuses rather than rewrites: the reviewer approved specific
// wording, and a fact that moved needs a fresh look, not a silent edit.

function parseInputSnapshot(inputSnapshot) {
  if (!inputSnapshot) return null;
  try {
    return typeof inputSnapshot === 'string' ? JSON.parse(inputSnapshot) : inputSnapshot;
  } catch {
    return null;
  }
}

// Real-answers drafts (prompt family house_voice_v12*) are the ones whose facts
// carry billing amounts and LABEL FACTS; older drafts are left as they were.
const isRealAnswersDecision = (decision) => typeof decision.prompt_version === 'string' && decision.prompt_version.startsWith('house_voice_v12');
// Owner ruling 2026-10-01: a STAFF EDIT is the staff member's own wording, so the payment-status contract does not judge it. Edited =
// the outgoing body differs (whitespace-normalized) from the AI draft stored on the decision. No stored draft => the body is treated as
// the AI's: STRICT. Auto-send never carries an edit and never passes this.
const normalizeBody = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
function bodyIsStaffEdited(storedDraft, outgoingBody) {
  const stored = normalizeBody(storedDraft);
  return !!stored && normalizeBody(outgoingBody) !== stored;
}

// The customer's own inbound wording for this decision - what scopes the
// payment-status detector and names the invoice a Zelle offer is about.
// `decision.inbound_message` is the linked
// sms_log row's body (verifyAgentDecisionForSend's own select, joined at
// query time); input_snapshot's `sms.body` is the same text stashed at
// draft time and covers a decision the caller selected without that join.
// A draft that answers several texts at once (sms-settled-texts.js) is linked to the last one: its words are the snapshot's.
function resolveInboundMessage(decision) {
  const sms = parseInputSnapshot(decision?.input_snapshot)?.sms;
  if (!sms?.joined_sms_log_ids?.length && typeof decision?.inbound_message === 'string' && decision.inbound_message) return decision.inbound_message;
  const fromSnapshot = sms?.body;
  return typeof fromSnapshot === 'string' ? fromSnapshot : null;
}

// OPEN TIMES: a draft that offered appointment times persists the exact
// (date, window) pairs; a reviewer-edited body is matched to them pair by
// pair, an unverifiable edit refuses, and surviving pairs are rechecked
// against live availability with the same service identity the draft used.
async function openTimesBlock({ decision, outgoingBody }) {
  const snapshot = parseInputSnapshot(decision.input_snapshot)?.open_times_snapshot || null;
  if (!snapshot?.quotedWindows?.length) return null;
  const { openTimesStillOffered, planOpenTimesRecheck } = require('./sms-shadow-drafter');
  const plan = planOpenTimesRecheck({ snapshot, outgoingBody, originalBody: decision.suggested_message });
  if (plan.action === 'refuse') return `open-times unverifiable after edit (${plan.reason})`;
  if (plan.action !== 'recheck') return null;
  const recheck = await openTimesStillOffered({
    city: snapshot.lookup?.city || null,
    customerId: snapshot.lookup?.customerId || null,
    estimateId: snapshot.lookup?.estimateId || null,
    ...(snapshot.lookup?.serviceType ? { serviceType: snapshot.lookup.serviceType } : {}),
    ...(snapshot.lookup?.scheduledServiceId ? { scheduledServiceId: snapshot.lookup.scheduledServiceId } : {}),
    // Which picker minted the offer, and what it needs to be asked again
    // (GATE_SMS_OFFERS_SCHEDULER): absent on a legacy snapshot.
    ...(snapshot.lookup?.source ? { source: snapshot.lookup.source } : {}),
    ...(snapshot.lookup?.serviceKey ? { serviceKey: snapshot.lookup.serviceKey } : {}),
    quotedWindows: plan.quotedWindows,
  });
  return recheck.ok ? null : `open-times stale (${recheck.reason})`;
}

// FOLLOW-UP PROMISE: an escalated real-answers draft's timing phrase must
// still match the current ET window, and an edit may not turn it into
// timing copy the phrase list does not know.
async function followupBlock({ decision, outgoingBody }) {
  const { followupPromiseBlockReason, slaDraftedAt, replyPromisesFollowup, loadFollowupClosedDates } = require('./sms-followup-sla');
  // The phrase a draft quotes can name the next open day when Waves is closed: read the closed days only for a body that carries one.
  const closedDates = replyPromisesFollowup(outgoingBody) ? await loadFollowupClosedDates(new Date()) : null;
  const reason = followupPromiseBlockReason({
    closedDates,
    inputSnapshot: decision.input_snapshot,
    promptVersion: decision.prompt_version,
    originalBody: decision.suggested_message,
    body: outgoingBody,
    // Codex #5194 P2: the drafter's own facts-generated instant when the
    // decision carries one, else the row's created_at (slaDraftedAt).
    draftedAt: slaDraftedAt(decision),
  });
  return reason ? `follow-up promise unsendable (${reason})` : null;
}

// AMOUNTS + PAYMENT STATUS: a real-answers card may carry exact billing figures and payment-status sentences and can wait
// through a payment; re-read billing now, same check the scheduler runs at fire time. Older-prompt decisions are untouched for
// both halves.
//
// PAYMENT STATUS (owner ruling 2026-10-01): the FINAL body of every real-answers decision may state a payment / invoice / refund /
// balance status only by copying, verbatim, a sentence its payment_status_snapshot recorded - and each copied sentence must still
// be one the records render now. An edited sentence, a status typed in, or a status on a decision that copied none is held.
//
// Independent-review P1 (round 6, PR #5331): the Zelle recipient-plus-
// invoice-eligibility half must NOT stay gated behind `realAnswers &&
// customer_id` the way the amount half is — ZELLE_RECIPIENT is a live env
// var and the invoice it was drafted against can settle or start a saved-
// card charge at any time, whatever prompt version drafted the body. The
// scheduler's own fire-time path (scheduler.js) already reruns
// outgoingAmountsStale — which runs this same Zelle check first, ahead of
// its own amount rules — for EVERY agent-decision-linked scheduled reply,
// human-edited or not, regardless of prompt version; this immediate-send
// seam now matches it. A body with an affirmative Zelle offer but no
// customer_id on the decision can never be checked against a real invoice —
// fail CLOSED (refuse) rather than let an unverifiable Zelle offer out.
function stripUneditedPolicyCopies(body, inboundMessage, staffEdited) {
  return staffEdited
    ? body
    : require('./payment-status-contract').withoutCompanyPolicyCopies(body, inboundMessage);
}

function hasZelleOrCardFeeClaim(outgoingBody, decision) {
  return /\bzelle\b/i.test(String(outgoingBody || ''))
    || require('./payment-status-contract').claimsCardFee(outgoingBody, resolveInboundMessage(decision));
}

async function amountsBlock({ decision, outgoingBody }) {
  const realAnswers = isRealAnswersDecision(decision);
  const { outgoingAmountsStale, bodyNeedsPaymentRecheck } = require('./sms-amount-recheck');
  // Codex round-23 P2: a Zelle OFFER or DENIAL is rechecked for every decision (an edited pre-v12 body too); v12 decisions always
  // run the whole recheck. Card #3: unverified card-fee claims on non-v12 (rich-lead) drafts are rechecked too.
  if (!realAnswers && !hasZelleOrCardFeeClaim(outgoingBody, decision)) return null;
  // A staff edit's free-text status is theirs: it neither needs the contract's reads nor can the contract fail it. Zelle and amount rules stay.
  const staffEdited = realAnswers && bodyIsStaffEdited(decision.suggested_message, outgoingBody);
  if (!decision.customer_id) {
    // With no customer to re-read billing for, ANY body the recheck would judge (an amount, a Zelle claim, a payment-status
    // assertion, price grammar) cannot be verified - fail closed. Benign copy ("Your invoice is attached") needs no billing.
    // General live payment policy (Card #3: card fees / saved-card Zelle policy) needs no customer record: verify verbatim
    // against today's livePaymentPolicyLines() before falling back to amount_recheck_no_customer.
    const inbound = resolveInboundMessage(decision);
    const afterPolicy = stripUneditedPolicyCopies(outgoingBody, inbound, staffEdited);
    return bodyNeedsPaymentRecheck(afterPolicy, { inboundMessage: inbound, promptVersion: decision.prompt_version, statusVocabulary: !staffEdited })
      ? 'amount no longer authorized (amount_recheck_no_customer)'
      : null;
  }
  // Pre-push audit P1 (finding 2): the invoice the drafter's Zelle fact was
  // built for, so a body carrying a Zelle contact is rechecked against that
  // SAME invoice's CURRENT eligibility, not just its recipient.
  const snapshot = parseInputSnapshot(decision.input_snapshot);
  const amounts = await outgoingAmountsStale({
    customerId: decision.customer_id,
    body: outgoingBody,
    promptVersion: decision.prompt_version,
    zelleInvoiceId: snapshot?.zelle_invoice_id || null,
    inboundMessage: resolveInboundMessage(decision),
    paymentStatusSnapshot: snapshot?.payment_status_snapshot || null,
    // the inbound text this decision answers: a copied PHOTO CHECK sentence is rechecked against that text's own photo reading
    inboundSmsLogId: decision.sms_log_id || null,
    humanEditedBody: staffEdited,
    // A pre-v12 decision reaches here ONLY for its Zelle claim (above): its amount rules stay untouched.
    trustOwedAmounts: !realAnswers,
  });
  // the invoice a Zelle offer was checked against: the provider-boundary check inspects its live PaymentIntent (Codex round-50 P1)
  if (!amounts.stale) {
    // the live Zelle facts the verdict stood on: the provider-boundary check re-reads them (owner ruling 2026-10-01)
    decision.zelle_boundary = amounts.zelle || null;
  }
  return amounts.stale ? `amount no longer authorized (${amounts.reason})` : null;
}

// LABEL FACTS: the reply guard runs on the FINAL body of every real-answers
// decision, whatever the reviewer did to it (an edited label sentence, a time
// typed in, and a body on a decision that copied no sentence all read the same
// way: label timing is allowed only as a verbatim sentence from the decision's
// own snapshot). A draft that copied a sentence also persists which visit it
// came from; that timing must still be the customer's current latest performed
// visit (a newer visit, a visit today or a changed label refuses). Older-prompt
// decisions without a snapshot are untouched.
async function labelFactsBlockReason({ decision, outgoingBody, dbh }) {
  const input = parseInputSnapshot(decision.input_snapshot);
  const snapshot = input?.label_facts_snapshot || null;
  if (!snapshot && !isRealAnswersDecision(decision)) return null;
  // The customer's own text (stored on the decision) says which label kind was asked, so a bare "yes" /
  // "it's okay" is held even when the draft copied no sentence; without it only answer-shaped bodies are held.
  return require('./sms-label-facts').labelFactsSendBlockReason({ snapshot, body: outgoingBody, inbound: input?.sms?.body, ...(dbh ? { conn: dbh } : {}) });
}
async function labelFactsBlock({ decision, outgoingBody }) {
  const reason = await labelFactsBlockReason({ decision, outgoingBody });
  return reason ? `label timing no longer current (${reason})` : null;
}

// RETIRED COMPANY FACTS (owner 2026-10-22, Codex #6447 r1-r6): a real-answers draft written before the answer-book facts
// (prompt 25_n / 26_n; 15-24 were earlier wordings inside PR #6447, never in production) saw the old inside-spray policy (every visit unless declined) and the old payment policy (technicians take
// cards, never cash). No word list can tell a restated old policy from a correct answer, so an UNEDITED draft from those prompts
// is refused at send whatever it says; a person rewrites it, and a staff-edited body (it differs from the stored draft) goes out.
// (Prod 2026-10-22: 107 such drafts pending review, 1 ever accepted.)
// SERVICE AREA HOLD (owner ruling 2026-11-23, ended when the second technician was hired): prompts 29 to 36 carried COMPANY FACTS
// line 22 saying Waves was "not taking new customers" in the held places (six places in 29 to 32, seven in 33 to 36). The line
// now says again what prompts 25 to 28 said (Charlotte County is served except Punta Gorda), so an UNEDITED draft from 29 to 36
// is refused too: it could turn away a customer who is now served; a person rewrites it. Prompts 25 to 28 and 37_n on
// (sms-shadow-drafter.js) were not affected by that.
// HOLIDAYS LINE (owner 2026-11-24): every prompt below 41_n carried COMPANY FACTS line 6, "We work Sundays and holidays, same as any
// other day". Waves is now closed on six holidays, so an unedited draft from any of them could promise a visit on one of those days
// (prompts 25 to 28 and 37 to 40 included); a person rewrites it. 41_n on (sms-shadow-drafter.js) carry the closed-days line.
// COMPANY BRAIN AUDIT (owner 2026-12-15, "fix both"): line 22 now directs new far-south leads (Rotonda West 33947, Placida 33946,
// Cape Haze, Gulf Cove, far North Port) to an office Friday-route check instead of promising all of Charlotte County except Punta
// Gorda unconditionally. Unedited drafts from prompts below 97 carry the old service-area line and are refused at send.
// HOLIDAYS ACTUAL DATES ONLY (owner 2026-12-15, "actual only"): prompts 41_n to 100n carried COMPANY FACTS line 6 saying
// weekend holidays also close the observed Friday/Monday. Waves now closes on the actual holiday date only, so an unedited
// draft from any prompt below 101n is refused; a person rewrites it. 101n on (sms-shadow-drafter.js) carry today's lines.
// SOUTH HILLSBOROUGH OUT OF TERRITORY (owner 2026-12-17): prompts below 109n carried COMPANY FACTS line 22 listing
// Ruskin, Apollo Beach, Sun City Center, Wimauma, Gibsonton and Riverview as served. Furthest north is now Palmetto,
// Parrish and Duette, so an unedited draft from any prompt below 109n is refused; a person rewrites it.
// TAEXX / IN-WALL TUBE CLEANUP (owner 2026-12-18 "ok clean up"): prompts below 113n carried retired COMPANY FACTS line 28
// promising to "fix the moisture problems" and phrasing "without spraying inside your walls", so an unedited draft from any
// prompt below 113n is refused; a person rewrites it.
// HOME GERMAN ROACH CLEANOUT IS TWO VISITS (owner 2026-12-26): prompts below 125o carried retired COMPANY FACTS line 11 saying a
// cleanout "can take more visits", so an unedited draft from any prompt below 125o is refused. 125o on carry today's lines.
const COMPANY_FACTS_CURRENT_PROMPT_NUMBER = 125;
function draftedBeforeAnswerBook(decision) {
  const m = /^house_voice_v12_real_answers(\d*)/.exec(String(decision?.prompt_version || ''));
  if (!m) return false;
  return !m[1] || Number(m[1]) < COMPANY_FACTS_CURRENT_PROMPT_NUMBER;
}
const RETIRED_COMPANY_FACT_REASON = 'company fact retired (an unedited draft written under earlier company facts)';
const RETIRED_COMPANY_FACT_REASON_PREFIX = 'company fact retired';
const blockReasonIsRetiredCompanyFact = (reason) => typeof reason === 'string' && reason.startsWith(RETIRED_COMPANY_FACT_REASON_PREFIX);
function retiredCompanyFactBlock({ decision, outgoingBody }) {
  if (!draftedBeforeAnswerBook(decision) || bodyIsStaffEdited(decision.suggested_message, outgoingBody)) return null;
  return RETIRED_COMPANY_FACT_REASON;
}

// The scheduled-send version of the same check: the scheduler reads the decision row itself, and a row it cannot read (missing,
// or not yet visible) must never mean "no snapshot, so send" - the reply guard cannot run without the decision, so it refuses.
// It also carries the retired-company-fact check (it needs the decision's prompt_version, which the scheduler selects).
async function scheduledLabelFactsBlock({ decision, outgoingBody }) {
  if (!decision) return 'label timing could not be checked (the agent decision was not found)';
  return retiredCompanyFactBlock({ decision, outgoingBody }) || labelFactsBlock({ decision, outgoingBody });
}

// LIVE ETA (independent review + Codex round-1 finding, PR #5334): a
// minutes-away/ETA claim is a draft-time GPS snapshot that can sit in the
// composer for hours — revalidate it against the SAME two conditions the
// scheduler's queued-send path and the auto-send executor check (see
// sms-eta-freshness.js): the visit is still customer-facing en_route AND
// the draft's facts are still fresh. Fails closed on any missing evidence.
// ONE consult point for "the recheck could not READ the state" (Codex round-42 P2): the set
// lives in sms-eta-freshness (both its own 'eta_claim_recheck_failed' and this module's
// 'eta_recheck_failed'). Lazy require: that module and this one reference each other's
// callers, and tests replace it wholesale.
function isEtaInfrastructureFailure(reason) {
  return require('./sms-eta-freshness').isEtaInfrastructureFailure(reason);
}
// Does an agentDecisionSendBlockReason string ('live ETA unsendable (<reason>)') carry an
// infrastructure failure rather than a verdict about the message?
// The open-loop recheck's unreadable read (PR #5499) is infrastructure too: the
// composer keeps the card for a retry instead of superseding it.
function blockReasonIsEtaInfrastructure(blockReason) {
  const m = /^live ETA unsendable \(([a-z_]+)\)$/.exec(String(blockReason || ''));
  return Boolean(m) && isEtaInfrastructureFailure(m[1]);
}
// LABEL FACTS (Codex #5416 r31 P2): a label recheck that could not READ the latest visit says nothing about the message
// either - the attempt is refused, but the decision is not retired as stale.
const LABEL_RECHECK_INFRASTRUCTURE_REASONS = new Set(['label_facts_recheck_failed']);
const isLabelRecheckInfrastructureFailure = (reason) => LABEL_RECHECK_INFRASTRUCTURE_REASONS.has(reason);
function blockReasonIsLabelInfrastructure(blockReason) {
  const m = /^label timing no longer current \(([a-z_]+)\)$/.exec(String(blockReason || ''));
  return Boolean(m) && isLabelRecheckInfrastructureFailure(m[1]);
}
// Codex round-64 P2: a BILLING recheck that could not read the billing / Stripe state says nothing about the message either.
const BILLING_RECHECK_INFRASTRUCTURE_REASONS = new Set(['amount_recheck_failed', 'payment_status_recheck_failed', 'zelle_recheck_failed', 'report_delivery_recheck_failed', 'photo_check_recheck_failed']);
function blockReasonIsBillingInfrastructure(blockReason) {
  const m = /^amount no longer authorized \(([a-z_]+)\)$/.exec(String(blockReason || ''));
  return Boolean(m) && BILLING_RECHECK_INFRASTRUCTURE_REASONS.has(m[1]);
}
// OPEN LOOPS (PR #5499): an open-loop recheck that could not read its rows is infrastructure too.
const blockReasonIsOpenLoopsInfrastructure = (blockReason) => String(blockReason || '') === 'open-loop facts stale (open_loops_recheck_failed)';
// FOLLOW-UP PROMISE: the closed days could not be read just now (sms-followup-sla CLOSED_DAYS_UNREADABLE_REASON): about the read, not
// the message, so the attempt is refused but the decision is not retired.
const blockReasonIsFollowupInfrastructure = (blockReason) => String(blockReason || '') === 'follow-up promise unsendable (closed_days_unreadable)';
/** Any send-time recheck that could not read its state (live ETA, label facts, open loops, billing or the closed days): refuse, keep the decision retryable. */
const blockReasonIsRecheckInfrastructure = (blockReason) => blockReasonIsEtaInfrastructure(blockReason) || blockReasonIsLabelInfrastructure(blockReason)
  || blockReasonIsOpenLoopsInfrastructure(blockReason) || blockReasonIsBillingInfrastructure(blockReason) || blockReasonIsFollowupInfrastructure(blockReason);

async function etaBlockReason({ decision, outgoingBody, dbh }) {
  const snapshot = parseInputSnapshot(decision.input_snapshot);
  const { etaClaimBlockReason } = require('./sms-eta-freshness');
  return etaClaimBlockReason({
    liveEtaSnapshot: snapshot?.live_eta_snapshot || null,
    factsGeneratedAt: snapshot?.facts_generated_at || null,
    // The draft's technician first name(s), persisted independently of live entries
    // (round-42 P2); absent on older decisions, which keep the entries-only behavior.
    techNames: Array.isArray(snapshot?.tech_names) ? snapshot.tech_names : [],
    // The persisted prompt version decides whether status wording needs a LIVE STATUS fact, so a
    // v12 decision stays strict across a gate rollback (round-45 P2).
    promptVersion: decision.prompt_version ?? null,
    outgoingBody,
    // The provider-boundary predicates pass the handoff's own connection (Codex #5334 P1); undefined = the root pool.
    dbh,
  });
}

async function etaBlock({ decision, outgoingBody }) {
  const reason = await etaBlockReason({ decision, outgoingBody });
  return reason ? `live ETA unsendable (${reason})` : null;
}

// The scheduler's queued-send path (Codex round-10 P2, PR #5334): the same
// check the immediate send runs, reading the claimed decision row itself so
// scheduler.js carries one flat call instead of a nested parse block. Fails
// CLOSED on any read/parse/recheck error — 'eta_recheck_failed'.
async function scheduledEtaBlockReason({ decisionId, outgoingBody, skip = false, dbh }) {
  if (skip) return null; // an earlier revalidation already blocked this send
  try {
    const conn = dbh || require('../models/db');
    const decision = await conn('agent_decisions').where({ id: decisionId }).first('input_snapshot', 'prompt_version');
    return await etaBlockReason({ decision: decision || {}, outgoingBody, dbh });
  } catch (err) {
    require('./logger').warn(`[agent-decision-send-checks] LIVE ETA revalidation failed for decision ${decisionId}: ${err.message}; blocking send`);
    return 'eta_recheck_failed';
  }
}

// The same ETA revalidation as a PROVIDER-BOUNDARY predicate (Codex round-40 P2):
// twilio.js runs a registered `providerPreSendCheck` after every other await (the
// executor's recipient lookup, the pipeline's policy work) immediately before its
// request, so a visit that changes state during those awaits still stops the send.
// The scheduler keeps its earlier scheduledEtaBlockReason (fail-fast, and it retires
// the decision with a customer-safe note); this closes the remaining window.
// Refusal is terminal (the visit is provably stale) except an unreadable recheck,
// which rides the bounded retry rail — never sent unverified.
//
// CONNECTION (Codex #5334 P1): twilio.js passes the handoff's own connection as `dbi` (the held
// transaction when a `withSmsHandoff` is in play). Every read here goes through it — a read through
// the root pool while the handoff holds a pool connection can wait on a connection that never frees
// (two concurrent sends with DB_POOL_MAX=2) and sees a different snapshot than the handoff.
function etaProviderPreSendCheck({ decisionId, getBody }) {
  const check = async ({ dbi } = {}) => {
    const outgoingBody = typeof getBody === 'function' ? getBody() : getBody;
    const reason = await scheduledEtaBlockReason({ decisionId, outgoingBody, dbh: dbi });
    if (reason == null) return { ok: true };
    const retryable = isEtaInfrastructureFailure(reason);
    return {
      ok: false,
      code: retryable ? 'LIVE_ETA_CHECK_FAILED_AT_BOUNDARY' : 'LIVE_ETA_STALE_AT_BOUNDARY',
      reason: `live ETA unsendable (${reason})`,
      ...(retryable ? { retryable: true } : {}),
    };
  };
  return markRepeatable(check);
}

// BILLING FACTS at the TRUE provider boundary (Codex round-48 P1): the immediate Agent Review send rechecks amounts, payment status
// and Zelle in verifyAgentDraftDecision, then the route still awaits link / claim / consent / policy steps - a customer paying in that
// gap could make an approved "Your account balance is $100.00" false before it reaches Twilio. Codex round-49 P1: repeating the full
// recheck there needs a second pool connection while the handoff holds one, so the route takes the customer's billing FINGERPRINT
// before the full recheck (billingFingerprintForSend) and the boundary re-reads it in one query on the handoff connection: any change
// refuses as retryable (the retry reruns the full recheck). Registered only for a body the recheck judges.
// A staff edit's own status wording is not judged by the contract (owner ruling 2026-10-01) - nor by the boundary (local review P2).
const billingBoundaryJudged = (decision, body) => {
  const realAnswers = typeof decision?.prompt_version === 'string' && decision.prompt_version.startsWith('house_voice_v12');
  const staffEdited = realAnswers && bodyIsStaffEdited(decision?.suggested_message, body);
  const inboundMessage = resolveInboundMessage(decision);
  // Verified verbatim live general payment policy (Card #3) needs no customer billing fingerprint;
  // stripping it here matches amountsBlock so lead-only (customer_id: null) policy replies can send.
  const effectiveBody = stripUneditedPolicyCopies(body, inboundMessage, staffEdited);
  return require('./sms-amount-recheck').bodyNeedsBillingBoundaryCheck(effectiveBody, {
    inboundMessage, promptVersion: decision?.prompt_version, statusVocabulary: !staffEdited,
  });
};
async function billingFingerprintForSend({ decision, outgoingBody }) {
  if (!decision?.customer_id || !billingBoundaryJudged(decision, String(outgoingBody || ''))) return undefined;
  return require('./billing-fingerprint').billingFingerprint(decision.customer_id);
}
function amountsProviderPreSendCheck({ decision, getBody }) {
  if (!decision?.id) return undefined;
  const body = String((typeof getBody === 'function' ? getBody() : getBody) || '');
  if (!billingBoundaryJudged(decision, body)) return undefined;
  return require('./billing-fingerprint').billingUnchangedProviderPreSendCheck({
    customerId: decision.customer_id, fingerprint: decision.billing_fingerprint ?? null,
    zelle: decision.zelle_boundary ?? null,
  });
}

// Snapshot-carrying variant for a caller that already holds the decision's live-ETA
// snapshot in memory (the auto-send executor's claim): same check, same verdicts, no
// extra row read.
function etaSnapshotProviderPreSendCheck({ liveEtaSnapshot, factsGeneratedAt, techNames = [], promptVersion = null, getBody }) {
  const check = async ({ dbi } = {}) => {
    const { etaClaimBlockReason } = require('./sms-eta-freshness');
    const outgoingBody = typeof getBody === 'function' ? getBody() : getBody;
    let reason;
    try {
      reason = await etaClaimBlockReason({ liveEtaSnapshot, factsGeneratedAt, techNames, promptVersion, outgoingBody, dbh: dbi });
    } catch (err) {
      require('./logger').warn(`[agent-decision-send-checks] LIVE ETA boundary recheck failed: ${err.message}; blocking send`);
      reason = 'eta_recheck_failed';
    }
    if (reason == null) return { ok: true };
    const retryable = isEtaInfrastructureFailure(reason);
    return {
      ok: false,
      code: retryable ? 'LIVE_ETA_CHECK_FAILED_AT_BOUNDARY' : 'LIVE_ETA_STALE_AT_BOUNDARY',
      reason: `live ETA unsendable (${reason})`,
      ...(retryable ? { retryable: true } : {}),
    };
  };
  return markRepeatable(check);
}

// LABEL FACTS at the TRUE provider boundary (Codex #5416 P1, after #5334's boundary predicates landed): the
// send-time label recheck runs before the handoff, policy and recipient awaits, so a newer visit completed
// during them could still let the previous visit's timing reach the provider. The same recheck re-reads the
// customer's latest performed visit through the handoff's connection (`dbi`) immediately before the request.
// A recheck that could not READ the visit rides the bounded retry rail; every other refusal is terminal.
function labelFactsBoundaryVerdict(reason) {
  if (reason == null) return { ok: true };
  const retryable = isLabelRecheckInfrastructureFailure(reason);
  return {
    ok: false,
    code: retryable ? 'LABEL_FACTS_CHECK_FAILED_AT_BOUNDARY' : 'LABEL_FACTS_STALE_AT_BOUNDARY',
    reason: `label timing no longer current (${reason})`,
    ...(retryable ? { retryable: true } : {}),
  };
}
function labelFactsProviderPreSendCheck({ decisionId, getBody }) {
  const check = async ({ dbi } = {}) => {
    const outgoingBody = typeof getBody === 'function' ? getBody() : getBody;
    let reason;
    try {
      const conn = dbi || require('../models/db');
      const decision = await conn('agent_decisions').where({ id: decisionId }).first('input_snapshot', 'prompt_version', 'suggested_message');
      // a decision row that cannot be read never means "no snapshot, so send"
      // (the retired-company-fact check rides here too, so a scheduler read that failed earlier cannot skip it - pre-push P1)
      reason = decision
        ? (retiredCompanyFactBlock({ decision, outgoingBody }) || await labelFactsBlockReason({ decision, outgoingBody, dbh: dbi }))
        : 'label_facts_decision_not_found';
    } catch (err) {
      require('./logger').warn(`[agent-decision-send-checks] LABEL FACTS boundary recheck failed for decision ${decisionId}: ${err.message}; blocking send`);
      reason = 'label_facts_recheck_failed';
    }
    return labelFactsBoundaryVerdict(reason);
  };
  return markRepeatable(check);
}
// Snapshot-carrying variant for the auto-send executor's claim (no row read): the same rule the executor's
// own recheck applies - every real-answers draft runs the reply guard, an older-prompt draft only with a snapshot.
function labelFactsSnapshotProviderPreSendCheck({ labelFactsSnapshot = null, inboundMessage = null, promptVersion = null, getBody }) {
  if (!labelFactsSnapshot && !(typeof promptVersion === 'string' && promptVersion.startsWith('house_voice_v12'))) return undefined;
  const check = async ({ dbi } = {}) => {
    const outgoingBody = typeof getBody === 'function' ? getBody() : getBody;
    let reason;
    try {
      // an auto-send body is the AI draft itself, so a pre-answer-book prompt is refused outright
      reason = draftedBeforeAnswerBook({ prompt_version: promptVersion }) ? RETIRED_COMPANY_FACT_REASON
        : await require('./sms-label-facts').labelFactsSendBlockReason({ snapshot: labelFactsSnapshot, body: outgoingBody, inbound: inboundMessage, ...(dbi ? { conn: dbi } : {}) });
    } catch (err) {
      require('./logger').warn(`[agent-decision-send-checks] LABEL FACTS boundary recheck failed: ${err.message}; blocking send`);
      reason = 'label_facts_recheck_failed';
    }
    return labelFactsBoundaryVerdict(reason);
  };
  return markRepeatable(check);
}

// A predicate that is a pure, idempotent state read declares itself safe to run AGAIN after
// the sender's durable attempt marker (twilio.js re-runs `afterMarker` right before the SDK
// request and undoes the marker on refusal, Codex round-43 P2). Non-flagged predicates keep
// their documented once-only contract.
function markRepeatable(check) {
  check.afterMarker = check;
  return check;
}

// Open-loop commitments at the provider boundary, for a caller holding the ids in
// memory (the auto-send executor's claim). Closed → refused; an unreadable recheck
// → refused retryably (nothing is known to be stale). No ids → undefined (no check).
function openLoopsProviderPreSendCheck({ commitmentIds, customerId = null, status = null, factsGeneratedAt = null }) {
  const ids = Array.isArray(commitmentIds) ? commitmentIds.filter((id) => typeof id === 'string' && id) : [];
  if (!ids.length && !status) return undefined;
  const generatedIso = factsGeneratedAt instanceof Date && Number.isFinite(factsGeneratedAt.getTime()) ? factsGeneratedAt.toISOString() : factsGeneratedAt;
  const check = async ({ dbi } = {}) => {
    const snapshot = {
      visit_loop_commitment_ids: ids,
      ...(status ? { visit_loop_status: status } : {}),
      ...(generatedIso ? { facts_generated_at: generatedIso } : {}),
    };
    const reason = await openLoopsBlockReason({ decision: { input_snapshot: snapshot }, customerId, dbh: dbi });
    if (reason == null) return { ok: true };
    const retryable = reason === 'open_loops_recheck_failed';
    return {
      ok: false,
      code: retryable ? 'OPEN_LOOPS_CHECK_FAILED_AT_BOUNDARY' : 'OPEN_LOOPS_STALE_AT_BOUNDARY',
      reason: `open-loop facts stale (${reason})`,
      ...(retryable ? { retryable: true } : {}),
    };
  };
  return markRepeatable(check);
}

// The gratitude lane's fixed thank-you (PR #5499 audit): it sends after a quiet
// period, so a window can pass, a delay appear, or a promise be recorded
// while it waits. At the provider boundary the customer's facts are rebuilt (strict,
// commitments included); anything that must be answered refuses the courtesy
// reply. An unreadable rebuild refuses retryably. Gate-off: no check.
function gratitudeOpenLoopsProviderPreSendCheck({ customerId }) {
  if (!require('../config/feature-gates').gateEnvValue('GATE_SMS_REAL_ANSWERS') || !customerId) return undefined;
  const check = async ({ dbi } = {}) => {
    let fresh;
    try {
      fresh = await require('./visit-loops-facts').loadVisitLoops({ customerId, conn: dbi || require('../models/db'), strict: true, withCommitments: true });
    } catch (err) {
      require('./logger').warn(`[agent-decision-send-checks] gratitude open-loop recheck failed: ${err.message}; blocking send`);
      return { ok: false, code: 'OPEN_LOOPS_CHECK_FAILED_AT_BOUNDARY', reason: 'open-loop facts stale (open_loops_recheck_failed)', retryable: true };
    }
    return require('./sms-shadow-drafter').visitLoopsNeedAnswer({ visitLoops: fresh })
      ? { ok: false, code: 'OPEN_LOOPS_NEED_ANSWER_AT_BOUNDARY', reason: 'open-loop facts need an answer (gratitude refused)' }
      : { ok: true };
  };
  return markRepeatable(check);
}

// FOLLOW-UP PROMISE at the true provider boundary: the phrase the body carries is revalidated against the clock and the closed days
// as they are NOW. An unreadable closure read refuses RETRYABLY (the bounded retry rail), never as a stale phrase; a read decision
// row that cannot be loaded does the same. A phrase that is no longer true refuses for good.
function followupProviderPreSendCheck({ decisionId, getBody }) {
  const check = async ({ dbi } = {}) => {
    const sla = require('./sms-followup-sla');
    const body = typeof getBody === 'function' ? getBody() : null;
    if (!sla.replyPromisesFollowup(body)) return { ok: true };
    let reason;
    try {
      const conn = dbi || require('../models/db');
      const row = await conn('agent_decisions').where({ id: decisionId }).first('input_snapshot', 'prompt_version', 'suggested_message', 'created_at');
      if (!row) return { ok: true }; // the earlier send-time check already failed closed on an absent row
      reason = sla.followupPromiseBlockReason({
        inputSnapshot: row.input_snapshot, promptVersion: row.prompt_version, originalBody: row.suggested_message, body,
        draftedAt: sla.slaDraftedAt(row), closedDates: await sla.loadFollowupClosedDates(new Date(), dbi),
      });
    } catch (err) {
      require('./logger').warn(`[agent-decision-send-checks] follow-up boundary recheck failed for decision ${decisionId}: ${err.message}; refusing retryably`);
      reason = sla.CLOSED_DAYS_UNREADABLE_REASON;
    }
    if (reason == null) return { ok: true };
    const retryable = reason === sla.CLOSED_DAYS_UNREADABLE_REASON;
    return {
      ok: false,
      code: retryable ? 'CLOSED_DAYS_UNREADABLE_AT_BOUNDARY' : 'FOLLOWUP_PROMISE_STALE_AT_BOUNDARY',
      reason: `follow-up promise unsendable (${reason})`,
      ...(retryable ? { retryable: true } : {}),
    };
  };
  return markRepeatable(check);
}

// The decision-row form (reviewer composer send, scheduled replay): reads the
// decision through the handoff's connection, then the same verdicts. Like the
// LIVE ETA boundary form, a row that reads back absent carries nothing to recheck
// (the earlier send-time check already failed closed on it); a read error refuses
// retryably.
function openLoopsDecisionProviderPreSendCheck({ decisionId }) {
  const check = async ({ dbi } = {}) => {
    let reason;
    try {
      const conn = dbi || require('../models/db');
      const row = await conn('agent_decisions').where({ id: decisionId }).first('input_snapshot', 'customer_id');
      reason = await openLoopsBlockReason({ decision: row || {}, dbh: conn });
    } catch (err) {
      require('./logger').warn(`[agent-decision-send-checks] open-loop boundary recheck failed for decision ${decisionId}: ${err.message}; blocking send`);
      reason = 'open_loops_recheck_failed';
    }
    if (reason == null) return { ok: true };
    const retryable = reason === 'open_loops_recheck_failed';
    return {
      ok: false,
      code: retryable ? 'OPEN_LOOPS_CHECK_FAILED_AT_BOUNDARY' : 'OPEN_LOOPS_STALE_AT_BOUNDARY',
      reason: `open-loop facts stale (${reason})`,
      ...(retryable ? { retryable: true } : {}),
    };
  };
  return markRepeatable(check);
}

// Run several provider-boundary predicates in order; the first refusal wins.
// undefined entries are skipped; returns undefined when there is nothing to run.
function composeProviderPreSendChecks(...checks) {
  const active = checks.filter((c) => typeof c === 'function');
  if (!active.length) return undefined;
  if (active.length === 1) return active[0];
  const run = (list) => async (ctx) => {
    for (const check of list) {
      const verdict = await check(ctx);
      if (!verdict || verdict.ok !== true) return verdict;
    }
    return { ok: true };
  };
  const composed = run(active);
  // Only the repeatable components re-run after the marker; the others are not re-invoked.
  const repeatable = active.filter((c) => typeof c.afterMarker === 'function').map((c) => c.afterMarker);
  if (repeatable.length) composed.afterMarker = run(repeatable);
  return composed;
}

// RE-SERVICE PROMISE (Codex round-3 P2): a reviewed card can promise a free
// re-service and then sit — in the composer, or in the scheduled-send
// window — long enough for the customer's eligibility to change (their
// plan cancelled, they already used the re-service through another
// channel) before it actually fires. Revalidates against LIVE eligibility
// via reservicePromiseStillEligible (reservice-scheduler.js, the same
// mechanism the composer's /reservice-link route uses), keyed on the
// lane(s) validateReserviceOffer resolved at DRAFT time (input_snapshot's
// reservice_lanes_snapshot) — never re-derived from the (possibly edited)
// outgoing body, and fails closed on no snapshot, no customer, or a lookup
// error.
async function reserviceBlock({ decision, outgoingBody }) {
  const { reservicePromiseStillEligible } = require('./sms-shadow-drafter');
  const snapshot = parseInputSnapshot(decision.input_snapshot);
  const reason = await reservicePromiseStillEligible({
    outgoingBody,
    customerId: decision.customer_id,
    promisedLanes: snapshot?.reservice_lanes_snapshot || null,
    // Codex round-9 (PR #5336): lets a PRE-DEPLOY decision (no snapshot, older
    // prompt version) be grandfathered onto live eligibility instead of being
    // rejected outright; new-version decisions missing a snapshot stay closed.
    decisionMeta: { promptVersion: decision.prompt_version, draftId: snapshot?.draft_id || null, intendedActions: Array.isArray(snapshot?.intended_actions) ? snapshot.intended_actions : null, bookedCallbacks: snapshot?.reservice_booked_snapshot || null,
      // Codex round-21 P2: a pre-deploy estimate-conversion decision has no draft_id; its inbound rides the snapshot (sms.body).
      inboundMessage: (snapshot?.sms && typeof snapshot.sms.body === 'string' ? snapshot.sms.body : null) },
  });
  return reason ? `re-service promise unsendable (${reason})` : null;
}

// OPEN LOOPS (PR #5499): a draft grounded on "WE OWE THEM" / "THEY ARE WAITING ON
// US FOR" lines can sit in review while that promise is fulfilled, dismissed,
// superseded by a call reprocess, or edited by staff. The draft persisted each
// rendered call_commitments row as "id:rev" (rev = visit-loops-facts
// commitmentRevision of what it restated); every one must still be open, live and
// unedited at send time.
// VISIT STATUS (visit_loop_status): a draft that showed a delay or a passed window
// has its facts rebuilt for the customer at send: any change to that
// signature (a reschedule, a completion, a resolved alert) refuses — one check for
// every such line, whatever wording the reply used.
// Fails closed on a read error. Returns null or a reason code.
// A commitment line's relative wording ("later today") means the ET day the facts
// were built: past that day the reply is refused rather than sent with a shifted
// meaning. No stamp = refused.
function commitmentDayChanged(snapshot, now) {
  const at = Date.parse(snapshot?.facts_generated_at || '');
  const { etDateString } = require('../utils/datetime-et');
  return !Number.isFinite(at) || etDateString(new Date(at)) !== etDateString(now);
}
// Each ref must still be in THIS customer's open list from the same canonical
// readers the facts came from: that one question covers closed, dismissed,
// superseded-by-reprocess (staleAiRowSql) and relinked-to-another-customer rows;
// the revision covers a staff edit to a row that stayed open.
async function commitmentsChanged(conn, refs, customerId) {
  if (!customerId) return true;
  const { commitmentRevision, allOpenCallCommitments, allSmsLane } = require('./visit-loops-facts');
  // each rendered SMS/email lane on its own page, as the facts loader reads them, and
  // only the channels whose gate is still on: a row from a lane rolled back since the
  // draft is no longer live, so the reply is refused
  const { smsCommitmentsEnabled } = require('./sms-operational-actions');
  const { gateEnvValue } = require('../config/feature-gates');
  const channels = [smsCommitmentsEnabled() && 'sms', gateEnvValue('GATE_EMAIL_OPERATIONAL_ACTIONS') && 'email'].filter(Boolean);
  const lane = async (name) => (channels.length
    ? ((await allSmsLane(conn, { customerId, channels, lane: name })) || []).filter((r) => channels.includes(r.channel === 'email' ? 'email' : 'sms'))
    : []);
  const [calls, promises, requests] = await Promise.all([
    allOpenCallCommitments(conn, { customerId }),
    lane('promise'),
    lane('request'),
  ]);
  const live = new Map([...(calls || []), ...(promises || []), ...(requests || [])].map((r) => [String(r.id), r]));
  return refs.some(({ id, rev }) => !live.has(id) || (rev && commitmentRevision(live.get(id)) !== rev));
}
// The same question for VISIT STATUS: rebuild the facts for the customer (strict —
// a failed read throws — and with commitments) and compare their signature with
// the draft's; an open promise or request the draft did not show (recorded since,
// or unreadable when it was drafted) refuses too, so it goes to review.
// SCHEDULE CHANGES (texting AI gap 3): a draft that carries `schedule` (the signature of the moves, skips and cancels it was written
// beside) is rebuilt with them too, and refuses when one was recorded, changed or cleared since. A draft from before them carries no
// `schedule` and is not asked.
async function visitStatusReason(conn, status, customerId, refs) {
  if (!customerId) return 'visit_status_changed';
  const signature = status.signature || null;
  const withSchedule = typeof status.schedule === 'string';
  const facts = require('./visit-loops-facts');
  // the same UPCOMING SERVICES visits the draft listed, in its order, each with the slot the draft verified
  const upcomingServices = withSchedule
    // an `unverified` entry carries no slot: it rebuilds as a mismatch, so the send refuses
    ? [].concat(status.scheduleVisits || []).filter((e) => e && typeof e.id === 'string' && e.id)
      .map((e) => ({ scheduledServiceId: e.id, date: e.date ?? null, start: e.start ?? null, window: e.window ?? null, dayOnly: e.dayOnly === true }))
    : [];
  // the window text is re-derived the way UPCOMING SERVICES derives it (context-aggregator deriveWindow)
  const deriveWindow = withSchedule ? (row) => require('./context-aggregator').deriveWindow(row) : null;
  const fresh = await facts.loadVisitLoops({ customerId, conn, strict: true, withCommitments: true, withScheduleChanges: withSchedule, upcomingServices, deriveWindow });
  if (facts.visitStatusSignature(fresh) !== signature) return 'visit_status_changed';
  if (withSchedule && facts.scheduleChangesSignature(fresh.scheduleChanges) !== status.schedule) return 'schedule_changed';
  // the displayed commitments, from this same rebuild (a second read could miss one
  // closed between the two): each must still be listed, unedited
  const listed = new Map([...(fresh.weOwe || []), ...(fresh.customerWaiting || [])]
    .filter((c) => c && c.id != null).map((c) => [String(c.id), c]));
  if (refs.some(({ id, rev }) => !listed.has(id) || (rev && listed.get(id).rev && listed.get(id).rev !== rev))) return 'commitment_closed';
  const shown = new Set(refs.map((r) => r.id));
  const unseen = [...(fresh.weOwe || []), ...(fresh.customerWaiting || [])].some((c) => c && c.id != null && !shown.has(String(c.id)));
  return unseen ? 'commitment_appeared' : null;
}
const objectOrNull = (value) => (value && typeof value === 'object' ? value : null);
async function openLoopsBlockReason({ decision, customerId = decision?.customer_id, dbh, now = new Date() }) {
  const snapshot = objectOrNull(parseInputSnapshot(decision?.input_snapshot)) || {};
  const refs = [...new Set([].concat(snapshot.visit_loop_commitment_ids || []))]
    .filter((ref) => typeof ref === 'string' && ref)
    .map((ref) => { const [id, rev = null] = ref.split(':'); return { id, rev }; });
  // a persisted status is checked even when its signature is null: the section was
  // rendered with nothing time-sensitive, and a fact that appeared since refuses
  const status = objectOrNull(snapshot.visit_loop_status);
  if (refs.length && commitmentDayChanged(snapshot, now)) return 'commitment_day_changed';
  if (!refs.length && !status) return null;
  try {
    const conn = dbh || require('../models/db');
    if (refs.length && await commitmentsChanged(conn, refs, customerId)) return 'commitment_closed';
    return status ? await visitStatusReason(conn, status, customerId, refs) : null;
  } catch (err) {
    require('./logger').warn(`[agent-decision-send-checks] open-loop recheck failed: ${err.message}; blocking send`);
    return 'open_loops_recheck_failed';
  }
}
async function openLoopsBlock({ decision }) {
  const reason = await openLoopsBlockReason({ decision });
  return reason ? `open-loop facts stale (${reason})` : null;
}
// The scheduler's queued-send form: reads the decision row itself; fails closed.
async function scheduledOpenLoopsBlockReason({ agentDecisionId, dbh }) {
  try {
    const conn = dbh || require('../models/db');
    const row = await conn('agent_decisions').where({ id: agentDecisionId }).first('input_snapshot', 'customer_id');
    if (!row) throw new Error('agent decision row not found');
    return await openLoopsBlockReason({ decision: row, dbh: conn });
  } catch (err) {
    require('./logger').warn(`[agent-decision-send-checks] open-loop recheck failed for decision ${agentDecisionId}: ${err.message}; blocking send`);
    return 'open_loops_recheck_failed';
  }
}

/**
 * Returns null when the body may go out, else a short reason string the
 * caller logs before superseding the decision.
 */
async function agentDecisionSendBlockReason({ decision, outgoingBody }) {
  return (await openTimesBlock({ decision, outgoingBody }))
    || (await followupBlock({ decision, outgoingBody }))
    || (await labelFactsBlock({ decision, outgoingBody }))
    || (await amountsBlock({ decision, outgoingBody }))
    || (await reserviceBlock({ decision, outgoingBody }))
    || (await openLoopsBlock({ decision }))
    || (await etaBlock({ decision, outgoingBody }))
    // last: a more specific reason above names what is wrong with the body itself
    || retiredCompanyFactBlock({ decision, outgoingBody });
}

/**
 * The scheduled-send form of the re-service recheck (scheduler.js): the same verdict as
 * agentDecisionSendBlockReason's re-service leg, for a queued reply whose decision row still has to be
 * read. FAIL CLOSED (round 19): a scheduled send backed by an agent decision whose row cannot be read
 * (a throw, or no row) BLOCKS whatever the body says. The only sends it lets through are a readable row
 * that does not carry the link action with a non-promise body. Returns a short reason, or null.
 */
async function scheduledReserviceBlockReason({ agentDecisionId, outgoingBody, fallbackCustomerId = null, dbh = require('../models/db') }) {
  const { reserviceCarriesLinkAction } = require('./sms-shadow-drafter');
  const logger = require('./logger');
  let known = false;
  try {
    const row = await dbh('agent_decisions').where({ id: agentDecisionId }).first('input_snapshot', 'customer_id', 'prompt_version');
    // Codex round-16/19 (PR #5336): a missing row is not a pre-deploy decision to grandfather — nothing is
    // known about it, so it takes the same fail-closed path as a failed read.
    if (!row) throw new Error('agent decision row not found');
    const snapshot = parseInputSnapshot(row.input_snapshot);
    known = known || reserviceCarriesLinkAction(snapshot && snapshot.intended_actions);
    return await reserviceBlock({ decision: { ...row, customer_id: row.customer_id || fallbackCustomerId }, outgoingBody });
  } catch (err) {
    // Codex round-19 P1: any agent-decision-backed scheduled send whose decision cannot be read BLOCKS,
    // whatever the body says — a body that evades both the promise detector and the prescreen must not
    // send just because a pre-deploy queued row carries no marker of the action. The only send
    // this recheck lets through is a READABLE row that does not carry the action with a non-promise body.
    logger.warn(`[agent-decision-send-checks] re-service recheck failed for decision ${agentDecisionId}: ${err.message}; blocking send${known ? ' (decision carries the re-service link action)' : ''}`);
    return 'reservice_recheck_failed';
  }
}

module.exports = { followupProviderPreSendCheck, blockReasonIsFollowupInfrastructure, bodyIsStaffEdited, agentDecisionSendBlockReason, scheduledReserviceBlockReason, scheduledOpenLoopsBlockReason, openLoopsBlockReason, openLoopsProviderPreSendCheck, openLoopsDecisionProviderPreSendCheck, gratitudeOpenLoopsProviderPreSendCheck, parseInputSnapshot, labelFactsBlock, scheduledLabelFactsBlock, retiredCompanyFactBlock, blockReasonIsRetiredCompanyFact, scheduledEtaBlockReason, isEtaInfrastructureFailure, blockReasonIsEtaInfrastructure, etaProviderPreSendCheck, etaSnapshotProviderPreSendCheck, labelFactsProviderPreSendCheck, labelFactsSnapshotProviderPreSendCheck, amountsProviderPreSendCheck, billingFingerprintForSend, composeProviderPreSendChecks, markRepeatable, isLabelRecheckInfrastructureFailure, blockReasonIsLabelInfrastructure, blockReasonIsBillingInfrastructure, blockReasonIsRecheckInfrastructure };
