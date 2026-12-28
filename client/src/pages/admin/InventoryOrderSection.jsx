// admin-ui-standard: v1
// The Buy tab's "add" half: search, then the products people usually need. The office adds; a technician asks.
import { ProductPhotoById } from "../../components/ProductPhoto";
import { useEffect, useRef, useState } from "react";
import { Camera, Minus, Plus } from "lucide-react";
import { PhotoTray, useDraftPhotos } from "../../components/admin/StaffChat";
import { ActionFeedback, Button, Card, Field, Input, Radio, SearchInput, cn } from "../../components/ui";
import { useSendAsk } from "../../hooks/useSendAsk";
import { useUnsavedLeaveGuard } from "../../hooks/useUnsavedLeaveGuard";
import { readStock } from "../../lib/dry-ounces";
import { LoadRetry, adminFetch, unitText } from "./inventoryCompactHelpers";

const SEARCH_PAUSE_MS = 180;

function StockLeft({ product }) {
  if (product.inventoryOnHand == null) return <div className="text-ink-secondary">Not counted</div>;
  // Below zero only means the count is behind: there is none left. Cents of a unit matter only when little is left.
  const { amount, unit } = readStock(product, product.inventoryOnHand);
  const onHand = Math.max(0, amount);
  const left = onHand >= 10 ? Math.round(onHand) : Math.round(onHand * 100) / 100;
  return (
    <div className={cn("u-nums", product.low ? "text-alert-fg font-semibold" : "text-ink-secondary")}>
      {product.low ? "Low: " : ""}{left} {unitText(unit)} left
    </div>
  );
}

// How many containers: one less, the number (tap it to type a big one), one more.
export function CountStepper({ value, onChange, disabled }) {
  const step = (by) => onChange(String(Math.max(1, (Number(value) || 0) + by)));
  return (
    <div className="flex items-center gap-1">
      <Button variant="ghost" className="min-w-11 !px-0" aria-label="One less" disabled={disabled || !(Number(value) > 1)} onClick={() => step(-1)}>
        <Minus size={18} aria-hidden="true" />
      </Button>
      <Input type="number" inputMode="numeric" min="1" step="1" aria-label="How many" className="!w-14 !px-1 text-center"
        value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)} />
      <Button variant="ghost" className="min-w-11 !px-0" aria-label="One more" disabled={disabled} onClick={() => step(1)}>
        <Plus size={18} aria-hidden="true" />
      </Button>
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
        <div className="w-11 shrink-0"><ProductPhotoById productId={product.id} size={44} enlarge={product.name} /></div>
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

// ── "Not listed?": something that is not in Inventory or Equipment. A technician asks for it; the office adds it to the list. ──
const KINDS = [["product", "Product"], ["equipment", "Equipment"]];
const MAX_PHOTOS = 4;

function KindPicker({ value, onChange, disabled }) {
  return (
    <div role="radiogroup" aria-label="Product or equipment" className="flex gap-6">
      {KINDS.map(([kind, label]) => (
        <label key={kind} className="flex min-h-11 items-center gap-2">
          <Radio name="item-ask-kind" value={kind} checked={value === kind} disabled={disabled} onChange={() => onChange(kind)} />
          {label}
        </label>
      ))}
    </div>
  );
}

function AddPhotos({ draft, disabled }) {
  const input = useRef(null);
  const pick = (event) => {
    const files = [...event.target.files];
    event.target.value = "";
    if (files.length) draft.add(files);
  };
  return (
    <div>
      <input ref={input} type="file" accept="image/*" multiple aria-label="Photos" className="hidden" onChange={pick} />
      <Button variant="ghost" disabled={disabled || draft.preparing || draft.photos.length >= MAX_PHOTOS} onClick={() => input.current?.click()}>
        <Camera size={18} aria-hidden="true" /> {draft.preparing ? "Adding photo…" : "Add a photo"}
      </Button>
      <PhotoTray photos={draft.photos} disabled={disabled} onRemove={draft.remove} />
    </div>
  );
}

