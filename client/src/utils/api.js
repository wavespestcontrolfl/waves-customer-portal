import { clearNativeBadge } from '../native/nativeBadge';
import { consentAttestation, saveOnlyConsentAttestation } from '../lib/paymentMethodConsentText';
import { clearSavedHome, dropSavedHomeUnlessSameIdentity } from '../lib/homeSnapshot';
import { startHomeOpening } from './homeOpening';

const API_BASE = import.meta.env.VITE_API_URL || '/api';
const REFRESH_LOCK_NAME = 'waves-customer-refresh';
const REFRESH_LEASE_KEY = 'waves_refresh_lease';
const REFRESH_LEASE_MS = 15 * 1000;
const REFRESH_ACQUIRE_MS = 12 * 1000;

function decodeJwtPayload(token) {
  if (!token || typeof token !== 'string') return null;
  try {
    const segment = token.split('.')[1];
    if (!segment) return null;
    const b64 = segment.replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(b64.padEnd(b64.length + ((4 - (b64.length % 4)) % 4), '=')));
  } catch {
    return null;
  }
}

export function isAccessTokenExpiringSoon(token, skewMs = 30 * 1000) {
  const payload = decodeJwtPayload(token);
  if (!payload || typeof payload.exp !== 'number') return false;
  return payload.exp * 1000 <= Date.now() + skewMs;
}

export function tokenSessionIdentity(token) {
  const payload = decodeJwtPayload(token);
  if (!payload?.customerId) return null;
  return {
    customerId: String(payload.customerId),
    sessionId: payload.sessionId == null ? null : String(payload.sessionId),
    // Selected saved property (GATE_APP_PROPERTY_SCOPE). A same-profile
    // property switch keeps customerId AND sessionId, so the retry guard
    // must compare this too or a stale select-property could retry under
    // the new selection's credential.
    propertyId: payload.propertyId == null ? null : String(payload.propertyId),
  };
}

export function sameRequestSession(left, right) {
  return Boolean(left && right
    && left.customerId === right.customerId
    // Access tokens minted before durable refresh sessions shipped have no
    // sessionId. Their first successful refresh upgrades them into a durable
    // family, so null -> family is safe when the customer is unchanged. Once
    // an access token has a family, keep matching it strictly so a concurrent
    // logout/login or property-session replacement can never inherit a retry.
    && (left.sessionId === null || left.sessionId === right.sessionId)
    // Strict on the property claim: none → some IS a scope change.
    && (left.propertyId ?? null) === (right.propertyId ?? null));
}

// The native unread badge is keyed by the CUSTOMER (server counts by
// req.customerId), so a same-profile saved-property switch must not zero it
// (codex #4207 GitHub r1 P2): the request-supersession identity above is
// property-strict on purpose; this one is not.
export function sameBadgeAccount(left, right) {
  return Boolean(left && right
    && left.customerId === right.customerId
    && (left.sessionId === null || left.sessionId === right.sessionId));
}

function isTrustedCustomerRequestUrl(url) {
  try {
    const pageHref = typeof window !== 'undefined' && window.location?.href
      ? window.location.href
      : 'http://localhost/';
    const target = new URL(String(url), pageHref);
    const page = new URL(pageHref);
    const api = new URL(API_BASE, pageHref);
    const sameAuthority = (left, right) => left.protocol === right.protocol
      && left.hostname === right.hostname
      && left.port === right.port;
    // URL.origin is the literal string "null" for Capacitor/custom schemes,
    // so comparing origins would accidentally trust every other opaque-origin
    // URL. Compare protocol + network authority explicitly instead.
    return sameAuthority(target, page) || sameAuthority(target, api);
  } catch {
    return false;
  }
}

// A save that partly worked before failing (PUT /customer/profile: the name saved, the email code did not send)
// names what was saved, so the screen can show it and retry only the rest.
function partialSaveFields(errorBody) {
  const out = {};
  if (Array.isArray(errorBody?.changed)) out.changed = errorBody.changed;
  if (errorBody?.profile && typeof errorBody.profile === 'object') out.profile = errorBody.profile;
  return out;
}

export class ApiClient {
  constructor() {
    this.token = localStorage.getItem('waves_token');
    this.refreshToken = localStorage.getItem('waves_refresh_token');
    this.tokenGeneration = 0;
    this.getCache = new Map();
    this.inflightGets = new Map();
    this.getCacheTtlMs = 60 * 1000;
  }

  setTokens(token, refreshToken) {
    if (!sameBadgeAccount(tokenSessionIdentity(this.token), tokenSessionIdentity(token))) void clearNativeBadge();
    this.tokenGeneration += 1;
    this.token = token;
    this.refreshToken = refreshToken;
    this.getCache.clear();
    this.inflightGets.clear();
    // A token for another login, property or actor ends the saved home screen;
    // a same-session rotation keeps it.
    dropSavedHomeUnlessSameIdentity(token);
    // Storage events fire once per key. Publish the refresh credential first
    // so another tab reacting to the access-token event can never pair the new
    // access token with the already-consumed refresh token.
    if (refreshToken) localStorage.setItem('waves_refresh_token', refreshToken);
    else localStorage.removeItem('waves_refresh_token');
    localStorage.setItem('waves_token', token);
  }

