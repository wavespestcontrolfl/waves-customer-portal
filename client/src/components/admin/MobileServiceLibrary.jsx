// The phone's Discounts screen (viewport < 768px), rendered inside ServiceLibraryPage's shared
// workspace header: the list from GET /admin/discounts with % / $ suffix. The catalog is one
// list at every width (pages/admin/service-library/CatalogTab.jsx).

import { useState, useEffect, useCallback } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Percent,
  Plus,
} from "lucide-react";
import {
  ActionFeedback,
  Button,
  Checkbox,
  Field,
  Input,
  Select,
  UiSurface,
  SearchInput,
} from "../ui";
import { changedFields } from "../../lib/formChanges";
import SaveActions from "../../pages/admin/service-library/SaveActions";
import useRecords from "../../pages/admin/service-library/useRecords";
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

// Shared row styling for the drill-in lists.
const rowChrome =
  "ui-card flex min-h-[64px] items-center gap-3 bg-white border-hairline border-zinc-200 rounded-[14px] px-3 no-underline";
const editPanelChrome =
  "ui-card bg-zinc-50 border-hairline border-zinc-200 rounded-[14px] p-4 flex flex-col gap-4 text-ui-body";

function saveButtonLabel(saving, isNew) {
  if (saving) return "Saving…";
  return isNew ? "Create" : "Save";
}

function SearchBar({ value, onChange, label }) {
  return (
    <SearchInput
      value={value}
      onChange={(e) => onChange(e.target.value)}
      aria-label={label}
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

  // A discount that is off is listed too, after those that are on, so it can be found and switched back on.
  const ordered = [...discounts].sort((a, b) => (a.is_active === false) - (b.is_active === false));
  const found = rankDiscounts(ordered, query, formatAmount);
  const list = withOpenRecord(discounts, found, expandedId);

  return (
    // While a save runs, nothing else here can be tapped, so its answer always finds the same list and form.
    <fieldset disabled={saving} className="m-0 mx-auto min-w-0 max-w-[640px] border-0 p-0 pb-10">
      <Header
        title="Discounts"
        centerTitle
        onBack={onBack}
        showAdd={!onSecondaryNav}
        addVariant="primary"
        onAdd={openCreateForm}
      />{" "}
      <SearchBar
        value={query}
        onChange={setQuery}
        label="Search discounts"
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
          <Button variant="primary" onClick={load} className="mt-3">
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
                    {d.is_active === false && <div className="text-ui-body text-ink-secondary">Off</div>}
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

export default function MobileServiceLibrary({ onBackToCatalog, onSecondaryNav }) {
  return (
    <UiSurface
      density="touch"
      className="min-w-0 text-ui-body text-zinc-900"
    >
      <DiscountsView onBack={onBackToCatalog} onSecondaryNav={onSecondaryNav} />
    </UiSurface>
  );
}
