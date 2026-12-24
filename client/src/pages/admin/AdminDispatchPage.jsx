// admin-ui-standard: v1
/**
 * <AdminDispatchPage>— top-level dispatcher surface at /admin/dispatch.
 * Dispatch workspaces, rendered as one centered pill:
 *   - "Board"        — phase 2 dispatch board (map + roster)
 *   - "Schedule"     — DispatchPageV2's schedule grid
 *   - "Truck"        — what each truck needs today
 *   - "Protocols"    — Service SOP library
 *   - "Gate codes"   — neighborhood gate code directory (owner-only)
 * Auto-Dispatch runs in the background; old diagnostic links still redirect.
 *
 * The URL selects the workspace. Admins default to Board and technicians to Schedule.
 *
 * The legacy /admin/schedule route still works (App.jsx redirect) so
 * existing bookmarks land on the Schedule tab.
 *
 * Tier 1 V2 styling.
 */
import React, {
  Suspense,
  useRef,
  useState,
  useCallback,
} from "react";
import { lazyPanel } from "../../components/LazyPanel";
import { useOutletContext, useSearchParams } from "react-router-dom";
import {
  CalendarDays,
  CalendarPlus,
} from "lucide-react";
import { MobileActionScope } from "../../components/admin/AdminMobileActionSlot";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import useRenderedTabBeacon from "../../hooks/useRenderedTabBeacon";
import useTechScoreboardAvailability from "../../hooks/useTechScoreboardAvailability";
import { getAdminUser } from "../../lib/adminAuth";
import { useTechNavigationLock } from "../../components/tech/TechNavigationLock";
import AdminTabRedirect from "../../components/admin/AdminTabRedirect";
import FillOpenHoursPanel from "../../components/admin/FillOpenHoursPanel";

const DispatchBoardPage = lazyPanel(() => import("./DispatchBoardPage"));
const ProtocolGlancePanel = lazyPanel(() => import("../../components/protocols/ProtocolGlancePanel"));
const SopStepReports = lazyPanel(() => import("../../components/protocols/SopStepReports"));
const PestPhotoLibrary = lazyPanel(() => import("../../components/protocols/PestPhotoLibrary"));
const ReportArchivePanel = lazyPanel(() => import("./ReportArchivePanel"));
const Scoreboard = lazyPanel(() => import("../../components/techRewards/Scoreboard"));
const FieldResourcesPanel = lazyPanel(() => import("./FieldResourcesPanel"));
const FieldNotices = lazyPanel(() => import("./FieldNotices"));
const AlertCards = lazyPanel(() => import("./FieldNotices").then((m) => ({ default: m.AlertCards })));
const DispatchPageV2 = lazyPanel(() => import("./DispatchPageV2"));
const TruckPage = lazyPanel(() => import("./TruckPage"));
const NeighborhoodGateCodesPage = lazyPanel(() => import("./NeighborhoodGateCodesPage"));

const ScheduleFollowUps = lazyPanel(() => import("./DispatchPageV2").then((m) => ({ default: m.ScheduleFollowUps })));

