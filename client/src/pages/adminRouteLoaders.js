// Each staff screen's code, for the preloader (lib/adminRoutePreload.js). Only App.jsx loads this file, with import():
// see setAdminRouteLoaders for why nothing may import it statically.
import { preloadAdminRouteForPath, scheduleDailyAdminPrefetch, setAdminRouteLoaders } from '../lib/adminRoutePreload';

export const ADMIN_ROUTE_LOADERS = {
  schedule: [
    () => import('./admin/AdminDispatchPage'),
    () => import('./admin/DispatchPageV2'),
  ],
  messages: [() => import('./admin/CommunicationsPageV2')],
  quotes: [
    () => import('./admin/EstimatesPageV2'),
    // Quotes opens on Leads, which reads that first list.
    () => import('./admin/LeadsTabs'),
  ],
  customers: [() => import('./admin/CustomersPageV2')],
  menu: [() => import('./admin/MorePage')],
  stopSheets: [() => import('./admin/SchedulePage')],
  dashboard: [() => import('./admin/DashboardPageV2')],
  projects: [() => import('./admin/ProjectsPage')],
  timetracking: [() => import('./admin/TimeTrackingPage')],
  invoices: [() => import('./admin/AdminInvoicesPage')],
  billingRecovery: [() => import('./admin/BillingRecoveryPage')],
  payers: [() => import('./admin/PayersPage')],
  reviews: [() => import('./admin/ReviewsPage')],
  seo: [() => import('./admin/SEOPage')],
  ads: [() => import('./admin/AdsPage')],
  blog: [() => import('./admin/BlogPage')],
  agents: [() => import('./admin/AgentsHubPage')],
  knowledge: [() => import('./admin/KnowledgeHubPage')],
  inventory: [() => import('./admin/InventoryPage')],
  equipment: [() => import('./admin/EquipmentPage')],
  serviceLibrary: [() => import('./admin/ServiceLibraryPage')],
  contracts: [() => import('./admin/ContractsPage')],
  compliance: [() => import('./admin/CompliancePage')],
  newsletter: [() => import('./admin/NewsletterPage')],
  socialMedia: [() => import('./admin/SocialMediaPage')],
  referrals: [() => import('./admin/ReferralsPageV2')],
  banking: [() => import('./admin/BankingPage')],
  accounting: [() => import('./admin/AccountingPage')],
  tax: [() => import('./admin/TaxPage')],
  pricingHub: [() => import('./admin/PricingHubPage')],
  settings: [() => import('./admin/SettingsPage')],
};

setAdminRouteLoaders(ADMIN_ROUTE_LOADERS);

// The open page's code at once, then the daily tabs' while the browser is idle. Returns the call that stops the second.
export function startAdminRoutePreload(pathname) {
  preloadAdminRouteForPath(pathname);
  return scheduleDailyAdminPrefetch();
}
