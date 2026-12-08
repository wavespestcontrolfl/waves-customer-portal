'use strict';

const TWILIO_NUMBERS = require('../config/twilio-numbers');
const featureGates = require('../config/feature-gates');
const { toE164 } = require('../utils/phone');
const logger = require('./logger');

const REJECTED_INTERNAL_SID_TTL_MS = 15 * 60 * 1000;
const REJECTED_INTERNAL_SID_MAX = 500;
const OUTBOUND_CALL_DIRECTIONS = new Set(['outbound-api', 'outbound-dial']);

/**
 * Resolves the dedicated internal Caller ID for staff-forwarded inbound calls
 * when GATE_STAFF_FORWARD_INTERNAL_CALLER_ID is enabled (owner 2026-12-07 "ok do both").
 *
 * Strictly requires TWILIO_NUMBERS.internalAlertLine() — never substitutes
 * customer-facing mainLine (941) 297-5749 (unlike internalAlertCallerId()) so
 * high-volume internal rings can never re-trigger a carrier "Spam Likely" label
 * on 5749 (2026-09-23 incident). Returns null when the gate is off or when
 * INTERNAL_ALERT_CALLER_ID is unset / not a dedicated internal line (logging an
 * error when the gate is on so misconfiguration surfaces loudly while each
 * caller fails open to its pre-existing gate-off behavior instead of dropping calls).
 */
function staffForwardInternalCallerId({ silent = false } = {}) {
  if (typeof featureGates.staffForwardInternalCallerIdLive !== 'function' || !featureGates.staffForwardInternalCallerIdLive()) {
    return null;
  }
  const line = typeof TWILIO_NUMBERS.internalAlertLine === 'function' ? TWILIO_NUMBERS.internalAlertLine() : null;
  if (line?.number) return line.number;
  if (!silent) {
    logger.error('[voice] GATE_STAFF_FORWARD_INTERNAL_CALLER_ID is enabled but INTERNAL_ALERT_CALLER_ID is unset or not a dedicated internal line; falling back to gate-off caller ID behavior');
  }
  return null;
}

/**
 * Builds the /voice + /call-status self-callback guard middlewares for the
 * dedicated internal ring line. Keeps /voice untouched and preserves each
 * inbound CallSid's routing decision across mid-call gate flips.
 */
function createInternalForwardGuards({ db, VoiceResponse, sayVoice, maskSid }) {
  const rejectedInternalForwardSids = new Map();

  function rememberRejectedInternalSid(callSid) {
    if (!callSid) return;
    const now = Date.now();
    for (const [sid, exp] of rejectedInternalForwardSids) if (exp <= now) rejectedInternalForwardSids.delete(sid);
    if (rejectedInternalForwardSids.size >= REJECTED_INTERNAL_SID_MAX) {
      rejectedInternalForwardSids.delete(rejectedInternalForwardSids.keys().next().value);
    }
    rejectedInternalForwardSids.set(String(callSid), now + REJECTED_INTERNAL_SID_TTL_MS);
  }

  function wasRejectedInternalSid(callSid) {
    if (!callSid) return false;
    const exp = rejectedInternalForwardSids.get(String(callSid));
    if (!exp) return false;
    if (exp <= Date.now()) {
      rejectedInternalForwardSids.delete(String(callSid));
      return false;
    }
    return true;
  }

  function rejectInternalForwardCallback(req, res, next) {
    if (req.method !== 'POST') return next();
    const internalForwardLine = staffForwardInternalCallerId({ silent: true });
    if (!internalForwardLine || toE164(req.body?.To) !== internalForwardLine) return next();
    rememberRejectedInternalSid(req.body?.CallSid);
    logger.info(`[voice] inbound callback to internal forward line answered with hangup notice (${maskSid(req.body?.CallSid)})`);
    const twiml = new VoiceResponse();
    twiml.say(
      { voice: sayVoice },
      'This line is for internal Waves Pest Control call routing only. Customers can reach us at 941-297-5749. Staff can return calls from the Waves Admin app.',
    );
    twiml.hangup();
    return res.type('text/xml').send(twiml.toString());
  }

  async function skipInternalForwardCallbackStatus(req, res, next) {
    if (req.method !== 'POST') return next();
    const body = req.body || {};
    if (OUTBOUND_CALL_DIRECTIONS.has(body.Direction) || req.query?.callLogId) return next();
    const callSid = body.CallSid || null;
    if (wasRejectedInternalSid(callSid)) {
      logger.info(`[call-status] skipping status callback for rejected internal-line call (${maskSid(callSid)})`);
      return res.sendStatus(200);
    }
    const internalForwardLine = staffForwardInternalCallerId({ silent: true });
    if (!internalForwardLine || toE164(body.To) !== internalForwardLine) return next();
    if (callSid) {
      const existing = await db('call_log').where('twilio_call_sid', callSid).first('id').catch(() => ({ _dbErr: true }));
      if (existing) return next();
    }
    logger.info(`[call-status] skipping status callback for internal forward line (${maskSid(callSid)})`);
    return res.sendStatus(200);
  }

  return { rejectInternalForwardCallback, skipInternalForwardCallbackStatus, rejectedInternalForwardSids };
}

module.exports = { staffForwardInternalCallerId, createInternalForwardGuards };
