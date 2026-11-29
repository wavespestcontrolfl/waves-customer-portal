/**
 * Google Analytics 4 (GA4) Measurement Protocol — Offline Conversion Events
 *
 * Sends server-side offline conversion events (phone_booking, estimate_accepted,
 * job_completed_revenue) to GA4 Measurement Protocol.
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
const ALLOWED_EVENT_SET = new Set(ALLOWED_EVENTS);

const PARAM_KEY_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,39}$/;
const PII_KEY_RE = /(?:^|_)(?:e?mail|phone|mobile|tel|telephone|cell|name|first_name|last_name|full_name|customer_name|address|street|ssn|social_security|dob|birth_date|credit_card|card_number|ip|ip_address)(?:$|_)/i;
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const PHONE_RE = /(?:\+?1[-.\s]?)?(?:\(\d{3}\)|\d{3})[-.\s]?\d{3}[-.\s]?\d{4}\b/;
const SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/;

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

function containsPiiValue(value) {
  if (typeof value !== 'string') return false;
  return EMAIL_RE.test(value) || PHONE_RE.test(value) || SSN_RE.test(value);
}

function validateClientId(clientId) {
  if (typeof clientId !== 'string' || !clientId.trim()) {
    throw new Error('GA4 Measurement Protocol: pseudonymous client_id is required');
  }
  const trimmed = clientId.trim();
  if (trimmed.length > 128) {
    throw new Error('GA4 Measurement Protocol: client_id exceeds 128 characters');
  }
  if (containsPiiValue(trimmed)) {
    throw new Error('GA4 Measurement Protocol: client_id must be pseudonymous (no email, phone, or SSN)');
  }
  return trimmed;
}

function validateValueAndCurrency(merged) {
  if (merged.value !== undefined) {
    if (typeof merged.value !== 'number' || !Number.isFinite(merged.value) || merged.value < 0) {
      throw new Error('GA4 Measurement Protocol: value must be a finite non-negative number');
    }
    if (merged.currency === undefined) {
      merged.currency = ALLOWED_CURRENCY;
    }
  }
  if (merged.currency !== undefined && merged.currency !== ALLOWED_CURRENCY) {
    throw new Error(`GA4 Measurement Protocol: currency must be '${ALLOWED_CURRENCY}'`);
  }
}

function assertCleanParamEntry(key, val) {
  if (!PARAM_KEY_RE.test(key)) {
    throw new Error(`GA4 Measurement Protocol: invalid param key '${key}'`);
  }
  if (PII_KEY_RE.test(key)) {
    throw new Error(`GA4 Measurement Protocol: PII param key '${key}' is not allowed`);
  }
  if (typeof val === 'object') {
    throw new Error(`GA4 Measurement Protocol: param '${key}' must be a primitive value`);
  }
  if (typeof val === 'number' && !Number.isFinite(val)) {
    throw new Error(`GA4 Measurement Protocol: param '${key}' must be a finite number`);
  }
  if (typeof val === 'string' && containsPiiValue(val)) {
    throw new Error(`GA4 Measurement Protocol: PII value detected in param '${key}'`);
  }
}

function validateEventParams(params, value, currency) {
  if (params !== undefined && (typeof params !== 'object' || params === null || Array.isArray(params))) {
    throw new Error('GA4 Measurement Protocol: params must be a plain object');
  }

  const merged = { ...(params || {}) };
  if (value !== undefined) merged.value = value;
  if (currency !== undefined) merged.currency = currency;

  validateValueAndCurrency(merged);

  const clean = {};
  for (const [key, val] of Object.entries(merged)) {
    if (val === undefined || val === null) continue;
    assertCleanParamEntry(key, val);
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
  if (!ALLOWED_EVENT_SET.has(eventName)) {
    throw new Error(
      `GA4 Measurement Protocol: unsupported event '${eventName}' (allowed: ${ALLOWED_EVENTS.join(', ')})`
    );
  }

  const validClientId = validateClientId(clientId);
  const cleanParams = validateEventParams(params, value, currency);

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
    if (typeof timestampMicros !== 'number' || !Number.isInteger(timestampMicros) || timestampMicros <= 0) {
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
    return {
      sent: true,
      debug: true,
      status: response.status,
      validationMessages: Array.isArray(body?.validationMessages) ? body.validationMessages : [],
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
