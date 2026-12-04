'use strict';

/**
 * Estimate contact phone & non-secret reference code for the EstimateView
 * "Text Us" CTA (owner 2026-12-03).
 *
 * Points customer texts at the exact Waves office/main line that sent this
 * estimate (matched via messaging_audit_log.estimate_id + provider_message_id
 * -> sms_log.twilio_sid so leads and multi-estimate customers get the exact
 * sending thread), excludes terminal delivery failures (failed / undelivered /
 * blocked / canceled), never exposes internal/tech/website-only/spoke numbers,
 * and formats a short non-secret EST- reference code derived from estimate.id
 * (never estimate.token).
 */

const db = require('../models/db');
const logger = require('./logger');

const ESTIMATE_SMS_TEMPLATE_TYPES = ['estimate_sent', 'estimate_updated', 'estimate_sent_move'];
const FAILED_SMS_STATUSES = ['failed', 'undelivered', 'blocked', 'canceled', 'cancelled'];

function estimateReferenceCode(estimateId) {
  const clean = String(estimateId || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toUpperCase();
  return clean ? `EST-${clean}` : '';
}

function formatUsPhoneDisplay(e164) {
  const digits = String(e164 || '').replace(/\D/g, '');
  const ten = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
  return ten.length === 10 ? `(${ten.slice(0, 3)}) ${ten.slice(3, 6)}-${ten.slice(6)}` : String(e164 || '');
}

function allowedOfficeLines(twilioNumbers) {
  return new Set([
    twilioNumbers.mainLine.number,
    ...Object.values(twilioNumbers.locations || {}).map((l) => l.number),
  ]);
}

function normalizeAllowedLine(num, allowed) {
  const digits = String(num || '').replace(/\D/g, '');
  const e164 = digits.length === 11 && digits.startsWith('1')
    ? `+${digits}`
    : (digits.length === 10 ? `+1${digits}` : null);
  return e164 && allowed.has(e164) ? e164 : null;
}

function excludeFailedSms(query, statusColumn) {
  return query.where(function acceptedSms() {
    this.whereNotIn(statusColumn, FAILED_SMS_STATUSES).orWhereNull(statusColumn);
  });
}

async function findEstimateAuditSmsPhone(database, estimateId) {
  if (!estimateId) return null;
  const query = database('messaging_audit_log as mal')
    .join('sms_log as sl', 'sl.twilio_sid', 'mal.provider_message_id')
    .where({
      'mal.estimate_id': String(estimateId),
      'mal.channel': 'sms',
      'sl.direction': 'outbound',
    })
    .whereNotNull('mal.provider_message_id');
  excludeFailedSms(query, 'sl.status');
  const row = await query
    .orderByRaw('COALESCE(mal.sent_at, sl.created_at) DESC')
    .first('sl.from_phone');
  return row?.from_phone || null;
}

async function findCustomerEstimateSmsPhone(database, customerId) {
  if (!customerId) return null;
  const query = database('sms_log')
    .where({ direction: 'outbound', customer_id: customerId })
    .whereIn('message_type', ESTIMATE_SMS_TEMPLATE_TYPES);
  excludeFailedSms(query, 'status');
  const row = await query
    .orderBy('created_at', 'desc')
    .first('from_phone');
  return row?.from_phone || null;
}

async function findCustomerHomeLine(database, customerId) {
  if (!customerId) return null;
  const cust = await database('customers').where({ id: customerId }).first(
    'address_line1', 'address_line2', 'city', 'zip', 'latitude', 'longitude', 'home_line_location_id', 'home_line_address_key',
  );
  return cust ? require('./home-line').homeLineCallerId(cust) : null;
}

async function resolveEstimateContactPhone(estimate, { database = db } = {}) {
  const TWILIO_NUMBERS = require('../config/twilio-numbers');
  const main = TWILIO_NUMBERS.mainLine.number;
  const allowed = allowedOfficeLines(TWILIO_NUMBERS);
  const pick = (candidate) => {
    const matched = normalizeAllowedLine(candidate, allowed);
    return matched ? { smsPhone: matched, smsPhoneDisplay: formatUsPhoneDisplay(matched) } : null;
  };
  try {
    const byEstimate = pick(await findEstimateAuditSmsPhone(database, estimate?.id));
    if (byEstimate) return byEstimate;

    const byCustomerSms = pick(await findCustomerEstimateSmsPhone(database, estimate?.customer_id));
    if (byCustomerSms) return byCustomerSms;

    const byHomeLine = pick(await findCustomerHomeLine(database, estimate?.customer_id));
    if (byHomeLine) return byHomeLine;
  } catch (err) {
    logger.warn(`[estimate-contact-phone] SMS phone lookup failed: ${err.message}`);
  }
  return { smsPhone: main, smsPhoneDisplay: formatUsPhoneDisplay(main) };
}

module.exports = {
  FAILED_SMS_STATUSES,
  resolveEstimateContactPhone,
  estimateReferenceCode,
  formatUsPhoneDisplay,
};
