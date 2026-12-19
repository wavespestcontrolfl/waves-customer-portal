/**
 * <AdminDispatchPage>— top-level dispatcher surface at /admin/dispatch.
 * Dispatch workspaces share a single tab strip:
 *   - "Board"        — phase 2 dispatch board (map + roster)
 *   - "Schedule"     — DispatchPageV2's schedule grid
 *   - "Protocols"    — DispatchPageV2's Protocols panel
 *   - "Scores"      — DispatchPageV2's RevenuePanel
 *   - "Capacity" and "Scorecard" — standalone reports
 * Auto-Dispatch runs in the background; old diagnostic links still redirect.
 *
 * The URL selects the tab. An admin defaults to Board and a technician to Schedule.
 *
 * Why a tab wrapper at /admin/dispatch (not sibling routes): one canonical
 * URL space for the dispatcher's primary surface — two top-level routes
 * would cause context-switch friction.
 *
 * The legacy /admin/schedule route still works (App.jsx redirect) so
 * existing bookmarks land on the Schedule tab.
 *
 * Tier 1 V2 styling.
 */
import React, {
  Suspense,
  useState,
  useRef,
  useEffect,
  useCallback,
} from "react";
import { lazyPanel } from "../../components/LazyPanel";
import { useOutletContext, useSearchParams } from "react-router-dom";
import {
  CalendarDays,
  CalendarPlus,
  ClipboardList,
  Gauge,
  Layers,
  Map,
  TrendingUp,
} from "lucide-react";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import useRenderedTabBeacon from "../../hooks/useRenderedTabBeacon";
import { getAdminUser } from "../../lib/adminAuth";
import { adminFetch } from "../../lib/adminFetch";
import AdminTabRedirect from "../../components/admin/AdminTabRedirect";

const DispatchBoardPage = lazyPanel(() => import("./DispatchBoardPage"));
const DayScorecardPanel = lazyPanel(() => import("../../components/dispatch/DayScorecardPanel"));
const AreaCapacityLedgerPanel = lazyPanel(() => import("../../components/dispatch/AreaCapacityLedgerPanel"));
const DispatchPageV2 = lazyPanel(() => import("./DispatchPageV2"));

const TAB_KEY = "tab";
const TABS = {
  BOARD: "board",
  SCHEDULE: "schedule",
  PROTOCOLS: "protocols",
  REVENUE: "revenue",
  CAPACITY: "capacity",
  SCORECARD: "scorecard",
};
const TAB_LIST = [
  // Board (GET /admin/dispatch/board) is a requireAdmin route: an owner-only
  // tab too (codex #5683 r1).
  { key: TABS.BOARD, label: "Board", Icon: Map, adminOnly: true },
  { key: TABS.SCHEDULE, label: "Schedule", Icon: CalendarDays },
  { key: TABS.PROTOCOLS, label: "Protocols", Icon: ClipboardList },
  // No Matching or Booking tab (schedule audit S2/S3, owner 2026-10-31):
  // both showed fixed example slots and rules that never ran. A
  // ?tab=match or ?tab=csr link falls back like any other unknown tab.
  // Scores ranks jobs by revenue: an owner-only tab (owner 2026-11-04, D2 A).
  // GET /api/dispatch/jobs also drops the revenue fields for a technician.
  {
    key: TABS.REVENUE,
    label: "Scores",
    Icon: TrendingUp,
    adminOnly: true,
  },
  {
    key: TABS.CAPACITY,
    label: "Capacity",
    Icon: Layers,
    adminOnly: true,
  },
  // No Insights tab (owner 2026-11-02): its drive share was a fixed 22%,
  // its completion rate counted every future visit, and its tech and
  // seasonal sections read fields the server never sends. A ?tab=insights
  // link falls back like any other unknown tab.
];
// GATE_ROUTE_SCORECARD (admin-only, read-only): appended only once the
// gate's own /status endpoint confirms it's on — never rendered as a dead
// tab for a customer-visible build with the gate off.
const SCORECARD_TAB = { key: TABS.SCORECARD, label: "Scorecard", Icon: Gauge };
const SHELL_HEIGHT_CLASS = {
  [TABS.BOARD]: "h-full min-h-0",
  [TABS.SCHEDULE]: "min-h-full",
  [TABS.PROTOCOLS]: "min-h-full",
  [TABS.REVENUE]: "min-h-full",
  [TABS.CAPACITY]: "min-h-full",
  [TABS.SCORECARD]: "min-h-full",
  null: "min-h-full",
};

