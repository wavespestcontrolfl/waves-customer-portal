'use strict';

/**
 * Post-call instant SMS wrap-up for verified production AI voice calls
 * (GATE_VOICE_POST_CALL_SMS_WRAPUP, ships DARK by default).
 *
 * When a production AI voice call closes cleanly (`ai_handled` AND confirmed
 * non-failed, non-transfer `/relay-complete` for the SAME relay generation) with
 * a real completed outcome (booking request, re-service request, queued estimate,
 * or newly captured lead), sends ONE deterministic Waves wrap-up SMS so the caller
 * immediately has a live two-way text thread for photos or follow-up details.
 *
 * Security & consent invariants:
 *   - Both SMS endpoints (`to` recipient and `fromNumber` sender) are derived
 *     strictly from the Twilio-signed `call_log.from_phone` and `call_log.to_phone`
 *     columns (validated as NANP +1XXXXXXXXXX), NEVER from WebSocket setup frames.
 *   - Two-event generation-bound completion barrier (`stageOrDispatchPostCallWrapup`
 *     in `RelayConversation.end()` + `confirmRelayCompleteForWrapup` in
 *     `/relay-complete`), both bound to `COALESCE((metadata->>'relay_reconnect_ms')::bigint, 0)`.
 *   - Contact restrictions, alternate callback numbers, prior-call vetoes, and
 *     cached line types are checked before staging AND rechecked at dispatch time
 *     right before provider handoff.
 *
 * Never throws and never logs raw error messages that may carry bound phone numbers.
 */

const logger = require('../logger');
const { maskSid } = require('../twilio-failure-alerts');
const { toE164, isLikelyE164 } = require('../../utils/phone');
const { whereNotSandboxCall } = require('./relay-protocol');
const { lintComms } = require('../comms-lint');
const { readCachedLineType, NON_SMS_LINE_TYPES } = require('../messaging/validators/line-type');

const READY_KEY = 'post_call_sms_wrapup_ready';
const CONFIRMED_KEY = 'relay_complete_confirmed_at';
const CLAIM_STAMP_KEY = 'post_call_sms_wrapup_claimed_at';
const OUTCOME_KEY = 'post_call_sms_wrapup_outcome';
const ENTRY_POINT = 'voice_relay_post_call_wrapup';

// Conservative bilingual (English + Spanish) verbal opt-out / non-SMS preference screen.
const VERBAL_OPT_OUT_OR_NON_SMS_RE = new RegExp(
  [
    '\\b(?:stop|quit|don\'?t|do\\s+not|never|no\\s+longer\\s+want|do\\s+not\\s+want|don\'?t\\s+want)\\s+(?:send(?:ing)?\\s+)?(?:me\\s+)?(?:(?:a|any|more)\\s+){0,2}(?:text(?:s|ing|\\s+messages?)?|sms|messages?)\\b',
    '\\b(?:opt(?:\\s+me)?\\s+out|unsubscribe|no\\s+texts?|no\\s+sms|no\\s+text\\s+messages?|don\'?t\\s+contact|do\\s+not\\s+contact|take\\s+me\\s+off|remove\\s+me\\s+from)\\b',
    '\\b(?:prefer(?:s|red)?\\s+email|email\\s+only|call\\s+only|only\\s+email|only\\s+call|just\\s+call\\s+me|just\\s+email\\s+me)\\b',
    '\\b(?:no\\s+me\\s+env[ií]en?\\s+(?:m[aá]s\\s+)?(?:mensajes?|textos?)|no\\s+quiero\\s+(?:m[aá]s\\s+)?(?:mensajes?|textos?)|dejar\\s+de\\s+enviar\\s+(?:mensajes?|textos?)|detener\\s+(?:los\\s+)?(?:mensajes?|textos?)|no\\s+contactar|no\\s+me\\s+contacten?|solo\\s+correo|s[oó]lo\\s+correo|solo\\s+llamada|s[oó]lo\\s+llamada|darme\\s+de\\s+baja)\\b',
  ].join('|'),
  'i',
);

const SPANISH_COMPLAINT_SOURCE = 'queja|cancelar(?:\\s+mi\\s+(?:plan|servicio))?|da[nñ](?:o|ó|aron)|enojad[oa]|molest[oa]|frustrad[oa]';
const BILLING_TIEBREAK_LABELS = new Set(['a refund/credit demand', 'a dispute over what happened or over billing']);
let cachedComplaintHoldRe = null;

