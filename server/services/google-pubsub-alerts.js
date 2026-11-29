/**
 * Google Cloud Pub/Sub Instant Alerts for Gmail & Google Business Profile Reviews
 *
 * Gated behind GATE_GOOGLE_PUBSUB_ALERTS (dark by default).
 *
 * - verifyPubSubPushRequest(req): fail-closed authentication supporting both
 *   shared static token (GOOGLE_PUBSUB_VERIFICATION_TOKEN via timingSafeEqual)
 *   and Google Cloud Pub/Sub OIDC Bearer ID tokens (GOOGLE_PUBSUB_OIDC_AUDIENCE,
 *   optional GOOGLE_PUBSUB_OIDC_EMAIL). Static query/header tokens are never
 *   shadowed by an attached OIDC Bearer header.
 * - handlePubSubPush(body): decodes base64 JSON envelope, awaits bounded
 *   incremental Gmail sync or targeted GBP review sync (returning 500 on failure
 *   so Pub/Sub retries), and coalesces burst pushes during cooldown into a
 *   scheduled trailing sync so no change waits for hourly polling.
 * - renewGmailWatch(): calls Gmail users.watch to keep the 7-day push watch active.
 * - configureGbpNotifications(): reads existing GBP notificationSetting first,
 *   rejects an existing topic mismatch, merges NEW_REVIEW/UPDATED_REVIEW types
 *   without clobbering existing types, and PATCHes the setting.
 */

const crypto = require('crypto');
const logger = require('./logger');
const { isGooglePubsubAlertsLive } = require('../config/feature-gates');

const DEFAULT_COOLDOWN_MS = 5000;
const DEFAULT_ACK_TIMEOUT_MS = 8000;
const GBP_REVIEW_EVENTS = new Set(['NEW_REVIEW', 'UPDATED_REVIEW']);
const ACCOUNT_NAME_RE = /^accounts\/[A-Za-z0-9_-]+$/;
const REVIEW_RESOURCE_RE = /^accounts\/\d+\/locations\/\d+\/reviews\/[A-Za-z0-9_-]+$/;

const lastTriggerAt = new Map();
const trailingTimers = new Map();
const pendingGbpReviews = new Set();
let pendingGbpFullFallback = false;
let pendingGmailSync = false;

let _oidcClient = null;
function getOidcClient() {
  if (!_oidcClient) {
    const { google } = require('googleapis');
    _oidcClient = new google.auth.OAuth2();
  }
  return _oidcClient;
}

