/**
 * Gemini Batch API client (generativelanguage.googleapis.com/v1beta).
 *
 * Submits, polls, and cancels inline Gemini batch jobs at the Batch API's
 * flat 50% token discount for latency-tolerant async workloads.
 *
 * Security & contract:
 *  - API key travels ONLY in the `x-goog-api-key` header, never in URLs or logs.
 *  - Fail-closed, never throws: returns `{ ok: true, ... }` or `{ ok: false, reason }`.
 */

const logger = require('../logger');
const { geminiText, geminiEnvelopeError } = require('./call');

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const DEFAULT_TIMEOUT_MS = 60 * 1000;

const SAFE_MODEL_RE = /^[A-Za-z0-9._-]+$/;
const SAFE_BATCH_NAME_RE = /^(?:models\/[A-Za-z0-9._-]+\/)?batches\/[A-Za-z0-9._-]+$/;
const SAFE_CACHE_NAME_RE = /^cachedContents\/[A-Za-z0-9._-]+$/;

const SUCCEEDED_STATES = new Set(['JOB_STATE_SUCCEEDED', 'BATCH_STATE_SUCCEEDED']);
const FAILED_STATES = new Set([
  'JOB_STATE_FAILED',
  'JOB_STATE_CANCELLED',
  'JOB_STATE_EXPIRED',
  'BATCH_STATE_FAILED',
  'BATCH_STATE_CANCELLED',
  'BATCH_STATE_EXPIRED',
]);
const TERMINAL_STATES = new Set([...SUCCEEDED_STATES, ...FAILED_STATES]);

function resolveApiKey(apiKey) {
  return String(apiKey || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim();
}

function sanitizeErrorMessage(message, key) {
  let out = String(message || 'unknown_error');
  if (key) out = out.split(key).join('[REDACTED]');
  return out.replace(/([?&]key=)[^&\s]+/gi, '$1[REDACTED]');
}

function isTimeoutError(err) {
  const name = String(err?.name || '');
  if (name === 'TimeoutError') return true;
  return /TIMEOUT|ETIMEDOUT/.test(String(err?.code || err?.cause?.code || ''));
}

function abortAfter(timeoutMs, externalSignal) {
  const timeoutSignal = timeoutMs && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(timeoutMs)
    : null;
  const signals = [externalSignal, timeoutSignal].filter(Boolean);
  if (!signals.length) return {};
  if (signals.length === 1) return { signal: signals[0] };
  return typeof AbortSignal.any === 'function'
    ? { signal: AbortSignal.any(signals) }
    : { signal: externalSignal || timeoutSignal };
}

function normalizeModelId(model) {
  const cleaned = String(model || '').trim().replace(/^models\//, '');
  return SAFE_MODEL_RE.test(cleaned) ? cleaned : null;
}

function normalizeBatchName(batchName) {
  const cleaned = String(batchName || '').trim().replace(/^\/+/, '');
  return SAFE_BATCH_NAME_RE.test(cleaned) ? cleaned : null;
}

function normalizeSystemInstruction(systemInstruction) {
  if (!systemInstruction) return null;
  if (typeof systemInstruction === 'string') return { parts: [{ text: systemInstruction }] };
  if (typeof systemInstruction === 'object' && Array.isArray(systemInstruction.parts)) return systemInstruction;
  return null;
}

function normalizeContents(contents) {
  if (typeof contents === 'string' && contents.length > 0) {
    return [{ role: 'user', parts: [{ text: contents }] }];
  }
  if (Array.isArray(contents) && contents.length > 0) return contents;
  return null;
}

function mapBatchRequestItem(item, index) {
  if (!item || typeof item !== 'object') return null;
  const contents = normalizeContents(item.contents);
  if (!contents) return null;

  const request = { contents };
  const hasValidCache = typeof item.cachedContent === 'string' && SAFE_CACHE_NAME_RE.test(item.cachedContent);
  if (hasValidCache) {
    request.cachedContent = item.cachedContent;
  } else {
    const sys = normalizeSystemInstruction(item.systemInstruction);
    if (sys) request.systemInstruction = sys;
  }
  if (item.generationConfig && typeof item.generationConfig === 'object') {
    request.generationConfig = item.generationConfig;
  }

  const key = item.key != null && String(item.key).trim() ? String(item.key) : `req-${index}`;
  return { request, metadata: { key } };
}

function extractBatchState(data) {
  const rawState = data?.metadata?.state || data?.state;
  if (typeof rawState === 'string' && rawState.trim()) return rawState.trim();
  if (data?.done) return data.error ? 'JOB_STATE_FAILED' : 'JOB_STATE_SUCCEEDED';
  return 'JOB_STATE_PENDING';
}

function normalizeInlineEntry(entry, idx, key) {
  const itemKey = entry?.metadata?.key != null ? String(entry.metadata.key) : `req-${idx}`;
  if (entry?.error) {
    return {
      key: itemKey,
      response: entry.response || null,
      text: '',
      error: { code: entry.error.code ?? null, message: sanitizeErrorMessage(entry.error.message, key) },
    };
  }
  const response = entry?.response || null;
  if (!response) {
    return { key: itemKey, response: null, text: '', error: { code: 'invalid_response', message: 'invalid_response' } };
  }
  const envelopeErr = geminiEnvelopeError(response);
  if (envelopeErr) {
    return {
      key: itemKey,
      response,
      text: '',
      error: { code: envelopeErr, message: envelopeErr },
    };
  }
  return { key: itemKey, response, text: geminiText(response), error: null };
}

function extractInlineResponses(data, key) {
  const list = data?.response?.inlinedResponses?.inlinedResponses
    || data?.response?.inlined_responses?.inlined_responses
    || data?.dest?.inlinedResponses
    || [];
  if (!Array.isArray(list)) return [];
  return list.map((entry, idx) => normalizeInlineEntry(entry, idx, key));
}

/**
 * Submit an inline batch job to Gemini's batchGenerateContent endpoint.
 */
async function submitGeminiBatch({
  model,
  displayName,
  requests,
  apiKey,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal,
} = {}) {
  const cleanModel = normalizeModelId(model);
  if (!cleanModel) return { ok: false, reason: 'invalid_model' };
  if (!Array.isArray(requests) || requests.length === 0) return { ok: false, reason: 'empty_requests' };

  const mapped = [];
  for (let i = 0; i < requests.length; i += 1) {
    const entry = mapBatchRequestItem(requests[i], i);
    if (!entry) return { ok: false, reason: 'invalid_requests' };
    mapped.push(entry);
  }

  const key = resolveApiKey(apiKey);
  if (!key) return { ok: false, reason: 'no_key' };

  const url = `${GEMINI_API_BASE}/models/${cleanModel}:batchGenerateContent`;
  const resolvedDisplayName = String(displayName || '').trim() || `waves-batch-${cleanModel}-${Date.now()}`;
  const body = {
    batch: {
      displayName: resolvedDisplayName,
      inputConfig: { requests: { requests: mapped } },
    },
  };

  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify(body),
      ...abortAfter(timeoutMs, signal),
    });
    if (!resp.ok) {
      logger.warn(`[gemini-batch] submit failed with HTTP ${resp.status}`);
      return { ok: false, reason: `gemini_${resp.status}`, status: resp.status };
    }
    const data = (await resp.json()) || {};
    const state = extractBatchState(data);
    return {
      ok: true,
      name: data.name || null,
      state,
      done: Boolean(data.done) || TERMINAL_STATES.has(state),
      raw: data,
    };
  } catch (err) {
    const reason = isTimeoutError(err) ? 'gemini_timeout' : 'error';
    logger.error(`[gemini-batch] submitGeminiBatch failed (${reason}): ${sanitizeErrorMessage(err?.message, key)}`);
    return { ok: false, reason };
  }
}

