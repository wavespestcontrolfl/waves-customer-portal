/**
 * Lead call-reply ring (owner 2026-10-24; upgraded 2026-12-14 "ok do your rec").
 *
 * Owner 2026-10-24: "if a customer text back CALL, lets ring my cell, like
 * we had before". Our lead text says "Reply CALL and we'll call you
 * shortly, or TEXT to handle it right here." A lead who answers it with a
 * bare CALL between 8 AM and 8 PM ET rings staff from the lead-alert line
 * with the press-1 bridge.
 *
 * Under GATE_LEAD_CALL_FALLBACK (dark by default, owner 2026-12-14), strictly
 * for immediate bare CALL replies (never booked callbacks via scheduler):
 *   1. During weekday office hours (Mon-Fri 8:00 AM-5:00 PM ET), ring Virginia
 *      first (from WAVES_CSR_NUMBER_MAP / VIRGINIA_PHONE, 18 s timeout).
 *   2. If Virginia does not press 1, atomically claim the cascade and insert
 *      Adam's child call_log row in one transaction, then ring Adam (20 s).
 *   3. If the final staff ring ends without press 1, raise one "Missed call
 *      request" bell AND send one 1-segment GSM-7 fallback text (8 AM-8 PM ET,
 *      idempotent per root ring row, serialized inside withSmsConsentLock, and
 *      capped at <=3 automated outbound texts to that phone in 24 h).
 */
const db = require('../models/db');
const logger = require('./logger');
const featureGates = require('../config/feature-gates');
const { parseCallTextReply } = require('./sms-service-intent');
const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
const { etParts } = require('../utils/datetime-et');
const { isValidNanpNumber } = require('../utils/phone');
const { gsmSafeName, normalizeGsmPunctuation } = require('./messaging/gsm-normalize');
const { countSegments } = require('./messaging/segment-counter');
const { isRealProviderSend } = require('./sms-auto-send');
const { withSmsConsentLock } = require('../utils/customer-comms-lock');
const { getEffectivePausedForwardNumbers, isForwardNumberPaused } = require('./staff-call-ring');

const SOURCE = 'lead-call-reply-ring';
const DEFAULT_ADAM_CELL = '+19415993489';
const RING_TIMEOUT_SECONDS = 20;
const VIRGINIA_RING_TIMEOUT_SECONDS = 18;
const LEAD_TEXT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const ONE_RING_WINDOW_MS = 24 * 60 * 60 * 1000;
const RECENT_CALL_WINDOW_MS = 10 * 60 * 1000;
const AUTO_SMS_CAP_24H = 3;
const MAX_FALLBACK_SMS_CHARS = 155;
const FALLBACK_SMS_TYPE = 'lead_call_missed_fallback';
const UNCERTAIN_RING_CHECK_MS = 3 * 60 * 1000;
const RING_START_HOUR = 8;
const RING_END_HOUR = 20;
const VIRGINIA_START_HOUR = 8;
const VIRGINIA_END_HOUR = 17;
const REAL_CUSTOMER_STAGES = ['active_customer', 'won', 'at_risk'];

function isLeadCallFallbackLive() {
  return featureGates.leadCallFallbackLive() === true;
}

function phoneDigits(phone) {
  return String(phone || '').replace(/\D/g, '').slice(-10);
}

function normalizeUsE164(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  const ten = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
  const candidate = ten.length === 10 ? `+1${ten}` : '';
  return candidate && isValidNanpNumber(candidate) ? candidate : null;
}

function resolveAdamPhone(env = process.env) {
  return normalizeUsE164(env.ADAM_PHONE) || DEFAULT_ADAM_CELL;
}

function parseCsrMapForName(rawMap, targetName) {
  const wanted = String(targetName || '').trim().toLowerCase();
  const pairs = String(rawMap || '').split(',').map((p) => p.trim()).filter(Boolean);
  for (const pair of pairs) {
    const idx = pair.lastIndexOf(':');
    if (idx <= 0) continue;
    if (pair.slice(idx + 1).trim().toLowerCase() !== wanted) continue;
    const phone = normalizeUsE164(pair.slice(0, idx));
    if (phone) return phone;
  }
  return null;
}

function resolveVirginiaPhone(env = process.env) {
  const phone = parseCsrMapForName(env.WAVES_CSR_NUMBER_MAP, 'Virginia') || normalizeUsE164(env.VIRGINIA_PHONE);
  if (!phone) return null;
  return phoneDigits(phone) === phoneDigits(resolveAdamPhone(env)) ? null : phone;
}

function etHour(now) {
  return parseInt(now.toLocaleString('en-US', { hour: 'numeric', hour12: false, timeZone: 'America/New_York' }), 10) % 24;
}

function inRingHours(now = new Date()) {
  const hour = etHour(now);
  return hour >= RING_START_HOUR && hour < RING_END_HOUR;
}

function inVirginiaHours(now = new Date()) {
  const { hour, dayOfWeek } = etParts(now);
  return dayOfWeek >= 1 && dayOfWeek <= 5 && hour >= VIRGINIA_START_HOUR && hour < VIRGINIA_END_HOUR;
}

