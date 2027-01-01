'use strict';

/**
 * 30-Minute Stall Reply Follow-Up Tracker.
 *
 * Detects when staff sent a short stall reply ("Checking on it now",
 * "Let me check", etc.) and 30+ OPEN minutes (reusing Waves' canonical
 * 8 AM–8 PM ET open-hours & closed-days calendar from followup-sla-watcher.js)
 * have elapsed with no subsequent manual outbound text or customer call.
 *
 * Raises ONE deduped admin alert per overdue stall SMS (`sms-stall-overdue:<id>`).
 * Sends ZERO customer messages ($0/mo).
 */

const db = require('../models/db');
const logger = require('./logger');
const { followUpDueAt, loadSlaCalendar } = require('./followup-sla-watcher');
const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');
const { phoneIdentityKey } = require('../utils/phone');
const { fullName, safeName, fitAction } = require('./admin-alert-names');
const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
const {
  operatorReplySql,
  smsDeliveredSql,
  personCallBackSql,
  connectedOutboundCallSql,
  STAFF_CALL_SOURCES,
} = require('./staff-contact');

const DEFAULT_OPEN_MINUTES = 30;
// 7-day lookback covers multi-day holiday/weekend closures so stalls sent before
// consecutive closed days never age out before 30 open minutes elapse.
const LOOKBACK_HOURS = 7 * 24;
const STALL_MAX_CHARS = 180;
const STALL_RE = /\b(checking (?:on (?:it|that|this)|with (?:the |my |our )?(?:tech|office|team|billing|him|her))|let me check|i(?:'ll| will) check|looking into (?:it|that|this)|look into (?:it|that|this)|check with (?:the |my |our )?(?:tech|office|team|billing|him|her)|get(?:ting)? back to you|take a look|one moment|bear with me|still checking|still looking)\b/i;
const SUBSTANTIVE_RE = /\b(confirmed|scheduled|booked|rescheduled|all set|paid|refunded|credited|updated|canceled|cancelled|on the way|en route|arriving)\b/i;

function isUnresolvedStallText(text) {
  const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
  if (!cleaned || cleaned.length > STALL_MAX_CHARS) return false;
  if (SUBSTANTIVE_RE.test(cleaned)) return false;
  return STALL_RE.test(cleaned);
}

function sameThread(phoneA, phoneB) {
  const a = phoneIdentityKey(phoneA);
  const b = phoneIdentityKey(phoneB);
  if (!a || !b) return true;
  return a === b;
}

function hasLaterOutbound(stall, outbounds) {
  const stallMs = new Date(stall.created_at).getTime();
  return outbounds.some((o) => (
    o.id !== stall.id
    && String(o.customer_id) === String(stall.customer_id)
    && sameThread(stall.to_phone, o.to_phone)
    && new Date(o.created_at).getTime() > stallMs
    && Boolean(String(o.message_body || '').trim())
  ));
}

function hasLaterCall(stall, calls) {
  const stallMs = new Date(stall.created_at).getTime();
  return calls.some((c) => (
    String(c.customer_id) === String(stall.customer_id)
    && new Date(c.created_at).getTime() > stallMs
  ));
}

async function findOverdueStallThreads({
  conn = db,
  now = new Date(),
  openMinutes = DEFAULT_OPEN_MINUTES,
  calendar = null,
  _resolvedOut = [],
} = {}) {
  const since = new Date(now.getTime() - LOOKBACK_HOURS * 3600000);
  const outbounds = await excludeUnresolvedSendReservations(
    conn('sms_log')
      .where({ direction: 'outbound' })
      .whereRaw(operatorReplySql('sms_log'))
      .whereRaw(smsDeliveredSql('sms_log'))
      .whereNotNull('customer_id')
      .where('created_at', '>=', since),
  )
    .orderBy('created_at', 'asc')
    .select('id', 'customer_id', 'to_phone', 'message_body', 'created_at');

  const stalls = outbounds.filter((o) => isUnresolvedStallText(o.message_body));
  if (!stalls.length) return [];

  const slaCalendar = calendar || await loadSlaCalendar(conn, since, now);
  const customerIds = [...new Set(stalls.map((s) => s.customer_id))];
  const calls = await conn('call_log')
    .whereIn('customer_id', customerIds)
    .where('created_at', '>=', since)
    .whereRaw(`(
      (
        metadata->'customer_leg'->>'status' = 'completed'
        AND CASE WHEN metadata->'customer_leg'->>'duration_seconds' ~ '^[0-9]+$' THEN (metadata->'customer_leg'->>'duration_seconds')::numeric >= 60 ELSE FALSE END
        AND v2_extraction_status = 'valid'
        AND ai_extraction_enriched->'meta'->>'is_voicemail' = 'false'
      )
      OR (
        metadata->>'relatedCommitmentId' IS NULL
        AND COALESCE(metadata->>'callback_policy', '') <> 'card'
        AND (${personCallBackSql('call_log')} OR (call_log.source IN (${STAFF_CALL_SOURCES.map((s) => `'${s}'`).join(', ')}) AND ${connectedOutboundCallSql('call_log')}))
      )
    )`)
    .modify((q) => whereNotSandboxCall(q))
    .select('id', 'customer_id', 'created_at');

  const overdue = [];
  for (const stall of stalls) {
    if (hasLaterOutbound(stall, outbounds) || hasLaterCall(stall, calls)) {
      _resolvedOut.push(stall.id);
      continue;
    }
    let dueAt = null;
    try { dueAt = followUpDueAt(new Date(stall.created_at), slaCalendar, openMinutes); } catch { dueAt = null; }
    if (!dueAt || dueAt.getTime() > now.getTime()) continue;
    overdue.push({
      smsLogId: stall.id,
      customerId: stall.customer_id,
      stallSentAt: new Date(stall.created_at).toISOString(),
      dueAt: dueAt.toISOString(),
    });
  }
  return overdue;
}

async function retireResolvedStallAlerts(conn, resolvedIds, now) {
  if (!resolvedIds.length || typeof conn !== 'function') return 0;
  try {
    const notif = require('./notification-service');
    const keys = resolvedIds.map((id) => `sms-stall-overdue:${id}`);
    const q = notif._private.openToCloser(conn('notifications').where({ recipient_type: 'admin', category: 'sms' }), 'sms-stall-tracker');
    return Number(await q
      .whereRaw(`metadata->>'dedupeKey' IN (${keys.map(() => '?').join(', ')})`, keys)
      .update(notif._private.doneColumns({ by: 'sms-stall-tracker', resolution: 'Staff followed up on the text thread', at: now, keepExisting: true, conn }))) || 0;
  } catch { return 0; }
}

// One read for the whole list. A failed read leaves the alerts without names.
async function customerNames(conn, overdue) {
  const ids = [...new Set(overdue.map((item) => item.customerId))];
  const rows = await conn('customers').whereIn('id', ids).select('id', 'first_name', 'last_name').catch(() => []);
  return new Map(rows.map((row) => [String(row.id), safeName(fullName(row))]));
}

async function notifyOverdueStallThreads({
  conn = db,
  now = new Date(),
  openMinutes = DEFAULT_OPEN_MINUTES,
  calendar = null,
  raiseAlert = null,
} = {}) {
  const resolvedIds = [];
  const overdue = await findOverdueStallThreads({ conn, now, openMinutes, calendar, _resolvedOut: resolvedIds });
  const retired = await retireResolvedStallAlerts(conn, resolvedIds, now);
  if (!overdue.length) return { checked: 0, alerted: 0, retired };
  const emit = raiseAlert || require('./admin-alert-compose').raiseAdminAlert;
  const names = await customerNames(conn, overdue);
  let alerted = 0;
  for (const item of overdue) {
    try {
      const name = names.get(String(item.customerId));
      await emit(
        'sms',
        {
          area: 'Comms',
          action: name ? fitAction('Comms', name, [(who) => `text ${who} back`]) : 'Follow up on waiting text thread',
          why: 'A staff check-in text has waited over thirty open minutes with no follow-up reply or call yet.',
          severity: 'needs-you',
          who: 'person',
          promise: true,
          subject: { type: 'customer', id: String(item.customerId) },
          doneWhen: 'staff_replied',
          link: `/admin/communications?thread=${encodeURIComponent(String(item.customerId))}`,
        },
        {
          customerId: item.customerId,
          dedupeKey: `sms-stall-overdue:${item.smsLogId}`,
          metadata: {
            smsLogId: String(item.smsLogId),
            stallSentAt: item.stallSentAt,
            dueAt: item.dueAt,
          },
        },
      );
      alerted += 1;
    } catch {
      // Best-effort alerting; continue checking other overdue threads.
    }
  }
  return { checked: overdue.length, alerted, retired };
}

async function runSmsStallTrackerTick() {
  try {
    const { runExclusive } = require('../utils/cron-lock');
    return await runExclusive('sms-stall-tracker', () => notifyOverdueStallThreads());
  } catch (err) {
    logger.warn(`[sms-stall-tracker] tick failed: ${err.message}`);
    return { checked: 0, alerted: 0, error: true };
  }
}

module.exports = {
  DEFAULT_OPEN_MINUTES,
  isUnresolvedStallText,
  findOverdueStallThreads,
  notifyOverdueStallThreads,
  runSmsStallTrackerTick,
};
