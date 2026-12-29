// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import useDashboardData from './useDashboardData';
import { adminFetch } from '../../../utils/admin-fetch';
import { _resetAdminReadCacheForTests, beginAdminWrite, clearAdminReadCache, endAdminWrite } from '../../../lib/adminReadCache';

vi.mock('../../../utils/admin-fetch', () => ({ adminFetch: vi.fn() }));
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};
const response = (path) => {
  if (path === '/admin/kpi-targets') return { targets: [] };
  if (path.endsWith('/today-completion')) return { total: 2, completed: 1 };
  if (path.endsWith('/ops-scoreboard')) return { window: { from: '2026-06-24', to: '2026-06-30' } };
  if (path.includes('/paid-callbacks')) return { items: [] };
  if (path === '/admin/dashboard') return { path, kpis: { revenue: 100 } };
  if (path.endsWith('/report-engagement')) return { path, total: {} };
  if (path.endsWith('/cash-runway')) return { path, opening: { bank_usd: 1000 } };
  if (path.includes('/recurring-plans-bridge')) return { path, months: [] };
  if (path.includes('/ops-buyer-metrics')) return { path, errors: {} };
  if (path.endsWith('/buyer-view')) return { path, months: {}, revenue: {}, recurring: {}, planRevenueKept: {}, grossMargin: {}, ownerProfit: {}, officeCost: {} };
  return { path };
};
const settle = async () => { await act(async () => {}); };

