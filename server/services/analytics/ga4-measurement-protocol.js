/**
 * Google Analytics 4 (GA4) Measurement Protocol — Offline Conversion Events
 *
 * Helper service for sending server-side offline conversion events
 * (phone_booking, estimate_accepted, job_completed_revenue) to GA4 Measurement
 * Protocol. Strictly allowlists non-PII event fields, fixed category enums,
 * structured transaction IDs, and validated client_id formats so customer
 * details can never leave through GA4.
 *
 * Feature Gate:
 *   GATE_GA4_MEASUREMENT_PROTOCOL=true (dark/off by default; read at call time)
 *
 * ENV:
 *   GA4_MEASUREMENT_ID — GA4 Web stream measurement ID (e.g. "G-XXXXXXXXXX")
 *   GA4_API_SECRET     — GA4 Measurement Protocol API secret (never logged)
 */

const crypto = require('crypto');
const logger = require('../logger');
const { isGa4MeasurementProtocolLive } = require('../../config/feature-gates');

const MP_COLLECT_URL = 'https://www.google-analytics.com/mp/collect';
const MP_DEBUG_COLLECT_URL = 'https://www.google-analytics.com/debug/mp/collect';
const DEFAULT_TIMEOUT_MS = 10000;
const ALLOWED_CURRENCY = 'USD';

const ALLOWED_EVENTS = Object.freeze([
  'phone_booking',
  'estimate_accepted',
  'job_completed_revenue',
]);

// Accepted client_id formats:
// 1. Standard GA4 browser client ID: "<random_digits>.<10_digit_unix_timestamp>"
// 2. Pseudonymous SHA-256 hash produced by hashClientId(): "waves.<32_hex_chars>"
const GA_BROWSER_CLIENT_ID_RE = /^\d{1,20}\.\d{10}$/;
const HASHED_CLIENT_ID_RE = /^waves\.[0-9a-f]{32}$/;

// Structured internal transaction ID prefix (cannot match phone numbers or names)
const TRANSACTION_ID_RE = /^(?:inv|est|job|call|lead|txn)_[a-zA-Z0-9]{1,48}$/;
const SESSION_ID_RE = /^\d{1,20}$/;

const ALLOWED_SERVICE_LINES = new Set([
  'general_pest', 'mosquito', 'lawn', 'termite', 'rodent', 'wdo',
  'bed_bug', 'fire_ant', 'tree_shrub', 'commercial', 'other',
]);
const ALLOWED_CALL_SOURCES = new Set([
  'google_ads', 'google_organic', 'gbp', 'lsa', 'direct',
  'referral', 'facebook', 'nextdoor', 'bing', 'other',
]);
const ALLOWED_BOOKING_CHANNELS = new Set([
  'inbound_call', 'voicemail_callback', 'sms', 'web', 'portal', 'staff',
]);
const ALLOWED_ESTIMATE_TYPES = new Set([
  'recurring', 'one_time', 'bundle', 'exclusion', 'wdo', 'termite', 'commercial',
]);
const ALLOWED_PLAN_FREQUENCIES = new Set([
  'one_time', 'monthly', 'bi_monthly', 'quarterly', 'annual',
]);
const ALLOWED_SERVICE_TYPES = new Set([
  'initial', 'recurring', 'one_time', 'reservice', 'inspection', 'exclusion',
]);

const isInSet = (set) => (v) => typeof v === 'string' && set.has(v);
const isTransactionId = (v) => typeof v === 'string' && TRANSACTION_ID_RE.test(v);
const isNonNegativeNumber = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isPositiveInt = (v) => typeof v === 'number' && Number.isInteger(v) && v > 0;
const isCurrencyUsd = (v) => v === ALLOWED_CURRENCY;
const isSessionId = (v) => (
  (typeof v === 'string' && SESSION_ID_RE.test(v)) || isPositiveInt(v)
);

function freezeNullProto(entries) {
  return Object.freeze(Object.assign(Object.create(null), entries));
}

const COMMON_PARAM_VALIDATORS = freezeNullProto({
  value: isNonNegativeNumber,
  currency: isCurrencyUsd,
  service_line: isInSet(ALLOWED_SERVICE_LINES),
  transaction_id: isTransactionId,
  engagement_time_msec: isPositiveInt,
  session_id: isSessionId,
});

