// Mobile-only Service Library views. Rendered inside ServiceLibraryPage's
// shared workspace header when viewport < 768px:
//   - All Services     — default searchable active catalog (+ Add Service & Categories)
//   - Categories       — services grouped by `category`, item counts + subcategory counts
//   - Discounts        — list from GET /admin/discounts with % / $ suffix

import { useState, useEffect, useCallback, useMemo } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Percent,
  Plus,
} from "lucide-react";
import {
  ActionFeedback,
  Button,
  Card,
  CardBody,
  Checkbox,
  Field,
  Input,
  Select,
  UiSurface,
} from "../ui";
import { SERVICE_CATEGORY_LABELS as CATEGORY_LABELS } from "../../constants/serviceCategories";
import { changedFields } from "../../lib/formChanges";
import { buildMobileServicePayload } from "../../lib/serviceLibraryPayload";
import SaveActions from "../../pages/admin/service-library/SaveActions";
import useRecords from "../../pages/admin/service-library/useRecords";
import { cleanSearchInput, matchesRecordQuery } from "@search-query";
import { filterAndRankServices } from "@service-search";
import { rankDiscounts } from "../../lib/catalog-search";

const API = import.meta.env.VITE_API_URL || "/api";

async function aFetch(path, opts = {}) {
  const response = await fetch(`${API}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
    },
    ...opts,
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw Object.assign(new Error(body?.error || `HTTP ${response.status}`), {
      code: body?.code,
    });
  }
  return response.json();
}

async function fetchAllServices(params) {
  const rows = [];
  let offset = 0;
  let total = 0;
  do {
    const pageParams = new URLSearchParams(params);
    pageParams.set("limit", "500");
    pageParams.set("offset", String(offset));
    const data = await aFetch(`/admin/services?${pageParams}`);
    const page = data.services || [];
    rows.push(...page);
    total = Number(data.total || rows.length);
    offset += page.length;
    if (page.length === 0) break;
  } while (rows.length < total);
  return rows;
}

// Shared row styling for the drill-in lists.
const rowChrome =
  "ui-card flex min-h-[64px] items-center gap-3 bg-white border-hairline border-zinc-200 rounded-[14px] px-3 no-underline";
const editPanelChrome =
  "ui-card bg-zinc-50 border-hairline border-zinc-200 rounded-[14px] p-4 flex flex-col gap-4 text-ui-body";

function saveButtonLabel(saving, isNew) {
  if (saving) return "Saving…";
  return isNew ? "Create" : "Save";
}

function SearchBar({ value, onChange, placeholder }) {
  return (
    <Input
      type="search"
      inputMode="search"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      aria-label={placeholder}
      className="mb-3"
    />
  );
}

function Header({ title, onBack, onAdd, showAdd = true, addVariant = "primary", centerTitle = false }) {
  return (
    <div className="mb-3 flex min-h-12 items-center justify-between">
      {" "}
      <Button
        onClick={onBack}
        aria-label="Back"
        variant="ghost"
        className="min-w-12 px-0"
      >
        <ChevronLeft size={20} aria-hidden />
      </Button>
      {centerTitle && (
        <h2 className="m-0 flex-1 text-center text-18 font-medium text-zinc-900">
          {title}
        </h2>
      )}
      {showAdd && onAdd ? (
        <Button
          variant={addVariant}
          onClick={onAdd}
          aria-label="Add"
          className="min-w-12 px-0"
        >
          <Plus size={20} aria-hidden />
        </Button>
      ) : (
        <div className="h-12 w-12" />
      )}
    </div>
  );
}

// ── Thumbnail (small square with Waves logo or category accent) ─────────
function Thumb({ icon }) {
  return (
    <div
      className="flex h-11 w-11 shrink-0 items-center justify-center rounded-sm bg-zinc-200 text-zinc-900"
      aria-hidden
    >
      {icon || (
        <img src="/waves-logo.png" alt="" className="w-8 h-8 object-contain" />
      )}
    </div>
  );
}

// ── Categories view ─────────────────────────────────────────────────────
function CategoriesView({ onBack }) {
  const [services, setServices] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [query, setQuery] = useState("");
  const [expandedKey, setExpandedKey] = useState(null);

  useEffect(() => {
    let current = true;
    setLoading(true);
    setLoadError(false);
    fetchAllServices(new URLSearchParams({ is_active: "true" }))
      .then((rows) => {
        if (current) setServices(rows);
      })
      .catch(() => {
        if (current) setLoadError(true);
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [loadAttempt]);

  const groups = useMemo(() => {
    // Group services by `category`. Count distinct subcategories within each
    // and keep the underlying service rows for the expanded panel.
    const map = new Map();
    for (const s of services) {
      const key = s.category || "other";
      if (!map.has(key)) map.set(key, { key, services: [], subs: new Set() });
      const g = map.get(key);
      g.services.push(s);
      if (s.subcategory) g.subs.add(s.subcategory);
    }
    return Array.from(map.values())
      .map((g) => ({
        key: g.key,
        label: CATEGORY_LABELS[g.key] || g.key,
        itemCount: g.services.length,
        subCount: g.subs.size,
        services: g.services,
        subs: Array.from(g.subs).sort(),
      }))
      .filter((g) => matchesRecordQuery([g.label, g.key, ...g.subs], query))
      .sort((a, b) => b.itemCount - a.itemCount);
  }, [services, query]);

  return (
    <div className="mx-auto max-w-[640px] pb-10">
      {" "}
      <Header title="Categories" centerTitle onBack={onBack} />{" "}
      <SearchBar
        value={query}
        onChange={setQuery}
        placeholder="Search Categories"
      />
      {loading ? (
        <div className="p-10 text-center text-ui-body text-ink-secondary">
          Loading…
        </div>
      ) : loadError ? (
        <ActionFeedback
          error
          onRetry={() => setLoadAttempt((attempt) => attempt + 1)}
          className="my-4"
        >
          Could not load categories.
        </ActionFeedback>
      ) : groups.length === 0 ? (
        <div className="p-10 text-center text-ui-body text-ink-secondary">
          No categories
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {groups.map((g) => {
            const isOpen = expandedKey === g.key;
            return (
              <div key={g.key} className="flex flex-col gap-2">
                {" "}
                <button
                  type="button"
                  onClick={() => setExpandedKey(isOpen ? null : g.key)}
                  aria-expanded={isOpen}
                  className={`${rowChrome} justify-between text-left u-focus-ring`}
                >
                  {" "}
                  <Thumb />{" "}
                  <div className="flex-1 min-w-0">
                    {" "}
                    <div className="truncate text-16 font-medium text-ink-primary">
                      {g.label}
                    </div>{" "}
                    <div className="mt-1 truncate text-ui-caption text-ink-tertiary">
                      {g.subCount} subcategor{g.subCount === 1 ? "y" : "ies"}
                    </div>{" "}
                  </div>{" "}
                  <div className="flex items-center gap-1 text-ui-body text-ink-secondary">
                    {" "}
                    <span className="u-nums">
                      {g.itemCount} item{g.itemCount === 1 ? "" : "s"}
                    </span>{" "}
                    <ChevronRight
                      size={18}
                      aria-hidden
                      className={
                        isOpen
                          ? "rotate-90 transition-transform"
                          : "transition-transform"
                      }
                    />
                  </div>{" "}
                </button>
                {isOpen && <CategoryDetail group={g} />}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function CategoryDetail({ group }) {
  // Group services by subcategory so the panel mirrors how Virginia thinks
  // about the catalog. "—" header is used when subcategory is null.
  const bySub = useMemo(() => {
    const map = new Map();
    for (const s of group.services) {
      const k = s.subcategory || "";
      if (!map.has(k)) map.set(k, []);
      map.get(k).push(s);
    }
    for (const arr of map.values()) {
      arr.sort((a, b) => (a.name || "").localeCompare(b.name || ""));
    }
    return Array.from(map.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  }, [group]);

  return (
    <Card className="bg-zinc-50">
      <CardBody className="space-y-4">
        {" "}
        <div className="text-ui-caption text-ink-tertiary">
          Categories are set per service. Edit a service from{" "}
          <span className="font-medium text-zinc-900">Catalog</span>{" "}to move it.
        </div>
        {bySub.map(([sub, svcs]) => (
          <div key={sub || "__none__"} className="flex flex-col gap-1">
            {" "}
            <div className="text-ui-caption font-medium text-ink-secondary">
              {sub || "Uncategorized"}
            </div>
            {svcs.map((s) => (
              <div
                key={s.id}
                className="flex min-h-11 items-center justify-between rounded-sm border-hairline border-zinc-200 bg-white px-3"
              >
                {" "}
                <span className="truncate text-ui-body text-ink-primary">
                  {s.name}
                </span>{" "}
                <span className="u-nums text-ui-body text-ink-tertiary">
                  {s.pricing_type === "fixed" && s.base_price
                    ? `$${Number(s.base_price).toFixed(0)}`
                    : s.pricing_type === "variable" ||
                        s.pricing_type === "quoted"
                      ? "Variable"
                      : "—"}
                </span>{" "}
              </div>
            ))}
          </div>
        ))}
      </CardBody>
    </Card>
  );
}

// The open record keeps its place until it is closed, also when its latest copy no longer fits the list.
function withOpenRecord(records, found, openId) {
  const open = records.find((record) => record.id === openId);
  if (!open || found.includes(open)) return found;
  return records.filter((record) => record === open || found.includes(record));
}

// ── Discounts view ──────────────────────────────────────────────────────
const fetchDiscounts = () =>
  aFetch("/admin/discounts").then((data) => (Array.isArray(data) ? data : []));

function DiscountsView({ onBack, onSecondaryNav }) {
  const { records: discounts, loading, error: loadError, reload: load, showSaved } = useRecords(fetchDiscounts);
  const [query, setQuery] = useState("");
  const [expandedId, setExpandedId] = useState(null);
  const [creating, setCreating] = useState(false);
  const [saving, setSaving] = useState(false);
  const openCreateForm = useMobileCatalogHeaderAction(onSecondaryNav, saving, setCreating, setExpandedId, "add-discount", "Add Discount");
  const loadLatest = () => {
    setSaving(true);
    return fetchDiscounts()
      .then((rows) => showSaved(rows.find((d) => d.id === expandedId)))
      .finally(() => setSaving(false));
  };

  const formatAmount = (d) => {
    const amt = Number(d.amount || 0);
    if (
      d.discount_type === "percentage" ||
      d.discount_type === "variable_percentage"
    ) {
      return `${Number.isInteger(amt) ? amt.toFixed(0) : Number(amt.toFixed(2))}%`;
    }
    if (
      d.discount_type === "fixed_amount" ||
      d.discount_type === "variable_amount"
    ) {
      return `−$${amt.toFixed(2)}`;
    }
    if (d.discount_type === "free_service") return "Free";
    return amt ? String(amt) : "—";
  };

  const found = rankDiscounts(
    discounts.filter((d) => d.is_active !== false),
    query,
    formatAmount,
  );
  const list = withOpenRecord(discounts, found, expandedId);

  return (
    // While a save runs, nothing else here can be tapped, so its answer always finds the same list and form.
    <fieldset disabled={saving} className="m-0 mx-auto min-w-0 max-w-[640px] border-0 p-0 pb-10">
      <Header
        title="Discounts"
        centerTitle
        onBack={onBack}
        showAdd={!onSecondaryNav}
        addVariant={creating || expandedId !== null ? "secondary" : "primary"}
        onAdd={openCreateForm}
      />{" "}
      <SearchBar
        value={query}
        onChange={setQuery}
        placeholder="Search discounts"
      />
      {creating && (
        <div className="mb-3">
          <DiscountEditPanel
            discount={null}
            saving={saving}
            setSaving={setSaving}
            onCancel={() => setCreating(false)}
            onSaved={async () => {
              await load();
              setCreating(false);
            }}
          />{" "}
        </div>
      )}
      {loadError ? (
        <div
          role="alert"
          className="p-6 text-center text-ui-body text-alert-fg"
        >
          <div>{loadError}</div>
          <Button variant="secondary" onClick={load} className="mt-3">
            Retry
          </Button>
        </div>
      ) : loading ? (
        <div className="p-10 text-center text-ui-body text-ink-secondary">
          Loading…
        </div>
      ) : list.length === 0 ? (
        <div className="p-10 text-center text-ui-body text-ink-secondary">
          No discounts
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {list.map((d) => {
            const isOpen = expandedId === d.id;
            return (
              <div key={d.id} className="flex flex-col gap-2">
                <button
                  type="button"
                  onClick={() => setExpandedId(isOpen ? null : d.id)}
                  aria-expanded={isOpen}
                  className={`${rowChrome} justify-between text-left u-focus-ring`}
                >
                  <Thumb icon={<Percent size={18} aria-hidden />} />{" "}
                  <div className="flex-1 min-w-0">
                    <div className="truncate text-16 font-medium text-ink-primary">
                      {d.name}
                    </div>{" "}
                  </div>{" "}
                  <div className="flex items-center gap-1 text-ui-body text-ink-primary">
                    <span className="u-nums font-medium">
                      {formatAmount(d)}
                    </span>{" "}
                    <ChevronRight
                      size={18}
                      aria-hidden
                      className={
                        isOpen
                          ? "rotate-90 text-ink-secondary transition-transform"
                          : "text-ink-secondary transition-transform"
                      }
                    />
                  </div>{" "}
                </button>
                {isOpen && (
                  <DiscountEditPanel
                    key={d.updated_at}
                    discount={d}
                    saving={saving}
                    setSaving={setSaving}
                    onLoadLatest={loadLatest}
                    onCancel={() => setExpandedId(null)}
                    onSaved={() => load().then(() => setExpandedId(null))}
                  />
                )}
              </div>
            );
          })}
        </div>
      )}
    </fieldset>
  );
}

const DISCOUNT_TYPES = [
  { value: "percentage", label: "Percentage (%)" },
  { value: "fixed_amount", label: "Fixed amount ($)" },
  { value: "variable_percentage", label: "Variable percentage" },
  { value: "variable_amount", label: "Variable amount" },
  { value: "free_service", label: "Free service" },
];

function DiscountEditPanel({ discount, saving, setSaving, onLoadLatest, onCancel, onSaved }) {
  const isNew = !discount?.id;
  const availableDiscountTypes = DISCOUNT_TYPES.filter(
    (type) =>
      type.value !== "free_service" ||
      discount?.discount_type === "free_service",
  );
  const [name, setName] = useState(discount?.name || "");
  const [discountType, setDiscountType] = useState(
    discount?.discount_type || "percentage",
  );
  const [amount, setAmount] = useState(
    discount?.amount != null ? String(discount.amount) : "0",
  );
  const [isActive, setIsActive] = useState(discount?.is_active !== false);
  const [error, setError] = useState(null);
  const [outdated, setOutdated] = useState(false);

  const submit = async (e) => {
    e.preventDefault();
    const payload = {
      name: name.trim(),
      discount_type: discountType,
      amount: amount === "" ? null : Number(amount),
      is_active: isActive,
    };
    const changes = isNew ? payload : changedFields(discount, payload);
    if (!Object.keys(changes).length) return onCancel();
    setSaving(true);
    setError(null);
    try {
      await aFetch(
        isNew ? "/admin/discounts" : `/admin/discounts/${discount.id}`,
        {
          method: isNew ? "POST" : "PUT",
          // The server refuses a change made on an older copy than its own.
          body: JSON.stringify({ ...changes, expected_updated_at: discount?.updated_at }),
        },
      );
      await onSaved();
    } catch (err) {
      setError(err.message || "Save failed");
      setOutdated(err.code === "record_changed");
    } finally {
      setSaving(false);
    }
  };
  // The latest copy opens a new editor. Until it is here, this one keeps what was typed.
  const loadLatest = () => onLoadLatest().catch(() => setError("The latest values did not load. Try again."));

  return (
    <form onSubmit={submit} className={editPanelChrome}>
      {isNew && (
        <div className="text-16 font-medium text-ink-primary">New Discount</div>
      )}
      {!isNew && (
        <div className="bg-white border-hairline border-zinc-200 rounded-sm px-3 py-2">
          {" "}
          <div className="text-ui-caption font-medium text-ink-tertiary">
            Quick Edit
          </div>{" "}
          <div className="mt-1 text-ui-caption text-ink-secondary">
            {[
              discount?.discount_key,
              discount?.service_key_filter &&
                `Service: ${discount.service_key_filter}`,
              discount?.promo_code && `Promo: ${discount.promo_code}`,
            ]
              .filter(Boolean)
              .join(" · ") || "General discount"}
          </div>{" "}
        </div>
      )}
      <Field label="Name">
        <Input
          value={name}
          onChange={(e) => setName(e.target.value)}
          required
        />
      </Field>{" "}
      <div className="grid grid-cols-2 gap-3">
        {" "}
        <Field label="Type">
          <Select
            value={discountType}
            onChange={(e) => setDiscountType(e.target.value)}
          >
            {availableDiscountTypes.map((t) => (
              <option key={t.value} value={t.value}>
                {t.label}
              </option>
            ))}
          </Select>
        </Field>{" "}
        <Field label="Amount">
          <Input
            type="number"
            inputMode="decimal"
            step="0.01"
            min="0"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            disabled={discountType === "free_service"}
          />
        </Field>{" "}
      </div>{" "}
      <Checkbox
        label="Active"
        checked={isActive}
        onChange={(e) => setIsActive(e.target.checked)}
      />
      {error && <ActionFeedback error>{error}</ActionFeedback>}
      <SaveActions
        outdated={outdated}
        onLoadLatest={loadLatest}
        label={saveButtonLabel(saving, isNew)}
        saving={saving}
        onCancel={onCancel}
      />
    </form>
  );
}

// ── All Services view ───────────────────────────────────────────────────
function ServiceCatalogActions({ showAdd = true, onAdd, onOpenCategories, creating, expandedId }) {
  return (
    <div className="mb-3 flex gap-2">
      {showAdd && (
        <Button
          variant={creating || expandedId !== null ? "secondary" : "primary"}
          onClick={onAdd}
          className="flex-1"
        >
          Add Service
        </Button>
      )}
      <Button
        variant="secondary"
        onClick={onOpenCategories}
        className="shrink-0"
      >
        Categories
      </Button>
    </div>
  );
}

function useMobileCatalogHeaderAction(onSecondaryNav, saving, setCreating, setExpandedId, key, label) {
  const onAdd = useCallback(() => {
    setCreating(true);
    setExpandedId(null);
  }, [setCreating, setExpandedId]);
  useEffect(() => {
    if (!onSecondaryNav) return undefined;
    onSecondaryNav({
      actions: [{ key, label, icon: Plus, onClick: onAdd, disabled: saving }],
    });
    return () => onSecondaryNav(null);
  }, [onSecondaryNav, onAdd, saving, key, label]);
  return onAdd;
}

const STATUS_PARAMS = {
  active: { is_active: "true" },
  inactive: { is_active: "false" },
  archived: { is_archived: "true" },
};

function AllServicesView({ onOpenCategories, onSecondaryNav }) {
  const [query, setQuery] = useState("");
  const [expandedId, setExpandedId] = useState(null);
  const [status, setStatus] = useState("active");
  const [creating, setCreating] = useState(false);
  const [saving, setSaving] = useState(false);
  const openCreateForm = useMobileCatalogHeaderAction(onSecondaryNav, saving, setCreating, setExpandedId, "add-service", "Add Service");
  // The list is hidden while it is read, and only the newest read counts, so no editor opens on a
  // copy about to be replaced.
  const fetchShown = useCallback(() => fetchAllServices(STATUS_PARAMS[status]), [status]);
  const { records: services, loading, error: loadError, reload: load, showSaved } = useRecords(fetchShown);
  const loadLatest = () => {
    setSaving(true);
    return fetchAllServices({ include_archived: "true" })
      .then((rows) => showSaved(rows.find((s) => s.id === expandedId)))
      .finally(() => setSaving(false));
  };

  const formatDuration = (m) => {
    const n = Number(m || 0);
    if (!n) return "";
    if (n === 60) return "1 hr";
    if (n % 60 === 0) return `${n / 60} hr`;
    if (n < 60) return `${n} min`;
    return `${Math.floor(n / 60)} hr ${n % 60} min`;
  };

  const formatPrice = (s) => {
    if (s.pricing_type === "variable" || s.pricing_type === "quoted")
      return "Variable";
    const p = Number(s.base_price || 0);
    return p ? `$${p.toFixed(0)}` : "Variable";
  };

  const cleanedQuery = cleanSearchInput(query);
  const found = cleanedQuery
    ? filterAndRankServices(services, cleanedQuery, { includeDescription: true })
    : [...services].sort((a, b) => (a.name || "").localeCompare(b.name || ""));
  const list = withOpenRecord(services, found, expandedId);

  return (
    // While a save runs, nothing else here can be tapped, so its answer always finds the same list and form.
    <fieldset disabled={saving} className="m-0 mx-auto min-w-0 max-w-[640px] border-0 p-0 pb-10">
      <ServiceCatalogActions
        showAdd={!onSecondaryNav}
        creating={creating}
        expandedId={expandedId}
        onAdd={openCreateForm}
        onOpenCategories={onOpenCategories}
      />
      {creating && (
        <div className="mb-3">
          <ServiceEditPanel
            service={null}
            saving={saving}
            setSaving={setSaving}
            onCancel={() => setCreating(false)}
            onSaved={async () => {
              setCreating(false);
              if (status === "active") await load();
              else setStatus("active");
            }}
          />{" "}
        </div>
      )}
      <SearchBar
        value={query}
        onChange={setQuery}
        placeholder="Search All Services"
      />
      <div className="mb-3 grid grid-cols-4 gap-2" role="group" aria-label="Service status">
        {[
          ["active", "Active"],
          ["inactive", "Inactive"],
          ["all", "All"],
          ["archived", "Archived"],
        ].map(([key, label]) => (
          <Button
            key={key}
            variant="secondary"
            aria-pressed={status === key}
            onClick={() => {
              setStatus(key);
              setExpandedId(null);
            }}
            className={
              status === key
                ? "w-full px-1 waves-pill-selected underline underline-offset-4"
                : "w-full px-1"
            }
          >
            {label}
          </Button>
        ))}
      </div>
      {loadError ? (
        <div
          role="alert"
          className="p-6 text-center text-ui-body text-alert-fg"
        >
          <div>{loadError}</div>
          <Button variant="secondary" onClick={load} className="mt-3">
            Retry
          </Button>
        </div>
      ) : loading ? (
        <div className="p-10 text-center text-ui-body text-ink-secondary">
          Loading…
        </div>
      ) : list.length === 0 ? (
        <div className="p-10 text-center text-ui-body text-ink-secondary">
          No services
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {list.map((s) => {
            const duration = formatDuration(s.default_duration_minutes);
            const price = formatPrice(s);
            const isOpen = expandedId === s.id;
            return (
              <div key={s.id} className="flex flex-col gap-2">
                <button
                  type="button"
                  onClick={() => setExpandedId(isOpen ? null : s.id)}
                  aria-expanded={isOpen}
                  className={`${rowChrome} justify-between py-2 text-left u-focus-ring`}
                >
                  <Thumb />{" "}
                  <div className="flex-1 min-w-0">
                    <div className="truncate text-16 font-medium text-ink-primary">
                      {s.name}
                    </div>
                    {(duration || s.is_archived) && (
                      <div className="mt-1 truncate text-ui-caption text-ink-tertiary">
                        {[duration, s.is_archived && "Archived"]
                          .filter(Boolean)
                          .join(" · ")}
                      </div>
                    )}
                  </div>{" "}
                  <div className="flex items-center gap-2">
                    <span className="u-nums text-ui-body font-medium text-ink-primary">
                      {price}
                    </span>{" "}
                    <ChevronRight
                      size={18}
                      aria-hidden
                      className={
                        isOpen
                          ? "rotate-90 text-ink-secondary transition-transform"
                          : "text-ink-secondary transition-transform"
                      }
                    />
                  </div>{" "}
                </button>
                {isOpen && (
                  <ServiceEditPanel
                    key={s.updated_at}
                    service={s}
                    saving={saving}
                    setSaving={setSaving}
                    onLoadLatest={loadLatest}
                    onCancel={() => setExpandedId(null)}
                    onSaved={() => load().then(() => setExpandedId(null))}
                  />
                )}
              </div>
            );
          })}
        </div>
      )}
    </fieldset>
  );
}

const PRICING_TYPES = [
  { value: "fixed", label: "Fixed price" },
  { value: "variable", label: "Variable" },
  { value: "quoted", label: "Quoted" },
];

function ServiceEditPanel({ service, saving, setSaving, onLoadLatest, onCancel, onSaved }) {
  const isNew = !service?.id;
  const isArchived = !!service?.is_archived;
  const [name, setName] = useState(service?.name || "");
  // Some services have no duration on purpose, so a stored blank opens as a blank.
  const [duration, setDuration] = useState(
    String((isNew ? 60 : service.default_duration_minutes) ?? ""),
  );
  const [pricingType, setPricingType] = useState(
    service?.pricing_type || "variable",
  );
  const [basePrice, setBasePrice] = useState(
    service?.base_price != null ? String(service.base_price) : "",
  );
  const [isActive, setIsActive] = useState(service?.is_active !== false);
  const [requiresServiceReport, setRequiresServiceReport] = useState(
    service?.requires_service_report !== false,
  );
  const [requiresApplicationLog, setRequiresApplicationLog] = useState(
    !!service?.requires_application_log,
  );
  const [requiredPhotoCount, setRequiredPhotoCount] = useState(
    String(service?.required_photo_count || 0),
  );
  const [requiresCustomerSignature, setRequiresCustomerSignature] = useState(
    !!service?.requires_customer_signature,
  );
  const [requiresCustomerNotice, setRequiresCustomerNotice] = useState(
    !!service?.requires_customer_notice,
  );
  const [closeoutTouched, setCloseoutTouched] = useState(false);
  const [error, setError] = useState(null);
  const [outdated, setOutdated] = useState(false);
  const toggleCloseout = (setter, value) => {
    setCloseoutTouched(true);
    setter(value);
  };

  const send = async (changes) => {
    setSaving(true);
    setError(null);
    try {
      await aFetch(
        isNew ? "/admin/services" : `/admin/services/${service.id}`,
        {
          method: isNew ? "POST" : "PUT",
          // The server refuses a change made on an older copy than its own.
          body: JSON.stringify({ ...changes, expected_updated_at: service?.updated_at }),
        },
      );
      await onSaved();
    } catch (err) {
      setError(err.message || "Save failed");
      setOutdated(err.code === "record_changed");
    } finally {
      setSaving(false);
    }
  };
  // The latest copy opens a new editor. Until it is here, this one keeps what was typed.
  const loadLatest = () => onLoadLatest().catch(() => setError("The latest values did not load. Try again."));

  const submit = (e) => {
    e.preventDefault();
    // Left alone, a new service takes its rules from its category. The server marks an old one's
    // rules "manual" when one of them is sent.
    const closeoutPayload = closeoutTouched
      ? {
          requires_service_report: requiresServiceReport,
          requires_application_log: requiresApplicationLog,
          required_photo_count:
            requiredPhotoCount === "" ? 0 : Number(requiredPhotoCount),
          requires_customer_signature: requiresCustomerSignature,
          requires_customer_notice: requiresCustomerNotice,
          ...(isNew && { closeout_requirements_source: "manual" }),
        }
      : {};
    const payload = buildMobileServicePayload({
      originalService: service,
      isNew,
      name,
      duration,
      pricingType,
      basePrice,
      isActive,
      closeoutPayload,
    });
    if (Object.keys(payload).length) send(payload);
    else onCancel();
  };

  const restore = () => send({ is_archived: false, is_active: true });

  return (
    <form onSubmit={submit} className={editPanelChrome}>
      {isNew ? (
        <div className="text-16 font-medium text-ink-primary">New Service</div>
      ) : (
        <div className="bg-white border-hairline border-zinc-200 rounded-sm px-3 py-2">
          {" "}
          <div className="text-ui-caption font-medium text-ink-tertiary">
            Quick Edit
          </div>{" "}
          <div className="mt-1 text-ui-caption text-ink-secondary">
            {[
              service?.service_key,
              CATEGORY_LABELS[service?.category] || service?.category,
              service?.billing_type,
              isArchived && "Archived",
            ]
              .filter(Boolean)
              .join(" · ")}
          </div>{" "}
        </div>
      )}
      <Field label="Name">
        <Input
          value={name}
          onChange={(e) => setName(e.target.value)}
          required
        />
      </Field>{" "}
      <div className="grid grid-cols-2 gap-3">
        {" "}
        <Field label="Duration (min)">
          <Input
            type="number"
            inputMode="numeric"
            step="5"
            min="0"
            value={duration}
            onChange={(e) => setDuration(e.target.value)}
          />
        </Field>{" "}
        <Field label="Pricing">
          <Select
            value={pricingType}
            onChange={(e) => setPricingType(e.target.value)}
          >
            {PRICING_TYPES.map((t) => (
              <option key={t.value} value={t.value}>
                {t.label}
              </option>
            ))}
          </Select>
        </Field>{" "}
      </div>
      {pricingType === "fixed" && (
        <Field label="Base price ($)">
          <Input
            type="number"
            inputMode="decimal"
            step="0.01"
            min="0"
            value={basePrice}
            onChange={(e) => setBasePrice(e.target.value)}
          />
        </Field>
      )}
      <Checkbox
        label="Active"
        checked={isActive}
        onChange={(e) => setIsActive(e.target.checked)}
      />
      <div className="border-t border-zinc-200 pt-3 flex flex-col gap-3">
        <div className="text-ui-body font-medium text-ink-primary">
          Closeout Requirements
        </div>
        <Checkbox
          label="Service report"
          checked={requiresServiceReport}
          onChange={(e) =>
            toggleCloseout(setRequiresServiceReport, e.target.checked)
          }
        />
        <Checkbox
          label="Application/material log"
          checked={requiresApplicationLog}
          onChange={(e) =>
            toggleCloseout(setRequiresApplicationLog, e.target.checked)
          }
        />
        <Field label="Required photos">
          <Input
            type="number"
            inputMode="numeric"
            step="1"
            min="0"
            value={requiredPhotoCount}
            onChange={(e) => {
              setCloseoutTouched(true);
              setRequiredPhotoCount(e.target.value);
            }}
          />
        </Field>
        <Checkbox
          label="Customer signature"
          checked={requiresCustomerSignature}
          onChange={(e) =>
            toggleCloseout(setRequiresCustomerSignature, e.target.checked)
          }
        />
        <Checkbox
          label="Customer notice"
          checked={requiresCustomerNotice}
          onChange={(e) =>
            toggleCloseout(setRequiresCustomerNotice, e.target.checked)
          }
        />
      </div>
      {error && <ActionFeedback error>{error}</ActionFeedback>}
      {isArchived && !outdated && (
        <Button onClick={restore}>
          Restore
        </Button>
      )}
      <SaveActions
        outdated={outdated}
        onLoadLatest={loadLatest}
        label={saveButtonLabel(saving, isNew)}
        saving={saving}
        onCancel={onCancel}
      />
    </form>
  );
}

// ── Root mobile component ───────────────────────────────────────────────
function resolveMobileView(value) {
  return value === "categories" || value === "discounts" ? value : "services";
}

export default function MobileServiceLibrary({
  initialView = "services",
  resetToken = 0,
  onBackToCatalog,
  onSecondaryNav,
}) {
  const [view, setView] = useState(() => resolveMobileView(initialView));

  useEffect(() => {
    setView(resolveMobileView(initialView));
  }, [initialView, resetToken]);

  const backToCatalog = () => {
    if (view === "discounts" && onBackToCatalog) onBackToCatalog();
    else setView("services");
  };

  let content = (
    <AllServicesView
      onOpenCategories={() => setView("categories")}
      onSecondaryNav={onSecondaryNav}
    />
  );
  if (view === "categories") content = <CategoriesView onBack={() => setView("services")} />;
  if (view === "discounts") content = <DiscountsView onBack={backToCatalog} onSecondaryNav={onSecondaryNav} />;
  return (
    <UiSurface
      density="touch"
      className="min-w-0 text-ui-body text-zinc-900"
    >
      {content}
    </UiSurface>
  );
}