function complaintHoldRe() {
  if (cachedComplaintHoldRe) return cachedComplaintHoldRe;
  const { PEST_COMPLAINT_TIEBREAK } = require('../sms-shadow-drafter');
  const sharedSources = (Array.isArray(PEST_COMPLAINT_TIEBREAK) ? PEST_COMPLAINT_TIEBREAK : [])
    .filter((entry) => entry && entry.source && !BILLING_TIEBREAK_LABELS.has(entry.label))
    .map((entry) => entry.source);
  cachedComplaintHoldRe = new RegExp(`\\b(?:${[...sharedSources, SPANISH_COMPLAINT_SOURCE].join('|')})\\b`, 'i');
  return cachedComplaintHoldRe;
}

// Mirror the 4 SMS hold-switch categories from sms-shadow-drafter.js.
// While a category's own gate is off, matching caller speech or call summary holds the wrap-up SMS.
const WRAPUP_HOLD_CATEGORIES = Object.freeze([
  {
    gate: 'GATE_SMS_AGENT_LEGAL',
    code: 'legal',
    match: (text) => /\b(?:lawyer|attorney|sue|suing|lawsuit|legal action|small claims|court|bbb|better business bureau|fdacs complaint|state complaint|report you to|abogado|demanda|demandar)\b/i.test(text),
  },
  {
    gate: 'GATE_SMS_AGENT_BILLING_DISPUTES',
    code: 'billing_dispute',
    match: (text) => /\b(?:dispute|overcharg\w*|double[\s-]?charg\w*|double[\s-]?bill\w*|charg(?:ed|ing)\s+(?:me\s+)?twice|bill(?:ed|ing)\s+(?:me\s+)?twice|wrong\s+(?:amount|charge|price|bill)|incorrect\s+(?:charge|bill|invoice)|unauthorized charge|chargeback|billing error|fraudulent charge|refund|cobraron\s+doble|reembolso)\b/i.test(text),
  },
  {
    gate: 'GATE_SMS_AGENT_CHEMICAL_MEDICAL',
    code: 'chemical_medical',
    match: (text) => /\b(?:allergic reaction|chemical burn|poison(?:ed|ing)?|hospital|emergency room|er visit|doctor|vet(?:erinarian)?\s*visit|sick from|inhaled|swallowed|ingested|exposed\s+to|exposure\s+to|rash from|toxic\w*|nausea|vomiting|dizzy|trouble breathing|(?:ate|eaten|licked|touched|breathed|got into)\s+(?:the\s+|some\s+)?(?:bait|spray|pesticide|chemical|granules|treatment|poison|product|rodenticide)|(?:comi[oó]|trag[oó]|lami[oó]|toc[oó]|inhal[oó]|expuest[oa])\s+(?:el\s+|la\s+|al\s+|a\s+la\s+|los\s+)?(?:cebo|veneno|pesticida|qu[ií]mic\w*|spray|producto|tratamiento)|intoxic\w*|veterinario|reacci[oó]n\s+al[eé]rgica)\b/i.test(text),
  },
  {
    gate: 'GATE_SMS_AGENT_COMPLAINTS',
    code: 'complaint',
    match: (text) => complaintHoldRe().test(text),
  },
]);

// Deterministic Waves house-voice wrap-up messages:
// - "Waves" only (never "Waves Pest Control", never owner name)
// - Plain GSM-7, <= 160 chars (1 SMS segment), zero emojis, zero sign-off boilerplate
// - Factual only: zero invented dates, times, prices, links, or timing promises
const WRAPUP_TEMPLATES = Object.freeze({
  booking_requested: 'Hi from Waves - we have your appointment request from our call. Text us right here if anything changes or you want to add a note.',
  reservice_filed: 'Hi from Waves - we logged your re-service request from our call. Text us right here if you want to send a photo or add where you are seeing activity.',
  estimate_queued: 'Hi from Waves - we have your estimate request from our call. Text us right here if you want to send a photo or add any details about the property.',
  lead_captured: 'Hi from Waves - thanks for calling in. We have your notes from the call, and you can text us right here with a photo or any extra details.',
});

