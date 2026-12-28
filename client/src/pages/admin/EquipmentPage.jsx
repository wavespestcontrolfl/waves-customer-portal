import { Button, Field, Input, Select, Textarea, Card, UiSurface, ActionFeedback, Table, THead, TBody, TR, TH, TD } from "../../components/ui";
import { Suspense, useState, useEffect, useCallback, useRef } from "react";
import useIsMobile from "../../hooks/useIsMobile";
import { useOutletContext, useSearchParams, useNavigate } from "react-router-dom";
import { Plus, Wrench } from "lucide-react";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import { swipeHold } from "../../components/admin/PageSwipe";
import useRenderedTabBeacon from "../../hooks/useRenderedTabBeacon";
import EquipmentMaintenancePage from "./EquipmentMaintenancePage";
import EquipmentCalibrationPanel from "./EquipmentCalibrationPanel";
import EquipmentList from "./EquipmentList";
import { lazyPanel } from "../../components/LazyPanel";
import { useIntelligenceBarActions } from "../../hooks/useIntelligenceBarPageData";
import { confirmLeaveIfGuarded } from "../../lib/navigation-guard";
import { vehicleLabel } from "./EquipmentListFilters";
import { showForm } from "./inventoryCompactHelpers";
import ItemFinds from "./InventoryItemFinds";
import "./inventoryCompact.css";
// admin-ui-standard: v1
const API_BASE = import.meta.env.VITE_API_URL || "/api";
// V2 token pass: teal/purple fold to zinc-900. Semantic green/amber/red preserved.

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
      avgMargin: toNumber(row.avg_margin)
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
  ink: "var(--text-primary)",
  strong: "var(--text-primary)",
  secondary: "var(--text-secondary)",
  muted: "var(--text-tertiary)",
  border: "var(--border-default)",
  red: "var(--waves-ring-alert)"
};
const EQUIPMENT_SECTIONS = [{
  key: "assets",
  label: "Assets",
}, {
  key: "buy",
  label: "Buy",
}, {
  key: "maintenance",
  label: "Maintenance",
}, {
  key: "analytics",
  label: "Dashboard",
}, {
  key: "tank-mixes",
  label: "Mixes",
  heading: "Tank Mixes",
}, {
  key: "job-costs",
  label: "Jobs",
  heading: "Job Costs",
}, {
  key: "calibrations",
  label: "Calibrations",
}];
const EQUIPMENT_TAB_ALIASES = {
  equipment: "assets",
  fleet: "maintenance",
  vehicles: "maintenance",
  mileage: "maintenance",
  dashboard: "analytics"
};
const EQUIPMENT_TAB_KEYS = new Set(EQUIPMENT_SECTIONS.map(s => s.key));
const EQUIPMENT_LEAF_BY_KEY = Object.fromEntries(EQUIPMENT_SECTIONS.map(s => [s.key, s]));
// The one Buy list, the same screen Inventory shows.
const BuyTab = lazyPanel(() => import("./InventoryPage").then(page => ({ default: page.RestockRequestsTab })));
function BuyPanel({ showToast, isAdminRole }) {
  const { lastMutation } = useIntelligenceBarActions(); // Ask Waves changed the list: read it again
  return <Suspense fallback={<p role="status" className="m-0">Loading…</p>}>
      <div className="inv-compact ui-tags-plain">
        <BuyTab showToast={showToast} canAuthor={isAdminRole} refreshId={lastMutation?.domain === "inventory" ? lastMutation.id : null} />
      </div>
    </Suspense>;
}
// What opened a form from the Buy list. Another section leaves it behind.
const ASK_LINK = ["item_ask", "ask", "price", "from"];
const VISIBLE_SECTIONS = ["assets", "buy", "maintenance", "calibrations", "analytics"].map(key => EQUIPMENT_LEAF_BY_KEY[key]);
function normalizeEquipmentTab(value) {
  const key = EQUIPMENT_TAB_ALIASES[value] || value;
  return EQUIPMENT_TAB_KEYS.has(key) ? key : "assets";
}