function pickInitialStaffTarget(now = new Date(), env = process.env, { allowVirginiaFallback = false, virginiaPaused = false, adamPaused = false } = {}) {
  const adamPhone = resolveAdamPhone(env);
  const virginiaPhone = resolveVirginiaPhone(env);
  if (allowVirginiaFallback && isLeadCallFallbackLive() && inVirginiaHours(now) && virginiaPhone && !virginiaPaused) {
    return {
      unavailable: false,
      bridgePhone: virginiaPhone,
      ringStage: 'virginia',
      fallbackPhone: adamPaused ? null : adamPhone,
      ringTimeoutSeconds: VIRGINIA_RING_TIMEOUT_SECONDS,
    };
  }
  if (adamPaused) {
    return { unavailable: true, bridgePhone: null, ringStage: 'adam', fallbackPhone: null, ringTimeoutSeconds: null };
  }
  return {
    unavailable: false,
    bridgePhone: adamPhone,
    ringStage: 'adam',
    fallbackPhone: null,
    ringTimeoutSeconds: RING_TIMEOUT_SECONDS,
  };
}

function displayName(customer) {
  return [customer?.first_name, customer?.last_name]
    .map((part) => String(part || '').trim())
    .filter(Boolean)
    .join(' ') || 'a lead';
}

function parseMeta(raw) {
  if (raw && typeof raw === 'object') return raw;
  try { return JSON.parse(raw || '{}') || {}; } catch { return {}; }
}

function errTag(err) {
  return String(err?.code || err?.name || 'error');
}

async function customerBlocker({ customer, digits, asOf }, conn = db) {
  if (!REAL_CUSTOMER_STAGES.includes(customer?.pipeline_stage)) return null;
  return (await reachedByCustomerQuoteText({ customerId: customer.id, digits, asOf }, conn)) ? null : 'existing_customer';
}

async function reachedByCustomerQuoteText({ customerId, digits, asOf }, conn = db) {
  if (!featureGates.isEnabled('currentCustomerQuoteText') || !customerId || String(digits || '').length !== 10) return false;
  const at = new Date(asOf);
  const read = (q) => q('current_customer_quote_texts')
    .where({ phone_digits: String(digits), customer_id: customerId })
    .whereRaw("COALESCE(twilio_sid, '') ~ '^(SM|MM)'")
    .where('claimed_at', '>=', new Date(at.getTime() - LEAD_TEXT_WINDOW_MS))
    .where('claimed_at', '<=', at)
    .first('id');
  try {
    const row = conn.isTransaction ? await conn.transaction((sp) => read(sp)) : await read(conn);
    return !!row;
  } catch (err) {
    logger.warn(`[lead-call-reply-ring] quote text check failed for customer ${customerId} (${errTag(err)})`);
    return false;
  }
}

