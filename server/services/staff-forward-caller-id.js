'use strict';

const TWILIO_NUMBERS = require('../config/twilio-numbers');
const featureGates = require('../config/feature-gates');
const { toE164, isValidNanpNumber } = require('../utils/phone');
const logger = require('./logger');

const REJECTED_INTERNAL_SID_TTL_MS = 15 * 60 * 1000;
const REJECTED_INTERNAL_SID_MAX = 500;
const OUTBOUND_CALL_DIRECTIONS = new Set(['outbound-api', 'outbound-dial']);
// Twilio REST error codes specifically rejecting the `From` caller ID:
// 21210 ('From' phone number not verified), 21212 (Invalid 'From' Phone Number).
// Never fall back on 429 throttling, 401/403 auth, 21211 invalid 'To', or 5xx/network errors.
const TWILIO_CALLER_ID_REFUSAL_CODES = new Set([21210, 21212]);

function isTwilioCallerIdRefusal(err) {
  return err?.status >= 400 && err?.status < 500 && TWILIO_CALLER_ID_REFUSAL_CODES.has(Number(err?.code));
}

function configuredInternalLine() {
  const line = typeof TWILIO_NUMBERS.internalAlertLine === 'function' ? TWILIO_NUMBERS.internalAlertLine() : null;
  return line?.number && isValidNanpNumber(line.number) ? line.number : null;
}

/**
 * Resolves the dedicated internal Caller ID for staff-forwarded inbound calls
 * when GATE_STAFF_FORWARD_INTERNAL_CALLER_ID is enabled (owner 2026-12-07 "ok do both").
 *
 * Strictly requires a valid NANP TWILIO_NUMBERS.internalAlertLine() — never substitutes
 * customer-facing mainLine (941) 297-5749 (unlike internalAlertCallerId()) so
 * high-volume internal rings can never re-trigger a carrier "Spam Likely" label
 * on 5749 (2026-09-23 incident). Returns null when the gate is off or when
 * INTERNAL_ALERT_CALLER_ID is unset / invalid / not a dedicated internal line (logging an
 * error when the gate is on so misconfiguration surfaces loudly while each
 * caller fails open to its pre-existing gate-off behavior instead of dropping calls).
 */
function staffForwardInternalCallerId({ silent = false } = {}) {
  if (typeof featureGates.staffForwardInternalCallerIdLive !== 'function' || !featureGates.staffForwardInternalCallerIdLive()) {
    return null;
  }
  const number = configuredInternalLine();
  if (number) return number;
  if (!silent) {
    logger.error('[voice] GATE_STAFF_FORWARD_INTERNAL_CALLER_ID is enabled but INTERNAL_ALERT_CALLER_ID is unset or not a valid dedicated internal line; falling back to gate-off caller ID behavior');
  }
  return null;
}

function rememberRejectedInternalSid(map, callSid) {
  if (!callSid) return;
  const now = Date.now();
  for (const [sid, exp] of map) if (exp <= now) map.delete(sid);
  if (map.size >= REJECTED_INTERNAL_SID_MAX) map.delete(map.keys().next().value);
  map.set(String(callSid), now + REJECTED_INTERNAL_SID_TTL_MS);
}

function wasRejectedInternalSid(map, callSid) {
  if (!callSid) return false;
  const exp = map.get(String(callSid));
  if (!exp) return false;
  if (exp <= Date.now()) {
    map.delete(String(callSid));
    return false;
  }
  return true;
}

async function readInboundDecision(db, callSid) {
  if (!callSid) return null;
  const row = await db('inbound_webhook_events')
    .where({ twilio_sid: String(callSid) })
    .first('channel')
    .catch(() => null);
  return row?.channel || null;
}

async function claimInternalRejection(db, callSid) {
  if (!callSid) return { channel: 'voice_internal', persisted: false };
  try {
    const inserted = await db('inbound_webhook_events')
      .insert({ twilio_sid: String(callSid), channel: 'voice_internal' })
      .onConflict('twilio_sid')
      .ignore()
      .returning('twilio_sid');
    if (Array.isArray(inserted) && inserted.length > 0) return { channel: 'voice_internal', persisted: true };
    const existing = await readInboundDecision(db, callSid);
    return { channel: existing || 'voice_internal', persisted: Boolean(existing) };
  } catch (err) {
    logger.warn(`[voice] internal-line rejection ledger write failed (${String(err?.code || err?.name || 'error')})`);
    return { channel: 'voice_internal', persisted: false };
  }
}

