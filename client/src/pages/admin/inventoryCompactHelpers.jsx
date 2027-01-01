// admin-ui-standard: v1
import { blockText, blocksPerStockUnit, shownStock } from "../../lib/bait-blocks";
import ProductPhoto from "../../components/ProductPhoto";
import { stockInOunces } from "../../lib/dry-ounces";
import { inventoryRowName } from "../../lib/inventory-row-names";
import { bagCountText, itemCountText } from "../../lib/stock-count-text";
import { useLayoutEffect, useRef, useState } from "react";
import KeptRowsBase from "../../components/admin/KeptRows";
import { ChevronRight, Package, Plus, X } from "lucide-react";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import { swipeHold } from "../../components/admin/PageSwipe";
import {
  ActionFeedback, Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Field, Input, SearchInput, Select, cn,
} from "../../components/ui";
import { requestReason } from "../../lib/requestReason";

const API_BASE = import.meta.env.VITE_API_URL || "/api";
export function adminFetch(path, options = {}) {
  return fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
    },
    ...options,
  }).then((r) => {
    if (!r.ok) {
      // A refusal (4xx) carries the server's own reason; a server fault says only its
      // status. Callers branch on status, code and details, never on the message.
      return r.json().catch(() => null).then((body) => {
        const reason = r.status < 500 && typeof body?.error === "string" ? body.error : "";
        throw Object.assign(new Error(requestReason(reason, r.status, options.method)), { status: r.status, code: body?.code, details: body });
      });
    }
    return r.json();
  });
}