const TAB_KEY = "tab";
const TABS = {
  BOARD: "board",
  SCHEDULE: "schedule",
  TRUCK: "truck",
  PROTOCOLS: "protocols",
  GATE_CODES: "gate-codes",
  REPORTS: "reports",
  SCOREBOARD: "scoreboard",
  RESOURCES: "resources",
};
const TAB_LIST = [
  // Board (GET /admin/dispatch/board) is a requireAdmin route: an owner-only
  // tab too (codex #5683 r1).
  { key: TABS.BOARD, label: "Board", adminOnly: true },
  { key: TABS.SCHEDULE, label: "Schedule" },
  // What each truck needs today: a technician sees their own, the office every one (owner 2026-12-24).
  { key: TABS.TRUCK, label: "Truck" },
  { key: TABS.PROTOCOLS, label: "Protocols" },
  // The gate code directory (GET /admin/neighborhood-access) is requireAdmin.
  { key: TABS.GATE_CODES, label: "Gates", adminOnly: true },
  // Past service reports for every customer, for admins and technicians (owner 2026-12-20).
  { key: TABS.REPORTS, label: "Reports" },
  // Scoreboard left the phone header, and Resources replaces the field More page (owner 2026-12-21).
  { key: TABS.SCOREBOARD, label: "Scoreboard" },
  { key: TABS.RESOURCES, label: "Resources" },
  // Retired view-only report tabs (Matching/Booking 2026-10-31, Insights
  // 2026-11-02, Scores/Capacity/Scorecard 2026-12-19 consolidation): old
  // ?tab= links fall back cleanly to Board (admin) or Schedule (technician).
];
const SHELL_HEIGHT_CLASS = {
  [TABS.BOARD]: "h-full min-h-0",
  [TABS.SCHEDULE]: "min-h-full",
  [TABS.TRUCK]: "min-h-full",
  [TABS.PROTOCOLS]: "min-h-full",
  [TABS.GATE_CODES]: "min-h-full",
  [TABS.REPORTS]: "min-h-full",
  [TABS.SCOREBOARD]: "min-h-full",
  [TABS.RESOURCES]: "min-h-full",
};

const PLAIN_PANELS = {
  [TABS.REPORTS]: ReportArchivePanel,
  [TABS.SCOREBOARD]: Scoreboard,
  [TABS.RESOURCES]: FieldResourcesPanel,
};

