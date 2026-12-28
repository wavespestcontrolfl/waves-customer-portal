// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  _resetRefreshSessionState,
  bindStaffSocketTokenExpiry,
  finishPendingSignOut,
  handleAdminUnauthorized,
  handleExpiredStaffToken,
  isSameStaffSessionRenewal,
  isTokenExpiredJwt,
  loadStaffOfflinePass,
  notifyServerLogout,
  PENDING_SIGN_OUT_KEY,
  refreshAdminSession,
  subscribeAdminTokenRefresh,
  tokenExpiresWithin,
} from './adminAuth';

function makeJwt(expSec, sig = 'sig-a') {
  const header = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).replace(/=/g, '');
  const payload = btoa(JSON.stringify({ exp: expSec })).replace(/=/g, '');
  return `${header}.${payload}.${sig}`;
}

beforeEach(() => {
  localStorage.clear();
  _resetRefreshSessionState();
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  _resetRefreshSessionState();
});

describe('adminAuth token expiry & silent refresh', () => {
  it('distinguishes real expired JWTs from non-JWT test tokens', () => {
    const now = 1_700_000_000_000;
    const expired = makeJwt(Math.floor(now / 1000) - 60);
    const soon = makeJwt(Math.floor(now / 1000) + 3600);
    const fresh = makeJwt(Math.floor(now / 1000) + 8 * 3600);

    expect(isTokenExpiredJwt(expired, now)).toBe(true);
    expect(isTokenExpiredJwt(soon, now)).toBe(false);
    expect(isTokenExpiredJwt('desktop-jwt', now)).toBe(false);

    expect(tokenExpiresWithin(soon, 2 * 3600 * 1000, now)).toBe(true);
    expect(tokenExpiresWithin(fresh, 2 * 3600 * 1000, now)).toBe(false);
    expect(tokenExpiresWithin('desktop-jwt', 2 * 3600 * 1000, now)).toBe(false);
  });

  it('deduplicates concurrent refreshes, updates offline pass binding, and sends X-Waves-Refresh + credentials', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const oldToken = makeJwt(nowSec - 10, 'old-sig');
    const newToken = makeJwt(nowSec + 12 * 3600, 'new-sig');
    const user = { id: 'tech-1', name: 'Owner', role: 'admin', mustChangePassword: false };
    localStorage.setItem('waves_admin_token', oldToken);

    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ token: newToken, user }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    const [a, b] = await Promise.all([
      refreshAdminSession(oldToken),
      refreshAdminSession(oldToken),
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/admin/auth/refresh',
      expect.objectContaining({
        method: 'POST',
        credentials: 'include',
        headers: { 'X-Waves-Refresh': '1' },
      }),
    );
    expect(a).toEqual({ token: newToken, user });
    expect(b).toEqual({ token: newToken, user });
    expect(localStorage.getItem('waves_admin_token')).toBe(newToken);
    expect(loadStaffOfflinePass(newToken)).toEqual(user);
  });

  it('never resurrects a session that signed out while refresh was in flight', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const oldToken = makeJwt(nowSec - 10, 'old-sig');
    const newToken = makeJwt(nowSec + 12 * 3600, 'new-sig');
    localStorage.setItem('waves_admin_token', oldToken);

    let resolveFetch;
    const fetchMock = vi.fn(() => new Promise((resolve) => { resolveFetch = resolve; }));
    vi.stubGlobal('fetch', fetchMock);

    const pending = refreshAdminSession(oldToken);
    localStorage.removeItem('waves_admin_token');
    resolveFetch({ ok: true, status: 200, json: async () => ({ token: newToken, user: { id: 't1', role: 'admin' } }) });

    expect(await pending).toBeNull();
    expect(localStorage.getItem('waves_admin_token')).toBeNull();
  });

  it('stops retrying refresh after a definitive 401 for the same token and sends credentials on logout', async () => {
    localStorage.setItem('waves_admin_token', 'expired-jwt');
    const fetchMock = vi.fn(async () => ({ ok: false, status: 401 }));
    vi.stubGlobal('fetch', fetchMock);

    expect(await refreshAdminSession('expired-jwt')).toBeNull();
    expect(await refreshAdminSession('expired-jwt')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await notifyServerLogout('expired-jwt');
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/admin/auth/logout',
      expect.objectContaining({
        method: 'POST',
        credentials: 'include',
        keepalive: true,
        headers: { Authorization: 'Bearer expired-jwt' },
      }),
    );
  });

  it('throws a retryable transient error on 429/5xx without caching failure or clearing the session', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const oldToken = makeJwt(nowSec - 10, 'old-sig');
    const newToken = makeJwt(nowSec + 12 * 3600, 'new-sig');
    localStorage.setItem('waves_admin_token', oldToken);

    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ token: newToken, user: { id: 't1', role: 'admin' } }) });
    vi.stubGlobal('fetch', fetchMock);

    await expect(refreshAdminSession(oldToken)).rejects.toMatchObject({ status: 503, transient: true });
    expect(localStorage.getItem('waves_admin_token')).toBe(oldToken);

    const refreshedListener = vi.fn();
    const unsub = subscribeAdminTokenRefresh(refreshedListener);
    try {
      const recovered = await refreshAdminSession(oldToken);
      expect(recovered).toEqual({ token: newToken, user: { id: 't1', role: 'admin' } });
      expect(refreshedListener).toHaveBeenCalledWith(newToken);
    } finally {
      unsub();
    }
  });

  it('handleExpiredStaffToken distinguishes transient 429/5xx from unauthorized and socket helper triggers refresh on token_expired', async () => {
    localStorage.setItem('waves_admin_token', 'old-jwt');
    const fetchMock = vi.fn(async () => ({ ok: false, status: 429 }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await handleExpiredStaffToken('old-jwt')).toMatchObject({ status: 'transient' });

    const handlers = {};
    const socket = {
      on: vi.fn((event, fn) => { handlers[event] = fn; }),
      off: vi.fn(),
    };
    const unbind = bindStaffSocketTokenExpiry(socket, 'old-jwt');
    handlers['auth:revoked']({ code: 'IDENTITY_REVOKED', reason: 'token_expired' });
    await new Promise((r) => setTimeout(r, 0));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    unbind();
    expect(socket.off).toHaveBeenCalledTimes(2);
  });

  it('isSameStaffSessionRenewal recognizes same-session renewals and rejects switches, rotations, or expiry', () => {
    const now = 1_700_000_000_000;
    const nowSec = Math.floor(now / 1000);
    const encode = (payload, sig) => {
      const h = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).replace(/=/g, '');
      const p = btoa(JSON.stringify(payload)).replace(/=/g, '');
      return `${h}.${p}.${sig}`;
    };
    const base = { technicianId: 'tech-1', role: 'admin', type: 'access', tokenVersion: 3, mfa: true };
    const oldTok = encode({ ...base, exp: nowSec + 60 }, 'old');
    const renewed = encode({ ...base, exp: nowSec + 12 * 3600 }, 'new');
    const otherUser = encode({ ...base, technicianId: 'tech-2', exp: nowSec + 12 * 3600 }, 'u2');
    const bumpedVer = encode({ ...base, tokenVersion: 4, exp: nowSec + 12 * 3600 }, 'v4');
    const changedRole = encode({ ...base, role: 'technician', exp: nowSec + 12 * 3600 }, 'r2');
    const droppedMfa = encode({ ...base, mfa: false, exp: nowSec + 12 * 3600 }, 'm0');
    const expiredNew = encode({ ...base, exp: nowSec - 10 }, 'exp');

    expect(isSameStaffSessionRenewal(oldTok, renewed, { id: 'tech-1' }, now)).toBe(true);
    expect(isSameStaffSessionRenewal(oldTok, otherUser, { id: 'tech-1' }, now)).toBe(false);
    expect(isSameStaffSessionRenewal(oldTok, bumpedVer, { id: 'tech-1' }, now)).toBe(false);
    expect(isSameStaffSessionRenewal(oldTok, changedRole, { id: 'tech-1' }, now)).toBe(false);
    expect(isSameStaffSessionRenewal(oldTok, droppedMfa, { id: 'tech-1' }, now)).toBe(false);
    expect(isSameStaffSessionRenewal(oldTok, expiredNew, { id: 'tech-1' }, now)).toBe(false);
    expect(isSameStaffSessionRenewal('opaque-a', 'opaque-b', { id: 'tech-1' }, now)).toBe(false);
  });

  it('reuses a concurrent cross-tab same-session renewal without overwriting it, while still refusing another account login', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const encode = (payload, sig) => {
      const h = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).replace(/=/g, '');
      const p = btoa(JSON.stringify(payload)).replace(/=/g, '');
      return `${h}.${p}.${sig}`;
    };
    const base = { technicianId: 'tech-1', role: 'admin', type: 'access', tokenVersion: 2, mfa: true };
    const oldTok = encode({ ...base, exp: nowSec - 10 }, 'old');
    const tabATok = encode({ ...base, exp: nowSec + 12 * 3600 }, 'tab-a');
    const tabBTok = encode({ ...base, exp: nowSec + 12 * 3600 }, 'tab-b');
    const otherUserTok = encode({ ...base, technicianId: 'tech-2', exp: nowSec + 12 * 3600 }, 'u2');

    // Case 1: Tab A completed renewal while Tab B's refresh was in flight
    localStorage.setItem('waves_admin_token', oldTok);
    let resolveB;
    vi.stubGlobal('fetch', vi.fn(() => new Promise((r) => { resolveB = r; })));
    const pendingB = refreshAdminSession(oldTok);
    localStorage.setItem('waves_admin_token', tabATok);
    localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'tech-1', role: 'admin' }));
    resolveB({ ok: true, status: 200, json: async () => ({ token: tabBTok, user: { id: 'tech-1', role: 'admin' } }) });

    expect(await pendingB).toEqual({ token: tabATok, user: { id: 'tech-1', role: 'admin' } });
    expect(localStorage.getItem('waves_admin_token')).toBe(tabATok);

    // Case 2: Another staff account signed in while refresh was in flight -> still returns null
    _resetRefreshSessionState();
    localStorage.setItem('waves_admin_token', oldTok);
    let resolveC;
    vi.stubGlobal('fetch', vi.fn(() => new Promise((r) => { resolveC = r; })));
    const pendingC = refreshAdminSession(oldTok);
    localStorage.setItem('waves_admin_token', otherUserTok);
    resolveC({ ok: true, status: 200, json: async () => ({ token: tabBTok, user: { id: 'tech-1', role: 'admin' } }) });

    expect(await pendingC).toBeNull();
    expect(localStorage.getItem('waves_admin_token')).toBe(otherUserTok);

    // Case 3: Entry-path check when localStorage already changed BEFORE refresh starts
    _resetRefreshSessionState();
    const entryFetch = vi.fn();
    vi.stubGlobal('fetch', entryFetch);
    localStorage.setItem('waves_admin_token', tabATok);
    expect(await refreshAdminSession(oldTok)).toEqual({ token: tabATok, user: { id: 'tech-1', role: 'admin' } });
    localStorage.setItem('waves_admin_token', otherUserTok);
    expect(await refreshAdminSession(oldTok)).toBeNull();
    expect(entryFetch).not.toHaveBeenCalled();
  });
});