// A saved link, or null when it is not a web address.
export function safeExternalHref(value) {
  try {
    const url = new URL(String(value || ""));
    return ["http:", "https:"].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

// A read that failed: the error and Retry, never "Loading..." forever.
export function LoadRetry({ what, error, onRetry }) {
  return (
    <div className="grid gap-2 md:flex md:items-center">
      <ActionFeedback error>Failed to load {what}: {error}</ActionFeedback>
      <Button type="button" onClick={onRetry} variant="primary" className="w-full md:w-auto">
        Retry
      </Button>
    </div>
  );
}

// The rows of a useKeptRead on an Inventory tab.
export const KeptRows = (props) => (
  <KeptRowsBase {...props} failed={(error, retry) => <LoadRetry what={props.what} error={error} onRetry={retry} />} />
);

// Every unit the server can count in (server/services/inventory-units.js), one spelling each. A product
// saved with another spelling keeps it as a choice, so opening a form never changes it.
const STOCK_UNITS = ["fl_oz", "gal", "qt", "pt", "ml", "l", "oz", "lb", "g", "kg", "each"];
export function UnitSelect({ value, ...rest }) {
  const units = !value || STOCK_UNITS.includes(value) ? STOCK_UNITS : [value, ...STOCK_UNITS];
  return (
    <Select value={value} {...rest}>
      <option value="">No unit</option>
      {units.map((unit) => <option key={unit} value={unit}>{unitText(unit)}</option>)}
    </Select>
  );
}

export const INGREDIENT_MAX = 100; // service_products.active_ingredient: a finished visit copies it there
const DOCUMENT_LINKS = [["labelUrl", "Label link"], ["sdsUrl", "Safety sheet link"]];
const AMOUNT = { type: "number", inputMode: "decimal", step: "0.0001" };
// The form takes the place of a tall opened product, so its top can start above the screen.
export const showForm = (el) => { el?.focus({ preventScroll: true }); el?.scrollIntoView?.({ block: "nearest" }); };
// New product and Edit. A new product picks its default unit; a saved one shows its package size.
export function ProductForm({ title, form, setForm, saving, onCancel, onSave, children, limits }) {
  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));
  // Bait is typed in blocks, so its form has no stock unit to pick. Any other amount is typed in the stock unit,
  // whatever unit the list shows it in.
  const amountUnit = form.inBlocks ? "blocks" : unitText(form.inventoryUnit);
  const amountLabel = (label) => amountUnit ? `${label} (${amountUnit})` : label;
  const box = (key, label, input) => <Field label={label}><Input value={form[key]} onChange={set(key)} {...input} /></Field>;
  const longIngredient = (form.activeIngredient || "").length > INGREDIENT_MAX; // said, never cut: a pasted list may lose its end
  return (
    <div {...swipeHold(true)} ref={showForm} tabIndex={-1} className="inv-product-form">
      <h2 className="inv-detail-title">{title}</h2>
      <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
        <Field label="Product name" required className="col-span-2"><Input value={form.name} onChange={set("name")} /></Field>
        {children && <div className="col-span-full">{children}</div>}
        {"displayName" in form && <Field label="Short name" className="col-span-2"><Input value={form.displayName} maxLength={80} onChange={(e) => setForm((f) => ({ ...f, displayName: e.target.value.trimStart() }))} /></Field>}
        {box("category", "Category")}
        <Field label="Active ingredient" error={longIngredient && `At most ${INGREDIENT_MAX} characters, so it fits on a visit record.`}><Input value={form.activeIngredient} onChange={set("activeIngredient")} /></Field>
        {box("moaGroup", "MOA/FRAC group")}
        {"defaultUnit" in form ? (
          <Field label="Default unit">
            <Select value={form.defaultUnit} onChange={set("defaultUnit")}>
              <option value="">Match the stock unit</option>
              {["oz", "fl_oz", "ml", "gal", "lb", "g", "each"].map((unit) => <option key={unit} value={unit}>{unitText(unit)}</option>)}
            </Select>
          </Field>
        ) : box("containerSize", "Size")}
        {/* With two trucks a count names its truck, in the stock form (truckStock.jsx). */}
        {!form.onTrucks && box("inventoryOnHand", amountLabel("On hand"), AMOUNT)}
        {!form.inBlocks && <Field label="Stock unit"><UnitSelect value={form.inventoryUnit} onChange={set("inventoryUnit")} /></Field>}
        {box("lowStockThreshold", amountLabel(form.onTrucks ? "Total low at" : "Low at"), AMOUNT)}
        {limits?.({ form, set, amountLabel })}
        {"labelUrl" in form && DOCUMENT_LINKS.map(([key, label]) => (
          <Field key={key} label={label} className="col-span-2"><Input type="url" inputMode="url" value={form[key]} onChange={set(key)} /></Field>
        ))}
      </div>
      <div className="mt-3 grid grid-cols-2 gap-2">
        <Button variant="ghost" onClick={onCancel}>Cancel</Button>
        <Button variant="primary" onClick={onSave} disabled={saving || longIngredient || Boolean(form.lookingUp)}>{saving ? "Saving…" : "Save"}</Button>
      </div>
    </div>
  );
}

// One titled block inside an opened product.
export function DetailSection({ title, children }) {
  return (
    <section className="inv-detail-section">
      <h3 className="inv-detail-title">{title}</h3>
      {children}
    </section>
  );
}

const formatStatCount = (value) => (value == null ? "—" : String(value));
// Units are stored the way the server spells them (fl_oz, or fl-oz in a unit price). People read "fl oz".
export const unitText = (unit) => String(unit || "").replace(/[_-]/g, " ");
// The unit a package size is written in: "2.5 gal" is gal, "400 mL (13.52 fl oz)" is ml, "100 count" is each.
function sizeUnit(size) {
  const text = String(size || "").toLowerCase();
  const measure = text.match(/\d\s*(fl oz|gal|qt|pt|ml|lb|oz|kg|g|l)s?\b/);
  if (measure) return measure[1];
  return /\d/.test(text) ? "each" : "";
}
// A product nobody has counted reads 0 (owner 2026-12-24). Only a zero may borrow its package's unit:
// an amount saved without a unit could be in any.
export const formatStockText = (p) => {
  if (blocksPerStockUnit(p)) return blockText(shownStock(p, p.inventoryOnHand ?? 0).amount);
  const amount = p.inventoryOnHand ?? 0;
  const ounces = stockInOunces(p, amount);
  if (ounces != null) return `${ounces} oz`;
  const items = itemCountText(p, amount);
  if (items) return items;
  return `${amount} ${unitText(p.inventoryUnit || (amount === 0 && sizeUnit(p.containerSize)))}`.trim();
};

