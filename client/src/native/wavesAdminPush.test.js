// @vitest-environment jsdom

// Waves Admin (the iOS staff app) gets staff alerts as iPhone notifications:
// the signed-in page asks the app for its APNs token and registers it under
// its own sign-in, hands the app the icon badge count, and releases the
// sign-up again at sign-out.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/adminFetch', () => ({ adminFetch: vi.fn(async () => ({ ok: true, status: 200 })) }));

import { adminFetch } from '../lib/adminFetch';
import { isSameStaffSessionRenewal, subscribeAdminTokenRefresh } from '../lib/adminAuth';
import { onInAppAlertTap, registerInAppPush as startPush, releaseInAppPush, setInAppBadge } from './wavesAdminPush';

const registerInAppPush = () => startPush({ subscribeAdminTokenRefresh, isSameStaffSessionRenewal });
const TOKEN = 'ab'.repeat(32);
const SIGN_UP_KEY = 'waves_admin_push_signup';

function installApp() {
  const postMessage = vi.fn();
  window.webkit = { messageHandlers: { wavesAdmin: { postMessage } } };
  return postMessage;
}

function answer(detail) {
  window.dispatchEvent(new CustomEvent('wavesadmin:pushtoken', { detail }));
}

const storedSignUp = () => JSON.parse(localStorage.getItem(SIGN_UP_KEY) || 'null');

beforeEach(() => {
  adminFetch.mockImplementation(async () => ({ ok: true, status: 200 }));
});

afterEach(async () => {
  // Ends any sign-up retry from the test and settles the shared queue.
  vi.useRealTimers();
  if (!window.webkit) installApp();
  localStorage.removeItem(SIGN_UP_KEY);
  await releaseInAppPush();
  delete window.webkit;
  localStorage.clear();
  vi.clearAllMocks();
});

describe('handled alerts leave the iPhone screen', () => {
  const shown = (keys) => window.dispatchEvent(new CustomEvent('wavesadmin:shownalerts', { detail: { keys } }));
  const start = (detail) => {
    localStorage.setItem('waves_admin_token', 'staff-token');
    const postMessage = installApp();
    const cleanup = registerInAppPush();
    answer({ token: TOKEN, environment: 'production', ...detail });
    return { postMessage, cleanup };
  };

  it('takes down only what the server says is handled, and stops with the page', async () => {
    vi.useFakeTimers();
    adminFetch.mockImplementation(async () => ({ ok: true, status: 200, json: async () => ({ handled: ['k1'] }) }));
    const { postMessage, cleanup } = start({ clearsAlerts: true });
    const asks = () => postMessage.mock.calls.filter(([m]) => m.type === 'shownAlerts').length;
    expect(asks()).toBe(1);
    shown(['k1', 'k2']);
    await vi.advanceTimersByTimeAsync(0);
    expect(adminFetch).toHaveBeenCalledWith('/admin/push/native-subscribe', { method: 'POST', body: expect.objectContaining({ clearsAlerts: true }) });
    expect(adminFetch).toHaveBeenCalledWith('/admin/push/handled-alerts', { method: 'POST', body: { keys: ['k1', 'k2'] } });
    expect(postMessage).toHaveBeenLastCalledWith({ type: 'clearAlerts', keys: ['k1'] });
    await vi.advanceTimersByTimeAsync(30000);
    expect(asks()).toBe(2);
    cleanup();
    await vi.advanceTimersByTimeAsync(60000);
    expect(asks()).toBe(2);
  });

  it('takes nothing down when the server cannot be reached, and never asks an older app', async () => {
    adminFetch.mockImplementation(async (path) => { if (path.endsWith('handled-alerts')) throw new Error('offline'); return { ok: true, status: 200 }; });
    const { postMessage, cleanup } = start({ clearsAlerts: true });
    shown(['k1']);
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    expect(postMessage.mock.calls.some(([m]) => m.type === 'clearAlerts')).toBe(false);
    cleanup();
    const old = start({});
    expect(old.postMessage.mock.calls.map(([m]) => m.type)).toEqual(['registerPush']);
    old.cleanup();
  });
});

