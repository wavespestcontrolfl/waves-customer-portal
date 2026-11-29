'use strict';

/**
 * Post-call instant SMS wrap-up for verified production AI voice calls
 * (GATE_VOICE_POST_CALL_SMS_WRAPUP, ships DARK by default).
 *
 * When a production AI voice call closes cleanly (`ai_handled`) with a real
 * completed outcome (booking request, re-service request, queued estimate, or
 * newly captured lead), sends ONE deterministic Waves wrap-up SMS so the caller
 * immediately has a live two-way text thread for photos or follow-up details.
 *
 * Safety & cost boundaries (all fail closed):
 *   1. Gate off (`voicePostCallSmsWrapupLive() !== true`) -> zero DB reads, zero sends.
 *   2. Never runs on sandbox, practice line, transferred, unverified, secondary-contact,
 *      pending-write, silent (0 caller turns), contact-restricted, or no-outcome calls.
 *   3. Honors all 4 SMS hold-switch categories (legal, billing disputes, chemical/medical,
 *      complaints) plus verbal opt-out / non-SMS preference phrases in caller speech or
 *      persisted lead extraction.
 *   4. Uses deterministic Waves house-voice copy ("Waves" only, no owner name, GSM-7,
 *      <= 1 segment, zero emojis, zero invented dates/prices/links), verified via
 *      `lintComms()` BEFORE claiming or sending.
 *   5. Skips known landlines / fixed-VoIP via the free local `phone_line_types` cache
 *      (`readCachedLineType`) with ZERO extra paid Twilio Lookup calls.
 *   6. Claims atomically on `call_log.metadata->>'post_call_sms_wrapup_claimed_at'`
 *      fenced by `call_outcome = 'ai_handled'`, `whereNotSandboxCall`, no transfer ring,
 *      and the session-owner CAS fence (`fence`).
 *   7. Dispatches strictly through canonical `sendCustomerMessage` (`purpose: 'missed_call_followup'`,
 *      `customerInitiated: true` so immediate post-call replies are not deferred by quiet hours).
 *
 * Never throws: the call close that invokes this is already durable.
 */

const logger = require('../logger');
const { maskSid } = require('../twilio-failure-alerts');
const { toE164, isLikelyE164 } = require('../../utils/phone');
const { whereNotSandboxCall } = require('./relay-protocol');
const { lintComms } = require('../comms-lint');
const { readCachedLineType, NON_SMS_LINE_TYPES } = require('../messaging/validators/line-type');

const CLAIM_STAMP_KEY = 'post_call_sms_wrapup_claimed_at';
const OUTCOME_KEY = 'post_call_sms_wrapup_outcome';
const ENTRY_POINT = 'voice_relay_post_call_wrapup';

// Conservative verbal opt-out / non-SMS preference screen over caller words & summary.
const VERBAL_OPT_OUT_OR_NON_SMS_RE = /\b(?:stop texting|don'?t text|do not text|no texts?|never text|don'?t contact|do not contact|take me off|remove me from|opt[\s-]?out|unsubscribe|prefer(?:s|red)? email|email only|call only|only email|only call)\b/i;