// "Generic for Heritage G": the brands it stands in for now, or the ones it is kept for while it does not cost less.
function genericText(pairs) {
  const used = pairs.filter((pair) => pair.on);
  const brands = [...new Set((used.length ? used : pairs).map((pair) => inventoryRowName({ name: pair.brand }).title))];
  return `Generic for ${brands.join(", ")}${used.length ? "" : ", not in use"}`;
}

export function ProductNameButton({ product, expanded, children }) {
  const { title, brand } = inventoryRowName(product);
  const label = brand ? `${title}, ${brand}` : title;
  return (
    <div className="flex items-center gap-[10px]">
      {/* The picture's space stays when there is none, so the names line up. */}
      <span className="w-[40px] shrink-0"><ProductPhoto url={product.photoUrl} size={40} enlarge={label} /></span>
      <button type="button" aria-label={label} aria-expanded={expanded} className="inv-row-toggle u-focus-ring">
        <span className="inv-row-name">
          {title}
          {product.active === false && !product.archivedAt && <span className="inv-row-inactive"> · Inactive</span>}
          {brand && <span className="inv-row-brand">{brand}</span>}
          {product.genericFor?.length > 0 && <span className="inv-row-brand">{genericText(product.genericFor)}</span>}
          {product.missingDocuments?.length > 0 && <span className="block text-alert-fg">{product.missingDocuments.join(", ")}</span>}
          {children}
        </span>
      </button>
    </div>
  );
}

export function ProductStock({ product }) {
  const bags = bagCountText(product);
  return (
    <span className="inv-stock-cell-inner">
      <span className="inv-stock-values">
        <span className="inv-stock-qty">{formatStockText(product)}</span>
        {bags && <span className="inv-stock-bags">{bags}</span>}
        {product.lowStock && <span className="inv-stock-low text-alert-fg">Low stock</span>}
      </span>
      <ChevronRight size={16} aria-hidden="true" className="inv-row-chevron" />
    </span>
  );
}

function productFilters(products, canAuthor) {
  return [
    { key: "all", label: "Products", value: products.total },
    { key: "in_stock", label: "In Stock", value: products.inStock },
    { key: "low_stock", label: "Low Stock", value: products.lowStock, alert: products.lowStock > 0 },
    { key: "missing_documents", label: "Missing Documents", value: products.missingDocuments, alert: products.missingDocuments > 0 },
    { key: "generics", label: "Generics", value: products.generics },
    ...(canAuthor ? [
      { key: "priced", label: "Priced", value: products.priced },
      { key: "needs_price", label: "Needs Price", value: products.needsPrice },
      { key: "archived", label: "Archived", value: products.archived },
    ] : []),
  ];
}


// The two work queues stay beside the list tabs, zero or not (owner 2026-12-01).
function queueShortcuts(stats, isAdminRole) {
  return [
    ...(isAdminRole ? [{ tab: "approvals", label: "Pending Approvals", value: stats.approvals?.pending }] : []),
    { tab: "restock", label: "Order", value: stats.restockRequests?.open },
  ];
}

export function CountTab({ label, value, showCount, active, alert, onClick }) {
  return (
    <button type="button" aria-pressed={active} onClick={onClick} className={cn("inv-tab-btn u-focus-ring", active && "inv-tab-active")}>
      {label}
      {showCount && <> <span className={cn("u-nums font-semibold", alert && "text-alert-fg")}>{formatStatCount(value)}</span></>}
    </button>
  );
}

