// admin-ui-standard: v1
// In the office's cart: what a technician asked to buy, and what each spent this week. Where the portal can order, the store's
// own total is here with Buy; from any other store, Approve moves the lines to the office's own cart below.
import { useState } from 'react';
import { ActionFeedback, Button, useConfirmDialog } from '../ui';
import { adminFetch } from '../../utils/admin-fetch';
import { CartRow, StoreHead, StoreQuote, atBranch, buyAt, byStore, firstName, titled, totalText, usd } from './CartParts';

function Asked({ lines, quote, overWeek, busy, onDecide, onDecline, onBuy }) {
  const who = firstName(lines[0].techName);
  const ids = lines.map((line) => line.requestId);
  // Asked of the store before, and the answer is too old or was a no: Order asks again.
  const word = lines[0].askKey ? 'Order' : 'Approve';
  return (
    <section aria-label={`${who} asked`} className="order-cart-store">
      <div className="mb-2"><h3 className="order-cart-title">{titled(`${who} asked`, totalText(lines))}</h3></div>
      <StoreHead store={lines[0].store} right="" />
      <ul className="m-0 list-none p-0">{lines.map((line) => (
        <CartRow key={line.requestId} photoUrl={line.order?.photoUrl} name={line.name} url={line.url} note={`${atBranch(`${line.amountText || 'No amount'}, ${line.costCents == null ? 'no price' : usd(line.costCents)}`, line)}${line.coming ? '. Already being bought' : ''}`} />
      ))}</ul>
      {overWeek && <ActionFeedback>{`Over ${who}'s limit for the week`}</ActionFeedback>}
      <StoreQuote quote={quote} store={lines[0].store} branch={quote?.branch} buying={busy === quote?.id} disabled={busy != null} onBuy={onBuy} />
      <div className="flex gap-2">
        <Button variant="ghost" className="flex-1" disabled={busy != null} aria-label={`Decline ${who}`} onClick={() => onDecline(ids, `Decline what ${who} asked for? It cannot be undone.`)}>Decline</Button>
        {(!quote || quote.state === 'stopped') && <Button variant="primary" className="flex-1" loading={busy === ids[0]} disabled={busy != null} aria-label={`${word} ${who}`} onClick={() => onDecide(ids, true)}>{word}</Button>}
      </div>
    </section>
  );
}

export default function TechApprovals({ techs, onDone }) {
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState('');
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
  const decide = (requestIds, approve) => send(requestIds[0], () => adminFetch('/admin/inventory/tech-cart/decide', { method: 'POST', body: JSON.stringify({ requestIds, approve }) }));
  const buy = (quote) => send(quote.id, () => buyAt(quote));
  const [askFirst, confirmDialog] = useConfirmDialog();
  const decline = async (requestIds, question) => {
    if (await askFirst(question, { confirmLabel: 'Decline' })) await decide(requestIds, false);
  };
  // Each Ask is its own order, also after it came back without a price: two together could be too many for one.
  const keyOf = (line) => line.askKey || `${line.techId} ${line.askedAt} ${line.branch}`;
  const byAsk = [...new Set(techs.asked.map(keyOf))].flatMap((key) => byStore(techs.asked.filter((line) => keyOf(line) === key)));
  const overWeek = (lines, quote) => {
    const cents = quote?.totalCents ?? lines.reduce((sum, line) => sum + (line.costCents || 0), 0);
    return (techs.spent.find((tech) => tech.techId === lines[0].techId)?.cents || 0) + cents > techs.limitCents;
  };
  return (
    <div className="mb-6">
      {error && <ActionFeedback error>{error}</ActionFeedback>}
      {byAsk.map(({ lines }) => {
        const quote = techs.quotes?.[lines[0].askKey] || null;
        return <Asked key={lines[0].requestId} lines={lines} quote={quote} overWeek={overWeek(lines, quote)} busy={busy} onDecide={decide} onDecline={decline} onBuy={buy} />;
      })}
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
