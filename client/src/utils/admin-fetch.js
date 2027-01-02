// Admin-side fetch helper with structured 401 / 429 handling.
//
// Each admin page used to inline its own `adminFetch`. Two failure modes
// were getting misreported: a 429 from the global rate limiter rendered as
// "Failed to load dashboard. Try logging in again" (which sent operators
// in circles re-authenticating) or as a raw "HTTP 429" with no recovery
// path. This helper:
//
//   1. Redirects to /admin/login on 401 (the only auth-failure case).
//   2. On 429, honours the Retry-After header and auto-retries once with
//      a small jitter, so a transient burst recovers without UI churn.
//      A write is resent only under the sign-in that first sent it.
//   3. After the retry budget is spent, throws an Error tagged with
//      `.status = 429` and `.code = 'RATE_LIMITED'` so callers can render
//      a friendly "you're going too fast — try again in a few seconds"
//      message instead of "log in again".
//
// Pages that have already been migrated: DashboardPageV2, CustomersPageV2,
// DispatchPageV2. The dozens of other inline copies still work — they just
// don't get the 429 grace path. Migrate as touched.

import { countRequestWait, subscribeApiWrites, writesInFlight } from '../lib/portalVersion';
import { requestReason } from '../lib/requestReason';
import {
  getTransientRefreshError, handleAdminUnauthorized, isSameStaffSessionRenewal, refreshAdminSession,
} from '../lib/adminAuth';

const API_BASE = import.meta.env.VITE_API_URL || '/api';
const MAX_RETRIES = 1;
const DEFAULT_RETRY_MS = 2000;
const MAX_RETRY_MS = 8000;

function storedToken() {
  return localStorage.getItem('waves_admin_token') || '';
}

function authHeader() {
  const token = storedToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

function parseRetryAfter(header) {
  if (!header) return DEFAULT_RETRY_MS;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(MAX_RETRY_MS, Math.max(500, seconds * 1000));
  }
  // RFC 7231 also allows an HTTP-date — fall back to the default if so.
  return DEFAULT_RETRY_MS;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Codes from adminAuthenticate that the staff sign-in flow resolves. A staff
// preview page sends these to the sign-in instead of showing a refusal.
export const PREVIEW_SIGN_IN_CODES = new Set(['PASSWORD_CHANGE_REQUIRED', 'MFA_ENROLLMENT_REQUIRED', 'MFA_REQUIRED', 'TOKEN_REVOKED', 'TOKEN_EXPIRED']);

export function adminLoginUrl({ pathname, search, hash }) {
  const next = `${pathname}${search}${hash}`;
  return pathname === '/admin/login' ? next : `/admin/login?next=${encodeURIComponent(next)}`;
}

// The message of a non-JSON error body. A plain-text server message is worth
// showing (Express labels a `res.send('message')` string text/html, so the
// header cannot decide); an HTML document is a proxy or edge error page (a
// Cloudflare 524 on a long request) and would paint its whole markup into the
// UI, so it is dropped and the caller falls back to the status.
async function plainTextError(r) {
  let text = '';
  try { text = await r.text(); } catch { /* ignore */ }
  return /^\s*<(!doctype|html)/i.test(text) ? '' : text;
}

async function readUnauthorizedCode(r) {
  if (typeof r?.clone !== 'function') return 'UNAUTHENTICATED';
  try {
    const body = await r.clone().json();
    return body?.code || 'UNAUTHENTICATED';
  } catch {
    return 'UNAUTHENTICATED';
  }
}

async function tryRefreshForRetry(sentToken, signal) {
  if (!sentToken || signal?.aborted) return { status: 'unauthorized' };
  try {
    const refreshed = await refreshAdminSession(sentToken, { signal });
    if (refreshed?.token && refreshed.token !== sentToken) return { status: 'refreshed' };
    return { status: 'unauthorized' };
  } catch (error) {
    return { status: 'transient', error };
  }
}

async function buildFailedResponseError(r, method) {
  // Try to surface the server's error string when present, otherwise
  // plain words. Don't blow up if the body isn't JSON.
  let serverMsg = '';
  let serverCode = null;
  let serverBody = null;
  try {
    const body = await r.clone().json();
    serverMsg = body?.error;
    serverCode = body?.code;
    serverBody = body;
  } catch {
    serverMsg = await plainTextError(r);
  }
  const err = new Error(requestReason(serverMsg, r.status, method));
  err.status = r.status;
  if (serverCode) err.code = serverCode;
  if (serverBody && typeof serverBody === 'object') err.details = serverBody;
  return err;
}

// Strictly opt-in (`dedup: true`) concurrent in-flight GET dedup (never caches
// settled responses, default off so explicit refreshes / retries / reloads
// always hit the server). Cleared on any non-GET mutation (both adminFetch and
// raw /api/* writes watched by portalVersion) when a write starts AND settles,
// disabled while any write is in flight, and bounded to DEDUP_MAX_AGE_MS so a
// stalled request never suppresses later polls. Cloned per caller so one
// consumer mutating its copy cannot corrupt another.
const inFlightGets = new Map();
const DEDUP_MAX_AGE_MS = 5000;
let activeMutations = 0;

if (typeof subscribeApiWrites === 'function') {
  subscribeApiWrites(() => { inFlightGets.clear(); });
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  // Capture phase runs before component/hook bubble listeners (e.g.
  // useUnreadConversations, NotificationBell) so an event-triggered refresh
  // after a mutation or incoming push never joins a stale pre-event poll.
  window.addEventListener('waves:sms-unread-changed', () => { inFlightGets.clear(); }, true);
  window.addEventListener('waves:native-notification', () => { inFlightGets.clear(); }, true);
}
if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') inFlightGets.clear();
  }, true);
}
let swBound = null;
function onServiceWorkerMessage(event) {
  if (event?.data?.type === 'waves:push-received') inFlightGets.clear();
}
function ensureServiceWorkerPushListener() {
  const sw = typeof navigator !== 'undefined' ? navigator.serviceWorker : null;
  if (sw && sw !== swBound && typeof sw.addEventListener === 'function') {
    sw.addEventListener('message', onServiceWorkerMessage, true);
    swBound = sw;
  }
}
ensureServiceWorkerPushListener();

