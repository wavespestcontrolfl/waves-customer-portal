// admin-ui-standard: v1
// The phone visit card's low products (owner 2026-12-22): one slide each with a bar of what is left and its order button,
// most urgent first. More than one swipes. The weather and plan checks keep their strip above; with no low product it is
// the only thing here. Stock is never red.
import { useRef } from 'react';
import { fieldName } from '../../lib/field-names';
import { Button, cn } from '../ui';
import ProductPhoto from '../ProductPhoto';
import DispatchReadinessStrip from './DispatchReadinessStrip';
import CountButtons from './CountButtons';
import SegmentBar, { SEGMENTS } from './SegmentBar';
import { useStockOrders } from './StockOrders';

export function OrderControl({ item, state, stockOrders, variant = 'primary', className }) {
  const { order, busy } = state;
  const { isAdmin, setCount } = stockOrders;
  if (order?.request) return <CountButtons item={item} order={order} busy={busy} setCount={setCount} />;
  if (!order || order.onList) return null;
  if (!order.orderSize) return <span className="text-ink-secondary">{isAdmin ? 'No stock unit' : 'Tell the office'}</span>;
  // The cart buys; this only puts it there.
  const verb = isAdmin || order.cart ? 'Order' : 'Ask';
  return <Button variant={variant} className={cn('min-h-11', className)} disabled={busy} aria-label={`${verb} ${item.name}`} onClick={() => setCount(item, order, 1)}>{verb}</Button>;
}

// Anything left shows at least one segment; only an empty shelf shows none.
export const segmentsLeft = (share) => (share > 0 ? Math.max(1, Math.round(share * SEGMENTS)) : 0);

// Name, bar and note on the left open the Job Card; the order button on the right never does.
function StockSlide({ item, stockOrders, onOpen }) {
  const state = stockOrders.stateOf(item);
  const onList = state.order?.onList;
  const line = state.error || (state.order?.request ? `In the cart, ${state.order.orderSize.label}` : onList || item.note);
  return (
    <div className="phone-stock-slide" data-testid={`stock-tile-${item.productId}`}>
      <ProductPhoto url={item.order?.photoUrl} size={44} />
      <button type="button" onClick={onOpen} className="phone-stock-info u-focus-ring">
        <span className="phone-gauge-title block break-words">{fieldName(item.name)}</span>
        <SegmentBar filled={segmentsLeft(item.share)} />
        <span className={cn('block', state.error ? 'text-alert-fg' : 'text-ink-secondary')} role={state.error ? 'alert' : undefined}>{line}</span>
        <span className="sr-only">Open Job Card</span>
      </button>
      <OrderControl item={item} state={state} stockOrders={stockOrders} />
    </div>
  );
}

// The checks other than the products, which the slides name.
const otherIssues = ({ issues, stock }) => (stock?.length ? issues.filter((issue) => !(issue.kind === 'stock' && issue.status !== 'unknown')) : issues);

export default function StockOrderRow({ readiness, onOpen }) {
  const stockOrders = useStockOrders();
  // The checks are read again every minute: the slides stay where they were swiped to while that runs.
  const last = useRef(null);
  if (!readiness?.pending) last.current = readiness;
  const shown = last.current;
  if (!stockOrders || !shown?.stock?.length || !onOpen) return <DispatchReadinessStrip readiness={readiness} onOpen={onOpen} className="mt-2" />;
  const others = otherIssues(shown);
  return (
    <>
      {others.length > 0 && <DispatchReadinessStrip readiness={readiness.pending ? readiness : { issues: others }} onOpen={onOpen} className="mt-2" />}
      <div className="phone-stock" role="group" aria-label="Products to order">
        {shown.stock.map((item) => (
          <StockSlide key={item.productId} item={{ ...item, ordersReadAt: shown.ordersReadAt }} stockOrders={stockOrders} onOpen={onOpen} />
        ))}
      </div>
    </>
  );
}
