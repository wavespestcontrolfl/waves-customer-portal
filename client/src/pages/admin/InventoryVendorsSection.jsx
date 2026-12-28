// admin-ui-standard: v1
// Inventory > Vendors: one line per vendor, the products not linked to a vendor listing yet, and the
// price updates vendors sent in.
import { useCallback, useEffect, useState } from "react";
import { ChevronRight } from "lucide-react";
import ActionSlider from "../../components/admin/ActionSlider";
import { BrandLogo } from "../../components/admin/BrandLogo";
import { PasswordBox } from "../../components/admin/PasswordBox";
import {
  ActionFeedback, Badge, Button, CloseButton, Card, Field, Input, SearchInput, Table, TBody, TD, TH, THead, TR, Textarea, cn, useConfirmDialog,
} from "../../components/ui";
import { matchesEquipmentSearch } from "./EquipmentListFilters";
import { LoadRetry, adminFetch, safeExternalHref } from "./inventoryCompactHelpers";
import { VendorPassword } from "./VendorPassword";
import { BesideProductPhoto } from "../../components/ProductPhoto";

const spaced = (value) => String(value || "").replaceAll("_", " ");
const HeadRow = ({ labels }) => <THead><TR>{labels.map((label) => <TH key={label}>{label}</TH>)}</TR></THead>;

// The login record and the price status of one vendor come from two reads; the row shows them together.
async function readVendors() {
  const [logins, prices] = await Promise.all([
    adminFetch("/admin/inventory/vendors"),
    adminFetch("/admin/inventory/price-sync/vendors"),
  ]);
  const statusById = new Map((prices.vendors || []).map((status) => [status.id, status]));
  const { canRevealPassword } = logins;
  return (logins.vendors || []).map((vendor) => ({ ...vendor, canRevealPassword, status: statusById.get(vendor.id) }));
}

export function VendorsTab({ showToast }) {
  const [vendors, setVendors] = useState([]);
  const [search, setSearch] = useState("");
  const [opened, setOpened] = useState(null);
  const [editing, setEditing] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [mappingIds, setMappingIds] = useState(() => new Set());
  const [confirm, confirmDialog] = useConfirmDialog();
  const load = useCallback(async () => {
    try {
      setVendors(await readVendors());
      setLoadError(null);
    } catch (e) {
      setLoadError(e?.message || "Request failed");
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { load(); }, [load]);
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
  const autoMap = async ({ id, name }) => {
    if (!(await confirm(`Search the web for up to 8 products at ${name}? This is a paid AI search.`, { confirmLabel: "Auto-map" }))) return;
    setMappingIds((prev) => new Set(prev).add(id));
    try {
      const result = await adminFetch("/admin/inventory/price-sync/auto-map", {
        method: "POST",
        body: JSON.stringify({ vendorId: id, limit: 8 }),
      });
      showToast(result.message || `Auto-mapped ${result.mapped || 0} products`);
      await load();
    } catch (e) {
      showToast(`Auto-map failed: ${e.message}`);
    } finally {
      setMappingIds((prev) => new Set([...prev].filter((other) => other !== id)));
    }
  };
  if (loadError) return <LoadRetry what="vendors" error={loadError} onRetry={() => { setLoadError(null); setLoading(true); load(); }} />;
  if (loading) return <ActionFeedback>Loading vendors...</ActionFeedback>;
  // A login being typed stays on screen through a search. A vendor we stopped using shows only in a search.
  const rows = vendors
    .filter((v) => v.id === editing || ((v.active || search.trim()) && matchesEquipmentSearch({ ...v, type: typeText(v.type) }, search, ["name", "type", "website"])))
    .sort((a, b) => a.name.localeCompare(b.name));
  return (
    <>
      {confirmDialog}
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
                  ? <VendorEditForm vendor={v} onSave={save} onCancel={() => setEditing(null)} />
                  : <VendorDetails vendor={v} showToast={showToast} mapping={mappingIds.has(v.id)} onAutoMap={autoMap} onEdit={() => { setOpened(v.id); setEditing(v.id); }} />}
              </VendorRow>
            ))}
          </ul>
        </Card>
      )}
    </>
  );
}

