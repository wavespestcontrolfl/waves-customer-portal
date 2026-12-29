import { VISIT_RATES_KEY } from './visit-rates-key';
import { releaseInAppPush } from '../native/wavesAdminPush';
import { handGlassesPass, isGlassesBridgeAvailable } from '../native/wavesAdminGlasses';
import { applyFieldView } from './fieldViewRole';

const API_BASE = import.meta.env.VITE_API_URL || '/api';

// The last route the removed Today page saved on the device for offline use. Nothing
// writes it any more, but a phone may still hold one with customer names, addresses and
// access notes, so EVERY path that ends a staff session must call
// clearStaffDeviceData() next to removing the token.
export const TECH_ROUTE_SNAPSHOT_KEY = 'waves_tech_route_snapshot';
// Queued offline "On site" arrival taps (offlineOnSite.js), scoped to the
// current tech + ET date and cleared on every sign-out / 401 path.
export const TECH_OFFLINE_ONSITE_KEY = 'waves_tech_offline_onsite';
// The one record that may unlock the tech shell with no signal: the profile
// /admin/auth/me returned, bound to the exact token it verified (the JWT
// signature segment). A token written without its profile (a failed write,
// another login) or an expired token never matches, so no stale profile —
// and no stale route — opens offline.
export const STAFF_OFFLINE_PASS_KEY = 'waves_tech_offline_pass';
// Ask (Intelligence Bar) prompt text saved on the device: the retired palette's
// recent prompts (`${ASK_RECENTS_KEY}:<staff id>`, and the older key shared by
// every login) and the page bar's per-page recents (ib.recents.*). None is written any more. A prompt
// can name a customer or a private business question. The staff id is gone
// by the time a session ends, so every login's prompts go, by key prefix.
// Prompts staff pinned (ib.pinned.<staff id>.*) stay, though nothing shows them
// since the pins were removed; the older pinned lists shared by every login (ib.favorites.*) go.
// Today + tomorrow cached schedule stops & per-stop gate codes only
// (adminOfflineCore.js), wiped on every sign-out / 401 / MFA hold.
export const ADMIN_OFFLINE_SCHEDULE_CACHE_KEY = 'waves_admin_offline_schedule';
// Capture-only offline New Quote notes queue (per staff id, zero offline price
// math), wiped on every sign-out / 401 / MFA hold.
export const ADMIN_OFFLINE_QUOTE_NOTES_PREFIX = 'waves_admin_offline_quote_notes:';
// Weak-signal walk-up hand-phone intake draft (per staff id, 15-min TTL),
// wiped on every sign-out / 401 / MFA hold so customer details never cross sessions.
export const WALKUP_INTAKE_DRAFT_PREFIX = 'waves_walkup_intake_draft_v1:';
export const WALKUP_INTAKE_DRAFT_LEGACY_KEY = 'waves_walkup_intake_draft_v1';
export const ASK_RECENTS_KEY = 'admin_ib_recents';
// Which photo tools this login has (IdentifySheet.jsx), so Diagnose still opens with no signal.
export const PHOTO_TOOLS_KEY = 'waves_photo_tools';
const STAFF_DEVICE_KEY_PREFIXES = [
  ASK_RECENTS_KEY,
  'ib.recents.',
  'ib.favorites.',
  'waves_quote_draft:',
  ADMIN_OFFLINE_QUOTE_NOTES_PREFIX,
  WALKUP_INTAKE_DRAFT_PREFIX,
];

let staffDeviceDataEpoch = 0;

export function getStaffDeviceDataEpoch() {
  return staffDeviceDataEpoch;
}

export function clearStaffDeviceData() {
  staffDeviceDataEpoch += 1;
  // Waves Admin (the iOS staff app): this iPhone stops getting staff alerts.
  void releaseInAppPush();
  if (isGlassesBridgeAvailable()) void handGlassesPass(null); // and its locked app stops taking commands
  for (const key of [
    TECH_ROUTE_SNAPSHOT_KEY,
    TECH_OFFLINE_ONSITE_KEY,
    STAFF_OFFLINE_PASS_KEY,
    ADMIN_OFFLINE_SCHEDULE_CACHE_KEY,
    WALKUP_INTAKE_DRAFT_LEGACY_KEY,
    VISIT_RATES_KEY,
    PHOTO_TOOLS_KEY,
  ]) {
    try { localStorage.removeItem(key); } catch { /* storage unavailable */ }
  }
  try {
    for (let i = localStorage.length - 1; i >= 0; i -= 1) {
      const key = localStorage.key(i);
      if (key && STAFF_DEVICE_KEY_PREFIXES.some((prefix) => key.startsWith(prefix))) localStorage.removeItem(key);
    }
  } catch { /* storage unavailable */ }
}

