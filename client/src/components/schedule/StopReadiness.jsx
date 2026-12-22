// What a phone stop card says before the visit: the checks (weather, plan, tools) as one strip, and each product that is out,
// short or low as a slide with its own bar and Order button (owner 2026-12-22). More than one product: swipe.
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActionFeedback, Button, Dialog, DialogBody, DialogHeader, DialogTitle } from '../ui';
import { OrderProductRow } from '../../pages/admin/InventoryOrderSection';
import { LoadRetry, adminFetch } from '../../pages/admin/inventoryCompactHelpers';
import '../../pages/admin/inventoryCompact.css';
import DispatchReadinessStrip from './DispatchReadinessStrip';
import SegmentBar, { SEGMENTS } from './SegmentBar';

// Anything left shows at least one segment; only an empty shelf shows none.
const segmentsLeft = (share) => (share > 0 ? Math.max(1, Math.round(share * SEGMENTS)) : 0);

function StockSlide({ product, onList, onOpen, onOrder }) {
  return (
    <li className="phone-stock-item">
      <button type="button" onClick={onOpen} aria-label={`${product.name}. ${product.detail}. Open Job Card`} className="phone-stock-info u-focus-ring">
        <span className="phone-gauge-title line-clamp-2">{product.name}</span>
        <SegmentBar filled={segmentsLeft(product.share)} />
        <span className="block text-ink-secondary">{product.detail}</span>
      </button>
      {onList
        ? <span role="status" className="shrink-0 text-ink-secondary">{onList}</span>
        : <Button variant="primary" className="shrink-0" aria-label={`Order ${product.name}`} onClick={() => onOrder(product)}>Order</Button>}
    </li>
  );
}

// Puts the product on the shared Order list (office) or asks the office for it (technician). It buys nothing.
function OrderDialog({ productId, canAuthor, onListed, onClose }) {
  const [state, setState] = useState({ product: null, error: '' });
  const load = useCallback(() => {
    let current = true;
    setState({ product: null, error: '' });
    adminFetch(`/admin/inventory/order-catalog?productId=${encodeURIComponent(productId)}`)
      .then(({ products }) => {
        if (!current) return;
        const [product] = products || [];
        setState(product ? { product, error: '' } : { product: null, error: 'Not on the order catalog. Tell the office.' });
        if (product?.onList) onListed(productId, product.onList);
      })
      .catch((err) => current && setState({ product: null, error: err.message }));
    return () => { current = false; };
  }, [productId, onListed]);
  useEffect(load, [load]);
  const { product, error } = state;
  return (
    <Dialog open onClose={onClose} size="sm">
      <DialogHeader><DialogTitle>{canAuthor ? 'Add to the order list' : 'Ask the office to order'}</DialogTitle></DialogHeader>
      <DialogBody>
        {error && <LoadRetry what="product" error={error} onRetry={load} />}
        {!error && !product && <ActionFeedback>Loading...</ActionFeedback>}
        {product && (
          <ul className="inv-compact m-0 list-none p-0">
            <OrderProductRow
              product={{ ...product, low: false }} canAuthor={canAuthor} onCancel={onClose} showToast={() => {}}
              onAdded={() => { onListed(productId, canAuthor ? 'On the list' : 'Asked'); onClose(); }}
            />
          </ul>
        )}
      </DialogBody>
    </Dialog>
  );
}

// The checks other than the products the slides already name.
const otherIssues = ({ issues = [], stock = [] }) => (
  stock.length ? issues.filter((issue) => issue.kind !== 'stock' || issue.status === 'unknown') : issues
);

export default function StopReadiness({ readiness, onOpen, canAuthor = false }) {
  const [ordering, setOrdering] = useState(null);
  const [listed, setListed] = useState({});
  const onListed = useCallback((id, label) => setListed((now) => ({ ...now, [id]: label })), []);
  // The checks are read again every minute: the slides stay put while that runs.
  const last = useRef(null);
  if (!readiness?.pending) last.current = readiness;
  if (!onOpen) return null;
  const shown = last.current || {};
  const stock = shown.stock || [];
  const issues = otherIssues(shown);
  const strip = stock.length && !issues.length ? null : { issues: readiness?.pending ? readiness.issues : issues };
  return (
    <>
      <DispatchReadinessStrip readiness={readiness && strip} onOpen={onOpen} className="mt-2" />
      {stock.length > 0 && (
        <ul className="phone-stock" aria-label="Products to order">
          {stock.map((product) => (
            <StockSlide key={product.productId} product={product} onList={product.onList || listed[product.productId]}
              onOpen={onOpen} onOrder={() => setOrdering(product.productId)} />
          ))}
        </ul>
      )}
      {ordering && <OrderDialog productId={ordering} canAuthor={canAuthor} onListed={onListed} onClose={() => setOrdering(null)} />}
    </>
  );
}