// Top-level tab → DispatchPageV2 internal activeTab. The schedule grid
// inside DispatchPageV2 is keyed as 'board' (legacy), while every other
// sub-tab key matches its top-level key 1:1.
const innerActiveTabFor = (topTab) =>
  topTab === TABS.SCHEDULE ? "board" : topTab;

function DispatchTabContent({ calendarRef, tab, handleOpenCloseout, setOpenCreateHandler }) {
  if (tab === TABS.BOARD) return <DispatchBoardPage onOpenCloseout={handleOpenCloseout} />;
  if (tab === TABS.CAPACITY) {
    return (
      <div className="p-4">
        <AreaCapacityLedgerPanel />
      </div>
    );
  }
  if (tab === TABS.SCORECARD) {
    return (
      <div className="p-4">
        <DayScorecardPanel />
      </div>
    );
  }
  return (
    <DispatchPageV2
      calendarRef={calendarRef}
      activeTab={innerActiveTabFor(tab)}
      setOpenCreateHandler={setOpenCreateHandler}
    />
  );
}

function useScorecardStatus(isAdmin) {
  // GATE_ROUTE_SCORECARD: admin-only, so a technician never fires the
  // request. Off (or the request fails) simply keeps the tab absent —
  // byte-identical to this page before the scorecard existed.
  const [scorecardStatus, setScorecardStatus] = useState("pending");
  useEffect(() => {
    if (!isAdmin) {
      setScorecardStatus("pending");
      return undefined;
    }
    let active = true;
    adminFetch("/admin/route-scorecard/status")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => { if (active) setScorecardStatus(data?.enabled ? "on" : "off"); })
      .catch(() => { if (active) setScorecardStatus("off"); });
    return () => { active = false; };
  }, [isAdmin]);
  return isAdmin ? scorecardStatus : "off";
}

