/**
 * Google Cloud Pub/Sub Instant Alerts for Gmail & Google Business Profile Reviews
 *
 * Gated behind GATE_GOOGLE_PUBSUB_ALERTS (dark by default).
 *
 * - verifyPubSubPushRequest(req): fail-closed authentication supporting:
 *   1. Shared static token (GOOGLE_PUBSUB_VERIFICATION_TOKEN via timingSafeEqual)
 *      checked across x-goog-pubsub-token, ?token=, and Authorization: Bearer.
 *   2. Google Cloud Pub/Sub OIDC Bearer ID tokens requiring BOTH
 *      GOOGLE_PUBSUB_OIDC_AUDIENCE AND GOOGLE_PUBSUB_OIDC_EMAIL (verified via
 *      OAuth2Client.verifyIdToken).
 * - handlePubSubPush(body): decodes base64 JSON envelope, enforces an in-memory
 *   burst cooldown (returning retryable 429 + retryAfterSec so Pub/Sub durably
 *   redelivers after cooldown without volatile in-memory timers), awaits bounded
 *   sync completion, and returns retryable 500 on any sync error/skip/timeout.
 * - renewGmailWatch(): calls Gmail users.watch to keep the 7-day push watch active.
 * - configureGbpNotifications(): reads existing GBP notificationSetting first,
 *   rejects an existing topic mismatch, merges NEW_REVIEW/UPDATED_REVIEW types
 *   without clobbering existing types, and PATCHes the setting.
 */

const crypto = require('crypto');
const logger = require('./logger');
const { isGooglePubsubAlertsLive } = require('../config/feature-gates');
const { WAVES_LOCATIONS } = require('../config/locations');

const DEFAULT_COOLDOWN_MS = 5000;
const DEFAULT_ACK_TIMEOUT_MS = 8000;
const GBP_REVIEW_EVENTS = new Set(['NEW_REVIEW', 'UPDATED_REVIEW']);
const ACCOUNT_NAME_RE = /^accounts\/[A-Za-z0-9_-]+$/;
const REVIEW_RESOURCE_RE = /^accounts\/\d+\/locations\/\d+\/reviews\/[A-Za-z0-9_-]+$/;
const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const NUMERIC_ID_RE = /^\d+$/;
const NON_RETRYABLE_GBP_SKIPS = new Set(['unknown_location', 'invalid_review_resource']);

const lastTriggerAt = new Map();
const inFlightSyncs = new Set();
let gbpFallbackInFlight = null;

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
  inFlightSyncs.clear();
  gbpFallbackInFlight = null;
}

function resolveClock(nowOption) {
  if (typeof nowOption === 'function') return nowOption;
  if (Number.isFinite(nowOption)) return () => nowOption;
  return () => Date.now();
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
    if (String(payload.email || '').toLowerCase() !== expectedEmail.toLowerCase()) {
      return { ok: false, status: 403, reason: 'oidc_email_mismatch' };
    }
    return { ok: true, method: 'oidc', email: payload.email };
  } catch {
    return { ok: false, status: 403, reason: 'invalid_oidc_token' };
  }
}

async function verifyPubSubPushRequest(req, options = {}) {
  const expectedToken = String(process.env.GOOGLE_PUBSUB_VERIFICATION_TOKEN || '').trim();
  const oidcAudience = String(process.env.GOOGLE_PUBSUB_OIDC_AUDIENCE || '').trim();
  const expectedEmail = String(process.env.GOOGLE_PUBSUB_OIDC_EMAIL || '').trim();
  const oidcEnabled = Boolean(oidcAudience && expectedEmail);

  if (!expectedToken && !oidcEnabled) {
    return { ok: false, status: 503, reason: 'verification_token_not_configured' };
  }

  const staticCandidates = extractStaticTokenCandidates(req);
  const bearerToken = extractBearerToken(req);

  if (staticCandidates.length === 0 && !bearerToken) {
    return { ok: false, status: 401, reason: 'missing_token' };
  }

  if (expectedToken && staticCandidates.some((c) => timingSafeTokenEqual(c, expectedToken))) {
    return { ok: true, method: 'token' };
  }

  if (oidcEnabled && bearerToken) {
    return verifyOidcBearerToken(bearerToken, oidcAudience, expectedEmail, options.verifyIdToken);
  }

  return { ok: false, status: 403, reason: 'invalid_token' };
}

