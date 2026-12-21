// admin-ui-standard: v1
import { useCallback, useEffect, useRef, useState } from "react";
import { ActionFeedback, Badge, Button, Card, Field, Input, SearchInput, Select } from "../../components/ui";
import { formatETDate } from "../../lib/timezone";
import { LoadRetry, adminFetch, unitText } from "./inventoryCompactHelpers";

function formatQuantity(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "0";
  return String(Math.round(n * 100) / 100).replace("-", "\u2212");
}

function formatCountedDate(value) {
  if (!value) return "";
  const formatted = formatETDate(value, { month: "short", day: "numeric" });
  return formatted ? formatted.replace(" ", "\u00a0") : "";
}

function firstNameOf(value) {
  return String(value || "").trim().split(/\s+/).filter(Boolean)[0] || "";
}

export function formatRequestSource(request, canAuthor) {
  if (request.customerName) return request.customerName;
  if (request.source === "auto_reorder") return "Auto-reorder sweep";
  const first = firstNameOf(request.createdByName);
  if (request.source === "tech_order_ask") {
    if (!canAuthor) return "Asked by you";
    return first ? `Asked by ${first}` : "Asked by tech";
  }
  if (request.source === "admin_order_screen") {
    return first ? `Added by ${first}` : "Added by office";
  }
  return request.source || "inventory";
}

function stockSubtitle(row, showThreshold) {
  const unit = unitText(row.inventoryUnit);
  if (showThreshold && row.lowStockThreshold != null) {
    const have = Number(row.inventoryOnHand ?? 0);
    const counted = formatCountedDate(row.lastCountedAt);
    return (
      <div className="text-ink-secondary text-ui-body u-nums">
        <span className={have <= 0 ? "text-alert-fg font-semibold" : undefined}>{formatQuantity(have)}</span>
        {` of ${formatQuantity(row.lowStockThreshold)}${unit ? ` ${unit}` : ""}`}
        {counted ? ` \u00b7 counted ${counted}` : ""}
      </div>
    );
  }
  if (row.inventoryOnHand != null) {
    const have = Number(row.inventoryOnHand);
    return (
      <div className="text-ink-secondary text-ui-body u-nums">
        <span className={have <= 0 ? "text-alert-fg font-semibold" : undefined}>{formatQuantity(have)}</span>
        {`${unit ? ` ${unit}` : ""} on hand`}
      </div>
    );
  }
  return <div className="text-ink-secondary text-ui-body">Stock not counted yet</div>;
}

function StockMeter({ onHand, limit }) {
  if (!(Number(limit) > 0)) return null;
  const pct = Math.max(0, Math.min(100, (Number(onHand || 0) / Number(limit)) * 100));
  return (
    <div className="inv-low-meter" aria-hidden="true">
      <div className="inv-low-meter-fill" style={{ width: `${pct}%` }} />
    </div>
  );
}

function validateOrderDraft(countText, selectedOption) {
  const trimmed = String(countText).trim();
  const numeric = Number(trimmed);
  if (!trimmed || !Number.isFinite(numeric) || numeric <= 0) {
    return { error: "Enter a positive number." };
  }
  if (selectedOption?.isPack && !Number.isInteger(numeric)) {
    return { error: "Enter a whole number for packs or containers." };
  }
  return { numeric };
}

function orderToastFor(data, canAuthor) {
  if (data.existing && data.alreadyOnList) return "Already on the office list.";
  if (data.existing) return canAuthor ? "Already on the list." : "Already on your list.";
  return canAuthor ? "Added to order list." : "Ask sent to the office.";
}

