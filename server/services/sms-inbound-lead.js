'use strict';

/**
 * Cold website / hub inbound SMS -> tracked lead (owner ruling 2026-12-03,
 * narrowing the 2026-09-08 unknown-sender rule for hub SMS lines).
 *
 * When an unknown number (no matched primary, secondary, or service-contact
 * customer) sends a real inbound text to a hub-owned SMS line (main line,
 * office lines, wavespestcontrol.com web-only or city lines, Waves GBP profile
 * lines, or paid Google/Facebook lines), we record one deduplicated `leads` row
 * (`first_contact_channel: 'sms'`, `customer_id: null`) and stamp its
 * `ad_service_attribution` funnel row when the destination number proves an
 * acquisition channel.
 *
 * Hard invariants:
 *   - NEVER creates a `customers` or `customer_accounts` row.
 *   - NEVER sends any customer SMS/email/call (nights stay quiet).
 *   - NEVER runs for known secondary/service-contact phones (or failed caller
 *     lookups), standalone carrier commands (STOP/HELP/START — bare YES replies
 *     remain eligible), spoke domains, van wrap, tech lines, AI chat line, staff
 *     numbers, internal Waves lines, reactions, or courtesy-only replies.
 *   - Shared office and main numbers (sharedLineNumbers) keep `lead_source_id`
 *     null so invoices/citations never falsely credit `waves_website`; the
 *     destination number is retained in `extracted_data.to_phone`.
 *   - Phone deduplication preserves explicit country prefixes so a 10-digit
 *     international number never collides with a bare domestic number.
 *   - Serializes concurrent inbound SMS webhook deliveries and Twilio retries
 *     under a per-phone transaction advisory lock and reuses any already-
 *     committed open unconverted lead on the same canonical phone identity
 *     (cross-writer concurrency locking across form/call writers is tracked in
 *     #3137).
 */

const db = require('../models/db');
const logger = require('./logger');
const TWILIO_NUMBERS = require('../config/twilio-numbers');
const { sharedLineNumbers } = require('../config/shared-phone-lines');
const { hubReplyConversationLines } = require('./home-line');
const { OPEN_LEAD_STATUSES } = require('./lead-statuses');
const { detectSmsOptCommand, detectHelp } = require('./messaging/opt-out-detector');
const { phoneMatchDigits, phoneIdentityKey } = require('../utils/phone');

const LEAD_TYPE = 'sms_inbound';
const FIRST_CONTACT_CHANNEL = 'sms';

function isHubSmsLeadLine(toPhone) {
  const toKey = toPhone ? phoneIdentityKey(toPhone) : null;
  if (!toKey) return false;
  return hubReplyConversationLines(TWILIO_NUMBERS).some((n) => phoneIdentityKey(n) === toKey);
}

function isSharedOfficeOrMainLine(toPhone) {
  const toKey = toPhone ? phoneIdentityKey(toPhone) : null;
  if (!toKey) return false;
  return sharedLineNumbers(TWILIO_NUMBERS).some((n) => phoneIdentityKey(n) === toKey);
}

