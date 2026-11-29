import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActionFeedback,
  Badge,
  Button,
  Card,
  Checkbox,
  Field,
  Input,
} from "../ui";

const API_BASE = import.meta.env.VITE_API_URL || "/api";
const DOLLARS_RE = /^\d+(?:\.\d{1,2})?$/;

const DEFAULT_SOLE_BUYER_RULE =
  "While auto-reorder is on for an approved Sticker Mule item, the robot is the only buyer. Do not order approved items by hand on stickermule.com unless an alert explicitly confirms no vendor order is open and asks you to buy by hand, or you turn auto-reorder off first and confirm no in-flight or open Sticker Mule order exists on the Restock tab.";

function formatSavedAtET(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("en-US", {
    timeZone: "America/New_York",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
}

export function centsToDollarString(cents) {
  if (!Number.isInteger(cents) || cents <= 0) return "";
  return (cents / 100).toFixed(2);
}

// Exact decimal-string parser (no floating-point rounding drift).
export function parseDollarsToCents(raw) {
  const trimmed = String(raw ?? "").trim().replace(/^\$/, "");
  if (trimmed === "") return { ok: true, cents: null };
  if (!DOLLARS_RE.test(trimmed)) {
    return {
      ok: false,
      error: "Enter a whole dollar amount or up to two decimals (for example 350 or 350.00).",
    };
  }
  const [whole, frac = ""] = trimmed.split(".");
  const cents = Number(whole) * 100 + Number(frac.padEnd(2, "0"));
  if (!Number.isSafeInteger(cents) || cents < 100 || cents > 10000000) {
    return { ok: false, error: "Limit must be between $1.00 and $100,000.00." };
  }
  return { ok: true, cents };
}

function authHeaders() {
  return {
    Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
    "Content-Type": "application/json",
  };
}

async function fetchAutoOrderPolicy() {
  const res = await fetch(`${API_BASE}/admin/inventory/auto-order-policy`, {
    headers: authHeaders(),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    throw Object.assign(new Error(body?.error || `HTTP ${res.status}`), {
      status: res.status,
      code: body?.code,
      details: body,
    });
  }
  return body || {};
}

async function putAutoOrderPolicy(payload) {
  const res = await fetch(`${API_BASE}/admin/inventory/auto-order-policy`, {
    method: "PUT",
    headers: authHeaders(),
    body: JSON.stringify(payload),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    throw Object.assign(new Error(body?.error || `HTTP ${res.status}`), {
      status: res.status,
      code: body?.code,
      details: body,
    });
  }
  return body || {};
}

function formatStock(item) {
  const onHand = item.inventoryOnHand == null ? "—" : item.inventoryOnHand;
  const threshold = item.lowStockThreshold == null ? "—" : item.lowStockThreshold;
  const unit = item.inventoryUnit ? ` ${item.inventoryUnit}` : "";
  return `Stock ${onHand} / low ${threshold}${unit}`;
}

function formatPrice(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? `$${n.toFixed(2)}` : "No price";
}

function buildPayload({ enabled, approvedItems, perOrderText, monthlyText, revision, itemsLoadError }) {
  if (enabled && itemsLoadError) {
    return { error: "Reload the Sticker Mule item catalog before turning auto-reorder on." };
  }
  const per = parseDollarsToCents(perOrderText);
  if (!per.ok) return { error: `Per-order limit: ${per.error}` };
  const mon = parseDollarsToCents(monthlyText);
  if (!mon.ok) return { error: `Monthly limit: ${mon.error}` };
  if ((per.cents == null) !== (mon.cents == null)) {
    return { error: "Enter both the per-order limit and the monthly limit, or leave both blank while off." };
  }
  if (per.cents != null && mon.cents != null && per.cents > mon.cents) {
    return { error: "Per-order limit cannot exceed the monthly limit." };
  }
  if (enabled && (per.cents == null || mon.cents == null)) {
    return { error: "Set both spending limits before turning Sticker Mule auto-reorder on." };
  }
  if (enabled && approvedItems.length === 0) {
    return { error: "Select at least one eligible Sticker Mule item before turning auto-reorder on." };
  }
  return {
    payload: {
      enabled,
      approvedItems,
      maxPerOrderCents: per.cents,
      maxMonthlyCents: mon.cents,
      expectedRevision: revision,
    },
  };
}

function PolicyItemsList({ items, approvedItems, onToggle, readOnly }) {
  const knownKeys = new Set(items.map((i) => i.itemKey).filter(Boolean));
  const orphanKeys = approvedItems.filter((k) => !knownKeys.has(k));
  if (items.length === 0 && orphanKeys.length === 0) {
    return (
      <div className="text-ui-body text-ink-secondary">
        No active Sticker Mule products found in the catalog.
      </div>
    );
  }
  return (
    <div className="grid gap-[8px]">
      {items.map((item) => {
        const key = item.itemKey || item.productId;
        const checked = !!item.itemKey && approvedItems.includes(item.itemKey);
        const disabled = readOnly || (!item.eligible && !checked);
        return (
          <div
            key={key}
            className="flex items-start justify-between gap-[10px] flex-wrap rounded border-hairline border-zinc-200 px-[10px] py-[8px]"
          >
            <div>
              <Checkbox
                label={item.name}
                checked={checked}
                disabled={disabled}
                onChange={() => item.itemKey && onToggle(item.itemKey)}
              />
              <div className="text-ui-caption text-ink-secondary ml-[24px] mt-[2px]">
                SKU {item.vendorSku || "missing"} · {formatStock(item)} · Reorder{" "}
                {item.reorderQuantity ?? "—"} · {formatPrice(item.unitPrice)}
              </div>
              {!item.eligible && (
                <div className="text-ui-caption text-amber-800 ml-[24px] mt-[2px]">
                  Needs &ldquo;Reorder when low&rdquo; enabled and an approved Sticker Mule price row before enabling.
                </div>
              )}
            </div>
          </div>
        );
      })}
      {orphanKeys.map((orphanKey) => (
        <div
          key={orphanKey}
          className="rounded border-hairline border-amber-300 bg-amber-50 px-[10px] py-[8px]"
        >
          <Checkbox
            label={`${orphanKey} (no longer eligible in catalog — uncheck to remove)`}
            checked
            disabled={readOnly}
            onChange={() => onToggle(orphanKey)}
          />
        </div>
      ))}
    </div>
  );
}

function InFlightOrdersNotice({ orders }) {
  if (!Array.isArray(orders) || orders.length === 0) return null;
  const summary = orders
    .map((o) => `${o.productName || "Sticker Mule item"}${o.vendorSku ? ` (SKU ${o.vendorSku})` : ""}`)
    .join(", ");
  return (
    <ActionFeedback error>
      An automatic Sticker Mule order is already in flight right now: {summary}. Wait for it to finish on the Restock tab below before ordering by hand.
    </ActionFeedback>
  );
}

function formatOrderSummary(orders) {
  return orders
    .map((o) => {
      const name = o.productName || "Sticker Mule item";
      const parts = [
        o.externalOrderNumber ? `order ${o.externalOrderNumber}` : null,
        o.vendorSku ? `SKU ${o.vendorSku}` : null,
      ].filter(Boolean);
      return parts.length ? `${name} (${parts.join(", ")})` : name;
    })
    .join(", ");
}

function OutstandingOrdersNotice({ orders }) {
  if (!Array.isArray(orders) || orders.length === 0) return null;
  const uncertain = orders.filter((o) => o.uncertain === true);
  const confirmed = orders.filter((o) => o.uncertain !== true);
  return (
    <>
      {confirmed.length > 0 && (
        <ActionFeedback error>
          Open automatic Sticker Mule order(s) already exist: {formatOrderSummary(confirmed)}. Check or receive them on the Restock tab below before ordering by hand.
        </ActionFeedback>
      )}
      {uncertain.length > 0 && (
        <ActionFeedback error>
          Sticker Mule submission(s) with unconfirmed outcomes need vendor verification: {formatOrderSummary(uncertain)}. Check the Sticker Mule account and reconcile on the Restock tab before ordering by hand.
        </ActionFeedback>
      )}
    </>
  );
}

function PolicyEditorForm({
  policy,
  items,
  inFlightOrders,
  outstandingOrders,
  canEdit,
  soleBuyerRule,
  enabled,
  setEnabled,
  approvedItems,
  onToggleItem,
  perOrderText,
  setPerOrderText,
  monthlyText,
  setMonthlyText,
  saving,
  saveError,
  conflict,
  itemsLoadError,
  itemsRefreshError,
  onSave,
  onReload,
}) {
  const readOnly = !canEdit;
  const enableBlocked = !enabled && itemsLoadError;
  return (
    <form onSubmit={onSave} className="grid gap-[14px]">
      {readOnly && (
        <ActionFeedback>
          View only: only the owner account can change Sticker Mule auto-reorder settings or spend limits.
        </ActionFeedback>
      )}
      {policy?.invalid && (
        <ActionFeedback error>
          Saved Sticker Mule settings were invalid, so auto-reorder failed closed (off). Review and save new settings below.
        </ActionFeedback>
      )}
      <InFlightOrdersNotice orders={inFlightOrders} />
      <OutstandingOrdersNotice orders={outstandingOrders} />
      {itemsLoadError && (
        <ActionFeedback error>
          The Sticker Mule item catalog could not load right now. You can still turn auto-reorder off; reload the list before turning it on.{" "}
          <Button type="button" variant="secondary" className="ml-[8px]" onClick={onReload}>
            Reload list
          </Button>
        </ActionFeedback>
      )}
      {itemsRefreshError && !itemsLoadError && (
        <ActionFeedback>
          Settings saved, but the Sticker Mule item list could not refresh right now.{" "}
          <Button type="button" variant="secondary" className="ml-[8px]" onClick={onReload}>
            Reload list
          </Button>
        </ActionFeedback>
      )}

      <Checkbox
        label="Robot may reorder approved Sticker Mule items automatically"
        checked={enabled}
        disabled={readOnly || enableBlocked}
        onChange={(e) => setEnabled(e.target.checked)}
      />

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-[12px] max-w-[440px]">
        <Field label="Per-order limit ($)" htmlFor="sm-per-order-limit">
          <Input
            id="sm-per-order-limit"
            type="text"
            inputMode="decimal"
            placeholder="350.00"
            value={perOrderText}
            disabled={readOnly}
            onChange={(e) => setPerOrderText(e.target.value)}
          />
        </Field>
        <Field label="Monthly limit ($)" htmlFor="sm-monthly-limit">
          <Input
            id="sm-monthly-limit"
            type="text"
            inputMode="decimal"
            placeholder="600.00"
            value={monthlyText}
            disabled={readOnly}
            onChange={(e) => setMonthlyText(e.target.value)}
          />
        </Field>
      </div>

      <div>
        <div className="text-ui-body font-medium text-zinc-900 mb-[6px]">
          Approved Sticker Mule items
        </div>
        <PolicyItemsList
          items={items}
          approvedItems={approvedItems}
          onToggle={onToggleItem}
          readOnly={readOnly || itemsLoadError}
        />
      </div>

      <div className="rounded border-hairline border-zinc-200 bg-zinc-50 px-[12px] py-[10px] text-ui-caption text-ink-secondary">
        <strong className="text-zinc-900">Sole-buyer rule:</strong> {soleBuyerRule}
      </div>

      {saveError && (
        <ActionFeedback error>
          {saveError}
          {conflict && (
            <Button type="button" variant="secondary" className="ml-[8px]" onClick={onReload}>
              Reload latest
            </Button>
          )}
        </ActionFeedback>
      )}

      <div className="flex items-center gap-[10px] flex-wrap">
        {canEdit && (
          <Button type="submit" variant="primary" disabled={saving}>
            {saving ? "Saving…" : "Save Sticker Mule settings"}
          </Button>
        )}
        {policy?.updatedAt && (
          <span className="text-ui-caption text-ink-secondary">
            Revision {policy.revision} · Saved {formatSavedAtET(policy.updatedAt)}
          </span>
        )}
      </div>
    </form>
  );
}

function policyStatusBadge(policy) {
  if (!policy) return null;
  if (policy.invalid) return { text: "Invalid (Off)", variant: "warning" };
  return policy.enabled
    ? { text: "On", variant: "success" }
    : { text: "Off", variant: "neutral" };
}

// Owner-only live database switch & spend caps for Sticker Mule auto-reorder
// (owner ruling 2026-11-28 "move the switch"). Mounted inside RestockRequestsTab
// only when canAuthor is true; technicians never render or fetch this card.
const toList = (v) => (Array.isArray(v) ? v : []);

export default function StickerMuleAutoOrderCard({ showToast, refreshId, ordersRefreshId = 0 }) {
  const loadSeq = useRef(0);
  const ordersSeq = useRef(0);
  const catalogLoadedRef = useRef(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(null);
  const [conflict, setConflict] = useState(false);
  const [itemsLoadError, setItemsLoadError] = useState(false);
  const [itemsRefreshError, setItemsRefreshError] = useState(false);

  const [policy, setPolicy] = useState(null);
  const [items, setItems] = useState([]);
  const [inFlightOrders, setInFlightOrders] = useState([]);
  const [outstandingOrders, setOutstandingOrders] = useState([]);
  const [canEdit, setCanEdit] = useState(false);
  const [soleBuyerRule, setSoleBuyerRule] = useState(DEFAULT_SOLE_BUYER_RULE);

  const [enabled, setEnabled] = useState(false);
  const [approvedItems, setApprovedItems] = useState([]);
  const [perOrderText, setPerOrderText] = useState("");
  const [monthlyText, setMonthlyText] = useState("");

  const hydrate = useCallback((data) => {
    const p = data?.policy || null;
    const hasFreshItems = Array.isArray(data?.items) && !data?.itemsLoadError;
    setPolicy(p);
    if (hasFreshItems) {
      setItems(data.items);
      catalogLoadedRef.current = true;
    }
    setInFlightOrders(toList(data?.inFlightOrders));
    setOutstandingOrders(toList(data?.outstandingOrders));
    setCanEdit(data?.canEdit === true);
    if (data?.soleBuyerRule) setSoleBuyerRule(data.soleBuyerRule);
    setEnabled(p?.enabled === true);
    setApprovedItems(toList(p?.approvedItems));
    setPerOrderText(centsToDollarString(p?.maxPerOrderCents));
    setMonthlyText(centsToDollarString(p?.maxMonthlyCents));
    setSaveError(null);
    setConflict(false);
    setItemsLoadError(data?.itemsLoadError === true || !catalogLoadedRef.current);
    setItemsRefreshError(data?.itemsRefreshError === true);
  }, []);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    setLoading(true);
    setLoadError(null);
    try {
      const data = await fetchAutoOrderPolicy();
      if (seq !== loadSeq.current) return;
      if (data && data.policy) hydrate(data);
      else setPolicy(null);
    } catch (err) {
      if (seq !== loadSeq.current) return;
      setLoadError(err.message || "Failed to load Sticker Mule settings");
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [hydrate]);

  useEffect(() => {
    void load();
    return () => {
      loadSeq.current += 1;
    };
  }, [load, refreshId]);

  // Refresh only the live order warnings after a Restock receipt or vendor
  // cancellation without clobbering unsaved policy edits.
  useEffect(() => {
    if (!ordersRefreshId) return undefined;
    const seq = ++ordersSeq.current;
    fetchAutoOrderPolicy()
      .then((data) => {
        if (seq !== ordersSeq.current || !data) return;
        setInFlightOrders(toList(data.inFlightOrders));
        setOutstandingOrders(toList(data.outstandingOrders));
      })
      .catch(() => {});
    return () => {
      ordersSeq.current += 1;
    };
  }, [ordersRefreshId]);

  const toggleItem = (itemKey) => {
    setApprovedItems((prev) =>
      prev.includes(itemKey)
        ? prev.filter((k) => k !== itemKey)
        : [...prev, itemKey].sort(),
    );
  };

  const handleSave = async (e) => {
    e.preventDefault();
    if (!policy || !canEdit) return;
    setSaveError(null);
    setConflict(false);
    const built = buildPayload({
      enabled,
      approvedItems,
      perOrderText,
      monthlyText,
      revision: policy.revision ?? 0,
      itemsLoadError,
    });
    if (built.error) {
      setSaveError(built.error);
      return;
    }
    setSaving(true);
    try {
      const saved = await putAutoOrderPolicy(built.payload);
      hydrate(saved);
      showToast?.("Sticker Mule auto-reorder settings saved");
    } catch (err) {
      setSaveError(err.message || "Failed to save settings");
      if (err.status === 409 || err.code === "policy_revision_conflict") {
        setConflict(true);
      }
    } finally {
      setSaving(false);
    }
  };

  if (!loading && !loadError && !policy) return null;

  const badge = policyStatusBadge(policy);

  return (
    <Card className="p-5 mb-3" data-testid="stickermule-auto-order-card">
      <div className="flex items-start justify-between gap-[12px] flex-wrap mb-[12px]">
        <div>
          <div className="flex items-center gap-[8px] flex-wrap">
            <h3 className="m-0 text-zinc-900">Sticker Mule auto-reorder</h3>
            {badge && <Badge variant={badge.variant}>{badge.text}</Badge>}
          </div>
          <p className="[margin:4px_0_0] text-ink-secondary text-ui-body">
            Live database switch and spending limits. Changes apply right away with no deploy.
          </p>
        </div>
      </div>

      {loading ? (
        <ActionFeedback>Loading Sticker Mule settings...</ActionFeedback>
      ) : loadError ? (
        <ActionFeedback error>
          Failed to load Sticker Mule auto-reorder settings: {loadError}{" "}
          <Button type="button" variant="primary" className="ml-[8px]" onClick={load}>
            Retry
          </Button>
        </ActionFeedback>
      ) : (
        <PolicyEditorForm
          policy={policy}
          items={items}
          inFlightOrders={inFlightOrders}
          outstandingOrders={outstandingOrders}
          canEdit={canEdit}
          soleBuyerRule={soleBuyerRule}
          enabled={enabled}
          setEnabled={setEnabled}
          approvedItems={approvedItems}
          onToggleItem={toggleItem}
          perOrderText={perOrderText}
          setPerOrderText={setPerOrderText}
          monthlyText={monthlyText}
          setMonthlyText={setMonthlyText}
          saving={saving}
          saveError={saveError}
          conflict={conflict}
          itemsLoadError={itemsLoadError}
          itemsRefreshError={itemsRefreshError}
          onSave={handleSave}
          onReload={load}
        />
      )}
    </Card>
  );
}
