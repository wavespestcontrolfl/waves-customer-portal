/**
 * Gemini Explicit Context Caching client (generativelanguage.googleapis.com/v1beta/cachedContents).
 *
 * Caches large static context (manuals, protocols, species catalogs) on Gemini
 * so repeated calls reference `cachedContents/{id}` instead of re-sending tokens.
 *
 * Security & contract:
 *  - API key travels ONLY in the `x-goog-api-key` header, never in URLs or logs.
 *  - Below MIN_CACHE_CHARS (~1,024 tokens), returns `null` without calling the API
 *    so callers fall back cleanly to normal uncached calls with zero storage cost.
 *  - Deduplicates concurrent in-flight creations and reuses active caches keyed by
 *    `(cacheKey, model, contentHash)` until fewer than EXPIRY_BUFFER_MS remain.
 *  - Fail-open on errors: logs a sanitized warning and returns `null` so callers
 *    degrade to uncached generation rather than failing the request.
 */

const crypto = require('crypto');
const logger = require('../logger');

const GEMINI_CACHED_CONTENTS_API = 'https://generativelanguage.googleapis.com/v1beta/cachedContents';
const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const MIN_CACHE_CHARS = 4096;
const EXPIRY_BUFFER_MS = 5 * 60 * 1000;
const MIN_TTL_SECONDS = 60;
const DEFAULT_TTL_SECONDS = 3600;
const DEFAULT_TIMEOUT_MS = 30 * 1000;
const MAX_LOCAL_CACHE_ENTRIES = 256;

const SAFE_MODEL_RE = /^[A-Za-z0-9._-]+$/;
const SAFE_CACHE_NAME_RE = /^cachedContents\/[A-Za-z0-9._-]+$/;

// registryKey -> { name, expiresAtMs, cacheKey, model, contentHash }
const activeCaches = new Map();
// registryKey -> Promise<string | null>
const inFlight = new Map();

function resolveApiKey(apiKey) {
  return String(apiKey || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim();
}

function sanitizeErrorMessage(message, key) {
  let out = String(message || 'unknown_error');
  if (key) out = out.split(key).join('[REDACTED]');
  return out.replace(/([?&]key=)[^&\s]+/gi, '$1[REDACTED]');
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

function normalizeSystemInstruction(systemInstruction) {
  if (!systemInstruction) return null;
  if (typeof systemInstruction === 'string') return { parts: [{ text: systemInstruction }] };
  if (typeof systemInstruction === 'object' && Array.isArray(systemInstruction.parts)) return systemInstruction;
  return null;
}

function normalizeContents(contents) {
  if (!contents) return null;
  if (typeof contents === 'string') return [{ role: 'user', parts: [{ text: contents }] }];
  if (Array.isArray(contents) && contents.length > 0) return contents;
  return null;
}

function partsCharCount(parts) {
  if (!Array.isArray(parts)) return 0;
  let total = 0;
  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    if (typeof part.text === 'string') total += part.text.length;
    const inlineData = part.inlineData || part.inline_data;
    if (inlineData && typeof inlineData.data === 'string') total += inlineData.data.length;
  }
  return total;
}

function payloadCharCount(systemInstruction, contents) {
  let total = 0;
  if (systemInstruction) total += partsCharCount(systemInstruction.parts);
  if (Array.isArray(contents)) {
    for (const item of contents) total += partsCharCount(item?.parts);
  }
  return total;
}

function computeContentHash(model, systemInstruction, contents) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ model, systemInstruction, contents }))
    .digest('hex');
}

function fingerprintKey(key) {
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
}

function refreshBufferForTtl(ttlSeconds) {
  return Math.min(EXPIRY_BUFFER_MS, Math.floor((ttlSeconds * 1000) / 2));
}

function pruneLocalCaches(now) {
  for (const [k, entry] of activeCaches.entries()) {
    if (entry.expiresAtMs - now <= entry.refreshBufferMs) activeCaches.delete(k);
  }
  while (activeCaches.size >= MAX_LOCAL_CACHE_ENTRIES) {
    const oldestKey = activeCaches.keys().next().value;
    if (!oldestKey) break;
    activeCaches.delete(oldestKey);
  }
}

function normalizeTtlSeconds(ttlSeconds) {
  if (ttlSeconds === undefined || ttlSeconds === null) return DEFAULT_TTL_SECONDS;
  const n = Math.floor(Number(ttlSeconds));
  if (!Number.isFinite(n) || n < MIN_TTL_SECONDS) return null;
  return n;
}

function buildCreateBody({ cleanModel, cacheKey, ttlSeconds, normalizedSystem, normalizedContents }) {
  const body = {
    model: `models/${cleanModel}`,
    ttl: `${ttlSeconds}s`,
  };
  if (cacheKey) body.displayName = String(cacheKey).slice(0, 128);
  if (normalizedSystem) body.systemInstruction = normalizedSystem;
  if (normalizedContents) body.contents = normalizedContents;
  return body;
}

