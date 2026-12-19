import { Button, Field, Input, Select, Textarea, Badge, Card, UiSurface, ActionFeedback, Tabs, TabList, Tab, Dialog, DialogHeader, DialogTitle, DialogBody, DialogFooter, Table, THead, TBody, TR, TH, TD } from "../../components/ui";
import { useState, useEffect, useCallback, useRef } from "react";
import useIsMobile from "../../hooks/useIsMobile";
import { useOutletContext, useSearchParams } from "react-router-dom";
import { BarChart3, Beaker, Calculator, ClipboardCheck, Plus, Wrench } from "lucide-react";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import useRenderedTabBeacon from "../../hooks/useRenderedTabBeacon";
import EquipmentMaintenancePage from "./EquipmentMaintenancePage";
import EquipmentCalibrationPanel from "./EquipmentCalibrationPanel";
const API_BASE = import.meta.env.VITE_API_URL || "/api";
// V2 token pass: teal/purple fold to zinc-900. Semantic green/amber/red preserved.
// STATUS_COLORS folds cleanly while keeping semantic green/amber/red distinct.

function adminFetch(path, options = {}) {
  return fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json"
    },
    ...options
  }).then(async r => {
    if (!r.ok) {
      // The server's refusal says what to do (resolve the alert, reload, move riders): show it.
      const body = await r.json().catch(() => ({}));
      throw new Error(body?.error || `HTTP ${r.status}`);
    }
    return r.json();
  });
}
const fmt = n => n != null ? "$" + Number(n).toLocaleString(undefined, {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2
}) : "—";
function toNumber(value) {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}
function normalizeJobCostSummary(summary) {
  if (!summary) return null;
  const overall = summary.overall || {};
  const totalJobs = toNumber(summary.totalJobs ?? overall.total_jobs) || 0;
  const totalRevenue = toNumber(overall.total_revenue);
  const totalCost = toNumber(overall.total_costs);
  const byServiceRows = summary.byServiceType ? Object.entries(summary.byServiceType).map(([serviceType, stats]) => ({
    serviceType,
    stats
  })) : (summary.by_service_type || []).map(row => ({
    serviceType: row.service_type || "Unspecified",
    stats: {
      count: toNumber(row.total_jobs) || 0,
      avgRevenue: toNumber(row.total_jobs) > 0 ? (toNumber(row.total_revenue) || 0) / toNumber(row.total_jobs) : 0,
      avgCost: toNumber(row.total_jobs) > 0 ? (toNumber(row.total_costs) || 0) / toNumber(row.total_jobs) : 0,
      avgMargin: toNumber(row.avg_margin) || 0
    }
  }));
  return {
    avgMargin: toNumber(summary.avgMargin ?? overall.avg_margin),
    avgRevenue: toNumber(summary.avgRevenue) ?? (totalJobs > 0 && totalRevenue != null ? totalRevenue / totalJobs : null),
    avgCost: toNumber(summary.avgCost) ?? (totalJobs > 0 && totalCost != null ? totalCost / totalJobs : null),
    totalJobs,
    byServiceType: Object.fromEntries(byServiceRows.map(({
      serviceType,
      stats
    }) => [serviceType, stats]))
  };
}
const EQ = {
  ink: "var(--text-primary, #09090B)",
  strong: "var(--text-primary, #18181B)",
  secondary: "var(--text-secondary, #52525B)",
  muted: "var(--text-tertiary, #71717A)",
  border: "var(--border-default, #E4E4E7)",
  red: "var(--status-red, #C8312F)"
};
const STATUS_COLORS = {
  active: EQ.strong,
  maintenance: EQ.secondary,
  retired: EQ.muted,
  sold: EQ.muted,
  lost: EQ.red,
  in_service: EQ.strong,
  pending: EQ.strong
};
const CAT_ICONS = {
  sprayer: "",
  pump: "",
  reel: "",
  spreader: "",
  dethatcher: "",
  backpack: "",
  vehicle: "",
  other: ""
};
const EQUIPMENT_SECTIONS = [{
  key: "assets",
  label: "Assets",
  Icon: Wrench
}, {
  key: "maintenance",
  label: "Maintenance",
  Icon: Wrench
}, {
  key: "analytics",
  label: "Analytics",
  Icon: BarChart3
}, {
  key: "tank-mixes",
  label: "Mixes",
  Icon: Beaker
}, {
  key: "job-costs",
  label: "Jobs",
  Icon: Calculator
}, {
  key: "calibrations",
  label: "Calibrations",
  Icon: ClipboardCheck
}];
const EQUIPMENT_TAB_ALIASES = {
  equipment: "assets",
  fleet: "maintenance",
  vehicles: "maintenance",
  mileage: "maintenance"
};
const EQUIPMENT_TAB_KEYS = new Set(EQUIPMENT_SECTIONS.map(s => s.key));
const EQUIPMENT_LEAF_BY_KEY = Object.fromEntries(EQUIPMENT_SECTIONS.map(s => [s.key, s]));

