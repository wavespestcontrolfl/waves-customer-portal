// client/src/components/tech/QuickOrder.jsx
//
// Order on a product of a Complete sheet (owner 2026-12-28: "2 tabs should just order it. There should be a pop-up that says ordered."):
// Order, then Buy, and the order Mac buys one container (server: procurement/quick-order.js). A product the portal cannot buy says
// Add, and one tap puts it in the cart. A technician sees no price.
import React, { useCallback, useEffect, useState } from 'react';
import { Button, CloseButton } from '../ui';

const PATH = '/admin/inventory/quick-order';
const DONE = { ordered: 'Ordered', cart: 'In the cart', asked: 'Asked', listed: 'On the list' };
const SAID = { ...DONE, asked: 'The office was asked' };
const NOTICE_MS = 5000;
// The second half of a double tap is not a second tap.
const DOUBLE_TAP_MS = 400;

/** The offers and taps of the products shown: `{ stateOf(id), tap(id), notice, clear }`. */
export function useQuickOrders(request, productIds) {
  const [offers, setOffers] = useState({});
  const [armed, setArmed] = useState(null);
  const [states, setStates] = useState({});
  const [notice, setNotice] = useState(null);
  const read = useCallback(async (ids) => {
    if (!ids) return {};
    const { products = {} } = (await request(`${PATH}?productIds=${ids}`)) || {};
    setOffers((prev) => ({ ...prev, ...Object.fromEntries(ids.split(',').map((id) => [id, products[id.toLowerCase()] || null])) }));
    return products;
  }, [request]);
  const ids = productIds.join(',');
  useEffect(() => { read(ids).catch(() => {}); }, [ids, read]); // a tap reads it again
  useEffect(() => {
    if (!notice) return undefined;
    const timer = setTimeout(() => setNotice(null), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice]);

  const send = async (id, offer) => {
    setArmed(null);
    setStates((prev) => ({ ...prev, [id]: 'sending' }));
    try {
      const { sizeKey, quantity, cents, order } = offer;
      const answer = await request(PATH, { method: 'POST', body: JSON.stringify({ productId: id, sizeKey, quantity, cents, buy: order === 'buy' }) });
      setStates((prev) => ({ ...prev, [id]: answer.state }));
      setNotice({ text: [SAID[answer.state], answer.why].filter(Boolean).join('. '), error: false });
    } catch (err) {
      setStates((prev) => ({ ...prev, [id]: undefined }));
      setNotice({ text: err?.message || 'Could not order it. Try again.', error: true });
      read(id).catch(() => {});
    }
  };
  const tap = async (id) => {
    let offer = offers[id];
    if (!offer) {
      offer = await read(id).then((products) => products[id.toLowerCase()], () => null);
      if (!offer) { setNotice({ text: 'Could not load the order. Try again.', error: true }); return; }
    }
    if (offer.order !== 'buy') { await send(id, offer); return; }
    if (armed?.id !== id) setArmed({ id, at: Date.now() });
    else if (Date.now() - armed.at > DOUBLE_TAP_MS) await send(id, offer);
  };
  const stateOf = (id) => ({ offer: offers[id], armed: armed?.id === id, state: states[id] });
  return { stateOf, tap, notice, clear: () => setNotice(null) };
}

function wordsFor({ offer, armed, state }) {
  if (state && state !== 'sending') return DONE[state];
  if (offer?.onList) return offer.onList;
  if (armed) return offer.cents == null ? 'Tap again' : `Buy $${(offer.cents / 100).toFixed(2)}`;
  return offer?.order === 'add' ? 'Add' : 'Order';
}

/** One product's Order button; nothing for a product with no size to order. */
export function QuickOrderButton({ productId, name, quick }) {
  const now = quick.stateOf(productId);
  if (now.offer === null) return null;
  const words = wordsFor(now);
  const over = Boolean((now.state && now.state !== 'sending') || now.offer?.onList);
  const what = now.armed && now.offer?.amountText ? `${name}, ${now.offer.amountText}` : name;
  return (
    <Button type="button" variant={over ? 'secondary' : 'primary'} className="tech-visit-action tech-order-button" disabled={over} loading={now.state === 'sending'} aria-label={`${words}: ${what}`} onClick={() => quick.tap(productId)}>
      {words}
    </Button>
  );
}

/** The pop-up over the sheet. */
export function QuickOrderNotice({ quick }) {
  const { notice, clear } = quick;
  return (
    <div role="status" aria-live="polite">
      {notice && (
        <div className="tech-order-notice">
          <span className={notice.error ? 'tech-order-notice-error' : undefined}>{notice.text}</span>
          <CloseButton onClick={clear} />
        </div>
      )}
    </div>
  );
}