const LINK = "u-focus-ring inline-flex min-h-11 items-center break-all text-ink-primary underline underline-offset-2";
// "manufacturer_direct" reads "Manufacturer direct".
const typeText = (type) => { const words = spaced(type); return words.charAt(0).toUpperCase() + words.slice(1); };
// The next step is said on the row only while something is left to do on a vendor in use.
const stepLeft = ({ active, status }) => (active && status?.nextAction !== "Ready for manual seed review" ? status?.nextAction : null);

function VendorRow({ vendor, open, onToggle, children }) {
  const step = stepLeft(vendor);
  const second = step || typeText(vendor.type);
  return (
    <li className="border-t border-zinc-200 first:border-t-0">
      <button type="button" aria-expanded={open} onClick={onToggle} className="u-focus-ring flex min-h-[64px] w-full items-center gap-3 border-0 bg-transparent px-3 py-2 text-left">
        <BrandLogo name={vendor.name} website={vendor.website} />
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
          <span className="block text-16 font-semibold text-ink-primary">
            {vendor.name}
            {!vendor.active && <span className="font-medium text-ink-secondary"> · Inactive</span>}
          </span>
          {second && <span className={cn("block text-14", step ? "font-medium text-ink-primary" : "text-ink-secondary")}>{second}</span>}
        </span>
        {vendor.productCount > 0 && <span className="shrink-0 text-14 font-semibold text-ink-primary u-nums">{vendor.productCount} product{vendor.productCount === 1 ? "" : "s"}</span>}
        <ChevronRight size={16} aria-hidden="true" className={cn("shrink-0 text-ink-tertiary transition-transform", open && "rotate-90")} />
      </button>
      {open && <div className="px-3 pb-3">{children}</div>}
    </li>
  );
}

// The label keeps its room; a long value wraps beside it.
const Line = ({ label, children }) => <div className="inv-line items-center" style={{ gridTemplateColumns: "auto minmax(0, 1fr)" }}><span className="text-ink-secondary">{label}</span><span className="break-all text-right u-nums">{children}</span></div>;
const WebLink = ({ value }) => {
  const href = safeExternalHref(value);
  return href ? <a href={href} target="_blank" rel="noopener noreferrer" className={LINK}>{value}</a> : value;
};
// The saved login, in order. A blank one is left out, except the password: its line says when none is saved.
const SAVED = [["Website", "website"], ["Username", "loginUsername"], ["Email", "loginEmail"], ["Account number", "accountNumber"], ["Password", "password"], ["Login page", "loginUrl"]];
function SavedValue({ vendor, name, showToast }) {
  if (name === "password") return <VendorPassword vendor={vendor} showToast={showToast} />;
  return ["website", "loginUrl"].includes(name) ? <WebLink value={vendor[name]} /> : vendor[name];
}

function VendorDetails({ vendor, showToast, mapping, onAutoMap, onEdit }) {
  const { status } = vendor;
  return (
    <>
      {stepLeft(vendor) && vendor.type && <Line label="Type">{typeText(vendor.type)}</Line>}
      {status && <VendorPriceStatus status={status} />}
      {SAVED.filter(([, key]) => key === "password" || vendor[key]).map(([label, key]) => (
        <Line key={key} label={label}><SavedValue vendor={vendor} name={key} showToast={showToast} /></Line>
      ))}
      <div className="mt-3 flex gap-2">
        {["Needs mapping", "Verify mappings"].includes(status?.nextAction) && (
          <Button variant="primary" className="flex-1 md:flex-none" disabled={mapping} onClick={() => onAutoMap(vendor)}>{mapping ? "Mapping…" : "Auto-map"}</Button>
        )}
        <Button variant="primary" className="flex-1 md:flex-none" onClick={onEdit}>Edit login</Button>
      </div>
    </>
  );
}

