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
  if (path.endsWith('/alerts')) return { alerts: [] };
  if (path.endsWith('/stale-visits')) return { visits: [] };
  if (path.endsWith('/today-completion')) return { total: 2, completed: 1 };
  if (path.endsWith('/ops-scoreboard')) return { window: { from: '2026-06-24', to: '2026-06-30' } };
  if (path.includes('/bi/reports')) return { reports: [] };
  if (path === '/admin/dashboard') return { path, kpis: { revenue: 100 } };
  if (path.includes('/funnel')) return { path, funnel: {} };
  if (path.endsWith('/organic-traffic')) return { path, gsc: {}, ga4: {} };
  if (path.endsWith('/report-engagement')) return { path, total: {} };
  if (path.endsWith('/aging')) return { path, aging: {} };
  if (path.endsWith('/cash-forecast') || path.endsWith('/cash-runway')) return { path, opening: { bank_usd: 1000 } };
  if (path.endsWith('/review-trend')) return { path, trend: [] };
  if (path.includes('/recurring-plans-bridge')) return { path, months: [] };
  if (path.includes('/office-cost-per-stop')) return { path, months: [] };
  if (path.includes('/cross-sell')) return { path, series: [], now: {} };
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

  it('publishes overdue visits and completion while analytics is stalled', async () => {
    const stalled = deferred();
    adminFetch.mockImplementation((path) => path.includes('/funnel') ? stalled.promise : Promise.resolve(response(path)));
    const { result } = renderHook(() => useDashboardData('all', 'period=mtd'));
    await waitFor(() => expect(result.current.values.staleVisits).toEqual({ visits: [] }));
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/admin/dashboard/funnel?period=mtd', expect.anything()));
    expect(result.current.values.today.completed).toBe(1);
    expect(result.current.pending.funnel).toBe(true);
    expect(result.current.pending.staleVisits).toBe(false);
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
    expect(paths).toHaveLength(12);
    expect(paths).toContain('/admin/dashboard/recurring-plans-bridge?months=12');
    expect(paths).toContain('/admin/dashboard/buyer-view');
    expect(paths).toContain('/admin/dashboard/ops-scoreboard');
    expect(paths).toContain('/admin/dashboard-ops/bi/reports?limit=1');
    expect(paths).not.toContain('/admin/dashboard/funnel');
    expect(paths).not.toContain('/admin/dashboard/ebitda-bridge');
    const retainedKpis = result.current.values.kpis;
    rerender({ tab: 'profit' });
    await waitFor(() => expect(result.current.values.ebitda).toBeTruthy());
    // Work and routes already loaded for the Today scorecard, so Profit does not ask for it again.
    expect(adminFetch.mock.calls.slice(12).map(([path]) => path)).toEqual([
      '/admin/dashboard/service-mix?period=mtd',
      '/admin/dashboard/ebitda-bridge',
      '/admin/dashboard/office-cost-per-stop?months=12',
      '/admin/dashboard/cross-sell?months=12',
      '/admin/revenue/overview?period=month',
    ]);
    expect(result.current.values.kpis).toBe(retainedKpis);
    expect(adminFetch.mock.calls.some(([path]) => path.includes('/calls-by-source'))).toBe(false);
    expect(result.current.values.staleVisits).toBeUndefined();
    rerender({ tab: 'today' });
    expect(result.current.values.staleVisits).toEqual({ visits: [] });
    expect(adminFetch).toHaveBeenCalledTimes(17);
    rerender({ tab: 'profit' });
    expect(result.current.values.ebitda).toBeTruthy();
    expect(result.current.values.kpis).toBe(retainedKpis);
    expect(adminFetch).toHaveBeenCalledTimes(17);
  });

  it('refreshes a stale hidden section while reusing shared feeds refreshed more recently', async () => {
    let now = 2_000_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let alertLoads = 0;
    adminFetch.mockImplementation(async (path) => {
      if (path.endsWith('/alerts')) {
        alertLoads += 1;
        return { alerts: alertLoads === 1 ? [] : [{ id: 'new-alert' }] };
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

    expect(result.current.values.alerts).toEqual({ alerts: [] });
    expect(result.current.pending.alerts).toBe(true);
    expect(result.current.values.kpis).toBe(freshSharedKpis);
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    expect(adminFetch.mock.calls.map(([path]) => path)).toEqual([
      '/admin/dashboard/alerts',
      '/admin/dashboard/today-completion',
      '/admin/command-center/stale-visits',
      '/admin/dashboard/buyer-view',
      '/admin/dashboard/ops-scoreboard',
      '/admin/dashboard-ops/bi/reports?limit=1',
      '/admin/ads/capital-allocation?period=quarter',
      '/admin/dashboard/recurring-plans-bridge?months=12',
    ]);
    expect(result.current.values.alerts).toEqual({ alerts: [{ id: 'new-alert' }] });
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
      '/admin/dashboard/service-mix?period=mtd',
    ]);

    await act(async () => newCycle.resolve());
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    expect(adminFetch).toHaveBeenCalledTimes(13);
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
    expect(adminFetch.mock.calls.slice(0, 3).map(([path]) => path)).toEqual([
      '/admin/dashboard/alerts', '/admin/dashboard/today-completion', '/admin/command-center/stale-visits',
    ]);
    const signals = adminFetch.mock.calls.map(([, options]) => options.signal);
    unmount();
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    await settle();
    expect(adminFetch).toHaveBeenCalledTimes(4);
  });

  it('times out an unresponsive request and allows a successful retry', async () => {
    vi.useFakeTimers();
    const stalled = deferred();
    adminFetch.mockImplementation((path) => path.endsWith('/stale-visits') ? stalled.promise : Promise.resolve(response(path)));
    const { result } = renderHook(() => useDashboardData('today', 'period=mtd'));
    await settle();
    await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
    expect(result.current.errors.staleVisits.message).toMatch(/timed out/);
    expect(result.current.refreshing).toBe(false);
    adminFetch.mockImplementation(async (path) => response(path));
    await act(async () => result.current.refresh());
    expect(result.current.errors.staleVisits).toBeNull();
    expect(result.current.values.staleVisits).toEqual({ visits: [] });
    expect(result.current.lastUpdated).not.toBeNull();
    // A provider which ignores abort cannot overwrite the successful retry.
    await act(async () => stalled.resolve({ visits: [{ id: 'late' }] }));
    expect(result.current.values.staleVisits.visits).toEqual([]);
  });

  it('retains the previous empty backlog but marks it stale when refresh fails', async () => {
    const { result } = renderHook(() => useDashboardData('today', 'period=mtd'));
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    adminFetch.mockImplementation(async (path) => {
      if (path.endsWith('/stale-visits')) throw new Error('Unavailable');
      return response(path);
    });
    await act(async () => result.current.refresh());
    expect(result.current.values.staleVisits).toEqual({ visits: [] });
    expect(result.current.errors.staleVisits.message).toBe('Unavailable');
    expect(result.current.pending.staleVisits).toBe(false);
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
    const retainedAlerts = result.current.values.alerts;
    adminFetch.mockClear();

    rerender({ period: 'period=qtd' });

    expect(result.current.values.alerts).toBe(retainedAlerts);
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    expect(adminFetch.mock.calls.map(([path]) => path)).toEqual([
      '/admin/dashboard/core-kpis?period=qtd',
      '/admin/dashboard/sales-capture?period=qtd',
      '/admin/dashboard/funnel?period=qtd',
      '/admin/dashboard/revenue-by-city?period=qtd',
      '/admin/dashboard/calls-by-source?period=qtd',
      '/admin/dashboard/leads-by-source?period=qtd',
      '/admin/dashboard/channel-mix?period=qtd',
      '/admin/dashboard/lead-funnel?period=qtd',
      '/admin/dashboard/channel-roi?period=qtd',
      '/admin/dashboard/service-lines?period=qtd',
      '/admin/dashboard/service-mix?period=qtd',
    ]);
    expect(result.current.values.alerts).toBe(retainedAlerts);
    expect(result.current.values.kpis.path).toContain('period=qtd');
  });

  it('prioritizes the new period and requeues fixed feeds aborted mid-cycle', async () => {
    const oldCycle = deferred();
    const newCycle = deferred();
    let switched = false;
    adminFetch.mockImplementation((path) => {
      if (!switched) return oldCycle.promise;
      const changedPeriod = path.includes('period=qtd');
      const operational = path.endsWith('/alerts') || path.endsWith('/today-completion') || path.endsWith('/stale-visits');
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
      '/admin/dashboard/alerts',
      '/admin/dashboard/today-completion',
      '/admin/command-center/stale-visits',
      '/admin/dashboard/core-kpis?period=qtd',
    ]);
    expect(result.current.pending.alerts).toBe(true);

    await act(async () => newCycle.resolve());
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    expect(adminFetch).toHaveBeenCalledTimes(42);
    expect(adminFetch.mock.calls.slice(4, 18).map(([path]) => path)).toEqual([
      '/admin/dashboard/alerts',
      '/admin/dashboard/today-completion',
      '/admin/command-center/stale-visits',
      '/admin/dashboard/core-kpis?period=qtd',
      '/admin/dashboard/sales-capture?period=qtd',
      '/admin/dashboard/funnel?period=qtd',
      '/admin/dashboard/revenue-by-city?period=qtd',
      '/admin/dashboard/calls-by-source?period=qtd',
      '/admin/dashboard/leads-by-source?period=qtd',
      '/admin/dashboard/channel-mix?period=qtd',
      '/admin/dashboard/lead-funnel?period=qtd',
      '/admin/dashboard/channel-roi?period=qtd',
      '/admin/dashboard/service-lines?period=qtd',
      '/admin/dashboard/service-mix?period=qtd',
    ]);
    expect(result.current.values.kpis).toEqual({ path: 'new-period' });
    expect(result.current.values.alerts).toEqual({ alerts: [] });
    expect(result.current.pending.alerts).toBe(false);

    await act(async () => oldCycle.resolve({
      path: 'old-period', alerts: [{ id: 'late' }], visits: [{ id: 'late' }], total: 99,
    }));
    expect(result.current.values.kpis).toEqual({ path: 'new-period' });
    expect(result.current.values.alerts).toEqual({ alerts: [] });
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
    expect(adminFetch).toHaveBeenCalledTimes(12);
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
    expect(adminFetch).toHaveBeenCalledTimes(12);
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
    expect(result.current.errors.alerts).toBeInstanceOf(Error);
    expect(result.current.errors.staleVisits).toBeInstanceOf(Error);
    expect(result.current.errors.today).toBeInstanceOf(Error);
    expect(result.current.lastUpdated).toBeNull();
  });

  it('treats malformed analytics feeds as unavailable rather than a false empty state', async () => {
    const malformed = ['/admin/dashboard/funnel?period=mtd', '/admin/dashboard/aging', '/admin/dashboard/review-trend'];
    adminFetch.mockImplementation(async (path) => (malformed.includes(path) ? {} : response(path)));
    const { result } = renderHook(() => useDashboardData('all', 'period=mtd'));
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    for (const key of ['funnel', 'aging', 'reviewTrend']) {
      expect(result.current.errors[key]).toBeInstanceOf(Error);
      expect(result.current.values[key]).toBeNull();
    }
  });

  it('accepts an empty but well-formed analytics container as real data', async () => {
    const { result } = renderHook(() => useDashboardData('all', 'period=mtd'));
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    for (const key of ['funnel', 'aging', 'reviewTrend']) expect(result.current.errors[key]).toBeNull();
    expect(result.current.values.aging.aging).toEqual({});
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

  it('does not hydrate cached feeds after expiry, write invalidation, logout, or non-cashForecast 403', async () => {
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
    expect(afterWrite.result.current.values.today).toBeNull();
    afterWrite.unmount();

    // 2. Repopulate, then expire past 60s.
    adminFetch.mockImplementation(async (path) => response(path));
    const fresh = renderHook(() => useDashboardData('today', 'period=mtd'));
    await waitFor(() => expect(fresh.result.current.refreshing).toBe(false));
    fresh.unmount();

    now += 61_000;
    adminFetch.mockReturnValue(stalled.promise);
    const expired = renderHook(() => useDashboardData('today', 'period=mtd'));
    expect(expired.result.current.values.today).toBeNull();
    expired.unmount();

    // 3. Repopulate, then a 403 on an admin feed clears the cache, while cashForecast 403 preserves sibling feeds.
    adminFetch.mockImplementation(async (path) => response(path));
    const cashMount = renderHook(() => useDashboardData('cash', 'period=mtd'));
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
    const nonOwnerCash = renderHook(() => useDashboardData('cash', 'period=mtd'));
    await waitFor(() => expect(nonOwnerCash.result.current.refreshing).toBe(false));
    nonOwnerCash.unmount();

    adminFetch.mockReturnValue(stalled.promise);
    const afterCash403 = renderHook(() => useDashboardData('cash', 'period=mtd'));
    expect(afterCash403.result.current.values.aging).toEqual({ path: '/admin/dashboard/aging', aging: {} });
    expect(afterCash403.result.current.values.cashForecast).toBeNull();
    afterCash403.unmount();

    // 4. Logout clears cached feeds.
    clearAdminReadCache();
    localStorage.removeItem('waves_admin_token');
    const loggedOut = renderHook(() => useDashboardData('cash', 'period=mtd'));
    expect(loggedOut.result.current.values.aging).toBeNull();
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
});