  clearTokens() {
    void clearNativeBadge();
    this.tokenGeneration += 1;
    this.token = null;
    this.refreshToken = null;
    this.getCache.clear();
    this.inflightGets.clear();
    localStorage.removeItem('waves_token');
    localStorage.removeItem('waves_refresh_token');
    try { sessionStorage.removeItem('waves_biometric_unlocked_at'); } catch { /* storage blocked */ }
    // The saved home screen belongs to the login that just ended.
    clearSavedHome();
  }

  adoptTokens(token, refreshToken) {
    if (this.token && !sameBadgeAccount(tokenSessionIdentity(this.token), tokenSessionIdentity(token))) void clearNativeBadge();
    this.tokenGeneration += 1;
    this.token = token || null;
    this.refreshToken = refreshToken || null;
    this.getCache.clear();
    this.inflightGets.clear();
  }

  async ensureFreshToken(skewMs = 30 * 1000) {
    if (!this.token || !this.refreshToken) return 'noop';
    if (!isAccessTokenExpiringSoon(this.token, skewMs)) return 'valid';
    return this.attemptRefresh();
  }

  /**
   * Authenticated fetch that preserves the raw Response (PDFs and other
   * non-JSON bodies need it). `url` may be relative or absolute and is used
   * exactly as supplied; API-relative JSON callers should keep using request.
   * Customer credentials are attached only to the app or configured API
   * origin; other absolute URLs remain ordinary unauthenticated fetches.
   * The 401 refresh/retry behavior and session-switch guard deliberately live
   * here so every customer Bearer request follows one path.
   */
  async fetchRaw(url, options = {}) {
    const requestSession = tokenSessionIdentity(this.token);
    const trustedForCustomerAuth = isTrustedCustomerRequestUrl(url);
    const headers = {
      ...(trustedForCustomerAuth && this.token && { Authorization: `Bearer ${this.token}` }),
      ...options.headers,
    };
    const fetchOptions = () => {
      const { bodyFactory, ...requestOptions } = options;
      return {
        ...requestOptions,
        ...(typeof bodyFactory === 'function' ? { body: bodyFactory() } : {}),
        headers,
      };
    };
    const performFetch = async () => {
      try {
        return await fetch(url, fetchOptions());
      } catch (err) {
        throw new Error(err?.message || 'Network request failed. Check your connection and try again.');
      }
    };

    let response = await performFetch();

    if (response.status === 401 && trustedForCustomerAuth && this.refreshToken) {
      const outcome = await this.attemptRefresh();
      if (outcome === 'refreshed') {
        // A different property or login can replace tokens while this request
        // is waiting on refresh. Never replay the old request under it.
        this.assertSameSession(requestSession);
        headers.Authorization = `Bearer ${this.token}`;
        response = await performFetch();
      } else if (outcome === 'rejected') {
        // Only an explicit refresh rejection ends the saved session. Preserve
        // the return path so a fresh login lands back on the current page.
        this.clearTokens();
        const path = window.location.pathname;
        const next = path.startsWith('/login') ? '' : `${path}${window.location.search}`;
        window.location.href = next && next !== '/' ? `/login?next=${encodeURIComponent(next)}` : '/login';
        const sessionErr = new Error('Session expired. Please sign in again.');
        sessionErr.status = 401;
        sessionErr.sessionExpired = true;
        throw sessionErr;
      } else {
        // Network/5xx/429 refresh failures say nothing about the 30-day
        // credential. Keep it and surface a retryable error.
        throw new Error('Unable to reach the server. Check your connection and try again.');
      }
    }

    return response;
  }

  // A different property or login replaced the tokens while a request waited: it must not go out under the new ones.
  assertSameSession(requestSession) {
    if (sameRequestSession(requestSession, tokenSessionIdentity(this.token))) return;
    const superseded = new Error('Request canceled because the active account changed.');
    superseded.requestSuperseded = true;
    throw superseded;
  }

  // Home's reads, all on one request (utils/homeOpening.js). A pass about to run out is renewed first: a refused first
  // request costs a whole extra trip. No screen: that tab asks for its own data.
  startHomeOpening(screen = 'home') {
    const session = tokenSessionIdentity(this.token);
    if (!session || !screen) return;
    this.homeOpening = startHomeOpening({
      screen,
      customerId: session.customerId,
      isCurrent: () => sameRequestSession(session, tokenSessionIdentity(this.token)),
      send: async (signal) => {
        await this.ensureFreshToken();
        if (!sameRequestSession(session, tokenSessionIdentity(this.token))) return null;
        return fetch(`${API_BASE}/home-open${screen === 'home' ? '' : `?screen=${screen}`}`, { headers: { Authorization: `Bearer ${this.token}` }, signal });
      },
    });
  }

  // One read or write. A Home read that is waiting on the opening request takes its answer from there.
  send(path, url, options) {
    return this.homeOpening && (options.method || 'GET') === 'GET'
      ? this.sendFromHomeOpening(path, url, options) : this.fetchRaw(url, options);
  }

  async sendFromHomeOpening(path, url, options) {
    const requestSession = tokenSessionIdentity(this.token);
    const opened = requestSession && await this.homeOpening.take(path);
    if (requestSession) this.assertSameSession(requestSession);
    return opened || this.fetchRaw(url, options);
  }

