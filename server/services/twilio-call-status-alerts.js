const db = require('../models/db');
const logger = require('./logger');
const { isFailureStatus } = require('./twilio-failure-alerts');
const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');

const INBOUND_NO_ANSWER_CANARY_WINDOW_MS = 30 * 60 * 1000;
const INBOUND_NO_ANSWER_CANARY_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const INBOUND_NO_ANSWER_CANARY_THRESHOLD = 3;
const INBOUND_NO_ANSWER_CANARY_QUERY_LIMIT = 500;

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

function parseTimestampMs(value) {
  return value instanceof Date ? value.getTime() : Date.parse(value);
}

// Walks qualifying calls oldest-first and anchors an active burst (>= 3 calls
// in the trailing 30m) on the CallSid that first crossed 3 in this uninterrupted
// burst. Stays stable across restarts, retries, and rolling continuations, and
// rearms automatically once the trailing 30m count drops below 3.
function findInboundNoAnswerBurst(rows, nowMs) {
  const valid = (rows || [])
    .map((r) => ({ sid: r?.twilio_call_sid, t: parseTimestampMs(r?.created_at) }))
    .filter((r) => r.sid && Number.isFinite(r.t));
  const cutoff = nowMs - INBOUND_NO_ANSWER_CANARY_WINDOW_MS;
  let windowCount = 0;
  let burstStart = -1;
  let left = 0;
  for (let i = 0; i < valid.length; i += 1) {
    const { t } = valid[i];
    if (t >= cutoff) windowCount += 1;
    while (t - valid[left].t > INBOUND_NO_ANSWER_CANARY_WINDOW_MS) left += 1;
    burstStart = i - left + 1 >= INBOUND_NO_ANSWER_CANARY_THRESHOLD
      ? (burstStart === -1 ? i : burstStart)
      : -1;
  }
  const tripped = windowCount >= INBOUND_NO_ANSWER_CANARY_THRESHOLD && burstStart !== -1;
  return { count: windowCount, tripped, anchorSid: tripped ? valid[burstStart].sid : null };
}

async function queryRecentZeroInboundNoAnswers(nowMs) {
  const since = new Date(nowMs - INBOUND_NO_ANSWER_CANARY_LOOKBACK_MS);
  const rows = await db('call_log')
    .modify((q) => whereNotSandboxCall(q))
    .where('direction', 'inbound')
    .where('status', 'no-answer')
    .whereRaw('COALESCE(duration_seconds, 0) = 0')
    .where('created_at', '>=', since)
    .whereNotNull('twilio_call_sid')
    .orderBy('created_at', 'desc')
    .orderBy('twilio_call_sid', 'desc')
    .limit(INBOUND_NO_ANSWER_CANARY_QUERY_LIMIT)
    .select('twilio_call_sid', 'created_at');
  return rows.reverse();
}

// Clean zero-duration inbound no-answer callbacks (no error, SIP absent/487) are
// pre-answer hang-ups, not outages (owner ruling 2026-12-07; missed-call-bell
// still watches the saved call_log row). A 3-in-30m burst still trips the urgent
// twilio_failure bell as a persisted carrier/routing outage canary.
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
  let recentRows;
  try {
    recentRows = await queryRecentZeroInboundNoAnswers(nowMs);
  } catch (err) {
    logger.warn(`[twilio-alerts] inbound no-answer burst check failed (alerting): ${err.message}`);
    notify(payload);
    return;
  }
  const { count, tripped, anchorSid } = findInboundNoAnswerBurst(recentRows, nowMs);
  if (!tripped) {
    logger.info(`[twilio-alerts] suppressed zero-duration inbound no-answer sid=${maskSid(CallSid)} to=${maskPhone(To)} (${count}/${INBOUND_NO_ANSWER_CANARY_THRESHOLD} in 30m)`);
    return;
  }
  notify({
    ...payload,
    errorMessage: `${count} zero-duration inbound no-answer calls in 30m — check carrier or routing`,
    dedupeKey: `twilio:voice:inbound:no-answer-burst:${anchorSid}`,
  });
}

module.exports = { maybeNotifyCallStatusFailure };