async function createRemoteCache({ key, body, ttlSeconds, timeoutMs, signal }) {
  const resp = await fetch(GEMINI_CACHED_CONTENTS_API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify(body),
    ...abortAfter(timeoutMs, signal),
  });
  if (!resp.ok) {
    logger.warn(`[gemini-cache] create failed with HTTP ${resp.status}`);
    return null;
  }
  const data = (await resp.json()) || {};
  const name = typeof data.name === 'string' ? data.name.trim() : '';
  if (!SAFE_CACHE_NAME_RE.test(name)) {
    logger.warn('[gemini-cache] create returned invalid cache resource name');
    return null;
  }
  const parsedExpiry = data.expireTime ? Date.parse(data.expireTime) : NaN;
  const expiresAtMs = Number.isFinite(parsedExpiry) ? parsedExpiry : Date.now() + ttlSeconds * 1000;
  return { name, expiresAtMs };
}

/**
 * Get an active Gemini cachedContent resource name or create one if needed.
 * Returns `cachedContents/{id}` or `null` when skipped (below threshold) or unavailable.
 */
async function getOrCreateCachedContent({
  cacheKey,
  model,
  systemInstruction,
  contents,
  ttlSeconds = DEFAULT_TTL_SECONDS,
  apiKey,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal,
} = {}) {
  const cleanModel = normalizeModelId(model);
  if (!cleanModel) return null;

  const normalizedSystem = normalizeSystemInstruction(systemInstruction);
  const normalizedContents = normalizeContents(contents);
  if (!normalizedSystem && !normalizedContents) return null;

  if (payloadCharCount(normalizedSystem, normalizedContents) < MIN_CACHE_CHARS) {
    return null;
  }

  const key = resolveApiKey(apiKey);
  if (!key) return null;

  const ttl = normalizeTtlSeconds(ttlSeconds);
  if (ttl === null) return null;

  const normalizedCacheKey = String(cacheKey || 'default');
  const contentHash = computeContentHash(cleanModel, normalizedSystem, normalizedContents);
  const keyHash = fingerprintKey(key);
  const registryKey = `${keyHash}::${normalizedCacheKey}::${cleanModel}::${ttl}::${contentHash}`;
  const refreshBufferMs = refreshBufferForTtl(ttl);

  const now = Date.now();
  const cached = activeCaches.get(registryKey);
  if (cached && cached.expiresAtMs - now > Math.min(cached.refreshBufferMs, refreshBufferMs)) {
    return cached.name;
  }

  if (inFlight.has(registryKey)) {
    return inFlight.get(registryKey);
  }

  const body = buildCreateBody({
    cleanModel,
    cacheKey: normalizedCacheKey,
    ttlSeconds: ttl,
    normalizedSystem,
    normalizedContents,
  });

  const promise = (async () => {
    try {
      const created = await createRemoteCache({ key, body, ttlSeconds: ttl, timeoutMs, signal });
      if (!created) return null;
      pruneLocalCaches(Date.now());
      activeCaches.set(registryKey, {
        name: created.name,
        expiresAtMs: created.expiresAtMs,
        refreshBufferMs,
        keyHash,
        cacheKey: normalizedCacheKey,
        model: cleanModel,
        contentHash,
      });
      return created.name;
    } catch (err) {
      logger.warn(`[gemini-cache] getOrCreateCachedContent failed: ${sanitizeErrorMessage(err?.message, key)}`);
      return null;
    } finally {
      inFlight.delete(registryKey);
    }
  })();

  inFlight.set(registryKey, promise);
  return promise;
}

/**
 * Delete a Gemini cachedContent resource and remove it from the local registry.
 */
async function deleteCachedContent(name, { apiKey, timeoutMs = DEFAULT_TIMEOUT_MS, signal } = {}) {
  const cleanName = String(name || '').trim();
  if (!SAFE_CACHE_NAME_RE.test(cleanName)) return { ok: false, reason: 'invalid_cache_name' };

  const key = resolveApiKey(apiKey);
  if (!key) return { ok: false, reason: 'no_key' };

  const keyHash = fingerprintKey(key);
  const url = `${GEMINI_API_BASE}/${cleanName}`;
  try {
    const resp = await fetch(url, {
      method: 'DELETE',
      headers: { 'x-goog-api-key': key },
      ...abortAfter(timeoutMs, signal),
    });
    if (resp.ok || resp.status === 404) {
      for (const [k, entry] of activeCaches.entries()) {
        if (entry.name === cleanName && entry.keyHash === keyHash) activeCaches.delete(k);
      }
    }
    if (!resp.ok) {
      logger.warn(`[gemini-cache] delete failed with HTTP ${resp.status}`);
      return { ok: false, reason: `gemini_${resp.status}`, status: resp.status };
    }
    return { ok: true, name: cleanName, deleted: true };
  } catch (err) {
    logger.warn(`[gemini-cache] deleteCachedContent failed: ${sanitizeErrorMessage(err?.message, key)}`);
    return { ok: false, reason: 'error' };
  }
}

/**
 * Clear local in-memory cache registry and in-flight map (for teardown/tests).
 */
function clearLocalCacheRegistry() {
  activeCaches.clear();
  inFlight.clear();
}

module.exports = {
  getOrCreateCachedContent,
  deleteCachedContent,
  clearLocalCacheRegistry,
  GEMINI_CACHED_CONTENTS_API,
  MIN_CACHE_CHARS,
  EXPIRY_BUFFER_MS,
  MIN_TTL_SECONDS,
  DEFAULT_TTL_SECONDS,
};