  async request(path, options = {}) {
    const url = `${API_BASE}${path}`;
    const method = (options.method || 'GET').toUpperCase();
    const isReadMethod = method === 'GET' || method === 'HEAD';
    const canCacheGet = method === 'GET' && path.startsWith('/feed/');
    const cacheKey = canCacheGet ? `${this.token || 'anon'}:${path}` : null;

    if (canCacheGet) {
      const cached = this.getCache.get(cacheKey);
      if (cached && Date.now() - cached.ts < this.getCacheTtlMs) return cached.data;
      const pending = this.inflightGets.get(cacheKey);
      if (pending) return pending;
    }

    const headers = {
      'Content-Type': 'application/json',
      ...options.headers,
    };

    const execute = async () => {
      const response = await this.send(path, url, { ...options, headers });

      if (!response.ok) {
        const contentType = response.headers.get('content-type') || '';
        let message = '';
        let errorBody = null;

        if (contentType.includes('application/json')) {
          errorBody = await response.json().catch(() => null);
          message = errorBody?.error || errorBody?.message || '';
        } else {
          message = (await response.text().catch(() => '')).trim();
        }

        const requestErr = new Error(message || `Request failed (${response.status})`);
        requestErr.status = response.status;
        // Machine-readable discriminator (e.g. 'consent_required') — callers
        // branch on this, never on the human-facing message string.
        if (errorBody?.code) requestErr.code = errorBody.code;
        if (errorBody?.method_type) requestErr.methodType = errorBody.method_type;
        if (errorBody?.save_only === true) requestErr.saveOnly = true;
        // Per-field validation detail (e.g. PUT /property/preferences when
        // every field in the batch was rejected) — callers that can save
        // partial batches use this to know which fields must never be
        // retried, same way `code` is a machine-readable discriminator.
        if (Array.isArray(errorBody?.rejected)) requestErr.rejected = errorBody.rejected;
        if (errorBody?.attemptsLeft !== undefined) requestErr.attemptsLeft = errorBody.attemptsLeft;
        Object.assign(requestErr, partialSaveFields(errorBody));
        throw requestErr;
      }

      const data = await response.json();
      if (canCacheGet) this.getCache.set(cacheKey, { data, ts: Date.now() });
      return data;
    };

    const requestPromise = execute().finally(() => {
      if (canCacheGet) this.inflightGets.delete(cacheKey);
    });
    if (canCacheGet) this.inflightGets.set(cacheKey, requestPromise);
    if (!isReadMethod) {
      this.getCache.clear();
      // What was read before a change must not answer after it. Registering this phone for alerts changes nothing shown.
      if (!path.startsWith('/push/')) this.homeOpening = null;
    }
    return requestPromise;
  }

