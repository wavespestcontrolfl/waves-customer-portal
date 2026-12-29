// admin-ui-standard: v1
// Amazon in the office's cart (owner 2026-12-27): Shop on Amazon opens Amazon's own store, which sends the filled cart back
// here, and Buy sends Amazon exactly that cart. An order Amazon did not answer clearly asks what Amazon shows, never a second Buy.
import { useState } from 'react';
import { ActionFeedback, Button, useConfirmDialog } from '../ui';
import { CartRow, StoreHead, usd } from './CartParts';
import { adminFetch } from '../../utils/admin-fetch';

const AMAZON = { name: 'Amazon', website: 'https://www.amazon.com' };
const WORDS = { ordering: 'Ordering', sent: 'Sent', check: 'Check on Amazon', stopped: 'Not ordered' };
const wordOf = ({ state, testMode }) => (state === 'sent' && testMode ? 'Test sent' : WORDS[state]);

// Of a cart read (none yet: nothing): what waits to be bought, as cart lines that count in its total, and how many were sent.
const cartsOf = (data) => data?.amazon?.carts || [];
export const amazonLines = (data) => cartsOf(data).filter((cart) => cart.state === 'waiting').map((cart) => ({ costCents: cart.totalCents, plusShipping: cart.taxCents == null }));
export const amazonOrdering = (data) => cartsOf(data).some((cart) => cart.state === 'ordering');
export const amazonSent = (data) => cartsOf(data).filter((cart) => cart.state !== 'waiting').length;

const factsOf = (cart) => [
  // Test or real is decided on Amazon's page, which the portal cannot read, so this never promises that nothing is charged.
  cart.testMode && 'A test, as long as Amazon\u2019s own page says Test',
  cart.shippingCents > 0 && `With ${usd(cart.shippingCents)} shipping`,
  cart.state === 'waiting' && cart.taxCents != null && `With ${usd(cart.taxCents)} tax`,
  cart.maxCents > cart.totalCents && `Amazon may charge up to ${usd(cart.maxCents)}`,
  cart.state === 'sent' && `Order ${cart.poNumber}. Amazon confirms by email`,
  cart.state === 'check' && 'It may have gone through',
  cart.state === 'check' && `Is order ${cart.poNumber} on Amazon?`,
].filter(Boolean);

function OneCart({ cart, busy, send, confirm }) {
  const act = (action, body) => send(`${action}${cart.id}`, () => adminFetch(`/admin/inventory/amazon-carts/${cart.id}/${action}`, { method: 'POST', body: JSON.stringify(body || {}) }));
  const button = (action, label, run, variant = 'primary') => <Button variant={variant} className="flex-1" loading={busy === `${action}${cart.id}`} disabled={Boolean(busy)} onClick={run}>{label}</Button>;
  const remove = async () => { if (await confirm('Nothing is ordered.', { title: 'Remove this Amazon cart?', confirmLabel: 'Remove' })) act('remove'); };
  const notThere = async () => { if (await confirm('Only if Amazon does not show it. It can then be bought again.', { title: 'Is the order not on Amazon?', confirmLabel: 'Not on Amazon' })) act('answer', { answer: 'not_there', version: cart.version }); };
  const refused = async () => { if (await confirm(`Only if Amazon\u2019s email about order ${cart.poNumber} refuses every item. It stops counting toward the limits.`, { title: 'Did Amazon refuse this order?', confirmLabel: 'Amazon refused it' })) act('answer', { answer: 'refused', version: cart.version }); };
  const waiting = cart.state === 'waiting';
  const facts = factsOf(cart);
  return (
    <section aria-label={`Amazon, ${wordOf(cart) || 'waiting'}`} className="order-cart-store">
      <StoreHead store={AMAZON} right={wordOf(cart) || usd(cart.totalCents)} />
      <ul className="m-0 list-none p-0">{cart.lines.map((line, index) => <CartRow key={index} name={line.name} url={`https://www.amazon.com/dp/${line.itemId}`} note={`${line.quantity} \u00d7 ${usd(line.unitCents)}`} />)}</ul>
      {facts.length > 0 && <div className="order-cart-quote">{facts.map((fact) => <div key={fact}>{fact}</div>)}</div>}
      {cart.why && <ActionFeedback error>{cart.why}</ActionFeedback>}
      {waiting && <div className="flex gap-2">
        {button('remove', 'Remove cart', remove, 'ghost')}
        {!cart.why && button('buy', `Buy for ${usd(cart.totalCents)}${cart.taxCents == null ? ' + tax' : ''}`, () => act('buy', { totalCents: cart.totalCents, maxCents: cart.maxCents }))}
      </div>}
      {cart.state === 'sent' && <div className="flex">{button('answer', 'Did Amazon refuse it?', refused, 'ghost')}</div>}
      {cart.state === 'check' && <div className="flex gap-2">
        {button('answer', 'No', notThere, 'ghost')}
        {button('answer', 'Yes', () => act('answer', { answer: 'there', version: cart.version }))}
      </div>}
    </section>
  );
}

export default function AmazonCart({ data, onDone }) {
  const amazon = data?.amazon;
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState('');
  const [confirm, confirmDialog] = useConfirmDialog();
  const send = async (key, work) => {
    setBusy(key);
    setError('');
    try {
      await work();
    } catch (err) {
      setError(err.message || 'Not saved. Try again.');
    } finally {
      setBusy(null);
      onDone();
    }
  };
  // Amazon opens in this tab: its page comes back to the portal by itself, and a new tab after a wait is blocked on the phone.
  const shop = () => send('shop', async () => { window.location.assign((await adminFetch('/admin/inventory/amazon-carts/start', { method: 'POST' })).url); });
  if (!amazon?.on && !amazon?.carts.length) return null;
  // One thing to do at a time: a cart that can be bought, or an order to check, comes first.
  const open = amazon.carts.some((cart) => ['ordering', 'check'].includes(cart.state) || (cart.state === 'waiting' && !cart.why));
  return (
    <div className="order-cart-store">
      {error && <ActionFeedback error>{error}</ActionFeedback>}
      {amazon.carts.map((cart) => <OneCart key={cart.id} cart={cart} busy={busy} send={send} confirm={confirm} />)}
      {amazon.on && !open && <Button variant="primary" className={amazon.carts.length ? 'mt-4 w-full' : 'w-full'} loading={busy === 'shop'} disabled={Boolean(busy)} onClick={shop}>Shop on Amazon</Button>}
      {confirmDialog}
    </div>
  );
}
