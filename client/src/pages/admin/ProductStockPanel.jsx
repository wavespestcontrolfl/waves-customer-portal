// admin-ui-standard: v1
// Stock inside an expanded Inventory product: one form for a restock, a
// physical count, a correction or a loss, and the history those saves add to.
// Movement rows carry costs, so the page renders this for an admin only
// (owner 2026-10-03, "narrow").
import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Field, Input, Select } from "../../components/ui";
import { useIntelligenceBarActions } from "../../hooks/useIntelligenceBarPageData";
import { shownStock, storedStock } from "../../lib/bait-blocks";
import { formatETDate } from "../../lib/timezone";
import { readStock, stockInOunces } from "../../lib/dry-ounces";
import { DetailSection, LoadRetry, adminFetch, unitText } from "./inventoryCompactHelpers";

// One key per draft: the server applies a draft once, so a repeat send (a
// double tap, a retry after a lost reply) never moves the stock twice.
function newAdjustmentKey() {
  return globalThis.crypto?.randomUUID?.()
    ?? `adj-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}
const newDraft = (movementType = "restock", unit = "") => ({
  movementType, unit, quantity: "", lotNumber: "", reason: "", note: "", idempotencyKey: newAdjustmentKey(),
});

// A count is what is on the shelf: the server works out the change from the
// stock it holds at that moment. Every other type sends the change itself.
// Bait blocks are typed as blocks and sent in the unit the stock is kept in.
function adjustmentBody({ movementType, quantity: typed, ...draft }, product) {
  const quantity = storedStock(product, typed);
  const body = { ...draft, unit: product.inventoryUnit || draft.unit };
  return movementType === "count"
    ? { ...body, movementType: "correction", setTotal: Number(quantity) }
    : { ...body, movementType, quantity: Number(quantity) };
}

function draftProblem({ movementType, quantity, unit }, stockUnit) {
  if (quantity === "" || !(stockUnit || unit)) return "Amount and unit required";
  if (movementType === "count" && Number(quantity) < 0) return "A count must be zero or more";
  return "";
}

// What the save leaves on hand, worked out as the server does it.
function stockAfter(onHand, { movementType, quantity }) {
  if (quantity === "") return null;
  const amount = Number(quantity);
  if (movementType === "count") return amount;
  return Number(((onHand ?? 0) + (movementType === "damaged_lost" ? -amount : amount)).toFixed(4));
}

function useStockDraft({ product, showToast, onSaved }) {
  const [draft, setDraft] = useState(() => newDraft());
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const save = async () => {
    // One send at a time: a second tap while the first is saving does nothing.
    if (savingRef.current) return;
    const problem = draftProblem(draft, product.inventoryUnit);
    if (problem) {
      showToast?.(problem);
      return;
    }
    savingRef.current = true;
    setSaving(true);
    try {
      await adminFetch(`/admin/inventory/${product.id}/adjust`, {
        method: "POST",
        body: JSON.stringify(adjustmentBody(draft, product)),
      });
      showToast?.(draft.movementType === "count" ? "Count saved" : "Inventory adjusted");
      setDraft(newDraft(draft.movementType, draft.unit));
      await onSaved();
    } catch (e) {
      // A failure keeps the draft's key, so sending it again cannot apply it
      // twice. A 409 ends the draft (its key was already saved with other
      // values, or the save did not verify): start a new one, show the history.
      if (e.status !== 409) {
        showToast?.(`Failed: ${e.message}`);
        return;
      }
      showToast?.("Not applied. Check Movement History: an earlier send of this adjustment may already be saved.");
      setDraft((d) => ({ ...d, quantity: "", idempotencyKey: newAdjustmentKey() }));
      await onSaved();
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };
  return { draft, setDraft, saving, save };
}

function StockAdjustment({ product, showToast, onSaved }) {
  const { draft, setDraft, saving, save } = useStockDraft({ product, showToast, onSaved });
  const set = (field) => (e) => setDraft((d) => ({ ...d, [field]: e.target.value }));
  const { amount: onHand, unit: stockUnit } = shownStock(product, product.inventoryOnHand);
  const isCount = draft.movementType === "count";
  const after = stockAfter(onHand, draft);
  return (
    <DetailSection title="Manual Adjustment">
      <fieldset disabled={saving} className="m-0 grid min-w-0 grid-cols-2 gap-2 border-0 p-0">
        <Field label="Type" className="col-span-full">
          <Select value={draft.movementType} onChange={set("movementType")}>
            <option value="restock">Restock</option>
            <option value="count">Count (set total)</option>
            <option value="correction">Correction</option>
            <option value="damaged_lost">Damaged/Lost</option>
          </Select>
        </Field>
        {/* The server takes the product's own stock unit and refuses any other,
            so a unit is asked for only when the product has none yet. An iPhone
            decimal pad has no minus key, and a correction can be negative. */}
        <Field label={`${isCount ? "Counted total" : "Amount"}${stockUnit ? ` (${unitText(stockUnit)})` : ""}`} className={stockUnit ? "col-span-full" : ""}>
          <Input value={draft.quantity} onChange={set("quantity")} type="number" step="0.0001"
            inputMode={draft.movementType === "correction" ? undefined : "decimal"} />
        </Field>
        {!stockUnit && <Field label="Unit"><Input value={draft.unit} onChange={set("unit")} /></Field>}
        {after != null && (
          <div className="col-span-full text-ui-body u-nums">
            On hand {onHand ?? 0} → <strong>{after}</strong> {unitText(stockUnit || draft.unit)}
            {stockInOunces(product, after) != null && ` (${stockInOunces(product, after)} oz)`}
          </div>
        )}
        <Field label="Lot number"><Input value={draft.lotNumber} onChange={set("lotNumber")} /></Field>
        <Field label="Reason"><Input value={draft.reason} onChange={set("reason")} /></Field>
        <Field label="Note" className="col-span-full"><Input value={draft.note} onChange={set("note")} /></Field>
      </fieldset>
      <Button onClick={save} variant="primary" className="w-full" disabled={saving}>
        {saving ? "Applying…" : isCount ? "Save count" : "Apply Adjustment"}
      </Button>
    </DetailSection>
  );
}

const movementLabel = (type) =>
  type === "damaged_lost" ? "Damaged/Lost" : String(type || "").replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

// Read in the movement's own unit: the product's stock unit can have changed since.
const shownThen = (movement, product, amount) => readStock({ ...product, inventoryUnit: movement.unit }, amount);

// The amount, signed by what it did to the stock. A use
// recorded after a later count leaves the stock alone, so it carries no sign.
function movementAmount(movement, product) {
  const { stockBefore, stockAfter: left } = movement;
  const { amount: quantity, unit } = shownThen(movement, product, movement.quantity);
  if (quantity == null) return "—";
  const moved = stockBefore == null || left == null ? 0 : Math.sign(left - stockBefore);
  const amount = moved ? `${moved > 0 ? "+" : "-"}${Math.abs(quantity)}` : quantity;
  return `${amount} ${unitText(unit)}`.trim();
}

const MOVEMENTS_SHOWN = 10;
function MovementList({ movements, product }) {
  const [showAll, setShowAll] = useState(false);
  if (movements.length === 0) return <div className="text-ink-secondary text-ui-body">No inventory movements yet.</div>;
  const rows = showAll ? movements : movements.slice(0, MOVEMENTS_SHOWN);
  return (
    <>
      <ul className="m-0 list-none p-0">
        {rows.map((m) => (
          <li key={m.id} className="inv-line">
            <span className="font-medium">{movementLabel(m.movementType)}</span>
            <span className="u-nums font-medium">{movementAmount(m, product)}</span>
            <span className="inv-line-meta u-nums">
              {[
                m.createdAt && formatETDate(m.createdAt),
                `${shownThen(m, product, m.stockBefore).amount ?? "—"} → ${shownThen(m, product, m.stockAfter).amount ?? "—"}`,
                m.customerName || m.metadata?.reason || m.metadata?.note,
              ].filter(Boolean).join(" · ")}
            </span>
          </li>
        ))}
      </ul>
      {rows.length < movements.length && (
        <Button type="button" variant="ghost" className="w-full" onClick={() => setShowAll(true)}>
          Load
        </Button>
      )}
    </>
  );
}

function useMovements(productId, refreshId) {
  const [state, setState] = useState({ movements: [], loading: true, error: null });
  const sequence = useRef(0);
  const load = useCallback(async () => {
    const mine = ++sequence.current;
    setState((s) => ({ ...s, loading: true }));
    let next;
    try {
      const data = await adminFetch(`/admin/inventory/${productId}/movements`);
      next = { movements: data.movements || [], error: null };
    } catch (e) {
      // A failed read is a failure, not an empty history.
      next = { movements: [], error: e.message };
    }
    if (mine === sequence.current) setState({ ...next, loading: false });
  }, [productId]);
  useEffect(() => {
    void load();
    return () => { sequence.current += 1; };
  }, [load, refreshId]);
  return { ...state, load };
}

export default function ProductStockPanel({ product, showToast, onInventoryChanged }) {
  const { lastMutation } = useIntelligenceBarActions();
  const refreshId = lastMutation?.product_id === product.id ? lastMutation.id : null;
  const { movements, loading, error, load } = useMovements(product.id, refreshId);
  const onSaved = async () => {
    await load();
    onInventoryChanged?.();
  };
  return (
    <>
      <StockAdjustment key={`${product.inventoryUnit}/${product.unitWeightOz}`} product={product} showToast={showToast} onSaved={onSaved} />
      <DetailSection title="Movement History">
        {loading && <div className="text-ink-secondary text-ui-body">Loading movements...</div>}
        {!loading && error && <LoadRetry what="movement history" error={error} onRetry={load} />}
        {!loading && !error && <MovementList product={product} movements={movements} />}
      </DetailSection>
    </>
  );
}
