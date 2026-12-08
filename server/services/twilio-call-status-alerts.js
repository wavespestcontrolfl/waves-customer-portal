const db = require('../models/db');
const logger = require('./logger');
const { alertTwilioFailure, isFailureStatus } = require('./twilio-failure-alerts');

const CANARY_SETTINGS_KEY = 'twilio.inbound_no_answer_canary';
const CANARY_WINDOW_MS = 30 * 60 * 1000;
const CANARY_PENDING_TTL_MS = 24 * 60 * 60 * 1000;
const CANARY_THRESHOLD = 3;
const CANARY_MAX_RECENT = 200;
const CANARY_MAX_PENDING = 20;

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

function parsePendingEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.burstKey !== 'string' || !raw.burstKey) return null;
  if (!Number.isFinite(raw.count) || !Number.isFinite(raw.createdAtMs)) return null;
  return { burstKey: raw.burstKey, count: raw.count, createdAtMs: raw.createdAtMs };
}

function parseCanaryState(raw) {
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!parsed || typeof parsed !== 'object') return { activeBurstKey: null, pendingBursts: [], recent: [] };
    const recent = Array.isArray(parsed.recent)
      ? parsed.recent.filter((e) => e && typeof e.sid === 'string' && e.sid && Number.isFinite(e.atMs))
      : [];
    const rawPending = Array.isArray(parsed.pendingBursts)
      ? parsed.pendingBursts
      : (parsed.pendingBurst ? [parsed.pendingBurst] : []);
    const pendingBursts = rawPending.map(parsePendingEntry).filter(Boolean);
    const activeBurstKey = typeof parsed.activeBurstKey === 'string' && parsed.activeBurstKey ? parsed.activeBurstKey : null;
    return { activeBurstKey, pendingBursts, recent };
  } catch {
    return { activeBurstKey: null, pendingBursts: [], recent: [] };
  }
}

function prunePendingBursts(pendingBursts, nowMs) {
  return (pendingBursts || [])
    .filter((b) => (nowMs - b.createdAtMs) <= CANARY_PENDING_TTL_MS)
    .slice(-CANARY_MAX_PENDING);
}

function upsertPendingBurst(pendingBursts, entry) {
  const idx = pendingBursts.findIndex((b) => b.burstKey === entry.burstKey);
  if (idx === -1) return [...pendingBursts, entry].slice(-CANARY_MAX_PENDING);
  return pendingBursts.map((b, i) => (i === idx ? { ...b, count: entry.count } : b));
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
// rearms before adding a new CallSid whenever surviving calls dropped below 3,
// and retains every undelivered pending burst by key until delivery settles.
function advanceCanaryState(priorState, callSid, eventMs, nowMs) {
  const cutoff = nowMs - CANARY_WINDOW_MS;
  const surviving = priorState.recent.filter((e) => e.atMs >= cutoff);
  const livePending = prunePendingBursts(priorState.pendingBursts, nowMs);
  if (eventMs < cutoff || surviving.some((e) => e.sid === callSid)) {
    const stillActive = surviving.length >= CANARY_THRESHOLD;
    const activeBurstKey = stillActive ? (priorState.activeBurstKey || surviving[surviving.length - 1].sid) : null;
    const nextState = { activeBurstKey, pendingBursts: livePending, recent: surviving };
    return { nextState, count: surviving.length, pendingBursts: livePending };
  }
  const hadActiveBurst = surviving.length >= CANARY_THRESHOLD && Boolean(priorState.activeBurstKey);
  const recent = [...surviving, { sid: callSid, atMs: eventMs }]
    .sort((a, b) => a.atMs - b.atMs)
    .slice(-CANARY_MAX_RECENT);
  const tripped = recent.length >= CANARY_THRESHOLD;
  const activeBurstKey = tripped ? (hadActiveBurst ? priorState.activeBurstKey : callSid) : null;
  let pendingBursts = livePending;
  if (tripped && !hadActiveBurst) {
    pendingBursts = upsertPendingBurst(livePending, { burstKey: activeBurstKey, count: recent.length, createdAtMs: nowMs });
  } else if (tripped && hadActiveBurst && livePending.some((b) => b.burstKey === activeBurstKey)) {
    pendingBursts = upsertPendingBurst(livePending, { burstKey: activeBurstKey, count: recent.length, createdAtMs: nowMs });
  }
  return { nextState: { activeBurstKey, pendingBursts, recent }, count: recent.length, pendingBursts };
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

async function clearSettledBursts(settledKeys, nowMs) {
  const keySet = new Set(settledKeys);
  await db.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [CANARY_SETTINGS_KEY]);
    const row = await trx('system_settings').where({ key: CANARY_SETTINGS_KEY }).first('value');
    const state = parseCanaryState(row?.value);
    const remaining = prunePendingBursts(state.pendingBursts, nowMs).filter((b) => !keySet.has(b.burstKey));
    await upsertCanaryState(trx, { ...state, pendingBursts: remaining }, nowMs);
  });
}

async function deliverPendingBursts(pendingBursts, nowMs) {
  const settled = [];
  for (const burst of pendingBursts) {
    try {
      const result = await alertTwilioFailure(buildBurstAlertPayload(burst));
      if (isBurstDeliverySettled(result)) settled.push(burst.burstKey);
    } catch (err) {
      logger.warn(`[twilio-alerts] inbound no-answer burst delivery failed (will retry): ${err.message}`);
    }
  }
  if (settled.length > 0) await clearSettledBursts(settled, nowMs);
  return { delivered: settled.length };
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
  if (state.pendingBursts.length === 0) return { flushed: 0 };
  const live = prunePendingBursts(state.pendingBursts, nowMs);
  if (live.length < state.pendingBursts.length) await clearSettledBursts([], nowMs);
  if (live.length === 0) return { flushed: 0, expired: true };
  const { delivered } = await deliverPendingBursts(live, nowMs);
  return { flushed: delivered };
}

// Clean zero-duration inbound no-answer callbacks (no error, SIP absent/487) are
// pre-answer hang-ups, not outages (owner ruling 2026-12-07; missed-call-bell
// still watches the saved call_log row). A 3-in-30m burst persists a pending
// aggregate routing bell and dispatches it asynchronously so /call-status never
// blocks on a dedupe lease; the 7-minute watchdog retries any unfinished entry.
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
  if (canary.pendingBursts.length === 0) {
    logger.info(`[twilio-alerts] suppressed zero-duration inbound no-answer sid=${maskSid(CallSid)} to=${maskPhone(To)} (${canary.count}/${CANARY_THRESHOLD} in 30m)`);
    return;
  }
  void deliverPendingBursts(canary.pendingBursts, nowMs).catch((err) => {
    logger.warn(`[twilio-alerts] async inbound no-answer burst flush failed: ${err.message}`);
  });
}

module.exports = { maybeNotifyCallStatusFailure, flushPendingInboundNoAnswerBurst };