function clonePayload(value) {
  if (value === null || typeof value !== 'object') return value;
  if (typeof structuredClone === 'function') return structuredClone(value);
  return JSON.parse(JSON.stringify(value));
}

function isGetMethod(options) {
  return !options.method || String(options.method).toUpperCase() === 'GET';
}

function hasActiveWrite() {
  return activeMutations > 0 || (typeof writesInFlight === 'function' && writesInFlight() > 0);
}

function isDedupableGet(options, dedup) {
  return dedup === true
    && isGetMethod(options)
    && !hasActiveWrite()
    && !options.signal
    && options.body == null
    && !options.headers;
}

export function clearInFlightAdminGets() {
  inFlightGets.clear();
}

export const _clearInFlightAdminGets = clearInFlightAdminGets;

async function handleUnauthorizedResponse(r, sentToken, { refreshedOnce, redirectOn401, signal }) {
  const priorTransient = getTransientRefreshError(r);
  if (priorTransient) throw priorTransient;
  const serverCode = await readUnauthorizedCode(r);
  if (serverCode === 'TOKEN_EXPIRED' && !refreshedOnce) {
    const outcome = await tryRefreshForRetry(sentToken, signal);
    if (outcome.status === 'refreshed') return 'retry';
    if (outcome.status === 'transient') throw outcome.error;
  }
  if (redirectOn401) handleAdminUnauthorized(sentToken);
  const err = new Error('Session expired');
  err.status = 401;
  err.code = serverCode;
  throw err;
}

