// admin-ui-standard: v1
// Inventory > Planning > Missed: products logged on finished visits that did not come off stock, and why.
// A product leaves the list once it is counted, because the count already includes those visits.
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ActionFeedback, Card } from "../../components/ui";
import { BesideProductPhoto } from "../../components/ProductPhoto";
import { LoadRetry, adminFetch, unitText } from "./inventoryCompactHelpers";

const REASONS = {
  never_counted: () => "Never counted",
  no_amount: () => "No amount entered",
  too_large: () => "Amount looks too large",
  unit: (visit, product) => `Logged in ${unitText(visit.unit)}, stocked in ${unitText(product.stockUnit) || "no unit"}`,
};
const reasonText = (visit, product) => (REASONS[visit.reason] || (() => "Not taken off"))(visit, product);
const shortDate = (day) => new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const visitText = (visit) => [
  shortDate(visit.date), visit.customer, visit.amount == null ? null : `${visit.amount} ${unitText(visit.unit)}`.trim(),
].filter(Boolean).join(" · ");

function MissedProduct({ product }) {
  const fixUnit = product.visits.some((visit) => visit.reason === "unit");
  return (
    <li className="border-t border-solid border-zinc-200 py-3">
      <BesideProductPhoto productId={product.productId}>
        <strong className="text-zinc-900">{product.name}</strong>
        <ul className="m-0 list-none p-0 text-ui-body text-ink-secondary">
          {product.visits.map((visit, index) => (
            <li key={`${visit.recordId}-${index}`} className="mt-1">
              {visitText(visit)}
              <div className="text-warn-fg">{reasonText(visit, product)}</div>
            </li>
          ))}
        </ul>
        <div className="mt-1 flex gap-4 text-ui-body">
          <Link className="u-focus-ring underline text-zinc-900" to={`/admin/inventory?tab=products&productId=${product.productId}`}>Count it</Link>
          {fixUnit && <Link className="u-focus-ring underline text-zinc-900" to="/admin/inventory?tab=unit-review">Fix the unit</Link>}
        </div>
      </BesideProductPhoto>
    </li>
  );
}

export default function MissedStockTab() {
  const [state, setState] = useState({ loading: true, error: null, data: null });
  const load = useCallback(async () => {
    setState({ loading: true, error: null, data: null });
    try {
      setState({ loading: false, error: null, data: await adminFetch("/admin/inventory/missed-stock") });
    } catch (err) {
      setState({ loading: false, error: err.message, data: null });
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  if (state.loading) return <ActionFeedback>Loading missed stock...</ActionFeedback>;
  if (state.error) return <LoadRetry what="missed stock" error={state.error} onRetry={load} />;
  const { products = [], days, truncated } = state.data;
  return (
    <Card className="p-4 mb-3">
      <h2 className="inv-detail-title">{"Didn't come off stock"}</h2>
      {products.length === 0 ? (
        <div className="text-zinc-900 text-ui-body">Every product logged in the last {days} days came off stock.</div>
      ) : (
        <>
          <p className="m-0 mb-2 text-ui-body text-ink-secondary">
            Last {days} days. Count a product to clear it.{truncated ? " Showing the newest 500." : ""}
          </p>
          <ul className="m-0 list-none p-0">
            {products.map((product) => <MissedProduct key={product.productId} product={product} />)}
          </ul>
        </>
      )}
    </Card>
  );
}
