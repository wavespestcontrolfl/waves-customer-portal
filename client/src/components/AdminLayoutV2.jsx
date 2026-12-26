import FieldViewStrip, { FIELD_VIEW_STRIP_HEIGHT } from "./admin/FieldViewStrip";
import { forgetPhoneLists, switchPhoneTab } from "../hooks/usePhoneListReturn";
import { beginTabTiming, useTabTimingSession } from "../hooks/useMobileTabTiming";
import { clearStaffDeviceData, getStaffDeviceDataEpoch, isSameStaffSessionRenewal, notifyServerLogout, releaseWebPushOnSignOut, subscribeAdminTokenRefresh } from "../lib/adminAuth";
import { IntelligenceBarPageDataProvider } from '../hooks/useIntelligenceBarPageData';
import ScheduleSaveNotice, { clearScheduleSaveNotices } from './schedule/ScheduleSaveNotice';
/*
 * AdminLayoutV2 — Square Dashboard-inspired light admin shell.
 *
 * The default admin shell for all users (V1 AdminLayout + AdminLayoutGate
 * were deleted in the V1→V2 migration). See DECISIONS.md entry dated
 * 2026-04-18 for the palette/typography rationale (warm stone, not
 * clinical zinc). The `admin-shell-v2` className below is kept as a
 * stable selector for the shared admin theme and layout rules.
 */
import { Fragment, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, useCallback } from "react";
import { createPortal } from "react-dom";
import { Outlet, useNavigate, useLocation, useNavigationType, Link } from "react-router-dom";
import { consumeSnapshotOnMount } from "../lib/tapToPayReturn";
import { prepareInAppReader } from "../lib/tapToPay";
import { onInAppAlertTap, registerInAppPush } from "../native/wavesAdminPush";
import { registerSaveCardRelay } from "../native/wavesAdminSaveCard";
import { keepGlassesPass } from "../native/wavesAdminGlassesPass";
import { Button } from "./ui";
import { AdminMobileTitleContext } from "./admin/AdminMobileTitleContext";
import {
} from "lucide-react";
import useIsMobile from "../hooks/useIsMobile";
import useDictationPending from "../hooks/dictationPending";
import { refetchFlags, useFeatureFlag } from "../hooks/useFeatureFlag";
import { trackAdminPageView, markUsageSource } from "../lib/adminUsage";
import { preloadAdminRouteOnIntent } from "../lib/adminRoutePreload";
import {
  ADMIN_NAV_ITEMS,
  getAdminMobileTabs,
  getAdminWorkspaceSelection,
  isAdminNavItemActive,
  isPathAdminOnly,
} from "../config/adminNavigation";
import "../styles/admin-waves.css";
import NotificationBell from "./NotificationBell";
import GlassesStatusPill from "./admin/GlassesStatusPill";
import { useConversationCounts } from "../hooks/useUnreadConversations";
import GlobalCommandPalette from "./admin/GlobalCommandPalette";
import { lazyPanel } from "./LazyPanel";
import { TECHNICIAN_HOME } from "../lib/fieldView";
import FocusedBoxMic from "./admin/FocusedBoxMic";
import CallScreenPop from "./admin/CallScreenPop";
import { clearEmailDrafts, settleHeldEmail } from "../lib/emailDrafts";
import { clearLastAdminRoutes, useRememberLastAdminRoute } from "../lib/lastAdminRoute";
import usePageState from "../hooks/usePageState";
import useAdminNavigation, { AdminNavigationProvider } from "../hooks/useAdminNavigation";
import { SolidBell, SolidQrCode, WavesFace } from "./WavesIcons";
import AdminWorkspaceNavigation, { rowClass } from "./admin/AdminWorkspaceNavigation";
import { confirmLeaveIfGuarded } from "../lib/navigation-guard";
import { useTechNavigationLock } from "./tech/TechNavigationLock";
import { AdminPortalShellContext } from "./tech/fieldPortal";
import useStaffSession from "../hooks/useStaffSession";
import { CustomerSmsProvider } from "./admin/customer360/CustomerSmsPanel";
import { usesOfficeMessages } from "../hooks/useStaffRole";
import { isGlassesBridgeAvailable } from "../native/wavesAdminGlasses";


