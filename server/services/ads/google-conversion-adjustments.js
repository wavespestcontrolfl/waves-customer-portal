/**
 * Google Ads Offline Conversion Adjustments wrapper
 * (ConversionAdjustmentUploadService.uploadConversionAdjustments).
 *
 * Supports:
 * - RETRACTION: when a booked job cancels or refunds, retract the previously
 *   uploaded offline conversion so Google Ads Smart Bidding stops optimizing
 *   toward phantom revenue.
 * - RESTATEMENT: when a one-time job upgrades to a recurring WaveGuard plan,
 *   restate the conversion value upward to reflect recurring LTV.
 *
 * Safety:
 * - Live uploads are guarded behind GATE_GOOGLE_ADS_CONVERSION_ADJUSTMENTS
 *   (dark by default, read at call time via isGoogleAdsConversionAdjustmentsLive()).
 * - When the gate is off (or dryRun=true), returns the exact adjustment payload
 *   without loading or calling the Google Ads SDK.
 */

const logger = require('../logger');
const featureGates = require('../../config/feature-gates');
const { hasCredentials, errorText } = require('./google-ads-config');

const ADJUSTMENT_TYPES = Object.freeze({
  RETRACTION: 'RETRACTION',
  RESTATEMENT: 'RESTATEMENT',
});

const DEFAULT_CURRENCY = 'USD';
const MAX_ADJUSTMENTS_PER_REQUEST = 2000;
const GOOGLE_ADS_DATETIME_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/;
const EXPLICIT_OFFSET_ISO_RE = /(Z|[+-]\d{2}:\d{2})$/i;

function isConfigured() {
  return hasCredentials() && Boolean(
    cleanNumericId(process.env.GOOGLE_ADS_DATA_MANAGER_CUSTOMER_ID || process.env.GOOGLE_ADS_CUSTOMER_ID)
  );
}

function validationError(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

function isLive() {
  return Boolean(
    featureGates.isGoogleAdsConversionAdjustmentsLive
      && featureGates.isGoogleAdsConversionAdjustmentsLive()
  );
}

function cleanNumericId(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const actionMatch = raw.match(/conversionActions\/(\d+)/i);
  if (actionMatch) return actionMatch[1];
  return raw.replace(/[^\d]/g, '');
}

function extractCustomerIdFromAction(conversionAction) {
  const match = String(conversionAction || '').trim().match(/^customers\/(\d+)\/conversionActions\/\d+$/);
  return match ? match[1] : '';
}

function resolveCustomerId(explicitCustomerId, fallbackAction = null, injectedCustomer = null) {
  return cleanNumericId(
    explicitCustomerId
      || process.env.GOOGLE_ADS_DATA_MANAGER_CUSTOMER_ID
      || process.env.GOOGLE_ADS_CUSTOMER_ID
      || extractCustomerIdFromAction(fallbackAction)
      || injectedCustomer?.credentials?.customer_id
  );
}

function resolveLoginCustomerId() {
  return cleanNumericId(
    process.env.GOOGLE_ADS_DATA_MANAGER_LOGIN_CUSTOMER_ID
      || process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID
  );
}

function resolveConversionAction(conversionAction, conversionActionId, customerId) {
  const raw = String(conversionAction || '').trim();
  if (/^customers\/\d+\/conversionActions\/\d+$/.test(raw)) return raw;

  const actionId = cleanNumericId(
    conversionActionId
      || raw
      || process.env.GOOGLE_ADS_DM_COMPLETED_JOB_CONVERSION_ACTION_ID
      || process.env.GOOGLE_ADS_DATA_MANAGER_COMPLETED_JOB_CONVERSION_ACTION_ID
      || process.env.GOOGLE_ADS_CONVERSION_ACTION_ID
  );
  if (!actionId) {
    throw validationError('conversionAction or conversionActionId is required');
  }
  if (!customerId) {
    throw validationError('GOOGLE_ADS_CUSTOMER_ID (or customerId) is required to build conversion_action');
  }
  return `customers/${customerId}/conversionActions/${actionId}`;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

/**
 * Format a Date or offset-bearing ISO timestamp into Google Ads' required format:
 * "yyyy-mm-dd hh:mm:ss+|-hh:mm".
 *
 * Offset-free strings (e.g. "2026-11-28T15:30:00") are rejected so Eastern-time
 * strings are never silently parsed as UTC on Railway.
 */
function formatGoogleAdsDateTime(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (GOOGLE_ADS_DATETIME_RE.test(trimmed)) return trimmed;
    if (!EXPLICIT_OFFSET_ISO_RE.test(trimmed)) {
      throw validationError(`Timestamp "${value}" must include an explicit timezone offset (e.g. Z or -05:00)`);
    }
  }
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw validationError(`Invalid date/time value: "${value}"`);
  }
  return [
    `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`,
    `${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}:${pad2(date.getUTCSeconds())}+00:00`,
  ].join(' ');
}