async function leadTextBlocker({ customer, digits, now }, conn = db) {
  const notLead = await customerBlocker({ customer, digits, asOf: now }, conn);
  if (notLead) return notLead;

  const leadText = await conn('sms_log')
    .where({ direction: 'outbound' })
    .where('created_at', '>=', new Date(now.getTime() - LEAD_TEXT_WINDOW_MS))
    .whereRaw("RIGHT(regexp_replace(COALESCE(to_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [digits])
    .whereRaw("message_body ILIKE '%Reply CALL%'")
    .whereRaw("COALESCE(twilio_sid, '') ~ '^(SM|MM)'")
    .whereRaw("COALESCE(status, '') NOT IN ('failed', 'undelivered', 'canceled')")
    .modify(excludeUnresolvedSendReservations)
    .first('id');
  return leadText ? null : 'no_lead_text';
}

async function hasCompetingOutboundCall(digits, now, conn, { excludeCallLogId = null } = {}) {
  const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');
  const hit = await conn('call_log')
    .where({ direction: 'outbound' })
    .where('created_at', '>=', new Date(now.getTime() - RECENT_CALL_WINDOW_MS))
    .modify((qb) => whereNotSandboxCall(qb))
    .where(function toThisPhone() {
      this.whereRaw("RIGHT(regexp_replace(COALESCE(to_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [digits])
        .orWhereRaw("RIGHT(regexp_replace(COALESCE(metadata->>'leadPhone', ''), '[^0-9]', '', 'g'), 10) = ?", [digits]);
    })
    .modify((qb) => {
      if (!excludeCallLogId) return;
      qb.whereNot({ id: excludeCallLogId }).where(function activeOrBridged() {
        this.whereNotNull('bridged_at').orWhereRaw("COALESCE(status, '') NOT IN ('failed', 'canceled', 'no-answer', 'busy')");
      });
    })
    .first('id');
  return !!hit;
}

async function ringBlocker({ customer, digits, now }, conn) {
  const leadBlocker = await leadTextBlocker({ customer, digits, now }, conn);
  if (leadBlocker) return leadBlocker;

  const priorRing = await conn('call_log')
    .where({ source: SOURCE, direction: 'outbound' })
    .where('created_at', '>=', new Date(now.getTime() - ONE_RING_WINDOW_MS))
    .whereRaw("RIGHT(regexp_replace(COALESCE(to_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [digits])
    .first('id');
  if (priorRing) return 'rang_today';

  if (await hasCompetingOutboundCall(digits, now, conn)) return 'call_in_progress';

  return null;
}

async function newestLeadId(customerId, conn) {
  const lead = await conn('leads')
    .where({ customer_id: customerId })
    .whereNull('deleted_at')
    .orderBy('created_at', 'desc')
    .first('id');
  return lead?.id || null;
}

function bellSettled(result) {
  return !!(result && (result.id || result.deduped || result.suppressed));
}

const MISSED_BELL_RETRY_DELAYS_MS = [0, 2000, 10000];

async function raiseMissedBell({ customerId, name, firstName, leadId, callLogId, attemptKey = callLogId }, delaysMs = MISSED_BELL_RETRY_DELAYS_MS) {
  const { raiseAdminAlert } = require('./admin-alert-compose');
  const { fitAction } = require('./admin-alert-names');
  const spec = {
    area: 'Leads',
    action: fitAction('Leads', name, [
      (who) => `call ${who} back`,
      (who) => `call ${who}`,
    ]),
    why: `Missed call request: ${firstName} replied CALL to our lead text and nobody pressed 1.`,
    severity: 'needs-you',
    link: leadId ? `/admin/leads?lead=${leadId}` : `/admin/customers?customerId=${encodeURIComponent(customerId)}`,
    subject: leadId ? { type: 'lead', id: String(leadId) } : { type: 'customer', id: String(customerId) },
    doneWhen: 'lead_contacted',
    who: 'person',
    buttons: require('./alert-call-button').callButtons({ customerId }),
  };
  for (const delay of delaysMs) {
    if (delay) await new Promise((resolve) => { setTimeout(resolve, delay); });
    try {
      const result = await raiseAdminAlert('lead', spec, {
        bell: true,
        dedupeKey: `lead-call-reply-missed:${attemptKey}`,
        metadata: { leadId, customerId, callLogId },
      });
      if (bellSettled(result)) return true;
    } catch (err) {
      logger.warn(`[lead-call-reply-ring] missed bell try failed (${errTag(err)})`);
    }
  }
  logger.error(`[lead-call-reply-ring] missed bell not delivered for customer ${customerId} after ${delaysMs.length} tries`);
  return false;
}

function buildMissedFallbackBody(firstName, customerStage) {
  const isCustomer = REAL_CUSTOMER_STAGES.includes(customerStage);
  const rawName = firstName && firstName !== 'The lead' ? firstName : '';
  const name = gsmSafeName(rawName, 'there');
  const stopLine = isCustomer ? '' : ' Reply STOP to opt out.';
  const personalized = normalizeGsmPunctuation(
    `Hi ${name}, Waves here. We missed your call request right now. Reply TEXT to handle it here, or we'll call you back soon.${stopLine}`,
  );
  if (personalized.length <= MAX_FALLBACK_SMS_CHARS && countSegments(personalized).segmentCount <= 1) {
    return personalized;
  }
  return normalizeGsmPunctuation(
    `Hi there, Waves here. We missed your call request right now. Reply TEXT to handle it here, or we'll call you back soon.${stopLine}`,
  );
}

async function hasActiveConversationSince(digits, ringStartedAt, conn) {
  const started = ringStartedAt ? new Date(ringStartedAt) : null;
  if (!started || !Number.isFinite(started.getTime())) return false;
  const recentReply = await excludeUnresolvedSendReservations(
    conn('sms_log')
      .where('created_at', '>', started)
      .where(function activeThread() {
        this.where(function inboundFromLead() {
          this.where({ direction: 'inbound' })
            .whereRaw("RIGHT(regexp_replace(COALESCE(from_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [digits]);
        }).orWhere(function humanToLead() {
          this.where({ direction: 'outbound' })
            .whereRaw("(COALESCE(metadata->>'human_authored', '') = 'true' OR admin_user_id IS NOT NULL)")
            .whereRaw("RIGHT(regexp_replace(COALESCE(to_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [digits]);
        });
      }),
  ).first('id');
  if (recentReply) return true;
  // An in-flight human reply (sending/scheduled placeholder) also wins over
  // automation — mirrors lead-auto-reply.js's humanReplyInFlight check.
  const { HUMAN_REPLY_TYPES } = require('./sms-suggest-mode');
  const humanReplyInFlight = await conn('sms_log')
    .where({ direction: 'outbound' })
    .whereIn('message_type', HUMAN_REPLY_TYPES)
    .whereIn('status', ['scheduled', 'sending'])
    .where('created_at', '>', started)
    .whereRaw("RIGHT(regexp_replace(COALESCE(to_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [digits])
    .first('id');
  return Boolean(humanReplyInFlight);
}

// Counts delivered AND in-flight/unresolved automated outbound texts
// conservatively (including competing auto_send_reservation 'sending' rows,
// excluding only this attempt's own provider_handoff reservationId) so
// concurrent or uncertain sends serialized by phone lock never breach 3/24h.
async function fallbackSmsBlocker(digits, ringStartedAt, now, conn = db, { excludeSmsLogId = null } = {}) {
  try {
    const since24h = new Date(now.getTime() - ONE_RING_WINDOW_MS);
    const autoQuery = conn('sms_log')
      .where({ direction: 'outbound' })
      .whereRaw("NOT (COALESCE(metadata->>'human_authored', '') = 'true' OR admin_user_id IS NOT NULL)")
      .where('created_at', '>=', since24h)
      .whereRaw("RIGHT(regexp_replace(COALESCE(to_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [digits])
      .whereRaw("(COALESCE(twilio_sid, '') ~ '^(SM|MM)' OR COALESCE(status, '') IN ('sending', 'scheduled'))")
      .whereRaw("COALESCE(status, '') NOT IN ('failed', 'undelivered', 'canceled')");
    if (excludeSmsLogId) autoQuery.whereNot('id', excludeSmsLogId);
    const autoRow = await autoQuery.count('* as count').first();
    if (Number(autoRow?.count || 0) >= AUTO_SMS_CAP_24H) return 'auto_sms_cap_24h';

    const priorFallbackQuery = excludeUnresolvedSendReservations(
      conn('sms_log')
        .where({ direction: 'outbound', message_type: FALLBACK_SMS_TYPE })
        .where('created_at', '>=', since24h)
        .whereRaw("RIGHT(regexp_replace(COALESCE(to_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [digits])
        .whereRaw("(COALESCE(twilio_sid, '') ~ '^(SM|MM)' OR COALESCE(status, '') IN ('sending', 'scheduled'))")
        .whereRaw("COALESCE(status, '') NOT IN ('failed', 'undelivered', 'canceled')"),
    );
    if (excludeSmsLogId) priorFallbackQuery.whereNot('id', excludeSmsLogId);
    if (await priorFallbackQuery.first('id')) return 'already_sent_fallback_24h';
    if (await hasActiveConversationSince(digits, ringStartedAt, conn)) return 'conversation_active';
    return null;
  } catch (err) {
    logger.warn(`[lead-call-reply-ring] fallback sms cap check failed — skipping (fail closed): ${errTag(err)}`);
    return 'cap_check_failed';
  }
}

async function verbalCallVetoBlocker(phone, conn = db) {
  try {
    const { callVetoesForNumber } = require('./messaging/auto-text-holds');
    const vetoes = await callVetoesForNumber(phone, { dbi: conn });
    if (vetoes?.doNotContact) return 'call_do_not_contact';
    if (vetoes?.smsDeclined) return 'call_sms_declined';
    return null;
  } catch (err) {
    logger.warn(`[lead-call-reply-ring] verbal opt-out check failed — skipping (fail closed): ${errTag(err)}`);
    return 'call_veto_check_failed';
  }
}

async function reserveFallbackSmsSerialized({ rootRowId, digits, ringStartedAt, now }) {
  return db.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`${FALLBACK_SMS_TYPE}:${digits}`]);
    const blocked = await fallbackSmsBlocker(digits, ringStartedAt, now, trx);
    if (blocked) return { ok: false, skipped: blocked };
    const claimed = await trx('call_log')
      .where({ id: rootRowId })
      .whereNull('bridged_at')
      .whereRaw("NOT jsonb_exists(COALESCE(metadata, '{}'::jsonb), 'missed_fallback_sms_at')")
      .update({
        metadata: trx.raw("COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('missed_fallback_sms_at', ?::text)", [now.toISOString()]),
        updated_at: now,
      });
    return claimed ? { ok: true } : { ok: false, skipped: 'already_claimed' };
  });
}

async function releaseFallbackSmsClaim(rootRowId) {
  await db('call_log').where({ id: rootRowId })
    .update({ metadata: db.raw("COALESCE(metadata, '{}'::jsonb) - 'missed_fallback_sms_at'"), updated_at: new Date() })
    .catch((err) => logger.warn(`[lead-call-reply-ring] fallback sms claim release failed for ${rootRowId} (${errTag(err)})`));
}

function fallbackPrecheck(row, meta, now) {
  if (!isLeadCallFallbackLive()) return { skipped: 'gate_off' };
  if (meta?.fallbackEligible !== true) return { skipped: 'not_immediate_call_reply' };
  if (!inRingHours(now)) return { skipped: 'after_hours' };
  const phone = String(row.to_phone || meta.leadPhone || '').trim();
  if (!/^\+1\d{10}$/.test(phone)) return { skipped: 'bad_phone' };
  return { phone };
}

async function dispatchFallbackSms({ row, meta, rootRowId, phone, body, now, clock = () => new Date() }) {
  const { sendCustomerMessage, classifyDeliveryCertainty } = require('./messaging/send-customer-message');
  const digits = phoneDigits(phone);
  const ringStartedAt = meta.ringStartedAt || row.created_at;
  const result = await sendCustomerMessage({
    to: phone,
    body,
    channel: 'sms',
    audience: 'lead',
    purpose: 'missed_call_followup',
    customerId: row.customer_id || null,
    leadId: meta.leadId || null,
    identityTrustLevel: row.customer_id ? 'phone_matches_customer' : 'phone_provided_unverified',
    consentBasis: { status: 'transactional_allowed', source: FALLBACK_SMS_TYPE },
    entryPoint: FALLBACK_SMS_TYPE,
    withSmsHandoff: (dispatch, handoffCtx = {}) => withSmsConsentLock(db, { phone, customerId: row.customer_id || null }, async (trx) => {
      const dispatchNow = clock();
      if (!inRingHours(dispatchNow)) {
        return { ok: false, code: 'AFTER_HOURS', reason: 'Missed-call fallback send window closed (8 PM ET)' };
      }
      if (row.customer_id) {
        const { recipientStillCurrent } = require('./lead-auto-reply');
        const current = await recipientStillCurrent(row.customer_id, digits, trx);
        if (!current.ok) return current;
      }
      const veto = await verbalCallVetoBlocker(phone, trx);
      if (veto) return { ok: false, code: veto.toUpperCase(), reason: 'Lead verbally opted out on a prior call' };
      const blocked = await fallbackSmsBlocker(digits, ringStartedAt, dispatchNow, trx, {
        excludeSmsLogId: handoffCtx?.reservationId || null,
      });
      if (blocked) return { ok: false, code: blocked.toUpperCase(), reason: 'Fallback SMS cap or active thread reached before dispatch' };
      if (!inRingHours(clock())) {
        return { ok: false, code: 'AFTER_HOURS', reason: 'Missed-call fallback send window closed (8 PM ET)' };
      }
      return dispatch(trx);
    }),
    metadata: { original_message_type: FALLBACK_SMS_TYPE, call_log_id: row.id, root_call_log_id: rootRowId },
  });
  if (result?.sent && isRealProviderSend(result)) {
    logger.info(`[lead-call-reply-ring] sent missed-call fallback sms for root call_log ${rootRowId}`);
    return { sent: true };
  }
  const provablyUnsent = (result?.sent === true && !isRealProviderSend(result))
    || classifyDeliveryCertainty(result) === 'not_sent';
  if (provablyUnsent) await releaseFallbackSmsClaim(rootRowId);
  return { sent: false, skipped: result?.code || 'not_sent' };
}

async function sendMissedCallFallbackSms(row, meta, rootRowId, now = null) {
  const effectiveNow = now || new Date();
  const clock = now ? () => now : () => new Date();
  const check = fallbackPrecheck(row, meta, effectiveNow);
  if (check.skipped) return { sent: false, skipped: check.skipped };

  let reserved;
  try {
    reserved = await reserveFallbackSmsSerialized({
      rootRowId,
      digits: phoneDigits(check.phone),
      ringStartedAt: meta.ringStartedAt || row.created_at,
      now: effectiveNow,
    });
  } catch (err) {
    logger.warn(`[lead-call-reply-ring] fallback sms reserve failed for ${rootRowId} (${errTag(err)})`);
    return { sent: false, skipped: 'reserve_failed' };
  }
  if (!reserved.ok) return { sent: false, skipped: reserved.skipped };

  const body = buildMissedFallbackBody(meta.leadFirstName, meta.customerStage);
  try {
    return await dispatchFallbackSms({ row, meta, rootRowId, phone: check.phone, body, now: effectiveNow, clock });
  } catch (err) {
    logger.warn(`[lead-call-reply-ring] missed-call fallback sms failed for ${rootRowId} (${errTag(err)})`);
    return { sent: false, skipped: 'error' };
  }
}

async function ringForCallReply({ customer, body, fromPhone, smsLogId = null, now = new Date() }) {
  try {
    if (parseCallTextReply(body) !== 'call') return { rang: false, reason: 'not_call' };
    if (!customer?.id) return { rang: false, reason: 'no_customer' };
    if (!inRingHours(now)) return { rang: false, reason: 'after_hours' };
    if (!/^\+1\d{10}$/.test(String(fromPhone || ''))) return { rang: false, reason: 'bad_phone' };
    return await placeRing({ customer, fromPhone, smsLogId, now, blocker: ringBlocker, allowVirginiaFallback: true });
  } catch (err) {
    logger.error(`[lead-call-reply-ring] check failed for customer ${customer?.id} (${errTag(err)})`);
    return { rang: false, reason: 'error' };
  }
}

function scheduleOrSettleFailedBridge(callLogId, err) {
  const refused = err?.status === 429 || Number(err?.code) === 20429;
  if (err?.bridgeAmbiguous && !refused) {
    const timer = setTimeout(() => {
      settleUnstartedRing(callLogId)
        .catch((checkErr) => logger.warn(`[lead-call-reply-ring] uncertain-ring check failed for ${callLogId} (${errTag(checkErr)})`));
    }, UNCERTAIN_RING_CHECK_MS);
    if (typeof timer.unref === 'function') timer.unref();
    return { rang: false, reason: 'ring_uncertain' };
  }
  return null;
}

async function resolveInitialStaffTarget(now, allowVirginiaFallback) {
  const adamPhone = resolveAdamPhone(process.env);
  const virginiaPhone = resolveVirginiaPhone(process.env);
  const paused = await getEffectivePausedForwardNumbers(db, process.env);
  return pickInitialStaffTarget(now, process.env, {
    allowVirginiaFallback,
    virginiaPaused: Boolean(virginiaPhone && paused.includes(virginiaPhone)),
    adamPaused: paused.includes(adamPhone),
  });
}

function buildFallbackMeta(target, customer, now, allowVirginiaFallback) {
  // Never mark fallbackEligible when no staff phone will ring (bell-only, zero customer SMS).
  if (!allowVirginiaFallback || !isLeadCallFallbackLive() || target.unavailable) return {};
  return {
    fallbackEligible: true,
    ringStage: target.ringStage,
    fallbackPhone: target.fallbackPhone,
    ringStartedAt: now.toISOString(),
    customerStage: customer.pipeline_stage || null,
  };
}

async function settlePausedRing({ claim, customer, fromPhone, from, now }) {
  logger.info(`[lead-call-reply-ring] skipped ring for customer ${customer.id}: staff_paused (call_log ${claim.callLogId})`);
  await db('call_log').where({ id: claim.callLogId }).whereNull('twilio_call_sid').whereNull('bridged_at')
    .update({ status: 'failed', updated_at: now })
    .catch((err) => logger.warn(`[lead-call-reply-ring] paused-ring status update failed for ${claim.callLogId} (${errTag(err)})`));
  const pausedRow = { id: claim.callLogId, customer_id: customer.id, to_phone: fromPhone, from_phone: from, bridged_at: null, created_at: now, metadata: claim.metadata };
  await settleMissedRow(pausedRow)
    .catch((err) => logger.warn(`[lead-call-reply-ring] paused-ring settle failed for ${claim.callLogId} (${errTag(err)})`));
  return { rang: false, reason: 'staff_paused', callLogId: claim.callLogId };
}

async function placeRing({ customer, fromPhone, smsLogId = null, now = new Date(), blocker, allowVirginiaFallback = false }) {
  const digits = phoneDigits(fromPhone);
  const TWILIO_NUMBERS = require('../config/twilio-numbers');
  const { homeLineCallerId } = require('./home-line');
  const { placeBridgeCall, insertBridgeRow } = require('./call-bridge');
  const firstName = String(customer.first_name || '').trim() || 'The lead';
  const name = displayName(customer);
  const from = homeLineCallerId(customer);
  const target = await resolveInitialStaffTarget(now, allowVirginiaFallback);
  if (target.unavailable && !allowVirginiaFallback) {
    logger.info(`[lead-call-reply-ring] deferred booked ring for customer ${customer.id}: staff_paused`);
    return { rang: false, reason: 'staff_paused' };
  }
  const fallbackMeta = buildFallbackMeta(target, customer, now, allowVirginiaFallback);

  const claim = await db.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`${SOURCE}:${digits}`]);
    const blocked = await blocker({ customer, digits, now }, trx);
    if (blocked) return { blocker: blocked };
    const leadId = await newestLeadId(customer.id, trx);
    const metadata = {
      type: 'lead_call_reply_ring',
      leadId,
      leadName: name,
      leadFirstName: firstName,
      leadPhone: fromPhone,
      smsLogId,
      ...fallbackMeta,
    };
    const callLogId = await insertBridgeRow({ to: fromPhone, from, customer, source: SOURCE, metadata }, trx);
    return { leadId, metadata, callLogId };
  });
  if (claim.blocker) {
    logger.info(`[lead-call-reply-ring] no ring for customer ${customer.id}: ${claim.blocker}`);
    return { rang: false, reason: claim.blocker };
  }
  if (target.unavailable) return settlePausedRing({ claim, customer, fromPhone, from, now });

  try {
    await placeBridgeCall({
      to: fromPhone,
      bridgePhone: target.bridgePhone,
      from,
      bridgeFrom: TWILIO_NUMBERS.internalAlertCallerId(),
      customer,
      source: SOURCE,
      metadata: claim.metadata,
      leadName: firstName,
      eventLabel: `${firstName} asked for a call back`,
      ringTimeoutSeconds: target.ringTimeoutSeconds,
      reservedCallLogId: claim.callLogId,
    });
    logger.info(`[lead-call-reply-ring] rang ${target.ringStage} for customer ${customer.id} (call_log ${claim.callLogId})`);
    await db('lead_callback_requests').where({ state: 'asked', kind: 'call_request' })
      .whereRaw("RIGHT(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = ?", [digits])
      .update({ state: 'cancelled', updated_at: new Date() })
      .catch((err) => logger.warn(`[lead-call-reply-ring] time-ask close skipped for customer ${customer.id} (${errTag(err)})`));
    return { rang: true, reason: 'rang', callLogId: claim.callLogId };
  } catch (err) {
    logger.error(`[lead-call-reply-ring] ring failed for customer ${customer.id} (${errTag(err)})`);
    const uncertain = scheduleOrSettleFailedBridge(claim.callLogId, err);
    if (uncertain) return uncertain;
    await settleUnstartedRing(claim.callLogId)
      .catch((settleErr) => logger.warn(`[lead-call-reply-ring] refused-ring settle failed for ${claim.callLogId} (${errTag(settleErr)})`));
    return { rang: false, reason: 'ring_failed' };
  }
}