export function InventorySectionHeader({ visibleTabs, vendorTabs, tab, leafLabel, onSelectTab, isAdminRole, onAddProduct }) {
  const inVendors = vendorTabs.includes(tab);
  const sections = visibleTabs.filter((key) => key === "vendors" || !vendorTabs.includes(key));
  return (
    <AdminCommandHeader swipe
      title="Inventory"
      icon={Package}
      action={tab === "products" && isAdminRole ? { label: "Product", icon: Plus, onClick: onAddProduct } : null}
      sections={sections.map((key) => ({ key, label: leafLabel(key) }))}
      activeKey={inVendors ? "vendors" : tab}
      onSectionChange={onSelectTab}
      secondarySections={inVendors ? vendorTabs.map((key) => ({ key, label: key === "vendors" ? "All vendors" : leafLabel(key) })) : []}
      secondaryActiveKey={tab}
      onSecondaryChange={onSelectTab}
      secondaryAriaLabel="Vendors section"
    />
  );
}

export function ProductsSearchToolbar({ search, onSearchChange, filter, onFilterChange, stats, canAuthor, onSelectTab }) {
  const start = useRef(null);
  useLayoutEffect(() => {
    start.current?.scrollIntoView?.({ block: "nearest", behavior: "instant" });
  }, [search, filter]);
  const [all, inStock, low, documents, generics, ...pricing] = productFilters(stats?.products || {}, canAuthor);
  const hasActiveFilter = filter !== "all" || Boolean(search);
  const renderTab = ({ key, label, value, alert }) => (
    <CountTab key={key} label={label} value={value} showCount={Boolean(stats)} active={filter === key}
      alert={alert} onClick={() => onFilterChange?.(filter === key ? "all" : key)} />
  );
  const resetAll = () => {
    onFilterChange?.("all");
    onSearchChange("");
  };

  return (
    <>
      <div ref={start} aria-hidden="true" className="md:scroll-mt-3" />
      <div className="inv-search-sticky">
        <div className="relative">
          <SearchInput value={search} onChange={(e) => onSearchChange(e.target.value)} />
          {search && (
            <Button type="button" variant="ghost" aria-label="Clear search" onClick={() => onSearchChange("")} className="inv-search-clear">
              <X size={16} aria-hidden="true" />
            </Button>
          )}
        </div>
        <div className="inv-tabs-row u-scroll-strip">
          {renderTab({ ...all, label: "All" })}
          {renderTab(inStock)}
          {renderTab(low)}
          {renderTab(documents)}
          {renderTab(generics)}
          {stats && queueShortcuts(stats, canAuthor).map(({ tab, label, value }) => (
            <button key={tab} type="button" onClick={() => onSelectTab?.(tab)} className="inv-tab-btn inv-tab-shortcut u-focus-ring">
              <span className="u-nums font-semibold">{formatStatCount(value)}</span> {label}
            </button>
          ))}
          {hasActiveFilter && <button type="button" onClick={resetAll} className="inv-tab-btn u-focus-ring">Reset</button>}
          {canAuthor && pricing.map(renderTab)}
        </div>
      </div>
    </>
  );
}

// A delete names what it removes, and a refusal (the product still has
// records) is shown here, where the decision is being made.
export function ConfirmDeleteDialog({ title, action, onCancel, onConfirm, children }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const confirm = async () => {
    setBusy(true);
    setError("");
    try {
      await onConfirm();
    } catch (e) {
      setError(e?.message || "Request failed");
      setBusy(false);
    }
  };
  return (
    <Dialog open size="sm" onClose={busy ? undefined : onCancel}>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
      </DialogHeader>
      <DialogBody>
        <div className="text-ui-body">{children}</div>
        {error && <ActionFeedback error className="mt-3">{error}</ActionFeedback>}
      </DialogBody>
      <DialogFooter>
        <div className="grid w-full grid-cols-2 gap-2">
          <Button type="button" variant="ghost" className="w-full" disabled={busy} onClick={onCancel}>Cancel</Button>
          <Button type="button" variant="primary" className="w-full" loading={busy} onClick={confirm}>{action}</Button>
        </div>
      </DialogFooter>
    </Dialog>
  );
}

