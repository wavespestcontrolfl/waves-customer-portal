/**
 * Google Cloud Pub/Sub Instant Alerts for Gmail & Google Business Profile Reviews
 *
 * Gated behind GATE_GOOGLE_PUBSUB_ALERTS (dark by default).
 *
 * - verifyPubSubPushRequest(req): fail-closed shared-token verification using
 *   crypto.timingSafeEqual against GOOGLE_PUBSUB_VERIFICATION_TOKEN.
 * - handlePubSubPush(body): decodes base64 JSON envelope and triggers debounced
 *   incremental Gmail sync (email-sync.js) or GBP review sync (google-business.js)
 *   without blocking the Pub/Sub HTTP ack.
 * - renewGmailWatch(): calls Gmail users.watch to keep the 7-day push watch active.
 * - configureGbpNotifications(): configures GBP My Business Notifications API
 *   for NEW_REVIEW / UPDATED_REVIEW events on a Pub/Sub topic.
 */

const crypto = require('crypto');
const logger = require('./logger');
const { isGooglePubsubAlertsLive } = require('../config/feature-gates');

const DEFAULT_COOLDOWN_MS = 5000;
const GBP_REVIEW_EVENTS = new Set(['NEW_REVIEW', 'UPDATED_REVIEW']);
const ACCOUNT_NAME_RE = /^accounts\/[A-Za-z0-9_-]+$/;

const lastTriggerAt = new Map();

function resetCooldowns() {
  lastTriggerAt.clear();
}

function getCooldownMs(overrideMs) {
  if (Number.isFinite(overrideMs) && overrideMs >= 0) return overrideMs;
  const envVal = Number(process.env.PUBSUB_SYNC_COOLDOWN_MS);
  return Number.isFinite(envVal) && envVal >= 0 ? envVal : DEFAULT_COOLDOWN_MS;
}

function timingSafeTokenEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function extractPushToken(req) {
  const headers = req?.headers || {};
  const headerToken = headers['x-goog-pubsub-token'];
  if (typeof headerToken === 'string' && headerToken.trim()) {
    return headerToken.trim();
  }

  const authHeader = headers.authorization;
  if (typeof authHeader === 'string') {
    const match = authHeader.match(/^Bearer\s+(\S+)$/i);
    if (match && match[1]) return match[1].trim();
  }

  const queryToken = req?.query?.token;
  if (typeof queryToken === 'string' && queryToken.trim()) {
    return queryToken.trim();
  }

  return '';
}

function verifyPubSubPushRequest(req) {
  const expected = String(process.env.GOOGLE_PUBSUB_VERIFICATION_TOKEN || '').trim();
  if (!expected) {
    return { ok: false, status: 503, reason: 'verification_token_not_configured' };
  }

  const provided = extractPushToken(req);
  if (!provided) {
    return { ok: false, status: 401, reason: 'missing_token' };
  }

  if (!timingSafeTokenEqual(provided, expected)) {
    return { ok: false, status: 403, reason: 'invalid_token' };
  }

  return { ok: true };
}

function decodePubSubMessageData(body) {
  const rawData = body?.message?.data;
  if (typeof rawData !== 'string' || !rawData.trim()) {
    return { ok: false, status: 400, error: 'Missing Pub/Sub message.data' };
  }

  try {
    const decoded = Buffer.from(rawData, 'base64').toString('utf8');
    const parsed = JSON.parse(decoded);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: 'Pub/Sub message.data must decode to a JSON object' };
    }
    return { ok: true, payload: parsed };
  } catch {
    return { ok: false, status: 400, error: 'Malformed base64/JSON in Pub/Sub message.data' };
  }
}

function consumeCooldown(kind, now, cooldownMs) {
  const prev = lastTriggerAt.get(kind);
  if (prev !== undefined && now - prev < cooldownMs) {
    return false;
  }
  lastTriggerAt.set(kind, now);
  return true;
}

function fireAndForget(label, fn) {
  try {
    Promise.resolve(fn()).catch((err) => {
      logger.error(`[google-pubsub] ${label} failed: ${err?.message || err}`);
    });
  } catch (err) {
    logger.error(`[google-pubsub] ${label} failed: ${err?.message || err}`);
  }
}