function DispatchTabContent({ calendarRef, onToday, tab, checking, searchParams, handleOpenCloseout, setOpenCreateHandler, renderHeader, isAdmin }) {
  // Gate codes draws the Schedule header itself, with its own views as the second row.
  if (tab === TABS.GATE_CODES) return <NeighborhoodGateCodesPage renderHubHeader={renderHeader} />;
  // So does Truck, with Ready and Stops as its second row on a phone.
  if (tab === TABS.TRUCK) return <TruckPage renderHubHeader={renderHeader} />;
  if (tab === TABS.BOARD) return <DispatchBoardPage onOpenCloseout={handleOpenCloseout} />;
  if (tab === TABS.PROTOCOLS) {
    return (
      <div className="p-3 sm:p-4">
        {isAdmin && <SopStepReports />}
        <ProtocolGlancePanel searchParams={searchParams} />
        {isAdmin && <PestPhotoLibrary />}
      </div>
    );
  }
  if (checking) return <p role="status" className="p-4 text-14">Loading scoreboard…</p>;
  const Panel = PLAIN_PANELS[tab];
  if (Panel) return <div className="p-3 sm:p-4"><Panel /></div>;
  return (
    <DispatchPageV2
      activeTab="board"
      calendarRef={calendarRef}
      setOpenCreateHandler={setOpenCreateHandler}
      onToday={onToday}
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

// Above Schedule: an admin fills open hours, and a technician sees their time clock, their score and what waits on them, one line each.
// Loaded only when a tapped phone alert asks for the cards.
function AdminAlertCards({ onVisitMoved }) {
  const [params] = useSearchParams();
  const asked = params.get("notices") === "1";
  const [shown, setShown] = useState(asked);
  if (asked && !shown) setShown(true);
  return shown && <Suspense fallback={null}><AlertCards onVisitMoved={onVisitMoved} /></Suspense>;
}

function AboveTab({ role, tab, ...field }) {
  if (tab !== TABS.SCHEDULE) return null;
  if (role === "admin") return <><AdminAlertCards onVisitMoved={field.onVisitMoved} /><FillOpenHoursPanel /></>;
  if (role !== "technician") return null;
  return <Suspense fallback={null}><FieldNotices {...field} /></Suspense>;
}

// The tabs this login sees and the one that is open.
function useScheduleTabs(isAdmin, searchParams) {
  const scoreboard = useTechScoreboardAvailability();
  const tabList = TAB_LIST.filter((t) => (isAdmin || !t.adminOnly)
    && (t.key !== TABS.SCOREBOARD || ["ready", "loading"].includes(scoreboard.status)));

  // The scoreboard tab stays while its check runs; the fallback is Board for an admin, Schedule for a technician.
  const tab = tabList.find((item) => item.key === searchParams.get(TAB_KEY))?.key ?? tabList[0].key;
  const hasScoreboard = tabList.some(({ key }) => key === TABS.SCOREBOARD);
  return { tabList, tab, hasScoreboard, checking: tab === TABS.SCOREBOARD && scoreboard.status === "loading" };
}

// Today's visits, for the time clock above the route. A failed read keeps what is known, and so
// does one that began (`readAt`) before the newest update: it would undo a stop just started or finished.
function useTodaysVisits() {
  const [today, setToday] = useState(undefined);
  const newest = useRef(0);
  const onToday = useCallback((services, readAt = Date.now()) => {
    if (readAt < newest.current) return;
    if (services) newest.current = Date.now();
    setToday((known) => services || known || []);
  }, []);
  return [today, onToday];
}

export default function AdminDispatchPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const verifiedRole = useOutletContext()?.user?.role || getAdminUser()?.role;
  const isAdmin = verifiedRole === "admin";
  const { tabList, tab, hasScoreboard, checking } = useScheduleTabs(isAdmin, searchParams);
  const calendarRef = useRef(null);
  const fieldBusy = Boolean(useTechNavigationLock()?.navigationBusy);
  const [visitMoves, setVisitMoves] = useState(0);
  const [today, onToday] = useTodaysVisits();
  const setTab = (nextTab) => {
    // A reply being sent from FieldNotices holds the section, as the shell holds its own links.
    if (nextTab === tab || fieldBusy) return;
    const next = new URLSearchParams(searchParams);
    // Only the original Schedule link can launch a visit or booking action. `view` and `tech` belong to one tab.
    for (const key of ["customer", "book", "chooseTime", "windowStart", "propertyId", "techId",
      "appointment", "moveVisit", "completeService", "completeSheet", "onSiteMinutes", "neighborhood", "tech", "view"]) next.delete(key);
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
  const [openCreate, setOpenCreate] = useState(null);
  const setOpenCreateHandler = useCallback(handler => setOpenCreate(() => handler), []);

  const destination = isAdmin && adminDestination(searchParams);
  if (destination) return destination;

  const renderHeader = (gateCodes = {}) => (
    <div className="shrink-0">
      <AdminCommandHeader
        title="Schedule" icon={CalendarDays}
        sections={tabList}
        activeKey={tab} onSectionChange={setTab}
        ariaLabel="Schedule section"
        navGridClassName={isAdmin ? "grid-cols-8" : "grid-cols-6"}
        {...gateCodes}
        // Creating an appointment is office-only on the server; a technician adds a reminder here instead.
        actions={gateCodes.actions || (tab === TABS.SCHEDULE
          ? [{ label: isAdmin ? "Add Appointment" : "Add Reminder", icon: CalendarPlus, onClick: openCreate, disabled: !openCreate }]
          : [])}
      />{" "}
    </div>
  );
  const ownsHeader = ![TABS.GATE_CODES, TABS.TRUCK].includes(tab);

  return (
    <div
      className={`flex flex-col bg-surface-page max-w-[1300px] mx-auto ${SHELL_HEIGHT_CLASS[tab]}`}
    ><MobileActionScope>
      {ownsHeader && renderHeader()}{" "}
      <AboveTab hasScoreboard={hasScoreboard} role={verifiedRole} tab={tab} today={today} onToday={onToday} onVisitMoved={() => setVisitMoves((n) => n + 1)} />
      <div
        aria-label="Schedule content"
        className="flex-1 min-h-0 flex flex-col"
      >
        <Suspense
          fallback={(
            <>
              {!ownsHeader && renderHeader()}
              <div className="text-14 text-ink-tertiary p-10 text-center">Loading schedule…</div>
            </>
          )}
        >
          <DispatchTabContent
            key={visitMoves}
            calendarRef={calendarRef} onToday={onToday}
            tab={tab}
            checking={checking}
            searchParams={searchParams}
            handleOpenCloseout={handleOpenCloseout}
            setOpenCreateHandler={setOpenCreateHandler}
            renderHeader={renderHeader}
            isAdmin={isAdmin}
          />
        </Suspense>
      </div>{" "}
    </MobileActionScope></div>
  );
}
