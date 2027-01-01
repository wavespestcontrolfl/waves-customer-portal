import KeptRoom from "../../components/KeptRoom";
import useKeptRead from "../../hooks/useKeptRead";
import { HoldUntilFresh, PhoneListLoading } from "../../hooks/usePhoneListReturn";
import { Button, Field, Select, Badge, Card, ActionFeedback, Table, THead, TBody, TR, TH, TD, Input, SwitchRow, cn, useConfirmDialog } from "../../components/ui";
import { Fragment, useState, useEffect, useCallback, useMemo, useRef } from "react";
import { ChevronRight, Truck, Wrench, Droplets, Cog, RotateCw, Syringe, Leaf, ShieldCheck } from "lucide-react";
import EquipmentPicture from "../../components/EquipmentPicture";
import { StaffChatPhotos } from "../../components/admin/StaffChat";
import { CompactStatSummary } from "../../components/admin/CompactStatSummary";
import { etDateString, formatETDate, formatETDateOnly } from "../../lib/timezone";
import MaintenanceScheduleForm, { useRecordSave } from "./MaintenanceScheduleForm";
import EquipmentListFilters, { matchesEquipmentSearch } from "./EquipmentListFilters";
// admin-ui-standard: v1
import ChartsTab from "../../components/dashboard/ChartsTab";
import { equipmentSlides } from "./equipment-slides";
import { swipeHold } from "../../components/admin/PageSwipe";
import { requestReason } from "../../lib/requestReason";
const API = import.meta.env.VITE_API_URL || "/api";
// Alert severity → shared Badge tone. Critical and high are genuine alerts
// (alert tone); medium stays prominent (strong); low is informational (neutral).
const SEVERITY_TONES = {
  critical: "alert",
  high: "alert",
  medium: "strong",
  low: "neutral"
};

