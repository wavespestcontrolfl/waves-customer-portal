'use strict';

/**
 * Cold website / hub inbound SMS -> tracked lead (owner ruling 2026-12-03,
 * narrowing the 2026-09-08 unknown-sender rule for hub SMS lines).
 *
 * When an unknown number (no matched primary, secondary, or service-contact
 * customer) sends a real inbound text to a hub-owned SMS line (main line,
 * office lines, wavespestcontrol.com web-only or city lines, Waves GBP profile
 * lines, or paid Google/Facebook lines), we record one deduplicated `leads` row
 * (`first_contact_channel: 'sms'`, `customer_id: null`), persist display-safe
 * `source_evidence` when the destination number proves an acquisition channel,
 * and stamp its `ad_service_attribution` funnel row.
 *
 * Durability:
 *   - Eligible inbound rows stamp `sms_lead_capture_pending: true` atomically
 *     inside `sms_log.metadata` when the webhook persists the SMS.
 *   - Inline capture runs before Twilio's 200 ack and clears the flag in the
 *     same transaction as the lead insert/reuse.
 *   - Any crash or transient DB failure leaves the flag true for the 5-minute
 *     `retryPendingHubSmsLeads` sweep to recover idempotently.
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

const SOURCE_EVIDENCE_BY_TYPE = {
  facebook: {
    kind: 'meta_ads',
    label: 'Meta Ads',
    defaultBasis: 'Meta Ads tracking line',
    detail: 'The inbound text arrived on the dedicated Meta Ads tracking number.',
  },
  google_ads: {
    kind: 'google_ads',
    label: 'Google Ads',
    defaultBasis: 'Google Ads tracking line',
    detail: 'The inbound text arrived on the dedicated Google Ads tracking number.',
  },
  google_lsa: {
    kind: 'google_ads',
    label: 'Google Ads',
    defaultBasis: 'Google Local Services line',
    detail: 'The inbound text arrived on the dedicated Google Local Services tracking number.',
  },
  gbp: {
    kind: 'google_business',
    label: 'Google Business Profile',
    defaultBasis: 'GBP tracking line',
    detail: 'The inbound text arrived on the dedicated Google Business Profile number.',
  },
  main_site: {
    kind: 'website',
    label: 'Website',
    defaultBasis: 'Main website SMS line',
    detail: 'The inbound text arrived on a dedicated wavespestcontrol.com SMS number.',
  },
};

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
 * Preserves country prefixes where domestic and international identities can
 * collide (10-digit numbers), while still reusing international leads stored
 * without a leading '+' (e.g. 12-digit UK 442079460958 vs +442079460958).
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

  if (!isInternational) {
    query.whereRaw("(BTRIM(COALESCE(phone, '')) NOT LIKE '+%' OR BTRIM(COALESCE(phone, '')) LIKE '+1%')");
  } else if (digits[0].length === 10) {
    query.whereRaw("BTRIM(COALESCE(phone, '')) LIKE '+%'");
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
  staffSender, smsReaction, courtesyOnly, isAiNumber, solicitationEnforced,
}) {
  return Boolean(
    customer?.id
    || knownCallerRecord
    || knownCallerLookupFailed
    || staffSender
    || smsReaction
    || courtesyOnly
    || isAiNumber
    || solicitationEnforced,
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
  if (database && typeof database.transaction !== 'function') return { ok: false, skipped: 'no_transaction' };
  return { ok: true, snippet, phoneKey };
}

/**
 * Returns durable metadata fields to stamp atomically onto `sms_log.metadata`
 * when the webhook persists an eligible inbound SMS, so a crash or transient
 * DB failure during inline lead capture can be retried idempotently.
 */
function hubSmsLeadPendingMetadata(params = {}) {
  const check = evaluateEligibility({ ...params, database: null });
  return check.ok ? { sms_lead_capture_pending: true } : {};
}

