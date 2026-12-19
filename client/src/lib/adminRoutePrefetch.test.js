import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  _resetAdminRoutePrefetchForTests,
  normalizeAdminRoutePath,
  prefetchAdminRoute,
  resolveAdminPrefetchKey,
} from './adminRoutePrefetch';

describe('adminRoutePrefetch', () => {
  beforeEach(() => {
    _resetAdminRoutePrefetchForTests();
  });

  it('normalizes query strings, hashes, and trailing slashes across canonical routes and aliases', () => {
    expect(normalizeAdminRoutePath('/admin/dispatch?tab=schedule#top')).toBe('/admin/dispatch');
    expect(normalizeAdminRoutePath('/admin/customers/')).toBe('/admin/customers');
    expect(normalizeAdminRoutePath('')).toBe('/admin');

    expect(resolveAdminPrefetchKey('/admin/schedule')).toBe('dispatch');
    expect(resolveAdminPrefetchKey('/admin/dispatch?tab=schedule')).toBe('dispatch');
    expect(resolveAdminPrefetchKey('/admin/pipeline?tab=leads')).toBe('estimates');
    expect(resolveAdminPrefetchKey('/admin/leads')).toBe('estimates');
    expect(resolveAdminPrefetchKey('/admin/customers/12345')).toBe('customers');
    expect(resolveAdminPrefetchKey('/admin/projects?projectId=abc')).toBe('projects');
    expect(resolveAdminPrefetchKey('/admin/timetracking?tab=approvals')).toBe('timetracking');
    expect(resolveAdminPrefetchKey('/admin/communications')).toBe('communications');
    expect(resolveAdminPrefetchKey('/admin/today/tools')).toBe('today');
    expect(resolveAdminPrefetchKey('/portal/home')).toBeNull();
  });

  it('deduplicates repeated intents across route aliases for the same chunk', () => {
    const dispatchLoader = vi.fn(() => Promise.resolve({ default: {} }));
    const loaders = { dispatch: dispatchLoader };

    expect(prefetchAdminRoute('/admin/dispatch?tab=schedule', { loaders, connection: { saveData: false, effectiveType: '4g' } })).toBe(true);
    expect(prefetchAdminRoute('/admin/schedule', { loaders, connection: { saveData: false, effectiveType: '4g' } })).toBe(false);
    expect(dispatchLoader).toHaveBeenCalledTimes(1);
  });

  it('skips prefetching on Save-Data or 2G connections', () => {
    const customersLoader = vi.fn(() => Promise.resolve({}));
    const loaders = { customers: customersLoader };

    expect(prefetchAdminRoute('/admin/customers', { loaders, connection: { saveData: true, effectiveType: '4g' } })).toBe(false);
    expect(prefetchAdminRoute('/admin/customers', { loaders, connection: { saveData: false, effectiveType: '2g' } })).toBe(false);
    expect(prefetchAdminRoute('/admin/customers', { loaders, connection: { saveData: false, effectiveType: 'slow-2g' } })).toBe(false);
    expect(customersLoader).not.toHaveBeenCalled();
  });

  it('retries cleanly after a transient import rejection without unhandledRejection', async () => {
    const projectsLoader = vi.fn()
      .mockRejectedValueOnce(new Error('network hiccup'))
      .mockResolvedValueOnce({ default: {} });
    const loaders = { projects: projectsLoader };

    expect(prefetchAdminRoute('/admin/projects', { loaders, connection: null })).toBe(true);
    await Promise.resolve();
    await Promise.resolve();

    expect(prefetchAdminRoute('/admin/projects', { loaders, connection: null })).toBe(true);
    expect(projectsLoader).toHaveBeenCalledTimes(2);
  });
});
