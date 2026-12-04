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
const PHONE_CH_RE = /\b(?:calls?|calling|phone(?!\s+number)|telephone|llam\w*)\b/i, OTHER_CH_RE = /\b(?:text\w*|sms|messag\w*|e-?mail\w*)\b/i;
const TOTAL_STOP_RE = /\b(?:contact\w*|communicat\w*|reach\w*|bother\w*|remove\b|unsubscribe\b|opt(?:\s+(?:me|us))?\s*out\b|leave\s+(?:me|us)\s+alone|take\s+(?:me|us|[^,;.!?]{0,20}?)\s+off)\b/i;
const POS_DONT_CALL_RE = /\b(?:don'?t|do not|never)\s+(?:ever\s+)?(?:forget|fail|hesitate)\s+to\s+call\b/i, ONLY_NON_PHONE_RE = /\b(?:text|sms|e-?mail)s?\s+only\b|\bno\s+(?:me\s+)?llam\w*|\bsin\s+llamadas\b/i;
const FALLBACK_PERSON_DONE_SQL = "(done_by ~ '^[0-9]+$' OR done_by ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' OR done_by = 'claude')";
const sanitizeText = (v, max = 220) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, max);
const errCode = (err) => String((err && (err.code || err.name)) || 'error').replace(/[^\w.-]/g, '').slice(0, 32);
const parseMeta = (m) => (typeof m === 'string' ? (() => { try { return JSON.parse(m); } catch { return {}; } })() : (m || {}));
const whereCallBell = (q, conn, callSid) => q.where((w) => w.where(conn.raw("metadata->>'dedupeKey'"), `voice_v2_callback:${callSid}`).orWhereRaw("metadata->>'dedupeKey' LIKE ?", [`voice_v2_callback_overdue:${callSid}%`]));
const normalizeCallbackPhone = (raw) => { const { toE164, isLikelyE164 } = require('../../utils/phone'), e = toE164(raw); return isLikelyE164(e) ? e : null; };
function inspectStopClause(c) {
  if (ONLY_NON_PHONE_RE.test(c)) return { declinedPhone: true, totalStop: false, nonPhoneOnlyStop: true, keptPhone: false };
  const [stopped, kept = ''] = c.split(/\s+\b(?:except(?:\s+for)?|other than|besides|unless|only)\b/i);
  const keptPhone = PHONE_CH_RE.test(kept), head = STOP_HEAD_RE.test(stopped);
  const declinedPhone = ONLY_NON_PHONE_RE.test(stopped) || /\bno\s+(?:more\s+)?(?:phone\s+)?calls?(?:\s+please)?$/i.test(stopped.trim()) || (head && !POS_DONT_CALL_RE.test(stopped) && PHONE_CH_RE.test(stopped) && !keptPhone);
  const totalStop = head && TOTAL_STOP_RE.test(stopped) && !OTHER_CH_RE.test(stopped) && !keptPhone;
  const nonPhoneOnlyStop = head && OTHER_CH_RE.test(stopped) && !PHONE_CH_RE.test(stopped) && !TOTAL_STOP_RE.test(stopped);
  return { declinedPhone, totalStop, nonPhoneOnlyStop, keptPhone };
}
function isPhoneCallbackSuppressed(args = {}) {
  const pref = String(args.preferred_contact_method || '').trim().toLowerCase();
  if (pref === 'email' || pref === 'sms') return true;
  const cleaned = String(args.contact_preference || '').trim().replace(NEGATED_STOP_RE, 'KEEP');
  if (!cleaned) return args.do_not_contact_request === true;
  const results = cleaned.split(/[,;.!?—–]+|\s+\b(?:but|instead|however|rather)\b\s*/i).map((c) => c.trim()).filter(Boolean).map(inspectStopClause);
  const keptPhone = results.some((r) => r.keptPhone) || /\b(?:call\s+(?:me|us)|phone\s+(?:me|us)|by\s+phone|just\s+call)\b/i.test(cleaned);
  if (results.some((r) => r.declinedPhone) || (results.some((r) => r.totalStop) && !keptPhone)) return true;
  return args.do_not_contact_request === true && !keptPhone && !results.some((r) => r.nonPhoneOnlyStop);
}
function buildBridgeCallbackMeta({ isProduction, ready, callbackSuppressed, spamClassified, pendingBooked, closeState, fromPhone, callbackPhone }) {
  const fromE164 = normalizeCallbackPhone(fromPhone), cbE164 = normalizeCallbackPhone(callbackPhone), destPhone = cbE164 || fromE164 || null;
  const eligible = isProduction && ready && !callbackSuppressed && !spamClassified && ['callback_owed', 'no_action'].includes(closeState) && Boolean(destPhone);
  return { ...(pendingBooked ? { booking_pending: true } : {}), ...(callbackSuppressed ? { contact_restricted: true } : {}), ...(cbE164 && cbE164 !== fromE164 ? { callback_phone: cbE164 } : {}), ...(eligible ? { callback_eligible: true } : {}), ...(isProduction ? { mode: 'production' } : {}) };
}
function isCallbackEligible({ closeState, liveMeta = {}, fromPhone = null } = {}) {
  if (!liveMeta || liveMeta.mode !== 'production' || liveMeta.engine !== 'realtime_v2') return false;
  if (liveMeta.contact_restricted === true || liveMeta.callback_eligible !== true) return false;
  return ['callback_owed', 'no_action'].includes(closeState) && Boolean(normalizeCallbackPhone(fromPhone) || normalizeCallbackPhone(liveMeta.callback_phone));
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

async function stampJsonPath(conn, callSid, pathSql, val) {
  await conn('call_log').where({ twilio_call_sid: callSid }).update({ metadata: conn.raw(`jsonb_set(jsonb_set(COALESCE(metadata, '{}'::jsonb), '{gpt_live}', COALESCE(metadata->'gpt_live', '{}'::jsonb), true), '${pathSql}', ?::jsonb, true)`, [JSON.stringify(val)]), updated_at: new Date() });
}
async function notifyAndStampBell(db, notify, opts, card, summary, stampedAt = new Date()) {
  const label = opts.callerName || (opts.fromPhone ? String(opts.fromPhone).slice(-4) : 'Caller');
  let sent = null;
  try {
    sent = await notify.notifyAdmin('new_lead', `${PRIORITY_LABEL[card.priority]}: ${label}`, summary, { bell: true, dedupeKey: `voice_v2_callback:${opts.callSid}`, dedupeOpenOnly: false, link: card.lead_id ? `/admin/leads?leadId=${card.lead_id}` : '/admin/communications', metadata: { priority: card.priority, rank: card.rank, callSid: opts.callSid, leadId: card.lead_id, ...(opts.commitmentId ? { commitment_id: opts.commitmentId } : {}), outboundAiCall: false, triggerKey: 'relay_unbooked_call' } });
  } catch (err) { logger.warn(`[voice-v2-callbacks] lead notify failed callSid=${opts.callSid} code=${errCode(err)}`); }
  if (!sent || (!sent.id && !sent.notification?.id)) return false;
  card.notified_at = stampedAt.toISOString();
  await stampJsonPath(db, opts.callSid, '{gpt_live,callback_card,notified_at}', card.notified_at).catch(() => {});
  return true;
}
const resolveCallLogId = async (db, callSid, explicitId) => explicitId || (await db('call_log').where({ twilio_call_sid: callSid }).first('id').catch(() => null))?.id || null;
const commitScope = (callLogId, commitmentId) => (commitmentId ? { id: commitmentId } : { call_log_id: callLogId, commitment_key: 'waves:callback' });
async function lockSourceCall(trx, callLogId) {
  if (!callLogId) return;
  await require('../../utils/triage-locks').lockTriageCall(trx, callLogId);
  const q = trx('call_log').where({ id: callLogId });
  if (typeof q.forUpdate === 'function') q.forUpdate();
  await q.first('id').catch(() => null);
}
async function ensureCommitmentCard(db, { callLogId, commitmentId = null, card, cleanSummary }) {
  if (!callLogId) return { ok: false, commitmentId: null };
  try {
    return await db.transaction(async (trx) => {
      await lockSourceCall(trx, callLogId);
      const q = () => trx('call_commitments').where(commitScope(callLogId, commitmentId));
      let existing = await q().first('id'), ok = true;
      if (!existing) {
        const res = await require('../call-commitments').upsertCommitments(trx, callLogId, [{ party: 'waves', kind: 'callback', channel: 'call', origin: 'realtime_v2', description: `[${card.priority}] ${cleanSummary}`.slice(0, 2000), due_at: null, due_basis: null, confidence: 0.95, evidence: [] }], { generation: null, extractorVersion: 'realtime-v2' });
        ok = Boolean(res?.written); if (ok) existing = await q().first('id').catch(() => null);
      }
      if (ok && require('../callback-cards').enabled()) await require('../callback-cards').prepareCallbackCards(trx, { callId: callLogId });
      return { ok, commitmentId: existing?.id || null };
    });
  } catch (err) { logger.warn(`[voice-v2-callbacks] commitment write failed callId=${callLogId} code=${errCode(err)}`); return { ok: false, commitmentId: null }; }
}
async function createVoiceV2CallbackCard(opts = {}) {
  if (!voiceRealtimeV2Live()) return { skipped: true, reason: 'gate_off' };
  const callSid = opts.callSid;
  if (!callSid) return { skipped: true, reason: 'missing_call_sid' };
  if (opts.contactRestricted === true) return { skipped: true, reason: 'contact_restricted' };
  const db = opts.db || require('../../models/db'), notify = opts.notificationService || require('../notification-service'), closeState = opts.closeState || 'callback_owed', leadId = opts.capturedLeadId || null, nowDate = opts.now instanceof Date ? opts.now : new Date(opts.now || Date.now());
  const { priority, rank } = classifyCallbackPriority({ closeState, urgent: opts.urgent, bookedNeedsConfirm: opts.bookedNeedsConfirm, summary: opts.summary }), cleanSummary = sanitizeText(opts.summary) || 'Caller disconnected before booking';
  const card = { status: 'pending', priority, rank, close_state: closeState, lead_id: leadId, created_at: nowDate.toISOString(), summary: cleanSummary, outbound_ai_call: false };
  let inserted = 0;
  try {
    inserted = Number(await db('call_log').where({ twilio_call_sid: callSid }).whereRaw("(metadata->'gpt_live'->'callback_card') IS NULL").update({ metadata: db.raw("jsonb_set(jsonb_set(COALESCE(metadata, '{}'::jsonb), '{gpt_live}', COALESCE(metadata->'gpt_live', '{}'::jsonb), true), '{gpt_live,callback_card}', ?::jsonb, true)", [JSON.stringify(card)]), updated_at: new Date() }));
  } catch (err) { logger.warn(`[voice-v2-callbacks] card write failed callSid=${callSid} code=${errCode(err)}`); return { skipped: false, persisted: false, card }; }
  const { ok: commitmentSynced, commitmentId } = await ensureCommitmentCard(db, { callLogId: await resolveCallLogId(db, callSid, opts.callLogId), card, cleanSummary });
  if (commitmentSynced) {
    Object.assign(card, { commitment_synced: true, ...(commitmentId ? { commitment_id: commitmentId } : {}) });
    if (inserted > 0) await stampJsonPath(db, callSid, '{gpt_live,callback_card}', card).catch(() => {});
    else { await stampJsonPath(db, callSid, '{gpt_live,callback_card,commitment_synced}', true).catch(() => {}); if (commitmentId) await stampJsonPath(db, callSid, '{gpt_live,callback_card,commitment_id}', commitmentId).catch(() => {}); }
  }
  const notified = await notifyAndStampBell(db, notify, { ...opts, commitmentId }, card, cleanSummary, nowDate);
  return { skipped: false, persisted: true, notified, commitmentSynced, commitmentId, card };
}
async function fetchCommitment(conn, callLogId, commitmentId = null, lock = false) {
  if (!callLogId && !commitmentId) return null;
  const q = conn('call_commitments').where(commitScope(callLogId, commitmentId));
  if (lock && typeof q.forUpdate === 'function') q.forUpdate();
  return q.first('id', 'status', 'due_at', 'callback_due_at', 'reviewed_at', 'snoozed_until').catch(() => null);
}
async function isCallbackSettled(conn, row, commitRow, lock = false) {
  if (commitRow && ['fulfilled', 'dismissed'].includes(commitRow.status)) return true;
  const personDoneSql = require('../notification-service')._private?.PERSON_DONE_BY_SQL || FALLBACK_PERSON_DONE_SQL;
  const bq = whereCallBell(conn('notifications').where({ recipient_type: 'admin' }), conn, row.twilio_call_sid).whereNotNull('done_at').whereRaw(personDoneSql);
  if (commitRow?.status === 'open' && commitRow.reviewed_at) bq.where('done_at', '>', new Date(commitRow.reviewed_at));
  if (lock && typeof bq.forUpdate === 'function') bq.forUpdate();
  return Boolean(await bq.first('id').catch(() => null));
}
async function inspectAndCloseIfSettled(db, row, commitmentId = null) {
  try {
    return await db.transaction(async (trx) => {
      await lockSourceCall(trx, row.id);
      const commitRow = await fetchCommitment(trx, row.id, commitmentId, true);
      if (!await isCallbackSettled(trx, row, commitRow, true)) return { settled: false, commitRow };
      await trx('call_log').where({ twilio_call_sid: row.twilio_call_sid }).update({ metadata: trx.raw("jsonb_set(jsonb_set(COALESCE(metadata, '{}'::jsonb), '{gpt_live}', COALESCE(metadata->'gpt_live', '{}'::jsonb), true), '{gpt_live,callback_card}', COALESCE(metadata->'gpt_live'->'callback_card', '{}'::jsonb) || '{\"status\":\"fulfilled\"}'::jsonb, true)"), updated_at: new Date() });
      await whereCallBell(trx('notifications').where({ recipient_type: 'admin' }), trx, row.twilio_call_sid).whereNull('done_at').update({ done_at: new Date(), read_at: trx.raw('COALESCE(read_at, NOW())') });
      const targetId = commitRow?.id || commitmentId;
      if (targetId || row.id) await trx('call_commitments').where(commitScope(row.id, targetId)).where({ status: 'open' }).update({ human_state: 'confirmed', status: 'fulfilled', fulfillment: JSON.stringify({ kind: 'manual', basis: 'admin_bell_closed' }), fulfilled_at: new Date(), updated_at: new Date() });
      return { settled: true, commitRow };
    });
  } catch (err) { logger.warn(`[voice-v2-callbacks] settle write failed callSid=${row.twilio_call_sid} code=${errCode(err)}`); return { settled: false, commitRow: null }; }
}
const resolveCallCompletedAt = (row, meta) => {
  if (meta?.ended_at) { const d = new Date(meta.ended_at); if (!Number.isNaN(d.getTime())) return d; }
  const d = (row?.duration_seconds || row?.bridged_at) ? require('../call-commitments').callEndedAt?.(row) : null;
  if (d) return d;
  const c = row?.created_at ? new Date(row.created_at) : null;
  return c && !Number.isNaN(c.getTime()) ? new Date(c.getTime() + Math.max(0, Number(meta?.gpt_live?.usage_seconds) || 0) * 1000) : new Date();
};
async function syncExistingCard(row, card, leadId, commitRow, opts) {
  const summary = sanitizeText(card.summary || row.call_summary) || 'Pending staff callback';
  if (commitRow?.status === 'open' && card.status === 'fulfilled') { card.status = 'pending'; card.created_at = new Date(commitRow.reviewed_at || Date.now()).toISOString(); await stampJsonPath(opts.db, row.twilio_call_sid, '{gpt_live,callback_card}', card).catch(() => {}); }
  let cId = card.commitment_id || commitRow?.id || null;
  if ((!card.commitment_synced || !card.commitment_id) && row.id) {
    const sync = await ensureCommitmentCard(opts.db, { callLogId: row.id, commitmentId: cId, card, cleanSummary: summary });
    if (sync.ok) { cId = cId || sync.commitmentId; Object.assign(card, { commitment_synced: true, ...(cId ? { commitment_id: cId } : {}) }); await stampJsonPath(opts.db, row.twilio_call_sid, '{gpt_live,callback_card}', card).catch(() => {}); }
  }
  if (!card.notified_at) await notifyAndStampBell(opts.db, opts.notificationService, { callSid: row.twilio_call_sid, fromPhone: row.from_phone || null, commitmentId: cId }, { ...card, lead_id: card.lead_id || leadId }, summary).then((ok) => { if (ok) card.notified_at = new Date().toISOString(); });
  return { card, commitmentId: cId };
}
async function reconcileRowCard(row, meta, commitRow, opts) {
  const gptLive = meta.gpt_live || {}, leadId = meta.relay_lead_id || gptLive.callback_card?.lead_id || null;
  if (gptLive.callback_card) return syncExistingCard(row, gptLive.callback_card, leadId, commitRow, opts);
  const phone = normalizeCallbackPhone(row.from_phone) || normalizeCallbackPhone(gptLive.callback_phone);
  if (!isCallbackEligible({ closeState: gptLive.close_state, liveMeta: gptLive, fromPhone: phone })) return { card: null, commitmentId: null };
  const res = await createVoiceV2CallbackCard({ db: opts.db, notificationService: opts.notificationService, callLogId: row.id, callSid: row.twilio_call_sid, capturedLeadId: leadId, closeState: gptLive.close_state, fromPhone: phone, summary: row.call_summary || null, bookedNeedsConfirm: gptLive.booking_pending === true, contactRestricted: gptLive.contact_restricted === true, now: resolveCallCompletedAt(row, meta) });
  return { card: res.persisted ? res.card : null, commitmentId: res.commitmentId || commitRow?.id || null };
}
const isSnoozed = (commitRow, nowDate) => Boolean(commitRow?.status === 'open' && commitRow.snoozed_until && new Date(commitRow.snoozed_until) > nowDate);
const overdueDedupeKey = (callSid, commitRow) => `voice_v2_callback_overdue:${callSid}${((v) => (v ? `:v${v}` : ''))([commitRow?.due_at, commitRow?.callback_due_at, commitRow?.snoozed_until, commitRow?.reviewed_at].filter(Boolean).map((d) => new Date(d).getTime()).join('-'))}`;
function isPastDeadline(commitRow, card, row, meta, nowDate) {
  const mins = businessMinutesBetween(card.created_at || resolveCallCompletedAt(row, meta), nowDate);
  if (commitRow?.due_at) return { due: new Date(commitRow.due_at) <= nowDate, mins: Math.max(0, Math.round((nowDate - new Date(commitRow.due_at)) / 60000)), staffEdited: true };
  if (commitRow?.callback_due_at) return { due: new Date(commitRow.callback_due_at) <= nowDate, mins: Math.max(OVERDUE_BUSINESS_MINUTES, mins), staffEdited: false };
  return { due: mins >= OVERDUE_BUSINESS_MINUTES, mins, staffEdited: false };
}
async function processSweepRow(db, notify, row, nowDate) {
  const meta = parseMeta(row.metadata), linkedId = meta.gpt_live?.callback_card?.commitment_id || null;
  const { settled, commitRow } = await inspectAndCloseIfSettled(db, row, linkedId);
  if (settled || isSnoozed(commitRow, nowDate)) return { overdue: 0, alerted: 0 };
  const { card, commitmentId } = await reconcileRowCard(row, meta, commitRow, { db, notificationService: notify });
  if (!card) return { overdue: 0, alerted: 0 };
  const dl = isPastDeadline(commitRow, card, row, meta, nowDate);
  if (!dl.due) return { overdue: 0, alerted: 0 };
  const leadRef = card.lead_id || meta.relay_lead_id, cid = commitmentId || linkedId;
  try {
    const sent = await db.transaction(async (trx) => {
      await lockSourceCall(trx, row.id);
      const fresh = await fetchCommitment(trx, row.id, cid, true), cur = fresh || commitRow, freshDl = isPastDeadline(cur, card, row, meta, nowDate);
      if (!freshDl.due || await isCallbackSettled(trx, row, fresh, true) || isSnoozed(fresh, nowDate)) return null;
      return notify.notifyAdmin('alert', `Overdue voice callback (${freshDl.staffEdited ? `${freshDl.mins} min past due` : `${freshDl.mins} biz min`})`, sanitizeText(card.summary || row.call_summary) || 'Pending staff callback', {
        bell: true, dedupeKey: overdueDedupeKey(row.twilio_call_sid, cur), dedupeOpenOnly: true, trx, link: leadRef ? `/admin/leads?leadId=${leadRef}` : '/admin/communications',
        metadata: { callSid: row.twilio_call_sid, ...(cid ? { commitment_id: cid } : {}), overdueBizMins: freshDl.mins, priority: card.priority || 'standard', outboundAiCall: false, triggerKey: 'call_commitment_overdue' },
      });
    });
    return { overdue: 1, alerted: (sent && (sent.id || sent.notification?.id) && !sent.deduped && !sent.suppressed) ? 1 : 0 };
  } catch (err) { logger.warn(`[voice-v2-callbacks] overdue alert failed callSid=${row.twilio_call_sid} code=${errCode(err)}`); return { overdue: 1, alerted: 0 }; }
}
async function sweepOverdueVoiceV2Callbacks(opts = {}) {
  if (!voiceRealtimeV2Live()) return { skipped: true, checked: 0, overdue: 0, alerted: 0 };
  const db = opts.db || require('../../models/db'), notify = opts.notificationService || require('../notification-service');
  const nowDate = opts.now instanceof Date ? opts.now : new Date(opts.now || Date.now()), cutoff = new Date(nowDate.getTime() - LOOKBACK_MS);
  const rows = await db('call_log').whereRaw("metadata->'gpt_live'->>'mode' = ?", ['production']).whereRaw("metadata->'gpt_live'->>'engine' = ?", ['realtime_v2'])
    .whereRaw("COALESCE(metadata->'gpt_live'->>'contact_restricted', 'false') <> 'true'").whereIn(db.raw("metadata->'gpt_live'->>'close_state'"), ['callback_owed', 'no_action'])
    .where((q) => q.whereRaw("metadata->'gpt_live'->'callback_card'->>'status' = ?", ['pending']).orWhere((q2) => q2.whereRaw("(metadata->'gpt_live'->'callback_card') IS NULL").where('created_at', '>=', cutoff).whereRaw("metadata->'gpt_live'->>'callback_eligible' = ?", ['true'])).orWhereExists(function openC() { this.select(1).from('call_commitments as cc').whereRaw('cc.call_log_id = call_log.id').where({ 'cc.party': 'waves', 'cc.kind': 'callback', 'cc.status': 'open' }).whereRaw("(cc.id::text = (call_log.metadata->'gpt_live'->'callback_card'->>'commitment_id') OR ((call_log.metadata->'gpt_live'->'callback_card'->>'commitment_id') IS NULL AND cc.commitment_key = 'waves:callback'))"); }))
    .select('id', 'twilio_call_sid', 'created_at', 'bridged_at', 'duration_seconds', 'direction', 'from_phone', 'call_summary', 'metadata');
  let overdue = 0, alerted = 0;
  for (const row of rows) { const r = await processSweepRow(db, notify, row, nowDate); overdue += r.overdue; alerted += r.alerted; }
  return { skipped: false, checked: rows.length, overdue, alerted };
}
function resolveStaffRingTimeoutSec(routingConfig = {}, now = new Date()) {
  const base = Number(routingConfig?.ringTimeoutSec) || 30, { isV2ProductionActive, isAfterHoursOrWeekendET, resolveStagedDaytimeOverflowSec } = require('../voice-route-decision');
  return !isV2ProductionActive(routingConfig) || isAfterHoursOrWeekendET(now) ? base : resolveStagedDaytimeOverflowSec(routingConfig);
}
function maybeCreateFromLiveComplete({ db, callSid, liveMeta, row, body, notificationService } = {}) {
  const meta = parseMeta(row && row.metadata), fromPhone = normalizeCallbackPhone((row && row.from_phone) || (body && body.From)) || normalizeCallbackPhone(liveMeta && liveMeta.callback_phone) || null;
  if (!callSid || !isCallbackEligible({ closeState: liveMeta && liveMeta.close_state, liveMeta, fromPhone })) return Promise.resolve({ skipped: true });
  return createVoiceV2CallbackCard({ db, notificationService, callLogId: (row && row.id) || null, callSid, closeState: liveMeta.close_state, capturedLeadId: meta.relay_lead_id || null, bookedNeedsConfirm: liveMeta.booking_pending === true, fromPhone, summary: (row && row.call_summary) || null }).catch((err) => logger.warn(`[voice-v2-callbacks] live-complete card failed callSid=${callSid} code=${errCode(err)}`));
}
module.exports = { OVERDUE_BUSINESS_MINUTES, PRIORITY_RANK, classifyCallbackPriority, businessMinutesBetween, buildBridgeCallbackMeta, isCallbackEligible, isPhoneCallbackSuppressed, normalizeCallbackPhone, resolveStaffRingTimeoutSec, createVoiceV2CallbackCard, maybeCreateFromLiveComplete, sweepOverdueVoiceV2Callbacks };
