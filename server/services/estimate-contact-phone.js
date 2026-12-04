'use strict';

/**
 * Estimate contact phone & non-secret reference code for the EstimateView
 * "Text Us" CTA (owner 2026-12-03).
 *
 * Points customer texts at the exact Waves office/main line that sent the
 * estimate (so replies stay in one thread), never exposes internal/tech/
 * website-only/spoke numbers, and formats a short non-secret EST- reference
 * code derived from `estimate.id` (never `estimate.token`).
 */

const db = require('../models/db');
const logger = require('./logger');

const ESTIMATE_SMS_TEMPLATE_TYPES = ['estimate_sent', 'estimate_updated', 'estimate_sent_move'];

function estimateReferenceCode(estimateId) {
  const clean = String(estimateId || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toUpperCase();
  return clean ? `EST-${clean}` : '';
}

function formatUsPhoneDisplay(e164) {
  const digits = String(e164 || '').replace(/\D/g, '');
  const ten = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
  return ten.length === 10 ? `(${ten.slice(0, 3)}) ${ten.slice(3, 6)}-${ten.slice(6)}` : String(e164 || '');
}

async function resolveEstimateContactPhone(estimate, { database = db } = {}) {
  const TWILIO_NUMBERS = require('../config/twilio-numbers');
  const main = TWILIO_NUMBERS.mainLine.number;
  const allowedLines = new Set([
    main,
    ...Object.values(TWILIO_NUMBERS.locations || {}).map((l) => l.number),
  ]);
  const isAllowed = (num) => {
    const digits = String(num || '').replace(/\D/g, '');
    const e164 = digits.length === 11 && digits.startsWith('1') ? `+${digits}` : (digits.length === 10 ? `+1${digits}` : null);
    return e164 && allowedLines.has(e164) ? e164 : null;
  };
  try {
    if (estimate?.id) {
      const sentByEstimate = await database('sms_log')
        .where({ direction: 'outbound' })
        .whereNot({ status: 'failed' })
        .whereRaw("(metadata->>'estimate_id' = ? OR metadata->>'estimateId' = ?)", [String(estimate.id), String(estimate.id)])
        .orderBy('created_at', 'desc')
        .first('from_phone');
      const matched = isAllowed(sentByEstimate?.from_phone);
      if (matched) return { smsPhone: matched, smsPhoneDisplay: formatUsPhoneDisplay(matched) };
    }
    if (estimate?.customer_id) {
      const sentToCustomer = await database('sms_log')
        .where({ direction: 'outbound', customer_id: estimate.customer_id })
        .whereNot({ status: 'failed' })
        .whereIn('message_type', ESTIMATE_SMS_TEMPLATE_TYPES)
        .orderBy('created_at', 'desc')
        .first('from_phone');
      const matched = isAllowed(sentToCustomer?.from_phone);
      if (matched) return { smsPhone: matched, smsPhoneDisplay: formatUsPhoneDisplay(matched) };

      const cust = await database('customers').where({ id: estimate.customer_id }).first(
        'address_line1', 'address_line2', 'city', 'zip', 'latitude', 'longitude', 'home_line_location_id', 'home_line_address_key',
      );
      if (cust) {
        const home = isAllowed(require('./home-line').homeLineCallerId(cust));
        if (home) return { smsPhone: home, smsPhoneDisplay: formatUsPhoneDisplay(home) };
      }
    }
  } catch (err) {
    logger.warn(`[estimate-contact-phone] SMS phone lookup failed: ${err.message}`);
  }
  return { smsPhone: main, smsPhoneDisplay: formatUsPhoneDisplay(main) };
}

module.exports = {
  resolveEstimateContactPhone,
  estimateReferenceCode,
  formatUsPhoneDisplay,
};
