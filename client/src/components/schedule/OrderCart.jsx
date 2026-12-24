// admin-ui-standard: v1
// The office's cart over the schedule (owner 2026-12-23): the open order list by store, then what else is low. Add and the
// minus and plus change the same list the schedule tiles do. Order buys a store's lines through the portal where it can
// (SentOrders.jsx shows how that went). Open goes to the store's own site and Bought marks its lines.
import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ActionFeedback, Button, Dialog, DialogBody, DialogHeader, DialogTitle, buttonStyles } from '../ui';
import { useUiDensity } from '../ui/UiSurface';
import { adminFetch } from '../../utils/admin-fetch';
import { BranchPick, CartBar, CartLine, CartRow, branchFor, ReadFailed, StoreHead, byStore, titled, totalText, useCart } from './CartParts';
import TechApprovals from './TechApprovals';
import SentOrders from './SentOrders';
import TechCart from './TechCart';
import { useStockOrders } from './StockOrders';
import './OrderCart.css';

// Said before the tap, because it changes when the order goes out.
const MAC_TROUBLE = { offline: 'The Mac is not running. Orders wait until it is.', failing: 'The Mac could not order. Check Chrome on it.' };

function StoreGroup({ group, readAt, stockOrders, onBought, onOrder, pickup, buying }) {
  const [picked, setPicked] = useState(null);
  const { store, lines } = group;
  const density = useUiDensity();
  const name = store?.name || 'No store set';
  // One product opens on its own page; more open the store's front page, and each name links to its product.
  const href = (lines.length === 1 && lines[0].url) || store?.website || null;
  // The portal buys only what has a full price; the rest stays in the cart for the store.
  const priced = lines.filter((line) => line.costCents != null && !line.plusShipping);
  const saving = priced.some((line) => stockOrders.stateOf({ ...line, ordersReadAt: readAt }).busy);
  const byPortal = Boolean(onOrder) && priced.length > 0;
  const branchId = branchFor(pickup, store, picked);
  return (
    <section aria-label={name} className="order-cart-store">
      <StoreHead store={store} right={totalText(lines)} />
      <ul className="m-0 list-none p-0">{lines.map((line) => <CartLine key={line.requestId} line={line} readAt={readAt} stockOrders={stockOrders} locked={Boolean(buying)} />)}</ul>
      {byPortal && <BranchPick pickup={pickup} branchId={branchId} disabled={Boolean(buying)} onPick={setPicked} />}
      {byPortal && <Button variant="primary" className="mb-2 w-full" loading={buying === `order:${group.key}`} disabled={Boolean(buying) || saving} aria-label={`Order from ${name}, ${totalText(priced)}`} onClick={() => onOrder(group, priced, branchId)}>{titled('Order', totalText(priced))}</Button>}
      {/* Open is on the right, where Add was: a second tap that lands late opens the store and never marks anything bought. */}
      <div className="flex gap-2">
        <Button variant="primary" className="flex-1" loading={buying === lines[0].requestId} disabled={Boolean(buying)} aria-label={`Bought from ${name}`} onClick={() => onBought(lines)}>Bought</Button>
        {href && <a href={href} target="_blank" rel="noopener noreferrer" aria-label={`Open ${name}`} className={buttonStyles({ variant: 'primary', density, className: 'flex-1 no-underline' })}>Open</a>}
      </div>
    </section>
  );
}

// What else is low and not on the list yet. `alone`: nothing is listed above it (an empty cart, the Truck page), so it
// also says when there is nothing.
export function LowGroup({ alone, stockOrders }) {
  const { data, error, reload } = useCart('/admin/inventory/order-cart/low', true, stockOrders.refused);
  const [adding, setAdding] = useState(false);
  // The list shown is the last one worked out; ask again until the newer one the server is working on is in.
  useEffect(() => {
    if (!data?.refreshing || adding) return undefined;
    const timer = setTimeout(reload, 3000);
    return () => clearTimeout(timer);
  }, [data, adding, reload]);
  if (error) return <ReadFailed error={error} onRetry={reload} />;
  if (!data) return <ActionFeedback>Checking stock...</ActionFeedback>;
  const waiting = data.low.map((item) => ({ ...item, ordersReadAt: data.readAt })).filter((item) => !stockOrders.stateOf(item).order?.onList);
  if (!waiting.length) return alone ? <div className="text-ink-secondary">Nothing to buy.</div> : null;
  const add = (item) => stockOrders.setCount(item, stockOrders.stateOf(item).order, item.count);
  const addAll = async () => {
    setAdding(true);
    for (const item of waiting) await add(item);
    setAdding(false);
  };
  const title = alone ? 'Low' : 'Also low';
  return (
    <section aria-label={title} className="order-cart-store">
      <div className="flex items-center gap-2">
        <h3 className="order-cart-title">{title}</h3>
        {waiting.length > 1 && <Button variant="primary" loading={adding} onClick={addAll}>Add all</Button>}
      </div>
      <ul className="m-0 list-none p-0">{waiting.map((item) => {
        const state = stockOrders.stateOf(item);
        return (
          <CartRow key={item.productId} photoUrl={item.order.photoUrl} name={item.name} error={state.error}
            note={<>{item.note}<br />{`Buy ${item.count} \u00d7 ${item.order.orderSize.label}`}</>}>
            <Button variant="primary" loading={state.busy} disabled={adding} aria-label={`Add ${item.name}`} onClick={() => add(item)}>Add</Button>
          </CartRow>
        );
      })}</ul>
    </section>
  );
}

