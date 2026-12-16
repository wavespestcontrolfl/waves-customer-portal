// Parallel route-chunk preloading for /admin/* screens.
//
// AdminLayoutV2 holds <Outlet /> behind /api/admin/auth/me before mounting the
// lazy route component. Firing the matching dynamic import() here on boot lets
// the browser fetch and parse the target route chunk IN PARALLEL with /auth/me,
// eliminating the serial auth -> route-chunk -> inner-chunk waterfall.
//
// Once the browser is idle on an online, non-Save-Data staff session, we also
// warm the remaining daily bottom-tab chunks so tab taps render immediately.
import { getAdminAuthToken } from './adminAuth';
import { routerPath } from './adminBookmarkMeta';
import { trackStaffImport } from './staleChunkReload';

const LOADERS = {
  schedule: [
    () => import('../pages/admin/AdminDispatchPage'),
    () => import('../pages/admin/DispatchPageV2'),
  ],
  messages: [() => import('../pages/admin/CommunicationsPageV2')],
  quotes: [() => import('../pages/admin/EstimatesPageV2')],
  customers: [() => import('../pages/admin/CustomersPageV2')],
  menu: [() => import('../pages/admin/MorePage')],
  dashboard: [() => import('../pages/admin/DashboardPageV2')],
  today: [
    () => import('../pages/admin/TodayShell'),
    () => import('../pages/tech/TechHomePage'),
  ],
};

const DAILY_TAB_KEYS = ['schedule', 'messages', 'quotes', 'customers', 'menu'];

const preloaded = new Set();

function runLoaders(key, loaders = LOADERS) {
  if (!key || preloaded.has(key)) return false;
  const fns = loaders[key];
  if (!fns?.length) return false;
  preloaded.add(key);
  for (const fn of fns) {
    // Track every speculative staff chunk load so an in-flight prefetch that
    // fails after navigating back to a customer route never triggers the
    // global vite:preloadError reload on that customer page.
    trackStaffImport(() => fn()).catch(() => {});
  }
  return true;
}

const TODAY_ROUTE_RE = /^\/admin\/today(?:\/|$)/;

export function routePreloadKeyForPath(pathname, { isMobile = false } = {}) {
  const path = routerPath(pathname).toLowerCase().replace(/\/+$/, '') || '/';
  if (path === '/admin') return isMobile ? 'schedule' : 'dashboard';
  if (['/admin/dispatch', '/admin/schedule'].includes(path)) return 'schedule';
  if (['/admin/communications', '/admin/email', '/admin/call-recordings'].includes(path)) return 'messages';
  if (['/admin/pipeline', '/admin/estimates', '/admin/leads'].includes(path)) return 'quotes';
  if (path === '/admin/customers' || path === '/admin/customers/new') return 'customers';
  if (path === '/admin/more') return 'menu';
  if (path === '/admin/dashboard') return 'dashboard';
  if (TODAY_ROUTE_RE.test(path)) return 'today';
  return null;
}

export function preloadAdminRouteForPath(pathname, options = {}) {
  const {
    hasToken = () => Boolean(getAdminAuthToken()),
    isMobile = typeof window !== 'undefined' && window.innerWidth < 768,
    loaders = LOADERS,
  } = options;
  if (!hasToken()) return null;
  const key = routePreloadKeyForPath(pathname, { isMobile });
  if (!key) return null;
  runLoaders(key, loaders);
  return key;
}

export function canIdlePrefetch(nav = typeof navigator !== 'undefined' ? navigator : null) {
  if (!nav) return false;
  if (nav.onLine === false) return false;
  if (nav.connection?.saveData) return false;
  // Prioritize the requested screen over the other daily tabs on slow links.
  return !['slow-2g', '2g', '3g'].includes(nav.connection?.effectiveType);
}

export function scheduleDailyAdminPrefetch(options = {}) {
  const {
    hasToken = () => Boolean(getAdminAuthToken()),
    nav = typeof navigator !== 'undefined' ? navigator : null,
    win = typeof window !== 'undefined' ? window : null,
    loaders = LOADERS,
    timeoutMs = 1500,
  } = options;
  if (!win || !hasToken() || !canIdlePrefetch(nav)) return () => {};
  let cancelled = false;
  const run = () => {
    if (cancelled || !hasToken() || !canIdlePrefetch(nav)) return;
    for (const key of DAILY_TAB_KEYS) runLoaders(key, loaders);
  };
  if (typeof win.requestIdleCallback === 'function') {
    const id = win.requestIdleCallback(run, { timeout: timeoutMs });
    return () => {
      cancelled = true;
      win.cancelIdleCallback?.(id);
    };
  }
  const id = win.setTimeout(run, timeoutMs);
  return () => {
    cancelled = true;
    win.clearTimeout(id);
  };
}

export function resetAdminRoutePreloadForTests() {
  preloaded.clear();
}