// Strict per-event allowlist with null-prototype maps + Object.hasOwn checks.
const EVENT_PARAM_VALIDATORS = freezeNullProto({
  phone_booking: freezeNullProto({
    ...COMMON_PARAM_VALIDATORS,
    call_source: isInSet(ALLOWED_CALL_SOURCES),
    booking_channel: isInSet(ALLOWED_BOOKING_CHANNELS),
  }),
  estimate_accepted: freezeNullProto({
    ...COMMON_PARAM_VALIDATORS,
    estimate_type: isInSet(ALLOWED_ESTIMATE_TYPES),
    plan_frequency: isInSet(ALLOWED_PLAN_FREQUENCIES),
  }),
  job_completed_revenue: freezeNullProto({
    ...COMMON_PARAM_VALIDATORS,
    service_type: isInSet(ALLOWED_SERVICE_TYPES),
    plan_frequency: isInSet(ALLOWED_PLAN_FREQUENCIES),
  }),
});

/**
 * Create a pseudonymous GA4 client_id from an internal identifier (never raw PII).
 */
function hashClientId(rawId, salt = '') {
  const normalized = String(rawId == null ? '' : rawId).trim();
  if (!normalized) {
    throw new Error('GA4 Measurement Protocol: rawId is required to hash client_id');
  }
  const digest = crypto
    .createHash('sha256')
    .update(`${salt}:${normalized}`)
    .digest('hex')
    .slice(0, 32);
  return `waves.${digest}`;
}

/**
 * Scrub api_secret values and query parameters from any error or log string.
 */