function decodePubSubMessageData(body) {
  const rawData = body?.message?.data;
  if (typeof rawData !== 'string' || !rawData.trim()) {
    return { ok: false, status: 400, error: 'Missing Pub/Sub message.data' };
  }

  const trimmed = rawData.trim();
  if (!STRICT_BASE64_RE.test(trimmed)) {
    return { ok: false, status: 400, error: 'Malformed base64/JSON in Pub/Sub message.data' };
  }

  try {
    const decoded = Buffer.from(trimmed, 'base64').toString('utf8');
    const parsed = JSON.parse(decoded);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: 'Pub/Sub message.data must decode to a JSON object' };
    }
    return { ok: true, payload: parsed };
  } catch {
    return { ok: false, status: 400, error: 'Malformed base64/JSON in Pub/Sub message.data' };
  }
}

function awaitBounded(fnOrPromise, timeoutMs, label) {
  let timer;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const tracked = typeof fnOrPromise === 'function'
    ? Promise.resolve().then(() => fnOrPromise(controller ? controller.signal : undefined))
    : Promise.resolve(fnOrPromise);
  // Prevent late rejections after timeout from becoming unhandled rejections.
  tracked.catch(() => {});
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      if (controller) controller.abort();
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([tracked, timeoutPromise]).finally(() => {
    clearTimeout(timer);
  });
}

function checkCooldown(kind, now, cooldownMs) {
  if (inFlightSyncs.has(kind)) {
    const retryAfterSec = Math.max(1, Math.ceil(cooldownMs / 1000));
    return {
      ok: false,
      status: 429,
      error: 'Sync already in progress — retry',
      retryAfterSec,
      inFlight: true,
    };
  }
  const prev = lastTriggerAt.get(kind);
  if (prev !== undefined && now >= prev && now - prev < cooldownMs) {
    const retryAfterSec = Math.max(1, Math.ceil((cooldownMs - (now - prev)) / 1000));
    return { ok: false, status: 429, error: 'Sync cooldown active — retry', retryAfterSec };
  }
  return null;
}

function inspectReviewResourceField(payload) {
  const raw = payload.review ?? payload.reviewName ?? payload.resourceName;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { provided: false, valid: true, resourceName: null };
  }
  const trimmed = String(raw).trim();
  if (!REVIEW_RESOURCE_RE.test(trimmed)) {
    return { provided: true, valid: false, resourceName: null };
  }
  return { provided: true, valid: true, resourceName: trimmed };
}

function isHistoryBehind(syncedHistoryId, pushedHistoryId) {
  const syncedStr = String(syncedHistoryId ?? '').trim();
  const pushedStr = String(pushedHistoryId ?? '').trim();
  if (!NUMERIC_ID_RE.test(syncedStr) || !NUMERIC_ID_RE.test(pushedStr)) return false;
  return BigInt(syncedStr) < BigInt(pushedStr);
}

function isGmailSyncIncomplete(result, pushedHistoryId) {
  if (!result || typeof result !== 'object') return false;
  if (result.error || result.ok === false || result.retry === true || result.skipped) return true;
  if (Number(result.held) > 0) return true;
  if (result.lastHistoryId !== undefined && isHistoryBehind(result.lastHistoryId, pushedHistoryId)) {
    return true;
  }
  return false;
}

async function handleGmailPush(pushedHistoryId, getNow, cooldownMs, ackTimeoutMs, options) {
  const cooldownHit = checkCooldown('gmail', getNow(), cooldownMs);
  if (cooldownHit) return cooldownHit;

  inFlightSyncs.add('gmail');
  try {
    const emailSync = options.emailSync || require('./email/email-sync');
    const syncResult = await awaitBounded(
      () => emailSync.syncEmails({ includeCursorMeta: true }),
      ackTimeoutMs,
      'Gmail incremental sync'
    );
    if (isGmailSyncIncomplete(syncResult, pushedHistoryId)) {
      logger.warn(`[google-pubsub] Gmail sync incomplete: ${syncResult.error || syncResult.skipped || 'cursor_behind_or_held'}`);
      return { ok: false, status: 500, error: 'Gmail incremental sync incomplete' };
    }
    lastTriggerAt.set('gmail', getNow());
    return { ok: true, kind: 'gmail', triggered: true };
  } catch (err) {
    logger.error(`[google-pubsub] Gmail incremental sync failed: ${err?.message || err}`);
    return { ok: false, status: 500, error: 'Gmail incremental sync failed' };
  } finally {
    inFlightSyncs.delete('gmail');
  }
}

function hasConcurrentSkipSource(sources) {
  if (!sources || typeof sources !== 'object') return false;
  return Object.values(sources).some((s) => s === 'concurrent_skip');
}

