// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const nativeState = vi.hoisted(() => ({ native: true, platform: 'android' }));
const capAppMock = vi.hoisted(() => ({
  addListener: vi.fn(async () => ({ remove: vi.fn() })),
  minimizeApp: vi.fn(async () => {}),
  exitApp: vi.fn(async () => {}),
}));
const pushMock = vi.hoisted(() => ({
  createChannel: vi.fn(async () => {}),
  addListener: vi.fn(),
  checkPermissions: vi.fn(async () => ({ receive: 'granted' })),
  requestPermissions: vi.fn(async () => ({ receive: 'granted' })),
  register: vi.fn(async () => {}),
}));

vi.mock('../native/platform', () => ({
  isNativeApp: () => nativeState.native,
  nativePlatform: () => nativeState.platform,
  hasSessionToken: () => false,
}));
vi.mock('@capacitor/app', () => ({ App: capAppMock }));
vi.mock('@capacitor/push-notifications', () => ({ PushNotifications: pushMock }));

import { handleAndroidBackButton, _resetNativeBackButtonForTests } from '../native/nativeBackButton';
import { nativePushPermissionState } from '../native/nativePush';
import DocumentActionBar from '../components/DocumentActionBar';
import HelpPhoneLink from '../components/brand/HelpPhoneLink';
import TrustFooter from '../components/brand/TrustFooter';
import NewsletterSignup from '../components/NewsletterSignup';
import NewsletterArchivePage from './NewsletterArchivePage';
import ReceiptPage from './ReceiptPage';

afterEach(() => {
  cleanup();
  _resetNativeBackButtonForTests();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  document.querySelectorAll('meta[name="robots"]').forEach((el) => el.remove());
  document.title = '';
  window.history.replaceState({}, '', '/');
});

