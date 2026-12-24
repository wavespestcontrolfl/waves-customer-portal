// admin-ui-standard: v1
import { Fragment, useState } from "react";
import { ChevronRight } from "lucide-react";
import { BrandLogo } from "../../components/admin/BrandLogo";
import { makerLogo } from "../../lib/makerBrands";
import ProductPhoto from "../../components/ProductPhoto";
import PhotoEditor from "../../components/admin/PhotoEditor";
import { Button, Card, Field, Select, cn } from "../../components/ui";
import EquipmentListFilters, { matchesEquipmentSearch, vehicleLabel } from "./EquipmentListFilters";
import { CountTab } from "./inventoryCompactHelpers";
import "./inventoryCompact.css";

const fmt = n => "$" + Number(n).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const ASSET_SEARCH_FIELDS = ["name", "make", "model", "asset_tag", "serial_number", "category", "status", "location", "assigned_vehicle_name", "assigned_tech_name"];
// "" = every row, a vehicle id = that truck's roster, "none" = on no truck.
function onTruck(e, truck) {
  if (truck === "") return true;
  if (truck === "none") return !e.assigned_vehicle_id && e.category !== "vehicle";
  return e.assigned_vehicle_id === truck;
}
// Details of an opened row. Each shows only when the row carries its value.
const ASSET_DETAIL_CELLS = [{
  label: "Cost",
  money: true,
  show: e => e.purchase_price > 0,
  value: e => fmt(e.purchase_price)
}, {
  label: "Book",
  money: true,
  show: e => e.book_value > 0,
  value: e => fmt(e.book_value)
}, {
  label: "Condition",
  show: e => e.condition_rating != null,
  value: e => `${e.condition_rating}/10`
}, {
  label: "Kept",
  show: e => Boolean(e.location),
  value: e => e.location
}];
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
  if (typeof value === "boolean") return value ? "Yes" : "No";
  return String(value).trim();
}
// "current_price_url" reads "Current price link".
const specLabel = key => { const words = key.replace(/_/g, " ").replace(/\burl\b/i, "link").replace(/\bpsi\b/i, "PSI"); return words.charAt(0).toUpperCase() + words.slice(1); };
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
    .map(([k, v]) => [k, specLabel(k), formatSpecValue(v)])
    .filter(([, , text]) => text !== "");
}
// What needs someone's attention on a row, or "" (owner 2026-12-22: a status shows only then).
function attentionText(e) {
  if (["retired", "sold"].includes(e.status)) return "";
  if (e.status === "lost") return "Lost";
  if (e.status === "maintenance") return "In repair";
  const hoursLeft = e.next_service_hours ? e.next_service_hours - (e.current_hours || 0) : null;
  if (hoursLeft === null || hoursLeft > 10) return "";
  return hoursLeft > 0 ? `Service due in ${Math.round(hoursLeft)} hours` : "Service overdue";
}
const isGone = e => ["retired", "sold"].includes(e.status);
// The tabs over the list, as on Inventory. One with nothing in it is left out.
const PLACE_TABS = [
  { key: "all", label: "All", holds: () => true },
  { key: "attention", label: "Attention", holds: attentionText },
  { key: "trucks", label: "Trucks", holds: e => e.category === "vehicle" },
  { key: "van", label: "Van", holds: e => e.category !== "vehicle" && (e.assigned_vehicle_id || e.location === "van") },
  { key: "storage", label: "Storage", holds: e => e.category !== "vehicle" && !e.assigned_vehicle_id && e.location === "storage" },
  { key: "field", label: "Field", holds: e => e.category !== "vehicle" && !e.assigned_vehicle_id && e.location === "field" },
];
// What needs someone first, then the trucks, then the rest by name; what is gone comes last.
const listRank = e => isGone(e) ? 3 : attentionText(e) ? 0 : e.category === "vehicle" ? 1 : 2;
// How far a thing has run: a truck's miles, an engine's hours, or "".
function usageText(e) {
  const [amount, unit] = e.category === "vehicle" ? [e.current_miles, "miles"] : [e.current_hours, "hours"];
  return Number(amount) > 0 ? `${Number(amount).toLocaleString()} ${unit}` : "";
}