function buildIdentifierFields(input) {
  const orderId = input?.orderId != null ? String(input.orderId).trim() : '';
  if (orderId) {
    // Google Ads rejects a ConversionAdjustment carrying BOTH order_id and
    // gclid_date_time_pair. Prefer order_id (matches data-manager transactionId).
    return { order_id: orderId };
  }

  const gclid = input?.gclid != null ? String(input.gclid).trim() : '';
  const conversionDateTime = input?.conversionDateTime;
  if (gclid && conversionDateTime) {
    return {
      gclid_date_time_pair: {
        gclid,
        conversion_date_time: formatGoogleAdsDateTime(conversionDateTime),
      },
    };
  }

  throw validationError('Each conversion adjustment requires orderId or both gclid and conversionDateTime');
}

function parseDecimalAmount(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN;
  if (typeof raw === 'string' && /^\d+(?:\.\d+)?$/.test(raw.trim())) {
    const n = Number(raw.trim());
    return Number.isFinite(n) ? n : NaN;
  }
  return NaN;
}

function buildRestatementValue(adjustmentType, input) {
  if (adjustmentType === ADJUSTMENT_TYPES.RETRACTION) {
    if (input?.adjustedValue != null) {
      throw validationError('RETRACTION adjustments must not include adjustedValue');
    }
    return null;
  }

  const numericValue = parseDecimalAmount(input?.adjustedValue);
  const rounded = Math.round(numericValue * 100) / 100;
  if (!Number.isFinite(rounded) || rounded <= 0) {
    throw validationError('RESTATEMENT adjustments require a positive decimal adjustedValue (>= 0.01)');
  }
  const currencyCode = String(input?.currencyCode || DEFAULT_CURRENCY).trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currencyCode)) {
    throw validationError(`Invalid currencyCode "${currencyCode}"`);
  }
  return {
    adjusted_value: rounded,
    currency_code: currencyCode,
  };
}

/**
 * Build and validate a single Google Ads ConversionAdjustment payload object.
 */
function buildConversionAdjustment(input, { customerId } = {}) {
  const adjustmentType = String(input?.adjustmentType || '').trim().toUpperCase();
  if (!ADJUSTMENT_TYPES[adjustmentType]) {
    throw validationError(`Unsupported adjustmentType "${input?.adjustmentType}". Use RETRACTION or RESTATEMENT.`);
  }

  const cid = resolveCustomerId(customerId || input?.customerId);
  const conversionAction = resolveConversionAction(input?.conversionAction, input?.conversionActionId, cid);
  if (adjustmentType === ADJUSTMENT_TYPES.RESTATEMENT && !input?.adjustmentDateTime) {
    throw validationError('RESTATEMENT adjustments require an explicit adjustmentDateTime so retries cannot overwrite newer values');
  }
  const adjustmentDateTime = formatGoogleAdsDateTime(input?.adjustmentDateTime || new Date());
  const identifierFields = buildIdentifierFields(input);
  const restatementValue = buildRestatementValue(adjustmentType, input);

  const adjustment = {
    conversion_action: conversionAction,
    adjustment_type: adjustmentType,
    adjustment_date_time: adjustmentDateTime,
    ...identifierFields,
  };
  if (restatementValue) {
    adjustment.restatement_value = restatementValue;
  }
  return adjustment;
}

function getCustomerHandle(injectedCustomer, targetCustomerId) {
  if (injectedCustomer) return injectedCustomer;
  const defaultCid = cleanNumericId(process.env.GOOGLE_ADS_CUSTOMER_ID);
  const dmLoginId = cleanNumericId(process.env.GOOGLE_ADS_DATA_MANAGER_LOGIN_CUSTOMER_ID);
  const defaultLoginId = cleanNumericId(process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID);

  // Reuse google-ads.js singleton when targeting the same account + login ID;
  // otherwise build a dedicated Customer handle targeting the Data Manager account.
  if (targetCustomerId === defaultCid && (!dmLoginId || dmLoginId === defaultLoginId)) {
    const googleAds = require('./google-ads');
    return googleAds.getCustomer();
  }
  if (!hasCredentials() || !targetCustomerId) return null;
  const { GoogleAdsApi } = require('google-ads-api');
  const client = new GoogleAdsApi({
    client_id: process.env.GOOGLE_ADS_CLIENT_ID,
    client_secret: process.env.GOOGLE_ADS_CLIENT_SECRET,
    developer_token: process.env.GOOGLE_ADS_DEVELOPER_TOKEN,
  });
  const opts = {
    customer_id: targetCustomerId,
    refresh_token: process.env.GOOGLE_ADS_REFRESH_TOKEN,
  };
  const loginCustomerId = resolveLoginCustomerId();
  if (loginCustomerId) opts.login_customer_id = loginCustomerId;
  return client.Customer(opts);
}