function errTag(err) {
  return String((err && (err.code || err.name)) || 'error').replace(/[^\w.-]/g, '').slice(0, 32) || 'error';
}

function normalizeGeneration(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
}

function isGateOn() {
  try {
    const gates = require('../../config/feature-gates');
    return typeof gates.voicePostCallSmsWrapupLive === 'function' && gates.voicePostCallSmsWrapupLive() === true;
  } catch {
    return false;
  }
}

function isHoldGateOpen(gateName) {
  try {
    const gates = require('../../config/feature-gates');
    if (typeof gates.gateEnvValue === 'function') return gates.gateEnvValue(gateName) === true;
  } catch {
    // fall back to direct env read
  }
  return process.env[gateName] === 'true';
}

function resolveWrapupOutcome(facts = {}) {
  if (facts.bookingRequested === true) return 'booking_requested';
  if (facts.reserviceFiled === true) return 'reservice_filed';
  if (facts.estimateQueued === true) return 'estimate_queued';
  if (facts.leadCaptured === true && facts.leadId) return 'lead_captured';
  return null;
}

/**
 * Strictly validate a North American (+1XXXXXXXXXX) phone number so an
 * international caller (e.g. 10-digit +65 Singapore) can NEVER be rewritten
 * to +1 by sendCustomerMessage and misrouted to an unrelated US recipient.
 */
function normalizeNorthAmericanPhone(rawPhone) {
  const raw = String(rawPhone || '').trim();
  if (!raw) return null;
  if (raw.startsWith('+') && !/^\+1[\s().-]*\d{3}[\s().-]*\d{3}[\s().-]*\d{4}$/.test(raw)) return null;
  const e164 = toE164(raw);
  return isLikelyE164(e164) && /^\+1\d{10}$/.test(e164) ? e164 : null;
}

function postCallWrapupEligible(facts = {}) {
  if (!facts.callSid || facts.sandbox === true || facts.practiceLine === true) return false;
  if (facts.transferRequested === true || facts.callerVerified !== true) return false;
  if (facts.accountLookupCompleted !== true || facts.predecessorsComplete === false) return false;
  if (facts.isSecondaryContact === true || facts.contactRestricted === true) return false;
  if (facts.bookingUnverifiedRequester === true || facts.turnCapEnded === true) return false;
  if (facts.pendingWrites === true) return false;
  if (!(Number(facts.callerTurnCount) >= 1)) return false;
  return Boolean(resolveWrapupOutcome(facts));
}

function extractTurnText(turn) {
  if (typeof turn === 'string') return turn.trim();
  if (turn && typeof turn === 'object' && typeof turn.text === 'string') return turn.text.trim();
  return '';
}

function detectBlockedWrapupTopic(facts = {}) {
  const parts = [];
  if (Array.isArray(facts.callerTurns)) {
    for (const turn of facts.callerTurns) {
      const text = extractTurnText(turn);
      if (text) parts.push(text);
    }
  }
  if (typeof facts.callSummary === 'string' && facts.callSummary.trim()) {
    parts.push(facts.callSummary.trim());
  }
  const combined = parts.join('\n').replace(/[\u2018\u2019]/g, "'");
  if (!combined) return null;
  if (VERBAL_OPT_OUT_OR_NON_SMS_RE.test(combined)) return 'verbal_opt_out';
  for (const cat of WRAPUP_HOLD_CATEGORIES) {
    if (!isHoldGateOpen(cat.gate) && cat.match(combined)) return `held_${cat.code}`;
  }
  return null;
}

function buildWrapupBody(outcome) {
  const body = WRAPUP_TEMPLATES[outcome] || null;
  if (!body) return null;
  const lint = lintComms(body, { channel: 'sms', audience: 'customer' });
  if (!lint || !lint.pass) return null;
  return body;
}

function hasRestrictionInExtractedData(raw) {
  if (!raw) return false;
  const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!data || typeof data !== 'object') return false;
  if (data.do_not_contact_request === true) return true;
  const pref = String(data.preferred_contact_method || '').trim().toLowerCase();
  if (pref === 'email' || pref === 'phone') return true;
  const note = String(data.contact_preference || '').replace(/[\u2018\u2019]/g, "'");
  return Boolean(note && VERBAL_OPT_OUT_OR_NON_SMS_RE.test(note));
}

