import { useEffect } from 'react';
import { isPathAdminOnly } from '../config/adminNavigation';

// Saves the last active /admin/* route per staff account on this device so
// reopening Waves Admin on a phone restores the stop, quote, or thread you
// were working on instead of forcing you back to Dashboard.
const LAST_ROUTE_PREFIX = 'waves_admin_last_route:';
export const LAST_ADMIN_ROUTE_TTL_MS = 4 * 60 * 60 * 1000;
const MAX_ROUTE_LENGTH = 512;

const NON_RESTORABLE_PREFIXES = [
  '/admin/login',
  '/admin/change-password',
  '/admin/two-step',
  '/admin/forgot-password',
  '/admin/reset-password',
  '/admin/report-preview',
  '/admin/more',
  '/admin/_design-system',
];

export const lastAdminRouteKey = (accountId) => `${LAST_ROUTE_PREFIX}${accountId}`;

function splitPath(fullPath) {
  const raw = String(fullPath || '').trim();
  const cut = raw.search(/[?#]/);
  return { raw, pathname: cut === -1 ? raw : raw.slice(0, cut) };
}

const ADMIN_SUBPATH_RE = /^\/admin\//;

export function isRestorableAdminRoute(fullPath, role) {
  const { raw, pathname } = splitPath(fullPath);
  if (!raw || raw.length > MAX_ROUTE_LENGTH) return false;
  if (/[\r\n\0]/.test(raw) || pathname.includes('..')) return false;
  const lower = pathname.toLowerCase().replace(/\/+$/, '');
  if (!ADMIN_SUBPATH_RE.test(lower)) return false;
  if (NON_RESTORABLE_PREFIXES.some((prefix) => lower === prefix || lower.startsWith(`${prefix}/`))) {
    return false;
  }
  if (role !== 'admin' && isPathAdminOnly(lower)) return false;
  return true;
}

export function saveLastAdminRoute(accountId, location, role, { storage, now = Date.now() } = {}) {
  if (!accountId || !location?.pathname) return false;
  const fullPath = `${location.pathname}${location.search || ''}${location.hash || ''}`;
  if (!isRestorableAdminRoute(fullPath, role)) return false;
  try {
    (storage || localStorage).setItem(
      lastAdminRouteKey(accountId),
      JSON.stringify({ path: fullPath, savedAt: now }),
    );
    return true;
  } catch {
    return false;
  }
}

export function readLastAdminRoute(accountId, role, { storage, now = Date.now() } = {}) {
  if (!accountId) return null;
  try {
    const raw = (storage || localStorage).getItem(lastAdminRouteKey(accountId));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const savedAt = Number(parsed?.savedAt);
    if (!Number.isFinite(savedAt) || now - savedAt > LAST_ADMIN_ROUTE_TTL_MS || now < savedAt - 60_000) {
      return null;
    }
    return isRestorableAdminRoute(parsed?.path, role) ? parsed.path : null;
  } catch {
    return null;
  }
}

export function clearLastAdminRoutes({ storage } = {}) {
  try {
    const store = storage || localStorage;
    const keys = [];
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i);
      if (key && key.startsWith(LAST_ROUTE_PREFIX)) keys.push(key);
    }
    keys.forEach((key) => store.removeItem(key));
  } catch {
    // Blocked storage — nothing to clear.
  }
}

export function useRememberLastAdminRoute(sessionReady, user, location) {
  useEffect(() => {
    if (!sessionReady || !user?.id) return;
    saveLastAdminRoute(user.id, location, user.role);
  }, [sessionReady, user?.id, user?.role, location.pathname, location.search, location.hash]);
}
