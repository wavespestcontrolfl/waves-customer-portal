// admin-ui-standard: v1
// In the office's cart: what Buy sent to a store and how it went, until the products arrive. A line that stopped can be
// bought by hand; one the store may already have (Check) offers nothing here, so it is never bought twice.
import { Button, useConfirmDialog } from '../ui';
import { CartRow, StoreHead, atBranch, byStore, firstName, usd } from './CartParts';

const STATES = [['stopped', 'Not ordered'], ['check', 'Check with the store'], ['ready', 'Ready'], ['ordering', 'Ordering'], ['ordered', 'Ordered'], ['picked_up', 'Picked up']];
const NUMBERED = ['ready', 'ordered', 'picked_up'];
const CAN_REMOVE = ['stopped', 'ordering'];

function noteOf(line) {
  if (line.state === 'check') return `It may have gone through${line.orderNumber ? `, order ${line.orderNumber}` : ''}`;
  if (line.why) return line.why;
  if (line.paidCents == null) return line.amountText || 'No amount';
  return `${line.amountText}, ${usd(line.paidCents)}`;
}

export default function SentOrders({ sent, busy, onAct }) {
  const [confirm, confirmDialog] = useConfirmDialog();
  const remove = async (line) => {
    const message = line.state === 'ordering' ? 'It will not be ordered.' : 'It comes off the order list.';
    if (await confirm(message, { title: `Remove ${line.name}?`, confirmLabel: 'Remove' })) onAct([line], 'cancel');
  };
  // One store order is one group, under its number.
  const orders = (state) => [...new Set(sent.filter((line) => line.state === state).map((line) => line.orderNumber))]
    .flatMap((number) => byStore(sent.filter((line) => line.state === state && line.orderNumber === number)).map((group) => ({ ...group, number })));
  return <>{STATES.flatMap(([state, word]) => orders(state).map((group) => (
    <section key={`${state}${group.key}${group.number}`} aria-label={`${word}, ${group.store?.name || 'No store set'}`} className="order-cart-store">
      <StoreHead store={group.store} right={NUMBERED.includes(state) && group.number ? `${word} #${group.number}` : word} />
      <ul className="m-0 list-none p-0">{group.lines.map((line) => (
        <CartRow key={line.requestId} photoUrl={line.order?.photoUrl} name={line.name} url={line.url} note={atBranch(line.forName ? `${noteOf(line)}, for ${firstName(line.forName)}` : noteOf(line), line)}>
          {CAN_REMOVE.includes(state) && <Button variant="ghost" disabled={Boolean(busy)} aria-label={`Remove ${line.name}`} onClick={() => remove(line)}>Remove</Button>}
        </CartRow>
      ))}</ul>
      {/* Stopped lines are bought at the store together, as the cart's own Bought does; Remove first what was not. */}
      {state === 'stopped' && <Button variant="primary" className="w-full" loading={busy === group.lines[0].requestId} disabled={Boolean(busy)} aria-label={`Bought from ${group.store?.name || 'no store'} by hand`} onClick={() => onAct(group.lines, 'mark_ordered')}>Bought</Button>}
    </section>
  )))}{confirmDialog}</>;
}
