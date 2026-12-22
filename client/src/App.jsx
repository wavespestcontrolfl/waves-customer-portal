// admin-ui-standard: v1
import React, { Component, useEffect, useRef, useState } from 'react';
import { BrowserRouter, Routes, Route, Navigate, Outlet, useLocation, useNavigate, useOutletContext, useParams } from 'react-router-dom';
import { reportError } from './lib/reportError';
import {
  CHUNK_RELOAD_FLAG, isChunkError, isStaleChunkReloadPending, markStaleChunkReloadPending, missingCodeIsNewVersion,
  noteChunkLoaded, reloadForMissingCode, reloadFromNetwork, staffTab, takeChunkReload, trackStaffImport, usedOnPageInView,
} from './lib/staleChunkReload';
import {
  PORTAL_RELOAD_CARD_CLASS, PortalReloadButton, PortalUpdateBar, PortalUpdateGate,
  useBrowserOffline, useHoldAwareReload, useNewerBuild, usePageUse,
} from './components/PortalUpdate';
import { AuthProvider, useAuth } from './hooks/useAuth';
import { COLORS, FONTS } from './theme-brand';
import { CUSTOMER_SURFACE } from './theme-customer';
import { useGlassSurface } from './glass/glass-engine';
import Icon from './components/Icon';
import CustomerDialogHost from './components/brand/CustomerDialogHost';
import TechPortalRedirect from './components/tech/TechPortalRedirect';

const TODAY_ESTIMATE_PREFILL_KEYS = [
  'customerId', 'customerName', 'customerPhone', 'customerEmail',
  'address', 'serviceType', 'serviceInterest', 'leadId', 'estimateId', 'editEstimateId',
];

function TodayEstimateRedirect() {
  const outlet = useOutletContext() || {};
  const location = useLocation();
  const isAdmin = outlet.techRole === 'admin';
  if (!isAdmin) return <Navigate to="/admin/today" replace />;
  const incoming = new URLSearchParams(location.search);
  const forwarded = new URLSearchParams();
  forwarded.set('tab', incoming.get('estimateId') && !incoming.get('editEstimateId') ? 'estimates' : 'new');
  for (const key of TODAY_ESTIMATE_PREFILL_KEYS) {
    const val = incoming.get(key);
    if (val) forwarded.set(key, val);
  }
  return <Navigate to={`/admin/pipeline?${forwarded.toString()}`} replace />;
}

function CustomerFailureScreen({ title, message, onRetry }) {
  useGlassSurface(true);
  return (
    <main style={{
      minHeight: '100vh',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      padding: 24,
      fontFamily: FONTS.body,
      boxSizing: 'border-box',
    }}>
      <section data-glass="modal" style={{
        width: 'min(420px, 100%)',
        position: 'relative',
        background: 'rgba(255,255,255,0.90)',
        border: `1px solid ${CUSTOMER_SURFACE.border}`,
        borderRadius: 16,
        padding: 26,
        textAlign: 'center',
        boxShadow: '0 24px 70px rgba(4,57,94,0.20)',
      }}>
        <div style={{
          width: 48,
          height: 48,
          borderRadius: 14,
          margin: '0 auto 15px',
          background: CUSTOMER_SURFACE.soft,
          color: COLORS.glassNavy,
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
        }}>
          <Icon name="warning" size={22} strokeWidth={2} />
        </div>
        <h1 style={{ margin: 0, fontSize: 20, fontWeight: 700, color: CUSTOMER_SURFACE.text, fontFamily: FONTS.heading }}>
          {title}
        </h1>
        <p style={{ margin: '9px 0 21px', fontSize: 16, color: CUSTOMER_SURFACE.body, lineHeight: 1.55 }}>
          {message}
        </p>
        <button
          type="button"
          data-glass-accent=""
          data-glass-size="primary"
          onClick={onRetry}
          style={{
            minHeight: 48,
            padding: '0 19px',
            background: COLORS.glassNavy,
            color: '#fff',
            border: '1px solid rgba(4,57,94,0.16)',
            borderRadius: 10,
            fontSize: 14,
            fontWeight: 700,
            fontFamily: FONTS.heading,
            cursor: 'pointer',
          }}
        >
          Try Again
        </button>
      </section>
    </main>
  );
}