// Job Costing + the Dashboard (?tab=analytics) carry financial data (labor
// cost, margins): owner-only under the 2026-08-25 role lockdown. Techs keep
// assets, maintenance, calibrations, and tank mixes. Direct ?tab= bookmarks
// still open hidden Mixes and Jobs for authorized logins.
const OWNER_ONLY_EQUIPMENT_TABS = new Set(["job-costs", "analytics"]);
export default function EquipmentPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  // Server-verified role from the shell's Outlet context (never localStorage).
  const outletContext = useOutletContext();
  const isAdminRole = outletContext?.user?.role === "admin";
  const normalizeForRole = value => {
    const normalized = normalizeEquipmentTab(value);
    return !isAdminRole && OWNER_ONLY_EQUIPMENT_TABS.has(normalized) ? "assets" : normalized;
  };
  const [tab, setTab] = useState(() => normalizeForRole(searchParams.get("tab")));
  const [toast, setToast] = useState("");
  const [editing, setEditing] = useState(null);
  const toastTimer = useRef(null);
  // A newer toast restarts the countdown: the older timer must not close it early.
  const showToast = m => {
    setToast(m);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(""), 3500);
  };
  const hiddenHeading = EQUIPMENT_LEAF_BY_KEY[tab].heading;
  const selectLeaf = nextTab => {
    const normalized = normalizeForRole(nextTab);
    if (normalized !== tab && !confirmLeaveIfGuarded()) return;
    const params = new URLSearchParams(searchParams);
    ASK_LINK.forEach(key => params.delete(key));
    if (normalized === "assets") params.delete("tab");else params.set("tab", normalized);
    setTab(normalized);
    setSearchParams(params, {
      replace: true
    });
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
  const sharedPanels = {
    buy: <BuyPanel showToast={showToast} isAdminRole={isAdminRole} />,
    calibrations: <EquipmentCalibrationPanel readOnly={!isAdminRole} />
  };
  return <UiSurface density="comfortable" className="ui-workspace text-ui-body text-zinc-900">
      {" "}
      <AdminCommandHeader swipe title="Equipment" icon={Wrench} sections={VISIBLE_SECTIONS.filter(({ key }) => normalizeForRole(key) === key)} activeKey={tab} onSectionChange={selectLeaf} ariaLabel="Equipment section" action={tab === "assets" && isAdminRole ? {
      label: "Equipment",
      "aria-label": "Add equipment",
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
      {hiddenHeading && <h2 className="m-0 mb-4 text-18 font-medium text-ink-primary">{hiddenHeading}</h2>}
      {/* Equipment is READ-ONLY for a technician (staff allow-list, 2026-10-02):
          create/edit, maintenance logging, mileage, alert resolution and mix
          recalculation are owner-only writes, and so are calibration entry
          and verification (owner 2026-10-03: not set up yet). */}
      {tab === "assets" && <EquipmentTab showToast={showToast} editing={editing} setEditing={setEditing} canEdit={isAdminRole} />}
      {sharedPanels[tab]}
      {tab === "maintenance" && <EquipmentMaintenancePage key="maintenance" initialTab="fleet" readOnly={!isAdminRole} />}
      {tab === "analytics" && isAdminRole && <EquipmentMaintenancePage key="analytics" initialTab="analytics" />}
      {tab === "tank-mixes" && <TankMixTab showToast={showToast} canEdit={isAdminRole} />}
      {tab === "job-costs" && isAdminRole && <JobCostTab />}
      {toast && <Card role="status" className="pointer-events-none fixed z-[300] right-4 bottom-[calc(80px+env(safe-area-inset-bottom))] sm:bottom-5 max-w-[calc(100vw-32px)] px-4 py-3">
          {toast}
        </Card>}
    </UiSurface>;
}

// ── Equipment Tab ──

// ── Equipment Tab ──
// tool and safety: hand tools and PPE that ride on a truck (the truck kit,
// docs/tool-inventory-tracker-scope.md); the Fleet icon map already knew them.
const CATEGORIES = ["sprayer", "pump", "reel", "spreader", "backpack", "tool", "safety", "vehicle", "other"];
const STATUSES = ["active", "maintenance", "retired", "sold", "lost"];
// A select's options, plus the row's own value when the list does not name it
// (a category a seed wrote, a status the server set). Without it the select
// shows its first option for that row.
const withCurrent = (options, current) => current && !options.includes(current) ? [...options, current] : options;
// Only a live truck can carry a kit: a retired, sold or lost vehicle is never offered.
const isLiveTruck = e => e.category === "vehicle" && !["retired", "sold", "lost"].includes(e.status);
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
  purchase_date: "",
  purchase_price: "",
  current_hours: "",
  current_miles: "",
  next_service_hours: "",
  next_service_type: "",
  assigned_to: "",
  status: "active",
  book_value: "",
  notes: ""
};
// The row as the edit form holds it (blanks for nulls, the loaded truck,
// status and version for the stale-form checks).
const BLANK_FOR_NULL = ["purchase_price", "current_hours", "current_miles", "next_service_hours", "book_value", "asset_tag", "license_plate", "location", "assigned_vehicle_id", "assigned_to", "kit_key"];
const editableRow = e => ({
  ...e,
  ...Object.fromEntries(BLANK_FOR_NULL.map(key => [key, e[key] ?? ""])),
  purchase_date: e.purchase_date ? String(e.purchase_date).split("T")[0] : "",
  expected_status: e.status ?? null,
  expected_assigned_vehicle_id: e.assigned_vehicle_id ?? null,
  expected_updated_at: e.updated_at ?? null
});
// The save field and id of what this page was opened for: a receipt line, or a technician's ask. Neither: an empty id.
// The truck check's Add opens the form with that truck picked (truck=<id>).
const linkedField = (params) => {
  const [param, field] = [["receipt_line", "receipt_line_id"], ["truck", "assigned_vehicle_id"]].find(([key]) => params.get(key)) || ["item_ask", "item_ask_id"];
  // Equipment's own Buy tab (from=equipment) gets its reader back.
  return [field, params.get(param) || "", params.get("from") === "equipment" ? "/admin/equipment?tab=buy" : LINK_BACK[field]];
};
// Where the form goes back to, saved or not, when something else opened it: an ask still has to be bought on the Buy list.
const LINK_BACK = { item_ask_id: "/admin/inventory?tab=restock", assigned_vehicle_id: "/admin/dispatch?tab=truck&check=1" };

function EquipmentTab({
  showToast,
  editing,
  setEditing,
  canEdit = true
}) {
  const actionRef = useRef(false);
  const [actionError, setActionError] = useState("");
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState("");
  // Holder picker options (admin only: the form is admin only). A failed
  // read leaves the picker with the current holder alone.
  const [technicians, setTechnicians] = useState([]);
  // Kit key suggestions: the keyed checklist items and the keys already in use
  // (admin only, with the form). A failed read leaves plain typing.
  // The Kit key field shows once the vocabulary read answers; a failed read
  // leaves the field away (fail closed).
  const [kitKeys, setKitKeys] = useState({ enabled: false, keys: [] });
  const loadSeq = useRef(0);
  const reload = useCallback(async () => {
    const seq = ++loadSeq.current;
    setLoading(true);
    setLoadError("");
    try {
      const d = await adminFetch("/admin/equipment/equipment");
      if (seq !== loadSeq.current) return;
      setItems(d.equipment || []);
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
  // with new=1&name=… opens a new-row form with the name filled in, or
  // with edit=<row id> opens that row; the save carries receipt_line_id so
  // the purchase is filed under the row. Opened once per link, admin only.
  const [searchParams, setSearchParams] = useSearchParams();
  // An ask from the Buy list ("Add to Equipment") opens the same new-row form with item_ask=<id>.
  const [linkField, linkId, linkBack] = linkedField(searchParams);
  const openedLink = useRef("");
  useEffect(() => {
    if (!canEdit || !linkId || loading || openedLink.current === linkId) return;
    const editId = searchParams.get("edit");
    const row = editId ? items.find(e => e.id === editId) : null;
    if (editId && !row) return;
    openedLink.current = linkId;
    setEditing(row ? { ...editableRow(row), [linkField]: linkId } : { ...EMPTY_EQUIP, category: "tool", name: (searchParams.get("name") || "").slice(0, 200), purchase_price: searchParams.get("price") || "", [linkField]: linkId });
  }, [canEdit, linkField, linkId, loading, items, searchParams, setEditing]);
  const clearLink = () => {
    const params = new URLSearchParams(searchParams);
    ["receipt_line", "item_ask", "edit", "new", "name"].forEach(k => params.delete(k));
    setSearchParams(params, { replace: true });
  };
  const navigate = useNavigate();
  const closeEdit = (saved) => {
    setEditing(null);
    if (linkId && linkBack) navigate(linkBack, { replace: true });
    else if (saved && linkId) clearLink();
  };
  const vehicles = items.filter(isLiveTruck);
  const categories = [...new Set([...CATEGORIES, ...items.map(e => e.category).filter(Boolean)])];
  const save = async () => {
    if (actionRef.current) return;
    actionRef.current = true;
    setActionError("");
    try {
      if (!editing.name?.trim()) return setActionError("Name is required");
      setSaving(true);
      try {
        const payload = { ...editing };
        ["purchase_price", "current_hours", "current_miles", "next_service_hours", "book_value"].forEach(k => {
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
          await adminFetch(`/admin/equipment/equipment/${editing.id}`, { method: "PUT", body: JSON.stringify(payload) });
          showToast("Equipment updated");
        } else {
          await adminFetch("/admin/equipment/equipment", { method: "POST", body: JSON.stringify(payload) });
          showToast("Equipment added");
        }
        closeEdit(true);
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
  const form = editing && <EquipmentForm key={editing.id || "new"} equipment={editing} categories={categories} vehicles={vehicles} technicians={technicians} kitKeys={kitKeys} onChange={setEditing} onClose={() => closeEdit(false)} onSave={save} saving={saving} error={actionError} />;
  if (loading && !items.length) return <div className="p-10 text-center text-ink-tertiary">Loading equipment...</div>;
  return <div className="inv-compact">
      {loadError && <ActionFeedback error onRetry={reload} className="mb-4">
          Could not load equipment: {loadError}
          {items.length > 0 && " Showing previously loaded equipment."}
        </ActionFeedback>}
      {editing && !editing.id && <Card className="mb-3">{form}</Card>}
      {!loading && !loadError && items.length === 0 && <Card className="mb-3 p-6 text-zinc-500">
          No equipment recorded.
        </Card>}
      <EquipmentList items={items} vehicles={vehicles} canEdit={canEdit} saving={saving} editingId={editing?.id} form={form} onEdit={e => setEditing(editableRow(e))} />
    </div>;
}
// Add and Edit, open in the list where Inventory opens its product form.
function EquipmentForm({
  equipment: e,
  categories = CATEGORIES,
  vehicles = [],
  technicians = [],
  kitKeys = { enabled: false, keys: [] },
  onChange,
  onClose,
  onSave,
  saving,
  error
}) {
  // A row that becomes a vehicle stops riding on a truck: the Truck picker
  // hides, so its stale value must not ride along on save.
  const setField = (key, value) => onChange({
    ...e,
    [key]: value,
    ...(key === "category" && value === "vehicle" ? { assigned_vehicle_id: null } : {})
  });
  const input = key => ({ value: e[key] ?? "", onChange: ev => setField(key, ev.target.value), disabled: saving });
  // A select over { value, label } options; the current value is kept as an
  // option when it is not in the list (an inactive holder, a seeded location).
  const choice = (key, label, options) => {
    const current = e[key] ?? "";
    const known = options.some(o => o.value === current);
    return <Field label={label} className="min-w-0">
        <Select {...input(key)}>
          {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
          {!known && current !== "" && <option value={current}>{key === "assigned_to" ? e.assigned_tech_name || "Current holder" : current}</option>}
        </Select>
      </Field>;
  };
  const truckOptions = [{ value: "", label: "Not on a truck" }, ...vehicles.filter(v => v.id !== e.id).map(v => ({ value: v.id, label: vehicleLabel(v) }))];
  const holderOptions = [{ value: "", label: "Unassigned" }, ...technicians.map(t => ({ value: t.id, label: t.name }))];
  const locationOptions = [{ value: "", label: "Not set" }, ...LOCATIONS.map(l => ({ value: l, label: l }))];
  const field = (key, label, type = "text", opts = null) => <Field label={label} className="min-w-0">
      {opts ? <Select {...input(key)}>{opts.map(o => <option key={o} value={o}>{o}</option>)}</Select>
        : type === "textarea" ? <Textarea {...input(key)} rows={3} /> : <Input type={type} {...input(key)} />}
    </Field>;
  const [title] = useState(e.id ? e.name : "New equipment");
  return <div {...swipeHold(true)} ref={showForm} tabIndex={-1} role="group" aria-label={title} className="inv-product-form">
        <h2 className="inv-detail-title">{title}</h2>
        {error && <ActionFeedback error className="mb-4">
            {error}
          </ActionFeedback>}
        {e.receipt_line_id && <p className="mb-3 text-sm text-zinc-600">This save files a purchase receipt line under the item.</p>}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {field("name", "Name *")}
          {!e.id && <div className="col-span-full"><ItemFinds kind="equipment" name={[e.make, e.model, e.name].filter(Boolean).join(" ")} /></div>}
          {field("category", "Category", "text", withCurrent(categories, e.category))}
          {field("make", "Make")}
          {field("model", "Model")}
          {field("serial_number", "Serial #")}
          {field("asset_tag", "Asset tag")}
          {field("status", "Status", "text", withCurrent(STATUSES, e.status))}
          {e.category !== "vehicle" && choice("assigned_vehicle_id", "Truck", truckOptions)}
          {kitKeys.enabled && e.category !== "vehicle" && <Field label="Kit key" className="min-w-0">
              <Input list="equipment-kit-keys" {...input("kit_key")} />
            </Field>}
          {choice("location", "Kept", locationOptions)}
          {field("purchase_date", "Purchase Date", "date")}
          {field("purchase_price", "Purchase Price ($)", "number")}
          {e.category === "vehicle" && field("license_plate", "Plate")}
          {e.category === "vehicle" && field("current_miles", "Miles", "number")}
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
        <div className="mt-3 grid grid-cols-2 gap-2">
          <Button variant="ghost" disabled={saving} onClick={onClose}>Cancel</Button>
          <Button loading={saving} disabled={saving} onClick={onSave}>Save</Button>
        </div>
    </div>;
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
              fontSize: 16,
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
                    {canEdit && <Button onClick={() => recalculate(m.id)} type="button" className="min-w-11" disabled={!!pendingAction} loading={pendingAction === m.id}>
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
        fontSize: 16,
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
            color: stats.avgMargin == null || stats.avgMargin >= 50 ? EQ.strong : EQ.secondary,
            fontWeight: 500
          }} className="u-nums">
                  {stats.avgMargin != null ? `${stats.avgMargin.toFixed(1)}%` : "—"}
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
