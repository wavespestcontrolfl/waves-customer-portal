// admin-ui-standard: v1
// One less, how many containers, one more, for a line on the order list. One less than one takes it off.
import { Minus, Plus } from 'lucide-react';
import { Button } from '../ui';

export default function CountButtons({ item, order, busy, setCount }) {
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