function tokenBinding(token) {
  const parts = String(token || '').split('.');
  return parts.length === 3 && parts[2] ? parts[2] : null;
}

function parseTokenPayload(token) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length !== 3 || !parts[1]) return null;
    const segment = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const parsed = JSON.parse(atob(segment.padEnd(Math.ceil(segment.length / 4) * 4, '=')));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function parseTokenExpMs(token) {
  const payload = parseTokenPayload(token);
  return typeof payload?.exp === 'number' && Number.isFinite(payload.exp) ? payload.exp * 1000 : null;
}

// True ONLY when both values are structured staff access JWTs for the exact
// same technician, role, credential version, and MFA proof, and the replacement
// is unexpired. Used by cross-tab storage listeners so a background silent
// refresh in another tab does not unmount unsaved forms in this tab, while
// sign-out, account switches, and credential rotations still tear down at once.
export function isSameStaffSessionRenewal(oldToken, newToken, verifiedUser = null, now = Date.now()) {
  const prev = parseTokenPayload(oldToken);
  const next = parseTokenPayload(newToken);
  if (!prev || !next) return false;
  if (prev.type !== 'access' || next.type !== 'access') return false;
  if (!prev.technicianId || String(prev.technicianId) !== String(next.technicianId)) return false;
  if (verifiedUser?.id && String(verifiedUser.id) !== String(next.technicianId)) return false;
  if (!prev.role || prev.role !== next.role) return false;
  if (!Number.isInteger(prev.tokenVersion) || prev.tokenVersion !== next.tokenVersion) return false;
  if (Boolean(prev.mfa) !== Boolean(next.mfa)) return false;
  return typeof next.exp === 'number' && Number.isFinite(next.exp) && next.exp * 1000 > now;
}

// Whether the login read earlier as `token` is still the one signed in here: another window
// can sign out or switch accounts while a request runs.
export function isStillSignedInWith(token) {
  const current = getAdminAuthToken();
  return current === token || isSameStaffSessionRenewal(token, current);
}

function tokenUnexpired(token, now = Date.now()) {
  const expMs = parseTokenExpMs(token);
  return expMs !== null && expMs > now;
}

export function isTokenExpiredJwt(token, now = Date.now()) {
  const expMs = parseTokenExpMs(token);
  return expMs !== null && expMs <= now;
}

export function tokenExpiresWithin(token, windowMs, now = Date.now()) {
  const expMs = parseTokenExpMs(token);
  return expMs !== null && expMs <= now + windowMs;
}

// Pass format version. 3 = adds verifiedAt (12-hour hard cap) and
// verifiedEtDate (same-day America/New_York online check) alongside the
// two-step sign-in policy (GATE_ADMIN_MFA). Passes from older builds fail
// closed until the next online /admin/auth/me writes a v3 pass.
export const STAFF_OFFLINE_PASS_VERSION = 3;
export const STAFF_OFFLINE_PASS_MAX_AGE_MS = 12 * 60 * 60 * 1000;
const STAFF_OFFLINE_PASS_SKEW_MS = 5 * 60 * 1000;

