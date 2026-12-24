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
  quotes: [
    () => import('../pages/admin/EstimatesPageV2'),
    // Quotes opens on Leads, which reads that first list.
    () => import('../pages/admin/LeadsTabs'),
  ],
  customers: [() => import('../pages/admin/CustomersPageV2')],
  menu: [() => import('../pages/admin/MorePage')],
  dashboard: [() => import('../pages/admin/DashboardPageV2')],
  alerts: [() => import('../pages/admin/AdminAlertsPage')],
  today: [
    () => import('../pages/admin/TodayShell'),
    () => import('../pages/tech/TechHomePage'),
  ],
  projects: [() => import('../pages/admin/ProjectsPage')],
  timetracking: [() => import('../pages/admin/TimeTrackingPage')],
  invoices: [() => import('../pages/admin/AdminInvoicesPage')],
  billingRecovery: [() => import('../pages/admin/BillingRecoveryPage')],
  payers: [() => import('../pages/admin/PayersPage')],
  reviews: [() => import('../pages/admin/ReviewsPage')],
  seo: [() => import('../pages/admin/SEOPage')],
  ads: [() => import('../pages/admin/AdsPage')],
  blog: [() => import('../pages/admin/BlogPage')],
  agents: [() => import('../pages/admin/AgentsHubPage')],
  knowledge: [() => import('../pages/admin/KnowledgeHubPage')],
  inventory: [() => import('../pages/admin/InventoryPage')],
  equipment: [() => import('../pages/admin/EquipmentPage')],
  serviceLibrary: [() => import('../pages/admin/ServiceLibraryPage')],
  contracts: [() => import('../pages/admin/ContractsPage')],
  compliance: [() => import('../pages/admin/CompliancePage')],
  newsletter: [() => import('../pages/admin/NewsletterPage')],
  socialMedia: [() => import('../pages/admin/SocialMediaPage')],
  referrals: [() => import('../pages/admin/ReferralsPageV2')],
  banking: [() => import('../pages/admin/BankingPage')],
  accounting: [() => import('../pages/admin/AccountingPage')],
  tax: [() => import('../pages/admin/TaxPage')],
  pricingHub: [() => import('../pages/admin/PricingHubPage')],
  settings: [() => import('../pages/admin/SettingsPage')],
};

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
  ['/admin/alerts', 'alerts'],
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

function runLoaders(key, loaders = LOADERS) {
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

const TODAY_ROUTE_RE = /^\/admin\/today(?:\/|$)/;

export function routePreloadKeyForPath(pathname, { isMobile = false } = {}) {
  const clean = String(pathname || '').split(/[?#]/)[0];
  const path = routerPath(clean).toLowerCase().replace(/\/+$/, '') || '/';
  if (path === '/admin') return isMobile ? 'schedule' : 'dashboard';
  if (TODAY_ROUTE_RE.test(path)) return 'today';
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
    loaders = LOADERS,
    timeoutMs = 1500,
  } = options;
  if (!win || !hasToken() || !canIdlePrefetch(nav)) return () => {};
  let cancelled = false;
  const run = () => {
    if (cancelled || !hasToken() || !canIdlePrefetch(nav)) return;
    for (const key of DAILY_TAB_KEYS) runLoaders(key, loaders);
    if (win.innerWidth < 768) warmTabLists(routePreloadKeyForPath(win.location?.pathname, { isMobile: true }));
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
  loaded.clear();
}