describe('sign-out that does not reach the server', () => {
  const session = (sid) => `h.${btoa(JSON.stringify({ sid, exp: 9_999_999_999 }))}.s`;

  it('remembers only the session id, retries by cookie, and forgets it once the server confirms', async () => {
    const fetchMock = vi.fn(async () => { throw new TypeError('Failed to fetch'); });
    vi.stubGlobal('fetch', fetchMock);
    await notifyServerLogout(session('session-one'));
    expect(localStorage.getItem(PENDING_SIGN_OUT_KEY)).toBe('session-one');

    fetchMock.mockResolvedValueOnce({ ok: false, status: 503 });
    await finishPendingSignOut();
    expect(localStorage.getItem(PENDING_SIGN_OUT_KEY)).toBe('session-one');

    fetchMock.mockResolvedValueOnce({ ok: true, status: 200 });
    await finishPendingSignOut();
    expect(fetchMock).toHaveBeenLastCalledWith('/api/admin/auth/logout', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json', 'X-Waves-Refresh': '1' },
      body: JSON.stringify({ sid: 'session-one' }),
    });
    expect(localStorage.getItem(PENDING_SIGN_OUT_KEY)).toBeNull();

    const calls = fetchMock.mock.calls.length;
    await finishPendingSignOut();
    expect(fetchMock).toHaveBeenCalledTimes(calls);
  });

  it('leaves nothing to finish when the server confirmed the sign-out', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200 })));
    await notifyServerLogout(session('session-one'));
    expect(localStorage.getItem(PENDING_SIGN_OUT_KEY)).toBeNull();
  });

  it('a late confirmation for one login does not forget another', async () => {
    let answer;
    vi.stubGlobal('fetch', vi.fn(() => new Promise((resolve) => { answer = resolve; })));
    const first = notifyServerLogout(session('session-one'));
    localStorage.setItem(PENDING_SIGN_OUT_KEY, 'session-two');
    answer({ ok: true, status: 200 });
    await first;
    expect(localStorage.getItem(PENDING_SIGN_OUT_KEY)).toBe('session-two');
  });

  it('also remembers a login the app dropped after a 401', () => {
    vi.stubGlobal('location', { pathname: '/admin/login', search: '', hash: '', href: '' });
    const token = session('session-one');
    localStorage.setItem('waves_admin_token', token);
    handleAdminUnauthorized(token);
    expect(localStorage.getItem('waves_admin_token')).toBeNull();
    expect(localStorage.getItem(PENDING_SIGN_OUT_KEY)).toBe('session-one');
  });
});