// The flat tab bar is grouped into ~4 parent sections, each revealing its leaf
// tabs in a sub-row. `tab` still holds the LEAF key, so every
// {tab === "..."} render block below is unchanged.
const EQUIPMENT_TAB_GROUPS = [{
  key: "assets",
  label: "Assets",
  Icon: Wrench,
  tabs: ["assets"]
}, {
  key: "maintenance",
  label: "Maintenance",
  Icon: Wrench,
  tabs: ["maintenance", "calibrations"]
}, {
  key: "tank-mixes",
  label: "Mixes",
  Icon: Beaker,
  tabs: ["tank-mixes"]
}, {
  key: "costs",
  label: "Costs",
  Icon: Calculator,
  tabs: ["job-costs", "analytics"]
}];
function normalizeEquipmentTab(value) {
  const key = EQUIPMENT_TAB_ALIASES[value] || value;
  return EQUIPMENT_TAB_KEYS.has(key) ? key : "assets";
}

// Job Costing + Analytics carry financial data (labor cost, margins) —
// owner-only under the 2026-08-25 role lockdown. Techs keep assets,
// maintenance, calibrations, and tank mixes.
const OWNER_ONLY_EQUIPMENT_TABS = new Set(["job-costs", "analytics"]);
// Hidden from the visible tab strip (owner 2026-12-01); direct ?tab= bookmarks
// still open Mixes, Jobs, and Analytics for authorized logins.
const HIDDEN_EQUIPMENT_GROUPS = new Set(["tank-mixes", "costs"]);
export default function EquipmentPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  // Server-verified role from the shell's Outlet context (never localStorage).
  const outletContext = useOutletContext();
  const isAdminRole = outletContext?.user?.role === "admin";
  const normalizeForRole = value => {
    const normalized = normalizeEquipmentTab(value);
    return !isAdminRole && OWNER_ONLY_EQUIPMENT_TABS.has(normalized) ? "assets" : normalized;
  };
  const visibleGroups = EQUIPMENT_TAB_GROUPS.filter(
    g => !HIDDEN_EQUIPMENT_GROUPS.has(g.key) && (isAdminRole || !g.tabs.every(t => OWNER_ONLY_EQUIPMENT_TABS.has(t))),
  );
  const [tab, setTab] = useState(() => normalizeForRole(searchParams.get("tab")));
  const [toast, setToast] = useState("");
  const [editing, setEditing] = useState(null);
  const showToast = m => {
    setToast(m);
    setTimeout(() => setToast(""), 3500);
  };
  const activeGroup = visibleGroups.find(g => g.tabs.includes(tab)) || visibleGroups[0];
  const selectLeaf = nextTab => {
    const normalized = normalizeForRole(nextTab);
    const params = new URLSearchParams(searchParams);
    if (normalized === "assets") params.delete("tab");else params.set("tab", normalized);
    setTab(normalized);
    setSearchParams(params, {
      replace: true
    });
  };
  const handleSectionChange = key => {
    const g = visibleGroups.find(x => x.key === key);
    if (g) selectLeaf(g.tabs[0]);
  };
  useEffect(() => {
    const nextTab = normalizeForRole(searchParams.get("tab"));
    setTab(current => current === nextTab ? current : nextTab);
    // eslint reads only errors here; normalizeForRole is stable per role.
  }, [searchParams, isAdminRole]);

  // Report the leaf that actually RENDERS: /admin/equipment falls back to
  // 'assets' and legacy links (?tab=fleet) normalize to 'maintenance' —
  // the raw ?tab= beacon can't see either (Codex #2961 r19).
  useRenderedTabBeacon("/admin/equipment", tab, [searchParams]);
  return <UiSurface density="comfortable" className="ui-workspace text-ui-body text-zinc-900">
      {" "}
      <AdminCommandHeader title="Equipment" icon={Wrench} sections={visibleGroups.map(g => ({
      key: g.key,
      label: g.label,
      Icon: g.Icon
    }))} activeKey={activeGroup.key} onSectionChange={handleSectionChange} ariaLabel="Equipment section" navGridClassName="grid-cols-2 lg:grid-cols-4" action={tab === "assets" && isAdminRole ? {
      label: "Add Equipment",
      icon: Plus,
      onClick: event => {
        event.currentTarget.focus({
          preventScroll: true
        });
        setEditing({
          ...EMPTY_EQUIP
        });
      }
    } : null} variant="workspace" />
      {activeGroup.tabs.length > 1 && <Tabs value={tab} onValueChange={selectLeaf} className="mb-4" variant="section">
          <TabList aria-label={`${activeGroup.label} views`} scrollable>
            {activeGroup.tabs.map(key => {
          const leaf = EQUIPMENT_LEAF_BY_KEY[key];
          const LeafIcon = leaf.Icon;
          return <Tab key={key} value={key} className="inline-flex items-center gap-2">
                  <LeafIcon size={14} strokeWidth={1.9} aria-hidden />
                  {leaf.label}
                </Tab>;
        })}
          </TabList>
        </Tabs>}
      {/* Equipment is READ-ONLY for a technician (staff allow-list, 2026-10-02):
          create/edit, maintenance logging, mileage, alert resolution and mix
          recalculation are owner-only writes, and so are calibration entry
          and verification (owner 2026-10-03: not set up yet). */}
      {tab === "assets" && <EquipmentTab showToast={showToast} editing={editing} setEditing={setEditing} canEdit={isAdminRole} />}
      {tab === "maintenance" && <EquipmentMaintenancePage key="maintenance" embedded initialTab="fleet" readOnly={!isAdminRole} />}
      {tab === "analytics" && isAdminRole && <EquipmentMaintenancePage key="analytics" embedded initialTab="analytics" />}
      {tab === "tank-mixes" && <TankMixTab showToast={showToast} canEdit={isAdminRole} />}
      {tab === "job-costs" && isAdminRole && <JobCostTab />}
      {tab === "calibrations" && <EquipmentCalibrationPanel readOnly={!isAdminRole} />}
      {toast && <Card role="status" className="pointer-events-none fixed z-[300] right-4 bottom-[calc(80px+env(safe-area-inset-bottom))] sm:bottom-5 max-w-[calc(100vw-32px)] px-4 py-3">
          {toast}
        </Card>}
    </UiSurface>;
}

