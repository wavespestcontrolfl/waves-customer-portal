'use strict';

/**
 * Estimate contact phone & non-secret reference code for the EstimateView
 * "Text Us" CTA (owner 2026-12-03).
 *
 * Points customer texts at the exact Waves office/main line that sent this
 * estimate (matched via messaging_audit_log.estimate_id + provider_message_id
 * -> sms_log.twilio_sid, including grouped estimate siblings and filtered to
 * estimate delivery templates + eligible office lines before ordering/limiting),
 * excludes terminal delivery failures (failed / undelivered / blocked /
 * canceled), never exposes internal/tech/website-only/spoke numbers, and
 * formats a human reference preferring estimate_slug (EST-YYYY-NNNN) with a
 * short legacy EST- fallback (never estimate.token).
 */

const db = require('../models/db');
const logger = require('./logger');
const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');

const ESTIMATE_SMS_TEMPLATE_TYPES = ['estimate_sent', 'estimate_updated', 'estimate_sent_move', 'estimate_sent_yard_finding', 'estimate_sent_yard_finding_photo'];
const FAILED_SMS_STATUSES = ['failed', 'undelivered', 'blocked', 'canceled', 'cancelled'];
const VALID_SLUG_RE = /^EST-(?:\d{4}-\d{3,6}|[A-Z0-9]{4,12})$/;

function estimateReferenceCode(estimateOrId) {
  if (estimateOrId && typeof estimateOrId === 'object') {
    const slug = String(estimateOrId.estimate_slug || estimateOrId.slug || '').trim().toUpperCase();
    if (VALID_SLUG_RE.test(slug)) return slug;
    return estimateReferenceCode(estimateOrId.id);
  }
  const clean = String(estimateOrId || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toUpperCase();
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

function allowedOfficeDigitVariants(allowed) {
  const variants = new Set();
  for (const num of allowed) {
    const digits = String(num || '').replace(/\D/g, '');
    if (digits.length === 11 && digits.startsWith('1')) {
      variants.add(digits);
      variants.add(digits.slice(1));
    } else if (digits.length === 10) {
      variants.add(digits);
      variants.add(`1${digits}`);
    }
  }
  return Array.from(variants);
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

function filterAllowedFromPhone(query, column, allowedDigits) {
  if (!allowedDigits.length) return query;
  return query
    .whereRaw(`regexp_replace(COALESCE(${column}, ''), '[^0-9]', '', 'g') = ANY (?::text[])`, [allowedDigits])
    .whereRaw(`(BTRIM(COALESCE(${column}, '')) NOT LIKE '+%' OR BTRIM(COALESCE(${column}, '')) LIKE '+1%')`);
}

async function resolveDeliveryEstimateIds(database, estimate) {
  const ids = new Set();
  if (estimate?.id) ids.add(String(estimate.id));
  if (estimate?.estimate_group_id) {
    // Include archived group members: a grouped SMS records only its anchor
    // estimate ID, and archiving that anchor must not drop delivery history
    // for an open sibling.
    const siblings = await database('estimates')
      .where({ estimate_group_id: estimate.estimate_group_id })
      .select('id');
    if (Array.isArray(siblings)) {
      for (const row of siblings) {
        if (row?.id) ids.add(String(row.id));
      }
    }
  }
  return Array.from(ids);
}

async function findEstimateAuditSmsPhone(database, estimate, allowedDigits) {
  const estimateIds = await resolveDeliveryEstimateIds(database, estimate);
  if (!estimateIds.length) return null;
  const query = database('messaging_audit_log as mal')
    .join('sms_log as sl', 'sl.twilio_sid', 'mal.provider_message_id')
    .whereIn('mal.estimate_id', estimateIds)
    .where({ 'mal.channel': 'sms', 'sl.direction': 'outbound' })
    .whereIn('sl.message_type', ESTIMATE_SMS_TEMPLATE_TYPES)
    .whereNotNull('mal.provider_message_id');
  excludeUnresolvedSendReservations(query, 'sl');
  excludeFailedSms(query, 'sl.status');
  filterAllowedFromPhone(query, 'sl.from_phone', allowedDigits);
  const row = await query
    .orderByRaw('COALESCE(mal.sent_at, sl.created_at) DESC')
    .first('sl.from_phone');
  return row?.from_phone || null;
}

function parseWebsiteLinkProviderMessageId(estimate) {
  let data = estimate?.estimate_data;
  if (typeof data === 'string') {
    try { data = JSON.parse(data); } catch { data = null; }
  }
  const sid = data?.websiteLinkText?.providerMessageId;
  return typeof sid === 'string' && sid.trim() ? sid.trim() : null;
}

async function findWebsiteLinkSmsPhone(database, estimate, allowedDigits) {
  const providerMessageId = parseWebsiteLinkProviderMessageId(estimate);
  if (!providerMessageId) return null;
  const query = database('sms_log')
    .modify(excludeUnresolvedSendReservations)
    .where({ twilio_sid: providerMessageId, direction: 'outbound' });
  excludeFailedSms(query, 'status');
  filterAllowedFromPhone(query, 'from_phone', allowedDigits);
  const row = await query
    .orderBy('created_at', 'desc')
    .first('from_phone');
  return row?.from_phone || null;
}

async function findCustomerHomeLine(database, customerId) {
  if (!customerId) return null;
  const cust = await database('customers').where({ id: customerId }).first(
    'address_line1', 'address_line2', 'city', 'zip', 'latitude', 'longitude',
    'home_line_location_id', 'home_line_address_key', 'home_line_source',
  );
  return cust ? require('./home-line').homeLineCallerId(cust) : null;
}

async function resolveEstimateContactPhone(estimate, { database = db } = {}) {
  const TWILIO_NUMBERS = require('../config/twilio-numbers');
  const main = TWILIO_NUMBERS.mainLine.number;
  const allowed = allowedOfficeLines(TWILIO_NUMBERS);
  const allowedDigits = allowedOfficeDigitVariants(allowed);
  const pick = (candidate) => {
    const matched = normalizeAllowedLine(candidate, allowed);
    return matched ? { smsPhone: matched, smsPhoneDisplay: formatUsPhoneDisplay(matched) } : null;
  };
  try {
    const byEstimate = pick(await findEstimateAuditSmsPhone(database, estimate, allowedDigits));
    if (byEstimate) return byEstimate;
  } catch (err) {
    logger.warn(`[estimate-contact-phone] audit SMS lookup failed: ${err.message}`);
  }
  try {
    const byWebsiteLink = pick(await findWebsiteLinkSmsPhone(database, estimate, allowedDigits));
    if (byWebsiteLink) return byWebsiteLink;
  } catch (err) {
    logger.warn(`[estimate-contact-phone] website link SMS lookup failed: ${err.message}`);
  }
  try {
    const byHomeLine = pick(await findCustomerHomeLine(database, estimate?.customer_id));
    if (byHomeLine) return byHomeLine;
  } catch (err) {
    logger.warn(`[estimate-contact-phone] home-line lookup failed: ${err.message}`);
  }
  return { smsPhone: main, smsPhoneDisplay: formatUsPhoneDisplay(main) };
}

module.exports = {
  ESTIMATE_SMS_TEMPLATE_TYPES,
  FAILED_SMS_STATUSES,
  resolveEstimateContactPhone,
  estimateReferenceCode,
  formatUsPhoneDisplay,
};