export default function AdminDispatchPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const verifiedRole = useOutletContext()?.user?.role || getAdminUser()?.role;
  const isAdmin = verifiedRole === "admin";

  const scorecardStatus = useScorecardStatus(isAdmin);
  const scorecardEnabled = scorecardStatus === "on";
  // A direct ?tab=scorecard load stays unresolved until /status settles
  // (Codex P2): resolving it to Board first would render the wrong
  // workspace and fire an authoritative Board beacon that can flush before
  // the enabled response switches to Scorecard — two page views. Only an
  // admin ever resolves the gate; anyone else falls back as before.
  const scorecardDeepLinkPending = scorecardStatus === "pending"
    && searchParams.get(TAB_KEY) === TABS.SCORECARD;
  const roleTabs = isAdmin ? TAB_LIST : TAB_LIST.filter((t) => !t.adminOnly);
  const tabList = scorecardEnabled ? [...roleTabs, SCORECARD_TAB] : roleTabs;
  const navGridClassName = `grid-cols-2 md:grid-cols-3 ${scorecardEnabled ? "xl:grid-cols-6" : "xl:grid-cols-5"}`;

  const validTabKeys = tabList.map((t) => t.key);
  // Fallback: Board for an admin, Schedule for a technician (Board is
  // owner-only), for a tabless or not-allowed ?tab=.
  const resolvedTab = validTabKeys.includes(searchParams.get(TAB_KEY))
    ? searchParams.get(TAB_KEY)
    : (isAdmin ? TABS.BOARD : TABS.SCHEDULE);
  // null while a scorecard deep link is unresolved = nothing rendered yet
  // (no active section, no beacon, a loading placeholder below).
  const tab = scorecardDeepLinkPending ? null : resolvedTab;
  const calendarRef = useRef(null);
  const setTab = (nextTab) => {
    const next = new URLSearchParams(searchParams);
    // These actions belong to the original link, never a later tab selection.
    for (const key of ["customer", "book", "chooseTime", "windowStart", "propertyId", "techId",
      "appointment", "moveVisit", "completeService", "completeSheet"]) next.delete(key);
    next.set(TAB_KEY, nextTab);
    setSearchParams(next, { replace: true });
  };

  const handleOpenCloseout = useCallback((alert) => {
    if (!alert?.job_id) return;
    const next = new URLSearchParams({ tab: TABS.SCHEDULE });
    const rawDate = String(alert.scheduled_date || alert.payload?.scheduled_date || "").slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) next.set("date", rawDate);
    next.set("completeService", String(alert.job_id));
    setSearchParams(next);
  }, [setSearchParams]);

  // Report the tab that actually renders, including a tabless/invalid URL's
  // Board fallback. Tab selection follows the URL on every navigation.
  useRenderedTabBeacon("/admin/dispatch", tab, [searchParams]);

  // DispatchPageV2 owns the "create appointment" state + modal; expose a
  // handle here so the lifted "+ Add Appointment" pill in this header can
  // open it without lifting the state. DispatchPageV2 calls
  // setOpenCreateHandler on mount with its own (() =>setShowNewAppt(true))
  // and clears it on unmount.
  //
  // `createReady` mirrors the ref into render state so the button can
  // disable itself until the lazy-loaded DispatchPageV2 chunk finishes
  // mounting. Without this, a direct load of /admin/dispatch?tab=schedule
  // shows an immediately-clickable button whose clicks silently no-op
  // until the chunk resolves.
  const openCreateRef = useRef(null);
  const [createReady, setCreateReady] = useState(false);
  const setOpenCreateHandler = useCallback((handler) => {
    openCreateRef.current = handler || null;
    setCreateReady(typeof handler === "function");
  }, []);
  const handleAddAppointment = () => openCreateRef.current?.();

  if (isAdmin && searchParams.get(TAB_KEY) === "automation") {
    return <AdminTabRedirect to="/admin/agents" tab="dispatch" />;
  }

  return (
    <div
      className={`flex flex-col bg-surface-page max-w-[1300px] mx-auto ${SHELL_HEIGHT_CLASS[tab]}`}
    >
      {" "}
      <div className="shrink-0">
        {" "}
        <AdminCommandHeader hideSectionPicker
          title="Schedule"
          icon={CalendarDays}
          sections={tabList}
          activeKey={tab}
          onSectionChange={setTab}
          ariaLabel="Schedule section"
          navGridClassName={navGridClassName}
          actions={[
            // Creating an appointment is office-only on the server; a
            // technician login never sees the button.
            ...(tab === TABS.SCHEDULE && isAdmin ? [{
                  label: "Add Appointment",
                  icon: CalendarPlus,
                  onClick: handleAddAppointment,
                  disabled: !createReady,
                }] : []),
          ]}
        />{" "}
      </div>{" "}
      <div
        aria-label="Schedule content"
        className="flex-1 min-h-0 flex flex-col"
      >
        {tab == null ? (
          <div role="status" className="text-14 text-ink-tertiary p-10 text-center">
            Loading schedule…
          </div>
        ) : (
          <Suspense
            fallback={
              <div className="text-14 text-ink-tertiary p-10 text-center">
                Loading schedule…
              </div>
            }
          >
            <DispatchTabContent
              calendarRef={calendarRef}
              tab={tab}
              handleOpenCloseout={handleOpenCloseout}
              setOpenCreateHandler={setOpenCreateHandler}
            />
          </Suspense>
        )}
      </div>{" "}
    </div>
  );
}
