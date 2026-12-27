// admin-ui-standard: v1
import { Suspense, useState, useEffect, useCallback, useLayoutEffect, useMemo, useRef } from "react";
import { Navigate, useOutletContext, useSearchParams } from "react-router-dom";
import useRenderedTabBeacon from "../../hooks/useRenderedTabBeacon";
import { lazyPanel } from "../../components/LazyPanel";
import StaffDocumentLibrary from "../../components/staffDocuments/Library";
import useStaffDocumentsAvailable from "../../hooks/useStaffDocumentsAvailable";
import PayrollSettings from "../../components/payroll/PayrollSettings";
import ProtocolAudit from "../../components/techRewards/ProtocolAudit";
import { ScoreboardPreview } from "../../components/techRewards/Scoreboard";
import usePayrollAvailable from "../../hooks/usePayrollAvailable";
import TechPayStubs from "../../components/payroll/TechPayStubs";
import useTechPayStubs from "../../hooks/useTechPayStubs";
import {
  Users,
} from "lucide-react";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import { AdminMobileActionSlot } from "../../components/admin/AdminMobileActionSlot";
import "./TimeTrackingPage.css";
import { cn } from "../../components/ui";
import { isErrorToastText, readStaffProfile } from "./staff/staffShared";
import { DashboardTab } from "./staff/DashboardTab";
import { EntriesTab } from "./staff/EntriesTab";
import { AnalyticsTab } from "./staff/AnalyticsTab";
import { TeamTab } from "./staff/TeamTab";
import { DocumentsTab } from "./staff/DocumentsTab";
import { ApprovalsTab } from "./staff/ApprovalsTab";
import { staffMondayET } from "../../lib/staffTimeDate";

// Its own chunk: a technician's Staff page never loads it.
const RecruitingPage = lazyPanel(() => import("./RecruitingPage"));

const STAFF_SECTIONS = [
  { key: "dashboard", label: "Dashboard" },
  { key: "approvals", label: "Timesheets" },
  { key: "entries", label: "Entries" },
  { key: "analytics", label: "Analytics" },
  { key: "team", label: "Roster" },
  { key: "documents", label: "Documents" },
  { key: "protocol-audit", label: "Audit" },
  { key: "payroll", label: "Runs" },
  { key: "payroll-employees", label: "Employees" },
  { key: "payroll-leave", label: "Leave" },
  { key: "payroll-share", label: "Share" },
  { key: "payroll-forms", label: "Forms" },
  { key: "pay-stubs", label: "Paystubs" },
  { key: "scoreboard-preview", label: "Rewards" },
  { key: "recruiting", label: "Recruiting" },
];

// Grouped by operational responsibility so Staff never nests "Team > Staff > Team > Team"
// and Pay / Rewards tabs live together instead of being split across Time and Team.
// Every existing ?tab= leaf key stays identical for deep links and bookmarks.
// The pages of Payroll, by ?tab= key. They are one component, so an open pay run or a half-typed form is
// still there after a look at another Pay tab. `payroll` is the key older links hold.
const PAYROLL_VIEWS = {
  payroll: "runs",
  "payroll-employees": "employees",
  "payroll-leave": "leave",
  "payroll-share": "share",
  "payroll-forms": "forms",
};
const TIMETRACKING_TAB_GROUPS = [
  { key: "dashboard", label: "Dashboard", tabs: ["dashboard"] },
  {
    key: "time",
    label: "Time",
    tabs: ["approvals", "entries", "analytics"],
  },
  {
    key: "roster",
    label: "Team",
    tabs: ["team", "documents"],
  },
  {
    key: "pay-rewards",
    label: "Pay",
    tabs: [...Object.keys(PAYROLL_VIEWS), "pay-stubs", "protocol-audit", "scoreboard-preview"],
  },
  { key: "recruiting", label: "Recruiting", tabs: ["recruiting"] },
];

const STAFF_LEAF_BY_KEY = Object.fromEntries(
  STAFF_SECTIONS.map((s) => [s.key, s]),
);

// Office-only leaves read routes a technician login cannot reach
// (docs/technician-reachable-routes.md), so a technician never sees them: its
// Staff page is Dashboard, its own pay stubs, the roster and staff documents.
const OFFICE_ONLY_STAFF_TABS = new Set([
  "entries",
  "approvals",
  "analytics",
  "recruiting",
  "protocol-audit",
  "scoreboard-preview",
]);

// With the document library off, only the office's uploaded files are left.
function technicianDocumentsTab(available) {
  if (available === null) return null;
  return available ? "documents" : "dashboard";
}

