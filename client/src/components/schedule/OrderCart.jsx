// admin-ui-standard: v1
// The office's cart over the schedule (owner 2026-12-23): the open order list by store, then what else is low. Add and the
// minus and plus change the same list the schedule tiles do. Where the portal can order, Order asks the store for its own
// total and Buy buys at exactly that (SentOrders.jsx shows how that went). Open goes to the store's own site and Bought marks its lines.
import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ActionFeedback, Button, CloseButton, Dialog, DialogBody, DialogHeader, DialogTitle, buttonStyles } from '../ui';
import { useUiDensity } from '../ui/UiSurface';
import { adminFetch } from '../../utils/admin-fetch';
import { BranchPick, CartBar, CartLine, ProductRow, StoreQuote, branchFor, buyAt, ReadFailed, StoreHead, byStore, totalText, useCart } from './CartParts';
import ProductPhoto from '../ProductPhoto';
import TechApprovals from './TechApprovals';
import SentOrders from './SentOrders';
import TechCart from './TechCart';
import AmazonCart, { amazonLines, amazonOrdering, amazonSent } from './AmazonCart';
import { useStockOrders } from './StockOrders';
import './OrderCart.css';

// Said before the tap, because it changes when the order goes out.
const MAC_TROUBLE = { offline: 'The Mac is not running. Prices and orders wait until it is.', failing: 'The Mac could not order. Check Chrome on it.' };

// What the Mac is working on for this cart: a price, or an order, a technician's own included.
const macWorks = ({ quotes, techs, sent }) => [...Object.values(quotes || {}), ...Object.values(techs?.quotes || {})].some((quote) => quote.state === 'asked') || Boolean(sent?.some((line) => line.state === 'ordering') || techs?.asked?.some((line) => line.auto));
const stillWorks = (data) => macWorks(data) || amazonOrdering(data);

// Ordering through the portal: the branch, then Order, then the store's own total with Buy. The answer is for one branch, so
// picking another needs a new one. Order is last in the one row of actions: when it goes, a late second tap lands on Open.
function PortalOrder({ group, priced, saving, pickup, answer, buying, onOrder, onBuy, children }) {
  const [picked, setPicked] = useState(null);
  const { store } = group;
  const branchId = branchFor(pickup, store, picked || answer?.branchId);
  const quote = !branchId || !answer?.branchId || answer.branchId === branchId ? answer : null; // no choice of branch: nothing to compare
  return <>
    <BranchPick pickup={pickup} branchId={branchId} disabled={Boolean(buying)} onPick={setPicked} />
    <StoreQuote quote={quote} store={store} branch={branchId ? null : quote?.branch} buying={buying === `buy:${quote?.id}`} disabled={Boolean(buying) || saving} onBuy={onBuy} />
    <div className="flex gap-2">
      {children}
      {(!quote || quote.state === 'stopped') && <Button variant="primary" className="flex-1" loading={buying === `order:${group.key}`} disabled={Boolean(buying) || saving} aria-label={`Order from ${store.name}, ${totalText(priced)}`} onClick={() => onOrder(group, priced, branchId)}>Order</Button>}
    </div>
  </>;
}

