// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { isSameStaffSessionRenewal, notifyAdminTokenRefreshed, refreshAdminSession, subscribeAdminTokenRefresh } from '../lib/adminAuth';
import { registerInAppPush, releaseInAppPush } from './wavesAdminPush';

const device = 'ab'.repeat(32);
const signup = 'waves_admin_push_signup';
const post = vi.fn();
let cleanup;

function access(jti, technicianId = 'tech-1') {
  const payload = {
    type: 'access', technicianId, role: 'technician', tokenVersion: 1,
    exp: Math.floor(Date.now() / 1000) + 43200, jti, sid: 'sign-in',
  };
  return `test.${btoa(JSON.stringify(payload))}.sample`;
}

function answer(token) {
  const detail = { token, environment: 'production' };
  window.dispatchEvent(new CustomEvent('wavesadmin:pushtoken', { detail }));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true })));
  window.webkit = { messageHandlers: { wavesAdmin: { postMessage: post } } };
  localStorage.setItem('waves_admin_token', access('first'));
  localStorage.setItem(signup, JSON.stringify({ token: device, reg: 'existing-id' }));
  cleanup = registerInAppPush({ isSameStaffSessionRenewal, subscribeAdminTokenRefresh });
});

afterEach(async () => {
  cleanup();
  localStorage.clear();
  await vi.runAllTimersAsync();
  delete window.webkit;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  post.mockClear();
});

it('renews the same sign-up with the new session only when iOS replies', async () => {
  answer(device);
  await vi.advanceTimersByTimeAsync(0);
  const renewed = access('second');
  fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ token: renewed }) });
  await refreshAdminSession();
  expect(post.mock.calls).toEqual([[{ type: 'registerPush' }], [{ type: 'registerPush' }]]);
  // The app may withhold its reply while a customer holds the phone.
  expect(fetch).toHaveBeenCalledTimes(2);
  const rotated = 'cd'.repeat(32);
  answer(rotated);
  await vi.advanceTimersByTimeAsync(0);
  expect(fetch).toHaveBeenLastCalledWith('/api/admin/push/native-subscribe', expect.objectContaining({
    headers: expect.objectContaining({ Authorization: `Bearer ${renewed}` }),
    body: JSON.stringify({ token: rotated, environment: 'production', reg: 'existing-id' }),
  }));
  expect(JSON.parse(localStorage.getItem(signup))).toEqual({ token: rotated, reg: 'existing-id' });
  notifyAdminTokenRefreshed(renewed);
  cleanup();
  localStorage.setItem('waves_admin_token', access('third'));
  notifyAdminTokenRefreshed(localStorage.getItem('waves_admin_token'));
  expect(post).toHaveBeenCalledTimes(2);
});

it('ignores stale events, delayed iPhone replies and offline retries after an account switch', async () => {
  fetch.mockRejectedValueOnce(new TypeError('offline'));
  answer(device);
  await vi.advanceTimersByTimeAsync(0);
  notifyAdminTokenRefreshed(access('stale'));
  const other = access('other', 'tech-2');
  localStorage.setItem('waves_admin_token', other);
  notifyAdminTokenRefreshed(other);
  answer('ef'.repeat(32));
  await vi.advanceTimersByTimeAsync(5000);
  expect(post).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(JSON.parse(localStorage.getItem(signup)).token).toBe(device);
});

it('does not restart alerts after sign-out even before the page unmounts', async () => {
  await releaseInAppPush();
  const late = access('late');
  localStorage.setItem('waves_admin_token', late);
  notifyAdminTokenRefreshed(late);
  answer(device);
  await vi.advanceTimersByTimeAsync(0);
  expect(post.mock.calls).toEqual([[{ type: 'registerPush' }], [{ type: 'signOut' }]]);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(localStorage.getItem(signup)).toBeNull();
});
