import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  canIdlePrefetch,
  preloadAdminRouteForPath,
  resetAdminRoutePreloadForTests,
  routePreloadKeyForPath,
  scheduleDailyAdminPrefetch,
} from './adminRoutePreload';

describe('adminRoutePreload', () => {
  beforeEach(() => {
    resetAdminRoutePreloadForTests();
  });

  it('maps daily admin routes and aliases to their preload keys', () => {
    expect(routePreloadKeyForPath('/admin/dispatch')).toBe('schedule');
    expect(routePreloadKeyForPath('/admin/schedule')).toBe('schedule');
    expect(routePreloadKeyForPath('/admin/communications')).toBe('messages');
    expect(routePreloadKeyForPath('/admin/pipeline')).toBe('quotes');
    expect(routePreloadKeyForPath('/admin/estimates')).toBe('quotes');
    expect(routePreloadKeyForPath('/admin/customers')).toBe('customers');
    expect(routePreloadKeyForPath('/admin/today')).toBe('today');
    expect(routePreloadKeyForPath('/admin', { isMobile: true })).toBe('schedule');
    expect(routePreloadKeyForPath('/admin', { isMobile: false })).toBe('dashboard');
    expect(routePreloadKeyForPath('/admin/login')).toBeNull();
    expect(routePreloadKeyForPath('/portal')).toBeNull();
  });

  it('preloads matching chunks once when a staff token is present and skips when signed out', () => {
    const scheduleA = vi.fn(() => Promise.resolve());
    const scheduleB = vi.fn(() => Promise.resolve());
    const loaders = { schedule: [scheduleA, scheduleB] };

    expect(preloadAdminRouteForPath('/admin/dispatch', { hasToken: () => false, loaders })).toBeNull();
    expect(scheduleA).not.toHaveBeenCalled();

    expect(preloadAdminRouteForPath('/admin/dispatch', { hasToken: () => true, loaders })).toBe('schedule');
    expect(scheduleA).toHaveBeenCalledTimes(1);
    expect(scheduleB).toHaveBeenCalledTimes(1);

    // Second call for the same key is a no-op.
    preloadAdminRouteForPath('/admin/schedule', { hasToken: () => true, loaders });
    expect(scheduleA).toHaveBeenCalledTimes(1);
  });

  it('respects offline and Save-Data before idle-prefetching daily tabs', () => {
    expect(canIdlePrefetch({ onLine: false })).toBe(false);
    expect(canIdlePrefetch({ onLine: true, connection: { saveData: true } })).toBe(false);
    expect(canIdlePrefetch({ onLine: true, connection: { saveData: false } })).toBe(true);

    const loaders = {
      schedule: [vi.fn(() => Promise.resolve())],
      messages: [vi.fn(() => Promise.resolve())],
      quotes: [vi.fn(() => Promise.resolve())],
      customers: [vi.fn(() => Promise.resolve())],
    };
    let scheduledCb = null;
    const cancelIdle = vi.fn();
    const win = {
      requestIdleCallback: vi.fn((cb) => { scheduledCb = cb; return 42; }),
      cancelIdleCallback: cancelIdle,
    };

    const cancel = scheduleDailyAdminPrefetch({
      hasToken: () => true,
      nav: { onLine: true },
      win,
      loaders,
    });
    expect(win.requestIdleCallback).toHaveBeenCalledTimes(1);
    scheduledCb();
    for (const [fn] of Object.values(loaders)) expect(fn).toHaveBeenCalledTimes(1);
    cancel();
    expect(cancelIdle).toHaveBeenCalledWith(42);
  });
});
