import { Button, Field, Select, Badge, Card, ActionFeedback, Table, THead, TBody, TR, TH, TD, Input, Checkbox, cn, useConfirmDialog } from "../../components/ui";
import { Fragment, useState, useEffect, useCallback, useMemo, useRef } from "react";
import useIsMobile from "../../hooks/useIsMobile";
import { ChevronRight, Truck, Wrench, Droplets, Cog, RotateCw, Syringe, Leaf, ShieldCheck } from "lucide-react";
import EquipmentPicture from "../../components/EquipmentPicture";
import { StaffChatPhotos } from "../../components/admin/StaffChat";
import { CompactStatSummary } from "../../components/admin/CompactStatSummary";
import { etDateString, formatETDate, formatETDateOnly } from "../../lib/timezone";
import EquipmentListFilters, { matchesEquipmentSearch } from "./EquipmentListFilters";
// admin-ui-standard: v1
import ChartsTab from "../../components/dashboard/ChartsTab";
import { equipmentSlides } from "./equipment-slides";
import { swipeHold } from "../../components/admin/PageSwipe";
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
      throw new Error(body?.error || `HTTP ${r.status}`);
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
const FLEET_SEARCH_FIELDS = ["name", "make", "model", "asset_tag", "serial_number", "category", "status"];
// A stored value as words: "in_service" reads "In service".
const plainWords = value => String(value).replace(/_/g, " ").replace(/^./, c => c.toUpperCase());
function ConditionBar({
  rating
}) {
  // Nobody has rated this asset: a made-up 5/10 would read as a rating.
  if (rating == null) return <span className="text-14 text-ink-tertiary">Not rated</span>;
  const r = rating;
  const color = r >= 8 ? "var(--text-primary)" : r >= 5 ? "var(--text-secondary)" : "var(--waves-ring-alert)";
  return <div style={{
    display: "flex",
    alignItems: "center",
    gap: 6
  }}>
      {" "}
      <div style={{
      flex: 1,
      height: 6,
      background: "var(--surface-hover)",
      borderRadius: 3,
      overflow: "hidden",
      minWidth: 60
    }}>
        {" "}
        <div style={{
        width: `${r * 10}%`,
        height: "100%",
        background: color,
        borderRadius: 3
      }} />{" "}
      </div>{" "}
      <span style={{
      fontSize: 14,
      color,
      fontWeight: 500,
      minWidth: 20
    }}>
        {r}/10
      </span>{" "}
    </div>;
}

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
function hasFleetData(overview, equipment, alerts) {
  return overview != null || equipment.length > 0 || alerts.length > 0;
}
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
  const [equipment, setEquipment] = useState([]);
  const [overview, setOverview] = useState(null);
  const [alerts, setAlerts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [filterCat, setFilterCat] = useState("");
  const [filterStatus, setFilterStatus] = useState("");
  const [sortBy, setSortBy] = useState("name");
  const [search, setSearch] = useState("");
  const [expandedId, setExpandedId] = useState(null);

  // Analytics state
  const [costs, setCosts] = useState([]);
  const [mileageSummary, setMileageSummary] = useState(null);
  const [dueSchedules, setDueSchedules] = useState([]);
  const [fleetError, setFleetError] = useState("");
  const [analyticsError, setAnalyticsError] = useState("");
  const [analyticsLoading, setAnalyticsLoading] = useState(true);
  const loadFleet = useCallback(async () => {
    setFleetError("");
    setLoading(true);
    try {
      const [eqRes, ovRes, alRes] = await Promise.all([af("/admin/equipment-maintenance"), af("/admin/equipment-maintenance/analytics/overview"), af("/admin/equipment-maintenance/alerts?status=new")]);
      const rows = eqRes.equipment || [];
      setEquipment(rows);
      // A filter whose value left the list would hide every card behind "All ...": drop it.
      setFilterCat(f => rows.some(e => e.category === f) ? f : "");
      setFilterStatus(f => rows.some(e => e.status === f) ? f : "");
      setOverview(ovRes);
      setAlerts(alRes.alerts || []);
    } catch (e) {
      setFleetError(e.message);
    }
    setLoading(false);
  }, []);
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
    loadFleet();
  }, [loadFleet]);
  useEffect(() => {
    if (tab === "analytics") loadAnalytics();
  }, [tab, loadAnalytics]);
  const filtered = useMemo(() => {
    let list = equipment.filter(e => matchesEquipmentSearch(e, search, FLEET_SEARCH_FIELDS));
    if (filterCat) list = list.filter(e => e.category === filterCat);
    if (filterStatus) list = list.filter(e => e.status === filterStatus);
    list.sort((a, b) => {
      if (sortBy === "name") return (a.name || "").localeCompare(b.name || "");
      // Worst first; an asset nobody has rated goes last.
      if (sortBy === "condition") return (a.condition_rating ?? 11) - (b.condition_rating ?? 11);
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
        setAlerts(prev => prev.filter(a => a.id !== id));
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
  const fleetLoaded = hasFleetData(overview, equipment, alerts);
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
      loading,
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
  if (loading) return <div style={{
    color: "var(--text-tertiary)",
    textAlign: "center",
    padding: 40
  }}>
        Loading fleet data...
      </div>;
  return <>
      <FleetAlerts alerts={alerts} onResolve={dismissAlert} resolving={resolvingAlert} readOnly={readOnly} />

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
          <option value="condition">Sort: Condition</option>
          {!readOnly && <option value="cost">Sort: Cost</option>}
        </Select>
      </EquipmentListFilters>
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
function Line({ title, sub, right, alert }) {
  return <li className="flex items-start justify-between gap-3 border-t border-zinc-200 py-2 text-14 first:border-t-0">
      <span className="min-w-0 text-ink-primary [overflow-wrap:anywhere]">
        {title}
        {sub.some(Boolean) && <span className="flex flex-wrap items-center gap-x-3 text-ink-secondary">{sub.filter(Boolean).map((part, index) => <span key={index}>{part}</span>)}</span>}
      </span>
      {right && <span className={cn("shrink-0 text-right u-nums", alert ? "font-medium text-alert-fg" : "text-ink-primary")}>{right}</span>}
    </li>;
}
const URGENT = ["critical", "high"];
function Schedules({ schedules, readOnly }) {
  if (!schedules.length) return null;
  return <>
      <Heading>Maintenance Schedules</Heading>
      <ul className="m-0 list-none p-0">
        {schedules.map(s => <Line key={s.id} title={s.task_name} alert={s.is_overdue} right={[s.is_overdue && "Overdue", dueText(s)].filter(Boolean).join(" ")} sub={[
          intervalText(s) && `Every ${intervalText(s)}`,
          !readOnly && Number(s.estimated_cost) > 0 && `about ${fmt(s.estimated_cost)}`,
          URGENT.includes(s.priority) && <Badge tone={SEVERITY_TONES[s.priority]}>{plainWords(s.priority)}</Badge>,
        ]} />)}
      </ul>
    </>;
}

function History({ records, readOnly }) {
  if (!records.length) return null;
  return <>
      <Heading>Maintenance History</Heading>
      <ul className="m-0 list-none p-0">
        {records.slice(0, 10).map(r => <Line key={r.id} title={r.task_name} right={!readOnly && r.total_cost != null && fmt(r.total_cost)} sub={[
          formatETDate(r.performed_at), r.performed_by || r.vendor_name, r.maintenance_type && r.maintenance_type !== "scheduled" && plainWords(r.maintenance_type),
        ]} />)}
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
          money(l.fuel_cost) && `Fuel ${fmt(l.fuel_cost)}`, money(l.irs_deduction_amount) && `IRS ${fmt(l.irs_deduction_amount)}`,
        ]} />)}
      </ul>
    </>;
}

