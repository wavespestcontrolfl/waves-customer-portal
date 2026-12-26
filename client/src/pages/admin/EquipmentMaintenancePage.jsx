import { Button, Field, Select, Badge, Card, ActionFeedback, Table, THead, TBody, TR, TH, TD, Input, Checkbox, useConfirmDialog } from "../../components/ui";
import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import useIsMobile from "../../hooks/useIsMobile";
import { Truck, Wrench, Droplets, Cog, RotateCw, Syringe, Leaf, ShieldCheck } from "lucide-react";
import { CompactStatDisclosure } from "../../components/admin/CompactStatSummary";
import { etDateString, formatETDate, formatETDateOnly } from "../../lib/timezone";
import EquipmentListFilters, { matchesEquipmentSearch } from "./EquipmentListFilters";
// admin-ui-standard: v1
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
  dethatcher: Leaf,
  topdresser: Leaf,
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
  const [reliability, setReliability] = useState([]);
  const [mileageSummary, setMileageSummary] = useState(null);
  const [dueSchedules, setDueSchedules] = useState([]);
  const [monthlyCosts, setMonthlyCosts] = useState([]);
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
      const [cRes, rRes, mRes, dRes, recRes] = await Promise.all([af("/admin/equipment-maintenance/analytics/costs"), af("/admin/equipment-maintenance/analytics/reliability"), af("/admin/equipment-maintenance/mileage/summary"), af("/admin/equipment-maintenance/schedules/due"), af("/admin/equipment-maintenance/records/recent?limit=100")]);
      setCosts(cRes.costs || []);
      setReliability(rRes.reliability || []);
      setMileageSummary(mRes);
      setDueSchedules(dRes.schedules || []);

      // Build monthly cost trend from recent records
      const byMonth = {};
      (recRes.records || []).forEach(r => {
        // The ET month the service happened in, like the record dates below:
        // the first 7 characters of the UTC timestamp put an evening service
        // on a month's last day into the next month.
        const at = r.performed_at ? new Date(r.performed_at) : null;
        const m = at && !Number.isNaN(at.getTime()) ? etDateString(at).slice(0, 7) : "";
        if (m) byMonth[m] = (byMonth[m] || 0) + parseFloat(r.total_cost || 0);
      });
      const months = Object.keys(byMonth).sort().slice(-6);
      setMonthlyCosts(months.map(m => ({
        month: m,
        cost: byMonth[m]
      })));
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
      {analyticsError && tab === "analytics" && <ActionFeedback error onRetry={loadAnalytics} className="mb-4">
          Could not load analytics: {analyticsError}
        </ActionFeedback>}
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
          Loading equipment analytics…
        </div>}
      {tab === "analytics" && !analyticsLoading && !analyticsError && <AnalyticsTab {...{
      costs,
      reliability,
      mileageSummary,
      dueSchedules,
      monthlyCosts,
      overview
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
// The job an alert is about: its stored title without the state in front, which AlertNote says.
const alertJob = (alert) => alert.title.replace(/^(OVERDUE|DUE SOON|Follow-up Due): /, "").replace(" — ", ", ");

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
          <span className="min-w-0 flex-1 text-14 text-ink-primary">
            {alertJob(a)}
            <AlertNote alert={a} />
          </span>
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

      {/* Stats */}
      {overview && <div className="mb-4">
        <CompactStatDisclosure label="Year-to-date totals" items={[
          !readOnly && { label: "YTD Maintenance", value: fmt(overview.ytd_maintenance_spend) },
          { label: "YTD Mileage", value: fmtN(Math.round(overview.ytd_total_miles)), sub: "miles" },
          !readOnly && { label: "YTD Fuel", value: fmt(overview.ytd_fuel_cost) },
          !readOnly && { label: "YTD IRS Deduction", value: fmt(overview.ytd_irs_deduction) },
        ]} />
      </div>}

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
      {/* One column on a phone; cards of at least 340 px on a wide screen. */}
      <div className="grid grid-cols-1 gap-3 md:grid-cols-[repeat(auto-fill,minmax(340px,1fr))]">
        {filtered.map(eq => <EquipmentCard key={eq.id} eq={eq} isExpanded={expandedId === eq.id} onToggle={() => setExpandedId(expandedId === eq.id ? null : eq.id)} showToast={showToast} loadFleet={loadFleet} readOnly={readOnly} />)}
      </div>
      {filtered.length === 0 && <div style={{
      color: "var(--text-tertiary)",
      textAlign: "center",
      padding: 40
    }}>
          No equipment found
        </div>}
    </>;
}

// ═══════════════════════════════════════════════════════════════════
// EQUIPMENT CARD + EXPANDED DETAIL
// ═══════════════════════════════════════════════════════════════════
// ═══════════════════════════════════════════════════════════════════
// EQUIPMENT CARD + EXPANDED DETAIL
// ═══════════════════════════════════════════════════════════════════
function EquipmentFormButton({ open, onClick, disabled, children }) {
  return (
    <Button type="button" variant={open ? "ghost" : "primary"} className="min-w-11" onClick={onClick} disabled={disabled}>
      {open ? "Cancel" : children}
    </Button>
  );
}

const EQUIPMENT_TONES = { lost: "alert" };
function EquipmentCard({
  eq,
  isExpanded,
  onToggle,
  showToast,
  loadFleet,
  readOnly = false
}) {
  const [formBusy, setFormBusy] = useState(false);
  const isMobile = useIsMobile(768);
  const [detail, setDetail] = useState(null);
  const [mileage, setMileage] = useState(null);
  const [openForm, setOpenForm] = useState(null);
  const recordForm = openForm === "record";
  const mileageForm = openForm === "mileage";
  const toggleForm = name => setOpenForm(current => current === name ? null : name);
  const [detailError, setDetailError] = useState(null);
  const [mileageError, setMileageError] = useState(null);
  // Retry bumps a counter in the effect's deps; a reply that lands after the
  // card collapsed or after a newer read started is ignored.
  const [detailReload, setDetailReload] = useState(0);
  const [mileageReload, setMileageReload] = useState(0);
  useEffect(() => {
    if (!isExpanded || detail) return undefined;
    let stale = false;
    setDetailError(null);
    af(`/admin/equipment-maintenance/${eq.id}`).then(d => {
      if (!stale) setDetail(d);
    }).catch(err => {
      if (!stale) setDetailError(err?.message || "Request failed");
    });
    return () => {
      stale = true;
    };
  }, [isExpanded, eq.id, detail, detailReload]);
  useEffect(() => {
    // The mileage log (personal miles, fuel cost, IRS deduction) is the
    // office's: a technician never asks for it.
    if (!isExpanded || eq.category !== "vehicle" || readOnly || mileage) return undefined;
    let stale = false;
    setMileageError(null);
    af(`/admin/equipment-maintenance/${eq.id}/mileage?limit=30`).then(m => {
      if (!stale) setMileage(m);
    }).catch(err => {
      if (!stale) setMileageError(err?.message || "Request failed");
    });
    return () => {
      stale = true;
    };
  }, [isExpanded, eq.id, eq.category, readOnly, mileage, mileageReload]);
  const nm = eq.next_maintenance;
  const overdue = nm && nm.is_overdue;
  return <Card style={{
    cursor: "pointer",
    transition: "border-color 0.2s",
    borderColor: overdue ? "var(--waves-ring-alert)" : isExpanded ? "var(--text-primary)" : "var(--border-default)",
    gridColumn: isExpanded ? "1 / -1" : undefined
  }} className="min-w-0 p-4 mb-3">
      {/* Card Header */}
      <Button onClick={onToggle} style={{
      display: "flex",
      gap: 12,
      alignItems: "flex-start"
    }} className="!h-auto w-full text-left whitespace-normal" aria-expanded={isExpanded} aria-controls={`equipment-detail-${eq.id}`} disabled={formBusy}>
        <span className="sr-only">{isExpanded ? "Collapse" : "Expand"} </span>
        <div style={{
        fontSize: 28,
        lineHeight: 1
      }}>
          <EquipmentCategoryIcon category={eq.category} size={24} />
        </div>{" "}
        <div style={{
        flex: 1,
        minWidth: 0
      }}>
          {" "}
          <div style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          flexWrap: "wrap"
        }}>
            {" "}
            <span style={{
            fontSize: 16,
            fontWeight: 500,
            color: "var(--text-primary)"
          }}>
              {eq.name}
            </span>{" "}
            {eq.status !== "active" && <Badge tone={EQUIPMENT_TONES[eq.status]}>{plainWords(eq.status)}</Badge>}{" "}
          </div>{" "}
          <div style={{
          fontSize: 14,
          color: "var(--text-tertiary)",
          marginTop: 2
        }}>
            {eq.asset_tag && <span style={{
            marginRight: 12
          }}>
                {eq.asset_tag}
              </span>}
            {eq.make && <span style={{
            marginRight: 12
          }}>
                {eq.make} {eq.model}
              </span>}
            {eq.year && <span>({eq.year})</span>}
          </div>{" "}
          <div style={{
          display: "flex",
          gap: 12,
          marginTop: 8,
          alignItems: "center",
          flexWrap: "wrap"
        }}>
            {" "}
            <div style={{
            flex: "1 1 100px",
            minWidth: 80
          }}>
              {" "}
              <ConditionBar rating={eq.condition_rating} />{" "}
            </div>
            {nm && <div style={{
            fontSize: 14,
            color: overdue ? "var(--waves-ring-alert)" : "var(--text-tertiary)"
          }}>
                {overdue ? "OVERDUE: " : "Next: "}
                {nm.task_name}
                {nm.next_due_at && <span> ({formatETDateOnly(nm.next_due_at)})</span>}
              </div>}
          </div>{" "}
          <div style={{
          display: "flex",
          gap: 12,
          marginTop: 4,
          fontSize: 14,
          color: "var(--text-tertiary)"
        }}>
            {eq.assigned_tech_name !== "Unassigned" && <span>Assigned: {eq.assigned_tech_name}</span>}
            {eq.current_miles > 0 && <span>{fmtN(eq.current_miles)} mi</span>}
            {parseFloat(eq.current_hours) > 0 && <span>{fmtN(eq.current_hours)} hrs</span>}
          </div>{" "}
        </div>{" "}
      </Button>
      {/* Expanded Detail */}
      {isExpanded && (detail ? <div style={{
      marginTop: 16,
      borderTop: "1px solid var(--border-default)",
      paddingTop: 16
    }} id={`equipment-detail-${eq.id}`}>
          {/* Equipment Info Grid */}
          <div style={{
        display: "grid",
        gridTemplateColumns: isMobile ? "1fr" : "1fr 1fr",
        gap: 12,
        marginBottom: 16
      }}>
            {" "}
            <InfoRow label="Serial" value={detail.equipment.serial_number} />{" "}
            <InfoRow label="VIN" value={detail.equipment.vin} />{" "}
            <InfoRow label="Purchase Date" value={detail.equipment.purchase_date ? formatETDateOnly(detail.equipment.purchase_date) : null} />{" "}
            {!readOnly && <InfoRow label="Purchase Price" value={detail.equipment.purchase_price ? fmt(detail.equipment.purchase_price) : null} />}{" "}
            <InfoRow label="Warranty" value={detail.equipment.warranty_expiration ? `Expires ${formatETDateOnly(detail.equipment.warranty_expiration)}` : null} />{" "}
            <InfoRow label="Engine" value={detail.equipment.engine_type} />{" "}
            <InfoRow label="Location" value={detail.equipment.location} />{" "}
            {!readOnly && <InfoRow label="Depreciation" value={detail.equipment.depreciation_method} />}{" "}
          </div>
          {/* Maintenance Schedules */}
          <div style={{
        marginBottom: 16
      }}>
            {" "}
            <div style={{
          fontSize: 14,
          fontWeight: 500,
          color: "var(--text-primary)",
          marginBottom: 8
        }}>
              Maintenance Schedules
            </div>{" "}
              <Table layout="records">
                <THead>
                  <TR style={{
                borderBottom: "1px solid var(--border-default)"
              }}>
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
                      Interval
                    </TH>
                    <TH style={{
                  textAlign: "left",
                  color: "var(--text-tertiary)"
                }}>
                      Next Due
                    </TH>
                    <TH style={{
                  textAlign: "left",
                  color: "var(--text-tertiary)"
                }}>
                      Priority
                    </TH>
                    {!readOnly && <TH style={{
                  textAlign: "right",
                  color: "var(--text-tertiary)"
                }}>
                      Est Cost
                    </TH>}
                  </TR>
                </THead>
                <TBody>
                  {(detail.schedules || []).map(s => {
                const intervals = [];
                if (s.interval_miles) intervals.push(`${fmtN(s.interval_miles)} mi`);
                if (s.interval_hours) intervals.push(`${s.interval_hours} hrs`);
                if (s.interval_days) intervals.push(`${s.interval_days} days`);
                if (s.interval_months) intervals.push(`${s.interval_months} mo`);
                return <TR key={s.id} style={{
                  borderBottom: "1px solid var(--border-default)",
                  background: s.is_overdue ? "var(--waves-tint-alert-bg)" : "transparent"
                }}>
                        <TD style={{
                    color: "var(--text-primary)"
                  }}>
                          {s.task_name}
                        </TD>
                        <TD data-label="Interval" style={{
                    color: "var(--text-tertiary)"
                  }}>
                          {intervals.join(" / ") || "--"}
                        </TD>
                        <TD data-label="Next due" className="sm:whitespace-nowrap" style={{
                    color: s.is_overdue ? "var(--waves-ring-alert)" : "var(--text-primary)"
                  }}>
                          {s.is_overdue && "OVERDUE "}
                          {s.next_due_at ? formatETDateOnly(s.next_due_at) : ""}
                          {s.next_due_miles ? ` / ${fmtN(s.next_due_miles)} mi` : ""}
                          {s.next_due_hours ? ` / ${s.next_due_hours} hrs` : ""}
                        </TD>
                        <TD data-label="Priority">
                          <Badge className="justify-self-start" tone={SEVERITY_TONES[s.priority] || "neutral"}>{s.priority}</Badge>
                        </TD>
                        {!readOnly && <TD data-label="Est. cost" align="right" className="whitespace-nowrap" style={{
                    color: "var(--text-primary)"
                  }}>
                          {s.estimated_cost ? fmt(s.estimated_cost) : "--"}
                        </TD>}
                      </TR>;
              })}
                </TBody>
              </Table>
          </div>
          {/* Action Buttons */}
          {!readOnly && <div style={{
        display: "flex",
        gap: 8,
        marginBottom: 16,
        flexWrap: "wrap"
      }}>
            {" "}
            <EquipmentFormButton onClick={() => toggleForm("record")} open={recordForm} disabled={formBusy}>
              Record Maintenance
            </EquipmentFormButton>
            {eq.category === "vehicle" && <EquipmentFormButton onClick={() => toggleForm("mileage")} open={mileageForm} disabled={formBusy}>
                Log Mileage
              </EquipmentFormButton>}
          </div>}
          <ReadRetry what="mileage" error={mileageError} onRetry={() => setMileageReload(n => n + 1)} className="mb-4" />
          {/* Record Maintenance Form */}
          {recordForm && <MaintenanceForm equipmentId={eq.id} schedules={detail.schedules || []} onDone={() => {
        setOpenForm(null);
        setDetail(null);
        loadFleet();
        showToast("Maintenance recorded");
      }} onPendingChange={setFormBusy} />}

          {/* Log Mileage Form */}
          {mileageForm && <MileageForm vehicleId={eq.id} currentMiles={eq.current_miles} onDone={() => {
        setOpenForm(null);
        setMileage(null);
        setMileageReload(n => n + 1);
        setDetail(null);
        loadFleet();
        showToast("Mileage logged");
      }} onPendingChange={setFormBusy} />}

          {/* Recent Maintenance History */}
          {(detail.recentRecords || []).length > 0 && <div style={{
        marginBottom: 16
      }}>
              {" "}
              <div style={{
          fontSize: 14,
          fontWeight: 500,
          color: "var(--text-primary)",
          marginBottom: 8
        }}>
                Maintenance History
              </div>{" "}
                <Table layout="records">
                  <THead>
                    <TR style={{
                borderBottom: "1px solid var(--border-default)"
              }}>
                      <TH style={{
                  textAlign: "left",
                  color: "var(--text-tertiary)"
                }}>
                        Date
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
                        Type
                      </TH>
                      <TH style={{
                  textAlign: "left",
                  color: "var(--text-tertiary)"
                }}>
                        By
                      </TH>
                      {!readOnly && <TH style={{
                  textAlign: "right",
                  color: "var(--text-tertiary)"
                }}>
                        Cost
                      </TH>}
                    </TR>
                  </THead>
                  <TBody>
                    {detail.recentRecords.slice(0, 10).map(r => <TR key={r.id} style={{
                borderBottom: "1px solid var(--border-default)"
              }}>
                        <TD className="whitespace-nowrap" style={{
                  color: "var(--text-primary)"
                }}>
                          {formatETDate(r.performed_at)}
                        </TD>
                        <TD data-label="Task" style={{
                  color: "var(--text-primary)"
                }}>
                          {r.task_name}
                        </TD>
                        <TD data-label="Type">
                          <Badge className="justify-self-start" tone="neutral">{r.maintenance_type}</Badge>
                        </TD>
                        <TD data-label="By" style={{
                  color: "var(--text-tertiary)"
                }}>
                          {r.performed_by || r.vendor_name || "--"}
                        </TD>
                        {!readOnly && <TD data-label="Cost" align="right" className="whitespace-nowrap" style={{
                  color: "var(--text-primary)"
                }}>
                          {fmt(r.total_cost)}
                        </TD>}
                      </TR>)}
                  </TBody>
                </Table>
            </div>}

          {/* Cost of Ownership */}
          {!readOnly && detail.costOfOwnership && <Card className="p-4 mb-3">
              {" "}
              <div style={{
          fontSize: 14,
          fontWeight: 500,
          color: "var(--text-primary)",
          marginBottom: 12
        }}>
                Cost of Ownership
              </div>{" "}
              <div style={{
          display: "grid",
          gridTemplateColumns: isMobile ? "1fr 1fr" : "repeat(4, 1fr)",
          gap: 12,
          fontSize: 14
        }}>
                {" "}
                <div>
                  <div style={{
              color: "var(--text-tertiary)"
            }}>
                    Purchase
                  </div>
                  <div style={{
              color: "var(--text-primary)",
              fontWeight: 500
            }}>
                    {fmt(detail.costOfOwnership.purchase_price)}
                  </div>
                </div>{" "}
                <div>
                  <div style={{
              color: "var(--text-tertiary)"
            }}>
                    Total Maintenance
                  </div>
                  <div style={{
              color: "var(--text-primary)",
              fontWeight: 500
            }}>
                    {fmt(detail.costOfOwnership.total_maintenance)}
                  </div>
                </div>{" "}
                <div>
                  <div style={{
              color: "var(--text-tertiary)"
            }}>
                    Total Fuel
                  </div>
                  <div style={{
              color: "var(--text-primary)",
              fontWeight: 500
            }}>
                    {fmt(detail.costOfOwnership.total_fuel)}
                  </div>
                </div>{" "}
                <div>
                  <div style={{
              color: "var(--text-tertiary)"
            }}>
                    Total Cost
                  </div>
                  <div style={{
              color: "var(--text-secondary)",
              fontWeight: 500
            }}>
                    {fmt(detail.costOfOwnership.total_cost)}
                  </div>
                </div>{" "}
                <div>
                  <div style={{
              color: "var(--text-tertiary)"
            }}>
                    Monthly Cost
                  </div>
                  <div style={{
              color: "var(--text-primary)",
              fontWeight: 500
            }}>
                    {fmt(detail.costOfOwnership.monthly_cost)}
                  </div>
                </div>{" "}
                <div>
                  <div style={{
              color: "var(--text-tertiary)"
            }}>
                    Age
                  </div>
                  <div style={{
              color: "var(--text-primary)",
              fontWeight: 500
            }}>
                    {detail.costOfOwnership.age_months} months
                  </div>
                </div>
                {detail.costOfOwnership.cost_per_mile && <div>
                    <div style={{
              color: "var(--text-tertiary)"
            }}>
                      Cost/Mile
                    </div>
                    <div style={{
              color: "var(--text-primary)",
              fontWeight: 500
            }}>
                      {fmt(detail.costOfOwnership.cost_per_mile)}
                    </div>
                  </div>}
                {detail.costOfOwnership.total_irs_deduction > 0 && <div>
                    <div style={{
              color: "var(--text-tertiary)"
            }}>
                      IRS Deduction
                    </div>
                    <div style={{
              color: "var(--text-primary)",
              fontWeight: 500
            }}>
                      {fmt(detail.costOfOwnership.total_irs_deduction)}
                    </div>
                  </div>}
              </div>{" "}
            </Card>}

          {/* Vehicle Mileage Section */}
          {!readOnly && mileage && mileage.logs && mileage.logs.length > 0 && <div style={{
        marginTop: 12
      }}>
              {" "}
              <div style={{
          fontSize: 14,
          fontWeight: 500,
          color: "var(--text-primary)",
          marginBottom: 8
        }}>
                Mileage Log
              </div>{" "}
              <div style={{
          display: "grid",
          gridTemplateColumns: isMobile ? "1fr 1fr" : "repeat(4, 1fr)",
          gap: 12,
          marginBottom: 12
        }}>
                {" "}
                <Card style={{
            padding: 12,
            textAlign: "center"
          }} className="p-4 mb-3">
                  {" "}
                  <div style={{
              fontSize: 14,
              color: "var(--text-tertiary)"
            }}>
                    Total Miles
                  </div>{" "}
                  <div style={{
              fontSize: 16,
              fontWeight: 500,
              color: "var(--text-primary)"
            }}>
                    {fmtN(Math.round(mileage.summary.total_miles))}
                  </div>{" "}
                </Card>{" "}
                <Card style={{
            padding: 12,
            textAlign: "center"
          }} className="p-4 mb-3">
                  {" "}
                  <div style={{
              fontSize: 14,
              color: "var(--text-tertiary)"
            }}>
                    Business Miles
                  </div>{" "}
                  <div style={{
              fontSize: 16,
              fontWeight: 500,
              color: "var(--text-primary)"
            }}>
                    {fmtN(Math.round(mileage.summary.business_miles))}
                  </div>{" "}
                </Card>{" "}
                <Card style={{
            padding: 12,
            textAlign: "center"
          }} className="p-4 mb-3">
                  {" "}
                  <div style={{
              fontSize: 14,
              color: "var(--text-tertiary)"
            }}>
                    Fuel Cost
                  </div>{" "}
                  <div style={{
              fontSize: 16,
              fontWeight: 500,
              color: "var(--text-secondary)"
            }}>
                    {fmt(mileage.summary.total_fuel_cost)}
                  </div>{" "}
                </Card>{" "}
                <Card style={{
            padding: 12,
            textAlign: "center"
          }} className="p-4 mb-3">
                  {" "}
                  <div style={{
              fontSize: 14,
              color: "var(--text-tertiary)"
            }}>
                    IRS Deduction
                  </div>{" "}
                  <div style={{
              fontSize: 16,
              fontWeight: 500,
              color: "var(--text-primary)"
            }}>
                    {fmt(mileage.summary.total_irs_deduction)}
                  </div>{" "}
                </Card>{" "}
              </div>
              {mileage.summary.avg_mpg && <div style={{
          fontSize: 14,
          color: "var(--text-tertiary)",
          marginBottom: 8
        }}>
                  Avg MPG: {mileage.summary.avg_mpg}
                </div>}
              <div style={{
          maxHeight: 420,
          overflowY: "auto"
        }}>
                {" "}
                <Table layout="records">
                  <THead>
                    <TR style={{
                borderBottom: "1px solid var(--border-default)",
                position: "sticky",
                top: 0,
                background: "var(--surface-primary)"
              }}>
                      <TH style={{
                  textAlign: "left",
                  color: "var(--text-tertiary)"
                }}>
                        Date
                      </TH>
                      <TH style={{
                  textAlign: "right",
                  color: "var(--text-tertiary)"
                }}>
                        Miles
                      </TH>
                      <TH style={{
                  textAlign: "right",
                  color: "var(--text-tertiary)"
                }}>
                        Biz %
                      </TH>
                      <TH style={{
                  textAlign: "right",
                  color: "var(--text-tertiary)"
                }}>
                        Fuel
                      </TH>
                      <TH style={{
                  textAlign: "right",
                  color: "var(--text-tertiary)"
                }}>
                        IRS Ded.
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
                    {mileage.logs.slice(0, 30).map(l => <TR key={l.id} style={{
                borderBottom: "1px solid var(--border-default)"
              }}>
                        <TD className="whitespace-nowrap" style={{
                  color: "var(--text-primary)"
                }}>
                          {formatETDateOnly(l.log_date)}
                        </TD>
                        <TD data-label="Miles" align="right" style={{
                  color: "var(--text-primary)"
                }}>
                          {l.total_miles}
                        </TD>
                        <TD data-label="Biz %" align="right" style={{
                  color: "var(--text-tertiary)"
                }}>
                          {l.business_pct}%
                        </TD>
                        <TD data-label="Fuel" align="right" className="whitespace-nowrap" style={{
                  color: "var(--text-primary)"
                }}>
                          {l.fuel_cost ? fmt(l.fuel_cost) : "--"}
                        </TD>
                        <TD data-label="IRS ded." align="right" className="whitespace-nowrap" style={{
                  color: "var(--text-primary)"
                }}>
                          {fmt(l.irs_deduction_amount)}
                        </TD>
                        <TD data-label="Jobs" align="right" style={{
                  color: "var(--text-tertiary)"
                }}>
                          {l.jobs_serviced || "--"}
                        </TD>
                      </TR>)}
                  </TBody>
                </Table>{" "}
              </div>{" "}
            </div>}
        </div> : <div style={{
      marginTop: 16,
      borderTop: "1px solid var(--border-default)",
      paddingTop: 16
    }} id={`equipment-detail-${eq.id}`}>
          <ReadRetry what="equipment details" error={detailError} onRetry={() => setDetailReload(n => n + 1)} pending={<div style={{
        fontSize: 14,
        color: "var(--text-tertiary)"
      }}>Loading equipment details…</div>} />
        </div>)}
    </Card>;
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
function InfoRow({
  label,
  value
}) {
  if (!value) return null;
  return <div style={{
    fontSize: 14
  }}>
      {" "}
      <span style={{
      color: "var(--text-tertiary)"
    }}>
        {label}:{" "}
      </span>{" "}
      <span style={{
      color: "var(--text-primary)"
    }}>
        {value}
      </span>{" "}
    </div>;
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
  return <Card style={{
    marginBottom: 16
  }} className="p-4 mb-3">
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
    </Card>;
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
  return <Card style={{
    marginBottom: 16
  }} className="p-4 mb-3">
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
    </Card>;
}

// ═══════════════════════════════════════════════════════════════════
// ANALYTICS TAB
// ═══════════════════════════════════════════════════════════════════
// ═══════════════════════════════════════════════════════════════════
// ANALYTICS TAB
// ═══════════════════════════════════════════════════════════════════
function AnalyticsTab({
  costs,
  reliability,
  mileageSummary,
  dueSchedules,
  monthlyCosts,
  overview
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
      {/* Monthly Cost Trend - SVG Bar Chart */}
      {monthlyCosts.length > 0 && <Card style={{
      marginBottom: 16
    }} className="p-4 mb-3">
          {" "}
          <div style={{
        fontSize: 16,
        fontWeight: 500,
        color: "var(--text-primary)",
        marginBottom: 12
      }}>
            Maintenance Cost Trend (Last 6 Months)
          </div>{" "}
          <CostBarChart data={monthlyCosts} />{" "}
        </Card>}

      {/* Reliability Ranking */}
      {reliability.length > 0 && <Card style={{
      marginBottom: 16
    }} className="p-4 mb-3">
          {" "}
          <div style={{
        fontSize: 16,
        fontWeight: 500,
        color: "var(--text-primary)",
        marginBottom: 12
      }}>
            Reliability Ranking (Downtime Hours)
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
                textAlign: "right",
                color: "var(--text-tertiary)"
              }}>
                    Incidents
                  </TH>
                  <TH style={{
                textAlign: "right",
                color: "var(--text-tertiary)"
              }}>
                    Downtime (hrs)
                  </TH>
                  <TH style={{
                textAlign: "right",
                color: "var(--text-tertiary)"
              }}>
                    Jobs Affected
                  </TH>
                  <TH style={{
                textAlign: "right",
                color: "var(--text-tertiary)"
              }}>
                    Revenue Impact
                  </TH>
                </TR>
              </THead>
              <TBody>
                {reliability.map(r => <TR key={r.id} style={{
              borderBottom: "1px solid var(--border-default)"
            }}>
                    <TD style={{
                color: "var(--text-primary)"
              }}>
                      <EquipmentCategoryIcon category={r.category} /> {r.name}{" "}
                      <span style={{
                  color: "var(--text-tertiary)",
                  fontSize: 14
                }}>
                        {r.asset_tag}
                      </span>
                    </TD>
                    <TD style={{
                color: "var(--text-primary)",
                textAlign: "right"
              }}>
                      {r.incident_count}
                    </TD>
                    <TD style={{
                color: "var(--waves-ring-alert)",
                textAlign: "right"
              }}>
                      {parseFloat(r.total_downtime_hours).toFixed(1)}
                    </TD>
                    <TD style={{
                color: "var(--text-primary)",
                textAlign: "right"
              }}>
                      {r.total_jobs_affected}
                    </TD>
                    <TD style={{
                color: "var(--text-secondary)",
                textAlign: "right"
              }}>
                      {fmt(r.total_revenue_impact)}
                    </TD>
                  </TR>)}
              </TBody>
            </Table>{" "}
          </div>{" "}
        </Card>}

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

// ═══════════════════════════════════════════════════════════════════
// SVG BAR CHART
// ═══════════════════════════════════════════════════════════════════
// ═══════════════════════════════════════════════════════════════════
// SVG BAR CHART
// ═══════════════════════════════════════════════════════════════════
function CostBarChart({
  data
}) {
  if (!data || data.length === 0) return null;
  const maxCost = Math.max(...data.map(d => d.cost), 1);
  const labelWidth = Math.max(80, fmt(maxCost).length * 8 + 16);
  const w = Math.max(600, labelWidth * (data.length + 1));
  const h = 200;
  const xStep = (w - labelWidth) / data.length;
  const barW = Math.min(60, xStep - 16);
  return <div role="region" aria-label="Monthly maintenance costs chart" tabIndex={0} className="overflow-x-auto u-focus-ring">
      <ul className="sr-only">
        {data.map(d => <li key={d.month}>{d.month}: {fmt(d.cost)}</li>)}
      </ul>
      <svg viewBox={`0 0 ${w} ${h + 30}`} aria-hidden="true" style={{
      display: "block",
      width: w,
      maxWidth: "none",
      height: h + 30
    }}>
        {/* Grid lines */}
        {[0, 0.25, 0.5, 0.75, 1].map(pct => {
        const y = h - pct * (h - 20);
        return <g key={pct}>
              {" "}
              <line x1={labelWidth} y1={y} x2={w} y2={y} stroke="var(--border-default)" strokeWidth={0.5} />{" "}
              <text x={labelWidth - 12} y={y + 4} fill="var(--text-tertiary)" fontSize={14} textAnchor="end">
                {fmt(maxCost * pct)}
              </text>{" "}
            </g>;
      })}
        {/* Bars */}
        {data.map((d, i) => {
        const barH = d.cost / maxCost * (h - 20);
        const x = labelWidth + i * xStep + (xStep - barW) / 2;
        const y = h - barH;
        return <g key={d.month}>
              {" "}
              <rect x={x} y={y} width={barW} height={barH} rx={4} fill="var(--text-primary)" opacity={0.8} />{" "}
              <text x={x + barW / 2} y={h + 22} fill="var(--text-tertiary)" fontSize={14} textAnchor="middle">
                {d.month.slice(5)}
              </text>{" "}
              <text x={x + barW / 2} y={y - 4} fill="var(--text-primary)" fontSize={14} textAnchor="middle">
                {fmt(d.cost)}
              </text>{" "}
            </g>;
      })}
      </svg>
    </div>;
}
