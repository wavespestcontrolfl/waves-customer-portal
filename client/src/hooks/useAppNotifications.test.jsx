// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  native: true,
  token: 'tok-1',
  connectionState: vi.fn(async () => 'granted'),
  requestPermission: vi.fn(async () => 'granted'),
  getCustomerPushStatus: vi.fn(async () => ({ available: true, enabled: true, fresh: true })),
}));

vi.mock('../native/nativePush', () => ({
  isNativeApp: () => mocks.native,
  nativePushConnectionState: mocks.connectionState,
  requestNativePushPermission: mocks.requestPermission,
}));

vi.mock('../utils/api', () => ({
  default: {
    get token() { return mocks.token; },
    getCustomerPushStatus: mocks.getCustomerPushStatus,
  },
}));

import useAppNotifications, { clearAppNotificationCache } from './useAppNotifications';

function Consumer({ customerId = 'cust-1', onValue }) {
  const value = useAppNotifications(true, customerId);
  onValue?.(value);
  return null;
}

beforeEach(() => {
  vi.clearAllMocks();
  clearAppNotificationCache();
  mocks.native = true;
  mocks.token = 'tok-1';
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('useAppNotifications deduplication & TTL cache', () => {
  it('dedupes concurrent mounts and rapid visibilitychange + focus events into one probe within 15s', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let resolveConn;
    mocks.connectionState.mockImplementationOnce(() => new Promise((r) => { resolveConn = r; }));

    const seen = [];
    render(
      <>
        <Consumer customerId="cust-1" onValue={(v) => { seen[0] = v; }} />
        <Consumer customerId="cust-1" onValue={(v) => { seen[1] = v; }} />
        <Consumer customerId="cust-1" onValue={(v) => { seen[2] = v; }} />
      </>,
    );

    expect(mocks.connectionState).toHaveBeenCalledTimes(1);
    await act(async () => { resolveConn('granted'); });
    await waitFor(() => expect(seen[2]?.ready).toBe(true));
    expect(mocks.getCustomerPushStatus).toHaveBeenCalledTimes(1);

    // Rapid visibilitychange + focus burst within 15s hits cache, zero extra calls.
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
    });
    expect(mocks.connectionState).toHaveBeenCalledTimes(1);
    expect(mocks.getCustomerPushStatus).toHaveBeenCalledTimes(1);

    // Explicit refresh() invalidates the cache immediately.
    await act(async () => { seen[0].refresh(); });
    await waitFor(() => expect(mocks.connectionState).toHaveBeenCalledTimes(2));

    // After 15s TTL expires, focus triggers a fresh read once across all 3 consumers.
    await vi.advanceTimersByTimeAsync(16_000);
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(mocks.connectionState).toHaveBeenCalledTimes(3));
  });

  it('invalidates the cache on enable() and scopes entries per customerId/token', async () => {
    let latest;
    const { rerender } = render(<Consumer customerId="cust-1" onValue={(v) => { latest = v; }} />);
    await waitFor(() => expect(latest?.ready).toBe(true));
    expect(mocks.connectionState).toHaveBeenCalledTimes(1);

    await act(async () => { await latest.enable(); });
    await waitFor(() => expect(mocks.connectionState).toHaveBeenCalledTimes(2));

    rerender(<Consumer customerId="cust-2" onValue={(v) => { latest = v; }} />);
    await waitFor(() => expect(mocks.connectionState).toHaveBeenCalledTimes(3));
  });

  it('prevents an invalidated slower probe from overwriting a newer refresh result in cache', async () => {
    let resolveSlow;
    mocks.connectionState
      .mockImplementationOnce(() => new Promise((r) => { resolveSlow = r; }))
      .mockResolvedValueOnce('granted');
    mocks.getCustomerPushStatus.mockResolvedValue({ available: true, enabled: true, fresh: true });

    let latest;
    render(<Consumer customerId="cust-1" onValue={(v) => { latest = v; }} />);
    // Invalidate & start newer probe while the initial probe is still pending.
    await act(async () => { latest.refresh(); });
    await waitFor(() => expect(latest?.ready).toBe(true));

    // Resolve the older invalidated probe last with 'denied'; it must not poison the 15s cache.
    await act(async () => { resolveSlow('denied'); });
    let second;
    render(<Consumer customerId="cust-1" onValue={(v) => { second = v; }} />);
    expect(second?.deviceState).toBe('granted');
    expect(second?.ready).toBe(true);
  });

  it('clears cached status once the last subscriber unmounts so a later mount reads fresh state', async () => {
    let first;
    const view = render(<Consumer customerId="cust-1" onValue={(v) => { first = v; }} />);
    await waitFor(() => expect(first?.ready).toBe(true));
    expect(mocks.getCustomerPushStatus).toHaveBeenCalledTimes(1);

    view.unmount();
    mocks.getCustomerPushStatus.mockResolvedValueOnce({ available: true, enabled: true, fresh: false });
    let next;
    render(<Consumer customerId="cust-1" onValue={(v) => { next = v; }} />);
    await waitFor(() => expect(mocks.getCustomerPushStatus).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(next?.status?.fresh).toBe(false));
    expect(next?.ready).toBe(false);
  });

  it('forces a fresh permission check when returning from hidden background (OS settings) without doubling on focus', async () => {
    let latest;
    render(<Consumer customerId="cust-1" onValue={(v) => { latest = v; }} />);
    await waitFor(() => expect(latest?.ready).toBe(true));
    expect(mocks.connectionState).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });

    mocks.connectionState.mockResolvedValueOnce('denied');
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(latest?.deviceState).toBe('denied'));
    expect(mocks.connectionState).toHaveBeenCalledTimes(2);
    expect(mocks.getCustomerPushStatus).toHaveBeenCalledTimes(2);
  });
});