function VendorPriceStatus({ status }) {
  return (
    <>
      <Line label="Prices">{status.currentPrices} current · {status.bestPrices} best</Line>
      <Line label="Products">{status.mappedProducts} mapped · {status.verifiedMappings} verified</Line>
      {status.pendingApprovals > 0 && <Line label="Approvals">{status.pendingApprovals} pending</Line>}
      {status.connections?.length > 0 && (
        <Line label="Connections">
          <span className="flex flex-wrap justify-end gap-1">
            {status.connections.map((connection) => (
              <Badge key={connection.id} title={`${connection.approvalStatus} / ${connection.credentialStatus}`}
                tone={connection.credentialStatus === "missing" ? "warn" : "neutral"}>
                {spaced(connection.type)}
              </Badge>
            ))}
          </span>
        </Line>
      )}
    </>
  );
}

// A blank password keeps the saved one, so its box asks for a new password.
const VENDOR_LOGIN_FIELDS = [
  ["loginUsername", "Username"], ["loginEmail", "Email", { inputMode: "email" }],
  ["loginPassword", "New password", { as: Input, autoComplete: "new-password" }, PasswordBox],
  ["accountNumber", "Account number"], ["loginUrl", "Login page", { inputMode: "url" }],
];
function VendorEditForm({ vendor, onSave, onCancel }) {
  const [form, setForm] = useState(() => Object.fromEntries(
    VENDOR_LOGIN_FIELDS.map(([key]) => [key, key === "loginPassword" ? "" : vendor[key] || ""]),
  ));
  const [saving, setSaving] = useState(false);
  const save = async () => {
    setSaving(true);
    await onSave(vendor.id, form);
    setSaving(false);
  };
  return (
    <div className="grid gap-3">
      {VENDOR_LOGIN_FIELDS.map(([key, label, input, Box = Input]) => (
        <Field key={key} label={label}>
          {/* A phone must not capitalise or correct a login. */}
          <Box autoCapitalize="none" autoCorrect="off" value={form[key]} onChange={(e) => setForm((prev) => ({ ...prev, [key]: e.target.value }))} {...input} />
        </Field>
      ))}
      <div className="grid grid-cols-2 gap-2">
        <Button variant="ghost" className="w-full" onClick={onCancel}>Cancel</Button>
        <Button variant="primary" className="w-full" disabled={saving} onClick={save}>Save login</Button>
      </div>
    </div>
  );
}

// Products with no verified vendor listing, and the CSV files that link them.
export function MappingTab({ showToast }) {
  const [products, setProducts] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [importOpen, setImportOpen] = useState(false);
  const [exported, setExported] = useState(null);
  const load = useCallback(async () => {
    try {
      const data = await adminFetch("/admin/inventory/price-sync/needs-mapping");
      setProducts(data.products || []);
      setLoadError(null);
    } catch (e) {
      setLoadError(e.message);
    }
  }, []);
  useEffect(() => { load(); }, [load]);
  const exportCsv = async (mode) => {
    try {
      const data = await adminFetch(`/admin/inventory/price-sync/mappings/export?mode=${mode}`);
      setExported({ csv: data.csv || "", name: data.filename || "price-sync.csv" });
    } catch (e) {
      showToast(`CSV failed: ${e.message}`);
    }
  };
  if (loadError) return <LoadRetry what="products to map" error={loadError} onRetry={() => { setLoadError(null); load(); }} />;
  if (!products) return <ActionFeedback>Loading products to map...</ActionFeedback>;
  return (
    <div className="grid gap-3">
      <ActionSlider
        label="Mapping files"
        actions={[
          { key: "import", label: "Import CSV", "aria-expanded": importOpen, onClick: () => setImportOpen((open) => !open) },
          { key: "needs", label: "Export needs mapping", onClick: () => exportCsv("needs_mapping") },
          { key: "existing", label: "Export mappings", onClick: () => exportCsv("existing") },
        ]}
      />
      {importOpen && <MappingImport showToast={showToast} onImported={load} onClose={() => setImportOpen(false)} />}
      {exported && <MappingExport file={exported} showToast={showToast} onClose={() => setExported(null)} />}
      {products.length > 0 && <h2 className="inv-detail-title u-nums">{products.length} products</h2>}
      <Card>
        {products.length === 0
          ? <div className="p-4 text-ui-body text-ink-secondary">All active products have verified mappings.</div>
          : <NeedsMappingTable products={products} />}
      </Card>
    </div>
  );
}