function buildAdamFallbackMeta(rowId, meta) {
  const {
    virginia_fallback_at: _vfa,
    missed_bell_at: _mba,
    missed_fallback_sms_at: _mfsa,
    ...inheritedMeta
  } = meta;
  return { ...inheritedMeta, ringStage: 'adam_fallback', fallbackPhone: null, parentRingCallLogId: rowId };
}

// True when the lead switched to TEXT after the ring started (either via a
// recorded lead_callback_requests text_reply row or a subsequent inbound TEXT
// message). Prevents Adam's cascade ring from calling someone who asked to text.
async function leadChoseTextSince(digits, ringStartedAt, conn = db) {
  if (!digits || digits.length !== 10) return false;
  const started = ringStartedAt ? new Date(ringStartedAt) : null;
  if (!started || !Number.isFinite(started.getTime())) return false;
  const textReq = await conn('lead_callback_requests')
    .where({ kind: 'text_reply' })
    .where('created_at', '>=', started)
    .whereRaw("RIGHT(regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g'), 10) = ?", [digits])
    .first('id');
  if (textReq) return true;
  const inboundRows = await excludeUnresolvedSendReservations(
    conn('sms_log')
      .where({ direction: 'inbound' })
      .where('created_at', '>', started)
      .whereRaw("RIGHT(regexp_replace(COALESCE(from_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [digits]),
  ).select('message_body');
  return (Array.isArray(inboundRows) ? inboundRows : []).some((r) => parseCallTextReply(r?.message_body) === 'text');
}

async function stampSupersededRow(rowId, key, now, conn = db) {
  await conn('call_log')
    .where({ id: rowId })
    .whereNull('bridged_at')
    .whereRaw("NOT jsonb_exists(COALESCE(metadata, '{}'::jsonb), 'virginia_fallback_at')")
    .whereRaw("NOT jsonb_exists(COALESCE(metadata, '{}'::jsonb), 'missed_bell_at')")
    .whereRaw("NOT jsonb_exists(COALESCE(metadata, '{}'::jsonb), 'text_superseded_at')")
    .whereRaw("NOT jsonb_exists(COALESCE(metadata, '{}'::jsonb), 'competing_call_superseded_at')")
    .update({
      metadata: conn.raw("COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(?::text, ?::text)", [key, now.toISOString()]),
      updated_at: now,
    });
}

async function checkCascadeSuperseded(row, meta, now, trx) {
  const digits = phoneDigits(row.to_phone || meta.leadPhone);
  if (await leadChoseTextSince(digits, meta.ringStartedAt || row.created_at, trx)) {
    await stampSupersededRow(row.id, 'text_superseded_at', now, trx);
    return 'text';
  }
  if (await hasCompetingOutboundCall(digits, now, trx, { excludeCallLogId: row.id })) {
    await stampSupersededRow(row.id, 'competing_call_superseded_at', now, trx);
    return 'call';
  }
  return null;
}

function claimMissedBellRow(rowId, claimNow, conn) {
  return conn('call_log')
    .where({ id: rowId })
    .whereNull('bridged_at')
    .whereRaw("NOT jsonb_exists(COALESCE(metadata, '{}'::jsonb), 'missed_bell_at')")
    .whereRaw("NOT jsonb_exists(COALESCE(metadata, '{}'::jsonb), 'virginia_fallback_at')")
    .whereRaw("NOT jsonb_exists(COALESCE(metadata, '{}'::jsonb), 'text_superseded_at')")
    .whereRaw("NOT jsonb_exists(COALESCE(metadata, '{}'::jsonb), 'competing_call_superseded_at')")
    .update({
      metadata: conn.raw("COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('missed_bell_at', ?::text)", [claimNow.toISOString()]),
      updated_at: claimNow,
    });
}

// Atomically claim the Virginia cascade AND insert Adam's child call_log row
// in ONE transaction under the phone advisory lock so a competing call, TEXT
// preference switch, or restart between writes can never duplicate or strand.
async function claimAndInsertAdamFallback(row, meta, now) {
  const { homeLineCallerId } = require('./home-line');
  const { insertBridgeRow } = require('./call-bridge');
  const customer = row.customer_id ? { id: row.customer_id } : null;
  const from = row.from_phone || homeLineCallerId(customer || {});
  const leg2Meta = buildAdamFallbackMeta(row.id, meta);
  const digits = phoneDigits(row.to_phone || meta.leadPhone);
  return db.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`${SOURCE}:${digits}`]);
    const superseded = await checkCascadeSuperseded(row, meta, now, trx);
    if (superseded === 'text') return { supersededByText: true };
    if (superseded === 'call') return { supersededByCall: true };
    const claimed = await trx('call_log')
      .where({ id: row.id })
      .whereNull('bridged_at')
      .whereRaw("NOT jsonb_exists(COALESCE(metadata, '{}'::jsonb), 'virginia_fallback_at')")
      .whereRaw("NOT jsonb_exists(COALESCE(metadata, '{}'::jsonb), 'missed_bell_at')")
      .whereRaw("NOT jsonb_exists(COALESCE(metadata, '{}'::jsonb), 'text_superseded_at')")
      .whereRaw("NOT jsonb_exists(COALESCE(metadata, '{}'::jsonb), 'competing_call_superseded_at')")
      .update({
        metadata: trx.raw("COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('virginia_fallback_at', ?::text)", [now.toISOString()]),
        updated_at: now,
      });
    if (!claimed) return null;
    const leg2Id = await insertBridgeRow({ to: row.to_phone, from, customer, source: SOURCE, metadata: leg2Meta }, trx);
    return { leg2Id, leg2Meta, from, customer };
  });
}