// Alert red (owner ruling 2026-09-07, DECISIONS.md): an unread inbound text is
// a genuine alert — a customer is waiting on a reply — so the Messages badge
// takes the `alert-fg` token class (Tailwind `alert.fg`, the same class the
// Button / Badge primitives use), not the inbox row's dark dot (§5.7). Hidden at zero;
// capped so a backlog never widens the tab.
function UnreadBadge({ count, style }) {
  if (!(count > 0)) return null;
  const label = count > 99 ? "99+" : String(count);
  return (
      <span
        aria-hidden="true"
        className="bg-alert-fg text-white"
        style={{
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          minWidth: 18,
          height: 18,
          padding: "0 5px",
          borderRadius: 9,
          fontSize: 11,
          fontWeight: 500,
          lineHeight: 1,
          fontVariantNumeric: "tabular-nums",
          ...style,
        }}
      >
        {label}
      </span>
  );
}

// Read after the label, so the link announces "Messages, 5 conversations needing a reply".
function UnreadSrText({ count }) {
  if (!(count > 0)) return null;
  return <span className="sr-only">, {count} conversation{count === 1 ? "" : "s"} needing a reply</span>;
}

// Main-area padding: desktop, then phone (below the fixed top bar, above the
// fixed tab bar). /admin/today uses the same chrome as every other page.
const MAIN_PADDING = [
  { top: 24, bottom: 24, x: 28 },
  { top: "calc(52px + env(safe-area-inset-top) + 16px)", bottom: "calc(56px + env(safe-area-inset-bottom) + 16px)", x: 16 },
];

// Field view's strip sits above the page, so the page starts below it.
const mainPaddingFor = (isMobile, user) => {
  const padding = MAIN_PADDING[Number(isMobile)];
  if (!user?.fieldView) return padding;
  const top = typeof padding.top === "number" ? `${padding.top}px` : padding.top;
  return { ...padding, top: `calc(${top} + ${FIELD_VIEW_STRIP_HEIGHT}px)` };
};

function MobileTabLinks({ location, navigate, unreadConversations }) {
  const { role } = useAdminNavigation() || {};
  return getAdminMobileTabs(role).map((item) => {
    const active = isAdminNavItemActive(item, location.pathname, location.search, { role });
    const tabProps = {
      className: "admin-mobile-tab flex-1 flex flex-col items-center justify-center gap-[3px] select-none no-underline",
      "aria-current": active ? "page" : undefined,
    };
    const { path } = item;
    const targetPath = item.id === "schedule" && !active ? "/admin/dispatch?tab=schedule" : path;
    const warmTab = () => preloadAdminRouteOnIntent(targetPath);
    return (
      <Link
        key={path}
        {...tabProps}
        to={targetPath}
        state={active ? null : { returnTab: item.id }}
        onPointerEnter={warmTab}
        onFocus={warmTab}
        onTouchStart={warmTab}
        onClick={(e) => {
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
          switchPhoneTab(active);
          beginTabTiming(active ? null : item.id);
          // Same stale-mark guard as the sidebar: a no-op re-tap
          // fires no route change and must not leave a mark.
          if (`${location.pathname}${location.search}` !== path) {
            markUsageSource("tabbar");
          }
          if (location.pathname === path || location.pathname.startsWith(path + "/")) {
            e.preventDefault();
            navigate(path);
          }
        }}
      >
        <MobileTabFace item={item} active={active} unreadConversations={unreadConversations} />
      </Link>
    );
  });
}

