import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  canIdlePrefetch,
  canIntentPrefetch,
  preloadAdminRouteForPath,
  preloadAdminRouteOnIntent,
  preloadStopSheets,
  resetAdminRoutePreloadForTests,
  routePreloadKeyForPath,
  scheduleDailyAdminPrefetch,
} from './adminRoutePreload';
import {
  handleVitePreloadError,
  resetStaleChunkReloadForTests,
} from './staleChunkReload';

describe('adminRoutePreload', () => {
  beforeEach(() => {
    resetAdminRoutePreloadForTests();
    resetStaleChunkReloadForTests();
  });

  it('maps daily admin routes and aliases to their preload keys', () => {
    expect(routePreloadKeyForPath('/admin/dispatch')).toBe('schedule');
    expect(routePreloadKeyForPath('/admin/schedule')).toBe('schedule');
    expect(routePreloadKeyForPath('/admin/communications')).toBe('messages');
    expect(routePreloadKeyForPath('/admin/pipeline')).toBe('quotes');
    expect(routePreloadKeyForPath('/admin/estimates')).toBe('quotes');
    expect(routePreloadKeyForPath('/admin/customers')).toBe('customers');
    expect(routePreloadKeyForPath('/admin/more')).toBe('menu');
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
      menu: [vi.fn(() => Promise.resolve())],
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

  it("loads what a tap on a stop opens at an idle moment, once, and never on a slow link or when it is stopped first", () => {
    const loaders = { stopSheets: [vi.fn(() => Promise.resolve())] };
    const win = { requestIdleCallback: vi.fn(), cancelIdleCallback: vi.fn() };
    preloadStopSheets({ win, nav: { onLine: true, connection: { effectiveType: '3g' } }, loaders });
    expect(win.requestIdleCallback).not.toHaveBeenCalled();
    win.requestIdleCallback.mockReturnValue(7);
    preloadStopSheets({ win, nav: { onLine: true }, loaders })();
    expect(win.cancelIdleCallback).toHaveBeenCalledWith(7);
    expect(loaders.stopSheets[0]).not.toHaveBeenCalled();
    win.requestIdleCallback.mockImplementation((run) => run());
    preloadStopSheets({ win, nav: { onLine: true }, loaders });
    preloadStopSheets({ win, nav: { onLine: true }, loaders });
    expect(loaders.stopSheets[0]).toHaveBeenCalledTimes(1);
  });

  it('loads the first lists of the phone tabs that are not open', async () => {
    const warm = { schedule: vi.fn(), messages: vi.fn(), customers: vi.fn() };
    const loaders = Object.fromEntries(Object.entries(warm).map(([key, warmTab]) => [key, [async () => ({ warmTab })]]));
    const run = (innerWidth) => {
      scheduleDailyAdminPrefetch({
        hasToken: () => true, nav: { onLine: true }, loaders,
        win: { innerWidth, location: { pathname: '/admin/communications' }, requestIdleCallback: (cb) => cb(), cancelIdleCallback() {} },
      });
      return new Promise((resolve) => setTimeout(resolve));
    };
    await run(1440);
    for (const fn of Object.values(warm)) expect(fn).not.toHaveBeenCalled();
    await run(390);
    expect(warm.schedule).toHaveBeenCalledTimes(1);
    expect(warm.customers).toHaveBeenCalledTimes(1);
    expect(warm.messages).not.toHaveBeenCalled();
  });

  it('tracks speculative imports via trackStaffImport so a failed prefetch does not reload a customer page', async () => {
    let rejectPrefetch;
    const pendingLoader = vi.fn(() => new Promise((_, reject) => { rejectPrefetch = reject; }));
    const prevWindow = globalThis.window;
    const prevStorage = globalThis.sessionStorage;
    const store = new Map();
    vi.stubGlobal('window', { location: { pathname: '/', href: 'https://portal.wavespestcontrol.com/' } });
    vi.stubGlobal('sessionStorage', {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    });

    try {
      preloadAdminRouteForPath('/admin/dispatch', {
        hasToken: () => true,
        loaders: { schedule: [pendingLoader] },
      });
      await Promise.resolve();
      expect(pendingLoader).toHaveBeenCalledTimes(1);

      const reload = vi.fn();
      const preventDefault = vi.fn();
      handleVitePreloadError({ preventDefault }, reload);
      expect(preventDefault).not.toHaveBeenCalled();
      expect(reload).not.toHaveBeenCalled();

      rejectPrefetch(new Error('Failed to fetch dynamically imported module'));
      await new Promise((r) => setTimeout(r, 0));

      // Once settled, staff import tracking clears so real customer preload errors still reload.
      handleVitePreloadError({ preventDefault }, reload);
      expect(preventDefault).toHaveBeenCalledTimes(1);
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      vi.stubGlobal('window', prevWindow);
      vi.stubGlobal('sessionStorage', prevStorage);
    }
  });

  it('maps secondary admin workspace routes and skips intent prefetch on Save-Data, 2G, or offline', async () => {
    expect(routePreloadKeyForPath('/admin/projects?projectId=p1')).toBe('projects');
    expect(routePreloadKeyForPath('/admin/timetracking?tab=approvals')).toBe('timetracking');
    expect(routePreloadKeyForPath('/admin/invoices')).toBe('invoices');
    expect(routePreloadKeyForPath('/admin/service-library')).toBe('serviceLibrary');
    expect(canIntentPrefetch({ onLine: false })).toBe(false);
    expect(canIntentPrefetch({ onLine: true, connection: { saveData: true } })).toBe(false);
    expect(canIntentPrefetch({ onLine: true, connection: { effectiveType: '2g' } })).toBe(false);
    expect(canIntentPrefetch({ onLine: true, connection: { effectiveType: '3g' } })).toBe(true);

    const projectsLoader = vi.fn()
      .mockRejectedValueOnce(new Error('network hiccup'))
      .mockResolvedValueOnce({ default: {} });
    const loaders = { projects: [projectsLoader] };

    expect(preloadAdminRouteOnIntent('/admin/projects', { hasToken: () => true, nav: { onLine: true, connection: { saveData: true } }, loaders })).toBeNull();
    expect(projectsLoader).not.toHaveBeenCalled();

    // First intent attempt fails and clears the dedupe key so a subsequent intent can retry.
    expect(preloadAdminRouteOnIntent('/admin/projects', { hasToken: () => true, nav: { onLine: true }, loaders })).toBe('projects');
    await new Promise((r) => setTimeout(r, 0));
    expect(preloadAdminRouteOnIntent('/admin/projects', { hasToken: () => true, nav: { onLine: true }, loaders })).toBe('projects');
    expect(projectsLoader).toHaveBeenCalledTimes(2);
    // Subsequent duplicate intent is deduplicated once succeeded.
    expect(preloadAdminRouteOnIntent('/admin/projects', { hasToken: () => true, nav: { onLine: true }, loaders })).toBe('projects');
    expect(projectsLoader).toHaveBeenCalledTimes(2);
  });
});

it.each(['slow-2g', '2g', '3g'])('keeps daily background chunks off %s connections', effectiveType => {
  expect(canIdlePrefetch({ onLine: true, connection: { effectiveType } })).toBe(false);
  expect(canIdlePrefetch({ onLine: true, connection: { effectiveType: '4g' } })).toBe(true);
});
