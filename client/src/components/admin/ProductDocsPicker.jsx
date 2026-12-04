import React, { useEffect, useMemo, useState } from "react";
import { ActionFeedback, Button, Checkbox, Input } from "../ui";
import { adminLoginUrl } from "../../utils/admin-fetch";

const API_BASE = import.meta.env.VITE_API_URL || "/api";
const authHeaders = () => ({
  "Content-Type": "application/json",
  Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
});

function docKey(productId, docType) {
  return `${productId}:${docType}`;
}

function matchesSearch(product, query) {
  if (!query) return true;
  const hay = `${product.name || ""} ${product.epaRegNumber || ""} ${product.activeIngredient || ""} ${product.category || ""}`.toLowerCase();
  return hay.includes(query);
}

function ProductDocRow({ product, selectedKeys, atCap, disabled, onToggle }) {
  const labelChecked = selectedKeys.has(docKey(product.id, "label"));
  const sdsChecked = selectedKeys.has(docKey(product.id, "sds"));
  const subParts = [
    product.epaRegNumber ? `EPA #${product.epaRegNumber}` : "",
    product.activeIngredient || "",
  ].filter(Boolean);

  return (
    <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 px-3 py-2.5 bg-white">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
          <span className="text-14 font-medium text-ink-primary [overflow-wrap:anywhere]">{product.name}</span>
          {product.suggested && (
            <span className="inline-flex items-center px-2 py-0.5 rounded-sm text-14 font-medium bg-zinc-100 text-ink-primary border border-zinc-300 shrink-0">
              Suggested
            </span>
          )}
        </div>
        {subParts.length > 0 && (
          <p className="text-14 text-ink-secondary [overflow-wrap:anywhere] mt-0.5">{subParts.join(" · ")}</p>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2 shrink-0">
        {product.hasLabel && (
          <label
            className={`inline-flex items-center gap-1.5 min-h-9 px-2.5 py-1 rounded-sm border text-14 cursor-pointer select-none ${
              labelChecked ? "border-zinc-900 bg-zinc-100 font-medium" : "border-zinc-200 bg-white"
            } ${(disabled || (!labelChecked && atCap)) ? "opacity-50 cursor-not-allowed" : ""}`}
          >
            <Checkbox
              aria-label={`Attach ${product.name} Label`}
              checked={labelChecked}
              disabled={disabled || (!labelChecked && atCap)}
              onChange={() => onToggle(product, "label")}
            />
            <span>Label</span>
          </label>
        )}
        {product.hasSds && (
          <label
            className={`inline-flex items-center gap-1.5 min-h-9 px-2.5 py-1 rounded-sm border text-14 cursor-pointer select-none ${
              sdsChecked ? "border-zinc-900 bg-zinc-100 font-medium" : "border-zinc-200 bg-white"
            } ${(disabled || (!sdsChecked && atCap)) ? "opacity-50 cursor-not-allowed" : ""}`}
          >
            <Checkbox
              aria-label={`Attach ${product.name} SDS`}
              checked={sdsChecked}
              disabled={disabled || (!sdsChecked && atCap)}
              onChange={() => onToggle(product, "sds")}
            />
            <span>SDS</span>
          </label>
        )}
      </div>
    </div>
  );
}

export default function ProductDocsPicker({ estimateId, selected = [], onChange, disabled = false }) {
  const [catalog, setCatalog] = useState({ loaded: false, enabled: false, maxDocs: 4, products: [] });
  const [loadError, setLoadError] = useState("");
  const [retryKey, setRetryKey] = useState(0);
  const [search, setSearch] = useState("");
  const [expanded, setExpanded] = useState(true);

  useEffect(() => {
    const controller = new AbortController();
    setLoadError("");
    fetch(`${API_BASE}/admin/estimates/${estimateId}/product-docs`, {
      headers: authHeaders(),
      signal: controller.signal,
    })
      .then(async (response) => {
        if (response.status === 401) {
          window.location.href = adminLoginUrl(window.location);
          return;
        }
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || "Could not load product labels.");
        if (!controller.signal.aborted) {
          const isEnabled = data.enabled === true && Array.isArray(data.products);
          setCatalog({
            loaded: true,
            enabled: isEnabled,
            maxDocs: Number(data.maxDocs) > 0 ? Number(data.maxDocs) : 4,
            products: isEnabled ? data.products : [],
          });
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setLoadError(err.message || "Could not load product labels.");
          setCatalog((prev) => ({ ...prev, loaded: true }));
        }
      });
    return () => controller.abort();
  }, [estimateId, retryKey]);

  const productById = useMemo(
    () => new Map(catalog.products.map((p) => [p.id, p])),
    [catalog.products],
  );
  const selectedKeys = useMemo(
    () => new Set(selected.map((item) => docKey(item.productId, item.docType))),
    [selected],
  );
  const filteredProducts = useMemo(() => {
    const query = search.trim().toLowerCase();
    return catalog.products.filter((p) => matchesSearch(p, query));
  }, [catalog.products, search]);

  if (loadError) {
    return (
      <ActionFeedback error className="my-2">
        <span>{loadError}</span>
        <div className="mt-2">
          <Button variant="secondary" onClick={() => setRetryKey((k) => k + 1)}>
            Retry product labels
          </Button>
        </div>
      </ActionFeedback>
    );
  }

  if (!catalog.loaded || !catalog.enabled || catalog.products.length === 0) {
    return null;
  }

  const maxDocs = catalog.maxDocs;
  const atCap = selected.length >= maxDocs;
  const suggestedCount = catalog.products.filter((p) => p.suggested).length;

  function toggleDoc(product, docType) {
    if (disabled) return;
    const key = docKey(product.id, docType);
    if (selectedKeys.has(key)) {
      onChange(selected.filter((item) => docKey(item.productId, item.docType) !== key));
      return;
    }
    if (atCap) return;
    onChange([...selected, { productId: product.id, docType }]);
  }

  function removeDoc(productId, docType) {
    if (disabled) return;
    const key = docKey(productId, docType);
    onChange(selected.filter((item) => docKey(item.productId, item.docType) !== key));
  }

  return (
    <div className="rounded-sm border border-zinc-200 bg-zinc-50/60 p-3 space-y-2.5 min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className="w-full text-left flex flex-wrap items-center justify-between gap-2 font-medium text-14 text-ink-primary bg-transparent border-0 p-0 shadow-none u-focus-ring"
        >
          <span className="inline-flex flex-wrap items-center gap-2 min-w-0">
            <span>Product labels &amp; SDS (optional)</span>
            <span className="inline-flex items-center px-2 py-0.5 rounded-sm bg-white border border-zinc-200 text-14 text-ink-secondary">
              {selected.length}/{maxDocs} selected
            </span>
            {suggestedCount > 0 && (
              <span className="inline-flex items-center px-2 py-0.5 rounded-sm bg-zinc-100 border border-zinc-300 text-14 text-ink-primary">
                {suggestedCount} suggested
              </span>
            )}
          </span>
          <span className="text-14 font-normal text-ink-secondary">{expanded ? "Hide" : "Show"}</span>
        </button>
      </div>

      {selected.length > 0 && (
        <div className="flex flex-wrap gap-1.5 min-w-0" aria-label="Selected product documents">
          {selected.map((item) => {
            const product = productById.get(item.productId);
            const label = `${product?.name || item.productId} (${item.docType.toUpperCase()})`;
            return (
              <span
                key={docKey(item.productId, item.docType)}
                className="inline-flex items-center gap-1.5 max-w-full min-w-0 px-2 py-1 rounded-sm bg-white border border-zinc-300 text-14 text-ink-primary"
              >
                <span className="min-w-0 [overflow-wrap:anywhere]">{label}</span>
                <button
                  type="button"
                  disabled={disabled}
                  aria-label={`Remove ${label}`}
                  onClick={() => removeDoc(item.productId, item.docType)}
                  className="shrink-0 bg-transparent border-0 p-0.5 text-ink-secondary hover:text-ink-primary disabled:opacity-50"
                >
                  ×
                </button>
              </span>
            );
          })}
        </div>
      )}

      {expanded && (
        <div className="space-y-2">
          <Input
            type="search"
            aria-label="Filter products by name or EPA #"
            placeholder="Filter products by name or EPA #"
            disabled={disabled}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          {atCap && (
            <p className="text-14 text-ink-secondary">Maximum {maxDocs} documents selected for this email.</p>
          )}
          <div className="max-h-52 overflow-y-auto divide-y divide-zinc-200 border border-zinc-200 rounded-sm bg-white">
            {filteredProducts.length === 0 ? (
              <p className="px-3 py-2.5 text-14 text-ink-secondary">No matching products found.</p>
            ) : (
              filteredProducts.map((product) => (
                <ProductDocRow
                  key={product.id}
                  product={product}
                  selectedKeys={selectedKeys}
                  atCap={atCap}
                  disabled={disabled}
                  onToggle={toggleDoc}
                />
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}
