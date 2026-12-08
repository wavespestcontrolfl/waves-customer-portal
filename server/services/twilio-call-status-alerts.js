const db = require('../models/db');
const logger = require('./logger');
const { isFailureStatus } = require('./twilio-failure-alerts');

const CANARY_SETTINGS_KEY = 'twilio.inbound_no_answer_canary';
const CANARY_WINDOW_MS = 30 * 60 * 1000;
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

function parseCanaryState(raw) {
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!parsed || typeof parsed !== 'object') return { activeBurstKey: null, recent: [] };
    const recent = Array.isArray(parsed.recent)
      ? parsed.recent.filter((e) => e && typeof e.sid === 'string' && e.sid && Number.isFinite(e.atMs))
      : [];
    const activeBurstKey = typeof parsed.activeBurstKey === 'string' && parsed.activeBurstKey ? parsed.activeBurstKey : null;
    return { activeBurstKey, recent };
  } catch {
    return { activeBurstKey: null, recent: [] };
  }
}

// Advances persisted rolling 30m state for clean zero-duration inbound no-answer
// callbacks. Rearms before adding a new CallSid whenever prior surviving calls
// dropped below 3, keeps activeBurstKey stable across sustained storms (>200
// calls) and restarts, and preserves burstKey on webhook retries so failed
// dispatches can recover through twilio_alert_dedupe.
function advanceCanaryState(priorState, callSid, nowMs) {
  const cutoff = nowMs - CANARY_WINDOW_MS;
  const surviving = priorState.recent.filter((e) => e.atMs >= cutoff);
  if (surviving.some((e) => e.sid === callSid)) {
    const tripped = surviving.length >= CANARY_THRESHOLD;
    const activeBurstKey = tripped ? (priorState.activeBurstKey || callSid) : null;
    return { nextState: { activeBurstKey, recent: surviving }, count: surviving.length, tripped, burstKey: activeBurstKey };
  }
  const hadActiveBurst = surviving.length >= CANARY_THRESHOLD && Boolean(priorState.activeBurstKey);
  const recent = [...surviving, { sid: callSid, atMs: nowMs }].slice(-CANARY_MAX_RECENT);
  const tripped = recent.length >= CANARY_THRESHOLD;
  const activeBurstKey = tripped ? (hadActiveBurst ? priorState.activeBurstKey : callSid) : null;
  return { nextState: { activeBurstKey, recent }, count: recent.length, tripped, burstKey: activeBurstKey };
}

async function recordInboundNoAnswerCanary(callSid, nowMs) {
  return db.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [CANARY_SETTINGS_KEY]);
    const row = await trx('system_settings').where({ key: CANARY_SETTINGS_KEY }).first('value');
    const prior = parseCanaryState(row?.value);
    const result = advanceCanaryState(prior, callSid, nowMs);
    await trx('system_settings')
      .insert({
        key: CANARY_SETTINGS_KEY,
        value: JSON.stringify(result.nextState),
        category: 'notifications',
        description: 'Rolling 30m canary state for clean zero-duration inbound voice no-answer callbacks',
        updated_at: new Date(nowMs),
      })
      .onConflict('key')
      .merge(['value', 'updated_at']);
    return result;
  });
}

// Clean zero-duration inbound no-answer callbacks (no error, SIP absent/487) are
// pre-answer hang-ups, not outages (owner ruling 2026-12-07; missed-call-bell
// still watches the saved call_log row). A 3-in-30m burst still trips the urgent
// twilio_failure bell via persisted canary state in system_settings.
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
  let canary;
  try {
    canary = await recordInboundNoAnswerCanary(String(CallSid).trim(), Date.now());
  } catch (err) {
    logger.warn(`[twilio-alerts] inbound no-answer burst check failed (alerting): ${err.message}`);
    notify(payload);
    return;
  }
  if (!canary.tripped) {
    logger.info(`[twilio-alerts] suppressed zero-duration inbound no-answer sid=${maskSid(CallSid)} to=${maskPhone(To)} (${canary.count}/${CANARY_THRESHOLD} in 30m)`);
    return;
  }
  const countLabel = canary.count >= CANARY_MAX_RECENT ? `${CANARY_MAX_RECENT}+` : String(canary.count);
  notify({
    ...payload,
    errorMessage: `${countLabel} zero-duration inbound no-answer calls in 30m — check carrier or routing`,
    dedupeKey: `twilio:voice:inbound:no-answer-burst:${canary.burstKey}`,
  });
}

module.exports = { maybeNotifyCallStatusFailure };