describe('PR 4 customer SPA & native app polish regressions', () => {
  it('nativePush removes already-registered listeners if bindPushListeners fails partway through', async () => {
    const removeFirst = vi.fn(async () => {});
    const removeSecond = vi.fn(async () => {});
    pushMock.addListener
      .mockResolvedValueOnce({ remove: removeFirst })
      .mockResolvedValueOnce({ remove: removeSecond })
      .mockRejectedValueOnce(new Error('bridge reset'));

    nativeState.native = true;
    nativeState.platform = 'ios';
    const perm = await nativePushPermissionState();
    // Preserves live OS permission even when listener setup fails partway.
    expect(perm).toBe('granted');
    expect(removeFirst).toHaveBeenCalledTimes(1);
    expect(removeSecond).toHaveBeenCalledTimes(1);
  });

  it('nativePush releases a stalled bind or Android channel setup on timeout so retries succeed and late handles clean up', async () => {
    vi.useFakeTimers();
    try {
      let resolveStalled;
      const removeLate = vi.fn(async () => {});
      pushMock.createChannel.mockImplementationOnce(() => new Promise(() => {}));
      pushMock.addListener
        .mockImplementationOnce(() => new Promise((resolve) => {
          resolveStalled = () => resolve({ remove: removeLate });
        }))
        .mockResolvedValue({ remove: vi.fn(async () => {}) });

      // Stalled Android createChannel times out without wedging subsequent retries.
      nativeState.native = true;
      nativeState.platform = 'android';
      const channelStalled = nativePushPermissionState();
      await vi.advanceTimersByTimeAsync(10001);
      await expect(channelStalled).resolves.toBe('granted');

      // Stalled addListener times out, retry succeeds, and late handle is removed.
      nativeState.platform = 'ios';
      const firstPromise = nativePushPermissionState();
      await vi.advanceTimersByTimeAsync(10001);
      await expect(firstPromise).resolves.toBe('granted');

      await expect(nativePushPermissionState()).resolves.toBe('granted');

      resolveStalled();
      await vi.advanceTimersByTimeAsync(0);
      expect(removeLate).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('nativeBackButton minimizes cleanly on /?tab=dashboard and keeps history-back for /?notificationProperty=...', async () => {
    const backSpy = vi.spyOn(window.history, 'back').mockImplementation(() => {});
    try {
      window.history.replaceState({}, '', '/?tab=dashboard');
      expect(await handleAndroidBackButton({ canGoBack: true }, capAppMock)).toBe('minimized');
      expect(capAppMock.minimizeApp).toHaveBeenCalledTimes(1);
      expect(backSpy).not.toHaveBeenCalled();

      window.history.replaceState({}, '', '/?notificationProperty=cust-1');
      expect(await handleAndroidBackButton({ canGoBack: true }, capAppMock)).toBe('history-back');
      expect(backSpy).toHaveBeenCalledTimes(1);
    } finally {
      backSpy.mockRestore();
    }
  });

  it('DocumentActionBar gives primary gold accent only to Download PDF and chip styling to secondary actions', () => {
    nativeState.native = false;
    const { container } = render(<DocumentActionBar pdfUrl="/api/doc/1.pdf" />);
    const accented = container.querySelectorAll('[data-glass-accent]');
    expect(accented).toHaveLength(1);
    expect(accented[0]).toHaveTextContent('Download PDF');
    expect(screen.getByRole('button', { name: /Share/i })).toHaveAttribute('data-glass', 'chip');
    expect(screen.getByRole('button', { name: /Print/i })).toHaveAttribute('data-glass', 'chip');
    expect(screen.getByRole('link', { name: /Portal Login/i })).toHaveAttribute('data-glass', 'chip');
  });

  it('HelpPhoneLink customer portal icon navigates via React Router without a full page reload', () => {
    render(
      <MemoryRouter initialEntries={['/pay/abc']}>
        <Routes>
          <Route path="/" element={<div>Portal Home Route</div>} />
          <Route path="/pay/:token" element={<HelpPhoneLink />} />
        </Routes>
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('link', { name: 'Customer portal' }));
    expect(screen.getByText('Portal Home Route')).toBeInTheDocument();
  });

  it('TrustFooter light tone meets AA contrast and NewsletterSignup blurb uses >= 14px font', () => {
    const { container: footerContainer } = render(<TrustFooter tone="light" />);
    expect(footerContainer.firstChild.style.color).toBe('rgba(255, 255, 255, 0.78)');

    render(<NewsletterSignup source="test" heading="Pest Insider" blurb="Monthly seasonal pest advice." />);
    expect(screen.getByText('Monthly seasonal pest advice.').style.fontSize).toBe('14px');
  });

  it('NewsletterArchivePage shows an accessible loading status instead of a blank screen and encodes id', async () => {
    let resolveFetch;
    const fetchMock = vi.fn(() => new Promise((resolve) => {
      resolveFetch = () => resolve({
        ok: true,
        status: 200,
        json: async () => ({ subject: 'Fall Ant Guide', sentAt: '2026-11-01T15:00:00Z', html: '<p>Hello</p>' }),
      });
    }));
    vi.stubGlobal('fetch', fetchMock);

    render(
      <MemoryRouter initialEntries={['/newsletter/archive/issue%2042']}>
        <Routes><Route path="/newsletter/archive/:id" element={<NewsletterArchivePage />} /></Routes>
      </MemoryRouter>,
    );
    expect(screen.getByRole('status')).toHaveTextContent(/Loading newsletter issue/i);
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/public/newsletter/posts/issue%2042'));
    resolveFetch();
    await waitFor(() => expect(document.title).toBe('Fall Ant Guide | Waves Pest Control'));
  });

  it('ReceiptPage includes prefers-reduced-motion rule, encodes token, and applies noindex', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        invoice: { invoiceNumber: 'INV-42', status: 'paid', total: 95, subtotal: 95, taxAmount: 0, lineItems: [] },
        payment: { amount: 95, method: 'card', paidAt: '2026-11-20T15:00:00Z' },
        customer: { firstName: 'Alex' },
        service: { type: 'Pest Control', date: '2026-11-20' },
      }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    const { container } = render(
      <MemoryRouter initialEntries={['/receipt/rec%20tok']}>
        <Routes><Route path="/receipt/:token" element={<ReceiptPage />} /></Routes>
      </MemoryRouter>,
    );
    await screen.findAllByText(/INV-42/);
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/receipt/rec%20tok'), expect.any(Object));
    expect(container.innerHTML).toContain('prefers-reduced-motion: reduce');
    expect(document.head.querySelector('meta[name="robots"]')).not.toBeNull();
  });
});
