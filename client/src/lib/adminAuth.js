import { releaseInAppPush } from '../native/wavesAdminPush';

const API_BASE = import.meta.env.VITE_API_URL || '/api';

// Staff data saved on the device for offline use (the technician's last
// route, routeSnapshot.js). It carries customer names, addresses and access
// notes, so EVERY path that ends a staff session must call
// clearStaffDeviceData() next to removing the token.
export const TECH_ROUTE_SNAPSHOT_KEY = 'waves_tech_route_snapshot';
// The one record that may unlock the tech shell with no signal: the profile
// /admin/auth/me returned, bound to the exact token it verified (the JWT
// signature segment). A token written without its profile (a failed write,
// another login) or an expired token never matches, so no stale profile —
// and no stale route — opens offline.
export const STAFF_OFFLINE_PASS_KEY = 'waves_tech_offline_pass';
// Ask (Intelligence Bar) prompt text saved on the device: the palette's recent
// prompts (`${ASK_RECENTS_KEY}:<staff id>`, and the older key shared by every
// login) and the page bar's per-page recents (utils/ibStorage.js). A prompt
// can name a customer or a private business question. The staff id is gone
// by the time a session ends, so every login's prompts go, by key prefix.
// Pinned prompts are deliberate saves kept per login (ib.pinned.<staff id>.*)
// and stay; the older pinned lists shared by every login (ib.favorites.*) go.
export const ASK_RECENTS_KEY = 'admin_ib_recents';
const ASK_PROMPT_KEY_PREFIXES = [ASK_RECENTS_KEY, 'ib.recents.', 'ib.favorites.'];

export function clearStaffDeviceData() {
  // Waves Admin (the iOS staff app): this iPhone stops getting staff alerts.
  void releaseInAppPush();
  for (const key of [TECH_ROUTE_SNAPSHOT_KEY, STAFF_OFFLINE_PASS_KEY]) {
    try { localStorage.removeItem(key); } catch { /* storage unavailable */ }
  }
  try {
    for (let i = localStorage.length - 1; i >= 0; i -= 1) {
      const key = localStorage.key(i);
      if (key && ASK_PROMPT_KEY_PREFIXES.some((prefix) => key.startsWith(prefix))) localStorage.removeItem(key);
    }
  } catch { /* storage unavailable */ }
}

function tokenBinding(token) {
  const parts = String(token || '').split('.');
  return parts.length === 3 && parts[2] ? parts[2] : null;
}

function parseTokenExpMs(token) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length !== 3 || !parts[1]) return null;
    const segment = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const { exp } = JSON.parse(atob(segment.padEnd(Math.ceil(segment.length / 4) * 4, '=')));
    return typeof exp === 'number' && Number.isFinite(exp) ? exp * 1000 : null;
  } catch {
    return null;
  }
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

// Pass format version. 2 = written by a build that checks the two-step
// sign-in policy (GATE_ADMIN_MFA) on the profile it verified; a pass from an
// older build (no version) never unlocks Today — the next online check
// writes a new one.
export const STAFF_OFFLINE_PASS_VERSION = 2;

export function saveStaffOfflinePass(token, profile) {
  const binding = tokenBinding(token);
  try {
    if (!binding || profile?.mustChangePassword || profile?.twoStep?.enrollmentRequired) throw new Error('not eligible');
    localStorage.setItem(STAFF_OFFLINE_PASS_KEY, JSON.stringify({ v: STAFF_OFFLINE_PASS_VERSION, binding, profile }));
  } catch {
    try { localStorage.removeItem(STAFF_OFFLINE_PASS_KEY); } catch { /* storage unavailable */ }
  }
}

// The verified profile for THIS token, or null: no pass, another token's
// pass, an expired or malformed token, a non-staff role or a forced reset.
export function loadStaffOfflinePass(token, now = Date.now()) {
  try {
    const binding = tokenBinding(token);
    const pass = JSON.parse(localStorage.getItem(STAFF_OFFLINE_PASS_KEY) || 'null');
    const profile = pass?.profile;
    if (pass?.v !== STAFF_OFFLINE_PASS_VERSION) return null;
    if (!binding || pass?.binding !== binding || !tokenUnexpired(token, now)) return null;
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

export function getAdminUser() {
  try {
    const raw = localStorage.getItem('waves_admin_user');
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function getAdminDisplayName(fallback = 'Tech') {
  const user = getAdminUser();
  return user?.name || localStorage.getItem('techName') || localStorage.getItem('adminName') || fallback;
}

let inFlightRefresh = null;
let inFlightRefreshForToken = null;
let lastFailedRefreshToken = null;

export function _resetRefreshSessionState() {
  inFlightRefresh = null;
  inFlightRefreshForToken = null;
  lastFailedRefreshToken = null;
}

// Exchanges the HttpOnly waves_admin_refresh cookie for a fresh 12h access
// token. Deduplicates concurrent callers for the same token and refuses to
// resurrect a signed-out session or overwrite another tab's newer login.
export async function refreshAdminSession(expectedToken = null, { signal } = {}) {
  if (typeof fetch !== 'function') return null;
  const current = getAdminAuthToken();
  if (!current) return null;
  if (expectedToken && current !== expectedToken) {
    return { token: current, user: getAdminUser() };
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
      }
      return null;
    }
    const data = await response.json().catch(() => null);
    if (!data?.token || typeof data.token !== 'string') return null;
    const latest = getAdminAuthToken();
    if (!latest || latest !== targetToken) return null;
    lastFailedRefreshToken = null;
    try {
      localStorage.setItem('waves_admin_token', data.token);
      if (data.user) {
        localStorage.setItem('waves_admin_user', JSON.stringify(data.user));
        saveStaffOfflinePass(data.token, data.user);
      }
    } catch {
      return null;
    }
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

// Best-effort server logout (revokes access + refresh token jtis, clears
// HttpOnly cookies, and disconnects live sockets). Must be called BEFORE
// removing waves_admin_token from localStorage. Never rejects.
export function notifyServerLogout(token) {
  lastFailedRefreshToken = null;
  const authToken = token || getAdminAuthToken();
  if (!authToken || typeof fetch !== 'function') return Promise.resolve();
  try {
    return Promise.resolve(fetch(`${API_BASE}/admin/auth/logout`, {
      method: 'POST',
      credentials: 'include',
      keepalive: true,
      headers: { Authorization: `Bearer ${authToken}` },
    })).catch(() => {});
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