async function placeAdamFallbackRing(row, meta, now) {
  const TWILIO_NUMBERS = require('../config/twilio-numbers');
  const { placeBridgeCall } = require('./call-bridge');
  let cascade;
  try {
    cascade = await claimAndInsertAdamFallback(row, meta, now);
  } catch (err) {
    logger.error(`[lead-call-reply-ring] adam fallback trx failed for ${row.id} (${errTag(err)})`);
    return settleMissedRow(row, now);
  }
  if (!cascade || cascade.supersededByText || cascade.supersededByCall) return false;
  const firstName = meta.leadFirstName || 'The lead';
  try {
    await placeBridgeCall({
      to: row.to_phone,
      bridgePhone: meta.fallbackPhone,
      from: cascade.from,
      bridgeFrom: TWILIO_NUMBERS.internalAlertCallerId(),
      customer: cascade.customer,
      source: SOURCE,
      metadata: cascade.leg2Meta,
      leadName: firstName,
      eventLabel: `${firstName} asked for a call back`,
      ringTimeoutSeconds: RING_TIMEOUT_SECONDS,
      reservedCallLogId: cascade.leg2Id,
    });
    logger.info(`[lead-call-reply-ring] cascaded to Adam fallback (call_log ${cascade.leg2Id} from ${row.id})`);
    return true;
  } catch (err) {
    logger.error(`[lead-call-reply-ring] adam fallback ring failed for ${cascade.leg2Id} (${errTag(err)})`);
    if (scheduleOrSettleFailedBridge(cascade.leg2Id, err)) return true;
    return settleUnstartedRing(cascade.leg2Id);
  }
}

