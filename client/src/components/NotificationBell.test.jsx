// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import NotificationBell, { _test } from './NotificationBell';
import api from '../utils/api';
import { registerLeaveGuard } from '../lib/navigation-guard.js';
import { CUSTOMER_SURFACE } from '../theme-customer';

const native = vi.hoisted(() => ({ enabled: false, locked: false, request: vi.fn(), connection: vi.fn(), permission: vi.fn() }));
const badge = vi.hoisted(() => ({ write: vi.fn() }));
vi.mock('../native/nativeBadge', () => ({
  captureNativeBadgeUpdate: () => badge.write,
  clearNativeBadge: vi.fn(),
}));
vi.mock('../native/nativePush.js', () => ({
  isNativeApp: () => native.enabled,
  requestNativePushPermission: native.request,
  nativePushConnectionState: native.connection,
  nativePushPermissionState: native.permission,
}));
vi.mock('./BiometricGate', () => ({ useBiometricLock: () => native.locked }));

vi.mock('../lib/push-subscribe.js', () => ({
  ensurePushSubscription: vi.fn(async () => ({ ok: true })),
  isPushEnabled: vi.fn(async () => true),
  syncPushSubscription: vi.fn(async () => ({ ok: true })),
}));

const NOTIFICATIONS = [
  {
    id: 1,
    title: 'Visit completed',
    body: 'Your quarterly pest control visit is done.',
    created_at: new Date().toISOString(),
    read_at: null,
    link: null,
  },
  {
    id: 2,
    title: 'Invoice paid',
    body: 'Thanks! Your payment went through.',
    created_at: new Date().toISOString(),
    read_at: null,
    link: null,
  },
];

function jsonResponse(body) {
  return { ok: true, json: async () => body };
}

beforeEach(() => {
  Object.defineProperty(window, 'scrollY', { configurable: true, value: 240 });
  window.scrollTo = vi.fn();
  native.enabled = false;
  native.locked = false;
  native.request.mockReset().mockResolvedValue('granted');
  native.connection.mockReset().mockResolvedValue('granted');
  native.permission.mockReset().mockResolvedValue('granted');
  badge.write.mockReset().mockResolvedValue(true);
  global.fetch = vi.fn(async (url) => {
    if (String(url).includes('/push/status')) return jsonResponse({ available: true });
    if (String(url).includes('/unread-count')) return jsonResponse({ count: 2 });
    return jsonResponse({ notifications: NOTIFICATIONS });
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.removeItem('waves_admin_token');
});

describe('NotificationBell panel', () => {
  it('routes old daily follow-up alerts to the office list, preserving other billing links', () => {
    const old = { category: 'billing', link: '/admin/dispatch?tab=schedule&date=2026-12-18' };
    expect(_test.linkFor({ ...old, metadata: { subject: { id: 'forgotten-money-daily' } } }))
      .toBe('/admin/dispatch?tab=schedule&view=follow-ups');
    expect(_test.linkFor(old)).toBe(old.link);
  });

  it('opens the shared Today alert settings for staff only', async () => {
    const staffToken = (role) => `h.${btoa(JSON.stringify({ role })).replace(/=+$/, '')}.s`;
    try {
      localStorage.setItem('waves_admin_token', staffToken('admin'));
      render(<NotificationBell type="admin" />);
      fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
      const link = await screen.findByRole('link', { name: /notification settings/i });
      expect(link).toHaveAttribute('href', '/admin/today/more#notifications');
      expect(screen.getByRole('button', { name: 'Schedule follow-ups' })).toBeVisible();
      cleanup();
      // AdminLayoutV2 mounts the same bell (type 'admin') for technicians.
      localStorage.setItem('waves_admin_token', staffToken('technician'));
      render(<NotificationBell type="admin" />);
      fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
      expect(await screen.findByRole('link', { name: /notification settings/i })).toHaveAttribute('href', '/admin/today/more#notifications');
      expect(screen.queryByRole('button', { name: 'Schedule follow-ups' })).toBeNull();
      expect(screen.queryByText('Schedule follow-ups')).toBeNull();
      cleanup();
      render(<NotificationBell type="customer" customerId="cust-1" />);
      fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
      await screen.findByRole('dialog');
      expect(screen.queryByRole('link', { name: /notification settings/i })).toBeNull();
    } finally {
      localStorage.removeItem('waves_admin_token');
    }
  });

  it.each([390, 1280])('lets admins read an older refreshed alert on a %ipx screen', async (width) => {
    const previousWidth = window.innerWidth;
    window.innerWidth = width;
    const recent = Array.from({ length: 30 }, (_, i) => ({ ...NOTIFICATIONS[0], id: `recent-${i}`, title: `Recent alert ${i}`, read_at: new Date().toISOString() }));
    const older = { ...NOTIFICATIONS[0], id: 'older-refreshed', title: 'Updated restock alert', created_at: '2026-09-01T12:00:00Z' };
    global.fetch = vi.fn(async (url, options) => {
      if (String(url).includes('/unread-count')) return jsonResponse({ count: 1 });
      if (options?.method === 'PUT') return jsonResponse({ success: true });
      if (String(url).includes('page=2')) return jsonResponse({ notifications: [recent[29], older], hasMore: false });
      return jsonResponse({ notifications: recent, hasMore: true });
    });
    try {
      render(<NotificationBell type="admin" />);
      fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
      fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));
      const alert = await screen.findByText('Updated restock alert');
      expect(screen.getAllByText('Recent alert 29')).toHaveLength(1);
      expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
      fireEvent.click(alert);
      await waitFor(() => expect(global.fetch).toHaveBeenCalledWith('/api/admin/notifications/older-refreshed/read', expect.objectContaining({ method: 'PUT' })));
    } finally {
      window.innerWidth = previousWidth;
    }
  });

  it('preserves loaded alerts and retries the same older page after a failure', async () => {
    let attempts = 0;
    global.fetch = vi.fn(async url => {
      if (String(url).includes('/unread-count')) return jsonResponse({ count: 2 });
      if (String(url).includes('page=2')) {
        if (++attempts === 1) return { ok: false, status: 503 };
        return jsonResponse({ notifications: [{ ...NOTIFICATIONS[1], id: 3, title: 'Older alert' }], hasMore: false });
      }
      return jsonResponse({ notifications: NOTIFICATIONS, hasMore: true });
    });
    render(<NotificationBell type="admin" />);
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Older notifications couldn't be loaded.");
    expect(screen.getByText('Visit completed')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Older alert')).toBeInTheDocument();
    expect(attempts).toBe(2);
  });


  it('heads each day in the office panel with the Waves group band class', async () => {
    render(<NotificationBell type="admin" />);
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    const band = await screen.findByText('Today');
    expect(band).toHaveClass('admin-bell-group-band');
  });

  it('shows an SMS review bell\'s source text in quotes on the office panel, and never on the customer bell', async () => {
    const noteBell = {
      id: 7, category: 'alert', title: "Comms — check Synthetic Fixture's text note",
      body: 'Wanted to save as special instructions; it is not clear if this is lasting or just for one visit.',
      source_text: 'Skip the shed please', created_at: new Date().toISOString(), read_at: null, link: null,
    };
    global.fetch = vi.fn(async (url) => {
      if (String(url).includes('/push/status')) return jsonResponse({ available: true });
      if (String(url).includes('/unread-count')) return jsonResponse({ count: 1 });
      return jsonResponse({ notifications: [noteBell] });
    });
    render(<NotificationBell type="admin" />);
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    expect((await screen.findByText('\u201cSkip the shed please\u201d')).parentElement).toHaveClass('admin-bell-source');
    cleanup();
    render(<NotificationBell type="customer" />);
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    await screen.findByText(noteBell.title);
    expect(screen.queryByText(/Skip the shed please/)).toBeNull();
  });

  it('refetches the authoritative badge after marking one notification read', async () => {
    native.enabled = true;
    let count = 2;
    global.fetch.mockImplementation(async url => {
      if (String(url).includes('/1/read')) { count = 1; return jsonResponse({ success: true }); }
      if (String(url).includes('/unread-count')) return jsonResponse({ count, nativeBadgeEnabled: true });
      return jsonResponse({ notifications: NOTIFICATIONS });
    });
    render(<NotificationBell type="customer" />);
    await waitFor(() => expect(badge.write).toHaveBeenLastCalledWith(2));
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    fireEvent.click((await screen.findAllByText('Visit completed'))[0]);
    await waitFor(() => expect(badge.write).toHaveBeenLastCalledWith(1));
  });

  it('syncs the customer badge after a confirmed read-all and a native resume event', async () => {
    native.enabled = true;
    let count = 2;
    global.fetch.mockImplementation(async url => {
      if (String(url).includes('/read-all')) { count = 0; return jsonResponse({ success: true }); }
      if (String(url).includes('/unread-count')) return jsonResponse({ count, nativeBadgeEnabled: true });
      return jsonResponse({ notifications: NOTIFICATIONS });
    });
    render(<NotificationBell type="customer" />);
    await waitFor(() => expect(badge.write).toHaveBeenLastCalledWith(2));
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    fireEvent.click(await screen.findByRole('button', { name: /mark all read/i }));
    await waitFor(() => expect(badge.write).toHaveBeenLastCalledWith(0));
    count = 4;
    act(() => window.dispatchEvent(new Event('waves:native-notification')));
    await waitFor(() => expect(badge.write).toHaveBeenLastCalledWith(4));
  });

  it.each([
    [{ count: 3, nativeBadgeEnabled: false }, 0],
    [{ count: 3 }, null],
    [{ nativeBadgeEnabled: true }, null],
    [{ count: -1, nativeBadgeEnabled: true }, null],
  ])('respects the gate and count contract: %j', async (response, expected) => {
    native.enabled = true;
    global.fetch.mockResolvedValue(jsonResponse(response));
    render(<NotificationBell type="customer" />);
    await act(async () => {});
    if (expected === null) expect(badge.write).not.toHaveBeenCalled();
    else expect(badge.write).toHaveBeenCalledWith(expected);
  });

  it('does not clear a badge on a failed read or unread-count request', async () => {
    native.enabled = true;
    global.fetch.mockImplementation(async url => {
      if (String(url).includes('/unread-count')) return jsonResponse({ count: 2, nativeBadgeEnabled: true });
      if (String(url).includes('/read-all')) throw new Error('offline');
      return jsonResponse({ notifications: NOTIFICATIONS });
    });
    render(<NotificationBell type="customer" />);
    await waitFor(() => expect(badge.write).toHaveBeenCalledWith(2));
    badge.write.mockClear();
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    fireEvent.click(await screen.findByRole('button', { name: /mark all read/i }));
    global.fetch.mockRejectedValue(new Error('offline'));
    act(() => window.dispatchEvent(new Event('waves:native-notification')));
    await act(async () => {});
    expect(badge.write).not.toHaveBeenCalled();
  });

  it('ignores a late poll after a newer count, and responses after unmount', async () => {
    native.enabled = true;
    let finish;
    global.fetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    global.fetch.mockResolvedValue(jsonResponse({ count: 1, nativeBadgeEnabled: true }));
    const { unmount } = render(<NotificationBell type="customer" />);
    act(() => window.dispatchEvent(new Event('waves:native-notification')));
    await waitFor(() => expect(badge.write).toHaveBeenCalledWith(1));
    await act(async () => { finish(jsonResponse({ count: 8, nativeBadgeEnabled: true })); });
    expect(badge.write).toHaveBeenCalledTimes(1);
    global.fetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    act(() => window.dispatchEvent(new Event('waves:native-notification')));
    unmount();
    await act(async () => { finish(jsonResponse({ count: 9, nativeBadgeEnabled: true })); });
    expect(badge.write).toHaveBeenCalledTimes(1);
  });

  it('never sends an admin count to the customer native badge', async () => {
    global.fetch.mockResolvedValue(jsonResponse({ count: 3, nativeBadgeEnabled: true }));
    render(<NotificationBell type="admin" />);
    await act(async () => {});
    expect(badge.write).not.toHaveBeenCalled();
  });

  it('refreshes the admin count on resume, SMS changes, and visible service-worker pushes', async () => {
    const serviceWorker = new EventTarget();
    const serviceWorkerDescriptor = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');
    const visibilityDescriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: serviceWorker });
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    let countRequests = 0;
    global.fetch.mockImplementation(async url => {
      if (String(url).includes('/unread-count')) {
        countRequests += 1;
        return jsonResponse({ count: countRequests });
      }
      return jsonResponse({ notifications: NOTIFICATIONS });
    });

    try {
      render(<NotificationBell type="admin" />);
      await waitFor(() => expect(countRequests).toBe(1));

      act(() => document.dispatchEvent(new Event('visibilitychange')));
      await waitFor(() => expect(countRequests).toBe(2));

      act(() => window.dispatchEvent(new Event('waves:sms-unread-changed')));
      await waitFor(() => expect(countRequests).toBe(3));

      act(() => serviceWorker.dispatchEvent(new MessageEvent('message', { data: { type: 'waves:push-received' } })));
      await waitFor(() => expect(countRequests).toBe(4));

      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      act(() => serviceWorker.dispatchEvent(new MessageEvent('message', { data: { type: 'waves:push-received' } })));
      await act(async () => {});
      expect(countRequests).toBe(4);
    } finally {
      if (serviceWorkerDescriptor) Object.defineProperty(navigator, 'serviceWorker', serviceWorkerDescriptor);
      else delete navigator.serviceWorker;
      if (visibilityDescriptor) Object.defineProperty(document, 'visibilityState', visibilityDescriptor);
      else delete document.visibilityState;
    }
  });

  it('does not let an older admin poll replace newer push badge state', async () => {
    const setAppBadge = vi.fn();
    const clearAppBadge = vi.fn();
    const badgeCache = {
      match: vi.fn(async () => ({ json: async () => ({ seq: 200, count: 9 }) })),
      put: vi.fn(),
    };
    const cachesDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'caches');
    const setBadgeDescriptor = Object.getOwnPropertyDescriptor(navigator, 'setAppBadge');
    const clearBadgeDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clearAppBadge');
    const locksDescriptor = Object.getOwnPropertyDescriptor(navigator, 'locks');
    Object.defineProperty(globalThis, 'caches', { configurable: true, value: { open: vi.fn(async () => badgeCache) } });
    Object.defineProperty(navigator, 'setAppBadge', { configurable: true, value: setAppBadge });
    Object.defineProperty(navigator, 'clearAppBadge', { configurable: true, value: clearAppBadge });
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: { request: vi.fn(async (_name, apply) => apply()) },
    });
    localStorage.setItem('waves_admin_token', `header.${btoa(JSON.stringify({ role: 'admin' }))}.signature`);
    let pollAt = 100;
    global.fetch.mockImplementation(async url => {
      if (String(url).includes('/unread-count')) return jsonResponse({ count: 2, at: pollAt });
      return jsonResponse({ notifications: NOTIFICATIONS });
    });

    try {
      render(<NotificationBell type="admin" />);
      await waitFor(() => expect(badgeCache.match).toHaveBeenCalledWith('/__badge-seq'));
      await act(async () => {});
      expect(badgeCache.put).not.toHaveBeenCalled();
      expect(setAppBadge).not.toHaveBeenCalled();
      expect(clearAppBadge).not.toHaveBeenCalled();

      pollAt = 300;
      act(() => window.dispatchEvent(new Event('waves:sms-unread-changed')));
      await waitFor(() => expect(setAppBadge).toHaveBeenCalledWith(2));
      expect(badgeCache.put).toHaveBeenCalledWith('/__badge-seq', expect.any(Response));
      expect(await badgeCache.put.mock.calls[0][1].json()).toEqual({ seq: 300, count: 2 });
    } finally {
      if (cachesDescriptor) Object.defineProperty(globalThis, 'caches', cachesDescriptor);
      else delete globalThis.caches;
      if (setBadgeDescriptor) Object.defineProperty(navigator, 'setAppBadge', setBadgeDescriptor);
      else delete navigator.setAppBadge;
      if (clearBadgeDescriptor) Object.defineProperty(navigator, 'clearAppBadge', clearBadgeDescriptor);
      else delete navigator.clearAppBadge;
      if (locksDescriptor) Object.defineProperty(navigator, 'locks', locksDescriptor);
      else delete navigator.locks;
    }
  });

  it('ignores a response when credentials changed before the component unmounted', async () => {
    native.enabled = true;
    const previousToken = api.token;
    let finish;
    global.fetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    try {
      api.token = 'fixture-old-session';
      render(<NotificationBell type="customer" />);
      api.token = 'fixture-new-session';
      await act(async () => { finish(jsonResponse({ count: 9, nativeBadgeEnabled: true })); });
      expect(badge.write).not.toHaveBeenCalled();
    } finally {
      api.token = previousToken;
    }
  });

  it('leaves the customer web badge alone even when the native gate is enabled', async () => {
    global.fetch.mockResolvedValue(jsonResponse({ count: 3, nativeBadgeEnabled: true }));
    render(<NotificationBell type="customer" />);
    await act(async () => {});
    expect(badge.write).not.toHaveBeenCalled();
  });

  it('silently reconnects a device that already allowed notifications after biometric unlock, once per mount', async () => {
    native.enabled = true;
    native.locked = true;
    const { rerender } = render(<NotificationBell type="customer" />);
    expect(native.request).not.toHaveBeenCalled();

    native.locked = false;
    rerender(<NotificationBell type="customer" />);
    await waitFor(() => expect(native.request).toHaveBeenCalledTimes(1));

    native.locked = true;
    rerender(<NotificationBell type="customer" />);
    native.locked = false;
    rerender(<NotificationBell type="customer" />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /notifications/i })); });
    expect(native.request).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Allow on this phone' })).toBeNull();
  });

  it.each(['prompt', 'prompt-with-rationale'])('never raises the system popup by itself when permission is %s; it asks only after the customer taps', async (permission) => {
    native.enabled = true;
    native.permission.mockResolvedValue(permission);
    native.connection.mockResolvedValue(permission);
    render(<NotificationBell type="customer" />);
    await waitFor(() => expect(native.permission).toHaveBeenCalled());
    await act(async () => {});
    expect(native.request).not.toHaveBeenCalled();

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /notifications/i })); });
    const turnOn = await screen.findByRole('button', { name: 'Allow on this phone' });
    expect(native.request).not.toHaveBeenCalled();

    await act(async () => { fireEvent.click(turnOn); });
    expect(native.request).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Allow on this phone' })).toBeNull();
  });

  it('does not raise the popup by itself after a saved denial', async () => {
    native.enabled = true;
    native.permission.mockResolvedValue('denied');
    render(<NotificationBell type="customer" />);
    await waitFor(() => expect(native.permission).toHaveBeenCalled());
    await act(async () => {});
    expect(native.request).not.toHaveBeenCalled();
  });

  it.each([false, undefined])('does not auto-prompt when server availability is %s', async (available) => {
    native.enabled = true;
    global.fetch.mockImplementation(async () => jsonResponse({ available }));
    render(<NotificationBell type="customer" />);
    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/push/status'), expect.anything()));
    await act(async () => {});
    expect(native.request).not.toHaveBeenCalled();
  });

  it('fails closed when the server availability read fails', async () => {
    native.enabled = true;
    global.fetch.mockRejectedValue(new Error('offline'));
    render(<NotificationBell type="customer" />);
    await act(async () => {});
    expect(native.request).not.toHaveBeenCalled();
  });

  it('ignores an availability response that arrives after biometric relock', async () => {
    native.enabled = true;
    let finish;
    const pending = new Promise(resolve => { finish = resolve; });
    global.fetch.mockImplementation(async url => String(url).includes('/push/status') ? pending : jsonResponse({ count: 0 }));
    const { rerender } = render(<NotificationBell type="customer" />);
    native.locked = true;
    rerender(<NotificationBell type="customer" />);
    await act(async () => { finish(jsonResponse({ available: true })); });
    expect(native.request).not.toHaveBeenCalled();
  });

  it('keeps Settings guidance available after a saved denial', async () => {
    native.enabled = true;
    native.request.mockResolvedValue('denied');
    native.connection.mockResolvedValue('denied');
    native.permission.mockResolvedValue('denied');
    render(<NotificationBell type="customer" />);
    await act(async () => {});
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /notifications/i })); });
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Allow on this phone' })); });
    expect(screen.getByText('Notifications are off. Enable them for Waves in your device Settings, then try again.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Allow on this phone' })).toBeEnabled();
    expect(native.request).toHaveBeenCalledTimes(1);
  });

  it.each([['admin', true], ['customer', false]])('draws the solid bell for staff only (%s)', async (type, solid) => {
    const { container } = render(<NotificationBell type={type} />);
    await act(async () => {});
    expect(Boolean(container.querySelector('button [data-icon="solid-bell"]'))).toBe(solid);
    expect(container.querySelectorAll('button svg')).toHaveLength(1);
  });

  it.each([['customer', false], ['admin', true]])('does not request native permission for %s when native=%s', async (type, enabled) => {
    native.enabled = enabled;
    render(<NotificationBell type={type} />);
    await act(async () => {});
    expect(native.request).not.toHaveBeenCalled();
  });

  it('portals the open panel to document.body so a glass (backdrop-filter) header cannot become its containing block', async () => {
    // Regression: the customer portal header is a glass surface whose
    // backdrop-filter makes it the containing block for position:fixed
    // descendants. Rendered in place, the panel collapsed to the header's
    // box and the notification list was invisible (issue: empty panel).
    const { container } = render(<NotificationBell type="customer" />);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    });

    const items = await screen.findAllByText('Visit completed');
    expect(items.length).toBeGreaterThan(0);

    // The list must NOT be nested inside the bell wrapper (which lives in
    // the header) — it must mount under document.body via the portal.
    for (const el of items) {
      expect(container.contains(el)).toBe(false);
      expect(document.body.contains(el)).toBe(true);
    }
  });

  it('keeps the panel open when clicking inside the portaled panel, and closes on outside click', async () => {
    render(<NotificationBell type="customer" />);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    });
    const title = (await screen.findAllByText('Visit completed'))[0];

    // Click inside the portaled panel — must stay open.
    await act(async () => {
      fireEvent.mouseDown(title);
    });
    expect(screen.getAllByText('Visit completed').length).toBeGreaterThan(0);

    // Click outside (document body) — must close.
    await act(async () => {
      fireEvent.mouseDown(document.body);
    });
    expect(screen.queryByText('Visit completed')).toBeNull();
  });
});