const PRODUCT_QUESTIONS = {
  Delete: { method: "DELETE", path: "", done: "Deleted", says: "This also deletes its vendor prices and price history. It cannot be undone." },
  Archive: { method: "POST", path: "/archive", done: "Archived", says: "It leaves Inventory and can no longer be picked. Its history stays, and you can restore it from Archived." },
};

// An opened product's buttons. An archived one is only restored; it is changed once it is back.
export function ProductRowActions({ product, expanded, onEdit, onChanged, showToast }) {
  const [asking, setAsking] = useState(null);
  const [restoring, setRestoring] = useState(false);
  const question = PRODUCT_QUESTIONS[asking];
  const send = async (path, method, done) => {
    await adminFetch(`/admin/inventory/${product.id}${path}`, { method });
    showToast(`${done} ${product.name}`);
    setAsking(null);
    onChanged();
  };
  const restore = async () => {
    setRestoring(true);
    try {
      await send("/restore", "POST", "Restored");
    } catch (e) {
      showToast(`Failed: ${e.message}`);
      setRestoring(false);
    }
  };
  return (
    <div onClick={(e) => e.stopPropagation()} className="grid auto-cols-fr grid-flow-col gap-2 xl:flex xl:justify-end xl:gap-1">
      {product.archivedAt ? <Button variant="row" loading={restoring} onClick={restore}>Restore</Button> : (
        <>
          {expanded && Object.keys(PRODUCT_QUESTIONS).map((label) => <Button key={label} variant="ghost" onClick={() => setAsking(label)}>{label}</Button>)}
          <Button variant="row" onClick={onEdit}>Edit</Button>
        </>
      )}
      {question && (
        <ConfirmDeleteDialog
          title={`${asking} ${product.name}?`}
          action={`${asking} product`}
          onCancel={() => setAsking(null)}
          onConfirm={() => send(question.path, question.method, question.done)}
        >
          {question.says}
        </ConfirmDeleteDialog>
      )}
    </div>
  );
}

export function formatMoney(value, decimals = 2) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return "—";
  return `$${numeric.toFixed(decimals)}`;
}
// "$6.44/fl oz"; only a price under a cent gets more decimals. Null when there is no price or unit.
export function formatUnitCost(value, unit) {
  if (value == null || !unit || !Number.isFinite(Number(value))) return null;
  const abs = Math.abs(Number(value));
  let decimals = 2;
  if (abs > 0 && abs < 0.01) decimals = abs < 0.001 ? 6 : 4;
  return `${formatMoney(value, decimals)}/${unitText(unit)}`;
}

// Render a server-provided unitPrices array as "$/g · $/oz · $/lb".
export function formatUnitPriceList(unitPrices) {
  if (!Array.isArray(unitPrices) || unitPrices.length === 0) return null;
  const parts = unitPrices.map((u) => formatUnitCost(u?.pricePerUnit, u?.unit)).filter(Boolean);
  return parts.length ? parts.join(" · ") : null;
}

// Products are bought on cost per gram, fluid ounce or pound (owner 2026-12-29), so that is the figure a screen leads
// with. The pack price stands in only when the size cannot be read.
export const unitCostText = ({ unitPrices, costPerUnit, costUnit, price }) => formatUnitPriceList(unitPrices)
  || formatUnitCost(costPerUnit, costUnit) || (price == null ? null : formatMoney(price));

// What the vendor charges for one pack: "$507.96 for 1 gal".
export const packText = (price, pack) => [formatMoney(price), pack].filter(Boolean).join(" for ");