  /**
   * POST a customer activity beacon (page view / push open). Unlike request(),
   * this leaves the GET cache alone (a tab change must not drop cached feed
   * reads) and never throws on a non-OK answer — callers treat it as
   * fire-and-forget. Resolves the parsed body, or null on any non-OK answer.
   * Network/session errors still reject; the caller swallows them. Sent with
   * keepalive so a request issued just before a full-page navigation (a push
   * tap opening another URL) is not cancelled by the unload.
   */
  async sendActivityBeacon(path, body) {
    const response = await this.fetchRaw(`${API_BASE}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      keepalive: true,
    });
    if (!response.ok) return null;
    return response.json().catch(() => null);
  }

  attemptRefresh() {
    // Single-flight: a tab mount fires 10-15 authed calls, and after in-
    // session token expiry every one of them 401s and used to fire its own
    // POST /auth/refresh — a parallel storm that ate the refresh rate limit
    // (30/15min) and could turn a 429 into a spurious forced logout. All
    // concurrent 401s now share one in-flight refresh.
    if (!this.refreshPromise) {
      const submittedRefreshToken = this.refreshToken;
      this.refreshPromise = this._coordinateRefresh(submittedRefreshToken).finally(() => {
        this.refreshPromise = null;
      });
    }
    return this.refreshPromise;
  }

  _adoptPublishedRotation(previousRefreshToken, expectedSession = null) {
    try {
      const storedRefresh = localStorage.getItem('waves_refresh_token');
      const storedAccess = localStorage.getItem('waves_token');
      if (!storedRefresh || !storedAccess || storedRefresh === previousRefreshToken) return false;
      if (expectedSession && !sameRequestSession(expectedSession, tokenSessionIdentity(storedAccess))) return 'superseded';
      this.adoptTokens(storedAccess, storedRefresh);
      return true;
    } catch {
      return false;
    }
  }

  async _waitForPublishedRotation(previousRefreshToken, timeoutMs = 2000, expectedSession = null) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const adopted = this._adoptPublishedRotation(previousRefreshToken, expectedSession);
      if (adopted === true) return 'refreshed';
      if (adopted === 'superseded') return 'superseded';
      await new Promise((resolve) => { setTimeout(resolve, 25); });
    }
    const finalAdopted = this._adoptPublishedRotation(previousRefreshToken, expectedSession);
    if (finalAdopted === true) return 'refreshed';
    return finalAdopted === 'superseded' ? 'superseded' : 'transient';
  }

  async _coordinateRefresh(previousRefreshToken) {
    const refreshUnderLock = async () => {
      if (this._adoptPublishedRotation(previousRefreshToken)) return 'refreshed';
      return this._doRefresh();
    };

    // Web Locks is a browser-wide mutex for this origin. The second tab waits,
    // then adopts the winner's refresh-first localStorage publication instead
    // of submitting the consumed credential and triggering replay defense.
    if (typeof navigator !== 'undefined' && navigator.locks?.request) {
      try {
        return await navigator.locks.request(REFRESH_LOCK_NAME, { mode: 'exclusive' }, refreshUnderLock);
      } catch {
        // Older embedded webviews can expose a partial/broken Locks API. The
        // storage lease below keeps them coordinated too.
      }
    }

    return this._withStorageRefreshLease(previousRefreshToken, refreshUnderLock);
  }

  async _withStorageRefreshLease(previousRefreshToken, refreshUnderLock) {
    let storageAvailable = true;
    const owner = globalThis.crypto?.randomUUID?.()
      || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const deadline = Date.now() + REFRESH_ACQUIRE_MS;

    while (Date.now() < deadline) {
      if (this._adoptPublishedRotation(previousRefreshToken)) return 'refreshed';
      try {
        const now = Date.now();
        let lease = null;
        try { lease = JSON.parse(localStorage.getItem(REFRESH_LEASE_KEY) || 'null'); } catch { lease = null; }
        if (!lease?.owner || Number(lease.expiresAt) <= now) {
          localStorage.setItem(REFRESH_LEASE_KEY, JSON.stringify({ owner, expiresAt: now + REFRESH_LEASE_MS }));
          // Confirm after a short contention window. If another tab wrote a
          // competing claim, only the final owner proceeds.
          await new Promise((resolve) => { setTimeout(resolve, 40 + Math.floor(Math.random() * 30)); });
          let confirmed = null;
          try { confirmed = JSON.parse(localStorage.getItem(REFRESH_LEASE_KEY) || 'null'); } catch { confirmed = null; }
          if (confirmed?.owner === owner) {
            try {
              return await refreshUnderLock();
            } finally {
              try {
                const latest = JSON.parse(localStorage.getItem(REFRESH_LEASE_KEY) || 'null');
                if (latest?.owner === owner) localStorage.removeItem(REFRESH_LEASE_KEY);
              } catch { /* lease expiry recovers it */ }
            }
          }
        }
      } catch {
        storageAvailable = false;
        break;
      }
      await new Promise((resolve) => { setTimeout(resolve, 50); });
    }

    // If storage itself is unavailable, there is no shared persisted token to
    // coordinate across tabs. Otherwise fail transiently rather than ever
    // double-submit a credential behind a live lease.
    return storageAvailable ? 'transient' : this._doRefresh();
  }

  // Resolves to 'refreshed' | 'rejected' | 'transient'. Only 'rejected'
  // (the server explicitly refusing the refresh token) may destroy the
  // session — a network drop or /auth/refresh 5xx/429 says nothing about
  // whether the 30-day refresh token is still valid.
  async _doRefresh() {
    const submittedRefreshToken = this.refreshToken;
    const submittedGeneration = this.tokenGeneration;
    try {
      const res = await fetch(`${API_BASE}/auth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: submittedRefreshToken }),
      });

      // Logout, property switching, another tab's rotation, or a new login may
      // have changed credentials while this request was in flight. Never let
      // the stale response repopulate cleared storage or overwrite a newer
      // session.
      if (this.tokenGeneration !== submittedGeneration
        || this.refreshToken !== submittedRefreshToken) {
        return this.token && this.refreshToken ? 'refreshed' : 'rejected';
      }

      if (res.status === 409) {
        const conflict = await res.json().catch(() => null);
        if (conflict?.code === 'REFRESH_TOKEN_ALREADY_ROTATED') {
          return this._waitForPublishedRotation(submittedRefreshToken);
        }
      }
      if (res.status === 401 || res.status === 403) return 'rejected';
      if (!res.ok) return 'transient';

      const data = await res.json();
      // Server now rotates refresh tokens — use the new one if provided.
      this.setTokens(data.token, data.refreshToken || this.refreshToken);
      return 'refreshed';
    } catch {
      return 'transient';
    }
  }

  // ---- Auth ----
  sendCode(phone) {
    return this.request('/auth/send-code', {
      method: 'POST',
      body: JSON.stringify({ phone }),
    });
  }

  verifyCode(phone, code) {
    return this.request('/auth/verify-code', {
      method: 'POST',
      body: JSON.stringify({ phone, code }),
    });
  }

  getMe() {
    return this.request('/auth/me');
  }

  updateAccountCreditPreference(autoApplyAccountCredit) {
    return this.request('/auth/credit-preference', {
      method: 'PUT',
      body: JSON.stringify({ autoApplyAccountCredit: !!autoApplyAccountCredit }),
    });
  }

  // The signed-in holder edits their own name and email (GATE_CUSTOMER_PROFILE_EDIT).
  // Pass only the fields that changed: an omitted field is left as it is on the server.
  updateCustomerProfile(fields) {
    return this.request('/customer/profile', {
      method: 'PUT',
      body: JSON.stringify(fields),
    });
  }

  // Step 2 of an email change: the 6-digit code mailed to the new address, and that address as the form showed it.
  confirmCustomerEmail({ code, email }) {
    return this.request('/customer/profile/confirm-email', {
      method: 'POST',
      body: JSON.stringify({ code, email }),
    });
  }

  // `scope: 'saved'` asks for the saved-property list (GATE_APP_PROPERTY_SCOPE);
  // while the gate is off the server answers the profile list regardless.
  getAuthProperties({ scope } = {}) {
    return this.request(scope ? `/auth/properties?scope=${encodeURIComponent(scope)}` : '/auth/properties');
  }

  // propertyId (a saved property on the target profile) rides only when given,
  // so profile-only switches keep today's exact body.
  async selectAuthProperty(customerId, propertyId = null) {
    const startSession = tokenSessionIdentity(this.token);
    let lastSentRefresh = this.refreshToken;
    const postSelect = () => this.request('/auth/select-property', {
      method: 'POST',
      // Rebuild on a 401/409 retry: attemptRefresh or another tab rotates the
      // credential before retrying, so track the exact refresh token submitted
      // on each attempt and never replay a consumed token.
      bodyFactory: () => {
        lastSentRefresh = this.refreshToken;
        return JSON.stringify({ customerId, ...(propertyId ? { propertyId } : {}), refreshToken: lastSentRefresh });
      },
    });
    try {
      return await postSelect();
    } catch (err) {
      if (err?.status !== 409 || err?.code !== 'REFRESH_TOKEN_ALREADY_ROTATED' || !lastSentRefresh) throw err;
      const inMemoryRotated = Boolean(this.refreshToken && this.refreshToken !== lastSentRefresh
        && sameRequestSession(startSession, tokenSessionIdentity(this.token)));
      const rotated = inMemoryRotated
        || (await this._waitForPublishedRotation(lastSentRefresh, 2000, startSession)) === 'refreshed';
      if (!rotated || !sameRequestSession(startSession, tokenSessionIdentity(this.token))) throw err;
      return postSelect();
    }
  }

  deleteAccount() {
    return this.request('/auth/account', { method: 'DELETE' });
  }

  // ---- Services ----
  getServices(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this.request(`/services?${query}`);
  }

  getService(id) {
    return this.request(`/services/${id}`);
  }

  getServiceStats() {
    return this.request('/services/stats/summary');
  }

  // ---- Schedule ----
  // allProperties: the customer's WHOLE schedule regardless of the selected
  // saved property — plan-coverage evidence only (WaveGuard is per customer).
  getSchedule(days = 90, { allProperties = false } = {}) {
    return this.request(`/schedule?days=${days}${allProperties ? '&allProperties=1' : ''}`);
  }

  getNextService({ allProperties = false } = {}) {
    return this.request(allProperties ? '/schedule/next?allProperties=1' : '/schedule/next');
  }

  // Every property on the account with its next visit (multi-property Visits tab).
  getAccountUpcoming() {
    return this.request('/schedule/account-next');
  }

  // Saved-property twin of getAccountUpcoming (GATE_APP_PROPERTY_SCOPE): one
  // row per unified entry, keyed like GET /auth/properties?scope=saved.
  getSavedPropertiesNext() {
    return this.request('/schedule/properties-next');
  }

  // `shown` = the { date, windowStart } the card displayed, echoed as the
  // schedule payload sent them: the server confirms only that slot.
  confirmAppointment(id, shown) {
    return this.request(`/schedule/${id}/confirm`, { method: 'POST', body: JSON.stringify(shown || {}) });
  }

  // Mud dauber nests on an upcoming pest visit (GATE_MUD_DAUBER_ADDON). `was` = the count the card showed.
  setVisitNests(id, count, was) {
    return this.request(`/schedule/${id}/nests`, { method: 'PUT', body: JSON.stringify({ count, was }) });
  }

  // Visit prep photos, app entry (GATE_VISIT_PREP_PHOTOS): posts the SAME
  // multipart FormData VisitPrepPhotoForm builds for the public appointment
  // page, to the customer-authenticated twin of that route. Goes through
  // fetchRaw directly rather than request() — request() always forces
  // `Content-Type: application/json`, which would stop the browser from
  // setting FormData's own multipart boundary. Mirrors request()'s error
  // shape (an Error with .status/.code/.message) so VisitPrepPhotoForm's
  // onSubmit contract (status 404 -> "gone", 409 -> "full", etc.) works
  // unchanged for this caller too.
  sendVisitPrepPhotos(scheduledServiceId, formData) {
    return this.postForm(`/schedule/${scheduledServiceId}/prep-photos`, formData);
  }

  // A multipart POST with request()'s error shape (.status / .code / .message).
  async postForm(path, formData) {
    const response = await this.fetchRaw(`${API_BASE}${path}`, {
      method: 'POST',
      body: formData,
    });
    if (!response.ok) {
      const contentType = response.headers.get('content-type') || '';
      let message = '';
      let errorBody = null;
      if (contentType.includes('application/json')) {
        errorBody = await response.json().catch(() => null);
        message = errorBody?.error || errorBody?.message || '';
      } else {
        message = (await response.text().catch(() => '')).trim();
      }
      const requestErr = new Error(message || `Request failed (${response.status})`);
      requestErr.status = response.status;
      if (errorBody?.code) requestErr.code = errorBody.code;
      throw requestErr;
    }
    return response.json();
  }

  rescheduleAppointment(id, data) {
    return this.request(`/schedule/${id}/reschedule`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  // ---- Billing ----
  getPayments(limit = 50, cursor = 0) {
    return this.request(`/billing?limit=${limit}&cursor=${cursor}`);
  }

  getBalance() {
    return this.request('/billing/balance');
  }

  getCards() {
    return this.request('/billing/cards');
  }

  addCard(cardNonce) {
    return this.request('/billing/cards', {
      method: 'POST',
      body: JSON.stringify({ cardNonce }),
    });
  }

  getProcessor() {
    return this.request('/billing/processor');
  }

  // Every portal request that captures a saved-payment-method consent
  // attests the consent text version THIS bundle renders beside the
  // checkbox (consentAttestation); the server refuses a stale one with
  // 409 CONSENT_VERSION_STALE, which the modal surfaces as "refresh the
  // page" (codex #5434 r1 P1).
  // enrollAutopay:false mints the save-only SetupIntent (the "add a card" reminder email's form): the saved
  // card is never enrolled in Auto Pay, and the form shows its own short statement, so it attests that text's version.
  // Omitted = the usual save-and-enroll form.
  createSetupIntent(paymentMethodType = 'card', { enrollAutopay = true } = {}) {
    return this.request('/billing/cards/setup-intent', {
      method: 'POST',
      body: JSON.stringify({ paymentMethodType, ...(enrollAutopay === false ? { enrollAutopay: false, ...saveOnlyConsentAttestation() } : consentAttestation()) }),
    });
  }

  saveStripeCard(paymentMethodId, setupIntentId) {
    return this.request('/billing/cards', {
      method: 'POST',
      body: JSON.stringify({ paymentMethodId, setupIntentId, ...consentAttestation() }),
    });
  }

  removeCard(cardId) {
    return this.request(`/billing/cards/${cardId}`, { method: 'DELETE' });
  }

  // Portal ACH: rebuild the hosted micro-deposit verification link for a
  // pending bank row (also heals stale pending/failed states server-side).
  getBankVerificationLink(cardId) {
    return this.request(`/billing/cards/${cardId}/bank-verification-link`);
  }

  setDefaultCard(cardId, opts) {
    // opts carries consent_accepted on the retry after a consent_required
    // 409 — that retry also attests the consent text version it rendered.
    return this.request(`/billing/cards/${cardId}/default`, {
      method: 'PUT',
      ...(opts ? { body: JSON.stringify(opts.consent_accepted === true ? { ...opts, ...consentAttestation() } : opts) } : {}),
    });
  }

  // ---- Autopay ----
  getAutopay() {
    return this.request('/billing/autopay');
  }

  updateAutopay(patch) {
    // A consent_accepted retry (after a consent_required 409) attests the
    // consent text version the authorization prompt rendered.
    const body = patch && patch.consent_accepted === true ? { ...patch, ...consentAttestation() } : patch;
    return this.request('/billing/autopay', {
      method: 'PUT',
      body: JSON.stringify(body),
    });
  }

  pauseAutopay(until, reason) {
    return this.request('/billing/autopay/pause', {
      method: 'POST',
      body: JSON.stringify({ until, reason }),
    });
  }

  resumeAutopay() {
    return this.request('/billing/autopay/resume', { method: 'POST' });
  }

  // ---- Notifications ----
  getCustomerPushStatus() {
    return this.request('/push/status');
  }

  getNotificationPrefs() {
    return this.request('/notifications/preferences?appPreferences=1');
  }

  updateNotificationPrefs(prefs) {
    return this.request('/notifications/preferences?appPreferences=1', {
      method: 'PUT',
      body: JSON.stringify(prefs),
    });
  }

  // Asks for ONE "Turn Waves emails back on?" email to the
  // account holder's own address. Answers { state: 'sent' | 'not_paused' | 'failed', maskedEmail?, sentAt? }.
  requestEmailResubscribe() {
    return this.request('/notifications/email-resubscribe', { method: 'POST' });
  }

  getPropertyNotificationPrefs() {
    return this.request('/notifications/property-preferences');
  }

  // Contact session (GATE_CONTACT_LOGIN): the on-location contact's own choices.
  getContactNotificationPrefs() {
    return this.request('/notifications/contact-preferences');
  }

  updateContactNotificationPrefs(prefs) {
    return this.request('/notifications/contact-preferences', {
      method: 'PUT',
      body: JSON.stringify(prefs),
    });
  }

  updatePropertyNotificationPrefs(customerId, prefs) {
    return this.request(`/notifications/property-preferences/${customerId}`, {
      method: 'PUT',
      body: JSON.stringify(prefs),
    });
  }

  // People named on a call who get visit texts only (no app login). Holder
  // session only; :customerId is a profile id of the signed-in account.
  getReminderContacts(customerId) {
    return this.request(`/notifications/reminder-contacts/${customerId}`);
  }

  stopReminderContact(customerId, reminderId) {
    return this.request(`/notifications/reminder-contacts/${customerId}/${reminderId}/stop`, { method: 'POST' });
  }

  restartReminderContact(customerId, reminderId) {
    return this.request(`/notifications/reminder-contacts/${customerId}/${reminderId}/restart`, { method: 'POST' });
  }

  // ---- Requests ----
  createRequest(data) {
    return this.request('/requests', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  getRequests(requestId) {
    return this.request(requestId ? `/requests?requestId=${encodeURIComponent(requestId)}` : '/requests');
  }

  // ---- Portal messages (dark behind a server gate; every route is 404 while off) ----
  // `before` is an ISO time: the 50 messages sent before it ("Show earlier messages").
  getPortalMessages(before) {
    return this.request(before ? `/portal-messages?before=${encodeURIComponent(before)}` : '/portal-messages');
  }

  getPortalMessagesUnread() {
    return this.request('/portal-messages/unread-count');
  }

  // requestId is made once per draft; a retry with it returns the same saved message.
  // With photos (image Files) the message goes as a multipart form.
  sendPortalMessage(body, requestId, photos = []) {
    if (photos.length) {
      const form = new FormData();
      form.append('body', body);
      form.append('requestId', requestId);
      for (const photo of photos) form.append('photos', photo);
      return this.postForm('/portal-messages', form);
    }
    return this.request('/portal-messages', {
      method: 'POST',
      body: JSON.stringify({ body, requestId }),
    });
  }

  // throughId = the newest Waves message the page actually showed.
  markPortalMessagesRead(throughId) {
    return this.request('/portal-messages/read', {
      method: 'POST',
      body: JSON.stringify({ throughId }),
    });
  }

  // ---- Photo ID (GATE_CUSTOMER_PHOTO_ID) ----
  // 404 means the feature is dark for this account — callers hide the entry
  // points entirely rather than showing an error (see PhotoId.jsx).
  getPhotoIds() {
    return this.request('/photo-id');
  }

  createPhotoId(type, data) {
    return this.request(`/photo-id/${encodeURIComponent(type)}`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  getPhotoId(type, id) {
    return this.request(`/photo-id/${encodeURIComponent(type)}/${encodeURIComponent(id)}`);
  }

  // Cancel-flow v2 (GATE_CANCEL_FLOW_V2). Preview is read-only despite the
  // verb; 404 = gate off, the caller falls back to the single-step form.
  cancelResolutionPreview(body = {}) {
    return this.request('/requests/cancel-resolution', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  cancelResolutionAccept(body) {
    return this.request('/requests/cancel-resolution/accept', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  // Moving flow PR 2a (GATE_MOVING_PORTAL): whether My Plan offers "Take
  // WaveGuard with you", and the signed-in customer's own moving page path.
  getMovingEntry() {
    return this.request('/property/moving');
  }

  startMove() {
    return this.request('/property/moving', { method: 'POST', body: JSON.stringify({}) });
  }

  // C4: a cancelled customer asks to restart — the server mints (or reuses)
  // a normal estimate at today's price and answers { url } to open it.
  restartPlan() {
    return this.request('/requests/restart-plan', { method: 'POST', body: '{}' });
  }

  // GATE_PORTAL_PLAN_START: a customer with no recurring plan taps the priced option on the
  // pricing card — the server mints a normal estimate for that option and answers { url }.
  // `shown` = every amount the card displayed; the server refuses if any changed.
  startPlan({ serviceKey, optionId, shown }) {
    return this.request('/requests/start-plan', { method: 'POST', body: JSON.stringify({ serviceKey, optionId, shown }) });
  }

  queryCustomerPricing(prompt, targetTier) {
    return this.request('/customer-pricing/query', {
      method: 'POST',
      body: JSON.stringify({ prompt, targetTier }),
    });
  }

  // ---- Lawn Health ----
  getLawnHealth(customerId) {
    return this.request(`/lawn-health/${customerId}`);
  }

  getLawnHealthHistory(customerId) {
    return this.request(`/lawn-health/${customerId}/history`);
  }

  // ---- Property Score (GATE_PROPERTY_SCORE; gate-off answers available:false) ----
  getPropertyScore() {
    return this.request('/property-score');
  }

  // ---- Portal home recommendations (GATE_PROPERTY_RECOMMENDATIONS; gate-off
  // answers available:false) ----
  getPropertyRecommendations() {
    return this.request('/property-recommendations');
  }

  requestPropertyRecommendation(payload) {
    return this.request('/property-recommendations/request', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  // ---- One-tap purchase (GATE_ONE_TAP_PURCHASE; the CTA renders only when
  // the recommendations payload says oneTap:true) ----
  // My Plan "Add a service": one priced offer per service the customer does
  // not have (gate-off answers an empty list).
  oneTapOffers() {
    return this.request('/one-tap/offers');
  }

  oneTapInit(payload) {
    return this.request('/one-tap/init', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  oneTapReserve(purchaseId, slotId) {
    return this.request(`/one-tap/${purchaseId}/reserve`, {
      method: 'POST',
      body: JSON.stringify({ slotId }),
    });
  }

  oneTapRelease(purchaseId) {
    return this.request(`/one-tap/${purchaseId}/reserve`, { method: 'DELETE' });
  }

  oneTapSlots(purchaseId) {
    return this.request(`/one-tap/${purchaseId}/slots`);
  }

  // Read-only purchase snapshot — the resume path after a hosted
  // SetupIntent redirect re-hydrates the overlay from this.
  oneTapGet(purchaseId) {
    return this.request(`/one-tap/${purchaseId}`);
  }

  oneTapConfirm(purchaseId, payload) {
    return this.request(`/one-tap/${purchaseId}/confirm`, {
      method: 'POST',
      body: JSON.stringify(payload || { termsAccepted: true }),
    });
  }

  // ---- Pest control visit frequency (GATE_PEST_FREQUENCY_CHANGE; the My Plan
  // entry renders only when the read answers available:true) ----
  getPestFrequency() {
    return this.request('/pest-frequency');
  }

  // Writes nothing: the new schedule and prices for the chosen frequency.
  previewPestFrequency(payload) {
    return this.request('/pest-frequency/preview', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  // payload = { frequency, version }; `version` is the one the preview
  // returned, and the server refuses a stale one.
  confirmPestFrequency(payload) {
    return this.request('/pest-frequency/confirm', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  // ---- Property alerts (GATE_PROPERTY_ALERTS; gate-off answers
  // available:false) ----
  getPropertyAlerts() {
    return this.request('/property-alerts');
  }

  getLawnHealthPhotos(customerId, assessmentId) {
    return this.request(`/lawn-health/${customerId}/photos/${assessmentId}`);
  }


  // ---- Feed / Weather ----
  getBlogPosts(limit = 6) {
    return this.request(`/feed/blog?limit=${limit}`);
  }

  getNewsletterPosts() {
    return this.request('/feed/newsletter');
  }

  getWeather() {
    return this.request('/feed/weather');
  }

  // "Your yard this month" card
  getYardMonth() {
    return this.request('/feed/yard');
  }

  getAlerts() {
    return this.request('/feed/alerts');
  }

  getExpertPosts() {
    return this.request('/feed/experts');
  }

  getLocalNews() {
    return this.request('/feed/local');
  }

  getFaq() {
    return this.request('/feed/faq');
  }

  getMonthlyTip() {
    return this.request('/feed/monthly-tip');
  }

  // ---- Google review card (the 1-10 satisfaction rating is retired) ----
  getGoogleReviewCard() {
    return this.request('/satisfaction/review-card');
  }

  // ---- Property Preferences ----
  getPropertyPreferences(propertyId = null) {
    const qs = propertyId ? `?propertyId=${encodeURIComponent(propertyId)}` : '';
    return this.request(`/property/preferences${qs}`);
  }

  getPetNameAsk() {
    return this.request('/property/pet-name-ask');
  }

  getWateringPlan() {
    return this.request('/property/watering-plan');
  }

  // Home-tab misting system card (dark behind GATE_MOSQUITO_MISTING: gate off = { system: null }).
  getMistingSystem() {
    return this.request('/misting-system');
  }

  // Home-tab Yard Wrapped year-in-review card (dark behind GATE_YARD_WRAPPED: gate off, outside Dec 1 - Jan 31,
  // not a member or under 3 visits = { enabled: false }).
  getYardWrapped() {
    return this.request('/yard-wrapped');
  }

  getStationMap() {
    return this.request('/property/station-map');
  }

  getTermiteBond() {
    return this.request('/property/termite-bond');
  }

  getTermiteAnnualPlan() {
    return this.request('/property/termite-annual-plan');
  }

  // termId (REQUIRED, the term's UUID) names exactly which card the
  // customer confirmed — multi-property accounts can carry more than one
  // termite annual term, and the server answers 400 without it.
  declineTermiteAnnualPlanRenewal(termId) {
    return this.request('/property/termite-annual-plan/decline', {
      method: 'POST',
      body: JSON.stringify({ termId }),
    });
  }

  updatePropertyPreferences(data, propertyId = null) {
    const payload = propertyId ? { ...data, propertyId } : data;
    return this.request('/property/preferences', {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  }

  // ---- Service Preferences (interior spray / exterior sweep toggles) ----
  getServicePreferences() {
    return this.request('/service-preferences');
  }

  updateServicePreferences(data) {
    return this.request('/service-preferences', {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  }

  // ---- Referrals ----
  getReferrals() {
    return this.request('/referrals');
  }

  getReferralStats() {
    return this.request('/referrals/stats');
  }

  submitReferral(data) {
    return this.request('/referrals', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  sendReferralEmailInvite(data) {
    return this.request('/referrals/invite-email', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  // ---- Promotions ----
  getRelevantPromotions() {
    return this.request('/promotions/relevant');
  }

  expressPromoInterest(promoId, data) {
    return this.request(`/promotions/${promoId}/interest`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  dismissPromotion(promoId) {
    return this.request(`/promotions/${promoId}/dismiss`, { method: 'POST' });
  }

  // ---- Documents ----
  getDocuments() {
    return this.request('/documents');
  }

  getProgramGuide(serviceLine, { propertyId } = {}) {
    const qs = propertyId ? `?propertyId=${encodeURIComponent(propertyId)}` : '';
    return this.request(`/program-guides/${encodeURIComponent(serviceLine)}${qs}`);
  }

  getServiceReportUrl(serviceRecordId) {
    return `${API_BASE}/documents/service-report/${serviceRecordId}`;
  }

  shareDocument(docId) {
    return this.request(`/documents/share/${docId}`, { method: 'POST' });
  }

  // ---- Badges ----
  getBadges() {
    return this.request('/badges');
  }

  notifyBadge(badgeType) {
    return this.request(`/badges/${badgeType}/notify`, { method: 'POST' });
  }

  // ---- Service Tracking ----
  getActiveTracker() {
    return this.request('/tracking/active');
  }

  getTodayTracker() {
    return this.request('/tracking/today');
  }

  // ---- Bouncie GPS ----
  getVehicles() {
    return this.request('/bouncie/vehicles');
  }

  getVehicleLocation(imei) {
    return this.request(`/bouncie/location${imei ? `?imei=${imei}` : ''}`);
  }

  // ---- Health ----
  healthCheck() {
    return this.request('/health');
  }
}

export const api = new ApiClient();
export default api;
