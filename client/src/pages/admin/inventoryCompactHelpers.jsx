import { useLayoutEffect, useRef, useState } from "react";
import { ChevronRight, Plus, Search, X } from "lucide-react";
import {
  ActionFeedback, Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Input, Select, cn,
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

// A read that failed: the error and Retry, never "Loading..." forever.
export function LoadRetry({ what, error, onRetry }) {
  return (
    <ActionFeedback error>
      Failed to load {what}: {error}{" "}
      <Button type="button" onClick={onRetry} variant="primary" className="ml-[8px]">
        Retry
      </Button>
    </ActionFeedback>
  );
}

const formatStatCount = (value) => (value == null ? "—" : String(value));
// Units are stored the way the server spells them (fl_oz). People read "fl oz".
export const unitText = (unit) => String(unit || "").replace(/_/g, " ");
const formatStockText = (p) =>
  p.inventoryOnHand == null ? "—" : `${p.inventoryOnHand} ${unitText(p.inventoryUnit)}`.trim();
const isOpenOrUnknown = (value) => value == null || value > 0;

export function ProductNameButton({ product, expanded, canAuthor }) {
  return (
    <button type="button" aria-label={product.name} aria-expanded={expanded} className="inv-row-toggle u-focus-ring">
      <span className="inv-row-name">{product.name}</span>
      <span className="inv-row-meta">
        {[product.category, product.containerSize].filter(Boolean).join(" · ") || "—"}
        {canAuthor && product.needsPricing && <span className="inv-meta-warn"> · Needs price</span>}
      </span>
    </button>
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
    { key: "low_stock", label: "Low Stock", value: products.lowStock, alert: products.lowStock > 0 },
    ...(canAuthor ? [
      { key: "priced", label: "Priced", value: products.priced },
      { key: "needs_price", label: "Needs Price", value: products.needsPrice },
    ] : []),
  ];
}

function statRows(stats, isAdminRole, showEmptyQueues = false) {
  if (!stats) return { inline: [], extra: [], product: [] };
  const approvals = stats.approvals?.pending;
  const restock = stats.restockRequests?.open;
  const product = productFilters(stats.products ?? {}, isAdminRole);
  const queue = [
    ...(isAdminRole ? [{ key: "approvals", label: "Pending Approvals", value: approvals, targetTab: "approvals", open: isOpenOrUnknown(approvals) }] : []),
    { key: "restock", label: "Restock", value: restock, targetTab: "restock", open: isOpenOrUnknown(restock) },
  ];
  const adminExtra = isAdminRole ? [
    { key: "vendors", label: "Vendors", value: stats.vendors?.total, targetTab: "vendors" },
    { key: "scrape", label: "Scrape Jobs", value: stats.scrapeJobs?.completed, targetTab: "scrape" },
  ] : [];
  if (showEmptyQueues) return { inline: queue, extra: adminExtra, product };
  return { inline: queue.filter((i) => i.open), extra: [...queue.filter((i) => !i.open), ...adminExtra], product };
}

function CountTab({ label, value, showCount, active, alert, onClick }) {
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

export function InventorySectionHeader({ visibleTabs, tab, leafLabel, onSelectTab, isAdminRole, onAddProduct }) {
  const stripRef = useRef(null);
  useLayoutEffect(() => {
    const activeEl = stripRef.current?.querySelector('[aria-current="page"]');
    activeEl?.scrollIntoView?.({ inline: "center", block: "nearest" });
  }, [tab]);

  return (
    <header className="inv-header">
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
        ref={stripRef}
        aria-label="Inventory section"
        className="inv-section-strip u-scroll-strip"
        onKeyDown={(event) => focusStripKey(event, event.currentTarget)}
      >
        {visibleTabs.map((key) => {
          const active = tab === key;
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
    </header>
  );
}

export function InventoryStatsBar({ stats, tab, isAdminRole, onSelectProductFilter, onSelectTab }) {
  const [countsOpen, setCountsOpen] = useState(false);
  const { inline, extra, product } = statRows(stats, isAdminRole);
  const disclosureItems = tab === "products" ? extra : [...product, ...extra];
  if (inline.length === 0 && disclosureItems.length === 0) return null;
  const openShortcut = (item) => {
    setCountsOpen(false);
    if (item.targetTab) onSelectTab(item.targetTab);
    else onSelectProductFilter(item.key);
  };

  return (
    <div className="inv-stats-wrap">
      <div className="inv-stats-bar">
        {inline.length > 0 && (
          <div className="inv-alert-strip">
            {inline.map((item, idx) => (
              <span key={item.key} className="inv-alert-strip-item">
                {idx > 0 && <span className="inv-alert-sep" aria-hidden="true">·</span>}
                <button type="button" onClick={() => openShortcut(item)} className="inv-inline-link u-focus-ring">
                  <span className="u-nums font-semibold">{formatStatCount(item.value)}</span> {item.label}
                </button>
              </span>
            ))}
          </div>
        )}
        {disclosureItems.length > 0 && (
          <button type="button" aria-expanded={countsOpen} onClick={() => setCountsOpen((o) => !o)} className={cn("inv-flat-toggle u-focus-ring", countsOpen && "inv-flat-toggle-open")}>
            {tab === "products" ? "More counts" : "Counts"}
          </button>
        )}
      </div>
      {countsOpen && disclosureItems.length > 0 && (
        <div className="inv-counts-strip" role="region" aria-label="Inventory counts">
          {disclosureItems.map((item) => (
            <button key={item.key} type="button" onClick={() => openShortcut(item)} className="inv-flat-link u-focus-ring">
              <span className={cn("u-nums font-semibold", item.alert && "text-alert-fg")}>{formatStatCount(item.value)}</span> {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function ExtraCountsStrip({ open, items, onSelect }) {
  if (!open || items.length === 0) return null;
  return (
    <div className="inv-counts-strip" role="region" aria-label="Inventory counts">
      {items.map((item) => (
        <button key={item.key} type="button" onClick={() => onSelect(item.targetTab)} className="inv-flat-link u-focus-ring">
          <span className="u-nums font-semibold">{formatStatCount(item.value)}</span> {item.label}
        </button>
      ))}
    </div>
  );
}

export function ProductsSearchToolbar({ search, onSearchChange, filter, onFilterChange, catFilter, onCatFilterChange, categories, stats, canAuthor, onSelectTab }) {
  const [countsOpen, setCountsOpen] = useState(false);
  const start = useRef(null);
  useLayoutEffect(() => {
    start.current?.scrollIntoView?.({ block: "nearest", behavior: "instant" });
  }, [search, filter, catFilter, countsOpen]);
  const [all, low, ...pricing] = productFilters(stats?.products || {}, canAuthor);
  const { inline, extra } = statRows(stats, canAuthor, true);
  const hasActiveFilter = filter !== "all" || Boolean(catFilter) || Boolean(search);
  const renderTab = ({ key, label, value, alert }) => (
    <CountTab key={key} label={label} value={value} showCount={Boolean(stats)} active={filter === key}
      alert={alert} onClick={() => onFilterChange?.(filter === key ? "all" : key)} />
  );
  const openTabShortcut = (targetTab) => {
    setCountsOpen(false);
    onSelectTab?.(targetTab);
  };
  const resetAll = () => {
    onFilterChange?.("all");
    onCatFilterChange("");
    onSearchChange("");
  };

  return (
    <>
      <div ref={start} aria-hidden="true" className="md:scroll-mt-3" />
      <div className="inv-search-sticky">
        <div className="inv-search-controls">
          <div className="inv-search-field">
            <Search size={16} aria-hidden="true" className="inv-search-icon" />
            <Input type="search" aria-label="Search" value={search} onChange={(e) => onSearchChange(e.target.value)} className="inv-search-input" />
            {search && (
              <Button type="button" variant="ghost" aria-label="Clear search" onClick={() => onSearchChange("")} className="inv-search-clear">
                <X size={16} aria-hidden="true" />
              </Button>
            )}
          </div>
          <Select aria-label="Product category" value={catFilter} onChange={(e) => onCatFilterChange(e.target.value)} className="inv-category-select">
            <option value="">All Categories</option>
            {categories.map((c) => <option key={c.name} value={c.name}>{c.name} ({c.count})</option>)}
          </Select>
        </div>
        <div className="inv-tabs-row u-scroll-strip">
          {renderTab({ ...all, label: "All" })}
          {renderTab(low)}
          {inline.map((item) => (
            <button key={item.key} type="button" onClick={() => openTabShortcut(item.targetTab)} className="inv-tab-btn inv-tab-shortcut u-focus-ring">
              <span className="u-nums font-semibold">{formatStatCount(item.value)}</span> {item.label}
            </button>
          ))}
          {hasActiveFilter && <button type="button" onClick={resetAll} className="inv-tab-btn u-focus-ring">Reset</button>}
          {canAuthor && pricing.map(renderTab)}
          {extra.length > 0 && (
            <button type="button" aria-expanded={countsOpen} onClick={() => setCountsOpen((o) => !o)} className={cn("inv-tab-btn u-focus-ring", countsOpen && "inv-tab-active")}>
              More counts
            </button>
          )}
        </div>
      </div>
      <ExtraCountsStrip open={countsOpen} items={extra} onSelect={openTabShortcut} />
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