function MobileTabFace({ item, active, unreadConversations }) {
  const { icon: Icon, label } = item;
  return (
    <>
      <span style={{ position: "relative", display: "inline-flex" }}>
        <Icon
          size={22}
          strokeWidth={active ? 2.25 : 1.75}
          aria-hidden
        />
        {item.id === "communications" ? (
          <UnreadBadge
            count={unreadConversations}
            style={{ fontSize: 14, minWidth: 22, height: 22, borderRadius: 11, position: "absolute", top: -6, right: -12 }}
          />
        ) : null}
      </span>
      <span
        style={{
          fontSize: 14,
          lineHeight: 1.1,
          letterSpacing: "-0.01em",
          fontWeight: 500,
        }}
      >
        {label}
        {item.id === "communications" ? <UnreadSrText count={unreadConversations} /> : null}
      </span>
    </>
  );
}

function WorkspaceStatus({ status }) {
  if (status === "error") return <div role="alert">Unable to verify staff access. Refresh to try again.</div>;
  return <div role="status">Verifying staff access…</div>;
}

// Pages with no menu entry still name themselves in the phone top bar.
const UNLISTED_PAGE_TITLES = { "/admin/agent-estimate": "Agent estimate", "/admin/tool-health": "Tool health", "/admin/mic-test": "Mic test" };

function useWorkspaceViewport(location) {
  const isMobile = useIsMobile();
  if (!isMobile) return { isMobile, phoneTitle: "" };
  const phoneTitle = location.pathname === "/admin/more"
    ? ADMIN_NAV_ITEMS.more.label
    : ADMIN_NAV_ITEMS[getAdminWorkspaceSelection(location).itemId]?.label || UNLISTED_PAGE_TITLES[location.pathname] || "";
  return { isMobile, phoneTitle };
}

// .admin-main is the scroll container (the window never scrolls in this
// shell), so the browser's scroll restoration can't reach it. Snap to the
// top on navigation so pages don't open at the previous page's scroll
// position. "instant" opts out of the shell's smooth scroll-behavior —
// animating across a route change is disorienting. Drawn before the page so
// it runs first: a phone list then returns to its own place (usePhoneListPosition).
function StartAtTop({ mainRef }) {
  const { pathname } = useLocation();
  useLayoutEffect(() => { mainRef.current?.scrollTo({ top: 0, behavior: "instant" }); }, [mainRef, pathname]);
  return null;
}

function MobilePageTitle({ title }) {
  return <>
    <div style={{ flex: 1, minWidth: 0, display: "flex", alignItems: "center" }}>
      {title ? <span className="admin-mobile-title">{title}</span> : null}
      <span id="admin-mobile-title-status" aria-live="polite" className="ml-1 truncate text-14 text-ink-secondary" />
    </div>
  </>;
}

// A technician's Office button and the spoken commands. Extra to the page, so a part that cannot load leaves the page as it is.
const FieldCommands = lazyPanel(() => import("./tech/FieldCommands").catch(() => ({ default: () => null })));
const TechWalkupQrDrawer = lazyPanel(() => import("./tech/TechWalkupQrDrawer"));

const MyWorkId = lazyPanel(() => import("../pages/admin/staff/WorkIdDialog"), { dialog: "Work ID" });

// The top bar's logo pops up the signed-in person's own work ID, for a gate attendant (owner 2026-12-24).
function WorkIdLogo({ user }) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" aria-label="Show my work ID" onClick={() => setOpen(true)}
      className="admin-mobile-topbar-action flex h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0">
      <img src="/waves-logo-ui.png" alt="Waves" style={{ height: 38, width: "auto" }} />
    </button>
    {open && <Suspense fallback={null}><MyWorkId staffId={user?.id} onClose={() => setOpen(false)} /></Suspense>}
  </>;
}

