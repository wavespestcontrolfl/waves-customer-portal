/**
 * Firebase Cloud Messaging (FCM) sender — HTTP v1 API.
 *
 * Delivers push to the native Android app (Capacitor shell). The browser/web-push
 * path is unchanged and lives in push-notifications.js; this module is only
 * reached for subscriptions with platform='android'. Mirrors apns.js (iOS).
 *
 * Auth uses the service-account → OAuth2 access-token flow via google-auth-library
 * (bundled with the existing `googleapis` dep — no new package). The token client
 * caches/refreshes the access token internally.
 *
 * Config (Railway env), read once at load:
 *   FCM_SERVICE_ACCOUNT — the Firebase service-account JSON (the file contents as a
 *                         single string; literal \n in private_key tolerated).
 */
const https = require('https');
const logger = require('./logger');

const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
// AMBIGUITY, deliberate: destroying after handoff cannot retract bytes
// the provider already accepted — the push may still deliver. Routing
// classifies timeouts as undelivered ON PURPOSE (at-least-once: a rare
// duplicate beats silent loss; see push-channel-routing.js rule 1).
// Bounded requests — see APNS_REQUEST_TIMEOUT_MS in apns.js for rationale.
const FCM_REQUEST_TIMEOUT_MS = 8000;

function readConfig() {
  const raw = (process.env.FCM_SERVICE_ACCOUNT || '').trim();
  if (!raw) return {};
  let sa;
  try {
    sa = JSON.parse(raw);
  } catch {
    logger.warn('[fcm] FCM_SERVICE_ACCOUNT is set but not valid JSON — Android push disabled');
    return {};
  }
  return {
    projectId: String(sa.project_id || '').trim(),
    clientEmail: String(sa.client_email || '').trim(),
    // Railway often stores the key with escaped newlines — normalize them.
    privateKey: String(sa.private_key || '').replace(/\\n/g, '\n'),
  };
}

const cfg = readConfig();
const configured = Boolean(cfg.projectId && cfg.clientEmail && cfg.privateKey);
if (configured) {
  logger.info(`[fcm] configured (project=${cfg.projectId})`);
} else {
  logger.warn('[fcm] not configured — Android push disabled (need FCM_SERVICE_ACCOUNT)');
}

// Lazily build the JWT client (defers the heavy googleapis require until the first
// Android push, and only when configured). The client caches the access token.
let jwtClient = null;
function getJwtClient() {
  if (!jwtClient) {
     
    const { google } = require('googleapis');
    jwtClient = new google.auth.JWT({
      email: cfg.clientEmail,
      key: cfg.privateKey,
      scopes: [FCM_SCOPE],
    });
  }
  return jwtClient;
}

async function getAccessToken() {
  // Bounded: the OAuth token fetch runs BEFORE the 8s request timer starts,
  // so an unbounded stall here would still pin callers. A timeout resolves
  // null → the send fails soft as fcm_token_unavailable.
  let timer;
  try {
    const res = await Promise.race([
      getJwtClient().getAccessToken(),
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), FCM_REQUEST_TIMEOUT_MS); }),
    ]);
    return res && res.token;
  } finally {
    clearTimeout(timer);
  }
}

const ANDROID_CHANNELS = Object.freeze({
  SERVICE_UPDATES: 'waves_service_updates',
  BILLING: 'waves_billing',
  MESSAGES: 'waves_messages',
});
const ANDROID_NOTIFICATION_COLOR = '#04395E';
const ANDROID_NOTIFICATION_ICON = 'ic_stat_waves';

function channelIdForNotification(notification = {}) {
  if (typeof notification.channelId === 'string' && notification.channelId.trim()) {
    return notification.channelId.trim();
  }
  const signal = `${notification.category || ''} ${notification.tag || ''} ${notification.url || ''}`.toLowerCase();
  if (/\b(billing|payment|invoice|receipt|autopay|card)\b|tab=billing|\/pay\/|\/receipt\//.test(signal)) {
    return ANDROID_CHANNELS.BILLING;
  }
  if (/\b(message|messages|chat|reply|portal_reply)\b|tab=messages/.test(signal)) {
    return ANDROID_CHANNELS.MESSAGES;
  }
  return ANDROID_CHANNELS.SERVICE_UPDATES;
}

/**
 * Pure: map our generic notification shape ({ title, body, url, badge, ...data })
 * into an FCM HTTP v1 message. Everything that isn't title/body rides along as
 * string `data` (FCM data values must be strings), mirroring the APNs top-level
 * data the Capacitor push listener reads.
 */
function buildFcmMessage(deviceToken, notification = {}) {
  const data = {};
  for (const [k, v] of Object.entries(notification)) {
    if (k === 'title' || k === 'body') continue;
    if (v === undefined || v === null) continue;
    data[k] = typeof v === 'string' ? v : String(v);
  }
  const android = {
    priority: 'high',
    notification: {
      ...(notification.silent === true ? {} : { sound: 'default' }),
      channel_id: channelIdForNotification(notification),
      color: ANDROID_NOTIFICATION_COLOR,
      icon: ANDROID_NOTIFICATION_ICON,
    },
  };
  if (notification.ephemeral) android.ttl = '0s';
  else if (Number.isFinite(Date.parse(notification.expiresAt || ''))) {
    // The notification's own expiry (push-notifications.js webPushTtl): FCM keeps it for an offline phone only that long.
    android.ttl = `${Math.max(0, Math.floor((Date.parse(notification.expiresAt) - Date.now()) / 1000))}s`;
  }
  // Same-tag redelivery REPLACES the banner on Android (mirrors the web-push
  // `tag` contract and apns-collapse-id): a stale-lease retry after a crash
  // never stacks a second phone notification.
  if (notification.tag) android.notification.tag = String(notification.tag);
  return {
    message: {
      token: deviceToken,
      notification: {
        title: notification.title || 'Waves',
        body: notification.body || '',
      },
      data,
      android,
    },
  };
}

