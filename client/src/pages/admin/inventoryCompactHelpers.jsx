// admin-ui-standard: v1
import { blockText, blocksPerStockUnit, shownStock } from "../../lib/bait-blocks";
import { MakerName } from "../../components/admin/BrandLogo";
import ProductPhoto from "../../components/ProductPhoto";
import { stockInOunces } from "../../lib/dry-ounces";
import { useLayoutEffect, useRef, useState } from "react";
import { ChevronRight, Plus, X } from "lucide-react";
import {
  ActionFeedback, Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Field, Input, SearchInput, Select, cn,
} from "../../components/ui";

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
        throw Object.assign(new Error(reason || `HTTP ${r.status}`), { status: r.status, code: body?.code, details: body });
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
const AMOUNT = { type: "number", inputMode: "decimal", step: "0.0001" };
// The form takes the place of a tall opened product, so its top can start above the screen.
export const showForm = (el) => { el?.focus({ preventScroll: true }); el?.scrollIntoView?.({ block: "nearest" }); };
// New product and Edit. A new product picks its default unit; a saved one shows its package size.
export function ProductForm({ title, form, setForm, saving, onCancel, onSave, children }) {
  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));
  // Bait is typed in blocks, so its form has no stock unit to pick. Any other amount is typed in the stock unit,
  // whatever unit the list shows it in.
  const amountUnit = form.inBlocks ? "blocks" : unitText(form.inventoryUnit);
  const amountLabel = (label) => amountUnit ? `${label} (${amountUnit})` : label;
  const box = (key, label, input) => <Field label={label}><Input value={form[key]} onChange={set(key)} {...input} /></Field>;
  const longIngredient = (form.activeIngredient || "").length > INGREDIENT_MAX; // said, never cut: a pasted list may lose its end
  return (
    <div ref={showForm} tabIndex={-1} className="inv-product-form">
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
        {box("inventoryOnHand", amountLabel("On hand"), AMOUNT)}
        {!form.inBlocks && <Field label="Stock unit"><UnitSelect value={form.inventoryUnit} onChange={set("inventoryUnit")} /></Field>}
        {box("lowStockThreshold", amountLabel("Low at"), AMOUNT)}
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
// Units are stored the way the server spells them (fl_oz). People read "fl oz".
export const unitText = (unit) => String(unit || "").replace(/_/g, " ");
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
  return `${amount} ${unitText(p.inventoryUnit || (amount === 0 && sizeUnit(p.containerSize)))}`.trim();
};

export function ProductNameButton({ product, expanded, canAuthor }) {
  const label = product.displayName || product.name;
  return (
    <div className="flex items-center gap-[10px]">
      {/* The picture's space stays when there is none, so the names line up. */}
      <span className="w-[40px] shrink-0"><ProductPhoto url={product.photoUrl} size={40} enlarge={label} /></span>
      <button type="button" aria-label={label} aria-expanded={expanded} className="inv-row-toggle u-focus-ring">
        <span className="inv-row-name">
          <MakerName of={product.manufacturer} product={product.name}>{label}</MakerName>
          {product.active === false && <span className="inv-row-inactive"> · Inactive</span>}
        </span>
        <span className="inv-row-meta">
          {[product.categoryGroup || product.category, product.containerSize].filter(Boolean).join(" · ") || "—"}
          {canAuthor && product.needsPricing && <span className="inv-meta-warn"> · Needs price</span>}
        </span>
      </button>
    </div>
  );
}

export function ProductStock({ product }) {
  return (
    <span className="inv-stock-cell-inner">
      <span className="inv-stock-values">
        <span className="inv-stock-qty">{formatStockText(product)}</span>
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
    ...(canAuthor ? [
      { key: "priced", label: "Priced", value: products.priced },
      { key: "needs_price", label: "Needs Price", value: products.needsPrice },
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

function focusStripKey(event, container) {
  const buttons = Array.from(container.querySelectorAll("button"));
  const idx = buttons.indexOf(event.target);
  if (idx < 0) return;
  let nextIdx = -1;
  if (event.key === "ArrowRight") nextIdx = (idx + 1) % buttons.length;
  else if (event.key === "ArrowLeft") nextIdx = (idx - 1 + buttons.length) % buttons.length;
  else if (event.key === "Home") nextIdx = 0;
  else if (event.key === "End") nextIdx = buttons.length - 1;
  if (nextIdx < 0) return;
  event.preventDefault();
  buttons[nextIdx].focus();
  buttons[nextIdx].scrollIntoView?.({ inline: "nearest", block: "nearest" });
}

export function InventorySectionHeader({ visibleTabs, vendorTabs, tab, leafLabel, onSelectTab, isAdminRole, onAddProduct }) {
  const headerRef = useRef(null);
  // A count that loads later widens its label and can push the open section off a phone, so it is revealed again.
  const labels = visibleTabs.map(leafLabel).join();
  useLayoutEffect(() => {
    headerRef.current?.querySelectorAll('[aria-current="page"]')
      .forEach((el) => el.scrollIntoView?.({ inline: "center", block: "nearest" }));
  }, [tab, labels]);
  const inVendors = vendorTabs.includes(tab);
  const sections = visibleTabs.filter((key) => key === "vendors" || !vendorTabs.includes(key));

  return (
    <header ref={headerRef} className="inv-header">
      <div className="inv-header-top">
        <h1 className="inv-header-title sr-only md:not-sr-only">Inventory</h1>
        {tab === "products" && isAdminRole && (
          <Button
            type="button"
            density="comfortable"
            variant="primary"
            onClick={onAddProduct}
            className="ui-command-action inv-add-btn"
          >
            <Plus size={15} strokeWidth={1.9} aria-hidden="true" />
            <span>Add Product</span>
          </Button>
        )}
      </div>
      <nav
        aria-label="Inventory section"
        className="inv-section-strip u-scroll-strip"
        onKeyDown={(event) => focusStripKey(event, event.currentTarget)}
      >
        {sections.map((key) => {
          const active = tab === key || (key === "vendors" && inVendors);
          return (
            <button
              key={key}
              type="button"
              aria-current={active ? "page" : undefined}
              onClick={() => onSelectTab(key)}
              className={cn("inv-section-btn u-focus-ring", active && "inv-section-btn-active")}
            >
              {leafLabel(key)}
            </button>
          );
        })}
      </nav>
      {inVendors && (
        <nav aria-label="Vendors section" className="inv-tabs-row u-scroll-strip" onKeyDown={(event) => focusStripKey(event, event.currentTarget)}>
          {vendorTabs.map((key) => (
            <button key={key} type="button" aria-current={tab === key ? "page" : undefined} onClick={() => onSelectTab(key)}
              className={cn("inv-tab-btn u-focus-ring", tab === key && "inv-tab-active")}>
              {key === "vendors" ? "All vendors" : leafLabel(key)}
            </button>
          ))}
        </nav>
      )}
    </header>
  );
}

export function ProductsSearchToolbar({ search, onSearchChange, filter, onFilterChange, stats, canAuthor, onSelectTab }) {
  const start = useRef(null);
  useLayoutEffect(() => {
    start.current?.scrollIntoView?.({ block: "nearest", behavior: "instant" });
  }, [search, filter]);
  const [all, inStock, low, ...pricing] = productFilters(stats?.products || {}, canAuthor);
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
          <Button type="button" variant="primary" className="w-full" disabled={busy} onClick={confirm}>
            {busy ? "Deleting…" : action}
          </Button>
        </div>
      </DialogFooter>
    </Dialog>
  );
}
