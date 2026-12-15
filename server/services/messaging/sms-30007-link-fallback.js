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
 *   link whose stored `sms_log.status` is not already `delivered` or `read`.
 * - Never triggers on a fallback resend (checked both via
 *   `sms_30007_fallback_claims.fallback_twilio_sid` and `sms_log.metadata`).
 * - Freshness guard: original send must be within 10 minutes of now, checked
 *   on entry and again inside `sendCustomerMessage`'s `preProviderCheck`.
 * - Relative ETA stripped along with the tracking link so a delayed callback
 *   never sends a stale "ETA: N minutes" estimate.
 * - Live visit guard: `customerTrackState(svc)` must still be `'en_route'`
 *   with `status !== 'cancelled'`, `arrived_at IS NULL`, `completed_at IS NULL`,
 *   and no `tech_arrived` SMS sent — rechecked inside `preProviderCheck`.
 * - Recipient & channel guard: `en_route_channel` must include SMS,
 *   `tech_en_route` + `sms_enabled` must be enabled, and `to_phone` must
 *   match an eligible appointment recipient via country-code-preserving
 *   `phoneIdentityKey` — rechecked inside `preProviderCheck`.
 * - Atomic DB dedupe: `INSERT ... ON CONFLICT (original_twilio_sid) DO NOTHING`
 *   so duplicate Twilio status callbacks never double-send.
 * - Canonical send path: resends as an automated send through
 *   `sendCustomerMessage` (never bypassing the send window) and records
 *   `outcome: 'sent'` only when `deliveryOutcome !== 'not_sent'` with a real
 *   Twilio MessageSid.
 * - Never throws; logs codes/IDs only (never customer names or phone numbers).
 */
'use strict';

const db = require('../../models/db');
const logger = require('../logger');
const { sms30007LinkFallbackMode } = require('../../config/feature-gates');
const { phoneIdentityKey } = require('../../utils/phone');
const { customerTrackState } = require('../track-transitions');
const { excludeUnresolvedSendReservations } = require('./review-ask-reservation');

const FAILURE_STATUSES = new Set(['failed', 'undelivered']);
const ELIGIBLE_STORED_STATUSES = new Set(['', 'queued', 'sending', 'sent', 'accepted', 'failed', 'undelivered']);
const SMS_CHANNELS = new Set(['sms', 'both']);
const MAX_AGE_MS = 10 * 60 * 1000;
const RETRY_DELAYS_MS = [15 * 1000, 60 * 1000];
const PORTAL_HOST_RE = /portal\.wavespestcontrol\.com/i;
const ETA_LINE_RE = /^\s*eta\s*:/i;
const ANY_URL_RE = /(?:https?:\/\/|\b(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s]*)?)/i;
const REAL_TWILIO_SID_RE = /^SM[a-f0-9]{32}$/i;

function parseMeta(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw) || {}; } catch { return {}; }
}

function isWithinFreshnessWindow(createdAt, now) {
  const ageMs = now.getTime() - new Date(createdAt).getTime();
  return Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= MAX_AGE_MS;
}