async function handleMissedStage(row, now = null) {
  const effectiveNow = now || new Date();
  const meta = parseMeta(row.metadata);
  // A Virginia row that already delegated to Adam (or was superseded by a TEXT
  // reply or competing outbound call) is permanently settled.
  if (meta.virginia_fallback_at || meta.text_superseded_at || meta.competing_call_superseded_at) return false;
  if (isLeadCallFallbackLive() && meta.fallbackEligible === true && meta.ringStage === 'virginia') {
    const canCascade = Boolean(meta.fallbackPhone && inRingHours(effectiveNow));
    const fallbackPaused = canCascade && await isForwardNumberPaused(meta.fallbackPhone, db, process.env);
    if (canCascade && !fallbackPaused) return placeAdamFallbackRing(row, meta, effectiveNow);
    return settleMissedRow(row, now, { checkCompetingCall: true });
  }
  return settleMissedRow(row, now);
}

const TERMINAL_CALL_STATUSES = new Set(['completed', 'busy', 'failed', 'no-answer', 'canceled']);

async function noteRingEnded({ callSid, callStatus }) {
  if (!callSid || !TERMINAL_CALL_STATUSES.has(String(callStatus || ''))) return false;
  const row = await db('call_log')
    .where({ twilio_call_sid: callSid, source: SOURCE })
    .first('id', 'customer_id', 'to_phone', 'from_phone', 'bridged_at', 'created_at', 'metadata');
  if (!row) return false;
  if (!row.bridged_at) await handleMissedStage(row);
  return true;
}

