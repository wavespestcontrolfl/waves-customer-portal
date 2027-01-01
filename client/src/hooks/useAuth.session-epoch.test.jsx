// @vitest-environment jsdom
// Session-epoch guards: async auth responses that started under a previous
// session identity must be DISCARDED, not applied. Regressions covered:
// (1) a delayed /auth/select-property response re-writing tokens after Sign
// out (walking a signed-out user back into the portal), and (2) a slow
// /auth/me last-response-wins painting a previous property's identity over
// the one the current token authenticates.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider, useAuth } from './useAuth';
import { clearNativeBadge } from '../native/nativeBadge';
import { deactivateNativePushToken } from '../native/nativePush';

vi.mock('../native/nativeBadge', () => ({ clearNativeBadge: vi.fn() }));

vi.mock('../utils/api', () => ({
  default: {
    token: null,
    refreshToken: null,
    sendCode: vi.fn(),
    verifyCode: vi.fn(),
    getMe: vi.fn(),
    startHomeOpening: vi.fn(),
    getAuthProperties: vi.fn(async () => ({ properties: [] })),
    // Like the real client, publish the new access token to storage too.
    setTokens: vi.fn(function setTokens(token, refreshToken) {
      this.token = token;
      this.refreshToken = refreshToken;
      localStorage.setItem('waves_token', token);
    }),
    adoptTokens: vi.fn(function adoptTokens(token, refreshToken) {
      this.token = token;
      this.refreshToken = refreshToken;
    }),
    clearTokens: vi.fn(function clearTokens() {
      this.token = null;
      this.refreshToken = null;
    }),
    selectAuthProperty: vi.fn(),
    request: vi.fn(async () => ({ success: true })),
  },
}));

vi.mock('../native/nativePush', () => ({
  deactivateNativePushToken: vi.fn(async () => {}),
  flushNativePushToken: vi.fn(async () => {}),
  repostNativePushToken: vi.fn(async () => {}),
}));

import api from '../utils/api';

let authApi;
function Probe() {
  authApi = useAuth();
  return (
    <>
      <div data-testid="customer-id">{authApi.customer?.id || ''}</div>
      <div data-testid="authed">{String(authApi.isAuthenticated)}</div>
      <div data-testid="properties-error">{authApi.propertiesError || ''}</div>
    </>
  );
}

function stubLocalStorage(store = {}) {
  vi.stubGlobal('localStorage', {
    getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; },
  });
}