// `only`: one store, so the cart's title already says the total.
function StoreGroup({ group, only, trouble, readAt, stockOrders, onBought, onOrder, onBuy, pickup, answer, buying }) {
  const { store, lines } = group;
  const density = useUiDensity();
  const name = store?.name || 'No store set';
  // One product opens on its own page; more open the store's front page, and each name links to its product.
  const href = (lines.length === 1 && lines[0].url) || store?.website;
  // The portal buys only what has a full price; the rest stays in the cart for the store.
  const priced = lines.filter((line) => line.costCents != null && !line.plusShipping);
  const byPortal = Boolean(onOrder) && priced.length > 0;
  // Where Order can do it, Bought and Open are left out (owner 2026-12-26). They come back when it cannot: the Mac is in
  // trouble, the store or the portal said no and a new Order cannot fix it (`byHand`, from the server), or a line has no full price. Bought by hand anyway: the store's invoice clears the line, or minus does.
  const needHand = !byPortal || Boolean(trouble) || priced.length < lines.length || Boolean(answer?.byHand);
  const saving = priced.some((line) => stockOrders.stateOf({ ...line, ordersReadAt: readAt }).busy);
  // Open is right of Bought: a second tap that lands late opens the store and never marks anything bought.
  const hand = needHand && <>
    <Button variant="primary" className="flex-1" loading={buying === lines[0].requestId} disabled={Boolean(buying)} aria-label={`Bought from ${name}`} onClick={() => onBought(lines)}>Bought</Button>
    {href && <a href={href} target="_blank" rel="noopener noreferrer" aria-label={`Open ${name}`} className={buttonStyles({ variant: 'primary', density, className: 'flex-1 no-underline' })}>Open</a>}
  </>;
  return (
    <section aria-label={name} className="order-cart-store">
      <StoreHead store={store} right={only ? '' : totalText(lines)} />
      <ul className="m-0 list-none p-0">{lines.map((line) => <CartLine key={line.requestId} line={line} readAt={readAt} stockOrders={stockOrders} locked={Boolean(buying)} />)}</ul>
      {byPortal ? <PortalOrder group={group} priced={priced} saving={saving} pickup={pickup} answer={answer} buying={buying} onOrder={onOrder} onBuy={onBuy}>{hand}</PortalOrder> : <div className="flex gap-2">{hand}</div>}
    </section>
  );
}

// The services that use a product: by its protocol, else by the visits it was recorded on.
const servicesText = ({ protocol, recorded }) => {
  if (protocol.length) return `For ${protocol.join(', ')}`;
  return recorded.length ? `Used on ${recorded.slice(0, 2).join(', ')}` : '';
};
// Four lists, one product in one of them. What no service's protocol names is apart from Running low (owner 2026-12-24).
const groupOf = ({ forVisits, usual, services }) => {
  if (forVisits) return 'Needed for visits';
  if (usual) return 'Usual SiteOne order';
  return services && !services.protocol.length ? 'Not in a protocol' : 'Running low';
};
const GROUPS = ['Needed for visits', 'Usual SiteOne order', 'Running low', 'Not in a protocol'];

// What else is low and not on the list yet. `alone`: nothing is listed above it (an empty cart, the Truck page), so it
// also says when there is nothing. What booked visits need comes first, apart from what is only running low. A name opens the
// product in Inventory, where "Don't restock" keeps it out of Running low.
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
  const groups = GROUPS.map((title) => [title, waiting.filter((item) => groupOf(item) === title)]);
  const addAll = async () => {
    setAdding(true);
    for (const item of waiting) await add(item);
    setAdding(false);
  };
  const lists = groups.filter(([, items]) => items.length).map(([title, items]) => (
    <section key={title} aria-label={title} className="order-cart-store">
      <h3 className="order-cart-title">{title}</h3>
      <ul className="m-0 list-none p-0">{items.map((item) => {
        const state = stockOrders.stateOf(item);
        return (
          <ProductRow key={item.productId} photo={<ProductPhoto url={item.order.photoUrl} size={64} />} name={item.name} error={state.error}
            url={`/admin/inventory?tab=products&productId=${encodeURIComponent(item.productId)}`}
            note={<>{item.note}<br />{`Buy ${item.count} \u00d7 ${item.order.orderSize.label}`}{item.services && servicesText(item.services) && <><br />{servicesText(item.services)}</>}</>}>
            <Button variant="primary" loading={state.busy} disabled={adding} aria-label={`Add ${item.name}`} onClick={() => add(item)}>Add</Button>
          </ProductRow>
        );
      })}</ul>
    </section>
  ));
  return <>{lists}{waiting.length > 1 && <Button variant="primary" className="mt-2 w-full" loading={adding} onClick={addAll}>Add all</Button>}</>;
}