// ── Equipment Tab ──

// ── Equipment Tab ──
// tool and safety: hand tools and PPE that ride on a truck (the truck kit,
// docs/tool-inventory-tracker-scope.md); the Fleet icon map already knew them.
const CATEGORIES = ["sprayer", "pump", "reel", "spreader", "dethatcher", "backpack", "tool", "safety", "vehicle", "other"];
const STATUSES = ["active", "maintenance", "retired", "sold", "lost"];
// Where an item is kept when it is not in use; the values the seeds use.
const LOCATIONS = ["van", "storage", "field"];
const EMPTY_EQUIP = {
  name: "",
  category: "other",
  make: "",
  model: "",
  serial_number: "",
  asset_tag: "",
  location: "van",
  assigned_vehicle_id: "",
  kit_key: "",
  condition_rating: 8,
  purchase_date: "",
  purchase_price: "",
  current_hours: "",
  next_service_hours: "",
  next_service_type: "",
  assigned_to: "",
  status: "active",
  book_value: "",
  notes: ""
};
const vehicleLabel = v => [v.asset_tag, v.name].filter(Boolean).join(" · ");
// The detail cells under an asset's name. Each shows only when the row
// carries its value; the first two keep their darker ink.
const ASSET_DETAIL_CELLS = [{
  label: "Hours:",
  show: e => e.current_hours > 0,
  value: e => e.current_hours,
  color: EQ.ink
}, {
  label: "Cost:",
  money: true,
  show: e => e.purchase_price > 0,
  value: e => fmt(e.purchase_price),
  color: EQ.strong
}, {
  label: "Book:",
  money: true,
  show: e => e.book_value > 0,
  value: e => fmt(e.book_value)
}, {
  label: "Last Svc:",
  show: e => Boolean(e.last_service_date),
  value: e => new Date(e.last_service_date).toLocaleDateString()
}, {
  label: "Condition:",
  show: e => e.condition_rating != null,
  value: e => `${e.condition_rating}/10`
}, {
  label: "Kept:",
  show: e => Boolean(e.location),
  value: e => e.location
}];
// The row as the edit dialog holds it (blanks for nulls, the loaded truck,
// status and version for the stale-form checks).
const editableRow = e => ({
    ...e,
    purchase_date: e.purchase_date ? String(e.purchase_date).split("T")[0] : "",
    purchase_price: e.purchase_price ?? "",
    current_hours: e.current_hours ?? "",
    next_service_hours: e.next_service_hours ?? "",
    book_value: e.book_value ?? "",
    asset_tag: e.asset_tag ?? "",
    location: e.location ?? "",
    assigned_vehicle_id: e.assigned_vehicle_id ?? "",
    assigned_to: e.assigned_to ?? "",
    kit_key: e.kit_key ?? "",
    expected_status: e.status ?? null,
    expected_assigned_vehicle_id: e.assigned_vehicle_id ?? null,
    expected_updated_at: e.updated_at ?? null,
    condition_rating: e.condition_rating ?? ""
                });