async function claimMissedRow(row, meta, claimNow, { fallbackOn, checkCompetingCall }) {
  const digits = phoneDigits(row.to_phone || meta.leadPhone);
  if (fallbackOn && checkCompetingCall) {
    return db.transaction(async (trx) => {
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`${SOURCE}:${digits}`]);
      if (await checkCascadeSuperseded(row, meta, claimNow, trx)) return 0;
      return claimMissedBellRow(row.id, claimNow, trx);
    });
  }
  if (fallbackOn && await leadChoseTextSince(digits, meta.ringStartedAt || row.created_at).catch(() => false)) {
    await stampSupersededRow(row.id, 'text_superseded_at', claimNow);
    return 0;
  }
  return claimMissedBellRow(row.id, claimNow, db);
}

async function settleMissedRow(row, now = null, { checkCompetingCall = false } = {}) {
  const claimNow = now || new Date();
  const meta = parseMeta(row.metadata);
  const fallbackOn = isLeadCallFallbackLive() && meta.fallbackEligible === true;
  const claimed = await claimMissedRow(row, meta, claimNow, { fallbackOn, checkCompetingCall });
  if (!claimed) return false;
  const rootRowId = meta.parentRingCallLogId || row.id;
  const settled = await raiseMissedBell({
    customerId: row.customer_id,
    name: meta.leadName || 'a lead',
    firstName: meta.leadFirstName || 'The lead',
    leadId: meta.leadId || null,
    callLogId: row.id,
    attemptKey: rootRowId,
  });
  if (!settled) {
    await db('call_log').where({ id: row.id })
      .update({ metadata: db.raw("COALESCE(metadata, '{}'::jsonb) - 'missed_bell_at'"), updated_at: new Date() })
      .catch((err) => logger.warn(`[lead-call-reply-ring] missed claim release failed for ${row.id} (${errTag(err)})`));
  }
  if (fallbackOn) {
    // Capture a fresh post-bell timestamp and re-read live wall clock at provider
    // dispatch (raiseMissedBell can retry for 12s) when no test clock was injected.
    await sendMissedCallFallbackSms(row, meta, rootRowId, now);
  }
  return settled;
}

