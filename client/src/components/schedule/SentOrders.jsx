// admin-ui-standard: v1
// In the office's cart: what Order sent to a store and how it went, until the products arrive. A line that stopped can be
// bought by hand; one the store may already have (Check) offers nothing here, so it is never bought twice.
import { Button, useConfirmDialog } from '../ui';
import { CartRow, StoreHead, atBranch, byStore, usd } from './CartParts';

const STATES = [['stopped', 'Not ordered'], ['check', 'Check with the store'], ['test', 'Test run'], ['ordering', 'Ordering'], ['ordered', 'Ordered']];
const CAN_REMOVE = ['stopped', 'test', 'ordering'];

function noteOf(line) {
  if (line.state === 'check') return `It may have gone through${line.orderNumber ? `, order ${line.orderNumber}` : ''}`;
  if (line.state === 'test') return 'Nothing was bought';
  if (line.why) return line.why;
  if (line.paidCents == null) return line.amountText || 'No amount';
  return `${line.amountText}, ${usd(line.paidCents)}${line.orderNumber ? `, order ${line.orderNumber}` : ''}`;
}

export default function SentOrders({ sent, busy, onAct }) {
  const [confirm, confirmDialog] = useConfirmDialog();
  const remove = async (line) => {
    const message = line.state === 'ordering' ? 'It will not be ordered.' : 'It comes off the order list.';
    if (await confirm(message, { title: `Remove ${line.name}?`, confirmLabel: 'Remove' })) onAct([line], 'cancel');
  };
  return <>{STATES.flatMap(([state, word]) => byStore(sent.filter((line) => line.state === state)).map((group) => (
    <section key={state + group.key} aria-label={`${word}, ${group.store?.name || 'No store set'}`} className="order-cart-store">
      <StoreHead store={group.store} right={word} />
      <ul className="m-0 list-none p-0">{group.lines.map((line) => (
        <CartRow key={line.requestId} photoUrl={line.order?.photoUrl} name={line.name} url={line.url} note={atBranch(noteOf(line), line)}>
          {CAN_REMOVE.includes(state) && <Button variant="ghost" disabled={Boolean(busy)} aria-label={`Remove ${line.name}`} onClick={() => remove(line)}>Remove</Button>}
        </CartRow>
      ))}</ul>
      {/* Stopped lines are bought at the store together, as the cart's own Bought does; Remove first what was not. */}
      {state === 'stopped' && <Button variant="primary" className="w-full" loading={busy === group.lines[0].requestId} disabled={Boolean(busy)} aria-label={`Bought from ${group.store?.name || 'no store'} by hand`} onClick={() => onAct(group.lines, 'mark_ordered')}>Bought</Button>}
    </section>
  )))}{confirmDialog}</>;
}