export function etDateString(now = Date.now()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(now));
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${map.year}-${map.month}-${map.day}`;
}

export function saveStaffOfflinePass(token, profile, now = Date.now()) {
  const binding = tokenBinding(token);
  try {
    if (!binding || profile?.mustChangePassword || profile?.twoStep?.enrollmentRequired) throw new Error('not eligible');
    localStorage.setItem(STAFF_OFFLINE_PASS_KEY, JSON.stringify({
      v: STAFF_OFFLINE_PASS_VERSION,
      binding,
      profile,
      verifiedAt: now,
      verifiedEtDate: etDateString(now),
    }));
  } catch {
    try { localStorage.removeItem(STAFF_OFFLINE_PASS_KEY); } catch { /* storage unavailable */ }
  }
}

function offlinePassFreshToday(pass, now) {
  if (typeof pass?.verifiedAt !== 'number' || !Number.isFinite(pass.verifiedAt)) return false;
  const age = now - pass.verifiedAt;
  if (age < -STAFF_OFFLINE_PASS_SKEW_MS || age > STAFF_OFFLINE_PASS_MAX_AGE_MS) return false;
  return pass.verifiedEtDate === etDateString(now);
}

// The verified profile for THIS token, or null: no pass, another token's
// pass, an expired or malformed token, a pass older than 12 hours or from a
// prior ET day, a non-staff role or a forced reset.
export function loadStaffOfflinePass(token, now = Date.now()) {
  try {
    const binding = tokenBinding(token);
    const pass = JSON.parse(localStorage.getItem(STAFF_OFFLINE_PASS_KEY) || 'null');
    const profile = pass?.profile;
    if (pass?.v !== STAFF_OFFLINE_PASS_VERSION) return null;
    if (!binding || pass?.binding !== binding || !tokenUnexpired(token, now)) return null;
    if (!offlinePassFreshToday(pass, now)) return null;
    if (!profile?.id || !['admin', 'technician'].includes(profile.role) || profile.mustChangePassword) return null;
    if (profile.twoStep?.enrollmentRequired) return null;
    return profile;
  } catch {
    return null;
  }
}

export function getAdminAuthToken() {
  return localStorage.getItem('waves_admin_token') || '';
}

// The signed-in profile as the screens read it: role 'technician' while Field view is on. Never write it back to storage.
export function getAdminUser() {
  try {
    const raw = localStorage.getItem('waves_admin_user');
    return raw ? applyFieldView(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

export function isAdminLogin() {
  return getAdminUser()?.role === 'admin';
}

export function getAdminDisplayName(fallback = 'Tech') {
  const user = getAdminUser();
  return user?.name || localStorage.getItem('techName') || localStorage.getItem('adminName') || fallback;
}

export const ADMIN_TOKEN_REFRESHED_EVENT = 'waves:admin-token-refreshed';

let inFlightRefresh = null;
let inFlightRefreshForToken = null;
let lastFailedRefreshToken = null;
const transientRefreshResponses = new WeakMap();

export function _resetRefreshSessionState() {
  inFlightRefresh = null;
  inFlightRefreshForToken = null;
  lastFailedRefreshToken = null;
}

export function markTransientRefreshResponse(response, error) {
  if (response && typeof response === 'object') {
    transientRefreshResponses.set(response, error || makeTransientRefreshError());
  }
}

export function getTransientRefreshError(response) {
  return response && typeof response === 'object' ? transientRefreshResponses.get(response) || null : null;
}

function makeTransientRefreshError(status) {
  const err = new Error(`Session refresh temporarily unavailable${status ? ` (${status})` : ''}`);
  if (Number.isInteger(status)) err.status = status;
  err.code = status === 429 ? 'RATE_LIMITED' : 'REFRESH_TRANSIENT';
  err.transient = true;
  return err;
}

function emitAdminTokenRefreshed(token) {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  try {
    const event = typeof CustomEvent === 'function'
      ? new CustomEvent(ADMIN_TOKEN_REFRESHED_EVENT, { detail: { token } })
      : new Event(ADMIN_TOKEN_REFRESHED_EVENT);
    window.dispatchEvent(event);
  } catch { /* non-DOM env */ }
}

export function notifyAdminTokenRefreshed(token) {
  lastFailedRefreshToken = null;
  emitAdminTokenRefreshed(token);
}

export function subscribeAdminTokenRefresh(listener) {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return () => {};
  const onEvent = (event) => listener(event?.detail?.token || getAdminAuthToken());
  window.addEventListener(ADMIN_TOKEN_REFRESHED_EVENT, onEvent);
  return () => window.removeEventListener(ADMIN_TOKEN_REFRESHED_EVENT, onEvent);
}

// Reauthenticates a live staff Socket.io connection when the server rejects or
// drops it for 12h access-token expiry.
export function bindStaffSocketTokenExpiry(socket, token, onConnectError = null) {
  const triggerRefresh = () => { refreshAdminSession(token).catch(() => {}); };
  const handleAuthRevoked = (payload) => {
    if (payload?.reason === 'token_expired') triggerRefresh();
  };
  const handleConnectError = (err) => {
    if (err?.data?.code === 'TOKEN_EXPIRED') triggerRefresh();
    if (typeof onConnectError === 'function') onConnectError(err);
  };
  socket.on('auth:revoked', handleAuthRevoked);
  socket.on('connect_error', handleConnectError);
  return () => {
    socket.off('auth:revoked', handleAuthRevoked);
    socket.off('connect_error', handleConnectError);
  };
}

// Exchanges the HttpOnly waves_admin_refresh cookie for a fresh 12h access
// token. Returns { token, user } on success, null on definitive auth rejection
// (401/403), and throws a retryable error on transient failures (429/5xx/
// network/malformed response) so callers never destroy a valid session.
export async function refreshAdminSession(expectedToken = null, { signal } = {}) {
  if (typeof fetch !== 'function') return null;
  const current = getAdminAuthToken();
  if (!current) return null;
  if (expectedToken && current !== expectedToken) {
    return isSameStaffSessionRenewal(expectedToken, current)
      ? { token: current, user: getAdminUser() }
      : null;
  }
  const targetToken = expectedToken || current;
  if (lastFailedRefreshToken && lastFailedRefreshToken === targetToken) return null;
  if (inFlightRefresh && inFlightRefreshForToken === targetToken) return inFlightRefresh;

  const run = (async () => {
    const response = await fetch(`${API_BASE}/admin/auth/refresh`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'X-Waves-Refresh': '1' },
      ...(signal ? { signal } : {}),
    });
    if (!response?.ok) {
      if (response?.status === 401 || response?.status === 403) {
        lastFailedRefreshToken = targetToken;
        return null;
      }
      throw makeTransientRefreshError(response?.status);
    }
    const data = await response.json().catch(() => null);
    if (!data?.token || typeof data.token !== 'string') {
      throw makeTransientRefreshError(response?.status);
    }
    const latest = getAdminAuthToken();
    if (!latest) return null;
    if (latest !== targetToken) {
      if (isSameStaffSessionRenewal(targetToken, latest)) {
        lastFailedRefreshToken = null;
        return { token: latest, user: getAdminUser() || data.user };
      }
      return null;
    }
    lastFailedRefreshToken = null;
    try {
      localStorage.setItem('waves_admin_token', data.token);
      if (data.user) {
        localStorage.setItem('waves_admin_user', JSON.stringify(data.user));
        saveStaffOfflinePass(data.token, data.user);
      }
    } catch {
      throw makeTransientRefreshError();
    }
    emitAdminTokenRefreshed(data.token);
    return { token: data.token, user: data.user || getAdminUser() };
  })();

  inFlightRefresh = run;
  inFlightRefreshForToken = targetToken;
  try {
    return await run;
  } finally {
    if (inFlightRefresh === run) {
      inFlightRefresh = null;
      inFlightRefreshForToken = null;
    }
  }
}

export async function handleExpiredStaffToken(expiredToken) {
  try {
    const refreshed = await refreshAdminSession(expiredToken);
    return refreshed?.token
      ? { status: 'refreshed', token: refreshed.token }
      : { status: 'unauthorized' };
  } catch (error) {
    return { status: 'transient', error };
  }
}

// The login this device signed out of but the server has not confirmed as ended.
// Only its session id is kept: that id cannot sign anyone in. The sign-in page
// finishes the job (finishPendingSignOut) once the server can be reached.
export const PENDING_SIGN_OUT_KEY = 'waves_admin_pending_sign_out';

export function rememberPendingSignOut(token = getAdminAuthToken()) {
  const sid = parseTokenPayload(token)?.sid;
  if (typeof sid !== 'string' || !sid) return null;
  try { localStorage.setItem(PENDING_SIGN_OUT_KEY, sid); } catch { /* storage unavailable */ }
  return sid;
}

function confirmSignOut(sid, response) {
  if (!response?.ok) return;
  try {
    if (localStorage.getItem(PENDING_SIGN_OUT_KEY) === sid) localStorage.removeItem(PENDING_SIGN_OUT_KEY);
  } catch { /* storage unavailable */ }
}

// Ends a login whose sign-out never reached the server, from its HttpOnly cookie.
// Names the login, so it can never end a newer one. Never rejects.
export async function finishPendingSignOut() {
  try {
    const sid = localStorage.getItem(PENDING_SIGN_OUT_KEY);
    if (!sid) return;
    confirmSignOut(sid, await fetch(`${API_BASE}/admin/auth/logout`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json', 'X-Waves-Refresh': '1' },
      body: JSON.stringify({ sid }),
    }));
  } catch { /* no signal: the sign-in page tries again */ }
}

// Tries now, when the signal returns and once a minute; returns its own cleanup.
export function watchPendingSignOut() {
  void finishPendingSignOut();
  const retry = setInterval(finishPendingSignOut, 60 * 1000);
  window.addEventListener('online', finishPendingSignOut);
  return () => {
    clearInterval(retry);
    window.removeEventListener('online', finishPendingSignOut);
  };
}

// Best-effort server logout (revokes access + refresh token jtis, clears
// HttpOnly cookies, and disconnects live sockets). Must be called BEFORE
// removing waves_admin_token from localStorage. Never rejects.
export function notifyServerLogout(token) {
  lastFailedRefreshToken = null;
  const authToken = token || getAdminAuthToken();
  if (!authToken || typeof fetch !== 'function') return Promise.resolve();
  const sid = rememberPendingSignOut(authToken);
  try {
    return Promise.resolve(fetch(`${API_BASE}/admin/auth/logout`, {
      method: 'POST',
      credentials: 'include',
      keepalive: true,
      headers: { Authorization: `Bearer ${authToken}` },
    })).then((response) => confirmSignOut(sid, response)).catch(() => {});
  } catch {
    return Promise.resolve();
  }
}

// Best-effort Web Push release on explicit sign-out so a shared browser does
// not keep delivering the prior staff member's alerts. Captures authToken
// synchronously so callers can clear localStorage immediately afterwards.
// Never rejects.
export function releaseWebPushOnSignOut(token) {
  const authToken = token || getAdminAuthToken();
  if (
    typeof navigator === 'undefined'
    || !navigator.serviceWorker
    || typeof navigator.serviceWorker.getRegistration !== 'function'
  ) {
    return Promise.resolve();
  }
  return Promise.resolve()
    .then(() => navigator.serviceWorker.getRegistration())
    .then((reg) => (reg?.pushManager?.getSubscription ? reg.pushManager.getSubscription() : null))
    .then((sub) => {
      if (!sub?.endpoint) return undefined;
      const tasks = [];
      if (authToken && typeof fetch === 'function') {
        tasks.push(
          Promise.resolve(fetch(`${API_BASE}/admin/push/unsubscribe`, {
            method: 'POST',
            keepalive: true,
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${authToken}`,
            },
            body: JSON.stringify({ endpoint: sub.endpoint }),
          })).catch(() => {}),
        );
      }
      if (typeof sub.unsubscribe === 'function') {
        tasks.push(Promise.resolve(sub.unsubscribe()).catch(() => {}));
      }
      return Promise.allSettled(tasks);
    })
    .catch(() => {});
}

// Standard 401 handler for admin pages: clears device data (before token
// removal so iOS push release still has the token), removes stored session
// keys (unless another tab already replaced the session), and redirects to
// /admin/login preserving the current ?next= path.
export function handleAdminUnauthorized(sentToken) {
  lastFailedRefreshToken = null;
  const current = getAdminAuthToken();
  if (!sentToken || !current || current === sentToken) {
    rememberPendingSignOut(current);
    clearStaffDeviceData();
    for (const key of ['waves_admin_token', 'adminToken', 'waves_admin_user']) {
      try { localStorage.removeItem(key); } catch { /* storage unavailable */ }
    }
  }
  const { pathname, search, hash } = window.location;
  const next = `${pathname}${search}${hash}`;
  window.location.href = pathname === '/admin/login'
    ? next
    : `/admin/login?next=${encodeURIComponent(next)}`;
}