// Resolve the LEAF the page will actually render for a ?tab= deep link.
export function resolveStaffTab(rawTab, role, payrollAvailable = false, payStubsStatus = "off", documentsAvailable) {
  if (role !== "admin" && OFFICE_ONLY_STAFF_TABS.has(rawTab)) return "dashboard";
  if (rawTab === "documents" && role !== "admin") return technicianDocumentsTab(documentsAvailable);
  if (rawTab === "pay-stubs") {
    if (payStubsStatus === "ready") return rawTab;
    if (payStubsStatus === "loading") return null;
    return role === "admin" ? "approvals" : "dashboard";
  }
  if (PAYROLL_VIEWS[rawTab]) {
    if (role !== "admin" || payrollAvailable === false) return "team";
    return payrollAvailable === true ? rawTab : null;
  }
  return rawTab;
}

function openStaffLeaves(group, leafOpen, role) {
  return group.tabs.filter((key) => ((PAYROLL_VIEWS[key] ? leafOpen.payroll : leafOpen[key]) ?? true) && (role === "admin" || !OFFICE_ONLY_STAFF_TABS.has(key)));
}

const AVAILABILITY_WORDS = {
  ...Object.fromEntries(Object.keys(PAYROLL_VIEWS).map((key) => [key, "Checking payroll availability…"])),
  "pay-stubs": "Checking pay stub availability…",
  documents: "Checking document library…",
};

const LEGACY_TABS = new Set(["analytics", "team"]);
// The tabs drawn with the new admin parts, outside the legacy styles. Each takes what it needs of the same props.
const MODERN_TABS = {
  dashboard: DashboardTab,
  approvals: ApprovalsTab,
  entries: EntriesTab,
  "protocol-audit": ProtocolAudit,
  "scoreboard-preview": ScoreboardPreview,
  "pay-stubs": TechPayStubs,
  recruiting: RecruitingPage,
};

function DocumentsTabView({ available, office, showToast, mobileActionTarget }) {
  if (available === null) return <p role="status" className="m-0 text-ui-body text-ink-secondary">{AVAILABILITY_WORDS.documents}</p>;
  const uploads = office && <DocumentsTab showToast={showToast} mobileActionTarget={mobileActionTarget} />;
  return available ? <StaffDocumentLibrary manage={office} uploads={uploads} mobileActionTarget={mobileActionTarget} /> : uploads;
}

function LegacyTabContent({ tab, showToast, staffProfile, payrollGateOpen, setTab, mobileActionTarget }) {
  return (
    <>
      {tab === "analytics" && <AnalyticsTab />}
      {tab === "team" && (
        <TeamTab
          showToast={showToast}
          staffProfile={staffProfile}
          payrollAvailable={payrollGateOpen}
          onOpenPayroll={() => setTab("payroll-employees")}
          mobileActionTarget={mobileActionTarget}
        />
      )}
    </>
  );
}

// Payroll stays loaded, out of sight, while Audit, Rewards or Paystubs is open. It loads on the first visit.
function PayrollPages({ tab, group }) {
  const view = PAYROLL_VIEWS[tab];
  const [visited, setVisited] = useState(false);
  useEffect(() => {
    if (view) setVisited(true);
    else if (group !== "pay-rewards") setVisited(false);
  }, [view, group]);
  return (view || visited) ? <div hidden={!view}><PayrollSettings view={view || null} /></div> : null;
}

// Every section opens at its top, not where the one before it was scrolled to.
function useTopOfTab(tab) {
  const shown = useRef(tab);
  useLayoutEffect(() => {
    if (shown.current === tab) return;
    shown.current = tab;
    document.getElementById("admin-main")?.scrollTo?.({ top: 0, behavior: "instant" });
  }, [tab]);
}

// The message on screen, and the call that shows one: an error stays longer.
function useStaffToast() {
  const [toast, setToast] = useState(null);
  const toastTimerRef = useRef(null);
  const showToast = useCallback((m, opts = {}) => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    const message = String(m || "");
    const isError = typeof opts.error === "boolean" ? opts.error : isErrorToastText(message);
    setToast(message ? { message, isError } : null);
    if (message) {
      toastTimerRef.current = setTimeout(() => {
        setToast(null);
        toastTimerRef.current = null;
      }, isError ? 5000 : 3500);
    }
  }, []);
  useEffect(() => () => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
  }, []);
  return [toast, showToast];
}

// The page's one toast, clear of the phone tab bar (56 px plus the safe area). It never takes a tap.
function StaffToast({ toast }) {
  return (
    <div
      role="status"
      aria-live="polite"
      className={cn(
        "pointer-events-none fixed inset-x-4 bottom-[calc(68px+env(safe-area-inset-bottom))] z-[300] flex items-center gap-2 rounded-md border bg-surface-card px-4 py-2.5 text-ui-body text-ink-primary shadow-lg transition-all duration-300 md:inset-x-auto md:bottom-5 md:right-5",
        toast?.isError ? "border-alert-fg" : "border-zinc-200",
        toast ? "translate-y-0 opacity-100" : "translate-y-20 opacity-0",
      )}
    >
      {toast?.isError && <span className="font-bold text-alert-fg">Error</span>}
      <span>{toast?.message || ""}</span>
    </div>
  );
}