// Mirror the 4 SMS hold-switch categories from sms-shadow-drafter.js.
// While a category's own gate is off, matching caller speech or call summary holds the wrap-up SMS.
const WRAPUP_HOLD_CATEGORIES = Object.freeze([
  {
    gate: 'GATE_SMS_AGENT_LEGAL',
    code: 'legal',
    re: /\b(?:lawyer|attorney|sue|suing|lawsuit|legal action|small claims|court|bbb|better business bureau|fdacs complaint|state complaint|report you to)\b/i,
  },
  {
    gate: 'GATE_SMS_AGENT_BILLING_DISPUTES',
    code: 'billing_dispute',
    re: /\b(?:dispute|overcharg\w*|double[\s-]?charg\w*|unauthorized charge|chargeback|billing error|fraudulent charge|demand a refund|want a refund)\b/i,
  },
  {
    gate: 'GATE_SMS_AGENT_CHEMICAL_MEDICAL',
    code: 'chemical_medical',
    re: /\b(?:allergic reaction|chemical burn|poison(?:ed|ing)?|hospital|emergency room|er visit|doctor|vet visit|sick from|inhaled|swallowed|rash from|toxic\w*)\b/i,
  },
  {
    gate: 'GATE_SMS_AGENT_COMPLAINTS',
    code: 'complaint',
    re: /\b(?:furious|unacceptable|terrible service|worst service|damaged my|broke my|ruined my|file a complaint|formal complaint|cancel my plan|cancel my service|cancel service)\b/i,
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

function postCallWrapupEligible(facts = {}) {
  if (!facts.callSid || facts.sandbox === true || facts.practiceLine === true) return false;
  if (facts.transferRequested === true || facts.callerVerified !== true) return false;
  if (facts.isSecondaryContact === true || facts.contactRestricted === true) return false;
  if (facts.pendingWrites === true) return false;
  if (!(Number(facts.callerTurnCount) >= 1)) return false;
  if (!resolveWrapupOutcome(facts)) return false;
  const phone = toE164(facts.from || '');
  return isLikelyE164(phone);
}

function detectBlockedWrapupTopic(facts = {}) {
  const parts = [];
  if (Array.isArray(facts.callerTurns)) {
    for (const turn of facts.callerTurns) {
      if (typeof turn === 'string' && turn.trim()) parts.push(turn.trim());
    }
  }
  if (typeof facts.callSummary === 'string' && facts.callSummary.trim()) {
    parts.push(facts.callSummary.trim());
  }
  const combined = parts.join('\n');
  if (!combined) return null;
  if (VERBAL_OPT_OUT_OR_NON_SMS_RE.test(combined)) return 'verbal_opt_out';
  for (const cat of WRAPUP_HOLD_CATEGORIES) {
    if (!isHoldGateOpen(cat.gate) && cat.re.test(combined)) return `held_${cat.code}`;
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

async function hasPersistedContactRestriction(db, callSid) {
  try {
    const row = await db('leads')
      .where({ twilio_call_sid: callSid })
      .whereNull('deleted_at')
      .first('extracted_data');
    if (!row || !row.extracted_data) return false;
    const data = typeof row.extracted_data === 'string'
      ? JSON.parse(row.extracted_data)
      : row.extracted_data;
    if (!data || typeof data !== 'object') return false;
    if (data.do_not_contact_request === true) return true;
    const pref = String(data.preferred_contact_method || '').trim().toLowerCase();
    if (pref === 'email' || pref === 'phone') return true;
    if (data.contact_preference && VERBAL_OPT_OUT_OR_NON_SMS_RE.test(String(data.contact_preference))) return true;
    return false;
  } catch (err) {
    logger.warn(`[voice-relay] post-call SMS lead restriction check failed callSid=${maskSid(callSid)}: ${err.message}`);
    // Fail closed if the persisted contact-restriction check errors.
    return true;
  }
}

async function claimWrapupSms(db, { callSid, fence }) {
  let q = db('call_log').where('twilio_call_sid', callSid);
  q = whereNotSandboxCall(q);
  q = q.where('call_outcome', 'ai_handled')
    .whereRaw(`metadata->>'${CLAIM_STAMP_KEY}' IS NULL`)
    .whereRaw("metadata->'relay_transfer_ring_at' IS NULL");
  if (typeof fence === 'function') q = fence(q) || q;
  const rows = await q.update({
    metadata: db.raw(`COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('${CLAIM_STAMP_KEY}', ?::text)`, [new Date().toISOString()]),
    updated_at: new Date(),
  }, ['id']);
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
    logger.warn(`[voice-relay] post-call SMS outcome stamp failed callSid=${maskSid(callSid)}: ${err.message}`);
  }
}

async function dispatchWrapupSms(phone, body, outcome, claim, facts) {
  const { sendCustomerMessage } = require('../messaging/send-customer-message');
  const fromNumber = toE164(facts.to || '') || undefined;
  const isKnownCustomer = Boolean(facts.customerId);
  return sendCustomerMessage({
    to: phone,
    body,
    channel: 'sms',
    audience: isKnownCustomer ? 'customer' : 'lead',
    purpose: 'missed_call_followup',
    customerInitiated: true,
    customerId: facts.customerId || undefined,
    leadId: facts.leadId || undefined,
    identityTrustLevel: isKnownCustomer ? 'phone_matches_customer' : 'phone_provided_unverified',
    consentBasis: { status: 'transactional_allowed', source: ENTRY_POINT },
    entryPoint: ENTRY_POINT,
    metadata: {
      original_message_type: 'voice_post_call_wrapup',
      call_sid: facts.callSid,
      call_log_id: claim.id,
      outcome,
      ...(fromNumber ? { fromNumber } : {}),
    },
  });
}

/**
 * Best-effort post-call SMS wrap-up. Never throws.
 * @returns {Promise<{ sent: boolean, reason: string, outcome?: string }>}
 */
async function sendPostCallWrapupSms(facts = {}) {
  try {
    if (!isGateOn()) return { sent: false, reason: 'gate_off' };
    if (!postCallWrapupEligible(facts)) return { sent: false, reason: 'ineligible' };

    const blockedTopic = detectBlockedWrapupTopic(facts);
    if (blockedTopic) return { sent: false, reason: blockedTopic };

    const outcome = resolveWrapupOutcome(facts);
    const body = buildWrapupBody(outcome);
    if (!body) return { sent: false, reason: 'comms_lint_failed' };

    const phone = toE164(facts.from || '');
    const cachedLine = await readCachedLineType(phone);
    if (cachedLine && cachedLine.state === 'hit' && NON_SMS_LINE_TYPES.has(cachedLine.lineType)) {
      return { sent: false, reason: 'non_sms_line' };
    }

    const db = facts.db || require('../../models/db');
    if (await hasPersistedContactRestriction(db, facts.callSid)) {
      return { sent: false, reason: 'persisted_contact_restriction' };
    }

    const claim = await claimWrapupSms(db, { callSid: facts.callSid, fence: facts.fence });
    if (!claim) return { sent: false, reason: 'not_claimed' };

    const result = await dispatchWrapupSms(phone, body, outcome, claim, facts);
    const sent = Boolean(result && result.sent === true);
    const status = sent ? 'sent' : `blocked:${(result && (result.blockedCode || result.code)) || 'unknown'}`;
    await stampWrapupOutcome(db, facts.callSid, status);
    logger.info(`[voice-relay] post-call wrap-up SMS callSid=${maskSid(facts.callSid)} outcome=${outcome} status=${status}`);
    return { sent, reason: status, outcome };
  } catch (err) {
    logger.warn(`[voice-relay] post-call wrap-up SMS failed callSid=${maskSid(facts.callSid)}: ${err.message}`);
    return { sent: false, reason: 'error' };
  }
}

module.exports = {
  sendPostCallWrapupSms,
  postCallWrapupEligible,
  resolveWrapupOutcome,
  detectBlockedWrapupTopic,
  buildWrapupBody,
  claimWrapupSms,
  WRAPUP_TEMPLATES,
  CLAIM_STAMP_KEY,
  ENTRY_POINT,
};