describe('NotificationBell admin mobile panel offsets (UI audit F0034)', () => {
  it('sits flush under the 52px admin top bar and above the 56px tab bar', async () => {
    const original = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    try {
      render(<NotificationBell type="admin" />);
      fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
      const panel = await screen.findByRole('dialog', { name: 'Notifications' });
      expect(panel).toHaveClass('admin-bell-panel', 'admin-bell-panel--mobile');
      const css = fs.readFileSync(path.resolve(process.cwd(), 'src/styles/admin-bell.css'), 'utf8');
      expect(css).toMatch(/\.admin-bell-panel--mobile\s*\{[^}]*top:\s*calc\(52px \+ env\(safe-area-inset-top,\s*0px\)\)/);
      expect(css).toMatch(/\.admin-bell-panel--mobile\s*\{[^}]*bottom:\s*calc\(56px \+ env\(safe-area-inset-bottom,\s*0px\)\)/);
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: original });
    }
  });
});

describe('NotificationBell customer safe-area offsets', () => {
  it('uses customer ink and 44px touch targets for the mobile panel controls', async () => {
    const original = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    try {
      render(<NotificationBell type="customer" />);
      fireEvent.click(screen.getByRole('button', { name: /notifications/i }));

      const title = await screen.findByText('Notifications');
      const markAll = await screen.findByRole('button', { name: 'Mark all read' });
      const close = screen.getByRole('button', { name: 'Close' });
      expect(title).toHaveStyle({ color: CUSTOMER_SURFACE.text });
      expect(markAll).toHaveStyle({ minHeight: '44px', color: CUSTOMER_SURFACE.text });
      expect(close).toHaveStyle({ width: '44px', height: '44px', color: CUSTOMER_SURFACE.text });
      // A customer has one list, so no Account / What's new tab bar.
      expect(screen.queryByRole('button', { name: 'Account' })).toBeNull();
      expect(screen.queryByRole('button', { name: "What's new" })).toBeNull();
      expect(screen.queryByText('Nothing new right now')).toBeNull();
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: original });
    }
  });

  it('keeps the mobile floating panel inside both horizontal safe areas', async () => {
    const original = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    try {
      render(<NotificationBell type="customer" />);
      fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
      const panel = await screen.findByRole('dialog', { name: 'Notifications' });
      expect(document.documentElement.style.overflow).toBe('hidden');
      expect(document.body.style.position).toBe('');
      expect(document.body.style.top).toBe('');
      // jsdom reorders env()'s fallback while serializing the declaration.
      expect(panel.style.left).toMatch(/^calc\(10px \+ env\(/);
      expect(panel.style.left).toContain('safe-area-inset-left');
      expect(panel.style.right).toMatch(/^calc\(10px \+ env\(/);
      expect(panel.style.right).toContain('safe-area-inset-right');
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: original });
    }
  });

  it('keeps the landscape customer sheet above the bottom navigation through 899px', async () => {
    const original = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 844 });
    try {
      render(<NotificationBell type="customer" />);
      fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
      const panel = await screen.findByRole('dialog', { name: 'Notifications' });
      expect(panel.style.bottom).toContain('safe-area-inset-bottom');
      expect(panel.style.bottom).toContain('--portal-bottom-nav-height');
      expect(panel.style.left).toContain('safe-area-inset-left');
      expect(panel.style.right).toContain('safe-area-inset-right');
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: original });
    }
  });

  it('keeps the desktop floating panel inside the top, right, and bottom safe areas', async () => {
    const original = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 });
    try {
      render(<NotificationBell type="customer" />);
      fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
      const panel = await screen.findByRole('dialog', { name: 'Notifications' });
      expect(panel.style.top).toMatch(/^calc\(12px \+ env\(/);
      expect(panel.style.top).toContain('safe-area-inset-top');
      expect(panel.style.right).toMatch(/^calc\(12px \+ env\(/);
      expect(panel.style.right).toContain('safe-area-inset-right');
      expect(panel.style.bottom).toMatch(/^calc\(12px \+ env\(/);
      expect(panel.style.bottom).toContain('safe-area-inset-bottom');
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: original });
    }
  });
});

// Admin-alerts-brevity scope (owner ruling 2026-09-28): a legacy ops_digest
// row's ACT:/FIX:/etc. prefix is stripped for display, a small "Needs you"
// / "Broken" chip reflects metadata.kind, and a click on a row whose link
// is the shared Activity feed carries a `focus=<id>` param so that feed can
// jump straight to the item.
describe('NotificationBell _test helpers (pure)', () => {
  it('displayTitle strips a legacy prefix only for ops_digest rows', () => {
    expect(_test.displayTitle({ category: 'ops_digest', title: 'ACT: something' })).toBe('something');
    expect(_test.displayTitle({ category: 'ops_digest', title: 'FIX: broken thing' })).toBe('broken thing');
    expect(_test.displayTitle({ category: 'ops_digest', title: '[Review] a draft' })).toBe('a draft');
    // A new-format row never carries a prefix — untouched either way.
    expect(_test.displayTitle({ category: 'ops_digest', title: 'Schedule — a call promise slipped' }))
      .toBe('Schedule — a call promise slipped');
    // Non-digest categories are never touched, even if they happen to start
    // with the same letters.
    expect(_test.displayTitle({ category: 'alert', title: 'ACT: not a digest' })).toBe('ACT: not a digest');
  });

  it('digestKindChip reads metadata.kind for ops_digest rows only', () => {
    expect(_test.digestKindChip({ category: 'ops_digest', metadata: { kind: 'ACT' } })).toEqual({ label: 'Needs you' });
    expect(_test.digestKindChip({ category: 'ops_digest', metadata: { kind: 'REVIEW' } })).toEqual({ label: 'Needs you' });
    expect(_test.digestKindChip({ category: 'ops_digest', metadata: { kind: 'FIX' } })).toEqual({ label: 'Broken' });
    expect(_test.digestKindChip({ category: 'ops_digest', metadata: { kind: 'FYI' } })).toBeNull();
    expect(_test.digestKindChip({ category: 'ops_digest', metadata: null })).toBeNull(); // legacy row, no chip
    expect(_test.digestKindChip({ category: 'alert', metadata: { kind: 'ACT' } })).toBeNull(); // non-digest, never a chip
  });

  it('digestKindChip parses a stringified metadata column', () => {
    expect(_test.digestKindChip({ category: 'ops_digest', metadata: JSON.stringify({ kind: 'FIX' }) })).toEqual({ label: 'Broken' });
  });

  it('linkFor appends &focus=<id> only for an ops_digest row pointed at the shared Activity feed', () => {
    expect(_test.linkFor({ id: 42, category: 'ops_digest', link: '/admin/agents?tab=activity' }))
      .toBe('/admin/agents?tab=activity&focus=42');
    // A more specific admin page is left alone.
    expect(_test.linkFor({ id: 42, category: 'ops_digest', link: '/admin/invoices' })).toBe('/admin/invoices');
    // Non-digest categories are never touched.
    expect(_test.linkFor({ id: 42, category: 'alert', link: '/admin/agents?tab=activity' })).toBe('/admin/agents?tab=activity');
    // No link at all stays falsy.
    expect(_test.linkFor({ id: 42, category: 'ops_digest', link: null })).toBeNull();
  });
});

describe('NotificationBell admin desktop — digest chip + prefix strip', () => {
  it('shows the "Needs you" / "Broken" chip and strips a legacy prefix, and a LONG title still ellipsizes with the chip visible', async () => {
    const longTitle = 'ACT: ' + 'a very long legacy ops digest title that would overflow the row '.repeat(3).trim();
    global.fetch = vi.fn(async (url) => {
      if (String(url).includes('/unread-count')) return jsonResponse({ count: 2 });
      return jsonResponse({
        notifications: [
          { id: 'd1', category: 'ops_digest', title: longTitle, body: null, metadata: { kind: 'ACT' }, created_at: new Date().toISOString(), read_at: null, link: null },
          { id: 'd2', category: 'ops_digest', title: 'Sends — duplicate detection failing', body: null, metadata: { kind: 'FIX' }, created_at: new Date().toISOString(), read_at: null, link: null },
        ],
        hasMore: false,
      });
    });
    render(<NotificationBell type="admin" />);
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    await screen.findByText('Needs you');
    expect(screen.getByText('Broken')).toBeInTheDocument();
    // The legacy "ACT: " prefix is gone from the displayed title.
    expect(screen.queryByText(longTitle)).toBeNull();
    expect(screen.getByTitle(longTitle.replace(/^ACT: /, ''))).toBeInTheDocument();
    // Both chips render alongside their (possibly very long) titles.
    expect(screen.getByText('Sends — duplicate detection failing')).toBeInTheDocument();
  });
});

describe('NotificationBell admin MOBILE path (<768px) — same digest treatment', () => {
  // The owner reads the admin bell on a phone too: isMobile ({@link
  // NotificationBell}'s ternary at ~line 516) serves BOTH admin and
  // customer under 768px, so the digest chip/prefix-strip/focus-link must
  // work there as well, not just the desktop dropdown.
  it('strips a legacy prefix, shows the kind chip, and appends &focus= on a phone-width admin bell', async () => {
    const previousWidth = window.innerWidth;
    const previousLocation = window.location;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    global.fetch = vi.fn(async (url) => {
      if (String(url).includes('/unread-count')) return jsonResponse({ count: 1 });
      return jsonResponse({
        notifications: [{
          id: 'd9', category: 'ops_digest', title: 'ACT: 3 promised quotes never went out',
          body: null, metadata: { kind: 'ACT' }, created_at: new Date().toISOString(), read_at: null,
          link: '/admin/agents?tab=activity',
        }],
      });
    });
    try {
      render(<NotificationBell type="admin" />);
      fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
      await screen.findByText('Needs you');
      // Legacy "ACT: " prefix is stripped for display.
      expect(screen.queryByText('ACT: 3 promised quotes never went out')).toBeNull();
      const row = await screen.findByText('3 promised quotes never went out');
      const hrefSpy = vi.fn();
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: { ...window.location, set href(v) { hrefSpy(v); } },
      });
      fireEvent.click(row);
      await waitFor(() => expect(hrefSpy).toHaveBeenCalledWith('/admin/agents?tab=activity&focus=d9'));
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: previousWidth });
      Object.defineProperty(window, 'location', { configurable: true, value: previousLocation });
    }
  });
});

describe('NotificationBell "Full report" link (codex r3 P0 on #5236)', () => {
  const { reportLinkFor } = _test;

  it('points a mapped or linkless ops_digest row at its focused Activity item, and nothing else', () => {
    expect(reportLinkFor({ id: 'd1', category: 'ops_digest', link: '/admin/communications' }))
      .toBe('/admin/agents?tab=activity&focus=d1');
    expect(reportLinkFor({ id: 'd2', category: 'ops_digest', link: null }))
      .toBe('/admin/agents?tab=activity&focus=d2');
    // The row's own tap already opens the report.
    expect(reportLinkFor({ id: 'd3', category: 'ops_digest', link: '/admin/agents?tab=activity' })).toBeNull();
    // Never on a non-digest row.
    expect(reportLinkFor({ id: 'r1', category: 'review', link: '/admin/reviews' })).toBeNull();
  });

  it('opens the report without following the row to its mapped work page', async () => {
    const previousLocation = window.location;
    global.fetch = vi.fn(async (url) => {
      if (String(url).includes('/unread-count')) return jsonResponse({ count: 1 });
      if (String(url).includes('/read')) return jsonResponse({ success: true });
      return jsonResponse({
        notifications: [{
          id: 'd7', category: 'ops_digest', title: 'Comms — 7 callbacks waiting',
          body: 'Plus 93 unanswered texts.', metadata: { kind: 'ACT' },
          created_at: new Date().toISOString(), read_at: null, link: '/admin/communications',
        }],
      });
    });
    const hrefSpy = vi.fn();
    try {
      render(<NotificationBell type="admin" />);
      fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
      expect(screen.queryByRole('button', { name: 'Full report' })).toBeNull();
      fireEvent.click(await screen.findByRole('button', { name: 'More actions' }));
      const report = await screen.findByRole('button', { name: 'Full report' });
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: { ...window.location, set href(v) { hrefSpy(v); } },
      });
      fireEvent.click(report);
      await waitFor(() => expect(hrefSpy).toHaveBeenCalledWith('/admin/agents?tab=activity&focus=d7'));
      expect(hrefSpy).not.toHaveBeenCalledWith('/admin/communications');
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: previousLocation });
    }
  });

  it('leaves a customer row on a phone unclamped and without a report link', async () => {
    const previousWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    const longBody = 'Your technician is on the way and will arrive within the window you picked. '.repeat(3).trim();
    global.fetch = vi.fn(async (url) => {
      if (String(url).includes('/unread-count')) return jsonResponse({ count: 1 });
      return jsonResponse({
        notifications: [{
          id: 'c1', category: 'appointment', title: 'On the way', body: longBody,
          created_at: new Date().toISOString(), read_at: null, link: null,
        }],
      });
    });
    try {
      render(<NotificationBell type="customer" customerId="cust-1" />);
      fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
      const body = await screen.findByText(longBody);
      expect(body.style.WebkitLineClamp || '').toBe('');
      expect(screen.queryByRole('button', { name: 'Full report' })).toBeNull();
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: previousWidth });
    }
  });
});

