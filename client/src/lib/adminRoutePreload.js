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

// The pages' own import() table, from pages/adminRouteLoaders.js. It is handed in, not imported: the staff frame and
// Schedule import this file, and a file that names every page gets a new name, and is downloaded again, whenever any
// page changes.
let routeLoaders = {};
export function setAdminRouteLoaders(loaders) {
  routeLoaders = loaders;
}

const ROUTE_PRELOAD_KEYS = new Map([
  ['/admin/dispatch', 'schedule'],
  ['/admin/schedule', 'schedule'],
  ['/admin/communications', 'messages'],
  ['/admin/email', 'messages'],
  ['/admin/call-recordings', 'messages'],
  ['/admin/pipeline', 'quotes'],
  ['/admin/estimates', 'quotes'],
  ['/admin/leads', 'quotes'],
  ['/admin/customers', 'customers'],
  ['/admin/customers/new', 'customers'],
  ['/admin/health', 'customers'],
  ['/admin/more', 'menu'],
  ['/admin/dashboard', 'dashboard'],
  ['/admin/revenue', 'dashboard'],
  ['/admin/projects', 'projects'],
  ['/admin/timetracking', 'timetracking'],
  ['/admin/invoices', 'invoices'],
  ['/admin/billing-recovery', 'billingRecovery'],
  ['/admin/payers', 'payers'],
  ['/admin/reviews', 'reviews'],
  ['/admin/seo', 'seo'],
  ['/admin/ppc', 'ads'],
  ['/admin/ads', 'ads'],
  ['/admin/blog', 'blog'],
  ['/admin/content-engine', 'blog'],
  ['/admin/agents', 'agents'],
  ['/admin/drafts', 'agents'],
  ['/admin/auto-dispatch', 'agents'],
  ['/admin/knowledge', 'knowledge'],
  ['/admin/kb', 'knowledge'],
  ['/admin/inventory', 'inventory'],
  ['/admin/price-match', 'inventory'],
  ['/admin/equipment', 'equipment'],
  ['/admin/equipment-calibration', 'equipment'],
  ['/admin/service-library', 'serviceLibrary'],
  ['/admin/lawn-protocol', 'serviceLibrary'],
  ['/admin/discounts', 'serviceLibrary'],
  ['/admin/contracts', 'contracts'],
  ['/admin/documents', 'contracts'],
  ['/admin/document-requests', 'contracts'],
  ['/admin/compliance', 'compliance'],
  ['/admin/credentials', 'compliance'],
  ['/admin/recruiting', 'timetracking'],
  ['/admin/newsletter', 'newsletter'],
  ['/admin/social-media', 'socialMedia'],
  ['/admin/referrals', 'referrals'],
  ['/admin/banking', 'banking'],
  ['/admin/accounting', 'accounting'],
  ['/admin/tax', 'tax'],
  ['/admin/pricing-logic', 'pricingHub'],
  ['/admin/pricing', 'pricingHub'],
  ['/admin/settings', 'settings'],
]);

const DAILY_TAB_KEYS = ['schedule', 'messages', 'quotes', 'customers', 'menu'];

const preloaded = new Set();
// Each loaded page's own reader for its first list (`warmTab`), for the phone tabs.
const loaded = new Map();

function runLoaders(key, loaders = routeLoaders) {
  if (!key || preloaded.has(key)) return false;
  const fns = loaders[key];
  if (!fns?.length) return false;
  preloaded.add(key);
  const pages = fns.map((fn) =>
    // Track every speculative staff chunk load so an in-flight prefetch that
    // fails after navigating back to a customer route never triggers the
    // global vite:preloadError reload on that customer page.
    trackStaffImport(() => fn()));
  loaded.set(key, Promise.all(pages).catch(() => {
    preloaded.delete(key);
    return [];
  }));
  return true;
}

export function routePreloadKeyForPath(pathname, { isMobile = false } = {}) {
  const clean = String(pathname || '').split(/[?#]/)[0];
  const path = routerPath(clean).toLowerCase().replace(/\/+$/, '') || '/';
  if (path === '/admin') return isMobile ? 'schedule' : 'dashboard';
  if (ROUTE_PRELOAD_KEYS.has(path)) return ROUTE_PRELOAD_KEYS.get(path);
  return null;
}

export function canIntentPrefetch(nav = typeof navigator !== 'undefined' ? navigator : null) {
  if (!nav) return true;
  if (nav.onLine === false) return false;
  if (nav.connection?.saveData) return false;
  return !['slow-2g', '2g'].includes(nav.connection?.effectiveType);
}

export function preloadAdminRouteOnIntent(pathname, options = {}) {
  const { nav = typeof navigator !== 'undefined' ? navigator : null } = options;
  if (!canIntentPrefetch(nav)) return null;
  return preloadAdminRouteForPath(pathname, options);
}

export function preloadAdminRouteForPath(pathname, options = {}) {
  const {
    hasToken = () => Boolean(getAdminAuthToken()),
    isMobile = typeof window !== 'undefined' && window.innerWidth < 768,
    loaders = routeLoaders,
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

// A phone tab opens on a list that is already here. The open tab reads its own.
function warmTabLists(openKey) {
  for (const key of DAILY_TAB_KEYS) {
    if (key !== openKey) loaded.get(key)?.then((pages) => pages.forEach((page) => page?.warmTab?.()));
  }
}

export function scheduleDailyAdminPrefetch(options = {}) {
  const {
    hasToken = () => Boolean(getAdminAuthToken()),
    nav = typeof navigator !== 'undefined' ? navigator : null,
    win = typeof window !== 'undefined' ? window : null,
    loaders = routeLoaders,
    timeoutMs = 1500,
  } = options;
  if (!win || !hasToken() || !canIdlePrefetch(nav)) return () => {};
  let cancelled = false;
  const run = () => {
    if (cancelled || !hasToken() || !canIdlePrefetch(nav)) return;
    for (const key of DAILY_TAB_KEYS) runLoaders(key, loaders);
    if (win.innerWidth < 768) warmTabLists(routePreloadKeyForPath(win.location?.pathname, { isMobile: true }));
  };
  const stop = whenIdle(run, win, timeoutMs);
  return () => {
    cancelled = true;
    stop();
  };
}

function whenIdle(run, win, timeoutMs) {
  if (typeof win.requestIdleCallback === 'function') {
    const id = win.requestIdleCallback(run, { timeout: timeoutMs });
    return () => win.cancelIdleCallback?.(id);
  }
  const id = win.setTimeout(run, timeoutMs);
  return () => win.clearTimeout(id);
}

// What a tap on a stop opens (SchedulePage.jsx). Schedule's first view does without it: the page asks for it once its day
// is on screen, so the first tap does not wait.
export function preloadStopSheets({ win = window, nav = navigator, loaders = routeLoaders } = {}) {
  if (!canIdlePrefetch(nav)) return () => {};
  return whenIdle(() => runLoaders('stopSheets', loaders), win, 1500);
}

export function resetAdminRoutePreloadForTests() {
  preloaded.clear();
  loaded.clear();
}
