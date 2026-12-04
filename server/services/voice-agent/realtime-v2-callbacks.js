/** Waves Front Desk V2 — Staff callback prioritization, 30-business-minute SLA alarm, zero AI outbound calls. */
const logger = require('../logger');
const { voiceRealtimeV2Live } = require('../../config/feature-gates');
const { etParts, etDateString, addETDays } = require('../../utils/datetime-et');

const OVERDUE_BUSINESS_MINUTES = 30;
const BIZ_START_MIN = 8 * 60;
const BIZ_END_MIN = 17 * 60;
const LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
const PRIORITY_RANK = Object.freeze({ urgent: 3, booked_needs_confirm: 2, standard: 1 });
const URGENT_RE = /\b(swarm|emergency|infest|biting|stung|wasps?|hornet|bed\s*bug|flea)\b/i;

function classifyCallbackPriority({ closeState, urgent = false, bookedNeedsConfirm = false, summary = '' } = {}) {
  if (urgent === true || URGENT_RE.test(String(summary || ''))) return { priority: 'urgent', rank: PRIORITY_RANK.urgent };
  if (bookedNeedsConfirm === true || closeState === 'booked') return { priority: 'booked_needs_confirm', rank: PRIORITY_RANK.booked_needs_confirm };
  return { priority: 'standard', rank: PRIORITY_RANK.standard };
}

function businessMinutesBetween(startInput, endInput = new Date()) {
  const start = startInput instanceof Date ? startInput : new Date(startInput);
  const end = endInput instanceof Date ? endInput : new Date(endInput);
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || start >= end) return 0;
  const startDateStr = etDateString(start);
  const endDateStr = etDateString(end);
  const startP = etParts(start);
  const endP = etParts(end);
  let total = 0;
  let cur = start;
  for (let steps = 0; steps < 31; steps += 1) {
    const curDate = etDateString(cur);
    const p = steps === 0 ? startP : etParts(cur);
    if (p.dayOfWeek >= 1 && p.dayOfWeek <= 5) {
      const sMin = curDate === startDateStr ? startP.hour * 60 + startP.minute : BIZ_START_MIN;
      const eMin = curDate === endDateStr ? endP.hour * 60 + endP.minute : BIZ_END_MIN;
      const lo = Math.max(BIZ_START_MIN, sMin);
      const hi = Math.min(BIZ_END_MIN, eMin);
      if (hi > lo) total += hi - lo;
    }
    if (curDate >= endDateStr) break;
    cur = addETDays(cur, 1);
  }
  return total;
}

const PRIORITY_LABEL = Object.freeze({ urgent: 'URGENT callback', booked_needs_confirm: 'Confirm booking callback', standard: 'Staff callback' });
const sanitizeText = (v, max = 220) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, max);

async function createVoiceV2CallbackCard(opts = {}) {
  if (!voiceRealtimeV2Live()) return { skipped: true, reason: 'gate_off' };
  const callSid = opts.callSid;
  if (!callSid) return { skipped: true, reason: 'missing_call_sid' };
  const db = opts.db || require('../../models/db');
  const notify = opts.notificationService || require('../notification-service');
  const closeState = opts.closeState || 'callback_owed';
  const leadId = opts.capturedLeadId || null;
  const nowDate = opts.now instanceof Date ? opts.now : new Date(opts.now || Date.now());
  const { priority, rank } = classifyCallbackPriority({ closeState, urgent: opts.urgent, bookedNeedsConfirm: opts.bookedNeedsConfirm, summary: opts.summary });
  const cleanSummary = sanitizeText(opts.summary) || 'Caller disconnected before booking';
  const card = { status: 'pending', priority, rank, close_state: closeState, lead_id: leadId, created_at: nowDate.toISOString(), summary: cleanSummary, outbound_ai_call: false };
  await db('call_log').where({ twilio_call_sid: callSid })
    .whereRaw("(metadata->'gpt_live'->'callback_card') IS NULL")
    .update({
      metadata: db.raw("jsonb_set(jsonb_set(COALESCE(metadata, '{}'::jsonb), '{gpt_live}', COALESCE(metadata->'gpt_live', '{}'::jsonb), true), '{gpt_live,callback_card}', ?::jsonb, true)", [JSON.stringify(card)]),
      updated_at: new Date(),
    }).catch((err) => logger.warn(`[voice-v2-callbacks] card write failed callSid=${callSid}: ${err.message}`));

  const label = opts.callerName || (opts.fromPhone ? String(opts.fromPhone).slice(-4) : 'Caller');
  await notify.notifyAdmin('lead', `${PRIORITY_LABEL[priority]}: ${label}`, cleanSummary, {
    dedupeKey: `voice_v2_callback:${callSid}`,
    dedupeOpenOnly: false,
    link: leadId ? `/admin/leads?leadId=${leadId}` : '/admin/communications',
    metadata: { priority, rank, callSid, leadId, outboundAiCall: false, triggerKey: 'voice_v2_callback_card' },
  });
  return { skipped: false, card };
}

