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
  return { burstKey: raw.burstKey, count: raw.count, createdAtMs: raw.createdAtMs };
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

// Advances persisted rolling 30m state using event time (not just arrival time).
// Excludes delayed callbacks older than 30m, rearms before adding a new CallSid
// whenever surviving calls dropped below 3, keeps activeBurstKey stable across
// sustained storms (>200 calls) and restarts, and records pendingBurst until
// alert delivery is confirmed.
function advanceCanaryState(priorState, callSid, eventMs, nowMs) {
  const cutoff = nowMs - CANARY_WINDOW_MS;
  const surviving = priorState.recent.filter((e) => e.atMs >= cutoff);
  const priorPending = activePendingBurst(priorState.pendingBurst, nowMs);
  if (eventMs < cutoff || surviving.some((e) => e.sid === callSid)) {
    const stillActive = surviving.length >= CANARY_THRESHOLD;
    const activeBurstKey = stillActive ? (priorState.activeBurstKey || surviving[surviving.length - 1].sid) : null;
    const nextState = { activeBurstKey, pendingBurst: priorPending, recent: surviving };
    return { nextState, count: surviving.length, pendingBurst: priorPending };
  }
  const hadActiveBurst = surviving.length >= CANARY_THRESHOLD && Boolean(priorState.activeBurstKey);
  const recent = [...surviving, { sid: callSid, atMs: eventMs }].slice(-CANARY_MAX_RECENT);
  const tripped = recent.length >= CANARY_THRESHOLD;
  const activeBurstKey = tripped ? (hadActiveBurst ? priorState.activeBurstKey : callSid) : null;
  const pendingBurst = tripped && !hadActiveBurst
    ? { burstKey: activeBurstKey, count: recent.length, createdAtMs: nowMs }
    : (priorPending && hadActiveBurst ? { ...priorPending, count: recent.length } : priorPending);
  return { nextState: { activeBurstKey, pendingBurst, recent }, count: recent.length, pendingBurst };
}

function buildBurstAlertPayload(pendingBurst) {
  const countLabel = pendingBurst.count >= CANARY_MAX_RECENT ? `${CANARY_MAX_RECENT}+` : String(pendingBurst.count);
  return {
    channel: 'voice',
    direction: 'inbound',
    phase: 'status',
    status: 'no-answer',
    sid: null,
    errorCode: undefined,
    errorMessage: `${countLabel} zero-duration inbound no-answer calls in 30m — check carrier or routing`,
    from: null,
    to: null,
    link: '/admin/communications',
    dedupeKey: `twilio:voice:inbound:no-answer-burst:${pendingBurst.burstKey}`,
  };
}

function isBurstDeliverySettled(result) {
  if (!result) return false;
  if (result.skipped === true) return result.reason !== 'pending_conflict';
  return result.bellWritten === true || result.suppressed === true
    || result.policySilenced === true || Number(result.push?.sent || 0) > 0;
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
  try {
    const result = await alertTwilioFailure(buildBurstAlertPayload(pendingBurst));
    if (!isBurstDeliverySettled(result)) return { delivered: false };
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
  const outcome = await deliverPendingBurst(pending, nowMs);
  return { flushed: outcome.delivered };
}

// Clean zero-duration inbound no-answer callbacks (no error, SIP absent/487) are
// pre-answer hang-ups, not outages (owner ruling 2026-12-07; missed-call-bell
// still watches the saved call_log row). A 3-in-30m burst still trips an
// aggregate routing bell via persisted canary state + periodic flush retry.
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
  if (!canary.pendingBurst) {
    logger.info(`[twilio-alerts] suppressed zero-duration inbound no-answer sid=${maskSid(CallSid)} to=${maskPhone(To)} (${canary.count}/${CANARY_THRESHOLD} in 30m)`);
    return;
  }
  await deliverPendingBurst(canary.pendingBurst, nowMs);
}

module.exports = { maybeNotifyCallStatusFailure, flushPendingInboundNoAnswerBurst };
