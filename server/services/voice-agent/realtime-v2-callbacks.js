/** Waves Front Desk V2 — Staff callback prioritization, 30-business-minute SLA alarm, zero AI outbound calls. */
const logger = require('../logger');
const { voiceRealtimeV2Live } = require('../../config/feature-gates');
const { etParts, etDateString, addETDays } = require('../../utils/datetime-et');

const OVERDUE_BUSINESS_MINUTES = 30, BIZ_START_MIN = 480, BIZ_END_MIN = 1080, LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
const PRIORITY_RANK = Object.freeze({ urgent: 3, booked_needs_confirm: 2, standard: 1 });
const PRIORITY_LABEL = Object.freeze({ urgent: 'URGENT callback', booked_needs_confirm: 'Confirm booking callback', standard: 'Staff callback' });
const URGENT_RE = /\b(swarm|emergency|infest|biting|stung|wasps?|hornet|bed\s*bug|flea)\b/i;
const NEGATED_STOP_RE = /\b(?:don'?t|do not|never|not)\s+(?:(?:ever|really|actually|want(?:ed)?|wanna|wish(?:ed)?|liked?|intend(?:ed)?|plan(?:ned)?|meant?|need(?:ed)?|cared?|going|trying|tried|to)\s+){0,4}(?:stop|quit|cease|unsubscribe|remove|opt\s+(?:me|us)?\s*out)\b/gi;
const STOP_HEAD_RE = /\b(?:don'?t|do not|stop|never|no more|no longer|quit|cease|remove|unsubscribe|opt(?:\s+(?:me|us))?\s*out|take\s+(?:me|us|[^,;.!?]{0,20}?)\s+off|leave\s+(?:me|us)\s+alone)\b/i;
const PHONE_CH_RE = /\b(?:calls?|calling|phone(?!\s+number)|telephone)\b/i;
const OTHER_CH_RE = /\b(?:text\w*|sms|messag\w*|e-?mail\w*)\b/i;
const TOTAL_STOP_RE = /\b(?:contact\w*|communicat\w*|reach\w*|bother\w*|remove\b|unsubscribe\b|opt(?:\s+(?:me|us))?\s*out\b|leave\s+(?:me|us)\s+alone|take\s+(?:me|us|[^,;.!?]{0,20}?)\s+off)\b/i;
const POS_DONT_CALL_RE = /\b(?:don'?t|do not|never)\s+(?:ever\s+)?(?:forget|fail|hesitate)\s+to\s+call\b/i;

const sanitizeText = (v, max = 220) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, max);
const errCode = (err) => String((err && (err.code || err.name)) || 'error').replace(/[^\w.-]/g, '').slice(0, 32);
const parseMeta = (m) => (typeof m === 'string' ? (() => { try { return JSON.parse(m); } catch { return {}; } })() : (m || {}));

function inspectStopClause(c) {
  const [stopped, kept = ''] = c.split(/\s+\b(?:except(?:\s+for)?|other than|besides|unless|only)\b/i);
  const keptPhone = PHONE_CH_RE.test(kept);
  const bareNoCall = /\bno\s+(?:more\s+)?(?:phone\s+)?calls?(?:\s+please)?$/i.test(stopped.trim());
  const head = STOP_HEAD_RE.test(stopped);
  const declinedPhone = bareNoCall || (head && !POS_DONT_CALL_RE.test(stopped) && PHONE_CH_RE.test(stopped) && !keptPhone);
  const totalStop = head && TOTAL_STOP_RE.test(stopped) && !OTHER_CH_RE.test(stopped) && !keptPhone;
  return { declinedPhone, totalStop, keptPhone };
}

function isPhoneCallbackSuppressed(args = {}) {
  const pref = String(args.preferred_contact_method || '').trim().toLowerCase();
  if (pref === 'email') return true;
  const cleaned = String(args.contact_preference || '').trim().replace(NEGATED_STOP_RE, 'KEEP');
  if (!cleaned) return args.do_not_contact_request === true && pref !== 'phone';
  const clauses = cleaned.split(/[,;.!?—–]+|\s+\b(?:but|instead|however|rather)\b\s*/i).map((c) => c.trim()).filter(Boolean);
  let declinedPhone = false, totalStop = false, keptPhoneInText = /\b(?:call\s+(?:me|us)|phone\s+(?:me|us)|by\s+phone|just\s+call)\b/i.test(cleaned);
  for (const r of clauses.map(inspectStopClause)) {
    declinedPhone = declinedPhone || r.declinedPhone;
    totalStop = totalStop || r.totalStop;
    keptPhoneInText = keptPhoneInText || r.keptPhone;
  }
  return declinedPhone || (totalStop && !keptPhoneInText);
}

function isCallbackEligible({ closeState, liveMeta = {}, fromPhone = null } = {}) {
  if (!liveMeta || liveMeta.mode !== 'production' || liveMeta.engine !== 'realtime_v2') return false;
  if (liveMeta.contact_restricted === true || liveMeta.callback_eligible !== true) return false;
  if (!['callback_owed', 'no_action'].includes(closeState)) return false;
  return !(closeState === 'no_action' && !fromPhone && !liveMeta.turns);
}

function classifyCallbackPriority({ closeState, urgent = false, bookedNeedsConfirm = false, summary = '' } = {}) {
  if (urgent === true || URGENT_RE.test(String(summary || ''))) return { priority: 'urgent', rank: PRIORITY_RANK.urgent };
  if (bookedNeedsConfirm === true || closeState === 'booked') return { priority: 'booked_needs_confirm', rank: PRIORITY_RANK.booked_needs_confirm };
  return { priority: 'standard', rank: PRIORITY_RANK.standard };
}

function businessMinutesBetween(startInput, endInput = new Date()) {
  const start = startInput instanceof Date ? startInput : new Date(startInput);
  const end = endInput instanceof Date ? endInput : new Date(endInput);
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || start >= end) return 0;
  const startDateStr = etDateString(start), endDateStr = etDateString(end), startP = etParts(start), endP = etParts(end);
  let total = 0, cur = start;
  for (let steps = 0; steps < 31; steps += 1) {
    const curDate = etDateString(cur), p = steps === 0 ? startP : etParts(cur);
    if (p.dayOfWeek >= 1 && p.dayOfWeek <= 5) {
      const lo = Math.max(BIZ_START_MIN, curDate === startDateStr ? startP.hour * 60 + startP.minute : BIZ_START_MIN);
      const hi = Math.min(BIZ_END_MIN, curDate === endDateStr ? endP.hour * 60 + endP.minute : BIZ_END_MIN);
      if (hi > lo) total += hi - lo;
    }
    if (curDate >= endDateStr) break;
    cur = addETDays(cur, 1);
  }
  return total;
}

async function sendLeadBell(notify, opts, card, cleanSummary) {
  const label = opts.callerName || (opts.fromPhone ? String(opts.fromPhone).slice(-4) : 'Caller');
  try {
    return Boolean(await notify.notifyAdmin('lead', `${PRIORITY_LABEL[card.priority]}: ${label}`, cleanSummary, {
      dedupeKey: `voice_v2_callback:${opts.callSid}`, dedupeOpenOnly: false,
      link: card.lead_id ? `/admin/leads?leadId=${card.lead_id}` : '/admin/communications',
      metadata: { priority: card.priority, rank: card.rank, callSid: opts.callSid, leadId: card.lead_id, outboundAiCall: false, triggerKey: 'voice_v2_callback_card' },
    }));
  } catch (err) { logger.warn(`[voice-v2-callbacks] lead notify failed callSid=${opts.callSid} code=${errCode(err)}`); return false; }
}

async function stampJsonPath(conn, callSid, pathSql, val) {
  await conn('call_log').where({ twilio_call_sid: callSid }).update({
    metadata: conn.raw(`jsonb_set(jsonb_set(COALESCE(metadata, '{}'::jsonb), '{gpt_live}', COALESCE(metadata->'gpt_live', '{}'::jsonb), true), '${pathSql}', ?::jsonb, true)`, [JSON.stringify(val)]),
    updated_at: new Date(),
  });
}

async function notifyAndStampBell(db, notify, bellOpts, card, summary, stampedAt = new Date()) {
  if (!await sendLeadBell(notify, bellOpts, card, summary)) return false;
  card.notified_at = stampedAt.toISOString();
  await stampJsonPath(db, bellOpts.callSid, '{gpt_live,callback_card,notified_at}', card.notified_at).catch(() => {});
  return true;
}

async function resolveCallLogId(db, callSid, explicitId) {
  if (explicitId) return explicitId;
  return (await db('call_log').where({ twilio_call_sid: callSid }).first('id').catch(() => null))?.id || null;
}

async function ensureCommitmentCard(db, { callLogId, card, cleanSummary }) {
  if (!callLogId) return false;
  try {
    const { upsertCommitments } = require('../call-commitments'), callbackCards = require('../callback-cards');
    const res = await upsertCommitments(db, callLogId, [{
      party: 'waves', kind: 'callback', channel: 'call', origin: 'realtime_v2',
      description: `[${card.priority}] ${cleanSummary}`.slice(0, 2000), due_at: null, due_basis: null, confidence: 0.95, evidence: [],
    }], { generation: null, extractorVersion: 'realtime-v2' });
    if (res?.written && callbackCards.enabled()) await callbackCards.prepareCallbackCards(db, { callId: callLogId });
    return Boolean(res?.written);
  } catch (err) { logger.warn(`[voice-v2-callbacks] commitment write failed callId=${callLogId} code=${errCode(err)}`); return false; }
}

async function createVoiceV2CallbackCard(opts = {}) {
  if (!voiceRealtimeV2Live()) return { skipped: true, reason: 'gate_off' };
  const callSid = opts.callSid;
  if (!callSid) return { skipped: true, reason: 'missing_call_sid' };
  if (opts.contactRestricted === true) return { skipped: true, reason: 'contact_restricted' };
  const db = opts.db || require('../../models/db'), notify = opts.notificationService || require('../notification-service');
  const closeState = opts.closeState || 'callback_owed', leadId = opts.capturedLeadId || null;
  const nowDate = opts.now instanceof Date ? opts.now : new Date(opts.now || Date.now());
  const { priority, rank } = classifyCallbackPriority({ closeState, urgent: opts.urgent, bookedNeedsConfirm: opts.bookedNeedsConfirm, summary: opts.summary });
  const cleanSummary = sanitizeText(opts.summary) || 'Caller disconnected before booking';
  const card = { status: 'pending', priority, rank, close_state: closeState, lead_id: leadId, created_at: nowDate.toISOString(), summary: cleanSummary, outbound_ai_call: false };
  try {
    await db('call_log').where({ twilio_call_sid: callSid }).whereRaw("(metadata->'gpt_live'->'callback_card') IS NULL").update({
      metadata: db.raw("jsonb_set(jsonb_set(COALESCE(metadata, '{}'::jsonb), '{gpt_live}', COALESCE(metadata->'gpt_live', '{}'::jsonb), true), '{gpt_live,callback_card}', ?::jsonb, true)", [JSON.stringify(card)]),
      updated_at: new Date(),
    });
  } catch (err) { logger.warn(`[voice-v2-callbacks] card write failed callSid=${callSid} code=${errCode(err)}`); return { skipped: false, persisted: false, card }; }
  const commitmentSynced = await ensureCommitmentCard(db, { callLogId: await resolveCallLogId(db, callSid, opts.callLogId), card, cleanSummary });
  if (commitmentSynced) { card.commitment_synced = true; await stampJsonPath(db, callSid, '{gpt_live,callback_card,commitment_synced}', true).catch(() => {}); }
  const notified = await notifyAndStampBell(db, notify, opts, card, cleanSummary, nowDate);
  return { skipped: false, persisted: true, notified, commitmentSynced, card };
}

async function isCallbackSettled(db, row) {
  if (row.id) {
    const doneCommit = await db('call_commitments').where({ call_log_id: row.id, party: 'waves', kind: 'callback' }).whereIn('status', ['fulfilled', 'dismissed']).first('id').catch(() => null);
    if (doneCommit) return true;
  }
  const doneBell = await db('notifications').where({ recipient_type: 'admin' })
    .whereIn(db.raw("metadata->>'dedupeKey'"), [`voice_v2_callback:${row.twilio_call_sid}`, `voice_v2_callback_overdue:${row.twilio_call_sid}`])
    .whereNotNull('done_at').whereRaw("COALESCE(done_by, '') NOT IN ('retention', 'quiet-72h')").first('id').catch(() => null);
  return Boolean(doneBell);
}

async function closeSettledCallback(db, row) {
  const callSid = typeof row === 'string' ? row : row.twilio_call_sid;
  const callLogId = typeof row === 'string' ? null : (row.id || null);
  try {
    await db.transaction(async (trx) => {
      if (callLogId) await require('../../utils/triage-locks').lockTriageCall(trx, callLogId);
      await stampJsonPath(trx, callSid, '{gpt_live,callback_card,status}', 'fulfilled');
      await trx('notifications').where({ recipient_type: 'admin' })
        .whereIn(trx.raw("metadata->>'dedupeKey'"), [`voice_v2_callback:${callSid}`, `voice_v2_callback_overdue:${callSid}`])
        .whereNull('done_at').update({ done_at: new Date(), read_at: trx.raw('COALESCE(read_at, NOW())') });
      if (callLogId) {
        await trx('call_commitments').where({ call_log_id: callLogId, party: 'waves', kind: 'callback', status: 'open' })
          .update({ human_state: 'confirmed', status: 'fulfilled', fulfillment: JSON.stringify({ kind: 'manual', basis: 'admin_bell_closed' }), fulfilled_at: new Date(), updated_at: new Date() });
      }
    });
  } catch (err) { logger.warn(`[voice-v2-callbacks] settle write failed callSid=${callSid} code=${errCode(err)}`); }
}

async function syncExistingCard(row, card, leadId, opts) {
  const summary = sanitizeText(card.summary || row.call_summary) || 'Pending staff callback';
  if (!card.commitment_synced && row.id && await ensureCommitmentCard(opts.db, { callLogId: row.id, card, cleanSummary: summary })) {
    card.commitment_synced = true;
    await stampJsonPath(opts.db, row.twilio_call_sid, '{gpt_live,callback_card,commitment_synced}', true).catch(() => {});
  }
  if (!card.notified_at) await notifyAndStampBell(opts.db, opts.notificationService, { callSid: row.twilio_call_sid, fromPhone: row.from_phone || null }, { ...card, lead_id: card.lead_id || leadId }, summary).then((ok) => { if (ok) card.notified_at = new Date().toISOString(); });
  return card;
}

async function reconcileRowCard(row, meta, opts) {
  const gptLive = meta.gpt_live || {}, leadId = meta.relay_lead_id || gptLive.callback_card?.lead_id || null;
  if (gptLive.callback_card) return syncExistingCard(row, gptLive.callback_card, leadId, opts);
  if (!isCallbackEligible({ closeState: gptLive.close_state, liveMeta: gptLive, fromPhone: row.from_phone })) return null;
  const res = await createVoiceV2CallbackCard({
    db: opts.db, notificationService: opts.notificationService, callLogId: row.id, callSid: row.twilio_call_sid, capturedLeadId: leadId,
    closeState: gptLive.close_state, fromPhone: row.from_phone || null, summary: row.call_summary || null,
    bookedNeedsConfirm: gptLive.booking_pending === true, contactRestricted: gptLive.contact_restricted === true, now: row.created_at,
  });
  return res.persisted ? res.card : null;
}

async function sweepOverdueVoiceV2Callbacks(opts = {}) {
  if (!voiceRealtimeV2Live()) return { skipped: true, checked: 0, overdue: 0, alerted: 0 };
  const db = opts.db || require('../../models/db'), notify = opts.notificationService || require('../notification-service');
  const nowDate = opts.now instanceof Date ? opts.now : new Date(opts.now || Date.now()), cutoff = new Date(nowDate.getTime() - LOOKBACK_MS);
  const rows = await db('call_log')
    .whereRaw("metadata->'gpt_live'->>'mode' = ?", ['production']).whereRaw("metadata->'gpt_live'->>'engine' = ?", ['realtime_v2'])
    .whereRaw("COALESCE(metadata->'gpt_live'->>'contact_restricted', 'false') <> 'true'")
    .whereIn(db.raw("metadata->'gpt_live'->>'close_state'"), ['callback_owed', 'no_action'])
    .where((q) => q.whereRaw("metadata->'gpt_live'->'callback_card'->>'status' = ?", ['pending'])
      .orWhere((q2) => q2.whereRaw("(metadata->'gpt_live'->'callback_card') IS NULL").where('created_at', '>=', cutoff).whereRaw("metadata->'gpt_live'->>'callback_eligible' = ?", ['true'])))
    .select('id', 'twilio_call_sid', 'created_at', 'from_phone', 'call_summary', 'metadata');

  let overdue = 0, alerted = 0;
  for (const row of rows) {
    const meta = parseMeta(row.metadata);
    if (await isCallbackSettled(db, row)) { await closeSettledCallback(db, row); continue; }
    const card = await reconcileRowCard(row, meta, { db, notificationService: notify });
    if (!card) continue;
    const mins = businessMinutesBetween(card.created_at || row.created_at, nowDate);
    if (mins < OVERDUE_BUSINESS_MINUTES) continue;
    overdue += 1;
    try {
      await notify.notifyAdmin('alert', `Overdue voice callback (${mins} biz min)`, sanitizeText(card.summary || row.call_summary) || 'Pending staff callback', {
        dedupeKey: `voice_v2_callback_overdue:${row.twilio_call_sid}`, dedupeOpenOnly: true,
        link: (card.lead_id || meta.relay_lead_id) ? `/admin/leads?leadId=${card.lead_id || meta.relay_lead_id}` : '/admin/communications',
        metadata: { callSid: row.twilio_call_sid, overdueBizMins: mins, priority: card.priority || 'standard', outboundAiCall: false },
      });
      alerted += 1;
    } catch (err) { logger.warn(`[voice-v2-callbacks] overdue alert failed callSid=${row.twilio_call_sid} code=${errCode(err)}`); }
  }
  return { skipped: false, checked: rows.length, overdue, alerted };
}

function resolveStaffRingTimeoutSec(routingConfig = {}, now = new Date()) {
  const base = Number(routingConfig?.ringTimeoutSec) || 30;
  const { isV2ProductionActive, isAfterHoursOrWeekendET, resolveStagedDaytimeOverflowSec } = require('../voice-route-decision');
  if (!isV2ProductionActive(routingConfig)) return base;
  return isAfterHoursOrWeekendET(now) ? base : resolveStagedDaytimeOverflowSec(routingConfig);
}

function maybeCreateFromLiveComplete({ db, callSid, liveMeta, row, body, notificationService } = {}) {
  const meta = parseMeta(row && row.metadata), fromPhone = (row && row.from_phone) || (body && body.From) || null;
  if (!callSid || !isCallbackEligible({ closeState: liveMeta && liveMeta.close_state, liveMeta, fromPhone })) return Promise.resolve({ skipped: true });
  return createVoiceV2CallbackCard({
    db, notificationService, callLogId: (row && row.id) || null, callSid, closeState: liveMeta.close_state, capturedLeadId: meta.relay_lead_id || null,
    bookedNeedsConfirm: liveMeta.booking_pending === true, fromPhone, summary: (row && row.call_summary) || null,
  }).catch((err) => logger.warn(`[voice-v2-callbacks] live-complete card failed callSid=${callSid} code=${errCode(err)}`));
}

module.exports = {
  OVERDUE_BUSINESS_MINUTES, PRIORITY_RANK, classifyCallbackPriority, businessMinutesBetween,
  isCallbackEligible, isPhoneCallbackSuppressed, resolveStaffRingTimeoutSec, createVoiceV2CallbackCard, maybeCreateFromLiveComplete, sweepOverdueVoiceV2Callbacks,
};