function af(path, opts = {}) {
  return fetch(`${API}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json"
    },
    ...opts
  }).then(async r => {
    if (!r.ok) {
      // A refusal says what happened (the alert already closed, reload): show it.
      const body = await r.json().catch(() => ({}));
      throw Object.assign(new Error(requestReason(body?.error, r.status, opts.method)), { status: r.status });
    }
    return r.json();
  });
}
const fmt = n => n != null ? "$" + Number(n).toLocaleString(undefined, {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2
}) : "--";
const fmtN = n => n != null ? Number(n).toLocaleString() : "--";
const CAT_ICONS = {
  vehicle: Truck,
  sprayer: Droplets,
  pump: Cog,
  reel: RotateCw,
  injection: Syringe,
  mower: Leaf,
  trailer: Truck,
  tool: Wrench,
  safety: ShieldCheck,
  other: Wrench
};
function EquipmentCategoryIcon({
  category,
  size = 16
}) {
  const Icon = CAT_ICONS[category] || Wrench;
  return <Icon size={size} role="img" aria-label={category || "equipment"} className="inline-block shrink-0 align-middle" />;
}
const FLEET_SEARCH_FIELDS = ["name", "make", "model", "asset_tag", "serial_number", "license_plate", "category", "status"];
// A stored value as words: "in_service" reads "In service".
const plainWords = value => String(value).replace(/_/g, " ").replace(/^./, c => c.toUpperCase());

// ═══════════════════════════════════════════════════════════════════
// MAIN COMPONENT
// ═══════════════════════════════════════════════════════════════════
// ═══════════════════════════════════════════════════════════════════
// MAIN COMPONENT
// ═══════════════════════════════════════════════════════════════════
// A truck-check alert (server/services/truck-kit.js) resolves with an outcome:
// Lost and Retired also set the item's status on the server; Found, Repaired
// and Replaced only close the alert. Every other alert keeps Dismiss.
const TOOL_ALERT_OUTCOMES = {
  tool_missing: [{
    label: "Found",
    outcome: "found"
  }, {
    label: "Replaced",
    outcome: "replaced"
  }, {
    label: "Lost",
    outcome: "lost",
    sets: "lost"
  }],
  tool_damaged: [{
    label: "Repaired",
    outcome: "repaired"
  }, {
    label: "Replaced",
    outcome: "replaced"
  }, {
    label: "Retired",
    outcome: "retired",
    sets: "retired"
  }]
};
// The truck's own parts (server/services/truck-check-extras.js) are fixed.
for (const type of ["truck_tires", "truck_lights", "truck_leaks", "truck_warning_lights"]) TOOL_ALERT_OUTCOMES[type] = [{ label: "Fixed", outcome: "repaired" }];
const DISMISS_ONLY = [{
  label: "Dismiss",
  outcome: null
}];
function FleetLoadError({
  loaded,
  error,
  onRetry
}) {
  return <ActionFeedback error onRetry={onRetry} className="mb-4">
      {loaded ? "Could not refresh fleet: " : "Could not load fleet: "}
      {error}
      {loaded && ". Showing previously loaded data."}
    </ActionFeedback>;
}
const ANY_WIDTH = { anyWidth: true };
const NO_FLEET = { equipment: [], overview: null, alerts: [] };
async function readFleet() {
  const [eqRes, ovRes, alRes] = await Promise.all([af("/admin/equipment-maintenance"), af("/admin/equipment-maintenance/analytics/overview"), af("/admin/equipment-maintenance/alerts?status=new")]);
  return { equipment: eqRes.equipment || [], overview: ovRes, alerts: alRes.alerts || [] };
}
function useFleet() {
  const read = useKeptRead("equipment:fleet", readFleet, ANY_WIDTH);
  return { ...read, ...(read.value || NO_FLEET), loaded: Boolean(read.value), error: read.error?.message };
}

export default function EquipmentMaintenancePage({
  initialTab: tab = "fleet",
  // A technician reads the fleet; resolving alerts, recording maintenance and
  // logging mileage are owner-only writes (staff allow-list, 2026-10-02).
  // Read-only is the technician view, which also carries no money: no cost,
  // spend, fuel or IRS figures and no mileage log (owner 2026-10-03 and
  // 2026-11-04; the server strips the same fields).
  readOnly = false
}) {
  const actionRef = useRef(false);
  const [actionError, setActionError] = useState("");
  const [pendingAction, setPendingAction] = useState("");
  const [toast, setToast] = useState("");
  const toastTimer = useRef(null);
  // A newer toast restarts the countdown: the older timer must not close it early.
  const showToast = m => {
    setToast(m);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(""), 3500);
  };

  // Fleet state
  const { equipment, overview, alerts, known: fleetKnown, loaded: fleetLoaded, error: fleetError, change: changeFleet, reread: loadFleet } = useFleet();
  const [filterCat, setFilterCat] = useState("");
  const [filterStatus, setFilterStatus] = useState("");
  const [sortBy, setSortBy] = useState("name");
  const [search, setSearch] = useState("");
  const [expandedId, setExpandedId] = useState(null);

  // Analytics state
  const [costs, setCosts] = useState([]);
  const [mileageSummary, setMileageSummary] = useState(null);
  const [dueSchedules, setDueSchedules] = useState([]);
  const [analyticsError, setAnalyticsError] = useState("");
  const [analyticsLoading, setAnalyticsLoading] = useState(true);
  // A filter whose value left the list would hide every card behind "All ...": drop it.
  useEffect(() => {
    setFilterCat(f => equipment.some(e => e.category === f) ? f : "");
    setFilterStatus(f => equipment.some(e => e.status === f) ? f : "");
  }, [equipment]);
  const loadAnalytics = useCallback(async () => {
    setAnalyticsLoading(true);
    setAnalyticsError("");
    try {
      const [cRes, mRes, dRes] = await Promise.all([af("/admin/equipment-maintenance/analytics/costs"), af("/admin/equipment-maintenance/mileage/summary"), af("/admin/equipment-maintenance/schedules/due")]);
      setCosts(cRes.costs || []);
      setMileageSummary(mRes);
      setDueSchedules(dRes.schedules || []);
    } catch (e) {
      setAnalyticsError(e.message);
    }
    setAnalyticsLoading(false);
  }, []);
  useEffect(() => {
    if (tab === "analytics") loadAnalytics();
  }, [tab, loadAnalytics]);
  const filtered = useMemo(() => {
    let list = equipment.filter(e => matchesEquipmentSearch(e, search, FLEET_SEARCH_FIELDS));
    if (filterCat) list = list.filter(e => e.category === filterCat);
    if (filterStatus) list = list.filter(e => e.status === filterStatus);
    list.sort((a, b) => {
      if (sortBy === "name") return (a.name || "").localeCompare(b.name || "");
      if (sortBy === "cost") return (b.avg_maintenance_cost || 0) - (a.avg_maintenance_cost || 0);
      return 0;
    });
    return list;
  }, [equipment, search, filterCat, filterStatus, sortBy]);
  const categories = useMemo(() => [...new Set(equipment.map(e => e.category).filter(Boolean))].sort(), [equipment]);
  // Only the statuses on the loaded rows: the list never holds a retired, sold or lost item.
  const statuses = useMemo(() => [...new Set(equipment.map(e => e.status).filter(Boolean))].sort(), [equipment]);
  const dismissAlert = async (id, outcome = null) => {
    if (actionRef.current) return;
    actionRef.current = true;
    setActionError("");
    setPendingAction(`${id}:${outcome}`);
    try {
      try {
        await af(`/admin/equipment-maintenance/alerts/${id}`, {
          method: "PUT",
          body: JSON.stringify({
            status: "resolved",
            resolved_by: "admin",
            ...(outcome ? {
              outcome
            } : {})
          })
        });
        changeFleet(now => ({ ...now, alerts: now.alerts.filter(a => a.id !== id) }));
        showToast("Alert resolved");
        // Lost and Retired changed the item's status on the server: the
        // fleet list and counts must say so without a reload.
        if (outcome === "lost" || outcome === "retired") await loadFleet();
      } catch (e) {
        setActionError(`Error resolving alert: ${e.message}`);
      }
    } finally {
      actionRef.current = false;
      setPendingAction("");
    }
  };

  // ─── RENDER ─────────────────────────────────────────────────────
  return <div>
      {actionError && <ActionFeedback error className="mb-4">{actionError}</ActionFeedback>}
      {toast && <Card role="status" className="pointer-events-none fixed z-[300] right-4 bottom-[calc(80px+env(safe-area-inset-bottom))] sm:bottom-5 max-w-[calc(100vw-32px)] px-4 py-3">
          {toast}
        </Card>}
      {tab === "fleet" && fleetError && <FleetLoadError loaded={fleetLoaded} error={fleetError} onRetry={loadFleet} />}
      {tab === "analytics" && <>
        <div className="mb-4"><ChartsTab path="/admin/equipment-maintenance/charts" usual="6m" slides={equipmentSlides} /></div>
        {analyticsError && <ActionFeedback error onRetry={loadAnalytics} className="mb-4">
          Could not load costs and mileage: {analyticsError}
        </ActionFeedback>}
        </>}
      {tab === "fleet" && (!fleetError || fleetLoaded) && <FleetTab {...{
      loading: !fleetLoaded,
      held: !fleetKnown,
      overview,
      alerts,
      dismissAlert,
      resolvingAlert: pendingAction,
      readOnly,
      filtered,
      categories,
      statuses,
      search,
      setSearch,
      filterCat,
      setFilterCat,
      filterStatus,
      setFilterStatus,
      sortBy,
      setSortBy,
      expandedId,
      setExpandedId,
      showToast,
      loadFleet
    }} />}
      {tab === "analytics" && analyticsLoading && <div className="min-h-60 py-6 text-zinc-500">
          Loading costs and mileage…
        </div>}
      {tab === "analytics" && !analyticsLoading && !analyticsError && <AnalyticsTab {...{
      costs,
      mileageSummary,
      dueSchedules
    }} />}
    </div>;
}

// ═══════════════════════════════════════════════════════════════════
// FLEET OVERVIEW TAB
// ═══════════════════════════════════════════════════════════════════
// ═══════════════════════════════════════════════════════════════════
// FLEET OVERVIEW TAB
// ═══════════════════════════════════════════════════════════════════
// Open alerts. The text sits above its actions, so three buttons never
// squeeze it on a phone. Lost and Retired change the item's status on the
// server: both ask first. Only the pressed button shows busy.
// The job an alert is about: its stored title without the state in front and who checked the truck, which AlertNote says.
const alertJob = (alert) => alert.title.replace(/^(OVERDUE|DUE SOON|Follow-up Due): /, "").replace(/ \(truck check by .*\)$/, "").replace(" — ", ", ");

// Why it is overdue: the days since a date that has passed, and any mileage or hours limit. Otherwise the stored text.
function overdueNote(description) {
  const due = /Due date: (\d+)\/(\d+)\/(\d+)/.exec(description);
  const days = due ? Math.round((Date.parse(etDateString()) - Date.UTC(due[3], due[1] - 1, due[2])) / 86400000) : 0;
  const limits = description.match(/Due at [\d,.]+ (?:miles|hours)/g) || [];
  return [days > 0 && `${days} day${days === 1 ? "" : "s"} overdue`, ...limits].filter(Boolean).join(". ") || description;
}

function AlertNote({ alert }) {
  const text = alert.description || "";
  if (alert.alert_type === "maintenance_overdue") return <span className="block text-alert-fg">{overdueNote(text)}</span>;
  // The server writes this line itself when nobody left follow-up notes.
  const notes = text.startsWith("Follow-up inspection due for ") ? "" : text;
  return <span className="block text-ink-secondary">{[alert.alert_type === "follow_up_due" && "Follow-up due", notes].filter(Boolean).join(": ")}</span>;
}

function FleetAlerts({ alerts, onResolve, resolving, readOnly }) {
  // Every open alert must be reachable: a truck check can report more than
  // five tools, and each tool alert closes only from its own buttons.
  const [showAll, setShowAll] = useState(false);
  const [confirm, confirmDialog] = useConfirmDialog();
  if (alerts.length === 0) return null;
  const resolve = async (alert, { label, outcome, sets }) => {
    if (sets && !(await confirm(`Mark this item as ${sets}?\n${alert.title}`, { confirmLabel: label }))) return;
    onResolve(alert.id, outcome);
  };
  return <Card className="mb-3 p-4">
      {confirmDialog}
      <div className="mb-2 text-14 font-medium text-alert-fg">
        {alerts.length} need{alerts.length > 1 ? "" : "s"} work
      </div>
      {(showAll ? alerts : alerts.slice(0, 5)).map(a => <div key={a.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-zinc-200 py-2 last:border-b-0">
          <div className="min-w-0 flex-1 basis-60 text-14 text-ink-primary">
            {alertJob(a)}
            <AlertNote alert={a} />
            <StaffChatPhotos photos={a.photos} />
          </div>
          {!readOnly && <div className="flex shrink-0 flex-wrap gap-2">
              {(TOOL_ALERT_OUTCOMES[a.alert_type] || DISMISS_ONLY).map(option => <Button key={option.label} onClick={() => resolve(a, option)} disabled={!!resolving} loading={resolving === `${a.id}:${option.outcome}`} type="button" variant={option.outcome == null || option.sets ? "ghost" : "primary"} className="min-w-11">
                  {option.label}
                </Button>)}
            </div>}
        </div>)}
      {alerts.length > 5 && !showAll && <Button type="button" variant="ghost" className="mt-2" onClick={() => setShowAll(true)}>Load</Button>}
    </Card>;
}
function FleetTab({
  loading,
  held,
  overview,
  alerts,
  dismissAlert,
  resolvingAlert,
  readOnly,
  filtered,
  categories,
  statuses,
  search,
  setSearch,
  filterCat,
  setFilterCat,
  filterStatus,
  setFilterStatus,
  sortBy,
  setSortBy,
  expandedId,
  setExpandedId,
  showToast,
  loadFleet
}) {
  return <>
      <KeptRoom id="equipment|alerts" waiting={loading}>
        <HoldUntilFresh noted held={held}><FleetAlerts alerts={alerts} onResolve={dismissAlert} resolving={resolvingAlert} readOnly={readOnly} /></HoldUntilFresh>
      </KeptRoom>

      <EquipmentListFilters search={search} onSearch={setSearch} activeCount={[filterCat, filterStatus].filter(Boolean).length} onClear={() => { setFilterCat(""); setFilterStatus(""); }}>
        <Select aria-label="Category" value={filterCat} onChange={e => setFilterCat(e.target.value)} className="sm:!w-auto sm:min-w-[140px]">
          <option value="">All Categories</option>
          {categories.map(c => <option key={c} value={c}>{c}</option>)}
        </Select>
        <Select aria-label="Status" value={filterStatus} onChange={e => setFilterStatus(e.target.value)} className="sm:!w-auto sm:min-w-[130px]">
          <option value="">All Statuses</option>
          {statuses.map(st => <option key={st} value={st}>{plainWords(st)}</option>)}
        </Select>
        <Select aria-label="Sort by" value={sortBy} onChange={e => setSortBy(e.target.value)} className="sm:!w-auto sm:min-w-[130px]">
          <option value="name">Sort: Name</option>
          {!readOnly && <option value="cost">Sort: Cost</option>}
        </Select>
      </EquipmentListFilters>
      {loading ? <PhoneListLoading>Loading fleet…</PhoneListLoading> : <HoldUntilFresh held={held}>
      {filtered.length === 0 ? <Card className="p-6 text-ink-secondary">No equipment found</Card> : <Card className="overflow-hidden">
          <ul className="m-0 list-none p-0">
            {filtered.map(eq => <EquipmentRow key={eq.id} eq={eq} isExpanded={expandedId === eq.id} onToggle={() => setExpandedId(expandedId === eq.id ? null : eq.id)} showToast={showToast} loadFleet={loadFleet} readOnly={readOnly} />)}
          </ul>
        </Card>}
      {overview && <CompactStatSummary className="mt-4" items={[
        !readOnly && { label: "Maintenance this year", value: money(overview.ytd_maintenance_spend) },
        { label: "Miles this year", value: count(overview.ytd_total_miles) },
        !readOnly && { label: "Fuel this year", value: money(overview.ytd_fuel_cost) },
        !readOnly && { label: "IRS deduction this year", value: money(overview.ytd_irs_deduction) },
      ].filter(item => item && item.value)} />}
      </HoldUntilFresh>}
    </>;
}

function EquipmentFormButton({ open, onClick, disabled, children }) {
  return (
    <Button type="button" variant={open ? "ghost" : "primary"} onClick={onClick} disabled={disabled}>
      {open ? "Cancel" : children}
    </Button>
  );
}

// Reads `path` while `on`, once. A reply that lands after the row closed or after a newer read started is ignored.
function useRowRead(path, on) {
  const [state, setState] = useState({ value: null, error: null });
  const [turn, setTurn] = useState(0);
  const { value } = state;
  useEffect(() => {
    if (!on || value) return undefined;
    let stale = false;
    setState({ value: null, error: null });
    af(path).then(next => {
      if (!stale) setState({ value: next, error: null });
    }).catch(err => {
      if (!stale) setState({ value: null, error: err?.message || "Request failed" });
    });
    return () => {
      stale = true;
    };
  }, [path, on, value, turn]);
  const reload = () => {
    setState({ value: null, error: null });
    setTurn(n => n + 1);
  };
  return { ...state, reload };
}

const Heading = ({ children }) => <h3 className="mb-2 mt-5 text-14 font-medium text-ink-primary">{children}</h3>;
// Name and value lines. One with no value is left out.
function Facts({ items }) {
  const shown = items.filter(item => item && item[1]);
  if (!shown.length) return null;
  return <dl className="m-0 mt-4 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-14 md:grid-cols-[auto_1fr_auto_1fr]">
      {shown.map(([label, value]) => <Fragment key={label}>
          <dt className="text-ink-secondary">{label}</dt>
          <dd className="m-0 min-w-0 text-ink-primary [overflow-wrap:anywhere]">{value}</dd>
        </Fragment>)}
    </dl>;
}
const money = n => Number(n) > 0 && fmt(n);
const count = (n, unit = "") => Number(n) > 0 && `${fmtN(Math.round(n))}${unit}`;
const model = eq => [eq.make, eq.model, eq.year && `(${eq.year})`].filter(Boolean).join(" ");
const intervalText = s => [
  s.interval_miles && `${fmtN(s.interval_miles)} mi`,
  s.interval_hours && `${s.interval_hours} hrs`,
  s.interval_days && `${s.interval_days} days`,
  s.interval_months && `${s.interval_months} mo`,
].filter(Boolean).join(" / ");
const dueText = s => [
  s.next_due_at && formatETDateOnly(s.next_due_at),
  s.next_due_miles && `${fmtN(s.next_due_miles)} mi`,
  s.next_due_hours && `${s.next_due_hours} hrs`,
].filter(Boolean).join(" / ");
// One job, visit or trip: what it was and its details on the left, the date or money on the right.
function LineText({ title, sub, right, alert }) {
  return <>
      <span className="min-w-0 flex-1 text-ink-primary [overflow-wrap:anywhere]">
        {title}
        {sub.some(Boolean) && <span className="flex flex-wrap items-center gap-x-3 text-ink-secondary">{sub.filter(Boolean).map((part, index) => <span key={index}>{part}</span>)}</span>}
      </span>
      {right && <span className={cn("shrink-0 text-right u-nums", alert ? "font-medium text-alert-fg" : "text-ink-primary")}>{right}</span>}
    </>;
}
const Line = props => <li className="flex items-start justify-between gap-3 border-t border-zinc-200 py-2 text-14 first:border-t-0"><LineText {...props} /></li>;
const URGENT = ["critical", "high"];
// A line the office taps to fix or delete what it shows.
function EditLine({ line, readOnly, busy, children }) {
  const [open, setOpen] = useState(false);
  if (readOnly) return <Line {...line} />;
  return <li className="border-t border-zinc-200 first:border-t-0">
      <button type="button" aria-expanded={open} disabled={busy} onClick={() => setOpen(!open)} className="u-focus-ring flex min-h-[44px] w-full items-start gap-3 border-0 bg-transparent px-0 py-2 text-left text-14">
        <LineText {...line} />
        <ChevronRight size={16} aria-hidden="true" className={cn("mt-[3px] shrink-0 text-ink-tertiary transition-transform", open && "rotate-90")} />
      </button>
      {open && <div className="pb-4">{children}</div>}
    </li>;
}

function Schedules({ schedules, readOnly, editor }) {
  if (!schedules.length) return null;
  return <>
      <Heading>Maintenance Schedules</Heading>
      <ul className="m-0 list-none p-0">
        {schedules.map(s => <EditLine key={s.id} readOnly={readOnly} busy={editor.busy} line={{ title: s.task_name, alert: s.is_overdue, right: [s.is_overdue && "Overdue", dueText(s)].filter(Boolean).join(" "), sub: [
          intervalText(s) && `Every ${intervalText(s)}`,
          !readOnly && Number(s.estimated_cost) > 0 && `about ${fmt(s.estimated_cost)}`,
          URGENT.includes(s.priority) && <Badge tone={SEVERITY_TONES[s.priority]}>{plainWords(s.priority)}</Badge>,
        ] }}><MaintenanceScheduleForm {...editor.form} record={s} /></EditLine>)}
      </ul>
    </>;
}

const historyLine = (r, readOnly) => ({ title: r.task_name, right: !readOnly && r.total_cost != null && fmt(r.total_cost), sub: [
  formatETDate(r.performed_at), count(r.miles_at_service, " miles"), r.performed_by || r.vendor_name, r.maintenance_type && r.maintenance_type !== "scheduled" && plainWords(r.maintenance_type),
] });
function History({ records, readOnly, editor }) {
  if (!records.length) return null;
  return <>
      <Heading>Maintenance History</Heading>
      <ul className="m-0 list-none p-0">
        {records.slice(0, 10).map(r => <EditLine key={r.id} readOnly={readOnly} busy={editor.busy} line={historyLine(r, readOnly)}><MaintenanceForm {...editor.form} record={r} /></EditLine>)}
      </ul>
    </>;
}

function OwnershipCost({ cost }) {
  if (!cost) return null;
  return <>
      <Heading>Cost of Ownership</Heading>
      <Facts items={[
        ["Purchase", money(cost.purchase_price)], ["Maintenance", money(cost.total_maintenance)], ["Fuel", money(cost.total_fuel)],
        ["Total", money(cost.total_cost)], ["Monthly", money(cost.monthly_cost)], ["Per mile", money(cost.cost_per_mile)],
        ["IRS deduction", money(cost.total_irs_deduction)], ["Age", count(cost.age_months, " months")],
      ]} />
    </>;
}

function MileageLog({ mileage }) {
  if (!mileage?.logs?.length) return null;
  const { summary = {}, logs } = mileage;
  return <>
      <Heading>Mileage Log</Heading>
      <Facts items={[
        ["Miles", count(summary.total_miles)], ["Business miles", count(summary.business_miles)], ["Fuel", money(summary.total_fuel_cost)],
        ["IRS deduction", money(summary.total_irs_deduction)], ["Miles per gallon", summary.avg_mpg],
      ]} />
      <ul className="m-0 mt-3 max-h-[420px] list-none overflow-y-auto p-0">
        {logs.slice(0, 30).map(l => <Line key={l.id} title={formatETDateOnly(l.log_date)} right={count(l.total_miles, " miles")} sub={[
          l.business_pct != null && `${Math.round(l.business_pct)}% business`, count(l.jobs_serviced, l.jobs_serviced === 1 ? " job" : " jobs"),
          l.fuel_gallons > 0 && `${Number(l.fuel_gallons).toFixed(1)} gallons`, money(l.irs_deduction_amount) && `IRS ${fmt(l.irs_deduction_amount)}`,
        ]} />)}
      </ul>
    </>;
}

// The office's buttons and the form each opens.
function MaintenanceActions({ editor }) {
  const [open, setOpen] = useState(null);
  const form = { ...editor.form, onDone: message => {
    setOpen(null);
    editor.form.onDone(message);
  } };
  const button = (key, label) => (!open || open === key) && <EquipmentFormButton onClick={() => setOpen(open ? null : key)} open={!!open} disabled={editor.busy}>{label}</EquipmentFormButton>;
  return <>
      <div className="flex gap-2 [&>*]:flex-1 md:[&>*]:flex-none">
        {button("entry", "Record maintenance")}
        {button("schedule", "Add schedule")}
      </div>
      {open === "entry" && <MaintenanceForm {...form} />}
      {open === "schedule" && <MaintenanceScheduleForm {...form} />}
    </>;
}

function EquipmentDetail({ detail, readOnly, editorFor, mileage }) {
  const { equipment, costOfOwnership } = detail;
  const schedules = detail.schedules || [];
  const editor = editorFor(schedules);
  return <>
      {!readOnly && <MaintenanceActions editor={editor} />}
      <ReadRetry what="mileage" error={mileage.error} onRetry={mileage.reload} className="mt-4" />
      <Facts items={[
        ["Tag", equipment.asset_tag], ["Model", model(equipment)], ["Serial", equipment.serial_number], ["VIN", equipment.vin], ["Plate", equipment.license_plate],
        ["Bought", formatETDateOnly(equipment.purchase_date)], !readOnly && ["Price", money(equipment.purchase_price)],
        ["Warranty until", formatETDateOnly(equipment.warranty_expiration)], ["Engine", equipment.engine_type], ["Kept", equipment.location && plainWords(equipment.location)],
        !readOnly && ["Depreciation", equipment.depreciation_method && plainWords(equipment.depreciation_method)],
      ]} />
      <Schedules schedules={schedules} readOnly={readOnly} editor={editor} />
      <History records={detail.recentRecords || []} readOnly={readOnly} editor={editor} />
      {!readOnly && <OwnershipCost cost={costOfOwnership} />}
      {!readOnly && <MileageLog mileage={mileage.value} />}
    </>;
}

const EQUIPMENT_TONES = { lost: "alert" };
// What a closed row says: how far it has run, who has it, and its next job.
function RowFacts({ eq }) {
  const next = eq.next_maintenance;
  const run = eq.category === "vehicle" ? count(eq.current_miles, " miles") : count(eq.current_hours, " hours");
  return <span className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-14 text-ink-secondary">
      {eq.status !== "active" && <Badge tone={EQUIPMENT_TONES[eq.status]}>{plainWords(eq.status)}</Badge>}
      {run && <span className="u-nums">{run}</span>}
      {eq.assigned_tech_name && eq.assigned_tech_name !== "Unassigned" && <span>{eq.assigned_tech_name}</span>}
      {next && <span className={cn("w-full", next.is_overdue && "font-medium text-alert-fg")}>
          {next.is_overdue ? "Overdue: " : "Next: "}{[next.task_name, formatETDateOnly(next.next_due_at)].filter(Boolean).join(", ")}
        </span>}
    </span>;
}

// One line per item, as on Assets; a tap opens the rest in place.
function EquipmentRow({ eq, isExpanded, onToggle, showToast, loadFleet, readOnly }) {
  const [busy, setBusy] = useState(false);
  const detail = useRowRead(`/admin/equipment-maintenance/${eq.id}`, isExpanded);
  // The mileage log (personal miles, fuel cost, IRS deduction) is the office's: a technician never asks for it.
  const mileage = useRowRead(`/admin/equipment-maintenance/${eq.id}/mileage?limit=30`, isExpanded && eq.category === "vehicle" && !readOnly);
  const onSaved = message => {
    detail.reload();
    loadFleet();
    showToast(message);
  };
  const editorFor = schedules => ({ busy, form: { equipmentId: eq.id, vehicle: eq.category === "vehicle", schedules, onDone: onSaved, onPendingChange: setBusy } });
  return <li className="border-t border-zinc-200 first:border-t-0">
      <button type="button" aria-expanded={isExpanded} aria-controls={`equipment-detail-${eq.id}`} disabled={busy} onClick={onToggle} className="u-focus-ring flex min-h-[88px] w-full items-center gap-3 border-0 bg-transparent px-3 py-3 text-left">
        <EquipmentPicture item={eq} />
        <span className="min-w-0 flex-1">
          <span className="line-clamp-2 text-16 font-semibold text-ink-primary [overflow-wrap:anywhere]">{eq.name}</span>
          <RowFacts eq={eq} />
        </span>
        <ChevronRight size={16} aria-hidden="true" className={cn("shrink-0 text-ink-tertiary transition-transform", isExpanded && "rotate-90")} />
      </button>
      {isExpanded && <div id={`equipment-detail-${eq.id}`} className="px-3 pb-4">
          {detail.value
            ? <EquipmentDetail detail={detail.value} readOnly={readOnly} editorFor={editorFor} mileage={mileage} />
            : <ReadRetry what="equipment details" error={detail.error} onRetry={detail.reload} pending={<div className="text-14 text-ink-secondary">Loading equipment details…</div>} />}
        </div>}
    </li>;
}
// A failed read shows its error and Retry, never a blank panel; until a read
// fails it shows `pending` (or nothing).
function ReadRetry({
  what,
  error,
  onRetry,
  pending = null,
  className
}) {
  if (!error) return pending;
  return <ActionFeedback error className={className}>
      Failed to load {what}: {error}{" "}
      <Button type="button" onClick={onRetry} variant="primary" className="ml-[8px]">
        Retry
      </Button>
    </ActionFeedback>;
}
// ═══════════════════════════════════════════════════════════════════
// RECORD MAINTENANCE FORM
// ═══════════════════════════════════════════════════════════════════
// ═══════════════════════════════════════════════════════════════════
// RECORD MAINTENANCE FORM
// ═══════════════════════════════════════════════════════════════════
const MAINTENANCE_TYPES = [
  ["scheduled", "Scheduled"], ["reactive", "Breakdown"], ["inspection", "Inspection"],
  ["repair", "Repair"], ["upgrade", "Upgrade"], ["recall", "Recall"],
];
const DOLLARS = { type: "number", step: "0.01" };
const MAINTENANCE_FIELDS = [
  ["performedBy", "Done by"], ["vendorName", "Vendor"],
  ["milesAtService", "Miles at service", { type: "number" }], ["hoursAtService", "Hours at service", { type: "number", step: "0.1" }],
  ["partsCost", "Parts ($)", DOLLARS], ["laborCost", "Labor ($)", DOLLARS], ["vendorCost", "Vendor bill ($)", DOLLARS],
  ["downtimeHours", "Hours out of use", { type: "number", step: "0.5" }],
];
const NEW_ENTRY = {
  scheduleId: undefined, maintenanceType: "scheduled", taskName: "", description: "", performedBy: "", vendorName: "", milesAtService: "", hoursAtService: "",
  partsCost: "0", laborCost: "0", vendorCost: "0", downtimeHours: "0", followUpNeeded: false, followUpNotes: "", followUpDate: "", warrantyClaim: false,
};
// Entries logged before this day were never matched to a schedule by name. In one logged since, no
// schedule means a person picked None, so it opens as None.
const MATCHED_SINCE = "2026-12-31";
// The form's fields for a saved entry, or for a new one.
const entryForm = record => {
  if (!record) return { ...NEW_ENTRY, performedAt: etDateString() };
  const saved = Object.keys(NEW_ENTRY).map(key => [key, record[key.replace(/[A-Z]/g, c => `_${c.toLowerCase()}`)] ?? NEW_ENTRY[key]]);
  const form = Object.fromEntries(saved);
  if (record.created_at && etDateString(new Date(record.created_at)) >= MATCHED_SINCE) form.scheduleId ??= "";
  return { ...form, performedAt: etDateString(new Date(record.performed_at)), followUpDate: String(form.followUpDate).slice(0, 10) };
};
// What a save sends: a blank text or reading is nothing, a blank cost is zero.
const BLANK_IS_NOTHING = ["scheduleId", "description", "performedBy", "vendorName", "followUpNotes", "followUpDate"];
const BLANK_IS_ZERO = ["partsCost", "laborCost", "vendorCost", "downtimeHours"];
const entryBody = form => ({
  ...form,
  ...Object.fromEntries(BLANK_IS_NOTHING.map(key => [key, form[key] || null])),
  ...Object.fromEntries(BLANK_IS_ZERO.map(key => [key, parseFloat(form[key]) || 0])),
  milesAtService: parseInt(form.milesAtService) || null,
  hoursAtService: parseFloat(form.hoursAtService) || null,
});
// The schedule a task's own words name, so its next due point moves without anyone picking it
// (owner 2026-12-30). "Oil change" is "Engine Oil & Filter Change". "Air filter" could be two, so it is neither.
const wordsOf = text => String(text || "").toLowerCase().match(/[a-z0-9]+/g) || [];
function scheduleNamed(schedules, taskName) {
  const typed = wordsOf(taskName);
  const same = schedules.filter(s => wordsOf(s.task_name).join(" ") === typed.join(" "));
  if (same.length) return same.length === 1 ? same[0].id : "";
  // The first word says what was worked on: it has to point at one schedule.
  const about = schedules.filter(s => wordsOf(s.task_name).includes(typed[0]));
  return typed.length > 1 && about.length === 1 && typed.every(word => wordsOf(about[0].task_name).includes(word)) ? about[0].id : "";
}
export function MaintenanceForm({
  record,
  equipmentId,
  schedules,
  onDone,
  onPendingChange
}) {
  const { error: actionError, saving, send } = useRecordSave({ onDone, onPendingChange });
  const [form, setForm] = useState(() => entryForm(record));
  const [confirm, confirmDialog] = useConfirmDialog();
  const set = (k, v) => setForm(p => ({
    ...p,
    [k]: v
  }));
  const selectSchedule = id => {
    const s = schedules.find(x => x.id === id);
    if (s) set("taskName", s.task_name);
    set("scheduleId", id);
  };
  // Until a person picks, None included, the task's words do.
  const scheduleId = form.scheduleId ?? scheduleNamed(schedules, form.taskName);
  const path = `/admin/equipment-maintenance/${equipmentId}/records${record ? `/${record.id}` : ""}`;
  const submit = () => form.taskName.trim() && send(record ? "PUT" : "POST", path, entryBody({ ...form, scheduleId }), record ? "Entry saved" : "Maintenance recorded");
  // deleteMaintenance counts the entry's own schedule again (server/services/equipment-maintenance.js), so the question says it.
  const remove = async () => {
    const recounted = record.schedule_id ? " Its schedule's next due date is worked out again without it." : "";
    if (await confirm(`Delete “${record.task_name}” from ${formatETDate(record.performed_at)}?${recounted}`, { confirmLabel: "Delete" })) send("DELETE", path, undefined, "Entry deleted");
  };
  return <div {...swipeHold(true)} className="mt-4">
      {actionError && <ActionFeedback error className="mb-4">{actionError}</ActionFeedback>}
      {confirmDialog}
      {!record && <h2 className="mb-3 text-18 font-medium text-ink-primary">Record maintenance</h2>}
      <div className="grid grid-cols-2 gap-x-3 gap-y-4">
        <Field label="Schedule (optional)" className="col-span-2 min-w-0">
          <Select value={scheduleId} onChange={e => selectSchedule(e.target.value)} disabled={saving}>
            <option value="">None</option>
            {schedules.map(s => <option key={s.id} value={s.id}>{s.is_overdue ? `${s.task_name}, overdue` : s.task_name}</option>)}
          </Select>
        </Field>
        <Field label="Task" required className="col-span-2 min-w-0">
          <Input value={form.taskName} onChange={e => set("taskName", e.target.value)} disabled={saving} />
        </Field>
        <Field label="Type" className="min-w-0">
          <Select value={form.maintenanceType} onChange={e => set("maintenanceType", e.target.value)} disabled={saving}>
            {MAINTENANCE_TYPES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </Select>
        </Field>
        <Field label="Date done" className="min-w-0">
          <Input type="date" max={etDateString()} value={form.performedAt} onChange={e => set("performedAt", e.target.value)} disabled={saving} />
        </Field>
        {MAINTENANCE_FIELDS.map(([key, label, number]) => <Field key={key} label={label} className="min-w-0">
          <Input {...number} value={form[key]} onChange={e => set(key, e.target.value)} disabled={saving} />
        </Field>)}
        <Field label="Notes" className="col-span-2 min-w-0">
          <Input value={form.description} onChange={e => set("description", e.target.value)} disabled={saving} />
        </Field>
        <div className="col-span-2">
          <SwitchRow label="Follow-up needed" checked={form.followUpNeeded} onChange={on => set("followUpNeeded", on)} disabled={saving}>
            {form.followUpNeeded && <>
              <Field label="Follow-up date" error={form.followUpDate ? undefined : "Needed for the reminder"}>
                <Input type="date" value={form.followUpDate} onChange={e => set("followUpDate", e.target.value)} disabled={saving} />
              </Field>
              <Field label="Follow-up notes">
                <Input value={form.followUpNotes} onChange={e => set("followUpNotes", e.target.value)} disabled={saving} />
              </Field>
            </>}
          </SwitchRow>
          <SwitchRow label="Warranty claim" checked={form.warrantyClaim} onChange={on => set("warrantyClaim", on)} disabled={saving} />
        </div>
      </div>
      <div className="mt-3 flex gap-2 [&>*]:flex-1 md:[&>*]:flex-none">
        <Button onClick={submit} disabled={saving || !form.taskName.trim() || (form.followUpNeeded && !form.followUpDate)} type="button" variant="primary" loading={saving}>
          Save
        </Button>
        {record && <Button type="button" variant="ghost" disabled={saving} onClick={remove}>Delete</Button>}
      </div>
    </div>;
}

// ═══════════════════════════════════════════════════════════════════
// ANALYTICS TAB
// ═══════════════════════════════════════════════════════════════════
// ═══════════════════════════════════════════════════════════════════
// ANALYTICS TAB
// ═══════════════════════════════════════════════════════════════════
function AnalyticsTab({
  costs,
  mileageSummary,
  dueSchedules
}) {
  return <>
      {/* Cost of Ownership Table */}
      <Card style={{
      marginBottom: 16
    }} className="p-4 mb-3">
        {" "}
        <div style={{
        fontSize: 16,
        fontWeight: 500,
        color: "var(--text-primary)",
        marginBottom: 12
      }}>
          Cost of Ownership
        </div>{" "}
        <div style={{
        overflowX: "auto"
      }}>
          <Table className="min-w-[840px]">
            <THead>
              <TR style={{
              borderBottom: "1px solid var(--border-default)"
            }}>
                <TH style={{
                textAlign: "left",
                color: "var(--text-tertiary)"
              }}>
                  Equipment
                </TH>
                <TH style={{
                textAlign: "left",
                color: "var(--text-tertiary)"
              }}>
                  Category
                </TH>
                <TH style={{
                textAlign: "right",
                color: "var(--text-tertiary)"
              }}>
                  Age (mo)
                </TH>
                <TH style={{
                textAlign: "right",
                color: "var(--text-tertiary)"
              }}>
                  Purchase
                </TH>
                <TH style={{
                textAlign: "right",
                color: "var(--text-tertiary)"
              }}>
                  Maintenance
                </TH>
                <TH style={{
                textAlign: "right",
                color: "var(--text-tertiary)"
              }}>
                  Monthly
                </TH>
              </TR>
            </THead>
            <TBody>
              {costs.map(c => <TR key={c.equipment_id} style={{
              borderBottom: "1px solid var(--border-default)"
            }}>
                  <TD style={{
                color: "var(--text-primary)"
              }}>
                    <EquipmentCategoryIcon category={c.category} />{" "}
                    {c.equipment_name}
                    {c.asset_tag && <span style={{
                  color: "var(--text-tertiary)",
                  fontSize: 14,
                  marginLeft: 6
                }}>
                        {c.asset_tag}
                      </span>}
                  </TD>
                  <TD style={{
                color: "var(--text-tertiary)"
              }}>
                    {c.category}
                  </TD>
                  <TD style={{
                color: "var(--text-primary)",
                textAlign: "right"
              }}>
                    {c.age_months}
                  </TD>
                  <TD style={{
                color: "var(--text-primary)",
                textAlign: "right"
              }}>
                    {fmt(c.purchase_price)}
                  </TD>
                  <TD style={{
                color: "var(--text-primary)",
                textAlign: "right"
              }}>
                    {fmt(c.total_maintenance)}
                  </TD>
                  <TD style={{
                color: "var(--text-secondary)",
                textAlign: "right"
              }}>
                    {fmt(c.monthly_cost)}
                  </TD>
                </TR>)}
            </TBody>
            {costs.length > 0 && <tfoot>
                <TR style={{
              borderTop: "2px solid var(--border-default)"
            }}>
                  <TD style={{
                color: "var(--text-primary)"
              }} colSpan={3}>
                    Totals
                  </TD>
                  <TD style={{
                color: "var(--text-primary)",
                textAlign: "right"
              }}>
                    {fmt(costs.reduce((s, c) => s + c.purchase_price, 0))}
                  </TD>
                  <TD style={{
                color: "var(--text-primary)",
                textAlign: "right"
              }}>
                    {fmt(costs.reduce((s, c) => s + c.total_maintenance, 0))}
                  </TD>
                  <TD style={{
                color: "var(--text-secondary)",
                textAlign: "right"
              }}>
                    {fmt(costs.reduce((s, c) => s + c.monthly_cost, 0))}
                  </TD>
                </TR>
              </tfoot>}
          </Table>
        </div>{" "}
      </Card>
      {/* Fleet Mileage Summary */}
      {mileageSummary && mileageSummary.vehicles && mileageSummary.vehicles.length > 0 && <Card style={{
      marginBottom: 16
    }} className="p-4 mb-3">
            {" "}
            <div style={{
        fontSize: 16,
        fontWeight: 500,
        color: "var(--text-primary)",
        marginBottom: 12
      }}>
              Fleet Mileage Summary ({mileageSummary.year})
            </div>{" "}
            <div style={{
        overflowX: "auto"
      }}>
              {" "}
              <Table className="min-w-[768px]">
                <THead>
                  <TR style={{
              borderBottom: "1px solid var(--border-default)"
            }}>
                    <TH style={{
                textAlign: "left",
                color: "var(--text-tertiary)"
              }}>
                      Vehicle
                    </TH>
                    <TH style={{
                textAlign: "right",
                color: "var(--text-tertiary)"
              }}>
                      Total Miles
                    </TH>
                    <TH style={{
                textAlign: "right",
                color: "var(--text-tertiary)"
              }}>
                      Business Miles
                    </TH>
                    <TH style={{
                textAlign: "right",
                color: "var(--text-tertiary)"
              }}>
                      Fuel Cost
                    </TH>
                    <TH style={{
                textAlign: "right",
                color: "var(--text-tertiary)"
              }}>
                      IRS Deduction
                    </TH>
                    <TH style={{
                textAlign: "right",
                color: "var(--text-tertiary)"
              }}>
                      Jobs
                    </TH>
                  </TR>
                </THead>
                <TBody>
                  {mileageSummary.vehicles.map(v => <TR key={v.id} style={{
              borderBottom: "1px solid var(--border-default)"
            }}>
                      <TD style={{
                color: "var(--text-primary)"
              }}>
                        {v.name}{" "}
                        <span style={{
                  color: "var(--text-tertiary)",
                  fontSize: 14
                }}>
                          {v.asset_tag}
                        </span>
                      </TD>
                      <TD style={{
                color: "var(--text-primary)",
                textAlign: "right"
              }}>
                        {fmtN(Math.round(parseFloat(v.total_miles)))}
                      </TD>
                      <TD style={{
                color: "var(--text-primary)",
                textAlign: "right"
              }}>
                        {fmtN(Math.round(parseFloat(v.business_miles)))}
                      </TD>
                      <TD style={{
                color: "var(--text-secondary)",
                textAlign: "right"
              }}>
                        {fmt(v.total_fuel_cost)}
                      </TD>
                      <TD style={{
                color: "var(--text-primary)",
                textAlign: "right"
              }}>
                        {fmt(v.total_irs_deduction)}
                      </TD>
                      <TD style={{
                color: "var(--text-primary)",
                textAlign: "right"
              }}>
                        {v.total_jobs}
                      </TD>
                    </TR>)}
                </TBody>
                {mileageSummary.fleet_totals && <tfoot>
                    <TR style={{
              borderTop: "2px solid var(--border-default)"
            }}>
                      <TD style={{
                color: "var(--text-primary)"
              }}>
                        Fleet Totals
                      </TD>
                      <TD style={{
                color: "var(--text-primary)",
                textAlign: "right"
              }}>
                        {fmtN(Math.round(mileageSummary.fleet_totals.total_miles))}
                      </TD>
                      <TD style={{
                color: "var(--text-primary)",
                textAlign: "right"
              }}>
                        {fmtN(Math.round(mileageSummary.fleet_totals.business_miles))}
                      </TD>
                      <TD style={{
                color: "var(--text-secondary)",
                textAlign: "right"
              }}>
                        {fmt(mileageSummary.fleet_totals.total_fuel_cost)}
                      </TD>
                      <TD style={{
                color: "var(--text-primary)",
                textAlign: "right"
              }}>
                        {fmt(mileageSummary.fleet_totals.total_irs_deduction)}
                      </TD>
                      <TD style={{
                color: "var(--text-primary)",
                textAlign: "right"
              }}>
                        {mileageSummary.fleet_totals.total_jobs}
                      </TD>
                    </TR>
                  </tfoot>}
              </Table>{" "}
            </div>{" "}
          </Card>}

      {/* Upcoming Maintenance (Next 30 Days) */}
      {dueSchedules.length > 0 && <Card className="p-4 mb-3">
          {" "}
          <div style={{
        fontSize: 16,
        fontWeight: 500,
        color: "var(--text-primary)",
        marginBottom: 12
      }}>
            Upcoming Maintenance (Next 30 Days)
          </div>{" "}
          <div style={{
        overflowX: "auto"
      }}>
            {" "}
            <Table className="min-w-[640px]">
              <THead>
                <TR style={{
              borderBottom: "1px solid var(--border-default)"
            }}>
                  <TH style={{
                textAlign: "left",
                color: "var(--text-tertiary)"
              }}>
                    Equipment
                  </TH>
                  <TH style={{
                textAlign: "left",
                color: "var(--text-tertiary)"
              }}>
                    Task
                  </TH>
                  <TH style={{
                textAlign: "left",
                color: "var(--text-tertiary)"
              }}>
                    Due
                  </TH>
                  <TH style={{
                textAlign: "left",
                color: "var(--text-tertiary)"
              }}>
                    Priority
                  </TH>
                  <TH style={{
                textAlign: "right",
                color: "var(--text-tertiary)"
              }}>
                    Est Cost
                  </TH>
                </TR>
              </THead>
              <TBody>
                {dueSchedules.map(s => <TR key={s.id} style={{
              borderBottom: "1px solid var(--border-default)",
              background: s.is_overdue ? "var(--waves-tint-alert-bg)" : "transparent"
            }}>
                    <TD style={{
                color: "var(--text-primary)"
              }}>
                      <EquipmentCategoryIcon category={s.category} />{" "}
                      {s.equipment_name}
                      {s.asset_tag && <span style={{
                  color: "var(--text-tertiary)",
                  fontSize: 14,
                  marginLeft: 4
                }}>
                          {s.asset_tag}
                        </span>}
                    </TD>
                    <TD style={{
                color: "var(--text-primary)"
              }}>
                      {s.task_name}
                    </TD>
                    <TD style={{
                color: s.is_overdue ? "var(--waves-ring-alert)" : "var(--text-primary)"
              }}>
                      {s.is_overdue && "Overdue "}
                      {s.next_due_at ? formatETDateOnly(s.next_due_at) : "--"}
                    </TD>
                    <TD>
                      {" "}
                      <Badge tone={SEVERITY_TONES[s.priority] || "neutral"}>{s.priority}</Badge>{" "}
                    </TD>
                    <TD style={{
                color: "var(--text-primary)",
                textAlign: "right"
              }}>
                      {s.estimated_cost ? fmt(s.estimated_cost) : "--"}
                    </TD>
                  </TR>)}
              </TBody>
            </Table>{" "}
          </div>{" "}
        </Card>}
    </>;
}