async function sweepOverdueVoiceV2Callbacks({
  db = require('../../models/db'),
  notificationService = require('../notification-service'),
  now = new Date(),
} = {}) {
  if (!voiceRealtimeV2Live()) return { skipped: true, checked: 0, overdue: 0, alerted: 0 };
  const nowDate = now instanceof Date ? now : new Date(now);
  const cutoff = new Date(nowDate.getTime() - LOOKBACK_MS);
  const rows = await db('call_log')
    .where('created_at', '>=', cutoff)
    .whereRaw("metadata->'gpt_live'->>'engine' = ?", ['realtime_v2'])
    .whereIn(db.raw("metadata->'gpt_live'->>'close_state'"), ['callback_owed', 'no_action'])
    .whereRaw("metadata->'gpt_live'->'callback_card'->>'status' = ?", ['pending'])
    .select('twilio_call_sid', 'created_at', 'call_summary', 'metadata');

  let overdue = 0;
  let alerted = 0;
  for (const row of rows) {
    const meta = typeof row.metadata === 'string' ? (() => { try { return JSON.parse(row.metadata); } catch { return {}; } })() : (row.metadata || {});
    const card = meta?.gpt_live?.callback_card || {};
    const mins = businessMinutesBetween(card.created_at || row.created_at, nowDate);
    if (mins < OVERDUE_BUSINESS_MINUTES) continue;
    overdue += 1;
    try {
      await notificationService.notifyAdmin(
        'alert',
        `Overdue voice callback (${mins} biz min)`,
        String(card.summary || row.call_summary || 'Pending staff callback from Realtime V2 call').slice(0, 220),
        {
          dedupeKey: `voice_v2_callback_overdue:${row.twilio_call_sid}`,
          dedupeOpenOnly: true,
          link: card.lead_id ? `/admin/leads?leadId=${card.lead_id}` : '/admin/communications',
          metadata: { callSid: row.twilio_call_sid, overdueBizMins: mins, priority: card.priority || 'standard', outboundAiCall: false },
        },
      );
      alerted += 1;
    } catch (err) {
      logger.warn(`[voice-v2-callbacks] overdue alert failed callSid=${row.twilio_call_sid}: ${err.message}`);
    }
  }
  return { skipped: false, checked: rows.length, overdue, alerted };
}

function resolveStaffRingTimeoutSec(routingConfig = {}, now = new Date()) {
  const base = Number(routingConfig?.ringTimeoutSec) || 30;
  if (!voiceRealtimeV2Live()) return base;
  const { isAfterHoursOrWeekendET, resolveStagedDaytimeOverflowSec } = require('../voice-route-decision');
  return isAfterHoursOrWeekendET(now) ? base : resolveStagedDaytimeOverflowSec(routingConfig);
}

function maybeCreateFromLiveComplete({ db, callSid, liveMeta, row, body } = {}) {
  if (!callSid || !liveMeta || liveMeta.mode !== 'production' || liveMeta.engine !== 'realtime_v2') return Promise.resolve({ skipped: true });
  if (!['callback_owed', 'no_action'].includes(liveMeta.close_state)) return Promise.resolve({ skipped: true });
  return createVoiceV2CallbackCard({
    db, callSid, closeState: liveMeta.close_state,
    fromPhone: (row && row.from_phone) || (body && body.From) || null,
    summary: (row && row.call_summary) || null,
  }).catch((err) => logger.warn(`[voice-v2-callbacks] live-complete card failed callSid=${callSid}: ${err.message}`));
}

module.exports = {
  OVERDUE_BUSINESS_MINUTES, PRIORITY_RANK, classifyCallbackPriority, businessMinutesBetween,
  resolveStaffRingTimeoutSec, createVoiceV2CallbackCard, maybeCreateFromLiveComplete, sweepOverdueVoiceV2Callbacks,
};