function isAppliedResultRow(row) {
  if (!row || typeof row !== 'object') return false;
  // An SDK-decoded empty result row carries default adjustment_type='UNSPECIFIED';
  // require a populated conversion identifier or conversion_action.
  return Boolean(
    row.order_id
      || row.gclid_date_time_pair?.gclid
      || row.conversion_action
  );
}

function decodePartialDetailErrors(detail) {
  if (Array.isArray(detail?.errors)) return detail.errors;
  const rawBytes = detail?.value;
  if (!rawBytes || !(Buffer.isBuffer(rawBytes) || rawBytes instanceof Uint8Array)) return [];
  try {
    const { errors: googleAdsErrors } = require('google-ads-api');
    const decoded = googleAdsErrors?.GoogleAdsFailure?.decode(rawBytes);
    return Array.isArray(decoded?.errors) ? decoded.errors : [];
  } catch {
    return [];
  }
}

function countFailedIndexesFromPartialError(partialFailureError, total) {
  if (!partialFailureError) return 0;
  const errors = Array.isArray(partialFailureError.errors)
    ? partialFailureError.errors
    : (Array.isArray(partialFailureError.details)
      ? partialFailureError.details.flatMap(decodePartialDetailErrors)
      : []);
  const failedIndexes = new Set();
  for (const err of errors) {
    const elements = err?.location?.field_path_elements || err?.location?.fieldPathElements || [];
    for (const el of elements) {
      if ((el?.field_name === 'conversion_adjustments' || el?.fieldName === 'conversion_adjustments') && el?.index != null) {
        failedIndexes.add(Number(el.index));
      }
    }
  }
  return failedIndexes.size > 0 ? Math.min(failedIndexes.size, total) : total;
}

function validateAdjustmentBatch(adjustments) {
  if (!Array.isArray(adjustments) || adjustments.length === 0) {
    throw validationError('adjustments must be a non-empty array');
  }
  if (adjustments.length > MAX_ADJUSTMENTS_PER_REQUEST) {
    throw validationError(`At most ${MAX_ADJUSTMENTS_PER_REQUEST} adjustments are allowed per request`);
  }
}

function resolveBatchCustomerId(adjustments, options) {
  const explicitIds = new Set();
  const topCid = cleanNumericId(options.customerId);
  if (topCid) explicitIds.add(topCid);
  for (const item of adjustments) {
    const itemCid = cleanNumericId(item?.customerId);
    if (itemCid) explicitIds.add(itemCid);
    const actionCid = extractCustomerIdFromAction(item?.conversionAction);
    if (actionCid) explicitIds.add(actionCid);
  }
  if (explicitIds.size > 1) {
    throw validationError(`Conflicting customer IDs in batch: ${[...explicitIds].join(', ')}`);
  }
  if (explicitIds.size === 1) return [...explicitIds][0];
  return resolveCustomerId(null, null, options.customer);
}

function buildUploadRequestPayload(adjustments, options) {
  const cid = resolveBatchCustomerId(adjustments, options);
  const builtAdjustments = adjustments.map((item) => buildConversionAdjustment(item, { customerId: cid }));
  return {
    customer_id: cid,
    conversion_adjustments: builtAdjustments,
    partial_failure: options.partialFailure !== undefined ? Boolean(options.partialFailure) : true,
    validate_only: Boolean(options.validateOnly),
  };
}

function notConfiguredResult(requestPayload) {
  return {
    uploaded: false,
    validated: false,
    dryRun: false,
    reason: 'not_configured',
    gateLive: true,
    configured: false,
    count: requestPayload.conversion_adjustments.length,
    appliedCount: 0,
    failedCount: 0,
    payload: requestPayload,
  };
}