function buildSourceEvidence({ sharedLine, sourceType, lineLabel }) {
  if (sharedLine || !sourceType) return null;
  const spec = SOURCE_EVIDENCE_BY_TYPE[String(sourceType).toLowerCase()];
  if (!spec) return null;
  return {
    kind: spec.kind,
    label: spec.label,
    basis: lineLabel || spec.defaultBasis,
    detail: spec.detail,
  };
}

function isDedicatedPaidSource(sourceType) {
  if (!sourceType) return false;
  const { attributionForSourceType } = require('./ads/call-attribution');
  return attributionForSourceType(sourceType)?.isPaid === true;
}

function buildLeadInsertPayload({
  storagePhone, leadSourceId, sourceType, messageSid, summary,
  toPhone, lineLabel, sharedLine, sourceChannel, resolvedSmsLogId, mediaCount,
}) {
  const sourceEvidence = buildSourceEvidence({ sharedLine, sourceType, lineLabel });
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
      ...(sourceEvidence ? { source_evidence: sourceEvidence } : {}),
      twilio_sid: messageSid || null,
      sms_log_id: resolvedSmsLogId,
      media_count: mediaCount,
      customer_messaged: false,
    }),
  };
}

async function clearPendingSmsLogFlag(conn, smsLogId) {
  if (!smsLogId || typeof conn !== 'function') return;
  const q = conn('sms_log');
  if (!q || typeof q.where !== 'function' || typeof q.update !== 'function') return;
  await q.where({ id: smsLogId }).update({
    metadata: conn.raw("COALESCE(metadata, '{}'::jsonb) || '{\"sms_lead_capture_pending\":false}'::jsonb"),
  });
}

async function insertOrReuseLeadInTx(trx, ctx) {
  await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`sms_inbound_lead:${ctx.phoneKey}`]);

  const existing = await findOpenSmsLeadByPhone(trx, ctx.storagePhone);
  if (existing?.id) {
    await clearPendingSmsLogFlag(trx, ctx.resolvedSmsLogId);
    return { created: false, reused: true, leadId: existing.id };
  }

  const resolvedSource = await resolveSmsLeadSource(trx, ctx.toPhone);
  const leadSourceId = resolvedSource ? resolvedSource.id : null;
  const sourceType = resolvedSource ? resolvedSource.sourceType : null;
  const [lead] = await trx('leads').insert(buildLeadInsertPayload({
    ...ctx, leadSourceId, sourceType,
  })).returning('*');

  await clearPendingSmsLogFlag(trx, ctx.resolvedSmsLogId);
  return { created: true, lead, leadId: lead?.id || null, leadSourceId, sourceType };
}

function buildCaptureContext(params, check) {
  const {
    fromPhone, toPhone, mediaCount = 0, messageSid = null,
    smsLogId = null, smsLogEntry = null, numberConfig = null,
  } = params;
  const sharedLine = isSharedOfficeOrMainLine(toPhone);
  const lineInfo = numberConfig || TWILIO_NUMBERS.findByNumber(toPhone) || {};
  const registrySource = sharedLine ? null : TWILIO_NUMBERS.getLeadSourceFromNumber(toPhone);
  const lineLabel = lineInfo.label || toPhone;
  return {
    phoneKey: check.phoneKey,
    storagePhone: normalizePhoneForStorage(fromPhone),
    toPhone,
    lineLabel,
    sharedLine,
    sourceChannel: registrySource ? registrySource.source : 'unknown',
    messageSid,
    resolvedSmsLogId: smsLogId ?? smsLogEntry?.id ?? null,
    mediaCount,
    summary: `Inbound text to ${lineLabel}: "${check.snippet}"`,
  };
}

/**
 * Record a tracked `leads` row for an unknown number texting a hub SMS line.
 * Never throws into the webhook caller; never logs phone/body PII on errors;
 * never sends any customer message.
 */
