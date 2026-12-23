// admin-ui-standard: v1
// In the office's cart: what a technician asked to buy, with one Approve, and what each spent this week. Approve orders it
// when the portal can order from that store; otherwise the lines join the office's own cart below.
import { useState } from 'react';
import { ActionFeedback, Button, useConfirmDialog } from '../ui';
import { adminFetch } from '../../utils/admin-fetch';
import { CartRow, StoreHead, atBranch, byStore, titled, totalText, usd } from './CartParts';

const firstName = (name) => String(name || 'A tech').trim().split(/\s+/)[0];

function Asked({ lines, busy, onDecide, onDecline }) {
  const who = firstName(lines[0].techName);
  const ids = lines.map((line) => line.requestId);
  return (
    <section aria-label={`${who} asked`} className="order-cart-store">
      <div className="mb-2"><h3 className="order-cart-title">{titled(`${who} asked`, totalText(lines))}</h3></div>
      <StoreHead store={lines[0].store} right="" />
      <ul className="m-0 list-none p-0">{lines.map((line) => (
        <CartRow key={line.requestId} photoUrl={line.order?.photoUrl} name={line.name} url={line.url} note={`${atBranch(`${line.amountText || 'No amount'}, ${line.costCents == null ? 'no price' : usd(line.costCents)}`, line)}${line.coming ? '. Already being bought' : ''}`} />
      ))}</ul>
      <div className="flex gap-2">
        <Button variant="ghost" className="flex-1" disabled={busy != null} aria-label={`Decline ${who}`} onClick={() => onDecline(ids, `Decline what ${who} asked for? It cannot be undone.`)}>Decline</Button>
        <Button variant="primary" className="flex-1" loading={busy === ids[0]} disabled={busy != null} aria-label={`Approve ${who}`} onClick={() => onDecide(ids, true)}>Approve</Button>
      </div>
    </section>
  );
}

export default function TechApprovals({ techs, onDone }) {
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState('');
  const decide = async (requestIds, approve) => {
    setBusy(requestIds[0]);
    setError('');
    try {
      await adminFetch('/admin/inventory/tech-cart/decide', { method: 'POST', body: JSON.stringify({ requestIds, approve }) });
    } catch (err) {
      setError(err.message || 'Not saved. Try again.');
    } finally {
      setBusy(null);
      onDone();
    }
  };
  const [askFirst, confirmDialog] = useConfirmDialog();
  const decline = async (requestIds, question) => {
    if (await askFirst(question, { confirmLabel: 'Decline' })) await decide(requestIds, false);
  };
  const byTech = [...new Set(techs.asked.map((line) => line.techId))].flatMap((id) => byStore(techs.asked.filter((line) => line.techId === id)));
  return (
    <div className="mb-6">
      {error && <ActionFeedback error>{error}</ActionFeedback>}
      {byTech.map((group) => <Asked key={group.lines[0].requestId} lines={group.lines} busy={busy} onDecide={decide} onDecline={decline} />)}
      {confirmDialog}
      {techs.spent.length > 0 && (
        <section aria-label="Spent this week" className="order-cart-store">
          <h3 className="order-cart-title">Spent this week</h3>
          <ul className="m-0 list-none p-0">{techs.spent.map((tech) => (
            <li key={tech.techId} className="order-cart-row">
              <span className="flex-1 font-semibold text-ink-primary">{tech.name}</span>
              <span className="u-nums text-ink-primary">{usd(tech.cents)} of {usd(techs.limitCents)}</span>
            </li>
          ))}</ul>
        </section>
      )}
    </div>
  );
}