// The office's two buttons and the form they open. One form at a time.
function MaintenanceActions({ eq, schedules, busy, onBusy, onSaved }) {
  const [open, setOpen] = useState(null);
  const toggle = name => setOpen(current => current === name ? null : name);
  const saved = (what, message) => () => {
    setOpen(null);
    onSaved(what, message);
  };
  return <>
      <div className="flex gap-2 [&>*]:flex-1 md:[&>*]:flex-none">
        <EquipmentFormButton onClick={() => toggle("record")} open={open === "record"} disabled={busy}>Record Maintenance</EquipmentFormButton>
        {eq.category === "vehicle" && <EquipmentFormButton onClick={() => toggle("mileage")} open={open === "mileage"} disabled={busy}>Log Mileage</EquipmentFormButton>}
      </div>
      {open === "record" && <MaintenanceForm equipmentId={eq.id} schedules={schedules} onDone={saved("record", "Maintenance recorded")} onPendingChange={onBusy} />}
      {open === "mileage" && <MileageForm vehicleId={eq.id} currentMiles={eq.current_miles} onDone={saved("mileage", "Mileage logged")} onPendingChange={onBusy} />}
    </>;
}

function EquipmentDetail({ detail, readOnly, actions, mileage }) {
  const { equipment, costOfOwnership } = detail;
  const schedules = detail.schedules || [];
  return <>
      {!readOnly && actions(schedules)}
      <ReadRetry what="mileage" error={mileage.error} onRetry={mileage.reload} className="mt-4" />
      <Facts items={[
        ["Tag", equipment.asset_tag], ["Model", model(equipment)], ["Serial", equipment.serial_number], ["VIN", equipment.vin],
        ["Bought", formatETDateOnly(equipment.purchase_date)], !readOnly && ["Price", money(equipment.purchase_price)],
        ["Warranty until", formatETDateOnly(equipment.warranty_expiration)], ["Engine", equipment.engine_type], ["Kept", equipment.location && plainWords(equipment.location)],
        !readOnly && ["Depreciation", equipment.depreciation_method && plainWords(equipment.depreciation_method)],
      ]} />
      <Schedules schedules={schedules} readOnly={readOnly} />
      <History records={detail.recentRecords || []} readOnly={readOnly} />
      {!readOnly && <OwnershipCost cost={costOfOwnership} />}
      {!readOnly && <MileageLog mileage={mileage.value} />}
    </>;
}

