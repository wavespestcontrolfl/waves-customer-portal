/**
 * Automatic link-free resend for `tech_en_route` SMS blocked by Twilio error
 * 30007 (carrier spam filter).
 *
 * Owner ruling 2026-12-04 ("Yes (build resend):"), dark behind
 * GATE_SMS_30007_LINK_FALLBACK ('off' | 'shadow' | 'true').
 *
 * Safety invariants:
 * - Only triggers on settled failure status (`failed` / `undelivered`) with
 *   `errorCode === '30007'` for outbound `tech_en_route` SMS carrying a portal
 *   link.
 * - Never triggers on a fallback resend (checked both via
 *   `sms_30007_fallback_claims.fallback_twilio_sid` and `sms_log.metadata`).
 * - Freshness guard: original send must be within 10 minutes of now.
 * - Live visit guard: `scheduled_services` must still be `en_route` with
 *   `arrived_at IS NULL` and `completed_at IS NULL`, and no `tech_arrived`
 *   SMS may already have gone out for this visit since the original send.
 * - Recipient guard: recipient phone must still match the customer or an
 *   authorized service contact, and `tech_en_route` + `sms_enabled` prefs
 *   must still be enabled.
 * - Atomic DB dedupe: `INSERT ... ON CONFLICT (original_twilio_sid) DO NOTHING`
 *   so duplicate Twilio status callbacks never double-send.
 * - Canonical send path: resends through `sendCustomerMessage` so opt-out,
 *   suppressions, quiet-hours, and hardcoded SMS safety refusals apply.
 * - Never throws; logs codes/IDs only (never customer names or phone numbers).
 */
'use strict';

const db = require('../../models/db');
const logger = require('../logger');
const { sms30007LinkFallbackMode } = require('../../config/feature-gates');

const FAILURE_STATUSES = new Set(['failed', 'undelivered']);
const MAX_AGE_MS = 10 * 60 * 1000;
const RETRY_DELAYS_MS = [15 * 1000, 60 * 1000];
const PORTAL_HOST_RE = /portal\.wavespestcontrol\.com/i;
const ANY_URL_RE = /https?:\/\/|\bportal\.wavespestcontrol\.com\b/i;

function phoneKey(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : '';
}

function parseMeta(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw) || {}; } catch { return {}; }
}

/**
 * Strip the live-tracking link line (and any portal URL line) from an en-route
 * SMS body. Returns `{ changed: false, body: '' }` if no portal link was
 * present, if any URL remains, or if the remaining text is too short.
 */
function stripEnRouteTrackingLink(rawBody) {
  if (typeof rawBody !== 'string' || !PORTAL_HOST_RE.test(rawBody)) {
    return { changed: false, body: '' };
  }
  const keptLines = rawBody
    .split(/\r?\n/)
    .filter((line) => !PORTAL_HOST_RE.test(line));
  const cleaned = keptLines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!cleaned || cleaned.length < 10 || ANY_URL_RE.test(cleaned)) {
    return { changed: false, body: '' };
  }
  return { changed: true, body: cleaned };
}