function handlePubSubPush(body, options = {}) {
  const decoded = decodePubSubMessageData(body);
  if (!decoded.ok) return decoded;

  const payload = decoded.payload;
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const cooldownMs = getCooldownMs(options.cooldownMs);

  // 1. Gmail watch notification: { emailAddress, historyId }
  if (payload.emailAddress && payload.historyId !== undefined && payload.historyId !== null) {
    if (!consumeCooldown('gmail', now, cooldownMs)) {
      return { ok: true, kind: 'gmail', triggered: false, reason: 'cooldown' };
    }
    const emailSync = options.emailSync || require('./email/email-sync');
    fireAndForget('Gmail incremental sync', () => emailSync.syncEmails());
    return { ok: true, kind: 'gmail', triggered: true };
  }

  // 2. GBP review notification: { type: 'NEW_REVIEW' | 'UPDATED_REVIEW', ... }
  const reviewEventType = String(payload.type || payload.notificationType || '').toUpperCase();
  if (GBP_REVIEW_EVENTS.has(reviewEventType)) {
    if (!consumeCooldown('gbp_review', now, cooldownMs)) {
      return {
        ok: true,
        kind: 'gbp_review',
        eventType: reviewEventType,
        triggered: false,
        reason: 'cooldown',
      };
    }
    const googleBusiness = options.googleBusiness || require('./google-business');
    fireAndForget(`GBP review sync (${reviewEventType})`, () => googleBusiness.syncAllReviews());
    return { ok: true, kind: 'gbp_review', eventType: reviewEventType, triggered: true };
  }

  return { ok: true, kind: 'unknown', triggered: false };
}

async function renewGmailWatch(options = {}) {
  if (!isGooglePubsubAlertsLive()) {
    return { ok: false, skipped: 'gate_off' };
  }

  const topicName = String(options.topicName || process.env.GOOGLE_PUBSUB_GMAIL_TOPIC || '').trim();
  if (!topicName) {
    logger.warn('[google-pubsub] GOOGLE_PUBSUB_GMAIL_TOPIC not set — skipping Gmail watch renewal');
    return { ok: false, skipped: 'missing_topic' };
  }

  const gmailClient = options.gmailClient || require('./email/gmail-client');
  const connected = await gmailClient.isConnected();
  if (!connected) {
    logger.warn('[google-pubsub] Gmail not connected — skipping watch renewal');
    return { ok: false, skipped: 'gmail_not_connected' };
  }

  const gmail = await gmailClient.getGmail();
  const res = await gmail.users.watch({
    userId: 'me',
    requestBody: {
      topicName,
      labelIds: Array.isArray(options.labelIds) && options.labelIds.length ? options.labelIds : ['INBOX'],
    },
  });

  const historyId = res?.data?.historyId || null;
  const expiration = res?.data?.expiration || null;
  logger.info(`[google-pubsub] Gmail watch renewed (historyId=${historyId}, expiration=${expiration})`);
  return { ok: true, historyId, expiration };
}

async function resolveGbpAccessToken(locationId, googleBusiness) {
  const gbp = googleBusiness || require('./google-business');
  const client = await gbp._getClient(locationId);
  if (!client) return null;
  const tokenRes = await client.getAccessToken();
  return typeof tokenRes === 'string' ? tokenRes : (tokenRes?.token || null);
}

async function configureGbpNotifications({
  accountName,
  topicName,
  locationId = 'bradenton',
  accessToken,
  googleBusiness,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!isGooglePubsubAlertsLive()) {
    return { ok: false, skipped: 'gate_off' };
  }

  const normalizedAccount = String(accountName || '').trim().replace(/^\/+/, '');
  const resolvedTopic = String(topicName || process.env.GOOGLE_PUBSUB_GBP_TOPIC || '').trim();
  if (!ACCOUNT_NAME_RE.test(normalizedAccount) || !resolvedTopic) {
    return { ok: false, skipped: 'missing_or_invalid_config' };
  }

  const token = accessToken || await resolveGbpAccessToken(locationId, googleBusiness);
  if (!token) {
    return { ok: false, error: 'GBP OAuth client not configured' };
  }

  const settingName = `${normalizedAccount}/notificationSetting`;
  const url = `https://mybusinessnotifications.googleapis.com/v1/${settingName}?updateMask=pubsubTopic,notificationTypes`;
  const response = await fetchImpl(url, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      name: settingName,
      pubsubTopic: resolvedTopic,
      notificationTypes: ['NEW_REVIEW', 'UPDATED_REVIEW'],
    }),
  });

  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }

  if (!response.ok) {
    const errMsg = data?.error?.message || `HTTP ${response.status}`;
    logger.error(`[google-pubsub] GBP notificationSetting update failed for ${normalizedAccount}: ${errMsg}`);
    return { ok: false, status: response.status, error: errMsg };
  }

  logger.info(`[google-pubsub] GBP notifications configured for ${normalizedAccount}`);
  return { ok: true, setting: data };
}

module.exports = {
  verifyPubSubPushRequest,
  decodePubSubMessageData,
  handlePubSubPush,
  renewGmailWatch,
  configureGbpNotifications,
  resetCooldowns,
};