async function captureHubInboundSmsLead(params = {}) {
  const database = params.database || db;
  const mediaCount = params.mediaCount || 0;
  const check = evaluateEligibility({ ...params, mediaCount, database });
  if (!check.ok) return { created: false, skipped: check.skipped };

  const ctx = buildCaptureContext({ ...params, mediaCount }, check);
  try {
    const txResult = await database.transaction((trx) => insertOrReuseLeadInTx(trx, ctx));
    if (txResult.created && txResult.lead && txResult.leadSourceId) {
      const { stampLeadFunnelRow } = require('./lead-funnel-bridge');
      await stampLeadFunnelRow(database, txResult.lead, {
        paidEvidence: !ctx.sharedLine && isDedicatedPaidSource(txResult.sourceType),
        rethrow: false,
      });
    }
    return txResult.created
      ? { created: true, leadId: txResult.leadId, leadSourceId: txResult.leadSourceId }
      : txResult;
  } catch (err) {
    logger.warn(`[sms-inbound-lead] capture failed (code=${err?.code || 'unknown'}, smsLogId=${ctx.resolvedSmsLogId ?? 'none'})`);
    return { created: false, skipped: 'error' };
  }
}

function parsePendingMediaCount(metadata) {
  let obj = metadata;
  if (typeof obj === 'string') {
    try { obj = JSON.parse(obj); } catch { obj = null; }
  }
  return Array.isArray(obj?.media) ? obj.media.length : 0;
}

/**
 * Idempotent recovery sweep for inbound `sms_log` rows stamped with
 * `metadata.sms_lead_capture_pending = true` whose inline webhook capture
 * failed transiently or was interrupted by a deploy/restart.
 */
async function retryPendingHubSmsLeads({ database = db, limit = 25 } = {}) {
  const stats = { checked: 0, created: 0, reused: 0, cleared: 0, failed: 0 };
  const rows = await database('sms_log')
    .where({ direction: 'inbound' })
    .whereNull('customer_id')
    .whereRaw("(metadata->>'sms_lead_capture_pending') = 'true'")
    .whereRaw("created_at >= NOW() - INTERVAL '7 days'")
    .orderBy('created_at', 'asc')
    .limit(limit)
    .select('id', 'from_phone', 'to_phone', 'message_body', 'twilio_sid', 'metadata');

  const { findKnownCallerCustomer } = require('../utils/known-caller-phone');
  for (const row of rows || []) {
    stats.checked += 1;
    let knownCallerRecord = null;
    try {
      knownCallerRecord = await findKnownCallerCustomer(database, row.from_phone);
    } catch {
      stats.failed += 1;
      continue;
    }
    const result = await captureHubInboundSmsLead({
      knownCallerRecord,
      fromPhone: row.from_phone,
      toPhone: row.to_phone,
      body: row.message_body,
      mediaCount: parsePendingMediaCount(row.metadata),
      messageSid: row.twilio_sid,
      smsLogId: row.id,
      database,
    });
    if (result.created) {
      stats.created += 1;
    } else if (result.reused) {
      stats.reused += 1;
    } else if (result.skipped === 'error') {
      stats.failed += 1;
    } else {
      await clearPendingSmsLogFlag(database, row.id).catch(() => {});
      stats.cleared += 1;
    }
  }
  return stats;
}

function schedulePendingHubSmsLeadSweep({ cron, runExclusive, logger: log = logger }) {
  cron.schedule('*/5 * * * *', async () => {
    try {
      await runExclusive('hub-sms-inbound-lead-retry', () => retryPendingHubSmsLeads());
    } catch (err) {
      log.error(`[sms-inbound-lead] retry sweep failed (code=${err?.code || 'unknown'})`);
    }
  }, { timezone: 'America/New_York' });
}

module.exports = {
  LEAD_TYPE,
  FIRST_CONTACT_CHANNEL,
  isHubSmsLeadLine,
  isSharedOfficeOrMainLine,
  isStandaloneCarrierCommand,
  hubSmsLeadPendingMetadata,
  buildSourceEvidence,
  findOpenSmsLeadByPhone,
  resolveSmsLeadSource,
  resolveSmsLeadSourceId,
  captureHubInboundSmsLead,
  retryPendingHubSmsLeads,
  schedulePendingHubSmsLeadSweep,
};