function resolveGbpLocationForReview(reviewResourceName) {
  const match = String(reviewResourceName || '').trim().match(
    /^accounts\/(\d+)\/locations\/(\d+)\/reviews\/[A-Za-z0-9_-]+$/
  );
  if (!match) return null;
  const locationResource = `accounts/${match[1]}/locations/${match[2]}`;
  return WAVES_LOCATIONS.find((loc) => loc.googleLocationResourceName === locationResource) || null;
}

function isGbpNotFoundError(err) {
  if (!err || typeof err !== 'object') return false;
  if (
    Number(err.googleStatus) === 404
    || Number(err.status) === 404
    || Number(err.statusCode) === 404
    || Number(err.code) === 404
  ) {
    return true;
  }
  const msg = String(err.message || '');
  return /(?:^|\s)(?:HTTP\s+|status\s+)?404(?:\s|$)|\bNOT_FOUND\b/.test(msg);
}

function evaluateGbpSyncOutcome(syncResult, reviewResourceName, reviewEventType, fallback = null) {
  if (syncResult?.skipped && NON_RETRYABLE_GBP_SKIPS.has(syncResult.skipped)) {
    return {
      ok: true,
      kind: 'gbp_review',
      eventType: reviewEventType,
      review: reviewResourceName,
      triggered: false,
      reason: syncResult.skipped,
    };
  }
  const hasErrors = Array.isArray(syncResult?.errors) && syncResult.errors.length > 0;
  const targetedStoredNothing = Boolean(reviewResourceName) && syncResult && syncResult.synced === 0;
  if (
    syncResult?.skipped
    || syncResult?.error
    || hasErrors
    || targetedStoredNothing
    || hasConcurrentSkipSource(syncResult?.sources)
  ) {
    return { ok: false, status: 500, error: 'GBP review sync incomplete' };
  }
  return {
    ok: true,
    kind: 'gbp_review',
    eventType: reviewEventType,
    review: reviewResourceName,
    triggered: true,
    ...(fallback ? { fallback } : {}),
  };
}

function runDeduplicatedGbpFallback(googleBusiness) {
  if (!gbpFallbackInFlight) {
    gbpFallbackInFlight = Promise.resolve(googleBusiness.syncAllReviews()).finally(() => {
      gbpFallbackInFlight = null;
    });
  }
  return gbpFallbackInFlight;
}

async function runGbpNotFoundFallback(googleBusiness, loc, reviewResourceName, reviewEventType, signal) {
  logger.warn(
    `[google-pubsub] GBP getReview 404 for ${loc.id} (${reviewEventType}); falling back to location recent review sync`
  );
  if (typeof googleBusiness.syncLocationRecentReviews === 'function') {
    const syncResult = await googleBusiness.syncLocationRecentReviews(loc.id, { reviewResourceName, signal });
    return { syncResult, fallback: 'location_list' };
  }
  const syncResult = await runDeduplicatedGbpFallback(googleBusiness);
  return { syncResult, fallback: 'all_locations' };
}

async function runGbpReviewSync(googleBusiness, reviewResourceName, reviewEventType, signal) {
  if (!reviewResourceName || typeof googleBusiness.syncSingleReview !== 'function') {
    return { syncResult: await runDeduplicatedGbpFallback(googleBusiness), fallback: null };
  }
  try {
    const syncResult = await googleBusiness.syncSingleReview(reviewResourceName);
    if (!signal?.aborted && isGbpNotFoundError(syncResult)) {
      const loc = resolveGbpLocationForReview(reviewResourceName);
      if (loc) return runGbpNotFoundFallback(googleBusiness, loc, reviewResourceName, reviewEventType, signal);
    }
    return { syncResult, fallback: null };
  } catch (err) {
    if (signal?.aborted || !isGbpNotFoundError(err)) throw err;
    const loc = resolveGbpLocationForReview(reviewResourceName);
    if (!loc) throw err;
    return runGbpNotFoundFallback(googleBusiness, loc, reviewResourceName, reviewEventType, signal);
  }
}

