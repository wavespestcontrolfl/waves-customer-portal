const crypto = require('crypto');
const db = require('../models/db');
const logger = require('./logger');
const { alertTwilioFailure, isFailureStatus } = require('./twilio-failure-alerts');

const CANARY_SETTINGS_KEY = 'twilio.inbound_no_answer_canary';
const CANARY_WINDOW_MS = 30 * 60 * 1000;
const CANARY_PENDING_TTL_MS = 24 * 60 * 60 * 1000;
const CANARY_THRESHOLD = 3;
const CANARY_MAX_RECENT = 200;

function maskPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 4 ? `***${digits.slice(-4)}` : '***';
}

function maskSid(sid) {
  const value = String(sid || '');
  return value.length <= 8 ? (value ? `${value.slice(0, 2)}…` : 'none') : `${value.slice(0, 2)}…${value.slice(-6)}`;
}

function hashDedupeKey(rawKey) {
  return `twilio:${crypto.createHash('sha256').update(String(rawKey || '')).digest('hex').slice(0, 16)}`;
}

function isExplicitZeroDuration(callDuration, duration) {
  let sawValue = false;
  for (const raw of [callDuration, duration]) {
    if (raw === undefined || raw === null) continue;
    const text = String(raw).trim();
    if (!text) continue;
    sawValue = true;
    if (!/^0$/.test(text)) return false;
  }
  return sawValue;
}

function hasCallStatusErrorSignal(body) {
  const sip = String(body.SipResponseCode ?? '').trim();
  return Boolean(String(body.ErrorCode ?? '').trim() || String(body.ErrorMessage ?? '').trim() || (sip && sip !== '487'));
}

function isZeroDurationInboundNoAnswer(body) {
  if (!body || typeof body !== 'object') return false;
  const status = String(body.CallStatus || '').trim().toLowerCase();
  const direction = String(body.Direction || '').trim().toLowerCase();
  if (!String(body.CallSid || '').trim() || direction !== 'inbound' || status !== 'no-answer') return false;
  return !hasCallStatusErrorSignal(body) && isExplicitZeroDuration(body.CallDuration, body.Duration);
}

function resolveEventMs(body, nowMs) {
  const raw = body?.Timestamp;
  if (!raw) return nowMs;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) && parsed <= nowMs ? parsed : nowMs;
}

function parsePendingBurst(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.burstKey !== 'string' || !raw.burstKey) return null;
  if (!Number.isFinite(raw.count) || !Number.isFinite(raw.createdAtMs)) return null;
  const bursts = Number.isFinite(raw.bursts) && raw.bursts >= 1 ? Math.floor(raw.bursts) : 1;
  return { burstKey: raw.burstKey, count: raw.count, bursts, createdAtMs: raw.createdAtMs };
}

function parseCanaryState(raw) {
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!parsed || typeof parsed !== 'object') return { activeBurstKey: null, pendingBurst: null, recent: [] };
    const recent = Array.isArray(parsed.recent)
      ? parsed.recent.filter((e) => e && typeof e.sid === 'string' && e.sid && Number.isFinite(e.atMs))
      : [];
    const activeBurstKey = typeof parsed.activeBurstKey === 'string' && parsed.activeBurstKey ? parsed.activeBurstKey : null;
    return { activeBurstKey, pendingBurst: parsePendingBurst(parsed.pendingBurst), recent };
  } catch {
    return { activeBurstKey: null, pendingBurst: null, recent: [] };
  }
}

function activePendingBurst(pendingBurst, nowMs) {
  if (!pendingBurst) return null;
  return (nowMs - pendingBurst.createdAtMs) <= CANARY_PENDING_TTL_MS ? pendingBurst : null;
}

function upsertCanaryState(trx, nextState, nowMs) {
  return trx('system_settings')
    .insert({
      key: CANARY_SETTINGS_KEY,
      value: JSON.stringify(nextState),
      category: 'notifications',
      description: 'Rolling 30m canary state for clean zero-duration inbound voice no-answer callbacks',
      updated_at: new Date(nowMs),
    })
    .onConflict('key')
    .merge(['value', 'updated_at']);
}

