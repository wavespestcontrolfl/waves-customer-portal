// admin-ui-standard: v1
/**
 * <AdminDispatchPage>— top-level dispatcher surface at /admin/dispatch.
 * Dispatch workspaces, rendered as one centered pill:
 *   - "Board"        — today's roster and map (owner-only)
 *   - "Schedule"     — DispatchPageV2's schedule grid
 *   - "Follow-ups"   — what the office still has to settle, with how many (owner-only)
 *   - "Truck"        — what each truck needs today
 *   - "Program"      — what goes down, by service and month
 *   - "SOPs"         — every service's SOP, by All, Lawn, Tree & Shrub and Pest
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
import { VisitScreens } from "../../components/ProductWarnings";
import { lazyPanel } from "../../components/LazyPanel";
import { Navigate, useOutletContext, useSearchParams } from "react-router-dom";
import {
  CalendarDays,
  Plus,
} from "lucide-react";
import { MobileActionScope } from "../../components/admin/AdminMobileActionSlot";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import PageSwipe from "../../components/admin/PageSwipe";
import { UiSurface } from "../../components/ui";
import KeptRoom from "../../components/KeptRoom";
import useRenderedTabBeacon from "../../hooks/useRenderedTabBeacon";
import useTechScoreboardAvailability from "../../hooks/useTechScoreboardAvailability";
import { getAdminUser } from "../../lib/adminAuth";
import fastCompleteOperatorOf from "../../lib/fastCompleteOperator";
import { useTechNavigationLock } from "../../components/tech/TechNavigationLock";
import AdminTabRedirect from "../../components/admin/AdminTabRedirect";
import { SOP_LINK_PARAMS } from "../../components/protocols/sopGroups";
import useFollowUps from "./followUps/useFollowUps";
import useReadyOrders from "./truck/useReadyOrders";

const DispatchBoardPage = lazyPanel(() => import("./DispatchBoardPage"));
const ReportArchivePanel = lazyPanel(() => import("./ReportArchivePanel"));
const FieldNotices = lazyPanel(() => import("./FieldNotices"));
const AlertCards = lazyPanel(() => import("./FieldNotices").then((m) => ({ default: m.AlertCards })));
const DispatchPageV2 = lazyPanel(() => import("./DispatchPageV2"));
const TruckPage = lazyPanel(() => import("./TruckPage"));
const ProgramPage = lazyPanel(() => import("./ProgramPage"));
const SopsPage = lazyPanel(() => import("./SopsPage"));
const NeighborhoodGateCodesPage = lazyPanel(() => import("./NeighborhoodGateCodesPage"));
const ScoreboardPage = lazyPanel(() => import("./ScoreboardPage"));
const FollowUpsPage = lazyPanel(() => import("./FollowUpsPage"));

const TAB_KEY = "tab";
const TABS = {
  BOARD: "board",
  SCHEDULE: "schedule",
  TRUCK: "truck",
  PROGRAM: "program",
  PROTOCOLS: "protocols",
  GATE_CODES: "gate-codes",
  REPORTS: "reports",
  FOLLOW_UPS: "follow-ups",
  SCOREBOARD: "scoreboard",
};
const TAB_LIST = [
  // Board (GET /admin/dispatch/board) is a requireAdmin route: an owner-only
  // tab too (codex #5683 r1).
  { key: TABS.BOARD, label: "Board", adminOnly: true },
  { key: TABS.SCHEDULE, label: "Schedule" },
  // The office's lists (owner 2026-12-26), or a technician's own visits (owner 2026-12-27).
  { key: TABS.FOLLOW_UPS, label: "Follow-ups" },
  // What each truck needs today: a technician sees their own, the office every one (owner 2026-12-24).
  { key: TABS.TRUCK, label: "Truck" },
  // What goes down, by service and month, for a call or a stop (owner 2026-12-29).
  { key: TABS.PROGRAM, label: "Program" },
  { key: TABS.PROTOCOLS, label: "SOPs" },
  // The office sees every neighborhood, a technician the ones on their own route now (owner 2026-12-27).
  { key: TABS.GATE_CODES, label: "Gates" },
  // Past service reports for every customer, for admins and technicians (owner 2026-12-20).
  { key: TABS.REPORTS, label: "Reports" },
  // Scoreboard left the phone header (owner 2026-12-21).
  { key: TABS.SCOREBOARD, label: "Scoreboard" },
  // Retired view-only report tabs (Matching/Booking 2026-10-31, Insights
  // 2026-11-02, Scores/Capacity/Scorecard 2026-12-19 consolidation): old
  // ?tab= links fall back cleanly to Board (admin) or Schedule (technician).
];

// These draw the Schedule header themselves, with their own views as its second row.
const HUB_PAGES = {
  [TABS.BOARD]: DispatchBoardPage,
  [TABS.GATE_CODES]: NeighborhoodGateCodesPage,
  [TABS.TRUCK]: TruckPage,
  [TABS.PROGRAM]: ProgramPage,
  [TABS.PROTOCOLS]: SopsPage,
  [TABS.SCOREBOARD]: ScoreboardPage,
};

function DispatchTabContent({ calendarRef, onToday, tab, followUps, readyOrders, setOpenCreateHandler, renderHeader, isAdmin }) {
  const HubPage = HUB_PAGES[tab];
  if (HubPage) return <HubPage renderHubHeader={renderHeader} isAdmin={isAdmin} onPickedUp={readyOrders.refresh} />;
  if (tab === TABS.FOLLOW_UPS) return <FollowUpsPage followUps={followUps} />;
  if (tab === TABS.REPORTS) return <UiSurface density="comfortable" className="min-h-full text-14 text-zinc-900 pb-36 md:pb-6"><ReportArchivePanel /></UiSurface>;
  return (
    <VisitScreens>
    <DispatchPageV2
      calendarRef={calendarRef}
      setOpenCreateHandler={setOpenCreateHandler}
      onToday={onToday}
      onCloseoutPutAway={followUps.refresh}
    />
    </VisitScreens>
  );
}

// Where a saved link to a page that moved goes. The last one is the office's.
function movedTo(params, isAdmin) {
  const tab = params.get(TAB_KEY);
  if (tab === "resources") return <AdminTabRedirect to="/admin/dispatch" tab={TABS.PROTOCOLS} />;
  if (isAdmin && tab === "automation") return <AdminTabRedirect to="/admin/agents" tab="dispatch" />;
  // Follow-ups was a view of Schedule until 2026-12-26. Notifications already sent still link to it there.
  const oldView = ["follow-ups", "on-hold"].includes(params.get("view")) && [null, TABS.SCHEDULE].includes(tab);
  if (oldView) return <Navigate to={`/admin/dispatch?${TAB_KEY}=${TABS.FOLLOW_UPS}`} replace />;
  return null;
}

// Only the original Schedule link can launch a visit or booking action. `view`, `tech` and a link to one SOP belong to one tab.
function withoutLink(params) {
  const next = new URLSearchParams(params);
  for (const key of ["customer", "book", "chooseTime", "windowStart", "propertyId", "techId",
    "appointment", "moveVisit", "completeService", "savedCloseout", "completeSheet", "onSiteMinutes", "neighborhood", "tech", ...SOP_LINK_PARAMS]) next.delete(key);
  return next;
}

// The header of every Schedule tab. Creating an appointment is office-only on the server; a technician adds a reminder here instead.
function ScheduleHeader({ isAdmin, activeKey, openCreate, actions, ...own }) {
  const makes = isAdmin ? "Appointment" : "Reminder";
  const create = { label: makes, "aria-label": `Add ${makes}`, icon: Plus, onClick: openCreate, disabled: !openCreate };
  return (
    <div className="shrink-0">
      <AdminCommandHeader swipe title="Schedule" icon={CalendarDays} activeKey={activeKey} ariaLabel="Schedule section"
        navGridClassName={isAdmin ? "grid-cols-9" : "grid-cols-8"} {...own}
        actions={actions || (activeKey === TABS.SCHEDULE ? [create] : [])} />{" "}
    </div>
  );
}

// Loaded only when a tapped phone alert asks for the cards.
function AdminAlertCards({ onVisitMoved }) {
  const [params] = useSearchParams();
  const asked = params.get("notices") === "1";
  const [shown, setShown] = useState(asked);
  if (asked && !shown) setShown(true);
  return shown && <Suspense fallback={null}><AlertCards onVisitMoved={onVisitMoved} /></Suspense>;
}

// Above Schedule: an admin sees the cards a phone alert opened, and a technician sees their time clock and what waits on them, one line each.
function AboveTab({ role, tab, ...field }) {
  if (tab !== TABS.SCHEDULE) return null;
  if (role === "admin") return <AdminAlertCards onVisitMoved={field.onVisitMoved} />;
  if (role !== "technician") return null;
  // What waits for them is counted from today's visits: until those are read, its room is held.
  return (
    <KeptRoom id="schedule|field" waiting={field.today === undefined}>
      <Suspense fallback={null}><FieldNotices {...field} /></Suspense>
    </KeptRoom>
  );
}

// The tabs this login sees and the one that is open.
function useScheduleTabs(isAdmin, searchParams) {
  const scoreboard = useTechScoreboardAvailability();
  const tabList = TAB_LIST.filter((t) => (isAdmin || !t.adminOnly)
    && (t.key !== TABS.SCOREBOARD || ["ready", "loading"].includes(scoreboard.status)));

  // The scoreboard tab stays while its check runs; the fallback is Board for an admin, Schedule for a technician.
  const tab = tabList.find((item) => item.key === searchParams.get(TAB_KEY))?.key ?? tabList[0].key;
  return { tabList, tab };
}

// How many follow-ups there are and how many orders are ready to pick up, on their tabs. None says nothing.
const withCounts = (tabs, counts) => tabs.map((item) => (
  counts[item.key] ? { ...item, label: <>{item.label} <span className="u-nums">{counts[item.key]}</span></> } : item
));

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
  const outlet = useOutletContext();
  const verifiedRole = outlet?.user?.role || getAdminUser()?.role;
  const isAdmin = verifiedRole === "admin";
  const { tabList, tab } = useScheduleTabs(isAdmin, searchParams);
  const followUps = useFollowUps({ enabled: isAdmin, own: verifiedRole === "technician", operatorId: fastCompleteOperatorOf(outlet), open: tab === TABS.FOLLOW_UPS });
  const readyOrders = useReadyOrders({ open: tab === TABS.TRUCK });
  const calendarRef = useRef(null);
  const fieldBusy = Boolean(useTechNavigationLock()?.navigationBusy);
  const [visitMoves, setVisitMoves] = useState(0);
  const [today, onToday] = useTodaysVisits();
  const setTab = (nextTab) => {
    // A reply being sent from FieldNotices holds the section, as the shell holds its own links.
    if (nextTab === tab || fieldBusy) return;
    const next = withoutLink(searchParams);
    next.set(TAB_KEY, nextTab);
    setSearchParams(next, { replace: true });
  };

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

  const destination = movedTo(searchParams, isAdmin);
  if (destination) return destination;

  const renderHeader = (own) => (
    <ScheduleHeader isAdmin={isAdmin} sections={withCounts(tabList, { [TABS.FOLLOW_UPS]: followUps.count, [TABS.TRUCK]: readyOrders.count })} activeKey={tab} onSectionChange={setTab} openCreate={openCreate} {...own} />
  );
  const ownsHeader = !HUB_PAGES[tab];

  return (
    <PageSwipe sections={tabList.map((item) => item.key)} active={tab} onSelect={setTab} disabled={fieldBusy}
      className="flex flex-col max-w-[1300px] mx-auto min-h-full"
    ><MobileActionScope>
      {ownsHeader && renderHeader()}{" "}
      <AboveTab role={verifiedRole} tab={tab} today={today} onToday={onToday} onVisitMoved={() => setVisitMoves((n) => n + 1)} />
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
            tab={tab} followUps={followUps} readyOrders={readyOrders}
            setOpenCreateHandler={setOpenCreateHandler}
            renderHeader={renderHeader}
            isAdmin={isAdmin}
          />
        </Suspense>
      </div>{" "}
    </MobileActionScope></PageSwipe>
  );
}