function isInternalCallbackCandidate(to) {
  const e164 = toE164(to);
  if (!e164) return false;
  if (e164 === configuredInternalLine()) return true;
  return !TWILIO_NUMBERS.findByNumber(e164);
}

/**
 * Builds the /voice + /call-status self-callback guard middlewares for the
 * dedicated internal ring line. Keeps /voice untouched and atomically claims
 * each rejected CallSid in inbound_webhook_events (channel 'voice_internal')
 * so redeliveries and delayed /call-status callbacks honor the winning routing
 * decision across restarts, gate rollbacks, and internal-number rotations.
 */
function createInternalForwardGuards({ db, VoiceResponse, sayVoice, maskSid }) {
  const rejectedInternalForwardSids = new Map();

  function sendHangup(res, callSid) {
    logger.info(`[voice] inbound callback to internal forward line answered with hangup notice (${maskSid(callSid)})`);
    const twiml = new VoiceResponse();
    twiml.say(
      { voice: sayVoice },
      'This line is for internal Waves Pest Control call routing only. Customers can reach us at 941-297-5749. Staff can return calls from the Waves Admin app.',
    );
    twiml.hangup();
    return res.type('text/xml').send(twiml.toString());
  }

  async function rejectInternalForwardCallback(req, res, next) {
    if (req.method !== 'POST') return next();
    const body = req.body || {};
    const callSid = body.CallSid;
    if (wasRejectedInternalSid(rejectedInternalForwardSids, callSid)) return sendHangup(res, callSid);
    if (!isInternalCallbackCandidate(body.To)) return next();
    const decision = await readInboundDecision(db, callSid);
    if (decision === 'voice_internal') {
      rememberRejectedInternalSid(rejectedInternalForwardSids, callSid);
      return sendHangup(res, callSid);
    }
    const activeInternal = staffForwardInternalCallerId({ silent: true });
    if (decision === 'voice' || !activeInternal || toE164(body.To) !== activeInternal) return next();
    const claim = await claimInternalRejection(db, callSid);
    if (claim.channel === 'voice') return next();
    rememberRejectedInternalSid(rejectedInternalForwardSids, callSid);
    return sendHangup(res, callSid);
  }

  async function skipInternalForwardCallbackStatus(req, res, next) {
    if (req.method !== 'POST') return next();
    const body = req.body || {};
    if (OUTBOUND_CALL_DIRECTIONS.has(body.Direction) || req.query?.callLogId) return next();
    const callSid = body.CallSid;
    if (wasRejectedInternalSid(rejectedInternalForwardSids, callSid)) {
      logger.info(`[call-status] skipping status callback for rejected internal-line call (${maskSid(callSid)})`);
      return res.sendStatus(200);
    }
    if (!isInternalCallbackCandidate(body.To)) return next();
    const decision = await readInboundDecision(db, callSid);
    if (decision === 'voice_internal') {
      logger.info(`[call-status] skipping status callback for persisted rejected internal-line call (${maskSid(callSid)})`);
      return res.sendStatus(200);
    }
    const activeInternal = staffForwardInternalCallerId({ silent: true });
    if (decision === 'voice' || !activeInternal || toE164(body.To) !== activeInternal) return next();
    if (callSid) {
      const existing = await db('call_log').where('twilio_call_sid', callSid).first('id').catch(() => ({ _dbErr: true }));
      if (existing) return next();
    }
    logger.info(`[call-status] skipping status callback for internal forward line (${maskSid(callSid)})`);
    return res.sendStatus(200);
  }

  return { rejectInternalForwardCallback, skipInternalForwardCallbackStatus, rejectedInternalForwardSids };
}

module.exports = { staffForwardInternalCallerId, isTwilioCallerIdRefusal, createInternalForwardGuards };