async function settleUnstartedRing(callLogId) {
  const row = await db('call_log')
    .where({ id: callLogId, source: SOURCE })
    .whereNull('twilio_call_sid')
    .first('id', 'customer_id', 'to_phone', 'from_phone', 'bridged_at', 'created_at', 'metadata');
  if (!row || row.bridged_at) return false;
  // Atomically verify the row is still SID-less and unbridged when claiming
  // recovery (including retries of a previously failed row whose bell failed).
  const claimed = await db('call_log')
    .where({ id: row.id })
    .whereNull('twilio_call_sid')
    .whereNull('bridged_at')
    .update({ status: 'failed', updated_at: new Date() });
  if (!claimed) return false;
  return handleMissedStage(row);
}

module.exports = {
  ringForCallReply,
  placeRing,
  settleUnstartedRing,
  leadTextBlocker,
  customerBlocker,
  noteRingEnded,
  inRingHours,
  inVirginiaHours,
  resolveAdamPhone,
  resolveVirginiaPhone,
  LEAD_CALL_REPLY_RING_SOURCE: SOURCE,
  _test: {
    ringBlocker,
    displayName,
    raiseMissedBell,
    bellSettled,
    settleUnstartedRing,
    buildMissedFallbackBody,
    pickInitialStaffTarget,
    sendMissedCallFallbackSms,
    handleMissedStage,
    RING_TIMEOUT_SECONDS,
    VIRGINIA_RING_TIMEOUT_SECONDS,
    UNCERTAIN_RING_CHECK_MS,
  },
};