function OrderInlineComposer({
  productId, options, canAuthor, onOptionsRefresh, onDone, onCancel, showToast,
}) {
  const [count, setCount] = useState("1");
  const [sizeKey, setSizeKey] = useState(() => options[0]?.key || "");
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState("");
  const inFlightRef = useRef(false);

  useEffect(() => {
    setSizeKey((prev) => (options.some((o) => o.key === prev) ? prev : (options[0]?.key || "")));
  }, [options]);

  const selectedOption = options.find((o) => o.key === sizeKey) || options[0] || null;
  const submit = async () => {
    if (inFlightRef.current) return;
    const checked = validateOrderDraft(count, selectedOption);
    if (checked.error) { setFormError(checked.error); return; }
    inFlightRef.current = true;
    setSubmitting(true);
    setFormError("");
    try {
      const data = await adminFetch("/admin/inventory/restock-requests", {
        method: "POST",
        body: JSON.stringify({ productId, count: checked.numeric, sizeKey: selectedOption?.key || sizeKey }),
      });
      showToast?.(orderToastFor(data, canAuthor));
      onDone?.();
    } catch (err) {
      if (err.code === "size_options_changed" && Array.isArray(err.details?.sizeOptions)) {
        onOptionsRefresh(err.details.sizeOptions);
      }
      setFormError(err.message || "Could not save request.");
    } finally {
      inFlightRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <div className="inv-low-composer">
      <div className="grid grid-cols-2 gap-2">
        <Field label="How many">
          <Input
            type="number"
            inputMode="decimal"
            min="0"
            step={selectedOption?.isPack ? "1" : "any"}
            value={count}
            disabled={submitting}
            onChange={(e) => setCount(e.target.value)}
          />
        </Field>
        <Field label="Size">
          <Select value={sizeKey} disabled={submitting} onChange={(e) => setSizeKey(e.target.value)}>
            {options.map((opt) => (
              <option key={opt.key} value={opt.key}>{opt.label}</option>
            ))}
          </Select>
        </Field>
      </div>
      {formError && <ActionFeedback error>{formError}</ActionFeedback>}
      <div className="flex items-center gap-2">
        <Button type="button" variant="primary" disabled={submitting} onClick={submit}>
          {submitting ? (canAuthor ? "Adding..." : "Sending...") : (canAuthor ? "Add" : "Send ask")}
        </Button>
        <Button type="button" variant="ghost" disabled={submitting} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

function OrderProductRow({ row, canAuthor, showThreshold, onSubmitted, showToast }) {
  const [open, setOpen] = useState(false);
  const [options, setOptions] = useState(() => row.sizeOptions || []);

  useEffect(() => { setOptions(row.sizeOptions || []); }, [row.sizeOptions]);
  useEffect(() => { if (row.activeRequest) setOpen(false); }, [row.activeRequest]);

  const actionLabel = canAuthor ? "Add to order" : "Ask for this";
  return (
    <div className="inv-low-row" data-testid={`order-product-row-${row.id}`}>
      <div className="min-w-0">
        <div className="font-semibold text-ui-body text-ink-primary">{row.name}</div>
        {stockSubtitle(row, showThreshold)}
        {showThreshold && <StockMeter onHand={row.inventoryOnHand} limit={row.lowStockThreshold} />}
      </div>
      <div className="shrink-0">
        {row.activeRequest ? (
          <Badge tone="neutral">{row.activeRequest.label}</Badge>
        ) : open ? null : options.length > 0 ? (
          <Button type="button" variant="primary" className="whitespace-nowrap" onClick={() => setOpen(true)}>
            {actionLabel}
          </Button>
        ) : (
          <span className="text-ink-secondary text-ui-body">Tell the office</span>
        )}
      </div>
      {open && (
        <OrderInlineComposer
          productId={row.id}
          options={options}
          canAuthor={canAuthor}
          onOptionsRefresh={setOptions}
          onCancel={() => setOpen(false)}
          onDone={() => { setOpen(false); onSubmitted?.(); }}
          showToast={showToast}
        />
      )}
    </div>
  );
}

export function LowNowCard({ items, canAuthor, onSubmitted, showToast }) {
  if (!Array.isArray(items) || items.length === 0) return null;
  return (
    <Card className="p-4 mb-3" data-testid="low-now-card">
      <h2 className="inv-detail-title u-nums">{`Low now \u00b7 ${items.length}`}</h2>
      <div className="inv-low-list">
        {items.map((row) => (
          <OrderProductRow
            key={row.id}
            row={row}
            canAuthor={canAuthor}
            showThreshold
            onSubmitted={onSubmitted}
            showToast={showToast}
          />
        ))}
      </div>
    </Card>
  );
}

export function AskAnotherProductCard({ refreshKey = 0, onSubmitted, showToast }) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const seqRef = useRef(0);

  const runSearch = useCallback(async (text) => {
    const trimmed = String(text || "").trim();
    if (!trimmed) {
      seqRef.current += 1;
      setResults([]);
      setLoading(false);
      setError("");
      return;
    }
    const seq = ++seqRef.current;
    setLoading(true);
    setError("");
    try {
      const data = await adminFetch(`/admin/inventory/order-catalog?search=${encodeURIComponent(trimmed)}&limit=12`);
      if (seq !== seqRef.current) return;
      setResults(Array.isArray(data.products) ? data.products : []);
    } catch (err) {
      if (seq !== seqRef.current) return;
      setError(err.message || "Search failed");
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      seqRef.current += 1;
      setResults([]);
      setLoading(false);
      setError("");
      return undefined;
    }
    const timer = setTimeout(() => { void runSearch(trimmed); }, 180);
    return () => clearTimeout(timer);
  }, [query, refreshKey, runSearch]);

  const hasQuery = Boolean(query.trim());
  return (
    <Card className="p-4 mt-3" data-testid="ask-another-product-card">
      <h2 className="inv-detail-title">Ask for another product</h2>
      <SearchInput
        aria-label="Search products to ask for"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      {hasQuery && (
        <div className="mt-3">
          {loading ? (
            <ActionFeedback>Searching products...</ActionFeedback>
          ) : error ? (
            <LoadRetry what="products" error={error} onRetry={() => void runSearch(query)} />
          ) : results.length === 0 ? (
            <div className="text-ink-secondary text-ui-body">No matching products.</div>
          ) : (
            <div className="inv-low-list">
              {results.map((row) => (
                <OrderProductRow
                  key={row.id}
                  row={row}
                  canAuthor={false}
                  showThreshold={row.lowStockThreshold != null}
                  onSubmitted={onSubmitted}
                  showToast={showToast}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