// One line per item, laid out as on Inventory; a tap opens the rest of what is stored, and Edit for the office.
// The item's own picture; until it has one, its maker's logo in the same space.
function EquipmentPicture({ item: e }) {
  return <span className="flex h-16 w-16 shrink-0 items-center justify-center overflow-hidden rounded-md border border-zinc-200 bg-white">
      {e.photoUrl ? <ProductPhoto url={e.photoUrl} size={64} /> : <BrandLogo name={e.make || e.name} logo={makerLogo(e.make || e.name)} size="lg" />}
    </span>;
}
function EquipmentRow({ item: e, canEdit, saving, expanded, onToggle, onEdit, onPhoto, showToast }) {
  const attention = attentionText(e);
  const usage = usageText(e);
  const maker = [e.make, e.model].filter(Boolean).join(" ");
  const facts = [
    ["Model", !e.name.toLowerCase().includes(maker.toLowerCase()) && maker],
    ["Status", !["active", "retired", "sold"].includes(e.status) && !attention && e.status], ["Tag", e.asset_tag], ["Truck", e.assigned_vehicle_name], ["Holder", e.assigned_to && e.assigned_tech_name],
    ...ASSET_DETAIL_CELLS.filter(cell => (canEdit || !cell.money) && cell.show(e)).map(cell => [cell.label, cell.value(e)]),
    ["Next service", e.next_service_type], ...parseSpecEntries(e.specs).map(([, label, value]) => [label, value]),
  ].filter(([, value]) => value);
  return <li className="border-t border-zinc-200 first:border-t-0">
      <button type="button" aria-expanded={expanded} onClick={onToggle} className="u-focus-ring flex min-h-[88px] w-full items-center gap-3 border-0 bg-transparent px-3 py-3 text-left">
        <EquipmentPicture item={e} />
        <span className="min-w-0 flex-1">
          <span className="line-clamp-2 text-16 font-semibold text-ink-primary [overflow-wrap:anywhere]">{e.name}</span>
          <span className="mt-1 flex flex-wrap gap-x-3 text-14">
            {isGone(e) && <span className="text-ink-secondary">{e.status === "sold" ? "Sold" : "Retired"}</span>}
            {usage && <span className="font-medium text-ink-secondary u-nums">{usage}</span>}
            {attention && <span className="font-semibold text-alert-fg">{attention}</span>}
          </span>
        </span>
        <ChevronRight size={16} aria-hidden="true" className={cn("shrink-0 text-ink-tertiary transition-transform", expanded && "rotate-90")} />
      </button>
      {expanded && <div className="px-3 pb-3">
          {canEdit ? <PhotoEditor size={160} url={e.photoUrl} name={e.name} path={`/admin/equipment/equipment/${e.id}/photo`} showToast={showToast} onSaved={onPhoto} /> : <ProductPhoto url={e.photoUrl} size={160} enlarge={e.name} />}
          <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-14">
            {facts.map(([label, value], index) => <Fragment key={index}><dt className="text-ink-secondary">{label}</dt><dd className="m-0 min-w-0 text-ink-primary [overflow-wrap:anywhere]">{value}</dd></Fragment>)}
          </dl>
          {canEdit && <Button className="mt-3 w-full md:w-auto" disabled={saving} onClick={onEdit}>Edit</Button>}
        </div>}
    </li>;
}

// The Assets list, laid out like Inventory's products. The row being edited holds its form.
export default function EquipmentList({ items, vehicles, canEdit, saving, editingId, form, onEdit, onPhoto, showToast }) {
  const [search, setSearch] = useState("");
  const [place, setPlace] = useState("all");
  const [vehicleFilter, setVehicleFilter] = useState("");
  const [expanded, setExpanded] = useState(null);
  // One truck is the Van tab; the truck filter is for two or more. A truck that left the list no longer filters it.
  const pickTruck = vehicles.length > 1;
  const truck = pickTruck && (vehicleFilter === "none" || vehicles.some(v => v.id === vehicleFilter)) ? vehicleFilter : "";
  const kept = items.filter(e => !isGone(e));
  const tabs = PLACE_TABS.filter(({ key, holds }) => key === "all" || kept.some(holds));
  const tab = tabs.find(({ key }) => key === place) || tabs[0];
  // Retired and sold rows show only to a search.
  const shown = e => (search.trim() || !isGone(e)) && tab.holds(e) && onTruck(e, truck) && matchesEquipmentSearch(e, search, ASSET_SEARCH_FIELDS);
  const rows = items.filter(e => e.id === editingId || shown(e)).sort((a, b) => listRank(a) - listRank(b));
  if (items.length === 0) return null;
  return <>
      <div className="inv-search-sticky">
        <EquipmentListFilters search={search} onSearch={setSearch} activeCount={Number(Boolean(truck))} onClear={() => setVehicleFilter("")} className="mb-0">
          {pickTruck && <Field label="Truck" className="max-w-xs">
              <Select value={truck} onChange={ev => setVehicleFilter(ev.target.value)}>
                <option value="">All equipment</option>
                {vehicles.map(v => <option key={v.id} value={v.id}>{vehicleLabel(v)}</option>)}
                <option value="none">Not on a truck</option>
              </Select>
            </Field>}
        </EquipmentListFilters>
        {tabs.length > 1 && <div role="group" aria-label="Show" className="inv-tabs-row u-scroll-strip">
            {tabs.map(({ key, label, holds }) => <CountTab key={key} label={label} value={kept.filter(holds).length} showCount={key === "attention"} alert active={tab.key === key} onClick={() => setPlace(key)} />)}
          </div>}
      </div>
      {rows.length === 0 ? <Card className="p-6 text-zinc-500">Nothing matches.</Card> : <Card className="overflow-hidden">
          <ul className="m-0 list-none p-0">
            {rows.map(e => e.id === editingId
              ? <li key={e.id} className="border-t border-zinc-200 first:border-t-0">{form}</li>
              : <EquipmentRow key={e.id} item={e} canEdit={canEdit} saving={saving} onPhoto={onPhoto} showToast={showToast} expanded={expanded === e.id} onToggle={() => setExpanded(expanded === e.id ? null : e.id)} onEdit={() => onEdit(e)} />)}
          </ul>
        </Card>}
    </>;
}