const EQUIPMENT_TONES = { lost: "alert" };
// What a closed row says: how far it has run, its condition, who has it, and its next job.
function RowFacts({ eq }) {
  const next = eq.next_maintenance;
  const run = eq.category === "vehicle" ? count(eq.current_miles, " miles") : count(eq.current_hours, " hours");
  const poor = eq.condition_rating != null && eq.condition_rating < 5;
  return <span className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-14 text-ink-secondary">
      {eq.status !== "active" && <Badge tone={EQUIPMENT_TONES[eq.status]}>{plainWords(eq.status)}</Badge>}
      {run && <span className="u-nums">{run}</span>}
      {eq.condition_rating != null && <span className={cn("u-nums", poor && "text-alert-fg")}>Condition {eq.condition_rating}/10</span>}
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
  const onSaved = (what, message) => {
    if (what === "mileage") mileage.reload();
    detail.reload();
    loadFleet();
    showToast(message);
  };
  const actions = schedules => <MaintenanceActions eq={eq} schedules={schedules} busy={busy} onBusy={setBusy} onSaved={onSaved} />;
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
            ? <EquipmentDetail detail={detail.value} readOnly={readOnly} actions={actions} mileage={mileage} />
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
export function MaintenanceForm({
  equipmentId,
  schedules,
  onDone,
  onPendingChange
}) {
  const actionRef = useRef(false);
  const [actionError, setActionError] = useState("");
  const isMobile = useIsMobile(768);
  const [form, setForm] = useState({
    scheduleId: "",
    maintenanceType: "scheduled",
    taskName: "",
    description: "",
    performedAt: etDateString(),
    performedBy: "",
    vendorName: "",
    milesAtService: "",
    hoursAtService: "",
    conditionBefore: "",
    conditionAfter: "",
    partsCost: "0",
    laborCost: "0",
    vendorCost: "0",
    downtimeHours: "0",
    followUpNeeded: false,
    followUpNotes: "",
    followUpDate: "",
    warrantyClaim: false
  });
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    onPendingChange?.(saving);
    return () => onPendingChange?.(false);
  }, [saving, onPendingChange]);
  const set = (k, v) => setForm(p => ({
    ...p,
    [k]: v
  }));
  const selectSchedule = id => {
    const s = schedules.find(x => x.id === id);
    if (s) set("taskName", s.task_name);
    set("scheduleId", id);
  };
  const submit = async () => {
    if (actionRef.current) return;
    actionRef.current = true;
    setActionError("");
    try {
      if (!form.taskName.trim()) return;
      setSaving(true);
      try {
        await af(`/admin/equipment-maintenance/${equipmentId}/records`, {
          method: "POST",
          body: JSON.stringify({
            scheduleId: form.scheduleId || null,
            maintenanceType: form.maintenanceType,
            taskName: form.taskName,
            description: form.description || null,
            performedAt: form.performedAt,
            performedBy: form.performedBy || null,
            vendorName: form.vendorName || null,
            milesAtService: form.milesAtService ? parseInt(form.milesAtService) : null,
            hoursAtService: form.hoursAtService ? parseFloat(form.hoursAtService) : null,
            conditionBefore: form.conditionBefore ? parseInt(form.conditionBefore) : null,
            conditionAfter: form.conditionAfter ? parseInt(form.conditionAfter) : null,
            partsCost: parseFloat(form.partsCost) || 0,
            laborCost: parseFloat(form.laborCost) || 0,
            vendorCost: parseFloat(form.vendorCost) || 0,
            downtimeHours: parseFloat(form.downtimeHours) || 0,
            followUpNeeded: form.followUpNeeded,
            followUpNotes: form.followUpNotes || null,
            followUpDate: form.followUpDate || null,
            warrantyClaim: form.warrantyClaim
          })
        });
        onDone();
      } catch (e) {
        setActionError(`Save failed: ${e.message || "Request failed"}`);
      }
      setSaving(false);
    } finally {
      actionRef.current = false;
    }
  };
  return <div {...swipeHold(true)} className="mt-4">
      {actionError && <ActionFeedback error className="mb-4">
          {actionError}
        </ActionFeedback>}{" "}
      <h2 style={{
      fontSize: 18,
      fontWeight: 500,
      color: "var(--text-primary)",
      marginBottom: 12
    }}>
        Record Maintenance
      </h2>{" "}
      <div style={{
      display: "grid",
      gridTemplateColumns: isMobile ? "1fr" : "1fr 1fr",
      gap: 10
    }}>
        {" "}
        <div>
          {" "}
          <Field label="Schedule (optional)" className="min-w-0">
            <Select value={form.scheduleId} onChange={e => selectSchedule(e.target.value)} disabled={saving}>
              {" "}
              <option value="">-- Select schedule --</option>
              {schedules.map(s => <option key={s.id} value={s.id}>
                  {s.task_name}
                  {s.is_overdue ? " (OVERDUE)" : ""}
                </option>)}
            </Select>
          </Field>{" "}
        </div>{" "}
        <div>
          {" "}
          <Field label="Type" className="min-w-0">
            <Select value={form.maintenanceType} onChange={e => set("maintenanceType", e.target.value)} disabled={saving}>
              {["scheduled", "reactive", "inspection", "repair", "upgrade", "recall"].map(t => <option key={t} value={t}>
                  {t}
                </option>)}
            </Select>
          </Field>{" "}
        </div>{" "}
        <div style={{
        gridColumn: isMobile ? undefined : "1 / -1"
      }}>
          {" "}
          <Field label="Task Name *" className="min-w-0">
            <Input value={form.taskName} onChange={e => set("taskName", e.target.value)} placeholder="e.g. Oil Change" disabled={saving} />
          </Field>{" "}
        </div>{" "}
        <Field label="Date Done" className="min-w-0">
          <Input type="date" max={etDateString()} value={form.performedAt} onChange={e => set("performedAt", e.target.value)} disabled={saving} />
        </Field>
        <Field label="Performed By" className="min-w-0">
          <Input value={form.performedBy} onChange={e => set("performedBy", e.target.value)} disabled={saving} />
        </Field>
        <Field label="Vendor" className="min-w-0">
          <Input value={form.vendorName} onChange={e => set("vendorName", e.target.value)} disabled={saving} />
        </Field>
        <div>
          {" "}
          <Field label="Miles at Service" className="min-w-0">
            <Input type="number" value={form.milesAtService} onChange={e => set("milesAtService", e.target.value)} disabled={saving} />
          </Field>{" "}
        </div>{" "}
        <div>
          {" "}
          <Field label="Hours at Service" className="min-w-0">
            <Input type="number" step="0.1" value={form.hoursAtService} onChange={e => set("hoursAtService", e.target.value)} disabled={saving} />
          </Field>{" "}
        </div>{" "}
        <div>
          {" "}
          <Field label="Condition Before (1-10)" className="min-w-0">
            <Input type="number" min="1" max="10" value={form.conditionBefore} onChange={e => set("conditionBefore", e.target.value)} disabled={saving} />
          </Field>{" "}
        </div>{" "}
        <div>
          {" "}
          <Field label="Condition After (1-10)" className="min-w-0">
            <Input type="number" min="1" max="10" value={form.conditionAfter} onChange={e => set("conditionAfter", e.target.value)} disabled={saving} />
          </Field>{" "}
        </div>{" "}
        <div>
          {" "}
          <Field label="Parts Cost" className="min-w-0">
            <Input type="number" step="0.01" value={form.partsCost} onChange={e => set("partsCost", e.target.value)} disabled={saving} />
          </Field>{" "}
        </div>{" "}
        <div>
          {" "}
          <Field label="Labor Cost" className="min-w-0">
            <Input type="number" step="0.01" value={form.laborCost} onChange={e => set("laborCost", e.target.value)} disabled={saving} />
          </Field>{" "}
        </div>{" "}
        <div>
          {" "}
          <Field label="Vendor Cost" className="min-w-0">
            <Input type="number" step="0.01" value={form.vendorCost} onChange={e => set("vendorCost", e.target.value)} disabled={saving} />
          </Field>{" "}
        </div>{" "}
        <div>
          {" "}
          <Field label="Downtime Hours" className="min-w-0">
            <Input type="number" step="0.5" value={form.downtimeHours} onChange={e => set("downtimeHours", e.target.value)} disabled={saving} />
          </Field>{" "}
        </div>{" "}
        <div style={{
        display: "flex",
        gap: 16,
        alignItems: "center",
        gridColumn: isMobile ? undefined : "1 / -1"
      }}>
          {" "}
          <label style={{
          fontSize: 14,
          color: "var(--text-tertiary)",
          display: "flex",
          alignItems: "center",
          gap: 4
        }} className="ui-choice-label">
            {" "}
            <Checkbox type="checkbox" checked={form.followUpNeeded} onChange={e => set("followUpNeeded", e.target.checked)} disabled={saving} />
            Follow-up needed
          </label>{" "}
          <label style={{
          fontSize: 14,
          color: "var(--text-tertiary)",
          display: "flex",
          alignItems: "center",
          gap: 4
        }} className="ui-choice-label">
            {" "}
            <Checkbox type="checkbox" checked={form.warrantyClaim} onChange={e => set("warrantyClaim", e.target.checked)} disabled={saving} />
            Warranty claim
          </label>{" "}
        </div>
        {form.followUpNeeded && <>
            {" "}
            <div>
              {" "}
              <Field label="Follow-up Date" className="min-w-0" error={form.followUpDate ? undefined : "Needed for the reminder"}>
                <Input type="date" value={form.followUpDate} onChange={e => set("followUpDate", e.target.value)} disabled={saving} />
              </Field>{" "}
            </div>{" "}
            <div>
              {" "}
              <Field label="Follow-up Notes" className="min-w-0">
                <Input value={form.followUpNotes} onChange={e => set("followUpNotes", e.target.value)} disabled={saving} />
              </Field>{" "}
            </div>{" "}
          </>}
      </div>{" "}
      <div style={{
      marginTop: 12,
      display: "flex",
      gap: 8
    }}>
        {" "}
        <Button onClick={submit} disabled={saving || !form.taskName.trim() || (form.followUpNeeded && !form.followUpDate)} type="button" variant="primary" loading={saving} className="min-w-11">
          Save
        </Button>{" "}
      </div>{" "}
    </div>;
}