// The top bar's Quote and Review codes. The bar is its own layer under the bottom tabs, so the drawer is
// drawn on the shell itself. A wider screen has no top bar, so the button sits in the sidebar there.
function CodesButton({ user, sidebar = false }) {
  const [shell, setShell] = usePageState(null, useLocation().pathname);
  const fieldBusy = Boolean(useTechNavigationLock()?.navigationBusy);
  const open = (event) => { if (!fieldBusy) setShell(event.currentTarget.closest(".admin-shell-v2")); };
  return <>
    {sidebar ? <Button variant="ghost" onClick={open} className={`${rowClass} !justify-start`}><SolidQrCode />Codes</Button> : <button type="button" aria-label="Show a code" className="admin-mobile-topbar-action flex h-11 w-11 cursor-pointer items-center justify-center rounded-lg border-0 bg-transparent"
      onClick={open}>
      <SolidQrCode />
    </button>}
    {shell && createPortal(<Suspense fallback={null}><div className="tech-field">
      <TechWalkupQrDrawer open onClose={() => setShell(null)} staffProfile={user} />
    </div></Suspense>, shell)}
  </>;
}

function WorkspaceOutlet({ pageBoundary: PageBoundary = Fragment, user, unreadConversations, needsReplyConversations, phoneTitle, isMobile }) {
  const location = useLocation();
  const navigation = useNavigationType();
  const phoneLists = Boolean(isMobile && user?.id);
  const returnTab = navigation === "PUSH" ? location.state?.returnTab : null;
  useTabTimingSession(user?.id);
  return (
    <AdminMobileTitleContext.Provider value={phoneTitle}>
      <FieldCommandsSlot user={user} pathname={location.pathname} />
      <PageBoundary><Outlet context={{ user, unreadConversations, needsReplyConversations: phoneLists && user.role === "admin" ? needsReplyConversations : null, phoneLists, returnTab }} /></PageBoundary>
      <ScheduleSaveNotice />
    </AdminMobileTitleContext.Provider>
  );
}

// Today has its own (TechFieldShell). Only the iPhone app hears commands, so an admin has nothing here anywhere else.
function FieldCommandsSlot({ user, pathname }) {
  if (!user || pathname.toLowerCase().startsWith("/admin/today")) return null;
  if (user.role !== "technician" && !isGlassesBridgeAvailable()) return null;
  return <Suspense fallback={null}><FieldCommands user={user} pathname={pathname} /></Suspense>;
}

function AdminCallScreenPopSlot({ sessionReady, user, isMobile }) {
  if (!sessionReady || user?.role !== "admin" || user?.callScreenPopEnabled !== true) return null;
  return <CallScreenPop isMobile={isMobile} />;
}

// A technician who may use office messages also texts a number with no customer, still as a technician.
function staffSmsSession(sessionReady, user) {
  const isAdmin = Boolean(sessionReady && user?.role === "admin");
  return {
    isAdmin, textsUnknownNumbers: Boolean(sessionReady && usesOfficeMessages(user)), markReadOnOpen: isAdmin,
    userId: sessionReady ? (user?.id ?? null) : null,
  };
}

function isDictationRecordingActive() {
  return typeof document !== "undefined" && Boolean(document.querySelector('[data-testid="dictation-recording-status"]'));
}

// Keep any active `?visit=` stop mounted underneath when an arrival alert opens its pop-over sheet on /admin/today.
function mergeAlertTapPath(currentLoc, tappedPath) {
  try {
    const target = new URL(tappedPath, window.location.origin);
    if (currentLoc.pathname === "/admin/today" && target.pathname === "/admin/today" && target.searchParams.has("alertVisit")) {
      const merged = new URLSearchParams(currentLoc.search);
      merged.set("alertVisit", target.searchParams.get("alertVisit"));
      return `/admin/today?${merged.toString()}`;
    }
  } catch {}
  return tappedPath;
}