/**
 * Pure: classify an FCM v1 response. Only the FCM `UNREGISTERED` error code marks
 * a token "expired" (deactivate the row). Everything else — including a BARE 404
 * / NOT_FOUND, which FCM also returns for a misconfigured project_id or API path,
 * plus auth/quota/payload/server errors — is a non-expiring failure. This fails
 * soft so one misconfig (wrong service account / project) can't deactivate every
 * Android subscription. Mirrors apns.js's 410/Unregistered-only rule.
 */
function classifyFcmResponse(status, errorCode, retryAfter) {
  if (status >= 200 && status < 300) return { ok: true };
  if (/UNREGISTERED/i.test(errorCode || '')) {
    return { ok: false, expired: true, reason: errorCode || 'unregistered' };
  }
  const retryable = status === 429 || status >= 500;
  const now = Date.now();
  const retryAt = /^\d+$/.test(String(retryAfter))
    ? now + Number(retryAfter) * 1000 : Date.parse(retryAfter);
  const retryAfterMs = Number.isFinite(retryAt) ? Math.max(60000, retryAt - now) : 60000;
  return { ok: false, expired: false, reason: errorCode || `fcm_status_${status || 0}`,
    ...(retryable ? { retryable: true, retryAfterMs } : {}) };
}

/**
 * Send one notification to one device token. Resolves (never rejects) with
 * { ok } | { skipped } | { expired } | { failed } — so a config mistake fails
 * soft and never aborts the surrounding send loop (sendToCustomer / sendToAdmins).
 */
function send(deviceToken, notification, { shouldContinue = null } = {}) {
  return new Promise((resolve) => {
    if (!configured) return resolve({ ok: false, skipped: true, reason: 'fcm_not_configured' });
    if (!deviceToken) return resolve({ ok: false, failed: true, reason: 'missing_device_token' });

    getAccessToken()
      .then(async (token) => {
        if (!token) return resolve({ ok: false, failed: true, retryable: true, reason: 'fcm_token_unavailable' });

        // OAuth can take most of the caller's send window. Recheck only after
        // it resolves and immediately before constructing the provider request.
        if (typeof shouldContinue === 'function') {
          let proceed = false;
          try { proceed = await shouldContinue(); } catch { proceed = false; }
          if (!proceed) return resolve({ ok: false, skipped: true, reason: 'pre_send_check_blocked' });
        }

        let body;
        try {
          body = Buffer.from(JSON.stringify(buildFcmMessage(deviceToken, notification)));
        } catch (err) {
          return resolve({ ok: false, failed: true, reason: err.message });
        }

        let settled = false;
        const finish = (result) => { if (!settled) { settled = true; resolve(result); } };

        try {
          let wallClockKiller;
          const req = https.request(
            {
              method: 'POST',
              host: 'fcm.googleapis.com',
              path: `/v1/projects/${cfg.projectId}/messages:send`,
              headers: {
                authorization: `Bearer ${token}`,
                'content-type': 'application/json',
                'content-length': body.length,
              },
            },
            (res) => {
              let data = '';
              res.setEncoding('utf8');
              res.on('data', (chunk) => { data += chunk; });
              res.on('end', () => {
                let errorCode = null;
                if (data) {
                  try {
                    const j = JSON.parse(data);
                    errorCode = j.error?.details?.[0]?.errorCode || j.error?.status || null;
                  } catch { /* non-JSON body */ }
                }
                const result = classifyFcmResponse(res.statusCode, errorCode, res.headers?.['retry-after']);
                if (!result.ok && !result.expired) {
                  logger.error(`[fcm] send failed status=${res.statusCode} code=${errorCode}`);
                }
                finish(result);
              });
            },
          );
          req.on('error', (err) => { clearTimeout(wallClockKiller); finish({ ok: false, failed: true, retryable: true, reason: err.message }); });
          // setTimeout's socket-inactivity timer only starts once the socket
          // is CONNECTED — a DNS/TCP/TLS stall never reaches it. The
          // wall-clock timer covers the whole request lifetime and destroy()
          // both fails the leg and prevents any late delivery.
          wallClockKiller = setTimeout(() => {
            req.destroy(new Error('fcm_timeout'));
          }, FCM_REQUEST_TIMEOUT_MS);
          req.setTimeout(FCM_REQUEST_TIMEOUT_MS, () => {
            req.destroy(new Error('fcm_timeout'));
          });
          req.on('close', () => clearTimeout(wallClockKiller));
          req.end(body);
        } catch (err) {
          finish({ ok: false, failed: true, reason: err.message });
        }
      })
      .catch((err) => {
        const failure = classifyFcmResponse(err.response?.status, err.code, err.response?.headers?.['retry-after']);
        const networkFailure = ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ECONNREFUSED', 'ENOTFOUND'].includes(err.code);
        resolve({ ok: false, failed: true, reason: `fcm_auth_failed: ${err.message}`,
          ...(failure.retryable || networkFailure ? { retryable: true, retryAfterMs: failure.retryAfterMs || 60000 } : {}) });
      });
  });
}

function status() {
  return {
    available: true,
    configured,
    projectId: cfg.projectId || null,
    error: configured ? null : 'fcm_env_missing',
  };
}

module.exports = {
  FCM_REQUEST_TIMEOUT_MS,
  ANDROID_CHANNELS,
  channelIdForNotification,
  send,
  status,
  // exported for unit tests
  buildFcmMessage,
  classifyFcmResponse,
};