function resetCooldowns() {
  lastTriggerAt.clear();
  for (const timer of trailingTimers.values()) {
    clearTimeout(timer);
  }
  trailingTimers.clear();
  pendingGbpReviews.clear();
  pendingGbpFullFallback = false;
  pendingGmailSync = false;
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

function extractBearerToken(req) {
  const authHeader = req?.headers?.authorization;
  if (typeof authHeader !== 'string') return '';
  const match = authHeader.match(/^Bearer\s+(\S+)$/i);
  return match && match[1] ? match[1].trim() : '';
}

function extractStaticTokenCandidates(req) {
  const candidates = [];
  const headerToken = req?.headers?.['x-goog-pubsub-token'];
  if (typeof headerToken === 'string' && headerToken.trim()) {
    candidates.push(headerToken.trim());
  }
  const queryToken = req?.query?.token;
  if (typeof queryToken === 'string' && queryToken.trim()) {
    candidates.push(queryToken.trim());
  }
  const bearer = extractBearerToken(req);
  if (bearer) candidates.push(bearer);
  return candidates;
}

async function verifyOidcBearerToken(bearerToken, audience, expectedEmail, verifyIdTokenImpl) {
  try {
    const verifyFn = verifyIdTokenImpl || ((opts) => getOidcClient().verifyIdToken(opts));
    const ticket = await verifyFn({ idToken: bearerToken, audience });
    const payload = typeof ticket?.getPayload === 'function' ? ticket.getPayload() : ticket;
    if (!payload || payload.email_verified !== true) {
      return { ok: false, status: 403, reason: 'invalid_oidc_token' };
    }
    if (expectedEmail && String(payload.email || '').toLowerCase() !== expectedEmail.toLowerCase()) {
      return { ok: false, status: 403, reason: 'oidc_email_mismatch' };
    }
    return { ok: true, method: 'oidc', email: payload.email || null };
  } catch {
    return { ok: false, status: 403, reason: 'invalid_oidc_token' };
  }
}

async function verifyPubSubPushRequest(req, options = {}) {
  const expectedToken = String(process.env.GOOGLE_PUBSUB_VERIFICATION_TOKEN || '').trim();
  const oidcAudience = String(process.env.GOOGLE_PUBSUB_OIDC_AUDIENCE || '').trim();
  const expectedEmail = String(process.env.GOOGLE_PUBSUB_OIDC_EMAIL || '').trim();

  if (!expectedToken && !oidcAudience) {
    return { ok: false, status: 503, reason: 'verification_token_not_configured' };
  }

  const staticCandidates = extractStaticTokenCandidates(req);
  const bearerToken = extractBearerToken(req);

  if (staticCandidates.length === 0 && !bearerToken) {
    return { ok: false, status: 401, reason: 'missing_token' };
  }

  // Check static shared token across header, query, and bearer so an OIDC
  // Bearer header never shadows a valid ?token= query parameter.
  if (expectedToken && staticCandidates.some((c) => timingSafeTokenEqual(c, expectedToken))) {
    return { ok: true, method: 'token' };
  }

  if (oidcAudience && bearerToken) {
    return verifyOidcBearerToken(bearerToken, oidcAudience, expectedEmail, options.verifyIdToken);
  }

  return { ok: false, status: 403, reason: 'invalid_token' };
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

function awaitBounded(promise, timeoutMs, label) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([Promise.resolve(promise), timeoutPromise]).finally(() => {
    clearTimeout(timer);
  });
}

function scheduleTrailingTimer(kind, delayMs, runner) {
  if (trailingTimers.has(kind)) return;
  const timer = setTimeout(async () => {
    trailingTimers.delete(kind);
    try {
      await runner();
    } catch (err) {
      logger.error(`[google-pubsub] Trailing ${kind} sync failed: ${err?.message || err}`);
    }
  }, Math.max(1, delayMs));
  if (typeof timer.unref === 'function') timer.unref();
  trailingTimers.set(kind, timer);
}

function extractReviewResourceName(payload) {
  const raw = payload.review || payload.reviewName || payload.resourceName || '';
  const trimmed = String(raw).trim();
  return REVIEW_RESOURCE_RE.test(trimmed) ? trimmed : null;
}

async function runGbpReviewSync(googleBusiness, reviewResourceName) {
  if (reviewResourceName && typeof googleBusiness.syncSingleReview === 'function') {
    return googleBusiness.syncSingleReview(reviewResourceName);
  }
  return googleBusiness.syncAllReviews();
}

async function handleGmailPush(now, cooldownMs, ackTimeoutMs, options) {
  const emailSync = options.emailSync || require('./email/email-sync');
  const prev = lastTriggerAt.get('gmail');
  if (prev !== undefined && now - prev < cooldownMs) {
    pendingGmailSync = true;
    scheduleTrailingTimer('gmail', cooldownMs - (now - prev), async () => {
      if (!pendingGmailSync) return;
      pendingGmailSync = false;
      lastTriggerAt.set('gmail', Date.now());
      await emailSync.syncEmails();
    });
    return { ok: true, kind: 'gmail', triggered: false, reason: 'cooldown', trailingScheduled: true };
  }

  lastTriggerAt.set('gmail', now);
  try {
    await awaitBounded(emailSync.syncEmails(), ackTimeoutMs, 'Gmail incremental sync');
    return { ok: true, kind: 'gmail', triggered: true };
  } catch (err) {
    logger.error(`[google-pubsub] Gmail incremental sync failed: ${err?.message || err}`);
    return { ok: false, status: 500, error: 'Gmail incremental sync failed' };
  }
}

async function drainPendingGbpTrailing(googleBusiness) {
  const reviews = [...pendingGbpReviews];
  const needFull = pendingGbpFullFallback;
  pendingGbpReviews.clear();
  pendingGbpFullFallback = false;
  lastTriggerAt.set('gbp_review', Date.now());

  if (needFull) {
    await googleBusiness.syncAllReviews();
    return;
  }
  for (const reviewName of reviews) {
    await runGbpReviewSync(googleBusiness, reviewName);
  }
}

async function handleGbpReviewPush(payload, reviewEventType, now, cooldownMs, ackTimeoutMs, options) {
  const googleBusiness = options.googleBusiness || require('./google-business');
  const reviewResourceName = extractReviewResourceName(payload);
  const prev = lastTriggerAt.get('gbp_review');

  if (prev !== undefined && now - prev < cooldownMs) {
    if (reviewResourceName) pendingGbpReviews.add(reviewResourceName);
    else pendingGbpFullFallback = true;
    scheduleTrailingTimer('gbp_review', cooldownMs - (now - prev), () => drainPendingGbpTrailing(googleBusiness));
    return {
      ok: true,
      kind: 'gbp_review',
      eventType: reviewEventType,
      review: reviewResourceName,
      triggered: false,
      reason: 'cooldown',
      trailingScheduled: true,
    };
  }

  lastTriggerAt.set('gbp_review', now);
  try {
    await awaitBounded(
      runGbpReviewSync(googleBusiness, reviewResourceName),
      ackTimeoutMs,
      `GBP review sync (${reviewEventType})`
    );
    return {
      ok: true,
      kind: 'gbp_review',
      eventType: reviewEventType,
      review: reviewResourceName,
      triggered: true,
    };
  } catch (err) {
    logger.error(`[google-pubsub] GBP review sync (${reviewEventType}) failed: ${err?.message || err}`);
    return { ok: false, status: 500, error: 'GBP review sync failed' };
  }
}

async function handlePubSubPush(body, options = {}) {
  const decoded = decodePubSubMessageData(body);
  if (!decoded.ok) return decoded;

  const payload = decoded.payload;
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const cooldownMs = getCooldownMs(options.cooldownMs);
  const ackTimeoutMs = Number.isFinite(options.ackTimeoutMs) ? options.ackTimeoutMs : DEFAULT_ACK_TIMEOUT_MS;

  if (payload.emailAddress && payload.historyId !== undefined && payload.historyId !== null) {
    return handleGmailPush(now, cooldownMs, ackTimeoutMs, options);
  }

  const reviewEventType = String(payload.type || payload.notificationType || '').toUpperCase();
  if (GBP_REVIEW_EVENTS.has(reviewEventType)) {
    return handleGbpReviewPush(payload, reviewEventType, now, cooldownMs, ackTimeoutMs, options);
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

async function parseJsonSafe(response) {
  const text = await response.text();
  try { return text ? JSON.parse(text) : null; } catch { return null; }
}

async function readExistingGbpSetting(baseUrl, token, fetchImpl) {
  const res = await fetchImpl(baseUrl, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });
  const data = await parseJsonSafe(res);
  if (res.status === 404) return { ok: true, existing: {} };
  if (!res.ok) {
    return { ok: false, status: res.status, error: data?.error?.message || `HTTP ${res.status}` };
  }
  return { ok: true, existing: data || {} };
}

function mergeGbpNotificationTypes(existing) {
  const existingTypes = Array.isArray(existing?.notificationTypes) ? existing.notificationTypes : [];
  return [...new Set([...existingTypes, 'NEW_REVIEW', 'UPDATED_REVIEW'])];
}

async function patchGbpSetting(baseUrl, settingName, topic, notificationTypes, token, fetchImpl) {
  const response = await fetchImpl(`${baseUrl}?updateMask=pubsubTopic,notificationTypes`, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      name: settingName,
      pubsubTopic: topic,
      notificationTypes,
    }),
  });
  const data = await parseJsonSafe(response);
  if (!response.ok) {
    return { ok: false, status: response.status, error: data?.error?.message || `HTTP ${response.status}` };
  }
  return { ok: true, setting: data };
}