describe('spoken alert receipts', () => {
  const RECEIPT = { id: '11111111-1111-4111-8111-111111111111', outcome: 'spoken', heard: ['text:SM1'], seconds: 2.1, appStarted: false };
  const answerReceipts = (receipts) => window.dispatchEvent(new CustomEvent('wavesadmin:spokenreceipts', { detail: { receipts } }));
  const settle = () => new Promise((resolve) => { setTimeout(resolve, 0); });
  const start = (detail) => {
    localStorage.setItem('waves_admin_token', 'staff-token');
    const postMessage = installApp();
    const cleanup = registerInAppPush();
    answer({ token: TOKEN, environment: 'production', ...detail });
    return { postMessage, cleanup };
  };

  it('signs up as able to speak, saves the receipts, then lets the app forget them', async () => {
    const { postMessage, cleanup } = start({ speaks: true });
    expect(postMessage).toHaveBeenLastCalledWith({ type: 'spokenReceipts' });
    answerReceipts([RECEIPT]);
    answerReceipts([]);
    await settle();
    expect(adminFetch).toHaveBeenCalledWith('/admin/push/native-subscribe', { method: 'POST', body: expect.objectContaining({ speaks: true }) });
    expect(adminFetch.mock.calls.filter(([path]) => path.endsWith('receipts'))).toEqual([['/admin/push/spoken/receipts', { method: 'POST', body: { receipts: [RECEIPT] } }]]);
    expect(postMessage).toHaveBeenLastCalledWith({ type: 'spokenReceiptsSaved', ids: [RECEIPT.id] });
    cleanup();
    answerReceipts([RECEIPT]);
    await settle();
    expect(adminFetch.mock.calls.filter(([path]) => path.endsWith('receipts'))).toHaveLength(1);
  });

  it('keeps the receipts on the phone when they could not be saved, and never asks an older app', async () => {
    adminFetch.mockImplementation(async (path) => (path.endsWith('receipts') ? { ok: false, status: 503 } : { ok: true, status: 200 }));
    const { postMessage, cleanup } = start({ speaks: true });
    answerReceipts([RECEIPT]);
    await settle();
    expect(postMessage.mock.calls.some(([m]) => m.type === 'spokenReceiptsSaved')).toBe(false);
    cleanup();
    const old = start({});
    expect(old.postMessage.mock.calls.map(([m]) => m.type)).toEqual(['registerPush']);
    old.cleanup();
  });
});

describe('registerInAppPush', () => {
  it('does nothing in a browser', () => {
    delete window.webkit;
    const cleanup = registerInAppPush();
    answer({ token: TOKEN, environment: 'sandbox' });
    expect(adminFetch).not.toHaveBeenCalled();
    expect(() => cleanup()).not.toThrow();
  });

  it('does not ask the app to register without a staff sign-in', () => {
    const postMessage = installApp();
    const cleanup = registerInAppPush();
    expect(postMessage).not.toHaveBeenCalled();
    cleanup();
  });

  it('asks the app for its token and registers it, with its own sign-up id, under the page sign-in', async () => {
    const postMessage = installApp();
    localStorage.setItem('waves_admin_token', 'staff-jwt');
    const cleanup = registerInAppPush();
    expect(postMessage).toHaveBeenCalledWith({ type: 'registerPush' });

    answer({ token: TOKEN, environment: 'sandbox' });
    await vi.waitFor(() => expect(adminFetch).toHaveBeenCalledTimes(1));
    const { reg } = storedSignUp();
    expect(reg).toEqual(expect.any(String));
    expect(adminFetch).toHaveBeenCalledWith('/admin/push/native-subscribe', {
      method: 'POST', body: { token: TOKEN, environment: 'sandbox', reg },
    });

    cleanup();
    answer({ token: TOKEN, environment: 'sandbox' });
    await Promise.resolve();
    expect(adminFetch).toHaveBeenCalledTimes(1);
  });

  it("keeps the sign-in's sign-up id across a reload and repeated tokens, so sign-out releases the sign-up the server holds", async () => {
    vi.useFakeTimers();
    installApp();
    localStorage.setItem('waves_admin_token', 'staff-jwt');
    // A reload: the server holds this sign-in's sign-up as reg-0001.
    localStorage.setItem(SIGN_UP_KEY, JSON.stringify({ token: TOKEN, reg: 'reg-0001' }));
    // iOS hands over the token twice, and the new sign-up cannot reach the server.
    adminFetch.mockRejectedValueOnce(new TypeError('offline'));
    const cleanup = registerInAppPush();
    answer({ token: TOKEN, environment: 'sandbox' });
    answer({ token: TOKEN, environment: 'sandbox' });
    await vi.advanceTimersByTimeAsync(0);
    expect(adminFetch).toHaveBeenCalledTimes(1);
    expect(adminFetch.mock.calls[0][1].body.reg).toBe('reg-0001');
    expect(storedSignUp().reg).toBe('reg-0001');

    const released = releaseInAppPush();
    await vi.advanceTimersByTimeAsync(5000);
    await released;
    expect(adminFetch).toHaveBeenLastCalledWith('/admin/push/native-unsubscribe',
      expect.objectContaining({ body: { token: TOKEN, reg: 'reg-0001' } }));
    cleanup();
  });

  it('retries a failed sign-up when the connection comes back, and stops on a refusal', async () => {
    vi.useFakeTimers();
    installApp();
    localStorage.setItem('waves_admin_token', 'staff-jwt');
    adminFetch
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValueOnce({ ok: false, status: 401 });
    const cleanup = registerInAppPush();
    answer({ token: TOKEN, environment: 'sandbox' });
    await vi.advanceTimersByTimeAsync(0);
    expect(adminFetch).toHaveBeenCalledTimes(1);

    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    expect(adminFetch).toHaveBeenCalledTimes(2);

    // 401: the sign-in ended; no more tries.
    await vi.advanceTimersByTimeAsync(120000);
    expect(adminFetch).toHaveBeenCalledTimes(2);
    cleanup();
  });
});