function isStandaloneCarrierCommand(body, { complianceCommand = false, bareYesReply = false } = {}) {
  if (complianceCommand) return true;
  if (!body) return false;
  if (detectHelp(body).help) return true;
  const parsed = detectSmsOptCommand(body);
  if (!parsed?.action) return false;
  return !(bareYesReply && parsed.action === 'opt_in' && parsed.sourceKeyword === 'YES');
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
 * Finds any open, unconverted, non-deleted lead matching the sender's
 * canonical phone identity while preserving explicit country prefixes (a
 * 10-digit international number like +4412345678 never matches bare domestic
 * 4412345678).
 */
async function findOpenSmsLeadByPhone(conn, fromPhone) {
  const targetKey = phoneIdentityKey(fromPhone);
  const digits = phoneMatchDigits(fromPhone);
  if (!targetKey || !digits.length) return null;

  const isInternational = targetKey.startsWith('+');
  const query = conn('leads')
    .whereNull('deleted_at')
    .whereNull('converted_at')
    .whereIn('status', OPEN_LEAD_STATUSES)
    .whereRaw("regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g') = ANY (?::text[])", [digits]);

  if (isInternational) {
    query.whereRaw("BTRIM(COALESCE(phone, '')) LIKE '+%'");
  } else {
    query.whereRaw("(BTRIM(COALESCE(phone, '')) NOT LIKE '+%' OR BTRIM(COALESCE(phone, '')) LIKE '+1%')");
  }

  const rows = await query.orderBy('created_at', 'desc').limit(10).select('id', 'phone');
  if (!Array.isArray(rows) || !rows.length) return null;
  const matched = rows.find((row) => row && phoneIdentityKey(row.phone) === targetKey);
  return matched ? { id: matched.id } : null;
}

function toSourceResult(row) {
  return row && row.id ? { id: row.id, sourceType: row.source_type || null } : null;
}

async function lookupLeadSourceByNumber(conn, toPhone) {
  const last10 = String(toPhone || '').replace(/\D/g, '').slice(-10);
  if (last10.length !== 10) return null;
  const row = await conn('lead_sources')
    .whereNotNull('twilio_phone_number')
    .whereRaw("RIGHT(regexp_replace(COALESCE(twilio_phone_number, ''), '[^0-9]', '', 'g'), 10) = ?", [last10])
    .orderBy('is_active', 'desc')
    .orderBy('created_at', 'asc')
    .first('id', 'source_type');
  return toSourceResult(row);
}

async function lookupLeadSourceByRegistry(conn, toPhone) {
  const info = TWILIO_NUMBERS.getLeadSourceFromNumber(toPhone);
  if (!info || info.source === 'unknown') return null;

  const namedTarget = info.source === 'google_business' && info.area
    ? `GBP — ${info.area}`
    : (info.source === 'waves_website' ? 'Main Site (wavespestcontrol.com)' : null);
  if (namedTarget) {
    const named = await conn('lead_sources').where('name', namedTarget).first('id', 'source_type');
    if (named?.id) return toSourceResult(named);
  }
  const byType = await conn('lead_sources')
    .where('source_type', info.source)
    .orderBy('is_active', 'desc')
    .orderBy('created_at', 'asc')
    .first('id', 'source_type');
  return toSourceResult(byType);
}

/**
 * Resolve `{ id, sourceType }` from `lead_sources` for a dedicated (non-shared)
 * inbound hub Twilio number. Shared office/main lines always return null so
 * they never credit an acquisition channel without evidence.
 */
async function resolveSmsLeadSource(conn, toPhone) {
  if (isSharedOfficeOrMainLine(toPhone)) return null;
  return (await lookupLeadSourceByNumber(conn, toPhone))
    || (await lookupLeadSourceByRegistry(conn, toPhone));
}

async function resolveSmsLeadSourceId(conn, toPhone) {
  const found = await resolveSmsLeadSource(conn, toPhone);
  return found ? found.id : null;
}

function isKnownSenderOrBlockedFlag({
  customer, knownCallerRecord, knownCallerLookupFailed,
  staffSender, smsReaction, courtesyOnly, isAiNumber,
}) {
  return Boolean(
    customer?.id
    || knownCallerRecord
    || knownCallerLookupFailed
    || staffSender
    || smsReaction
    || courtesyOnly
    || isAiNumber,
  );
}

function evaluateEligibility(params) {
  const { fromPhone, toPhone, body, mediaCount, database, complianceCommand, bareYesReply } = params;
  if (isKnownSenderOrBlockedFlag(params)) return { ok: false, skipped: 'not_eligible' };
  if (isStandaloneCarrierCommand(body, { complianceCommand, bareYesReply })) return { ok: false, skipped: 'carrier_command' };
  if (!fromPhone || !toPhone || TWILIO_NUMBERS.isInternalNumber(fromPhone)) return { ok: false, skipped: 'internal_or_missing_phone' };
  if (!isHubSmsLeadLine(toPhone)) return { ok: false, skipped: 'non_hub_line' };
  const snippet = cleanSnippet(body, mediaCount);
  if (!snippet) return { ok: false, skipped: 'empty' };
  const phoneKey = phoneIdentityKey(fromPhone);
  if (!phoneKey) return { ok: false, skipped: 'invalid_phone' };
  if (typeof database.transaction !== 'function') return { ok: false, skipped: 'no_transaction' };
  return { ok: true, snippet, phoneKey };
}

function isDedicatedPaidSource(sourceType) {
  if (!sourceType) return false;
  const { attributionForSourceType } = require('./ads/call-attribution');
  return attributionForSourceType(sourceType)?.isPaid === true;
}

function buildLeadInsertPayload({
  storagePhone, leadSourceId, messageSid, summary,
  toPhone, lineLabel, sharedLine, sourceChannel, resolvedSmsLogId, mediaCount,
}) {
  return {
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
      shared_line: sharedLine,
      source_channel: sourceChannel,
      twilio_sid: messageSid || null,
      sms_log_id: resolvedSmsLogId,
      media_count: mediaCount,
      customer_messaged: false,
    }),
  };
}