function CartDialog({ cart, stockOrders, onClose }) {
  const [buying, setBuying] = useState(null);
  const [error, setError] = useState('');
  const lines = cart.data?.lines || [];

  const send = async (key, work) => {
    setBuying(key);
    setError('');
    try {
      await work();
    } catch (err) {
      setError(err.message || 'Not saved. Try again.');
    } finally {
      setBuying(null);
      cart.reload();
      stockOrders.reread();
    }
  };
  const act = (acted, action) => send(acted[0].requestId, async () => {
    for (const line of acted) {
      await adminFetch(`/admin/inventory/restock-requests/${line.requestId}/action`, { method: 'POST', body: JSON.stringify({ action }) });
    }
  });
  // The total on the button goes along: a price that moved since is refused, never bought.
  const order = (group, priced, branchId) => send(`order:${group.key}`, () => adminFetch('/admin/inventory/order-cart/order', {
    method: 'POST', body: JSON.stringify({ requestIds: priced.map((line) => line.requestId), shownCents: priced.reduce((sum, line) => sum + line.costCents, 0), branchId }),
  }));
  const orders = (group) => (cart.data.orderStores?.includes(group.store?.id) ? order : null);
  return (
    <Dialog open onClose={onClose}>
      <DialogHeader className="flex items-center justify-between gap-3">
        <DialogTitle>{titled('Cart', totalText(lines))}</DialogTitle>
        <Button variant="ghost" onClick={onClose}>Close</Button>
      </DialogHeader>
      <DialogBody>
        {error && <ActionFeedback error>{error}</ActionFeedback>}
        {cart.error && <ReadFailed error={cart.error} onRetry={cart.reload} />}
        {cart.data?.techs && <TechApprovals techs={cart.data.techs} onDone={() => { cart.reload(); stockOrders.reread(); }} />}
        {MAC_TROUBLE[cart.data?.mac] && (cart.data.orderStores.length > 0 || cart.data.sent.some((line) => line.state === 'ordering')) && <ActionFeedback>{MAC_TROUBLE[cart.data.mac]}</ActionFeedback>}
        {byStore(lines).map((group) => <StoreGroup key={group.key} group={group} readAt={cart.data.readAt} stockOrders={stockOrders} onBought={(bought) => act(bought, 'mark_ordered')} onOrder={orders(group)} pickup={cart.data.pickup} buying={buying} />)}
        {cart.data?.sent && <SentOrders sent={cart.data.sent} busy={buying} onAct={act} />}
        {cart.data && <LowGroup alone={!lines.length} stockOrders={stockOrders} />}
      </DialogBody>
    </Dialog>
  );
}

function OfficeCart({ stockOrders }) {
  const [params, setParams] = useSearchParams();
  const [open, setOpen] = useState(false);
  const cart = useCart('/admin/inventory/order-cart', true, stockOrders.saves);
  // The low-stock alert links here with ?cart=1. The link opens it once: closing and going back does not.
  const linked = params.get('cart') === '1';
  useEffect(() => {
    if (!linked) return;
    setOpen(true);
    setParams((had) => { const next = new URLSearchParams(had); next.delete('cart'); return next; }, { replace: true });
  }, [linked, setParams]);
  const lines = cart.data?.lines || [];
  const sent = cart.data?.sent || [];
  return (
    <>
      <CartBar cart={cart} open={open} count={lines.length + (cart.data?.techs?.asked.length || 0)} total={totalText(lines)} sent={sent.length} spent={(cart.data?.techs?.spent || []).reduce((sum, tech) => sum + tech.cents, 0)} onOpen={() => { cart.reload(); setOpen(true); }} />
      {open && <CartDialog cart={cart} stockOrders={stockOrders} onClose={() => setOpen(false)} />}
    </>
  );
}

export default function OrderCart() {
  const stockOrders = useStockOrders();
  if (!stockOrders) return null;
  return stockOrders.isAdmin ? <OfficeCart stockOrders={stockOrders} /> : <TechCart stockOrders={stockOrders} />;
}
