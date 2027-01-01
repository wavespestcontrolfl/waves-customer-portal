// @vitest-environment jsdom
// Saved home screen (owner 2026-11-25): a launch with a saved login paints the
// last saved account at once (no money), then /auth/me replaces it. Pins the
// adopt / replace / keep / delete rules and every path that deletes it.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider, useAuth } from './useAuth';
import { HOME_READS_KEY, HOME_SNAPSHOT_KEY, HOME_STORE_MAX_AGE_MS, homeIdentityKey, readHomeSnapshot, writeHomeRead, writeHomeSnapshot } from '../lib/homeSnapshot';

vi.mock('../native/nativeBadge', () => ({ clearNativeBadge: vi.fn() }));
vi.mock('../native/visitCard', () => ({ endVisitCards: vi.fn() }));
vi.mock('../native/nativePush', () => ({
  deactivateNativePushToken: vi.fn(async () => {}),
  flushNativePushToken: vi.fn(async () => {}),
  repostNativePushToken: vi.fn(async () => {}),
}));
vi.mock('../utils/api', () => ({
  default: {
    token: null,
    refreshToken: null,
    getMe: vi.fn(),
    startHomeOpening: vi.fn(),
    getAuthProperties: vi.fn(),
    selectAuthProperty: vi.fn(),
    verifyCode: vi.fn(),
    setTokens: vi.fn(function setTokens(token, refreshToken) { this.token = token; this.refreshToken = refreshToken; localStorage.setItem('waves_token', token); }),
    adoptTokens: vi.fn(function adoptTokens(token, refreshToken) { this.token = token; this.refreshToken = refreshToken; }),
    clearTokens: vi.fn(function clearTokens() { this.token = null; this.refreshToken = null; localStorage.removeItem('waves_token'); }),
    request: vi.fn(async () => ({ success: true })),
  },
}));

import api from '../utils/api';

const b64u = (o) => btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const makeToken = (claims, tail = 'sig') => `${b64u({ alg: 'none' })}.${b64u(claims)}.${tail}`;
const TOKEN = makeToken({ customerId: 'cust-1', sessionId: 'fam-1' });

const FRESH_ME = {
  id: 'cust-1', firstName: 'Pat', lastName: 'Fresh', tier: 'Silver', actor: { kind: 'holder' },
  monthlyRate: 89, accountCredit: 45, autoApplyAccountCredit: true, credits: [{ amount: 25 }], annualPrepay: null,
  cancelled: false, propertyScope: { enabled: false },
};
const PROPS = {
  scope: 'saved',
  properties: [{ key: 'cust-1:p1', customerId: 'cust-1', propertyId: 'p1', isPrimaryProperty: true, isPrimaryProfile: true, profileLabel: 'Primary', address: { line1: '1 Test Way' } }],
  selected: { key: 'cust-1:p1', customerId: 'cust-1', propertyId: 'p1' },
};

let authApi;
function Probe() {
  authApi = useAuth();
  return (
    <>
      <div data-testid="name">{authApi.customer ? `${authApi.customer.firstName} ${authApi.customer.lastName}` : ''}</div>
      <div data-testid="saved">{String(authApi.customerSaved)}</div>
      <div data-testid="loading">{String(authApi.loading)}</div>
      <div data-testid="rate">{String(authApi.customer?.monthlyRate)}</div>
      <div data-testid="selected">{authApi.selectedProperty?.key || ''}</div>
    </>
  );
}
const mount = async () => { await act(async () => { render(<AuthProvider><Probe /></AuthProvider>); }); };
const savedSnapshot = () => localStorage.getItem(HOME_SNAPSHOT_KEY);
const seedSnapshot = (token = TOKEN, me = { ...FRESH_ME, lastName: 'Saved' }) => {
  localStorage.setItem('waves_token', token);
  return writeHomeSnapshot({ token, requestIdentity: homeIdentityKey(token), me, propertyPayload: PROPS });
};
const pendingForever = () => api.getMe.mockImplementation(() => new Promise(() => {}));
const text = (id) => screen.getByTestId(id).textContent;

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  localStorage.clear();
  api.token = null;
  api.refreshToken = null;
  api.getMe.mockReset();
  api.getAuthProperties.mockReset().mockResolvedValue(PROPS);
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.clearAllMocks(); });

