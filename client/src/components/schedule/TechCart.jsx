// admin-ui-standard: v1
// The technician's cart (owner 2026-12-23): their own products by store. Order goes to the store; the button says Ask when
// the office has to look first. The server decides which. No price is sent or shown: costs stay with the office.
import { useState } from 'react';
import { ActionFeedback, Button, Dialog, DialogBody, DialogHeader, DialogTitle, UiSurface } from '../ui';
import { adminFetch } from '../../utils/admin-fetch';
import { BranchPick, CartBar, CartLine, branchFor, ReadFailed, StoreHead, byStore, useCart } from './CartParts';

const STATE_WORD = { asked: 'Asked', approved: 'Ordering', ordered: 'Ordered' };

function StoreLines({ lines, right, cart, stockOrders, locked, children }) {
  return (
    <section aria-label={`${lines[0].store?.name || 'No store set'} ${right}`.trim()} className="order-cart-store">
      <StoreHead store={lines[0].store} right={right} />
      <ul className="m-0 list-none p-0">{lines.map((line) => <CartLine key={line.requestId} line={line} readAt={cart.data.readAt} stockOrders={stockOrders} locked={locked} />)}</ul>
      {children}
    </section>
  );
}

// Why the button says Ask. A store bought by hand, or a missing price, is the office's to sort out.
const WHY_ASK = { over_limit: 'Over the limit', on_order: 'Already asked for' };

function TechCartDialog({ cart, stockOrders, onClose }) {
  const [sending, setSending] = useState(null);
  const [error, setError] = useState('');
  const [branch, setBranch] = useState(null);
  const { lines, pickup } = cart.data;
  const open = lines.filter((line) => !line.state);
  // Order waits for an amount still being saved, and the amounts hold still while an order is sent: what goes is what is shown.
  const saving = (group) => group.lines.some((line) => stockOrders.stateOf({ ...line, ordersReadAt: cart.data.readAt }).busy);
  const send = async (group) => {
    if (sending != null || saving(group)) return;
    setSending(group.key);
    setError('');
    try {
      await adminFetch('/admin/inventory/tech-cart/order', { method: 'POST', body: JSON.stringify({ requestIds: group.lines.map((line) => line.requestId), branchId: branchFor(pickup, group.store, branch) }) });
    } catch (err) {
      setError(err.message || 'Not sent. Try again.');
    } finally {
      setSending(null);
      cart.reload();
      stockOrders.reread();
    }
  };
  return (
    <Dialog open onClose={onClose}>
      <DialogHeader className="flex items-center justify-between gap-3">
        <DialogTitle>Cart</DialogTitle>
        <Button variant="ghost" onClick={onClose}>Close</Button>
      </DialogHeader>
      <DialogBody>
        {error && <ActionFeedback error>{error}</ActionFeedback>}
        {cart.error && <ReadFailed error={cart.error} onRetry={cart.reload} />}
        {byStore(open).map((group) => {
          const { why } = group.lines[0];
          const word = why ? 'Ask' : 'Order';
          return (
            <StoreLines key={group.key} lines={group.lines} right={WHY_ASK[why] || ''} cart={cart} stockOrders={stockOrders} locked={sending != null}>
              <BranchPick pickup={pickup} branchId={branchFor(pickup, group.store, branch)} disabled={sending != null} onPick={setBranch} />
              <Button variant="primary" className="w-full" loading={sending === group.key} disabled={sending != null || saving(group)} aria-label={`${word} from ${group.store?.name || 'no store'}`} onClick={() => send(group)}>{word}</Button>
            </StoreLines>
          );
        })}
        {Object.entries(STATE_WORD).flatMap(([state, word]) => byStore(lines.filter((line) => line.state === state)).map((group) => (
          <StoreLines key={state + group.key} lines={group.lines} right={word} cart={cart} stockOrders={stockOrders} />
        )))}
      </DialogBody>
    </Dialog>
  );
}

export default function TechCart({ stockOrders }) {
  const [open, setOpen] = useState(false);
  const cart = useCart('/admin/inventory/tech-cart', true, stockOrders.saves);
  // Switched off (GATE_TECH_CART_ORDERS), the server answers { enabled: false }.
  if (cart.data && !cart.data.lines) return null;
  return (
    <UiSurface density="touch">
      <CartBar cart={cart} count={cart.data?.lines.length || 0} total="" onOpen={() => { cart.reload(); setOpen(true); }} />
      {open && cart.data && <TechCartDialog cart={cart} stockOrders={stockOrders} onClose={() => setOpen(false)} />}
    </UiSurface>
  );
}
