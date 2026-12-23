// admin-ui-standard: v1
import { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';
import { adminFetch } from '../../utils/admin-fetch';

// The day's order list as this page changed it, one answer per product, so every stop that needs the product shows it.
const StockOrdersContext = createContext(null);
export const useStockOrders = () => useContext(StockOrdersContext);

const AUTO_SOURCES = ['auto_reorder', 'auto_inventory'];

// What a saved request reads as on the tile. A line in odd amounts, or already bought, has no minus and plus.
function savedOrder(order, row) {
  const quantity = Number(row.requested_quantity);
  // A size converted to another unit divides back to almost a whole number.
  const exact = quantity / order.orderSize.amountPerUnit;
  const count = Math.round(exact);
  const changeable = row.status === 'open' && !AUTO_SOURCES.includes(row.source) && row.unit === order.orderSize.unit && count >= 1 && Math.abs(exact - count) < 0.001;
  return { ...order, onList: row.status === 'ordered' ? 'Bought' : 'On the list', request: changeable ? { id: row.id, quantity, count } : null };
}

// A technician's own cart (`order.cart`): added without telling the office, and stepped through their own route.
async function changeTechCart(item, order, count) {
  const { request } = order;
  if (request) {
    const data = await adminFetch(`/admin/inventory/tech-cart/${request.id}/count`, {
      method: 'POST', body: JSON.stringify({ count, sizeKey: order.orderSize.key, expectedQuantity: request.quantity }),
    });
    return { order: count < 1 ? { ...order, onList: null, request: null } : savedOrder(order, data.request), at: data.request.updated_at };
  }
  const data = await adminFetch('/admin/inventory/tech-cart/lines', {
    method: 'POST', body: JSON.stringify({ productId: item.productId, count, sizeKey: order.orderSize.key }),
  });
  const row = data.restockRequest;
  if (!row || data.existing) return { order: { ...order, onList: row ? 'Asked' : 'On the list', request: null }, at: row?.createdAt };
  return { order: savedOrder(order, { ...row, requested_quantity: row.requestedQuantity }), at: row.createdAt };
}

async function sendChange(item, order, count, isAdmin) {
  if (order.cart) return changeTechCart(item, order, count);
  if (!order.request) {
    const data = await adminFetch('/admin/inventory/restock-requests', {
      method: 'POST', body: JSON.stringify({ productId: item.productId, count, sizeKey: order.orderSize.key }),
    });
    const row = data.restockRequest;
    if (isAdmin && row) return { order: savedOrder(order, row), at: row.updated_at };
    return { order: { ...order, onList: data.alreadyOnList ? 'On the list' : 'Asked', request: null }, at: row?.createdAt };
  }
  if (count < 1) {
    const data = await adminFetch(`/admin/inventory/restock-requests/${order.request.id}/action`, {
      method: 'POST', body: JSON.stringify({ action: 'cancel', expectedQuantity: order.request.quantity }),
    });
    return { order: { ...order, onList: null, request: null }, at: data.request.updated_at };
  }
  const data = await adminFetch(`/admin/inventory/restock-requests/${order.request.id}/count`, {
    method: 'POST', body: JSON.stringify({ count, sizeKey: order.orderSize.key, expectedQuantity: order.request.quantity }),
  });
  return { order: savedOrder(order, data.request), at: data.request.updated_at };
}

// `onStale`: reads the day's checks again after the server said the list changed under us.
export function StockOrdersProvider({ isAdmin, onStale, children }) {
  const [changes, setChanges] = useState({});
  const [saves, setSaves] = useState(0);
  const [refused, setRefused] = useState(0);
  const sending = useRef(new Set());

  const setCount = useCallback(async (item, order, count) => {
    const id = item.productId;
    if (sending.current.has(id)) return;
    sending.current.add(id);
    const save = (change) => setChanges((all) => ({ ...all, [id]: { ...all[id], ...change } }));
    save({ busy: true, error: '' });
    try {
      const saved = await sendChange(item, order, count, isAdmin);
      // Server times on both sides. A read older than the change keeps showing the change; a newer read wins.
      save({ busy: false, order: saved.order, at: [saved.at, item.ordersReadAt].filter(Boolean).sort().at(-1) });
      setSaves((n) => n + 1);
    } catch (err) {
      save({ busy: false, order: null, error: err.message || 'Not saved. Try again.' });
      if (err.status === 409) {
        onStale?.();
        setSaves((n) => n + 1); // the cart shows the old amount too
        setRefused((n) => n + 1);
      }
    } finally {
      sending.current.delete(id);
    }
  }, [isAdmin, onStale]);

  const value = useMemo(() => ({
    isAdmin,
    setCount,
    // Goes up with every saved change, and with one refused as out of date, so the cart reads itself again. `reread`: the day's checks too.
    saves,
    refused, // goes up only with a refused change: what else is low may hold an old container size
    reread: () => onStale?.(),
    stateOf: (item) => {
      const change = changes[item.productId];
      const order = change?.order && change.at >= item.ordersReadAt ? change.order : item.order;
      return { order, busy: change?.busy === true, error: change?.error || '' };
    },
  }), [changes, isAdmin, onStale, refused, saves, setCount]);
  return <StockOrdersContext.Provider value={value}>{children}</StockOrdersContext.Provider>;
}
