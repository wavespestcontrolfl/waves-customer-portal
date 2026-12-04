'use strict';

/**
 * Cold website / hub inbound SMS -> tracked lead (owner ruling 2026-12-03,
 * narrowing the 2026-09-08 unknown-sender rule for hub SMS lines).
 *
 * When an unknown number (no matched customer) sends a real inbound text to a
 * hub-owned SMS line (main line, office lines, wavespestcontrol.com web-only
 * or city lines, Waves GBP profile lines, or paid Google/Facebook lines), we
 * record one deduplicated `leads` row (`first_contact_channel: 'sms'`,
 * `customer_id: null`) and stamp its `ad_service_attribution` funnel row.
 *
 * Hard invariants:
 *   - NEVER creates a `customers` or `customer_accounts` row.
 *   - NEVER sends any customer SMS/email/call (nights stay quiet).
 *   - NEVER runs for spoke domains, van wrap, tech lines, AI chat line, staff
 *     numbers, internal Waves lines, reactions, or courtesy-only replies.
 *   - Deduplicates against ANY existing open unconverted lead on the same full
 *     phone identity under a per-phone transaction advisory lock so repeat
 *     texts or concurrent form/call leads never mint duplicate lead rows.
 */

const db = require('../models/db');
const logger = require('./logger');
const TWILIO_NUMBERS = require('../config/twilio-numbers');
const { hubReplyConversationLines } = require('./home-line');
const { OPEN_LEAD_STATUSES } = require('./lead-statuses');
const { phoneMatchDigits, phoneIdentityKey } = require('../utils/phone');

const LEAD_TYPE = 'sms_inbound';
const FIRST_CONTACT_CHANNEL = 'sms';

function isHubSmsLeadLine(toPhone) {
  if (!toPhone) return false;
  const toKey = phoneIdentityKey(toPhone);
  if (!toKey) return false;
  return hubReplyConversationLines(TWILIO_NUMBERS).some((n) => phoneIdentityKey(n) === toKey);
}