// Links already sent or saved still open the right screen.
const MOVED_TABS = new Map([
  ["scoreboard", () => "/admin/dispatch?tab=scoreboard"],
  ["timesheet", () => `/admin/timetracking?tab=approvals&weekStart=${staffMondayET(new Date())}`],
]);

export default function TimeTrackingPage() {
  const outletContext = useOutletContext();
  const staffProfile = useMemo(() => outletContext?.user || readStaffProfile(), [outletContext?.user]);
  const staffRole = staffProfile?.role || null;
  const controlledDocumentsAvailable = useStaffDocumentsAvailable();
  const payrollAvailable = usePayrollAvailable(staffRole === "admin");
  const payStubs = useTechPayStubs();
  const [searchParams, setSearchParams] = useSearchParams();
  const rawTab = STAFF_LEAF_BY_KEY[searchParams.get("tab")] ? searchParams.get("tab") : "dashboard";
  const payrollGateOpen = payrollAvailable === true && staffRole === "admin";
  const office = staffRole === "admin";
  const tab = resolveStaffTab(rawTab, staffRole, payrollAvailable, payStubs.status, controlledDocumentsAvailable);
  const ModernTab = MODERN_TABS[tab];
  useTopOfTab(tab);
  const leafOpen = { payroll: payrollGateOpen, "pay-stubs": payStubs.status === "ready", documents: office || controlledDocumentsAvailable === true };
  const visibleLeaves = (group) => openStaffLeaves(group, leafOpen, staffRole);
  const setTab = (value, weekStart = null) => {
    const next = new URLSearchParams(searchParams);
    next.set("tab", value);
    if (weekStart) next.set("weekStart", weekStart);
    else if (value !== "approvals") next.delete("weekStart");
    if (value !== "documents") { next.delete("document"); next.delete("version"); }
    if (value !== "recruiting") next.delete("stage");
    setSearchParams(next);
  };
  const activeGroup = TIMETRACKING_TAB_GROUPS.find((g) => g.tabs.includes(tab ?? rawTab)) || TIMETRACKING_TAB_GROUPS[0];
  useRenderedTabBeacon("/admin/timetracking", tab, [searchParams]);
  const [toast, showToast] = useStaffToast();
  const [mobileActionSlot, setMobileActionSlot] = useState(null);
  const groupSections = TIMETRACKING_TAB_GROUPS
    .filter((g) => visibleLeaves(g).length > 0)
    .map((g) => ({ key: g.key, label: g.label }));
  const secondaryLeaves = visibleLeaves(activeGroup);

  const movedTo = MOVED_TABS.get(searchParams.get("tab"));
  if (movedTo) return <Navigate to={movedTo()} replace />;
  return (
    <div className="staff-foundation mx-auto max-w-[1500px]">
      <AdminMobileActionSlot slotRef={setMobileActionSlot} />
      <AdminCommandHeader swipe
        title="Staff"
        icon={Users}
        sections={groupSections}
        activeKey={activeGroup.key}
        onSectionChange={(key) => {
          const g = TIMETRACKING_TAB_GROUPS.find((x) => x.key === key);
          if (g && visibleLeaves(g).length) setTab(visibleLeaves(g)[0]);
        }}
        ariaLabel="Staff section"
        navGridClassName="grid-cols-2 md:grid-cols-4 xl:grid-cols-4"
        secondarySections={secondaryLeaves.length > 1 ? secondaryLeaves.map((key) => STAFF_LEAF_BY_KEY[key]) : []}
        secondaryActiveKey={tab}
        onSecondaryChange={setTab}
        secondaryAriaLabel="Staff sub-section"
      />
      {LEGACY_TABS.has(tab) && (
        <LegacyTabContent
          tab={tab}
          showToast={showToast}
          staffProfile={staffProfile}
          payrollGateOpen={payrollGateOpen}
          setTab={setTab}
          mobileActionTarget={mobileActionSlot}
        />
      )}
      {tab === "documents" && (
        <DocumentsTabView
          available={controlledDocumentsAvailable}
          office={office}
          showToast={showToast}
          mobileActionTarget={mobileActionSlot}
        />
      )}
      <PayrollPages tab={tab} group={activeGroup.key} />
      {ModernTab && <Suspense fallback={<p role="status" className="m-0 text-ui-body text-ink-secondary">Loading…</p>}><ModernTab showToast={showToast} onOpenApprovals={(w) => setTab("approvals", w)} stubs={payStubs} weekStartParam={searchParams.get("weekStart")} mobileActionTarget={mobileActionSlot} /></Suspense>}
      {tab === null && <p role="status" className="m-0 text-ui-body text-ink-secondary">{AVAILABILITY_WORDS[rawTab] || "Checking availability…"}</p>}
      <StaffToast toast={toast} />
    </div>
  );
}