function redactSecret(text, apiSecret) {
  let out = String(text == null ? '' : text);
  out = out.replace(/api_secret=[^&\s'"]+/gi, 'api_secret=[REDACTED]');
  if (apiSecret && typeof apiSecret === 'string') {
    const raw = apiSecret.trim();
    if (raw) {
      out = out.split(raw).join('[REDACTED]');
      const encoded = encodeURIComponent(raw);
      if (encoded !== raw) {
        out = out.split(encoded).join('[REDACTED]');
      }
    }
  }
  return out;
}

function validateClientId(clientId) {
  if (typeof clientId !== 'string' || !clientId.trim()) {
    throw new Error('GA4 Measurement Protocol: client_id is required');
  }
  const trimmed = clientId.trim();
  if (!GA_BROWSER_CLIENT_ID_RE.test(trimmed) && !HASHED_CLIENT_ID_RE.test(trimmed)) {
    throw new Error(
      'GA4 Measurement Protocol: client_id must be a valid GA browser ID (<digits>.<10-digit-ts>) or hashClientId() value'
    );
  }
  return trimmed;
}

function validateEventParams(eventName, params, value, currency) {
  if (params !== undefined && (typeof params !== 'object' || params === null || Array.isArray(params))) {
    throw new Error('GA4 Measurement Protocol: params must be a plain object');
  }

  const validators = EVENT_PARAM_VALIDATORS[eventName];
  const merged = { ...(params || {}) };
  if (value !== undefined) merged.value = value;
  if (currency !== undefined) merged.currency = currency;

  if (merged.value !== undefined && merged.currency === undefined) {
    merged.currency = ALLOWED_CURRENCY;
  }

  const clean = {};
  for (const [key, val] of Object.entries(merged)) {
    if (val === undefined || val === null) continue;
    if (!Object.hasOwn(validators, key)) {
      throw new Error(`GA4 Measurement Protocol: param '${key}' is not allowlisted for '${eventName}'`);
    }
    const validator = validators[key];
    if (!validator(val)) {
      throw new Error(`GA4 Measurement Protocol: invalid value for param '${key}'`);
    }
    clean[key] = val;
  }

  return clean;
}

function validateEventPayload({
  eventName,
  clientId,
  value,
  currency,
  params,
  timestampMicros,
  nonPersonalizedAds,
} = {}) {
  if (typeof eventName !== 'string' || !Object.hasOwn(EVENT_PARAM_VALIDATORS, eventName)) {
    throw new Error(
      `GA4 Measurement Protocol: unsupported event '${eventName}' (allowed: ${ALLOWED_EVENTS.join(', ')})`
    );
  }

  const validClientId = validateClientId(clientId);
  const cleanParams = validateEventParams(eventName, params, value, currency);

  const payload = {
    client_id: validClientId,
    events: [
      {
        name: eventName,
        params: cleanParams,
      },
    ],
  };

  if (timestampMicros !== undefined && timestampMicros !== null) {
    if (!isPositiveInt(timestampMicros)) {
      throw new Error('GA4 Measurement Protocol: timestampMicros must be a positive integer');
    }
    payload.timestamp_micros = timestampMicros;
  }

  if (nonPersonalizedAds === true) {
    payload.non_personalized_ads = true;
  }

  return payload;
}

function buildCollectUrl(measurementId, apiSecret, debug) {
  const base = debug ? MP_DEBUG_COLLECT_URL : MP_COLLECT_URL;
  const qs = new URLSearchParams({
    measurement_id: measurementId,
    api_secret: apiSecret,
  });
  return `${base}?${qs.toString()}`;
}

/**
 * Send one offline conversion event to GA4 Measurement Protocol.
 * Returns { sent: false, skipped: 'gate_off' | 'unconfigured', payload } when
 * the feature gate is off or credentials are missing.
 * Debug calls validate against /debug/mp/collect (excluded from GA4 reports)
 * and return { sent: false, debug: true, validated, status, validationMessages, payload }.
 */
async function sendOfflineEvent(input = {}, options = {}) {
  const payload = validateEventPayload(input);

  if (!isGa4MeasurementProtocolLive()) {
    return { sent: false, skipped: 'gate_off', payload };
  }

  const env = options.env || process.env;
  const measurementId = String(env.GA4_MEASUREMENT_ID || '').trim();
  const apiSecret = String(env.GA4_API_SECRET || '').trim();

  if (!measurementId || !apiSecret) {
    return { sent: false, skipped: 'unconfigured', payload };
  }

  const debug = Boolean(input.debug);
  const fetchFn = options.fetchFn || globalThis.fetch;
  const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
  const url = buildCollectUrl(measurementId, apiSecret, debug);

  let response;
  try {
    response = await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const safeMsg = redactSecret(err?.message || err, apiSecret);
    logger.error(`[GA4 MP] Request failed for ${input.eventName}: ${safeMsg}`);
    throw new Error(`GA4 Measurement Protocol request failed: ${safeMsg}`);
  }

  if (!response.ok) {
    let bodyText = '';
    try {
      bodyText = await response.text();
    } catch {
      bodyText = '';
    }
    const safeBody = redactSecret(bodyText, apiSecret).slice(0, 300);
    const safeMsg = `GA4 Measurement Protocol HTTP ${response.status}${safeBody ? `: ${safeBody}` : ''}`;
    logger.error(`[GA4 MP] ${safeMsg}`);
    const error = new Error(safeMsg);
    error.status = response.status;
    throw error;
  }

  if (debug) {
    const body = await response.json();
    const validationMessages = Array.isArray(body?.validationMessages) ? body.validationMessages : [];
    return {
      sent: false,
      debug: true,
      validated: validationMessages.length === 0,
      status: response.status,
      validationMessages,
      payload,
    };
  }

  return {
    sent: true,
    debug: false,
    status: response.status,
    payload,
  };
}

function sendPhoneBooking(input, options) {
  return sendOfflineEvent({ ...input, eventName: 'phone_booking' }, options);
}

function sendEstimateAccepted(input, options) {
  return sendOfflineEvent({ ...input, eventName: 'estimate_accepted' }, options);
}

function sendJobCompletedRevenue(input, options) {
  return sendOfflineEvent({ ...input, eventName: 'job_completed_revenue' }, options);
}

function getStatus(env = process.env) {
  const measurementIdSet = Boolean(String(env.GA4_MEASUREMENT_ID || '').trim());
  const apiSecretSet = Boolean(String(env.GA4_API_SECRET || '').trim());
  return {
    gateLive: isGa4MeasurementProtocolLive(),
    configured: measurementIdSet && apiSecretSet,
    measurementIdSet,
    apiSecretSet,
    allowedEvents: ALLOWED_EVENTS,
  };
}

module.exports = {
  ALLOWED_EVENTS,
  ALLOWED_CURRENCY,
  EVENT_PARAM_VALIDATORS,
  MP_COLLECT_URL,
  MP_DEBUG_COLLECT_URL,
  hashClientId,
  redactSecret,
  validateEventPayload,
  sendOfflineEvent,
  sendPhoneBooking,
  sendEstimateAccepted,
  sendJobCompletedRevenue,
  getStatus,
};