describe('releaseInAppPush (sign-out)', () => {
  it('stops alerts on the iPhone, then releases this sign-up after the one in flight lands', async () => {
    const postMessage = installApp();
    localStorage.setItem('waves_admin_token', 'staff-jwt');
    let finishSignUp;
    adminFetch.mockImplementationOnce(() => new Promise((resolve) => { finishSignUp = resolve; }));
    const cleanup = registerInAppPush();
    answer({ token: TOKEN, environment: 'sandbox' });
    await vi.waitFor(() => expect(adminFetch).toHaveBeenCalledTimes(1));
    const { reg } = storedSignUp();

    const released = releaseInAppPush();
    localStorage.removeItem('waves_admin_token'); // sign-out goes on at once
    expect(postMessage).toHaveBeenCalledWith({ type: 'signOut' });
    expect(storedSignUp()).toBeNull();
    await Promise.resolve();
    expect(adminFetch).toHaveBeenCalledTimes(1); // the release waits

    finishSignUp({ ok: true, status: 200 });
    await released;
    expect(adminFetch).toHaveBeenLastCalledWith('/admin/push/native-unsubscribe', {
      method: 'POST',
      body: { token: TOKEN, reg },
      headers: { Authorization: 'Bearer staff-jwt' },
    });
    cleanup();
  });

  it('releases the stored sign-up after a page reload, and retries a failed release', async () => {
    vi.useFakeTimers();
    installApp();
    // A reload: this page never saw the token event, but the sign-up is stored.
    localStorage.setItem(SIGN_UP_KEY, JSON.stringify({ token: TOKEN, reg: 'reg-0001' }));
    localStorage.setItem('waves_admin_token', 'staff-jwt');
    adminFetch.mockResolvedValueOnce({ ok: false, status: 503 }).mockResolvedValueOnce({ ok: true, status: 200 });

    const released = releaseInAppPush();
    await vi.advanceTimersByTimeAsync(2000);
    await released;
    expect(adminFetch).toHaveBeenCalledTimes(2);
    expect(adminFetch).toHaveBeenLastCalledWith('/admin/push/native-unsubscribe',
      expect.objectContaining({ body: { token: TOKEN, reg: 'reg-0001' } }));
  });

  it('ignores a token that arrives after sign-out', async () => {
    installApp();
    localStorage.setItem('waves_admin_token', 'staff-jwt');
    const cleanup = registerInAppPush();
    await releaseInAppPush();
    answer({ token: TOKEN, environment: 'sandbox' });
    await Promise.resolve();
    expect(adminFetch).not.toHaveBeenCalled();
    cleanup();
  });

  it('only stops alerts on the iPhone when it never signed up', async () => {
    const postMessage = installApp();
    await releaseInAppPush();
    expect(postMessage).toHaveBeenCalledWith({ type: 'signOut' });
    expect(adminFetch).not.toHaveBeenCalled();
  });
});

describe('onInAppAlertTap', () => {
  const tap = (url) => window.dispatchEvent(new CustomEvent('wavesadmin:openlink', { detail: { url }, cancelable: true }));

  it('takes a tapped portal link (so the app does not load it) and opens its path', () => {
    installApp();
    const open = vi.fn();
    const cleanup = onInAppAlertTap(open);
    expect(tap(`${window.location.origin}/admin/communications?thread=7#latest`)).toBe(false);
    expect(open).toHaveBeenCalledWith('/admin/communications?thread=7#latest');

    tap('https://example.com/admin/communications');
    expect(open).toHaveBeenCalledOnce();
    cleanup();
    expect(tap(`${window.location.origin}/admin/today`)).toBe(true);
  });

  it('does nothing in a browser', () => {
    delete window.webkit;
    const open = vi.fn();
    const cleanup = onInAppAlertTap(open);
    expect(tap(`${window.location.origin}/admin/today`)).toBe(true);
    expect(open).not.toHaveBeenCalled();
    cleanup();
  });
});

describe('setInAppBadge', () => {
  it('leaves a browser to the Badging API', () => {
    delete window.webkit;
    expect(setInAppBadge(4)).toBe(false);
  });

  it('hands the app the count, and zero for anything that is not a count', () => {
    const postMessage = installApp();
    expect(setInAppBadge(4)).toBe(true);
    expect(postMessage).toHaveBeenLastCalledWith({ type: 'badge', count: 4 });
    setInAppBadge(-2);
    expect(postMessage).toHaveBeenLastCalledWith({ type: 'badge', count: 0 });
  });
});
