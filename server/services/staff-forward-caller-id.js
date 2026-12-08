'use strict';

const TWILIO_NUMBERS = require('../config/twilio-numbers');
const featureGates = require('../config/feature-gates');
const logger = require('./logger');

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

module.exports = { staffForwardInternalCallerId };