beforeEach(() => {
  adminFetch.mockImplementation(async (path) => response(path));
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  _resetAdminReadCacheForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe('dashboard request recovery', () => {
  it('retains valid KPI targets when a malformed refresh cannot be mapped', async () => {
    const good = { targets: [{ metric: 'gross_margin', target: 60 }] };
    let targets = good;
    adminFetch.mockImplementation(async (path) => path === '/admin/kpi-targets' ? targets : response(path));
    const { result } = renderHook(() => useDashboardData('today', 'period=mtd'));
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    expect(result.current.values.kpiTargets).toBe(good);
    targets = { targets: {} };
    await act(async () => result.current.refresh());
    expect(result.current.errors.kpiTargets).toBeInstanceOf(Error);
    expect(result.current.values.kpiTargets).toBe(good);
    targets = { targets: [] };
    await act(async () => result.current.refresh());
    expect(result.current.errors.kpiTargets).toBeNull();
    expect(result.current.values.kpiTargets).toEqual({ targets: [] });
  });

  it('publishes the day\'s completion while analytics is stalled', async () => {
    const stalled = deferred();
    adminFetch.mockImplementation((path) => path.includes('/service-lines') ? stalled.promise : Promise.resolve(response(path)));
    const { result } = renderHook(() => useDashboardData('all', 'period=mtd'));
    await waitFor(() => expect(result.current.values.today).toEqual({ total: 2, completed: 1 }));
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/admin/dashboard/service-lines?period=mtd', expect.anything()));
    expect(result.current.pending.serviceLines).toBe(true);
    expect(result.current.pending.today).toBe(false);
  });

  it('treats a buyer view missing any container the row reads as unavailable, never as data', async () => {
    adminFetch.mockImplementation(async (path) => path.endsWith('/buyer-view') ? { revenue: {}, officeCost: {} } : response(path));
    const { result } = renderHook(() => useDashboardData('today', 'period=mtd'));
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    expect(result.current.values.buyerView).toBeNull();
    expect(result.current.errors.buyerView).toBeTruthy();
  });

  it('loads only Today and shared metrics until another mobile tab is opened', async () => {
    const { result, rerender } = renderHook(({ tab }) => useDashboardData(tab, 'period=mtd'), { initialProps: { tab: 'today' } });
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    const paths = adminFetch.mock.calls.map(([path]) => path);
    expect(paths).toHaveLength(11);
    expect(paths).toContain('/admin/dashboard/recurring-plans-bridge?months=12');
    expect(paths).toContain('/admin/dashboard/buyer-view');
    expect(paths).toContain('/admin/dashboard/ops-scoreboard');
    expect(paths).toContain('/admin/dashboard-ops/paid-callbacks');
    expect(paths).not.toContain('/admin/dashboard/mrr-trend?months=12');
    expect(paths).not.toContain('/admin/dashboard/ebitda-bridge');
    const retainedKpis = result.current.values.kpis;
    rerender({ tab: 'profit' });
    await waitFor(() => expect(result.current.values.ebitda).toBeTruthy());
    // Work and routes already loaded for the Today scorecard, so Profit does not ask for it again.
    expect(adminFetch.mock.calls.slice(11).map(([path]) => path)).toEqual([
      '/admin/dashboard/ebitda-bridge',
    ]);
    expect(result.current.values.kpis).toBe(retainedKpis);
    expect(adminFetch.mock.calls.some(([path]) => path.includes('/calls-by-source'))).toBe(false);
    expect(result.current.values.today).toBeUndefined();
    rerender({ tab: 'today' });
    expect(result.current.values.today).toEqual({ total: 2, completed: 1 });
    expect(adminFetch).toHaveBeenCalledTimes(12);
    rerender({ tab: 'profit' });
    expect(result.current.values.ebitda).toBeTruthy();
    expect(result.current.values.kpis).toBe(retainedKpis);
    expect(adminFetch).toHaveBeenCalledTimes(12);
  });

  it('refreshes a stale hidden section while reusing shared feeds refreshed more recently', async () => {
    let now = 2_000_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let todayLoads = 0;
    adminFetch.mockImplementation(async (path) => {
      if (path.endsWith('/today-completion')) {
        todayLoads += 1;
        return { total: 2, completed: todayLoads };
      }
      return response(path);
    });
    const { result, rerender } = renderHook(({ tab }) => useDashboardData(tab, 'period=mtd'), {
      initialProps: { tab: 'today' },
    });
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    rerender({ tab: 'profit' });
    await waitFor(() => expect(result.current.refreshing).toBe(false));

    now += 9 * 60 * 1000;
    await act(async () => result.current.refresh());
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    const freshSharedKpis = result.current.values.kpis;
    adminFetch.mockClear();

    now += 30 * 1000;
    rerender({ tab: 'today' });

    expect(result.current.values.today).toEqual({ total: 2, completed: 1 });
    expect(result.current.pending.today).toBe(true);
    expect(result.current.values.kpis).toBe(freshSharedKpis);
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    expect(adminFetch.mock.calls.map(([path]) => path)).toEqual([
      '/admin/dashboard/today-completion',
      '/admin/dashboard/buyer-view',
      '/admin/dashboard/ops-scoreboard',
      '/admin/dashboard-ops/paid-callbacks',
      '/admin/dashboard/compare?period=this_month&against=last_month',
      '/admin/ads/capital-allocation?period=quarter',
      '/admin/dashboard/recurring-plans-bridge?months=12',
    ]);
    expect(result.current.values.today).toEqual({ total: 2, completed: 2 });
    expect(result.current.values.kpis).toBe(freshSharedKpis);
  });

  it('requeues unfinished shared feeds when a section switch aborts their first cycle', async () => {
    const oldCycle = deferred();
    const newCycle = deferred();
    let switched = false;
    adminFetch.mockImplementation((path) => (switched
      ? newCycle.promise.then(() => response(path))
      : oldCycle.promise));
    const { result, rerender } = renderHook(({ tab }) => useDashboardData(tab, 'period=mtd'), {
      initialProps: { tab: 'today' },
    });
    expect(adminFetch).toHaveBeenCalledTimes(4);
    const oldSignals = adminFetch.mock.calls.map(([, options]) => options.signal);

    switched = true;
    rerender({ tab: 'profit' });

    expect(oldSignals.every((signal) => signal.aborted)).toBe(true);
    expect(adminFetch).toHaveBeenCalledTimes(8);
    expect(adminFetch.mock.calls.slice(4).map(([path]) => path)).toEqual([
      '/admin/dashboard/core-kpis?period=mtd',
      '/admin/kpi-targets',
      '/admin/dashboard/kpi-history?days=90',
      '/admin/dashboard/ebitda-bridge',
    ]);

    await act(async () => newCycle.resolve());
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    expect(adminFetch).toHaveBeenCalledTimes(9);
    expect(result.current.values.kpis.path).toContain('period=mtd');
    expect(result.current.values.ebitda).toBeTruthy();
    expect(result.current.pending.kpis).toBe(false);

    await act(async () => oldCycle.resolve({ path: 'old-shared' }));
    expect(result.current.values.kpis.path).toContain('period=mtd');
  });

  it('limits simultaneous requests to four and aborts them on unmount', async () => {
    const stalled = deferred();
    adminFetch.mockReturnValue(stalled.promise);
    const { unmount } = renderHook(() => useDashboardData('all', 'period=mtd'));
    expect(adminFetch).toHaveBeenCalledTimes(4);
    expect(adminFetch.mock.calls[0][0]).toBe('/admin/dashboard/today-completion');
    const signals = adminFetch.mock.calls.map(([, options]) => options.signal);
    unmount();
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    await settle();
    expect(adminFetch).toHaveBeenCalledTimes(4);
  });

  it('times out an unresponsive request and allows a successful retry', async () => {
    vi.useFakeTimers();
    const stalled = deferred();
    adminFetch.mockImplementation((path) => path.endsWith('/today-completion') ? stalled.promise : Promise.resolve(response(path)));
    const { result } = renderHook(() => useDashboardData('today', 'period=mtd'));
    await settle();
    await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
    expect(result.current.errors.today.message).toMatch(/timed out/);
    expect(result.current.refreshing).toBe(false);
    adminFetch.mockImplementation(async (path) => response(path));
    await act(async () => result.current.refresh());
    expect(result.current.errors.today).toBeNull();
    expect(result.current.values.today).toEqual({ total: 2, completed: 1 });
    expect(result.current.lastUpdated).not.toBeNull();
    // A provider which ignores abort cannot overwrite the successful retry.
    await act(async () => stalled.resolve({ total: 9, completed: 9 }));
    expect(result.current.values.today).toEqual({ total: 2, completed: 1 });
  });

  it('retains the previous count but marks it stale when refresh fails', async () => {
    const { result } = renderHook(() => useDashboardData('today', 'period=mtd'));
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    adminFetch.mockImplementation(async (path) => {
      if (path.endsWith('/today-completion')) throw new Error('Unavailable');
      return response(path);
    });
    await act(async () => result.current.refresh());
    expect(result.current.values.today).toEqual({ total: 2, completed: 1 });
    expect(result.current.errors.today.message).toBe('Unavailable');
    expect(result.current.pending.today).toBe(false);
  });

  it('rejects a root dashboard response without kpis, retains prior data, and recovers on refresh', async () => {
    let rootAttempt = 0;
    adminFetch.mockImplementation(async (path) => {
      if (path !== '/admin/dashboard') return response(path);
      rootAttempt += 1;
      if (rootAttempt === 1) return { kpis: { revenue: 100 } };
      if (rootAttempt === 2) return { summary: 'missing required KPI payload' };
      return { kpis: { revenue: 125 } };
    });
    const { result } = renderHook(() => useDashboardData('growth', 'period=mtd'));
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    const retained = result.current.values.data;

    await act(async () => result.current.refresh());
    await waitFor(() => expect(result.current.errors.data).toBeInstanceOf(Error));
    expect(result.current.values.data).toBe(retained);
    expect(result.current.pending.data).toBe(false);

    await act(async () => result.current.refresh());
    await waitFor(() => expect(result.current.errors.data).toBeNull());
    expect(result.current.values.data).toEqual({ kpis: { revenue: 125 } });
  });

  it('refetches only period-driven feeds after a completed desktop cycle', async () => {
    const { result, rerender } = renderHook(({ period }) => useDashboardData('all', period), {
      initialProps: { period: 'period=mtd' },
    });
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    const retainedToday = result.current.values.today;
    adminFetch.mockClear();

    rerender({ period: 'period=qtd' });

    expect(result.current.values.today).toBe(retainedToday);
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    expect(adminFetch.mock.calls.map(([path]) => path)).toEqual([
      '/admin/dashboard/core-kpis?period=qtd',
      '/admin/dashboard/revenue-by-city?period=qtd',
      '/admin/dashboard/calls-by-source?period=qtd',
      '/admin/dashboard/leads-by-source?period=qtd',
      '/admin/dashboard/channel-mix?period=qtd',
      '/admin/dashboard/lead-funnel?period=qtd',
      '/admin/dashboard/service-lines?period=qtd',
    ]);
    expect(result.current.values.today).toBe(retainedToday);
    expect(result.current.values.kpis.path).toContain('period=qtd');
  });

  it('prioritizes the new period and requeues fixed feeds aborted mid-cycle', async () => {
    const oldCycle = deferred();
    const newCycle = deferred();
    let switched = false;
    adminFetch.mockImplementation((path) => {
      if (!switched) return oldCycle.promise;
      const changedPeriod = path.includes('period=qtd');
      const operational = path.endsWith('/today-completion');
      if (changedPeriod || operational) {
        return newCycle.promise.then(() => (changedPeriod ? { path: 'new-period' } : response(path)));
      }
      return Promise.resolve(response(path));
    });
    const { result, rerender } = renderHook(({ period }) => useDashboardData('all', period), {
      initialProps: { period: 'period=mtd' },
    });
    expect(adminFetch).toHaveBeenCalledTimes(4);
    const oldSignals = adminFetch.mock.calls.map(([, options]) => options.signal);

    switched = true;
    rerender({ period: 'period=qtd' });

    expect(oldSignals.every((signal) => signal.aborted)).toBe(true);
    expect(adminFetch).toHaveBeenCalledTimes(8);
    expect(adminFetch.mock.calls.slice(4).map(([path]) => path)).toEqual([
      '/admin/dashboard/today-completion',
      '/admin/dashboard/core-kpis?period=qtd',
      '/admin/dashboard/revenue-by-city?period=qtd',
      '/admin/dashboard/calls-by-source?period=qtd',
    ]);
    expect(result.current.pending.today).toBe(true);

    await act(async () => newCycle.resolve());
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    expect(adminFetch).toHaveBeenCalledTimes(31);
    expect(adminFetch.mock.calls.slice(4, 12).map(([path]) => path)).toEqual([
      '/admin/dashboard/today-completion',
      '/admin/dashboard/core-kpis?period=qtd',
      '/admin/dashboard/revenue-by-city?period=qtd',
      '/admin/dashboard/calls-by-source?period=qtd',
      '/admin/dashboard/leads-by-source?period=qtd',
      '/admin/dashboard/channel-mix?period=qtd',
      '/admin/dashboard/lead-funnel?period=qtd',
      '/admin/dashboard/service-lines?period=qtd',
    ]);
    expect(result.current.values.kpis).toEqual({ path: 'new-period' });
    expect(result.current.values.today).toEqual({ total: 2, completed: 1 });
    expect(result.current.pending.today).toBe(false);

    await act(async () => oldCycle.resolve({
      path: 'old-period', total: 99, completed: 99,
    }));
    expect(result.current.values.kpis).toEqual({ path: 'new-period' });
    expect(result.current.values.today).toEqual({ total: 2, completed: 1 });
  });

  it('does not show old-period KPIs or accept late results after a period switch', async () => {
    const oldPeriod = deferred();
    adminFetch.mockImplementation((path) => path.includes('core-kpis?period=mtd') ? oldPeriod.promise : Promise.resolve(response(path)));
    const { result, rerender } = renderHook(({ period }) => useDashboardData('today', period), { initialProps: { period: 'period=mtd' } });
    await settle();
    rerender({ period: 'period=qtd' });
    expect(result.current.values.kpis).toBeNull();
    await waitFor(() => expect(result.current.values.kpis?.path).toContain('period=qtd'));
    await act(async () => oldPeriod.resolve({ path: 'old-period' }));
    expect(result.current.values.kpis.path).toContain('period=qtd');
  });

  it('pauses polling in a hidden tab and refreshes on return', async () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useDashboardData('today', 'period=mtd'));
    await settle();
    expect(result.current.refreshing).toBe(false);
    adminFetch.mockClear();
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    await act(async () => { await vi.advanceTimersByTimeAsync(180000); });
    expect(adminFetch).not.toHaveBeenCalled();
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    expect(adminFetch).toHaveBeenCalledTimes(11);
  });

  it('refreshes a visible dashboard after one minute', async () => {
    vi.useFakeTimers();
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    const { result } = renderHook(() => useDashboardData('today', 'period=mtd'));
    await settle();
    adminFetch.mockClear();
    await act(async () => { await vi.advanceTimersByTimeAsync(59999); });
    expect(adminFetch).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(adminFetch).toHaveBeenCalledTimes(11);
    expect(result.current.refreshing).toBe(false);
  });

  it('asks for a fresh read on "Try again", since the cached answer can hold the failed part, and not on the minute refresh', async () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook((period) => useDashboardData('today', period), { initialProps: 'period=mtd' });
    await settle();
    const modes = () => [...new Set(adminFetch.mock.calls.map(([, options]) => options.cache === 'reload'))];
    expect(modes()).toEqual([false]);
    adminFetch.mockClear();
    await act(async () => result.current.refresh());
    expect(modes()).toEqual([true]);
    adminFetch.mockClear();
    rerender('period=ytd'); // one fresh read per press: a period change right after it may use the cache again
    await settle();
    expect(modes()).toEqual([false]);
    adminFetch.mockClear();
    await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
    expect(modes()).toEqual([false]);
  });

  it('treats malformed operational feeds as unavailable rather than empty', async () => {
    adminFetch.mockResolvedValue({});
    const { result } = renderHook(() => useDashboardData('today', 'period=mtd'));
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    expect(result.current.errors.today).toBeInstanceOf(Error);
    expect(result.current.lastUpdated).toBeNull();
  });

  it('treats malformed analytics feeds as unavailable rather than a false empty state', async () => {
    const malformed = ['/admin/dashboard/report-engagement', '/admin/dashboard'];
    adminFetch.mockImplementation(async (path) => (malformed.includes(path) ? {} : response(path)));
    const { result } = renderHook(() => useDashboardData('all', 'period=mtd'));
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    for (const key of ['reportEngagement', 'data']) {
      expect(result.current.errors[key]).toBeInstanceOf(Error);
      expect(result.current.values[key]).toBeNull();
    }
  });

  it('accepts an empty but well-formed analytics container as real data', async () => {
    const { result } = renderHook(() => useDashboardData('all', 'period=mtd'));
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    for (const key of ['reportEngagement', 'data']) expect(result.current.errors[key]).toBeNull();
    expect(result.current.values.reportEngagement.total).toEqual({});
  });

  it('hydrates cached dashboard feeds on remount within 60s while revalidating live', async () => {
    let now = 3_000_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    localStorage.setItem('waves_admin_token', 'staff-jwt-1');

    const first = renderHook(() => useDashboardData('today', 'period=mtd'));
    await waitFor(() => expect(first.result.current.refreshing).toBe(false));
    expect(first.result.current.values.today).toEqual({ total: 2, completed: 1 });
    first.unmount();

    now += 15_000;
    const liveReload = deferred();
    adminFetch.mockImplementation((path) => (
      path.endsWith('/today-completion') ? liveReload.promise : Promise.resolve(response(path))
    ));

    const second = renderHook(() => useDashboardData('today', 'period=mtd'));
    // Frame 0 renders hydrated values immediately while background revalidation runs.
    expect(second.result.current.values.today).toEqual({ total: 2, completed: 1 });
    expect(second.result.current.pending.today).toBe(true);

    await act(async () => liveReload.resolve({ total: 5, completed: 4 }));
    await waitFor(() => expect(second.result.current.refreshing).toBe(false));
    expect(second.result.current.values.today).toEqual({ total: 5, completed: 4 });
  });

  it('marks feeds from before a write or the last minute as old, and shows none after a logout or a refusal', async () => {
    let now = 4_000_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    localStorage.setItem('waves_admin_token', 'staff-jwt-1');

    const first = renderHook(() => useDashboardData('today', 'period=mtd'));
    await waitFor(() => expect(first.result.current.refreshing).toBe(false));
    first.unmount();

    // 1. Write invalidation clears the cache immediately.
    beginAdminWrite();
    endAdminWrite();
    const stalled = deferred();
    adminFetch.mockReturnValue(stalled.promise);
    const afterWrite = renderHook(() => useDashboardData('today', 'period=mtd'));
    expect(afterWrite.result.current.values.today).toEqual({ total: 2, completed: 1 });
    expect(afterWrite.result.current.old).toBe(true);
    afterWrite.unmount();

    // 2. Repopulate, then expire past 60s.
    adminFetch.mockImplementation(async (path) => response(path));
    const fresh = renderHook(() => useDashboardData('today', 'period=mtd'));
    await waitFor(() => expect(fresh.result.current.refreshing).toBe(false));
    fresh.unmount();

    now += 61_000;
    adminFetch.mockReturnValue(stalled.promise);
    const expired = renderHook(() => useDashboardData('today', 'period=mtd'));
    expect(expired.result.current.values.today).toEqual({ total: 2, completed: 1 });
    expect(expired.result.current.old).toBe(true);
    expired.unmount();

    // 3. Repopulate, then a 403 on an admin feed clears the cache, while cashForecast 403 preserves sibling feeds.
    adminFetch.mockImplementation(async (path) => response(path));
    const cashMount = renderHook(() => useDashboardData('key', 'period=mtd'));
    await waitFor(() => expect(cashMount.result.current.refreshing).toBe(false));
    cashMount.unmount();

    adminFetch.mockImplementation(async (path) => {
      if (path.endsWith('/cash-runway')) {
        const err = new Error('Forbidden');
        err.status = 403;
        throw err;
      }
      return response(path);
    });
    const nonOwnerCash = renderHook(() => useDashboardData('key', 'period=mtd'));
    await waitFor(() => expect(nonOwnerCash.result.current.refreshing).toBe(false));
    nonOwnerCash.unmount();

    adminFetch.mockReturnValue(stalled.promise);
    const afterCash403 = renderHook(() => useDashboardData('key', 'period=mtd'));
    expect(afterCash403.result.current.values.today).toEqual({ total: 2, completed: 1 });
    expect(afterCash403.result.current.values.cashForecast).toBeNull();
    afterCash403.unmount();

    // 4. Logout clears cached feeds.
    clearAdminReadCache();
    localStorage.removeItem('waves_admin_token');
    const loggedOut = renderHook(() => useDashboardData('key', 'period=mtd'));
    expect(loggedOut.result.current.values.today).toBeNull();
  });

  it('revalidates retained feeds on a mobile section switch when a mutation bumped adminReadCache version', async () => {
    let kpiVersion = 1;
    adminFetch.mockImplementation(async (path) => {
      if (path.includes('/core-kpis')) return { path, version: kpiVersion };
      return response(path);
    });
    const { result, rerender } = renderHook(({ tab }) => useDashboardData(tab, 'period=mtd'), {
      initialProps: { tab: 'today' },
    });
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    expect(result.current.values.kpis.version).toBe(1);

    // An admin mutation invalidates adminReadCache while Dashboard stays mounted.
    kpiVersion = 2;
    beginAdminWrite();
    endAdminWrite();

    rerender({ tab: 'profit' });
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    expect(result.current.values.kpis.version).toBe(2);
  });

  describe('the last numbers', () => {
    const user = (id) => {
      localStorage.setItem('waves_admin_token', `staff-jwt-${id}`);
      localStorage.setItem('waves_admin_user', JSON.stringify({ id, role: 'admin' }));
    };
    const visit = async (section = 'key') => {
      const view = renderHook(() => useDashboardData(section, ''));
      await waitFor(() => expect(view.result.current.refreshing).toBe(false));
      return view;
    };
    let now;
    beforeEach(() => {
      now = Date.parse('2026-12-29T17:00:00Z');
      vi.spyOn(Date, 'now').mockImplementation(() => now);
      user('one');
    });
    const refuse = (end) => adminFetch.mockImplementation((path) => (path.endsWith(end)
      ? Promise.reject(Object.assign(new Error('Forbidden'), { status: 403 })) : Promise.resolve(response(path))));

    it('stay, no longer old, once the server has answered or failed', async () => {
      (await visit()).unmount();
      now += 5 * 60_000;
      const second = renderHook(() => useDashboardData('key', ''));
      expect(second.result.current.old).toBe(true);
      await waitFor(() => expect(second.result.current.refreshing).toBe(false));
      expect(second.result.current.old).toBe(false);
      second.unmount();
      now += 5 * 60_000;
      adminFetch.mockImplementation(() => Promise.reject(new Error('down')));
      const { result } = await visit();
      expect(result.current.old).toBe(false);
      expect(result.current.values.today).toEqual({ total: 2, completed: 1 });
      expect(result.current.errors.today).toBeInstanceOf(Error);
    });

    it('are gone after an hour, and for another login', async () => {
      (await visit()).unmount();
      const stalled = deferred();
      adminFetch.mockReturnValue(stalled.promise);
      now += 61 * 60_000;
      const late = renderHook(() => useDashboardData('key', ''));
      expect(late.result.current.values.today).toBeNull();
      late.unmount();
      now -= 59 * 60_000;
      user('two');
      expect(renderHook(() => useDashboardData('key', '')).result.current.values.today).toBeNull();
    });

    it('of a feed the server refuses leave the screen and the copy', async () => {
      (await visit()).unmount();
      now += 5 * 60_000;
      refuse('/cash-runway');
      const refused = await visit();
      expect(refused.result.current.values.cashForecast).toBeNull();
      expect(refused.result.current.values.today).toEqual({ total: 2, completed: 1 });
      refused.unmount();
      now += 5 * 60_000;
      adminFetch.mockReturnValue(deferred().promise);
      const next = renderHook(() => useDashboardData('key', ''));
      expect(next.result.current.values.cashForecast).toBeNull();
      expect(next.result.current.values.today).toEqual({ total: 2, completed: 1 });
    });
  });
});