function hasAlternateCallbackPhone(row, callerPhone) {
  if (!row) return false;
  const callerE164 = normalizeNorthAmericanPhone(callerPhone);
  const leadPhone = toE164(row.phone || '');
  if (leadPhone && callerE164 && leadPhone !== callerE164) return true;
  const raw = row.extracted_data;
  if (!raw) return false;
  const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const cb = toE164((data && data.callback_phone) || '');
  return Boolean(cb && callerE164 && cb !== callerE164);
}

async function hasPersistedContactRestriction(db, { callSid, leadId, phone }) {
  try {
    const row = leadId
      ? await db('leads').where({ id: leadId }).whereNull('deleted_at').first('phone', 'extracted_data')
      : await db('leads').where({ twilio_call_sid: callSid }).whereNull('deleted_at').first('phone', 'extracted_data');
    if (hasAlternateCallbackPhone(row, phone)) return true;
    return hasRestrictionInExtractedData(row && row.extracted_data);
  } catch (err) {
    logger.warn(`[voice-relay] post-call SMS lead restriction check failed callSid=${maskSid(callSid)} code=${errTag(err)}`);
    return true; // fail closed
  }
}

/**
 * When session lookup returned customerId=null, verify the calling phone belongs
 * to NO active customer primary phone (guards against a timed-out/errored lookup
 * routing an existing account holder down the lead path) and NO secondary contact
 * phone slot (spouse/tenant). Fails closed on DB error.
 */