function stripEnRouteTrackingLink(rawBody) {
  if (typeof rawBody !== 'string' || !PORTAL_HOST_RE.test(rawBody)) {
    return { changed: false, body: '' };
  }
  const keptLines = rawBody
    .split(/\r?\n/)
    .filter((line) => !PORTAL_HOST_RE.test(line) && !ETA_LINE_RE.test(line));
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

async function resolveEnRouteChannel(customerId, prefs, customer, deps) {
  if (typeof deps.resolveEnRouteChannel === 'function') {
    return deps.resolveEnRouteChannel(customerId, prefs, customer);
  }
  const AppointmentReminders = require('../appointment-reminders');
  const { prefsUnavailable } = require('../customer-contact');
  const channelRow = await AppointmentReminders.resolveChannelPrefsRow(customerId, prefs, customer);
  if (prefsUnavailable(channelRow)) return null;
  return AppointmentReminders.apptChannel(channelRow?.en_route_channel);
}

async function resolveIdentityTrust(conn, customer, prefs, toPhone) {
  const targetKey = phoneIdentityKey(toPhone);
  if (!targetKey) return null;
  const {
    getAppointmentContacts,
    getPrimaryContact,
    isServiceContactRole,
    prefsUnavailable,
  } = require('../customer-contact');
  const { filterRecipientsByOptin } = require('../recipient-optin');

  const unfiltered = getAppointmentContacts(customer, prefs);
  const optedIn = await filterRecipientsByOptin(unfiltered, customer.id);
  let contacts = await require('../contact-notification-prefs').filterContactsByOwnPrefs(
    optedIn,
    customer.id,
    'tech_en_route',
    { channel: 'sms' },
  );
  const primaryOptedOut = prefsUnavailable(prefs) || prefs?.appointment_notify_primary === false;
  if (!contacts.length && unfiltered.length && !primaryOptedOut) {
    const primary = getPrimaryContact(customer);
    if (primary.phone) contacts = [{ ...primary, role: 'primary' }];
  }
  const match = contacts.find((c) => {
    const candidateKey = phoneIdentityKey(c.phone);
    return Boolean(candidateKey) && candidateKey === targetKey;
  });
  if (!match) return null;
  return isServiceContactRole(match.role) ? 'service_contact_authorized' : 'phone_matches_customer';
}

async function validateVisitStillEnRoute(conn, scheduledServiceId, customerId, originalCreatedAt) {
  if (!scheduledServiceId) return { ok: false, reason: 'missing_scheduled_service_id' };
  const svc = await conn('scheduled_services')
    .where({ id: scheduledServiceId })
    .first('id', 'customer_id', 'status', 'track_state', 'arrived_at', 'completed_at');
  if (!svc) return { ok: false, reason: 'visit_not_found' };
  if (String(svc.customer_id) !== String(customerId)) return { ok: false, reason: 'visit_customer_mismatch' };
  const trackState = customerTrackState(svc);
  if (svc.status === 'cancelled' || trackState !== 'en_route' || svc.arrived_at != null || svc.completed_at != null) {
    return { ok: false, reason: `visit_not_en_route:${svc.status}:${trackState}` };
  }
  const arrivedText = await excludeUnresolvedSendReservations(
    conn('sms_log')
      .where({ customer_id: customerId, direction: 'outbound', message_type: 'tech_arrived' })
      .whereRaw("metadata->>'scheduled_service_id' = ?", [String(scheduledServiceId)])
      .where('created_at', '>=', originalCreatedAt),
  ).first('id');
  if (arrivedText) return { ok: false, reason: 'tech_arrived_already_sent' };
  return { ok: true };
}

function validateEligibleSmsRow(row, now) {
  const storedStatus = String(row.status || '').trim().toLowerCase();
  if (!ELIGIBLE_STORED_STATUSES.has(storedStatus)) return { ok: false, action: 'skip_terminal_status' };

  const meta = parseMeta(row.metadata);
  const isEnRoute = row.message_type === 'tech_en_route' || meta.template_key === 'tech_en_route';
  if (row.direction !== 'outbound' || row.from_phone === 'push' || !isEnRoute) {
    return { ok: false, action: 'skip_not_en_route' };
  }
  if (meta.sms_30007_fallback === true) return { ok: false, action: 'skip_already_fallback' };
  if (!row.customer_id || !row.to_phone) return { ok: false, action: 'skip_missing_recipient' };
  if (!isWithinFreshnessWindow(row.created_at, now)) return { ok: false, action: 'skip_stale' };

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

  const channel = await resolveEnRouteChannel(row.customer_id, prefs, customer, deps);
  if (!SMS_CHANNELS.has(String(channel || '').toLowerCase())) {
    return { ok: false, action: 'skip_channel_not_sms' };
  }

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

function extractRealTwilioSid(res) {
  const raw = res.providerMessageId || res.sid || '';
  return REAL_TWILIO_SID_RE.test(String(raw)) ? String(raw) : null;
}

async function settleSendOutcome(conn, claimId, scheduledServiceId, sendResult) {
  const res = sendResult || {};
  const suppressedByOutcome = res.deliveryOutcome === 'not_sent' || Boolean(res.blocked) || Boolean(res.suppressed);
  const fallbackSid = suppressedByOutcome ? null : extractRealTwilioSid(res);
  if (res.sent === true && !suppressedByOutcome && fallbackSid) {
    await settleClaim(conn, claimId, { outcome: 'sent', fallbackSid });
    logger.info(`[sms-30007-fallback] resent link-free tech_en_route for visit=${scheduledServiceId}`);
    return { action: 'sent', fallbackSid };
  }
  const outcome = suppressedByOutcome ? 'suppressed' : 'failed';
  const rawReason = res.code || res.deliveryOutcome || res.reason || res.error || 'send_not_accepted';
  const reason = String(rawReason).slice(0, 200);
  await settleClaim(conn, claimId, { outcome, fallbackSid: null, reason });
  logger.warn(`[sms-30007-fallback] resend ${outcome} for visit=${scheduledServiceId} code=${res.code || outcome}`);
  return { action: outcome, reason };
}

async function verifyAtProviderBoundary(conn, row, scheduledServiceId, deps) {
  const now = deps.now ? deps.now() : new Date();
  if (!isWithinFreshnessWindow(row.created_at, now)) {
    return { ok: false, code: 'FALLBACK_STALE', reason: 'stale_before_dispatch' };
  }
  const visitCheck = await validateVisitStillEnRoute(conn, scheduledServiceId, row.customer_id, row.created_at);
  if (!visitCheck.ok) {
    return { ok: false, code: 'FALLBACK_VISIT_CHANGED', reason: visitCheck.reason };
  }
  const recipCheck = await verifyRecipientAndPrefs(conn, row, scheduledServiceId, deps);
  if (!recipCheck.ok) {
    return { ok: false, code: 'FALLBACK_RECIPIENT_CHANGED', reason: recipCheck.action };
  }
  return { ok: true };
}

async function dispatchFallbackResend(conn, claimId, ctx, deps) {
  const { sid, row, strippedBody, scheduledServiceId, identityTrustLevel, mode } = ctx;
  if (mode === 'shadow') {
    await settleClaim(conn, claimId, { outcome: 'shadow_would_send', reason: 'shadow_mode' });
    logger.info(`[sms-30007-fallback] shadow would resend link-free tech_en_route for visit=${scheduledServiceId}`);
    return { action: 'shadow_would_send' };
  }

  const sendCustomerMessage = deps.sendCustomerMessage
    || require('./send-customer-message').sendCustomerMessage;
  const sendResult = await sendCustomerMessage({
    to: row.to_phone,
    body: strippedBody,
    channel: 'sms',
    audience: 'customer',
    purpose: 'tech_en_route',
    customerId: row.customer_id,
    appointmentId: scheduledServiceId,
    identityTrustLevel,
    preProviderCheck: () => verifyAtProviderBoundary(conn, row, scheduledServiceId, deps),
    metadata: {
      original_message_type: 'tech_en_route',
      templateKey: 'tech_en_route',
      notificationEventKey: `sms-30007-fallback:${sid}`,
      fromNumber: row.from_phone || undefined,
      sms_30007_fallback: true,
      fallback_for_twilio_sid: sid,
    },
  });
  return settleSendOutcome(conn, claimId, scheduledServiceId, sendResult);
}

async function runFallbackFlow(event, callback, mode, deps, state) {
  const conn = deps.db || db;
  const priorFallback = await conn('sms_30007_fallback_claims')
    .where({ fallback_twilio_sid: event.sid })
    .first('id');
  if (priorFallback) return { action: 'skip_already_fallback' };

  const row = await excludeUnresolvedSendReservations(
    conn('sms_log').where({ twilio_sid: event.sid }),
  ).first('id', 'customer_id', 'direction', 'status', 'from_phone', 'to_phone', 'message_type', 'message_body', 'metadata', 'created_at');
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
  state.claimed = true;

  return dispatchFallbackResend(conn, claimId, {
    sid: event.sid,
    row,
    strippedBody: rowCheck.strippedBody,
    scheduledServiceId,
    identityTrustLevel: recipCheck.identityTrustLevel,
    mode,
  }, deps);
}

async function handleSms30007Fallback(callback = {}, deps = {}) {
  const state = { claimed: false };
  try {
    const event = parseCallbackEvent(callback);
    if (!event) return { action: 'ignore' };
    const mode = (deps.getMode || sms30007LinkFallbackMode)();
    if (mode === 'off') return { action: 'gate_off' };
    return await runFallbackFlow(event, callback, mode, deps, state);
  } catch (err) {
    const code = (err && (err.code || err.name)) || 'error';
    logger.error(`[sms-30007-fallback] handler error: ${code}`);
    if (!state.claimed) retryLater(callback, deps);
    return { action: 'error' };
  }
}

module.exports = {
  handleSms30007Fallback,
  stripEnRouteTrackingLink,
  resolveIdentityTrust,
  MAX_AGE_MS,
};
