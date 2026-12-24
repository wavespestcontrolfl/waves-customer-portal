// admin-ui-standard: v1
// Inventory > Vendors: one line per vendor, laid out like the products. A tap opens the saved login.
import { useEffect, useState } from "react";
import { ChevronRight } from "lucide-react";
import { BrandLogo } from "../../components/admin/BrandLogo";
import { ActionFeedback, Button, Card, Field, Input, SearchInput, cn } from "../../components/ui";
import { matchesEquipmentSearch } from "./EquipmentListFilters";
import { LoadRetry, adminFetch, safeExternalHref } from "./inventoryCompactHelpers";

const LINK = "u-focus-ring inline-flex min-h-11 items-center break-all text-ink-primary underline underline-offset-2";
const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
// "manufacturer_direct" reads "Manufacturer direct".
const typeText = (type) => { const words = String(type || "").replace(/_/g, " "); return words.charAt(0).toUpperCase() + words.slice(1); };

// A blank password keeps the saved one, so its box asks for a new password.
const LOGIN_FIELDS = [
  ["loginUsername", "Username"], ["loginEmail", "Email", { inputMode: "email" }],
  ["loginPassword", "New password", { type: "password", autoComplete: "new-password" }],
  ["accountNumber", "Account number"], ["loginUrl", "Login page", { inputMode: "url" }],
];
// What an opened vendor shows, in order. A blank one is left out.
const DETAILS = [["Website", "website"], ["Username", "loginUsername"], ["Email", "loginEmail"], ["Account number", "accountNumber"], ["Login page", "loginUrl"]];

function VendorForm({ vendor, onSave, onCancel }) {
  const [form, setForm] = useState(() => Object.fromEntries(
    LOGIN_FIELDS.map(([key]) => [key, key === "loginPassword" ? "" : vendor[key] || ""]),
  ));
  const [saving, setSaving] = useState(false);
  const save = async () => {
    setSaving(true);
    await onSave(vendor.id, form);
    setSaving(false);
  };
  return (
    <div className="grid gap-3">
      <div className="grid gap-3 md:grid-cols-2">
        {LOGIN_FIELDS.map(([key, label, input]) => (
          <Field key={key} label={label}>
            {/* A phone must not capitalise or correct a login. */}
            <Input autoCapitalize="none" autoCorrect="off" value={form[key]} onChange={(e) => setForm((prev) => ({ ...prev, [key]: e.target.value }))} {...input} />
          </Field>
        ))}
      </div>
      <div className="grid grid-cols-2 gap-2 md:flex">
        <Button variant="ghost" onClick={onCancel}>Cancel</Button>
        <Button variant="primary" disabled={saving} onClick={save}>Save login</Button>
      </div>
    </div>
  );
}

function VendorDetails({ vendor, onEdit }) {
  const lines = DETAILS.filter(([, key]) => vendor[key]);
  return (
    <>
      {vendor.bestPriceCount > 0 && <div className="inv-line"><span className="text-ink-secondary">Best prices</span><span>{vendor.bestPriceCount}</span></div>}
      {lines.map(([label, key]) => {
        const href = ["website", "loginUrl"].includes(key) && safeExternalHref(vendor[key]);
        return (
          <div key={key} className="inv-line items-center">
            <span className="text-ink-secondary">{label}</span>
            {href
              ? <a href={href} target="_blank" rel="noopener noreferrer" className={LINK}>{vendor[key]}</a>
              : <span className="break-all">{vendor[key]}</span>}
          </div>
        );
      })}
      <Button variant="primary" className="mt-3 w-full md:w-auto" onClick={onEdit}>Edit login</Button>
    </>
  );
}

function VendorRow({ vendor, open, onToggle, children }) {
  return (
    <li className="border-t border-zinc-200 first:border-t-0">
      <button type="button" aria-expanded={open} onClick={onToggle} className="u-focus-ring flex min-h-[64px] w-full items-center gap-3 border-0 bg-transparent px-3 py-2 text-left">
        <BrandLogo name={vendor.name} website={vendor.website} />
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
          <span className="block text-16 font-semibold text-ink-primary">
            {vendor.name}
            {!vendor.active && <span className="font-medium text-ink-secondary"> · Inactive</span>}
          </span>
          {vendor.type && <span className="block text-14 text-ink-secondary">{typeText(vendor.type)}</span>}
        </span>
        {vendor.productCount > 0 && <span className="shrink-0 text-14 font-semibold text-ink-primary u-nums">{plural(vendor.productCount, "product")}</span>}
        <ChevronRight size={16} aria-hidden="true" className={cn("shrink-0 text-ink-tertiary transition-transform", open && "rotate-90")} />
      </button>
      {open && <div className="px-3 pb-3">{children}</div>}
    </li>
  );
}

export default function VendorsTab({ showToast }) {
  const [vendors, setVendors] = useState([]);
  const [search, setSearch] = useState("");
  const [opened, setOpened] = useState(null);
  const [editing, setEditing] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const load = async () => {
    // The read had no catch, so a non-2xx left "Loading vendors..." up
    // forever (operations audit OP-10).
    try {
      const d = await adminFetch("/admin/inventory/vendors");
      setVendors(d.vendors || []);
      setLoadError(null);
    } catch (e) {
      setLoadError(e?.message || "Request failed");
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    load();
  }, []);
  const save = async (id, form) => {
    try {
      await adminFetch(`/admin/inventory/vendors/${id}`, { method: "PUT", body: JSON.stringify(form) });
      showToast("Vendor updated");
      setEditing(null);
      load();
    } catch (e) {
      showToast("Failed: " + e.message);
    }
  };
  if (loadError) return <LoadRetry what="vendors" error={loadError} onRetry={() => { setLoadError(null); setLoading(true); load(); }} />;
  if (loading) return <ActionFeedback>Loading vendors...</ActionFeedback>;
  // A login being typed stays on screen through a search. Inactive vendors come last.
  const rows = vendors
    .filter((v) => v.id === editing || matchesEquipmentSearch({ ...v, type: typeText(v.type) }, search, ["name", "type", "website"]))
    .sort((a, b) => Number(!a.active) - Number(!b.active));
  return (
    <>
      <div className="inv-search-sticky">
        <SearchInput aria-label="Search vendors" value={search} onChange={(e) => setSearch(e.target.value)} />
      </div>
      {rows.length === 0 ? <Card className="p-6 text-center text-ink-secondary">No vendors found</Card> : (
        <Card className="overflow-hidden">
          <ul className="m-0 list-none p-0">
            {rows.map((v) => (
              // A tap on the row never closes a login being typed; Cancel does.
              <VendorRow key={v.id} vendor={v} open={opened === v.id || editing === v.id} onToggle={() => setOpened(opened === v.id ? null : v.id)}>
                {editing === v.id
                  ? <VendorForm vendor={v} onSave={save} onCancel={() => setEditing(null)} />
                  : <VendorDetails vendor={v} onEdit={() => { setOpened(v.id); setEditing(v.id); }} />}
              </VendorRow>
            ))}
          </ul>
        </Card>
      )}
    </>
  );
}