/**
 * Record a tracked `leads` row for an unknown number texting a hub SMS line.
 * Never throws into the webhook caller; never logs phone/body PII on errors;
 * never sends any customer message.
 */
async function captureHubInboundSmsLead(params = {}) {
  const {
    fromPhone, toPhone, mediaCount = 0, messageSid = null,
    smsLogId = null, smsLogEntry = null, numberConfig = null, database = db,
  } = params;
  const resolvedSmsLogId = smsLogId ?? smsLogEntry?.id ?? null;
  const check = evaluateEligibility({ ...params, mediaCount, database });
  if (!check.ok) return { created: false, skipped: check.skipped };

  const sharedLine = isSharedOfficeOrMainLine(toPhone);
  const lineInfo = numberConfig || TWILIO_NUMBERS.findByNumber(toPhone) || {};
  const sourceChannel = sharedLine ? 'unknown' : (TWILIO_NUMBERS.getLeadSourceFromNumber(toPhone)?.source || 'unknown');
  const lineLabel = lineInfo.label || toPhone;
  const storagePhone = normalizePhoneForStorage(fromPhone);
  const summary = `Inbound text to ${lineLabel}: "${check.snippet}"`;

  try {
    const txResult = await database.transaction(async (trx) => {
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`sms_inbound_lead:${check.phoneKey}`]);

      const existing = await findOpenSmsLeadByPhone(trx, storagePhone);
      if (existing?.id) return { created: false, reused: true, leadId: existing.id };

      const resolvedSource = await resolveSmsLeadSource(trx, toPhone);
      const leadSourceId = resolvedSource ? resolvedSource.id : null;
      const [lead] = await trx('leads').insert(buildLeadInsertPayload({
        storagePhone, leadSourceId, messageSid, summary,
        toPhone, lineLabel, sharedLine, sourceChannel, resolvedSmsLogId, mediaCount,
      })).returning('*');

      return { created: true, lead, leadId: lead?.id || null, leadSourceId, sourceType: resolvedSource?.sourceType || null };
    });

    if (txResult.created && txResult.lead && txResult.leadSourceId) {
      const { stampLeadFunnelRow } = require('./lead-funnel-bridge');
      await stampLeadFunnelRow(database, txResult.lead, {
        paidEvidence: !sharedLine && isDedicatedPaidSource(txResult.sourceType),
        rethrow: false,
      });
    }

    return txResult.created
      ? { created: true, leadId: txResult.leadId, leadSourceId: txResult.leadSourceId }
      : txResult;
  } catch (err) {
    logger.warn(`[sms-inbound-lead] capture failed (code=${err?.code || 'unknown'}, smsLogId=${resolvedSmsLogId ?? 'none'})`);
    return { created: false, skipped: 'error' };
  }
}

module.exports = {
  LEAD_TYPE,
  FIRST_CONTACT_CHANNEL,
  isHubSmsLeadLine,
  isSharedOfficeOrMainLine,
  isStandaloneCarrierCommand,
  findOpenSmsLeadByPhone,
  resolveSmsLeadSource,
  resolveSmsLeadSourceId,
  captureHubInboundSmsLead,
};