async function sendAdjustmentRequest(customer, requestPayload) {
  try {
    const total = requestPayload.conversion_adjustments.length;
    logger.info(`[google-conversion-adjustments] Uploading ${total} conversion adjustment(s) (validateOnly=${requestPayload.validate_only})`);
    const response = await customer.conversionAdjustmentUploads.uploadConversionAdjustments(requestPayload);
    const partialFailureError = response?.partial_failure_error || response?.partialFailureError || null;
    if (partialFailureError) {
      logger.warn(`[google-conversion-adjustments] Partial failure reported: ${partialFailureError.message || JSON.stringify(partialFailureError)}`);
    }
    const results = Array.isArray(response?.results) ? response.results : [];
    const isValidateOnly = Boolean(requestPayload.validate_only);
    const appliedCount = isValidateOnly ? 0 : results.filter(isAppliedResultRow).length;
    const failedCount = isValidateOnly
      ? countFailedIndexesFromPartialError(partialFailureError, total)
      : Math.max(total - appliedCount, 0);
    const validated = isValidateOnly && !partialFailureError;

    return {
      uploaded: !isValidateOnly && appliedCount > 0,
      validated,
      dryRun: false,
      gateLive: true,
      configured: true,
      count: total,
      appliedCount,
      failedCount,
      results,
      partialFailureError,
      payload: requestPayload,
    };
  } catch (err) {
    const reason = errorText(err);
    logger.error(`[google-conversion-adjustments] uploadConversionAdjustments failed: ${reason}`);
    const wrapped = new Error(`Google Ads conversion adjustment upload failed: ${reason}`);
    wrapped.statusCode = 502;
    wrapped.cause = err;
    throw wrapped;
  }
}

/**
 * Upload one or more offline conversion adjustments to Google Ads.
 *
 * When GATE_GOOGLE_ADS_CONVERSION_ADJUSTMENTS is off (or dryRun=true),
 * returns the exact UploadConversionAdjustmentsRequest payload without calling
 * Google Ads.
 */
async function uploadConversionAdjustments(adjustments, options = {}) {
  validateAdjustmentBatch(adjustments);
  const requestPayload = buildUploadRequestPayload(adjustments, options);
  const gateLive = isLive();
  const configured = Boolean(options.customer) || (hasCredentials() && Boolean(requestPayload.customer_id));

  if (!gateLive || options.dryRun) {
    const reason = !gateLive ? 'gate_off' : 'dry_run_requested';
    logger.info(`[google-conversion-adjustments] Dry-run (${reason}): prepared ${requestPayload.conversion_adjustments.length} adjustment(s)`);
    return {
      uploaded: false,
      validated: false,
      dryRun: true,
      reason,
      gateLive,
      configured,
      count: requestPayload.conversion_adjustments.length,
      appliedCount: 0,
      failedCount: 0,
      payload: requestPayload,
    };
  }

  if (!configured) {
    logger.warn('[google-conversion-adjustments] Gate is live but Google Ads is not configured');
    return notConfiguredResult(requestPayload);
  }

  const customer = getCustomerHandle(options.customer, requestPayload.customer_id);
  if (!customer) return notConfiguredResult(requestPayload);
  return sendAdjustmentRequest(customer, requestPayload);
}

/**
 * Convenience helper: retract a previously uploaded offline conversion when a
 * booked job is cancelled or refunded.
 */
async function retractConversion({
  orderId,
  gclid,
  conversionDateTime,
  conversionAction,
  conversionActionId,
  adjustmentDateTime,
  customerId,
  dryRun = false,
  validateOnly = false,
  customer = null,
} = {}) {
  return uploadConversionAdjustments(
    [{
      adjustmentType: ADJUSTMENT_TYPES.RETRACTION,
      orderId,
      gclid,
      conversionDateTime,
      conversionAction,
      conversionActionId,
      adjustmentDateTime,
      customerId,
    }],
    { dryRun, validateOnly, customerId, customer },
  );
}

/**
 * Convenience helper: restate a previously uploaded offline conversion value
 * when a one-time job upgrades to a recurring WaveGuard plan (higher LTV).
 */
async function restateConversion({
  orderId,
  gclid,
  conversionDateTime,
  conversionAction,
  conversionActionId,
  adjustedValue,
  currencyCode = DEFAULT_CURRENCY,
  adjustmentDateTime,
  customerId,
  dryRun = false,
  validateOnly = false,
  customer = null,
} = {}) {
  return uploadConversionAdjustments(
    [{
      adjustmentType: ADJUSTMENT_TYPES.RESTATEMENT,
      orderId,
      gclid,
      conversionDateTime,
      conversionAction,
      conversionActionId,
      adjustedValue,
      currencyCode,
      adjustmentDateTime,
      customerId,
    }],
    { dryRun, validateOnly, customerId, customer },
  );
}

module.exports = {
  isConfigured,
  isLive,
  ADJUSTMENT_TYPES,
  buildConversionAdjustment,
  uploadConversionAdjustments,
  retractConversion,
  restateConversion,
  _private: {
    cleanNumericId,
    resolveCustomerId,
    resolveConversionAction,
    formatGoogleAdsDateTime,
  },
};