describe('one request opens Home', () => {
  afterEach(() => window.history.replaceState(null, '', '/'));
  const opened = async (address, token = TOKEN) => {
    window.history.replaceState(null, '', address);
    if (token) localStorage.setItem('waves_token', token);
    pendingForever();
    await mount();
    return api.startHomeOpening.mock.calls.filter(([screen]) => screen).length;
  };
  it('opens Billing with its own reads', async () => {
    expect(await opened('/?tab=billing')).toBe(1);
    expect(api.startHomeOpening).toHaveBeenCalledWith('billing');
  });
  it('starts before the account is read', async () => {
    expect(await opened('/')).toBe(1);
    expect(api.startHomeOpening.mock.invocationCallOrder[0]).toBeLessThan(api.getMe.mock.invocationCallOrder[0]);
  });
  it.each([
    ['a tab that asks for its own data', '/?tab=refer', TOKEN],
    ['a contact of the account, who sees less', '/', makeToken({ customerId: 'cust-1', sessionId: 'fam-1', contactKey: '9415550100' })],
    ['nobody signed in', '/', null],
  ])('does not start for %s', async (_who, address, token) => {
    expect(await opened(address, token)).toBe(0);
  });
});

describe('saved home screen at launch', () => {
  it('paints the saved account at once with no money, then replaces it with the fresh account', async () => {
    seedSnapshot();
    localStorage.setItem('waves_token', TOKEN);
    let release;
    api.getMe.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    await mount();
    expect(text('name')).toBe('Pat Saved');
    expect(text('saved')).toBe('true');
    expect(text('loading')).toBe('false');
    expect(authApi.isAuthenticated).toBe(true);
    expect(text('rate')).toBe('undefined');
    expect(authApi.customer.accountCredit).toBeUndefined();
    expect(authApi.customer.annualPrepay).toBeUndefined();
    expect(text('selected')).toBe('cust-1:p1');
    expect(authApi.properties).toHaveLength(1);
    await act(async () => { release(FRESH_ME); });
    expect(text('name')).toBe('Pat Fresh');
    expect(text('saved')).toBe('false');
    expect(text('rate')).toBe('89');
  });

  it('a successful load writes the snapshot without money', async () => {
    localStorage.setItem('waves_token', TOKEN);
    api.getMe.mockResolvedValue(FRESH_ME);
    await mount();
    const raw = savedSnapshot();
    expect(raw).toContain('Fresh');
    for (const word of ['monthlyRate', 'accountCredit', 'autoApplyAccountCredit', 'credits', 'annualPrepay']) expect(raw).not.toContain(word);
  });

  it.each([
    ['another customer', () => makeToken({ customerId: 'cust-2', sessionId: 'fam-1' })],
    ['a new login (another session family)', () => makeToken({ customerId: 'cust-1', sessionId: 'fam-2' })],
    ['another property', () => makeToken({ customerId: 'cust-1', sessionId: 'fam-1', propertyId: 'p2' })],
    ['a contact session', () => makeToken({ customerId: 'cust-1', sessionId: 'fam-1', contactKey: '9415550000' })],
    ['a token with no session family', () => makeToken({ customerId: 'cust-1' })],
  ])('never adopts a snapshot saved for %s', async (_label, tokenFor) => {
    seedSnapshot();
    localStorage.setItem('waves_token', tokenFor());
    pendingForever();
    await mount();
    expect(text('name')).toBe('');
    expect(text('saved')).toBe('false');
    expect(text('loading')).toBe('true');
  });

  it('never adopts an expired or wrong-version snapshot, and deletes it', async () => {
    seedSnapshot();
    const entry = JSON.parse(savedSnapshot());
    localStorage.setItem(HOME_SNAPSHOT_KEY, JSON.stringify({ ...entry, savedAt: Date.now() - HOME_STORE_MAX_AGE_MS - 5000 }));
    localStorage.setItem('waves_token', TOKEN);
    pendingForever();
    await mount();
    expect(text('saved')).toBe('false');
    expect(savedSnapshot()).toBeNull();
    cleanup();
    localStorage.setItem(HOME_SNAPSHOT_KEY, JSON.stringify({ ...entry, v: 99 }));
    await mount();
    expect(text('saved')).toBe('false');
    expect(savedSnapshot()).toBeNull();
  });

  it('never adopts a cancelled-account snapshot', async () => {
    seedSnapshot();
    const entry = JSON.parse(savedSnapshot());
    localStorage.setItem(HOME_SNAPSHOT_KEY, JSON.stringify({ ...entry, customer: { ...entry.customer, cancelled: true } }));
    localStorage.setItem('waves_token', TOKEN);
    pendingForever();
    await mount();
    expect(text('saved')).toBe('false');
  });

  it('a 401 deletes the snapshot and signs out', async () => {
    seedSnapshot();
    localStorage.setItem('waves_token', TOKEN);
    api.getMe.mockRejectedValue(Object.assign(new Error('expired'), { status: 401 }));
    await mount();
    expect(api.clearTokens).toHaveBeenCalled();
    expect(savedSnapshot()).toBeNull();
    expect(text('name')).toBe('');
    expect(text('saved')).toBe('false');
    expect(authApi.isAuthenticated).toBe(false);
  });

  it('a 403 deletes the snapshot on its own, even when the token helper does nothing', async () => {
    seedSnapshot();
    localStorage.setItem('waves_token', TOKEN);
    api.clearTokens.mockImplementationOnce(() => {});
    api.getMe.mockRejectedValue(Object.assign(new Error('forbidden'), { status: 403 }));
    await mount();
    expect(savedSnapshot()).toBeNull();
    expect(text('saved')).toBe('false');
  });

  it('a transient failure keeps the saved screen, keeps the snapshot and retries', async () => {
    vi.useFakeTimers();
    seedSnapshot();
    localStorage.setItem('waves_token', TOKEN);
    api.getMe.mockRejectedValueOnce(new Error('network down')).mockResolvedValueOnce(FRESH_ME);
    await mount();
    expect(text('name')).toBe('Pat Saved');
    expect(text('saved')).toBe('true');
    expect(text('loading')).toBe('false');
    expect(savedSnapshot()).not.toBeNull();
    expect(api.clearTokens).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
    expect(api.getMe).toHaveBeenCalledTimes(2);
    expect(text('name')).toBe('Pat Fresh');
    expect(text('saved')).toBe('false');
  });

  it('a fresh cancelled account deletes the saved snapshot', async () => {
    seedSnapshot();
    localStorage.setItem('waves_token', TOKEN);
    api.getMe.mockResolvedValue({ ...FRESH_ME, cancelled: true });
    await mount();
    expect(savedSnapshot()).toBeNull();
    expect(text('saved')).toBe('false');
  });

  it('logout deletes the snapshot at once, before the native cleanup finishes', async () => {
    seedSnapshot();
    localStorage.setItem('waves_token', TOKEN);
    pendingForever();
    await mount();
    const { deactivateNativePushToken } = await import('../native/nativePush');
    let release;
    deactivateNativePushToken.mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
    await act(async () => { authApi.logout(); });
    expect(api.clearTokens).not.toHaveBeenCalled();
    expect(savedSnapshot()).toBeNull();
    expect(text('saved')).toBe('false');
    expect(text('name')).toBe('');
    await act(async () => { release(); });
  });

  it('another tab signing out deletes it and ends the saved screen', async () => {
    seedSnapshot();
    localStorage.setItem('waves_token', TOKEN);
    pendingForever();
    await mount();
    expect(text('saved')).toBe('true');
    await act(async () => {
      localStorage.removeItem('waves_token');
      window.dispatchEvent(new StorageEvent('storage', { key: 'waves_token' }));
    });
    expect(savedSnapshot()).toBeNull();
    expect(text('saved')).toBe('false');
    expect(text('name')).toBe('');
  });

  it('another tab adopting a different property deletes it and clears the screen', async () => {
    seedSnapshot();
    localStorage.setItem('waves_token', TOKEN);
    pendingForever();
    await mount();
    await act(async () => {
      localStorage.setItem('waves_token', makeToken({ customerId: 'cust-1', sessionId: 'fam-1', propertyId: 'p2' }));
      window.dispatchEvent(new StorageEvent('storage', { key: 'waves_token' }));
    });
    expect(savedSnapshot()).toBeNull();
    expect(text('saved')).toBe('false');
    expect(text('name')).toBe('');
  });

  it('another tab rotating the same session keeps the saved screen', async () => {
    seedSnapshot();
    localStorage.setItem('waves_token', TOKEN);
    pendingForever();
    await mount();
    await act(async () => {
      localStorage.setItem('waves_token', makeToken({ customerId: 'cust-1', sessionId: 'fam-1' }, 'rotated'));
      window.dispatchEvent(new StorageEvent('storage', { key: 'waves_token' }));
    });
    expect(savedSnapshot()).not.toBeNull();
    expect(text('saved')).toBe('true');
  });

  it('a property switch deletes the snapshot and drops the saved screen', async () => {
    seedSnapshot();
    localStorage.setItem('waves_token', TOKEN);
    pendingForever();
    await mount();
    api.selectAuthProperty.mockResolvedValue({
      token: makeToken({ customerId: 'cust-1', sessionId: 'fam-1', propertyId: 'p2' }),
      refreshToken: 'r',
      selected: { customerId: 'cust-1', propertyId: 'p2' },
    });
    await act(async () => { void authApi.switchProperty({ customerId: 'cust-1', propertyId: 'p2' }); });
    expect(savedSnapshot()).toBeNull();
    expect(text('saved')).toBe('false');
  });

  it('a load that was in flight when the identity changed paints nothing over the new identity', async () => {
    seedSnapshot();
    localStorage.setItem('waves_token', TOKEN);
    let release;
    api.getMe.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    await mount();
    pendingForever();
    await act(async () => {
      localStorage.setItem('waves_token', makeToken({ customerId: 'cust-2', sessionId: 'fam-5' }));
      window.dispatchEvent(new StorageEvent('storage', { key: 'waves_token' }));
    });
    await act(async () => { release(FRESH_ME); });
    expect(text('name')).toBe('');
    expect(savedSnapshot()).toBeNull();
  });

  it('a profile that answers after another login took the token saves nothing under the new identity', async () => {
    localStorage.setItem('waves_token', TOKEN);
    let release;
    api.getMe.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    await mount();
    // A token refresh adopted another tab's new login; no storage event reached the handler.
    const other = makeToken({ customerId: 'cust-1', sessionId: 'fam-7' });
    localStorage.setItem('waves_token', other);
    api.token = other;
    await act(async () => { release({ ...FRESH_ME, firstName: 'Customer', lastName: 'A' }); });
    expect(savedSnapshot()).toBeNull();
  });

  it('a same-customer new session family drops the saved screen and waits, even when the new load stalls', async () => {
    seedSnapshot();
    localStorage.setItem('waves_token', TOKEN);
    pendingForever();
    await mount();
    expect(text('saved')).toBe('true');
    await act(async () => {
      localStorage.setItem('waves_token', makeToken({ customerId: 'cust-1', sessionId: 'fam-2' }));
      window.dispatchEvent(new StorageEvent('storage', { key: 'waves_token' }));
    });
    expect(text('name')).toBe('');
    expect(text('saved')).toBe('false');
    expect(text('loading')).toBe('true');
    expect(authApi.properties).toHaveLength(0);
  });

  it('a fresh cancelled account also deletes the saved home reads', async () => {
    seedSnapshot();
    writeHomeRead(homeIdentityKey(TOKEN), 'cust-1:p1', 'next-visit', { next: null }, Date.now());
    expect(localStorage.getItem(HOME_READS_KEY)).not.toBeNull();
    api.getMe.mockResolvedValue({ ...FRESH_ME, cancelled: true });
    await mount();
    expect(localStorage.getItem(HOME_READS_KEY)).toBeNull();
    expect(savedSnapshot()).toBeNull();
  });

  it('a fresh contact account deletes the saved home reads too', async () => {
    seedSnapshot();
    writeHomeRead(homeIdentityKey(TOKEN), 'cust-1:p1', 'next-visit', { next: null }, Date.now());
    api.getMe.mockResolvedValue({ ...FRESH_ME, actor: { kind: 'contact', slot: 1 } });
    await mount();
    expect(localStorage.getItem(HOME_READS_KEY)).toBeNull();
  });

  it('a /auth/me answer for a replaced login never unlocks the saved screen, and loads again under the current login', async () => {
    seedSnapshot();
    localStorage.setItem('waves_token', TOKEN);
    let releaseOld;
    api.getMe.mockImplementationOnce(() => new Promise((resolve) => { releaseOld = resolve; }));
    await mount();
    expect(text('saved')).toBe('true');
    // A token refresh adopted another tab's login (a different customer) before any storage event.
    const other = makeToken({ customerId: 'cust-2', sessionId: 'fam-7' });
    localStorage.setItem('waves_token', other);
    api.token = other;
    api.getMe.mockImplementation(() => new Promise(() => {}));
    // The old login's property list would never answer: the profile alone must not be published.
    api.getAuthProperties.mockImplementation(() => new Promise(() => {}));
    await act(async () => { releaseOld({ ...FRESH_ME, lastName: 'OldLogin' }); });
    expect(text('name')).toBe('');
    expect(text('saved')).toBe('false');
    expect(text('loading')).toBe('true');
    expect(authApi.isAuthenticated).toBe(false);
    expect(api.getMe).toHaveBeenCalledTimes(2);
  });

  it('a property list that answers for a replaced login is discarded and the load restarts', async () => {
    localStorage.setItem('waves_token', TOKEN);
    let releaseList;
    api.getMe.mockResolvedValueOnce(FRESH_ME);
    api.getAuthProperties.mockImplementationOnce(() => new Promise((resolve) => { releaseList = resolve; }));
    await mount();
    expect(text('name')).toBe('Pat Fresh');
    const other = makeToken({ customerId: 'cust-1', sessionId: 'fam-8' });
    localStorage.setItem('waves_token', other);
    api.token = other;
    api.getMe.mockImplementation(() => new Promise(() => {}));
    await act(async () => { releaseList(PROPS); });
    expect(text('name')).toBe('');
    expect(text('loading')).toBe('true');
    expect(authApi.properties).toHaveLength(0);
    expect(savedSnapshot()).toBeNull();
  });

  it('a 401 for a replaced login does not sign out the current login', async () => {
    localStorage.setItem('waves_token', TOKEN);
    let rejectOld;
    api.getMe.mockImplementationOnce(() => new Promise((_, reject) => { rejectOld = reject; }));
    await mount();
    const other = makeToken({ customerId: 'cust-2', sessionId: 'fam-7' });
    localStorage.setItem('waves_token', other);
    api.token = other;
    api.getMe.mockImplementation(() => new Promise(() => {}));
    await act(async () => { rejectOld(Object.assign(new Error('expired'), { status: 401 })); });
    expect(api.clearTokens).not.toHaveBeenCalled();
    expect(api.getMe).toHaveBeenCalledTimes(2);
  });

  it('keeps the saved screen (and the held tabs) until the property list settles, on success or failure', async () => {
    seedSnapshot();
    let releaseList;
    api.getMe.mockResolvedValueOnce(FRESH_ME);
    api.getAuthProperties.mockImplementationOnce(() => new Promise((resolve) => { releaseList = resolve; }));
    await mount();
    expect(text('name')).toBe('Pat Fresh');
    expect(text('saved')).toBe('true');
    await act(async () => { releaseList(PROPS); });
    expect(text('saved')).toBe('false');
    cleanup();
    seedSnapshot();
    let rejectList;
    api.getMe.mockResolvedValueOnce(FRESH_ME);
    api.getAuthProperties.mockImplementationOnce(() => new Promise((_, reject) => { rejectList = reject; }));
    await mount();
    expect(text('saved')).toBe('true');
    await act(async () => { rejectList(new Error('offline')); });
    expect(text('saved')).toBe('false');
    expect(authApi.propertiesError).toBeTruthy();
  });

  it('a login published to storage by another tab (not yet adopted in memory) also discards the answer and adopts it', async () => {
    seedSnapshot();
    localStorage.setItem('waves_token', TOKEN);
    let releaseOld;
    api.getMe.mockImplementationOnce(() => new Promise((resolve) => { releaseOld = resolve; }));
    await mount();
    const other = makeToken({ customerId: 'cust-2', sessionId: 'fam-7' });
    localStorage.setItem('waves_token', other);
    api.getMe.mockImplementation(() => new Promise(() => {}));
    await act(async () => { releaseOld({ ...FRESH_ME, lastName: 'OldLogin' }); });
    expect(text('name')).toBe('');
    expect(text('saved')).toBe('false');
    expect(api.adoptTokens).toHaveBeenLastCalledWith(other, null);
    expect(api.getMe).toHaveBeenCalledTimes(2);
  });

  it('a property list FAILURE for a replaced login is discarded too: nothing is published, the load restarts', async () => {
    localStorage.setItem('waves_token', TOKEN);
    let rejectList;
    api.getMe.mockResolvedValueOnce(FRESH_ME);
    api.getAuthProperties.mockImplementationOnce(() => new Promise((_, reject) => { rejectList = reject; }));
    await mount();
    const other = makeToken({ customerId: 'cust-1', sessionId: 'fam-8' });
    localStorage.setItem('waves_token', other);
    api.token = other;
    api.getMe.mockImplementation(() => new Promise(() => {}));
    await act(async () => { rejectList(new Error('offline')); });
    expect(text('name')).toBe('');
    expect(text('loading')).toBe('true');
    expect(authApi.propertiesError).toBeNull();
    expect(api.getMe).toHaveBeenCalledTimes(2);
  });

  describe('holding the saved screen until the winning property read', () => {
    it('an older list read that loses to a reconnect read does not release the hold; the winner does', async () => {
      seedSnapshot();
      let releaseOlder;
      let releaseWinner;
      api.getMe.mockResolvedValueOnce(FRESH_ME);
      api.getAuthProperties
        .mockImplementationOnce(() => new Promise((resolve) => { releaseOlder = resolve; }))
        .mockImplementationOnce(() => new Promise((resolve) => { releaseWinner = resolve; }));
      await mount();
      expect(text('name')).toBe('Pat Fresh');
      await act(async () => { void authApi.refreshProperties(); });
      await act(async () => { releaseOlder(PROPS); });
      expect(text('saved')).toBe('true');
      await act(async () => { releaseWinner(PROPS); });
      expect(text('saved')).toBe('false');
    });

    it('a reconnect read that wins before the fresh /auth/me lands does not unlock the saved account', async () => {
      seedSnapshot();
      let releaseMe;
      api.getMe.mockImplementationOnce(() => new Promise((resolve) => { releaseMe = resolve; }));
      await mount();
      await act(async () => { await authApi.refreshProperties(); });
      expect(text('saved')).toBe('true');
      expect(text('name')).toBe('Pat Saved');
      await act(async () => { releaseMe(FRESH_ME); });
      expect(text('saved')).toBe('false');
      expect(text('name')).toBe('Pat Fresh');
    });

    it('a winning reconnect read that FAILS over a fresh /auth/me still releases the hold, with the /auth/me fallback', async () => {
      seedSnapshot();
      let releaseOlder;
      api.getMe.mockResolvedValueOnce({ ...FRESH_ME, propertyScope: { enabled: true, propertyId: 'p9' } });
      api.getAuthProperties
        .mockImplementationOnce(() => new Promise((resolve) => { releaseOlder = resolve; }))
        .mockRejectedValueOnce(new Error('offline'));
      await mount();
      await act(async () => { await authApi.refreshProperties(); });
      expect(text('saved')).toBe('false');
      expect(text('selected')).toBe('cust-1:p9');
      await act(async () => { releaseOlder(PROPS); });
      expect(text('selected')).toBe('cust-1:p9');
    });
  });

  it('a stored token that was removed (a sign-out in another tab, event not yet run) discards the answer and signs out', async () => {
    seedSnapshot();
    let releaseMe;
    api.getMe.mockImplementationOnce(() => new Promise((resolve) => { releaseMe = resolve; }));
    await mount();
    const { flushNativePushToken } = await import('../native/nativePush');
    flushNativePushToken.mockClear();
    localStorage.removeItem('waves_token');
    await act(async () => { releaseMe({ ...FRESH_ME, lastName: 'GoneLogin' }); });
    expect(text('name')).toBe('');
    expect(text('saved')).toBe('false');
    expect(text('loading')).toBe('false');
    expect(authApi.isAuthenticated).toBe(false);
    expect(api.clearTokens).toHaveBeenCalled();
    expect(savedSnapshot()).toBeNull();
    expect(flushNativePushToken).not.toHaveBeenCalled();
  });

  it.each([401, 403])('a %i from /auth/properties after /auth/me succeeded is a session denial: sign out and delete the saved screen', async (status) => {
    seedSnapshot();
    api.getMe.mockResolvedValueOnce(FRESH_ME);
    api.getAuthProperties.mockRejectedValueOnce(Object.assign(new Error('denied'), { status }));
    const { flushNativePushToken } = await import('../native/nativePush');
    flushNativePushToken.mockClear();
    await mount();
    expect(api.clearTokens).toHaveBeenCalled();
    expect(text('name')).toBe('');
    expect(text('saved')).toBe('false');
    expect(text('loading')).toBe('false');
    expect(authApi.isAuthenticated).toBe(false);
    expect(savedSnapshot()).toBeNull();
    expect(authApi.propertiesError).toBeNull();
    expect(flushNativePushToken).not.toHaveBeenCalled();
  });

  it('a transient /auth/properties failure still keeps the session (fallback, not sign-out)', async () => {
    seedSnapshot();
    api.getMe.mockResolvedValueOnce(FRESH_ME);
    api.getAuthProperties.mockRejectedValueOnce(new Error('offline'));
    await mount();
    expect(api.clearTokens).not.toHaveBeenCalled();
    expect(text('name')).toBe('Pat Fresh');
    expect(authApi.propertiesError).toBeTruthy();
  });

  describe.each([401, 403])('a %i from a reconnect / pull-to-refresh property read', (status) => {
    it('a winning read that is denied ends the session instead of releasing the saved hold', async () => {
      seedSnapshot();
      let releaseOlder;
      api.getMe.mockResolvedValueOnce(FRESH_ME);
      api.getAuthProperties
        .mockImplementationOnce(() => new Promise((resolve) => { releaseOlder = resolve; }))
        .mockRejectedValueOnce(Object.assign(new Error('denied'), { status }));
      await mount();
      expect(text('saved')).toBe('true');
      await act(async () => { await authApi.refreshProperties(); });
      expect(api.clearTokens).toHaveBeenCalled();
      expect(text('name')).toBe('');
      expect(text('saved')).toBe('false');
      expect(authApi.isAuthenticated).toBe(false);
      expect(savedSnapshot()).toBeNull();
      expect(authApi.propertiesError).toBeNull();
      // The older successful read must not bring the session back.
      await act(async () => { releaseOlder(PROPS); });
      expect(text('name')).toBe('');
      expect(authApi.isAuthenticated).toBe(false);
    });

    it('a denied read that a newer read has already replaced still ends the session', async () => {
      seedSnapshot();
      let rejectOlder;
      api.getMe.mockResolvedValueOnce(FRESH_ME);
      api.getAuthProperties
        .mockResolvedValueOnce(PROPS)
        .mockImplementationOnce(() => new Promise((_, reject) => { rejectOlder = reject; }))
        .mockImplementationOnce(() => new Promise(() => {}));
      await mount();
      await act(async () => { void authApi.refreshProperties(); });
      await act(async () => { void authApi.refreshProperties(); });
      await act(async () => { rejectOlder(Object.assign(new Error('denied'), { status })); });
      expect(api.clearTokens).toHaveBeenCalled();
      expect(text('name')).toBe('');
      expect(savedSnapshot()).toBeNull();
    });
  });

  describe('a reconnect / pull-to-refresh property read for a replaced login', () => {
    const start = async () => {
      localStorage.setItem('waves_token', TOKEN);
      api.getMe.mockResolvedValueOnce(FRESH_ME);
      api.getAuthProperties.mockResolvedValueOnce(PROPS);
      await mount();
    };
    // mode: 'both' (adopted into memory), 'storage' (published only), 'memory' (memory only).
    const swapLogin = (mode) => {
      // Another tab's login (same customer, new family) is published; no storage event has run yet.
      const other = makeToken({ customerId: 'cust-1', sessionId: 'fam-9' });
      if (mode !== 'memory') localStorage.setItem('waves_token', other);
      if (mode !== 'storage') api.token = other;
      return other;
    };

    it.each(['both', 'storage', 'memory'])('a denial for the old login does not clear the new login (%s)', async (mode) => {
      await start();
      let rejectOld;
      api.getAuthProperties.mockImplementationOnce(() => new Promise((_, reject) => { rejectOld = reject; }));
      await act(async () => { void authApi.refreshProperties(); });
      swapLogin(mode);
      const storedBefore = localStorage.getItem('waves_token');
      api.getMe.mockImplementation(() => new Promise(() => {}));
      await act(async () => { rejectOld(Object.assign(new Error('revoked'), { status: 401 })); });
      expect(api.clearTokens).not.toHaveBeenCalled();
      expect(localStorage.getItem('waves_token')).toBe(storedBefore);
      // The current login loads (again) instead of being signed out.
      expect(api.getMe).toHaveBeenCalledTimes(2);
      expect(text('loading')).toBe('true');
    });

    it('a denial for the CURRENT login still signs out', async () => {
      await start();
      api.getAuthProperties.mockRejectedValueOnce(Object.assign(new Error('revoked'), { status: 403 }));
      await act(async () => { await authApi.refreshProperties(); });
      expect(api.clearTokens).toHaveBeenCalled();
      expect(authApi.isAuthenticated).toBe(false);
    });

    it('a list for the old login is not adopted and a failure for it is not shown', async () => {
      await start();
      let releaseOld;
      api.getAuthProperties.mockImplementationOnce(() => new Promise((resolve) => { releaseOld = resolve; }));
      await act(async () => { void authApi.refreshProperties(); });
      swapLogin('both');
      api.getMe.mockImplementation(() => new Promise(() => {}));
      await act(async () => { releaseOld(PROPS); });
      expect(authApi.properties).toHaveLength(0);
      expect(text('name')).toBe('');
      expect(api.getMe).toHaveBeenCalledTimes(2);
    });
  });

  it('after the saved screen is reconciled, a transient refresh failure keeps the last successful selection', async () => {
    seedSnapshot();
    // /auth/me names house p9, but the list (the winner) selects p1.
    api.getMe.mockResolvedValueOnce({ ...FRESH_ME, propertyScope: { enabled: true, propertyId: 'p9' } });
    api.getAuthProperties.mockResolvedValueOnce(PROPS);
    await mount();
    expect(text('saved')).toBe('false');
    expect(text('selected')).toBe('cust-1:p1');
    api.getAuthProperties.mockRejectedValueOnce(new Error('offline'));
    await act(async () => { await authApi.refreshProperties(); });
    expect(text('selected')).toBe('cust-1:p1');
    expect(authApi.propertiesError).toBeTruthy();
  });

  it('a reconnect read that wins the reconciliation saves ITS list to the snapshot', async () => {
    seedSnapshot();
    let releaseOlder;
    api.getMe.mockResolvedValueOnce(FRESH_ME);
    const TWO = {
      scope: 'saved',
      properties: [
        ...PROPS.properties,
        { key: 'cust-1:p2', customerId: 'cust-1', propertyId: 'p2', isPrimaryProperty: false, isPrimaryProfile: false, profileLabel: 'Rental', address: { line1: '2 Test Way' } },
      ],
      selected: { key: 'cust-1:p2', customerId: 'cust-1', propertyId: 'p2' },
    };
    api.getAuthProperties
      .mockImplementationOnce(() => new Promise((resolve) => { releaseOlder = resolve; }))
      .mockResolvedValueOnce(TWO);
    await mount();
    await act(async () => { await authApi.refreshProperties(); });
    expect(text('saved')).toBe('false');
    const saved = readHomeSnapshot(TOKEN);
    expect(saved.properties.properties.map((p) => p.key)).toEqual(['cust-1:p1', 'cust-1:p2']);
    expect(saved.properties.selected.key).toBe('cust-1:p2');
    // The older read that lost must not rewrite it.
    await act(async () => { releaseOlder(PROPS); });
    expect(readHomeSnapshot(TOKEN).properties.properties).toHaveLength(2);
  });
});