// Advances persisted rolling 30m state using event time (not arrival time).
// Keeps the 200 newest calls by event time, excludes callbacks older than 30m,
// rearms whenever surviving calls drop below 3 before a new arrival, and
// collapses any overlapping undelivered bursts into one pendingBurst summary
// (O(1) size, zero eviction) until confirmed delivered or expired.
function advanceCanaryState(priorState, callSid, eventMs, nowMs) {
  const cutoff = nowMs - CANARY_WINDOW_MS;
  const surviving = priorState.recent.filter((e) => e.atMs >= cutoff);
  const priorPending = activePendingBurst(priorState.pendingBurst, nowMs);
  if (eventMs < cutoff || surviving.some((e) => e.sid === callSid)) {
    const stillActive = surviving.length >= CANARY_THRESHOLD;
    const activeBurstKey = stillActive ? (priorState.activeBurstKey || surviving[surviving.length - 1].sid) : null;
    return { nextState: { activeBurstKey, pendingBurst: priorPending, recent: surviving }, count: surviving.length, newlyTriggered: null };
  }
  const hadActiveBurst = surviving.length >= CANARY_THRESHOLD && Boolean(priorState.activeBurstKey);
  const recent = [...surviving, { sid: callSid, atMs: eventMs }]
    .sort((a, b) => a.atMs - b.atMs)
    .slice(-CANARY_MAX_RECENT);
  const tripped = recent.length >= CANARY_THRESHOLD;
  const activeBurstKey = tripped ? (hadActiveBurst ? priorState.activeBurstKey : callSid) : null;
  let pendingBurst = priorPending;
  let newlyTriggered = null;
  if (tripped && !hadActiveBurst) {
    pendingBurst = {
      burstKey: activeBurstKey,
      count: priorPending ? Math.max(priorPending.count, recent.length) : recent.length,
      bursts: priorPending ? priorPending.bursts + 1 : 1,
      createdAtMs: nowMs,
    };
    newlyTriggered = pendingBurst;
  } else if (tripped && hadActiveBurst && priorPending) {
    pendingBurst = { ...priorPending, count: Math.max(priorPending.count, recent.length) };
  }
  return { nextState: { activeBurstKey, pendingBurst, recent }, count: recent.length, newlyTriggered };
}

function buildBurstAlertPayload(pendingBurst) {
  const countLabel = pendingBurst.count >= CANARY_MAX_RECENT ? `${CANARY_MAX_RECENT}+` : String(pendingBurst.count);
  const burstsNote = pendingBurst.bursts > 1 ? ` (${pendingBurst.bursts} bursts)` : '';
  return {
    channel: 'voice',
    direction: 'inbound',
    phase: 'status',
    status: 'no-answer',
    sid: null,
    errorCode: undefined,
    errorMessage: `${countLabel} zero-duration inbound no-answer calls in 30m${burstsNote} — check carrier or routing`,
    from: null,
    to: null,
    link: '/admin/communications',
    dedupeKey: `twilio:voice:inbound:no-answer-burst:${pendingBurst.burstKey}`,
  };
}

async function isDuplicateConfirmedDelivered(rawDedupeKey) {
  try {
    const row = await db('twilio_alert_dedupe')
      .where({ dedupe_key: hashDedupeKey(rawDedupeKey) })
      .whereNotNull('delivered_at')
      .first('dedupe_key');
    return Boolean(row);
  } catch (err) {
    logger.warn(`[twilio-alerts] duplicate burst delivery check failed (keeping pending): ${err.message}`);
    return false;
  }
}

async function isBurstDeliverySettled(rawDedupeKey, result) {
  if (!result) return false;
  if (result.bellWritten === true || result.suppressed === true
    || result.policySilenced === true || Number(result.push?.sent || 0) > 0) {
    return true;
  }
  if (result.skipped === true && result.reason === 'duplicate') {
    return isDuplicateConfirmedDelivered(rawDedupeKey);
  }
  return false;
}