function cleanSnippet(body, mediaCount = 0) {
  const text = String(body || '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (text) return text.slice(0, 240);
  if (mediaCount > 0) return `Sent ${mediaCount} photo${mediaCount === 1 ? '' : 's'}`;
  return '';
}

function normalizePhoneForStorage(raw) {
  const [full] = phoneMatchDigits(String(raw || ''));
  return full ? `+${full}` : String(raw || '').trim();
}

/**
 * Identity resolver registered in server/config/lead-writer-registry.js.
 * Finds any open, unconverted, non-deleted lead matching the sender's full
 * phone identity (never bare last-10 across country codes).
 */
async function findOpenSmsLeadByPhone(conn, fromPhone) {
  const digits = phoneMatchDigits(fromPhone);
  if (!digits.length) return null;
  const row = await conn('leads')
    .whereNull('deleted_at')
    .whereNull('converted_at')
    .whereIn('status', OPEN_LEAD_STATUSES)
    .whereRaw("regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g') = ANY (?::text[])", [digits])
    .orderBy('created_at', 'desc')
    .first('id');
  return row || null;
}

/**
 * Resolve `lead_sources.id` for the inbound hub Twilio number: exact
 * `twilio_phone_number` match first, then fallback by canonical source key.
 */
async function resolveSmsLeadSourceId(conn, toPhone) {
  const last10 = String(toPhone || '').replace(/\D/g, '').slice(-10);
  if (last10.length === 10) {
    const byNumber = await conn('lead_sources')
      .whereNotNull('twilio_phone_number')
      .whereRaw("RIGHT(regexp_replace(COALESCE(twilio_phone_number, ''), '[^0-9]', '', 'g'), 10) = ?", [last10])
      .orderBy('is_active', 'desc')
      .orderBy('created_at', 'asc')
      .first('id');
    if (byNumber?.id) return byNumber.id;
  }

  const info = TWILIO_NUMBERS.getLeadSourceFromNumber(toPhone);
  if (!info || info.source === 'unknown') return null;

  if (info.source === 'google_business' && info.area) {
    const gbp = await conn('lead_sources')
      .where('name', `GBP — ${info.area}`)
      .first('id');
    if (gbp?.id) return gbp.id;
  }
  if (info.source === 'waves_website') {
    const mainSite = await conn('lead_sources')
      .where('name', 'Main Site (wavespestcontrol.com)')
      .first('id');
    if (mainSite?.id) return mainSite.id;
  }
  const byType = await conn('lead_sources')
    .where('source_type', info.source)
    .orderBy('is_active', 'desc')
    .orderBy('created_at', 'asc')
    .first('id');
  return byType?.id || null;
}

function evaluateEligibility({
  customer, staffSender, smsReaction, courtesyOnly, isAiNumber,
  fromPhone, toPhone, body, mediaCount, database,
}) {
  if (customer?.id || staffSender || smsReaction || courtesyOnly || isAiNumber) {
    return { ok: false, skipped: 'not_eligible' };
  }
  if (!fromPhone || !toPhone || TWILIO_NUMBERS.isInternalNumber(fromPhone)) {
    return { ok: false, skipped: 'internal_or_missing_phone' };
  }
  if (!isHubSmsLeadLine(toPhone)) {
    return { ok: false, skipped: 'non_hub_line' };
  }
  const snippet = cleanSnippet(body, mediaCount);
  if (!snippet) return { ok: false, skipped: 'empty' };
  const phoneKey = phoneIdentityKey(fromPhone);
  if (!phoneKey) return { ok: false, skipped: 'invalid_phone' };
  if (typeof database.transaction !== 'function') {
    return { ok: false, skipped: 'no_transaction' };
  }
  return { ok: true, snippet, phoneKey };
}

/**
 * Record a tracked `leads` row for an unknown number texting a hub SMS line.
 * Never throws into the webhook caller; never sends any customer message.
 */
async function captureHubInboundSmsLead(params = {}) {
  const {
    fromPhone, toPhone, mediaCount = 0, messageSid = null,
    smsLogId = null, smsLogEntry = null, numberConfig = null, database = db,
  } = params;
  const resolvedSmsLogId = smsLogId ?? smsLogEntry?.id ?? null;
  const check = evaluateEligibility({ ...params, mediaCount, database });
  if (!check.ok) return { created: false, skipped: check.skipped };

  const lineInfo = numberConfig || TWILIO_NUMBERS.findByNumber(toPhone) || {};
  const sourceInfo = TWILIO_NUMBERS.getLeadSourceFromNumber(toPhone);
  const lineLabel = lineInfo.label || toPhone;
  const storagePhone = normalizePhoneForStorage(fromPhone);
  const summary = `Inbound text to ${lineLabel}: "${check.snippet}"`;

  try {
    return await database.transaction(async (trx) => {
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`sms_inbound_lead:${check.phoneKey}`]);

      const existing = await findOpenSmsLeadByPhone(trx, storagePhone);
      if (existing?.id) {
        return { created: false, reused: true, leadId: existing.id };
      }

      const leadSourceId = await resolveSmsLeadSourceId(trx, toPhone);
      const [lead] = await trx('leads').insert({
        phone: storagePhone,
        customer_id: null,
        lead_source_id: leadSourceId,
        lead_type: LEAD_TYPE,
        first_contact_at: new Date(),
        first_contact_channel: FIRST_CONTACT_CHANNEL,
        twilio_message_sid: messageSid || null,
        status: 'new',
        is_residential: true,
        transcript_summary: summary,
        extracted_data: JSON.stringify({
          source: LEAD_TYPE,
          to_phone: toPhone,
          line_label: lineLabel,
          source_channel: sourceInfo?.source || 'unknown',
          twilio_sid: messageSid || null,
          sms_log_id: resolvedSmsLogId,
          media_count: mediaCount,
          customer_messaged: false,
        }),
      }).returning('*');

      const { stampLeadFunnelRow } = require('./lead-funnel-bridge');
      await stampLeadFunnelRow(trx, lead, { rethrow: false });
      return { created: true, leadId: lead?.id || null, leadSourceId };
    });
  } catch (err) {
    logger.warn(`[sms-inbound-lead] capture failed: ${err.message}`);
    return { created: false, skipped: 'error' };
  }
}

module.exports = {
  LEAD_TYPE,
  FIRST_CONTACT_CHANNEL,
  isHubSmsLeadLine,
  findOpenSmsLeadByPhone,
  resolveSmsLeadSourceId,
  captureHubInboundSmsLead,
};
