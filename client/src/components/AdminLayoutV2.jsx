import { forgetPhoneLists, switchPhoneTab } from "../hooks/usePhoneListReturn";
import { beginTabTiming, useTabTimingSession } from "../hooks/useMobileTabTiming";
import { clearStaffDeviceData, getAdminAuthToken, getStaffDeviceDataEpoch, notifyServerLogout, releaseWebPushOnSignOut } from "../lib/adminAuth";
import { IntelligenceBarPageDataProvider } from '../hooks/useIntelligenceBarPageData';
import ScheduleSaveNotice, { clearScheduleSaveNotices } from './schedule/ScheduleSaveNotice';
/*
 * AdminLayoutV2 — Square Dashboard-inspired light admin shell.
 *
 * The default admin shell for all users (V1 AdminLayout + AdminLayoutGate
 * were deleted in the V1→V2 migration). See DECISIONS.md entry dated
 * 2026-04-18 for the palette/typography rationale (warm stone, not
 * clinical zinc). The `admin-shell-v2` className below is kept as a
 * stable selector for theme-square.css — it is no longer a flag.
 *
 * Consumes only the CSS custom properties defined in theme-square.css —
 * no inline hex values. When the tech-portal dark variant lands, it can
 * remap the same tokens on a `[data-theme="tech-dark"]` scope without
 * touching this component.
 */
