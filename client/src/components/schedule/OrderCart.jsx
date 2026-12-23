// admin-ui-standard: v1
// The office's cart over the schedule (owner 2026-12-23): the open order list by store, then what else is low. Add and the
// minus and plus change the same list the schedule tiles do. Open goes to the store's own site and Bought marks its lines:
// nothing the office taps here places an order, except Approve for a technician (TechApprovals.jsx).
import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ActionFeedback, Button, Dialog, DialogBody, DialogHeader, DialogTitle, buttonStyles } from '../ui';
import { useUiDensity } from '../ui/UiSurface';
import { adminFetch } from '../../utils/admin-fetch';
import { CartBar, CartLine, CartRow, ReadFailed, StoreHead, byStore, titled, totalText, useCart } from './CartParts';
import TechApprovals from './TechApprovals';
import TechCart from './TechCart';
import { useStockOrders } from './StockOrders';
import './OrderCart.css';

function StoreGroup({ group, readAt, stockOrders, onBought, buying }) {
  const { store, lines } = group;
  const density = useUiDensity();
  const name = store?.name || 'No store set';
  // One product opens on its own page; more open the store's front page, and each name links to its product.
  const href = (lines.length === 1 && lines[0].url) || store?.website || null;
  return (
    <section aria-label={name} className="order-cart-store">
      <StoreHead store={store} right={totalText(lines)} />
      <ul className="m-0 list-none p-0">{lines.map((line) => <CartLine key={line.requestId} line={line} readAt={readAt} stockOrders={stockOrders} />)}</ul>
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

  const markBought = async (bought) => {
    setBuying(bought[0].requestId);
    setError('');
    try {
      for (const line of bought) {
        await adminFetch(`/admin/inventory/restock-requests/${line.requestId}/action`, { method: 'POST', body: JSON.stringify({ action: 'mark_ordered' }) });
      }
    } catch (err) {
      setError(err.message || 'Not saved. Try again.');
    } finally {
      setBuying(null);
      cart.reload();
      stockOrders.reread();
    }
  };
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
        {byStore(lines).map((group) => <StoreGroup key={group.key} group={group} readAt={cart.data.readAt} stockOrders={stockOrders} onBought={markBought} buying={buying} />)}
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
  return (
    <>
      <CartBar cart={cart} open={open} count={lines.length + (cart.data?.techs?.asked.length || 0)} total={totalText(lines)} spent={(cart.data?.techs?.spent || []).reduce((sum, tech) => sum + tech.cents, 0)} onOpen={() => { cart.reload(); setOpen(true); }} />
      {open && <CartDialog cart={cart} stockOrders={stockOrders} onClose={() => setOpen(false)} />}
    </>
  );
}

export default function OrderCart() {
  const stockOrders = useStockOrders();
  if (!stockOrders) return null;
  return stockOrders.isAdmin ? <OfficeCart stockOrders={stockOrders} /> : <TechCart stockOrders={stockOrders} />;
}