function PendingAlertBanner({ path, onOpen, onDismiss }) {
  if (!path) return null;
  const isArrival = /alertVisit=|alert=arrival/.test(path);
  return (
    <div
      role="status"
      data-testid="pending-arrival-alert-banner"
      className="waves-tint-warn mx-3 my-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-hairline border-solid px-3 py-2 text-14"
    >
      <span className="font-medium">{isArrival ? "Arrival alert waiting — open when ready" : "Notification waiting — open when ready"}</span>
      <div className="grid w-full grid-cols-2 gap-2 md:w-auto">
        <Button density="touch" onClick={onOpen}>Open</Button>
        <Button density="touch" variant="ghost" onClick={onDismiss}>Dismiss</Button>
      </div>
    </div>
  );
}

function usePendingAlertBanner({ sessionReady, fieldBusy, location, navigate }) {
  const dictationPending = useDictationPending();
  const [pendingAlertPath, setPendingAlertPath] = useState(null);
  useEffect(() => {
    if (!sessionReady) setPendingAlertPath(null);
  }, [sessionReady]);
  useEffect(() => onInAppAlertTap((path) => {
    if (fieldBusy || dictationPending || isDictationRecordingActive()) {
      setPendingAlertPath(path);
      return;
    }
    if (!confirmLeaveIfGuarded()) return;
    setPendingAlertPath(null);
    navigate(mergeAlertTapPath(location, path));
  }), [navigate, fieldBusy, dictationPending, location]);
  const open = () => {
    if (fieldBusy || dictationPending || isDictationRecordingActive() || !confirmLeaveIfGuarded()) return;
    const next = mergeAlertTapPath(location, pendingAlertPath);
    setPendingAlertPath(null);
    navigate(next);
  };
  return { path: pendingAlertPath, open, dismiss: () => setPendingAlertPath(null) };
}

