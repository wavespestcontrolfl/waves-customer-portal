/**
 * Silent-failure health monitor for staff voice dictation ($0/mo).
 *
 * Tracks rolling 24-hour upstream failures for Smart Cleanup ("cleanup") and
 * Live Words Preview ("live"). When a lane fails FAILURE_THRESHOLD times in
 * 24 hours, raises at most ONE admin bell per lane per ET day so silent API
 * breakages (like a 404 model name or prompt-length rejection) are caught the
 * same day instead of going unnoticed for weeks.
 *
 * Never stores or logs transcript words — only lane name, count, and error code.
 */
const logger = require('./logger');
const { etDateString } = require('../utils/datetime-et');

const FAILURE_THRESHOLD = 3;
const WINDOW_MS = 24 * 60 * 60 * 1000;
const VALID_LANES = new Set(['cleanup', 'live']);

const state = {
  cleanup: { timestamps: [], alertedDay: null },
  live: { timestamps: [], alertedDay: null },
};

function sanitizeReason(reason) {
  return String(reason || 'unknown').replace(/[^\w.:/-]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || 'unknown';
}

function pruneOld(timestamps, nowMs) {
  const cutoff = nowMs - WINDOW_MS;
  return timestamps.filter((t) => t >= cutoff && t <= nowMs + 60_000);
}

async function defaultRaiseAlert(lane, count, reason, etDay) {
  const { raiseAdminAlert } = require('./admin-alert-compose');
  const isLive = lane === 'live';
  return raiseAdminAlert('system', {
    area: 'Dictation',
    action: isLive ? 'check live voice dictation preview errors' : 'check voice dictation cleanup errors',
    why: `${count} dictation ${isLive ? 'live preview' : 'cleanup'} calls failed in the last 24h (latest: ${reason}).`,
    doneWhen: 'Dictation errors stop and a test clip succeeds.',
    severity: 'needs-you',
  }, {
    dedupeKey: `dictation-health:${lane}:${etDay}`,
    bellDefault: true,
    metadata: { lane, count, latestReason: reason },
  });
}

function recordDictationFailure(lane, reason, { now = new Date(), raiseAlert = defaultRaiseAlert } = {}) {
  if (!VALID_LANES.has(lane)) return false;
  const nowMs = now.getTime();
  const bucket = state[lane];
  bucket.timestamps = pruneOld(bucket.timestamps, nowMs);
  bucket.timestamps.push(nowMs);
  if (bucket.timestamps.length < FAILURE_THRESHOLD) return false;
  const etDay = etDateString(now);
  if (bucket.alertedDay === etDay) return false;
  bucket.alertedDay = etDay;
  const count = bucket.timestamps.length;
  const cleanReason = sanitizeReason(reason);
  Promise.resolve()
    .then(() => raiseAlert(lane, count, cleanReason, etDay))
    .then((written) => {
      if (!written) bucket.alertedDay = null;
    })
    .catch((err) => {
      bucket.alertedDay = null;
      logger.warn(`[dictation-health] alert failed lane=${lane} name=${String(err?.name || 'Error').slice(0, 40)}`);
    });
  return true;
}

function recordDictationSuccess(lane) {
  if (!VALID_LANES.has(lane)) return;
  state[lane].timestamps = [];
}

function resetDictationHealth() {
  state.cleanup = { timestamps: [], alertedDay: null };
  state.live = { timestamps: [], alertedDay: null };
}

module.exports = {
  FAILURE_THRESHOLD,
  WINDOW_MS,
  recordDictationFailure,
  recordDictationSuccess,
  resetDictationHealth,
};