async function handleGbpReviewPush(payload, reviewEventType, getNow, cooldownMs, ackTimeoutMs, options) {
  const reviewField = inspectReviewResourceField(payload);
  if (!reviewField.valid) {
    return { ok: false, status: 400, error: 'Invalid GBP review resource name' };
  }

  const cooldownHit = checkCooldown('gbp_review', getNow(), cooldownMs);
  if (cooldownHit) return cooldownHit;

  const reviewResourceName = reviewField.resourceName;
  inFlightSyncs.add('gbp_review');
  try {
    const googleBusiness = options.googleBusiness || require('./google-business');
    const { syncResult, fallback } = await awaitBounded(
      (signal) => runGbpReviewSync(googleBusiness, reviewResourceName, reviewEventType, signal),
      ackTimeoutMs,
      `GBP review sync (${reviewEventType})`
    );
    const outcome = evaluateGbpSyncOutcome(syncResult, reviewResourceName, reviewEventType, fallback);
    if (outcome.ok && outcome.triggered) {
      lastTriggerAt.set('gbp_review', getNow());
    }
    return outcome;
  } catch (err) {
    logger.error(`[google-pubsub] GBP review sync (${reviewEventType}) failed: ${err?.message || err}`);
    return { ok: false, status: 500, error: 'GBP review sync failed' };
  } finally {
    inFlightSyncs.delete('gbp_review');
  }
}

async function handlePubSubPush(body, options = {}) {
  const decoded = decodePubSubMessageData(body);
  if (!decoded.ok) return decoded;

  const payload = decoded.payload;
  const getNow = resolveClock(options.now);
  const cooldownMs = getCooldownMs(options.cooldownMs);
  const ackTimeoutMs = Number.isFinite(options.ackTimeoutMs) ? options.ackTimeoutMs : DEFAULT_ACK_TIMEOUT_MS;

  if (payload.emailAddress && payload.historyId !== undefined && payload.historyId !== null) {
    return handleGmailPush(payload.historyId, getNow, cooldownMs, ackTimeoutMs, options);
  }

  const reviewEventType = String(payload.type || payload.notificationType || '').toUpperCase();
  if (GBP_REVIEW_EVENTS.has(reviewEventType)) {
    return handleGbpReviewPush(payload, reviewEventType, getNow, cooldownMs, ackTimeoutMs, options);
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
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, status: res.status, error: 'Unreadable GBP notificationSetting response' };
  }
  return { ok: true, existing: data };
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

function resolveGbpLocationIdForAccount(normalizedAccount) {
  const accountId = normalizedAccount.replace(/^accounts\//, '');
  const matched = WAVES_LOCATIONS.find((loc) => (
    loc.googleAccountId === accountId
    || (typeof loc.googleLocationResourceName === 'string'
      && loc.googleLocationResourceName.startsWith(`${normalizedAccount}/`))
  ));
  return matched ? matched.id : null;
}

function validateGbpNotificationConfig({ accountName, topicName, locationId }) {
  const normalizedAccount = String(accountName || '').trim().replace(/^\/+/, '');
  const resolvedTopic = String(topicName || process.env.GOOGLE_PUBSUB_GBP_TOPIC || '').trim();
  if (!ACCOUNT_NAME_RE.test(normalizedAccount) || !resolvedTopic) {
    return { ok: false, skipped: 'missing_or_invalid_config' };
  }

  const matchedLocationId = resolveGbpLocationIdForAccount(normalizedAccount);
  if (!matchedLocationId) {
    logger.warn(`[google-pubsub] Refusing to configure GBP notifications for unknown account ${normalizedAccount}`);
    return { ok: false, error: `Unknown GBP account: ${normalizedAccount}` };
  }

  const explicitLocationId = locationId === undefined || locationId === null
    ? ''
    : String(locationId).trim();
  if (explicitLocationId && explicitLocationId !== matchedLocationId) {
    logger.warn(
      `[google-pubsub] Refusing to configure GBP notifications: ${normalizedAccount} belongs to ${matchedLocationId}, not ${explicitLocationId}`
    );
    return {
      ok: false,
      error: `GBP account ${normalizedAccount} does not match location ${explicitLocationId}`,
    };
  }

  return { ok: true, normalizedAccount, resolvedTopic, matchedLocationId };
}

async function configureGbpNotifications({
  accountName,
  topicName,
  locationId,
  accessToken,
  forceOverwriteTopic = false,
  googleBusiness,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!isGooglePubsubAlertsLive()) {
    return { ok: false, skipped: 'gate_off' };
  }

  const validated = validateGbpNotificationConfig({ accountName, topicName, locationId });
  if (!validated.ok) return validated;
  const { normalizedAccount, resolvedTopic, matchedLocationId } = validated;

  const token = accessToken || await resolveGbpAccessToken(matchedLocationId, googleBusiness);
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

  logger.info(`[google-pubsub] GBP notifications configured for ${normalizedAccount} (${matchedLocationId})`);
  return { ...patched, locationId: matchedLocationId };
}

module.exports = {
  verifyPubSubPushRequest,
  decodePubSubMessageData,
  handlePubSubPush,
  renewGmailWatch,
  configureGbpNotifications,
  resolveGbpLocationIdForAccount,
  resetCooldowns,
};