function deferred() {
  let resolve; let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  api.token = null;
  api.refreshToken = null;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('session epoch guards', () => {
  it.each(['launch', 'refresh'])('clears a confirmed cancelled account badge on %s', async phase => {
    stubLocalStorage({ waves_token: 'fixture-token' });
    api.getMe.mockResolvedValueOnce({ id: 'fixture-customer', cancelled: phase === 'launch' });
    await act(async () => { render(<AuthProvider><Probe /></AuthProvider>); });
    if (phase === 'refresh') {
      expect(clearNativeBadge).not.toHaveBeenCalled();
      api.getMe.mockResolvedValueOnce({ id: 'fixture-customer', cancelled: true });
      await act(async () => { await authApi.refreshCustomer(); });
    }
    expect(clearNativeBadge).toHaveBeenCalledTimes(1);
    expect(authApi.customer.cancelled).toBe(true);
  });

  it('a contact login flushes the device token like a holder (the subscribe route re-stamps the device to the contact)', async () => {
    const { flushNativePushToken } = await import('../native/nativePush');
    stubLocalStorage({ waves_token: 'fixture-token' });
    api.getMe.mockResolvedValueOnce({ id: 'fixture-customer', actor: { kind: 'contact', slot: 1 } });
    await act(async () => { render(<AuthProvider><Probe /></AuthProvider>); });
    expect(flushNativePushToken).toHaveBeenCalledTimes(1);
    expect(deactivateNativePushToken).not.toHaveBeenCalled();
  });

  it('clears the badge before waiting for native sign-out cleanup', async () => {
    stubLocalStorage({ waves_token: 'fixture-token', waves_refresh_token: 'fixture-refresh' });
    api.getMe.mockResolvedValueOnce({ id: 'fixture-customer' });
    await act(async () => { render(<AuthProvider><Probe /></AuthProvider>); });
    const release = deferred();
    deactivateNativePushToken.mockReturnValueOnce(release.promise);
    await act(async () => { authApi.logout(); });
    expect(clearNativeBadge).toHaveBeenCalledTimes(1);
    expect(api.clearTokens).not.toHaveBeenCalled();
    await act(async () => { release.resolve(); });
    expect(api.clearTokens).toHaveBeenCalledTimes(1);
  });

  it('publishes a new epoch immediately for a same-customer family adoption but not token rotation', async () => {
    const b64u = (o) => btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const tokenFor = (sessionId, suffix) => `${b64u({ alg: 'none' })}.${b64u({ customerId: 'cust-a', sessionId })}.${suffix}`;
    const original = tokenFor('session-a', 'original');
    stubLocalStorage({ waves_token: original });
    api.getMe.mockResolvedValueOnce({ id: 'cust-a' });
    await act(async () => { render(<AuthProvider><Probe /></AuthProvider>); });
    const epoch = authApi.sessionEpoch;
    api.getMe.mockImplementation(() => new Promise(() => {}));
    await act(async () => {
      localStorage.setItem('waves_token', tokenFor('session-a', 'rotated'));
      window.dispatchEvent(new StorageEvent('storage', { key: 'waves_token' }));
    });
    expect(authApi.sessionEpoch).toBe(epoch);
    await act(async () => {
      localStorage.setItem('waves_token', tokenFor('session-b', 'new-login'));
      window.dispatchEvent(new StorageEvent('storage', { key: 'waves_token' }));
    });
    expect(authApi.sessionEpoch).toBe(epoch + 1);
    expect(authApi.customer.id).toBe('cust-a');
  });

  it('discards a property-switch response that lands after Sign out', async () => {
    stubLocalStorage({ waves_token: 'tok-a', waves_refresh_token: 'ref-a' });
    api.getMe.mockResolvedValueOnce({ id: 'cust-a' });
    await act(async () => { render(<AuthProvider><Probe /></AuthProvider>); });
    expect(screen.getByTestId('customer-id').textContent).toBe('cust-a');

    const slowSwitch = deferred();
    api.selectAuthProperty.mockReturnValueOnce(slowSwitch.promise);

    let switchResult;
    await act(async () => {
      const pending = authApi.switchProperty('cust-b');
      // Sign out while the switch response is still in flight...
      authApi.logout();
      // ...then the delayed response arrives with fresh-looking tokens.
      slowSwitch.resolve({ token: 'tok-b', refreshToken: 'ref-b', properties: [] });
      switchResult = await pending;
    });

    expect(switchResult).toBe(false);
    // The zombie tokens must never be adopted and the portal must stay
    // signed out.
    expect(api.setTokens).not.toHaveBeenCalledWith('tok-b', 'ref-b');
    expect(screen.getByTestId('authed').textContent).toBe('false');
    expect(screen.getByTestId('customer-id').textContent).toBe('');
  });

  it('discards a slow /auth/me response from before a property switch', async () => {
    stubLocalStorage({ waves_token: 'tok-a', waves_refresh_token: 'ref-a' });
    const slowMe = deferred();
    // Mount-time load under property A stalls...
    api.getMe.mockReturnValueOnce(slowMe.promise);
    await act(async () => { render(<AuthProvider><Probe /></AuthProvider>); });

    // ...the customer switches to property B, which loads fast...
    api.selectAuthProperty.mockResolvedValueOnce({ token: 'tok-b', refreshToken: 'ref-b', properties: [] });
    api.getMe.mockResolvedValueOnce({ id: 'cust-b' });
    await act(async () => { await authApi.switchProperty('cust-b'); });
    expect(screen.getByTestId('customer-id').textContent).toBe('cust-b');

    // ...and the stalled property-A response finally lands. Last-response-
    // wins would repaint identity A while every request authenticates as B.
    await act(async () => { slowMe.resolve({ id: 'cust-a', cancelled: true }); });
    expect(screen.getByTestId('customer-id').textContent).toBe('cust-b');
    expect(clearNativeBadge).not.toHaveBeenCalled();
  });

  it('does NOT supersede an in-flight switch on a same-customer token rotation from another tab', async () => {
    const b64u = (o) => btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const tokenFor = (customerId, nonce) => `${b64u({ alg: 'none' })}.${b64u({ customerId, nonce })}.x`;
    const tokA1 = tokenFor('cust-a', 1);
    const tokA2 = tokenFor('cust-a', 2);
    const store = { waves_token: tokA1, waves_refresh_token: 'ref-a' };
    stubLocalStorage(store);
    api.getMe.mockResolvedValueOnce({ id: 'cust-a' });
    await act(async () => { render(<AuthProvider><Probe /></AuthProvider>); });

    const slowSwitch = deferred();
    api.selectAuthProperty.mockReturnValueOnce(slowSwitch.promise);
    api.getMe.mockResolvedValue({ id: 'cust-b' });

    let switchResult;
    await act(async () => {
      const pending = authApi.switchProperty('cust-b');
      // Another tab rotates the SAME customer's access token mid-switch —
      // identity unchanged, so this must not invalidate the switch.
      store.waves_token = tokA2;
      window.dispatchEvent(new StorageEvent('storage', { key: 'waves_token', newValue: tokA2 }));
      slowSwitch.resolve({ token: 'tok-b', refreshToken: 'ref-b', properties: [] });
      switchResult = await pending;
    });

    expect(switchResult).toBe(true);
    expect(api.setTokens).toHaveBeenCalledWith('tok-b', 'ref-b');
    expect(screen.getByTestId('customer-id').textContent).toBe('cust-b');
  });

  it('does NOT supersede on a legacy token\'s sessionId-upgrading refresh from another tab', async () => {
    const b64u = (o) => btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const legacyTok = `${b64u({ alg: 'none' })}.${b64u({ customerId: 'cust-a' })}.x`;
    const upgradedTok = `${b64u({ alg: 'none' })}.${b64u({ customerId: 'cust-a', sessionId: 'sess-9' })}.x`;
    const store = { waves_token: legacyTok, waves_refresh_token: 'ref-a' };
    stubLocalStorage(store);
    api.getMe.mockResolvedValueOnce({ id: 'cust-a' });
    await act(async () => { render(<AuthProvider><Probe /></AuthProvider>); });

    const slowSwitch = deferred();
    api.selectAuthProperty.mockReturnValueOnce(slowSwitch.promise);
    api.getMe.mockResolvedValue({ id: 'cust-b' });

    let switchResult;
    await act(async () => {
      const pending = authApi.switchProperty('cust-b');
      // Another tab's routine refresh upgrades the legacy token into a
      // durable session family — same session, not a new login.
      store.waves_token = upgradedTok;
      window.dispatchEvent(new StorageEvent('storage', { key: 'waves_token', newValue: upgradedTok }));
      slowSwitch.resolve({ token: 'tok-b', refreshToken: 'ref-b', properties: [] });
      switchResult = await pending;
    });

    expect(switchResult).toBe(true);
    expect(api.setTokens).toHaveBeenCalledWith('tok-b', 'ref-b');
    expect(screen.getByTestId('customer-id').textContent).toBe('cust-b');
  });

  it('DOES supersede when an incoming sessionId-less token replaces a durable session', async () => {
    const b64u = (o) => btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const durableTok = `${b64u({ alg: 'none' })}.${b64u({ customerId: 'cust-a', sessionId: 'sess-1' })}.x`;
    const incomingLegacyTok = `${b64u({ alg: 'none' })}.${b64u({ customerId: 'cust-a' })}.x`;
    const store = { waves_token: durableTok, waves_refresh_token: 'ref-a' };
    stubLocalStorage(store);
    api.getMe.mockResolvedValueOnce({ id: 'cust-a' });
    await act(async () => { render(<AuthProvider><Probe /></AuthProvider>); });

    const slowSwitch = deferred();
    api.selectAuthProperty.mockReturnValueOnce(slowSwitch.promise);
    api.getMe.mockResolvedValue({ id: 'cust-a' });

    let switchResult;
    await act(async () => {
      const pending = authApi.switchProperty('cust-b');
      // Only the OLD side wildcards (api.js asymmetry): a sessionId-less
      // replacement of a durable session is a DIFFERENT family.
      store.waves_token = incomingLegacyTok;
      window.dispatchEvent(new StorageEvent('storage', { key: 'waves_token', newValue: incomingLegacyTok }));
      slowSwitch.resolve({ token: 'tok-b', refreshToken: 'ref-b', properties: [] });
      switchResult = await pending;
    });

    expect(switchResult).toBe(false);
    expect(api.setTokens).not.toHaveBeenCalledWith('tok-b', 'ref-b');
  });

  it('bumps the epoch on an auth rejection so concurrent flows are discarded', async () => {
    stubLocalStorage({ waves_token: 'tok-a', waves_refresh_token: 'ref-a' });
    const slowMe = deferred();
    api.getMe.mockReturnValueOnce(slowMe.promise);
    await act(async () => { render(<AuthProvider><Probe /></AuthProvider>); });

    const slowSwitch = deferred();
    api.selectAuthProperty.mockReturnValueOnce(slowSwitch.promise);

    let switchResult;
    await act(async () => {
      const pending = authApi.switchProperty('cust-b');
      // The mount-time /auth/me rejects the session outright...
      const authErr = new Error('Invalid token');
      authErr.status = 401;
      slowMe.reject(authErr);
      await Promise.resolve();
      // ...so the switch response arriving afterwards must be discarded,
      // not adopted over the sign-out.
      slowSwitch.resolve({ token: 'tok-b', refreshToken: 'ref-b', properties: [] });
      switchResult = await pending;
    });

    expect(switchResult).toBe(false);
    expect(api.setTokens).not.toHaveBeenCalledWith('tok-b', 'ref-b');
    expect(screen.getByTestId('authed').textContent).toBe('false');
  });

  it('DOES supersede on a same-customer NEW-session login from another tab (family change)', async () => {
    const b64u = (o) => btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const tokenFor = (customerId, sessionId) => `${b64u({ alg: 'none' })}.${b64u({ customerId, sessionId })}.x`;
    const tokOldSession = tokenFor('cust-a', 'sess-1');
    const tokNewSession = tokenFor('cust-a', 'sess-2');
    const store = { waves_token: tokOldSession, waves_refresh_token: 'ref-a' };
    stubLocalStorage(store);
    const slowMe = deferred();
    // Mount-time load under the OLD session stalls...
    api.getMe.mockReturnValueOnce(slowMe.promise);
    await act(async () => { render(<AuthProvider><Probe /></AuthProvider>); });

    // ...another tab completes a FRESH code login for the same customer
    // (new session family)...
    api.getMe.mockResolvedValue({ id: 'cust-a' });
    await act(async () => {
      store.waves_token = tokNewSession;
      window.dispatchEvent(new StorageEvent('storage', { key: 'waves_token', newValue: tokNewSession }));
    });

    // ...and the OLD session's stalled /auth/me finally fails 401. It must
    // not clear the newly adopted family's credentials.
    const staleAuthErr = new Error('Invalid token');
    staleAuthErr.status = 401;
    await act(async () => { slowMe.reject(staleAuthErr); });

    expect(api.clearTokens).not.toHaveBeenCalled();
    expect(screen.getByTestId('customer-id').textContent).toBe('cust-a');
  });

  it('a CONTACT token for the same row adopted from another tab clears the holder\'s rendered state before the contact projection loads (codex #6363 r16 P1)', async () => {
    const b64u = (o) => btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const tokenFor = (payload) => `${b64u({ alg: 'none' })}.${b64u(payload)}.x`;
    const holderTok = tokenFor({ customerId: 'cust-a', sessionId: 'sess-1' });
    const contactTok = tokenFor({ customerId: 'cust-a', sessionId: 'sess-2', contactKey: '9415550202' });
    const store = { waves_token: holderTok, waves_refresh_token: 'ref-a' };
    stubLocalStorage(store);
    api.getMe.mockResolvedValueOnce({ id: 'cust-a', firstName: 'Pat', monthlyRate: 120 });
    await act(async () => { render(<AuthProvider><Probe /></AuthProvider>); });
    expect(screen.getByTestId('customer-id').textContent).toBe('cust-a');

    // Another tab signs the on-location contact in on the same customer row;
    // its /auth/me is slow. The holder's customer must not stay on screen.
    const slowMe = deferred();
    api.getMe.mockReturnValueOnce(slowMe.promise);
    await act(async () => {
      store.waves_token = contactTok;
      window.dispatchEvent(new StorageEvent('storage', { key: 'waves_token', newValue: contactTok }));
    });
    expect(api.adoptTokens).toHaveBeenLastCalledWith(contactTok, 'ref-a');
    expect(screen.getByTestId('customer-id').textContent).toBe('');
    expect(screen.getByTestId('authed').textContent).toBe('false');

    await act(async () => { slowMe.resolve({ id: 'cust-a', actor: { kind: 'contact', slot: 1 }, firstName: 'Sam' }); });
    expect(screen.getByTestId('customer-id').textContent).toBe('cust-a');
    expect(authApi.customer.actor.kind).toBe('contact');
    expect(authApi.customer.monthlyRate).toBeUndefined();
  });

  it('discards a stale properties-fetch FAILURE from before a property switch', async () => {
    stubLocalStorage({ waves_token: 'tok-a', waves_refresh_token: 'ref-a' });
    const slowProps = deferred();
    api.getMe.mockResolvedValueOnce({ id: 'cust-a' });
    // Mount-time secondary properties fetch stalls...
    api.getAuthProperties.mockReturnValueOnce(slowProps.promise);
    await act(async () => { render(<AuthProvider><Probe /></AuthProvider>); });

    // ...the customer switches property (new epoch, fresh load succeeds)...
    api.selectAuthProperty.mockResolvedValueOnce({ token: 'tok-b', refreshToken: 'ref-b', properties: [] });
    api.getMe.mockResolvedValue({ id: 'cust-b' });
    await act(async () => { await authApi.switchProperty('cust-b'); });
    expect(screen.getByTestId('customer-id').textContent).toBe('cust-b');

    // ...and the DEAD session's properties fetch finally rejects. It must
    // not surface an error (or drop the checking state) for the new session.
    await act(async () => { slowProps.reject(new Error('network down')); });
    expect(screen.getByTestId('properties-error').textContent).toBe('');
    expect(screen.getByTestId('customer-id').textContent).toBe('cust-b');
  });

  it('ignores a stale 401 from a replaced token instead of clearing the new session', async () => {
    stubLocalStorage({ waves_token: 'tok-a', waves_refresh_token: 'ref-a' });
    const slowMe = deferred();
    api.getMe.mockReturnValueOnce(slowMe.promise);
    await act(async () => { render(<AuthProvider><Probe /></AuthProvider>); });

    api.selectAuthProperty.mockResolvedValueOnce({ token: 'tok-b', refreshToken: 'ref-b', properties: [] });
    api.getMe.mockResolvedValueOnce({ id: 'cust-b' });
    await act(async () => { await authApi.switchProperty('cust-b'); });

    const staleAuthErr = new Error('Invalid token');
    staleAuthErr.status = 401;
    await act(async () => { slowMe.reject(staleAuthErr); });

    expect(api.clearTokens).not.toHaveBeenCalled();
    expect(screen.getByTestId('customer-id').textContent).toBe('cust-b');
  });
});