function MappingExport({ file, showToast, onClose }) {
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(file.csv);
      showToast(`${file.name} copied`);
    } catch {
      showToast("Copy failed. Select the text and copy it by hand.");
    }
  };
  return (
    <Card className="grid gap-2 p-4">
      <Textarea readOnly aria-label={file.name} value={file.csv} className="w-full min-h-[260px]" />
      <div className="grid grid-cols-2 gap-2">
        <CloseButton className="w-full" onClick={onClose} />
        <Button variant="primary" className="w-full" onClick={copy}>Copy</Button>
      </div>
    </Card>
  );
}

function MappingImport({ showToast, onImported, onClose }) {
  const [csv, setCsv] = useState("");
  const [result, setResult] = useState(null);
  const [importing, setImporting] = useState(false);
  const importMappings = async () => {
    if (!csv.trim()) {
      showToast("Paste mapping CSV first");
      return;
    }
    setImporting(true);
    try {
      const data = await adminFetch("/admin/inventory/price-sync/mappings/import", { method: "POST", body: JSON.stringify({ csv }) });
      setResult(data);
      showToast(data.message || "Mapping import finished");
      await onImported();
    } catch (e) {
      showToast(`Import failed: ${e.message}`);
    } finally {
      setImporting(false);
    }
  };
  return (
    <Card className="grid gap-2 p-4">
      <Field label="Mapping CSV to import">
        <Textarea value={csv} onChange={(e) => setCsv(e.target.value)} className="w-full min-h-[180px]" />
      </Field>
      <div className="grid grid-cols-2 gap-2">
        <CloseButton className="w-full" disabled={importing} onClick={onClose} />
        <Button variant="primary" className="w-full" disabled={importing} onClick={importMappings}>{importing ? "Importing…" : "Import mappings"}</Button>
      </div>
      {/* ActionFeedback wraps its children in a span, which cannot hold these rows. */}
      {result && (
        <div role="status" className="rounded-lg border border-solid border-zinc-200 bg-zinc-50 p-[10px] text-ui-body text-zinc-900">
          <div>Imported {result.imported || 0} of {result.rowsReceived || 0} rows.</div>
          {(result.rowErrors || []).slice(0, 8).map((err) => (
            <div key={err.row} className="mt-1 text-alert-fg">Row {err.row}: {(err.errors || []).join("; ")}</div>
          ))}
        </div>
      )}
    </Card>
  );
}

function NeedsMappingTable({ products }) {
  return (
    <Table layout="records" aria-label="Products that need mapping">
      <HeadRow labels={["Product", "Category", "SKU", "Package", "Status", "Mapped", "Verified", "Package Maps"]} />
      <TBody>
        {products.map((product) => (
          <TR key={product.id}>
            <TD className="font-medium text-zinc-900"><BesideProductPhoto productId={product.id} enlarge={product.name}>{product.name}</BesideProductPhoto></TD>
            <TD data-label="Category">{product.category || "—"}</TD>
            <TD data-label="SKU">{product.sku || "—"}</TD>
            <TD data-label="Package">{product.containerSize || "—"}</TD>
            <TD data-label="Status">
              <div><Badge tone="warn">{spaced(product.bestPriceStatus || "needs_mapping")}</Badge></div>
            </TD>
            <TD nums data-label="Mapped">{product.mappedVendors}</TD>
            <TD nums data-label="Verified">{product.verifiedMappings}</TD>
            <TD nums data-label="Package maps">{product.completePackageMaps}</TD>
          </TR>
        ))}
      </TBody>
    </Table>
  );
}