// `pageBoundary` (App.jsx) starts each page fresh and keeps its crash inside the frame.
export default function AdminLayoutV2({ pageBoundary }) {
  const navigate = useNavigate();
  const location = useLocation();
  const navigationType = useNavigationType();
  const { isMobile, phoneTitle } = useWorkspaceViewport(location);
  // Field navigation lock (TechNavigationLock, mounted in App outside the
  // router): while a visit action is in flight on /admin/today, the field
  // shell disables its own links; the admin shell's sidebar, tab bar, palette
  // and sign-out must hold too, or they navigate away mid-action (pre-push
  // Codex P1 on the Today page).
  const fieldBusy = Boolean(useTechNavigationLock()?.navigationBusy);
  const holdWhileFieldBusy = (event) => {
    if (!fieldBusy) return;
    event.preventDefault();
    event.stopPropagation();
  };
  // The palette's ⌘K / Ctrl+K listener is a window bubble-phase handler; this
  // capture-phase listener runs first and swallows the shortcut while busy.
  useEffect(() => {
    if (!fieldBusy) return undefined;
    const swallowPaletteShortcut = (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key === "k") {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    window.addEventListener("keydown", swallowPaletteShortcut, true);
    return () => window.removeEventListener("keydown", swallowPaletteShortcut, true);
  }, [fieldBusy]);
  // Staff-session state machine (verify, offline pass, cross-tab sign-in,
  // 401 handling): see useStaffSession.
  const { user, userId, authStatus, sessionReady } = useStaffSession();
  // Per verified account, like the field-workspace read below: an account
  // switch in another tab refetches flags (Codex #5573 r8).
  const agentEstimateEnabled = useFeatureFlag("agent_estimate", false, userId);
  const paletteRef = useRef(null);
  // The unsent Ask Waves question, kept across page moves for this login only.
  const askDraft = useMemo(() => ({ text: "", dictated: false, pasted: false }), [userId]);
  // Global Messages badge: conversations needing a reply. Polled
  // only once staff access is verified (same cadence as the bell). The icon's
  // destination is the inbox, never a particular customer.
  // A technician's count covers its own customers only (the server scopes it).
  const { unread: unreadConversations, needsReply } = useConversationCounts(sessionReady && ["admin", "owner", "technician"].includes(user?.role));

  // Safari bookmark identity lives in App (AdminSafariShell) so /admin/login
  // is covered. The layout only owns chrome geometry.

  // Restore route if we just returned from WavesPay (iOS often evicts the
  // tab during the hand-off, reloading the app to its default route).
  // See lib/tapToPayReturn.js.
  useEffect(() => {
    consumeSnapshotOnMount(navigate);
    // Mount-only by design (react-hooks/exhaustive-deps isn't configured in
    // the errors-only lint config — a disable directive for it is itself an
    // unknown-rule error).
  }, []);

  // Waves Admin (the iOS staff app): connect the phone's card reader while
  // staff work, so Tap to Pay opens at once, and register the app for staff
  // alerts, and let a customer at the table save a card with a tap. Only the
  // roles that /stripe/terminal/connection-token and staff push accept.
  // No-op in a browser.
  useEffect(() => {
    if (!sessionReady || !["admin", "technician"].includes(user?.role)) return undefined;
    const stopReader = prepareInAppReader();
    const stopPush = registerInAppPush({ subscribeAdminTokenRefresh, isSameStaffSessionRenewal });
    // The tap-to-save mint and the glasses pass are admin-only on the server.
    const adminStops = user.role === "admin" ? [registerSaveCardRelay(), keepGlassesPass()] : [];
    return () => {
      stopReader();
      stopPush();
      adminStops.forEach((stop) => stop());
    };
  }, [sessionReady, user?.role]);
  const pendingAlert = usePendingAlertBanner({ sessionReady, fieldBusy, location, navigate });

  // Role scoping on deep links: the sidebar/More page hide adminOnly
  // destinations from non-admin roles, but a typed URL bypasses nav.
  // Redirect off owner-only paths using the SERVER-returned role (`user`
  // comes from /admin/auth/me — never the spoofable localStorage copy).
  // UX scoping only: the API's requireAdmin middleware is the boundary.
  useEffect(() => {
    if (!user || user.role === "admin") return;
    if (isPathAdminOnly(location.pathname)) {
      // Schedule, not dashboard: admin-dashboard.js is requireAdmin, so the
      // dashboard would land a technician on a page of 403s (codex P1).
      navigate(TECHNICIAN_HOME, { replace: true });
    }
  }, [user, location.pathname, navigate]);

  const mainRef = useRef(null);

  // First-party usage beacon (Settings → Portal Usage). Fire-and-forget,
  // dedup'd inside the lib; PostHog is banned from /admin so this is the
  // only record of which admin surfaces get used. Waits for auth so an
  // expired session can't spray 401s.
  useEffect(() => {
    if (!sessionReady) return;
    trackAdminPageView({ pathname: location.pathname, search: location.search });
  }, [sessionReady, location.pathname, location.search]);

  // Remember the last active /admin/* route on this device so reopening the
  // phone app restores the stop, quote, or thread instead of bouncing home.
  useRememberLastAdminRoute(sessionReady, user, location);

  const handleLogout = async () => {
    if (fieldBusy) return;
    // Sign-out navigates by calling navigate() from a plain button — no
    // popstate, no <a href> click — so it reaches neither CustomersPageV2's
    // own guardLink/guardHistory nor any other page's in-app draft guard.
    // Ask the shared registry (client/src/lib/navigation-guard.js) first.
    if (!confirmLeaveIfGuarded()) return;
    const emailSent = settleHeldEmail();
    if (emailSent && !(await emailSent)) { navigate("/admin/email"); return; }
    pendingAlert.dismiss();
    // Server logout (clears HttpOnly MFA device cookie + disconnects live
    // sockets), browser Web Push unsubscribe, and iOS push release all need
    // the bearer token BEFORE localStorage is cleared.
    void notifyServerLogout();
    void releaseWebPushOnSignOut();
    clearStaffDeviceData();
    clearEmailDrafts();
    clearLastAdminRoutes();
    forgetPhoneLists();
    clearScheduleSaveNotices();
    ["waves_admin_token", "waves_admin_user"].forEach((key) => localStorage.removeItem(key));
    Promise.resolve(refetchFlags()).catch(() => {});
    navigate("/admin/login", { replace: true });
  };

  const openPageFinder = useCallback(() => { if (fieldBusy) return; paletteRef.current?.openNavigation(); }, [fieldBusy]);

  // /admin/today keeps the admin top bar and tab bar on a phone, like every
  // other page (owner 2026-10-05); the navigation hold below covers them.
  const mainPadding = mainPaddingFor(isMobile, user);
  // Enter is held too: in the Ask Waves box it sends the question, like the button.
  const fieldHold = { onClickCapture: holdWhileFieldBusy, onKeyDownCapture: (event) => { if (event.key === "Enter") holdWhileFieldBusy(event); }, "aria-busy": fieldBusy || undefined };
  // The redirect effect runs after render. Apply its existing role policy to
  // the outlet too, so a restricted child's effects cannot run for one frame.
  // An offline-pass session is ready for the field workspace only: off Today
  // it is not ready in this very render, before the re-verify effect runs, so
  // no other admin page mounts on it for a frame (pre-push P1).
  const canRenderRoute = sessionReady
    && (user?.role === "admin" || !isPathAdminOnly(location.pathname));

  const smsSession = staffSmsSession(sessionReady, user);
  const routeKey = `${location.pathname}${location.search}${location.hash}`;

  return (
    <AdminPortalShellContext.Provider value="admin-shell-v2"><IntelligenceBarPageDataProvider pathname={location.pathname}>
    <AdminNavigationProvider key={user?.id || 'unverified'} user={user} enabled={sessionReady} agentEstimateEnabled={agentEstimateEnabled}>
    <CustomerSmsProvider
      {...smsSession}
      routePathname={location.pathname}
      routeKey={routeKey}
      navigationType={navigationType}
    >
    <div
      className="admin-shell-v2"
      style={{
        display: "flex",
        height: "var(--admin-shell-vh, var(--admin-vh, 100vh))",
        minHeight: "var(--admin-shell-vh, var(--admin-vh, 100vh))",
        overflow: "hidden",
        boxSizing: "border-box",
        background: "var(--surface-page)",
        color: "var(--text-primary)",
      }}
    >
      <a href="#admin-main" className="admin-skip-link">Skip to content</a>
      {/* Mobile top bar — only visible below breakpoint */}
      {isMobile && (
        <div
          className="admin-mobile-topbar"
          {...fieldHold}
          style={{
            position: "fixed",
            top: "var(--vv-offset-top, 0px)",
            left: 0,
            right: 0,
            height: "calc(52px + env(safe-area-inset-top))",
            display: "flex",
            alignItems: "center",
            gap: 8,
            paddingTop: "env(safe-area-inset-top)",
            paddingLeft: "max(8px, env(safe-area-inset-left))",
            paddingRight: "max(8px, env(safe-area-inset-right))",
            zIndex: 90,
          }}
        >
          {/* No menu button: on a phone the Settings tab is the one full menu
              (owner 2026-10-29), so the top bar keeps search, the codes and the bell.
              Ask Waves is the box at the top of every page. */}
          <WorkIdLogo user={user} />
          <MobilePageTitle title={phoneTitle} />
          <Button density="comfortable" variant="ghost" onClick={openPageFinder} aria-label="Search pages" className="admin-mobile-topbar-action !px-3"><WavesFace style={{ color: "var(--waves-navy)" }} /></Button>
          <CodesButton user={user} />
          {/* Only the verified bell starts polling. */}
          {sessionReady ? <><GlassesStatusPill /><NotificationBell type="admin" pathname={location.pathname} /></> : (
            <span aria-hidden="true" className="flex h-11 w-11 shrink-0 items-center justify-center text-[color:var(--waves-navy)]"><SolidBell /></span>
          )}
        </div>
      )}

      {/* Sidebar: computer only. A phone reaches every page from the bottom
          tabs and the Settings tab, which lists the rest of this menu. */}
      {!isMobile && (
        <aside
          id="admin-sidebar"
          className="admin-sidebar-waves"
          {...fieldHold}
          style={{
            width: 240,
            background: "var(--surface-primary)",
            borderRight: "1px solid var(--border-default)",
            display: "flex",
            flexDirection: "column",
            flexShrink: 0,
            position: "fixed",
            left: 0,
            top: 0,
            bottom: 0,
            zIndex: 100,
            overflowY: "hidden",
          }}
        >
          <AdminWorkspaceNavigation user={user} sessionReady={sessionReady} codesAction={<CodesButton user={user} sidebar />} onSearch={openPageFinder} onLogout={handleLogout} unreadCount={unreadConversations} />
        </aside>
      )}

      <FieldViewStrip isMobile={isMobile} hold={fieldHold} />
      <StartAtTop mainRef={mainRef} />
      <main id="admin-main" tabIndex={-1}
        style={{
          flex: 1,
          minWidth: 0,
          maxWidth: "100%",
          marginLeft: isMobile ? 0 : 240,
          paddingTop: mainPadding.top,
          paddingBottom: mainPadding.bottom,
          paddingLeft: mainPadding.x,
          paddingRight: mainPadding.x,
          height: "var(--admin-shell-vh, var(--admin-vh, 100vh))",
          minHeight: "var(--admin-shell-vh, var(--admin-vh, 100vh))",
          boxSizing: "border-box",
          // Do not add WebkitOverflowScrolling here. On an iPhone it makes this area its own
          // layer, and the fixed windows inside it paint under the top bar and bottom tabs.
          overflowY: "auto",
          background: "var(--surface-page)",
        }}
        className="admin-main"
        ref={mainRef}
      >
        {canRenderRoute ? (
          <>
            <GlobalCommandPalette key={location.pathname} ref={paletteRef} user={user} hold={fieldHold} askDraft={askDraft} />
            <PendingAlertBanner path={pendingAlert.path} onOpen={pendingAlert.open} onDismiss={pendingAlert.dismiss} />
            <WorkspaceOutlet pageBoundary={pageBoundary} isMobile={isMobile} user={user} unreadConversations={unreadConversations} needsReplyConversations={needsReply} phoneTitle={phoneTitle} />
          </>
        ) : (
          <WorkspaceStatus status={authStatus} />
        )}
      </main>

      {/* Mobile bottom tab bar */}
      {isMobile && (
        <nav
          aria-label="Primary"
          className="admin-mobile-tabbar"
          {...fieldHold}
          style={{
            position: "fixed",
            bottom: "var(--keyboard-inset, 0px)",
            left: 0,
            right: 0,
            background: "var(--surface-primary)",
            borderTop: "1px solid var(--border-default)",
            paddingBottom: "env(safe-area-inset-bottom)",
            zIndex: 95,
          }}
        >
          <div style={{ display: "flex", alignItems: "stretch", height: 56 }}>
            <MobileTabLinks location={location} navigate={navigate} unreadConversations={unreadConversations} />
          </div>
        </nav>
      )}

      {/* One Waves mic on every staff text box with none of its own. */}
      {sessionReady ? <FocusedBoxMic /> : null}
      {/* Global admin-only inbound call screen-pop (GATE_CALL_SCREEN_POP, dark by default; never technicians). */}
      <AdminCallScreenPopSlot sessionReady={sessionReady} user={user} isMobile={isMobile} />
    </div>
    </CustomerSmsProvider>
    </AdminNavigationProvider>
    </IntelligenceBarPageDataProvider></AdminPortalShellContext.Provider>
  );
}
