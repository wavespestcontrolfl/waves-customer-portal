// admin-ui-standard: v1
// What the office's cart and the technician's cart share: reading a cart, its lines by store, and the button that opens it.
import { useCallback, useEffect, useState } from 'react';
import { ActionFeedback, Button, Field, Select } from '../ui';
import { BrandLogo } from '../admin/BrandLogo';
import ProductPhoto from '../ProductPhoto';
import useReadAgain from '../../hooks/useReadAgain';
import { adminFetch } from '../../utils/admin-fetch';
import { useOfflineStatus } from '../../lib/adminOfflineCore';
import CountButtons from './CountButtons';
import './OrderCart.css';

export const usd = (cents) => (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
// "$94.00", or "from $94.00" when a line has no price or shipping is extra. Nothing priced: no total.
export function totalText(lines) {
  const priced = lines.filter((line) => line.costCents != null);
  if (!priced.length) return '';
  const partial = priced.length < lines.length || priced.some((line) => line.plusShipping);
  return `${partial ? 'from ' : ''}${usd(priced.reduce((sum, line) => sum + line.costCents, 0))}`;
}
export const titled = (title, total) => (total ? `${title}, ${total}` : title);

export function byStore(lines) {
  const groups = new Map();
  for (const line of lines) {
    const key = line.store?.id || '';
    groups.set(key, { key, store: line.store, lines: [...(groups.get(key)?.lines || []), line] });
  }
  return [...groups.values()].sort((a, b) => Number(!a.store) - Number(!b.store) || (a.store?.name || '').localeCompare(b.store?.name || ''));
}

// Reads the cart, again after every change to the order list and on coming back to the page: the other side may have
// approved, bought or asked meanwhile. An answer older than the newest read is dropped. `isWaiting(data)`: the Mac is
// working on something shown here, so the cart is read again every few seconds.
const WAITING_MS = 10000;
export function useCart(path, on, saves, isWaiting) {
  const [state, setState] = useState({ data: null, error: '' });
  const [again, setAgain] = useState(0);
  const [round, failed] = useReadAgain();
  useEffect(() => {
    if (!on) return undefined;
    let current = true;
    adminFetch(path)
      .then((data) => current && setState({ data, error: '' }))
      .catch((err) => {
        if (!current) return;
        setState((had) => ({ ...had, error: err.message || 'Not loaded. Try again.' }));
        failed(err);
      });
    return () => { current = false; };
  }, [path, on, saves, again, round, failed]);
  const reload = useCallback(() => setAgain((n) => n + 1), []);
  useEffect(() => {
    const back = () => { if (document.visibilityState === 'visible') reload(); };
    document.addEventListener('visibilitychange', back);
    return () => document.removeEventListener('visibilitychange', back);
  }, [reload]);
  const waiting = Boolean(on && state.data && isWaiting?.(state.data));
  useEffect(() => {
    if (!waiting) return undefined;
    const timer = setInterval(() => { if (document.visibilityState === 'visible') reload(); }, WAITING_MS);
    return () => clearInterval(timer);
  }, [waiting, reload]);
  return { ...state, reload };
}

export function CartRow({ photoUrl, name, url, note, error, children }) {
  return (
    <li className="order-cart-row">
      <div className="order-cart-photo"><ProductPhoto url={photoUrl} size={44} /></div>
      <div className="min-w-0 flex-1">
        <div className="font-semibold text-ink-primary">{url ? <a href={url} target="_blank" rel="noopener noreferrer" className="order-cart-link">{name}</a> : name}</div>
        <div className={error ? 'text-alert-fg' : 'text-ink-secondary u-nums'} role={error ? 'alert' : undefined}>{error || note}</div>
      </div>
      {children}
    </li>
  );
}

// A product to load or buy (the Truck tab, and what the cart offers): its picture and facts, then its one action across the row.
export function ProductRow({ photo, name, url, bar, note, error, children }) {
  return (
    <li className="product-row">
      <div className="flex items-start gap-3">
        <div className="w-16 shrink-0">{photo}</div>
        <div className="min-w-0 flex-1">
          <div className="product-row-name">{url ? <a href={url} target="_blank" rel="noopener noreferrer" className="order-cart-link no-underline">{name}</a> : name}</div>
          {bar}
          <div className={error ? 'text-alert-fg' : 'text-ink-secondary u-nums'} role={error ? 'alert' : undefined}>{error || note}</div>
        </div>
      </div>
      <div className="product-row-action">{children}</div>
    </li>
  );
}

export const firstName = (name) => String(name || 'A tech').trim().split(/\s+/)[0];
export const atBranch = (note, line) => (line.branch ? `${note}, ${line.branch}` : note);

// `locked`: the line is being sent, so its amount cannot change.
export function CartLine({ line, readAt, stockOrders, locked = false }) {
  const item = { ...line, ordersReadAt: readAt };
  const { order, busy, error } = stockOrders.stateOf(item);
  const stepped = order?.request;
  const amount = stepped ? order.orderSize.label : line.amountText || 'No amount';
  // A technician's line comes without a cost at all; the office's says when there is none on file.
  // The cost is for the whole line, so more than one container says how many.
  const several = line.order?.request?.count > 1 ? ` for ${line.order.request.count}` : '';
  const note = line.costCents === undefined ? atBranch(amount, line) : `${amount}, ${line.costCents == null ? 'no price' : `${usd(line.costCents)}${several}`}`;
  return (
    <CartRow photoUrl={line.order?.photoUrl} name={line.name} url={line.url} note={note} error={error}>
      {stepped && <CountButtons item={item} order={order} busy={busy || locked} setCount={stockOrders.setCount} />}
    </CartRow>
  );
}

export function StoreHead({ store, right }) {
  return (
    <div className="flex items-center gap-2">
      {store && <BrandLogo name={store.name} website={store.website} size="md" />}
      <h3 className="order-cart-title">{store?.name || 'No store set'}</h3>
      <span className="font-semibold u-nums text-ink-primary">{right}</span>
    </div>
  );
}

// Why an order stopped. Where a new Order fixes it (`byHand` false, from the server), it says so: the reason alone read like a fault.
const stoppedText = ({ state, why, name, byHand }) => {
  const reason = name ? `${why}: ${name}` : why;
  if (state !== 'stopped' || byHand !== false) return reason;
  const said = /^not ordered/i.test(reason) ? reason : `Not ordered: ${reason[0].toLowerCase()}${reason.slice(1)}`;
  return `${said}. Tap Order to try again.`;
};

// The store's own answer to Order (owner 2026-12-23): its total for these lines, and Buy at exactly that. `branch` is said
// here only where there is no choice of branches next to it.
export function StoreQuote({ quote, store, branch, buying, disabled, onBuy }) {
  if (!quote) return null;
  if (quote.state === 'asked') return <ActionFeedback>Checking price...</ActionFeedback>;
  const why = quote.why && <ActionFeedback error>{stoppedText(quote)}</ActionFeedback>;
  if (quote.totalCents == null) return why;
  // Everything in stock is the normal case, and Buy says the amount: neither is said again.
  const ready = quote.state === 'ready';
  const pay = quote.payCard ? `charged to ${quote.payCard}` : 'pay at branch';
  const short = quote.short?.length ? `Not in stock at this branch: ${quote.short.join(', ')}. The store usually brings it from another branch, which takes a couple of days and may add a charge.` : '';
  return (
    <div className="order-cart-quote">
      {[short, branch && `Pick up: ${branch}`, ready ? `With tax, ${pay}` : `${usd(quote.totalCents)} with tax, ${pay}`].filter(Boolean).map((fact) => <div key={fact}>{fact}</div>)}
      {why}
      {ready && <Button variant="primary" className="w-full" loading={buying} disabled={disabled} aria-label={`Buy from ${store?.name || 'the store'} for ${usd(quote.totalCents)}`} onClick={() => onBuy(quote)}>{`Buy for ${usd(quote.totalCents)}`}</Button>}
    </div>
  );
}
export const buyAt = (quote) => adminFetch('/admin/inventory/order-cart/buy', { method: 'POST', body: JSON.stringify({ quoteId: quote.id, totalCents: quote.totalCents, ...(quote.payCard ? { payCard: quote.payCard } : {}) }) });

// Where to pick up, for the one store with a choice of branches. `pickup.usual` until someone picks.
export const branchFor = (pickup, store, picked) => (pickup && pickup.storeId === store?.id ? picked || pickup.usual : undefined);
export function BranchPick({ pickup, branchId, disabled, onPick }) {
  if (!branchId) return null;
  return (
    <Field label="Pick up at" className="mb-2">
      <Select value={branchId} disabled={disabled} onChange={(event) => onPick(event.target.value)}>
        {pickup.branches.map((branch) => <option key={branch.id} value={branch.id}>{branch.name}</option>)}
      </Select>
    </Field>
  );
}

// A cart that never loaded says so here, because there is no button to open it with. An open cart says it itself, and with
// no signal the page does.
// `sent` and `spent`: with nothing to buy, the same button still opens what is on order and what the technicians spent.
// `always`: the cart is also where Amazon is opened from, so an empty one can be opened too.
export function CartBar({ cart, open, count, total, sent = 0, spent = 0, always = false, onOpen }) {
  const offline = useOfflineStatus();
  if (!open && !cart.data && cart.error) return offline ? null : <ReadFailed error="The cart did not load." onRetry={cart.reload} />;
  const label = [count && titled(`Cart ${count}`, total), sent && `Orders ${sent}`, spent && `Tech spending, ${usd(spent)}`, always && 'Cart'].find(Boolean);
  if (!label) return null;
  return (
    <div className="order-cart-bar">
      <Button variant="primary" className="w-full" onClick={onOpen}>{label}</Button>
    </div>
  );
}

export function ReadFailed({ error, onRetry }) {
  return (
    <div className="mb-4">
      <ActionFeedback error>{error}</ActionFeedback>
      <Button variant="primary" onClick={onRetry}>Retry</Button>
    </div>
  );
}