describe('NotificationBell WDO "Start termite quote" draft action', () => {
  const { draftQuoteLinkFor } = _test;

  it('accepts safe relative /admin/ draftQuoteLink on admin rows only', () => {
    const url = '/admin/estimates?new=1&customerId=c-1&serviceInterest=termite_treatment';
    expect(draftQuoteLinkFor({ id: 'w1', metadata: { draftQuoteLink: url } }, 'admin')).toBe(url);
    expect(draftQuoteLinkFor({ id: 'w1', metadata: { draftQuoteLink: url } }, 'customer')).toBeNull();
    expect(draftQuoteLinkFor({ id: 'w2', metadata: { draftQuoteLink: 'https://evil.example' } }, 'admin')).toBeNull();
  });

  it('renders a visible Start termite quote button that opens draftQuoteLink without following the project link', async () => {
    const previousLocation = window.location;
    const draftUrl = '/admin/estimates?new=1&customerId=c-42&serviceInterest=termite_treatment';
    global.fetch = vi.fn(async (url) => {
      if (String(url).includes('/unread-count')) return jsonResponse({ count: 1 });
      if (String(url).includes('/read')) return jsonResponse({ success: true });
      return jsonResponse({
        notifications: [{
          id: 'wdo-1',
          category: 'estimate',
          title: 'Estimates — Quote WDO treatment for Taylor B.',
          body: 'WDO inspection found visible WDO evidence with no treatment quote on file.',
          metadata: { draftQuoteLink: draftUrl },
          created_at: new Date().toISOString(),
          read_at: null,
          link: '/admin/projects?projectId=p-42',
        }],
      });
    });
    const hrefSpy = vi.fn();
    try {
      render(<NotificationBell type="admin" />);
      fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
      const btn = await screen.findByRole('button', { name: 'Quote' });
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: { ...window.location, set href(v) { hrefSpy(v); } },
      });
      fireEvent.click(btn);
      await waitFor(() => expect(hrefSpy).toHaveBeenCalledWith(draftUrl));
      expect(hrefSpy).not.toHaveBeenCalledWith('/admin/projects?projectId=p-42');
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: previousLocation });
    }
  });
});

describe('NotificationBell admin "Show full text" (brevity guard detail)', () => {
  const FULL = 'Follow-up promises overdue:\n• first item nobody answered\n• second item nobody answered';
  const rows = () => ([
    { id: 'f1', category: 'follow_up', title: 'Follow-ups overdue', body: 'Follow-up promises overdue…', detail: FULL,
      created_at: new Date().toISOString(), read_at: null, link: '/admin/communications' },
    { id: 'f2', category: 'ops_digest', title: 'Comms digest', body: 'Short.', detail: 'Digest report text',
      metadata: { kind: 'ACT' }, created_at: new Date().toISOString(), read_at: null, link: '/admin/communications' },
    { id: 'f3', category: 'follow_up', title: 'Short alert', body: 'Short body.', detail: null,
      created_at: new Date().toISOString(), read_at: null, link: null },
  ]);
  const setup = () => {
    global.fetch = vi.fn(async (url) => {
      if (String(url).includes('/unread-count')) return jsonResponse({ count: 3 });
      if (String(url).includes('/read')) return jsonResponse({ success: true });
      return jsonResponse({ notifications: rows() });
    });
  };

  it('is offered only on a non-digest admin row that has a detail', () => {
    const { fullTextFor } = _test;
    const [long, digest, short] = rows();
    expect(fullTextFor(long, 'admin')).toBe(FULL);
    expect(fullTextFor(digest, 'admin')).toBeNull();
    expect(fullTextFor(short, 'admin')).toBeNull();
    expect(fullTextFor(long, 'customer')).toBeNull();
  });

  it.each([['desktop', 1280], ['phone', 390]])('expands and collapses the full text without navigating or marking read (%s)', async (_label, width) => {
    const previousWidth = window.innerWidth;
    const previousLocation = window.location;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    setup();
    const hrefSpy = vi.fn();
    try {
      render(<NotificationBell type="admin" />);
      fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
      // Every row with text has More with Show full text: the card clamps its title, quote and body (owner 2026-12-21).
      const moreButtons = await screen.findAllByRole('button', { name: 'More actions' });
      expect(moreButtons).toHaveLength(3);
      for (const btn of moreButtons) fireEvent.click(btn);
      const toggles = await screen.findAllByRole('button', { name: 'Show full text' });
      expect(toggles).toHaveLength(3);
      // f1 (first) holds the stored detail; the digest row also keeps "Full report".
      const toggle = toggles[0];
      expect(screen.getByRole('button', { name: 'Full report' })).toBeInTheDocument();
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: { ...window.location, set href(v) { hrefSpy(v); } },
      });
      fireEvent.click(toggle);
      const text = await screen.findByText((_c, el) => el?.textContent === FULL && el.classList.contains('admin-bell-full-detail'));
      expect(text).toBeInTheDocument();
      fireEvent.click(text);
      fireEvent.click(screen.getByRole('button', { name: 'Hide full text' }));
      expect(screen.queryByText((_c, el) => el?.textContent === FULL && el.classList.contains('admin-bell-full-detail'))).toBeNull();
      expect(hrefSpy).not.toHaveBeenCalled();
      expect(global.fetch.mock.calls.some(([url]) => String(url).includes('/read'))).toBe(false);
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: previousWidth });
      Object.defineProperty(window, 'location', { configurable: true, value: previousLocation });
    }
  });
});

describe('NotificationBell admin customer line', () => {
  const CUSTOMER_ID = '00000000-0000-4000-8000-0000000000c1';
  const DETAIL = 'The accepted pest control plan calls for quarterly service (4 applications). The linked schedule has 5 working/completed applications.';
  const rows = () => ([
    { id: 'w1', category: 'alert', title: 'Accepted recurring plan needs schedule review', body: 'The accepted pest control plan calls for…',
      detail: DETAIL, customer: { id: CUSTOMER_ID, name: 'Jane Doe' }, version: 'a'.repeat(32),
      created_at: new Date().toISOString(), read_at: null, link: `/admin/customers?customerId=${CUSTOMER_ID}` },
    { id: 'w2', category: 'schedule', title: 'Schedule — book Diane Dizon\'s wasp removal', body: 'She confirmed Sat Oct 4 at 11:00.',
      customer: { id: null, name: 'Diane Dizon' }, version: 'b'.repeat(32),
      created_at: new Date().toISOString(), read_at: null, link: '/admin/dispatch' },
    { id: 'w3', category: 'follow_up', title: 'Follow-ups overdue', body: 'Follow-up promises overdue…', detail: 'Full follow-up list',
      created_at: new Date().toISOString(), read_at: null, link: '/admin/communications' },
  ]);
  const setup = ({ list = rows() } = {}) => {
    global.fetch = vi.fn(async (url) => {
      if (String(url).includes('/unread-count')) return jsonResponse({ count: 3 });
      if (String(url).includes('/read')) return jsonResponse({ success: true });
      return jsonResponse({ notifications: list });
    });
  };
  const withWidth = async (width, fn) => {
    const previousWidth = window.innerWidth;
    const previousLocation = window.location;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    const hrefSpy = vi.fn();
    Object.defineProperty(window, 'location', { configurable: true, value: { ...window.location, set href(v) { hrefSpy(v); } } });
    try {
      await fn(hrefSpy);
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: previousWidth });
      Object.defineProperty(window, 'location', { configurable: true, value: previousLocation });
    }
  };
  const open = () => fireEvent.click(screen.getByRole('button', { name: /notifications/i }));

  it('names the customer unless the title already does, and only on an admin row', () => {
    const { customerNameFor } = _test;
    const [plan, booking, plain] = rows();
    expect(customerNameFor(plan, 'admin')).toBe('Jane Doe');
    expect(customerNameFor(booking, 'admin')).toBeNull();
    expect(customerNameFor(plain, 'admin')).toBeNull();
    expect(customerNameFor(plan, 'customer')).toBeNull();
  });

  it.each([['desktop', 1280], ['phone', 390]])('shows the customer link and "Show full text" without navigating or marking read (%s)', async (_label, width) => {
    await withWidth(width, async (hrefSpy) => {
      setup();
      render(<NotificationBell type="admin" />);
      open();
      const customerLink = await screen.findByRole('link', { name: 'Jane Doe' });
      expect(customerLink).toHaveAttribute('href', `/admin/customers?customerId=${CUSTOMER_ID}`);
      expect(customerLink.closest('.admin-bell-meta-row')).not.toBeNull();
      const keepPage = (e) => e.preventDefault();
      document.addEventListener('click', keepPage, true);
      fireEvent.click(customerLink);
      document.removeEventListener('click', keepPage, true);
      const moreButtons = screen.getAllByRole('button', { name: 'More actions' });
      expect(moreButtons).toHaveLength(3);
      for (const btn of moreButtons) fireEvent.click(btn);
      expect(screen.getAllByRole('button', { name: 'Show full text' })).toHaveLength(3);
      expect(screen.queryByRole('button', { name: 'What to do' })).toBeNull();
      expect(hrefSpy).not.toHaveBeenCalled();
      expect(global.fetch.mock.calls.some(([url]) => /\/read$/.test(String(url)))).toBe(false);
    });
  });
});