function retryLater(callback, deps) {
  const attempt = Number(callback.attempt) || 0;
  if (attempt >= RETRY_DELAYS_MS.length) return;
  const schedule = deps.scheduleRetry || ((fn, ms) => {
    const timer = setTimeout(fn, ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  schedule(() => {
    Promise.resolve()
      .then(() => handleSms30007Fallback({ ...callback, attempt: attempt + 1 }, deps))
      .catch(() => {});
  }, RETRY_DELAYS_MS[attempt]);
}

async function resolveIdentityTrust(conn, customer, prefs, toPhone) {
  const targetKey = phoneKey(toPhone);
  if (!targetKey) return null;
  if (phoneKey(customer.phone) === targetKey || phoneKey(customer.secondary_phone) === targetKey) {
    return 'phone_matches_customer';
  }
  const { getAppointmentContacts, isServiceContactRole } = require('../customer-contact');
  const { filterRecipientsByOptin } = require('../recipient-optin');
  const unfiltered = getAppointmentContacts(customer, prefs);
  const optedIn = await filterRecipientsByOptin(unfiltered, customer.id);
  const contacts = await require('../contact-notification-prefs').filterContactsByOwnPrefs(
    optedIn,
    customer.id,
    'tech_en_route',
    { channel: 'sms' },
  );
  const match = contacts.find((c) => phoneKey(c.phone) === targetKey);
  if (!match) return null;
  return isServiceContactRole(match.role) ? 'service_contact_authorized' : 'phone_matches_customer';
}

async function validateVisitStillEnRoute(conn, scheduledServiceId, customerId, originalCreatedAt) {
  if (!scheduledServiceId) return { ok: false, reason: 'missing_scheduled_service_id' };
  const svc = await conn('scheduled_services')
    .where({ id: scheduledServiceId })
    .first('id', 'customer_id', 'status', 'arrived_at', 'completed_at');
  if (!svc) return { ok: false, reason: 'visit_not_found' };
  if (String(svc.customer_id) !== String(customerId)) return { ok: false, reason: 'visit_customer_mismatch' };
  if (svc.status !== 'en_route' || svc.arrived_at != null || svc.completed_at != null) {
    return { ok: false, reason: `visit_not_en_route:${svc.status}` };
  }
  const arrivedText = await conn('sms_log')
    .where({ customer_id: customerId, direction: 'outbound', message_type: 'tech_arrived' })
    .whereRaw("metadata->>'scheduled_service_id' = ?", [String(scheduledServiceId)])
    .where('created_at', '>=', originalCreatedAt)
    .first('id');
  if (arrivedText) return { ok: false, reason: 'tech_arrived_already_sent' };
  return { ok: true };
}

function validateEligibleSmsRow(row, now) {
  const meta = parseMeta(row.metadata);
  const isEnRoute = row.message_type === 'tech_en_route' || meta.template_key === 'tech_en_route';
  if (row.direction !== 'outbound' || row.from_phone === 'push' || !isEnRoute) {
    return { ok: false, action: 'skip_not_en_route' };
  }
  if (meta.sms_30007_fallback === true) return { ok: false, action: 'skip_already_fallback' };
  if (!row.customer_id || !row.to_phone) return { ok: false, action: 'skip_missing_recipient' };

  const ageMs = now.getTime() - new Date(row.created_at).getTime();
  if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > MAX_AGE_MS) {
    return { ok: false, action: 'skip_stale' };
  }

  const stripped = stripEnRouteTrackingLink(row.message_body);
  if (!stripped.changed) return { ok: false, action: 'skip_no_link' };

  return { ok: true, meta, strippedBody: stripped.body };
}

async function verifyRecipientAndPrefs(conn, row, scheduledServiceId, deps) {
  const customer = await conn('customers').where({ id: row.customer_id }).first();
  if (!customer) return { ok: false, action: 'skip_missing_customer' };

  const getVisitPrefs = deps.getVisitPrefs
    || ((cid, ssId) => require('../twilio')._visitPrefsFor(cid, ssId, 'en_route'));
  const prefs = await getVisitPrefs(row.customer_id, scheduledServiceId);
  if (!prefs?.tech_en_route || !prefs?.sms_enabled) return { ok: false, action: 'skip_prefs_disabled' };

  const resolveTrust = deps.resolveIdentityTrust || resolveIdentityTrust;
  const identityTrustLevel = await resolveTrust(conn, customer, prefs, row.to_phone);
  if (!identityTrustLevel) return { ok: false, action: 'skip_phone_unmatched' };

  return { ok: true, identityTrustLevel };
}

async function claimFallbackSlot(conn, { sid, customerId, scheduledServiceId, toPhone, mode }) {
  const inserted = await conn('sms_30007_fallback_claims')
    .insert({
      original_twilio_sid: sid,
      customer_id: customerId,
      scheduled_service_id: scheduledServiceId,
      to_phone: toPhone,
      mode,
      outcome: 'claimed',
    })
    .onConflict('original_twilio_sid')
    .ignore()
    .returning(['id']);
  return inserted?.[0]?.id || null;
}

async function settleClaim(conn, claimId, { outcome, fallbackSid = null, reason = null }) {
  await conn('sms_30007_fallback_claims')
    .where({ id: claimId })
    .update({
      outcome,
      fallback_twilio_sid: fallbackSid,
      reason,
      updated_at: new Date(),
    });
}

function parseCallbackEvent(callback = {}) {
  const sid = String(callback.sid || '').trim();
  const status = String(callback.status || '').trim().toLowerCase();
  const errorCode = String(callback.errorCode || '').trim();
  if (!sid || !FAILURE_STATUSES.has(status) || errorCode !== '30007') return null;
  return { sid, status, errorCode };
}

async function settleSendOutcome(conn, claimId, scheduledServiceId, sendResult) {
  const res = sendResult || {};
  const fallbackSid = res.providerMessageId || res.sid || null;
  if (res.sent) {
    await settleClaim(conn, claimId, { outcome: 'sent', fallbackSid });
    logger.info(`[sms-30007-fallback] resent link-free tech_en_route for visit=${scheduledServiceId}`);
    return { action: 'sent', fallbackSid };
  }
  const outcome = res.blocked || res.suppressed ? 'suppressed' : 'failed';
  const rawReason = res.code || res.reason || res.error || 'send_not_accepted';
  const reason = String(rawReason).slice(0, 200);
  await settleClaim(conn, claimId, { outcome, fallbackSid, reason });
  logger.warn(`[sms-30007-fallback] resend ${outcome} for visit=${scheduledServiceId} code=${res.code || 'unknown'}`);
  return { action: outcome, reason };
}

async function dispatchFallbackResend(conn, claimId, ctx, deps) {
  const { sid, row, meta, strippedBody, scheduledServiceId, identityTrustLevel, mode } = ctx;
  if (mode === 'shadow') {
    await settleClaim(conn, claimId, { outcome: 'shadow_would_send', reason: 'shadow_mode' });
    logger.info(`[sms-30007-fallback] shadow would resend link-free tech_en_route for visit=${scheduledServiceId}`);
    return { action: 'shadow_would_send' };
  }

  const sendCustomerMessage = deps.sendCustomerMessage
    || require('./send-customer-message').sendCustomerMessage;
  const payload = {
    to: row.to_phone,
    body: strippedBody,
    channel: 'sms',
    audience: 'customer',
    purpose: 'tech_en_route',
    customerId: row.customer_id,
    appointmentId: scheduledServiceId,
    identityTrustLevel,
    metadata: {
      original_message_type: 'tech_en_route',
      templateKey: 'tech_en_route',
      notificationEventKey: `sms-30007-fallback:${sid}`,
      fromNumber: row.from_phone || undefined,
      sms_30007_fallback: true,
      fallback_for_twilio_sid: sid,
    },
  };
  if (meta.operator_initiated === true) payload.operatorInitiated = true;

  const sendResult = await sendCustomerMessage(payload);
  return settleSendOutcome(conn, claimId, scheduledServiceId, sendResult);
}

async function runFallbackFlow(event, callback, mode, deps) {
  const conn = deps.db || db;
  const priorFallback = await conn('sms_30007_fallback_claims')
    .where({ fallback_twilio_sid: event.sid })
    .first('id');
  if (priorFallback) return { action: 'skip_already_fallback' };

  const row = await conn('sms_log')
    .where({ twilio_sid: event.sid })
    .first('id', 'customer_id', 'direction', 'from_phone', 'to_phone', 'message_type', 'message_body', 'metadata', 'created_at');
  if (!row) {
    retryLater(callback, deps);
    return { action: 'retry_not_logged' };
  }

  const now = deps.now ? deps.now() : new Date();
  const rowCheck = validateEligibleSmsRow(row, now);
  if (!rowCheck.ok) return { action: rowCheck.action };

  const scheduledServiceId = rowCheck.meta.scheduled_service_id || null;
  const visitCheck = await validateVisitStillEnRoute(conn, scheduledServiceId, row.customer_id, row.created_at);
  if (!visitCheck.ok) return { action: 'skip_visit', reason: visitCheck.reason };

  const recipCheck = await verifyRecipientAndPrefs(conn, row, scheduledServiceId, deps);
  if (!recipCheck.ok) return { action: recipCheck.action };

  const claimId = await claimFallbackSlot(conn, {
    sid: event.sid,
    customerId: row.customer_id,
    scheduledServiceId,
    toPhone: row.to_phone,
    mode,
  });
  if (!claimId) return { action: 'skip_duplicate' };

  return dispatchFallbackResend(conn, claimId, {
    sid: event.sid,
    row,
    meta: rowCheck.meta,
    strippedBody: rowCheck.strippedBody,
    scheduledServiceId,
    identityTrustLevel: recipCheck.identityTrustLevel,
    mode,
  }, deps);
}

async function handleSms30007Fallback(callback = {}, deps = {}) {
  try {
    const event = parseCallbackEvent(callback);
    if (!event) return { action: 'ignore' };
    const mode = (deps.getMode || sms30007LinkFallbackMode)();
    if (mode === 'off') return { action: 'gate_off' };
    return await runFallbackFlow(event, callback, mode, deps);
  } catch (err) {
    const code = (err && (err.code || err.name)) || 'error';
    logger.error(`[sms-30007-fallback] handler error: ${code}`);
    return { action: 'error' };
  }
}

module.exports = {
  handleSms30007Fallback,
  stripEnRouteTrackingLink,
  MAX_AGE_MS,
};
