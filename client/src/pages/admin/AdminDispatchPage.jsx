/**
 * <AdminDispatchPage>— top-level dispatcher surface at /admin/dispatch.
 * Dispatch workspaces, rendered as one centered pill:
 *   - "Board"        — phase 2 dispatch board (map + roster)
 *   - "Schedule"     — DispatchPageV2's schedule grid
 *   - "Protocols"    — Service SOP library
 * Auto-Dispatch runs in the background; old diagnostic links still redirect.
 *
 * Per-tab URL state via ?tab=<key>. Default = board. Tabs that route into
 * DispatchPageV2 pass `activeTab` so its internal tab strip can stay
 * hidden (the top-level pill replaces it).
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
  useCallback,
} from "react";
import { lazyPanel } from "../../components/LazyPanel";
import { useOutletContext, useSearchParams } from "react-router-dom";
import {
  CalendarDays,
  CalendarPlus,
  ClipboardList,
  Map,
} from "lucide-react";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import useRenderedTabBeacon from "../../hooks/useRenderedTabBeacon";
import { getAdminUser } from "../../lib/adminAuth";
import AdminTabRedirect from "../../components/admin/AdminTabRedirect";

const DispatchBoardPage = lazyPanel(() => import("./DispatchBoardPage"));
const ProtocolGlancePanel = lazyPanel(() => import("../../components/protocols/ProtocolGlancePanel"));
const DispatchPageV2 = lazyPanel(() => import("./DispatchPageV2"));

const ScheduleFollowUps = lazyPanel(() => import("./DispatchPageV2").then((m) => ({ default: m.ScheduleFollowUps })));

const TAB_KEY = "tab";
const TABS = {
  BOARD: "board",
  SCHEDULE: "schedule",
  PROTOCOLS: "protocols",
};
const TAB_LIST = [
  // Board (GET /admin/dispatch/board) is a requireAdmin route: an owner-only
  // tab too (codex #5683 r1).
  { key: TABS.BOARD, label: "Board", Icon: Map, adminOnly: true },
  { key: TABS.SCHEDULE, label: "Schedule", Icon: CalendarDays },
  { key: TABS.PROTOCOLS, label: "Protocols", Icon: ClipboardList },
  // Retired view-only report tabs (Matching/Booking 2026-10-31, Insights
  // 2026-11-02, Scores/Capacity/Scorecard 2026-12-19 consolidation): old
  // ?tab= links fall back cleanly to Board (admin) or Schedule (technician).
];
const SHELL_HEIGHT_CLASS = {
  [TABS.BOARD]: "h-full min-h-0",
  [TABS.SCHEDULE]: "min-h-full",
  [TABS.PROTOCOLS]: "min-h-full",
};

// Top-level tab → DispatchPageV2 internal activeTab. The schedule grid
// inside DispatchPageV2 is keyed as 'board' (legacy), while every other
// sub-tab key matches its top-level key 1:1.
const innerActiveTabFor = (topTab) =>
  topTab === TABS.SCHEDULE ? "board" : topTab;

function DispatchTabContent({ tab, searchParams, protocolBarSlot, handleOpenCloseout, setOpenCreateHandler }) {
  if (tab === TABS.BOARD) return <DispatchBoardPage onOpenCloseout={handleOpenCloseout} />;
  if (tab === TABS.PROTOCOLS) {
    return (
      <div className="p-3 sm:p-4">
        <ProtocolGlancePanel searchParams={searchParams} barSlot={protocolBarSlot} />
      </div>
    );
  }
  return (
    <DispatchPageV2
      activeTab={innerActiveTabFor(tab)}
      setOpenCreateHandler={setOpenCreateHandler}
    />
  );
}

function adminDestination(params) {
  const tab = params.get(TAB_KEY);
  if (tab === "automation") return <AdminTabRedirect to="/admin/agents" tab="dispatch" />;
  if (tab === TABS.SCHEDULE && ["follow-ups", "on-hold"].includes(params.get("view"))) {
    return (
      <Suspense fallback={<div role="status">Loading follow-ups…</div>}>
        <ScheduleFollowUps />
      </Suspense>
    );
  }
  return null;
}

export default function AdminDispatchPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const verifiedRole = useOutletContext()?.user?.role || getAdminUser()?.role;
  const isAdmin = verifiedRole === "admin";

  const tabList = isAdmin ? TAB_LIST : TAB_LIST.filter((t) => !t.adminOnly);
  const navGridClassName = isAdmin ? "grid-cols-3" : "grid-cols-2";

  const validTabKeys = tabList.map((t) => t.key);
  // Fallback: Board for an admin, Schedule for a technician (Board is
  // owner-only), for a tabless or not-allowed ?tab=.
  const tab = validTabKeys.includes(searchParams.get(TAB_KEY))
    ? searchParams.get(TAB_KEY)
    : validTabKeys[0];
  const setTab = (nextTab) => {
    const next = new URLSearchParams(searchParams);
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
  // Keeping the handler in render state lets the button
  // disable itself until the lazy-loaded DispatchPageV2 chunk finishes
  // mounting. Without this, a direct load of /admin/dispatch?tab=schedule
  // shows an immediately-clickable button whose clicks silently no-op
  // until the chunk resolves.
  const [protocolBarSlot, setProtocolBarSlot] = useState(null);
  const [openCreate, setOpenCreate] = useState(null);
  const setOpenCreateHandler = useCallback(handler => setOpenCreate(() => handler), []);

  const destination = isAdmin && adminDestination(searchParams);
  if (destination) return destination;

  return (
    <div
      className={`flex flex-col bg-surface-page max-w-[1300px] mx-auto ${SHELL_HEIGHT_CLASS[tab]}`}
    >
      <div className="shrink-0">
        <AdminCommandHeader hideSectionPicker
          title="Schedule"
          icon={CalendarDays}
          sections={tabList}
          activeKey={tab}
          onSectionChange={setTab}
          ariaLabel="Schedule section"
          navGridClassName={navGridClassName}
          beforeSections={tab === TABS.PROTOCOLS && (
            <div ref={setProtocolBarSlot} className="ui-command-top-slot pb-2.5 md:px-4 md:pb-3" />
          )}
          actions={[
            // Creating an appointment is office-only on the server; a
            // technician login never sees the button.
            ...(tab === TABS.SCHEDULE && isAdmin ? [{
                  label: "Add Appointment",
                  icon: CalendarPlus,
                  onClick: openCreate,
                  disabled: !openCreate,
                }] : []),
          ]}
        />{" "}
      </div>{" "}
      <div
        aria-label="Schedule content"
        className="flex-1 min-h-0 flex flex-col"
      >
        <Suspense
          fallback={
            <div className="text-14 text-ink-tertiary p-10 text-center">
              Loading schedule…
            </div>
          }
        >
          <DispatchTabContent
            tab={tab}
            searchParams={searchParams}
            protocolBarSlot={protocolBarSlot}
            handleOpenCloseout={handleOpenCloseout}
            setOpenCreateHandler={setOpenCreateHandler}
          />
        </Suspense>
      </div>{" "}
    </div>
  );
}
