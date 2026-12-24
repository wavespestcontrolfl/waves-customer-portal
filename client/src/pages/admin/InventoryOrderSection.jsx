// admin-ui-standard: v1
// The Order tab's "add" half: search, then the products people usually need. The office adds; a technician asks.
import { ProductPhotoById } from "../../components/ProductPhoto";
import { useEffect, useState } from "react";
import { ActionFeedback, Button, Card, SearchInput, cn } from "../../components/ui";
import { AskForm } from "./InventoryItemAsks";
import { CountStepper, LoadRetry, adminFetch, unitText } from "./inventoryCompactHelpers";

const SEARCH_PAUSE_MS = 180;

function StockLeft({ product }) {
  if (product.inventoryOnHand == null) return <div className="text-ink-secondary">Not counted</div>;
  // Below zero only means the count is behind: there is none left. Cents of a unit matter only when little is left.
  const onHand = Math.max(0, product.inventoryOnHand);
  const left = onHand >= 10 ? Math.round(onHand) : Math.round(onHand * 100) / 100;
  return (
    <div className={cn("u-nums", product.low ? "text-alert-fg font-semibold" : "text-ink-secondary")}>
      {product.low ? "Low: " : ""}{left} {unitText(product.inventoryUnit)} left
    </div>
  );
}

// The first tap opens the count at one container; the second puts the product on the list.
function OrderProductRow({ product, canAuthor, onAdded, showToast }) {
  const [count, setCount] = useState(null); // null = closed
  const [newSize, setNewSize] = useState(null); // the size on file now, when a refusal said it changed
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const size = newSize || product.orderSize;
  const verb = canAuthor ? "Add" : "Ask";

  const send = async () => {
    setSending(true);
    setError("");
    try {
      const data = await adminFetch("/admin/inventory/restock-requests", {
        method: "POST",
        body: JSON.stringify({ productId: product.id, count: Number(count), sizeKey: size.key }),
      });
      setCount(null);
      showToast(data.existing ? "Already on the list." : canAuthor ? "Added to the list." : "Asked. The office sees it now.");
      onAdded();
    } catch (err) {
      if (err.details?.orderSize) setNewSize(err.details.orderSize);
      setError(err.message);
    } finally {
      setSending(false);
    }
  };

  let action = <Button variant="primary" aria-label={`${verb} ${product.name}`} onClick={() => setCount("1")}>{verb}</Button>;
  if (product.onList) action = <span className="text-ink-secondary">{product.onList}</span>;
  else if (!size) action = <span className="text-ink-secondary">{canAuthor ? "No stock unit" : "Tell the office"}</span>;
  else if (count !== null) action = <Button variant="ghost" disabled={sending} onClick={() => { setCount(null); setError(""); }}>Cancel</Button>;
  return (
    <li className="inv-line items-center" data-testid={`order-product-${product.id}`}>
      <div className="flex min-w-0 items-center gap-3">
        <div className="w-11 shrink-0"><ProductPhotoById productId={product.id} size={44} /></div>
        <div className="min-w-0">
          <div className="font-semibold line-clamp-2">{product.name}</div>
          <StockLeft product={product} />
        </div>
      </div>
      {action}
      {count !== null && !product.onList && (
        <div className="col-span-full flex items-center gap-2 pt-1">
          <CountStepper value={count} onChange={setCount} disabled={sending} />
          <span className="min-w-0 flex-1 text-ink-secondary u-nums">{`\u00d7 ${size.label}`}</span>
          <Button variant="primary" disabled={sending || !(Number(count) >= 1)} onClick={send}>{verb}</Button>
        </div>
      )}
      {error && <ActionFeedback error className="col-span-full">{error}</ActionFeedback>}
    </li>
  );
}

// Always there; the next step when a search finds nothing.
function NotListedButton({ noHits, onClick }) {
  return <Button variant={noHits ? "primary" : "secondary"} className="mt-3 w-full" onClick={onClick}>Not listed? Ask for it</Button>;
}

export function OrderAddCard({ usual, canAuthor, refreshKey, onAdded, showToast }) {
  const [query, setQuery] = useState("");
  const [found, setFound] = useState({ products: null, error: "" });
  const [attempt, setAttempt] = useState(0);
  const [asking, setAsking] = useState(false); // a technician is asking for something that is not listed
  const text = query.trim();

  useEffect(() => {
    if (!text) { setFound({ products: null, error: "" }); return undefined; }
    let current = true;
    const timer = setTimeout(() => {
      adminFetch(`/admin/inventory/order-catalog?search=${encodeURIComponent(text)}`)
        .then((data) => current && setFound({ products: data.products || [], error: "" }))
        .catch((err) => current && setFound({ products: null, error: err.message }));
    }, SEARCH_PAUSE_MS);
    return () => { current = false; clearTimeout(timer); };
  }, [text, refreshKey, attempt]);

  const products = text ? found.products : usual;
  // The form takes the search's place, so its Ask is the only one on the card.
  if (asking) {
    const sent = () => {
      setAsking(false);
      setQuery("");
      showToast("Asked. The office sees it now.");
      onAdded();
    };
    return (
      <Card className="p-4 mb-3">
        <h2 className="inv-detail-title">Ask for an item</h2>
        <AskForm typed={text} onCancel={() => setAsking(false)} onSent={sent} />
      </Card>
    );
  }
  return (
    <Card className="p-4 mb-3">
      <h2 className="inv-detail-title">{canAuthor ? "Add to the list" : "Ask for a product"}</h2>
      <SearchInput aria-label="Search products" value={query} onChange={(e) => setQuery(e.target.value)} />
      <div className="mt-2">
        {found.error && <LoadRetry what="products" error={found.error} onRetry={() => setAttempt((n) => n + 1)} />}
        {text && !found.error && !products && <ActionFeedback>Searching...</ActionFeedback>}
        {text && products?.length === 0 && <div className="text-ink-secondary">No matching products.</div>}
        <ul className="m-0 list-none p-0">
          {(products || []).map((product) => (
            <OrderProductRow key={product.id} product={product} canAuthor={canAuthor} showToast={showToast}
              onAdded={() => { setQuery(""); onAdded(); }} />
          ))}
        </ul>
      </div>
      {!canAuthor && <NotListedButton noHits={products?.length === 0} onClick={() => setAsking(true)} />}
    </Card>
  );
}