const priceAndPack = (price, pack) => [`$${Number(price).toFixed(2)}`, pack].filter(Boolean).join(" · ");
function unitChangeText({ percent, unit }) {
  if (!percent) return `Same per ${unit} as the saved price`;
  return `${Math.abs(percent)}% ${percent > 0 ? "more" : "less"} per ${unit} than the saved price`;
}

// One price change to decide. The vendor heads the card, then the product, the saved price and the new one, and
// Reject or Approve. A percentage shows only when the two packs can be compared per unit. `select` is the tick
// box of a list that decides several at once.
export function PriceChangeCard({ change, select, disabled, onDecide }) {
  const source = safeExternalHref(change.sourceUrl);
  const { unitChange } = change;
  return (
    <Card className="grid content-start gap-3 p-4 text-ui-body text-zinc-900">
      <div className="flex items-center gap-3">
        <BrandLogo name={change.vendorName} />
        <h3 className="m-0 min-w-0 flex-1 break-words text-16 font-semibold">{change.vendorName}</h3>
        {select}
      </div>
      <BesideProductPhoto productId={change.productId} enlarge={change.productName}>
        <div className="font-medium">{change.productName}</div>
        <div className="text-ink-secondary">{change.category}</div>
        {change.notes && <div className="text-ink-secondary">{change.notes}</div>}
      </BesideProductPhoto>
      <div className="u-nums">
        {change.savedPrice != null && <div className="text-ink-secondary line-through">{priceAndPack(change.savedPrice, change.savedPack)}</div>}
        <div className="text-18 font-semibold">{priceAndPack(change.newPrice, change.pack)}</div>
        {unitChange && <Badge tone={unitChange.percent > 0 ? "warn" : "neutral"}>{unitChangeText(unitChange)}</Badge>}
      </div>
      {source && (
        <a href={source} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 items-center justify-self-start text-zinc-900 underline underline-offset-2">
          Price page ↗
        </a>
      )}
      <div className="grid grid-cols-2 gap-2">
        <Button variant="ghost" className="w-full" disabled={disabled} onClick={() => onDecide("reject")}>Reject</Button>
        <Button variant="primary" className="w-full" disabled={disabled} onClick={() => onDecide("approve")}>Approve</Button>
      </div>
    </Card>
  );
}

// Price updates vendors sent in. The server keeps them in their own list (price_approval_events), apart
// from the approvals above them, so each one is decided through its own route.
export function VendorPriceUpdates({ updates, onReload, showToast, onUpdate }) {
  const [deciding, setDeciding] = useState(false);
  // Held until the new list is on screen: rows move up, so a second tap could land on another product.
  const decide = async (id, action) => {
    setDeciding(true);
    try {
      await adminFetch(`/admin/inventory/price-sync/review-queue/${id}/${action}`, { method: "POST" });
      showToast(action === "approve" ? "Approved" : "Rejected");
    } catch (e) {
      showToast(`Failed: ${e.message}`);
    }
    // A refusal can mean it was decided elsewhere, so the list and the counts are read again either way.
    onUpdate();
    await onReload();
    setDeciding(false);
  };
  return (
    <section className="mt-4">
      <h2 className="inv-detail-title">Vendor price updates</h2>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,340px),1fr))] gap-3">
        {updates.map((update) => (
          <PriceChangeCard key={update.id} disabled={deciding} onDecide={(action) => decide(update.id, action)}
            change={{ ...update, notes: update.approvalReason }} />
        ))}
      </div>
    </section>
  );
}

// The vendor price updates waiting for a decision; `error` is set when they could not be read.
export function useVendorPriceUpdates() {
  const [state, setState] = useState({ updates: [], error: null });
  const load = useCallback(async () => {
    try {
      const data = await adminFetch("/admin/inventory/price-sync/review-queue");
      setState({ updates: data.approvals || [], error: null });
    } catch (e) {
      setState({ updates: [], error: e.message });
    }
  }, []);
  useEffect(() => { load(); }, [load]);
  return { ...state, load };
}