async function phoneMatchesCustomerOrSecondary(db, phone, customerId, callSid) {
  if (customerId) return false;
  const digits = String(phone || '').replace(/\D/g, '').slice(-10);
  if (digits.length !== 10) return true;
  try {
    const match = await db('customers')
      .whereNull('deleted_at')
      .where((qb) => qb
        .whereRaw("RIGHT(REGEXP_REPLACE(COALESCE(phone, ''), '[^0-9]', '', 'g'), 10) = ?", [digits])
        .orWhereRaw("RIGHT(REGEXP_REPLACE(COALESCE(service_contact_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [digits])
        .orWhereRaw("RIGHT(REGEXP_REPLACE(COALESCE(service_contact2_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [digits])
        .orWhereRaw("RIGHT(REGEXP_REPLACE(COALESCE(service_contact3_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [digits]))
      .first('id');
    return Boolean(match);
  } catch (err) {
    logger.warn(`[voice-relay] post-call SMS account-phone check failed callSid=${maskSid(callSid)} code=${errTag(err)}`);
    return true; // fail closed
  }
}

async function hasPriorCallVeto(db, phone, callSid) {
  try {
    const { callVetoesForNumber } = require('../messaging/auto-text-holds');
    const vetoes = await callVetoesForNumber(phone, { dbi: db });
    return Boolean(vetoes && (vetoes.doNotContact === true || vetoes.smsDeclined === true));
  } catch (err) {
    logger.warn(`[voice-relay] post-call SMS prior-call veto check failed callSid=${maskSid(callSid)} code=${errTag(err)}`);
    return true; // fail closed
  }
}

async function dbSkipReason(db, phone, facts) {
  const cachedLine = await readCachedLineType(phone);
  if (cachedLine && cachedLine.state === 'hit' && NON_SMS_LINE_TYPES.has(cachedLine.lineType)) {
    return 'non_sms_line';
  }
  if (await phoneMatchesCustomerOrSecondary(db, phone, facts.customerId || null, facts.callSid)) {
    return 'secondary_or_unmatched_customer';
  }
  if (await hasPersistedContactRestriction(db, { callSid: facts.callSid, leadId: facts.leadId || null, phone })) {
    return 'persisted_contact_restriction';
  }
  if (await hasPriorCallVeto(db, phone, facts.callSid)) {
    return 'prior_call_veto';
  }
  return null;
}

/**
 * Derive both SMS endpoints strictly from the Twilio-signed call_log row,
 * never from the WebSocket setup frame. Returns null if the call row is
 * absent/sandbox or the caller number is not a valid NANP (+1XXXXXXXXXX) phone.
 */
async function loadSignedCallEndpoints(db, callSid) {
  let q = db('call_log').where('twilio_call_sid', callSid);
  q = whereNotSandboxCall(q);
  const row = await q.first('id', 'from_phone', 'to_phone');
  if (!row) return null;
  const phone = normalizeNorthAmericanPhone(row.from_phone);
  if (!phone) return null;
  const to = normalizeNorthAmericanPhone(row.to_phone);
  return { phone, to };
}

async function stageWrapupReady(db, { callSid, fence, readyPayload }) {
  let q = db('call_log').where('twilio_call_sid', callSid);
  q = whereNotSandboxCall(q);
  q = q.where('call_outcome', 'ai_handled')
    .whereRaw(`metadata->>'${CLAIM_STAMP_KEY}' IS NULL`)
    .whereRaw("COALESCE((metadata->>'relay_reconnect_ms')::bigint, 0) = ?", [readyPayload.generation])
    .whereRaw("metadata->'relay_transfer_ring_at' IS NULL");
  if (typeof fence === 'function') q = fence(q) || q;
  const rows = await q.update({
    metadata: db.raw(`COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('${READY_KEY}', ?::jsonb)`, [JSON.stringify(readyPayload)]),
    updated_at: new Date(),
  }, ['id']);
  return Array.isArray(rows) && rows.length > 0;
}

async function claimConfirmedWrapupSms(db, callSid) {
  let q = db('call_log').where('twilio_call_sid', callSid);
  q = whereNotSandboxCall(q);
  q = q.where('call_outcome', 'ai_handled')
    .whereRaw(`metadata->>'${CLAIM_STAMP_KEY}' IS NULL`)
    .whereRaw(`metadata->'${CONFIRMED_KEY}' IS NOT NULL`)
    .whereRaw(`metadata->'${READY_KEY}' IS NOT NULL`)
    .whereRaw(`(metadata->'${READY_KEY}'->>'generation') = (metadata->'${CONFIRMED_KEY}'->>'generation')`)
    .whereRaw(`COALESCE((metadata->>'relay_reconnect_ms')::bigint, 0) = COALESCE((metadata->'${READY_KEY}'->>'generation')::bigint, -1)`)
    .whereRaw(`(metadata->>'relay_session_claim_owner' IS NULL OR metadata->'${READY_KEY}'->>'owner' = metadata->>'relay_session_claim_owner')`)
    .whereRaw("metadata->'relay_transfer_ring_at' IS NULL");
  const rows = await q.update({
    metadata: db.raw(`COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('${CLAIM_STAMP_KEY}', ?::text)`, [new Date().toISOString()]),
    updated_at: new Date(),
  }, ['id', 'from_phone', 'to_phone', 'metadata']);
  const claimed = Array.isArray(rows) ? rows[0] : null;
  return claimed || null;
}

async function stampWrapupOutcome(db, callSid, status) {
  try {
    await db('call_log')
      .where('twilio_call_sid', callSid)
      .update({
        metadata: db.raw(`COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('${OUTCOME_KEY}', ?::text)`, [String(status || 'unknown').slice(0, 64)]),
        updated_at: new Date(),
      });
  } catch (err) {
    logger.warn(`[voice-relay] post-call SMS outcome stamp failed callSid=${maskSid(callSid)} code=${errTag(err)}`);
  }
}

async function dispatchWrapupSms(claim, ready, callSid, { phone, fromNumber }) {
  const body = buildWrapupBody(ready.outcome);
  if (!body) return { sent: false, blockedCode: 'COMMS_LINT_FAILED' };
  const { sendCustomerMessage } = require('../messaging/send-customer-message');
  const isKnownCustomer = Boolean(ready.customerId);
  return sendCustomerMessage({
    to: phone,
    body,
    channel: 'sms',
    audience: isKnownCustomer ? 'customer' : 'lead',
    purpose: 'missed_call_followup',
    customerInitiated: true,
    skipPaidLineTypeLookup: true,
    customerId: ready.customerId || undefined,
    leadId: ready.leadId || undefined,
    identityTrustLevel: isKnownCustomer ? 'phone_matches_customer' : 'phone_provided_unverified',
    consentBasis: { status: 'transactional_allowed', source: ENTRY_POINT },
    entryPoint: ENTRY_POINT,
    metadata: {
      original_message_type: 'voice_post_call_wrapup',
      call_sid: callSid,
      call_log_id: claim.id,
      outcome: ready.outcome,
      ...(fromNumber ? { fromNumber } : {}),
    },
  });
}

async function tryDispatchConfirmedWrapup(db, callSid) {
  const claim = await claimConfirmedWrapupSms(db, callSid);
  if (!claim) return { sent: false, reason: 'waiting_or_claimed' };
  const meta = typeof claim.metadata === 'string' ? JSON.parse(claim.metadata) : (claim.metadata || {});
  const ready = meta && meta[READY_KEY];
  const phone = normalizeNorthAmericanPhone(claim.from_phone);
  const fromNumber = normalizeNorthAmericanPhone(claim.to_phone);
  if (!ready || !ready.outcome || !phone) {
    await stampWrapupOutcome(db, callSid, 'invalid_payload');
    return { sent: false, reason: 'invalid_payload' };
  }
  // Recheck all contact restrictions right before provider handoff in case
  // staff updated lead preferences or recorded a veto between stage and callback.
  const dispatchSkip = await dbSkipReason(db, phone, {
    callSid,
    customerId: ready.customerId || null,
    leadId: ready.leadId || null,
  });
  if (dispatchSkip) {
    await stampWrapupOutcome(db, callSid, `skipped:${dispatchSkip}`);
    return { sent: false, reason: `skipped:${dispatchSkip}` };
  }
  const result = await dispatchWrapupSms(claim, ready, callSid, { phone, fromNumber });
  const sent = Boolean(result && result.sent === true);
  const status = sent ? 'sent' : `blocked:${(result && (result.blockedCode || result.code)) || 'unknown'}`;
  await stampWrapupOutcome(db, callSid, status);
  logger.info(`[voice-relay] post-call wrap-up SMS callSid=${maskSid(callSid)} outcome=${ready.outcome} status=${status}`);
  return { sent, reason: status, outcome: ready.outcome };
}

/**
 * Called at the end of RelayConversation.end() after a production ai_handled reconcile.
 * Validates all session & contact safeguards, binds endpoints strictly from the signed
 * call_log row, stages ready metadata bound to the current relay generation, and
 * dispatches if /relay-complete already confirmed it. Never throws.
 */
async function stageOrDispatchPostCallWrapup(facts = {}) {
  try {
    if (!isGateOn()) return { sent: false, reason: 'gate_off' };
    if (!postCallWrapupEligible(facts)) return { sent: false, reason: 'ineligible' };

    const blockedTopic = detectBlockedWrapupTopic(facts);
    if (blockedTopic) return { sent: false, reason: blockedTopic };

    const outcome = resolveWrapupOutcome(facts);
    if (!buildWrapupBody(outcome)) return { sent: false, reason: 'comms_lint_failed' };

    const db = facts.db || require('../../models/db');
    const endpoints = await loadSignedCallEndpoints(db, facts.callSid);
    if (!endpoints) return { sent: false, reason: 'ineligible' };
    const skip = await dbSkipReason(db, endpoints.phone, facts);
    if (skip) return { sent: false, reason: skip };

    const readyPayload = {
      outcome,
      customerId: facts.customerId || null,
      leadId: facts.leadId || null,
      generation: normalizeGeneration(facts.sessionGeneration),
      owner: facts.sessionKey || null,
    };
    const staged = await stageWrapupReady(db, { callSid: facts.callSid, fence: facts.fence, readyPayload });
    if (!staged) return { sent: false, reason: 'not_staged' };
    return await tryDispatchConfirmedWrapup(db, facts.callSid);
  } catch (err) {
    logger.warn(`[voice-relay] post-call wrap-up SMS failed callSid=${maskSid(facts.callSid)} code=${errTag(err)}`);
    return { sent: false, reason: 'error' };
  }
}

function sessionContactFlags(session, customerId) {
  const callerCtx = session._callerContext || null;
  const followUp = session._contactFollowUp || null;
  const hasFollowUp = Boolean(followUp && Object.keys(followUp).length > 0);
  const isSecondaryContact = Boolean((customerId && callerCtx && callerCtx.tier !== 'full') || hasFollowUp);
  const contactRestricted = session._contactRestricted === true || Boolean(followUp && followUp.restricted === true);
  return { isSecondaryContact, contactRestricted };
}

function sessionOutcomeFlags(session, detachedWrites) {
  const estimatePromise = session._promises ? session._promises.get('send_estimate') : null;
  const pendingWrites = (session._inFlightWrites ? session._inFlightWrites.size > 0 : false)
    || (Array.isArray(detachedWrites) && detachedWrites.length > 0)
    || Boolean(session._captureFloorWrite);
  return {
    bookingRequested: session._bookingRequested === true,
    bookingUnverifiedRequester: session._bookingUnverifiedRequester === true,
    reserviceFiled: session._reserviceFiled === true,
    estimateQueued: Boolean(estimatePromise && estimatePromise.verdict === true),
    leadCaptured: session.leadCaptured === true && session._floorNoLead !== true && session._noLeadCreated !== true,
    pendingWrites,
  };
}

function extractSessionWrapupFacts(session, { db, priorCallerTurns = [], detachedWrites = [], fenceOwner } = {}) {
  const customerId = session._callerContext?.customer?.id || null;
  const { isSecondaryContact, contactRestricted } = sessionContactFlags(session, customerId);
  const outcomes = sessionOutcomeFlags(session, detachedWrites);
  const userTurns = Array.isArray(session._userTurns) ? session._userTurns : [];
  return {
    db,
    callSid: session.callSid,
    sandbox: session.sandbox === true,
    practiceLine: session._practiceLine === true,
    callerVerified: session._callerVerified === true,
    accountLookupCompleted: session._contextLookupDone === true,
    predecessorsComplete: !session._resumedHint || Boolean(session._resume?.predecessorsComplete),
    sessionGeneration: session._resume?.reconnectMs || 0,
    sessionKey: session.sessionKey || null,
    customerId,
    isSecondaryContact,
    contactRestricted,
    turnCapEnded: session._turnCapEnded === true,
    callerTurnCount: userTurns.length + priorCallerTurns.length,
    callerTurns: [...priorCallerTurns, ...userTurns],
    callSummary: session._modelSummary || null,
    transferRequested: session._transferRequested === true,
    leadId: session._leadId || null,
    fence: fenceOwner,
    ...outcomes,
  };
}

async function stageOrDispatchSessionWrapup(session, opts = {}) {
  if (!isGateOn()) return { sent: false, reason: 'gate_off' };
  return stageOrDispatchPostCallWrapup(extractSessionWrapupFacts(session, opts));
}

/**
 * Called from /relay-complete ONLY on a non-failed, non-transfer, non-sandbox
 * Twilio completion callback. Stamps terminal confirmation bound to `generation`
 * and dispatches if end() already staged the wrap-up payload for that generation.
 * Never throws.
 */
async function confirmRelayCompleteForWrapup(db, { callSid, sandbox = false, generation = 0 } = {}) {
  try {
    if (!isGateOn() || !callSid || sandbox === true) return { sent: false, reason: 'gate_off_or_skipped' };
    const conn = db || require('../../models/db');
    const stamp = { at: new Date().toISOString(), generation: normalizeGeneration(generation) };
    let q = conn('call_log').where('twilio_call_sid', callSid);
    q = whereNotSandboxCall(q);
    await q
      .whereRaw("COALESCE((metadata->>'relay_reconnect_ms')::bigint, 0) = ?", [stamp.generation])
      .whereRaw("metadata->'relay_transfer_ring_at' IS NULL")
      .update({
        metadata: conn.raw(`COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('${CONFIRMED_KEY}', ?::jsonb)`, [JSON.stringify(stamp)]),
        updated_at: new Date(),
      });
    return await tryDispatchConfirmedWrapup(conn, callSid);
  } catch (err) {
    logger.warn(`[voice-relay] post-call wrap-up confirm failed callSid=${maskSid(callSid)} code=${errTag(err)}`);
    return { sent: false, reason: 'error' };
  }
}

module.exports = {
  stageOrDispatchPostCallWrapup,
  stageOrDispatchSessionWrapup,
  extractSessionWrapupFacts,
  confirmRelayCompleteForWrapup,
  tryDispatchConfirmedWrapup,
  postCallWrapupEligible,
  resolveWrapupOutcome,
  detectBlockedWrapupTopic,
  buildWrapupBody,
  WRAPUP_TEMPLATES,
  READY_KEY,
  CONFIRMED_KEY,
  CLAIM_STAMP_KEY,
  OUTCOME_KEY,
  ENTRY_POINT,
};