export class PageErrorBoundary extends Component {
  constructor(props) { super(props); this.state = { error: null, missingStaffCode: false }; }
  // On a staff tab, a plain React.lazy whose code the live build no longer
  // serves throws here: the stale-chunk handler leaves its import to fail
  // (lib/staleChunkReload.js). It gets the recovery lazyWithRetry gives a
  // page (MissingPageCode).
  static getDerivedStateFromError(error) {
    return { error, missingStaffCode: isChunkError(error) && staffTab() };
  }
  // The admin frame keeps one boundary across pages: a move clears a crash
  // that was already on screen, as a new key does for the other routes.
  componentDidUpdate(prevProps, prevState) {
    if (prevState.error && prevProps.pathname !== this.props.pathname) {
      this.setState({ error: null, missingStaffCode: false });
    }
  }
  componentDidCatch(error, info) {
    // A stale-chunk reload is already under way: the swallowed import made
    // React.lazy throw, and the page is about to reload into the new build.
    if (isStaleChunkReloadPending()) return;
    // Expected after a deploy: MissingPageCode recovers it.
    if (this.state.missingStaffCode) return;
    console.error('[Page crash]', error, info.componentStack);
    reportError(error, { context: 'PageErrorBoundary', componentStack: info.componentStack });
  }
  render() {
    if (this.state.error && isStaleChunkReloadPending()) return <RouteFallback />;
    if (this.state.error && this.state.missingStaffCode) return <MissingPageCode />;
    if (this.state.error) {
      const reload = () => { this.setState({ error: null }); window.location.reload(); };
      if (this.props.customerGlass) {
        return (
          <CustomerFailureScreen
            title="Something went wrong"
            message="This page could not be displayed. Please try again."
            onRetry={reload}
          />
        );
      }
      if (staffTab()) {
        return (
          <div className="flex min-h-[100dvh] items-center justify-center bg-[var(--surface-page,#f3f7fa)] p-6">
            <div role="alert" className={`${PORTAL_RELOAD_CARD_CLASS} w-full max-w-[420px] p-6 text-center shadow-sm`}>
              <div className="mb-2 text-lg font-bold">Something went wrong</div>
              <div className="mb-5 max-h-[40vh] overflow-y-auto break-words">{this.state.error.message}</div>
              <PortalReloadButton onClick={reload}>Reload Page</PortalReloadButton>
            </div>
          </div>
        );
      }
      return (
        <div style={{
          minHeight: '100vh',
          background: '#FAF8F3',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: 24,
          fontFamily: FONTS.body,
          boxSizing: 'border-box',
        }}>
          <div style={{
            width: 'min(420px, 100%)',
            background: '#fff',
            border: '1px solid #E7E2D7',
            borderRadius: 8,
            padding: 24,
            textAlign: 'center',
            boxShadow: '0 1px 2px rgba(15,23,42,0.04)',
          }}>
            <div style={{
              width: 46,
              height: 46,
              borderRadius: 8,
              margin: '0 auto 14px',
              background: `${COLORS.red}10`,
              color: COLORS.red,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}>
              <Icon name="warning" size={22} strokeWidth={2} />
            </div>
            <div style={{ fontSize: 18, fontWeight: 700, color: COLORS.glassNavy, marginBottom: 8, fontFamily: FONTS.heading }}>Something went wrong</div>
            <div style={{ fontSize: 13, color: '#64748B', marginBottom: 20, lineHeight: 1.5 }}>
            {this.state.error.message}
            </div>
            <button onClick={reload} style={{
              minHeight: 42,
              padding: '0 18px',
              background: COLORS.glassNavy,
              color: '#fff',
              border: 'none',
              borderRadius: 8,
              fontSize: 14,
              fontWeight: 700,
              fontFamily: FONTS.heading,
              cursor: 'pointer',
            }}>Reload Page</button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function ScheduleRedirect() {
  const location = useLocation();
  const params = new URLSearchParams(location.search);
  params.set('tab', 'schedule');
  return <Navigate to={`/admin/dispatch?${params.toString()}`} replace />;
}

// Field photo-scoring flow is now the "Field Assessment" tab of the
// consolidated Assessments hub. Old bookmarks/links to
// /admin/lawn-assessment land on that tab.
function LawnAssessmentRedirect() {
  const location = useLocation();
  const params = new URLSearchParams(location.search);
  params.set('tab', 'field');
  return <Navigate to={`/admin/lawn-assessments?${params.toString()}`} replace />;
}

function FleetRedirect() {
  const location = useLocation();
  const params = new URLSearchParams(location.search);
  const requestedTab = params.get('tab');
  params.set('tab', requestedTab === 'analytics' ? 'analytics' : 'maintenance');
  return <Navigate to={`/admin/equipment?${params.toString()}`} replace />;
}

// Legacy review funnel consolidated onto /rate. Old /review/:token links
// (already texted to customers, plus the tech-trigger response URL) redirect
// to the modern RatePage so there is a single review experience. Token +
// any tracking query string are preserved.
function ReviewLinkRedirect() {
  const { token } = useParams();
  const location = useLocation();
  return <Navigate to={`/rate/${token}${location.search}`} replace />;
}

function EstimateRoute() {
  const { search } = useLocation();
  const page = <EstimateViewPage />;
  return new URLSearchParams(search).get('website') === '1' ? page : <WavesShell>{page}</WavesShell>;
}

// Legacy linked-estimate booking page: its estimate fetch expected JSON from
// an endpoint that serves the estimate HTML page, so it never loaded (and
// every hit inflated view_count). Nothing mints these links anymore — send
// them to the canonical estimate view, which books the same visit.
function BookEstimateRedirect() {
  const { estimateToken } = useParams();
  return <Navigate to={`/estimate/${estimateToken}`} replace />;
}

// The standalone recap player was retired 2026-07-09 — the tech-approved
// "Your Visit, in Motion" clip renders inside the service report itself
// (RecapVideoCard, pest reports only). Recap SMS links already texted to
// customers keep working by redirecting to the report, anchored at the clip.
function RecapLinkRedirect() {
  const { token } = useParams();
  return <Navigate to={`/report/${token}#visit-recap`} replace />;
}

// Safari home-screen bookmark: keep admin identity + visual-viewport
// vars on the whole /admin/* tree, including /admin/login (outside the layout).
function AdminSafariShell() {
  const { pathname } = useLocation();
  const active = isAdminPath(pathname);
  // /admin/today keeps the field PWA identity (install hint → field app).
  useAdminBookmarkMeta(active, isFieldPath(pathname));
  useAdminViewport(active);
  useEffect(() => {
    if (!active) return undefined;
    let cancelled = false;
    let cleanup;
    trackStaffImport(() => import('./lib/adminRoutePreload'))
      .then((mod) => {
        if (cancelled || !mod) return;
        mod.preloadAdminRouteForPath(pathname);
        cleanup = mod.scheduleDailyAdminPrefetch();
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      cleanup?.();
    };
  }, [active, pathname]);
  return null;
}

function NativeLinkNavigator() {
  const navigate = useNavigate();
  useEffect(() => registerNativeNavigator((to) => navigate(to)), [navigate]);
  return null;
}

// The portal-domain newsletter landing was retired 2026-07-09 — the astro
// site's wavespestcontrol.com/newsletter is the single landing (owner call:
// one page, not two mirrors). Already-shared portal links keep working via
// this hard redirect; /newsletter/archive/:id stays (the Learn tab's reader).
function NewsletterExternalRedirect() {
  useEffect(() => {
    if (isNativeApp()) openExternalUrl('https://www.wavespestcontrol.com/newsletter/');
    else window.location.replace('https://www.wavespestcontrol.com/newsletter/');
  }, []);
  return isNativeApp() ? <Navigate to="/" replace /> : null;
}

function ExternalRedirect({ to }) {
  const { search, hash } = useLocation();
  const targetRef = useRef(`${to}${search}${hash}`);
  useEffect(() => {
    if (isNativeApp()) openExternalUrl(targetRef.current);
    else window.location.replace(targetRef.current);
  }, []);
  return isNativeApp() ? <Navigate to="/" replace /> : null;
}

import {
  ESTIMATE_MARKETING_REDIRECTS,
  ESTIMATE_QUOTE_URL,
} from './lib/estimateMarketingRedirects';
import TechNavigationLock from './components/tech/TechNavigationLock';
import BiometricGate from './components/BiometricGate';
import PublicFunnelTracking from './components/analytics/PublicFunnelTracking';
import useAdminBookmarkMeta from './hooks/useAdminBookmarkMeta';
import useAdminViewport from './hooks/useAdminViewport';
import { isAdminPath, isAdminShellPath, isFieldPath, routerPath } from './lib/adminBookmarkMeta';
import AdminTabRedirect from './components/admin/AdminTabRedirect';
import AdminDetailRedirect from './components/admin/AdminDetailRedirect';
import AdminFieldViewEntry from './components/AdminFieldViewEntry';
import AdminIndexRedirect from './components/AdminIndexRedirect';
import { isNativeApp } from './native/platform';
import { openExternalUrl, registerNativeNavigator } from './native/nativeLinks';
import { lazy, Suspense } from 'react';

// Rendered when a lazy chunk still fails after the one automatic reload —
// a friendly retry beats the blank screen the rethrow used to produce. On a
// staff page it also shows while open or held work keeps the tab
// (MissingPageCode). When the server names a newer build (`newVersion`), the
// page's code is gone because the portal has a new version, so it says so;
// otherwise it asks to check the connection. Its button names that
// work first, as the Reload bar does (components/PortalUpdate.jsx), and
// becomes "Reload anyway". When the tab was used on this page since the last
// page move, it asks once about the page too, as the bar does after a use.
function ChunkLoadFallback({ newVersion = false, staff = false }) {
  // A page asked for on a staff tab (`staff`, MissingPageCode), a staff page
  // in view or at the address (staffTab: Back changes the address before the
  // routes render), or a /tech URL. Paths are read as the routes match them
  // (routerPath): /ADMIN/... is a staff page too.
  const operatorPath = staff || staffTab() || /^\/tech(\/|$)/.test(routerPath(window.location.pathname));
  const { named, heldText, tryReload, clearNamed } = useHoldAwareReload(null, clearChunkReloadFlag);
  // The staff layout can stay around this screen, the Ask Waves draft
  // included: a use of the page clears what the button named, so it asks
  // again, as the Reload bar does.
  usePageUse(clearNamed);
  if (!operatorPath) {
    return (
      <CustomerFailureScreen
        title="Couldn’t load this page"
        message="Check your connection and try again."
        onRetry={() => { clearChunkReloadFlag(); reloadFromNetwork(); }}
      />
    );
  }
  const idle = newVersion
    ? { text: 'The portal has a new version.', button: 'Reload' }
    : { text: 'Check your connection and try again.', button: 'Retry' };
  return (
    <div className="box-border flex min-h-[100dvh] items-center justify-center bg-[var(--surface-page,#f3f7fa)]
      pt-[calc(1.5rem_+_env(safe-area-inset-top,0px))] pb-[calc(1.5rem_+_env(safe-area-inset-bottom,0px))]
      pl-[max(1rem,env(safe-area-inset-left,0px))] pr-[max(1rem,env(safe-area-inset-right,0px))]">
      <div data-portal-reload-prompt="page" className={`${PORTAL_RELOAD_CARD_CLASS} w-full max-w-[420px] p-6 text-center shadow-sm`}>
        <div className="mb-2 text-lg font-bold">
          Couldn&rsquo;t load this page
        </div>
        <div role="status" className="mb-5 max-h-[40vh] overflow-y-auto break-words leading-relaxed text-[color:var(--text-secondary,#475569)]">
          {named ? heldText : idle.text}
        </div>
        <PortalReloadButton onClick={() => tryReload(usedOnPageInView())}>
          {named ? 'Reload anyway' : idle.button}
        </PortalReloadButton>
      </div>
    </div>
  );
}

// Best effort: with session storage blocked there is no flag to clear, and
// the reload must still run.
function clearChunkReloadFlag() {
  try { sessionStorage.removeItem(CHUNK_RELOAD_FLAG); } catch { /* storage blocked */ }
}

// Route-level Suspense placeholder. One element for every lazy page instead
// of 45 inline copies on the retired slate #94a3b8: inside the admin shell
// --text-secondary resolves to the zinc/stone token; elsewhere (tech
// portal's dark theme) the slate fallback keeps its contrast.
function RouteFallback({ label = 'Loading...' }) {
  return (
    <div style={{ color: 'var(--text-secondary, #94a3b8)', padding: 40, fontSize: 14 }} role="status">
      {label}
    </div>
  );
}

// A page asked for on a staff tab, whose code the live build no longer
// serves: the stale-chunk handler leaves its import to fail
// (lib/staleChunkReload.js), so this page decides while it is mounted, by the
// staff rules, also once the move that asked for it, such as Back, opened a
// customer page. Its retry screen is the staff one, whose button asks the
// holds first. It waits for open work, as a page move does, then reloads
// once. When work still holds the tab, the tab was used on this page
// meanwhile, or the one reload for a missing chunk already ran, it shows the
// retry screen. It says the portal has a new version only when the server
// names a newer build (missingCodeIsNewVersion): after the one reload,
// offline, or with no newer build named, the code may be out of reach rather
// than replaced, so the screen asks to check the connection.
function MissingPageCode() {
  const [blocker, setBlocker] = useState(null);
  const newVersion = missingCodeIsNewVersion(useNewerBuild(), useBrowserOffline());
  // The path of the route whose code is missing, as the router rendered it.
  // Back can move the address on before this effect starts.
  const { pathname } = useLocation();
  useEffect(() => {
    let current = true;
    reloadForMissingCode({ pathname, current: () => current }).then((reason) => {
      if (current && reason) setBlocker(reason);
    });
    return () => { current = false; };
  }, [pathname]);
  if (!blocker) return <RouteFallback label={newVersion ? 'Loading the new version...' : 'Loading...'} />;
  return <ChunkLoadFallback newVersion={newVersion} staff />;
}

export function lazyWithRetry(factory) {
  return lazy(async () => {
    // A page asked for on a staff tab keeps the staff rules, even when its
    // code fails after Back opened a customer page (lib/staleChunkReload.js).
    const staff = staffTab();
    try {
      const mod = await (staff ? trackStaffImport(factory) : factory());
      // main.jsx's vite:preloadError handler swallowed a stale chunk: the
      // import resolved undefined and a reload is in flight. Hold the loading
      // placeholder and keep the one-shot flag; clearing it here would let a
      // still-stale build reload-loop.
      if (!mod && isStaleChunkReloadPending()) return { default: RouteFallback };
      noteChunkLoaded();
      return mod;
    } catch (err) {
      // A CSS preload already started the reload, then the chunk itself
      // failed too: same reload, same placeholder.
      if (isStaleChunkReloadPending()) return { default: RouteFallback };
      if (isChunkError(err)) {
        // A staff tab obeys the holds of an out-of-date tab, while a staff
        // page is in view or at the address, or when one asked for this
        // page (lib/staleChunkReload.js).
        if (staff || staffTab()) return { default: MissingPageCode };
        // A customer page: the stale-chunk handler left its import to fail
        // while code a staff tab asked for is on its way. It reloads at once,
        // as the handler reloads a customer page, in the same task as the
        // failed import: a reload later could open a staff page that Back
        // opened meanwhile, past that page's holds.
        if (takeChunkReload()) {
          markStaleChunkReloadPending();
          reloadFromNetwork();
          return { default: RouteFallback };
        }
        // Already auto-reloaded once, or no session storage to stop a loop —
        // show a retry screen instead of rethrowing into a blank page.
        return { default: ChunkLoadFallback };
      }
      throw err;
    }
  });
}
// Perf (owner ask 2026-07-09): these were EAGER imports riding the entry
// bundle — a customer opening an estimate/report link downloaded the whole
// admin platform plus the 500KB+ PortalPage before first paint. Same
// lazyWithRetry + per-route Suspense treatment as the rest of the pages;
// no rendered-output change.
const LoginPage = lazyWithRetry(() => import('./pages/LoginPage'));
const AdminLayout = lazyWithRetry(() => import('./components/AdminLayoutV2'));
const AdminMorePage = lazyWithRetry(() => import('./pages/admin/MorePage'));
const AdminMicTestPage = lazyWithRetry(() => import('./pages/admin/AdminMicTestPage'));
const AdminLoginPage = lazyWithRetry(() => import('./pages/AdminLoginPage'));
const AdminChangePasswordPage = lazyWithRetry(() => import('./pages/AdminChangePasswordPage'));
const AdminForgotPasswordPage = lazyWithRetry(() => import('./pages/AdminForgotPasswordPage'));
const AdminResetPasswordPage = lazyWithRetry(() => import('./pages/AdminResetPasswordPage'));
const InstallPrompt = lazyWithRetry(() => import('./components/InstallPrompt'));
const WavesShell = lazyWithRetry(() => import('./components/brand/WavesShell'));
const StaffDocumentLibrary = lazyWithRetry(() => import('./components/staffDocuments/Library'));
const PortalPage = lazyWithRetry(() => import('./pages/PortalPage'));
const ReportViewPage = lazyWithRetry(() => import('./pages/ReportViewPage'));
const InspectorReportPage = lazyWithRetry(() => import('./pages/InspectorReportPage'));
const ReportPreviewPage = lazyWithRetry(() => import('./pages/ReportViewPage').then((m) => ({ default: m.ReportPreviewPage })));
const VisitSummaryPage = lazyWithRetry(() => import('./pages/VisitSummaryPage'));
const ProjectReportViewPage = lazyWithRetry(() => import('./pages/ProjectReportViewPage'));
const AdminReviewsPage = lazyWithRetry(() => import('./pages/admin/ReviewsPage'));
const AdminDispatchPage = lazyWithRetry(() => import('./pages/admin/AdminDispatchPage'));
const AdminInventoryPage = lazyWithRetry(() => import('./pages/admin/InventoryPage'));
const AdminCommunicationsPage = lazyWithRetry(() => import('./pages/admin/CommunicationsPageV2'));
const AdminCustomersPage = lazyWithRetry(() => import('./pages/admin/CustomersPageV2'));
const AdminReferralsPage = lazyWithRetry(() => import('./pages/admin/ReferralsPageV2'));
const AdminDashboardPage = lazyWithRetry(() => import('./pages/admin/DashboardPageV2'));
const AdminAlertsPage = lazyWithRetry(() => import('./pages/admin/AdminAlertsPage'));
const AdminPipelinePage = lazyWithRetry(() => import('./pages/admin/EstimatesPageV2'));
const AdminAgentEstimatePage = lazyWithRetry(() => import('./pages/admin/AgentEstimatePage'));
const AdminCommercialProposalPage = lazyWithRetry(() => import('./pages/admin/CommercialProposalPage'));
const TechHomePage = lazyWithRetry(() => import('./pages/tech/TechHomePage'));
const TechProtocolsPage = lazyWithRetry(() => import('./pages/tech/TechProtocolsPage'));
const LawnReportViewPage = lazyWithRetry(() => import('./pages/LawnReportViewPage'));
const PestReportViewPage = lazyWithRetry(() => import('./pages/PestReportViewPage'));
const AdminAssessmentsHubPage = lazyWithRetry(() => import('./pages/admin/AssessmentsHubPage'));
const AdminRecruitingPage = lazyWithRetry(() => import('./pages/admin/RecruitingPage'));
const TechLawnDiagnosticPage = lazyWithRetry(() => import('./pages/tech/TechLawnDiagnosticPage'));
const TechSocialPostPage = lazyWithRetry(() => import('./pages/tech/TechSocialPostPage'));
const TechTruckCheckPage = lazyWithRetry(() => import('./pages/tech/TechTruckCheckPage'));
const TechWalkupEstimatePage = lazyWithRetry(() => import('./pages/tech/TechWalkupEstimatePage'));
const AdminAdsPage = lazyWithRetry(() => import('./pages/admin/AdsPage'));
const AdminSEOPage = lazyWithRetry(() => import('./pages/admin/SEOPage'));
const AdminBlogPage = lazyWithRetry(() => import('./pages/admin/BlogPage'));
const AgentsHubPage = lazyWithRetry(() => import('./pages/admin/AgentsHubPage'));
const KnowledgeHubPage = lazyWithRetry(() => import('./pages/admin/KnowledgeHubPage'));
const AdminSettingsPage = lazyWithRetry(() => import('./pages/admin/SettingsPage'));
const PestPressureSettingsPage = lazyWithRetry(() => import('./pages/admin/PestPressureSettingsPage'));
const RatePage = lazyWithRetry(() => import('./pages/RatePage'));
const CareersInterviewPage = lazyWithRetry(() => import('./pages/CareersInterviewPage'));
const CareersOfferPage = lazyWithRetry(() => import('./pages/CareersOfferPage'));
const CardPage = lazyWithRetry(() => import('./pages/CardPage'));
const MailHomePage = lazyWithRetry(() => import('./pages/MailHomePage'));
const AdminTwoStepPage = lazyWithRetry(() => import('./pages/AdminTwoStepPage'));
const AdminSocialMediaPage = lazyWithRetry(() => import('./pages/admin/SocialMediaPage'));
const AdminTaxPage = lazyWithRetry(() => import('./pages/admin/TaxPage'));
const AdminAccountingPage = lazyWithRetry(() => import('./pages/admin/AccountingPage'));
const AdminToolHealthPage = lazyWithRetry(() => import('./pages/admin/ToolHealthPage'));
const AdminPriceMatchPage = lazyWithRetry(() => import('./pages/admin/PriceMatchPage'));
const AdminDuplicateCustomersPage = lazyWithRetry(() => import('./pages/admin/DuplicateCustomersPage'));
const AdminBidsPage = lazyWithRetry(() => import('./pages/admin/BidsPage'));
const AdminEquipmentPage = lazyWithRetry(() => import('./pages/admin/EquipmentPage'));
const AdminInvoicesPage = lazyWithRetry(() => import('./pages/admin/AdminInvoicesPage'));
const BillingRecoveryPage = lazyWithRetry(() => import('./pages/admin/BillingRecoveryPage'));
const PayersPage = lazyWithRetry(() => import('./pages/admin/PayersPage'));
const AdminContractsPage = lazyWithRetry(() => import('./pages/admin/ContractsPage'));
const PayPage = lazyWithRetry(() => import('./pages/PayPageV2'));
const StatementPayPage = lazyWithRetry(() => import('./pages/StatementPayPage'));
const ReceiptPage = lazyWithRetry(() => import('./pages/ReceiptPage'));
const ContractSignPage = lazyWithRetry(() => import('./pages/ContractSignPage'));
const TrackPage = lazyWithRetry(() => import('./pages/TrackPage'));
// One page for all three self-serve scheduling flows (owner 2026-09-04;
// inspection added for the lead consultation-booking link). Keyed per flow:
// the re-service/inspection covered cards link to /reschedule, and an SPA hop
// must mount a fresh instance (result / slot / AI-filter state is per flow).
const ScheduleFlowPage = lazyWithRetry(() => import('./pages/ScheduleFlowPage'));
const AppointmentPage = lazyWithRetry(() => import('./pages/AppointmentPage'));
const SecureAppointmentPage = lazyWithRetry(() => import('./pages/SecureAppointmentPage'));
const PrepGuidePage = lazyWithRetry(() => import('./pages/PrepGuidePage'));
const PriceChangeNoticePage = lazyWithRetry(() => import('./pages/PriceChangeNoticePage'));
const MovingPage = lazyWithRetry(() => import('./pages/MovingPage'));
const EstimateViewPage = lazyWithRetry(() => import('./pages/EstimateViewPage'));
const TimeTrackingPage = lazyWithRetry(() => import('./pages/admin/TimeTrackingPage'));
const ServiceLibraryPage = lazyWithRetry(() => import('./pages/admin/ServiceLibraryPage'));
const ProjectsPage = lazyWithRetry(() => import('./pages/admin/ProjectsPage'));
const NewsletterPage = lazyWithRetry(() => import('./pages/admin/NewsletterPage'));
const CompliancePage = lazyWithRetry(() => import('./pages/admin/CompliancePage'));
const PricingHubPage = lazyWithRetry(() => import('./pages/admin/PricingHubPage'));
const DesignSystemPage = lazyWithRetry(() => import('./pages/admin/_DesignSystemPage'));
const DesignSystemFlagsPage = lazyWithRetry(() => import('./pages/admin/_DesignSystemFlagsPage'));
const AdminBankingPage = lazyWithRetry(() => import('./pages/admin/BankingPage'));
const AdminTodayShell = lazyWithRetry(() => import('./pages/admin/TodayShell'));
const TechFieldReferencePage = lazyWithRetry(() => import('./pages/tech/TechFieldReferencePage'));
const PublicBookingPage = lazyWithRetry(() => import('./pages/PublicBookingPage'));
const ServiceOutlinePage = lazyWithRetry(() => import('./pages/ServiceOutlinePage'));
const NewsletterArchivePage = lazyWithRetry(() => import('./pages/NewsletterArchivePage'));

// Route-tree error boundary: keyed on pathname so navigating away from a
// crashed page automatically clears the fallback. Customer routes previously
// had NO boundary — any render crash blanked the whole app.
// The staff pages inside the admin frame share one key, so the frame (menu, top
// bar, bell) stays mounted across them. AdminPageBoundary starts each page fresh.
export function RoutesErrorBoundary({ children }) {
  const { pathname } = useLocation();
  const customerGlass = !/^\/(admin|tech)(\/|$)/.test(pathname);
  return (
    <PageErrorBoundary key={isAdminShellPath(pathname) ? 'admin-shell' : pathname} pathname={pathname} customerGlass={customerGlass}>
      {children}
    </PageErrorBoundary>
  );
}

// The page area of the admin frame: a new pathname mounts a new page, and a
// crashed page shows its error here, with the menu still in reach.
export function AdminPageBoundary() {
  const { pathname } = useLocation();
  return <PageErrorBoundary key={pathname}><Outlet context={useOutletContext()} /></PageErrorBoundary>;
}

// A profile-only link (every push minted before the composers carry the
// property) means that profile's PRIMARY — the house unstamped visits belong
// to — so a non-primary selection on the same profile still switches back
// rather than keeping an arbitrary house whose scoped reads would hide the
// notified visit. While the primary entry is not known yet (list still
// loading, or failed) the link stays pending — mounting the portal would open
// the notification under the wrong house (codex #4207 r2); the guard's
// propertiesError check fails it closed.
function profileOnlyTarget({ propertyScopedDestination, sameProfile, primaryEntry, selectedId }) {
  if (!propertyScopedDestination || !sameProfile || !selectedId) return { fallbackPropertyId: null, primaryUnknown: false };
  if (!primaryEntry) return { fallbackPropertyId: null, primaryUnknown: true };
  const primaryId = String(primaryEntry.propertyId);
  return { fallbackPropertyId: selectedId !== primaryId ? primaryId : null, primaryUnknown: false };
}

// Tabs whose reads are customer-wide: a push to them requires only the right
// profile — neither the profile's primary (uncapped codex r1r P1) nor the
// house a completion or receipt push names (uncapped codex r1v P1): a retired
// house must not turn a report or an invoice into "Property unavailable" when
// the tab itself opens. Home, Visits and My Property follow the selection.
// Messages is one thread per profile (GATE_PORTAL_MESSAGES): a reply link needs only the profile.
const CUSTOMER_WIDE_TABS = ['billing', 'refer', 'documents', 'plan', 'learn', 'messages'];

// Where a notification deep link wants the portal to be, judged against the
// session's current selection and property list. Pure: everything the route
// guard decides is derived here so the guard itself stays a small effect.
//
// Saved-property destination (GATE_APP_PROPERTY_SCOPE): a push that knows
// the visit's house names it too (`notificationPropertyId`). The full
// selection is compared — same profile but a different saved property still
// switches. A profile-only link keeps today's rule: switch only when the
// PROFILE differs (see profileOnlyTarget).
export function resolveNotificationTarget({ search, customer, properties, selectedProperty }) {
  const params = new URLSearchParams(search);
  const targetProperty = params.get('notificationProperty');
  // The hint means something only against a SAVED-property list. A
  // PROFILE-shaped list (gate off, or rolled back after the push was
  // minted) has no houses to match, so the hint degrades to a profile-only
  // link — today's routing — instead of "Property unavailable" (uncapped
  // codex r1t P1). An EMPTY list (still loading, or failed) keeps the hint:
  // the pending / fail-closed paths of the guard own that case.
  // Saved entries carry a propertyId (null for a row-less profile) and a key;
  // profile entries carry neither.
  const listIsProfileShaped = properties.length > 0
    && !properties.some((property) => property.key || Object.prototype.hasOwnProperty.call(property, 'propertyId'));
  const propertyScopedDestination = !CUSTOMER_WIDE_TABS.includes(params.get('tab') || 'dashboard');
  const targetPropertyId = listIsProfileShaped || !propertyScopedDestination ? null : params.get('notificationPropertyId');
  const profileDiffers = !!targetProperty && String(customer?.id) !== targetProperty;
  const sameProfile = !!targetProperty && !profileDiffers;
  const currentProfileEntries = properties.filter((property) => String(property.customerId || property.id) === String(customer?.id));
  const primaryEntry = currentProfileEntries.find((property) => property.isPrimaryProperty) || null;
  const selectedId = selectedProperty?.propertyId ? String(selectedProperty.propertyId) : '';
  // A saved property named by the link wins over the profile-only rule.
  const profileOnly = targetPropertyId
    ? { fallbackPropertyId: null, primaryUnknown: false }
    : profileOnlyTarget({ propertyScopedDestination, sameProfile, primaryEntry, selectedId });
  const resolvedTargetPropertyId = targetPropertyId || profileOnly.fallbackPropertyId;
  const savedDiffers = sameProfile && !!resolvedTargetPropertyId && selectedId !== resolvedTargetPropertyId;
  return {
    targetProperty,
    resolvedTargetPropertyId,
    propertyScopedDestination,
    currentProfileEntries,
    primaryUnknown: profileOnly.primaryUnknown,
    pending: profileDiffers || savedDiffers || profileOnly.primaryUnknown,
  };
}

export function ProtectedRoute({ children }) {
  const { isAuthenticated, loading, error, customer, properties, propertiesError, switchProperty, refreshProperties, selectedProperty = null } = useAuth();
  const location = useLocation();
  const { targetProperty, resolvedTargetPropertyId, propertyScopedDestination, currentProfileEntries, primaryUnknown, pending } = resolveNotificationTarget({
    search: location.search, customer, properties, selectedProperty,
  });
  const targetPending = isAuthenticated && pending;
  const switchingTarget = useRef(null);
  const switchInFlightRef = useRef(false);
  const switchGenRef = useRef(0);
  const [switchTick, setSwitchTick] = useState(0);
  const [targetError, setTargetError] = useState(null);
  const destination = `${targetProperty}:${resolvedTargetPropertyId || ''}`;
  // Re-read `properties` once for an unseen target (warm session / in-app bell).
  const refreshingFor = useRef(null);
  const [refreshedFor, setRefreshedFor] = useState(null);
  useEffect(() => {
    if (!targetPending) { switchGenRef.current += 1; switchingTarget.current = null; setTargetError(null); return; }
    if (loading || switchInFlightRef.current || switchingTarget.current === destination) return;
    if (propertiesError) { setTargetError({ destination, message: 'Your service properties could not be checked. Try again.' }); return; }
    const refreshUnseen = () => {
      if (refreshedFor === destination) return false;
      if (refreshingFor.current === destination) return true;
      refreshingFor.current = destination;
      Promise.resolve(typeof refreshProperties === 'function' ? refreshProperties() : false)
        .catch(() => false)
        .finally(() => { refreshingFor.current = null; setRefreshedFor(destination); });
      return true;
    };
    if (primaryUnknown) {
      // Entries for this profile are listed but none is its primary (the
      // office retired it): nothing safe to open — fail closed.
      if (currentProfileEntries.length > 0) setTargetError({ destination, message: 'This notification belongs to a property that is no longer available on your account.' });
      return; // otherwise keep waiting for the list
    }
    // Saved-property entries carry composite ids (GATE_APP_PROPERTY_SCOPE);
    // a notification names the PROFILE, so match on the entry's customer.
    // The saved-property list omits an active profile whose houses were ALL
    // retired. A CUSTOMER-WIDE destination (Billing, Documents…) on such a
    // sibling profile is still reachable — /auth/select-property verifies
    // ownership and refuses a foreign profile — so only PROPERTY-scoped
    // destinations require the profile to list a house (uncapped codex r1x
    // P1); a customer-wide one proceeds to the ownership-checked switch.
    if (propertyScopedDestination && !properties.some((property) => String(property.customerId || property.id) === targetProperty)) {
      if (refreshUnseen()) return;
      setTargetError({ destination, message: 'This notification belongs to a property that is no longer available on your account.' });
      return;
    }
    // A named saved property must be one of that profile's listed entries.
    const savedEntry = resolvedTargetPropertyId
      ? properties.find((property) => String(property.customerId || property.id) === targetProperty && String(property.propertyId) === resolvedTargetPropertyId)
      : null;
    if (resolvedTargetPropertyId && !savedEntry) {
      if (refreshUnseen()) return;
      setTargetError({ destination, message: 'This notification belongs to a property that is no longer available on your account.' });
      return;
    }
    const gen = ++switchGenRef.current;
    switchInFlightRef.current = true;
    switchingTarget.current = destination;
    void switchProperty(savedEntry ? { customerId: savedEntry.customerId, propertyId: savedEntry.propertyId } : targetProperty)
      .then((ok) => { if (switchGenRef.current === gen && !ok) setTargetError({ destination, message: 'This property could not be opened. Try again.' }); })
      .catch(() => { if (switchGenRef.current === gen) setTargetError({ destination, message: 'This property could not be opened. Try again.' }); })
      .finally(() => { switchInFlightRef.current = false; setSwitchTick((n) => n + 1); });
  }, [destination, targetPending, targetProperty, resolvedTargetPropertyId, primaryUnknown, propertyScopedDestination, currentProfileEntries.length, loading, properties, propertiesError, switchProperty, refreshProperties, refreshedFor, switchTick]);
  // The auth-check screen mounts the same glass scene as the portal, so
  // loading renders like the real UI instead of a flat placeholder.
  useGlassSurface(loading || targetPending);

  if (targetPending && targetError?.destination === destination) {
    return <CustomerFailureScreen title="Property unavailable" message={targetError.message} onRetry={() => window.location.assign('/')} />;
  }
  if (loading || targetPending) {
    return (
      <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'transparent', fontFamily: FONTS.body, padding: 24, boxSizing: 'border-box' }}>
        <div data-glass="card" style={{ width: 'min(360px, 100%)', background: '#fff', border: '1px solid #E7E2D7', borderRadius: 16, padding: 28, textAlign: 'center', color: COLORS.glassNavy, boxShadow: '0 1px 2px rgba(15,23,42,0.04)', position: 'relative' }}>
          <img
            src="/waves-logo.png"
            alt="Waves"
            style={{ height: 64, display: 'block', margin: '0 auto 14px', animation: 'portalPulse 1.4s ease infinite' }}
          />
          <div style={{ fontSize: 17, fontWeight: 700, fontFamily: FONTS.heading }}>Loading your portal</div>
          {/* Headline + logo only on a normal (fast) load — but while useAuth
              retries a transient failure, still tell the customer what's
              happening instead of an indefinite generic check. */}
          {error && (
            <p style={{ fontSize: 14, color: '#475569', margin: '6px 0 0', lineHeight: 1.45 }}>{error}</p>
          )}
        </div>
        <style>{`
          @keyframes portalPulse {
            0%, 100% { transform: scale(1); opacity: 1; }
            50% { transform: scale(1.04); opacity: 0.76; }
          }
        `}</style>
      </div>
    );
  }

  const next = `${location.pathname}${location.search}${location.hash}`;
  return isAuthenticated ? children : <Navigate to={`/login?next=${encodeURIComponent(next)}`} replace />;
}

export default function App() {
  const app = (
    <AuthProvider>
      <TechNavigationLock>
      <BrowserRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <NativeLinkNavigator /><PublicFunnelTracking />
        <AdminSafariShell />
        <Suspense fallback={null}><InstallPrompt /></Suspense>
        <PortalUpdateBar />
        <BiometricGate>
        <PortalUpdateGate fallback={<RouteFallback label="Loading the new version..." />}>
        <RoutesErrorBoundary>
        <Routes>
          <Route path="/login" element={<Suspense fallback={<div style={{background:'#EDF4FA',minHeight:'100vh'}}/>}><LoginPage /></Suspense>} />
          {/* WavesShell wraps (owner 2026-07-06): every customer page gets
              the standard top bar + trust footer. */}
          <Route path="/rate/:token" element={<Suspense fallback={<div style={{background:'#EDF4FA',minHeight:'100vh'}}/>}><WavesShell><RatePage /></WavesShell></Suspense>} />
          {/* Applicant self-scheduling link (recruiting-comms) — same external-WavesShell shape as /rate/:token. */}
          <Route path="/careers/interview/:token" element={<Suspense fallback={<div style={{background:'#EDF4FA',minHeight:'100vh'}}/>}><WavesShell><CareersInterviewPage /></WavesShell></Suspense>} />
          {/* Applicant job offer link (job offer flow) — same shape as the interview link above. */}
          <Route path="/careers/offer/:token" element={<Suspense fallback={<div style={{background:'#EDF4FA',minHeight:'100vh'}}/>}><WavesShell><CareersOfferPage /></WavesShell></Suspense>} />
          {/* Digital business card — navy glass scene, so the fallback wash
              matches the scene instead of the light doc wash. */}
          <Route path="/card/:token" element={<Suspense fallback={<div style={{background:'#04395E',minHeight:'100vh'}}/>}><WavesShell><CardPage /></WavesShell></Suspense>} />
          {/* New-home postcard page (QR code on a mailer; strangers, no account). Browser-only: /h is in BROWSER_ONLY_PATH_ROOTS. */}
          <Route path="/h/:token" element={<Suspense fallback={<div style={{background:'#EDF4FA',minHeight:'100vh'}}/>}><WavesShell><MailHomePage /></WavesShell></Suspense>} />
          <Route path="/report/project/:token" element={<Suspense fallback={<div style={{background:'#EDF4FA',minHeight:'100vh'}}/>}><WavesShell><ProjectReportViewPage /></WavesShell></Suspense>} />
          <Route path="/report/inspector/:token" element={<Suspense fallback={<div style={{background:'#EDF4FA',minHeight:'100vh'}}/>}><WavesShell><InspectorReportPage /></WavesShell></Suspense>} />
          <Route path="/report/:token" element={<Suspense fallback={<div style={{background:'#EDF4FA',minHeight:'100vh'}}/>}><WavesShell><ReportViewPage /></WavesShell></Suspense>} />
          <Route path="/recap/:token" element={<RecapLinkRedirect />} />
          <Route path="/visit/:token" element={<Suspense fallback={<div style={{background:'#EDF4FA',minHeight:'100vh'}}/>}><WavesShell><VisitSummaryPage /></WavesShell></Suspense>} />
          <Route path="/pay/statement/:token" element={<Suspense fallback={<div style={{background:'#EDF4FA',minHeight:'100vh'}}/>}><StatementPayPage /></Suspense>} />
          <Route path="/pay/:token" element={<Suspense fallback={<div style={{background:'#EDF4FA',minHeight:'100vh'}}/>}><PayPage /></Suspense>} />
          {/* Bank-verification texts/emails linked /billing, which the portal
              never routed — send those to the Billing tab. */}
          <Route path="/billing" element={<Navigate to="/?tab=billing" replace />} />
          <Route path="/receipt/:token" element={<Suspense fallback={<div style={{background:'#EDF4FA',minHeight:'100vh'}}/>}><ReceiptPage /></Suspense>} />
          <Route path="/contract/:token" element={<Suspense fallback={<div style={{background:'#EDF4FA',minHeight:'100vh'}}/>}><ContractSignPage /></Suspense>} />
          <Route path="/track/:token" element={<Suspense fallback={<div style={{background:'#EDF4FA',minHeight:'100vh'}}/>}><TrackPage /></Suspense>} />
          <Route path="/reschedule/:token" element={<Suspense fallback={<div style={{background:'#EDF4FA',minHeight:'100vh'}}/>}><ScheduleFlowPage key="reschedule" flow="reschedule" /></Suspense>} />
          <Route path="/reservice/:token" element={<Suspense fallback={<div style={{background:'#EDF4FA',minHeight:'100vh'}}/>}><ScheduleFlowPage key="reservice" flow="reservice" /></Suspense>} />
          {/* Moving link: the token is customer_moves.token. */}
          <Route path="/moving/:token" element={<Suspense fallback={<div style={{background:'#EDF4FA',minHeight:'100vh'}}/>}><MovingPage /></Suspense>} />
          <Route path="/inspection/:token" element={<Suspense fallback={<div style={{background:'#EDF4FA',minHeight:'100vh'}}/>}><ScheduleFlowPage key="inspection" flow="inspection" /></Suspense>} />
          {/* "Book a free Waves Assessment first" from an estimate: the token is the estimate's. */}
          <Route path="/estimate/:token/assessment" element={<Suspense fallback={<div style={{background:'#EDF4FA',minHeight:'100vh'}}/>}><ScheduleFlowPage key="assessment" flow="assessment" /></Suspense>} />
          <Route path="/appointment/:token" element={<Suspense fallback={<div style={{background:'#EDF4FA',minHeight:'100vh'}}/>}><AppointmentPage /></Suspense>} />
          <Route path="/secure/:token" element={<Suspense fallback={<div style={{background:'#EDF4FA',minHeight:'100vh'}}/>}><SecureAppointmentPage /></Suspense>} />
          <Route path="/prep/:token" element={<Suspense fallback={<div style={{background:'#EDF4FA',minHeight:'100vh'}}/>}><PrepGuidePage /></Suspense>} />
          <Route path="/price-change/:token" element={<Suspense fallback={<div style={{background:'#EDF4FA',minHeight:'100vh'}}/>}><PriceChangeNoticePage /></Suspense>} />
          {Object.entries(ESTIMATE_MARKETING_REDIRECTS).map(([slug, destination]) => (
            <Route key={slug} path={`/estimate/${slug}`} element={<ExternalRedirect to={destination} />} />
          ))}
          <Route path="/estimate/:token" element={<Suspense fallback={<div style={{background:'#EDF4FA',minHeight:'100vh'}}/>}><EstimateRoute /></Suspense>} />
          {/* #EDF4FA fallbacks = glass-adjacent wash, not the warm legacy
              #FAF8F3 — these pages all mount the glass scene, so a warm
              fallback reads as the old theme flashing before glass. The
              /newsletter keeps its dark hero. The /pay group joined the full
              scene 2026-07-09 (pro wash retired), so it uses the same wash. */}
          <Route path="/lawn-report/:token" element={<Suspense fallback={<div style={{background:'#EDF4FA',minHeight:'100vh'}}/>}><WavesShell><LawnReportViewPage /></WavesShell></Suspense>} />
          <Route path="/pest-report/:token" element={<Suspense fallback={<div style={{background:'#EDF4FA',minHeight:'100vh'}}/>}><WavesShell><PestReportViewPage /></WavesShell></Suspense>} />
          <Route path="/service-outlines/:token" element={<Suspense fallback={<div style={{background:'#EDF4FA',minHeight:'100vh'}}/>}><WavesShell><ServiceOutlinePage /></WavesShell></Suspense>} />
          <Route path="/review/:token" element={<ReviewLinkRedirect />} />
          <Route path="/book" element={<Suspense fallback={<div style={{background:'#EDF4FA',minHeight:'100vh'}}/>}><PublicBookingPage /></Suspense>} />
          <Route path="/estimate" element={<ExternalRedirect to={ESTIMATE_QUOTE_URL} />} />
          <Route path="/quote" element={<ExternalRedirect to={ESTIMATE_QUOTE_URL} />} />
          <Route path="/newsletter" element={<NewsletterExternalRedirect />} />
          <Route path="/newsletter/archive/:id" element={<Suspense fallback={<div style={{background:'#EDF4FA',minHeight:'100vh'}}/>}><NewsletterArchivePage /></Suspense>} />
          <Route path="/book/:estimateToken" element={<BookEstimateRedirect />} />
          {/* Admin-only read-only preview of a not-yet-completed visit's customer report. Outside the admin chrome on purpose: it renders the report exactly as the customer sees it. The data endpoint enforces admin auth. */}
          <Route path="/admin/report-preview/:serviceId" element={isNativeApp() ? <Navigate to="/" replace /> : <Suspense fallback={<div style={{background:'#EDF4FA',minHeight:'100vh'}}/>}><WavesShell><ReportPreviewPage /></WavesShell></Suspense>} />
          <Route path="/admin/login" element={isNativeApp() ? <Navigate to="/" replace /> : <Suspense fallback={<div style={{background:'#FAFAFA',minHeight:'100vh'}}/>}><AdminLoginPage /></Suspense>} />
          <Route path="/admin/change-password" element={isNativeApp() ? <Navigate to="/" replace /> : <Suspense fallback={<div style={{background:'#FAFAFA',minHeight:'100vh'}}/>}><AdminChangePasswordPage /></Suspense>} />
          <Route path="/admin/two-step" element={isNativeApp() ? <Navigate to="/" replace /> : <Suspense fallback={<div style={{background:'#FAFAFA',minHeight:'100vh'}}/>}><AdminTwoStepPage /></Suspense>} />
          <Route path="/admin/forgot-password" element={isNativeApp() ? <Navigate to="/" replace /> : <Suspense fallback={<div style={{background:'#FAFAFA',minHeight:'100vh'}}/>}><AdminForgotPasswordPage /></Suspense>} />
          <Route path="/admin/reset-password" element={isNativeApp() ? <Navigate to="/" replace /> : <Suspense fallback={<div style={{background:'#FAFAFA',minHeight:'100vh'}}/>}><AdminResetPasswordPage /></Suspense>} />
          {/* The standalone tech portal is retired: the field workspace lives at
              /admin/today. Installed PWAs, push notifications and bookmarks still
              open /tech/*, so every such URL redirects there permanently. */}
          <Route path="/tech/*" element={<TechPortalRedirect />} />
          <Route path="/admin" element={isNativeApp() ? <Navigate to="/" replace /> : <Suspense fallback={<RouteFallback label="Loading admin..." />}><AdminFieldViewEntry><AdminLayout /></AdminFieldViewEntry></Suspense>}><Route element={<AdminPageBoundary />}>
            <Route index element={<AdminIndexRedirect />} />
            <Route path="dashboard" element={<Suspense fallback={<RouteFallback label="Loading dashboard..." />}><AdminDashboardPage /></Suspense>} />
            <Route path="alerts" element={<Suspense fallback={<RouteFallback label="Loading alerts..." />}><AdminAlertsPage /></Suspense>} />
            <Route path="customers" element={<Suspense fallback={<RouteFallback label="Loading customers..." />}><AdminCustomersPage /></Suspense>} />
            <Route path="customers/new" element={<Suspense fallback={<RouteFallback label="Loading customer form..." />}><AdminCustomersPage /></Suspense>} />
            <Route path="customers/duplicates" element={<Suspense fallback={<RouteFallback label="Loading duplicates..." />}><AdminDuplicateCustomersPage /></Suspense>} />
            <Route path="customers/gate-codes" element={<AdminTabRedirect to="/admin/dispatch" tab="gate-codes" /* a Schedule tab now; keeps ?view= / ?neighborhood= */ />} />
            <Route path="customers/:id" element={<AdminDetailRedirect to="/admin/customers" queryKey="customerId" />} />
            <Route path="pipeline" element={<Suspense fallback={<RouteFallback label="Loading pipeline..." />}><AdminPipelinePage /></Suspense>} />
            {/* Legacy Pipeline entry routes preserve notifications/bookmarks but
                no longer mount duplicate copies of EstimatesPageV2. */}
            <Route path="estimates" element={<AdminTabRedirect to="/admin/pipeline" tab="estimates" preserveTabs={['leads', 'estimates', 'new']} />} />
            <Route path="agent-estimate" element={<Suspense fallback={<div style={{color:'#71717a',padding:40}}>Loading Agent Estimate...</div>}><AdminAgentEstimatePage /></Suspense>} />
            <Route path="bids" element={<Suspense fallback={<RouteFallback label="Loading bids..." />}><AdminBidsPage /></Suspense>} />
            {/* Bid Desk and Bid kit became tabs of Bids; old notification and bell links keep ?bid= / ?item=. */}
            <Route path="bid-desk" element={<AdminTabRedirect to="/admin/bids" />} />
            <Route path="bid-kit" element={<AdminTabRedirect to="/admin/bids" tab="kit" />} />
            <Route path="estimates/:estimateId/proposal" element={<Suspense fallback={<RouteFallback label="Loading proposal..." />}><AdminCommercialProposalPage /></Suspense>} />
            <Route path="estimates/:id" element={<AdminDetailRedirect to="/admin/pipeline" queryKey="estimateId" tab="estimates" />} />
            {/* /admin/dispatch is now the canonical dispatcher surface
                — Board tab (phase 2 v1) + Schedule tab (existing
                DispatchPageV2). /admin/schedule still works (redirects
                to the Schedule tab) so existing bookmarks and internal
                links aren't broken. */}
            <Route path="dispatch" element={<Suspense fallback={<RouteFallback label="Loading dispatch..." />}><AdminDispatchPage /></Suspense>} />
            <Route path="schedule" element={<ScheduleRedirect />} />
            <Route path="revenue" element={<Navigate to="/admin/dashboard" replace />} />
            <Route path="communications" element={<Suspense fallback={<RouteFallback label="Loading communications..." />}><AdminCommunicationsPage /></Suspense>} />
            <Route path="reviews" element={<Suspense fallback={<RouteFallback label="Loading reviews..." />}><AdminReviewsPage /></Suspense>} />
            <Route path="ads" element={<Navigate to="/admin/ppc" replace />} />
            <Route path="ppc" element={<Suspense fallback={<RouteFallback label="Loading PPC..." />}><AdminAdsPage /></Suspense>} />
            <Route path="seo" element={<Suspense fallback={<RouteFallback label="Loading SEO..." />}><AdminSEOPage /></Suspense>} />
            {/* Content Engine is a tab inside the Blog hub; keep the old paths as redirects for bookmarks and server actionUrls. */}
            <Route path="content-engine" element={<AdminTabRedirect to="/admin/blog" tab="autopilot" />} />
            <Route path="content-registry" element={<Navigate to="/admin/blog" replace />} />
            <Route path="data-hygiene" element={<AdminTabRedirect to="/admin/agents" tab="activity" />} />
            <Route path="agents" element={<Suspense fallback={<RouteFallback label="Loading agents..." />}><AgentsHubPage /></Suspense>} />
            <Route path="agent-decisions" element={<AdminTabRedirect to="/admin/agents" tab="overview" />} />
            {/* The documented owner-approval queue URL (feature-gates.js, service docs) — the queue lives as a hub tab. */}
            <Route path="drafts" element={<AdminTabRedirect to="/admin/agents" tab="drafts" />} />
            <Route path="blog" element={<Suspense fallback={<RouteFallback label="Loading blog..." />}><AdminBlogPage /></Suspense>} />
            <Route path="knowledge" element={<Suspense fallback={<RouteFallback label="Loading knowledge..." />}><KnowledgeHubPage /></Suspense>} />
            <Route path="referrals" element={<Suspense fallback={<RouteFallback label="Loading referrals..." />}><AdminReferralsPage /></Suspense>} />
            <Route path="social-media" element={<Suspense fallback={<RouteFallback label="Loading social media..." />}><AdminSocialMediaPage /></Suspense>} />
            <Route path="tax" element={<Suspense fallback={<RouteFallback label="Loading tax..." />}><AdminTaxPage /></Suspense>} />
            <Route path="accounting" element={<Suspense fallback={<RouteFallback label="Loading ledger..." />}><AdminAccountingPage /></Suspense>} />
            <Route path="pricing" element={<Navigate to="/admin/pricing-logic" replace />} />
            {/* /admin/lawn-assessments is the consolidated Assessments hub
                (Lead Magnets tab + Field Assessment tab). The old standalone
                /admin/lawn-assessment route redirects to the Field tab so
                bookmarks and internal links keep working. */}
            <Route path="lawn-assessment" element={<LawnAssessmentRedirect />} />
            <Route path="lawn-assessments" element={<Suspense fallback={<RouteFallback label="Loading assessments..." />}><AdminAssessmentsHubPage /></Suspense>} />
            <Route path="recruiting" element={<Suspense fallback={<RouteFallback label="Loading recruiting..." />}><AdminRecruitingPage /></Suspense>} />
            <Route
              path="lawn-protocol"
              element={(
                <AdminTabRedirect
                  to="/admin/service-library"
                  tab="protocols"
                  remapQuery={{
                    from: "tab",
                    to: "protocolTab",
                    preserveValues: ["mixing", "overview", "readiness", "products", "gates", "calibration", "bridges", "audit"],
                  }}
                />
              )}
            />
            {/* Standalone turf-height review screen retired (0 views in 4 months); keep bookmark redirect to Schedule. */}
            <Route path="turf-height" element={<Navigate to="/admin/schedule" replace />} />
            <Route path="equipment-calibration" element={<AdminTabRedirect to="/admin/equipment" tab="calibrations" />} />
            <Route path="equipment" element={<Suspense fallback={<RouteFallback label="Loading equipment..." />}><AdminEquipmentPage /></Suspense>} />
            <Route
              path="kb"
              element={(
                <AdminTabRedirect
                  to="/admin/knowledge"
                  remapQuery={{
                    from: "tab",
                    to: "kbTab",
                    preserveValues: ["browse", "create", "field", "audit", "tokens", "company-facts"],
                  }}
                />
              )}
            />
            <Route path="invoices" element={<Suspense fallback={<RouteFallback label="Loading invoices..." />}><AdminInvoicesPage /></Suspense>} />
            <Route path="invoices/:id" element={<AdminDetailRedirect to="/admin/invoices" queryKey="invoice" />} />
            <Route path="billing-recovery" element={<Suspense fallback={<RouteFallback label="Loading billing recovery..." />}><BillingRecoveryPage /></Suspense>} />
            <Route path="payers" element={<Suspense fallback={<RouteFallback label="Loading payers..." />}><PayersPage /></Suspense>} />
            <Route path="inventory" element={<Suspense fallback={<RouteFallback label="Loading inventory..." />}><AdminInventoryPage /></Suspense>} />
            <Route path="settings" element={<Suspense fallback={<RouteFallback label="Loading settings..." />}><AdminSettingsPage /></Suspense>} />
            <Route path="settings/pest-pressure" element={<Suspense fallback={<RouteFallback label="Loading Pest Pressure settings..." />}><PestPressureSettingsPage /></Suspense>} />
            <Route path="health" element={<AdminTabRedirect to="/admin/customers" tab="health" queryKey="view" />} />
            <Route path="timetracking" element={<Suspense fallback={<RouteFallback label="Loading time tracking..." />}><TimeTrackingPage /></Suspense>} />
            <Route path="leads" element={<AdminTabRedirect to="/admin/pipeline" tab="leads" />} />
            <Route path="fleet" element={<FleetRedirect />} />
            <Route path="service-library" element={<Suspense fallback={<RouteFallback label="Loading service library..." />}><ServiceLibraryPage /></Suspense>} />
            <Route path="projects" element={<Suspense fallback={<RouteFallback label="Loading projects..." />}><ProjectsPage /></Suspense>} />
            <Route path="contracts" element={<Suspense fallback={<RouteFallback label="Loading contracts..." />}><AdminContractsPage /></Suspense>} />
            <Route path="documents" element={<AdminTabRedirect to="/admin/contracts" tab="templates" />} />
            <Route path="document-requests" element={<AdminTabRedirect to="/admin/contracts" tab="requests" />} />
            <Route path="discounts" element={<AdminTabRedirect to="/admin/service-library" tab="discounts" />} />
            <Route path="compliance" element={<Suspense fallback={<RouteFallback label="Loading compliance..." />}><CompliancePage /></Suspense>} />
            <Route path="credentials" element={<AdminTabRedirect to="/admin/compliance" tab="credentials" />} />
            <Route path="newsletter" element={<Suspense fallback={<RouteFallback label="Loading newsletter..." />}><NewsletterPage /></Suspense>} />
            <Route path="call-recordings" element={<Navigate to="/admin/communications" replace />} />
            <Route path="phone-numbers" element={<Navigate to="/admin/communications" replace />} />
            <Route path="email" element={<AdminTabRedirect to="/admin/communications" tab="email" tabInHash />} />
            <Route path="banking" element={<Suspense fallback={<RouteFallback label="Loading banking..." />}><AdminBankingPage /></Suspense>} />
            <Route path="pricing-logic" element={<Suspense fallback={<RouteFallback label="Loading pricing..." />}><PricingHubPage /></Suspense>} />
            <Route path="pricing-reality-check" element={<Navigate to="/admin/pricing-logic" replace />} />
            <Route path="tool-health" element={<Suspense fallback={<RouteFallback label="Loading tool health..." />}><AdminToolHealthPage /></Suspense>} />
            <Route path="auto-dispatch" element={<AdminTabRedirect to="/admin/agents" tab="dispatch" />} />
            <Route path="price-match" element={<Suspense fallback={<RouteFallback label="Loading price match..." />}><AdminPriceMatchPage /></Suspense>} />
            <Route path="price-change" element={<AdminTabRedirect to="/admin/pricing-logic" queryKey="area" tab="notices" />} />
            {/* The rate-review ops email links ?area=rate-review&batch=<key>; the alias keeps the batch param. */}
            <Route path="rate-review" element={<AdminTabRedirect to="/admin/pricing-logic" queryKey="area" tab="rate-review" />} />
            <Route path="more" element={<Suspense fallback={<RouteFallback label="Loading menu..." />}><AdminMorePage /></Suspense>} />
            <Route path="mic-test" element={<Suspense fallback={<RouteFallback label="Loading mic test..." />}><AdminMicTestPage /></Suspense>} />
            <Route path="_design-system" element={<Suspense fallback={<RouteFallback label="Loading design system..." />}><DesignSystemPage /></Suspense>} />
            <Route path="_design-system/flags" element={<Suspense fallback={<RouteFallback label="Loading flags..." />}><DesignSystemFlagsPage /></Suspense>} />
            {/* Unknown staff URLs stay in the admin shell instead of falling through to the customer login. */}
            <Route path="*" element={<Navigate to="/admin/dashboard" replace />} />
            <Route path="walkup-estimate/:intakeId" element={<Suspense fallback={<RouteFallback label="Loading estimate…" />}><TechWalkupEstimatePage /></Suspense>} />
            <Route path="today" element={<Suspense fallback={<RouteFallback label="Loading today…" />}><AdminTodayShell /></Suspense>}>
              <Route index element={<Suspense fallback={<RouteFallback label="Loading..." />}><TechHomePage /></Suspense>} />
              <Route path="tools" element={<Suspense fallback={<RouteFallback label="Loading tools…" />}><TechHomePage section="tools" /></Suspense>} />
              <Route path="more" element={<Suspense fallback={<RouteFallback label="Loading…" />}><TechHomePage section="more" /></Suspense>} />
              <Route path="estimate" element={<TodayEstimateRedirect />} />
              <Route path="protocols" element={<Suspense fallback={<RouteFallback label="Loading protocols..." />}><TechProtocolsPage /></Suspense>} />
              <Route path="reference" element={<Suspense fallback={<RouteFallback label="Loading field reference…" />}><TechFieldReferencePage /></Suspense>} />
              <Route path="documents" element={<Suspense fallback={<RouteFallback label="Loading documents..." />}><StaffDocumentLibrary /></Suspense>} />
              <Route path="lawn-diagnostic" element={<Suspense fallback={<RouteFallback label="Loading lawn diagnostic..." />}><TechLawnDiagnosticPage /></Suspense>} />
              <Route path="social-post" element={<Suspense fallback={<RouteFallback label="Loading social post..." />}><TechSocialPostPage /></Suspense>} />
              <Route path="truck-check" element={<Suspense fallback={<RouteFallback label="Loading truck check…" />}><TechTruckCheckPage /></Suspense>} />
            </Route>
          </Route></Route>
          <Route path="/*" element={<ProtectedRoute><Suspense fallback={<div style={{background:'#EDF4FA',minHeight:'100vh'}}/>}><PortalPage /></Suspense></ProtectedRoute>} />
        </Routes>
        </RoutesErrorBoundary>
        </PortalUpdateGate>
        <CustomerDialogHost />
        </BiometricGate>
      </BrowserRouter>
      </TechNavigationLock>
    </AuthProvider>
  );
  return app;
}
