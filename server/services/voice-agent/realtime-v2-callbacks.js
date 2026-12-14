/** Waves Front Desk V2 — Staff callback prioritization, 30-business-minute SLA handoff to call-commitments, zero AI outbound calls. */
const logger = require('../logger');
const { voiceRealtimeV2Live } = require('../../config/feature-gates');
const { etParts, etDateString, addETDays } = require('../../utils/datetime-et');
const OVERDUE_BUSINESS_MINUTES = 30, BIZ_START_MIN = 480, BIZ_END_MIN = 1080, LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000, FALLBACK_TIMING_WAIT_MS = 10 * 60 * 1000;
const TERMINAL_CALL_STATUSES = new Set(['completed', 'busy', 'no-answer', 'failed', 'canceled']);
const PRIORITY_RANK = Object.freeze({ urgent: 3, booked_needs_confirm: 2, standard: 1 });
const PRIORITY_ACTION = Object.freeze({ urgent: 'Call back urgent caller', booked_needs_confirm: 'Confirm voice booking callback', standard: 'Call back voice caller' });
const URGENT_TERMS = 'swarm\\w*|emergenc\\w*|infest\\w*|bit(?:ing|ten|es?)|stung|stings?|stinging|wasps?|hornets?|bed[-\\s]?bugs?|fleas?';
const URGENT_RE = new RegExp(`\\b(?:${URGENT_TERMS})\\b`, 'i');
const NEGATED_URGENT_RE = new RegExp(`\\b(?:no|not|zero|none|without|prevent(?:ing|ion)?)\\s+(?:(?:a|an|the|active|current|live|ongoing|known|visible|reported|any|signs?\\s+of|evidence\\s+of)\\s+){0,3}(?:${URGENT_TERMS})\\b(?:\\s+(?:or|nor)\\s+(?:(?:a|an|the)\\s+)?(?:${URGENT_TERMS})\\b)*`, 'gi');
const NEGATED_STOP_RE = /\b(?:don'?t|do not|never|not)\s+(?:(?:ever|really|actually|want(?:ed)?|wanna|wish(?:ed)?|liked?|intend(?:ed)?|plan(?:ned)?|meant?|need(?:ed)?|cared?|going|trying|tried|to)\s+){0,4}(?:stop|quit|cease|unsubscribe|remove|opt\s+(?:me|us)?\s*out)\b/gi;
const STOP_HEAD_RE = /\b(?:don'?t|do not|stop|never|no more|no longer|quit|cease|remove|unsubscribe|opt(?:\s+(?:me|us))?\s*out|take\s+(?:me|us|[^,;.!?]{0,20}?)\s+off|leave\s+(?:me|us)\s+alone)\b/i;
const PHONE_CH_RE = /\b(?:calls?|calling|phone(?!\s+number)|telephone|llam\w*)\b/i, OTHER_CH_RE = /\b(?:text\w*|sms|messag\w*|e-?mail\w*)\b/i;
const TOTAL_STOP_RE = /\b(?:contact\w*|communicat\w*|reach\w*|bother\w*|remove\b|unsubscribe\b|opt(?:\s+(?:me|us))?\s*out\b|leave\s+(?:me|us)\s+alone|take\s+(?:me|us|[^,;.!?]{0,20}?)\s+off)\b/i;
const POS_DONT_CALL_RE = /\b(?:don'?t|do not|never)\s+(?:ever\s+)?(?:forget|fail|hesitate)\s+to\s+call\b/i, ONLY_NON_PHONE_RE = /\b(?:text|sms|e-?mail)s?\s+only\b|\bno\s+(?:me\s+)?llam\w*|\bsin\s+llamadas\b/i;
const sanitizeText = (v, max = 220) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, max);
const errCode = (err) => String((err && (err.code || err.name)) || 'error').replace(/[^\w.-]/g, '').slice(0, 32);
const parseMeta = (m) => (typeof m === 'string' ? (() => { try { return JSON.parse(m); } catch { return {}; } })() : (m || {}));
const commitScope = (callLogId, commitmentId, alias = '') => { const p = alias ? `${alias}.` : ''; return commitmentId ? { [`${p}id`]: commitmentId } : { [`${p}call_log_id`]: callLogId, [`${p}commitment_key`]: 'waves:callback' }; };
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
  const cleaned = String(args.contact_preference || '').replace(/[\u2018\u2019]/g, "'").trim().replace(NEGATED_STOP_RE, 'KEEP');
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
function hasUrgentSummary(summary) {
  const cleaned = String(summary || '').replace(NEGATED_URGENT_RE, ' ');
  return URGENT_RE.test(cleaned);
}
function classifyCallbackPriority({ closeState, urgent = false, bookedNeedsConfirm = false, summary = '' } = {}) {
  if (urgent === true || hasUrgentSummary(summary)) return { priority: 'urgent', rank: PRIORITY_RANK.urgent };
  if (bookedNeedsConfirm === true || closeState === 'booked') return { priority: 'booked_needs_confirm', rank: PRIORITY_RANK.booked_needs_confirm };
  return { priority: 'standard', rank: PRIORITY_RANK.standard };
}
function businessMinutesBetween(startInput, endInput = new Date()) {
  const start = startInput instanceof Date ? startInput : new Date(startInput), end = endInput instanceof Date ? endInput : new Date(endInput);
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
function buildAlertSpec(opts, card, summary) {
  const { cutAtWord, firstSentence, breaksAlertRules, MAX_WHY_CHARS } = require('../admin-alert-compose');
  const label = sanitizeText(opts.callerName || (opts.fromPhone ? String(opts.fromPhone).slice(-4) : ''), 24), baseAction = PRIORITY_ACTION[card.priority] || PRIORITY_ACTION.standard;
  const action = label && !breaksAlertRules(label) && `${baseAction} (${label})`.length <= 50 ? `${baseAction} (${label})` : baseAction;
  const cand = cutAtWord(firstSentence(summary), MAX_WHY_CHARS), why = cand && !breaksAlertRules(cand) ? cand : 'Caller spoke with the phone assistant and needs a staff callback.';
  return { area: 'Comms', severity: 'needs-you', who: 'person', contact: true, subject: { type: 'call', id: String(opts.callLogId || opts.callSid) }, doneWhen: 'callback_completed', action, why, link: card.lead_id ? `/admin/leads?leadId=${card.lead_id}` : '/admin/communications' };
}
async function notifyAndStampBell(db, opts, card, summary, stampedAt = new Date()) {
  const spec = buildAlertSpec(opts, card, summary), raiseAlert = opts.raiseAlert || require('../admin-alert-compose').raiseAdminAlert;
  let sent = null;
  try {
    sent = await raiseAlert('new_lead', spec, { bell: true, dedupeKey: `voice_v2_callback:${opts.callSid}`, dedupeOpenOnly: false, ...(summary && summary !== spec.why ? { detail: summary } : {}), metadata: { priority: card.priority, rank: card.rank, callSid: opts.callSid, leadId: card.lead_id, ...(opts.customerId ? { customer_id: opts.customerId } : {}), ...(opts.commitmentId ? { commitment_id: opts.commitmentId } : {}), outboundAiCall: false, triggerKey: 'relay_unbooked_call' } });
  } catch (err) { logger.warn(`[voice-v2-callbacks] lead notify failed callSid=${opts.callSid} code=${errCode(err)}`); }
  if (!sent || (!sent.id && !sent.notification?.id && !sent.suppressed)) return false;
  card.notified_at = stampedAt.toISOString();
  await stampJsonPath(db, opts.callSid, '{gpt_live,callback_card,notified_at}', card.notified_at).catch(() => {});
  return !sent.suppressed;
}
async function resolveCallLogRow(db, callSid, explicitId, explicitCustomerId) {
  if (explicitId && explicitCustomerId !== undefined) return { id: explicitId, customer_id: explicitCustomerId || null };
  const row = await db('call_log').where({ twilio_call_sid: callSid }).first('id', 'customer_id').catch(() => null);
  return { id: explicitId || row?.id || null, customer_id: explicitCustomerId !== undefined ? (explicitCustomerId || null) : (row?.customer_id || null) };
}
async function lockSourceCall(trx, callLogId) {
  if (!callLogId) return;
  await require('../../utils/triage-locks').lockTriageCall(trx, callLogId);
  const q = trx('call_log').where({ id: callLogId });
  if (typeof q.forUpdate === 'function') q.forUpdate();
  await q.first('id').catch(() => null);
}
async function fetchCommitmentState(conn, callLogId, commitmentId = null) {
  if (!callLogId && !commitmentId) return null;
  const staleSql = require('../call-commitments').staleAiRowSql('cc');
  return conn('call_commitments as cc').where(commitScope(callLogId, commitmentId, 'cc')).select('cc.id', 'cc.status', conn.raw(`${staleSql} as is_stale`)).first().catch(() => null);
}
async function ensureCommitmentCard(db, { callLogId, commitmentId = null, card, cleanSummary, nowDate = new Date() }) {
  if (!callLogId || !require('../callback-cards').enabled()) return { ok: false, commitmentId: null, settledOrStale: false, prepared: false };
  try {
    return await db.transaction(async (trx) => {
      await lockSourceCall(trx, callLogId);
      const existing = await fetchCommitmentState(trx, callLogId, commitmentId);
      if (existing && (['fulfilled', 'dismissed'].includes(existing.status) || existing.is_stale)) return { ok: true, commitmentId: existing.id, settledOrStale: true, prepared: true };
      const callTiming = await trx('call_log').where({ id: callLogId }).first('duration_seconds', 'status', 'created_at').catch(() => null);
      const hasFinalTiming = Boolean(callTiming && (Number(callTiming.duration_seconds) > 0 || TERMINAL_CALL_STATUSES.has(callTiming.status) || (callTiming.created_at && nowDate.getTime() - new Date(callTiming.created_at).getTime() >= FALLBACK_TIMING_WAIT_MS)));
      let cId = existing?.id || null, ok = true, prepared = false;
      if (!existing) {
        const res = await require('../call-commitments').upsertCommitments(trx, callLogId, [{ party: 'waves', kind: 'callback', channel: 'call', origin: 'realtime_v2', description: `[${card.priority}] ${cleanSummary}`.slice(0, 2000), due_at: null, due_basis: null, confidence: 0.95, evidence: [] }], { generation: null, extractorVersion: 'realtime-v2' });
        ok = Boolean(res?.written);
        if (ok) cId = (await trx('call_commitments').where(commitScope(callLogId, commitmentId)).first('id').catch(() => null))?.id || null;
      }
      if (ok && hasFinalTiming && (!existing || existing.status === 'open')) { await require('../callback-cards').prepareCallbackCards(trx, { callId: callLogId }); prepared = true; }
      return { ok, commitmentId: cId, settledOrStale: false, prepared };
    });
  } catch (err) { logger.warn(`[voice-v2-callbacks] commitment write failed callId=${callLogId} code=${errCode(err)}`); return { ok: false, commitmentId: null, settledOrStale: false, prepared: false }; }
}
async function createVoiceV2CallbackCard(opts = {}) {
  if (!voiceRealtimeV2Live()) return { skipped: true, reason: 'gate_off' };
  const callSid = opts.callSid;
  if (!callSid) return { skipped: true, reason: 'missing_call_sid' };
  if (opts.contactRestricted === true) return { skipped: true, reason: 'contact_restricted' };
  const db = opts.db || require('../../models/db'), closeState = opts.closeState || 'callback_owed', leadId = opts.capturedLeadId || null, nowDate = opts.now instanceof Date ? opts.now : new Date(opts.now || Date.now());
  const { priority, rank } = classifyCallbackPriority({ closeState, urgent: opts.urgent, bookedNeedsConfirm: opts.bookedNeedsConfirm, summary: opts.summary }), cleanSummary = sanitizeText(opts.summary) || 'Caller disconnected before booking';
  const card = { status: 'pending', priority, rank, close_state: closeState, lead_id: leadId, created_at: nowDate.toISOString(), summary: cleanSummary, outbound_ai_call: false };
  let inserted = 0;
  try {
    inserted = Number(await db('call_log').where({ twilio_call_sid: callSid }).whereRaw("(metadata->'gpt_live'->'callback_card') IS NULL").update({ metadata: db.raw("jsonb_set(jsonb_set(COALESCE(metadata, '{}'::jsonb), '{gpt_live}', COALESCE(metadata->'gpt_live', '{}'::jsonb), true), '{gpt_live,callback_card}', ?::jsonb, true)", [JSON.stringify(card)]), updated_at: new Date() }));
  } catch (err) { logger.warn(`[voice-v2-callbacks] card write failed callSid=${callSid} code=${errCode(err)}`); return { skipped: false, persisted: false, card }; }
  const callRow = await resolveCallLogRow(db, callSid, opts.callLogId, opts.customerId);
  const { ok: commitmentSynced, commitmentId, settledOrStale, prepared } = await ensureCommitmentCard(db, { callLogId: callRow.id, card, cleanSummary, nowDate });
  if (settledOrStale) { Object.assign(card, { status: 'fulfilled', commitment_synced: true, ...(commitmentId ? { commitment_id: commitmentId } : {}) }); await stampJsonPath(db, callSid, '{gpt_live,callback_card}', card).catch(() => {}); return { skipped: false, persisted: true, notified: false, commitmentSynced: true, commitmentId, card }; }
  if (commitmentSynced) {
    Object.assign(card, { commitment_synced: prepared, ...(commitmentId ? { commitment_id: commitmentId } : {}) });
    if (inserted > 0) await stampJsonPath(db, callSid, '{gpt_live,callback_card}', card).catch(() => {});
    else { await stampJsonPath(db, callSid, '{gpt_live,callback_card,commitment_synced}', prepared).catch(() => {}); if (commitmentId) await stampJsonPath(db, callSid, '{gpt_live,callback_card,commitment_id}', commitmentId).catch(() => {}); }
  }
  const notified = await notifyAndStampBell(db, { ...opts, callLogId: callRow.id, customerId: callRow.customer_id, commitmentId }, card, cleanSummary, nowDate);
  return { skipped: false, persisted: true, notified, commitmentSynced, prepared, commitmentId, card };
}
const resolveCallCompletedAt = (row, meta) => {
  if (meta?.ended_at) { const d = new Date(meta.ended_at); if (!Number.isNaN(d.getTime())) return d; }
  const d = (row?.duration_seconds || row?.bridged_at) ? require('../call-commitments').callEndedAt?.(row) : null;
  if (d) return d;
  const c = row?.created_at ? new Date(row.created_at) : null;
  return c && !Number.isNaN(c.getTime()) ? new Date(c.getTime() + Math.max(0, Number(meta?.gpt_live?.usage_seconds) || 0) * 1000) : new Date();
};
async function syncExistingCard(db, raiseAlert, row, card, leadId, nowDate) {
  const summary = sanitizeText(card.summary || row.call_summary) || 'Pending staff callback';
  let cId = card.commitment_id || null, changed = false;
  if (require('../callback-cards').enabled() && (!card.commitment_synced || !card.commitment_id) && row.id) {
    const sync = await ensureCommitmentCard(db, { callLogId: row.id, commitmentId: cId, card, cleanSummary: summary, nowDate });
    if (sync.settledOrStale) { await stampJsonPath(db, row.twilio_call_sid, '{gpt_live,callback_card}', { ...card, status: 'fulfilled', commitment_synced: true, ...(sync.commitmentId ? { commitment_id: sync.commitmentId } : {}) }).catch(() => {}); return 0; }
    if (sync.ok) { cId = cId || sync.commitmentId; Object.assign(card, { commitment_synced: sync.prepared, ...(cId ? { commitment_id: cId } : {}) }); await stampJsonPath(db, row.twilio_call_sid, '{gpt_live,callback_card}', card).catch(() => {}); changed = sync.prepared; }
  }
  if (!card.notified_at) { await notifyAndStampBell(db, { callLogId: row.id, callSid: row.twilio_call_sid, fromPhone: row.from_phone || null, customerId: row.customer_id || null, commitmentId: cId, raiseAlert }, { ...card, lead_id: card.lead_id || leadId }, summary, nowDate); changed = true; }
  return changed ? 1 : 0;
}
async function reconcileSweepRow(db, raiseAlert, row, nowDate) {
  const meta = parseMeta(row.metadata), gptLive = meta.gpt_live || {}, leadId = meta.relay_lead_id || gptLive.callback_card?.lead_id || null;
  if (require('../callback-cards').enabled() && row.id) {
    const cState = await fetchCommitmentState(db, row.id, gptLive.callback_card?.commitment_id || null);
    if (cState && (['fulfilled', 'dismissed'].includes(cState.status) || cState.is_stale)) { await stampJsonPath(db, row.twilio_call_sid, '{gpt_live,callback_card}', { ...(gptLive.callback_card || { priority: 'standard', rank: PRIORITY_RANK.standard, close_state: gptLive.close_state || 'callback_owed', lead_id: leadId, outbound_ai_call: false }), status: 'fulfilled', commitment_synced: true, commitment_id: cState.id }).catch(() => {}); return 0; }
  }
  if (gptLive.callback_card) return syncExistingCard(db, raiseAlert, row, { ...gptLive.callback_card }, leadId, nowDate);
  const phone = normalizeCallbackPhone(row.from_phone) || normalizeCallbackPhone(gptLive.callback_phone);
  if (!isCallbackEligible({ closeState: gptLive.close_state, liveMeta: gptLive, fromPhone: phone })) return 0;
  const res = await createVoiceV2CallbackCard({ db, raiseAlert, callLogId: row.id, customerId: row.customer_id || null, callSid: row.twilio_call_sid, capturedLeadId: leadId, closeState: gptLive.close_state, fromPhone: phone, summary: row.call_summary || null, bookedNeedsConfirm: gptLive.booking_pending === true, contactRestricted: gptLive.contact_restricted === true, now: resolveCallCompletedAt(row, meta) });
  return res.persisted ? 1 : 0;
}
async function sweepOverdueVoiceV2Callbacks(opts = {}) {
  if (!voiceRealtimeV2Live()) return { skipped: true, checked: 0, reconciled: 0 };
  const db = opts.db || require('../../models/db'), nowDate = opts.now instanceof Date ? opts.now : new Date(opts.now || Date.now()), cutoff = new Date(nowDate.getTime() - LOOKBACK_MS), cardsEnabled = require('../callback-cards').enabled();
  const rows = await require('./relay-protocol').whereNotSandboxCall(db('call_log')).whereRaw("metadata->'gpt_live'->>'mode' = ?", ['production']).whereRaw("metadata->'gpt_live'->>'engine' = ?", ['realtime_v2'])
    .whereRaw("COALESCE(metadata->'gpt_live'->>'contact_restricted', 'false') <> 'true'").whereIn(db.raw("metadata->'gpt_live'->>'close_state'"), ['callback_owed', 'no_action']).where('created_at', '>=', cutoff)
    .where((q) => q.where((q2) => q2.whereRaw("(metadata->'gpt_live'->'callback_card') IS NULL").whereRaw("metadata->'gpt_live'->>'callback_eligible' = ?", ['true'])).orWhere((q3) => q3.whereRaw("metadata->'gpt_live'->'callback_card'->>'status' = ?", ['pending']).where((q4) => { q4.whereRaw("(metadata->'gpt_live'->'callback_card'->>'notified_at') IS NULL"); if (cardsEnabled) q4.orWhereRaw("COALESCE(metadata->'gpt_live'->'callback_card'->>'commitment_synced', 'false') <> 'true'"); })))
    .select('id', 'twilio_call_sid', 'customer_id', 'created_at', 'bridged_at', 'duration_seconds', 'direction', 'from_phone', 'call_summary', 'metadata');
  let reconciled = 0;
  for (const row of rows) reconciled += await reconcileSweepRow(db, opts.raiseAlert, row, nowDate);
  return { skipped: false, checked: rows.length, reconciled };
}
function resolveStaffRingTimeoutSec(routingConfig = {}, now = new Date()) {
  const base = Number(routingConfig?.ringTimeoutSec) || 30, { isV2ProductionActive, isAfterHoursOrWeekendET, resolveStagedDaytimeOverflowSec } = require('../voice-route-decision');
  return !isV2ProductionActive(routingConfig) || isAfterHoursOrWeekendET(now) ? base : resolveStagedDaytimeOverflowSec(routingConfig);
}
function maybeCreateFromLiveComplete({ db, callSid, liveMeta, row, body, raiseAlert } = {}) {
  const meta = parseMeta(row && row.metadata), fromPhone = normalizeCallbackPhone((row && row.from_phone) || (body && body.From)) || normalizeCallbackPhone(liveMeta && liveMeta.callback_phone) || null;
  if (!callSid || !isCallbackEligible({ closeState: liveMeta && liveMeta.close_state, liveMeta, fromPhone })) return Promise.resolve({ skipped: true });
  return createVoiceV2CallbackCard({ db, raiseAlert, callLogId: (row && row.id) || null, customerId: row && 'customer_id' in row ? (row.customer_id || null) : undefined, callSid, closeState: liveMeta.close_state, capturedLeadId: meta.relay_lead_id || null, bookedNeedsConfirm: liveMeta.booking_pending === true, fromPhone, summary: (row && row.call_summary) || null }).catch((err) => logger.warn(`[voice-v2-callbacks] live-complete card failed callSid=${callSid} code=${errCode(err)}`));
}
module.exports = { OVERDUE_BUSINESS_MINUTES, PRIORITY_RANK, classifyCallbackPriority, businessMinutesBetween, buildBridgeCallbackMeta, isCallbackEligible, isPhoneCallbackSuppressed, normalizeCallbackPhone, resolveStaffRingTimeoutSec, createVoiceV2CallbackCard, maybeCreateFromLiveComplete, sweepOverdueVoiceV2Callbacks };
