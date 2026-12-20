// Stock history inside an expanded Inventory product, beside the adjustment
// form. Movement rows carry costs, so the page renders this for an admin only
// (owner 2026-10-03, "narrow").
import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Card } from "../../components/ui";
import { useIntelligenceBarActions } from "../../hooks/useIntelligenceBarPageData";
import { formatETDate } from "../../lib/timezone";
import { LoadRetry, adminFetch } from "./inventoryCompactHelpers";

const movementLabel = (type) =>
  type === "damaged_lost" ? "Damaged/Lost" : String(type || "").replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

// The amount as it was recorded, signed by what it did to the stock. A use
// recorded after a later count leaves the stock alone, so it carries no sign.
function movementAmount({ stockBefore, stockAfter: left, quantity, unit }) {
  if (quantity == null) return "—";
  const moved = stockBefore == null || left == null ? 0 : Math.sign(left - stockBefore);
  const amount = moved ? `${moved > 0 ? "+" : "-"}${Math.abs(quantity)}` : quantity;
  return `${amount} ${unit || ""}`.trim();
}

const MOVEMENTS_SHOWN = 10;
function MovementList({ movements }) {
  const [showAll, setShowAll] = useState(false);
  if (movements.length === 0) return <div className="text-ink-secondary text-ui-body">No inventory movements yet.</div>;
  const rows = showAll ? movements : movements.slice(0, MOVEMENTS_SHOWN);
  return (
    <>
      <ul className="m-0 list-none p-0">
        {rows.map((m) => (
          <li key={m.id} className="inv-line">
            <span className="font-medium">{movementLabel(m.movementType)}</span>
            <span className="u-nums font-medium">{movementAmount(m)}</span>
            <span className="inv-line-meta u-nums">
              {[
                m.createdAt && formatETDate(m.createdAt),
                `${m.stockBefore ?? "—"} → ${m.stockAfter ?? "—"}`,
                m.customerName || m.metadata?.reason || m.metadata?.note,
              ].filter(Boolean).join(" · ")}
            </span>
          </li>
        ))}
      </ul>
      {rows.length < movements.length && (
        <Button type="button" variant="ghost" className="w-full" onClick={() => setShowAll(true)}>
          Show all {movements.length}
        </Button>
      )}
    </>
  );
}

function useMovements(productId, refreshId, saves) {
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
  }, [load, refreshId, saves]);
  return { ...state, load };
}

export default function ProductStockPanel({ product, saves, children }) {
  const { lastMutation } = useIntelligenceBarActions();
  const refreshId = lastMutation?.product_id === product.id ? lastMutation.id : null;
  const { movements, loading, error, load } = useMovements(product.id, refreshId, saves);
  return (
    <div className="grid grid-cols-1 md:grid-cols-[minmax(260px,380px)_minmax(0,1fr)] gap-[12px] mt-[14px]">
      {children}
      <Card className="p-3 min-w-[0px]">
        <div className="text-ui-body text-ink-secondary mb-[8px]">Movement History</div>
        {loading && <div className="text-ink-secondary text-ui-body">Loading movements...</div>}
        {!loading && error && <LoadRetry what="movement history" error={error} onRetry={load} />}
        {!loading && !error && <MovementList movements={movements} />}
      </Card>
    </div>
  );
}