describe('NotificationBell admin "Done" (docs/admin-notifications.md section 4.3)', () => {
  const staffToken = (role) => `h.${btoa(JSON.stringify({ role })).replace(/=+$/, '')}.s`;
  const rows = () => ([
    { id: 'd1', category: 'schedule', title: 'Schedule: price the series', body: 'Nothing priced.', link: '/admin/dispatch',
      created_at: new Date().toISOString(), read_at: null, version: '0123456789abcdef0123456789abcdef' },
    { id: 'live:overdue_invoices', category: 'alert', title: 'Overdue invoices', body: 'Three are overdue.', link: '/admin/invoices',
      created_at: new Date().toISOString(), read_at: null },
  ]);
  const setup = () => {
    localStorage.setItem('waves_admin_token', staffToken('admin'));
    global.fetch = vi.fn(async (url, options = {}) => {
      if (String(url).includes('/unread-count')) return jsonResponse({ count: 2 });
      if (options.method === 'PUT') return jsonResponse({ success: true, updated: true });
      return jsonResponse({ notifications: rows() });
    });
  };

  it.each([['desktop', 1280], ['phone', 390]])('marks a persisted admin row done, removes it, and does not navigate (%s)', async (_label, width) => {
    const previousWidth = window.innerWidth;
    const previousLocation = window.location;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    setup();
    const hrefSpy = vi.fn();
    try {
      render(<NotificationBell type="admin" />);
      fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
      // One Done only: the live overlay row has no persisted id.
      const done = await screen.findByRole('button', { name: 'Done' });
      expect(screen.getAllByRole('button', { name: 'Done' })).toHaveLength(1);
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: { ...window.location, set href(v) { hrefSpy(v); } },
      });
      fireEvent.click(done);
      await waitFor(() => expect(screen.queryByText('Schedule: price the series')).toBeNull());
      expect(screen.getByText('Overdue invoices')).toBeInTheDocument();
      const doneCall = global.fetch.mock.calls.find(([url, o]) => String(url).endsWith('/admin/notifications/d1/done') && o?.method === 'PUT');
      // Done names the content version the bell showed, so a refreshed row is not marked unseen.
      expect(JSON.parse(doneCall[1].body)).toEqual({ version: '0123456789abcdef0123456789abcdef' });
      // Done is not read: the row's own read call never fires.
      expect(global.fetch.mock.calls.some(([url]) => String(url).includes('/d1/read'))).toBe(false);
      expect(hrefSpy).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: previousWidth });
      Object.defineProperty(window, 'location', { configurable: true, value: previousLocation });
    }
  });

  it('Load more continues from the server cursor, not an offset, so rows done meanwhile skip nothing', async () => {
    localStorage.setItem('waves_admin_token', staffToken('admin'));
    const recent = Array.from({ length: 30 }, (_, i) => ({ ...NOTIFICATIONS[0], id: `recent-${i}`, title: `Recent alert ${i}`, read_at: new Date().toISOString() }));
    const cursor = '2026-09-30T11:31:00.000Z~00000000-0000-4000-8000-000000000029';
    global.fetch = vi.fn(async (url, options) => {
      if (String(url).includes('/unread-count')) return jsonResponse({ count: 0 });
      if (options?.method === 'PUT') return jsonResponse({ success: true, updated: true });
      if (String(url).includes('page=2')) return jsonResponse({ notifications: [], hasMore: false, next: null });
      return jsonResponse({ notifications: recent, hasMore: true, next: cursor });
    });
    render(<NotificationBell type="admin" />);
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    const [firstDone] = await screen.findAllByRole('button', { name: 'Done' });
    fireEvent.click(firstDone);
    await waitFor(() => expect(screen.queryByText('Recent alert 0')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(global.fetch.mock.calls.some(([url]) => String(url).includes(`page=2&before=${encodeURIComponent(cursor)}`))).toBe(true));
  });

  it('keeps the row and reports failure when the server refuses the done write, then clears on retry success', async () => {
    setup();
    let doneAttempts = 0;
    global.fetch.mockImplementation(async (url, options = {}) => {
      if (options.method === 'PUT' && String(url).endsWith('/d1/done')) {
        doneAttempts += 1;
        if (doneAttempts === 1) return { ok: false, status: 500, json: async () => ({}) };
        return jsonResponse({ success: true, updated: true });
      }
      if (String(url).includes('/unread-count')) return jsonResponse({ count: doneAttempts > 1 ? 1 : 2 });
      return jsonResponse({ notifications: rows() });
    });
    render(<NotificationBell type="admin" />);
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    fireEvent.click(await screen.findByRole('button', { name: 'Done' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Couldn\u2019t mark that alert done. Try again.');
    expect(screen.getByText('Schedule: price the series')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByText('Schedule: price the series')).toBeNull());
    expect(screen.queryByText(/couldn.t mark that alert done/i)).toBeNull();
    expect(doneAttempts).toBe(2);
  });

  it('keeps the row, reports CHANGED_NOTE, and re-fetches the list when the row changed since it was shown (409)', async () => {
    localStorage.setItem('waves_admin_token', staffToken('admin'));
    let listCalls = 0;
    global.fetch = vi.fn(async (url, options = {}) => {
      if (options.method === 'PUT') return { ok: false, status: 409, json: async () => ({ error: 'changed' }) };
      if (String(url).includes('/unread-count')) return jsonResponse({ count: 2 });
      listCalls += 1;
      return jsonResponse({ notifications: listCalls === 1 ? rows() : [{ ...rows()[0], title: 'Schedule: price two series', version: 'f'.repeat(32) }] });
    });
    render(<NotificationBell type="admin" />);
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    fireEvent.click(await screen.findByRole('button', { name: 'Done' }));
    expect(await screen.findByText('Schedule: price two series')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('That alert changed \u2014 the list was refreshed.');
    expect(screen.queryByText('Schedule: price the series')).toBeNull();
    expect(listCalls).toBe(2);
  });

  it('offers no Done on a customer bell', async () => {
    render(<NotificationBell type="customer" />);
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    await screen.findAllByText('Visit completed');
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull();
  });

  it('offers no Done to a technician role hint', async () => {
    setup();
    localStorage.setItem('waves_admin_token', staffToken('technician'));
    render(<NotificationBell type="admin" />);
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    await screen.findByText('Schedule: price the series');
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull();
  });
});

describe('NotificationBell admin "Recently done" (reopen an accidental Done)', () => {
  const staffToken = (role) => `h.${btoa(JSON.stringify({ role })).replace(/=+$/, '')}.s`;
  const alive = { id: 'a1', category: 'schedule', title: 'Open alert', body: 'Still open.', link: null, created_at: new Date().toISOString(), read_at: null };
  const doneRow = { id: 'd9', category: 'schedule', title: 'Closed by mistake', body: 'Oops.', link: null,
    created_at: new Date(Date.now() - 86400000).toISOString(), done_at: new Date(Date.now() - 5 * 60000).toISOString(), done_by: '1', resolution: null,
    done_at_token: '2026-09-30 12:00:00.123456+00', reopenable: true };

  const setup = () => {
    let reopened = false;
    global.fetch = vi.fn(async (url, options = {}) => {
      const u = String(url);
      if (u.includes('/unread-count')) return jsonResponse({ count: 1 });
      if (options.method === 'PUT') { reopened = true; return jsonResponse({ success: true, updated: true }); }
      if (u.endsWith('/admin/notifications/done')) return jsonResponse({ notifications: reopened ? [] : [doneRow] });
      return jsonResponse({ notifications: reopened ? [alive, { ...doneRow, done_at: null }] : [alive] });
    });
  };

  it('refreshes an expanded Recently done list after closing an alert', async () => {
    localStorage.setItem('waves_admin_token', staffToken('admin'));
    let closed = false;
    global.fetch = vi.fn(async (url, options = {}) => {
      if (String(url).includes('/unread-count')) return jsonResponse({ count: 0 });
      if (options.method === 'PUT') { closed = true; return jsonResponse({ success: true }); }
      if (String(url).endsWith('/notifications/done')) return jsonResponse({ notifications: closed ? [doneRow] : [] });
      return jsonResponse({ notifications: [alive] });
    });
    render(<NotificationBell type="admin" />);
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    fireEvent.click(await screen.findByRole('button', { name: 'Recently done' }));
    await screen.findByText(/Nothing marked done/);
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(await screen.findByRole('button', { name: 'Reopen' })).toBeVisible();
  });

  it.each([['desktop', 1280], ['phone', 390]])('lists a done row and reopens it (%s)', async (_label, width) => {
    const previousWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    localStorage.setItem('waves_admin_token', staffToken('admin'));
    setup();
    try {
      render(<NotificationBell type="admin" />);
      fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
      await screen.findByText('Open alert');
      fireEvent.click(screen.getByRole('button', { name: 'Recently done' }));
      expect(await screen.findByText('Closed by mistake')).toBeInTheDocument();
      expect(screen.getByText(/Marked done · 5m ago/)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Reopen' }));
      await waitFor(() => expect(global.fetch.mock.calls.some(([url, o]) => String(url).endsWith('/admin/notifications/d9/reopen') && o?.method === 'PUT')).toBe(true));
      // The reopen is fenced on the full-precision done_at token the list served.
      const put = global.fetch.mock.calls.find(([url, o]) => String(url).endsWith('/admin/notifications/d9/reopen') && o?.method === 'PUT');
      expect(JSON.parse(put[1].body)).toEqual({ doneAt: '2026-09-30 12:00:00.123456+00' });
      // Gone from the done list, back in the main list.
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Reopen' })).toBeNull());
      expect(await screen.findByText('Closed by mistake')).toBeInTheDocument();
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: previousWidth });
    }
  });

  it('offers Reopen only on a row a person closed: a system-closed row stays listed with its resolution and no button', async () => {
    localStorage.setItem('waves_admin_token', staffToken('admin'));
    const system = { ...doneRow, id: 'd-system', title: 'Cleared by the system', done_by: 'episodes', resolution: 'The condition that raised this alert cleared', reopenable: false };
    global.fetch = vi.fn(async (url) => {
      const u = String(url);
      if (u.includes('/unread-count')) return jsonResponse({ count: 0 });
      if (u.endsWith('/admin/notifications/done')) return jsonResponse({ notifications: [system] });
      return jsonResponse({ notifications: [alive] });
    });
    render(<NotificationBell type="admin" />);
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    await screen.findByText('Open alert');
    fireEvent.click(screen.getByRole('button', { name: 'Recently done' }));
    expect(await screen.findByText('Cleared by the system')).toBeInTheDocument();
    expect(screen.getByText(/The condition that raised this alert cleared/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reopen' })).toBeNull();
  });

  it('a Reopen from a stale list (409 changed) re-reads the done list and says so, without the generic error', async () => {
    localStorage.setItem('waves_admin_token', staffToken('admin'));
    let doneReads = 0;
    global.fetch = vi.fn(async (url, options = {}) => {
      const u = String(url);
      if (u.includes('/unread-count')) return jsonResponse({ count: 0 });
      if (options.method === 'PUT') return { ok: false, status: 409, json: async () => ({ error: 'changed' }) };
      if (u.endsWith('/admin/notifications/done')) {
        doneReads += 1;
        return jsonResponse({ notifications: [{ ...doneRow, done_at_token: doneReads > 1 ? '2026-09-30 12:30:00.654321+00' : doneRow.done_at_token }] });
      }
      return jsonResponse({ notifications: [alive] });
    });
    render(<NotificationBell type="admin" />);
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    await screen.findByText('Open alert');
    fireEvent.click(screen.getByRole('button', { name: 'Recently done' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Reopen' }));
    const note = await screen.findByText('That alert changed \u2014 the list was refreshed.');
    expect(note).toBeInTheDocument();
    expect(note).toHaveClass('admin-bell-done-sub');
    const css = fs.readFileSync(path.resolve(process.cwd(), 'src/styles/admin-bell.css'), 'utf8');
    expect(css).toMatch(/\.admin-bell-done-sub\s*\{[^}]*font-size:\s*14px/);
    expect(screen.queryByText(/couldn.t reopen/i)).toBeNull();
    await waitFor(() => expect(doneReads).toBe(2));
    expect(screen.getByRole('button', { name: 'Reopen' })).toBeInTheDocument();
  });

  it('Load more done continues from the server cursor and appends the older page', async () => {
    localStorage.setItem('waves_admin_token', staffToken('admin'));
    const cursor = '2026-09-30T10:00:00.000Z~00000000-0000-4000-8000-000000000001';
    const older = { ...doneRow, id: 'd-older', title: 'Older done alert' };
    global.fetch = vi.fn(async (url) => {
      const u = String(url);
      if (u.includes('/unread-count')) return jsonResponse({ count: 0 });
      if (u.includes('/admin/notifications/done?before=')) return jsonResponse({ notifications: [older], hasMore: false, next: null });
      if (u.endsWith('/admin/notifications/done')) return jsonResponse({ notifications: [doneRow], hasMore: true, next: cursor });
      return jsonResponse({ notifications: [alive] });
    });
    render(<NotificationBell type="admin" />);
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    await screen.findByText('Open alert');
    fireEvent.click(screen.getByRole('button', { name: 'Recently done' }));
    await screen.findByText('Closed by mistake');
    fireEvent.click(screen.getByRole('button', { name: 'Load more done' }));
    expect(await screen.findByText('Older done alert')).toBeInTheDocument();
    expect(screen.getByText('Closed by mistake')).toBeInTheDocument();
    expect(global.fetch.mock.calls.some(([url]) => String(url).endsWith(`/done?before=${encodeURIComponent(cursor)}`))).toBe(true);
    expect(screen.queryByRole('button', { name: 'Load more done' })).toBeNull();
  });

  it('shows a short inline error when the done list cannot load, and keeps the row when reopen fails', async () => {
    localStorage.setItem('waves_admin_token', staffToken('admin'));
    global.fetch = vi.fn(async (url, options = {}) => {
      const u = String(url);
      if (u.includes('/unread-count')) return jsonResponse({ count: 0 });
      if (u.endsWith('/admin/notifications/done')) return { ok: false, status: 500, json: async () => ({}) };
      return jsonResponse({ notifications: [alive] });
    });
    render(<NotificationBell type="admin" />);
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    await screen.findByText('Open alert');
    fireEvent.click(screen.getByRole('button', { name: 'Recently done' }));
    expect(await screen.findByText(/couldn.t load recently done/i)).toBeInTheDocument();

    global.fetch.mockImplementation(async (url, options = {}) => {
      const u = String(url);
      if (u.includes('/unread-count')) return jsonResponse({ count: 0 });
      if (options.method === 'PUT') return { ok: false, status: 500, json: async () => ({}) };
      if (u.endsWith('/admin/notifications/done')) return jsonResponse({ notifications: [doneRow] });
      return jsonResponse({ notifications: [alive] });
    });
    fireEvent.click(screen.getByRole('button', { name: 'Hide recently done' }));
    fireEvent.click(screen.getByRole('button', { name: 'Recently done' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Reopen' }));
    expect(await screen.findByText(/couldn.t reopen/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reopen' })).toBeInTheDocument();
  });

  it('clears stale done rows and cursor on a fresh 500, and retries inline', async () => {
    localStorage.setItem('waves_admin_token', staffToken('admin'));
    const cursor = '2026-09-30T10:00:00.000Z~00000000-0000-4000-8000-000000000001';
    const freshRow = { ...doneRow, id: 'd-fresh', title: 'Fresh done alert' };
    let doneReads = 0;
    global.fetch = vi.fn(async (url) => {
      const u = String(url);
      if (u.includes('/unread-count')) return jsonResponse({ count: 0 });
      if (u.includes('/admin/notifications/done')) {
        doneReads += 1;
        if (doneReads === 1) return jsonResponse({ notifications: [doneRow], hasMore: true, next: cursor });
        if (doneReads === 2) return { ok: false, status: 500, json: async () => ({}) };
        return jsonResponse({ notifications: [freshRow], hasMore: false, next: null });
      }
      return jsonResponse({ notifications: [alive] });
    });
    render(<NotificationBell type="admin" />);
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    await screen.findByText('Open alert');

    fireEvent.click(screen.getByRole('button', { name: 'Recently done' }));
    expect(await screen.findByText('Closed by mistake')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Load more done' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Hide recently done' }));
    fireEvent.click(screen.getByRole('button', { name: 'Recently done' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn.t load recently done/i);
    expect(screen.queryByText('Closed by mistake')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Load more done' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Fresh done alert')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(global.fetch.mock.calls.some(([url]) => String(url).includes('/done?before='))).toBe(false);
    expect(doneReads).toBe(3);
  });

  it('retains loaded done rows and cursor when Load more done fails, and retries the same cursor', async () => {
    localStorage.setItem('waves_admin_token', staffToken('admin'));
    const cursor = '2026-09-30T10:00:00.000Z~00000000-0000-4000-8000-000000000001';
    const older = { ...doneRow, id: 'd-older', title: 'Older done alert' };
    let moreAttempts = 0;
    global.fetch = vi.fn(async (url) => {
      const u = String(url);
      if (u.includes('/unread-count')) return jsonResponse({ count: 0 });
      if (u.includes('/admin/notifications/done?before=')) {
        moreAttempts += 1;
        if (moreAttempts === 1) return { ok: false, status: 500, json: async () => ({}) };
        return jsonResponse({ notifications: [older], hasMore: false, next: null });
      }
      if (u.endsWith('/admin/notifications/done')) return jsonResponse({ notifications: [doneRow], hasMore: true, next: cursor });
      return jsonResponse({ notifications: [alive] });
    });
    render(<NotificationBell type="admin" />);
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    await screen.findByText('Open alert');
    fireEvent.click(screen.getByRole('button', { name: 'Recently done' }));
    await screen.findByText('Closed by mistake');

    fireEvent.click(screen.getByRole('button', { name: 'Load more done' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn.t load recently done/i);
    expect(screen.getByText('Closed by mistake')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Older done alert')).toBeInTheDocument();
    expect(screen.getByText('Closed by mistake')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    const beforeCalls = global.fetch.mock.calls.filter(([url]) => String(url).endsWith(`/done?before=${encodeURIComponent(cursor)}`));
    expect(beforeCalls).toHaveLength(2);
  });

  it('ignores a stale Recently done response when a newer load already finished', async () => {
    localStorage.setItem('waves_admin_token', staffToken('admin'));
    const freshRow = { ...doneRow, id: 'd-newer', title: 'Newer done alert' };
    let finishFirst;
    let doneReads = 0;
    global.fetch = vi.fn(async (url) => {
      const u = String(url);
      if (u.includes('/unread-count')) return jsonResponse({ count: 0 });
      if (u.endsWith('/admin/notifications/done')) {
        doneReads += 1;
        if (doneReads === 1) return new Promise((resolve) => { finishFirst = resolve; });
        return jsonResponse({ notifications: [freshRow], hasMore: false, next: null });
      }
      return jsonResponse({ notifications: [alive] });
    });
    render(<NotificationBell type="admin" />);
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    await screen.findByText('Open alert');

    fireEvent.click(screen.getByRole('button', { name: 'Recently done' }));
    fireEvent.click(screen.getByRole('button', { name: 'Hide recently done' }));
    fireEvent.click(screen.getByRole('button', { name: 'Recently done' }));
    expect(await screen.findByText('Newer done alert')).toBeInTheDocument();

    await act(async () => { finishFirst({ ok: false, status: 500, json: async () => ({}) }); });
    expect(screen.getByText('Newer done alert')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('offers no toggle to a technician role hint or a customer bell', async () => {
    setup();
    localStorage.setItem('waves_admin_token', staffToken('technician'));
    render(<NotificationBell type="admin" />);
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    await screen.findByText('Open alert');
    expect(screen.queryByRole('button', { name: /recently done/i })).toBeNull();
    cleanup();
    localStorage.setItem('waves_admin_token', staffToken('admin'));
    render(<NotificationBell type="customer" />);
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    await screen.findAllByText('Open alert');
    expect(screen.queryByRole('button', { name: /recently done/i })).toBeNull();
  });
});

describe('NotificationBell admin "Mark all read" failures', () => {
  const staffToken = (role) => `h.${btoa(JSON.stringify({ role })).replace(/=+$/, '')}.s`;

  it('shows a header alert on rejected Mark all read, preserves unread count and unrelated undo notices, and clears on retry success', async () => {
    localStorage.setItem('waves_admin_token', staffToken('admin'));
    const version = '0123456789abcdef0123456789abcdef';
    let readAllAttempts = 0;
    let count = 2;
    global.fetch = vi.fn(async (url, options = {}) => {
      const u = String(url);
      if (u.includes('/unread-count')) return jsonResponse({ count });
      if (u.includes('/send-to-claude') && options.method === 'POST') {
        count = 1;
        return jsonResponse({ sent: true, at: '2026-12-19T12:00:00Z' });
      }
      if (u.endsWith('/admin/notifications/read-all') && options.method === 'PUT') {
        readAllAttempts += 1;
        if (readAllAttempts === 1) return { ok: false, status: 500, json: async () => ({}) };
        count = 0;
        return jsonResponse({ success: true });
      }
      return jsonResponse({
        notifications: [
          { id: 's1', category: 'ops_digest', title: 'Sendable alert', body: 'Needs review.', created_at: new Date().toISOString(), read_at: null, version, sendToClaude: true },
          { id: 's2', category: 'alert', title: 'Second unread alert', body: 'Still unread.', created_at: new Date().toISOString(), read_at: null, version },
        ],
      });
    });

    render(<NotificationBell type="admin" />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Notifications (2 unread)' })).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    await screen.findByText('Sendable alert');

    fireEvent.click(screen.getAllByRole('button', { name: 'More actions' })[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Send to Claude' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText('Sent to Claude.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Mark all read' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn\u2019t mark all read. Try again.');
    expect(screen.getByRole('button', { name: 'Notifications (1 unread)' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Mark all read' })).toBeInTheDocument();
    expect(screen.getByText('Sent to Claude.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Mark all read' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Mark all read' })).toBeNull());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('Sent to Claude.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument();
    expect(readAllAttempts).toBe(2);
  });

  it('clears the Mark all read failure when the admin panel closes and leaves the customer bell unchanged', async () => {
    localStorage.setItem('waves_admin_token', staffToken('admin'));
    global.fetch = vi.fn(async (url, options = {}) => {
      const u = String(url);
      if (u.includes('/unread-count')) return jsonResponse({ count: 2 });
      if (u.includes('/read-all') && options.method === 'PUT') return { ok: false, status: 500, json: async () => ({}) };
      return jsonResponse({ notifications: NOTIFICATIONS });
    });

    render(<NotificationBell type="admin" />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Notifications (2 unread)' })).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    fireEvent.click(await screen.findByRole('button', { name: 'Mark all read' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn\u2019t mark all read. Try again.');

    fireEvent.click(screen.getByRole('button', { name: /close/i }));
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    await screen.findByRole('dialog', { name: 'Notifications' });
    expect(screen.queryByText(/couldn.t mark all read/i)).toBeNull();

    cleanup();
    render(<NotificationBell type="customer" customerId="cust-1" />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Notifications (2 unread)' })).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    fireEvent.click(await screen.findByRole('button', { name: 'Mark all read' }));
    await act(async () => {});
    expect(screen.queryByText(/couldn.t mark all read/i)).toBeNull();
  });
});

describe('NotificationBell admin row buttons (actions)', () => {
  const VERSION = '0123456789abcdef0123456789abcdef';
  const rows = () => ([
    { id: 'r1', category: 'referral', title: 'Possible referral: Fixture Friend', body: 'Came in through a link.', link: '/admin/referrals?tab=queue',
      created_at: new Date().toISOString(), read_at: null, version: VERSION,
      actions: [
        { id: 'confirm-referrer', label: 'Confirm Fixture Referrer', prompt: 'Confirm Fixture Referrer as the referrer?' },
        { id: 'not-referral', label: 'Not a referral' },
      ] },
    { id: 'live:overdue_invoices', category: 'alert', title: 'Overdue invoices', body: 'Three are overdue.', link: null,
      created_at: new Date().toISOString(), read_at: null, actions: [{ id: 'nope', label: 'Should not show' }] },
  ]);
  const actionUrl = (id) => `/api/admin/notifications/r1/actions/${id}`;
  const postCalls = () => global.fetch.mock.calls.filter(([, o]) => o?.method === 'POST');
  // postResponse: what the action POST answers; list(): rows for each list read.
  const setup = ({ postResponse, list = rows } = {}) => {
    global.fetch = vi.fn(async (url, options = {}) => {
      if (options.method === 'POST') return postResponse ? postResponse() : { ok: true, status: 200, json: async () => ({ success: true, message: 'Done.' }) };
      if (options.method === 'PUT') return jsonResponse({ success: true });
      if (String(url).includes('/unread-count')) return jsonResponse({ count: 2 });
      return jsonResponse({ notifications: list() });
    });
  };
  const failure = (status, body) => () => ({ ok: false, status, json: async () => body });
  const openBell = async () => {
    render(<NotificationBell type="admin" />);
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    await screen.findByText('Possible referral: Fixture Friend');
  };

  it('keeps only usable actions, and none on a live row or a customer bell', () => {
    const { actionsFor } = _test;
    const [persisted, live] = rows();
    expect(actionsFor(persisted, 'admin').map((a) => a.id)).toEqual(['confirm-referrer', 'not-referral']);
    expect(actionsFor(live, 'admin')).toEqual([]);
    expect(actionsFor(persisted, 'customer')).toEqual([]);
    expect(actionsFor({ ...persisted, actions: undefined }, 'admin')).toEqual([]);
    expect(actionsFor({ ...persisted, actions: [{ id: 'x' }, null, { label: 'y' }] }, 'admin')).toEqual([]);
  });

  it.each([['desktop', 1280], ['phone', 390]])('shows the server buttons on a persisted admin row only (%s)', async (_label, width) => {
    const previousWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    setup();
    try {
      await openBell();
      const primary = screen.getByRole('button', { name: 'Confirm Fixture Referrer' });
      const secondary = screen.getByRole('button', { name: 'Not a referral' });
      // Every row action looks the same (owner 2026-12-21).
      expect(primary).toHaveClass('admin-bell-btn--primary');
      expect(secondary).toHaveClass('admin-bell-btn--primary');
      expect(screen.queryByRole('button', { name: 'Should not show' })).toBeNull();
      const dialog = screen.getByRole('dialog', { name: 'Notifications' });
      expect(dialog).toHaveClass(width === 390 ? 'admin-bell-panel--mobile' : 'admin-bell-panel--desktop');
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: previousWidth });
    }
  });

  it('shows no buttons on a customer bell', async () => {
    setup();
    render(<NotificationBell type="customer" />);
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    await screen.findByText('Possible referral: Fixture Friend');
    expect(screen.queryByRole('button', { name: 'Confirm Fixture Referrer' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Not a referral' })).toBeNull();
  });

  it('asks first when the button has a prompt, Cancel restores, and the second tap posts with the version', async () => {
    setup();
    await openBell();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Fixture Referrer' }));
    expect(screen.getByText('Confirm Fixture Referrer as the referrer?')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Not a referral' })).toBeNull();
    expect(postCalls()).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByText('Confirm Fixture Referrer as the referrer?')).toBeNull();
    expect(screen.getByRole('button', { name: 'Not a referral' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Confirm Fixture Referrer' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Fixture Referrer' }));
    await waitFor(() => expect(postCalls()).toHaveLength(1));
    const [url, options] = postCalls()[0];
    expect(url).toBe(actionUrl('confirm-referrer'));
    expect(JSON.parse(options.body)).toEqual({ version: VERSION });
  });

  it('sends a button without a prompt on the first tap, disables the row while it runs, and ignores a second tap', async () => {
    let release;
    setup({ postResponse: () => new Promise((resolve) => { release = () => resolve({ ok: true, status: 200, json: async () => ({ success: true, message: 'Marked.' }) }); }) });
    await openBell();
    const secondary = screen.getByRole('button', { name: 'Not a referral' });
    fireEvent.click(secondary);
    await waitFor(() => expect(screen.getByRole('button', { name: '…' })).toBeDisabled());
    expect(screen.getByRole('button', { name: 'Confirm Fixture Referrer' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '…' }));
    expect(postCalls()).toHaveLength(1);
    expect(postCalls()[0][0]).toBe(actionUrl('not-referral'));
    release();
    await waitFor(() => expect(screen.queryByText('Possible referral: Fixture Friend')).toBeNull());
  });

  it.each([['desktop', 1280], ['phone', 390]])('removes the row and shows the server message on success, then clears it when the panel closes (%s)', async (_label, width) => {
    const previousWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    setup({ postResponse: () => ({ ok: true, status: 200, json: async () => ({ success: true, message: 'Referral confirmed. $25 credited to both accounts.' }) }) });
    try {
      await openBell();
      fireEvent.click(screen.getByRole('button', { name: 'Not a referral' }));
      expect(await screen.findByRole('status')).toHaveTextContent('Referral confirmed. $25 credited to both accounts.');
      expect(screen.queryByText('Possible referral: Fixture Friend')).toBeNull();
      expect(screen.getByText('Overdue invoices')).toBeInTheDocument();
      expect(global.fetch.mock.calls.some(([url]) => String(url).includes('/unread-count'))).toBe(true);
      fireEvent.click(screen.getByRole('button', { name: /^close/i }));
      fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
      await screen.findByText('Overdue invoices');
      expect(screen.queryByRole('status')).toBeNull();
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: previousWidth });
    }
  });

  it('keeps the row, re-reads the list and shows the message when the step leaves the row open (Call)', async () => {
    let listCalls = 0;
    setup({
      postResponse: () => ({ ok: true, status: 200, json: async () => ({ success: true, open: true, message: 'Calling your phone now. Press 1 to connect.' }) }),
      list: () => { listCalls += 1; return rows(); },
    });
    await openBell();
    fireEvent.click(screen.getByRole('button', { name: 'Not a referral' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Calling your phone now. Press 1 to connect.');
    await waitFor(() => expect(listCalls).toBe(2));
    expect(screen.getByText('Possible referral: Fixture Friend')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('on 409 changed, re-reads the list and says the alert changed', async () => {
    let listCalls = 0;
    setup({
      postResponse: failure(409, { error: 'changed' }),
      list: () => { listCalls += 1; return listCalls === 1 ? rows() : [{ ...rows()[0], title: 'Possible referral: Updated Friend' }]; },
    });
    await openBell();
    fireEvent.click(screen.getByRole('button', { name: 'Not a referral' }));
    expect(await screen.findByText('Possible referral: Updated Friend')).toBeInTheDocument();
    expect(listCalls).toBe(2);
    expect(screen.getByRole('status')).toHaveTextContent('That alert changed — the list was refreshed.');
  });

  it('on any other 409, re-reads the list and shows the server message (or a fallback)', async () => {
    setup({ postResponse: failure(409, { error: 'already_handled', message: 'Someone already confirmed that referral.' }) });
    await openBell();
    fireEvent.click(screen.getByRole('button', { name: 'Not a referral' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Someone already confirmed that referral.');
    cleanup();

    setup({ postResponse: failure(409, { error: 'already_handled' }) });
    await openBell();
    fireEvent.click(screen.getByRole('button', { name: 'Not a referral' }));
    expect(await screen.findByRole('status')).toHaveTextContent('That alert was already handled.');
  });

  it('keeps the row and shows an inline error on a 500 or a network failure', async () => {
    setup({ postResponse: failure(500, {}) });
    await openBell();
    fireEvent.click(screen.getByRole('button', { name: 'Not a referral' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't do that. Try again.");
    expect(screen.getByText('Possible referral: Fixture Friend')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Not a referral' })).not.toBeDisabled();
    expect(screen.queryByRole('status')).toBeNull();
    cleanup();

    setup({ postResponse: () => { throw new TypeError('network down'); } });
    await openBell();
    fireEvent.click(screen.getByRole('button', { name: 'Not a referral' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't do that. Try again.");
  });

  it.each([['desktop', 1280], ['phone', 390]])('a tap never navigates or marks the row read (%s)', async (_label, width) => {
    const previousWidth = window.innerWidth;
    const previousLocation = window.location;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    setup();
    const hrefSpy = vi.fn();
    try {
      await openBell();
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: { ...window.location, set href(v) { hrefSpy(v); } },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Confirm Fixture Referrer' }));
      fireEvent.keyDown(screen.getByRole('button', { name: 'Cancel' }), { key: 'Enter' });
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      fireEvent.click(screen.getByRole('button', { name: 'Not a referral' }));
      await waitFor(() => expect(postCalls()).toHaveLength(1));
      expect(hrefSpy).not.toHaveBeenCalled();
      expect(global.fetch.mock.calls.some(([url]) => String(url).includes('/read'))).toBe(false);
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: previousWidth });
      Object.defineProperty(window, 'location', { configurable: true, value: previousLocation });
    }
  });
});

// The Call on the Waves Admin push: the app opens the portal with ?alertCall=<row id>.<version> and the bell runs that
// row's Call through the row-button POST (server alert-call-button.js pushCallAction).
describe('NotificationBell push Call (Waves Admin app)', () => {
  const ROW = '00000000-0000-4000-8000-0000000000a1';
  const VERSION = '0123456789abcdef0123456789abcdef';
  const posts = () => global.fetch.mock.calls.filter(([, o]) => o?.method === 'POST');
  const inApp = () => { window.webkit = { messageHandlers: { wavesAdmin: { postMessage: vi.fn() } } }; };
  const setup = (postResponse) => {
    global.fetch = vi.fn(async (url, options = {}) => {
      if (options.method === 'POST') return postResponse();
      if (String(url).includes('/unread-count')) return jsonResponse({ count: 0 });
      if (String(url).includes('/push/status')) return jsonResponse({ available: true });
      return jsonResponse({ notifications: [] });
    });
  };
  beforeEach(() => {
    inApp();
    window.history.replaceState(null, '', `/admin?tab=x&alertCall=${ROW}.${VERSION}#top`);
  });
  afterEach(() => {
    delete window.webkit;
    window.history.replaceState(null, '', '/');
  });

  it('runs the row\'s Call once, shows the answer in the open panel, and leaves the address', async () => {
    setup(() => ({ ok: true, status: 200, json: async () => ({ success: true, open: true, message: 'Calling your phone now. Press 1 to connect.' }) }));
    render(<NotificationBell type="admin" />);
    expect(await screen.findByRole('status')).toHaveTextContent('Calling your phone now. Press 1 to connect.');
    expect(posts()).toHaveLength(1);
    const [url, options] = posts()[0];
    expect(url).toBe(`/api/admin/notifications/${ROW}/actions/call`);
    expect(JSON.parse(options.body)).toEqual({ version: VERSION });
    expect(window.location.search).toBe('?tab=x');
    expect(window.location.hash).toBe('#top');
    // A second bell on the page finds nothing left to run.
    render(<NotificationBell type="admin" />);
    await act(async () => {});
    expect(posts()).toHaveLength(1);
  });

  it('while the page is open, the app\'s Call event runs once and is cancelled, so the app loads nothing', async () => {
    window.history.replaceState(null, '', '/admin');
    setup(() => ({ ok: true, status: 200, json: async () => ({ success: true, open: true, message: 'Calling your phone now. Press 1 to connect.' }) }));
    render(<NotificationBell type="admin" />);
    await act(async () => {});
    expect(posts()).toHaveLength(0);
    const send = (value) => {
      const event = new CustomEvent('wavesadmin:alertcall', { detail: { value }, cancelable: true });
      let notTaken;
      act(() => { notTaken = window.dispatchEvent(event); });
      return notTaken;
    };
    expect(send(`${ROW}.${VERSION}`)).toBe(false);
    expect(await screen.findByRole('status')).toHaveTextContent('Calling your phone now. Press 1 to connect.');
    expect(posts()).toHaveLength(1);
    expect(JSON.parse(posts()[0][1].body)).toEqual({ version: VERSION });
    // A value that is not a row and version is left for the app.
    expect(send('not-a-row')).toBe(true);
    expect(posts()).toHaveLength(1);
  });

  it('on the phone the call answer opens directly in the unified notification list', async () => {
    const original = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    try {
      window.history.replaceState(null, '', '/admin');
      setup(() => ({ ok: true, status: 200, json: async () => ({ success: true, open: true, message: 'Calling your phone now. Press 1 to connect.' }) }));
      render(<NotificationBell type="admin" />);
      fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
      expect(screen.queryByRole('button', { name: "What's new" })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Close' }));
      act(() => {
        window.dispatchEvent(new CustomEvent('wavesadmin:alertcall', { detail: { value: `${ROW}.${VERSION}` }, cancelable: true }));
      });
      expect(await screen.findByRole('status')).toHaveTextContent('Calling your phone now. Press 1 to connect.');
      expect(posts()).toHaveLength(1);
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: original });
    }
  });

  it('waits for the verified staff session: nothing is taken while it is checked, then the Call runs once', async () => {
    setup(() => ({ ok: true, status: 200, json: async () => ({ success: true, open: true, message: 'Calling your phone now. Press 1 to connect.' }) }));
    const { rerender } = render(<NotificationBell type="admin" sessionReady={false} />);
    await act(async () => {});
    expect(posts()).toHaveLength(0);
    expect(window.location.search).toContain('alertCall=');
    rerender(<NotificationBell type="admin" sessionReady />);
    expect(await screen.findByRole('status')).toHaveTextContent('Calling your phone now. Press 1 to connect.');
    expect(posts()).toHaveLength(1);
    expect(window.location.search).toBe('?tab=x');
  });

  it('the answer reaches the bell on screen when the bell that asked was mounted again meanwhile', async () => {
    let answer;
    setup(() => new Promise((resolve) => { answer = () => resolve({ ok: true, status: 200, json: async () => ({ success: true, open: true, message: 'Calling your phone now. Press 1 to connect.' }) }); }));
    const first = render(<NotificationBell type="admin" />);
    await waitFor(() => expect(posts()).toHaveLength(1));
    first.unmount();
    // The route or the layout mounts a new bell; the address no longer holds the Call.
    render(<NotificationBell type="admin" />);
    await act(async () => { answer(); });
    expect(await screen.findByRole('status')).toHaveTextContent('Calling your phone now. Press 1 to connect.');
    expect(posts()).toHaveLength(1);
  });

  it('an answer that landed while no bell was on screen shows on the next bell', async () => {
    let answer;
    setup(() => new Promise((resolve) => { answer = () => resolve({ ok: true, status: 200, json: async () => ({ success: true, open: true, message: 'Calling your phone now. Press 1 to connect.' }) }); }));
    const first = render(<NotificationBell type="admin" />);
    await waitFor(() => expect(posts()).toHaveLength(1));
    first.unmount();
    await act(async () => { answer(); });
    render(<NotificationBell type="admin" />);
    expect(await screen.findByRole('status')).toHaveTextContent('Calling your phone now. Press 1 to connect.');
  });

  it('a changed row says so; any other failure says the call did not start', async () => {
    setup(() => ({ ok: false, status: 409, json: async () => ({ error: 'changed' }) }));
    render(<NotificationBell type="admin" />);
    expect(await screen.findByRole('status')).toHaveTextContent('That alert changed — the list was refreshed.');
    cleanup();
    window.history.replaceState(null, '', `/admin?alertCall=${ROW}.${VERSION}`);
    setup(() => ({ ok: false, status: 500, json: async () => ({}) }));
    render(<NotificationBell type="admin" />);
    expect(await screen.findByRole('status')).toHaveTextContent('Couldn’t start that call. Open the alert to call.');
  });

  it('outside the app nothing runs and the address keeps the param; a malformed value runs nothing', async () => {
    delete window.webkit;
    setup(() => ({ ok: true, status: 200, json: async () => ({ success: true, open: true, message: 'x' }) }));
    render(<NotificationBell type="admin" />);
    await act(async () => {});
    expect(posts()).toHaveLength(0);
    expect(window.location.search).toContain('alertCall=');
    cleanup();
    inApp();
    window.history.replaceState(null, '', '/admin?alertCall=not-a-row');
    render(<NotificationBell type="admin" />);
    await act(async () => {});
    expect(posts()).toHaveLength(0);
    expect(window.location.search).toBe('');
  });
});

// The 8 AM banner (server morning-banner.js) opens /admin/dashboard?bell=open: the bell opens its list, then takes the
// param out of the address without a reload.
describe('NotificationBell 8 AM banner link (?bell=open)', () => {
  const panelOpen = () => screen.queryByRole('button', { name: 'Close notifications' });
  const listReads = () => global.fetch.mock.calls.filter(([url]) => String(url).includes('/api/admin/notifications?limit=')).length;
  afterEach(() => { window.history.replaceState(null, '', '/'); });

  it('cold start: opens the list once, keeps the rest of the address, and never opens again', async () => {
    window.history.replaceState(null, '', '/admin/dashboard?bell=open&tab=x#top');
    render(<NotificationBell type="admin" />);
    expect(await screen.findByRole('button', { name: 'Close notifications' })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/admin/dashboard');
    expect(window.location.search).toBe('?tab=x');
    expect(window.location.hash).toBe('#top');
    await waitFor(() => expect(listReads()).toBe(1));
    // A second bell on the page finds nothing left in the address.
    cleanup();
    render(<NotificationBell type="admin" />);
    await act(async () => {});
    expect(panelOpen()).toBeNull();
  });

  it('waits for the verified staff session, then opens', async () => {
    window.history.replaceState(null, '', '/admin/dashboard?bell=open');
    const { rerender } = render(<NotificationBell type="admin" sessionReady={false} />);
    await act(async () => {});
    expect(panelOpen()).toBeNull();
    expect(window.location.search).toBe('?bell=open');
    rerender(<NotificationBell type="admin" sessionReady />);
    expect(await screen.findByRole('button', { name: 'Close notifications' })).toBeInTheDocument();
    expect(window.location.search).toBe('');
  });

  it('warm tap: opens without cancelling the app link, then clears the param once the router has navigated', async () => {
    window.history.replaceState(null, '', '/admin/today');
    render(<NotificationBell type="admin" />);
    await act(async () => {});
    expect(panelOpen()).toBeNull();
    // The layout's own listener: it cancels the event and navigates through the router.
    const layout = (event) => { event.preventDefault(); window.history.pushState(null, '', '/admin/dashboard?bell=open'); };
    window.addEventListener('wavesadmin:openlink', layout);
    try {
      const event = new CustomEvent('wavesadmin:openlink', { detail: { url: `${window.location.origin}/admin/dashboard?bell=open` }, cancelable: true });
      act(() => { window.dispatchEvent(event); });
      expect(await screen.findByRole('button', { name: 'Close notifications' })).toBeInTheDocument();
      await waitFor(() => expect(window.location.search).toBe(''));
      expect(window.location.pathname).toBe('/admin/dashboard');
    } finally {
      window.removeEventListener('wavesadmin:openlink', layout);
    }
  });

  it('a tapped link without bell=open, or with another value, leaves the panel shut', async () => {
    window.history.replaceState(null, '', '/admin/today?bell=closed');
    render(<NotificationBell type="admin" />);
    await act(async () => {});
    expect(panelOpen()).toBeNull();
    expect(window.location.search).toBe('?bell=closed');
    for (const url of [`${window.location.origin}/admin/customers?id=1`, `${window.location.origin}/admin/dashboard?bell=closed`, 'not a url']) {
      act(() => { window.dispatchEvent(new CustomEvent('wavesadmin:openlink', { detail: { url }, cancelable: true })); });
    }
    await act(async () => {});
    expect(panelOpen()).toBeNull();
  });

  it('the customer bell ignores the param', async () => {
    window.history.replaceState(null, '', '/portal?bell=open');
    render(<NotificationBell type="customer" customerId="c1" />);
    await act(async () => {});
    expect(screen.queryByRole('button', { name: 'Close notifications' })).toBeNull();
    expect(window.location.search).toBe('?bell=open');
  });
});

describe('NotificationBell admin "Send to Claude"', () => {
  const VERSION = 'c'.repeat(32);
  const AT = '2026-11-03T15:00:00.000Z';
  const rows = () => ([
    { id: 's1', category: 'system', title: 'Estimator data canary: county parser regression', body: 'The county parser failed.',
      sendToClaude: true, version: VERSION,
      created_at: new Date().toISOString(), read_at: null, link: '/admin/estimates' },
    { id: 's2', category: 'inbound_sms', title: 'Text from Diane Dizon', body: 'Can you come Tuesday?',
      version: 'd'.repeat(32),
      created_at: new Date().toISOString(), read_at: null, link: '/admin/communications' },
    { id: 's3', category: 'system', title: 'Inventory sync is behind', body: 'The sync has not run today.', detail: 'Last run was yesterday.',
      sendToClaude: true, version: 'e'.repeat(32), created_at: new Date().toISOString(), read_at: null, link: '/admin/inventory' },
    { id: 's4', category: 'system', title: 'Backup check passed', body: 'All good.', version: 'f'.repeat(32),
      created_at: new Date().toISOString(), read_at: null, link: '/admin/system' },
  ]);
  const setup = ({ send = () => jsonResponse({ sent: true, at: AT, message: 'Sent to Claude. A Claude tab opens on the Mac within about 10 minutes.' }), unsend = () => jsonResponse({ unsent: true }) } = {}) => {
    global.fetch = vi.fn(async (url) => {
      if (String(url).includes('/unread-count')) return jsonResponse({ count: 4 });
      if (String(url).includes('/unsend-from-claude')) return unsend();
      if (String(url).includes('/send-to-claude')) return send();
      return jsonResponse({ notifications: rows() });
    });
  };
  const open = () => fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
  const sendCalls = () => global.fetch.mock.calls.filter(([url]) => String(url).includes('/send-to-claude'));
  const unsendCalls = () => global.fetch.mock.calls.filter(([url]) => String(url).includes('/unsend-from-claude'));
  const listCalls = () => global.fetch.mock.calls.filter(([url]) => /\/admin\/notifications\?/.test(String(url)));
  // The first Send to Claude button belongs to row s1 (list order); s3 is the second.
  // Both live behind each row's compact More menu (owner 2026-12-19).
  const openAllMore = async () => {
    const moreButtons = await screen.findAllByRole('button', { name: 'More actions' });
    for (const btn of moreButtons) fireEvent.click(btn);
  };
  const openNote = async (index = 0) => {
    await openAllMore();
    const buttons = await screen.findAllByRole('button', { name: 'Send to Claude' });
    fireEvent.click(buttons[index]);
  };

  it('shows the button inside More on every row the server marked, and never on the others', async () => {
    setup();
    render(<NotificationBell type="admin" />);
    open();
    // Hidden from the default row surface until More is opened.
    await screen.findByText('Estimator data canary: county parser regression');
    expect(screen.queryByRole('button', { name: 'Send to Claude' })).toBeNull();
    await openAllMore();
    expect(await screen.findAllByRole('button', { name: 'Send to Claude' })).toHaveLength(2);
    expect(screen.queryByRole('button', { name: 'What to do' })).toBeNull();
  });

  it('a tap opens a note panel; Cancel closes it and sends nothing', async () => {
    setup();
    render(<NotificationBell type="admin" />);
    open();
    await openNote();
    expect(screen.getByLabelText('Note for Claude (optional)')).toBeInTheDocument();
    expect(screen.getByText('0/500')).toBeInTheDocument();
    expect(screen.getByText('Moves it out of your bell. A Claude tab opens on the Mac within about 10 minutes.')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Note for Claude (optional)'), { target: { value: 'Seen twice today' } });
    expect(screen.getByText('16/500')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByLabelText('Note for Claude (optional)')).toBeNull();
    expect(sendCalls()).toHaveLength(0);
    // Escape closes the panel too, and only the panel.
    await openNote();
    fireEvent.keyDown(screen.getByLabelText('Note for Claude (optional)'), { key: 'Escape' });
    expect(screen.queryByLabelText('Note for Claude (optional)')).toBeNull();
    expect(sendCalls()).toHaveLength(0);
  });

  it('Send posts the version and the note, moves the row out and says so', async () => {
    setup();
    render(<NotificationBell type="admin" />);
    open();
    await openNote();
    fireEvent.change(screen.getByLabelText('Note for Claude (optional)'), { target: { value: '  Seen twice today  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText(/Sent to Claude\./)).toBeInTheDocument();
    expect(sendCalls()).toHaveLength(1);
    expect(sendCalls()[0][0]).toContain('/admin/notifications/s1/send-to-claude');
    expect(sendCalls()[0][1]).toEqual(expect.objectContaining({ method: 'POST', body: JSON.stringify({ version: VERSION, note: 'Seen twice today' }) }));
    expect(screen.queryByText('Estimator data canary: county parser regression')).toBeNull();
    expect(screen.getByText('Text from Diane Dizon')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Undo' }).closest('.admin-bell-scroll')).toBeNull();
  });

  it('a send with no note omits it', async () => {
    setup();
    render(<NotificationBell type="admin" />);
    open();
    await openNote(1);
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByRole('button', { name: 'Undo' });
    expect(sendCalls()[0][0]).toContain('/admin/notifications/s3/send-to-claude');
    expect(sendCalls()[0][1].body).toBe(JSON.stringify({ version: 'e'.repeat(32) }));
  });

  it('Undo posts the send\'s time, reads the list again and says the row is back', async () => {
    setup();
    render(<NotificationBell type="admin" />);
    open();
    await openNote();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    const undo = await screen.findByRole('button', { name: 'Undo' });
    const before = listCalls().length;
    fireEvent.click(undo);
    expect(await screen.findByText('Back in your bell.')).toBeInTheDocument();
    expect(unsendCalls()).toHaveLength(1);
    expect(unsendCalls()[0][0]).toContain('/admin/notifications/s1/unsend-from-claude');
    expect(unsendCalls()[0][1]).toEqual(expect.objectContaining({ method: 'POST', body: JSON.stringify({ at: AT }) }));
    await waitFor(() => expect(listCalls().length).toBeGreaterThan(before));
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
  });

  it('Undo after Claude started says so; any other undo failure says the row stays with Claude', async () => {
    setup({ unsend: () => ({ ok: false, status: 409, json: async () => ({ error: 'started' }) }) });
    render(<NotificationBell type="admin" />);
    open();
    await openNote();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    expect(await screen.findByText('Claude already started on it.')).toBeInTheDocument();
    cleanup();
    setup({ unsend: () => ({ ok: false, status: 500, json: async () => ({}) }) });
    render(<NotificationBell type="admin" />);
    open();
    await openNote();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    expect(await screen.findByText("Couldn't undo. It stays with Claude.")).toBeInTheDocument();
  });

  it('the Undo goes away after 10 seconds', async () => {
    setup();
    const spy = vi.spyOn(globalThis, 'setTimeout');
    try {
      render(<NotificationBell type="admin" />);
      open();
      await openNote();
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));
      await screen.findByRole('button', { name: 'Undo' });
      const timer = spy.mock.calls.find(([, ms]) => ms === 10000);
      expect(timer).toBeTruthy();
      await act(async () => { timer[0](); });
    } finally {
      spy.mockRestore();
    }
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    expect(screen.getByText('Sent to Claude.')).toBeInTheDocument();
  });

  it('a row that changed re-reads the list with a note; it stays until the list says otherwise', async () => {
    setup({ send: () => ({ ok: false, status: 409, json: async () => ({ error: 'changed' }) }) });
    render(<NotificationBell type="admin" />);
    open();
    await openNote();
    const before = listCalls().length;
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText('That alert changed \u2014 the list was refreshed.')).toBeInTheDocument();
    await waitFor(() => expect(listCalls().length).toBeGreaterThan(before));
  });

  it('any other failure keeps the row and the note and says so in the panel', async () => {
    setup({ send: () => ({ ok: false, status: 500, json: async () => ({}) }) });
    render(<NotificationBell type="admin" />);
    open();
    await openNote();
    fireEvent.change(screen.getByLabelText('Note for Claude (optional)'), { target: { value: 'keep me' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText("Couldn't send it. Try again.")).toBeInTheDocument();
    expect(screen.getByText('Estimator data canary: county parser regression')).toBeInTheDocument();
    expect(screen.getByLabelText('Note for Claude (optional)')).toHaveValue('keep me');
    expect(screen.getByRole('button', { name: 'Send' })).not.toBeDisabled();
  });
});

describe('NotificationBell admin "Send a copy to Claude (read-only)"', () => {
  const AT = '2026-11-04T15:00:00.000Z';
  const COPY_ID = 'copy-1';
  const rows = () => ([
    // Step 1 refuses this one (customer contact): the server marks it for a copy.
    { id: 'c1', category: 'inbound_sms', title: 'Text from a fixture sender', body: 'A fixture message.',
      sendCopyToClaude: true, version: 'a'.repeat(32), created_at: new Date().toISOString(), read_at: null, link: '/admin/communications' },
    { id: 'c2', category: 'system', title: 'Inventory sync is behind', body: 'The sync has not run today.', detail: 'Last run was yesterday.',
      sendToClaude: true, version: 'b'.repeat(32), created_at: new Date().toISOString(), read_at: null, link: '/admin/inventory' },
    // A row marked both: step 1 wins, the copy button never shows.
    { id: 'c3', category: 'system', title: 'Marked for both', body: 'Both marks.', detail: 'More.',
      sendToClaude: true, sendCopyToClaude: true, version: 'c'.repeat(32), created_at: new Date().toISOString(), read_at: null, link: '/admin/system' },
    { id: 'c4', category: 'system', title: 'Backup check passed', body: 'All good.', version: 'd'.repeat(32),
      created_at: new Date().toISOString(), read_at: null, link: '/admin/system' },
  ]);
  const setup = ({ send = () => jsonResponse({ sent: true, id: COPY_ID, at: AT, message: 'Copy sent to Claude.' }), cancel = () => jsonResponse({ cancelled: true }) } = {}) => {
    global.fetch = vi.fn(async (url) => {
      if (String(url).includes('/unread-count')) return jsonResponse({ count: 4 });
      if (String(url).includes('/cancel-copy')) return cancel();
      if (String(url).includes('/send-copy-to-claude')) return send();
      return jsonResponse({ notifications: rows() });
    });
  };
  const open = () => fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
  const sendCalls = () => global.fetch.mock.calls.filter(([url]) => String(url).includes('/send-copy-to-claude'));
  const cancelCalls = () => global.fetch.mock.calls.filter(([url]) => String(url).includes('/cancel-copy'));
  const listCalls = () => global.fetch.mock.calls.filter(([url]) => /\/admin\/notifications\?/.test(String(url)));
  const COPY = 'Send a copy to Claude (read-only)';
  const openAllMore = async () => {
    const moreButtons = await screen.findAllByRole('button', { name: 'More actions' });
    for (const btn of moreButtons) fireEvent.click(btn);
  };
  const openCopyPanel = async () => {
    await openAllMore();
    fireEvent.click(await screen.findByRole('button', { name: COPY }));
  };

  it('shows the copy button inside More only on a row marked sendCopyToClaude that step 1 did not mark; step 1 keeps its own button', async () => {
    setup();
    render(<NotificationBell type="admin" />);
    open();
    await screen.findByText('Text from a fixture sender');
    expect(screen.queryByRole('button', { name: COPY })).toBeNull();
    await openAllMore();
    expect(await screen.findAllByRole('button', { name: COPY })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Send to Claude' })).toHaveLength(2);
  });

  it('a tap opens the same note panel with the read-only hint; Cancel sends nothing', async () => {
    setup();
    render(<NotificationBell type="admin" />);
    open();
    await openCopyPanel();
    expect(screen.getByLabelText('Note for Claude (optional)')).toBeInTheDocument();
    expect(screen.getByText(/Your alert stays in your bell\./)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByLabelText('Note for Claude (optional)')).toBeNull();
    expect(sendCalls()).toHaveLength(0);
  });

  it('Send posts the version and note to the copy route; the alert STAYS in the list and Undo shows', async () => {
    setup();
    render(<NotificationBell type="admin" />);
    open();
    await openCopyPanel();
    fireEvent.change(screen.getByLabelText('Note for Claude (optional)'), { target: { value: '  Read the thread  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText(/Copy sent to Claude\./)).toBeInTheDocument();
    expect(sendCalls()).toHaveLength(1);
    expect(sendCalls()[0][0]).toContain('/admin/notifications/c1/send-copy-to-claude');
    expect(sendCalls()[0][1]).toEqual(expect.objectContaining({ method: 'POST', body: JSON.stringify({ version: 'a'.repeat(32), note: 'Read the thread' }) }));
    expect(screen.getByText('Text from a fixture sender')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument();
  });

  it('Undo posts the COPY\'s id and the send\'s time, reads the list again and says the copy is cancelled', async () => {
    setup();
    render(<NotificationBell type="admin" />);
    open();
    await openCopyPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    const undo = await screen.findByRole('button', { name: 'Undo' });
    const before = listCalls().length;
    fireEvent.click(undo);
    expect(await screen.findByText('Copy cancelled.')).toBeInTheDocument();
    expect(cancelCalls()).toHaveLength(1);
    expect(cancelCalls()[0][0]).toContain(`/admin/notifications/${COPY_ID}/cancel-copy`);
    expect(cancelCalls()[0][1]).toEqual(expect.objectContaining({ method: 'POST', body: JSON.stringify({ at: AT }) }));
    await waitFor(() => expect(listCalls().length).toBeGreaterThan(before));
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
  });

  it('Undo after Claude started says so; another undo failure says it stays with Claude', async () => {
    setup({ cancel: () => ({ ok: false, status: 409, json: async () => ({ error: 'started' }) }) });
    render(<NotificationBell type="admin" />);
    open();
    await openCopyPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    expect(await screen.findByText('Claude already started on it.')).toBeInTheDocument();
    cleanup();
    setup({ cancel: () => ({ ok: false, status: 500, json: async () => ({}) }) });
    render(<NotificationBell type="admin" />);
    open();
    await openCopyPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    expect(await screen.findByText("Couldn't undo. It stays with Claude.")).toBeInTheDocument();
  });

  it('a copy already with Claude says so and offers no Undo', async () => {
    setup({ send: () => jsonResponse({ duplicate: true, id: COPY_ID }) });
    render(<NotificationBell type="admin" />);
    open();
    await openCopyPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText('A copy of this alert is already with Claude.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    expect(screen.getByText('Text from a fixture sender')).toBeInTheDocument();
  });

  it('a changed alert re-reads the list with a note; any other failure keeps the panel with an error', async () => {
    setup({ send: () => ({ ok: false, status: 409, json: async () => ({ error: 'changed' }) }) });
    render(<NotificationBell type="admin" />);
    open();
    await openCopyPanel();
    const before = listCalls().length;
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText('That alert changed \u2014 the list was refreshed.')).toBeInTheDocument();
    await waitFor(() => expect(listCalls().length).toBeGreaterThan(before));
    cleanup();
    setup({ send: () => ({ ok: false, status: 500, json: async () => ({}) }) });
    render(<NotificationBell type="admin" />);
    open();
    await openCopyPanel();
    fireEvent.change(screen.getByLabelText('Note for Claude (optional)'), { target: { value: 'keep me' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText("Couldn't send it. Try again.")).toBeInTheDocument();
    expect(screen.getByLabelText('Note for Claude (optional)')).toHaveValue('keep me');
  });
});

// Owner 2026-11-04: "for voicemails, can we have a button where we can click on the voicemail and listen to it
// within the admin section". The voicemail row plays its call's recording in the bell (AuthenticatedCallAudio).
describe('NotificationBell voicemail Listen', () => {
  const CALL_ID = '0b9f3c2e-1d4a-4c5b-9e6f-7a8b9c0d1e2f';
  const staffToken = (role) => `h.${btoa(JSON.stringify({ role })).replace(/=+$/, '')}.s`;
  const voicemail = (payload = {}) => ({
    id: 'vm1', category: 'voicemail_callback', title: 'Voicemail — Fixture Caller', body: 'Fixture Caller - Callback: +19415550123',
    link: `/admin/communications#tab=calls&call=${CALL_ID}`, created_at: new Date().toISOString(), read_at: null,
    metadata: { triggerKey: 'customer_voicemail_callback', payload: { callLogId: CALL_ID, ...payload } },
  });
  const createObjectURL = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
  const revokeObjectURL = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
  beforeEach(() => {
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: vi.fn(() => 'blob:voicemail') });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: vi.fn() });
  });
  afterEach(() => {
    // Unmount first: the player revokes its Blob URL on unmount, before the stubs go.
    cleanup();
    if (createObjectURL) Object.defineProperty(URL, 'createObjectURL', createObjectURL); else delete URL.createObjectURL;
    if (revokeObjectURL) Object.defineProperty(URL, 'revokeObjectURL', revokeObjectURL); else delete URL.revokeObjectURL;
  });

  it('names the call of a voicemail row for the admin role only, never an AI-call callback, a live row or a customer bell', () => {
    const { voicemailRecordingFor } = _test;
    localStorage.setItem('waves_admin_token', staffToken('admin'));
    expect(voicemailRecordingFor(voicemail(), 'admin')).toBe(CALL_ID);
    expect(voicemailRecordingFor({ ...voicemail(), metadata: JSON.stringify(voicemail().metadata) }, 'admin')).toBe(CALL_ID);
    // The AI-call callback is raised during the call, before there is a recording.
    expect(voicemailRecordingFor(voicemail({ reason: 'sandy_provider_failure' }), 'admin')).toBeNull();
    expect(voicemailRecordingFor(voicemail({ callLogId: 'not-a-call' }), 'admin')).toBeNull();
    expect(voicemailRecordingFor({ ...voicemail(), id: 'live:voicemail' }, 'admin')).toBeNull();
    expect(voicemailRecordingFor({ ...voicemail(), category: 'missed_call' }, 'admin')).toBeNull();
    expect(voicemailRecordingFor(voicemail(), 'customer')).toBeNull();
    localStorage.setItem('waves_admin_token', staffToken('technician'));
    expect(voicemailRecordingFor(voicemail(), 'admin')).toBeNull();
  });

  it.each([['desktop', 1280], ['phone', 390]])('Listen plays the voicemail inside the bell without opening the row (%s)', async (_label, width) => {
    const previousWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    const token = staffToken('admin');
    localStorage.setItem('waves_admin_token', token);
    const play = vi.spyOn(window.HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    global.fetch = vi.fn(async (url, options = {}) => {
      if (String(url).includes('/call-recordings/audio/')) return { ok: true, status: 200, blob: async () => new Blob(['audio'], { type: 'audio/mpeg' }) };
      if (options.method === 'PUT') return jsonResponse({ success: true });
      if (String(url).includes('/unread-count')) return jsonResponse({ count: 1 });
      return jsonResponse({ notifications: [voicemail()] });
    });
    try {
      render(<NotificationBell type="admin" />);
      fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
      const listen = await screen.findByRole('button', { name: 'Listen' });
      expect(listen).toHaveStyle({ background: 'var(--waves-gold)', color: 'var(--waves-gold-ink)' });
      expect(listen.style.minHeight).toBe('44px');
      fireEvent.click(listen);
      await waitFor(() => expect(screen.getByLabelText('Voicemail')).toHaveAttribute('src', 'blob:voicemail'));
      // The audio is sized at 100% of its box: a box with no height draws no controls (seen in the browser check).
      expect(screen.getByLabelText('Voicemail').parentElement.style.height).toBe(width === 390 ? '44px' : '36px');
      const [audioUrl, audioOptions] = global.fetch.mock.calls.find(([url]) => String(url).includes('/call-recordings/audio/'));
      expect(audioUrl).toBe(`/api/admin/call-recordings/audio/${CALL_ID}`);
      expect(audioOptions.headers.Authorization).toBe(`Bearer ${token}`);
      const tapCall = global.fetch.mock.calls.find(([url]) => String(url).includes('/admin/notifications/vm1/button-tap'));
      expect(tapCall).toBeTruthy();
      expect(JSON.parse(tapCall[1].body)).toEqual({ actionId: 'voicemail_listen' });
      expect(tapCall[1].keepalive).toBe(true);
      expect(play).toHaveBeenCalled();
      // The tap stayed on the player: the row was not opened or marked read, and the bell is still open.
      expect(global.fetch.mock.calls.some(([, o]) => o?.method === 'PUT')).toBe(false);
      expect(screen.getByText('Voicemail — Fixture Caller')).toBeInTheDocument();
    } finally {
      play.mockRestore();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: previousWidth });
    }
  });

  it('shows no Listen to a technician login', async () => {
    localStorage.setItem('waves_admin_token', staffToken('technician'));
    global.fetch = vi.fn(async (url) => {
      if (String(url).includes('/unread-count')) return jsonResponse({ count: 1 });
      return jsonResponse({ notifications: [voicemail()] });
    });
    render(<NotificationBell type="admin" />);
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    await screen.findByText('Voicemail — Fixture Caller');
    expect(screen.queryByRole('button', { name: 'Listen' })).toBeNull();
  });
});

describe('NotificationBell admin SMS Reply button and tap logging (fast path)', () => {
  const SMS_ROW_ID = '00000000-0000-4000-8000-0000000000b1';
  const staffToken = (role) => `h.${btoa(JSON.stringify({ role })).replace(/=+$/, '')}.s`;
  const smsRow = (over = {}) => ({
    id: SMS_ROW_ID,
    category: 'inbound_sms',
    title: 'SMS from Dana Example',
    body: 'Can we move to Friday morning?',
    link: '/admin/communications?thread=cust-1&message=SM11111111111111111111111111111111',
    created_at: new Date().toISOString(),
    read_at: null,
    version: 'a'.repeat(32),
    actions: [
      { id: 'call', label: 'Call', prompt: 'Waves rings your phone first, then you press 1 to connect.' },
      { id: 'handled', label: 'Handled' },
    ],
    ...over,
  });

  it('computes focused Reply links for persisted admin inbound_sms thread/message rows only', () => {
    const { replyLinkFor } = _test;
    localStorage.setItem('waves_admin_token', staffToken('admin'));
    expect(replyLinkFor(smsRow(), 'admin')).toBe(
      '/admin/communications?thread=cust-1&message=SM11111111111111111111111111111111&focus=reply',
    );
    expect(replyLinkFor(smsRow({ link: '/admin/communications?message=SM999' }), 'admin')).toBe(
      '/admin/communications?message=SM999&focus=reply',
    );
    expect(replyLinkFor(smsRow({ link: '/admin/communications' }), 'admin')).toBeNull();
    expect(replyLinkFor(smsRow({ category: 'missed_call' }), 'admin')).toBeNull();
    expect(replyLinkFor(smsRow({ id: 'live:sms' }), 'admin')).toBeNull();
    expect(replyLinkFor(smsRow(), 'customer')).toBeNull();
    localStorage.setItem('waves_admin_token', staffToken('technician'));
    expect(replyLinkFor(smsRow(), 'admin')).toBeNull();
  });

  it.each([['desktop', 1280], ['phone', 390]])('renders Text beside Call/Handled and logs reply_open on tap (%s)', async (_label, width) => {
    const previousWidth = window.innerWidth;
    const originalLocation = window.location;
    const hrefSetter = vi.fn();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        origin: originalLocation.origin,
        pathname: originalLocation.pathname,
        search: originalLocation.search,
        hash: originalLocation.hash,
        get href() { return originalLocation.href; },
        set href(v) { hrefSetter(v); },
      },
    });
    localStorage.setItem('waves_admin_token', staffToken('admin'));
    global.fetch = vi.fn(async (url, options = {}) => {
      if (String(url).includes('/button-tap')) return jsonResponse({ success: true });
      if (options.method === 'PUT') return jsonResponse({ success: true });
      if (String(url).includes('/unread-count')) return jsonResponse({ count: 1 });
      return jsonResponse({ notifications: [smsRow()] });
    });
    try {
      render(<NotificationBell type="admin" />);
      fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
      const replyBtn = await screen.findByRole('button', { name: 'Text' });
      const callBtn = screen.getByRole('button', { name: 'Call' });
      const handledBtn = screen.getByRole('button', { name: 'Handled' });
      // Text and Call look the same; the close button is the outlined one (owner 2026-12-21).
      expect(replyBtn).toHaveClass('admin-bell-btn--primary');
      expect(callBtn).toHaveClass('admin-bell-btn--primary');
      expect(handledBtn).toHaveClass('admin-bell-btn--done');
      // Handled replaces duplicate Done on the same row (owner 2026-12-19).
      expect(screen.queryByRole('button', { name: 'Done' })).toBeNull();
      const dialog = screen.getByRole('dialog', { name: 'Notifications' });
      expect(dialog).toHaveClass(width === 390 ? 'admin-bell-panel--mobile' : 'admin-bell-panel--desktop');

      await act(async () => { fireEvent.click(replyBtn); });
      const tapCall = global.fetch.mock.calls.find(([url]) => String(url).includes(`/admin/notifications/${SMS_ROW_ID}/button-tap`));
      expect(tapCall).toBeTruthy();
      expect(JSON.parse(tapCall[1].body)).toEqual({ actionId: 'reply_open' });
      expect(tapCall[1].keepalive).toBe(true);
      expect(global.fetch.mock.calls.some(([url, o]) => String(url).includes(`/admin/notifications/${SMS_ROW_ID}/read`) && o?.method === 'PUT')).toBe(true);
      expect(hrefSetter).toHaveBeenCalledWith(
        '/admin/communications?thread=cust-1&message=SM11111111111111111111111111111111&focus=reply',
      );
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: previousWidth });
      Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
    }
  });
});

// Needs-you-first order (owner 2026-11-05, admin-bell plan D1): the server ranks the list (order: 'needs-you-first')
// and names each row's Area (areaChip). The bell draws one Area chip per row that has one, and keeps the server's
// order everywhere: first page, load more, Done, a refresh.
describe('NotificationBell admin — ranked list with an Area chip', () => {
  const DAY = 86400000;
  const row = (id, title, ageDays, over = {}) => ({
    id, category: 'alert', title, body: null, metadata: {}, read_at: null, link: null,
    created_at: new Date(Date.now() - ageDays * DAY).toISOString(), ...over,
  });
  // Server order: an old needs-you row FIRST, then newer rows. By time it would sit last, under "Older".
  const RANKED_PAGE_1 = [
    row('r1', 'Old needs-you alert', 20, { areaChip: 'Billing', version: 'v1' }),
    row('r2', 'Newer needs-you alert', 1, { areaChip: 'Comms', version: 'v2' }),
    row('r3', 'Plain alert today', 0, { version: 'v3' }),
  ];
  const RANKED_PAGE_2 = [
    row('r4', 'FYI today', 0, { areaChip: 'System', version: 'v4' }),
    row('r5', 'FYI last week', 9, { version: 'v5' }),
  ];
  const titlesOnScreen = () => Array.from(document.querySelectorAll('.admin-bell-card-title')).map((el) => el.textContent);

  function serve({ ranked = true, pages = [RANKED_PAGE_1, RANKED_PAGE_2] } = {}) {
    const calls = [];
    global.fetch = vi.fn(async (url, options) => {
      const u = String(url);
      if (u.includes('/unread-count')) return jsonResponse({ count: 3 });
      if (options?.method === 'PUT') return jsonResponse({ success: true });
      calls.push(u);
      const second = u.includes('before=');
      return jsonResponse({
        notifications: second ? pages[1] : pages[0],
        hasMore: !second && pages.length > 1,
        next: !second && pages.length > 1 ? '0~2031-01-01%2012:00:00+00~x' : null,
        ...(ranked ? { order: 'needs-you-first' } : {}),
      });
    });
    return calls;
  }
  const open = async () => {
    render(<NotificationBell type="admin" />);
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    await screen.findByText('Old needs-you alert');
  };

  it('areaChipLabel reads only a non-empty string', () => {
    expect(_test.areaChipLabel({ areaChip: 'Billing' })).toBe('Billing');
    expect(_test.areaChipLabel({ areaChip: '' })).toBeNull();
    expect(_test.areaChipLabel({ areaChip: 7 })).toBeNull();
    expect(_test.areaChipLabel({})).toBeNull();
    expect(_test.areaChipLabel(null)).toBeNull();
  });

  it('desktop: shows the Area chip on a row that has one, none on a row without, and keeps the server order with no day bands', async () => {
    serve({ pages: [RANKED_PAGE_1] });
    await open();
    const chips = screen.getAllByTestId('area-chip');
    expect(chips.map((c) => c.textContent)).toEqual(['Billing', 'Comms']);
    // the plain row has no chip: its row holds none
    const plainRow = screen.getByText('Plain alert today').closest('.admin-bell-card');
    expect(plainRow.querySelector('[data-testid="area-chip"]')).toBeNull();
    expect(titlesOnScreen()).toEqual(['Old needs-you alert', 'Newer needs-you alert', 'Plain alert today']);
    for (const band of ['Today', 'Yesterday', 'This Week', 'Older']) expect(screen.queryByText(band)).toBeNull();
  });

  it('desktop: the Area sits on the meta line and admin rows omit raw emojis', async () => {
    serve({ pages: [[{ ...RANKED_PAGE_1[0], icon: '\ud83d\udd14' }, RANKED_PAGE_1[1], RANKED_PAGE_1[2]]] });
    await open();
    const chip = screen.getAllByTestId('area-chip')[0];
    expect(chip).toHaveClass('admin-bell-area');
    expect(chip.closest('.admin-bell-meta-row')).not.toBeNull();
    expect(screen.queryByText('\ud83d\udd14')).toBeNull();
  });

  it('phone: shows the Area chip too', async () => {
    const previousWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    try {
      serve({ pages: [RANKED_PAGE_1] });
      await open();
      expect(screen.getAllByTestId('area-chip').map((c) => c.textContent)).toEqual(['Billing', 'Comms']);
      expect(titlesOnScreen()).toEqual(['Old needs-you alert', 'Newer needs-you alert', 'Plain alert today']);
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: previousWidth });
    }
  });

  it('load more appends after the rows already shown, in the server order, and asks with the cursor', async () => {
    const calls = serve();
    await open();
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));
    await screen.findByText('FYI today');
    expect(titlesOnScreen()).toEqual(['Old needs-you alert', 'Newer needs-you alert', 'Plain alert today', 'FYI today', 'FYI last week']);
    expect(calls.some((u) => u.includes('before=0~'))).toBe(true);
    expect(screen.getAllByTestId('area-chip').map((c) => c.textContent)).toEqual(['Billing', 'Comms', 'System']);
    for (const band of ['Today', 'Yesterday', 'This Week', 'Older']) expect(screen.queryByText(band)).toBeNull();
  });

  it('Done removes only that row and the rest keep the server order', async () => {
    localStorage.setItem('waves_admin_token', `h.${btoa(JSON.stringify({ role: 'admin' })).replace(/=+$/, '')}.s`);
    serve();
    await open();
    const done = within(screen.getByText('Newer needs-you alert').closest('.admin-bell-card')).getByRole('button', { name: /done/i });
    fireEvent.click(done);
    await waitFor(() => expect(screen.queryByText('Newer needs-you alert')).toBeNull());
    expect(titlesOnScreen()).toEqual(['Old needs-you alert', 'Plain alert today']);
  });

  it('a refresh (reopening the panel) shows the order the server sends now, not a time sort', async () => {
    serve({ pages: [RANKED_PAGE_1] });
    await open();
    fireEvent.click(screen.getByRole('button', { name: /close notifications/i }));
    // a new needs-you row arrives and sits at the top; an older plain row moved up
    const refreshed = [row('r9', 'Fresh needs-you alert', 3, { areaChip: 'Leads' }), RANKED_PAGE_1[2], RANKED_PAGE_1[0]];
    serve({ pages: [refreshed] });
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    await screen.findByText('Fresh needs-you alert');
    expect(titlesOnScreen()).toEqual(['Fresh needs-you alert', 'Plain alert today', 'Old needs-you alert']);
    expect(screen.getAllByTestId('area-chip').map((c) => c.textContent)).toEqual(['Leads', 'Billing']);
  });

  it.each([
    ['ranked list, gate then off', true, false],
    ['chronological list, gate then on', false, true],
  ])('load more answering restart: true replaces the list and switches the layout (%s)', async (_label, startRanked, endRanked) => {
    const chrono = [row('c1', 'Plain alert today', 0), row('c2', 'Old needs-you alert', 20, { areaChip: 'Billing' })];
    const ranked = [row('k1', 'Ranked needs-you alert', 20, { areaChip: 'Comms' }), row('k2', 'Ranked plain alert', 0)];
    const first = startRanked ? ranked : chrono;
    const restarted = endRanked ? ranked : chrono;
    const calls = [];
    global.fetch = vi.fn(async (url, options) => {
      const u = String(url);
      if (u.includes('/unread-count')) return jsonResponse({ count: 2 });
      if (options?.method === 'PUT') return jsonResponse({ success: true });
      calls.push(u);
      if (u.includes('before=')) {
        return jsonResponse({ notifications: restarted, hasMore: false, next: null, restart: true, page: 1, ...(endRanked ? { order: 'needs-you-first' } : {}) });
      }
      return jsonResponse({ notifications: first, hasMore: true, next: 'old-cursor', ...(startRanked ? { order: 'needs-you-first' } : {}) });
    });
    render(<NotificationBell type="admin" />);
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(calls.some((u) => u.includes('before=old-cursor'))).toBe(true));
    await screen.findByText(restarted[0].title);
    // replaced, not appended: only the served rows, each once
    expect(titlesOnScreen()).toEqual(restarted.map((r) => r.title));
    expect(screen.queryByText(first[0].title === restarted[0].title ? '__none__' : first[0].title)).toBeNull();
    // layout follows the answer's order: day headings only for a chronological list
    if (endRanked) for (const band of ['Today', 'Older']) expect(screen.queryByText(band)).toBeNull();
    else { expect(screen.getByText('Today')).toBeInTheDocument(); expect(screen.getByText('Older')).toBeInTheDocument(); }
    // the old cursor is gone and there is nothing more to load
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  });

  it('gate off (no order field): day bands as before, and no chip when the server sends none', async () => {
    const plain = [row('p1', 'Plain alert today', 0), row('p2', 'Last month alert', 40)];
    serve({ ranked: false, pages: [plain] });
    render(<NotificationBell type="admin" />);
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    await screen.findByText('Today');
    expect(screen.getByText('Older')).toBeInTheDocument();
    expect(screen.queryAllByTestId('area-chip')).toHaveLength(0);
  });
});

describe('NotificationBell customer alerts strip, tabs and link taps', () => {
  const STAFF_WORDS = /failed payments|new leads|voicemails|push notifications|Enable push/i;

  it('shows customer words, with no staff words, on the customer strip', async () => {
    native.enabled = true;
    native.permission.mockResolvedValue('prompt');
    native.connection.mockResolvedValue('prompt');
    render(<NotificationBell type="customer" />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /notifications/i })); });
    const button = await screen.findByRole('button', { name: 'Allow on this phone' });
    const strip = button.parentElement;
    expect(strip).toHaveTextContent('Lets Waves show your account alerts on this phone. Which alerts you get follows your notification settings.');
    expect(strip.textContent).not.toMatch(STAFF_WORDS);
    expect(strip).toHaveStyle({ color: CUSTOMER_SURFACE.text });
  });

  it('keeps the staff strip with accurate copy and omits the empty What\'s new tab on admin mobile', async () => {
    const { isPushEnabled } = await import('../lib/push-subscribe.js');
    isPushEnabled.mockResolvedValue(false);
    const originalWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    try {
      render(<NotificationBell type="admin" />);
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /notifications/i })); });
      const button = await screen.findByRole('button', { name: 'Enable push' });
      expect(button.parentElement).toHaveTextContent('Banner alerts for customer texts, schedule changes, and visit updates.');
      expect(screen.queryByRole('button', { name: 'Account' })).toBeNull();
      expect(screen.queryByRole('button', { name: "What's new" })).toBeNull();
    } finally {
      isPushEnabled.mockResolvedValue(true);
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalWidth });
    }
  });

  it('switches between mobile and desktop layouts when the viewport resizes', async () => {
    const originalWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    try {
      render(<NotificationBell type="admin" />);
      fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
      expect(await screen.findByRole('button', { name: 'Close notifications' })).toBeInTheDocument();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
      act(() => { window.dispatchEvent(new Event('resize')); });
      expect(await screen.findByRole('button', { name: 'Close' })).toBeInTheDocument();
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalWidth });
    }
  });

  describe('taps on a notification with a portal link', () => {
    const linkRow = (link) => ({
      id: 'l1', category: 'appointment', title: 'Report ready', body: 'Open it.',
      created_at: new Date().toISOString(), read_at: null, link,
    });
    function mockList(link) {
      global.fetch = vi.fn(async (url) => {
        if (String(url).includes('/unread-count')) return jsonResponse({ count: 1 });
        if (String(url).includes('/read')) return jsonResponse({ ok: true, count: 0 });
        return jsonResponse({ notifications: [linkRow(link)] });
      });
    }
    function renderInRouter(type = 'customer') {
      const seen = { path: null };
      function Where() { const l = useLocation(); seen.path = `${l.pathname}${l.search}${l.hash}`; return null; }
      render(
        <MemoryRouter initialEntries={['/']}><Where /><NotificationBell type={type} customerId="c1" /></MemoryRouter>,
      );
      return seen;
    }

    it('keeps the staff bell and current page open when a draft blocks navigation, then honors approval', async () => {
      mockList('/admin/dispatch');
      const confirmLeave = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
      const unregister = registerLeaveGuard(confirmLeave);
      try {
        const seen = renderInRouter('admin');
        fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
        const row = await screen.findByRole('link', { name: /Report ready/ });
        await act(async () => { fireEvent.click(row); });
        expect(seen.path).toBe('/');
        expect(screen.getByRole('dialog', { name: 'Notifications' })).toBeInTheDocument();
        expect(confirmLeave).toHaveBeenCalledTimes(1);

        await act(async () => { fireEvent.click(screen.getByRole('link', { name: /Report ready/ })); });
        expect(seen.path).toBe('/admin/dispatch');
        expect(screen.queryByRole('dialog', { name: 'Notifications' })).toBeNull();
        expect(confirmLeave).toHaveBeenCalledTimes(2);
      } finally {
        unregister();
      }
    });

    it('routes same-origin SPA links via React Router and falls back to document navigation for external or server paths', async () => {
      const original = window.location;
      const spaLinks = ['/?tab=billing', '/?tab=messages&requestId=42', '/?tab=property#irrigation', '/?requestId=42', '/pay/abc123'];
      const fullLoadLinks = ['https://example.org/x', '/api/files/report.pdf', '/l/short123'];
      try {
        for (const link of spaLinks) {
          mockList(link);
          const hrefSetter = vi.fn();
          Object.defineProperty(window, 'location', {
            configurable: true,
            value: { origin: original.origin, get href() { return original.href; }, set href(v) { hrefSetter(v); } },
          });
          const seen = renderInRouter();
          fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
          const row = await screen.findByRole('link', { name: /Report ready/ });
          await act(async () => { fireEvent.click(row); });
          expect(hrefSetter).not.toHaveBeenCalled();
          expect(seen.path).toBe(link);
          cleanup();
        }
        for (const link of fullLoadLinks) {
          mockList(link);
          const hrefSetter = vi.fn();
          Object.defineProperty(window, 'location', {
            configurable: true,
            value: { origin: original.origin, get href() { return original.href; }, set href(v) { hrefSetter(v); } },
          });
          const seen = renderInRouter();
          fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
          const row = await screen.findByRole('link', { name: /Report ready/ });
          await act(async () => { fireEvent.click(row); });
          expect(hrefSetter).toHaveBeenCalledWith(link);
          expect(seen.path).toBe('/');
          cleanup();
        }
      } finally {
        Object.defineProperty(window, 'location', { configurable: true, value: original });
      }
    });

    it('suppresses the portaled panel and pauses 30s unread-count polling while biometricLocked or hidden', async () => {
      vi.useFakeTimers();
      const visibilityDescriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState');
      let unreadCalls = 0;
      global.fetch = vi.fn(async (url) => {
        if (String(url).includes('/unread-count')) { unreadCalls += 1; return jsonResponse({ count: 2 }); }
        return jsonResponse({ notifications: NOTIFICATIONS });
      });
      try {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
        const { rerender } = render(<NotificationBell type="customer" customerId="c1" />);
        await act(async () => {});
        expect(unreadCalls).toBe(1);

        // Open panel, then lock biometrics: portal must disappear and interval must stop.
        fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
        expect(screen.getByRole('dialog', { name: 'Notifications' })).toBeInTheDocument();
        native.locked = true;
        rerender(<NotificationBell type="customer" customerId="c1" />);
        expect(screen.queryByRole('dialog', { name: 'Notifications' })).not.toBeInTheDocument();
        await vi.advanceTimersByTimeAsync(90_000);
        expect(unreadCalls).toBe(1);

        // Unlock while hidden: interval must skip polls while document is hidden.
        native.locked = false;
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
        rerender(<NotificationBell type="customer" customerId="c1" />);
        await vi.advanceTimersByTimeAsync(90_000);
        expect(unreadCalls).toBe(1);

        // Return to visible: immediate fetch resumes.
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
        act(() => { document.dispatchEvent(new Event('visibilitychange')); });
        await act(async () => {});
        expect(unreadCalls).toBe(2);
      } finally {
        vi.useRealTimers();
        if (visibilityDescriptor) Object.defineProperty(document, 'visibilityState', visibilityDescriptor);
        else delete document.visibilityState;
      }
    });
  });
});

describe('NotificationBell admin V2 styling, close consolidation, and More Escape', () => {
  const staffToken = (role) => `h.${btoa(JSON.stringify({ role })).replace(/=+$/, '')}.s`;

  it('keeps every admin-bell.css font-size at >=14px, preserves safe-area header padding, clamps bodies to two lines, and scopes dark mode under html.admin-app', () => {
    const css = fs.readFileSync(path.resolve(process.cwd(), 'src/styles/admin-bell.css'), 'utf8');
    expect(css).toContain('html.admin-app[data-admin-theme="dark"] .admin-bell-panel');
    expect(css).toContain('calc(14px + env(safe-area-inset-top, 0px))');
    // Two lines at most; the full text stays one tap away under More (owner 2026-12-21).
    expect(css).toMatch(/\.admin-bell-body\s*\{[^}]*-webkit-line-clamp:\s*2/);
    expect(css).not.toMatch(/!important/);
    const sizes = [...css.matchAll(/font-size:\s*(\d+(?:\.\d+)?)px/g)].map((m) => Number(m[1]));
    expect(sizes.length).toBeGreaterThan(5);
    for (const px of sizes) expect(px).toBeGreaterThanOrEqual(14);
  });

  it('merges called_back with Done into one close button and closes only More on Escape', async () => {
    localStorage.setItem('waves_admin_token', staffToken('admin'));
    const voicemailRow = {
      id: 'vm-close-1',
      title: 'Missed call voicemail',
      body: 'Customer asked for callback',
      detail: 'Full voicemail transcript text',
      category: 'voicemail_callback',
      read_at: null,
      created_at: new Date().toISOString(),
      version: 1,
      actions: [{ id: 'called_back', label: 'Called back', kind: 'close_note' }],
      sendToClaude: true,
    };
    global.fetch = vi.fn(async (url) => {
      if (String(url).includes('/unread-count')) return jsonResponse({ count: 1 });
      return jsonResponse({ notifications: [voicemailRow] });
    });

    render(<NotificationBell type="admin" />);
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    const dialog = await screen.findByRole('dialog', { name: 'Notifications' });
    expect(within(dialog).getByRole('button', { name: 'Called back' })).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Done' })).toBeNull();

    const moreBtn = within(dialog).getByRole('button', { name: 'More actions' });
    fireEvent.click(moreBtn);
    expect(within(dialog).getByRole('button', { name: 'Show full text' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Send to Claude' })).toBeInTheDocument();

    // Escape while More is open closes only More, keeping the bell dialog open.
    moreBtn.focus();
    fireEvent.keyDown(moreBtn, { key: 'Escape' });
    expect(screen.getByRole('dialog', { name: 'Notifications' })).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Show full text' })).toBeNull();
  });
});

describe('NotificationBell admin card layout (owner 2026-12-21)', () => {
  const staffToken = (role) => `h.${btoa(JSON.stringify({ role })).replace(/=+$/, '')}.s`;
  const row = (over) => ({
    id: '11111111-1111-4111-8111-111111111111',
    title: 'Schedule \u2014 review 56 open follow-ups',
    body: '49 unclosed on-site; 7 unsent quotes',
    category: 'ops_digest',
    areaChip: 'Schedule',
    link: '/admin/dispatch?tab=schedule',
    read_at: null,
    created_at: new Date().toISOString(),
    version: 1,
    ...over,
  });
  const serve = (rows) => {
    global.fetch = vi.fn(async (url, options = {}) => {
      if (options.method === 'PUT') return jsonResponse({ success: true });
      if (String(url).includes('/unread-count')) return jsonResponse({ count: rows.length });
      return jsonResponse({ notifications: rows });
    });
  };
  const renderInRouter = () => {
    const seen = { path: null };
    function Where() { const l = useLocation(); seen.path = `${l.pathname}${l.search}`; return null; }
    render(<MemoryRouter initialEntries={['/']}><Where /><NotificationBell type="admin" /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    return seen;
  };
  beforeEach(() => { localStorage.setItem('waves_admin_token', staffToken('admin')); });

  it('drops the Area prefix from the title and gives a row with no actions a Review button that opens its link', async () => {
    serve([row()]);
    const seen = renderInRouter();
    expect(await screen.findByText('Review 56 open follow-ups')).toHaveClass('admin-bell-card-title');
    expect(screen.getByTestId('area-chip')).toHaveTextContent('Schedule');
    const review = screen.getByRole('button', { name: 'Review' });
    expect(review).toHaveClass('admin-bell-btn--primary');
    await act(async () => { fireEvent.click(review); });
    expect(seen.path).toBe('/admin/dispatch?tab=schedule');
  });

  it('labels the open button Open when the title is not a review, and adds none beside server actions', async () => {
    serve([
      row({ title: 'Estimates \u2014 5 unsent drafts', areaChip: 'Estimates', link: '/admin/estimates' }),
      row({
        id: '22222222-2222-4222-8222-222222222222',
        title: 'Comms \u2014 check Rob Reich\u2019s text note',
        areaChip: 'Comms',
        category: 'inbound_sms',
        link: '/admin/communications',
        actions: [{ id: 'save', label: 'Save to profile' }, { id: 'one_visit', label: 'One visit only' }],
      }),
    ]);
    renderInRouter();
    expect(await screen.findByRole('button', { name: 'Open' })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Open' })).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'One visit' })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Done' })).toHaveLength(2);
  });

  it('Show full text unclamps a card with no stored detail (customer quote and body)', async () => {
    serve([row({ title: 'Comms \u2014 check a text note', areaChip: 'Comms', category: 'inbound_sms', source_text: 'A long customer message', detail: null })]);
    renderInRouter();
    fireEvent.click(await screen.findByRole('button', { name: 'More actions' }));
    const card = screen.getByText('Check a text note').closest('.admin-bell-card');
    expect(card).not.toHaveClass('admin-bell-card--expanded');
    fireEvent.click(screen.getByRole('button', { name: 'Show full text' }));
    expect(card).toHaveClass('admin-bell-card--expanded');
    fireEvent.click(screen.getByRole('button', { name: 'Hide full text' }));
    expect(card).not.toHaveClass('admin-bell-card--expanded');
  });

  it('keeps a 44px More target in the card header and lifts the clamps when expanded', () => {
    const css = fs.readFileSync(path.resolve(process.cwd(), 'src/styles/admin-bell.css'), 'utf8');
    const more = css.match(/\.admin-bell-card-head \.admin-bell-btn--more\s*\{[^}]*\}/)?.[0] || '';
    expect(more).not.toMatch(/min-height|min-width|height:/);
    expect(css).toMatch(/\.admin-bell-btn\s*\{[^}]*min-height:\s*44px[^}]*min-width:\s*44px/);
    expect(css).toMatch(/\.admin-bell-card--expanded[^{]*\.admin-bell-body[^{]*\{[^}]*-webkit-line-clamp:\s*unset/);
  });

  it('opens More from the header without opening the row, and keeps Schedule follow-ups in the footer', async () => {
    serve([row({ category: 'billing', detail: 'Full digest text' })]);
    const seen = renderInRouter();
    const more = await screen.findByRole('button', { name: 'More actions' });
    expect(more.closest('.admin-bell-card-head')).not.toBeNull();
    await act(async () => { fireEvent.click(more); });
    expect(seen.path).toBe('/');
    expect(more).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: 'Show full text' })).toBeInTheDocument();
    const followUps = screen.getByRole('button', { name: 'Schedule follow-ups' });
    expect(followUps.closest('.admin-bell-footer-links')).not.toBeNull();
  });
});