async function configureGbpNotifications({
  accountName,
  topicName,
  locationId = 'bradenton',
  accessToken,
  forceOverwriteTopic = false,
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
  const baseUrl = `https://mybusinessnotifications.googleapis.com/v1/${settingName}`;

  const current = await readExistingGbpSetting(baseUrl, token, fetchImpl);
  if (!current.ok) {
    logger.error(`[google-pubsub] Failed reading existing GBP notificationSetting for ${normalizedAccount}: ${current.error}`);
    return current;
  }

  const existingTopic = String(current.existing?.pubsubTopic || '').trim();
  if (existingTopic && existingTopic !== resolvedTopic && !forceOverwriteTopic) {
    logger.warn(`[google-pubsub] Refusing to overwrite existing GBP pubsubTopic for ${normalizedAccount}`);
    return { ok: false, error: 'Existing pubsubTopic mismatch', existingTopic };
  }

  const mergedTypes = mergeGbpNotificationTypes(current.existing);
  const patched = await patchGbpSetting(baseUrl, settingName, resolvedTopic, mergedTypes, token, fetchImpl);
  if (!patched.ok) {
    logger.error(`[google-pubsub] GBP notificationSetting update failed for ${normalizedAccount}: ${patched.error}`);
    return patched;
  }

  logger.info(`[google-pubsub] GBP notifications configured for ${normalizedAccount}`);
  return patched;
}

module.exports = {
  verifyPubSubPushRequest,
  decodePubSubMessageData,
  handlePubSubPush,
  renewGmailWatch,
  configureGbpNotifications,
  resetCooldowns,
};