// Tag, truck and holder on one line; empty when the row carries none.
const custodyLine = e => [e.asset_tag, e.assigned_vehicle_name && `Truck: ${e.assigned_vehicle_name}`, e.assigned_to && `Holder: ${e.assigned_tech_name}`].filter(Boolean).join(" · ");
function formatSpecValue(value) {
  if (value == null) return "";
  if (Array.isArray(value)) {
    return value.map(formatSpecValue).filter(Boolean).join(", ");
  }
  if (typeof value === "object") {
    return Object.entries(value)
      .map(([k, v]) => {
        const text = formatSpecValue(v);
        return text ? `${k.replace(/_/g, " ")}: ${text}` : "";
      })
      .filter(Boolean)
      .join(", ");
  }
  return String(value).trim();
}
function parseSpecEntries(specs) {
  if (!specs) return [];
  let parsed = specs;
  if (typeof specs === "string") {
    try {
      parsed = JSON.parse(specs);
    } catch {
      return [];
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  return Object.entries(parsed)
    .map(([k, v]) => [k, k.replace(/_/g, " "), formatSpecValue(v)])
    .filter(([, , text]) => text !== "");
}
function EquipmentTab({
  showToast,
  editing,
  setEditing,
  canEdit = true
}) {
  const actionRef = useRef(false);
  const [actionError, setActionError] = useState("");
  const isMobile = useIsMobile(640);
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState("");
  // Holder picker options (admin only: the dialog is admin only). A failed
  // read leaves the picker with the current holder alone.
  const [technicians, setTechnicians] = useState([]);
  // Kit key suggestions: the keyed checklist items and the keys already in use
  // (admin only, with the dialog). A failed read leaves plain typing.
  // The Kit key field shows once the vocabulary read answers; a failed read
  // leaves the field away (fail closed).
  const [kitKeys, setKitKeys] = useState({ enabled: false, keys: [] });
  // "" = every row, a vehicle id = that truck's roster, "none" = on no truck.
  const [vehicleFilter, setVehicleFilter] = useState("");
  const loadSeq = useRef(0);
  const reload = useCallback(async () => {
    const seq = ++loadSeq.current;
    setLoading(true);
    setLoadError("");
    try {
      const d = await adminFetch("/admin/equipment/equipment");
      if (seq === loadSeq.current) setItems(d.equipment || []);
    } catch (error) {
      if (seq === loadSeq.current) setLoadError(error.message);
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, []);
  useEffect(() => {
    reload();
    return () => {
      loadSeq.current += 1;
    };
  }, [reload]);
  useEffect(() => {
    if (!canEdit) return undefined;
    let cancelled = false;
    adminFetch("/admin/timetracking/technicians").then(d => {
      if (!cancelled) setTechnicians((d.technicians || []).filter(t => t.employment_status === "active"));
    }).catch(() => {
      if (!cancelled) setTechnicians([]);
    });
    adminFetch("/admin/equipment/kit-keys").then(d => {
      if (!cancelled) setKitKeys(d?.enabled === true ? { enabled: true, keys: d.keys || [] } : { enabled: false, keys: [] });
    }).catch(() => {
      if (!cancelled) setKitKeys({ enabled: false, keys: [] });
    });
    return () => {
      cancelled = true;
    };
  }, [canEdit]);
  useEffect(() => setActionError(""), [editing?.id, !!editing]);
  // Receipt link (inventory agent bell): ?receipt_line=<id>
  // with new=1&name=… opens a new-row dialog with the name filled in, or
  // with edit=<row id> opens that row; the save carries receipt_line_id so
  // the purchase is filed under the row. Opened once per link, admin only.
  const [searchParams, setSearchParams] = useSearchParams();
  const receiptLineId = searchParams.get("receipt_line") || "";
  const openedReceipt = useRef("");
  useEffect(() => {
    if (!canEdit || !receiptLineId || loading || openedReceipt.current === receiptLineId) return;
    const editId = searchParams.get("edit");
    const row = editId ? items.find(e => e.id === editId) : null;
    if (editId && !row) return;
    openedReceipt.current = receiptLineId;
    setEditing(row ? { ...editableRow(row), receipt_line_id: receiptLineId } : { ...EMPTY_EQUIP, category: "tool", name: (searchParams.get("name") || "").slice(0, 200), receipt_line_id: receiptLineId });
  }, [canEdit, receiptLineId, loading, items, searchParams, setEditing]);
  const clearReceiptLink = () => {
    const params = new URLSearchParams(searchParams);
    ["receipt_line", "edit", "new", "name"].forEach(k => params.delete(k));
    setSearchParams(params, { replace: true });
  };
  // Only a live truck can carry a kit: a retired, sold or lost vehicle is never offered.
  const vehicles = items.filter(e => e.category === "vehicle" && !["retired", "sold", "lost"].includes(e.status));
  const visibleItems = vehicleFilter === "" ? items : vehicleFilter === "none" ? items.filter(e => !e.assigned_vehicle_id && e.category !== "vehicle") : items.filter(e => e.assigned_vehicle_id === vehicleFilter);
  const save = async () => {
    if (actionRef.current) return;
    actionRef.current = true;
    setActionError("");
    try {
      if (!editing.name?.trim()) return setActionError("Name is required");
      setSaving(true);
      try {
        const payload = {
          ...editing
        };
        ["purchase_price", "current_hours", "next_service_hours", "book_value", "condition_rating"].forEach(k => {
          payload[k] = payload[k] === "" || payload[k] == null ? null : Number(payload[k]);
        });
        ["assigned_to", "assigned_vehicle_id", "asset_tag", "location", "kit_key"].forEach(k => {
          if (payload[k] === "" || payload[k] == null) payload[k] = null;
        });
        if (!payload.purchase_date) payload.purchase_date = null;
        // No Kit key field without the vocabulary read: never send the column back.
        if (!kitKeys.enabled) delete payload.kit_key;
        if (!payload.receipt_line_id) delete payload.receipt_line_id;
        if (editing.id) {
          await adminFetch(`/admin/equipment/equipment/${editing.id}`, {
            method: "PUT",
            body: JSON.stringify(payload)
          });
          showToast("Equipment updated");
        } else {
          await adminFetch("/admin/equipment/equipment", {
            method: "POST",
            body: JSON.stringify(payload)
          });
          showToast("Equipment added");
        }
        if (editing.receipt_line_id) clearReceiptLink();
        setEditing(null);
        await reload();
      } catch (e) {
        setActionError(`Failed: ${e.message}`);
      } finally {
        setSaving(false);
      }
    } finally {
      actionRef.current = false;
    }
  };
  if (loading && !items.length) return <div style={{
    color: EQ.muted,
    padding: 40,
    textAlign: "center"
  }}>
        Loading equipment...
      </div>;
  return <>
      {loadError && <ActionFeedback error onRetry={reload} className="mb-4">
          Could not load equipment: {loadError}
          {items.length > 0 && " Showing previously loaded equipment."}
        </ActionFeedback>}
      {!loading && !loadError && items.length === 0 && <Card className="p-6 text-zinc-500">
          No equipment recorded. Use Add Equipment to record an asset.
        </Card>}{" "}
      {vehicles.length > 0 && <Field label="Truck" className="mb-3 max-w-xs">
          <Select value={vehicleFilter} onChange={ev => setVehicleFilter(ev.target.value)}>
            <option value="">All equipment</option>
            {vehicles.map(v => <option key={v.id} value={v.id}>{vehicleLabel(v)}</option>)}
            <option value="none">Not on a truck</option>
          </Select>
        </Field>}
      {!loading && !loadError && items.length > 0 && visibleItems.length === 0 && <Card className="p-6 text-zinc-500">
          Nothing matches this truck.
        </Card>}
      <div style={{
      display: "grid",
      gridTemplateColumns: isMobile ? "1fr" : "repeat(auto-fill, minmax(300px, 1fr))",
      gap: 12
    }}>
        {visibleItems.map(e => {
        const hoursLeft = e.next_service_hours ? e.next_service_hours - (e.current_hours || 0) : null;
        const needsService = hoursLeft !== null && hoursLeft <= 10;
        const specEntries = parseSpecEntries(e.specs);
        return <Card key={e.id} style={{
          marginBottom: 0,
          borderLeft: `3px solid ${STATUS_COLORS[e.status] || EQ.muted}`
        }} className="min-w-0 [overflow-wrap:anywhere] p-4 mb-3">
              {" "}
              <div style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "flex-start",
            marginBottom: 8,
            gap: 8
          }}>
                {" "}
                <div style={{
              minWidth: 0,
              flex: 1
            }}>
                  {" "}
                  <div style={{
                fontSize: 14,
                fontWeight: 500,
                color: EQ.ink
              }}>
                    {CAT_ICONS[e.category] || ""} {e.name}
                  </div>{" "}
                  <div style={{
                fontSize: 14,
                color: EQ.muted
              }}>
                    {[e.make, e.model].filter(Boolean).join(" ")}
                  </div>{" "}
                  {custodyLine(e) && <div style={{
                fontSize: 14,
                color: EQ.secondary
              }}>
                      {custodyLine(e)}
                    </div>}{" "}
                </div>{" "}
                <div style={{
              display: "flex",
              gap: 6,
              alignItems: "center",
              flexShrink: 0
            }}>
                  {" "}
                  <Badge tone={STATUS_COLORS[e.status] === EQ.red ? "alert" : "neutral"}>
                    {e.status}
                  </Badge>{" "}
                  {canEdit && <Button onClick={event => {
                event.currentTarget.focus({
                  preventScroll: true
                });
                setEditing(editableRow(e));
              }} type="button" variant="secondary" className="min-w-11" disabled={saving}>
                    Edit
                  </Button>}{" "}
                </div>{" "}
              </div>{" "}
              <div style={{
            display: "grid",
            gridTemplateColumns: "1fr 1fr",
            gap: 4,
            fontSize: 14
          }}>
                {ASSET_DETAIL_CELLS.filter(cell => (canEdit || !cell.money) && cell.show(e)).map(cell => <div key={cell.label}>
                    <span style={{
                color: EQ.muted
              }}>
                      {cell.label}
                    </span>{" "}
                    <span style={cell.color ? {
                color: cell.color
              } : undefined}>
                      {cell.value(e)}
                    </span>
                  </div>)}
              </div>
              {specEntries.length > 0 && <div className="mt-2 flex flex-wrap gap-1">
                  {specEntries.map(([key, label, value]) => <Badge key={key} tone="neutral" className="max-w-full whitespace-normal [overflow-wrap:anywhere]">
                      {label}: {value}
                    </Badge>)}
                </div>}
              {needsService && <div style={{
            marginTop: 8,
            fontSize: 14,
            color: EQ.secondary,
            fontWeight: 500
          }}>
                  Service due in {Math.round(hoursLeft)} hours —{" "}
                  {e.next_service_type}
                </div>}
            </Card>;
      })}
      </div>
      {editing && <EquipmentEditModal equipment={editing} vehicles={vehicles} technicians={technicians} kitKeys={kitKeys} onChange={setEditing} onClose={() => setEditing(null)} onSave={save} saving={saving} error={actionError} />}
    </>;
}
function EquipmentEditModal({
  equipment: e,
  vehicles = [],
  technicians = [],
  kitKeys = { enabled: false, keys: [] },
  onChange,
  onClose,
  onSave,
  saving,
  error
}) {
  // A select over { value, label } options; the current value is kept as an
  // option when it is not in the list (an inactive holder, a seeded location).
  const choice = (key, label, options) => {
    const current = e[key] ?? "";
    const known = options.some(o => o.value === current);
    return <Field label={label} className="min-w-0">
        <Select value={current} onChange={ev => onChange({
        ...e,
        [key]: ev.target.value
      })} disabled={saving}>
          {options.map(o => <option key={o.value} value={o.value}>
              {o.label}
            </option>)}
          {!known && current !== "" && <option value={current}>{key === "assigned_to" ? e.assigned_tech_name || "Current holder" : current}</option>}
        </Select>
      </Field>;
  };
  const truckOptions = [{
    value: "",
    label: "Not on a truck"
  }, ...vehicles.filter(v => v.id !== e.id).map(v => ({
    value: v.id,
    label: vehicleLabel(v)
  }))];
  const holderOptions = [{
    value: "",
    label: "Unassigned"
  }, ...technicians.map(t => ({
    value: t.id,
    label: t.name
  }))];
  const locationOptions = [{
    value: "",
    label: "Not set"
  }, ...LOCATIONS.map(l => ({
    value: l,
    label: l
  }))];
  // A row that becomes a vehicle stops riding on a truck: the Truck picker
  // hides, so its stale value must not ride along on save.
  const setField = (key, value) => onChange({
    ...e,
    [key]: value,
    ...(key === "category" && value === "vehicle" ? { assigned_vehicle_id: null } : {})
  });
  const field = (key, label, type = "text", opts = null) => <Field label={label} className="min-w-0">
      {opts ? <Select value={e[key] ?? ""} onChange={ev => setField(key, ev.target.value)} disabled={saving}>
          {opts.map(o => <option key={o} value={o}>
              {o}
            </option>)}
        </Select> : type === "textarea" ? <Textarea value={e[key] ?? ""} onChange={ev => onChange({
      ...e,
      [key]: ev.target.value
    })} rows={3} disabled={saving} /> : <Input type={type} value={e[key] ?? ""} onChange={ev => onChange({
      ...e,
      [key]: ev.target.value
    })} disabled={saving} />}
    </Field>;
  return <Dialog open onClose={() => {
    if (!saving) onClose();
  }} size="lg">
      <DialogHeader>
        <DialogTitle>{e.id ? "Edit Equipment" : "Add Equipment"}</DialogTitle>
      </DialogHeader>
      <DialogBody>
        {error && <ActionFeedback error className="mb-4">
            {error}
          </ActionFeedback>}
        {e.receipt_line_id && <p className="mb-3 text-sm text-zinc-600">This save files a purchase receipt line under the item.</p>}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {field("name", "Name *")}
          {field("category", "Category", "text", CATEGORIES)}
          {field("make", "Make")}
          {field("model", "Model")}
          {field("serial_number", "Serial #")}
          {field("asset_tag", "Asset tag")}
          {field("status", "Status", "text", STATUSES)}
          {e.category !== "vehicle" && choice("assigned_vehicle_id", "Truck", truckOptions)}
          {kitKeys.enabled && e.category !== "vehicle" && <Field label="Kit key" help="What this tool is, matching the checklist item it satisfies" className="min-w-0">
              <Input list="equipment-kit-keys" value={e.kit_key ?? ""} onChange={ev => onChange({
          ...e,
          kit_key: ev.target.value
        })} disabled={saving} />
            </Field>}
          {choice("location", "Kept", locationOptions)}
          {field("condition_rating", "Condition (1 to 10)", "number")}
          {field("purchase_date", "Purchase Date", "date")}
          {field("purchase_price", "Purchase Price ($)", "number")}
          {field("current_hours", "Current Hours", "number")}
          {field("book_value", "Book Value ($)", "number")}
          {field("next_service_hours", "Next Service @ Hours", "number")}
          {field("next_service_type", "Next Service Type")}
          {choice("assigned_to", "Assigned To", holderOptions)}
        </div>
        <div className="mt-3">{field("notes", "Notes", "textarea")}</div>
        <datalist id="equipment-kit-keys">
          {kitKeys.keys.map(k => <option key={k.kit_key} value={k.kit_key}>
              {k.label}
            </option>)}
        </datalist>
      </DialogBody>
      <DialogFooter className="grid grid-cols-2">
        <Button variant="secondary" disabled={saving} onClick={onClose}>
          Cancel
        </Button>
        <Button loading={saving} disabled={saving} onClick={onSave}>
          Save
        </Button>
      </DialogFooter>
    </Dialog>;
}

// ── Tank Mix Tab ──
// ── Tank Mix Tab ──
function TankMixTab({
  showToast,
  canEdit = true
}) {
  const actionRef = useRef(false);
  const [actionError, setActionError] = useState("");
  const [pendingAction, setPendingAction] = useState("");
  const isMobile = useIsMobile(640);
  const [mixes, setMixes] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const loadRequest = useRef(0);
  const mounted = useRef(false);
  const loadMixes = useCallback(async () => {
    const request = ++loadRequest.current;
    setLoading(true);
    setLoadError(false);
    try {
      const d = await adminFetch("/admin/equipment/tank-mixes");
      if (mounted.current && request === loadRequest.current) setMixes(d.tank_mixes || d.mixes || []);
    } catch {
      if (mounted.current && request === loadRequest.current) setLoadError(true);
    } finally {
      if (mounted.current && request === loadRequest.current) setLoading(false);
    }
  }, []);
  useEffect(() => {
    mounted.current = true;
    void loadMixes();
    return () => {
      mounted.current = false;
      loadRequest.current += 1;
    };
  }, [loadMixes]);
  const recalculate = async id => {
    if (actionRef.current) return;
    actionRef.current = true;
    setActionError("");
    setPendingAction(id);
    try {
      try {
        await adminFetch(`/admin/equipment/tank-mixes/${id}/recalculate`, {
          method: "POST"
        });
        if (!mounted.current) return;
        showToast("Costs recalculated from current inventory prices");
        await loadMixes();
      } catch (e) {
        if (mounted.current) setActionError(`Failed: ${e.message}`);
      }
    } finally {
      actionRef.current = false;
      setPendingAction("");
    }
  };
  if (loading && mixes.length === 0) return <div style={{
    color: EQ.muted,
    padding: 40,
    textAlign: "center"
  }}>
        Loading tank mixes...
      </div>;
  return <div>
      {actionError && <ActionFeedback error className="mb-4">
          {actionError}
        </ActionFeedback>}
      {loadError && <Card role="alert" style={{
      color: EQ.red,
      fontSize: 14
    }} className="p-4 mb-3">
          Could not load tank mixes.
          {mixes.length > 0 && (canEdit ? " Showing previously loaded mixes; costs may be out of date." : " Showing previously loaded mixes.")}
          <Button onClick={loadMixes} aria-label="Retry tank mixes" style={{
        marginLeft: 12
      }} type="button" variant="primary" className="min-w-11" disabled={!!pendingAction}>
            Retry
          </Button>
        </Card>}
      {loading && <div role="status" style={{
      color: EQ.muted
    }}>
          Refreshing tank mixes...
        </div>}
      {mixes.length === 0 ? !loadError && <Card style={{
      textAlign: "center",
      padding: 40,
      color: EQ.muted
    }} className="p-4 mb-3">
              No tank mixes configured yet. Add your standard mixes to track
              costs per application.
            </Card> : mixes.map(m => {
      const products = typeof m.products === "string" ? JSON.parse(m.products) : m.products || [];
      return <Card key={m.id} className="p-4 mb-3">
                {" "}
                <div style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          marginBottom: 12
        }}>
                  {" "}
                  <div>
                    {" "}
                    <div style={{
              fontSize: 15,
              fontWeight: 500,
              color: EQ.ink
            }}>
                      {m.name}
                    </div>{" "}
                    <div style={{
              fontSize: 14,
              color: EQ.muted
            }}>
                      {m.service_type} · {m.tank_size_gal}gal tank · covers{" "}
                      {(m.coverage_sqft || 0).toLocaleString()} sqft
                    </div>{" "}
                  </div>{" "}
                  <div style={{
            display: "flex",
            gap: 8,
            alignItems: "center"
          }}>
                    {" "}
                    {canEdit && <div style={{
              textAlign: "right"
            }}>
                      {" "}
                      <div style={{
                fontSize: 18,
                fontWeight: 500,
                color: m.cost_incomplete ? EQ.secondary : EQ.strong
              }} className="u-nums">
                        {fmt(m.cost_per_tank)}/tank
                      </div>{" "}
                      <div style={{
                fontSize: 14,
                color: EQ.muted
              }} className="u-nums">
                        {fmt(m.cost_per_1000sf)}/1000sf
                      </div>{" "}
                      {m.cost_incomplete && <div style={{
                fontSize: 14,
                color: EQ.secondary
              }}>
                          incomplete — unpriced component excluded
                        </div>}{" "}
                    </div>}{" "}
                    {canEdit && <Button onClick={() => recalculate(m.id)} type="button" variant="secondary" className="min-w-11" disabled={!!pendingAction} loading={pendingAction === m.id}>
                      Recalc
                    </Button>}{" "}
                  </div>{" "}
                </div>{" "}
                <div style={{
          overflowX: "auto",
          WebkitOverflowScrolling: "touch"
        }}>
                  {" "}
                  <Table style={{
            minWidth: isMobile ? 400 : undefined
          }}>
                    <THead>
                      <TR>
                        {["Product", "Rate/1000sf", "Oz/Tank", ...(canEdit ? ["Cost"] : [])].map(h => <TH key={h} style={{
                  color: EQ.muted,
                  textAlign: "left"
                }}>
                              {h}
                            </TH>)}
                      </TR>
                    </THead>
                    <TBody>
                      {products.map((p, i) => <TR key={i}>
                          <TD style={{
                  color: EQ.ink
                }}>
                            {p.product_name}
                          </TD>
                          <TD nums>
                            {p.rate_per_1000sf} {p.rate_unit}
                          </TD>
                          <TD nums>{p.oz_per_tank}</TD>
                          {canEdit && <TD style={{
                  color: EQ.strong
                }} nums>
                            {fmt(p.cost)}
                          </TD>}
                        </TR>)}
                    </TBody>
                  </Table>{" "}
                </div>{" "}
              </Card>;
    })}
    </div>;
}