async function clearPendingBurstIfMatches(burstKey, nowMs) {
  await db.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [CANARY_SETTINGS_KEY]);
    const row = await trx('system_settings').where({ key: CANARY_SETTINGS_KEY }).first('value');
    const state = parseCanaryState(row?.value);
    if (!state.pendingBurst || state.pendingBurst.burstKey !== burstKey) return;
    await upsertCanaryState(trx, { ...state, pendingBurst: null }, nowMs);
  });
}

async function deliverPendingBurst(pendingBurst, nowMs) {
  if (!pendingBurst) return { delivered: false };
  const payload = buildBurstAlertPayload(pendingBurst);
  try {
    const result = await alertTwilioFailure(payload);
    if (!(await isBurstDeliverySettled(payload.dedupeKey, result))) return { delivered: false };
    await clearPendingBurstIfMatches(pendingBurst.burstKey, nowMs);
    return { delivered: true };
  } catch (err) {
    logger.warn(`[twilio-alerts] inbound no-answer burst delivery failed (will retry): ${err.message}`);
    return { delivered: false };
  }
}

async function recordInboundNoAnswerCanary(callSid, eventMs, nowMs) {
  return db.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [CANARY_SETTINGS_KEY]);
    const row = await trx('system_settings').where({ key: CANARY_SETTINGS_KEY }).first('value');
    const result = advanceCanaryState(parseCanaryState(row?.value), callSid, eventMs, nowMs);
    await upsertCanaryState(trx, result.nextState, nowMs);
    return result;
  });
}

async function flushPendingInboundNoAnswerBurst(nowMs = Date.now()) {
  const row = await db('system_settings').where({ key: CANARY_SETTINGS_KEY }).first('value');
  const state = parseCanaryState(row?.value);
  if (!state.pendingBurst) return { flushed: false };
  const pending = activePendingBurst(state.pendingBurst, nowMs);
  if (!pending) {
    await clearPendingBurstIfMatches(state.pendingBurst.burstKey, nowMs);
    return { flushed: false, expired: true };
  }
  const { delivered } = await deliverPendingBurst(pending, nowMs);
  return { flushed: delivered };
}

// Clean zero-duration inbound no-answer callbacks (no error, SIP absent/487) are
// pre-answer hang-ups, not outages (owner ruling 2026-12-07; missed-call-bell
// still watches the saved call_log row). A newly triggered 3-in-30m burst
// persists pendingBurst and dispatches asynchronously so /call-status never
// blocks on a dedupe lease; the 7-minute watchdog retries any undelivered burst.
async function maybeNotifyCallStatusFailure(body, { isOutbound, isInternal, leadCallReplyRing, notify }) {
  const fields = body || {};
  const { CallSid, CallStatus, From, To, ErrorCode, ErrorMessage } = fields;
  if (!isFailureStatus(CallStatus) || isInternal || leadCallReplyRing) return;
  const payload = {
    channel: 'voice', direction: isOutbound ? 'outbound' : 'inbound', phase: 'status',
    status: CallStatus, sid: CallSid, errorCode: ErrorCode, errorMessage: ErrorMessage,
    from: From, to: To, link: '/admin/communications',
  };
  if (!isZeroDurationInboundNoAnswer(fields)) {
    notify(payload);
    return;
  }
  const nowMs = Date.now();
  let canary;
  try {
    canary = await recordInboundNoAnswerCanary(String(CallSid).trim(), resolveEventMs(fields, nowMs), nowMs);
  } catch (err) {
    logger.warn(`[twilio-alerts] inbound no-answer burst check failed (alerting): ${err.message}`);
    notify(payload);
    return;
  }
  if (!canary.newlyTriggered) {
    logger.info(`[twilio-alerts] suppressed zero-duration inbound no-answer sid=${maskSid(CallSid)} to=${maskPhone(To)} (${canary.count}/${CANARY_THRESHOLD} in 30m)`);
    return;
  }
  void deliverPendingBurst(canary.newlyTriggered, nowMs).catch((err) => {
    logger.warn(`[twilio-alerts] async inbound no-answer burst flush failed: ${err.message}`);
  });
}

module.exports = { maybeNotifyCallStatusFailure, flushPendingInboundNoAnswerBurst };
