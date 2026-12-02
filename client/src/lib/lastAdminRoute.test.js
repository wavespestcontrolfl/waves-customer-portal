// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import {
  LAST_ADMIN_ROUTE_TTL_MS,
  clearLastAdminRoutes,
  isRestorableAdminRoute,
  readLastAdminRoute,
  saveLastAdminRoute,
} from './lastAdminRoute';

afterEach(() => {
  localStorage.clear();
});

describe('lastAdminRoute', () => {
  it('saves and restores a fresh route per account id', () => {
    const now = 1_700_000_000_000;
    expect(saveLastAdminRoute('acct-1', { pathname: '/admin/pipeline', search: '?tab=new', hash: '' }, 'admin', { now })).toBe(true);
    expect(readLastAdminRoute('acct-1', 'admin', { now: now + 60_000 })).toBe('/admin/pipeline?tab=new');
    expect(readLastAdminRoute('acct-2', 'admin', { now: now + 60_000 })).toBeNull();
  });

  it('expires routes older than 4 hours', () => {
    const now = 1_700_000_000_000;
    saveLastAdminRoute('acct-1', { pathname: '/admin/communications', search: '', hash: '#tab=calls' }, 'admin', { now });
    expect(readLastAdminRoute('acct-1', 'admin', { now: now + LAST_ADMIN_ROUTE_TTL_MS })).toBe('/admin/communications#tab=calls');
    expect(readLastAdminRoute('acct-1', 'admin', { now: now + LAST_ADMIN_ROUTE_TTL_MS + 1 })).toBeNull();
  });

  it('rejects auth, menu, dev, traversal, and role-forbidden routes', () => {
    for (const bad of ['/admin', '/admin/', '/admin/login', '/admin/more', '/admin/_design-system/flags', '/admin/../login', '/customer']) {
      expect(isRestorableAdminRoute(bad, 'admin'), bad).toBe(false);
    }
    expect(isRestorableAdminRoute('/admin/invoices', 'admin')).toBe(true);
    expect(isRestorableAdminRoute('/admin/invoices', 'technician')).toBe(false);
    expect(isRestorableAdminRoute('/admin/schedule', 'technician')).toBe(true);
  });

  it('clears all saved staff routes on sign-out and survives corrupt JSON', () => {
    const now = 1_700_000_000_000;
    saveLastAdminRoute('acct-1', { pathname: '/admin/customers', search: '', hash: '' }, 'admin', { now });
    saveLastAdminRoute('acct-2', { pathname: '/admin/schedule', search: '', hash: '' }, 'technician', { now });
    clearLastAdminRoutes();
    expect(readLastAdminRoute('acct-1', 'admin', { now })).toBeNull();
    expect(readLastAdminRoute('acct-2', 'technician', { now })).toBeNull();

    localStorage.setItem('waves_admin_last_route:acct-1', '{broken');
    expect(readLastAdminRoute('acct-1', 'admin', { now })).toBeNull();
  });
});