// ── Job Cost Tab ──
// ── Job Cost Tab ──
function JobCostTab() {
  const isMobile = useIsMobile(640);
  const [summary, setSummary] = useState(null);
  const [costs, setCosts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [readError, setReadError] = useState("");
  const [listError, setListError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setLoading(true);
    setReadError("");
    setListError("");
    Promise.allSettled([adminFetch("/admin/equipment/job-costs/summary"), adminFetch("/admin/equipment/job-costs?limit=30")]).then(([s, c]) => {
      if (!active) return;
      if (s.status === "fulfilled") {
        setSummary(normalizeJobCostSummary(s.value));
      } else {
        setReadError(s.reason?.message || "Request failed");
      }
      if (c.status === "fulfilled") {
        setCosts(c.value.job_costs || c.value.costs || []);
      } else {
        setListError(c.reason?.message || "Request failed");
      }
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => {
      active = false;
    };
  }, [attempt]);
  const retry = () => setAttempt(v => v + 1);
  if (readError && !summary) return <ActionFeedback error onRetry={retry}>
        Could not load job costs: {readError}
      </ActionFeedback>;
  if (loading) return <div style={{
    color: EQ.muted,
    padding: 40,
    textAlign: "center"
  }}>
        Loading job costs...
      </div>;
  return <div>
      {readError && <ActionFeedback error onRetry={retry} className="mb-3">
          Could not refresh job cost summary: {readError}. Showing previously loaded figures.
        </ActionFeedback>}
      {summary && <div style={{
      display: "flex",
      gap: 10,
      marginBottom: 20,
      flexWrap: "wrap"
    }}>
          {[{
        label: "Avg Margin",
        value: summary.avgMargin != null ? `${summary.avgMargin.toFixed(1)}%` : "—",
        color: summary.avgMargin == null || summary.avgMargin >= 50 ? EQ.strong : EQ.secondary
      }, {
        label: "Avg Revenue/Job",
        value: fmt(summary.avgRevenue),
        color: EQ.strong
      }, {
        label: "Avg Cost/Job",
        value: fmt(summary.avgCost),
        color: EQ.secondary
      }, {
        label: "Total Jobs Costed",
        value: summary.totalJobs || 0,
        color: EQ.ink
      }].map(s => <Card key={s.label} style={{
        flex: isMobile ? "1 1 calc(50% - 6px)" : "1 1 140px",
        minWidth: isMobile ? 0 : 140,
        marginBottom: 0,
        textAlign: "center"
      }} className="p-4 mb-3">
              {" "}
              <div style={{
          fontSize: isMobile ? 18 : 22,
          fontWeight: 500,
          color: s.color
        }} className="u-nums">
                {s.value}
              </div>{" "}
              <div style={{
          fontSize: 14,
          color: EQ.muted,
          marginTop: 2
        }}>
                {s.label}
              </div>{" "}
            </Card>)}
        </div>}

      {/* By service type */}
      {summary?.byServiceType && <Card className="p-4 mb-3">
          {" "}
          <div style={{
        fontSize: 15,
        fontWeight: 500,
        color: EQ.ink,
        marginBottom: 12
      }}>
            Margins by Service Type
          </div>
          {Object.entries(summary.byServiceType).map(([svc, stats]) => <div key={svc} style={{
        display: "flex",
        justifyContent: "space-between",
        padding: "8px 0",
        borderBottom: `1px solid ${EQ.border}`,
        fontSize: 14
      }}>
              {" "}
              <span style={{
          color: EQ.ink,
          fontWeight: 500
        }}>
                {svc}
              </span>{" "}
              <div style={{
          display: "flex",
          gap: 16
        }}>
                {" "}
                <span style={{
            color: EQ.muted
          }} className="u-nums">
                  {stats.count} jobs
                </span>{" "}
                <span style={{
            color: EQ.strong
          }} className="u-nums">
                  Rev: {fmt(stats.avgRevenue)}
                </span>{" "}
                <span style={{
            color: EQ.secondary
          }} className="u-nums">
                  Cost: {fmt(stats.avgCost)}
                </span>{" "}
                <span style={{
            color: stats.avgMargin >= 50 ? EQ.strong : EQ.secondary,
            fontWeight: 500
          }} className="u-nums">
                  {stats.avgMargin?.toFixed(1)}%
                </span>{" "}
              </div>{" "}
            </div>)}
        </Card>}

      {listError && <ActionFeedback error onRetry={retry} className="mb-3">
          Could not load recent job costs: {listError}
        </ActionFeedback>}
      {!listError && costs.length === 0 && <Card style={{
      textAlign: "center",
      padding: 40,
      color: EQ.muted
    }} className="p-4 mb-3">
          No job costs recorded yet
        </Card>}
    </div>;
}

// ── Maintenance Tab ──
// ── Maintenance Tab ──
function MaintenanceTab({
  showToast
}) {
  const [equipment, setEquipment] = useState([]);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    adminFetch("/admin/equipment/equipment").then(d => {
      const items = (d.equipment || []).filter(e => {
        const hoursLeft = e.next_service_hours ? e.next_service_hours - (e.current_hours || 0) : null;
        return hoursLeft !== null && hoursLeft <= 50;
      });
      setEquipment(items);
      setLoading(false);
    }).catch(() => setLoading(false));
  }, []);
  if (loading) return <div style={{
    color: EQ.muted,
    padding: 40,
    textAlign: "center"
  }}>
        Loading...
      </div>;
  return <div>
      {" "}
      <div style={{
      fontSize: 15,
      fontWeight: 500,
      color: EQ.ink,
      marginBottom: 12
    }}>
        Upcoming Maintenance
      </div>
      {equipment.length === 0 ? <Card style={{
      textAlign: "center",
      padding: 40,
      color: EQ.muted
    }} className="p-4 mb-3">
          No equipment needs service soon
        </Card> : equipment.map(e => {
      const hoursLeft = e.next_service_hours - (e.current_hours || 0);
      return <Card key={e.id} style={{
        borderLeft: `3px solid ${hoursLeft <= 10 ? EQ.red : EQ.secondary}`
      }} className="p-4 mb-3">
              {" "}
              <div style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center"
        }}>
                {" "}
                <div>
                  {" "}
                  <div style={{
              fontSize: 14,
              fontWeight: 500,
              color: EQ.ink
            }}>
                    {e.name}
                  </div>{" "}
                  <div style={{
              fontSize: 14,
              color: EQ.muted
            }}>
                    {e.next_service_type} — in {Math.round(hoursLeft)} hours
                  </div>{" "}
                </div>{" "}
                <Button onClick={async () => {
            try {
              await adminFetch(`/admin/equipment/equipment/${e.id}/maintenance`, {
                method: "POST",
                body: JSON.stringify({
                  service_type: e.next_service_type,
                  hours_at_service: e.current_hours
                })
              });
              showToast("Maintenance logged");
            } catch (err) {
              showToast(`Failed: ${err.message}`);
            }
          }} type="button" variant="primary" className="min-w-11">
                  Mark Complete
                </Button>{" "}
              </div>{" "}
            </Card>;
    })}
    </div>;
}