// ═══════════════════════════════════════════════════════════════════
// LOG MILEAGE FORM
// ═══════════════════════════════════════════════════════════════════
// ═══════════════════════════════════════════════════════════════════
// LOG MILEAGE FORM
// ═══════════════════════════════════════════════════════════════════
// The trip a mileage form describes, and what is wrong with it per field.
function mileageTrip(form) {
  const hasStart = String(form.odometerStart) !== "";
  const totalMiles = (parseInt(form.odometerEnd) || 0) - (parseInt(form.odometerStart) || 0);
  const personalMiles = parseFloat(form.personalMiles || 0);
  // A blank start would save with no start reading and the whole end reading as the trip.
  const startError = !hasStart && form.odometerEnd !== "" ? "Enter the start reading" : undefined;
  const endError = hasStart && form.odometerEnd !== "" && totalMiles <= 0 ? "Must be above the start reading" : undefined;
  // Personal miles outside the trip would log negative business miles.
  const personalError = totalMiles > 0 && !(personalMiles >= 0 && personalMiles <= totalMiles) ? "Must be between 0 and the trip's miles" : undefined;
  return { totalMiles, personalMiles, startError, endError, personalError, valid: hasStart && totalMiles > 0 && !personalError };
}
export function MileageForm({
  vehicleId,
  currentMiles,
  onDone,
  onPendingChange
}) {
  const actionRef = useRef(false);
  const [actionError, setActionError] = useState("");
  const isMobile = useIsMobile(768);
  const today = etDateString();
  const [form, setForm] = useState({
    logDate: today,
    odometerStart: currentMiles ?? "",
    odometerEnd: "",
    personalMiles: "0",
    fuelGallons: "",
    fuelCost: "",
    jobsServiced: "",
    loggedBy: "",
    notes: ""
  });
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    onPendingChange?.(saving);
    return () => onPendingChange?.(false);
  }, [saving, onPendingChange]);
  const set = (k, v) => setForm(p => ({
    ...p,
    [k]: v
  }));
  const { totalMiles, personalMiles, startError, endError, personalError, valid } = mileageTrip(form);
  const irsDeduction = ((totalMiles - personalMiles) * 0.7).toFixed(2);
  const submit = async () => {
    if (actionRef.current) return;
    actionRef.current = true;
    setActionError("");
    try {
      if (!valid) return;
      setSaving(true);
      try {
        await af(`/admin/equipment-maintenance/${vehicleId}/mileage`, {
          method: "POST",
          body: JSON.stringify({
            logDate: form.logDate,
            odometerStart: parseInt(form.odometerStart),
            odometerEnd: parseInt(form.odometerEnd),
            personalMiles: parseFloat(form.personalMiles) || 0,
            fuelGallons: form.fuelGallons ? parseFloat(form.fuelGallons) : null,
            fuelCost: form.fuelCost ? parseFloat(form.fuelCost) : null,
            jobsServiced: form.jobsServiced ? parseInt(form.jobsServiced) : null,
            loggedBy: form.loggedBy || null,
            notes: form.notes || null,
            source: "manual"
          })
        });
        onDone();
      } catch (e) {
        setActionError(`Save failed: ${e.message || "Request failed"}`);
      }
      setSaving(false);
    } finally {
      actionRef.current = false;
    }
  };
  return <div {...swipeHold(true)} className="mt-4">
      {actionError && <ActionFeedback error className="mb-4">
          {actionError}
        </ActionFeedback>}{" "}
      <h2 style={{
      fontSize: 18,
      fontWeight: 500,
      color: "var(--text-primary)",
      marginBottom: 12
    }}>
        Log Mileage
      </h2>{" "}
      <div style={{
      display: "grid",
      gridTemplateColumns: isMobile ? "1fr" : "1fr 1fr 1fr",
      gap: 10
    }}>
        {" "}
        <div>
          {" "}
          <Field label="Date" className="min-w-0">
            <Input type="date" value={form.logDate} onChange={e => set("logDate", e.target.value)} disabled={saving} />
          </Field>{" "}
        </div>{" "}
        <div>
          {" "}
          <Field label="Odometer Start" className="min-w-0" error={startError}>
            <Input type="number" value={form.odometerStart} onChange={e => set("odometerStart", e.target.value)} disabled={saving} />
          </Field>{" "}
        </div>{" "}
        <div>
          {" "}
          <Field label="Odometer End" className="min-w-0" error={endError}>
            <Input type="number" value={form.odometerEnd} onChange={e => set("odometerEnd", e.target.value)} disabled={saving} />
          </Field>{" "}
        </div>{" "}
        <div>
          {" "}
          <Field label="Personal Miles" className="min-w-0" error={personalError}>
            <Input type="number" step="0.1" value={form.personalMiles} onChange={e => set("personalMiles", e.target.value)} disabled={saving} />
          </Field>{" "}
        </div>{" "}
        <div>
          {" "}
          <Field label="Fuel Gallons" className="min-w-0">
            <Input type="number" step="0.01" value={form.fuelGallons} onChange={e => set("fuelGallons", e.target.value)} disabled={saving} />
          </Field>{" "}
        </div>{" "}
        <div>
          {" "}
          <Field label="Fuel Cost ($)" className="min-w-0">
            <Input type="number" step="0.01" value={form.fuelCost} onChange={e => set("fuelCost", e.target.value)} disabled={saving} />
          </Field>{" "}
        </div>{" "}
        <div>
          {" "}
          <Field label="Jobs Serviced" className="min-w-0">
            <Input type="number" value={form.jobsServiced} onChange={e => set("jobsServiced", e.target.value)} disabled={saving} />
          </Field>{" "}
        </div>{" "}
        <div>
          {" "}
          <Field label="Logged By" className="min-w-0">
            <Input value={form.loggedBy} onChange={e => set("loggedBy", e.target.value)} disabled={saving} />
          </Field>{" "}
        </div>{" "}
        <div>
          {" "}
          <Field label="Notes" className="min-w-0">
            <Input value={form.notes} onChange={e => set("notes", e.target.value)} disabled={saving} />
          </Field>{" "}
        </div>{" "}
      </div>
      {valid && <div style={{
      marginTop: 10,
      fontSize: 14,
      color: "var(--text-tertiary)"
    }}>
          Total: {totalMiles} miles | Business:{" "}
          {totalMiles - personalMiles} miles | IRS
          Deduction:{" "}
          <span style={{
        color: "var(--text-primary)",
        fontWeight: 500
      }}>
            ${irsDeduction}
          </span>{" "}
        </div>}
      <div className="mt-3">
        <Button onClick={submit} disabled={saving || !valid} type="button" variant="primary" loading={saving} className="min-w-11">
          {"Save Mileage"}
        </Button>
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
                <TH style={{
                textAlign: "center",
                color: "var(--text-tertiary)"
              }}>
                  Condition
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
                  <TD>
                    <ConditionBar rating={c.condition_rating} />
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
                  <TD />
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
                      {s.is_overdue && <Badge tone="neutral">OVERDUE</Badge>}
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