import { useEffect, useLayoutEffect, useRef, useState, useCallback } from "react";
import { Outlet, useNavigate, useLocation, useNavigationType, Link } from "react-router-dom";
import { consumeSnapshotOnMount } from "../lib/tapToPayReturn";
import { prepareInAppReader } from "../lib/tapToPay";
import { onInAppAlertTap, registerInAppPush } from "../native/wavesAdminPush";
import { registerSaveCardRelay } from "../native/wavesAdminSaveCard";
import { Button } from "./ui";
import useTechScoreboardAvailability from "../hooks/useTechScoreboardAvailability";
import { AdminMobileTitleContext } from "./admin/AdminMobileTitleContext";
import {
  Bell,
  Trophy,
  Search,
  Sparkles,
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
import FocusedBoxMic from "./admin/FocusedBoxMic";
import CallScreenPop from "./admin/CallScreenPop";
import { clearEmailDrafts } from "../lib/emailDrafts";
import { clearLastAdminRoutes, useRememberLastAdminRoute } from "../lib/lastAdminRoute";
import useAdminNavigation, { AdminNavigationProvider } from "../hooks/useAdminNavigation";
import AdminWorkspaceNavigation from "./admin/AdminWorkspaceNavigation";
import { confirmLeaveIfGuarded } from "../lib/navigation-guard";
import { useTechNavigationLock } from "./tech/TechNavigationLock";
import { AdminPortalShellContext } from "./tech/fieldPortal";
import useStaffSession from "../hooks/useStaffSession";
import { CustomerSmsProvider } from "./admin/customer360/CustomerSmsPanel";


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

// RoutesErrorBoundary replaces the shell on a pathname change. During that
// render the outgoing phone bar is still mounted. Carry only its arrangement
// across the handoff, never a profile, a badge, or permission to open a page.
let visiblePhoneBar;

function usePhoneTransition(isMobile, status) {
  const [previous, setPrevious] = useState(() => isMobile ? visiblePhoneBar : null);
  const switching = isMobile && status === "checking" && previous?.sameLogin();
  useLayoutEffect(() => {
    if (previous && !switching) setPrevious(null);
  }, [previous, switching]);
  return switching ? previous : null;
}

function useVisiblePhoneBar(role, fieldView, transition) {
  useLayoutEffect(() => {
    const token = getAdminAuthToken();
    const epoch = getStaffDeviceDataEpoch();
    const layout = role && token ? {
      role, fieldView,
      sameLogin: () => epoch === getStaffDeviceDataEpoch() && token === getAdminAuthToken(),
    } : transition;
    visiblePhoneBar = layout;
    return () => { if (visiblePhoneBar === layout) visiblePhoneBar = null; };
  }, [role, fieldView, transition]);
}

function MobileTabLinks({ location, navigate, unreadConversations, transition }) {
  const { role, fieldView = false } = useAdminNavigation() || {};
  useVisiblePhoneBar(role, fieldView, transition);
  const display = transition || { role, fieldView };
  return getAdminMobileTabs(display.role, display).map((item) => {
    const active = isAdminNavItemActive(item, location.pathname, location.search, display);
    const tabProps = {
      className: "admin-mobile-tab flex-1 flex flex-col items-center justify-center gap-[3px] select-none no-underline",
      "aria-current": active ? "page" : undefined,
    };
    const face = <MobileTabFace item={item} active={active} unreadConversations={unreadConversations} />;
    // Keep the four ordinary links usable on a slow connection. Only the
    // extra slot is a placeholder until this check confirms the role.
    if (transition && (item.adminOnly || item.technicianTab)) {
      return <span key={item.id} {...tabProps} aria-disabled="true">{face}</span>;
    }
    const { path } = item;
    const targetPath = role === "admin" && item.id === "schedule" && !active ? "/admin/dispatch?tab=schedule" : path;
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
        {face}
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

function WorkspaceStatus({ status, transition }) {
  if (status === "error") return <div role="alert">Unable to verify staff access. Refresh to try again.</div>;
  if (!transition) return <div role="status">Verifying staff access…</div>;
  return (
    <div role="status" className="phone-tab-progress">
      <span className="sr-only">Verifying staff access…</span>
      <div className="phone-tab-rows" aria-hidden="true">
        {["50%", "60%", "43%"].map((width) => (
          <div key={width} className="phone-tab-row">
            <span />
            <div className="flex-1">
              <div style={{ width }} />
              <div />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function useWorkspaceViewport(location) {
  const isMobile = useIsMobile();
  if (!isMobile) return { isMobile, phoneTitle: "" };
  const phoneTitle = location.pathname === "/admin/more"
    ? ADMIN_NAV_ITEMS.more.label
    : ADMIN_NAV_ITEMS[getAdminWorkspaceSelection(location).itemId]?.label || "";
  return { isMobile, phoneTitle };
}

function TechnicianScoreLink() {
  const { status } = useTechScoreboardAvailability();
  if (status !== 'ready') return null;
  return <Link aria-label="My scoreboard" title="My scoreboard" to="/admin/timetracking?tab=scoreboard"
    className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg"
    style={{ background: "var(--waves-ice)", color: "var(--waves-ocean)" }}>
    <Trophy size={20} aria-hidden />
  </Link>;
}

function MobilePageTitle({ title, user, sessionReady, fieldBusy }) {
  const location = useLocation();
  return <>
    <div style={{ flex: 1, minWidth: 0, display: "flex", alignItems: "center" }}>
      {title ? <span className="admin-mobile-title">{title}</span> : null}
    </div>
    {sessionReady && user?.role === "technician" && !fieldBusy && (
      location.pathname === "/admin/today" && !new URLSearchParams(location.search).has("visit")
        ? <span id="tech-today-score" className="empty:hidden" />
        : ["/admin/today/tools", "/admin/today/more", "/admin/more", "/admin/dispatch", "/admin/inventory", "/admin/equipment"].includes(location.pathname)
          && <TechnicianScoreLink key={user.id} />
    )}
  </>;
}

function WorkspaceOutlet({ user, unreadConversations, needsReplyConversations, phoneTitle, isMobile }) {
  const location = useLocation();
  const navigation = useNavigationType();
  const phoneLists = Boolean(isMobile && user?.id && user.role === "admin");
  const returnTab = navigation === "PUSH" ? location.state?.returnTab : null;
  useTabTimingSession(user?.id);
  return (
    <AdminMobileTitleContext.Provider value={phoneTitle}>
      <Outlet context={{ user, unreadConversations, needsReplyConversations: phoneLists ? needsReplyConversations : null, phoneLists, returnTab }} />
      <ScheduleSaveNotice />
    </AdminMobileTitleContext.Provider>
  );
}

function AdminCallScreenPopSlot({ sessionReady, user, isMobile }) {
  if (!sessionReady || user?.role !== "admin" || user?.callScreenPopEnabled !== true) return null;
  return <CallScreenPop isMobile={isMobile} />;
}

function staffSmsSession(sessionReady, user) {
  const isAdmin = Boolean(sessionReady && user?.role === "admin");
  return { isAdmin, markReadOnOpen: isAdmin, userId: sessionReady ? (user?.id ?? null) : null };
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
  const isArrival = String(path).includes("alertVisit=");
  return (
    <div
      role="status"
      data-testid="pending-arrival-alert-banner"
      className="mx-3 mt-2 mb-2 rounded-sm border border-hairline border-solid flex items-center justify-between gap-2 flex-wrap"
      style={{ padding: "8px 12px", background: "#FFFBEB", borderColor: "#FCD34D", fontSize: 14, color: "#92400E" }}
    >
      <span className="font-medium">{isArrival ? "Arrival alert waiting — open when ready" : "Notification waiting — open when ready"}</span>
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={onOpen}
          className="rounded-sm border-0 bg-[#065A8C] text-white font-bold u-focus-ring"
          style={{ minHeight: 36, padding: "4px 12px", fontSize: 14 }}
        >
          Open
        </button>
        <button
          type="button"
          onClick={onDismiss}
          className="rounded-sm bg-white border border-hairline border-solid border-zinc-300 text-zinc-900 font-medium u-focus-ring"
          style={{ minHeight: 36, padding: "4px 10px", fontSize: 14 }}
        >
          Dismiss
        </button>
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

export default function AdminLayoutV2() {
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
  const transition = usePhoneTransition(isMobile, authStatus);
  // Per verified account, like the field-workspace read below: an account
  // switch in another tab refetches flags (Codex #5573 r8).
  const agentEstimateEnabled = useFeatureFlag("agent_estimate", false, userId);
  const paletteRef = useRef(null);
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
    const stopPush = registerInAppPush();
    // The tap-to-save mint is admin-only on the server.
    const stopSaveCard = user.role === "admin" ? registerSaveCardRelay() : () => {};
    return () => {
      stopReader();
      stopPush();
      stopSaveCard();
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
      // Today, not dashboard: admin-dashboard.js is requireAdmin, so the
      // dashboard would land a technician on a page of 403s (codex P1).
      // /admin/today is the technician's home inside Waves Admin.
      navigate("/admin/today", { replace: true });
    }
  }, [user, location.pathname, navigate]);

  // .admin-main is the scroll container (the window never scrolls in this
  // shell), so the browser's scroll restoration can't reach it. Snap to the
  // top on navigation so pages don't open at the previous page's scroll
  // position. "instant" opts out of the shell's smooth scroll-behavior —
  // animating across a route change is disorienting.
  const mainRef = useRef(null);
  useEffect(() => { mainRef.current?.scrollTo({ top: 0, behavior: "instant" }); }, [location.pathname]);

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

  const handleLogout = () => {
    if (fieldBusy) return;
    // Sign-out navigates by calling navigate() from a plain button — no
    // popstate, no <a href> click — so it reaches neither CustomersPageV2's
    // own guardLink/guardHistory nor any other page's in-app draft guard.
    // Ask the shared registry (client/src/lib/navigation-guard.js) first.
    if (!confirmLeaveIfGuarded()) return;
    pendingAlert.dismiss();
    // Server logout (clears HttpOnly MFA device cookie + disconnects live
    // sockets), browser Web Push unsubscribe, and iOS push release all need
    // the bearer token BEFORE localStorage is cleared.
    const token = getAdminAuthToken();
    void notifyServerLogout(token);
    void releaseWebPushOnSignOut(token);
    clearStaffDeviceData();
    clearEmailDrafts();
    clearLastAdminRoutes();
    forgetPhoneLists();
    clearScheduleSaveNotices();
    localStorage.removeItem("waves_admin_token");
    localStorage.removeItem("waves_admin_user");
    Promise.resolve(refetchFlags()).catch(() => {});
    navigate("/admin/login", { replace: true });
  };

  // The page-data provider takes this opener as a context value, so it has to
  // be stable across renders.
  const openPalette = useCallback(() => { if (fieldBusy) return; paletteRef.current?.open(); }, [fieldBusy]);
  const openPageFinder = useCallback(() => { if (fieldBusy) return; paletteRef.current?.openNavigation(); }, [fieldBusy]);

  // /admin/today keeps the admin top bar and tab bar on a phone, like every
  // other page (owner 2026-10-05); the navigation hold below covers them.
  const mainPadding = MAIN_PADDING[Number(isMobile)];
  const fieldHold = { onClickCapture: holdWhileFieldBusy, "aria-busy": fieldBusy || undefined };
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
    <AdminPortalShellContext.Provider value="admin-shell-v2"><IntelligenceBarPageDataProvider open={openPalette}>
    <AdminNavigationProvider key={user?.id || 'unverified'} user={user} enabled={sessionReady} agentEstimateEnabled={agentEstimateEnabled}>
    <CustomerSmsProvider
      isAdmin={smsSession.isAdmin}
      markReadOnOpen={smsSession.markReadOnOpen}
      userId={smsSession.userId}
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
              (owner 2026-10-29), so the top bar keeps search, Ask and the bell. */}
          <img src="/waves-logo-ui.png" alt="Waves" style={{ height: 38, width: "auto", marginLeft: 4, flexShrink: 0 }} />
          <MobilePageTitle title={phoneTitle} user={user} sessionReady={sessionReady} fieldBusy={fieldBusy} />
          <Button density="comfortable" variant="ghost" onClick={openPageFinder} aria-label="Search pages" className="admin-mobile-topbar-action !px-3"><Search size={20} aria-hidden /></Button>
          <button
            type="button"
            className="admin-mobile-topbar-action"
            onClick={openPalette}
            aria-label="Ask Waves"
            style={{
              background: "none",
              border: "none",
              width: 44,
              height: 44,
              borderRadius: 10,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              cursor: "pointer",
            }}
          >
            <Sparkles size={20} strokeWidth={1.75} />
          </button>
          {/* Only the verified bell starts polling, once per page. */}
          {sessionReady ? <><GlassesStatusPill /><NotificationBell type="admin" /></> : (
            <span aria-hidden="true" className="flex h-11 w-11 shrink-0 items-center justify-center text-ink-secondary"><Bell size={22} /></span>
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
          <AdminWorkspaceNavigation user={user} sessionReady={sessionReady} onAsk={openPalette} onSearch={openPageFinder} onLogout={handleLogout} unreadCount={unreadConversations} />
        </aside>
      )}

      {/* Main content */}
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
          overflowY: "auto",
          WebkitOverflowScrolling: "touch",
          background: "var(--surface-page)",
        }}
        className="admin-main"
        ref={mainRef}
      >
        {canRenderRoute ? (
          <>
            <PendingAlertBanner path={pendingAlert.path} onOpen={pendingAlert.open} onDismiss={pendingAlert.dismiss} />
            <WorkspaceOutlet isMobile={isMobile} user={user} unreadConversations={unreadConversations} needsReplyConversations={needsReply} phoneTitle={phoneTitle} />
          </>
        ) : (
          <WorkspaceStatus status={authStatus} transition={transition} />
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
            <MobileTabLinks transition={transition} location={location} navigate={navigate} unreadConversations={unreadConversations} />
          </div>
        </nav>
      )}

      {/* Global ⌘K palette */}
      <GlobalCommandPalette ref={paletteRef} user={user} />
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