/**
 * Fetch and normalize status + inline responses for a Gemini batch job.
 */
async function getGeminiBatchStatus(batchName, { apiKey, timeoutMs = DEFAULT_TIMEOUT_MS, signal } = {}) {
  const cleanName = normalizeBatchName(batchName);
  if (!cleanName) return { ok: false, reason: 'invalid_batch_name' };

  const key = resolveApiKey(apiKey);
  if (!key) return { ok: false, reason: 'no_key' };

  const url = `${GEMINI_API_BASE}/${cleanName}`;
  try {
    const resp = await fetch(url, {
      method: 'GET',
      headers: { 'x-goog-api-key': key },
      ...abortAfter(timeoutMs, signal),
    });
    if (!resp.ok) {
      logger.warn(`[gemini-batch] status check failed with HTTP ${resp.status}`);
      return { ok: false, reason: `gemini_${resp.status}`, status: resp.status };
    }
    const data = (await resp.json()) || {};
    const state = extractBatchState(data);
    const failed = FAILED_STATES.has(state) || Boolean(data.error);
    const done = Boolean(data.done) || TERMINAL_STATES.has(state);
    const succeeded = !failed && (SUCCEEDED_STATES.has(state) || Boolean(data.done));
    const error = data.error
      ? { code: data.error.code ?? null, message: sanitizeErrorMessage(data.error.message, key) }
      : null;

    return {
      ok: true,
      name: data.name || cleanName,
      state,
      done,
      succeeded,
      failed,
      responses: extractInlineResponses(data, key),
      error,
    };
  } catch (err) {
    const reason = isTimeoutError(err) ? 'gemini_timeout' : 'error';
    logger.error(`[gemini-batch] getGeminiBatchStatus failed (${reason}): ${sanitizeErrorMessage(err?.message, key)}`);
    return { ok: false, reason };
  }
}

/**
 * Cancel an in-progress Gemini batch job.
 */
async function cancelGeminiBatch(batchName, { apiKey, timeoutMs = DEFAULT_TIMEOUT_MS, signal } = {}) {
  const cleanName = normalizeBatchName(batchName);
  if (!cleanName) return { ok: false, reason: 'invalid_batch_name' };

  const key = resolveApiKey(apiKey);
  if (!key) return { ok: false, reason: 'no_key' };

  const url = `${GEMINI_API_BASE}/${cleanName}:cancel`;
  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      ...abortAfter(timeoutMs, signal),
    });
    if (!resp.ok) {
      logger.warn(`[gemini-batch] cancel failed with HTTP ${resp.status}`);
      return { ok: false, reason: `gemini_${resp.status}`, status: resp.status };
    }
    return { ok: true, name: cleanName, cancellationRequested: true };
  } catch (err) {
    const reason = isTimeoutError(err) ? 'gemini_timeout' : 'error';
    logger.error(`[gemini-batch] cancelGeminiBatch failed (${reason}): ${sanitizeErrorMessage(err?.message, key)}`);
    return { ok: false, reason };
  }
}

module.exports = {
  submitGeminiBatch,
  getGeminiBatchStatus,
  cancelGeminiBatch,
  GEMINI_API_BASE,
};
