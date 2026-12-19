/**
 * Warm lazy-loaded admin route chunks on navigation intent (hover / focus / touchstart)
 * so first-click transitions across Waves Admin workspaces paint without a bundle waterfall.
 *
 * Pure JS chunk prefetch only — never calls any API endpoint, respects Save-Data / 2G,
 * deduplicates per canonical chunk loader, and swallows transient rejections cleanly.
 */
const CHUNK_LOADERS = {
  dashboard: () => import('../pages/admin/DashboardPageV2'),
  dispatch: () => import('../pages/admin/AdminDispatchPage'),
  communications: () => import('../pages/admin/CommunicationsPageV2'),
  estimates: () => import('../pages/admin/EstimatesPageV2'),
  customers: () => import('../pages/admin/CustomersPageV2'),
  projects: () => import('../pages/admin/ProjectsPage'),
  timetracking: () => import('../pages/admin/TimeTrackingPage'),
  invoices: () => import('../pages/admin/AdminInvoicesPage'),
  billingRecovery: () => import('../pages/admin/BillingRecoveryPage'),
  payers: () => import('../pages/admin/PayersPage'),
  reviews: () => import('../pages/admin/ReviewsPage'),
  seo: () => import('../pages/admin/SEOPage'),
  ads: () => import('../pages/admin/AdsPage'),
  blog: () => import('../pages/admin/BlogPage'),
  agents: () => import('../pages/admin/AgentsHubPage'),
  knowledge: () => import('../pages/admin/KnowledgeHubPage'),
  inventory: () => import('../pages/admin/InventoryPage'),
  equipment: () => import('../pages/admin/EquipmentPage'),
  serviceLibrary: () => import('../pages/admin/ServiceLibraryPage'),
  contracts: () => import('../pages/admin/ContractsPage'),
  compliance: () => import('../pages/admin/CompliancePage'),
  recruiting: () => import('../pages/admin/RecruitingPage'),
  newsletter: () => import('../pages/admin/NewsletterPage'),
  socialMedia: () => import('../pages/admin/SocialMediaPage'),
  referrals: () => import('../pages/admin/ReferralsPageV2'),
  banking: () => import('../pages/admin/BankingPage'),
  accounting: () => import('../pages/admin/AccountingPage'),
  tax: () => import('../pages/admin/TaxPage'),
  pricingHub: () => import('../pages/admin/PricingHubPage'),
  settings: () => import('../pages/admin/SettingsPage'),
  more: () => import('../pages/admin/MorePage'),
  today: () => Promise.all([
    import('../pages/admin/TodayShell'),
    import('../pages/tech/TechHomePage'),
  ]),
};

const ROUTE_TO_CHUNK_KEY = new Map([
  ['/admin', 'dashboard'],
  ['/admin/dashboard', 'dashboard'],
  ['/admin/revenue', 'dashboard'],
  ['/admin/dispatch', 'dispatch'],
  ['/admin/schedule', 'dispatch'],
  ['/admin/communications', 'communications'],
  ['/admin/email', 'communications'],
  ['/admin/call-recordings', 'communications'],
  ['/admin/pipeline', 'estimates'],
  ['/admin/estimates', 'estimates'],
  ['/admin/leads', 'estimates'],
  ['/admin/customers', 'customers'],
  ['/admin/health', 'customers'],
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
  ['/admin/recruiting', 'recruiting'],
  ['/admin/newsletter', 'newsletter'],
  ['/admin/social-media', 'socialMedia'],
  ['/admin/referrals', 'referrals'],
  ['/admin/banking', 'banking'],
  ['/admin/accounting', 'accounting'],
  ['/admin/tax', 'tax'],
  ['/admin/pricing-logic', 'pricingHub'],
  ['/admin/pricing', 'pricingHub'],
  ['/admin/settings', 'settings'],
  ['/admin/more', 'more'],
  ['/admin/today', 'today'],
]);

const prefetchedKeys = new Set();

export function normalizeAdminRoutePath(rawPath) {
  const clean = String(rawPath || '').split(/[?#]/)[0].replace(/\/+$/, '');
  return clean || '/admin';
}

export function resolveAdminPrefetchKey(rawPath) {
  const normalized = normalizeAdminRoutePath(rawPath);
  if (ROUTE_TO_CHUNK_KEY.has(normalized)) return ROUTE_TO_CHUNK_KEY.get(normalized);
  const parts = normalized.split('/');
  if (parts.length >= 3) {
    const base = `/${parts[1]}/${parts[2]}`;
    if (ROUTE_TO_CHUNK_KEY.has(base)) return ROUTE_TO_CHUNK_KEY.get(base);
  }
  return null;
}

function shouldSkipPrefetch(connection) {
  const conn = connection ?? (typeof navigator !== 'undefined' ? navigator.connection : null);
  if (!conn) return false;
  if (conn.saveData) return true;
  return conn.effectiveType === 'slow-2g' || conn.effectiveType === '2g';
}

export function prefetchAdminRoute(rawPath, { loaders = CHUNK_LOADERS, connection } = {}) {
  if (shouldSkipPrefetch(connection)) return false;
  const key = resolveAdminPrefetchKey(rawPath);
  if (!key || prefetchedKeys.has(key)) return false;
  const load = loaders[key];
  if (typeof load !== 'function') return false;
  prefetchedKeys.add(key);
  try {
    Promise.resolve(load()).catch(() => {
      prefetchedKeys.delete(key);
    });
  } catch {
    prefetchedKeys.delete(key);
    return false;
  }
  return true;
}

export function _resetAdminRoutePrefetchForTests() {
  prefetchedKeys.clear();
}