async function executeAdminFetch(path, { redirectOn401 = true, ...options } = {}) {
  let attempt = 0;
  let refreshedOnce = false;

  while (true) {
    const sentToken = storedToken();
    const r = await fetch(`${API_BASE}${path}`, {
      ...options,
      headers: {
        // A FormData body (a recorded clip) sets its own multipart boundary.
        ...(options.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
        ...authHeader(),
        ...options.headers,
      },
    });

    if (r.status === 401) {
      const action = await handleUnauthorizedResponse(r, sentToken, {
        refreshedOnce, redirectOn401, signal: options.signal,
      });
      if (action === 'retry') {
        refreshedOnce = true;
        continue;
      }
    }

    if (r.status === 429 && attempt < MAX_RETRIES) {
      const wait = parseRetryAfter(r.headers.get('Retry-After'));
      // 0–250ms jitter so 11 dashboard fetches don't synchronously
      // re-fire on the exact same tick after the wait. The wait counts as
      // the request still on its way, so an out-of-date tab's reload waits
      // for the retry (lib/portalVersion.js).
      await countRequestWait(delay(wait + Math.floor(Math.random() * 250)), `${API_BASE}${path}`, options);
      attempt += 1;
      // Another staff member can sign in during the wait. Their name must not go
      // on this write, so it fails as rate limited instead (the expired-session
      // path above has the same rule).
      const liveToken = storedToken();
      if (isGetMethod(options) || liveToken === sentToken || isSameStaffSessionRenewal(sentToken, liveToken)) continue;
    }

    if (r.status === 429) {
      const err = new Error('Rate limited — please slow down for a moment.');
      err.status = 429;
      err.code = 'RATE_LIMITED';
      throw err;
    }

    if (!r.ok) {
      throw await buildFailedResponseError(r, options.method);
    }

    if (r.status === 204) return null;
    return r.json();
  }
}

// Writes that carry photos as base64 text. Packed with gzip the same bytes arrive, about a
// quarter smaller on the way, and the server's JSON parser unpacks them. Add a path only when
// every 400 on it comes before any work is done: a refused packed body is sent once more, plain.
const GZIP_WRITES = new Set(['/admin/lawn-assessment/assess']);

// Null when this browser cannot pack it.
async function gzippedOptions(options) {
  if (typeof options.body !== 'string' || typeof CompressionStream === 'undefined') return null;
  try {
    const packed = new Response(options.body).body.pipeThrough(new CompressionStream('gzip'));
    const body = await new Response(packed).arrayBuffer();
    return { ...options, body, headers: { ...options.headers, 'Content-Encoding': 'gzip' } };
  } catch {
    return null;
  }
}

async function sendWrite(path, options) {
  const packed = GZIP_WRITES.has(path) ? await gzippedOptions(options) : null;
  if (!packed) return executeAdminFetch(path, options);
  try {
    return await executeAdminFetch(path, packed);
  } catch (err) {
    // Something on the way could not read the packed body: send it plain, once.
    if (err?.status === 400 || err?.status === 415) return executeAdminFetch(path, options);
    throw err;
  }
}

// redirectOn401: false hands a 401 back to the caller without navigating
// (a caller that must first check the answer still belongs to the stored
// token, e.g. the field workspace's staff check).
export async function adminFetch(path, { redirectOn401 = true, dedup = false, ...options } = {}) {
  if (!isGetMethod(options)) {
    activeMutations += 1;
    inFlightGets.clear();
    try {
      return await sendWrite(path, { redirectOn401, ...options });
    } finally {
      activeMutations = Math.max(0, activeMutations - 1);
      inFlightGets.clear();
    }
  }
  if (!isDedupableGet(options, dedup)) {
    return executeAdminFetch(path, { redirectOn401, ...options });
  }
  ensureServiceWorkerPushListener();
  const token = storedToken();
  const key = `${token}\0${redirectOn401 ? '1' : '0'}\0${path}`;
  const now = Date.now();
  let entry = inFlightGets.get(key);
  if (!entry || now - entry.startedAt >= DEDUP_MAX_AGE_MS) {
    const promise = executeAdminFetch(path, { redirectOn401, ...options }).finally(() => {
      if (inFlightGets.get(key)?.promise === promise) inFlightGets.delete(key);
    });
    entry = { promise, startedAt: now };
    inFlightGets.set(key, entry);
  }
  return clonePayload(await entry.promise);
}

export function isRateLimitError(err) {
  return err && (err.status === 429 || err.code === 'RATE_LIMITED');
}

export function isForbiddenError(err) {
  return err && err.status === 403;
}
