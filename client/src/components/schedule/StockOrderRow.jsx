// admin-ui-standard: v1
// The phone visit card's warnings in one swipe row (owner 2026-12-22): a tile per low product with its order button,
// beside the weather and plan warnings, worst first. With no low product it is the plain readiness strip.
import { Minus, Plus } from 'lucide-react';
import { Button, cn } from '../ui';
import ProductPhoto from '../ProductPhoto';
import DispatchReadinessStrip from './DispatchReadinessStrip';
import { useStockOrders } from './StockOrders';

const RANK = { hold: 0, caution: 1, low: 2, unknown: 3 };
const worst = (issues) => Math.min(...issues.map((issue) => RANK[issue.status] ?? 3));

function CountButtons({ item, order, busy, setCount }) {
  const { count } = order.request;
  return (
    <div className="flex items-center">
      <Button variant="ghost" className="min-w-11 !px-0" disabled={busy} onClick={() => setCount(item, order, count - 1)}
        aria-label={count > 1 ? `One less ${item.name}` : `Take ${item.name} off the order list`}>
        <Minus size={18} aria-hidden="true" />
      </Button>
      <span className="min-w-6 text-center font-semibold u-nums" aria-label={`${count} on the order list`}>{count}</span>
      <Button variant="ghost" className="min-w-11 !px-0" disabled={busy} onClick={() => setCount(item, order, count + 1)} aria-label={`One more ${item.name}`}>
        <Plus size={18} aria-hidden="true" />
      </Button>
    </div>
  );
}

function OrderControl({ item, state, stockOrders }) {
  const { order, busy } = state;
  const { isAdmin, setCount } = stockOrders;
  if (order?.request) return <CountButtons item={item} order={order} busy={busy} setCount={setCount} />;
  if (!order || order.onList) return null;
  if (!order.orderSize) return <span className="text-ink-secondary">{isAdmin ? 'No stock unit' : 'Tell the office'}</span>;
  const verb = isAdmin ? 'Order' : 'Ask';
  return <Button variant="primary" className="min-h-11" disabled={busy} aria-label={`${verb} ${item.name}`} onClick={() => setCount(item, order, 1)}>{verb}</Button>;
}

// Name and note on the left open the Job Card; the order button on the right never does.
function StockTile({ item, stockOrders, onOpen, wide }) {
  const state = stockOrders.stateOf(item);
  const onList = state.order?.onList;
  const size = state.order?.request ? `, ${state.order.orderSize.label}` : '';
  const line = state.error || (onList ? `${onList}${size}` : item.note);
  const hold = item.status === 'hold' && !onList;
  return (
    <div
      className={cn('flex items-center gap-2 rounded-md border px-3 py-1 shrink-0', onList ? 'waves-tint-success' : hold ? 'waves-tint-alert' : 'bg-zinc-50 border-zinc-200')}
      style={{ width: wide ? '100%' : '86%', minHeight: 56 }}
      data-testid={`stock-tile-${item.productId}`}
    >
      <ProductPhoto url={item.order?.photoUrl} size={44} />
      <button type="button" onClick={onOpen} className="relative block min-w-0 flex-1 min-h-11 border-0 bg-transparent p-0 text-left text-14 leading-5 u-focus-ring">
        <span className="block font-semibold text-ink-primary line-clamp-2">{item.name}</span>
        <span className={cn('block', state.error || hold ? 'text-alert-fg' : !onList && 'text-ink-secondary')} role={state.error ? 'alert' : undefined}>{line}</span>
        <span className="sr-only">Open Job Card</span>
      </button>
      <OrderControl item={item} state={state} stockOrders={stockOrders} />
    </div>
  );
}

export default function StockOrderRow({ readiness, onOpen }) {
  const stockOrders = useStockOrders();
  const stock = readiness?.stock || [];
  if (!stockOrders || !stock.length || !onOpen) return <DispatchReadinessStrip readiness={readiness} onOpen={onOpen} className="mt-2" />;
  // The tiles say what the red and low stock lines said.
  const others = readiness.issues.filter((issue) => !(issue.kind === 'stock' && issue.status !== 'unknown'));
  const wide = stock.length === 1 && !others.length;
  const tiles = stock.map((item) => ({
    rank: RANK[item.status],
    node: <StockTile key={item.productId} item={{ ...item, ordersReadAt: readiness.ordersReadAt }} stockOrders={stockOrders} onOpen={onOpen} wide={wide} />,
  }));
  if (others.length) tiles.push({ rank: worst(others) - 0.5, node: <DispatchReadinessStrip key="checks" readiness={{ issues: others }} onOpen={onOpen} className="shrink-0 !w-auto max-w-[86%] !rounded-md !px-3" /> });
  return <div className="u-scroll-strip mt-2 flex items-stretch gap-2" role="group" aria-label="Stock and visit warnings">{tiles.sort((a, b) => a.rank - b.rank).map((tile) => tile.node)}</div>;
}