// What the office adds to an item that is not listed: whether it is a yes yet, about what one costs, and where to buy it.
export const NO_OFFICE = { deciding: false, price: "", storeUrl: "" };
export function OfficeFields({ value, onChange, disabled }) {
  const set = (key, next) => onChange({ ...value, [key]: next });
  return (
    <>
      <div role="radiogroup" aria-label="To buy or deciding" className="flex gap-6">
        {[[false, "To buy"], [true, "Deciding"]].map(([deciding, label]) => (
          <label key={label} className="flex min-h-11 items-center gap-2">
            <Radio name="item-ask-deciding" checked={value.deciding === deciding} disabled={disabled} onChange={() => set("deciding", deciding)} />
            {label}
          </label>
        ))}
      </div>
      <Field label="Price each ($)"><Input inputMode="decimal" maxLength={12} value={value.price} disabled={disabled} onChange={(e) => set("price", e.target.value)} /></Field>
      <Field label="Store link"><Input type="url" inputMode="url" maxLength={500} value={value.storeUrl} disabled={disabled} onChange={(e) => set("storeUrl", e.target.value)} /></Field>
    </>
  );
}

// typed: the words in the search box, so nobody types them twice. only: the one kind this form is for (the truck check asks
// for equipment), so there is nothing to pick.
export function AskForm({ typed = "", only = "", canAuthor = false, onCancel, onSent }) {
  const [name, setName] = useState(typed);
  const [kind, setKind] = useState(only); // no default: a tool sent as a product would open the wrong form for the office
  const [count, setCount] = useState("1");
  const [reason, setReason] = useState("");
  const [office, setOffice] = useState(NO_OFFICE);
  const [error, setError] = useState("");
  const draft = useDraftPhotos(setError);
  const { sending, send } = useSendAsk(onSent, setError);
  // A slow upload left halfway would lose the photos, and a second try could reach the office twice.
  const edited = [name, kind, count, reason, ...Object.values(office)].join("\n") !== [typed, only, "1", "", ...Object.values(NO_OFFICE)].join("\n");
  useUnsavedLeaveGuard(edited || sending || draft.preparing || draft.photos.length > 0, "Leave? This has not been sent.");
  const ready = name.trim() && kind && Number(count) >= 1 && !draft.preparing;
  return (
    <form className="grid gap-3" aria-label="Ask for something not listed"
      onSubmit={(e) => { e.preventDefault(); if (ready && !sending) send({ name: name.trim(), kind, quantity: count, reason: reason.trim(), ...(canAuthor && office) }, draft.photos); }}>
      <Field label="What is it?"><Input value={name} maxLength={120} disabled={sending} onChange={(e) => setName(e.target.value)} /></Field>
      {!only && <KindPicker value={kind} onChange={setKind} disabled={sending} />}
      <div className="flex items-center justify-between gap-3">
        <span>How many</span>
        <CountStepper value={count} onChange={setCount} disabled={sending} />
      </div>
      <Field label="What for (optional)"><Input value={reason} maxLength={500} disabled={sending} onChange={(e) => setReason(e.target.value)} /></Field>
      {canAuthor && <OfficeFields value={office} onChange={setOffice} disabled={sending} />}
      <AddPhotos draft={draft} disabled={sending} />
      {error && <ActionFeedback error>{error}</ActionFeedback>}
      <div className="grid grid-cols-2 gap-2">
        <Button variant="ghost" disabled={sending} onClick={onCancel}>Cancel</Button>
        <Button type="submit" variant="primary" loading={sending} disabled={sending || !ready}>{canAuthor ? "Add" : "Ask"}</Button>
      </div>
    </form>
  );
}

export function OrderAddCard({ usual, canAuthor, refreshKey, onAdded, showToast }) {
  const [query, setQuery] = useState("");
  const [found, setFound] = useState({ products: null, error: "" });
  const [attempt, setAttempt] = useState(0);
  const [asking, setAsking] = useState(false); // for something that is not listed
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
      showToast(canAuthor ? "Added to the list." : "Asked. The office sees it now.");
      onAdded();
    };
    return (
      <Card className="p-4 mb-3">
        <h2 className="inv-detail-title">{canAuthor ? "Add an item" : "Ask for an item"}</h2>
        <AskForm typed={text} canAuthor={canAuthor} onCancel={() => setAsking(false)} onSent={sent} />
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
      <Button variant="primary" className="mt-3 w-full" onClick={() => setAsking(true)}>{canAuthor ? "+ Item" : "Not listed? Ask for it"}</Button>
    </Card>
  );
}