function CartDialog({ cart, sent, stockOrders, onClose }) {
  const [buying, setBuying] = useState(null);
  const [error, setError] = useState('');
  // Order or Buy was refused (too many products, already on order, a limit): Bought and Open stay until the cart closes.
  const [refused, setRefused] = useState(false);
  const lines = cart.data?.lines || [];
  const all = [...lines, ...amazonLines(cart.data)];

  const send = async (key, work) => {
    setBuying(key);
    setError('');
    try {
      await work();
    } catch (err) {
      setError(err.message || 'Not saved. Try again.');
      setRefused(true);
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
  const buy = (quote) => send(`buy:${quote.id}`, () => buyAt(quote));
  const orders = (group) => (cart.data.orderStores?.includes(group.store?.id) ? order : null);
  const nothing = !all.length && !sent.length;
  return (
    <Dialog open onClose={onClose}>
      <DialogHeader className="flex items-center justify-between gap-3">
        <DialogTitle>{['Cart', totalText(all)].filter(Boolean).join(' ')}</DialogTitle>
        <CloseButton onClick={onClose} />
      </DialogHeader>
      <DialogBody>
        {error && <ActionFeedback error>{error}</ActionFeedback>}
        {cart.error && <ReadFailed error={cart.error} onRetry={cart.reload} />}
        {cart.data?.techs && <TechApprovals techs={cart.data.techs} onDone={() => { cart.reload(); stockOrders.reread(); }} />}
        {MAC_TROUBLE[cart.data?.mac] && (cart.data.orderStores.length > 0 || macWorks(cart.data)) && <ActionFeedback>{MAC_TROUBLE[cart.data.mac]}</ActionFeedback>}
        {byStore(lines).map((group) => <StoreGroup key={group.key} group={group} only={all.length === group.lines.length} trouble={refused || cart.data.mac} readAt={cart.data.readAt} stockOrders={stockOrders} onBought={(bought) => act(bought, 'mark_ordered')} onOrder={orders(group)} onBuy={buy} pickup={cart.data.pickup} answer={cart.data.quotes?.[group.store?.id]} buying={buying} />)}
        <AmazonCart data={cart.data} onDone={cart.reload} />
        <SentOrders sent={sent} busy={buying} onAct={act} />
        {cart.data && <LowGroup alone={nothing && !cart.data.amazon?.on} stockOrders={stockOrders} />}
      </DialogBody>
    </Dialog>
  );
}

function OfficeCart({ stockOrders }) {
  const [params, setParams] = useSearchParams();
  const [open, setOpen] = useState(false);
  const cart = useCart('/admin/inventory/order-cart', true, stockOrders.saves, open ? stillWorks : undefined);
  // The low-stock alert links here with ?cart=1. The link opens it once: closing and going back does not.
  const linked = params.get('cart') === '1';
  useEffect(() => {
    if (!linked) return;
    setOpen(true);
    setParams((had) => { const next = new URLSearchParams(had); next.delete('cart'); return next; }, { replace: true });
  }, [linked, setParams]);
  const lines = [...(cart.data?.lines || []), ...amazonLines(cart.data)];
  const sent = cart.data?.sent || [];
  return (
    <>
      <CartBar cart={cart} open={open} count={lines.length + (cart.data?.techs?.asked.length || 0)} total={totalText(lines)} sent={sent.length + amazonSent(cart.data)} always={cart.data?.amazon?.on} spent={(cart.data?.techs?.spent || []).reduce((sum, tech) => sum + tech.cents, 0)} onOpen={() => { cart.reload(); setOpen(true); }} />
      {open && <CartDialog cart={cart} sent={sent} stockOrders={stockOrders} onClose={() => setOpen(false)} />}
    </>
  );
}

export default function OrderCart() {
  const stockOrders = useStockOrders();
  if (!stockOrders) return null;
  return stockOrders.isAdmin ? <OfficeCart stockOrders={stockOrders} /> : <TechCart stockOrders={stockOrders} />;
}
